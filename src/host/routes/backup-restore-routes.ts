/**
 * K3 / WP1 存储备份恢复与外部路径纳管的纯函数路由。
 *
 * 前缀：/superfish/api/v3/storage
 *   GET  /roots                         列出已登记的外部根目录
 *   POST /roots | /roots/register       登记外部根目录
 *   POST /roots/set-enabled             启用 / 停用外部根目录
 *   POST /paths/resolve                 在已登记根目录内解析相对路径
 *   POST /backups | /backups/create     创建三库一致性快照备份
 *   POST /backups/verify                校验备份清单与快照
 *   POST /backups/restore-sandbox       隔离沙箱恢复演练（目标目录须在 backup 根或 allowRoots 内）
 *   POST /backups/prune                 过期备份轮转清理
 *
 * 所有路由都要求 isOwner === true（非所有者 403）。统一 {ok, data, error} 信封；
 * 已知错误码映射 400/403/409 的固定中文文案，未知异常一律 500 固定文案且不回显 err.message。
 */
import * as path from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { replayMigrations } from "../../app/storage/restore-verification.ts";
import { BackupRestoreError, type BackupRestoreService, type BackupSource } from "../../storage/backup-restore-service.ts";
import { PathGovernanceError, type PathGovernanceService, isPathWithinRoot } from "../../storage/path-governance-service.ts";

export const BACKUP_RESTORE_ROUTE_PREFIX = "/superfish/api/v3/storage";

export interface BackupRestoreRouteRequest {
  readonly method: string;
  readonly path: string;
  readonly body?: Record<string, unknown>;
  readonly isOwner?: boolean;
}

export interface BackupRestoreEnvelope<T = unknown> {
  readonly ok: boolean;
  readonly data: T | null;
  readonly error: { readonly code: string; readonly message: string } | null;
}

export interface BackupRestoreRouteResponse {
  readonly status: number;
  readonly body: BackupRestoreEnvelope;
}

export type BackupRestoreRouter = (request: BackupRestoreRouteRequest) => Promise<BackupRestoreRouteResponse>;

export interface BackupRestoreRouterDeps {
  readonly backups: BackupRestoreService;
  readonly paths: PathGovernanceService;
  readonly allowRoots?: string[];
}

const OWNER_REQUIRED_MESSAGE = "需要宿主所有者授权后才能操作";
const INTERNAL_ERROR_MESSAGE = "存储服务暂时不可用，请稍后重试";

const BACKUP_RESTORE_POST_SUFFIXES: ReadonlySet<string> = new Set([
  "/roots",
  "/roots/register",
  "/roots/set-enabled",
  "/paths/resolve",
  "/backups",
  "/backups/create",
  "/backups/verify",
  "/backups/restore-sandbox",
  "/backups/prune",
]);

interface ErrorSpec {
  readonly status: number;
  readonly message: string;
}

/**
 * 已知错误码 -> HTTP 状态 + 固定中文文案。不在表里的一律走通用 500，绝不把原始 message
 * 或其中的路径回显给调用方。
 */
export const BACKUP_RESTORE_ERROR_SPECS: Readonly<Record<string, ErrorSpec>> = {
  BAD_REQUEST: { status: 400, message: "请求参数不完整" },
  OWNER_REQUIRED: { status: 403, message: OWNER_REQUIRED_MESSAGE },
  FOUR_GRID_REQUIRED: { status: 400, message: "授权信息不完整，拒绝创建备份" },
  INVALID_DEST_DIR: { status: 400, message: "备份目标目录无效" },
  INVALID_SOURCES: { status: 400, message: "备份来源清单无效" },
  INVALID_SOURCE_PATH: { status: 400, message: "备份来源路径无效" },
  UNSAFE_ASSET: { status: 409, message: "备份中含敏感文件或不支持的文件名，请先检查" },
  SOURCE_MISSING: { status: 400, message: "备份来源不存在" },
  SNAPSHOT_FAILED: { status: 500, message: "生成数据库快照失败" },
  INTEGRITY_CHECK_FAILED: { status: 409, message: "快照完整性检查未通过" },
  SELF_VERIFY_FAILED: { status: 500, message: "备份自校验未通过" },
  LEDGER_WRITE_FAILED: { status: 500, message: "备份记录写入失败" },
  INVALID_KEEP_LAST: { status: 400, message: "保留数量无效" },
  VERIFY_FAILED: { status: 409, message: "备份校验未通过" },
  TARGET_DIR_NOT_EMPTY: { status: 409, message: "目标目录非空，拒绝恢复" },
  TARGET_DIR_FORBIDDEN: { status: 403, message: "目标目录不在允许的备份根目录内" },
  RESTORE_FAILED: { status: 500, message: "恢复演练失败" },
  ROOT_DISABLED: { status: 403, message: "根目录不存在或已停用" },
  ROOT_READ_ONLY: { status: 403, message: "该根目录为只读，拒绝写入" },
  ROOT_PROTECTED: { status: 403, message: "该目录为系统关键目录或生产数据目录，禁止登记" },
  ROOT_ID_CONFLICT: { status: 409, message: "根目录标识已被占用" },
  INVALID_ROOT: { status: 400, message: "外部根目录参数无效" },
  INVALID_PATH: { status: 400, message: "相对路径无效" },
  PATH_ESCAPE: { status: 403, message: "路径超出根目录范围" },
  SYMLINK_ESCAPE: { status: 403, message: "路径经链接解析后超出根目录范围" },
  PATH_NOT_FOUND: { status: 400, message: "目标路径不存在" },
};

