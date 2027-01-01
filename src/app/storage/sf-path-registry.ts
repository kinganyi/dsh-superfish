/**
 * W24-W2C · D5 统一 sf:// 路径注册表（冷迁移协调器的只读路径底座）。
 *
 * 支持：sf://data/<rel>、sf://vault/<rel>、sf://project/<projectId>/<rel>、sf://ext/<alias>/<rel>。
 * 自定义外部根经 registerRoot(alias, absPath, kind) 持久化到 control.sqlite 的 sf_path_roots。
 * 硬规则：toFsPath 用 path.resolve 后强制检查仍在 root 边界内（拒 .. 逃逸），
 * 并对已存在的中间路径做 fs.realpathSync 复验，拒绝通过符号链接/junction 逃出根目录。
 * inspectRootHealth 只做只读 stat/access 检查，绝不自动搬移、删除或修复。
 */
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

export const SF_PATH_ROOT_KINDS = ["data", "vault", "project", "ext"] as const;
export type SfPathRootKind = (typeof SF_PATH_ROOT_KINDS)[number];

export class SfPathError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "SfPathError";
    this.code = code;
  }
}

export interface SfPathRootRecord {
  readonly alias: string;
  readonly kind: SfPathRootKind;
  readonly absPath: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SfRootHealth {
  readonly status: "ok" | "missing" | "unreadable";
  readonly drift: boolean;
  readonly message: string;
}

export interface SfPathRootHealthView extends SfPathRootRecord {
  readonly health: SfRootHealth;
}

export const SF_PATH_ROOTS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sf_path_roots (
  alias     TEXT PRIMARY KEY,
  kind      TEXT NOT NULL CHECK (kind IN ('data', 'vault', 'project', 'ext')),
  abs_path  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sf_path_roots_kind ON sf_path_roots (kind);
`;

/** 幂等建 control.sqlite 的 sf_path_roots 表（代码侧，供测试与 PM 初始化）。 */
export function ensurePathRootSchema(db: SqlDatabase): void {
  db.exec(SF_PATH_ROOTS_SCHEMA_SQL);
}

export interface SfPathRegistryOptions {
  readonly db: SqlDatabase;
  readonly dataRoot?: string | null;
  readonly vaultRoot?: string | null;
  readonly projectRootResolver?: (projectId: string) => string | null | undefined;
  readonly now?: () => number;
  /** 默认 true：构造时幂等建表。 */
  readonly ensureSchema?: boolean;
}

function normAbs(p: string): string {
  const r = resolve(p);
  return r.length > 1 ? r.replace(/[\\/]+$/, "") : r;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function toRecord(row: Record<string, unknown>): SfPathRootRecord {
  return {
    alias: String(row.alias ?? ""),
    kind: String(row.kind ?? "ext") as SfPathRootKind,
    absPath: String(row.abs_path ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
  };
}

export class SfPathRegistry {
  private readonly db: SqlDatabase;
  private readonly dataRoot: string | null;
  private readonly vaultRoot: string | null;
  private readonly projectRootResolver: ((projectId: string) => string | null | undefined) | null;
  private readonly now: () => number;

  constructor(options: SfPathRegistryOptions) {
    this.db = options.db;
    this.dataRoot = options.dataRoot ? normAbs(options.dataRoot) : null;
    this.vaultRoot = options.vaultRoot ? normAbs(options.vaultRoot) : null;
    this.projectRootResolver = options.projectRootResolver ?? null;
    this.now = options.now ?? (() => Date.now());
    if (options.ensureSchema !== false) ensurePathRootSchema(options.db);
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  /** 注册/更新一个根别名（持久化到 control.sqlite 的 sf_path_roots）。 */
  registerRoot(alias: string, absPath: string, kind: SfPathRootKind = "ext"): SfPathRootRecord {
    const a = String(alias ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(a)) throw new SfPathError("SF_PATH_INVALID_ALIAS", "根别名只能是字母数字与 . _ -（≤64 字符）。");
    if (!SF_PATH_ROOT_KINDS.includes(kind)) throw new SfPathError("SF_PATH_INVALID_KIND", "未知的根类型。");
    if (typeof absPath !== "string" || !absPath.trim() || !isAbsolute(absPath)) throw new SfPathError("SF_PATH_INVALID_ROOT", "根目录必须是绝对路径。");
    const p = normAbs(absPath);
    const now = this.isoNow();
    this.db
      .prepare(
        `INSERT INTO sf_path_roots (alias, kind, abs_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(alias) DO UPDATE SET kind = excluded.kind, abs_path = excluded.abs_path, updated_at = excluded.updated_at`,
      )
      .run(a, kind, p, now, now);
    return { alias: a, kind, absPath: p, createdAt: now, updatedAt: now };
  }

  unregisterRoot(alias: string): boolean {
    const res = this.db.prepare("DELETE FROM sf_path_roots WHERE alias = ?").run(String(alias).trim().toLowerCase());
    return Number(res.changes) > 0;
  }

  private dbRoots(): SfPathRootRecord[] {
    return (this.db.prepare("SELECT alias, kind, abs_path, created_at, updated_at FROM sf_path_roots ORDER BY alias").all() as Record<string, unknown>[]).map(toRecord);
  }

  /** 根列表：内置 data/vault 别名 + 持久化的注册根（DB 行覆盖同名内置）。 */
  listRoots(): SfPathRootRecord[] {
    const byAlias = new Map<string, SfPathRootRecord>();
    if (this.dataRoot) byAlias.set("data", { alias: "data", kind: "data", absPath: this.dataRoot, createdAt: "", updatedAt: "" });
    if (this.vaultRoot) byAlias.set("vault", { alias: "vault", kind: "vault", absPath: this.vaultRoot, createdAt: "", updatedAt: "" });
    for (const r of this.dbRoots()) byAlias.set(r.alias, r);
    return [...byAlias.values()];
  }

  private findRoot(alias: string): SfPathRootRecord | undefined {
    return this.listRoots().find((r) => r.alias === alias.toLowerCase());
  }

  /** 解析一个 sf:// URI 为绝对文件系统路径；任何越界/未知根都必须抛 SfPathError。 */
  toFsPath(uri: string): string {
    if (typeof uri !== "string" || uri.length === 0) throw new SfPathError("SF_PATH_INVALID", "空地址。");
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(uri)) throw new SfPathError("SF_PATH_ESCAPE", "拒绝 .. 路径逃逸。");
    let decodedUri: string | null = null;
    try { decodedUri = decodeURIComponent(uri); } catch { /* fall through to URL parse */ }
    if (decodedUri && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decodedUri)) throw new SfPathError("SF_PATH_ESCAPE", "拒绝 .. 路径逃逸。");
    let u: URL;
    try {
      u = new URL(uri);
    } catch {
      throw new SfPathError("SF_PATH_INVALID", "不是合法的 sf:// 地址。");
    }
    if (u.protocol !== "sf:") throw new SfPathError("SF_PATH_INVALID", "仅支持 sf:// 地址。");
    if (u.username || u.password) throw new SfPathError("SF_PATH_INVALID", "地址不得携带凭据。");
    const host = u.hostname.toLowerCase();
    if (!host) throw new SfPathError("SF_PATH_INVALID", "缺少根。");

    const parts: string[] = [];
    for (const segment of u.pathname.split("/").filter((s) => s.length > 0)) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new SfPathError("SF_PATH_INVALID", "地址编码非法。");
      }
      if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\") || decoded.includes("\0")) {
        throw new SfPathError("SF_PATH_ESCAPE", "拒绝路径逃逸段。");
      }
      if (/^[A-Za-z]:/.test(decoded)) throw new SfPathError("SF_PATH_ESCAPE", "拒绝绝对盘符路径段。");
      parts.push(decoded);
    }

    let root: string | null = null;
    let relParts: string[];
    if (host === "data") {
      root = this.dataRoot ?? this.findRoot("data")?.absPath ?? null;
      relParts = parts;
    } else if (host === "vault") {
      root = this.vaultRoot ?? this.findRoot("vault")?.absPath ?? null;
      relParts = parts;
    } else if (host === "project") {
      const projectId = parts.shift();
      if (!projectId) throw new SfPathError("SF_PATH_INVALID", "sf://project 缺少 projectId。");
      root = this.projectRootResolver?.(projectId) ?? null;
      if (!root) root = this.findRoot(projectId)?.kind === "project" ? this.findRoot(projectId)!.absPath : null;
      relParts = parts;
    } else if (host === "ext") {
      const alias = parts.shift();
      if (!alias) throw new SfPathError("SF_PATH_INVALID", "sf://ext 缺少根别名。");
      root = this.findRoot(alias)?.absPath ?? null;
      relParts = parts;
    } else {
      throw new SfPathError("SF_PATH_UNKNOWN_ROOT", `未知的根：${host}`);
    }
    if (!root) throw new SfPathError("SF_PATH_UNKNOWN_ROOT", `未登记的根：${host}`);
    if (relParts.length === 0) throw new SfPathError("SF_PATH_INVALID", "缺少相对路径。");
    return this.safeResolve(root, relParts.join("/"));
  }

  private safeResolve(root: string, rel: string): string {
    const absRoot = normAbs(root);
    let rootStat;
    try {
      rootStat = statSync(absRoot);
    } catch {
      throw new SfPathError("SF_PATH_ROOT_MISSING", "根目录不存在或不可访问。");
    }
    if (!rootStat.isDirectory()) throw new SfPathError("SF_PATH_INVALID_ROOT", "根路径不是目录。");
    if (isAbsolute(rel)) throw new SfPathError("SF_PATH_ESCAPE", "相对路径不能是绝对路径。");
    const target = resolve(absRoot, rel);
    if (!isInsideRoot(absRoot, target)) throw new SfPathError("SF_PATH_ESCAPE", "路径逃出根目录边界。");

    // 复验真实解析路径：对已存在的最近祖先做 realpathSync（拦符号链接 / junction 逃逸）。
    let realRoot: string;
    try {
      realRoot = realpathSync(absRoot);
    } catch {
      throw new SfPathError("SF_PATH_ROOT_MISSING", "根目录无法解析真实路径。");
    }
    let probe = target;
    for (;;) {
      if (existsSync(probe)) {
        let realProbe: string;
        try {
          realProbe = realpathSync(probe);
        } catch {
          throw new SfPathError("SF_PATH_ESCAPE", "无法确认路径真实边界。");
        }
        if (!isInsideRoot(realRoot, realProbe)) throw new SfPathError("SF_PATH_ESCAPE", "路径经符号链接/junction 逃出根目录。");
        break;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return target;
  }

  /** 只读健康检查：存在且可读写 → ok；缺失 → missing；无权限/非目录 → unreadable。 */
  inspectRootHealth(alias: string): SfRootHealth {
    const root = this.findRoot(alias);
    if (!root) return { status: "missing", drift: false, message: `未登记的根别名：${alias}` };
    const abs = root.absPath;
    let st;
    try {
      st = statSync(abs);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return { status: "missing", drift: false, message: "根目录不存在。" };
      return { status: "unreadable", drift: false, message: "根目录无法访问。" };
    }
    if (!st.isDirectory()) return { status: "unreadable", drift: false, message: "根路径不是目录。" };
    try {
      accessSync(abs, constants.R_OK | constants.W_OK);
    } catch {
      return { status: "unreadable", drift: false, message: "根目录不可读写。" };
    }
    let drift = false;
    let message = "根目录可用。";
    try {
      const real = normAbs(realpathSync(abs));
      if (real.toLowerCase() !== normAbs(abs).toLowerCase()) {
        drift = true;
        message = "根目录真实路径与登记路径不一致（疑似符号链接或挂载漂移）。";
      }
    } catch {
      return { status: "unreadable", drift: false, message: "根目录真实路径无法解析。" };
    }
    return { status: "ok", drift, message };
  }

  listRootHealth(): SfPathRootHealthView[] {
    return this.listRoots().map((r) => ({ ...r, health: this.inspectRootHealth(r.alias) }));
  }
}
