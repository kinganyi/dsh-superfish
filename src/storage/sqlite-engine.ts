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
 *  - Every RO connection passes `{ readOnly: true }` and NEVER runs write PRAGMAs or creates files.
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

const txDepthMap = new WeakMap<SqlDatabase, number>();

export function openSqlite(dbPath: string, options: OpenSqliteOptions = {}): SqlDatabase {
  const readOnly = options.readOnly === true;
  if (!readOnly && dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = readOnly
    ? new DatabaseSyncCtor(dbPath, { readOnly: true })
    : new DatabaseSyncCtor(dbPath);
  if (!readOnly) {
    const busyMs = options.busyTimeoutMs ?? 5000;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
      PRAGMA busy_timeout = ${String(Math.max(100, Math.floor(busyMs)))};
    `);
  }
  return db;
}

export function readPragmaString(db: SqlDatabase, pragma: string): string {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
  if (!row) return "";
  const first = Object.values(row)[0];
  return first === undefined || first === null ? "" : String(first);
}

export function readPragmaInt(db: SqlDatabase, pragma: string): number {
  const row = db.prepare(`PRAGMA ${pragma}`).get();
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
