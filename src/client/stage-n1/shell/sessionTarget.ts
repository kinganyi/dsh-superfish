/**
 * Pure session-target helpers for the shell's flagship (「她」) conversation entry.
 *
 * A session bound to a project/workline, a child/subagent session, a session from
 * another host, an archived/blank/closed row or a malformed identifier is not her
 * daily home conversation. The default entry (`openSession(undefined)` from 日常总控)
 * must never silently land in one of those; explicit `openSession(specificId)` calls
 * bypass this selector and keep opening exactly the requested session.
 */
import type { SessionDto } from "../../api.ts";

/** `/sessions` is SessionView at runtime and also carries these optional flags. */
export interface ShellSessionRow extends SessionDto {
  readonly hostArchived?: unknown;
  readonly hostBlank?: unknown;
  readonly closeReason?: unknown;
}

type ProjectBindings = Partial<Pick<SessionDto, "projectId" | "projectKey" | "streamId">>;

function hasNonEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  return true;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isTrueFlag(value: unknown): boolean {
  if (value === true || value === 1) return true;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    return v === "1" || v === "true";
  }
  return false;
}

/** True when bound to a project or workline (projectId/projectKey/streamId any present). */
export function isProjectBoundSession(session: ProjectBindings | null | undefined): boolean {
  if (!session) return false;
  return hasNonEmpty(session.projectId) || hasNonEmpty(session.projectKey) || hasNonEmpty(session.streamId);
}

/**
 * Pure predicate for the default daily entry: flagship bot, this DSH host, root
 * session (no parent/subagent), unbound to project/workline, not archived/blank/
 * closed, active or idle, and carrying usable sessionUid + sessionId strings.
 */
export function isDefaultSelfSessionCandidate(
  session: ShellSessionRow | SessionDto | null | undefined,
  flagshipBotId: string,
): boolean {
  if (!session || typeof session !== "object") return false;
  const flagship = text(flagshipBotId);
  if (!flagship || text(session.botId) !== flagship) return false;
  // Only this host's own sessions can be opened in the DSH workspace.
  if (text(session.host).toLowerCase() !== "dsh") return false;
  if (session.status !== "active" && session.status !== "idle") return false;
  if (!text(session.sessionId) || !text(session.sessionUid)) return false;
  // Child / subagent lineage is never the daily root conversation.
  if (text(session.host).toLowerCase() === "subagent" || hasNonEmpty(session.parentSessionUid)) return false;
  if (isProjectBoundSession(session)) return false;
  const record = session as ShellSessionRow;
  if (isTrueFlag(record.hostArchived) || isTrueFlag(record.hostBlank)) return false;
  if (hasNonEmpty(record.closedAt) || hasNonEmpty(record.closeReason)) return false;
  return true;
}

/**
 * Pick the default daily conversation of the flagship bot: the newest eligible
 * root DSH session with no project/workline binding. Returns null instead of
 * falling back to any excluded row — callers must surface an honest failure.
 */
export function pickDefaultSelfSession(
  sessions: readonly (ShellSessionRow | SessionDto)[] | null | undefined,
  flagshipBotId: string,
): string | null {
  if (!Array.isArray(sessions) || !text(flagshipBotId)) return null;
  const candidates = sessions.filter((session) => isDefaultSelfSessionCandidate(session, flagshipBotId));
  candidates.sort((a, b) => String(b.lastSeenAt ?? b.openedAt ?? "").localeCompare(String(a.lastSeenAt ?? a.openedAt ?? "")));
  const picked = candidates[0]?.sessionId;
  return typeof picked === "string" ? picked.trim() : null;
}
