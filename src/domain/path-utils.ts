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
 * across either `/` or `\` separators.
 */
export function hasPathTraversal(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.includes("\0")) return true;
  return raw.split(/[\\/]+/).some((seg) => seg === "..");
}

/**
 * Pure string check for absolute POSIX (`/foo`), Windows drive (`C:\foo`, `C:/foo`),
 * or UNC (`\\server\share`, `//server/share`) paths.
 */
export function isAbsolutePathString(raw: string): boolean {
  if (typeof raw !== "string") return false;
  if (raw.startsWith("/") || WIN_DRIVE_PATH_RE.test(raw)) return true;
  if (raw.startsWith("\\\\") && /^\\\\[^\\]+\\[^\\]+/.test(raw)) return true;
  return false;
}

/**
 * Normalizes a filesystem path string into a deterministic comparison key:
 *  - Converts `\` to `/`
 *  - Collapses repeated `/` (preserving leading UNC `//`)
 *  - Strips trailing `/` (preserving root `/` and `c:/`)
 *  - Lowercases Windows drive paths (matching `projects.ts` historical behavior)
 */
export function normalizePathKey(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed.length === 0) return "";
  const collapsed = trimmed.startsWith("//")
    ? `//${trimmed.slice(2).replace(/\/+/g, "/")}`
    : trimmed.replace(/\/+/g, "/");
  const withoutTrailing =
    collapsed.length > 1 && !/^[A-Za-z]:\/$/.test(collapsed)
      ? collapsed.replace(/\/+$/, "")
      : collapsed;
  if (/^[A-Za-z]:/.test(withoutTrailing)) {
    return withoutTrailing.toLowerCase();
  }
  return withoutTrailing;
}

/**
 * Comparison key used to dedupe evidence roots (explicit artifacts roots + session workspaces):
 * normalized path, with full case folding on Windows drive / UNC paths (NTFS is case-insensitive).
 * POSIX paths keep their case.
 */
export function comparablePathKey(raw: string): string {
  const key = normalizePathKey(raw);
  if (!key) return "";
  return /^[A-Za-z]:\//.test(key) || key.startsWith("//") ? key.toLowerCase() : key;
}

/**
 * Normalizes a policy constraint path (relative or absolute) for case-insensitive prefix matching
 * in `executors-policy.ts`.
 */
export function normalizeConstraintPathKey(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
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
