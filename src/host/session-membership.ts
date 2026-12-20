/**
 * Host-side strict session membership resolution (`src/host/session-membership.ts`).
 *
 * Tool gates that act on behalf of a real host session must first resolve:
 *   exact native host session (host=dsh, root, non-archived, active/idle)
 *   + active target project
 *   + unique active membership bound to the exact sessionUid/projectId/botId.
 *
 * The pure matching rule lives in `src/domain/session-membership.ts` and is shared with
 * `LibraryService.forSession`, so project resources and steering speech cannot drift apart.
 * This helper performs NO writes and never consults BOT-only / default-BOT role fallbacks.
 */
import type { EngineForTools } from "../domain/engine.ts";
import type { ProjectMembershipView } from "../domain/project-governance.ts";
import type { SessionView } from "../domain/projects.ts";
import { matchActiveSessionMembership } from "../domain/session-membership.ts";

export type SessionMembershipEngine = Pick<
  EngineForTools,
  "getSessionByHostId" | "getProjectDetail" | "listProjectMemberships"
>;

export type SessionMembershipDenialReason =
  | "NO_HOST_SESSION"
  | "SESSION_UNKNOWN"
  | "SESSION_NOT_ROOT"
  | "SESSION_ARCHIVED"
  | "SESSION_INACTIVE"
  | "SESSION_BOT_MISSING"
  | "SESSION_IDENTITY_MISMATCH"
  | "PROJECT_NOT_FOUND"
  | "PROJECT_NOT_ACTIVE"
  | "MEMBERSHIP_LOOKUP_FAILED"
  | "NO_ACTIVE_MEMBERSHIP";

export type SessionMembershipResolution =
  | {
      readonly ok: true;
      readonly session: SessionView;
      readonly membership: ProjectMembershipView;
      readonly projectId: string;
    }
  | {
      readonly ok: false;
      readonly reason: SessionMembershipDenialReason;
    };

export interface ResolveSessionMembershipParams {
  /** Native host session id extracted from the trusted tool exec context. */
  readonly hostSessionId: string;
  /** Target project id (or key); its current status must be active. */
  readonly projectId: string;
  /** Authoritative internal sessionUid from actor resolution, when available. */
  readonly sessionUid?: string | null;
  /** Authoritative BOT id from actor resolution, when available. */
  readonly botId?: string | null;
}

export function resolveSessionMembership(
  engine: SessionMembershipEngine,
  params: ResolveSessionMembershipParams,
): SessionMembershipResolution {
  const hostSessionId = typeof params.hostSessionId === "string" ? params.hostSessionId.trim() : "";
  const targetProject = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!hostSessionId) return { ok: false, reason: "NO_HOST_SESSION" };
  if (!targetProject) return { ok: false, reason: "PROJECT_NOT_FOUND" };

  const sessionRes = engine.getSessionByHostId("dsh", hostSessionId);
  const session = sessionRes && sessionRes.ok ? sessionRes.data : null;
  if (!session || session.host !== "dsh" || session.sessionId !== hostSessionId) {
    return { ok: false, reason: "SESSION_UNKNOWN" };
  }
  if (session.parentSessionUid !== null) {
    return { ok: false, reason: "SESSION_NOT_ROOT" };
  }
  if (session.hostArchived === true) {
    return { ok: false, reason: "SESSION_ARCHIVED" };
  }
  if (session.status !== "active" && session.status !== "idle") {
    return { ok: false, reason: "SESSION_INACTIVE" };
  }
  const sessionBotId = typeof session.botId === "string" ? session.botId.trim() : "";
  if (!sessionBotId) {
    return { ok: false, reason: "SESSION_BOT_MISSING" };
  }
  const expectedSessionUid = typeof params.sessionUid === "string" ? params.sessionUid.trim() : "";
  if (expectedSessionUid && expectedSessionUid !== session.sessionUid) {
    return { ok: false, reason: "SESSION_IDENTITY_MISMATCH" };
  }
  const expectedBotId = typeof params.botId === "string" ? params.botId.trim() : "";
  if (expectedBotId && expectedBotId !== sessionBotId) {
    return { ok: false, reason: "SESSION_IDENTITY_MISMATCH" };
  }

  const detailRes = engine.getProjectDetail(targetProject);
  const detail = detailRes && detailRes.ok ? detailRes.data : null;
  if (!detail || !detail.project) {
    return { ok: false, reason: "PROJECT_NOT_FOUND" };
  }
  if (detail.project.status !== "active") {
    return { ok: false, reason: "PROJECT_NOT_ACTIVE" };
  }
  const projectId = detail.project.projectId;
  const membershipsRes = engine.listProjectMemberships(projectId);
  if (!membershipsRes || !membershipsRes.ok) {
    return { ok: false, reason: "MEMBERSHIP_LOOKUP_FAILED" };
  }
  const membership = matchActiveSessionMembership(membershipsRes.data, {
    sessionUid: session.sessionUid,
    hostSessionId,
    projectId,
    botId: sessionBotId,
  });
  if (!membership) {
    return { ok: false, reason: "NO_ACTIVE_MEMBERSHIP" };
  }
  return { ok: true, session, membership, projectId };
}
