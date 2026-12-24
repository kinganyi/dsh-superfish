#!/usr/bin/env node
/**
 * SEC-T14 verification — P0-09 lease three-state safety, true heartbeat TTL, global monotonic
 * fencing epoch and evidence-first startup recovery.
 *
 * Module entry: `export async function runSecT14(options)` (used by the unified P0 security gate).
 * Standalone CLI: `node scripts/verify-3.0-lease-fence.mjs` runs the full baseline matrix.
 * Mutation self-proof: `node scripts/verify-3.0-lease-fence.mjs --self-test` proves that the
 * sandboxed assertions turn red when specific protections are removed.
 *
 * All state lives in an isolated os.tmpdir() sandbox. No production database, no network, no
 * credentials and no real DSH session is touched.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");
const WORKER_PATH = path.join(REPO_ROOT, "src", "host", "station", "avatar-worker-v2.mjs");
const SERVICE_PATH = path.join(REPO_ROOT, "src", "app", "avatar-service.ts");
const RUNNER_PATH = path.join(REPO_ROOT, "src", "app", "avatar-runtime-runner.ts");
const STORAGE_PATH = path.join(REPO_ROOT, "src", "storage", "sqlite-storage.ts");
const ENGINE_PATH = path.join(REPO_ROOT, "src", "domain", "engine.ts");
const OWNER = Object.freeze({ actorId: "owner", humanApprovalVerified: true });
const V2_CAPS = Object.freeze({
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
});

// ── Tiny harness ──────────────────────────────────────────────────────────────────────────────
function assert(condition, message) {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}
function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`assertion failed: ${message} (actual=${String(actual)} expected=${String(expected)})`);
}
async function assertRejects(fn, codeOrRegex, message) {
  let errored = false;
  let error = null;
  try {
    await fn();
  } catch (err) {
    errored = true;
    error = err;
  }
  if (!errored) throw new Error(`assertion failed: ${message} (expected rejection, resolved instead)`);
  const code = error && typeof error === "object" ? error.code : undefined;
  const msg = error instanceof Error ? error.message : String(error);
  if (codeOrRegex instanceof RegExp) {
    if (!codeOrRegex.test(msg) && !codeOrRegex.test(String(code))) {
      throw new Error(`assertion failed: ${message} (rejection ${String(code)} ${msg} did not match ${String(codeOrRegex)})`);
    }
  } else if (code !== codeOrRegex) {
    throw new Error(`assertion failed: ${message} (rejection code=${String(code)} expected=${String(codeOrRegex)}; ${msg})`);
  }
  return error;
}
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
function sha256Tag(text) {
  return "sha256:" + crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}
function isThenable(value) {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
}

function createHarness() {
  const tests = [];
  return {
    tests,
    async test(name, fn) {
      const started = Date.now();
      try {
        await fn();
        tests.push({ name, ok: true, ms: Date.now() - started });
      } catch (err) {
        tests.push({ name, ok: false, ms: Date.now() - started, error: String(err?.stack ?? err).slice(0, 1200) });
      }
    },
  };
}

async function loadModules(overrides = {}) {
  const workerPath = overrides.workerPath ?? WORKER_PATH;
  const servicePath = overrides.servicePath ?? SERVICE_PATH;
  const storagePath = overrides.storagePath ?? STORAGE_PATH;
  const enginePath = overrides.enginePath ?? ENGINE_PATH;
  const worker = await import(pathToFileURL(workerPath).href);
  const serviceModule = await import(pathToFileURL(servicePath).href);
  const runnerModule = await import(pathToFileURL(RUNNER_PATH).href);
  const storageModule = await import(pathToFileURL(storagePath).href);
  const engineModule = await import(pathToFileURL(enginePath).href);
  return {
    worker,
    AvatarService: overrides.AvatarService ?? serviceModule.AvatarService,
    AvatarRuntimeRunner: runnerModule.AvatarRuntimeRunner,
    SqliteStorage: storageModule.SqliteStorage,
    SuperfishEngine: engineModule.SuperfishEngine,
  };
}

// ── Source helpers ────────────────────────────────────────────────────────────────────────────
function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert(start >= 0, `source marker missing: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert(end > start, `source end marker missing after ${startMarker}: ${endMarker}`);
  return source.slice(start, end);
}

// ── Worker-side dynamic scenarios (shared with the mutation self-test) ────────────────────────
function makeWorkerSandbox(root, tag) {
  const dir = path.join(root, `worker-${tag}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function seedLease(worker, dir, endpointId, lease, rawOverride = null) {
  const L = worker.avatarLayout(dir, endpointId);
  fs.mkdirSync(L.endpoint, { recursive: true });
  fs.writeFileSync(L.lease, rawOverride ?? JSON.stringify(lease, null, 2) + "\n", "utf8");
  return L;
}
function makeSeededLease(worker, dir, endpointId, overrides = {}) {
  const now = Date.now();
  const base = {
    schemaVersion: 3,
    protocolVersion: 2,
    token: 5,
    fencingToken: 5,
    epoch: 5,
    ownerWorkerId: "old-worker",
    pid: 4242,
    processStartTime: new Date(now - 60_000).toISOString(),
    processStartTimeMs: now - 60_000,
    leaseId: "lease-old-1",
    state: "active",
    jobId: "job-x",
    heartbeatAt: new Date(now - 120_000).toISOString(),
    ttlMs: 30_000,
    acquiredAt: new Date(now - 60_000).toISOString(),
    childPid: 4343,
    childStartTimeMs: now - 50_000,
    childCommandLine: "node.exe dsh-entry.js --profile superfish-station --json",
    ...overrides,
  };
  return seedLease(worker, dir, endpointId, base);
}
function deadInspector() {
  return async () => ({ state: "dead" });
}
function liveOwnerInspector(lease) {
  return async (pid) => {
    if (Number(pid) === Number(lease.pid)) {
      return { state: "alive", pid: lease.pid, startTimeMs: lease.processStartTimeMs, commandLine: "node.exe avatar-worker-v2.mjs serve --work-dir x" };
    }
    return { state: "dead" };
  };
}

/** SEC-T14 ②a: unknown identity never steals; lease bytes are byte-identical. */
async function scenarioUnknownFailClosed(worker, sandbox) {
  for (const reason of ["timeout", "query_error", "parse_error"]) {
    const dir = makeWorkerSandbox(sandbox, `unknown-${reason}`);
    const L = makeSeededLease(worker, dir, "ep_unknown");
    const before = fs.readFileSync(L.lease, "utf8");
    const beforeStat = fs.statSync(L.lease);
    const inspector = async () => ({ state: "unknown", reason });
    const err = await assertRejects(
      () => worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job-y", processInspector: inspector }),
      "WORKER_LEASE_IDENTITY_UNKNOWN", `endpoint lease takeover must fail closed on unknown/${reason}`,
    );
    assert(err.code === "WORKER_LEASE_IDENTITY_UNKNOWN", "unknown must raise WORKER_LEASE_IDENTITY_UNKNOWN");
    assert(fs.readFileSync(L.lease, "utf8") === before, "lease.json bytes must be unchanged after unknown refusal");
    assert(fs.statSync(L.lease).mtimeMs === beforeStat.mtimeMs, "lease.json mtime must be unchanged after unknown refusal");
    const recErr = await assertRejects(
      () => worker.acquireRecoveryLease(L, { workerId: "recover-worker", jobId: "job-x", token: 5, processInspector: inspector }),
      "WORKER_LEASE_IDENTITY_UNKNOWN", `recovery lease must fail closed on unknown/${reason}`,
    );
    assert(recErr.code === "WORKER_LEASE_IDENTITY_UNKNOWN", "recovery unknown must raise WORKER_LEASE_IDENTITY_UNKNOWN");
    assert(fs.readFileSync(L.lease, "utf8") === before, "lease.json bytes must stay unchanged after recovery refusal");
  }
}

