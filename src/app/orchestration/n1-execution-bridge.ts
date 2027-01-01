import { createHash } from "node:crypto";
import type { N1SessionBinding } from "../../shared/stage-n1-contracts.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { OrchestrationKernelStore, type StepRecord } from "../../storage/orchestration-kernel-store.ts";
import { resolveExecutionPlan, type N1ExecutionDefaults, type N1ExecutionPlan, type N1ExecutionRoute } from "./execution-plan-resolver.ts";

export type N1BridgeStatus = "running" | "queued_unconfirmed" | "failed";

export interface N1BridgeDispatchInput {
  projectId: string;
  outcomeId: string;
  eventId: string;
  requestId: string;
  target: N1SessionBinding;
  bindingEpoch: number | null;
  text: string;
  hasConfig?: boolean;
  defaults?: N1ExecutionDefaults;
}

export interface N1BridgePortInput {
  kind: "commission" | "nudge";
  plan: N1ExecutionPlan;
  text: string;
  requestId: string;
  executionId: string;
  attempt: number;
}

export interface N1BridgePortResult {
  status: N1BridgeStatus;
  confirmed?: boolean;
  /** Only the execution worker can establish this, not the foreground inbox. */
  claimed?: boolean;
  message?: string;
  sourceEventId?: string;
}

export interface N1ExecutionBridgePorts {
  dsh?: (input: N1BridgePortInput) => Promise<N1BridgePortResult>;
  acp?: (input: N1BridgePortInput) => Promise<N1BridgePortResult>;
  avatar?: (input: N1BridgePortInput) => Promise<N1BridgePortResult>;
  defaults?: (projectId: string, target: N1SessionBinding) => N1ExecutionDefaults;
  now?: () => string;
  leaseMs?: number;
  checkIntervalMs?: number;
}

export interface ExecutionCursor {
  executionId: string;
  attempt: number;
  eventId: string;
  outcomeId: string;
  requestId: string;
  plan: N1ExecutionPlan;
  nudges: number;
  revision: number;
  due: number;
  expired: boolean;
}

/** Host-only evidence. Never deserialize these from a panel request or model reply. */
export interface TrustedExecutionEvent {
  executionId: string;
  attempt: number;
  sourceEventId: string;
  sessionUid: string;
  route: Exclude<N1ExecutionRoute, "dsh">;
  kind: "claimed" | "progress" | "delivery" | "blocked";
  text?: string;
  title?: string;
  media?: import("../../shared/stage-n1-contracts.ts").N1DeliverableKind;
}

export interface N1BridgeReceipt extends N1BridgePortResult {
  executionId: string;
  attempt: number;
  route: N1ExecutionRoute;
  plan: N1ExecutionPlan;
  step: StepRecord | null;
}

const TABLE = `SELECT 1 FROM sqlite_master WHERE type='table'
  AND name IN ('sf_n1_execution_links','sf_n1_execution_receipts') GROUP BY type HAVING count(*)=2`;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 40);
}

function required(value: string): string {
  const result = value.trim();
  if (!result) throw new Error("N1 execution bridge requires a stable identifier");
  return result;
}

function nowIso(now: () => string): string {
  const value = now();
  if (!Number.isFinite(Date.parse(value))) throw new Error("N1 execution bridge clock returned an invalid time");
  return new Date(value).toISOString();
}

/**
 * The bridge is the only place where an N1 commission is turned into a K1 step.
 * It deliberately refuses to guess a missing port: the caller receives an honest
 * typed failure instead of silently falling back to the DSH session or another
 * device.
 */
export class N1ExecutionBridge {
  private readonly kernel: OrchestrationKernelStore;
  private readonly db: SqlDatabase;
  private readonly ports: N1ExecutionBridgePorts;

  constructor(db: SqlDatabase, ports: N1ExecutionBridgePorts, kernel = new OrchestrationKernelStore(db)) {
    this.db = db;
    this.kernel = kernel;
    this.ports = ports;
    if (!Number.isSafeInteger(this.interval) || this.interval <= 0 || !Number.isSafeInteger(this.lease)
        || this.lease <= this.interval) throw new RangeError("Invalid N1 follow-up schedule");
  }

  private get interval() { return this.ports.checkIntervalMs ?? 300_000; }
  private get lease() { return this.ports.leaseMs ?? Math.max(600_000, this.interval * 2); }
  private now() { return nowIso(this.ports.now ?? (() => new Date().toISOString())); }
  supports(route: N1ExecutionRoute) { return !!this.ports[route]; }

