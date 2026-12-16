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
  "source",
  "from",
  "old_path",
  "oldPath",
  "src",
] as const;

const APPLY_PATCH_PATH_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s*(.+)$/gm;
const APPLY_PATCH_HEADER_RE = /^\*\*\*\s+(?:Begin Patch|(?:Update|Add|Delete)\s+File:|Move to:)/m;

function stripLeadingDotSlash(normalized: string): string {
  let cur = normalized;
  while (cur.startsWith("./")) {
    cur = cur.slice(2);
  }
  return cur;
}

export function isWriteToolName(toolName: string): boolean {
  return WRITE_TOOL_NAMES.has(toolName.trim().toLowerCase());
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
  if (!targetPath || !scopePrefix) return false;
  if (/(^|[\\/])\.\.([\\/]|$)/.test(targetPath)) return false;
  const normTarget = stripLeadingDotSlash(normalizePathString(targetPath));
  const normScope = stripLeadingDotSlash(normalizePathString(scopePrefix));
  if (!normTarget || !normScope) return false;
  const targetAbs = normTarget.startsWith("/") || /^[a-z]:/i.test(normTarget);
  const scopeAbs = normScope.startsWith("/") || /^[a-z]:/i.test(normScope);
  if (targetAbs !== scopeAbs) return false;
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