/** SEC-T14 ②b: a live owner is never preempted even when heartbeat TTL is far exceeded. */
async function scenarioLiveOwnerNeverPreempted(worker, sandbox) {
  const dir = makeWorkerSandbox(sandbox, "live-owner");
  const L = makeSeededLease(worker, dir, "ep_live", { heartbeatAt: new Date(Date.now() - 3_600_000).toISOString(), ttlMs: 5000 });
  const lease = JSON.parse(fs.readFileSync(L.lease, "utf8"));
  const before = fs.readFileSync(L.lease, "utf8");
  const err = await assertRejects(
    () => worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job-y", processInspector: liveOwnerInspector(lease) }),
    "REMOTE_SESSION_BUSY", "alive owner must refuse takeover even after TTL expiry",
  );
  assert(err.code === "REMOTE_SESSION_BUSY", "live owner refusal must be REMOTE_SESSION_BUSY");
  assert(fs.readFileSync(L.lease, "utf8") === before, "lease.json must not change when live owner refused");
  const recErr = await assertRejects(
    () => worker.acquireRecoveryLease(L, { workerId: "recover-worker", jobId: "job-x", token: 5, processInspector: liveOwnerInspector(lease) }),
    "REMOTE_SESSION_BUSY", "recovery must refuse while live owner exists",
  );
  assert(recErr.code === "REMOTE_SESSION_BUSY", "recovery live owner refusal must be REMOTE_SESSION_BUSY");
  assert(fs.readFileSync(L.lease, "utf8") === before, "lease.json must not change when recovery refused for live owner");
}

/** SEC-T14 ②c (negative): both dead but heartbeat TTL not elapsed (including sub-5s floor) refuses. */
async function scenarioDeadButTtlNotElapsed(worker, sandbox) {
  const dir = makeWorkerSandbox(sandbox, "ttl-not-elapsed");
  const L = makeSeededLease(worker, dir, "ep_ttl", {
    heartbeatAt: new Date(Date.now() - 50).toISOString(),
    ttlMs: 1, // must be clamped to the 5000ms floor: fresh heartbeat still refuses
  });
  const before = fs.readFileSync(L.lease, "utf8");
  const err = await assertRejects(
    () => worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job-y", processInspector: deadInspector() }),
    /TTL has not elapsed/, "dead holders with fresh heartbeat must not be preempted",
  );
  assert(err.code === "REMOTE_SESSION_BUSY", "TTL-not-elapsed refusal must be REMOTE_SESSION_BUSY");
  assert(fs.readFileSync(L.lease, "utf8") === before, "lease.json must not change before TTL elapsed");
  const recErr = await assertRejects(
    () => worker.acquireRecoveryLease(L, { workerId: "recover-worker", jobId: "job-x", token: 5, processInspector: deadInspector() }),
    /TTL has not elapsed/, "recovery must also require TTL elapsed",
  );
  assert(recErr.code === "REMOTE_SESSION_BUSY", "recovery TTL-not-elapsed refusal must be REMOTE_SESSION_BUSY");
}

/** SEC-T14 ②c: both dead + TTL elapsed -> takeover with strictly increasing token & epoch. */
async function scenarioDeadAndTtlElapsedTakeover(worker, sandbox) {
  const dir = makeWorkerSandbox(sandbox, "takeover");
  const L = makeSeededLease(worker, dir, "ep_a", { heartbeatAt: new Date(Date.now() - 120_000).toISOString(), ttlMs: 30_000 });
  const first = await worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job-y", processInspector: deadInspector(), ttlMs: 30_000 });
  assert(first.token === 6, `takeover token must be current+1 (got ${first.token})`);
  assert(first.schemaVersion === 3, "lease must be schemaVersion 3");
  assert(Number.isInteger(first.epoch) && first.epoch > 5, `takeover epoch must increase (got ${String(first.epoch)})`);
  const onDisk = JSON.parse(fs.readFileSync(L.lease, "utf8"));
  assert(onDisk.token === 6 && onDisk.epoch === first.epoch && onDisk.schemaVersion === 3, "lease file must persist token/epoch/schemaVersion");
  assert(await worker.assertFence(L, { token: 6, jobId: "job-y", epoch: first.epoch }), "current fence must pass");
  await assertRejects(() => Promise.resolve().then(() => worker.assertFence(L, { token: 6, jobId: "job-y", epoch: first.epoch - 1 })), "STALE_FENCING", "stale epoch must fail assertFence");
  // heartbeatLease refreshes heartbeatAt and keeps token/epoch.
  const hbBefore = JSON.parse(fs.readFileSync(L.lease, "utf8")).heartbeatAt;
  await delay(15);
  const renewed = worker.heartbeatLease(L, first);
  assert(renewed.heartbeatAt > hbBefore || Date.parse(renewed.heartbeatAt) >= Date.parse(hbBefore), "heartbeatLease must refresh heartbeatAt");
  assert(renewed.token === first.token && renewed.epoch === first.epoch && renewed.schemaVersion === 3, "heartbeat must preserve token/epoch/schema");
  // Same-process same-worker renewal keeps token & epoch.
  const same = await worker.acquireEndpointLease(L, { workerId: "new-worker", jobId: "job-y", processInspector: deadInspector() });
  assert(same.token === first.token && same.epoch === first.epoch, "same-process renewal must keep token and epoch");
  worker.releaseEndpointLease(L, same);
  // Cross-endpoint global monotonic: endpoint B gets an epoch strictly greater than endpoint A.
  const LB = makeSeededLease(worker, dir, "ep_b", { token: 1, fencingToken: 1, epoch: 1, pid: 5151, childPid: null, heartbeatAt: new Date(Date.now() - 120_000).toISOString() });
  const second = await worker.acquireEndpointLease(LB, { workerId: "worker-b", jobId: "job-b", processInspector: deadInspector(), ttlMs: 30_000 });
  assert(second.token === 2, "endpoint B takeover token must be 2");
  assert(second.epoch > first.epoch, `endpoint B epoch ${second.epoch} must be strictly greater than endpoint A epoch ${first.epoch}`);
  const stationEpoch = JSON.parse(fs.readFileSync(path.join(LB.avatars, "epoch.json"), "utf8")).epoch;
  assert(stationEpoch === second.epoch, "station epoch.json must persist the latest allocated epoch");
  worker.releaseEndpointLease(LB, second);
}

