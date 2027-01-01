/**
 * Shared Layer 1 storage utility primitives (`src/storage/store-helpers.ts`).
 *
 * Single Source of Truth eliminating duplicated boilerplate across M1–M5, Corpus v3,
 * StorageLocationManager, and ETL stores.
 *
 * Layer 1 boundary invariants:
 *  - NEVER imports `node:sqlite`, `@deepseek-ai/*`, `../host/*`, or `../client/*`.
 */
import { createHash } from "node:crypto";
import { closeSync, createReadStream, openSync, readSync, statSync } from "node:fs";
import type { SqlDatabase } from "./sqlite-engine.ts";

const DEFAULT_HASH_CHUNK_BYTES = 4 * 1024 * 1024;

export function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/** Legacy onboarding and metadata readers accept SQLite values coercible to JSON text. */
export function parseJsonValue<T>(raw: unknown, fallback: T): T {
  try {
    return parseJsonSafe(String(raw ?? ""), fallback);
  } catch {
    return fallback;
  }
}

export function parseJsonObject<T extends object = Record<string, unknown>>(raw: unknown): T | null {
  const parsed = parseJsonValue<unknown>(raw, null);
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as T : null;
}

/** Optional projections tolerate unavailable databases. Migration checks must propagate errors. */
export function tableExists(db: SqlDatabase, table: string, mode: "optional" | "strict" = "optional"): boolean {
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(table) !== undefined;
  } catch (error) {
    if (mode === "strict") throw error;
    return false;
  }
}

export function tableColumnNames(db: SqlDatabase, table: string): Set<string> {
  const rows = db.prepare("SELECT name FROM pragma_table_info(?)").all(table);
  return new Set(rows.map(row => String(row.name ?? "")));
}

export function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function fileSizeOrZero(absPath: string): number {
  try {
    const st = statSync(absPath);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

export { makeSnippet } from "../domain/search-provenance.ts";

export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Streaming async SHA-256 over a file (bounded memory, safe for multi-GB SQLite files).
 */
export function sha256FileStream(
  filePath: string,
  chunkBytes: number = DEFAULT_HASH_CHUNK_BYTES,
): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath, { highWaterMark: chunkBytes });
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", (err) => {
      rejectHash(err);
    });
    stream.on("end", () => {
      resolveHash(hash.digest("hex"));
    });
  });
}

/**
 * Streaming synchronous SHA-256 over a file via fixed-size chunks (zero whole-file RAM spike).
 */
export function sha256FileSync(
  absPath: string,
  chunkBytes: number = DEFAULT_HASH_CHUNK_BYTES,
): string {
  const hash = createHash("sha256");
  const fd = openSync(absPath, "r");
  const chunk = Buffer.allocUnsafe(chunkBytes);
  try {
    let bytesRead = 0;
    do {
      bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/**
 * Loads all analyst session identifiers (`sf_sessions.is_analyst = 1`) from `controlDb`
 * for anti-recursion filtering across federated search and analysis batch pulling.
 */
export function loadAnalystSessionIds(
  controlDb: SqlDatabase,
  options?: { readonly includeSessionUids?: boolean },
): Set<string> {
  const ids = new Set<string>();
  const includeUids = options?.includeSessionUids === true;
  const sql = includeUids
    ? "SELECT session_id, session_uid FROM sf_sessions WHERE is_analyst = 1"
    : "SELECT session_id FROM sf_sessions WHERE is_analyst = 1";
  for (const r of controlDb.prepare(sql).all()) {
    if (r.session_id !== null && r.session_id !== undefined) {
      ids.add(String(r.session_id));
    }
    if (includeUids && r.session_uid !== null && r.session_uid !== undefined) {
      ids.add(String(r.session_uid));
    }
  }
  return ids;
}
