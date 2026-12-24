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
const VALUE = /(?:"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|[^\s"'“‘\x60，。；、！？：（）【】《》]+)/;
// Copulas take quoted values, a single ASCII graphic run, or an unquoted CJK/alnum run
// (bounded to 64 chars and stopping before whitespace or any sentence punctuation so
// trailing explanation text such as "，请牢记" is never swallowed).
const COPULA_VALUE_STRICT = /(?:"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|[\x21-\x7e]+|[\u4e00-\u9fff][\u4e00-\u9fffA-Za-z0-9]{0,63})/;
const QUOTE_START = /^["'“‘\x60]/;
const SENTENCE_TAIL = /[.,;:!?]+$/u;
// Common technical prose like "base64-encoded" / "256-bit" must stay readable.
const PROSE_TOKEN = /^(?:(?:utf|sha|md|ip|http|tls|ssl|base|oauth|rs|aes|ec|hmac|bcrypt|argon|v)\d+(?:[-_][a-z0-9]+)?|\d+(?:[._-]\d+)*(?:[-_](?:bit|bits|bytes?|chars?|characters?|kb|mb|gb|tb|px|ms|secs?|seconds?|mins?|minutes?|hours?|days?|weeks?|months?|years?|percent|times?)))$/i;

/**
 * Non-secret placeholder / documentation words that commonly appear after a copula
 * (`password is required`, `the token is invalid`, `SECRET_KEY is a configuration name`).
 * Compared case-insensitively; real weak secrets such as `abc123` / `hunter2` are never listed here.
 */
const NON_SECRET_WORDS: ReadonlySet<string> = new Set([
  "true", "false", "null", "nil", "none", "undefined", "yes", "no", "unknown",
  "example", "placeholder", "required", "invalid", "configuration", "config", "optional",
  "mandatory", "missing", "empty", "expired", "wrong", "incorrect", "string", "value",
  "number", "integer", "boolean", "object", "array", "field", "parameter", "param",
  "setting", "settings", "option", "enabled", "disabled", "needed", "used", "same",
  "default", "changeme", "change-me", "change_me", "your-password", "your_password",
  "yourpassword", "template", "variable", "reference", "deprecated", "readonly",
  "must", "should", "shall", "will", "would", "could", "might", "have", "been",
  "this", "that", "with", "from", "your", "their", "there", "here", "only", "just",
]);
const TEMPLATE_PLACEHOLDER = /^(?:\$\{[^}]*\}|\{\{[^}]*\}\}|<[^>]+>)$/i;
const CODE_ENV_REFERENCE = /^(?:process\.env|import\.meta\.env|os\.environ|env)\.[A-Za-z_][A-Za-z0-9_]*$/i;
const DOTTED_IDENTIFIER_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
const CJK_PROSE_VALUE = /^(?:否|不|怎么|怎样|如何|什么|谁|哪)|(?:用于|用来|请|设置|意思|的$|[\s\p{P}])/u;

/**
 * Whether the value after a natural-language copula (`是` / `为` / `is`) is a credential.
 * The label itself already declares the secret context, so an unquoted value only needs
 * length >= 4 (>= 3 for CJK runs) and to not be a common placeholder/prose word or code
 * reference (`process.env.API_KEY`). Quoted values remain accepted from length >= 2.
 */
export function looksLikeCredentialValue(raw: string): boolean {
  if (QUOTE_START.test(raw)) return raw.length >= 2;
  const value = raw.replace(SENTENCE_TAIL, "");
  if (value.length > 2048) return false;
  if (TEMPLATE_PLACEHOLDER.test(value)) return false;
  if (/[^\x21-\x7e]/.test(value)) {
    if (value.length < 3 || value.length > 64) return false;
    if (!/^[\u4e00-\u9fffA-Za-z0-9]+$/.test(value)) return false;
    return !CJK_PROSE_VALUE.test(value);
  }
  if (value.length < 4 || !/^[\x21-\x7e]+$/.test(value)) return false;
  if (NON_SECRET_WORDS.has(value.toLowerCase())) return false;
  if (PROSE_TOKEN.test(value)) return false;
  if (CODE_ENV_REFERENCE.test(value) || DOTTED_IDENTIFIER_PATH.test(value)) return false;
  return true;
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

const acceptCredentialAssignment = (match: RegExpExecArray): boolean => {
  if (match[2] !== undefined) {
    // Explicit `=` / `:` / `：` assignment: redact even short values, but never rewrite
    // environment lookups or dotted property references (`apiKey = process.env.API_KEY`).
    const unquoted = match[2]
      .replace(/^["'“‘\x60]|["'”’\x60]$/g, "")
      .replace(/[;,\s，。；]+$/u, "");
    return !CODE_ENV_REFERENCE.test(unquoted) && !DOTTED_IDENTIFIER_PATH.test(unquoted);
  }
  return looksLikeCredentialValue(match[3] ?? "");
};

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
    // `sk-…` (>=20 suffix chars, excluding hyphenated library words like `sk-learn`/`sk-image`),
    // `sk-proj-…` / `sk-ant-…` prefixes, plus Stripe-style `sk_live_` / `sk_test_` / `rk_live_` keys.
    pattern: /(?:\bsk-(?:proj|ant)-[A-Za-z0-9_-]{16,}|\bsk-(?!learn(?:-|$)|image(?:-|$))[A-Za-z0-9_-]{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9_-]{16,})(?![A-Za-z0-9_-])/g,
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
    // Long token payload only: never swallow trailing CJK sentence punctuation or `${VAR}` templates.
    pattern: /\bBearer[ \t]+(?!\$\{)[A-Za-z0-9._~+/=-]{20,}(?![A-Za-z0-9._~+/=-])/gi,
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

/**
 * Supplemental P0-08 rules applied by `applyAllRules` after `REDACT_RULES`.
 * Kept separate from the exported `REDACT_RULES` array so its historical 16-name ordered
 * contract (asserted by corpus-v3 gates) stays byte-for-byte compatible, while markers
 * keep the unified `〔已脱敏:<ruleName>〕` shape (also stripped by `presence-redact.ts`).
 */
const BARE_KEY_LABEL_SOURCE =
  "(?<![A-Za-z0-9_])(?:[A-Za-z_][A-Za-z0-9_]*[_-])?(?:api[_-]?key|secret[_-]?key|access[_-]?key|api|key)(?![A-Za-z0-9_])";

const SUPPLEMENTAL_REDACT_RULES: readonly RedactRule[] = Object.freeze([
  Object.freeze({
    name: "slack_token",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{15,}(?![A-Za-z0-9-])/g,
  }),
  Object.freeze({
    name: "google_api_key",
    pattern: /\bAIza[0-9A-Za-z_-]{35,}(?![0-9A-Za-z_-])/g,
  }),
  Object.freeze({
    name: "key_api_assignment",
    pattern: new RegExp(
      "(?:" + BARE_KEY_LABEL_SOURCE + "[ \\t]*[:=：][ \\t]*[\"']?([A-Za-z0-9_\\-+/=]{16,})"
        + "|" + BARE_KEY_LABEL_SOURCE + "[ \\t]+([A-Za-z0-9+/]{20,}={0,2})(?![A-Za-z0-9+/=]))",
      "gi",
    ),
    accept: (match: RegExpExecArray) => {
      // Branch 1 (`=` / `:` / `：` separator) captures group 1; branch 2 (whitespace separator) captures group 2.
      if (match[1] !== undefined) {
        const strongValue = match[1];
        if (/^(.)\1+$/.test(strongValue)) return false;
        if (/^[a-z]+(?:_[a-z]+)+$/.test(strongValue)) return false;
        if (/^[a-z]+(?:[A-Z][a-z]+){2,}$/.test(strongValue)) return false;
        if (NON_SECRET_WORDS.has(strongValue.toLowerCase())) return false;
        return /\d/.test(strongValue) || /[A-Z]/.test(strongValue) || strongValue.length >= 32;
      }
      const spacedValue = match[2] ?? "";
      if (spacedValue.length < 20) return false;
      return (/\d/.test(spacedValue) && /[A-Za-z]/.test(spacedValue)) || spacedValue.length >= 32;
    },
  }),
  Object.freeze({
    name: "labeled_sk_token",
    // Explicitly labelled `token sk-...` / `密钥 sk-...` (16+ suffix chars): label supplies
    // the credential context, while bare `sk-` still requires >=20 chars.
    pattern: /(?<![A-Za-z0-9_])(?:token|api[_-]?key|secret|密钥|令牌)[ \t]+sk-[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/gi,
  }),
  Object.freeze({
    name: "password_space",
    // Space-separated password notation (`密码 hunter2`, `password abc123`): ASCII tokens
    // of 4–64 chars, excluding placeholder words; CJK prose after a space is never swallowed.
    pattern: new RegExp(
      "(?<![A-Za-z0-9_])(?:password|passwd|pwd|密码|口令)(?![A-Za-z0-9_])[ \\t]+"
        + "([A-Za-z0-9_~!@#$%^&*+=-]{4,64})(?![A-Za-z0-9_~!@#$%^&*+=-])",
      "gi",
    ),
    accept: (match: RegExpExecArray) => {
      const val = match[1] ?? "";
      return !NON_SECRET_WORDS.has(val.toLowerCase()) && !PROSE_TOKEN.test(val);
    },
  }),
]);

const ALL_ACTIVE_RULES: readonly RedactRule[] = Object.freeze([
  ...REDACT_RULES,
  ...SUPPLEMENTAL_REDACT_RULES,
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

  for (const rule of ALL_ACTIVE_RULES) {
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
 * Redacts raw corpus segment text through the ordered credential rules and enforces max length.
 *
 * Order of operations (strictly preserved for auditability):
 *  1. Compute `rawSha256 = sha256Hex(raw)` over the original unredacted string.
 *  2. Run the ordered redaction rules, counting hits and recording matched rule names.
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

/**
 * Unified credential detection for admission gates: returns true only when at least one
 * unredacted credential is present. Already-redacted markers (`〔已脱敏:...〕`) do not match,
 * so text that passed through `redactCorpusText` is idempotently clean.
 */
export function containsUnredactedCredential(text: string): boolean {
  if (typeof text !== "string" || text.length === 0) return false;
  return applyAllRules(text).redactedCount > 0;
}

export interface RedactTextOptions {
  readonly maxChars?: number;
  readonly pii?: "off" | "mask";
}

/**
 * Extended entry point (additive export; `redactCorpusText` signature stays untouched).
 * `pii: 'mask'` additionally masks mainland mobile numbers, 18-digit IDs and bank-card
 * numbers while keeping the first/last digits for recognition; emails are left readable.
 * Cold-start prompts sent to external models can opt into `pii: 'mask'`.
 */
export function redactTextWithOptions(raw: string, options: RedactTextOptions = {}): RedactCorpusResult {
  const rawSha256 = sha256Hex(raw);
  const base = applyAllRules(raw);
  let text = base.text;
  let redactedCount = base.redactedCount;
  const matchedRules = [...base.matchedRules];

  if (options.pii === "mask") {
    const piiRules: ReadonlyArray<{ readonly name: string; readonly re: RegExp; readonly mask: (p1: string, p2: string) => string }> = [
      { name: "pii_id_card", re: /(?<![A-Za-z0-9])(\d{6})\d{8}(\d{3}[\dXx])(?![A-Za-z0-9])/g, mask: (p1, p2) => `${p1}********${p2}` },
      { name: "pii_mobile", re: /(?<![A-Za-z0-9])(1[3-9]\d)\d{4}(\d{4})(?![A-Za-z0-9])/g, mask: (p1, p2) => `${p1}****${p2}` },
      { name: "pii_bank_card", re: /(?<![A-Za-z0-9])(\d{4})\d{8,11}(\d{4})(?![A-Za-z0-9])/g, mask: (p1, p2) => `${p1}********${p2}` },
    ];
    for (const rule of piiRules) {
      const re = new RegExp(rule.re.source, rule.re.flags);
      let hits = 0;
      text = text.replace(re, (_full: string, p1: string, p2: string) => {
        hits += 1;
        return rule.mask(p1, p2);
      });
      if (hits > 0) {
        redactedCount += hits;
        matchedRules.push(rule.name);
      }
    }
  }

  const effectiveMax =
    options.maxChars !== undefined && Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : 0;
  let storedText = text;
  let truncated = false;
  if (effectiveMax > 0 && storedText.length > effectiveMax) {
    storedText = storedText.slice(0, effectiveMax);
    truncated = true;
  }
  return {
    storedText,
    rawSha256,
    storedSha256: sha256Hex(storedText),
    chars: storedText.length,
    redactedCount,
    matchedRules,
    truncated,
  };
}
