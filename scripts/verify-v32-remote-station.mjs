#!/usr/bin/env node
/**
 * v3.2 Remote Station end-to-end verification (`scripts/verify-v32-remote-station.mjs`).
 *
 * Imports ONLY the built `lib/index.js` runtime and uses isolated os.tmpdir() databases / fake
 * in-memory transports. NEVER invokes real SSH or any remote machine.
 *
 *  T1  Fresh control schema v15 + schema_edition v3.2-unified + 0015 tables/columns + reopen.
 *  T2  /stations HTTP: owner-only gates, validation/defaults, PATCH/DELETE conflicts, history
 *      retention, probe/initialize response shapes, PATCH /bots/:id/runtime-node (+ legacy rename),
 *      missing-service 503.
 *  T3  StationProvisioner with FakeTransport: offline/needs_init/ready/incompatible/discovery,
 *      no remote writes during probe, R1 patch content + single-quote escape, worker asset hash,
 *      idempotent second initialize (identical payload), honest ready (stale heartbeat rejected),
 *      failure cases (workDir non-empty/foreign/profile occupied/credentials missing).
 *  T4  StationRelay with FakeTransport + real engine: full state progression, duplicate polls only
 *      one reply, ACK-failure retries only ACK, failed outbox never inserts a reply, submit timeout
 *      keeps queued + retries same taskId, pre-existing remote outbox recovery, stored-result
 *      recovery, chunked artifact download + sha256, traversal rejection, bad-sha localError while
 *      reply still delivered, dispose mid-flight writes nothing, concurrent poll single-flight.
 *  T5  Dispatcher + Relay integration: remote binding -> queued task (no SSH in dispatch), receipt
 *      targets carry taskId/nodeId/remoteState, replay does not duplicate/redirect, relay completes
 *      -> delivered/replied once; local BOT regression (NO_BOUND_SESSION, no station task); disabled
 *      node fails without local fallback; mixed local+remote receipt merge keeps both targets.
 *  T6  Runs the standalone `scripts/verify-v32-station-worker.mjs` worker suite once (timeout 240s, no retry).
 *  T7  Unit checks: versions, R1 patch, prompt builder cap/attachments/no dataUrl, OpenSSH argv/env,
 *      invalid target / missing ssh errors.
 *  T8  File-staged transport with injected fake ssh/scp spawn: large enqueue prompt (>64 KiB)
 *      travels only inside the uploaded temp request file; main ssh stdin is tiny {inputPath};
 *      scp argv/env/path validation; remote temp file deleted by loader; timeout triggers
 *      bounded best-effort cleanup; cleanup failure keeps original error; scp auth failure stops
 *      before main ssh. No real OpenSSH/remote calls.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { versions } from "./lib/migration-manifest-check.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const currentWorkerVersion = (() => {
  try {
    const src = readFileSync(join(PLUGIN_DIR, "lib", "station-worker.mjs"), "utf8");
    const m = /WORKER_VERSION\s*=\s*["']([^"']+)["']/.exec(src);
    return m && m[1] ? m[1] : "1.1.0";
  } catch {
    return "1.1.0";
  }
})();
const {
  applyForTest,
  createPanelRequestHandler,
  buildStationProfilePatch,
  nodeVersionSatisfies,
  dshVersionSatisfies,
  STATION_PROMPT_MAX_BYTES,
  buildStationTaskPrompt,
  buildOpenSshArgs,
  buildOpenSshEnv,
  buildStationBootstrapEncodedCommand,
  buildStationScpArgs,
  buildStationTempQueryEncodedCommand,
  buildStationDeleteEncodedCommand,
  getStationBootstrapLoaderText,
  getStationRemoteScript,
  validateRemoteTempDir,
  isStationRemoteRequestPath,
  createOpenSshTransport,
  aggregateSteeringDeliveryStatus,
  SqliteStorage,
} = hostMod;

const results = [];
let assertionCount = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, ok: false, ms: Date.now() - t0, err });
    console.log(`  ✗ ${name} (${Date.now() - t0}ms)`);
    console.error(err && err.stack ? err.stack : err);
  }
}
function eq(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.equal(actual, expected);
  else assert.equal(actual, expected, msg);
}
function ok(value, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.ok(value);
  else assert.ok(value, msg);
}
function deep(actual, expected, msg) {
  assertionCount += 1;
  if (msg === undefined) assert.deepEqual(actual, expected);
  else assert.deepEqual(actual, expected, msg);
}
function expectOk(res, label) {
  ok(res && res.ok === true, `${label}: expected ok, got ${res && res.code}: ${res && res.message}`);
  return res && res.data;
}
function expectErr(res, code, label) {
  ok(res && res.ok === false, `${label}: expected failure ${code}, got ok=${res && res.ok}`);
  eq(res && res.code, code, `${label}: error code (message=${res && res.message})`);
  return res;
}

const tempDirs = [];
function makeDir(label) {
  const dir = mkdtempSync(join(tmpdir(), `sf-v32-station-${label}-`));
  tempDirs.push(dir);
  return dir;
}
function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* ignore transient Windows handle release */
  }
}
function createMockHost() {
  const ctx = {
    get() {
      return undefined;
    },
    on() {
      return () => {};
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  };
  return { ctx };
}
function makeRuntime(label) {
  const dir = makeDir(label);
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  return { dir, host, handle, engine: handle.engine };
}
function disposeRuntime(rt) {
  try {
    rt.handle.dispose();
  } catch {
    /* ignore */
  }
}

function withRawDb(dir, fn) {
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    return fn(db);
  } finally {
    db.close();
  }
}
function countRows(dir, sql, ...params) {
  return Number(withRawDb(dir, (db) => db.prepare(sql).get(...params)?.n ?? 0));
}
const roomMessageCount = (rt, roomId) =>
  countRows(rt.dir, "SELECT count(*) AS n FROM sf_room_messages WHERE room_id = ?", roomId);
const stationTaskCount = (rt, messageId) =>
  countRows(rt.dir, "SELECT count(*) AS n FROM sf_station_tasks WHERE room_message_id = ?", messageId);
const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

// ── HTTP helpers ───────────────────────────────────────────────────────────────
const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };
async function rawApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) {
      statusCode = code;
    },
    end(chunk) {
      raw = String(chunk ?? "");
    },
  };
  await handler(req, res, peer);
  return { statusCode, json: JSON.parse(raw) };
}
async function callApi(handle, method, path, body, peer = OWNER_PEER) {
  return await rawApi(handle.panelHandler, method, `/superfish/api${path}`, body, peer);
}
const apiData = (r, label) => {
  ok(r.json && r.json.ok === true, `${label}: expected envelope ok=true, got ${r.statusCode} ${JSON.stringify(r.json?.error)}`);
  return r.json.data;
};
const apiError = (r, status, code, label) => {
  eq(r.statusCode, status, `${label}: HTTP status`);
  eq(r.json?.ok, false, `${label}: envelope ok=false`);
  eq(r.json?.error?.code, code, `${label}: error code (${JSON.stringify(r.json?.error)})`);
};

// ── Engine seed helpers ────────────────────────────────────────────────────────
function nodeInput(name, extra = {}) {
  return { name, host: "100.64.0.10", sshUser: "tester", ...extra };
}
function seedNode(engine, name, extra = {}) {
  return expectOk(engine.createRuntimeNode(nodeInput(name, extra), "owner"), "create runtime node");
}
function seedBot(engine, name, extra = {}) {
  return expectOk(
    engine.createBot({ name, whenText: "推进组测试角色", expectedText: "给出明确答复", avoidText: "不要越权", ...extra }, "owner"),
    "create bot",
  );
}
function seedRoomFixture(engine, tag) {
  const proj = expectOk(engine.createProject({ name: `驻点项目-${tag}`, type: "code" }, "owner"), "create project");
  const bot = seedBot(engine, `驻点BOT-${tag}`);
  const sess = expectOk(
    engine.upsertSession({ host: "dsh", sessionId: `host-${bot.botId}-${tag}`, botId: bot.botId, projectId: proj.projectId, title: `驻点成员会话-${tag}` }),
    "create member session",
  );
  const mem = expectOk(
    engine.assignProjectRole({
      projectKey: proj.key,
      botId: bot.botId,
      role: "worker",
      sessionTitle: sess.title,
      sessionUid: sess.sessionUid,
      assignedBy: "owner",
    }),
    "assign project member role",
  );
  const room = expectOk(engine.createRoom(proj.projectId, `驻点房间-${tag}`, "", "owner"), "create room");
  return { proj, bot, room, sess, mem };
}
function postSourceMessage(engine, roomId, body, extra = {}) {
  return expectOk(
    engine.postRoomMessage({
      roomId,
      actor: "owner",
      kind: "decision",
      body,
      mentions: ["none"],
      deliveryStatus: "recorded",
      dispatch: false,
      ...extra,
    }),
    "post source room message",
  );
}
function createTaskFor(engine, fx, extra = {}) {
  const msg = extra.msg ?? fx.msg;
  return expectOk(
    engine.createStationTaskIfAbsent({
      nodeId: fx.node.nodeId,
      botId: fx.bot.botId,
      projectId: fx.proj.projectId,
      roomId: fx.room.roomId,
      roomMessageId: msg.messageId,
      membershipId: fx.mem.membershipId,
      threadId: msg.threadId || msg.messageId,
      hopCount: 0,
      promptText: "请完成驻点测试任务并给出最终答复",
      payload: { role: "worker" },
      ...extra,
    }),
    "create station task",
  );
}
function attachQueuedReceipt(engine, msg, bot, node, taskId, membershipId) {
  if (!membershipId) {
    const tr = engine.getStationTask(taskId);
    membershipId = tr && tr.ok === true ? (tr.data.membershipId ?? "") : "";
  }
  return expectOk(
    engine.updateRoomMessageDelivery(msg.messageId, "queued", {
      senderOrigin: "human_owner",
      targets: [
        {
          membershipId,
          botId: bot.botId,
          botName: bot.name,
          role: "worker",
          hostSessionId: null,
          autoSpawned: false,
          status: "queued",
          taskId,
          nodeId: node.nodeId,
          nodeName: node.name,
          remoteState: "queued",
        },
      ],
      threadId: msg.threadId || msg.messageId,
      hopCount: 0,
      nextHop: 1,
      dispatchedAt: new Date().toISOString(),
      reason: null,
    }),
    "attach queued receipt",
  );
}
const getTask = (engine, taskId) => expectOk(engine.getStationTask(taskId), "getStationTask");
const getMsg = (engine, messageId) => expectOk(engine.getRoomMessage(messageId), "getRoomMessage");
const getNode = (engine, nodeId) => expectOk(engine.getRuntimeNode(nodeId), "getRuntimeNode");
function targetsOf(msg) {
  const t = msg?.deliveryDetail?.targets;
  return Array.isArray(t) ? t : [];
}

// ── Fake transport & probe raw data ────────────────────────────────────────────
function makeFakeTransport() {
  const calls = [];
  const handlers = new Map();
  return {
    calls,
    handlers,
    on(op, fn) {
      handlers.set(op, fn);
    },
    async call(call) {
      calls.push(call);
      const h = handlers.get(call.op);
      if (!h) return { ok: false, code: "REMOTE_SCRIPT_ERROR", message: `no fake handler for ${call.op}` };
      const r = await h(call.payload ?? {}, call);
      if (r && r.ok === true) return { ok: true, op: call.op, data: r.data ?? {} };
      return r ?? { ok: false, code: "REMOTE_SCRIPT_ERROR", message: "fake handler returned nothing" };
    },
  };
}
function makeProbeRaw(opts = {}) {
  const workDir = opts.workDir;
  const userProfile = opts.userProfile ?? "C:\\Users\\tester";
  const nodeExe = opts.nodeExe ?? "D:\\app\\tools\\node-v24.24.0-win-x64\\node.exe";
  const nodeVersion = opts.nodeVersion ?? "v24.24.0";
  const dshEntry = opts.dshEntry ?? "D:\\app\\deepseek-harness\\apps\\cli\\lib\\bin.js";
  const dshVersion = opts.dshVersion ?? "0.3.0-rc.4";
  const selected = {
    nodeExe,
    nodeVersion,
    nodeSatisfies: nodeExe ? nodeVersionSatisfies(nodeVersion) : false,
    dshEntry,
    dshVersion,
    dshSatisfies: dshEntry ? dshVersionSatisfies(dshVersion) : false,
    ...(opts.selectedOverride ?? {}),
  };
  return {
    os: {
      isWindows: opts.isWindows !== false,
      name: opts.isWindows === false ? "Linux" : "Windows_NT",
      version: opts.isWindows === false ? "Linux 6.8" : "Microsoft Windows NT 10.0.26300.0",
      is64Bit: true,
      psVersion: "5.1.26100.0",
    },
    user: { name: "tester", userProfile, home: userProfile },
    workDir: {
      path: workDir,
      exists: false,
      isReparse: false,
      isFile: false,
      configExists: false,
      configValid: false,
      configNodeId: "",
      nonEmpty: false,
      parentExists: true,
      ...(opts.workDirState ?? {}),
    },
    profile: {
      path: `${workDir}\\home\\profiles\\superfish-station`,
      exists: false,
      hasPackageJson: false,
      managed: false,
      patchExists: false,
      ...(opts.profileState ?? {}),
    },
    credentials: {
      path: `${userProfile}\\.dsh\\.credentials.yaml`,
      exists: opts.credentialsExists !== false,
      sizeBytes: 123,
    },
    nodeCandidates: [
      { path: "C:\\Program Files\\nodejs\\node.exe", version: "v24.19.0", satisfies: false, source: "path" },
      { path: nodeExe, version: nodeVersion, satisfies: selected.nodeSatisfies, source: "tools-dir" },
    ].filter((c) => c.path),
    dshCandidates: [{ entry: dshEntry, version: dshVersion, satisfies: selected.dshSatisfies, source: "sibling-scan", nodePath: nodeExe }].filter(
      (c) => c.entry,
    ),
    selected,
    worker: {
      exists: false,
      alive: false,
      pid: 0,
      pidAlive: false,
      heartbeatAt: null,
      stale: true,
      version: "",
      state: null,
      ...(opts.workerState ?? {}),
    },
  };
}
function readyProbeRaw(opts) {
  const { workDir, nodeId, workDirState = {}, profileState = {}, workerState = {}, ...rest } = opts;
  return makeProbeRaw({
    workDir,
    ...rest,
    workDirState: { exists: true, nonEmpty: true, configExists: true, configValid: true, configNodeId: nodeId, ...workDirState },
    profileState: { exists: true, hasPackageJson: true, managed: true, patchExists: true, ...profileState },
    workerState: {
      exists: true,
      alive: true,
      pid: 4242,
      pidAlive: true,
      stale: false,
      version: "1.0.0",
      heartbeatAt: new Date().toISOString(),
      ...workerState,
    },
  });
}
function readyInitData(overrides = {}) {
  return {
    ready: true,
    changed: true,
    steps: [
      { name: "directories", status: "ok", detail: "dirs created=12" },
      { name: "config", status: "ok", detail: "station/config.json written" },
      { name: "worker", status: "ok", detail: "worker started hidden pid=4242; fresh heartbeat observed" },
    ],
    worker: {
      alive: true,
      pid: 4242,
      pidAlive: true,
      heartbeatAt: new Date().toISOString(),
      stale: false,
      version: "1.0.0",
    },
    ...overrides,
  };
}
function outboxCompleted(nodeId, task, replyText, extra = {}) {
  const now = new Date().toISOString();
  return {
    protocol: 1,
    taskId: task.taskId,
    nodeId,
    botId: task.botId,
    status: "completed",
    replyText,
    artifacts: [],
    startedAt: now,
    finishedAt: now,
    workerVersion: "1.0.0",
    sessionId: "sess-remote-1",
    ...extra,
  };
}
function logTail(stdout, lines = 12) {
  const arr = String(stdout || "").trim().split(/\r?\n/);
  return arr.slice(-lines).join("\n");
}

// ── T1: migration/schema sanity ────────────────────────────────────────────────
await test("T1. fresh control schema v23 + schema_edition v3.2-unified + membership runtime column/index + reopen", () => {
  const dir = makeDir("t1-schema");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const h = st.getMigrationHealth();
    eq(h.control.version, versions.control, "control schema at reviewed ceiling");
    eq(String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified");
    const tables = st.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sf_runtime_nodes','sf_station_tasks') ORDER BY name")
      .all()
      .map((r) => r.name);
    deep(tables, ["sf_runtime_nodes", "sf_station_tasks"]);
    const botCols = st.controlDb.prepare("PRAGMA table_info(sf_bots)").all().map((c) => c.name);
    ok(botCols.includes("runtime_node_id"), "sf_bots.runtime_node_id column exists");
    const memCols = st.controlDb.prepare("PRAGMA table_info(sf_project_memberships)").all().map((c) => c.name);
    ok(memCols.includes("runtime_node_id"), "sf_project_memberships.runtime_node_id column exists");
    const idxNames = new Set(st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => String(r.name)));
    ok(idxNames.has("idx_sf_project_memberships_runtime_node"), "membership runtime partial index exists");
    ok(idxNames.has("uq_sf_station_tasks_room_membership"), "room+membership unique index exists");
    ok(idxNames.has("uq_sf_station_tasks_room_bot_legacy"), "legacy partial index exists");
    ok(!idxNames.has("uq_sf_station_tasks_room_bot"), "old room+bot unique index removed");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 ledger row once");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 16").get()?.n ?? 0), 1, "0016 ledger row once");
    // Mutation self-check: bad transport value must be rejected by the CHECK constraint.
    let threw = false;
    try {
      st.controlDb
        .prepare(
          "INSERT INTO sf_runtime_nodes (node_id,name,transport,host,ssh_user,port,work_dir,created_at,updated_at) VALUES ('x','x','telnet','h','u',22,'w','t','t')",
        )
        .run();
    } catch {
      threw = true;
    }
    ok(threw, "CHECK transport='ssh' rejects bad transport (failable assertion)");
  } finally {
    st.close();
  }
  const st2 = SqliteStorage.open({ dataDir: dir });
  try {
    eq(st2.getMigrationHealth().control.version, versions.control, "reopen stays at reviewed ceiling");
  } finally {
    st2.close();
  }
});

// ── T2: /stations routes + runtime-node route ──────────────────────────────────
await test("T2. /stations owner-only CRUD/validation, probe/initialize HTTP, runtime-node route, conflicts, history, 503", async () => {
  const rt = makeRuntime("t2-routes");
  const { engine, handle } = rt;
  try {
    // guest gate
    apiError(await callApi(handle, "GET", "/stations", undefined, GUEST_PEER), 403, "OWNER_REQUIRED", "guest GET /stations");
    apiError(
      await callApi(handle, "POST", "/stations", { name: "越权驻点", host: "100.64.0.10", sshUser: "tester" }, GUEST_PEER),
      403,
      "OWNER_REQUIRED",
      "guest POST /stations",
    );

    // create + defaults
    const createdRes = await callApi(handle, "POST", "/stations", { name: "路由驻点", host: "100.64.0.20", sshUser: "tester" });
    eq(createdRes.statusCode, 201, "POST /stations -> 201");
    const node = apiData(createdRes, "POST /stations");
    ok(String(node.nodeId).startsWith("stn_"), "nodeId prefix stn_");
    eq(node.port, 22);
    eq(node.workDir, "D:\\app\\superfish-remote");
    eq(node.profile, "superfish-station");
    eq(node.enabled, true);
    eq(node.nodeExe, "");
    eq(node.dshEntry, "");
    eq(node.pendingTaskCount, 0);
    eq(node.runningTaskCount, 0);
    eq(node.activeTaskCount, 0);
    eq(node.boundMembershipCount, 0);
    eq(node.lastError, null);
    eq(node.lastProbeStatus, "unknown");
    const nodeId = node.nodeId;

    // invalid create inputs (400) + duplicate name (409)
    apiError(await callApi(handle, "POST", "/stations", { name: "坏主机", host: "-oProxyCommand=calc", sshUser: "tester" }), 400, "INVALID_STATION_HOST", "bad host");
    apiError(await callApi(handle, "POST", "/stations", { name: "坏账号", host: "100.64.0.10", sshUser: "bad user" }), 400, "INVALID_STATION_SSH_USER", "bad user");
    apiError(await callApi(handle, "POST", "/stations", { name: "坏端口", host: "100.64.0.10", sshUser: "tester", port: 0 }), 400, "INVALID_STATION_PORT", "bad port");
    apiError(await callApi(handle, "POST", "/stations", { name: "坏目录", host: "100.64.0.10", sshUser: "tester", workDir: "C:\\" }), 400, "INVALID_STATION_WORK_DIR", "drive root workDir");
    apiError(await callApi(handle, "POST", "/stations", { name: "系统目录", host: "100.64.0.10", sshUser: "tester", workDir: "C:\\Windows\\Temp" }), 400, "INVALID_STATION_WORK_DIR", "system workDir");
    apiError(await callApi(handle, "POST", "/stations", { name: "穿越", host: "100.64.0.10", sshUser: "tester", workDir: "D:\\a\\..\\b" }), 400, "INVALID_STATION_WORK_DIR", "dotdot workDir");
    apiError(await callApi(handle, "POST", "/stations", { name: "路由驻点", host: "100.64.0.11", sshUser: "tester" }), 409, "STATION_NAME_CONFLICT", "duplicate name");

    const list = apiData(await callApi(handle, "GET", "/stations"), "GET /stations");
    ok(Array.isArray(list) && list.length === 1 && list[0].nodeId === nodeId, "GET /stations returns StationView[]");

    // PATCH whitelist + name/enabled toggles
    apiError(await callApi(handle, "PATCH", `/stations/${nodeId}`, { lastProbeStatus: "ready" }), 400, "FIELD_NOT_ALLOWED", "probe field not patchable");
    apiError(await callApi(handle, "PATCH", "/stations/stn_missing", { name: "x" }), 404, "RUNTIME_NODE_NOT_FOUND", "PATCH missing station");
    apiError(await callApi(handle, "GET", "/stations/stn_missing/tasks"), 404, "RUNTIME_NODE_NOT_FOUND", "GET missing tasks");

    // v3.3 membership-scoped runtime-node endpoint; old BOT-level route removed
    const routeFx = seedRoomFixture(engine, "route-bind");
    const bot = routeFx.bot;
    const membershipId = routeFx.mem.membershipId;
    const projectKey = routeFx.proj.key;
    const memberPath = `/projects/${projectKey}/memberships/${membershipId}/runtime-node`;
    const beforeBot = expectOk(engine.getBotDetail(bot.botId), "get bot before");
    let r = await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId });
    eq(r.statusCode, 404, "removed BOT-level PATCH /bots/:id/runtime-node is 404");
    eq(r.json?.ok, false, "removed BOT-level runtime route not ok");
    apiError(await callApi(handle, "PATCH", memberPath, { nodeId }, GUEST_PEER), 403, "OWNER_REQUIRED", "guest membership runtime PATCH");
    apiError(await callApi(handle, "PATCH", memberPath, {}), 400, "INVALID_RUNTIME_NODE_ID", "missing nodeId body");
    apiError(await callApi(handle, "PATCH", memberPath, { nodeId: 123 }), 400, "INVALID_RUNTIME_NODE_ID", "non-string nodeId");
    apiError(await callApi(handle, "PATCH", `/projects/${projectKey}/memberships/pmb_missing/runtime-node`, { nodeId }), 404, "MEMBERSHIP_NOT_FOUND", "missing membership runtime PATCH");
    const otherFx = seedRoomFixture(engine, "route-other");
    apiError(await callApi(handle, "PATCH", `/projects/${projectKey}/memberships/${otherFx.mem.membershipId}/runtime-node`, { nodeId }), 404, "MEMBERSHIP_NOT_FOUND", "cross-project membership runtime PATCH 404");

    r = await callApi(handle, "PATCH", memberPath, { nodeId });
    eq(r.statusCode, 200, "PATCH membership runtime-node 200");
    let d = apiData(r, "bind membership runtime node");
    eq(d.membership.membershipId, membershipId);
    eq(d.membership.runtimeNodeId, nodeId);
    eq(d.membership.runtimeNodeName, "路由驻点");
    eq(d.previousNodeId, null);
    eq(d.changed, true);
    eq(d.membership.botId, bot.botId);
    let afterBot = expectOk(engine.getBotDetail(bot.botId));
    eq(afterBot.name, beforeBot.name, "runtime change does not rename bot");
    eq(afterBot.activeVersion, beforeBot.activeVersion, "runtime change does not bump version");
    eq(afterBot.runtimeNodeId, null, "BOT detail does not expose membership runtime binding");
    eq(afterBot.runtimeNodeName, null, "BOT detail runtimeNodeName stays null");
    const detailAfterBind = apiData(await callApi(handle, "GET", `/projects/${projectKey}`), "GET project detail after bind");
    const detailMember = (detailAfterBind.memberships ?? []).find((m) => m.membershipId === membershipId);
    eq(detailMember?.runtimeNodeId, nodeId, "GET /projects/:key membership includes runtimeNodeId");
    eq(detailMember?.runtimeNodeName, "路由驻点", "GET /projects/:key membership includes runtimeNodeName");
    let stationList = apiData(await callApi(handle, "GET", "/stations"), "GET stations with bound membership");
    eq(stationList.find((n) => n.nodeId === nodeId)?.boundMembershipCount, 1, "StationView boundMembershipCount counts active bound membership");
    r = await callApi(handle, "PATCH", memberPath, { nodeId });
    d = apiData(r, "same runtime node no-op");
    eq(d.changed, false);
    eq(d.previousNodeId, nodeId);
    apiError(await callApi(handle, "PATCH", memberPath, { nodeId: "stn_missing" }), 404, "RUNTIME_NODE_NOT_FOUND", "missing runtime node");
    r = await callApi(handle, "PATCH", `/stations/${nodeId}`, { enabled: false });
    eq(apiData(r, "disable station").enabled, false);
    apiError(await callApi(handle, "PATCH", memberPath, { nodeId }), 409, "RUNTIME_NODE_DISABLED", "bind disabled node");
    r = await callApi(handle, "PATCH", `/stations/${nodeId}`, { enabled: true });
    eq(apiData(r, "enable station").enabled, true);
    r = await callApi(handle, "PATCH", memberPath, { nodeId: null });
    d = apiData(r, "unbind membership runtime node");
    eq(d.membership.runtimeNodeId, null);
    eq(d.previousNodeId, nodeId);
    eq(d.changed, true);
    stationList = apiData(await callApi(handle, "GET", "/stations"), "GET stations after unbind");
    eq(stationList.find((n) => n.nodeId === nodeId)?.boundMembershipCount, 0, "StationView boundMembershipCount returns 0 after unbind");
    // legacy PATCH /bots/:id rename still works; deprecated BOT runtime fields stay null
    r = await callApi(handle, "PATCH", `/bots/${bot.botId}`, { name: "旧改名仍工作" });
    d = apiData(r, "legacy rename");
    eq(d.name, "旧改名仍工作");
    eq(d.previousName, beforeBot.name);
    eq(d.changed, true);
    eq(d.activeVersion, beforeBot.activeVersion, "rename does not bump version");
    eq(d.runtimeNodeId, null, "rename BOT runtimeNodeId deprecated null");
    eq(expectOk(engine.getBotDetail(bot.botId)).name, "旧改名仍工作");

    // probe HTTP: offline is a normal 200 structured outcome, never 500
    const fake = makeFakeTransport();
    handle.stationProvisioner.setTransport(fake);
    handle.stationRelay.setTransport(fake);
    fake.on("probe", () => ({ ok: false, code: "SSH_CONNECT_TIMEOUT", message: "连接远端 SSH 超时：请检查地址、端口与网络（如 Tailscale）。" }));
    r = await callApi(handle, "POST", `/stations/${nodeId}/probe`, {});
    eq(r.statusCode, 200, "offline probe HTTP 200");
    d = apiData(r, "offline probe");
    eq(d.status, "offline");
    eq(d.code, "SSH_CONNECT_TIMEOUT");
    ok(typeof d.detail === "string" && d.detail.includes("超时"));
    ok(d.station && d.station.lastProbeStatus === "offline", "probe result persisted on station");
    ok(d.station && typeof d.station.lastProbeAt === "string");
    eq(fake.calls.length, 1);
    eq(fake.calls[0].op, "probe");

    // initialize HTTP with fake: needs_init probe -> ready initialization response shape
    const current = getNode(engine, nodeId);
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: current.workDir, userProfile: "C:\\Users\\tester" }) }));
    fake.on("initialize", () => ({ ok: true, data: readyInitData() }));
    r = await callApi(handle, "POST", `/stations/${nodeId}/initialize`, {});
    eq(r.statusCode, 200, "initialize HTTP 200");
    d = apiData(r, "initialize HTTP");
    eq(d.ready, true);
    eq(d.changed, true);
    ok(Array.isArray(d.steps) && d.steps.length >= 3);
    ok(d.station && d.station.nodeId === nodeId && d.station.lastProbeStatus === "ready", "initialize response carries updated station");
    ok(d.station && typeof d.station.lastInitAt === "string", "lastInitAt recorded on ready init");
    const afterInit = getNode(engine, nodeId);
    ok(afterInit.nodeExe.length > 0 && afterInit.dshEntry.length > 0, "auto-discovered nodeExe/dshEntry persisted");
    eq(afterInit.dshHome, `${afterInit.workDir}\\home`);

    // active tasks block locating PATCH; name still allowed; DELETE conflicts; history retained
    const fx = seedRoomFixture(engine, "r2");
    const msg = postSourceMessage(engine, fx.room.roomId, "路由冲突消息");
    const task = createTaskFor(engine, { ...fx, node: afterInit, msg }).task;
    attachQueuedReceipt(engine, msg, fx.bot, afterInit, task.taskId);
    apiError(await callApi(handle, "PATCH", `/stations/${nodeId}`, { host: "100.64.0.21" }), 409, "STATION_HAS_ACTIVE_TASKS", "locating edit with active task");
    r = await callApi(handle, "PATCH", `/stations/${nodeId}`, { name: "路由驻点改" });
    eq(apiData(r, "rename station with active task").name, "路由驻点改");
    r = await callApi(handle, "GET", `/stations/${nodeId}/tasks?limit=10`);
    const tasksUi = apiData(r, "GET tasks");
    ok(Array.isArray(tasksUi) && tasksUi.length === 1 && tasksUi[0].taskId === task.taskId, "tasks list returned");
    eq(tasksUi[0].promptText, "", "promptText not leaked to UI tasks list");
    eq(tasksUi[0].botName, fx.bot.name, "botName alias for UI");
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "STATION_HAS_ACTIVE_TASKS", "delete with active task");
    r = await callApi(handle, "PATCH", `/projects/${fx.proj.key}/memberships/${fx.mem.membershipId}/runtime-node`, { nodeId });
    eq(apiData(r, "bind membership for delete conflict").membership.runtimeNodeId, nodeId);
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "RUNTIME_NODE_IN_USE", "delete with bound active membership");
    r = await callApi(handle, "PATCH", `/projects/${fx.proj.key}/memberships/${fx.mem.membershipId}/runtime-node`, { nodeId: null });
    eq(apiData(r, "unbind membership for delete").membership.runtimeNodeId, null);
    // still active task -> conflict
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "STATION_HAS_ACTIVE_TASKS", "delete still blocked by active task");
    expectOk(
      engine.updateStationTaskState(task.taskId, { status: "failed", errorCode: "TEST_DONE", errorDetail: "test finished" }, "owner"),
      "mark task terminal failed",
    );
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "STATION_HAS_ACTIVE_TASKS", "failed-but-unacked terminal task still blocks delete");
    expectOk(
      engine.updateStationTaskState(task.taskId, { ackedAt: new Date().toISOString() }, "station-relay"),
      "ack failed terminal task before delete",
    );
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    eq(r.statusCode, 200);
    deep(apiData(r, "delete station"), { deleted: true, nodeId });
    const history = getTask(engine, task.taskId);
    eq(history.nodeId, null, "history task nodeId becomes NULL after node deletion (SET NULL)");
    eq(history.nodeNameSnapshot, "路由驻点", "history keeps node name snapshot");
    eq(history.status, "failed");
    apiError(await callApi(handle, "GET", `/stations/${nodeId}/tasks`), 404, "RUNTIME_NODE_NOT_FOUND", "deleted station tasks 404");

    // 503 when station services are not assembled (old routeDeps)
    const bareHandler = createPanelRequestHandler({
      prefix: "/superfish/api",
      engine,
      ctx: rt.host.ctx,
      outbox: handle.outbox,
    });
    for (const path of [`/stations/${nodeId}/probe`, `/stations/${nodeId}/initialize`, `/stations/${nodeId}/poll`]) {
      const rr = await rawApi(bareHandler, "POST", `/superfish/api${path}`, {}, OWNER_PEER);
      apiError(rr, 503, "STATION_SERVICE_UNAVAILABLE", `bare handler ${path}`);
    }
  } finally {
    disposeRuntime(rt);
  }
});

