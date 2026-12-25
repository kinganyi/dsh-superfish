import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { M5ExecutorsPolicyStore } from "../src/storage/m5-executors-policy-store.ts";
import { ensureMigrations, loadMigrations, verifyMigrations } from "../src/storage/migrator.ts";
import { openSqlite, readPragmaInt, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const migrations = loadMigrations("control");
const latest = migrations[migrations.length - 1]!.version;
const migration = (version: number) => migrations.find((m) => m.version === version)!;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

// Use real, isolated WAL files so verifyMigrations checks the same pragmas as a deployed database.
function beforeMigration(target: number): SqlDatabase {
  const dir = mkdtempSync(join(tmpdir(), "sf-prealter-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  const db = openSqlite(join(dir, "control.sqlite"));
  cleanups.push(() => db.close());
  for (const m of migrations.filter((m) => m.version < target)) {
    db.exec(m.sql);
    db.prepare("INSERT OR REPLACE INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
      .run(m.version, m.name, m.checksum, new Date().toISOString());
  }
  db.exec(`PRAGMA user_version = ${target - 1}; PRAGMA foreign_keys = ON;`);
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

describe("pre-applied control columns without migration ledger entries", () => {
  it("upgrades an untouched v47 database with the original full SQL bodies", () => {
    const db = beforeMigration(48);
    const bodies: string[] = [];
    const exec = db.exec.bind(db);
    db.exec = (sql) => { bodies.push(sql); exec(sql); };
    upgrade(db, 48);
    expect(bodies).toEqual(expect.arrayContaining([migration(48).sql, migration(50).sql, migration(55).sql]));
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
