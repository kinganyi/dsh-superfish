/**
 * 三库真备份恢复服务（K3 / WP1）。
 *
 * - 在线快照：使用 sqlite-engine 的 backupSqlite 保留已提交 WAL 及 rowid，不拷贝活动主文件。
 * - 完整性账本：每份快照记录 sizeBytes、sha256、user_version、全部用户表行数与外键违规数。
 * - 校验：verifyBackup 对清单与快照逐项重算，任一不符显式列出 mismatch，绝不静默放过。
 * - 隔离恢复演练：只写全新的沙箱目录（已有非空目录直接拒绝），跑三判据
 *   （物理完整、事件链与行数一致、迁移后业务回读与重开）。
 * - 过期清理：只认带合法 manifest 的直接子目录，删除前再次核对父目录边界。
 *
 * 构造参数可注入控制库，以定位配置目录和记录 sf_backup_runs 账本。
 */
import { randomBytes } from "node:crypto";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import * as path from "node:path";
import { backupSqlite, openSqlite, type SqlDatabase } from "./sqlite-engine.ts";
import type { BackupManifestDto, RestoreVerificationReportDto } from "../domain/api-contract/contract-storage.ts";
import {
  BACKUP_ID, BackupRestoreError, DB_KINDS, backupIdentity, controlRoot, digestFile as sha256OfFile,
  discoverBackupSources, excludedPrivateAssetsWarning, isBackupAsset, snapshotAssets, type BackupIdentity,
} from "../app/storage/backup-orchestrator.ts";
import {
  hasCompleteBusinessSchema, isBusinessBackup, logicalMismatches, RestoreVerification, summarizeSnapshot, verificationReport, type DatabaseSummary,
} from "../app/storage/restore-verification.ts";

export { BackupRestoreError };

export const BACKUP_FORMAT_TAG = "sf-backup-v1";
export const BACKUP_SCHEMA_VERSION = 1;

export type BackupKind = "control" | "memory" | "corpus";

const BACKUP_KINDS: readonly BackupKind[] = DB_KINDS;

export interface BackupSource {
  readonly kind: BackupKind;
  readonly path: string;
}

interface FileDigest {
  readonly relativeName: string;
  readonly relPath: string;
  readonly sizeBytes: number;
  readonly size: number;
  readonly sha256: string;
}

export interface DatabaseFileEntry extends FileDigest {
  readonly kind: BackupKind;
  readonly userVersion: number;
  readonly tableCounts: Record<string, number>;
  readonly foreignKeyViolations: number;
}

export type BackupFileEntry = DatabaseFileEntry | (FileDigest & { readonly kind: "asset" });

export interface BackupFourGrid {
  readonly actor: string;
  readonly on_behalf_of: string;
  readonly recorded_by: string;
  readonly delegation_ref: string;
}

export interface BackupManifest extends BackupManifestDto {
  readonly databases: Record<BackupKind, DatabaseSummary>;
  readonly formatTag: "sf-backup-v1";
  readonly schemaVersion: 1;
  readonly backupId: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly files: BackupFileEntry[];
  readonly fourGrid: BackupFourGrid;
  /** Private-key / credential files deliberately left out of the archive (path + reason only). */
  readonly excludedPrivateAssets?: readonly { readonly relPath: string; readonly reason: string }[];
  /** Source database hashes that already disagreed with disk before the backup was taken. */
  readonly sourceReferenceDrift?: { readonly documentPaths: readonly string[] };
  readonly missingSourceDocuments?: readonly string[];
}

export interface CreateBackupOptions {
  readonly sources?: readonly BackupSource[];
  readonly destDir?: string;
  readonly label?: string;
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly delegationRef: string;
  readonly recordedBy?: string;
}

export interface CreateBackupResult {
  readonly ok: true;
  readonly warnings?: readonly string[];
  readonly backupId: string;
  readonly backupDir: string;
  readonly manifest: BackupManifest;
  readonly manifestSha256: string;
}

