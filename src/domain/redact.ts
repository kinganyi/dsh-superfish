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
export const PASSWORD_LABEL = /(?:password|passwd|pwd|passphrase|密码|口令)/i;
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

// REV-FIX-A2: `＝` (full-width equals) and the URL percent-encoded separators `%3D` / `%3A`
// are the same assignment syntax as `=` / `:`. Also allow an optional JSON-escaped quote
// (`\"password\":…`) before the separator in a serialized JSON string.
const SEP_STRONG = /(?:\\?["'])?[ \t]*(?:[=:：＝]|%3[dDaA])[ \t]*(?:\r?\n[ \t]*)?/;
const SEP_COPULA = /(?:\\?["'])?[ \t]*(?:是|为|\bis\b)(?:[ \t]*[=:：＝])?[ \t]*(?:\r?\n[ \t]*)?/;
// REV-FIX-A2: accept up to 3 nested bracket layers around the value (e.g. `((Ab9xK2p))`).
// The extra alternatives are bounded and only apply to the ASCII round bracket family.
const PAREN_WRAPPED_VALUE_SOURCE =
  "\\([^()\\r\\n]{1,200}\\)"
  + "|\\((?:[^()\\r\\n]|\\([^()\\r\\n]{1,200}\\)){1,200}\\)"
  + "|\\((?:[^()\\r\\n]|\\([^()\\r\\n]{1,200}\\)|\\((?:[^()\\r\\n]|\\([^()\\r\\n]{1,200}\\)){1,200}\\)){1,200}\\)";
const WRAPPED_VALUE_SOURCE =
  PAREN_WRAPPED_VALUE_SOURCE + "|\\[[^\\[\\]\\r\\n]{1,200}\\]|\\{[^{}\\r\\n]{1,200}\\}|<[^<>\\r\\n]{1,200}>"
  + "|「[^「」\\r\\n]{1,200}」|【[^【】\\r\\n]{1,200}】|『[^『』\\r\\n]{1,200}』|《[^《》\\r\\n]{1,200}》|（[^（）\\r\\n]{1,200}）"
  + "|\\$\\{[^{}\\r\\n]{1,200}\\}";
const QUOTED_VALUE_SOURCE = String.raw`"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|\\"[^"\r\n]*?\\"|\\'[^'\r\n]*?\\'`;
// P0-08 R2: a bare value must stop before a stray closing bracket that has no matching opener
// inside the value — `(token=abc123)` must capture `abc123`, not `abc123)`, or the
// CODE_VALUE_SYNTAX gate would misread a sentence paren as function-call syntax and skip the
// redaction. Paired wrappers are still covered by WRAPPED_VALUE_SOURCE above.
const BARE_VALUE_SOURCE = "[^\\s\"'“‘\\x60，。；、！？：（）【】《》)\\]}]+";
const VALUE = new RegExp(`(?:${QUOTED_VALUE_SOURCE}|${WRAPPED_VALUE_SOURCE}|${BARE_VALUE_SOURCE})`);
// Copulas take quoted values, a single ASCII graphic run, or an unquoted CJK/alnum run
// (bounded to 64 chars and stopping before whitespace or any sentence punctuation so
// trailing explanation text such as "，请牢记" is never swallowed).
const COPULA_VALUE_STRICT = new RegExp(
  `(?:${QUOTED_VALUE_SOURCE}|${WRAPPED_VALUE_SOURCE}|[A-Za-z0-9][\\u4e00-\\u9fffA-Za-z0-9]{1,63}|[\\x21-\\x7e]+|[\\u4e00-\\u9fff][\\u4e00-\\u9fffA-Za-z0-9]{0,63})`,
);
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
  // TypeScript / language keywords and type names (`token: string`, `secret: boolean`).
  "any", "void", "never", "symbol", "bigint", "type", "interface", "const", "let",
  "var", "enum", "class", "function", "typeof", "keyof", "import", "export", "async",
  "await", "return", "implements", "extends", "public", "private", "protected",
  // Ordinary English adjectives/nouns/verbs used after copulas or after a password label
  // in prose (`password is weak`, `token is valid`, `password reset instructions`).
  "weak", "weakly", "weaker", "strong", "stronger", "strength", "valid", "correct", "too",
  "right", "short", "shorter", "long", "longer", "length", "simple", "complex",
  "complexity", "easy", "hard", "secure", "insecure", "safe", "unsafe", "good", "bad",
  "better", "best", "worst", "common", "random", "unique", "reused", "shared",
  "personal", "plain", "plaintext", "cleartext", "hashed", "encrypted", "decrypted",
  "salted", "encoded", "base64", "masked", "hidden", "visible", "redacted",
  "unprotected", "stored", "saved", "cached", "cleared", "removed", "deleted",
  "revoked", "rotated", "refreshed", "renewed", "generated", "regenerated", "created",
  "updated", "changed", "modified", "set", "unset", "configured", "unconfigured",
  "initialized", "uninitialized", "defined", "present", "absent", "available",
  "unavailable", "active", "inactive", "locked", "unlocked", "verified", "unverified",
  "expiring", "expiry", "fresh", "stale", "leaked", "compromised", "exposed",
  "forgotten", "lost", "reset", "instructions", "instruction", "guidelines", "guide",
  "policy", "policies", "rule", "rules", "requirement", "requirements", "format",
  "pattern", "hint", "prompt", "column", "table", "name", "key", "very", "quite",
  "really", "often", "sometimes", "usually", "generally", "typically", "can", "may",
  "need", "needs", "want", "wants", "try", "tries", "enter", "provide", "supply",
  "input", "choose", "pick", "use", "using", "reuse", "change", "update", "rotate",
  "refresh", "revoke", "recover", "verify", "validate", "check", "confirm",
  "reenter", "re-enter", "forgot", "forget", "remember", "store", "save", "keep",
  "avoid", "prevent", "share", "expose", "leak", "always", "never", "still",
]);
const TEMPLATE_PLACEHOLDER = /^(?:\$\{[^}]*\}|\{\{[^}]*\}\}|<[^>]+>)$/i;
// P0-08 R2: a password/token value is often written inside a paired wrapper
// (`(hunter2)`, `「…」`, `【…】`, `<…>`, `${…}`). Strip one layer at a time before the
// value gates inspect the content; only a plain template/identifier placeholder is skipped.
const CREDENTIAL_WRAPPER_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["\"", "\""], ["'", "'"], ["“", "”"], ["‘", "’"], ["`", "`"],
  ["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"],
  ["「", "」"], ["【", "】"], ["『", "』"], ["《", "》"], ["（", "）"],
];
const TEMPLATE_PLACEHOLDER_WORD_RE =
  /^(?:password|passwd|pwd|passphrase|token|secret|api[_-]?key|access[_-]?token|your[-_ ]?(?:password|passwd|token|secret|key|name|value)|my[-_ ]?(?:password|passwd|token|secret|key|name)|value|name|example|sample|placeholder|changeme|change[-_]?me)$/i;

