/**
 * Canonical Kernel #3 (Pure Domain Core) — PresenceAndScopeService.
 *
 * Evaluates physical write-scope boundaries for DSH `ctx.tools.guard()`,
 * detects overlapping write scopes across active sessions, and extracts
 * file target paths from write tool calls deterministically.
 */
import { hasPathTraversal, isSameOrSubPathKey, normalizeConstraintPathKey } from "./path-utils.ts";
import type { PresenceView, ScopeOverlapWarning } from "./projects.ts";

/** Tool names recognized as mutating files on disk. */
export const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  "write",
  "edit",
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

/**
 * Shell / terminal / arbitrary-code tools can write anywhere on disk without exposing a path
 * argument. When a session has declared a restricted write scope, these tools are denied by the
 * host guard; they remain allowed when the session has NOT locked a write scope.
 */
export const SHELL_TOOL_NAMES: ReadonlySet<string> = new Set([
  "shell",
  "bash",
  "sh",
  "zsh",
  "powershell",
  "pwsh",
  "cmd",
  "terminal",
  "exec",
  "exec_command",
  "run_command",
  "run_shell",
  "execute",
  "execute_command",
  "process",
  "spawn",
  "node",
  "python",
  "python3",
]);

const PATH_ARG_KEYS = [
  "path",
  "Path",
  "file_path",
  "filePath",
  "target_path",
  "targetPath",
  "target",
  "TargetFile",
  "destination",
  "destination_path",
  "destinationPath",
  "dest",
  "dest_path",
  "destPath",
  "source",
  "from",
  "to",
  "to_path",
  "toPath",
  "old_path",
  "oldPath",
  "new_path",
  "newPath",
  "src",
] as const;

const APPLY_PATCH_PATH_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s*(.+)$/gm;
const APPLY_PATCH_HEADER_RE = /^\*\*\*\s+(?:Begin Patch|(?:Update|Add|Delete)\s+File:|Move to:)/m;

export function isWriteToolName(toolName: string): boolean {
  return WRITE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

export function isShellToolName(toolName: string): boolean {
  const name = toolName.trim().toLowerCase();
  if (!name) return false;
  if (SHELL_TOOL_NAMES.has(name)) return true;
  if (name.startsWith("superfish_")) return false;
  return /(?:^|[_.\-/:])(shell|bash|powershell|pwsh|terminal|exec)(?:$|[_.\-/:])/.test(name);
}

/**
 * Extracts target file path(s) from a tool execution's parsed `args`.
 * Supports standard path keys, move/rename source keys, and DSH `apply_patch` patch inputs.
 */
export function extractTargetPathsFromArgs(args: unknown, toolName?: string): string[] {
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

  const normalizedTool = typeof toolName === "string" ? toolName.trim().toLowerCase() : "";
  const patchCandidates: string[] = [];
  if (typeof rec.input === "string" && (normalizedTool === "apply_patch" || APPLY_PATCH_HEADER_RE.test(rec.input))) {
    patchCandidates.push(rec.input);
  }
  if (typeof rec.patch === "string" && (normalizedTool === "apply_patch" || APPLY_PATCH_HEADER_RE.test(rec.patch))) {
    patchCandidates.push(rec.patch);
  }
  for (const patchText of patchCandidates) {
    APPLY_PATCH_PATH_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = APPLY_PATCH_PATH_RE.exec(patchText)) !== null) {
      const extracted = match[1]?.trim();
      if (extracted) found.push(extracted);
    }
  }

  return [...new Set(found)];
}

/**
 * Checks if `targetPath` is inside (equal to or descendant of) `scopePrefix`.
 * Rejects any `..` traversal segment in `targetPath`.
 */
export function isPathWithinScope(targetPath: string, scopePrefix: string): boolean {
  if (typeof targetPath !== "string" || typeof scopePrefix !== "string") return false;
  if (!targetPath.trim() || !scopePrefix.trim()) return false;
  if (hasPathTraversal(targetPath) || hasPathTraversal(scopePrefix)) return false;
  const normTarget = normalizeConstraintPathKey(targetPath);
  const normScope = normalizeConstraintPathKey(scopePrefix);
  if (!normTarget || !normScope) return false;
  return isSameOrSubPathKey(normTarget, normScope);
}

export interface WriteScopeCheckResult {
  readonly allowed: boolean;
  readonly deniedPath?: string;
  readonly reason?: string;
}

/**
 * Enforces physical write-scope boundaries.
 * Empty `declaredScopes` means the session has NOT locked a restricted write-scope (allowed).
 * Non-empty `declaredScopes` is strictly FAIL-CLOSED: empty `targetPaths` is denied,
 * and EVERY target path must match at least one declared scope.
 */
export function evaluateWriteScope(
  declaredScopes: readonly string[],
  targetPaths: readonly string[],
): WriteScopeCheckResult {
  if (declaredScopes.length === 0) {
    return { allowed: true };
  }
  if (targetPaths.length === 0) {
    return {
      allowed: false,
      reason: "写入工具调用未提供可验证的目标路径，按物理写域安全原则默认拒绝",
    };
  }
  for (const target of targetPaths) {
    if (hasPathTraversal(target)) {
      return {
        allowed: false,
        deniedPath: target,
        reason: `路径包含非法越界段 (..) 或 NUL 字节: ${target}`,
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