// ── T3: Provisioner with FakeTransport ─────────────────────────────────────────
await test("T3a. provisioner probe: offline, discovery, needs_init, ready, incompatibility and unsafe dir states", async () => {
  const rt = makeRuntime("t3a-probe");
  const { engine, handle } = rt;
  const prov = handle.stationProvisioner;
  const fake = makeFakeTransport();
  prov.setTransport(fake);
  let seq = 0;
  const mkNode = (label, extra = {}) => seedNode(engine, `探测-${label}-${++seq}`, extra);
  try {
    // offline transport failure
    const nOffline = mkNode("offline");
    fake.on("probe", () => ({ ok: false, code: "SSH_CONNECT_TIMEOUT", message: "连接远端 SSH 超时：请检查地址、端口与网络（如 Tailscale）。" }));
    let r = await prov.probe(nOffline);
    eq(r.status, "offline");
    eq(r.code, "SSH_CONNECT_TIMEOUT");
    eq(getNode(engine, nOffline.nodeId).lastProbeStatus, "offline");
    eq(fake.calls.at(-1).op, "probe");

    // needs_init + auto discovery persisted
    const nDisc = mkNode("discover");
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: nDisc.workDir, userProfile: "C:\\Users\\tester" }) }));
    r = await prov.probe(nDisc);
    eq(r.status, "needs_init");
    eq(r.code, undefined, "plain uninitialized workDir needs no error code");
    ok(r.detail.includes("待初始化"));
    eq(r.checks.node.path, "D:\\app\\tools\\node-v24.24.0-win-x64\\node.exe");
    eq(r.checks.node.version, "v24.24.0");
    eq(r.checks.node.satisfies, true);
    eq(r.checks.dsh.satisfies, true);
    eq(r.checks.worker.alive, false);
    const nDiscAfter = getNode(engine, nDisc.nodeId);
    eq(nDiscAfter.nodeExe, "D:\\app\\tools\\node-v24.24.0-win-x64\\node.exe", "discovered nodeExe recorded");
    eq(nDiscAfter.dshEntry, "D:\\app\\deepseek-harness\\apps\\cli\\lib\\bin.js", "discovered dshEntry recorded");
    eq(nDiscAfter.dshHome, `${nDisc.workDir}\\home`);
    eq(nDiscAfter.lastProbeStatus, "needs_init");

    // probe must be read-only on remote: only op probe was sent, and no initialize happened
    for (const c of fake.calls) eq(c.op, "probe", "probe test only sends read-only probe op");

    // ready
    const nReady = mkNode("ready");
    fake.on("probe", () => ({ ok: true, data: readyProbeRaw({ workDir: nReady.workDir, nodeId: nReady.nodeId }) }));
    r = await prov.probe(nReady);
    eq(r.status, "ready");
    eq(r.checks.worker.fresh, true);
    eq(getNode(engine, nReady.nodeId).lastProbeStatus, "ready");
    ok(getNode(engine, nReady.nodeId).workerState.alive === true);
    eq(r.checks.worker.state, undefined, "old worker probe without worker.json state still accepted");
    eq(getNode(engine, nReady.nodeId).workerState.workspace, undefined, "old worker probe leaves no workspace summary (compatible)");

    // worker 1.1.0 workspace summary passthrough: whitelisted into worker_state_json + non-blocking item.
    const nWs = mkNode("workspace-summary");
    const wsHeartbeat = new Date().toISOString();
    fake.on("probe", () => ({
      ok: true,
      data: readyProbeRaw({
        workDir: nWs.workDir,
        nodeId: nWs.nodeId,
        workerState: {
          version: "1.1.0",
          heartbeatAt: wsHeartbeat,
          state: {
            state: "idle", pid: 4242, version: "1.1.0", heartbeatAt: wsHeartbeat,
            workspace: { count: 2001, limit: 2000, overLimit: true, truncated: true, ignoredDirs: ["node_modules", "context"], checkedAt: wsHeartbeat, junk: "dropped" },
          },
        },
      }),
    }));
    r = await prov.probe(nWs);
    eq(r.status, "ready", "workspace overLimit must NOT change probe status (non-blocking)");
    eq(r.code, undefined);
    eq(r.checks.worker.state, "idle", "checks.worker.state read from worker.json.state");
    ok(r.checks.worker.workspace && r.checks.worker.workspace.overLimit === true, "checks.worker.workspace carries normalized summary");
    const wsItem = r.checks.items.find((x) => x.name === "workspace");
    ok(Boolean(wsItem), "probe checks include workspace item when summary available");
    eq(wsItem.ok, false, "over-limit workspace item ok=false (warning, non-blocking)");
    ok(wsItem.detail.includes("2000") && wsItem.detail.includes("不会生成/回传产物清单"), "workspace item explains the limit");
    const nWsAfter = getNode(engine, nWs.nodeId);
    eq(nWsAfter.lastProbeStatus, "ready", "overLimit keeps lastProbeStatus ready");
    eq(nWsAfter.workerState.state, "idle", "worker phase whitelisted into worker_state_json");
    ok(nWsAfter.workerState.workspace && nWsAfter.workerState.workspace.count === 2001, "workspace summary whitelisted into worker_state_json");
    eq(nWsAfter.workerState.workspace.junk, undefined, "unknown workspace keys dropped");
    eq(nWsAfter.workerState.source, "probe");

    // user-supplied nodeExe/dshEntry/dshHome are NOT overwritten
    const customNodeExe = "D:\\custom\\node\\node.exe";
    const customDsh = "D:\\custom\\dsh\\bin.js";
    const nUser = mkNode("user-fields", { nodeExe: customNodeExe, dshEntry: customDsh, dshHome: `${mkNode("x").workDir}\\customhome` });
    fake.on("probe", () => ({
      ok: true,
      data: makeProbeRaw({ workDir: nUser.workDir, nodeExe: customNodeExe, dshEntry: customDsh, nodeVersion: "v24.24.0", dshVersion: "0.3.0-rc.4" }),
    }));
    r = await prov.probe(nUser);
    eq(r.status, "needs_init");
    const nUserAfter = getNode(engine, nUser.nodeId);
    eq(nUserAfter.nodeExe, customNodeExe, "user nodeExe kept");
    eq(nUserAfter.dshEntry, customDsh, "user dshEntry kept");
    eq(nUserAfter.dshHome, nUser.dshHome, "user dshHome kept");

    // probe statuses table: [label, rawFactory, expectedStatus, expectedCode, nodeExtra]
    const cases = [
      ["non-windows", (n) => makeProbeRaw({ workDir: n.workDir, isWindows: false }), "incompatible", "UNSUPPORTED_OS"],
      ["old-node", (n) => makeProbeRaw({ workDir: n.workDir, nodeVersion: "v24.19.0" }), "incompatible", "NODE_VERSION_UNSUPPORTED"],
      ["bad-dsh", (n) => makeProbeRaw({ workDir: n.workDir, dshVersion: "0.3.0-rc.2" }), "incompatible", "DSH_VERSION_MISMATCH"],
      ["no-node", (n) => makeProbeRaw({ workDir: n.workDir, nodeExe: "", nodeVersion: "" }), "needs_init", "NEED_NODE_EXE"],
      ["no-dsh", (n) => makeProbeRaw({ workDir: n.workDir, dshEntry: "", dshVersion: "" }), "needs_init", "NEED_DSH_ENTRY"],
      [
        "unmanaged-nonempty",
        (n) => makeProbeRaw({ workDir: n.workDir, workDirState: { exists: true, nonEmpty: true, configExists: false } }),
        "incompatible",
        "STATION_WORKDIR_NOT_EMPTY",
      ],
      [
        "foreign",
        (n) => makeProbeRaw({ workDir: n.workDir, workDirState: { exists: true, nonEmpty: true, configExists: true, configValid: true, configNodeId: "stn_other" } }),
        "incompatible",
        "STATION_WORKDIR_FOREIGN",
      ],
      [
        "external-profile",
        (n) => makeProbeRaw({ workDir: n.workDir, profileState: { exists: true, hasPackageJson: true, managed: false } }),
        "incompatible",
        "STATION_PROFILE_NOT_MANAGED",
      ],
      ["credentials-missing", (n) => makeProbeRaw({ workDir: n.workDir, credentialsExists: false }), "needs_init", "STATION_CREDENTIALS_MISSING"],
    ];
    for (const [label, rawFactory, expectedStatus, expectedCode] of cases) {
      const n = mkNode(label);
      fake.on("probe", () => ({ ok: true, data: rawFactory(n) }));
      r = await prov.probe(n);
      eq(r.status, expectedStatus, `${label}: status`);
      eq(r.code, expectedCode, `${label}: code`);
      eq(getNode(engine, n.nodeId).lastProbeStatus, expectedStatus, `${label}: persisted status`);
    }
    // explicit invalid nodeExe is not silently replaced by another candidate
    const nBadOverride = mkNode("bad-override", { nodeExe: "D:\\missing\\node.exe" });
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: nBadOverride.workDir, nodeExe: "D:\\other\\node.exe" }) }));
    r = await prov.probe(nBadOverride);
    eq(r.status, "incompatible");
    eq(r.code, "NODE_EXE_INVALID");
    eq(getNode(engine, nBadOverride.nodeId).nodeExe, "D:\\missing\\node.exe", "invalid user nodeExe not overwritten");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T3b. provisioner initialize: R1 patch content/escape, worker asset hash, idempotent payload, honest ready", async () => {
  const rt = makeRuntime("t3b-init");
  const { engine, handle } = rt;
  const prov = handle.stationProvisioner;
  const fake = makeFakeTransport();
  prov.setTransport(fake);
  try {
    const node = seedNode(engine, "初始化驻点", { workDir: "D:\\app\\sf-init-test" });
    const userProfile = "C:\\Users\\O'Brien";
    let initCalls = 0;
    const initPayloads = [];
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: node.workDir, userProfile }) }));
    fake.on("initialize", (payload) => {
      initCalls += 1;
      initPayloads.push(payload);
      if (initCalls === 1) {
        const initHeartbeat = new Date().toISOString();
        return {
          ok: true,
          data: readyInitData({
            worker: {
              alive: true, pid: 4242, pidAlive: true, heartbeatAt: initHeartbeat, stale: false, version: "1.1.0",
              state: {
                state: "idle", pid: 4242, version: "1.1.0", heartbeatAt: initHeartbeat,
                workspace: { count: 2001, limit: 2000, overLimit: true, truncated: true, ignoredDirs: ["node_modules"], checkedAt: initHeartbeat },
              },
            },
          }),
        };
      }
      return {
        ok: true,
        data: readyInitData({
          changed: false,
          steps: [
            { name: "directories", status: "ok", detail: "dirs created=0" },
            { name: "config", status: "skipped", detail: "unchanged" },
            { name: "worker", status: "skipped", detail: "already running" },
          ],
        }),
      };
    });
    const out = await prov.initialize(node, { registerAutostart: true });
    ok(out.ok === true, `initialize ok: ${out.ok ? "" : `${out.code} ${out.message}`}`);
    eq(out.ready, true);
    eq(out.changed, true);
    ok(Array.isArray(out.steps) && out.steps.length >= 3);
    eq(out.worker.alive, true);
    eq(initCalls, 1);
    eq(fake.calls.map((c) => c.op).join(","), "probe,initialize", "probe then a single initialize op");
    const p = initPayloads[0];
    eq(p.workDir, node.workDir);
    eq(p.nodeId, node.nodeId);
    eq(p.profile, "superfish-station");
    eq(p.nodeExe, "D:\\app\\tools\\node-v24.24.0-win-x64\\node.exe");
    eq(p.dshEntry, "D:\\app\\deepseek-harness\\apps\\cli\\lib\\bin.js");
    eq(p.dshHome, `${node.workDir}\\home`);
    const credPath = "C:\\Users\\O'Brien\\.dsh\\.credentials.yaml";
    eq(p.credentialsPath, credPath);
    eq(p.patchContent, buildStationProfilePatch(credPath));
    ok(p.patchContent.includes("path: 'C:\\Users\\O''Brien\\.dsh\\.credentials.yaml'"), "YAML single-quote escaped credentials path");
    ok(p.patchContent.includes("- id: credentials") && p.patchContent.includes("disabled: false") && p.patchContent.includes("watch: false"));
    ok(p.patchContent.includes("provider: deepseek-official") && p.patchContent.includes("model: deepseek-flash"));
    ok(!p.patchContent.includes("authorization") && !p.patchContent.includes("deepseek-account"), "R1 patch does not enable authorization/deepseek-account");
    eq(p.taskTimeoutMs, 900000);
    eq(p.registerAutostart, true);
    const workerSource = readFileSync(join(PLUGIN_DIR, "lib", "station-worker.mjs"));
    eq(sha256Hex(Buffer.from(p.workerSourceBase64, "base64")), sha256Hex(workerSource), "worker asset base64 matches built worker artifact");
    eq(p.workerSha256, sha256Hex(workerSource), "worker sha256 matches built worker artifact");
    eq(p.workerVersion, currentWorkerVersion, "workerVersion parsed dynamically from built worker artifact");
    ok(!("credentialsContent" in p) && !("password" in p) && !("token" in p) && !("apiKey" in p), "no credential values in initialize payload");

    const after = getNode(engine, node.nodeId);
    eq(after.lastProbeStatus, "ready");
    ok(typeof after.lastInitAt === "string" && after.lastInitAt.length > 0, "lastInitAt recorded after ready init");
    eq(after.nodeExe, p.nodeExe);
    eq(after.dshEntry, p.dshEntry);
    eq(after.dshHome, p.dshHome);
    eq(after.workerState.state, "idle", "initialize worker.state.state whitelisted");
    ok(after.workerState.workspace && after.workerState.workspace.overLimit === true, "initialize worker.json.workspace passthrough");
    eq(after.workerState.source, "initialize");
    eq(after.lastProbeStatus, "ready", "over-limit workspace does not flip initialize ready state");
    eq(out.worker.state, "idle", "initialize response worker exposes phase");
    ok(out.worker.workspace && out.worker.workspace.overLimit === true, "initialize response worker exposes workspace summary");

    // second initialize: identical payload, changed=false, ready=true, no recreate flags
    const out2 = await prov.initialize(getNode(engine, node.nodeId), { registerAutostart: true });
    ok(out2.ok === true);
    eq(out2.ready, true);
    eq(out2.changed, false);
    eq(initCalls, 2);
    eq(JSON.stringify(initPayloads[1]), JSON.stringify(initPayloads[0]), "second initialize sends identical idempotent payload");
    ok(!("recreate" in p) && !("reset" in p) && !("wipe" in p));

    // honest ready: ready:true claim with stale heartbeat must NOT become ready
    const node2 = seedNode(engine, "不诚实就绪驻点", { workDir: "D:\\app\\sf-honest-test" });
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: node2.workDir, userProfile: "C:\\Users\\tester" }) }));
    fake.on("initialize", () => ({
      ok: true,
      data: readyInitData({
        ready: true,
        worker: { alive: true, pid: 4242, pidAlive: true, stale: true, heartbeatAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(), version: "1.0.0" },
      }),
    }));
    const out3 = await prov.initialize(node2);
    ok(out3.ok === true, "incomplete initialize still returns steps outcome");
    eq(out3.ready, false, "stale heartbeat claim is not accepted as ready");
    ok(out3.steps.some((s) => s.status === "failed"), "adds a failed readiness step");
    const n2After = getNode(engine, node2.nodeId);
    eq(n2After.lastProbeStatus, "error");
    eq(n2After.lastInitAt, null, "lastInitAt not set for incomplete init");

    // ready:true claim with fresh worker but a failed step -> not ready
    const node3 = seedNode(engine, "失败步骤驻点", { workDir: "D:\\app\\sf-failed-step" });
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: node3.workDir, userProfile: "C:\\Users\\tester" }) }));
    fake.on("initialize", () => ({ ok: true, data: readyInitData({ steps: [{ name: "profile", status: "failed", detail: "dump failed" }] }) }));
    const out4 = await prov.initialize(node3);
    eq(out4.ok, true);
    eq(out4.ready, false);
    eq(getNode(engine, node3.nodeId).lastProbeStatus, "error");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T3c. provisioner initialize failures: offline no init call, workDir/profile/credentials preconditions, transport error", async () => {
  const rt = makeRuntime("t3c-fail");
  const { engine, handle } = rt;
  const prov = handle.stationProvisioner;
  const fake = makeFakeTransport();
  prov.setTransport(fake);
  let seq = 0;
  const mkNode = (label) => seedNode(engine, `失败-${label}-${++seq}`);
  try {
    // offline probe -> initialize fails without sending initialize op
    const n1 = mkNode("offline");
    fake.on("probe", () => ({ ok: false, code: "SSH_CONNECT_TIMEOUT", message: "连接远端 SSH 超时" }));
    let before = fake.calls.length;
    let out = await prov.initialize(n1);
    eq(out.ok, false);
    eq(out.code, "SSH_CONNECT_TIMEOUT");
    eq(fake.calls.slice(before).map((c) => c.op).join(","), "probe", "initialize not sent when probe offline");

    // workDir non-empty unmanaged -> STATION_WORKDIR_NOT_EMPTY, no initialize call
    const n2 = mkNode("nonempty");
    fake.on("probe", () => ({
      ok: true,
      data: makeProbeRaw({ workDir: n2.workDir, userProfile: "C:\\Users\\tester", workDirState: { exists: true, nonEmpty: true, configExists: false } }),
    }));
    before = fake.calls.length;
    out = await prov.initialize(n2);
    eq(out.ok, false);
    eq(out.code, "STATION_WORKDIR_NOT_EMPTY");
    eq(fake.calls.slice(before).map((c) => c.op).join(","), "probe");

    // foreign nodeId marker
    const n3 = mkNode("foreign");
    fake.on("probe", () => ({
      ok: true,
      data: makeProbeRaw({
        workDir: n3.workDir,
        userProfile: "C:\\Users\\tester",
        workDirState: { exists: true, nonEmpty: true, configExists: true, configValid: true, configNodeId: "stn_other" },
      }),
    }));
    out = await prov.initialize(n3);
    eq(out.ok, false);
    eq(out.code, "STATION_WORKDIR_FOREIGN");

    // existing external profile not managed
    const n4 = mkNode("profile");
    fake.on("probe", () => ({
      ok: true,
      data: makeProbeRaw({ workDir: n4.workDir, userProfile: "C:\\Users\\tester", profileState: { exists: true, hasPackageJson: true, managed: false } }),
    }));
    out = await prov.initialize(n4);
    eq(out.ok, false);
    eq(out.code, "STATION_PROFILE_NOT_MANAGED");

    // credentials missing
    const n5 = mkNode("cred");
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: n5.workDir, userProfile: "C:\\Users\\tester", credentialsExists: false }) }));
    out = await prov.initialize(n5);
    eq(out.ok, false);
    eq(out.code, "STATION_CREDENTIALS_MISSING");

    // incompatible OS -> STATION_INCOMPATIBLE (cause UNSUPPORTED_OS)
    const n6 = mkNode("os");
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: n6.workDir, userProfile: "C:\\Users\\tester", isWindows: false }) }));
    out = await prov.initialize(n6);
    eq(out.ok, false);
    eq(out.code, "STATION_INCOMPATIBLE");
    eq(out.causeCode, "UNSUPPORTED_OS");

    // initialize op transport timeout -> failure, station offline, not ready
    const n7 = mkNode("timeout");
    fake.on("probe", () => ({ ok: true, data: makeProbeRaw({ workDir: n7.workDir, userProfile: "C:\\Users\\tester" }) }));
    fake.on("initialize", () => ({ ok: false, code: "SSH_TIMEOUT", message: "远端 SSH 操作超时" }));
    out = await prov.initialize(n7);
    eq(out.ok, false);
    eq(out.code, "SSH_TIMEOUT");
    eq(getNode(engine, n7.nodeId).lastProbeStatus, "offline");
    eq(getNode(engine, n7.nodeId).lastInitAt, null);
  } finally {
    disposeRuntime(rt);
  }
});

// ── T4: Relay state machine ────────────────────────────────────────────────────
function relayFixture(rt, tag) {
  const { engine } = rt;
  const fx = seedRoomFixture(engine, `relay-${tag}`);
  const msg = postSourceMessage(engine, fx.room.roomId, `中继任务-${tag}`);
  const node = seedNode(engine, `中继驻点-${tag}`, { workDir: `D:\\app\\sf-relay-${tag}` });
  return { ...fx, msg, node };
}
async function relaySeedTask(rt, fx, extra = {}) {
  const data = createTaskFor(rt.engine, fx, extra);
  attachQueuedReceipt(rt.engine, fx.msg, fx.bot, fx.node, data.task.taskId);
  return data.task;
}
function findReceipt(engine, messageId) {
  const msg = getMsg(engine, messageId);
  return { msg, target: targetsOf(msg)[0] };
}

