/**
 * Pure Domain Contracts for SuperFish Corpus v3 (Realtime Multi-Adapter Ingestion,
 * Hot/Cold Tiering, Privacy Governance & Access Audit).
 *
 * Pure domain layer: depends ONLY on `./redact.ts`. Zero SQLite/HTTP/FS/host imports.
 */
import { redactMetaString } from "./redact.ts";

// ── Canonical Enumerations ───────────────────────────────────────────────────

export type CorpusRecordKind = "dialogue" | "tool_summary" | "reasoning";

export type CorpusChannelKind =
  | "host_native"
  | "cli_executor"
  | "protocol_bot"
  | "im_channel";

export type CorpusPrivacyTier =
  | "owner_private"
  | "project_shared"
  | "external_shared";

export type CorpusIngestMode = "live" | "file_scan" | "protocol" | "import";

export type CorpusAdapterId =
  | "dsh"
  | "workbuddy"
  | "antigravity"
  | "zcode"
  | "codex"
  | "claude"
  | "cli_executor"
  | "protocol_bot"
  | "im_channel";

export type CorpusRole = "user" | "assistant" | "system" | "tool";

export type CorpusVolumeStatus = "active" | "sealed" | "missing" | "corrupted";

export type CorpusAdapterState =
  | "idle"
  | "watching"
  | "backfilling"
  | "unavailable"
  | "error";

export type CorpusAccessAction =
  | "search"
  | "read"
  | "triage_pull"
  | "distill_pull"
  | "inject"
  | "provenance"
  | "export";

export type CorpusIngestTokenChannelKind =
  | "protocol_bot"
  | "im_channel"
  | "cli_executor";

// ── Tiering Configuration ────────────────────────────────────────────────────

export interface CorpusTieringConfig {
  readonly hotRetentionDays: number;
  readonly hotMaxBytes: number;
  readonly toolSummaryRetentionDays: number;
  readonly includeReasoning: boolean;
}

/** 1.5 GiB default hot volume soft threshold. */
export const DEFAULT_CORPUS_HOT_MAX_BYTES = 1_610_612_736;

export const DEFAULT_CORPUS_TIERING_CONFIG: CorpusTieringConfig = Object.freeze({
  hotRetentionDays: 180,
  hotMaxBytes: DEFAULT_CORPUS_HOT_MAX_BYTES,
  toolSummaryRetentionDays: 90,
  includeReasoning: false,
});

// ── Ingestion DTOs ───────────────────────────────────────────────────────────

export interface CorpusSessionInput {
  readonly host: string;
  readonly sessionId: string;
  readonly sid8?: string;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly workspace?: string;
  readonly project?: string;
  readonly projectSource?: string;
  readonly citizenId?: string | null;
  readonly origin?: string;
  readonly parentSession?: string | null;
  readonly delegationDepth?: number;
  readonly conversationType?: string;
  readonly startedAt?: string | null;
  readonly lastEventAt?: string | null;
  readonly extra?: Readonly<Record<string, unknown>> | null;
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly sessionUid?: string | null;
  readonly channelKind?: CorpusChannelKind;
  readonly externalThreadId?: string | null;
  readonly privacyTier?: CorpusPrivacyTier;
  readonly isAnalyst?: boolean;
  readonly toolStats?: Readonly<Record<string, number>> | null;
}

export interface CorpusSegmentInput {
  readonly host: string;
  readonly sessionId: string;
  readonly loc: string;
  readonly part?: number;
  readonly role: CorpusRole;
  readonly msgId?: string | null;
  readonly turn?: number | null;
  readonly step?: number | null;
  readonly occurredAt: string;
  readonly text: string;
  readonly byteFrom?: number;
  readonly byteTo?: number;
  readonly offsetSpace?: string;
  readonly shadowed?: boolean;
  readonly recordKind?: CorpusRecordKind;
  readonly sourceKind?: string;
  readonly speakerId?: string | null;
  readonly speakerName?: string | null;
  readonly toolName?: string | null;
  readonly toolStatus?: string | null;
  readonly ingestMode?: CorpusIngestMode;
}

