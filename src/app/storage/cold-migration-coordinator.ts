/**
 * W24-W2C · D5 冷迁移协调器（安全预迁移与校验）。
 *
 * 只做：planMigration 生成只读迁移计划；stageAndVerify 把文件复制到调用方显式给定的
 * 沙箱目录并逐文件 sha256 对比，全对才返回 verified。
 *
 * 边界：不实现、也不调用任何修改 storage-locations.json 或切换正在使用正式数据库的代码
 * （那部分留给 PM 在维护窗口走人门）。targetRoot 与 sourceRoot 相同或互相嵌套一律拒绝；
 * 写入只发生在 sandboxTargetRoot（禁止缺省、禁止相对路径）。
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class ColdMigrationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "ColdMigrationError";
    this.code = code;
  }
}

export interface MigrationPlanFile {
  readonly rel: string;
  readonly size: number;
  readonly sha256: string;
}

export interface MigrationPlan {
  readonly planId: string;
  readonly sourceRoot: string;
  readonly targetRoot: string;
  readonly files: readonly MigrationPlanFile[];
  readonly totalFiles: number;
  readonly totalBytes: number;
  readonly createdAt: string;
}

export interface PlanMigrationInput {
  readonly sourceRoot: string;
  readonly targetRoot: string;
  readonly fileRelPaths?: readonly string[];
}

export interface StageAndVerifyOptions {
  readonly sandboxTargetRoot: string;
}

export interface StageVerifyResult {
  readonly verified: true;
  readonly stagedRoot: string;
  readonly totalFiles: number;
  readonly totalBytes: number;
}

function norm(p: string): string {
  const r = resolve(p);
  return r.length > 2 ? r.replace(/[\\/]+$/, "") : r;
}

function isWithinOrSame(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  // Windows 路径大小写不敏感；统一 lower 比较更保守。
  const low = rel.toLowerCase();
  return low === "" || (low !== ".." && !low.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function assertDisjointRoots(a: string, b: string, what: string): void {
  if (isWithinOrSame(a, b) || isWithinOrSame(b, a)) {
    throw new ColdMigrationError("ROOT_OVERLAP", `${what} 与 sourceRoot 不得相同或互相嵌套。`);
  }
}

export function sha256File(filePath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));
  return hash.digest("hex");
}

function toPosix(rel: string): string {
  return rel.split(sep).join("/");
}

function validateRel(rel: string): string {
  if (typeof rel !== "string" || rel.length === 0) throw new ColdMigrationError("PLAN_INVALID", "文件相对路径为空。");
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) throw new ColdMigrationError("PATH_ESCAPE", "文件相对路径不能是绝对路径。");
  const normRel = rel.replace(/\\/g, "/");
  const parts = normRel.split("/");
  if (parts.some((p) => p === ".." || p === "." || p.length === 0)) throw new ColdMigrationError("PATH_ESCAPE", "文件相对路径含非法段。");
  return normRel;
}

function listFiles(sourceRoot: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new ColdMigrationError("SOURCE_SYMLINK", "源目录含符号链接，拒绝扫描。");
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(toPosix(relative(sourceRoot, full)));
    }
  };
  walk(sourceRoot);
  return files.sort();
}

/**
 * 扫描 sourceRoot 生成迁移计划（只读，不写盘）。
 * fileRelPaths 指定时只算这些相对文件（仍逐个确认在 sourceRoot 边界内）。
 */
export function planMigration(input: PlanMigrationInput): MigrationPlan {
  if (!input || typeof input.sourceRoot !== "string" || typeof input.targetRoot !== "string") {
    throw new ColdMigrationError("PLAN_INVALID", "planMigration 需要 sourceRoot 与 targetRoot。");
  }
  if (!isAbsolute(input.sourceRoot) || !isAbsolute(input.targetRoot)) {
    throw new ColdMigrationError("PLAN_INVALID", "sourceRoot 与 targetRoot 必须是绝对路径。");
  }
  const sourceRoot = norm(input.sourceRoot);
  const targetRoot = norm(input.targetRoot);
  let st;
  try {
    st = statSync(sourceRoot);
  } catch {
    throw new ColdMigrationError("SOURCE_MISSING", "sourceRoot 不存在或不可访问。");
  }
  if (!st.isDirectory()) throw new ColdMigrationError("SOURCE_NOT_DIR", "sourceRoot 不是目录。");
  assertDisjointRoots(sourceRoot, targetRoot, "targetRoot");

  let rels: string[];
  if (input.fileRelPaths !== undefined) {
    if (!Array.isArray(input.fileRelPaths)) throw new ColdMigrationError("PLAN_INVALID", "fileRelPaths 必须是数组。");
    rels = [...new Set(input.fileRelPaths.map(validateRel))].sort();
    for (const rel of rels) {
      const full = resolve(sourceRoot, rel);
      if (!isWithinOrSame(sourceRoot, full)) throw new ColdMigrationError("PATH_ESCAPE", "fileRelPaths 逃出 sourceRoot。");
      let fst;
      try { fst = lstatSync(full); } catch { throw new ColdMigrationError("SOURCE_MISSING", `源文件不存在：${rel}`); }
      if (fst.isSymbolicLink() || !fst.isFile()) throw new ColdMigrationError("SOURCE_SYMLINK", `源文件不是普通文件：${rel}`);
    }
  } else {
    rels = listFiles(sourceRoot);
  }

  const files: MigrationPlanFile[] = [];
  let totalBytes = 0;
  for (const rel of rels) {
    const full = resolve(sourceRoot, rel);
    if (!isWithinOrSame(sourceRoot, full)) throw new ColdMigrationError("PATH_ESCAPE", "文件逃出 sourceRoot。");
    const fst = lstatSync(full);
    if (fst.isSymbolicLink() || !fst.isFile()) throw new ColdMigrationError("SOURCE_SYMLINK", `源文件不是普通文件：${rel}`);
    const size = Number(fst.size);
    files.push({ rel, size, sha256: sha256File(full) });
    totalBytes += size;
  }

  const manifest = JSON.stringify({ sourceRoot, targetRoot, files });
  const planId = "w24c-" + createHash("sha256").update(manifest).digest("hex").slice(0, 16);
  return {
    planId,
    sourceRoot,
    targetRoot,
    files,
    totalFiles: files.length,
    totalBytes,
    createdAt: new Date().toISOString(),
  };
}

