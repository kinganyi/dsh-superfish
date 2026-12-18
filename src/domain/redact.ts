/**
 * Pure Domain Credential Redaction & Text Sanitization (`src/domain/redact.ts`).
 *
 * Implements the 11-rule ordered redaction pipeline (superset of frozen `fish_corpus_redact.py`).
 * Pure domain layer: depends ONLY on `./hashing.ts` (SHA-256). Zero SQLite/HTTP/FS/host imports.
 */
import { sha256Hex } from "./hashing.ts";

export interface RedactRule {
  readonly name: string;
  readonly pattern: RegExp;
}

export const DEFAULT_MAX_CORPUS_CHARS = 200_000;
export const DEFAULT_MAX_META_CHARS = 1_024;

// Keep assignment recognition and corpus filtering in sync. Credential capture only
// accepts a subset of these matches, while redaction also protects short values,
// quoted spaces, mixed Chinese/English labels and missing closing quotes.
export const TOKEN_LABEL = /(?:\b[A-Za-z_][A-Za-z0-9_]{0,63})?(?:api[ _-]?key|access[ _-]?token|token|secret|密钥|令牌)/i;
export const PASSWORD_LABEL = /(?:password|passwd|pwd|密码|口令)/i;
export function credentialAssignment(label: RegExp): RegExp {
  const sep = /["']?[ \t]*(?:(?:是|为)(?:[ \t]*[=:：])?|[=:：]|\bis\b)[ \t]*(?:\r?\n[ \t]*)?/;
  const value = /(?:"[^"\r\n]*"?|'[^'\r\n]*'?|“[^”\r\n]*”?|‘[^’\r\n]*’?|\x60[^\x60\r\n]*\x60?|[^\s"'“‘\x60]+)/;
  return new RegExp("(" + label.source + ")" + sep.source + "(" + value.source + ")", "ig");
}

/**
 * 11 ordered credential redaction rules.
 * Always executed in order; every match is replaced with `〔已脱敏:<ruleName>〕`.
 */
export const REDACT_RULES: readonly RedactRule[] = Object.freeze([
  Object.freeze({
    name: "fish_token",
    pattern: /fsh_[A-Za-z0-9_-]{20,}/g,
  }),
  Object.freeze({
    name: "openai_key",
    pattern: /sk-[A-Za-z0-9_-]{20,}/g,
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
    name: "private_key",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  }),
  Object.freeze({
    name: "private_key_orphan",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
  }),
  Object.freeze({
    name: "private_key_bare",
    pattern: /BEGIN [A-Z0-9 ]*PRIVATE KEY/g,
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
  }),
  Object.freeze({
    name: "password",
    pattern: credentialAssignment(PASSWORD_LABEL),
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
    const nextText = text.replace(re, () => {
      ruleHits += 1;
      return replacement;
    });
    if (ruleHits > 0) {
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