export interface VerifyBackupResult {
  readonly ok: boolean;
  readonly warnings?: readonly string[];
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

export interface RestoreToSandboxResult extends RestoreVerificationReportDto {
  readonly ok: boolean;
  readonly warnings?: readonly string[];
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

type SqliteHandleLike = SqlDatabase;
function openReadonlyHandle(filePath: string): SqlDatabase {
  return openSqlite(filePath, { readOnly: true });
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

export function computeFileSha256(filePath: string): string {
  return sha256OfFile(filePath);
}

/**
 * Compare the sf_docs reference hash kept in the control snapshot with the archive's own
 * file hash at backup time. A difference means the source database was already stale before
 * this backup (historical edit not synced to sf_docs); record it for the report instead of
 * turning a faithful backup into a false restore failure.
 */
function detectSourceReferenceDrift(
  controlSnapshotPath: string,
  files: readonly BackupFileEntry[],
): { documentPaths: string[]; missingSourceDocuments: string[] } {
  const byPath = new Map(files.map((entry) => [entry.relPath, entry.sha256]));
  const documentPaths = new Set<string>();
  const missingSourceDocuments = new Set<string>();
  let db: SqlDatabase | undefined;
  try {
    db = openReadonlyHandle(controlSnapshotPath);
    const hasDocs = db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='sf_docs'").get();
    if (!hasDocs) return { documentPaths: [], missingSourceDocuments: [] };
    for (const doc of db.prepare("SELECT path, sha256 FROM sf_docs WHERE status='active' AND path LIKE 'docs/%'").iterate()) {
      const docPath = String(doc.path);
      const archived = byPath.get(docPath);
      if (archived === undefined) missingSourceDocuments.add(docPath);
      else if (archived !== String(doc.sha256)) documentPaths.add(docPath);
    }
  } catch {
    return { documentPaths: [], missingSourceDocuments: [] };
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return {
    documentPaths: [...documentPaths].sort(),
    missingSourceDocuments: [...missingSourceDocuments].sort(),
  };
}

/** 列出当前库内所有用户表（含 FTS 影子表，排除 sqlite_ 开头的内部表）。 */
function listUserTables(db: SqliteHandleLike): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all();
  return rows.map((row) => String(row.name));
}

function collectTableCounts(db: SqliteHandleLike): Record<string, number> {
  const counts: Record<string, number> = Object.create(null);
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

/** Inventory actual files independently of the untrusted manifest. Never traverse a link. */
function inventory(root: string, nested = "", result = new Set<string>()): Set<string> {
  if (lstatSync(path.join(root, nested)).isSymbolicLink()) throw new Error("UNSAFE_BACKUP_TREE");
  const children = readdirSync(path.join(root, nested), { withFileTypes: true });
  // Only directories can end in '/'. Keep them for pruning; v1 manifests list files only.
  if (nested && !children.length) result.add(`${nested}/`);
  for (const item of children) {
    const name = nested ? `${nested}/${item.name}` : item.name;
    if (item.isDirectory()) inventory(root, name, result);
    else if (item.isFile()) result.add(name);
    else throw new Error("UNSAFE_BACKUP_TREE");
  }
  return result;
}

function logicalFailure(item: string): boolean {
  return /^(?:table_counts_mismatch|event_chain|logical_read_failed|document_ref|avatar_ref|blob_ref|segment_ref)/.test(item);
}

function failedRestore(code: string, backupId: string, mismatches: string[]): RestoreToSandboxResult {
  const physical = mismatches.filter(item => !logicalFailure(item));
  const logical = mismatches.filter(logicalFailure);
  if (physical.length && !logical.length) logical.push("未通过前置校验");
  return { ...verificationReport(backupId, physical, logical), code, checks: [], replayed: false, mismatches };
}

/**
 * 对恢复出来的快照文件做三判据检查（单文件）：
 *  1. PRAGMA integrity_check 为 ok
 *  2. PRAGMA foreign_key_check 返回 0 行
 *  3. 实际逐表行数与 manifest.tableCounts 完全一致
 * 打开写连接后先切 WAL，保持与插件运行环境一致。
 */
export function evaluateRestoreFile(sqlitePath: string, entry: DatabaseFileEntry): RestoreCheck {
  let db: SqliteHandleLike | undefined;
  try {
    db = openSqlite(sqlitePath);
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

async function snapshotDatabase(sourcePath: string, targetPath: string): Promise<void> {
  if (targetPath.includes("\0") || sourcePath.includes("\0")) {
    throw new BackupRestoreError("INVALID_SOURCE_PATH", "备份来源路径包含非法字符");
  }
  const db = openReadonlyHandle(sourcePath);
  try { await backupSqlite(db, targetPath); } finally { db.close(); }
  // No WAL/SHM files alongside a sealed snapshot, even on read-only inspection.
  const copy = openSqlite(targetPath);
  try { copy.exec("PRAGMA journal_mode=DELETE"); } finally { copy.close(); }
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

export interface BackupRestoreServiceOptions extends BackupIdentity {
  readonly dataDir?: string;
  readonly db?: SqlDatabase;
  readonly now?: () => Date;
}

export class BackupRestoreService {
  private readonly options: BackupRestoreServiceOptions;
  private readonly db?: SqlDatabase;
  private readonly now: () => Date;

  constructor(options: BackupRestoreServiceOptions = {}) {
    this.options = options;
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
    const configured = this.options.dataDir ?? controlRoot(this.db);
    const sources = opts.sources ?? (configured ? discoverBackupSources(configured) : []);
    if ((opts.sources !== undefined && !Array.isArray(opts.sources)) || sources.length === 0) {
      throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
    }
    const seenKinds = new Set<string>();
    const seenPaths = new Set<string>();
    for (const source of sources) {
      if (!source || typeof source.kind !== "string" || !BACKUP_KINDS.includes(source.kind)) {
        throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
      }
      if (seenKinds.has(source.kind)) throw new BackupRestoreError("INVALID_SOURCES", "备份来源清单无效");
      seenKinds.add(source.kind);
      if (typeof source.path !== "string" || source.path.trim().length === 0) {
        throw new BackupRestoreError("INVALID_SOURCE_PATH", "备份来源路径无效");
      }
      if (!existsSync(source.path) || !lstatSync(source.path).isFile()) {
        throw new BackupRestoreError("SOURCE_MISSING", "备份来源不存在");
      }
      const canonical = normalizeForCompare(realpathSync(source.path));
      if (seenPaths.has(canonical)) throw new BackupRestoreError("INVALID_SOURCES", "不能重复使用同一数据库");
      seenPaths.add(canonical);
    }

    const control = sources.find(s => s.kind === "control");
    const dataDir = opts.sources ? (control ? path.dirname(path.resolve(control.path)) : undefined) : configured;
    const destDirRaw = opts.destDir?.trim() || (dataDir ? path.join(dataDir, "backups") : "");
    if (!destDirRaw) throw new BackupRestoreError("INVALID_DEST_DIR", "备份目标目录无效");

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
      mkdirSync(buildingDir, { mode: 0o700 });
      buildingAlive = true;

      const files: BackupFileEntry[] = [];
      const databases = {} as Record<BackupKind, DatabaseSummary>;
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
        if (!inspected.integrityOk || inspected.foreignKeyViolations !== 0) {
          throw new BackupRestoreError("INTEGRITY_CHECK_FAILED", "快照完整性检查未通过");
        }
        databases[source.kind] = summarizeSnapshot(snapshotPath, source.kind, inspected.userVersion, inspected.tableCounts);
        files.push({
          kind: source.kind,
          relativeName,
          relPath: relativeName,
          size: inspected.sizeBytes,
          sizeBytes: inspected.sizeBytes,
          sha256: inspected.sha256,
          userVersion: inspected.userVersion,
          tableCounts: inspected.tableCounts,
          foreignKeyViolations: inspected.foreignKeyViolations,
        });
      }

      if (seenKinds.size !== 3 || !dataDir) throw new BackupRestoreError("INVALID_SOURCES", "请提供全部三库");
      const excludedPrivateAssets: Array<{ relPath: string; reason: string }> = [];
      files.push(...snapshotAssets(dataDir, destDir, buildingDir, (relPath, reason) => {
        excludedPrivateAssets.push({ relPath, reason });
      }));
      excludedPrivateAssets.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
      const sourceDrift = detectSourceReferenceDrift(path.join(buildingDir, "control.sqlite"), files);
      const locations = path.join(buildingDir, "storage-locations.json");
      const vault = existsSync(locations) ? JSON.parse(readFileSync(locations, "utf8"))?.vaultRoot : "";
      const memoryCounts = databases.memory.rowCounts;
      const manifest: BackupManifest = {
        formatVersion: 1,
        ...backupIdentity(this.options),
        databases,
        credentialProtection: { mechanism: "windows-dpapi-current-user", note: "跨机器或账户恢复时需重新录入受保护的凭据" },
        // Count indexed documents and attachments, without mounting or crawling an external vault.
        externalVaultInfo: { path: typeof vault === "string" ? vault : "", included: false,
          fileCount: (memoryCounts.vault_doc ?? 0) + (memoryCounts.vault_asset ?? 0) },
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
        ...(excludedPrivateAssets.length > 0 ? { excludedPrivateAssets } : {}),
        ...(sourceDrift.documentPaths.length > 0 ? { sourceReferenceDrift: { documentPaths: sourceDrift.documentPaths } } : {}),
        ...(sourceDrift.missingSourceDocuments.length > 0 ? { missingSourceDocuments: sourceDrift.missingSourceDocuments } : {}),
      };
      if ((!opts.sources || isBusinessBackup(manifest)) && !hasCompleteBusinessSchema(manifest)) {
        throw new BackupRestoreError("INVALID_SOURCES", "业务库或迁移记录不完整");
      }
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

      return { ok: true, backupId, backupDir, manifest, manifestSha256, warnings: selfCheck.warnings };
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
    return this.checkBackup(backupDir, false);
  }

  private checkBackup(backupDir: string, forPruning: boolean): VerifyBackupResult {
    const mismatches: string[] = [];
    const baseDir = path.resolve(backupDir);
    const manifestPath = path.join(baseDir, "manifest.json");
    let actual: Set<string>;
    try { actual = inventory(baseDir); }
    catch { return { ok: false, mismatches: ["unsafe_or_unreadable_backup"] }; }
    if (!actual.delete("manifest.json")) return { ok: false, mismatches: ["manifest_missing"] };
    // A sidecar could change what SQLite sees independently of the hashed database file.
    if ([...actual].some(name => /\.sqlite-(?:wal|shm|journal)$/i.test(name))) {
      return { ok: false, mismatches: ["unexpected_database_sidecar"] };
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
    if (manifest.schemaVersion !== 1 || manifest.formatVersion !== 1) mismatches.push("manifest_schema_version_mismatch");
    if (typeof manifest.backupId !== "string" || !BACKUP_ID.test(manifest.backupId) ||
        typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt)) ||
        ![manifest.pluginVersion, manifest.gitCommit, manifest.hostDshVersion, manifest.fourGrid?.actor,
          manifest.fourGrid?.on_behalf_of, manifest.fourGrid?.recorded_by, manifest.fourGrid?.delegation_ref]
          .every(value => typeof value === "string" && value.trim())) mismatches.push("manifest_invalid_metadata");
    if (!isRecord(manifest.databases) || Object.keys(manifest.databases).length !== 3 ||
        DB_KINDS.some(k => !isRecord(manifest.databases[k]) || !isRecord(manifest.databases[k].rowCounts))) {
      return { ok: false, mismatches: ["manifest_databases_invalid"] };
    }
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      mismatches.push("manifest_files_missing");
      return { ok: false, mismatches, manifest };
    }

    const visited = new Set<string>();
    const databasesFound = new Set<string>();
    for (let i = 0; i < manifest.files.length; i += 1) {
      const entry = manifest.files[i] as unknown;
      if (!isRecord(entry)) {
        mismatches.push(`file_entry_invalid:${i}`);
        continue;
      }
      const kind = typeof entry.kind === "string" ? entry.kind : `#${i}`;
      if (!isSafeRelativeName(entry.relativeName) || entry.relativeName !== entry.relPath ||
          (kind === "asset" ? !isBackupAsset(entry.relativeName) :
            (!BACKUP_KINDS.includes(kind as BackupKind) || entry.relativeName !== `${kind}.sqlite`))) {
        mismatches.push(`relative_name_unsafe:${kind}`);
        continue;
      }
      const key = normalizeForCompare(entry.relativeName);
      if (visited.has(key)) { mismatches.push(`duplicate_entry:${kind}`); continue; }
      visited.add(key);
      const filePath = path.resolve(baseDir, entry.relativeName);
      if (!isPathWithin(baseDir, filePath)) {
        mismatches.push(`relative_name_escape:${kind}`);
        continue;
      }
      if (!actual.delete(entry.relativeName)) {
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
      if (size !== entry.sizeBytes || size !== entry.size) {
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
      if (kind === "asset") continue;
      databasesFound.add(kind);
      try {
        const db = openReadonlyHandle(filePath);
        try {
          const uv = readUserVersion(db);
          const summary = manifest.databases[kind as BackupKind];
          if (uv !== entry.userVersion || uv !== summary.userVersion) {
            mismatches.push(`user_version_mismatch:${kind}`);
          }
          const counts = collectTableCounts(db);
          if (!sameTableCounts(counts, entry.tableCounts) || !sameTableCounts(counts, summary.rowCounts)) {
            mismatches.push(`table_counts_mismatch:${kind}`);
          }
          const calculated = summarizeSnapshot(filePath, kind as BackupKind, uv, counts);
          if (JSON.stringify(calculated.tables) !== JSON.stringify(summary.tables)) mismatches.push(`tables_mismatch:${kind}`);
          if (calculated.migrationsCount !== summary.migrationsCount) mismatches.push(`migrations_mismatch:${kind}`);
          if (calculated.eventsMaxSeq !== summary.eventsMaxSeq || calculated.eventsTailHash !== summary.eventsTailHash) {
            mismatches.push(`event_chain:tail_mismatch:${kind}`);
          }
          const integrity = readIntegrityStatus(db);
          if (!integrity.ok) mismatches.push(`integrity_check_failed:${kind}`);
          if (entry.foreignKeyViolations !== 0 || readForeignKeyViolations(db).length !== 0) {
            mismatches.push(`foreign_key_check_failed:${kind}`);
          }
        } finally {
          db.close();
        }
      } catch {
        mismatches.push(`database_unreadable:${kind}`);
      }
    }

    // Directory placeholders cannot satisfy a manifest entry. During retention they
    // also disqualify the candidate *before* applying keepLast to eligible backups.
    if (actual.size && (forPruning || [...actual].some(name => !name.endsWith("/")))) mismatches.push("unexpected_backup_files");
    const warnings: string[] = [];
    if (Array.isArray(manifest.excludedPrivateAssets) && manifest.excludedPrivateAssets.length > 0) {
      warnings.push(excludedPrivateAssetsWarning(manifest.excludedPrivateAssets.length));
    }
    if (databasesFound.size !== 3) mismatches.push("database_set_incomplete");
    else mismatches.push(...logicalMismatches(baseDir, manifest, warnings));
    return { ok: mismatches.length === 0, mismatches, manifest, warnings };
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
    const baseDir = path.resolve(backupDir);
    const id = path.basename(baseDir);
    try {
      if (!targetDir.trim() || isPathWithin(baseDir, targetResolved) ||
          (existsSync(targetResolved) && lstatSync(targetResolved).isSymbolicLink())) {
        return failedRestore("TARGET_DIR_FORBIDDEN", id, ["invalid_target"]);
      }
      if (existsSync(targetResolved) && (!statSync(targetResolved).isDirectory() || readdirSync(targetResolved).length)) {
        return failedRestore("TARGET_DIR_NOT_EMPTY", id, ["nonempty_target"]);
      }
      const ancestor = nearestExistingAncestor(targetResolved);
      if (existsSync(baseDir) && isPathWithin(realpathSync(baseDir), realpathSync(ancestor))) {
        return failedRestore("TARGET_DIR_FORBIDDEN", id, ["invalid_target"]);
      }
    } catch { return failedRestore("TARGET_DIR_FORBIDDEN", id, ["invalid_target"]); }
    const verification = this.verifyBackup(backupDir);
    if (!verification.ok || !verification.manifest) {
      return failedRestore("VERIFY_FAILED", verification.manifest?.backupId ?? id, verification.mismatches);
    }
    const manifest = verification.manifest;
    const stagingDir = path.join(targetResolved, `.restoring-${randomBytes(12).toString("hex")}`);
    let owned = false;
    try {
      mkdirSync(targetResolved, { recursive: true, mode: 0o700 });
      mkdirSync(stagingDir, { mode: 0o700 });
      owned = true;
      for (const entry of manifest.files) {
        const copy = path.join(stagingDir, entry.relativeName);
        mkdirSync(path.dirname(copy), { recursive: true, mode: 0o700 });
        copyFileSync(path.join(baseDir, entry.relativeName), copy, constants.COPYFILE_EXCL);
        if (statSync(copy).size !== entry.size || sha256OfFile(copy) !== entry.sha256) {
          return failedRestore("VERIFY_FAILED", manifest.backupId, [`copy_mismatch:${entry.kind}`]);
        }
      }
      writeFileSync(path.join(stagingDir, "manifest.json"), JSON.stringify(manifest, null, 2), { flag: "wx" });
      const checks = manifest.files.filter((entry): entry is DatabaseFileEntry => entry.kind !== "asset")
        .map(entry => evaluateRestoreFile(path.join(stagingDir, entry.relativeName), entry));
      const report = await new RestoreVerification().verifySandbox(stagingDir, manifest, checks, opts);
      if (!report.ok) return { ...report, checks, code: "VERIFY_FAILED" };
      if (readdirSync(targetResolved).some(name => name !== path.basename(stagingDir))) {
        return failedRestore("TARGET_DIR_NOT_EMPTY", manifest.backupId, ["nonempty_target"]);
      }
      for (const name of readdirSync(stagingDir).filter(n => n !== "manifest.json").concat("manifest.json")) {
        renameSync(path.join(stagingDir, name), path.join(targetResolved, name));
      }
      return { ...report, checks };
    } catch {
      return failedRestore("RESTORE_FAILED", manifest.backupId, ["sandbox_restore_failed"]);
    } finally {
      if (owned) rmSync(stagingDir, { recursive: true, force: true });
    }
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

    if (lstatSync(rootResolved).isSymbolicLink()) throw new BackupRestoreError("INVALID_DEST_DIR", "轮转目录不能是链接");
    const candidates: Array<{ dir: string; createdAt: number; manifest: BackupManifest }> = [];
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
      if (!BACKUP_ID.test(dirent.name) || !existsSync(manifestPath)) {
        skipped.push(dirPath);
        continue;
      }
      try {
        const verified = this.checkBackup(dirPath, true);
        if (!verified.ok || verified.manifest?.backupId !== dirent.name) {
          skipped.push(dirPath);
          continue;
        }
        candidates.push({ dir: dirPath, createdAt: Date.parse(verified.manifest.createdAt), manifest: verified.manifest });
      } catch {
        skipped.push(dirPath);
      }
    }

    candidates.sort((a, b) => b.createdAt - a.createdAt || a.dir.localeCompare(b.dir));
    const kept: string[] = [];
    const deleted: string[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      if (i < keepLast) {
        kept.push(candidates[i]!.dir);
        continue;
      }
      const resolvedTarget = path.resolve(candidates[i]!.dir);
      const parent = path.dirname(resolvedTarget);
      if (normalizeForCompare(parent) !== normalizeForCompare(rootResolved)) {
        skipped.push(resolvedTarget);
        continue;
      }
      try {
        // Never recursively delete a public directory. An unlisted file, even if added during
        // pruning, cannot be deleted by this list and prevents rmdir from removing its parent.
        const manifest = candidates[i]!.manifest;
        const actual = inventory(resolvedTarget);
        if (actual.size !== manifest.files.length + 1 || !actual.has("manifest.json") ||
            manifest.files.some(f => !actual.has(f.relativeName))) { skipped.push(resolvedTarget); continue; }
        const dirs = new Set<string>();
        for (const entry of manifest.files) {
          const file = path.join(resolvedTarget, entry.relativeName);
          unlinkSync(file);
          for (let dir = path.dirname(file); dir !== resolvedTarget; dir = path.dirname(dir)) dirs.add(dir);
        }
        for (const dir of [...dirs].sort((a,b) => b.length - a.length)) rmdirSync(dir);
        unlinkSync(path.join(resolvedTarget, "manifest.json"));
        rmdirSync(resolvedTarget);
        deleted.push(resolvedTarget);
      } catch {
        skipped.push(resolvedTarget);
      }
    }
    return { ok: true, kept, deleted, skipped };
  }
}
