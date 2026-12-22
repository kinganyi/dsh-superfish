/**
 * Phase II P2 S2 — read-only CompanionProvenanceView.
 *
 * Pure read model over the existing control-database rows: FK columns and JSON sourceRefs
 * arrays are followed in memory, nothing is materialised and nothing is written. It answers
 * "what provenance exists for this record id?" with metadata only — ids, enum statuses,
 * versions, counts and timestamps. It never selects or returns any text column (record text,
 * message text, summary text, candidate text, reason/decision text are all out of scope).
 *
 * This file is deliberately not a store: it does not call ensureMigrations, does not
 * register a database binding and exposes no write method. When the record row is already
 * gone, the remaining evidence (forgotten-message tombstones, self-source taints and the
 * append-only forget audit ledger) is still readable by record id.
 */
import type { SqlDatabase } from "../storage/sqlite-engine.ts";
import type { CompanionForgetAuditRecord } from "../storage/companion-forget-audit-store.ts";

export const COMPANION_PROVENANCE_MAX_NODES = 4096;
export const COMPANION_PROVENANCE_MAX_DEPTH = 4;
export const COMPANION_PROVENANCE_MAX_EDGES = 16384;
export const COMPANION_PROVENANCE_AUDIT_LIMIT = 50;

const RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export type CompanionProvenanceNodeKind =
  | "record"
  | "message"
  | "thread_summary"
  | "core_memory"
  | "self_revision"
  | "summary_candidate"
  | "self_suggestion";

/** One node in the read-only provenance closure. `via` is the edge code that reached it. */
export interface CompanionProvenanceNode {
  readonly kind: CompanionProvenanceNodeKind;
  readonly id: string;
  readonly status: string | null;
  readonly via: string;
}

/** One directed derivation edge (derived -> source), using the DESIGN.md E01–E14 codes. */
export interface CompanionProvenanceEdge {
  readonly fromKind: CompanionProvenanceNodeKind;
  readonly fromId: string;
  readonly toKind: CompanionProvenanceNodeKind;
  readonly toId: string;
  readonly via: string;
}

/** The current record row, if it still exists (metadata only — no stored prose). */
export interface CompanionProvenanceRecordMeta {
  readonly id: string;
  readonly kind: string;
  readonly version: number;
  readonly messageId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly versionCount: number;
}

export interface CompanionProvenanceForgottenMessage {
  readonly messageId: string;
  readonly forgottenAt: string;
}

export interface CompanionProvenanceStaleSummary {
  readonly summaryId: string;
  readonly threadId: string;
  readonly version: number;
  readonly status: string;
}

export interface CompanionProvenanceSelfTaint {
  readonly revisionId: string;
  readonly taintedAt: string;
  readonly revisionStatus: string | null;
}

export interface CompanionProvenanceAcceptedCandidateLink {
  readonly candidateId: string;
  readonly recordId: string;
  readonly threadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly reviewedAt: string | null;
}

export interface CompanionProvenanceAcceptedSuggestionLink {
  readonly suggestionId: string;
  readonly acceptedRevisionId: string;
  readonly sourceThreadId: string;
  readonly sourceSummaryId: string;
  readonly sourceSummaryVersion: number;
  readonly reviewedAt: string | null;
}

export interface CompanionProvenanceCounts {
  readonly nodes: number;
  readonly edges: number;
  readonly byKind: Readonly<Record<CompanionProvenanceNodeKind, number>>;
  readonly forgottenMessages: number;
  readonly staleSummaries: number;
  readonly selfTaints: number;
  readonly forgetAudits: number;
  readonly acceptedCandidateLinks: number;
  readonly acceptedSuggestionLinks: number;
}

/**
 * The entire payload is metadata: ids, enum statuses, versions/counts, timestamps. There is
 * no text/prose field and none may be added — the view never selects a *_text column.
 */
