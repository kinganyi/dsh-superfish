/**
 * Owner-facing editor for the complete default-off `companion-v2.json` runtime configuration.
 *
 * This is the only writer for everything in that document except the separately-owned
 * `toolLoop.enabled` switch (`companion-tool-loop-config.ts`). It is deliberately small and
 * fail-closed:
 *  - `GET`-style snapshots only ever read and validate; they never create, repair or rewrite.
 *  - A save never edits an invalid document: when the document has `enabled:true` but fails the
 *    strict parser, `RUNTIME_CONFIG_UNAVAILABLE` is returned and no byte is written. The owner
 *    has to fix or remove the file manually.
 *  - A save writes a complete canonical document built ONLY from the strictly whitelisted input
 *    (`enabled`, `attempt`, `context.{four numeric fields, stream, windowSource, counterId}`).
 *    `toolLoop.enabled` is preserved from the current document (readable boolean, else false).
 *    Unknown/legacy keys from a disabled document are not carried over.
 *  - The candidate is validated TWICE with `parseCompanionV2ConfigText`: the exact candidate, and
 *    a shadow copy with `enabled:true`. The shadow copy makes sure a save that leaves V2 off
 *    still stores a schema-valid context (range, reserves, stream-requires-attempt, windowSource,
 *    fixed counter id) instead of parking garbage that would break the next enable.
 *  - The write is an atomic temp-sibling + rename (0600); a same-value save writes nothing.
 *  - `bootRuntime` reads `loadCompanionV2Config(dataDir)` only once at startup. `reloadRequired`
 *    compares the effective startup configuration with the current on-disk configuration, so a
 *    saved change is reported until the host is reloaded; there is no hot runtime swap.
 *
 * This module never calls a model, registers a tool or touches a database.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import {
  COMPANION_V2_CONFIG_FILENAME,
  COMPANION_V2_CONFIG_MAX_BYTES,
  COMPANION_V2_CONTEXT_LIMITS,
  COMPANION_V2_DEFAULT_WINDOW_SOURCE,
  COMPANION_V2_ESTIMATE_COUNTER_ID,
  normalizeCompanionV2WindowSource,
  parseCompanionV2ConfigText,
  type CompanionV2ConfigErrorCode,
} from "./companion-v2-config.ts";
import type { CONTEXT_CHAR_ESTIMATE_COUNTER_ID } from "../app/companion-context.ts";

export const COMPANION_RUNTIME_CONFIG_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  RUNTIME_CONFIG_INVALID: "运行配置未通过校验（字段类型、范围、预留 token 之和、counterId 或窗口来源无效），未保存。",
  RUNTIME_CONFIG_CONFIRM_REQUIRED: "保存并启用 Companion V2 运行配置需要二次确认。",
  RUNTIME_CONFIG_UNAVAILABLE: "当前 companion-v2.json 无效，已按 fail-closed 保持原样，无法保存运行配置。",
  RUNTIME_CONFIG_WRITE_FAILED: "运行配置保存失败，未写入。",
});

/** Fixed, content-free owner-facing message for a runtime-config error code. */
export function companionRuntimeConfigMessage(code: string): string {
  return COMPANION_RUNTIME_CONFIG_MESSAGES[code] ?? "运行配置操作未完成，请稍后重试。";
}

/** Safe HTTP status mapping for the owner-only runtime-config route. */
export function companionRuntimeConfigErrorStatus(code: string): number {
  switch (code) {
    case "RUNTIME_CONFIG_INVALID":
    case "RUNTIME_CONFIG_CONFIRM_REQUIRED":
      return 400;
    case "RUNTIME_CONFIG_UNAVAILABLE":
      return 409;
    default:
      return 500;
  }
}

/** Fixed validation detail for a parser code (never echoes file text or user input). */
export function companionRuntimeConfigValidationMessage(code: CompanionV2ConfigErrorCode | undefined): string {
  switch (code) {
    case "invalid_range":
      return "运行配置无效：inputWindowTokens、outputReserveTokens、safetyMarginTokens、toolSchemaReserveTokens 必须是范围内的安全整数。";
    case "reserves_exhaust_window":
      return "运行配置无效：outputReserveTokens + safetyMarginTokens + toolSchemaReserveTokens 之和必须小于 inputWindowTokens（至少保留 1 token）。";
    case "stream_requires_attempt":
      return "运行配置无效：开启 stream（流式输出）前必须先开启 attempt。";
    case "unsupported_counter_id":
      return "运行配置无效：counterId 固定为字符估算计数器，不可更改。";
    case "invalid_window_source":
      return "运行配置无效：windowSource 必须是 1–256 个字符的说明文字，不能为空或包含控制字符。";
    default:
      return companionRuntimeConfigMessage("RUNTIME_CONFIG_INVALID");
  }
}

