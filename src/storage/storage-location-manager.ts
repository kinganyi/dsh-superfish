/**
 * Layer 1 Storage Ops — Managed Storage Locations, Six-Phase Streaming Relocation Engine,
 * Crash-Residue Protection, and 5-Scenario Disk Self-Healing & Reconciliation.
 *
 * Boundary invariants:
 *  - SQLite access ONLY via `./sqlite-engine.ts` (never imports `node:sqlite`).
 *  - Zero imports from `@deepseek-ai/*`, `../host/*`, or `../client/*`.
 *  - Zero hardcoded platform drive paths.
 *  - Atomic writes via temp file + fsync + rename (UTF-8 without BOM).
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { ftsTerms, tokenize } from "../domain/search-provenance.ts";
import {
  STORAGE_LOCATIONS_SCHEMA,
  validateRelocationPathPair,
  type DiskReconcileIssue,
  type ManagedStorageKind,
  type RelocationJobStatus,
  type RelocationJobView,
  type RelocationPhase,
  type RelocationPreflightResult,
  type StorageLocationsConfig,
  type StorageReconcileReport,
  type VaultMissingDocView,
} from "../domain/storage-location.ts";
import { inImmediateTx, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import { fileSizeOrZero, parseJsonSafe, strOrNull } from "./store-helpers.ts";
import {
  atomicWriteFile,
  normalizePathForCompare,
  resolveSafeSubpath,
} from "./versioned-file-store.ts";

// ── Constants ────────────────────────────────────────────────────────────────

export const STORAGE_LOCATIONS_FILENAME = "storage-locations.json";
export const STORAGE_RELOCATION_MARKER_FILENAME = ".storage-relocation-pending.json";

const COPY_CHUNK_BYTES = 1024 * 1024; // 1 MiB streaming buffer
const SPACE_OVERHEAD_FACTOR = 1.15;
const SPACE_MARGIN_BYTES = 32 * 1024 * 1024; // 32 MiB safety headroom
const PERSIST_THROTTLE_MS = 250;
const SQLITE_MAGIC_HEADER = Buffer.from("SQLite format 3\0", "ascii");
const SQLITE_WAL_FORMAT_VERSION = 2;
const SQLITE_WAL_BUSY_TIMEOUT_MS = 10_000;

const CORPUS_MANAGED_SUBDIRS = ["corpus-archive", "corpus-blobs"] as const;
const CORPUS_CLEANUP_ROOT_FILES = ["corpus.sqlite", "corpus.sqlite-wal", "corpus.sqlite-shm"] as const;
const NON_LOCAL_SOURCE_FORMATS = new Set(["live", "protocol", "webhook", "im", "memory"]);
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;

// ── Public Interfaces ────────────────────────────────────────────────────────

export interface StorageRelocationHooks {
  readonly onQuiesce: (kind: ManagedStorageKind) => Promise<void> | void;
  readonly onResume: (kind: ManagedStorageKind, newRoot: string) => Promise<void> | void;
}

export interface StorageLocationManagerDeps {
  readonly dataDir: string;
  readonly controlDb: SqlDatabase;
  readonly memoryDb: SqlDatabase;
  readonly getCorpusDb: () => SqlDatabase;
  readonly hooks?: StorageRelocationHooks;
}

export interface StartRelocationParams {
  readonly kind: ManagedStorageKind;
  readonly targetPath: string;
  readonly cleanupSource?: boolean;
  readonly actorId: string;
}

export type StartRelocationResult =
  | { readonly ok: true; readonly job: RelocationJobView }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly activeJobId?: string;
      readonly issues?: readonly string[];
    };

export type RestoreMissingVaultDocResult =
  | {
      readonly ok: true;
      readonly docId: string;
      readonly relPath: string;
      readonly absPath: string;
      readonly restoredVersion: number;
      readonly sizeBytes: number;
      readonly rawSha256: string;
      readonly restoredBy: string;
      readonly restoredAt: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type ConfirmDeleteMissingVaultDocResult =
  | {
      readonly ok: true;
      readonly docId: string;
      readonly rootFingerprint: string;
      readonly relPath: string;
      readonly reason: string;
      readonly deletedBy: string;
      readonly tombstonedAt: string;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export type RebindMissingVaultRootResult =
  | {
      readonly ok: true;
      readonly rootFingerprint: string;
      readonly newRootPath: string;
      readonly status: "active";
      readonly reboundBy: string;
      readonly reboundAt: string;
      readonly reconcileReport: StorageReconcileReport;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

// ── Internal Types & Helpers ─────────────────────────────────────────────────

interface RelocationMarkerPayload {
  readonly jobId: string;
  readonly kind: ManagedStorageKind;
  readonly sourcePath: string;
  readonly targetPath: string;
  readonly phase: RelocationPhase;
  readonly status: RelocationJobStatus;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly actorId: string;
  readonly abortedReason?: string;
}

interface ManagedFileEntry {
  readonly relPath: string;
  readonly absPath: string;
  readonly sizeBytes: number;
}

interface CopiedFileManifestEntry extends ManagedFileEntry {
  readonly stageAbsPath: string;
  readonly destAbsPath: string;
  readonly sourceSha256: string;
}

interface PromotedFileRecord {
  readonly destAbsPath: string;
  backupAbsPath: string | null;
  promoted: boolean;
}

interface MutableRelocationJob {
  readonly jobId: string;
  readonly kind: ManagedStorageKind;
  readonly sourcePath: string;
  readonly targetPath: string;
  phase: RelocationPhase;
  status: RelocationJobStatus;
  totalFiles: number;
  copiedFiles: number;
  verifiedFiles: number;
  totalBytes: number;
  copiedBytes: number;
  percent: number;
  currentFile: string | null;
  readonly cleanupSource: boolean;
  readonly startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  readonly warnings: string[];
}

class RelocationStepError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RelocationStepError";
    this.code = code;
  }
}

function defaultStorageLocations(dataDir: string): StorageLocationsConfig {
  const absDataDir = resolve(dataDir);
  return {
    schema: STORAGE_LOCATIONS_SCHEMA,
    corpusRoot: absDataDir,
    vaultRoot: resolve(absDataDir, "vault"),
    updatedAt: nowIso(),
    updatedBy: "system",
  };
}

function isNonEmptyAbsolute(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed)) return true;
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  if (trimmed.startsWith("\\\\") && /^\\\\[^\\]+\\[^\\]+/.test(trimmed)) return true;
  return false;
}

function isDirectorySafe(absPath: string): boolean {
  try {
    return statSync(absPath).isDirectory();
  } catch {
    return false;
  }
}

function isFileSafe(absPath: string): boolean {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

/** lstat-based existence check: a dangling symlink / junction still counts as an existing entry. */
function pathEntryExists(absPath: string): boolean {
  try {
    lstatSync(absPath);
    return true;
  } catch {
    return false;
  }
}

function isExcludedVaultEntry(name: string, isDir: boolean): boolean {
  if (name === ".git" || name === ".tmp") return true;
  if (name.startsWith(".tmp.") || name.endsWith(".tmp")) return true;
  if (name.startsWith(".sf-relocate-stage-")) return true;
  if (name.startsWith(".sf-relocate-backup-")) return true;
  if (!isDir) {
    if (name.endsWith(".lock") || name.startsWith(".~lock.") || name.startsWith("~$")) return true;
    if (/^\..*lock$/i.test(name)) return true;
  }
  return false;
}

function isLocalFilePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || URL_SCHEME_RE.test(trimmed)) return false;
  return isNonEmptyAbsolute(trimmed);
}

function findNearestExistingAncestor(absPath: string): string | null {
  let cursor = resolve(absPath);
  while (true) {
    if (existsSync(cursor)) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function probeAvailableDiskBytes(targetPath: string): {
  readonly availableBytes: number;
  readonly probed: boolean;
  readonly warning: string | null;
} {
  const ancestor = findNearestExistingAncestor(targetPath);
  if (!ancestor) {
    return {
      availableBytes: -1,
      probed: false,
      warning: "无法定位目标路径的有效父目录，跳过磁盘剩余空间自动探测，请手动确认空间充足",
    };
  }
  try {
    const stats = statfsSync(ancestor);
    const bsize = Number(stats.bsize);
    const bavail = Number(stats.bavail);
    const bfree = Number(stats.bfree);
    const blocks = Number.isFinite(bavail) && bavail >= 0 ? bavail : bfree;
    if (!Number.isFinite(bsize) || bsize <= 0 || !Number.isFinite(blocks) || blocks < 0) {
      return {
        availableBytes: -1,
        probed: false,
        warning: "磁盘剩余空间探测返回无效值，请手动确认目标磁盘空间充足",
      };
    }
    return {
      availableBytes: Math.floor(blocks * bsize),
      probed: true,
      warning: null,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      availableBytes: -1,
      probed: false,
      warning: `无法通过 statfsSync 探测目标磁盘空间（${detail}），请手动确认目标磁盘空间充足`,
    };
  }
}

function formatBytesHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知";
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

function collectFilesRecursive(
  rootDir: string,
  currentDir: string,
  excludeFn: ((name: string, isDir: boolean) => boolean) | null,
  out: ManagedFileEntry[],
): void {
  if (!existsSync(currentDir) || !isDirectorySafe(currentDir)) return;
  const entries = readdirSync(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const isDir = entry.isDirectory();
    if (excludeFn && excludeFn(entry.name, isDir)) continue;
    const abs = join(currentDir, entry.name);
    if (isDir) {
      collectFilesRecursive(rootDir, abs, excludeFn, out);
    } else if (entry.isFile()) {
      const st = statSync(abs);
      const rel = relative(rootDir, abs).replace(/\\/g, "/");
      out.push({ relPath: rel, absPath: abs, sizeBytes: st.size });
    }
  }
}

/**
 * Surgically collects ONLY files governed by `kind`.
 *  - `corpus`: ONLY `corpus.sqlite` (no `-wal`/`-shm`), `corpus-archive/**`, `corpus-blobs/**`.
 *    NEVER touches `control.sqlite`, `memory.sqlite`, `docs/`, `vault/`, `backups/`, or `.superfish.lock`.
 *  - `vault`: All regular files under `vaultRoot` excluding `.git`, `.tmp`, and hidden lock files.
 */
function collectManagedFiles(kind: ManagedStorageKind, sourceRoot: string): ManagedFileEntry[] {
  const absSource = resolve(sourceRoot);
  if (!existsSync(absSource) || !isDirectorySafe(absSource)) return [];

  const entries: ManagedFileEntry[] = [];
  if (kind === "corpus") {
    const hotDb = join(absSource, "corpus.sqlite");
    if (existsSync(hotDb) && isFileSafe(hotDb)) {
      entries.push({
        relPath: "corpus.sqlite",
        absPath: hotDb,
        sizeBytes: statSync(hotDb).size,
      });
    }
    for (const sub of CORPUS_MANAGED_SUBDIRS) {
      const subDir = join(absSource, sub);
      collectFilesRecursive(
        absSource,
        subDir,
        (name, isDir) =>
          name === ".tmp"
          || name.startsWith(".tmp.")
          || name.endsWith(".tmp")
          || name.startsWith(".sf-relocate-stage-")
          || (!isDir && name.endsWith(".lock")),
        entries,
      );
    }
  } else {
    collectFilesRecursive(absSource, absSource, isExcludedVaultEntry, entries);
  }

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return entries;
}

function isAllowedCorpusCleanupRel(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/");
  if ((CORPUS_CLEANUP_ROOT_FILES as readonly string[]).includes(norm)) return true;
  return norm.startsWith("corpus-archive/") || norm.startsWith("corpus-blobs/");
}

function waitForStreamEvent(
  stream: NodeJS.EventEmitter,
  okEvent: "drain" | "finish",
): Promise<void> {
  return new Promise((res, rej) => {
    const onOk = (): void => {
      stream.removeListener("error", onErr);
      res();
    };
    const onErr = (err: Error): void => {
      stream.removeListener(okEvent, onOk);
      rej(err);
    };
    stream.once(okEvent, onOk);
    stream.once("error", onErr);
  });
}

async function streamCopyAndHash(
  srcAbs: string,
  destAbs: string,
  onChunkBytes: (bytes: number) => void,
): Promise<string> {
  mkdirSync(dirname(destAbs), { recursive: true });
  const hash = createHash("sha256");
  const reader = createReadStream(srcAbs, { highWaterMark: COPY_CHUNK_BYTES });
  const writer = createWriteStream(destAbs, { highWaterMark: COPY_CHUNK_BYTES });

  let writerError: Error | null = null;
  const captureWriterError = (err: Error): void => {
    writerError = err;
  };
  writer.on("error", captureWriterError);

  try {
    for await (const rawChunk of reader) {
      if (writerError) throw writerError;
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);
      hash.update(buf);
      const canContinue = writer.write(buf);
      if (!canContinue) {
        await waitForStreamEvent(writer, "drain");
      }
      onChunkBytes(buf.length);
    }
    if (writerError) throw writerError;
    writer.end();
    await waitForStreamEvent(writer, "finish");
    return hash.digest("hex");
  } catch (err) {
    reader.destroy();
    writer.destroy();
    throw err;
  } finally {
    writer.removeListener("error", captureWriterError);
  }
}

async function verifyDestinationFile(
  absPath: string,
  expectedSha256: string,
  checkSqliteHeader: boolean,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const hash = createHash("sha256");
  const reader = createReadStream(absPath, { highWaterMark: COPY_CHUNK_BYTES });
  let totalRead = 0;
  let headerBytes = Buffer.alloc(0);

  for await (const rawChunk of reader) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as string);
    if (checkSqliteHeader && headerBytes.length < SQLITE_MAGIC_HEADER.length) {
      const need = SQLITE_MAGIC_HEADER.length - headerBytes.length;
      headerBytes = Buffer.concat([headerBytes, buf.subarray(0, need)]);
    }
    totalRead += buf.length;
    hash.update(buf);
  }

  const actualSha256 = hash.digest("hex");
  if (actualSha256 !== expectedSha256) {
    return {
      ok: false,
      reason: `逐字节内容校验失配（expected=${expectedSha256.slice(0, 12)} actual=${actualSha256.slice(0, 12)}）`,
    };
  }
  if (checkSqliteHeader && totalRead > 0) {
    if (
      headerBytes.length < SQLITE_MAGIC_HEADER.length
      || !headerBytes.subarray(0, SQLITE_MAGIC_HEADER.length).equals(SQLITE_MAGIC_HEADER)
    ) {
      return {
        ok: false,
        reason: "SQLite 文件魔数头校验失败（非有效 SQLite format 3 文件）",
      };
    }
  }
  return { ok: true };
}

