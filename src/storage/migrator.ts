/**
 * Checksummed SQLite migration runner & verifier for SuperFish's 3 physical databases:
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

export interface MigrationForeignKeyViolation {
  readonly table: string;
  readonly rowid: number | string;
  readonly parent: string;
  readonly fkid: number;
}

/** Structured, machine-readable failure raised before COMMIT when a migration leaves FK violations. */
export class MigrationForeignKeyError extends Error {
  readonly code = "MIGRATION_FOREIGN_KEY_VIOLATION";
  readonly db: DbKind;
  readonly version: number;
  readonly migration: string;
  readonly violations: readonly MigrationForeignKeyViolation[];

  constructor(kind: DbKind, migration: MigrationFile, violations: readonly MigrationForeignKeyViolation[]) {
    super(
      `MIGRATION_FOREIGN_KEY_VIOLATION: foreign_key_check failed for ${kind} v${migration.version} (${migration.name}): `
        + `${violations.length} violation(s), sample=${JSON.stringify(violations.slice(0, 5))}; transaction rolled back`,
    );
    this.name = "MigrationForeignKeyError";
    this.db = kind;
    this.version = migration.version;
    this.migration = migration.name;
    this.violations = violations;
  }
}

const MIGRATION_TABLE: Readonly<Record<DbKind, string>> = {
  control: "sf_migrations",
  memory: "mem_migrations",
  corpus: "corpus_migrations",
};

/**
 * Frozen v1/v2 corpus backups carry legacy migration versions 1..2 with distinct filenames/checksums.
 * Only versions <= 2 may be skipped on detected legacy corpus baselines; 0003+ ALWAYS execute and
 * ALWAYS enforce strict SHA-256 checksum verification.
 */
const LEGACY_CORPUS_MAX_VERSION = 2;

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

/**
 * Process-wide memoization of the on-disk migration files (v2.6).
 *
 * Migration `.sql` files ship inside the plugin bundle and never change while the host process is
 * alive, yet `verifyMigrations()` is called on every `/health` hit. Re-reading 14–17 files and
 * re-computing their SHA-256 on every request cost ~50 ms of pure disk I/O + hashing. The cache is
 * keyed by database kind and only populated after a successful directory resolution.
 */
const migrationFileCache = new Map<DbKind, MigrationFile[]>();

function hasDisableForeignKeysDirective(sql: string): boolean {
  const lines = sql.split("\n");
  for (let i = 0; i < Math.min(lines.length, 10); i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    if (/^--\s*@disable-foreign-keys\b/i.test(trimmed)) {
      return true;
    }
    if (!trimmed.startsWith("--")) break;
  }
  return false;
}

/**
 * P0-09 0055 startup fix: `ALTER TABLE ... ADD COLUMN` has no SQLite IF NOT EXISTS. A database
 * that already got the column from a runtime auto-add (`ensureBindingEpochColumn`,
 * `ensureLeaseFenceSchema`) but has no ledger row for the migration would otherwise fail with
 * `duplicate column name: binding_epoch` when the formal 0055 migration runs.
 *
 * This narrowly recognises ONE single-statement `ALTER TABLE <table> ADD COLUMN <column> ...`
 * migration (after stripping comments) and reports whether the column already exists. When
 * true the caller skips `db.exec(mig.sql)` but still records the original checksum in the
 * ledger and advances user_version exactly like a normal apply. Anything else returns false.
 */
function isIdempotentAddColumnNoop(db: SqlDatabase, sql: string): boolean {
  const body = sql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .trim()
    .replace(/;+\s*$/, "");
  if (body.length === 0 || body.includes(";")) return false;
  const match = /^ALTER\s+TABLE\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))\s+ADD\s+COLUMN\s+(?:"([^"]+)"|\[([^\]]+)\]|`([^`]+)`|([A-Za-z_][A-Za-z0-9_]*))[\s\S]*$/i.exec(body);
  if (!match) return false;
  const table = match[1] ?? match[2] ?? match[3] ?? match[4] ?? "";
  const column = match[5] ?? match[6] ?? match[7] ?? match[8] ?? "";
  if (table.length === 0 || column.length === 0) return false;
  try {
    const rows = db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name?: unknown }>;
    return rows.some((row) => String(row.name ?? "").toLowerCase() === column.toLowerCase());
  } catch {
    return false;
  }
}

