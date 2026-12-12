/**
 * Checksummed SQLite migration runner & verifier for SuperFish v2.1's 3 physical databases:
 *  - `control` (`sf_migrations`)
 *  - `memory` (`mem_migrations`)
 *  - `corpus` (`corpus_migrations`)
 *
 * Locates `.sql` files cleanly from either `src/storage/migrations/<db>/` (dev/tests)
 * or `lib/migrations/<db>/` (bundled host plugin).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../domain/hashing.ts";
import { nowIso } from "../domain/ids.ts";
import type { DbMigrationHealth } from "../domain/types.ts";
import {
  inImmediateTx,
  readPragmaInt,
  readPragmaString,
  type SqlDatabase,
} from "./sqlite-engine.ts";

export type DbKind = "control" | "memory" | "corpus";

const MIGRATION_TABLE: Readonly<Record<DbKind, string>> = {
  control: "sf_migrations",
  memory: "mem_migrations",
  corpus: "corpus_migrations",
};

export interface MigrationFile {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
  readonly checksum: string;
}

function resolveMigrationsDir(kind: DbKind): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, "migrations", kind),          // works in src/storage/ AND lib/
    join(here, "..", "migrations", kind),    // fallback if nested under lib/storage/
    join(here, "storage", "migrations", kind),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  throw new Error(`Migrations directory not found for db=${kind}. Searched: ${candidates.join(", ")}`);
}

export function loadMigrations(kind: DbKind): MigrationFile[] {
  const dir = resolveMigrationsDir(kind);
  const files = readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  return files.map((fileName) => {
    const version = Number.parseInt(fileName.split("_")[0]!, 10);
    const sql = readFileSync(join(dir, fileName), "utf8");
    const normalizedSql = sql.replace(/\r\n/g, "\n");
    return {
      version,
      name: fileName,
      sql: normalizedSql,
      checksum: sha256Hex(normalizedSql),
    };
  });
}

function tableExists(db: SqlDatabase, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(tableName);
  return row !== undefined;
}

export function ensureMigrations(db: SqlDatabase, kind: DbKind): {
  readonly applied: number;
  readonly version: number;
} {
  const table = MIGRATION_TABLE[kind];
  const migrations = loadMigrations(kind);

  const existing = new Map<number, { name: string; checksum: string }>();
  if (tableExists(db, table)) {
    const rows = db.prepare(`SELECT version, name, checksum FROM ${table} ORDER BY version ASC`).all();
    for (const r of rows) {
      existing.set(Number(r.version), { name: String(r.name), checksum: String(r.checksum) });
    }
  }

  // If corpus DB was restored via backup from frozen v1 (versions 1 & 2 already present in corpus_migrations),
  // recognize compatible pre-existing corpus baseline cleanly without re-running CREATE TABLE.
  if (kind === "corpus" && existing.size > 0 && tableExists(db, "corpus_segment_fts")) {
    const maxVer = Math.max(...existing.keys());
    const userVer = readPragmaInt(db, "user_version");
    if (userVer < maxVer) db.exec(`PRAGMA user_version = ${String(maxVer)}`);
    return { applied: 0, version: maxVer };
  }

  let applied = 0;
  for (const mig of migrations) {
    const prev = existing.get(mig.version);
    if (prev) {
      if (prev.checksum !== mig.checksum) {
        throw new Error(
          `Migration checksum drift on ${kind} v${mig.version} (${mig.name}): stored=${prev.checksum.slice(0, 12)} disk=${mig.checksum.slice(0, 12)}`,
        );
      }
      continue;
    }
    inImmediateTx(db, () => {
      db.exec(mig.sql);
      db.prepare(
        `INSERT INTO ${table} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
      ).run(mig.version, mig.name, mig.checksum, nowIso());
      db.exec(`PRAGMA user_version = ${String(mig.version)}`);
    });
    applied += 1;
  }

  const finalVer = migrations.length > 0 ? migrations[migrations.length - 1]!.version : 0;
  return { applied, version: finalVer };
}

export function verifyMigrations(db: SqlDatabase, kind: DbKind): DbMigrationHealth {
  const table = MIGRATION_TABLE[kind];
  const journalMode = readPragmaString(db, "journal_mode").toLowerCase();
  const foreignKeys = readPragmaInt(db, "foreign_keys") === 1;
  const userVersion = readPragmaInt(db, "user_version");

  if (!tableExists(db, table)) {
    return {
      db: kind,
      ok: false,
      version: userVersion,
      migrationsApplied: 0,
      journalMode,
      foreignKeys,
      detail: `Missing migration ledger table ${table}`,
    };
  }

  const appliedRows = db
    .prepare(`SELECT version, name, checksum FROM ${table} ORDER BY version ASC`)
    .all();

  if (kind === "corpus" && tableExists(db, "corpus_segment") && tableExists(db, "corpus_segment_fts")) {
    const maxVer = appliedRows.reduce((acc, r) => Math.max(acc, Number(r.version)), 0);
    return {
      db: kind,
      ok: appliedRows.length > 0 && journalMode === "wal",
      version: Math.max(userVersion, maxVer),
      migrationsApplied: appliedRows.length,
      journalMode,
      foreignKeys,
      detail:
        journalMode === "wal"
          ? `ok (${appliedRows.length} migrations, corpus_segment_fts present)`
          : `journal_mode=${journalMode} (expected wal)`,
    };
  }

  const expected = loadMigrations(kind);
  const byVer = new Map<number, { name: string; checksum: string }>();
  for (const r of appliedRows) {
    byVer.set(Number(r.version), { name: String(r.name), checksum: String(r.checksum) });
  }

  for (const mig of expected) {
    const row = byVer.get(mig.version);
    if (!row) {
      return {
        db: kind,
        ok: false,
        version: userVersion,
        migrationsApplied: appliedRows.length,
        journalMode,
        foreignKeys,
        detail: `Pending migration v${mig.version} (${mig.name})`,
      };
    }
    if (row.checksum !== mig.checksum) {
      return {
        db: kind,
        ok: false,
        version: userVersion,
        migrationsApplied: appliedRows.length,
        journalMode,
        foreignKeys,
        detail: `Checksum mismatch at v${mig.version} (${mig.name})`,
      };
    }
  }

  const ok = journalMode === "wal" && foreignKeys;
  return {
    db: kind,
    ok,
    version: Math.max(userVersion, expected[expected.length - 1]?.version ?? 0),
    migrationsApplied: appliedRows.length,
    journalMode,
    foreignKeys,
    detail: ok
      ? `ok (v${expected[expected.length - 1]?.version ?? 0}, WAL+FK)`
      : `pragma check failed: journal_mode=${journalMode}, foreign_keys=${String(foreignKeys)}`,
  };
}