/** Reads the first 20 SQLite header bytes (null when unreadable/short). */
function readSqliteHeader(absPath: string): Buffer | null {
  let fd = -1;
  try {
    fd = openSync(absPath, "r");
    const header = Buffer.alloc(20);
    const readBytes = readSync(fd, header, 0, header.length, 0);
    if (readBytes < 20) return null;
    return header;
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close failure on a probe handle
      }
    }
  }
}

function sqliteHeaderIsValid(header: Buffer | null): boolean {
  return header !== null
    && header.subarray(0, SQLITE_MAGIC_HEADER.length).equals(SQLITE_MAGIC_HEADER);
}

/**
 * O1: true when the SQLite header declares WAL format (file format write/read version == 2).
 * Reading 20 header bytes is enough and never mutates the file.
 */
function sqliteHeaderDeclaresWal(absPath: string): boolean {
  const header = readSqliteHeader(absPath);
  return sqliteHeaderIsValid(header)
    && header![18] === SQLITE_WAL_FORMAT_VERSION
    && header![19] === SQLITE_WAL_FORMAT_VERSION;
}

/** O1: returns a reason string when a non-empty `-wal` sidecar is still present, else null. */
function describePendingWal(absPath: string): string | null {
  const walBytes = fileSizeOrZero(`${absPath}-wal`);
  if (walBytes > 0) {
    return `仍残留非空 -wal（${String(walBytes)} 字节）`;
  }
  return null;
}

/**
 * O1: verifies a copied `.sqlite` file (magic header + `PRAGMA quick_check`) and rejects any
 * non-empty `-wal` that appeared next to it. A read-only open of a WAL-mode file may create a
 * 0-byte `-wal` and a (possibly multi-KiB) `-shm`; both are removed so they never reach the target.
 */