await test("T4a. relay queued→submitted→accepted→running→completed→replied once, receipt merged, no double reply", async () => {
  const rt = makeRuntime("t4a-flow");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "flow");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let statusCalls = 0;
    let ackCalls = 0;
    fake.on("enqueue", () => ({ ok: true, data: { status: "written", written: true } }));
    fake.on("status", () => {
      statusCalls += 1;
      if (statusCalls === 1) return { ok: true, data: { worker: {}, tasks: [{ taskId: task.taskId, inbox: true, state: null, outbox: null, outboxAcked: false }] } };
      if (statusCalls === 2) return { ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "accepted" }, outbox: null, outboxAcked: false }] } };
      if (statusCalls === 3) return { ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "running" }, outbox: null, outboxAcked: false }] } };
      return {
        ok: true,
        data: {
          tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "远端答复第一行\n第二行"), outboxAcked: false }],
        },
      };
    });
    fake.on("ack", () => {
      ackCalls += 1;
      return { ok: true, data: { status: "acked", moved: true } };
    });

    let summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `poll1 errors: ${summary.errors.join("; ")}`);
    eq(fake.calls.filter((c) => c.op === "enqueue").length, 1);
    eq(fake.calls.find((c) => c.op === "enqueue").payload.task.protocol, 1);
    eq(fake.calls.find((c) => c.op === "enqueue").payload.task.prompt, task.promptText);
    eq(fake.calls.find((c) => c.op === "enqueue").payload.task.nodeId, fx.node.nodeId);
    let t = getTask(engine, task.taskId);
    eq(t.status, "submitted", "after poll1: submitted (worker inbox still pending)");
    eq(t.attempts, 1);
    ok(typeof t.submittedAt === "string");
    let { msg, target } = findReceipt(engine, fx.msg.messageId);
    eq(msg.deliveryStatus, "queued");
    eq(target.status, "queued");
    eq(target.remoteState, "submitted");
    eq(target.taskId, task.taskId);
    eq(target.nodeId, fx.node.nodeId);
    eq(target.nodeName, fx.node.name);

    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    t = getTask(engine, task.taskId);
    eq(t.status, "accepted");
    ok(typeof t.acceptedAt === "string");
    ({ msg, target } = findReceipt(engine, fx.msg.messageId));
    eq(target.status, "queued");
    eq(target.remoteState, "accepted");
    eq(msg.deliveryStatus, "queued");

    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    t = getTask(engine, task.taskId);
    eq(t.status, "running");
    ok(typeof t.startedAt === "string");
    ({ target } = findReceipt(engine, fx.msg.messageId));
    eq(target.remoteState, "running");
    eq(target.status, "queued");

    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0);
    t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    ok(typeof t.repliedAt === "string" && typeof t.replyMessageId === "string" && t.replyMessageId.length > 0);
    ok(typeof t.ackedAt === "string", "ackedAt set after successful ACK");
    eq(t.resultText, "远端答复第一行\n第二行");
    eq(t.sessionId, "sess-remote-1");
    eq(t.resultJson.status, "completed");
    eq(ackCalls, 1);
    const reply = getMsg(engine, t.replyMessageId);
    eq(reply.botId, fx.bot.botId);
    eq(reply.sessionUid, null);
    eq(reply.actor, fx.bot.name);
    eq(reply.kind, "status");
    eq(reply.threadId, task.threadId);
    eq(reply.hopCount, task.hopCount);
    deep(reply.mentions, []);
    eq(reply.deliveryStatus, "recorded");
    eq(reply.deliveryDetail.senderOrigin, "bot");
    eq(reply.deliveryDetail.stationTaskId, task.taskId);
    eq(reply.deliveryDetail.stationNodeId, fx.node.nodeId);
    eq(reply.deliveryDetail.remoteReply, true);
    eq(roomMessageCount(rt, fx.room.roomId), 2, "source + exactly one reply");
    ({ msg, target } = findReceipt(engine, fx.msg.messageId));
    eq(msg.deliveryStatus, "delivered");
    eq(target.status, "delivered");
    eq(target.remoteState, "replied");
    eq(target.taskId, task.taskId);
    eq(msg.deliveryDetail.threadId, task.threadId, "existing detail threadId preserved");
    eq(msg.deliveryDetail.senderOrigin, "human_owner", "senderOrigin preserved");
    const callsAfter = fake.calls.length;
    const summary2 = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary2.pending, 0);
    eq(fake.calls.length, callsAfter, "no SSH calls when no active/unacked tasks remain");
    eq(roomMessageCount(rt, fx.room.roomId), 2, "extra poll never inserts another reply");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4b. ACK failure retries only ACK: no duplicate reply, no re-fetch; eventual ackedAt", async () => {
  const rt = makeRuntime("t4b-ack");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "ack");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let ackCalls = 0;
    let ackFails = true;
    let statusCalls = 0;
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", () => {
      statusCalls += 1;
      return { ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "ACK丢失场景答复"), outboxAcked: false }] } };
    });
    fake.on("ack", () => {
      ackCalls += 1;
      return ackFails ? { ok: false, code: "SSH_TIMEOUT", message: "ACK 超时" } : { ok: true, data: { status: "acked", moved: true } };
    });
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    let t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    eq(t.ackedAt, null, "ACK failed -> ackedAt stays null");
    eq(roomMessageCount(rt, fx.room.roomId), 2, "reply inserted once");
    eq(ackCalls, 1);
    eq(statusCalls, 1);
    let { msg, target } = findReceipt(engine, fx.msg.messageId);
    eq(msg.deliveryStatus, "delivered");
    eq(target.remoteState, "replied");

    // second round: only ACK retry (no status call, no second reply)
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(ackCalls, 2, "ACK retried");
    eq(statusCalls, 1, "status not re-queried for a replied task");
    eq(roomMessageCount(rt, fx.room.roomId), 2, "no second reply on ACK retry");
    eq(getTask(engine, task.taskId).ackedAt, null);

    ackFails = false;
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    t = getTask(engine, task.taskId);
    eq(ackCalls, 3);
    ok(typeof t.ackedAt === "string", "ackedAt set once ACK succeeds");
    eq(statusCalls, 1);
    eq(roomMessageCount(rt, fx.room.roomId), 2);
    ({ target } = findReceipt(engine, fx.msg.messageId));
    eq(target.remoteState, "replied");
    // further round: nothing active -> no calls, no reply
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(ackCalls, 3);
    eq(roomMessageCount(rt, fx.room.roomId), 2);
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4c. failed outbox marks task failed, never fabricates a BOT reply, receipt failed, ACK done", async () => {
  const rt = makeRuntime("t4c-failed");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "failed");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let acks = 0;
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    const failOut = {
      protocol: 1,
      taskId: task.taskId,
      nodeId: fx.node.nodeId,
      botId: fx.bot.botId,
      status: "failed",
      replyText: "",
      artifacts: [],
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      workerVersion: "1.0.0",
      error: { code: "DSH_TURN_FAILED", message: "模型调用失败" },
    };
    fake.on("status", () => ({ ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "failed" }, outbox: failOut, outboxAcked: false }] } }));
    fake.on("ack", () => {
      acks += 1;
      return { ok: true, data: { status: "acked", moved: true } };
    });
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    const t = getTask(engine, task.taskId);
    eq(t.status, "failed");
    eq(t.errorCode, "DSH_TURN_FAILED");
    ok(t.errorDetail.includes("模型调用失败"));
    eq(t.resultText, "");
    eq(t.replyMessageId, null);
    eq(t.ackedAt !== null, true, "failed outbox ACKed");
    eq(acks, 1);
    eq(roomMessageCount(rt, fx.room.roomId), 1, "no fabricated BOT reply on failure");
    const { msg, target } = findReceipt(engine, fx.msg.messageId);
    eq(msg.deliveryStatus, "failed");
    eq(target.status, "failed");
    eq(target.remoteState, "failed");
    eq(target.code, "DSH_TURN_FAILED");
    ok(typeof target.reason === "string" && target.reason.length > 0);
    // further poll: terminal, acked -> no new message, no SSH calls
    const calls = fake.calls.length;
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(fake.calls.length, calls);
    eq(roomMessageCount(rt, fx.room.roomId), 1);
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4d. submit timeout keeps queued (not failed), retries same taskId, then succeeds once", async () => {
  const rt = makeRuntime("t4d-timeout");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "timeout");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let enqueueCalls = 0;
    fake.on("enqueue", () => {
      enqueueCalls += 1;
      if (enqueueCalls === 1) return { ok: false, code: "SSH_TIMEOUT", message: "远端 SSH 操作超时" };
      return { ok: true, data: { status: "written", written: true } };
    });
    fake.on("status", () => ({
      ok: true,
      data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "超时后重试成功答复"), outboxAcked: false }] },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    let t = getTask(engine, task.taskId);
    eq(t.status, "queued", "submit timeout must not mark failed");
    eq(t.attempts, 0);
    ok(t.lastError.includes("投递失败") && t.lastError.includes("SSH_TIMEOUT"));
    ok(typeof t.nextRetryAt === "string" && Date.parse(t.nextRetryAt) > Date.now() - 1000, "nextRetryAt recorded");
    let { target } = findReceipt(engine, fx.msg.messageId);
    eq(target.status, "queued");
    eq(enqueueCalls, 1);
    eq(fake.calls.filter((c) => c.op === "status").length, 0, "no status query while still queued");

    // non-forced second poll inside backoff should skip (no new SSH call)
    const callsBefore = fake.calls.length;
    const skipped = await handle.stationRelay.pollStation(fx.node.nodeId);
    eq(skipped.skipped, "backoff");
    eq(fake.calls.length, callsBefore, "backoff skip sends no SSH call");

    // forced retry sends the SAME taskId and same inbox task content
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    eq(enqueueCalls, 2);
    const enqCalls = fake.calls.filter((c) => c.op === "enqueue");
    eq(enqCalls[0].payload.taskId, enqCalls[1].payload.taskId, "retry reuses same taskId");
    eq(enqCalls[0].payload.task.taskId, task.taskId);
    eq(JSON.stringify(enqCalls[0].payload.task), JSON.stringify(enqCalls[1].payload.task), "retry inbox payload identical (idempotent)");
    eq(roomMessageCount(rt, fx.room.roomId), 2);
    ({ target } = findReceipt(engine, fx.msg.messageId));
    eq(target.status, "delivered");
    eq(target.remoteState, "replied");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4e. remote outbox already exists while local relay was off → recovery replies exactly once", async () => {
  const rt = makeRuntime("t4e-offline");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "offline");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "already", written: false, reason: "processed" } }));
    fake.on("status", () => ({
      ok: true,
      data: { tasks: [{ taskId: task.taskId, inbox: false, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "本机离线期间的远端答复"), outboxAcked: false }] },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    // no relay.start() was ever called: first manual poll acts as startup reconciliation
    await handle.stationRelay.pollAllOnce({ force: true });
    eq(getTask(engine, task.taskId).status, "replied");
    eq(roomMessageCount(rt, fx.room.roomId), 2);
    eq(fake.calls.filter((c) => c.op === "enqueue").length, 1, "enqueue still called; remote answered already");
    await handle.stationRelay.pollAllOnce({ force: true });
    eq(roomMessageCount(rt, fx.room.roomId), 2, "second startup reconciliation does not duplicate reply");
    const replies = expectOk(engine.listRoomMessages(fx.room.roomId, 20)).filter((m) => m.botId === fx.bot.botId);
    eq(replies.length, 1);
    eq(replies[0].body, "本机离线期间的远端答复");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4f. local completed-without-reply recovery completes from stored result (outbox absent) once", async () => {
  const rt = makeRuntime("t4f-stored");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "stored");
    const task = await relaySeedTask(rt, fx);
    expectOk(engine.updateStationTaskState(task.taskId, { status: "submitted" }, "owner"));
    expectOk(
      engine.updateStationTaskState(
        task.taskId,
        { status: "completed", resultText: "已保存的校验结果", resultJson: { status: "completed", protocol: 1 }, artifacts: [], sessionId: "sess-stored" },
        "owner",
      ),
      "seed completed local row",
    );
    eq(getTask(engine, task.taskId).status, "completed");
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("status", () => ({ ok: true, data: { tasks: [{ taskId: task.taskId, inbox: false, state: { status: "completed" }, outbox: null, outboxAcked: false }] } }));
    let acks = 0;
    fake.on("ack", () => {
      acks += 1;
      return { ok: true, data: { status: "acked" } };
    });
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    const t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    eq(t.sessionId, "sess-stored");
    ok(typeof t.ackedAt === "string");
    eq(acks, 1);
    eq(roomMessageCount(rt, fx.room.roomId), 2);
    const reply = getMsg(engine, t.replyMessageId);
    eq(reply.body, "已保存的校验结果");
    const { msg, target } = findReceipt(engine, fx.msg.messageId);
    eq(msg.deliveryStatus, "delivered");
    eq(target.status, "delivered");
    eq(target.remoteState, "replied");
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(roomMessageCount(rt, fx.room.roomId), 2);
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4g. chunked artifact download: verified local file+hash, non-transferable localError, reply note", async () => {
  const rt = makeRuntime("t4g-artifacts");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "artifacts");
    const task = await relaySeedTask(rt, fx);
    const barrel = Buffer.alloc(600 * 1024, 0x61); // 600 KiB -> 2 chunks at 512 KiB
    const bigSize = 9 * 1024 * 1024;
    const bigSha = "b".repeat(64);
    const outbox = outboxCompleted(fx.node.nodeId, task, "这是最终答复正文", {
      artifacts: [
        { relPath: "out/result.txt", sizeBytes: barrel.length, sha256: sha256Hex(barrel), transferable: true },
        { relPath: "big.bin", sizeBytes: bigSize, sha256: bigSha, transferable: false },
      ],
    });
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", () => ({ ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox, outboxAcked: false }] } }));
    fake.on("fetch_artifact", (payload) => {
      eq(payload.relPath, "out/result.txt");
      eq(payload.expectedSizeBytes, barrel.length);
      eq(payload.expectedSha256, sha256Hex(barrel));
      const offset = payload.offset;
      const max = payload.maxBytes;
      const n = Math.min(max, barrel.length - offset);
      const chunk = barrel.subarray(offset, offset + n);
      return {
        ok: true,
        data: {
          taskId: task.taskId,
          relPath: payload.relPath,
          sizeBytes: barrel.length,
          sha256: sha256Hex(barrel),
          chunkOffset: offset,
          chunkBytes: n,
          chunkBase64: chunk.toString("base64"),
          complete: offset + n >= barrel.length,
        },
      };
    });
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    const t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    eq(t.artifacts.length, 2);
    const localPath = join(rt.dir, "station-artifacts", fx.node.nodeId, task.taskId, "out", "result.txt");
    eq(t.artifacts[0].localPath, localPath);
    eq(t.artifacts[0].localError, undefined);
    ok(existsSync(localPath), "artifact written to local dataDir/station-artifacts/<node>/<task>/<rel>");
    eq(sha256Hex(readFileSync(localPath)), sha256Hex(barrel), "local artifact hash matches");
    eq(statSync(localPath).size, barrel.length);
    eq(t.artifacts[1].localPath, undefined);
    ok(typeof t.artifacts[1].localError === "string" && t.artifacts[1].localError.length > 0, "non-transferable marked localError");
    eq(existsSync(join(rt.dir, "station-artifacts", fx.node.nodeId, task.taskId, "big.bin")), false);
    const reply = getMsg(engine, t.replyMessageId);
    ok(reply.body.startsWith("这是最终答复正文"), "reply keeps original text at the start");
    ok(reply.body.includes("产物回传") && reply.body.includes("out/result.txt") && reply.body.includes("已回传"));
    ok(reply.body.includes("big.bin") && reply.body.includes("未回传"));
    ok(reply.body.includes(localPath), "reply lists local artifact path");
    eq(t.resultText, "这是最终答复正文", "resultText keeps exact model text without appended artifact notes");
    const fetchCalls = fake.calls.filter((c) => c.op === "fetch_artifact");
    eq(fetchCalls.length, 2, "600 KiB artifact fetched in two chunks");
    deep(fetchCalls.map((c) => c.payload.offset), [0, 524288]);
    eq(fetchCalls.some((c) => c.payload.relPath === "big.bin"), false, "non-transferable artifact never fetched");
    const { target } = findReceipt(engine, fx.msg.messageId);
    eq(target.status, "delivered");
    eq(target.remoteState, "replied");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4h. artifact traversal rejects outbox; tampered chunk fails local hash only (no local file, reply delivered with note)", async () => {
  // traversal
  {
    const rt = makeRuntime("t4h-traversal");
    const { engine, handle } = rt;
    try {
      const fx = relayFixture(rt, "traversal");
      const task = await relaySeedTask(rt, fx);
      const fake = makeFakeTransport();
      handle.stationRelay.setTransport(fake);
      const evil = Buffer.from("abc", "utf8");
      const outbox = outboxCompleted(fx.node.nodeId, task, "不应出现的回复", {
        artifacts: [{ relPath: "../escape.txt", sizeBytes: evil.length, sha256: sha256Hex(evil), transferable: true }],
      });
      fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
      fake.on("status", () => ({ ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox, outboxAcked: false }] } }));
      fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
      await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
      const t = getTask(engine, task.taskId);
      eq(t.status, "failed");
      eq(t.errorCode, "STATION_OUTBOX_INVALID");
      eq(t.replyMessageId, null);
      eq(t.ackedAt !== null, true);
      eq(roomMessageCount(rt, fx.room.roomId), 1, "invalid outbox never inserts a reply");
      eq(fake.calls.filter((c) => c.op === "fetch_artifact").length, 0, "traversal metadata rejected before any fetch");
      const { target } = findReceipt(engine, fx.msg.messageId);
      eq(target.status, "failed");
      eq(target.remoteState, "failed");
      eq(target.code, "STATION_OUTBOX_INVALID");
      ok(!existsSync(join(rt.dir, "station-artifacts", fx.node.nodeId, task.taskId, "..", "escape.txt")));
    } finally {
      disposeRuntime(rt);
    }
  }
  // tampered chunk
  {
    const rt = makeRuntime("t4h-tamper");
    const { engine, handle } = rt;
    try {
      const fx = relayFixture(rt, "tamper");
      const task = await relaySeedTask(rt, fx);
      const expected = Buffer.from("abc", "utf8");
      const tampered = Buffer.from("xyz", "utf8");
      const outbox = outboxCompleted(fx.node.nodeId, task, "主答复仍然保留", {
        artifacts: [{ relPath: "ok.txt", sizeBytes: expected.length, sha256: sha256Hex(expected), transferable: true }],
      });
      const fake = makeFakeTransport();
      handle.stationRelay.setTransport(fake);
      fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
      fake.on("status", () => ({ ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox, outboxAcked: false }] } }));
      fake.on("fetch_artifact", (payload) => ({
        ok: true,
        data: {
          taskId: task.taskId,
          relPath: payload.relPath,
          sizeBytes: payload.expectedSizeBytes,
          sha256: payload.expectedSha256, // metadata lies; relay must hash actual bytes itself
          chunkOffset: 0,
          chunkBytes: tampered.length,
          chunkBase64: tampered.toString("base64"),
          complete: true,
        },
      }));
      fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
      await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
      const t = getTask(engine, task.taskId);
      eq(t.status, "replied", "artifact failure does not block main reply");
      eq(t.artifacts.length, 1);
      eq(t.artifacts[0].localPath, undefined);
      ok(typeof t.artifacts[0].localError === "string" && t.artifacts[0].localError.includes("sha256"), `localError: ${t.artifacts[0].localError}`);
      const dest = join(rt.dir, "station-artifacts", fx.node.nodeId, task.taskId, "ok.txt");
      eq(existsSync(dest), false, "tampered artifact not written to local disk");
      const reply = getMsg(engine, t.replyMessageId);
      ok(reply.body.startsWith("主答复仍然保留"));
      ok(reply.body.includes("未回传"));
      const { target } = findReceipt(engine, fx.msg.messageId);
      eq(target.status, "delivered");
      eq(target.remoteState, "replied");
    } finally {
      disposeRuntime(rt);
    }
  }
});

await test("T4i. dispose mid-flight aborts without DB writes/failure; drain settles; post-dispose poll no-op", async () => {
  const rt = makeRuntime("t4i-dispose");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "dispose");
    const task = await relaySeedTask(rt, fx);
    expectOk(engine.updateStationTaskState(task.taskId, { status: "submitted" }, "owner"));
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let statusStarted = false;
    fake.on("status", async () => {
      statusStarted = true;
      await new Promise((r) => setTimeout(r, 80));
      return { ok: true, data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "不应在dispose后落库"), outboxAcked: false }] } };
    });
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    const p = handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    // wait until the fake status handler is actually in flight
    for (let i = 0; i < 50 && !statusStarted; i += 1) await new Promise((r) => setTimeout(r, 5));
    ok(statusStarted, "status call reached fake transport");
    handle.stationRelay.dispose();
    const summary = await p;
    eq(summary.errors.length, 0, "dispose is not recorded as a task error");
    const t = getTask(engine, task.taskId);
    eq(t.status, "submitted", "in-flight poll after dispose performs no writes and never marks failed");
    eq(t.replyMessageId, null);
    eq(t.ackedAt, null);
    eq(roomMessageCount(rt, fx.room.roomId), 1, "no reply inserted after dispose");
    eq(fake.calls.filter((c) => c.op === "ack").length, 0);
    await handle.stationRelay.drain();
    const callsAfter = fake.calls.length;
    const post = await handle.stationRelay.pollAllOnce({ force: true });
    deep(post.nodes, []);
    eq(fake.calls.length, callsAfter, "post-dispose pollAllOnce is a no-op");
    eq(getTask(engine, task.taskId).status, "submitted");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4j. concurrent pollStation single-flight: one round, one enqueue, one reply", async () => {
  const rt = makeRuntime("t4j-singleflight");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "singleflight");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let enq = 0;
    fake.on("enqueue", async () => {
      enq += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, data: { status: "written" } };
    });
    fake.on("status", () => ({
      ok: true,
      data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(fx.node.nodeId, task, "并发只回一次"), outboxAcked: false }] },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    const [s1, s2] = await Promise.all([
      handle.stationRelay.pollStation(fx.node.nodeId, { force: true }),
      handle.stationRelay.pollStation(fx.node.nodeId, { force: true }),
    ]);
    eq(s1, s2, "same in-flight poll promise returned to concurrent callers");
    eq(enq, 1, "single enqueue for single-flight round");
    eq(getTask(engine, task.taskId).status, "replied");
    eq(roomMessageCount(rt, fx.room.roomId), 2);
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4k. R-05 local pre-send failures are ackedAt immediately and never enter the SSH ACK poison loop", async () => {
  const rt = makeRuntime("t4k-local-fail");
  const { engine, handle } = rt;
  try {
    // 1) empty prompt: failed locally in relay before enqueue; ackedAt set, zero transport calls.
    const fx1 = relayFixture(rt, "empty-prompt");
    const emptyTask = await relaySeedTask(rt, fx1, { promptText: "   \n " });
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let acks = 0;
    fake.on("ack", () => { acks += 1; return { ok: true, data: { status: "acked" } }; });
    fake.on("enqueue", () => { throw new Error("empty prompt must not be enqueued"); });
    fake.on("status", () => { throw new Error("no status fetch for local failure"); });
    const s1 = await handle.stationRelay.pollStation(fx1.node.nodeId, { force: true });
    const t1 = getTask(engine, emptyTask.taskId);
    eq(t1.status, "failed");
    eq(t1.errorCode, "STATION_TASK_PROMPT_EMPTY");
    ok(typeof t1.ackedAt === "string", "empty-prompt local failure gets ackedAt immediately");
    ok(typeof t1.completedAt === "string" && t1.completedAt <= t1.ackedAt);
    eq(acks, 0, "no SSH ack for local pre-send failure");
    eq(fake.calls.length, 0, "no transport call at all for empty-prompt task");
    eq(s1.errors.length, 0, `local pre-send failure is terminal, not retryable: ${s1.errors.join("; ")}`);
    await handle.stationRelay.pollStation(fx1.node.nodeId, { force: true });
    eq(fake.calls.length, 0, "second poll sends nothing (no poison loop)");
    eq(acks, 0);

    // 2) permanent enqueue rejection: failed + ackedAt locally, no ack call now or later.
    const fx2 = relayFixture(rt, "permanent-enqueue");
    const rejTask = await relaySeedTask(rt, fx2);
    fake.on("enqueue", () => ({ ok: false, code: "STATION_INBOX_CONFLICT", message: "inbox conflict" }));
    const s2 = await handle.stationRelay.pollStation(fx2.node.nodeId, { force: true });
    const t2 = getTask(engine, rejTask.taskId);
    eq(t2.status, "failed");
    eq(t2.errorCode, "STATION_INBOX_CONFLICT");
    ok(t2.errorDetail.includes("inbox conflict"));
    ok(typeof t2.ackedAt === "string", "permanent enqueue failure is ackedAt immediately");
    eq(acks, 0, "permanent enqueue failure never calls SSH ack");
    eq(s2.errors.length, 0);
    const callsAfter2 = fake.calls.length;
    await handle.stationRelay.pollStation(fx2.node.nodeId, { force: true });
    eq(fake.calls.length, callsAfter2, "permanent enqueue failure is not retried");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4l. R-05 failed task with no remote outbox: not_acked:outbox_missing finalizes ackedAt (audit reason kept); other reasons still retry", async () => {
  const rt = makeRuntime("t4l-outbox-missing");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "outbox-missing");
    const task = await relaySeedTask(rt, fx);
    const detail = "远程驻点已停用，任务未投递";
    expectOk(engine.updateStationTaskState(task.taskId, {
      status: "failed", errorCode: "RUNTIME_NODE_DISABLED", errorDetail: detail, lastError: detail, completedAt: new Date().toISOString(),
    }, "station-relay"), "seed legacy locally-failed unacked row");
    eq(getTask(engine, task.taskId).ackedAt, null);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    let acks = 0;
    let mode = "inbox";
    fake.on("ack", () => {
      acks += 1;
      if (mode === "inbox") return { ok: true, data: { status: "not_acked", acked: false, moved: false, taskId: task.taskId, reason: "inbox" } };
      return { ok: true, data: { status: "not_acked", acked: false, moved: false, taskId: task.taskId, reason: "outbox_missing" } };
    });
    fake.on("status", () => { throw new Error("failed terminal task must not fetch status"); });

    // reason=inbox: remote may still produce an outbox -> must NOT finalize; retried.
    let summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(acks, 1);
    eq(getTask(engine, task.taskId).ackedAt, null, "not_acked:inbox must not be finalized");
    eq(summary.errors.length, 1);
    ok(summary.errors[0].includes(`${task.taskId}:ack:not_acked:inbox`), summary.errors[0]);

    // explicit outbox_missing: no remote outbox will ever exist -> finalize locally, keep audit fields.
    mode = "outbox_missing";
    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(acks, 2);
    eq(summary.errors.length, 0, `outbox_missing finalized silently: ${summary.errors.join("; ")}`);
    const t = getTask(engine, task.taskId);
    ok(typeof t.ackedAt === "string", "outbox_missing marks ackedAt");
    eq(t.status, "failed");
    eq(t.errorCode, "RUNTIME_NODE_DISABLED", "audit errorCode kept");
    eq(t.errorDetail, detail, "audit errorDetail kept");
    eq(t.lastError, detail, "audit lastError kept");
    const callsAfter = fake.calls.length;
    await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(acks, 2, "no repeat SSH ack after outbox_missing finalized");
    eq(fake.calls.length, callsAfter, "terminal acked row sends nothing on later polls");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T4m. R-05 per-node backoff isolation: a failing station streak no longer slows a healthy station's timer polls", async () => {
  const rt = makeRuntime("t4m-node-backoff");
  const { engine, handle } = rt;
  try {
    const fxBad = relayFixture(rt, "backoff-bad");
    const fxGood = relayFixture(rt, "backoff-good");
    const badTask = await relaySeedTask(rt, fxBad);
    const goodTask = await relaySeedTask(rt, fxGood);
    const fake = makeFakeTransport();
    let badStatus = 0;
    let goodStatus = 0;
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", (payload) => {
      const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
      if (ids.includes(badTask.taskId)) {
        badStatus += 1;
        return { ok: false, code: "SSH_TIMEOUT", message: "bad station unreachable" };
      }
      goodStatus += 1;
      return {
        ok: true,
        data: {
          tasks: ids.map((id) => ({
            taskId: id, inbox: false, claimed: false, state: { status: "running" }, stateError: "",
            outboxMeta: { exists: false, sizeBytes: null }, outboxError: "", outboxAcked: false, missing: false,
          })),
          coveredTaskIds: ids,
          truncated: false,
        },
      };
    });
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));

    const pendingTimers = [];
    const timers = {
      set: (fn, ms) => { const h = { fn, ms, cleared: false, fired: false }; pendingTimers.push(h); return h; },
      clear: (h) => { if (h) h.cleared = true; },
    };
    const waitUntil = async (fn, label, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fn()) return;
        await new Promise((r) => setTimeout(r, 5));
      }
      throw new Error(`timeout waiting for ${label}`);
    };
    let nowMs = Date.now();
    const relay = new hostMod.StationRelay({
      engine,
      transport: fake,
      artifactsRoot: join(rt.dir, "t4m-artifacts"),
      now: () => nowMs,
      activePollMs: 120,
      idlePollMs: 600,
      maxBackoffMs: 5000,
      timers,
    });
    const live = () => pendingTimers.filter((h) => !h.cleared);
    const fire = async (h, before) => {
      h.fired = true;
      h.fn();
      await waitUntil(() => pendingTimers.length > before && pendingTimers.slice(before).some((x) => !x.cleared && !x.fired), "relay timer re-armed");
    };
    try {
      relay.start(0);
      eq(live().length, 1, "start arms one timer");
      let h = live()[live().length - 1];
      eq(h.ms, 0);
      let before = pendingTimers.length;
      h.fired = true;
      h.fn();
      await waitUntil(() => badStatus >= 1 && goodStatus >= 1, "round 1 polls both stations");
      await waitUntil(() => pendingTimers.length > before && pendingTimers.slice(before).some((x) => !x.cleared && !x.fired), "timer armed after round 1");
      eq(badStatus, 1);
      eq(goodStatus, 1);
      let next = live()[live().length - 1];
      eq(next.ms, 120, "next timer follows healthy station activePollMs (120ms), not the failing station's 5000ms backoff");

      // 120ms later: only the healthy station is due; the failing station keeps its own backoff.
      nowMs += 125;
      before = pendingTimers.length;
      await fire(next, before);
      await waitUntil(() => goodStatus >= 2, "healthy station polled at its own cadence");
      eq(badStatus, 1, "failing station NOT polled at the healthy 120ms cadence");
      eq(goodStatus, 2);
      next = live()[live().length - 1];
      ok(next.ms <= 120, `healthy cadence preserved (ms=${next.ms})`);

      // Past the failing station's 5000ms backoff: both are polled; bad streak=2 -> 10000ms capped 5000ms.
      nowMs += 5000;
      before = pendingTimers.length;
      await fire(next, before);
      await waitUntil(() => badStatus >= 2 && goodStatus >= 3, "both stations polled once bad backoff expires");
      eq(badStatus, 2);
      eq(goodStatus, 3, "healthy station kept its cadence while the failing station backed off");
      next = live()[live().length - 1];
      eq(next.ms, 120, "healthy cadence preserved after bad streak=2");
    } finally {
      relay.dispose();
      await relay.drain();
    }
  } finally {
    disposeRuntime(rt);
  }
});