export interface CompanionProvenanceViewResult {
  readonly recordId: string;
  readonly record: CompanionProvenanceRecordMeta | null;
  readonly forgottenMessages: readonly CompanionProvenanceForgottenMessage[];
  readonly staleSummaries: readonly CompanionProvenanceStaleSummary[];
  readonly selfTaints: readonly CompanionProvenanceSelfTaint[];
  readonly forgetAudits: readonly CompanionForgetAuditRecord[];
  readonly acceptedCandidateLinks: readonly CompanionProvenanceAcceptedCandidateLink[];
  readonly acceptedSuggestionLinks: readonly CompanionProvenanceAcceptedSuggestionLink[];
  readonly nodes: readonly CompanionProvenanceNode[];
  readonly edges: readonly CompanionProvenanceEdge[];
  readonly counts: CompanionProvenanceCounts;
  /** True when the bounded traversal (nodes/edges/depth) or the audit page cut something off. */
  readonly truncated: boolean;
}

export interface CompanionProvenanceViewOptions {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly maxEdges?: number;
  readonly auditLimit?: number;
}

const NODE_KINDS: readonly CompanionProvenanceNodeKind[] = [
  "record", "message", "thread_summary", "core_memory", "self_revision", "summary_candidate", "self_suggestion",
];

