/**
 * Pure display-text redaction for the desktop presence bridge (`src/domain/presence-redact.ts`).
 *
 * Reuses the hardened credential rule set in `./redact.ts` (R-02: AWS/Stripe keys, JWT,
 * Basic auth, URL passwords, Feishu webhooks, JSON quoted keys, ...). This module adds only
 * the presence-specific complement: raw Authorization header values, short legacy `sk-`
 * values, and absolute file paths (Windows drive, UNC, forward-slash POSIX). Every hit is
 * replaced in place so ordinary summary text survives unchanged.
 *
 * Pure domain layer: imports only `./redact.ts`; no FS/HTTP/host dependencies.
 */
import { redactMetaString } from "./redact.ts";

export const PRESENCE_CREDENTIAL_PLACEHOLDER = "[已隐藏]";
export const PRESENCE_PATH_PLACEHOLDER = "[路径已隐藏]";

const DOMAIN_MARKER = /〔已脱敏:[^〕\r\n]+〕/g;
const AUTHORIZATION_HEADER =
  /\b((?:proxy-)?authorization)["']?[ \t]*[:=：][ \t]*(?!(?:(?:Bearer|Basic)[ \t]+)?\[已隐藏\])(?:(?:Bearer|Basic)[ \t]+)?(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;，；}\]]+)/gi;
const BEARER_TOKEN = /\b(Bearer)[ \t]+[^\s,;，；"']+/gi;
const SHORT_SK_KEY = /\bsk-[A-Za-z0-9_-]{12,}\b/g;
const UNC_PATH = /(?<![A-Za-z0-9_:/])(?:\\\\|\/\/)[^\s\\/"'<>|,;，。；）)\]]+[\\/][^\s"'<>|,;，。；）)\]]+/g;
const WINDOWS_DRIVE_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\s"'<>|,;，。；）)\]]+/g;
const POSIX_ABSOLUTE_PATH = /(^|[\s"'(\[{=,，；、:：])((?:\/[^\s/\\"'<>|,;，。；）)\]]+){2,})/g;
const CJK_SENTENCE_BREAK = new Set(["，", "。", "；", "！", "？", "、", "）", "】", "」", "』"]);
const QUOTE_CLOSERS: Readonly<Record<string, string>> = { "\"": "\"", "'": "'", "“": "”", "‘": "’", "`": "`" };

/**
 * Runs the domain rules period-by-period outside quoted strings. The domain value grammar
 * treats unquoted runs up to whitespace as one value, so without this split a Chinese comma
 * directly followed by ordinary prose ("token=abc，请确认") would swallow the prose too.
 */
function redactDomainText(text: string): string {
  let out = "";
  let buffer = "";
  let closingQuote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (closingQuote !== null) {
      buffer += ch;
      if (ch === "\\" && i + 1 < text.length) {
        buffer += text[i + 1]!;
        i += 1;
      } else if (ch === closingQuote) {
        closingQuote = null;
      }
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(QUOTE_CLOSERS, ch)) {
      let opensQuote = ch !== "'";
      if (ch === "'") {
        const before = text.slice(0, i).trimEnd();
        opensQuote = before.length === 0 || /[=:：(\[{,，、]$/.test(before);
      }
      if (opensQuote) closingQuote = QUOTE_CLOSERS[ch]!;
      buffer += ch;
      continue;
    }
    if (CJK_SENTENCE_BREAK.has(ch)) {
      out += redactMetaString(buffer, 0);
      out += ch;
      buffer = "";
    } else {
      buffer += ch;
    }
  }
  return buffer.length > 0 ? out + redactMetaString(buffer, 0) : out;
}

/**
 * Redacts credentials and absolute paths in one free-text summary.
 * Idempotent: already-redacted placeholders pass through unchanged.
 */
export function redactPresenceText(raw: string): string {
  if (typeof raw !== "string" || raw.length === 0) return "";
  let out = raw.replace(AUTHORIZATION_HEADER, `$1=${PRESENCE_CREDENTIAL_PLACEHOLDER}`);
  out = redactDomainText(out).replace(DOMAIN_MARKER, PRESENCE_CREDENTIAL_PLACEHOLDER);
  out = out.replace(BEARER_TOKEN, `$1 ${PRESENCE_CREDENTIAL_PLACEHOLDER}`);
  out = out.replace(SHORT_SK_KEY, PRESENCE_CREDENTIAL_PLACEHOLDER);
  out = out.replace(UNC_PATH, PRESENCE_PATH_PLACEHOLDER);
  out = out.replace(WINDOWS_DRIVE_PATH, PRESENCE_PATH_PLACEHOLDER);
  out = out.replace(POSIX_ABSOLUTE_PATH, `$1${PRESENCE_PATH_PLACEHOLDER}`);
  return out;
}