export interface CorpusSourceProgressInput {
  readonly path: string;
  readonly format: string;
  readonly bytesTotal?: number;
  readonly mtimeNs?: number | bigint;
  readonly eventsSeen?: number;
  readonly status?: string;
  readonly sourceKey?: string;
  readonly lastSeqSeen?: number | null;
  readonly lastLineSeen?: number | null;
  readonly lastStepIdx?: number | null;
  readonly revisionToken?: string;
  readonly degradedReason?: string;
}

export interface CorpusIngestTurnInput {
  readonly session: CorpusSessionInput;
  readonly segments: readonly CorpusSegmentInput[];
  readonly source?: CorpusSourceProgressInput;
  readonly ingestMode?: CorpusIngestMode;
}

export interface CorpusIngestSessionStat {
  readonly host: string;
  readonly sessionId: string;
  /** 本批进入逐段校验的段数（不含整会话 tombstone 跳过）。 */
  readonly received: number;
  /** 通过校验并接受入库的段数（含 inserted / updated / deduplicated）。 */
  readonly accepted: number;
  readonly inserted: number;
  readonly updated: number;
  readonly deduplicated: number;
  readonly redactedSegments: number;
  readonly tombstonedSkipped: number;
  /** 因校验失败被拒绝的段数。 */
  readonly rejectedCount: number;
  /** 本会话自己的去原文拒绝原因（不与其他会话混用）。 */
  readonly errors: readonly string[];
}

export interface CorpusIngestBatchResult {
  readonly accepted: number;
  readonly inserted: number;
  readonly updated: number;
  readonly deduplicated: number;
  readonly redactedSegments: number;
  readonly tombstonedSkipped: number;
  readonly sessionsUpserted: number;
  readonly errors: readonly string[];
  /** W4 复审 R6/O7 修复：本批进入逐段校验的段数，恒等于 accepted + rejectedCount。 */
  readonly received?: number;
  /** W4 复审 R6/O7 修复：因校验失败被拒绝的段数。 */
  readonly rejectedCount?: number;
  /** W4 复审 R6/O7 修复：按 (host, sessionId) 精确拆分的分项计数与去原文拒绝明细（仅用于微批结果隔离，不含原始输入）。 */
  readonly perSession?: readonly CorpusIngestSessionStat[];
}

// ── Storage, Volume, Adapter & Backfill Views ────────────────────────────────

export interface CorpusVolumeView {
  readonly volumeId: string;
  readonly label: string;
  readonly fileName: string;
  readonly absPath: string;
  readonly status: CorpusVolumeStatus;
  readonly minOccurredAt: string | null;
  readonly maxOccurredAt: string | null;
  readonly sessionCount: number;
  readonly segmentCount: number;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly sealedAt: string;
  readonly checkedAt: string;
}

export interface BackfillProgressView {
  readonly running: boolean;
  readonly totalFiles: number;
  readonly processedFiles: number;
  readonly totalSegmentsAdded: number;
  readonly currentAdapter: CorpusAdapterId | null;
  readonly currentFile: string | null;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly lastCompletedAt: string | null;
  readonly lastError: string | null;
}

export interface CorpusAdapterStatusView {
  readonly adapterId: CorpusAdapterId;
  readonly displayName: string;
  readonly channelKind: CorpusChannelKind;
  readonly enabled: boolean;
  readonly detectedPaths: readonly string[];
  readonly status: CorpusAdapterState;
  readonly sessionsTracked: number;
  readonly segmentsIngested: number;
  readonly degradedCount: number;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
  readonly backfillProgress: BackfillProgressView | null;
}

export interface CorpusStorageOverview {
  readonly corpusRoot: string;
  readonly hotDbPath: string;
  readonly hotDbBytes: number;
  readonly hotMaxBytes: number;
  readonly hotUsageRatio: number;
  readonly dialogueSegments: number;
  readonly toolSummarySegments: number;
  readonly totalSessions: number;
  readonly coldVolumes: readonly CorpusVolumeView[];
  readonly missingVolumesCount: number;
  readonly degradedCount: number;
  readonly tombstonesCount: number;
  readonly tieringConfig: CorpusTieringConfig;
  readonly adapters: readonly CorpusAdapterStatusView[];
  readonly backfill: BackfillProgressView;
}

