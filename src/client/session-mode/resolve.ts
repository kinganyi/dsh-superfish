/**
 * Resolve a host session id to the SuperFish ledger identity used by agent-link binding.
 *
 * Flow (all existing owner-only HTTP endpoints, no custom backend route):
 *   POST /sessions/sync        -> project ordinary sidebar sessions into `sf_sessions`
 *   GET  /sessions             -> visible root sessions (most recent 100)
 *   GET  /sessions?unassigned=1 -> fallback page for unassigned sessions missed above
 *
 * Deliberately does not use `resolveNativeSessionUid` (it only walks project memberships and
 * returns null for ordinary ungrouped sessions). Blank draft shells and closed/archived rows are
 * reported as distinct outcomes so the dialog can be honest and disable saving.
 */
import { fetchSuperfish, jsonRequestInit, type SessionDto } from "../api.ts";

export interface SessionLedgerRow extends SessionDto {
  readonly hostArchived?: boolean;
  readonly hostBlank?: boolean;
  readonly blank?: boolean;
}

export interface SyncSessionStatsLike {
  readonly synced?: number;
  readonly skippedArchived?: number;
  readonly skippedSubagentOrBlank?: number;
  readonly skippedRetired?: number;
  readonly skippedUnchanged?: number;
}

export interface ResolvedHostSession {
  readonly sessionUid: string;
  readonly sessionId: string;
  readonly title: string | null;
  readonly cwd: string | null;
  readonly status: string;
  readonly projectId: string | null;
}

export type SessionResolveOutcome =
  | { readonly kind: "ready"; readonly session: ResolvedHostSession }
  | { readonly kind: "blank"; readonly message: string }
  | { readonly kind: "archived"; readonly message: string }
  | { readonly kind: "missing"; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export const SESSION_MODE_MESSAGES = {
  blank: "该会话尚未开始对话（空白草稿），请先发出第一条消息后再设置会话模式",
  archived: "该会话已关闭或归档，不支持绑定外部目标",
  missing: "暂未在会话台账中找到该会话，请先点击激活该会话后重试",
  resolveFailed: "读取会话台账失败，请稍后重试",
} as const;

const WINDOWS_DRIVE_PATH_RE = /(^|[\s"'([（：，,;；])([A-Za-z]:[\\/][^\s"'<>|）)]*)/g;
const UNC_PATH_RE = /(^|[\s"'([（：，,;；])(\\\\[^\s"'<>|）)]+)/g;

/** Lightweight public error scrubber: never surface local drive/UNC paths in the dialog. */
export function sanitizeSessionModeError(raw: unknown, fallback = "操作未完成，请稍后重试"): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return fallback;
  let out = text
    .replace(WINDOWS_DRIVE_PATH_RE, "$1…")
    .replace(UNC_PATH_RE, "$1…")
    .replace(/\s+/g, " ");
  if (out.length > 240) out = `${out.slice(0, 239)}…`;
  return out || fallback;
}

function errorMessage(prefix: string, message: string): string {
  return `${prefix}：${sanitizeSessionModeError(message, SESSION_MODE_MESSAGES.resolveFailed)}`;
}

export function findHostSessionRow(
  rows: readonly SessionLedgerRow[] | null | undefined,
  hostSessionId: string,
): SessionLedgerRow | null {
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    if (row.sessionId !== hostSessionId) continue;
    if (typeof row.host === "string" && row.host.length > 0 && row.host !== "dsh") continue;
    return row;
  }
  return null;
}

function classifyFoundRow(row: SessionLedgerRow, hostSessionId: string): SessionResolveOutcome {
  if (row.hostBlank === true || row.blank === true) {
    return { kind: "blank", message: SESSION_MODE_MESSAGES.blank };
  }
  if (row.hostArchived === true || row.status === "closed" || row.status === "lost") {
    return { kind: "archived", message: SESSION_MODE_MESSAGES.archived };
  }
  const sessionUid = typeof row.sessionUid === "string" ? row.sessionUid.trim() : "";
  if (!sessionUid) {
    return { kind: "error", message: "会话台账记录缺少有效标识，请稍后重试。" };
  }
  return {
    kind: "ready",
    session: {
      sessionUid,
      sessionId: hostSessionId,
      title: typeof row.title === "string" ? row.title : null,
      cwd: typeof row.cwd === "string" ? row.cwd : null,
      status: typeof row.status === "string" ? row.status : "idle",
      projectId: typeof row.projectId === "string" ? row.projectId : null,
    },
  };
}

/**
 * Resolve one host session. `sync` is an explicit owner-triggered ledger refresh (the dialog only
 * runs this after the user clicks the context-menu action); the follow-up reads are GET only.
 */
export async function resolveHostSessionForMode(hostSessionId: string): Promise<SessionResolveOutcome> {
  const sid = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
  if (!sid) return { kind: "error", message: "缺少会话标识，请重新打开会话模式。" };

  let syncStats: SyncSessionStatsLike = {};
  try {
    const syncRes = await fetchSuperfish<SyncSessionStatsLike>("/sessions/sync", jsonRequestInit({}));
    if (!syncRes.ok) return { kind: "error", message: errorMessage("同步会话台账失败", syncRes.message) };
    if (syncRes.data && typeof syncRes.data === "object") syncStats = syncRes.data;
  } catch {
    return { kind: "error", message: errorMessage("同步会话台账失败", "") };
  }

  try {
    const listRes = await fetchSuperfish<readonly SessionLedgerRow[]>("/sessions");
    if (!listRes.ok) return { kind: "error", message: errorMessage("读取会话列表失败", listRes.message) };
    let row = findHostSessionRow(listRes.data, sid);
    if (!row) {
      const unassignedRes = await fetchSuperfish<readonly SessionLedgerRow[]>("/sessions?unassigned=1");
      if (!unassignedRes.ok) return { kind: "error", message: errorMessage("读取未归入项目的会话失败", unassignedRes.message) };
      row = findHostSessionRow(unassignedRes.data, sid);
    }
    if (row) return classifyFoundRow(row, sid);
  } catch {
    return { kind: "error", message: errorMessage("读取会话列表失败", "") };
  }

  // The visible list excludes blank/archived shells, so a miss after sync can still be explained
  // by the host sync counters the user just triggered (blank shell or archived session).
  const skippedBlankOrSubagent = typeof syncStats.skippedSubagentOrBlank === "number" ? syncStats.skippedSubagentOrBlank : 0;
  const skippedArchived = typeof syncStats.skippedArchived === "number" ? syncStats.skippedArchived : 0;
  if (skippedBlankOrSubagent > 0) return { kind: "blank", message: SESSION_MODE_MESSAGES.blank };
  if (skippedArchived > 0) return { kind: "archived", message: SESSION_MODE_MESSAGES.archived };
  return { kind: "missing", message: SESSION_MODE_MESSAGES.missing };
}
