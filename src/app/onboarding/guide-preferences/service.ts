/**
 * Onboarding guide preferences service (phase 1 foundation).
 *
 * Uses the existing engine settings port (`sf_settings_kv` through `getSetting` /
 * `updateSettings`) under one dedicated key. It never reads or writes projects, memories,
 * corpus rows or any other module's settings, and it never issues SQL.
 */
import { errResult, okResult, type DomainResult } from "../../../domain/types.ts";
import type { CallAttributionOptions } from "../../../domain/engine.ts";
import { sanitizeFirstRunPublicMessage } from "../first-run-gate/public-message.ts";
import {
  GUIDE_PREFERENCES_MAX_HISTORY,
  GUIDE_PREFERENCES_SCHEMA_VERSION,
  GUIDE_PREFERENCES_SETTINGS_KEY,
  GUIDE_PREFERENCE_CURRENT_VERSION,
  isGuideTaskModule,
  isGuideTaskStatus,
  isValidGuideRunId,
  isValidGuideVersion,
  normalizeGuidePreferences,
  parseResultEntryInput,
  type GuideCardAction,
  type GuidePreferencesDoc,
  type GuideTaskModule,
  type GuideTaskPointer,
  type GuideTaskResultEntry,
  type GuideTaskStatus,
} from "./contract.ts";

/** Minimal structural slice of the formal engine settings port needed here. */
export interface GuidePreferencesEnginePort {
  getSetting(key: string): DomainResult<Record<string, unknown> | null>;
  updateSettings(
    key: string,
    value: Record<string, unknown>,
    actorId: string,
    options?: CallAttributionOptions,
  ): DomainResult<{ readonly key: string; readonly updatedAt: string }>;
}

export interface GuideCardActionInput {
  readonly version: string;
  readonly action: GuideCardAction;
}

export interface GuideTaskPointerInput {
  readonly runId: string;
  readonly module: GuideTaskModule;
  readonly status: GuideTaskStatus;
  readonly title?: string;
  readonly resultEntry?: GuideTaskResultEntry | null;
  /** Default true: make this pointer the active guide task. */
  readonly active?: boolean;
}

const INVALID_CARD_ACTION = "INVALID_GUIDE_CARD_ACTION";
const INVALID_GUIDE_VERSION = "INVALID_GUIDE_VERSION";
const INVALID_TASK_POINTER = "INVALID_GUIDE_TASK_POINTER";
const READ_FAILED = "GUIDE_PREFERENCES_READ_FAILED";
const UPDATE_FAILED = "GUIDE_PREFERENCES_UPDATE_FAILED";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nowIso(): string {
  return new Date().toISOString();
}

export class OnboardingGuidePreferencesService {
  constructor(private readonly engine: GuidePreferencesEnginePort) {}

  /** Read + normalize; never throws on malformed stored values. */
  read(): DomainResult<GuidePreferencesDoc> {
    let stored: DomainResult<Record<string, unknown> | null>;
    try {
      stored = this.engine.getSetting(GUIDE_PREFERENCES_SETTINGS_KEY);
    } catch {
      return errResult(READ_FAILED, "暂时无法读取新手引导偏好，请稍后重试。");
    }
    if (!stored.ok) return errResult(READ_FAILED, "暂时无法读取新手引导偏好，请稍后重试。");
    return okResult(normalizeGuidePreferences(stored.data));
  }

  /** Persist the first-run card dismissal / completion for an exact guide version. */
  markCardAction(
    input: GuideCardActionInput,
    actorId: string,
    attribution?: CallAttributionOptions,
    now: string = nowIso(),
  ): DomainResult<GuidePreferencesDoc> {
    if (!isValidGuideVersion(input.version)) {
      return errResult(INVALID_GUIDE_VERSION, "请提供有效的指引版本号。");
    }
    if (input.action !== "dismiss" && input.action !== "complete") {
      return errResult(INVALID_CARD_ACTION, "未知的首次卡片操作。");
    }
    const current = this.read();
    if (!current.ok) return current;
    const doc = current.data;
    const version = input.version;
    const next: GuidePreferencesDoc = input.action === "complete"
      ? {
          ...doc,
          schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
          version,
          guide_intro_seen: true,
          guide_intro_version: version,
          guide_intro_seen_at: now,
          card_dismissed: true,
          card_dismissed_version: version,
          card_dismissed_at: now,
          card_completed: true,
          card_completed_version: version,
          card_completed_at: now,
          updated_at: now,
        }
      : {
          ...doc,
          schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
          version,
          guide_intro_seen: true,
          guide_intro_version: version,
          guide_intro_seen_at: now,
          card_dismissed: true,
          card_dismissed_version: version,
          card_dismissed_at: now,
          updated_at: now,
        };
    return this.persist(next, actorId, attribution);
  }

