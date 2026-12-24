/**
 * P0-05 / P0-06: New capability approval ticket store and controlled execution pump.
 *
 * Writes ONLY `sf_capability_approval_tickets` and `sf_capability_execution_commands` (plus
 * append-only `sf_audit` / `sf_events` hash-chain entries). Never writes the legacy `0043` table.
 *
 *  - `args_json` holds a canonical JSON envelope `{ args, scope, stableKey, targetSessionId, originThreadId }`
 *    (sorted keys, compact separators, <= 64 KiB). Tool arguments survive process restarts.
 *  - `action_digest` binds capabilityId + stableKey + scope + argsCanonical + targetSessionId +
 *    originThreadId via canonical JSON + SHA-256. Decimal/money values must be supplied as strings.
 *  - `consumeTicketAndEnqueueCommandTx` is pure synchronous SQL with zero `await` and no nested
 *    transaction open of its own: callers wrap it in `inImmediateTx(db, ...)` so the ticket CAS
 *    (`status='pending' AND expires_at > now`), command INSERT and audit event commit atomically.
 *  - `CapabilityExecutionPump` never starts a background timer on import; callers explicitly call
 *    `runOnce()` (or `drainQueuedCommands`). Each command is claimed once (`queued -> running` CAS,
 *    `attempt_count + 1`), digest-checked against the persisted ticket snapshot, and its handler is
 *    invoked at most once. Ticket status stays `consumed` forever; failed write/egress commands are
 *    never auto-retried.
 */
import { randomBytes } from "node:crypto";
import { canonicalJson, computeEventHash, EVENT_SCHEMA, GENESIS_HASH } from "../domain/events-hashchain.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId } from "../domain/ids.ts";
import { redactSecrets, type GovernanceAuditEntry, type HumanGateAuditSink } from "../domain/governance-kernel.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase, storeDatabaseOf } from "./store-database.ts";

export type ApprovalTicketStatus = "pending" | "consumed" | "denied" | "cancelled" | "expired";
export type ApprovalTicketRiskClass = "read" | "write" | "egress" | "execute" | "destructive";
export type ApprovalTicketCloseReason =
  | "CONSUMED"
  | "OWNER_DENIED"
  | "OWNER_CANCELLED"
  | "REQUEST_ABORTED"
  | "APPROVAL_TIMEOUT";

export const DEFAULT_APPROVAL_WAIT_TTL_MS = 24 * 60 * 60 * 1000;
export const MIN_APPROVAL_WAIT_TTL_MS = 5 * 60 * 1000;
export const MAX_APPROVAL_WAIT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Y1: a `running` command whose row has not been touched for this long is stale (executor lost). */
export const DEFAULT_STALE_RUNNING_MS = 60_000;
export const APPROVAL_TICKET_ARGS_JSON_MAX_CHARS = 65_536;
export const APPROVAL_TICKET_ARGS_JSON_MAX_BYTES = 65_536;

export interface ApprovalTicketRecord {
  readonly id: string;
  readonly ownerId: string;
  readonly botId: string | null;
  readonly sessionId: string;
  readonly agentId: string;
  readonly callId: string;
  readonly capabilityId: string;
  readonly actionDigest: string;
  readonly argsJson: string;
  readonly summaryZh: string;
  readonly riskClass: ApprovalTicketRiskClass;
  readonly status: ApprovalTicketStatus;
  readonly decision: "allow" | "deny" | null;
  readonly closeReason: ApprovalTicketCloseReason | null;
  readonly closedByKind: "human" | "runtime" | null;
  readonly humanActorId: string | null;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly consumedAt: string | null;
  readonly executionCommandId: string | null;
}

export interface CapabilityExecutionCommandRecord {
  readonly commandId: string;
  readonly ticketId: string;
  readonly actionDigest: string;
  readonly state: "queued" | "running" | "succeeded" | "failed";
  readonly attemptCount: number;
  readonly resultSummaryJson: string | null;
  readonly errorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** C1: one boot-time snapshot row of a command still `running` from a previous runtime. */
export interface LegacyRunningCommandSnapshot {
  readonly commandId: string;
  readonly updatedAtMs: number;
}

export interface CreatePendingTicketInput {
  readonly ownerId: string;
  readonly botId?: string | null;
  readonly sessionId: string;
  readonly agentId: string;
  readonly callId: string;
  readonly capabilityId: string;
  readonly stableKey?: string | null;
  readonly scope?: string | null;
  readonly args: unknown;
  readonly summaryZh: string;
  readonly riskClass: ApprovalTicketRiskClass;
  readonly requestedAt?: string;
  readonly ttlMs?: number;
  readonly actionDigest?: string;
  readonly targetSessionId?: string | null;
  readonly originThreadId?: string | null;
}

export interface ConsumeAndEnqueueInput {
  readonly ticketId: string;
  readonly humanActorId: string;
  readonly commandId?: string;
  readonly nowIso?: string;
}

export interface ApprovalTicketStoreOptions {
  readonly now?: () => string;
  readonly newTicketId?: () => string;
  readonly newCommandId?: () => string;
}

export class ApprovalTicketError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ApprovalTicketError";
    this.code = code;
  }
}

const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const TICKET_STATUSES = new Set<string>(["pending", "consumed", "denied", "cancelled", "expired"]);
const RISK_CLASSES = new Set<string>(["read", "write", "egress", "execute", "destructive"]);

export interface TicketArgsEnvelope {
  readonly args: unknown;
  readonly scope: string | null;
  readonly stableKey: string | null;
  readonly targetSessionId: string | null;
  readonly originThreadId: string | null;
}

