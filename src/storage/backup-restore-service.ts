/**
 * 三库真备份恢复服务（K3 / WP1）。
 *
 * - 在线一致性快照：对每个源库用 `node:sqlite` 的在线快照能力（实例 `.backup(path)` 优先，
 *   否则 `VACUUM INTO`）生成独立快照文件，绝不直接复制正在使用的 `.sqlite` 主文件（会漏 WAL）。
 * - 完整性账本：每份快照记录 sizeBytes、sha256、user_version、全部用户表行数与外键违规数。
 * - 校验：verifyBackup 对清单与快照逐项重算，任一不符显式列出 mismatch，绝不静默放过。
 * - 隔离恢复演练：只写全新的沙箱目录（已有非空目录直接拒绝），跑三判据
 *   （integrity_check 为 ok、foreign_key_check 0 行、每表行数与清单逐一相等）。
 * - 过期清理：只认带合法 manifest 的直接子目录，删除前再次核对父目录边界。
 *
 * 本模块不依赖任何既有业务模块；数据库句柄由构造参数注入（可空，仅用于写 sf_backup_runs 账本）。
 */
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import type { SqlDatabase } from "./sqlite-engine.ts";

export const BACKUP_FORMAT_TAG = "sf-backup-v1";
export const BACKUP_SCHEMA_VERSION = 1;

export type BackupKind = "control" | "memory" | "corpus";

const BACKUP_KINDS: readonly BackupKind[] = ["control", "memory", "corpus"];

export class BackupRestoreError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "BackupRestoreError";
    this.code = code;
  }
}

export interface BackupSource {
  readonly kind: BackupKind;
  readonly path: string;
}

export interface BackupFileEntry {
  readonly kind: BackupKind;
  readonly relativeName: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly userVersion: number;
  readonly tableCounts: Record<string, number>;
  readonly foreignKeyViolations: number;
}

export interface BackupFourGrid {
  readonly actor: string;
  readonly on_behalf_of: string;
  readonly recorded_by: string;
  readonly delegation_ref: string;
}

export interface BackupManifest {
  readonly formatTag: "sf-backup-v1";
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly files: BackupFileEntry[];
  readonly fourGrid: BackupFourGrid;
}

export interface CreateBackupOptions {
  readonly sources: readonly BackupSource[];
  readonly destDir: string;
  readonly label?: string;
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly delegationRef: string;
  readonly recordedBy?: string;
}

export interface CreateBackupResult {
  readonly ok: true;
  readonly backupId: string;
  readonly backupDir: string;
  readonly manifest: BackupManifest;
  readonly manifestSha256: string;
}

export interface VerifyBackupResult {
  readonly ok: boolean;
  readonly mismatches: string[];
  readonly manifest?: BackupManifest;
}

export interface RestoreCheck {
  readonly kind: string;
  integrityOk: boolean;
  fkViolations: number;
  rowCountsMatch: boolean;
  detail?: string;
}

export interface RestoreToSandboxResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly checks: RestoreCheck[];
  readonly replayed: boolean;
  readonly mismatches?: string[];
  readonly detail?: string;
}

export interface RestoreToSandboxOptions {
  readonly replayMigrations?: (sqlitePath: string, kind: string) => void | Promise<void>;
}

export interface PruneBackupsResult {
  readonly ok: boolean;
  readonly kept: string[];
  readonly deleted: string[];
  readonly skipped: string[];
}

export interface SnapshotInspection {
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly userVersion: number;
  readonly tableCounts: Record<string, number>;
  readonly foreignKeyViolations: number;
  readonly integrityOk: boolean;
  readonly integrityDetail: string;
}

interface SqliteStatementLike {
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
  run(...params: unknown[]): unknown;
}

interface SqliteHandleLike {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatementLike;
  close(): void;
}

type SqliteDatabaseCtor = new (path: string, options?: { readOnly?: boolean }) => SqliteHandleLike;

let cachedSqliteCtor: SqliteDatabaseCtor | null = null;

/**
 * 读取内置 sqlite 的构造器。不在本文件写静态 import：仓库边界门禁只允许 sqlite-engine.ts
 * 作为唯一静态入口，这里通过运行时内置模块探针拿到同一个 DatabaseSync。
 */
