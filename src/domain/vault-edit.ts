/**
 * Pure helpers for the Personal Knowledge Base (Vault) editor:
 *  - strict relative `.md` path validation (Windows-safe, no traversal / reserved names)
 *  - strict UTF-8 / BOM / EOL detection & lossless re-encoding
 *  - raw frontmatter boundary splitting (byte-preserving body replacement)
 *
 * Layer 2 pure domain module: zero Node / DOM dependencies.
 */

export type VaultEolStyle = "lf" | "crlf";

export type VaultPathValidation =
  | { readonly ok: true; readonly relPath: string }
  | { readonly ok: false; readonly code: string; readonly message: string };

const RESERVED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([".superfish", ".git", ".tmp"]);
const WINDOWS_DEVICE_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const MAX_SEGMENT_LENGTH = 120;
const MAX_REL_PATH_LENGTH = 240;

function pathFail(code: string, message: string): VaultPathValidation {
  return { ok: false, code, message };
}

/**
 * Validates a user supplied vault-relative Markdown path.
 * Accepts `\` or `/` separators, normalizes to `/`, requires a `.md` suffix (case-insensitive),
 * and rejects absolute/UNC/drive paths, dot segments, control characters, Windows illegal names,
 * reserved device names, trailing dots/spaces and internal `.superfish` / `.git` / `.tmp` folders.
 */
