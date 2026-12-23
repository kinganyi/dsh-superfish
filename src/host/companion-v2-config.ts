/**
 * Default-off local configuration for the opt-in Companion Context V2 runtime.
 *
 * The file lives in the host's existing `dataDir` (the directory holding `control.sqlite`
 * and `desktop-presence/`); it is never read from the network or from credentials. A missing
 * file, `enabled:false`, or any invalid enabled document leaves the legacy path untouched.
 *
 * Token accounting uses only the exported deterministic UTF-16 code-unit estimator from
 * `createCharEstimateCounter()`. It is an estimate, NOT a provider-exact tokenizer; the
 * caller must explicitly configure the window and reserves below.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CONTEXT_CHAR_ESTIMATE_COUNTER_ID,
  createCharEstimateCounter,
  type ContextTokenBudget,
} from "../app/companion-context.ts";

export const COMPANION_V2_CONFIG_FILENAME = "companion-v2.json";
export const COMPANION_V2_ESTIMATE_COUNTER_ID = CONTEXT_CHAR_ESTIMATE_COUNTER_ID;
export const COMPANION_V2_DEFAULT_WINDOW_SOURCE = "owner-config:companion-v2.json";

export const COMPANION_V2_CONFIG_MAX_BYTES = 64 * 1024;
const MAX_WINDOW_SOURCE_CHARS = 256;
const STRICT_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;

/**
 * Bounds enforced by `parseCompanionV2ConfigText` for the owner-facing full runtime-config
 * editor. Exported so a UI/validator can display and pre-check the exact same limits without
 * duplicating literals that could drift from the parser.
 */
export const COMPANION_V2_CONTEXT_LIMITS = Object.freeze({
  inputWindowTokensMin: 512,
  outputReserveTokensMin: 1,
  safetyMarginTokensMin: 0,
  toolSchemaReserveTokensMin: 0,
  maxWindowSourceChars: MAX_WINDOW_SOURCE_CHARS,
});

export type CompanionV2ConfigErrorCode =
  | "unreadable"
  | "not_a_file"
  | "file_too_large"
  | "invalid_json"
  | "invalid_root"
  | "invalid_enabled"
  | "unknown_key"
  | "invalid_context"
  | "invalid_tool_loop"
  | "invalid_autonomy"
  | "invalid_type"
  | "invalid_range"
  | "reserves_exhaust_window"
  | "unsupported_counter_id"
  | "invalid_window_source"
  | "stream_requires_attempt";

export interface CompanionV2ContextConfig {
  readonly inputWindowTokens: number;
  readonly outputReserveTokens: number;
  readonly safetyMarginTokens: number;
  readonly toolSchemaReserveTokens: number;
  /** Always the deterministic character-estimate counter id, never a provider tokenizer. */
  readonly counterId: typeof CONTEXT_CHAR_ESTIMATE_COUNTER_ID;
  /** Stream sessions are enabled only when this is true and `attempt` is also true. */
  readonly stream: boolean;
  /** Provenance label supplied by the owner, or a fixed local-config label. */
  readonly windowSource: string;
}

/** Optional host wiring switch for the read-only companion tool loop. Default false. */
export interface CompanionV2ToolLoopConfig {
  readonly enabled: boolean;
}

/** P5-A-0 shadow-proposal host wiring switch. Default false (absent -> disabled, no timer). */
export interface CompanionV2AutonomyConfig {
  readonly enabled: boolean;
}

export interface CompanionV2EnabledConfig {
  readonly enabled: true;
  readonly context: CompanionV2ContextConfig;
  readonly attempt: boolean;
  /** Normalized to `{ enabled: false }` unless the owner explicitly sets `toolLoop.enabled: true`. */
  readonly toolLoop: CompanionV2ToolLoopConfig;
  /** Normalized to `{ enabled: false }` unless the owner explicitly sets `autonomy.enabled: true`. */
  readonly autonomy: CompanionV2AutonomyConfig;
}

