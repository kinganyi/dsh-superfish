/**
 * L1/L2 Four-Tier Corpus Storage Kernel (`src/storage/corpus-v3-store.ts`).
 *
 * Implements:
 *  - L0 External Blobs (`<corpusRoot>/corpus-blobs/<ab>/<sha256>`) with atomic dedup & honest missing check
 *  - L1 Hot SQLite (`<corpusRoot>/corpus.sqlite`) with:
 *      - Anti-resurrection (`corpus_tombstones`) & anti-recursion (`is_analyst` / `analystSessionIds`) guards
 *      - ordered credential redaction + 200k-char truncation degradation logging
 *      - Conditional FTS5 purity (ONLY `record_kind = 'dialogue'` gets `fts_tokens`; `tool_summary`/`reasoning` stay `""`)
 *      - Idempotent upsert + session counter/watermark sync + `corpus_source` / `corpus_degraded` maintenance
 *      - 90-day `tool_summary` auto-folding into `corpus_session.tool_stats_json` + `incremental_vacuum(64)`
 *  - L2 Read-Only Sealed Cold Volumes (`<corpusRoot>/corpus-archive/corpus-YYYY-Q#.sqlite`):
 *      - Whole-session atomic rolling with `COUNT(*)` + `PRAGMA integrity_check` + SHA-256 verification
 *      - Zero data loss on failure (hot rows untouched and temp artifacts cleaned up)
 *  - Transparent L1 + L2 cascade search & full-text segment read with context (zero crash when cold volume is deleted)
 *  - Read-only FTS5 integrity verification for Doctor checks
 *
 * Layer 1 (`src/storage/**`) boundary invariant:
 *  - NEVER imports `node:sqlite` directly; all DB access routes through `./sqlite-engine.ts`.
 *  - All reads touching `corpus_source.mtime_ns` use `prepareBigIntSafe` or `CAST(mtime_ns AS TEXT)`.
 */
import {
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { stat as statAsync } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  DEFAULT_CORPUS_TIERING_CONFIG,
  formatCorpusPointer,
  type CorpusCascadeHit,
  type CorpusCascadeSearchParams,
  type CorpusCascadeSearchResult,
  type CorpusChannelKind,
  type CorpusFtsIntegrityResult,
  type CorpusIngestBatchResult,
  type CorpusIngestMode,
  type CorpusIngestTurnInput,
  type CorpusPrivacyTier,
  type CorpusRecordKind,
  type CorpusRole,
  type CorpusSegmentDetail,
  type CorpusSegmentWithContext,
  type CorpusSourceWatermarkView,
  type CorpusStorageOverview,
  type CorpusStorageStats,
  type CorpusTieringConfig,
  type CorpusVolumeStatus,
  type CorpusVolumeView,
} from "../domain/corpus-v3.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import {
  DEFAULT_MAX_CORPUS_CHARS,
  readCorpusTextSafe,
  redactCorpusText,
  redactMetaString,
} from "../domain/redact.ts";
import { makeSnippetCodePointSafe, sliceCodePoints, truncateCodePoints } from "../domain/text-codepoint.ts";
import {
  buildMatchPlan,
  ftsTerms,
  passesCoverageFilter,
  quoteFtsToken,
  tokenize,
} from "../domain/search-provenance.ts";
import { ensureMigrations } from "./migrator.ts";
import {
  inImmediateTx,
  openSqlite,
  prepareBigIntSafe,
  type SqlDatabase,
} from "./sqlite-engine.ts";
import {
  escapeLikePattern,
  fileSizeOrZero,
  numOrNull,
  sha256FileSync,
  strOrNull,
} from "./store-helpers.ts";

export type {
  CorpusCascadeHit,
  CorpusCascadeSearchParams,
  CorpusCascadeSearchResult,
  CorpusFtsIntegrityResult,
  CorpusSegmentDetail,
  CorpusSegmentWithContext,
  CorpusSourceWatermarkView,
  CorpusStorageStats,
};

// ── Public Types ─────────────────────────────────────────────────────────────

export interface CorpusV3StoreOptions {
  readonly corpusRoot: string;
  readonly db: SqlDatabase;
  readonly readOnly?: boolean;
}

export interface CorpusDegradedInput {
  readonly host: string;
  readonly path: string;
  readonly reasonCode: string;
  readonly detail?: string;
  readonly occurredAt?: string;
}

export interface CorpusIngestTurnWithDegraded extends CorpusIngestTurnInput {
  readonly degraded?: readonly CorpusDegradedInput[];
}

export type CorpusIngestBatchInput =
  | {
      readonly turns: readonly CorpusIngestTurnWithDegraded[];
      readonly degraded?: readonly CorpusDegradedInput[];
    }
  | CorpusIngestTurnWithDegraded;

export interface CorpusIngestOptions {
  readonly analystSessionIds?: ReadonlySet<string>;
}

// ── Volume Availability (short-lived shared cache) ───────────────────────────

export type CorpusVolumeAvailability = "available" | "unavailable" | "unknown";
export type CorpusVolumeWithAvailability = CorpusVolumeView & {
  readonly availability: CorpusVolumeAvailability;
};

/** Shared TTL for volume file availability; a stale answer must never be presented as fresh. */
export const CORPUS_VOLUME_AVAILABILITY_TTL_MS = 30_000;
const VOLUME_AVAILABILITY_CONCURRENCY = 3;
const volumeAvailabilityCache = new Map<string, { readonly state: CorpusVolumeAvailability; readonly at: number }>();
const volumeAvailabilityInFlight = new Map<string, Promise<void>>();

// W4 复审 O6: ONE module-level gate every refresh caller shares, so the concurrency cap holds
// across concurrent requests too (the old per-call worker arrays let two requests run 3+3).
let volumeAvailabilityActiveProbes = 0;
const volumeAvailabilityProbeWaiters: Array<() => void> = [];

/** Test/diagnostic counters for the G3-Y1 probe path (no behavioural effect). */
export const corpusVolumeProbeStats = {
  syncProbeCalls: 0,
  asyncProbeCalls: 0,
  asyncInFlight: 0,
  asyncMaxInFlight: 0,
};

export type CorpusVolumeAvailabilityProbe = (absPath: string) => Promise<{ readonly isFile: () => boolean }>;

function acquireVolumeAvailabilitySlot(): Promise<void> {
  if (volumeAvailabilityActiveProbes < VOLUME_AVAILABILITY_CONCURRENCY) {
    volumeAvailabilityActiveProbes += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    volumeAvailabilityProbeWaiters.push(resolve);
  });
}

function releaseVolumeAvailabilitySlot(): void {
  const next = volumeAvailabilityProbeWaiters.shift();
  if (next) {
    next();
    return;
  }
  volumeAvailabilityActiveProbes = Math.max(0, volumeAvailabilityActiveProbes - 1);
}

async function runVolumeAvailabilityProbe(
  key: string,
  absPath: string,
  probe: CorpusVolumeAvailabilityProbe,
): Promise<void> {
  corpusVolumeProbeStats.asyncProbeCalls += 1;
  corpusVolumeProbeStats.asyncInFlight += 1;
  if (corpusVolumeProbeStats.asyncInFlight > corpusVolumeProbeStats.asyncMaxInFlight) {
    corpusVolumeProbeStats.asyncMaxInFlight = corpusVolumeProbeStats.asyncInFlight;
  }
  try {
    const st = await probe(absPath);
    volumeAvailabilityCache.set(key, { state: st.isFile() ? "available" : "unavailable", at: Date.now() });
  } catch {
    volumeAvailabilityCache.set(key, { state: "unavailable", at: Date.now() });
  } finally {
    corpusVolumeProbeStats.asyncInFlight -= 1;
  }
}

function availabilityKey(corpusRoot: string, volumeId: string): string {
  return `${corpusRoot}\u0000${volumeId}`;
}

export function peekVolumeAvailability(corpusRoot: string, volumeId: string): CorpusVolumeAvailability {
  const rec = volumeAvailabilityCache.get(availabilityKey(corpusRoot, volumeId));
  if (!rec || Date.now() - rec.at >= CORPUS_VOLUME_AVAILABILITY_TTL_MS) return "unknown";
  return rec.state;
}

export function rememberVolumeAvailability(
  corpusRoot: string,
  volumeId: string,
  state: CorpusVolumeAvailability,
): void {
  volumeAvailabilityCache.set(availabilityKey(corpusRoot, volumeId), { state, at: Date.now() });
}

export function clearVolumeAvailabilityCache(): void {
  volumeAvailabilityCache.clear();
  volumeAvailabilityInFlight.clear();
}

/**
 * Bounded-concurrency async refresh: at most 3 probes in flight ACROSS ALL CALLERS (module-level
 * shared gate), in-flight entries per (corpusRoot, volumeId) are reused, and a queued task
 * re-checks the cache once it gets a slot (another request may have just probed the same volume).
 * The in-flight map entry is deleted only when it still belongs to this exact promise.
 */
export async function refreshVolumeAvailability(
  corpusRoot: string,
  volumes: readonly { readonly volumeId: string; readonly absPath: string }[],
  probe: CorpusVolumeAvailabilityProbe = statAsync,
): Promise<void> {
  const waits: Promise<void>[] = [];
  for (const v of volumes) {
    const key = availabilityKey(corpusRoot, v.volumeId);
    const rec = volumeAvailabilityCache.get(key);
    if (rec !== undefined && Date.now() - rec.at < CORPUS_VOLUME_AVAILABILITY_TTL_MS) continue;
    const pending = volumeAvailabilityInFlight.get(key);
    if (pending) {
      waits.push(pending);
      continue;
    }
    let settle!: () => void;
    const promise = new Promise<void>((resolve) => {
      settle = resolve;
    });
    volumeAvailabilityInFlight.set(key, promise);
    waits.push(promise);
    void (async () => {
      await acquireVolumeAvailabilitySlot();
      try {
        const again = volumeAvailabilityCache.get(key);
        if (again === undefined || Date.now() - again.at >= CORPUS_VOLUME_AVAILABILITY_TTL_MS) {
          await runVolumeAvailabilityProbe(key, v.absPath, probe);
        }
      } finally {
        if (volumeAvailabilityInFlight.get(key) === promise) volumeAvailabilityInFlight.delete(key);
        releaseVolumeAvailabilitySlot();
        settle();
      }
    })();
  }
  await Promise.all(waits);
}

const CORPUS_TIME_INPUT_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:(Z)|([+-])(\d{2}):?(\d{2}))?)?$/;

function daysInCorpusMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0;
}

/**
 * G3-Y3 + W4 O5: normalize any legal time string to the fixed 24-char UTC millisecond ISO form
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`). Returns null for malformed / non-string input so callers can
 * reject or ignore it explicitly instead of persisting a dirty text.
 *
 * Zone-less date-times are interpreted explicitly as UTC (never host-local), matching SQLite's
 * strftime used by migration 0006. Calendar-invalid input (2026-02-30, month 13, hour 25) is
 * rejected by numeric range validation instead of being silently rolled over by Date.parse.
 */
