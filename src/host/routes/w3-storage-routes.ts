/**
 * W3 · 设置与备份中心（3.0）后端路由 — 单一挂载入口。
 *
 * 挂载（PM 在 panel-routes.ts 的 DOMAIN_ROUTES 末尾追加）：
 *   import { tryHandleW3StorageRoutes } from "./routes/w3-storage-routes.ts";
 *   ... DOMAIN_ROUTES: [... , tryHandleW3StorageRoutes]
 * 该函数自行从 rctx.deps 取 controlDb / dataDir（均为既有可选字段，不需要新必传依赖），
 * 对非 `/w3/storage` 前缀直接返回 false，不吞相邻路由。
 *
 * 前缀：/superfish/api/w3/storage
 *   GET  /overview                         存储总览（根路径 + 三库/文档/备份占用 + 外部根状态）
 *   GET  /usage                            同 overview 的占用清单（独立纯净入口）
 *   GET  /backup/list                      真实备份目录列表（verify=1 时逐项复核）
 *   POST /backup/run                       执行三判据真备份（BackupOrchestrator.runBackup）
 *   POST /backup/verify                    对已有备份复核清单与逐文件哈希
 *   POST /backup/restore-drill             隔离恢复演练（RestoreVerification 三判据）
 *   GET  /backup/drills                    演练记录（JSON 账本）
 *   GET  /capabilities/layers              全能力 L0/L1/L2 三层视图（同一能力目录 + 已存规则）
 *   POST /capabilities/toggle              单个能力启用/停用（sf_capability_catalog.enabled）
 *   POST /capabilities/batch-toggle        一组能力批量启用/停用（L0 快速开关的「本组全开/全关」）
 *   POST /capabilities/policy-rule         保存 L1 帮配 / L2 确认矩阵的一条真实策略规则
 *   GET  /runtime/state                    K9 运行设备账本 + 本机环境探测缓存（不触发探测）
 *   POST /runtime/probe                    K9 真实探测（RuntimeCatalogService.probeAll）
 *   POST /runtime/environment/probe        本机 Node/Python/Git/npm 运行环境探测（用户点击才跑）
 *
 * 所有路由先过 rctx.requireOwner()（严格 owner 校验）。备份默认目标固定为
 * <dataDir>/backups（BackupOrchestrator 既有契约），自定义目录一律校验不得位于源数据目录内部；
 * 恢复演练只写 <dataDir>/backup-sandboxes 下一次性沙箱，绝不写正式库文件。
 */
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import type { RouteContext } from "../route-helpers.ts";
import { safeService } from "../host-ctx.ts";
import type { DshToolsServiceLike } from "../tool-presence.ts";
import { buildCapabilityCatalog } from "../../app/capabilities/capability-describer.ts";
import { CapabilityCatalogStore, type AuthoredRule } from "../../storage/capability-catalog-store.ts";
import { isPolicyEffect, sha256Json } from "../../domain/capabilities/index.ts";
import { createBackupOrchestrator, replayMigrations } from "../../app/storage/index.ts";
import { BACKUP_ID, BackupRestoreError, digestFile, excludedPrivateAssetsWarning } from "../../app/storage/backup-orchestrator.ts";
import { measureStorageUsage, type W3UsageReport } from "../../app/storage/w3-storage-usage.ts";
import { probeLocalRuntime, type LocalRuntimeProbeResult } from "../../app/storage/w3-local-runtime-probe.ts";
import { SfPathRegistry } from "../../app/storage/sf-path-registry.ts";
import { RuntimeCatalogService, createRuntimeProbeAdapter } from "../../app/runtime-detect/runtime-catalog-service.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";

export const W3_STORAGE_ROUTE_PREFIX = "/superfish/api/w3/storage";
export const W3_STORAGE_SUBPATH = "/w3/storage";

/** The four-slot attribution the backup ledger requires (owner panel → human on-behalf-of). */
export interface W3StorageGrid {
  readonly actor: string;
  readonly onBehalfOf: string;
  readonly recordedBy: string;
  readonly delegationRef: string;
}

export interface W3StorageRouterRequest {
  readonly method: string;
  /** Path relative to the panel prefix, e.g. `/w3/storage/backup/run`. */
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: Record<string, unknown>;
  readonly isOwner: boolean;
  readonly grid: W3StorageGrid;
}