export interface CompanionV2EnabledLoadResult {
  readonly enabled: true;
  readonly config: CompanionV2EnabledConfig;
  readonly tokenBudget: ContextTokenBudget;
  /** The assembled budget uses a character-count proxy, NOT a provider-exact tokenizer. */
  readonly providerExact: false;
}

export interface CompanionV2DisabledLoadResult {
  readonly enabled: false;
  readonly reason: "missing" | "disabled" | "invalid";
  /** Fixed, content-free diagnostic code for invalid documents. Never contains raw file text. */
  readonly code?: CompanionV2ConfigErrorCode;
}

export type CompanionV2ConfigLoadResult =
  | CompanionV2EnabledLoadResult
  | CompanionV2DisabledLoadResult;

export interface LoadCompanionV2ConfigOptions {
  /** Existing SuperFish state directory (`dataDir`); never a credential directory. */
  readonly stateDirectory: string;
  /** Test seam; defaults to `companion-v2.json`. */
  readonly fileName?: string;
}

function disabled(reason: CompanionV2DisabledLoadResult["reason"], code?: CompanionV2ConfigErrorCode): CompanionV2DisabledLoadResult {
  return code === undefined ? { enabled: false, reason } : { enabled: false, reason, code };
}

function invalid(code: CompanionV2ConfigErrorCode): CompanionV2DisabledLoadResult {
  return disabled("invalid", code);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function onlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

function tokenCount(value: unknown, min: number): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return null;
  return Object.is(value, -0) ? 0 : value;
}

function validWindowSource(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (value.length === 0 || value.length > MAX_WINDOW_SOURCE_CHARS) return null;
  if (!value.isWellFormed() || STRICT_CONTROLS.test(value) || value.trim().length === 0) return null;
  return value.trim();
}

/**
 * Trim and validate an owner-supplied `context.windowSource` label with exactly the parser's
 * rules. Returns null when the label is not a non-empty (≤256 chars) text without control chars.
 */
export function normalizeCompanionV2WindowSource(value: unknown): string | null {
  return validWindowSource(value);
}

/**
 * Read and validate the optional local config. This function never logs file content or paths,
 * never reads credentials, and never constructs a store or calls a migration.
 */
export function loadCompanionV2Config(
  input: string | LoadCompanionV2ConfigOptions,
): CompanionV2ConfigLoadResult {
  const stateDirectory = typeof input === "string" ? input : input.stateDirectory;
  const fileName = typeof input === "string"
    ? COMPANION_V2_CONFIG_FILENAME
    : input.fileName ?? COMPANION_V2_CONFIG_FILENAME;
  const path = join(stateDirectory, fileName);
  let text: string;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return invalid("not_a_file");
    if (stat.size > COMPANION_V2_CONFIG_MAX_BYTES) return invalid("file_too_large");
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return disabled("missing");
    return invalid("unreadable");
  }
  return parseCompanionV2ConfigText(text);
}

/**
 * Parse and strictly validate a companion-v2.json document from text, using exactly the same
 * rules as `loadCompanionV2Config`. Exported so owner-facing config writes can validate a
 * candidate document before any byte touches disk (fail-closed).
 */
