import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export type RunStatus = "running" | "paused" | "completed" | "failed" | "cancelled";
export type StepStatus = "pending" | "ready" | "leased" | "running" | "succeeded" | "failed" | "skipped" | "cancelled";
export interface StepInput {
  stepId: string; seq: number; kind: string; targetSessionUid?: string | null;
  dependsOn?: readonly string[]; input?: unknown;
}
export interface CreateRunInput {
  runId: string; idempotencyKey: string; title: string; goal: string;
  requesterActor: string; onBehalfOf: string; recordedBy: string; delegationRef: string;
  budgetCap?: number | null; policy?: unknown; steps: readonly StepInput[]; now?: string;
}
export interface RunRecord {
  runId: string; idempotencyKey: string; title: string; goal: string;
  requesterActor: string; onBehalfOf: string; recordedBy: string; delegationRef: string;
  policyJson: string | null; status: RunStatus; budgetCap: number | null; budgetSpent: number;
  stopReason: string | null; createdAt: string; updatedAt: string;
}
export interface StepRecord {
  stepId: string; runId: string; seq: number; kind: string; targetSessionUid: string | null;
  dependsOnJson: string; status: StepStatus; attempt: number; leaseOwner: string | null;
  leaseExpiresAt: string | null; inputJson: string | null; outputJson: string | null;
  errorCode: string | null; idempotencyKey: string; createdAt: string; updatedAt: string;
}
export class KernelError extends Error {
  readonly code: "INVALID_RUN_INPUT" | "INVALID_STEP_GRAPH" | "RUN_NOT_FOUND" | "RUN_STATE_CONFLICT" | "BUDGET_CAP_REACHED";
  constructor(code: KernelError["code"]) { super(code); this.code = code; }
}
const LOST = { ok: false, code: "STEP_LEASE_LOST" } as const;
const RUN = `SELECT run_id AS runId,idempotency_key AS idempotencyKey,title,goal,requester_actor AS requesterActor,
  on_behalf_of AS onBehalfOf,recorded_by AS recordedBy,delegation_ref AS delegationRef,policy_json AS policyJson,
  status,budget_cap AS budgetCap,budget_spent AS budgetSpent,stop_reason AS stopReason,
  created_at AS createdAt,updated_at AS updatedAt FROM sf_orch_runs`;
const STEP = `SELECT step_id AS stepId,run_id AS runId,seq,kind,target_session_uid AS targetSessionUid,
  depends_on_json AS dependsOnJson,status,attempt,lease_owner AS leaseOwner,lease_expires_at AS leaseExpiresAt,
  input_json AS inputJson,output_json AS outputJson,error_code AS errorCode,idempotency_key AS idempotencyKey,
  created_at AS createdAt,updated_at AS updatedAt FROM sf_orch_steps`;
// Missing and cross-run dependencies must fail closed, even if rows were changed outside the store.
const SATISFIED = `NOT EXISTS (SELECT 1 FROM json_each(s.depends_on_json) d
  WHERE NOT EXISTS (SELECT 1 FROM sf_orch_steps p
    WHERE p.step_id=d.value AND p.run_id=s.run_id AND p.status='succeeded'))`;
const LIVE_LEASE = `step_id=? AND lease_owner=? AND status IN ('leased','running')
  AND lease_expires_at>? AND (? IS NULL OR attempt=?)`;
const UNFINISHED = "status IN ('pending','ready','leased','running')";
function invalid(): never { throw new KernelError("INVALID_RUN_INPUT"); }
function required(v: unknown): string {
  if (typeof v !== "string" || !v.trim()) invalid();
  return v.trim();
}
function encode(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  try { return JSON.stringify(v) ?? invalid(); } catch { return invalid(); }
}
function iso(v: string): string {
  if (typeof v !== "string" || !Number.isFinite(Date.parse(v))) invalid();
  const value = new Date(v).toISOString();
  if (value.length !== 24) invalid();
  return value;
}
function expiry(now: string, ms: number): string {
  if (!Number.isSafeInteger(ms) || ms <= 0) invalid();
  const date = new Date(Date.parse(now) + ms);
  if (!Number.isFinite(date.getTime())) invalid();
  return iso(date.toISOString());
}
function changed(result: { changes: number | bigint }): void {
  if (Number(result.changes) !== 1) throw new KernelError("RUN_STATE_CONFLICT");
}
function capped(run: RunRecord): boolean { return run.budgetCap != null && run.budgetSpent >= run.budgetCap; }
function graphError(): never { throw new KernelError("INVALID_STEP_GRAPH"); }

