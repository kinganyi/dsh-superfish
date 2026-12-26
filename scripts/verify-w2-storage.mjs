#!/usr/bin/env node
/**
 * Wave2 Y-01 + Y-02 storage verification (isolated synthetic fixtures only).
 *
 * Covers:
 *  - control 0018 index groups + real EXPLAIN plans (no full scan / temp B-tree on the hot paths);
 *  - memory 0009 mem_access retention: bounded batches, time window, hard row cap, rollup parity,
 *    atomic rollback, idempotent repeat, auto_vacuum=INCREMENTAL and EXPLAIN index use;
 *  - corpus 0005 guards and bounded cold-volume rolling (maxSegmentsPerVolume whole-session budget);
 *  - action-specific worker timeout + worker recycling after a timeout (fake hanging worker);
 *  - control 0019 adoption of sf_library_* / sf_companion_*: fresh schema, legacy v18 upgrade
 *    with real rows, FK/CHECK enforcement, orphan-link cleanup, identity/event preservation;
 *  - DB-Y1 malformed-JSON write guards for question tickets / admissions / corpus tool stats.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { checkMigrationFiles, expectedCounts, sqlTotal, versionTuple } from "./lib/migration-manifest-check.mjs";

const lib = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const { SqliteStorage, openSqlite, CorpusIngestClient } = lib;
const MIG_ROOT = join(PLUGIN_DIR, "lib", "migrations");
const NOW = "2026-12-19T12:00:00.000Z";
const OLD_TS = "2026-06-01T00:00:00.000Z";
const NEW_TS = "2026-12-15T00:00:00.000Z";

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS" });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL" });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}
function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-w2-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch { /* ignore */ }
}
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const scalar = (db, sql, ...p) => Object.values(db.prepare(sql).get(...p) ?? {})[0];
function planText(db, sql, params = []) {
  return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((r) => String(r.detail)).join(" | ");
}
function expectThrow(fn, regex, msg) {
  let caught = null;
  try { fn(); } catch (err) { caught = err; }
  assert.ok(caught, msg);
  if (regex) assert.match(String(caught.message ?? caught), regex, `${msg}: ${String(caught.message ?? caught)}`);
}