export function normalizeCorpusTimestamp(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const m = CORPUS_TIME_INPUT_RE.exec(trimmed);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInCorpusMonth(year, month)) return null;
  const hasTime = m[4] !== undefined;
  if (hasTime) {
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = m[6] === undefined ? 0 : Number(m[6]);
    if (hour > 23 || minute > 59 || second > 59) return null;
    if (m[9] !== undefined) {
      const offsetHour = Number(m[10]);
      const offsetMinute = Number(m[11]);
      if (offsetHour > 14 || offsetMinute > 59) return null;
    }
  }
  let isoInput: string;
  if (!hasTime) {
    isoInput = `${m[1]}-${m[2]}-${m[3]}`;
  } else {
    const seconds = m[6] ?? "00";
    const fraction = m[7] ? `.${m[7]}` : "";
    const zone = m[8] === "Z" ? "Z" : m[9] ? `${m[9]}${m[10]}:${m[11]}` : "Z";
    isoInput = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${seconds}${fraction}${zone}`;
  }
  const ms = Date.parse(isoInput);
  if (!Number.isFinite(ms)) return null;
  const iso = new Date(ms).toISOString();
  return iso.length === 24 ? iso : null;
}

/**
 * W4 Y3: redact metadata first, then truncate on a Unicode code point boundary.
 * `redactMetaString(raw, max)` slices UTF-16 code units directly and can cut a surrogate pair;
 * passing 0 disables its slice and we apply truncateCodePoints (never produces a lone surrogate).
 */
function redactMetaSafe(raw: string | null | undefined, maxChars: number = 1_024): string {
  if (raw == null) return "";
  return truncateCodePoints(redactMetaString(raw, 0), maxChars);
}

export interface CorpusBlobPutResult {
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly relPath: string;
}

export interface CorpusBlobStatus {
  readonly exists: boolean;
  readonly absPath: string;
  readonly sizeBytes: number;
}

export interface DeleteSessionTombstoneResult {
  readonly tombstoneId: string;
  readonly deletedSegments: number;
  readonly deletedSources: number;
  readonly deletedSessions: number;
}

export interface FoldedToolStats {
  readonly totalCalls: number;
  readonly failedCalls: number;
  readonly byTool: Record<string, number>;
  readonly lastFoldedAt: string;
}

export interface FoldToolSummariesResult {
  readonly cutoffIso: string;
  readonly sessionsUpdated: number;
  readonly segmentsDeleted: number;
}

export interface RollColdVolumeOptions {
  readonly force?: boolean;
  readonly nowIso?: string;
  readonly maxSessionsPerVolume?: number;
  /**
   * Wave2 Y-01: maximum segment rows planned into one cold volume (default 10_000).
   * Whole sessions are selected oldest-first; once adding the next session would exceed the
   * budget the roll stops and the remaining sessions stay hot for the following roll. A single
   * oversized session is still moved whole (at most one) to preserve whole-session atomicity.
   */
  readonly maxSegmentsPerVolume?: number;
}

/** Audit 07 §1.3: safe cold-volume step size so the first production roll cannot stall the hot DB. */
const DEFAULT_MAX_SEGMENTS_PER_VOLUME = 10_000;

export interface RollColdVolumeResult {
  readonly rolled: boolean;
  readonly reason: string;
  readonly volume: CorpusVolumeView | null;
  readonly sessionsMoved: number;
  readonly segmentsMoved: number;
  readonly hotDeletedSegments: number;
  /** Segments of the rolled sessions in the hot DB BEFORE the move (all tiers). */
  readonly segmentsBeforeTotal: number;
  /** Per-tier copy accounting: cold volume content must equal this exactly. */
  readonly segmentsCopiedByKind: {
    readonly dialogue: number;
    readonly toolSummary: number;
    readonly reasoning: number;
  };
  /** Segments left in the hot DB for the rolled sessions AFTER the move (must be 0). */
  readonly hotRemainingSegments: number;
  /** tool_summary rows already folded into `corpus_session.tool_stats_json` (outside the segment universe). */
  readonly foldedToolSummarySegments: number;
  /** `segmentsCopiedByKind.dialogue + toolSummary + reasoning + hotRemainingSegments + folded == segmentsBeforeTotal`. */
  readonly conserved: boolean;
  readonly conservationDetail: string;
}

export interface CorpusFtsRepairResult {
  readonly ok: boolean;
  readonly repaired: boolean;
  readonly method: "delete-all-insert" | "recreate" | "none";
  readonly expectedDialogueRows: number;
  readonly ftsDocsizeRows: number;
  readonly delta: number;
  readonly detail: string;
}

// ── Internal Helpers ─────────────────────────────────────────────────────────

const VALID_ROLES = new Set<string>(["user", "assistant", "system", "tool"]);
const VALID_RECORD_KINDS = new Set<string>(["dialogue", "tool_summary", "reasoning"]);
const VALID_CHANNEL_KINDS = new Set<string>([
  "host_native",
  "cli_executor",
  "protocol_bot",
  "im_channel",
]);
const VALID_PRIVACY_TIERS = new Set<string>([
  "owner_private",
  "project_shared",
  "external_shared",
]);
const VALID_INGEST_MODES = new Set<string>(["live", "file_scan", "protocol", "import"]);
const VALID_VOLUME_STATUSES = new Set<string>(["active", "sealed", "missing", "corrupted"]);
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const OK_TOOL_STATUSES = new Set<string>(["", "ok", "success", "succeeded", "0"]);
/** How many random dialogue rows `checkFtsIntegrity()` re-queries with a live MATCH. */
const FTS_SAMPLE_PROBE_LIMIT = 20;
/** How many random dialogue rows `checkFtsIntegrity({ quick: true })` re-queries with a live MATCH. */
const FTS_QUICK_SAMPLE_PROBE_LIMIT = 5;

/**
 * Primary-key-anchored random dialogue seek SQL for `probeFtsSamples`.
 * Unary `+` prevents SQLite from mis-selecting `ix_cseg_kind_time` (which causes a full scan +
 * `USE TEMP B-TREE FOR ORDER BY` on 100k+ row tables) and forces `INTEGER PRIMARY KEY (rowid>=?)`.
 */
export const CORPUS_FTS_SAMPLE_SEEK_SQL = `SELECT id, fts_tokens FROM corpus_segment
         WHERE id >= ?
           AND +record_kind = 'dialogue' AND +shadowed = 0 AND length(fts_tokens) > 0
         ORDER BY id ASC
         LIMIT 1`;

function normalizeRole(raw: unknown): CorpusRole | null {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_ROLES.has(s) ? (s as CorpusRole) : null;
}

function normalizeRecordKind(raw: unknown): CorpusRecordKind {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_RECORD_KINDS.has(s) ? (s as CorpusRecordKind) : "dialogue";
}

function normalizeChannelKind(raw: unknown): CorpusChannelKind {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_CHANNEL_KINDS.has(s) ? (s as CorpusChannelKind) : "host_native";
}

function normalizePrivacyTier(raw: unknown): CorpusPrivacyTier {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_PRIVACY_TIERS.has(s) ? (s as CorpusPrivacyTier) : "owner_private";
}

function normalizeIngestMode(raw: unknown): CorpusIngestMode {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_INGEST_MODES.has(s) ? (s as CorpusIngestMode) : "file_scan";
}

function normalizeVolumeStatus(raw: unknown): CorpusVolumeStatus {
  const s = typeof raw === "string" ? raw.trim() : "";
  return VALID_VOLUME_STATUSES.has(s) ? (s as CorpusVolumeStatus) : "sealed";
}

function toSqlInt64Param(v: number | bigint | undefined | null): number | bigint {
  if (v === null || v === undefined) return 0;
  if (typeof v === "bigint") return v;
  return Number.isFinite(v) ? Math.trunc(v) : 0;
}

function bm25ToScore(rawBm25: unknown): number {
  const val = Number(rawBm25 ?? 0);
  if (!Number.isFinite(val)) return 0.5;
  // In SQLite FTS5 bm25(), more negative = stronger match.
  // Transform monotonically to (0, +inf) so higher score = stronger match.
  return 1 / (1 + Math.exp(val / 5));
}

/** Both FTS hits and non-dialogue LIKE hits must observe the same session visibility. */
function appendSearchFilters(where: string[], values: unknown[], params: CorpusCascadeSearchParams): void {
  if (params.excludeAnalyst !== false) where.push("ses.is_analyst = 0");
  if (params.includeSubagents !== true) where.push("ses.delegation_depth = 0 AND ses.origin <> 'subagent'");
  if (params.host && params.host.trim()) {
    where.push("s.host = ?");
    values.push(params.host.trim());
  }
  if (params.projectId && params.projectId.trim()) {
    where.push("(ses.project_id = ? OR ses.project = ?)");
    const pid = params.projectId.trim();
    values.push(pid, pid);
  }
  if (params.botId && params.botId.trim()) {
    where.push("ses.bot_id = ?");
    values.push(params.botId.trim());
  }
  if (params.privacyTiers?.length) {
    where.push(`ses.privacy_tier IN (${params.privacyTiers.map(() => "?").join(", ")})`);
    values.push(...params.privacyTiers);
  }
}

const SEARCH_HIT_COLUMNS = `s.id, s.host, s.session_id, s.loc, s.part, s.role, s.record_kind,
        s.occurred_at, s.text, s.chars,
        ses.title AS session_title, ses.project_id, ses.bot_id, ses.session_uid,
        ses.channel_kind, ses.privacy_tier, ses.origin, ses.is_analyst`;

function mapSearchHit(
  row: Record<string, unknown>,
  volumeId: string,
  source: "fts" | "non_dialogue",
): CorpusCascadeHit {
  const host = String(row.host ?? "");
  const sessionId = String(row.session_id ?? "");
  const loc = String(row.loc ?? "");
  const part = Number(row.part ?? 0);
  // A cold hit reaches federated search as just a snippet. Clean the full historical
  // text here, before the first cut; never rewrite the stored evidence.
  const text = readCorpusTextSafe(String(row.text ?? ""));
  const title = strOrNull(row.session_title);
  return {
    volumeId,
    segmentId: Number(row.id ?? 0),
    host,
    sessionId,
    sessionTitle: title === null ? null : readCorpusTextSafe(title),
    loc,
    part,
    pointer: formatCorpusPointer(host, sessionId, loc, part),
    role: normalizeRole(row.role) ?? (source === "fts" ? "user" : "tool"),
    recordKind: normalizeRecordKind(row.record_kind),
    occurredAt: String(row.occurred_at ?? ""),
    text,
    snippet: makeSnippetCodePointSafe(text, 200),
    chars: Number(row.chars ?? text.length),
    score: source === "fts" ? bm25ToScore(row.rank_score) : 0.4,
    projectId: strOrNull(row.project_id),
    botId: strOrNull(row.bot_id),
    sessionUid: strOrNull(row.session_uid),
    channelKind: normalizeChannelKind(row.channel_kind),
    privacyTier: normalizePrivacyTier(row.privacy_tier),
    origin: String(row.origin ?? "main"),
    isAnalyst: Number(row.is_analyst ?? 0) === 1,
  };
}

function cleanupTempSqlite(tmpPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    try {
      const p = `${tmpPath}${suffix}`;
      if (existsSync(p)) rmSync(p, { force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

function checkSqliteIntegrityOk(db: SqlDatabase): { ok: boolean; detail: string } {
  const rows = db.prepare("PRAGMA integrity_check").all();
  if (rows.length === 1) {
    const firstVal = Object.values(rows[0] ?? {})[0];
    if (String(firstVal ?? "").toLowerCase() === "ok") {
      return { ok: true, detail: "ok" };
    }
  }
  const messages = rows
    .slice(0, 5)
    .map((r) => String(Object.values(r)[0] ?? ""))
    .filter(Boolean);
  return { ok: false, detail: messages.join("; ") || "integrity_check_failed" };
}

function parseExistingToolStats(rawJson: unknown): {
  totalCalls: number;
  failedCalls: number;
  byTool: Record<string, number>;
  lastFoldedAt: string;
} {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    return { totalCalls: 0, failedCalls: 0, byTool: {}, lastFoldedAt: "" };
  }
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { totalCalls: 0, failedCalls: 0, byTool: {}, lastFoldedAt: "" };
    }
    if (typeof parsed.totalCalls === "number" || (parsed.byTool && typeof parsed.byTool === "object")) {
      const byTool: Record<string, number> = {};
      if (parsed.byTool && typeof parsed.byTool === "object" && !Array.isArray(parsed.byTool)) {
        for (const [k, v] of Object.entries(parsed.byTool as Record<string, unknown>)) {
          const n = Number(v);
          if (Number.isFinite(n) && n > 0) byTool[k] = Math.trunc(n);
        }
      }
      const sumByTool = Object.values(byTool).reduce((acc, n) => acc + n, 0);
      const totalCalls = Number.isFinite(Number(parsed.totalCalls))
        ? Math.max(0, Math.trunc(Number(parsed.totalCalls)))
        : sumByTool;
      const failedCalls = Number.isFinite(Number(parsed.failedCalls))
        ? Math.max(0, Math.trunc(Number(parsed.failedCalls)))
        : 0;
      const lastFoldedAt = typeof parsed.lastFoldedAt === "string" ? parsed.lastFoldedAt : "";
      return { totalCalls, failedCalls, byTool, lastFoldedAt };
    }

    // Legacy flat `{ toolName: count }` format compatibility
    const byTool: Record<string, number> = {};
    let totalCalls = 0;
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) {
        const count = Math.trunc(n);
        byTool[k] = count;
        totalCalls += count;
      }
    }
    return { totalCalls, failedCalls: 0, byTool, lastFoldedAt: "" };
  } catch {
    return { totalCalls: 0, failedCalls: 0, byTool: {}, lastFoldedAt: "" };
  }
}

function quarterLabelFromIso(iso: string): { year: number; quarter: number } {
  const parsed = Date.parse(iso);
  const date = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  const year = date.getUTCFullYear();
  const quarter = Math.floor(date.getUTCMonth() / 3) + 1;
  return { year, quarter };
}

function normalizeBatchInput(batch: CorpusIngestBatchInput): {
  readonly turns: readonly CorpusIngestTurnWithDegraded[];
  readonly degraded: readonly CorpusDegradedInput[];
} {
  if ("turns" in batch && Array.isArray(batch.turns)) {
    return {
      turns: batch.turns,
      degraded: batch.degraded ?? [],
    };
  }
  const single = batch as CorpusIngestTurnWithDegraded;
  return {
    turns: [single],
    degraded: [],
  };
}

function rowToSegmentDetail(row: Record<string, unknown>, volumeId: string): CorpusSegmentDetail {
  const host = String(row.host ?? "");
  const sessionId = String(row.session_id ?? "");
  const loc = String(row.loc ?? "");
  const part = Number(row.part ?? 0);
  const text = String(row.text ?? "");
  return {
    volumeId,
    segmentId: Number(row.id ?? 0),
    host,
    sessionId,
    loc,
    part,
    pointer: formatCorpusPointer(host, sessionId, loc, part),
    role: normalizeRole(row.role) ?? "user",
    recordKind: normalizeRecordKind(row.record_kind),
    occurredAt: String(row.occurred_at ?? ""),
    text,
    chars: Number(row.chars ?? text.length),
    redactedCount: Number(row.redacted_count ?? 0),
    rawSha256: String(row.raw_sha256 ?? ""),
    storedSha256: String(row.stored_sha256 ?? ""),
    shadowed: Number(row.shadowed ?? 0) === 1,
    speakerId: strOrNull(row.speaker_id),
    speakerName: strOrNull(row.speaker_name),
    toolName: strOrNull(row.tool_name),
    toolStatus: strOrNull(row.tool_status),
    ingestMode: normalizeIngestMode(row.ingest_mode),
  };
}

// ── Main Store Implementation ────────────────────────────────────────────────

export class CorpusV3Store {
  static readonly FTS_SAMPLE_SEEK_SQL = CORPUS_FTS_SAMPLE_SEEK_SQL;

  readonly corpusRoot: string;
  readonly hotDbPath: string;
  readonly archiveDir: string;
  readonly blobsDir: string;
  readonly readOnly: boolean;
  private readonly db: SqlDatabase;

  constructor(options: CorpusV3StoreOptions) {
    this.corpusRoot = resolve(options.corpusRoot);
    this.hotDbPath = join(this.corpusRoot, "corpus.sqlite");
    this.archiveDir = join(this.corpusRoot, "corpus-archive");
    this.blobsDir = join(this.corpusRoot, "corpus-blobs");
    this.db = options.db;
    this.readOnly = options.readOnly === true;
  }

  private assertWritable(operation: string): void {
    if (this.readOnly) {
      throw new Error(`CORPUS_READ_ONLY: cannot execute ${operation} on a read-only CorpusV3Store`);
    }
  }

  private count(db: SqlDatabase, sql: string, ...params: unknown[]): number {
    const row = db.prepare(sql).get(...params);
    return Number(row?.n ?? 0);
  }

  private upsertDegradedRow(entry: CorpusDegradedInput, fallbackNow: string): void {
    const host = entry.host.trim();
    const path = redactMetaSafe(entry.path.trim(), 1024);
    const reasonCode = entry.reasonCode.trim();
    if (!host || !path || !reasonCode) return;
    const detail = redactMetaSafe(entry.detail ?? "", 2000);
    const occurredAt = normalizeCorpusTimestamp(entry.occurredAt) ?? fallbackNow;
    this.db
      .prepare(
        `INSERT INTO corpus_degraded (host, path, reason_code, detail, occurred_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(host, path, reason_code) DO UPDATE SET
           detail = excluded.detail,
           occurred_at = excluded.occurred_at`,
      )
      .run(host, path, reasonCode, detail, occurredAt);
  }

  // ── Guards & Write Path ────────────────────────────────────────────────────

  /**
   * Returns `true` if `(host, sessionId)` was explicitly tombstoned by the owner.
   * Tombstoned sessions must never be resurrected by live ingestion or backfill.
   */
  isTombstoned(host: string, sessionId: string): boolean {
    const cleanHost = host.trim();
    const cleanSession = sessionId.trim();
    if (!cleanHost || !cleanSession) return false;
    const row = this.db
      .prepare("SELECT 1 AS hit FROM corpus_tombstones WHERE host = ? AND session_id = ? LIMIT 1")
      .get(cleanHost, cleanSession);
    return row !== undefined;
  }

  /**
   * Atomically ingests one or more turns inside a single `BEGIN IMMEDIATE` short transaction.
   *
   * Guarantees:
   *  - Tombstoned sessions are skipped without resurrection (`tombstonedSkipped`).
   *  - Analyst sessions (`session.isAnalyst === true`, `options.analystSessionIds`, or already
   *    mirrored `is_analyst = 1`) are skipped to prevent recursive self-ingestion.
   *  - Every segment runs through ordered `redactCorpusText` with 200k-char truncation logged
   *    to `corpus_degraded`.
   *  - ONLY `record_kind = 'dialogue'` computes `fts_tokens`; `tool_summary` and `reasoning`
   *    always persist `fts_tokens = ""` so FTS5 stays 100% clean.
   *  - Idempotent upsert on `(host, session_id, loc, part)` with duplicate detection.
   */
  ingestBatch(
    batch: CorpusIngestBatchInput,
    options?: CorpusIngestOptions,
  ): CorpusIngestBatchResult {
    this.assertWritable("ingestBatch");
    const { turns, degraded: batchDegraded } = normalizeBatchInput(batch);
    const analystSet = options?.analystSessionIds;

    let accepted = 0;
    let inserted = 0;
    let updated = 0;
    let deduplicated = 0;
    let redactedSegments = 0;
    let tombstonedSkipped = 0;
    let sessionsUpserted = 0;
    let received = 0;
    let rejectedCount = 0;
    const errors: string[] = [];
    type SessionStat = {
      host: string;
      sessionId: string;
      received: number;
      accepted: number;
      inserted: number;
      updated: number;
      deduplicated: number;
      redactedSegments: number;
      tombstonedSkipped: number;
      rejectedCount: number;
      errors: string[];
    };
    const sessionStats = new Map<string, SessionStat>();
    const sessionStat = (host: string, sessionId: string): SessionStat => {
      const key = `${host}\u0000${sessionId}`;
      let stat = sessionStats.get(key);
      if (!stat) {
        stat = {
          host,
          sessionId,
          received: 0,
          accepted: 0,
          inserted: 0,
          updated: 0,
          deduplicated: 0,
          redactedSegments: 0,
          tombstonedSkipped: 0,
          rejectedCount: 0,
          errors: [],
        };
        sessionStats.set(key, stat);
      }
      return stat;
    };

    const now = nowIso();

    inImmediateTx(this.db, () => {
      const stmtCheckAnalyst = this.db.prepare(
        "SELECT is_analyst FROM corpus_session WHERE host = ? AND session_id = ? LIMIT 1",
      );

      const stmtUpsertSession = this.db.prepare(
        `INSERT INTO corpus_session (
           host, session_id, sid8, title, cwd, workspace, project, project_source,
           citizen_id, origin, parent_session, delegation_depth, conversation_type,
           started_at, last_event_at, segments, shadowed, extra,
           project_id, bot_id, session_uid, channel_kind, external_thread_id,
           privacy_tier, is_analyst, tool_stats_json
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, 0, 0, ?,
           ?, ?, ?, ?, ?,
           ?, 0, ?
         )
         ON CONFLICT(host, session_id) DO UPDATE SET
           sid8 = CASE WHEN excluded.sid8 <> '' THEN excluded.sid8 ELSE corpus_session.sid8 END,
           title = COALESCE(NULLIF(excluded.title, ''), corpus_session.title),
           cwd = COALESCE(NULLIF(excluded.cwd, ''), corpus_session.cwd),
           workspace = CASE WHEN excluded.workspace <> '' THEN excluded.workspace ELSE corpus_session.workspace END,
           project = CASE WHEN excluded.project <> '' THEN excluded.project ELSE corpus_session.project END,
           project_source = CASE WHEN excluded.project_source <> '' THEN excluded.project_source ELSE corpus_session.project_source END,
           citizen_id = COALESCE(excluded.citizen_id, corpus_session.citizen_id),
           origin = CASE WHEN excluded.origin <> '' THEN excluded.origin ELSE corpus_session.origin END,
           -- O-05 self-heal: an authoritative main-session scan (origin=main, no parent) repairs an
           -- existing row that a sidechain file previously misclassified as subagent (MAX alone
           -- would keep delegation_depth >= 1 forever and hide the main session from default search).
           parent_session = CASE
             WHEN excluded.origin = 'main' AND excluded.parent_session IS NULL THEN NULL
             ELSE COALESCE(excluded.parent_session, corpus_session.parent_session)
           END,
           delegation_depth = CASE
             WHEN excluded.origin = 'main' AND excluded.parent_session IS NULL THEN 0
             ELSE MAX(corpus_session.delegation_depth, excluded.delegation_depth)
           END,
           conversation_type = CASE
             WHEN excluded.conversation_type <> 'unknown' THEN excluded.conversation_type
             ELSE corpus_session.conversation_type
           END,
           started_at = CASE
             WHEN corpus_session.started_at IS NULL THEN excluded.started_at
             WHEN excluded.started_at IS NOT NULL AND excluded.started_at < corpus_session.started_at THEN excluded.started_at
             ELSE corpus_session.started_at
           END,
           last_event_at = CASE
             WHEN corpus_session.last_event_at IS NULL THEN excluded.last_event_at
             WHEN excluded.last_event_at IS NOT NULL AND excluded.last_event_at > corpus_session.last_event_at THEN excluded.last_event_at
             ELSE corpus_session.last_event_at
           END,
           extra = COALESCE(excluded.extra, corpus_session.extra),
           project_id = COALESCE(excluded.project_id, corpus_session.project_id),
           bot_id = COALESCE(excluded.bot_id, corpus_session.bot_id),
           session_uid = COALESCE(excluded.session_uid, corpus_session.session_uid),
           channel_kind = CASE WHEN excluded.channel_kind <> '' THEN excluded.channel_kind ELSE corpus_session.channel_kind END,
           external_thread_id = COALESCE(excluded.external_thread_id, corpus_session.external_thread_id),
           privacy_tier = CASE WHEN excluded.privacy_tier <> '' THEN excluded.privacy_tier ELSE corpus_session.privacy_tier END`,
      );

      const stmtFindExistingSeg = this.db.prepare(
        `SELECT id, role, stored_sha256, shadowed, record_kind, fts_tokens,
                tool_name, tool_status, speaker_id, speaker_name, occurred_at,
                source_truncated, source_original_chars
         FROM corpus_segment
         WHERE host = ? AND session_id = ? AND loc = ? AND part = ?
         LIMIT 1`,
      );

      const stmtUpsertSegment = this.db.prepare(
        `INSERT INTO corpus_segment (
           host, session_id, loc, part, role, msg_id, turn, step,
           occurred_at, text, chars, redacted_count, raw_sha256, stored_sha256,
           byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens,
           record_kind, source_kind, speaker_id, speaker_name, tool_name, tool_status, ingest_mode,
           source_truncated, source_original_chars
         ) VALUES (
           ?, ?, ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?, ?, ?, ?, ?
         )
         ON CONFLICT(host, session_id, loc, part) DO UPDATE SET
           role = excluded.role,
           msg_id = COALESCE(excluded.msg_id, corpus_segment.msg_id),
           turn = COALESCE(excluded.turn, corpus_segment.turn),
           step = COALESCE(excluded.step, corpus_segment.step),
           occurred_at = excluded.occurred_at,
           text = excluded.text,
           chars = excluded.chars,
           redacted_count = excluded.redacted_count,
           raw_sha256 = excluded.raw_sha256,
           stored_sha256 = excluded.stored_sha256,
           byte_from = excluded.byte_from,
           byte_to = excluded.byte_to,
           offset_space = excluded.offset_space,
           shadowed = excluded.shadowed,
           ingested_at = excluded.ingested_at,
           fts_tokens = excluded.fts_tokens,
           record_kind = excluded.record_kind,
           source_kind = excluded.source_kind,
           speaker_id = excluded.speaker_id,
           speaker_name = excluded.speaker_name,
           tool_name = excluded.tool_name,
           tool_status = excluded.tool_status,
           ingest_mode = excluded.ingest_mode,
           source_truncated = excluded.source_truncated,
           source_original_chars = excluded.source_original_chars`,
      );

      const stmtSessionAgg = this.db.prepare(
        `SELECT COUNT(*) AS cnt, MIN(occurred_at) AS min_at, MAX(occurred_at) AS max_at
         FROM corpus_segment
         WHERE host = ? AND session_id = ?`,
      );

      const stmtSyncSessionStats = this.db.prepare(
        `UPDATE corpus_session
         SET segments = ?,
             started_at = CASE
               WHEN started_at IS NULL THEN ?
               WHEN ? IS NOT NULL AND ? < started_at THEN ?
               ELSE started_at
             END,
             last_event_at = CASE
               WHEN last_event_at IS NULL THEN ?
               WHEN ? IS NOT NULL AND ? > last_event_at THEN ?
               ELSE last_event_at
             END
         WHERE host = ? AND session_id = ?`,
      );

      const stmtUpsertSource = this.db.prepare(
        `INSERT INTO corpus_source (
           host, session_id, path, format, bytes_total, mtime_ns,
           events_seen, segments_kept, status, first_ingested_at, last_ingested_at,
           source_key, last_seq_seen, last_line_seen, last_step_idx,
           revision_token, degraded_reason
         ) VALUES (
           ?, ?, ?, ?, ?, ?,
           ?, ?, ?, ?, ?,
           ?, ?, ?, ?,
           ?, ?
         )
         ON CONFLICT(host, session_id) DO UPDATE SET
           path = excluded.path,
           format = excluded.format,
           bytes_total = excluded.bytes_total,
           mtime_ns = excluded.mtime_ns,
           events_seen = excluded.events_seen,
           segments_kept = excluded.segments_kept,
           status = excluded.status,
           last_ingested_at = excluded.last_ingested_at,
           source_key = CASE WHEN excluded.source_key <> '' THEN excluded.source_key ELSE corpus_source.source_key END,
           last_seq_seen = COALESCE(excluded.last_seq_seen, corpus_source.last_seq_seen),
           last_line_seen = COALESCE(excluded.last_line_seen, corpus_source.last_line_seen),
           last_step_idx = COALESCE(excluded.last_step_idx, corpus_source.last_step_idx),
           revision_token = CASE WHEN excluded.revision_token <> '' THEN excluded.revision_token ELSE corpus_source.revision_token END,
           degraded_reason = excluded.degraded_reason`,
      );

      for (let turnIndex = 0; turnIndex < turns.length; turnIndex += 1) {
        const turn = turns[turnIndex]!;
        const s = turn.session;
        const host = typeof s?.host === "string" ? s.host.trim() : "";
        const sessionId = typeof s?.sessionId === "string" ? s.sessionId.trim() : "";
        if (!host || !sessionId) {
          const turnSegments = Array.isArray(turn.segments) ? turn.segments.length : 0;
          received += turnSegments;
          rejectedCount += turnSegments;
          errors.push(`INVALID_TURN: turn #${String(turnIndex)} missing host or sessionId`);
          continue;
        }
        const stat = sessionStat(host, sessionId);
        const turnSegments = Array.isArray(turn.segments) ? turn.segments : [];
        const rejectedBeforeThisTurn = stat.rejectedCount;

        // Guard 1: Tombstone check (never resurrect owner-deleted sessions)
        if (this.isTombstoned(host, sessionId)) {
          tombstonedSkipped += Math.max(1, turnSegments.length);
          stat.tombstonedSkipped += Math.max(1, turnSegments.length);
          continue;
        }

        // Guard 2: Analyst recursion guard (explicit flag, caller set, or persisted mirror)
        const inAnalystSet = Boolean(
          analystSet
            && (analystSet.has(sessionId)
              || (s.sessionUid ? analystSet.has(s.sessionUid) : false)
              || analystSet.has(`${host}:${sessionId}`)),
        );
        const existingSession = stmtCheckAnalyst.get(host, sessionId);
        const alreadyAnalyst = existingSession !== undefined && Number(existingSession.is_analyst ?? 0) === 1;
        if (s.isAnalyst === true || inAnalystSet || alreadyAnalyst) {
          continue;
        }

        received += turnSegments.length;
        stat.received += turnSegments.length;

        // Upsert corpus_session with redacted metadata
        const sid8 = s.sid8 && s.sid8.trim().length > 0 ? s.sid8.trim().slice(0, 16) : sessionId.slice(0, 8);
        const title = s.title != null ? redactMetaSafe(s.title) : null;
        const cwd = s.cwd != null ? redactMetaSafe(s.cwd) : null;
        const workspace = s.workspace ? redactMetaSafe(s.workspace, 512) : "";
        const project = s.project ? redactMetaSafe(s.project, 256) : "";
        const projectSource = s.projectSource ? s.projectSource.trim() : "";
        const citizenId = s.citizenId ?? null;
        const origin = s.origin && s.origin.trim().length > 0 ? s.origin.trim() : "main";
        const parentSession = s.parentSession ?? null;
        const delegationDepth =
          typeof s.delegationDepth === "number" && Number.isFinite(s.delegationDepth) && s.delegationDepth >= 0
            ? Math.trunc(s.delegationDepth)
            : 0;
        const conversationType =
          s.conversationType && s.conversationType.trim().length > 0 ? s.conversationType.trim() : "unknown";
        const startedAtRaw = s.startedAt ?? null;
        const lastEventAtRaw = s.lastEventAt ?? null;
        const startedAt = startedAtRaw === null ? null : normalizeCorpusTimestamp(startedAtRaw);
        const lastEventAt = lastEventAtRaw === null ? null : normalizeCorpusTimestamp(lastEventAtRaw);
        if (startedAtRaw !== null && startedAt === null) {
          const message = `INVALID_SESSION_TIME: turn #${String(turnIndex)} has invalid startedAt format`;
          errors.push(message);
          stat.errors.push(message);
        }
        if (lastEventAtRaw !== null && lastEventAt === null) {
          const message = `INVALID_SESSION_TIME: turn #${String(turnIndex)} has invalid lastEventAt format`;
          errors.push(message);
          stat.errors.push(message);
        }
        const extraJson = s.extra != null ? JSON.stringify(s.extra) : null;
        const projectId = s.projectId ?? null;
        const botId = s.botId ?? null;
        const sessionUid = s.sessionUid ?? null;
        const channelKind = normalizeChannelKind(s.channelKind);
        const externalThreadId = s.externalThreadId ?? null;
        const privacyTier = normalizePrivacyTier(s.privacyTier);
        const toolStatsJson = s.toolStats != null ? JSON.stringify(s.toolStats) : "{}";

        stmtUpsertSession.run(
          host,
          sessionId,
          sid8,
          title,
          cwd,
          workspace,
          project,
          projectSource,
          citizenId,
          origin,
          parentSession,
          delegationDepth,
          conversationType,
          startedAt,
          lastEventAt,
          extraJson,
          projectId,
          botId,
          sessionUid,
          channelKind,
          externalThreadId,
          privacyTier,
          toolStatsJson,
        );
        sessionsUpserted += 1;

        // Upsert segments
        for (let segIndex = 0; segIndex < turnSegments.length; segIndex += 1) {
          const seg = turnSegments[segIndex]!;
          const segHost = typeof seg.host === "string" && seg.host.trim().length > 0 ? seg.host.trim() : host;
          const segSessionId =
            typeof seg.sessionId === "string" && seg.sessionId.trim().length > 0
              ? seg.sessionId.trim()
              : sessionId;
          if (segHost !== host || segSessionId !== sessionId) {
            const message = `SEGMENT_SESSION_MISMATCH: segment #${String(segIndex)} in turn #${String(turnIndex)} does not match the turn session`;
            errors.push(message);
            stat.errors.push(message);
            rejectedCount += 1;
            stat.rejectedCount += 1;
            continue;
          }

          const loc = typeof seg.loc === "string" ? seg.loc.trim() : "";
          if (!loc) {
            const message = `INVALID_SEGMENT: segment #${String(segIndex)} in turn #${String(turnIndex)} has an empty loc`;
            errors.push(message);
            stat.errors.push(message);
            rejectedCount += 1;
            stat.rejectedCount += 1;
            continue;
          }

          const role = normalizeRole(seg.role);
          if (!role) {
            const message = `INVALID_SEGMENT_ROLE: segment #${String(segIndex)} in turn #${String(turnIndex)} has an unsupported role`;
            errors.push(message);
            stat.errors.push(message);
            rejectedCount += 1;
            stat.rejectedCount += 1;
            continue;
          }

          const part =
            typeof seg.part === "number" && Number.isInteger(seg.part) && seg.part >= 0
              ? seg.part
              : 0;
          const occurredAtInput =
            typeof seg.occurredAt === "string" && seg.occurredAt.trim().length > 0
              ? seg.occurredAt.trim()
              : null;
          const occurredAt = occurredAtInput === null ? now : normalizeCorpusTimestamp(occurredAtInput);
          if (occurredAt === null) {
            const message = `INVALID_OCCURRED_AT: segment #${String(segIndex)} in turn #${String(turnIndex)} has invalid occurredAt format`;
            errors.push(message);
            stat.errors.push(message);
            rejectedCount += 1;
            stat.rejectedCount += 1;
            continue;
          }
          const rawText = typeof seg.text === "string" ? seg.text : "";
          // G3-Y2: keep the truncation fact and pre-truncation length on the row itself;
          // slice on a Unicode code point boundary so a surrogate pair is never split.
          const redacted = redactCorpusText(rawText, Number.MAX_SAFE_INTEGER);
          const sourceOriginalChars = redacted.chars;
          const sourceTruncated = sourceOriginalChars > DEFAULT_MAX_CORPUS_CHARS;
          const storedText = sourceTruncated
            ? truncateCodePoints(redacted.storedText, DEFAULT_MAX_CORPUS_CHARS)
            : redacted.storedText;
          const storedSha256 = sourceTruncated ? sha256Hex(storedText) : redacted.storedSha256;
          if (redacted.redactedCount > 0) {
            redactedSegments += 1;
            stat.redactedSegments += 1;
          }
          if (sourceTruncated) {
            this.upsertDegradedRow(
              {
                host,
                path: turn.source?.path ?? formatCorpusPointer(host, sessionId, loc, part),
                reasonCode: "segment_truncated",
                detail: `Segment ${loc}#${String(part)} truncated from ${String(sourceOriginalChars)} to ${String(storedText.length)} chars`,
                occurredAt: now,
              },
              now,
            );
          }

          const recordKind = normalizeRecordKind(seg.recordKind);
          // Strict FTS5 purity: ONLY `dialogue` computes fts_tokens.
          // `tool_summary` and `reasoning` always write `""`.
          const ftsTokens =
            recordKind === "dialogue"
              ? ftsTerms(tokenize(storedText)).join(" ")
              : "";

          const shadowed = seg.shadowed === true ? 1 : 0;
          const ingestMode = normalizeIngestMode(seg.ingestMode ?? turn.ingestMode);
          const sourceKind = seg.sourceKind ? seg.sourceKind.trim() : "";
          const speakerId = seg.speakerId ?? null;
          const speakerName = seg.speakerName != null ? redactMetaSafe(seg.speakerName, 128) : null;
          const toolName = seg.toolName != null ? redactMetaSafe(seg.toolName, 128) : null;
          const toolStatus = seg.toolStatus != null ? redactMetaSafe(seg.toolStatus, 64) : null;
          const byteFrom =
            typeof seg.byteFrom === "number" && Number.isFinite(seg.byteFrom) && seg.byteFrom >= 0
              ? Math.trunc(seg.byteFrom)
              : 0;
          const byteTo =
            typeof seg.byteTo === "number" && Number.isFinite(seg.byteTo) && seg.byteTo >= byteFrom
              ? Math.trunc(seg.byteTo)
              : byteFrom + Buffer.byteLength(rawText, "utf8");
          const offsetSpace = seg.offsetSpace && seg.offsetSpace.trim().length > 0 ? seg.offsetSpace.trim() : "utf8_bytes";

          const existing = stmtFindExistingSeg.get(host, sessionId, loc, part);
          if (existing !== undefined) {
            const unchanged =
              String(existing.stored_sha256 ?? "") === storedSha256
              && Number(existing.shadowed ?? 0) === shadowed
              && String(existing.record_kind ?? "dialogue") === recordKind
              && String(existing.role ?? "") === role
              && String(existing.fts_tokens ?? "") === ftsTokens
              && strOrNull(existing.tool_name) === toolName
              && strOrNull(existing.tool_status) === toolStatus
              && strOrNull(existing.speaker_id) === speakerId
              && strOrNull(existing.speaker_name) === speakerName
              && String(existing.occurred_at ?? "") === occurredAt
              && Number(existing.source_truncated ?? -1) === (sourceTruncated ? 1 : 0)
              && Number(existing.source_original_chars ?? -1) === sourceOriginalChars;
            if (unchanged) {
              deduplicated += 1;
              accepted += 1;
              stat.accepted += 1;
              stat.deduplicated += 1;
              continue;
            }
          }

          stmtUpsertSegment.run(
            host,
            sessionId,
            loc,
            part,
            role,
            seg.msgId ?? null,
            seg.turn ?? null,
            seg.step ?? null,
            occurredAt,
            storedText,
            storedText.length,
            redacted.redactedCount,
            redacted.rawSha256,
            storedSha256,
            byteFrom,
            byteTo,
            offsetSpace,
            shadowed,
            now,
            ftsTokens,
            recordKind,
            sourceKind,
            speakerId,
            speakerName,
            toolName,
            toolStatus,
            ingestMode,
            sourceTruncated ? 1 : 0,
            sourceOriginalChars,
          );

          if (existing !== undefined) {
            updated += 1;
            stat.updated += 1;
          } else {
            inserted += 1;
            stat.inserted += 1;
          }
          accepted += 1;
          stat.accepted += 1;
        }

        // Sync corpus_session segment count & timestamp bounds
        const agg = stmtSessionAgg.get(host, sessionId);
        const segCount = Number(agg?.cnt ?? 0);
        const minAt = strOrNull(agg?.min_at);
        const maxAt = strOrNull(agg?.max_at);
        stmtSyncSessionStats.run(
          segCount,
          minAt,
          minAt,
          minAt,
          minAt,
          maxAt,
          maxAt,
          maxAt,
          maxAt,
          host,
          sessionId,
        );

        // Sync corpus_source watermark if provided
        if (turn.source) {
          const src = turn.source;
          const srcPath = redactMetaSafe(src.path.trim(), 1024);
          const srcFormat = src.format.trim() || "unknown";
          const bytesTotal =
            typeof src.bytesTotal === "number" && Number.isFinite(src.bytesTotal) && src.bytesTotal >= 0
              ? Math.trunc(src.bytesTotal)
              : 0;
          const mtimeNs = toSqlInt64Param(src.mtimeNs);
          const eventsSeen =
            typeof src.eventsSeen === "number" && Number.isFinite(src.eventsSeen) && src.eventsSeen >= 0
              ? Math.trunc(src.eventsSeen)
              : segCount;
          const status = src.status && src.status.trim().length > 0 ? src.status.trim() : "ok";
          const sourceKey = src.sourceKey ? src.sourceKey.trim() : "";
          // W4 O7: a batch with rejected rows must not advance the source checkpoint past
          // the unpersisted bad row. Null falls back to the existing value via COALESCE.
          const turnHadRejection = stat.rejectedCount > rejectedBeforeThisTurn;
          const lastSeqSeen = turnHadRejection ? null : (src.lastSeqSeen ?? null);
          const lastLineSeen = turnHadRejection ? null : (src.lastLineSeen ?? null);
          const lastStepIdx = src.lastStepIdx ?? null;
          const revisionToken = src.revisionToken ? src.revisionToken.trim() : "";
          const degradedReason = src.degradedReason ? redactMetaSafe(src.degradedReason, 512) : "";

          stmtUpsertSource.run(
            host,
            sessionId,
            srcPath,
            srcFormat,
            bytesTotal,
            mtimeNs,
            eventsSeen,
            segCount,
            status,
            now,
            now,
            sourceKey,
            lastSeqSeen,
            lastLineSeen,
            lastStepIdx,
            revisionToken,
            degradedReason,
          );
        }

        // Turn-level degraded records
        if (turn.degraded && turn.degraded.length > 0) {
          for (const entry of turn.degraded) {
            this.upsertDegradedRow(entry, now);
          }
        }
      }

      // Batch-level degraded records
      for (const entry of batchDegraded) {
        this.upsertDegradedRow(entry, now);
      }
    });

    const perSession = [...sessionStats.values()].map((s) => ({ ...s, errors: [...s.errors] }));
    return {
      accepted,
      inserted,
      updated,
      deduplicated,
      redactedSegments,
      tombstonedSkipped,
      sessionsUpserted,
      received,
      rejectedCount,
      perSession,
      errors,
    };
  }

  /**
   * Marks specified `loc` entries of a session as `shadowed = 1`.
   * The `0003` single UPDATE trigger `trg_cseg_fts_au` automatically removes them from FTS5
   * while preserving the raw rows in `corpus_segment`.
   *
   * Why ONE trigger that deletes BEFORE it inserts (never split it back into two sibling
   * `..._au_del` / `..._au_ins` triggers): FTS5 external content requires the `'delete'` command
   * with the OLD token payload to run before indexing the NEW payload, and SQLite fires
   * same-event triggers in REVERSE creation order — the split pair ran insert first and zeroed
   * `_docsize`, corrupting the inverted index ("database disk image is malformed" on the next write).
   */
  markSessionShadowed(host: string, sessionId: string, locs: readonly string[]): number {
    this.assertWritable("markSessionShadowed");
    const cleanHost = host.trim();
    const cleanSession = sessionId.trim();
    if (!cleanHost || !cleanSession || locs.length === 0) return 0;

    return inImmediateTx(this.db, () => {
      const stmt = this.db.prepare(
        `UPDATE corpus_segment
         SET shadowed = 1
         WHERE host = ? AND session_id = ? AND loc = ? AND shadowed = 0`,
      );
      let total = 0;
      for (const rawLoc of locs) {
        const loc = rawLoc.trim();
        if (!loc) continue;
        const res = stmt.run(cleanHost, cleanSession, loc);
        total += Number(res.changes ?? 0);
      }
      return total;
    });
  }

  /**
   * Mirrors `is_analyst` flag onto `corpus_session` so recursive ingestion and
   * default analyst-excluded searches stay consistent.
   */
  markSessionAnalystMirror(host: string, sessionId: string, isAnalyst: boolean): boolean {
    this.assertWritable("markSessionAnalystMirror");
    const cleanHost = host.trim();
    const cleanSession = sessionId.trim();
    if (!cleanHost || !cleanSession) return false;

    return inImmediateTx(this.db, () => {
      const res = this.db
        .prepare("UPDATE corpus_session SET is_analyst = ? WHERE host = ? AND session_id = ?")
        .run(isAnalyst ? 1 : 0, cleanHost, cleanSession);
      return Number(res.changes ?? 0) > 0;
    });
  }

  /**
   * Deletes all hot-DB segments, sources, and session metadata for `(host, sessionId)`
   * and writes a permanent tombstone in `corpus_tombstones` to block resurrection.
   */
  deleteSessionWithTombstone(
    host: string,
    sessionId: string,
    reason: string = "owner_deleted",
    deletedBy: string = "owner",
  ): DeleteSessionTombstoneResult {
    this.assertWritable("deleteSessionWithTombstone");
    const cleanHost = host.trim();
    const cleanSession = sessionId.trim();
    if (!cleanHost || !cleanSession) {
      throw new Error("INVALID_DELETE_SESSION: host and sessionId are required");
    }

    const tombstoneId = nextId("tombstone");
    const deletedAt = nowIso();
    const safeReason = redactMetaSafe(reason, 512);
    const safeDeletedBy = redactMetaSafe(deletedBy || "owner", 128) || "owner";

    return inImmediateTx(this.db, () => {
      // Delete segments first (FK on corpus_session; triggers automatically remove FTS5 rows)
      const segRes = this.db
        .prepare("DELETE FROM corpus_segment WHERE host = ? AND session_id = ?")
        .run(cleanHost, cleanSession);
      const srcRes = this.db
        .prepare("DELETE FROM corpus_source WHERE host = ? AND session_id = ?")
        .run(cleanHost, cleanSession);
      const sesRes = this.db
        .prepare("DELETE FROM corpus_session WHERE host = ? AND session_id = ?")
        .run(cleanHost, cleanSession);

      this.db
        .prepare(
          `INSERT INTO corpus_tombstones (tombstone_id, host, session_id, reason, deleted_by, deleted_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(host, session_id) DO UPDATE SET
             reason = excluded.reason,
             deleted_by = excluded.deleted_by,
             deleted_at = excluded.deleted_at`,
        )
        .run(tombstoneId, cleanHost, cleanSession, safeReason, safeDeletedBy, deletedAt);

      const persisted = this.db
        .prepare("SELECT tombstone_id FROM corpus_tombstones WHERE host = ? AND session_id = ?")
        .get(cleanHost, cleanSession);

      return {
        tombstoneId: String(persisted?.tombstone_id ?? tombstoneId),
        deletedSegments: Number(segRes.changes ?? 0),
        deletedSources: Number(srcRes.changes ?? 0),
        deletedSessions: Number(sesRes.changes ?? 0),
      };
    });
  }

  // ── L0 External Blobs (`corpus-blobs/`) ────────────────────────────────────

  /**
   * Atomically stores an external binary blob under `<corpusRoot>/corpus-blobs/<ab>/<sha256>`.
   * Content-addressed deduplication: skips write when identical file already exists.
   */
  putBlob(bytes: Buffer | Uint8Array): CorpusBlobPutResult {
    this.assertWritable("putBlob");
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha256 = sha256Hex(buf);
    const shard = sha256.slice(0, 2);
    const relPath = `${shard}/${sha256}`;
    const absPath = join(this.blobsDir, shard, sha256);

    if (existsSync(absPath)) {
      const existingSize = fileSizeOrZero(absPath);
      if (existingSize === buf.byteLength) {
        return { sha256, sizeBytes: buf.byteLength, relPath };
      }
    }

    mkdirSync(dirname(absPath), { recursive: true });
    const tmpPath = `${absPath}.tmp.${String(process.pid)}.${String(Date.now())}.${Math.random().toString(16).slice(2, 8)}`;
    try {
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, absPath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    return { sha256, sizeBytes: buf.byteLength, relPath };
  }

  /**
   * Checks existence and byte size of a content-addressed blob.
   * Honestly returns `{ exists: false }` if the user manually deleted the blob file.
   */
  getBlobStatus(sha256: string): CorpusBlobStatus {
    const clean = typeof sha256 === "string" ? sha256.trim().toLowerCase() : "";
    if (!SHA256_HEX_RE.test(clean)) {
      return { exists: false, absPath: "", sizeBytes: 0 };
    }
    const absPath = join(this.blobsDir, clean.slice(0, 2), clean);
    try {
      const st = statSync(absPath);
      if (st.isFile()) {
        return { exists: true, absPath, sizeBytes: st.size };
      }
      return { exists: false, absPath, sizeBytes: 0 };
    } catch {
      return { exists: false, absPath, sizeBytes: 0 };
    }
  }

  // ── L1 90-Day `tool_summary` Folding ───────────────────────────────────────

  /**
   * Folds expired `tool_summary` segments (`occurred_at < cutoffIso`) into each
   * session's `corpus_session.tool_stats_json`, deletes the expired rows (zero FTS5
   * churn because `tool_summary` never enters FTS5), and runs `PRAGMA incremental_vacuum(64)`.
   */
  foldExpiredToolSummaries(
    retentionDays: number = 90,
    currentIso?: string,
  ): FoldToolSummariesResult {
    this.assertWritable("foldExpiredToolSummaries");
    const safeDays = Number.isFinite(retentionDays) && retentionDays >= 0 ? retentionDays : 90;
    const refIso = currentIso && currentIso.trim().length > 0 ? currentIso.trim() : nowIso();
    const refMs = Number.isFinite(Date.parse(refIso)) ? Date.parse(refIso) : Date.now();
    const cutoffIso = new Date(refMs - safeDays * 86_400_000).toISOString();

    const result = inImmediateTx(this.db, () => {
      const expiredRows = this.db
        .prepare(
          `SELECT host, session_id, tool_name, tool_status
           FROM corpus_segment
           WHERE record_kind = 'tool_summary' AND occurred_at < ?`,
        )
        .all(cutoffIso);

      if (expiredRows.length === 0) {
        return { cutoffIso, sessionsUpdated: 0, segmentsDeleted: 0 };
      }

      type DeltaBucket = {
        readonly host: string;
        readonly sessionId: string;
        totalCalls: number;
        failedCalls: number;
        byTool: Record<string, number>;
      };
      const buckets = new Map<string, DeltaBucket>();

      for (const row of expiredRows) {
        const host = String(row.host ?? "");
        const sessionId = String(row.session_id ?? "");
        const key = `${host}\0${sessionId}`;
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = { host, sessionId, totalCalls: 0, failedCalls: 0, byTool: {} };
          buckets.set(key, bucket);
        }
        bucket.totalCalls += 1;
        const toolName = (strOrNull(row.tool_name) ?? "unknown").trim() || "unknown";
        bucket.byTool[toolName] = (bucket.byTool[toolName] ?? 0) + 1;
        const statusNorm = (strOrNull(row.tool_status) ?? "ok").trim().toLowerCase();
        if (!OK_TOOL_STATUSES.has(statusNorm)) {
          bucket.failedCalls += 1;
        }
      }

      const stmtReadStats = this.db.prepare(
        "SELECT tool_stats_json FROM corpus_session WHERE host = ? AND session_id = ?",
      );
      const stmtWriteStats = this.db.prepare(
        "UPDATE corpus_session SET tool_stats_json = ? WHERE host = ? AND session_id = ?",
      );

      let sessionsUpdated = 0;
      for (const bucket of buckets.values()) {
        const currentRow = stmtReadStats.get(bucket.host, bucket.sessionId);
        const existing = parseExistingToolStats(currentRow?.tool_stats_json);
        const mergedByTool: Record<string, number> = { ...existing.byTool };
        for (const [tool, count] of Object.entries(bucket.byTool)) {
          mergedByTool[tool] = (mergedByTool[tool] ?? 0) + count;
        }
        const merged: FoldedToolStats = {
          totalCalls: existing.totalCalls + bucket.totalCalls,
          failedCalls: existing.failedCalls + bucket.failedCalls,
          byTool: mergedByTool,
          lastFoldedAt: refIso,
        };
        const upd = stmtWriteStats.run(JSON.stringify(merged), bucket.host, bucket.sessionId);
        if (Number(upd.changes ?? 0) > 0) sessionsUpdated += 1;
      }

      const delRes = this.db
        .prepare("DELETE FROM corpus_segment WHERE record_kind = 'tool_summary' AND occurred_at < ?")
        .run(cutoffIso);
      const segmentsDeleted = Number(delRes.changes ?? 0);

      // Keep corpus_session.segments accurate for affected sessions
      const stmtRecount = this.db.prepare(
        `UPDATE corpus_session
         SET segments = (
           SELECT COUNT(*) FROM corpus_segment
           WHERE corpus_segment.host = corpus_session.host
             AND corpus_segment.session_id = corpus_session.session_id
         )
         WHERE host = ? AND session_id = ?`,
      );
      for (const bucket of buckets.values()) {
        stmtRecount.run(bucket.host, bucket.sessionId);
      }

      return { cutoffIso, sessionsUpdated, segmentsDeleted };
    });

    if (result.segmentsDeleted > 0) {
      try {
        this.db.exec("PRAGMA incremental_vacuum(64)");
      } catch {
        // incremental_vacuum is a best-effort reclaim outside tx
      }
    }

    return result;
  }

  // ── L2 Read-Only Sealed Cold Volume Rolling ────────────────────────────────

  private allocateColdVolumeFileName(year: number, quarter: number): {
    readonly fileName: string;
    readonly label: string;
  } {
    const existingRows = this.db.prepare("SELECT file_name FROM corpus_volumes").all();
    const used = new Set<string>(existingRows.map((r) => String(r.file_name ?? "")));

    const basePrefix = `corpus-${String(year)}-Q${String(quarter)}`;
    for (let seq = 1; seq <= 999; seq += 1) {
      const candidate =
        seq === 1
          ? `${basePrefix}.sqlite`
          : `${basePrefix}-${String(seq).padStart(2, "0")}.sqlite`;
      if (!used.has(candidate) && !existsSync(join(this.archiveDir, candidate))) {
        const label =
          seq === 1
            ? `${String(year)} Q${String(quarter)}`
            : `${String(year)} Q${String(quarter)} #${String(seq).padStart(2, "0")}`;
        return { fileName: candidate, label };
      }
    }
    const fallbackId = nextId("corpusVolume");
    return {
      fileName: `${basePrefix}-${fallbackId}.sqlite`,
      label: `${String(year)} Q${String(quarter)} (${fallbackId})`,
    };
  }

  /**
   * Atomically relocates whole inactive sessions from L1 hot DB into a sealed,
   * self-contained L2 cold SQLite volume (`<corpusRoot>/corpus-archive/corpus-YYYY-Q#.sqlite`).
   *
   * O2 (all-tier whole-session move): EVERY tier of a rolled session
   * (`dialogue` / `tool_summary` / `reasoning`) is copied into the cold volume before the hot
   * rows are deleted. The previous dialogue-only copy silently destroyed `tool_summary` and
   * `reasoning` segments because the hot DELETE always removed the whole session.
   *
   * Failure-safe guarantee: hot DB rows are NEVER deleted unless the cold volume
   * passes per-tier row-count parity, `PRAGMA integrity_check`, SHA-256 hashing, and atomic rename.
   */
  rollColdVolume(
    config: CorpusTieringConfig = DEFAULT_CORPUS_TIERING_CONFIG,
    options?: RollColdVolumeOptions,
  ): RollColdVolumeResult {
    this.assertWritable("rollColdVolume");
    const force = options?.force === true;
    const refIso = options?.nowIso && options.nowIso.trim().length > 0 ? options.nowIso.trim() : nowIso();
    const refMs = Number.isFinite(Date.parse(refIso)) ? Date.parse(refIso) : Date.now();
    const retentionDays =
      Number.isFinite(config.hotRetentionDays) && config.hotRetentionDays >= 0
        ? config.hotRetentionDays
        : DEFAULT_CORPUS_TIERING_CONFIG.hotRetentionDays;
    const hotMaxBytes =
      Number.isFinite(config.hotMaxBytes) && config.hotMaxBytes > 0
        ? config.hotMaxBytes
        : DEFAULT_CORPUS_TIERING_CONFIG.hotMaxBytes;
    const cutoffIso = new Date(refMs - retentionDays * 86_400_000).toISOString();
    const maxSessions = Math.max(1, Math.min(200, Math.trunc(options?.maxSessionsPerVolume ?? 200)));
    const maxSegments = Math.max(
      1,
      Math.min(100_000, Math.trunc(options?.maxSegmentsPerVolume ?? DEFAULT_MAX_SEGMENTS_PER_VOLUME)),
    );

    const hotBytes = fileSizeOrZero(this.hotDbPath);
    const overWaterMark = hotBytes >= hotMaxBytes;

    // Pick oldest whole sessions first (expired by retention; on forced/size pressure fall back
    // to the oldest sessions regardless of age).
    let candidates = this.db
      .prepare(
        `SELECT * FROM corpus_session
         WHERE COALESCE(last_event_at, started_at, '') <> ''
           AND COALESCE(last_event_at, started_at, '') < ?
         ORDER BY COALESCE(last_event_at, started_at, '') ASC, host ASC, session_id ASC
         LIMIT ?`,
      )
      .all(cutoffIso, maxSessions);
    if (candidates.length === 0 && (force || overWaterMark)) {
      candidates = this.db
        .prepare(
          `SELECT * FROM corpus_session
           ORDER BY COALESCE(last_event_at, started_at, '') ASC, host ASC, session_id ASC
           LIMIT ?`,
        )
        .all(maxSessions);
    }

    if (candidates.length === 0) {
      return {
        rolled: false,
        reason: force ? "no_sessions_available" : "within_retention_and_size_budget",
        volume: null,
        sessionsMoved: 0,
        segmentsMoved: 0,
        hotDeletedSegments: 0,
        segmentsBeforeTotal: 0,
        segmentsCopiedByKind: { dialogue: 0, toolSummary: 0, reasoning: 0 },
        hotRemainingSegments: 0,
        foldedToolSummarySegments: 0,
        conserved: true,
        conservationDetail: "no_sessions_rolled: 0 == 0 + 0 + 0",
      };
    }

    // Whole-session step budget: stop before a session would push the volume past the segment
    // budget. The first session is always included whole (even if oversized) to preserve the
    // whole-session atomic-move invariant.
    const countSessionSegments = this.db.prepare(
      "SELECT COUNT(*) AS n FROM corpus_segment WHERE host = ? AND session_id = ?",
    );
    const targetSessions: Array<Record<string, unknown>> = [];
    let plannedSegments = 0;
    for (const ses of candidates) {
      const n = Number(countSessionSegments.get(String(ses.host), String(ses.session_id))?.n ?? 0);
      if (targetSessions.length > 0 && n > 0 && plannedSegments + n > maxSegments) break;
      targetSessions.push(ses);
      plannedSegments += n;
    }

    // Collect all-tier accounting and time bounds via SQL aggregates only. Segment rows are
    // streamed straight from the hot DB into the cold file below — never materialized into a JS
    // array (`movedSegments`) as the previous implementation did.
    const sessionKeys: Array<{ readonly host: string; readonly sessionId: string }> = targetSessions.map((r) => ({
      host: String(r.host),
      sessionId: String(r.session_id),
    }));
    const stmtKindCounts = this.db.prepare(
      `SELECT record_kind, COUNT(*) AS n, MIN(occurred_at) AS min_at, MAX(occurred_at) AS max_at, MAX(id) AS max_id
       FROM corpus_segment WHERE host = ? AND session_id = ? GROUP BY record_kind`,
    );
    const stmtSourceCount = this.db.prepare(
      "SELECT COUNT(*) AS n FROM corpus_source WHERE host = ? AND session_id = ?",
    );
    const stmtReadAllSegs = this.db.prepare(
      `SELECT * FROM corpus_segment
       WHERE host = ? AND session_id = ? AND id <= ?
       ORDER BY id ASC`,
    );
    const stmtReadSourceBigInt = prepareBigIntSafe(
      this.db,
      `SELECT host, session_id, path, format, bytes_total, mtime_ns,
              events_seen, segments_kept, status, first_ingested_at, last_ingested_at,
              source_key, last_seq_seen, last_line_seen, last_step_idx,
              revision_token, degraded_reason
       FROM corpus_source
       WHERE host = ? AND session_id = ?`,
    );
    const segmentCountBySession = new Map<string, number>();
    const maxSegmentIdBySession = new Map<string, number>();
    const segmentsByKind = { dialogue: 0, toolSummary: 0, reasoning: 0 };
    let segmentsBeforeTotal = 0;
    let sourcesBeforeTotal = 0;
    let minOccurredAt: string | null = null;
    let maxOccurredAt: string | null = null;

    for (const key of sessionKeys) {
      const mapKey = `${key.host}\0${key.sessionId}`;
      let sessionSegments = 0;
      for (const r of stmtKindCounts.all(key.host, key.sessionId)) {
        const n = Number(r.n ?? 0);
        sessionSegments += n;
        switch (normalizeRecordKind(r.record_kind)) {
          case "tool_summary":
            segmentsByKind.toolSummary += n;
            break;
          case "reasoning":
            segmentsByKind.reasoning += n;
            break;
          default:
            segmentsByKind.dialogue += n;
            break;
        }
        const minAt = strOrNull(r.min_at);
        const maxAt = strOrNull(r.max_at);
        if (minAt && (minOccurredAt === null || minAt < minOccurredAt)) minOccurredAt = minAt;
        if (maxAt && (maxOccurredAt === null || maxAt > maxOccurredAt)) maxOccurredAt = maxAt;
        const maxId = Number(r.max_id ?? 0);
        if (Number.isFinite(maxId) && maxId > 0) {
          const previousMax = maxSegmentIdBySession.get(mapKey) ?? 0;
          if (maxId > previousMax) maxSegmentIdBySession.set(mapKey, maxId);
        }
      }
      segmentCountBySession.set(mapKey, sessionSegments);
      segmentsBeforeTotal += sessionSegments;
      sourcesBeforeTotal += Number(stmtSourceCount.get(key.host, key.sessionId)?.n ?? 0);
    }

    // Fallback occurred_at bounds from sessions if sessions had 0 segments
    if (minOccurredAt === null || maxOccurredAt === null) {
      for (const ses of targetSessions) {
        const sAt = strOrNull(ses.started_at);
        const lAt = strOrNull(ses.last_event_at);
        if (sAt && (minOccurredAt === null || sAt < minOccurredAt)) minOccurredAt = sAt;
        if (lAt && (maxOccurredAt === null || lAt > maxOccurredAt)) maxOccurredAt = lAt;
      }
    }

    const { year, quarter } = quarterLabelFromIso(maxOccurredAt ?? minOccurredAt ?? refIso);
    mkdirSync(this.archiveDir, { recursive: true });
    const { fileName, label } = this.allocateColdVolumeFileName(year, quarter);
    const finalPath = join(this.archiveDir, fileName);
    const tmpPath = join(
      this.archiveDir,
      `.${fileName}.tmp.${String(process.pid)}.${String(Date.now())}`,
    );

    let coldDb: SqlDatabase | null = null;
    let renamedFinal = false;

    try {
      coldDb = openSqlite(tmpPath);
      ensureMigrations(coldDb, "corpus");
      const cold = coldDb;

      inImmediateTx(cold, () => {
        const insSession = cold.prepare(
          `INSERT INTO corpus_session (
             host, session_id, sid8, title, cwd, workspace, project, project_source,
             citizen_id, origin, parent_session, delegation_depth, conversation_type,
             started_at, last_event_at, segments, shadowed, extra,
             project_id, bot_id, session_uid, channel_kind, external_thread_id,
             privacy_tier, is_analyst, tool_stats_json
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?
           )`,
        );

        for (const ses of targetSessions) {
          const host = String(ses.host);
          const sessionId = String(ses.session_id);
          const copiedSegs = segmentCountBySession.get(`${host}\0${sessionId}`) ?? 0;
          insSession.run(
            host,
            sessionId,
            String(ses.sid8 ?? sessionId.slice(0, 8)),
            strOrNull(ses.title),
            strOrNull(ses.cwd),
            String(ses.workspace ?? ""),
            String(ses.project ?? ""),
            String(ses.project_source ?? ""),
            strOrNull(ses.citizen_id),
            String(ses.origin ?? "main"),
            strOrNull(ses.parent_session),
            Number(ses.delegation_depth ?? 0),
            String(ses.conversation_type ?? "unknown"),
            strOrNull(ses.started_at),
            strOrNull(ses.last_event_at),
            copiedSegs,
            Number(ses.shadowed ?? 0),
            strOrNull(ses.extra),
            strOrNull(ses.project_id),
            strOrNull(ses.bot_id),
            strOrNull(ses.session_uid),
            String(ses.channel_kind ?? "host_native"),
            strOrNull(ses.external_thread_id),
            String(ses.privacy_tier ?? "owner_private"),
            Number(ses.is_analyst ?? 0),
            String(ses.tool_stats_json ?? "{}"),
          );
        }

        const insSegment = cold.prepare(
          `INSERT INTO corpus_segment (
             id, host, session_id, loc, part, role, msg_id, turn, step,
             occurred_at, text, chars, redacted_count, raw_sha256, stored_sha256,
             byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens,
             record_kind, source_kind, speaker_id, speaker_name, tool_name, tool_status, ingest_mode,
             source_truncated, source_original_chars
           ) VALUES (
             ?, ?, ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?, ?
           )`,
        );
        const insSource = cold.prepare(
          `INSERT INTO corpus_source (
             host, session_id, path, format, bytes_total, mtime_ns,
             events_seen, segments_kept, status, first_ingested_at, last_ingested_at,
             source_key, last_seq_seen, last_line_seen, last_step_idx,
             revision_token, degraded_reason
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?
           )`,
        );

        for (const key of sessionKeys) {
          const maxId = maxSegmentIdBySession.get(`${key.host}\0${key.sessionId}`) ?? 0;
          if (maxId > 0) {
            const segIter = stmtReadAllSegs.iterate(key.host, key.sessionId, maxId) as IterableIterator<
              Record<string, unknown>
            >;
            for (const seg of segIter) {
              insSegment.run(
                Number(seg.id),
                String(seg.host),
                String(seg.session_id),
                String(seg.loc),
                Number(seg.part ?? 0),
                String(seg.role),
                strOrNull(seg.msg_id),
                numOrNull(seg.turn),
                numOrNull(seg.step),
                String(seg.occurred_at),
                String(seg.text),
                Number(seg.chars ?? 0),
                Number(seg.redacted_count ?? 0),
                String(seg.raw_sha256),
                String(seg.stored_sha256),
                Number(seg.byte_from ?? 0),
                Number(seg.byte_to ?? 0),
                String(seg.offset_space ?? "utf8_bytes"),
                Number(seg.shadowed ?? 0),
                String(seg.ingested_at),
                String(seg.fts_tokens ?? ""),
                String(seg.record_kind ?? "dialogue"),
                String(seg.source_kind ?? ""),
                strOrNull(seg.speaker_id),
                strOrNull(seg.speaker_name),
                strOrNull(seg.tool_name),
                strOrNull(seg.tool_status),
                String(seg.ingest_mode ?? "file_scan"),
                seg.source_truncated == null ? null : Number(seg.source_truncated),
                seg.source_original_chars == null ? null : Number(seg.source_original_chars),
              );
            }
          }
          for (const src of stmtReadSourceBigInt.all(key.host, key.sessionId)) {
            insSource.run(
              String(src.host),
              String(src.session_id),
              String(src.path),
              String(src.format),
              toSqlInt64Param(src.bytes_total as number | bigint),
              toSqlInt64Param(src.mtime_ns as number | bigint),
              toSqlInt64Param(src.events_seen as number | bigint),
              toSqlInt64Param(src.segments_kept as number | bigint),
              String(src.status ?? "ok"),
              String(src.first_ingested_at),
              String(src.last_ingested_at),
              String(src.source_key ?? ""),
              src.last_seq_seen == null ? null : toSqlInt64Param(src.last_seq_seen as number | bigint),
              src.last_line_seen == null ? null : toSqlInt64Param(src.last_line_seen as number | bigint),
              src.last_step_idx == null ? null : toSqlInt64Param(src.last_step_idx as number | bigint),
              String(src.revision_token ?? ""),
              String(src.degraded_reason ?? ""),
            );
          }
        }
      });

      // Verify exact row counts before sealing
      const coldSessionsCount = this.count(cold, "SELECT COUNT(*) AS n FROM corpus_session");
      const coldSegmentsCount = this.count(cold, "SELECT COUNT(*) AS n FROM corpus_segment");
      const coldSourceCount = this.count(cold, "SELECT COUNT(*) AS n FROM corpus_source");
      if (coldSessionsCount !== targetSessions.length) {
        throw new Error(
          `COLD_VOLUME_COUNT_MISMATCH: expected ${String(targetSessions.length)} sessions, got ${String(coldSessionsCount)}`,
        );
      }
      if (coldSegmentsCount !== segmentsBeforeTotal) {
        throw new Error(
          `COLD_VOLUME_COUNT_MISMATCH: expected ${String(segmentsBeforeTotal)} segments (all tiers), got ${String(coldSegmentsCount)}`,
        );
      }
      if (coldSourceCount !== sourcesBeforeTotal) {
        throw new Error(
          `COLD_VOLUME_COUNT_MISMATCH: expected ${String(sourcesBeforeTotal)} sources, got ${String(coldSourceCount)}`,
        );
      }
      const coldDialogueCount = this.count(
        cold,
        "SELECT COUNT(*) AS n FROM corpus_segment WHERE record_kind = 'dialogue'",
      );
      const coldToolSummaryCount = this.count(
        cold,
        "SELECT COUNT(*) AS n FROM corpus_segment WHERE record_kind = 'tool_summary'",
      );
      const coldReasoningCount = this.count(
        cold,
        "SELECT COUNT(*) AS n FROM corpus_segment WHERE record_kind = 'reasoning'",
      );
      if (
        coldDialogueCount !== segmentsByKind.dialogue
        || coldToolSummaryCount !== segmentsByKind.toolSummary
        || coldReasoningCount !== segmentsByKind.reasoning
      ) {
        throw new Error(
          `COLD_VOLUME_TIER_MISMATCH: expected dialogue=${String(segmentsByKind.dialogue)}/tool_summary=${String(segmentsByKind.toolSummary)}/reasoning=${String(segmentsByKind.reasoning)}, got ${String(coldDialogueCount)}/${String(coldToolSummaryCount)}/${String(coldReasoningCount)}`,
        );
      }

      // Seal compact single-file SQLite (`journal_mode = DELETE` + `VACUUM` + `integrity_check`)
      cold.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      cold.exec("PRAGMA journal_mode = DELETE");
      cold.exec("VACUUM");

      const integrity = checkSqliteIntegrityOk(cold);
      if (!integrity.ok) {
        throw new Error(`COLD_VOLUME_INTEGRITY_FAILED: ${integrity.detail}`);
      }

      coldDb.close();
      coldDb = null;

      // Clean any stray sidecar files before hashing & moving
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = `${tmpPath}${suffix}`;
        if (existsSync(sidecar)) rmSync(sidecar, { force: true });
      }

      const sizeBytes = fileSizeOrZero(tmpPath);
      const sha256 = sha256FileSync(tmpPath);
      renameSync(tmpPath, finalPath);
      renamedFinal = true;

      const volumeId = nextId("corpusVolume");
      const sealedAt = nowIso();
      let hotDeletedSegments = 0;
      let hotRemainingSegments = 0;
      let foldedToolSummarySegments = 0;
      let conserved = false;
      let conservedTotal = 0;

      // Atomically register the volume and purge ONLY the segment ids that were copied
      // (`id <= max_id` snapshot). If a newer hot row arrives concurrently, it is not deleted;
      // the conservation check then fails and this transaction rolls the whole move back.
      inImmediateTx(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO corpus_volumes (
               volume_id, label, file_name, status, min_occurred_at, max_occurred_at,
               session_count, segment_count, size_bytes, sha256, sealed_at, checked_at
             ) VALUES (?, ?, ?, 'sealed', ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            volumeId,
            label,
            fileName,
            minOccurredAt,
            maxOccurredAt,
            targetSessions.length,
            segmentsBeforeTotal,
            sizeBytes,
            sha256,
            sealedAt,
            sealedAt,
          );

        const delSegs = this.db.prepare(
          "DELETE FROM corpus_segment WHERE host = ? AND session_id = ? AND id <= ?",
        );
        const delSrcs = this.db.prepare(
          "DELETE FROM corpus_source WHERE host = ? AND session_id = ?",
        );
        const delSess = this.db.prepare(
          "DELETE FROM corpus_session WHERE host = ? AND session_id = ?",
        );

        for (const key of sessionKeys) {
          const maxId = maxSegmentIdBySession.get(`${key.host}\0${key.sessionId}`) ?? 0;
          if (maxId > 0) {
            const r = delSegs.run(key.host, key.sessionId, maxId);
            hotDeletedSegments += Number(r.changes ?? 0);
          }
          delSrcs.run(key.host, key.sessionId);
          delSess.run(key.host, key.sessionId);
        }

        // O2 conservation self-proof (inside the same tx, so a mismatch rolls the move back):
        // cold volume + hot leftovers + folded summaries == before total
        hotRemainingSegments = this.count(
          this.db,
          `SELECT COUNT(*) AS n FROM corpus_segment
           WHERE ${sessionKeys.map(() => "(host = ? AND session_id = ?)").join(" OR ")}`,
          ...sessionKeys.flatMap((key) => [key.host, key.sessionId]),
        );
        foldedToolSummarySegments = 0;
        conservedTotal =
          segmentsByKind.dialogue
          + segmentsByKind.toolSummary
          + segmentsByKind.reasoning
          + hotRemainingSegments
          + foldedToolSummarySegments;
        conserved = conservedTotal === segmentsBeforeTotal
          && hotDeletedSegments === segmentsBeforeTotal
          && hotRemainingSegments === 0;
        if (!conserved) {
          throw new Error(
            `COLD_VOLUME_CONSERVATION_FAILED: before=${String(segmentsBeforeTotal)} dialogue=${String(segmentsByKind.dialogue)} tool_summary=${String(segmentsByKind.toolSummary)} reasoning=${String(segmentsByKind.reasoning)} hotDeleted=${String(hotDeletedSegments)} hotRemaining=${String(hotRemainingSegments)} folded=${String(foldedToolSummarySegments)}`,
          );
        }
      });

      // Reclaim freed pages outside tx
      try {
        this.db.exec("PRAGMA incremental_vacuum(256)");
      } catch {
        // ignore if auto_vacuum != INCREMENTAL
      }

      const volumeView: CorpusVolumeView = {
        volumeId,
        label,
        fileName,
        absPath: finalPath,
        status: "sealed",
        minOccurredAt,
        maxOccurredAt,
        sessionCount: targetSessions.length,
        segmentCount: segmentsBeforeTotal,
        sizeBytes,
        sha256,
        sealedAt,
        checkedAt: sealedAt,
      };

      return {
        rolled: true,
        reason: force ? "forced" : overWaterMark ? "hot_size_threshold" : "hot_retention_expired",
        volume: volumeView,
        sessionsMoved: targetSessions.length,
        segmentsMoved: segmentsBeforeTotal,
        hotDeletedSegments,
        segmentsBeforeTotal,
        segmentsCopiedByKind: { ...segmentsByKind },
        hotRemainingSegments,
        foldedToolSummarySegments,
        conserved,
        conservationDetail:
          `conserved ${String(conservedTotal)}/${String(segmentsBeforeTotal)}: cold(dialogue=${String(segmentsByKind.dialogue)}, tool_summary=${String(segmentsByKind.toolSummary)}, reasoning=${String(segmentsByKind.reasoning)}) + hotRemaining=${String(hotRemainingSegments)} + folded=${String(foldedToolSummarySegments)}`,
      };
    } catch (err) {
      try {
        coldDb?.close();
      } catch {
        // ignore close error
      }
      cleanupTempSqlite(tmpPath);
      if (renamedFinal) {
        cleanupTempSqlite(finalPath);
      }
      throw err;
    }
  }

  // ── L1 + L2 Volume Disk Check, Cascade Search, Read & Doctor ───────────────

  private volumeViewFromRow(row: Record<string, unknown>): CorpusVolumeView {
    const volumeId = String(row.volume_id ?? "");
    const fileName = String(row.file_name ?? "");
    return {
      volumeId,
      label: String(row.label ?? fileName),
      fileName,
      absPath: join(this.archiveDir, fileName),
      status: normalizeVolumeStatus(row.status),
      minOccurredAt: strOrNull(row.min_occurred_at),
      maxOccurredAt: strOrNull(row.max_occurred_at),
      sessionCount: Number(row.session_count ?? 0),
      segmentCount: Number(row.segment_count ?? 0),
      sizeBytes: Number(row.size_bytes ?? 0),
      sha256: String(row.sha256 ?? ""),
      sealedAt: String(row.sealed_at ?? ""),
      checkedAt: String(row.checked_at ?? ""),
    };
  }

  /**
   * G3-Y1: directory metadata without any filesystem probe. One indexed SELECT over the
   * corpus_volumes ledger; availability is layered separately (shared TTL cache + bounded
   * concurrency), never a serial existsSync/statSync sweep of every cold volume.
   */
  listVolumesMetadata(): CorpusVolumeView[] {
    const rows = this.db
      .prepare(
        `SELECT volume_id, label, file_name, status, min_occurred_at, max_occurred_at,
                session_count, segment_count, size_bytes, sha256, sealed_at, checked_at
         FROM corpus_volumes
         ORDER BY sealed_at DESC, volume_id DESC`,
      )
      .all();
    return rows.map((row) => this.volumeViewFromRow(row));
  }

  /** G3-Y1: exact single-volume metadata row lookup (never scans the whole volume ledger). */
  getVolumeMetadata(volumeId: string): CorpusVolumeView | null {
    const row = this.db
      .prepare(
        `SELECT volume_id, label, file_name, status, min_occurred_at, max_occurred_at,
                session_count, segment_count, size_bytes, sha256, sealed_at, checked_at
         FROM corpus_volumes WHERE volume_id = ? LIMIT 1`,
      )
      .get(volumeId);
    return row ? this.volumeViewFromRow(row) : null;
  }

  /** G3-Y1: metadata list + availability from the short-lived shared cache (async, ≤3 stat in flight). */
  async listVolumesWithAvailability(): Promise<CorpusVolumeWithAvailability[]> {
    const volumes = this.listVolumesMetadata();
    await refreshVolumeAvailability(
      this.corpusRoot,
      volumes.map((v) => ({ volumeId: v.volumeId, absPath: v.absPath })),
    );
    return volumes.map((v) => ({
      ...v,
      availability: peekVolumeAvailability(this.corpusRoot, v.volumeId),
    }));
  }

  getVolumeAvailability(volumeId: string): CorpusVolumeAvailability {
    return peekVolumeAvailability(this.corpusRoot, volumeId);
  }

  /**
   * Lists all registered L2 cold volumes and verifies each file on disk.
   * If a volume file was deleted by the user:
   *  - RW mode persists `status = 'missing'` and updated `checked_at`.
   *  - RO mode returns `status: 'missing'` in the DTO without attempting any write.
   */
  listVolumesWithDiskCheck(): CorpusVolumeView[] {
    const rows = this.db
      .prepare(
        `SELECT volume_id, label, file_name, status, min_occurred_at, max_occurred_at,
                session_count, segment_count, size_bytes, sha256, sealed_at, checked_at
         FROM corpus_volumes
         ORDER BY sealed_at DESC, volume_id DESC`,
      )
      .all();

    const checkedNow = nowIso();
    const out: CorpusVolumeView[] = [];
    const statusUpdates: Array<{ readonly volumeId: string; readonly status: CorpusVolumeStatus }> = [];

    for (const row of rows) {
      const volumeId = String(row.volume_id ?? "");
      const fileName = String(row.file_name ?? "");
      const absPath = join(this.archiveDir, fileName);
      const storedStatus = normalizeVolumeStatus(row.status);
      const exists = fileName.length > 0 && existsSync(absPath);

      let effectiveStatus: CorpusVolumeStatus = storedStatus;
      if (!exists) {
        effectiveStatus = "missing";
      } else if (storedStatus === "missing") {
        // Volume file reappeared on disk
        effectiveStatus = "sealed";
      }

      if (!this.readOnly && effectiveStatus !== storedStatus) {
        statusUpdates.push({ volumeId, status: effectiveStatus });
      }

      out.push({
        volumeId,
        label: String(row.label ?? fileName),
        fileName,
        absPath,
        status: effectiveStatus,
        minOccurredAt: strOrNull(row.min_occurred_at),
        maxOccurredAt: strOrNull(row.max_occurred_at),
        sessionCount: Number(row.session_count ?? 0),
        segmentCount: Number(row.segment_count ?? 0),
        sizeBytes: exists ? fileSizeOrZero(absPath) || Number(row.size_bytes ?? 0) : Number(row.size_bytes ?? 0),
        sha256: String(row.sha256 ?? ""),
        sealedAt: String(row.sealed_at ?? ""),
        checkedAt: !this.readOnly ? checkedNow : String(row.checked_at ?? checkedNow),
      });
    }

    if (!this.readOnly && statusUpdates.length > 0) {
      inImmediateTx(this.db, () => {
        const stmt = this.db.prepare(
          "UPDATE corpus_volumes SET status = ?, checked_at = ? WHERE volume_id = ?",
        );
        for (const u of statusUpdates) {
          stmt.run(u.status, checkedNow, u.volumeId);
        }
      });
    }

    return out;
  }

  private querySingleDbFts(
    db: SqlDatabase,
    volumeId: string,
    matchExpr: string,
    coverageTerms: readonly string[],
    minMatches: number,
    params: CorpusCascadeSearchParams,
    fetchCap: number,
  ): CorpusCascadeHit[] {
    const where: string[] = [
      "corpus_segment_fts MATCH ?",
      "s.shadowed = 0",
    ];
    const sqlParams: unknown[] = [matchExpr];

    appendSearchFilters(where, sqlParams, params);
    if (params.recordKinds && params.recordKinds.length > 0) {
      const ph = params.recordKinds.map(() => "?").join(", ");
      where.push(`s.record_kind IN (${ph})`);
      sqlParams.push(...params.recordKinds);
    }

    const sql = `
      SELECT
        ${SEARCH_HIT_COLUMNS}, s.fts_tokens,
        bm25(corpus_segment_fts) AS rank_score
      FROM corpus_segment_fts
      JOIN corpus_segment s ON s.id = corpus_segment_fts.rowid
      JOIN corpus_session ses ON ses.host = s.host AND ses.session_id = s.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY rank_score ASC, s.occurred_at DESC
      LIMIT ?
    `;
    sqlParams.push(fetchCap);

    const rows = db.prepare(sql).all(...sqlParams);
    const hits: CorpusCascadeHit[] = [];

    for (const row of rows) {
      const ftsText = String(row.fts_tokens ?? "");
      if (!passesCoverageFilter(ftsText, coverageTerms, minMatches)) {
        continue;
      }
      hits.push(mapSearchHit(row, volumeId, "fts"));
    }

    return hits;
  }

  private querySingleDbNonDialogueLike(
    db: SqlDatabase,
    volumeId: string,
    query: string,
    nonDialogueKinds: readonly CorpusRecordKind[],
    params: CorpusCascadeSearchParams,
    fetchCap: number,
  ): CorpusCascadeHit[] {
    if (nonDialogueKinds.length === 0) return [];
    const likePattern = `%${escapeLikePattern(query.trim())}%`;

    const where: string[] = [
      "s.shadowed = 0",
      `s.record_kind IN (${nonDialogueKinds.map(() => "?").join(", ")})`,
      "s.text LIKE ? ESCAPE '\\'",
    ];
    const sqlParams: unknown[] = [...nonDialogueKinds, likePattern];

    appendSearchFilters(where, sqlParams, params);

    const sql = `
      SELECT
        ${SEARCH_HIT_COLUMNS}
      FROM corpus_segment s
      JOIN corpus_session ses ON ses.host = s.host AND ses.session_id = s.session_id
      WHERE ${where.join(" AND ")}
      ORDER BY s.occurred_at DESC
      LIMIT ?
    `;
    sqlParams.push(fetchCap);

    const rows = db.prepare(sql).all(...sqlParams);
    return rows.map((row) => mapSearchHit(row, volumeId, "non_dialogue"));
  }

  /**
   * Transparently searches L1 hot DB and all sealed L2 cold volumes (`{ readOnly: true }`).
   * Missing or corrupted cold volumes produce structured `warnings` and are skipped with zero crash.
   */
  searchCascade(params: CorpusCascadeSearchParams): CorpusCascadeSearchResult {
    const query = typeof params.query === "string" ? params.query : "";
    const limit =
      typeof params.limit === "number" && Number.isFinite(params.limit) && params.limit > 0
        ? Math.min(200, Math.trunc(params.limit))
        : 20;
    const fetchCap = Math.max(limit * 4, 60);

    const plan = buildMatchPlan(query);
    if (!plan.ok) {
      return {
        query,
        hits: [],
        warnings: [plan.message],
        volumesSearched: [],
      };
    }
    if (plan.empty || !plan.matchExpr) {
      return {
        query,
        hits: [],
        warnings: [],
        volumesSearched: [],
      };
    }

    const wantDialogue =
      !params.recordKinds || params.recordKinds.length === 0 || params.recordKinds.includes("dialogue");
    const nonDialogueKinds: CorpusRecordKind[] = params.recordKinds
      ? params.recordKinds.filter((k): k is CorpusRecordKind => k !== "dialogue")
      : [];

    const allHits: CorpusCascadeHit[] = [];
    const warnings: string[] = [];
    const volumesSearched: string[] = [];

    const matchExpr = plan.matchExpr;
    // Keep FTS and LIKE as separate plans. Publish each result before the next
    // query so a damaged secondary index cannot discard already retrieved hits.
    const searchVolume = (db: SqlDatabase, volumeId: string): void => {
      if (wantDialogue) {
        allHits.push(
          ...this.querySingleDbFts(db, volumeId, matchExpr, plan.coverageTerms, plan.minMatches, params, fetchCap),
        );
      }
      if (nonDialogueKinds.length > 0) {
        allHits.push(...this.querySingleDbNonDialogueLike(db, volumeId, query, nonDialogueKinds, params, limit));
      }
      volumesSearched.push(volumeId);
    };

    // 1. L1 Hot DB (skipped when `includeHot === false`, e.g., cold-only federated cascade)
    if (params.includeHot !== false) {
      try {
        searchVolume(this.db, "hot");
      } catch (err) {
        warnings.push(`Hot corpus query failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. L2 Sealed Cold Volumes (transparent RO cascade)
    const volumes = this.listVolumesWithDiskCheck();
    for (const vol of volumes) {
      if (vol.status === "missing" || !existsSync(vol.absPath)) {
        warnings.push(`Cold volume ${vol.volumeId} (${vol.fileName}) is missing on disk; skipped.`);
        continue;
      }
      if (vol.status !== "sealed") {
        warnings.push(`Cold volume ${vol.volumeId} (${vol.fileName}) status=${vol.status}; skipped.`);
        continue;
      }

      let coldDb: SqlDatabase | null = null;
      try {
        coldDb = openSqlite(vol.absPath, { readOnly: true });
        searchVolume(coldDb, vol.volumeId);
      } catch (err) {
        warnings.push(
          `Cold volume ${vol.volumeId} (${vol.fileName}) read failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        try {
          coldDb?.close();
        } catch {
          // ignore
        }
      }
    }

    allHits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.occurredAt.localeCompare(a.occurredAt);
    });

    return {
      query,
      hits: allHits.slice(0, limit),
      warnings,
      volumesSearched,
    };
  }

  private readSegmentFromDb(
    db: SqlDatabase,
    volumeId: string,
    segmentId: number,
    contextRadius: number,
  ): CorpusSegmentWithContext | null {
    const segRow = db.prepare("SELECT * FROM corpus_segment WHERE id = ? LIMIT 1").get(segmentId);
    if (!segRow) return null;

    const host = String(segRow.host ?? "");
    const sessionId = String(segRow.session_id ?? "");
    const sesRow = db
      .prepare(
        `SELECT title, project_id, bot_id, privacy_tier
         FROM corpus_session
         WHERE host = ? AND session_id = ?
         LIMIT 1`,
      )
      .get(host, sessionId);

    const radius = Math.max(0, Math.min(20, Math.trunc(contextRadius)));
    const beforeRows =
      radius > 0
        ? db
            .prepare(
              `SELECT * FROM corpus_segment
               WHERE host = ? AND session_id = ? AND id < ?
               ORDER BY id DESC
               LIMIT ?`,
            )
            .all(host, sessionId, segmentId, radius)
            .reverse()
        : [];
    const afterRows =
      radius > 0
        ? db
            .prepare(
              `SELECT * FROM corpus_segment
               WHERE host = ? AND session_id = ? AND id > ?
               ORDER BY id ASC
               LIMIT ?`,
            )
            .all(host, sessionId, segmentId, radius)
        : [];

    return {
      volumeId,
      sessionTitle: strOrNull(sesRow?.title),
      host,
      sessionId,
      projectId: strOrNull(sesRow?.project_id),
      botId: strOrNull(sesRow?.bot_id),
      privacyTier: normalizePrivacyTier(sesRow?.privacy_tier),
      segment: rowToSegmentDetail(segRow, volumeId),
      before: beforeRows.map((r) => rowToSegmentDetail(r, volumeId)),
      after: afterRows.map((r) => rowToSegmentDetail(r, volumeId)),
    };
  }

  /**
   * Reads a segment's complete, un-truncated text alongside surrounding context segments
   * (`contextRadius` before & after within the same session) and session title.
   * Supports both `"hot"` and any sealed L2 `volumeId`; returns `null` safely if missing.
   */
  readSegmentWithContext(
    segmentId: number,
    volumeId: string = "hot",
    contextRadius: number = 2,
  ): CorpusSegmentWithContext | null {
    if (!Number.isFinite(segmentId) || segmentId <= 0) return null;
    const cleanVol = volumeId && volumeId.trim().length > 0 ? volumeId.trim() : "hot";

    if (cleanVol === "hot") {
      return this.readSegmentFromDb(this.db, "hot", Math.trunc(segmentId), contextRadius);
    }

    const volRow = this.db
      .prepare("SELECT volume_id, file_name, status FROM corpus_volumes WHERE volume_id = ? LIMIT 1")
      .get(cleanVol);
    if (!volRow) return null;

    const absPath = join(this.archiveDir, String(volRow.file_name ?? ""));
    if (!existsSync(absPath)) {
      if (!this.readOnly && String(volRow.status ?? "") !== "missing") {
        inImmediateTx(this.db, () => {
          this.db
            .prepare("UPDATE corpus_volumes SET status = 'missing', checked_at = ? WHERE volume_id = ?")
            .run(nowIso(), cleanVol);
        });
      }
      return null;
    }

    let coldDb: SqlDatabase | null = null;
    try {
      coldDb = openSqlite(absPath, { readOnly: true });
      return this.readSegmentFromDb(coldDb, cleanVol, Math.trunc(segmentId), contextRadius);
    } catch {
      return null;
    } finally {
      try {
        coldDb?.close();
      } catch {
        // ignore
      }
    }
  }

  /**
   * Returns L1 + L2 corpus storage metrics, cold volume ledger, missing count,
   * degraded count, and tombstones count.
   */
  getStorageStats(
    tieringConfig: CorpusTieringConfig = DEFAULT_CORPUS_TIERING_CONFIG,
  ): CorpusStorageStats {
    const hotDbBytes = fileSizeOrZero(this.hotDbPath);
    const hotMaxBytes =
      Number.isFinite(tieringConfig.hotMaxBytes) && tieringConfig.hotMaxBytes > 0
        ? tieringConfig.hotMaxBytes
        : DEFAULT_CORPUS_TIERING_CONFIG.hotMaxBytes;
    const hotUsageRatio = hotMaxBytes > 0 ? Number((hotDbBytes / hotMaxBytes).toFixed(4)) : 0;

    // Single `GROUP BY record_kind` scan (v2.6): replaces three independent `COUNT(*)` full scans
    // (78.9 ms -> ~14 ms cold, <0.1 ms once the engine cache is warm) while staying exactly
    // equivalent for the three record kinds we report.
    //
    // v2.8 会话身份分级：默认统计口径为「主会话」——子代理语料保留在库（不删一行），
    // 但分段与会话计数按 `origin <> 'subagent' AND delegation_depth = 0` 排除，避免子代理
    // 虚增「语料规模」。LEFT JOIN 保证缺 `corpus_session` 行的孤儿段不被漏计。
    let dialogueSegments = 0;
    let toolSummarySegments = 0;
    let reasoningSegments = 0;
    try {
      const kindRows = this.db
        .prepare(
          `SELECT c.record_kind AS record_kind, COUNT(*) AS n
             FROM corpus_segment c
             LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
            WHERE COALESCE(s.origin, 'main') <> 'subagent'
              AND COALESCE(s.delegation_depth, 0) = 0
            GROUP BY c.record_kind`,
        )
        .all();
      for (const row of kindRows) {
        const n = Number(row.n ?? 0);
        switch (normalizeRecordKind(row.record_kind)) {
          case "tool_summary":
            toolSummarySegments = n;
            break;
          case "reasoning":
            reasoningSegments = n;
            break;
          default:
            dialogueSegments = n;
            break;
        }
      }
    } catch {
      // Very old corpus schemas without `record_kind`: keep the legacy per-kind counts,
      // using the same main-session-only predicate as the fast path above.
      dialogueSegments = this.count(
        this.db,
        `SELECT COUNT(*) AS n
           FROM corpus_segment c
           LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
          WHERE c.record_kind = 'dialogue'
            AND COALESCE(s.origin, 'main') <> 'subagent'
            AND COALESCE(s.delegation_depth, 0) = 0`,
      );
      toolSummarySegments = this.count(
        this.db,
        `SELECT COUNT(*) AS n
           FROM corpus_segment c
           LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
          WHERE c.record_kind = 'tool_summary'
            AND COALESCE(s.origin, 'main') <> 'subagent'
            AND COALESCE(s.delegation_depth, 0) = 0`,
      );
      reasoningSegments = this.count(
        this.db,
        `SELECT COUNT(*) AS n
           FROM corpus_segment c
           LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
          WHERE c.record_kind = 'reasoning'
            AND COALESCE(s.origin, 'main') <> 'subagent'
            AND COALESCE(s.delegation_depth, 0) = 0`,
      );
    }
    // v2.8：会话总数同样只计主会话（子代理语料保留在库，仅默认不计入对外口径）。
    const totalSessions = this.count(
      this.db,
      `SELECT COUNT(*) AS n FROM corpus_session
        WHERE COALESCE(origin, 'main') <> 'subagent' AND COALESCE(delegation_depth, 0) = 0`,
    );
    const degradedCount = this.count(this.db, "SELECT COUNT(*) AS n FROM corpus_degraded");
    const tombstonesCount = this.count(this.db, "SELECT COUNT(*) AS n FROM corpus_tombstones");
    const coldVolumes = this.listVolumesWithDiskCheck();
    const missingVolumesCount = coldVolumes.filter((v) => v.status === "missing").length;

    return {
      corpusRoot: this.corpusRoot,
      hotDbPath: this.hotDbPath,
      hotDbBytes,
      hotMaxBytes,
      hotUsageRatio,
      dialogueSegments,
      toolSummarySegments,
      reasoningSegments,
      totalSessions,
      coldVolumes,
      missingVolumesCount,
      degradedCount,
      tombstonesCount,
      tieringConfig,
    };
  }

  /** Fast O(1)-scale count of `corpus_degraded` rows for quick doctor checks. */
  getDegradedCount(): number {
    return this.count(this.db, "SELECT COUNT(*) AS n FROM corpus_degraded");
  }

  /**
   * FTS5 integrity verification for Doctor checks.
   *
   * Row-count parity alone is NOT sufficient: a corrupted inverted index can keep `_docsize`
   * intact (or the mutation can delete tokens while leaving docsize behind), so this check
   * layers three independent probes:
   *   (a) `_docsize` row count == dialogue source rows eligible for indexing;
   *   (b) 20 pseudo-random dialogue rows are re-queried with a live MATCH built from their own
   *       first `fts_tokens` term; every probe must return its own rowid;
   *   (c) RW mode additionally runs the FTS5 `integrity-check` command and captures failures.
   * Read-only stores skip (c) and never write.
   */
  checkFtsIntegrity(options?: { readonly quick?: boolean }): CorpusFtsIntegrityResult {
    const quick = options?.quick === true;
    const problems: string[] = [];

    let ftsDocsizeRows = 0;
    let docsizeError: string | null = null;
    try {
      ftsDocsizeRows = this.count(
        this.db,
        "SELECT COUNT(*) AS n FROM corpus_segment_fts_docsize",
      );
    } catch (err) {
      docsizeError = err instanceof Error ? err.message : String(err);
      problems.push(`docsize unreadable: ${docsizeError}`);
    }

    if (quick) {
      let expectedDialogueRows = ftsDocsizeRows;
      if (docsizeError === null && ftsDocsizeRows === 0) {
        try {
          const anyEligible = this.db
            .prepare(
              `SELECT 1 AS hit FROM corpus_segment
               WHERE +record_kind = 'dialogue' AND +shadowed = 0 AND length(fts_tokens) > 0
               LIMIT 1`,
            )
            .get();
          if (anyEligible) {
            expectedDialogueRows = 1;
            problems.push("docsize empty while eligible dialogue rows exist");
          }
        } catch (err) {
          problems.push(
            `eligible row probe failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const delta = ftsDocsizeRows - expectedDialogueRows;
      const sample = this.probeFtsSamples(ftsDocsizeRows, FTS_QUICK_SAMPLE_PROBE_LIMIT);
      if (sample.error) {
        problems.push(`sample MATCH probe failed: ${sample.error}`);
      }
      if (sample.unmatchedIds.length > 0) {
        problems.push(
          `sample MATCH missed rowids=[${sample.unmatchedIds.slice(0, 5).join(", ")}] (${String(sample.unmatchedIds.length)}/${String(sample.sampled)} probes)`,
        );
      }
      const ftsIntegrityCheck = "skipped_quick_probe";
      const ok =
        docsizeError === null
        && delta === 0
        && sample.unmatchedIds.length === 0
        && sample.error === null
        && problems.length === 0;
      const detail = ok
        ? `quick probe ok (${String(ftsDocsizeRows)} docsize rows; ${String(sample.sampled)} MATCH samples verified)`
        : `FTS5 quick probe drift detected: docsize=${String(ftsDocsizeRows)}, delta=${String(delta)}, sampled=${String(sample.sampled)}, unmatched=${String(sample.unmatchedIds.length)}${problems.length > 0 ? `; ${problems.join("; ")}` : ""}`;
      return {
        ok,
        expectedDialogueRows,
        ftsDocsizeRows,
        delta,
        detail,
        sampledRows: sample.sampled,
        unmatchedSampleIds: sample.unmatchedIds.slice(0, 5),
        ftsIntegrityCheck,
      };
    }

    const expectedDialogueRows = this.count(
      this.db,
      `SELECT COUNT(*) AS n
       FROM corpus_segment
       WHERE record_kind = 'dialogue' AND shadowed = 0 AND length(fts_tokens) > 0`,
    );
    const delta = ftsDocsizeRows - expectedDialogueRows;

    const sample = this.probeFtsSamples(expectedDialogueRows, FTS_SAMPLE_PROBE_LIMIT);
    if (sample.error) {
      problems.push(`sample MATCH probe failed: ${sample.error}`);
    }
    if (sample.unmatchedIds.length > 0) {
      problems.push(
        `sample MATCH missed rowids=[${sample.unmatchedIds.slice(0, 5).join(", ")}] (${String(sample.unmatchedIds.length)}/${String(sample.sampled)} probes)`,
      );
    }

    let ftsIntegrityCheck = "skipped_read_only";
    if (!this.readOnly) {
      try {
        this.db.exec(
          "INSERT INTO corpus_segment_fts (corpus_segment_fts) VALUES ('integrity-check')",
        );
        ftsIntegrityCheck = "ok";
      } catch (err) {
        ftsIntegrityCheck = `failed: ${err instanceof Error ? err.message : String(err)}`;
        problems.push(`integrity-check ${ftsIntegrityCheck}`);
      }
    }

    const ok =
      docsizeError === null
      && delta === 0
      && sample.unmatchedIds.length === 0
      && sample.error === null
      && (this.readOnly || ftsIntegrityCheck === "ok");

    const detail = ok
      ? `docsize aligned (${String(ftsDocsizeRows)} dialogue rows; ${String(sample.sampled)} MATCH samples verified; integrity-check ${ftsIntegrityCheck})`
      : `FTS5 drift detected: expected=${String(expectedDialogueRows)}, docsize=${String(ftsDocsizeRows)}, delta=${String(delta)}, sampled=${String(sample.sampled)}, unmatched=${String(sample.unmatchedIds.length)}, integrity-check=${ftsIntegrityCheck}${problems.length > 0 ? `; ${problems.join("; ")}` : ""}`;

    return {
      ok,
      expectedDialogueRows,
      ftsDocsizeRows,
      delta,
      detail,
      sampledRows: sample.sampled,
      unmatchedSampleIds: sample.unmatchedIds.slice(0, 5),
      ftsIntegrityCheck,
    };
  }

  /**
   * Self-heals a corrupted external-content FTS5 index (RW mode only).
   *
   * Strategy:
   *  1. `delete-all` wipes every inverted-index row (including orphaned/duplicated docsize rows);
   *     then every eligible dialogue row is re-inserted from the content table.
   *  2. If the shadow tables are so corrupt that even `delete-all` rejects, the virtual table is
   *     dropped and recreated with the exact `0001` DDL, then repopulated.
   * Both paths run inside one IMMEDIATE transaction, and the result is re-verified with
   * `checkFtsIntegrity()` (docsize parity + MATCH samples + integrity-check).
   */
  repairFts(): CorpusFtsRepairResult {
    this.assertWritable("repairFts");
    const expectedDialogueRows = this.count(
      this.db,
      `SELECT COUNT(*) AS n
       FROM corpus_segment
       WHERE record_kind = 'dialogue' AND shadowed = 0 AND length(fts_tokens) > 0`,
    );

    let method: CorpusFtsRepairResult["method"] = "none";
    let firstError = "";
    try {
      inImmediateTx(this.db, () => {
        this.db.exec(
          "INSERT INTO corpus_segment_fts (corpus_segment_fts) VALUES ('delete-all')",
        );
        this.reindexEligibleDialogueRows();
      });
      method = "delete-all-insert";
    } catch (err) {
      firstError = err instanceof Error ? err.message : String(err);
      // Corrupt shadow tables can reject `delete-all`; rebuild the virtual table from scratch.
      inImmediateTx(this.db, () => {
        this.db.exec("DROP TABLE IF EXISTS corpus_segment_fts");
        this.db.exec(
          `CREATE VIRTUAL TABLE corpus_segment_fts USING fts5 (
             fts_tokens,
             content = 'corpus_segment',
             content_rowid = 'id',
             tokenize = 'unicode61 remove_diacritics 2'
           )`,
        );
        this.reindexEligibleDialogueRows();
      });
      method = "recreate";
    }

    const verification = this.checkFtsIntegrity();
    return {
      ok: verification.ok,
      repaired: true,
      method,
      expectedDialogueRows,
      ftsDocsizeRows: verification.ftsDocsizeRows,
      delta: verification.delta,
      detail:
        `FTS5 repair via ${method}${method === "recreate" ? ` (delete-all path failed first: ${firstError})` : ""}; ` +
        `${verification.detail}`,
    };
  }

  /** Re-inserts every FTS-eligible dialogue row into the external-content FTS5 index. */
  private reindexEligibleDialogueRows(): void {
    this.db.exec(
      `INSERT INTO corpus_segment_fts (rowid, fts_tokens)
       SELECT id, fts_tokens FROM corpus_segment
       WHERE record_kind = 'dialogue' AND shadowed = 0 AND length(fts_tokens) > 0
       ORDER BY id ASC`,
    );
  }

  /**
   * Probes up to `maxSamples` pseudo-random eligible dialogue rows with a live MATCH built from
   * their own first token. `expectedRows` zero short-circuits to an empty sample.
   */
  private probeFtsSamples(
    expectedRows: number,
    maxSamples: number,
  ): { sampled: number; unmatchedIds: number[]; error: string | null } {
    const unmatchedIds: number[] = [];
    let sampled = 0;
    if (expectedRows <= 0 || maxSamples <= 0) {
      return { sampled: 0, unmatchedIds, error: null };
    }
    try {
      const bounds = this.db
        .prepare("SELECT MIN(id) AS minId, MAX(id) AS maxId FROM corpus_segment")
        .get();
      const minId = Number(bounds?.minId ?? 0);
      const maxId = Number(bounds?.maxId ?? 0);
      if (!Number.isFinite(minId) || !Number.isFinite(maxId) || maxId < minId) {
        return { sampled: 0, unmatchedIds, error: null };
      }

      const seek = this.db.prepare(CORPUS_FTS_SAMPLE_SEEK_SQL);
      const matchProbe = this.db.prepare(
        "SELECT rowid FROM corpus_segment_fts WHERE corpus_segment_fts MATCH ? AND rowid = ? LIMIT 1",
      );

      const seen = new Set<number>();
      const attempts = Math.max(maxSamples * 3, 12);
      for (let attempt = 0; attempt < attempts && seen.size < maxSamples; attempt += 1) {
        const anchor = minId + Math.floor(Math.random() * Math.max(1, maxId - minId + 1));
        const row = seek.get(anchor);
        if (!row) continue;
        const id = Number(row.id);
        if (!Number.isFinite(id) || seen.has(id)) continue;
        seen.add(id);
        sampled += 1;
        const firstTerm = String(row.fts_tokens ?? "").trim().split(/\s+/)[0] ?? "";
        if (!firstTerm) continue;
        const hit = matchProbe.get(quoteFtsToken(firstTerm), id);
        if (!hit) unmatchedIds.push(id);
      }
    } catch (err) {
      return {
        sampled,
        unmatchedIds,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return { sampled, unmatchedIds, error: null };
  }

  /**
   * BigInt-safe read of `corpus_source` watermarks (`CAST(mtime_ns AS TEXT)` + `prepareBigIntSafe`).
   */
  listSourceWatermarks(host?: string): CorpusSourceWatermarkView[] {
    const hasHost = typeof host === "string" && host.trim().length > 0;
    const sql = hasHost
      ? `SELECT host, session_id, path, format, bytes_total, CAST(mtime_ns AS TEXT) AS mtime_ns_text,
                events_seen, segments_kept, status, source_key, last_seq_seen, last_line_seen,
                last_step_idx, revision_token, degraded_reason, first_ingested_at, last_ingested_at
         FROM corpus_source
         WHERE host = ?
         ORDER BY last_ingested_at DESC`
      : `SELECT host, session_id, path, format, bytes_total, CAST(mtime_ns AS TEXT) AS mtime_ns_text,
                events_seen, segments_kept, status, source_key, last_seq_seen, last_line_seen,
                last_step_idx, revision_token, degraded_reason, first_ingested_at, last_ingested_at
         FROM corpus_source
         ORDER BY last_ingested_at DESC`;

    const stmt = prepareBigIntSafe(this.db, sql);
    const rows = hasHost ? stmt.all(host!.trim()) : stmt.all();
    return rows.map((r) => ({
      host: String(r.host ?? ""),
      sessionId: String(r.session_id ?? ""),
      path: String(r.path ?? ""),
      format: String(r.format ?? ""),
      bytesTotal: Number(r.bytes_total ?? 0),
      mtimeNs: String(r.mtime_ns_text ?? "0"),
      eventsSeen: Number(r.events_seen ?? 0),
      segmentsKept: Number(r.segments_kept ?? 0),
      status: String(r.status ?? "ok"),
      sourceKey: String(r.source_key ?? ""),
      lastSeqSeen: numOrNull(r.last_seq_seen),
      lastLineSeen: numOrNull(r.last_line_seen),
      lastStepIdx: numOrNull(r.last_step_idx),
      revisionToken: String(r.revision_token ?? ""),
      degradedReason: String(r.degraded_reason ?? ""),
      firstIngestedAt: String(r.first_ingested_at ?? ""),
      lastIngestedAt: String(r.last_ingested_at ?? ""),
    }));
  }
}

/** 面板读模型：主线程只读句柄；会话走时间索引，搜索沿倒排表行号向前走。
 * 每卷只取一页与一条哨兵，不改变旧的跨卷相关度检索、写入线程或上下文读取行为。
 * control 为只读关联的控制库；冷卷另以 hot 只读关联热卷以尊重删除记录。 */
export interface CorpusExploreFilter {
  host?: string; projectId?: string; botId?: string; from?: string; to?: string;
  includeAnalyst?: boolean; includeSubagents?: boolean;
  verdict?: 'all' | 'high_value' | 'distilled' | 'undistilled';
}
export type CorpusSessionKey = [time: string | null, host: string, id: string, volume: string];
export type CorpusHitKey = [id: number, volume: string];

const exploreColumns = `ses.host,ses.session_id,ses.session_uid,ses.title,ses.workspace,ses.project_id,
  ses.bot_id,ses.last_event_at,ses.segments,
  (SELECT name FROM control.sf_bots WHERE bot_id=ses.bot_id) AS bot_name`;

function notDeleted(volume: string) {
  return `NOT EXISTS (SELECT 1 FROM ${volume === 'hot' ? 'main' : 'hot'}.corpus_tombstones t
    WHERE t.host=ses.host AND t.session_id=ses.session_id)`;
}

/**
 * W4 O4: a legacy cold volume (pre-0006, times not normalized) is read through a read-only
 * normalized expression; the hot path MUST stay on the bare column so ix_cses_last_event_at
 * remains usable.
 */
function exploreTimeColumn(legacyTime: boolean): string {
  return legacyTime
    ? "COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', ses.last_event_at), ses.last_event_at)"
    : 'ses.last_event_at';
}

function exploreConditions(volume: string, f: CorpusExploreFilter, hit = false, legacyTime = false) {
  const conditions = [notDeleted(volume)], values: unknown[] = [];
  // 同一分析、子代理排除策略。搜索还会把宿主限定推到分段索引。
  appendSearchFilters(conditions, values, { query: '', excludeAnalyst: !f.includeAnalyst,
    includeSubagents: f.includeSubagents, host: hit ? f.host : undefined, botId: f.botId });
  if (f.host) { conditions.push("ses.host=?"); values.push(f.host); }
  if (f.projectId) { conditions.push("(ses.project_id=? OR ses.project=?)"); values.push(f.projectId, f.projectId); }
  const timeCol = exploreTimeColumn(legacyTime);
  if (f.from) { conditions.push(`${timeCol}>=?`); values.push(f.from); }
  if (f.to) { conditions.push(`${timeCol}<?`); values.push(f.to); }
  if (f.verdict && f.verdict !== 'all') {
    const condition = f.verdict === 'high_value' ? "tr.verdict='high_value'" : 'tr.distilled_at IS NOT NULL';
    conditions.push(`${f.verdict === 'undistilled' ? 'NOT ' : ''}EXISTS (
      SELECT 1 FROM corpus_segment cs CROSS JOIN control.sf_corpus_triage tr ON tr.segment_id=cs.id
      WHERE cs.host=ses.host AND cs.session_id=ses.session_id AND cs.shadowed=0 AND ${condition})`);
  }
  return { conditions, values };
}

export function corpusHostCounts(db: SqlDatabase, volume: string, filter: CorpusExploreFilter,
  legacyTime = false) {
  const { conditions, values } = exploreConditions(volume, filter, false, legacyTime);
  return db.prepare(`SELECT ses.host,count(1) AS n FROM corpus_session ses
    WHERE ${conditions.join(' AND ')} GROUP BY ses.host`).all(...values);
}

export function corpusSessionById(db: SqlDatabase, volume: string, host: string, sessionId: string) {
  return db.prepare(`SELECT ${exploreColumns} FROM corpus_session ses
    WHERE ses.host=? AND ses.session_id=? AND ${notDeleted(volume)}`).get(host, sessionId);
}

export function corpusSessionPage(db: SqlDatabase, volume: string, filter: CorpusExploreFilter,
  key: CorpusSessionKey | null, limit: number, legacyTime = false) {
  const { conditions, values } = exploreConditions(volume, filter, false, legacyTime);
  const rows: Record<string, unknown>[] = [];
  const timeCol = exploreTimeColumn(legacyTime);
  // 空时间另走索引等值查找，不用函数包裹排序列。时间相同时补齐跨宿主、跨卷平局。
  for (const missing of [false, true]) {
    if (rows.length >= limit || (!missing && key?.[0] === null) || (missing && (filter.from || filter.to))) continue;
    const where = [...conditions, `ses.last_event_at IS ${missing ? '' : 'NOT '}NULL`], args = [...values];
    if (key && missing === (key[0] === null)) {
      const tie = '(ses.host,ses.session_id,?) > (?,?,?)';
      if (missing) where.push(tie);
      else {
        where.push(`${timeCol}<=? AND (${timeCol}<? OR (${timeCol}=? AND ${tie}))`);
        args.push(key[0], key[0], key[0]);
      }
      args.push(volume, key[1], key[2], key[3]);
    }
    rows.push(...db.prepare(`SELECT ${exploreColumns} FROM corpus_session ses WHERE ${where.join(' AND ')}
      ORDER BY ${timeCol} DESC,ses.host,ses.session_id LIMIT ?`).all(...args, limit - rows.length));
  }
  return rows;
}

/** 一组的排序键是最新合格命中的 (id DESC, volume ASC)，不是本页最后一个预览段。
 * 只流式枚举倒排命中的键，不对所有正文做排序/分组；窗口外的会话不取正文。 */
export class CorpusSearchScanLimitError extends Error {
  readonly code = 'CORPUS_SEARCH_SCAN_LIMIT';
  readonly scanned: number;
  readonly maxScan: number;
  constructor(scanned: number, maxScan: number) {
    super(`语料搜索候选扫描量超过安全上限 ${maxScan}，请缩小搜索词或增加筛选条件后重试`);
    this.scanned = scanned;
    this.maxScan = maxScan;
    this.name = 'CorpusSearchScanLimitError';
  }
}
export const CORPUS_SEARCH_SCAN_MAX = 50_000;

export async function searchCascadePage(db: SqlDatabase, volume: string, filter: CorpusExploreFilter,
  query: string, key: CorpusHitKey | null, limit: number, scanBudget: { maxScan?: number } = {},
  legacyTime = false) {
  const plan = buildMatchPlan(query);
  if (!plan.ok || plan.empty || !plan.matchExpr) return [];
  const { conditions, values } = exploreConditions(volume, filter, true, legacyTime);
  conditions.push("s.record_kind='dialogue'", 's.shadowed=0', 'corpus_segment_fts MATCH ?');
  values.push(plan.matchExpr);
  const inclusive = key && Buffer.compare(Buffer.from(volume), Buffer.from(key[1])) > 0;
  if (key) { conditions.push(`corpus_segment_fts.rowid ${inclusive ? '<=' : '<'} ?`); values.push(key[0]); }
  const terms = plan.isShort ? 'NULL' : 's.fts_tokens';
  const qualifies = (row: Record<string, unknown>) => plan.isShort
    || passesCoverageFilter(String(row.terms), plan.coverageTerms, plan.minMatches);
  // 同一会话的段可能交错写入。仅对本页首次遇到的会话探测游标前的命中，
  // 利用 (host,session_id,rowid) 范围，不能把非命中或覆盖率不足的段当成历史命中。
  const prior = key && db.prepare(`SELECT ${terms} AS terms FROM corpus_segment s
    CROSS JOIN corpus_segment_fts ON corpus_segment_fts.rowid=s.id
    WHERE s.host=? AND s.session_id=? AND s.record_kind='dialogue' AND s.shadowed=0
      AND s.id ${inclusive ? '>' : '>='} ? AND corpus_segment_fts MATCH ?`);
  const oldest = db.prepare(`SELECT id FROM corpus_segment WHERE host=? AND session_id=?
    AND record_kind='dialogue' AND shadowed=0 ORDER BY id LIMIT 1`);
  const preview = db.prepare('SELECT id,loc,role,occurred_at,text FROM corpus_segment WHERE id=?');
  const matches = db.prepare(`SELECT s.id,s.host,s.session_id,${terms} AS terms
    FROM corpus_segment_fts CROSS JOIN corpus_segment s ON s.id=corpus_segment_fts.rowid
    CROSS JOIN corpus_session ses ON ses.host=s.host AND ses.session_id=s.session_id
    WHERE ${conditions.join(' AND ')} ORDER BY corpus_segment_fts.rowid DESC`).iterate(...values);
  type Row = Record<string, unknown>;
  const groups = new Map<string, { meta: Row; hitCount: number; hits: Row[] }>();
  const excluded = new Set<string>();
  let seen = 0, floor = Infinity;
  const maxScan = Number.isFinite(scanBudget.maxScan) && (scanBudget.maxScan as number) > 0
    ? Math.floor(scanBudget.maxScan as number) : Math.max(CORPUS_SEARCH_SCAN_MAX, limit * 200);
  const charge = async () => {
    seen += 1;
    if (seen > maxScan) throw new CorpusSearchScanLimitError(seen, maxScan);
    if (seen % 128 === 0) await new Promise<void>(done => setImmediate(done));
  };
  for (const row of matches) {
    if (groups.size >= limit && Number(row.id) < floor) break;
    await charge();
    const id = JSON.stringify([row.host, row.session_id]);
    let group = groups.get(id);
    if ((!group && groups.size >= limit) || excluded.has(id) || !qualifies(row)) continue;
    if (!group) {
      if (prior && key) {
        for (const newer of prior.iterate(row.host, row.session_id, key[0], plan.matchExpr)) {
          await charge();
          if (qualifies(newer)) { excluded.add(id); break; }
        }
        if (excluded.has(id)) continue;
      }
      const meta = corpusSessionById(db, volume, String(row.host), String(row.session_id));
      if (!meta) continue;
      group = { meta, hitCount: 0, hits: [] };
      groups.set(id, group);
      floor = Math.min(floor, Number(oldest.get(row.host, row.session_id)?.id ?? 0));
    }
    group.hitCount++;
    if (group.hits.length >= 3) continue;
    const { text: raw, ...hit } = preview.get(row.id)!;
    // 历史原文先完整脱敏再截断，避免恰好切掉凭证前缀。
    const text = readCorpusTextSafe(String(raw)), pos = Math.max(0, text.toLowerCase().indexOf(query.toLowerCase()) - 80);
    group.hits.push({ ...hit, snippet: sliceCodePoints(text, pos, pos + 240).replaceAll('<', '＜').replaceAll('>', '＞') });
  }
  return [...groups.values()];
}