export function validateVaultRelPath(raw: unknown): VaultPathValidation {
  if (typeof raw !== "string") return pathFail("EMPTY_PATH", "文件路径不能为空");
  // Deliberately do NOT trim: a trailing space is an illegal Windows filename and must be
  // reported (not silently fixed), so what the owner typed is exactly what is validated.
  const value = raw;
  if (value.trim().length === 0) return pathFail("EMPTY_PATH", "文件路径不能为空");
  if (CONTROL_CHARS_RE.test(value)) {
    return pathFail("CONTROL_CHARS", "文件路径不能包含控制字符");
  }
  if (/^[A-Za-z]:/.test(value) || value.startsWith("\\\\") || value.startsWith("//") || value.startsWith("/")) {
    return pathFail("ABSOLUTE_PATH_REJECTED", "只允许知识库内的相对路径");
  }
  const normalized = value.replace(/\\/g, "/");
  if (normalized.endsWith("/")) return pathFail("EMPTY_SEGMENT", "文件路径不能以 / 结尾");
  if (normalized.length > MAX_REL_PATH_LENGTH) {
    return pathFail("PATH_TOO_LONG", `文件路径过长（上限 ${MAX_REL_PATH_LENGTH} 字符）`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return pathFail("EMPTY_SEGMENT", "文件路径不能包含空路径段");
    if (seg === "." || seg === "..") return pathFail("PATH_TRAVERSAL", "文件路径不能包含 . 或 .. 路径段");
    if (WINDOWS_ILLEGAL_CHARS_RE.test(seg)) {
      return pathFail("INVALID_FILENAME_CHARS", `文件名包含非法字符：${seg}`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return pathFail("TRAILING_DOT_SPACE", `文件名不能以点或空格结尾：${seg}`);
    }
    if (seg.length > MAX_SEGMENT_LENGTH) {
      return pathFail("SEGMENT_TOO_LONG", `路径段过长（上限 ${MAX_SEGMENT_LENGTH} 字符）：${seg}`);
    }
    const lower = seg.toLowerCase();
    if (RESERVED_DIRECTORY_NAMES.has(lower)) {
      return pathFail("RESERVED_DIRECTORY", `不能使用保留目录名：${seg}`);
    }
    const stem = lower.split(".")[0] ?? "";
    if (WINDOWS_DEVICE_NAME_RE.test(stem)) {
      return pathFail("RESERVED_DEVICE_NAME", `不能使用 Windows 保留设备名：${seg}`);
    }
  }
  if (!/\.md$/i.test(normalized)) {
    return pathFail("NOT_MARKDOWN", "知识库只接受 .md 文件");
  }
  return { ok: true, relPath: normalized };
}

/** Compares two vault-relative paths case-insensitively with `/` separators. */
export function vaultRelPathKey(relPath: string): string {
  return relPath.replace(/\\/g, "/").trim().toLowerCase();
}

/** Converts any newline style to LF and strips a leading BOM code point. */
export function toLfText(input: string): string {
  const noBom = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input;
  return noBom.replace(/\r\n?/g, "\n");
}

/** True when a JS string is safe round-trip UTF-8 (no unpaired surrogates). */
export function isValidUtf8String(input: unknown): input is string {
  if (typeof input !== "string") return false;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = input.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  // Defensive: UTF-8 encode/decode round-trip must be lossless for valid Unicode strings.
  try {
    const roundTrip = new TextDecoder("utf-8", { fatal: true }).decode(new TextEncoder().encode(input));
    return roundTrip === input;
  } catch {
    return false;
  }
}

export interface VaultDecodedText {
  /** Decoded text with BOM stripped, original EOL style preserved. */
  readonly text: string;
  readonly hasBom: boolean;
  readonly eol: VaultEolStyle;
}

export type VaultDecodeResult =
  | ({ readonly ok: true } & VaultDecodedText)
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Strictly decodes raw vault bytes. Invalid UTF-8 or mixed newline styles are rejected
 * (never silently replaced) so an edit can preserve bytes losslessly.
 */
export function decodeVaultBytes(buf: Uint8Array): VaultDecodeResult {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const payload = hasBom ? buf.subarray(3) : buf;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
  } catch {
    return { ok: false, code: "INVALID_UTF8", message: "文件不是有效的 UTF-8 文本，无法在编辑器中修改" };
  }
  if (CONTROL_CHARS_RE.test(text) && /[\u0000]/.test(text)) {
    return { ok: false, code: "BINARY_CONTENT", message: "文件包含 NUL 字节，疑似二进制文件，拒绝编辑" };
  }
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const bareCr = (text.match(/\r(?!\n)/g) ?? []).length;
  const bareLf = (text.match(/(?<!\r)\n/g) ?? []).length;
  if (bareCr > 0 || (crlf > 0 && bareLf > 0)) {
    return {
      ok: false,
      code: "VAULT_MIXED_EOL",
      message: "文件混用了多种换行风格，请先在外部编辑器统一为 LF 或 CRLF 后再编辑",
    };
  }
  return { ok: true, text, hasBom, eol: crlf > 0 ? "crlf" : "lf" };
}

/** Encodes LF-normalized text with the original BOM / EOL style. */
export function encodeVaultText(lfText: string, hasBom: boolean, eol: VaultEolStyle): Buffer {
  const lf = toLfText(lfText);
  const styled = eol === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
  return Buffer.from((hasBom ? "\uFEFF" : "") + styled, "utf8");
}

export interface RawFrontmatterSplit {
  readonly hasFrontmatter: boolean;
  /** Everything up to and including the closing fence line + its newline (original bytes as text). */
  readonly prefix: string;
  /** Markdown body after the closing fence, original EOL preserved. */
  readonly body: string;
}

/**
 * Splits leading YAML frontmatter from raw Markdown, preserving the original prefix verbatim
 * (same rules as `parseYamlFrontmatter`: first non-space-trim line `---`, closed by `---` or `...`).
 */
export function splitFrontmatterRaw(text: string): RawFrontmatterSplit {
  let pos = 0;
  let first = true;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    const contentEnd = nl < 0 ? text.length : nl;
    const lineEnd = nl < 0 ? text.length : nl + 1;
    const line = text.slice(pos, contentEnd).replace(/\r$/, "");
    const trimmed = line.trim();
    if (first) {
      if (trimmed !== "---") break;
      first = false;
    } else if (trimmed === "---" || trimmed === "...") {
      return { hasFrontmatter: true, prefix: text.slice(0, lineEnd), body: text.slice(lineEnd) };
    }
    if (nl < 0) break;
    pos = lineEnd;
  }
  return { hasFrontmatter: false, prefix: "", body: text };
}

/** Extracts only the editable Markdown body (frontmatter excluded) for `mode:"body"` UIs. */
export function extractVaultBodyText(text: string): string {
  return splitFrontmatterRaw(text).body;
}

/**
 * Joins a (possibly new) LF-normalized body onto the original frontmatter prefix.
 * `prefix` must be the exact original prefix; an existing trailing EOL is preserved.
 *
 * BUG-R9: a closing fence at EOF can legitimately have no trailing newline (`---\ntitle: T\n---`).
 * Appending the body verbatim used to glue it onto the fence (`---# Hello`) and destroy the YAML
 * boundary. Insert the missing separator using the prefix's own EOL style so CRLF (Windows)
 * documents stay uniformly CRLF. An empty body is a no-op and keeps the prefix byte-identical.
 */
export function joinFrontmatterPrefixWithBody(prefix: string, lfBody: string): string {
  if (prefix.length === 0) return lfBody;
  if (lfBody.length === 0) return prefix;
  if (prefix.endsWith("\n")) return prefix + lfBody;
  const eol = prefix.includes("\r\n") ? "\r\n" : "\n";
  return prefix + eol + lfBody;
}