// ── Access Audit & External Ingest Tokens ────────────────────────────────────

export interface CorpusAccessLogView {
  readonly accessId: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly botId: string | null;
  readonly sessionUid: string | null;
  readonly action: CorpusAccessAction;
  readonly targetKind: string;
  readonly targetRef: string;
  readonly privacyTier: CorpusPrivacyTier;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly createdAt: string;
}

/**
 * Public view of an external ingest token.
 * NEVER exposes `plainToken` or `tokenSha256`.
 */
export interface CorpusIngestTokenView {
  readonly tokenId: string;
  readonly name: string;
  readonly botId: string | null;
  readonly channelKind: CorpusIngestTokenChannelKind;
  readonly allowedHosts: readonly string[];
  readonly tokenPrefix: string;
  readonly scopes: readonly string[];
  readonly enabled: boolean;
  readonly lastUsedAt: string | null;
  readonly createdAt: string;
  readonly revokedAt: string | null;
}

/** Returned ONLY once at token creation time; caller must display/store it immediately. */
export interface CreatedCorpusIngestToken extends CorpusIngestTokenView {
  readonly plainToken: string;
}

// ── Canonical Query, Integrity, Watermark & Adapter Row DTOs ─────────────────

export interface CorpusCascadeSearchParams {
  readonly query: string;
  readonly limit?: number;
  readonly excludeAnalyst?: boolean;
  readonly includeSubagents?: boolean;
  /** Whether to search L1 hot `corpus.sqlite` in addition to L2 cold volumes (default: `true`). */
  readonly includeHot?: boolean;
  readonly host?: string;
  readonly projectId?: string;
  readonly botId?: string;
  readonly privacyTiers?: readonly CorpusPrivacyTier[];
  readonly recordKinds?: readonly CorpusRecordKind[];
}

export interface CorpusCascadeHit {
  readonly volumeId: string;
  readonly segmentId: number;
  readonly host: string;
  readonly sessionId: string;
  readonly sessionTitle: string | null;
  readonly loc: string;
  readonly part: number;
  readonly pointer: string;
  readonly role: CorpusRole;
  readonly recordKind: CorpusRecordKind;
  readonly occurredAt: string;
  readonly text: string;
  readonly snippet: string;
  readonly chars: number;
  readonly score: number;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly sessionUid: string | null;
  readonly channelKind: CorpusChannelKind;
  readonly privacyTier: CorpusPrivacyTier;
  readonly origin: string;
  readonly isAnalyst: boolean;
}

export interface CorpusCascadeSearchResult {
  readonly query: string;
  readonly hits: readonly CorpusCascadeHit[];
  readonly warnings: readonly string[];
  readonly volumesSearched: readonly string[];
}

export interface CorpusSegmentDetail {
  readonly volumeId: string;
  readonly segmentId: number;
  readonly host: string;
  readonly sessionId: string;
  readonly loc: string;
  readonly part: number;
  readonly pointer: string;
  readonly role: CorpusRole;
  readonly recordKind: CorpusRecordKind;
  readonly occurredAt: string;
  readonly text: string;
  readonly chars: number;
  readonly redactedCount: number;
  readonly rawSha256: string;
  readonly storedSha256: string;
  readonly shadowed: boolean;
  readonly speakerId: string | null;
  readonly speakerName: string | null;
  readonly toolName: string | null;
  readonly toolStatus: string | null;
  readonly ingestMode: CorpusIngestMode;
}

export interface CorpusSegmentWithContext {
  readonly volumeId: string;
  readonly sessionTitle: string | null;
  readonly host: string;
  readonly sessionId: string;
  readonly projectId: string | null;
  readonly botId: string | null;
  readonly privacyTier: CorpusPrivacyTier;
  readonly segment: CorpusSegmentDetail;
  readonly before: readonly CorpusSegmentDetail[];
  readonly after: readonly CorpusSegmentDetail[];
}

export interface CorpusStorageStats
  extends Omit<CorpusStorageOverview, "adapters" | "backfill"> {
  readonly reasoningSegments: number;
}