  /** Record / update a task run pointer; older runs stay in run_history. */
  updateTask(
    rawInput: unknown,
    actorId: string,
    attribution?: CallAttributionOptions,
    now: string = nowIso(),
  ): DomainResult<GuidePreferencesDoc> {
    const parsed = validateTaskInput(rawInput);
    if (!parsed.ok) return parsed;
    const input = parsed.data;
    const current = this.read();
    if (!current.ok) return current;
    const doc = current.data;
    const historyMatch = doc.run_history.find((record) => record.runId === input.runId);
    const existing = historyMatch
      ?? (doc.active_task?.runId === input.runId ? doc.active_task : null)
      ?? (doc.task_pointers[input.module]?.runId === input.runId ? doc.task_pointers[input.module] : null);
    const resultEntry = input.resultEntry !== undefined
      ? input.resultEntry
      : existing?.resultEntry;
    const pointer: GuideTaskPointer = {
      runId: input.runId,
      module: input.module,
      status: input.status,
      updatedAt: now,
      startedAt: existing?.startedAt ?? now,
      ...(input.title !== undefined ? { title: input.title } : existing?.title !== undefined ? { title: existing.title } : {}),
      ...(resultEntry !== undefined ? { resultEntry } : {}),
    };
    const activeTask = input.active === false && doc.active_task?.runId !== input.runId
      ? doc.active_task
      : pointer;
    const taskPointers: Record<GuideTaskModule, GuideTaskPointer | null> = {
      ...doc.task_pointers,
      [input.module]: pointer,
    };
    const history = upsertHistory(doc.run_history, pointer);
    const next: GuidePreferencesDoc = {
      ...doc,
      schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
      active_task: activeTask,
      task_pointers: taskPointers,
      run_history: history,
      updated_at: now,
    };
    return this.persist(next, actorId, attribution);
  }

  /**
   * Reset only the guide task pointers / active pointer. Completion history, intro / card
   * preferences and every project, memory or corpus result stay untouched.
   */
  resetTaskPointers(
    actorId: string,
    attribution?: CallAttributionOptions,
    now: string = nowIso(),
  ): DomainResult<GuidePreferencesDoc> {
    const current = this.read();
    if (!current.ok) return current;
    const doc = current.data;
    const next: GuidePreferencesDoc = {
      ...doc,
      schema_version: GUIDE_PREFERENCES_SCHEMA_VERSION,
      active_task: null,
      task_pointers: { project: null, memory: null, corpus: null },
      updated_at: now,
    };
    return this.persist(next, actorId, attribution);
  }

  private persist(
    next: GuidePreferencesDoc,
    actorId: string,
    attribution?: CallAttributionOptions,
  ): DomainResult<GuidePreferencesDoc> {
    let result: DomainResult<{ readonly key: string; readonly updatedAt: string }>;
    try {
      result = this.engine.updateSettings(
        GUIDE_PREFERENCES_SETTINGS_KEY,
        next as unknown as Record<string, unknown>,
        actorId,
        attribution,
      );
    } catch {
      return errResult(UPDATE_FAILED, "新手引导偏好没有保存成功，请稍后重试。");
    }
    if (!result.ok) {
      return errResult(
        UPDATE_FAILED,
        sanitizeFirstRunPublicMessage(result.message, "新手引导偏好没有保存成功，请稍后重试。"),
      );
    }
    return okResult(next, result.effects);
  }
}

function upsertHistory(
  history: readonly GuideTaskPointer[],
  pointer: GuideTaskPointer,
): GuideTaskPointer[] {
  const index = history.findIndex((record) => record.runId === pointer.runId);
  const merged = index >= 0
    ? history.map((record, i) => (i === index ? pointer : record))
    : [...history, pointer];
  return merged.slice(-GUIDE_PREFERENCES_MAX_HISTORY);
}

function validateTaskInput(
  raw: unknown,
): DomainResult<GuideTaskPointerInput> {
  if (!isRecord(raw)) return errResult(INVALID_TASK_POINTER, "任务运行指针格式不正确。");
  if (!isValidGuideRunId(raw.runId)) return errResult(INVALID_TASK_POINTER, "缺少有效的运行编号。");
  if (!isGuideTaskModule(raw.module)) return errResult(INVALID_TASK_POINTER, "未知的指引任务类型。");
  if (!isGuideTaskStatus(raw.status)) return errResult(INVALID_TASK_POINTER, "未知的任务运行状态。");
  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string") return errResult(INVALID_TASK_POINTER, "任务标题格式不正确。");
    const trimmed = raw.title.trim();
    if (trimmed.length > 200) return errResult(INVALID_TASK_POINTER, "任务标题过长。");
    if (trimmed.length > 0) title = trimmed;
  }
  let resultEntry: GuideTaskResultEntry | null | undefined;
  if (raw.resultEntry !== undefined) {
    if (raw.resultEntry === null) {
      resultEntry = null;
    } else {
      const parsed = parseResultEntryInput(raw.resultEntry);
      if (!parsed) return errResult(INVALID_TASK_POINTER, "结果入口格式不正确。");
      resultEntry = parsed;
    }
  }
  if (raw.active !== undefined && typeof raw.active !== "boolean") {
    return errResult(INVALID_TASK_POINTER, "active 必须是布尔值。");
  }
  return okResult({
    runId: raw.runId,
    module: raw.module,
    status: raw.status,
    ...(title !== undefined ? { title } : {}),
    ...(resultEntry !== undefined ? { resultEntry } : {}),
    ...(raw.active !== undefined ? { active: raw.active } : {}),
  });
}

export { GUIDE_PREFERENCE_CURRENT_VERSION };
