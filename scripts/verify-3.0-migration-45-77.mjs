#!/usr/bin/env node
/** Offline control v45 → v77 rehearsal. Only a private temporary database is ever migrated. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, constants, copyFileSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureMigrations, loadMigrations, verifyMigrations } from "../src/storage/migrator.ts";
import { backupSqlite, inImmediateTx, openSqlite, readPragmaInt } from "../src/storage/sqlite-engine.ts";
import { names } from "./lib/migration-manifest-check.mjs";

const BASE = 45;
const TARGET = 77;
const migrations = loadMigrations("control");
const baseline = migrations.filter(m => m.version <= BASE);
const pending = migrations.filter(m => m.version > BASE);
const self = fileURLToPath(import.meta.url);
const conflict = "S2_MIGRATION_CONFLICT_0077_DUP_SESSION";
const indexMismatch = "MIGRATION_INDEX_MISMATCH_0077";

// Use the original SQL and normalized checksums from the source migrator, never a synthesized schema.
export function seedV45(db) {
  inImmediateTx(db, () => {
    for (const { sql, version, name, checksum } of baseline) {
      db.exec(sql);
      db.prepare("INSERT INTO sf_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(version, name, checksum, new Date().toISOString());
    }
    db.exec(`PRAGMA user_version = ${BASE}`);
  });
}

function snapshotStats(path) {
  return ["", "-wal", "-shm", "-journal"].map(suffix => {
    const stat = statSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    assert(stat.isFile(), "--copy requires regular SQLite files");
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs];
  });
}

async function copySnapshot(path, dest) {
  const before = snapshotStats(path);
  const [main, wal, shm, journal] = before;
  assert(main, "--copy source does not exist");
  assert(!journal, "--copy requires a checkpointed file or a WAL database, not a rollback journal");
  if (!wal || !shm) {
    // Even a readOnly SQLite connection can create missing -shm/-wal files. Never open a cold
    // original; stage its bytes (including any detached WAL), refusing a concurrent transition.
    for (const suffix of wal ? ["", "-wal"] : [""]) {
      copyFileSync(path + suffix, dest + suffix, constants.COPYFILE_EXCL);
      // Windows copies the read-only attribute. Make only our new private files writable.
      chmodSync(dest + suffix, 0o600);
    }
    assert.deepEqual(snapshotStats(path), before, "--copy source changed during cold snapshot");
    return;
  }
  const source = openSqlite(path, { readOnly: true });
  try {
    // A plain file copy would lose committed pages that are still in the WAL.
    await backupSqlite(source, dest);
  } finally {
    source.close();
  }
}

function checkLedger(db, version) {
  assert.equal(readPragmaInt(db, "user_version"), version, `expected control v${version}`);
  const rows = db.prepare("SELECT version, name, checksum FROM sf_migrations ORDER BY version").all();
  assert.equal(rows.length, version, `v${version} ledger size`);
  for (const [i, row] of rows.entries()) {
    const expected = migrations[i];
    assert(row.version === expected.version && row.name === expected.name && row.checksum === expected.checksum,
      `migration ledger mismatch at v${expected.version}`);
  }
}

export function checkSessionConflicts(db) {
  // 0046..0076 do not modify membership project, status or session. Fail before the first DDL.
  const duplicate = db.prepare(`SELECT 1 FROM sf_project_memberships
    WHERE status = 'active' AND session_uid IS NOT NULL
    GROUP BY project_id, session_uid HAVING count(*) > 1 LIMIT 1`).get();
  if (duplicate) throw Object.assign(new Error(`${conflict}: duplicate active project/session pair`), { code: conflict });
}

function checkSessionIndexes(db) {
  // Independent of the current SQL text: a changed migration must not change this expectation.
  const indexes = db.prepare("PRAGMA index_list(sf_project_memberships)").all();
  const byName = name => indexes.find(row => row.name === name);
  assert(!byName("uq_sf_member_active_slot"), `${indexMismatch}: legacy slot index still present`);
  for (const [name, unique, columns, predicate] of [
    ["uq_sf_member_active_session", 1, ["project_id", "session_uid"], "status = 'active' AND session_uid IS NOT NULL"],
    ["idx_sf_member_active_bot_role", 0, ["project_id", "bot_id", "role"], "status = 'active'"],
  ]) {
    const index = byName(name);
    const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=?").get(name)?.sql;
    const keys = db.prepare("SELECT name FROM pragma_index_info(?) ORDER BY seqno").all(name).map(r => r.name);
    assert(index?.unique === unique && index.partial === 1, `${indexMismatch}: ${name} unique/partial`);
    assert.deepEqual(keys, columns, `${indexMismatch}: ${name} columns`);
    assert.equal(ddl.match(/\bWHERE\s+([\s\S]+)$/i)?.[1].trim().replace(/\s+/g, " "), predicate,
      `${indexMismatch}: ${name} WHERE`);
  }
}

// Let SQLite parse the original scripts on a clean reference, including triggers and multiline DDL.
// Compare per-file schema deltas against the independently upgraded copy (which may have extra objects).
function schema(db) {
  return new Map(db.prepare(`SELECT type, name, sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name`).all()
    .map(row => [`${row.type}:${row.name}`, row]));
}

function tableColumns(db, table) {
  return db.prepare('SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY name').all(table);
}

function checkObjects(db) {
  const actual = schema(db);
  const ref = openSqlite(":memory:");
  try {
    seedV45(ref);
    let before = schema(ref);
    return pending.map(m => {
      ref.exec(m.sql);
      const after = schema(ref);
      const objects = [];
      for (const [key, row] of after) {
        if (before.get(key)?.sql === row.sql) continue;
        const found = actual.get(key);
        assert(found, `${m.name}: missing ${key}`);
        if (row.type === "table") {
          // A legacy pre-ALTER may change column order, and later files may add more columns.
          const columns = new Map(tableColumns(db, row.name).map(c => [c.name, c]));
          for (const column of tableColumns(ref, row.name)) {
            assert.deepEqual(columns.get(column.name), column, `${m.name}: ${row.name}.${column.name}`);
          }
        } else {
          assert.equal(found.sql, row.sql, `${m.name}: changed ${key}`);
        }
        objects.push(`${before.has(key) ? "~" : "+"}${key}`);
      }
      for (const key of before.keys()) {
        if (after.has(key)) continue;
        assert(!actual.has(key), `${m.name}: expected removed ${key}`);
        objects.push(`-${key}`);
      }
      if (m.version === 51) {
        const missing = db.prepare(`SELECT 1 FROM sf_companion_capability_grants g
          WHERE g.outcome='issued' AND g.consumed_at IS NULL AND NOT EXISTS (
            SELECT 1 FROM sf_audit a WHERE a.action='P0_CUTOVER_LEGACY_OPEN_GRANT' AND a.target_id=g.id
          ) LIMIT 1`).get();
        assert(!missing, "0051: legacy open grant missing cutover audit");
        objects.push("data:sf_audit");
      }
      assert(objects.length, `${m.name}: no verified objects`);
      before = after;
      return `${m.name} (${objects.length}) ${objects.join(", ")}`;
    });
  } finally {
    ref.close();
  }
}

function verifyUpgrade(db) {
  assert.deepEqual(migrations.map(m => m.name), names.control, "source control SQL differs from reviewed manifest");
  assert.equal(baseline.length, BASE);
  assert.equal(pending.length, TARGET - BASE, "unexpected number of control migrations after v45");
  checkLedger(db, BASE);
  checkSessionConflicts(db);
  const first = ensureMigrations(db, "control");
  assert.deepEqual(first, { version: TARGET, applied: TARGET - BASE });
  checkLedger(db, TARGET);
  const changes = () => db.prepare("SELECT total_changes() AS writes, schema_version FROM pragma_schema_version").get();
  const before = changes();
  const second = ensureMigrations(db, "control");
  assert.deepEqual(second, { version: TARGET, applied: 0 });
  assert.deepEqual(changes(), before, "idempotent reopen must not write or change schema");
  const health = verifyMigrations(db, "control");
  assert(health.ok && health.version === TARGET && health.migrationsApplied === TARGET, health.detail);
  assert.deepEqual(db.prepare("PRAGMA integrity_check").all().map(r => r.integrity_check), ["ok"]);
  assert.equal(db.prepare("PRAGMA foreign_key_check").all().length, 0, "foreign_key_check must be empty");
  checkSessionIndexes(db);
  const summary = checkObjects(db);
  for (const line of summary) console.log(line);
  console.log(`[migration] PASS v${BASE}->v${TARGET} applied=${first.applied} second.applied=${second.applied}`
    + ` verifyMigrations=ok integrity_check=ok foreign_key_check=0 migrations=${summary.length}`);
}

function seedDuplicate(db) {
  db.exec(`INSERT INTO sf_projects(project_id, key, name, type, status, created_at, updated_at)
      VALUES ('p', 'fixture', 'fixture', 'code', 'active', 'now', 'now');
    INSERT INTO sf_bots(bot_id, name, scope_kind, scope_id, status, is_flagship, created_at)
      VALUES ('b', 'fixture', 'org', 'org:default', 'active', 0, 'now');
    INSERT INTO sf_sessions(session_uid, host, session_id, bot_id, project_id, opened_at)
      VALUES ('s', 'dsh', 's', 'b', 'p', 'now');
    INSERT INTO sf_project_memberships(membership_id, project_id, bot_id, role, session_uid, created_at, updated_at)
      VALUES ('m1', 'p', 'b', 'pm', 's', 'now', 'now'), ('m2', 'p', 'b', 'worker', 's', 'now', 'now');`);
}

function proveRollback(db) {
  assert.throws(() => ensureMigrations(db, "control"), {
    code: "MIGRATION_PREALTER_MISMATCH", version: 48, table: "sf_avatar_jobs", column: "fencing_epoch",
  });
  assert.equal(db.isTransaction, false);
  checkLedger(db, 47); // 0046/47 committed; all 0048 changes (including earlier ALTER/CREATE) rolled back.
  assert(!schema(db).has("table:sf_avatar_fence_sequence"));
  assert(!tableColumns(db, "sf_avatar_endpoints").some(c => c.name === "fencing_epoch"));
  assert(tableColumns(db, "sf_avatar_jobs").some(c => c.name === "fencing_epoch"));
}

function selfTest(dir) {
  const index = "CREATE UNIQUE INDEX uq_sf_member_active_session ON sf_project_memberships";
  const cases = [
    ["duplicate", seedDuplicate, conflict],
    ["prealter", db => db.exec("ALTER TABLE sf_avatar_jobs ADD COLUMN fencing_epoch INTEGER"),
      "MIGRATION_PREALTER_MISMATCH: v48 sf_avatar_jobs.fencing_epoch"],
    ["missing-where", db => db.exec(`${index}(project_id, session_uid)`), `${indexMismatch}: uq_sf_member_active_session unique/partial`],
    ["missing-column", db => db.exec(`${index}(project_id) WHERE status = 'active' AND session_uid IS NOT NULL`),
      `${indexMismatch}: uq_sf_member_active_session columns`],
  ];
  for (const [label, mutate, reason] of cases) {
    const path = join(dir, `${label}.sqlite`);
    const db = openSqlite(path);
    try {
      seedV45(db);
      mutate(db);
      // Run the real CLI against an open WAL. A crash, unrelated assertion or timeout is not a red proof.
      const child = spawnSync(process.execPath, [self, "--copy", path], { encoding: "utf8", timeout: 60_000 });
      if (child.error) throw child.error;
      assert.equal(child.status, 1, `${label}: unexpected exit status`);
      assert(child.stderr.includes(`[migration] FAIL ${reason}`), `${label}: wrong failure: ${child.stderr.slice(0, 300)}`);
      checkLedger(db, BASE);
      if (label === "prealter") proveRollback(db); // separate disposable input, never a user's copy
      console.log(`[self-test] ${label} EXIT=1 ${reason}${label === "prealter" ? " rollback=ok" : ""}`);
    } finally {
      db.close();
    }
  }
  console.log(`[self-test] PASS ${cases.length}/${cases.length}`);
}

async function main(args) {
  const test = args.length === 1 && args[0] === "--self-test";
  const copy = args.length === 2 && args[0] === "--copy" && args[1] && !args[1].startsWith("--");
  if (args.length && !test && !copy) throw new Error("usage: verify-3.0-migration-45-77.mjs [--copy <control.sqlite> | --self-test]");
  const dir = mkdtempSync(join(tmpdir(), "sf-migration-45-77-"));
  try {
    const dest = join(dir, "control.sqlite");
    if (copy) await copySnapshot(realpathSync(args[1]), dest);
    const db = openSqlite(dest);
    try {
      if (!copy) seedV45(db);
      verifyUpgrade(db);
    } finally {
      db.close();
    }
    if (test) selfTest(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === self) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`[migration] FAIL ${error.message}`);
    process.exitCode = 1;
  });
}
