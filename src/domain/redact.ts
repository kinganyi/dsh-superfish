/**
 * Pure Domain Credential Redaction & Text Sanitization (`src/domain/redact.ts`).
 *
 * Implements the ordered credential redaction pipeline: the 11 original rules (superset of
 * frozen `fish_corpus_redact.py`) followed by hardened patterns for cloud secret keys, JWT,
 * Basic auth, URL-embedded passwords and Feishu/Lark bot webhooks. Assignment rules keep the
 * strict natural-language gate so ordinary prose (e.g. "the token is invalid") is never rewritten.
 * Pure domain layer: depends ONLY on `./hashing.ts` (SHA-256). Zero SQLite/HTTP/FS/host imports.
 */
import { sha256Hex } from "./hashing.ts";

export interface RedactRule {
  readonly name: string;
  readonly pattern: RegExp;
  /**
   * Optional gate for a deliberately broad pattern. A match that fails is left
   * untouched (and uncounted); scanning continues after that match.
   */
  readonly accept?: (match: RegExpExecArray) => boolean;
}

export const DEFAULT_MAX_CORPUS_CHARS = 200_000;
export const DEFAULT_MAX_META_CHARS = 1_024;

// Credential capture deliberately uses the loose natural-language form (it has its own
// length/charset/context checks); corpus and metadata redaction use the strict default
// so ordinary explanation sentences are never rewritten. Explicit assignments and quoted
// values are still redacted in full (including short values and missing closing quotes).
export const TOKEN_LABEL = /(?:\b[A-Za-z_][A-Za-z0-9_]{0,63})?(?:api[ _-]?key|access[ _-]?token|token|secret|密钥|令牌)/i;
export const PASSWORD_LABEL = /(?:password|passwd|pwd|密码|口令)/i;
/** Cloud/secret-key assignments that the original generic labels did not span (e.g. `AWS_SECRET_ACCESS_KEY=`). */
const SECRET_KEY_LABEL = /(?:\b[A-Za-z_][A-Za-z0-9_]{0,48})?(?:secret[ _-]?(?:access[ _-]?)?key|client[ _-]?secret)/i;

export interface CredentialAssignmentOptions {
  /**
   * How copulas (`是` / `为` / `is`) are handled. "strict" (the default) requires a
   * quoted or clearly credential-like value. "loose" is the capture-only legacy form.
   * Explicit `=`, `:`, `：` assignments always match the full value.
   */
  readonly naturalLanguage?: "strict" | "loose";
}

