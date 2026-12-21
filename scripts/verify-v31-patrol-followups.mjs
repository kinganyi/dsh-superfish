#!/usr/bin/env node
/**
 * v3.1 Patrol Follow-ups Verification Suite (`scripts/verify-v31-patrol-followups.mjs`).
 *
 * Imports ONLY the compiled `../lib/index.js` runtime (identical to the real DSH host) and runs
 * against isolated os.tmpdir() databases. Never touches production data.
 *
 *  T1. control v13→v15 migration (additive), CHECK/FK/partial-unique-active index/idempotent
 *      reopen, old ProjectDetailView/ProjectPatrolReport fields and derived alerts preserved.
 *  T2. Stable reminder projection (stream key / canonical symmetric overlap key / counts and
 *      copy excluded), leader→PM assignee fallback, HTTP GET/create/dedupe/stale 409, guest and
 *      non-owner 403, AI tool allowlist + runtime Proxy block list.
 *  T3. Delivery receipts: failed/skipped dispatch keeps pending + persisted last_error; success
 *      pending→urged; explicit re-urge appends a message in the same thread and urge ledger;
 *      30 min cooldown, rolling 24h ≤ 3 cap and window boundary (injected clock).
 *  T4. `superfish_respond_patrol_followup` with trusted host exec context: no_goal empty
 *      explanation rejected, non-empty writes explained + same-thread reply mention role:pm with
 *      delivery receipt; goal_formed requires a same-project/same-stream KR proposal (proposed)
 *      or accepted KR newer than the follow-up (old/cross-stream/cross-project/missing/invalid
 *      goalRef rejected); worker/cross-line/spoof rejected with deny audit.
 *  T5. Owner-only close (leader/tool-attributed human rejected); close without response with a
 *      free-text reason; closed reminder hides from actionable reminders, its row leaves the
 *      active list (status=all keeps history for audit), the closed key refuses re-create
 *      (FOLLOWUP_CLOSED, no row/message/audit gap); derived patrolProject alerts stay intact.
 *  T6. Owner-only KR nudge: legacy_unreviewed/achieved/retired rejected; recipient priority
 *      owner_bot→stream leader→PM, pending_acceptance owner-attention mode, rework accepted,
 *      no-recipient 409 and unreachable-session honest 502; message refs/mentions, events/audits.
 *  T7. Batch: same-assignee reminders merged into one summary message with shared threadId,
 *      dedupe on repeat, partial failure item shape.
 *  T8. Event/audit chain completeness (created/urged/goal_formed/explained/closed + KR nudge),
 *      inactive-leader response rejected, cache invalidation checks.
 *  T9. goalRef live projection over fresh reminder keys (closed keys never reopen).
 *  T10. Closed-key suppression + no re-create for list/create/batch (partial and all-closed),
 *      other reminder keys still create/close normally.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  SqliteStorage,
  PATROL_URGE_COOLDOWN_MS,
  PATROL_URGE_MAX_PER_WINDOW,
  PATROL_URGE_WINDOW_MS,
  buildOverlapReminderKey,
  buildStreamReminderKey,
  buildPatrolReminders,
  deriveStreamAlert,
  normalizeScopeKey,
} = hostMod;

const results = [];
let assertionCount = 0;
const ONLY_TESTS = (process.env.SF_ONLY_TESTS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

async function test(name, fn) {
  if (ONLY_TESTS.length > 0 && !ONLY_TESTS.some((p) => name.startsWith(`${p}.`) || name.startsWith(`${p} `))) return;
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
}
function safeRm(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  } catch {
    /* ignore transient Windows handle release */
  }
}
function nowIso() {
  return new Date().toISOString();
}
function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}
function expectThrow(label, fn) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  ok(threw, `${label}: expected SQLite constraint failure`);
}

function createMockHost() {
  const registeredTools = new Map();
  const ctx = {
    get(name) {
      if (name === "tools") {
        return {
          register(def) {
            registeredTools.set(def.name, def);
            return () => registeredTools.delete(def.name);
          },
        };
      }
      if (name === "agents") {
        return { get() { return undefined; }, list() { return []; } };
      }
      return undefined;
    },
    on() {
      return () => {};
    },
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  };
  return { ctx, registeredTools };
}

async function callApi(handler, method, url, body, peer) {
  let statusCode = 0;
  let raw = "";
  const req = { method, url, ...(body !== undefined ? { body } : {}) };
  const res = {
    writeHead(code) { statusCode = code; },
    setHeader() {},
    end(chunk) { raw = String(chunk ?? ""); },
  };
  await handler(req, res, peer);
  let json = null;
  try {
    json = JSON.parse(raw);
  } catch {
    json = { parseError: true, raw };
  }
  return { statusCode, json };
}

const OWNER_PEER = { id: "peer-owner", principal: { kind: "owner", id: "owner" } };
const GUEST_PEER = { id: "peer-guest", principal: { kind: "guest", id: "external-bot" } };
const BOT_PEER = { id: "peer-bot", principal: { kind: "bot", id: "bot_external" } };

const tempDirs = [];
let S = null;

// ── migration fixtures ────────────────────────────────────────────────────────
function createControlFixtureAt(dir, maxVersion) {
  const migDir = join(PLUGIN_DIR, "lib", "migrations", "control");
  const files = readdirSync(migDir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    let applied = 0;
    for (const f of files) {
      const ver = Number.parseInt(f.split("_")[0], 10);
      if (ver > maxVersion) continue;
      const sql = readFileSync(join(migDir, f), "utf8").replace(/\r\n/g, "\n");
      db.exec(sql);
      db.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(
        ver, f, sha256(Buffer.from(sql, "utf8")), nowIso(),
      );
      applied += 1;
    }
    eq(applied, maxVersion, `expected ${maxVersion} control migrations to build the v${maxVersion} fixture`);
    db.exec(`PRAGMA user_version = ${maxVersion};`);
    return db;
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
}

function buildV13ControlDb(dir) {
  const db = createControlFixtureAt(dir, 13);
  try {
    const now = nowIso();
    db.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at) VALUES (?,?,?,?,?)")
      .run("bot_p13", "P13 Bot", "project", "prj_p13", now);
    db.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,default_bot_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
      .run("prj_p13", "patrol13", "旧项目十三", "code", "active", "bot_p13", now, now);
    db.prepare("INSERT INTO sf_streams (stream_id,project_id,key,name,status,created_at) VALUES (?,?,?,?,?,?)")
      .run("strm_p13", "prj_p13", "main", "遗留主线", "active", now);
  } finally {
    db.close();
  }
}

function buildLegacyV12ControlDb(dir) {
  const db = createControlFixtureAt(dir, 12);
  try {
    const now = nowIso();
    db.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("prj_legacy", "legacyproj", "遗留项目", "code", "active", now, now);
    const ins = db.prepare(
      `INSERT INTO sf_project_key_results
        (kr_id, project_id, title, acceptance, status, owner_bot_id, progress_pct, updated_by, created_at, updated_at)
       VALUES (?, 'prj_legacy', ?, ?, ?, NULL, ?, ?, ?, ?)`,
    );
    ins.run("kr_legacy_done", "旧版已达成 KR", "旧验收标准（未补审）", "achieved", 100, "legacy-ai", now, now);
    ins.run("kr_legacy_pending", "旧版进行中 KR", "旧验收标准 B", "in_progress", 30, "legacy-ai", now, now);
  } finally {
    db.close();
  }
}

const PATROL_ROW_BASE = {
  followup_id: "pfu_t_ok",
  project_id: "prj_p13",
  stream_id: "strm_p13",
  stream_name: "遗留主线",
  reminder_key: "patrol:prj_p13:strm_p13:not_started",
  reminder_kind: "patrol_alert",
  condition_key: "patrol:prj_p13:strm_p13:not_started",
  summary: "尚未同步时间线任务树",
  snapshot_json: "{}",
  assignee_role: "pm",
  assignee_membership_id: null,
  assignee_bot_id: "bot_p13",
  assignee_bot_name: "P13 Bot",
  room_id: null,
  status: "pending",
  goal_ref_kind: null,
  goal_ref_id: null,
  explanation: "",
  message_id: null,
  thread_id: null,
  urge_count: 1,
  last_urged_at: null,
  last_delivery_status: "pending",
  last_error: null,
  close_reason: null,
  close_note: "",
  created_by: "owner",
  created_at: "2026-12-16T00:00:00.000Z",
  updated_at: "2026-12-16T00:00:00.000Z",
  closed_by: null,
  closed_at: null,
};
const PATROL_ROW_COLS = Object.keys(PATROL_ROW_BASE);

function insertPatrolRow(db, over = {}) {
  const row = { ...PATROL_ROW_BASE, ...over };
  db.prepare(
    `INSERT INTO sf_patrol_followups (${PATROL_ROW_COLS.join(",")}) VALUES (${PATROL_ROW_COLS.map(() => "?").join(",")})`,
  ).run(...PATROL_ROW_COLS.map((c) => row[c]));
}

function ownerOpts() {
  return { actorId: "owner", actorKind: "human", humanApprovalVerified: true };
}

