/**
 * Public error-message sanitizer for owner-facing onboarding / first-run gate envelopes.
 *
 * Error envelopes must never echo local absolute paths (Windows drive paths, UNC shares, POSIX
 * paths), `file://` URLs, stack frames, long temporary hex names or raw SQLite/SQL handles.
 * Human-readable Chinese business messages (for example "设置值格式不合法") are preserved; any
 * technical/IO detail is replaced with a fixed Chinese fallback, optionally plus the short errno
 * code (EPERM / EBUSY / ...), which carries no path or internal handle.
 */

export const DEFAULT_PUBLIC_ERROR_FALLBACK = "操作未完成，请稍后重试。";

const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
const SHORT_ERROR_CODE_RE = /\b(EPERM|EBUSY|EACCES|ENOENT|ENOSPC|EROFS|EEXIST|ENOTDIR|EISDIR|EMFILE|EIO)\b/i;
const TECHNICAL_DETAIL_RE =
  /(sqlite|constraint|\bsql\b|no such table|no such column|syntax error|errno|stack|\btrace\b|exception|\.sqlite\b|\.sql\b|\bat\s+\S+)/i;
const MAX_PUBLIC_MESSAGE_LENGTH = 160;

function stripUnsafeSegments(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    // Stack frames (`at fn (path:line:col)`).
    .split("\n")
    .filter((line) => !/^\s*at\s+/i.test(line))
    .join(" ")
    // file:// URLs.
    .replace(/file:\/\/[^\s"'`<>]+/gi, " ")
    // UNC paths (\\server\share\...).
    .replace(/\\\\[^\s"'`<>]+/g, " ")
    // Windows drive paths (C:\... or C:/...).
    .replace(/\b[A-Za-z]:[\\/][^\s"'`<>|]*/g, " ")
    // POSIX absolute paths with at least two segments (/tmp/secret/control.sqlite).
    .replace(/(^|[\s(（"'`=:])\/(?:[^\s\/"'`<>|)]+\/)+[^\s\/"'`<>|)]*/g, "$1 ")
    // Long hexadecimal temporary file names / ids.
    .replace(/\b[0-9a-f]{16,}\b/gi, " ")
    // Token query parameters if a redirect/URL slipped in.
    .replace(/([?&]token=)[^&\s"'`<>]+/gi, "$1<redacted>");
}

function asRawText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw instanceof Error) return typeof raw.message === "string" ? raw.message : "";
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  return "";
}

/**
 * Sanitize an internal error message into a safe public string.
 *
 * - Any path / URL / stack / SQLite detail is stripped or rejected.
 * - Technical or non-Chinese raw detail -> `<fallback>` (plus `（EPERM）` when a short safe errno
 *   code is present).
 * - A Chinese business message with no path/technical markers is returned trimmed (max 160 chars).
 */
export function sanitizeFirstRunPublicMessage(
  raw: unknown,
  fallback: string = DEFAULT_PUBLIC_ERROR_FALLBACK,
): string {
  const safeFallback = typeof fallback === "string" && fallback.trim().length > 0
    ? fallback.trim()
    : DEFAULT_PUBLIC_ERROR_FALLBACK;
  const text = asRawText(raw);
  if (text.trim().length === 0) return safeFallback;
  const codeMatch = SHORT_ERROR_CODE_RE.exec(text);
  if (codeMatch) {
    return `${safeFallback}（${codeMatch[1]!.toUpperCase()}）`;
  }
  const cleaned = stripUnsafeSegments(text).replace(/\s+/g, " ").trim();
  if (cleaned.length < 2) return safeFallback;
  if (!CJK_RE.test(cleaned)) return safeFallback;
  if (TECHNICAL_DETAIL_RE.test(cleaned)) return safeFallback;
  if (/\b[A-Za-z]:[\\/]|\\\\|file:\/\//i.test(cleaned)) return safeFallback;
  return cleaned.length > MAX_PUBLIC_MESSAGE_LENGTH
    ? `${cleaned.slice(0, MAX_PUBLIC_MESSAGE_LENGTH)}…`
    : cleaned;
}
