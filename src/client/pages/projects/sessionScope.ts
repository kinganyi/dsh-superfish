/**
 * v3.1 — Pure derived session-scope classification (`src/client/pages/projects/sessionScope.ts`).
 *
 * No schema change, no "exemption" flag. A session bound to an active PM membership is derived
 * as project-level (「项目级（PM）」) — it is NOT an unassigned-workstream session.
 *  - Exact binding first: active `role='pm'` membership whose `sessionUid` equals the session.
 *  - Legacy fallback: active PM membership with no bound sessionUid, only when that BOT has no
 *    other active membership in the project AND the session is a project session with no stream.
 *    A casual session of a BOT whose PM slot is pinned to another session never inherits PM scope.
 */

export interface SessionScopeMembershipLike {
  readonly membershipId?: string;
  readonly projectId: string;
  readonly role: "pm" | "leader" | "worker";
  readonly botId: string;
  readonly sessionUid: string | null;
  readonly status: "active" | "inactive";
  readonly streamId?: string | null;
}

export interface SessionScopeSessionLike {
  readonly sessionUid: string;
  readonly botId: string;
  readonly projectId?: string | null;
  readonly streamId: string | null;
}

export interface SessionScopeStreamLike {
  readonly streamId: string;
  readonly status?: string;
}

export type SessionScopeKind = "stream" | "project_pm" | "unassigned";

export function classifySessionScope(
  session: SessionScopeSessionLike,
  memberships: readonly SessionScopeMembershipLike[],
  streams: readonly SessionScopeStreamLike[],
): SessionScopeKind {
  const active = memberships.filter((m) => m.status === "active" && m.projectId === session.projectId);
  const activePms = active.filter((m) => m.role === "pm");

  // 1. Exact PM binding is authoritative and outranks any historical `stream_id` left on the
  //    session row by older versions (new PM claims clear it, migrations do not rewrite it).
  //    The Owner ruling: grouping derives from the active PM membership's exact sessionUid.
  const exact = activePms.find((m) => m.sessionUid !== null && m.sessionUid === session.sessionUid);
  if (exact) return "project_pm";

  // 2. A real, still-existing workstream.
  if (session.streamId) {
    const matchesStream = streams.some((st) => st.streamId === session.streamId);
    if (matchesStream) return "stream";
  }

  if (activePms.length === 0) return "unassigned";

  // 3. Project-level streaming never includes sessions pinned to a stream (legacy PM fallback
  //    and ordinary sessions require a stream-less session).
  if (session.streamId) return "unassigned";

  // 4. Legacy fallback: an unbound PM slot (sessionUid == null) only covers a stream-less project
  //    session of the same BOT when that BOT has no other active role in the project.
  const legacyPm = activePms.find((m) => m.sessionUid === null || m.sessionUid === "");
  if (!legacyPm || legacyPm.botId !== session.botId) return "unassigned";
  const otherRoles = active.filter(
    (m) => m.botId === session.botId && m.membershipId !== legacyPm.membershipId,
  );
  if (otherRoles.length > 0) return "unassigned";

  return "project_pm";
}

export interface GroupedProjectSessions<T extends SessionScopeSessionLike> {
  readonly byStream: ReadonlyMap<string, readonly T[]>;
  readonly projectPm: readonly T[];
  readonly unassigned: readonly T[];
}

/**
 * Pure grouping used by `SessionLog`: stream-bound sessions go to their workstream, PM-bound
 * stream-less sessions go to the dedicated project-level group, everything else is unassigned.
 */
export function groupProjectSessions<T extends SessionScopeSessionLike>(
  sessions: readonly T[],
  memberships: readonly SessionScopeMembershipLike[],
  streams: readonly SessionScopeStreamLike[],
): GroupedProjectSessions<T> {
  const byStream = new Map<string, T[]>();
  for (const s of streams) byStream.set(s.streamId, []);
  const projectPm: T[] = [];
  const unassigned: T[] = [];
  for (const s of sessions) {
    const kind = classifySessionScope(s, memberships, streams);
    if (kind === "stream" && s.streamId && byStream.has(s.streamId)) {
      byStream.get(s.streamId)!.push(s);
    } else if (kind === "project_pm") {
      projectPm.push(s);
    } else {
      unassigned.push(s);
    }
  }
  return { byStream, projectPm, unassigned };
}
