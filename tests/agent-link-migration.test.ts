/**
 * Control v83 (0083_v98_agent_links.sql) migration gate.
 *
 * Only throwaway SQLite databases under the OS temp dir are used — never the real data dir.
 *
 * `ensureMigrations(db, kind)` has no version-limit parameter: it always walks every file returned
 * by `loadMigrations(kind)` (verified in src/storage/migrator.ts). A "v82-only" synthetic control
 * database is therefore built by replaying the official migration list 0001..0082 with the same
 * per-file logic as ensureMigrations:
 *   - one `inImmediateTx` per file: execute the SQL -> `PRAGMA foreign_key_check` when the file
 *     declares `-- @disable-foreign-keys` -> insert the genuine ledger row
 *     (version, name, checksum from loadMigrations) -> advance `PRAGMA user_version`;
 *   - migrations carrying `-- @disable-foreign-keys` toggle foreign_keys OFF before the
 *     transaction and restore the connection's original state in `finally`.
 * The 82 -> 83 upgrade itself runs through the real ensureMigrations / verifyMigrations exports.
 */
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { checkMigrationFiles, parseManifest } from "../scripts/lib/migration-manifest-check.mjs";
import { ensureMigrations, hasPendingMigrations, loadMigrations, verifyMigrations } from "../src/storage/migrator.ts";
import { inImmediateTx, openSqlite, readPragmaInt, type SqlDatabase } from "../src/storage/sqlite-engine.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CONTROL_V82 = "0082_v97_prompt_catalog.sql";
const CONTROL_V83 = "0083_v98_agent_links.sql";
const LINK_TABLES = [
  "sf_agent_link_bindings", "sf_agent_link_requests", "sf_agent_link_targets", "sf_agent_link_turns",
];
const LINK_INDEXES = [
  "idx_sf_agent_link_bindings_active_request",
  "idx_sf_agent_link_bindings_target",
  "idx_sf_agent_link_requests_session",
  "idx_sf_agent_link_targets_locator",
  "idx_sf_agent_link_targets_one_active",
  "idx_sf_agent_link_turns_once",
];
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

let sandbox = "";
const openDbs: SqlDatabase[] = [];
const serial = { n: 0 };

beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "sf-agent-link-migration-"));
});

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch { /* ignore */ }
  }
});

afterAll(() => {
  if (sandbox && dirname(sandbox) === tmpdir() && basename(sandbox).startsWith("sf-agent-link-migration-")) {
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

function freshDb(name = `control-${++serial.n}.sqlite`): SqlDatabase {
  const db = openSqlite(join(sandbox, name));
  openDbs.push(db);
  return db;
}

/** Mirrors migrator.ts's private hasDisableForeignKeysDirective (first 10 lines, comment block). */
function disablesForeignKeys(sql: string): boolean {
  const lines = sql.split("\n");
  for (let i = 0; i < Math.min(lines.length, 10); i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    if (/^--\s*@disable-foreign-keys\b/i.test(trimmed)) return true;
    if (!trimmed.startsWith("--")) break;
  }
  return false;
}

/** Replays the official control migrations 0001..ceiling with ensureMigrations' per-file logic. */
function migrateLikeEnsureThrough(db: SqlDatabase, ceiling: number): void {
  const migrations = loadMigrations("control");
  expect(migrations.filter((m) => m.version <= 83).map((m) => m.version))
    .toEqual(Array.from({ length: 83 }, (_, index) => index + 1));
  for (const mig of migrations.filter((m) => m.version <= ceiling)) {
    const applyInTx = () => {
      db.exec(mig.sql);
      if (disablesForeignKeys(mig.sql)) {
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      }
      db.prepare("INSERT INTO sf_migrations (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)")
        .run(mig.version, mig.name, mig.checksum, "2026-12-28T00:00:00.000Z");
      if (mig.version > readPragmaInt(db, "user_version")) {
        db.exec(`PRAGMA user_version = ${String(mig.version)}`);
      }
    };
    if (disablesForeignKeys(mig.sql)) {
      const previousFkState = readPragmaInt(db, "foreign_keys");
      expect(previousFkState).toBe(1);
      db.exec("PRAGMA foreign_keys = OFF;");
      try {
        inImmediateTx(db, applyInTx);
      } finally {
        db.exec(`PRAGMA foreign_keys = ${previousFkState === 0 ? "OFF" : "ON"};`);
      }
    } else {
      inImmediateTx(db, applyInTx);
    }
  }
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "bigint") return { $bigint: value.toString() };
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("hex") };
  return value;
}

function canonicalRow(row: Record<string, unknown>): string {
  return JSON.stringify(Object.keys(row).sort().map((key) => [key, normalizeValue(row[key])]));
}

/** Row count + deterministic content hash for every non-ledger table currently in the database. */
function snapshotTables(db: SqlDatabase): Record<string, { rows: number; sha256: string }> {
  const tables = db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name NOT LIKE 'sqlite_%' AND name <> 'sf_migrations' ORDER BY name`).all().map((row) => String(row.name));
  const snapshot: Record<string, { rows: number; sha256: string }> = {};
  for (const table of tables) {
    const rows = db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all()
      .map(canonicalRow).sort();
    snapshot[table] = {
      rows: rows.length,
      sha256: createHash("sha256").update(rows.join("\n"), "utf8").digest("hex"),
    };
  }
  return snapshot;
}

function seedBusinessRows(db: SqlDatabase): void {
  db.exec(`
    INSERT INTO sf_meta (key, value, updated_at) VALUES
      ('fixture.keep.alpha', '迁移前保留-α', '2026-12-28T00:00:00.000Z'),
      ('fixture.keep.json', '{"keep":true}', '2026-12-28T00:00:00.000Z');
    INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES
      ('fixture.keep.setting', '{"enabled":true,"text":"保留"}', '2026-12-28T00:00:00.000Z', 'fixture'),
      ('fixture.keep.list', '[1,2,3]', '2026-12-28T00:00:00.000Z', 'fixture');
    INSERT INTO sf_projects (project_id, key, name, type, created_at, updated_at) VALUES
      ('fixture-project', 'fixture-key', '合成项目-迁移保留', 'code', '2026-12-28T00:00:00.000Z', '2026-12-28T00:00:00.000Z');
  `);
}

function buildV82(db: SqlDatabase): void {
  migrateLikeEnsureThrough(db, 82);
  seedBusinessRows(db);
}

function linkTables(db: SqlDatabase): string[] {
  return db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'table'
    AND name LIKE 'sf_agent_link_%' ORDER BY name`).all().map((row) => String(row.name));
}

