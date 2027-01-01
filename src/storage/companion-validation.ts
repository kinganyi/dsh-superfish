import { STRICT_ISO_UTC_RE as DB_TIMESTAMP_RE } from "../domain/ids.ts";

// Single authoritative strict plain-object guard: `Object.prototype` or `null` prototype only.
// Companion stores and app-side companion entrypoints import it through this store-layer module.
export { isPlainRecord } from "../shared/guards.ts";

export { DB_TIMESTAMP_RE };
export const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
export const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;
export const GRANT_ID_RE = /^grt_[A-Za-z0-9_-]{1,124}$/;
export const SCOPE_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;

// These legacy character policies differ intentionally by field. Multiline prose permits TAB, LF and CR.
export const UNSAFE_TEXT_BASIC_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u202A-\u202E\u2066-\u2069]/u;
export const UNSAFE_TEXT_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
export const UNSAFE_TEXT_MULTILINE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
export const UNSAFE_ID_RE = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
export const UNSAFE_CONTROL_RE = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/u;

/** ASCII-only grammar excludes controls, whitespace and malformed UTF-16. Callers choose whether to trim. */
export function parseIsoInstant(value: unknown): { readonly iso: string; readonly ms: number } | null {
  if (typeof value !== "string" || value.length > 64 || !ISO_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? { iso: new Date(ms).toISOString(), ms } : null;
}

/** Tickets require a parseable fixed-width value. Some stores additionally require an exact round trip. */
export function isDbTimestamp(value: unknown): value is string {
  return typeof value === "string" && DB_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function canonicalIdText(value: unknown, options: {
  readonly max: number;
  readonly unsafe: RegExp;
  readonly allowInternalWhitespace?: boolean;
  readonly allowMalformedUtf16?: boolean;
}): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > options.max || value !== value.trim()
    || (!options.allowMalformedUtf16 && !value.isWellFormed()) || options.unsafe.test(value)
    || (!options.allowInternalWhitespace && /\s/u.test(value))) return null;
  return value;
}

export function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}
