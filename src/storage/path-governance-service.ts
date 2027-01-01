/**
 * 外部路径纳管服务（K3 / WP1）。
 *
 * 维护 control 库的 sf_external_roots 注册表（外部知识库、成果目录、外部语料、备份目标等），
 * 并在 resolveWithinRoot 里对每一次解析做两道边界校验：
 *   1. 词法层：path.resolve 后的 candidate 必须等于根或位于「根 + 分隔符」之内
 *      （Windows 用大小写无关比较，挡住 C:\data\root-evil 冒充 C:\data\root 的前缀欺骗）；
 *   2. 真实磁盘层：对已存在目标（或最近的已存在祖先目录）做真实路径解析，
 *      若目录联接/符号链接指向根外，返回 SYMLINK_ESCAPE。
 *
 * 本模块只接受注入的 SqlDatabase；不自行建表（表结构见 migration-handoff/wb-k3 的 0061 草案）。
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import * as path from "node:path";
import type { SqlDatabase } from "./sqlite-engine.ts";

export const EXTERNAL_ROOT_PURPOSES = ["vault", "artifact", "corpus_external", "backup", "other"] as const;

export type ExternalRootPurpose = (typeof EXTERNAL_ROOT_PURPOSES)[number];

export interface ExternalRootRecord {
  readonly rootId: string;
  readonly canonicalPath: string;
  readonly label: string;
  readonly purpose: ExternalRootPurpose;
  readonly readOnly: boolean;
  readonly enabled: boolean;
  readonly createdBy: string;
  readonly createdAt: string;
}

export interface RegisterRootInput {
  readonly rootId: string;
  readonly path: string;
  readonly label: string;
  readonly purpose: ExternalRootPurpose | string;
  readonly readOnly?: boolean;
  readonly actor: string;
}

export interface ResolveWithinRootOptions {
  readonly intent?: "read" | "write";
  readonly mustExist?: boolean;
}

export interface ResolveWithinRootResult {
  readonly ok: boolean;
  readonly code?: string;
  readonly resolvedPath?: string;
  readonly realPath?: string;
  readonly detail?: string;
}

export class PathGovernanceError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PathGovernanceError";
    this.code = code;
  }
}

interface ExternalRootRow {
  root_id?: unknown;
  canonical_path?: unknown;
  label?: unknown;
  purpose?: unknown;
  read_only?: unknown;
  enabled?: unknown;
  created_by?: unknown;
  created_at?: unknown;
}

function normalizeForCompare(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function stripLongPathPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) return `\\\\${value.slice(8)}`;
  if (value.startsWith("\\\\?\\")) return value.slice(4);
  return value;
}

/** 路径是否是 root 本身或其后代（严格按分隔符边界，不做裸字符串前缀比较）。 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  const r = normalizeForCompare(path.resolve(root));
  const c = normalizeForCompare(path.resolve(candidate));
  if (c === r) return true;
  const prefix = r.endsWith(path.sep) ? r : r + path.sep;
  return c.startsWith(prefix);
}

/**
 * 规范化外部根目录：path.resolve 后（存在则先用真实路径归位）、去长路径前缀、
 * Windows 盘符统一大写；分隔符统一为平台原生形式（path.normalize）。
 */
export function canonicalizeExternalRootPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new PathGovernanceError("INVALID_ROOT", "外部根目录参数无效");
  }
  let value = path.resolve(rawPath.trim());
  if (existsSync(value)) {
    try {
      value = path.resolve(stripLongPathPrefix(realpathSync(value)));
    } catch {
      // 保留 path.resolve 的词法结果
    }
  }
  value = path.normalize(value);
  if (process.platform === "win32" && /^[a-z]:/.test(value)) {
    value = value[0]!.toUpperCase() + value.slice(1);
  }
  return value;
}

