#!/usr/bin/env node
/**
 * R-09 storage/migration integrity regressions (isolated synthetic fixtures only).
 *
 * Covers:
 *  - FK check inside the migration transaction + rollback/structured error/connection FK mode;
 *  - modern corpus/0001 checksum validation (no permanent legacy bypass) + true legacy baseline;
 *  - multi-tree timeline session summaries, stream/project readouts and late session backfill;
 *  - path-delivery root unbind (explicit + materialized workspace roots) with snapshot retention;
 *  - deleteStream with active/historical leaders + dual worker seats;
 *  - project archive clearing runtime_node_id and project delete cleaning station tasks.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_DIR } from "./toolchain.mjs";
import { names, versions } from "./lib/migration-manifest-check.mjs";

const hostBundle = await import(pathToFileURL(join(PLUGIN_DIR, "lib", "index.js")).href);
const {
  SqliteStorage,
  openSqlite,
  MigrationForeignKeyError,
  ensureMigrations,
  hasPendingMigrations,
  loadMigrations,
  verifyMigrations,
} = hostBundle;

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, status: "PASS", ms: Date.now() - t0 });
    console.log(`  ✓ ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    results.push({ name, status: "FAIL", ms: Date.now() - t0, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ✗ ${name}: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  }
}

function makeTempDir(tag) {
  const dir = join(tmpdir(), `sf-r09-${tag}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}
function safeRm(dir) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
}
const NOW = "2026-12-19T00:00:00.000Z";

function openV16Fixture(dir) {
  const db = openSqlite(join(dir, "control.sqlite"));
  db.exec("PRAGMA foreign_keys = OFF;");
  for (const mig of loadMigrations("control").filter((m) => m.version <= 16)) {
    db.exec(mig.sql);
    db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
      .run(mig.version, mig.name, mig.checksum, NOW);
  }
  db.exec("PRAGMA user_version = 16;");
  return db;
}

function seedProjectBot(db) {
  db.prepare(
    "INSERT INTO sf_projects (project_id, key, name, type, status, created_at, updated_at) VALUES (?, ?, ?, 'code', 'active', ?, ?)",
  ).run("prj_r09mig", "r09mig", "R09 迁移夹具", NOW, NOW);
  db.prepare(
    "INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, status, is_flagship, created_at) VALUES (?, ?, 'org', 'org:default', 'active', 0, ?)",
  ).run("bot_r09mig", "R09 迁移BOT", NOW);
  db.prepare(
    "INSERT INTO sf_project_roots (root_id, project_id, stream_id, path, label, added_by, created_at) VALUES (?, ?, NULL, ?, '', 'owner', ?)",
  ).run("prt_r09_ok", "prj_r09mig", "C:/r09/root-ok", NOW);
  db.prepare(
    "INSERT INTO sf_project_key_results (kr_id, project_id, stream_id, title, acceptance, status, progress_pct, updated_by, created_at, updated_at) VALUES (?, ?, NULL, ?, '', 'pending', 0, 'owner', ?, ?)",
  ).run("kr_r09mig", "prj_r09mig", "R09 KR", NOW, NOW);
}

function insertPathDelivery(db, params) {
  db.prepare(
    `INSERT INTO sf_kr_deliveries
     (delivery_id, kr_id, project_id, kind, target_text, root_id, rel_path, abs_path, sha256, size_bytes, mtime_ms,
      validation_status, validation_json, last_checked_at, lifecycle, submitted_by_kind, submitted_by_id, note, created_at, updated_at)
     VALUES (?, ?, ?, 'path', '', ?, ?, ?, ?, ?, ?, 'valid', '{"stage":"r09"}', ?, 'submitted', 'bot', 'bot_r09mig', '', ?, ?)`,
  ).run(
    params.deliveryId,
    params.krId ?? "kr_r09mig",
    params.projectId ?? "prj_r09mig",
    params.rootId,
    "relPath" in params ? params.relPath : "out/report.txt",
    "absPath" in params ? params.absPath : "C:/r09/out/report.txt",
    params.sha256 ?? "a".repeat(64),
    params.sizeBytes ?? 12,
    params.mtimeMs ?? 1700000000000,
    NOW,
    NOW,
    NOW,
  );
}

function writeMetric(progress, status, totalLeaves, parts) {
  const zero = () => ({ fraction: 0, leaves: 0, titles: [] });
  return {
    progress,
    status,
    totalLeaves,
    parts: {
      done: { ...zero(), ...(parts.done ?? {}) },
      active: { ...zero(), ...(parts.active ?? {}) },
      pending: { ...zero(), ...(parts.pending ?? {}) },
      blocked: { ...zero(), ...(parts.blocked ?? {}) },
    },
  };
}

console.log(`[verify-r09-storage-integrity] node=${process.version}`);

await test("R09-1 FK violation rolls back 0017 atomically, reports structured error, restores FK mode, then migrates cleanly", () => {
  const dir = makeTempDir("fk-rollback");
  try {
    let db = openV16Fixture(dir);
    try {
      seedProjectBot(db);
      db.prepare(
        `INSERT INTO sf_kr_deliveries
         (delivery_id, kr_id, project_id, kind, target_url, submitted_by_kind, submitted_by_id, created_at, updated_at)
         VALUES ('del_link_ok', 'kr_r09mig', 'prj_r09mig', 'link', 'https://example.com/r09', 'bot', 'bot_r09mig', ?, ?)`,
      ).run(NOW, NOW);
      insertPathDelivery(db, { deliveryId: "del_ok", rootId: "prt_r09_ok" });
      insertPathDelivery(db, { deliveryId: "del_bad", rootId: "prt_missing", relPath: "bad.txt", absPath: "C:/r09/bad.txt" });
      assert.equal(db.prepare("SELECT count(*) AS n FROM sf_kr_deliveries").get().n, 3);
    } finally { db.close(); }

    db = openSqlite(join(dir, "control.sqlite"));
    try {
      let caught = null;
      try { ensureMigrations(db, "control"); } catch (err) { caught = err; }
      assert.ok(caught instanceof MigrationForeignKeyError, `expected structured MigrationForeignKeyError, got ${String(caught)}`);
      assert.equal(caught.code, "MIGRATION_FOREIGN_KEY_VIOLATION");
      assert.equal(caught.db, "control");
      assert.equal(caught.version, 17);
      assert.equal(caught.migration, "0017_v34_root_unbind_integrity.sql");
      assert.ok(Array.isArray(caught.violations) && caught.violations.length >= 1, "violations must be structured rows");
      assert.ok(caught.violations.some((v) => v.table === "sf_kr_deliveries" && v.parent === "sf_project_roots"), JSON.stringify(caught.violations));

      assert.equal(Number(db.prepare("SELECT version FROM sf_migrations WHERE version = 17").get()?.version ?? 0), 0, "0017 ledger row rolled back");
      assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 16, "user_version rolled back to 16");
      assert.equal(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1, "connection foreign_keys restored ON");
      const oldFks = db.prepare("PRAGMA foreign_key_list(sf_kr_deliveries)").all();
      assert.equal(String(oldFks.find((r) => r.from === "root_id")?.on_delete ?? "").toUpperCase(), "NO ACTION", "old root FK remains before successful migration");
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM sf_kr_deliveries").get().n), 3, "no delivery row lost on rollback");
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='sf_kr_deliveries_v17'").get().n), 0, "no half-built replacement table left");

      db.prepare("DELETE FROM sf_kr_deliveries WHERE delivery_id = 'del_bad'").run();
      const out = ensureMigrations(db, "control");
      // 0017 now passes, then Wave2's additive 0018 (indexes), 0019 (store-schema adoption),
      // ADR-2's 0020 (thin delegation ledger) and 0021 (BOT kind) follow in the same forward pass.
      assert.equal(out.version, versions.control);
      // The failed attempt left the fixture at v16; the retry must apply *every* later file.
      assert.equal(out.applied, names.control.filter(name => Number.parseInt(name, 10) > 16).length);
      assert.equal(verifyMigrations(db, "control").ok, true);
      assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
      const rootFk = db.prepare("PRAGMA foreign_key_list(sf_kr_deliveries)").all().find((r) => r.from === "root_id");
      assert.equal(String(rootFk?.on_delete ?? "").toUpperCase(), "SET NULL", "0017 root FK is ON DELETE SET NULL");

      const before = db.prepare("SELECT * FROM sf_kr_deliveries WHERE delivery_id = 'del_ok'").get();
      assert.equal(before.root_id, "prt_r09_ok");
      assert.equal(before.abs_path, "C:/r09/out/report.txt");
      assert.equal(before.sha256, "a".repeat(64));
      assert.equal(Number(before.size_bytes), 12);
      assert.equal(Number(before.mtime_ms), 1700000000000);
      assert.equal(before.lifecycle, "submitted");
      assert.equal(before.validation_json, '{"stage":"r09"}');

      db.prepare("DELETE FROM sf_project_roots WHERE root_id = 'prt_r09_ok'").run();
      const after = db.prepare("SELECT * FROM sf_kr_deliveries WHERE delivery_id = 'del_ok'").get();
      assert.equal(after.root_id, null, "root delete detaches delivery to NULL");
      for (const key of ["rel_path", "abs_path", "sha256", "size_bytes", "mtime_ms", "lifecycle", "validation_json"]) {
        assert.deepEqual(after[key], before[key], `snapshot field ${key} preserved after root delete`);
      }
      assert.ok(db.prepare("SELECT * FROM sf_kr_deliveries WHERE delivery_id = 'del_link_ok'").get(), "link delivery preserved");
      assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0);
    } finally { db.close(); }
  } finally { safeRm(dir); }
});

await test("R09-1b SQL failure mid 0017 rolls back DDL/ledger and restores connection semantics; original FK OFF mode preserved", () => {
  const dir = makeTempDir("sql-rollback");
  try {
    let db = openV16Fixture(dir);
    try {
      seedProjectBot(db);
      insertPathDelivery(db, { deliveryId: "del_ok", rootId: "prt_r09_ok" });
      db.exec("CREATE TABLE sf_kr_deliveries_v17 (obstruction TEXT);");
    } finally { db.close(); }

    db = openSqlite(join(dir, "control.sqlite"));
    try {
      assert.throws(() => ensureMigrations(db, "control"), /already exists/i);
      assert.equal(Number(db.prepare("PRAGMA user_version").get().user_version), 16);
      assert.equal(db.prepare("SELECT version FROM sf_migrations WHERE version = 17").get(), undefined);
      assert.equal(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
      assert.equal(Number(db.prepare("SELECT count(*) AS n FROM sf_kr_deliveries").get().n), 1);
      assert.equal(String(db.prepare("PRAGMA foreign_key_list(sf_kr_deliveries)").all().find((r) => r.from === "root_id")?.on_delete ?? "").toUpperCase(), "NO ACTION");
    } finally { db.close(); }
  } finally { safeRm(dir); }

  const dir2 = makeTempDir("fk-mode");
  try {
    let db = openV16Fixture(dir2);
    try { seedProjectBot(db); } finally { db.close(); }
    db = openSqlite(join(dir2, "control.sqlite"));
    try {
      db.exec("PRAGMA foreign_keys = OFF;");
      assert.equal(ensureMigrations(db, "control").version, versions.control);
      assert.equal(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 0, "caller's original FK OFF mode is preserved, not silently switched ON");
    } finally { db.close(); }
  } finally { safeRm(dir2); }
});

await test("R09-2 modern corpus checks 0001 strictly; true legacy corpus baseline still skips only versions 1..2", () => {
  const dir = makeTempDir("corpus-baseline");
  try {
    let st = SqliteStorage.open({ dataDir: dir });
    st.close();
    const corpusPath = join(dir, "corpus.sqlite");
    let db = openSqlite(corpusPath, { readOnly: true });
    try {
      assert.equal(verifyMigrations(db, "corpus", { readOnly: true }).ok, true);
      assert.equal(db.prepare("SELECT name FROM corpus_migrations WHERE version = 1").get()?.name, "0001_v21_corpus.sql");
    } finally { db.close(); }

    db = openSqlite(corpusPath);
    try {
      db.prepare("UPDATE corpus_migrations SET checksum = ? WHERE version = 1").run("0".repeat(64));
    } finally { db.close(); }
    db = openSqlite(corpusPath, { readOnly: true });
    try {
      const bad = verifyMigrations(db, "corpus", { readOnly: true });
      assert.equal(bad.ok, false, "modern corpus tampered v1 checksum must fail verification");
      assert.match(bad.detail, /Checksum mismatch at v1/);
    } finally { db.close(); }
    db = openSqlite(corpusPath);
    try {
      assert.throws(() => ensureMigrations(db, "corpus"), /Migration checksum drift on corpus v1/);
    } finally { db.close(); }

    db = openSqlite(corpusPath);
    try {
      const m1 = loadMigrations("corpus").find((m) => m.version === 1);
      db.prepare("UPDATE corpus_migrations SET checksum = ? WHERE version = 1").run(m1.checksum);
      db.prepare("DELETE FROM corpus_migrations WHERE version = 1").run();
      assert.equal(hasPendingMigrations(db, "corpus"), true, "missing modern 0001 ledger must be pending, not hidden as legacy");
      const pending = verifyMigrations(db, "corpus", { readOnly: true });
      assert.equal(pending.ok, false);
      assert.match(pending.detail, /Pending migration v1/);
      db.prepare("INSERT INTO corpus_migrations (version, name, checksum, applied_at) VALUES (1, ?, ?, ?)")
        .run(m1.name, m1.checksum, NOW);
      assert.equal(hasPendingMigrations(db, "corpus"), false);
    } finally { db.close(); }
  } finally { safeRm(dir); }

  const legacyDir = makeTempDir("corpus-legacy");
  try {
    const db = openSqlite(join(legacyDir, "corpus.sqlite"));
    try {
      db.exec("CREATE TABLE corpus_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);");
      db.prepare("INSERT INTO corpus_migrations VALUES (1, 'legacy_0001.sql', ?, ?)").run("1".repeat(64), NOW);
      db.prepare("INSERT INTO corpus_migrations VALUES (2, 'legacy_0002.sql', ?, ?)").run("2".repeat(64), NOW);
      assert.equal(hasPendingMigrations(db, "corpus"), true);
      const health = verifyMigrations(db, "corpus", { readOnly: true });
      assert.equal(health.ok, false);
      assert.match(health.detail, /Pending migration v3/);
    } finally { db.close(); }
  } finally { safeRm(legacyDir); }
});

await test("R09-3 timeline summary aggregates all trees, stream/project progress sees all links, late session registration backfills", () => {
  const dir = makeTempDir("timeline-multi");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const proj = st.createProject({ key: "r09tl", name: "R09 时间线", type: "code" });
    const stream = st.createStream({ projectKey: proj.key, name: "主工作线", weight: 1, actorId: "owner" });
    const sess = st.upsertSession({ host: "dsh", sessionId: "dsh-r09-tl-main", projectId: proj.projectId, streamId: stream.streamId, title: "多树会话" });

    const treeA = writeMetric(1, "done", 2, {
      done: { fraction: 1, leaves: 2, titles: ["A done 1", "A done 2"] },
    });
    const treeB = writeMetric(0.5, "active", 2, {
      done: { fraction: 0.5, leaves: 1, titles: ["B half done"] },
      active: { fraction: 0.5, leaves: 1, titles: ["B half active"] },
    });
    st.upsertTimelineLink({ dshSessionId: "dsh-r09-tl-main", dshTreeId: "tree-A", treeTitle: "Tree A", metrics: treeA });
    let view = st.getSessionByUid(sess.sessionUid);
    assert.equal(view.timelineSummary.totalLeaves, 2);
    assert.equal(view.timelineSummary.progress, 1);
    st.upsertTimelineLink({ dshSessionId: "dsh-r09-tl-main", dshTreeId: "tree-B", treeTitle: "Tree B", metrics: treeB });
    view = st.getSessionByUid(sess.sessionUid);
    const sum = view.timelineSummary;
    assert.ok(sum, "session summary present");
    assert.equal(sum.totalLeaves, 4, "both trees contribute leaves");
    assert.ok(Math.abs(sum.progress - 0.75) < 1e-9, `leaf-weighted aggregate progress expected .75 got ${sum.progress}`);
    assert.equal(sum.status, "active");
    assert.equal(sum.parts.done.leaves, 3);
    assert.equal(sum.parts.active.leaves, 1);
    assert.deepEqual([...sum.parts.done.titles], ["A done 1", "A done 2", "B half done"]);
    assert.deepEqual([...sum.parts.active.titles], ["B half active"]);
    assert.ok(Math.abs(sum.parts.done.fraction - 0.75) < 1e-9 && Math.abs(sum.parts.active.fraction - 0.25) < 1e-9);
    const rawSummary = JSON.parse(String(st.controlDb.prepare("SELECT timeline_summary_json AS j FROM sf_sessions WHERE session_uid = ?").get(sess.sessionUid).j));
    assert.deepEqual(rawSummary, sum);

    const detail = st.getProjectDetail(proj.key);
    assert.equal(detail.timelines.length, 2, "project detail lists both timeline trees");
    assert.equal(detail.streams[0].progress.totalLeaves, 4);
    assert.equal(detail.streams[0].progress.doneLeaves, 3);
    assert.equal(detail.streams[0].progress.state, "in_progress");
    assert.ok(Math.abs(detail.streams[0].progress.fraction - 0.75) < 1e-9);
    assert.equal(detail.sessions.find((s) => s.sessionUid === sess.sessionUid).timelineSummary.totalLeaves, 4);

    // Late registration: both links arrive before any sf_sessions row exists.
    st.upsertTimelineLink({
      dshSessionId: "dsh-r09-tl-late", dshTreeId: "late-A", treeTitle: "Late A",
      metrics: writeMetric(1, "done", 1, { done: { fraction: 1, leaves: 1, titles: ["Late done"] } }),
    });
    st.upsertTimelineLink({
      dshSessionId: "dsh-r09-tl-late", dshTreeId: "late-B", treeTitle: "Late B",
      metrics: treeB,
    });
    const lateLinks = st.controlDb.prepare("SELECT session_uid FROM sf_timeline_links WHERE dsh_session_id = 'dsh-r09-tl-late'").all();
    assert.equal(lateLinks.length, 2);
    assert.ok(lateLinks.every((r) => r.session_uid === null), "pre-registration links are unbound");
    const late = st.upsertSession({ host: "dsh", sessionId: "dsh-r09-tl-late", projectId: proj.projectId, streamId: stream.streamId, title: "晚注册会话" });
    const bound = st.controlDb.prepare("SELECT session_uid FROM sf_timeline_links WHERE dsh_session_id = 'dsh-r09-tl-late'").all();
    assert.ok(bound.every((r) => r.session_uid === late.sessionUid), "upsertSession backfills every NULL session_uid link");
    const lateSummary = st.getSessionByUid(late.sessionUid).timelineSummary;
    assert.equal(lateSummary.totalLeaves, 3);
    assert.ok(Math.abs(lateSummary.progress - (2 / 3)) < 1e-9, `late summary progress expected 2/3 got ${lateSummary.progress}`);
    assert.equal(lateSummary.parts.done.leaves, 2);
    assert.equal(lateSummary.parts.active.leaves, 1);
    const detail2 = st.getProjectDetail(proj.key);
    assert.equal(detail2.timelines.length, 4, "late-bind links now join into stream/project timelines");
    assert.equal(detail2.streams[0].progress.totalLeaves, 7);
    assert.equal(detail2.streams[0].progress.doneLeaves, 5);
    assert.ok(st.controlDb.prepare("PRAGMA foreign_key_check").all().length === 0);
  } finally {
    st.close();
    safeRm(dir);
  }
});

await test("R09-4 removing explicit and materialized workspace roots detaches path deliveries while preserving snapshots", () => {
  const dir = makeTempDir("root-unbind");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const artifactDir = join(dir, "artifact-root");
    const workDir = join(dir, "session-work");
    mkdirSync(artifactDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    const proj = st.createProject({ key: "r09root", name: "R09 根解绑", type: "code" });
    const explicit = st.addProjectRoot({ projectKey: proj.key, path: artifactDir, label: "交付目录", addedBy: "owner", purpose: "artifacts" });
    const materialized = st.ensureSessionWorkspaceRoot(proj.projectId, workDir, "会话工作区");
    assert.ok(explicit && materialized && explicit.rootId !== materialized.rootId);

    st.controlDb.prepare(
      "INSERT INTO sf_project_key_results (kr_id, project_id, stream_id, title, acceptance, status, progress_pct, updated_by, created_at, updated_at) VALUES (?, ?, NULL, ?, '', 'pending', 0, 'owner', ?, ?)",
    ).run("kr_r09root", proj.projectId, "根解绑 KR", NOW, NOW);
    insertPathDelivery(st.controlDb, {
      deliveryId: "del_explicit", krId: "kr_r09root", projectId: proj.projectId, rootId: explicit.rootId,
      relPath: "out.txt", absPath: join(artifactDir, "out.txt"), sha256: "b".repeat(64), sizeBytes: 7, mtimeMs: 101,
    });
    insertPathDelivery(st.controlDb, {
      deliveryId: "del_workspace", krId: "kr_r09root", projectId: proj.projectId, rootId: materialized.rootId,
      relPath: "notes.txt", absPath: join(workDir, "notes.txt"), sha256: "c".repeat(64), sizeBytes: 8, mtimeMs: 102,
    });
    const fk = st.controlDb.prepare("PRAGMA foreign_key_list(sf_kr_deliveries)").all().find((r) => r.from === "root_id");
    assert.equal(String(fk?.on_delete ?? "").toUpperCase(), "SET NULL");

    assert.equal(st.removeProjectRoot(proj.key, explicit.rootId), true, "explicit root with path delivery unbinds");
    let d1 = st.getKrDelivery("del_explicit");
    assert.equal(d1.rootId, null);
    assert.equal(d1.absPath, join(artifactDir, "out.txt"));
    assert.equal(d1.sha256, "b".repeat(64));
    assert.equal(d1.sizeBytes, 7);
    assert.equal(st.getKrDelivery("del_workspace").rootId, materialized.rootId, "other root delivery remains bound");

    assert.equal(st.removeProjectRoot(proj.key, materialized.rootId), true, "materialized workspace root with path delivery unbinds");
    const d2 = st.getKrDelivery("del_workspace");
    assert.equal(d2.rootId, null);
    assert.equal(d2.relPath, "notes.txt");
    assert.equal(d2.sha256, "c".repeat(64));
    assert.equal(st.listProjectRoots(proj.projectId).length, 0);
    assert.equal(st.getProjectDetail(proj.key).project.rootPath, null);
    assert.equal(st.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);

    // New schema invariant: path snapshot fields stay mandatory even when root_id is NULL;
    // link branch still forbids snapshot fields. A new path delivery may use a NULL root snapshot.
    assert.throws(() => insertPathDelivery(st.controlDb, {
      deliveryId: "del_bad_snapshot", krId: "kr_r09root", projectId: proj.projectId, rootId: null, relPath: null,
    }), /CHECK constraint failed/i);
    insertPathDelivery(st.controlDb, {
      deliveryId: "del_null_root_ok", krId: "kr_r09root", projectId: proj.projectId, rootId: null,
      relPath: "snapshot.txt", absPath: join(artifactDir, "snapshot.txt"), sha256: "d".repeat(64), sizeBytes: 9, mtimeMs: 103,
    });
    assert.equal(st.getKrDelivery("del_null_root_ok").rootId, null);
    assert.equal(st.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    st.close();
    safeRm(dir);
  }
});

await test("R09-5 deleteStream removes active/inactive leaders and dual worker seats safely, preserves project-level worker, releases runtime node", () => {
  const dir = makeTempDir("delete-stream");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    const proj = st.createProject({ name: "R09 删线", type: "code" });
    const stream = st.createStream({ projectKey: proj.key, name: "含负责人工作线", weight: 60, actorId: "owner" });
    const leaderBot = st.createBot({ name: "R09 负责人" }, "owner");
    const workerBot = st.createBot({ name: "R09 执行者" }, "owner");
    const node = st.insertRuntimeNode({
      name: "R09 删线驻点", transport: "ssh", host: "127.0.0.1", sshUser: "owner", port: 22,
      workDir: "/tmp/r09-stream", nodeExe: "", dshEntry: "", dshHome: "", profile: "superfish-station", enabled: true,
    });
    const leaderSess = st.upsertSession({ host: "dsh", sessionId: "r09-stream-leader", botId: leaderBot.botId, projectId: proj.projectId, streamId: stream.streamId });
    const root = st.addProjectRoot({ projectKey: proj.key, path: "C:/r09/stream-work", streamId: stream.streamId, addedBy: "owner" });
    assert.ok(root);
    const insMem = st.controlDb.prepare(
      `INSERT INTO sf_project_memberships
       (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at, runtime_node_id)
       VALUES (?, ?, ?, ?, ?, ?, 'standard', '', ?, 'owner', ?, ?, ?)`,
    );
    insMem.run("pmb_r09_leader_active", proj.projectId, stream.streamId, leaderBot.botId, "leader", leaderSess.sessionUid, "active", NOW, NOW, node.nodeId);
    insMem.run("pmb_r09_leader_inactive", proj.projectId, stream.streamId, leaderBot.botId, "leader", null, "inactive", NOW, NOW, null);
    insMem.run("pmb_r09_worker_stream", proj.projectId, stream.streamId, workerBot.botId, "worker", null, "active", NOW, NOW, null);
    insMem.run("pmb_r09_worker_project", proj.projectId, null, workerBot.botId, "worker", null, "active", NOW, NOW, null);
    st.controlDb.prepare(
      "INSERT INTO sf_question_tickets (ticket_id, project_id, stream_id, questions_json, status, created_at) VALUES (?, ?, ?, '[]', 'awaiting_human', ?)",
    ).run("tkt_r09", proj.projectId, stream.streamId, NOW);
    assert.equal(st.countActiveMembershipsForRuntimeNode(node.nodeId), 1, "precondition: leader holds runtime node");
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_project_memberships WHERE stream_id = ?").get(stream.streamId).n, 3);

    assert.equal(st.deleteStream(proj.key, stream.streamId), true, "deleteStream must not throw SQLITE_CONSTRAINT_CHECK/UNIQUE");
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_streams WHERE stream_id = ?").get(stream.streamId).n, 0);
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_project_memberships WHERE stream_id = ?").get(stream.streamId).n, 0);
    const sMembers = st.controlDb.prepare("SELECT membership_id FROM sf_project_memberships WHERE project_id = ? ORDER BY membership_id").all(proj.projectId).map((r) => String(r.membership_id));
    assert.deepEqual(sMembers, ["pmb_r09_worker_project"], "only project-level worker seat remains");
    assert.equal(st.getSessionByUid(leaderSess.sessionUid).streamId, null);
    assert.equal(st.listProjectRoots(proj.projectId)[0].streamId, null);
    assert.equal(st.controlDb.prepare("SELECT stream_id FROM sf_question_tickets WHERE ticket_id = 'tkt_r09'").get().stream_id, null);
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_stream_progress_weights WHERE stream_id = ?").get(stream.streamId).n, 0);
    assert.equal(st.countActiveMembershipsForRuntimeNode(node.nodeId), 0, "leader deletion releases runtime_node_id");
    assert.equal(st.deleteRuntimeNodeRow(node.nodeId), true, "runtime node no longer RESTRICT-locked");
    assert.equal(st.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    st.close();
    safeRm(dir);
  }
});

await test("R09-6 archive clears runtime_node_id (node removable); deleteProject removes station tasks (node removable)", () => {
  const dir = makeTempDir("o04-cleanup");
  const st = SqliteStorage.open({ dataDir: dir });
  try {
    // 6a. archive clears active runtime seat bindings
    const pa = st.createProject({ key: "r09arch", name: "R09 归档项目", type: "code" });
    const sa = st.createStream({ projectKey: pa.key, name: "归档线", actorId: "owner" });
    const nodeA = st.insertRuntimeNode({
      name: "R09 归档驻点", transport: "ssh", host: "127.0.0.1", sshUser: "owner", port: 22,
      workDir: "/tmp/r09-arch", nodeExe: "", dshEntry: "", dshHome: "", profile: "superfish-station", enabled: true,
    });
    const sessA = st.upsertSession({ host: "dsh", sessionId: "r09-archive-sess", projectId: pa.projectId, streamId: sa.streamId });
    st.controlDb.prepare(
      `INSERT INTO sf_project_memberships
       (membership_id, project_id, stream_id, bot_id, role, session_uid, preset_id, title, status, assigned_by, created_at, updated_at, runtime_node_id)
       VALUES ('pmb_r09_arch', ?, ?, ?, 'worker', ?, 'standard', '', 'active', 'owner', ?, ?, ?)`,
    ).run(pa.projectId, sa.streamId, sessA.botId, sessA.sessionUid, NOW, NOW, nodeA.nodeId);
    assert.equal(st.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 1);
    const archived = st.updateProject(pa.key, { status: "archived" });
    assert.equal(archived.status, "archived");
    assert.equal(st.controlDb.prepare("SELECT runtime_node_id FROM sf_project_memberships WHERE membership_id = 'pmb_r09_arch'").get().runtime_node_id, null, "archive clears runtime_node_id");
    assert.equal(st.countActiveMembershipsForRuntimeNode(nodeA.nodeId), 0);
    assert.equal(st.deleteRuntimeNodeRow(nodeA.nodeId), true, "archived project no longer locks runtime node deletion");

    // 6b. deleteProject removes both project-keyed and legacy room-keyed orphan tasks
    const pb = st.createProject({ key: "r09del", name: "R09 删除项目", type: "code" });
    const nodeB = st.insertRuntimeNode({
      name: "R09 任务驻点", transport: "ssh", host: "127.0.0.2", sshUser: "owner", port: 22,
      workDir: "/tmp/r09-del", nodeExe: "", dshEntry: "", dshHome: "", profile: "superfish-station", enabled: true,
    });
    const taskBot1 = st.createBot({ name: "R09 任务BOT一" }, "owner");
    const taskBot2 = st.createBot({ name: "R09 任务BOT二" }, "owner");
    const room = st.createRoom(pb.projectId, "R09 任务房间", "", "owner");
    const msg = st.postRoomMessage({ roomId: room.roomId, actor: "owner", kind: "broadcast", body: "R09 任务消息" });
    assert.ok(msg && msg.messageId);
    const baseTask = {
      nodeId: nodeB.nodeId, nodeNameSnapshot: nodeB.name, botNameSnapshot: "", roomId: room.roomId,
      roomMessageId: msg.messageId, membershipId: null, threadId: msg.messageId, hopCount: 0, promptText: "r09", payload: {},
    };
    st.createStationTaskRow({ ...baseTask, botId: taskBot1.botId, projectId: pb.projectId });
    st.createStationTaskRow({ ...baseTask, botId: taskBot2.botId, projectId: null });
    assert.equal(st.countActiveStationTasksForNode(nodeB.nodeId), 2);
    const removed = st.deleteProject(pb.key);
    assert.equal(removed.removedStationTasks, 2, "both project-keyed and legacy room-keyed tasks removed");
    assert.equal(st.controlDb.prepare("SELECT count(*) AS n FROM sf_station_tasks WHERE node_id = ?").get(nodeB.nodeId).n, 0);
    assert.equal(st.countActiveStationTasksForNode(nodeB.nodeId), 0);
    assert.equal(st.deleteRuntimeNodeRow(nodeB.nodeId), true, "deleted project no longer leaves tasks locking runtime node deletion");
    assert.equal(st.controlDb.prepare("PRAGMA foreign_key_check").all().length, 0);
  } finally {
    st.close();
    safeRm(dir);
  }
});

const failed = results.filter((r) => r.status === "FAIL");
console.log(`\n[verify-r09-storage-integrity] ${results.length - failed.length}/${results.length} PASS`);
process.exit(failed.length > 0 ? 1 : 0);