/** Validate graph and serialize input before acquiring the writer lock. seq is a priority, not a dependency. */
function prepareSteps(steps: readonly StepInput[]) {
  if (!Array.isArray(steps) || !steps.length) graphError();
  const children = new Map<string, string[]>(), counts = new Map<string, number>();
  const rows = steps.map((step: StepInput) => {
    if (!step || !Number.isSafeInteger(step.seq) || step.seq < 0) invalid();
    const id = required(step.stepId);
    if (children.has(id)) graphError();
    children.set(id, []);
    const deps = step.dependsOn === undefined ? [] : step.dependsOn;
    if (!Array.isArray(deps)) graphError();
    const parents = [...new Set(deps.map(required))];
    counts.set(id, parents.length);
    return { id, seq: step.seq, kind: required(step.kind), parents, input: encode(step.input),
      target: step.targetSessionUid == null ? null : required(step.targetSessionUid) };
  });
  const queue: string[] = [];
  for (const row of rows) {
    if (!row.parents.length) queue.push(row.id);
    for (const parent of row.parents) (children.get(parent) ?? graphError()).push(row.id);
  }
  for (let i = 0; i < queue.length; i++) {
    for (const child of children.get(queue[i])!) {
      const left = counts.get(child)! - 1;
      counts.set(child, left);
      if (!left) queue.push(child);
    }
  }
  if (queue.length !== rows.length) graphError();
  return rows;
}

export class OrchestrationKernelStore {
  private readonly db: SqlDatabase;
  constructor(db: SqlDatabase) { this.db = db; }

