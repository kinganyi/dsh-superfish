import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { SqlDatabase } from "../../storage/sqlite-engine";
import type { AdapterProbe, RuntimeAdapter } from "./runtime-adapter";
import { iso, SupervisorFault, SupervisorLedger, type Fence, type UnitRow } from "./supervisor-ledger";
import type { AdapterHandle, RuntimeAdapterKind, RuntimeUnitSpec, SupervisorResult, TickSummary, UnitStatus } from "./types";

export interface SupervisorOptions {
  db: SqlDatabase;
  adapters: Record<RuntimeAdapterKind, RuntimeAdapter>;
  supervisorId: string;
  allowedRoots?: string[];
  now?: () => number;
}

function failure(error: unknown): { ok: false; code: SupervisorFault["code"] } {
  return { ok: false, code: error instanceof SupervisorFault ? error.code : "STORAGE_ERROR" };
}

function safe<T extends object>(work: () => T): SupervisorResult<T> {
  try { return { ok: true, ...work() }; } catch (error) { return failure(error); }
}

function duration(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
}

/** Keep executable arguments, prompts, label values and environment out of the durable audit surface.
 * A replacement host may re-supply exactly the same launch material through idempotent registration. */
function descriptor(spec: RuntimeUnitSpec): string {
  const { unitId, kind, maxRestarts = 3, backoffBaseMs = 1000, timeoutMs, command, args, prompt, cwd, envAllowlist, labels } = spec;
  const sorted = (o?: Record<string, string>) => o && Object.entries(o).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const launch = JSON.stringify({ command, args, prompt, cwd, env: sorted(envAllowlist), labels: sorted(labels) });
  const launchFingerprint = launch === "{}" ? undefined : createHash("sha256").update(launch).digest("hex");
  return JSON.stringify({ unitId, kind, maxRestarts, backoffBaseMs, timeoutMs, launchFingerprint });
}

type Step = "restarted" | "stopped" | "scheduled" | "circuitsOpened" | "unreachable" | "pending" | undefined;

/** The host owns scheduling. No background interval, no transaction spans an adapter await. */
export class SupervisorService {
  private readonly ledger: SupervisorLedger;
  private readonly adapters: SupervisorOptions["adapters"];
  private readonly now: () => number;
  private readonly specs = new Map<string, RuntimeUnitSpec>();
  private readonly stopping = new Set<string>();
  private readonly validateCwd?: (cwd: string) => boolean;
  private ticking = false;
  private shutdownClock?: () => number;
  private get shuttingDown(): boolean { return this.shutdownClock !== undefined; }

