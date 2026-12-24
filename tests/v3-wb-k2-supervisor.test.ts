import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inImmediateTx, openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import {
  ExternalExecutorAdapter, HeadlessAdapter, LocalSessionAdapter, RemoteTransportAdapter, SupervisorService,
  type AdapterHandle, type AdapterProbe, type AdapterStartContext, type ChildProcessLike,
  type RuntimeAdapter, type RuntimeUnitSpec, type SpawnFn,
} from "../src/app/supervisor";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const migrationDir = join(root, "src/storage/migrations/control");
const drafts = ["0058_v73_supervisor_units.sql.draft", "0059_v74_supervisor_events.sql.draft"].map(name =>
  readFileSync(join(root, "migration-handoff/wb-k2", name), "utf8"));
const base = Date.parse("2026-12-25T00:00:00.000Z");
const ms = (delta = 0) => base + delta;
const iso = (delta = 0) => new Date(ms(delta)).toISOString();
const context: AdapterStartContext = { now: ms, emit: () => {} };
const dbs: SqlDatabase[] = [];
const dirs: string[] = [];

function tempDir() {
  const directory = mkdtempSync(join(tmpdir(), "sf-wb-k2-"));
  dirs.push(directory);
  return directory;
}

function database(path = ":memory:", withBaseline = false) {
  const db = openSqlite(path);
  dbs.push(db);
  db.exec("PRAGMA foreign_keys = ON");
  if (withBaseline) {
    const files = readdirSync(migrationDir).filter(name => name.endsWith(".sql")).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sql = readFileSync(join(migrationDir, file), "utf8");
      inImmediateTx(db, () => db.exec(sql));
    }
  }
  for (const sql of drafts) inImmediateTx(db, () => db.exec(sql));
  return db;
}