function okEnvelope(data: unknown): BackupRestoreRouteResponse {
  return { status: 200, body: { ok: true, data, error: null } };
}

function errorEnvelope(status: number, code: string, message: string, data: unknown = null): BackupRestoreRouteResponse {
  return { status, body: { ok: false, data, error: { code, message } } };
}

function failFromCode(code: string, data: unknown = null): BackupRestoreRouteResponse {
  const spec = BACKUP_RESTORE_ERROR_SPECS[code];
  if (spec) return errorEnvelope(spec.status, code, spec.message, data);
  return errorEnvelope(500, "INTERNAL_ERROR", INTERNAL_ERROR_MESSAGE);
}

function mapThrown(err: unknown): BackupRestoreRouteResponse {
  if (err instanceof BackupRestoreError || err instanceof PathGovernanceError) {
    const spec = BACKUP_RESTORE_ERROR_SPECS[err.code];
    if (spec) return errorEnvelope(spec.status, err.code, spec.message);
  }
  return errorEnvelope(500, "INTERNAL_ERROR", INTERNAL_ERROR_MESSAGE);
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function readString(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string") return value;
  }
  return "";
}

function readBoolean(record: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "boolean") return value;
  }
  return undefined;
}

function splitPath(pathWithQuery: string): { pathname: string; query: URLSearchParams } {
  const q = pathWithQuery.indexOf("?");
  const raw = q >= 0 ? pathWithQuery.slice(0, q) : pathWithQuery;
  const pathname = raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  return { pathname, query: new URLSearchParams(q >= 0 ? pathWithQuery.slice(q + 1) : "") };
}

function targetDirAllowedByRegistry(
  paths: PathGovernanceService,
  targetDir: string,
): boolean {
  const roots = paths.listRoots("backup");
  for (const root of roots) {
    if (!root.enabled) continue;
    const relative = path.relative(root.canonicalPath, path.resolve(targetDir));
    const probe = relative.length === 0 ? "." : relative;
    const resolved = paths.resolveWithinRoot(root.rootId, probe, { intent: "write", mustExist: false });
    if (resolved.ok) return true;
  }
  return false;
}

function targetDirAllowedByAllowRoots(allowRoots: readonly string[], targetDir: string): boolean {
  const target = path.resolve(targetDir);
  for (const root of allowRoots) {
    if (!isPathWithinRoot(root, target) || !existsSync(root)) continue;
    let parent = target;
    while (!existsSync(parent) && parent !== path.dirname(parent)) parent = path.dirname(parent);
    if (isPathWithinRoot(realpathSync(root), realpathSync(parent))) return true;
  }
  return false;
}