// ── T11: blind-review red/orange relay, result transfer, receipt and artifact boundaries ──
await test("T11a. 61 active tasks: batched status coverage, no early ACK/lost on long-running task, late task completes exactly once", async () => {
  const rt = makeRuntime("t11a-batch61");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "batch61");
    const items = [];
    for (let i = 0; i < 61; i += 1) {
      const msg = i === 0 ? fx.msg : postSourceMessage(engine, fx.room.roomId, `批任务源消息-${i}`);
      const data = createTaskFor(engine, fx, { msg });
      attachQueuedReceipt(engine, msg, fx.bot, fx.node, data.task.taskId);
      items.push({ index: i, task: data.task, msg });
    }
    const byId = new Map(items.map((x) => [x.task.taskId, x]));
    const outboxBufs = new Map();
    const acked = new Set();
    let earliestDone = false;
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written", written: true } }));
    fake.on("status", (payload) => {
      const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
      ok(ids.length <= 40, `T11a status batch <= 40 (got ${ids.length})`);
      const entries = ids.map((id) => {
        const x = byId.get(id);
        ok(!!x, `T11a status requested only known taskId ${id}`);
        if (x.index === 0 && !earliestDone) {
          return { taskId: id, inbox: true, claimed: false, state: null, stateError: "", outboxMeta: { exists: false, sizeBytes: null }, outboxError: "", outboxAcked: false, missing: false };
        }
        const reply = x.index === 0 ? "最早任务最终答复-汉" : `任务${x.index}答复-汉`;
        const buf = Buffer.from(JSON.stringify(outboxCompleted(fx.node.nodeId, x.task, reply)), "utf8");
        outboxBufs.set(id, buf);
        return { taskId: id, inbox: false, claimed: false, state: { status: "completed" }, stateError: "", outboxMeta: { exists: true, sizeBytes: buf.length }, outboxError: "", outboxAcked: false, missing: false };
      });
      return {
        ok: true,
        data: { tasks: entries, requestedTaskIds: ids, coveredTaskIds: ids, missingTaskIds: [], requestedCount: ids.length, coveredCount: ids.length, truncated: false, limit: 200 },
      };
    });
    fake.on("fetch_outbox", (payload) => {
      const buf = outboxBufs.get(payload.taskId);
      ok(!!buf, `T11a fetch_outbox known taskId ${payload.taskId}`);
      const offset = Number(payload.offset) || 0;
      const max = Number(payload.maxBytes) || 524288;
      const n = Math.min(max, buf.length - offset);
      return {
        ok: true,
        data: {
          taskId: payload.taskId, exists: true, sizeBytes: buf.length, totalSha256: sha256Hex(buf),
          chunkOffset: offset, chunkBytes: n, chunkBase64: buf.subarray(offset, offset + n).toString("base64"), complete: offset + n >= buf.length,
        },
      };
    });
    fake.on("ack", (payload) => {
      acked.add(payload.taskId);
      return { ok: true, data: { status: "acked", acked: true, moved: true } };
    });
    let summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `T11a poll1 errors: ${summary.errors.join("; ")}`);
    const statusCalls1 = fake.calls.filter((c) => c.op === "status");
    ok(statusCalls1.length >= 2, `T11a 61 tasks need multiple status batches (got ${statusCalls1.length})`);
    for (const c of statusCalls1) ok(c.payload.taskIds.length <= 40, "T11a each status request <= 40 taskIds");
    const coveredIds = new Set();
    for (const c of statusCalls1) for (const id of c.payload.taskIds) coveredIds.add(id);
    eq(coveredIds.size, 61, "T11a all 61 taskIds explicitly covered across batches");
    eq(acked.size, 60, "T11a only 60 completed tasks ACKed; earliest inbox task not ACKed");
    const earliest1 = getTask(engine, items[0].task.taskId);
    eq(earliest1.status, "submitted", "T11a earliest long-running task remains submitted (not lost/failed)");
    eq(earliest1.ackedAt, null, "T11a earliest task ackedAt stays null");
    eq(earliest1.replyMessageId, null, "T11a earliest task has no fabricated reply");
    eq(earliest1.errorCode, "", "T11a earliest task not marked STATION_TASK_LOST");
    for (let i = 1; i < 61; i += 1) {
      const t = getTask(engine, items[i].task.taskId);
      eq(t.status, "replied", `T11a task ${i} replied`);
      ok(typeof t.ackedAt === "string", `T11a task ${i} acked`);
    }
    eq(roomMessageCount(rt, fx.room.roomId), 121, "T11a 61 source messages + 60 replies in poll1");
    const fetches1 = fake.calls.filter((c) => c.op === "fetch_outbox").length;
    eq(fetches1, 60, "T11a each small outbox fetched in one chunk; earliest outbox not fetched");

    // second poll: earliest still in inbox -> no duplicate replies, no ACK, no lost
    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, "T11a poll2 errors");
    eq(getTask(engine, items[0].task.taskId).status, "submitted", "T11a earliest still submitted on poll2");
    eq(acked.size, 60, "T11a poll2 does not ACK earliest or re-ACK others");
    eq(roomMessageCount(rt, fx.room.roomId), 121, "T11a poll2 inserts no duplicate replies");

    // finally earliest finishes -> exactly one reply, remaining task ACKed
    earliestDone = true;
    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, "T11a poll3 errors");
    const earliestFinal = getTask(engine, items[0].task.taskId);
    eq(earliestFinal.status, "replied", "T11a earliest completes after its outbox appears");
    ok(typeof earliestFinal.ackedAt === "string", "T11a earliest finally ACKed after successful reply");
    eq(acked.size, 61, "T11a all 61 tasks ACKed exactly by id");
    eq(roomMessageCount(rt, fx.room.roomId), 122, "T11a 61 source + exactly 61 replies total");
    eq(getMsg(engine, earliestFinal.replyMessageId).body.includes("最早任务最终答复-汉"), true, "T11a earliest reply delivered");
    for (const x of items) eq(stationTaskCount(rt, x.msg.messageId), 1, `T11a one station task per message ${x.index}`);
  } finally {
    disposeRuntime(rt);
  }
});

await test("T11b. chunked fetch_outbox: >1.5MB multibyte reply, 10 outboxes >2MB total, transient missing not failed/ACKed, artifactsWarning appended", async () => {
  const rt = makeRuntime("t11b-largeoutbox");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "largeoutbox");
    const items = [];
    const replyTexts = [];
    for (let i = 0; i < 10; i += 1) {
      const msg = i === 0 ? fx.msg : postSourceMessage(engine, fx.room.roomId, `大结果源消息-${i}`);
      const data = createTaskFor(engine, fx, { msg });
      attachQueuedReceipt(engine, msg, fx.bot, fx.node, data.task.taskId);
      const replyText = i === 0 ? "第一行：汉字答复✓".repeat(90000) : "小答复汉".repeat(15000);
      replyTexts.push(replyText);
      items.push({ index: i, task: data.task, msg, replyText });
    }
    const byId = new Map(items.map((x) => [x.task.taskId, x]));
    const outboxBufs = new Map();
    const acked = new Set();
    let missingOnce = true;
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", (payload) => {
      const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
      const entries = ids.map((id) => {
        const x = byId.get(id);
        ok(!!x, `T11b known taskId ${id}`);
        const extra = x.index === 0 ? { artifactsWarning: "workspace 文件超过 2000 个，未生成产物清单" } : {};
        const ob = outboxCompleted(fx.node.nodeId, x.task, x.replyText, extra);
        const buf = Buffer.from(JSON.stringify(ob), "utf8");
        outboxBufs.set(id, buf);
        return { taskId: id, inbox: false, claimed: false, state: { status: "completed" }, stateError: "", outboxMeta: { exists: true, sizeBytes: buf.length }, outboxError: "", outboxAcked: false, missing: false };
      });
      return { ok: true, data: { tasks: entries, coveredTaskIds: ids, truncated: false } };
    });
    fake.on("fetch_outbox", (payload) => {
      eq(payload.maxBytes, 524288, "T11b outbox chunk request maxBytes is 512 KiB");
      if (payload.taskId === items[0].task.taskId && missingOnce) {
        missingOnce = false;
        return { ok: false, code: "OUTBOX_NOT_FOUND", message: "outbox not written yet" };
      }
      const buf = outboxBufs.get(payload.taskId);
      ok(!!buf, `T11b fetch_outbox buffer ${payload.taskId}`);
      const offset = Number(payload.offset) || 0;
      const max = Number(payload.maxBytes) || 524288;
      const n = Math.min(max, buf.length - offset);
      return {
        ok: true,
        data: {
          taskId: payload.taskId, exists: true, sizeBytes: buf.length, totalSha256: sha256Hex(buf),
          chunkOffset: offset, chunkBytes: n, chunkBase64: buf.subarray(offset, offset + n).toString("base64"), complete: offset + n >= buf.length,
        },
      };
    });
    fake.on("ack", (payload) => {
      acked.add(payload.taskId);
      return { ok: true, data: { status: "acked", acked: true } };
    });
    let summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 1, "T11b poll1 reports one transient OUTBOX_NOT_FOUND");
    ok(summary.errors[0].includes("OUTBOX_NOT_FOUND"), `T11b poll1 error text: ${summary.errors[0]}`);
    const big1 = getTask(engine, items[0].task.taskId);
    eq(big1.status, "submitted", "T11b transient OUTBOX_NOT_FOUND leaves task nonterminal submitted (not failed)");
    eq(big1.ackedAt, null, "T11b transient OUTBOX_NOT_FOUND does NOT ACK");
    eq(big1.replyMessageId, null, "T11b no reply fabricated on transient missing");
    eq(acked.size, 9, "T11b other 9 tasks replied+ACKed in poll1");
    const outboxSizes = [...outboxBufs.values()].map((b) => b.length);
    const totalBytes = outboxSizes.reduce((a, b) => a + b, 0);
    ok(Buffer.byteLength(replyTexts[0], "utf8") > 1.5 * 1024 * 1024, "T11b single reply >1.5MB in UTF-8 bytes");
    ok(totalBytes > 2 * 1024 * 1024, `T11b 10 outboxes total >2MB (got ${totalBytes})`);

    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `T11b poll2 errors: ${summary.errors.join("; ")}`);
    eq(acked.size, 10, "T11b all 10 tasks ACKed after big reply recovered");
    const big = getTask(engine, items[0].task.taskId);
    eq(big.status, "replied", "T11b big task replied");
    eq(big.resultText, replyTexts[0], "T11b resultText stores exact big reply without warning suffix");
    const bigReply = getMsg(engine, big.replyMessageId);
    ok(bigReply.body.startsWith(replyTexts[0]), "T11b full big reply delivered intact with multibyte chars");
    ok(bigReply.body.includes("产物清单未生成：workspace 文件超过 2000 个，未生成产物清单；任务答复仍完整回传"), "T11b artifactsWarning appended to reply body");
    deep(big.resultJson, { ...big.resultJson, artifactsWarning: "workspace 文件超过 2000 个，未生成产物清单" }, "T11b artifactsWarning persisted in resultJson");
    for (let i = 1; i < 10; i += 1) {
      const t = getTask(engine, items[i].task.taskId);
      eq(t.status, "replied", `T11b task ${i} replied`);
      eq(t.resultText, replyTexts[i], `T11b task ${i} exact replyText`);
      ok(typeof t.ackedAt === "string", `T11b task ${i} acked`);
    }
    const bigCalls = fake.calls.filter((c) => c.op === "fetch_outbox" && c.payload.taskId === items[0].task.taskId);
    ok(bigCalls.filter((c) => c.payload.offset === 0).length >= 2, "T11b big reply fetched in multiple chunks (including retry after missing)");
    ok(bigCalls.some((c) => c.payload.offset === 524288), "T11b big reply second chunk offset 524288");
    eq(roomMessageCount(rt, fx.room.roomId), 20, "T11b 10 source + exactly 10 replies; no duplicates");
    eq(fake.calls.filter((c) => c.op === "fetch_outbox").length > 10, true, "T11b outbox result fetch is chunked across multiple calls");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T11b2. real worker prefixed artifactsWarning: single prefix in reply body, task DTO exposes it, target receipt + reply deliveryDetail carry additive warning, old local target untouched, idempotent", async () => {
  const rt = makeRuntime("t11b2-warning");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "warning");
    const task = await relaySeedTask(rt, fx);
    const beforeMsg = getMsg(engine, fx.msg.messageId);
    const localTarget = {
      membershipId: "pmb_local_only", botId: "bot_local_only", botName: "本地BOT",
      role: "worker", hostSessionId: "host-local", autoSpawned: false, status: "delivered",
    };
    expectOk(
      engine.updateRoomMessageDelivery(fx.msg.messageId, "partial", { ...beforeMsg.deliveryDetail, targets: [...targetsOf(beforeMsg), localTarget] }),
      "seed local target alongside remote receipt",
    );
    const warning = "产物清单未生成：工作区文件数量超过上限";
    const replyText = "真实 worker 答复正文（保真）";
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    const outbox = outboxCompleted(fx.node.nodeId, task, replyText, { artifactsWarning: warning, workerVersion: "1.1.0" });
    const buf = Buffer.from(JSON.stringify(outbox), "utf8");
    fake.on("status", (payload) => {
      const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
      return {
        ok: true,
        data: {
          coveredTaskIds: ids,
          truncated: false,
          tasks: ids.map((id) => ({ taskId: id, inbox: false, state: { status: "completed" }, outboxMeta: { exists: true, sizeBytes: buf.length }, outboxAcked: false, missing: false })),
        },
      };
    });
    fake.on("fetch_outbox", (payload) => {
      const offset = Number(payload.offset) || 0;
      const max = Number(payload.maxBytes) || 524288;
      const n = Math.min(max, buf.length - offset);
      return {
        ok: true,
        data: {
          taskId: payload.taskId, exists: true, sizeBytes: buf.length, totalSha256: sha256Hex(buf),
          chunkOffset: offset, chunkBytes: n, chunkBase64: buf.subarray(offset, offset + n).toString("base64"), complete: offset + n >= buf.length,
        },
      };
    });
    let acks = 0;
    fake.on("ack", () => { acks += 1; return { ok: true, data: { status: "acked", acked: true } }; });
    let summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `T11b2 poll errors: ${summary.errors.join("; ")}`);
    const t = getTask(engine, task.taskId);
    eq(t.status, "replied");
    eq(t.resultText, replyText, "T11b2 resultText stores raw reply without suffix");
    eq(t.resultJson.artifactsWarning, warning, "T11b2 resultJson keeps the real prefixed warning");
    const reply = getMsg(engine, t.replyMessageId);
    eq(reply.body.split("产物清单未生成").length - 1, 1, "T11b2 reply body contains the warning prefix exactly once");
    ok(reply.body.includes("产物清单未生成：工作区文件数量超过上限；任务答复仍完整回传"), "T11b2 prefixed warning appended once with suffix");
    ok(reply.body.startsWith(replyText), "T11b2 reply text preserved at the head");
    eq(reply.deliveryDetail.artifactsWarning, warning, "T11b2 reply message deliveryDetail carries additive warning");
    const src = getMsg(engine, fx.msg.messageId);
    const targets = targetsOf(src);
    eq(targets.length, 2, "T11b2 source message keeps local + remote targets");
    const localAfter = targets.find((x) => x.botId === "bot_local_only");
    const remoteAfter = targets.find((x) => x.taskId === task.taskId);
    deep(localAfter, localTarget, "T11b2 local target without taskId untouched");
    ok(Boolean(remoteAfter), "T11b2 remote target still present");
    eq(remoteAfter.status, "delivered");
    eq(remoteAfter.remoteState, "replied");
    eq(remoteAfter.artifactsWarning, warning, "T11b2 remote target receipt carries artifactsWarning matched by taskId");

    const r = await callApi(handle, "GET", `/stations/${fx.node.nodeId}/tasks?limit=10`);
    const tasksUi = apiData(r, "GET tasks with warning");
    eq(tasksUi[0].taskId, task.taskId);
    eq(tasksUi[0].artifactsWarning, warning, "T11b2 task DTO exposes artifactsWarning");
    eq(tasksUi[0].resultJson.artifactsWarning, warning, "T11b2 task DTO resultJson still carries warning");

    const msgCountBefore = roomMessageCount(rt, fx.room.roomId);
    const remoteReceipt = () => targetsOf(getMsg(engine, fx.msg.messageId)).find((x) => x.taskId === task.taskId);
    const receiptBefore = JSON.stringify(remoteReceipt());
    const outcomeBefore = getMsg(engine, fx.msg.messageId).deliveryDetail.outcomeUpdatedAt;
    summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `T11b2 poll2 errors: ${summary.errors.join("; ")}`);
    eq(acks, 1, "T11b2 second poll does not ACK again");
    eq(roomMessageCount(rt, fx.room.roomId), msgCountBefore, "T11b2 second poll adds no reply");
    eq(JSON.stringify(remoteReceipt()), receiptBefore, "T11b2 remote target receipt unchanged on re-poll");
    eq(getMsg(engine, fx.msg.messageId).deliveryDetail.outcomeUpdatedAt, outcomeBefore, "T11b2 satisfied reconcile does not rewrite receipt");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T11e. Invoke-Status.worker refreshes cached worker_state_json: narrow throttled write, probe fields/events untouched, no extra SSH, missing worker tolerated", async () => {
  const rt = makeRuntime("t11e-worker-cache");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "workercache");
    const nodeId = fx.node.nodeId;
    const probeAt = "2026-12-19T00:00:00.000Z";
    expectOk(engine.recordRuntimeNodeProbe(nodeId, {
      status: "ready",
      detail: "已就绪（探测快照）",
      workerState: {
        exists: true, alive: true, fresh: true, pid: 111, heartbeatAt: probeAt, stale: false,
        version: "1.1.0", checkedAt: probeAt, source: "probe",
        workspace: { count: 5, limit: 2000, overLimit: false, truncated: false, checkedAt: probeAt },
      },
    }, "owner"), "seed probe snapshot");
    const before = getNode(engine, nodeId);
    const probeEventsBefore = countRows(rt.dir, "SELECT count(*) AS n FROM sf_events WHERE type = 'station.probe_recorded'");
    const task = await relaySeedTask(rt, fx);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    let heartbeatAt = new Date().toISOString();
    let statusCalls = 0;
    fake.on("status", () => {
      statusCalls += 1;
      return {
        ok: true,
        data: {
          coveredTaskIds: [task.taskId],
          truncated: false,
          worker: {
            exists: true, pid: 222, pidAlive: true, heartbeatAt, stale: false, alive: true, version: "1.1.0",
            state: {
              state: "running", pid: 222, version: "1.1.0", heartbeatAt,
              workspace: { count: 2001, limit: 2000, overLimit: true, truncated: true, ignoredDirs: ["node_modules"], checkedAt: heartbeatAt },
            },
          },
          tasks: [{ taskId: task.taskId, state: { status: "running" }, outboxMeta: { exists: false, sizeBytes: null }, outboxAcked: false, missing: false }],
        },
      };
    });
    let summary = await handle.stationRelay.pollStation(nodeId, { force: true });
    eq(summary.errors.length, 0, `T11e poll1 errors: ${summary.errors.join("; ")}`);
    const callsAfterPoll1 = fake.calls.length;
    const c1 = getNode(engine, nodeId);
    eq(c1.workerState.heartbeatAt, heartbeatAt, "T11e worker heartbeat refreshed from status.worker");
    eq(c1.workerState.version, "1.1.0");
    eq(c1.workerState.state, "running", "T11e worker phase extracted from worker.json.state");
    eq(c1.workerState.source, "status");
    eq(c1.workerState.exists, true);
    eq(c1.workerState.alive, true);
    eq(c1.workerState.fresh, true);
    ok(c1.workerState.workspace && c1.workerState.workspace.count === 2001 && c1.workerState.workspace.overLimit === true, "T11e workspace summary cached from status");
    ok(Number.isFinite(Date.parse(c1.workerState.checkedAt)) && c1.workerState.checkedAt !== probeAt, "T11e checkedAt moves to the status snapshot time");
    eq(c1.lastProbeStatus, before.lastProbeStatus, "T11e cache write keeps lastProbeStatus");
    eq(c1.lastProbeDetail, before.lastProbeDetail, "T11e cache write keeps lastProbeDetail");
    eq(c1.lastProbeAt, before.lastProbeAt, "T11e cache write keeps lastProbeAt");
    eq(c1.lastInitAt, before.lastInitAt, "T11e cache write keeps lastInitAt");
    eq(countRows(rt.dir, "SELECT count(*) AS n FROM sf_events WHERE type = 'station.probe_recorded'"), probeEventsBefore, "T11e status cache writes no probe event");
    eq(fake.calls.filter((c) => c.op === "status").length, statusCalls, "T11e cache refresh adds no transport call (status only)");
    const checked1 = c1.workerState.checkedAt;

    summary = await handle.stationRelay.pollStation(nodeId, { force: true });
    eq(summary.errors.length, 0, `T11e poll2 errors: ${summary.errors.join("; ")}`);
    const c2 = getNode(engine, nodeId);
    eq(c2.workerState.checkedAt, checked1, "T11e same heartbeatAt within 30s does not rewrite checkedAt");
    eq(fake.calls.length, callsAfterPoll1 + 1, "T11e cache refresh adds no transport call beyond normal status poll");

    heartbeatAt = new Date(Date.now() + 1000).toISOString();
    summary = await handle.stationRelay.pollStation(nodeId, { force: true });
    eq(summary.errors.length, 0, `T11e poll3 errors: ${summary.errors.join("; ")}`);
    const c3 = getNode(engine, nodeId);
    eq(c3.workerState.heartbeatAt, heartbeatAt, "T11e new heartbeat refreshes cached worker state");
    ok(Date.parse(c3.workerState.checkedAt) >= Date.parse(checked1), "T11e checkedAt does not move backwards");
    eq(c3.lastProbeAt, before.lastProbeAt, "T11e lastProbeAt remains the probe time");

    fake.on("status", () => ({
      ok: true,
      data: {
        coveredTaskIds: [task.taskId],
        truncated: false,
        tasks: [{ taskId: task.taskId, state: { status: "running" }, outboxMeta: { exists: false, sizeBytes: null }, outboxAcked: false, missing: false }],
      },
    }));
    const beforeNoWorker = getNode(engine, nodeId).workerState;
    summary = await handle.stationRelay.pollStation(nodeId, { force: true });
    eq(summary.errors.length, 0, `T11e poll without worker errors: ${summary.errors.join("; ")}`);
    deep(getNode(engine, nodeId).workerState, beforeNoWorker, "T11e status without worker leaves cached workerState untouched");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T11c. terminal receipt recovery: replied/failed stale queued target repaired without re-reply; strict taskId match leaves local/no-taskId targets untouched; missing target appended", async () => {
  const rt = makeRuntime("t11c-receipts");
  const { engine, handle } = rt;
  try {
    // 1) replied task, stale queued target, acked already -> reconcile still runs without SSH and without re-reply
    const fx1 = relayFixture(rt, "receipt-replied");
    const d1 = createTaskFor(engine, fx1);
    attachQueuedReceipt(engine, fx1.msg, fx1.bot, fx1.node, d1.task.taskId);
    const completed1 = expectOk(engine.completeStationTaskWithReply(d1.task.taskId, { body: "已落库的唯一回复" }, { resultText: "已落库的唯一回复" }), "T11c direct complete replied");
    expectOk(engine.updateStationTaskState(d1.task.taskId, { ackedAt: new Date().toISOString() }, "station-relay"), "T11c ack replied task");
    const fake1 = makeFakeTransport();
    handle.stationRelay.setTransport(fake1);
    let summary = await handle.stationRelay.pollStation(fx1.node.nodeId, { force: true });
    eq(summary.errors.length, 0, "T11c poll replied errors");
    eq(fake1.calls.length, 0, "T11c receipt recovery needs no SSH call for acked task");
    let got = findReceipt(engine, fx1.msg.messageId);
    eq(got.msg.deliveryStatus, "delivered", "T11c replied receipt deliveryStatus delivered");
    eq(got.target.status, "delivered", "T11c replied target delivered");
    eq(got.target.remoteState, "replied", "T11c replied target remoteState replied");
    eq(got.target.taskId, d1.task.taskId);
    eq(got.target.nodeId, fx1.node.nodeId);
    eq(got.target.nodeName, fx1.node.name);
    eq(roomMessageCount(rt, fx1.room.roomId), 2, "T11c replied recovery inserted no extra reply");
    eq(completed1.createdReply, true);
    summary = await handle.stationRelay.pollStation(fx1.node.nodeId, { force: true });
    eq(roomMessageCount(rt, fx1.room.roomId), 2, "T11c second poll still exactly one reply");
    eq(summary.errors.length, 0);

    // 2) failed task, stale queued target, acked -> failed receipt repaired without reply
    const fx2 = relayFixture(rt, "receipt-failed");
    const d2 = createTaskFor(engine, fx2);
    attachQueuedReceipt(engine, fx2.msg, fx2.bot, fx2.node, d2.task.taskId);
    expectOk(engine.updateStationTaskState(d2.task.taskId, { status: "failed", errorCode: "WORKER_TIMEOUT", errorDetail: "远端执行超时" }, "station-relay"), "T11c mark failed");
    expectOk(engine.updateStationTaskState(d2.task.taskId, { ackedAt: new Date().toISOString() }, "station-relay"), "T11c ack failed task");
    const fake2 = makeFakeTransport();
    handle.stationRelay.setTransport(fake2);
    summary = await handle.stationRelay.pollStation(fx2.node.nodeId, { force: true });
    eq(summary.errors.length, 0, "T11c poll failed errors");
    eq(fake2.calls.length, 0, "T11c failed receipt recovery makes no SSH call");
    got = findReceipt(engine, fx2.msg.messageId);
    eq(got.msg.deliveryStatus, "failed", "T11c failed receipt deliveryStatus failed");
    eq(got.target.status, "failed");
    eq(got.target.remoteState, "failed");
    eq(got.target.code, "WORKER_TIMEOUT");
    ok(String(got.target.reason || "").includes("超时"), "T11c failed reason preserved");
    eq(roomMessageCount(rt, fx2.room.roomId), 1, "T11c failed task never fabricates a reply");

    // 3) strict taskId match: same-bot local target without taskId stays untouched; remote target repaired
    const fx3 = relayFixture(rt, "receipt-strict");
    const d3 = createTaskFor(engine, fx3);
    attachQueuedReceipt(engine, fx3.msg, fx3.bot, fx3.node, d3.task.taskId);
    const msg3 = getMsg(engine, fx3.msg.messageId);
    const localTarget = { membershipId: fx3.mem.membershipId, botId: fx3.bot.botId, botName: fx3.bot.name, role: "worker", hostSessionId: null, autoSpawned: false, status: "queued" };
    const remoteTarget = targetsOf(msg3)[0];
    expectOk(engine.updateRoomMessageDelivery(msg3.messageId, "queued", { ...msg3.deliveryDetail, targets: [localTarget, remoteTarget] }), "T11c add local target no taskId");
    expectOk(engine.completeStationTaskWithReply(d3.task.taskId, { body: "严格 taskId 匹配的唯一回复" }, { resultText: "严格 taskId 匹配的唯一回复" }), "T11c complete strict task");
    expectOk(engine.updateStationTaskState(d3.task.taskId, { ackedAt: new Date().toISOString() }, "station-relay"), "T11c ack strict task");
    handle.stationRelay.setTransport(makeFakeTransport());
    summary = await handle.stationRelay.pollStation(fx3.node.nodeId, { force: true });
    eq(summary.errors.length, 0);
    const msg3After = getMsg(engine, fx3.msg.messageId);
    const targets3 = targetsOf(msg3After);
    eq(targets3.length, 2, "T11c strict match keeps both local and remote targets");
    deep(targets3[0], localTarget, "T11c local target without taskId untouched (no botId fallback write)");
    eq(targets3[1].status, "delivered", "T11c remote target repaired strictly by taskId");
    eq(targets3[1].remoteState, "replied");
    eq(msg3After.deliveryDetail.senderOrigin, "human_owner", "T11c other delivery detail fields preserved");
    eq(roomMessageCount(rt, fx3.room.roomId), 2, "T11c strict task reply once");

    // 4) missing target entirely (message had only a local target no taskId) -> append remote target, local untouched
    const fx4 = relayFixture(rt, "receipt-missing");
    const d4 = createTaskFor(engine, fx4);
    const msg4 = getMsg(engine, fx4.msg.messageId);
    const localOnly = { membershipId: fx4.mem.membershipId, botId: fx4.bot.botId, botName: fx4.bot.name, role: "worker", hostSessionId: null, autoSpawned: false, status: "queued" };
    expectOk(engine.updateRoomMessageDelivery(msg4.messageId, "queued", { senderOrigin: "human_owner", targets: [localOnly], threadId: fx4.msg.threadId || msg4.messageId, hopCount: 0 }), "T11c seed local-only receipt");
    expectOk(engine.completeStationTaskWithReply(d4.task.taskId, { body: "缺失 target 时回补" }, { resultText: "缺失 target 时回补" }), "T11c complete missing-target task");
    expectOk(engine.updateStationTaskState(d4.task.taskId, { ackedAt: new Date().toISOString() }, "station-relay"), "T11c ack missing-target task");
    handle.stationRelay.setTransport(makeFakeTransport());
    summary = await handle.stationRelay.pollStation(fx4.node.nodeId, { force: true });
    eq(summary.errors.length, 0);
    const targets4 = targetsOf(getMsg(engine, fx4.msg.messageId));
    eq(targets4.length, 2, "T11c missing target appended");
    deep(targets4[0], localOnly, "T11c local-only target untouched");
    eq(targets4[1].taskId, d4.task.taskId);
    eq(targets4[1].status, "delivered");
    eq(targets4[1].remoteState, "replied");
    eq(roomMessageCount(rt, fx4.room.roomId), 2, "T11c missing-target recovery still one reply");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T11d. artifact overwrite safety: existing different regular file preserved with localError; same hash idempotent success", async () => {
  const rt = makeRuntime("t11d-artifact-overwrite");
  const { engine, handle } = rt;
  try {
    const fx = relayFixture(rt, "artifact-overwrite");
    const msg2 = postSourceMessage(engine, fx.room.roomId, "产物覆盖保护任务 B");
    const d1 = createTaskFor(engine, fx);
    attachQueuedReceipt(engine, fx.msg, fx.bot, fx.node, d1.task.taskId);
    const d2 = createTaskFor(engine, fx, { msg: msg2 });
    attachQueuedReceipt(engine, msg2, fx.bot, fx.node, d2.task.taskId);
    const bytes = Buffer.from("新产物内容：不覆盖已有文件 ✓\n".repeat(200), "utf8");
    const expectedSha = sha256Hex(bytes);
    const destFor = (taskId) => join(rt.dir, "station-artifacts", fx.node.nodeId, taskId, "out", "result.txt");
    const dest1 = destFor(d1.task.taskId);
    const dest2 = destFor(d2.task.taskId);
    for (const dest of [dest1, dest2]) mkdirSync(join(dest, ".."), { recursive: true });
    writeFileSync(dest1, "既有不同内容，必须保留", "utf8");
    writeFileSync(dest2, bytes);
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    const outboxFor = (x, text) => outboxCompleted(fx.node.nodeId, x.task, text, {
      artifacts: [{ relPath: "out/result.txt", sizeBytes: bytes.length, sha256: expectedSha, transferable: true }],
    });
    fake.on("status", (payload) => {
      const ids = Array.isArray(payload.taskIds) ? payload.taskIds : [];
      const tasks = ids.map((id) => {
        if (id === d1.task.taskId) return { taskId: id, state: { status: "completed" }, outboxMeta: { exists: true, sizeBytes: 1000 }, outboxAcked: false, inbox: false, claimed: false, missing: false };
        return { taskId: id, state: { status: "completed" }, outboxMeta: { exists: true, sizeBytes: 1000 }, outboxAcked: false, inbox: false, claimed: false, missing: false };
      });
      return { ok: true, data: { tasks, coveredTaskIds: ids, truncated: false } };
    });
    const bufs = {
      [d1.task.taskId]: Buffer.from(JSON.stringify(outboxFor(d1, "任务 A 正文")), "utf8"),
      [d2.task.taskId]: Buffer.from(JSON.stringify(outboxFor(d2, "任务 B 正文")), "utf8"),
    };
    fake.on("fetch_outbox", (payload) => {
      const buf = bufs[payload.taskId];
      const offset = Number(payload.offset) || 0;
      const n = Math.min(Number(payload.maxBytes) || 524288, buf.length - offset);
      return { ok: true, data: { taskId: payload.taskId, exists: true, sizeBytes: buf.length, totalSha256: sha256Hex(buf), chunkOffset: offset, chunkBytes: n, chunkBase64: buf.subarray(offset, offset + n).toString("base64"), complete: offset + n >= buf.length } };
    });
    fake.on("fetch_artifact", (payload) => {
      const max = Number(payload.maxBytes) || 524288;
      const offset = Number(payload.offset) || 0;
      const n = Math.min(max, bytes.length - offset);
      return { ok: true, data: { taskId: payload.taskId, relPath: payload.relPath, sizeBytes: bytes.length, sha256: expectedSha, chunkOffset: offset, chunkBytes: n, chunkBase64: bytes.subarray(offset, offset + n).toString("base64"), complete: offset + n >= bytes.length } };
    });
    fake.on("ack", () => ({ ok: true, data: { status: "acked", acked: true } }));
    const summary = await handle.stationRelay.pollStation(fx.node.nodeId, { force: true });
    eq(summary.errors.length, 0, `T11d poll errors: ${summary.errors.join("; ")}`);
    const t1 = getTask(engine, d1.task.taskId);
    eq(t1.status, "replied", "T11d task A still replied despite artifact write refusal");
    eq(t1.artifacts[0].localPath, undefined, "T11d task A no localPath when destination differs");
    ok(String(t1.artifacts[0].localError || "").includes("不覆盖已有文件"), `T11d task A localError lacks overwrite phrase: ${t1.artifacts[0].localError}`);
    eq(readFileSync(dest1, "utf8"), "既有不同内容，必须保留", "T11d pre-existing different regular file bytes unchanged");
    const reply1 = getMsg(engine, t1.replyMessageId);
    ok(reply1.body.includes("任务 A 正文") && reply1.body.includes("未回传") && reply1.body.includes("不覆盖已有文件"), "T11d reply A delivered with honest non-transfer note");
    const t2 = getTask(engine, d2.task.taskId);
    eq(t2.status, "replied");
    eq(t2.artifacts[0].localPath, dest2, "T11d same-content existing artifact idempotent localPath");
    eq(t2.artifacts[0].localError, undefined);
    eq(sha256Hex(readFileSync(dest2)), expectedSha, "T11d same-content existing artifact remains intact");
    const reply2 = getMsg(engine, t2.replyMessageId);
    ok(reply2.body.includes("任务 B 正文") && reply2.body.includes("已回传"), "T11d reply B delivered");
    eq(roomMessageCount(rt, fx.room.roomId), 4, "T11d 2 source + 2 replies");
  } finally {
    disposeRuntime(rt);
  }
});

