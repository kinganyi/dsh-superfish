/**
 * Pure session-membership kernel (`src/domain/session-membership.ts`).
 *
 * A project membership seat is bound to one exact native session. Session ownership/claims
 * (`sf_sessions.project_id` / `stream_id`) only associate a session with a project workstream;
 * they never grant a seat. This module has ZERO Node/fs/host/client imports and is safe to
 * import from both the server and browser bundles.
 *
 * `matchActiveSessionMembership` is the single matching rule for authorization (tool gates,
 * project library access): only an active membership whose exact session identity, project and
 * BOT all match qualifies. It NEVER falls back to a same-BOT seat and returns null on ambiguity
 * (0 or >1 matches). The display-only legacy helper `resolveRoomMessageMember` is the only place
 * that tolerates a missing sessionUid for old room-message rows; it must never authorize writes.
 */

/** Structural subset of `ProjectMembershipView` / `ProjectMembershipDto` needed for matching. */
export interface SessionMembershipLike {
  readonly membershipId?: string;
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  readonly hostSessionId?: string | null;
  readonly status?: string | null;
  readonly role?: string | null;
  readonly streamId?: string | null;
  readonly streamName?: string | null;
  readonly botName?: string | null;
}

/** Structural subset of `RoomMessageDto` used by the display-only member resolver. */
export interface RoomMessageSpeakerLike {
  readonly sessionUid?: string | null;
  readonly botId?: string | null;
  readonly botName?: string | null;
  readonly actor?: string | null;
  readonly deliveryDetail?: Readonly<Record<string, unknown>> | null;
}

export interface ActiveSessionMembershipQuery {
  /** Authoritative internal session id (`sf_sessions.session_uid`). */
  readonly sessionUid?: string | null;
  /** Native host session id (`sf_sessions.session_id`); host-only lookup is allowed only without sessionUid. */
  readonly hostSessionId?: string | null;
  /** When supplied, the membership must belong to this BOT. */
  readonly botId?: string | null;
  /** When supplied, the membership must belong to this project. */
  readonly projectId?: string | null;
}

export type RoomMessageMemberBasis = "session_exact" | "legacy_bot_unique" | "system" | "none";

export interface RoomMessageMemberResolution<T extends SessionMembershipLike> {
  readonly member: T | null;
  readonly basis: RoomMessageMemberBasis;
}

function cleanId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Returns the unique active membership bound to the exact session + (optional) project/BOT.
 *
 * Rules, in order:
 *  1. only `status === "active"` memberships qualify;
 *  2. a supplied `projectId` must equal the seat's project;
 *  3. a supplied `botId` must equal the seat's BOT;
 *  4. a supplied `sessionUid` must equal the seat's `sessionUid` (and, when both the seat and the
 *     query carry a hostSessionId, they must also agree);
 *  5. only when NO `sessionUid` is supplied may the exact `hostSessionId` be used as the binding key;
 *  6. zero or multiple matches return null. There is no BOT-only fallback and no role/default-BOT
 *     fallback.
 */
export function matchActiveSessionMembership<T extends SessionMembershipLike>(
  memberships: readonly T[],
  query: ActiveSessionMembershipQuery,
): T | null {
  const sessionUid = cleanId(query?.sessionUid);
  const hostSessionId = cleanId(query?.hostSessionId);
  const projectId = cleanId(query?.projectId);
  const botId = cleanId(query?.botId);
  if (!sessionUid && !hostSessionId) return null;
  if (!Array.isArray(memberships) || memberships.length === 0) return null;

  const matches = memberships.filter((membership) => {
    if (!membership || membership.status !== "active") return false;
    if (projectId && cleanId(membership.projectId) !== projectId) return false;
    if (botId && cleanId(membership.botId) !== botId) return false;

    const memberSessionUid = cleanId(membership.sessionUid);
    const memberHostSessionId = cleanId(membership.hostSessionId);
    if (sessionUid) {
      if (memberSessionUid !== sessionUid) return false;
      if (hostSessionId && memberHostSessionId && memberHostSessionId !== hostSessionId) return false;
      return true;
    }
    // Host-only exact lookup: only reached when the caller supplied no sessionUid at all.
    return memberHostSessionId === hostSessionId;
  });

  return matches.length === 1 ? matches[0]! : null;
}

/**
 * Display-only member resolution for room messages (role badge / speaker lookup).
 *
 * - System messages never get a member seat badge.
 * - A message carrying `sessionUid` is matched strictly by exact session (plus BOT/project when
 *   supplied); if nothing matches, the caller must show a neutral "unmatched" state instead of
 *   borrowing a same-BOT PM/leader seat.
 * - Legacy rows without `sessionUid` may use a same-BOT seat ONLY when exactly one active seat
 *   (within the optional project) has that BOT. This is a historical display compatibility rule and
 *   MUST NOT be used for any authorization, write, or dispatch decision.
 */
export function resolveRoomMessageMember<T extends SessionMembershipLike>(
  message: RoomMessageSpeakerLike,
  memberships: readonly T[],
  options?: { readonly projectId?: string | null },
): RoomMessageMemberResolution<T> {
  const origin = message?.deliveryDetail && typeof message.deliveryDetail.senderOrigin === "string"
    ? message.deliveryDetail.senderOrigin.trim().toLowerCase()
    : "";
  if (origin === "system") return { member: null, basis: "system" };

  const sessionUid = cleanId(message?.sessionUid);
  const projectId = cleanId(options?.projectId);
  const botId = cleanId(message?.botId);
  if (sessionUid) {
    const member = matchActiveSessionMembership(memberships, {
      sessionUid,
      botId: botId || null,
      projectId: projectId || null,
    });
    return member ? { member, basis: "session_exact" } : { member: null, basis: "none" };
  }

  if (!botId || !Array.isArray(memberships)) return { member: null, basis: "none" };
  const legacyMatches = memberships.filter((membership) =>
    membership
    && membership.status === "active"
    && cleanId(membership.botId) === botId
    && (!projectId || cleanId(membership.projectId) === projectId));
  if (legacyMatches.length === 1) {
    return { member: legacyMatches[0]!, basis: "legacy_bot_unique" };
  }
  return { member: null, basis: "none" };
}

/**
 * Short display code for a native host session id.
 * `session-f5a28e0e-55a7-4c3b-9a10-0123456789ab` -> `f5a28e0e`;
 * internal `ses_...` ids fall back to their last 8 characters; empty/missing -> "".
 */
export function shortHostSessionId(id: string | null | undefined): string {
  const raw = typeof id === "string" ? id.trim() : "";
  if (!raw) return "";
  if (/^ses_/i.test(raw)) return raw.slice(-8);
  const core = /^session-/i.test(raw) ? raw.slice("session-".length) : raw;
  const dash = core.indexOf("-");
  const head = dash >= 0 ? core.slice(0, dash) : core;
  return head.slice(0, 8).toLowerCase();
}