const SEP_STRONG = /["']?[ \t]*[=:：][ \t]*(?:\r?\n[ \t]*)?/;
const SEP_COPULA = /["']?[ \t]*(?:是|为|\bis\b)(?:[ \t]*[=:：])?[ \t]*(?:\r?\n[ \t]*)?/;
const VALUE = /(?:"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|[^\s"'“‘\x60]+)/;
// Copulas only take quoted values or a single ASCII graphic run; CJK prose after a copula
// therefore never matches at all, instead of being swallowed and later rejected.
const COPULA_VALUE_STRICT = /(?:"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|[\x21-\x7e]+)/;
const QUOTE_START = /^["'“‘\x60]/;
const SENTENCE_TAIL = /[.,;:!?]+$/u;
// Common technical prose like "base64-encoded" / "256-bit" must stay readable.
const PROSE_TOKEN = /^(?:(?:utf|sha|md|ip|http|tls|ssl|base|oauth|rs|aes|ec|hmac|bcrypt|argon|v)\d+(?:[-_][a-z0-9]+)?|\d+(?:[._-]\d+)*(?:[-_](?:bit|bits|bytes?|chars?|characters?|kb|mb|gb|tb|px|ms|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?|percent|times?)))$/i;

/**
 * Whether the value after a natural-language copula is clearly a credential rather than
 * prose. Quoted values are always accepted (the quote is an explicit assignment marker).
 * Unquoted values need to be ASCII and token-like: 8+ characters with mixed case,
 * letters + digits, or a password-ish symbol (short 6–7 char forms require letters,
 * digits and an uppercase letter). Plain words such as "invalid", "required",
 * "密码是用于登录的" (CJK) and "the token is base64-encoded" are left alone.
 */
export function looksLikeCredentialValue(raw: string): boolean {
  if (QUOTE_START.test(raw)) return raw.length >= 2;
  const value = raw.replace(SENTENCE_TAIL, "");
  if (value.length < 6 || value.length > 2048 || !/^[\x21-\x7e]+$/.test(value)) return false;
  if (/^\d+$/.test(value)) return true;
  if (PROSE_TOKEN.test(value)) return false;
  const hasLower = /[a-z]/.test(value);
  const upperCount = (value.match(/[A-Z]/g) ?? []).length;
  const hasDigit = /\d/.test(value);
  const hasSymbol = /[^A-Za-z0-9]/.test(value);
  const hasPasswordSymbol = /[^A-Za-z0-9\-_.]/.test(value);
  const mixedCase = hasLower && (upperCount >= 2 || (/^[a-z]/.test(value) && upperCount >= 1));
  if (value.length < 8) return hasDigit && hasLower && upperCount >= 1;
  if (mixedCase) return true;
  if (hasDigit && (hasLower || hasSymbol)) return true;
  if (hasPasswordSymbol && (hasLower || hasDigit)) return true;
  return false;
}

/**
 * Builds the assignment matcher for a credential label. Capture groups:
 *   1 = label, 2 = value after `=`/`:`/`：`, 3 = value after a copula (`是`/`为`/`is`).
 * Strict redaction consumers must also consult `looksLikeCredentialValue` for group 3;
 * the built-in `REDACT_RULES` apply that gate through `RedactRule.accept`.
 */
export function credentialAssignment(label: RegExp, options: CredentialAssignmentOptions = {}): RegExp {
  const strict = (options.naturalLanguage ?? "strict") !== "loose";
  const copulaValue = strict ? COPULA_VALUE_STRICT : VALUE;
  return new RegExp(
    "(" + label.source + ")(?:" + SEP_STRONG.source + "(" + VALUE.source + ")|"
      + SEP_COPULA.source + "(" + copulaValue.source + "))",
    "ig",
  );
}

const acceptCredentialAssignment = (match: RegExpExecArray): boolean =>
  match[2] !== undefined || looksLikeCredentialValue(match[3] ?? "");

/**
 * Basic-auth payloads are base64 credentials. Reject dictionary prose ("Basic authentication")
 * so documentation text is not rewritten: accept only values with base64 signals (digit, `+`, `/`,
 * `=`) or genuinely mixed-case runs, and never a plain capitalized English word.
 */
function acceptBasicAuth(match: RegExpExecArray): boolean {
  const value = match[0].replace(/^Basic[ \t]+/i, "");
  if (value.length < 8 || /^[A-Z]?[a-z]+$/.test(value)) return false;
  return /[0-9+/=]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value));
}

/**
 * Ordered credential redaction rules (the 11 legacy rules retained in order + hardened formats).
 * Always executed in order; every match is replaced with `〔已脱敏:<ruleName>〕`.
 */
export const REDACT_RULES: readonly RedactRule[] = Object.freeze([
  Object.freeze({
    name: "fish_token",
    pattern: /fsh_[A-Za-z0-9_-]{20,}/g,
  }),
  Object.freeze({
    name: "openai_key",
    // `sk-…` plus Stripe-style `sk_live_` / `sk_test_` / `rk_live_` secret keys.
    pattern: /(?:sk-[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,})/g,
  }),
  Object.freeze({
    name: "github_token",
    pattern: /(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g,
  }),
  Object.freeze({
    name: "aws_access_key",
    pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  }),
  Object.freeze({
    name: "secret_key_assignment",
    pattern: credentialAssignment(SECRET_KEY_LABEL),
    accept: acceptCredentialAssignment,
  }),
  Object.freeze({
    name: "jwt",
    // Compact JWS: base64url header (`eyJ…`) + payload + signature. Bearer-prefixed JWTs are
    // already consumed by `bearer_token`; this closes bare-copy variants.
    pattern: /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])/g,
  }),
  Object.freeze({
    name: "basic_auth",
    pattern: /\bBasic[ \t]+[A-Za-z0-9+/]{8,}={0,2}/g,
    accept: acceptBasicAuth,
  }),
  Object.freeze({
    name: "url_password",
    // Redact only the password segment of `scheme://user:password@host`, preserving the URL.
    pattern: /(?<=[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/@:]{1,64}:)[^\s/:@]{2,128}(?=@)/gi,
  }),
  Object.freeze({
    name: "feishu_webhook",
    pattern: /(?:https?:\/\/)?open\.(?:feishu\.cn|larksuite\.com)\/open-apis\/bot\/v2\/hook\/[A-Za-z0-9-]{16,}/gi,
  }),
  Object.freeze({
    name: "private_key",
    pattern: /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY-----/g,
  }),
  Object.freeze({
    name: "private_key_orphan",
    pattern: /-----BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY-----[\s\S]*$/g,
  }),
  Object.freeze({
    name: "private_key_bare",
    pattern: /BEGIN (?:[A-Z0-9]{1,16} ){0,3}PRIVATE KEY/g,
  }),
  Object.freeze({
    name: "base64_blob",
    pattern: /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{400,}={0,2}(?![A-Za-z0-9+/=])/g,
  }),
  Object.freeze({
    name: "bearer_token",
    pattern: /\bBearer\s+\S{8,}/gi,
  }),
  Object.freeze({
    name: "token_env",
    pattern: credentialAssignment(TOKEN_LABEL),
    accept: acceptCredentialAssignment,
  }),
  Object.freeze({
    name: "password",
    pattern: credentialAssignment(PASSWORD_LABEL),
    accept: acceptCredentialAssignment,
  }),
]);

export interface RedactCorpusResult {
  readonly storedText: string;
  readonly rawSha256: string;
  readonly storedSha256: string;
  readonly chars: number;
  readonly redactedCount: number;
  readonly matchedRules: readonly string[];
  readonly truncated: boolean;
}

function applyAllRules(input: string): {
  readonly text: string;
  readonly redactedCount: number;
  readonly matchedRules: readonly string[];
} {
  let text = input;
  let redactedCount = 0;
  const matchedRules: string[] = [];

  for (const rule of REDACT_RULES) {
    // Clone RegExp per invocation so `lastIndex` never leaks across calls.
    const re = new RegExp(rule.pattern.source, rule.pattern.flags);
    let ruleHits = 0;
    const replacement = `〔已脱敏:${rule.name}〕`;
    let nextText = "";
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      if (rule.accept && !rule.accept(match)) continue;
      nextText += text.slice(lastIndex, match.index) + replacement;
      lastIndex = match.index + match[0].length;
      ruleHits += 1;
    }
    if (ruleHits > 0) {
      nextText += text.slice(lastIndex);
      text = nextText;
      redactedCount += ruleHits;
      matchedRules.push(rule.name);
    }
  }

  return { text, redactedCount, matchedRules };
}

/**
 * Redacts raw corpus segment text through all 11 rules and enforces max length.
 *
 * Order of operations (strictly preserved for auditability):
 *  1. Compute `rawSha256 = sha256Hex(raw)` over the original unredacted string.
 *  2. Run all 11 ordered redaction rules, counting hits and recording matched rule names.
 *  3. If `maxChars > 0` and text exceeds `maxChars`, truncate and mark `truncated = true`.
 *  4. Compute `storedSha256 = sha256Hex(storedText)` over the final persisted string.
 */
export function redactCorpusText(
  raw: string,
  maxChars: number = DEFAULT_MAX_CORPUS_CHARS,
): RedactCorpusResult {
  const rawSha256 = sha256Hex(raw);
  const { text, redactedCount, matchedRules } = applyAllRules(raw);
  const effectiveMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;

  let storedText = text;
  let truncated = false;
  if (effectiveMax > 0 && storedText.length > effectiveMax) {
    storedText = storedText.slice(0, effectiveMax);
    truncated = true;
  }

  const storedSha256 = sha256Hex(storedText);
  return {
    storedText,
    rawSha256,
    storedSha256,
    chars: storedText.length,
    redactedCount,
    matchedRules,
    truncated,
  };
}

/**
 * Redacts short metadata strings (session title, cwd, tool_summary, etc.).
 * Returns `""` for `null` / `undefined`.
 */
export function redactMetaString(
  raw: string | null | undefined,
  maxChars: number = DEFAULT_MAX_META_CHARS,
): string {
  if (raw == null || raw.length === 0) return "";
  const { text } = applyAllRules(raw);
  const effectiveMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 0;
  if (effectiveMax > 0 && text.length > effectiveMax) {
    return text.slice(0, effectiveMax);
  }
  return text;
}
