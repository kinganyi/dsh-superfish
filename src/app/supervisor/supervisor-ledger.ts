import { randomUUID } from "node:crypto";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine";
import type { AdapterHandle, DesiredState, RuntimeAdapterKind, SupervisorError, UnitStatus } from "./types";
import { validEndpoint } from "./adapters/remote-transport-adapter";

export class SupervisorFault extends Error {
  constructor(readonly code: SupervisorError) { super(code); }
}

export interface Fence { epoch: number; ms: number }
export interface UnitRow {
  unit_id: string;
  adapter_kind: RuntimeAdapterKind;
  spec_json: string;
  desired_state: DesiredState;
  status: UnitStatus;
  restart_count: number;
  max_restarts: number;
  backoff_base_ms: number;
  next_retry_at: number | null;
  drain_deadline: number | null;
  updated_at: string;
  handle?: AdapterHandle;
}

type Transition = Partial<Pick<UnitRow, "status" | "desired_state" | "restart_count" | "next_retry_at" | "drain_deadline">>;

export function iso(ms: number): string {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > 253402300799999) throw new SupervisorFault("INVALID_ARGUMENT");
  return new Date(ms).toISOString();
}

function one(result: { changes: number | bigint }): void {
  if (Number(result.changes) !== 1) throw new SupervisorFault("STATE_CONFLICT");
}

/** Internal synchronous ledger. All transitions and their audit rows share one immediate transaction. */
export class SupervisorLedger {
  private epoch = 0;
  constructor(private readonly db: SqlDatabase, private readonly id: string, private readonly clock?: () => number) {
    if (!id.trim()) throw new SupervisorFault("INVALID_ARGUMENT");
  }

  acquire(ms: number, leaseMs: number): { epoch: number; leaseExpiresAt: string } {
    const at = iso(ms);
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw new SupervisorFault("INVALID_ARGUMENT");
    const expires = iso(ms + leaseMs);
    const term = inImmediateTx(this.db, () => {
      const row = this.db.prepare("SELECT * FROM sf_sup_leadership WHERE id=1").get();
      const renew = !!row && String(row.lease_expires_at) > at;
      if (renew && row.supervisor_id !== this.id) throw new SupervisorFault("LEADERSHIP_HELD");
      const epoch = Number(row?.epoch ?? 0) + (renew ? 0 : 1);
      if (!Number.isSafeInteger(epoch)) throw new SupervisorFault("STATE_CONFLICT");
      if (row) {
        one(this.db.prepare(`UPDATE sf_sup_leadership SET supervisor_id=?, lease_expires_at=?, epoch=?
          WHERE id=1 AND epoch=? AND supervisor_id=? AND lease_expires_at=?`)
          .run(this.id, expires, epoch, row.epoch, row.supervisor_id, row.lease_expires_at));
      } else {
        one(this.db.prepare("INSERT INTO sf_sup_leadership(id,supervisor_id,lease_expires_at,epoch) VALUES(1,?,?,?)")
          .run(this.id, expires, epoch));
      }
      if (!renew) this.event({ ms, epoch }, null, "leadership_acquired", { supervisorId: this.id });
      return { epoch, leaseExpiresAt: expires };
    });
    this.epoch = term.epoch;
    return term;
  }

  fence(ms: number): Fence {
    const f = { ms, epoch: this.epoch };
    this.check(f);
    return f;
  }

  /** The caller retains this exact epoch across awaits, even when the same object reacquires. */
  check(f: Fence): void {
    iso(f.ms);
    const at = iso(Math.max(f.ms, this.clock?.() ?? f.ms));
    if (f.epoch !== this.epoch || !this.db.prepare(`SELECT 1 FROM sf_sup_leadership
        WHERE id=1 AND supervisor_id=? AND epoch=? AND lease_expires_at>?`).get(this.id, f.epoch, at)) {
      throw new SupervisorFault("STALE_SUPERVISOR_EPOCH");
    }
  }

  tx<T>(f: Fence, body: () => T): T {
    return inImmediateTx(this.db, () => { this.check(f); return body(); });
  }

  activeIds(): string[] {
    return this.db.prepare(`SELECT unit_id FROM sf_sup_units WHERE status IN
      ('starting','running','idle','restarting','draining') ORDER BY unit_id`).all().map(row => String(row.unit_id));
  }