// One lexical pass: comments are trivia, quoted tokens (including doubled delimiters) are
// indivisible. Keep offsets so we execute the original SQL, not a re-serialized token stream.
function* sqlTokens(sql: string) {
  const token = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[\w$\u0080-\uffff]+|\S/g;
  for (const match of sql.matchAll(token)) {
    const text = match[0];
    if (text.startsWith("--") || text.startsWith("/*")) continue;
    yield { text, index: match.index };
  }
}

/** @internal SQLite triggers end at the token sequence `; END ;`, never at `CASE ... END ;`. */
export function splitSqlStatements(sql: string): string[] {
  const result: string[] = [];
  let start = -1;
  let head = "";
  let trigger = false;
  let previous = "";
  let last = "";
  for (const { text, index } of sqlTokens(sql)) {
    if (text === ";" && (!trigger || (previous === ";" && last === "END"))) {
      if (start !== -1) result.push(sql.slice(start, index).trimEnd());
      start = -1;
      head = "";
      trigger = false;
      continue;
    }
    if (start === -1) start = index;
    const word = text.toUpperCase();
    if (head === "" || head === "CREATE" || head === "CREATE TEMP" || head === "CREATE TEMPORARY") {
      head = head ? `${head} ${word}` : word;
      trigger = /^CREATE (?:TEMP(?:ORARY)? )?TRIGGER$/.test(head);
    }
    previous = last;
    last = word;
  }
  if (start !== -1) result.push(sql.slice(start).trimEnd());
  return result;
}

function identifier(text: string): string {
  if (text.startsWith("[")) return text.slice(1, -1);
  if (text.startsWith('"')) return text.slice(1, -1).replaceAll('""', '"');
  if (text.startsWith("`")) return text.slice(1, -1).replaceAll("``", "`");
  return text;
}

interface AddColumn {
  table: string;
  column: string;
  def: string[];
}

function parseAddColumn(stmt: string): AddColumn | undefined {
  if (!/^ALTER\b/i.test(stmt)) return undefined;
  const [alter, tableKeyword, table, add, columnKeyword, column, ...def] = Array.from(sqlTokens(stmt), (t) => t.text);
  if (!table || !column || [alter, tableKeyword, add, columnKeyword].join(" ").toUpperCase() !== "ALTER TABLE ADD COLUMN") {
    return undefined;
  }
  return { table: identifier(table), column: identifier(column), def };
}

function existingColumn(db: SqlDatabase, add: AddColumn) {
  return db.prepare('SELECT type, "notnull", dflt_value FROM pragma_table_info(?) WHERE name = ? COLLATE NOCASE')
    .get(add.table, add.column);
}

function migrationHasPreexistingAddColumn(db: SqlDatabase, statements: string[]): boolean {
  return statements.some((stmt) => {
    const add = parseAddColumn(stmt);
    return add !== undefined && existingColumn(db, add) !== undefined;
  });
}

// Compare the entire column declaration, not a substring of the table DDL: CHECK text inside
// comments, literals or a different column cannot stand in for a missing constraint. This is
// intentionally conservative: accept formatting differences, not arbitrary SQL rewrites.
function isExistingColumnEquivalentToAddDef(db: SqlDatabase, add: AddColumn, info: Record<string, unknown>): boolean {
  const { table, column, def } = add;
  const canonical = (text: string) => {
    if (text.startsWith("'")) return text;
    if (identifier(text).toLowerCase() === column.toLowerCase()) return column.toUpperCase();
    return text.toUpperCase();
  };
  const expected = def.map(canonical);
  // Shipped prealters use a single-word type and, if present, NOT NULL and a literal DEFAULT.
  const notNull = expected[1] === "NOT" && expected[2] === "NULL";
  const defaultAt = expected.indexOf("DEFAULT");
  const fallback = defaultAt === -1 ? null : expected[defaultAt + 1];
  if (String(info.type).toUpperCase() !== expected[0] || Number(info.notnull) !== Number(notNull)
      || (info.dflt_value === null ? null : canonical(String(info.dflt_value))) !== fallback) return false;

  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ? COLLATE NOCASE").get(table)?.sql;
  if (typeof ddl !== "string") return false;
  const tokens = Array.from(sqlTokens(ddl), (t) => t.text);
  let start = tokens.indexOf("(") + 1;
  let depth = 0;
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (depth === 0 && (token === "," || token === ")")) {
      if (identifier(tokens[start]!).toLowerCase() === column.toLowerCase()) {
        return i - start - 1 === expected.length && expected.every((word, j) => word === canonical(tokens[start + 1 + j]!));
      }
      start = i + 1;
    } else if (token === "(") depth++;
    else if (token === ")") depth--;
  }
  return false;
}