/** SEC-T14 ②a/①: probe results map to three-state with explicit unknown reasons. */
async function scenarioProbeInterpretation(worker) {
  assertEqual(JSON.stringify(await worker.inspectProcessAsync(-7)), JSON.stringify({ state: "unknown", reason: "bad_pid" }), "bad pid must be unknown/bad_pid");
  assertEqual(JSON.stringify(await worker.inspectProcessAsync(1.5)), JSON.stringify({ state: "unknown", reason: "bad_pid" }), "non-integer pid must be unknown/bad_pid");
  // Simulated timeout / non-zero / JSON failure via pure interpreters used by inspectProcessAsync.
  assertEqual(worker.interpretWinProbeResult(123, { timedOut: true, status: null, stdout: "", error: null }).reason, "timeout", "PowerShell timeout -> unknown/timeout");
  assertEqual(worker.interpretWinProbeResult(123, { timedOut: false, status: 4, stdout: "", error: null }).reason, "query_error", "non-zero exit -> unknown/query_error");
  assertEqual(worker.interpretWinProbeResult(123, { timedOut: false, status: 0, stdout: "not-json", error: null }).reason, "parse_error", "JSON parse failure -> unknown/parse_error");
  assertEqual(JSON.stringify(worker.interpretWinProbeResult(123, { timedOut: false, status: 3, stdout: "", error: null })), JSON.stringify({ state: "dead" }), "exit 3 -> dead");
  const aliveJson = JSON.stringify({ pid: 123, creationDate: "2026-12-24T14:43:43.743Z", commandLine: "node.exe avatar-worker-v2.mjs", executablePath: "C:\\\\node.exe" });
  const winAlive = worker.interpretWinProbeResult(123, { timedOut: false, status: 0, stdout: aliveJson, error: null });
  assert(winAlive.state === "alive" && winAlive.pid === 123 && winAlive.commandLine.includes("avatar-worker"), "valid JSON -> alive with identity");
  assertEqual(worker.interpretWmiProbeResult(123, { timedOut: true, status: null, output: "", error: null }).reason, "timeout", "WMI timeout -> unknown/timeout");
  assertEqual(worker.interpretWmiProbeResult(123, { timedOut: false, status: 5, output: "", error: null }).reason, "query_error", "WMI non-zero -> unknown/query_error");
  assertEqual(worker.interpretWmiProbeResult(123, { timedOut: false, status: 0, output: "garbage-output", error: null }).reason, "parse_error", "WMI bad output -> unknown/parse_error");
  assertEqual(JSON.stringify(worker.interpretWmiProbeResult(123, { timedOut: false, status: 3, output: "", error: null })), JSON.stringify({ state: "dead" }), "WMI exit 3 -> dead");
  const wmiAlive = worker.interpretWmiProbeResult(123, {
    timedOut: false, status: 0, error: null,
    output: "123|20261224224343.743623+480|C:\\node.exe\r\n\"C:\\node.exe\" avatar-worker-v2.mjs serve\r\n",
  });
  assert(wmiAlive.state === "alive" && wmiAlive.pid === 123, "WMI valid output -> alive");
  assert(Math.abs(wmiAlive.startTimeMs - (Date.UTC(2026, 11, 24, 14, 43, 43) + 743)) <= 2, `CIM datetime parse mismatch: ${String(wmiAlive.startTimeMs)}`);
  assert(wmiAlive.commandLine.includes("avatar-worker-v2.mjs"), "WMI command line must be returned for identity matching");
}

/** Real async timeout path: inspectProcessAsync(timeoutMs:100) kills the probe and returns unknown/timeout. */
async function scenarioRealProbeTimeout(worker) {
  const started = Date.now();
  const result = await worker.inspectProcessAsync(process.pid, { timeoutMs: 100 });
  const elapsed = Date.now() - started;
  assertEqual(result.state, "unknown", "real probe timeout must return unknown");
  assertEqual(result.reason, "timeout", "real probe timeout reason must be timeout");
  assert(elapsed < 4000, `real probe timeout must settle promptly after kill (elapsed=${elapsed}ms)`);
}

// ── Host-side rig & dynamic scenarios ─────────────────────────────────────────────────────────
function createHostContext(modules, sandbox) {
  const storages = [];
  async function makeRig(tag, options = {}) {
    const dir = path.join(sandbox, `rig-${tag}`);
    const dataDir = path.join(dir, "data");
    const projectRoot = path.join(dir, "project");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(projectRoot, { recursive: true });
    const storage = modules.SqliteStorage.open({ dataDir, lock: false, memoryAccessRetention: false });
    storages.push(storage);
    const engine = new modules.SuperfishEngine(storage);
    const project = engine.createProject({ key: `sec14-${tag}`, name: `SEC-T14 ${tag}`, type: "code", rootPath: projectRoot }, "owner");
    if (!project.ok) throw new Error(`createProject: ${project.message}`);
    const bot = engine.createBot({ name: `SEC-T14 BOT ${tag}`, scopeKind: "org" }, "owner");
    if (!bot.ok) throw new Error(`createBot: ${bot.message}`);
    const hostSessionId = `host-sec14-${tag}`;
    const session = engine.upsertSession({ host: "dsh", sessionId: hostSessionId, botId: bot.data.botId, projectId: project.data.projectId, title: `SEC-T14 ${tag}` });
    if (!session.ok) throw new Error(`upsertSession: ${session.message}`);
    const membership = engine.assignProjectRole({
      projectKey: project.data.key, botId: bot.data.botId, role: "worker",
      sessionTitle: session.data.title ?? `SEC-T14 ${tag}`, sessionUid: session.data.sessionUid, assignedBy: "owner",
    });
    if (!membership.ok) throw new Error(`assignProjectRole: ${membership.message}`);
    storage.createPolicy({
      subjectKind: "bot", subjectId: bot.data.botId, capability: "avatar.use", scopeKind: "project",
      scopeId: project.data.projectId, effect: "allow", grantedBy: "owner", reason: "sec-t14 verify",
    });
    const node = engine.createRuntimeNode({ name: `SEC-T14 node ${tag}`, host: "127.0.0.1", sshUser: "owner" }, "owner");
    if (!node.ok) throw new Error(`createRuntimeNode: ${node.message}`);
    const ServiceClass = options.AvatarService ?? modules.AvatarService;
    const service = new ServiceClass({
      storage,
      config: { enabled: true, avatarRoot: path.join(dataDir, "avatar"), recoveryEvidenceTimeoutMs: options.evidenceTimeoutMs ?? 1200 },
    });
    const bound = service.bindEndpoint(OWNER, {
      membershipId: membership.data.membershipId, nodeId: node.data.nodeId,
      protocolVersion: 2, enabled: true, capabilities: V2_CAPS,
    });
    if (!bound.ok) throw new Error(`bindEndpoint: ${bound.code} ${bound.message}`);
    const endpointId = bound.data.endpoint.endpointId;
    const rawEndpoint = () => storage.controlDb.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(endpointId);
    const rawJob = (jobId) => storage.controlDb.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(jobId);
    const seqValue = () => Number(storage.controlDb.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get()?.value);
    let callCounter = 0;
    const caller = () => ({ hostSessionId, callId: `sec14-call-${tag}-${++callCounter}-${crypto.randomUUID().slice(0, 8)}` });
    return {
      tag, dir, dataDir, storage, engine, service, membershipId: membership.data.membershipId,
      botId: bot.data.botId, projectId: project.data.projectId, nodeId: node.data.nodeId, hostSessionId,
      endpointId, boundEndpoint: bound.data.endpoint, rawEndpoint, rawJob, seqValue, caller,
    };
  }
  return {
    makeRig,
    close() {
      for (const storage of storages.splice(0)) {
        try { storage.close(); } catch { /* ignore */ }
      }
    },
  };
}

async function dispatchSent(rig, objective) {
  const dispatched = await rig.service.dispatch(rig.caller(), { objective });
  if (!dispatched.ok) throw new Error(`dispatch failed: ${dispatched.code} ${dispatched.message}`);
  const sent = rig.service.markJobSent(dispatched.data.jobId);
  if (!sent.ok) throw new Error(`markJobSent failed: ${sent.message}`);
  return dispatched.data.jobId;
}

/** stale epoch final must be rejected and must not overwrite the running job (also mutation target). */
async function scenarioStaleEpochFinalRejected(rig, jobId, token, epoch) {
  const res = rig.service.recordWorkerFinal(jobId, {
    fencingToken: token, fencingEpoch: epoch, status: "completed", resultPreview: "STALE-EPOCH-RESULT",
  });
  assert(res.ok === false, "stale fencingEpoch final must be rejected");
  assert(res.code === "STALE_FENCING_TOKEN", `stale epoch final code must be STALE_FENCING_TOKEN (got ${String(res.code)})`);
  const row = rig.rawJob(jobId);
  assert(row.status === "running", `job status must remain running after stale epoch final (got ${String(row.status)})`);
  assert(!String(row.result_preview ?? "").includes("STALE-EPOCH-RESULT"), "stale epoch result must not overwrite result_preview");
}

