/**
 * Canonical Kernel #3 (Pure Domain Core) — PresenceAndScopeService.
 *
 * Evaluates physical write-scope boundaries for DSH `ctx.tools.guard()`,
 * detects overlapping write scopes across active sessions, and extracts
 * file target paths from write tool calls deterministically.
 */
import { normalizePathString, type PresenceView, type ScopeOverlapWarning } from "./projects.ts";

/** Tool names recognized as mutating files on disk. */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write_file",
  "edit_file",
  "create_file",
  "delete_file",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "save_file",
  "move_file",
  "rename_file",
]);

const PATH_ARG_KEYS = [
  "path",
  "Path",
  "file_path",
  "filePath",
  "target_path",
  "targetPath",
  "TargetFile",
  "destination",
  "dest",
] as const;

export function isWriteToolName(toolName: string): boolean {
  return WRITE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * Extracts target file path(s) from a tool execution's parsed `args`.
 */
export function extractTargetPathsFromArgs(args: unknown): string[] {
  if (!args || typeof args !== "object") return [];
  const rec = args as Record<string, unknown>;
  const found: string[] = [];
  for (const key of PATH_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      found.push(val.trim());
    }
  }
  if (Array.isArray(rec.paths)) {
    for (const item of rec.paths) {
      if (typeof item === "string" && item.trim().length > 0) found.push(item.trim());
    }
  }
  return [...new Set(found)];
}

/**
 * Checks if `targetPath` is inside (equal to or descendant of) `scopePrefix`.
 * Rejects any `..` traversal segment in `targetPath`.
 */
export function isPathWithinScope(targetPath: string, scopePrefix: string): boolean {
  if (!targetPath || !scopePrefix) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(targetPath)) return false;
  const normTarget = normalizePathString(targetPath);
  const normScope = normalizePathString(scopePrefix);
  if (!normTarget || !normScope) return false;
  if (normTarget === normScope) return true;
  const prefix = normScope.endsWith("/") ? normScope : `${normScope}/`;
  return normTarget.startsWith(prefix);
}

export interface WriteScopeCheckResult {
  readonly allowed: boolean;
  readonly deniedPath?: string;
  readonly reason?: string;
}

/**
 * Enforces physical write-scope boundaries.
 * Empty `declaredScopes` means the session has NOT locked a restricted write-scope (allowed).
 * Non-empty `declaredScopes` requires EVERY target path to match at least one declared scope.
 */
export function evaluateWriteScope(
  declaredScopes: readonly string[],
  targetPaths: readonly string[],
): WriteScopeCheckResult {
  if (declaredScopes.length === 0 || targetPaths.length === 0) {
    return { allowed: true };
  }
  for (const target of targetPaths) {
    if (/(^|[\\/])\.\.([\\/]|$)/.test(target)) {
      return {
        allowed: false,
        deniedPath: target,
        reason: `路径包含非法越界段 (..): ${target}`,
      };
    }
    const ok = declaredScopes.some((scope) => isPathWithinScope(target, scope));
    if (!ok) {
      return {
        allowed: false,
        deniedPath: target,
        reason: `写入目标超出本会话声明的物理写域 [${declaredScopes.join(", ")}]: ${target}`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Detects overlapping declared write scopes among active sessions on the same project.
 */
export function detectScopeOverlaps(entries: readonly PresenceView[]): readonly ScopeOverlapWarning[] {
  const active = entries.filter((e) => e.status === "active" && e.writeScopes.length > 0);
  const warnings: ScopeOverlapWarning[] = [];
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i]!;
      const b = active[j]!;
      for (const sa of a.writeScopes) {
        for (const sb of b.writeScopes) {
          if (isPathWithinScope(sa, sb) || isPathWithinScope(sb, sa)) {
            warnings.push({
              sessionA: a.sessionUid,
              sessionB: b.sessionUid,
              scopeA: sa,
              scopeB: sb,
              reason: `会话 ${a.botName} 与 ${b.botName} 的写域重叠（${sa} ↔ ${sb}）`,
            });
          }
        }
      }
    }
  }
  return warnings;
}