interface UnwrappedCredentialValue {
  readonly value: string;
  readonly quoted: boolean;
  readonly wrapped: boolean;
}

function unwrapCredentialValue(raw: string): UnwrappedCredentialValue {
  let value = raw.trim();
  let quoted = QUOTE_START.test(value);
  let wrapped = false;
  for (let depth = 0; depth < 8; depth += 1) {
    if (value.length >= 4 && value.startsWith("${") && value.endsWith("}")) {
      value = value.slice(2, -1).trim();
      wrapped = true;
      continue;
    }
    let hit = false;
    for (const [open, close] of CREDENTIAL_WRAPPER_PAIRS) {
      if (value.length >= open.length + close.length && value.startsWith(open) && value.endsWith(close)) {
        value = value.slice(open.length, value.length - close.length).trim();
        if (open === "\"" || open === "'" || open === "“" || open === "‘" || open === "`") quoted = true;
        else wrapped = true;
        hit = true;
        break;
      }
    }
    if (!hit) break;
  }
  if (quoted && QUOTE_START.test(value)) {
    value = value.slice(1).replace(/["'”’`]$/, "").trim();
  }
  return { value, quoted, wrapped };
}

/**
 * Whether a `<…>` / `${…}` / `{{…}}` wrapped value is only a template placeholder name
 * (`<your-token>`, `${TOKEN}`, `{token}`) rather than a real secret. Values that carry
 * high-entropy signals (digits, mixed case, symbols) are treated as real credential text.
 */
function isPlaceholderCore(inner: string): boolean {
  const text = inner.trim();
  if (text.length === 0) return true;
  if (/\s/.test(text)) return true;
  if (/[0-9]/.test(text)) return false;
  if (/[A-Z]/.test(text) && /[a-z]/.test(text)) return false;
  if (/[-_]/.test(text)) return true;
  if (/^[A-Z]+$/.test(text)) return true;
  return TEMPLATE_PLACEHOLDER_WORD_RE.test(text) || NON_SECRET_WORDS.has(text.toLowerCase());
}

function isTemplatePlaceholderLike(raw: string): boolean {
  const trimmed = raw.trim();
  if (!TEMPLATE_PLACEHOLDER.test(trimmed)) return false;
  let inner = trimmed;
  if (trimmed.startsWith("${") && trimmed.endsWith("}")) inner = trimmed.slice(2, -1);
  else if (trimmed.startsWith("{{") && trimmed.endsWith("}}")) inner = trimmed.slice(2, -2);
  else inner = trimmed.slice(1, -1);
  return isPlaceholderCore(inner);
}
const CODE_ENV_REFERENCE = /^(?:process\.env|import\.meta\.env|os\.environ|env)\.[A-Za-z_][A-Za-z0-9_]*$/i;
const CODE_ENV_LOOKUP = /^(?:process\.env|import\.meta\.env|os\.environ|Deno\.env|env)(?:\.|\[|$)/i;
const SHELL_ENV_REFERENCE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%)$/;
const DOTTED_IDENTIFIER_PATH = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/;
// Code syntax / call / lookup / type-union markers inside unquoted assignment values.
// Deliberately excludes `+`, `/`, `=`, `-`, `_`, `!` which appear in real base64 / token secrets.
const CODE_VALUE_SYNTAX = /[()[\]{}<>|]|=>|&&|\?\.|\$\{/;
// Pure lowercase snake_case identifier without digits (`column_name`, `token_type`).
const SNAKE_CASE_IDENTIFIER = /^[a-z]+(?:_[a-z]+)+$/;
// Bare code only: require a real word transition, not just arbitrary mixed case.
const CAMEL_CASE_IDENTIFIER = /^[a-z]+(?:[A-Z][a-z]+)+$/;
const CREDENTIAL_TYPE_NAME = /^(?:Password|Token|Secret|ApiKey|AccessToken|ClientSecret)$/;
const CJK_PROSE_VALUE = /^(?:否|不|怎么|怎样|如何|什么|谁|哪)|(?:用于|用来|请|设置|意思|的$|[\s\p{P}])/u;
// Common pure-CJK explanatory phrases that must never be turned into a credential.
const CJK_COMMON_NON_SECRET = /(?:不要告诉|别告诉|你的生日|我的生日|不能为空|不可为空|不用填|自动生成)/u;

function isCodeEnvReference(value: string): boolean {
  return CODE_ENV_REFERENCE.test(value) || CODE_ENV_LOOKUP.test(value);
}

/**
 * Whether the value after a natural-language copula (`是` / `为` / `is`) is a credential.
 * The label itself already declares the secret context, so an unquoted value only needs
 * length >= 4 (>= 3 for CJK runs) and to not be a common placeholder/prose word, English
 * dictionary adjective/noun (`weak`, `valid`, `strong`), or code reference (`process.env.API_KEY`,
 * `payload.token`, `getPassword()`). Quoted values remain accepted from length >= 2.
 */
export function looksLikeCredentialValue(raw: string): boolean {
  const unwrapped = unwrapCredentialValue(raw);
  if (unwrapped.quoted || QUOTE_START.test(raw)) return raw.length >= 2;
  const value = unwrapped.value.replace(SENTENCE_TAIL, "");
  if (value.length > 2048) return false;
  if (isTemplatePlaceholderLike(raw) || (unwrapped.wrapped && isPlaceholderCore(value))) return false;
  if (/[^\x21-\x7e]/.test(value)) {
    if (value.length < 3 || value.length > 64) return false;
    if (!/^[\u4e00-\u9fffA-Za-z0-9]+$/.test(value)) return false;
    // Mixed CJK+ASCII values with digits/letters are real passwords, not Chinese prose
    // (e.g. `不要给别人abc1`); pure-CJK explanatory phrases remain preserved below.
    if (/[A-Za-z0-9]/.test(value)) return true;
    if (CJK_COMMON_NON_SECRET.test(value)) return false;
    return !CJK_PROSE_VALUE.test(value);
  }
  if (value.length < 3 || !/^[\x21-\x7e]+$/.test(value)) return false;
  if (NON_SECRET_WORDS.has(value.toLowerCase())) return false;
  if (PROSE_TOKEN.test(value)) return false;
  if (TEMPLATE_PLACEHOLDER.test(value) || SHELL_ENV_REFERENCE.test(value)) return false;
  if (isCodeEnvReference(value) || DOTTED_IDENTIFIER_PATH.test(value)) return false;
  if (CODE_VALUE_SYNTAX.test(value) || SNAKE_CASE_IDENTIFIER.test(value)) return false;
  return true;
}

/**
 * Value gate for explicit `=` / `:` / `：` assignments. Keeps short credential-shaped
 * secrets (`password = abc123`, `token=supersecret`) while rejecting code annotations,
 * identifiers, function calls, env lookups and placeholders (`token: string`,
 * `password = column_name`, `password = getPassword()`).
 */
function looksLikeAssignmentValue(rawValue: string): boolean {
  const trimmedTail = rawValue.replace(/[;,\s，。；]+$/u, "");
  const unwrapped = unwrapCredentialValue(trimmedTail);
  const isQuoted = QUOTE_START.test(rawValue) || unwrapped.quoted;
  const value = unwrapped.value.replace(/[;,\s，。；]+$/u, "");
  if (value.length === 0 || value.length > 2048) return false;
  if (!isQuoted && value.length < 3) return false;
  if (NON_SECRET_WORDS.has(value.toLowerCase())) return false;
  if (isTemplatePlaceholderLike(trimmedTail) || (unwrapped.wrapped && isPlaceholderCore(value))) return false;
  if (PROSE_TOKEN.test(value) || TEMPLATE_PLACEHOLDER.test(value) || SHELL_ENV_REFERENCE.test(value)) return false;
  if (isCodeEnvReference(value) || DOTTED_IDENTIFIER_PATH.test(value)) return false;
  if (isQuoted) return true;
  if (!unwrapped.wrapped && (CAMEL_CASE_IDENTIFIER.test(value) || CREDENTIAL_TYPE_NAME.test(value))) return false;
  if (/[^\x21-\x7e]/.test(value)) {
    if (!/^[\u4e00-\u9fffA-Za-z0-9]+$/.test(value)) return false;
    if (/[A-Za-z0-9]/.test(value)) return true;
    if (CJK_COMMON_NON_SECRET.test(value)) return false;
    return !CJK_PROSE_VALUE.test(value);
  }
  if (CODE_VALUE_SYNTAX.test(value) || SNAKE_CASE_IDENTIFIER.test(value)) return false;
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
    // Explicit `=` / `:` / `：` assignment: never rewrite environment lookups or dotted
    // property references (`apiKey = process.env.API_KEY`); other values must still look
    // like credentials rather than code types, identifiers, calls or English prose.
    const unquoted = match[2]
      .replace(/^["'“‘\x60]|["'”’\x60]$/g, "")
      .replace(/[;,\s，。；]+$/u, "");
    if (isCodeEnvReference(unquoted) || DOTTED_IDENTIFIER_PATH.test(unquoted)) return false;
    return looksLikeAssignmentValue(match[2]);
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
 * P0-08 R2: short `Bearer` tokens (>=10 chars with digit+letter mix) are real credentials;
 * ordinary English prose such as "Bearer authentication" has no digit and is left untouched.
 */
function acceptBearerToken(match: RegExpExecArray): boolean {
  const token = match[0].replace(/^Bearer[ \t]+/i, "");
  if (token.length < 10) return false;
  return /[A-Za-z]/.test(token) && /[0-9]/.test(token);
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
    // Greedy across `@` so a password that itself contains `@` is fully covered up to the last
    // `@` that introduces the host; `<...>`-wrapped passwords are covered by the same class.
    pattern: /(?<=[a-z][a-z0-9+.-]{1,15}:\/\/[^\s/@:]{1,64}:)[^\s/:]{2,128}(?=@)/gi,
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
    // Token payload only: never swallow trailing CJK sentence punctuation or `${VAR}` templates.
    // 10+ chars with digit+letter mix (a 12-char Bearer token must be redacted); prose stays.
    pattern: /\bBearer[ \t]+(?!\$\{)[A-Za-z0-9._~+/=-]{10,}(?![A-Za-z0-9._~+/=-])/gi,
    accept: acceptBearerToken,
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
      "(?:" + BARE_KEY_LABEL_SOURCE + "[ \\t]*[:=：＝][ \\t]*[\"']?([A-Za-z0-9_\\-+/=]{16,})"
        + "|" + BARE_KEY_LABEL_SOURCE + "[ \\t]+([A-Za-z0-9+/]{20,}={0,2})(?![A-Za-z0-9+/=]))",
      "gi",
    ),
    accept: (match: RegExpExecArray) => {
      // Branch 1 (`=` / `:` / `：` separator) captures group 1; branch 2 (whitespace separator) captures group 2.
      if (match[1] !== undefined) {
        const strongValue = match[1];
        if (/^(.)\1+$/.test(strongValue)) return false;
        if (SNAKE_CASE_IDENTIFIER.test(strongValue)) return false;
        // This supplemental rule also sees long apiKey assignments. Only skip
        // complete bare identifiers, never a quoted value or a token prefix.
        const afterValue = match.input[match.index + match[0].length];
        if (CAMEL_CASE_IDENTIFIER.test(strongValue) && !/["']/.test(match[0])
            && (afterValue === undefined || /[\s;,，。；)\]}]/u.test(afterValue))) return false;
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
    // of 6–64 chars with genuine credential entropy (letters+digits, or mixed case + symbol);
    // never ordinary English word sequences (`password reset instructions`).
    pattern: new RegExp(
      "(?<![A-Za-z0-9_])(?:password|passwd|pwd|passphrase|密码|口令)(?![A-Za-z0-9_])[ \\t]+"
        + "([A-Za-z0-9_~!@#$%^&*+=-]{4,64})(?![A-Za-z0-9_~!@#$%^&*+=-])",
      "gi",
    ),
    accept: (match: RegExpExecArray) => {
      const val = match[1] ?? "";
      if (val.length < 6 || NON_SECRET_WORDS.has(val.toLowerCase()) || PROSE_TOKEN.test(val)) return false;
      if (SNAKE_CASE_IDENTIFIER.test(val) || TEMPLATE_PLACEHOLDER.test(val)) return false;
      const hasLetter = /[A-Za-z]/.test(val);
      const hasDigit = /\d/.test(val);
      const hasSymbol = /[~!@#$%^&*+=_-]/.test(val);
      return (hasLetter && hasDigit)
        || (/[a-z]/.test(val) && /[A-Z]/.test(val) && (hasDigit || hasSymbol));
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

const PRIVATE_KEY_RULE_NAMES: ReadonlySet<string> = new Set([
  "private_key",
  "private_key_orphan",
  "private_key_bare",
]);

/** Whether a matched redaction rule name belongs to the PEM private-key family. */
export function isPrivateKeyRedactionRule(name: string): boolean {
  return PRIVATE_KEY_RULE_NAMES.has(name);
}

export interface RedactMemoryFieldsInput {
  readonly title?: unknown;
  readonly body?: unknown;
  readonly tags?: unknown;
}

export interface RedactMemoryFieldsResult {
  readonly title: string;
  readonly body: string;
  readonly tags: string[] | undefined;
  readonly redactedCount: number;
  readonly hasPrivateKey: boolean;
}

/**
 * Pure pre-persistence field redaction for memory `title` / `body` / `tags`.
 * Used by engine persistence entry points before any INSERT so plaintext secrets never
 * reach `mem_entries` or `mem_admissions`. Returns aggregate `redactedCount` (a count
 * summary only — never plaintext values) and `hasPrivateKey` across all three fields.
 * Clean input passes through byte-for-byte and yields `redactedCount = 0`.
 */
export function redactMemoryFieldsForPersistence(input: RedactMemoryFieldsInput): RedactMemoryFieldsResult {
  const titleRedaction = typeof input?.title === "string" ? redactCorpusText(input.title, 0) : null;
  const bodyRedaction = typeof input?.body === "string" ? redactCorpusText(input.body, 0) : null;
  let redactedCount = (titleRedaction?.redactedCount ?? 0) + (bodyRedaction?.redactedCount ?? 0);
  let hasPrivateKey =
    (titleRedaction?.matchedRules.some(isPrivateKeyRedactionRule) ?? false)
    || (bodyRedaction?.matchedRules.some(isPrivateKeyRedactionRule) ?? false);

  let tags: string[] | undefined;
  if (Array.isArray(input?.tags)) {
    const redactedTags: string[] = [];
    for (const tag of input.tags as readonly unknown[]) {
      if (typeof tag !== "string") {
        redactedTags.push(String(tag));
        continue;
      }
      const r = redactCorpusText(tag, 0);
      redactedTags.push(r.storedText);
      redactedCount += r.redactedCount;
      if (!hasPrivateKey && r.matchedRules.some(isPrivateKeyRedactionRule)) hasPrivateKey = true;
    }
    tags = redactedTags;
  }

  return {
    title: titleRedaction?.storedText ?? "",
    body: bodyRedaction?.storedText ?? "",
    tags,
    redactedCount,
    hasPrivateKey,
  };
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

/**
 * P0-08 corpus exit second gate (`readCorpusTextSafe`).
 * All paths that hand corpus text to a model, a draft, an export or a tool result call this
 * instead of touching `corpus_segment` historical bytes (which stay immutable as evidence).
 * It composes the unified credential redaction with `pii: 'mask'` (mobile / ID card / bank
 * card) and is idempotent for already-safe text.
 */
export function readCorpusTextSafe(text: string): string {
  if (typeof text !== "string" || text.length === 0) return text;
  return redactTextWithOptions(text, { pii: "mask" }).storedText;
}