/** Epoch allocation across claim/switch/rebind (mutation target for host epoch comparison too). */
async function runHostDynamicTests(modules, sandbox, harness) {
  const ctx = createHostContext(modules, sandbox);
  const baseRig = await ctx.makeRig("epochs");
  const epoch0 = Number(baseRig.rawEndpoint().fencing_epoch);
  assert(Number.isInteger(epoch0) && epoch0 >= 1, `bind must allocate a global fencing epoch (got ${epoch0})`);
  assertEqual(Number(baseRig.boundEndpoint.fencingEpoch), epoch0, "returned endpoint must expose fencingEpoch");
  assertEqual(baseRig.seqValue(), epoch0, "sequence value must equal allocated epoch");

  await harness.test("host: claim/rebind allocate strictly increasing global fencing epochs across endpoints", async () => {
    const rig = baseRig;
    const job1 = await dispatchSent(rig, "epoch job 1");
    const claimed1 = rig.service.claimJob(job1, { fencingToken: 1, leaseOwner: "worker-1" });
    assert(claimed1.ok === true, `claim 1 failed: ${claimed1.ok ? "" : claimed1.message}`);
    const epochClaim1 = Number(claimed1.data.endpoint.fencingEpoch);
    assert(epochClaim1 > epoch0, `claim must advance epoch (${epochClaim1} > ${epoch0})`);
    assertEqual(Number(claimed1.data.job.fencingEpoch), epochClaim1, "claim return must expose the job epoch");
    assertEqual(Number(rig.rawEndpoint().fencing_epoch), epochClaim1, "endpoint row epoch must equal claim epoch");
    assertEqual(Number(rig.rawJob(job1).fencing_epoch), epochClaim1, "job row epoch must equal claim epoch");
    assertEqual(rig.seqValue(), epochClaim1, "global sequence must equal claim epoch");
    // stale epoch final rejected (assertion that the host epoch mutation removes).
    await scenarioStaleEpochFinalRejected(rig, job1, 1, epochClaim1 - 1);
    // stale token final rejected.
    const staleToken = rig.service.recordWorkerFinal(job1, { fencingToken: 0, fencingEpoch: epochClaim1, status: "completed" });
    assert(staleToken.ok === false && staleToken.code === "STALE_FENCING_TOKEN", "stale token final must be rejected");
    // valid final accepted.
    const done1 = rig.service.recordWorkerFinal(job1, { fencingToken: 1, fencingEpoch: epochClaim1, status: "completed", resultPreview: "EPOCH-OK-1" });
    assert(done1.ok === true, `valid final 1 must succeed: ${done1.ok ? "" : done1.message}`);
    assertEqual(rig.rawJob(job1).status, "completed", "job 1 must be completed");
    // switch endpoint: new endpoint receives a strictly greater station-global epoch; old is retired.
    const switched = rig.service.switchEndpoint(OWNER, {
      membershipId: rig.membershipId, nodeId: rig.nodeId, protocolVersion: 2, enabled: true, capabilities: V2_CAPS,
    });
    assert(switched.ok === true, `switchEndpoint failed: ${switched.ok ? "" : switched.message}`);
    const newEndpointId = switched.data.endpoint.endpointId;
    const newEpoch = Number(switched.data.endpoint.fencingEpoch);
    assert(newEndpointId !== rig.endpointId, "switch must create a new endpoint");
    assert(newEpoch > epochClaim1, `switched endpoint epoch ${newEpoch} must be > ${epochClaim1}`);
    assert(newEpoch > epoch0, "switched endpoint epoch must be globally monotonic, not reset to 1");
    const oldRow = rig.rawEndpoint();
    assertEqual(oldRow.avatar_state, "retired", "old endpoint must be retired after switch");
    assert(Number(oldRow.fencing_epoch) === epochClaim1, "old endpoint keeps its historical epoch");
    const newRow = rig.storage.controlDb.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(newEndpointId);
    assertEqual(Number(newRow.fencing_epoch), newEpoch, "new endpoint row must carry the new epoch");
    // late final for the retired old endpoint's completed job is rejected and archived as evidence.
    const lateOld = rig.service.recordWorkerFinal(job1, { fencingToken: 1, fencingEpoch: epochClaim1, status: "failed", resultPreview: "LATE-OLD" });
    assert(lateOld.ok === false, "late final on retired endpoint must be rejected");
    assertEqual(rig.rawJob(job1).status, "completed", "late final must not overwrite completed job");
    // dispatch + claim on the new endpoint: epoch advances again.
    const job2 = await dispatchSent(rig, "epoch job 2");
    const claimed2 = rig.service.claimJob(job2, { fencingToken: 1, leaseOwner: "worker-2" });
    assert(claimed2.ok === true, `claim 2 failed: ${claimed2.ok ? "" : claimed2.message}`);
    const epochClaim2 = Number(claimed2.data.endpoint.fencingEpoch);
    assert(epochClaim2 > newEpoch, `claim on new endpoint must advance epoch ${epochClaim2} > ${newEpoch}`);
    const done2 = rig.service.recordWorkerFinal(job2, { fencingToken: 1, fencingEpoch: epochClaim2, status: "completed", resultPreview: "EPOCH-OK-2" });
    assert(done2.ok === true, `valid final 2 must succeed: ${done2.ok ? "" : done2.message}`);
    assertEqual(rig.rawJob(job2).status, "completed", "job 2 must be completed");
  });

  await harness.test("host: stale fencingEpoch claim rejected; retired endpoint rejects late final and archives audit evidence", async () => {
    const rig = await ctx.makeRig("retired");
    const jobA = await dispatchSent(rig, "retired job A");
    const epochBeforeClaim = Number(rig.rawEndpoint().fencing_epoch);
    // Stale fencingEpoch claim (the endpoint epoch moved on since bind) is rejected before any state change.
    const staleClaim = rig.service.claimJob(jobA, { fencingToken: 1, leaseOwner: "worker-stale", fencingEpoch: epochBeforeClaim - 1 });
    assert(staleClaim.ok === false && staleClaim.code === "STALE_FENCING_TOKEN", "claim with stale fencingEpoch must be rejected");
    assertEqual(rig.rawJob(jobA).status, "dispatched", "rejected claim must not change job status");
    assertEqual(Number(rig.rawEndpoint().fencing_epoch), epochBeforeClaim, "rejected claim must not advance endpoint epoch");
    // Valid claim (without supplied epoch, internal endpoint epoch is used) then advances the epoch.
    const claimA = rig.service.claimJob(jobA, { fencingToken: 1, leaseOwner: "worker-a" });
    assert(claimA.ok === true, "claim A must succeed");
    const epochA = Number(claimA.data.endpoint.fencingEpoch);
    assert(epochA > epochBeforeClaim, "valid claim must advance the global epoch");
    // Mark the endpoint retired while job A is running; a late valid-token/valid-epoch final must be rejected.
    rig.storage.controlDb.prepare("UPDATE sf_avatar_endpoints SET avatar_state = 'retired' WHERE endpoint_id = ?").run(rig.endpointId);
    const late = rig.service.recordWorkerFinal(jobA, { fencingToken: 1, fencingEpoch: epochA, status: "completed", resultPreview: "RETIRED-LATE" });
    assert(late.ok === false && late.code === "STALE_FENCING_TOKEN", "retired endpoint late final must be rejected");
    const row = rig.rawJob(jobA);
    assertEqual(row.status, "running", "retired endpoint late final must not modify job status");
    const ev = rig.storage.controlDb.prepare(
      "SELECT payload FROM sf_events WHERE type = 'avatar.worker.stale_receipt_rejected' ORDER BY seq DESC LIMIT 1",
    ).get();
    assert(ev, "stale receipt rejection must be archived as an event");
    const payload = JSON.parse(String(ev.payload));
    assert(payload.endpointRetired === true, "rejection evidence must record endpointRetired=true");
    assert(payload.jobId === jobA && payload.code === "STALE_FENCING_TOKEN", "rejection evidence must carry jobId and code");
  });

  await harness.test("host: terminal outbox evidence recovers to completed; sha mismatch parks in review", async () => {
    const rigOk = await ctx.makeRig("recover-ok");
    const jobOk = await dispatchSent(rigOk, "recover completed");
    const claimOk = rigOk.service.claimJob(jobOk, { fencingToken: 1, leaseOwner: "worker-ok" });
    assert(claimOk.ok === true, "claim must succeed");
    const runtimeJob = rigOk.service.getJobForRuntime(jobOk);
    assert(runtimeJob, "runtime job must exist");
    const outbox = {
      protocolVersion: 2, protocol: "avatar-worker-v2", jobId: jobOk, endpointId: rigOk.endpointId,
      fencingToken: 1, status: "completed", finalText: "RECOVERED-FROM-OUTBOX-42",
      errorCode: "", errorDetail: "", exitCode: 0, durationMs: 15, finalizedAt: new Date().toISOString(),
      artifacts: [], skippedArtifacts: [], remoteSessionId: null, idempotencyKey: runtimeJob.idempotencyKey,
    };
    const raw = JSON.stringify(outbox, null, 2) + "\n";
    const readerOk = {
      readJobEvidence: ({ job, endpoint }) => {
        assert(job.jobId === jobOk && endpoint.endpointId === rigOk.endpointId, "evidence reader receives job/endpoint");
        return { state: "terminal_result", outbox, outboxRaw: raw, outboxSha256: sha256Tag(raw) };
      },
    };
    const rec = await rigOk.service.recoverOnStartup({ evidenceReader: readerOk });
    assert(rec.ok === true, `recoverOnStartup must succeed: ${rec.ok ? "" : rec.message}`);
    assertEqual(rec.data.completed, 1, "terminal outbox evidence must recover one completed result");
    assertEqual(rec.data.indeterminateReview, 0, "recovered result must not enter review state");
    const recovered = rigOk.service.getJobForRuntime(jobOk);
    assertEqual(recovered.status, "completed", "job must be completed after evidence recovery");
    assertEqual(recovered.resultPreview, "RECOVERED-FROM-OUTBOX-42", "recovered resultPreview must carry the outbox finalText");
    assertEqual(recovered.resultJson.recoveredFromRemoteOutbox, true, "recovered resultJson must mark provenance");
    const ev = rigOk.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_events WHERE type = 'avatar.job.completed'").get();
    assert(Number(ev?.n) >= 1, "normal completion event must be emitted");

    const rigBad = await ctx.makeRig("recover-bad-sha");
    const jobBad = await dispatchSent(rigBad, "recover bad sha");
    const claimBad = rigBad.service.claimJob(jobBad, { fencingToken: 1, leaseOwner: "worker-bad" });
    assert(claimBad.ok === true, "claim bad-sha must succeed");
    const runtimeBad = rigBad.service.getJobForRuntime(jobBad);
    const outboxBad = { ...outbox, jobId: jobBad, endpointId: rigBad.endpointId, idempotencyKey: runtimeBad.idempotencyKey, finalText: "TAMPERED-RESULT" };
    const rawBad = JSON.stringify(outboxBad, null, 2) + "\n";
    const readerBad = {
      readJobEvidence: () => ({ state: "terminal_result", outbox: outboxBad, outboxRaw: rawBad, outboxSha256: "sha256:" + "0".repeat(64) }),
    };
    const recBad = await rigBad.service.recoverOnStartup({ evidenceReader: readerBad });
    assert(recBad.ok === true, "recoverOnStartup bad sha must still return a summary");
    assertEqual(recBad.data.completed, 0, "sha mismatch must never be recovered as completed");
    assertEqual(recBad.data.indeterminateReview, 1, "sha mismatch must park the job in review");
    const badRow = rigBad.rawJob(jobBad);
    assertEqual(badRow.status, "indeterminate", "bad sha job must become terminal indeterminate review row");
    assertEqual(badRow.review_state, "indeterminate_review", "bad sha job review_state");
    assert(!String(badRow.result_preview ?? "").includes("TAMPERED"), "tampered result must never be stored");
  });

  await harness.test("host: no evidence -> indeterminate_review releases write slots; 72h quarantine -> abandoned_quarantined, never rerun", async () => {
    const rig = await ctx.makeRig("review");
    const job = await dispatchSent(rig, "review job");
    const claim = rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "worker-review" });
    assert(claim.ok === true, "claim must succeed");
    const reader = { readJobEvidence: () => ({ state: "unknown", reason: "remote_unreachable" }) };
    const rec = await rig.service.recoverOnStartup({ evidenceReader: reader });
    assert(rec.ok === true, "recoverOnStartup must succeed");
    assertEqual(rec.data.scanned, 1, "scanned count");
    assertEqual(rec.data.indeterminateReview, 1, "no-evidence job must enter indeterminate_review");
    assertEqual(rec.data.markedIndeterminate, 1, "compat markedIndeterminate counter");
    const row = rig.rawJob(job);
    assertEqual(row.status, "indeterminate", "review row keeps terminal indeterminate status");
    assertEqual(row.review_state, "indeterminate_review", "review_state column must be indeterminate_review");
    assert(typeof row.review_entered_at === "string" && row.review_entered_at.length > 0, "review_entered_at must be recorded");
    // Active polling view and seat write-slot count immediately exclude the review job.
    const active = rig.service.listActiveJobsForRuntime();
    assert(active.ok === true && active.data.items.length === 0, "listActiveJobsForRuntime must exclude indeterminate_review");
    const nonTerminal = Number(rig.storage.controlDb.prepare(
      "SELECT count(*) AS n FROM sf_avatar_jobs WHERE membership_id = ? AND status IN ('queued','dispatched','running','finalizing')",
    ).get(rig.membershipId)?.n);
    assertEqual(nonTerminal, 0, "seat active write-slot count must exclude indeterminate_review");
    const epRow = rig.rawEndpoint();
    assert(epRow.avatar_state === "idle" || epRow.avatar_state === "queued", `review must release endpoint slot (state=${String(epRow.avatar_state)})`);
    assertEqual(epRow.lease_owner, null, "review must clear endpoint lease_owner");
    // New dispatch is not blocked by the review job.
    const nextJob = await dispatchSent(rig, "next job after review");
    assert(nextJob !== job, "new dispatch after review must succeed");
    const cancelNext = rig.service.cancelJob(rig.caller(), nextJob);
    assert(cancelNext.ok === true, "cleanup cancel of next job");
    const reviews = rig.service.listIndeterminateReviewJobs();
    assert(reviews.ok === true && reviews.data.items.length === 1 && reviews.data.items[0].job.jobId === job, "review queue lists the job");
    assertEqual(reviews.data.items[0].reviewState, "indeterminate_review", "review queue state");
    // Fake clock: before 72h nothing happens; at 72h the job becomes abandoned_quarantined.
    const enteredMs = Date.parse(row.review_entered_at);
    const h72 = 72 * 60 * 60 * 1000;
    const early = rig.service.sweepIndeterminateReview(enteredMs + h72 - 1000);
    assert(early.ok === true && early.data.abandoned === 0 && early.data.remaining === 1, "quarantine sweep must respect the 72h window");
    assertEqual(rig.rawJob(job).review_state, "indeterminate_review", "before 72h row stays in review");
    const onTime = rig.service.sweepIndeterminateReview(enteredMs + h72);
    assert(onTime.ok === true && onTime.data.abandoned === 1, "sweep at 72h must abandon the review job");
    const after = rig.rawJob(job);
    assertEqual(after.review_state, "abandoned_quarantined", "review_state after 72h");
    assertEqual(after.status, "indeterminate", "abandoned job stays terminal indeterminate (never rerun)");
    assertEqual(after.error_code, "ABANDONED_QUARANTINED", "abandoned error code");
    const jobCount = Number(rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_jobs WHERE job_id = ?").get(job)?.n);
    assertEqual(jobCount, 1, "quarantine must never create a replacement job");
    const outboxCount = Number(rig.storage.controlDb.prepare("SELECT count(*) AS n FROM sf_avatar_outbox WHERE ref_id = ?").get(job)?.n);
    assert(outboxCount <= 2, "quarantine must never enqueue a rerun/redelivery outbox");
    const again = await rig.service.recoverOnStartup({ evidenceReader: reader });
    assert(again.ok === true && again.data.scanned === 0, "already quarantined job must never be re-scanned or rerun");
  });

  await harness.test("host: still_running evidence reattaches the runtime poller; evidence timeout parks in review", async () => {
    const rig = await ctx.makeRig("still-running");
    const job = await dispatchSent(rig, "still running job");
    const claim = rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "worker-live" });
    assert(claim.ok === true, "claim must succeed");
    const rec = await rig.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => ({ state: "still_running" }) } });
    assert(rec.ok === true && rec.data.reattached === 1 && rec.data.indeterminateReview === 0, "still_running must reattach without review");
    assertEqual(rig.rawJob(job).status, "running", "reattached job stays running");
    const active = rig.service.listActiveJobsForRuntime();
    assert(active.ok === true && active.data.items.some((item) => item.job.jobId === job), "reattached job remains pollable");

    const rigSlow = await ctx.makeRig("evidence-timeout", { evidenceTimeoutMs: 150 });
    const jobSlow = await dispatchSent(rigSlow, "evidence timeout job");
    const claimSlow = rigSlow.service.claimJob(jobSlow, { fencingToken: 1, leaseOwner: "worker-slow" });
    assert(claimSlow.ok === true, "slow claim must succeed");
    const recSlow = await rigSlow.service.recoverOnStartup({ evidenceReader: { readJobEvidence: () => new Promise(() => {}) } });
    assert(recSlow.ok === true, "timed-out evidence must still return a summary");
    assertEqual(recSlow.data.evidenceErrors, 1, "timed-out evidence must be counted as evidenceErrors");
    assertEqual(recSlow.data.indeterminateReview, 1, "timed-out evidence must park in indeterminate_review");
    assertEqual(rigSlow.rawJob(jobSlow).review_state, "indeterminate_review", "timed-out job review_state");
  });

  await harness.test("host: listActiveJobsForRuntime includes finalizing jobs", async () => {
    const rig = await ctx.makeRig("finalizing");
    const job = await dispatchSent(rig, "finalizing job");
    const claim = rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "worker-fin" });
    assert(claim.ok === true, "claim must succeed");
    rig.storage.controlDb.prepare(
      "UPDATE sf_avatar_jobs SET status = 'finalizing', bridge_manifest_hash = ?, deferred_request_ids_json = '[]', finalizing_deadline_at = ? WHERE job_id = ?",
    ).run("sha256:" + "a".repeat(64), new Date(Date.now() + 60_000).toISOString(), job);
    const active = rig.service.listActiveJobsForRuntime();
    assert(active.ok === true, "listActiveJobsForRuntime must succeed");
    const item = active.data.items.find((entry) => entry.job.jobId === job);
    assert(item, "finalizing job must be included in runtime active list");
    assertEqual(item.job.status, "finalizing", "listed job status");
  });

  await harness.test("runner: bounded concurrent polling (default 4) incl. finalizing, single-flight preserved", async () => {
    const Runner = modules.AvatarRuntimeRunner;
    const jobs = Array.from({ length: 10 }, (_, i) => ({
      jobId: `job-conc-${i}`, endpointId: "ep-1", membershipId: "m", projectId: "p", botId: "b",
      localSessionUid: "s", status: i === 3 ? "finalizing" : "running", cancelRequested: false, rowVersion: 1,
    }));
    const endpoints = new Map(jobs.map((j) => [j.endpointId, { endpointId: "ep-1", nodeId: "n" }]));
    let active = 0;
    let maxActive = 0;
    const polledStatuses = [];
    const fakeService = {
      enabled: true,
      listActiveJobsForRuntime: () => ({ ok: true, data: { items: jobs.map((job) => ({ job, endpoint: endpoints.get(job.endpointId) })) } }),
      pumpDispatchOnce: async () => ({ ok: true, data: { processed: 0, sent: 0, failed: 0 } }),
    };
    const fakeRelay = {
      pollJob: async ({ job }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        polledStatuses.push(job.status);
        await delay(45);
        active -= 1;
        return { ok: true, action: "waiting", status: job.status };
      },
    };
    const runner = new Runner({ service: fakeService, relay: fakeRelay, intervalMs: 100, pollLimit: 20 });
    assertEqual(runner.concurrency, 4, "default poll concurrency must be 4");
    const started = Date.now();
    const p1 = runner.tickOnce();
    const p2 = runner.tickOnce();
    assert(p1 === p2, "single-flight tick must return the same promise while in flight");
    const tick = await p1;
    const elapsed = Date.now() - started;
    assertEqual(tick.polled, 10, "all 10 active jobs polled");
    assertEqual(tick.errors, 0, "no poll errors");
    assert(maxActive >= 2, `poll concurrency must actually overlap (maxActive=${maxActive})`);
    assert(maxActive <= 4, `poll concurrency must be bounded at 4 (maxActive=${maxActive})`);
    assert(polledStatuses.includes("finalizing"), "finalizing jobs must be polled");
    assert(elapsed < 10 * 45, `bounded concurrency must beat serial polling (elapsed=${elapsed}ms)`);
    const custom = new Runner({ service: fakeService, relay: fakeRelay, pollConcurrency: 99 });
    assertEqual(custom.concurrency, 16, "poll concurrency must be clamped to 16");
  });

  ctx.close();
}