// ── T1: fresh migrations + adopted schemas + guards ───────────────────────────
await test(`W2-1 fresh migrations: ${versionTuple.join("/")}, ${sqlTotal} SQL files, adopted store schemas, index manifest`, () => {
  checkMigrationFiles(MIG_ROOT);
  const counts = {};
  for (const kind of ["control", "memory", "corpus"]) {
    counts[kind] = readdirSync(join(MIG_ROOT, kind)).filter((f) => /^\d+_.+\.sql$/.test(f)).length;
  }
  assert.deepEqual(counts, expectedCounts);
  assert.equal(counts.control + counts.memory + counts.corpus, sqlTotal, "migration files total");

  const dir = makeTempDir("fresh");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    const h = st.getMigrationHealth();
    assert.deepEqual([h.control.version, h.memory.version, h.corpus.version], versionTuple);
    assert.ok(h.control.ok && h.memory.ok && h.corpus.ok);
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_migrations").get().n, expectedCounts.control);
    assert.equal(st.memoryDb.prepare("SELECT count(*) AS n FROM mem_migrations").get().n, expectedCounts.memory);
    assert.equal(st.corpusDb.prepare("SELECT count(*) AS n FROM corpus_migrations").get().n, expectedCounts.corpus);

    const cdb = st.controlDb;
    const has = (name) => Boolean(cdb.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(name));
    for (const name of [
      "sf_library_items", "sf_library_projects", "sf_library_versions", "sf_library_events",
      "sf_delegations", "sf_delegation_wakeups", "sf_delegation_transitions", "sf_delegation_budgets", "sf_delegation_state",
      "sf_companion_profile", "sf_companion_threads", "sf_companion_messages", "sf_companion_records", "sf_companion_recall",
      "idx_sf_docs_project_status", "idx_sf_docs_project_kind_updated", "idx_sf_rooms_project_status",
      "idx_sf_attention_status_created", "idx_sf_attention_project_created", "idx_sf_attention_project_status",
      "idx_sf_policies_active_granted", "idx_sf_policies_revoked_effect_subject", "idx_sf_policies_active_order_expr",
      "idx_sf_station_tasks_created_desc", "idx_sf_station_tasks_project",
      "idx_sf_destructive_intents_phase_rec", "idx_sf_destructive_intents_recorded",
    ]) assert.ok(has(name), `required schema object missing: ${name}`);

    // The migration creates empty companion tables; the owner identity is minted only by the store.
    assert.equal(Number(scalar(cdb, "SELECT count(*) AS n FROM sf_companion_profile")), 0);
    // No constructor DDL remains: constructing a LibraryStore must not add/alter tables.
    assert.equal(cdb.prepare("PRAGMA foreign_key_list(sf_library_projects)").all().filter((r) => r.from === "project_id" && r.table === "sf_projects" && String(r.on_delete).toUpperCase() === "CASCADE").length, 1);
    const itemSql = String(cdb.prepare("SELECT sql FROM sqlite_master WHERE name='sf_library_items'").get().sql);
    assert.match(itemSql, /CHECK\s*\(\s*json_valid\s*\(\s*metadata\s*\)\s*\)/i);
    const verSql = String(cdb.prepare("SELECT sql FROM sqlite_master WHERE name='sf_library_versions'").get().sql);
    assert.match(verSql, /CHECK\s*\(\s*json_valid\s*\(\s*metadata\s*\)\s*\)/i);
    assert.ok(cdb.prepare("PRAGMA foreign_key_check").all().length === 0);
    assert.equal(String(scalar(cdb, "PRAGMA integrity_check")), "ok");
    assert.equal(Number(scalar(st.memoryDb, "SELECT count(*) AS n FROM sqlite_master WHERE name='idx_mem_access_ts'")), 1);
    assert.equal(Number(scalar(st.memoryDb, "SELECT count(*) AS n FROM sqlite_master WHERE name='mem_access_rollup'")), 1);
  } finally {
    try { st?.close(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

// ── T2: real EXPLAIN plans for the six hot index groups ───────────────────────
await test("W2-2 EXPLAIN plans consume 0018 indexes on the hot reads (no full scans; index-ordered reads avoid temp B-tree)", () => {
  const dir = makeTempDir("plans");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    const db = st.controlDb;
    db.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("p_plan", "plan", "Plan", "code", "active", NOW, NOW);
    for (let i = 0; i < 60; i += 1) {
      db.prepare("INSERT INTO sf_docs (doc_id,project_id,scope_kind,scope_id,path,title,kind,version,sha256,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(`doc_${i}`, "p_plan", "project", "plan", `docs/${i}`, `T${i}`, "draft", 1 + (i % 3), "a".repeat(64), i % 4 === 0 ? "removed" : "active", NOW, NOW);
      db.prepare("INSERT INTO sf_rooms (room_id,project_id,name,topic,status,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)")
        .run(`room_${i}`, "p_plan", `R${i}`, "", i % 3 === 0 ? "archived" : "active", "system", NOW, NOW);
      db.prepare("INSERT INTO sf_attention (attention_id,kind,target_kind,target_id,project_id,status,delivery_mode,dedup_key,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(`att_${i}`, "review", "human", "owner", i % 2 ? "p_plan" : null, i % 5 === 0 ? "open" : "acked", "immediate", `dk_${i}`, NOW);
      db.prepare("INSERT INTO sf_policies (policy_id,subject_kind,subject_id,capability,scope_kind,scope_id,effect,granted_at,revoked_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(`pol_${i}`, "bot", "b1", "memory.read", "project", "p_plan", "deny", NOW, i % 3 === 0 ? NOW : null);
      db.prepare("INSERT INTO sf_destructive_intents (intent_id,action,subject_kind,subject_id,token,phase,requested_by,recorded_at,settled_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(`int_${i}`, "memory.forget", "memory", `m${i}`, "t".repeat(32), i % 2 ? "pending" : "deleted", "owner", NOW, i % 2 ? null : NOW);
    }
    db.exec("ANALYZE;");
    const plans = {
      docsCount: [planText(db, "SELECT project_id, count(*) AS n FROM sf_docs WHERE project_id = ? AND status = 'active' GROUP BY project_id", ["p_plan"]), "idx_sf_docs_project_status"],
      docsList: [planText(db, "SELECT doc_id, title, path, version, kind FROM sf_docs WHERE status='active' AND project_id=? ORDER BY version DESC", ["p_plan"]), "idx_sf_docs_project_status_version"],
      roomSteering: [planText(db, "SELECT * FROM sf_rooms WHERE project_id = ? AND status = 'active' ORDER BY created_at ASC LIMIT 1", ["p_plan"]), "idx_sf_rooms_project_status"],
      attentionStatus: [planText(db, "SELECT * FROM sf_attention WHERE status = ? ORDER BY created_at DESC, attention_id DESC LIMIT ?", ["open", 50]), "idx_sf_attention_status_created_id"],
      attentionProject: [planText(db, "SELECT * FROM sf_attention WHERE project_id = ? ORDER BY created_at DESC, attention_id DESC LIMIT ?", ["p_plan", 50]), "idx_sf_attention_project_created_id"],
      policies: [planText(db, "SELECT * FROM sf_policies ORDER BY revoked_at IS NOT NULL ASC, granted_at DESC"), "idx_sf_policies_active_order_expr"],
      intentsPhase: [planText(db, "SELECT * FROM sf_destructive_intents WHERE phase = ? ORDER BY recorded_at DESC, intent_id DESC LIMIT ?", ["pending", 50]), "idx_sf_destructive_intents_phase_rec_id"],
      intentsAll: [planText(db, "SELECT * FROM sf_destructive_intents ORDER BY recorded_at DESC, intent_id DESC LIMIT ?", [50]), "idx_sf_destructive_intents_recorded_id"],
    };
    for (const [name, [plan, idx]] of Object.entries(plans)) {
      assert.match(plan, new RegExp(idx), `${name} must use ${idx}: ${plan}`);
      if (name !== "roomSteering") {
        assert.equal(/TEMP B-TREE/i.test(plan), false, `${name} must not sort in a temp B-tree: ${plan}`);
      } else {
        // The real steering-room query orders by a CASE over `name`; the index covers the
        // project/status filter, while SQLite still sorts the handful of matching rooms.
        assert.match(plan, /SEARCH sf_rooms USING INDEX/, plan);
      }
      assert.equal(/\bSCAN sf_(docs|rooms|attention|policies|destructive_intents)\b(?!\s+USING)/.test(plan), false, `${name} must not full-scan: ${plan}`);
    }
  } finally {
    try { st?.close(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

// ── T3: memory retention semantics ────────────────────────────────────────────
await test("W2-3 mem_access retention: 30d window, batch cap, rollup parity, resume/idempotence, hard row cap, vacuum, rollback", () => {
  const dir = makeTempDir("retention");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    const mdb = st.memoryDb;
    assert.match(planText(mdb, "SELECT rowid FROM mem_access WHERE ts < ? ORDER BY ts ASC LIMIT ?", [NOW, 100]), /idx_mem_access_ts/);
    assert.equal(/TEMP B-TREE/i.test(planText(mdb, "SELECT rowid FROM mem_access WHERE ts < ? ORDER BY ts ASC LIMIT ?", [NOW, 100])), false);

    const ins = mdb.prepare("INSERT INTO mem_access (access_id, entry_id, actor_kind, actor_id, session_uid, action, ts, trace_id, context_json) VALUES (?,?,?,?,?,?,?,?,?)");
    const oldGroups = new Set();
    for (let i = 0; i < 350; i += 1) {
      const ts = new Date(Date.parse("2026-10-01T00:00:00.000Z") + i * 3_600_000).toISOString();
      const entry = i % 2 ? "entry_a" : "entry_b";
      const session = i % 3 === 0 ? "" : "sess_1";
      const action = i % 5 === 0 ? "search_hit" : "inject";
      oldGroups.add(JSON.stringify([ts.slice(0, 10), entry, "bot", "bot_1", session, action]));
      ins.run(`old_${i}`, entry, "bot", "bot_1", session === "" ? null : session, action, ts, `trace_${i}`, "{}");
    }
    for (let i = 0; i < 60; i += 1) {
      const ts = new Date(Date.parse("2026-12-10T00:00:00.000Z") + i * 60_000).toISOString();
      ins.run(`recent_${i}`, "entry_a", "bot", "bot_1", "sess_2", "inject", ts, `trace_r${i}`, "{}");
    }
    const r1 = st.runMemoryAccessRetention({ now: NOW, retentionDays: 30, batchSize: 100, maxBatchesPerRun: 2, vacuum: false });
    assert.equal(r1.batches, 2);
    assert.equal(r1.deletedRows, 200);
    assert.equal(r1.rolledUpRows, 200);
    assert.equal(r1.remainingRows, 210);
    assert.equal(r1.remainingOldRows, 150);
    assert.equal(r1.oldRowsExhausted, false);
    assert.equal(r1.cappedByMaxRows, false);
    assert.equal(Number(scalar(mdb, "SELECT sum(access_count) AS n FROM mem_access_rollup")), 200);

    const r2 = st.runMemoryAccessRetention({ now: NOW, retentionDays: 30, batchSize: 100, maxBatchesPerRun: 10, vacuum: true });
    assert.equal(r2.deletedRows, 150);
    assert.equal(r2.remainingRows, 60);
    assert.equal(r2.remainingOldRows, 0);
    assert.equal(r2.oldRowsExhausted, true);
    assert.equal(r2.vacuumMode, "converted-incremental");
    assert.deepEqual([...new Set(mdb.prepare("SELECT access_id FROM mem_access").all().map((r) => String(r.access_id).slice(0, 4)))], ["rece"]);
    assert.equal(Number(scalar(mdb, "SELECT coalesce(sum(access_count),0) AS n FROM mem_access_rollup")), 350);
    assert.equal(Number(scalar(mdb, "SELECT coalesce(sum(access_count),0) AS n FROM mem_access_rollup WHERE entry_id='entry_b'")), 175);
    assert.equal(Number(scalar(mdb, "SELECT coalesce(sum(access_count),0) AS n FROM mem_access_rollup WHERE action='search_hit'")), 70, "every fifth access (i%5===0) is a search_hit");
    assert.equal(Number(scalar(mdb, "PRAGMA auto_vacuum")), 2);
    assert.equal(Number(scalar(mdb, "SELECT count(*) AS n FROM sqlite_master WHERE name='mem_access_rollup'")), 1);
    const stRow = mdb.prepare("SELECT * FROM mem_access_retention_state WHERE singleton=1").get();
    assert.equal(Number(stRow.batches_run), 4);
    assert.equal(Number(stRow.rows_rolled_up), 350);
    assert.equal(Number(stRow.rows_deleted), 350);
    assert.equal(stRow.policy_version, 1);

    const r3 = st.runMemoryAccessRetention({ now: NOW, retentionDays: 30, batchSize: 100, maxBatchesPerRun: 10, vacuum: true });
    assert.equal(r3.deletedRows, 0);
    assert.equal(r3.batches, 0);
    assert.equal(r3.vacuumMode, "none");
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access_rollup").get().n), oldGroups.size, "rollup groups are idempotent");

    // Hard row cap: all rows are within the 3650-day window, but maxRows=5 still bounds the table.
    const capRows = (mdb.prepare("SELECT count(*) AS n FROM mem_access").get().n);
    assert.equal(Number(capRows), 60);
    const r4 = st.runMemoryAccessRetention({ now: NOW, retentionDays: 3650, maxRows: 5, batchSize: 100, maxBatchesPerRun: 10, vacuum: false });
    assert.equal(r4.cappedByMaxRows, true);
    assert.equal(r4.remainingRows, 5);
    assert.equal(r4.deletedRows, 55);
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access WHERE access_id NOT LIKE 'recent_%'").get().n), 0);
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access WHERE access_id = 'recent_59'").get().n), 1, "cap keeps the newest rows");

    // Atomic rollback: a failing rollup write must leave the raw detail row and rollup untouched.
    ins.run("rollback_probe", "entry_rb", "bot", "bot_2", null, "inject", "2020-01-01T00:00:00.000Z", "trace_rb", "{}");
    const beforeCount = Number(mdb.prepare("SELECT count(*) AS n FROM mem_access").get().n);
    const beforeRollup = Number(mdb.prepare("SELECT count(*) AS n FROM mem_access_rollup").get().n);
    mdb.exec("CREATE TRIGGER w2_block_rollup BEFORE INSERT ON mem_access_rollup BEGIN SELECT RAISE(ABORT, 'blocked'); END;");
    expectThrow(() => st.runMemoryAccessRetention({ now: NOW, retentionDays: 30, batchSize: 100, maxBatchesPerRun: 2, vacuum: false }), /blocked/, "rollup failure must abort");
    mdb.exec("DROP TRIGGER w2_block_rollup;");
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access").get().n), beforeCount, "raw row survives rollback");
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access_rollup").get().n), beforeRollup, "rollup unchanged on rollback");
    assert.equal(Number(mdb.prepare("SELECT count(*) AS n FROM mem_access WHERE access_id='rollback_probe'").get().n), 1);
  } finally {
    try { st?.close(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

// ── T4: legacy v18 → v19 upgrade with real rows + fail-closed bad metadata ────
const OLD_LIBRARY = [
  "CREATE TABLE sf_library_items (id TEXT PRIMARY KEY, version INTEGER NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL, sealed TEXT, stamp TEXT, identity TEXT NOT NULL, CHECK ((kind='credential') = (sealed IS NOT NULL)));",
  "CREATE TABLE sf_library_projects (project_id TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE, PRIMARY KEY(project_id, item_id));",
  "CREATE INDEX sf_library_reverse ON sf_library_projects(item_id);",
  "CREATE TABLE sf_library_versions (item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE, version INTEGER NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(item_id, version));",
  "CREATE TABLE sf_library_events (item_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL);",
  "CREATE INDEX sf_library_reads ON sf_library_events(item_id, action, at DESC);",
];
const OLD_COMPANION = [
  "CREATE TABLE sf_companion_profile (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), schema_version INTEGER NOT NULL, id TEXT NOT NULL, created_at TEXT NOT NULL, model_ref TEXT NOT NULL DEFAULT '', quiet INTEGER NOT NULL DEFAULT 0 CHECK(quiet IN (0, 1)), allow_context INTEGER NOT NULL DEFAULT 0 CHECK(allow_context IN (0, 1)));",
  "CREATE TABLE sf_companion_threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);",
  "CREATE INDEX sf_companion_recent ON sf_companion_threads(updated_at DESC, id DESC);",
  "CREATE TABLE sf_companion_messages (seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, thread_id TEXT NOT NULL REFERENCES sf_companion_threads(id) ON DELETE CASCADE, request_id TEXT NOT NULL, request_hash TEXT, role TEXT NOT NULL CHECK(role IN ('user', 'assistant')), text TEXT NOT NULL, created_at TEXT NOT NULL, details TEXT CHECK(json_valid(details) OR details IS NULL), UNIQUE(request_id, role));",
  "CREATE INDEX sf_companion_messages_in_thread ON sf_companion_messages(thread_id, seq);",
  "CREATE TABLE sf_companion_records (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('memory', 'commitment', 'reflection', 'origin')), text TEXT NOT NULL, due_at TEXT, done INTEGER NOT NULL CHECK(done IN (0, 1)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, message_id TEXT REFERENCES sf_companion_messages(id) ON DELETE SET NULL, version INTEGER NOT NULL CHECK(version > 0), current INTEGER NOT NULL CHECK(current IN (0, 1)), UNIQUE(id, version), CHECK(kind = 'commitment' OR (done = 0 AND due_at IS NULL)));",
  "CREATE UNIQUE INDEX sf_companion_head ON sf_companion_records(id) WHERE current = 1;",
  "CREATE UNIQUE INDEX sf_companion_confirmation ON sf_companion_records(message_id) WHERE current = 1;",
  "CREATE INDEX sf_companion_sources ON sf_companion_records(message_id);",
  "CREATE INDEX sf_companion_latest ON sf_companion_records(seq DESC) WHERE current = 1;",
  "CREATE INDEX sf_companion_due ON sf_companion_records(due_at, seq) WHERE current = 1 AND kind = 'commitment' AND done = 0;",
  "CREATE VIRTUAL TABLE sf_companion_recall USING fts5(tokens, content='', contentless_delete=1, tokenize='unicode61 remove_diacritics 2');",
];

function buildLegacyV18(dir, { badMetadata = false } = {}) {
  const db = new DatabaseSync(join(dir, "control.sqlite"));
  try {
    db.exec("PRAGMA foreign_keys = OFF;");
    for (const f of readdirSync(join(MIG_ROOT, "control")).filter((x) => /^\d+_.+\.sql$/.test(x)).sort()) {
      const ver = Number.parseInt(f.split("_")[0], 10);
      if (ver > 18) continue;
      const sql = readFileSync(join(MIG_ROOT, "control", f), "utf8").replace(/\r\n/g, "\n");
      db.exec(sql);
      db.prepare("INSERT INTO sf_migrations (version,name,checksum,applied_at) VALUES (?,?,?,?)").run(ver, f, sha256(sql), NOW);
    }
    db.exec("PRAGMA user_version = 18;");
    db.prepare("INSERT INTO sf_projects (project_id,key,name,type,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("prj_legacy", "legacy", "Legacy project", "code", "active", NOW, NOW);
    for (const sql of [...OLD_LIBRARY, ...OLD_COMPANION]) db.exec(sql);
    const docMeta = JSON.stringify({ id: "lib_doc", kind: "document", title: "Legacy doc", links: [{ projectId: "prj_legacy", name: "Legacy project", shared: true, readers: [] }] });
    const credMeta = JSON.stringify({ id: "lib_cred", kind: "credential", title: "Legacy credential", links: [{ projectId: "prj_legacy", name: "Legacy project", shared: false, readers: [] }] });
    const insItem = db.prepare("INSERT INTO sf_library_items (id,version,kind,metadata,sealed,stamp,identity) VALUES (?,?,?,?,?,?,?)");
    insItem.run("lib_doc", 1, "document", badMetadata ? "{bad-json" : docMeta, null, null, "id_doc");
    insItem.run("lib_cred", 2, "credential", credMeta, "sealed-envelope", null, "id_cred");
    db.prepare("INSERT INTO sf_library_versions (item_id,version,metadata) VALUES (?,?,?)").run("lib_doc", 1, badMetadata ? "{bad-json" : docMeta);
    db.prepare("INSERT INTO sf_library_versions (item_id,version,metadata) VALUES (?,?,?)").run("lib_cred", 2, credMeta);
    db.prepare("INSERT INTO sf_library_projects (project_id,item_id) VALUES (?,?)").run("prj_legacy", "lib_doc");
    db.prepare("INSERT INTO sf_library_projects (project_id,item_id) VALUES (?,?)").run("prj_gone", "lib_doc");
    db.prepare("INSERT INTO sf_library_projects (project_id,item_id) VALUES (?,?)").run("prj_legacy", "lib_missing");
    db.prepare("INSERT INTO sf_library_events (item_id,action,actor,at) VALUES (?,?,?,?)").run("lib_doc", "save", "owner", NOW);
    db.prepare("INSERT INTO sf_library_events (item_id,action,actor,at) VALUES (?,?,?,?)").run("lib_missing", "delete", "owner", NOW);
    db.prepare("INSERT INTO sf_companion_profile (singleton,schema_version,id,created_at) VALUES (1,1,?,?)").run("sf_legacy_identity", NOW);
    db.prepare("INSERT INTO sf_companion_threads (id,title,created_at,updated_at) VALUES (?,?,?,?)").run("thr_legacy", "Legacy chat", NOW, NOW);
    db.prepare("INSERT INTO sf_companion_messages (id,thread_id,request_id,role,text,created_at) VALUES (?,?,?,?,?,?)").run("msg_legacy", "thr_legacy", "req_legacy", "user", "Legacy message", NOW);
  } finally { db.close(); }
}

await test("W2-4 legacy v18 upgrade adopts library/companion data, adds project FK + JSON CHECK, cleans only orphan links, preserves identity/events", () => {
  const dir = makeTempDir("legacy-v18");
  let st = null;
  try {
    buildLegacyV18(dir);
    st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    const h = st.getMigrationHealth();
    assert.deepEqual([h.control.version, h.memory.version, h.corpus.version], versionTuple);
    const db = st.controlDb;
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_items")), 2);
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_projects")), 1, "orphan project/item links removed, valid link kept");
    assert.equal(String(scalar(db, "SELECT project_id FROM sf_library_projects")), "prj_legacy");
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_versions")), 2);
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_events")), 2, "audit events kept even for a deleted/orphan item");
    assert.equal(String(scalar(db, "SELECT id FROM sf_companion_profile WHERE singleton=1")), "sf_legacy_identity", "companion identity preserved");
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_companion_messages")), 1);
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_migrations WHERE version=19")), 1);
    assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    assert.equal(String(scalar(db, "PRAGMA integrity_check")), "ok");

    // Constraints on the adopted tables are now fail-able.
    expectThrow(() => db.prepare("INSERT INTO sf_library_projects (project_id,item_id) VALUES (?,?)").run("prj_nope", "lib_doc"), /FOREIGN KEY/i, "unknown project link rejected");
    expectThrow(() => db.prepare("INSERT INTO sf_library_projects (project_id,item_id) VALUES (?,?)").run("prj_legacy", "lib_nope"), /FOREIGN KEY/i, "unknown item link rejected");
    expectThrow(() => db.prepare("UPDATE sf_library_items SET metadata='{bad' WHERE id='lib_doc'").run(), /CHECK constraint/i, "bad item metadata rejected");
    expectThrow(() => db.prepare("INSERT INTO sf_library_versions (item_id,version,metadata) VALUES ('lib_cred',3,'{bad')").run(), /CHECK constraint/i, "bad version metadata rejected");
    // FK cascade on project delete removes the link row (detach cleanup still runs first in app code).
    db.prepare("DELETE FROM sf_projects WHERE project_id='prj_legacy'").run();
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_projects")), 0, "project delete cascades link rows");
    assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_items")), 2, "global library items remain after project delete");
  } finally {
    try { st?.close(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

await test("W2-5 legacy v18 with malformed metadata fails the CHECK atomically and leaves v18 intact (no silent data loss)", () => {
  const dir = makeTempDir("legacy-bad");
  let st = null;
  try {
    buildLegacyV18(dir, { badMetadata: true });
    let caught = null;
    try { st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false }); } catch (err) { caught = err; }
    assert.ok(caught, "malformed legacy metadata must fail the upgrade");
    assert.match(String(caught.message ?? caught), /CHECK constraint|json_valid|metadata/i);
    const db = openSqlite(join(dir, "control.sqlite"), { readOnly: true });
    try {
      assert.equal(Number(scalar(db, "PRAGMA user_version")), 18, "failed 0019 rolled back; version stays 18");
      assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_migrations WHERE version=19")), 0);
      assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sf_library_items")), 2, "legacy rows untouched");
      assert.equal(Number(scalar(db, "SELECT count(*) AS n FROM sqlite_master WHERE name='sf_library_items_v19'")), 0, "no half-built table left");
    } finally { db.close(); }
  } finally {
    try { st?.close(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

// ── T5: DB-Y1 write guards on remaining JSON columns ──────────────────────────
await test("W2-6 DB-Y1 JSON write guards: question tickets, admissions, corpus tool stats reject malformed JSON", () => {
  const dir = makeTempDir("json-guards");
  let st = null;
  try {
    st = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    st.controlDb.prepare("INSERT INTO sf_question_tickets (ticket_id,questions_json,created_at) VALUES (?,?,?)").run("qtk_w2", "[]", NOW);
    expectThrow(() => st.controlDb.prepare("UPDATE sf_question_tickets SET answers_json=? WHERE ticket_id='qtk_w2'").run("{bad"), /valid JSON/i, "question answers_json guard");
    st.memoryDb.prepare("INSERT INTO mem_admissions (proposal_id,scope_id,kind,title,body,content_hash,proposed_by,proposed_at) VALUES (?,?,?,?,?,?,?,?)")
      .run("adm_w2", "scope", "lesson", "t", "b", "a".repeat(64), "owner", NOW);
    expectThrow(() => st.memoryDb.prepare("UPDATE mem_admissions SET ai_delegation_json=? WHERE proposal_id='adm_w2'").run("{bad"), /valid JSON/i, "ai_delegation_json guard");
  } finally {
    try { st?.close(); } catch { /* ignore */ }
  }
  const corpusDb = openSqlite(join(dir, "corpus.sqlite"));
  try {
    corpusDb.prepare("INSERT INTO corpus_session (host,session_id,sid8) VALUES (?,?,?)").run("dsh", "sess_w2", "sess_w2");
    expectThrow(() => corpusDb.prepare("UPDATE corpus_session SET tool_stats_json=? WHERE session_id='sess_w2'").run("{bad"), /valid JSON/i, "tool_stats_json guard");
    expectThrow(() => corpusDb.prepare("INSERT INTO corpus_session (host,session_id,sid8,tool_stats_json) VALUES (?,?,?,?)").run("dsh", "sess_w2b", "sess_w2b", "{bad"), /valid JSON/i, "tool_stats_json insert guard");
  } finally { corpusDb.close(); safeRm(dir); }
});

// ── T6: bounded cold-volume rolling by whole-session segment budget ───────────
await test("W2-7 rollColdVolume maxSegmentsPerVolume budgets whole sessions across rolls with zero loss", async () => {
  const dir = makeTempDir("corpus-budget");
  const client = new CorpusIngestClient({ corpusRoot: dir, preferDirect: true, liveFlushIntervalMs: 0 });
  try {
    await client.whenReady();
    const base = Date.parse("2026-06-01T00:00:00.000Z");
    for (let s = 0; s < 4; s += 1) {
      const sid = `sess_budget_${s}`;
      const when = new Date(base + s * 86_400_000).toISOString();
      client.enqueueLive({
        session: { host: "dsh", sessionId: sid, title: `Budget ${s}`, privacyTier: "project_shared", startedAt: when, lastEventAt: when },
        segments: Array.from({ length: 3 }, (_, i) => ({
          host: "dsh", sessionId: sid, loc: `seq=${i + 1}`, role: "user", occurredAt: when,
          text: `budget session ${s} segment ${i} 内容`, recordKind: "dialogue",
        })),
      });
    }
    await client.flushNow();
    const cfg = { hotRetentionDays: 180, hotMaxBytes: 1_610_612_736, toolSummaryRetentionDays: 90, includeReasoning: false };
    const moved = [];
    for (let round = 0; round < 4; round += 1) {
      const res = await client.rollColdVolume(cfg, { maxSegmentsPerVolume: 4, maxSessionsPerVolume: 200, nowIso: "2026-12-19T00:00:00.000Z" });
      assert.equal(res.rolled, true, `round ${round}: ${res.reason}`);
      assert.equal(res.sessionsMoved, 1, "budget 4 fits exactly one 3-segment session");
      assert.equal(res.segmentsMoved, 3);
      assert.equal(res.conserved, true, res.conservationDetail);
    }
    const after = await client.rollColdVolume(cfg, { maxSegmentsPerVolume: 4, maxSessionsPerVolume: 200, nowIso: "2026-12-19T00:00:00.000Z" });
    assert.equal(after.rolled, false);
    assert.equal(after.reason, "within_retention_and_size_budget");
    const ro = openSqlite(join(dir, "corpus.sqlite"), { readOnly: true });
    try {
      assert.equal(Number(scalar(ro, "SELECT count(*) AS n FROM corpus_segment")), 0);
      assert.equal(Number(scalar(ro, "SELECT count(*) AS n FROM corpus_session")), 0);
      assert.equal(Number(scalar(ro, "SELECT count(*) AS n FROM corpus_volumes")), 4);
      assert.equal(String(scalar(ro, "PRAGMA integrity_check")), "ok");
      assert.equal(ro.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally { ro.close(); }
  } finally {
    try { await client.dispose(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

// ── T7: action-specific worker timeout + recycling ───────────────────────────
function writeFakeWorker(dir, kind) {
  const path = join(dir, `fake-worker-${kind}.mjs`);
  const lines = [
    'import { parentPort, workerData } from "node:worker_threads";',
    'import { existsSync, writeFileSync, appendFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'const root = workerData?.corpusRoot || process.cwd();',
    `const kind = ${JSON.stringify(kind)};`,
    'const marker = join(root, "first-run.marker");',
    'const heartbeat = join(root, "heartbeat.log");',
    'const firstRun = !existsSync(marker);',
    'if (firstRun) writeFileSync(marker, "1");',
    'parentPort.on("message", (msg) => {',
    '  if (!msg || typeof msg !== "object") return;',
    '  if (kind === "hang-ping") {',
    '    if (firstRun && msg.action === "ping") { setInterval(() => { try { appendFileSync(heartbeat, "."); } catch {} }, 5); return; }',
    '    if (msg.action === "ping") { parentPort.postMessage({ reqId: msg.reqId, ok: true, result: { ok: true, pid: process.pid } }); }',
    '    return;',
    '  }',
    '  if (kind === "slow-roll") {',
    '    if (msg.action === "roll_volume") { setTimeout(() => parentPort.postMessage({ reqId: msg.reqId, ok: true, result: { rolled: false, reason: "fake-slow-roll" } }), 1500); return; }',
    '    if (msg.action === "ping") parentPort.postMessage({ reqId: msg.reqId, ok: true, result: { ok: true } });',
    '  }',
    '});',
    '// Like the real worker: announce readiness spontaneously after handlers are registered.',
    'parentPort.postMessage({ reqId: "__ready__", ok: true, result: { ready: true } });',
  ];
  writeFileSync(path, lines.join("\n") + "\n", "utf8");
  return path;
}

await test("W2-8 worker timeout terminates/recycles the timed-out worker; a later request gets a fresh healthy worker", async () => {
  const dir = makeTempDir("worker-timeout");
  const workerPath = writeFakeWorker(dir, "hang-ping");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    workerScriptPath: workerPath,
    requestTimeoutMs: 1000,
    workerReadyTimeoutMs: 5000,
  });
  try {
    await client.whenReady();
    assert.equal(client.getStatus().mode, "worker");
    const t0 = Date.now();
    await assert.rejects(client.ping(), /CORPUS_WORKER_TIMEOUT/);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 900 && elapsed < 4000, `timeout should fire near 1s, got ${elapsed}ms`);
    assert.equal(client.getStatus().workerThreadId, null, "timed-out worker handle released immediately");
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(existsSync(join(dir, "heartbeat.log")), "first worker heartbeat exists");
    const beats = statSync(join(dir, "heartbeat.log")).size;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(statSync(join(dir, "heartbeat.log")).size, beats, "terminated worker no longer runs heartbeat");
    const pong = await client.ping();
    assert.equal(pong.ok, true, "next request transparently restarts a fresh worker");
    assert.equal(client.getStatus().mode, "worker");
  } finally {
    try { await client.dispose(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

await test("W2-9 action-specific timeout: roll_volume outlives the 1s generic RPC timeout and resolves on its longer budget", async () => {
  const dir = makeTempDir("worker-slow-roll");
  const workerPath = writeFakeWorker(dir, "slow-roll");
  const client = new CorpusIngestClient({
    corpusRoot: dir,
    preferDirect: false,
    workerScriptPath: workerPath,
    requestTimeoutMs: 1000,
    rollVolumeTimeoutMs: 5000,
    workerReadyTimeoutMs: 5000,
  });
  try {
    await client.whenReady();
    const t0 = Date.now();
    const res = await client.rollColdVolume(undefined, {});
    const elapsed = Date.now() - t0;
    assert.equal(res.rolled, false);
    assert.equal(res.reason, "fake-slow-roll");
    assert.ok(elapsed >= 1400, `fake roll takes ~1.5s, got ${elapsed}ms (it would have timed out at 1s)`);
    const pong = await client.ping();
    assert.equal(pong.ok, true, "worker remains usable after the long roll");
  } finally {
    try { await client.dispose(); } catch { /* ignore */ }
    safeRm(dir);
  }
});

const passed = results.filter((r) => r.status === "PASS").length;
const failed = results.length - passed;
console.log(`\n[verify-w2-storage] ${passed}/${results.length} PASS${failed ? `, ${failed} FAIL` : ""}`);
if (failed > 0) process.exit(1);
