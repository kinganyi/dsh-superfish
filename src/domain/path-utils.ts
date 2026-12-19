/**
 * Pure cross-platform path normalization, traversal detection & prefix-matching primitives
 * (`src/domain/path-utils.ts`).
 *
 * Layer 2 pure domain module: ZERO `node:fs` / `node:path` / host dependencies.
 * Used uniformly by `projects.ts`, `storage-location.ts`, `executors-policy.ts`, and `engine.ts`.
 */

export const WIN_DRIVE_PATH_RE = /^([A-Za-z]):[\\/]/;
export const WIN_UNC_PREFIX_RE = /^\/\/[^/]+\/[^/]+/;

/**
 * Returns true if the raw path contains NUL bytes or any `..` parent-traversal path segment
 * across either `/` or `\` separators. Trailing dots/spaces are stripped by Win32 path parsing
 * (`".. "` resolves to the parent directory), so they are checked on the canonical segment too.
 */
export function hasPathTraversal(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.includes("\0")) return true;
  return raw.split(/[\\/]+/).some((seg) => {
    // Win32 trims trailing spaces/dots, so ".. ", "...", ".. ." all resolve to a parent segment.
    if (!/^[. ]+$/.test(seg)) return seg === "..";
    return (seg.match(/\./g)?.length ?? 0) >= 2;
  });
}

/**
 * Pure string check for absolute POSIX (`/foo`), Windows drive (`C:\foo`, `C:/foo`),
 * Windows rooted (`\foo`) or UNC (`\\server\share`, `//server/share`, mixed separators) paths.
 */
export function isAbsolutePathString(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (value.length === 0) return false;
  if (value.startsWith("/") || value.startsWith("\\")) return true;
  return WIN_DRIVE_PATH_RE.test(value);
}

interface NormalizedPathParts {
  readonly kind: "drive" | "unc" | "posix" | "relative";
  readonly drive: string;
  readonly segments: readonly string[];
  readonly hadRootSlash: boolean;
}

/**
 * Splits a raw path into its kind + canonical segments:
 *  - `\` → `/`, repeated separators collapsed, `.` segments dropped
 *  - leading `/` (POSIX absolute), leading `//` (UNC) and `C:/` (Windows drive) are PRESERVED as
 *    distinct path kinds so `/src/safe` never compares equal to relative `src/safe`
 *  - `\\?\C:\...` / `\\.\C:\...` extended-length prefixes are unwrapped to the drive path
 *  - `..` segments are intentionally NOT resolved here (callers detect them via hasPathTraversal)
 */
function parseNormalizedPathParts(raw: string): NormalizedPathParts | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim().replace(/\\/g, "/");
  if (value.length === 0) return null;
  if (/^\/\/[?.]\/[A-Za-z]:(?:\/|$)/.test(value)) {
    value = value.slice(4);
  }
  let kind: NormalizedPathParts["kind"] = "relative";
  let drive = "";
  let hadRootSlash = false;
  if (value.startsWith("/")) {
    const leading = /^\/+/.exec(value)?.[0].length ?? 1;
    hadRootSlash = true;
    kind = leading >= 2 ? "unc" : "posix";
    value = value.slice(leading);
  } else if (/^[A-Za-z]:/.test(value)) {
    kind = "drive";
    drive = value.slice(0, 2);
    value = value.slice(2);
    if (value.startsWith("/")) {
      hadRootSlash = true;
      value = value.slice(1);
    }
  }
  const segments = value.split("/").filter((segment) => segment.length > 0 && segment !== ".");
  return { kind, drive, segments, hadRootSlash };
}

function renderPathParts(parts: NormalizedPathParts): string {
  const body = parts.segments.join("/");
  if (parts.kind === "drive") {
    return `${parts.drive}${parts.hadRootSlash || body.length > 0 ? "/" : ""}${body}`;
  }
  if (parts.kind === "unc") return `//${body}`;
  if (parts.kind === "posix") return `/${body}`;
  return body;
}

/**
 * Normalizes a filesystem path string into a deterministic comparison key:
 *  - Converts `\` to `/`
 *  - Collapses repeated `/` (preserving leading UNC `//`)
 *  - Removes `.` segments (so `/a/./b` compares equal to `/a/b`)
 *  - Strips trailing `/` (preserving root `/` and `c:/`)
 *  - Lowercases Windows drive paths (matching `projects.ts` historical behavior)
 */
export function normalizePathKey(raw: string): string {
  const parts = parseNormalizedPathParts(raw);
  if (!parts) return "";
  if (parts.kind === "drive") {
    return renderPathParts(parts).toLowerCase();
  }
  return renderPathParts(parts);
}

/**
 * Comparison key used to dedupe evidence roots (explicit artifacts roots + session workspaces):
 * normalized path, with full case folding on Windows drive / UNC paths (NTFS is case-insensitive).
 * POSIX paths keep their case.
 */
export function comparablePathKey(raw: string): string {
  const key = normalizePathKey(raw);
  if (!key) return "";
  return /^[A-Za-z]:/.test(key) || key.startsWith("//") ? key.toLowerCase() : key;
}

/**
 * Normalizes a policy constraint path (relative or absolute) for case-insensitive prefix matching
 * in `executors-policy.ts`.
 *
 * SECURITY: the path kind is preserved — a POSIX absolute path (`/src/safe/...`) or UNC path
 * (`\\src\safe\...` → `//src/safe/...`) MUST NOT collapse into the relative prefix `src/safe`.
 * Windows drive paths, UNC paths and relative paths are case-folded; POSIX absolute paths keep
 * their case (POSIX filesystems are case-sensitive).
 */
export function normalizeConstraintPathKey(raw: string): string {
  const parts = parseNormalizedPathParts(raw);
  if (!parts) return "";
  if (parts.kind === "posix") return renderPathParts(parts);
  return renderPathParts(parts).toLowerCase();
}

/**
 * Segment-boundary-safe prefix check on normalized path keys (`candidateKey === rootKey`
 * or `candidateKey` is strictly beneath `rootKey/`).
 */
export function isSameOrSubPathKey(candidateKey: string, rootKey: string): boolean {
  if (!candidateKey || !rootKey) return false;
  if (candidateKey === rootKey) return true;
  const prefix = rootKey.endsWith("/") ? rootKey : `${rootKey}/`;
  return candidateKey.startsWith(prefix);
}
