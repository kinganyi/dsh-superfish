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
 * Dynamic aliases (e.g. the read-only `dynamicCorpusDb` facade that follows corpus handle
 * hot-swaps) resolve to their *current* native handle on every unwrap. A plain WeakMap entry
 * would pin the handle opened at construction time and go stale after a relocation.
 */
const rawDbAliasResolvers = new WeakMap<SqlDatabase, () => SqlDatabase>();

/** Register a facade that delegates to a possibly-changing native `SqlDatabase` handle. */
export function registerSqliteDbAlias(alias: SqlDatabase, resolveRaw: () => SqlDatabase): void {
  rawDbAliasResolvers.set(alias, resolveRaw);
}

/**
 * Resolves a (possibly proxied) `SqlDatabase` to the native `DatabaseSync` instance underneath it.
 * Handles that were never wrapped are returned unchanged, so this is safe to call unconditionally.
 */
export function unwrapRawSqliteDb(db: SqlDatabase): SqlDatabase {
  let cursor = db;
  // The map is collapsed on insert, but walk defensively (bounded) in case a wrapper is built
  // by hand without going through `wrapMutationTrackingDatabase()`, or a dynamic alias resolves
  // to another mapped wrapper.
  for (let depth = 0; depth < 16; depth += 1) {
    const next = rawDbMap.get(cursor);
    if (next !== undefined && next !== cursor) {
      cursor = next;
      continue;
    }
    const resolver = rawDbAliasResolvers.get(cursor);
    if (resolver === undefined) break;
    let resolved: SqlDatabase;
    try {
      resolved = resolver();
    } catch {
      break;
    }
    if (resolved === cursor) break;
    cursor = resolved;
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

const SQL_CTE_WRITE_RE = /\b(?:insert|update|delete|replace)\b/i;

/**
 * Split a SQL script into statements for mutation classification.
 *
 * Semicolons inside `--` line comments, `/* … *\/` block comments, single-quoted string
 * literals (including `''` escapes), double-quoted / backtick identifiers and `[...]`
 * identifiers are NOT statement separators. Comments and literal bodies are replaced by a
 * single space so keywords inside them cannot be mistaken for data-changing statements.
 */
function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = i + 1 < n ? sql[i + 1] : "";
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i += 1;
      current += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i = Math.min(n, i + 2);
      current += " ";
      continue;
    }
    if (ch === "'" || ch === "\"" || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < n) {
        if (sql[i] === quote) {
          if (i + 1 < n && sql[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      current += " ";
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < n && sql[i] !== "]") i += 1;
      if (i < n) i += 1;
      current += " ";
      continue;
    }
    if (ch === ";") {
      if (current.trim().length > 0) statements.push(current);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  if (current.trim().length > 0) statements.push(current);
  return statements;
}

function firstSqlKeyword(strippedSql: string): string {
  const match = /^[A-Za-z_]+/.exec(strippedSql.trimStart());
  return match ? match[0].toLowerCase() : "";
}

function isMutatingStatementSql(sql: string): boolean {
  for (const statement of splitSqlStatements(sql)) {
    const keyword = firstSqlKeyword(statement);
    if (SQL_MUTATING_KEYWORDS.has(keyword)) return true;
    // `WITH ... INSERT/UPDATE/DELETE` (CTE write) is a mutation even though it starts with `WITH`.
    if (keyword === "with" && SQL_CTE_WRITE_RE.test(statement)) return true;
  }
  return false;
}

function isMutatingExecSql(sql: string): boolean {
  // `exec()` may carry several statements; treat any data/schema-changing statement as a mutation.
  // Transaction control (`BEGIN` / `COMMIT` / `ROLLBACK` / `SAVEPOINT` / `RELEASE`) and `PRAGMA`
  // never invalidate read caches on their own.
  return isMutatingStatementSql(sql);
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
    db.exec(`PRAGMA busy_timeout = ${String(busyMs)};`);
    // SQLite WAL mode transition / -shm recovery locks can return SQLITE_BUSY ("database is
    // locked") immediately WITHOUT invoking the busy handler, even with busy_timeout set first.
    // Retry only that specific lock contention with a bounded time budget (<= busyMs) and staggered
    // OS-level sleeps so concurrent first-open connections converge instead of failing fast.
    const deadline = Date.now() + busyMs;
    const sleepCell = new Int32Array(new SharedArrayBuffer(4));
    let attempt = 0;
    for (;;) {
      try {
        db.exec("PRAGMA journal_mode = WAL;");
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isLockBusy = /database is locked|database table is locked/i.test(msg);
        if (!isLockBusy || Date.now() >= deadline) throw err;
        attempt += 1;
        const sleepMs = Math.min(50, 5 + ((attempt * 13) % 23));
        Atomics.wait(sleepCell, 0, 0, sleepMs);
      }
    }
    db.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA recursive_triggers = ON;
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
        // `INSERT/UPDATE/DELETE ... RETURNING` is executed through get()/all()/iterate() and DOES
        // write; every successful such call must bump the generation just like run().
        get(...params: unknown[]): Record<string, unknown> | undefined {
          const result = stmt.get(...params);
          notify();
          return result;
        },
        all(...params: unknown[]): Array<Record<string, unknown>> {
          const result = stmt.all(...params);
          notify();
          return result;
        },
        iterate(...params: unknown[]): IterableIterator<Record<string, unknown>> {
          // node:sqlite steps the statement lazily; notifying at hand-out is conservative (an
          // unused iterator causes at most a redundant invalidation, never a stale read).
          const iter = stmt.iterate(...params);
          notify();
          return iter;
        },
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
  // Key by the bottom-most native handle: a nested call may arrive through a different wrapper
  // or through the raw handle, and all of them share the same SQLite transaction.
  const txKey = unwrapRawSqliteDb(db);
  const depth = txDepthMap.get(txKey) ?? 0;
  if (depth === 0) {
    db.exec("BEGIN IMMEDIATE");
    txDepthMap.set(txKey, 1);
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
      txDepthMap.set(txKey, 0);
    }
  }

  const sp = `sf_sp_${String(depth)}`;
  db.exec(`SAVEPOINT ${sp}`);
  txDepthMap.set(txKey, depth + 1);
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
    txDepthMap.set(txKey, depth);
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