function execMigrationBody(db: SqlDatabase, mig: MigrationFile): void {
  // Preserve the original single-ADD contract (0055) and the whole-file fast path.
  if (isIdempotentAddColumnNoop(db, mig.sql)) return;
  const statements = /\bALTER\b/i.test(mig.sql) ? splitSqlStatements(mig.sql) : [];
  if (!migrationHasPreexistingAddColumn(db, statements)) {
    db.exec(mig.sql);
    return;
  }
  for (const stmt of statements) {
    const add = parseAddColumn(stmt);
    const info = add && existingColumn(db, add);
    if (!add || !info) {
      db.exec(stmt);
    } else if (!isExistingColumnEquivalentToAddDef(db, add, info)) {
      const code = "MIGRATION_PREALTER_MISMATCH";
      const { table, column } = add;
      const message = `${code}: v${mig.version} ${table}.${column} 预补列定义与正式迁移不一致，缺少约束或类型不符`;
      throw Object.assign(new Error(message), { code, version: mig.version, table, column });
    }
  }
}

export function loadMigrations(kind: DbKind): MigrationFile[] {
  const cached = migrationFileCache.get(kind);
  if (cached) return cached;
  const dir = resolveMigrationsDir(kind);
  const files = readdirSync(dir)
    .filter((f) => /^\d+_.+\.sql$/.test(f))
    .sort();
  const loaded = files.map((fileName) => {
    const version = Number.parseInt(fileName.split("_")[0]!, 10);
    const sql = readFileSync(join(dir, fileName), "utf8");
    const normalizedSql = sql.replace(/\r\n/g, "\n");
    return {
      version,
      name: fileName,
      sql: normalizedSql,
      checksum: sha256Hex(normalizedSql),
    };
  }).sort((a, b) => a.version - b.version);
  migrationFileCache.set(kind, loaded);
  return loaded;
}

/** Clears the memoized migration files (only useful for tests that rewrite migration SQL on disk). */
export function clearMigrationFileCache(kind?: DbKind): void {
  if (kind === undefined) {
    migrationFileCache.clear();
    return;
  }
  migrationFileCache.delete(kind);
}

function tableExists(db: SqlDatabase, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(tableName);
  return row !== undefined;
}

function readExistingMigrations(
  db: SqlDatabase,
  table: string,
): Map<number, { readonly name: string; readonly checksum: string }> {
  const existing = new Map<number, { readonly name: string; readonly checksum: string }>();
  if (tableExists(db, table)) {
    const rows = db.prepare(`SELECT version, name, checksum FROM ${table} ORDER BY version ASC`).all();
    for (const r of rows) {
      existing.set(Number(r.version), { name: String(r.name), checksum: String(r.checksum) });
    }
  }
  return existing;
}

/**
 * Only frozen v1/v2 corpus baselines use the legacy `1..2` ledger. A modern corpus DB has
 * `1 = 0001_v21_corpus.sql` and no v2; treating it as legacy would permanently bypass 0001 checks.
 */
function detectLegacyCorpusBaseline(
  kind: DbKind,
  existing: ReadonlyMap<number, { readonly name: string; readonly checksum: string }>,
): boolean {
  if (kind !== "corpus" || existing.size === 0) return false;
  if (existing.has(2)) return true;
  const v1 = existing.get(1);
  return v1 !== undefined && v1.name !== "0001_v21_corpus.sql";
}