export function parseCompanionV2ConfigText(text: string): CompanionV2ConfigLoadResult {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return invalid("invalid_json");
  }
  if (!isPlainRecord(parsed)) return invalid("invalid_root");
  if (parsed.enabled === undefined || parsed.enabled === false) return disabled("disabled");
  if (parsed.enabled !== true) return invalid("invalid_enabled");

  // Strict validation applies only to an explicitly enabled document.
  if (!onlyKeys(parsed, ["enabled", "context", "attempt", "toolLoop", "autonomy"])) return invalid("unknown_key");
  if (parsed.attempt !== undefined && typeof parsed.attempt !== "boolean") return invalid("invalid_type");
  const attempt = parsed.attempt === true;
  let toolLoop: CompanionV2ToolLoopConfig = Object.freeze({ enabled: false });
  if (parsed.toolLoop !== undefined) {
    if (!isPlainRecord(parsed.toolLoop)) return invalid("invalid_tool_loop");
    if (!onlyKeys(parsed.toolLoop, ["enabled"])) return invalid("unknown_key");
    if (parsed.toolLoop.enabled !== undefined && typeof parsed.toolLoop.enabled !== "boolean") {
      return invalid("invalid_type");
    }
    toolLoop = Object.freeze({ enabled: parsed.toolLoop.enabled === true });
  }
  let autonomy: CompanionV2AutonomyConfig = Object.freeze({ enabled: false });
  if (parsed.autonomy !== undefined) {
    if (!isPlainRecord(parsed.autonomy)) return invalid("invalid_autonomy");
    if (!onlyKeys(parsed.autonomy, ["enabled"])) return invalid("unknown_key");
    if (parsed.autonomy.enabled !== undefined && typeof parsed.autonomy.enabled !== "boolean") {
      return invalid("invalid_type");
    }
    autonomy = Object.freeze({ enabled: parsed.autonomy.enabled === true });
  }
  if (!isPlainRecord(parsed.context)) return invalid("invalid_context");
  const context = parsed.context;
  if (!onlyKeys(context, [
    "inputWindowTokens",
    "outputReserveTokens",
    "safetyMarginTokens",
    "toolSchemaReserveTokens",
    "counterId",
    "stream",
    "windowSource",
  ])) return invalid("unknown_key");

  const inputWindowTokens = tokenCount(context.inputWindowTokens, COMPANION_V2_CONTEXT_LIMITS.inputWindowTokensMin);
  const outputReserveTokens = tokenCount(context.outputReserveTokens, COMPANION_V2_CONTEXT_LIMITS.outputReserveTokensMin);
  const safetyMarginTokens = tokenCount(context.safetyMarginTokens, COMPANION_V2_CONTEXT_LIMITS.safetyMarginTokensMin);
  const toolSchemaReserveTokens = tokenCount(
    context.toolSchemaReserveTokens,
    COMPANION_V2_CONTEXT_LIMITS.toolSchemaReserveTokensMin,
  );
  if (
    inputWindowTokens === null
    || outputReserveTokens === null
    || safetyMarginTokens === null
    || toolSchemaReserveTokens === null
  ) return invalid("invalid_range");
  const usable = inputWindowTokens - outputReserveTokens - safetyMarginTokens - toolSchemaReserveTokens;
  if (!Number.isSafeInteger(usable) || usable <= 0) return invalid("reserves_exhaust_window");

  if (context.counterId !== undefined && context.counterId !== CONTEXT_CHAR_ESTIMATE_COUNTER_ID) {
    return invalid("unsupported_counter_id");
  }
  if (context.stream !== undefined && typeof context.stream !== "boolean") return invalid("invalid_type");
  const stream = context.stream === true;
  if (stream && !attempt) return invalid("stream_requires_attempt");

  const windowSource = context.windowSource === undefined
    ? COMPANION_V2_DEFAULT_WINDOW_SOURCE
    : validWindowSource(context.windowSource);
  if (windowSource === null) return invalid("invalid_window_source");

  const estimate = createCharEstimateCounter();
  const tokenBudget: ContextTokenBudget = Object.freeze({
    contextWindowSource: windowSource,
    inputWindowTokens,
    outputReserveTokens,
    safetyMarginTokens,
    toolSchemaReserveTokens,
    counterId: estimate.counterId,
    countTokens: estimate.countTokens,
  });
  const normalizedContext: CompanionV2ContextConfig = Object.freeze({
    inputWindowTokens,
    outputReserveTokens,
    safetyMarginTokens,
    toolSchemaReserveTokens,
    counterId: CONTEXT_CHAR_ESTIMATE_COUNTER_ID,
    stream,
    windowSource,
  });
  return Object.freeze({
    enabled: true,
    config: Object.freeze({ enabled: true, context: normalizedContext, attempt, toolLoop, autonomy }),
    tokenBudget,
    providerExact: false,
  });
}