export type CompanionRuntimeConfigState = "enabled" | "disabled" | "missing" | "invalid";

export interface CompanionRuntimeConfigContextView {
  readonly inputWindowTokens: number | null;
  readonly outputReserveTokens: number | null;
  readonly safetyMarginTokens: number | null;
  readonly toolSchemaReserveTokens: number | null;
  /** Fixed, read-only: the deterministic UTF-16 character estimator. Never a provider tokenizer. */
  readonly counterId: typeof CONTEXT_CHAR_ESTIMATE_COUNTER_ID;
  readonly stream: boolean;
  readonly windowSource: string | null;
}

export interface CompanionRuntimeConfigLimits {
  readonly inputWindowTokensMin: number;
  readonly outputReserveTokensMin: number;
  readonly safetyMarginTokensMin: number;
  readonly toolSchemaReserveTokensMin: number;
  readonly maxWindowSourceChars: number;
  readonly maxConfigBytes: number;
  readonly defaultWindowSource: string;
  readonly counterId: typeof CONTEXT_CHAR_ESTIMATE_COUNTER_ID;
}

export const COMPANION_RUNTIME_CONFIG_LIMITS: CompanionRuntimeConfigLimits = Object.freeze({
  inputWindowTokensMin: COMPANION_V2_CONTEXT_LIMITS.inputWindowTokensMin,
  outputReserveTokensMin: COMPANION_V2_CONTEXT_LIMITS.outputReserveTokensMin,
  safetyMarginTokensMin: COMPANION_V2_CONTEXT_LIMITS.safetyMarginTokensMin,
  toolSchemaReserveTokensMin: COMPANION_V2_CONTEXT_LIMITS.toolSchemaReserveTokensMin,
  maxWindowSourceChars: COMPANION_V2_CONTEXT_LIMITS.maxWindowSourceChars,
  maxConfigBytes: COMPANION_V2_CONFIG_MAX_BYTES,
  defaultWindowSource: COMPANION_V2_DEFAULT_WINDOW_SOURCE,
  counterId: COMPANION_V2_ESTIMATE_COUNTER_ID,
});

/**
 * Safe owner projection of the complete `companion-v2.json` runtime configuration.
 * Numeric fields are null when the document is missing/invalid (or a disabled document does not
 * carry a displayable safe integer). `counterId` is fixed and read-only; `toolLoopEnabled` is
 * shown read-only here and edited only by the separate 「对话工具循环（实验）」 section.
 */
export interface CompanionRuntimeConfigSnapshot {
  readonly state: CompanionRuntimeConfigState;
  /** Content-free loader code when state === "invalid"; null otherwise. */
  readonly code: CompanionV2ConfigErrorCode | null;
  /** True unless the underlying document is invalid (invalid documents are never overwritten). */
  readonly editable: boolean;
  /** True when the effective on-disk config differs from the value this host loaded at startup. */
  readonly reloadRequired: boolean;
  /** Effective root `enabled:true` (only true for a strictly valid enabled document). */
  readonly enabled: boolean;
  readonly attempt: boolean;
  readonly context: CompanionRuntimeConfigContextView;
  /** Read-only here: configured by 「对话工具循环（实验）」; shown for completeness. */
  readonly toolLoopEnabled: boolean;
  readonly limits: CompanionRuntimeConfigLimits;
}

/** Strictly whitelisted, typed shape accepted by `CompanionRuntimeConfigService.save`. */
export interface CompanionRuntimeConfigInput {
  readonly enabled: boolean;
  readonly attempt: boolean;
  readonly context: {
    readonly inputWindowTokens: number;
    readonly outputReserveTokens: number;
    readonly safetyMarginTokens: number;
    readonly toolSchemaReserveTokens: number;
    readonly stream: boolean;
    /** Optional; when omitted the parser's default local-config label is used. */
    readonly windowSource?: string;
    /** Optional; only the fixed counter id is accepted (any other value is rejected). */
    readonly counterId?: string;
  };
}

