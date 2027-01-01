/**
 * Canonical Kernel #4 (Pure Domain Core) — SearchAndProvenanceKernel.
 *
 * Single Source of Truth for CJK bigram tokenization, FTS5 `unicode61` term alignment,
 * `MAX_EXPR_DEPTH`-safe match query construction, TS `Set` coverage filtering,
 * federated search result types, and unified 2-hop Provenance Graph contracts.
 */
import { normalizeText } from "./hashing.ts";

// Snippet shaping is owned by `./text-codepoint.ts` (code-point safe, zero `node:*` deps).
// Re-exported here (and via `storage/store-helpers.ts`) so every existing caller keeps working.
export { makeSnippet } from "./text-codepoint.ts";

export const MAX_QUERY_BYTES = 4096;
export const SHORT_QUERY_BIGRAMS = 3;
export const COVERAGE_THRESHOLD = 0.25;
export const COVERAGE_MIN_MATCHES = 2;
/** Cap SQL FTS5 OR expression terms well below SQLite's MAX_EXPR_DEPTH (1000). */
export const MAX_FTS_MATCH_TERMS = 48;
export const MAX_CHUNK_TOKENS = 180;

const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x3400, 0x4dbf],
  [0x4e00, 0x9fff],
  [0xf900, 0xfaff],
  [0x3040, 0x30ff],
];

export function isCjkChar(char: string): boolean {
  const code = char.charCodeAt(0);
  for (const [low, high] of CJK_RANGES) {
    if (code >= low && code <= high) return true;
  }
  return false;
}

/**
 * Exact parity with frozen `superfish.memory.index.tokenize`:
 * NFKC + trim -> CJK bigrams + lowercase ASCII words (`[A-Za-z0-9_]+`).
 */
export function tokenize(text: string): string[] {
  const normalized = normalizeText(text);
  const tokens: string[] = [];
  let cjkRun: string[] = [];

  const flushCjk = (): void => {
    if (cjkRun.length === 0) return;
    if (cjkRun.length === 1) {
      tokens.push(cjkRun[0]!);
    } else {
      for (let i = 0; i < cjkRun.length - 1; i += 1) {
        tokens.push(`${cjkRun[i]!}${cjkRun[i + 1]!}`);
      }
    }
    cjkRun = [];
  };

  let idx = 0;
  while (idx < normalized.length) {
    const ch = normalized[idx]!;
    if (isCjkChar(ch)) {
      cjkRun.push(ch);
      idx += 1;
      continue;
    }
    flushCjk();
    if (/[A-Za-z0-9_]/.test(ch)) {
      let end = idx + 1;
      while (end < normalized.length && /[A-Za-z0-9_]/.test(normalized[end]!)) end += 1;
      tokens.push(normalized.slice(idx, end).toLowerCase());
      idx = end;
      continue;
    }
    idx += 1;
  }
  flushCjk();
  return tokens;
}

/**
 * Aligns tokens to FTS5 `unicode61` indexed terms by splitting ASCII underscores.
 */
export function ftsTerms(tokens: readonly string[]): string[] {
  const out: string[] = [];
  for (const token of tokens) {
    if (token.includes("_")) {
      for (const part of token.split("_")) {
        if (part.length > 0) out.push(part);
      }
    } else if (token.length > 0) {
      out.push(token);
    }
  }
  return out;
}

export function tokensColumn(title: string, body: string): string {
  return ftsTerms(tokenize(`${title} ${body}`)).join(" ");
}

export function splitBodyIntoChunks(body: string, maxTokens: number = MAX_CHUNK_TOKENS): string[] {
  const paragraphs = body
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length === 0) return [""];

  const chunks: string[] = [];
  let current: string[] = [];
  let currentTokens = 0;

  const flush = (): void => {
    if (current.length > 0) {
      chunks.push(current.join("\n\n"));
      current = [];
      currentTokens = 0;
    }
  };

  for (const para of paragraphs) {
    const toks = tokenize(para);
    if (toks.length > maxTokens) {
      flush();
      for (let i = 0; i < toks.length; i += maxTokens) {
        chunks.push(toks.slice(i, i + maxTokens).join(" "));
      }
      continue;
    }
    if (current.length > 0 && currentTokens + toks.length > maxTokens) {
      flush();
    }
    current.push(para);
    currentTokens += toks.length;
  }
  flush();
  return chunks;
}

/** Quotes a single FTS5 token/term as a safe string literal (inner quotes doubled). */
export function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

export interface MatchPlan {
  readonly ok: true;
  readonly empty: boolean;
  readonly isShort: boolean;
  readonly matchExpr: string | null;
  readonly coverageTerms: readonly string[];
  readonly minMatches: number;
}

export type MatchPlanResult =
  | MatchPlan
  | { readonly ok: false; readonly code: "QUERY_TOO_LONG"; readonly message: string };

/**
 * Builds a `MAX_EXPR_DEPTH`-safe FTS5 MATCH expression plus exact TS `Set` coverage parameters.
 */