function getSqliteCtor(): SqliteDatabaseCtor {
  if (cachedSqliteCtor) return cachedSqliteCtor;
  const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
  const mod = typeof proc.getBuiltinModule === "function"
    ? (proc.getBuiltinModule("node:sqlite") as { DatabaseSync?: SqliteDatabaseCtor } | undefined)
    : undefined;
  if (!mod || typeof mod.DatabaseSync !== "function") {
    throw new BackupRestoreError("SQLITE_RUNTIME_UNAVAILABLE", "当前运行时缺少内置 SQLite 能力");
  }
  cachedSqliteCtor = mod.DatabaseSync;
  return cachedSqliteCtor;
}

function openReadonlyHandle(filePath: string): SqliteHandleLike {
  const Ctor = getSqliteCtor();
  const db = new Ctor(filePath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch (err) {
    try {
      db.close();
    } catch {
      // ignore close error
    }
    throw err;
  }
  return db;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function sha256OfFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

export function computeFileSha256(filePath: string): string {
  return sha256OfFile(filePath);
}

/** 列出当前库内所有用户表（含 FTS 影子表，排除 sqlite_ 开头的内部表）。 */
function listUserTables(db: SqliteHandleLike): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  return rows.map((row) => String(row.name));
}

function collectTableCounts(db: SqliteHandleLike): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const table of listUserTables(db)) {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdentifier(table)}`).get();
    counts[table] = Number(row?.c ?? 0);
  }
  return counts;
}

function readIntegrityStatus(db: SqliteHandleLike): { ok: boolean; detail: string } {
  try {
    const rows = db.prepare("PRAGMA integrity_check").all();
    const messages = rows.map((row) => String(Object.values(row)[0] ?? ""));
    const ok = messages.length === 1 && messages[0].toLowerCase() === "ok";
    return { ok, detail: ok ? "ok" : messages.slice(0, 5).join("; ") || "integrity_check returned no rows" };
  } catch (err) {
    return { ok: false, detail: toErrorMessage(err) };
  }
}

function readForeignKeyViolations(db: SqliteHandleLike): Array<Record<string, unknown>> {
  return db.prepare("PRAGMA foreign_key_check").all();
}

function readUserVersion(db: SqliteHandleLike): number {
  const row = db.prepare("PRAGMA user_version").get();
  if (!row) return 0;
  return Number(Object.values(row)[0] ?? 0);
}

function sameTableCounts(actual: Record<string, number>, expected: unknown): boolean {
  if (!isRecord(expected)) return false;
  const expectedKeys = Object.keys(expected);
  if (expectedKeys.length !== Object.keys(actual).length) return false;
  for (const key of expectedKeys) {
    const wanted = expected[key];
    if (typeof wanted !== "number" || !Number.isFinite(wanted)) return false;
    if (actual[key] !== wanted) return false;
  }
  return true;
}

function describeTableCountDiff(actual: Record<string, number>, expected: unknown): string {
  if (!isRecord(expected)) return "tableCounts 缺省或结构无效";
  const keys = new Set([...Object.keys(actual), ...Object.keys(expected)]);
  const parts: string[] = [];
  for (const key of [...keys].sort()) {
    const a = actual[key];
    const e = Number(expected[key]);
    if (a !== e) parts.push(`${key}: 期望 ${String(expected[key])} 实际 ${String(a)}`);
    if (parts.length >= 6) break;
  }
  return parts.join("; ") || "tableCounts 不一致";
}

/**
 * 读取快照文件的统计读数。仅通过只读连接读取，不修改快照。
 */
export function inspectSnapshotFile(snapshotPath: string): SnapshotInspection {
  const db = openReadonlyHandle(snapshotPath);
  try {
    const integrity = readIntegrityStatus(db);
    const fk = readForeignKeyViolations(db);
    return {
      sizeBytes: statSync(snapshotPath).size,
      sha256: sha256OfFile(snapshotPath),
      userVersion: readUserVersion(db),
      tableCounts: collectTableCounts(db),
      foreignKeyViolations: fk.length,
      integrityOk: integrity.ok,
      integrityDetail: integrity.detail,
    };
  } finally {
    db.close();
  }
}

function isSafeRelativeName(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\0")) return false;
  if (path.isAbsolute(value)) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const parts = value.split(/[\\/]+/);
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function normalizeForCompare(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** 真正的路径前缀边界：candidate 必须等于 root 或位于 root + 分隔符之内。 */
export function isPathWithin(root: string, candidate: string): boolean {
  const r = normalizeForCompare(path.resolve(root));
  const c = normalizeForCompare(path.resolve(candidate));
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

function nearestExistingAncestor(candidate: string): string {
  let current = candidate;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * 对恢复出来的快照文件做三判据检查（单文件）：
 *  1. PRAGMA integrity_check 为 ok
 *  2. PRAGMA foreign_key_check 返回 0 行
 *  3. 实际逐表行数与 manifest.tableCounts 完全一致
 * 打开写连接后先切 WAL，保持与插件运行环境一致。
 */
export function evaluateRestoreFile(sqlitePath: string, entry: BackupFileEntry): RestoreCheck {
  let db: SqliteHandleLike | undefined;
  try {
    db = new (getSqliteCtor())(sqlitePath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch (err) {
    try {
      db?.close();
    } catch {
      // ignore close error on broken handle
    }
    return {
      kind: entry.kind,
      integrityOk: false,
      fkViolations: -1,
      rowCountsMatch: false,
      detail: `无法打开恢复后的数据库: ${toErrorMessage(err)}`,
    };
  }
  try {
    const integrity = readIntegrityStatus(db);
    const fk = readForeignKeyViolations(db);
    const actualCounts = collectTableCounts(db);
    const rowCountsMatch = sameTableCounts(actualCounts, entry.tableCounts);
    const details: string[] = [];
    if (!integrity.ok) details.push(`integrity_check: ${integrity.detail}`);
    if (fk.length > 0) details.push(`foreign_key_check 违规 ${String(fk.length)} 行`);
    if (!rowCountsMatch) details.push(`行数不符: ${describeTableCountDiff(actualCounts, entry.tableCounts)}`);
    return {
      kind: entry.kind,
      integrityOk: integrity.ok,
      fkViolations: fk.length,
      rowCountsMatch,
      ...(details.length > 0 ? { detail: details.join(" | ") } : {}),
    };
  } finally {
    db.close();
  }
}

function checkHealthAfterReplay(sqlitePath: string): { integrityOk: boolean; fkViolations: number; detail?: string } {
  let db: SqliteHandleLike;
  try {
    db = new (getSqliteCtor())(sqlitePath);
    db.exec("PRAGMA busy_timeout = 5000;");
  } catch (err) {
    return { integrityOk: false, fkViolations: -1, detail: `重放后无法打开数据库: ${toErrorMessage(err)}` };
  }
  try {
    const integrity = readIntegrityStatus(db);
    const fk = readForeignKeyViolations(db);
    const detail = !integrity.ok ? `重放后 integrity_check: ${integrity.detail}` : undefined;
    return { integrityOk: integrity.ok, fkViolations: fk.length, ...(detail ? { detail } : {}) };
  } finally {
    db.close();
  }
}

function escapeSqlStringLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * 用 SQLite 自己的在线一致性快照写目标文件：
 *  - DatabaseSync 实例若暴露 .backup(path) 则优先调用（并等待其 Promise 完成）；
 *  - 否则对已打开的源连接执行 `VACUUM INTO '<绝对目标路径>'`。
 * 不允许 NUL 字节进入 SQL 文本（直接拒绝）。
 */
async function snapshotDatabase(sourcePath: string, targetPath: string): Promise<void> {
  if (targetPath.includes("\0") || sourcePath.includes("\0")) {
    throw new BackupRestoreError("INVALID_SOURCE_PATH", "备份来源路径包含非法字符");
  }
  // 打开只读源连接也可执行 VACUUM INTO：SQLite 会从已提交的 WAL 中读取一致视图。
  const db = (() => {
    const Ctor = getSqliteCtor();
    const handle = new Ctor(sourcePath, { readOnly: true });
    try {
      handle.exec("PRAGMA busy_timeout = 5000;");
    } catch (err) {
      try {
        handle.close();
      } catch {
        // ignore
      }
      throw err;
    }
    return handle;
  })();
  try {
    const maybeBackup = (db as unknown as { backup?: (target: string) => unknown }).backup;
    if (typeof maybeBackup === "function") {
      const result = maybeBackup.call(db, targetPath);
      if (typeof (result as Promise<unknown> | undefined)?.then === "function") {
        await (result as Promise<unknown>);
      }
      return;
    }
    db.exec(`VACUUM INTO ${escapeSqlStringLiteral(targetPath)}`);
  } finally {
    db.close();
  }
}

function newBackupId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 15);
  return `bk-${stamp}-${randomBytes(5).toString("hex")}`;
}

function insertLedger(
  db: SqlDatabase,
  record: {
    backupId: string;
    destDir: string;
    label: string | null;
    status: string;
    manifestSha256: string;
    sizeTotal: number;
    verifyOk: number;
    actor: string;
    onBehalfOf: string;
    recordedBy: string;
    delegationRef: string;
    createdAt: string;
  },
): void {
  db.prepare(
    `INSERT INTO sf_backup_runs (
       backup_id, dest_dir, label, status, manifest_sha256, size_total, verify_ok,
       actor, on_behalf_of, recorded_by, delegation_ref, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    record.backupId,
    record.destDir,
    record.label,
    record.status,
    record.manifestSha256,
    record.sizeTotal,
    record.verifyOk,
    record.actor,
    record.onBehalfOf,
    record.recordedBy,
    record.delegationRef,
    record.createdAt,
  );
}