function verifyCopiedSqliteReadable(
  absPath: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!sqliteHeaderIsValid(readSqliteHeader(absPath))) {
    return { ok: false, reason: "SQLite 文件魔数头校验失败（非有效 SQLite format 3 文件）" };
  }
  const pendingWal = describePendingWal(absPath);
  if (pendingWal) {
    return { ok: false, reason: `目标副本 ${pendingWal}` };
  }
  let roDb: SqlDatabase | null = null;
  let verificationFailure: string | null = null;
  try {
    roDb = openSqlite(absPath, { readOnly: true });
    const row = roDb.prepare("PRAGMA quick_check").get();
    const quickCheck = row ? String(Object.values(row)[0] ?? "") : "";
    if (quickCheck.toLowerCase() !== "ok") {
      verificationFailure = `PRAGMA quick_check 未通过（${quickCheck || "empty"}）`;
    }
  } catch (err) {
    verificationFailure = `只读打开/quick_check 失败：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    try {
      roDb?.close();
    } catch {
      // ignore close failure on a verification handle
    }
  }

  if (verificationFailure) {
    return { ok: false, reason: verificationFailure };
  }

  // A read-only open of a WAL-mode copy can leave sidecars behind. Handle the two kinds apart:
  //  - `-wal` is DATA: a non-empty one still holds unmerged frames, so the copy fails (it is
  //    never deleted); only the 0-byte `-wal` created by our probe open is removed.
  //  - `-shm` is a pure shared-memory byproduct (commonly several KiB, not necessarily 0): it is
  //    always safe to delete, whatever its size, and SQLite recreates it on the next open.
  const walPath = `${absPath}-wal`;
  const walBytes = fileSizeOrZero(walPath);
  if (walBytes > 0) {
    return { ok: false, reason: `目标副本 仍残留非空 -wal（${String(walBytes)} 字节）` };
  }
  try {
    rmSync(walPath, { force: true });
  } catch {
    // best-effort: a 0-byte -wal carries no data and never blocks a later open
  }
  try {
    rmSync(`${absPath}-shm`, { force: true });
  } catch {
    // best-effort: -shm is shared memory, never data
  }
  return { ok: true };
}

function safeRemoveDirIfEmpty(dirPath: string): void {
  try {
    if (!existsSync(dirPath) || !isDirectorySafe(dirPath)) return;
    if (readdirSync(dirPath).length === 0) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // ignore best-effort empty-dir prune
  }
}

function pruneEmptySubdirsBottomUp(rootDir: string, currentDir: string): void {
  if (!existsSync(currentDir) || !isDirectorySafe(currentDir)) return;
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const child = join(currentDir, entry.name);
    pruneEmptySubdirsBottomUp(rootDir, child);
  }
  if (normalizePathForCompare(currentDir) !== normalizePathForCompare(rootDir)) {
    safeRemoveDirIfEmpty(currentDir);
  }
}

function computeRelocationPercent(job: {
  readonly phase: RelocationPhase;
  readonly status: RelocationJobStatus;
  readonly totalFiles: number;
  readonly copiedFiles: number;
  readonly verifiedFiles: number;
  readonly totalBytes: number;
  readonly copiedBytes: number;
}): number {
  if (job.status === "done" || job.phase === "done") return 100;
  if (job.phase === "idle" || job.phase === "preflight") return 0;
  if (job.phase === "quiescing") return 2;
  if (job.phase === "copying") {
    if (job.totalBytes > 0) {
      const ratio = Math.min(1, Math.max(0, job.copiedBytes / job.totalBytes));
      return Math.min(80, Math.max(2, Math.round(2 + ratio * 78)));
    }
    if (job.totalFiles > 0) {
      const ratio = Math.min(1, Math.max(0, job.copiedFiles / job.totalFiles));
      return Math.min(80, Math.max(2, Math.round(2 + ratio * 78)));
    }
    return 80;
  }
  if (job.phase === "verifying") {
    if (job.totalFiles > 0) {
      const ratio = Math.min(1, Math.max(0, job.verifiedFiles / job.totalFiles));
      return Math.min(95, Math.max(80, Math.round(80 + ratio * 15)));
    }
    return 95;
  }
  if (job.phase === "switching") return 97;
  if (job.phase === "cleanup") return 99;
  // failed / aborted: reflect progress achieved prior to stopping
  if (job.totalBytes > 0 && job.copiedBytes > 0) {
    return Math.min(99, Math.round((job.copiedBytes / job.totalBytes) * 80));
  }
  return 0;
}

function isReadOnlySqliteError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /readonly/i.test(msg);
}

// ── Top-Level Atomic Storage Location Config Functions ───────────────────────

/**
 * Atomically persists `<dataDir>/storage-locations.json` via temp file + `fsync` + `renameSync`
 * (UTF-8 strictly without BOM).
 */
export function saveStorageLocationsAtomic(
  dataDir: string,
  cfg: StorageLocationsConfig,
): StorageLocationsConfig {
  const absDataDir = resolve(dataDir);
  if (!isNonEmptyAbsolute(cfg.corpusRoot)) {
    throw new Error(`INVALID_STORAGE_LOCATION: corpusRoot must be an absolute path, got ${String(cfg.corpusRoot)}`);
  }
  if (!isNonEmptyAbsolute(cfg.vaultRoot)) {
    throw new Error(`INVALID_STORAGE_LOCATION: vaultRoot must be an absolute path, got ${String(cfg.vaultRoot)}`);
  }

  const canonical: StorageLocationsConfig = {
    schema: STORAGE_LOCATIONS_SCHEMA,
    corpusRoot: resolve(cfg.corpusRoot.trim()),
    vaultRoot: resolve(cfg.vaultRoot.trim()),
    updatedAt: typeof cfg.updatedAt === "string" && cfg.updatedAt.trim().length > 0 ? cfg.updatedAt.trim() : nowIso(),
    updatedBy: typeof cfg.updatedBy === "string" && cfg.updatedBy.trim().length > 0 ? cfg.updatedBy.trim() : "system",
  };

  mkdirSync(absDataDir, { recursive: true });
  const targetFile = join(absDataDir, STORAGE_LOCATIONS_FILENAME);
  atomicWriteFile(targetFile, `${JSON.stringify(canonical, null, 2)}\n`);
  return canonical;
}

function abortRunningRelocationResidue(dataDir: string, controlDb?: SqlDatabase): void {
  const absDataDir = resolve(dataDir);
  const now = nowIso();

  // 1. Detect & neutralize crash-residue pending marker on disk
  const markerPath = join(absDataDir, STORAGE_RELOCATION_MARKER_FILENAME);
  if (existsSync(markerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
      if (parsed.status === "running") {
        const abortedMarker: RelocationMarkerPayload = {
          jobId: String(parsed.jobId ?? "unknown"),
          kind: parsed.kind === "vault" ? "vault" : "corpus",
          sourcePath: String(parsed.sourcePath ?? absDataDir),
          targetPath: String(parsed.targetPath ?? ""),
          phase: "aborted",
          status: "aborted",
          startedAt: String(parsed.startedAt ?? now),
          updatedAt: now,
          actorId: String(parsed.actorId ?? "system"),
          abortedReason: "startup_detected_running_relocation_residue",
        };
        atomicWriteFile(markerPath, `${JSON.stringify(abortedMarker, null, 2)}\n`);
      }
    } catch {
      try {
        unlinkSync(markerPath);
      } catch {
        // ignore unremovable corrupt marker
      }
    }
  }

  // 2. Abort any lingering `running` rows in `sf_storage_relocations`
  if (controlDb) {
    try {
      controlDb
        .prepare(
          `UPDATE sf_storage_relocations
           SET status = 'aborted',
               phase = 'aborted',
               updated_at = ?,
               finished_at = COALESCE(finished_at, ?),
               error_code = COALESCE(error_code, 'CRASH_RECOVERY_ABORTED'),
               error_message = COALESCE(error_message, '启动检测到上次迁移停留在 running 态，已自动标记为 aborted，保持原目录不变')
           WHERE status = 'running'`,
        )
        .run(now, now);
    } catch {
      // Table may not exist yet before migrations run
    }
  }
}

/**
 * Loads & validates `<dataDir>/storage-locations.json`.
 *  - Returns backward-compatible defaults (`corpusRoot = dataDir`, `vaultRoot = join(dataDir, "vault")`)
 *    when the file does not exist yet.
 *  - Automatically detects crash residue (`running` relocation marker or DB rows) on startup,
 *    marks them `aborted`, and NEVER switches to an unverified incomplete target directory.
 */
export function loadStorageLocations(
  dataDir: string,
  controlDb?: SqlDatabase,
): StorageLocationsConfig {
  const absDataDir = resolve(dataDir);
  abortRunningRelocationResidue(absDataDir, controlDb);

  const filePath = join(absDataDir, STORAGE_LOCATIONS_FILENAME);
  if (!existsSync(filePath)) {
    return defaultStorageLocations(absDataDir);
  }

  try {
    const rawText = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const defaults = defaultStorageLocations(absDataDir);

    // Protect against any legacy/corrupted residue object embedded inside storage-locations.json
    const hadRunningResidue =
      parsed.relocationStatus === "running"
      || parsed.status === "running"
      || (
        typeof parsed.pendingRelocation === "object"
        && parsed.pendingRelocation !== null
        && (parsed.pendingRelocation as Record<string, unknown>).status === "running"
      );

    const corpusRoot =
      parsed.schema === STORAGE_LOCATIONS_SCHEMA && isNonEmptyAbsolute(parsed.corpusRoot)
        ? resolve(parsed.corpusRoot.trim())
        : defaults.corpusRoot;
    const vaultRoot =
      parsed.schema === STORAGE_LOCATIONS_SCHEMA && isNonEmptyAbsolute(parsed.vaultRoot)
        ? resolve(parsed.vaultRoot.trim())
        : defaults.vaultRoot;

    const cleanConfig: StorageLocationsConfig = {
      schema: STORAGE_LOCATIONS_SCHEMA,
      corpusRoot,
      vaultRoot,
      updatedAt:
        typeof parsed.updatedAt === "string" && parsed.updatedAt.trim().length > 0
          ? parsed.updatedAt.trim()
          : defaults.updatedAt,
      updatedBy:
        typeof parsed.updatedBy === "string" && parsed.updatedBy.trim().length > 0
          ? parsed.updatedBy.trim()
          : defaults.updatedBy,
    };

    if (hadRunningResidue) {
      // Rewrite cleanly without residue while keeping original verified roots intact
      saveStorageLocationsAtomic(absDataDir, cleanConfig);
    }

    return cleanConfig;
  } catch {
    return defaultStorageLocations(absDataDir);
  }
}

// ── StorageLocationManager ───────────────────────────────────────────────────

export class StorageLocationManager {
  private readonly dataDir: string;
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly getCorpusDb: () => SqlDatabase;
  private readonly hooks: StorageRelocationHooks;

  private locations: StorageLocationsConfig;
  private activeJob: MutableRelocationJob | null = null;
  private activePromise: Promise<void> | null = null;
  private lastPersistAtMs = 0;

  constructor(deps: StorageLocationManagerDeps) {
    this.dataDir = resolve(deps.dataDir);
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.getCorpusDb = deps.getCorpusDb;
    this.hooks = deps.hooks ?? {
      onQuiesce: () => undefined,
      onResume: () => undefined,
    };
    this.locations = loadStorageLocations(this.dataDir, this.controlDb);
  }

  getLocations(): StorageLocationsConfig {
    return { ...this.locations };
  }

  reloadLocations(): StorageLocationsConfig {
    this.locations = loadStorageLocations(this.dataDir, this.controlDb);
    return this.getLocations();
  }

  getActiveRelocationJob(): RelocationJobView | null {
    return this.activeJob ? this.toJobView(this.activeJob) : null;
  }

  getRelocationJob(jobId: string): RelocationJobView | null {
    if (this.activeJob && this.activeJob.jobId === jobId) {
      return this.toJobView(this.activeJob);
    }
    const row = this.controlDb
      .prepare("SELECT * FROM sf_storage_relocations WHERE job_id = ?")
      .get(jobId);
    return row ? this.mapRelocationRow(row) : null;
  }

  listRelocationJobs(limit: number = 20): readonly RelocationJobView[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_storage_relocations ORDER BY started_at DESC LIMIT ?")
      .all(safeLimit);
    return rows.map((r) => {
      const id = String(r.job_id);
      if (this.activeJob && this.activeJob.jobId === id) {
        return this.toJobView(this.activeJob);
      }
      return this.mapRelocationRow(r);
    });
  }

  async waitForRelocation(jobId?: string): Promise<RelocationJobView | null> {
    if (this.activePromise) {
      if (!jobId || this.activeJob?.jobId === jobId) {
        await this.activePromise;
      }
    }
    if (jobId) return this.getRelocationJob(jobId);
    const latest = this.listRelocationJobs(1);
    return latest[0] ?? null;
  }

  // ── Preflight & Six-Phase Relocation Engine ──────────────────────────────

  preflightRelocation(kind: ManagedStorageKind, targetPath: string): RelocationPreflightResult {
    const sourcePath = kind === "corpus" ? this.locations.corpusRoot : this.locations.vaultRoot;
    const trimmedTarget = typeof targetPath === "string" ? targetPath.trim() : "";

    const forbiddenRoots: string[] = [];
    const targetNormKey = isNonEmptyAbsolute(trimmedTarget)
      ? normalizePathForCompare(trimmedTarget)
      : "";
    const dataDirNormKey = normalizePathForCompare(this.dataDir);

    if (kind === "corpus") {
      // Allow moving corpus back to dataDir (which contains vault/), otherwise forbid overlapping vaultRoot
      if (targetNormKey !== dataDirNormKey) {
        forbiddenRoots.push(this.locations.vaultRoot);
      }
    } else {
      // Vault must never overlap an independent corpusRoot
      if (normalizePathForCompare(this.locations.corpusRoot) !== dataDirNormKey) {
        forbiddenRoots.push(this.locations.corpusRoot);
      }
    }

    const pathCheck = validateRelocationPathPair(sourcePath, trimmedTarget, forbiddenRoots);
    const blockingIssues: string[] = [];
    const advisoryIssues: string[] = [];

    for (const issue of pathCheck.issues) {
      blockingIssues.push(this.localizePathIssue(issue));
    }

    if (kind === "vault" && targetNormKey && targetNormKey === dataDirNormKey) {
      blockingIssues.push("知识库目标目录不能直接设为 SuperFish 根数据目录，请指定独立子目录或其他目录");
    }

    const managedFiles = collectManagedFiles(kind, sourcePath);
    const totalFiles = managedFiles.length;
    const totalBytes = managedFiles.reduce((sum, f) => sum + f.sizeBytes, 0);
    const requiredBytes = Math.ceil(totalBytes * SPACE_OVERHEAD_FACTOR) + SPACE_MARGIN_BYTES;

    let resolvedTarget = trimmedTarget;
    let targetExists = false;
    let targetNonEmpty = false;
    let availableBytes = -1;

    if (isNonEmptyAbsolute(trimmedTarget)) {
      resolvedTarget = resolve(trimmedTarget);
      if (existsSync(resolvedTarget)) {
        targetExists = true;
        if (!isDirectorySafe(resolvedTarget)) {
          blockingIssues.push(`目标路径已存在且不是目录：${resolvedTarget}`);
        } else {
          try {
            const existingEntries = readdirSync(resolvedTarget);
            targetNonEmpty = existingEntries.length > 0;
            if (targetNonEmpty) {
              // A non-empty destination is allowed only when none of the managed files would
              // overwrite an existing entry. A silent same-name overwrite is unrecoverable
              // user-data loss (and the old rollback deleted those pre-existing files).
              const conflicts: string[] = [];
              for (const entry of managedFiles) {
                let destAbsPath: string;
                try {
                  destAbsPath = resolveSafeSubpath(resolvedTarget, entry.relPath);
                } catch (err) {
                  blockingIssues.push(
                    `目标目录内路径不安全，无法写入受管文件 ${entry.relPath}：${err instanceof Error ? err.message : String(err)}`,
                  );
                  continue;
                }
                if (pathEntryExists(destAbsPath)) conflicts.push(entry.relPath);
              }
              const targetHasCorpusDb = kind === "corpus" && pathEntryExists(join(resolvedTarget, "corpus.sqlite"));
              if (conflicts.length > 0) {
                const preview = conflicts.slice(0, 5).join("、");
                blockingIssues.push(
                  `目标目录中已存在同名文件或目录（${String(conflicts.length)} 项：${preview}${conflicts.length > 5 ? " 等" : ""}），为防止覆盖已有文件已拒绝迁移：${resolvedTarget}`,
                );
              } else if (targetHasCorpusDb) {
                blockingIssues.push(
                  `目标目录已存在 corpus.sqlite，为防止覆盖已有语料库已拒绝迁移：${resolvedTarget}`,
                );
              } else {
                advisoryIssues.push(
                  `目标目录非空（当前包含 ${String(existingEntries.length)} 项内容），未发现同名冲突，迁移只写入受管文件，其余内容保持不动`,
                );
              }
            }
          } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            blockingIssues.push(`无法读取目标目录内容（${detail}）`);
          }
        }
      }

      const spaceProbe = probeAvailableDiskBytes(resolvedTarget);
      availableBytes = spaceProbe.availableBytes;
      if (!spaceProbe.probed && spaceProbe.warning) {
        advisoryIssues.push(spaceProbe.warning);
      } else if (spaceProbe.probed && availableBytes < requiredBytes) {
        blockingIssues.push(
          `目标磁盘剩余空间不足：预计需要 ${formatBytesHuman(requiredBytes)}（含 15% 余量与 32 MiB 缓冲），当前仅剩 ${formatBytesHuman(availableBytes)}`,
        );
      }
    }

    return {
      ok: blockingIssues.length === 0,
      sourcePath,
      targetPath: resolvedTarget,
      targetExists,
      targetNonEmpty,
      totalFiles,
      totalBytes,
      requiredBytes,
      availableBytes,
      issues: [...blockingIssues, ...advisoryIssues],
    };
  }

  startRelocation(params: StartRelocationParams): StartRelocationResult {
    if (this.activeJob && this.activeJob.status === "running") {
      return {
        ok: false,
        code: "RELOCATION_IN_PROGRESS",
        message: `已有进行中的迁移任务（${this.activeJob.jobId}），请等待完成后再发起新迁移`,
        activeJobId: this.activeJob.jobId,
      };
    }

    const kind = params.kind;
    const sourcePath = kind === "corpus" ? this.locations.corpusRoot : this.locations.vaultRoot;
    const rawTarget = typeof params.targetPath === "string" ? params.targetPath.trim() : "";
    const resolvedTarget = isNonEmptyAbsolute(rawTarget) ? resolve(rawTarget) : rawTarget;
    const actorId = params.actorId.trim() || "owner";
    const now = nowIso();
    const jobId = nextId("relocation");

    const job: MutableRelocationJob = {
      jobId,
      kind,
      sourcePath,
      targetPath: resolvedTarget,
      phase: "preflight",
      status: "running",
      totalFiles: 0,
      copiedFiles: 0,
      verifiedFiles: 0,
      totalBytes: 0,
      copiedBytes: 0,
      percent: 0,
      currentFile: null,
      cleanupSource: params.cleanupSource === true,
      startedAt: now,
      updatedAt: now,
      finishedAt: null,
      errorCode: null,
      errorMessage: null,
      warnings: [],
    };

    this.controlDb
      .prepare(
        `INSERT INTO sf_storage_relocations
         (job_id, kind, source_path, target_path, phase, status, total_files, copied_files,
          verified_files, total_bytes, copied_bytes, cleanup_source, started_at, updated_at,
          finished_at, error_code, error_message, warnings_json)
         VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, 0, ?, ?, ?, NULL, NULL, NULL, '[]')`,
      )
      .run(
        job.jobId,
        job.kind,
        job.sourcePath,
        job.targetPath,
        job.phase,
        job.status,
        job.cleanupSource ? 1 : 0,
        job.startedAt,
        job.updatedAt,
      );

    this.writeRelocationMarker(job, actorId);
    this.activeJob = job;
    this.lastPersistAtMs = Date.now();

    const snapshot = this.toJobView(job);
    this.activePromise = this.executeSixPhaseRelocation(job, rawTarget, actorId);
    return { ok: true, job: snapshot };
  }

  private async executeSixPhaseRelocation(
    job: MutableRelocationJob,
    rawTargetPath: string,
    actorId: string,
  ): Promise<void> {
    const oldConfig = this.getLocations();
    const oldSourcePath = job.sourcePath;
    const targetPath = job.targetPath;
    const stageDir = isNonEmptyAbsolute(targetPath)
      ? join(targetPath, `.sf-relocate-stage-${job.jobId}`)
      : "";
    const backupDir = isNonEmptyAbsolute(targetPath)
      ? join(targetPath, `.sf-relocate-backup-${job.jobId}`)
      : "";
    const preExistingTargetDir = isNonEmptyAbsolute(targetPath) && existsSync(targetPath);

    let quiesced = false;
    let switched = false;
    const promotedFiles: PromotedFileRecord[] = [];

    try {
      // ── Phase 1: preflight ───────────────────────────────────────────────
      job.phase = "preflight";
      job.percent = computeRelocationPercent(job);
      this.persistJob(job, true);

      const preflight = this.preflightRelocation(job.kind, rawTargetPath);
      if (!preflight.ok) {
        throw new RelocationStepError("PREFLIGHT_FAILED", preflight.issues.join("；") || "迁移预检未通过");
      }
      for (const advisory of preflight.issues) {
        job.warnings.push(advisory);
      }
      job.totalFiles = preflight.totalFiles;
      job.totalBytes = preflight.totalBytes;
      this.persistJob(job, true);

      // ── Phase 2: quiescing ───────────────────────────────────────────────
      job.phase = "quiescing";
      job.currentFile = null;
      job.percent = computeRelocationPercent(job);
      this.writeRelocationMarker(job, actorId);
      this.persistJob(job, true);

      await this.hooks.onQuiesce(job.kind);
      quiesced = true;

      // O1: merge EVERY managed SQLite WAL before the copy phase. A definite failure aborts the
      // relocation (phase = failed) — a database with unmerged WAL frames must never be copied.
      this.checkpointManagedSqliteWals(job.kind, oldSourcePath);

      // Re-scan after quiesce so file list & byte count reflect the exact checkpointed state
      const manifest = collectManagedFiles(job.kind, oldSourcePath);
      job.totalFiles = manifest.length;
      job.totalBytes = manifest.reduce((sum, f) => sum + f.sizeBytes, 0);
      this.persistJob(job, true);

      // ── Phase 3: copying ─────────────────────────────────────────────────
      job.phase = "copying";
      job.copiedFiles = 0;
      job.copiedBytes = 0;
      job.percent = computeRelocationPercent(job);
      this.writeRelocationMarker(job, actorId);
      this.persistJob(job, true);

      mkdirSync(stageDir, { recursive: true });
      const copiedManifest: CopiedFileManifestEntry[] = [];

      for (const entry of manifest) {
        job.currentFile = entry.relPath;
        const stageAbsPath = resolveSafeSubpath(stageDir, entry.relPath);
        const destAbsPath = resolveSafeSubpath(targetPath, entry.relPath);

        const sourceSha256 = await streamCopyAndHash(entry.absPath, stageAbsPath, (chunkBytes) => {
          job.copiedBytes += chunkBytes;
          job.updatedAt = nowIso();
          job.percent = computeRelocationPercent(job);
          this.persistJob(job, false);
        });

        copiedManifest.push({
          ...entry,
          stageAbsPath,
          destAbsPath,
          sourceSha256,
        });
        job.copiedFiles += 1;
        job.updatedAt = nowIso();
        job.percent = computeRelocationPercent(job);
        this.persistJob(job, false);
      }

      job.currentFile = null;
      this.persistJob(job, true);

      // ── Phase 4: verifying ───────────────────────────────────────────────
      job.phase = "verifying";
      job.verifiedFiles = 0;
      job.percent = computeRelocationPercent(job);
      this.writeRelocationMarker(job, actorId);
      this.persistJob(job, true);

      for (const item of copiedManifest) {
        job.currentFile = item.relPath;
        const isSqlite = item.relPath.toLowerCase().endsWith(".sqlite");
        const verifyRes = await verifyDestinationFile(item.stageAbsPath, item.sourceSha256, isSqlite);
        if (!verifyRes.ok) {
          throw new RelocationStepError(
            "VERIFY_MISMATCH",
            `文件 ${item.relPath} 校验失败：${verifyRes.reason}`,
          );
        }
        job.verifiedFiles += 1;
        job.updatedAt = nowIso();
        job.percent = computeRelocationPercent(job);
        this.persistJob(job, false);
      }

      job.currentFile = null;
      this.persistJob(job, true);

      // ── Phase 5: switching ───────────────────────────────────────────────
      job.phase = "switching";
      job.percent = computeRelocationPercent(job);
      this.writeRelocationMarker(job, actorId);
      this.persistJob(job, true);

      // Promote verified staged files into their final positions under targetPath
      for (const item of copiedManifest) {
        mkdirSync(dirname(item.destAbsPath), { recursive: true });
        const record: PromotedFileRecord = {
          destAbsPath: item.destAbsPath,
          backupAbsPath: null,
          promoted: false,
        };
        if (pathEntryExists(item.destAbsPath)) {
          // A colliding entry created after preflight (TOCTOU) must never be overwritten and
          // later unlink-deleted. Move it aside first so rollback can restore it byte-exact.
          if (isDirectorySafe(item.destAbsPath)) {
            throw new RelocationStepError(
              "TARGET_CONFLICT",
              `目标路径已存在同名目录：${item.relPath}，拒绝覆盖`,
            );
          }
          const backupAbsPath = join(backupDir, `${String(promotedFiles.length)}.bak`);
          mkdirSync(backupDir, { recursive: true });
          renameSync(item.destAbsPath, backupAbsPath);
          record.backupAbsPath = backupAbsPath;
        }
        promotedFiles.push(record);
        renameSync(item.stageAbsPath, item.destAbsPath);
        record.promoted = true;

        if (item.relPath.toLowerCase().endsWith(".sqlite")) {
          // O1: the promoted target itself must be a readable, quick_check-clean SQLite file
          // with no non-empty -wal (a leftover WAL would mean the copy lost/needs extra frames).
          const targetCheck = verifyCopiedSqliteReadable(item.destAbsPath);
          if (!targetCheck.ok) {
            throw new RelocationStepError(
              "TARGET_SQLITE_INVALID",
              `目标文件 ${item.relPath} 校验失败：${targetCheck.reason}`,
            );
          }
          const targetPendingWal = describePendingWal(item.destAbsPath);
          if (targetPendingWal) {
            throw new RelocationStepError(
              "TARGET_WAL_PRESENT",
              `目标文件 ${item.relPath} ${targetPendingWal}，拒绝切换存储路径`,
            );
          }
        }
      }
      rmSync(stageDir, { recursive: true, force: true });

      const nextConfig: StorageLocationsConfig = {
        schema: STORAGE_LOCATIONS_SCHEMA,
        corpusRoot: job.kind === "corpus" ? targetPath : oldConfig.corpusRoot,
        vaultRoot: job.kind === "vault" ? targetPath : oldConfig.vaultRoot,
        updatedAt: nowIso(),
        updatedBy: actorId,
      };

      const savedConfig = saveStorageLocationsAtomic(this.dataDir, nextConfig);

      // Keep memoryDb vault_root.root_path synchronized on vault relocation
      let updatedVaultRootFingerprints: Array<{ readonly fp: string; readonly prevPath: string }> = [];
      if (job.kind === "vault") {
        updatedVaultRootFingerprints = this.syncManagedVaultRootPath(oldSourcePath, savedConfig.vaultRoot);
      }

      try {
        await this.hooks.onResume(
          job.kind,
          job.kind === "corpus" ? savedConfig.corpusRoot : savedConfig.vaultRoot,
        );
      } catch (resumeErr) {
        // Revert pointer & vault_root before falling into catch/finally resume of oldSourcePath
        try {
          saveStorageLocationsAtomic(this.dataDir, oldConfig);
        } catch {
          // ignore secondary revert failure
        }
        if (updatedVaultRootFingerprints.length > 0) {
          this.revertManagedVaultRootPaths(updatedVaultRootFingerprints);
        }
        throw new RelocationStepError(
          "RESUME_NEW_ROOT_FAILED",
          `切换到新路径后恢复服务句柄失败：${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}`,
        );
      }

      this.locations = savedConfig;
      switched = true;
      this.persistJob(job, true);
      // The switch is now committed: backups of any pre-existing target entries are obsolete.
      if (backupDir) {
        try {
          rmSync(backupDir, { recursive: true, force: true });
        } catch {
          // best-effort cleanup of obsolete backups after a committed switch
        }
      }

      // ── Phase 6: cleanup ─────────────────────────────────────────────────
      job.phase = "cleanup";
      job.percent = computeRelocationPercent(job);
      this.persistJob(job, true);

      if (job.cleanupSource && switched) {
        this.cleanupOldManagedFiles(job.kind, oldSourcePath, manifest, job.warnings);
      }

      job.phase = "done";
      job.status = "done";
      job.percent = 100;
      job.currentFile = null;
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      this.persistJob(job, true);
      this.removeRelocationMarker();
    } catch (err) {
      // Roll back staged/promoted target files when switch has NOT been committed.
      // Restore every backed-up pre-existing target entry BEFORE removing staging/backup dirs.
      if (!switched) {
        let backupRestoreIncomplete = false;
        for (let i = promotedFiles.length - 1; i >= 0; i -= 1) {
          const record = promotedFiles[i]!;
          try {
            if (record.promoted && pathEntryExists(record.destAbsPath)) unlinkSync(record.destAbsPath);
          } catch {
            // best-effort rollback of our own promoted file
          }
          if (record.backupAbsPath && pathEntryExists(record.backupAbsPath)) {
            try {
              renameSync(record.backupAbsPath, record.destAbsPath);
            } catch (restoreErr) {
              backupRestoreIncomplete = true;
              job.warnings.push(
                `回滚时恢复目标原有文件失败（备份已保留在 ${record.backupAbsPath}）：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
              );
            }
          }
        }
        if (stageDir && existsSync(stageDir)) {
          try {
            rmSync(stageDir, { recursive: true, force: true });
          } catch {
            // best-effort staging cleanup
          }
        }
        if (backupDir && existsSync(backupDir) && !backupRestoreIncomplete) {
          try {
            rmSync(backupDir, { recursive: true, force: true });
          } catch {
            // best-effort cleanup of a now-empty backup dir
          }
        }
        if (!preExistingTargetDir && isNonEmptyAbsolute(targetPath)) {
          pruneEmptySubdirsBottomUp(targetPath, targetPath);
          safeRemoveDirIfEmpty(targetPath);
        }
      } else if (stageDir && existsSync(stageDir)) {
        try {
          rmSync(stageDir, { recursive: true, force: true });
        } catch {
          // best-effort staging cleanup
        }
      }

      job.phase = "failed";
      job.status = "failed";
      job.currentFile = null;
      job.errorCode = err instanceof RelocationStepError ? err.code : "RELOCATION_ERROR";
      job.errorMessage = err instanceof Error ? err.message : String(err);
      job.finishedAt = nowIso();
      job.updatedAt = job.finishedAt;
      job.percent = computeRelocationPercent(job);
      this.persistJob(job, true);
      this.removeRelocationMarker();
    } finally {
      if (quiesced && !switched) {
        try {
          await this.hooks.onResume(job.kind, oldSourcePath);
        } catch (restoreErr) {
          job.warnings.push(
            `迁移中止后恢复原存储路径句柄时发生异常：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          );
          this.persistJob(job, true);
        }
      }
      this.activeJob = null;
      this.activePromise = null;
    }
  }

  /**
   * O1: merges every pending WAL frame of managed `.sqlite` files before the copy phase.
   *
   * Only files whose header declares WAL are opened: `openSqlite()` forces `journal_mode = WAL`
   * on RW connections, so opening a non-WAL third-party database (possible inside a managed
   * vault) would silently rewrite its header. A definite checkpoint failure (busy result,
   * thrown error, or a non-empty `-wal` left behind) throws `WAL_CHECKPOINT_FAILED`, which
   * aborts the relocation with `phase = failed`.
   */
  private checkpointManagedSqliteWals(kind: ManagedStorageKind, sourceRoot: string): void {
    const absSource = resolve(sourceRoot);
    if (!existsSync(absSource) || !isDirectorySafe(absSource)) return;
    const sqliteEntries = collectManagedFiles(kind, absSource).filter((entry) =>
      entry.relPath.toLowerCase().endsWith(".sqlite"),
    );

    for (const entry of sqliteEntries) {
      const walBytes = fileSizeOrZero(`${entry.absPath}-wal`);
      if (!sqliteHeaderDeclaresWal(entry.absPath)) {
        if (walBytes > 0) {
          throw new RelocationStepError(
            "WAL_CHECKPOINT_FAILED",
            `受管文件 ${entry.relPath} 主库不是 WAL 模式却残留非空 -wal（${String(walBytes)} 字节），无法安全合并，已中止迁移`,
          );
        }
        continue;
      }

      let rwDb: SqlDatabase | null = null;
      let busy = 0;
      try {
        rwDb = openSqlite(entry.absPath, {
          readOnly: false,
          busyTimeoutMs: SQLITE_WAL_BUSY_TIMEOUT_MS,
        });
        const row = rwDb.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        // Fail closed: a missing checkpoint result row means "not provably merged".
        busy = row ? Number(row.busy ?? 0) : 1;
        if (!Number.isFinite(busy)) busy = 1;
      } catch (err) {
        throw new RelocationStepError(
          "WAL_CHECKPOINT_FAILED",
          `迁移前执行 ${entry.relPath} WAL checkpoint 失败：${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        try {
          rwDb?.close();
        } catch {
          // ignore close failure after checkpoint
        }
      }

      if (busy !== 0) {
        throw new RelocationStepError(
          "WAL_CHECKPOINT_FAILED",
          `迁移前 ${entry.relPath} WAL checkpoint 未完成（busy=${String(busy)}），拒绝带着未合并 WAL 复制`,
        );
      }
      const leftover = describePendingWal(entry.absPath);
      if (leftover) {
        throw new RelocationStepError(
          "WAL_CHECKPOINT_FAILED",
          `迁移前 ${entry.relPath} ${leftover}，拒绝带着未合并 WAL 复制`,
        );
      }
    }
  }

  private syncManagedVaultRootPath(
    oldVaultRoot: string,
    newVaultRoot: string,
  ): Array<{ readonly fp: string; readonly prevPath: string }> {
    const oldNorm = normalizePathForCompare(oldVaultRoot);
    const now = nowIso();
    const updated: Array<{ readonly fp: string; readonly prevPath: string }> = [];

    inImmediateTx(this.memoryDb, () => {
      const rows = this.memoryDb
        .prepare("SELECT root_fingerprint, root_path, materialize_policy FROM vault_root")
        .all();
      for (const r of rows) {
        const fp = String(r.root_fingerprint);
        const prevPath = String(r.root_path ?? "").trim();
        const policy = String(r.materialize_policy ?? "index_only");
        const matchesOld =
          (prevPath.length > 0 && normalizePathForCompare(prevPath) === oldNorm)
          || (prevPath.length === 0 && policy !== "index_only");
        if (!matchesOld) continue;
        this.memoryDb
          .prepare(
            "UPDATE vault_root SET root_path = ?, status = 'active', updated_at = ? WHERE root_fingerprint = ?",
          )
          .run(newVaultRoot, now, fp);
        updated.push({ fp, prevPath });
      }
    });
    return updated;
  }

  private revertManagedVaultRootPaths(
    entries: readonly { readonly fp: string; readonly prevPath: string }[],
  ): void {
    const now = nowIso();
    try {
      inImmediateTx(this.memoryDb, () => {
        for (const item of entries) {
          this.memoryDb
            .prepare("UPDATE vault_root SET root_path = ?, updated_at = ? WHERE root_fingerprint = ?")
            .run(item.prevPath, now, item.fp);
        }
      });
    } catch {
      // best-effort rollback
    }
  }

  private cleanupOldManagedFiles(
    kind: ManagedStorageKind,
    oldSourcePath: string,
    migratedFiles: readonly ManagedFileEntry[],
    warnings: string[],
  ): void {
    const absOld = resolve(oldSourcePath);
    const isDataDir = normalizePathForCompare(absOld) === normalizePathForCompare(this.dataDir);

    if (kind === "corpus") {
      // HARD SAFETY INVARIANT: NEVER touch control.sqlite / memory.sqlite / .superfish.lock / docs / vault!
      for (const rootFile of CORPUS_CLEANUP_ROOT_FILES) {
        if (!isAllowedCorpusCleanupRel(rootFile)) continue;
        const absFile = join(absOld, rootFile);
        if (!existsSync(absFile)) continue;
        try {
          unlinkSync(absFile);
        } catch (err) {
          warnings.push(
            `清理旧语料文件 ${rootFile} 失败（已忽略，不影响新路径运行）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      for (const sub of CORPUS_MANAGED_SUBDIRS) {
        const subDir = join(absOld, sub);
        if (!existsSync(subDir)) continue;
        try {
          rmSync(subDir, { recursive: true, force: true });
        } catch (err) {
          warnings.push(
            `清理旧语料子目录 ${sub} 失败（已忽略，不影响新路径运行）：${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (!isDataDir) {
        safeRemoveDirIfEmpty(absOld);
      }
      return;
    }

    // Vault cleanup: delete ONLY the verified migrated files, then prune empty subdirs (never dataDir)
    for (const item of migratedFiles) {
      try {
        const safeAbs = resolveSafeSubpath(absOld, item.relPath);
        if (existsSync(safeAbs) && isFileSafe(safeAbs)) {
          unlinkSync(safeAbs);
        }
      } catch (err) {
        warnings.push(
          `清理旧知识库文件 ${item.relPath} 失败（已忽略，不影响新路径运行）：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    pruneEmptySubdirsBottomUp(absOld, absOld);
    if (!isDataDir) {
      safeRemoveDirIfEmpty(absOld);
    }
  }

  private localizePathIssue(rawIssue: string): string {
    if (rawIssue.includes("must not be empty")) return `路径不能为空（${rawIssue}）`;
    if (rawIssue.includes("NUL")) return `路径包含非法 NUL 字节（${rawIssue}）`;
    if (rawIssue.includes("parent traversal")) return `路径不能包含上级目录穿越 '..'（${rawIssue}）`;
    if (rawIssue.includes("must be an absolute path")) return `必须提供绝对路径（${rawIssue}）`;
    if (rawIssue.includes("must be different directories")) return "源目录与目标目录相同，无需迁移";
    if (rawIssue.includes("cannot be inside sourcePath")) return "目标目录不能位于源目录内部（会引发无限递归拷贝）";
    if (rawIssue.includes("cannot be inside targetPath")) return "源目录不能位于目标目录内部（父子目录重叠）";
    if (rawIssue.includes("filesystem root")) return `不能将磁盘根目录作为迁移路径（${rawIssue}）`;
    if (rawIssue.includes("protected system")) return `目标路径指向受保护的系统目录（${rawIssue}）`;
    if (rawIssue.includes("profiles/")) return `路径不能指向受保护的 profiles 目录（${rawIssue}）`;
    if (rawIssue.includes("forbidden root")) return `目标路径与另一受管存储目录重叠（${rawIssue}）`;
    return rawIssue;
  }

  private writeRelocationMarker(job: MutableRelocationJob, actorId: string): void {
    const markerPath = join(this.dataDir, STORAGE_RELOCATION_MARKER_FILENAME);
    const payload: RelocationMarkerPayload = {
      jobId: job.jobId,
      kind: job.kind,
      sourcePath: job.sourcePath,
      targetPath: job.targetPath,
      phase: job.phase,
      status: job.status,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      actorId,
    };
    try {
      atomicWriteFile(markerPath, `${JSON.stringify(payload, null, 2)}\n`);
    } catch {
      // best-effort crash-recovery marker
    }
  }

  private removeRelocationMarker(): void {
    const markerPath = join(this.dataDir, STORAGE_RELOCATION_MARKER_FILENAME);
    try {
      if (existsSync(markerPath)) unlinkSync(markerPath);
    } catch {
      // best-effort marker removal
    }
  }

  private persistJob(job: MutableRelocationJob, force: boolean): void {
    const nowMs = Date.now();
    if (!force && nowMs - this.lastPersistAtMs < PERSIST_THROTTLE_MS) return;
    this.lastPersistAtMs = nowMs;
    job.updatedAt = nowIso();
    this.controlDb
      .prepare(
        `UPDATE sf_storage_relocations
         SET phase = ?, status = ?, total_files = ?, copied_files = ?, verified_files = ?,
             total_bytes = ?, copied_bytes = ?, updated_at = ?, finished_at = ?,
             error_code = ?, error_message = ?, warnings_json = ?
         WHERE job_id = ?`,
      )
      .run(
        job.phase,
        job.status,
        job.totalFiles,
        job.copiedFiles,
        job.verifiedFiles,
        job.totalBytes,
        job.copiedBytes,
        job.updatedAt,
        job.finishedAt,
        job.errorCode,
        job.errorMessage,
        JSON.stringify(job.warnings),
        job.jobId,
      );
  }

  private toJobView(job: MutableRelocationJob): RelocationJobView {
    return {
      jobId: job.jobId,
      kind: job.kind,
      sourcePath: job.sourcePath,
      targetPath: job.targetPath,
      phase: job.phase,
      status: job.status,
      totalFiles: job.totalFiles,
      copiedFiles: job.copiedFiles,
      verifiedFiles: job.verifiedFiles,
      totalBytes: job.totalBytes,
      copiedBytes: job.copiedBytes,
      percent: job.percent,
      currentFile: job.currentFile,
      cleanupSource: job.cleanupSource,
      startedAt: job.startedAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      errorCode: job.errorCode,
      errorMessage: job.errorMessage,
      warnings: [...job.warnings],
    };
  }

  private mapRelocationRow(r: Record<string, unknown>): RelocationJobView {
    const phase = String(r.phase) as RelocationPhase;
    const status = String(r.status) as RelocationJobStatus;
    const totalFiles = Number(r.total_files ?? 0);
    const copiedFiles = Number(r.copied_files ?? 0);
    const verifiedFiles = Number(r.verified_files ?? 0);
    const totalBytes = Number(r.total_bytes ?? 0);
    const copiedBytes = Number(r.copied_bytes ?? 0);

    return {
      jobId: String(r.job_id),
      kind: String(r.kind) as ManagedStorageKind,
      sourcePath: String(r.source_path),
      targetPath: String(r.target_path),
      phase,
      status,
      totalFiles,
      copiedFiles,
      verifiedFiles,
      totalBytes,
      copiedBytes,
      percent: computeRelocationPercent({
        phase,
        status,
        totalFiles,
        copiedFiles,
        verifiedFiles,
        totalBytes,
        copiedBytes,
      }),
      currentFile: null,
      cleanupSource: Number(r.cleanup_source ?? 0) === 1,
      startedAt: String(r.started_at),
      updatedAt: String(r.updated_at),
      finishedAt: strOrNull(r.finished_at),
      errorCode: strOrNull(r.error_code),
      errorMessage: strOrNull(r.error_message),
      warnings: parseJsonSafe<string[]>(r.warnings_json, []),
    };
  }

  // ── 5-Scenario Disk Self-Healing & Reconciliation Engine ─────────────────

  /**
   * Full disk reconciliation of the managed corpus / vault roots.
   *
   * `options.force` is a HINT for the caller-side cache (the engine returns its 60 s snapshot unless
   * `force` is set); the storage layer itself always performs a complete, honest reconcile.
   */
  reconcileManagedStorage(options: { readonly force?: boolean } = {}): StorageReconcileReport {
    void options.force;
    const checkedAt = nowIso();
    const corpusRoot = this.locations.corpusRoot;
    const vaultRoot = this.locations.vaultRoot;
    const hotDbPath = join(corpusRoot, "corpus.sqlite");
    const corpusHotPresent = existsSync(hotDbPath) && isFileSafe(hotDbPath);
    const vaultRootPresent = existsSync(vaultRoot) && isDirectorySafe(vaultRoot);

    const issues: DiskReconcileIssue[] = [];

    // ── Scenarios 1 & 2: Vault Root & Vault Single-File Reconciliation ─────
    const vaultRoots = this.memoryDb
      .prepare(
        "SELECT root_fingerprint, display_name, kind, materialize_policy, root_path, status FROM vault_root",
      )
      .all();

    const mappedRoots: Array<{
      readonly fp: string;
      readonly displayName: string;
      readonly status: string;
      readonly diskPath: string;
      readonly rawRootPath: string;
    }> = [];

    for (const r of vaultRoots) {
      const fp = String(r.root_fingerprint);
      const displayName = String(r.display_name ?? fp);
      const policy = String(r.materialize_policy ?? "index_only");
      const rawRootPath = String(r.root_path ?? "").trim();
      const status = String(r.status ?? "active");

      // Pure historical `index_only` roots with no local `root_path` MUST NOT produce false missing alerts
      if (rawRootPath.length === 0 && policy === "index_only") continue;
      const diskPath = rawRootPath.length > 0 ? resolve(rawRootPath) : vaultRoot;
      mappedRoots.push({ fp, displayName, status, diskPath, rawRootPath });
    }

    // Track mutations to commit in a single short memoryDb transaction
    const rootsToMarkMissing: string[] = [];
    const rootsToMarkActive: string[] = [];
    const docsToMarkMissing: Array<{ readonly docId: string }> = [];
    const docsToRecover: Array<{
      readonly docId: string;
      readonly version: number;
      readonly title: string;
      readonly body: string;
      readonly rawSha256: string;
      readonly sizeBytes: number;
    }> = [];
    const docsCheckedPresent: string[] = [];

    // Scenario 1: Vault root directory missing
    const activeDiskRoots: Array<{ readonly fp: string; readonly diskPath: string }> = [];
    for (const mr of mappedRoots) {
      const exists = existsSync(mr.diskPath) && isDirectorySafe(mr.diskPath);
      if (!exists) {
        // v2.6: a managed root that has NEVER materialized (empty `root_path` + the default
        // `dataDir/vault` + zero registered documents) is a benign pre-first-write state — it must
        // not surface as a scary `vault_root_missing` error. A relocated/custom root (non-empty
        // `root_path`) and any root that actually owns documents are still reported accurately.
        const neverMaterializedDefaultRoot =
          mr.rawRootPath.length === 0
          && normalizePathForCompare(mr.diskPath) === normalizePathForCompare(resolve(this.dataDir, "vault"))
          && this.countVaultDocsForRoot(mr.fp) === 0;
        if (neverMaterializedDefaultRoot) continue;
        rootsToMarkMissing.push(mr.fp);
        issues.push({
          issueId: nextId("reconcileIssue"),
          kind: "vault",
          code: "vault_root_missing",
          severity: "error",
          targetId: mr.fp,
          relPath: "",
          absPath: mr.diskPath,
          detail: `知识库根目录「${mr.displayName}」在磁盘上不存在，请确认是否被移动或删除，可使用重绑目录恢复`,
          canRestoreFromSnapshot: false,
          detectedAt: checkedAt,
        });
      } else {
        if (mr.status === "missing") {
          rootsToMarkActive.push(mr.fp);
        }
        activeDiskRoots.push({ fp: mr.fp, diskPath: mr.diskPath });
      }
    }

    // If a custom relocated vaultRoot itself vanished even with zero vault_root rows yet
    if (
      mappedRoots.length === 0
      && !vaultRootPresent
      && normalizePathForCompare(vaultRoot) !== normalizePathForCompare(resolve(this.dataDir, "vault"))
    ) {
      issues.push({
        issueId: nextId("reconcileIssue"),
        kind: "vault",
        code: "vault_root_missing",
        severity: "error",
        targetId: "managed_vault_root",
        relPath: "",
        absPath: vaultRoot,
        detail: "托管知识库目录在磁盘上不存在，请检查路径或重新绑定知识库目录",
        canRestoreFromSnapshot: false,
        detectedAt: checkedAt,
      });
    }

    // Scenario 2: Individual vault document deleted (or restored on disk)
    for (const root of activeDiskRoots) {
      const docs = this.memoryDb
        .prepare(
          `SELECT d.doc_id, d.rel_path, d.title, d.current_version, d.presence,
                  EXISTS(SELECT 1 FROM vault_version v WHERE v.doc_id = d.doc_id) AS has_snapshot
           FROM vault_doc d
           WHERE d.root_fingerprint = ?`,
        )
        .all(root.fp);

      for (const d of docs) {
        const docId = String(d.doc_id);
        const relPath = String(d.rel_path);
        const title = String(d.title || relPath);
        const currentVersion = Number(d.current_version ?? 0);
        const presence = String(d.presence ?? "unknown");
        const hasSnapshot = Number(d.has_snapshot ?? 0) === 1;

        let absPath: string;
        try {
          absPath = resolveSafeSubpath(root.diskPath, relPath);
        } catch (err) {
          // Never fall back to a raw join(): traversal / absolute / symlink-escaping rel_path
          // values must not be read from outside the vault root (and indexed into vault_fts).
          // Treat the unreachable path as missing and surface an explicit error issue instead.
          docsToMarkMissing.push({ docId });
          issues.push({
            issueId: nextId("reconcileIssue"),
            kind: "vault",
            code: "vault_path_invalid",
            severity: "error",
            targetId: docId,
            relPath,
            absPath: root.diskPath,
            detail: `知识库文档相对路径未通过安全检查（目录穿越、绝对路径或符号链接逃逸），已拒绝读取并移出检索索引：${err instanceof Error ? err.message : String(err)}`,
            canRestoreFromSnapshot: false,
            detectedAt: checkedAt,
          });
          continue;
        }

        const onDisk = existsSync(absPath) && isFileSafe(absPath);
        if (!onDisk) {
          docsToMarkMissing.push({ docId });
          issues.push({
            issueId: nextId("reconcileIssue"),
            kind: "vault",
            code: "vault_file_missing",
            severity: "warn",
            targetId: docId,
            relPath,
            absPath,
            detail: hasSnapshot
              ? "知识库文件已从磁盘删除，已移出全文检索索引；库内保留历史版本快照，可一键还原或确认永久删除"
              : "知识库文件已从磁盘删除，已移出全文检索索引（无历史版本快照）",
            canRestoreFromSnapshot: hasSnapshot,
            detectedAt: checkedAt,
          });
        } else if (presence === "missing") {
          // User restored the file onto disk -> bring back to `present` and rebuild FTS!
          try {
            const buf = readFileSync(absPath);
            docsToRecover.push({
              docId,
              version: Math.max(1, currentVersion),
              title,
              body: buf.toString("utf8"),
              rawSha256: sha256Hex(buf),
              sizeBytes: buf.length,
            });
          } catch {
            docsCheckedPresent.push(docId);
          }
        } else {
          docsCheckedPresent.push(docId);
        }
      }
    }

    if (
      rootsToMarkMissing.length > 0
      || rootsToMarkActive.length > 0
      || docsToMarkMissing.length > 0
      || docsToRecover.length > 0
      || docsCheckedPresent.length > 0
    ) {
      inImmediateTx(this.memoryDb, () => {
        for (const fp of rootsToMarkMissing) {
          this.memoryDb
            .prepare("UPDATE vault_root SET status = 'missing', updated_at = ? WHERE root_fingerprint = ?")
            .run(checkedAt, fp);
        }
        for (const fp of rootsToMarkActive) {
          this.memoryDb
            .prepare(
              "UPDATE vault_root SET status = 'active', last_seen_at = ?, updated_at = ? WHERE root_fingerprint = ?",
            )
            .run(checkedAt, checkedAt, fp);
        }
        for (const item of docsToMarkMissing) {
          this.memoryDb
            .prepare(
              `UPDATE vault_doc
               SET presence = 'missing',
                   missing_since = COALESCE(missing_since, ?),
                   last_checked_at = ?,
                   updated_at = ?
               WHERE doc_id = ?`,
            )
            .run(checkedAt, checkedAt, checkedAt, item.docId);
          // Immediately remove missing doc from vault_fts while preserving vault_version 100%
          this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(item.docId);
        }
        for (const rec of docsToRecover) {
          this.memoryDb
            .prepare(
              `UPDATE vault_doc
               SET presence = 'present',
                   missing_since = NULL,
                   observed_sha256 = ?,
                   observed_size = ?,
                   last_checked_at = ?,
                   updated_at = ?
               WHERE doc_id = ?`,
            )
            .run(rec.rawSha256, rec.sizeBytes, checkedAt, checkedAt, rec.docId);
          this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(rec.docId);
          this.memoryDb
            .prepare(
              "INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)",
            )
            .run(
              rec.docId,
              rec.version,
              ftsTerms(tokenize(rec.title)).join(" "),
              ftsTerms(tokenize(rec.body)).join(" "),
            );
        }
        for (const docId of docsCheckedPresent) {
          this.memoryDb
            .prepare("UPDATE vault_doc SET last_checked_at = ? WHERE doc_id = ?")
            .run(checkedAt, docId);
        }
      });
    }

    const missingVaultRow = this.memoryDb
      .prepare("SELECT count(*) AS n FROM vault_doc WHERE presence = 'missing'")
      .get();
    const vaultMissingDocsCount = Number(missingVaultRow?.n ?? 0);

    // ── Scenario 4: L1 Hot Corpus DB Missing ───────────────────────────────
    if (!corpusHotPresent) {
      issues.push({
        issueId: nextId("reconcileIssue"),
        kind: "corpus",
        code: "corpus_hot_missing",
        severity: "error",
        targetId: "corpus.sqlite",
        relPath: "corpus.sqlite",
        absPath: hotDbPath,
        detail: "L1 热语料库文件 corpus.sqlite 在磁盘上不存在，请从最近备份恢复或执行语料全量回填重建",
        canRestoreFromSnapshot: false,
        detectedAt: checkedAt,
      });
    }

    // ── Scenarios 3 & 5: L2 Cold Volumes & External Host Source Files ──────
    let corpusMissingVolumesCount = 0;
    let corpusDeletedSourcesCount = 0;

    const corpusVolumesToMarkMissing: string[] = [];
    const corpusVolumesToMarkSealed: string[] = [];
    const corpusSourcesToMarkDeleted: Array<{ readonly host: string; readonly sessionId: string }> = [];
    const corpusSourcesToMarkOk: Array<{ readonly host: string; readonly sessionId: string }> = [];

    let corpusDb: SqlDatabase | null = null;
    try {
      corpusDb = this.getCorpusDb();
    } catch {
      corpusDb = null;
    }

    if (corpusDb) {
      // Scenario 3: L2 sealed cold volumes
      try {
        const volRows = corpusDb
          .prepare("SELECT volume_id, label, file_name, status FROM corpus_volumes")
          .all();
        for (const v of volRows) {
          const volumeId = String(v.volume_id);
          const label = String(v.label ?? volumeId);
          const fileName = String(v.file_name);
          const status = String(v.status);
          if (status !== "sealed" && status !== "missing") continue;

          const relPath = `corpus-archive/${fileName}`;
          const absPath = join(corpusRoot, "corpus-archive", fileName);
          const present = existsSync(absPath) && isFileSafe(absPath);

          if (!present) {
            corpusMissingVolumesCount += 1;
            if (status !== "missing") corpusVolumesToMarkMissing.push(volumeId);
            issues.push({
              issueId: nextId("reconcileIssue"),
              kind: "corpus",
              code: "corpus_volume_missing",
              severity: "warn",
              targetId: volumeId,
              relPath,
              absPath,
              detail: `L2 冷归档分卷「${label}」（${fileName}）在磁盘上缺失，已标记为 missing；级联检索将自动跳过此分卷`,
              canRestoreFromSnapshot: false,
              detectedAt: checkedAt,
            });
          } else if (status === "missing") {
            corpusVolumesToMarkSealed.push(volumeId);
          }
        }
      } catch {
        // corpus_volumes table unavailable or corpus handle closed
      }

      // Scenario 5: External host raw source files (NEVER deletes ingested corpus_segment!)
      // Avoid a correlated NOT EXISTS over all corpus_segment rows (which scans 100k+ rows on large
      // corpora): read recent local-format corpus_source rows first, check disk presence, and only
      // run a single-row live-segment check when a source is missing or transitioning back from deleted.
      try {
        const srcRows = corpusDb
          .prepare(
            `SELECT host, session_id, path, format, status
             FROM corpus_source
             WHERE lower(format) NOT IN ('live', 'protocol', 'webhook', 'im', 'memory')
               AND length(trim(path)) > 0
             ORDER BY last_ingested_at DESC
             LIMIT 1000`,
          )
          .all();

        const hasLiveSegmentStmt = corpusDb.prepare(
          `SELECT 1 AS hit FROM corpus_segment
           WHERE host = ? AND session_id = ? AND offset_space = 'live'
           LIMIT 1`,
        );

        for (const s of srcRows) {
          const host = String(s.host);
          const sessionId = String(s.session_id);
          const srcPath = String(s.path ?? "").trim();
          const format = String(s.format ?? "").toLowerCase();
          const status = String(s.status ?? "ok");

          if (NON_LOCAL_SOURCE_FORMATS.has(format)) continue;
          if (!isLocalFilePath(srcPath)) continue;

          const exists = existsSync(srcPath);
          if (!exists) {
            if (hasLiveSegmentStmt.get(host, sessionId)) continue;
            corpusDeletedSourcesCount += 1;
            if (status !== "source_deleted") {
              corpusSourcesToMarkDeleted.push({ host, sessionId });
            }
            issues.push({
              issueId: nextId("reconcileIssue"),
              kind: "corpus",
              code: "corpus_source_deleted",
              severity: "info",
              targetId: `${host}:${sessionId}`,
              relPath: srcPath,
              absPath: srcPath,
              detail: "外部宿主原始会话文件已被删除，已标记 source_deleted；已入库语料正文完整保留",
              canRestoreFromSnapshot: false,
              detectedAt: checkedAt,
            });
          } else if (status === "source_deleted") {
            if (hasLiveSegmentStmt.get(host, sessionId)) continue;
            corpusSourcesToMarkOk.push({ host, sessionId });
          }
        }
      } catch {
        // corpus_source unavailable or corpus handle closed
      }

      // Apply corpus status updates safely (supports both RW corpusDb and RO main-thread corpusDb)
      const hasCorpusMutations =
        corpusVolumesToMarkMissing.length > 0
        || corpusVolumesToMarkSealed.length > 0
        || corpusSourcesToMarkDeleted.length > 0
        || corpusSourcesToMarkOk.length > 0;

      if (hasCorpusMutations) {
        this.applyCorpusReconcileMutations(
          corpusDb,
          hotDbPath,
          corpusHotPresent,
          checkedAt,
          corpusVolumesToMarkMissing,
          corpusVolumesToMarkSealed,
          corpusSourcesToMarkDeleted,
          corpusSourcesToMarkOk,
        );
      }
    }

    return {
      checkedAt,
      corpusRoot,
      vaultRoot,
      corpusHotPresent,
      vaultRootPresent,
      vaultMissingDocsCount,
      corpusMissingVolumesCount,
      corpusDeletedSourcesCount,
      issues,
    };
  }

  /** Number of `vault_doc` rows registered under a root fingerprint (0 on any legacy schema). */
  private countVaultDocsForRoot(rootFingerprint: string): number {
    try {
      const row = this.memoryDb
        .prepare("SELECT count(*) AS n FROM vault_doc WHERE root_fingerprint = ?")
        .get(rootFingerprint);
      return Number(row?.n ?? 0);
    } catch {
      return 0;
    }
  }

  private applyCorpusReconcileMutations(
    corpusDb: SqlDatabase,
    hotDbPath: string,
    corpusHotPresent: boolean,
    checkedAt: string,
    volumesToMarkMissing: readonly string[],
    volumesToMarkSealed: readonly string[],
    sourcesToMarkDeleted: readonly { readonly host: string; readonly sessionId: string }[],
    sourcesToMarkOk: readonly { readonly host: string; readonly sessionId: string }[],
  ): void {
    const runMutations = (db: SqlDatabase): void => {
      inImmediateTx(db, () => {
        for (const volId of volumesToMarkMissing) {
          db.prepare("UPDATE corpus_volumes SET status = 'missing', checked_at = ? WHERE volume_id = ?").run(
            checkedAt,
            volId,
          );
        }
        for (const volId of volumesToMarkSealed) {
          db.prepare("UPDATE corpus_volumes SET status = 'sealed', checked_at = ? WHERE volume_id = ?").run(
            checkedAt,
            volId,
          );
        }
        for (const src of sourcesToMarkDeleted) {
          db.prepare("UPDATE corpus_source SET status = 'source_deleted' WHERE host = ? AND session_id = ?").run(
            src.host,
            src.sessionId,
          );
        }
        for (const src of sourcesToMarkOk) {
          db.prepare("UPDATE corpus_source SET status = 'ok' WHERE host = ? AND session_id = ?").run(
            src.host,
            src.sessionId,
          );
        }
      });
    };

    try {
      runMutations(corpusDb);
    } catch (err) {
      if (isReadOnlySqliteError(err) && corpusHotPresent) {
        let rwDb: SqlDatabase | null = null;
        try {
          rwDb = openSqlite(hotDbPath);
          runMutations(rwDb);
        } catch {
          // Best-effort when corpus is locked or read-only on disk
        } finally {
          try {
            rwDb?.close();
          } catch {
            // ignore
          }
        }
      }
    }
  }

  listMissingVaultDocs(): readonly VaultMissingDocView[] {
    const rows = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.rel_path, d.title, d.current_version, d.missing_since, d.last_checked_at,
                EXISTS(SELECT 1 FROM vault_version v WHERE v.doc_id = d.doc_id) AS has_snapshot,
                (SELECT count(*) FROM vault_version v WHERE v.doc_id = d.doc_id) AS version_count
         FROM vault_doc d
         WHERE d.presence = 'missing'
         ORDER BY COALESCE(d.missing_since, d.updated_at) DESC`,
      )
      .all();

    return rows.map((r) => ({
      docId: String(r.doc_id),
      relPath: String(r.rel_path),
      title: String(r.title || r.rel_path),
      currentVersion: Number(r.current_version ?? 0),
      missingSince: strOrNull(r.missing_since),
      hasSnapshot: Number(r.has_snapshot ?? 0) === 1,
      versionCount: Number(r.version_count ?? 0),
      lastCheckedAt: strOrNull(r.last_checked_at),
    }));
  }

  restoreMissingVaultDoc(docId: string, actorId: string): RestoreMissingVaultDocResult {
    const doc = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.root_fingerprint, d.rel_path, d.title, d.current_version, d.presence,
                r.root_path, r.materialize_policy
         FROM vault_doc d
         JOIN vault_root r ON r.root_fingerprint = d.root_fingerprint
         WHERE d.doc_id = ?`,
      )
      .get(docId);

    if (!doc) {
      return { ok: false, code: "VAULT_DOC_NOT_FOUND", message: `未找到知识库文档：${docId}` };
    }
    if (String(doc.presence ?? "") !== "missing") {
      return {
        ok: false,
        code: "VAULT_DOC_NOT_MISSING",
        message: "该文档当前并非缺失状态，拒绝用旧快照覆盖现有文件",
      };
    }

    const latestVer = this.memoryDb
      .prepare("SELECT version, body FROM vault_version WHERE doc_id = ? ORDER BY version DESC LIMIT 1")
      .get(docId);
    if (!latestVer) {
      return {
        ok: false,
        code: "NO_SNAPSHOT_AVAILABLE",
        message: `文档 ${docId} 在库内无历史版本快照，无法还原`,
      };
    }

    const rawRootPath = String(doc.root_path ?? "").trim();
    const targetRootDir = rawRootPath.length > 0 ? resolve(rawRootPath) : this.locations.vaultRoot;
    const relPath = String(doc.rel_path);
    const title = String(doc.title || relPath);
    const body = String(latestVer.body ?? "");
    const restoredVersion = Number(latestVer.version);
    const cleanActor = actorId.trim() || "owner";
    const now = nowIso();

    let absPath: string;
    try {
      mkdirSync(targetRootDir, { recursive: true });
      absPath = resolveSafeSubpath(targetRootDir, relPath);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_VAULT_PATH",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (existsSync(absPath)) {
      return {
        ok: false,
        code: "VAULT_RESTORE_TARGET_EXISTS",
        message: "目标路径在磁盘上已存在文件（可能已被外部恢复），为避免覆盖未执行还原",
      };
    }

    // Exclusive write: a private temp file beside the target, then COPYFILE_EXCL (never overwrite).
    // A target that appears between the check and the copy throws EEXIST and is reported as conflict.
    const buf = Buffer.from(body, "utf8");
    const tmpPath = join(dirname(absPath), `.tmp.restore.${process.pid}.${randomBytes(6).toString("hex")}`);
    let writeRes: { sizeBytes: number; rawSha256: string } | undefined;
    try {
      mkdirSync(dirname(absPath), { recursive: true });
      const fd = openSync(tmpPath, "wx", 0o600);
      try {
        let offset = 0;
        while (offset < buf.length) offset += writeSync(fd, buf, offset, buf.length - offset);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        copyFileSync(tmpPath, absPath, constants.COPYFILE_EXCL);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          return {
            ok: false,
            code: "VAULT_RESTORE_TARGET_EXISTS",
            message: "目标路径在磁盘上已存在文件（可能已被外部恢复），为避免覆盖未执行还原",
          };
        }
        throw err;
      }
      writeRes = { sizeBytes: buf.length, rawSha256: sha256Hex(buf) };
    } catch (err) {
      return { ok: false, code: "VAULT_RESTORE_FAILED", message: err instanceof Error ? err.message : String(err) };
    } finally {
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* best-effort temp cleanup */ }
    }
    if (!writeRes) {
      return { ok: false, code: "VAULT_RESTORE_FAILED", message: "临时文件写入未完成" };
    }

    try {
      inImmediateTx(this.memoryDb, () => {
        const upd = this.memoryDb
          .prepare(
            `UPDATE vault_doc
             SET presence = 'present',
                 missing_since = NULL,
                 current_version = ?,
                 observed_sha256 = ?,
                 observed_size = ?,
                 last_checked_at = ?,
                 updated_at = ?
             WHERE doc_id = ? AND presence = 'missing'`,
          )
          .run(restoredVersion, writeRes!.rawSha256, writeRes!.sizeBytes, now, now, docId);
        if (Number(upd.changes) !== 1) {
          let compensationNote = "";
          try {
            const cur = readFileSync(absPath);
            if (sha256Hex(cur) === writeRes!.rawSha256) {
              unlinkSync(absPath);
              compensationNote = "已删除本次写入的文件";
            } else {
              compensationNote = "磁盘文件已被外部改动，未删除（请人工核对）";
            }
          } catch (err) {
            compensationNote = `补偿删除失败：${err instanceof Error ? err.message : String(err)}（请人工核对 ${absPath}）`;
          }
          const conflict = Object.assign(new Error(`文档状态已变化，还原未提交；${compensationNote}`), {
            code: "VAULT_RESTORE_STATE_CHANGED",
          });
          throw conflict;
        }

        this.memoryDb
          .prepare(
            "UPDATE vault_root SET status = 'active', last_seen_at = ?, updated_at = ? WHERE root_fingerprint = ? AND status = 'missing'",
          )
          .run(now, now, String(doc.root_fingerprint));

        this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
        this.memoryDb
          .prepare("INSERT INTO vault_fts (doc_id, version, tokens_title, tokens_body) VALUES (?, ?, ?, ?)")
          .run(
            docId,
            restoredVersion,
            ftsTerms(tokenize(title)).join(" "),
            ftsTerms(tokenize(body)).join(" "),
          );
      });
    } catch (err) {
      const code = (err as { code?: string })?.code === "VAULT_RESTORE_STATE_CHANGED"
        ? "VAULT_RESTORE_STATE_CHANGED"
        : "VAULT_RESTORE_FAILED";
      return { ok: false, code, message: err instanceof Error ? err.message : String(err) };
    }

    return {
      ok: true,
      docId,
      relPath,
      absPath,
      restoredVersion,
      sizeBytes: writeRes.sizeBytes,
      rawSha256: writeRes.rawSha256,
      restoredBy: cleanActor,
      restoredAt: now,
    };
  }

  confirmDeleteMissingVaultDoc(
    docId: string,
    reason: string,
    actorId: string,
  ): ConfirmDeleteMissingVaultDocResult {
    const doc = this.memoryDb
      .prepare(
        `SELECT d.doc_id, d.root_fingerprint, d.rel_path, d.presence, r.root_path
         FROM vault_doc d LEFT JOIN vault_root r ON r.root_fingerprint = d.root_fingerprint
         WHERE d.doc_id = ?`,
      )
      .get(docId);

    if (!doc) {
      return { ok: false, code: "VAULT_DOC_NOT_FOUND", message: `未找到知识库文档：${docId}` };
    }
    // v3.1 guard: the legacy "confirm delete" path is ONLY for documents already reconciled as
    // disk-missing. A present document must go through the owner trash flow so its real file and
    // full version history stay recoverable.
    if (String(doc.presence ?? "") !== "missing") {
      return {
        ok: false,
        code: "VAULT_DOC_NOT_MISSING",
        message: "仅标记为缺失的文档可确认永久删除；磁盘上仍存在的文档请移入回收站",
      };
    }

    const rootFingerprint = String(doc.root_fingerprint);
    const relPath = String(doc.rel_path);
    const rawRootPath = String(doc.root_path ?? "").trim();
    const targetRootDir = rawRootPath.length > 0 ? resolve(rawRootPath) : this.locations.vaultRoot;
    try {
      if (!existsSync(targetRootDir)) {
        return {
          ok: false,
          code: "VAULT_ROOT_UNAVAILABLE",
          message: "知识库根目录不可达，无法确认磁盘文件状态，拒绝按缺失记录永久删除",
        };
      }
      const absPath = resolveSafeSubpath(targetRootDir, relPath);
      if (existsSync(absPath)) {
        return {
          ok: false,
          code: "VAULT_DOC_PRESENT_ON_DISK",
          message: "磁盘上已重新出现该文件，拒绝按缺失记录永久删除；请先刷新对账或移入回收站",
        };
      }
    } catch (err) {
      return { ok: false, code: "INVALID_VAULT_PATH", message: err instanceof Error ? err.message : String(err) };
    }
    const cleanReason = reason.trim() || "user_confirmed_delete";
    const cleanActor = actorId.trim() || "owner";
    const now = nowIso();

    inImmediateTx(this.memoryDb, () => {
      this.memoryDb
        .prepare(
          `INSERT INTO vault_tombstones (root_fingerprint, rel_path, doc_id, reason, deleted_by, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(root_fingerprint, rel_path) DO UPDATE SET
             doc_id = excluded.doc_id,
             reason = excluded.reason,
             deleted_by = excluded.deleted_by,
             deleted_at = excluded.deleted_at`,
        )
        .run(rootFingerprint, relPath, docId, cleanReason, cleanActor, now);

      this.memoryDb.prepare("DELETE FROM vault_fts WHERE doc_id = ?").run(docId);
      this.memoryDb.prepare("DELETE FROM vault_link WHERE doc_id = ?").run(docId);
      this.memoryDb
        .prepare("UPDATE vault_link SET resolution = 'missing', resolved_doc_id = NULL WHERE resolved_doc_id = ?")
        .run(docId);
      this.memoryDb.prepare("DELETE FROM vault_version WHERE doc_id = ?").run(docId);
      this.memoryDb.prepare("DELETE FROM vault_doc WHERE doc_id = ?").run(docId);
    });

    return {
      ok: true,
      docId,
      rootFingerprint,
      relPath,
      reason: cleanReason,
      deletedBy: cleanActor,
      tombstonedAt: now,
    };
  }

  isVaultDocTombstoned(rootFingerprint: string, relPath: string): boolean {
    const cleanRel = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
    const row = this.memoryDb
      .prepare("SELECT 1 AS hit FROM vault_tombstones WHERE root_fingerprint = ? AND rel_path = ? LIMIT 1")
      .get(rootFingerprint, cleanRel);
    return Boolean(row);
  }

  rebindMissingVaultRoot(
    rootFingerprint: string,
    newRootPath: string,
    actorId: string,
  ): RebindMissingVaultRootResult {
    const trimmed = typeof newRootPath === "string" ? newRootPath.trim() : "";
    if (!isNonEmptyAbsolute(trimmed)) {
      return { ok: false, code: "INVALID_PATH", message: "新知识库目录必须为非空绝对路径" };
    }
    if (trimmed.split(/[\\/]+/).some((seg) => seg === "..")) {
      return { ok: false, code: "INVALID_PATH", message: "新知识库目录不能包含上级穿越 '..'" };
    }
    const resolvedNew = resolve(trimmed);
    if (!existsSync(resolvedNew) || !isDirectorySafe(resolvedNew)) {
      return {
        ok: false,
        code: "DIRECTORY_NOT_FOUND",
        message: `新知识库目录不存在或不是文件夹：${resolvedNew}`,
      };
    }

    const row = this.memoryDb
      .prepare("SELECT root_fingerprint, root_path, materialize_policy FROM vault_root WHERE root_fingerprint = ?")
      .get(rootFingerprint);
    if (!row) {
      return {
        ok: false,
        code: "VAULT_ROOT_NOT_FOUND",
        message: `未找到知识库根目录记录：${rootFingerprint}`,
      };
    }

    const prevPath = String(row.root_path ?? "").trim();
    const policy = String(row.materialize_policy ?? "index_only");
    const cleanActor = actorId.trim() || "owner";
    const now = nowIso();

    inImmediateTx(this.memoryDb, () => {
      this.memoryDb
        .prepare(
          `UPDATE vault_root
           SET root_path = ?, status = 'active', last_seen_at = ?, updated_at = ?
           WHERE root_fingerprint = ?`,
        )
        .run(resolvedNew, now, now, rootFingerprint);
    });

    // If this root is the managed vault root, sync storage-locations.json as well
    const isManagedRoot =
      policy !== "index_only"
      || (prevPath.length > 0 && normalizePathForCompare(prevPath) === normalizePathForCompare(this.locations.vaultRoot));
    if (isManagedRoot) {
      this.locations = saveStorageLocationsAtomic(this.dataDir, {
        ...this.locations,
        vaultRoot: resolvedNew,
        updatedAt: now,
        updatedBy: cleanActor,
      });
    }

    const reconcileReport = this.reconcileManagedStorage();

    return {
      ok: true,
      rootFingerprint,
      newRootPath: resolvedNew,
      status: "active",
      reboundBy: cleanActor,
      reboundAt: now,
      reconcileReport,
    };
  }
}