export function parseIsoStrict(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length !== 24 || !ISO_UTC_RE.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new ApprovalTicketError(`INVALID_TIMESTAMP:${label}`);
  }
  return value;
}

export function computeCapabilityActionDigest(input: {
  readonly capabilityId: string;
  readonly stableKey?: string | null;
  readonly scope?: string | null;
  readonly args: unknown;
  readonly targetSessionId?: string | null;
  readonly originThreadId?: string | null;
}): string {
  return sha256Hex(canonicalJson({
    capabilityId: input.capabilityId,
    stableKey: input.stableKey ?? null,
    scope: input.scope ?? null,
    argsCanonical: input.args,
    targetSessionId: input.targetSessionId ?? null,
    originThreadId: input.originThreadId ?? null,
  }));
}

export function serializeTicketArgsEnvelope(envelope: TicketArgsEnvelope): string {
  const json = canonicalJson({
    args: envelope.args,
    scope: envelope.scope,
    stableKey: envelope.stableKey,
    targetSessionId: envelope.targetSessionId,
    originThreadId: envelope.originThreadId,
  });
  if (json.length > APPROVAL_TICKET_ARGS_JSON_MAX_CHARS
    || Buffer.byteLength(json, "utf8") > APPROVAL_TICKET_ARGS_JSON_MAX_BYTES) {
    throw new ApprovalTicketError("TICKET_ARGS_TOO_LARGE");
  }
  return json;
}

export function parseTicketArgsEnvelope(argsJson: string): TicketArgsEnvelope {
  const parsed = JSON.parse(argsJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !("args" in parsed)) {
    throw new ApprovalTicketError("TICKET_ARGS_ENVELOPE_INVALID");
  }
  const strOrNull = (v: unknown): string | null => (typeof v === "string" ? v : null);
  return Object.freeze({
    args: parsed.args,
    scope: strOrNull(parsed.scope),
    stableKey: strOrNull(parsed.stableKey),
    targetSessionId: strOrNull(parsed.targetSessionId),
    originThreadId: strOrNull(parsed.originThreadId),
  });
}

