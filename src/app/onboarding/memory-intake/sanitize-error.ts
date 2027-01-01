/**
 * Error-message sanitizer for the onboarding phase-1 memory intake HTTP surface.
 *
 * Every field that can reach the browser (commitError / memoryError / summaryError /
 * stageLabel / errors[].message / rollback.message / route error envelopes) passes through
 * this pure function so local absolute paths, stack frames and temp-file tokens never leak.
 * Safe Chinese reasons and short upstream error codes (e.g. EPERM / EBUSY / ENAMETOOLONG)
 * are preserved.
 */

const MAX_LENGTH = 200;
const PATH_MARK = "（路径已隐藏）";

function asText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return typeof raw.message === "string" ? raw.message : "";
  if (raw === null || raw === undefined) return "";
  try {
    return String(raw);
  } catch {
    return "";
  }
}

function stripSensitiveParts(input: string): string {
  let s = input.replace(/[\r\n\t]+/g, " ");
  // Stack frames: `at fn (C:\x\y.ts:1:2)`, `at C:\x\y.ts:1:2`, `at async ...`.
  s = s.replace(/\bat\s+(?:async\s+)?[^\s()]*\s*\([^()]*:\d+:\d+\)/g, " ");
  s = s.replace(/\bat\s+[^\s()]*:\d+:\d+/g, " ");
  // file:// URLs.
  s = s.replace(/file:\/\/[^\s'"`),;]+/gi, PATH_MARK);
  // Quoted absolute paths (Windows drive, UNC, POSIX known roots or any quoted absolute POSIX path).
  s = s.replace(
    /(["'`])(?:[A-Za-z]:[\\/]|\\\\[^"'`]*|\/(?:Users|home|var|tmp|app|etc|opt|mnt|private|root|usr|Volumes|workspace|data|srv|run|superfish)\/)[^"'`]*\1/g,
    `$1${PATH_MARK}$1`,
  );
  s = s.replace(/(["'`])\/[^"'`\s]*\/[^"'`]*\1/g, `$1${PATH_MARK}$1`);
  // Unquoted UNC paths (`\\server\share\...`).
  s = s.replace(/\\\\[^\s'"`<>|?*),;，。；）]+/g, PATH_MARK);
  // Unquoted Windows drive paths (`I:\...`, `C:/...`).
  s = s.replace(/\b[A-Za-z]:[\\/][^\s'"`<>|?*),;，。；）]*/g, PATH_MARK);
  // Unquoted POSIX absolute paths under common roots.
  s = s.replace(
    /\/(?:Users|home|var|tmp|app|etc|opt|mnt|private|root|usr|Volumes|workspace|data|srv|run|superfish)\/[^\s'"`<>|?*),;，。；）]*/g,
    PATH_MARK,
  );
  // Long hex temp-file tokens / names.
  s = s.replace(/\b[\w.-]+\.tmp\.[A-Za-z0-9]+(?:\.[A-Za-z0-9]+)*/gi, "（临时文件）");
  s = s.replace(/\b[0-9a-fA-F]{16,}\b/g, "…");
  s = s.replace(/^(?:Error:\s*)+/i, "");
  // Collapse leftover spacing / punctuation artifacts.
  s = s.replace(/\s+/g, " ");
  s = s.replace(/\s+([，。；：、,.;:)])/g, "$1");
  s = s.replace(/\(\s*\)/g, "");
  s = s.replace(/（\s*）/g, "");
  return s.trim();
}

/**
 * Returns a printable error reason that never contains local absolute paths or stack frames.
 * Falls back to `fallback` (default "处理失败") when nothing readable survives.
 */
export function sanitizePublicErrorMessage(raw: unknown, fallback = "处理失败"): string {
  const fallbackText = (() => {
    const text = asText(fallback).replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, MAX_LENGTH);
    // An explicit empty fallback means "no fallback text" (used when composing optional details).
    return fallback === "" ? "" : "处理失败";
  })();
  const stripped = stripSensitiveParts(asText(raw));
  if (!stripped) return fallbackText;
  // Must still carry a readable reason: any letter/digit/CJK character beyond the path marker.
  const withoutMarkers = stripped
    .split(PATH_MARK).join("")
    .replace(/（临时文件）/g, "")
    .replace(/…/g, "")
    .replace(/[\s，。；：、,.;:()\-_'`"<>]/g, "");
  if (!/[\p{L}\p{N}]/u.test(withoutMarkers)) return fallbackText;
  return stripped.slice(0, MAX_LENGTH);
}