function buildProtectedRoots(): string[] {
  const list: string[] = [];
  const env = process.env as Record<string, string | undefined>;
  const sysRoot = env.SystemRoot || env.WINDIR || "";
  if (sysRoot) {
    list.push(sysRoot);
    list.push(path.join(sysRoot, "System32"));
  }
  const currentRoot = path.parse(process.cwd()).root;
  if (currentRoot) list.push(path.join(currentRoot, "Windows"), path.join(currentRoot, "Windows", "System32"));
  // Production data root is resolved dynamically from DSH_HOME (never hardcode host paths in shipped bundles).
  if (env.DSH_HOME) list.push(path.join(path.dirname(env.DSH_HOME), ".dsh-data"));
  return list.filter((entry) => entry.length > 0);
}

function assertRootNotProtected(canonicalPath: string): void {
  const normalized = normalizeForCompare(path.resolve(canonicalPath));
  const parsed = path.parse(normalized);
  if (normalizeForCompare(path.resolve(parsed.root)) === normalized) {
    throw new PathGovernanceError("ROOT_PROTECTED", "该目录为系统关键目录或生产数据目录，禁止登记");
  }
  for (const protectedRoot of buildProtectedRoots()) {
    if (isPathWithinRoot(protectedRoot, canonicalPath)) {
      throw new PathGovernanceError("ROOT_PROTECTED", "该目录为系统关键目录或生产数据目录，禁止登记");
    }
  }
}