  get ready(): boolean {
    return Boolean(this.db.prepare(TABLE).get());
  }

  private stepId(eventId: string, uid: string): string {
    return `n1-step-${digest(JSON.stringify([eventId, uid]))}`;
  }

  async dispatch(input: N1BridgeDispatchInput): Promise<N1BridgeReceipt> {
    const projectId = required(input.projectId);
    const outcomeId = required(input.outcomeId);
    const eventId = required(input.eventId);
    const requestId = required(input.requestId);
    if (!this.ready) throw new Error("N1 execution link storage is not migrated");
    const plan = resolveExecutionPlan({
      projectId,
      binding: input.target,
      bindingEpoch: input.bindingEpoch,
      hasConfig: input.hasConfig,
      defaults: { ...input.defaults, ...this.ports.defaults?.(projectId, input.target) },
    });
    const executionId = this.stepId(eventId, plan.sessionUid);
    const runId = `n1-run-${executionId.slice(8)}`;
    const now = this.now();
    // Reserve the seat before I/O (even synchronous callbacks must find it). Never
    // auto-reclaim an expired dispatch: an admitted job may still be doing work.
    const claimed = inImmediateTx(this.db, () => {
      if (this.kernel.getRun(runId)) return null;
      if (!this.db.prepare(`SELECT 1 FROM sf_outcome_events e JOIN sf_outcome_requests r USING(outcome_id),
          json_each(e.dispatch_json) j WHERE e.event_id=? AND r.outcome_id=? AND r.project_id=?
          AND json_extract(j.value,'$.uid')=? AND json_extract(j.value,'$.requestId')=?`)
        .get(eventId, outcomeId, projectId, plan.sessionUid, requestId)) throw new Error("Invalid commission");
      this.kernel.createRun({ runId, idempotencyKey: executionId, title: `N1 · ${outcomeId}`,
        goal: input.text.slice(0, 400), requesterActor: `n1:${projectId}`, onBehalfOf: "human:owner",
        recordedBy: "n1-execution-bridge", delegationRef: `outcome:${outcomeId}`, policy: plan,
        steps: [{ stepId: executionId, seq: 0, kind: `n1:${plan.route}`, targetSessionUid: plan.sessionUid,
          input: { projectId, outcomeId, eventId, requestId, sessionUid: plan.sessionUid, route: plan.route } }], now });
      const step = this.kernel.claimReadySteps(runId, `n1-bridge:${plan.route}`, now, this.lease, 1)[0];
      if (!step || step.stepId !== executionId) throw new Error("N1 dispatch lease lost");
      this.db.prepare(`INSERT INTO sf_n1_execution_links(execution_id,attempt,event_id,session_uid,next_check_ms)
          VALUES (?,?,?,?,?)`).run(executionId, step.attempt, eventId, plan.sessionUid, Date.parse(now) + this.interval);
      return step;
    });
    if (!claimed) return { executionId, attempt: 1, route: plan.route, plan, step: null,
      status: "failed", confirmed: false, message: "已有执行记录，未重复投递" };
    const result = await this.send({ kind: "commission", plan, text: input.text, requestId, executionId, attempt: claimed.attempt });
    inImmediateTx(this.db, () => {
      const cursor = this.lookup(executionId);
      if (!cursor) return; // A reentrant terminal event already closed the seat.
      if (result.status === "failed") this.finish(cursor, "rejected");
      else if (result.confirmed) this.markRunning(cursor);
    });
    return { ...result, executionId, attempt: claimed.attempt, route: plan.route, plan, step: this.kernel.listSteps(runId)[0] ?? null };
  }

  private async send(input: N1BridgePortInput): Promise<N1BridgePortResult> {
    const port = this.ports[input.plan.route];
    if (!port) return { status: "failed", confirmed: false, message: "执行端口未配置，未投递" };
    try {
      const result = await port(input);
      if (result.status === "failed") return { status: "failed", confirmed: false, message: "执行端拒绝投递" };
      const started = result.status === "running" && result.confirmed === true &&
        (input.plan.route === "dsh" || result.claimed === true);
      return { status: started ? "running" : "queued_unconfirmed", confirmed: started, claimed: started };
    } catch {
      // A transport exception can occur *after* admission. Keep the cursor for reconciliation.
      return { status: "queued_unconfirmed", confirmed: false, message: "投递状态待核对，未确认开跑" };
    }
  }