  /** Bound only the adapter await, never abandon a tick that can still write to a disposed DB. */
  private async withinShutdown<T>(action: Promise<T>, deadline: number | null): Promise<T | undefined> {
    if (!this.shutdownClock || deadline === null) return action;
    const remaining = Math.max(0, deadline - this.shutdownClock());
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([action, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), remaining);
      })]);
    } finally { clearTimeout(timer); }
  }

  constructor(options: SupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.ledger = new SupervisorLedger(options.db, options.supervisorId, options.now);
    this.adapters = { ...options.adapters };
    if (options.allowedRoots) {
      const roots = options.allowedRoots.flatMap(root => {
        try { return isAbsolute(root) && statSync(root).isDirectory() ? [realpathSync.native(root)] : []; }
        catch { return []; }
      });
      this.validateCwd = cwd => {
        try {
          if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) return false;
          const target = realpathSync.native(cwd);
          return roots.some(root => {
            const path = relative(root, target);
            return !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
          });
        } catch { return false; }
      };
    }
  }

  acquireLeadership(nowIso: string, leaseMs: number) {
    return safe(() => this.ledger.acquire(Date.parse(nowIso), leaseMs));
  }

  registerUnit(spec: RuntimeUnitSpec, nowIso: string) {
    return safe(() => {
      const f = this.ledger.fence(Date.parse(nowIso));
      const max = spec.maxRestarts ?? 3;
      const base = spec.backoffBaseMs ?? 1000;
      if (!spec.unitId?.trim() || !Object.hasOwn(this.adapters, spec.kind) || this.adapters[spec.kind].kind !== spec.kind ||
          !Number.isSafeInteger(max) || max < 0 || !duration(base) || !base ||
          (spec.timeoutMs != null && (!duration(spec.timeoutMs) || !spec.timeoutMs))) throw new SupervisorFault("INVALID_ARGUMENT");
      const copy = structuredClone(spec);
      const status = this.ledger.register(f, spec.unitId, spec.kind, descriptor(copy), max, base);
      this.specs.set(spec.unitId, copy);
      return { status };
    });
  }

  private launchSpec(unit: UnitRow): RuntimeUnitSpec {
    const cached = this.specs.get(unit.unit_id);
    if (cached) return structuredClone(cached);
    const saved = JSON.parse(unit.spec_json) as RuntimeUnitSpec & { launchFingerprint?: string };
    if (saved.launchFingerprint) throw new SupervisorFault("SPEC_REQUIRED");
    return saved;
  }

  async startUnit(unitId: string, nowIso: string): Promise<SupervisorResult<{ handle: AdapterHandle }>> {
    try {
      const f = this.ledger.fence(Date.parse(nowIso));
      const u = this.ledger.unit(unitId);
      if (u.status === "circuit_open") throw new SupervisorFault("CIRCUIT_OPEN");
      if (u.handle && (u.status === "running" || u.status === "idle")) return { ok: true, handle: u.handle };
      if (u.status !== "registered" && u.status !== "stopped" && u.status !== "failed") throw new SupervisorFault("UNIT_BUSY");
      const result = await this.launch(f, u);
      return result.handle ? { ok: true, handle: result.handle } : { ok: false, code: "START_FAILED" };
    } catch (error) { return failure(error); }
  }

  private async launch(f: Fence, u: UnitRow): Promise<{ handle?: AdapterHandle; step: Step }> {
    if (this.shuttingDown || u.handle) throw new SupervisorFault("UNIT_BUSY");
    const spec = this.launchSpec(u);
    if ((u.adapter_kind === "external_cli" || u.adapter_kind === "headless") && this.validateCwd &&
        (!spec.cwd || !this.validateCwd(spec.cwd))) throw new SupervisorFault("CWD_NOT_ALLOWED");
    const starting: UnitRow = { ...u, status: "starting", desired_state: "running", next_retry_at: null, drain_deadline: null };
    const adapter = this.adapters[u.adapter_kind];
    this.ledger.tx(f, () => {
      this.ledger.move(f, u, starting);
      this.ledger.event(f, u.unit_id, "starting", { restartCount: u.restart_count });
    });
    let handle: AdapterHandle;
    let signals = 0;
    this.ledger.check(f);
    try {
      handle = await adapter.start(spec, { now: () => f.ms, validateCwd: this.validateCwd, emit: () => { signals++; } });
      if (!handle?.handleId?.trim() || handle.unitId !== u.unit_id || !Number.isFinite(Date.parse(handle.startedAt))) {
        throw new Error("INVALID_HANDLE");
      }
    } catch {
      return { step: this.crash(f, starting, "start_failed") };
    }
    this.ledger.tx(f, () => {
      this.ledger.move(f, starting, { status: "running" });
      this.ledger.attach(starting, handle);
      this.ledger.event(f, u.unit_id, "started", { restartCount: u.restart_count, signals });
    });
    return { handle, step: "restarted" };
  }

  private crash(f: Fence, u: UnitRow, reason: "exited" | "error" | "start_failed", exitCode?: number): Step {
    return this.ledger.tx(f, () => {
      const opened = u.restart_count >= u.max_restarts;
      const count = u.restart_count + (opened ? 0 : 1);
      const delay = u.backoff_base_ms * 2 ** u.restart_count;
      const retry = opened ? null : Math.min(Number.MAX_SAFE_INTEGER, f.ms + delay);
      const status = opened ? "circuit_open" : "restarting";
      this.ledger.move(f, u, { status, restart_count: count, next_retry_at: retry });
      this.ledger.close(f, u, exitCode);
      this.ledger.event(f, u.unit_id, opened ? "circuit_open" : "restart_scheduled", { reason, exitCode, restartCount: count, nextRetryAt: retry });
      return opened ? "circuitsOpened" : "scheduled";
    });
  }

  resetCircuit(unitId: string, actor: string, nowIso: string) {
    return safe(() => {
      const f = this.ledger.fence(Date.parse(nowIso));
      if (!/^human:[^\s:]+$/.test(actor)) throw new SupervisorFault("HUMAN_REQUIRED");
      return this.ledger.tx(f, () => {
        const u = this.ledger.unit(unitId);
        if (u.status !== "circuit_open") throw new SupervisorFault("NOT_CIRCUIT_OPEN");
        this.ledger.move(f, u, { status: "registered", desired_state: "running", restart_count: 0, next_retry_at: null, drain_deadline: null });
        this.ledger.event(f, unitId, "circuit_reset", { previousRestarts: u.restart_count }, actor);
        return { status: "registered" as const };
      });
    });
  }

  /** Pause is an admission gate, not an OS suspend: existing work and heartbeats continue. */
  pauseUnit(unitId: string, nowIso: string) { return this.admission(unitId, nowIso, true); }
  resumeUnit(unitId: string, nowIso: string) { return this.admission(unitId, nowIso, false); }

  private admission(id: string, nowIso: string, pause: boolean) {
    return safe(() => {
      const f = this.ledger.fence(Date.parse(nowIso));
      return this.ledger.tx(f, () => {
        const u = this.ledger.unit(id);
        if (this.shuttingDown || !["running", "idle", "restarting"].includes(u.status)) throw new SupervisorFault("UNIT_BUSY");
        const desired = pause ? "paused" : "running";
        if (desired !== u.desired_state) {
          this.ledger.move(f, u, { desired_state: desired });
          this.ledger.event(f, id, pause ? "paused" : "resumed");
        }
        return { status: u.status };
      });
    });
  }

  async sendUnit(unitId: string, message: string, nowIso: string): Promise<SupervisorResult> {
    try {
      const f = this.ledger.fence(Date.parse(nowIso));
      const u = this.ledger.unit(unitId);
      const adapter = this.adapters[u.adapter_kind];
      if (this.shuttingDown || u.desired_state !== "running" || !u.handle || !adapter.send ||
          (u.status !== "running" && u.status !== "idle")) throw new SupervisorFault("NOT_ACCEPTING_WORK");
      this.ledger.check(f);
      try { await adapter.send(u.handle, message); } catch { throw new SupervisorFault("SEND_FAILED"); }
      this.ledger.check(f);
      return { ok: true };
    } catch (error) { return failure(error); }
  }

  drainUnit(unitId: string, timeoutMs: number, nowIso: string) {
    return safe(() => {
      const f = this.ledger.fence(Date.parse(nowIso));
      return { status: this.drain(f, unitId, timeoutMs).status };
    });
  }

  private drain(f: Fence, id: string, timeoutMs: number): UnitRow {
    if (!duration(timeoutMs)) throw new SupervisorFault("INVALID_ARGUMENT");
    return this.ledger.tx(f, () => {
      const u = this.ledger.unit(id);
      if (u.status === "circuit_open") throw new SupervisorFault("CIRCUIT_OPEN");
      if (u.status === "starting" && !u.handle) throw new SupervisorFault("UNIT_BUSY");
      if (u.status === "stopped") return u;
      const deadline = Math.min(f.ms + timeoutMs, u.drain_deadline ?? Infinity);
      if (u.status !== "draining" || u.drain_deadline !== deadline) {
        this.ledger.move(f, u, { status: "draining", desired_state: "stopped", drain_deadline: deadline, next_retry_at: null });
        this.ledger.event(f, id, "draining", { deadline });
      }
      return this.ledger.unit(id);
    });
  }

  async stopUnit(unitId: string, nowIso: string, graceMs = 1000): Promise<SupervisorResult> {
    try {
      const f = this.ledger.fence(Date.parse(nowIso));
      const u = this.drain(f, unitId, graceMs);
      if (u.status === "stopped") return { ok: true };
      const step = await this.close(f, u, Math.min(graceMs, Math.max(0, u.drain_deadline! - f.ms)), false);
      return step === "stopped" ? { ok: true } : { ok: false, code: "STOP_FAILED" };
    } catch (error) { return failure(error); }
  }

  private async close(f: Fence, u: UnitRow, graceMs: number, drainTimedOut: boolean, exitCode?: number): Promise<Step> {
    if (this.stopping.has(u.unit_id)) return "pending";
    this.stopping.add(u.unit_id);
    try {
      this.ledger.check(f);
      let result = { stopped: !u.handle, forced: false };
      if (u.handle) {
        const current = this.ledger.unit(u.unit_id);
        if (current.status !== "draining" || current.handle?.handleId !== u.handle.handleId) return "pending";
        try {
          const stop = this.adapters[u.adapter_kind].stop(u.handle, { graceMs });
          result = (await this.withinShutdown(stop, u.drain_deadline)) ?? { stopped: false, forced: false };
        } catch { result = { stopped: false, forced: false }; }
      }
      return this.ledger.tx(f, () => {
        if (!result.stopped) {
          this.ledger.event(f, u.unit_id, "stop_pending", { drainTimedOut, forced: result.forced });
          return "pending";
        }
        this.ledger.move(f, u, { status: "stopped", desired_state: "stopped", drain_deadline: null, next_retry_at: null });
        this.ledger.close(f, u, exitCode);
        this.ledger.event(f, u.unit_id, "stopped", { drainTimedOut, forced: result.forced });
        return "stopped";
      });
    } finally { this.stopping.delete(u.unit_id); }
  }

  private async advance(f: Fence, u: UnitRow): Promise<Step> {
    if (u.status === "restarting") {
      if (u.desired_state !== "running" || this.shuttingDown || u.next_retry_at == null || u.next_retry_at > f.ms) return "pending";
      return (await this.launch(f, u)).step;
    }
    if (this.shuttingDown && u.status !== "draining") return "pending";
    if (this.shutdownClock) f = { ...f, ms: Math.max(f.ms, this.shutdownClock()) };
    if (u.status === "draining" && (!u.handle || f.ms >= u.drain_deadline!)) {
      return this.close(f, u, 0, !!u.handle);
    }
    if (!u.handle || this.stopping.has(u.unit_id)) return "pending";
    this.ledger.check(f);
    let probe: AdapterProbe | undefined;
    try { probe = await this.withinShutdown(this.adapters[u.adapter_kind].probe(u.handle), u.drain_deadline); }
    catch { probe = { alive: false, state: "unreachable" }; }
    if (this.shutdownClock) f = { ...f, ms: Math.max(f.ms, this.shutdownClock()) };
    this.ledger.check(f);
    if (u.status === "draining" && (!probe || f.ms >= u.drain_deadline!)) return this.close(f, u, 0, true);
    if (!probe) return "unreachable";
    if (u.status === "draining") {
      if (probe.alive && probe.state !== "idle") return "pending";
      return this.close(f, u, Math.min(1000, u.drain_deadline! - f.ms), false, probe.exitCode);
    }
    if (probe.state === "unreachable") return "unreachable";
    if (probe.state === "error" || probe.state === "exited") return this.crash(f, u, probe.state, probe.exitCode);
    if (!probe.alive) return "unreachable";
    const status: UnitStatus = probe.state;
    this.ledger.tx(f, () => {
      this.ledger.move(f, u, { status });
      if (status !== u.status) this.ledger.event(f, u.unit_id, status);
    });
    return undefined;
  }

  async tick(nowMs: number): Promise<SupervisorResult<TickSummary>> {
    const summary: TickSummary = { processed: 0, restarted: 0, scheduled: 0, circuitsOpened: 0, stopped: 0, unreachable: 0, pending: 0, skipped: false };
    try {
      const f = this.ledger.fence(nowMs);
      if (this.ticking) return { ok: true, ...summary, skipped: true };
      this.ticking = true;
      try {
        for (const id of this.ledger.activeIds()) {
          this.ledger.check(f);
          summary.processed++;
          try {
            const step = await this.advance(f, this.ledger.unit(id));
            if (step) summary[step]++;
          } catch (error) {
            if (!(error instanceof SupervisorFault) || !["STATE_CONFLICT", "UNIT_BUSY", "SPEC_REQUIRED", "CWD_NOT_ALLOWED"].includes(error.code)) throw error;
            summary.pending++;
          }
        }
        this.ledger.check(f);
        return { ok: true, ...summary };
      } finally { this.ticking = false; }
    } catch (error) { return failure(error); }
  }

  /** Best effort within one shared shutdown budget; never report an unconfirmed stop as success. */
  async stopAll(timeoutMs: number): Promise<SupervisorResult> {
    try {
      const start = this.now();
      const f = this.ledger.fence(start);
      if (!duration(timeoutMs)) throw new SupervisorFault("INVALID_ARGUMENT");
      if (this.shuttingDown) throw new SupervisorFault("SHUTDOWN_PENDING");
      const deadline = start + timeoutMs;
      const wallStart = Date.now();
      const readClock = () => Math.max(this.now(), start + (Date.now() - wallStart));
      this.shutdownClock = readClock;
      let ms = start;
      try {
        for (;;) {
          this.ledger.check({ ...f, ms });
          for (const id of this.ledger.activeIds()) {
            try { this.drain({ ...f, ms }, id, Math.max(0, deadline - ms)); }
            catch (error) { if (!(error instanceof SupervisorFault) || error.code !== "UNIT_BUSY") throw error; }
          }
          const result = await this.tick(ms);
          if (!result.ok) return result;
          if (!this.ledger.activeIds().length) return { ok: true };
          if (ms >= deadline || (readClock() >= deadline && result.pending > 0 && result.stopped === 0)) {
            throw new SupervisorFault("SHUTDOWN_PENDING");
          }
          const wait = Math.min(25, deadline - readClock());
          if (wait > 0) await new Promise<void>(resolve => setTimeout(resolve, wait));
          ms = readClock();
        }
      } finally { this.shutdownClock = undefined; }
    } catch (error) { return failure(error); }
  }
}