function readForeignKeysState(db: SqlDatabase): number {
  const row = db.prepare("PRAGMA foreign_keys").get() as Record<string, unknown> | undefined;
  return row ? Number(Object.values(row)[0] ?? -1) : -1;
}

function isTransactionActive(db: SqlDatabase): boolean {
  return (db as SqlDatabase).isTransaction === true;
}

function readForeignKeyViolations(db: SqlDatabase): MigrationForeignKeyViolation[] {
  return db.prepare("PRAGMA foreign_key_check").all().map((row) => {
    const rawRowid = row.rowid;
    const numericRowid = typeof rawRowid === "bigint" ? Number(rawRowid) : Number(rawRowid);
    return {
      table: String(row.table ?? ""),
      rowid: rawRowid !== undefined && rawRowid !== null && Number.isFinite(numericRowid) ? numericRowid : String(rawRowid ?? ""),
      parent: String(row.parent ?? ""),
      fkid: Number(row.fkid ?? 0),
    };
  });
}

/**
 * Pure read-only check: returns true if the given DB still needs one or more migrations applied.
 * Used by `SqliteStorage.open()` to decide whether `corpus.sqlite` can stay strictly read-only.
 */
export function hasPendingMigrations(db: SqlDatabase, kind: DbKind): boolean {
  const table = MIGRATION_TABLE[kind];
  const migrations = loadMigrations(kind);
  if (!tableExists(db, table)) return migrations.length > 0;
  const existing = readExistingMigrations(db, table);
  const isLegacyCorpusBaseline = detectLegacyCorpusBaseline(kind, existing);

  for (const mig of migrations) {
    if (isLegacyCorpusBaseline && mig.version <= LEGACY_CORPUS_MAX_VERSION) {
      continue;
    }
    if (!existing.has(mig.version)) {
      return true;
    }
  }
  return false;
}

export function ensureMigrations(db: SqlDatabase, kind: DbKind): {
  readonly applied: number;
  readonly version: number;
} {
  const table = MIGRATION_TABLE[kind];
  const migrations = loadMigrations(kind);
  const existing = readExistingMigrations(db, table);

  // If corpus DB was restored via backup from frozen v1/v2 (versions 1..2 already present in corpus_migrations),
  // skip ONLY versions `<= LEGACY_CORPUS_MAX_VERSION` (2) so pre-existing baseline tables are preserved
  // while 0003+ migrations ALWAYS execute and enforce strict checksum verification!
  const isLegacyCorpusBaseline = detectLegacyCorpusBaseline(kind, existing);
  const hasPendingFkRebuild = migrations.some(
    (mig) => !existing.has(mig.version) && hasDisableForeignKeysDirective(mig.sql),
  );
  if (hasPendingFkRebuild && isTransactionActive(db)) {
    throw new Error(
      "MIGRATION_FK_DISABLE_FAILED: ensureMigrations must not run inside an outer transaction "
        + "(PRAGMA foreign_keys cannot be toggled inside a transaction; no migration was applied)",
    );
  }

  let applied = 0;
  for (const mig of migrations) {
    if (isLegacyCorpusBaseline && mig.version <= LEGACY_CORPUS_MAX_VERSION) {
      continue;
    }
    const prev = existing.get(mig.version);
    if (prev) {
      if (prev.checksum !== mig.checksum) {
        throw new Error(
          `Migration checksum drift on ${kind} v${mig.version} (${mig.name}): stored=${prev.checksum.slice(0, 12)} disk=${mig.checksum.slice(0, 12)}`,
        );
      }
      continue;
    }
    const applyInTx = (): void => {
      execMigrationBody(db, mig);
      if (hasDisableForeignKeysDirective(mig.sql)) {
        const violations = readForeignKeyViolations(db);
        if (violations.length > 0) {
          throw new MigrationForeignKeyError(kind, mig, violations);
        }
      }
      db.prepare(
        `INSERT INTO ${table} (version, name, checksum, applied_at) VALUES (?, ?, ?, ?)`,
      ).run(mig.version, mig.name, mig.checksum, nowIso());
      if (mig.version > readPragmaInt(db, "user_version")) {
        db.exec(`PRAGMA user_version = ${String(mig.version)}`);
      }
    };

    const needsFkToggle = hasDisableForeignKeysDirective(mig.sql);
    let previousFkState: number | null = null;
    if (needsFkToggle) {
      // PRAGMA foreign_keys MUST be toggled outside any transaction. Capture & restore the
      // connection's original mode (do not silently turn an OFF caller connection into ON).
      previousFkState = readForeignKeysState(db);
      db.exec("PRAGMA foreign_keys = OFF;");
      const fkState = readForeignKeysState(db);
      if (fkState !== 0) {
        if (previousFkState === 1) db.exec("PRAGMA foreign_keys = ON;");
        throw new Error(
          `MIGRATION_FK_DISABLE_FAILED: PRAGMA foreign_keys remained ${String(fkState)} before ${kind} v${mig.version} (${mig.name}); `
            + "ensureMigrations must not run inside an outer transaction",
        );
      }
    }
    try {
      inImmediateTx(db, applyInTx);
    } finally {
      if (previousFkState !== null) {
        db.exec(`PRAGMA foreign_keys = ${previousFkState === 0 ? "OFF" : "ON"};`);
      }
    }
    existing.set(mig.version, { name: mig.name, checksum: mig.checksum });
    applied += 1;
  }

  const maxExisting = existing.size > 0 ? Math.max(...existing.keys()) : 0;
  const maxMig = migrations.length > 0 ? migrations[migrations.length - 1]!.version : 0;
  const finalVer = Math.max(maxExisting, maxMig);
  const userVer = readPragmaInt(db, "user_version");
  if (userVer < finalVer) {
    db.exec(`PRAGMA user_version = ${String(finalVer)}`);
  }
  return { applied, version: finalVer };
}