interface RuntimeDocument {
  readonly state: CompanionRuntimeConfigState;
  readonly code: CompanionV2ConfigErrorCode | null;
  readonly enabled: boolean;
  readonly attempt: boolean;
  readonly context: CompanionRuntimeConfigContextView;
  readonly toolLoopEnabled: boolean;
  /** P5-A-0 switch is preserved by save but edited only in companion-v2.json itself. */
  readonly autonomyEnabled: boolean;
}

function emptyContext(): CompanionRuntimeConfigContextView {
  return Object.freeze({
    inputWindowTokens: null,
    outputReserveTokens: null,
    safetyMarginTokens: null,
    toolSchemaReserveTokens: null,
    counterId: COMPANION_V2_ESTIMATE_COUNTER_ID,
    stream: false,
    windowSource: null,
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Display-only numeric read for a disabled document: safe non-negative integers show as-is. */
function displayInteger(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
  return Object.is(value, -0) ? 0 : value;
}

function invalidDocument(code: CompanionV2ConfigErrorCode): RuntimeDocument {
  return {
    state: "invalid",
    code,
    enabled: false,
    attempt: false,
    context: emptyContext(),
    toolLoopEnabled: false,
    autonomyEnabled: false,
  };
}

/** Read the document into a safe, content-free projection. Pure: never writes. */
function readDocument(stateDirectory: string): RuntimeDocument {
  const path = join(stateDirectory, COMPANION_V2_CONFIG_FILENAME);
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return invalidDocument("not_a_file");
    if (stat.size > COMPANION_V2_CONFIG_MAX_BYTES) return invalidDocument("file_too_large");
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return {
        state: "missing",
        code: null,
        enabled: false,
        attempt: false,
        context: emptyContext(),
        toolLoopEnabled: false,
        autonomyEnabled: false,
      };
    }
    return invalidDocument("unreadable");
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return invalidDocument("invalid_json");
  }
  if (!isPlainRecord(parsed)) return invalidDocument("invalid_root");
  if (parsed.enabled === true) {
    const result = parseCompanionV2ConfigText(text);
    if (!result.enabled) return invalidDocument(result.code ?? "invalid_type");
    const context = result.config.context;
    return {
      state: "enabled",
      code: null,
      enabled: true,
      attempt: result.config.attempt,
      context: Object.freeze({
        inputWindowTokens: context.inputWindowTokens,
        outputReserveTokens: context.outputReserveTokens,
        safetyMarginTokens: context.safetyMarginTokens,
        toolSchemaReserveTokens: context.toolSchemaReserveTokens,
        counterId: COMPANION_V2_ESTIMATE_COUNTER_ID,
        stream: context.stream,
        windowSource: context.windowSource,
      }),
      toolLoopEnabled: result.config.toolLoop.enabled,
      autonomyEnabled: result.config.autonomy.enabled,
    };
  }
  if (parsed.enabled !== undefined && parsed.enabled !== false) return invalidDocument("invalid_enabled");
  // Disabled documents are not validated by the parser. Show whatever is safely readable so the
  // owner can see current values; a save always writes a fully validated canonical document.
  const rawContext = isPlainRecord(parsed.context) ? parsed.context : null;
  const rawWindowSource = rawContext ? normalizeCompanionV2WindowSource(rawContext.windowSource) : null;
  return {
    state: "disabled",
    code: null,
    enabled: false,
    attempt: parsed.attempt === true,
    context: Object.freeze({
      inputWindowTokens: rawContext ? displayInteger(rawContext.inputWindowTokens) : null,
      outputReserveTokens: rawContext ? displayInteger(rawContext.outputReserveTokens) : null,
      safetyMarginTokens: rawContext ? displayInteger(rawContext.safetyMarginTokens) : null,
      toolSchemaReserveTokens: rawContext ? displayInteger(rawContext.toolSchemaReserveTokens) : null,
      counterId: COMPANION_V2_ESTIMATE_COUNTER_ID,
      stream: rawContext?.stream === true,
      windowSource: rawWindowSource,
    }),
    toolLoopEnabled: isPlainRecord(parsed.toolLoop) && parsed.toolLoop.enabled === true,
    autonomyEnabled: isPlainRecord(parsed.autonomy) && parsed.autonomy.enabled === true,
  };
}

/**
 * Signature of the effective runtime configuration the host loads. Missing, disabled and invalid
 * documents all load the legacy path, so they share the same "disabled" signature; an invalid
 * boot is still reported by `state`/`code`. Used only to derive `reloadRequired`.
 */
function effectiveKey(doc: RuntimeDocument): string {
  if (doc.state !== "enabled") return "disabled";
  return JSON.stringify({
    enabled: true,
    attempt: doc.attempt,
    context: {
      inputWindowTokens: doc.context.inputWindowTokens,
      outputReserveTokens: doc.context.outputReserveTokens,
      safetyMarginTokens: doc.context.safetyMarginTokens,
      toolSchemaReserveTokens: doc.context.toolSchemaReserveTokens,
      counterId: doc.context.counterId,
      stream: doc.context.stream,
      windowSource: doc.context.windowSource,
    },
    toolLoopEnabled: doc.toolLoopEnabled,
    autonomyEnabled: doc.autonomyEnabled,
  });
}

/**
 * Validate the exact managed candidate shape by letting the strict parser normalize it as if it
 * were enabled. This is what makes a save with `enabled:false` fail-closed too: the stored
 * context must always be schema-valid (range, reserves, stream-requires-attempt, windowSource,
 * fixed counter id), independent of the root switch.
 */
function shadowParse(input: CompanionRuntimeConfigInput): ReturnType<typeof parseCompanionV2ConfigText> {
  return parseCompanionV2ConfigText(`${JSON.stringify({
    enabled: true,
    attempt: input.attempt,
    context: {
      inputWindowTokens: input.context.inputWindowTokens,
      outputReserveTokens: input.context.outputReserveTokens,
      safetyMarginTokens: input.context.safetyMarginTokens,
      toolSchemaReserveTokens: input.context.toolSchemaReserveTokens,
      stream: input.context.stream,
      ...(input.context.windowSource !== undefined ? { windowSource: input.context.windowSource } : {}),
      ...(input.context.counterId !== undefined ? { counterId: input.context.counterId } : {}),
    },
    toolLoop: { enabled: false },
  }, null, 2)}\n`);
}

function sameEffectiveValues(doc: RuntimeDocument, input: CompanionRuntimeConfigInput): boolean {
  if (doc.state !== "enabled" && doc.state !== "disabled") return false;
  if (doc.enabled !== input.enabled) return false;
  if (doc.attempt !== input.attempt) return false;
  if (doc.context.inputWindowTokens !== input.context.inputWindowTokens) return false;
  if (doc.context.outputReserveTokens !== input.context.outputReserveTokens) return false;
  if (doc.context.safetyMarginTokens !== input.context.safetyMarginTokens) return false;
  if (doc.context.toolSchemaReserveTokens !== input.context.toolSchemaReserveTokens) return false;
  if (doc.context.stream !== input.context.stream) return false;
  const wantedSource = input.context.windowSource === undefined
    ? COMPANION_V2_DEFAULT_WINDOW_SOURCE
    : normalizeCompanionV2WindowSource(input.context.windowSource);
  if (wantedSource === null || doc.context.windowSource !== wantedSource) return false;
  if (input.context.counterId !== undefined && input.context.counterId !== COMPANION_V2_ESTIMATE_COUNTER_ID) {
    return false;
  }
  return true;
}

/**
 * File-backed owner editor for the whole `companion-v2.json` runtime configuration. One instance
 * lives in `bootRuntime` (a read-only startup baseline for `reloadRequired`); no timers, no DB,
 * no model access.
 */
export class CompanionRuntimeConfigService {
  private readonly stateDirectory: string;
  private readonly bootKey: string;

  constructor(stateDirectory: string) {
    this.stateDirectory = stateDirectory;
    this.bootKey = effectiveKey(readDocument(stateDirectory));
  }

  snapshot(): CompanionRuntimeConfigSnapshot {
    const doc = readDocument(this.stateDirectory);
    return Object.freeze({
      state: doc.state,
      code: doc.code,
      editable: doc.state !== "invalid",
      reloadRequired: effectiveKey(doc) !== this.bootKey,
      enabled: doc.state === "enabled",
      attempt: doc.attempt,
      context: doc.context,
      toolLoopEnabled: doc.toolLoopEnabled,
      limits: COMPANION_RUNTIME_CONFIG_LIMITS,
    });
  }

  /**
   * Validate and persist a complete runtime configuration. Invalid input or an invalid existing
   * document never writes a byte. Returns the fresh snapshot on success.
   */
  save(input: CompanionRuntimeConfigInput): DomainResult<CompanionRuntimeConfigSnapshot> {
    const before = readDocument(this.stateDirectory);
    if (before.state === "invalid") {
      return errResult(
        "RUNTIME_CONFIG_UNAVAILABLE",
        companionRuntimeConfigMessage("RUNTIME_CONFIG_UNAVAILABLE"),
      );
    }

    const shadow = shadowParse(input);
    if (!shadow.enabled) {
      return errResult(
        "RUNTIME_CONFIG_INVALID",
        companionRuntimeConfigValidationMessage(shadow.code),
      );
    }

    // No-op saves succeed without rewriting the file (byte-identical).
    if (sameEffectiveValues(before, input)) return okResult(this.snapshot());

    const normalized = shadow.config.context;

    // Preserve only the separately-managed, readable toolLoop switch; everything else is the
    // strictly validated managed schema (unknown keys of a legacy disabled doc are dropped).
    const candidateDocument = {
      enabled: input.enabled,
      context: {
        inputWindowTokens: normalized.inputWindowTokens,
        outputReserveTokens: normalized.outputReserveTokens,
        safetyMarginTokens: normalized.safetyMarginTokens,
        toolSchemaReserveTokens: normalized.toolSchemaReserveTokens,
        counterId: COMPANION_V2_ESTIMATE_COUNTER_ID,
        stream: normalized.stream,
        windowSource: normalized.windowSource,
      },
      attempt: input.attempt,
      toolLoop: { enabled: before.toolLoopEnabled },
      autonomy: { enabled: before.autonomyEnabled },
    };
    const candidateText = `${JSON.stringify(candidateDocument, null, 2)}\n`;
    if (Buffer.byteLength(candidateText, "utf8") > COMPANION_V2_CONFIG_MAX_BYTES) {
      return errResult(
        "RUNTIME_CONFIG_INVALID",
        companionRuntimeConfigMessage("RUNTIME_CONFIG_INVALID"),
      );
    }
    // Fail-closed: the exact candidate bytes-to-be go through the same strict loader rules again.
    const revalidated = parseCompanionV2ConfigText(candidateText);
    if (input.enabled) {
      if (
        !revalidated.enabled
        || revalidated.config.attempt !== input.attempt
        || revalidated.config.context.inputWindowTokens !== normalized.inputWindowTokens
        || revalidated.config.context.outputReserveTokens !== normalized.outputReserveTokens
        || revalidated.config.context.safetyMarginTokens !== normalized.safetyMarginTokens
        || revalidated.config.context.toolSchemaReserveTokens !== normalized.toolSchemaReserveTokens
        || revalidated.config.context.stream !== normalized.stream
        || revalidated.config.context.windowSource !== normalized.windowSource
        || revalidated.config.toolLoop.enabled !== before.toolLoopEnabled
        || revalidated.config.autonomy.enabled !== before.autonomyEnabled
      ) {
        return errResult(
          "RUNTIME_CONFIG_INVALID",
          companionRuntimeConfigMessage("RUNTIME_CONFIG_INVALID"),
        );
      }
    } else if (revalidated.enabled || revalidated.reason !== "disabled") {
      return errResult(
        "RUNTIME_CONFIG_INVALID",
        companionRuntimeConfigMessage("RUNTIME_CONFIG_INVALID"),
      );
    }

    const path = join(this.stateDirectory, COMPANION_V2_CONFIG_FILENAME);
    const tmpPath = join(
      this.stateDirectory,
      `.${COMPANION_V2_CONFIG_FILENAME}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`,
    );
    try {
      writeFileSync(tmpPath, candidateText, { encoding: "utf8", mode: 0o600 });
      renameSync(tmpPath, path);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* best effort */
      }
      return errResult(
        "RUNTIME_CONFIG_WRITE_FAILED",
        companionRuntimeConfigMessage("RUNTIME_CONFIG_WRITE_FAILED"),
      );
    }

    const after = this.snapshot();
    if (after.state === "invalid" || after.enabled !== input.enabled) {
      return errResult(
        "RUNTIME_CONFIG_WRITE_FAILED",
        companionRuntimeConfigMessage("RUNTIME_CONFIG_WRITE_FAILED"),
      );
    }
    return okResult(after);
  }
}