describe("control v83 (0083_v98_agent_links.sql) upgrade from a real v82 baseline", () => {
  it("upgrades 82 -> 83 with exactly one genuine ledger row, preserves every table and is idempotent", () => {
    const db = freshDb();
    buildV82(db);

    const migrations = loadMigrations("control");
    const mig82 = migrations.find((m) => m.version === 82)!;
    const mig83 = migrations.find((m) => m.version === 83)!;
    expect(mig82.name).toBe(CONTROL_V82);
    expect(mig83.name).toBe(CONTROL_V83);
    expect(mig83.checksum).toMatch(/^[0-9a-f]{64}$/);

    // Baseline is a genuine v82 database: ledger rows 1..82 with real checksums, no 0083 objects.
    expect(readPragmaInt(db, "user_version")).toBe(82);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(82);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 82").get()?.name).toBe(CONTROL_V82);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 83").get()).toBeUndefined();
    expect(db.prepare("SELECT version, name, checksum FROM sf_migrations ORDER BY version").all())
      .toEqual(migrations.filter((m) => m.version <= 82).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum })));
    expect(linkTables(db)).toEqual([]);
    expect(hasPendingMigrations(db, "control")).toBe(true);
    const beforeHealth = verifyMigrations(db, "control");
    expect(beforeHealth.ok).toBe(false);
    expect(beforeHealth.version).toBe(82);
    expect(beforeHealth.migrationsApplied).toBe(82);
    expect(beforeHealth.detail).toBe(`Pending migration v83 (${CONTROL_V83})`);

    const before = snapshotTables(db);
    expect(before["sf_meta"]?.rows).toBeGreaterThanOrEqual(2);
    expect(before["sf_settings_kv"]?.rows).toBeGreaterThanOrEqual(2);
    expect(before["sf_projects"]?.rows).toBeGreaterThanOrEqual(1);
    expect(Object.keys(before).some((table) => table.startsWith("sf_agent_link_"))).toBe(false);

    const first = ensureMigrations(db, "control");
    expect(first).toEqual({ applied: 1, version: 83 });
    expect(readPragmaInt(db, "user_version")).toBe(83);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(83);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 82").get()?.name).toBe(CONTROL_V82);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 83").get()?.name).toBe(CONTROL_V83);
    expect(db.prepare("SELECT checksum FROM sf_migrations WHERE version = 83").get()?.checksum).toBe(mig83.checksum);

    expect(linkTables(db)).toEqual(LINK_TABLES);
    expect(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'index'
      AND name LIKE 'idx_sf_agent_link_%' ORDER BY name`).all().map((row) => String(row.name))).toEqual(LINK_INDEXES);
    const uniqueActive = db.prepare("PRAGMA index_list(sf_agent_link_targets)").all()
      .find((row) => row.name === "idx_sf_agent_link_targets_one_active");
    expect(uniqueActive).toBeDefined();
    expect(Number(uniqueActive?.unique)).toBe(1);
    expect(Number(uniqueActive?.partial)).toBe(1);
    const oneActiveSql = String(db.prepare(`SELECT sql FROM sqlite_schema
      WHERE type = 'index' AND name = 'idx_sf_agent_link_targets_one_active'`).get()?.sql ?? "");
    expect(oneActiveSql).toMatch(/CREATE UNIQUE INDEX/);
    expect(oneActiveSql).toMatch(/WHERE status = 'active'/);

    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const health = verifyMigrations(db, "control");
    expect(health.ok).toBe(true);
    expect(health.version).toBe(83);
    expect(health.migrationsApplied).toBe(83);

    // Every pre-existing non-ledger table keeps its exact row count and content hash.
    const after = snapshotTables(db);
    for (const [table, fingerprint] of Object.entries(before)) {
      expect(after[table], table).toEqual(fingerprint);
    }
    expect(Object.keys(after).filter((table) => !table.startsWith("sf_agent_link_"))).toEqual(Object.keys(before));
    for (const table of LINK_TABLES) {
      expect(after[table], table).toEqual({ rows: 0, sha256: EMPTY_SHA256 });
    }

    // A second run is a pure no-op: no new ledger row, no write, identical data.
    const second = ensureMigrations(db, "control");
    expect(second).toEqual({ applied: 0, version: 83 });
    expect(readPragmaInt(db, "user_version")).toBe(83);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(83);
    expect(snapshotTables(db)).toEqual(after);
  });
});

describe("0083 constraints", () => {
  it("rejects missing bindings and invalid app/tier/mode/status/kind values, and enforces the one-active partial index", () => {
    const db = freshDb();
    expect(ensureMigrations(db, "control")).toEqual({ applied: 83, version: 83 });

    const bindingColumns = "session_uid, app, device_id, profile_id, workspace, tier, mode, created_at, updated_at";
    const insertBinding = (sessionUid: string, overrides: { app?: string; tier?: string; mode?: string; status?: string | null } = {}) => {
      const values = [
        sessionUid, overrides.app ?? "dsh", "device-1", "profile-1", "workspace-1",
        overrides.tier ?? "sidebar", overrides.mode ?? "self",
        "2026-12-28T00:00:00.000Z", "2026-12-28T00:00:00.000Z",
      ];
      if (overrides.status !== undefined) {
        return db.prepare(`INSERT INTO sf_agent_link_bindings (${bindingColumns}, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(...values, overrides.status);
      }
      return db.prepare(`INSERT INTO sf_agent_link_bindings (${bindingColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...values);
    };
    expect(() => insertBinding("bad-app", { app: "not-an-app" })).toThrow(/CHECK constraint failed/);
    expect(() => insertBinding("bad-tier", { tier: "not-a-tier" })).toThrow(/CHECK constraint failed/);
    expect(() => insertBinding("bad-mode", { mode: "not-a-mode" })).toThrow(/CHECK constraint failed/);
    expect(() => insertBinding("bad-status", { status: "not-a-status" })).toThrow(/CHECK constraint failed/);

    const insertTurn = (sessionUid: string, seq: number, role: string) => db.prepare(`INSERT INTO sf_agent_link_turns
      (session_uid, generation, seq, role, text, event_id, created_at)
      VALUES (?, 1, ?, ?, 'x', ?, '2026-12-28T00:00:00.000Z')`)
      .run(sessionUid, seq, role, `evt-${sessionUid}-${String(seq)}-${role}`);
    // Nonexistent binding + illegal role: rejected; the FK is also proven separately with a legal role.
    expect(() => insertTurn("missing-session", 1, "tool")).toThrow();
    expect(() => insertTurn("missing-session", 1, "user")).toThrow(/FOREIGN KEY constraint failed/);

    insertBinding("sess-1");
    insertBinding("sess-2");
    // Valid binding: role outside ('user','assistant') still fails on CHECK.
    insertTurn("sess-1", 1, "user");
    expect(() => insertTurn("sess-1", 2, "tool")).toThrow(/CHECK constraint failed/);
    expect(() => insertTurn("sess-1", 0, "user")).toThrow(/CHECK constraint failed/);

    const insertRequest = (requestId: string, status: string, kind = "turn") => db.prepare(`INSERT INTO sf_agent_link_requests
      (request_id, session_uid, generation, kind, payload_hash, status, created_at, updated_at)
      VALUES (?, 'sess-1', 1, ?, 'payload-hash', ?, 't', 't')`).run(requestId, kind, status);
    expect(() => insertRequest("req-bad-status", "bogus")).toThrow(/CHECK constraint failed/);
    expect(() => insertRequest("req-bad-kind", "claimed", "not-turn")).toThrow(/CHECK constraint failed/);
    expect(() => db.prepare(`INSERT INTO sf_agent_link_requests
      (request_id, session_uid, generation, kind, payload_hash, status, created_at, updated_at)
      VALUES ('req-missing-session', 'missing-session', 1, 'turn', 'payload-hash', 'claimed', 't', 't')`).run())
      .toThrow(/FOREIGN KEY constraint failed/);
    insertRequest("req-valid", "claimed");

    const insertTarget = (sessionUid: string, generation: number, status: string, app = "dsh") => db.prepare(`INSERT INTO sf_agent_link_targets
      (session_uid, generation, app, device_id, profile_id, workspace, native_id, status, created_at)
      VALUES (?, ?, ?, 'device-1', 'profile-1', 'workspace-1', 'native-1', ?, 't')`)
      .run(sessionUid, generation, app, status);
    expect(() => insertTarget("sess-1", 1, "bogus")).toThrow(/CHECK constraint failed/);
    expect(() => insertTarget("sess-1", 1, "active", "bogus-app")).toThrow(/CHECK constraint failed/);
    insertTarget("sess-1", 1, "active");
    // Same external locator cannot be active for a second binding …
    expect(() => insertTarget("sess-2", 1, "active")).toThrow(/UNIQUE constraint failed/);
    // … while superseded history rows with the same locator are allowed.
    insertTarget("sess-2", 1, "superseded");
    insertTarget("sess-2", 2, "superseded");
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets").get()?.n).toBe(3);

    // ON DELETE CASCADE keeps child rows tied to their binding.
    db.prepare("DELETE FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_targets WHERE session_uid = 'sess-1'").get()?.n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").get()?.n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_requests WHERE session_uid = 'sess-1'").get()?.n).toBe(0);
  });
});

describe("0083 failure rollback (real migrator interface)", () => {
  it("rolls back the whole 0083 step on failure, leaves user_version at 82 with no half-created tables, and resumes cleanly", () => {
    const db = freshDb();
    buildV82(db);
    const before = snapshotTables(db);

    // Inject a conflicting object named like the first index 0083 creates. The migrator has already
    // executed CREATE TABLE sf_agent_link_bindings in the same per-file transaction when
    // CREATE INDEX IF NOT EXISTS fails ("there is already a table named …"), so this proves the
    // whole file — including earlier DDL — is rolled back, not just the failing statement.
    db.exec("CREATE TABLE idx_sf_agent_link_bindings_target (blocker TEXT);");
    expect(() => ensureMigrations(db, "control"))
      .toThrow(/already a table named idx_sf_agent_link_bindings_target/);

    // ensureMigrations runs every file inside inImmediateTx(db, applyInTx); a thrown error rolls back
    // that transaction before propagating, so the connection is no longer in a transaction and the
    // ledger row / user_version bump / DDL are all undone.
    expect(db.isTransaction).toBe(false);
    expect(readPragmaInt(db, "user_version")).toBe(82);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(82);
    expect(db.prepare("SELECT name FROM sf_migrations WHERE version = 83").get()).toBeUndefined();
    expect(hasPendingMigrations(db, "control")).toBe(true);
    const health = verifyMigrations(db, "control");
    expect(health.ok).toBe(false);
    expect(health.detail).toBe(`Pending migration v83 (${CONTROL_V83})`);
    expect(linkTables(db)).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'idx_sf_agent_link_bindings_target'").get())
      .toBeUndefined();
    expect(db.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    const afterFailure = snapshotTables(db);
    delete afterFailure["idx_sf_agent_link_bindings_target"]; // our injected blocker, not user data
    expect(afterFailure).toEqual(before);

    // Removing the conflict lets the same real entrypoint finish the pending migration.
    db.exec("DROP TABLE idx_sf_agent_link_bindings_target;");
    expect(ensureMigrations(db, "control")).toEqual({ applied: 1, version: 83 });
    expect(readPragmaInt(db, "user_version")).toBe(83);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_migrations").get()?.n).toBe(83);
    expect(linkTables(db)).toEqual(LINK_TABLES);
    const afterResume = snapshotTables(db);
    for (const [table, fingerprint] of Object.entries(before)) {
      expect(afterResume[table], table).toEqual(fingerprint);
    }
  });
});

describe("reviewed migration manifest / build-artifact-check static gate", () => {
  it("pins 0083 right after 0082 (99 SQL files) and turns red on deletion, renumbering or renaming in temp copies", () => {
    const original = readFileSync(join(root, "scripts", "build-artifact-check.mjs"), "utf8");
    const parsed = parseManifest(original);
    expect(parsed.total).toBe(99);
    expect(parsed.counts).toEqual({ control: 83, memory: 11, corpus: 5 });
    expect(parsed.versions).toEqual({ control: 83, memory: 11, corpus: 6 });
    expect(parsed.names.control.slice(-2)).toEqual([CONTROL_V82, CONTROL_V83]);
    // The gate must stay strict equality on both the migration list and the full artifact set.
    expect(original).toContain("requiredMigrations.length === 99");
    // Artifact count follows the authoritative requiredBuildArtifacts manifest (single source of truth),
    // keeping strict length === N && Set.size === N equality; migrations stay hard-pinned at 99 above.
    const buildListMatch = original.match(/const requiredBuildArtifacts = \[([\s\S]*?)\];/);
    expect(buildListMatch).toBeTruthy();
    const buildArtifactCount = [...buildListMatch![1].matchAll(/^\s*"[^"]+"/gm)].length;
    const expectedArtifactTotal = buildArtifactCount + 99;
    expect(original).toContain(`requiredArtifacts.length === ${expectedArtifactTotal} && new Set(requiredArtifacts).size === ${expectedArtifactTotal}`);

    // (a) deleting the 0083 entry from a temp copy of the manifest literal → strict length gate fails.
    const without0083Line = `  "migrations/control/${CONTROL_V83}",\n`;
    const dropEntry = original.replace(without0083Line, "");
    expect(dropEntry).not.toBe(original);
    const dropPath = join(sandbox, "build-artifact-check.drop-0083.mjs");
    writeFileSync(dropPath, dropEntry, "utf8");
    expect(readFileSync(dropPath, "utf8")).toBe(dropEntry);
    expect(() => parseManifest(readFileSync(dropPath, "utf8"))).toThrow(/manifest length/);

    // (a2) also lowering the declared count to 98 hides it from parseManifest, but the strict
    // two-way on-disk comparison (same logic as build-artifact-check) still finds 0083 unlisted.
    const recount = dropEntry.replace("requiredMigrations.length === 99", "requiredMigrations.length === 98");
    const recountParsed = parseManifest(recount);
    expect(recountParsed.total).toBe(98);
    expect(recountParsed.names.control).not.toContain(CONTROL_V83);
    const listed = new Set<string>([
      ...recountParsed.names.control.map((name: string) => `migrations/control/${name}`),
      ...recountParsed.names.memory.map((name: string) => `migrations/memory/${name}`),
      ...recountParsed.names.corpus.map((name: string) => `migrations/corpus/${name}`),
    ]);
    const onDisk: string[] = [];
    for (const db of ["control", "memory", "corpus"]) {
      for (const entry of readdirSync(join(root, "src", "storage", "migrations", db))) {
        if (entry.endsWith(".sql")) onDisk.push(`migrations/${db}/${entry}`);
      }
    }
    onDisk.sort();
    expect(onDisk.filter((entry) => !listed.has(entry))).toEqual([`migrations/control/${CONTROL_V83}`]);
    expect(onDisk.length).toBe(99);
    expect(onDisk.length).not.toBe(recountParsed.total);
    writeFileSync(join(sandbox, "build-artifact-check.drop-0083-recount.mjs"), recount, "utf8");

    // (b) renumbering 0083 to 0082 is rejected by the duplicate/gap/order gate.
    const wrongNumber = original.replace("migrations/control/0083_", "migrations/control/0082_");
    expect(wrongNumber).not.toBe(original);
    expect(() => parseManifest(wrongNumber)).toThrow(/duplicate, gap or unordered/);

    // (c) a temp mirror of src/storage/migrations with 0083 renamed differs from the reviewed manifest.
    const mirror = join(sandbox, "migrations-mirror");
    cpSync(join(root, "src", "storage", "migrations"), mirror, { recursive: true });
    const mirrorControl = join(mirror, "control");
    renameSync(join(mirrorControl, CONTROL_V83), join(mirrorControl, "0083_v98_agent_links_renamed.sql"));
    expect(() => checkMigrationFiles(mirror)).toThrow(/differ from the reviewed manifest/);
    expect(existsSync(join(mirrorControl, CONTROL_V83))).toBe(false);

    // Baseline: the real source tree still matches the reviewed manifest.
    checkMigrationFiles(join(root, "src", "storage", "migrations"));
  });
});