// ── T5: Dispatcher + Relay integration ─────────────────────────────────────────
function seedRoleBot(engine, projectId, projectKey, name, role = "worker") {
  const bot = seedBot(engine, name);
  const sess = expectOk(
    engine.upsertSession({ host: "dsh", sessionId: `host-${bot.botId}`, botId: bot.botId, projectId, title: `${name} 会话` }),
    "upsert session",
  );
  const mem = expectOk(
    engine.assignProjectRole({
      projectKey,
      botId: bot.botId,
      role,
      sessionTitle: sess.title,
      sessionUid: sess.sessionUid,
      assignedBy: "owner",
    }),
    "assign project role",
  );
  return { bot, sess, mem };
}
function seedSeatForBot(engine, projectId, projectKey, bot, title, streamId = null) {
  const sess = expectOk(
    engine.upsertSession({
      host: "dsh",
      sessionId: `host-${bot.botId}-${Math.random().toString(36).slice(2, 10)}`,
      botId: bot.botId,
      projectId,
      title,
    }),
    "upsert seat session",
  );
  const mem = expectOk(
    engine.assignProjectRole({
      projectKey,
      botId: bot.botId,
      role: "worker",
      ...(streamId ? { streamId } : {}),
      sessionTitle: sess.title,
      sessionUid: sess.sessionUid,
      assignedBy: "owner",
    }),
    "assign seat membership",
  );
  return { sess, mem };
}
function detachMembershipSession(dir, membershipId) {
  withRawDb(dir, (db) => {
    db.prepare("UPDATE sf_project_memberships SET session_uid = NULL WHERE membership_id = ?").run(membershipId);
  });
}
async function postAndDispatch(handle, payload) {
  const raw = handle.engine.postRoomMessage(payload);
  const data = expectOk(raw, "postRoomMessage dispatch");
  await handle.outbox.flush(raw.effects);
  return getMsg(handle.engine, data.messageId);
}