afterEach(() => {
  vi.useRealTimers();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

class FakeProcess extends EventEmitter implements ChildProcessLike {
  readonly pid = 142;
  exitCode: number | null = null;
  signals: string[] = [];
  constructor(private readonly finishOn: "soft" | "force" | "never" = "soft") { super(); }
  finish(code: number) { this.exitCode = code; this.emit("exit", code); }
  kill(signal: "SIGTERM" | "SIGKILL" = "SIGTERM") {
    this.signals.push(signal);
    if (this.finishOn === "soft" || (signal === "SIGKILL" && this.finishOn === "force")) this.finish(0);
    return true;
  }
}

const processSpec: RuntimeUnitSpec = {
  unitId: "child", kind: "headless", command: "fake-worker", args: ["arg with spaces", "one;two", ""],
  cwd: root, envAllowlist: { LANG: "C", MODE: "test" },
};
const local: RuntimeUnitSpec = { unitId: "u", kind: "local_session" };
const remote: RuntimeUnitSpec = { unitId: "node", kind: "remote_transport", labels: { endpoint: "station-1" } };

describe("injected adapters", () => {
  it.each(["headless", "external_cli"] as const)("%s forwards argv intact with no shell or ambient environment", async kind => {
    const child = new FakeProcess();
    const spawnFn = vi.fn<SpawnFn>(() => child);
    const adapter = kind === "headless" ? new HeadlessAdapter(spawnFn, ms) : new ExternalExecutorAdapter(spawnFn, cwd => cwd === root, ms);
    const handle = await adapter.start({ ...processSpec, kind }, context);
    expect(handle).toMatchObject({ pid: 142, unitId: "child", startedAt: iso() });
    expect(spawnFn).toHaveBeenCalledWith("fake-worker", ["arg with spaces", "one;two", ""], {
      shell: false, cwd: root, env: { LANG: "C", MODE: "test" }, windowsHide: true, stdio: "ignore",
    });
    expect(Object.keys(spawnFn.mock.calls[0][2].env).sort()).toEqual(["LANG", "MODE"]);
    expect(await adapter.probe(handle)).toEqual({ alive: true, state: "running" });
    expect(await adapter.stop(handle, { graceMs: 100 })).toEqual({ stopped: true, forced: false });
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(await adapter.probe(handle)).toEqual({ alive: false, state: "exited", exitCode: 0 });
    await adapter.stop(handle, { graceMs: 0 });
    expect(child.signals).toHaveLength(1);
  });

  it("requires the executor cwd policy and rejects missing or denied directories before spawn", async () => {
    const spawnFn = vi.fn<SpawnFn>(() => new FakeProcess());
    const valid = vi.fn(() => false);
    const adapter = new ExternalExecutorAdapter(spawnFn, valid);
    for (const cwd of [root, undefined]) {
      await expect(adapter.start({ ...processSpec, cwd, kind: "external_cli" }, context)).rejects.toThrow("CWD_NOT_ALLOWED");
    }
    expect(valid).toHaveBeenCalledWith(root);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("never signals an untracked handle or a different unit with the same pid", async () => {
    const child = new FakeProcess();
    const adapter = new HeadlessAdapter(() => child);
    const h = await adapter.start(processSpec, context);
    for (const other of [{ ...h, unitId: "other" }, { ...h, handleId: "other" }]) {
      expect(await adapter.stop(other, { graceMs: 0 })).toEqual({ stopped: false, forced: false });
      expect((await adapter.probe(other)).state).toBe("unreachable");
    }
    expect(child.signals).toHaveLength(0);
    child.finish(17);
    expect(await adapter.probe(h)).toMatchObject({ state: "exited", exitCode: 17 });
  });

  it("caches a spawn error without reporting its message or terminating twice", async () => {
    const child = new FakeProcess();
    const adapter = new HeadlessAdapter(() => child);
    const h = await adapter.start(processSpec, context);
    child.emit("error", new Error("private diagnostic"));
    expect(await adapter.probe(h)).toEqual({ state: "error", alive: false });
    await adapter.stop(h, { graceMs: 0 });
    expect(child.signals).toHaveLength(0);
  });

  it("shares one graceful stop and only escalates after the grace period", async () => {
    vi.useFakeTimers();
    const child = new FakeProcess("force");
    const adapter = new HeadlessAdapter(() => child);
    const h = await adapter.start(processSpec, context);
    const stops = [adapter.stop(h, { graceMs: 50 }), adapter.stop(h, { graceMs: 50 })];
    await vi.advanceTimersByTimeAsync(49);
    expect(child.signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await Promise.all(stops)).toEqual([{ stopped: true, forced: true }, { stopped: true, forced: true }]);
    expect(child.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not mistake a dispatched signal for confirmed exit", async () => {
    const child = new FakeProcess("never");
    const adapter = new HeadlessAdapter(() => child);
    const h = await adapter.start(processSpec, context);
    expect(await adapter.stop(h, { graceMs: 0 })).toEqual({ stopped: false, forced: true });
    child.finish(1);
    expect(await adapter.stop(h, { graceMs: 0 })).toEqual({ stopped: true, forced: true });
  });

  it("maps bridge lifecycle and delegates prompts to the exact session", async () => {
    const bridge = {
      spawn: vi.fn(async () => ({ sessionUid: "root-1" })), status: vi.fn(async () => ({ alive: true, state: "idle" })),
      prompt: vi.fn(async () => {}), close: vi.fn(async () => {}),
    };
    const adapter = new LocalSessionAdapter(bridge);
    const h = await adapter.start(local, context);
    expect(bridge.spawn).toHaveBeenCalledWith(local);
    expect(await adapter.probe(h)).toEqual({ alive: true, state: "idle" });
    expect(bridge.status).toHaveBeenCalledWith("root-1");
    await adapter.send(h, "continue");
    expect(bridge.prompt).toHaveBeenCalledWith("root-1", "continue");
    expect(await adapter.stop(h, { graceMs: 20 })).toEqual({ stopped: true, forced: false });
    expect(bridge.close).toHaveBeenCalledWith("root-1");
  });

  it("routes start/status/stop via one remote handle and does not leak a rejected probe", async () => {
    const request = vi.fn().mockResolvedValueOnce({ handleId: "worker-7" })
      .mockResolvedValueOnce({ alive: true, state: "running" }).mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ stopped: true, forced: true });
    const adapter = new RemoteTransportAdapter({ request });
    const h = await adapter.start(remote, context);
    expect(h.handleId).toBe("worker-7");
    expect(await adapter.probe(h)).toEqual({ alive: true, state: "running" });
    expect(await adapter.probe(h)).toEqual({ alive: false, state: "unreachable" });
    expect(await adapter.stop(h, { graceMs: 0 })).toEqual({ stopped: true, forced: true });
    expect(request.mock.calls).toEqual([
      ["station-1", "start", remote, 15000], ["station-1", "status", { handleId: "worker-7" }, 15000],
      ["station-1", "status", { handleId: "worker-7" }, 15000], ["station-1", "stop", { handleId: "worker-7", graceMs: 0 }, 15000],
    ]);
  });

  it("bounds even a transport that does not settle, and rejects absent routing", async () => {
    vi.useFakeTimers();
    const request = vi.fn().mockResolvedValueOnce({ handleId: "worker-7" }).mockReturnValueOnce(new Promise(() => {}));
    const adapter = new RemoteTransportAdapter({ request });
    await expect(adapter.start({ ...remote, labels: {} }, context)).rejects.toThrow("INVALID_ENDPOINT");
    const h = await adapter.start({ ...remote, timeoutMs: 12 }, context);
    const pending = adapter.probe(h);
    await vi.advanceTimersByTimeAsync(12);
    expect(await pending).toEqual({ alive: false, state: "unreachable" });
    expect(request.mock.calls[1][3]).toBe(12);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function fixture(db = database(), supervisorId = "A", allowedRoots?: string[]) {
  let time = base;
  let seq = 0;
  const txFlags: boolean[] = [];
  const capture = () => { txFlags.push(!!db.isTransaction); };
  const start = vi.fn(async (spec: RuntimeUnitSpec, ctx: AdapterStartContext): Promise<AdapterHandle> => {
    capture();
    return { handleId: `${supervisorId}-${++seq}`, unitId: spec.unitId, startedAt: new Date(ctx.now()).toISOString() };
  });
  const probe = vi.fn(async (_handle: AdapterHandle): Promise<AdapterProbe> => { capture(); return { alive: true, state: "running" }; });
  const stop = vi.fn(async (_h: AdapterHandle, { graceMs }: { graceMs: number }) => { capture(); return { stopped: true, forced: graceMs === 0 }; });
  const send = vi.fn(async () => { capture(); });
  const make = (kind: RuntimeAdapter["kind"]) => ({ kind, start, probe, stop, send });
  const adapters = { local_session: make("local_session"), headless: make("headless"), external_cli: make("external_cli"), remote_transport: make("remote_transport") };
  const service = new SupervisorService({ db, supervisorId, adapters, now: () => time, allowedRoots });
  const unit = (id = "u") => db.prepare("SELECT * FROM sf_sup_units WHERE unit_id=?").get(id)!;
  const events = (kind: string) => db.prepare("SELECT * FROM sf_sup_events WHERE kind=? ORDER BY rowid").all(kind);
  const tick = async (delta: number) => {
    time = ms(delta);
    const result = await service.tick(time);
    expect(result).toMatchObject({ ok: true });
    return result;
  };
  const boot = async (changes: Partial<RuntimeUnitSpec> = {}) => {
    expect(service.acquireLeadership(iso(), 120_000)).toMatchObject({ ok: true });
    expect(service.registerUnit({ ...local, ...changes }, iso())).toEqual({ ok: true, status: "registered" });
    expect(await service.startUnit(changes.unitId ?? "u", iso())).toMatchObject({ ok: true });
  };
  return { db, service, unit, events, tick, boot, start, send, probe, stop, txFlags, setTime: (n: number) => { time = ms(n); } };
}
const stale = { ok: false, code: "STALE_SUPERVISOR_EPOCH" };
const exited: AdapterProbe = { alive: false, state: "exited", exitCode: 17 };
const idle: AdapterProbe = { alive: true, state: "idle" };

describe("supervisor ledger and fencing", () => {
  it("applies the full control baseline plus drafts to an isolated database, including FK and one-live-handle checks", async () => {
    const db = database(join(tempDir(), "control.sqlite"), true);
    const x = fixture(db);
    await x.boot();
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'sf_sup_*' ORDER BY name").all().map(row => row.name))
      .toEqual(["sf_sup_events", "sf_sup_handles", "sf_sup_leadership", "sf_sup_units"]);
    expect(db.prepare("PRAGMA index_list(sf_sup_handles)").all()).toContainEqual(expect.objectContaining({ name: "sf_sup_handles_live", unique: 1, partial: 1 }));
    const insert = db.prepare("INSERT INTO sf_sup_handles(handle_id, unit_id, started_at) VALUES(?,?,?)");
    expect(() => insert.run("fake", "missing", iso())).toThrow(/FOREIGN KEY/);
    expect(() => insert.run("second", "u", iso())).toThrow(/UNIQUE/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  it("renews without increment, excludes a contender on a second connection, and fences the old term at exact expiry", async () => {
    const path = join(tempDir(), "leadership.sqlite");
    const a = fixture(database(path));
    const b = fixture(database(path), "B");
    expect(a.service.acquireLeadership(iso(), 50)).toEqual({ ok: true, epoch: 1, leaseExpiresAt: iso(50) });
    expect(a.service.acquireLeadership(iso(10), 60)).toMatchObject({ ok: true, epoch: 1 });
    expect(a.service.registerUnit(local, iso(11)).ok).toBe(true);
    expect(b.service.acquireLeadership(iso(69), 100)).toEqual({ ok: false, code: "LEADERSHIP_HELD" });
    expect(b.service.acquireLeadership(iso(70), 100)).toMatchObject({ ok: true, epoch: 2 });
    expect(await a.service.startUnit("u", iso(71))).toEqual(stale);
    expect(a.service.drainUnit("u", 10, iso(71))).toEqual(stale);
    expect(await a.service.stopUnit("u", iso(71))).toEqual(stale);
    expect(await a.service.tick(ms(71))).toEqual(stale);
    expect(a.txFlags).toEqual([]);
    expect((await b.service.startUnit("u", iso(71))).ok).toBe(true);
    expect(b.unit().status).toBe("running");
  });

  it("refuses writes before a lease and after expiry even without a successor", async () => {
    const x = fixture();
    expect(x.service.registerUnit(local, iso())).toEqual(stale);
    expect(x.service.acquireLeadership(iso(), 0)).toEqual({ ok: false, code: "INVALID_ARGUMENT" });
    expect(x.service.acquireLeadership(iso(), 5)).toMatchObject({ epoch: 1 });
    x.service.registerUnit(local, iso());
    expect(await x.service.startUnit("u", iso(5))).toEqual(stale);
    expect(x.service.acquireLeadership(iso(5), 100)).toMatchObject({ epoch: 2 });
    expect(x.start).not.toHaveBeenCalled();
  });

  it("discards an in-flight result even if the same instance reacquired a newer epoch", async () => {
    const x = fixture();
    await x.boot();
    const pending = Promise.withResolvers<AdapterProbe>();
    x.probe.mockReturnValueOnce(pending.promise);
    const original = x.service.tick(ms(10));
    expect(x.service.acquireLeadership(iso(120_000), 5000)).toMatchObject({ epoch: 2 });
    pending.resolve(exited);
    expect(await original).toEqual(stale);
    expect(x.unit()).toMatchObject({ status: "running", restart_count: 0 });
    expect(x.events("restart_scheduled")).toHaveLength(0);
  });

  it("reserves starting before awaiting the adapter and makes registration and running starts idempotent", async () => {
    const x = fixture();
    x.service.acquireLeadership(iso(), 100);
    x.service.registerUnit(local, iso());
    const pending = Promise.withResolvers<AdapterHandle>();
    x.start.mockReturnValueOnce(pending.promise);
    const first = x.service.startUnit("u", iso());
    expect(x.unit().status).toBe("starting");
    expect(await x.service.startUnit("u", iso())).toEqual({ ok: false, code: "UNIT_BUSY" });
    expect(x.db.isTransaction).toBe(false);
    pending.resolve({ handleId: "h1", unitId: "u", startedAt: iso() });
    expect((await first).ok).toBe(true);
    expect(x.service.registerUnit(local, iso())).toMatchObject({ status: "running" });
    expect(x.service.registerUnit({ ...local, maxRestarts: 1 }, iso())).toEqual({ ok: false, code: "STATE_CONFLICT" });
    expect(await x.service.startUnit("u", iso())).toMatchObject({ handle: { handleId: "h1" } });
    expect(x.start).toHaveBeenCalledTimes(1);
    expect(x.events("registered")).toHaveLength(1);
  });

  it("rolls back a transition when the atomic audit write fails, without exposing internal details", async () => {
    const x = fixture();
    await x.boot();
    x.db.exec("CREATE TRIGGER deny_event BEFORE INSERT ON sf_sup_events BEGIN SELECT RAISE(ABORT, 'private diagnostic'); END;");
    expect(x.service.drainUnit("u", 10, iso())).toEqual({ ok: false, code: "STORAGE_ERROR" });
    expect(x.unit()).toMatchObject({ status: "running", desired_state: "running", drain_deadline: null });
    expect(x.db.isTransaction).toBe(false);
  });

  it("enforces canonical supervisor roots before invoking the injected executor", async () => {
    const x = fixture(database(), "A", [tempDir()]);
    x.service.acquireLeadership(iso(), 1000);
    x.service.registerUnit({ ...processSpec, kind: "external_cli" }, iso());
    expect(await x.service.startUnit("child", iso())).toEqual({ ok: false, code: "CWD_NOT_ALLOWED" });
    expect(x.start).not.toHaveBeenCalled();
  });

  it("keeps launch fields and adapter diagnostics out of the DB; a successor must rebind the same spec", async () => {
    const x = fixture();
    const marker = "private-input-not-for-storage";
    const spec = { ...local, args: [marker], prompt: marker, envAllowlist: { MODE: marker }, labels: { comment: marker } };
    x.start.mockImplementationOnce(async (s, ctx) => {
      ctx.emit("note", { value: marker });
      return { handleId: "fresh", unitId: s.unitId, startedAt: iso(), meta: { note: marker } };
    });
    await x.boot(spec);
    x.probe.mockResolvedValueOnce({ ...exited, detail: marker });
    await x.tick(1);
    for (const table of ["sf_sup_units", "sf_sup_handles", "sf_sup_events"]) {
      expect(JSON.stringify(x.db.prepare(`SELECT * FROM ${table}`).all())).not.toContain(marker);
    }
    const b = fixture(x.db, "B");
    b.service.acquireLeadership(iso(120_000), 2000);
    expect(await b.tick(120_000)).toMatchObject({ pending: 1 });
    expect(b.start).not.toHaveBeenCalled();
    expect(b.service.registerUnit(spec, iso(120_000)).ok).toBe(true);
    expect(await b.tick(120_001)).toMatchObject({ restarted: 1 });
    expect(b.start.mock.calls[0][0]).toEqual(spec);
  });
});

describe("explicit time and lifecycle", () => {
  it("backs off 1/2/4 seconds, records exit codes, opens after three restarts, and only resets on audited human action", async () => {
    const x = fixture();
    await x.boot();
    x.probe.mockResolvedValue(exited);
    let at = 1;
    for (const [i, delay] of [1000, 2000, 4000].entries()) {
      expect(await x.tick(at)).toMatchObject({ scheduled: 1 });
      expect(x.unit()).toMatchObject({ status: "restarting", restart_count: i + 1, next_retry_at: ms(at + delay) });
      await x.tick(at + delay - 1);
      expect(x.start).toHaveBeenCalledTimes(i + 1);
      expect(await x.tick(at + delay)).toMatchObject({ restarted: 1 });
      expect(x.unit()).toMatchObject({ status: "running", next_retry_at: null });
      at += delay + 1;
    }
    expect(await x.tick(at)).toMatchObject({ circuitsOpened: 1 });
    expect(x.unit()).toMatchObject({ status: "circuit_open", restart_count: 3, next_retry_at: null });
    expect(x.events("circuit_open")).toHaveLength(1);
    expect(x.db.prepare("SELECT COUNT(*) AS n FROM sf_sup_handles WHERE stopped_at IS NOT NULL AND exit_code=17").get()?.n).toBe(4);
    await x.tick(80_000);
    expect(x.start).toHaveBeenCalledTimes(4);
    expect(await x.service.startUnit("u", iso(80_000))).toEqual({ ok: false, code: "CIRCUIT_OPEN" });
    for (const actor of ["system", "  ", "bot:worker", "human:"]) {
      expect(x.service.resetCircuit("u", actor, iso(80_000))).toEqual({ ok: false, code: "HUMAN_REQUIRED" });
    }
    expect(x.service.resetCircuit("u", "human:owner", iso(80_001))).toMatchObject({ ok: true });
    expect(x.unit()).toMatchObject({ status: "registered", restart_count: 0, next_retry_at: null });
    expect(x.events("circuit_reset")).toMatchObject([{ actor: "human:owner" }]);
    expect(x.txFlags.every(flag => flag === false)).toBe(true);
  });

  it("counts rejected restart attempts without requiring a new handle and honors zero retry budget", async () => {
    const x = fixture();
    await x.boot({ backoffBaseMs: 10 });
    x.probe.mockResolvedValue({ alive: false, state: "error" });
    x.start.mockRejectedValue(new Error("private diagnostic"));
    await x.tick(0);
    await x.tick(10);
    await x.tick(30);
    expect(await x.tick(70)).toMatchObject({ circuitsOpened: 1 });
    expect(x.start).toHaveBeenCalledTimes(4);
    expect(x.unit().status).toBe("circuit_open");
    expect(x.events("restart_scheduled")).toHaveLength(3);
    const y = fixture();
    await y.boot({ maxRestarts: 0 });
    y.probe.mockResolvedValueOnce(exited);
    expect(await y.tick(1)).toMatchObject({ circuitsOpened: 1 });
    expect(y.start).toHaveBeenCalledTimes(1);
  });

  it("does not double-start for consecutive or concurrent identical ticks", async () => {
    const x = fixture();
    await x.boot();
    x.probe.mockResolvedValueOnce(exited);
    await x.tick(0);
    await x.tick(0);
    const pending = Promise.withResolvers<AdapterHandle>();
    x.start.mockReturnValueOnce(pending.promise);
    const first = x.tick(1000);
    expect(await x.tick(1000)).toMatchObject({ skipped: true, processed: 0 });
    pending.resolve({ handleId: "restart", unitId: "u", startedAt: iso(1000) });
    expect(await first).toMatchObject({ restarted: 1 });
    await x.tick(1000);
    expect(x.start).toHaveBeenCalledTimes(2);
    expect(x.unit().status).toBe("running");
  });

  it("retains the last good heartbeat across an unreachable probe without launching a duplicate", async () => {
    const x = fixture();
    await x.boot();
    x.probe.mockResolvedValueOnce(idle).mockRejectedValueOnce(new Error("offline"));
    await x.tick(10);
    expect(x.unit()).toMatchObject({ status: "idle", updated_at: iso(10) });
    expect(await x.tick(20)).toMatchObject({ unreachable: 1, scheduled: 0 });
    expect(x.unit()).toMatchObject({ status: "idle", updated_at: iso(10) });
    await x.tick(30);
    expect(x.unit()).toMatchObject({ status: "running", updated_at: iso(30) });
    expect(x.start).toHaveBeenCalledTimes(1);
  });

  it("does not let a late probe overwrite a concurrent drain request", async () => {
    const x = fixture();
    await x.boot();
    const pending = Promise.withResolvers<AdapterProbe>();
    x.probe.mockReturnValueOnce(pending.promise);
    const tick = x.tick(1);
    x.service.drainUnit("u", 10, iso(2));
    pending.resolve(exited);
    expect(await tick).toMatchObject({ pending: 1 });
    expect(x.unit()).toMatchObject({ status: "draining", desired_state: "stopped", restart_count: 0 });
    expect(x.events("restart_scheduled")).toHaveLength(0);
  });

  it("closes admission during pause/drain and stops only after idle", async () => {
    const x = fixture();
    await x.boot();
    expect(x.service.pauseUnit("u", iso()).ok).toBe(true);
    expect((await x.service.sendUnit("u", "first", iso())).ok).toBe(false);
    expect(x.service.resumeUnit("u", iso()).ok).toBe(true);
    expect((await x.service.sendUnit("u", "second", iso())).ok).toBe(true);
    expect(x.service.drainUnit("u", 100, iso(1))).toMatchObject({ status: "draining" });
    expect(x.unit()).toMatchObject({ desired_state: "stopped", drain_deadline: ms(101) });
    expect((await x.service.sendUnit("u", "third", iso(2))).ok).toBe(false);
    expect(x.send).toHaveBeenCalledTimes(1);
    await x.tick(5);
    expect(x.stop).not.toHaveBeenCalled();
    x.probe.mockResolvedValueOnce(idle);
    expect(await x.tick(10)).toMatchObject({ stopped: 1 });
    expect(x.stop.mock.calls[0][1].graceMs).toBeGreaterThan(0);
    expect(x.unit()).toMatchObject({ status: "stopped", drain_deadline: null });
    expect(JSON.parse(String(x.events("stopped")[0].detail_json))).toMatchObject({ drainTimedOut: false });
  });

  it("does not restart an already-exited unit during drain", async () => {
    const x = fixture();
    await x.boot();
    x.service.drainUnit("u", 100, iso());
    x.probe.mockResolvedValueOnce(exited);
    await x.tick(1);
    expect(x.stop).toHaveBeenCalledOnce();
    expect(x.unit()).toMatchObject({ status: "stopped", restart_count: 0 });
    expect(x.db.prepare("SELECT exit_code FROM sf_sup_handles").get()?.exit_code).toBe(17);
  });

  it("never extends a drain deadline, forces zero grace on timeout, and records the timeout", async () => {
    const x = fixture();
    await x.boot();
    x.service.drainUnit("u", 100, iso());
    x.service.drainUnit("u", 500, iso(2));
    await x.tick(99);
    expect(x.stop).not.toHaveBeenCalled();
    await x.tick(100);
    await x.tick(101);
    expect(x.stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ unitId: "u" }), { graceMs: 0 });
    expect(JSON.parse(String(x.events("stopped")[0].detail_json))).toMatchObject({ drainTimedOut: true, forced: true });
    expect(x.unit().status).toBe("stopped");
  });

  it("keeps an unconfirmed stop draining for retry, without closing the handle early", async () => {
    const x = fixture();
    await x.boot();
    x.stop.mockResolvedValueOnce({ stopped: false, forced: false });
    expect(await x.service.stopUnit("u", iso(), 0)).toEqual({ ok: false, code: "STOP_FAILED" });
    expect(x.unit().status).toBe("draining");
    expect(x.db.prepare("SELECT stopped_at FROM sf_sup_handles").get()?.stopped_at).toBeNull();
    await x.tick(1);
    expect(x.unit().status).toBe("stopped");
    expect(x.events("stop_pending")).toHaveLength(1);
  });

  it("enforces the shared budget when an adapter probe never answers", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const x = fixture();
    await x.boot();
    const late = Promise.withResolvers<AdapterProbe>();
    x.probe.mockReturnValueOnce(late.promise);
    const shutdown = x.service.stopAll(20);
    await vi.advanceTimersByTimeAsync(19);
    expect(x.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await shutdown).toEqual({ ok: true });
    expect(x.stop.mock.calls[0][1]).toEqual({ graceMs: 0 });
    late.resolve(exited);
    expect(await x.tick(21)).toMatchObject({ skipped: false, processed: 0 });
    expect(x.events("stopped")).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never writes a late stop acknowledgement after shutdown returns pending", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const x = fixture();
    await x.boot();
    x.probe.mockResolvedValueOnce(idle);
    const late = Promise.withResolvers<{ stopped: boolean; forced: boolean }>();
    x.stop.mockReturnValueOnce(late.promise);
    const shutdown = x.service.stopAll(25);
    await vi.advanceTimersByTimeAsync(25);
    expect(await shutdown).toEqual({ ok: false, code: "SHUTDOWN_PENDING" });
    late.resolve({ stopped: true, forced: false });
    await vi.advanceTimersByTimeAsync(1);
    expect(x.events("stopped")).toHaveLength(0);
    expect(x.unit().status).toBe("draining");
    expect(await x.tick(26)).toMatchObject({ skipped: false, stopped: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fences the follow-up stop when a takeover occurs while awaiting idle", async () => {
    const x = fixture();
    await x.boot();
    x.service.drainUnit("u", 50, iso());
    const pending = Promise.withResolvers<AdapterProbe>();
    x.probe.mockReturnValueOnce(pending.promise);
    const running = x.service.tick(ms(10));
    const replacement = fixture(x.db, "B");
    expect(replacement.service.acquireLeadership(iso(120_000), 1000)).toMatchObject({ epoch: 2 });
    pending.resolve(idle);
    expect(await running).toEqual(stale);
    expect(x.stop).not.toHaveBeenCalled();
    expect(x.unit().status).toBe("draining");
    expect(await replacement.tick(120_001)).toMatchObject({ stopped: 1 });
  });

  it("drains active units under one stopAll budget and cancels scheduled retries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(base);
    const x = fixture();
    await x.boot();
    x.probe.mockResolvedValueOnce(exited);
    await x.tick(0);
    x.service.registerUnit({ ...local, unitId: "v" }, iso());
    await x.service.startUnit("v", iso());
    const closing = x.service.stopAll(50);
    await vi.advanceTimersByTimeAsync(49);
    expect(x.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await closing).toEqual({ ok: true });
    expect(x.unit().status).toBe("stopped");
    expect(x.unit("v").status).toBe("stopped");
    expect(x.stop).toHaveBeenCalledOnce();
    expect(x.start).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