  unit(id: string): UnitRow {
    const row = this.db.prepare("SELECT * FROM sf_sup_units WHERE unit_id=?").get(id);
    if (!row) throw new SupervisorFault("UNIT_NOT_FOUND");
    const unit = row as unknown as UnitRow;
    const h = this.db.prepare("SELECT * FROM sf_sup_handles WHERE unit_id=? AND stopped_at IS NULL").get(id);
    if (h) {
      unit.handle = { handleId: String(h.handle_id), unitId: id, startedAt: String(h.started_at) };
      if (h.pid != null) unit.handle.pid = Number(h.pid);
      if (h.session_uid != null) unit.handle.sessionUid = String(h.session_uid);
      if (h.adapter_meta_json != null) unit.handle.meta = JSON.parse(String(h.adapter_meta_json));
    }
    return unit;
  }

  register(f: Fence, id: string, kind: RuntimeAdapterKind, json: string, max: number, base: number): UnitStatus {
    return this.tx(f, () => {
      const previous = this.db.prepare("SELECT spec_json,status FROM sf_sup_units WHERE unit_id=?").get(id);
      if (previous) {
        if (previous.spec_json !== json) throw new SupervisorFault("STATE_CONFLICT");
        return previous.status as UnitStatus;
      }
      one(this.db.prepare(`INSERT INTO sf_sup_units(unit_id,adapter_kind,status,spec_json,max_restarts,backoff_base_ms,created_at,updated_at)
        VALUES(?,?,'registered',?,?,?,?,?)`).run(id, kind, json, max, base, iso(f.ms), iso(f.ms)));
      this.event(f, id, "registered", { kind });
      return "registered";
    });
  }

  /** Snapshot CAS includes the open handle to rule out running → stopped → running ABA. */
  move(f: Fence, from: UnitRow, changes: Transition): void {
    const next = { ...from, ...changes };
    one(this.db.prepare(`UPDATE sf_sup_units SET status=?,desired_state=?,restart_count=?,next_retry_at=?,drain_deadline=?,updated_at=?
      WHERE unit_id=? AND status=? AND desired_state=? AND restart_count=? AND next_retry_at IS ? AND drain_deadline IS ?
        AND (SELECT handle_id FROM sf_sup_handles WHERE unit_id=? AND stopped_at IS NULL) IS ?`)
      .run(next.status, next.desired_state, next.restart_count, next.next_retry_at, next.drain_deadline, iso(f.ms),
        from.unit_id, from.status, from.desired_state, from.restart_count, from.next_retry_at, from.drain_deadline,
        from.unit_id, from.handle?.handleId ?? null));
  }

  attach(unit: UnitRow, h: AdapterHandle): void {
    // Never serialize arbitrary adapter output or environment values into the control DB.
    const meta = unit.adapter_kind === "remote_transport" && validEndpoint(h.meta?.endpoint)
      ? JSON.stringify({ endpoint: h.meta.endpoint, timeoutMs: Number(h.meta.timeoutMs) }) : null;
    one(this.db.prepare(`INSERT INTO sf_sup_handles(handle_id,unit_id,pid,session_uid,started_at,adapter_meta_json)
      VALUES(?,?,?,?,?,?)`).run(h.handleId, unit.unit_id, h.pid ?? null, h.sessionUid ?? null, h.startedAt, meta));
  }

  close(f: Fence, unit: UnitRow, exitCode?: number): void {
    if (!unit.handle) return;
    one(this.db.prepare(`UPDATE sf_sup_handles SET stopped_at=?,exit_code=?
      WHERE unit_id=? AND handle_id=? AND stopped_at IS NULL`).run(iso(f.ms), exitCode ?? null, unit.unit_id, unit.handle.handleId));
  }

  event(f: Fence, unitId: string | null, kind: string, detail: object = {}, actor = "system"): void {
    one(this.db.prepare(`INSERT INTO sf_sup_events(event_id,unit_id,kind,detail_json,actor,created_at)
      VALUES(?,?,?,?,?,?)`).run(randomUUID(), unitId, kind, JSON.stringify({ ...detail, epoch: f.epoch }), actor, iso(f.ms)));
  }
}