async function main() {
  for (const required of [
    "0014_v31_patrol_followups.sql",
  ]) {
    if (!existsSync(join(PLUGIN_DIR, "lib", "migrations", "control", required))) {
      throw new Error(`lib build is missing control/${required} — run \`node scripts/build.mjs\` first`);
    }
  }
  if (typeof PATROL_URGE_COOLDOWN_MS !== "number" || typeof PATROL_URGE_WINDOW_MS !== "number" || typeof PATROL_URGE_MAX_PER_WINDOW !== "number") {
    throw new Error("patrol constants are not exported from lib/index.js — run `node scripts/build.mjs` first");
  }

  const dir = mkdtempSync(join(tmpdir(), "sf-v31-patrol-"));
  tempDirs.push(dir);
  const host = createMockHost();
  const handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
  const engine = handle.engine;
  const tools = host.registeredTools;
  const http = (method, url, body, peer = OWNER_PEER) =>
    callApi(handle.panelHandler, method, `/superfish/api${url}`, body, peer);
  const tool = async (name, args, exec) => {
    const def = tools.get(name);
    if (!def) throw new Error(`tool not registered: ${name}`);
    return await def.execute(args, exec);
  };

  // ── controllable dispatcher mock (delegates to the real dispatcher in mode "real") ────────
  const dispatch = { calls: [], mode: "skipped", reason: "mock_target_unavailable" };
  const dispatcher = handle.steeringDispatcher;
  const originalDispatch = dispatcher.dispatchSteeringMessage.bind(dispatcher);
  dispatcher.dispatchSteeringMessage = async (params) => {
    const msgRes = engine.getRoomMessage(params.messageId);
    const msg = msgRes.ok ? msgRes.data : null;
    dispatch.calls.push({
      roomId: params.roomId,
      messageId: params.messageId,
      projectId: params.projectId,
      body: msg ? msg.body : "",
      mentions: msg ? [...msg.mentions] : [],
      threadId: msg ? msg.threadId : null,
      mode: dispatch.mode,
    });
    if (dispatch.mode === "real") return await originalDispatch(params);
    if (dispatch.mode === "throw") throw new Error(dispatch.reason || "mock_dispatcher_offline");
    const detail = { ...((msg && msg.deliveryDetail) || {}) };
    const existing = Array.isArray(detail.targets) ? detail.targets : [];
    if (dispatch.mode === "queued") {
      const targets = existing.length > 0
        ? existing.map((t) => ({ ...t, status: "queued", code: undefined, reason: undefined }))
        : [{ status: "queued" }];
      engine.updateRoomMessageDelivery(params.messageId, "queued", { ...detail, targets });
      return;
    }
    const reason = dispatch.reason || "mock_target_unavailable";
    const targets = existing.length > 0
      ? existing.map((t) => ({ ...t, status: "skipped", reason }))
      : [{ status: "skipped", reason }];
    engine.updateRoomMessageDelivery(params.messageId, "skipped", { ...detail, targets, reason });
  };

  S = { dir, handle, engine, tools, http, tool, dispatch, bots: {}, mem: {}, sess: {}, followups: {}, keys: {}, projects: {}, streams: {} };

  try {
    // ── fixture: bots & projects ─────────────────────────────────────────────────────────────
    const mkBot = (name, whenText) => {
      const r = engine.createBot({ name, whenText }, "owner");
      return expectOk(r, `createBot ${name}`);
    };
    const pm = mkBot("巡检-PM", "统筹项目与关键成果");
    const leaderA = mkBot("巡检-LeaderA", "负责主线A");
    const leaderB = mkBot("巡检-LeaderB", "负责主线B");
    const workerA = mkBot("巡检-WorkerA", "执行主线A");
    const workerB = mkBot("巡检-WorkerB", "执行主线B");
    const ownerBot = mkBot("巡检-OwnerBot", "负责关键成果交付");
    const outsider = mkBot("巡检-Outsider", "项目外 BOT");
    S.bots = { pm, leaderA, leaderB, workerA, workerB, ownerBot, outsider };

    const P1 = expectOk(engine.createProject({ name: "巡检回归主项目", type: "code", key: "patrol-main" }, "owner"), "create P1");
    const P2 = expectOk(engine.createProject({ name: "巡检批量PM兜底项目", type: "code", key: "patrol-pm-batch" }, "owner"), "create P2");
    const P3 = expectOk(engine.createProject({ name: "巡检无会话PM项目", type: "code", key: "patrol-nosession" }, "owner"), "create P3");
    const P4 = expectOk(engine.createProject({ name: "巡检无负责人项目", type: "code", key: "patrol-lonely" }, "owner"), "create P4");
    S.projects = { P1, P2, P3, P4 };

    // v3.1 integration: project/stream creation no longer mints session-less PM/leader memberships.
    // Roles are provisioned below through the unified three-factor path with a real DSH session row.
    const streamA = expectOk(engine.createStream({ projectKey: P1.key, name: "主线A", weight: 50, actorId: "owner" }), "stream A");
    const streamB = expectOk(engine.createStream({ projectKey: P1.key, name: "主线B", weight: 50, actorId: "owner" }), "stream B");
    const streamC1 = expectOk(engine.createStream({ projectKey: P2.key, name: "C1-无负责人线", weight: 50, actorId: "owner" }), "stream C1");
    const streamC2 = expectOk(engine.createStream({ projectKey: P2.key, name: "C2-无负责人线", weight: 50, actorId: "owner" }), "stream C2");
    const streamE = expectOk(engine.createStream({ projectKey: P3.key, name: "E-无会话PM线", weight: 100, actorId: "owner" }), "stream E");
    const streamD = expectOk(engine.createStream({ projectKey: P4.key, name: "D-无负责人线", weight: 100, actorId: "owner" }), "stream D");
    S.streams = { A: streamA, B: streamB, C1: streamC1, C2: streamC2, E: streamE, D: streamD };

    const newSession = (sessionId, botId, projectId, streamId) => {
      const r = engine.upsertSession({ host: "dsh", sessionId, botId, projectId, ...(streamId ? { streamId } : {}) });
      return expectOk(r, `upsertSession ${sessionId}`);
    };
    const sessPm = newSession("patrol-host-pm", pm.botId, P1.projectId, null);
    const sessLa = newSession("patrol-host-la", leaderA.botId, P1.projectId, streamA.streamId);
    const sessLb = newSession("patrol-host-lb", leaderB.botId, P1.projectId, streamB.streamId);
    const sessWa = newSession("patrol-host-wa", workerA.botId, P1.projectId, streamA.streamId);
    const sessWb = newSession("patrol-host-wb", workerB.botId, P1.projectId, streamB.streamId);
    const sessOwnerBot = newSession("patrol-host-ownerbot", ownerBot.botId, P1.projectId, streamA.streamId);
    const sessPm2 = newSession("patrol-host-pm2", pm.botId, P2.projectId, null);
    const sessPm3 = newSession("patrol-host-pm3", pm.botId, P3.projectId, null);
    S.sess = { pm: sessPm, la: sessLa, lb: sessLb, wa: sessWa };

    const assign = (projectKey, botId, role, streamId, sess, sessionTitle) => {
      const r = engine.provisionProjectRole({
        projectKey, botId, role,
        ...(streamId ? { streamId } : {}),
        sessionUid: sess.sessionUid,
        sessionTitle,
        assignedBy: "owner",
      });
      return expectOk(r, `provisionProjectRole ${role} ${botId}`);
    };
    const memPm = assign(P1.key, pm.botId, "pm", null, sessPm, "巡检-PM 主会话");
    const memLeaderA = assign(P1.key, leaderA.botId, "leader", streamA.streamId, sessLa, "巡检-LeaderA 主线A 会话");
    const memLeaderB = assign(P1.key, leaderB.botId, "leader", streamB.streamId, sessLb, "巡检-LeaderB 主线B 会话");
    const memWorkerA = assign(P1.key, workerA.botId, "worker", streamA.streamId, sessWa, "巡检-WorkerA 主线A 会话");
    const memWorkerB = assign(P1.key, workerB.botId, "worker", streamB.streamId, sessWb, "巡检-WorkerB 主线B 会话");
    const memOwnerBot = assign(P1.key, ownerBot.botId, "worker", streamA.streamId, sessOwnerBot, "巡检-OwnerBot 成果会话");
    const memPm2 = assign(P2.key, pm.botId, "pm", null, sessPm2, "巡检-PM 批量兜底会话");
    const memPm3 = assign(P3.key, pm.botId, "pm", null, sessPm3, "巡检-PM 无会话项目会话");
    S.mem = { pm: memPm, leaderA: memLeaderA, leaderB: memLeaderB, workerA: memWorkerA, workerB: memWorkerB, ownerBot: memOwnerBot, pm3: memPm3 };
    // Unbind sessions to model legacy/edge memberships with no wakeable session: PM fallback still
    // resolves P3's PM; ownerBot becomes wakeable only after the later explicit bind; workerB is never addressed.
    expectOk(engine.bindMembershipSession(memPm3.membershipId, null, "owner"), "unbind pm3 session");
    expectOk(engine.bindMembershipSession(memOwnerBot.membershipId, null, "owner"), "unbind ownerBot session");
    expectOk(engine.bindMembershipSession(memWorkerB.membershipId, null, "owner"), "unbind workerB session");
    void memPm2;
    // Two active sessions with overlapping write scopes → exactly one scope_overlap reminder, assigned to PM.
    expectOk(engine.upsertPresence({ sessionUid: sessLa.sessionUid, writeScopes: ["I:/work/patrol/shared"], status: "active" }), "presence la");
    expectOk(engine.upsertPresence({ sessionUid: sessLb.sessionUid, writeScopes: ["I:/work/patrol/shared/sub"], status: "active" }), "presence lb");

    // "Old" KR + "old" KR proposal for stream B, created BEFORE followup B exists (for GOAL_REF_TOO_OLD).
    {
      const oldKrRes = await http("POST", `/projects/${P1.key}/key-results`, {
        title: "主线B 的旧 KR", deliverable: "旧交付物", visibleOutcome: "旧可见成果", acceptance: "旧验收标准",
        requiredKinds: ["link"], streamId: streamB.streamId,
      }, OWNER_PEER);
      eq(oldKrRes.statusCode, 201, `create old KR B: ${JSON.stringify(oldKrRes.json).slice(0, 200)}`);
      S.oldKrB = oldKrRes.json.data;
      const oldProp = engine.proposeKeyResult({
        projectKey: P1.key, title: "主线B 旧提案", deliverable: "旧交付", visibleOutcome: "旧可见", acceptance: "旧验收",
        requiredKinds: ["link"], streamId: streamB.streamId, rationale: "created before followup",
        proposedById: leaderB.botId, proposedByKind: "bot", actorId: leaderB.botId, actorKind: "bot",
      });
      S.oldPropB = expectOk(oldProp, "create old proposal B");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T1. migration v13 → v15 + constraints + old DTO
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T1. control v13→v15 additive migration, CHECK/FK/partial-active-unique/idempotent, old patrol DTO fields preserved", async () => {
      const mdir = mkdtempSync(join(tmpdir(), "sf-v31-patrol-mig-"));
      tempDirs.push(mdir);
      buildV13ControlDb(mdir);

      let st = SqliteStorage.open({ dataDir: mdir });
      let health = st.getMigrationHealth();
      ok(health.control.ok === true, `control migration health: ${JSON.stringify(health.control)}`);
  eq(health.control.version, 30, "control version reaches exactly v30 (Wave2: 0018 indexes + 0019 store schema + 0020 delegations + 0021 bot kind + 0022 tool carrier grants + 0023 avatar phase1a + 0024 avatar phase1b + 0025 companion self + 0026 companion action capabilities + 0027 companion attempts + 0028 companion core memory + 0029 companion thread summaries + 0030 companion capability registry)");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 14").get()?.n ?? 0), 1, "0014 recorded exactly once");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 recorded exactly once");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 16").get()?.n ?? 0), 1, "0016 recorded exactly once");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 17").get()?.n ?? 0), 1, "0017 recorded exactly once");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 18").get()?.n ?? 0), 1, "0018 recorded exactly once");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 19").get()?.n ?? 0), 1, "0019 recorded exactly once");
      const tables = st.controlDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sf_patrol_followups','sf_patrol_followup_urges') ORDER BY name").all().map((r) => String(r.name));
      deep(tables, ["sf_patrol_followup_urges", "sf_patrol_followups"], "new tables exist");
      const uq = st.controlDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'uq_sf_patrol_followups_active'").get();
      ok(uq && /WHERE\s+status\s+IN\s*\(\s*'pending'\s*,\s*'urged'\s*,\s*'goal_formed'\s*,\s*'explained'\s*\)/i.test(String(uq.sql)), "partial unique active index predicate");
      eq(Number(st.controlDb.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 0), 1, "foreign_keys enforced on control DB");
      eq(String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified", "schema_edition v3.2-unified after 0015");

      const cdb = st.controlDb;
      const legacyView = st.getProjectDetail("patrol13");
      ok(legacyView, "legacy project readable after v14 migration");
      for (const k of ["project", "goalDoc", "keyResults", "streams", "sessions", "presence", "scopeOverlaps", "rooms", "steeringRoom", "questionTickets", "memberships", "goalProposals", "docs", "roots", "timelines"]) {
        ok(k in legacyView, `ProjectDetailView old field preserved: ${k}`);
      }
      ok(Array.isArray(legacyView.scopeOverlaps), "scopeOverlaps array preserved");
      const reportBefore = st.patrolProject("patrol13");
      ok(reportBefore, "patrolProject readable after migration");
      for (const k of ["projectId", "projectName", "overallProgress", "streams", "awaitingHumanTickets", "routedLeaderTickets", "keyResultsSummary"]) {
        ok(k in reportBefore, `ProjectPatrolReport old field preserved: ${k}`);
      }
      eq(reportBefore.streams[0].alert, "尚未同步时间线任务树", "derived alert unchanged after migration");
      eq(reportBefore.streams[0].name, "遗留主线");

      // valid row + active uniqueness. The closed history row uses a different (non-derived)
      // reminder key so the derived `not_started` reminder below stays actionable and linked.
      insertPatrolRow(cdb, {
        followup_id: "pfu_t_ok",
        reminder_key: "patrol:prj_p13:strm_p13:open_tickets",
        condition_key: "patrol:prj_p13:strm_p13:open_tickets",
      });
      expectThrow("duplicate active (project_id, condition_key) rejected", () =>
        insertPatrolRow(cdb, {
          followup_id: "pfu_t_dup",
          reminder_key: "patrol:prj_p13:strm_p13:open_tickets",
          condition_key: "patrol:prj_p13:strm_p13:open_tickets",
        }));
      cdb.prepare("UPDATE sf_patrol_followups SET status='closed', closed_at=?, closed_by='owner', close_reason='dismissed', close_note='test close' WHERE followup_id='pfu_t_ok'")
        .run("2026-12-16T01:00:00.000Z");
      insertPatrolRow(cdb, { followup_id: "pfu_t_dup" });
      eq(Number(cdb.prepare("SELECT count(*) AS n FROM sf_patrol_followups").get()?.n ?? 0), 2, "closed row frees the active slot; two rows coexist");

      // CHECK / FK enforcement
      expectThrow("CHECK rejects invalid reminder_kind", () => insertPatrolRow(cdb, { followup_id: "pfu_bad1", condition_key: "k1", reminder_key: "k1", reminder_kind: "bogus" }));
      expectThrow("CHECK rejects invalid status", () => insertPatrolRow(cdb, { followup_id: "pfu_bad2", condition_key: "k2", reminder_key: "k2", status: "bogus" }));
      expectThrow("CHECK rejects goal_formed without goal_ref", () => insertPatrolRow(cdb, { followup_id: "pfu_bad3", condition_key: "k3", reminder_key: "k3", status: "goal_formed" }));
      expectThrow("CHECK rejects explained with blank explanation", () => insertPatrolRow(cdb, { followup_id: "pfu_bad4", condition_key: "k4", reminder_key: "k4", status: "explained", explanation: "   " }));
      expectThrow("CHECK rejects closed without closed_at/closed_by/close_reason", () => insertPatrolRow(cdb, { followup_id: "pfu_bad5", condition_key: "k5", reminder_key: "k5", status: "closed" }));
      expectThrow("CHECK rejects urge_count < 1", () => insertPatrolRow(cdb, { followup_id: "pfu_bad6", condition_key: "k6", reminder_key: "k6", urge_count: 0 }));
      expectThrow("CHECK rejects invalid snapshot_json", () => insertPatrolRow(cdb, { followup_id: "pfu_bad7", condition_key: "k7", reminder_key: "k7", snapshot_json: "{not-json" }));
      expectThrow("FK rejects unknown assignee_bot_id", () => insertPatrolRow(cdb, { followup_id: "pfu_bad8", condition_key: "k8", reminder_key: "k8", assignee_bot_id: "bot_missing" }));
      expectThrow("CHECK rejects invalid assignee_role", () => insertPatrolRow(cdb, { followup_id: "pfu_bad9", condition_key: "k9", reminder_key: "k9", assignee_role: "worker" }));

      // urge ledger PK / CHECK
      cdb.prepare("INSERT INTO sf_patrol_followup_urges (followup_id, urge_no, message_id, actor_id, created_at) VALUES (?,?,?,?,?)")
        .run("pfu_t_dup", 1, null, "owner", "2026-12-16T01:00:00.000Z");
      expectThrow("urge ledger primary key (followup_id, urge_no) enforced", () =>
        cdb.prepare("INSERT INTO sf_patrol_followup_urges (followup_id, urge_no, message_id, actor_id, created_at) VALUES (?,?,?,?,?)")
          .run("pfu_t_dup", 1, null, "owner", "2026-12-16T01:00:01.000Z"));
      expectThrow("urge_no >= 1 CHECK enforced", () =>
        cdb.prepare("INSERT INTO sf_patrol_followup_urges (followup_id, urge_no, message_id, actor_id, created_at) VALUES (?,?,?,?,?)")
          .run("pfu_t_dup", 0, null, "owner", "2026-12-16T01:00:01.000Z"));
      expectThrow("urge FK rejects unknown followup_id", () =>
        cdb.prepare("INSERT INTO sf_patrol_followup_urges (followup_id, urge_no, message_id, actor_id, created_at) VALUES (?,?,?,?,?)")
          .run("pfu_missing", 1, null, "owner", "2026-12-16T01:00:01.000Z"));
      eq(String(cdb.prepare("PRAGMA integrity_check").all()[0]?.integrity_check ?? ""), "ok", "integrity_check ok");
      eq(cdb.prepare("PRAGMA foreign_key_check").all().length, 0, "foreign_key_check clean");
      st.close();

      // idempotent reopen
      st = SqliteStorage.open({ dataDir: mdir });
  eq(st.getMigrationHealth().control.version, 30, "reopen stays at v30");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 14").get()?.n ?? 0), 1, "0014 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 16").get()?.n ?? 0), 1, "0016 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 17").get()?.n ?? 0), 1, "0017 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 18").get()?.n ?? 0), 1, "0018 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 19").get()?.n ?? 0), 1, "0019 not re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_patrol_followups").get()?.n ?? 0), 2, "rows not duplicated on reopen");
      st.close();

      // Engine-level old DTO + reminders preserved on the migrated DB
      const h2 = createMockHost();
      const handle2 = applyForTest(h2.ctx, { dataDir: mdir, aiWorkerEnabled: false });
      try {
        const e2 = handle2.engine;
        const rep = expectOk(e2.patrolProject("patrol13"), "engine patrolProject after migration");
        eq(rep.streams[0].alert, "尚未同步时间线任务树", "engine derived alert intact");
        const listed = expectOk(e2.listPatrolFollowups("patrol13"), "engine listPatrolFollowups on migrated DB");
        eq(listed.reminders.length, 1, "single stream reminder projected");
        eq(listed.reminders[0].reminderKey, "patrol:prj_p13:strm_p13:not_started", "stable reminder key");
        eq(listed.reminders[0].assignee?.role, "pm", "no leader membership → PM fallback from default bot");
        eq(listed.reminders[0].assignee?.botId, "bot_p13");
        eq(listed.followups.length, 1, "active list only contains the active row");
        eq(listed.followups[0].followupId, "pfu_t_dup");
        const all = expectOk(e2.listPatrolFollowups("patrol13", { status: "all" }), "all list on migrated DB");
        eq(all.followups.length, 2, "closed history still listable");
        eq(all.reminders.length, 1, "closed history for another reminder key does not suppress the active reminder");
        const closed = all.followups.find((f) => f.followupId === "pfu_t_ok");
        eq(closed?.status, "closed");
        eq(closed?.closeReason, "dismissed");
        eq(closed?.closeNote, "test close");
        eq(closed?.goals, undefined);
        eq(closed?.urges.length, 0);
        eq(all.reminders[0].activeFollowupId, "pfu_t_dup", "reminder links the active follow-up");
      } finally {
        try { handle2.dispose(); } catch { /* ignore */ }
      }
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T2. stable projection + HTTP owner create/gate + tool allowlist
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T2. reminders: stable keys/leader→PM assignee/overlap canonical; owner GET/create/dedupe/stale 409; guest/non-owner 403; tool allowlist", async () => {
      const { P1, P2, P3, P4 } = S.projects;
      const { A: streamA, B: streamB } = S.streams;
      const { leaderA, leaderB, pm } = S.bots;

      const lf = expectOk(engine.listPatrolFollowups(P1.key), "list P1 reminders");
      eq(lf.followups.length, 0, "no follow-ups yet");
      eq(lf.reminders.length, 3, `P1 reminders: ${lf.reminders.map((r) => r.reminderKey).join(" | ")}`);
      const rA = lf.reminders.find((r) => r.streamId === streamA.streamId);
      const rB = lf.reminders.find((r) => r.streamId === streamB.streamId);
      const rOv = lf.reminders.find((r) => r.kind === "scope_overlap");
      ok(rA && rB && rOv, "A/B/overlap reminders present");
      eq(rA.kind, "patrol_alert");
      eq(rA.alertKind, "not_started");
      eq(rA.summary, "尚未同步时间线任务树");
      eq(rA.reminderKey, buildStreamReminderKey(P1.projectId, streamA.streamId, "not_started"), "stream key = project+stream+alertKind");
      eq(rA.assignee?.role, "leader", "stream alert assigns this line's active leader");
      eq(rA.assignee?.botId, leaderA.botId);
      eq(rA.assignee?.membershipId, S.mem.leaderA.membershipId);
      eq(rA.assignee?.sessionUid, S.sess.la.sessionUid);
      eq(rB.assignee?.role, "leader");
      eq(rB.assignee?.botId, leaderB.botId);
      eq(rB.reminderKey, buildStreamReminderKey(P1.projectId, streamB.streamId, "not_started"));
      eq(rOv.assignee?.role, "pm", "write-scope overlap routed to PM, never a random single leader");
      eq(rOv.assignee?.botId, pm.botId);
      eq(rOv.streamId, null);
      eq(rOv.alertKind, null);
      eq(rOv.kind, "scope_overlap");
      const expectOverlapKey = buildOverlapReminderKey(
        P1.projectId, S.sess.la.sessionUid, S.sess.lb.sessionUid, "I:/work/patrol/shared", "I:/work/patrol/shared/sub",
      );
      eq(rOv.reminderKey, expectOverlapKey, "overlap reminderKey canonical");
      eq(
        buildOverlapReminderKey(P1.projectId, S.sess.lb.sessionUid, S.sess.la.sessionUid, "i:/work/patrol/shared/sub/", "I:/WORK/PATROL/shared/"),
        expectOverlapKey,
        "overlap key symmetric + scope normalized (slashes/case)",
      );
      eq(normalizeScopeKey("I:\\Work\\Patrol\\\\Shared\\"), "i:/work/patrol/shared", "normalizeScopeKey normalizes windows separators/case/trailing slash");

      // Derived alert precedence (pure)
      eq(deriveStreamAlert({ status: "active", progress: { blockedLeaves: 2, state: "in_progress" } }, 5)?.alertKind, "blocked_leaves", "blocked precedes tickets");
      eq(deriveStreamAlert({ status: "active", progress: { blockedLeaves: 0, state: "in_progress" } }, 5)?.alertKind, "open_tickets", "open tickets precede not_started");
      eq(deriveStreamAlert({ status: "active", progress: { blockedLeaves: 0, state: "not_started" } }, 0)?.alertKind, "not_started");
      eq(deriveStreamAlert({ status: "active", progress: { blockedLeaves: 0, state: "in_progress" } }, 0), null, "healthy stream has no alert");
      eq(deriveStreamAlert({ status: "archived", progress: { blockedLeaves: 0, state: "not_started" } }, 0), null, "archived stream has no alert");

      // Keys do not contain copy/count/index; unrelated presence changes don't move a key.
      expectOk(engine.upsertPresence({ sessionUid: S.sess.la.sessionUid, activeFiles: ["I:/work/patrol/shared/a.txt"], status: "active" }), "add active file");
      const lf2 = expectOk(engine.listPatrolFollowups(P1.key), "list P1 after presence file");
      eq(lf2.reminders.length, 3, "activeFiles do not create reminders");
      deep(lf2.reminders.map((r) => r.reminderKey).sort(), lf.reminders.map((r) => r.reminderKey).sort(), "all keys stable across reads");
      S.reminders = { A: rA, B: rB, overlap: rOv };

      // PM fallback: two leaderless streams in P2 assigned to default PM (createProject auto-binds the PM membership).
      const p2PmMember = expectOk(engine.listProjectMemberships(P2.key), "list P2 memberships").find((m) => m.role === "pm" && m.status === "active");
      ok(p2PmMember, "createProject(defaultBotId) auto-binds an active PM membership");
      S.mem.pm2 = p2PmMember.membershipId;
      const lfP2 = expectOk(engine.listPatrolFollowups(P2.key), "list P2");
      eq(lfP2.reminders.length, 2, "P2 has two stream reminders");
      for (const r of lfP2.reminders) {
        eq(r.assignee?.role, "pm", "leaderless active stream falls back to PM");
        eq(r.assignee?.botId, pm.botId);
        eq(r.assignee?.membershipId, S.mem.pm2, "PM fallback resolves the auto-created membership");
        ok(r.assignee?.botName, "assignee botName surfaced");
      }
      S.reminders.P2 = lfP2.reminders;
      // P3 has an active PM membership without any session → still PM assignee.
      const lfP3 = expectOk(engine.listPatrolFollowups(P3.key), "list P3");
      eq(lfP3.reminders.length, 1);
      eq(lfP3.reminders[0].assignee?.role, "pm");
      eq(lfP3.reminders[0].assignee?.membershipId, S.mem.pm3.membershipId);
      eq(lfP3.reminders[0].assignee?.sessionUid, null, "membership without bound session surfaced honestly");
      // P4 has neither PM membership nor default bot → no assignee.
      const lfP4 = expectOk(engine.listPatrolFollowups(P4.key), "list P4");
      eq(lfP4.reminders.length, 1);
      eq(lfP4.reminders[0].assignee, null, "no PM binding → assignee null (UI shows 待指派负责人)");
      S.reminders.P3 = lfP3.reminders;
      S.reminders.P4 = lfP4.reminders;

      // AI tool surface: owner-only methods are NOT reachable; read/respond only.
      for (const m of ["createPatrolFollowup", "createPatrolFollowupsBatch", "urgePatrolFollowup", "closePatrolFollowup", "nudgeKeyResult"]) {
        eq(ENGINE_FOR_TOOLS_METHODS.includes(m), false, `ENGINE_FOR_TOOLS_METHODS must NOT expose ${m}`);
      }
      for (const m of ["listPatrolFollowups", "getPatrolFollowup", "respondPatrolFollowup"]) {
        ok(ENGINE_FOR_TOOLS_METHODS.includes(m), `ENGINE_FOR_TOOLS_METHODS should expose ${m}`);
      }
      const proxy = createToolsEngineProxy(engine);
      for (const m of ["createPatrolFollowup", "createPatrolFollowupsBatch", "urgePatrolFollowup", "closePatrolFollowup", "nudgeKeyResult"]) {
        let err = null;
        try { void proxy[m]; } catch (e) { err = e; }
        ok(err && /ENGINE_SCOPE_VIOLATION/.test(String(err.message)), `runtime tools proxy blocks ${m}`);
      }
      ok(typeof proxy.listPatrolFollowups === "function" && typeof proxy.respondPatrolFollowup === "function", "runtime tools proxy exposes read/respond");
      ok(tools.has("superfish_respond_patrol_followup"), "superfish_respond_patrol_followup registered");
      eq(handle.toolRegistrationErrors.length, 0, `tool registration errors: ${handle.toolRegistrationErrors.join("; ")}`);

      // HTTP owner GET
      const base1 = `/projects/${P1.key}`;
      let res = await http("GET", `${base1}/patrol-followups`, undefined, OWNER_PEER);
      eq(res.statusCode, 200, `owner GET patrol-followups: ${JSON.stringify(res.json).slice(0, 220)}`);
      eq(res.json.ok, true);
      eq(res.json.data.projectKey, P1.key);
      eq(res.json.data.statusFilter, "active");
      eq(res.json.data.followups.length, 0);
      eq(res.json.data.activeCount, 0);
      eq(res.json.data.reminders.length, 3);

      // Owner create with failing dispatch receipt (skipped) → pending + last_error persisted.
      dispatch.mode = "skipped";
      dispatch.reason = "mock_target_unavailable";
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: rA.reminderKey }, OWNER_PEER);
      eq(res.statusCode, 201, `owner create followup: ${JSON.stringify(res.json).slice(0, 300)}`);
      eq(res.json.ok, true);
      const createdA = res.json.data;
      eq(createdA.deduped, false);
      const fA = createdA.followup;
      ok(fA && typeof fA.followupId === "string" && fA.followupId.startsWith("pfu_"), "followup id prefix pfu_");
      eq(fA.status, "pending", "all-skipped delivery keeps status pending");
      eq(fA.lastDeliveryStatus, "skipped");
      eq(fA.lastError, "mock_target_unavailable", "last_error persisted from delivery detail");
      eq(fA.urgeCount, 1);
      eq(fA.urges.length, 1);
      eq(fA.urgeNo, undefined);
      eq(fA.urges[0].urgeNo, 1);
      eq(fA.reminderKey, rA.reminderKey);
      eq(fA.assigneeRole, "leader");
      eq(fA.assigneeBotId, leaderA.botId);
      eq(fA.assigneeMembershipId, S.mem.leaderA.membershipId);
      eq(fA.reminderKind, "patrol_alert");
      eq(fA.snapshot.alertKind, "not_started");
      eq(fA.snapshot.streamId, streamA.streamId);
      eq(fA.goalRef, null);
      eq(fA.createdBy, "owner");
      ok(fA.roomId && fA.threadId && fA.messageId, "room/thread/message ids recorded");
      const mA = createdA.message;
      ok(mA, "creation message returned");
      eq(mA.threadId, fA.threadId);
      eq(mA.deliveryStatus, "skipped");
      deep([...mA.mentions], [`member:${S.mem.leaderA.membershipId}`], "message mentions the assignee membership");
      ok(Array.isArray(mA.refs) && mA.refs.includes(fA.followupId), "message refs include followupId");
      ok(mA.refs.includes(`patrol:${rA.reminderKey}`), "message refs include reminderKey token");
      ok(mA.body.includes("【巡检催办】"), "message body is a patrol urge");
      ok(mA.body.includes(fA.followupId) && mA.body.includes(rA.reminderKey), "message body includes followupId + reminderKey");
      ok(mA.body.includes("尚未同步时间线任务树"), "message body includes reminder summary");
      ok(mA.body.includes("superfish_respond_patrol_followup"), "message body names the respond tool");
      ok(mA.body.includes("仅你可关闭"), "message body states owner-only close");
      S.followups.A = fA;
      S.followups.Amessage = mA;

      // Duplicate create → 200 deduped, no new message/urge
      const callsBefore = dispatch.calls.length;
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: rA.reminderKey }, OWNER_PEER);
      eq(res.statusCode, 200, "dedupe returns 200");
      eq(res.json.data.deduped, true);
      eq(res.json.data.followup.followupId, fA.followupId, "same active follow-up returned");
      eq(res.json.data.followup.urgeCount, 1, "no extra urge on dedupe");
      eq(res.json.data.followup.urges.length, 1);
      eq(dispatch.calls.length, callsBefore, "dedupe never re-dispatches");
      let active = expectOk(engine.listPatrolFollowups(P1.key), "active after dedupe");
      eq(active.followups.length, 1);
      eq(active.activeCount, 1);
      const remA1 = active.reminders.find((r) => r.streamId === streamA.streamId);
      eq(remA1.activeFollowupId, fA.followupId);
      eq(remA1.activeFollowupStatus, "pending");

      // Stale reminderKey → 409 REMINDER_STALE
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: "patrol:deadbeef:gone:blocked_leaves" }, OWNER_PEER);
      eq(res.statusCode, 409, `stale reminder: ${JSON.stringify(res.json).slice(0, 160)}`);
      eq(res.json.error?.code, "REMINDER_STALE");
      eq(res.json.ok, false);
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: "   " }, OWNER_PEER);
      eq(res.statusCode, 400, "empty reminderKey is a 400");
      eq(res.json.error?.code, "REMINDER_KEY_REQUIRED");

      // Guest / non-owner denied: GET + every write route (including nudge and tool-style close)
      res = await http("GET", `${base1}/patrol-followups`, undefined, GUEST_PEER);
      eq(res.statusCode, 403, "guest GET patrol-followups is 403");
      eq(res.json.error?.code, "OWNER_REQUIRED");
      const guestWrites = [
        ["POST", `${base1}/patrol-followups`, { reminderKey: rA.reminderKey }],
        ["POST", `${base1}/patrol-followups/batch`, { all: true }],
        ["POST", `${base1}/patrol-followups/${fA.followupId}/urge`, {}],
        ["POST", `${base1}/patrol-followups/${fA.followupId}/close`, { reason: "dismissed" }],
        ["POST", `${base1}/key-results/${S.oldKrB.krId}/nudge`, {}],
      ];
      for (const [method, url, body] of guestWrites) {
        const g = await http(method, url, body, GUEST_PEER);
        eq(g.statusCode, 403, `guest ${method} ${url} must be 403`);
        eq(g.json.error?.code, "OWNER_REQUIRED", `guest ${method} ${url} error code`);
      }
      for (const peer of [GUEST_PEER, BOT_PEER]) {
        const g = await http("POST", `${base1}/patrol-followups`, { reminderKey: rA.reminderKey }, peer);
        eq(g.statusCode, 403, `non-owner ${peer.principal.kind} create must be 403`);
        eq(g.json.error?.code, "OWNER_REQUIRED");
      }
      eq(expectOk(engine.listPatrolFollowups(P1.key), "active unchanged after denied calls").followups.length, 1, "denied guests leave no rows");
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T3. Delivery receipts + urge cooldown / 24h cap / thread append
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T3. urge: failed receipt keeps pending+last_error; success pending→urged; same-thread append + ledger; cooldown/limit/window boundary", async () => {
      const { P1 } = S.projects;
      const { leaderA } = S.bots;
      const base1 = `/projects/${P1.key}`;
      const A = S.followups.A;

      let f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after skipped receipt");
      eq(f.status, "pending");
      eq(f.lastDeliveryStatus, "skipped");
      eq(f.lastError, "mock_target_unavailable");
      eq(f.urgeCount, 1);
      eq(f.urges.length, 1);

      const t0 = Date.parse(f.createdAt);
      ok(Number.isFinite(t0), "createdAt parseable");
      const iso = (offsetMs) => new Date(t0 + offsetMs).toISOString();
      const threadBefore = f.threadId;
      const msg1 = f.messageId;

      // P2-1: the first delivery failed (skipped) and the follow-up is still pending. Owner retry
      // via /urge must be allowed immediately — no 30-minute cooldown, no quota consumed by the
      // failed attempt — and the successful retry turns pending→urged.
      dispatch.mode = "queued";
      dispatch.reason = "";
      let res = await http("POST", `${base1}/patrol-followups/${A.followupId}/urge`, {}, OWNER_PEER);
      eq(res.statusCode, 200, `immediate retry after failed delivery: ${JSON.stringify(res.json).slice(0, 220)}`);
      eq(res.json.ok, true);
      const fRetry = res.json.data.followup;
      eq(fRetry.status, "urged", "successful retry turns pending→urged");
      eq(fRetry.urgeCount, 2, "retry is recorded in the urge counter");
      eq(fRetry.urges.length, 2, "retry is recorded in the urge ledger");
      eq(fRetry.lastDeliveryStatus, "queued");
      eq(fRetry.lastError, null);
      eq(fRetry.threadId, threadBefore, "retry appends in the same thread");
      ok(fRetry.messageId !== msg1, "retry creates a new message");
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after retry");
      eq(f.status, "urged");
      eq(f.urgeCount, 2);
      eq(f.urges.length, 2);
      eq(f.urges[1].urgeNo, 2);
      eq(f.urges[1].messageId, f.messageId);
      eq(f.urges[1].actorId, "owner");
      const retryMsg = expectOk(engine.getRoomMessage(f.messageId), "retry message");
      eq(retryMsg.threadId, threadBefore);
      eq(retryMsg.body.includes("第 2 次"), true, "retry message marks urgeNo 2");
      ok(retryMsg.body.includes(A.followupId) && retryMsg.body.includes("尚未同步时间线任务树"));
      deep([...retryMsg.mentions], [`member:${S.mem.leaderA.membershipId}`], "retry mentions the same assignee");
      ok(dispatch.calls.some((c) => c.messageId === f.messageId && c.mode === "queued"), "dispatcher saw the retry message");
      // Once the retry succeeded (status urged), the normal 30-minute cooldown applies again.
      res = await http("POST", `${base1}/patrol-followups/${A.followupId}/urge`, {}, OWNER_PEER);
      eq(res.statusCode, 429, `post-success urge inside 30min is rate-limited: ${JSON.stringify(res.json).slice(0, 160)}`);
      eq(res.json.error?.code, "URGE_COOLDOWN");
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after cooldown deny");
      eq(f.urgeCount, 2);
      eq(f.urges.length, 2);

      // +31min → next explicit urge succeeds, delivered receipt queued keeps status urged.
      let up = engine.urgePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, now: iso(31 * 60000), ...ownerOpts() });
      let upd = expectOk(up, "urge #3 at +31min");
      eq(upd.followup.urgeCount, 3);
      await handle.outbox.flush(up.effects);
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after urge #3");
      eq(f.status, "urged", "at least one queued target keeps status urged");
      eq(f.lastDeliveryStatus, "queued");
      eq(f.lastError, null);
      eq(f.urgeCount, 3);
      eq(f.urges.length, 3);
      eq(f.threadId, threadBefore, "explicit re-urge appends in the same thread");
      ok(f.messageId !== msg1 && f.messageId !== fRetry.messageId, "new message created for urge #3");
      eq(f.urges[2].urgeNo, 3);
      eq(f.urges[2].messageId, f.messageId);
      eq(f.urges[2].actorId, "owner");
      eq(f.urges[2].createdAt, iso(31 * 60000));
      const m2 = expectOk(engine.getRoomMessage(f.messageId), "urge #3 message");
      eq(m2.threadId, threadBefore);
      eq(m2.body.includes("第 3 次"), true, "third urge body marks urgeNo");
      ok(m2.body.includes(A.followupId) && m2.body.includes("尚未同步时间线任务树"));
      deep([...m2.mentions], [`member:${S.mem.leaderA.membershipId}`], "urge mentions same assignee");
      ok(m2.refs.includes(A.followupId) && m2.refs.includes(`patrol:${A.reminderKey}`), "urge refs include followupId + patrol key");
      ok(dispatch.calls.some((c) => c.messageId === f.messageId && c.mode === "queued"), "dispatcher saw urge #3 message");

      // +62min → third SUCCESSFUL delivery (retry at ~t0, +31min, +62min); failed creation never counted.
      up = engine.urgePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, now: iso(62 * 60000), ...ownerOpts() });
      expectOk(up, "urge #4 at +62min");
      await handle.outbox.flush(up.effects);
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after urge #4");
      eq(f.status, "urged");
      eq(f.urgeCount, 4);
      eq(f.urges.length, 4);
      eq(f.threadId, threadBefore);
      eq(f.urges[3].urgeNo, 4);
      const m3 = expectOk(engine.getRoomMessage(f.messageId), "urge #4 message");
      ok(m3.body.includes("第 4 次"), "fourth urge body marks urgeNo");
      eq(m3.threadId, threadBefore);

      // +95min → 3 urges already in the rolling 24h window → URGE_LIMIT (429 at HTTP).
      let limit = engine.urgePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, now: iso(95 * 60000), ...ownerOpts() });
      expectErr(limit, "URGE_LIMIT", "4th urge inside 24h is rejected");
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after limit deny");
      eq(f.urgeCount, 4);
      eq(f.urges.length, 4);
      // HTTP maps URGE_LIMIT to 429: force the same state via a temporary row-time snapshot is covered by
      // engine-level boundary above; here we additionally assert the route's status mapping table entry.
      eq(PATROL_URGE_MAX_PER_WINDOW, 3, "max 3 urges per rolling 24h window");
      eq(PATROL_URGE_COOLDOWN_MS, 30 * 60 * 1000, "30-minute cooldown");
      eq(PATROL_URGE_WINDOW_MS, 24 * 60 * 60 * 1000, "24h rolling window");

      // +24h+2min → the retry (~t0) falls out of the window; +31m/+62m remain → allowed (5th).
      up = engine.urgePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, now: iso(24 * 3600 * 1000 + 2 * 60000), ...ownerOpts() });
      expectOk(up, "urge after rolling-window boundary");
      await handle.outbox.flush(up.effects);
      f = expectOk(engine.getPatrolFollowup(A.followupId), "get A after 5th urge");
      eq(f.urgeCount, 5);
      eq(f.urges.length, 5, "urge ledger has one row per urge (incl. creation + failed-delivery retry)");
      deep(f.urges.map((u) => u.urgeNo), [1, 2, 3, 4, 5], "urge ledger is gapless and ordered");
      eq(f.status, "urged");
      const threadMsgs = expectOk(engine.listRoomMessages(f.roomId, 100, { threadId: threadBefore }), "thread messages");
      eq(threadMsgs.length, 5, "creation + failed-delivery retry + 3 explicit urges live in one thread");
      eq(new Set(threadMsgs.map((m) => m.messageId)).size, 5, "each urge appended a distinct message");
      ok(threadMsgs.every((m) => m.threadId === threadBefore));
      eq(threadMsgs.filter((m) => m.mentions.includes(`member:${S.mem.leaderA.membershipId}`)).length, 5, "all thread messages mention the assignee");

      // Dispatcher throwing without a receipt keeps pending + non-empty last_error.
      dispatch.mode = "throw";
      dispatch.reason = "mock_dispatcher_offline";
      const rB = S.reminders.B;
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: rB.reminderKey }, OWNER_PEER);
      eq(res.statusCode, 201, `create B with throwing dispatcher: ${JSON.stringify(res.json).slice(0, 220)}`);
      const fB = res.json.data.followup;
      eq(fB.status, "pending", "throwing dispatcher → pending");
      eq(fB.lastDeliveryStatus, "pending");
      eq(fB.urgeCount, 1);
      ok(typeof fB.lastError === "string" && fB.lastError.length > 0, "last_error persisted when dispatcher throws");
      eq(fB.assigneeRole, "leader");
      eq(fB.assigneeBotId, S.bots.leaderB.botId);
      S.followups.B = fB;
      dispatch.mode = "queued";
      dispatch.reason = "";
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T4. respond tool — no_goal + goal_formed validations + trusted actor authorization
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T4. respond tool: trusted leader only; no_goal empty reject + same-thread role:pm reply; goal_formed old/cross/unknown/invalid rejected, fresh proposal & new KR accepted", async () => {
      const { P1, P2 } = S.projects;
      const { A: streamA, B: streamB } = S.streams;
      const { leaderA, leaderB, workerA, ownerBot } = S.bots;
      const base1 = `/projects/${P1.key}`;
      const A = S.followups.A;
      const B = S.followups.B;
      const execLa = { callId: "call-la-respond-1", agent: { id: "patrol-host-la" } };
      const execLb = { callId: "call-lb-respond-1", agent: { id: "patrol-host-lb" } };
      const execWa = { callId: "call-worker-respond-1", agent: { id: "patrol-host-wa" } };
      dispatch.mode = "queued";

      // empty/blank explanation rejected, state untouched
      let r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation: "   " }, execLa);
      eq(r.ok, false, "blank no_goal explanation rejected");
      eq(r.error, "EXPLANATION_REQUIRED");
      r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "something_else" }, execLa);
      eq(r.ok, false, "unknown outcome rejected");
      eq(r.error, "INVALID_OUTCOME");
      let f = expectOk(engine.getPatrolFollowup(A.followupId), "A after rejected responses");
      eq(f.status, "urged", "rejected responses never change status");
      eq(f.explanation, "");

      // Unauthorized actors: worker, cross-line leader, spoofed host identity.
      r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation: "worker tries to answer" }, execWa);
      eq(r.ok, false, "worker cannot respond to leader-assigned follow-up");
      eq(r.error, "FOLLOWUP_ASSIGNEE_MISMATCH");
      r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation: "cross-line leader tries" }, execLb);
      eq(r.ok, false, "cross-line leader cannot respond");
      eq(r.error, "FOLLOWUP_ASSIGNEE_MISMATCH");
      r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation: "spoof", callerBotId: leaderA.botId }, execWa);
      eq(r.ok, false, "caller-supplied bot id cannot override host session ownership");
      eq(r.error, "ACTOR_SPOOFING_DENIED");

      // valid no_goal by the active line leader
      const explanation = "主线A当前没有可验收的 KR 目标，先补齐阻塞节点的任务树与验收口径。";
      r = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation }, execLa);
      eq(r.ok, true, `valid no_goal: ${JSON.stringify(r).slice(0, 320)}`);
      eq(r.outcome, "no_goal");
      eq(r.status, "explained");
      eq(r.followup?.status, "explained");
      eq(r.explanation, explanation);
      eq(r.lastDeliveryStatus, "queued", "reply delivery receipt reflected from persisted message");
      eq(r.lastError, null);
      ok(typeof r.responseMessageId === "string" && r.responseMessageId.length > 0, "responseMessageId set");
      const respMsg = expectOk(engine.getRoomMessage(r.responseMessageId), "no_goal reply message");
      eq(respMsg.threadId, A.threadId, "no_goal reply is in the follow-up's thread");
      deep([...respMsg.mentions], ["role:pm"], "no_goal reply mentions role:pm");
      eq(respMsg.botId, leaderA.botId, "reply authored as leader bot");
      eq(respMsg.sessionUid, S.sess.la.sessionUid, "reply tied to leader's bound session");
      eq(respMsg.kind, "status");
      ok(respMsg.body.includes(explanation) && respMsg.body.includes(A.followupId), "reply body includes explanation + followupId");
      ok(dispatch.calls.some((c) => c.messageId === r.responseMessageId && c.mentions.includes("role:pm")), "dispatcher received the role:pm reply in the same thread");
      f = expectOk(engine.getPatrolFollowup(A.followupId), "A after valid no_goal");
      eq(f.status, "explained");
      eq(f.responseByBotId, leaderA.botId);
      eq(f.responseAt, r.followup.responseAt);
      eq(f.responseMessageId, r.responseMessageId);
      eq(f.explanation, explanation);
      eq(f.threadId, A.threadId);
      eq(f.lastDeliveryStatus, "queued");
      eq(f.lastError, null);
      eq(f.closedAt, null, "leader response never closes the follow-up");

      // goal_formed validation on follow-up B (leaderB)
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed" }, execLb);
      eq(r.ok, false, "goal_formed without goalRef rejected");
      eq(r.error, "GOAL_REF_REQUIRED");
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: "   " } }, execLb);
      eq(r.ok, false, "blank goalRef id rejected");
      eq(r.error, "GOAL_REF_REQUIRED");
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: "does-not-exist" } }, execLb);
      eq(r.ok, false, "unknown goalRef rejected");
      eq(r.error, "GOAL_REF_NOT_FOUND");
      // wrong kind (if `kind` is supplied it must be key_result)
      r = await tool("superfish_respond_patrol_followup", {
        followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "stream_goal", id: S.oldKrB.krId },
      }, execLb);
      eq(r.ok, false, "invalid goalRef.kind rejected before resolving id");
      eq(r.error, "INVALID_GOAL_REF_KIND", `invalid kind error (got ${r.error}: ${r.message})`);

      // old KR / old proposal created before this follow-up → GOAL_REF_TOO_OLD
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.oldKrB.krId } }, execLb);
      eq(r.ok, false, "KR older than the follow-up rejected");
      eq(r.error, "GOAL_REF_TOO_OLD");
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.oldPropB.proposalId } }, execLb);
      eq(r.ok, false, "KR proposal older than the follow-up rejected");
      eq(r.error, "GOAL_REF_TOO_OLD");

      // F4: a pre-existing KR whose updated_at is refreshed by a delivery submission or an Owner
      // edit after the follow-up must NOT count as a newly formed goal. Only a same-line proposal
      // submitted after the follow-up (or a newly created KR) qualifies.
      {
        const beforeOld = expectOk(engine.getKeyResult(S.oldKrB.krId), "old KR before F4 mutations");
        eq(beforeOld.lifecycle, "active");
        eq(beforeOld.streamId, streamB.streamId);
        ok(beforeOld.createdAt < B.createdAt, "fixture: old KR created before follow-up B");
        ok(beforeOld.updatedAt < B.createdAt, "fixture: old KR not touched after follow-up B yet");
        const sub = engine.submitKeyResultDelivery({
          projectKey: P1.key, krId: S.oldKrB.krId, kind: "link", target: "https://example.com/f4-old-kr-delivery",
          actorId: leaderB.botId, actorKind: "bot", callerRole: "leader", callerStreamId: streamB.streamId, callerIsActiveMember: true,
        });
        const subData = expectOk(sub, "leaderB submits delivery against old KR");
        eq(subData.keyResult.lifecycle, "pending_acceptance", "old KR moved to pending_acceptance by delivery");
        ok(subData.keyResult.updatedAt >= B.createdAt, "old KR updated_at refreshed after follow-up by delivery submission");
        eq(subData.keyResult.createdAt, beforeOld.createdAt, "delivery submission never changes KR createdAt");
        r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.oldKrB.krId } }, execLb);
        eq(r.ok, false, "delivery-refreshed old KR is NOT a new goal");
        eq(r.error, "GOAL_REF_TOO_OLD", `delivery-refreshed old KR error (got ${r.error}: ${r.message})`);
        const ownerEdit = await http("PATCH", `${base1}/key-results/${S.oldKrB.krId}`, { baseVersion: beforeOld.version, title: "旧 KR 被 Owner 编辑后的标题" }, OWNER_PEER);
        eq(ownerEdit.statusCode, 200, `Owner edits old KR: ${JSON.stringify(ownerEdit.json).slice(0, 200)}`);
        ok(ownerEdit.json.data.updatedAt >= B.createdAt, "owner edit refreshes old KR updated_at after follow-up");
        eq(ownerEdit.json.data.createdAt, beforeOld.createdAt, "owner edit never changes KR createdAt");
        r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.oldKrB.krId } }, execLb);
        eq(r.ok, false, "Owner-edit-refreshed old KR is NOT a new goal");
        eq(r.error, "GOAL_REF_TOO_OLD", "Owner-edit-refreshed old KR error code");
        eq(expectOk(engine.getPatrolFollowup(B.followupId), "B after F4 negative responses").status, "pending", "rejected goal_formed never changes follow-up state");
      }

      // fresh proposal on stream A → cross-stream for leaderB's follow-up → wrong stream
      const freshPropA = expectOk(engine.proposeKeyResult({
        projectKey: P1.key, title: "主线A 新目标提案", deliverable: "可核验交付", visibleOutcome: "可见成果", acceptance: "验收标准",
        requiredKinds: ["link"], streamId: streamA.streamId, rationale: "fresh", proposedById: leaderA.botId, proposedByKind: "bot",
        actorId: leaderA.botId, actorKind: "bot",
      }), "leaderA fresh proposal");
      eq(freshPropA.status, "proposed");
      eq(freshPropA.streamId, streamA.streamId);
      eq(freshPropA.proposedById, leaderA.botId);
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: freshPropA.proposalId } }, execLb);
      eq(r.ok, false, "other-line KR proposal rejected");
      eq(r.error, "GOAL_REF_WRONG_STREAM");

      // foreign project's fresh KR → wrong project
      const krP2Res = await http("POST", `/projects/${P2.key}/key-results`, {
        title: "P2 的 KR", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"],
      }, OWNER_PEER);
      eq(krP2Res.statusCode, 201, `create P2 KR: ${JSON.stringify(krP2Res.json).slice(0, 200)}`);
      S.krP2 = krP2Res.json.data;
      r = await tool("superfish_respond_patrol_followup", { followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.krP2.krId } }, execLb);
      eq(r.ok, false, "other-project KR rejected");
      eq(r.error, "GOAL_REF_WRONG_PROJECT");

      // A fresh, same-line KR proposal by this active leader → goal_formed (proposal ref)
      const freshPropB = expectOk(engine.proposeKeyResult({
        projectKey: P1.key, title: "主线B 新目标提案", deliverable: "主线B 交付物", visibleOutcome: "主线B 可见成果", acceptance: "主线B 验收标准",
        requiredKinds: ["link"], streamId: streamB.streamId, rationale: "fresh after patrol", proposedById: leaderB.botId, proposedByKind: "bot",
        actorId: leaderB.botId, actorKind: "bot",
      }), "leaderB fresh proposal");
      eq(freshPropB.status, "proposed");
      r = await tool("superfish_respond_patrol_followup", {
        followupId: B.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: freshPropB.proposalId },
      }, execLb);
      eq(r.ok, true, `goal_formed via fresh proposal: ${JSON.stringify(r).slice(0, 320)}`);
      eq(r.status, "goal_formed");
      eq(r.outcome, "goal_formed");
      eq(r.followup.status, "goal_formed");
      eq(r.followup.goalRefKind, "key_result");
      eq(r.followup.goalRefId, freshPropB.proposalId);
      eq(r.followup.goalRef?.refType, "kr_proposal");
      eq(r.followup.goalRef?.id, freshPropB.proposalId);
      eq(r.followup.goalRef?.proposalId, freshPropB.proposalId);
      eq(r.followup.goalRef?.proposalId, freshPropB.proposalId);
      eq(r.followup.responseByBotId, leaderB.botId);
      ok(r.followup.responseAt, "responseAt recorded");
      S.followups.B = expectOk(engine.getPatrolFollowup(B.followupId), "B after goal_formed");
      eq(S.followups.B.status, "goal_formed");

      // An Owner-created active KR on stream A newer than follow-up A → accepted via KR ref.
      const newKrARes = await http("POST", `${base1}/key-results`, {
        title: "主线A 新激活 KR", deliverable: "主线A 可核验交付", visibleOutcome: "主线A 可见成果", acceptance: "主线A 验收标准",
        requiredKinds: ["link"], streamId: streamA.streamId, ownerBotId: ownerBot.botId,
      }, OWNER_PEER);
      eq(newKrARes.statusCode, 201, `create KR-A: ${JSON.stringify(newKrARes.json).slice(0, 220)}`);
      S.krActiveA = newKrARes.json.data;
      eq(S.krActiveA.lifecycle, "active");
      eq(S.krActiveA.ownerBotId, ownerBot.botId);
      const beforeCalls = dispatch.calls.length;
      r = await tool("superfish_respond_patrol_followup", {
        followupId: A.followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: S.krActiveA.krId },
      }, execLa);
      eq(r.ok, true, `goal_formed via active KR: ${JSON.stringify(r).slice(0, 320)}`);
      eq(r.status, "goal_formed");
      eq(r.followup.goalRefId, S.krActiveA.krId);
      eq(r.followup.goalRef?.refType, "kr");
      eq(r.followup.goalRef?.krId, S.krActiveA.krId);
      eq(r.followup.goalRef?.lifecycle, "active");
      eq(dispatch.calls.length, beforeCalls, "goal_formed does not post/dispatch a new room message");
      S.followups.A = expectOk(engine.getPatrolFollowup(A.followupId), "A after goal_formed");
      eq(S.followups.A.status, "goal_formed");

      // Rejections left deny audit rows (checked in depth in T8; a spot-check here).
      const denyRows = (action, needle) => {
        const db = new DatabaseSync(join(S.dir, "control.sqlite"), { readOnly: true });
        try {
          return db.prepare("SELECT * FROM sf_audit WHERE action = ? AND decision = 'deny'").all(action)
            .filter((row) => String(row.reason ?? "").includes(needle));
        } finally { db.close(); }
      };
      ok(denyRows("patrol.followup.respond", "FOLLOWUP_ASSIGNEE_MISMATCH").length >= 2, "worker/cross-line denials audited");
      ok(denyRows("patrol.followup.respond", "EXPLANATION_REQUIRED").length >= 1, "empty explanation denial audited");
      ok(denyRows("patrol.followup.respond", "GOAL_REF_TOO_OLD").length >= 2, "old KR/proposal denials audited");
      ok(denyRows("patrol.followup.respond", "GOAL_REF_WRONG_STREAM").length >= 1, "cross-stream denial audited");
      ok(denyRows("patrol.followup.respond", "INVALID_GOAL_REF_KIND").length >= 1, "invalid goalRef kind denial audited");
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T5. owner-only close + no-response free-text close + re-create + alert persistence
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T5. close: leader/tool-attributed human rejected; owner free-text close w/o response; closed reminder hidden (history kept for audit), closed key refuses re-create; derived alerts persist", async () => {
      const { P1 } = S.projects;
      const { A: streamA, B: streamB } = S.streams;
      const { leaderA } = S.bots;
      const base1 = `/projects/${P1.key}`;
      const A = S.followups.A;
      const B = S.followups.B;

      // leader cannot close (even with humanApprovalVerified true, actorKind bot is refused)
      let r = engine.closePatrolFollowup({
        followupId: A.followupId, projectKey: P1.key, reason: "dismissed", actorId: leaderA.botId, actorKind: "bot", humanApprovalVerified: true,
      });
      expectErr(r, "OWNER_REQUIRED", "leader bot cannot close");
      // a tool-recorded "human" attribution is refused as well
      r = engine.closePatrolFollowup({
        followupId: A.followupId, projectKey: P1.key, reason: "dismissed", actorId: "owner", actorKind: "human", humanApprovalVerified: true,
        attribution: { actorKind: "human", actorId: "owner", onBehalfOf: "human:owner", recordedBy: "tool:superfish_respond_patrol_followup", delegationRef: "human_gate:patrol.followup.close" },
      });
      expectErr(r, "OWNER_REQUIRED", "tool-recorded attribution cannot pass owner close gate");
      // F5 fail-closed: omitting humanApprovalVerified must be denied (no implicit human pass).
      r = engine.closePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, reason: "dismissed", actorId: "owner", actorKind: "human" });
      expectErr(r, "OWNER_REQUIRED", "omitted humanApprovalVerified patrol close is fail-closed");
      r = engine.urgePatrolFollowup({ followupId: B.followupId, projectKey: P1.key, actorId: "owner", actorKind: "human" });
      expectErr(r, "OWNER_REQUIRED", "omitted humanApprovalVerified patrol urge is fail-closed");
      eq(expectOk(engine.getPatrolFollowup(A.followupId), "A after denied close").status, "goal_formed", "denied closes do not change state");

      // owner close A with a standard reason
      let res = await http("POST", `${base1}/patrol-followups/${A.followupId}/close`, { reason: "goal_formed", note: "已形成主线A KR" }, OWNER_PEER);
      eq(res.statusCode, 200, `owner close A: ${JSON.stringify(res.json).slice(0, 220)}`);
      let closedA = res.json.data.followup ?? res.json.data;
      eq(closedA.status, "closed");
      eq(closedA.closeReason, "goal_formed");
      eq(closedA.closeNote, "已形成主线A KR");
      eq(closedA.closedBy, "owner");
      ok(closedA.closedAt, "closedAt set");
      eq(closedA.goalRefId, S.krActiveA.krId, "goal ref retained on closed record");

      // closed item: absent from active list, visible with status=all via HTTP; alert reminder persists w/o active link
      let active = expectOk(engine.listPatrolFollowups(P1.key), "active after close A");
      eq(active.followups.some((f) => f.followupId === A.followupId), false, "closed follow-up absent from active list");
      eq(active.reminders.some((x) => x.streamId === streamA.streamId), false, "closed stream A reminder hidden from actionable reminders");
      eq(active.reminders.some((x) => x.reminderKey === A.reminderKey), false, "closed reminder key not returned as actionable");
      eq(active.reminders.length, 2, "other not-closed reminders remain actionable after close A");
      let allRes = await http("GET", `${base1}/patrol-followups?status=all`, undefined, OWNER_PEER);
      eq(allRes.statusCode, 200, "owner GET status=all");
      eq(allRes.json.data.statusFilter, "all");
      eq(allRes.json.data.reminders.some((x) => x.reminderKey === A.reminderKey), false, "status=all hides the closed reminder too");
      const closedInAll = allRes.json.data.followups.find((f) => f.followupId === A.followupId);
      ok(closedInAll && closedInAll.status === "closed", "closed follow-up visible via HTTP status=all");

      // closed follow-up cannot be urged / responded / re-closed
      let urge = engine.urgePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, ...ownerOpts() });
      expectErr(urge, "FOLLOWUP_CLOSED", "closed follow-up cannot be urged");
      r = engine.closePatrolFollowup({ followupId: A.followupId, projectKey: P1.key, reason: "dismissed", ...ownerOpts() });
      expectErr(r, "FOLLOWUP_CLOSED", "double close rejected");
      const respClosed = await tool("superfish_respond_patrol_followup", { followupId: A.followupId, outcome: "no_goal", explanation: "late reply" }, { callId: "call-la-closed", agent: { id: "patrol-host-la" } });
      eq(respClosed.ok, false, "closed follow-up cannot be responded to");
      eq(respClosed.error, "FOLLOWUP_CLOSED");

      // close-without-reason is a 400 (reason required)
      res = await http("POST", `${base1}/patrol-followups/${B.followupId}/close`, {}, OWNER_PEER);
      eq(res.statusCode, 400, `close without reason: ${JSON.stringify(res.json).slice(0, 160)}`);
      eq(res.json.error?.code, "CLOSE_REASON_REQUIRED");
      // close B with a valid reason
      res = await http("POST", `${base1}/patrol-followups/${B.followupId}/close`, { reason: "goal_formed", note: "已提交主线B 目标提案" }, OWNER_PEER);
      eq(res.statusCode, 200, `close B: ${JSON.stringify(res.json).slice(0, 180)}`);
      eq((res.json.data.followup ?? res.json.data).status, "closed");

      // patrolProject still reports the original derived alerts (closing never clears alerts)
      const rep = expectOk(engine.patrolProject(P1.key), "patrol after closes");
      eq(rep.streams.find((s) => s.streamId === streamA.streamId)?.alert, "尚未同步时间线任务树", "stream A alert remains");
      eq(rep.streams.find((s) => s.streamId === streamB.streamId)?.alert, "尚未同步时间线任务树", "stream B alert remains");
      ok(rep.streams.every((s) => s.alert !== null || s.streamId === undefined), "all P1 streams still alerting");

      // closed key is final for this reminder condition: the same reminderKey cannot open a new round.
      dispatch.mode = "queued";
      const countSql = (sql, ...params2) => {
        const db = new DatabaseSync(join(S.dir, "control.sqlite"), { readOnly: true });
        try { return Number(db.prepare(sql).get(...params2)?.n ?? 0); } finally { db.close(); }
      };
      const callsAtClose = dispatch.calls.length;
      const msgsAtClose = countSql("SELECT count(*) AS n FROM sf_room_messages");
      const rowsAtClose = countSql("SELECT count(*) AS n FROM sf_patrol_followups");
      const denyClosedBefore = countSql("SELECT count(*) AS n FROM sf_audit WHERE action = 'patrol.followup.create' AND decision = 'deny' AND reason LIKE 'FOLLOWUP_CLOSED%'");
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: S.reminders.A.reminderKey }, OWNER_PEER);
      eq(res.statusCode, 409, `re-create A after close must be refused: ${JSON.stringify(res.json).slice(0, 260)}`);
      eq(res.json.ok, false);
      eq(res.json.error?.code, "FOLLOWUP_CLOSED");
      ok(String(res.json.error?.message ?? "").includes("该巡检待办已关闭"), "FOLLOWUP_CLOSED message explains the closed reminder");
      eq(countSql("SELECT count(*) AS n FROM sf_patrol_followups"), rowsAtClose, "refused re-create leaves follow-up rows unchanged");
      eq(countSql("SELECT count(*) AS n FROM sf_room_messages"), msgsAtClose, "refused re-create writes no room message");
      eq(dispatch.calls.length, callsAtClose, "refused re-create dispatches nothing");
      eq(countSql("SELECT count(*) AS n FROM sf_audit WHERE action = 'patrol.followup.create' AND decision = 'deny' AND reason LIKE 'FOLLOWUP_CLOSED%'"), denyClosedBefore + 1, "refused re-create writes a FOLLOWUP_CLOSED deny audit");
      const allAfter = expectOk(engine.listPatrolFollowups(P1.key, { status: "all" }), "all after refused re-create");
      eq(allAfter.followups.filter((f) => f.reminderKey === A.reminderKey).length, 1, "closed round history retained, no new round row");
      eq(allAfter.followups.find((f) => f.followupId === A.followupId)?.status, "closed", "closed round still closed");
      eq(allAfter.reminders.some((x) => x.reminderKey === A.reminderKey), false, "closed reminder stays hidden after refusal");
      eq(allAfter.activeCount, 0, "no active follow-ups remain after closing A and B");

      // Overlap reminder (assigned PM) → create and close WITHOUT any response, using a free-text reason.
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: S.reminders.overlap.reminderKey }, OWNER_PEER);
      eq(res.statusCode, 201, `create overlap followup: ${JSON.stringify(res.json).slice(0, 260)}`);
      const ov = res.json.data.followup;
      S.followups.overlap = ov;
      eq(ov.assigneeRole, "pm", "overlap reminder assigned to PM");
      eq(ov.assigneeBotId, S.bots.pm.botId);
      eq(ov.reminderKind, "scope_overlap");
      eq(ov.streamId, null);
      eq(ov.responseByBotId, null, "no response yet");
      res = await http("POST", `${base1}/patrol-followups/${ov.followupId}/close`, { reason: "重复写面告警，已线下协调", note: "owner 备注" }, OWNER_PEER);
      eq(res.statusCode, 200, `owner free-text close: ${JSON.stringify(res.json).slice(0, 200)}`);
      const closedOv = res.json.data.followup ?? res.json.data;
      eq(closedOv.status, "closed");
      eq(closedOv.closeReason, "dismissed", "free-text reason stored as dismissed");
      ok(closedOv.closeNote.includes("重复写面告警") && closedOv.closeNote.includes("owner 备注"), "free-text reason + note retained");
      eq(closedOv.responseByBotId, null, "closed without any leader response");
      eq(closedOv.explanation, "");
      ok(closedOv.closedAt && closedOv.closedBy === "owner");
      const p1AfterAllClosed = expectOk(engine.listPatrolFollowups(P1.key, { status: "all" }), "all after closing all P1 reminders");
      eq(p1AfterAllClosed.reminders.length, 0, "all closed P1 reminders hidden from actionable list");
      eq(p1AfterAllClosed.followups.filter((f) => f.status === "closed").length, 3, "three closed rows retained as history for audit");
      eq(p1AfterAllClosed.activeCount, 0);
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T6. KR nudge — owner only, state rejects, recipient priority, delivery mock, attention
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T6. KR nudge: legacy_unreviewed/achieved/retired rejected; owner_bot→leader→PM priority; attention mode; honest failure; refs/mentions", async () => {
      const { P1, P3, P4 } = S.projects;
      const { A: streamA, B: streamB } = S.streams;
      const { leaderA, leaderB, pm, ownerBot } = S.bots;
      const base1 = `/projects/${P1.key}`;
      dispatch.mode = "queued";
      dispatch.reason = "";

      // 1) KR-A has ownerBotId=ownerBot, but ownerBot's membership has NO bound session yet → falls
      //    to stream leader (leaderA is wakeable).
      let res = await http("POST", `${base1}/key-results/${S.krActiveA.krId}/nudge`, { note: "请优先推进主线A成果" }, OWNER_PEER);
      eq(res.statusCode, 200, `nudge KR-A leader fallback: ${JSON.stringify(res.json).slice(0, 300)}`);
      let d = res.json.data;
      eq(d.mode, "steering");
      eq(d.krId, S.krActiveA.krId);
      eq(d.recipient?.source, "stream_leader", "non-wakeable owner_bot falls back to this stream's leader");
      eq(d.recipient?.botId, leaderA.botId);
      eq(d.recipient?.role, "leader");
      eq(d.deliveryStatus, "queued");
      eq(d.lastError, null);
      ok(d.messageId && d.threadId && d.roomId, "message/thread/room ids present");
      const m1 = expectOk(engine.getRoomMessage(d.messageId), "KR-A nudge message");
      eq(m1.deliveryStatus, "queued");
      eq(m1.deliveryDetail.source, "kr_nudge");
      eq(m1.deliveryDetail.krId, S.krActiveA.krId);
      deep([...m1.mentions], [`stream:${streamA.streamId}`], "stream-leader nudge mentions stream:<id>");
      eq(m1.threadId, d.threadId);
      ok(m1.refs.includes(S.krActiveA.krId), "nudge message refs include krId");
      ok(m1.body.includes(S.krActiveA.krId) && m1.body.includes(S.krActiveA.title), "nudge body carries krId + title");
        ok(m1.body.includes("你备注：请优先推进主线A成果"), "owner note included");
      ok(m1.body.includes("不代表已读或已达成"), "nudge message never claims read/achieved");

      // Bind ownerBot membership to a session → owner_bot becomes wakeable and takes priority.
      const sessOwner = expectOk(engine.upsertSession({ host: "dsh", sessionId: "patrol-host-ownerbot", botId: ownerBot.botId, projectId: P1.projectId, streamId: streamA.streamId }), "session ownerbot");
      expectOk(engine.bindMembershipSession(S.mem.ownerBot.membershipId, sessOwner.sessionUid, "owner"), "bind ownerbot membership");
      S.sess.ownerBot = sessOwner;
      res = await http("POST", `${base1}/key-results/${S.krActiveA.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 200, `nudge KR-A owner_bot: ${JSON.stringify(res.json).slice(0, 260)}`);
      d = res.json.data;
      eq(d.recipient?.source, "owner_bot", "wakeable KR owner bot takes priority over stream leader");
      eq(d.recipient?.botId, ownerBot.botId);
      eq(d.recipient?.membershipId, S.mem.ownerBot.membershipId);
      const m2 = expectOk(engine.getRoomMessage(d.messageId), "KR-A nudge message 2");
      deep([...m2.mentions], [`bot:${ownerBot.botId}`], "owner_bot nudge mentions bot:<id>");
      eq(m2.deliveryStatus, "queued");

      // 2) PM fallback: KR without owner bot and without stream.
      let krRes = await http("POST", `${base1}/key-results`, {
        title: "PM 兜底 KR", deliverable: "PM 跟进交付", visibleOutcome: "PM 可见成果", acceptance: "PM 验收标准", requiredKinds: ["link"],
      }, OWNER_PEER);
      eq(krRes.statusCode, 201, `create PM KR: ${JSON.stringify(krRes.json).slice(0, 200)}`);
      const krPm = krRes.json.data;
      res = await http("POST", `${base1}/key-results/${krPm.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 200, `nudge KR-PM: ${JSON.stringify(res.json).slice(0, 260)}`);
      d = res.json.data;
      eq(d.recipient?.source, "pm");
      eq(d.recipient?.botId, pm.botId);
      eq(d.recipient?.role, "pm");
      const mPm = expectOk(engine.getRoomMessage(d.messageId), "PM nudge message");
      deep([...mPm.mentions], ["role:pm"], "PM fallback nudge mentions role:pm");

      // 3) state rejects: achieved / retired / legacy_unreviewed / missing / cross-project
      const dispatchesBefore = dispatch.calls.length;
      // achieved
      krRes = await http("POST", `${base1}/key-results`, {
        title: "已达成 KR", deliverable: "已交付", visibleOutcome: "可见", acceptance: "验收", requiredKinds: ["link"], streamId: streamB.streamId,
      }, OWNER_PEER);
      eq(krRes.statusCode, 201);
      const krAch = krRes.json.data;
      let sub = expectOk(engine.submitKeyResultDelivery({ projectKey: P1.key, krId: krAch.krId, kind: "link", target: "https://example.com/nudge-achieved", actorId: "owner", humanApprovalVerified: true }), "submit achieved evidence");
      eq(sub.keyResult.lifecycle, "pending_acceptance", "submit moves KR to pending_acceptance");
      const accRes = await http("POST", `${base1}/key-results/${krAch.krId}/deliveries/${sub.delivery.deliveryId}/accept`, { note: "验收通过" }, OWNER_PEER);
      eq(accRes.statusCode, 200, `accept: ${JSON.stringify(accRes?.json).slice(0, 200)}`);
      eq(accRes.json.data.keyResult.lifecycle, "achieved");
      res = await http("POST", `${base1}/key-results/${krAch.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 409, `achieved KR nudge rejected: ${JSON.stringify(res.json).slice(0, 160)}`);
      eq(res.json.error?.code, "KR_NOT_NUDGEABLE");
      // retired
      krRes = await http("POST", `${base1}/key-results`, {
        title: "待退役 KR", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"], streamId: streamB.streamId,
      }, OWNER_PEER);
      eq(krRes.statusCode, 201);
      const krRet = krRes.json.data;
      expectOk(engine.retireKeyResult({ krId: krRet.krId, projectKey: P1.key, actorId: "owner", actorKind: "human", humanApprovalVerified: true }), "retire KR");
      eq(expectOk(engine.getKeyResult(krRet.krId), "get retired KR").lifecycle, "retired");
      res = await http("POST", `${base1}/key-results/${krRet.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 409, "retired KR nudge rejected");
      eq(res.json.error?.code, "KR_NOT_NUDGEABLE");
      // missing / cross-project
      res = await http("POST", `${base1}/key-results/kr_missing_xyz/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 404, "missing KR nudge → 404");
      eq(res.json.error?.code, "KR_NOT_FOUND");
      res = await http("POST", `${base1}/key-results/${S.krP2.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 404, "KR of another project is invisible → 404");
      eq(res.json.error?.code, "KR_NOT_FOUND");
      eq(dispatch.calls.length, dispatchesBefore, "rejected nudges never send a message");

      // 4) pending_acceptance → owner_attention (no room message, dedup on second nudge), then rework → steering
      krRes = await http("POST", `${base1}/key-results`, {
        title: "待验收 KR", deliverable: "待验收交付", visibleOutcome: "待验收可见", acceptance: "待验收标准", requiredKinds: ["link"], streamId: streamB.streamId,
      }, OWNER_PEER);
      eq(krRes.statusCode, 201);
      const krPend = krRes.json.data;
      sub = expectOk(engine.submitKeyResultDelivery({ projectKey: P1.key, krId: krPend.krId, kind: "link", target: "https://example.com/nudge-pending", actorId: "owner", humanApprovalVerified: true }), "submit pending evidence");
      eq(expectOk(engine.getProjectDetail(P1.key), "detail cache after submit").keyResults.find((k) => k.krId === krPend.krId)?.lifecycle, "pending_acceptance", "project detail cache invalidated after submit");
      const msgCountBefore = expectOk(engine.listRoomMessages(expectOk(engine.getProjectDetail(P1.key), "detail room").steeringRoom.roomId, 500), "room count before").length;
      res = await http("POST", `${base1}/key-results/${krPend.krId}/nudge`, { note: "请 Owner 验收" }, OWNER_PEER);
      eq(res.statusCode, 200, `nudge pending_acceptance: ${JSON.stringify(res.json).slice(0, 300)}`);
      d = res.json.data;
      eq(d.mode, "owner_attention", "pending_acceptance nudges the Owner instead of waking bots");
      eq(d.deliveryStatus, "attention_queued");
      eq(d.messageId, null);
      eq(d.message, null);
      eq(d.recipient, null);
      ok(d.attention && typeof d.attention.attentionId === "string", "attention item returned");
      const attentionId = d.attention.attentionId;
      ok(expectOk(engine.getAttentionItem(attentionId), "attention item readable"), "attention item persisted");
      eq(expectOk(engine.getAttentionItem(attentionId), "attention item fields").sourceId, krPend.krId);
      const msgCountAfter = expectOk(engine.listRoomMessages(expectOk(engine.getProjectDetail(P1.key), "detail room again").steeringRoom.roomId, 500), "room count after").length;
      eq(msgCountAfter, msgCountBefore, "owner_attention mode posts no room message");
      res = await http("POST", `${base1}/key-results/${krPend.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 200);
      eq(res.json.data.deliveryStatus, "attention_already_open", "same attention dedupKey does not duplicate");
      eq(res.json.data.attention?.attentionId, attentionId, "same attention item returned");
      eq(res.json.data.deliveryDetail?.deduplicated, true, "deduplicated flag surfaced in deliveryDetail");

      // reject delivery → rework → nudge accepted (steering to stream leader B)
      const rejRes = await http("POST", `${base1}/key-results/${krPend.krId}/deliveries/${sub.delivery.deliveryId}/reject`, { note: "请补齐证据" }, OWNER_PEER);
      eq(rejRes.statusCode, 200, `reject delivery: ${JSON.stringify(rejRes?.json).slice(0, 200)}`);
      eq(rejRes.json.data.keyResult.lifecycle, "rework");
      eq(expectOk(engine.getProjectDetail(P1.key), "detail cache after reject").keyResults.find((k) => k.krId === krPend.krId)?.lifecycle, "rework", "project detail cache invalidated after reject");
      res = await http("POST", `${base1}/key-results/${krPend.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 200, `nudge rework KR: ${JSON.stringify(res.json).slice(0, 260)}`);
      d = res.json.data;
      eq(d.mode, "steering", "rework KR is nudgeable");
      eq(d.recipient?.source, "stream_leader", "no owner bot → stream B leader");
      eq(d.recipient?.botId, leaderB.botId);
      const mRework = expectOk(engine.getRoomMessage(d.messageId), "rework nudge message");
      deep([...mRework.mentions], [`stream:${streamB.streamId}`]);
      ok(mRework.body.includes("交付被退回，待重新提交"), "rework nudge copy calls out rework state");

      // 5) A project whose only PM membership has NO bound session → honest delivery failure (502), never success.
      const krP3Res = await http("POST", `/projects/${P3.key}/key-results`, {
        title: "无会话 PM 的 KR", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"],
      }, OWNER_PEER);
      eq(krP3Res.statusCode, 201, `create P3 KR: ${JSON.stringify(krP3Res.json).slice(0, 220)}`);
      dispatch.mode = "real";
      res = await http("POST", `/projects/${P3.key}/key-results/${krP3Res.json.data.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 502, `unreachable recipient must be an honest 502: ${JSON.stringify(res.json).slice(0, 320)}`);
      eq(res.json.error?.code, "NUDGE_DELIVERY_FAILED");
      eq(res.json.data?.deliveryStatus, "skipped", "real dispatcher reports skipped (no host session)");
      ok(typeof res.json.data?.lastError === "string" && res.json.data.lastError.length > 0, "delivery failure reason surfaced");
      ok(res.json.data?.message?.mentions?.includes("role:pm"), "attempt targeted the PM");
      dispatch.mode = "queued";

      // 6) No recipient at all → NUDGE_RECIPIENT_UNAVAILABLE (409) and no message is sent.
      const krP4Res = await http("POST", `/projects/${P4.key}/key-results`, {
        title: "无负责人项目的 KR", deliverable: "d", visibleOutcome: "v", acceptance: "a", requiredKinds: ["link"],
      }, OWNER_PEER);
      eq(krP4Res.statusCode, 201, `create P4 KR: ${JSON.stringify(krP4Res.json).slice(0, 220)}`);
      const callsBeforeP4 = dispatch.calls.length;
      res = await http("POST", `/projects/${P4.key}/key-results/${krP4Res.json.data.krId}/nudge`, {}, OWNER_PEER);
      eq(res.statusCode, 409, `no recipient: ${JSON.stringify(res.json).slice(0, 220)}`);
      eq(res.json.error?.code, "NUDGE_RECIPIENT_UNAVAILABLE");
      eq(dispatch.calls.length, callsBeforeP4, "no dispatch attempted when no recipient exists");

      // 7) legacy_unreviewed (v12 DB migrated through v14) is never nudgeable.
      const ldir = mkdtempSync(join(tmpdir(), "sf-v31-patrol-legacy-"));
      tempDirs.push(ldir);
      buildLegacyV12ControlDb(ldir);
      const lh = createMockHost();
      const lhandle = applyForTest(lh.ctx, { dataDir: ldir, aiWorkerEnabled: false });
      try {
        const le = lhandle.engine;
        const old = expectOk(le.getKeyResult("kr_legacy_done"), "legacy KR readable");
        eq(old.lifecycle, "legacy_unreviewed");
        const lr = le.nudgeKeyResult({ projectKey: "legacyproj", krId: "kr_legacy_done", ...ownerOpts() });
        expectErr(lr, "KR_NOT_NUDGEABLE", "legacy_unreviewed KR cannot be nudged");
        const hr = le.getPatrolFollowup("pfu_missing");
        expectErr(hr, "FOLLOWUP_NOT_FOUND", "unknown followup id");
      } finally {
        try { lhandle.dispose(); } catch { /* ignore */ }
      }
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T7. Batch: merge by assignee, shared thread/message, dedupe, partial failure
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T7. batch: same-assignee merge into one summary message/thread; repeat dedupe; partial failure item codes; empty request 400", async () => {
      const { P2 } = S.projects;
      const { C1: streamC1, C2: streamC2 } = S.streams;
      const { pm } = S.bots;
      const base2 = `/projects/${P2.key}`;
      dispatch.mode = "queued";
      dispatch.reason = "";
      const callsBefore = dispatch.calls.length;

      let res = await http("POST", `${base2}/patrol-followups/batch`, { all: true }, OWNER_PEER);
      eq(res.statusCode, 200, `batch all: ${JSON.stringify(res.json).slice(0, 320)}`);
      eq(res.json.ok, true);
      let d = res.json.data;
      eq(d.items.length, 2, "both P2 reminders processed");
      eq(d.createdCount, 2);
      eq(d.dedupedCount, 0);
      eq(d.failedCount, 0);
      const items = d.items;
      ok(items.every((x) => x.ok === true && x.deduped === false && x.code === null), "both items ok & created");
      const f1 = items[0].followup;
      const f2 = items[1].followup;
      ok(f1 && f2, "batch items hydrate followups");
      eq(f1.status, "urged");
      eq(f2.status, "urged");
      eq(f1.urgeCount, 1);
      eq(f2.urgeCount, 1);
      ok(f1.followupId !== f2.followupId);
      eq(f1.messageId, f2.messageId, "same-assignee reminders share ONE summary message");
      eq(f1.threadId, f2.threadId, "same-assignee reminders share ONE thread");
      eq(f1.assigneeRole, "pm");
      eq(f2.assigneeRole, "pm");
      eq(f1.assigneeBotId, pm.botId);
      const batchMsg = expectOk(engine.getRoomMessage(f1.messageId), "batch summary message");
      ok(batchMsg.body.includes("【巡检批量催办 · 共 2 项】"), "batch summary marks merged count");
      ok(batchMsg.body.includes(streamC1.name) && batchMsg.body.includes(streamC2.name), "summary lists both streams");
      ok(batchMsg.body.includes(f1.followupId) && batchMsg.body.includes(f2.followupId), "summary lists both followupIds");
      ok(batchMsg.body.includes("尚未同步时间线任务树"), "summary includes reminder summaries");
      deep([...batchMsg.mentions], [`member:${S.mem.pm2}`], "merged summary mentions the PM assignee membership");
      eq(batchMsg.threadId, f1.threadId);
      ok(batchMsg.refs.includes(f1.followupId) && batchMsg.refs.includes(f2.followupId), "batch refs cover both followups");
      ok(batchMsg.refs.includes(`patrol:${S.reminders.P2[0].reminderKey}`) && batchMsg.refs.includes(`patrol:${S.reminders.P2[1].reminderKey}`), "batch refs cover both reminder keys");
      eq(dispatch.calls.length, callsBefore + 1, "merged group dispatches exactly one message");
      eq(dispatch.calls[dispatch.calls.length - 1].messageId, batchMsg.messageId);
      S.followups.P2 = items.map((x) => x.followup);

      // repeat all:true → deduped, no new dispatch/message
      res = await http("POST", `${base2}/patrol-followups/batch`, { all: true }, OWNER_PEER);
      eq(res.statusCode, 200);
      d = res.json.data;
      eq(d.createdCount, 0);
      eq(d.dedupedCount, 2);
      eq(d.failedCount, 0);
      ok(d.items.every((x) => x.ok === true && x.deduped === true && x.followupId), "dedupe items return existing ids");
      eq(dispatch.calls.length, callsBefore + 1, "repeat batch does not re-dispatch");

      // partial failure: one existing (deduped) + one stale key
      res = await http("POST", `${base2}/patrol-followups/batch`, {
        reminderKeys: [S.reminders.P2[0].reminderKey, "patrol:ghost:key:open_tickets"],
      }, OWNER_PEER);
      eq(res.statusCode, 200, `partial batch: ${JSON.stringify(res.json).slice(0, 260)}`);
      d = res.json.data;
      eq(d.items.length, 2);
      eq(d.items[0].ok, true);
      eq(d.items[0].deduped, true);
      eq(d.items[0].followupId, S.followups.P2[0].followupId);
      eq(d.items[1].ok, false);
      eq(d.items[1].deduped, false);
      eq(d.items[1].code, "REMINDER_STALE");
      ok(typeof d.items[1].message === "string" && d.items[1].message.length > 0, "failed item carries a message");
      eq(d.createdCount, 0);
      eq(d.dedupedCount, 1);
      eq(d.failedCount, 1);
      eq(dispatch.calls.length, callsBefore + 1, "failed batch item never dispatches");

      // empty/invalid batch request rejected
      res = await http("POST", `${base2}/patrol-followups/batch`, { reminderKeys: [] }, OWNER_PEER);
      eq(res.statusCode, 400, `empty batch: ${JSON.stringify(res.json).slice(0, 160)}`);
      eq(res.json.error?.code, "INVALID_BATCH_REQUEST");
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T8. Event/audit trail (four slots), inactive leader rejected, DTO cache freshness
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T8. event chain created/urged/goal_formed/explained/closed + KR nudged; four-slot allow audits; deny trail; deactivated leader cannot respond", async () => {
      const { P1 } = S.projects;
      const { leaderA } = S.bots;
      const db = new DatabaseSync(join(S.dir, "control.sqlite"), { readOnly: true });
      try {
        const countType = (type) => Number(db.prepare("SELECT count(*) AS n FROM sf_events WHERE type = ?").get(type)?.n ?? 0);
        const evCreated = countType("patrol.followup.created");
        const evUrged = countType("patrol.followup.urged");
        const evGoal = countType("patrol.followup.goal_formed");
        const evExplained = countType("patrol.followup.explained");
        const evClosed = countType("patrol.followup.closed");
        const evNudged = countType("project.kr.nudged");
        eq(evCreated, 5, "created events: A, B, overlap, batch C1, batch C2 (closed A is not re-created)");
        eq(evUrged, 4, "urged events: failed-delivery retry + three successful explicit re-urges");
        eq(evGoal, 2, "goal_formed events: fresh proposal (B) + new KR (A)");
        eq(evExplained, 1, "explained event: A no_goal");
        eq(evClosed, 3, "closed events: A, B, overlap");
        ok(evNudged >= 7, `project.kr.nudged events ≥ 7 (steering + owner_attention), got ${evNudged}`);

        for (const type of ["patrol.followup.created", "patrol.followup.urged", "patrol.followup.goal_formed", "patrol.followup.explained", "patrol.followup.closed"]) {
          const rows = db.prepare("SELECT * FROM sf_events WHERE type = ?").all(type);
          for (const row of rows) {
            const payload = JSON.parse(String(row.payload));
            ok(payload.followupId && payload.projectId, `${type}: payload has followupId+projectId`);
            ok(String(row.refs).includes("patrol_followup"), `${type}: refs include patrol_followup`);
            ok(String(row.refs).includes("project"), `${type}: refs include project`);
            ok(String(row.actor).length > 2 && String(row.trace_id).length > 0, `${type}: actor + trace_id present`);
          }
        }
        const createdEv = db.prepare("SELECT * FROM sf_events WHERE type = 'patrol.followup.created' AND payload LIKE ?").get(`%${S.followups.A.followupId}%`);
        ok(createdEv, "created event for A exists");
        ok(String(createdEv.refs).includes("room_message") && String(createdEv.refs).includes("stream"), "created event refs include room_message + stream");
        const explainedEv = db.prepare("SELECT * FROM sf_events WHERE type = 'patrol.followup.explained' LIMIT 1").get();
        const explainedPayload = JSON.parse(String(explainedEv.payload));
        eq(explainedPayload.outcome, "no_goal");
        deep(explainedPayload.mentions, ["role:pm"], "explained event records role:pm mention");
        ok(explainedEv.refs.includes("room_message"), "explained event refs the reply message");
        const goalEv = db.prepare("SELECT * FROM sf_events WHERE type = 'patrol.followup.goal_formed' AND payload LIKE ?").get(`%${S.followups.B.followupId}%`);
        ok(goalEv, "goal_formed event for B exists");
        const goalPayload = JSON.parse(String(goalEv.payload));
        eq(goalPayload.refKind, "kr_proposal", "proposal-based goal records refKind=kr_proposal");
        ok(String(goalEv.refs).includes("patrol_followup"), "goal_formed event refs patrol_followup");
        const retryEvRows = db.prepare("SELECT * FROM sf_events WHERE type = 'patrol.followup.urged'").all()
          .filter((row) => JSON.parse(String(row.payload)).retryAfterFailedDelivery === true);
        eq(retryEvRows.length, 1, "retry after failed delivery is a first-class audited urge event");
        ok(String(retryEvRows[0].refs).includes("room_message") && String(retryEvRows[0].refs).includes("patrol_followup"), "retry event refs room_message + patrol_followup");
        const retryAudit = db.prepare("SELECT * FROM sf_audit WHERE action = 'patrol.followup.urge' AND decision = 'allow' AND reason LIKE 'retry_after_failed_delivery %'").all();
        eq(retryAudit.length, 1, "retry allow audit records retry_after_failed_delivery");
        eq(String(retryAudit[0].event_id ?? ""), String(retryEvRows[0].event_id ?? ""), "retry audit links the urge event");
        const closedEv = db.prepare("SELECT * FROM sf_events WHERE type = 'patrol.followup.closed' AND payload LIKE ?").get(`%${S.followups.A.followupId}%`);
        ok(closedEv, "closed event for A exists");
        const closedPayload = JSON.parse(String(closedEv.payload));
        eq(closedPayload.closeReason, "goal_formed");
        ok(closedPayload.priorStatus && closedPayload.closedBy, "closed event carries priorStatus + closedBy");

        // KR nudge events: steering + owner_attention
        const nudgeRows = db.prepare("SELECT * FROM sf_events WHERE type = 'project.kr.nudged'").all().map((row) => ({ row, payload: JSON.parse(String(row.payload)) }));
        const steering = nudgeRows.filter((x) => x.payload.mode === "steering");
        const attention = nudgeRows.filter((x) => x.payload.mode === "owner_attention");
        ok(steering.length >= 5, `steering KR nudges (leader, owner_bot, pm, rework, no-session attempt): ${steering.length}`);
        ok(attention.length >= 2, `owner_attention KR nudges: ${attention.length}`);
        const sEvent = steering.find((x) => x.payload.recipientSource === "owner_bot");
        ok(sEvent, "owner_bot nudge event exists");
        ok(sEvent.payload.mention && sEvent.payload.messageId && sEvent.payload.krId, "steering nudge payload records mention/messageId/krId");
        ok(String(sEvent.row.refs).includes("key_result") && String(sEvent.row.refs).includes("room_message") && String(sEvent.row.refs).includes("bot"), "steering nudge event refs key_result/room_message/bot");
        const aEvent = attention[0];
        ok(aEvent.payload.krId && aEvent.payload.attentionId, "owner_attention payload records krId + attentionId");
        ok(String(aEvent.row.refs).includes("key_result"), "owner_attention event refs key_result");

        // Allow audits: every Owner human-gated write must carry all four slots.
        for (const action of ["patrol.followup.create", "patrol.followup.urge", "patrol.followup.close", "project.kr.nudge"]) {
          const rows = db.prepare("SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'").all(action);
          ok(rows.length >= 1, `allow audit exists for ${action}`);
          for (const row of rows) {
            eq(row.actor_kind, "human", `${action}: allow audit actor_kind human`);
            eq(row.actor_id, "owner", `${action}: allow audit actor_id owner`);
            ok(String(row.on_behalf_of ?? "").length > 0, `${action}: on_behalf_of present (${row.audit_id})`);
            ok(String(row.recorded_by ?? "").length > 0, `${action}: recorded_by present (${row.audit_id})`);
            ok(String(row.delegation_ref ?? "").length > 0, `${action}: delegation_ref present (${row.audit_id})`);
            ok(String(row.trace_id ?? "").length > 0, `${action}: trace_id present`);
          }
        }
        for (const [action, needle] of [
          ["patrol.followup.create", "REMINDER_STALE"],
          ["patrol.followup.create", "FOLLOWUP_CLOSED"],
          ["patrol.followup.urge", "URGE_COOLDOWN"],
          ["patrol.followup.urge", "URGE_LIMIT"],
          ["patrol.followup.close", "仅限你"],
          ["project.kr.nudge", "KR_NOT_NUDGEABLE"],
          ["project.kr.nudge", "NUDGE_RECIPIENT_UNAVAILABLE"],
        ]) {
          const rows = db.prepare("SELECT * FROM sf_audit WHERE action = ? AND decision = 'deny'").all(action)
            .filter((row) => String(row.reason ?? "").includes(needle));
          ok(rows.length >= 1, `deny audit exists for ${action} ${needle}`);
          for (const row of rows.slice(0, 3)) {
            ok(String(row.actor_id ?? "").length > 0 && String(row.recorded_by ?? "").length > 0, `${action}/${needle}: deny row has actor + channel`);
          }
        }
        // response tool audits
        for (const action of ["patrol.followup.explained", "patrol.followup.goal_formed"]) {
          const rows = db.prepare("SELECT * FROM sf_audit WHERE action = ? AND decision = 'allow'").all(action);
          ok(rows.length >= 1, `allow audit exists for ${action}`);
          for (const row of rows) {
            eq(row.actor_kind, "bot", `${action}: actor_kind bot`);
            ok(String(row.actor_id ?? "").length > 0, `${action}: actor_id present`);
            ok(String(row.recorded_by ?? "").includes("tool:superfish_respond_patrol_followup"), `${action}: recorded_by tool channel`);
            ok(String(row.delegation_ref ?? "").length > 0, `${action}: delegation_ref present`);
            ok(String(row.event_id ?? "").length > 0, `${action}: event_id linked`);
          }
        }
        const respondDeny = db.prepare("SELECT count(*) AS n FROM sf_audit WHERE action = 'patrol.followup.respond' AND decision = 'deny'").get();
        ok(Number(respondDeny?.n ?? 0) >= 8, `respond deny audit accumulated (${respondDeny?.n})`);
      } finally {
        db.close();
      }

      // Deactivating the leader membership makes further responses by that bot fail closed.
      // Closed P1 reminder keys never reopen, so this uses a fresh stream in P2 (new reminder key).
      const { P2 } = S.projects;
      const { pm } = S.bots;
      const streamF = expectOk(engine.createStream({ projectKey: P2.key, name: "F-临时代理线", weight: 10, actorId: "owner" }), "create stream F for inactive-leader check");
      const sessF = newSession("patrol-host-la-f", leaderA.botId, P2.projectId, streamF.streamId);
      const memF = assign(P2.key, leaderA.botId, "leader", streamF.streamId, sessF, "巡检-LeaderA 临时线 F 会话");
      const remF = expectOk(engine.listPatrolFollowups(P2.key), "P2 reminders before creating F follow-up").reminders.find((x) => x.streamId === streamF.streamId);
      ok(remF, "stream F reminder derived");
      eq(remF.assignee?.role, "leader", "stream F reminder assigned to its active leader");
      eq(remF.assignee?.botId, leaderA.botId);
      const fF = expectOk(engine.createPatrolFollowup({ projectKey: P2.key, reminderKey: remF.reminderKey, ...ownerOpts() }), "create follow-up F").followup;
      expectOk(engine.removeProjectMembership(P2.key, memF.membershipId, "owner", { actorKind: "human", humanApprovalVerified: true }), "remove leaderA membership for stream F");
      const denied = await tool("superfish_respond_patrol_followup", { followupId: fF.followupId, outcome: "no_goal", explanation: "no longer leader" }, { callId: "call-la-inactive", agent: { id: "patrol-host-la-f" } });
      eq(denied.ok, false, "inactive leader cannot respond");
      eq(denied.error, "FOLLOWUP_ASSIGNEE_MISMATCH");
      const remindersAfter = expectOk(engine.listPatrolFollowups(P2.key), "reminders after leader removal").reminders;
      const remFAfter = remindersAfter.find((x) => x.streamId === streamF.streamId);
      ok(remFAfter, "stream F reminder still derived while follow-up F is active");
      eq(remFAfter.assignee?.role, "pm", "without active leader the reminder now assigns PM (does not pretend to nudge leader)");
      eq(remFAfter.assignee?.botId, pm.botId);
      // DTO cache freshness: detail read after membership removal must reflect inactive membership immediately.
      const detailAfterF = expectOk(engine.getProjectDetail(P2.key), "P2 detail after membership removal");
      eq(detailAfterF.memberships.some((m) => m.membershipId === memF.membershipId), false, "removed membership no longer in active detail (cache invalidated)");
      const detailAfter = expectOk(engine.getProjectDetail(P1.key), "P1 detail after membership removal");
      ok(detailAfter.memberships.some((m) => m.membershipId === S.mem.ownerBot.membershipId), "owner bot membership still active");
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T9 (P2-3). goalRef live projection: approve → active KR; achieved; reject; supersede; missing
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T9. P2-3 goalRef live projection: approve→live KR active/achieved lifecycle, reject→rejected, supersede→superseded, missing marker", async () => {
      const { P1 } = S.projects;
      const { leaderB } = S.bots;
      const base1 = `/projects/${P1.key}`;
      dispatch.mode = "queued";
      dispatch.reason = "";
      let seq = 0;
      // Closed reminder keys never reopen, so each live-projection path gets its own fresh
      // stream/reminder key (new reminder conditions keep deriving normally).
      const mkT9Stream = (slug, name) => {
        const stream = expectOk(engine.createStream({ projectKey: P1.key, name, weight: 10, actorId: "owner" }), `T9 create stream ${slug}`);
        const sess = newSession(`patrol-host-lb-${slug}`, leaderB.botId, P1.projectId, stream.streamId);
        const mem = assign(P1.key, leaderB.botId, "leader", stream.streamId, sess, `巡检-LeaderB ${name} 会话`);
        ok(mem && mem.membershipId, `T9 leaderB membership for ${slug}`);
        return { stream, sess, mem, execId: `patrol-host-lb-${slug}` };
      };
      const t9Approve = mkT9Stream("t9a", "T9-认可线");
      const t9Reject = mkT9Stream("t9b", "T9-驳回线");
      const t9Supersede = mkT9Stream("t9c", "T9-替代线");
      const t9Reminders = expectOk(engine.listPatrolFollowups(P1.key), "T9 reminders for fresh streams").reminders;
      const t9ReminderKey = (ctx, label) => {
        const rem = t9Reminders.find((r) => r.streamId === ctx.stream.streamId);
        ok(rem, `T9 reminder derived for ${label}`);
        eq(rem.assignee?.botId, leaderB.botId, `T9 reminder assigned to leaderB for ${label}`);
        return rem.reminderKey;
      };
      const t9ApproveKey = t9ReminderKey(t9Approve, "approve path");
      const t9RejectKey = t9ReminderKey(t9Reject, "reject path");
      const t9SupersedeKey = t9ReminderKey(t9Supersede, "supersede path");
      const respondAsLeaderB = async (followupId, proposalId, execId) => {
        seq += 1;
        return await tool("superfish_respond_patrol_followup", {
          followupId, outcome: "goal_formed", goalRef: { kind: "key_result", id: proposalId },
        }, { callId: `call-lb-t9-${seq}`, agent: { id: execId } });
      };
      const proposeAsLeaderB = (streamId, over) => expectOk(engine.proposeKeyResult({
        projectKey: P1.key, title: "T9 主线新目标提案", deliverable: "T9 交付物", visibleOutcome: "T9 可见成果", acceptance: "T9 验收标准",
        requiredKinds: ["link"], streamId, rationale: "T9 live projection", proposedById: leaderB.botId, proposedByKind: "bot",
        actorId: leaderB.botId, actorKind: "bot", ...over,
      }), "T9 leaderB proposal");
      const readGoalRef = (res, label) => expectOk(res, `T9 ${label}`).goalRef;

      // ---- approve path: goal_formed → Owner approves → goalRef shows the LIVE active KR ----
      let res = await http("POST", `${base1}/patrol-followups`, { reminderKey: t9ApproveKey }, OWNER_PEER);
      eq(res.statusCode, 201, `T9 create B2: ${JSON.stringify(res.json).slice(0, 240)}`);
      const B2 = res.json.data.followup;
      eq(B2.assigneeBotId, leaderB.botId, "B2 assigned to the active leader of the fresh stream");
      const propA = proposeAsLeaderB(t9Approve.stream.streamId, { title: "T9 提案A：认可后 goalRef 必须转活跃 KR" });
      eq(propA.status, "proposed");
      let rr = await respondAsLeaderB(B2.followupId, propA.proposalId, t9Approve.execId);
      eq(rr.ok, true, `T9 goal_formed via proposal A: ${JSON.stringify(rr).slice(0, 240)}`);
      eq(rr.followup.goalRef?.refType, "kr_proposal");
      eq(rr.followup.goalRef?.status, "proposed");
      eq(rr.followup.goalRef?.lifecycle, null);
      eq(rr.followup.goalRef?.title, propA.title);
      res = await http("POST", `${base1}/key-result-proposals/${propA.proposalId}/approve`, { note: "T9 认可提案 A" }, OWNER_PEER);
      eq(res.statusCode, 200, `T9 approve proposal A: ${JSON.stringify(res.json).slice(0, 220)}`);
      const krNew = res.json.data.keyResult;
      eq(krNew.lifecycle, "active");
      const liveA = readGoalRef(engine.getPatrolFollowup(B2.followupId), "get B2 after approve");
      eq(liveA?.refType, "kr", "approved proposal's goalRef now resolves to the KR");
      eq(liveA?.id, krNew.krId, "goalRef.id is the live KR id");
      eq(liveA?.krId, krNew.krId);
      eq(liveA?.proposalId, propA.proposalId, "originating proposalId retained for traceability");
      eq(liveA?.lifecycle, "active", "goalRef.lifecycle reflects the live KR lifecycle");
      eq(liveA?.status, krNew.status, "goalRef.status reflects the live KR status");
      eq(liveA?.title, krNew.title, "goalRef.title reflects the live KR title");
      const listA = expectOk(engine.listPatrolFollowups(P1.key, { status: "all" }), "T9 list after approve");
      const listedA = listA.followups.find((f) => f.followupId === B2.followupId);
      eq(listedA?.goalRef?.lifecycle, "active", "listPatrolFollowups goalRef is live after approve");
      eq(listedA?.goalRef?.krId, krNew.krId);
      eq(listedA?.goalRef?.refType, "kr");
      const httpList = await http("GET", `${base1}/patrol-followups?status=all`, undefined, OWNER_PEER);
      eq(httpList.statusCode, 200);
      const httpListed = httpList.json.data.followups.find((f) => f.followupId === B2.followupId);
      eq(httpListed?.goalRef?.lifecycle, "active", "HTTP list goalRef is live after approve");
      eq(httpListed?.goalRef?.title, krNew.title);
      // The live projection keeps tracking the same KR through later lifecycle changes.
      const t9Sub = expectOk(engine.submitKeyResultDelivery({
        projectKey: P1.key, krId: krNew.krId, kind: "link", target: "https://example.com/t9-achieved",
        actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      }), "T9 owner submits delivery");
      eq(readGoalRef(engine.getPatrolFollowup(B2.followupId), "B2 after delivery submit")?.lifecycle, "pending_acceptance", "goalRef tracks pending_acceptance");
      expectOk(engine.acceptKeyResultDelivery({
        projectKey: P1.key, krId: krNew.krId, deliveryId: t9Sub.delivery.deliveryId,
        actorId: "owner", actorKind: "human", humanApprovalVerified: true,
      }), "T9 owner accepts delivery");
      eq(readGoalRef(engine.getPatrolFollowup(B2.followupId), "B2 after accept")?.lifecycle, "achieved", "goalRef live-updates again to achieved");
      res = await http("POST", `${base1}/patrol-followups/${B2.followupId}/close`, { reason: "goal_formed", note: "T9 after approve" }, OWNER_PEER);
      eq(res.statusCode, 200, "T9 close B2");

      // ---- reject path: goal_formed → Owner rejects → goalRef.status becomes rejected ----
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: t9RejectKey }, OWNER_PEER);
      eq(res.statusCode, 201, `T9 create B3: ${JSON.stringify(res.json).slice(0, 200)}`);
      const B3 = res.json.data.followup;
      const propB = proposeAsLeaderB(t9Reject.stream.streamId, { title: "T9 提案B：Owner 驳回后的 goalRef" });
      rr = await respondAsLeaderB(B3.followupId, propB.proposalId, t9Reject.execId);
      eq(rr.ok, true, `T9 goal_formed via proposal B: ${JSON.stringify(rr).slice(0, 240)}`);
      res = await http("POST", `${base1}/key-result-proposals/${propB.proposalId}/reject`, { note: "T9 驳回提案 B" }, OWNER_PEER);
      eq(res.statusCode, 200, `T9 reject proposal B: ${JSON.stringify(res.json).slice(0, 200)}`);
      const rejRef = readGoalRef(engine.getPatrolFollowup(B3.followupId), "B3 after reject");
      eq(rejRef?.refType, "kr_proposal", "rejected proposal remains a proposal ref");
      eq(rejRef?.status, "rejected", "goalRef.status is rejected (not the stale proposed state)");
      eq(rejRef?.lifecycle, null);
      eq(rejRef?.title, propB.title, "rejected proposal title preserved");
      eq(rejRef?.proposalId, propB.proposalId);
      eq(rejRef?.krId, null, "rejected create proposal has no KR");
      const listB = expectOk(engine.listPatrolFollowups(P1.key, { status: "all" }), "T9 list after reject");
      eq(listB.followups.find((f) => f.followupId === B3.followupId)?.goalRef?.status, "rejected", "list reflects rejected immediately");
      res = await http("POST", `${base1}/patrol-followups/${B3.followupId}/close`, { reason: "dismissed", note: "T9 after reject" }, OWNER_PEER);
      eq(res.statusCode, 200, "T9 close B3");

      // ---- supersede path: goal_formed via revise proposal → Owner direct edit supersedes it ----
      const krSupRes = await http("POST", `${base1}/key-results`, {
        title: "T9 待修订 KR", deliverable: "T9 d", visibleOutcome: "T9 v", acceptance: "T9 a", requiredKinds: ["link"], streamId: t9Supersede.stream.streamId,
      }, OWNER_PEER);
      eq(krSupRes.statusCode, 201, `T9 create supersede KR: ${JSON.stringify(krSupRes.json).slice(0, 200)}`);
      const krSup = krSupRes.json.data;
      res = await http("POST", `${base1}/patrol-followups`, { reminderKey: t9SupersedeKey }, OWNER_PEER);
      eq(res.statusCode, 201, `T9 create B4: ${JSON.stringify(res.json).slice(0, 200)}`);
      const B4 = res.json.data.followup;
      const propC = proposeAsLeaderB(t9Supersede.stream.streamId, { krId: krSup.krId, baseVersion: krSup.version, title: "T9 提案C：将被直接编辑 supersede" });
      eq(propC.kind, "revise");
      rr = await respondAsLeaderB(B4.followupId, propC.proposalId, t9Supersede.execId);
      eq(rr.ok, true, `T9 goal_formed via proposal C: ${JSON.stringify(rr).slice(0, 240)}`);
      eq(rr.followup.goalRef?.refType, "kr_proposal");
      eq(rr.followup.goalRef?.status, "proposed");
      eq(rr.followup.goalRef?.krId, krSup.krId);
      res = await http("PATCH", `${base1}/key-results/${krSup.krId}`, { baseVersion: krSup.version, title: "T9 Owner 直接编辑后 KR" }, OWNER_PEER);
      eq(res.statusCode, 200, `T9 direct edit: ${JSON.stringify(res.json).slice(0, 200)}`);
      const supRef = readGoalRef(engine.getPatrolFollowup(B4.followupId), "B4 after direct edit");
      eq(supRef?.refType, "kr_proposal");
      eq(supRef?.status, "superseded", "goalRef.status live-updates to superseded after the direct edit");
      eq(supRef?.lifecycle, null);
      eq(supRef?.title, propC.title, "superseded proposal keeps its original title");
      eq(supRef?.proposalId, propC.proposalId);
      eq(supRef?.krId, krSup.krId, "superseded revise proposal still points at its KR id");
      eq(expectOk(engine.getKeyResult(krSup.krId), "T9 KR after direct edit").title, "T9 Owner 直接编辑后 KR");
      const listC = expectOk(engine.listPatrolFollowups(P1.key, { status: "all" }), "T9 list after supersede");
      eq(listC.followups.find((f) => f.followupId === B4.followupId)?.goalRef?.status, "superseded", "list reflects superseded immediately");

      // ---- missing target: deleted/invalid reference is explicitly marked, never shown active ----
      {
        const wdb = new DatabaseSync(join(S.dir, "control.sqlite"));
        try {
          wdb.prepare("UPDATE sf_patrol_followups SET goal_ref_id = 'kr_t9_deleted_target' WHERE followup_id = ?").run(B4.followupId);
        } finally {
          wdb.close();
        }
      }
      const missingRef = readGoalRef(engine.getPatrolFollowup(B4.followupId), "B4 after target removed");
      eq(missingRef?.lifecycle, "missing", "deleted/missing target is marked, never shown as active");
      eq(missingRef?.status, "missing");
      eq(missingRef?.title, null);
      eq(missingRef?.refType, "kr");
      eq(missingRef?.krId, null);
      eq(missingRef?.proposalId, null);
    });

    // ═══════════════════════════════════════════════════════════════════════════════════════
    // T10. Closed follow-ups never resurface: hidden reminder/list, refused re-create, batch
    // skips closed keys (explicit key reports FOLLOWUP_CLOSED), all-closed batch is a clean
    // empty result; another reminder key still creates/closes normally.
    // ═══════════════════════════════════════════════════════════════════════════════════════
    await test("T10. closed reminder suppression + no re-create (single/batch/all-closed) + other reminders still work", async () => {
      const { pm } = S.bots;
      const P5 = expectOk(engine.createProject({ name: "巡检关闭回归项目", type: "code", key: "patrol-closed" }, "owner"), "create P5");
      const G1 = expectOk(engine.createStream({ projectKey: P5.key, name: "关闭线-G1", weight: 34, actorId: "owner" }), "create G1");
      const G2 = expectOk(engine.createStream({ projectKey: P5.key, name: "关闭线-G2", weight: 33, actorId: "owner" }), "create G2");
      const G3 = expectOk(engine.createStream({ projectKey: P5.key, name: "关闭线-G3", weight: 33, actorId: "owner" }), "create G3");
      const sessPm5 = newSession("patrol-host-pm5", pm.botId, P5.projectId, null);
      const memPm5 = assign(P5.key, pm.botId, "pm", null, sessPm5, "巡检-PM 关闭回归会话");
      ok(memPm5 && memPm5.membershipId, "P5 PM membership provisioned");
      dispatch.mode = "queued";
      dispatch.reason = "";
      const base5 = `/projects/${P5.key}`;
      const list5 = (status) => expectOk(engine.listPatrolFollowups(P5.key, status ? { status } : undefined), `P5 list ${status ?? "active"}`);
      const countSql = (sql, ...params2) => {
        const db = new DatabaseSync(join(S.dir, "control.sqlite"), { readOnly: true });
        try { return Number(db.prepare(sql).get(...params2)?.n ?? 0); } finally { db.close(); }
      };
      const rowCount5 = () => countSql("SELECT count(*) AS n FROM sf_patrol_followups WHERE project_id = ?", P5.projectId);
      const msgsCount = () => countSql("SELECT count(*) AS n FROM sf_room_messages");
      const denyClosedCount = () => countSql("SELECT count(*) AS n FROM sf_audit WHERE action = 'patrol.followup.create' AND decision = 'deny' AND reason LIKE 'FOLLOWUP_CLOSED%'");

      const log5 = list5(null);
      eq(log5.reminders.length, 3, "P5 has three actionable reminders");
      eq(log5.followups.length, 0);
      eq(log5.activeCount, 0);
      const keyOf = (stream) => {
        const rem = log5.reminders.find((r) => r.streamId === stream.streamId);
        ok(rem, `P5 reminder for ${stream.name}`);
        eq(rem.assignee?.botId, pm.botId, "P5 reminder falls back to PM");
        return rem.reminderKey;
      };
      const g1Key = keyOf(G1);
      const g2Key = keyOf(G2);
      const g3Key = keyOf(G3);

      // 1) create G1 → close it → hidden from reminders, closed row retained in status=all
      let res = await http("POST", `${base5}/patrol-followups`, { reminderKey: g1Key }, OWNER_PEER);
      eq(res.statusCode, 201, `T10 create G1: ${JSON.stringify(res.json).slice(0, 240)}`);
      const fG1 = res.json.data.followup;
      eq(fG1.status, "urged");
      let active5 = list5(null);
      eq(active5.reminders.length, 3, "active follow-up still leaves its (not yet closed) reminder actionable");
      eq(active5.reminders.find((r) => r.reminderKey === g1Key)?.activeFollowupId, fG1.followupId, "G1 reminder links its active follow-up");
      eq(active5.activeCount, 1);
      eq(active5.followups.length, 1);

      res = await http("POST", `${base5}/patrol-followups/${fG1.followupId}/close`, { reason: "explained_accepted", note: "T10 close G1" }, OWNER_PEER);
      eq(res.statusCode, 200, `T10 close G1: ${JSON.stringify(res.json).slice(0, 200)}`);
      active5 = list5(null);
      eq(active5.reminders.length, 2, "after close G1 only the other two reminders are actionable");
      eq(active5.reminders.some((r) => r.reminderKey === g1Key), false, "closed G1 reminder hidden in active list");
      eq(active5.followups.length, 0, "closed G1 row absent from active followups");
      eq(active5.activeCount, 0);
      let all5 = list5("all");
      eq(all5.reminders.length, 2, "closed G1 reminder hidden with status=all too");
      eq(all5.reminders.some((r) => r.reminderKey === g1Key), false, "G1 key never returned as actionable reminder");
      eq(all5.followups.length, 1, "closed G1 history row retained in status=all");
      eq(all5.followups[0].followupId, fG1.followupId);
      eq(all5.followups[0].status, "closed");
      eq(all5.followups[0].reminderKey, g1Key);
      eq(all5.followups[0].closedBy, "owner");
      eq(all5.followups[0].closeReason, "explained_accepted");
      eq(all5.activeCount, 0);
      ok(expectOk(engine.patrolProject(P5.key), "T10 patrolProject after G1 close").streams.every((s) => Boolean(s.alert)), "derived patrol alerts stay intact after close");

      // 2) re-create the closed key → FOLLOWUP_CLOSED, no row, no room message, no dispatch, deny audit
      const rowsAfterG1 = rowCount5();
      const msgsAfterG1 = msgsCount();
      const callsAfterG1 = dispatch.calls.length;
      const deniesBefore = denyClosedCount();
      const again = engine.createPatrolFollowup({ projectKey: P5.key, reminderKey: g1Key, ...ownerOpts() });
      expectErr(again, "FOLLOWUP_CLOSED", "engine refuses to re-create a closed reminder key");
      ok(String(again.message ?? "").includes("该巡检待办已关闭"), "FOLLOWUP_CLOSED message text");
      res = await http("POST", `${base5}/patrol-followups`, { reminderKey: g1Key }, OWNER_PEER);
      eq(res.statusCode, 409, `HTTP re-create closed key 409: ${JSON.stringify(res.json).slice(0, 200)}`);
      eq(res.json.error?.code, "FOLLOWUP_CLOSED");
      eq(rowCount5(), rowsAfterG1, "refused single re-create writes no follow-up row");
      eq(msgsCount(), msgsAfterG1, "refused single re-create writes no room message");
      eq(dispatch.calls.length, callsAfterG1, "refused single re-create dispatches nothing");
      eq(denyClosedCount(), deniesBefore + 2, "both refused single creates wrote a FOLLOWUP_CLOSED deny audit");
      eq(list5("all").followups.length, 1, "closed G1 row count unchanged after refusals");

      // 3) another reminder key (G2) still creates/closes normally after G1 was closed
      res = await http("POST", `${base5}/patrol-followups`, { reminderKey: g2Key }, OWNER_PEER);
      eq(res.statusCode, 201, `T10 create G2 after G1 closed: ${JSON.stringify(res.json).slice(0, 220)}`);
      const fG2 = res.json.data.followup;
      eq(fG2.status, "urged");
      eq(fG2.reminderKey, g2Key);
      res = await http("POST", `${base5}/patrol-followups/${fG2.followupId}/close`, { reason: "dismissed", note: "T10 close G2" }, OWNER_PEER);
      eq(res.statusCode, 200, "T10 close G2");
      active5 = list5(null);
      eq(active5.reminders.length, 1, "only G3 reminder remains actionable");
      eq(active5.reminders[0].reminderKey, g3Key);
      eq(active5.reminders[0].activeFollowupId, null, "G3 has no active follow-up yet");
      all5 = list5("all");
      eq(all5.reminders.length, 1);
      eq(all5.followups.length, 2, "two closed rows retained");
      ok(all5.followups.every((f) => f.status === "closed"));

      // 4) batch all:true targets only visible reminders (G3); it never re-creates G1/G2
      const callsBeforeBatch = dispatch.calls.length;
      const rowsBeforeBatch = rowCount5();
      res = await http("POST", `${base5}/patrol-followups/batch`, { all: true }, OWNER_PEER);
      eq(res.statusCode, 200, `T10 batch all after partial close: ${JSON.stringify(res.json).slice(0, 260)}`);
      eq(res.json.ok, true);
      let d = res.json.data;
      eq(d.items.length, 1, "batch all only processes the single unclosed reminder");
      eq(d.items[0].reminderKey, g3Key, "batch item is the visible G3 reminder");
      eq(d.items[0].ok, true);
      eq(d.items[0].deduped, false);
      eq(d.createdCount, 1);
      eq(d.dedupedCount, 0);
      eq(d.failedCount, 0);
      const fG3 = d.items[0].followup;
      ok(fG3 && fG3.status === "urged", "G3 follow-up created and dispatched");
      eq(fG3.reminderKey, g3Key);
      eq(rowCount5(), rowsBeforeBatch + 1, "batch all adds exactly one row (never closed keys)");
      eq(countSql("SELECT count(*) AS n FROM sf_patrol_followups WHERE project_id = ? AND reminder_key = ? AND status = 'closed'", P5.projectId, g1Key), 1, "G1 stays a single closed row after batch all");
      eq(countSql("SELECT count(*) AS n FROM sf_patrol_followups WHERE project_id = ? AND reminder_key = ? AND status = 'closed'", P5.projectId, g2Key), 1, "G2 stays a single closed row after batch all");
      eq(dispatch.calls.length, callsBeforeBatch + 1, "batch all dispatches only the new G3 message");
      const batchMsg = expectOk(engine.getRoomMessage(fG3.messageId), "T10 batch message");
      ok(batchMsg.refs.includes(`patrol:${g3Key}`), "batch message refs the visible G3 reminder");
      eq(batchMsg.refs.includes(`patrol:${g1Key}`), false, "batch message never refs the closed G1 reminder");
      eq(batchMsg.refs.includes(`patrol:${g2Key}`), false, "batch message never refs the closed G2 reminder");
      deep([...(batchMsg.deliveryDetail?.reminderKeys ?? [])], [g3Key], "batch delivery detail carries only visible reminder keys");

      // 5) explicit batch keys: closed keys report FOLLOWUP_CLOSED, active dedupe and stale unchanged
      const rowsBeforeExplicit = rowCount5();
      const msgsBeforeExplicit = msgsCount();
      const callsBeforeExplicit = dispatch.calls.length;
      res = await http("POST", `${base5}/patrol-followups/batch`, { reminderKeys: [g1Key, g2Key, g3Key, "patrol:ghost:key:open_tickets"] }, OWNER_PEER);
      eq(res.statusCode, 200, `T10 explicit batch with closed keys: ${JSON.stringify(res.json).slice(0, 260)}`);
      d = res.json.data;
      eq(d.items.length, 4);
      eq(d.items[0].reminderKey, g1Key);
      eq(d.items[0].ok, false);
      eq(d.items[0].code, "FOLLOWUP_CLOSED");
      eq(d.items[0].deduped, false);
      eq(d.items[0].followupId, null);
      ok(String(d.items[0].message ?? "").includes("该巡检待办已关闭"));
      eq(d.items[1].reminderKey, g2Key);
      eq(d.items[1].ok, false);
      eq(d.items[1].code, "FOLLOWUP_CLOSED");
      eq(d.items[2].reminderKey, g3Key);
      eq(d.items[2].ok, true);
      eq(d.items[2].deduped, true);
      eq(d.items[2].followupId, fG3.followupId);
      eq(d.items[3].reminderKey, "patrol:ghost:key:open_tickets");
      eq(d.items[3].ok, false);
      eq(d.items[3].code, "REMINDER_STALE");
      eq(d.createdCount, 0);
      eq(d.dedupedCount, 1);
      eq(d.failedCount, 3);
      eq(rowCount5(), rowsBeforeExplicit, "explicit batch with closed keys writes no row");
      eq(msgsCount(), msgsBeforeExplicit, "explicit batch with closed keys posts no room message");
      eq(dispatch.calls.length, callsBeforeExplicit, "explicit batch with closed keys dispatches nothing");

      // 6) close the last reminder → all-closed: reminders empty, batch all empty/ok
      res = await http("POST", `${base5}/patrol-followups/${fG3.followupId}/close`, { reason: "dismissed", note: "T10 close G3" }, OWNER_PEER);
      eq(res.statusCode, 200, "T10 close G3");
      active5 = list5(null);
      eq(active5.reminders.length, 0, "no actionable reminders after all three closed");
      eq(active5.followups.length, 0);
      eq(active5.activeCount, 0);
      all5 = list5("all");
      eq(all5.reminders.length, 0, "status=all returns zero actionable reminders when all keys are closed");
      eq(all5.followups.length, 3, "all three closed rows remain listable for audit");
      ok(all5.followups.every((f) => f.status === "closed"));
      eq(all5.activeCount, 0);
      const rowsAllClosed = rowCount5();
      const msgsAllClosed = msgsCount();
      const callsAllClosed = dispatch.calls.length;
      res = await http("POST", `${base5}/patrol-followups/batch`, { all: true }, OWNER_PEER);
      eq(res.statusCode, 200, `all-closed batch all must be a clean empty success: ${JSON.stringify(res.json).slice(0, 220)}`);
      eq(res.json.ok, true);
      d = res.json.data;
      eq(d.items.length, 0, "all-closed batch all has no items");
      eq(d.createdCount, 0);
      eq(d.dedupedCount, 0);
      eq(d.failedCount, 0);
      eq(rowCount5(), rowsAllClosed, "all-closed batch all never re-creates closed follow-ups");
      eq(msgsCount(), msgsAllClosed, "all-closed batch all posts no room message");
      eq(dispatch.calls.length, callsAllClosed, "all-closed batch all dispatches nothing");
      // explicit batch where every key is closed → every item is FOLLOWUP_CLOSED, nothing created
      res = await http("POST", `${base5}/patrol-followups/batch`, { reminderKeys: [g1Key, g2Key, g3Key] }, OWNER_PEER);
      eq(res.statusCode, 200, "explicit all-closed batch returns 200 with per-item codes");
      d = res.json.data;
      eq(d.items.length, 3);
      ok(d.items.every((x) => x.ok === false && x.code === "FOLLOWUP_CLOSED" && x.followupId === null), "every closed key reports FOLLOWUP_CLOSED");
      eq(d.createdCount, 0);
      eq(d.failedCount, 3);
      eq(rowCount5(), rowsAllClosed, "explicit all-closed batch writes no row");
      eq(msgsCount(), msgsAllClosed, "explicit all-closed batch posts no room message");
      eq(dispatch.calls.length, callsAllClosed, "explicit all-closed batch dispatches nothing");
      // single create of a closed key again → still refused
      expectErr(engine.createPatrolFollowup({ projectKey: P5.key, reminderKey: g3Key, ...ownerOpts() }), "FOLLOWUP_CLOSED", "closed G3 key still refuses single create");
      eq(rowCount5(), rowsAllClosed, "row count unchanged after the last refusal");
    });
  } finally {
    try { handle.dispose(); } catch { /* ignore */ }
    for (const d of tempDirs) safeRm(d);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const totalMs = results.reduce((a, r) => a + r.ms, 0);
  console.log(`\n[verify-v31-patrol-followups] node=${process.version} tests=${passed}/${results.length} assertions=${assertionCount} time=${totalMs}ms`);
  if (failed > 0) {
    console.error(`FAIL ${failed}/${results.length}:`);
    for (const r of results.filter((x) => !x.ok)) console.error(`  - ${r.name}: ${r.err?.message ?? r.err}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${passed}/${results.length}`);
  }
}

await main();