export interface W3StorageEnvelope {
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface W3StorageRouterResponse {
  readonly status: number;
  readonly body: W3StorageEnvelope;
}

export interface W3StorageRouterDeps {
  readonly controlDb: SqlDatabase;
  readonly dataDir: string;
  /** Optional host-tool schema port for the live capability catalog (same source as w24-capabilities). */
  readonly listToolSchemas?: () => readonly Record<string, unknown>[];
  /** Optional read-only executor probe port (ExternalExecutorRunner.probeReadOnly). */
  readonly probeExecutor?: (executorId: string) => Promise<{ executorId: string; status: "unknown" | "ready" | "unavailable" }>;
  /** Optional engine executors view for the runtime panel context. */
  readonly listExecutors?: () => readonly Record<string, unknown>[];
  readonly vaultRoot?: string | null;
  readonly now?: () => Date;
  /** Test seam only: overrides the built-in replayMigrations handed to RestoreVerification. */
  readonly replayForTest?: (file: string, kind: string) => void | Promise<void>;
}

const ERROR_SPECS: Readonly<Record<string, { readonly status: number; readonly message: string }>> = {
  OWNER_REQUIRED: { status: 403, message: "需要宿主所有者授权后才能操作" },
  BAD_REQUEST: { status: 400, message: "请求参数不完整" },
  NOT_FOUND: { status: 404, message: "没有找到对应的接口" },
  BACKUP_NOT_FOUND: { status: 404, message: "没有找到这份备份" },
  BACKUP_ID_INVALID: { status: 400, message: "备份编号格式不正确" },
  INVALID_DEST_DIR: { status: 400, message: "备份目标目录无效：不能位于数据目录内部" },
  INVALID_SOURCES: { status: 400, message: "备份来源清单无效" },
  INVALID_SOURCE_PATH: { status: 400, message: "备份来源路径无效" },
  SOURCE_MISSING: { status: 400, message: "备份来源不存在" },
  SNAPSHOT_FAILED: { status: 500, message: "生成数据库快照失败" },
  INTEGRITY_CHECK_FAILED: { status: 409, message: "快照完整性检查未通过" },
  SELF_VERIFY_FAILED: { status: 500, message: "备份自校验未通过" },
  LEDGER_WRITE_FAILED: { status: 500, message: "备份记录写入失败" },
  VERIFY_FAILED: { status: 409, message: "备份校验未通过" },
  RESTORE_FAILED: { status: 500, message: "恢复演练失败" },
  TARGET_DIR_FORBIDDEN: { status: 403, message: "沙箱目录不在允许的演练根目录内" },
  CAPABILITY_NOT_FOUND: { status: 404, message: "没有找到这项能力" },
  CAPABILITY_BAD_REQUEST: { status: 400, message: "能力开关参数不完整" },
  CAPABILITY_WRITE_FAILED: { status: 500, message: "能力开关保存失败" },
  RUNTIME_UNAVAILABLE: { status: 503, message: "设备探测服务暂不可用" },
  RUNTIME_BAD_REQUEST: { status: 400, message: "探测参数不正确" },
};

function fail(status: number, code: string, message: string): W3StorageRouterResponse {
  return { status, body: { ok: false, data: null, error: { code, message } } };
}

function failCode(code: string, data: unknown = null): W3StorageRouterResponse {
  const spec = ERROR_SPECS[code];
  if (!spec) return fail(500, "W3_STORAGE_INTERNAL", "存储服务暂时不可用，请稍后重试");
  return { status: spec.status, body: { ok: false, data, error: { code, message: spec.message } } };
}

function ok(data: unknown): W3StorageRouterResponse {
  return { status: 200, body: { ok: true, data, error: null } };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const v = record[key];
    if (typeof v === "string") return v;
  }
  return "";
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function nowIso(now: () => Date): string {
  return now().toISOString();
}

function sumFileBytes(files: readonly { readonly sizeBytes: number }[]): number {
  return files.reduce((sum, file) => sum + (Number.isFinite(file.sizeBytes) ? file.sizeBytes : 0), 0);
}

// ────────────────────────────────────────────────────────────────────────────────
// 1) 存储总览 / 空间占用
// ────────────────────────────────────────────────────────────────────────────────

interface W3ExternalRootView {
  readonly alias: string;
  readonly kind: string;
  readonly absPath: string;
  readonly health: { readonly status: string; readonly message: string; readonly drift: boolean };
}

function listExternalRoots(deps: W3StorageRouterDeps): W3ExternalRootView[] {
  try {
    const registry = new SfPathRegistry({
      db: deps.controlDb,
      dataRoot: deps.dataDir,
      vaultRoot: deps.vaultRoot ?? null,
      ensureSchema: false,
    });
    return registry.listRootHealth().map((r) => ({
      alias: r.alias,
      kind: r.kind,
      absPath: r.absPath,
      health: { status: r.health.status, message: r.health.message, drift: r.health.drift },
    }));
  } catch {
    return [];
  }
}

function buildOverview(deps: W3StorageRouterDeps): Record<string, unknown> {
  const now = deps.now ?? (() => new Date());
  let corpusPath = path.join(deps.dataDir, "corpus.sqlite");
  try {
    const configFile = path.join(deps.dataDir, "storage-locations.json");
    if (existsSync(configFile)) {
      const cfg = JSON.parse(readFileSync(configFile, "utf8")) as { corpusRoot?: unknown };
      if (typeof cfg.corpusRoot === "string" && path.isAbsolute(cfg.corpusRoot)) {
        corpusPath = path.join(cfg.corpusRoot, "corpus.sqlite");
      }
    }
  } catch {
    /* fall back to the default corpus path */
  }
  const usage: W3UsageReport = measureStorageUsage(deps.dataDir, { corpusPath, now });
  return {
    generatedAt: nowIso(now),
    storageRoot: deps.dataDir,
    backupRoot: path.join(deps.dataDir, "backups"),
    sandboxRoot: path.join(deps.dataDir, "backup-sandboxes"),
    usage,
    externalRoots: listExternalRoots(deps),
  };
}

// ────────────────────────────────────────────────────────────────────────────────
// 2) 三判据真备份（BackupOrchestrator）+ 隔离恢复演练（RestoreVerification）
// ────────────────────────────────────────────────────────────────────────────────

export interface W3BackupSummary {
  readonly backupId: string;
  readonly createdAt: string;
  readonly label: string | null;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly databaseSizes: { readonly control: number; readonly memory: number; readonly corpus: number };
  readonly manifestSha256: string;
  readonly verified: boolean | null;
  readonly mismatches: readonly string[];
  readonly warnings: readonly string[];
}

const CRITERIA_LABELS: Readonly<Record<number, string>> = {
  1: "文件与哈希完整核对",
  2: "事件哈希链完整性",
  3: "核心业务回读冒烟",
};

export interface W3DrillCriterion {
  readonly criterion: number;
  readonly label: string;
  readonly status: "pass" | "fail";
  readonly ok: boolean;
  readonly detailZh: string;
}

export interface W3DrillRecord {
  readonly drillId: string;
  readonly backupId: string;
  readonly at: string;
  readonly ok: boolean;
  readonly code: string | null;
  readonly replayed: boolean;
  readonly durationMs: number;
  readonly criteria: readonly W3DrillCriterion[];
  readonly mismatches: readonly string[];
  readonly warnings: readonly string[];
  readonly sandboxCleaned: boolean;
}

const DRILL_LEDGER_FILE = "w3-backup-drills.json";
const DRILL_LEDGER_NOT_PERSISTED = "恢复演练已完成，但演练账本写入磁盘失败，本次演练记录未持久化到历史列表";

function readDrillLedger(dataDir: string): W3DrillRecord[] {
  try {
    const file = path.join(dataDir, DRILL_LEDGER_FILE);
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is W3DrillRecord => typeof x === "object" && x !== null && typeof (x as { drillId?: unknown }).drillId === "string");
  } catch {
    return [];
  }
}

