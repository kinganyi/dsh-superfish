/**
 * Pure client-side formatting helpers for plugin build identity (`src/client/utils/build-info.ts`).
 * Kept separate from storage schema labels so the two version concepts never get mixed.
 */

/** First 7 characters of a git commit; empty string when unknown/unavailable. */
export function shortGitCommit(commit: string | null | undefined): string {
  if (!commit || commit === "unknown") return "";
  return /^[0-9a-f]{7,40}$/i.test(commit) ? commit.slice(0, 7) : "";
}

/** Render a build timestamp as explicit UTC `YYYY-MM-DD HH:MM:SS UTC`; empty when unreadable. */
export function formatBuildTimeUtc(builtAt: string | null | undefined): string {
  if (!builtAt || builtAt === "unknown") return "";
  const ms = Date.parse(builtAt);
  if (!Number.isFinite(ms)) return "";
  return `${new Date(ms).toISOString().slice(0, 19).replace("T", " ")} UTC`;
}

/** Short dirty-tree note; empty string when the build did not report a boolean state. */
export function gitDirtyLabel(gitDirty: boolean | null | undefined): string {
  if (gitDirty === true) return "含未提交改动";
  if (gitDirty === false) return "工作树干净";
  return "";
}