/**
 * 只允许写调用方显式传入的 sandboxTargetRoot：复制到 <sandboxTargetRoot>/.staging-<planId>/，
 * 逐文件计算 sha256 与源对比；全对才返回 { verified: true, stagedRoot }；任一不符立即抛错并清理 staging。
 * 本函数绝不触碰 plan.targetRoot 本身（不会提交/切换），也绝不改 storage-locations.json。
 */
export function stageAndVerify(plan: MigrationPlan, options: StageAndVerifyOptions): StageVerifyResult {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.files) || typeof plan.planId !== "string" || typeof plan.sourceRoot !== "string" || typeof plan.targetRoot !== "string") {
    throw new ColdMigrationError("PLAN_INVALID", "无效的迁移计划。");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(plan.planId)) throw new ColdMigrationError("PLAN_INVALID", "planId 含非法字符。");
  if (!options || typeof options.sandboxTargetRoot !== "string" || !isAbsolute(options.sandboxTargetRoot)) {
    throw new ColdMigrationError("SANDBOX_REQUIRED", "必须显式传入绝对的 sandboxTargetRoot。");
  }
  const sourceRoot = norm(plan.sourceRoot);
  const targetRoot = norm(plan.targetRoot);
  const sandboxRoot = norm(options.sandboxTargetRoot);
  assertDisjointRoots(sourceRoot, targetRoot, "targetRoot");
  assertDisjointRoots(sourceRoot, sandboxRoot, "sandboxTargetRoot");

  if (plan.totalFiles !== plan.files.length) throw new ColdMigrationError("PLAN_INVALID", "totalFiles 与 files 数不一致。");
  let sum = 0;
  for (const f of plan.files) {
    validateRel(f.rel);
    sum += Number(f.size);
  }
  if (sum !== plan.totalBytes) throw new ColdMigrationError("PLAN_INVALID", "totalBytes 与文件大小合计不一致。");

  const stagingRoot = join(sandboxRoot, `.staging-${plan.planId}`);
  if (existsSync(stagingRoot)) throw new ColdMigrationError("STAGING_EXISTS", "staging 目录已存在，请先清理。");
  mkdirSync(stagingRoot, { recursive: true });

  try {
    for (const f of plan.files) {
      const src = resolve(sourceRoot, f.rel);
      if (!isWithinOrSame(sourceRoot, src)) throw new ColdMigrationError("PATH_ESCAPE", "计划文件逃出 sourceRoot。");
      const sst = lstatSync(src);
      if (sst.isSymbolicLink() || !sst.isFile()) throw new ColdMigrationError("SOURCE_SYMLINK", "源文件不是普通文件。");
      const sourceHash = sha256File(src);
      if (sourceHash !== f.sha256 || Number(sst.size) !== Number(f.size)) {
        throw new ColdMigrationError("SOURCE_CHANGED", `源文件与计划不一致：${f.rel}`);
      }
      const dst = join(stagingRoot, ...f.rel.split("/"));
      mkdirSync(dirname(dst), { recursive: true });
      writeFileSync(dst, readFileSync(src));
      if (Number(statSync(dst).size) !== Number(f.size) || sha256File(dst) !== f.sha256) {
        throw new ColdMigrationError("HASH_MISMATCH", `复制后哈希不符：${f.rel}`);
      }
    }
    return { verified: true, stagedRoot: stagingRoot, totalFiles: plan.totalFiles, totalBytes: plan.totalBytes };
  } catch (error) {
    try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* best-effort clean */ }
    throw error;
  }
}
