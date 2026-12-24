/**
 * M1 Delegation Ledger Storage (`src/storage/m1-delegations-store.ts`).
 *
 * SQLite access for `sf_delegations` (thin ledger), `sf_delegation_wakeups` (durable idempotent
 * follow-up slots), `sf_delegation_transitions` (append-only causal chain), `sf_delegation_state`
 * (event-pump cursor) and `sf_delegation_budgets` (optional per-budget follow-up cap).
 *
 * Mirrors the M1 store conventions: uses the `SqlDatabase` handed in by `SqliteStorage` (never
 * imports `node:sqlite`), validates every write with CHECK/FK constraints from control migration
 * 0020, and is safe to call inside an outer `runControlTx` (re-entrant savepoints).
 */
import { nextId, nowIso } from "../domain/ids.ts";
import {
  DELEGATION_STATUSES,
  isDelegationStatus,
  normalizeDependencies,
  type DelegationBudgetView,
  type DelegationDependency,
  type DelegationEventRow,
  type DelegationStatus,
  type DelegationTransitionView,
  type DelegationView,
  type DelegationWakeupStatus,
  type DelegationWakeupView,
} from "../domain/delegations.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { parseJsonSafe, strOrNull } from "./store-helpers.ts";

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function mapDelegationRow(r: Record<string, unknown>): DelegationView {
  const deps = normalizeDependencies(parseJsonSafe<unknown>(r.depends_on_json, [])) ?? [];
  const scopesRaw = parseJsonSafe<unknown>(r.write_scopes_json, []);
  const writeScopes = Array.isArray(scopesRaw) ? scopesRaw.filter((x): x is string => typeof x === "string") : [];
  return {
    delegationId: String(r.delegation_id),
    projectId: String(r.project_id),
    krId: strOrNull(r.kr_id),
    krVersion: r.kr_version === null || r.kr_version === undefined ? null : Number(r.kr_version),
    streamId: strOrNull(r.stream_id),
    fromSessionUid: strOrNull(r.from_session_uid),
    fromMembershipId: strOrNull(r.from_membership_id),
    toMembershipId: String(r.to_membership_id),
    toSessionUid: strOrNull(r.to_session_uid),
    dependsOn: deps,
    status: String(r.status) as DelegationStatus,
    writeScopes,
    sourceMessageId: strOrNull(r.source_message_id),
    deliveryCondition: String(r.delivery_condition ?? ""),
    maxAutoFollowups: Number(r.max_auto_followups ?? 0),
    budgetRef: strOrNull(r.budget_ref),
    attempts: Number(r.attempts ?? 0),
    lastEventId: strOrNull(r.last_event_id),
    resumeState: asRecord(parseJsonSafe<unknown>(r.resume_state_json, {})),
    evidenceRef: strOrNull(r.evidence_ref),
    blockedReason: strOrNull(r.blocked_reason),
    idempotencyKey: String(r.idempotency_key),
    completedAt: strOrNull(r.completed_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
    rowVersion: Number(r.row_version ?? 1),
  };
}

export function mapMembershipState(r: Record<string, unknown>): DelegationMembershipState {
  return {
    membershipId: String(r.membership_id),
    projectId: String(r.project_id),
    streamId: strOrNull(r.stream_id),
    botId: String(r.bot_id),
    role: String(r.role),
    status: String(r.status),
    sessionUid: strOrNull(r.session_uid),
    runtimeNodeId: strOrNull(r.runtime_node_id),
  };
}

export function mapDelegationWakeupRow(r: Record<string, unknown>): DelegationWakeupView {
  const target = strOrNull(r.target_status);
  return {
    wakeupId: String(r.wakeup_id),
    delegationId: String(r.delegation_id),
    causeKind: String(r.cause_kind),
    causeEventId: strOrNull(r.cause_event_id),
    causeEventSeq: r.cause_event_seq === null || r.cause_event_seq === undefined ? null : Number(r.cause_event_seq),
    eventKey: String(r.event_key),
    targetStatus: target !== null && isDelegationStatus(target) ? target : null,
    prompt: asRecord(parseJsonSafe<unknown>(r.prompt_json, {})),
    status: String(r.status) as DelegationWakeupStatus,
    tries: Number(r.tries ?? 0),
    nextAttemptAt: strOrNull(r.next_attempt_at),
    requestId: strOrNull(r.request_id),
    reason: String(r.reason ?? ""),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export function mapDelegationTransitionRow(r: Record<string, unknown>): DelegationTransitionView {
  return {
    transitionId: String(r.transition_id),
    delegationId: String(r.delegation_id),
    transitionKey: String(r.transition_key),
    cause: String(r.cause),
    eventId: strOrNull(r.event_id),
    eventSeq: r.event_seq === null || r.event_seq === undefined ? null : Number(r.event_seq),
    fromStatus: strOrNull(r.from_status),
    toStatus: String(r.to_status) as DelegationStatus,
    detail: asRecord(parseJsonSafe<unknown>(r.detail_json, {})),
    createdAt: String(r.created_at),
  };
}

export interface NewDelegationRow {
  readonly delegationId: string;
  readonly projectId: string;
  readonly krId: string | null;
  readonly krVersion: number | null;
  readonly streamId: string | null;
  readonly fromSessionUid: string | null;
  readonly fromMembershipId: string | null;
  readonly toMembershipId: string;
  readonly toSessionUid: string | null;
  readonly dependsOn: readonly DelegationDependency[];
  readonly writeScopes: readonly string[];
  readonly sourceMessageId: string | null;
  readonly deliveryCondition: string;
  readonly maxAutoFollowups: number;
  readonly budgetRef: string | null;
  readonly resumeState: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string;
  readonly status?: DelegationStatus;
  readonly createdAt?: string;
}

export interface DelegationPatch {
  readonly status?: DelegationStatus;
  readonly lastEventId?: string | null;
  readonly resumeState?: Readonly<Record<string, unknown>>;
  readonly evidenceRef?: string | null;
  readonly blockedReason?: string | null;
  readonly completedAt?: string | null;
  readonly attempts?: number;
  readonly dependsOn?: readonly DelegationDependency[];
}

export interface DelegationListFilter {
  readonly projectId?: string;
  readonly status?: DelegationStatus | readonly DelegationStatus[];
  readonly krId?: string;
  readonly toMembershipId?: string;
  readonly nonTerminalOnly?: boolean;
}

export interface DelegationProjectState {
  readonly projectId: string;
  readonly key: string;
  readonly name: string;
  readonly status: string;
}

export interface DelegationMembershipState {
  readonly membershipId: string;
  readonly projectId: string;
  readonly streamId: string | null;
  readonly botId: string;
  readonly role: string;
  readonly status: string;
  readonly sessionUid: string | null;
  /**
   * v3.3 membership-scoped runtime location (`sf_project_memberships.runtime_node_id`).
   * Non-null means the seat executes on a remote station; the coordinator only delivers through
   * the local DSH `promptSession` path, so such seats must fail closed (no local fallback).
   */
  readonly runtimeNodeId: string | null;
}

export interface DelegationSessionState {
  readonly sessionUid: string;
  readonly host: string;
  readonly hostSessionId: string;
  readonly botId: string;
  readonly projectId: string | null;
  readonly streamId: string | null;
  readonly status: string;
}

export interface DelegationKrState {
  readonly krId: string;
  readonly projectId: string;
  readonly version: number;
  readonly lifecycle: string;
  readonly streamId: string | null;
}

export interface DelegationDeliveryState {
  readonly deliveryId: string;
  readonly krId: string;
  readonly projectId: string;
  readonly lifecycle: string;
  readonly createdAt: string;
  readonly supersedesDeliveryId: string | null;
}

export interface DelegationWakeContext {
  readonly delegation: DelegationView;
  readonly project: DelegationProjectState | null;
  readonly membership: DelegationMembershipState | null;
  readonly session: DelegationSessionState | null;
  readonly kr: DelegationKrState | null;
}

export interface NewWakeupRow {
  readonly delegationId: string;
  readonly causeKind: string;
  readonly causeEventId: string | null;
  readonly causeEventSeq: number | null;
  readonly eventKey: string;
  readonly targetStatus: DelegationStatus | null;
  readonly prompt: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface NewTransitionRow {
  readonly delegationId: string;
  readonly transitionKey: string;
  readonly cause: string;
  readonly eventId: string | null;
  readonly eventSeq: number | null;
  readonly fromStatus: string | null;
  readonly toStatus: DelegationStatus;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

const SELECT_DELEGATION = "SELECT * FROM sf_delegations";

// ── Delivery claims (P0-13 / SEC-T12) ──────────────────────────────────────────────────────
//
// `sf_delivery_claims` is the durable atomic claim + honest stage ledger for room-message
// delivery to local host sessions. The promoted SQL lives in
// `migration-handoff/wp4-delivery/0001_sf_delivery_claims.sql.draft`; `ensureDeliveryClaimsSchema`
// mirrors that DDL with `IF NOT EXISTS` so the frozen formal migration directory does not block
// the host/tests before the handoff draft is promoted.
//
// Claim granularity = (room message, target session). `claim_key` and `host_request_id` are the
// same deterministic string `room:<roomMessageId>:<targetSessionUid>`; the latter is handed to
// `promptSession` as `requestId` so host-side de-duplication agrees with this ledger.
//
// State semantics:
//   claimed   -> one caller holds the in-flight attempt (lease_expires_at bounds it)
//   accepted  -> promptSession returned ok:true (host SESSION INBOX admitted; NOT peer processed)
//   running   -> host turn evidence observed (user/message consumed for this requestId)
//   delivered -> target turn completed / host explicitly confirmed
//   failed    -> prompt NOT admitted; lease_expires_at is the retry backoff-until timestamp
// Only `claimed` with an expired lease, or `failed` with an expired backoff, may be taken over.
// `accepted` / `running` / `delivered` are already-delivered states and are never re-claimed.
export type DeliveryClaimState = "claimed" | "running" | "accepted" | "delivered" | "failed";

export interface DeliveryClaimView {
  readonly claimKey: string;
  readonly targetSessionUid: string;
  readonly hostRequestId: string;
  readonly state: DeliveryClaimState;
  readonly leaseExpiresAt: string;
  readonly attemptCount: number;
  readonly lastError: string | null;
  readonly alreadyDeliveredViaPrompt: boolean;
  readonly roomMessageId: string | null;
  readonly membershipId: string | null;
  readonly acceptedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimDeliveryInput {
  readonly claimKey: string;
  readonly targetSessionUid: string;
  readonly hostRequestId: string;
  readonly roomMessageId?: string | null;
  readonly membershipId?: string | null;
  readonly now: string;
  readonly leaseMs: number;
}

export interface DeliveryClaimAttemptResult {
  readonly acquired: boolean;
  readonly claim: DeliveryClaimView;
  /** State observed before a takeover; null when this call created the row. */
  readonly previousState: DeliveryClaimState | null;
}

export interface MarkDeliveryAcceptedInput {
  readonly claimKey: string;
  readonly attemptCount: number;
  readonly now: string;
  /** promptSession ok:true status: `queued` = host inbox admitted; `delivered` = explicit host confirmation. */
  readonly hostStatus?: string;
}

export interface MarkDeliveryFailedInput {
  readonly claimKey: string;
  readonly attemptCount: number;
  readonly now: string;
  readonly retryBackoffMs: number;
  readonly error: string;
}

export interface DeliveryClaimFilter {
  readonly targetSessionUid?: string;
  readonly roomMessageId?: string;
  readonly state?: DeliveryClaimState;
}

const DELIVERY_CLAIMS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_delivery_claims (
  claim_key TEXT PRIMARY KEY,
  target_session_uid TEXT NOT NULL,
  host_request_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('claimed', 'running', 'accepted', 'delivered', 'failed')),
  lease_expires_at TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  already_delivered_via_prompt INTEGER NOT NULL DEFAULT 0 CHECK (already_delivered_via_prompt IN (0, 1)),
  room_message_id TEXT,
  membership_id TEXT,
  accepted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_target ON sf_delivery_claims (target_session_uid, state);
CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_message ON sf_delivery_claims (room_message_id, state);
CREATE INDEX IF NOT EXISTS idx_sf_delivery_claims_lease ON sf_delivery_claims (state, lease_expires_at);
`;

/** Terminal-for-claiming lease marker on accepted/running/delivered rows (state already blocks takeover). */
const DELIVERY_CLAIM_SETTLED_LEASE = "9999-12-31T23:59:59.999Z";

export function mapDeliveryClaimRow(r: Record<string, unknown>): DeliveryClaimView {
  return {
    claimKey: String(r.claim_key),
    targetSessionUid: String(r.target_session_uid),
    hostRequestId: String(r.host_request_id),
    state: String(r.state) as DeliveryClaimState,
    leaseExpiresAt: String(r.lease_expires_at),
    attemptCount: Number(r.attempt_count ?? 0),
    lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
    alreadyDeliveredViaPrompt: Number(r.already_delivered_via_prompt ?? 0) === 1,
    roomMessageId: r.room_message_id === null || r.room_message_id === undefined ? null : String(r.room_message_id),
    membershipId: r.membership_id === null || r.membership_id === undefined ? null : String(r.membership_id),
    acceptedAt: r.accepted_at === null || r.accepted_at === undefined ? null : String(r.accepted_at),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

export class M1DelegationsStore {
  private readonly db: SqlDatabase;
  private deliveryClaimsSchemaReady = false;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  /** Re-entrant immediate transaction (savepoint when nested in an engine transaction). */
  runInTransaction<T>(fn: () => T): T {
    return inImmediateTx(this.db, fn);
  }

  // ── Delegations ────────────────────────────────────────────────────────────────────────────

  getDelegation(delegationId: string): DelegationView | null {
    const row = this.db.prepare(`${SELECT_DELEGATION} WHERE delegation_id = ?`).get(delegationId);
    return row ? mapDelegationRow(row) : null;
  }

  getDelegationByIdempotencyKey(key: string): DelegationView | null {
    const row = this.db.prepare(`${SELECT_DELEGATION} WHERE idempotency_key = ?`).get(key);
    return row ? mapDelegationRow(row) : null;
  }

  createDelegation(input: NewDelegationRow): { readonly delegation: DelegationView; readonly created: boolean } {
    return inImmediateTx(this.db, () => {
      const existing = this.getDelegationByIdempotencyKey(input.idempotencyKey);
      if (existing) return { delegation: existing, created: false };
      const now = input.createdAt ?? nowIso();
      this.db
        .prepare(
          `INSERT INTO sf_delegations
             (delegation_id, project_id, kr_id, kr_version, stream_id, from_session_uid, from_membership_id,
              to_membership_id, to_session_uid, depends_on_json, status, write_scopes_json, source_message_id,
              delivery_condition, max_auto_followups, budget_ref, attempts, last_event_id, resume_state_json,
              evidence_ref, blocked_reason, idempotency_key, completed_at, created_at, updated_at, row_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, NULL, NULL, ?, NULL, ?, ?, 1)`,
        )
        .run(
          input.delegationId,
          input.projectId,
          input.krId,
          input.krVersion,
          input.streamId,
          input.fromSessionUid,
          input.fromMembershipId,
          input.toMembershipId,
          input.toSessionUid,
          JSON.stringify(input.dependsOn),
          input.status ?? "queued",
          JSON.stringify(input.writeScopes),
          input.sourceMessageId,
          input.deliveryCondition,
          input.maxAutoFollowups,
          input.budgetRef,
          JSON.stringify(input.resumeState),
          input.idempotencyKey,
          now,
          now,
        );
      return { delegation: this.getDelegation(input.delegationId)!, created: true };
    });
  }

  listDelegations(filter: DelegationListFilter = {}): DelegationView[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.projectId) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
    }
    if (filter.krId) {
      where.push("kr_id = ?");
      params.push(filter.krId);
    }
    if (filter.toMembershipId) {
      where.push("to_membership_id = ?");
      params.push(filter.toMembershipId);
    }
    if (filter.nonTerminalOnly) {
      where.push(`status NOT IN ('done', 'cancelled', 'failed')`);
    }
    const sql = `${SELECT_DELEGATION}${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, delegation_id ASC`;
    return this.db.prepare(sql).all(...params).map(mapDelegationRow);
  }

  /** Optimistic (row_version guarded) patch; returns null when the row is missing or stale. */
  patchDelegation(delegationId: string, expectedRowVersion: number, patch: DelegationPatch, updatedAt?: string): DelegationView | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      if (!isDelegationStatus(patch.status)) throw new Error(`DELEGATION_STATUS_INVALID: ${String(patch.status)}`);
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.lastEventId !== undefined) {
      sets.push("last_event_id = ?");
      params.push(patch.lastEventId);
    }
    if (patch.resumeState !== undefined) {
      sets.push("resume_state_json = ?");
      params.push(JSON.stringify(patch.resumeState));
    }
    if (patch.evidenceRef !== undefined) {
      sets.push("evidence_ref = ?");
      params.push(patch.evidenceRef);
    }
    if (patch.blockedReason !== undefined) {
      sets.push("blocked_reason = ?");
      params.push(patch.blockedReason);
    }
    if (patch.completedAt !== undefined) {
      sets.push("completed_at = ?");
      params.push(patch.completedAt);
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      params.push(patch.attempts);
    }
    if (patch.dependsOn !== undefined) {
      sets.push("depends_on_json = ?");
      params.push(JSON.stringify(patch.dependsOn));
    }
    if (sets.length === 0) return this.getDelegation(delegationId);
    sets.push("updated_at = ?", "row_version = row_version + 1");
    params.push(updatedAt ?? nowIso(), delegationId, expectedRowVersion);
    const res = this.db
      .prepare(`UPDATE sf_delegations SET ${sets.join(", ")} WHERE delegation_id = ? AND row_version = ?`)
      .run(...params);
    if (Number(res.changes) === 0) return null;
    return this.getDelegation(delegationId);
  }

  // ── Live binding reads (used by the coordinator's fail-closed gates) ───────────────────────

  getProjectState(projectId: string): DelegationProjectState | null {
    const r = this.db.prepare("SELECT project_id, key, name, status FROM sf_projects WHERE project_id = ?").get(projectId);
    if (!r) return null;
    return { projectId: String(r.project_id), key: String(r.key), name: String(r.name), status: String(r.status) };
  }

  getMembershipState(membershipId: string): DelegationMembershipState | null {
    const r = this.db
      .prepare(
        "SELECT membership_id, project_id, stream_id, bot_id, role, status, session_uid, runtime_node_id FROM sf_project_memberships WHERE membership_id = ?",
      )
      .get(membershipId);
    if (!r) return null;
    return mapMembershipState(r);
  }

  /** Active membership of one project bound to a given session (used to authenticate BOT senders). */
  findActiveMembershipBySessionUid(projectId: string, sessionUid: string): DelegationMembershipState | null {
    const r = this.db
      .prepare(
        "SELECT membership_id, project_id, stream_id, bot_id, role, status, session_uid, runtime_node_id FROM sf_project_memberships WHERE project_id = ? AND session_uid = ? AND status = 'active' LIMIT 1",
      )
      .get(projectId, sessionUid);
    return r ? mapMembershipState(r) : null;
  }

  getSessionState(sessionUid: string): DelegationSessionState | null {
    const r = this.db
      .prepare("SELECT session_uid, host, session_id, bot_id, project_id, stream_id, status FROM sf_sessions WHERE session_uid = ?")
      .get(sessionUid);
    if (!r) return null;
    return {
      sessionUid: String(r.session_uid),
      host: String(r.host),
      hostSessionId: String(r.session_id),
      botId: String(r.bot_id),
      projectId: strOrNull(r.project_id),
      streamId: strOrNull(r.stream_id),
      status: String(r.status),
    };
  }

  getKrState(krId: string): DelegationKrState | null {
    const r = this.db
      .prepare("SELECT kr_id, project_id, version, lifecycle, stream_id FROM sf_project_key_results WHERE kr_id = ?")
      .get(krId);
    if (!r) return null;
    return {
      krId: String(r.kr_id),
      projectId: String(r.project_id),
      version: Number(r.version ?? 1),
      lifecycle: String(r.lifecycle ?? "legacy_unreviewed"),
      streamId: strOrNull(r.stream_id),
    };
  }

  getKrDeliveryState(deliveryId: string): DelegationDeliveryState | null {
    const r = this.db
      .prepare(
        "SELECT delivery_id, kr_id, project_id, lifecycle, created_at, supersedes_delivery_id FROM sf_kr_deliveries WHERE delivery_id = ?",
      )
      .get(deliveryId);
    if (!r) return null;
    return {
      deliveryId: String(r.delivery_id),
      krId: String(r.kr_id),
      projectId: String(r.project_id),
      lifecycle: String(r.lifecycle),
      createdAt: String(r.created_at),
      supersedesDeliveryId: strOrNull(r.supersedes_delivery_id),
    };
  }

  getStreamProjectId(streamId: string): string | null {
    const r = this.db.prepare("SELECT project_id FROM sf_streams WHERE stream_id = ?").get(streamId);
    return r ? String(r.project_id) : null;
  }

  getRoomMessageState(messageId: string): { readonly messageId: string; readonly roomId: string; readonly projectId: string | null } | null {
    const r = this.db
      .prepare(
        `SELECT m.message_id, m.room_id, r.project_id
         FROM sf_room_messages m LEFT JOIN sf_rooms r ON r.room_id = m.room_id
         WHERE m.message_id = ?`,
      )
      .get(messageId);
    if (!r) return null;
    return { messageId: String(r.message_id), roomId: String(r.room_id), projectId: strOrNull(r.project_id) };
  }

  getDelegationContext(delegationId: string): DelegationWakeContext | null {
    const delegation = this.getDelegation(delegationId);
    if (!delegation) return null;
    const project = this.getProjectState(delegation.projectId);
    const membership = this.getMembershipState(delegation.toMembershipId);
    const sessionUid = membership?.sessionUid ?? delegation.toSessionUid;
    const session = sessionUid ? this.getSessionState(sessionUid) : null;
    const kr = delegation.krId ? this.getKrState(delegation.krId) : null;
    return { delegation, project, membership, session, kr };
  }

  // ── Wakeups ───────────────────────────────────────────────────────────────────────────────

  getWakeup(wakeupId: string): DelegationWakeupView | null {
    const r = this.db.prepare("SELECT * FROM sf_delegation_wakeups WHERE wakeup_id = ?").get(wakeupId);
    return r ? mapDelegationWakeupRow(r) : null;
  }

  listWakeups(delegationId?: string): DelegationWakeupView[] {
    const rows = delegationId
      ? this.db.prepare("SELECT * FROM sf_delegation_wakeups WHERE delegation_id = ? ORDER BY created_at ASC, wakeup_id ASC").all(delegationId)
      : this.db.prepare("SELECT * FROM sf_delegation_wakeups ORDER BY created_at ASC, wakeup_id ASC").all();
    return rows.map(mapDelegationWakeupRow);
  }

  /**
   * Insert one wakeup slot. Idempotent on (delegation_id, event_key) and never stacks a second
   * open slot behind an undelivered one: returns `created:false` with the pre-existing row.
   */
  insertWakeup(input: NewWakeupRow): { readonly wakeup: DelegationWakeupView; readonly created: boolean } {
    return inImmediateTx(this.db, () => {
      const existingByKey = this.db
        .prepare("SELECT * FROM sf_delegation_wakeups WHERE delegation_id = ? AND event_key = ?")
        .get(input.delegationId, input.eventKey);
      if (existingByKey) return { wakeup: mapDelegationWakeupRow(existingByKey), created: false };
      const open = this.db
        .prepare(
          "SELECT * FROM sf_delegation_wakeups WHERE delegation_id = ? AND status IN ('pending', 'delivering') LIMIT 1",
        )
        .get(input.delegationId);
      if (open) return { wakeup: mapDelegationWakeupRow(open), created: false };
      const wakeupId = nextId("delegationWakeup");
      this.db
        .prepare(
          `INSERT INTO sf_delegation_wakeups
             (wakeup_id, delegation_id, cause_kind, cause_event_id, cause_event_seq, event_key, target_status,
              prompt_json, status, tries, next_attempt_at, request_id, reason, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, '', ?, ?)`,
        )
        .run(
          wakeupId,
          input.delegationId,
          input.causeKind,
          input.causeEventId,
          input.causeEventSeq,
          input.eventKey,
          input.targetStatus,
          JSON.stringify(input.prompt),
          input.createdAt,
          input.createdAt,
        );
      return { wakeup: this.getWakeup(wakeupId)!, created: true };
    });
  }

  /** Atomically claim the oldest due pending wakeup (pending -> delivering, tries += 1). */
  claimNextWakeup(now: string): DelegationWakeupView | null {
    return inImmediateTx(this.db, () => {
      const row = this.db
        .prepare(
          `SELECT wakeup_id FROM sf_delegation_wakeups
           WHERE status = 'pending' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
           ORDER BY created_at ASC, wakeup_id ASC LIMIT 1`,
        )
        .get(now);
      if (!row) return null;
      const id = String(row.wakeup_id);
      const res = this.db
        .prepare(
          "UPDATE sf_delegation_wakeups SET status = 'delivering', tries = tries + 1, updated_at = ? WHERE wakeup_id = ? AND status = 'pending'",
        )
        .run(now, id);
      if (Number(res.changes) === 0) return null;
      return this.getWakeup(id);
    });
  }

  updateWakeup(
    wakeupId: string,
    patch: {
      readonly status?: DelegationWakeupStatus;
      readonly requestId?: string | null;
      readonly reason?: string;
      readonly nextAttemptAt?: string | null;
      readonly prompt?: Readonly<Record<string, unknown>>;
      readonly tries?: number;
    },
    updatedAt: string,
  ): DelegationWakeupView | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.requestId !== undefined) {
      sets.push("request_id = ?");
      params.push(patch.requestId);
    }
    if (patch.reason !== undefined) {
      sets.push("reason = ?");
      params.push(patch.reason);
    }
    if (patch.nextAttemptAt !== undefined) {
      sets.push("next_attempt_at = ?");
      params.push(patch.nextAttemptAt);
    }
    if (patch.prompt !== undefined) {
      sets.push("prompt_json = ?");
      params.push(JSON.stringify(patch.prompt));
    }
    if (patch.tries !== undefined) {
      sets.push("tries = ?");
      params.push(patch.tries);
    }
    if (sets.length === 0) return this.getWakeup(wakeupId);
    sets.push("updated_at = ?");
    params.push(updatedAt, wakeupId);
    this.db.prepare(`UPDATE sf_delegation_wakeups SET ${sets.join(", ")} WHERE wakeup_id = ?`).run(...params);
    return this.getWakeup(wakeupId);
  }

  /** Cancel every still-pending wakeup of a delegation (delivering rows are settled by caller). */
  cancelPendingWakeups(delegationId: string, reason: string, now: string): number {
    const res = this.db
      .prepare(
        "UPDATE sf_delegation_wakeups SET status = 'cancelled', reason = ?, updated_at = ? WHERE delegation_id = ? AND status = 'pending'",
      )
      .run(reason, now, delegationId);
    return Number(res.changes);
  }

  /**
   * Boot recovery: a `delivering` row from a previous process may already have been admitted by
   * the host. Never re-deliver it; mark uncertain so the delegation can be blocked (fail-closed).
   */
  markStaleDeliveringUncertain(reason: string, now: string): DelegationWakeupView[] {
    return inImmediateTx(this.db, () => {
      const rows = this.db.prepare("SELECT * FROM sf_delegation_wakeups WHERE status = 'delivering'").all();
      const views = rows.map(mapDelegationWakeupRow);
      if (views.length > 0) {
        this.db
          .prepare("UPDATE sf_delegation_wakeups SET status = 'uncertain', reason = ?, updated_at = ? WHERE status = 'delivering'")
          .run(reason, now);
      }
      return views;
    });
  }

  // ── Transitions (append-only causal chain) ────────────────────────────────────────────────

  recordTransition(input: NewTransitionRow): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO sf_delegation_transitions
           (transition_id, delegation_id, transition_key, cause, event_id, event_seq, from_status, to_status, detail_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nextId("delegationTransition"),
        input.delegationId,
        input.transitionKey,
        input.cause,
        input.eventId,
        input.eventSeq,
        input.fromStatus,
        input.toStatus,
        JSON.stringify(input.detail),
        input.createdAt,
      );
    return Number(res.changes) > 0;
  }

  listTransitions(delegationId: string): DelegationTransitionView[] {
    return this.db
      .prepare("SELECT * FROM sf_delegation_transitions WHERE delegation_id = ? ORDER BY created_at ASC, transition_id ASC")
      .all(delegationId)
      .map(mapDelegationTransitionRow);
  }

  // ── Budgets ───────────────────────────────────────────────────────────────────────────────

  getBudget(budgetRef: string): DelegationBudgetView | null {
    const r = this.db.prepare("SELECT * FROM sf_delegation_budgets WHERE budget_ref = ?").get(budgetRef);
    if (!r) return null;
    return {
      budgetRef: String(r.budget_ref),
      maxFollowups: Number(r.max_followups),
      usedFollowups: Number(r.used_followups),
      updatedAt: String(r.updated_at),
    };
  }

  setBudget(budgetRef: string, maxFollowups: number, now: string = nowIso()): DelegationBudgetView {
    this.db
      .prepare(
        `INSERT INTO sf_delegation_budgets (budget_ref, max_followups, used_followups, updated_at)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(budget_ref) DO UPDATE SET max_followups = excluded.max_followups, updated_at = excluded.updated_at`,
      )
      .run(budgetRef, Math.max(0, Math.trunc(maxFollowups)), now);
    return this.getBudget(budgetRef)!;
  }

  /** Atomically consume one follow-up unit; false when the budget is exhausted or missing. */
  consumeBudget(budgetRef: string, now: string): boolean {
    const res = this.db
      .prepare(
        "UPDATE sf_delegation_budgets SET used_followups = used_followups + 1, updated_at = ? WHERE budget_ref = ? AND used_followups < max_followups",
      )
      .run(now, budgetRef);
    return Number(res.changes) > 0;
  }

  // ── Event pump ────────────────────────────────────────────────────────────────────────────

  getEventCursor(): number {
    const r = this.db.prepare("SELECT last_event_seq FROM sf_delegation_state WHERE singleton = 1").get();
    return r ? Number(r.last_event_seq) : 0;
  }

  setEventCursor(seq: number, now: string): void {
    this.db
      .prepare(
        `INSERT INTO sf_delegation_state (singleton, last_event_seq, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET last_event_seq = excluded.last_event_seq, updated_at = excluded.updated_at`,
      )
      .run(seq, now);
  }

  listEventsAfterSeq(seq: number, limit: number): DelegationEventRow[] {
    const rows = this.db
      .prepare("SELECT seq, event_id, ts, type, payload, subject, actor FROM sf_events WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(seq, limit);
    return rows.map((r) => ({
      seq: Number(r.seq),
      eventId: String(r.event_id),
      ts: String(r.ts),
      type: String(r.type),
      payload: asRecord(parseJsonSafe<unknown>(r.payload, {})),
      subject: asRecord(parseJsonSafe<unknown>(r.subject, {})),
      actor: asRecord(parseJsonSafe<unknown>(r.actor, {})),
    }));
  }

  // ── Delivery claims (P0-13 / SEC-T12) ──────────────────────────────────────────────────────

  /** Idempotent schema bootstrap mirroring the handoff draft SQL (see file header). */
  ensureDeliveryClaimsSchema(): void {
    if (this.deliveryClaimsSchemaReady) return;
    this.db.exec(DELIVERY_CLAIMS_SCHEMA_SQL);
    this.deliveryClaimsSchemaReady = true;
  }

  /**
   * Atomic claim / conditional takeover in one `BEGIN IMMEDIATE` transaction.
   * Exactly one concurrent caller can win a fresh claim; takeover is only possible for
   * `claimed` rows with an expired lease or `failed` rows whose retry backoff elapsed.
   */
  claimOrTakeoverDelivery(input: ClaimDeliveryInput): DeliveryClaimAttemptResult {
    this.ensureDeliveryClaimsSchema();
    const leaseMs = Number.isFinite(input.leaseMs) && input.leaseMs > 0 ? Math.floor(input.leaseMs) : 30_000;
    const parsedNow = Date.parse(input.now);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const leaseUntil = new Date(nowMs + leaseMs).toISOString();
    return inImmediateTx(this.db, () => {
      const inserted = this.db
        .prepare(
          `INSERT INTO sf_delivery_claims
             (claim_key, target_session_uid, host_request_id, state, lease_expires_at, attempt_count,
              last_error, already_delivered_via_prompt, room_message_id, membership_id, accepted_at,
              created_at, updated_at)
           VALUES (?, ?, ?, 'claimed', ?, 1, NULL, 0, ?, ?, NULL, ?, ?)
           ON CONFLICT(claim_key) DO NOTHING`,
        )
        .run(
          input.claimKey,
          input.targetSessionUid,
          input.hostRequestId,
          leaseUntil,
          input.roomMessageId ?? null,
          input.membershipId ?? null,
          input.now,
          input.now,
        );
      if (Number(inserted.changes) === 1) {
        return { acquired: true, claim: this.getDeliveryClaim(input.claimKey)!, previousState: null };
      }
      const existing = this.getDeliveryClaim(input.claimKey);
      if (!existing) {
        // Cannot happen inside this transaction; fail closed rather than prompting without a row.
        throw new Error(`DELIVERY_CLAIM_MISSING: ${input.claimKey}`);
      }
      const observedState = existing.state;
      const leaseExpired = existing.leaseExpiresAt <= input.now;
      const takeover = (observedState === "claimed" || observedState === "failed") && leaseExpired;
      if (!takeover) {
        return { acquired: false, claim: existing, previousState: observedState };
      }
      // Guarded by the observed state + attempt_count: a losing concurrent writer never mutates.
      const taken = this.db
        .prepare(
          `UPDATE sf_delivery_claims
              SET state = 'claimed', lease_expires_at = ?, attempt_count = attempt_count + 1,
                  last_error = NULL, updated_at = ?
            WHERE claim_key = ? AND state = ? AND attempt_count = ?`,
        )
        .run(leaseUntil, input.now, input.claimKey, observedState, existing.attemptCount);
      if (Number(taken.changes) !== 1) {
        return {
          acquired: false,
          claim: this.getDeliveryClaim(input.claimKey) ?? existing,
          previousState: observedState,
        };
      }
      return { acquired: true, claim: this.getDeliveryClaim(input.claimKey)!, previousState: observedState };
    });
  }

  /**
   * Host inbox admitted (`promptSession` ok:true). Sets `already_delivered_via_prompt = 1` so the
   * role-context injector never repeats this body; the state stays honest (`accepted`, or
   * `delivered` only when the host explicitly returned that status).
   */
  markDeliveryAccepted(input: MarkDeliveryAcceptedInput): DeliveryClaimView | null {
    this.ensureDeliveryClaimsSchema();
    const explicit = input.hostStatus === "delivered";
    const res = this.db
      .prepare(
        `UPDATE sf_delivery_claims
            SET state = ?, already_delivered_via_prompt = 1, accepted_at = ?, last_error = NULL,
                lease_expires_at = ?, updated_at = ?
          WHERE claim_key = ? AND attempt_count = ? AND state = 'claimed'`,
      )
      .run(
        explicit ? "delivered" : "accepted",
        input.now,
        DELIVERY_CLAIM_SETTLED_LEASE,
        input.now,
        input.claimKey,
        input.attemptCount,
      );
    return Number(res.changes) === 1 ? this.getDeliveryClaim(input.claimKey) : null;
  }

  /** Prompt NOT admitted to the host queue: `failed` + retry backoff until lease_expires_at. */
  markDeliveryFailed(input: MarkDeliveryFailedInput): DeliveryClaimView | null {
    this.ensureDeliveryClaimsSchema();
    const backoffMs =
      Number.isFinite(input.retryBackoffMs) && input.retryBackoffMs >= 0
        ? Math.floor(input.retryBackoffMs)
        : 5_000;
    const parsedNow = Date.parse(input.now);
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
    const backoffUntil = new Date(nowMs + backoffMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE sf_delivery_claims
            SET state = 'failed', lease_expires_at = ?, last_error = ?, updated_at = ?
          WHERE claim_key = ? AND attempt_count = ? AND state = 'claimed'`,
      )
      .run(backoffUntil, input.error.slice(0, 1000), input.now, input.claimKey, input.attemptCount);
    return Number(res.changes) === 1 ? this.getDeliveryClaim(input.claimKey) : null;
  }

  /** Real turn evidence (host `user/message` matched this requestId): accepted -> running. */
  markDeliveryConsumed(claimKey: string, now: string): DeliveryClaimView | null {
    this.ensureDeliveryClaimsSchema();
    const res = this.db
      .prepare(
        `UPDATE sf_delivery_claims SET state = 'running', updated_at = ?
          WHERE claim_key = ? AND state = 'accepted'`,
      )
      .run(now, claimKey);
    return Number(res.changes) === 1 ? this.getDeliveryClaim(claimKey) : null;
  }

  /** Target turn completed (or host explicit confirmation): accepted/running -> delivered. */
  markDeliveryDelivered(claimKey: string, now: string): DeliveryClaimView | null {
    this.ensureDeliveryClaimsSchema();
    const res = this.db
      .prepare(
        `UPDATE sf_delivery_claims SET state = 'delivered', updated_at = ?
          WHERE claim_key = ? AND state IN ('accepted', 'running', 'claimed')`,
      )
      .run(now, claimKey);
    return Number(res.changes) === 1 ? this.getDeliveryClaim(claimKey) : null;
  }

  /**
   * Turn error AFTER host admission: record the audit error but keep the delivered-state row
   * (never flip back to `failed`, which would allow the same prompt to be sent again).
   */
  recordDeliveryTurnError(claimKey: string, now: string, error: string): boolean {
    this.ensureDeliveryClaimsSchema();
    const res = this.db
      .prepare(
        `UPDATE sf_delivery_claims SET last_error = ?, updated_at = ?
          WHERE claim_key = ? AND state IN ('accepted', 'running')`,
      )
      .run(error.slice(0, 1000), now, claimKey);
    return Number(res.changes) === 1;
  }

  getDeliveryClaim(claimKey: string): DeliveryClaimView | null {
    this.ensureDeliveryClaimsSchema();
    const row = this.db.prepare("SELECT * FROM sf_delivery_claims WHERE claim_key = ?").get(claimKey);
    return row ? mapDeliveryClaimRow(row) : null;
  }

  listDeliveryClaims(filter: DeliveryClaimFilter = {}): DeliveryClaimView[] {
    this.ensureDeliveryClaimsSchema();
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.targetSessionUid) {
      where.push("target_session_uid = ?");
      params.push(filter.targetSessionUid);
    }
    if (filter.roomMessageId) {
      where.push("room_message_id = ?");
      params.push(filter.roomMessageId);
    }
    if (filter.state) {
      where.push("state = ?");
      params.push(filter.state);
    }
    const sql = `SELECT * FROM sf_delivery_claims${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at ASC, claim_key ASC`;
    return this.db.prepare(sql).all(...params).map(mapDeliveryClaimRow);
  }

  /**
   * Room messages already handed to any of the given target sessions via promptSession.
   * Used by project-role-context to avoid injecting the same body a second time.
   */
  listDeliveredRoomMessageIds(targetSessionUids: readonly string[]): string[] {
    this.ensureDeliveryClaimsSchema();
    const clean = [...new Set(targetSessionUids.map((s) => (typeof s === "string" ? s.trim() : "")).filter((s) => s.length > 0))];
    if (clean.length === 0) return [];
    const placeholders = clean.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT DISTINCT room_message_id FROM sf_delivery_claims
          WHERE target_session_uid IN (${placeholders})
            AND already_delivered_via_prompt = 1
            AND state IN ('accepted', 'running', 'delivered')
            AND room_message_id IS NOT NULL AND room_message_id <> ''`,
      )
      .all(...clean);
    return rows.map((r) => String(r.room_message_id));
  }
}

export { DELEGATION_STATUSES };
