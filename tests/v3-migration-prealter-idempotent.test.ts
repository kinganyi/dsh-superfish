import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { M5ExecutorsPolicyStore } from "../src/storage/m5-executors-policy-store.ts";
import { ensureMigrations, loadMigrations, splitSqlStatements, verifyMigrations } from "../src/storage/migrator.ts";
import { openSqlite, readPragmaInt, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const migrations = loadMigrations("control");
const latest = migrations[migrations.length - 1]!.version;
const migration = (version: number) => migrations.find((m) => m.version === version)!;
const connections: SqlDatabase[] = [];
let sandbox: string;
let serial = 0;
beforeAll(() => { sandbox = mkdtempSync(join(tmpdir(), "sf-prealter-")); });
afterEach(() => {
  while (connections.length) connections.pop()!.close();
});
afterAll(() => rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));

// Cache only fully closed seed files; every test gets a fresh, private copy with real WAL + FK.
function beforeMigration(target: number): SqlDatabase {
  const seed = join(sandbox, `before-${target}.sqlite`);
  if (!existsSync(seed)) {
    const db = openSqlite(seed);
    try {
      for (const m of migrations.filter((m) => m.version < target)) {
        db.exec(m.sql);
        db.prepare("INSERT OR REPLACE INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
          .run(m.version, m.name, m.checksum, new Date().toISOString());
      }
      db.exec(`PRAGMA user_version = ${target - 1}`);
    } finally {
      db.close();
    }
  }
  const path = join(sandbox, `control-${++serial}.sqlite`);
  copyFileSync(seed, path);
  const db = openSqlite(path);
  connections.push(db);
  expect(readPragmaInt(db, "user_version")).toBe(target - 1);
  expect(readPragmaInt(db, "foreign_keys")).toBe(1);
  return db;
}

function upgrade(db: SqlDatabase, target: number): void {
  const { name, checksum } = migration(target);
  expect(ensureMigrations(db, "control")).toEqual({
    applied: migrations.filter((m) => m.version >= target).length, version: latest,
  });
  expect(db.prepare("SELECT name, checksum FROM sf_migrations WHERE version = ?").get(target)).toEqual({ name, checksum });
  expect(readPragmaInt(db, "user_version")).toBe(latest);
  expect(verifyMigrations(db, "control").ok).toBe(true);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(ensureMigrations(db, "control")).toEqual({ applied: 0, version: latest });
}

// Mirror only AvatarService.ensureLeaseFenceSchema's four ALTERs, deliberately not its backfills.
function prealterAvatar(db: SqlDatabase): void {
  db.exec(`
    ALTER TABLE sf_avatar_endpoints ADD COLUMN fencing_epoch INTEGER NOT NULL DEFAULT 0 CHECK (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0);
    ALTER TABLE sf_avatar_jobs ADD COLUMN fencing_epoch INTEGER CHECK (fencing_epoch IS NULL OR (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0));
    ALTER TABLE sf_avatar_jobs ADD COLUMN review_state TEXT CHECK (review_state IS NULL OR review_state IN ('indeterminate_review', 'abandoned_quarantined'));
    ALTER TABLE sf_avatar_jobs ADD COLUMN review_entered_at TEXT;
  `);
}

// Keep FK enforcement enabled for both the legacy rows and the migration itself.
function seedLegacyJob(db: SqlDatabase): void {
  db.exec(`
    INSERT INTO sf_projects (project_id, key, name, type, created_at, updated_at)
      VALUES ('p', 'demo', 'Demo', 'code', 't', 't');
    INSERT INTO sf_bots (bot_id, name, scope_kind, scope_id, created_at) VALUES ('b', 'bot', 'project', 'p', 't');
    INSERT INTO sf_sessions (session_uid, host, session_id, bot_id, project_id, opened_at)
      VALUES ('s', 'dsh', 'session', 'b', 'p', 't');
    INSERT INTO sf_project_memberships (membership_id, project_id, bot_id, role, session_uid, created_at, updated_at)
      VALUES ('m', 'p', 'b', 'worker', 's', 't', 't');
    INSERT INTO sf_runtime_nodes (node_id, name, host, ssh_user, work_dir, created_at, updated_at)
      VALUES ('n', 'node', 'fixture.invalid', 'fixture', 'work', 't', 't');
    INSERT INTO sf_avatar_endpoints (endpoint_id, membership_id, project_id, bot_id, local_session_uid, node_id,
      remote_dsh_home, remote_profile, workspace_dir, fencing_token, created_at, updated_at)
      VALUES ('ep', 'm', 'p', 'b', 's', 'n', 'home', 'profile', 'workspace', 17, 't', 't');
  `);
  const hash = "sha256:" + "a".repeat(64);
  db.prepare(`INSERT INTO sf_avatar_jobs (job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid,
    task_ordinal, objective, context_bundle_json, context_bundle_sha256, idempotency_key, idempotency_hash, created_at, updated_at)
    VALUES ('job', 'ep', 'm', 'p', 'b', 's', 1, 'fixture', '{}', ?, 'idem', ?, 't', 't')`).run(hash, hash);
  expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

function epochs(db: SqlDatabase) {
  return db.prepare(`SELECT e.fencing_epoch AS endpoint, j.fencing_epoch AS job, s.value AS sequence
    FROM sf_avatar_endpoints e JOIN sf_avatar_jobs j USING (endpoint_id)
    JOIN sf_avatar_fence_sequence s ON s.name = 'global' WHERE j.job_id = 'job'`).get();
}

function prealterOutbound(db: SqlDatabase): string {
  const store = new M5ExecutorsPolicyStore({ controlDb: db, memoryDb: db, corpusDb: db, dataDir: "" });
  const { approvalId } = store.createOutboundApproval({
    executorId: "fixture", requestedBy: "bot", summary: "fixture", boundActionDigest: "a".repeat(64),
  });
  expect(store.approveOutboundRequest(approvalId, "owner")).toBe(true);
  expect(store.revokePolicy("missing")).toBeNull(); // invokes the actual three revocation ALTERs
  for (const table of ["sf_avatar_jobs", "sf_avatar_bridge_grants", "sf_avatar_bridge_requests"]) {
    expect(db.prepare("SELECT name FROM pragma_table_info(?) WHERE name='revocation_pending'").get(table)).toBeDefined();
  }
  return approvalId;
}

function approvalTriggers(db: SqlDatabase): unknown[] {
  return db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sf_approvals' ORDER BY name")
    .all().map((row) => row.name);
}

describe("SQLite migration statement boundaries", () => {
  it("0048 has exactly nine ordered statements", () => {
    const sql = splitSqlStatements(migration(48).sql);
    const prefixes = [
      "ALTER TABLE sf_avatar_endpoints ADD COLUMN fencing_epoch", "UPDATE sf_avatar_endpoints SET fencing_epoch",
      "CREATE TABLE IF NOT EXISTS sf_avatar_fence_sequence", "INSERT OR IGNORE INTO sf_avatar_fence_sequence",
      "UPDATE sf_avatar_fence_sequence", "ALTER TABLE sf_avatar_jobs ADD COLUMN fencing_epoch", "UPDATE sf_avatar_jobs",
      "ALTER TABLE sf_avatar_jobs ADD COLUMN review_state", "ALTER TABLE sf_avatar_jobs ADD COLUMN review_entered_at",
    ];
    expect(sql).toHaveLength(9);
    prefixes.forEach((prefix, i) => expect(sql[i]?.startsWith(prefix)).toBe(true));
  });

  it("0050 has 15 top-level statements including three complete triggers with 3/1/1 RAISE statements", () => {
    const sql = splitSqlStatements(migration(50).sql);
    expect(sql).toHaveLength(15);
    expect(sql.map((stmt) => stmt.split(/\s/)[0])).toEqual([
      "ALTER", "ALTER", "ALTER", "CREATE", "CREATE", "CREATE", "CREATE", "INSERT", "CREATE", "CREATE",
      "ALTER", "ALTER", "ALTER", "CREATE", "ANALYZE",
    ]);
    const triggers = sql.filter((stmt) => stmt.startsWith("CREATE TRIGGER"));
    expect(triggers).toHaveLength(3);
    expect(triggers.map((stmt) => stmt.match(/SELECT RAISE/g)?.length)).toEqual([3, 1, 1]);
    for (const trigger of triggers) expect(trigger).toMatch(/;\s*END$/);
  });

  it("keeps escaped quotes, comment markers and semicolons in strings and quoted identifiers", () => {
    const insert = "INSERT INTO [x;y] VALUES ('it''s a;--b/*c*/')";
    const query = 'SELECT "a"";--b", `x``;/*y*/`, [;] FROM [x;y]';
    expect(splitSqlStatements(`; -- ;\r\n ${insert}; /* ; ' */ ${query}; ; -- tail;`)).toEqual([insert, query]);
    expect(splitSqlStatements("/* ; */ -- ' ;\n ;")).toEqual([]);
    expect(splitSqlStatements("SELECT 'a;b'")).toEqual(["SELECT 'a;b'"]);
  });

  it("does not close a TEMP trigger on CASE ... END, a fake terminator or internal comments", () => {
    const db = openSqlite(":memory:");
    connections.push(db);
    const sql = splitSqlStatements(`
      CREATE TABLE sample (n INTEGER);
      CrEaTe /* ; */ TEMP TRIGGER test AFTER INSERT ON sample BEGIN
        SELECT CASE WHEN NEW.n=1 THEN '; END;' ELSE 'still;here' END;
        -- END; not a terminator
        SELECT RAISE(ABORT, 'stop;now') WHERE NEW.n=2;
      END /* ; */ ;
      INSERT INTO sample VALUES (1);
    `);
    expect(sql).toHaveLength(3);
    for (const stmt of sql) db.exec(stmt);
    expect(() => db.exec("INSERT INTO sample VALUES (2)")).toThrow(/stop;now/);
    expect(db.prepare("SELECT n FROM sample").all()).toEqual([{ n: 1 }]);
  });
});

describe("pre-applied control columns without migration ledger entries", () => {
  it("upgrades an untouched v47 database with the original full SQL bodies", () => {
    const db = beforeMigration(48);
    const bodies: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql) => { bodies.push(sql); exec(sql); };
    upgrade(db, 48);
    expect(bodies).toEqual(expect.arrayContaining(migrations.filter((m) => m.version >= 48).map((m) => m.sql)));
  });

  it("0048 accepts all four runtime columns and produces the clean column definitions", () => {
    const db = beforeMigration(48);
    prealterAvatar(db);
    upgrade(db, 48);
    const clean = beforeMigration(48);
    upgrade(clean, 48);
    for (const table of ["sf_avatar_endpoints", "sf_avatar_jobs"]) {
      const info = "SELECT * FROM pragma_table_info(?) ORDER BY cid";
      expect(db.prepare(info).all(table)).toEqual(clean.prepare(info).all(table));
    }
  });

  it("0048 backfills a real endpoint and job and seeds the same global fence as a clean upgrade", () => {
    const db = beforeMigration(48);
    const clean = beforeMigration(48);
    seedLegacyJob(db);
    seedLegacyJob(clean);
    prealterAvatar(db);
    expect(db.prepare("SELECT fencing_epoch FROM sf_avatar_endpoints").get()).toEqual({ fencing_epoch: 0 });
    expect(db.prepare("SELECT fencing_epoch FROM sf_avatar_jobs").get()).toEqual({ fencing_epoch: null });
    upgrade(db, 48);
    upgrade(clean, 48);
    expect(epochs(db)).toEqual({ endpoint: 17, job: 17, sequence: 17 });
    expect(epochs(db)).toEqual(epochs(clean));
  });

  it("0048 does not lower a newer endpoint, a claimed job epoch, or an existing global sequence", () => {
    const db = beforeMigration(48);
    seedLegacyJob(db);
    prealterAvatar(db);
    db.exec(`UPDATE sf_avatar_endpoints SET fencing_epoch=21;
      UPDATE sf_avatar_jobs SET fencing_epoch=19;
      ${splitSqlStatements(migration(48).sql)[2]};
      INSERT INTO sf_avatar_fence_sequence (name,value) VALUES ('global',42)`);
    upgrade(db, 48);
    expect(epochs(db)).toEqual({ endpoint: 21, job: 19, sequence: 42 });
  });

  it("0048/0050 accept partial, reformatted prealters and run the remaining ADDs, seeds, indexes and ANALYZE", () => {
    const db = beforeMigration(48);
    db.exec(`ALTER TABLE [sf_avatar_jobs] ADD COLUMN [review_entered_at] text;
      ALTER TABLE "sf_approvals" ADD COLUMN "consumed_by_action" text
      check( [consumed_by_action] is null /* ; not syntax */ or LENGTH(\`consumed_by_action\`)>0 );`);
    const executed: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql) => { executed.push(sql); exec(sql); };
    upgrade(db, 48);
    expect(executed).toContain("ANALYZE");
    expect(db.prepare("SELECT value FROM sf_meta WHERE key='policy_epoch'").get()).toEqual({ value: "0" });
    expect(db.prepare("SELECT * FROM sf_policy_revocation_commands").all()).toEqual([]);
    expect(approvalTriggers(db)).toHaveLength(3);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
    expect(indexes).toEqual(expect.arrayContaining([
      "idx_sf_approvals_outbound_bound", "idx_policy_revocation_commands_status", "idx_sf_avatar_jobs_revocation_pending",
    ]));
    const columns = db.prepare("SELECT name FROM pragma_table_info('sf_approvals')").all().map((r) => r.name);
    expect(columns).toEqual(expect.arrayContaining(["consumed_at", "consumed_by_action", "bound_action_digest"]));
    const job = db.prepare("SELECT name FROM pragma_table_info('sf_avatar_jobs')").all().map((r) => r.name);
    expect(job).toEqual(expect.arrayContaining(["fencing_epoch", "review_state", "review_entered_at", "revocation_pending"]));
  });

  it.each([
    ["wrong type", "review_entered_at BLOB"],
    ["extra NOT NULL", "review_entered_at TEXT NOT NULL DEFAULT 'now'"],
    ["unexpected default", "review_entered_at TEXT DEFAULT 'now'"],
    ["case-sensitive literals", "review_state TEXT CHECK (review_state IS NULL OR review_state IN ('INDETERMINATE_REVIEW', 'abandoned_quarantined'))"],
    ["weakened nested CHECK", "fencing_epoch INTEGER CHECK (fencing_epoch IS NULL OR (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0) OR 1)"],
  ])("0048 rejects %s and undoes prior backfill and sequence creation", (_reason, def) => {
    const db = beforeMigration(48);
    seedLegacyJob(db);
    db.exec(`ALTER TABLE sf_avatar_jobs ADD COLUMN ${def}`);
    db.exec(splitSqlStatements(migration(48).sql)[0]!);
    expect(() => ensureMigrations(db, "control")).toThrow(/MIGRATION_PREALTER_MISMATCH.*v48.*sf_avatar_jobs\./);
    expect(db.prepare("SELECT fencing_epoch FROM sf_avatar_endpoints").get()).toEqual({ fencing_epoch: 0 });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='sf_avatar_fence_sequence'").get()).toBeUndefined();
    expect(readPragmaInt(db, "user_version")).toBe(47);
    expect(db.prepare("SELECT version FROM sf_migrations WHERE version >= 48").all()).toEqual([]);
  });

  it("0048 refuses a nullable fencing_epoch even with the correct default and CHECK", () => {
    const db = beforeMigration(48);
    db.exec(`ALTER TABLE sf_avatar_endpoints ADD COLUMN fencing_epoch INTEGER DEFAULT 0
      CHECK (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0)`);
    expect(() => ensureMigrations(db, "control")).toThrow(/MIGRATION_PREALTER_MISMATCH.*sf_avatar_endpoints\.fencing_epoch/);
    expect(readPragmaInt(db, "user_version")).toBe(47);
  });

  it("0050 ignores constraint lookalikes embedded in a different column's literal", () => {
    const db = beforeMigration(50);
    db.exec(`ALTER TABLE sf_approvals ADD COLUMN consumed_at TEXT;
      ALTER TABLE sf_approvals ADD COLUMN hint TEXT DEFAULT 'CHECK (consumed_at IS NULL OR length(consumed_at) > 0)'`);
    expect(() => ensureMigrations(db, "control")).toThrow(/MIGRATION_PREALTER_MISMATCH.*sf_approvals\.consumed_at/);
  });

  it("0050 rolls back three triggers, all prior DDL and policy_epoch on a late default mismatch", () => {
    const db = beforeMigration(50);
    db.exec(`ALTER TABLE sf_avatar_bridge_requests ADD COLUMN revocation_pending INTEGER NOT NULL DEFAULT 1
      CHECK (revocation_pending IN (0, 1))`);
    const schema = () => db.prepare("SELECT name, sql FROM sqlite_master ORDER BY name").all();
    const original = schema();
    expect(() => ensureMigrations(db, "control")).toThrow(expect.objectContaining({
      code: "MIGRATION_PREALTER_MISMATCH", version: 50, table: "sf_avatar_bridge_requests", column: "revocation_pending",
    }));
    expect(schema()).toEqual(original);
    expect(approvalTriggers(db)).toEqual([]);
    expect(db.prepare("SELECT value FROM sf_meta WHERE key='policy_epoch'").get()).toBeUndefined();
    expect(readPragmaInt(db, "user_version")).toBe(49);
    expect(db.prepare("SELECT version FROM sf_migrations WHERE version >= 50").all()).toEqual([]);
  });

  it("0055 retains the single-ADD no-op and books its original checksum without re-executing it", () => {
    const db = beforeMigration(55);
    db.exec(migration(55).sql);
    const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='sf_project_memberships'");
    const original = sql.get();
    upgrade(db, 55);
    expect(sql.get()).toEqual(original);
  });

  it("0050 enforces all three CHECKs immediately on the runtime prealter path", () => {
    const db = beforeMigration(50);
    prealterOutbound(db);
    for (const field of ["consumed_at", "consumed_by_action", "bound_action_digest"]) {
      expect(() => db.exec(`UPDATE sf_approvals SET ${field} = ''`)).toThrow(/CHECK constraint failed/);
    }
  });

  it("0050 upgrades all six M5 runtime columns and actually enforces each trigger", () => {
    const db = beforeMigration(50);
    const id = prealterOutbound(db);
    expect(approvalTriggers(db)).toEqual([]);
    upgrade(db, 50);
    expect(approvalTriggers(db)).toEqual([
      "trg_sf_approvals_bound_digest_immutable", "trg_sf_approvals_consumed_immutable", "trg_sf_approvals_outbound_consume_guard",
    ]);
    const update = (set: string) => db.prepare(`UPDATE sf_approvals SET ${set} WHERE approval_id=?`).run(id);
    expect(() => update("consumed_at='now'")).toThrow(/OUTBOUND_APPROVAL_CONSUMER_REQUIRED/);
    expect(() => update(`bound_action_digest='${"b".repeat(64)}'`)).toThrow(/OUTBOUND_APPROVAL_BINDING_IMMUTABLE/);
    expect(update("consumed_at='now', consumed_by_action='send'").changes).toBe(1);
    expect(() => update("consumed_by_action='other'")).toThrow(/OUTBOUND_APPROVAL_CONSUMED_IMMUTABLE/);
  });

  it("0050 rejects a legacy bare TEXT prealter and rolls back the earlier ADD and ledger", () => {
    const db = beforeMigration(50);
    db.exec("ALTER TABLE sf_approvals ADD COLUMN consumed_by_action TEXT");
    const info = () => db.prepare("PRAGMA table_info(sf_approvals)").all();
    const before = info();
    expect(() => ensureMigrations(db, "control")).toThrow(/MIGRATION_PREALTER_MISMATCH.*v50.*sf_approvals\.consumed_by_action/);
    expect(info()).toEqual(before);
    expect(approvalTriggers(db)).toEqual([]);
    expect(db.prepare("SELECT version FROM sf_migrations WHERE version >= 50").all()).toEqual([]);
    expect(readPragmaInt(db, "user_version")).toBe(49);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});