function mapRootRow(row: ExternalRootRow): ExternalRootRecord {
  return {
    rootId: String(row.root_id ?? ""),
    canonicalPath: String(row.canonical_path ?? ""),
    label: String(row.label ?? ""),
    purpose: String(row.purpose ?? "") as ExternalRootPurpose,
    readOnly: Number(row.read_only ?? 0) === 1,
    enabled: Number(row.enabled ?? 0) === 1,
    createdBy: String(row.created_by ?? ""),
    createdAt: String(row.created_at ?? ""),
  };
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

export interface PathGovernanceServiceOptions {
  readonly now?: () => Date;
}

export class PathGovernanceService {
  private readonly db: SqlDatabase;
  private readonly now: () => Date;

  constructor(db: SqlDatabase, options: PathGovernanceServiceOptions = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * 登记一个外部根目录。重复的 (canonical_path, purpose) 幂等返回既有记录。
   */
  registerRoot(input: RegisterRootInput): ExternalRootRecord {
    const rootId = typeof input?.rootId === "string" ? input.rootId.trim() : "";
    const label = typeof input?.label === "string" ? input.label.trim() : "";
    const actor = typeof input?.actor === "string" ? input.actor.trim() : "";
    const purpose = typeof input?.purpose === "string" ? input.purpose : "";
    if (!rootId || !label || !actor || !(EXTERNAL_ROOT_PURPOSES as readonly string[]).includes(purpose)) {
      throw new PathGovernanceError("INVALID_ROOT", "外部根目录参数无效");
    }
    if (typeof input.path !== "string" || input.path.trim().length === 0) {
      throw new PathGovernanceError("INVALID_ROOT", "外部根目录参数无效");
    }
    const canonicalPath = canonicalizeExternalRootPath(input.path);
    if (existsSync(canonicalPath) && !statSync(canonicalPath).isDirectory()) {
      throw new PathGovernanceError("INVALID_ROOT", "外部根目录参数无效");
    }
    assertRootNotProtected(canonicalPath);

    const existing = this.db
      .prepare("SELECT * FROM sf_external_roots WHERE lower(canonical_path) = lower(?) AND purpose = ?")
      .get(canonicalPath, purpose) as ExternalRootRow | undefined;
    if (existing) return mapRootRow(existing);

    const byId = this.db.prepare("SELECT * FROM sf_external_roots WHERE root_id = ?").get(rootId) as
      | ExternalRootRow
      | undefined;
    if (byId) throw new PathGovernanceError("ROOT_ID_CONFLICT", "根目录标识已被占用");

    const readOnly = input.readOnly === true ? 1 : 0;
    const createdAt = this.now().toISOString();
    try {
      this.db
        .prepare(
          `INSERT INTO sf_external_roots
             (root_id, canonical_path, label, purpose, read_only, enabled, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(rootId, canonicalPath, label, purpose, readOnly, actor, createdAt);
    } catch (err) {
      const raced = this.db
        .prepare("SELECT * FROM sf_external_roots WHERE lower(canonical_path) = lower(?) AND purpose = ?")
        .get(canonicalPath, purpose) as ExternalRootRow | undefined;
      if (raced) return mapRootRow(raced);
      throw err;
    }
    const inserted = this.db.prepare("SELECT * FROM sf_external_roots WHERE root_id = ?").get(rootId) as
      | ExternalRootRow
      | undefined;
    if (!inserted) throw new PathGovernanceError("INVALID_ROOT", "外部根目录参数无效");
    return mapRootRow(inserted);
  }

  listRoots(purpose?: string): ExternalRootRecord[] {
    const rows = purpose
      ? (this.db.prepare("SELECT * FROM sf_external_roots WHERE purpose = ? ORDER BY created_at ASC, root_id ASC").all(purpose) as ExternalRootRow[])
      : (this.db.prepare("SELECT * FROM sf_external_roots ORDER BY created_at ASC, root_id ASC").all() as ExternalRootRow[]);
    return rows.map(mapRootRow);
  }

  getRoot(rootId: string): ExternalRootRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_external_roots WHERE root_id = ?").get(rootId) as
      | ExternalRootRow
      | undefined;
    return row ? mapRootRow(row) : null;
  }

  setRootEnabled(rootId: string, enabled: boolean): boolean {
    const result = this.db
      .prepare("UPDATE sf_external_roots SET enabled = ? WHERE root_id = ?")
      .run(enabled ? 1 : 0, rootId) as { changes?: number | bigint };
    return Number(result.changes ?? 0) === 1;
  }

  /**
   * 把相对路径解析到一个已登记根目录内。任一道边界检查不过都返回 ok:false 与明确错误码。
   */
  resolveWithinRoot(
    rootId: string,
    relativePath: string,
    opts: ResolveWithinRootOptions = {},
  ): ResolveWithinRootResult {
    const row = this.db.prepare("SELECT * FROM sf_external_roots WHERE root_id = ?").get(rootId) as
      | ExternalRootRow
      | undefined;
    if (!row) return { ok: false, code: "ROOT_DISABLED" };
    const record = mapRootRow(row);
    if (!record.enabled) return { ok: false, code: "ROOT_DISABLED" };
    if (opts.intent === "write" && record.readOnly) return { ok: false, code: "ROOT_READ_ONLY" };

    if (typeof relativePath !== "string" || relativePath.includes("\0")) {
      return { ok: false, code: "INVALID_PATH" };
    }
    if (/^[A-Za-z]:/.test(relativePath) || path.isAbsolute(relativePath)) {
      return { ok: false, code: "PATH_ESCAPE" };
    }

    const rootPath = record.canonicalPath;
    const candidate = path.resolve(rootPath, relativePath);
    if (!isPathWithinRoot(rootPath, candidate)) return { ok: false, code: "PATH_ESCAPE" };

    let realCandidate = candidate;
    try {
      const ancestor = nearestExistingAncestor(candidate);
      const ancestorReal = stripLongPathPrefix(realpathSync(ancestor));
      const suffix = path.relative(ancestor, candidate);
      realCandidate = path.resolve(ancestorReal, suffix);
    } catch {
      // 无法做真实路径解析时仍以词法边界结果为准
    }
    if (!isPathWithinRoot(rootPath, realCandidate)) return { ok: false, code: "SYMLINK_ESCAPE" };

    if (opts.mustExist === true && !existsSync(candidate)) return { ok: false, code: "PATH_NOT_FOUND" };
    return { ok: true, resolvedPath: candidate, realPath: realCandidate };
  }
}
