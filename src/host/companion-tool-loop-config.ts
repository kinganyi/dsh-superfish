/**
 * Owner-facing editor for the default-off `companion-v2.json` `toolLoop.enabled` switch.
 *
 * This is the only writer for the switch. It is deliberately tiny and fail-closed:
 *  - The underlying companion-v2.json document is always fully re-validated with the same strict
 *    rules as `loadCompanionV2Config` before any byte is written. A missing, disabled or invalid
 *    document is never created, "repaired" or partially edited.
 *  - Only `toolLoop.enabled` changes; every other field of an already valid enabled document is
 *    kept verbatim (and the candidate document is re-parsed by `parseCompanionV2ConfigText`).
 *  - The write is an atomic temp-sibling + rename. Nothing is written when the value is unchanged.
 *  - It never creates a tool loop, registers a tool, calls a model/provider or touches any
 *    database. `bootRuntime` still reads `loadCompanionV2Config(dataDir)` only once at startup, so
 *    a saved change is reported as `reloadRequired` until the host is reloaded (restarted).
 */
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import {
  COMPANION_V2_CONFIG_FILENAME,
  COMPANION_V2_CONFIG_MAX_BYTES,
  loadCompanionV2Config,
  parseCompanionV2ConfigText,
  type CompanionV2ConfigErrorCode,
  type CompanionV2ConfigLoadResult,
} from "./companion-v2-config.ts";

export const COMPANION_TOOL_LOOP_CONFIG_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  TOOL_LOOP_CONFIG_INVALID: "对话工具循环配置请求无效。",
  TOOL_LOOP_CONFIG_CONFIRM_REQUIRED: "开启对话工具循环（实验）需要二次确认。",
  TOOL_LOOP_CONFIG_UNAVAILABLE: "当前 Companion V2 配置未启用，无法切换对话工具循环。",
  TOOL_LOOP_CONFIG_WRITE_FAILED: "对话工具循环配置保存失败，未写入。",
});

/** Fixed, content-free owner-facing message for a tool-loop config error code. */
export function companionToolLoopConfigMessage(code: string): string {
  return COMPANION_TOOL_LOOP_CONFIG_MESSAGES[code] ?? "对话工具循环配置操作未完成，请稍后重试。";
}

/** Safe HTTP status mapping for the owner-only tool-loop config route. */
export function companionToolLoopConfigErrorStatus(code: string): number {
  switch (code) {
    case "TOOL_LOOP_CONFIG_INVALID":
    case "TOOL_LOOP_CONFIG_CONFIRM_REQUIRED":
      return 400;
    case "TOOL_LOOP_CONFIG_UNAVAILABLE":
      return 409;
    default:
      return 500;
  }
}

export type CompanionToolLoopConfigBaseState = "enabled" | "disabled" | "missing" | "invalid";

/** Safe owner projection of the persisted `toolLoop.enabled` switch and why it is (not) editable. */
export interface CompanionToolLoopConfigSnapshot {
  /** The persisted `toolLoop.enabled` value (false when the document is missing/disabled/invalid). */
  readonly enabled: boolean;
  /** True only when a valid, enabled companion-v2.json document exists and can be edited here. */
  readonly editable: boolean;
  /** State of the underlying companion-v2.json document. */
  readonly companionV2: CompanionToolLoopConfigBaseState;
  /** Content-free loader code for an invalid document; null otherwise. */
  readonly code: CompanionV2ConfigErrorCode | null;
  /** True when the saved value differs from the value this host process loaded at startup. */
  readonly reloadRequired: boolean;
}

function effectiveEnabled(result: CompanionV2ConfigLoadResult): boolean {
  return result.enabled ? result.config.toolLoop.enabled : false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * File-backed owner switch. One instance lives in `bootRuntime` and holds the startup-loaded
 * baseline used only to report `reloadRequired`; it has no timers and no model access.
 */
export class CompanionToolLoopConfigService {
  private readonly stateDirectory: string;
  private readonly bootEnabled: boolean;

  constructor(stateDirectory: string) {
    this.stateDirectory = stateDirectory;
    this.bootEnabled = effectiveEnabled(loadCompanionV2Config(stateDirectory));
  }

  snapshot(): CompanionToolLoopConfigSnapshot {
    const result = loadCompanionV2Config(this.stateDirectory);
    if (result.enabled) {
      const enabled = result.config.toolLoop.enabled;
      return {
        enabled,
        editable: true,
        companionV2: "enabled",
        code: null,
        reloadRequired: enabled !== this.bootEnabled,
      };
    }
    const companionV2: CompanionToolLoopConfigBaseState =
      result.reason === "missing" ? "missing" : result.reason === "disabled" ? "disabled" : "invalid";
    return {
      enabled: false,
      editable: false,
      companionV2,
      code: result.reason === "invalid" ? (result.code ?? "invalid_type") : null,
      reloadRequired: this.bootEnabled,
    };
  }

  /**
   * Persist `toolLoop.enabled` into an existing valid enabled companion-v2.json. Never creates a
   * file and never edits a disabled/invalid document: those return TOOL_LOOP_CONFIG_UNAVAILABLE.
   */
  setEnabled(enabled: boolean): DomainResult<CompanionToolLoopConfigSnapshot> {
    const before = loadCompanionV2Config(this.stateDirectory);
    if (!before.enabled) {
      return errResult("TOOL_LOOP_CONFIG_UNAVAILABLE", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_UNAVAILABLE"));
    }
    if (before.config.toolLoop.enabled === enabled) return okResult(this.snapshot());

    const path = join(this.stateDirectory, COMPANION_V2_CONFIG_FILENAME);
    let text: string;
    try {
      if (statSync(path).size > COMPANION_V2_CONFIG_MAX_BYTES) {
        return errResult("TOOL_LOOP_CONFIG_WRITE_FAILED", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_WRITE_FAILED"));
      }
      text = readFileSync(path, "utf8");
    } catch {
      return errResult("TOOL_LOOP_CONFIG_WRITE_FAILED", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_WRITE_FAILED"));
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as unknown;
    } catch {
      return errResult("TOOL_LOOP_CONFIG_INVALID", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_INVALID"));
    }
    if (!isPlainRecord(parsed)) {
      return errResult("TOOL_LOOP_CONFIG_INVALID", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_INVALID"));
    }
    const nextToolLoop = isPlainRecord(parsed.toolLoop)
      ? { ...parsed.toolLoop, enabled }
      : { enabled };
    const candidateText = `${JSON.stringify({ ...parsed, toolLoop: nextToolLoop }, null, 2)}\n`;
    // Fail-closed: the whole candidate document goes through the same strict loader rules again.
    const validated = parseCompanionV2ConfigText(candidateText);
    if (!validated.enabled || validated.config.toolLoop.enabled !== enabled) {
      return errResult("TOOL_LOOP_CONFIG_INVALID", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_INVALID"));
    }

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
      return errResult("TOOL_LOOP_CONFIG_WRITE_FAILED", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_WRITE_FAILED"));
    }

    const after = this.snapshot();
    if (after.enabled !== enabled) {
      return errResult("TOOL_LOOP_CONFIG_WRITE_FAILED", companionToolLoopConfigMessage("TOOL_LOOP_CONFIG_WRITE_FAILED"));
    }
    return okResult(after);
  }
}
