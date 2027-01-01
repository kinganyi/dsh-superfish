/**
 * Thin first-run privacy-gate service over the settings KV (`sf_settings_kv`).
 *
 * Fresh empty data directory (state machine):
 *   1. `applyFactoryPresetOnFirstRun()` first proves the library is truly fresh (no factory
 *      marker, no BOT/function, no project/memory/corpus/session/doc row, no user setting other
 *      than our own pre-lock row). Only then, BEFORE the seed transaction, it writes a persistent
 *      pre-lock row `first_run_gate_v1 = { pending: true, createdAt, initializing: true }`
 *      outside any transaction. That row survives a rollback of the seed transaction.
 *   2. The seed transaction writes the factory marker and rewrites the same gate row to the
 *      formal `{ pending: true, createdAt }` atomically. If any step fails, the seed rolls back
 *      but the pre-lock row remains -> `readFirstRunGatePending()` returns true and the host
 *      guards keep all automatic background work off ("seed failure is never treated as
 *      applied; stay closed and retry").
 *   3. Retry: the fresh-library probe ignores only the pre-lock-shaped gate row (it is not user
 *      data), so a retry still recognizes the fresh library, re-seeds and writes the formal
 *      pending gate.
 *
 * Legacy databases:
 *   They have no `first_run_gate_v1` row at all -> `readFirstRunGatePending()` returns false and
 *   their background behavior is unchanged. A row that exists but is not an object (for example
 *   the JSON literal `null`) is malformed state and fails closed (returns true), never confused
 *   with "no row".
 *
 * Release:
 *   Only the two explicit user-action triggers in `FIRST_RUN_GATE_EXPLICIT_TRIGGERS` may release
 *   the gate (`"onboarding.start_task"` / `"onboarding.allow_background"`). Intro close,
 *   "don't show again", project/memory creation, another `applyFactoryPresetOnFirstRun()` call
 *   and every other string are rejected before any settings read or write.
 */
import { FIRST_RUN_GATE_SETTING_KEY } from "../../../domain/engine.ts";
import { nowIso } from "../../../domain/ids.ts";

export { FIRST_RUN_GATE_SETTING_KEY };

/** Explicit user actions that may release the first-run gate. */
export const FIRST_RUN_GATE_EXPLICIT_TRIGGERS = Object.freeze({
  startTask: "onboarding.start_task",
  allowBackground: "onboarding.allow_background",
} as const);

export type FirstRunGateExplicitTrigger =
  (typeof FIRST_RUN_GATE_EXPLICIT_TRIGGERS)[keyof typeof FIRST_RUN_GATE_EXPLICIT_TRIGGERS];

const ALLOWED_EXPLICIT_TRIGGERS: ReadonlySet<string> = new Set<string>([
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask,
  FIRST_RUN_GATE_EXPLICIT_TRIGGERS.allowBackground,
]);

export interface FirstRunGatePendingRecord {
  readonly pending: true;
  readonly createdAt: string;
  /** Present only on the rollback-surviving pre-lock row written before the seed transaction. */
  readonly initializing?: true;
}

export interface FirstRunGateReleasedRecord {
  readonly pending: false;
  readonly createdAt: string;
  readonly allowedAt: string;
  readonly allowedBy: string;
}

export type FirstRunGateRecord = FirstRunGatePendingRecord | FirstRunGateReleasedRecord;

/** Minimal read-only raw row reader (only `SqliteStorage.controlDb` is used in production). */
export interface FirstRunGateRowReader {
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
  };
}

/** Minimal settings-KV port satisfied by `SqliteStorage` (pass the boot `storage` instance). */
export interface FirstRunGateSettingStore {
  getSetting(key: string): Record<string, unknown> | null;
  setSetting(key: string, value: Record<string, unknown>, updatedBy: string): void;
  /**
   * Optional capability: true when the settings row exists, even when its `value_json` does not
   * decode to a record (e.g. JSON `null`). Keeps "row exists but malformed" distinct from
   * "legacy DB without the row".
   */
  hasSetting?(key: string): boolean;
  /** Optional raw read-only handle used for the same row-existence probe. */
  readonly controlDb?: FirstRunGateRowReader;
}

export interface AllowFirstRunBackgroundOptions {
  /**
   * Explicit user action that releases the gate. Must be one of
   * `FIRST_RUN_GATE_EXPLICIT_TRIGGERS.startTask` / `.allowBackground`; any other value
   * (including close/dismiss/skip/intro and arbitrary strings) throws
   * `FirstRunGateError("FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED", ...)` before reading or writing.
   */
  readonly triggeredBy: string;
  /** Optional deterministic ISO clock for tests; defaults to `nowIso()`. */
  readonly now?: string;
  /** Optional `updated_by` value for the settings row (defaults to `"first-run-gate"`). */
  readonly updatedBy?: string;
}

export interface AllowFirstRunBackgroundResult {
  /** True only when this call flipped an existing pending row to released. */
  readonly changed: boolean;
  /** Always false after a successful call: the gate is not pending anymore. */
  readonly pending: false;
  /** The stored record after the call, or null for a legacy DB with no gate row. */
  readonly record: FirstRunGateRecord | null;
}

export class FirstRunGateError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "FirstRunGateError";
    this.code = code;
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Only the rollback-surviving pre-lock row written before the seed transaction matches this. */
export function isFirstRunGatePrelockRecord(value: unknown): boolean {
  return isRecordObject(value) && value.pending === true && value.initializing === true;
}

function asReleasedRecord(raw: Record<string, unknown>): FirstRunGateReleasedRecord {
  return {
    pending: false,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    allowedAt: typeof raw.allowedAt === "string" ? raw.allowedAt : "",
    allowedBy: typeof raw.allowedBy === "string" ? raw.allowedBy : "",
  };
}