function appendDrillLedger(dataDir: string, record: W3DrillRecord): boolean {
  try {
    const file = path.join(dataDir, DRILL_LEDGER_FILE);
    const list = readDrillLedger(dataDir);
    list.unshift(record);
    const tmp = `${file}.tmp-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify(list.slice(0, 30), null, 2), "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

interface ExternalBackupManifestShape {
  readonly backupId: string;
}

function readExternalBackupManifest(dir: string): ExternalBackupManifestShape | null {
  try {
    const manifestPath = path.join(dir, "manifest.json");
    const st = lstatSync(manifestPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const m = parsed as Record<string, unknown>;
    if (typeof m.backupId !== "string" || !BACKUP_ID.test(m.backupId)) return null;
    if (m.formatTag !== "sf-backup-v1") return null;
    if (!Array.isArray(m.files) || m.files.length === 0) return null;
    if (typeof m.databases !== "object" || m.databases === null || Array.isArray(m.databases)) return null;
    const databases = m.databases as Record<string, unknown>;
    for (const kind of ["control", "memory", "corpus"]) {
      if (typeof databases[kind] !== "object" || databases[kind] === null) return null;
    }
    for (const entry of m.files as unknown[]) {
      if (typeof entry !== "object" || entry === null) return null;
      const f = entry as Record<string, unknown>;
      if (typeof f.kind !== "string" || typeof f.relPath !== "string" || typeof f.sha256 !== "string") return null;
    }
    return { backupId: m.backupId };
  } catch {
    return null;
  }
}

function resolveExternalBackupDir(
  dataDir: string,
  rawDir: string,
  expectedId: string,
): { dir: string; id: string } | W3StorageRouterResponse {
  if (!path.isAbsolute(rawDir)) return failCode("TARGET_DIR_FORBIDDEN");
  const dir = path.resolve(rawDir);
  if (path.parse(dir).root === dir) return failCode("TARGET_DIR_FORBIDDEN");
  if (isPathInside(dataDir, dir)) return failCode("TARGET_DIR_FORBIDDEN");
  let st;
  try { st = lstatSync(dir); } catch { return failCode("BACKUP_NOT_FOUND"); }
  if (st.isSymbolicLink() || !st.isDirectory()) return failCode("TARGET_DIR_FORBIDDEN");
  let realDir = "";
  let realData = path.resolve(dataDir);
  try { realDir = realpathSync(dir); } catch { return failCode("BACKUP_NOT_FOUND"); }
  try { realData = realpathSync(dataDir); } catch { /* use resolved path */ }
  if (isPathInside(realData, realDir)) return failCode("TARGET_DIR_FORBIDDEN");
  const manifest = readExternalBackupManifest(dir);
  if (!manifest) return failCode("TARGET_DIR_FORBIDDEN");
  if (expectedId && manifest.backupId !== expectedId) {
    return fail(400, "BACKUP_ID_MISMATCH", "备份编号与目录内清单不一致");
  }
  return { dir, id: manifest.backupId };
}

function resolveBackupDir(dataDir: string, body: Record<string, unknown>): { dir: string; id: string } | W3StorageRouterResponse {
  const backupRoot = path.join(dataDir, "backups");
  const backupId = readString(body, "backupId", "backup_id").trim();
  const rawDir = readString(body, "backupDir", "backup_dir", "destDir", "dest_dir").trim();
  if (backupId) {
    if (!BACKUP_ID.test(backupId)) return failCode("BACKUP_ID_INVALID");
    const dir = path.join(backupRoot, backupId);
    if (existsSync(dir)) return { dir, id: backupId };
    if (rawDir) {
      let candidate = path.resolve(rawDir);
      if (!isPathInside(backupRoot, candidate) && existsSync(path.join(candidate, backupId))) {
        candidate = path.join(candidate, backupId);
      }
      if (isPathInside(backupRoot, candidate)) {
        if (existsSync(candidate) && path.basename(candidate) === backupId) return { dir: candidate, id: backupId };
        return failCode("BACKUP_NOT_FOUND");
      }
      return resolveExternalBackupDir(dataDir, candidate, backupId);
    }
    return failCode("BACKUP_NOT_FOUND");
  }
  if (rawDir) {
    const dir = path.resolve(rawDir);
    if (isPathInside(backupRoot, dir)) {
      if (!existsSync(dir)) return failCode("BACKUP_NOT_FOUND");
      return { dir, id: path.basename(dir) };
    }
    return resolveExternalBackupDir(dataDir, rawDir, "");
  }
  return failCode("BACKUP_ID_INVALID");
}

function summarizeManifestFromDir(
  orchestrator: ReturnType<typeof createBackupOrchestrator>,
  dir: string,
  withVerify: boolean,
): W3BackupSummary | null {
  try {
    const manifestPath = path.join(dir, "manifest.json");
    const raw = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(raw) as {
      backupId: string; createdAt: string; label: string | null;
      files: Array<{ kind: string; sizeBytes: number }>;
      databases: Record<string, unknown>;
    };
    const sizes = { control: 0, memory: 0, corpus: 0 };
    for (const file of manifest.files) {
      if (file.kind === "control" || file.kind === "memory" || file.kind === "corpus") {
        sizes[file.kind] = file.sizeBytes;
      }
    }
    let verified: boolean | null = null;
    let mismatches: string[] = [];
    let warnings: string[] = [];
    if (withVerify) {
      try {
        const v = orchestrator.service.verifyBackup(dir);
        verified = v.ok;
        mismatches = v.mismatches;
        warnings = [...(v.warnings ?? [])];
      } catch {
        verified = false;
        mismatches = ["verify_threw"];
      }
    }
    return {
      backupId: manifest.backupId,
      createdAt: manifest.createdAt,
      label: manifest.label ?? null,
      fileCount: manifest.files.length,
      totalBytes: sumFileBytes(manifest.files),
      databaseSizes: sizes,
      manifestSha256: digestFile(manifestPath),
      verified,
      mismatches,
      warnings,
    };
  } catch {
    return null;
  }
}

function listBackups(deps: W3StorageRouterDeps, withVerify: boolean): W3BackupSummary[] {
  const orchestrator = createBackupOrchestrator({ dataDir: deps.dataDir, controlDb: deps.controlDb });
  const manifests = orchestrator.listBackups();
  const out: W3BackupSummary[] = [];
  for (const manifest of manifests.slice(0, 50)) {
    const summary = summarizeManifestFromDir(orchestrator, path.join(deps.dataDir, "backups", manifest.backupId), withVerify);
    if (summary) out.push(summary);
  }
  return out;
}

async function runBackup(deps: W3StorageRouterDeps, grid: W3StorageGrid, body: Record<string, unknown>): Promise<W3StorageRouterResponse> {
  const orchestrator = createBackupOrchestrator({ dataDir: deps.dataDir, controlDb: deps.controlDb });
  const rawDest = readString(body, "destDir", "dest_dir").trim();
  let destDir: string | undefined;
  if (rawDest) {
    if (!path.isAbsolute(rawDest)) return failCode("INVALID_DEST_DIR");
    const resolved = path.resolve(rawDest);
    if (isPathInside(deps.dataDir, resolved)) return failCode("INVALID_DEST_DIR");
    destDir = resolved;
  } else {
    destDir = path.join(deps.dataDir, "backups");
  }
  const started = Date.now();
  try {
    const result = await orchestrator.runBackup({
      actor: grid.actor,
      onBehalfOf: grid.onBehalfOf,
      delegationRef: grid.delegationRef,
      recordedBy: grid.recordedBy,
      ...(typeof body.label === "string" && body.label.trim() ? { label: body.label.trim() } : {}),
      destDir,
    });
    const manifest = result.manifest;
    const excludedPrivateCount = manifest.excludedPrivateAssets?.length ?? 0;
    const warnings = [...(result.warnings ?? [])];
    if (excludedPrivateCount > 0) {
      const message = excludedPrivateAssetsWarning(excludedPrivateCount);
      if (!warnings.includes(message)) warnings.push(message);
    }
    return ok({
      ok: true,
      backupId: result.backupId,
      backupDir: result.backupDir,
      manifestSha256: result.manifestSha256,
      createdAt: manifest.createdAt,
      durationMs: Date.now() - started,
      fileCount: manifest.files.length,
      totalBytes: sumFileBytes(manifest.files),
      databaseSizes: {
        control: manifest.files.find((f) => f.kind === "control")?.sizeBytes ?? 0,
        memory: manifest.files.find((f) => f.kind === "memory")?.sizeBytes ?? 0,
        corpus: manifest.files.find((f) => f.kind === "corpus")?.sizeBytes ?? 0,
      },
      warnings,
      excludedPrivateCount,
      manifest,
    });
  } catch (err) {
    if (err instanceof BackupRestoreError) {
      const spec = ERROR_SPECS[err.code];
      if (spec) return fail(spec.status, err.code, spec.message);
      return fail(500, err.code, err.message);
    }
    return fail(500, "W3_STORAGE_INTERNAL", "备份服务暂时不可用，请稍后重试");
  }
}

function decorateCriteria(criteria: ReadonlyArray<{ criterion: number; ok: boolean; detailZh: string }>): W3DrillCriterion[] {
  return criteria.map((c) => ({
    criterion: c.criterion,
    label: CRITERIA_LABELS[c.criterion] ?? `判据 ${c.criterion}`,
    status: c.ok ? "pass" : "fail",
    ok: c.ok === true,
    detailZh: c.detailZh ?? "",
  }));
}

export function safeCleanupDrillSandbox(sandboxRoot: string, targetDir: string, expectedDrillId: string): boolean {
  try {
    if (!/^drill-\d+-[a-f0-9]{8}$/.test(expectedDrillId)) return false;
    if (path.basename(targetDir) !== expectedDrillId) return false;
    if (path.dirname(path.resolve(targetDir)) !== path.resolve(sandboxRoot)) return false;
    if (!existsSync(targetDir)) return false;
    if (lstatSync(targetDir).isSymbolicLink()) return false;
    const realRoot = realpathSync(sandboxRoot);
    const realTarget = realpathSync(targetDir);
    const rel = path.relative(realRoot, realTarget);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return false;
    rmSync(targetDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

async function runRestoreDrill(deps: W3StorageRouterDeps, body: Record<string, unknown>): Promise<W3StorageRouterResponse> {
  const resolved = resolveBackupDir(deps.dataDir, body);
  if ("status" in resolved) return resolved;
  const backupDir = resolved.dir;
  const backupId = resolved.id;
  const sandboxRoot = path.join(deps.dataDir, "backup-sandboxes");
  const drillId = `drill-${Date.now()}-${randomBytes(4).toString("hex")}`;
  const targetDir = path.join(sandboxRoot, drillId);
  const started = Date.now();
  try {
    mkdirSync(sandboxRoot, { recursive: true });
  } catch {
    return fail(500, "W3_STORAGE_INTERNAL", "无法创建隔离演练目录");
  }
  try {
    const service = createBackupOrchestrator({ dataDir: deps.dataDir, controlDb: deps.controlDb });
    const result = await service.service.restoreToSandbox(backupDir, targetDir, {
      replayMigrations: deps.replayForTest ?? replayMigrations,
    });
    const criteria = decorateCriteria(result.criteria ?? []);
    const allOk = result.ok === true && criteria.length === 3 && criteria.every((c) => c.ok === true);
    const sandboxCleaned = safeCleanupDrillSandbox(sandboxRoot, targetDir, drillId);
    const record: W3DrillRecord = {
      drillId,
      backupId,
      at: nowIso(deps.now ?? (() => new Date())),
      ok: allOk,
      code: result.code ?? null,
      replayed: result.replayed === true,
      durationMs: Date.now() - started,
      criteria,
      mismatches: result.mismatches ?? [],
      warnings: result.warnings ?? [],
      sandboxCleaned,
    };
    const ledgerSaved = appendDrillLedger(deps.dataDir, record);
    const warnings = ledgerSaved ? record.warnings : [...record.warnings, DRILL_LEDGER_NOT_PERSISTED];
    return ok({
      ...record,
      warnings,
      ledgerPersisted: ledgerSaved,
      checks: result.checks ?? [],
      sandboxDir: targetDir,
    });
  } catch {
    try {
      safeCleanupDrillSandbox(sandboxRoot, targetDir, drillId);
    } catch {
      /* ignore cleanup error */
    }
    return fail(500, "RESTORE_FAILED", "恢复演练失败");
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// 3) 全能力三层开关（复用 w24-capabilities 同一能力目录 + sf_capability_catalog）
// ────────────────────────────────────────────────────────────────────────────────

interface CapabilityItemView {
  readonly capabilityId: string;
  readonly toolName: string;
  readonly nameZh: string;
  readonly purposeZh: string;
  readonly riskLevel: string;
  readonly riskReasonZh: string;
  readonly enabled: boolean;
  readonly defaultPolicy: string;
  readonly activeRuleId: string | null;
  readonly activeEffect: string | null;
}

interface CapabilityRuleView {
  readonly ruleId: string;
  readonly capabilityPattern: string;
  readonly effect: string;
  readonly priority: number;
  readonly requireTicket: boolean;
  readonly scopeFilter: readonly string[];
  readonly enabled: boolean;
}

function readLiveCatalog(deps: W3StorageRouterDeps): ReturnType<typeof buildCapabilityCatalog> | null {
  if (!deps.listToolSchemas) return null;
  try {
    const schemas = deps.listToolSchemas();
    return buildCapabilityCatalog(schemas as never, nowIso(deps.now ?? (() => new Date())));
  } catch {
    return null;
  }
}

function toRuleView(rule: AuthoredRule): CapabilityRuleView {
  return {
    ruleId: rule.ruleId,
    capabilityPattern: rule.capabilityPattern,
    effect: rule.effect,
    priority: rule.priority,
    requireTicket: rule.requireTicket === true,
    scopeFilter: rule.scopeFilter ?? [],
    enabled: rule.enabled === true,
  };
}

function ruleMatches(rule: CapabilityRuleView, capabilityId: string): boolean {
  if (rule.capabilityPattern.endsWith(".*")) {
    const prefix = rule.capabilityPattern.slice(0, -2);
    return prefix.length > 0 && (capabilityId === prefix || capabilityId.startsWith(`${prefix}.`));
  }
  return rule.capabilityPattern === capabilityId;
}

function activeRuleFor(rules: readonly CapabilityRuleView[], capabilityId: string): CapabilityRuleView | null {
  const sorted = [...rules].sort((a, b) => b.priority - a.priority || a.ruleId.localeCompare(b.ruleId));
  return sorted.find((r) => ruleMatches(r, capabilityId)) ?? null;
}

function readCatalogEnabled(deps: W3StorageRouterDeps, capabilityId: string): boolean | null {
  try {
    const row = deps.controlDb.prepare("SELECT enabled FROM sf_capability_catalog WHERE capability_id=?").get(capabilityId) as
      | { enabled?: number }
      | undefined;
    return row ? Number(row.enabled) === 1 : null;
  } catch {
    return null;
  }
}

function buildCapabilityLayers(deps: W3StorageRouterDeps): W3StorageRouterResponse {
  const view = readLiveCatalog(deps);
  if (!view) {
    return fail(503, "RUNTIME_UNAVAILABLE", "能力目录暂不可用（宿主工具注册表未连接）");
  }
  const store = new CapabilityCatalogStore(deps.controlDb);
  let rules: CapabilityRuleView[] = [];
  try {
    rules = store.getRules().map(toRuleView);
  } catch {
    rules = [];
  }
  const items: CapabilityItemView[] = view.items.map((item) => {
    const enabled = readCatalogEnabled(deps, item.capabilityId);
    const active = activeRuleFor(rules, item.capabilityId);
    return {
      capabilityId: item.capabilityId,
      toolName: item.toolName,
      nameZh: item.nameZh,
      purposeZh: item.purposeZh,
      riskLevel: item.riskLevel,
      riskReasonZh: item.riskReasonZh,
      enabled: enabled === null ? true : enabled,
      defaultPolicy: item.riskLevel === "L2" ? "require_approval" : "deny",
      activeRuleId: active?.ruleId ?? null,
      activeEffect: active?.effect ?? null,
    };
  });
  const count = (level: string) => items.filter((i) => i.riskLevel === level).length;
  return ok({
    generatedAt: view.generatedAt,
    counts: { total: items.length, L0: count("L0"), L1: count("L1"), L2: count("L2") },
    layers: {
      L0: { label: "L0 只读能力 · 快速开关", items: items.filter((i) => i.riskLevel === "L0") },
      L1: { label: "L1 可写能力 · AI 帮配", items: items.filter((i) => i.riskLevel === "L1") },
      L2: { label: "L2 危险/外部执行 · 人工确认矩阵", items: items.filter((i) => i.riskLevel === "L2") },
    },
    rules,
    discoveredCount: view.discoveredCount,
    filteredCount: view.filteredCount,
  });
}

function findLiveItem(deps: W3StorageRouterDeps, capabilityId: string) {
  const view = readLiveCatalog(deps);
  return view?.items.find((i) => i.capabilityId === capabilityId || i.toolName === capabilityId) ?? null;
}

function ensureCatalogRow(deps: W3StorageRouterDeps, capabilityId: string): boolean {
  const existing = readCatalogEnabled(deps, capabilityId);
  if (existing !== null) return true;
  const item = findLiveItem(deps, capabilityId);
  if (!item) return false;
  const sideEffect = item.riskLevel === "L0" ? "none" : item.riskLevel === "L1" ? "local_reversible" : "external_irreversible";
  const descriptor = {
    id: item.capabilityId,
    source: "builtin_tool",
    title: item.nameZh,
    description: item.purposeZh,
    riskLevel: item.riskLevel,
    sideEffect,
    defaultPolicy: item.riskLevel === "L2" ? "require_approval" : "deny",
    requiredScopes: [],
    enabled: true,
  };
  const now = nowIso(deps.now ?? (() => new Date()));
  try {
    const hash = sha256Json(descriptor);
    deps.controlDb
      .prepare(
        `INSERT INTO sf_capability_catalog
          (capability_id,source,title,description,risk_level,side_effect,input_schema_json,default_policy,
           required_scopes_json,enabled,content_hash,first_seen_at,last_seen_at,updated_at)
         VALUES (?,?,?,?,?,?,NULL,?,?,1,?,?,?,?)
         ON CONFLICT(capability_id) DO NOTHING`,
      )
      .run(
        descriptor.id,
        descriptor.source,
        descriptor.title,
        descriptor.description,
        descriptor.riskLevel,
        descriptor.sideEffect,
        descriptor.defaultPolicy,
        JSON.stringify(descriptor.requiredScopes),
        hash,
        now,
        now,
        now,
      );
    return true;
  } catch {
    return false;
  }
}

function toggleCapability(deps: W3StorageRouterDeps, capabilityIdRaw: string, enabled: unknown): W3StorageRouterResponse {
  const capabilityId = capabilityIdRaw.trim();
  if (!capabilityId || typeof enabled !== "boolean") return failCode("CAPABILITY_BAD_REQUEST");
  if (!ensureCatalogRow(deps, capabilityId)) return failCode("CAPABILITY_NOT_FOUND");
  try {
    const changed = deps.controlDb
      .prepare("UPDATE sf_capability_catalog SET enabled=?, updated_at=? WHERE capability_id=?")
      .run(enabled ? 1 : 0, nowIso(deps.now ?? (() => new Date())), capabilityId);
    if (Number(changed.changes) < 1) return failCode("CAPABILITY_NOT_FOUND");
    return ok({ capabilityId, enabled, changed: Number(changed.changes) });
  } catch {
    return failCode("CAPABILITY_WRITE_FAILED");
  }
}

class RuleIdExistsSentinel extends Error {}

function savePolicyRule(deps: W3StorageRouterDeps, grid: W3StorageGrid, body: Record<string, unknown>): W3StorageRouterResponse {
  const capabilityId = readString(body, "capabilityId", "capability_id").trim();
  const effect = readString(body, "effect");
  if (!capabilityId || !isPolicyEffect(effect)) return failCode("CAPABILITY_BAD_REQUEST");
  if (!ensureCatalogRow(deps, capabilityId)) return failCode("CAPABILITY_NOT_FOUND");
  const store = new CapabilityCatalogStore(deps.controlDb);
  const ruleId = readString(body, "ruleId", "rule_id").trim() || `w3-${Date.now()}-${randomBytes(3).toString("hex")}`;
  const priority = Number.isInteger(body.priority) ? Number(body.priority) : 100;
  const requireTicket = body.requireTicket === true || body.require_ticket === true;
  const scopeFilter = Array.isArray(body.scopeFilter) ? body.scopeFilter.map(String) : [];
  const ts = nowIso(deps.now ?? (() => new Date()));
  const rule: AuthoredRule = {
    ruleId,
    capabilityPattern: capabilityId,
    effect: effect as "allow" | "deny" | "require_approval",
    priority,
    scopeFilter,
    requireTicket,
    enabled: true,
    actor: grid.actor,
    onBehalfOf: grid.onBehalfOf,
    recordedBy: grid.recordedBy,
    delegationRef: grid.delegationRef,
  };
  try {
    const outcome = inImmediateTx(deps.controlDb, (): "saved" | "exists" => {
      // Check the whole table (including disabled historical rows): the primary key is global,
      // so a colliding ruleId must be rejected BEFORE any active rule is disabled.
      const clash = deps.controlDb.prepare("SELECT 1 AS hit FROM sf_capability_policy_rules WHERE rule_id = ? LIMIT 1").get(ruleId);
      if (clash) return "exists";
      const existing = store.getRules().filter((r) => r.capabilityPattern === capabilityId);
      for (const old of existing) store.disableRule(old.ruleId, ts);
      if (!store.addRule(rule, ts)) throw new RuleIdExistsSentinel();
      return "saved";
    });
    if (outcome === "exists") return fail(409, "RULE_EXISTS", "规则编号已存在");
    return ok({ ruleId, capabilityId, effect, priority, requireTicket, scopeFilter, saved: true });
  } catch (err) {
    if (err instanceof RuleIdExistsSentinel) return fail(409, "RULE_EXISTS", "规则编号已存在");
    return failCode("CAPABILITY_WRITE_FAILED");
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// 4) K9 设备与执行器探测
// ────────────────────────────────────────────────────────────────────────────────

const environmentProbeCache = new Map<string, LocalRuntimeProbeResult>();

function runtimeCatalog(deps: W3StorageRouterDeps): RuntimeCatalogService {
  const probe = createRuntimeProbeAdapter({
    db: deps.controlDb,
    ...(deps.probeExecutor ? { probeExecutor: deps.probeExecutor } : {}),
    localModels: async () => [],
  });
  return new RuntimeCatalogService(deps.controlDb, { probe });
}

function runtimeState(deps: W3StorageRouterDeps): W3StorageRouterResponse {
  try {
    const catalog = runtimeCatalog(deps);
    const nodes = catalog.listNodes();
    let probeRuns: unknown[] = [];
    try { probeRuns = catalog.listProbeRuns(20); } catch { probeRuns = []; }
    return ok({
      nodes,
      models: catalog.listModels(),
      probeRuns,
      environment: environmentProbeCache.get(deps.dataDir) ?? null,
      executors: deps.listExecutors ? deps.listExecutors() : [],
    });
  } catch {
    return failCode("RUNTIME_UNAVAILABLE");
  }
}

async function runtimeProbe(deps: W3StorageRouterDeps, grid: W3StorageGrid, body: Record<string, unknown>): Promise<W3StorageRouterResponse> {
  try {
    const catalog = runtimeCatalog(deps);
    const scope = typeof body.scope === "string" ? body.scope : "all";
    try {
      if (catalog.listNodes().length === 0) catalog.ensureLocalNode("本机");
    } catch { /* registration failure is reported by probe errors below */ }
    if (scope === "single_node") {
      const nodeId = readString(body, "nodeId", "node_id").trim();
      if (!nodeId) return failCode("RUNTIME_BAD_REQUEST");
      return ok(await catalog.probeSingleNode(nodeId, grid.actor));
    }
    if (scope === "single_model") {
      const nodeId = readString(body, "nodeId", "node_id").trim();
      const modelKey = readString(body, "modelKey", "model_key").trim();
      if (!nodeId || !modelKey) return failCode("RUNTIME_BAD_REQUEST");
      return ok(await catalog.probeSingleModel(nodeId, modelKey, grid.actor));
    }
    if (scope !== "all") return failCode("RUNTIME_BAD_REQUEST");
    return ok(await catalog.probeAll(grid.actor));
  } catch {
    return failCode("RUNTIME_UNAVAILABLE");
  }
}

async function runtimeEnvironmentProbe(deps: W3StorageRouterDeps): Promise<W3StorageRouterResponse> {
  try {
    const result = await probeLocalRuntime({ now: deps.now ?? (() => new Date()) });
    environmentProbeCache.set(deps.dataDir, result);
    return ok(result);
  } catch {
    return failCode("RUNTIME_UNAVAILABLE");
  }
}

// ────────────────────────────────────────────────────────────────────────────────
// Router
// ────────────────────────────────────────────────────────────────────────────────

export function createW3StorageRouter(deps: W3StorageRouterDeps): (req: W3StorageRouterRequest) => Promise<W3StorageRouterResponse> {
  return async (req: W3StorageRouterRequest): Promise<W3StorageRouterResponse> => {
    try {
      if (req.isOwner !== true) return failCode("OWNER_REQUIRED");
      const method = (req.method ?? "GET").toUpperCase();
      const rawPathWithQuery = req.path ?? "/";
      const qIndex = rawPathWithQuery.indexOf("?");
      const rawPath = (qIndex >= 0 ? rawPathWithQuery.slice(0, qIndex) : rawPathWithQuery).replace(/\/+$/, "") || "/";
      const pathname = rawPath === W3_STORAGE_SUBPATH
        ? "/"
        : rawPath.startsWith(`${W3_STORAGE_SUBPATH}/`) ? rawPath.slice(W3_STORAGE_SUBPATH.length) : rawPath;
      const query = new URLSearchParams(req.query ?? undefined);
      if (qIndex >= 0) {
        for (const [key, value] of new URLSearchParams(rawPathWithQuery.slice(qIndex + 1))) query.set(key, value);
      }
      const body = asRecord(req.body);

      if (method === "GET" && (pathname === "/overview" || pathname === "/usage" || pathname === "/storage-overview")) {
        return ok(buildOverview(deps));
      }
      if (method === "GET" && pathname === "/backup/list") {
        const verify = query.get("verify") === "1" || query.get("verify") === "true";
        const backups = listBackups(deps, verify);
        return ok({ root: path.join(deps.dataDir, "backups"), count: backups.length, backups });
      }
      if (method === "POST" && pathname === "/backup/run") return await runBackup(deps, req.grid, body);
      if (method === "POST" && pathname === "/backup/verify") {
        const resolved = resolveBackupDir(deps.dataDir, body);
        if ("status" in resolved) return resolved;
        try {
          const orchestrator = createBackupOrchestrator({ dataDir: deps.dataDir, controlDb: deps.controlDb });
          const v = orchestrator.service.verifyBackup(resolved.dir);
          return ok({
            ok: v.ok,
            backupId: resolved.id,
            verified: v.ok,
            mismatches: v.mismatches ?? [],
            warnings: v.warnings ?? [],
            manifestSummary: summarizeManifestFromDir(orchestrator, resolved.dir, false),
          });
        } catch {
          return failCode("VERIFY_FAILED");
        }
      }
      if (method === "POST" && pathname === "/backup/restore-drill") return await runRestoreDrill(deps, body);
      if (method === "GET" && pathname === "/backup/drills") {
        return ok({ records: readDrillLedger(deps.dataDir).slice(0, 30) });
      }
      if (method === "GET" && pathname === "/capabilities/layers") return buildCapabilityLayers(deps);
      if (method === "POST" && pathname === "/capabilities/toggle") {
        return toggleCapability(deps, readString(body, "capabilityId", "capability_id"), body.enabled);
      }
      if (method === "POST" && pathname === "/capabilities/batch-toggle") {
        const ids = Array.isArray(body.capabilityIds) ? body.capabilityIds.map(String) : [];
        const enabled = body.enabled;
        if (ids.length === 0 || typeof enabled !== "boolean") return failCode("CAPABILITY_BAD_REQUEST");
        let updated = 0;
        const failed: string[] = [];
        for (const id of ids) {
          const r = toggleCapability(deps, id, enabled);
          if (r.body.ok) updated += 1;
          else failed.push(id);
        }
        return ok({ enabled, updated, total: ids.length, failed });
      }
      if (method === "POST" && pathname === "/capabilities/policy-rule") return savePolicyRule(deps, req.grid, body);
      if (method === "GET" && pathname === "/runtime/state") return runtimeState(deps);
      if (method === "POST" && pathname === "/runtime/probe") return await runtimeProbe(deps, req.grid, body);
      if (method === "POST" && pathname === "/runtime/environment/probe") return await runtimeEnvironmentProbe(deps);
      return failCode("NOT_FOUND");
    } catch {
      return fail(500, "W3_STORAGE_INTERNAL", "存储服务暂时不可用，请稍后重试");
    }
  };
}

export function w3StorageTail(subpath: string): string | null {
  const text = typeof subpath === "string" ? subpath : "";
  if (text === W3_STORAGE_SUBPATH) return "/";
  if (text.startsWith(`${W3_STORAGE_SUBPATH}/`)) return text.slice(W3_STORAGE_SUBPATH.length);
  return null;
}

/**
 * RouteContext adapter for panel-routes DOMAIN_ROUTES. Non-`/w3/storage` paths return false
 * immediately (never swallows neighbouring routes). Every matched route re-checks owner.
 */
export async function tryHandleW3StorageRoutes(rctx: RouteContext): Promise<boolean> {
  const tail = w3StorageTail(typeof rctx.subpath === "string" ? rctx.subpath : "");
  if (tail === null) return false;
  if (!rctx.requireOwner()) return true;

  const method = (rctx.method || "GET").toUpperCase();
  let body: Record<string, unknown> = {};
  if (method !== "GET" && method !== "HEAD") {
    const parsed = await rctx.readJsonBodyOrReply();
    if (!parsed) return true;
    body = parsed.body;
  }
  // Owner gate above is the only verified identity. Never trust body.actor for the
  // execution actor: bind the grid to the verified human owner subject.
  const attribution = rctx.panelAttribution(rctx.isOwner, "human:owner").attribution ?? {};
  const grid: W3StorageGrid = {
    actor: "human:owner",
    onBehalfOf: attribution.onBehalfOf ?? "human:owner",
    recordedBy: attribution.recordedBy ?? "panel:http",
    delegationRef: attribution.delegationRef ?? "human_gate:owner_panel",
  };

  const controlDb = rctx.deps.controlDb;
  const dataDir = rctx.deps.dataDir;
  if (!controlDb || !dataDir) {
    rctx.sendJson(503, false, null, { code: "W3_STORAGE_UNAVAILABLE", message: "存储服务未就绪（缺少控制库或数据目录）" });
    return true;
  }
  const toolsSvc = safeService<DshToolsServiceLike>(rctx.deps.ctx, "tools");
  let vaultRoot: string | null = null;
  try {
    if (typeof rctx.deps.engine?.getStorageLocations === "function") {
      const loc = rctx.deps.engine.getStorageLocations();
      if (loc.ok) vaultRoot = loc.data.vaultRoot ?? null;
    }
  } catch {
    vaultRoot = null;
  }
  const deps: W3StorageRouterDeps = {
    controlDb,
    dataDir,
    vaultRoot,
    listToolSchemas: () => {
      try {
        if (!toolsSvc || typeof toolsSvc.getAll !== "function") return [];
        const raw = toolsSvc.getAll();
        return Array.isArray(raw) ? (raw as unknown as Record<string, unknown>[]) : [];
      } catch {
        return [];
      }
    },
    ...(rctx.deps.executorRunner?.probeReadOnly
      ? { probeExecutor: (id: string) => rctx.deps.executorRunner!.probeReadOnly(id) }
      : {}),
    listExecutors: () => {
      try {
        const res = rctx.deps.engine.listExecutors();
        return res.ok ? (res.data as unknown as Record<string, unknown>[]) : [];
      } catch {
        return [];
      }
    },
  };
  const router = createW3StorageRouter(deps);
  const response = await router({
    method,
    path: tail,
    query: rctx.sp ?? new URLSearchParams(),
    body,
    isOwner: rctx.isOwner,
    grid,
  });
  rctx.sendJson(response.status, response.body.ok, response.body.data, response.body.error);
  return true;
}

/** House-style aliases for PM wiring. */
export const handleW3StorageRoutes = tryHandleW3StorageRoutes;
export const createW3StorageRouteHandler = tryHandleW3StorageRoutes;