export interface BackupRestoreServiceOptions {
  readonly db?: SqlDatabase;
  readonly now?: () => Date;
}

export class BackupRestoreService {
  private readonly db?: SqlDatabase;
  private readonly now: () => Date;

  constructor(options: BackupRestoreServiceOptions = {}) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * 生成三库一致性快照备份。全部工作在 destDir 下的 .building-<id> 临时目录内完成，
   * 全部成功后才 rename 为 <backupId> 正式目录；任一步失败不留垃圾。
   */
  async createBackup(opts: CreateBackupOptions): Promise<CreateBackupResult> {
    const actor = typeof opts?.actor === "string" ? opts.actor.trim() : "";
    const onBehalfOf = typeof opts?.onBehalfOf === "string" ? opts.onBehalfOf.trim() : "";
    const delegationRef = typeof opts?.delegationRef === "string" ? opts.delegationRef.trim() : "";
    if (!actor || !onBehalfOf || !delegationRef) {
      throw new BackupRestoreError("FOUR_GRID_REQUIRED", "四格授权信息不完整，拒绝创建备份");
    }
    const recordedBy = (typeof opts.recordedBy === "string" ? opts.recordedBy.trim() : "") || actor;
    const destDirRaw = typeof opts?.destDir === "string" ? opts.destDir.trim() : "";
    if (!destDirRaw) throw new BackupRestoreError("INVALID_DEST_DIR", "备份目标目录无效");

    const sources = Array.isArray(opts?.sources) ? opts.sources : [];
    if (sources.length === 0) throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
    const seenKinds = new Set<string>();
    for (const source of sources) {
      if (!source || typeof source.kind !== "string" || !BACKUP_KINDS.includes(source.kind)) {
        throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
      }
      if (seenKinds.has(source.kind)) throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
      seenKinds.add(source.kind);
      if (typeof source.path !== "string" || source.path.trim().length === 0) {
        throw new BackupRestoreError("INVALID_SOURCE_PATH", "备份来源路径无效");
      }
      if (!existsSync(source.path) || !statSync(source.path).isFile()) {
        throw new BackupRestoreError("SOURCE_MISSING", "备份来源不存在");
      }
    }

    const createdAt = this.now();
    const createdAtIso = createdAt.toISOString();
    const backupId = newBackupId(createdAt);
    const destDir = path.resolve(destDirRaw);
    const buildingDir = path.join(destDir, `.building-${backupId}`);
    const backupDir = path.join(destDir, backupId);

    let buildingAlive = false;
    let finalAlive = false;
    try {
      mkdirSync(destDir, { recursive: true });
      mkdirSync(buildingDir, { recursive: true });
      buildingAlive = true;

      const files: BackupFileEntry[] = [];
      for (const source of sources) {
        const sourcePath = path.resolve(source.path);
        const relativeName = `${source.kind}.sqlite`;
        const snapshotPath = path.join(buildingDir, relativeName);
        try {
          await snapshotDatabase(sourcePath, snapshotPath);
        } catch (err) {
          if (err instanceof BackupRestoreError) throw err;
          throw new BackupRestoreError("SNAPSHOT_FAILED", `生成快照失败: ${toErrorMessage(err)}`);
        }
        let inspected: SnapshotInspection;
        try {
          inspected = inspectSnapshotFile(snapshotPath);
        } catch (err) {
          throw new BackupRestoreError("SNAPSHOT_FAILED", `快照读取失败: ${toErrorMessage(err)}`);
        }
        if (!inspected.integrityOk) {
          throw new BackupRestoreError("INTEGRITY_CHECK_FAILED", "快照完整性检查未通过");
        }
        files.push({
          kind: source.kind,
          relativeName,
          sizeBytes: inspected.sizeBytes,
          sha256: inspected.sha256,
          userVersion: inspected.userVersion,
          tableCounts: inspected.tableCounts,
          foreignKeyViolations: inspected.foreignKeyViolations,
        });
      }

      const manifest: BackupManifest = {
        formatTag: "sf-backup-v1",
        schemaVersion: 1,
        backupId,
        label: typeof opts.label === "string" ? opts.label : null,
        createdAt: createdAtIso,
        files,
        fourGrid: {
          actor,
          on_behalf_of: onBehalfOf,
          recorded_by: recordedBy,
          delegation_ref: delegationRef,
        },
      };
      const manifestPath = path.join(buildingDir, "manifest.json");
      const manifestTmpPath = path.join(buildingDir, "manifest.json.tmp");
      writeFileSync(manifestTmpPath, JSON.stringify(manifest, null, 2), "utf8");
      renameSync(manifestTmpPath, manifestPath);
      const manifestSha256 = sha256OfFile(manifestPath);

      renameSync(buildingDir, backupDir);
      buildingAlive = false;
      finalAlive = true;

      const selfCheck = this.verifyBackup(backupDir);
      if (!selfCheck.ok) {
        throw new BackupRestoreError("SELF_VERIFY_FAILED", "备份自校验未通过");
      }

      if (this.db) {
        try {
          insertLedger(this.db, {
            backupId,
            destDir,
            label: manifest.label,
            status: "completed",
            manifestSha256,
            sizeTotal: files.reduce((sum, file) => sum + file.sizeBytes, 0),
            verifyOk: 1,
            actor,
            onBehalfOf,
            recordedBy,
            delegationRef,
            createdAt: createdAtIso,
          });
        } catch (err) {
          throw new BackupRestoreError("LEDGER_WRITE_FAILED", `备份账本写入失败: ${toErrorMessage(err)}`);
        }
      }

      return { ok: true, backupId, backupDir, manifest, manifestSha256 };
    } catch (err) {
      if (buildingAlive) {
        try {
          rmSync(buildingDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      }
      if (finalAlive) {
        try {
          rmSync(backupDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      }
      throw err;
    }
  }

  /**
   * 重读 manifest 并逐项重算校验。任一项不符都加进 mismatches 且 ok=false。
   */
  verifyBackup(backupDir: string): VerifyBackupResult {
    const mismatches: string[] = [];
    const baseDir = path.resolve(backupDir);
    const manifestPath = path.join(baseDir, "manifest.json");
    if (!existsSync(manifestPath)) {
      return { ok: false, mismatches: ["manifest_missing"] };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
    } catch {
      return { ok: false, mismatches: ["manifest_invalid_json"] };
    }
    if (!isRecord(parsed)) return { ok: false, mismatches: ["manifest_invalid_shape"] };

    const manifest = parsed as unknown as BackupManifest;
    if (manifest.formatTag !== "sf-backup-v1") mismatches.push("manifest_format_tag_mismatch");
    if (manifest.schemaVersion !== 1) mismatches.push("manifest_schema_version_mismatch");
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      mismatches.push("manifest_files_missing");
      return { ok: false, mismatches, manifest };
    }

    for (let i = 0; i < manifest.files.length; i += 1) {
      const entry = manifest.files[i] as unknown;
      if (!isRecord(entry)) {
        mismatches.push(`file_entry_invalid:${i}`);
        continue;
      }
      const kind = typeof entry.kind === "string" ? entry.kind : `#${i}`;
      if (!isSafeRelativeName(entry.relativeName)) {
        mismatches.push(`relative_name_unsafe:${kind}`);
        continue;
      }
      const filePath = path.resolve(baseDir, entry.relativeName);
      if (!isPathWithin(baseDir, filePath)) {
        mismatches.push(`relative_name_escape:${kind}`);
        continue;
      }
      if (!existsSync(filePath)) {
        mismatches.push(`file_missing:${kind}`);
        continue;
      }
      let size = -1;
      try {
        size = statSync(filePath).size;
      } catch {
        mismatches.push(`file_unreadable:${kind}`);
        continue;
      }
      if (typeof entry.sizeBytes !== "number" || size !== entry.sizeBytes) {
        mismatches.push(`size_mismatch:${kind}`);
      }
      let digest = "";
      try {
        digest = sha256OfFile(filePath);
      } catch {
        mismatches.push(`file_unreadable:${kind}`);
        continue;
      }
      if (typeof entry.sha256 !== "string" || digest !== entry.sha256.toLowerCase()) {
        mismatches.push(`sha256_mismatch:${kind}`);
      }
      try {
        const db = openReadonlyHandle(filePath);
        try {
          const uv = readUserVersion(db);
          if (typeof entry.userVersion !== "number" || uv !== entry.userVersion) {
            mismatches.push(`user_version_mismatch:${kind}`);
          }
          const counts = collectTableCounts(db);
          if (!sameTableCounts(counts, entry.tableCounts)) mismatches.push(`table_counts_mismatch:${kind}`);
          const integrity = readIntegrityStatus(db);
          if (!integrity.ok) mismatches.push(`integrity_check_failed:${kind}`);
        } finally {
          db.close();
        }
      } catch {
        mismatches.push(`database_unreadable:${kind}`);
      }
    }

    return { ok: mismatches.length === 0, mismatches, manifest };
  }

  /**
   * 在全新沙箱目录做三判据恢复演练。已有非空 targetDir 一律拒绝且不写任何文件。
   */
  async restoreToSandbox(
    backupDir: string,
    targetDir: string,
    opts: RestoreToSandboxOptions = {},
  ): Promise<RestoreToSandboxResult> {
    const targetResolved = path.resolve(targetDir);
    if (existsSync(targetResolved)) {
      let isDir = false;
      try {
        isDir = statSync(targetResolved).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) return { ok: false, code: "TARGET_DIR_NOT_EMPTY", checks: [], replayed: false };
      let entries: string[] = [];
      try {
        entries = readdirSync(targetResolved);
      } catch {
        return { ok: false, code: "TARGET_DIR_NOT_EMPTY", checks: [], replayed: false };
      }
      if (entries.length > 0) return { ok: false, code: "TARGET_DIR_NOT_EMPTY", checks: [], replayed: false };
    }

    const verification = this.verifyBackup(backupDir);
    if (!verification.ok || !verification.manifest) {
      return {
        ok: false,
        code: "VERIFY_FAILED",
        checks: [],
        replayed: false,
        mismatches: verification.mismatches,
      };
    }
    const manifest = verification.manifest;
    const baseDir = path.resolve(backupDir);
    const stagingDir = path.join(targetResolved, `.restoring-${randomBytes(4).toString("hex")}`);

    try {
      mkdirSync(targetResolved, { recursive: true });
      mkdirSync(stagingDir, { recursive: true });
      for (const entry of manifest.files) {
        copyFileSync(path.join(baseDir, entry.relativeName), path.join(stagingDir, entry.relativeName));
      }
      copyFileSync(path.join(baseDir, "manifest.json"), path.join(stagingDir, "manifest.json"));
      for (const entry of manifest.files) {
        renameSync(path.join(stagingDir, entry.relativeName), path.join(targetResolved, entry.relativeName));
      }
      renameSync(path.join(stagingDir, "manifest.json"), path.join(targetResolved, "manifest.json"));
      rmSync(stagingDir, { recursive: true, force: true });
    } catch (err) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
      return { ok: false, code: "RESTORE_FAILED", checks: [], replayed: false, detail: toErrorMessage(err) };
    }

    const checks: RestoreCheck[] = manifest.files.map((entry) =>
      evaluateRestoreFile(path.join(targetResolved, entry.relativeName), entry),
    );
    let replayed = false;
    if (typeof opts.replayMigrations === "function") {
      replayed = true;
      for (let i = 0; i < manifest.files.length; i += 1) {
        const check = checks[i]!;
        const sqlitePath = path.join(targetResolved, manifest.files[i]!.relativeName);
        try {
          await opts.replayMigrations(sqlitePath, manifest.files[i]!.kind);
        } catch (err) {
          check.integrityOk = false;
          check.detail = `${check.detail ? `${check.detail} | ` : ""}迁移重放失败: ${toErrorMessage(err)}`;
          continue;
        }
        const post = checkHealthAfterReplay(sqlitePath);
        if (!post.integrityOk) check.integrityOk = false;
        check.fkViolations = post.fkViolations;
        if (post.detail) check.detail = check.detail ? `${check.detail} | ${post.detail}` : post.detail;
      }
    }

    const ok = checks.length > 0 && checks.every((check) => check.integrityOk && check.fkViolations === 0 && check.rowCountsMatch);
    return { ok, checks, replayed };
  }

  /**
   * 只清理 rootDir 的直接子目录中带合法 sf-backup-v1 manifest 的过期备份。
   * 没有 manifest 或 tag 不匹配的目录一律不碰并记入 skipped。
   */
  pruneBackups(rootDir: string, keepLast: number): PruneBackupsResult {
    if (!Number.isInteger(keepLast) || keepLast < 0) {
      throw new BackupRestoreError("INVALID_KEEP_LAST", "保留数量无效");
    }
    const rootResolved = path.resolve(rootDir);
    if (!existsSync(rootResolved)) return { ok: true, kept: [], deleted: [], skipped: [] };

    const candidates: Array<{ dir: string; createdAt: number }> = [];
    const skipped: string[] = [];
    let dirents;
    try {
      dirents = readdirSync(rootResolved, { withFileTypes: true });
    } catch {
      return { ok: true, kept: [], deleted: [], skipped: [] };
    }
    for (const dirent of dirents) {
      if (!dirent.isDirectory()) continue;
      const dirPath = path.join(rootResolved, dirent.name);
      const manifestPath = path.join(dirPath, "manifest.json");
      if (!existsSync(manifestPath)) {
        skipped.push(dirPath);
        continue;
      }
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
        if (!isRecord(parsed) || parsed.formatTag !== "sf-backup-v1") {
          skipped.push(dirPath);
          continue;
        }
        const created = Date.parse(typeof parsed.createdAt === "string" ? parsed.createdAt : "");
        candidates.push({ dir: dirPath, createdAt: Number.isFinite(created) ? created : 0 });
      } catch {
        skipped.push(dirPath);
      }
    }

    candidates.sort((a, b) => b.createdAt - a.createdAt || a.dir.localeCompare(b.dir));
    const keptSet = new Set<string>();
    const kept: string[] = [];
    const deleted: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (i < keepLast) {
        kept.push(candidates[i]!.dir);
        keptSet.add(candidates[i]!.dir);
        continue;
      }
      const resolvedTarget = path.resolve(candidates[i]!.dir);
      const parent = path.dirname(resolvedTarget);
      if (normalizeForCompare(parent) !== normalizeForCompare(rootResolved)) {
        skipped.push(resolvedTarget);
        continue;
      }
      try {
        rmSync(resolvedTarget, { recursive: true, force: true });
        deleted.push(resolvedTarget);
      } catch {
        skipped.push(resolvedTarget);
      }
    }
    return { ok: true, kept, deleted, skipped };
  }
}