/** True only when the settings row physically exists, independent of its JSON value. */
function settingRowExists(
  storage: Pick<FirstRunGateSettingStore, "hasSetting"> & Partial<Pick<FirstRunGateSettingStore, "controlDb">>,
): boolean {
  if (typeof storage.hasSetting === "function") {
    return storage.hasSetting(FIRST_RUN_GATE_SETTING_KEY) === true;
  }
  const raw = storage.controlDb;
  if (raw && typeof raw.prepare === "function") {
    const stmt = raw.prepare("SELECT 1 AS present FROM sf_settings_kv WHERE key = ? LIMIT 1");
    const row = stmt.get(FIRST_RUN_GATE_SETTING_KEY);
    return row !== undefined && row !== null;
  }
  return false;
}

/**
 * Single decision entry for the host guards: true means "first-run gate is pending, do NOT start
 * automatic background work"; false means "not gated (legacy DB without the setting, or released)".
 *
 * Failure semantics:
 *  - Missing row (and no row probe capability, or the probe confirms the row is absent) -> false
 *    (legacy databases keep their original behavior).
 *  - Row exists but decodes to `null`/non-object/malformed -> true (row existence probe keeps it
 *    distinct from "no row"; only an explicit release opens it).
 *  - `pending: false` -> false (released).
 *  - `pending: true` or any unknown pending value -> true.
 *  - A throwing settings read or row probe is treated as pending -> true (fail closed).
 *  - The decision is pure settings-KV state; user content created after first run (projects,
 *    memories, ...) never releases a pending gate.
 *
 * Pass the boot `SqliteStorage` instance (exposes `getSetting` and `controlDb`).
 */
export function readFirstRunGatePending(
  storage: Pick<FirstRunGateSettingStore, "getSetting"> &
    Partial<Pick<FirstRunGateSettingStore, "hasSetting" | "controlDb">>,
): boolean {
  let record: Record<string, unknown> | null;
  try {
    record = storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
  } catch {
    return true;
  }
  if (record === null || record === undefined) {
    try {
      return settingRowExists(storage);
    } catch {
      return true;
    }
  }
  if (!isRecordObject(record)) return true;
  if (record.pending === false) return false;
  return true;
}

/**
 * Release the first-run gate for an EXPLICIT user action only.
 *
 * Never call this from intro close, "don't show again", skip/dismiss handlers, boot, or any
 * automatic path — only from a handler for an explicit user action. `triggeredBy` is mandatory
 * and must equal one of the two values in `FIRST_RUN_GATE_EXPLICIT_TRIGGERS`; every other value
 * is rejected before any settings read or write.
 *
 * Behavior:
 *  - Legacy DB without a gate row -> no-op, writes nothing, returns `{ changed: false, pending:
 *    false, record: null }`.
 *  - Pending row (including a pre-lock row left by a failed seed) -> writes `{ pending: false,
 *    createdAt: <original>, allowedAt, allowedBy }` and never touches any other setting
 *    (e.g. intro_seen) or the factory marker.
 *  - Already released row -> idempotent no-op; preserves the original allowedAt/allowedBy.
 */
export function allowFirstRunBackground(
  storage: FirstRunGateSettingStore,
  options: AllowFirstRunBackgroundOptions,
): AllowFirstRunBackgroundResult {
  // Strict equality: no trimming/case folding, so "onboarding.start_task " or uppercase variants
  // are rejected exactly like the HTTP route does.
  const triggeredBy = typeof options?.triggeredBy === "string" ? options.triggeredBy : "";
  if (triggeredBy.length === 0) {
    throw new FirstRunGateError(
      "FIRST_RUN_GATE_TRIGGER_REQUIRED",
      "allowFirstRunBackground requires an explicit user-action trigger",
    );
  }
  if (!ALLOWED_EXPLICIT_TRIGGERS.has(triggeredBy)) {
    throw new FirstRunGateError(
      "FIRST_RUN_GATE_TRIGGER_NOT_ALLOWED",
      "Only onboarding.start_task or onboarding.allow_background may release the first-run gate",
    );
  }

  const current = storage.getSetting(FIRST_RUN_GATE_SETTING_KEY);
  let rowExists = current !== null && current !== undefined;
  if (!rowExists) {
    // A row may exist with a non-object JSON value (e.g. literal `null`): that is malformed
    // gate state, not a legacy DB. Only a confirmed absent row is a legacy no-op.
    rowExists = settingRowExists(storage);
    if (!rowExists) return { changed: false, pending: false, record: null };
  }
  if (isRecordObject(current) && current.pending === false) {
    return { changed: false, pending: false, record: asReleasedRecord(current) };
  }

  const now =
    typeof options.now === "string" && options.now.trim().length > 0 ? options.now.trim() : nowIso();
  const createdAt =
    isRecordObject(current) && typeof current.createdAt === "string" && current.createdAt.length > 0
      ? current.createdAt
      : now;
  const updatedBy =
    typeof options.updatedBy === "string" && options.updatedBy.trim().length > 0
      ? options.updatedBy.trim()
      : "first-run-gate";
  const record: FirstRunGateReleasedRecord = {
    pending: false,
    createdAt,
    allowedAt: now,
    allowedBy: triggeredBy,
  };
  storage.setSetting(
    FIRST_RUN_GATE_SETTING_KEY,
    {
      pending: false,
      createdAt: record.createdAt,
      allowedAt: record.allowedAt,
      allowedBy: record.allowedBy,
    },
    updatedBy,
  );
  return { changed: true, pending: false, record };
}