await test("T5a. dispatcher remote binding: synchronous queued task + receipt fields, replay idempotent, relay completes once, post-reply replay delivered", async () => {
  const rt = makeRuntime("t5a-remote");
  const { engine, handle } = rt;
  try {
    const proj = expectOk(engine.createProject({ name: "远端推进组项目", type: "code" }, "owner"));
    const projDetail = expectOk(engine.getProjectDetail(proj.projectId));
    const room = projDetail.steeringRoom ?? expectOk(engine.createRoom(proj.projectId, "远端推进组房间", "", "owner"));
    const node = seedNode(engine, "推进组远端驻点", { workDir: "D:\\app\\sf-t5a" });
    const remote = seedRoleBot(engine, proj.projectId, proj.key, "远端执行BOT", "worker");
    expectOk(engine.setMembershipRuntimeNode(remote.mem.membershipId, node.nodeId, "owner"), "bind remote member session");
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    const message = await postAndDispatch(handle, {
      roomId: room.roomId,
      actor: "owner",
      kind: "decision",
      body: "@远端执行BOT 请在远端工作目录创建验证文件并回复",
      mentions: [`bot:${remote.bot.botId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(fake.calls.length, 0, "dispatcher performs ZERO SSH/transport calls synchronously (relay only)");
    eq(stationTaskCount(rt, message.messageId), 1, "exactly one station task created");
    const tasks = expectOk(engine.listStationTasks({ limit: 10 }));
    eq(tasks.length, 1);
    const task = tasks[0];
    eq(task.status, "queued");
    eq(task.nodeId, node.nodeId);
    eq(task.botId, remote.bot.botId);
    eq(task.roomMessageId, message.messageId);
    eq(task.threadId, message.threadId || message.messageId);
    eq(task.membershipId, remote.mem.membershipId);
    eq(task.nodeName, "推进组远端驻点");
    ok(task.promptText.includes("远程驻点") && task.promptText.includes("推进组远端驻点") && task.promptText.includes("远端执行BOT"));
    ok(task.promptText.includes("当远程工作目录") || task.promptText.includes("当前远程工作目录"));
    ok(task.promptText.includes("不要对外发送消息"));
    ok(task.promptText.includes("superfish_post_steering") && task.promptText.includes("不可用"), "prompt explains local tools unavailable");
    ok(!task.promptText.includes("请调用 superfish_post_steering"), "does not reuse local call instruction");
    ok(task.promptText.includes("请在远端工作目录创建验证文件并回复"), "original message body carried into remote prompt");
    ok(task.promptText.includes("when") || task.promptText.includes("期望表现") || task.promptText.includes("适用场景"), "bot version summary present");
    eq(message.deliveryStatus, "queued", "single remote target: message status queued");
    eq(message.deliveryDetail.targets.length, 1);
    let target = message.deliveryDetail.targets[0];
    eq(target.taskId, task.taskId);
    eq(target.nodeId, node.nodeId);
    eq(target.nodeName, "推进组远端驻点");
    eq(target.remoteState, "queued");
    eq(target.status, "queued");
    eq(target.botId, remote.bot.botId);
    eq(target.membershipId, remote.mem.membershipId);
    eq(target.role, "worker");

    // replay dispatch (second outbox/fallback/retry) -> no new task, no SSH, same receipt
    const replay1 = await handle.steeringDispatcher.dispatchSteeringMessage({ roomId: room.roomId, messageId: message.messageId, projectId: proj.projectId });
    eq(replay1.status, "queued");
    eq(replay1.targets.length, 1);
    eq(replay1.targets[0].taskId, task.taskId);
    eq(replay1.targets[0].remoteState, "queued");
    eq(stationTaskCount(rt, message.messageId), 1);
    eq(fake.calls.length, 0);
    const msgAfterReplay = getMsg(engine, message.messageId);
    eq(msgAfterReplay.deliveryStatus, "queued");
    eq(msgAfterReplay.deliveryDetail.targets.length, 1);
    eq(roomMessageCount(rt, room.roomId), 1, "no BOT reply before relay");

    // relay completes the task with fake transport
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", () => ({
      ok: true,
      data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(node.nodeId, task, "远端的最终答复"), outboxAcked: false }] },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    const summary = await handle.stationRelay.pollStation(node.nodeId, { force: true });
    eq(summary.errors.length, 0, `relay errors: ${summary.errors.join("; ")}`);
    const repliedTask = getTask(engine, task.taskId);
    eq(repliedTask.status, "replied");
    const msgDone = getMsg(engine, message.messageId);
    eq(msgDone.deliveryStatus, "delivered", "single remote target delivered only after reply inserted");
    target = msgDone.deliveryDetail.targets[0];
    eq(target.status, "delivered");
    eq(target.remoteState, "replied");
    eq(target.taskId, task.taskId);
    eq(roomMessageCount(rt, room.roomId), 2, "source + one BOT reply");
    const reply = getMsg(engine, repliedTask.replyMessageId);
    eq(reply.botId, remote.bot.botId);
    eq(reply.sessionUid, null);
    eq(reply.deliveryDetail.senderOrigin, "bot");
    eq(reply.threadId, task.threadId);

    // replay after replied -> delivered/replied receipt, no duplicate task or reply
    const replay2 = await handle.steeringDispatcher.dispatchSteeringMessage({ roomId: room.roomId, messageId: message.messageId, projectId: proj.projectId });
    eq(replay2.status, "delivered");
    eq(replay2.targets[0].status, "delivered");
    eq(replay2.targets[0].remoteState, "replied");
    eq(replay2.targets[0].taskId, task.taskId);
    eq(stationTaskCount(rt, message.messageId), 1);
    eq(roomMessageCount(rt, room.roomId), 2);
    eq(getMsg(engine, message.messageId).deliveryStatus, "delivered");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T5b. local BOT regression: no runtime binding -> NO_BOUND_SESSION skipped receipt, zero station tasks; disabled node never falls back", async () => {
  // local bot with a membership whose session is not bound (session_uid NULL -> hostSessionId NULL)
  {
    const rt = makeRuntime("t5b-local");
    const { engine, handle } = rt;
    try {
      const proj = expectOk(engine.createProject({ name: "本地回归项目", type: "code" }, "owner"));
      const projDetail = expectOk(engine.getProjectDetail(proj.projectId));
      const room = projDetail.steeringRoom ?? expectOk(engine.createRoom(proj.projectId, "本地回归房间", "", "owner"));
      const local = seedRoleBot(engine, proj.projectId, proj.key, "本机未绑定会话BOT", "worker");
      detachMembershipSession(rt.dir, local.mem.membershipId);
      const message = await postAndDispatch(handle, {
        roomId: room.roomId,
        actor: "owner",
        kind: "decision",
        body: "@本机未绑定会话BOT 请处理本地任务",
        mentions: [`bot:${local.bot.botId}`],
        deliveryStatus: "pending",
        dispatch: true,
      });
      eq(message.deliveryStatus, "skipped");
      eq(message.deliveryDetail.targets.length, 1);
      const target = message.deliveryDetail.targets[0];
      eq(target.status, "skipped");
      eq(target.code, "NO_BOUND_SESSION");
      eq(target.botId, local.bot.botId);
      eq(target.taskId, undefined, "local BOT target has no station task fields");
      eq(target.remoteState, undefined, "local BOT target has no remoteState");
      eq(target.requestId, undefined);
      eq(stationTaskCount(rt, message.messageId), 0, "local BOT never creates a station task");
    } finally {
      disposeRuntime(rt);
    }
  }
  // disabled node: persisted failed task + failed receipt, no local fallback/NO_BOUND_SESSION
  {
    const rt = makeRuntime("t5b-disabled");
    const { engine, handle } = rt;
    try {
      const proj = expectOk(engine.createProject({ name: "禁用驻点项目", type: "code" }, "owner"));
      const projDetail = expectOk(engine.getProjectDetail(proj.projectId));
      const room = projDetail.steeringRoom ?? expectOk(engine.createRoom(proj.projectId, "禁用驻点房间", "", "owner"));
      const node = seedNode(engine, "将被禁用的驻点", { workDir: "D:\\app\\sf-disabled" });
      const remote = seedRoleBot(engine, proj.projectId, proj.key, "禁用驻点BOT", "worker");
      expectOk(engine.setMembershipRuntimeNode(remote.mem.membershipId, node.nodeId, "owner"));
      expectOk(engine.updateRuntimeNode(node.nodeId, { enabled: false }, "owner"));
      const message = await postAndDispatch(handle, {
        roomId: room.roomId,
        actor: "owner",
        kind: "decision",
        body: "@禁用驻点BOT 请处理",
        mentions: [`bot:${remote.bot.botId}`],
        deliveryStatus: "pending",
        dispatch: true,
      });
      eq(message.deliveryStatus, "failed");
      const target = message.deliveryDetail.targets[0];
      eq(target.status, "failed");
      eq(target.code, "RUNTIME_NODE_DISABLED");
      eq(target.remoteState, "failed");
      ok(typeof target.taskId === "string" && target.taskId.length > 0, "disabled node creates a persisted failed task for audit");
      eq(target.nodeId, node.nodeId);
      eq(target.code === "NO_BOUND_SESSION", false, "disabled remote node never falls back to local NO_BOUND_SESSION");
      const task = getTask(engine, target.taskId);
      eq(task.status, "failed");
      eq(task.errorCode, "RUNTIME_NODE_DISABLED");
      eq(task.nodeId, node.nodeId);
      ok(typeof task.ackedAt === "string", "R-05: disabled-node local failure is pre-ACKed (never enqueued remotely)");
      ok(typeof task.completedAt === "string" && task.completedAt <= task.ackedAt, "R-05: completedAt/ackedAt both recorded");
      eq(task.errorDetail.includes("已停用"), true, "R-05: audit reason kept on pre-ACKed local failure");
      eq(roomMessageCount(rt, room.roomId), 1, "no BOT reply on disabled node");
    } finally {
      disposeRuntime(rt);
    }
  }
});

await test("T5c. mixed local+remote targets: merged receipt keeps local target + remote taskId fields through relay completion", async () => {
  const rt = makeRuntime("t5c-mixed");
  const { engine, handle } = rt;
  try {
    const proj = expectOk(engine.createProject({ name: "混合目标项目", type: "code" }, "owner"));
    const projDetail = expectOk(engine.getProjectDetail(proj.projectId));
    const room = projDetail.steeringRoom ?? expectOk(engine.createRoom(proj.projectId, "混合目标房间", "", "owner"));
    const node = seedNode(engine, "混合目标驻点", { workDir: "D:\\app\\sf-mixed" });
    const local = seedRoleBot(engine, proj.projectId, proj.key, "混合本地BOT", "worker");
    const remote = seedRoleBot(engine, proj.projectId, proj.key, "混合远端BOT", "worker");
    expectOk(engine.setMembershipRuntimeNode(remote.mem.membershipId, node.nodeId, "owner"));
    const message = await postAndDispatch(handle, {
      roomId: room.roomId,
      actor: "owner",
      kind: "decision",
      body: "请本地与远端 BOT 同时处理",
      mentions: [`bot:${local.bot.botId}`, `bot:${remote.bot.botId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(stationTaskCount(rt, message.messageId), 1, "only the remote target creates a station task");
    const tasks = expectOk(engine.listStationTasks({ limit: 10 }));
    eq(tasks.length, 1);
    const task = tasks[0];
    eq(message.deliveryDetail.targets.length, 2, "both local and remote targets preserved");
    const initialLocal = message.deliveryDetail.targets.find((t) => t.botId === local.bot.botId);
    const initialRemote = message.deliveryDetail.targets.find((t) => t.botId === remote.bot.botId);
    ok(initialLocal && initialRemote, "both targets located");
    ok(!initialLocal.taskId && initialLocal.remoteState === undefined, "local target has no remote additive fields");
    eq(initialLocal.status, "skipped");
    eq(initialLocal.code, "SESSION_CONTROLLER_UNAVAILABLE");
    eq(initialRemote.status, "queued");
    eq(initialRemote.taskId, task.taskId);
    eq(initialRemote.nodeId, node.nodeId);
    eq(initialRemote.remoteState, "queued");
    eq(message.deliveryStatus, "partial", "queued remote + skipped local aggregates to partial (existing 5-value semantics)");
    eq(message.deliveryDetail.senderOrigin, "human_owner");

    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", () => ({
      ok: true,
      data: { tasks: [{ taskId: task.taskId, state: { status: "completed" }, outbox: outboxCompleted(node.nodeId, task, "混合远端答复"), outboxAcked: false }] },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked" } }));
    await handle.stationRelay.pollStation(node.nodeId, { force: true });
    const afterMsg = getMsg(engine, message.messageId);
    eq(afterMsg.deliveryDetail.targets.length, 2, "relay update keeps both targets (no overwrite)");
    const afterLocal = afterMsg.deliveryDetail.targets.find((t) => t.botId === local.bot.botId);
    const afterRemote = afterMsg.deliveryDetail.targets.find((t) => t.botId === remote.bot.botId);
    deep(afterLocal, initialLocal, "local target fields unchanged after relay write");
    eq(afterRemote.status, "delivered");
    eq(afterRemote.remoteState, "replied");
    eq(afterRemote.taskId, task.taskId);
    eq(afterRemote.nodeName, node.name);
    eq(afterMsg.deliveryStatus, "partial", "delivered remote + skipped local remains partial under historical aggregate");
    eq(afterMsg.deliveryDetail.senderOrigin, "human_owner");
    ok(typeof afterMsg.deliveryDetail.dispatchedAt === "string");
    eq(getTask(engine, task.taskId).status, "replied");
    eq(roomMessageCount(rt, room.roomId), 2);
    // aggregate helper stays within the five-value set
    ok(["queued", "delivered", "unavailable", "failed", "skipped", "recorded", "pending", "partial"].includes(afterMsg.deliveryStatus));
    eq(aggregateSteeringDeliveryStatus([{ status: "queued" }, { status: "delivered" }]), "partial");
    eq(aggregateSteeringDeliveryStatus([{ status: "queued" }]), "queued");
  } finally {
    disposeRuntime(rt);
  }
});

await test("T5d. membership-scoped dispatch: same BOT cross-project local+remote isolated; same project two seats explicit @member one remote one local; two remote seats same message each task/reply/receipt; replay idempotent per membership", async () => {
  const rt = makeRuntime("t5d-membership-seats");
  const { engine, handle } = rt;
  try {
    const node = seedNode(engine, "席位驻点", { workDir: "D:\\app\\sf-t5d" });

    // ── same BOT in two projects: only the bound membership routes remote ──
    const projA = expectOk(engine.createProject({ name: "跨项目A", type: "code" }, "owner"));
    const detailA = expectOk(engine.getProjectDetail(projA.projectId));
    const roomA = detailA.steeringRoom ?? expectOk(engine.createRoom(projA.projectId, "跨项目A房间", "", "owner"));
    const projB = expectOk(engine.createProject({ name: "跨项目B", type: "code" }, "owner"));
    const detailB = expectOk(engine.getProjectDetail(projB.projectId));
    const roomB = detailB.steeringRoom ?? expectOk(engine.createRoom(projB.projectId, "跨项目B房间", "", "owner"));
    const shared = seedBot(engine, "跨项目共享BOT");
    const seatA = seedSeatForBot(engine, projA.projectId, projA.key, shared, "跨项目A席位");
    const seatB = seedSeatForBot(engine, projB.projectId, projB.key, shared, "跨项目B席位");
    expectOk(engine.setMembershipRuntimeNode(seatA.mem.membershipId, node.nodeId, "owner"), "bind only project A seat remote");
    const msgB = await postAndDispatch(handle, {
      roomId: roomB.roomId,
      actor: "owner",
      kind: "decision",
      body: "请跨项目B席位处理本地任务",
      mentions: [`member:${seatB.mem.membershipId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(stationTaskCount(rt, msgB.messageId), 0, "same BOT other project seat stays local: no station task");
    eq(msgB.deliveryDetail.targets.length, 1);
    const targetB = msgB.deliveryDetail.targets[0];
    eq(targetB.membershipId, seatB.mem.membershipId, "project B target is the member seat, not the bot-level binding");
    eq(targetB.taskId, undefined, "local seat target has no station taskId");
    eq(targetB.remoteState, undefined, "local seat target has no remoteState");
    eq(targetB.status, "skipped", "project B local seat follows historical local path");
    eq(targetB.code, "SESSION_CONTROLLER_UNAVAILABLE", "local seat path reaches local dispatcher (no session controller in test)");
    const msgA = await postAndDispatch(handle, {
      roomId: roomA.roomId,
      actor: "owner",
      kind: "decision",
      body: "请跨项目A席位处理远端任务",
      mentions: [`member:${seatA.mem.membershipId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(stationTaskCount(rt, msgA.messageId), 1, "project A bound seat creates one station task");
    eq(stationTaskCount(rt, msgB.messageId), 0, "project A dispatch does not affect project B");
    const taskA = expectOk(engine.listStationTasks({ limit: 10 })).find((t) => t.roomMessageId === msgA.messageId);
    eq(taskA?.membershipId, seatA.mem.membershipId, "task A carries project A membership");
    const targetA = targetsOf(msgA)[0];
    eq(targetA.membershipId, seatA.mem.membershipId);
    eq(targetA.remoteState, "queued");
    eq(targetA.taskId, taskA.taskId);
    eq(targetA.nodeId, node.nodeId);

    // ── same project + same BOT, two seats in different streams: explicit @member selects each ──
    const projC = expectOk(engine.createProject({ name: "同项目双席位", type: "code" }, "owner"));
    const detailC = expectOk(engine.getProjectDetail(projC.projectId));
    const roomC = detailC.steeringRoom ?? expectOk(engine.createRoom(projC.projectId, "同项目双席位房间", "", "owner"));
    const stream1 = expectOk(engine.createStream({ projectKey: projC.key, name: "工作线甲", weight: 50, actorId: "owner" }));
    const stream2 = expectOk(engine.createStream({ projectKey: projC.key, name: "工作线乙", weight: 50, actorId: "owner" }));
    const sharedC = seedBot(engine, "同项目共享BOT");
    const seat1 = seedSeatForBot(engine, projC.projectId, projC.key, sharedC, "双席位-甲", stream1.streamId);
    const seat2 = seedSeatForBot(engine, projC.projectId, projC.key, sharedC, "双席位-乙", stream2.streamId);
    eq(seat1.mem.botId, seat2.mem.botId, "two seats belong to the same BOT");
    eq(seat1.mem.membershipId === seat2.mem.membershipId, false, "two active seats have distinct membershipIds");
    expectOk(engine.setMembershipRuntimeNode(seat1.mem.membershipId, node.nodeId, "owner"), "bind seat 甲 remote only");
    eq(engine.getMembershipRuntimeNode(seat1.mem.membershipId), node.nodeId, "seat 甲 remote binding");
    eq(engine.getMembershipRuntimeNode(seat2.mem.membershipId), null, "seat 乙 local binding unaffected");
    const msgC = await postAndDispatch(handle, {
      roomId: roomC.roomId,
      actor: "owner",
      kind: "decision",
      body: "甲乙两个席位同时看这条消息",
      mentions: [`member:${seat1.mem.membershipId}`, `member:${seat2.mem.membershipId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(stationTaskCount(rt, msgC.messageId), 1, "one remote seat + one local seat creates exactly one station task");
    eq(targetsOf(msgC).length, 2, "both explicit member targets preserved");
    const tSeat1 = targetsOf(msgC).find((t) => t.membershipId === seat1.mem.membershipId);
    const tSeat2 = targetsOf(msgC).find((t) => t.membershipId === seat2.mem.membershipId);
    eq(tSeat1?.remoteState, "queued", "seat 甲 target routes remote");
    ok(typeof tSeat1?.taskId === "string" && tSeat1.taskId.length > 0, "seat 甲 target has station taskId");
    eq(tSeat2?.remoteState, undefined, "seat 乙 target has no remoteState");
    eq(tSeat2?.taskId, undefined, "seat 乙 target has no station taskId");
    eq(tSeat2?.status, "skipped", "seat 乙 target takes local path");
    eq(tSeat2?.code, "SESSION_CONTROLLER_UNAVAILABLE", "seat 乙 local path result unchanged");
    const cTasks = expectOk(engine.listStationTasks({ limit: 10 })).filter((t) => t.roomMessageId === msgC.messageId);
    eq(cTasks.length, 1);
    eq(cTasks[0]?.membershipId, seat1.mem.membershipId, "remote task bound to seat 甲 membership");
    eq(cTasks[0]?.botId, sharedC.botId);
    const replayC = await handle.steeringDispatcher.dispatchSteeringMessage({ roomId: roomC.roomId, messageId: msgC.messageId, projectId: projC.projectId });
    eq(replayC.targets.length, 2);
    eq(stationTaskCount(rt, msgC.messageId), 1, "replay per membership: no second task for seat 甲");
    eq(targetsOf(getMsg(engine, msgC.messageId)).find((t) => t.membershipId === seat1.mem.membershipId)?.taskId, cTasks[0]?.taskId, "replay keeps seat 甲 taskId");

    // ── same message, same BOT, TWO remote seats: two tasks + two replies + two receipts ──
    expectOk(engine.setMembershipRuntimeNode(seat2.mem.membershipId, node.nodeId, "owner"), "bind seat 乙 remote too");
    eq(engine.countActiveMembershipsForRuntimeNode(node.nodeId), 3, "three active remote seats counted on node (A + 甲 + 乙)");
    const msgC2 = await postAndDispatch(handle, {
      roomId: roomC.roomId,
      actor: "owner",
      kind: "decision",
      body: "甲乙两席位各自在远端完成一次并分别回复",
      mentions: [`member:${seat1.mem.membershipId}`, `member:${seat2.mem.membershipId}`],
      deliveryStatus: "pending",
      deliveryDetail: { senderOrigin: "human_owner" },
      dispatch: true,
    });
    eq(stationTaskCount(rt, msgC2.messageId), 2, "two remote seats of same BOT create two station tasks for one message");
    eq(targetsOf(msgC2).length, 2);
    const seatTasks = expectOk(engine.listStationTasks({ limit: 20 })).filter((t) => t.roomMessageId === msgC2.messageId);
    eq(seatTasks.length, 2);
    eq(new Set(seatTasks.map((t) => t.taskId)).size, 2, "two distinct taskIds");
    eq(new Set(seatTasks.map((t) => t.membershipId)).size, 2, "each task has its own membershipId");
    eq(seatTasks.every((t) => t.botId === sharedC.botId), true, "both tasks belong to same BOT");
    for (const seat of [seat1, seat2]) {
      const t = seatTasks.find((x) => x.membershipId === seat.mem.membershipId);
      ok(Boolean(t), `task exists for seat ${seat.mem.membershipId}`);
      const rtTarget = targetsOf(msgC2).find((x) => x.membershipId === seat.mem.membershipId);
      eq(rtTarget?.taskId, t.taskId, "receipt taskId matches its own membership task");
      eq(rtTarget?.remoteState, "queued");
    }
    const fake = makeFakeTransport();
    handle.stationRelay.setTransport(fake);
    fake.on("enqueue", () => ({ ok: true, data: { status: "written" } }));
    fake.on("status", (payload) => ({
      ok: true,
      data: {
        tasks: (payload.taskIds || []).map((id) => {
          const t = seatTasks.find((x) => x.taskId === id);
          if (!t) {
            // Earlier single-seat tasks in this test remain queued on the fake remote side;
            // returning inbox keeps them submitted without failing this two-seat poll.
            return { taskId: id, inbox: true, state: null, outbox: null, outboxAcked: false };
          }
          return { taskId: id, state: { status: "completed" }, outbox: outboxCompleted(node.nodeId, t, `回复-${t.membershipId}`), outboxAcked: false };
        }),
      },
    }));
    fake.on("ack", () => ({ ok: true, data: { status: "acked", acked: true } }));
    const summary = await handle.stationRelay.pollStation(node.nodeId, { force: true });
    eq(summary.errors.length, 0, `multi-seat relay errors: ${summary.errors.join("; ")}`);
    eq(summary.replied, 2, "both remote seat tasks replied");
    const afterSeatTasks = seatTasks.map((t) => getTask(engine, t.taskId));
    eq(afterSeatTasks.every((t) => t.status === "replied" && typeof t.replyMessageId === "string" && t.replyMessageId.length > 0), true, "both seat tasks replied with distinct reply messages");
    eq(new Set(afterSeatTasks.map((t) => t.replyMessageId)).size, 2, "each seat task has its own reply message id");
    const afterMsgC2 = getMsg(engine, msgC2.messageId);
    eq(afterMsgC2.deliveryStatus, "delivered", "both delivered -> message delivered");
    eq(afterMsgC2.deliveryDetail.targets.length, 2, "two receipts preserved");
    for (const seat of [seat1, seat2]) {
      const t = afterSeatTasks.find((x) => x.membershipId === seat.mem.membershipId);
      const rtTarget = afterMsgC2.deliveryDetail.targets.find((x) => x.membershipId === seat.mem.membershipId);
      eq(rtTarget?.status, "delivered");
      eq(rtTarget?.remoteState, "replied");
      eq(rtTarget?.taskId, t.taskId, "receipt updated strictly by its own taskId/membership");
      const reply = getMsg(engine, t.replyMessageId);
      eq(reply.body.includes(`回复-${seat.mem.membershipId}`), true, "reply body belongs to the right membership task");
    }
    eq(roomMessageCount(rt, roomC.roomId), 4, "room C: 2 source messages + 2 replies for msgC2 two remote seats = 4");
    const cMessages = expectOk(engine.listRoomMessages(roomC.roomId, 50));
    const cSource = cMessages.filter((m) => m.messageId === msgC2.messageId);
    const cReplies = cMessages.filter((m) => afterSeatTasks.some((t) => t.replyMessageId === m.messageId));
    eq(cSource.length, 1, "one original msgC2");
    eq(cReplies.length, 2, "exactly two replies for two remote seats");
    eq(new Set(cReplies.map((m) => m.messageId)).size, 2);
    const replayC2 = await handle.steeringDispatcher.dispatchSteeringMessage({ roomId: roomC.roomId, messageId: msgC2.messageId, projectId: projC.projectId });
    eq(replayC2.status, "delivered", "replay after two-seat completion returns delivered");
    eq(replayC2.targets.length, 2);
    for (const seat of [seat1, seat2]) {
      const t = afterSeatTasks.find((x) => x.membershipId === seat.mem.membershipId);
      eq(replayC2.targets.find((x) => x.membershipId === seat.mem.membershipId)?.taskId, t.taskId, "replay keeps each seat's own taskId");
    }
    eq(stationTaskCount(rt, msgC2.messageId), 2, "replay creates no extra station tasks");
    eq(expectOk(engine.listRoomMessages(roomC.roomId, 50)).length, cMessages.length, "replay inserts no extra reply");
  } finally {
    disposeRuntime(rt);
  }
});

// ── T7: pure unit checks ───────────────────────────────────────────────────────
await test("T7. unit checks: versions, R1 patch, prompt cap/attachment/no dataUrl, OpenSSH argv/env, invalid target/missing ssh", async () => {
  eq(nodeVersionSatisfies("v24.22.3"), true);
  eq(nodeVersionSatisfies("24.22.3"), true);
  eq(nodeVersionSatisfies("v24.22.2"), false);
  eq(nodeVersionSatisfies("v24.19.0"), false);
  eq(nodeVersionSatisfies("v25.0.0"), true);
  eq(nodeVersionSatisfies(""), false);
  eq(dshVersionSatisfies("0.3.0-rc.4"), true);
  eq(dshVersionSatisfies("v0.4.0-alpha.1"), true);
  eq(dshVersionSatisfies("0.4.0-alpha.1"), true);
  eq(dshVersionSatisfies("0.4.0-alpha.2"), false);
  eq(dshVersionSatisfies("0.4.0"), false);
  eq(dshVersionSatisfies("0.3.0-rc.2"), false);
  eq(dshVersionSatisfies("0.3.0"), false);

  const patch = buildStationProfilePatch("C:\\Users\\O'Brien\\.dsh\\.credentials.yaml");
  ok(patch.includes("    path: 'C:\\Users\\O''Brien\\.dsh\\.credentials.yaml'"));
  ok(patch.includes("- id: credentials\n  disabled: false\n  config:\n") && patch.includes("    watch: false\n"));
  ok(patch.includes("- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: deepseek-flash\n"));
  ok(!patch.includes("authorization") && !patch.includes("deepseek-account"));
  eq(patch.endsWith("\n"), true);

  const botDetail = {
    botId: "bot_x",
    name: "远端角色甲",
    roleKey: "worker",
    currentVersion: {
      version: 3,
      whenText: "当需要验证时",
      expectedText: "输出验证结果",
      avoidText: "禁止越权外发",
      promptText: "LOCAL_PROMPT_SHOULD_NOT_APPEAR",
    },
    mountedFunctions: [{ name: "函数甲" }, { name: "函数乙" }],
  };
  const prompt = buildStationTaskPrompt({
    bot: botDetail,
    botId: "bot_x",
    botName: "远端角色甲",
    role: "worker",
    nodeName: "远端驻点一号",
    taskId: "stask_x",
    project: { projectId: "p1", key: "PRJ", name: "项目甲" },
    roomId: "room1",
    threadId: "thread1",
    effectiveHop: 1,
    maxHops: 2,
    sender: { actor: "owner", kind: "decision", senderKind: "human" },
    body: "原始消息正文内容",
    attachmentCount: 2,
  });
  ok(prompt.includes("远端角色甲") && prompt.includes("远端驻点一号") && prompt.includes("stask_x"));
  ok(prompt.includes("项目甲") && prompt.includes("PRJ") && prompt.includes("thread1") && prompt.includes("owner"));
  ok(prompt.includes("当需要验证时") && prompt.includes("输出验证结果") && prompt.includes("禁止越权外发") && prompt.includes("函数甲"));
  ok(prompt.includes("原始消息正文内容"));
  ok(prompt.includes("2 个图片附件") && prompt.includes("未随本任务传输"));
  ok(prompt.includes("superfish_post_steering") && prompt.includes("不可用"));
  ok(prompt.includes("只允许在当前远程工作目录") && prompt.includes("不要对外发送消息"));
  ok(prompt.includes("不要声称已发布") || prompt.includes("不要声称调用过"));
  ok(prompt.includes("自动发回原推进组线程"));
  ok(!prompt.includes("LOCAL_PROMPT_SHOULD_NOT_APPEAR"), "local promptText is never reused");
  ok(!prompt.includes("data:image/png;base64"), "no dataUrl content is included");

  const huge = buildStationTaskPrompt({
    bot: botDetail,
    botId: "bot_x",
    botName: "远端角色甲",
    nodeName: "远端驻点一号",
    project: { name: "项目甲" },
    roomId: "room1",
    threadId: "thread1",
    effectiveHop: 0,
    maxHops: 2,
    sender: { actor: "owner", kind: "decision" },
    body: `开头标记-${"长".repeat(200_000)}-结尾标记`,
    attachmentCount: 0,
  });
  ok(Buffer.byteLength(huge, "utf8") <= STATION_PROMPT_MAX_BYTES, `prompt capped at ${STATION_PROMPT_MAX_BYTES} bytes, got ${Buffer.byteLength(huge, "utf8")}`);
  ok(huge.includes("开头标记-") && huge.includes("截断"), "huge body truncated with explicit marker");
  ok(huge.includes("五、结束要求") && huge.includes("只允许在当前远程工作目录"), "closing/boundary instructions survive truncation");
  ok(!huge.includes("结尾标记"), "huge tail truncated");

  // OpenSSH argv / static encoded command
  const encoded = buildStationBootstrapEncodedCommand();
  const decoded = Buffer.from(encoded, "base64").toString("utf16le");
  ok(decoded.includes("stationScript") && decoded.includes("ReadToEnd"));
  ok(encoded.length < 8000, `static -EncodedCommand stays far below Windows command-line limit (length=${encoded.length})`);
  const args = buildOpenSshArgs({ nodeId: "stn_1", host: "100.64.0.10", sshUser: "tester", port: 2222 });
  deep(args.slice(0, 12), [
    "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=2", "-o", "StrictHostKeyChecking=yes", "-p",
  ]);
  eq(args[12], "2222");
  eq(args[13], "-l");
  eq(args[14], "tester");
  eq(args[15], "100.64.0.10");
  deep(args.slice(16, 22), ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);
  eq(args.length, 22);
  ok(!args.includes("accept-new") && !args.join(" ").includes("StrictHostKeyChecking=no"));
  ok(!args.some((a) => a.includes("D:\\app") || a.includes("prompt")), "no machine paths/task text in argv");
  const script = getStationRemoteScript();
  for (const op of ["probe", "initialize", "enqueue", "status", "fetch_artifact", "ack", "remove_autostart"]) {
    ok(script.includes(`'${op}'`), `remote static script handles op ${op}`);
  }
  ok(!script.includes("D:\\app\\") && !script.includes("C:\\Users\\"), "remote static script has no machine-specific target path/user literal");
  ok(script.includes("SF_STATION_JSON:") && script.includes("credentials.yaml") && script.includes("--dump-config") && script.includes("--from-default-profile"));

  // allow-listed environment
  const env = buildOpenSshEnv({
    SystemRoot: "C:\\Windows",
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\tester",
    SSH_AUTH_SOCK: "\\\\.\\pipe\\openssh-ssh-agent",
    SSH_AGENT_PID: "1234",
    DSH_HOME: "C:\\Users\\tester\\.dsh",
    DEEPSEEK_API_KEY: "sk-should-not-pass",
    OPENAI_API_KEY: "sk-x",
    MY_TOKEN: "tok",
    AWS_SECRET: "sec",
    DB_PASSWORD: "pw",
    GITHUB_AUTH: "auth",
    RANDOM_VAR: "nope",
  });
  eq(env.SystemRoot, "C:\\Windows");
  eq(env.PATH, "C:\\Windows\\System32");
  eq(env.USERPROFILE, "C:\\Users\\tester");
  eq(env.SSH_AUTH_SOCK, "\\\\.\\pipe\\openssh-ssh-agent");
  eq(env.SSH_AGENT_PID, "1234");
  for (const bad of ["DSH_HOME", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "MY_TOKEN", "AWS_SECRET", "DB_PASSWORD", "GITHUB_AUTH", "RANDOM_VAR"]) {
    ok(!(bad in env), `env allow-list drops ${bad}`);
  }

  // transport-level validation happens before spawning: invalid target -> SSH_INVALID_TARGET
  const t = createOpenSshTransport({ env: {}, spawnImpl: () => { throw new Error("must not spawn"); } });
  let r = await t.call({ target: { nodeId: "stn_1", host: "-oProxyCommand=calc.exe", sshUser: "tester", port: 22 }, op: "probe", payload: {} });
  eq(r.ok, false);
  eq(r.code, "SSH_INVALID_TARGET");
  r = await t.call({ target: { nodeId: "stn_1", host: "100.64.0.10", sshUser: "bad user", port: 22 }, op: "probe", payload: {} });
  eq(r.code, "SSH_INVALID_TARGET");
  // valid target but no ssh.exe in this env -> SSH_NOT_FOUND without spawning
  r = await t.call({ target: { nodeId: "stn_1", host: "100.64.0.10", sshUser: "tester", port: 22 }, op: "probe", payload: {} });
  eq(r.ok, false);
  eq(r.code, "SSH_NOT_FOUND");

  // file-staged transport primitives (large stdin is never used; static loader stays small)
  const loaderText = getStationBootstrapLoaderText();
  const loaderEncodedLen = buildStationBootstrapEncodedCommand().length;
  ok(loaderEncodedLen < 8000, `static loader -EncodedCommand stays below Windows command-line limit (len=${loaderEncodedLen})`);
  ok(loaderText.includes("inputPath") && loaderText.includes("sf-station-[0-9a-f]{32}") && loaderText.includes("GetTempPath"));
  ok(loaderText.includes("[IO.File]::Delete($cand)") && loaderText.includes("finally"), "loader deletes remote request file in finally");
  ok(!loaderText.includes("D:\\app") && !loaderText.includes("prompt"), "loader contains no target path/prompt text");
  ok(buildStationTempQueryEncodedCommand().length < 2000 && buildStationDeleteEncodedCommand().length < 4096);
  const loaderDecoded = Buffer.from(buildStationBootstrapEncodedCommand(), "base64").toString("utf16le");
  eq(loaderDecoded, loaderText);
  eq(validateRemoteTempDir("C:\\Users\\tester\\AppData\\Local\\Temp\\"), "C:\\Users\\tester\\AppData\\Local\\Temp");
  eq(validateRemoteTempDir("C:/Users/tester/AppData/Local/Temp"), "C:\\Users\\tester\\AppData\\Local\\Temp");
  for (const bad of ["", "relative", "C:\\", "C:\\a\\..\\b", "C:\\a\"b", "C:\\a\nb", "/tmp"]) {
    eq(validateRemoteTempDir(bad), null, `validateRemoteTempDir rejects ${JSON.stringify(bad)}`);
  }
  const goodRemote = `C:/Users/tester/AppData/Local/Temp/sf-station-${"a".repeat(32)}.json`;
  ok(isStationRemoteRequestPath(goodRemote, "C:\\Users\\tester\\AppData\\Local\\Temp"));
  ok(!isStationRemoteRequestPath(`C:/Users/tester/AppData/Local/Temp/other-${"a".repeat(32)}.json`));
  ok(!isStationRemoteRequestPath(`C:/Users/tester/AppData/Local/Temp/sf-station-${"a".repeat(31)}.json`));
  ok(!isStationRemoteRequestPath(`C:/Users/tester/AppData/Local/Other/sf-station-${"a".repeat(32)}.json`, "C:\\Users\\tester\\AppData\\Local\\Temp"));
  ok(!isStationRemoteRequestPath(`C:/Users/tester/AppData/Local/Temp/../sf-station-${"a".repeat(32)}.json`, "C:\\Users\\tester\\AppData\\Local\\Temp"));
  const scpArgs = buildStationScpArgs({ nodeId: "stn_1", host: "100.64.0.10", sshUser: "tester", port: 2222 }, "C:\\Temp\\req.json", goodRemote);
  deep(scpArgs.slice(0, 2), ["-s", "-q"]);
  ok(scpArgs.includes("StrictHostKeyChecking=yes") && !scpArgs.some((a) => /accept-new|StrictHostKeyChecking=no/i.test(a)));
  ok(scpArgs.includes("User=tester") && scpArgs.includes("-P") && scpArgs.includes("2222"));
  eq(scpArgs[scpArgs.length - 2], "C:\\Temp\\req.json");
  eq(scpArgs[scpArgs.length - 1], `100.64.0.10:${goodRemote}`);
  ok(!scpArgs.join(" ").includes("prompt"));
});

// ── T8: file-staged transport with injected fake ssh/scp spawn (no real OpenSSH) ───────────────
await test("T8. file-staged transport: scp upload of large request, tiny stdin {inputPath}, remote delete, timeout cleanup, no prompt in argv/stdin", async () => {
  const { EventEmitter } = await import("node:events");
  const tempDir = "C:\\Users\\tester\\AppData\\Local\\Temp";
  const target = { nodeId: "stn_t8", host: "100.113.157.102", sshUser: "chuanzhang", port: 22 };
  const expectedScript = getStationRemoteScript();
  const loaderText = getStationBootstrapLoaderText();
  function makeHarness() {
    const state = {
      remoteFiles: new Map(),
      uploads: [],
      scpCalls: [],
      mainCalls: [],
      cleanupCalls: [],
      tempQueries: 0,
      loaderDeletes: [],
      requests: [],
      mainMode: "ok",
      cleanupMode: "ok",
      scpMode: "ok",
      lastScpLocal: null,
    };
    let pidSeq = 9000;
    const spawnImpl = (cmd, args, spawnOpts) => {
      const child = new EventEmitter();
      child.pid = pidSeq++;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child._stdin = "";
      child.stdin.end = (data) => {
        child._stdin = data === undefined || data === null ? "" : String(data);
      };
      child.kill = () => {
        setImmediate(() => child.emit("close", null));
      };
      // Fake children are pure EventEmitters (no OS handles). Keep the Node event loop alive while
      // one is open so the transport's real (unref'ed) wall timer can fire in timeout tests.
      const keepAlive = setTimeout(() => {}, 30_000);
      child.once("close", () => clearTimeout(keepAlive));
      setImmediate(() => {
        try {
          const base = String(cmd).split(/[\\/]/).pop().toLowerCase();
          if (base === "taskkill.exe") {
            child.emit("close", 0);
            return;
          }
          if (base === "scp.exe") {
            state.scpCalls.push({ args, env: spawnOpts.env });
            if (state.scpMode === "auth") {
              child.stderr.emit("data", "Permission denied (publickey).\r\n");
              child.emit("close", 255);
              return;
            }
            const local = args[args.length - 2];
            const dest = args[args.length - 1];
            state.lastScpLocal = local;
            if (state.scpMode === "exit1_partial") {
              // Simulate a non-auth scp failure after a partial/complete request file landed in TEMP.
              state.remoteFiles.set(dest.slice(dest.indexOf(":") + 1), readFileSync(local, "utf8"));
              child.stderr.emit("data", "lost connection\r\n");
              child.emit("close", 1);
              return;
            }
            state.uploads.push({ local, dest, bytes: Buffer.byteLength(readFileSync(local, "utf8"), "utf8") });
            state.remoteFiles.set(dest.slice(dest.indexOf(":") + 1), readFileSync(local, "utf8"));
            child.emit("close", 0);
            return;
          }
          if (base !== "ssh.exe") {
            child.emit("close", 1);
            return;
          }
          const encIdx = args.indexOf("-EncodedCommand");
          const enc = encIdx >= 0 ? args[encIdx + 1] : "";
          let text = "";
          try {
            text = Buffer.from(String(enc), "base64").toString("utf16le");
          } catch {
            text = "";
          }
          const stdin = child._stdin || "";
          if (text.includes("SF_STATION_TEMP:")) {
            state.tempQueries += 1;
            child.stdout.emit("data", `SF_STATION_TEMP:${tempDir}\r\n`);
            child.emit("close", 0);
            return;
          }
          if (text.includes("SF_STATION_CLEANUP:")) {
            state.cleanupCalls.push({ args, stdin, env: spawnOpts.env, loaderText: text });
            if (state.cleanupMode === "timeout") return;
            if (state.cleanupMode === "fail") {
              child.stderr.emit("data", "cleanup failed\r\n");
              child.emit("close", 1);
              return;
            }
            let ref = null;
            try {
              ref = JSON.parse(stdin);
            } catch {
              ref = null;
            }
            if (ref && state.remoteFiles.delete(ref.deletePath)) {
              child.stdout.emit("data", "SF_STATION_CLEANUP:deleted\r\n");
            } else {
              child.stdout.emit("data", "SF_STATION_CLEANUP:missing\r\n");
            }
            child.emit("close", 0);
            return;
          }
          if (!text.includes("$stationScript=")) {
            child.stderr.emit("data", "unexpected ssh script\r\n");
            child.emit("close", 1);
            return;
          }
          state.mainCalls.push({ args, stdin, stdinBytes: Buffer.byteLength(stdin, "utf8"), env: spawnOpts.env, loaderText: text });
          if (state.mainMode === "timeout") return; // leave open: wall timer + killTree must settle it
          if (state.mainMode === "no_marker") {
            child.stderr.emit("data", "Host key verification failed.\r\n");
            child.emit("close", 255);
            return;
          }
          let ref = null;
          try {
            ref = JSON.parse(stdin);
          } catch {
            ref = null;
          }
          const remotePath = ref && ref.inputPath;
          const content = remotePath ? state.remoteFiles.get(remotePath) : undefined;
          if (content === undefined) {
            child.stderr.emit("data", "remote request file missing\r\n");
            child.emit("close", 1);
            return;
          }
          state.remoteFiles.delete(remotePath);
          state.loaderDeletes.push(remotePath);
          const req = JSON.parse(content);
          state.requests.push(req);
          const promptLength = req.task && typeof req.task.prompt === "string" ? req.task.prompt.length : 0;
          child.stdout.emit("data", "SF_STATION_JSON:" + JSON.stringify({
            ok: true,
            data: {
              echoOp: req.op,
              scriptMatches: req.stationScript === expectedScript,
              promptLength,
              requestBytes: Buffer.byteLength(content, "utf8"),
              inputPath: remotePath,
            },
          }) + "\r\n");
          child.emit("close", 0);
        } catch (err) {
          child.stderr.emit("data", String(err && err.stack ? err.stack : err));
          child.emit("close", 1);
        }
      });
      return child;
    };
    return { state, spawnImpl };
  }
  const fakeEnv = {
    SystemRoot: "C:\\Windows",
    PATH: "C:\\Windows\\System32",
    USERPROFILE: "C:\\Users\\tester",
    DSH_HOME: "C:\\Users\\tester\\.dsh",
    DEEPSEEK_API_KEY: "sk-must-not-reach-child",
  };
  const makeTransport = (h, extra = {}) =>
    createOpenSshTransport({
      sshPath: "C:\\fake\\ssh.exe",
      scpPath: "C:\\fake\\scp.exe",
      spawnImpl: h.spawnImpl,
      env: fakeEnv,
      localTempRoot: makeDir("t8-local"),
      killGraceMs: 20,
      cleanupTimeoutMs: 150,
      tempQueryTimeoutMs: 150,
      scpTimeoutMs: 200,
      ...extra,
    });

  // 1) large enqueue payload: full request JSON goes via scp file; main ssh stdin is tiny {inputPath}
  {
    const h = makeHarness();
    const localRoot = makeDir("t8-big-local");
    const t = makeTransport(h, { localTempRoot: localRoot });
    const bigPrompt = "远程任务提示词-".repeat(9000); // 9 * 8 * 3 = 216 KB Chinese prompt
    ok(Buffer.byteLength(bigPrompt, "utf8") > 64 * 1024, "test prompt exceeds 64 KiB UTF-8");
    const task = {
      protocol: 1,
      taskId: "stask_t8_big",
      nodeId: target.nodeId,
      prompt: bigPrompt,
      createdAt: new Date().toISOString(),
    };
    const res = await t.call({
      target,
      op: "enqueue",
      payload: { workDir: "D:\\app\\sf-t8", nodeId: target.nodeId, taskId: task.taskId, task },
      options: { timeoutMs: 2000 },
    });
    ok(res.ok === true, `staged enqueue ok: ${res.ok ? "" : `${res.code} ${res.message}`}`);
    eq(res.data.echoOp, "enqueue");
    eq(res.data.scriptMatches, true);
    eq(res.data.promptLength, bigPrompt.length);
    ok(res.data.requestBytes > 200 * 1024, `uploaded request file carries the full large prompt (${res.data.requestBytes} bytes)`);
    eq(h.state.tempQueries, 1, "remote TEMP queried once (cached per target)");
    eq(h.state.scpCalls.length, 1);
    eq(h.state.mainCalls.length, 1);
    eq(h.state.cleanupCalls.length, 0, "no cleanup needed on success (loader deletes in finally)");
    const scpCall = h.state.scpCalls[0];
    deep(scpCall.args.slice(0, 2), ["-s", "-q"]);
    ok(scpCall.args.includes("-o") && scpCall.args.includes("StrictHostKeyChecking=yes"));
    ok(!scpCall.args.some((a) => /accept-new|StrictHostKeyChecking=no/i.test(a)));
    ok(scpCall.args.includes("User=chuanzhang") && scpCall.args.includes("-P") && scpCall.args.includes("22"));
    const remotePath = scpCall.args[scpCall.args.length - 1].slice(scpCall.args[scpCall.args.length - 1].indexOf(":") + 1);
    ok(isStationRemoteRequestPath(remotePath, tempDir), `remote temp path strict shape: ${remotePath}`);
    ok(isStationRemoteRequestPath(remotePath, "C:\\Users\\tester\\AppData\\Local\\Temp"));
    eq(scpCall.args[scpCall.args.length - 1], `100.113.157.102:${remotePath}`);
    ok(!(("DSH_HOME" in scpCall.env) || ("DEEPSEEK_API_KEY" in scpCall.env)), "scp receives only allow-listed env");
    eq(scpCall.env.USERPROFILE, "C:\\Users\\tester");
    const upload = h.state.uploads[0];
    eq(upload.dest, scpCall.args[scpCall.args.length - 1]);
    ok(upload.bytes > 200 * 1024);
    eq(h.state.requests.length, 1);
    eq(h.state.requests[0].task.prompt, bigPrompt, "full prompt round-tripped through uploaded request file");
    eq(h.state.requests[0].stationScript, expectedScript);
    eq(h.state.requests[0].workDir, "D:\\app\\sf-t8");
    eq(h.state.loaderDeletes.length, 1, "loader deleted the remote request file");
    eq(h.state.loaderDeletes[0], remotePath);
    eq(h.state.remoteFiles.size, 0, "no remote temp request file left after success");
    const mainCall = h.state.mainCalls[0];
    ok(mainCall.stdinBytes < 1024, `main ssh stdin is a tiny reference (${mainCall.stdinBytes} bytes)`);
    deep(Object.keys(JSON.parse(mainCall.stdin)), ["inputPath"], "main ssh stdin carries only {inputPath}");
    eq(JSON.parse(mainCall.stdin).inputPath, remotePath);
    ok(!mainCall.args.join(" ").includes("远程任务提示词-") && !mainCall.args.join(" ").includes("D:\\app\\sf-t8"), "no prompt/workDir in ssh argv");
    ok(!mainCall.stdin.includes("远程任务提示词-") && !mainCall.stdin.includes("stationScript"), "no prompt/stationScript in ssh stdin");
    eq(mainCall.loaderText, loaderText, "main ssh runs the tiny static loader");
    ok(!("DSH_HOME" in mainCall.env) || mainCall.env.DSH_HOME === undefined, "main ssh receives no DSH_ env");
    ok(!("DEEPSEEK_API_KEY" in mainCall.env));
    eq(h.state.remoteFiles.size, 0);
    ok(existsSync(localRoot) && readdirSync(localRoot).length === 0, "local request temp dir cleaned after upload");
    ok(!existsSync(h.state.lastScpLocal), "local request file removed");

    // second call reuses cached remote TEMP (no extra query)
    const res2 = await t.call({ target, op: "status", payload: { workDir: "D:\\app\\sf-t8", nodeId: target.nodeId, taskIds: [] }, options: { timeoutMs: 2000 } });
    ok(res2.ok === true);
    eq(res2.data.echoOp, "status");
    eq(h.state.tempQueries, 1, "remote TEMP cache reused by second call");
    eq(h.state.scpCalls.length, 2);
    eq(h.state.remoteFiles.size, 0);
  }

  // 2) main ssh wall timeout -> SSH_TIMEOUT, killTree + cleanup deletes the uploaded remote request
  {
    const h = makeHarness();
    h.state.mainMode = "timeout";
    const t = makeTransport(h);
    const t0 = Date.now();
    const res = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-timeout" }, options: { timeoutMs: 80 } });
    eq(res.ok, false);
    eq(res.code, "SSH_TIMEOUT");
    ok(Date.now() - t0 < 3000, "timeout settles promptly including bounded cleanup");
    eq(h.state.uploads.length, 1);
    eq(h.state.mainCalls.length, 1);
    eq(h.state.cleanupCalls.length, 1, "timeout triggers best-effort remote cleanup");
    eq(h.state.remoteFiles.size, 0, "cleanup deleted the remote request file after timeout");
    const cleanup = h.state.cleanupCalls[0];
    ok(cleanup.loaderText.includes("SF_STATION_CLEANUP:") && cleanup.loaderText.includes("deletePath"));
    ok(!cleanup.args.join(" ").includes("sf-station-"), "dynamic remote path is not placed on the ssh command line");
    const cleanupRef = JSON.parse(cleanup.stdin);
    deep(Object.keys(cleanupRef), ["deletePath"]);
    ok(isStationRemoteRequestPath(cleanupRef.deletePath, tempDir));
    ok(h.state.mainCalls[0].stdinBytes < 1024);
  }

  // 3) main ssh fails without marker + cleanup also fails: original failure returned, cleanup attempted once
  {
    const h = makeHarness();
    h.state.mainMode = "no_marker";
    h.state.cleanupMode = "fail";
    const t = makeTransport(h);
    const t0 = Date.now();
    const res = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-nomarker" }, options: { timeoutMs: 500 } });
    eq(res.ok, false);
    eq(res.code, "SSH_HOST_KEY_UNVERIFIED", "no-marker exit classification preserved");
    eq(h.state.cleanupCalls.length, 1, "cleanup failure is still attempted");
    eq(h.state.remoteFiles.size, 1, "simulated cleanup failure leaves remote temp file for retry/ops");
    ok(Date.now() - t0 < 2000, "cleanup failure does not hang or replace original error");
  }

  // 4) scp auth failure stops before main ssh; bounded cleanup is still attempted (any scp failure)
  {
    const h = makeHarness();
    h.state.scpMode = "auth";
    const t = makeTransport(h);
    const res = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-scp" }, options: { timeoutMs: 500 } });
    eq(res.ok, false);
    eq(res.code, "SSH_AUTH_FAILED");
    eq(h.state.mainCalls.length, 0, "main ssh not called when scp upload fails");
    eq(h.state.cleanupCalls.length, 1, "scp auth failure still runs bounded cleanup");
    eq(h.state.cleanupCalls[0].stdin.includes("deletePath"), true, "scp cleanup stdin is a deletePath reference");
  }

  // 5) non-auth scp non-zero exit with partial remote temp file: cleanup deletes it, original error preserved
  {
    const h = makeHarness();
    h.state.scpMode = "exit1_partial";
    const t = makeTransport(h);
    const res = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-scp-exit1" }, options: { timeoutMs: 500 } });
    eq(res.ok, false);
    eq(res.code, "SSH_SCP_FAILED", "scp non-zero exit classification preserved");
    eq(h.state.mainCalls.length, 0, "main ssh not called on scp non-zero exit");
    eq(h.state.cleanupCalls.length, 1, "scp non-zero exit attempts remote cleanup");
    eq(h.state.remoteFiles.size, 0, "partial remote request file deleted by cleanup");
    ok(String(res.message || "").includes("上传"), "original scp error message not replaced by cleanup");
  }

  // 6) local temp cleanup failure: controlled warning + retry on next call, original successful result kept
  {
    const h = makeHarness();
    let attempts = 0;
    const warnings = [];
    const t = makeTransport(h, {
      logger: { warn: (text) => warnings.push(String(text)) },
      removeLocalDirImpl: (dir) => {
        attempts += 1;
        if (attempts === 1) {
          const e = new Error("simulated EPERM");
          e.code = "EPERM";
          throw e;
        }
        rmSync(dir, { recursive: true, force: true });
      },
    });
    const r1 = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-local-clean-fail" }, options: { timeoutMs: 500 } });
    eq(r1.ok, true, "local cleanup failure does not replace successful transport result");
    ok(warnings.some((w) => w.includes("local request temp cleanup failed")), `local cleanup warning logged: ${warnings.join(" | ")}`);
    const warnCount1 = warnings.filter((w) => w.includes("local request temp cleanup failed")).length;
    eq(warnCount1, 1, "one controlled local cleanup warning");
    ok(attempts >= 1, "local cleanup first attempt failed as simulated");
    const r2 = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-local-clean-fail2" }, options: { timeoutMs: 500 } });
    eq(r2.ok, true, "next transport call succeeds while retrying cleanup");
    ok(attempts >= 3, "pending local temp dir was retried on next call");
    eq(warnings.filter((w) => w.includes("local request temp cleanup failed")).length, 1, "retry succeeds without repeated warning");
  }

  // 7) loader/delete path validation static check: full-path normalization + explicit .. rejection
  {
    const loader = getStationBootstrapLoaderText();
    ok(loader.includes("[IO.Path]::GetFullPath") && loader.includes("STATION_INPUT_PATH_INVALID"), "loader normalizes inputPath via GetFullPath");
    ok(/\\\.\\\.\?/.test(loader), "loader has explicit dot-dot segment regex guard");
  }
});

// ── T9: real local PowerShell script + fake schtasks.exe (no real Task Scheduler/HKCU/remote) ──
await test("T9. PS worker scheduling via fake schtasks: task XML/VBS, idempotent skip, no restart when alive, restart after death, no-heartbeat failure, remove_autostart cleanup", async () => {
  mkdirSync(join(PLUGIN_DIR, ".tmp"), { recursive: true });
  const psRoot = mkdtempSync(join(PLUGIN_DIR, ".tmp", "sf-station-ps-"));
  const tempProfile = join(psRoot, "profile");
  const fakeDshDir = join(psRoot, "fake dsh (中文)");
  const fakeDshPath = join(fakeDshDir, "fake-dsh.mjs");
  const fakeKeeperDir = join(psRoot, "fake worker (asset)");
  const fakeKeeperPath = join(fakeKeeperDir, "worker.mjs");
  const fakeSchtasksPath = join(psRoot, "fake-schtasks.mjs");
  const fakeSchtasksCmdPath = join(psRoot, "fake-schtasks.cmd");
  const statePath = join(psRoot, "scheduler-state.json");
  const workDir = join(psRoot, "station-root");
  const nodeId = "stn_test_sched_0001";
  const keepers = new Set();
  const requestFiles = [];
  let psSeq = 0;
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const killKeeper = (pid) => {
    try {
      process.kill(pid);
    } catch {
      /* already dead */
    }
  };
  const waitPidDead = async (pid) => {
    for (let i = 0; i < 40; i += 1) {
      if (!isPidAlive(pid)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return !isPidAlive(pid);
  };
  try {
    mkdirSync(join(tempProfile, ".dsh"), { recursive: true });
    mkdirSync(join(tempProfile, "AppData", "Local"), { recursive: true });
    mkdirSync(join(tempProfile, "AppData", "Roaming"), { recursive: true });
    mkdirSync(fakeDshDir, { recursive: true });
    mkdirSync(fakeKeeperDir, { recursive: true });
    writeFileSync(join(tempProfile, ".dsh", ".credentials.yaml"), "refs: {}\n", "utf8");
    writeFileSync(fakeDshPath, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const a = process.argv.slice(2);",
      "if (a.includes('--version')) { process.stdout.write('0.3.0-rc.4\\n'); process.exit(0); }",
      "if (a.includes('--dump-default-config')) {",
      "  const profile = a[a.indexOf('--profile') + 1];",
      "  const dir = path.join(process.env.DSH_HOME, 'profiles', profile);",
      "  fs.mkdirSync(dir, { recursive: true });",
      "  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'dsh-profile-' + profile, private: true, dependencies: {}, dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } } }, null, 2));",
      "  process.exit(0);",
      "}",
      "if (a.includes('--dump-config')) { process.stdout.write('id: credentials\\nprovider: deepseek-official\\nmodel: deepseek-flash\\n'); process.exit(0); }",
      "process.exit(2);",
    ].join("\n"), "utf8");
    writeFileSync(fakeKeeperPath, [
      "import fs from 'node:fs';",
      "import path from 'node:path';",
      "const a = process.argv.slice(2);",
      "const wd = a[a.indexOf('--root') + 1]; const nid = a[a.indexOf('--node-id') + 1] || '';",
      "if (a.includes('--stop')) {",
      "  if (process.env.SF_FAKE_STOP_MODE === 'fail') { process.stderr.write('fake stop refused\\n'); process.exit(1); }",
      "  try { const wf = JSON.parse(fs.readFileSync(path.join(wd, 'station', 'state', 'worker.json'), 'utf8')); if (wf && wf.pid) process.kill(wf.pid); } catch {}",
      "  setTimeout(() => process.exit(0), 60);",
      "} else {",
      "const stateDir = path.join(wd, 'station', 'state'); fs.mkdirSync(stateDir, { recursive: true });",
      "const file = path.join(stateDir, 'worker.json'); const startedAt = new Date().toISOString();",
      "const lockFile = path.join(wd, 'station', 'worker.lock'); const stopFile = path.join(wd, 'station', 'stop.request');",
      "try { fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt, version: '1.0.0', nodeId: nid }) + '\\n'); } catch {}",
      "const asset = process.env.SF_FAKE_ASSET_SHA256 || ''; const busy = process.env.SF_FAKE_WORKER_MODE === 'busy';",
      "let iv = null;",
      "function tick() {",
      "  try { const req = JSON.parse(fs.readFileSync(stopFile, 'utf8')); if (req && req.targetPid === process.pid) { try { fs.unlinkSync(stopFile); } catch {} try { fs.unlinkSync(lockFile); } catch {} if (iv) clearInterval(iv); process.exit(0); } } catch {}",
      "  try { const payload = { nodeId: nid, pid: process.pid, version: '1.0.0', startedAt, heartbeatAt: new Date().toISOString(), currentTaskId: busy ? 'task-fake-busy' : null, state: busy ? 'running' : 'idle', assetSha256: asset };",
      "    const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(payload)); fs.renameSync(tmp, file); } catch {}",
      "}",
      "tick(); iv = setInterval(tick, 200);",
      "setTimeout(() => { clearInterval(iv); process.exit(0); }, 120000);",
      "}",
    ].join("\n"), "utf8");
    writeFileSync(fakeSchtasksPath, [
      "import fs from 'node:fs';",
      "import { spawn } from 'node:child_process';",
      "const statePath = process.env.SF_FAKE_SCHTASKS_STATE;",
      "const args = process.argv.slice(2);",
      "function load() { try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { return { taskCreated: false, taskName: '', xmlContent: '', createdCount: 0, runCount: 0, deleteCount: 0, calls: [] }; } }",
      "function save(s) { fs.writeFileSync(statePath, JSON.stringify(s)); }",
      "const s = load(); s.calls = Array.isArray(s.calls) ? s.calls : []; s.calls.push(args.slice());",
      "const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : ''; };",
      "if (args[0] === '/Query') { save(s); process.exit(s.taskCreated && get('/TN') === s.taskName ? 0 : 1); }",
      "if (args[0] === '/Create') { const tn = get('/TN'); const xml = get('/XML'); let content = ''; try { content = fs.readFileSync(xml, 'utf16le').replace(/^\\uFEFF/, ''); } catch {} s.taskName = tn; s.xmlPath = xml; s.xmlContent = content; s.taskCreated = true; s.createdCount = (s.createdCount ?? 0) + 1; save(s); process.exit(0); }",
      "if (args[0] === '/Run') { s.runCount = (s.runCount ?? 0) + 1; save(s); if (s.mode !== 'noStart') { const c = spawn(process.execPath, [process.env.SF_FAKE_KEEPER, '--root', process.env.SF_FAKE_WORKDIR, '--node-id', process.env.SF_FAKE_NODEID], { detached: true, stdio: 'ignore', env: process.env, windowsHide: true }); c.unref(); } process.exit(0); }",
      "if (args[0] === '/Delete') { const tn = get('/TN'); const had = s.taskCreated && tn === s.taskName; s.deleteCount = (s.deleteCount ?? 0) + 1; if (had) { s.taskCreated = false; save(s); process.exit(0); } save(s); process.exit(1); }",
      "save(s); process.exit(1);",
    ].join("\n"), "utf8");
    writeFileSync(fakeSchtasksCmdPath, `@echo off\r\n"${process.execPath}" "${fakeSchtasksPath}" %*\r\n`, "utf8");

    const resetScheduler = (mode = "ok") => {
      writeFileSync(statePath, JSON.stringify({ mode, taskName: "", xmlPath: "", xmlContent: "", createdCount: 0, runCount: 0, deleteCount: 0, calls: [] }), "utf8");
    };
    const readScheduler = () => JSON.parse(readFileSync(statePath, "utf8"));
    const workerSource = readFileSync(join(PLUGIN_DIR, "lib", "station-worker.mjs"));
    const workerSha = createHash("sha256").update(workerSource).digest("hex");
    const makePayload = (wd, nid, extra = {}) => {
      const creds = join(tempProfile, ".dsh", ".credentials.yaml");
      return {
        workDir: wd,
        nodeId: nid,
        profile: "superfish-station",
        nodeExe: process.execPath,
        dshEntry: fakeDshPath,
        dshHome: join(wd, "home"),
        credentialsPath: creds,
        patchContent: buildStationProfilePatch(creds),
        workerSourceBase64: workerSource.toString("base64"),
        workerSha256: workerSha,
        workerVersion: currentWorkerVersion,
        taskTimeoutMs: 900000,
        registerAutostart: true,
        testSchtasksExe: fakeSchtasksCmdPath,
        testWorkerWaitAttempts: 40,
        ...extra,
      };
    };
    const invokePs = (payload, envExtra = {}) => {
      const reqPath = join(tmpdir(), `sf-station-${randomBytes(16).toString("hex")}.json`);
      requestFiles.push(reqPath);
      writeFileSync(reqPath, JSON.stringify({ ...payload, stationScript: getStationRemoteScript() }), "utf8");
      const env = {
        ...process.env,
        USERPROFILE: tempProfile,
        APPDATA: join(tempProfile, "AppData", "Roaming"),
        LOCALAPPDATA: join(tempProfile, "AppData", "Local"),
        SF_FAKE_SCHTASKS_STATE: statePath,
        SF_FAKE_WORKDIR: workDir,
        SF_FAKE_NODEID: nodeId,
        SF_FAKE_KEEPER: fakeKeeperPath,
        SF_FAKE_ASSET_SHA256: workerSha,
        SF_FAKE_WORKER_MODE: "idle",
        ...envExtra,
      };
      // Use file-backed stdout/stderr instead of pipes: the fake scheduled-task keeper is a
      // long-lived detached process that may inherit the stdout handle; with pipes spawnSync would
      // wait for pipe EOF until its timeout even though PowerShell already exited.
      const outFile = join(psRoot, `ps-out-${++psSeq}.log`);
      const errFile = join(psRoot, `ps-err-${psSeq}.log`);
      const outFd = openSync(outFile, "w");
      const errFd = openSync(errFile, "w");
      let r;
      try {
        r = spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", buildStationBootstrapEncodedCommand()], {
          input: JSON.stringify({ inputPath: reqPath }),
          encoding: "utf8",
          env,
          timeout: 90000,
          windowsHide: true,
          stdio: ["pipe", outFd, errFd],
        });
      } finally {
        try {
          closeSync(outFd);
          closeSync(errFd);
        } catch {
          /* ignore */
        }
      }
      try {
        rmSync(reqPath, { force: true });
      } catch {
        /* ignore */
      }
      if (r.error) throw r.error;
      const psStdout = readFileSync(outFile, "utf8");
      const psStderr = readFileSync(errFile, "utf8");
      const markers = psStdout.split(/\r?\n/).filter((l) => l.startsWith("SF_STATION_JSON:"));
      if (markers.length === 0) {
        console.error("T9 PowerShell stderr tail:", psStderr.slice(0, 1200));
        throw new Error(`T9 PS harness returned no marker (exit=${String(r.status)})`);
      }
      return JSON.parse(markers[markers.length - 1].slice("SF_STATION_JSON:".length));
    };

    // 1) first initialize creates the ONLOGON scheduled task + VBS and runs it; keeper heartbeat fresh
    resetScheduler("ok");
    const payload = makePayload(workDir, nodeId);
    const r1 = invokePs({ op: "initialize", ...payload });
    ok(r1.ok === true, `T9 init1 ok: ${r1.ok ? "" : `${r1.code} ${r1.message}`}`);
    if (!r1.ok) throw new Error("T9 init1 failed");
    eq(r1.data.ready, true, `T9 init1 ready steps=${JSON.stringify((r1.data.steps || []).map((s) => ({ name: s.name, status: s.status, detail: s.detail })))}`);
    eq(r1.data.changed, true, "T9 init1 changed");
    const step1 = (name) => r1.data.steps.find((s) => s.name === name);
    eq(step1("worker").status, "ok");
    ok(step1("worker").detail.includes("scheduled task") && step1("worker").detail.includes("fresh heartbeat"), `T9 worker step: ${step1("worker").detail}`);
    eq(step1("autostart").status, "ok");
    ok(step1("autostart").detail.includes("scheduled task ONLOGON registered") && step1("autostart").detail.includes("SuperFishStation_"), `T9 autostart step: ${step1("autostart").detail}`);
    const st1 = readScheduler();
    eq(st1.taskName, `SuperFishStation_${nodeId}`);
    eq(st1.createdCount, 1, "T9 one /Create");
    eq(st1.runCount, 1, "T9 one /Run");
    ok(st1.xmlContent.includes("<LogonTrigger>") && st1.xmlContent.includes("<Enabled>true</Enabled>"), "T9 task XML has enabled logon trigger");
    ok(st1.xmlContent.includes("<LogonType>InteractiveToken</LogonType>") && st1.xmlContent.includes("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>"));
    ok(st1.xmlContent.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"), "T9 task has no execution time limit");
    ok(st1.xmlContent.includes("wscript.exe") && st1.xmlContent.includes("//B //Nologo &quot;") && st1.xmlContent.includes("start-worker-hidden.vbs&quot;"), "T9 task action uses hidden wscript launcher");
    const vbsPath = join(workDir, "station", "bin", "start-worker-hidden.vbs");
    ok(existsSync(vbsPath), "T9 VBS launcher written");
    const vbsText = readFileSync(vbsPath, "utf16le").replace(/^\uFEFF/, "");
    ok(vbsText.includes("Set sh = CreateObject(\"WScript.Shell\")") && vbsText.includes("sh.CurrentDirectory = ") && vbsText.includes("worker.mjs") && vbsText.includes("--root"), "T9 VBS sets cwd and runs worker hidden");
    const workerStatePath = join(workDir, "station", "state", "worker.json");
    const w1 = JSON.parse(readFileSync(workerStatePath, "utf8"));
    keepers.add(w1.pid);
    ok(isPidAlive(w1.pid), "T9 fake scheduled-task keeper is alive");

    // 2) second initialize while worker alive: task exists & definition unchanged -> no Create/Run; worker skipped
    const r2 = invokePs({ op: "initialize", ...payload });
    ok(r2.ok === true, "T9 init2 ok");
    eq(r2.data.ready, true);
    eq(r2.data.changed, false, "T9 init2 changed=false");
    const wStep2 = r2.data.steps.find((s) => s.name === "worker");
    const aStep2 = r2.data.steps.find((s) => s.name === "autostart");
    eq(wStep2.status, "skipped");
    ok(wStep2.detail.includes("already running") && wStep2.detail.includes(`pid=${w1.pid}`), `T9 init2 worker skipped: ${wStep2.detail}`);
    eq(aStep2.status, "skipped");
    ok(aStep2.detail.includes("already registered"), `T9 init2 autostart skipped: ${aStep2.detail}`);
    const st2 = readScheduler();
    eq(st2.createdCount, 1, "T9 task exists+same XML -> no re-create");
    eq(st2.runCount, 1, "T9 already-running worker -> no second /Run");
    eq(JSON.parse(readFileSync(workerStatePath, "utf8")).pid, w1.pid, "T9 same worker pid, no duplicate");

    // 3) worker dead -> task definition unchanged (Create skipped) but /Run restarts it
    killKeeper(w1.pid);
    ok(await waitPidDead(w1.pid), "T9 first keeper stopped");
    keepers.delete(w1.pid);
    await new Promise((r) => setTimeout(r, 300));
    const r3 = invokePs({ op: "initialize", ...payload });
    ok(r3.ok === true, "T9 init3 ok");
    eq(r3.data.ready, true);
    eq(r3.data.changed, true, "T9 init3 changed=true (worker re-started)");
    const wStep3 = r3.data.steps.find((s) => s.name === "worker");
    eq(wStep3.status, "ok");
    ok(wStep3.detail.includes("scheduled task"), `T9 init3 worker restarted: ${wStep3.detail}`);
    const st3 = readScheduler();
    eq(st3.createdCount, 1, "T9 task definition unchanged -> /Create skipped");
    eq(st3.runCount, 2, "T9 /Run used again after worker death");
    const w3 = JSON.parse(readFileSync(workerStatePath, "utf8"));
    keepers.add(w3.pid);
    ok(w3.pid !== w1.pid && isPidAlive(w3.pid), "T9 new keeper pid after restart");

    // 4) no fresh heartbeat + WMI disabled (test seam): honest failed step, ready=false
    killKeeper(w3.pid);
    await waitPidDead(w3.pid);
    keepers.delete(w3.pid);
    const workDir2 = join(psRoot, "station-nostart");
    const nodeId2 = "stn_test_sched_nostart";
    const station1SchedulerState = readScheduler();
    resetScheduler("noStart");
    const payload2 = makePayload(workDir2, nodeId2, { testWorkerWaitAttempts: 2, testDisableWmiFallback: true });
    const r4 = invokePs({ op: "initialize", ...payload2 });
    ok(r4.ok === true, `T9 no-heartbeat initialize returns structured steps: ${r4.ok ? "" : `${r4.code} ${r4.message}`}`);
    eq(r4.data.ready, false, "T9 no fresh heartbeat -> ready false");
    const wStep4 = r4.data.steps.find((s) => s.name === "worker");
    eq(wStep4.status, "failed");
    ok(wStep4.detail.includes("SCHEDULED_TASK_NO_HEARTBEAT") && wStep4.detail.includes("WMI_DISABLED_BY_TEST"), `T9 no-heartbeat step detail: ${wStep4.detail}`);
    ok(r4.data.steps.some((s) => s.status === "failed"), "T9 failed steps reported");
    eq(r4.data.steps.some((s) => s.name === "autostart"), false, "T9 autostart step not faked after worker failure");
    // restore station 1 scheduler state (the noStart scenario reused the shared fake state file)
    writeFileSync(statePath, JSON.stringify(station1SchedulerState), "utf8");

    // 5) remove_autostart deletes our scheduled task + VBS; idempotent second call; no unrelated task touched
    const beforeRemove = readScheduler();
    eq(beforeRemove.taskCreated, true);
    const r5 = invokePs({ op: "remove_autostart", workDir, nodeId, testSchtasksExe: fakeSchtasksCmdPath });
    ok(r5.ok === true, `T9 remove_autostart ok: ${r5.ok ? "" : `${r5.code} ${r5.message}`}`);
    eq(r5.data.taskName, `SuperFishStation_${nodeId}`);
    eq(r5.data.taskDeleteExit, 0, "T9 fake schtasks /Delete exit 0");
    eq(r5.data.removed, true);
    eq(r5.data.vbsRemoved, true);
    ok(!existsSync(vbsPath), "T9 VBS deleted by remove_autostart");
    const st5 = readScheduler();
    eq(st5.taskCreated, false, "T9 scheduled task marked deleted");
    eq(st5.deleteCount, 1);
    ok(st5.calls.some((c) => c[0] === "/Delete" && c.includes("/TN") && c.includes(`SuperFishStation_${nodeId}`) && c.includes("/F")), "T9 delete targeted only our task name with /F");
    const r6 = invokePs({ op: "remove_autostart", workDir, nodeId, testSchtasksExe: fakeSchtasksCmdPath });
    ok(r6.ok === true, "T9 second remove_autostart ok (idempotent)");
    eq(r6.data.removed, false);
    eq(r6.data.taskDeleteExit, 1, "T9 non-existent task delete exit 1 ignored");
    eq(readScheduler().deleteCount, 2);

    // 6) asset-hash upgrade / controlled restart (fake worker reports assetSha256; current worker source hash is dynamic)
    const workDir3 = join(psRoot, "station-asset");
    const nodeId3 = "stn_test_sched_asset";
    resetScheduler("ok");
    const payload3 = makePayload(workDir3, nodeId3);
    const oldAsset = "a".repeat(64);
    const workerStatePath3 = join(workDir3, "station", "state", "worker.json");
    const readWorker3 = () => JSON.parse(readFileSync(workerStatePath3, "utf8"));
    const waitWorker3 = async (pred, label) => {
      for (let i = 0; i < 60; i += 1) {
        try {
          const w = readWorker3();
          if (pred(w)) return w;
        } catch {
          /* not written yet */
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`T9 timeout waiting worker.json (${label})`);
    };
    const spawnKeeper3 = (assetSha, mode) => {
      const c = spawn(process.execPath, [fakeKeeperPath, "--root", workDir3, "--node-id", nodeId3], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, SF_FAKE_ASSET_SHA256: assetSha, SF_FAKE_WORKER_MODE: mode },
        windowsHide: true,
      });
      c.unref();
      if (c.pid) keepers.add(c.pid);
      return c.pid;
    };

    // first start with an "old" asset hash written by the fake worker
    const rA = invokePs({ op: "initialize", ...payload3 }, { SF_FAKE_ASSET_SHA256: oldAsset, SF_FAKE_WORKER_MODE: "idle", SF_FAKE_WORKDIR: workDir3, SF_FAKE_NODEID: nodeId3 });
    ok(rA.ok === true, `T9 asset initA ok: ${rA.ok ? "" : `${rA.code} ${rA.message}`}`);
    if (!rA.ok) throw new Error("T9 asset initA failed");
    eq(rA.data.ready, true, "T9 asset initA ready");
    const wA = readWorker3();
    eq(wA.assetSha256, oldAsset, "T9 fake old worker writes old assetSha256");
    keepers.add(wA.pid);
    ok(isPidAlive(wA.pid), "T9 old asset keeper alive");
    eq(readScheduler().runCount, 1, "T9 asset initA /Run 1");

    // mismatch + idle -> --stop old worker, then task /Run starts new worker; reports new asset hash
    const rB = invokePs({ op: "initialize", ...payload3 }, { SF_FAKE_WORKDIR: workDir3, SF_FAKE_NODEID: nodeId3 });
    ok(rB.ok === true, `T9 asset initB ok: ${rB.ok ? "" : `${rB.code} ${rB.message}`}`);
    if (!rB.ok) throw new Error("T9 asset initB failed");
    eq(rB.data.ready, true, "T9 asset restart ready");
    eq(rB.data.changed, true, "T9 asset restart changed=true");
    const wStepB = rB.data.steps.find((s) => s.name === "worker");
    eq(wStepB.status, "ok");
    ok(wStepB.detail.includes("restarted") && wStepB.detail.includes("new asset sha256="), `T9 asset restart worker detail: ${wStepB.detail}`);
    const wrStepB = rB.data.steps.find((s) => s.name === "worker_restart");
    ok(wrStepB && wrStepB.status === "ok", "T9 worker_restart step ok");
    ok(wrStepB.detail.includes("restarted idle worker") && wrStepB.detail.includes("sha256="), `T9 worker_restart detail: ${wrStepB.detail}`);
    const wB = readWorker3();
    ok(wB.pid !== wA.pid, "T9 controlled restart got a new worker pid");
    eq(wB.assetSha256, workerSha, "T9 restarted fake worker reports current worker.mjs hash");
    keepers.add(wB.pid);
    ok(!isPidAlive(wA.pid), "T9 old idle worker stopped before restart");
    eq(readScheduler().createdCount, 1, "T9 restart reuses scheduled task (no re-create)");
    eq(readScheduler().runCount, 2, "T9 restart uses /Run once");
    eq(rA.data.steps.find((s) => s.name === "worker_asset").status, "ok", "T9 initA installed worker bytes");
    eq(rB.data.steps.find((s) => s.name === "worker_asset").status, "skipped", "T9 restart reuses installed worker bytes");

    // matching asset hash + fresh heartbeat -> no stop/run; worker skipped
    const rC = invokePs({ op: "initialize", ...payload3 }, { SF_FAKE_WORKDIR: workDir3, SF_FAKE_NODEID: nodeId3 });
    ok(rC.ok === true, "T9 asset initC ok");
    eq(rC.data.ready, true, `T9 initC ready=true; steps=${JSON.stringify(rC.data.steps)} worker=${JSON.stringify(rC.data.worker)}`);
    eq(rC.data.changed, false, `T9 initC changed=false; steps=${JSON.stringify(rC.data.steps)} scheduler=${JSON.stringify(readScheduler()).slice(0, 1200)}`);
    const wStepC = rC.data.steps.find((s) => s.name === "worker");
    eq(wStepC.status, "skipped");
    ok(wStepC.detail.includes("already running"), `T9 matching asset skips restart: ${wStepC.detail}`);
    eq(rC.data.steps.some((s) => s.name === "worker_restart"), false, "T9 matching asset has no worker_restart step");
    eq(readWorker3().pid, wB.pid);
    eq(readScheduler().runCount, 2, "T9 matching asset did not /Run again");

    // busy worker + old asset -> never killed; explicit pending worker_restart skipped, ready still honest for running old worker
    killKeeper(wB.pid);
    ok(await waitPidDead(wB.pid), "T9 asset keeper B stopped for busy scenario");
    keepers.delete(wB.pid);
    await new Promise((r) => setTimeout(r, 300));
    const busyPid = spawnKeeper3(oldAsset, "busy");
    await waitWorker3((w) => w.pid === busyPid && w.state === "running", "busy");
    const rD = invokePs({ op: "initialize", ...payload3 }, { SF_FAKE_WORKDIR: workDir3, SF_FAKE_NODEID: nodeId3 });
    ok(rD.ok === true, "T9 busy asset initD ok");
    eq(rD.data.ready, true, "T9 busy worker still ready");
    const wStepD = rD.data.steps.find((s) => s.name === "worker");
    eq(wStepD.status, "ok");
    ok(wStepD.detail.includes("busy") && wStepD.detail.includes("asset upgrade pending"), `T9 busy detail: ${wStepD.detail}`);
    const wrStepD = rD.data.steps.find((s) => s.name === "worker_restart");
    ok(wrStepD && wrStepD.status === "skipped" && wrStepD.detail.includes("not idle"), "T9 busy worker_restart explicitly skipped");
    eq(readWorker3().pid, busyPid, "T9 busy worker pid unchanged");
    ok(isPidAlive(busyPid), "T9 busy worker NOT killed by initialize");
    eq(readWorker3().state, "running", "T9 busy worker state preserved");
    eq(readWorker3().currentTaskId, "task-fake-busy");
    eq(readScheduler().runCount, 2, "T9 busy worker caused no /Run");
    killKeeper(busyPid);
    ok(await waitPidDead(busyPid), "T9 busy keeper stopped by test cleanup");
    keepers.delete(busyPid);
    await new Promise((r) => setTimeout(r, 300));

    // stop failure -> honest failed worker_restart + ready=false; old worker remains alive, no /Run
    const oldIdlePid = spawnKeeper3(oldAsset, "idle");
    await waitWorker3((w) => w.pid === oldIdlePid && w.state === "idle", "old idle for stop-fail");
    const rE = invokePs({ op: "initialize", ...payload3, testStopMode: "fail" }, { SF_FAKE_WORKDIR: workDir3, SF_FAKE_NODEID: nodeId3 });
    ok(rE.ok === true, `T9 stop-fail initE structured: ${rE.ok ? "" : `${rE.code} ${rE.message}`}`);
    eq(rE.data.ready, false, "T9 stop failure -> ready=false (not falsely ready)");
    const wStepE = rE.data.steps.find((s) => s.name === "worker");
    eq(wStepE.status, "failed");
    ok(wStepE.detail.includes("restart failed"), `T9 stop-fail worker detail: ${wStepE.detail}`);
    const wrStepE = rE.data.steps.find((s) => s.name === "worker_restart");
    ok(wrStepE && wrStepE.status === "failed" && wrStepE.detail.includes("WORKER_STOP_FAILED"), `T9 stop-fail worker_restart detail: ${wrStepE && wrStepE.detail}`);
    ok(isPidAlive(oldIdlePid), "T9 old worker still alive after stop failure (not force-killed)");
    eq(readWorker3().pid, oldIdlePid, "T9 worker.json still points to old alive worker");
    eq(readScheduler().runCount, 2, "T9 no /Run after stop failure");
    killKeeper(oldIdlePid);
    await waitPidDead(oldIdlePid);
    keepers.delete(oldIdlePid);

    // 7) R-02: pre-existing junctions at home / station\bin / workspace are refused; outside dirs stay untouched
    const reparseKinds = [
      { tag: "home", rel: ["home"] },
      { tag: "station_bin", rel: ["station", "bin"] },
      { tag: "workspace", rel: ["workspace"] },
    ];
    let homeJunctionRoot = "";
    for (const kind of reparseKinds) {
      const junctionRoot = join(psRoot, `reparse-${kind.tag}`);
      const outsideDir = join(psRoot, `outside-${kind.tag}`);
      mkdirSync(junctionRoot, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      if (kind.tag === "station_bin") mkdirSync(join(junctionRoot, "station"), { recursive: true });
      let linkPath = junctionRoot;
      for (const seg of kind.rel) linkPath = join(linkPath, seg);
      symlinkSync(outsideDir, linkPath, "junction");
      if (kind.tag === "home") homeJunctionRoot = junctionRoot;
      const rJ = invokePs({
        op: "initialize",
        ...makePayload(junctionRoot, `stn_test_reparse_${kind.tag}`),
      });
      ok(rJ.ok === false, `T9 reparse ${kind.tag}: initialize refused`);
      eq(rJ.code, "STATION_UNSAFE_REPARSE", `T9 reparse ${kind.tag}: explicit STATION_UNSAFE_REPARSE code`);
      ok(String(rJ.message || "").includes(kind.tag === "station_bin" ? "station\\bin" : kind.tag), `T9 reparse ${kind.tag}: message names component (${rJ.message})`);
      eq(readdirSync(outsideDir).length, 0, `T9 reparse ${kind.tag}: outside directory completely untouched`);
      ok(!existsSync(join(junctionRoot, "station", "config.json")), `T9 reparse ${kind.tag}: no station config written`);
    }
    ok(homeJunctionRoot !== "", "T9 reparse cases ran");
    // probe reports the junction as unsafe instead of enumerating/writing through it
    const pJ = invokePs({
      op: "probe",
      workDir: homeJunctionRoot,
      nodeId: "stn_test_reparse_home",
      profile: "superfish-station",
      nodeExe: "",
      dshEntry: "",
    });
    ok(pJ.ok === true, `T9 reparse probe structured result: ${pJ.ok ? "" : `${pJ.code} ${pJ.message}`}`);
    eq(pJ.data.workDir.isReparse, true, "T9 reparse probe marks workDir.isReparse=true");
    eq(pJ.data.workDir.reparseComponent, "home", "T9 reparse probe reports reparseComponent=home");
    eq(readdirSync(join(psRoot, "outside-home")).length, 0, "T9 reparse probe performed no writes to outside dir");
  } finally {
    for (const pid of keepers) {
      killKeeper(pid);
    }
    // best-effort kill a keeper recorded on disk if it was not tracked above
    try {
      const wf = JSON.parse(readFileSync(join(workDir, "station", "state", "worker.json"), "utf8"));
      if (wf && Number.isInteger(wf.pid)) killKeeper(wf.pid);
    } catch {
      /* ignore */
    }
    for (const f of requestFiles) {
      try {
        rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
    await new Promise((r) => setTimeout(r, 250));
    try {
      rmSync(psRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      /* ignore transient Windows handles */
    }
  }
});

// ── T10: real local PowerShell status/fetch_outbox/ack protocol (no remote, no Task Scheduler) ──
await test("T10. PS status lightweight protocol: coverage/truncated metadata, outboxMeta without replyText, chunked fetch_outbox hash, explicit missing codes, ack inbox not_acked / archived already", async () => {
  mkdirSync(join(PLUGIN_DIR, ".tmp"), { recursive: true });
  const root = mkdtempSync(join(PLUGIN_DIR, ".tmp", "sf-station-proto-"));
  const workDir = join(root, "work");
  const stationDir = join(workDir, "station");
  const nodeId = "stn_test_proto";
  const alpha = "t_alpha_0001";
  const inboxTask = "t_inbox_0002";
  const claimedTask = "t_claim_0003";
  const ackedTask = "t_acked_0004";
  const missingTask = "t_gone_00005";
  for (const d of ["inbox", "outbox/acked", "state", "logs", "bin"]) mkdirSync(join(stationDir, d), { recursive: true });
  writeFileSync(join(stationDir, "config.json"), JSON.stringify({ formatVersion: 1, nodeId }), "utf8");
  const hugeReply = "长答复汉".repeat(140000); // ~1.68MB UTF-8 JSON body (chunked >512KB)
  const bigOutbox = JSON.stringify({ protocol: 1, taskId: alpha, nodeId, status: "completed", replyText: hugeReply, artifacts: [], startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), workerVersion: "1.0.0" });
  const bigBytes = Buffer.from(bigOutbox, "utf8");
  writeFileSync(join(stationDir, "outbox", `${alpha}.json`), bigBytes);
  writeFileSync(join(stationDir, "state", `${alpha}.json`), JSON.stringify({ status: "completed", padding: "SHOULD_NOT_APPEAR_IN_STATUS", heartbeatAt: new Date().toISOString() }), "utf8");
  writeFileSync(join(stationDir, "inbox", `${inboxTask}.json`), JSON.stringify({ prompt: "not-yet-claimed" }), "utf8");
  writeFileSync(join(stationDir, "state", `${claimedTask}.claimed`), "claimed", "utf8");
  writeFileSync(join(stationDir, "outbox", "acked", `${ackedTask}.json`), "{}", "utf8");
  const runOp = (payload) => {
    const req = join(tmpdir(), `sf-station-${randomBytes(16).toString("hex")}.json`);
    writeFileSync(req, JSON.stringify({ ...payload, stationScript: getStationRemoteScript() }), "utf8");
    try {
      const r = spawnSync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", buildStationBootstrapEncodedCommand()],
        { input: JSON.stringify({ inputPath: req }), encoding: "utf8", timeout: 30000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      );
      if (r.error) throw r.error;
      const markers = String(r.stdout || "").split(/\r?\n/).filter((l) => l.startsWith("SF_STATION_JSON:"));
      if (markers.length === 0) throw new Error(`T10 PS status op returned no marker (exit=${String(r.status)}) ${String(r.stderr || "").slice(0, 500)}`);
      return JSON.parse(markers[markers.length - 1].slice("SF_STATION_JSON:".length));
    } finally {
      try {
        rmSync(req, { force: true });
      } catch {
        /* ignore */
      }
    }
  };
  try {
    // 1) status: lightweight state + outboxMeta only, explicit coverage/missing fields
    const st = runOp({ op: "status", workDir, nodeId, taskIds: [alpha, inboxTask, claimedTask, ackedTask, missingTask] });
    ok(st.ok === true, `T10 status ok: ${st.ok ? "" : `${st.code} ${st.message}`}`);
    if (!st.ok) throw new Error("T10 status failed");
    const d = st.data;
    eq(d.truncated, false);
    deep(d.requestedTaskIds, [alpha, inboxTask, claimedTask, ackedTask, missingTask], "T10 status requestedTaskIds echoes order");
    deep(d.coveredTaskIds, [alpha, inboxTask, claimedTask, ackedTask, missingTask], "T10 status coveredTaskIds covers all");
    deep(d.missingTaskIds, [missingTask], "T10 status explicit missingTaskIds only for absent task");
    eq(d.tasks.length, 5, "T10 status one entry per covered taskId");
    const a = d.tasks.find((t) => t.taskId === alpha);
    ok(!!a, "T10 alpha entry present");
    eq(a.inbox, false);
    eq(a.claimed, false);
    eq(a.outboxAcked, false);
    eq(a.missing, false);
    eq(a.state.status, "completed", "T10 lightweight state keeps status");
    eq(Object.prototype.hasOwnProperty.call(a.state, "padding"), false, "T10 status does not return arbitrary large state fields");
    eq(a.outboxMeta.exists, true);
    eq(a.outboxMeta.sizeBytes, bigBytes.length, "T10 outboxMeta sizeBytes accurate");
    eq(Object.prototype.hasOwnProperty.call(a, "outbox"), false, "T10 status has no inline outbox");
    eq(Object.prototype.hasOwnProperty.call(a, "replyText"), false, "T10 status has no replyText");
    eq(JSON.stringify(d).includes("SHOULD_NOT_APPEAR_IN_STATUS"), false, "T10 status output excludes large state padding");
    eq(JSON.stringify(d).includes("长答复汉长答复汉长答复汉"), false, "T10 status output excludes huge replyText");
    eq(d.tasks.find((t) => t.taskId === missingTask).missing, true, "T10 missing task entry explicit missing=true");
    eq(d.tasks.find((t) => t.taskId === inboxTask).missing, false, "T10 inbox task not missing");
    eq(d.tasks.find((t) => t.taskId === claimedTask).claimed, true, "T10 claimed task flag present");

    // 2) >internal limit: explicit truncated/coverage metadata, never silent omission
    const manyIds = Array.from({ length: 250 }, (_, i) => `t_bulk_${String(i).padStart(5, "0")}`);
    const stMany = runOp({ op: "status", workDir, nodeId, taskIds: manyIds });
    ok(stMany.ok === true, "T10 status 250 ok");
    eq(stMany.data.truncated, true, "T10 status >200 explicitly truncated=true");
    eq(stMany.data.requestedCount, 250);
    eq(stMany.data.coveredCount, 200);
    eq(stMany.data.tasks.length, 200, "T10 truncated status only claims 200 covered entries");
    eq(stMany.data.requestedTaskIds.length, 250);
    eq(stMany.data.coveredTaskIds.length, 200);
    eq(stMany.data.missingTaskIds.length, 200, "T10 missing ids cover only covered ids");

    // 3) fetch_outbox: raw chunks reassemble exactly, total sha/size match, no replyText field
    const chunks = [];
    let offset = 0;
    let totalSha = "";
    let complete = false;
    let guard = 0;
    while (!complete) {
      const fr = runOp({ op: "fetch_outbox", workDir, nodeId, taskId: alpha, offset, maxBytes: 524288 });
      ok(fr.ok === true, `T10 fetch_outbox chunk ${guard} ok: ${fr.ok ? "" : `${fr.code} ${fr.message}`}`);
      if (!fr.ok) throw new Error("T10 fetch_outbox failed");
      const fd = fr.data;
      eq(fd.exists, true);
      eq(fd.sizeBytes, bigBytes.length);
      eq(fd.chunkOffset, offset);
      if (totalSha === "") totalSha = fd.totalSha256;
      eq(fd.totalSha256, totalSha, "T10 totalSha256 stable across chunks");
      eq(fd.totalSha256, sha256Hex(bigBytes), "T10 totalSha256 equals sha256(raw bytes)");
      const buf = Buffer.from(fd.chunkBase64, "base64");
      eq(buf.length, fd.chunkBytes);
      chunks.push(buf);
      offset += buf.length;
      complete = fd.complete === true;
      guard += 1;
      ok(guard < 10, "T10 fetch_outbox loop bounded");
    }
    const assembled = Buffer.concat(chunks);
    eq(assembled.length, bigBytes.length, "T10 assembled size exact");
    eq(sha256Hex(assembled), sha256Hex(bigBytes), "T10 assembled raw bytes hash exact");
    ok(guard >= 3, "T10 >1.5MB outbox fetched in multiple <=512KiB chunks");
    eq(JSON.stringify(st.data).includes("chunkBase64"), false, "T10 status never contains chunk base64");

    // 4) fetch_outbox missing/archived explicit codes
    const fm = runOp({ op: "fetch_outbox", workDir, nodeId, taskId: missingTask, offset: 0, maxBytes: 524288 });
    eq(fm.ok, false, "T10 fetch_outbox missing returns failure");
    eq(fm.code, "OUTBOX_NOT_FOUND", "T10 fetch_outbox missing explicit OUTBOX_NOT_FOUND");
    const fa = runOp({ op: "fetch_outbox", workDir, nodeId, taskId: ackedTask, offset: 0, maxBytes: 524288 });
    eq(fa.ok, false);
    eq(fa.code, "OUTBOX_ALREADY_ACKED", "T10 fetch_outbox archived explicit OUTBOX_ALREADY_ACKED");

    // 5) ACK without outbox: inbox/claimed => not_acked (never already); archived => idempotent already
    const ai = runOp({ op: "ack", workDir, nodeId, taskId: inboxTask });
    ok(ai.ok === true, "T10 ack inbox returns structured ok");
    eq(ai.data.status, "not_acked", "T10 ack inbox status not_acked");
    eq(ai.data.acked, false, "T10 ack inbox acked=false");
    eq(ai.data.reason, "inbox", "T10 ack inbox reason=inbox");
    eq(existsSync(join(stationDir, "inbox", `${inboxTask}.json`)), true, "T10 inbox task left in place");
    const ac = runOp({ op: "ack", workDir, nodeId, taskId: claimedTask });
    ok(ac.ok === true);
    eq(ac.data.status, "not_acked");
    eq(ac.data.reason, "claimed", "T10 ack claimed reason=claimed");
    const aa = runOp({ op: "ack", workDir, nodeId, taskId: ackedTask });
    ok(aa.ok === true);
    eq(aa.data.status, "already");
    eq(aa.data.acked, true, "T10 archived ack idempotent already/acked=true");
    eq(aa.data.moved, false);
  } finally {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  }
});

// ── T6: independent worker verification suite (spawned with a hard timeout) ─────
await test("T6. scripts/verify-v32-station-worker.mjs independent worker suite passes (single run, <=240s)", async () => {
  const t0 = Date.now();
  const env = { ...process.env };
  delete env.VERIFY_V32_FILTER;
  // R-04: the former 2-attempt retry band-aid masked the real 8s PowerShell+CIM lock-query timeout.
  // The worker now uses a fresh-heartbeat fast path + lightweight WMI (cscript) query + 30s PS
  // fallback, so the worker suite must pass on a SINGLE run with exit 0 and SUMMARY 0 failed.
  const child = spawnSync(process.execPath, [join(PLUGIN_DIR, "scripts", "verify-v32-station-worker.mjs")], {
    cwd: PLUGIN_DIR,
    env,
    encoding: "utf8",
    timeout: 240_000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    console.error("worker suite stdout tail:\n" + logTail(child.stdout, 40));
    console.error("worker suite stderr tail:\n" + logTail(child.stderr, 20));
  }
  eq(child.status, 0, `worker verify exit code (elapsed ${Date.now() - t0}ms; timeout=${child.signal ?? "none"})`);
  ok(/SUMMARY:\s+\d+\s+passed,\s+0\s+failed/.test(String(child.stdout || "")), "worker suite SUMMARY reports 0 failed (single run, no retry)");
});

// ── Summary & cleanup ───────────────────────────────────────────────────────────
for (const dir of tempDirs) safeRm(dir);
const failed = results.filter((r) => !r.ok);
console.log(`\nSUMMARY: ${results.length - failed.length} passed, ${failed.length} failed, ${results.length} tests, ${assertionCount} assertions`);
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name} (${r.ms}ms)`);
if (failed.length > 0) {
  for (const f of failed) console.error(`\nFAILED: ${f.name}\n${f.err && f.err.stack ? f.err.stack : f.err}`);
  process.exitCode = 1;
} else {
  process.exitCode = 0;
}
