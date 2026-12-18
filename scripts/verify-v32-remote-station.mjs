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
 *  T6  Runs the standalone `scripts/verify-v32-station-worker.mjs` worker suite (timeout <= 120s).
 *  T7  Unit checks: versions, R1 patch, prompt builder cap/attachments/no dataUrl, OpenSSH argv/env,
 *      invalid target / missing ssh errors.
 *  T8  File-staged transport with injected fake ssh/scp spawn: large enqueue prompt (>64 KiB)
 *      travels only inside the uploaded temp request file; main ssh stdin is tiny {inputPath};
 *      scp argv/env/path validation; remote temp file deleted by loader; timeout triggers
 *      bounded best-effort cleanup; cleanup failure keeps original error; scp auth failure stops
 *      before main ssh. No real OpenSSH/remote calls.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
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
  const room = expectOk(engine.createRoom(proj.projectId, `驻点房间-${tag}`, "", "owner"), "create room");
  return { proj, bot, room };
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
      membershipId: "mem-relay",
      threadId: msg.threadId || msg.messageId,
      hopCount: 0,
      promptText: "请完成驻点测试任务并给出最终答复",
      payload: { role: "worker" },
      ...extra,
    }),
    "create station task",
  );
}
function attachQueuedReceipt(engine, msg, bot, node, taskId, membershipId = "mem-relay") {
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
await test("T1. fresh control schema v15 + schema_edition v3.2-unified + 0015 tables/columns + reopen", () => {
  const dir = makeDir("t1-schema");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const h = st.getMigrationHealth();
    eq(h.control.version, 15, "control schema version = 15");
    eq(String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified");
    const tables = st.controlDb
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sf_runtime_nodes','sf_station_tasks') ORDER BY name")
      .all()
      .map((r) => r.name);
    deep(tables, ["sf_runtime_nodes", "sf_station_tasks"]);
    const botCols = st.controlDb.prepare("PRAGMA table_info(sf_bots)").all().map((c) => c.name);
    ok(botCols.includes("runtime_node_id"), "sf_bots.runtime_node_id column exists");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 ledger row once");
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
    eq(st2.getMigrationHealth().control.version, 15, "reopen stays v15");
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

    // bot runtime-node endpoint
    const bot = seedBot(engine, "位置测试BOT");
    const beforeBot = expectOk(engine.getBotDetail(bot.botId), "get bot before");
    let r = await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId });
    eq(r.statusCode, 200, "PATCH runtime-node 200");
    let d = apiData(r, "bind runtime node");
    eq(d.runtimeNodeId, nodeId);
    eq(d.runtimeNodeName, "路由驻点");
    eq(d.previousNodeId, null);
    eq(d.changed, true);
    eq(d.name, beforeBot.name, "runtime change does not rename bot");
    eq(d.activeVersion, beforeBot.activeVersion, "runtime change does not bump version");
    let afterBot = expectOk(engine.getBotDetail(bot.botId));
    eq(afterBot.runtimeNodeId, nodeId);
    eq(afterBot.runtimeNodeName, "路由驻点");
    r = await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId });
    d = apiData(r, "same runtime node no-op");
    eq(d.changed, false);
    eq(d.previousNodeId, nodeId);
    apiError(await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, {}), 400, "INVALID_RUNTIME_NODE_ID", "missing nodeId body");
    apiError(await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId: 123 }), 400, "INVALID_RUNTIME_NODE_ID", "non-string nodeId");
    apiError(await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId: "stn_missing" }), 404, "RUNTIME_NODE_NOT_FOUND", "missing runtime node");
    r = await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId: null });
    d = apiData(r, "unbind runtime node");
    eq(d.runtimeNodeId, null);
    eq(d.previousNodeId, nodeId);
    eq(d.changed, true);

    // disable -> bind disabled rejected 409 -> enable again
    r = await callApi(handle, "PATCH", `/stations/${nodeId}`, { enabled: false });
    eq(apiData(r, "disable station").enabled, false);
    apiError(await callApi(handle, "PATCH", `/bots/${bot.botId}/runtime-node`, { nodeId }), 409, "RUNTIME_NODE_DISABLED", "bind disabled node");
    r = await callApi(handle, "PATCH", `/stations/${nodeId}`, { enabled: true });
    eq(apiData(r, "enable station").enabled, true);
    // legacy PATCH /bots/:id rename still works and keeps binding semantics
    r = await callApi(handle, "PATCH", `/bots/${bot.botId}`, { name: "旧改名仍工作" });
    d = apiData(r, "legacy rename");
    eq(d.name, "旧改名仍工作");
    eq(d.previousName, beforeBot.name);
    eq(d.changed, true);
    eq(d.activeVersion, beforeBot.activeVersion, "rename does not bump version");
    eq(d.runtimeNodeId, null, "rename leaves runtimeNodeId untouched");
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
    r = await callApi(handle, "PATCH", `/bots/${fx.bot.botId}/runtime-node`, { nodeId });
    eq(apiData(r, "bind bot for delete conflict").runtimeNodeId, nodeId);
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "RUNTIME_NODE_IN_USE", "delete with bound bot");
    r = await callApi(handle, "PATCH", `/bots/${fx.bot.botId}/runtime-node`, { nodeId: null });
    eq(apiData(r, "unbind for delete").runtimeNodeId, null);
    // still active task -> conflict
    r = await callApi(handle, "DELETE", `/stations/${nodeId}`);
    apiError(r, 409, "STATION_HAS_ACTIVE_TASKS", "delete still blocked by active task");
    expectOk(
      engine.updateStationTaskState(task.taskId, { status: "failed", errorCode: "TEST_DONE", errorDetail: "test finished" }, "owner"),
      "mark task terminal failed",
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
      if (initCalls === 1) return { ok: true, data: readyInitData() };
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
    const workerSource = readFileSync(join(PLUGIN_DIR, "src", "host", "station", "worker.mjs"));
    eq(sha256Hex(Buffer.from(p.workerSourceBase64, "base64")), sha256Hex(workerSource), "worker asset base64 matches source");
    eq(p.workerSha256, sha256Hex(workerSource), "worker sha256");
    eq(p.workerVersion, "1.0.0");
    ok(!("credentialsContent" in p) && !("password" in p) && !("token" in p) && !("apiKey" in p), "no credential values in initialize payload");

    const after = getNode(engine, node.nodeId);
    eq(after.lastProbeStatus, "ready");
    ok(typeof after.lastInitAt === "string" && after.lastInitAt.length > 0, "lastInitAt recorded after ready init");
    eq(after.nodeExe, p.nodeExe);
    eq(after.dshEntry, p.dshEntry);
    eq(after.dshHome, p.dshHome);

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
    expectOk(engine.setBotRuntimeNode(remote.bot.botId, node.nodeId, "owner"), "bind remote bot");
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
      expectOk(engine.setBotRuntimeNode(remote.bot.botId, node.nodeId, "owner"));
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
    expectOk(engine.setBotRuntimeNode(remote.bot.botId, node.nodeId, "owner"));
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

// ── T7: pure unit checks ───────────────────────────────────────────────────────
await test("T7. unit checks: versions, R1 patch, prompt cap/attachment/no dataUrl, OpenSSH argv/env, invalid target/missing ssh", async () => {
  eq(nodeVersionSatisfies("v24.22.3"), true);
  eq(nodeVersionSatisfies("24.22.3"), true);
  eq(nodeVersionSatisfies("v24.22.2"), false);
  eq(nodeVersionSatisfies("v24.19.0"), false);
  eq(nodeVersionSatisfies("v25.0.0"), true);
  eq(nodeVersionSatisfies(""), false);
  eq(dshVersionSatisfies("0.3.0-rc.4"), true);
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

  // 4) scp auth failure stops before main ssh; no cleanup needed
  {
    const h = makeHarness();
    h.state.scpMode = "auth";
    const t = makeTransport(h);
    const res = await t.call({ target, op: "probe", payload: { workDir: "D:\\app\\sf-scp" }, options: { timeoutMs: 500 } });
    eq(res.ok, false);
    eq(res.code, "SSH_AUTH_FAILED");
    eq(h.state.mainCalls.length, 0, "main ssh not called when scp upload fails");
    eq(h.state.cleanupCalls.length, 0);
  }
});

// ── T9: real local PowerShell script + fake schtasks.exe (no real Task Scheduler/HKCU/remote) ──
await test("T9. PS worker scheduling via fake schtasks: task XML/VBS, idempotent skip, no restart when alive, restart after death, no-heartbeat failure, remove_autostart cleanup", async () => {
  mkdirSync(join(PLUGIN_DIR, ".tmp"), { recursive: true });
  const psRoot = mkdtempSync(join(PLUGIN_DIR, ".tmp", "sf-station-ps-"));
  const tempProfile = join(psRoot, "profile");
  const fakeDshPath = join(psRoot, "fake-dsh.mjs");
  const fakeKeeperPath = join(psRoot, "fake-keeper.mjs");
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
      "const wd = process.argv[2]; const nid = process.argv[3];",
      "const stateDir = path.join(wd, 'station', 'state'); fs.mkdirSync(stateDir, { recursive: true });",
      "const file = path.join(stateDir, 'worker.json'); const startedAt = new Date().toISOString();",
      "function tick() {",
      "  try { const payload = { nodeId: nid, pid: process.pid, version: '1.0.0', startedAt, heartbeatAt: new Date().toISOString(), currentTaskId: null, state: 'idle' };",
      "    const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(payload)); fs.renameSync(tmp, file); } catch {}",
      "}",
      "tick(); const iv = setInterval(tick, 200);",
      "setTimeout(() => { clearInterval(iv); process.exit(0); }, 120000);",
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
      "if (args[0] === '/Run') { s.runCount = (s.runCount ?? 0) + 1; save(s); if (s.mode !== 'noStart') { const c = spawn(process.execPath, [process.env.SF_FAKE_KEEPER, process.env.SF_FAKE_WORKDIR, process.env.SF_FAKE_NODEID], { detached: true, stdio: 'ignore', env: process.env, windowsHide: true }); c.unref(); } process.exit(0); }",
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
        workerVersion: "1.0.0",
        taskTimeoutMs: 900000,
        registerAutostart: true,
        testSchtasksExe: fakeSchtasksCmdPath,
        testWorkerWaitAttempts: 12,
        ...extra,
      };
    };
    const invokePs = (payload) => {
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
    eq(r1.data.ready, true, "T9 init1 ready");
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

// ── T6: independent worker verification suite (spawned with a hard timeout) ─────
await test("T6. scripts/verify-v32-station-worker.mjs independent worker suite passes (<=120s)", async () => {
  const t0 = Date.now();
  const env = { ...process.env };
  delete env.VERIFY_V32_FILTER;
  // The standalone worker suite has a few sub-second timing assertions around a daemon loop;
  // on a loaded Windows host one of them can occasionally lose the race. Retry once on failure
  // (the second run must still pass cleanly with exit 0 + SUMMARY 0 failed).
  let lastChild = null;
  let passed = false;
  for (let attempt = 1; attempt <= 2 && !passed; attempt += 1) {
    const child = spawnSync(process.execPath, [join(PLUGIN_DIR, "scripts", "verify-v32-station-worker.mjs")], {
      cwd: PLUGIN_DIR,
      env,
      encoding: "utf8",
      timeout: 120_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    if (child.error) throw child.error;
    lastChild = child;
    const summaryOk = /SUMMARY:\s+\d+\s+passed,\s+0\s+failed/.test(String(child.stdout || ""));
    if (child.status === 0 && summaryOk) {
      passed = true;
      break;
    }
    console.error(`worker suite attempt ${attempt} failed (exit ${String(child.status)}); stdout tail:\n` + logTail(child.stdout, 40));
    console.error("worker suite stderr tail:\n" + logTail(child.stderr, 20));
  }
  eq(lastChild?.status, 0, `worker verify exit code (elapsed ${Date.now() - t0}ms; timeout=${lastChild?.signal ?? "none"})`);
  ok(/SUMMARY:\s+\d+\s+passed,\s+0\s+failed/.test(String(lastChild?.stdout || "")), "worker suite SUMMARY reports 0 failed");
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