export function createBackupRestoreRouter(deps: BackupRestoreRouterDeps): BackupRestoreRouter {
  const allowRoots = (deps.allowRoots ?? []).filter((entry) => typeof entry === "string" && entry.length > 0);

  return async (request: BackupRestoreRouteRequest): Promise<BackupRestoreRouteResponse> => {
    try {
      const method = (request.method ?? "").toUpperCase();
      const { pathname, query } = splitPath(request.path ?? "");
      const body = asRecord(request.body);

      if (request.isOwner !== true) {
        return errorEnvelope(403, "OWNER_REQUIRED", OWNER_REQUIRED_MESSAGE);
      }
      if (!pathname.startsWith(BACKUP_RESTORE_ROUTE_PREFIX)) {
        return errorEnvelope(404, "NOT_FOUND", "接口不存在");
      }
      const suffix = pathname.slice(BACKUP_RESTORE_ROUTE_PREFIX.length) || "/";

      if (method === "GET" && suffix === "/roots") {
        const purpose = query.get("purpose") ?? undefined;
        return okEnvelope({ roots: deps.paths.listRoots(purpose) });
      }

      if (method !== "POST") {
        if (!BACKUP_RESTORE_POST_SUFFIXES.has(suffix)) return errorEnvelope(404, "NOT_FOUND", "接口不存在");
        return errorEnvelope(405, "METHOD_NOT_ALLOWED", "请求方法不受支持");
      }

      if (suffix === "/roots" || suffix === "/roots/register") {
        const record = deps.paths.registerRoot({
          rootId: readString(body, "rootId", "root_id"),
          path: readString(body, "path"),
          label: readString(body, "label"),
          purpose: readString(body, "purpose"),
          readOnly: readBoolean(body, "readOnly", "read_only") ?? false,
          actor: readString(body, "actor", "createdBy", "created_by"),
        });
        return okEnvelope(record);
      }

      if (suffix === "/roots/set-enabled") {
        const rootId = readString(body, "rootId", "root_id");
        const enabled = readBoolean(body, "enabled");
        if (!rootId || enabled === undefined) return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        const changed = deps.paths.setRootEnabled(rootId, enabled);
        return okEnvelope({ rootId, enabled, changed });
      }

      if (suffix === "/paths/resolve") {
        const rootId = readString(body, "rootId", "root_id");
        const relativePath = readString(body, "relativePath", "relative_path");
        if (!rootId || typeof body.relativePath !== "string" && typeof body.relative_path !== "string") {
          return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        }
        const intentValue = readString(body, "intent");
        const result = deps.paths.resolveWithinRoot(rootId, relativePath, {
          intent: intentValue === "write" ? "write" : "read",
          mustExist: readBoolean(body, "mustExist", "must_exist") === true,
        });
        if (result.ok) return okEnvelope(result);
        return failFromCode(result.code ?? "INTERNAL_ERROR", result);
      }

      if (suffix === "/backups" || suffix === "/backups/create") {
        const rawSources = body.sources;
        if (rawSources !== undefined && (!Array.isArray(rawSources) || rawSources.length === 0)) {
          return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        }
        const sources: BackupSource[] = [];
        for (const item of rawSources ?? []) {
          const source = asRecord(item);
          if (typeof source.kind !== "string" || typeof source.path !== "string") {
            return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
          }
          sources.push({ kind: source.kind as BackupSource["kind"], path: source.path });
        }
        const result = await deps.backups.createBackup({
          sources: rawSources === undefined ? undefined : sources,
          destDir: readString(body, "destDir", "dest_dir") || undefined,
          label: typeof body.label === "string" ? body.label : undefined,
          actor: readString(body, "actor"),
          onBehalfOf: readString(body, "onBehalfOf", "on_behalf_of"),
          delegationRef: readString(body, "delegationRef", "delegation_ref"),
          recordedBy: readString(body, "recordedBy", "recorded_by") || undefined,
        });
        return okEnvelope(result);
      }

      if (suffix === "/backups/verify") {
        const backupDir = readString(body, "backupDir", "backup_dir");
        if (!backupDir) return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        const result = deps.backups.verifyBackup(backupDir);
        return okEnvelope(result);
      }

      if (suffix === "/backups/restore-sandbox") {
        const backupDir = readString(body, "backupDir", "backup_dir");
        const targetDir = readString(body, "targetDir", "target_dir");
        if (!backupDir || !targetDir) return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        const allowed = targetDirAllowedByAllowRoots(allowRoots, targetDir)
          || targetDirAllowedByRegistry(deps.paths, targetDir);
        if (!allowed) return errorEnvelope(403, "TARGET_DIR_FORBIDDEN", "目标目录不在允许的备份根目录内");
        const result = await deps.backups.restoreToSandbox(backupDir, targetDir, { replayMigrations });
        if (result.ok) return okEnvelope(result);
        return failFromCode(result.code ?? "RESTORE_FAILED", result);
      }

      if (suffix === "/backups/prune") {
        const rootDir = readString(body, "rootDir", "root_dir");
        const keepLast = body.keepLast ?? body.keep_last;
        if (!rootDir || typeof keepLast !== "number" || !Number.isInteger(keepLast)) {
          return errorEnvelope(400, "BAD_REQUEST", "请求参数不完整");
        }
        const result = deps.backups.pruneBackups(rootDir, keepLast);
        return okEnvelope(result);
      }

      return errorEnvelope(404, "NOT_FOUND", "接口不存在");
    } catch (err) {
      return mapThrown(err);
    }
  };
}