export interface CorpusFtsIntegrityResult {
  readonly ok: boolean;
  readonly expectedDialogueRows: number;
  readonly ftsDocsizeRows: number;
  readonly delta: number;
  readonly detail: string;
  /** Number of dialogue rows probed with a live token MATCH (0 when the table is empty). */
  readonly sampledRows: number;
  /** Ids whose own first `fts_tokens` term failed to match the inverted index (bounded to 5). */
  readonly unmatchedSampleIds: readonly number[];
  /** RW mode: result of the FTS5 `integrity-check` command; RO mode: `"skipped_read_only"`. */
  readonly ftsIntegrityCheck: string;
}

export interface CorpusSourceWatermarkView {
  readonly host: string;
  readonly sessionId: string;
  readonly path: string;
  readonly format: string;
  readonly bytesTotal: number;
  readonly mtimeNs: string;
  readonly eventsSeen: number;
  readonly segmentsKept: number;
  readonly status: string;
  readonly sourceKey: string;
  readonly lastSeqSeen: number | null;
  readonly lastLineSeen: number | null;
  readonly lastStepIdx: number | null;
  readonly revisionToken: string;
  readonly degradedReason: string;
  readonly firstIngestedAt: string;
  readonly lastIngestedAt: string;
}

export interface CorpusAdapterStateRow {
  readonly adapterId: string;
  readonly displayName: string;
  readonly channelKind: string;
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
  readonly status: string;
  readonly lastSyncAt: string | null;
  readonly lastError: string;
  readonly sessionsTracked: number;
  readonly segmentsIngested: number;
  readonly updatedAt: string;
}

// ── IM Webhook & Tool Summary Helpers ────────────────────────────────────────

export interface ImWebhookIngestInput {
  readonly channel: string;
  readonly threadId: string;
  readonly messageId?: string;
  readonly senderId?: string | null;
  readonly senderName?: string | null;
  readonly role?: "user" | "assistant" | "system";
  readonly text: string;
  readonly occurredAt?: string;
  readonly projectId?: string | null;
  readonly botId?: string | null;
  readonly privacyTier?: CorpusPrivacyTier;
  readonly title?: string | null;
  readonly extra?: Readonly<Record<string, unknown>>;
}

export interface ToolSummaryInput {
  readonly toolName: string;
  readonly status?: string | null;
  readonly target?: string | null;
  readonly argsSummary?: string | null;
  readonly resultSummary?: string | null;
  readonly durationMs?: number | null;
  readonly errorCode?: string | null;
}

export const MAX_TOOL_SUMMARY_CHARS = 300;

function compactSingleLine(value: string | null | undefined, maxPiece: number): string {
  if (value == null) return "";
  // Strip fenced code blocks and collapse excessive whitespace before redaction.
  const withoutBlocks = value.replace(/```[\s\S]*?```/g, "[code]");
  const collapsed = withoutBlocks.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) return "";
  const redacted = redactMetaString(collapsed, maxPiece * 2);
  if (redacted.length <= maxPiece) return redacted;
  return `${redacted.slice(0, Math.max(1, maxPiece - 1))}…`;
}

/**
 * Formats a compact, redacted tool-execution summary (<= 300 chars by default).
 * Strips multiline payloads/code fences and runs all 11 redaction rules via `redactMetaString`.
 */
export function formatToolSummaryText(
  input: ToolSummaryInput,
  maxChars: number = MAX_TOOL_SUMMARY_CHARS,
): string {
  const cap = Number.isFinite(maxChars) && maxChars > 0
    ? Math.min(MAX_TOOL_SUMMARY_CHARS, Math.floor(maxChars))
    : MAX_TOOL_SUMMARY_CHARS;

  const toolName = compactSingleLine(input.toolName, 64) || "unknown_tool";
  const status = compactSingleLine(input.status ?? "ok", 24) || "ok";
  const parts: string[] = [`[tool:${toolName}]`, `status=${status}`];

  if (input.durationMs != null && Number.isFinite(input.durationMs) && input.durationMs >= 0) {
    parts.push(`${Math.round(input.durationMs)}ms`);
  }
  const errorCode = compactSingleLine(input.errorCode, 40);
  if (errorCode) {
    parts.push(`err=${errorCode}`);
  }
  const target = compactSingleLine(input.target, 80);
  if (target) {
    parts.push(`target=${target}`);
  }
  const argsSummary = compactSingleLine(input.argsSummary, 90);
  if (argsSummary) {
    parts.push(`args=${argsSummary}`);
  }
  const resultSummary = compactSingleLine(input.resultSummary, 100);
  if (resultSummary) {
    parts.push(`result=${resultSummary}`);
  }

  const combined = redactMetaString(parts.join(" | "), cap * 2);
  if (combined.length <= cap) return combined;
  return `${combined.slice(0, Math.max(1, cap - 1))}…`;
}

