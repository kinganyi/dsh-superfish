/**
 * Unicode code point safe text slicing helpers for corpus previews.
 *
 * JavaScript string indices are UTF-16 code units. A supplementary character such as
 * "😀" or "𝄞" is stored as a surrogate pair (length 2); cutting at its midpoint yields
 * a lone surrogate (U+D800..U+DFFF) which cannot be encoded as UTF-8 and is not a
 * character. Every preview slice in the corpus read path goes through these helpers.
 */

export function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

export function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

/** True when the text contains an unpaired surrogate code unit. */
export function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

/** Number of Unicode code points (surrogate pairs count once). */
export function countCodePoints(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isHighSurrogate(code) && i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) i += 1;
    n += 1;
  }
  return n;
}

/**
 * Slice [start, end) in UTF-16 code units without ever cutting a surrogate pair.
 *
 * A start boundary that falls inside a pair skips forward past the pair's low surrogate
 * (never widening the slice to the left); an end boundary that falls inside a pair steps
 * back to the pair's first code unit. The result therefore never contains a lone surrogate
 * and its length never exceeds the requested budget (`e - s <= end - start`).
 * When the adjusted boundaries cross, the result is "".
 */
export function sliceCodePoints(text: string, start = 0, end = text.length): string {
  const wantedStart = Math.max(0, Math.min(text.length, Math.trunc(start)));
  let s = wantedStart;
  let e = Math.max(wantedStart, Math.min(text.length, Math.trunc(end)));
  if (s > 0 && s < text.length && isLowSurrogate(text.charCodeAt(s))) s += 1;
  if (e > 0 && e < text.length && isLowSurrogate(text.charCodeAt(e))) e -= 1;
  if (e < s) return "";
  return text.slice(s, e);
}

/** Prefix slice of at most `maxUnits` UTF-16 code units, never splitting a pair. */
export function truncateCodePoints(text: string, maxUnits: number): string {
  if (!Number.isFinite(maxUnits) || maxUnits < 0) return "";
  if (text.length <= maxUnits) return text;
  return sliceCodePoints(text, 0, Math.trunc(maxUnits));
}

/**
 * Cap text by Unicode code points: when it exceeds `maxChars`, keep the first `maxChars - 1`
 * code points and append one `…`. Never splits a surrogate pair.
 * (Formerly duplicated as a private `truncateCodePoints` in the change-ledger view and service.)
 */
export function truncateCodePointsWithEllipsis(value: string, maxChars: number): string {
  const chars = Array.from(value);
  if (chars.length <= maxChars) return value;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

/**
 * Whitespace-collapsed single-line snippet of at most `maxLen` UTF-16 code units. The cut is
 * code-point safe: a boundary inside a surrogate pair steps back to the pair's first code unit
 * (so the result is at most one code unit shorter, never a lone surrogate). Truncation appends
 * one `…`; untruncated text is returned unchanged after whitespace collapsing.
 *
 * This is the single authoritative implementation: `search-provenance.ts` re-exports it as
 * `makeSnippet` for every existing caller, and `makeSnippetCodePointSafe` is a thin alias.
 */
export function makeSnippet(text: string, maxLen = 180): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= maxLen ? clean : `${truncateCodePoints(clean, maxLen)}…`;
}

/** Backwards-compatible alias of `makeSnippet`; both names now share the code-point-safe cut. */
export const makeSnippetCodePointSafe = makeSnippet;