// ── Static gate (SEC-T14 ①) ───────────────────────────────────────────────────────────────────
async function runStaticTests(harness) {
  const workerSource = fs.readFileSync(WORKER_PATH, "utf8");
  const serviceSource = fs.readFileSync(SERVICE_PATH, "utf8");
  const runnerSource = fs.readFileSync(RUNNER_PATH, "utf8");

  await harness.test("static: lease probe path has no spawnSync; bounded async spawn timeout + three-state branches", async () => {
    const probeRegion = sliceBetween(workerSource, "export const PROCESS_INSPECT_TIMEOUT_MS", "export function readLease(");
    assert(!/\bspawnSync\s*\(/.test(probeRegion), "lease/process probe region must not call spawnSync");
    assert(!/\bfunction\s+inspectProcess\s*\(/.test(workerSource), "legacy synchronous inspectProcess must be gone");
    assert(!/\binspectProcess\b/.test(workerSource.replaceAll("inspectProcessAsync", "")), "no stale inspectProcess reference may remain");
    assert(/PROCESS_INSPECT_TIMEOUT_MS\s*=\s*5000\b/.test(workerSource), "hard process probe timeout must be 5000ms");
    assert(/MIN_LEASE_TTL_MS\s*=\s*5000\b/.test(workerSource), "lease TTL floor must be 5000ms");
    assert(/\bspawn\s*\(/.test(probeRegion), "probe must use async spawn");
    assert(/\.kill\s*\(\)/.test(probeRegion), "probe must kill the child on timeout");
    assert(/state:\s*"unknown"/.test(probeRegion), "probe must carry the unknown state branch");
    assert(/heartbeatAt/.test(probeRegion) && /ttlMs/.test(probeRegion), "lease decision must explicitly read heartbeatAt and ttlMs");
    assert(/heartbeat TTL has not elapsed/.test(probeRegion), "TTL double-condition must be present in lease decision");
    assert((probeRegion.match(/WORKER_LEASE_IDENTITY_UNKNOWN/g) ?? []).length >= 2, "unknown identity must fail closed in both lease paths");
    assert((probeRegion.match(/REMOTE_SESSION_BUSY/g) ?? []).length >= 2, "live process refusal must exist in both lease paths");
    assert(/schemaVersion:\s*3/.test(probeRegion), "lease file must declare schemaVersion 3");
    assert(/epoch:\s*allocateStationEpochSync/.test(probeRegion), "lease file must carry a station-global epoch");
    assert(/export function heartbeatLease/.test(workerSource), "heartbeatLease must be exported");
    assert(/export async function inspectProcessAsync|export async function inspectProcessAsync/.test(workerSource), "inspectProcessAsync must be exported async");
    assert(!/\bmain\(\)\s*;?\s*$/m.test(workerSource) || /isMain/.test(workerSource), "import must not auto-start the worker main loop");
    const isMainRegion = workerSource.slice(workerSource.lastIndexOf("const isMain"));
    assert(/canonicalScriptPath\(fileURLToPath\(import\.meta\.url\)\)/.test(isMainRegion), "isMain must compare canonical script paths");
  });

  await harness.test("static: host epoch comparison, retired rejection, review state and finalizing polling present", async () => {
    assert(/ensureLeaseFenceSchema/.test(serviceSource) && /sf_avatar_fence_sequence/.test(serviceSource), "host must implement global epoch sequence");
    assert(/allocateFencingEpochTx/.test(serviceSource), "host must allocate global fencing epoch atomically");
    assert(/jobEpoch === endpointEpoch/.test(serviceSource), "recordWorkerFinal must compare job epoch with endpoint epoch");
    assert(/!endpointRetired/.test(serviceSource) && /endpointRetired\s*=\s*endpoint\.avatarState\s*===\s*"retired"/.test(serviceSource), "final must reject retired endpoints");
    assert(/suppliedEpoch\s*!==\s*null/.test(serviceSource), "claim/final must honour a supplied fencingEpoch");
    assert(/review_state\s*=\s*'indeterminate_review'/.test(serviceSource), "review state must be persisted");
    assert(/abandoned_quarantined/.test(serviceSource), "quarantine terminal state must be present");
    assert(/listJobsByStatuses\(\["dispatched", "running", "finalizing"\]\)/.test(serviceSource), "listActiveJobsForRuntime must include finalizing");
    assert(/sweepIndeterminateReview/.test(serviceSource) && /indeterminateReviewQuarantineMs/.test(serviceSource), "quarantine sweep must be wired");
    assert(/pollConcurrency\??:\s*4/.test(runnerSource) || /pollConcurrency\s*\?\?\s*4/.test(runnerSource), "runner poll concurrency must default to 4");
    assert(/status === "finalizing"/.test(runnerSource), "runner must poll finalizing jobs");
    assert(/pollJobsBounded/.test(runnerSource), "runner must use bounded concurrent polling");
    assert(!/for\s*\(const \{ job, endpoint \} of active\.data\.items\)/.test(runnerSource), "runner must not use the old serial per-item await loop");
    assert(/inFlight\)\s*return this\.inFlight/.test(runnerSource), "runner single-flight tick must be preserved");
  });
}

// ── Public entry: runSecT14 ──────────────────────────────────────────────────────────────────
export async function runSecT14(options = {}) {
  const parallelRoot = options.workRoot ?? os.tmpdir();
  const sandbox = fs.mkdtempSync(path.join(parallelRoot, "sf-sec-t14-"));
  const harness = createHarness();
  let modules = null;
  try {
    modules = await loadModules();
    await runStaticTests(harness);

    const worker = modules.worker;
    await harness.test("worker: probe interpreters map timeout/query error/parse error to unknown, exit 3 to dead", async () => {
      await scenarioProbeInterpretation(worker);
    });
    await harness.test("worker: inspectProcessAsync real timeout kills probe and returns unknown/timeout", async () => {
      await scenarioRealProbeTimeout(worker);
    });
    await harness.test("worker: unknown identity fails closed for acquireEndpointLease and acquireRecoveryLease; lease bytes unchanged", async () => {
      await scenarioUnknownFailClosed(worker, sandbox);
    });
    await harness.test("worker: live owner never preempted even when heartbeat TTL long expired", async () => {
      await scenarioLiveOwnerNeverPreempted(worker, sandbox);
    });
    await harness.test("worker: both dead but heartbeat TTL not elapsed (min 5s floor) refuses takeover", async () => {
      await scenarioDeadButTtlNotElapsed(worker, sandbox);
    });
    await harness.test("worker: both dead + TTL elapsed allows takeover with token/epoch monotonic; heartbeat refreshes", async () => {
      await scenarioDeadAndTtlElapsedTakeover(worker, sandbox);
    });

    await runHostDynamicTests(modules, sandbox, harness);
  } catch (err) {
    harness.tests.push({ name: "harness: unexpected error", ok: false, ms: 0, error: String(err?.stack ?? err).slice(0, 1200) });
  } finally {
    try { await loadModulesCleanup(modules); } catch { /* ignore */ }
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  }
  const failed = harness.tests.filter((t) => !t.ok);
  return {
    code: "SEC-T14",
    ok: failed.length === 0 && harness.tests.length > 0,
    total: harness.tests.length,
    passed: harness.tests.length - failed.length,
    failed: failed.length,
    tests: harness.tests,
  };
}

async function loadModulesCleanup(_modules) {
  // Host rigs close their own SqliteStorage handles inside runHostDynamicTests; nothing global to dispose.
}

// ── Mutation self-proof (--self-test) ────────────────────────────────────────────────────────
function mutateWorkerSource(mutRoot, name, replacements) {
  const dir = path.join(mutRoot, `worker-mutant-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, "avatar-worker-v2.mjs");
  let source = fs.readFileSync(WORKER_PATH, "utf8");
  for (const { from, to } of replacements) {
    assert(source.includes(from), `mutation ${name}: source snippet not found: ${from.slice(0, 80)}`);
    source = source.replaceAll(from, to);
  }
  fs.writeFileSync(target, source, "utf8");
  return { dir, target };
}

function mutateServiceTree(mutRoot, name, appReplacements) {
  const dir = path.join(mutRoot, `src-mutant-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, "src"), path.join(dir, "src"), { recursive: true });
  const serviceFile = path.join(dir, "src", "app", "avatar-service.ts");
  let source = fs.readFileSync(serviceFile, "utf8");
  for (const { from, to } of appReplacements) {
    assert(source.includes(from), `mutation ${name}: service snippet not found: ${from.slice(0, 80)}`);
    source = source.replaceAll(from, to);
  }
  fs.writeFileSync(serviceFile, source, "utf8");
  return {
    dir, servicePath: serviceFile,
    storagePath: path.join(dir, "src", "storage", "sqlite-storage.ts"),
    enginePath: path.join(dir, "src", "domain", "engine.ts"),
  };
}

export async function runSelfTest(options = {}) {
  const parallelRoot = options.workRoot ?? os.tmpdir();
  const sandbox = fs.mkdtempSync(path.join(parallelRoot, "sf-sec-t14-selftest-"));
  const report = { code: "SEC-T14-SELFTEST", ok: false, baseline: null, mutations: [], error: null };
  try {
    // Control group: unmutated implementation must pass the full matrix.
    const baseline = await runSecT14({ workRoot: sandbox });
    report.baseline = { ok: baseline.ok, total: baseline.total, passed: baseline.passed, failed: baseline.failed };
    if (!baseline.ok) {
      report.error = "baseline failed; mutation self-test cannot be judged";
      report.baseline.failedTests = baseline.tests.filter((t) => !t.ok).map((t) => ({ name: t.name, error: t.error }));
      return report;
    }
    const baseWorker = await import(pathToFileURL(WORKER_PATH).href);

    // Mutant 1: unknown inspection result is forced to dead in the lease decision.
    {
      const mut = mutateWorkerSource(sandbox, "unknown-as-dead", [{
        from: '  if (raw.state === "unknown") return { state: "unknown", reason: String(raw.reason ?? "query_error") };',
        to: '  if (raw.state === "unknown") return { state: "dead" };',
      }]);
      const mutant = await import(pathToFileURL(mut.target).href);
      let red = false;
      let detail = "scenario unexpectedly stayed green";
      try {
        await scenarioUnknownFailClosed(mutant, path.join(sandbox, "mut-unknown-run"));
      } catch (err) {
        red = true;
        detail = String(err?.message ?? err).slice(0, 260);
      }
      // Sanity: the same scenario stays green on the baseline module.
      let baselineGreen = true;
      try { await scenarioUnknownFailClosed(baseWorker, path.join(sandbox, "baseline-unknown-run")); } catch { baselineGreen = false; }
      report.mutations.push({
        name: "unknown-as-dead (worker)", red: red && baselineGreen, baselineGreen,
        expected: "unknown treated as dead -> health lease taken over -> assertion turns red",
        detail,
      });
    }

    // Mutant 2: heartbeat TTL check removed (dead holders preempted immediately).
    {
      const mut = mutateWorkerSource(sandbox, "no-ttl", [{
        from: "if (ageMs < ttlMs) {",
        to: "if (false && ageMs < ttlMs) {",
      }]);
      const mutant = await import(pathToFileURL(mut.target).href);
      let red = false;
      let detail = "scenario unexpectedly stayed green";
      try {
        await scenarioDeadButTtlNotElapsed(mutant, path.join(sandbox, "mut-ttl-run"));
      } catch (err) {
        red = true;
        detail = String(err?.message ?? err).slice(0, 260);
      }
      let baselineGreen = true;
      try { await scenarioDeadButTtlNotElapsed(baseWorker, path.join(sandbox, "baseline-ttl-run")); } catch { baselineGreen = false; }
      report.mutations.push({
        name: "heartbeat-ttl-check-removed (worker)", red: red && baselineGreen, baselineGreen,
        expected: "TTL check removed -> fresh-heartbeat dead lease preempted -> assertion turns red",
        detail,
      });
    }

    // Mutant 3: live-process check removed (alive owner preempted).
    {
      const mut = mutateWorkerSource(sandbox, "no-live-check", [{
        from: 'if (ownerObs.status === "alive" || childObs.status === "alive") {',
        to: 'if (false && (ownerObs.status === "alive" || childObs.status === "alive")) {',
      }]);
      const mutant = await import(pathToFileURL(mut.target).href);
      let red = false;
      let detail = "scenario unexpectedly stayed green";
      try {
        await scenarioLiveOwnerNeverPreempted(mutant, path.join(sandbox, "mut-live-run"));
      } catch (err) {
        red = true;
        detail = String(err?.message ?? err).slice(0, 260);
      }
      let baselineGreen = true;
      try { await scenarioLiveOwnerNeverPreempted(baseWorker, path.join(sandbox, "baseline-live-run")); } catch { baselineGreen = false; }
      report.mutations.push({
        name: "live-process-check-removed (worker)", red: red && baselineGreen, baselineGreen,
        expected: "live check removed -> live owner preempted after TTL -> assertion turns red",
        detail,
      });
    }

    // Mutant 4: host fencingEpoch comparison removed from recordWorkerFinal.
    {
      const mut = mutateServiceTree(sandbox, "no-epoch", [{
        from: "const epochOk = !endpointRetired && jobEpoch !== null && jobEpoch === endpointEpoch",
        to: "const epochOk = true || (!endpointRetired && jobEpoch !== null && jobEpoch === endpointEpoch)",
      }]);
      const mutantModules = await loadModules({
        servicePath: mut.servicePath, storagePath: mut.storagePath, enginePath: mut.enginePath,
      });
      const mutCtx = createHostContext(mutantModules, path.join(sandbox, "mut-epoch-run"));
      let red = false;
      let detail = "scenario unexpectedly stayed green";
      try {
        const rig = await mutCtx.makeRig("epoch-mutant");
        const job = await dispatchSent(rig, "epoch mutant job");
        const claim = rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "worker-mut" });
        assert(claim.ok === true, "mutant claim must succeed");
        const epoch = Number(claim.data.endpoint.fencingEpoch);
        await scenarioStaleEpochFinalRejected(rig, job, 1, epoch - 1);
      } catch (err) {
        red = true;
        detail = String(err?.message ?? err).slice(0, 260);
      } finally {
        mutCtx.close();
      }
      // Baseline control for the same scenario.
      const baseCtx = createHostContext(await loadModules(), path.join(sandbox, "baseline-epoch-run"));
      let baselineGreen = true;
      try {
        const rig = await baseCtx.makeRig("epoch-baseline");
        const job = await dispatchSent(rig, "epoch baseline job");
        const claim = rig.service.claimJob(job, { fencingToken: 1, leaseOwner: "worker-base" });
        assert(claim.ok === true, "baseline claim must succeed");
        const epoch = Number(claim.data.endpoint.fencingEpoch);
        await scenarioStaleEpochFinalRejected(rig, job, 1, epoch - 1);
      } catch {
        baselineGreen = false;
      } finally {
        baseCtx.close();
      }
      report.mutations.push({
        name: "fencing-epoch-comparison-removed (host)", red: red && baselineGreen, baselineGreen,
        expected: "epoch comparison removed -> stale-epoch late final accepted -> assertion turns red",
        detail,
      });
    }

    report.ok = report.baseline.ok === true
      && report.mutations.length >= 3
      && report.mutations.every((m) => m.red === true);
    return report;
  } catch (err) {
    report.error = String(err?.stack ?? err).slice(0, 1500);
    return report;
  } finally {
    try { fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch { /* ignore */ }
  }
}

// ── CLI ───────────────────────────────────────────────────────────────────────────────────────
function canonicalScriptPath(target) {
  try { return fs.realpathSync.native(target).toLowerCase(); } catch { return path.resolve(target).toLowerCase(); }
}
const isCli = (() => {
  if (!process.argv[1]) return false;
  try { return canonicalScriptPath(fileURLToPath(import.meta.url)) === canonicalScriptPath(process.argv[1]); } catch { return false; }
})();
if (isCli) {
  const args = process.argv.slice(2);
  const selfTest = args.includes("--self-test");
  if (selfTest) {
    const res = await runSelfTest();
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    process.exitCode = res.ok ? 0 : 1;
  } else {
    const res = await runSecT14();
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    process.exitCode = res.ok ? 0 : 1;
  }
}