export type CorpusPointerScheme = "log" | "corpus";

export interface ParsedCorpusPointer {
  readonly scheme: CorpusPointerScheme;
  readonly host: string;
  readonly sessionId: string;
  readonly loc: string;
  readonly part: number | null;
}

/**
 * Formats a canonical corpus address pointer: `<scheme>:<host>:<sessionId>#<loc>[.<part>]`.
 * Defaults to `"log"` to preserve legacy callers; pass `"corpus"` for federated provenance pointers.
 */
export function formatCorpusPointer(
  host: string,
  sessionId: string,
  loc: string,
  part?: number,
  scheme: CorpusPointerScheme = "log",
): string {
  const cleanHost = host.trim();
  const cleanSession = sessionId.trim();
  const cleanLoc = loc.trim();
  const suffix = part != null && Number.isInteger(part) && part > 0 ? `.${String(part)}` : "";
  return `${scheme}:${cleanHost}:${cleanSession}#${cleanLoc}${suffix}`;
}

/**
 * Parses either `corpus:<host>:<sid>#<loc>[.<part>]` or `log:<host>:<sid>#<loc>[.<part>]`.
 */
export function parseCorpusPointer(raw: string): ParsedCorpusPointer | null {
  const trimmed = raw.trim();
  const m = /^(corpus|log):([^:]+):([^#]+)#(.+)$/.exec(trimmed);
  if (!m) return null;
  const scheme = m[1] as CorpusPointerScheme;
  const host = m[2]!.trim();
  const sessionId = m[3]!.trim();
  const locWithPart = m[4]!.trim();
  if (!host || !sessionId || !locWithPart) return null;
  const dotMatch = /^(.+)\.(\d+)$/.exec(locWithPart);
  if (dotMatch) {
    return {
      scheme,
      host,
      sessionId,
      loc: dotMatch[1]!,
      part: Number.parseInt(dotMatch[2]!, 10),
    };
  }
  return { scheme, host, sessionId, loc: locWithPart, part: null };
}

/**
 * Matches any serialized source reference (string pointer, `corpus_segment:<id>`, or structured ref)
 * against a target corpus segment identity `(segId, host, sessionId, loc)`.
 */
export function matchesCorpusSourceRef(
  sr: unknown,
  segId: number,
  host: string,
  sessionId: string,
  loc: string,
): boolean {
  const segStr = String(segId);
  const corpusPtr = formatCorpusPointer(host, sessionId, loc, undefined, "corpus");
  const logPtr = formatCorpusPointer(host, sessionId, loc, undefined, "log");
  const matchesPtr = (s: string): boolean =>
    s === corpusPtr || s.startsWith(`${corpusPtr}.`) || s === logPtr || s.startsWith(`${logPtr}.`);

  if (typeof sr === "string") {
    const s = sr.trim();
    return matchesPtr(s) || s === `corpus_segment:${segStr}`;
  }
  if (!sr || typeof sr !== "object") return false;
  const obj = sr as Record<string, unknown>;
  const kind = typeof obj.kind === "string" ? obj.kind.trim() : "";
  if (kind === "corpus_segment") {
    const idVal = obj.id ?? obj.segmentId ?? obj.segment_id;
    if (idVal !== undefined && idVal !== null && String(idVal) === segStr) {
      return true;
    }
  } else if (obj.segmentId !== undefined && obj.segmentId !== null && String(obj.segmentId) === segStr) {
    return true;
  }
  const ptr = typeof obj.pointer === "string" ? obj.pointer.trim() : typeof obj.ref === "string" ? obj.ref.trim() : "";
  return ptr ? matchesPtr(ptr) : false;
}
