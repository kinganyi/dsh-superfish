/**
 * Single `node:sqlite` entrypoint for the entire `dsh-superfish` repository.
 *
 * Enforces:
 *  - Every RW connection runs ALL 5 mandatory PRAGMAs:
 *      journal_mode = WAL
 *      synchronous = NORMAL
 *      foreign_keys = ON
 *      recursive_triggers = ON
 *      busy_timeout = 5000
 *  - Every RO connection passes `{ readOnly: true }`, sets connection-local `PRAGMA busy_timeout`
 *    (so concurrent RW writers never trigger immediate `SQLITE_BUSY`), and NEVER runs write PRAGMAs
 *    or creates/modifies files on disk.
 *  - `readPragmaString` / `readPragmaInt` enforce a strict `/^[a-z_]+$/i` identifier whitelist.
 *  - `prepareBigIntSafe` enables `setReadBigInts(true)` so tables containing 64-bit `*_mtime_ns`
 *    columns never throw `RangeError` on `node:sqlite`.
 *  - `backupSqlite` awaits `node:sqlite`'s async `backup()` before closing or returning.
 *  - `inImmediateTx` uses `BEGIN IMMEDIATE` (with nested savepoint support) to avoid SQLITE_BUSY upgrades.
 */
import * as nodeSqlite from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface SqlStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
  iterate(...params: unknown[]): IterableIterator<Record<string, unknown>>;
  setReadBigInts?(enabled: boolean): void;
}

export interface SqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement;
  close(): void;
}

type BackupFn = (
  sourceDb: SqlDatabase,
  destination: string,
  options?: { rate?: number; progress?: (info: { totalPages: number; remainingPages: number }) => void },
) => Promise<number>;

const DatabaseSyncCtor = (nodeSqlite as unknown as {
  DatabaseSync: new (path: string, options?: { readOnly?: boolean; open?: boolean }) => SqlDatabase;
}).DatabaseSync;

const nativeBackup: BackupFn | undefined = (nodeSqlite as unknown as { backup?: BackupFn }).backup;

export interface OpenSqliteOptions {
  readonly readOnly?: boolean;
  readonly busyTimeoutMs?: number;
}

const PRAGMA_NAME_RE = /^[a-z_]+$/i;
const txDepthMap = new WeakMap<SqlDatabase, number>();

function assertSafePragmaName(pragma: string): string {
  if (typeof pragma !== "string" || !PRAGMA_NAME_RE.test(pragma)) {
    throw new Error(`INVALID_PRAGMA_NAME: PRAGMA identifier must match /^[a-z_]+$/i, got ${JSON.stringify(pragma)}`);
  }
  return pragma;
}

export function openSqlite(dbPath: string, options: OpenSqliteOptions = {}): SqlDatabase {
  const readOnly = options.readOnly === true;
  if (!readOnly && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = readOnly
    ? new DatabaseSyncCtor(dbPath, { readOnly: true })
    : new DatabaseSyncCtor(dbPath);
  const busyMs = Math.max(100, Math.floor(options.busyTimeoutMs ?? 5000));
  if (readOnly) {
    db.exec(`PRAGMA busy_timeout = ${String(busyMs)};`);
  } else {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
      PRAGMA busy_timeout = ${String(busyMs)};
    `);
  }
  return db;
}

/**
 * Prepares a statement with `setReadBigInts(true)` enabled so rows containing 64-bit integers
 * (such as `observed_mtime_ns` / `mtime_ns` exceeding `Number.MAX_SAFE_INTEGER`) are read cleanly
 * without `node:sqlite` throwing `RangeError`.
 */
export function prepareBigIntSafe(db: SqlDatabase, sql: string): SqlStatement {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts?.(true);
  return stmt;
}

/**
 * Safely converts an integer/bigint SQLite column value into a JS number when within safe bounds,
 * or returns `null` when absent. Throws/clamps never occur silently for `*_mtime_ns` if caller uses
 * `int64ColumnValue`.
 */
export function int64ColumnValue(value: unknown): bigint | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export function readPragmaString(db: SqlDatabase, pragma: string): string {
  const safePragma = assertSafePragmaName(pragma);
  const row = db.prepare(`PRAGMA ${safePragma}`).get();
  if (!row) return "";
  const first = Object.values(row)[0];
  return first === undefined || first === null ? "" : String(first);
}

export function readPragmaInt(db: SqlDatabase, pragma: string): number {
  const safePragma = assertSafePragmaName(pragma);
  const row = db.prepare(`PRAGMA ${safePragma}`).get();
  if (!row) return 0;
  const first = Object.values(row)[0];
  return Number(first ?? 0);
}

export function inImmediateTx<T>(db: SqlDatabase, fn: () => T): T {
  const depth = txDepthMap.get(db) ?? 0;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    txDepthMap.set(db, 1);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback error after fatal sqlite error
      }
      throw err;
    } finally {
      txDepthMap.set(db, 0);
    }
  }

  const sp = `sf_sp_${String(depth)}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepthMap.set(db, depth + 1);
  try {
    const result = fn();
    db.exec(`RELEASE SAVEPOINT ${sp}`);
    return result;
  } catch (err) {
    try {
      db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
      db.exec(`RELEASE SAVEPOINT ${sp}`);
    } catch {
      // ignore
    }
    throw err;
  } finally {
    txDepthMap.set(db, depth);
  }
}

/**
 * Online hot backup via `node:sqlite`'s async `backup()`.
 * Always awaits completion before returning so source DB is never closed mid-copy.
 */
export async function backupSqlite(sourceDb: SqlDatabase, destinationPath: string): Promise<number> {
  if (typeof nativeBackup !== "function") {
    throw new Error("node:sqlite backup() is unavailable in this Node runtime (requires Node >= 24)");
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  const pages = await nativeBackup(sourceDb, destinationPath);
  return pages;
}
