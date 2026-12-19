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
  /** Native `node:sqlite` connection-state flag (absent only on minimal test doubles). */
  readonly isTransaction?: boolean;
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
  /**
   * v2.6 tuning profile. Omitted (default) keeps the legacy lightweight profile so unit
   * tests and `:memory:` databases stay small; production call-sites opt into a concrete profile.
   */
  readonly profile?: SqliteProfile;
}

/**
 * Connection-local performance profiles (v2.6):
 *  - `control`   : 32 MiB page cache + 128 MiB mmap + in-memory temp store + WAL size governance
 *  - `memory`    : identical to `control`
 *  - `corpus_ro` : 64 MiB page cache + 512 MiB mmap (READ-ONLY: connection-local memory PRAGMAs only!)
 *  - `corpus_rw` : 32 MiB page cache + 256 MiB mmap + larger WAL auto-checkpoint
 *  - `ephemeral` : 4 MiB page cache, mmap disabled (`:memory:` / tiny throw-away databases)
 */
export type SqliteProfile = "control" | "memory" | "corpus_ro" | "corpus_rw" | "ephemeral";

interface SqliteProfilePragmas {
  /** Positive KiB value written as `PRAGMA cache_size = -N`. */
  readonly cacheSizeKiB: number;
  readonly mmapSizeBytes: number;
  readonly tempStoreMemory: boolean;
  readonly walAutoCheckpoint?: number;
  readonly journalSizeLimit?: number;
}

const SQLITE_PROFILE_PRAGMAS: Readonly<Record<SqliteProfile, SqliteProfilePragmas>> = {
  control: {
    cacheSizeKiB: 32768,
    mmapSizeBytes: 134217728,
    tempStoreMemory: true,
    walAutoCheckpoint: 2000,
    journalSizeLimit: 67108864,
  },
  memory: {
    cacheSizeKiB: 32768,
    mmapSizeBytes: 134217728,
    tempStoreMemory: true,
    walAutoCheckpoint: 2000,
    journalSizeLimit: 67108864,
  },
  corpus_ro: {
    cacheSizeKiB: 65536,
    mmapSizeBytes: 536870912,
    tempStoreMemory: true,
  },
  corpus_rw: {
    cacheSizeKiB: 32768,
    mmapSizeBytes: 268435456,
    tempStoreMemory: true,
    walAutoCheckpoint: 4000,
    journalSizeLimit: 134217728,
  },
  ephemeral: {
    cacheSizeKiB: 4096,
    mmapSizeBytes: 0,
    tempStoreMemory: true,
  },
};

const PRAGMA_NAME_RE = /^[a-z_]+$/i;
const txDepthMap = new WeakMap<SqlDatabase, number>();

/**
 * Maps every derived (proxied / wrapped) `SqlDatabase` back to the **bottom-most native
 * `DatabaseSync` handle** it delegates to.
 *
 * Why this exists (v2.6 hot-backup fix):
 * `wrapMutationTrackingDatabase()` returns a plain object that satisfies the structural
 * `SqlDatabase` interface but is **not** a native instance. `node:sqlite`'s `backup()` validates
 * its source argument with a native `instanceof DatabaseSync` check and throws:
 *
 *   TypeError: The "sourceDb" argument must be an instance of Database
 *
 * The storage layer intentionally hands the *wrapped* handle to `backupSqlite()` so that writes
 * stay observable, so `backupSqlite()` must unwrap before calling into the native binding.
 * Chains are collapsed on insert (`rawDbMap.get(db) ?? db`), so one lookup always reaches the
 * native handle no matter how many proxies stack up.
 */
const rawDbMap = new WeakMap<SqlDatabase, SqlDatabase>();

/**
 * Resolves a (possibly proxied) `SqlDatabase` to the native `DatabaseSync` instance underneath it.
 * Handles that were never wrapped are returned unchanged, so this is safe to call unconditionally.
 */
export function unwrapRawSqliteDb(db: SqlDatabase): SqlDatabase {
  let cursor = db;
  // The map is collapsed on insert, but walk defensively (bounded) in case a wrapper is built
  // by hand without going through `wrapMutationTrackingDatabase()`.
  for (let depth = 0; depth < 8; depth += 1) {
    const next = rawDbMap.get(cursor);
    if (next === undefined || next === cursor) break;
    cursor = next;
  }
  return cursor;
}

/**
 * Leading-keyword classifier used by the mutation-tracking proxy.
 * `with` statements are additionally scanned for a data-changing keyword (CTE writes).
 */
const SQL_MUTATING_KEYWORDS: ReadonlySet<string> = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "create",
  "drop",
  "alter",
  "vacuum",
  "reindex",
  "attach",
  "detach",
  "analyze",
]);

const SQL_COMMENT_OR_SPACE_RE = /^(?:\s+|--[^\n]*\n|\/\*[\s\S]*?\*\/)*/;
const SQL_CTE_WRITE_RE = /\b(?:insert|update|delete|replace)\b/i;

function firstSqlKeyword(sql: string): string {
  const stripped = sql.replace(SQL_COMMENT_OR_SPACE_RE, "");
  const match = /^[A-Za-z_]+/.exec(stripped);
  return match ? match[0].toLowerCase() : "";
}

function isMutatingStatementSql(sql: string): boolean {
  const keyword = firstSqlKeyword(sql);
  if (SQL_MUTATING_KEYWORDS.has(keyword)) return true;
  // `WITH ... INSERT/UPDATE/DELETE` (CTE write) is a mutation even though it starts with `WITH`.
  if (keyword === "with") return SQL_CTE_WRITE_RE.test(sql);
  return false;
}

