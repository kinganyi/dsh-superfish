/**
 * v3.1 P1-1 — role-session retirement contract shared by the domain engine, host sync bridge
 * and storage auto-match guard.
 *
 * When a role session is retired (binding/provision compensation, membership rebind, membership
 * removal, stream-leader/PM clear) `sf_sessions` keeps its row as a local tombstone:
 *   status = 'closed', project_id = NULL, stream_id = NULL, close_reason = <one of the reasons below>.
 *
 * The host session is archived through DSH `workspaceRegistry.archiveSession(id, {stopActivity:true})`
 * when available. Even when that fails or has not been mirrored yet, the tombstone must prevent
 * `syncExistingHostSessions` / `SessionRuntime` host events from resurrecting the row to active/idle,
 * and `upsertSession` must not auto-attach it to a project by cwd.
 *
 * Protection is lifted only when the session is explicitly re-bound to an active membership or
 * explicitly reactivated by a caller (status no longer `closed`). No schema change was needed.
 */
export const ROLE_RETIREMENT_CLOSE_REASONS: readonly string[] = Object.freeze([
  "role_session_retired",
  "role_provision_failed",
  "role_assign_failed",
  "bind_membership_failed",
  "membership_rebound",
  "membership_removed",
  "stream_leader_replaced",
  "stream_leader_cleared",
  "project_pm_cleared",
]);

const ROLE_RETIREMENT_CLOSE_REASON_SET: ReadonlySet<string> = new Set(ROLE_RETIREMENT_CLOSE_REASONS);

/** True when `reason` marks a closed role-session tombstone (see module docs). */
export function isRoleRetirementCloseReason(reason: unknown): reason is string {
  return typeof reason === "string" && ROLE_RETIREMENT_CLOSE_REASON_SET.has(reason.trim());
}

/**
 * Result a host retirement hook may return. Returning `void`/undefined is treated as `archived`.
 *  - archived: `archiveSession` completed (durably archived, stop requested)
 *  - already_archived: host resolved without further work
 *  - missing: the host no longer knows the session (benign, nothing to archive)
 *  - unavailable: the host exposes no archive capability (benign local tombstone still holds)
 * Throwing/rejecting is treated as `failed` (never rolls back the local retirement).
 */
export type HostSessionArchiveStatus = "archived" | "already_archived" | "missing" | "unavailable";

export interface HostSessionArchiveHookResult {
  readonly status: HostSessionArchiveStatus;
  readonly detail?: string;
}

export type HostSessionRetireHook = (
  hostSessionId: string,
  reason: string,
) => Promise<HostSessionArchiveHookResult | void> | HostSessionArchiveHookResult | void;

export type RoleSessionHostRetireStatus =
  | "pending"
  | "archived"
  | "already_archived"
  | "missing"
  | "unavailable"
  | "skipped"
  | "failed";

/** Testable host-archive state tracked for each retired role session. */
export interface RoleSessionHostRetireOutcome {
  readonly sessionUid: string;
  readonly host: string;
  readonly hostSessionId: string | null;
  readonly reason: string;
  readonly status: RoleSessionHostRetireStatus;
  /** true = no host-archive failure (archived / already_archived / missing / skipped). */
  readonly ok: boolean;
  readonly error: string | null;
  readonly at: string;
}