  /** Reminders use the original plan and worker id, never rerun the original prompt. */
  async remind(cursor: ExecutionCursor, requestId: string, text: string) {
    const open = this.lookup(cursor.executionId);
    if (!open || open.expired || open.revision !== cursor.revision + 1) return { status: "failed" } as N1BridgePortResult;
    return this.send({ kind: "nudge", plan: open.plan, text, requestId, executionId: open.executionId, attempt: open.attempt });
  }

  /**
   * All cursor reads used for admission and their resulting writes run in one synchronous transaction.
   * "Latest" is the latest requirement/ask addressed to this cursor's own session (target_uids_json),
   * not the outcome-wide last event: re-dispatching another seat must not supersede this seat's live
   * round, while a newer event addressed to this seat (even an unconfirmed one) still does.
   */
  lookup(executionId: string): ExecutionCursor | null {
    const row = this.db.prepare(`SELECT l.*,s.input_json,s.status,s.attempt AS current_attempt,s.lease_owner,s.lease_expires_at,
        k.policy_json,k.status AS run_status,r.outcome_id,r.status AS outcome_status,p.status AS project_status,
        e.rowid=(SELECT max(x.rowid) FROM sf_outcome_events x WHERE x.outcome_id=r.outcome_id
          AND x.kind IN ('requirement','ask')
          AND EXISTS(SELECT 1 FROM json_each(x.target_uids_json) xt WHERE xt.value=l.session_uid)) AS latest,
        m.membership_id,m.binding_epoch,coalesce(m.bot_id,h.bot_id) AS bot_id,h.session_id,h.host_archived,h.status AS seat_status,
        h.project_id AS host_project
      FROM sf_n1_execution_links l JOIN sf_orch_steps s ON s.step_id=l.execution_id JOIN sf_orch_runs k USING(run_id)
      JOIN sf_outcome_events e ON e.event_id=l.event_id JOIN sf_outcome_requests r ON r.outcome_id=e.outcome_id
      JOIN sf_projects p ON p.project_id=r.project_id LEFT JOIN sf_sessions h ON h.session_uid=l.session_uid
      LEFT JOIN sf_project_memberships m ON m.project_id=r.project_id AND m.session_uid=l.session_uid AND m.status='active'
      WHERE l.execution_id=? AND l.closed_reason IS NULL`).get(executionId);
    if (!row) return null;
    const plan = Object.freeze(JSON.parse(String(row.policy_json)) as N1ExecutionPlan);
    const cursor = { executionId, plan, attempt: Number(row.attempt), outcomeId: String(row.outcome_id),
      eventId: String(row.event_id), requestId: String(JSON.parse(String(row.input_json)).requestId),
      due: Number(row.next_check_ms), revision: Number(row.revision), nudges: Number(row.nudges),
      expired: Date.parse(String(row.lease_expires_at)) <= Date.parse(this.now()) };
    if (row.current_attempt !== row.attempt || row.lease_owner !== `n1-bridge:${plan.route}` || row.run_status !== 'running'
        || !['leased','running'].includes(String(row.status))) {
      this.closeCursor(cursor, "lease_lost");
      return null;
    }
    if (!row.latest || row.project_status !== 'active' || !['pending','running','review'].includes(String(row.outcome_status))
        || row.membership_id !== plan.membershipId || row.binding_epoch !== plan.bindingEpoch || row.bot_id !== plan.botId
        || row.session_id !== plan.hostSessionId || row.host_archived !== 0 || !['idle','opening','active'].includes(String(row.seat_status))
        || (!plan.membershipId && row.host_project !== plan.projectId)) {
      this.finish(cursor, "superseded");
      return null;
    }
    return cursor;
  }

  nativeCursor(eventId: string, uid: string) {
    const cursor = this.lookup(this.stepId(eventId, uid));
    return cursor?.plan.route === "dsh" && !cursor.expired ? cursor : null;
  }

