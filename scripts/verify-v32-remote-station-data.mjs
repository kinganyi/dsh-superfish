#!/usr/bin/env node
/**
 * v3.2 Remote Station Data-Layer Verification Suite (`scripts/verify-v32-remote-station-data.mjs`).
 *
 * Imports ONLY the compiled `../lib/index.js` runtime (identical to the real DSH host) and runs
 * against isolated os.tmpdir() databases. Never touches production data, SSH, or any real node.
 *
 *  T1. Fresh DB → control v15 / schema_edition v3.2-unified / 26 SQL migrations (0015 present),
 *      new tables/indexes/columns/FKs (bots RESTRICT; task node SET NULL; reply SET NULL…),
 *      CHECK failability, FK failability, idempotent reopen (0015 ledger row exactly once).
 *  T2. Real v14 fixture (migrations 1..14 + ledger + seeded project/bot/room) upgrades losslessly:
 *      old BOT preserved with runtime_node_id NULL, edition v3.2-unified, version 15, FK clean.
 *  T3. Runtime node CRUD: defaults, validation failures (host/sshUser/port/workDir/profile/paths),
 *      STATION_NAME_CONFLICT, update whitelist (probe fields FIELD_NOT_ALLOWED), probe writer
 *      (truncation, workerState, lastInitAt, no audit spam, probe reset on locating change),
 *      unreferenced delete, BOT-bound delete RUNTIME_NODE_IN_USE (+ raw FK RESTRICT).
 *  T4. setBotRuntimeNode: null default / bind / same-value no-op / missing node / disabled node /
 *      invalid ids, BotDetailView.runtimeNodeId+runtimeNodeName (get/list), name+activeVersion
 *      untouched, listBots cache invalidated, rename/version keep binding, reset to local,
 *      events + audits + effects, raw FK rejects missing node.
 *  T5. createStationTaskIfAbsent: UNIQUE(room_message_id,bot_id) get-or-create returns same task
 *      created=false, no state reset / no duplicate event, invalid input codes, duplicate raw
 *      INSERT rejected; legal / illegal state transitions, skip-merge, terminal immutability,
 *      failed requires errorCode, completed/replied result honesty, replied requires reply id,
 *      listStationTasks ordering/filter/limit, listActiveStationTasks semantics, ackedAt only.
 *  T6. completeStationTaskWithReply atomicity: same control.sqlite transaction inserts exactly one
 *      BOT reply (botId, sessionUid null, actor=bot.name, kind status, thread/hop, mentions [],
 *      deliveryStatus recorded, deliveryDetail senderOrigin bot + stationTaskId/nodeId + remoteReply,
 *      dispatch false) and flips task replied; replay same/different body → createdReply=false,
 *      same reply, zero new messages/events; mid-transaction failure (circular result JSON) rolls
 *      back the already-inserted reply; empty body rejected; failed task rejected; completed
 *      recovery reuses stored result; delete node with only terminal history → task kept with
 *      node_id NULL + snapshot preserved; ACK after replied allowed then leaves active list.
 *  T7. Narrow-port containment: ENGINE_FOR_TOOLS_METHODS excludes every station method; runtime
 *      tools Proxy throws ENGINE_SCOPE_VIOLATION for station reads/writes; spoofed attribution
 *      rejected (data-layer guard; owner HTTP gating is M2/M4).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { checkMigrationFiles, expectedCounts, sqlTotal, versions } from "./lib/migration-manifest-check.mjs";

const hostMod = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  applyForTest,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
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
  if (res && res.ok === false) deep(res.effects, [], `${label}: error result has no effects`);
  return res;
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
function hasEffect(res, scope) {
  return Boolean(res && Array.isArray(res.effects) && res.effects.some((e) => e.kind === "refresh_panel" && e.scope === scope));
}

const nowIso = () => new Date().toISOString();
const STRICT_ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const sha256Hex = (text) => createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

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

// ── raw (second connection) read helpers for assertions against the live temp DB ───────────────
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
const eventCount = (dir, type) => countRows(dir, "SELECT count(*) AS n FROM sf_events WHERE type = ?", type);
const auditCount = (dir, action) => countRows(dir, "SELECT count(*) AS n FROM sf_audit WHERE action = ?", action);
function eventRow(dir, type) {
  return withRawDb(dir, (db) => db.prepare("SELECT * FROM sf_events WHERE type = ? ORDER BY seq DESC LIMIT 1").get(type));
}
function auditRow(dir, action) {
  return withRawDb(dir, (db) => db.prepare("SELECT * FROM sf_audit WHERE action = ? ORDER BY ts DESC, audit_id DESC LIMIT 1").get(action));
}
const messageCount = (dir) => countRows(dir, "SELECT count(*) AS n FROM sf_room_messages");
function controlDbInfo(dir) {
  return withRawDb(dir, (db) => ({
    integrity: String(db.prepare("PRAGMA integrity_check").get()?.integrity_check ?? ""),
    fkErrors: db.prepare("PRAGMA foreign_key_check").all().length,
  }));
}

// ── engine setup helpers ───────────────────────────────────────────────────────────────────────
function seedBase(engine, tag = "a") {
  const p = expectOk(
    engine.createProject({ key: `stn-${tag}`, name: `驻点测试项目${tag}`, type: "code" }, "owner"),
    "create project",
  );
  const b = expectOk(engine.createBot({ name: `任务BOT${tag}`, scopeKind: "org" }, "owner"), "create bot");
  const sess = expectOk(
    engine.upsertSession({ host: "dsh", sessionId: `host-${b.botId}`, botId: b.botId, projectId: p.projectId, title: `驻点测试会话${tag}` }),
    "create member session",
  );
  const m = expectOk(
    engine.assignProjectRole({
      projectKey: p.key,
      botId: b.botId,
      role: "worker",
      sessionTitle: sess.title,
      sessionUid: sess.sessionUid,
      assignedBy: "owner",
    }),
    "assign member role",
  );
  const r = expectOk(engine.createRoom(p.projectId, `驻点测试房间${tag}`, "", "owner"), "create room");
  return {
    projectId: p.projectId,
    projectKey: p.key,
    botId: b.botId,
    botName: b.name,
    roomId: r.roomId,
    sessionUid: sess.sessionUid,
    membershipId: m.membershipId,
    membership: m,
  };
}
function seedMemberForBot(engine, base, bot, tag) {
  const sess = expectOk(
    engine.upsertSession({ host: "dsh", sessionId: `host-${bot.botId}-${tag}`, botId: bot.botId, projectId: base.projectId, title: `驻点成员会话-${tag}` }),
    "create additional member session",
  );
  return expectOk(
    engine.assignProjectRole({
      projectKey: base.projectKey,
      botId: bot.botId,
      role: "worker",
      sessionTitle: sess.title,
      sessionUid: sess.sessionUid,
      assignedBy: "owner",
    }),
    "assign additional member role",
  );
}
function postSourceMessage(engine, roomId, body) {
  return expectOk(
    engine.postRoomMessage({
      roomId,
      actor: "owner",
      kind: "decision",
      body,
      mentions: ["none"],
      deliveryStatus: "recorded",
      dispatch: false,
    }),
    "post source room message",
  );
}
const effectiveThreadId = (msg) => msg.threadId || msg.messageId;

function taskInput(base, nodeId, msg, extra = {}) {
  return {
    nodeId,
    botId: base.botId,
    projectId: base.projectId,
    roomId: base.roomId,
    roomMessageId: msg.messageId,
    membershipId: base.membershipId,
    threadId: effectiveThreadId(msg),
    hopCount: 2,
    promptText: "请远端在 workspace 执行无害任务并回复。",
    payload: { test: true, nested: { a: 1 } },
    ...extra,
  };
}

async function main() {
  const migDir = join(PLUGIN_DIR, "lib", "migrations", "control");
  const migFiles = readdirSync(migDir).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();
  const mig0015Sql = readFileSync(join(migDir, "0015_v32_remote_station.sql"), "utf8").replace(/\r\n/g, "\n");
  const mig0015Checksum = sha256Hex(mig0015Sql);
  const mig0016Sql = readFileSync(join(migDir, "0016_v33_membership_runtime.sql"), "utf8").replace(/\r\n/g, "\n");
  const mig0016Checksum = sha256Hex(mig0016Sql);
  const mig0017Sql = readFileSync(join(migDir, "0017_v34_root_unbind_integrity.sql"), "utf8").replace(/\r\n/g, "\n");
  const mig0017Checksum = sha256Hex(mig0017Sql);

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T1 — fresh migration / schema / constraints / idempotent reopen
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test(`T1. fresh control v${versions.control} + v3.2-unified + ${sqlTotal} SQL manifest, membership runtime schema, CHECK/FK failability, idempotent reopen`, async () => {
    checkMigrationFiles(join(PLUGIN_DIR, "lib", "migrations"));
    eq(migFiles.length, expectedCounts.control, "control migration file count");
    ok(migFiles.includes("0015_v32_remote_station.sql"), "0015_v32_remote_station.sql present in lib/migrations/control");
    ok(migFiles.includes("0016_v33_membership_runtime.sql"), "0016_v33_membership_runtime.sql present in lib/migrations/control");
    ok(migFiles.includes("0017_v34_root_unbind_integrity.sql"), "0017_v34_root_unbind_integrity.sql present in lib/migrations/control");
    ok(migFiles.includes("0018_v35_storage_perf_indexes.sql"), "0018_v35_storage_perf_indexes.sql present in lib/migrations/control");
    ok(migFiles.includes("0019_v35_store_schema_adoption.sql"), "0019_v35_store_schema_adoption.sql present in lib/migrations/control");
    ok(migFiles.includes("0020_v36_delegations.sql"), "0020_v36_delegations.sql present in lib/migrations/control");
    ok(migFiles.includes("0021_v37_tool_carrier_bot.sql"), "0021_v37_tool_carrier_bot.sql present in lib/migrations/control");
    ok(migFiles.includes("0022_v37_tool_carrier_grants_audit.sql"), "0022_v37_tool_carrier_grants_audit.sql present in lib/migrations/control");
    ok(migFiles.includes("0023_v38_avatar_phase1.sql"), "0023_v38_avatar_phase1.sql present in lib/migrations/control");
    ok(migFiles.includes("0024_v39_avatar_phase1b.sql"), "0024_v39_avatar_phase1b.sql present in lib/migrations/control");
    ok(migFiles.includes("0025_v40_companion_self.sql"), "0025_v40_companion_self.sql present in lib/migrations/control");
    ok(migFiles.includes("0026_v41_companion_action_capabilities.sql"), "0026_v41_companion_action_capabilities.sql present in lib/migrations/control");
    ok(migFiles.includes("0027_v42_companion_attempts.sql"), "0027_v42_companion_attempts.sql present in lib/migrations/control");
    ok(migFiles.includes("0028_v43_companion_core_memory.sql"), "0028_v43_companion_core_memory.sql present in lib/migrations/control");
    ok(migFiles.includes("0029_v44_companion_thread_summaries.sql"), "0029_v44_companion_thread_summaries.sql present in lib/migrations/control");
    ok(migFiles.includes("0030_v45_companion_capability_registry.sql"), "0030_v45_companion_capability_registry.sql present in lib/migrations/control");
    ok(migFiles.includes("0031_v46_companion_record_validity.sql"), "0031_v46_companion_record_validity.sql present in lib/migrations/control");
    const memFiles = readdirSync(join(PLUGIN_DIR, "lib", "migrations", "memory")).filter((f) => f.endsWith(".sql"));
    const corpusFiles = readdirSync(join(PLUGIN_DIR, "lib", "migrations", "corpus")).filter((f) => f.endsWith(".sql"));
    eq(migFiles.length + memFiles.length + corpusFiles.length, sqlTotal, "SQL migrations total");
    ok(!/--\s*@disable-foreign-keys/.test(mig0015Sql.split("\n").slice(0, 10).join("\n")), "0015 has no top-of-file --disable-foreign-keys directive (additive)");
    ok(/UPDATE sf_meta[\s\S]*v3\.2-unified/.test(mig0015Sql), "0015 SQL updates sf_meta.schema_edition to v3.2-unified");
    ok(!/--\s*@disable-foreign-keys/.test(mig0016Sql.split("\n").slice(0, 10).join("\n")), "0016 has no top-of-file --disable-foreign-keys directive (additive)");
    ok(/ALTER TABLE sf_project_memberships[\s\S]*ADD COLUMN runtime_node_id TEXT REFERENCES sf_runtime_nodes/i.test(mig0016Sql), "0016 adds membership runtime FK column");
    ok(/UPDATE sf_project_memberships[\s\S]*status = 'active'[\s\S]*UPDATE sf_bots SET runtime_node_id = NULL/i.test(mig0016Sql), "0016 backfills active memberships then clears legacy BOT bindings");
    ok(/DROP INDEX IF EXISTS uq_sf_station_tasks_room_bot/i.test(mig0016Sql) && /uq_sf_station_tasks_room_membership/i.test(mig0016Sql), "0016 swaps task uniqueness to room+membership");

    const dir = makeDir("t1-fresh");
    let st = null;
    try {
      st = SqliteStorage.open({ dataDir: dir });
      const health = st.getMigrationHealth();
      ok(health.control.ok === true, `control migration health ok: ${JSON.stringify(health.control)}`);
      eq(health.control.version, versions.control, "control version at reviewed ceiling");
      eq(Number(st.controlDb.prepare("PRAGMA user_version").get()?.user_version ?? 0), versions.control, "PRAGMA user_version");
      eq(Number(st.controlDb.prepare("PRAGMA foreign_keys").get()?.foreign_keys ?? 0), 1, "control DB opened with foreign_keys=ON");
      eq(health.memory.version, versions.memory, "memory version at reviewed ceiling");
      eq(health.corpus.version, versions.corpus, "corpus version at reviewed ceiling");

      const db = st.controlDb;
      const ledger15 = db.prepare("SELECT * FROM sf_migrations WHERE version = 15").all();
      eq(ledger15.length, 1, "0015 ledger row recorded exactly once");
      eq(String(ledger15[0]?.name), "0015_v32_remote_station.sql", "0015 migration name recorded");
      eq(String(ledger15[0]?.checksum), mig0015Checksum, "0015 checksum equals sha256(LF-normalized SQL)");
      ok(STRICT_ISO_RE.test(String(ledger15[0]?.applied_at)), "0015 applied_at is strict UTC ISO");
      const ledger16 = db.prepare("SELECT * FROM sf_migrations WHERE version = 16").all();
      eq(ledger16.length, 1, "0016 ledger row recorded exactly once");
      eq(String(ledger16[0]?.name), "0016_v33_membership_runtime.sql", "0016 migration name recorded");
      eq(String(ledger16[0]?.checksum), mig0016Checksum, "0016 checksum equals sha256(LF-normalized SQL)");
      ok(STRICT_ISO_RE.test(String(ledger16[0]?.applied_at)), "0016 applied_at is strict UTC ISO");
      const ledger17 = db.prepare("SELECT * FROM sf_migrations WHERE version = 17").all();
      eq(ledger17.length, 1, "0017 ledger row recorded exactly once");
      eq(String(ledger17[0]?.name), "0017_v34_root_unbind_integrity.sql", "0017 migration name recorded");
      eq(String(ledger17[0]?.checksum), mig0017Checksum, "0017 checksum equals sha256(LF-normalized SQL)");
      ok(STRICT_ISO_RE.test(String(ledger17[0]?.applied_at)), "0017 applied_at is strict UTC ISO");
      eq(Number(db.prepare("SELECT count(*) AS n FROM sf_migrations").get()?.n ?? 0), expectedCounts.control, "total control ledger rows");

      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sf_runtime_nodes','sf_station_tasks') ORDER BY name").all().map((r) => String(r.name));
      deep(tables, ["sf_runtime_nodes", "sf_station_tasks"], "new tables created");
      const idxNames = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all().map((r) => String(r.name)));
      for (const idx of [
        "uq_sf_runtime_nodes_name",
        "idx_sf_runtime_nodes_enabled",
        "idx_sf_bots_runtime_node",
        "idx_sf_project_memberships_runtime_node",
        "uq_sf_station_tasks_room_membership",
        "uq_sf_station_tasks_room_bot_legacy",
        "idx_sf_station_tasks_node_status",
        "idx_sf_station_tasks_status_updated",
        "idx_sf_station_tasks_room_message",
      ]) {
        ok(idxNames.has(idx), `index exists: ${idx}`);
      }
      ok(!idxNames.has("uq_sf_station_tasks_room_bot"), "old room+bot unique index dropped");
      const idxSql = (name) => String(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name)?.sql ?? "");
      ok(/room_message_id,\s*membership_id/i.test(idxSql("uq_sf_station_tasks_room_membership")) && /WHERE\s+membership_id IS NOT NULL/i.test(idxSql("uq_sf_station_tasks_room_membership")), "new unique index is partial (room_message_id, membership_id) WHERE membership_id IS NOT NULL");
      ok(/room_message_id,\s*bot_id/i.test(idxSql("uq_sf_station_tasks_room_bot_legacy")) && /WHERE\s+membership_id IS NULL/i.test(idxSql("uq_sf_station_tasks_room_bot_legacy")), "legacy partial unique index keeps (room_message_id, bot_id) WHERE membership_id IS NULL");
      const memCols = db.prepare("PRAGMA table_info('sf_project_memberships')").all();
      const memRuntimeCol = memCols.find((c) => String(c.name) === "runtime_node_id");
      ok(Boolean(memRuntimeCol), "sf_project_memberships.runtime_node_id column added");
      eq(Number(memRuntimeCol?.notnull ?? -1), 0, "membership runtime_node_id is nullable");
      const memFks = db.prepare("PRAGMA foreign_key_list('sf_project_memberships')").all().filter((r) => String(r.from) === "runtime_node_id");
      eq(memFks.length, 1, "membership runtime_node_id FK declared");
      eq(String(memFks[0]?.table), "sf_runtime_nodes", "membership FK → sf_runtime_nodes");
      eq(String(memFks[0]?.on_delete ?? "").toUpperCase(), "RESTRICT", "membership runtime_node_id ON DELETE RESTRICT");
      const botCols = db.prepare("PRAGMA table_info('sf_bots')").all();
      const rnc = botCols.find((c) => String(c.name) === "runtime_node_id");
      ok(Boolean(rnc), "sf_bots.runtime_node_id column added");
      eq(Number(rnc?.notnull ?? -1), 0, "runtime_node_id is nullable");
      eq(rnc?.dflt_value ?? null, null, "runtime_node_id has no non-NULL default (NULL = local default)");

      const botFks = db.prepare("PRAGMA foreign_key_list('sf_bots')").all().filter((r) => String(r.from) === "runtime_node_id");
      eq(botFks.length, 1, "sf_bots.runtime_node_id FK declared");
      eq(String(botFks[0]?.table), "sf_runtime_nodes", "sf_bots FK → sf_runtime_nodes");
      eq(String(botFks[0]?.to), "node_id", "sf_bots FK → node_id");
      eq(String(botFks[0]?.on_delete ?? "").toUpperCase(), "RESTRICT", "sf_bots.runtime_node_id ON DELETE RESTRICT (never silent local fallback)");
      const taskFks = new Map(db.prepare("PRAGMA foreign_key_list('sf_station_tasks')").all().map((r) => [String(r.from), r]));
      eq(String(taskFks.get("node_id")?.table), "sf_runtime_nodes", "task node_id FK → sf_runtime_nodes");
      eq(String(taskFks.get("node_id")?.on_delete ?? "").toUpperCase(), "SET NULL", "task node_id ON DELETE SET NULL (history retained)");
      eq(String(taskFks.get("bot_id")?.table), "sf_bots", "task bot_id FK → sf_bots");
      eq(String(taskFks.get("room_message_id")?.table), "sf_room_messages", "task room_message_id FK → sf_room_messages");
      eq(String(taskFks.get("room_message_id")?.on_delete ?? "").toUpperCase(), "CASCADE", "task room_message_id ON DELETE CASCADE");
      eq(String(taskFks.get("reply_message_id")?.table), "sf_room_messages", "task reply_message_id FK → sf_room_messages");
      eq(String(taskFks.get("reply_message_id")?.on_delete ?? "").toUpperCase(), "SET NULL", "task reply_message_id ON DELETE SET NULL");

      eq(String(db.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified", "control schema_edition = v3.2-unified");
      eq(String(st.memoryDb.prepare("SELECT value FROM mem_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v2.5-unified", "memory edition untouched");

      // ── raw CHECK / FK failability on sf_runtime_nodes ──
      const now = nowIso();
      const baseNode = {
        node_id: "stn_t1", name: "Raw Node", transport: "ssh", host: "100.64.0.9", ssh_user: "owner", port: 22,
        work_dir: "D:\\app\\sf", node_exe: "", dsh_entry: "", dsh_home: "", profile: "superfish-station", enabled: 1,
        last_probe_status: "unknown", last_probe_detail: "", worker_state_json: "{}", created_at: now, updated_at: now,
      };
      const nodeCols = Object.keys(baseNode);
      const insertNode = (over = {}) => {
        const r = { ...baseNode, ...over };
        db.prepare(`INSERT INTO sf_runtime_nodes (${nodeCols.join(",")}) VALUES (${nodeCols.map(() => "?").join(",")})`).run(...nodeCols.map((c) => r[c]));
      };
      insertNode();
      expectThrow("CHECK empty node name", () => insertNode({ node_id: "stn_bad1", name: "   " }));
      expectThrow("CHECK unknown transport", () => insertNode({ node_id: "stn_bad2", name: "N2", transport: "wss" }));
      expectThrow("CHECK port out of range", () => insertNode({ node_id: "stn_bad3", name: "N3", port: 70000 }));
      expectThrow("CHECK enabled only 0|1", () => insertNode({ node_id: "stn_bad4", name: "N4", enabled: 2 }));
      expectThrow("CHECK unknown probe status", () => insertNode({ node_id: "stn_bad5", name: "N5", last_probe_status: "almost_ready" }));
      expectThrow("CHECK worker_state_json json_valid", () => insertNode({ node_id: "stn_bad6", name: "N6", worker_state_json: "{oops" }));
      expectThrow("UNIQUE node name", () => insertNode({ node_id: "stn_bad7", name: "Raw Node" }));

      db.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at) VALUES (?,?,?,?,?)").run("bot_t1", "RawBot", "org", "org:default", now);
      expectThrow("FK rejects BOT bound to missing node", () => db.prepare("UPDATE sf_bots SET runtime_node_id='stn_missing' WHERE bot_id='bot_t1'").run());
      db.prepare("UPDATE sf_bots SET runtime_node_id='stn_t1' WHERE bot_id='bot_t1'").run();
      expectThrow("FK RESTRICT blocks deleting a BOT-bound node", () => db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id='stn_t1'").run());
      db.prepare("UPDATE sf_bots SET runtime_node_id=NULL WHERE bot_id='bot_t1'").run();

      // ── raw CHECK / FK failability on sf_station_tasks ──
      db.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("prj_t1", "t1proj", "T1项目", "code", "active", now, now);
      db.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at) VALUES (?,?,?,?,?)").run("bot_t1b", "RawBotB", "org", "org:default", now);
      const insMem = db.prepare("INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,status,assigned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)");
      insMem.run("pmb_t1a", "prj_t1", null, "bot_t1", "worker", "active", "owner", now, now);
      insMem.run("pmb_t1b", "prj_t1", null, "bot_t1b", "worker", "active", "owner", now, now);
      expectThrow("FK rejects membership runtime bound to missing node", () =>
        db.prepare("UPDATE sf_project_memberships SET runtime_node_id='stn_missing' WHERE membership_id='pmb_t1a'").run());
      db.prepare("UPDATE sf_project_memberships SET runtime_node_id='stn_t1' WHERE membership_id='pmb_t1a'").run();
      expectThrow("FK RESTRICT blocks deleting a membership-bound node", () => db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id='stn_t1'").run());
      db.prepare("UPDATE sf_project_memberships SET runtime_node_id=NULL WHERE membership_id='pmb_t1a'").run();
      db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id='stn_t1'").run();
      db.prepare("INSERT INTO sf_rooms (room_id,project_id,name,topic,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run("rm_t1", "prj_t1", "T1房间", "", "active", "owner", now, now);
      db.prepare("INSERT INTO sf_room_messages (message_id,room_id,actor,kind,body,created_at) VALUES (?,?,?,?,?,?)").run("msg_t1", "rm_t1", "owner", "broadcast", "t1 source", now);
      db.prepare(
        "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run("stask_t1", null, "bot_t1", "rm_t1", "msg_t1", "msg_t1", now, now);
      expectThrow("legacy UNIQUE(room_message_id, bot_id) WHERE membership_id IS NULL", () =>
        db.prepare(
          "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
        ).run("stask_t1_dup", null, "bot_t1", "rm_t1", "msg_t1", "msg_t1", now, now));
      db.prepare(
        "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,membership_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run("stask_t1m", null, "bot_t1", "rm_t1", "msg_t1", "pmb_t1a", "msg_t1", now, now);
      expectThrow("UNIQUE(room_message_id, membership_id) rejected duplicate seat task", () =>
        db.prepare(
          "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,membership_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run("stask_t1m_dup", null, "bot_t1", "rm_t1", "msg_t1", "pmb_t1a", "msg_t1", now, now));
      db.prepare(
        "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,membership_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
      ).run("stask_t1m2", null, "bot_t1b", "rm_t1", "msg_t1", "pmb_t1b", "msg_t1", now, now);
      expectThrow("CHECK invalid task status", () => db.prepare("UPDATE sf_station_tasks SET status='bogus' WHERE task_id='stask_t1'").run());
      expectThrow("CHECK replied requires reply_message_id + replied_at", () =>
        db.prepare("UPDATE sf_station_tasks SET status='replied', reply_message_id=NULL, replied_at=NULL, result_text='ok' WHERE task_id='stask_t1'").run());
      expectThrow("CHECK completed requires non-empty result_text or artifact", () =>
        db.prepare("UPDATE sf_station_tasks SET status='completed', result_text='   ', artifacts_json='[]' WHERE task_id='stask_t1'").run());
      expectThrow("CHECK hop_count 0..16", () => db.prepare("UPDATE sf_station_tasks SET hop_count=99 WHERE task_id='stask_t1'").run());
      expectThrow("CHECK attempts >= 0", () => db.prepare("UPDATE sf_station_tasks SET attempts=-1 WHERE task_id='stask_t1'").run());
      expectThrow("CHECK payload_json json_valid", () => db.prepare("UPDATE sf_station_tasks SET payload_json='{oops' WHERE task_id='stask_t1'").run());
      expectThrow("CHECK empty thread_id rejected", () => db.prepare("UPDATE sf_station_tasks SET thread_id='   ' WHERE task_id='stask_t1'").run());
      expectThrow("FK rejects task reply_message_id pointing at missing message", () =>
        db.prepare("UPDATE sf_station_tasks SET reply_message_id='msg_missing' WHERE task_id='stask_t1'").run());
      expectThrow("FK rejects task bot_id pointing at missing BOT", () =>
        db.prepare("UPDATE sf_station_tasks SET bot_id='bot_missing' WHERE task_id='stask_t1'").run());
      expectThrow("FK rejects task node_id pointing at missing node", () =>
        db.prepare("UPDATE sf_station_tasks SET node_id='stn_missing' WHERE task_id='stask_t1'").run());

      const infoBefore = controlDbInfo(dir);
      eq(infoBefore.integrity, "ok", "integrity_check ok");
      eq(infoBefore.fkErrors, 0, "foreign_key_check clean");
      const nodeCountBefore = Number(db.prepare("SELECT count(*) AS n FROM sf_runtime_nodes").get()?.n ?? 0);
      const taskCountBefore = Number(db.prepare("SELECT count(*) AS n FROM sf_station_tasks").get()?.n ?? 0);
      st.close();
      st = null;

      st = SqliteStorage.open({ dataDir: dir });
    eq(st.getMigrationHealth().control.version, versions.control, "reopen stays at reviewed ceiling");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 16").get()?.n ?? 0), 1, "0016 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 17").get()?.n ?? 0), 1, "0017 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 18").get()?.n ?? 0), 1, "0018 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 19").get()?.n ?? 0), 1, "0019 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 20").get()?.n ?? 0), 1, "0020 ledger row still exactly once after reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 21").get()?.n ?? 0), 1, "0021 ledger row still exactly once after reopen");
    eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations").get()?.n ?? 0), expectedCounts.control, "no migration re-applied on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_runtime_nodes").get()?.n ?? 0), nodeCountBefore, "node rows unchanged on reopen");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_station_tasks").get()?.n ?? 0), taskCountBefore, "task rows unchanged on reopen");
      eq(String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified", "edition still v3.2-unified after reopen");
      st.close();
      st = null;
    } finally {
      try { st?.close(); } catch { /* ignore */ }
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T2 — real v14 DB → v15 upgrade preserves old data & NULL local default
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T2. real v14 fixture → v19 additive upgrade preserves old BOT/project/room; v15 BOT binding backfills active memberships and clears bots.runtime_node_id", async () => {
    const dir = makeDir("t2-v14");
    const now = nowIso();
    let st = null;
    try {
      const raw = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        raw.exec("PRAGMA foreign_keys = OFF;");
        let applied = 0;
        for (const f of migFiles) {
          const ver = Number.parseInt(f.split("_")[0], 10);
          if (ver > 14) continue;
          const sql = readFileSync(join(migDir, f), "utf8").replace(/\r\n/g, "\n");
          raw.exec(sql);
          raw.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(ver, f, sha256Hex(sql), now);
          applied += 1;
        }
        eq(applied, 14, "v14 fixture built from real migrations 0001..0014");
        raw.exec("PRAGMA user_version = 14;");
        raw.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("prj_v14", "legacyv14", "旧库项目", "code", "active", now, now);
        raw.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,created_at) VALUES (?,?,?,?,?)").run("bot_v14", "旧库V14 BOT", "org", "org:default", now);
        raw.prepare("INSERT INTO sf_rooms (room_id,project_id,name,topic,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)").run("rm_v14", "prj_v14", "旧库房间", "", "active", "owner", now, now);
      } finally {
        raw.close();
      }

      st = SqliteStorage.open({ dataDir: dir });
      const health = st.getMigrationHealth();
      ok(health.control.ok === true, "upgraded control health ok");
    eq(health.control.version, versions.control, "v14 fixture upgrades to reviewed ceiling");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 14").get()?.n ?? 0), 1, "0014 ledger row preserved");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 15").get()?.n ?? 0), 1, "0015 applied exactly once during v14 → v17");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 16").get()?.n ?? 0), 1, "0016 applied exactly once during v14 → v17");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 17").get()?.n ?? 0), 1, "0017 applied exactly once during v14 → v17");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 18").get()?.n ?? 0), 1, "0018 applied exactly once during v14 → v19");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations WHERE version = 19").get()?.n ?? 0), 1, "0019 applied exactly once during v14 → v19");
      const pCols = st.controlDb.prepare("PRAGMA table_info('sf_project_memberships')").all().map((c) => String(c.name));
      ok(pCols.includes("runtime_node_id"), "0016 membership runtime_node_id column present on upgraded v14 DB");
      eq(String(st.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'schema_edition'").get()?.value ?? ""), "v3.2-unified", "schema_edition v3.2-unified after 0015");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_projects WHERE project_id='prj_v14' AND name='旧库项目'").get()?.n ?? 0), 1, "old project row preserved");
      eq(Number(st.controlDb.prepare("SELECT count(*) AS n FROM sf_rooms WHERE room_id='rm_v14' AND name='旧库房间'").get()?.n ?? 0), 1, "old room row preserved");
      eq(st.getBotDetail("bot_v14")?.kind, "agent", "old BOT defaults to kind=agent after 0021");
      const botRaw = st.controlDb.prepare("SELECT name, typeof(runtime_node_id) AS t, runtime_node_id FROM sf_bots WHERE bot_id='bot_v14'").get();
      eq(String(botRaw?.name ?? ""), "旧库V14 BOT", "old BOT name preserved");
      eq(String(botRaw?.t ?? ""), "null", "old BOT runtime_node_id is SQL NULL (local default)");
      const legacyBot = st.getBotDetail("bot_v14");
      ok(Boolean(legacyBot), "storage.getBotDetail returns migrated old BOT");
      eq(legacyBot?.runtimeNodeId, null, "BotDetailView.runtimeNodeId null for migrated old BOT");
      eq(legacyBot?.runtimeNodeName, null, "BotDetailView.runtimeNodeName null for migrated old BOT");
      ok(Object.prototype.hasOwnProperty.call(legacyBot ?? {}, "runtimeNodeId"), "runtimeNodeId is an own property (not undefined)");
      ok(st.listBots().every((b) => b.runtimeNodeId === null && b.runtimeNodeName === null), "listBots old rows all local default");
      eq(st.getMembershipRuntimeNode("pmb_missing"), null, "storage.getMembershipRuntimeNode(unknown) === null");
      eq(st.countActiveMembershipsForRuntimeNode("stn_missing"), 0, "storage.countActiveMembershipsForRuntimeNode(unknown) === 0");
      eq(controlDbInfo(dir).integrity, "ok", "upgraded integrity_check ok");
      eq(controlDbInfo(dir).fkErrors, 0, "upgraded foreign_key_check clean");
      st.close();
      st = null;
    } finally {
      try { st?.close(); } catch { /* ignore */ }
    }

    const rt = { dir, handle: null };
    try {
      const host = createMockHost();
      rt.handle = applyForTest(host.ctx, { dataDir: dir, aiWorkerEnabled: false });
      const engine = rt.handle.engine;
      const bot = expectOk(engine.getBotDetail("bot_v14"), "engine.getBotDetail on upgraded v14 DB");
      eq(bot.runtimeNodeId, null, "engine BotDetailView.runtimeNodeId null after upgrade");
      eq(bot.runtimeNodeName, null, "engine BotDetailView.runtimeNodeName null after upgrade");
      eq(engine.getMembershipRuntimeNode("pmb_missing"), null, "engine.getMembershipRuntimeNode null for missing membership");
      const listed = expectOk(engine.listBots(), "engine.listBots after upgrade");
      const listedOld = listed.find((b) => b.botId === "bot_v14");
      ok(Boolean(listedOld), "migrated BOT visible in listBots");
      eq(listedOld?.runtimeNodeId, null, "listBots migrated BOT runtimeNodeId null");
      deep(engine.listRuntimeNodes(), { ok: true, data: [], effects: [] }, "no runtime node seeded for legacy DB");
    } finally {
      try { rt.handle?.dispose(); } catch { /* ignore */ }
    }

    // v15 fixture with an existing BOT-level binding: active memberships inherit it; bots cleared.
    const dir15 = makeDir("t2-v15-backfill");
    let st15 = null;
    try {
      const raw = new DatabaseSync(join(dir15, "control.sqlite"));
      try {
        raw.exec("PRAGMA foreign_keys = OFF;");
        let applied = 0;
        for (const f of migFiles) {
          const ver = Number.parseInt(f.split("_")[0], 10);
          if (ver > 15) continue;
          const sql = readFileSync(join(migDir, f), "utf8").replace(/\r\n/g, "\n");
          raw.exec(sql);
          raw.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(ver, f, sha256Hex(sql), now);
          applied += 1;
        }
        eq(applied, 15, "v15 fixture built from real migrations 0001..0015");
        raw.exec("PRAGMA user_version = 15;");
        raw.prepare("INSERT INTO sf_runtime_nodes (node_id,name,host,ssh_user,work_dir,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("stn_legacybind", "旧驻点", "100.64.0.20", "owner", "D:\\app\\legacy-remote", now, now);
        raw.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)").run("prj_v15", "legacyv15", "旧库项目V15", "code", "active", now, now);
        raw.prepare("INSERT INTO sf_bots (bot_id,name,scope_kind,scope_id,runtime_node_id,created_at) VALUES (?,?,?,?,?,?)").run("bot_v15", "旧库绑定BOT", "org", "org:default", "stn_legacybind", now);
        raw.prepare("INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,status,assigned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run("pmb_v15_active", "prj_v15", null, "bot_v15", "worker", "active", "owner", now, now);
        raw.prepare("INSERT INTO sf_project_memberships (membership_id,project_id,stream_id,bot_id,role,status,assigned_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)").run("pmb_v15_inactive", "prj_v15", null, "bot_v15", "worker", "inactive", "owner", now, now);
      } finally {
        raw.close();
      }
      st15 = SqliteStorage.open({ dataDir: dir15 });
    eq(st15.getMigrationHealth().control.version, versions.control, "v15 fixture upgrades to reviewed ceiling");
      const activeBind = st15.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id='pmb_v15_active'").get();
      const inactiveBind = st15.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id='pmb_v15_inactive'").get();
      const legacyBotBind = st15.controlDb.prepare("SELECT runtime_node_id FROM sf_bots WHERE bot_id='bot_v15'").get();
      eq(activeBind?.runtime_node_id, "stn_legacybind", "0016 copies BOT binding to active membership");
      eq(inactiveBind?.runtime_node_id ?? null, null, "0016 leaves inactive membership runtime_node_id NULL");
      eq(legacyBotBind?.runtime_node_id ?? null, null, "0016 clears legacy sf_bots.runtime_node_id");
      const activeMem = st15.listProjectMemberships("prj_v15", { includeInactive: true }).find((m) => m.membershipId === "pmb_v15_active");
      eq(activeMem?.runtimeNodeId, "stn_legacybind", "active membership view exposes runtimeNodeId after backfill");
      eq(activeMem?.runtimeNodeName, "旧驻点", "active membership view resolves runtimeNodeName");
      eq(st15.getMembershipRuntimeNode("pmb_v15_active"), "stn_legacybind", "storage.getMembershipRuntimeNode returns backfilled node for active seat");
      eq(st15.getMembershipRuntimeNode("pmb_v15_inactive"), null, "storage.getMembershipRuntimeNode returns null for inactive seat");
      eq(st15.countActiveMembershipsForRuntimeNode("stn_legacybind"), 1, "one active membership counted on backfilled node");
      eq(controlDbInfo(dir15).fkErrors, 0, "v15 backfill foreign_key_check clean");
    } finally {
      try { st15?.close(); } catch { /* ignore */ }
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T3 — runtime node CRUD / validation / probe / delete guards
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T3. runtime node CRUD + validation + STATION_NAME_CONFLICT + probe writer + delete guards", async () => {
    const rt = makeRuntime("t3");
    try {
      const { engine, dir } = rt;
      const auditCreate0 = auditCount(dir, "station.create");
      const evtCreate0 = eventCount(dir, "station.created");
      const cr = engine.createRuntimeNode({ name: "  西南驻点  ", host: "100.64.0.10", sshUser: "owner" }, "owner");
      const nodeA = expectOk(cr, "create node A with defaults");
      ok(nodeA.nodeId.startsWith("stn_"), "node id has stn_ prefix");
      eq(nodeA.name, "西南驻点", "node name trimmed");
      eq(nodeA.transport, "ssh", "transport fixed ssh");
      eq(nodeA.host, "100.64.0.10", "host stored");
      eq(nodeA.sshUser, "owner", "sshUser stored");
      eq(nodeA.port, 22, "default port 22");
      eq(nodeA.workDir, "D:\\app\\superfish-remote", "default workDir = D:\\app\\superfish-remote");
      eq(nodeA.nodeExe, "", "default nodeExe empty (auto detect)");
      eq(nodeA.dshEntry, "", "default dshEntry empty");
      eq(nodeA.dshHome, "", "default dshHome empty (provisioner fills)");
      eq(nodeA.profile, "superfish-station", "default profile superfish-station");
      eq(nodeA.enabled, true, "new node enabled by default");
      eq(nodeA.lastProbeStatus, "unknown", "initial probe status unknown");
      eq(nodeA.lastProbeDetail, "", "initial probe detail empty");
      eq(nodeA.lastProbeAt, null, "initial lastProbeAt null");
      eq(nodeA.lastInitAt, null, "initial lastInitAt null");
      deep(nodeA.workerState, {}, "initial workerState {}");
      ok(STRICT_ISO_RE.test(nodeA.createdAt) && STRICT_ISO_RE.test(nodeA.updatedAt), "createdAt/updatedAt strict UTC ISO");
      ok(hasEffect(cr, "stations"), "createRuntimeNode returns refresh_panel scope stations");
      eq(auditCount(dir, "station.create") - auditCreate0, 1, "station.create audit +1");
      eq(eventCount(dir, "station.created") - evtCreate0, 1, "station.created event +1");
      const createAudit = auditRow(dir, "station.create");
      eq(String(createAudit.actor_id), "owner", "station.create audit actor owner");
      eq(String(createAudit.target_id), nodeA.nodeId, "station.create audit target node");
      ok(Boolean(createAudit.event_id), "station.create audit links event");
      const createEvt = eventRow(dir, "station.created");
      deep(JSON.parse(String(createEvt.actor)), { kind: "human", id: "owner" }, "station.created event actor human owner");
      ok(!String(createEvt.payload).includes("100.64.0.10") && !String(createEvt.payload).includes("superfish-remote"), "station.created payload omits host/workDir");
      ok(!JSON.stringify(createEvt).includes("100.64.0.10"), "station.created event does not leak host anywhere");

      // failable invalid creation inputs (no rows created)
      const invalidCases = [
        ["empty name", { name: "   ", host: "h", sshUser: "u" }, "INVALID_STATION_NAME"],
        ["bad host starts with dash", { name: "x1", host: "-bad", sshUser: "u" }, "INVALID_STATION_HOST"],
        ["bad host whitespace", { name: "x2", host: "bad host", sshUser: "u" }, "INVALID_STATION_HOST"],
        ["bad ssh user", { name: "x3", host: "h", sshUser: "bad user" }, "INVALID_STATION_SSH_USER"],
        ["bad port 0", { name: "x4", host: "h", sshUser: "u", port: 0 }, "INVALID_STATION_PORT"],
        ["bad port float", { name: "x5", host: "h", sshUser: "u", port: 22.5 }, "INVALID_STATION_PORT"],
        ["bad workDir relative", { name: "x6", host: "h", sshUser: "u", workDir: "relative\\dir" }, "INVALID_STATION_WORK_DIR"],
        ["bad workDir drive root", { name: "x7", host: "h", sshUser: "u", workDir: "D:\\" }, "INVALID_STATION_WORK_DIR"],
        ["bad workDir traversal", { name: "x8", host: "h", sshUser: "u", workDir: "D:\\app\\..\\Windows" }, "INVALID_STATION_WORK_DIR"],
        ["bad workDir system dir", { name: "x9", host: "h", sshUser: "u", workDir: "C:\\Windows\\system32" }, "INVALID_STATION_WORK_DIR"],
        ["bad profile", { name: "x10", host: "h", sshUser: "u", profile: "bad profile!" }, "INVALID_STATION_PROFILE"],
        ["bad nodeExe relative", { name: "x11", host: "h", sshUser: "u", nodeExe: "not\\abs.exe" }, "INVALID_STATION_NODE_EXE"],
      ];
      for (const [label, input, code] of invalidCases) {
        expectErr(engine.createRuntimeNode(input, "owner"), code, `createRuntimeNode rejects ${label}`);
      }
      expectErr(engine.createRuntimeNode({ name: "西南驻点", host: "100.64.0.11", sshUser: "owner" }, "owner"), "STATION_NAME_CONFLICT", "duplicate node name");
      eq(expectOk(engine.listRuntimeNodes(), "list nodes").length, 1, "invalid/conflict creations created no rows");
      eq(auditCount(dir, "station.create") - auditCreate0, 1, "rejected creations wrote no audit");

      // trailing slash is normalized on workDir; custom fields persist
      const nodeC = expectOk(engine.createRuntimeNode({
        name: "驻点C", host: "station-c.local", sshUser: "ops", workDir: "E:\\remote\\sf\\", port: 2222,
        nodeExe: "D:\\app\\tools\\node.exe", dshEntry: "D:\\app\\deepseek-harness\\apps\\cli\\lib\\bin.js",
        dshHome: "E:\\remote\\home", profile: "custom-prof",
      }, "owner"), "create node C custom fields");
      eq(nodeC.workDir, "E:\\remote\\sf", "workDir trailing slash normalized away");
      eq(nodeC.port, 2222, "custom port persisted");
      eq(nodeC.profile, "custom-prof", "custom profile persisted");
      eq(nodeC.nodeExe, "D:\\app\\tools\\node.exe", "nodeExe persisted");

      const fetched = expectOk(engine.getRuntimeNode(nodeC.nodeId), "getRuntimeNode existing");
      eq(fetched.nodeId, nodeC.nodeId, "getRuntimeNode returns matching node");
      eq(fetched.name, "驻点C", "getRuntimeNode returns stored name");
      expectErr(engine.getRuntimeNode("stn_missing"), "RUNTIME_NODE_NOT_FOUND", "getRuntimeNode missing");
      expectErr(engine.getRuntimeNode(""), "INVALID_STATION_ID", "getRuntimeNode empty id");

      // update whitelist + duplicate + missing
      const evtUpdated0 = eventCount(dir, "station.updated");
      const auditUpdated0 = auditCount(dir, "station.update");
      expectErr(engine.updateRuntimeNode(nodeC.nodeId, { lastProbeStatus: "ready" }, "owner"), "FIELD_NOT_ALLOWED", "update rejects lastProbeStatus");
      expectErr(engine.updateRuntimeNode(nodeC.nodeId, { workerState: { x: 1 } }, "owner"), "FIELD_NOT_ALLOWED", "update rejects workerState");
      expectErr(engine.updateRuntimeNode(nodeC.nodeId, { nodeId: "stn_x" }, "owner"), "FIELD_NOT_ALLOWED", "update rejects nodeId");
      expectErr(engine.updateRuntimeNode(nodeC.nodeId, { name: "西南驻点" }, "owner"), "STATION_NAME_CONFLICT", "update duplicate name conflict");
      expectErr(engine.updateRuntimeNode("stn_missing", { name: "x" }, "owner"), "RUNTIME_NODE_NOT_FOUND", "update missing node");
      ok(Number(engine.getRuntimeNode(nodeC.nodeId).data?.port) === 2222, "rejected updates left node C unchanged");
      const evDisabled = engine.updateRuntimeNode(nodeC.nodeId, { enabled: false }, "owner");
      const nodeCDis = expectOk(evDisabled, "disable node C");
      eq(nodeCDis.enabled, false, "update enabled=false persisted");
      ok(hasEffect(evDisabled, "stations"), "updateRuntimeNode returns refresh_panel stations");
      const evRenamed = engine.updateRuntimeNode(nodeC.nodeId, { name: "驻点C改", host: "station-c2.local" }, "owner");
      const nodeCRen = expectOk(evRenamed, "rename/rehost node C");
      eq(nodeCRen.name, "驻点C改", "name updated");
      eq(nodeCRen.host, "station-c2.local", "host updated");
      eq(auditCount(dir, "station.update") - auditUpdated0, 2, "two real updates wrote two station.update audits");
      eq(eventCount(dir, "station.updated") - evtUpdated0, 2, "two real updates wrote two station.updated events");
      eq(String(auditRow(dir, "station.update").target_id), nodeC.nodeId, "station.update audit targets node C");
      const evNoop = engine.updateRuntimeNode(nodeC.nodeId, { name: "驻点C改" }, "owner");
      expectOk(evNoop, "no-op update ok");
      deep(evNoop.effects, [], "no-op update returns no effects");
      eq(Number(eventCount(dir, "station.updated")) - evtUpdated0, 2, "no-op update wrote no event");
      eq(expectOk(engine.getRuntimeNode(nodeC.nodeId), "get node C").updatedAt, nodeCRen.updatedAt, "no-op update did not bump updatedAt");

      // probe writer
      const probeAudit0 = auditCount(dir, "station.probe_recorded");
      expectErr(engine.recordRuntimeNodeProbe(nodeC.nodeId, { status: "weird", detail: "" }), "INVALID_PROBE_STATUS", "probe rejects unknown status");
      expectErr(engine.recordRuntimeNodeProbe(nodeC.nodeId, { status: "ready", detail: "ok", nodeExe: "relative\\node.exe" }), "INVALID_STATION_NODE_EXE", "probe rejects relative nodeExe");
      expectErr(engine.recordRuntimeNodeProbe("stn_missing", { status: "ready", detail: "ok" }), "RUNTIME_NODE_NOT_FOUND", "probe missing node");
      const probeRes = engine.recordRuntimeNodeProbe(nodeC.nodeId, {
        status: "needs_init", detail: "x".repeat(700), nodeExe: "D:\\app\\tools\\node-v24\\node.exe",
        dshEntry: "D:\\app\\dsh\\bin.js", dshHome: "E:\\remote\\home2", workerState: { pid: 4321, state: "idle" },
        lastInitAt: "2026-12-18T01:02:03.000Z",
      }, "owner");
      const probed = expectOk(probeRes, "probe update needs_init");
      eq(probed.lastProbeStatus, "needs_init", "probe status updated");
      eq(probed.lastProbeDetail.length, 500, "probe detail truncated to 500 chars");
      ok(STRICT_ISO_RE.test(String(probed.lastProbeAt)), "lastProbeAt stamped strict ISO");
      eq(probed.nodeExe, "D:\\app\\tools\\node-v24\\node.exe", "probe filled nodeExe");
      eq(probed.dshEntry, "D:\\app\\dsh\\bin.js", "probe filled dshEntry");
      eq(probed.dshHome, "E:\\remote\\home2", "probe filled dshHome");
      deep(probed.workerState, { pid: 4321, state: "idle" }, "probe persisted workerState object");
      eq(probed.lastInitAt, "2026-12-18T01:02:03.000Z", "probe set lastInitAt");
      ok(hasEffect(probeRes, "stations"), "recordRuntimeNodeProbe returns refresh_panel stations");
      eq(eventCount(dir, "station.probe_recorded") >= 1, true, "station.probe_recorded event written");
      eq(auditCount(dir, "station.probe_recorded") - probeAudit0, 0, "probe writes no audit rows (no audit spam)");
      const probedReady = expectOk(engine.recordRuntimeNodeProbe(nodeC.nodeId, { status: "ready", detail: "ok" }, "owner"), "probe ready");
      eq(probedReady.lastProbeStatus, "ready", "probe status ready");
      eq(probedReady.nodeExe, "D:\\app\\tools\\node-v24\\node.exe", "probe without nodeExe keeps previous value");
      eq(probedReady.lastInitAt, "2026-12-18T01:02:03.000Z", "probe without lastInitAt keeps previous value");
      const nameOnly = expectOk(engine.updateRuntimeNode(nodeC.nodeId, { name: "驻点C二改" }, "owner"), "rename only keeps probe");
      eq(nameOnly.lastProbeStatus, "ready", "name-only update keeps probe status");
      eq(nameOnly.lastInitAt, "2026-12-18T01:02:03.000Z", "name-only update keeps lastInitAt");
      const rehost = expectOk(engine.updateRuntimeNode(nodeC.nodeId, { host: "station-c3.local" }, "owner"), "rehost resets probe");
      eq(rehost.lastProbeStatus, "unknown", "locating-field change resets probe status to unknown");
      eq(rehost.lastProbeDetail, "", "locating-field change clears probe detail");
      eq(rehost.lastProbeAt, null, "locating-field change clears lastProbeAt");
      eq(rehost.lastInitAt, null, "locating-field change clears stale lastInitAt");
      deep(rehost.workerState, {}, "locating-field change clears cached workerState");
      eq(rehost.nodeExe, "D:\\app\\tools\\node-v24\\node.exe", "rehost keeps configured nodeExe");

      // delete unreferenced node C
      const delEvt0 = eventCount(dir, "station.deleted");
      const delAud0 = auditCount(dir, "station.delete");
      const del = engine.deleteRuntimeNode(nodeC.nodeId, "owner");
      deep(expectOk(del, "delete unreferenced node C"), { deleted: true, nodeId: nodeC.nodeId }, "delete returns {deleted:true,nodeId}");
      ok(hasEffect(del, "stations"), "deleteRuntimeNode returns refresh_panel stations");
      expectErr(engine.getRuntimeNode(nodeC.nodeId), "RUNTIME_NODE_NOT_FOUND", "deleted node no longer readable");
      eq(eventCount(dir, "station.deleted") - delEvt0, 1, "station.deleted event +1");
      eq(auditCount(dir, "station.delete") - delAud0, 1, "station.delete audit +1");
      expectErr(engine.deleteRuntimeNode(nodeC.nodeId, "owner"), "RUNTIME_NODE_NOT_FOUND", "deleting missing node");

      // membership-bound node cannot be deleted (Engine friendly code + raw FK RESTRICT)
      const bindBase = seedBase(engine, "t3bind");
      expectOk(engine.setMembershipRuntimeNode(bindBase.membershipId, nodeA.nodeId, "owner"), "bind member session to node A");
      expectErr(engine.deleteRuntimeNode(nodeA.nodeId, "owner"), "RUNTIME_NODE_IN_USE", "delete node bound to an active project membership refused");
      expectThrow("raw DELETE of membership-bound node refused by FK RESTRICT", () => withRawDb(dir, (db) => db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id = ?").run(nodeA.nodeId)));
      expectOk(engine.getRuntimeNode(nodeA.nodeId), "node A still exists after refused deletes");
      expectOk(engine.setMembershipRuntimeNode(bindBase.membershipId, null, "owner"), "clear membership binding");
      deep(expectOk(engine.deleteRuntimeNode(nodeA.nodeId, "owner"), "delete node A once unbound"), { deleted: true, nodeId: nodeA.nodeId }, "unbound node deletes cleanly");
    } finally {
      disposeRuntime(rt);
    }
  });

  await test("T3b. cacheRuntimeNodeWorkerState: narrow worker_state_json write, throttle, no event/audit/probe changes, old-worker tolerance, reset clears", async () => {
    const rt = makeRuntime("t3b-worker-cache");
    try {
      const { engine, dir } = rt;
      const node = expectOk(engine.createRuntimeNode({ name: "缓存驻点", host: "100.64.2.1", sshUser: "owner" }, "owner"), "create node");
      const probeAt = "2026-12-20T00:00:00.000Z";
      const probed = expectOk(engine.recordRuntimeNodeProbe(node.nodeId, {
        status: "ready",
        detail: "已就绪",
        workerState: {
          exists: true, alive: true, fresh: true, pid: 4321,
          heartbeatAt: probeAt, stale: false, version: "1.1.0", state: "idle",
          workspace: { count: 12, limit: 2000, overLimit: false, truncated: false, ignoredDirs: ["node_modules", "context"], checkedAt: probeAt },
          checkedAt: probeAt, source: "probe",
        },
        lastInitAt: "2026-12-19T00:00:00.000Z",
      }, "owner"), "seed probe with workerState");
      const evtProbe0 = eventCount(dir, "station.probe_recorded");
      const evtAll0 = countRows(dir, "SELECT count(*) AS n FROM sf_events");
      const audAll0 = countRows(dir, "SELECT count(*) AS n FROM sf_audit");

      // 1) Status snapshot: only the worker cache shape changes; probe fields/events/audit untouched.
      const hb1 = "2026-12-20T00:00:03.000Z";
      const res1 = engine.cacheRuntimeNodeWorkerState(node.nodeId, {
        exists: true, alive: true, fresh: true, stale: false, pid: 4321,
        heartbeatAt: hb1, version: "1.1.0", state: "running",
        workspace: { count: 12, limit: 2000, overLimit: false, truncated: false, ignoredDirs: ["node_modules", "context"], checkedAt: hb1 },
        checkedAt: "2026-12-20T00:00:03.000Z", source: "status",
      });
      const c1 = expectOk(res1, "cache worker state from status");
      eq(c1.workerState.state, "running");
      eq(c1.workerState.source, "status");
      eq(c1.workerState.heartbeatAt, hb1);
      eq(c1.workerState.checkedAt, "2026-12-20T00:00:03.000Z");
      eq(c1.workerState.version, "1.1.0");
      eq(c1.workerState.workspace.count, 12);
      eq(c1.lastProbeStatus, probed.lastProbeStatus, "cache write keeps lastProbeStatus");
      eq(c1.lastProbeDetail, probed.lastProbeDetail, "cache write keeps lastProbeDetail");
      eq(c1.lastProbeAt, probed.lastProbeAt, "cache write keeps lastProbeAt");
      eq(c1.lastInitAt, probed.lastInitAt, "cache write keeps lastInitAt");
      deep(res1.effects, [], "cache write returns no effects");
      eq(countRows(dir, "SELECT count(*) AS n FROM sf_events"), evtAll0, "cache write writes no events");
      eq(countRows(dir, "SELECT count(*) AS n FROM sf_audit"), audAll0, "cache write writes no audit");
      eq(eventCount(dir, "station.probe_recorded"), evtProbe0, "cache write writes no station.probe_recorded");

      // 2) Same heartbeatAt within 30s: throttled (no write, no updatedAt bump).
      const res2 = engine.cacheRuntimeNodeWorkerState(node.nodeId, {
        exists: true, alive: true, fresh: true, stale: false, pid: 4321,
        heartbeatAt: hb1, version: "1.1.0", state: "running",
        checkedAt: "2026-12-20T00:00:13.000Z", source: "status",
      });
      const c2 = expectOk(res2, "cache duplicate heartbeat inside throttle");
      eq(c2.workerState.checkedAt, "2026-12-20T00:00:03.000Z", "same heartbeatAt <30s keeps checkedAt (no write)");
      eq(c2.updatedAt, c1.updatedAt, "throttled call does not bump updatedAt");
      deep(res2.effects, [], "throttled call has no effects");

      // 3) Different heartbeatAt writes immediately.
      const hb3 = "2026-12-20T00:00:15.000Z";
      const res3 = engine.cacheRuntimeNodeWorkerState(node.nodeId, {
        exists: true, alive: true, fresh: true, stale: false, pid: 4321,
        heartbeatAt: hb3, version: "1.1.0", state: "idle",
        checkedAt: "2026-12-20T00:00:15.000Z", source: "status",
      });
      const c3 = expectOk(res3, "cache new heartbeat");
      eq(c3.workerState.heartbeatAt, hb3, "new heartbeatAt updates immediately");
      eq(c3.workerState.state, "idle");

      // 4) Old worker status without workspace summary must not erase the earlier summary.
      const hb4 = "2026-12-20T00:00:18.000Z";
      const res4 = engine.cacheRuntimeNodeWorkerState(node.nodeId, {
        exists: true, alive: true, fresh: true, stale: false, pid: 4321,
        heartbeatAt: hb4, version: "1.0.1", state: "idle",
        checkedAt: "2026-12-20T00:00:18.000Z", source: "status",
      });
      const c4 = expectOk(res4, "cache old worker without workspace");
      eq(c4.workerState.version, "1.0.1");
      ok(c4.workerState.workspace && typeof c4.workerState.workspace === "object", "old worker status keeps earlier workspace summary");
      eq(c4.workerState.workspace.count, 12);
      eq(c4.workerState.workspace.ignoredDirs.includes("context"), true, "previous ignoredDirs preserved");
      eq(c4.lastProbeStatus, probed.lastProbeStatus, "probe status still untouched after old-worker status");
      eq(c4.lastProbeAt, probed.lastProbeAt, "lastProbeAt still untouched");

      // 5) Invalid inputs rejected without any write.
      expectErr(engine.cacheRuntimeNodeWorkerState("stn_missing", { checkedAt: probeAt }), "RUNTIME_NODE_NOT_FOUND", "cache missing node");
      expectErr(engine.cacheRuntimeNodeWorkerState(node.nodeId, "bad"), "INVALID_WORKER_STATE_CACHE", "cache non-object rejected");
      expectErr(engine.cacheRuntimeNodeWorkerState(node.nodeId, { alive: "yes" }), "INVALID_WORKER_STATE_CACHE", "cache non-boolean alive rejected");
      expectErr(engine.cacheRuntimeNodeWorkerState(node.nodeId, { workspace: { count: "many" } }), "INVALID_WORKER_STATE_CACHE", "cache bad workspace rejected");
      const afterBad = expectOk(engine.getRuntimeNode(node.nodeId), "node after rejected cache writes");
      eq(afterBad.workerState.heartbeatAt, hb4, "rejected cache writes leave workerState unchanged");

      // 6) resetProbe (locating change) clears cached workerState; non-locating rename keeps it.
      const renamed = expectOk(engine.updateRuntimeNode(node.nodeId, { name: "缓存驻点改名" }, "owner"), "rename only");
      eq(renamed.workerState.heartbeatAt, hb4, "name-only update keeps cached workerState");
      const rehost = expectOk(engine.updateRuntimeNode(node.nodeId, { host: "100.64.2.9" }, "owner"), "rehost");
      eq(rehost.lastProbeStatus, "unknown");
      eq(rehost.lastProbeAt, null);
      deep(rehost.workerState, {}, "locating-field change clears cached worker_state_json");
    } finally {
      disposeRuntime(rt);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T4 — setMembershipRuntimeNode / project membership runtime scope invariants
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T4. setMembershipRuntimeNode bind/no-op/disabled/missing/inactive/null + membership fields + bot fields decoupled + remove clears binding", async () => {
    const rt = makeRuntime("t4");
    try {
      const { engine, dir } = rt;
      const base = seedBase(engine, "b");
      const nodeA = expectOk(engine.createRuntimeNode({ name: "T4驻点A", host: "100.64.1.1", sshUser: "owner" }, "owner"), "create node A");
      const nodeB = expectOk(engine.createRuntimeNode({ name: "T4驻点B", host: "100.64.1.2", sshUser: "owner" }, "owner"), "create node B");

      const detailBefore = expectOk(engine.getProjectDetail(base.projectKey), "getProjectDetail before bind");
      const memBefore = detailBefore.memberships.find((m) => m.membershipId === base.membershipId);
      ok(Boolean(memBefore), "seeded membership in project detail");
      eq(memBefore?.runtimeNodeId, null, "new membership runtimeNodeId null (local default)");
      eq(memBefore?.runtimeNodeName, null, "new membership runtimeNodeName null");
      eq(engine.getMembershipRuntimeNode(base.membershipId), null, "getMembershipRuntimeNode null default");
      eq(engine.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 0, "active membership count 0 before bind");
      const botBefore = expectOk(engine.getBotDetail(base.botId), "getBotDetail before");
      eq(botBefore.runtimeNodeId, null, "BotDetailView deprecated runtimeNodeId always null");
      eq(botBefore.runtimeNodeName, null, "BotDetailView deprecated runtimeNodeName always null");
      const versionRows0 = countRows(dir, "SELECT count(*) AS n FROM sf_bot_versions WHERE bot_id = ?", base.botId);
      const evtSet0 = eventCount(dir, "membership.runtime_node_changed");
      const audSet0 = auditCount(dir, "membership.runtime_node_changed");

      const setRes = engine.setMembershipRuntimeNode(base.membershipId, nodeA.nodeId, "owner");
      const set = expectOk(setRes, "bind membership to node A");
      eq(set.changed, true, "first bind changed=true");
      eq(set.previousNodeId, null, "previousNodeId null");
      eq(set.membership.membershipId, base.membershipId, "result membership id");
      eq(set.membership.runtimeNodeId, nodeA.nodeId, "bind returns membership.runtimeNodeId");
      eq(set.membership.runtimeNodeName, "T4驻点A", "bind returns membership.runtimeNodeName");
      eq(set.membership.botId, base.botId, "binding never changes membership botId");
      eq(set.membership.projectId, base.projectId, "binding never changes membership projectId");
      eq(set.membership.status, "active", "binding keeps membership active");

      eq(countRows(dir, "SELECT count(*) AS n FROM sf_bot_versions WHERE bot_id = ?", base.botId), versionRows0, "binding never inserts sf_bot_versions");
      eq(eventCount(dir, "membership.runtime_node_changed") - evtSet0, 1, "membership.runtime_node_changed event +1");
      eq(auditCount(dir, "membership.runtime_node_changed") - audSet0, 1, "membership.runtime_node_changed audit +1");
      ok(hasEffect(setRes, "projects") && hasEffect(setRes, "stations") && hasEffect(setRes, "bots"), "setMembershipRuntimeNode effects projects + stations + bots");
      const setAudit = auditRow(dir, "membership.runtime_node_changed");
      eq(String(setAudit.actor_kind), "human", "audit actorKind human");
      eq(String(setAudit.actor_id), "owner", "audit actorId owner");
      eq(String(setAudit.on_behalf_of), "human:owner", "audit onBehalfOf human:owner");
      eq(String(setAudit.recorded_by), "panel:governance", "audit recordedBy panel:governance");
      eq(String(setAudit.decision), "allow", "audit decision allow");
      eq(String(setAudit.target_kind), "membership", "audit targetKind membership");
      eq(String(setAudit.target_id), base.membershipId, "audit targetId membershipId");
      eq(String(setAudit.action), "membership.runtime_node_changed", "audit action membership.runtime_node_changed");
      ok(Boolean(setAudit.event_id), "audit linked to event");
      const setEvt = eventRow(dir, "membership.runtime_node_changed");
      deep(JSON.parse(String(setEvt.actor)), { kind: "human", id: "owner" }, "event actor human owner");
      deep(JSON.parse(String(setEvt.subject)), { kind: "membership", id: base.membershipId }, "event subject membership/id");
      const setPayload = JSON.parse(String(setEvt.payload));
      eq(setPayload.membershipId, base.membershipId, "event payload membershipId");
      eq(setPayload.projectId, base.projectId, "event payload projectId");
      eq(setPayload.botId, base.botId, "event payload botId");
      eq(setPayload.previousNodeId, null, "event payload previousNodeId null");
      eq(setPayload.runtimeNodeId, nodeA.nodeId, "event payload runtimeNodeId");
      const setRefs = JSON.parse(String(setEvt.refs));
      for (const [kind, id] of [["membership", base.membershipId], ["project", base.projectId], ["bot", base.botId], ["runtime_node", nodeA.nodeId]]) {
        ok(setRefs.some((r) => r.kind === kind && r.id === id), `event refs include ${kind}:${id}`);
      }

      eq(engine.getMembershipRuntimeNode(base.membershipId), nodeA.nodeId, "engine.getMembershipRuntimeNode returns node A");
      eq(engine.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 1, "active membership count 1 for node A");
      const detailAfter = expectOk(engine.getProjectDetail(base.projectKey), "getProjectDetail after bind");
      const memAfter = detailAfter.memberships.find((m) => m.membershipId === base.membershipId);
      eq(memAfter?.runtimeNodeId, nodeA.nodeId, "getProjectDetail membership runtimeNodeId");
      eq(memAfter?.runtimeNodeName, "T4驻点A", "getProjectDetail membership runtimeNodeName");
      const listedMems = expectOk(engine.listProjectMemberships(base.projectId), "listProjectMemberships after bind");
      eq(listedMems.find((m) => m.membershipId === base.membershipId)?.runtimeNodeName, "T4驻点A", "listProjectMemberships includes runtimeNodeName");
      const botAfter = expectOk(engine.getBotDetail(base.botId), "getBotDetail after bind");
      eq(botAfter.runtimeNodeId, null, "BOT detail does not expose membership runtime binding");
      eq(botAfter.runtimeNodeName, null, "BOT detail runtimeNodeName stays null");

      // Keep a single observer connection: data_version also catches commits outside the target rows.
      withRawDb(dir, (db) => {
        const snapshot = () => ({
          membership: db.prepare("SELECT * FROM sf_project_memberships WHERE membership_id = ?").get(base.membershipId),
          events: db.prepare("SELECT * FROM sf_events ORDER BY seq").all(),
          audits: db.prepare("SELECT * FROM sf_audit ORDER BY audit_id").all(),
          dataVersion: db.prepare("PRAGMA data_version").get().data_version,
        });
        const before = snapshot();
        eq(before.membership.runtime_node_id, nodeA.nodeId, "persisted node before no-op");
        eq(before.membership.binding_epoch, set.bindingEpoch, "persisted epoch after initial bind");
        const noopRes = engine.setMembershipRuntimeNode(base.membershipId, nodeA.nodeId, "owner");
        const noop = expectOk(noopRes, "same-value bind is no-op");
        eq(noop.changed, false, "same-value bind changed=false");
        eq(noop.previousNodeId, nodeA.nodeId, "same-value bind previousNodeId nodeA");
        eq(noop.membership.runtimeNodeId, nodeA.nodeId, "same-value bind returns unchanged node");
        eq(noop.bindingEpoch, before.membership.binding_epoch, "same-value bind returns unchanged epoch");
        deep(noopRes.effects, [
          { kind: "refresh_panel", scope: "projects" },
          { kind: "refresh_panel", scope: "stations" },
          { kind: "refresh_panel", scope: "bots" },
        ], "same-value bind returns only the three panel refresh hints");
        deep(snapshot(), before, "same-value bind changes no persisted data, epoch, event or audit");
      });

      expectErr(engine.setMembershipRuntimeNode(base.membershipId, "stn_missing", "owner"), "RUNTIME_NODE_NOT_FOUND", "bind missing node");
      expectThrow("raw UPDATE membership runtime to missing node rejected by FK", () => withRawDb(dir, (db) => db.prepare("UPDATE sf_project_memberships SET runtime_node_id = 'stn_missing' WHERE membership_id = ?").run(base.membershipId)));
      expectOk(engine.updateRuntimeNode(nodeB.nodeId, { enabled: false }, "owner"), "disable node B");
      expectErr(engine.setMembershipRuntimeNode(base.membershipId, nodeB.nodeId, "owner"), "RUNTIME_NODE_DISABLED", "bind disabled node refused");
      eq(engine.getMembershipRuntimeNode(base.membershipId), nodeA.nodeId, "binding unchanged after refused attempts");
      expectErr(engine.setMembershipRuntimeNode(base.membershipId, "", "owner"), "INVALID_RUNTIME_NODE_ID", "empty string node id rejected");
      expectErr(engine.setMembershipRuntimeNode(base.membershipId, undefined, "owner"), "INVALID_RUNTIME_NODE_ID", "undefined node id rejected");
      expectErr(engine.setMembershipRuntimeNode("pmb_missing", nodeA.nodeId, "owner"), "MEMBERSHIP_NOT_FOUND", "bind missing membership");
      expectErr(engine.setMembershipRuntimeNode("", nodeA.nodeId, "owner"), "MEMBERSHIP_NOT_FOUND", "bind empty membership");
      expectThrow("raw DELETE of binding node refused by FK RESTRICT", () => withRawDb(dir, (db) => db.prepare("DELETE FROM sf_runtime_nodes WHERE node_id = ?").run(nodeA.nodeId)));
      expectErr(engine.deleteRuntimeNode(nodeA.nodeId, "owner"), "RUNTIME_NODE_IN_USE", "delete node A while active membership bound refused");
      const delMsg = engine.deleteRuntimeNode(nodeA.nodeId, "owner");
      ok(String(delMsg.message || "").includes("项目成员会话") && String(delMsg.message || "").includes("项目管理"), "RUNTIME_NODE_IN_USE message directs to project 项目管理 → 运行位置");

      // renameBot / updateBotVersion do not touch membership-scoped runtime location
      const renamed = expectOk(engine.renameBot(base.botId, "T4改名后的BOT", "owner"), "renameBot with remote membership binding");
      eq(renamed.bot.name, "T4改名后的BOT", "renameBot changed name");
      eq(renamed.bot.runtimeNodeId, null, "renameBot cannot expose BOT runtime binding");
      eq(renamed.bot.activeVersion, botBefore.activeVersion, "renameBot still does not bump version");
      const versioned = expectOk(engine.updateBotVersion(base.botId, { whenText: "远端新版本条件" }, "owner"), "updateBotVersion with remote membership binding");
      eq(versioned.activeVersion, botBefore.activeVersion + 1, "updateBotVersion bumps activeVersion by 1");
      eq(versioned.name, "T4改名后的BOT", "updateBotVersion keeps renamed name");
      eq(versioned.runtimeNodeId, null, "updateBotVersion BOT runtime fields stay null");
      eq(engine.getMembershipRuntimeNode(base.membershipId), nodeA.nodeId, "membership binding survives bot rename/version changes");
      eq(expectOk(engine.getProjectDetail(base.projectKey), "detail after bot rename").memberships.find((m) => m.membershipId === base.membershipId)?.runtimeNodeName, "T4驻点A", "membership view still resolves runtimeNodeName");

      // reset to local null
      const evtReset0 = eventCount(dir, "membership.runtime_node_changed");
      const resetRes = engine.setMembershipRuntimeNode(base.membershipId, null, "owner");
      const reset = expectOk(resetRes, "reset membership runtime to local (null)");
      eq(reset.changed, true, "reset changed=true");
      eq(reset.previousNodeId, nodeA.nodeId, "reset previousNodeId nodeA");
      eq(reset.membership.runtimeNodeId, null, "reset runtimeNodeId null");
      eq(reset.membership.runtimeNodeName, null, "reset runtimeNodeName null");
      eq(engine.getMembershipRuntimeNode(base.membershipId), null, "getMembershipRuntimeNode null after reset");
      eq(engine.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 0, "active membership count 0 after reset");
      eq(eventCount(dir, "membership.runtime_node_changed") - evtReset0, 1, "reset wrote one membership.runtime_node_changed event");
      eq(engine.getMembershipRuntimeNode("pmb_missing"), null, "getMembershipRuntimeNode unknown membership returns null");
      eq(engine.getMembershipRuntimeNode(""), null, "getMembershipRuntimeNode empty id returns null");
      deep(expectOk(engine.deleteRuntimeNode(nodeA.nodeId, "owner"), "delete node A after membership reset"), { deleted: true, nodeId: nodeA.nodeId }, "unbound node A deletable");

      // inactive membership cannot bind; removing membership clears an existing binding
      const nodeC = expectOk(engine.createRuntimeNode({ name: "T4驻点C", host: "100.64.1.3", sshUser: "owner" }, "owner"), "create node C");
      expectOk(engine.setMembershipRuntimeNode(base.membershipId, nodeC.nodeId, "owner"), "bind node C before removal");
      const removed = expectOk(engine.removeProjectMembership(base.projectKey, base.membershipId, "owner"), "remove membership");
      eq(removed.removed, true, "removeProjectMembership returned success");
      const memInactive = expectOk(engine.getProjectDetail(base.projectKey), "detail after removal").memberships.find((m) => m.membershipId === base.membershipId);
      eq(memInactive, undefined, "removed membership no longer active in detail");
      eq(engine.getMembershipRuntimeNode(base.membershipId), null, "removed membership runtime binding cleared");
      eq(engine.countActiveMembershipsForRuntimeNode(nodeC.nodeId), 0, "removed membership no longer counted");
      const inactiveRow = withRawDb(dir, (db) => db.prepare("SELECT status, runtime_node_id FROM sf_project_memberships WHERE membership_id = ?").get(base.membershipId));
      eq(String(inactiveRow.status), "inactive", "removed membership marked inactive");
      eq(inactiveRow.runtime_node_id ?? null, null, "inactive membership runtime_node_id cleared to NULL");
      expectErr(engine.setMembershipRuntimeNode(base.membershipId, nodeC.nodeId, "owner"), "MEMBERSHIP_INACTIVE", "inactive membership cannot be bound");
      deep(expectOk(engine.deleteRuntimeNode(nodeC.nodeId, "owner"), "delete node C after membership removal"), { deleted: true, nodeId: nodeC.nodeId }, "node C deletable after removing membership");
    } finally {
      disposeRuntime(rt);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T5 — createStationTaskIfAbsent idempotency + state machine
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T5. station task get-or-create idempotency + create-if-absent row identity + legal/illegal transitions", async () => {
    const rt = makeRuntime("t5");
    try {
      const { engine, dir } = rt;
      const base = seedBase(engine, "c");
      const node = expectOk(engine.createRuntimeNode({ name: "T5驻点", host: "100.64.2.1", sshUser: "owner" }, "owner"), "create node T5");
      const msg1 = postSourceMessage(engine, base.roomId, "T5 原始任务消息 1");
      const msgBad = postSourceMessage(engine, base.roomId, "T5 用于坏输入验证的消息");
      eq(Number(engine.listStationTasks().data?.length ?? 0), 0, "fresh DB has zero station tasks");

      // invalid inputs (no task created)
      expectErr(engine.createStationTaskIfAbsent(taskInput(base, "stn_missing", msgBad), "owner"), "RUNTIME_NODE_NOT_FOUND", "create task missing node");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), botId: "bot_missing" }, "owner"), "BOT_NOT_FOUND", "create task missing bot");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), membershipId: "pmb_missing" }, "owner"), "MEMBERSHIP_NOT_FOUND", "create task missing membership");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), roomMessageId: "msg_missing" }, "owner"), "STATION_ROOM_MESSAGE_NOT_FOUND", "create task missing source message");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), roomId: "rm_other" }, "owner"), "STATION_ROOM_MESSAGE_MISMATCH", "create task wrong room for source message");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), hopCount: 17 }, "owner"), "INVALID_STATION_TASK_HOP", "create task hop out of range");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), threadId: "" }, "owner"), "INVALID_STATION_TASK_INPUT", "create task empty threadId");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), promptText: 42 }, "owner"), "INVALID_STATION_TASK_INPUT", "create task non-string promptText");
      expectErr(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msgBad), payload: [] }, "owner"), "INVALID_STATION_TASK_PAYLOAD", "create task non-object payload");
      eq(Number(engine.listStationTasks().data?.length ?? 0), 0, "rejected task inputs created no rows");

      const evtEnq0 = eventCount(dir, "station.task.enqueued");
      const audEnq0 = auditCount(dir, "station.task.enqueued");
      const createRes = engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg1), "owner");
      const created = expectOk(createRes, "create station task");
      ok(created.created === true, "first create created=true");
      const task = created.task;
      ok(task.taskId.startsWith("stask_"), "task id has stask_ prefix");
      eq(task.nodeId, node.nodeId, "task nodeId");
      eq(task.nodeNameSnapshot, "T5驻点", "task nodeNameSnapshot");
      eq(task.nodeName, "T5驻点", "task nodeName resolved");
      eq(task.botId, base.botId, "task botId");
      eq(task.botNameSnapshot, base.botName, "task botNameSnapshot");
      eq(task.projectId, base.projectId, "task projectId");
      eq(task.roomId, base.roomId, "task roomId");
      eq(task.roomMessageId, msg1.messageId, "task roomMessageId");
      eq(task.membershipId, base.membershipId, "task membershipId stored (non-null active project seat)");
      eq(task.threadId, effectiveThreadId(msg1), "task threadId = effectiveThreadId (messageId fallback, never NULL)");
      eq(task.hopCount, 2, "task hopCount");
      eq(task.promptText, taskInput(base, node.nodeId, msg1).promptText, "task promptText snapshot");
      deep(task.payload, { test: true, nested: { a: 1 } }, "task payload snapshot");
      eq(task.status, "queued", "new task queued");
      eq(task.attempts, 0, "new task attempts 0");
      eq(task.errorCode, "", "new task errorCode empty");
      eq(task.errorDetail, "", "new task errorDetail empty");
      eq(task.lastError, "", "new task lastError empty");
      eq(task.resultText, "", "new task resultText empty");
      deep(task.resultJson, {}, "new task resultJson {}");
      deep(task.artifacts, [], "new task artifacts []");
      eq(task.sessionId, "", "new task sessionId empty");
      eq(task.replyMessageId, null, "new task replyMessageId null");
      ok(STRICT_ISO_RE.test(task.createdAt) && STRICT_ISO_RE.test(task.updatedAt), "task createdAt/updatedAt strict ISO");
      for (const k of ["submittedAt", "acceptedAt", "startedAt", "completedAt", "repliedAt", "ackedAt", "nextRetryAt"]) {
        eq(task[k], null, `new task ${k} null`);
      }
      ok(hasEffect(createRes, "projects") && hasEffect(createRes, "stations"), "createStationTaskIfAbsent returns projects+stations effects");
      eq(eventCount(dir, "station.task.enqueued") - evtEnq0, 1, "station.task.enqueued event +1");
      eq(auditCount(dir, "station.task.enqueued") - audEnq0, 1, "station.task.enqueued audit +1");
      eq(String(auditRow(dir, "station.task.enqueued").target_id), task.taskId, "enqueue audit targets task");
      const enqEvt = eventRow(dir, "station.task.enqueued");
      ok(!String(enqEvt.payload).includes("请远端在 workspace") && !String(enqEvt.payload).includes("nested"), "enqueued event payload omits prompt text / payload body");

      // replay: same row, created=false, no new events, no reset
      const replayRes = engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg1, { promptText: "不同的重放 prompt 不应覆盖" }), "owner");
      const replay = expectOk(replayRes, "replayed createStationTaskIfAbsent");
      eq(replay.created, false, "replay created=false");
      eq(replay.task.taskId, task.taskId, "replay returns same taskId");
      deep(replay.task, task, "replay returns identical task snapshot (no reset)");
      deep(replayRes.effects, [], "replay returns no effects");
      eq(eventCount(dir, "station.task.enqueued") - evtEnq0, 1, "replay wrote no extra enqueue event");
      eq(auditCount(dir, "station.task.enqueued") - audEnq0, 1, "replay wrote no extra enqueue audit");

      // raw duplicate (room_message_id, membership_id) rejected by UNIQUE
      const now = nowIso();
      expectThrow("raw duplicate (room_message_id, membership_id) rejected by UNIQUE", () =>
        withRawDb(dir, (db) => db.prepare(
          "INSERT INTO sf_station_tasks (task_id,node_id,bot_id,room_id,room_message_id,membership_id,thread_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run("stask_dup_t5", node.nodeId, base.botId, base.roomId, msg1.messageId, base.membershipId, msg1.messageId, now, now)));

      // ── state machine on task 1 (queued → submitted → running → completed) ──
      expectErr(engine.updateStationTaskState(task.taskId, { status: "replied" }, "relay"), "STATION_TASK_STATE_CONFLICT", "queued→replied rejected (must finalize via atomic reply)");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "bogus" }, "relay"), "INVALID_STATION_TASK_STATUS", "unknown status rejected");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "submitted", attempts: -1 }, "relay"), "INVALID_STATION_TASK_ATTEMPTS", "negative attempts rejected");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "submitted", resultJson: [] }, "relay"), "INVALID_STATION_TASK_RESULT_JSON", "non-object resultJson rejected");
      expectErr(engine.updateStationTaskState("stask_missing", { status: "submitted" }, "relay"), "STATION_TASK_NOT_FOUND", "update missing task");

      const evtState0 = eventCount(dir, "station.task.state_changed");
      const sub1 = expectOk(engine.updateStationTaskState(task.taskId, { status: "submitted" }, "relay"), "queued→submitted");
      eq(sub1.status, "submitted", "submitted status set");
      eq(sub1.attempts, 1, "submitted auto-increments attempts 0→1 when omitted");
      ok(STRICT_ISO_RE.test(String(sub1.submittedAt)), "submittedAt auto-stamped strict ISO");
      eq(sub1.startedAt, null, "no fabricated startedAt on submitted");
      eq(sub1.completedAt, null, "no fabricated completedAt on submitted");
      eq(eventCount(dir, "station.task.state_changed") - evtState0, 1, "state change event +1");
      const subAudit = auditRow(dir, "station.task.state_changed");
      eq(String(subAudit.target_id), task.taskId, "state audit targets task");
      eq(String(subAudit.actor_id), "relay", "state audit actor relay");
      eq(String(subAudit.reason), "station_task_queued_to_submitted", "state audit reason is concise status transition");
      eq(Number(eventCount(dir, "station.task.state_changed")), 1, "exactly one state_changed event so far");

      // replay of status update same status, no change: no new event, attempts unchanged
      const subNoopRes = engine.updateStationTaskState(task.taskId, { status: "submitted" }, "relay");
      expectOk(subNoopRes, "submitted again is no-op");
      deep(subNoopRes.effects, [], "no-op status update returns no effects");
      eq(eventCount(dir, "station.task.state_changed"), 1, "no-op submitted wrote no event");
      expectOk(engine.getStationTask(task.taskId), "get task after noop");
      eq(expectOk(engine.getStationTask(task.taskId), "read task").attempts, 1, "no-op submitted did not re-increment attempts");

      // after state advanced, get-or-create still returns existing row (even with different nodeId/payload) without reset
      const replayAfterSubmit = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg1, { payload: { changed: true } }), "owner"), "replay after state advanced");
      eq(replayAfterSubmit.created, false, "replay after state advanced created=false");
      eq(replayAfterSubmit.task.taskId, task.taskId, "replay after state advanced same taskId");
      eq(replayAfterSubmit.task.status, "submitted", "replay after state advanced preserves status");
      eq(replayAfterSubmit.task.attempts, 1, "replay after state advanced preserves attempts");
      eq(eventCount(dir, "station.task.enqueued") - evtEnq0, 1, "post-advance replay wrote no enqueue event");

      // skip-merge: submitted → running directly; backward accepted rejected
      const run = expectOk(engine.updateStationTaskState(task.taskId, { status: "running" }, "relay"), "submitted→running (skip merge)");
      eq(run.status, "running", "status running");
      ok(STRICT_ISO_RE.test(String(run.startedAt)), "running auto-stamped startedAt");
      eq(run.acceptedAt, null, "skipped accepted not fabricated");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "accepted" }, "relay"), "STATION_TASK_STATE_CONFLICT", "running→accepted backward rejected");
      eq(expectOk(engine.getStationTask(task.taskId), "read task").status, "running", "backward rejected leaves status running");
      // completed requires result honesty
      expectErr(engine.updateStationTaskState(task.taskId, { status: "completed" }, "relay"), "STATION_TASK_RESULT_EMPTY", "completed without result rejected");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "completed", resultText: "   ", artifacts: [] }, "relay"), "STATION_TASK_RESULT_EMPTY", "completed with whitespace-only result rejected");
      eq(expectOk(engine.getStationTask(task.taskId), "read task").status, "running", "result-empty rejection leaves status running");
      const completed = expectOk(engine.updateStationTaskState(task.taskId, { status: "completed", resultText: "远端结果 v1", resultJson: { ok: true } }, "relay"), "running→completed with result");
      eq(completed.status, "completed", "status completed");
      ok(STRICT_ISO_RE.test(String(completed.completedAt)), "completed auto-stamped completedAt");
      eq(completed.replyMessageId, null, "completed does not fabricate reply");
      eq(completed.repliedAt, null, "completed does not fabricate repliedAt");
      eq(completed.resultText, "远端结果 v1", "resultText stored");
      deep(completed.resultJson, { ok: true }, "resultJson stored");

      // replied via direct state update needs a real same-room same-BOT reply message & timestamps
      expectErr(engine.updateStationTaskState(task.taskId, { status: "replied", replyMessageId: null }, "relay"), "STATION_TASK_REPLY_REQUIRED", "replied without replyMessageId rejected");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "replied", replyMessageId: msg1.messageId, repliedAt: now }, "relay"), "STATION_TASK_REPLY_MISMATCH", "replied pointing at unowned/non-BOT message rejected");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "replied", replyMessageId: "msg_missing", repliedAt: now }, "relay"), "STATION_TASK_REPLY_NOT_FOUND", "replied pointing at missing message rejected");
      eq(expectOk(engine.getStationTask(task.taskId), "read task").status, "completed", "rejected replied transitions leave status completed");
      // backward from completed rejected
      expectErr(engine.updateStationTaskState(task.taskId, { status: "running" }, "relay"), "STATION_TASK_STATE_CONFLICT", "completed→running backward rejected");
      eq(expectOk(engine.getStationTask(task.taskId), "read task").status, "completed", "backward rejected leaves status completed");

      // ── second task: queued → failed rules; terminal immutability; active list; filters ──
      const msg2 = postSourceMessage(engine, base.roomId, "T5 原始任务消息 2");
      const task2 = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg2), "owner"), "create task 2").task;
      eq(task2.status, "queued", "task 2 queued");
      expectErr(engine.updateStationTaskState(task2.taskId, { status: "failed" }, "relay"), "STATION_TASK_ERROR_CODE_REQUIRED", "failed without errorCode rejected");
      expectErr(engine.updateStationTaskState(task2.taskId, { status: "failed", errorCode: "  " }, "relay"), "STATION_TASK_ERROR_CODE_REQUIRED", "failed with blank errorCode rejected");
      const failed = expectOk(engine.updateStationTaskState(task2.taskId, { status: "failed", errorCode: "WORKER_TIMEOUT", errorDetail: "exceeded wall clock" }, "relay"), "queued→failed with errorCode");
      eq(failed.status, "failed", "task 2 failed");
      eq(failed.errorCode, "WORKER_TIMEOUT", "errorCode stored");
      eq(failed.errorDetail, "exceeded wall clock", "errorDetail stored");
      eq(failed.lastError, "exceeded wall clock", "lastError auto-filled from detail");
      ok(STRICT_ISO_RE.test(String(failed.completedAt)), "failed auto-stamped completedAt");
      eq(failed.resultText, "", "failed does not fake result");
      eq(failed.replyMessageId, null, "failed does not fake reply");
      expectErr(engine.updateStationTaskState(task2.taskId, { status: "running" }, "relay"), "STATION_TASK_STATE_CONFLICT", "failed→running terminal regression rejected");
      expectErr(engine.updateStationTaskState(task2.taskId, { status: "queued" }, "relay"), "STATION_TASK_STATE_CONFLICT", "failed→queued terminal regression rejected");
      expectErr(engine.updateStationTaskState(task2.taskId, { errorCode: "LATE_OVERRIDE" }, "relay"), "STATION_TASK_STATE_CONFLICT", "failed terminal fields immutable (errorCode override rejected)");
      expectErr(engine.updateStationTaskState(task2.taskId, { resultText: "伪造成功" }, "relay"), "STATION_TASK_STATE_CONFLICT", "failed terminal result immutable");
      const ackedFailed = expectOk(engine.updateStationTaskState(task2.taskId, { ackedAt: nowIso() }, "relay"), "ack terminal failed task allowed");
      eq(ackedFailed.status, "failed", "acking failed task keeps status");
      ok(STRICT_ISO_RE.test(String(ackedFailed.ackedAt)), "ackedAt stored on failed task");
      eq(ackedFailed.errorCode, "WORKER_TIMEOUT", "acking failed task keeps errorCode");

      // list filters & ordering: task2 newer than task1; task1 completed (active), task2 failed (inactive)
      const listed = expectOk(engine.listStationTasks({ nodeId: node.nodeId }), "listStationTasks by node");
      eq(listed.length, 2, "two tasks for node");
      eq(listed[0].taskId, task2.taskId, "listStationTasks ordered created_at DESC (newest first)");
      eq(listed[1].taskId, task.taskId, "oldest task last");
      const limited = expectOk(engine.listStationTasks({ nodeId: node.nodeId, limit: 1 }), "listStationTasks limit 1");
      eq(limited.length, 1, "limit respected");
      eq(limited[0].taskId, task2.taskId, "limit returns newest");
      eq(expectOk(engine.listStationTasks({ nodeId: node.nodeId, limit: 0 }), "listStationTasks limit 0 clamped").length, 1, "limit 0 clamped to 1");
      eq(expectOk(engine.listStationTasks({ nodeId: node.nodeId, limit: 9999 }), "listStationTasks huge limit clamped").length, 2, "huge limit clamped (still 2 rows)");
      eq(expectOk(engine.listStationTasks({ nodeId: "stn_other" }), "listStationTasks other node").length, 0, "node filter excludes others");
      const activeListed = expectOk(engine.listStationTasks({ nodeId: node.nodeId, activeOnly: true }), "listStationTasks activeOnly");
      eq(activeListed.length, 1, "activeOnly excludes failed terminal");
      eq(activeListed[0].taskId, task.taskId, "activeOnly keeps non-terminal completed");
      const activeAll = expectOk(engine.listActiveStationTasks(), "listActiveStationTasks");
      eq(activeAll.length, 1, "listActiveStationTasks excludes failed terminal");
      eq(activeAll[0].taskId, task.taskId, "listActiveStationTasks includes completed (unreplied)");
      expectErr(engine.getStationTask("stask_missing"), "STATION_TASK_NOT_FOUND", "getStationTask missing");

      // further legal jumps: task3 queued → running directly then → completed; task4 submitted then failed
      const msg3 = postSourceMessage(engine, base.roomId, "T5 原始任务消息 3");
      const task3 = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg3), "owner"), "create task 3").task;
      const skipRun = expectOk(engine.updateStationTaskState(task3.taskId, { status: "running" }, "relay"), "queued→running skip jump allowed");
      eq(skipRun.status, "running", "task3 running via forward skip");
      eq(skipRun.attempts, 0, "skip jump did not fabricate submit attempts");
      eq(skipRun.submittedAt, null, "skip jump did not fabricate submittedAt");
      const skipDone = expectOk(engine.updateStationTaskState(task3.taskId, { status: "completed", resultText: "", artifacts: [{ relPath: "a.txt", sizeBytes: 1, sha256: "b".repeat(64), transferable: true }] }, "relay"), "completed via artifact-only allowed");
      eq(skipDone.status, "completed", "artifact-only completed accepted");
      eq(skipDone.resultText, "", "artifact-only completed keeps empty resultText");
      eq(skipDone.artifacts.length, 1, "artifact recorded");
      const msg4 = postSourceMessage(engine, base.roomId, "T5 原始任务消息 4");
      const task4 = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg4), "owner"), "create task 4").task;
      const sub4 = expectOk(engine.updateStationTaskState(task4.taskId, { status: "submitted" }, "relay"), "task4 submitted");
      eq(sub4.attempts, 1, "task4 attempts 1");
      const failed4 = expectOk(engine.updateStationTaskState(task4.taskId, { status: "failed", errorCode: "SUBMIT_FAILED" }, "relay"), "submitted→failed allowed");
      eq(failed4.status, "failed", "task4 failed from submitted");
      eq(failed4.errorCode, "SUBMIT_FAILED", "task4 errorCode");
      eq(failed4.attempts, 1, "task4 attempts preserved on failure");

      // updateStationTaskState effects include projects+stations for real changes
      const changeRes = engine.updateStationTaskState(task3.taskId, { sessionId: "remote-sess-1" }, "relay");
      expectOk(changeRes, "metadata-only update on nonterminal task");
      ok(hasEffect(changeRes, "projects") && hasEffect(changeRes, "stations"), "state update effects projects+stations");
      eq(expectOk(engine.getStationTask(task3.taskId), "read task3").sessionId, "remote-sess-1", "sessionId metadata update stored");

      // tasks are isolated across member sessions / bots: second BOT + membership on same msg1 → new task allowed
      const bot2 = expectOk(engine.createBot({ name: "任务BOT二", scopeKind: "org" }, "owner"), "create second bot");
      const mem2 = seedMemberForBot(engine, base, bot2, "t5-bot2");
      const other = expectOk(engine.createStationTaskIfAbsent({ ...taskInput(base, node.nodeId, msg1), botId: bot2.botId, membershipId: mem2.membershipId }, "owner"), "create task for other membership same message");
      eq(other.created, true, "same message for a different membership creates a distinct task");
      ok(other.task.taskId !== task.taskId, "distinct task id per membership");
      eq(other.task.botId, bot2.botId, "distinct task botId");
      eq(other.task.membershipId, mem2.membershipId, "distinct task membershipId");
    } finally {
      disposeRuntime(rt);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T6 — completeStationTaskWithReply atomicity / exactly-once reply / recovery
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T6. atomic completeStationTaskWithReply: one BOT reply, replay createdReply=false, rollback leaves no orphan, recovery, node history", async () => {
    const rt = makeRuntime("t6");
    try {
      const { engine, dir } = rt;
      const base = seedBase(engine, "d");
      const node = expectOk(engine.createRuntimeNode({ name: "T6驻点", host: "100.64.3.1", sshUser: "owner" }, "owner"), "create node T6");
      const msg1 = postSourceMessage(engine, base.roomId, "T6 原始任务消息 1");
      const task = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg1), "owner"), "create task for reply").task;

      // active task blocks node deletion (engine friendly guard)
      expectErr(engine.deleteRuntimeNode(node.nodeId, "owner"), "STATION_HAS_ACTIVE_TASKS", "delete node with active queued task refused");
      eq(Number(messageCount(dir)), 1, "only the source message exists before reply");
      eq(Number(eventCount(dir, "station.task.replied")), 0, "no replied event before reply");

      const before = messageCount(dir);
      const replyBody = "  已完成：workspace 新增 out.txt。  ";
      const resultMeta = {
        resultText: "已完成：workspace 新增 out.txt。",
        resultJson: { ok: true, lines: 1 },
        artifacts: [{ relPath: "out.txt", sizeBytes: 5, sha256: "a".repeat(64), transferable: true }],
        sessionId: "remote-session-1",
      };
      const completeRes = engine.completeStationTaskWithReply(
        task.taskId,
        { body: replyBody, actor: "伪造的human请求者", refs: ["rel-1"] },
        resultMeta,
      );
      const done = expectOk(completeRes, "completeStationTaskWithReply main path");
      const repliedTask = done.task;
      const reply = done.reply;
      eq(done.createdReply, true, "first completion createdReply=true");
      eq(repliedTask.taskId, task.taskId, "task returned");
      eq(repliedTask.status, "replied", "task status replied");
      ok(repliedTask.replyMessageId === reply.messageId, "task replyMessageId equals inserted reply id");
      ok(STRICT_ISO_RE.test(String(repliedTask.repliedAt)), "task repliedAt strict ISO");
      eq(repliedTask.completedAt, repliedTask.repliedAt, "task completedAt filled for completed→replied");
      eq(repliedTask.resultText, resultMeta.resultText, "resultText stored");
      deep(repliedTask.resultJson, { ok: true, lines: 1 }, "resultJson stored");
      deep(repliedTask.artifacts, resultMeta.artifacts, "artifacts stored");
      eq(repliedTask.sessionId, "remote-session-1", "sessionId stored");
      eq(repliedTask.attempts, 0, "attempts untouched by direct completion");
      ok(hasEffect(completeRes, "projects"), "completeStationTaskWithReply returns refresh_panel projects");
      eq(completeRes.effects.length, 1, "exactly one refresh effect (projects) returned");

      eq(reply.roomId, task.roomId, "reply roomId = task.room_id");
      eq(reply.botId, task.botId, "reply botId = task.bot_id");
      eq(reply.sessionUid, null, "reply sessionUid null (no local session)");
      eq(reply.actor, base.botName, "reply actor = current bot.name (caller actor ignored)");
      ok(reply.actor !== "伪造的human请求者", "reply actor is not the spoofed caller string");
      eq(reply.kind, "status", "reply kind status");
      eq(reply.body, replyBody.trim(), "reply body trimmed/stored verbatim");
      eq(reply.threadId, task.threadId, "reply threadId = task.thread_id (original effective thread)");
      eq(reply.hopCount, task.hopCount, "reply hopCount = task.hop_count");
      deep(reply.mentions, [], "reply mentions [] (no re-dispatch mentions)");
      eq(reply.deliveryStatus, "recorded", "reply deliveryStatus recorded");
      deep(reply.deliveryDetail, { senderOrigin: "bot", stationTaskId: task.taskId, stationNodeId: node.nodeId, remoteReply: true }, "reply deliveryDetail senderOrigin bot + stationTaskId/nodeId + remoteReply");
      deep(reply.refs, ["rel-1"], "reply refs stored");
      deep(reply.attachments, [], "reply has no attachments");
      eq(reply.botName, base.botName, "reply botName resolves to bot.name");

      // raw DB evidence
      const replyRow = withRawDb(dir, (db) => db.prepare("SELECT * FROM sf_room_messages WHERE message_id = ?").get(reply.messageId));
      eq(String(replyRow.session_uid ?? "NULL"), "NULL", "DB reply session_uid NULL");
      eq(String(replyRow.bot_id), task.botId, "DB reply bot_id");
      eq(String(replyRow.actor), base.botName, "DB reply actor bot.name");
      eq(String(replyRow.kind), "status", "DB reply kind status");
      eq(String(replyRow.body), replyBody.trim(), "DB reply body");
      eq(String(replyRow.thread_id), task.threadId, "DB reply thread_id");
      eq(Number(replyRow.hop_count), 2, "DB reply hop_count");
      eq(String(replyRow.mentions_json), "[]", "DB reply mentions_json []");
      eq(String(replyRow.delivery_status), "recorded", "DB reply delivery_status recorded");
      deep(JSON.parse(String(replyRow.delivery_detail_json)), { senderOrigin: "bot", stationTaskId: task.taskId, stationNodeId: node.nodeId, remoteReply: true }, "DB reply delivery_detail_json");
      deep(JSON.parse(String(replyRow.refs_json)), ["rel-1"], "DB reply refs_json");
      const taskRow = withRawDb(dir, (db) => db.prepare("SELECT status, reply_message_id, replied_at, completed_at, result_text, result_json, artifacts_json, session_id FROM sf_station_tasks WHERE task_id = ?").get(task.taskId));
      eq(String(taskRow.status), "replied", "DB task status replied");
      eq(String(taskRow.reply_message_id), reply.messageId, "DB task reply_message_id");
      eq(String(taskRow.replied_at), repliedTask.repliedAt, "DB task replied_at");
      eq(String(taskRow.result_text), resultMeta.resultText, "DB task result_text");
      eq(String(taskRow.session_id), "remote-session-1", "DB task session_id");
      deep(JSON.parse(String(taskRow.artifacts_json)), resultMeta.artifacts, "DB task artifacts_json");

      eq(Number(messageCount(dir)), before + 1, "exactly one new room message inserted");
      eq(Number(countRows(dir, "SELECT count(*) AS n FROM sf_room_messages WHERE body = ?", replyBody.trim())), 1, "reply body exists exactly once");
      eq(Number(countRows(dir, "SELECT count(*) AS n FROM sf_room_messages WHERE bot_id = ? AND thread_id = ?", task.botId, task.threadId)), 1, "exactly one BOT reply in the original thread");
      eq(Number(eventCount(dir, "station.task.replied")), 1, "one station.task.replied event");
      eq(Number(auditCount(dir, "station.task.replied")), 1, "one station.task.replied audit");
      const repEvt = eventRow(dir, "station.task.replied");
      deep(JSON.parse(String(repEvt.actor)), { kind: "bot", id: task.botId }, "replied event actor is the bot (never a human)");
      ok(!String(repEvt.payload).includes("已完成") && !String(repEvt.payload).includes("out.txt"), "replied event payload omits reply/result text");
      ok(String(repEvt.payload).includes(reply.messageId), "replied event payload records replyMessageId");
      const repAudit = auditRow(dir, "station.task.replied");
      eq(String(repAudit.actor_kind), "bot", "replied audit actor_kind bot");
      eq(String(repAudit.actor_id), task.botId, "replied audit actor_id = task bot");
      eq(repAudit.on_behalf_of ?? null, null, "replied audit on_behalf_of null (not a human signature)");
      eq(String(repAudit.recorded_by), "domain:station_task_reply", "replied audit recorded_by");
      eq(String(repAudit.decision), "allow", "replied audit decision allow");
      eq(String(repAudit.reason), "remote_station_reply_recorded", "replied audit reason concise/no body");
      ok(!String(repAudit.reason).includes("已完成"), "audit reason does not contain reply body");
      ok(Boolean(repAudit.event_id) && Boolean(repAudit.trace_id), "replied audit links event + trace");
      eq(controlDbInfo(dir).fkErrors, 0, "foreign_key_check clean after reply");
      eq(controlDbInfo(dir).integrity, "ok", "integrity_check ok after reply");

      // replay same call: createdReply=false, no duplicate message/event/audit, original reply body wins
      const evtRepliedCount1 = eventCount(dir, "station.task.replied");
      const auditRepliedCount1 = auditCount(dir, "station.task.replied");
      const replayed = engine.completeStationTaskWithReply(task.taskId, { body: replyBody, actor: "another" }, resultMeta);
      const replayedData = expectOk(replayed, "replay completeStationTaskWithReply");
      eq(replayedData.createdReply, false, "replay createdReply=false");
      eq(replayedData.reply.messageId, reply.messageId, "replay returns existing reply id");
      eq(replayedData.reply.body, replyBody.trim(), "replay returns existing reply body");
      eq(replayedData.task.status, "replied", "replay task still replied");
      eq(replayedData.task.repliedAt, repliedTask.repliedAt, "replay task repliedAt unchanged");
      eq(replayedData.task.resultText, resultMeta.resultText, "replay task resultText unchanged");
      eq(Number(messageCount(dir)), before + 1, "replay inserted zero new messages");
      eq(Number(eventCount(dir, "station.task.replied")), evtRepliedCount1, "replay wrote zero new replied events");
      eq(Number(auditCount(dir, "station.task.replied")), auditRepliedCount1, "replay wrote zero new replied audits");
      ok(hasEffect(replayed, "projects"), "replay still flushes refresh_panel projects");

      // replay with a different body must not insert a second message or overwrite the reply
      const replayedDiff = engine.completeStationTaskWithReply(task.taskId, { body: "重复的第二个回复不应出现" });
      const replayedDiffData = expectOk(replayedDiff, "replay with different body");
      eq(replayedDiffData.createdReply, false, "differing replay createdReply=false");
      eq(replayedDiffData.reply.messageId, reply.messageId, "differing replay returns original reply id");
      eq(replayedDiffData.reply.body, replyBody.trim(), "differing replay returns original body");
      eq(Number(messageCount(dir)), before + 1, "differing replay inserted zero messages");
      eq(Number(countRows(dir, "SELECT count(*) AS n FROM sf_room_messages WHERE body LIKE ?", "%第二个回复%")), 0, "differing body never persisted");

      // ── atomic rollback: failure inside task UPDATE after the reply INSERT rolls back the reply ──
      const msg2 = postSourceMessage(engine, base.roomId, "T6 原始任务消息 2 (rollback)");
      const task2 = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg2), "owner"), "create rollback task").task;
      const beforeRollback = messageCount(dir);
      const evtBeforeRollback = eventCount(dir, "station.task.replied");
      const circular = { ok: true };
      circular.self = circular;
      const bad = engine.completeStationTaskWithReply(task2.taskId, { body: "不应留下任何回复" }, { resultText: "x", resultJson: circular });
      ok(bad.ok === false, "circular resultJson makes task UPDATE fail → ok=false");
      eq(bad.code, "STATION_TASK_REPLY_FAILED", "failure surfaced as STATION_TASK_REPLY_FAILED");
      eq(Number(messageCount(dir)), beforeRollback, "rolled back reply INSERT (no orphan message)");
      eq(Number(countRows(dir, "SELECT count(*) AS n FROM sf_room_messages WHERE body = ?", "不应留下任何回复")), 0, "rolled back reply body absent");
      const task2After = expectOk(engine.getStationTask(task2.taskId), "read task2 after rollback");
      eq(task2After.status, "queued", "task2 still queued after rollback");
      eq(task2After.replyMessageId, null, "task2 replyMessageId still null after rollback");
      eq(task2After.repliedAt, null, "task2 repliedAt still null after rollback");
      eq(Number(eventCount(dir, "station.task.replied")), Number(evtBeforeRollback), "rollback wrote no station.task.replied event");
      eq(Number(auditCount(dir, "station.task.replied")), Number(auditRepliedCount1), "rollback wrote no station.task.replied audit");

      // empty body rejected before any write; state unchanged
      expectErr(engine.completeStationTaskWithReply(task2.taskId, { body: "   " }), "STATION_TASK_REPLY_EMPTY", "empty reply body rejected");
      eq(expectOk(engine.getStationTask(task2.taskId), "read task2").status, "queued", "empty-body rejection leaves task queued");
      eq(Number(messageCount(dir)), beforeRollback, "empty-body rejection inserted no message");

      // failed task can never receive a BOT reply
      expectOk(engine.updateStationTaskState(task2.taskId, { status: "failed", errorCode: "WORKER_TIMEOUT", errorDetail: "timed out" }, "relay"), "fail task2");
      expectErr(engine.completeStationTaskWithReply(task2.taskId, { body: "失败后不应回复" }, { resultText: "x" }), "STATION_TASK_STATE_CONFLICT", "complete failed task rejected");
      eq(Number(messageCount(dir)), beforeRollback, "failed task reply inserted no message");
      eq(expectOk(engine.getStationTask(task2.taskId), "read task2 failed").replyMessageId, null, "failed task replyMessageId remains null");

      // ── completed recovery: task already has stored result → reply without resultMeta reuses it ──
      const msg3 = postSourceMessage(engine, base.roomId, "T6 原始任务消息 3 (recovery)");
      const task3 = expectOk(engine.createStationTaskIfAbsent(taskInput(base, node.nodeId, msg3), "owner"), "create recovery task").task;
      expectOk(engine.updateStationTaskState(task3.taskId, { status: "submitted" }, "relay"), "task3 submitted");
      expectOk(engine.updateStationTaskState(task3.taskId, { status: "running" }, "relay"), "task3 running");
      const task3Completed = expectOk(engine.updateStationTaskState(task3.taskId, { status: "completed", resultText: "预收集结果", sessionId: "remote-session-3" }, "relay"), "task3 completed with result");
      const beforeRecovery = messageCount(dir);
      const recoveredRes = engine.completeStationTaskWithReply(task3.taskId, { body: "恢复后的回复" });
      const recovered = expectOk(recoveredRes, "recover completed task without resultMeta");
      eq(recovered.createdReply, true, "recovery inserted the missing reply");
      eq(recovered.task.status, "replied", "recovery task replied");
      eq(recovered.task.resultText, "预收集结果", "recovery reuses stored resultText");
      eq(recovered.task.sessionId, "remote-session-3", "recovery reuses stored sessionId");
      eq(recovered.task.completedAt, task3Completed.completedAt, "recovery keeps prior completedAt");
      ok(STRICT_ISO_RE.test(String(recovered.task.repliedAt)), "recovery stamped repliedAt");
      eq(recovered.reply.body, "恢复后的回复", "recovery reply body");
      eq(recovered.reply.threadId, task3.threadId, "recovery reply in original thread");
      eq(Number(messageCount(dir)), beforeRecovery + 1, "recovery inserted exactly one reply");

      // ── ACK semantics after replied + terminal immutability + history survives node deletion ──
      const activeWithUnacked = expectOk(engine.listActiveStationTasks(), "listActiveStationTasks before ACK");
      ok(activeWithUnacked.some((t) => t.taskId === task.taskId), "replied but unacked task stays in active list");
      ok(activeWithUnacked.some((t) => t.taskId === task2.taskId), "failed but unacked task stays in active list");
      const acked = expectOk(engine.updateStationTaskState(task.taskId, { ackedAt: nowIso() }, "station-relay"), "record ackedAt on replied task");
      eq(acked.status, "replied", "ACK keeps replied status");
      ok(STRICT_ISO_RE.test(String(acked.ackedAt)), "ackedAt stored");
      expectErr(engine.updateStationTaskState(task.taskId, { resultText: "篡改终态结果" }, "relay"), "STATION_TASK_STATE_CONFLICT", "replied terminal result immutable");
      expectErr(engine.updateStationTaskState(task.taskId, { status: "failed", errorCode: "LATE_FAILURE" }, "relay"), "STATION_TASK_STATE_CONFLICT", "replied→failed terminal regression rejected");
      eq(expectOk(engine.getStationTask(task.taskId), "read task1 after rejected terminal edits").resultText, resultMeta.resultText, "rejected terminal edits left result intact");
      const activeAfterAck = expectOk(engine.listActiveStationTasks(), "listActiveStationTasks after ACK");
      ok(!activeAfterAck.some((t) => t.taskId === task.taskId), "acked replied task leaves active list");
      const replayAfterAck = engine.completeStationTaskWithReply(task.taskId, { body: "ACK 后重放" });
      eq(expectOk(replayAfterAck, "replay after ACK").createdReply, false, "replay after ACK still createdReply=false");
      eq(Number(messageCount(dir)), beforeRecovery + 1, "replay after ACK inserted no new message");

      // node deletion is refused while any replied/failed task is still unacked (acked_at IS NULL).
      expectErr(engine.deleteRuntimeNode(node.nodeId, "owner"), "STATION_HAS_ACTIVE_TASKS", "delete refused while replied-unacked task3 exists");
      ok(activeAfterAck.some((t) => t.taskId === task3.taskId), "replied-unacked task3 remains active after task1 ACK");
      // task2 is failed and still unacked: must block deletion until acked.
      const task2BeforeAck = expectOk(engine.getStationTask(task2.taskId), "read task2 before ACK");
      eq(task2BeforeAck.status, "failed", "task2 failed");
      eq(task2BeforeAck.ackedAt, null, "task2 is failed-unacked before ACK");
      ok(activeAfterAck.some((t) => t.taskId === task2.taskId), "failed-unacked task2 remains active");
      expectErr(engine.deleteRuntimeNode(node.nodeId, "owner"), "STATION_HAS_ACTIVE_TASKS", "delete refused while failed-unacked task2 exists");
      expectOk(engine.updateStationTaskState(task3.taskId, { ackedAt: nowIso() }, "station-relay"), "ack replied task3");
      expectErr(engine.deleteRuntimeNode(node.nodeId, "owner"), "STATION_HAS_ACTIVE_TASKS", "delete still refused with only failed-unacked task2");
      expectOk(engine.updateStationTaskState(task2.taskId, { ackedAt: nowIso() }, "station-relay"), "ack failed task2");
      ok(!expectOk(engine.listActiveStationTasks(), "listActiveStationTasks after terminal ACKs").some((t) => t.taskId === task2.taskId || t.taskId === task3.taskId), "acked terminal tasks leave active list");
      // node deletion: only terminal tasks remain, all ACKed
      const delRes = engine.deleteRuntimeNode(node.nodeId, "owner");
      const deleted = expectOk(delRes, "delete node with only terminal history allowed");
      deep(deleted, { deleted: true, nodeId: node.nodeId }, "node delete result");
      const hist = expectOk(engine.getStationTask(task.taskId), "historical task readable after node delete");
      eq(hist.nodeId, null, "historical task node_id is SQL NULL after node delete (FK SET NULL)");
      eq(hist.nodeNameSnapshot, "T6驻点", "historical task nodeNameSnapshot preserved");
      eq(hist.nodeName, "T6驻点", "historical task nodeName resolves from snapshot after node deletion");
      eq(hist.status, "replied", "historical task status preserved");
      eq(hist.replyMessageId, reply.messageId, "historical task reply link preserved");
      const histRow = withRawDb(dir, (db) => db.prepare("SELECT node_id, typeof(node_id) AS t, node_name_snapshot FROM sf_station_tasks WHERE task_id = ?").get(task.taskId));
      eq(String(histRow.t), "null", "DB node_id typeof null after node delete");
      eq(String(histRow.node_name_snapshot), "T6驻点", "DB node_name_snapshot preserved");
      eq(Number(countRows(dir, "SELECT count(*) AS n FROM sf_station_tasks WHERE task_id = ?", task.taskId)), 1, "historical task row retained");
      const histReply = expectOk(engine.getRoomMessage(reply.messageId), "reply still readable after node delete");
      eq(histReply.messageId, reply.messageId, "reply message remains after node delete");
      eq(controlDbInfo(dir).fkErrors, 0, "foreign_key_check clean after node delete history retention");
    } finally {
      disposeRuntime(rt);
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════
  // T7 — narrow ports / tools proxy containment / attribution guard
  // ═══════════════════════════════════════════════════════════════════════════════════════════
  await test("T7. EngineForTools allowlist excludes every station method; tools proxy blocks station access; spoofed attribution rejected", async () => {
    const stationMethods = [
      "listRuntimeNodes",
      "getRuntimeNode",
      "createRuntimeNode",
      "updateRuntimeNode",
      "recordRuntimeNodeProbe",
      "deleteRuntimeNode",
      "setMembershipRuntimeNode",
      "getMembershipRuntimeNode",
      "countActiveMembershipsForRuntimeNode",
      "findStationTaskByRoomMembership",
      "createStationTaskIfAbsent",
      "getStationTask",
      "listStationTasks",
      "listActiveStationTasks",
      "updateStationTaskState",
      "completeStationTaskWithReply",
    ];
    for (const m of stationMethods) {
      ok(!ENGINE_FOR_TOOLS_METHODS.includes(m), `ENGINE_FOR_TOOLS_METHODS excludes station method ${m}`);
    }

    const rt = makeRuntime("t7");
    try {
      const { engine, dir } = rt;
      const proxy = createToolsEngineProxy(engine);
      eq(typeof proxy.listBots, "function", "tools proxy still exposes existing allowlisted read listBots");
      for (const m of stationMethods) {
        let err = null;
        try {
          // property access alone must throw through the proxy get trap
          const val = proxy[m];
          void val;
        } catch (e) {
          err = e;
        }
        ok(err !== null && /ENGINE_SCOPE_VIOLATION/.test(String(err && err.message)), `tools proxy blocks + reads station method ${m}`);
      }

      // data-layer attribution guard: non-human actor with a spoofed `human:` actor id is rejected
      const nodesBefore = Number(engine.listRuntimeNodes().data?.length ?? 0);
      const spoof = engine.createRuntimeNode(
        { name: "伪造归属驻点", host: "100.64.9.9", sshUser: "owner" },
        "owner",
        { attribution: { actorKind: "bot", actorId: "human:owner" } },
      );
      expectErr(spoof, "INVALID_ATTRIBUTION", "spoofed human: actor id on a bot actor rejected by attribution guard");
      eq(Number(engine.listRuntimeNodes().data?.length ?? 0), nodesBefore, "rejected attribution wrote no node");
      eq(auditCount(dir, "station.create"), 0, "rejected attribution wrote no station.create audit");
    } finally {
      disposeRuntime(rt);
    }
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  const totalMs = results.reduce((a, r) => a + r.ms, 0);
  for (const d of tempDirs) safeRm(d);
  console.log(`\n[verify-v32-remote-station-data] node=${process.version} tests=${passed}/${results.length} assertions=${assertionCount} time=${totalMs}ms`);
  if (failed > 0) {
    console.error(`FAIL ${failed}/${results.length}:`);
    for (const r of results.filter((x) => !x.ok)) console.error(`  - ${r.name}: ${r.err?.message ?? r.err}`);
    process.exitCode = 1;
  } else {
    console.log(`PASS ${passed}/${results.length}`);
  }
}

await main();
