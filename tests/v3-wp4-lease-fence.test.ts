/**
 * P0-09 / WP4 lease fence & recovery tests (`tests/v3-wp4-lease-fence.test.ts`).
 *
 * Covers the worker three-state lease machine (async probes, unknown fail-closed, live owner
 * protection, heartbeat TTL double condition, station-global monotonic epoch), the additive
 * `migration-handoff/wp4/lease-fencing-epoch.sql.draft` upgrade over the shipped control
 * migrations in an os.tmpdir() sandbox, the host global `fencingEpoch` final validation,
 * evidence-first `recoverOnStartup` with `indeterminate_review` write-slot release and the 72h
 * quarantine sweep, plus the bounded-concurrency runtime runner.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as worker from "../src/host/station/avatar-worker-v2.mjs";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations, loadMigrations } from "../src/storage/migrator.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { AvatarService } from "../src/app/avatar-service.ts";
import { AvatarRuntimeRunner } from "../src/app/avatar-runtime-runner.ts";

const OWNER = { actorId: "owner", humanApprovalVerified: true } as const;
const V2_CAPS = {
  workerVersion: "2.1.0",
  protocolVersion: 2,
  capabilities: ["avatarJobs", "persistentSession", "sessionResume", "aclProbe", "preflightGate", "mcpBridge", "deferredOnly", "bridgeProfileR2", "answerSignatureVerify"],
  aclSafe: true,
  allowedSids: ["S-1-5-18", "S-1-5-32-544", "S-1-5-21-1-2-3-1001"],
  mcpClientAvailable: true,
  bridgeTool: true,
  bridgeHook: "deferred-only",
  deferredOnly: true,
  inlineBrokerEnabled: false,
};
const DRAFT_SQL_PATH = fileURLToPath(new URL("../migration-handoff/wp4/lease-fencing-epoch.sql.draft", import.meta.url));
const WORKER_PATH = fileURLToPath(new URL("../src/host/station/avatar-worker-v2.mjs", import.meta.url));

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-v3-wp4-lease-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }));
  return dir;
}
function sha256Tag(text: string): string {
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function columnsOf(db: ReturnType<typeof openSqlite>, table: string): string[] {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name));
}

// ── 1. Migration draft over shipped control migrations (raw sandbox, never production) ─────────
describe("migration-handoff/wp4/lease-fencing-epoch.sql.draft", () => {
  it("applies after all shipped control migrations, backfills epochs from legacy rows and seeds a global sequence", () => {
    const dir = tempDir("draft");
    const db = openSqlite(join(dir, "control.sqlite"), { profile: "control" });
    cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
    if (existsSync(DRAFT_SQL_PATH)) {
      const applied = ensureMigrations(db, "control");
      expect(applied.applied).toBeGreaterThan(20);
    } else {
      // Post-promotion: formal 0048_v63_lease_fencing_epoch.sql is the shipped migration.
      // Rebuild the pre-0048 baseline (through 0047) then let ensureMigrations backfill epochs.
      for (const m of loadMigrations("control").filter((m) => m.version <= 47)) {
        db.exec(m.sql);
        db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
          .run(m.version, m.name, m.checksum, new Date().toISOString());
        db.exec(`PRAGMA user_version = ${m.version}`);
      }
    }
    // Legacy rows predate the draft: foreign_keys off only for the minimal fixture rows.
    db.exec("PRAGMA foreign_keys = OFF;");
    const now = new Date().toISOString();
    const hash = "sha256:" + "a".repeat(64);
    const insertEndpoint = db.prepare(
      `INSERT INTO sf_avatar_endpoints (endpoint_id, membership_id, project_id, bot_id, local_session_uid, node_id,
         remote_dsh_home, remote_profile, workspace_dir, avatar_state, enabled, protocol_version, capabilities_json,
         last_error, fencing_token, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 1, 2, '{}', '', ?, ?, ?)`,
    );
    insertEndpoint.run("ep-legacy-a", "mem-a", "proj-a", "bot-a", "sess-a", "node-a", "/home/a", "p", "/ws/a", 3, now, now);
    insertEndpoint.run("ep-legacy-b", "mem-b", "proj-b", "bot-b", "sess-b", "node-b", "/home/b", "p", "/ws/b", 7, now, now);
    const insertJob = db.prepare(
      `INSERT INTO sf_avatar_jobs (job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid,
         task_ordinal, objective, context_bundle_json, context_bundle_sha256, idempotency_key, idempotency_hash,
         status, fencing_token, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, 'legacy job', '{}', ?, ?, ?, 'queued', ?, ?, ?)`,
    );
    insertJob.run("job-legacy-a", "ep-legacy-a", "mem-a", "proj-a", "bot-a", "sess-a", hash, "idem-a", hash, 2, now, now);
    insertJob.run("job-legacy-b", "ep-legacy-b", "mem-b", "proj-b", "bot-b", "sess-b", hash, "idem-b", hash, 5, now, now);
    db.exec("PRAGMA foreign_keys = ON;");
    if (!existsSync(DRAFT_SQL_PATH)) {
      const applied = ensureMigrations(db, "control");
      expect(applied.applied).toBeGreaterThan(0);
    }

    const draftSql = existsSync(DRAFT_SQL_PATH)
      ? readFileSync(DRAFT_SQL_PATH, "utf8")
      : loadMigrations("control").find((m) => m.name.startsWith("0048_"))!.sql;
    expect(draftSql).toContain("sf_avatar_fence_sequence");
    if (existsSync(DRAFT_SQL_PATH)) db.exec(draftSql);

    expect(columnsOf(db, "sf_avatar_endpoints")).toContain("fencing_epoch");
    expect(columnsOf(db, "sf_avatar_jobs")).toEqual(expect.arrayContaining(["fencing_epoch", "review_state", "review_entered_at"]));
    const epA = db.prepare("SELECT fencing_epoch, fencing_token FROM sf_avatar_endpoints WHERE endpoint_id = 'ep-legacy-a'").get();
    const epB = db.prepare("SELECT fencing_epoch, fencing_token FROM sf_avatar_endpoints WHERE endpoint_id = 'ep-legacy-b'").get();
    expect(Number(epA?.fencing_epoch)).toBe(3);
    expect(Number(epB?.fencing_epoch)).toBe(7);
    const seq = db.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get();
    expect(Number(seq?.value)).toBe(7);
    // The sequence is seeded at MAX(existing) so the first host allocation is strictly greater.
    db.prepare("UPDATE sf_avatar_fence_sequence SET value = value + 1 WHERE name = 'global'").run();
    expect(Number(db.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get()?.value)).toBe(8);
    // Job epochs are backfilled from the owning endpoint's epoch.
    expect(Number(db.prepare("SELECT fencing_epoch FROM sf_avatar_jobs WHERE job_id = 'job-legacy-a'").get()?.fencing_epoch)).toBe(3);
    expect(Number(db.prepare("SELECT fencing_epoch FROM sf_avatar_jobs WHERE job_id = 'job-legacy-b'").get()?.fencing_epoch)).toBe(7);
    // review_state check constraint rejects unknown values and accepts the two review states.
    expect(() => db.prepare("UPDATE sf_avatar_jobs SET review_state = 'bogus' WHERE job_id = 'job-legacy-a'").run()).toThrow();
    db.prepare("UPDATE sf_avatar_jobs SET review_state = 'indeterminate_review', review_entered_at = ? WHERE job_id = 'job-legacy-a'").run(now);
    db.prepare("UPDATE sf_avatar_jobs SET review_state = 'abandoned_quarantined' WHERE job_id = 'job-legacy-b'").run();
    expect(db.prepare("SELECT review_state FROM sf_avatar_jobs WHERE job_id = 'job-legacy-a'").get()?.review_state).toBe("indeterminate_review");
    // The draft is purely additive: it introduces no new foreign-key references.
    expect(draftSql).not.toMatch(/\bREFERENCES\b/i);
  });

  it("lazy schema upgrade in AvatarService is idempotent across service instances and preserves the sequence", () => {
    const dir = tempDir("lazy");
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { recursive: true });
    const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
    cleanups.push(() => storage.close());
    const engine = new SuperfishEngine(storage);
    const projectRoot = join(dir, "project");
    mkdirSync(projectRoot, { recursive: true });
    const project = engine.createProject({ key: "lazy-up", name: "lazy upgrade", type: "code", rootPath: projectRoot }, "owner");
    if (!project.ok) throw new Error(project.message);
    const bot = engine.createBot({ name: "lazy bot", scopeKind: "org" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const hostSessionId = "host-lazy-up";
    const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: "lazy up" });
    if (!session.ok) throw new Error(session.message);
    const membership = engine.assignProjectRole({
      projectKey: project.data.key, botId: bot.data.botId, role: "worker",
      sessionTitle: session.data.title ?? "lazy up", sessionUid: session.data.sessionUid, assignedBy: "owner",
    });
    if (!membership.ok) throw new Error(membership.message);
    engine.createRuntimeNode({ name: "lazy node", host: "127.0.0.1", sshUser: "owner" }, "owner");
    const node = engine.createRuntimeNode({ name: "lazy node 2", host: "127.0.0.1", sshUser: "owner" }, "owner");
    if (!node.ok) throw new Error(node.message);
    storage.createPolicy({
      subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project",
      scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "lazy upgrade test",
    });
    const service1 = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dataDir, "avatar") } });
    // Post-promotion: the formal 0048 migration has already added the fence columns.
    expect(columnsOf(storage.controlDb, "sf_avatar_endpoints")).toContain("fencing_epoch");
    const bound = service1.bindEndpoint(OWNER, {
      membershipId: membership.data.membershipId, nodeId: node.data.nodeId,
      protocolVersion: 2, enabled: true, capabilities: V2_CAPS,
    });
    if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
    const firstEpoch = Number((bound.data.endpoint as unknown as { fencingEpoch?: number }).fencingEpoch);
    expect(firstEpoch).toBeGreaterThanOrEqual(1);
    expect(columnsOf(storage.controlDb, "sf_avatar_endpoints")).toContain("fencing_epoch");
    expect(columnsOf(storage.controlDb, "sf_avatar_jobs")).toEqual(expect.arrayContaining(["fencing_epoch", "review_state", "review_entered_at"]));
    expect(columnsOf(storage.controlDb, "sf_avatar_endpoints").filter((c) => c === "fencing_epoch")).toHaveLength(1);
    expect(Number(storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_fence_sequence WHERE name = 'global'").get()?.n)).toBe(1);
    const sequence1 = Number(storage.controlDb.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get()?.value);
    expect(sequence1).toBe(firstEpoch);
    // Second service instance on the same already-upgraded DB: ensure is a no-op, no duplicate objects.
    const service2 = new AvatarService({ storage, config: { enabled: true, avatarRoot: join(dataDir, "avatar") } });
    const reviews = service2.listIndeterminateReviewJobs();
    expect(reviews.ok).toBe(true);
    expect(storage.controlDb.prepare("PRAGMA table_info(sf_avatar_jobs)").all().filter((r) => r.name === "review_state")).toHaveLength(1);
    expect(columnsOf(storage.controlDb, "sf_avatar_fence_sequence")).toEqual(expect.arrayContaining(["name", "value", "updated_at"]));
    expect(Number(storage.controlDb.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get()?.value)).toBe(firstEpoch);
  });
});

// ── 2. Worker pure lease state machine ────────────────────────────────────────────────────────
function workerSandbox(tag: string): { dir: string; L: ReturnType<typeof worker.avatarLayout> } {
  const dir = tempDir(`worker-${tag}`);
  const L = worker.avatarLayout(dir, "ep_test");
  mkdirSync(L.endpoint, { recursive: true });
  return { dir, L };
}
function activeLease(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    schemaVersion: 3, protocolVersion: 2, token: 5, fencingToken: 5, epoch: 5,
    ownerWorkerId: "old-worker", pid: 4242, processStartTime: new Date(now - 60_000).toISOString(),
    processStartTimeMs: now - 60_000, leaseId: "lease-old", state: "active", jobId: "job-x",
    heartbeatAt: new Date(now - 120_000).toISOString(), ttlMs: 30_000, acquiredAt: new Date(now - 60_000).toISOString(),
    childPid: 4343, childStartTimeMs: now - 50_000, childCommandLine: "node.exe dsh.js --profile p --json",
    ...overrides,
  };
}

describe("worker v2 three-state lease fence", () => {
  it("importing the worker never starts main(); direct CLI version run still works", () => {
    const out = execFileSync(process.execPath, [WORKER_PATH, "version"], { encoding: "utf8", timeout: 20_000 });
    const parsed = JSON.parse(out.trim());
    expect(parsed.name).toBe("superfish-avatar-worker-v2");
    expect(parsed.protocolVersion).toBe(2);
  });

  it("probe interpreters: timeout / non-zero / parse errors are unknown; explicit not-found is dead", async () => {
    expect(await worker.inspectProcessAsync(0)).toEqual({ state: "unknown", reason: "bad_pid" });
    expect(await worker.inspectProcessAsync("abc")).toEqual({ state: "unknown", reason: "bad_pid" });
    expect(worker.interpretWinProbeResult(9, { timedOut: true, status: null, stdout: "", error: null })).toEqual({ state: "unknown", reason: "timeout" });
    expect(worker.interpretWinProbeResult(9, { timedOut: false, status: 1, stdout: "", error: null })).toEqual({ state: "unknown", reason: "query_error" });
    expect(worker.interpretWinProbeResult(9, { timedOut: false, status: 0, stdout: "{broken", error: null })).toEqual({ state: "unknown", reason: "parse_error" });
    expect(worker.interpretWinProbeResult(9, { timedOut: false, status: 3, stdout: "", error: null })).toEqual({ state: "dead" });
    expect(worker.interpretWmiProbeResult(9, { timedOut: true, status: null, output: "", error: null })).toEqual({ state: "unknown", reason: "timeout" });
    expect(worker.interpretWmiProbeResult(9, { timedOut: false, status: 9, output: "", error: null })).toEqual({ state: "unknown", reason: "query_error" });
    expect(worker.interpretWmiProbeResult(9, { timedOut: false, status: 0, output: "", error: null })).toEqual({ state: "unknown", reason: "parse_error" });
    expect(worker.interpretWmiProbeResult(9, { timedOut: false, status: 3, output: "", error: null })).toEqual({ state: "dead" });
    expect(worker.parseCimDateTimeMs("20261224224343.743623+480")).toBe(Date.UTC(2026, 11, 24, 14, 43, 43) + 744);
    expect(worker.parseCimDateTimeMs("not-a-date")).toBeNull();
  });

  it("inspectProcessAsync: a too-short timeout kills the probe and resolves unknown/timeout (async, non-blocking)", async () => {
    const ticked: number[] = [];
    const interval = setInterval(() => ticked.push(Date.now()), 15);
    const started = Date.now();
    const res = await worker.inspectProcessAsync(process.pid, { timeoutMs: 100 });
    clearInterval(interval);
    expect(res).toEqual({ state: "unknown", reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(4000);
    expect(ticked.length).toBeGreaterThan(0);
  });

  it("unknown identity fails closed for acquireEndpointLease and acquireRecoveryLease without touching lease bytes", async () => {
    const { L } = workerSandbox("unknown");
    writeFileSync(L.lease, JSON.stringify(activeLease(), null, 2) + "\n", "utf8");
    const before = readFileSync(L.lease, "utf8");
    for (const reason of ["timeout", "query_error", "parse_error"] as const) {
      const inspector = async () => ({ state: "unknown", reason });
      await expect(worker.acquireEndpointLease(L, { workerId: "w-new", jobId: "job-y", processInspector: inspector }))
        .rejects.toMatchObject({ code: "WORKER_LEASE_IDENTITY_UNKNOWN" });
      expect(readFileSync(L.lease, "utf8")).toBe(before);
      await expect(worker.acquireRecoveryLease(L, { workerId: "w-rec", jobId: "job-x", token: 5, processInspector: inspector }))
        .rejects.toMatchObject({ code: "WORKER_LEASE_IDENTITY_UNKNOWN" });
      expect(readFileSync(L.lease, "utf8")).toBe(before);
    }
  });

  it("live owner is never preempted even after TTL expiry; dead holders still require elapsed heartbeat TTL (min 5s)", async () => {
    const { L } = workerSandbox("live");
    const lease = activeLease({ heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(), ttlMs: 5_000 });
    writeFileSync(L.lease, JSON.stringify(lease, null, 2) + "\n", "utf8");
    const before = readFileSync(L.lease, "utf8");
    const liveInspector = async (pid: number) => (Number(pid) === lease.pid
      ? { state: "alive", pid: lease.pid, startTimeMs: lease.processStartTimeMs, commandLine: "node.exe avatar-worker-v2.mjs serve" }
      : { state: "dead" });
    await expect(worker.acquireEndpointLease(L, { workerId: "w-new", jobId: "job-y", processInspector: liveInspector }))
      .rejects.toMatchObject({ code: "REMOTE_SESSION_BUSY" });
    expect(readFileSync(L.lease, "utf8")).toBe(before);
    await expect(worker.acquireRecoveryLease(L, { workerId: "w-rec", jobId: "job-x", token: 5, processInspector: liveInspector }))
      .rejects.toMatchObject({ code: "REMOTE_SESSION_BUSY" });
    expect(readFileSync(L.lease, "utf8")).toBe(before);

    // Both dead but heartbeat fresh (ttlMs: 1 is clamped up to the 5000ms floor) -> still refuse.
    const fresh = activeLease({ heartbeatAt: new Date(Date.now() - 30).toISOString(), ttlMs: 1 });
    writeFileSync(L.lease, JSON.stringify(fresh, null, 2) + "\n", "utf8");
    const deadInspector = async () => ({ state: "dead" });
    await expect(worker.acquireEndpointLease(L, { workerId: "w-new", jobId: "job-y", processInspector: deadInspector }))
      .rejects.toMatchObject({ code: "REMOTE_SESSION_BUSY" });
    await expect(worker.acquireRecoveryLease(L, { workerId: "w-rec", jobId: "job-x", token: 5, processInspector: deadInspector }))
      .rejects.toMatchObject({ code: "REMOTE_SESSION_BUSY" });
    expect(JSON.parse(readFileSync(L.lease, "utf8")).token).toBe(5);
  });

  it("both dead + TTL elapsed -> token+1 and a strictly increasing station-global epoch across endpoints", async () => {
    const dir = tempDir("worker-takeover");
    const L1 = worker.avatarLayout(dir, "ep_a");
    const L2 = worker.avatarLayout(dir, "ep_b");
    mkdirSync(L1.endpoint, { recursive: true });
    mkdirSync(L2.endpoint, { recursive: true });
    const old = activeLease({ heartbeatAt: new Date(Date.now() - 120_000).toISOString() });
    writeFileSync(L1.lease, JSON.stringify(old, null, 2) + "\n", "utf8");
    writeFileSync(L2.lease, JSON.stringify(activeLease({ token: 1, fencingToken: 1, epoch: 1, pid: 5151, childPid: null, heartbeatAt: new Date(Date.now() - 120_000).toISOString() }), null, 2) + "\n", "utf8");
    const deadInspector = async () => ({ state: "dead" });
    const a = await worker.acquireEndpointLease(L1, { workerId: "w-a", jobId: "job-a", processInspector: deadInspector, ttlMs: 30_000 });
    expect(a.token).toBe(6);
    expect(a.schemaVersion).toBe(3);
    expect(Number.isInteger(a.epoch)).toBe(true);
    expect(a.epoch).toBeGreaterThan(old.epoch);
    expect(JSON.parse(readFileSync(L1.lease, "utf8"))).toMatchObject({ schemaVersion: 3, token: 6, epoch: a.epoch });
    // heartbeatLease updates heartbeatAt and preserves token/epoch.
    const hbBefore = JSON.parse(readFileSync(L1.lease, "utf8")).heartbeatAt;
    await delay(12);
    const renewed = worker.heartbeatLease(L1, a);
    expect(renewed.heartbeatAt >= hbBefore).toBe(true);
    expect(renewed.token).toBe(6);
    expect(renewed.epoch).toBe(a.epoch);
    // assertFence rejects a stale epoch.
    expect(() => worker.assertFence(L1, { token: 6, jobId: "job-a", epoch: a.epoch - 1 })).toThrow(/STALE_FENCING/);
    // Same-process same-worker same-job renewal keeps the generation.
    const again = await worker.acquireEndpointLease(L1, { workerId: "w-a", jobId: "job-a", processInspector: deadInspector });
    expect(again.token).toBe(6);
    expect(again.epoch).toBe(a.epoch);
    worker.releaseEndpointLease(L1, again);
    // Endpoint B's takeover epoch is strictly greater than endpoint A's (global, not per-endpoint).
    const b = await worker.acquireEndpointLease(L2, { workerId: "w-b", jobId: "job-b", processInspector: deadInspector, ttlMs: 30_000 });
    expect(b.token).toBe(2);
    expect(b.epoch).toBeGreaterThan(a.epoch);
    expect(JSON.parse(readFileSync(join(L1.avatars, "epoch.json"), "utf8")).epoch).toBe(b.epoch);
    worker.releaseEndpointLease(L2, b);
  });

  it("legacy sync inspector returning null remains accepted as dead (backward compatible sync path)", () => {
    const { L } = workerSandbox("legacy-sync");
    const lease = worker.acquireEndpointLease(L, { workerId: "w-sync", jobId: "job-s", ttlMs: 1000, processInspector: () => null });
    expect(lease.token).toBe(1);
    expect(lease.schemaVersion).toBe(3);
    expect(Number(lease.ttlMs)).toBeGreaterThanOrEqual(5000);
    worker.releaseEndpointLease(L, lease);
    const lease2 = worker.acquireEndpointLease(L, { workerId: "w-sync-2", jobId: "job-s2", ttlMs: 1000, processInspector: () => null });
    expect(lease2.token).toBe(2);
    expect(lease2.epoch).toBeGreaterThan(lease.epoch);
  });

  it("real async inspector reports this process alive when cscript is available", async () => {
    const sys = process.env.SystemRoot || "C:\\Windows";
    const hasCscript = existsSync(join(sys, "System32", "cscript.exe"));
    if (!hasCscript) return;
    const res = await worker.inspectProcessAsync(process.pid, { timeoutMs: 5000 });
    expect(res.state).toBe("alive");
    if (res.state === "alive") {
      expect(res.pid).toBe(process.pid);
      expect(Number.isFinite(res.startTimeMs)).toBe(true);
      expect(String(res.commandLine).length).toBeGreaterThan(0);
    }
  }, 30_000);
});

// ── 3. Host DB fencing + recovery + runner ────────────────────────────────────────────────────
interface Rig {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly service: AvatarService;
  readonly membershipId: string;
  readonly nodeId: string;
  readonly hostSessionId: string;
  readonly endpointId: string;
  readonly caller: () => { hostSessionId: string; callId: string };
  readonly rawEndpoint: () => Record<string, unknown>;
  readonly rawJob: (jobId: string) => Record<string, unknown>;
}
let rigCounter = 0;
function makeServiceRig(tag: string, overrides: Record<string, unknown> = {}): Rig {
  rigCounter += 1;
  const dir = tempDir(`host-${tag}`);
  const dataDir = join(dir, "data");
  const projectRoot = join(dir, "project");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  const storage = SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const project = engine.createProject({ key: `wp4-${tag}-${rigCounter}`, name: `WP4 ${tag}`, type: "code", rootPath: projectRoot }, "owner");
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: `WP4 BOT ${tag} ${rigCounter}`, scopeKind: "org" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const hostSessionId = `host-wp4-${tag}-${rigCounter}`;
  const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: `WP4 ${tag}` });
  if (!session.ok) throw new Error(session.message);
  const membership = engine.assignProjectRole({
    projectKey: project.data.key, botId: bot.data.botId, role: "worker",
    sessionTitle: session.data.title ?? `WP4 ${tag}`, sessionUid: session.data.sessionUid, assignedBy: "owner",
  });
  if (!membership.ok) throw new Error(membership.message);
  storage.createPolicy({
    subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project",
    scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "wp4 lease test",
  });
  const node = engine.createRuntimeNode({ name: `WP4 node ${tag} ${rigCounter}`, host: "127.0.0.1", sshUser: "owner" }, "owner");
  if (!node.ok) throw new Error(node.message);
  const service = new AvatarService({
    storage,
    config: { enabled: true, avatarRoot: join(dataDir, "avatar"), recoveryEvidenceTimeoutMs: 300, indeterminateReviewQuarantineMs: 72 * 60 * 60 * 1000, ...overrides },
  });
  const bound = service.bindEndpoint(OWNER, {
    membershipId: membership.data.membershipId, nodeId: node.data.nodeId,
    protocolVersion: 2, enabled: true, capabilities: V2_CAPS,
  });
  if (!bound.ok) throw new Error(`${bound.code}: ${bound.message}`);
  const endpointId = bound.data.endpoint.endpointId;
  let callSeq = 0;
  return {
    dir, storage, service,
    membershipId: membership.data.membershipId,
    nodeId: node.data.nodeId,
    hostSessionId,
    endpointId,
    caller: () => ({ hostSessionId, callId: `wp4-call-${tag}-${rigCounter}-${++callSeq}` }),
    rawEndpoint: () => storage.controlDb.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(endpointId) as Record<string, unknown>,
    rawJob: (jobId: string) => storage.controlDb.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(jobId) as Record<string, unknown>,
  };
}
async function dispatchAndSend(rig: Rig, objective: string): Promise<string> {
  const dispatched = await rig.service.dispatch(rig.caller(), { objective });
  if (!dispatched.ok) throw new Error(`${dispatched.code}: ${dispatched.message}`);
  const sent = rig.service.markJobSent(dispatched.data.jobId);
  if (!sent.ok) throw new Error(sent.message);
  return dispatched.data.jobId;
}

describe("host fencing epoch, evidence-first recovery and quarantine", () => {
  it("bind/claim/switch allocate global strictly increasing epochs; stale epoch claim/final and retired late final are rejected", async () => {
    const rig = makeServiceRig("epochs");
    const epoch0 = Number(rig.rawEndpoint().fencing_epoch);
    expect(epoch0).toBeGreaterThanOrEqual(1);
    const job1 = await dispatchAndSend(rig, "epoch job 1");
    // stale epoch claim (0 < epoch0) rejected
    const staleClaim = rig.service.claimJob(job1, { fencingToken: 1, leaseOwner: "w-stale", fencingEpoch: epoch0 - 1 });
    expect(staleClaim.ok).toBe(false);
    if (!staleClaim.ok) expect(staleClaim.code).toBe("STALE_FENCING_TOKEN");
    expect(rig.rawJob(job1).status).toBe("dispatched");
    const claim1 = rig.service.claimJob(job1, { fencingToken: 1, leaseOwner: "w1" });
    expect(claim1.ok).toBe(true);
    if (!claim1.ok) throw new Error(claim1.message);
    const epoch1 = Number((claim1.data.endpoint as unknown as { fencingEpoch?: number }).fencingEpoch);
    expect(epoch1).toBeGreaterThan(epoch0);
    expect(Number(rig.rawEndpoint().fencing_epoch)).toBe(epoch1);
    expect(Number(rig.rawJob(job1).fencing_epoch)).toBe(epoch1);
    // stale epoch final rejected without state change
    const staleFinal = rig.service.recordWorkerFinal(job1, { fencingToken: 1, fencingEpoch: epoch1 - 1, status: "completed", resultPreview: "STALE" });
    expect(staleFinal.ok).toBe(false);
    if (!staleFinal.ok) expect(staleFinal.code).toBe("STALE_FENCING_TOKEN");
    expect(rig.rawJob(job1).status).toBe("running");
    expect(String(rig.rawJob(job1).result_preview ?? "")).not.toContain("STALE");
    // stale token final rejected
    const staleToken = rig.service.recordWorkerFinal(job1, { fencingToken: 0, fencingEpoch: epoch1, status: "completed" });
    expect(staleToken.ok).toBe(false);
    // valid final accepted
    const done1 = rig.service.recordWorkerFinal(job1, { fencingToken: 1, fencingEpoch: epoch1, status: "completed", resultPreview: "OK-1" });
    expect(done1.ok).toBe(true);
    expect(rig.rawJob(job1).status).toBe("completed");
    // switch -> new endpoint carries a strictly greater global epoch; old is retired.
    const switched = rig.service.switchEndpoint(OWNER, {
      membershipId: rig.membershipId, nodeId: rig.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS,
    });
    expect(switched.ok).toBe(true);
    if (!switched.ok) throw new Error(switched.message);
    const newEpoch = Number((switched.data.endpoint as unknown as { fencingEpoch?: number }).fencingEpoch);
    expect(newEpoch).toBeGreaterThan(epoch1);
    expect(rig.rawEndpoint().avatar_state).toBe("retired");
    // late final for the old (now retired) endpoint is rejected and archived.
    const lateOld = rig.service.recordWorkerFinal(job1, { fencingToken: 1, fencingEpoch: epoch1, status: "failed", resultPreview: "LATE" });
    expect(lateOld.ok).toBe(false);
    expect(rig.rawJob(job1).status).toBe("completed");
    // new endpoint: first claim gets epoch greater than the switched epoch.
    const dispatched2 = await rig.service.dispatch(rig.caller(), { objective: "epoch job 2" });
    if (!dispatched2.ok) throw new Error(dispatched2.message);
    expect(rig.service.markJobSent(dispatched2.data.jobId).ok).toBe(true);
    const claim2 = rig.service.claimJob(dispatched2.data.jobId, { fencingToken: 1, leaseOwner: "w2" });
    expect(claim2.ok).toBe(true);
    if (claim2.ok) {
      const epoch2 = Number((claim2.data.endpoint as unknown as { fencingEpoch?: number }).fencingEpoch);
      expect(epoch2).toBeGreaterThan(newEpoch);
      const done2 = rig.service.recordWorkerFinal(dispatched2.data.jobId, { fencingToken: 1, fencingEpoch: epoch2, status: "completed", resultPreview: "OK-2" });
      expect(done2.ok).toBe(true);
    }
  });

  it("recoverOnStartup: terminal outbox evidence recovers completed; sha mismatch and unknown evidence park in indeterminate_review releasing slots", async () => {
    const rigOk = makeServiceRig("recover-ok");
    const jobOk = await dispatchAndSend(rigOk, "recover ok");
    const claimOk = rigOk.service.claimJob(jobOk, { fencingToken: 1, leaseOwner: "w-ok" });
    expect(claimOk.ok).toBe(true);
    const runtimeJob = rigOk.service.getJobForRuntime(jobOk);
    if (!runtimeJob) throw new Error("missing runtime job");
    const outbox = {
      protocolVersion: 2, protocol: "avatar-worker-v2", jobId: jobOk, endpointId: rigOk.endpointId,
      fencingToken: 1, status: "completed", finalText: "RECOVERED-42", errorCode: "", errorDetail: "",
      exitCode: 0, durationMs: 10, finalizedAt: new Date().toISOString(),
      artifacts: [], skippedArtifacts: [], remoteSessionId: null, idempotencyKey: runtimeJob.idempotencyKey,
    };
    const raw = JSON.stringify(outbox, null, 2) + "\n";
    const rec = await rigOk.service.recoverOnStartup({
      evidenceReader: { readJobEvidence: () => ({ state: "terminal_result", outbox, outboxRaw: raw, outboxSha256: sha256Tag(raw) }) },
    });
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.data.completed).toBe(1);
      expect(rec.data.indeterminateReview).toBe(0);
    }
    const recovered = rigOk.service.getJobForRuntime(jobOk);
    expect(recovered?.status).toBe("completed");
    expect(recovered?.resultPreview).toBe("RECOVERED-42");
    expect(recovered?.resultJson.recoveredFromRemoteOutbox).toBe(true);

    // sha mismatch -> review, never stored.
    const rigBad = makeServiceRig("recover-badsha");
    const jobBad = await dispatchAndSend(rigBad, "recover bad sha");
    expect(rigBad.service.claimJob(jobBad, { fencingToken: 1, leaseOwner: "w-bad" }).ok).toBe(true);
    const rtBad = rigBad.service.getJobForRuntime(jobBad);
    if (!rtBad) throw new Error("missing bad runtime job");
    const outboxBad = { ...outbox, jobId: jobBad, endpointId: rigBad.endpointId, idempotencyKey: rtBad.idempotencyKey, finalText: "TAMPERED" };
    const rawBad = JSON.stringify(outboxBad, null, 2) + "\n";
    const recBad = await rigBad.service.recoverOnStartup({
      evidenceReader: { readJobEvidence: () => ({ state: "terminal_result", outbox: outboxBad, outboxRaw: rawBad, outboxSha256: "sha256:" + "0".repeat(64) }) },
    });
    expect(recBad.ok).toBe(true);
    if (recBad.ok) {
      expect(recBad.data.completed).toBe(0);
      expect(recBad.data.indeterminateReview).toBe(1);
    }
    expect(rigBad.rawJob(jobBad).status).toBe("indeterminate");
    expect(rigBad.rawJob(jobBad).review_state).toBe("indeterminate_review");
    expect(String(rigBad.rawJob(jobBad).result_preview ?? "")).not.toContain("TAMPERED");

    // unknown evidence -> indeterminate_review; slots released immediately; new dispatch allowed.
    const rigReview = makeServiceRig("review");
    const jobReview = await dispatchAndSend(rigReview, "review job");
    expect(rigReview.service.claimJob(jobReview, { fencingToken: 1, leaseOwner: "w-rev" }).ok).toBe(true);
    const recReview = await rigReview.service.recoverOnStartup({
      evidenceReader: { readJobEvidence: () => ({ state: "unknown", reason: "remote_unreachable" }) },
    });
    expect(recReview.ok).toBe(true);
    if (recReview.ok) {
      expect(recReview.data.indeterminateReview).toBe(1);
      expect(recReview.data.markedIndeterminate).toBe(1);
    }
    const row = rigReview.rawJob(jobReview);
    expect(row.status).toBe("indeterminate");
    expect(row.review_state).toBe("indeterminate_review");
    expect(typeof row.review_entered_at).toBe("string");
    const active = rigReview.service.listActiveJobsForRuntime();
    expect(active.ok && active.data.items).toHaveLength(0);
    expect(rigReview.storage.controlDb.prepare(
      "SELECT count(*) AS n FROM sf_avatar_jobs WHERE membership_id = ? AND status IN ('queued','dispatched','running','finalizing')",
    ).get(rigReview.membershipId)?.n).toBe(0);
    expect(["idle", "queued"]).toContain(String(rigReview.rawEndpoint().avatar_state));
    const next = await rigReview.service.dispatch(rigReview.caller(), { objective: "after review" });
    expect(next.ok).toBe(true);
    const reviewJobs = rigReview.service.listIndeterminateReviewJobs();
    expect(reviewJobs.ok).toBe(true);
    if (reviewJobs.ok) expect(reviewJobs.data.items.map((v) => v.job.jobId)).toContain(jobReview);
  });

  it("72h fake-clock quarantine moves indeterminate_review to abandoned_quarantined and never reruns", async () => {
    const rig = makeServiceRig("quarantine");
    const job = await dispatchAndSend(rig, "quarantine job");
    expect(rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "w-q" }).ok).toBe(true);
    const rec = await rig.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => ({ state: "absent" }) } });
    expect(rec.ok).toBe(true);
    const enteredRaw = String(rig.rawJob(job).review_entered_at ?? "");
    const enteredMs = Date.parse(enteredRaw);
    expect(Number.isFinite(enteredMs)).toBe(true);
    const h72 = 72 * 60 * 60 * 1000;
    const early = rig.service.sweepIndeterminateReview(enteredMs + h72 - 1);
    expect(early.ok && early.data.abandoned).toBe(0);
    expect(rig.rawJob(job).review_state).toBe("indeterminate_review");
    const onTime = rig.service.sweepIndeterminateReview(enteredMs + h72);
    expect(onTime.ok && onTime.data.abandoned).toBe(1);
    const row = rig.rawJob(job);
    expect(row.review_state).toBe("abandoned_quarantined");
    expect(row.status).toBe("indeterminate");
    expect(row.error_code).toBe("ABANDONED_QUARANTINED");
    expect(Number(rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs WHERE job_id = ?").get(job)?.n)).toBe(1);
    const again = await rig.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => ({ state: "absent" }) } });
    expect(again.ok && again.data.scanned).toBe(0);
    // applyBridgeLifecycle(nowMs) also drives the sweep with the injected clock.
    const rig2 = makeServiceRig("quarantine-tick");
    const job2 = await dispatchAndSend(rig2, "quarantine tick job");
    expect(rig2.service.claimJob(job2, { fencingToken: 1, leaseOwner: "w-q2" }).ok).toBe(true);
    await rig2.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => ({ state: "unknown" }) } });
    const entered2 = Date.parse(String(rig2.rawJob(job2).review_entered_at ?? ""));
    expect(rig2.service.applyBridgeLifecycle(entered2 + h72).ok).toBe(true);
    expect(rig2.rawJob(job2).review_state).toBe("abandoned_quarantined");
  });

  it("still_running reattaches; evidence timeout counts as error and parks; finalizing jobs are listed for polling", async () => {
    const rig = makeServiceRig("reattach");
    const job = await dispatchAndSend(rig, "still running");
    expect(rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "w-live" }).ok).toBe(true);
    const rec = await rig.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => ({ state: "still_running" }) } });
    expect(rec.ok).toBe(true);
    if (rec.ok) {
      expect(rec.data.reattached).toBe(1);
      expect(rec.data.indeterminateReview).toBe(0);
    }
    expect(rig.rawJob(job).status).toBe("running");
    const active = rig.service.listActiveJobsForRuntime();
    expect(active.ok && active.data.items.some((item) => item.job.jobId === job)).toBe(true);

    const rigSlow = makeServiceRig("slow", { recoveryEvidenceTimeoutMs: 120 });
    const jobSlow = await dispatchAndSend(rigSlow, "slow evidence");
    expect(rigSlow.service.claimJob(jobSlow, { fencingToken: 1, leaseOwner: "w-slow" }).ok).toBe(true);
    const recSlow = await rigSlow.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => new Promise(() => {}) } });
    expect(recSlow.ok).toBe(true);
    if (recSlow.ok) {
      expect(recSlow.data.evidenceErrors).toBe(1);
      expect(recSlow.data.indeterminateReview).toBe(1);
    }
    expect(rigSlow.rawJob(jobSlow).review_state).toBe("indeterminate_review");

    const rigFin = makeServiceRig("finalizing");
    const jobFin = await dispatchAndSend(rigFin, "finalizing job");
    expect(rigFin.service.claimJob(jobFin, { fencingToken: 1, leaseOwner: "w-fin" }).ok).toBe(true);
    rigFin.storage.controlDb.prepare(
      "UPDATE sf_avatar_jobs SET status = 'finalizing', bridge_manifest_hash = ?, deferred_request_ids_json = '[]', finalizing_deadline_at = ? WHERE job_id = ?",
    ).run("sha256:" + "b".repeat(64), new Date(Date.now() + 60_000).toISOString(), jobFin);
    const activeFin = rigFin.service.listActiveJobsForRuntime();
    expect(activeFin.ok).toBe(true);
    if (activeFin.ok) {
      const item = activeFin.data.items.find((entry) => entry.job.jobId === jobFin);
      expect(item?.job.status).toBe("finalizing");
    }
  });

  it("runner polls with bounded concurrency (default 4), includes finalizing and keeps single-flight ticks", async () => {
    const jobs = Array.from({ length: 10 }, (_, i) => ({
      jobId: `job-${i}`, endpointId: "ep-1", membershipId: "m", projectId: "p", botId: "b",
      localSessionUid: "s", status: i === 2 ? "finalizing" : "running", cancelRequested: false, rowVersion: 1,
    }));
    const endpoint = { endpointId: "ep-1", nodeId: "n" };
    let active = 0;
    let maxActive = 0;
    const polled: string[] = [];
    const fakeService = {
      enabled: true,
      listActiveJobsForRuntime: () => ({ ok: true, data: { items: jobs.map((job) => ({ job, endpoint })) } }),
      pumpDispatchOnce: async () => ({ ok: true, data: { processed: 0, sent: 0, failed: 0 } }),
    };
    const fakeRelay = {
      pollJob: async ({ job }: { job: { jobId: string; status: string } }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        polled.push(job.jobId);
        await delay(40);
        active -= 1;
        return { ok: true, action: "waiting", status: job.status };
      },
    };
    const runner = new AvatarRuntimeRunner({ service: fakeService as never, relay: fakeRelay as never, intervalMs: 100, pollLimit: 20 });
    expect(runner.concurrency).toBe(4);
    const started = Date.now();
    const p1 = runner.tickOnce();
    const p2 = runner.tickOnce();
    expect(p1).toBe(p2);
    const tick = await p1;
    const elapsed = Date.now() - started;
    expect(tick.polled).toBe(10);
    expect(tick.errors).toBe(0);
    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(polled).toContain("job-2");
    expect(elapsed).toBeLessThan(10 * 40);
    const clamped = new AvatarRuntimeRunner({ service: fakeService as never, relay: fakeRelay as never, pollConcurrency: 99 });
    expect(clamped.concurrency).toBe(16);
    const one = new AvatarRuntimeRunner({ service: fakeService as never, relay: fakeRelay as never, pollConcurrency: 1 });
    expect(one.concurrency).toBe(1);
  });
});