export function isValidCompanionProvenanceRecordId(value: unknown): value is string {
  return typeof value === "string" && RECORD_ID_RE.test(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function asTextOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function parseJsonArray(raw: unknown): unknown[] {
  try {
    const parsed: unknown = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function stringArray(raw: unknown): string[] {
  return parseJsonArray(raw).filter((item): item is string => typeof item === "string");
}

function threadRefs(raw: unknown): CompanionForgetAuditRecord["invalidatedThreads"] {
  const out: Array<{ threadId: string; summaryId?: string; version?: number }> = [];
  for (const item of parseJsonArray(raw)) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.threadId !== "string") continue;
    out.push({
      threadId: rec.threadId,
      ...(typeof rec.summaryId === "string" ? { summaryId: rec.summaryId } : {}),
      ...(typeof rec.version === "number" ? { version: rec.version } : {}),
    });
  }
  return out;
}

function asForgetAudit(row: Record<string, unknown>): CompanionForgetAuditRecord {
  return {
    seq: asNumber(row.seq),
    auditId: String(row.audit_id),
    at: String(row.at),
    recordId: String(row.record_id),
    recordKind: row.record_kind === null || row.record_kind === undefined
      ? null
      : String(row.record_kind) as CompanionForgetAuditRecord["recordKind"],
    outcome: String(row.outcome) as CompanionForgetAuditRecord["outcome"],
    errorCode: asTextOrNull(row.error_code),
    stage: asTextOrNull(row.stage),
    rolledBack: Number(row.rolled_back) === 1,
    deleted: Number(row.deleted) === 1,
    partial: Number(row.partial) === 1,
    retiredCoreMemoryIds: stringArray(row.retired_core_memory_ids_json),
    rejectedCoreMemoryProposalIds: stringArray(row.rejected_core_memory_proposal_ids_json),
    forgottenMessageIds: stringArray(row.forgotten_message_ids_json),
    taintedSelfRevisionIds: stringArray(row.tainted_self_revision_ids_json),
    invalidatedThreads: threadRefs(row.invalidated_threads_json),
    invalidatedSummaryCandidateCount: asNumber(row.invalidated_summary_candidate_count),
    invalidatedSelfSuggestionCount: asNumber(row.invalidated_self_suggestion_count),
    warnings: stringArray(row.warnings_json),
  };
}

interface GraphBuild {
  readonly nodes: CompanionProvenanceNode[];
  readonly edges: CompanionProvenanceEdge[];
  readonly truncated: boolean;
}

interface GraphLimits {
  readonly maxNodes: number;
  readonly maxDepth: number;
  readonly maxEdges: number;
}

export class CompanionProvenanceView {
  private readonly db: SqlDatabase;
  private readonly limits: GraphLimits;
  private readonly auditLimit: number;

  constructor(db: SqlDatabase, options: CompanionProvenanceViewOptions = {}) {
    this.db = db;
    this.limits = {
      maxNodes: Number.isSafeInteger(options.maxNodes) && (options.maxNodes ?? 0) > 0
        ? Math.min(options.maxNodes as number, COMPANION_PROVENANCE_MAX_NODES)
        : COMPANION_PROVENANCE_MAX_NODES,
      maxDepth: Number.isSafeInteger(options.maxDepth) && (options.maxDepth ?? 0) >= 0
        ? Math.min(options.maxDepth as number, COMPANION_PROVENANCE_MAX_DEPTH)
        : COMPANION_PROVENANCE_MAX_DEPTH,
      maxEdges: Number.isSafeInteger(options.maxEdges) && (options.maxEdges ?? 0) > 0
        ? Math.min(options.maxEdges as number, COMPANION_PROVENANCE_MAX_EDGES)
        : COMPANION_PROVENANCE_MAX_EDGES,
    };
    this.auditLimit = Number.isSafeInteger(options.auditLimit) && (options.auditLimit ?? 0) > 0
      ? Math.min(options.auditLimit as number, 200)
      : COMPANION_PROVENANCE_AUDIT_LIMIT;
  }

  /**
   * Read the provenance summary for one record id. Returns null when the id is invalid or
   * when there is no evidence whatsoever (same uniform answer for "never existed" and "no
   * trace left" — no extra existence oracle beyond the fixed 404).
   */
  read(recordId: string): CompanionProvenanceViewResult | null {
    if (!isValidCompanionProvenanceRecordId(recordId)) return null;
    const record = this.readRecord(recordId);
    const recordMessageId = record?.messageId ?? null;
    const forgottenMessages = this.readForgottenMessages(recordId, recordMessageId);
    const selfTaints = this.readSelfTaints(recordId);
    const auditPage = this.readForgetAudits(recordId);
    const graph = this.buildGraph(recordId, record, forgottenMessages.map((m) => m.messageId));
    const staleSummaries = this.readStaleSummaries(graph.nodes);
    const acceptedCandidateLinks = this.readAcceptedCandidateLinks(recordId);
    const acceptedSuggestionLinks = this.readAcceptedSuggestionLinks(graph.nodes);
    const counts = this.count(graph, forgottenMessages.length, staleSummaries.length, selfTaints.length,
      auditPage.total, acceptedCandidateLinks.length, acceptedSuggestionLinks.length);

    const empty = record === null && forgottenMessages.length === 0 && selfTaints.length === 0
      && auditPage.total === 0 && acceptedCandidateLinks.length === 0
      && acceptedSuggestionLinks.length === 0 && staleSummaries.length === 0
      && graph.nodes.length === 0 && graph.edges.length === 0;
    if (empty) return null;

    return {
      recordId,
      record,
      forgottenMessages,
      staleSummaries,
      selfTaints,
      forgetAudits: auditPage.items,
      acceptedCandidateLinks,
      acceptedSuggestionLinks,
      nodes: graph.nodes,
      edges: graph.edges,
      counts,
      truncated: graph.truncated || auditPage.truncated,
    };
  }

  private readRecord(recordId: string): CompanionProvenanceRecordMeta | null {
    const row = this.db.prepare(
      "SELECT id, kind, version, message_id, created_at, updated_at FROM sf_companion_records WHERE id=? AND current=1",
    ).get(recordId);
    if (!row) return null;
    const count = this.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_records WHERE id=?").get(recordId);
    return {
      id: String(row.id),
      kind: String(row.kind),
      version: asNumber(row.version),
      messageId: asTextOrNull(row.message_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      versionCount: asNumber(count?.n),
    };
  }

  private readForgottenMessages(recordId: string, recordMessageId: string | null): CompanionProvenanceForgottenMessage[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT message_id, forgotten_at FROM sf_companion_forgotten_messages
        WHERE record_id=? OR message_id=?
        ORDER BY forgotten_at ASC, message_id ASC`,
    ).all(recordId, recordMessageId ?? "").map((row) => ({
      messageId: String(row.message_id),
      forgottenAt: String(row.forgotten_at),
    }));
    return rows;
  }

  private readSelfTaints(recordId: string): CompanionProvenanceSelfTaint[] {
    return this.db.prepare(
      `SELECT t.revision_id AS revision_id, t.tainted_at AS tainted_at, r.status AS revision_status
         FROM sf_companion_self_source_taints t
         LEFT JOIN sf_companion_self_revisions r ON r.id = t.revision_id
        WHERE t.record_id=?
        ORDER BY t.tainted_at ASC, t.revision_id ASC`,
    ).all(recordId).map((row) => ({
      revisionId: String(row.revision_id),
      taintedAt: String(row.tainted_at),
      revisionStatus: asTextOrNull(row.revision_status),
    }));
  }

  private hasForgetAuditTable(): boolean {
    return !!this.db.prepare(
      "SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='sf_companion_forget_audit'",
    ).get();
  }

  private readForgetAudits(recordId: string): { readonly items: CompanionForgetAuditRecord[]; readonly total: number; readonly truncated: boolean } {
    if (!this.hasForgetAuditTable()) return { items: [], total: 0, truncated: false };
    const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM sf_companion_forget_audit WHERE record_id=?").get(recordId);
    const total = asNumber(countRow?.n);
    const items = this.db.prepare(
      "SELECT * FROM sf_companion_forget_audit WHERE record_id=? ORDER BY seq DESC LIMIT ?",
    ).all(recordId, this.auditLimit).map(asForgetAudit);
    return { items, total, truncated: total > items.length };
  }

  private readAcceptedCandidateLinks(recordId: string): CompanionProvenanceAcceptedCandidateLink[] {
    return this.db.prepare(
      `SELECT id, thread_id, source_summary_id, source_summary_version, reviewed_at
         FROM sf_companion_summary_candidates
        WHERE accepted_record_id=? AND review_status='accepted'
        ORDER BY id ASC`,
    ).all(recordId).map((row) => ({
      candidateId: String(row.id),
      recordId,
      threadId: String(row.thread_id),
      sourceSummaryId: String(row.source_summary_id),
      sourceSummaryVersion: asNumber(row.source_summary_version),
      reviewedAt: asTextOrNull(row.reviewed_at),
    }));
  }

  private readAcceptedSuggestionLinks(nodes: readonly CompanionProvenanceNode[]): CompanionProvenanceAcceptedSuggestionLink[] {
    const ids = nodes.filter((node) => node.kind === "self_suggestion").map((node) => node.id);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT id, accepted_revision_id, source_thread_id, source_summary_id, source_summary_version, reviewed_at
         FROM sf_companion_self_suggestions
        WHERE review_status='accepted' AND id IN (${placeholders})
        ORDER BY id ASC`,
    ).all(...ids);
    return rows.map((row) => ({
      suggestionId: String(row.id),
      acceptedRevisionId: String(row.accepted_revision_id),
      sourceThreadId: String(row.source_thread_id),
      sourceSummaryId: String(row.source_summary_id),
      sourceSummaryVersion: asNumber(row.source_summary_version),
      reviewedAt: asTextOrNull(row.reviewed_at),
    }));
  }

  private readStaleSummaries(nodes: readonly CompanionProvenanceNode[]): CompanionProvenanceStaleSummary[] {
    const ids = nodes.filter((node) => node.kind === "thread_summary" && node.status === "stale").map((node) => node.id);
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => "?").join(",");
    const rows = this.db.prepare(
      `SELECT id, thread_id, version, status FROM sf_companion_thread_summaries
        WHERE id IN (${placeholders}) ORDER BY id ASC`,
    ).all(...ids);
    return rows.map((row) => ({
      summaryId: String(row.id),
      threadId: String(row.thread_id),
      version: asNumber(row.version),
      status: String(row.status),
    }));
  }

  private count(
    graph: GraphBuild,
    forgottenMessages: number,
    staleSummaries: number,
    selfTaints: number,
    forgetAudits: number,
    acceptedCandidateLinks: number,
    acceptedSuggestionLinks: number,
  ): CompanionProvenanceCounts {
    const byKind = {} as Record<CompanionProvenanceNodeKind, number>;
    for (const kind of NODE_KINDS) byKind[kind] = 0;
    for (const node of graph.nodes) byKind[node.kind] += 1;
    return {
      nodes: graph.nodes.length,
      edges: graph.edges.length,
      byKind,
      forgottenMessages,
      staleSummaries,
      selfTaints,
      forgetAudits,
      acceptedCandidateLinks,
      acceptedSuggestionLinks,
    };
  }

  private buildGraph(
    recordId: string,
    record: CompanionProvenanceRecordMeta | null,
    forgottenMessageIds: readonly string[] = [],
  ): GraphBuild {
    const nodes = new Map<string, CompanionProvenanceNode>();
    const edges: CompanionProvenanceEdge[] = [];
    const edgeKeys = new Set<string>();
    const queue: Array<{ readonly kind: CompanionProvenanceNodeKind; readonly id: string; readonly depth: number }> = [];
    let truncated = false;

    const keyOf = (kind: CompanionProvenanceNodeKind, id: string): string => `${kind}:${id}`;

    const addNode = (kind: CompanionProvenanceNodeKind, id: string, status: string | null, via: string, depth: number): void => {
      if (id.length === 0) return;
      const key = keyOf(kind, id);
      if (nodes.has(key)) return;
      if (nodes.size >= this.limits.maxNodes) { truncated = true; return; }
      nodes.set(key, { kind, id, status, via });
      queue.push({ kind, id, depth });
    };

    const addEdge = (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string): void => {
      const key = `${fromKind}\u0000${fromId}\u0000${via}\u0000${toKind}\u0000${toId}`;
      if (edgeKeys.has(key)) return;
      if (edges.length >= this.limits.maxEdges) { truncated = true; return; }
      edgeKeys.add(key);
      edges.push({ fromKind, fromId, toKind, toId, via });
    };

    const link = (
      fromKind: CompanionProvenanceNodeKind, fromId: string,
      toKind: CompanionProvenanceNodeKind, toId: string,
      via: string, status: string | null, depth: number,
    ): void => {
      if (depth >= this.limits.maxDepth) { truncated = true; return; }
      addNode(toKind, toId, status, via, depth + 1);
      if (!nodes.has(keyOf(toKind, toId))) return;
      addEdge(fromKind, fromId, toKind, toId, via);
    };

    // The record id is always the seed. When its row is gone the seed is still valid because
    // tombstones / taints / audits keep the record id as the join key: expand from the id
    // without adding a phantom "record" node.
    if (record) {
      addNode("record", recordId, "current", "root", 0);
    } else {
      this.expandRecord(recordId, 0, link);
    }
    // A tombstone keeps its message id after the record row is gone: use it as a seed so the
    // message→thread→thread_summary branch (and its stale status) is still reachable.
    for (const messageId of forgottenMessageIds) addNode("message", messageId, "forgotten", "tombstone", 0);

    let cursor = 0;
    while (cursor < queue.length) {
      const current = queue[cursor]!;
      cursor += 1;
      if (current.depth >= this.limits.maxDepth) continue;

      if (current.kind === "record") {
        this.expandRecord(current.id, current.depth, link);
      } else if (current.kind === "message") {
        this.expandMessage(current.id, current.depth, link);
      } else if (current.kind === "thread_summary") {
        this.expandThreadSummary(current.id, current.depth, link);
      } else if (current.kind === "core_memory") {
        this.expandCoreMemory(current.id, current.depth, link);
      } else if (current.kind === "self_revision") {
        this.expandSelfRevision(current.id, current.depth, link);
      } else if (current.kind === "summary_candidate") {
        this.expandSummaryCandidate(current.id, current.depth, link);
      } else if (current.kind === "self_suggestion") {
        this.expandSelfSuggestion(current.id, current.depth, link);
      }
    }

    const sortedNodes = [...nodes.values()].sort((a, b) =>
      a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : (a.kind < b.kind ? -1 : 1));
    const sortedEdges = [...edges].sort((a, b) => {
      const ka = `${a.fromKind}\u0000${a.fromId}\u0000${a.via}\u0000${a.toKind}\u0000${a.toId}`;
      const kb = `${b.fromKind}\u0000${b.fromId}\u0000${b.via}\u0000${b.toKind}\u0000${b.toId}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    });
    return { nodes: sortedNodes, edges: sortedEdges, truncated };
  }

  private expandRecord(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const row = this.db.prepare("SELECT message_id FROM sf_companion_records WHERE id=? AND current=1").get(id);
    const messageId = row ? asTextOrNull(row.message_id) : null;
    if (messageId) link("record", id, "message", messageId, "E01", null, depth);

    for (const core of this.db.prepare(
      `SELECT c.id, c.status FROM sf_companion_core_memory c
        WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(c.source_refs_json) THEN c.source_refs_json ELSE '[]' END) j
                       WHERE j.type='text' AND j.value=?)
        ORDER BY c.id ASC`,
    ).all(id)) {
      link("record", id, "core_memory", String(core.id), "E05", String(core.status), depth);
    }

    for (const rev of this.db.prepare(
      `SELECT r.id, r.status FROM sf_companion_self_revisions r
        WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.source_refs_json) THEN r.source_refs_json ELSE '[]' END) j
                       WHERE j.type='object' AND json_extract(j.value,'$.id')=?)
        ORDER BY r.id ASC`,
    ).all(id)) {
      link("record", id, "self_revision", String(rev.id), "E06", String(rev.status), depth);
    }

    for (const candidate of this.db.prepare(
      `SELECT id, review_status FROM sf_companion_summary_candidates
        WHERE accepted_record_id=? AND review_status='accepted' ORDER BY id ASC`,
    ).all(id)) {
      link("record", id, "summary_candidate", String(candidate.id), "E11", String(candidate.review_status), depth);
    }
  }

  private expandMessage(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const msg = this.db.prepare("SELECT thread_id FROM sf_companion_messages WHERE id=?").get(id);
    if (!msg) return;
    const threadId = String(msg.thread_id);

    // E04 — the summary lists this message id in its source_message_ids_json array.
    for (const summary of this.db.prepare(
      `SELECT s.id, s.status FROM sf_companion_thread_summaries s
        WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(s.source_message_ids_json) THEN s.source_message_ids_json ELSE '[]' END) j
                       WHERE j.type='text' AND j.value=?)
        ORDER BY s.id ASC`,
    ).all(id)) {
      link("message", id, "thread_summary", String(summary.id), "E04", String(summary.status), depth);
    }

    // Thread scope: CompanionForget invalidates the whole thread's summaries (conservative).
    for (const summary of this.db.prepare(
      "SELECT id, status FROM sf_companion_thread_summaries WHERE thread_id=? ORDER BY id ASC",
    ).all(threadId)) {
      link("message", id, "thread_summary", String(summary.id), "E03", String(summary.status), depth);
    }
  }

  private expandThreadSummary(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const summary = this.db.prepare(
      "SELECT id, thread_id, version, status, source_message_ids_json FROM sf_companion_thread_summaries WHERE id=?",
    ).get(id);
    if (!summary) return;
    const summaryVersion = asNumber(summary.version);

    for (const messageId of stringArray(summary.source_message_ids_json)) {
      link("thread_summary", id, "message", messageId, "E04", null, depth);
    }

    // E09 — self revisions whose sourceRefs name this thread_summary (optional revision must match).
    for (const rev of this.db.prepare(
      `SELECT r.id, r.status, r.source_refs_json FROM sf_companion_self_revisions r
        WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.source_refs_json) THEN r.source_refs_json ELSE '[]' END) j
                       WHERE j.type='object'
                         AND json_extract(j.value,'$.kind')='thread_summary'
                         AND json_extract(j.value,'$.id')=?)
        ORDER BY r.id ASC`,
    ).all(id)) {
      const refs = parseJsonArray(rev.source_refs_json);
      const matched = refs.some((raw) => {
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
        const ref = raw as Record<string, unknown>;
        if (ref.kind !== "thread_summary" || ref.id !== id) return false;
        if (ref.revision === undefined || ref.revision === null) return true;
        return String(ref.revision) === String(summaryVersion);
      });
      if (matched) link("thread_summary", id, "self_revision", String(rev.id), "E09", String(rev.status), depth);
    }

    for (const candidate of this.db.prepare(
      "SELECT id, review_status FROM sf_companion_summary_candidates WHERE source_summary_id=? ORDER BY id ASC",
    ).all(id)) {
      link("thread_summary", id, "summary_candidate", String(candidate.id), "E10", String(candidate.review_status), depth);
    }

    for (const suggestion of this.db.prepare(
      "SELECT id, review_status FROM sf_companion_self_suggestions WHERE source_summary_id=? ORDER BY id ASC",
    ).all(id)) {
      link("thread_summary", id, "self_suggestion", String(suggestion.id), "E12", String(suggestion.review_status), depth);
    }
  }

  private expandCoreMemory(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const row = this.db.prepare("SELECT source_refs_json FROM sf_companion_core_memory WHERE id=?").get(id);
    if (!row) return;
    for (const ref of stringArray(row.source_refs_json)) {
      const exists = this.db.prepare("SELECT id FROM sf_companion_records WHERE id=? AND current=1").get(ref);
      if (exists) link("core_memory", id, "record", ref, "E05", "current", depth);
    }
  }

  private expandSelfRevision(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const row = this.db.prepare(
      "SELECT id, status, parent_revision_id, rollback_of_revision_id, source_refs_json FROM sf_companion_self_revisions WHERE id=?",
    ).get(id);
    if (!row) return;
    const parent = asTextOrNull(row.parent_revision_id);
    if (parent) link("self_revision", id, "self_revision", parent, "E07", null, depth);
    const rollback = asTextOrNull(row.rollback_of_revision_id);
    if (rollback) link("self_revision", id, "self_revision", rollback, "E08", null, depth);

    for (const raw of parseJsonArray(row.source_refs_json)) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const ref = raw as Record<string, unknown>;
      const refId = typeof ref.id === "string" ? ref.id : null;
      if (!refId) continue;
      if (ref.kind === "thread_summary") {
        const summary = this.db.prepare(
          "SELECT id, version, status FROM sf_companion_thread_summaries WHERE id=?",
        ).get(refId);
        if (summary) {
          const revisionMatch = ref.revision === undefined || ref.revision === null
            ? true : String(ref.revision) === String(asNumber(summary.version));
          if (revisionMatch) link("self_revision", id, "thread_summary", refId, "E09", String(summary.status), depth);
        }
      }
      const recordRow = this.db.prepare("SELECT id FROM sf_companion_records WHERE id=? AND current=1").get(refId);
      if (recordRow) link("self_revision", id, "record", refId, "E06", "current", depth);
    }

    for (const suggestion of this.db.prepare(
      `SELECT id, review_status FROM sf_companion_self_suggestions
        WHERE accepted_revision_id=? AND review_status='accepted' ORDER BY id ASC`,
    ).all(id)) {
      link("self_revision", id, "self_suggestion", String(suggestion.id), "E13", String(suggestion.review_status), depth);
    }
  }

  private expandSummaryCandidate(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const row = this.db.prepare(
      "SELECT id, thread_id, source_summary_id, source_summary_version, accepted_record_id, review_status FROM sf_companion_summary_candidates WHERE id=?",
    ).get(id);
    if (!row) return;
    const summary = this.db.prepare("SELECT id, status FROM sf_companion_thread_summaries WHERE id=?").get(String(row.source_summary_id));
    if (summary) link("summary_candidate", id, "thread_summary", String(row.source_summary_id), "E10", String(summary.status), depth);
    if (row.accepted_record_id !== null && row.accepted_record_id !== undefined) {
      link("summary_candidate", id, "record", String(row.accepted_record_id), "E11", "current", depth);
    }
  }

  private expandSelfSuggestion(
    id: string,
    depth: number,
    link: (fromKind: CompanionProvenanceNodeKind, fromId: string, toKind: CompanionProvenanceNodeKind, toId: string, via: string, status: string | null, depth: number) => void,
  ): void {
    const row = this.db.prepare(
      "SELECT id, source_thread_id, source_summary_id, source_summary_version, accepted_revision_id, review_status FROM sf_companion_self_suggestions WHERE id=?",
    ).get(id);
    if (!row) return;
    if (row.accepted_revision_id !== null && row.accepted_revision_id !== undefined) {
      const rev = this.db.prepare("SELECT id, status FROM sf_companion_self_revisions WHERE id=?").get(String(row.accepted_revision_id));
      if (rev) link("self_suggestion", id, "self_revision", String(row.accepted_revision_id), "E13", String(rev.status), depth);
    }
    const summary = this.db.prepare("SELECT id, status FROM sf_companion_thread_summaries WHERE id=?").get(String(row.source_summary_id));
    if (summary) link("self_suggestion", id, "thread_summary", String(row.source_summary_id), "E12", String(summary.status), depth);
  }
}