function isMutatingExecSql(sql: string): boolean {
  // `exec()` may carry several statements; treat any data/schema-changing statement as a mutation.
  // Transaction control (`BEGIN` / `COMMIT` / `ROLLBACK` / `SAVEPOINT` / `RELEASE`) and `PRAGMA`
  // never invalidate read caches on their own.
  for (const chunk of sql.split(";")) {
    if (firstSqlKeyword(chunk).length === 0) continue;
    if (isMutatingStatementSql(chunk)) return true;
  }
  return false;
}

function applySqliteProfile(db: SqlDatabase, profile: SqliteProfile, readOnly: boolean): void {
  const pragmas = SQLITE_PROFILE_PRAGMAS[profile];
  try {
    db.exec(`PRAGMA cache_size = -${String(pragmas.cacheSizeKiB)};`);
  } catch {
    // Connection-local tuning must never block startup.
  }
  try {
    db.exec(`PRAGMA temp_store = ${pragmas.tempStoreMemory ? "MEMORY" : "DEFAULT"};`);
  } catch {
    // Connection-local tuning must never block startup.
  }
  try {
    db.exec(`PRAGMA mmap_size = ${String(Math.max(0, Math.floor(pragmas.mmapSizeBytes)))};`);
  } catch {
    // Some filesystems reject mmap; degrade silently to the default pager.
  }
  if (!readOnly) {
    if (pragmas.walAutoCheckpoint !== undefined) {
      try {
        db.exec(`PRAGMA wal_autocheckpoint = ${String(pragmas.walAutoCheckpoint)};`);
      } catch {
        // ignore
      }
    }
    if (pragmas.journalSizeLimit !== undefined) {
      try {
        db.exec(`PRAGMA journal_size_limit = ${String(pragmas.journalSizeLimit)};`);
      } catch {
        // ignore
      }
    }
  }
}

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
  if (options.profile !== undefined) {
    applySqliteProfile(db, options.profile, readOnly);
  }
  return db;
}

/**
 * Incremental statistics maintenance before closing an RW connection.
 * `PRAGMA optimize` only re-runs `ANALYZE` when the data distribution moved enough,
 * so the usual cost is well below 1 ms. Never throws (close must always proceed).
 */
export function optimizeBeforeClose(db: SqlDatabase): void {
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // ignore: statistics maintenance is best-effort
  }
}

/**
 * Ultra-thin mutation-tracking proxy over a `SqlDatabase`.
 *
 * Every successful data/schema-changing `prepare(sql).run()` and every non-read-only `exec(sql)`
 * invokes `onMutate()` exactly once. Because the callback lives on the ONLY database handles the
 * storage layer uses, **no write method across the repository can ever miss cache invalidation**
 * (100+ write sites covered by construction rather than by discipline).
 *
 * Overflow-safety: mutations inside an explicit transaction bump the generation immediately;
 * a later ROLLBACK therefore only causes a redundant invalidation, never a stale read.
 * Transaction control statements and `PRAGMA` are deliberately ignored (they cannot change
 * the data read through the cached queries).
 */
export function wrapMutationTrackingDatabase(
  db: SqlDatabase,
  onMutate: () => void,
): SqlDatabase {
  const notify = (): void => {
    try {
      onMutate();
    } catch {
      // A tracking callback must never break a successful write.
    }
  };

  const wrapped: SqlDatabase = {
    get isTransaction(): boolean {
      return (db as SqlDatabase).isTransaction === true;
    },
    exec(sql: string): void {
      db.exec(sql);
      if (isMutatingExecSql(sql)) notify();
    },
    prepare(sql: string): SqlStatement {
      const stmt = db.prepare(sql);
      if (!isMutatingStatementSql(sql)) return stmt;
      const tracked: SqlStatement = {
        run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
          const result = stmt.run(...params);
          notify();
          return result;
        },
        get: (...params: unknown[]) => stmt.get(...params),
        all: (...params: unknown[]) => stmt.all(...params),
        iterate: (...params: unknown[]) => stmt.iterate(...params),
      };
      if (typeof stmt.setReadBigInts === "function") {
        tracked.setReadBigInts = (enabled: boolean) => stmt.setReadBigInts?.(enabled);
      }
      return tracked;
    },
    close(): void {
      db.close();
    },
  };
  // Collapse the chain so a single lookup from any wrapper reaches the native `DatabaseSync`
  // (needed by `node:sqlite`'s `backup()` instanceof validation).
  rawDbMap.set(wrapped, rawDbMap.get(db) ?? db);
  return wrapped;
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
 *
 * `sourceDb` may be the mutation-tracking proxy produced by `wrapMutationTrackingDatabase()`:
 * the native binding requires a real `DatabaseSync` instance, so the handle is unwrapped through
 * `rawDbMap` first. Without this the call fails with
 * `The "sourceDb" argument must be an instance of Database` (`BACKUP_FAILED`).
 */
export async function backupSqlite(sourceDb: SqlDatabase, destinationPath: string): Promise<number> {
  if (typeof nativeBackup !== "function") {
    throw new Error("node:sqlite backup() is unavailable in this Node runtime (requires Node >= 24)");
  }
  mkdirSync(dirname(destinationPath), { recursive: true });
  const pages = await nativeBackup(unwrapRawSqliteDb(sourceDb), destinationPath);
  return pages;
}