  dueIds(limit = 50) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new RangeError("Invalid N1 batch size");
    return this.db.prepare(`SELECT execution_id FROM sf_n1_execution_links WHERE closed_reason IS NULL
        AND next_check_ms<=? ORDER BY next_check_ms,execution_id LIMIT ?`).all(Date.parse(this.now()), limit)
      .map(row => String(row.execution_id));
  }

  dueCursor(id: string) {
    const cursor = this.lookup(id);
    return cursor && cursor.due <= Date.parse(this.now()) ? cursor : null;
  }

  /** Only a live lease on the latest commission can keep the round open. */
  hasOpenExecutionForOtherSeat(outcomeId: string, sessionUid: string): boolean {
    // next_check_ms schedules reminders; an overdue reminder does not expire a lease.
    return !!this.db.prepare(`SELECT 1 FROM sf_n1_execution_links l
      JOIN sf_orch_steps s ON s.step_id=l.execution_id AND s.attempt=l.attempt
      JOIN sf_orch_runs k ON k.run_id=s.run_id
      WHERE l.event_id=(SELECT event_id FROM sf_outcome_events WHERE outcome_id=?
        AND kind IN ('requirement','ask') ORDER BY rowid DESC LIMIT 1)
      AND l.session_uid<>? AND l.closed_reason IS NULL
      AND k.status='running' AND s.status IN ('leased','running')
      AND s.lease_owner=('n1-bridge:' || json_extract(k.policy_json,'$.route'))
      AND s.lease_expires_at>? LIMIT 1`).get(outcomeId, sessionUid, this.now());
  }

  /** Only trusted adapter callbacks can enter here, never foreground session messages. */
  admit(event: TrustedExecutionEvent) {
    if (!event.sourceEventId?.trim() || event.sourceEventId.length > 512 || !["acp", "avatar"].includes(event.route)
        || !["claimed", "progress", "delivery", "blocked"].includes(event.kind)) return null;
    const cursor = this.lookup(event.executionId);
    if (!cursor || cursor.expired || cursor.attempt !== event.attempt || cursor.plan.route !== event.route
        || cursor.plan.sessionUid !== event.sessionUid) return null;
    const result = this.db.prepare(`INSERT INTO sf_n1_execution_receipts
      (execution_id,attempt,source_event_id,received_at,disposition) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING`)
      .run(cursor.executionId, cursor.attempt, event.sourceEventId, this.now(), event.kind);
    return result.changes ? cursor : null;
  }

  private markRunning(cursor: ExecutionCursor) {
    this.db.prepare(`UPDATE sf_outcome_requests SET status='running',updated_at=?
      WHERE outcome_id=? AND status='pending'`).run(this.now(), cursor.outcomeId);
    this.db.prepare(`UPDATE sf_orch_steps SET status='running',updated_at=? WHERE step_id=? AND status='leased'
      AND lease_owner=? AND attempt=? AND lease_expires_at>?`).run(this.now(), cursor.executionId,
      `n1-bridge:${cursor.plan.route}`, cursor.attempt, this.now());
  }

  advance(cursor: ExecutionCursor, kind: "claimed" | "progress" | "nudge") {
    const now = this.now();
    if (kind !== "nudge") this.markRunning(cursor);
    if (!this.kernel.heartbeatStep(cursor.executionId, `n1-bridge:${cursor.plan.route}`, now, this.lease, cursor.attempt).ok)
      throw new Error("N1 step lease lost");
    const changed = this.db.prepare(`UPDATE sf_n1_execution_links SET revision=revision+1,nudges=nudges+?,next_check_ms=?
        WHERE execution_id=? AND revision=? AND closed_reason IS NULL`)
      .run(Number(kind === "nudge"), Date.parse(now) + this.interval, cursor.executionId, cursor.revision);
    if (!changed.changes) throw new Error("N1 cursor changed");
  }

  private closeCursor(cursor: ExecutionCursor, reason: string) {
    const changed = this.db.prepare(`UPDATE sf_n1_execution_links SET closed_reason=?,next_check_ms=NULL,revision=revision+1
       WHERE execution_id=? AND revision=? AND closed_reason IS NULL`).run(reason, cursor.executionId, cursor.revision);
    if (!changed.changes) throw new Error("N1 cursor changed");
  }

  finish(cursor: ExecutionCursor, reason: "delivery" | "blocked" | "superseded" | "rejected", eventId?: string) {
    this.closeCursor(cursor, reason);
    if (cursor.expired) {
      this.kernel.cancelRun(`n1-run-${cursor.executionId.slice(8)}`, "LEASE_EXPIRED_RECONCILE", this.now());
      return;
    }
    if (!this.kernel.completeStep(cursor.executionId, `n1-bridge:${cursor.plan.route}`, reason === "delivery",
      { reason, eventId }, reason === "delivery" ? null : reason, this.now(), cursor.attempt).ok) throw new Error("N1 step lease lost");
  }

  attachReceipt(event: TrustedExecutionEvent, eventId: string) {
    this.db.prepare(`UPDATE sf_n1_execution_receipts SET outcome_event_id=?
      WHERE execution_id=? AND attempt=? AND source_event_id=?`).run(eventId, event.executionId, event.attempt, event.sourceEventId);
  }
}
