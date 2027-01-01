/**
 * UTF-8 byte helpers shared by the domain, app and host layers.
 *
 * Browser-safe: uses the standard `TextEncoder` (never `node:buffer`). Every helper
 * counts/truncates real UTF-8 bytes and never splits a code point or surrogate pair.
 * Whitespace/newlines are preserved exactly; callers that collapse whitespace do so themselves.
 */

const utf8Encoder = new TextEncoder();

/** Byte count of the string's UTF-8 encoding (lone surrogates count 3 bytes, like TextEncoder). */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).length;
}

/** Bytes a single `for...of` code point occupies in UTF-8 (matches TextEncoder, including lone surrogates). */
function codePointUtf8Size(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  return cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
}

/** Truncates to at most `maxBytes` UTF-8 bytes without splitting a code point; never appends an ellipsis. */
export function truncateUtf8ToBytes(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = codePointUtf8Size(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

/**
 * Truncates by UTF-8 bytes, reserving room for a trailing `…` (3 bytes) and appending it.
 * Strings that already fit are returned unchanged (no ellipsis); maxBytes <= 0 yields "".
 */
export function truncateUtf8WithEllipsis(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (utf8ByteLength(value) <= maxBytes) return value;
  const ellipsis = "…";
  const budget = Math.max(0, maxBytes - utf8ByteLength(ellipsis));
  let out = "";
  let used = 0;
  for (const ch of value) {
    const size = codePointUtf8Size(ch);
    if (used + size > budget) break;
    out += ch;
    used += size;
  }
  return out + ellipsis;
}