export function verifyMigrations(
  db: SqlDatabase,
  kind: DbKind,
  options: { readonly readOnly?: boolean } = {},
): DbMigrationHealth {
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

  const expected = loadMigrations(kind);
  const byVer = new Map<number, { name: string; checksum: string }>();
  for (const r of appliedRows) {
    byVer.set(Number(r.version), { name: String(r.name), checksum: String(r.checksum) });
  }

  const isLegacyCorpusBaseline = detectLegacyCorpusBaseline(kind, byVer);
  const maxAppliedVer = appliedRows.reduce((acc, r) => Math.max(acc, Number(r.version)), 0);

  for (const mig of expected) {
    if (isLegacyCorpusBaseline && mig.version <= LEGACY_CORPUS_MAX_VERSION) {
      continue;
    }
    const row = byVer.get(mig.version);
    if (!row) {
      return {
        db: kind,
        ok: false,
        version: Math.max(userVersion, maxAppliedVer),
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
        version: Math.max(userVersion, maxAppliedVer),
        migrationsApplied: appliedRows.length,
        journalMode,
        foreignKeys,
        detail: `Checksum mismatch at v${mig.version} (${mig.name})`,
      };
    }
  }

  // Read-only connections do not issue `PRAGMA foreign_keys = ON` on open;
  // RW connections (including RW corpus.sqlite) MUST pass both WAL and foreign_keys = ON.
  const ok = options.readOnly === true
    ? appliedRows.length > 0 && journalMode === "wal"
    : appliedRows.length > 0 && journalMode === "wal" && foreignKeys;

  const finalVersion = Math.max(userVersion, maxAppliedVer, expected[expected.length - 1]?.version ?? 0);
  return {
    db: kind,
    ok,
    version: finalVersion,
    migrationsApplied: appliedRows.length,
    journalMode,
    foreignKeys,
    detail: ok
      ? options.readOnly === true
        ? `ok (v${finalVersion}, WAL, readOnly)`
        : `ok (v${finalVersion}, WAL+FK)`
      : `pragma check failed: journal_mode=${journalMode}, foreign_keys=${String(foreignKeys)}`,
  };
}