  getRun(runId: string): RunRecord | null {
    return (this.db.prepare(`${RUN} WHERE run_id=?`).get(required(runId)) as unknown as RunRecord | undefined) ?? null;
  }
  private find(runId: string): RunRecord {
    const row = this.getRun(runId);
    if (!row) throw new KernelError("RUN_NOT_FOUND");
    return row;
  }
  listSteps(runId: string): StepRecord[] {
    return this.db.prepare(`${STEP} WHERE run_id=? ORDER BY seq,step_id`).all(required(runId)) as unknown as StepRecord[];
  }
  createRun(input: CreateRunInput): RunRecord {
    const key = required(input.idempotencyKey);
    const audit = [input.requesterActor, input.onBehalfOf, input.recordedBy, input.delegationRef].map(required);
    const lookup = this.db.prepare(`${RUN} WHERE idempotency_key=?`);
    const existing = lookup.get(key);
    if (existing) return existing as unknown as RunRecord;
    const id = required(input.runId), title = required(input.title), goal = required(input.goal);
    const cap = input.budgetCap ?? null, policy = encode(input.policy);
    if (cap !== null && (!Number.isFinite(cap) || cap < 0)) invalid();
    const rows = prepareSteps(input.steps);
    const now = iso(input.now ?? new Date().toISOString());
    return inImmediateTx(this.db, () => {
      const concurrent = lookup.get(key);
      if (concurrent) return concurrent as unknown as RunRecord;
      changed(this.db.prepare(`INSERT INTO sf_orch_runs(run_id,idempotency_key,title,goal,requester_actor,
        on_behalf_of,recorded_by,delegation_ref,policy_json,budget_cap,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`).run(id, key, title, goal, ...audit, policy, cap, now, now));
      const add = this.db.prepare(`INSERT INTO sf_orch_steps(step_id,run_id,seq,kind,target_session_uid,
        depends_on_json,status,input_json,idempotency_key,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
      for (const step of rows) {
        changed(add.run(step.id, id, step.seq, step.kind, step.target, JSON.stringify(step.parents),
          step.parents.length ? "pending" : "ready", step.input, step.id, now, now));
      }
      return this.find(id);
    });
  }

  private move(run: RunRecord, status: RunStatus, reason: string | null, now: string): void {
    changed(this.db.prepare(`UPDATE sf_orch_runs SET status=?,stop_reason=?,updated_at=? WHERE run_id=? AND status=?`)
      .run(status, reason, now, run.runId, run.status));
  }
  claimReadySteps(runId: string, workerId: string, nowIso: string, leaseMs: number, limit = 4): StepRecord[] {
    const worker = required(workerId), now = iso(nowIso), until = expiry(now, leaseMs);
    if (!Number.isSafeInteger(limit) || limit < 0) invalid();
    return inImmediateTx(this.db, () => {
      const run = this.find(runId);
      if (run.status !== "running") return [];
      if (capped(run)) {
        this.move(run, "paused", "BUDGET_CAP_REACHED", now);
        return [];
      }
      const candidates = this.db.prepare(`SELECT step_id,status,attempt FROM sf_orch_steps AS s WHERE run_id=?
        AND (status='ready' OR (status IN ('leased','running') AND lease_expires_at<=?))
        AND ${SATISFIED} ORDER BY seq,step_id LIMIT ?`).all(run.runId, now, limit);
      const claim = this.db.prepare(`UPDATE sf_orch_steps SET status='leased',lease_owner=?,lease_expires_at=?,
        attempt=attempt+1,updated_at=? WHERE step_id=? AND run_id=? AND status=? AND attempt=?
        AND (status='ready' OR lease_expires_at<=?)`);
      const read = this.db.prepare(`${STEP} WHERE step_id=?`);
      return candidates.map(row => {
        changed(claim.run(worker, until, now, row.step_id, run.runId, row.status, row.attempt, now));
        return read.get(row.step_id) as unknown as StepRecord;
      });
    });
  }
  // Pass attempt to fence repeated leases by the same logical worker. Legacy callers must use unique worker IDs.
  heartbeatStep(stepId: string, workerId: string, nowIso: string, leaseMs: number, attempt: number | null = null) {
    const now = iso(nowIso), until = expiry(now, leaseMs);
    const result = this.db.prepare(`UPDATE sf_orch_steps SET lease_expires_at=max(lease_expires_at,?),
      updated_at=max(updated_at,?) WHERE ${LIVE_LEASE}`)
      .run(until, now, required(stepId), required(workerId), now, attempt, attempt);
    return Number(result.changes) === 1 ? { ok: true } as const : LOST;
  }

  private promote(id: string, now: string): void {
    this.db.prepare(`UPDATE sf_orch_steps AS s SET status='ready', updated_at=?
      WHERE run_id=? AND status='pending' AND ${SATISFIED}`).run(now, id);
  }
  private skipBlocked(id: string, step: string, now: string): void {
    // A failed prerequisite cannot ever succeed in this run. Skip just its dependents;
    // unrelated branches still execute. UNION also bounds traversal of malformed cycles.
    this.db.prepare(`WITH RECURSIVE blocked(id) AS (
        SELECT ? UNION SELECT s.step_id FROM blocked b JOIN sf_orch_steps s ON s.run_id=?
        JOIN json_each(s.depends_on_json) d ON d.value=b.id WHERE s.status IN ('pending','ready')
      ) UPDATE sf_orch_steps SET status='skipped',error_code='DEPENDENCY_FAILED',updated_at=?
      WHERE run_id=? AND status IN ('pending','ready') AND step_id IN (SELECT id FROM blocked)`)
      .run(step, id, now, id);
  }
  completeStep(stepId: string, workerId: string, ok: boolean, outputJson: unknown,
    errorCode: string | null, nowIso: string, attempt: number | null = null):
    { ok: true; runStatus: RunStatus } | typeof LOST {
    if (typeof ok !== "boolean") invalid();
    const step = required(stepId), worker = required(workerId), now = iso(nowIso);
    const output = typeof outputJson === "string" ? outputJson : encode(outputJson);
    const error = ok || errorCode == null ? null : required(errorCode);
    return inImmediateTx(this.db, () => {
      const result = this.db.prepare(`UPDATE sf_orch_steps SET status=?,output_json=?,error_code=?,
        lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE ${LIVE_LEASE}`)
        .run(ok ? "succeeded" : "failed", output, error, now, step, worker, now, attempt, attempt);
      if (Number(result.changes) !== 1) return LOST;
      const id = String(this.db.prepare("SELECT run_id FROM sf_orch_steps WHERE step_id=?").get(step)!.run_id);
      const run = this.find(id);
      if (!ok) this.skipBlocked(id, step, now);
      this.promote(id, now);
      const pending = this.db.prepare(`SELECT 1 FROM sf_orch_steps WHERE run_id=? AND ${UNFINISHED} LIMIT 1`).get(id);
      if (pending) return { ok: true, runStatus: run.status } as const;
      const bad = this.db.prepare("SELECT 1 FROM sf_orch_steps WHERE run_id=? AND status IN ('failed','cancelled') LIMIT 1").get(id);
      const status = bad ? "failed" : "completed";
      this.move(run, status, bad ? "STEP_FAILED" : null, now);
      return { ok: true, runStatus: status } as const;
    });
  }

  pauseRun(runId: string, reason = "MANUAL_PAUSE", nowIso = new Date().toISOString()): RunRecord {
    return inImmediateTx(this.db, () => {
      const run = this.find(runId);
      if (run.status === "paused") return run;
      if (run.status !== "running") throw new KernelError("RUN_STATE_CONFLICT");
      this.move(run, "paused", required(reason), iso(nowIso));
      return this.find(run.runId);
    });
  }
  resumeRun(runId: string, nowIso = new Date().toISOString()): RunRecord {
    const now = iso(nowIso);
    return inImmediateTx(this.db, () => {
      const run = this.find(runId);
      if (run.status !== "paused") throw new KernelError("RUN_STATE_CONFLICT");
      if (capped(run)) throw new KernelError("BUDGET_CAP_REACHED");
      // Preserve valid in-flight work. Expired work returns to the same dependency check as pending work.
      this.db.prepare(`UPDATE sf_orch_steps AS s SET status='pending',lease_owner=NULL,lease_expires_at=NULL,updated_at=?
        WHERE run_id=? AND ((status='ready' AND NOT (${SATISFIED})) OR
          (status IN ('leased','running') AND lease_expires_at<=?))`).run(now, run.runId, now);
      this.promote(run.runId, now);
      this.move(run, "running", null, now);
      return this.find(run.runId);
    });
  }
  cancelRun(runId: string, reason = "CANCELLED", nowIso = new Date().toISOString()): RunRecord {
    const now = iso(nowIso);
    return inImmediateTx(this.db, () => {
      const run = this.find(runId);
      if (run.status === "cancelled") return run;
      if (run.status !== "running" && run.status !== "paused") throw new KernelError("RUN_STATE_CONFLICT");
      this.move(run, "cancelled", required(reason), now);
      this.db.prepare(`UPDATE sf_orch_steps SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL,
        updated_at=? WHERE run_id=? AND ${UNFINISHED}`).run(now, run.runId);
      return this.find(run.runId);
    });
  }
  recordBudgetSpend(runId: string, deltaCost: number, nowIso = new Date().toISOString()): RunRecord {
    if (!Number.isFinite(deltaCost) || deltaCost < 0) invalid();
    const now = iso(nowIso);
    return inImmediateTx(this.db, () => {
      const run = this.find(runId);
      const spent = run.budgetSpent + deltaCost;
      if (!Number.isFinite(spent)) invalid();
      // Late charges may arrive for work that was already in flight. Never reopen a terminal run.
      const pause = (run.status === "running" || run.status === "paused") && run.budgetCap !== null && spent >= run.budgetCap;
      changed(this.db.prepare(`UPDATE sf_orch_runs SET budget_spent=?,status=?,stop_reason=?,updated_at=?
        WHERE run_id=? AND status=? AND budget_spent=?`).run(spent, pause ? "paused" : run.status,
        pause ? "BUDGET_CAP_REACHED" : run.stopReason, now, run.runId, run.status, run.budgetSpent));
      return this.find(run.runId);
    });
  }
}