export function recomputeTicketActionDigest(ticket: ApprovalTicketRecord): string {
  const env = parseTicketArgsEnvelope(ticket.argsJson);
  return computeCapabilityActionDigest({
    capabilityId: ticket.capabilityId,
    stableKey: env.stableKey,
    scope: env.scope,
    args: env.args,
    targetSessionId: env.targetSessionId,
    originThreadId: env.originThreadId,
  });
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

function mapTicketRow(row: Record<string, unknown>): ApprovalTicketRecord {
  return Object.freeze({
    id: String(row.id),
    ownerId: String(row.owner_id),
    botId: strOrNull(row.bot_id),
    sessionId: String(row.session_id),
    agentId: String(row.agent_id),
    callId: String(row.call_id),
    capabilityId: String(row.capability_id),
    actionDigest: String(row.action_digest),
    argsJson: String(row.args_json),
    summaryZh: String(row.summary_zh),
    riskClass: String(row.risk_class) as ApprovalTicketRiskClass,
    status: String(row.status) as ApprovalTicketStatus,
    decision: (row.decision === null ? null : String(row.decision)) as "allow" | "deny" | null,
    closeReason: (row.close_reason === null ? null : String(row.close_reason)) as ApprovalTicketCloseReason | null,
    closedByKind: (row.closed_by_kind === null ? null : String(row.closed_by_kind)) as "human" | "runtime" | null,
    humanActorId: strOrNull(row.human_actor_id),
    requestedAt: String(row.requested_at),
    expiresAt: String(row.expires_at),
    decidedAt: strOrNull(row.decided_at),
    consumedAt: strOrNull(row.consumed_at),
    executionCommandId: strOrNull(row.execution_command_id),
  });
}

function mapCommandRow(row: Record<string, unknown>): CapabilityExecutionCommandRecord {
  return Object.freeze({
    commandId: String(row.command_id),
    ticketId: String(row.ticket_id),
    actionDigest: String(row.action_digest),
    state: String(row.state) as CapabilityExecutionCommandRecord["state"],
    attemptCount: Number(row.attempt_count),
    resultSummaryJson: strOrNull(row.result_summary_json),
    errorCode: strOrNull(row.error_code),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

const TICKET_COLUMNS = [
  "id", "owner_id", "bot_id", "session_id", "agent_id", "call_id", "capability_id",
  "action_digest", "args_json", "summary_zh", "risk_class", "status", "decision", "close_reason",
  "closed_by_kind", "human_actor_id", "requested_at", "expires_at", "decided_at", "consumed_at",
  "execution_command_id",
].join(", ");

const COMMAND_COLUMNS = [
  "command_id", "ticket_id", "action_digest", "state", "attempt_count",
  "result_summary_json", "error_code", "created_at", "updated_at",
].join(", ");

/** Pure synchronous SQL audit insert (safe inside an outer immediate transaction). */
export function insertAuditRowSql(db: SqlDatabase, entry: GovernanceAuditEntry, tsIso: string): { auditId: string } {
  const auditId = nextId("audit");
  const written = db.prepare(`
    INSERT INTO sf_audit (
      audit_id, ts, actor_kind, actor_id, action, target_kind, target_id,
      decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    auditId, tsIso, entry.actorKind, entry.actorId, entry.action, entry.targetKind, entry.targetId,
    entry.decision, entry.reason, entry.traceId, entry.eventId ?? null,
    entry.onBehalfOf ?? null, entry.recordedBy ?? "dsh-superfish", entry.delegationRef ?? null,
  );
  if (Number(written.changes) !== 1) throw new ApprovalTicketError("AUDIT_NOT_WRITTEN");
  return { auditId };
}

/** Pure synchronous hash-chain event append (payload restricted to non-secret identifiers/digests). */
function insertEventSql(
  db: SqlDatabase,
  input: {
    type: string;
    actorId: string;
    subjectId: string;
    payload: Record<string, unknown>;
    refs: ReadonlyArray<{ kind: string; id: string }>;
    tsIso: string;
  },
): void {
  if (input.refs.length === 0) throw new ApprovalTicketError("EVENT_REFS_REQUIRED");
  const last = db.prepare("SELECT hash FROM sf_events ORDER BY seq DESC LIMIT 1").get();
  const prevHash = last ? String(last.hash) : GENESIS_HASH;
  const eventId = nextId("event");
  const traceId = nextId("trace");
  const actor = canonicalJson({ kind: "human", id: input.actorId });
  const subject = canonicalJson({ kind: "capability_approval_ticket", id: input.subjectId });
  const payload = canonicalJson(input.payload);
  const trace = canonicalJson({ trace_id: traceId });
  const refs = canonicalJson(input.refs);
  const hash = computeEventHash({
    event_id: eventId,
    ts: input.tsIso,
    type: input.type,
    actor: JSON.parse(actor),
    subject: JSON.parse(subject),
    payload: JSON.parse(payload),
    cause_event_id: null,
    refs: JSON.parse(refs),
    schema: EVENT_SCHEMA,
    trace: JSON.parse(trace),
    prev_hash: prevHash,
  });
  const res = db.prepare(`
    INSERT INTO sf_events (
      event_id, ts, type, payload, cause_event_id, refs, schema, trace, prev_hash, hash, actor, subject
    ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, input.tsIso, input.type, payload, refs, EVENT_SCHEMA, trace, prevHash, hash, actor, subject);
  if (Number(res.changes) !== 1) throw new ApprovalTicketError("EVENT_NOT_WRITTEN");
  const seq = Number(res.lastInsertRowid);
  const refStmt = db.prepare("INSERT OR IGNORE INTO sf_event_refs (event_seq, ref_kind, ref_id) VALUES (?, ?, ?)");
  for (const ref of input.refs) refStmt.run(seq, ref.kind, ref.id);
}

export const LEGACY_OPEN_GRANT_CUTOVER_SQL = `
INSERT INTO sf_audit (
  audit_id, ts, actor_kind, actor_id, action, target_kind, target_id,
  decision, reason, trace_id, event_id, on_behalf_of, recorded_by, delegation_ref
)
SELECT
  'audit_cutover_' || g.id,
  ?,
  'principal',
  'runtime:p0-cutover',
  'P0_CUTOVER_LEGACY_OPEN_GRANT',
  'companion_capability_grant',
  g.id,
  'deny',
  'P0_CUTOVER_LEGACY_OPEN_GRANT',
  'cutover_' || g.id,
  NULL,
  NULL,
  'runtime:p0-cutover',
  'P0_CUTOVER_LEGACY_OPEN_GRANT'
FROM sf_companion_capability_grants g
WHERE g.outcome = 'issued'
  AND g.consumed_at IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM sf_audit a
    WHERE a.audit_id = 'audit_cutover_' || g.id
       OR (a.action = 'P0_CUTOVER_LEGACY_OPEN_GRANT' AND a.target_id = g.id)
  )
`;

export class ApprovalTicketStore {
  private readonly db: SqlDatabase;
  private readonly nowFn: () => string;
  private readonly newTicketIdFn: () => string;
  private readonly newCommandIdFn: () => string;
  readonly auditSink: HumanGateAuditSink;

  constructor(db: SqlDatabase, options: ApprovalTicketStoreOptions = {}) {
    this.db = db;
    this.nowFn = options.now ?? (() => new Date().toISOString());
    this.newTicketIdFn = options.newTicketId ?? (() => `crq_${randomBytes(18).toString("base64url")}`);
    this.newCommandIdFn = options.newCommandId ?? (() => `cec_${randomBytes(18).toString("base64url")}`);
    this.auditSink = {
      appendAudit: (entry: GovernanceAuditEntry) => insertAuditRowSql(this.db, entry, this.currentIso()),
    };
    registerStoreDatabase(this, db);
  }

  nowIso(): string {
    return this.currentIso();
  }

  private currentIso(): string {
    const raw = this.nowFn();
    const ms = Date.parse(raw);
    if (!Number.isFinite(ms)) throw new ApprovalTicketError("CLOCK_INVALID");
    return new Date(ms).toISOString();
  }

  runInImmediateTx<T>(fn: () => T): T {
    return inImmediateTx(this.db, fn);
  }

  get(ticketId: string): ApprovalTicketRecord | null {
    if (typeof ticketId !== "string" || ticketId.length === 0) return null;
    const row = this.db.prepare(`SELECT ${TICKET_COLUMNS} FROM sf_capability_approval_tickets WHERE id = ?`).get(ticketId);
    return row ? mapTicketRow(row) : null;
  }

  findByCallKey(sessionId: string, callId: string, ownerId?: string): ApprovalTicketRecord | null {
    const row = ownerId !== undefined
      ? this.db.prepare(`SELECT ${TICKET_COLUMNS} FROM sf_capability_approval_tickets WHERE owner_id = ? AND session_id = ? AND call_id = ?`).get(ownerId, sessionId, callId)
      : this.db.prepare(`SELECT ${TICKET_COLUMNS} FROM sf_capability_approval_tickets WHERE session_id = ? AND call_id = ? LIMIT 1`).get(sessionId, callId);
    return row ? mapTicketRow(row) : null;
  }

  list(options: { status?: ApprovalTicketStatus; limit?: number; offset?: number; ownerId?: string } = {}): ApprovalTicketRecord[] {
    const status = options.status;
    if (status !== undefined && !TICKET_STATUSES.has(status)) throw new ApprovalTicketError("INVALID_TICKET_STATUS");
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 50)));
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const where: string[] = [];
    const params: unknown[] = [];
    if (status !== undefined) { where.push("status = ?"); params.push(status); }
    if (options.ownerId !== undefined) { where.push("owner_id = ?"); params.push(options.ownerId); }
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db.prepare(
      `SELECT ${TICKET_COLUMNS} FROM sf_capability_approval_tickets ${clause} ORDER BY expires_at ASC, rowid ASC LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    return rows.map(mapTicketRow);
  }

  countPending(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM sf_capability_approval_tickets WHERE status = 'pending'").get();
    return Number(row?.n ?? 0);
  }

  createPendingTicket(input: CreatePendingTicketInput): ApprovalTicketRecord {
    if (!input || typeof input !== "object") throw new ApprovalTicketError("TICKET_INVALID");
    if (typeof input.ownerId !== "string" || input.ownerId.trim().length === 0) throw new ApprovalTicketError("TICKET_INVALID");
    if (!RISK_CLASSES.has(input.riskClass)) throw new ApprovalTicketError("TICKET_INVALID");
    if (typeof input.summaryZh !== "string" || input.summaryZh.trim().length === 0) throw new ApprovalTicketError("TICKET_INVALID");
    for (const [label, val] of [["sessionId", input.sessionId], ["agentId", input.agentId], ["callId", input.callId], ["capabilityId", input.capabilityId]] as const) {
      if (typeof val !== "string" || val.length === 0 || /\s/.test(val)) throw new ApprovalTicketError(`TICKET_INVALID:${label}`);
    }
    const requestedIso = parseIsoStrict(input.requestedAt ?? this.currentIso(), "requestedAt");
    const requestedMs = Date.parse(requestedIso);
    const ttlMs = input.ttlMs ?? DEFAULT_APPROVAL_WAIT_TTL_MS;
    if (typeof ttlMs !== "number" || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_APPROVAL_WAIT_TTL_MS) {
      throw new ApprovalTicketError("TICKET_TTL_INVALID");
    }
    const expiresIso = new Date(requestedMs + ttlMs).toISOString();
    // Y2: `args: undefined` must serialize to a valid envelope whose `args` key exists (`{}`).
    const ticketArgs = input.args === undefined ? {} : input.args;
    const argsJson = serializeTicketArgsEnvelope({
      args: ticketArgs,
      scope: input.scope ?? null,
      stableKey: input.stableKey ?? null,
      targetSessionId: input.targetSessionId ?? input.sessionId,
      originThreadId: input.originThreadId ?? null,
    });
    const actionDigest = input.actionDigest ?? computeCapabilityActionDigest({
      capabilityId: input.capabilityId,
      stableKey: input.stableKey ?? null,
      scope: input.scope ?? null,
      args: ticketArgs,
      targetSessionId: input.targetSessionId ?? input.sessionId,
      originThreadId: input.originThreadId ?? null,
    });
    if (!HEX64_RE.test(actionDigest)) throw new ApprovalTicketError("ACTION_DIGEST_INVALID");
    const id = this.newTicketIdFn();

    this.db.prepare(`
      INSERT INTO sf_capability_approval_tickets (
        id, owner_id, bot_id, session_id, agent_id, call_id, capability_id,
        action_digest, args_json, summary_zh, risk_class, status,
        decision, close_reason, closed_by_kind, human_actor_id,
        requested_at, expires_at, decided_at, consumed_at, execution_command_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?, NULL, NULL, NULL)
    `).run(
      id, input.ownerId, input.botId ?? null, input.sessionId, input.agentId, input.callId, input.capabilityId,
      actionDigest, argsJson, input.summaryZh, input.riskClass, requestedIso, expiresIso,
    );
    const created = this.get(id);
    if (!created) throw new ApprovalTicketError("TICKET_INSERT_FAILED");
    return created;
  }

  closePendingTicket(
    ticketId: string,
    reason: Exclude<ApprovalTicketCloseReason, "CONSUMED">,
    context: { nowIso?: string; humanActorId?: string | null } = {},
  ): { changed: boolean; ticket: ApprovalTicketRecord | null } {
    const nowIso = parseIsoStrict(context.nowIso ?? this.currentIso(), "nowIso");
    let status: ApprovalTicketStatus;
    let decision: string | null;
    let closedByKind: "human" | "runtime";
    let humanActorId: string | null;
    let cmp = ">";
    if (reason === "OWNER_CANCELLED") {
      status = "cancelled"; decision = null; closedByKind = "human";
      humanActorId = typeof context.humanActorId === "string" ? context.humanActorId.trim() : "";
      if (!humanActorId) throw new ApprovalTicketError("OWNER_ACTOR_REQUIRED");
    } else if (reason === "OWNER_DENIED") {
      status = "denied"; decision = "deny"; closedByKind = "human";
      humanActorId = typeof context.humanActorId === "string" ? context.humanActorId.trim() : "";
      if (!humanActorId) throw new ApprovalTicketError("OWNER_ACTOR_REQUIRED");
    } else if (reason === "REQUEST_ABORTED") {
      status = "cancelled"; decision = null; closedByKind = "runtime"; humanActorId = null;
    } else if (reason === "APPROVAL_TIMEOUT") {
      status = "expired"; decision = null; closedByKind = "runtime"; humanActorId = null;
      cmp = "<=";
    } else {
      throw new ApprovalTicketError("CLOSE_REASON_INVALID");
    }
    const res = this.db.prepare(`
      UPDATE sf_capability_approval_tickets
         SET status = ?, decision = ?, close_reason = ?, closed_by_kind = ?, human_actor_id = ?, decided_at = ?
       WHERE id = ? AND status = 'pending' AND expires_at ${cmp} ?
    `).run(status, decision, reason, closedByKind, humanActorId, nowIso, ticketId, nowIso);
    return { changed: Number(res.changes) === 1, ticket: this.get(ticketId) };
  }

  /**
   * Runtime wait-window timeout: close a still-pending ticket as APPROVAL_TIMEOUT now (without
   * waiting for expires_at). Used when the loop's local wait ends and the model is told cancelled.
   */
  expirePendingTicketOnWaitTimeout(ticketId: string, nowIsoInput?: string): { changed: boolean; ticket: ApprovalTicketRecord | null } {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    const res = this.db.prepare(`
      UPDATE sf_capability_approval_tickets
         SET status = 'expired', decision = NULL, close_reason = 'APPROVAL_TIMEOUT', closed_by_kind = 'runtime',
             human_actor_id = NULL, decided_at = ?
       WHERE id = ? AND status = 'pending'
    `).run(nowIso, ticketId);
    return { changed: Number(res.changes) === 1, ticket: this.get(ticketId) };
  }

  sweepExpiredTickets(nowIsoInput?: string): number {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    return inImmediateTx(this.db, () => {
      const res = this.db.prepare(`
        UPDATE sf_capability_approval_tickets
           SET status = 'expired', decision = NULL, close_reason = 'APPROVAL_TIMEOUT',
               closed_by_kind = 'runtime', human_actor_id = NULL, decided_at = ?
         WHERE status = 'pending' AND expires_at <= ?
      `).run(nowIso, nowIso);
      return Number(res.changes);
    });
  }

  /** Both delivery paths compete for the very same pending -> consumed transition. */
  private markConsumedTx(ticketId: string, humanActorId: string, nowIso: string, commandId: string): ApprovalTicketRecord {
    if (typeof humanActorId !== "string" || humanActorId.trim().length === 0) {
      throw new ApprovalTicketError("OWNER_ACTOR_REQUIRED");
    }
    const updated = this.db.prepare(`
      UPDATE sf_capability_approval_tickets
         SET status = 'consumed', decision = 'allow', close_reason = 'CONSUMED', closed_by_kind = 'human',
             human_actor_id = ?, decided_at = ?, consumed_at = ?, execution_command_id = ?
       WHERE id = ? AND status = 'pending' AND expires_at > ?
    `).run(humanActorId, nowIso, nowIso, commandId, ticketId, nowIso);

    if (Number(updated.changes) !== 1) {
      const existing = this.get(ticketId);
      throw new ApprovalTicketError(existing ? "TICKET_ALREADY_SETTLED" : "GRANT_REQUEST_NOT_FOUND");
    }

    const ticket = this.get(ticketId);
    if (!ticket) throw new ApprovalTicketError("GRANT_REQUEST_NOT_FOUND");
    return ticket;
  }

  private recordConsumptionTx(ticket: ApprovalTicketRecord, humanActorId: string, nowIso: string, mode: "direct" | "queued"): void {
    insertAuditRowSql(this.db, {
      actorKind: "human",
      actorId: humanActorId,
      action: "capability_approval_ticket_consume",
      targetKind: "capability_approval_ticket",
      targetId: ticket.id,
      decision: "allow",
      reason: "CONSUMED",
      traceId: nextId("trace"),
      onBehalfOf: mode === "direct" ? ticket.ownerId : "human:owner",
      recordedBy: mode === "direct" ? "capability_pep" : "panel:human_gate",
      delegationRef: mode === "direct" ? `human_gate:ticket_direct:${ticket.id}` : `human_gate:ticket_consume:${ticket.actionDigest.slice(0, 16)}`,
    }, nowIso);
    insertEventSql(this.db, {
      type: "capability_approval_ticket.consumed",
      actorId: humanActorId,
      subjectId: ticket.id,
      payload: Object.freeze({
        ticketId: ticket.id,
        actionDigest: ticket.actionDigest,
        human_actor_id: humanActorId,
        ...(mode === "direct" ? { executionMode: mode } : {}),
      }),
      refs: [{ kind: "capability_approval_ticket", id: ticket.id }],
      tsIso: nowIso,
    });
  }

  /**
   * For the trusted PEP adapter after human approval and caller binding checks. A successful
   * return must be durable before the handler runs; a nested savepoint is not a commit.
   * No command is enqueued and a failed/interrupted handler must not reuse this ticket.
   */
  consumeForDirectExecution(input: {
    readonly ticketId: string;
    readonly expectedActionDigest: string;
    readonly humanActorId: string;
    readonly nowIso?: string;
  }): ApprovalTicketRecord {
    const { ticketId, expectedActionDigest, humanActorId } = input;
    if (this.db.isTransaction) throw new ApprovalTicketError("DIRECT_CONSUME_REQUIRES_COMMIT");
    return inImmediateTx(this.db, () => {
      const nowIso = parseIsoStrict(input.nowIso ?? this.currentIso(), "nowIso");
      const ticket = this.get(ticketId);
      if (!ticket) throw new ApprovalTicketError("GRANT_REQUEST_NOT_FOUND");
      if (ticket.status !== "pending" || ticket.expiresAt <= nowIso) throw new ApprovalTicketError("TICKET_ALREADY_SETTLED");
      if (ticket.actionDigest !== expectedActionDigest || recomputeTicketActionDigest(ticket) !== ticket.actionDigest) {
        throw new ApprovalTicketError("ACTION_DIGEST_MISMATCH");
      }
      // Migration 0046 requires a unique non-null execution ID, not a command row.
      const consumed = this.markConsumedTx(ticketId, humanActorId, nowIso, `direct:${ticketId}`);
      this.recordConsumptionTx(consumed, humanActorId, nowIso, "direct");
      return consumed;
    });
  }

  /**
   * Pure synchronous CAS ticket consumption + persistent command enqueue + hash-chain/audit write.
   * MUST be called inside an outer `inImmediateTx(db, ...)`. Zero async work, zero model/file I/O.
   */
  consumeTicketAndEnqueueCommandTx(input: ConsumeAndEnqueueInput): { ticket: ApprovalTicketRecord; command: CapabilityExecutionCommandRecord } {
    const nowIso = parseIsoStrict(input.nowIso ?? this.currentIso(), "nowIso");
    const commandId = input.commandId ?? this.newCommandIdFn();
    const ticket = this.markConsumedTx(input.ticketId, input.humanActorId, nowIso, commandId);
    this.db.prepare(`
      INSERT INTO sf_capability_execution_commands (
        command_id, ticket_id, action_digest, state, attempt_count,
        result_summary_json, error_code, created_at, updated_at
      ) VALUES (?, ?, ?, 'queued', 0, NULL, NULL, ?, ?)
    `).run(commandId, input.ticketId, ticket.actionDigest, nowIso, nowIso);
    this.recordConsumptionTx(ticket, input.humanActorId, nowIso, "queued");

    const command = this.getCommand(commandId);
    if (!command) throw new ApprovalTicketError("COMMAND_INSERT_FAILED");
    return { ticket, command };
  }

  consumeAndEnqueue(input: ConsumeAndEnqueueInput): { ticket: ApprovalTicketRecord; command: CapabilityExecutionCommandRecord } {
    return inImmediateTx(this.db, () => this.consumeTicketAndEnqueueCommandTx(input));
  }

  getCommand(commandId: string): CapabilityExecutionCommandRecord | null {
    const row = this.db.prepare(`SELECT ${COMMAND_COLUMNS} FROM sf_capability_execution_commands WHERE command_id = ?`).get(commandId);
    return row ? mapCommandRow(row) : null;
  }

  getCommandByTicket(ticketId: string): CapabilityExecutionCommandRecord | null {
    const row = this.db.prepare(`SELECT ${COMMAND_COLUMNS} FROM sf_capability_execution_commands WHERE ticket_id = ?`).get(ticketId);
    return row ? mapCommandRow(row) : null;
  }

  listCommands(options: { state?: string; limit?: number } = {}): CapabilityExecutionCommandRecord[] {
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
    const rows = options.state !== undefined
      ? this.db.prepare(`SELECT ${COMMAND_COLUMNS} FROM sf_capability_execution_commands WHERE state = ? ORDER BY created_at ASC, command_id ASC LIMIT ?`).all(options.state, limit)
      : this.db.prepare(`SELECT ${COMMAND_COLUMNS} FROM sf_capability_execution_commands ORDER BY created_at ASC, command_id ASC LIMIT ?`).all(limit);
    return rows.map(mapCommandRow);
  }

  claimNextQueuedCommand(nowIsoInput?: string): CapabilityExecutionCommandRecord | null {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    return inImmediateTx(this.db, () => {
      const candidate = this.db.prepare(
        `SELECT command_id FROM sf_capability_execution_commands WHERE state = 'queued' ORDER BY created_at ASC, command_id ASC LIMIT 1`,
      ).get();
      if (!candidate) return null;
      const commandId = String(candidate.command_id);
      const res = this.db.prepare(`
        UPDATE sf_capability_execution_commands
           SET state = 'running', attempt_count = attempt_count + 1, updated_at = ?
         WHERE command_id = ? AND state = 'queued'
      `).run(nowIso, commandId);
      if (Number(res.changes) !== 1) return null;
      return this.getCommand(commandId);
    });
  }

  completeCommand(
    commandId: string,
    outcome: "succeeded" | "failed",
    options: { resultSummaryJson?: string | null; errorCode?: string | null; nowIso?: string } = {},
  ): CapabilityExecutionCommandRecord {
    const nowIso = parseIsoStrict(options.nowIso ?? this.currentIso(), "nowIso");
    const errorCode = outcome === "failed" ? (options.errorCode ?? "HANDLER_EXECUTION_FAILED") : null;
    const resultJson = outcome === "succeeded" ? (options.resultSummaryJson ?? null) : null;
    const res = this.db.prepare(`
      UPDATE sf_capability_execution_commands
         SET state = ?, result_summary_json = ?, error_code = ?, updated_at = ?
       WHERE command_id = ? AND state = 'running'
    `).run(outcome, resultJson, errorCode, nowIso, commandId);
    if (Number(res.changes) !== 1) throw new ApprovalTicketError("COMMAND_CLAIM_LOST");
    const updated = this.getCommand(commandId);
    if (!updated) throw new ApprovalTicketError("COMMAND_NOT_FOUND");
    return updated;
  }

  /**
   * Mark abandoned `running` commands failed without re-running side effects (explicit startup
   * reconciliation only). Y1: only rows whose `updated_at` is older than `staleAfterMs` count —
   * a healthy command claimed a millisecond ago must never be flipped to failed.
   */
  reconcileStaleRunningCommands(nowIsoInput?: string, staleAfterMs: number = DEFAULT_STALE_RUNNING_MS): number {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    const ageMs = Number.isFinite(staleAfterMs) && staleAfterMs >= 0 ? staleAfterMs : DEFAULT_STALE_RUNNING_MS;
    const staleBeforeIso = new Date(Date.parse(nowIso) - ageMs).toISOString();
    return inImmediateTx(this.db, () => {
      const res = this.db.prepare(`
        UPDATE sf_capability_execution_commands
           SET state = 'failed', error_code = 'EXECUTOR_LOST_UNCERTAIN', result_summary_json = NULL, updated_at = ?
         WHERE state = 'running' AND updated_at <= ?
      `).run(nowIso, staleBeforeIso);
      return Number(res.changes);
    });
  }

  /**
   * C1: synchronous boot-time snapshot of every command that is `running` when a new runtime
   * starts. Callers must invoke this before their pump can claim anything: any such row belongs
   * to the previous (already exited) runtime because the data-dir lock allows one live host.
   * The returned small set is the ONLY input a periodic legacy sweep may ever converge — the
   * 2s tick must never run a whole-table `updated_at` age scan over live commands.
   */
  listRunningCommandSnapshots(): LegacyRunningCommandSnapshot[] {
    const rows = this.db.prepare(
      "SELECT command_id, updated_at FROM sf_capability_execution_commands WHERE state = 'running' ORDER BY command_id ASC",
    ).all();
    const out: LegacyRunningCommandSnapshot[] = [];
    for (const row of rows) {
      const updatedAtMs = Date.parse(String(row.updated_at));
      if (Number.isFinite(updatedAtMs)) out.push({ commandId: String(row.command_id), updatedAtMs });
    }
    return out;
  }

  /**
   * C1: targeted convergence for ONE command already recorded in the runtime's
   * `legacyRunningAtBoot` snapshot. Unlike `reconcileStaleRunningCommands` (startup-only,
   * whole-table by age alone), this is a single-row UPDATE that re-checks
   * `state='running'` and the age threshold atomically. Never called for freshly claimed rows.
   */
  reconcileLegacyRunningCommand(
    commandId: string,
    nowIsoInput?: string,
    staleAfterMs: number = DEFAULT_STALE_RUNNING_MS,
  ): number {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    const ageMs = Number.isFinite(staleAfterMs) && staleAfterMs >= 0 ? staleAfterMs : DEFAULT_STALE_RUNNING_MS;
    const staleBeforeIso = new Date(Date.parse(nowIso) - ageMs).toISOString();
    return inImmediateTx(this.db, () => {
      const res = this.db.prepare(`
        UPDATE sf_capability_execution_commands
           SET state = 'failed', error_code = 'EXECUTOR_LOST_UNCERTAIN', result_summary_json = NULL, updated_at = ?
         WHERE command_id = ? AND state = 'running' AND updated_at <= ?
      `).run(nowIso, commandId, staleBeforeIso);
      return Number(res.changes);
    });
  }

  /** Idempotent legacy open-grant cutover audit closure (0 writes to 0042/0043 rows). */
  cleanupLegacyOpenGrants(nowIsoInput?: string): number {
    const nowIso = parseIsoStrict(nowIsoInput ?? this.currentIso(), "nowIso");
    return inImmediateTx(this.db, () => {
      const res = this.db.prepare(LEGACY_OPEN_GRANT_CUTOVER_SQL).run(nowIso);
      return Number(res.changes);
    });
  }

  /** Read-only execution outcome summary for loop turn continuation (never re-executes handler). */
  getTicketExecutionResult(ticketId: string): {
    ticketStatus: ApprovalTicketStatus;
    commandState: CapabilityExecutionCommandRecord["state"] | null;
    result: unknown;
    errorCode: string | null;
  } | null {
    const ticket = this.get(ticketId);
    if (!ticket) return null;
    const cmd = this.getCommandByTicket(ticketId);
    let result: unknown = null;
    if (cmd?.resultSummaryJson) {
      try { result = JSON.parse(cmd.resultSummaryJson); } catch { result = null; }
    }
    return {
      ticketStatus: ticket.status,
      commandState: cmd?.state ?? null,
      result,
      errorCode: cmd?.errorCode ?? null,
    };
  }
}

export interface CapabilityCommandExecutionContext {
  readonly ticketId: string;
  readonly commandId: string;
  readonly capabilityId: string;
  readonly actionDigest: string;
  readonly humanActorId: string | null;
  readonly scope: string | null;
}

export type CapabilityCommandHandlerExecutor = (
  args: unknown,
  context: CapabilityCommandExecutionContext,
) => unknown | Promise<unknown>;

export interface CapabilityExecutionPumpOptions {
  readonly store: ApprovalTicketStore;
  readonly handlerExecutor: CapabilityCommandHandlerExecutor;
  readonly now?: () => string;
  /** Test fault-injection seam run before claiming the next queued command; throwing aborts the pass. */
  readonly afterTicketCommitBeforeHandler?: () => void;
  /** Y1: checked at the top of every loop iteration; returning true stops the pass (runtime disposed). */
  readonly shouldStop?: () => boolean;
  readonly onCommandSettled?: (info: {
    commandId: string;
    ticketId: string;
    state: "succeeded" | "failed";
    errorCode: string | null;
  }) => void;
}

export class CapabilityExecutionPump {
  private readonly store: ApprovalTicketStore;
  private readonly db: SqlDatabase;
  private readonly handlerExecutor: CapabilityCommandHandlerExecutor;
  private readonly nowFn: () => string;
  private readonly afterTicketCommitBeforeHandler: (() => void) | undefined;
  private readonly shouldStop: (() => boolean) | undefined;
  private readonly onCommandSettled: CapabilityExecutionPumpOptions["onCommandSettled"];

  constructor(options: CapabilityExecutionPumpOptions) {
    if (!options || !options.store) throw new TypeError("CapabilityExecutionPump requires a store");
    if (typeof options.handlerExecutor !== "function") throw new TypeError("CapabilityExecutionPump requires handlerExecutor");
    const db = storeDatabaseOf(options.store);
    if (!db) throw new TypeError("CapabilityExecutionPump store is not bound to a database");
    this.store = options.store;
    this.db = db;
    this.handlerExecutor = options.handlerExecutor;
    this.nowFn = options.now ?? (() => options.store.nowIso());
    this.afterTicketCommitBeforeHandler = options.afterTicketCommitBeforeHandler;
    this.shouldStop = options.shouldStop;
    this.onCommandSettled = options.onCommandSettled;
  }

  /** Run one bounded pass over queued commands. Explicitly invoked; never auto-started by timers. */
  async runOnce(maxCommands = 50): Promise<{ claimed: number; succeeded: number; failed: number }> {
    let claimed = 0;
    let succeeded = 0;
    let failed = 0;
    const cap = Math.max(1, Math.min(1000, Math.trunc(maxCommands)));

    const settle = (
      commandId: string,
      ticketId: string,
      outcome: "succeeded" | "failed",
      opts: { resultSummaryJson?: string | null; errorCode?: string | null; nowIso: string },
    ): void => {
      let settledOutcome: "succeeded" | "failed" = outcome;
      let settledErrorCode = opts.errorCode ?? null;
      try {
        this.store.completeCommand(commandId, outcome, opts);
      } catch (error) {
        // Y1: a concurrent settlement must never abort the whole batch; the task was claimed.
        settledOutcome = "failed";
        const code = (error as { code?: unknown } | null)?.code;
        settledErrorCode = typeof code === "string" && code.length > 0 ? code : "COMMAND_SETTLE_FAILED";
      } finally {
        try {
          this.onCommandSettled?.({ commandId, ticketId, state: settledOutcome, errorCode: settledErrorCode });
        } catch { /* a callback failure must never abort the batch */ }
      }
      if (settledOutcome === "succeeded") succeeded += 1;
      else failed += 1;
    };

    while (claimed < cap) {
      if (this.shouldStop?.()) break;
      if (this.afterTicketCommitBeforeHandler) {
        // Fault injection before claiming: command remains `queued` for restart recovery.
        this.afterTicketCommitBeforeHandler();
      }
      const nowIso = new Date(Date.parse(this.nowFn())).toISOString();
      const cmd = this.store.claimNextQueuedCommand(nowIso);
      if (!cmd) break;
      claimed += 1;

      const ticket = this.store.get(cmd.ticketId);
      if (!ticket) {
        settle(cmd.commandId, cmd.ticketId, "failed", { errorCode: "GRANT_REQUEST_NOT_FOUND", nowIso });
        continue;
      }

      let digestMatches = false;
      try {
        const recomputedDigest = recomputeTicketActionDigest(ticket);
        digestMatches = recomputedDigest === cmd.actionDigest && recomputedDigest === ticket.actionDigest;
      } catch {
        digestMatches = false;
      }
      if (!digestMatches) {
        settle(cmd.commandId, cmd.ticketId, "failed", { errorCode: "GRANT_ARGUMENT_MISMATCH", nowIso });
        continue;
      }

      let envelope: TicketArgsEnvelope;
      try {
        envelope = parseTicketArgsEnvelope(ticket.argsJson);
      } catch {
        settle(cmd.commandId, cmd.ticketId, "failed", { errorCode: "GRANT_ARGUMENT_MISMATCH", nowIso });
        continue;
      }
      let outcome: "succeeded" | "failed" = "succeeded";
      let resultJson: string | null = null;
      let errorCode: string | null = null;
      try {
        const result = await this.handlerExecutor(envelope.args, Object.freeze({
          ticketId: ticket.id,
          commandId: cmd.commandId,
          capabilityId: ticket.capabilityId,
          actionDigest: cmd.actionDigest,
          humanActorId: ticket.humanActorId,
          scope: envelope.scope,
        }));
        const safeSummary = redactSecrets(result ?? { ok: true });
        const encoded = canonicalJson(safeSummary);
        resultJson = encoded.length <= 16_384
          ? encoded
          : canonicalJson({ summarySha256: sha256Hex(encoded), summaryChars: encoded.length });
      } catch (error) {
        outcome = "failed";
        const rawCode = (error as { code?: unknown } | null)?.code;
        errorCode = typeof rawCode === "string" && /^[A-Z0-9_]{2,64}$/.test(rawCode) ? rawCode : "HANDLER_EXECUTION_FAILED";
      }

      const settledNowIso = new Date(Date.parse(this.nowFn())).toISOString();
      settle(cmd.commandId, cmd.ticketId, outcome, { resultSummaryJson: resultJson, errorCode, nowIso: settledNowIso });
    }
    return { claimed, succeeded, failed };
  }
}

/** Drain currently queued commands once (no polling loop, no global timer). */
export async function drainQueuedCommands(
  options: CapabilityExecutionPumpOptions,
): Promise<{ claimed: number; succeeded: number; failed: number }> {
  const pump = new CapabilityExecutionPump(options);
  const total = { claimed: 0, succeeded: 0, failed: 0 };
  for (let round = 0; round < 20; round += 1) {
    const r = await pump.runOnce(50);
    total.claimed += r.claimed;
    total.succeeded += r.succeeded;
    total.failed += r.failed;
    if (r.claimed === 0) break;
  }
  return total;
}