export function buildMatchPlan(query: string, maxBytes: number = MAX_QUERY_BYTES): MatchPlanResult {
  const bytes = Buffer.byteLength(query, "utf8");
  if (bytes > maxBytes) {
    return {
      ok: false,
      code: "QUERY_TOO_LONG",
      message: `查询长度 ${bytes} 字节超过上限 ${maxBytes} 字节，请精简为关键词`,
    };
  }
  const rawTokens = tokenize(query);
  const uniqueTokens: string[] = [];
  const seenTok = new Set<string>();
  for (const t of rawTokens) {
    if (!seenTok.has(t)) {
      seenTok.add(t);
      uniqueTokens.push(t);
    }
  }
  if (uniqueTokens.length === 0) {
    return { ok: true, empty: true, isShort: true, matchExpr: null, coverageTerms: [], minMatches: 0 };
  }

  const coverageTerms: string[] = [];
  const seenTerm = new Set<string>();
  for (const term of ftsTerms(uniqueTokens)) {
    if (!seenTerm.has(term)) {
      seenTerm.add(term);
      coverageTerms.push(term);
    }
  }

  const isShort = uniqueTokens.length <= SHORT_QUERY_BIGRAMS;
  const boundedForSql = uniqueTokens.slice(0, MAX_FTS_MATCH_TERMS);
  const joiner = isShort ? " AND " : " OR ";
  const matchExpr = boundedForSql.map(quoteFtsToken).join(joiner);

  // Align coverage denominator with the exact terms actually sent into SQLite FTS5
  // so long queries (> MAX_FTS_MATCH_TERMS tokens) never suffer recall drop.
  const sqlTerms: string[] = [];
  const seenSqlTerm = new Set<string>();
  for (const term of ftsTerms(boundedForSql)) {
    if (!seenSqlTerm.has(term)) {
      seenSqlTerm.add(term);
      sqlTerms.push(term);
    }
  }
  const effectiveCoverageTerms = sqlTerms.length > 0 ? sqlTerms : coverageTerms;
  const minMatches = isShort
    ? effectiveCoverageTerms.length
    : Math.min(
        effectiveCoverageTerms.length,
        Math.max(COVERAGE_MIN_MATCHES, Math.ceil(COVERAGE_THRESHOLD * effectiveCoverageTerms.length)),
      );

  return {
    ok: true,
    empty: false,
    isShort,
    matchExpr,
    coverageTerms: effectiveCoverageTerms,
    minMatches,
  };
}

/**
 * TypeScript `Set`-based coverage filter (immune to SQLite MAX_EXPR_DEPTH on long queries).
 */
export function passesCoverageFilter(
  indexedTokensText: string,
  coverageTerms: readonly string[],
  minMatches: number,
): boolean {
  if (coverageTerms.length === 0 || minMatches <= 0) return true;
  const docSet = new Set(indexedTokensText.split(" ").filter(Boolean));
  let matched = 0;
  for (const term of coverageTerms) {
    if (docSet.has(term)) {
      matched += 1;
      if (matched >= minMatches) return true;
    }
  }
  return false;
}

// ── Federated Search & Unified 2-Hop Provenance Types ────────────────────────

export type SearchHitSource = "memory" | "vault" | "corpus" | "live_session";

export interface FederatedSearchHit {
  readonly source: SearchHitSource;
  /** Strict KB-10 marker: corpus hits are NEVER authoritative memory. */
  readonly authoritative: boolean;
  readonly id: string;
  readonly title: string;
  readonly snippet: string;
  readonly scopeLabel: string;
  readonly aiVisible: boolean;
  readonly score: number;
  readonly provenanceKind: ProvenanceNodeKind;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface FederatedSearchResponse {
  readonly query: string;
  readonly total: number;
  readonly hits: readonly FederatedSearchHit[];
  readonly countsBySource: {
    readonly memory: number;
    readonly vault: number;
    readonly corpus: number;
    readonly liveSession: number;
  };
  /** Non-fatal degradation warnings (e.g., optional corpus FTS unavailable). */
  readonly warnings?: readonly string[];
}

export type ProvenanceNodeKind =
  | "memory"
  | "vault_doc"
  | "corpus_segment"
  | "event"
  | "doc"
  | "function"
  | "session"
  | "project"
  | "bot"
  | "admission";

export interface ProvenanceRef {
  readonly kind: ProvenanceNodeKind;
  readonly id: string;
  readonly title: string;
  readonly excerpt: string;
  readonly timestamp?: string | null;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface ProvenanceEdge {
  readonly rel: string;
  readonly direction: "upstream" | "downstream" | "related";
  readonly node: ProvenanceRef;
}

export interface ProvenanceGraph {
  readonly root: ProvenanceRef;
  readonly hop1: readonly ProvenanceEdge[];
  readonly hop2: readonly ProvenanceEdge[];
}
