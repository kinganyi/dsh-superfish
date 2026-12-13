/**
 * M4 Storage Delegate — DecisionHub (Ready-Only Admissions + Append-Only Edits),
 * HumanSignalBus (`mem_outcome_signals` -> silent calibration/negative cases + attention decay),
 * and 3-Stage Lock-Free `sf_ai_tasks` Queue.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type {
  CorpusAccessAction,
  CorpusAccessLogView,
  CorpusIngestTokenChannelKind,
  CorpusIngestTokenView,
  CorpusPrivacyTier,
  CreatedCorpusIngestToken,
} from "../domain/corpus-v3.ts";
import {
  buildHumanStoryCard,
  classifyProposalRiskTier,
  distillEditPreference,
  localizeLegacyStoryCardScope,
  runBackgroundPreflight,
  type AnalysisBatchPhase,
  type AnalysisBatchProgressPatch,
  type AnalysisBatchView,
  type AnalysisOverviewView,
  type DecisionProposalView,
  type EvolutionInboxView,
  type HumanSignalView,
  type PendingApprovalCardView,
  type PreflightCheckSummary,
  type ReplayCaseInput,
} from "../domain/decision-evolution.ts";
import { contentHash, sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type { M3MemoryVaultStore } from "./m3-memory-vault-store.ts";

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.length === 0) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function strOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}

export const DEFAULT_AI_TASK_STALE_LEASE_MS = 180_000;
const ZOMBIE_ANALYSIS_BATCH_MS = 30 * 60_000;
const EXTERNAL_BOT_STALE_MIN_MS = 60 * 60_000;

export class AnalysisBatchConflictError extends Error {
  readonly code = "ANALYSIS_BATCH_CONFLICT";
  readonly groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill";
  readonly activeBatchId: string;

  constructor(groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill", activeBatchId: string) {
    super(`ANALYSIS_BATCH_CONFLICT: 分析组「${groupKind}」已有运行中批次（${activeBatchId}），请等待完成或先中止后再拉取`);
    this.name = "AnalysisBatchConflictError";
    this.groupKind = groupKind;
    this.activeBatchId = activeBatchId;
  }
}

export interface AnalysisProposalInput {
  readonly scopeId: string;
  readonly kind: "rule" | "lesson" | "procedure" | "preference";
  readonly title: string;
  readonly body: string;
  readonly sourceRefs?: readonly unknown[];
}

export type M4AnalysisBatchProgressPatch = Omit<AnalysisBatchProgressPatch, "proposals"> & {
  readonly proposals?: readonly AnalysisProposalInput[];
  readonly managedBy?: "analysis_runner" | "external_bot";
  readonly distilledSegmentIds?: readonly number[];
};

export interface MarkSessionAnalystResult {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly created: boolean;
  readonly corpusMirrored: boolean;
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

function formatCorpusSourcePointer(host: string, sessionId: string, loc: string, part?: number): string {
  const suffix = part != null && Number.isInteger(part) && part > 0 ? `.${String(part)}` : "";
  return `corpus:${host.trim()}:${sessionId.trim()}#${loc.trim()}${suffix}`;
}

function mergeUniqueSourceRefs(primary: readonly unknown[], extra: readonly unknown[]): unknown[] {
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const item of [...primary, ...extra]) {
    if (item === null || item === undefined) continue;
    let key: string;
    try {
      key = typeof item === "string" ? `str:${item}` : `json:${JSON.stringify(item)}`;
    } catch {
      key = String(item);
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

export interface AiTaskRowView {
  readonly taskId: string;
  readonly kind: string;
  readonly scope: string;
  readonly payload: Record<string, unknown>;
  readonly status: "queued" | "running" | "parked" | "done" | "failed" | "expired";
  readonly estimateUnits: number;
  readonly actualUnits: number | null;
  readonly deciderId: string | null;
  readonly targetRef: string | null;
  readonly parkReason: string | null;
  readonly result: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface ProposalBatchContext {
  readonly fnByKey: Map<string, { readonly functionId: string; readonly name: string }>;
  readonly editCountByProposalId: Map<string, number>;
  readonly adoptedEditById: Map<string, { readonly title: string; readonly body: string }>;
}

export class M4DecisionEvolutionStore {
  private readonly controlDb: SqlDatabase;
  private readonly memoryDb: SqlDatabase;
  private readonly corpusDb: SqlDatabase;
  private readonly m3: M3MemoryVaultStore;

  constructor(deps: {
    readonly controlDb: SqlDatabase;
    readonly memoryDb: SqlDatabase;
    readonly corpusDb: SqlDatabase;
    readonly m3: M3MemoryVaultStore;
  }) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.m3 = deps.m3;
  }

  private resolveMemoryScopeKind(scopeId: string): "project" | "role" | "bot" | "session" {
    const clean = scopeId.trim();
    if (!clean) return "role";
    const proj = this.controlDb
      .prepare("SELECT project_id FROM sf_projects WHERE project_id = ? OR key = ? LIMIT 1")
      .get(clean, clean);
    if (proj) return "project";
    const bot = this.controlDb
      .prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ? LIMIT 1")
      .get(clean);
    if (bot) return "role";
    const sess = this.controlDb
      .prepare("SELECT session_uid FROM sf_sessions WHERE session_uid = ? OR session_id = ? LIMIT 1")
      .get(clean, clean);
    if (sess) return "session";
    return "role";
  }

  private loadProposalBatchContext(rows: readonly Record<string, unknown>[]): ProposalBatchContext {
    const fnByKey = new Map<string, { readonly functionId: string; readonly name: string }>();
    for (const f of this.controlDb.prepare("SELECT function_id, slug, origin_role_key, name FROM sf_functions").all()) {
      const info = { functionId: String(f.function_id), name: String(f.name) };
      fnByKey.set(info.functionId, info);
      fnByKey.set(String(f.slug), info);
      if (f.origin_role_key !== null && f.origin_role_key !== undefined && String(f.origin_role_key).trim()) {
        fnByKey.set(String(f.origin_role_key), info);
      }
    }

    const editCountByProposalId = new Map<string, number>();
    const adoptedEditById = new Map<string, { readonly title: string; readonly body: string }>();
    const proposalIds = rows.map((r) => String(r.proposal_id));
    if (proposalIds.length > 0) {
      const ph = proposalIds.map(() => "?").join(", ");
      for (const e of this.memoryDb
        .prepare(
          `SELECT proposal_id, count(*) AS n
           FROM mem_admission_edits
           WHERE proposal_id IN (${ph}) AND revision > 0
           GROUP BY proposal_id`,
        )
        .all(...proposalIds)) {
        editCountByProposalId.set(String(e.proposal_id), Number(e.n ?? 0));
      }
    }

    const adoptedEditIds = [
      ...new Set(
        rows
          .map((r) => strOrNull(r.adopted_edit_id))
          .filter((id): id is string => id !== null && id.length > 0),
      ),
    ];
    if (adoptedEditIds.length > 0) {
      const ph = adoptedEditIds.map(() => "?").join(", ");
      for (const e of this.memoryDb
        .prepare(`SELECT edit_id, title, body FROM mem_admission_edits WHERE edit_id IN (${ph})`)
        .all(...adoptedEditIds)) {
        adoptedEditById.set(String(e.edit_id), {
          title: String(e.title),
          body: String(e.body),
        });
      }
    }

    return { fnByKey, editCountByProposalId, adoptedEditById };
  }

  getMaxReadyPerScope(): number {
    const row = this.controlDb
      .prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'evolution_rate_limit'")
      .get();
    if (!row) return 3;
    const parsed = parseJsonSafe<Record<string, unknown>>(row.value_json, {});
    const val = Number(parsed.maxReadyPerScope);
    if (!Number.isFinite(val)) return 3;
    return Math.max(1, Math.min(20, Math.floor(val)));
  }

  private findLinkedFunction(scopeId: string): { readonly functionId: string; readonly name: string } | null {
    const r = this.controlDb
      .prepare("SELECT function_id, name FROM sf_functions WHERE slug = ? OR origin_role_key = ? OR function_id = ? LIMIT 1")
      .get(scopeId, scopeId, scopeId);
    return r ? { functionId: String(r.function_id), name: String(r.name) } : null;
  }

  private getCasesForScope(scopeId: string): {
    readonly fn: { readonly functionId: string; readonly name: string } | null;
    readonly cases: readonly ReplayCaseInput[];
  } {
    const fn = this.findLinkedFunction(scopeId);
    if (!fn) return { fn: null, cases: [] };
    const rows = this.controlDb
      .prepare("SELECT case_id, kind, title, expected_behavior, avoid_behavior FROM sf_function_cases WHERE function_id = ? AND status = 'active'")
      .all(fn.functionId);
    return {
      fn,
      cases: rows.map((r) => ({
        caseId: String(r.case_id),
        kind: String(r.kind),
        title: String(r.title),
        expectedBehavior: String(r.expected_behavior ?? ""),
        avoidBehavior: String(r.avoid_behavior ?? ""),
      })),
    };
  }

  private mapProposalRow(r: Record<string, unknown>, batch?: ProposalBatchContext): DecisionProposalView {
    const proposalId = String(r.proposal_id);
    const scopeId = String(r.scope_id);
    const preflight = parseJsonSafe<PreflightCheckSummary | null>(r.preflight_json, null);
    const hasPreflight = preflight !== null && typeof preflight.passed === "boolean";
    const storedCard = parseJsonSafe<DecisionProposalView["storyCard"] | null>(r.story_card_json, null);
    const fn = batch ? (batch.fnByKey.get(scopeId) ?? null) : this.findLinkedFunction(scopeId);
    const fallbackCard = buildHumanStoryCard({
      proposalId,
      scopeId,
      kind: String(r.kind),
      title: String(r.title),
      body: String(r.body),
      proposedBy: String(r.proposed_by),
      preflight: hasPreflight ? preflight : null,
      linkedFunctionName: fn?.name ?? null,
      linkedFunctionId: fn?.functionId ?? null,
    });
    const storyCard =
      storedCard && typeof storedCard.headline === "string"
        ? {
            ...storedCard,
            originStory: localizeLegacyStoryCardScope(String(storedCard.originStory ?? fallbackCard.originStory)),
            impactSummary: localizeLegacyStoryCardScope(String(storedCard.impactSummary ?? fallbackCard.impactSummary)),
            evidenceBasis:
              typeof storedCard.evidenceBasis === "string" && storedCard.evidenceBasis.trim().length > 0
                ? localizeLegacyStoryCardScope(storedCard.evidenceBasis)
                : fallbackCard.evidenceBasis,
          }
        : fallbackCard;
    const editCount = batch
      ? (batch.editCountByProposalId.get(proposalId) ?? 0)
      : Number(
          this.memoryDb
            .prepare("SELECT count(*) AS n FROM mem_admission_edits WHERE proposal_id = ? AND revision > 0")
            .get(proposalId)?.n ?? 0,
        );

    const adoptedEditId = strOrNull(r.adopted_edit_id);
    const adoptedEdit = adoptedEditId
      ? batch
        ? batch.adoptedEditById.get(adoptedEditId)
        : (() => {
            const row = this.memoryDb
              .prepare("SELECT title, body FROM mem_admission_edits WHERE edit_id = ?")
              .get(adoptedEditId);
            return row ? { title: String(row.title), body: String(row.body) } : undefined;
          })()
      : undefined;
    const displayTitle = adoptedEdit ? adoptedEdit.title : String(r.title);
    const displayBody = adoptedEdit ? adoptedEdit.body : String(r.body);
    const kind = String(r.kind) as DecisionProposalView["kind"];

    return {
      proposalId,
      scopeId,
      kind,
      riskTier: classifyProposalRiskTier(kind),
      title: displayTitle,
      body: displayBody,
      status: String(r.status) as DecisionProposalView["status"],
      readyState: String(r.ready_state ?? "brewing") as DecisionProposalView["readyState"],
      coldStart: Number(r.cold_start_flag ?? 0) === 1,
      preflight: hasPreflight ? preflight : null,
      storyCard,
      editCount,
      adoptedEditId,
      publishedEntryId: strOrNull(r.published_entry_id),
      proposedBy: String(r.proposed_by),
      proposedAt: String(r.proposed_at),
      decidedBy: strOrNull(r.decided_by),
      decidedAt: strOrNull(r.decided_at),
    };
  }

  // ── Propose + Background Preflight (Ready-Only Gatekeeper) ────────────────

  createProposal(input: {
    readonly scopeId: string;
    readonly kind: "rule" | "lesson" | "procedure" | "preference";
    readonly title: string;
    readonly body: string;
    readonly proposedBy: string;
    readonly autoPreflight?: boolean;
    readonly sourceRefs?: readonly unknown[];
  }): DecisionProposalView {
    const proposalId = nextId("admission");
    const now = nowIso();
    const hash = contentHash(input.title, input.body);
    const sourceRefsJson = JSON.stringify(input.sourceRefs ?? []);
    this.memoryDb
      .prepare(
        `INSERT INTO mem_admissions
         (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, gates_json,
          story_card_json, cold_start_flag, preflight_json, source_refs_json, proposed_by, proposed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'proposed', 'brewing', '{}', '{}', 0, '{}', ?, ?, ?)`,
      )
      .run(
        proposalId,
        input.scopeId.trim(),
        input.kind,
        input.title.trim(),
        input.body,
        hash,
        sourceRefsJson,
        input.proposedBy,
        now,
      );

    if (input.autoPreflight !== false) {
      return this.runPreflightForProposal(proposalId)!;
    }
    const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(proposalId)!;
    return this.mapProposalRow(row);
  }

  runPreflightForProposal(proposalId: string): DecisionProposalView | null {
    const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(proposalId);
    if (!row) return null;
    if (String(row.status) !== "proposed") return this.mapProposalRow(row);

    const scopeId = String(row.scope_id);
    const title = String(row.title);
    const body = String(row.body);
    const hash = String(row.content_hash);

    const existingEntries = this.memoryDb
      .prepare("SELECT entry_id, title, content_hash FROM mem_entries WHERE scope_id = ? AND status = 'active'")
      .all(scopeId)
      .map((e) => ({
        entryId: String(e.entry_id),
        title: String(e.title),
        contentHash: String(e.content_hash),
      }));

    const { fn, cases } = this.getCasesForScope(scopeId);
    let preflight = runBackgroundPreflight({
      title,
      body,
      existingScopeEntries: existingEntries,
      contentHash: hash,
      cases,
    });
    let nextReadyState: "ready" | "brewing" = preflight.passed ? "ready" : "brewing";

    // Soft Rate-Limiting: prevent rubber-stamp approval fatigue (`<= maxReadyPerScope` ready per scope)
    if (preflight.passed) {
      const maxReady = this.getMaxReadyPerScope();
      const activeReadyInScope = Number(
        this.memoryDb
          .prepare(
            `SELECT count(*) AS n FROM mem_admissions
             WHERE status = 'proposed' AND ready_state = 'ready'
               AND scope_id = ? AND proposal_id <> ?`,
          )
          .get(scopeId, proposalId)?.n ?? 0,
      );
      if (activeReadyInScope >= maxReady) {
        nextReadyState = "brewing";
        preflight = {
          ...preflight,
          rateLimited: true,
          blockingReason: `该领域已有 ${activeReadyInScope} 条待拍板（上限 ${maxReady} 条），本条已预检通过并排队等候，待消化后自动顶上`,
        };
      }
    }

    const storyCard = buildHumanStoryCard({
      proposalId,
      scopeId,
      kind: String(row.kind),
      title,
      body,
      proposedBy: String(row.proposed_by),
      preflight,
      linkedFunctionName: fn?.name ?? null,
      linkedFunctionId: fn?.functionId ?? null,
    });

    this.memoryDb
      .prepare(
        `UPDATE mem_admissions
         SET ready_state = ?, preflight_json = ?, story_card_json = ?, cold_start_flag = ?
         WHERE proposal_id = ?`,
      )
      .run(
        nextReadyState,
        JSON.stringify(preflight),
        JSON.stringify(storyCard),
        preflight.coldStart ? 1 : 0,
        proposalId,
      );

    const updated = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(proposalId)!;
    return this.mapProposalRow(updated);
  }

  private promoteNextRateLimited(scopeId: string): void {
    const candidate = this.memoryDb
      .prepare(
        `SELECT proposal_id, preflight_json FROM mem_admissions
         WHERE status = 'proposed'
           AND ready_state = 'brewing'
           AND scope_id = ?
           AND json_extract(preflight_json, '$.rateLimited') = 1
           AND COALESCE(json_extract(preflight_json, '$.snoozed'), 0) <> 1
         ORDER BY proposed_at ASC LIMIT 1`,
      )
      .get(scopeId);
    if (!candidate) return;
    const pf = parseJsonSafe<PreflightCheckSummary | null>(candidate.preflight_json, null);
    if (pf && pf.passed && pf.rateLimited && pf.snoozed !== true) {
      this.runPreflightForProposal(String(candidate.proposal_id));
    }
  }

  getProposal(proposalId: string): DecisionProposalView | null {
    const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(proposalId);
    return row ? this.mapProposalRow(row) : null;
  }

  getEvolutionInbox(): EvolutionInboxView {
    const readyRows = this.memoryDb
      .prepare("SELECT * FROM mem_admissions WHERE status = 'proposed' AND ready_state = 'ready' ORDER BY proposed_at DESC LIMIT 60")
      .all();
    const brewingRows = this.memoryDb
      .prepare("SELECT * FROM mem_admissions WHERE status = 'proposed' AND ready_state = 'brewing' ORDER BY proposed_at DESC LIMIT 40")
      .all();

    const adoptedTotal = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_admissions WHERE status IN ('admitted','published')").get()?.n ?? 0,
    );
    const editAdoptedTotal = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_admissions WHERE status IN ('admitted','published') AND adopted_edit_id IS NOT NULL").get()?.n ?? 0,
    );
    const rejectedTotal = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_admissions WHERE status = 'rejected'").get()?.n ?? 0,
    );
    const signalsDistilled = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_outcome_signals WHERE distilled_status = 'distilled'").get()?.n ?? 0,
    );
    const activeCases = Number(
      this.controlDb.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE status = 'active'").get()?.n ?? 0,
    );

    const recentSignals: HumanSignalView[] = this.memoryDb
      .prepare("SELECT * FROM mem_outcome_signals ORDER BY created_at DESC LIMIT 20")
      .all()
      .map((s) => {
        const p = parseJsonSafe<Record<string, unknown>>(s.payload_json, {});
        return {
          signalId: String(s.signal_id),
          kind: String(s.kind) as HumanSignalView["kind"],
          targetKind: String(s.target_kind),
          targetId: String(s.target_id),
          actor: String(s.actor),
          summary: String(p.summary ?? p.reason ?? `${String(s.kind)} on ${String(s.target_id)}`),
          distilledStatus: String(s.distilled_status) as HumanSignalView["distilledStatus"],
          distilledCaseId: strOrNull(s.distilled_case_id),
          createdAt: String(s.created_at),
        };
      });

    const batchCtx = this.loadProposalBatchContext([...readyRows, ...brewingRows]);

    return {
      ready: readyRows.map((r) => this.mapProposalRow(r, batchCtx)),
      brewing: brewingRows.map((r) => this.mapProposalRow(r, batchCtx)),
      highRiskApprovals: this.listPendingHighRiskApprovals(),
      metrics: {
        readyCount: readyRows.length,
        brewingCount: brewingRows.length,
        adoptedTotal,
        editAdoptedTotal,
        rejectedTotal,
        signalsDistilled,
        activeCases,
      },
      recentSignals,
      analysisOverview: this.getAnalysisOverview(),
      maxReadyPerScope: this.getMaxReadyPerScope(),
    };
  }

  // ── Adopt / Edit-then-Adopt + HumanSignalBus Silent Distillation ──────────

  private ensureCalibrationFunction(scopeId: string): string {
    const existing = this.findLinkedFunction(scopeId);
    if (existing) return existing.functionId;
    const anyFn = this.controlDb.prepare("SELECT function_id FROM sf_functions ORDER BY created_at ASC LIMIT 1").get();
    if (anyFn) return String(anyFn.function_id);
    // Bootstrap a general calibration bucket if DB has 0 functions
    const fnId = "fn_general_calibration";
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT OR IGNORE INTO sf_functions
         (function_id, slug, name, summary, level, status, revision, created_at, updated_at)
         VALUES (?, 'general-calibration', '通用协作偏好校准', '沉淀用户在日常审批中反馈的通用偏好与反例', 'L1', 'published', 1, ?, ?)`,
      )
      .run(fnId, now, now);
    return fnId;
  }

  private recordSignalAndDistill(params: {
    readonly kind: HumanSignalView["kind"];
    readonly targetKind: string;
    readonly targetId: string;
    readonly scopeId: string;
    readonly actor: string;
    readonly payload: Record<string, unknown>;
    readonly silentCase?: {
      readonly kind: "golden" | "negative" | "calibration";
      readonly sourceKind: "edit_diff" | "reject_reason" | "human_tag";
      readonly title: string;
      readonly expectedBehavior: string;
      readonly avoidBehavior: string;
    };
  }): { readonly signalId: string; readonly distilledCaseId: string | null } {
    const signalId = nextId("signal");
    const now = nowIso();
    let distilledCaseId: string | null = null;
    let distilledStatus: "pending" | "distilled" | "skipped" = "skipped";

    if (params.silentCase) {
      const fnId = this.ensureCalibrationFunction(params.scopeId);
      distilledCaseId = nextId("funcCase");
      this.controlDb
        .prepare(
          `INSERT INTO sf_function_cases
           (case_id, function_id, kind, source_kind, source_ref, title, input_json, expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?, 'active', ?, ?, ?)`,
        )
        .run(
          distilledCaseId,
          fnId,
          params.silentCase.kind,
          params.silentCase.sourceKind,
          params.targetId,
          params.silentCase.title.slice(0, 120),
          params.silentCase.expectedBehavior,
          params.silentCase.avoidBehavior,
          params.actor,
          now,
          now,
        );
      distilledStatus = "distilled";
    }

    this.memoryDb
      .prepare(
        `INSERT INTO mem_outcome_signals
         (signal_id, kind, target_kind, target_id, actor, payload_json, distilled_status, distilled_case_id, created_at, distilled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        signalId,
        params.kind,
        params.targetKind,
        params.targetId,
        params.actor,
        JSON.stringify(params.payload),
        distilledStatus,
        distilledCaseId,
        now,
        distilledCaseId ? now : null,
      );

    return { signalId, distilledCaseId };
  }

  private bumpAttentionDecay(topicKey: string, step: number = 1): number {
    const now = nowIso();
    const existing = this.controlDb
      .prepare("SELECT consecutive_dismissals FROM sf_attention_states WHERE target_kind = 'human' AND target_id = 'owner' AND topic_key = ?")
      .get(topicKey);
    const nextDismissals = Number(existing?.consecutive_dismissals ?? 0) + step;
    const downgrade = nextDismissals >= 4 ? 2 : nextDismissals >= 2 ? 1 : 0;
    this.controlDb
      .prepare(
        `INSERT INTO sf_attention_states (target_kind, target_id, topic_key, consecutive_dismissals, last_dismissed_at, downgrade_level, updated_at)
         VALUES ('human', 'owner', ?, ?, ?, ?, ?)
         ON CONFLICT(target_kind, target_id, topic_key) DO UPDATE SET
           consecutive_dismissals = excluded.consecutive_dismissals,
           last_dismissed_at = excluded.last_dismissed_at,
           downgrade_level = excluded.downgrade_level,
           updated_at = excluded.updated_at`,
      )
      .run(topicKey, nextDismissals, now, downgrade, now);
    return downgrade;
  }

  adoptProposal(params: {
    readonly proposalId: string;
    readonly editedTitle?: string;
    readonly editedBody?: string;
    readonly note?: string;
    readonly actorId: string;
  }): {
    readonly ok: true;
    readonly proposal: DecisionProposalView;
    readonly publishedEntryId: string;
    readonly wasEdited: boolean;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(params.proposalId);
    if (!row) return { ok: false, code: "PROPOSAL_NOT_FOUND", message: `Proposal not found: ${params.proposalId}` };
    if (String(row.status) !== "proposed") {
      return { ok: false, code: "PROPOSAL_ALREADY_DECIDED", message: `Proposal is already ${String(row.status)}` };
    }

    const origTitle = String(row.title);
    const origBody = String(row.body);
    const finalTitle = params.editedTitle !== undefined && params.editedTitle.trim().length > 0 ? params.editedTitle.trim() : origTitle;
    const finalBody = params.editedBody !== undefined && params.editedBody.trim().length > 0 ? params.editedBody : origBody;
    const finalHash = contentHash(finalTitle, finalBody);
    const wasEdited = finalTitle !== origTitle || finalBody !== origBody;
    const now = nowIso();
    let adoptedEditId: string | null = null;

    if (wasEdited) {
      inImmediateTx(this.memoryDb, () => {
        // Backfill revision 0 with original proposal verbatim (append-only invariant!)
        const hasRev0 = this.memoryDb
          .prepare("SELECT edit_id FROM mem_admission_edits WHERE proposal_id = ? AND revision = 0")
          .get(params.proposalId);
        if (!hasRev0) {
          this.memoryDb
            .prepare(
              `INSERT INTO mem_admission_edits (edit_id, proposal_id, revision, title, body, content_hash, editor, edited_at, note)
               VALUES (?, ?, 0, ?, ?, ?, ?, ?, 'original proposal snapshot')`,
            )
            .run(nextId("admissionEdit"), params.proposalId, origTitle, origBody, String(row.content_hash), String(row.proposed_by), String(row.proposed_at));
        }
        const maxRevRow = this.memoryDb
          .prepare("SELECT MAX(revision) AS mv FROM mem_admission_edits WHERE proposal_id = ?")
          .get(params.proposalId);
        const nextRev = Number(maxRevRow?.mv ?? 0) + 1;
        adoptedEditId = nextId("admissionEdit");
        this.memoryDb
          .prepare(
            `INSERT INTO mem_admission_edits (edit_id, proposal_id, revision, title, body, content_hash, editor, edited_at, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(adoptedEditId, params.proposalId, nextRev, finalTitle, finalBody, finalHash, params.actorId, now, params.note ?? "edit-then-adopt");
      });
    }

    // Publish directly into active MemoryDB (`mem_entries`) with dynamically resolved scopeKind
    const scopeId = String(row.scope_id);
    const scopeKind = this.resolveMemoryScopeKind(scopeId);
    const admissionSourceRefs = parseJsonSafe<unknown[]>(row.source_refs_json, []);
    const mergedSourceRefs = mergeUniqueSourceRefs(
      [{ kind: "admission", id: params.proposalId }],
      admissionSourceRefs,
    );
    const writeRes = this.m3.writeMemory({
      scopeKind,
      scopeId,
      kind: String(row.kind) as "rule" | "lesson" | "procedure" | "preference",
      title: finalTitle,
      body: finalBody,
      sourceRefs: mergedSourceRefs,
      aiVisible: true,
      createdByKind: "human",
      createdById: params.actorId,
      origin: "human",
    });
    if (!writeRes.ok) return writeRes;

    // Preserve original proposal title/body/content_hash on `mem_admissions` (append-only audit invariant);
    // edited wording lives in `mem_admission_edits` (`adopted_edit_id`) and published `mem_entries`!
    this.memoryDb
      .prepare(
        `UPDATE mem_admissions
         SET status = 'published', ready_state = 'decided',
             adopted_edit_id = COALESCE(?, adopted_edit_id),
             decided_by = ?, decided_at = ?, published_entry_id = ?
         WHERE proposal_id = ?`,
      )
      .run(adoptedEditId, params.actorId, now, writeRes.entry.entryId, params.proposalId);

    // Fire HumanSignalBus! (Pure factual diff — ZERO AI-fabricated abstract rules)
    let signalInfo: { readonly signalId: string; readonly distilledCaseId: string | null };
    if (wasEdited) {
      const pref = distillEditPreference(origBody, finalBody);
      signalInfo = this.recordSignalAndDistill({
        kind: "edit_diff",
        targetKind: "admission",
        targetId: params.proposalId,
        scopeId,
        actor: params.actorId,
        payload: {
          summary: `改后采纳「${finalTitle}」（已改 ${pref.changedLines} 处，+${pref.addedChars} / -${pref.removedChars} 字），原文与定稿已客观留档`,
          changedLines: pref.changedLines,
          addedChars: pref.addedChars,
          removedChars: pref.removedChars,
          addedLines: pref.addedLines,
          removedLines: pref.removedLines,
          originalExcerpt: pref.originalExcerpt,
          editedExcerpt: pref.editedExcerpt,
        },
        silentCase: {
          kind: "calibration",
          sourceKind: "edit_diff",
          title: `定稿对照：${finalTitle}`,
          expectedBehavior: pref.distilledExpected,
          avoidBehavior: pref.distilledAvoid,
        },
      });
    } else {
      signalInfo = this.recordSignalAndDistill({
        kind: "outcome_ack",
        targetKind: "admission",
        targetId: params.proposalId,
        scopeId,
        actor: params.actorId,
        payload: { summary: `直接采纳「${finalTitle}」`, publishedEntryId: writeRes.entry.entryId },
      });
    }

    this.promoteNextRateLimited(scopeId);

    return {
      ok: true,
      proposal: this.getProposal(params.proposalId)!,
      publishedEntryId: writeRes.entry.entryId,
      wasEdited,
      signalId: signalInfo.signalId,
      distilledCaseId: signalInfo.distilledCaseId,
    };
  }

  rejectProposal(params: {
    readonly proposalId: string;
    readonly reason: string;
    readonly actorId: string;
  }): {
    readonly ok: true;
    readonly proposal: DecisionProposalView;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
    readonly downgradeLevel: number;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(params.proposalId);
    if (!row) return { ok: false, code: "PROPOSAL_NOT_FOUND", message: `Proposal not found: ${params.proposalId}` };
    if (String(row.status) !== "proposed") {
      return { ok: false, code: "PROPOSAL_ALREADY_DECIDED", message: `Proposal is already ${String(row.status)}` };
    }
    const now = nowIso();
    const scopeId = String(row.scope_id);
    const title = String(row.title);
    const reason = params.reason.trim() || "不符合当前工作口径";

    this.memoryDb
      .prepare("UPDATE mem_admissions SET status = 'rejected', ready_state = 'decided', decided_by = ?, decided_at = ? WHERE proposal_id = ?")
      .run(params.actorId, now, params.proposalId);

    const sig = this.recordSignalAndDistill({
      kind: "reject_reason",
      targetKind: "admission",
      targetId: params.proposalId,
      scopeId,
      actor: params.actorId,
      payload: { summary: `拒绝「${title}」：${reason}`, reason },
      silentCase: {
        kind: "negative",
        sourceKind: "reject_reason",
        title: `拒绝反例：${title}`,
        expectedBehavior: `遵循用户反馈：${reason}`,
        avoidBehavior: String(row.body).slice(0, 220),
      },
    });
    const downgradeLevel = this.bumpAttentionDecay(`scope:${scopeId}`, 1);
    this.promoteNextRateLimited(scopeId);

    return {
      ok: true,
      proposal: this.getProposal(params.proposalId)!,
      signalId: sig.signalId,
      distilledCaseId: sig.distilledCaseId,
      downgradeLevel,
    };
  }

  snoozeProposal(params: {
    readonly proposalId: string;
    readonly reason?: string;
    readonly actorId: string;
  }): {
    readonly ok: true;
    readonly signalId: string;
    readonly downgradeLevel: number;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const txResult = inImmediateTx(this.memoryDb, () => {
      const row = this.memoryDb.prepare("SELECT * FROM mem_admissions WHERE proposal_id = ?").get(params.proposalId);
      if (!row) {
        return { found: false as const };
      }
      const scopeId = String(row.scope_id);
      const currentReadyState = String(row.ready_state ?? "brewing");
      if (currentReadyState !== "ready") {
        // Idempotent guard: already snoozed/brewing/decided -> never insert duplicate snooze signal
        const existingSig = this.memoryDb
          .prepare(
            `SELECT signal_id FROM mem_outcome_signals
             WHERE target_kind = 'admission' AND target_id = ? AND kind = 'snooze'
             ORDER BY created_at DESC LIMIT 1`,
          )
          .get(params.proposalId);
        return {
          found: true as const,
          idempotent: true as const,
          scopeId,
          signalId: existingSig ? String(existingSig.signal_id) : "",
        };
      }

      const existingPreflight = parseJsonSafe<Record<string, unknown>>(row.preflight_json, {});
      const snoozedAt = nowIso();
      const nextPreflight: PreflightCheckSummary = {
        passed: typeof existingPreflight.passed === "boolean" ? existingPreflight.passed : true,
        structureOk: typeof existingPreflight.structureOk === "boolean" ? existingPreflight.structureOk : true,
        sizeOk: typeof existingPreflight.sizeOk === "boolean" ? existingPreflight.sizeOk : true,
        conflictCount: Number(existingPreflight.conflictCount ?? 0),
        conflictSummary:
          typeof existingPreflight.conflictSummary === "string" ? existingPreflight.conflictSummary : null,
        replayTotalCases: Number(existingPreflight.replayTotalCases ?? 0),
        replayPassedCases: Number(existingPreflight.replayPassedCases ?? 0),
        replayFailedTitles: Array.isArray(existingPreflight.replayFailedTitles)
          ? (existingPreflight.replayFailedTitles as string[])
          : [],
        coldStart: Boolean(existingPreflight.coldStart ?? false),
        ...existingPreflight,
        rateLimited: false,
        snoozed: true,
        snoozedAt,
        blockingReason: "已由您暂缓处理（已收起至后台酝酿区，随时可点「重新呈批」恢复）",
      };

      this.memoryDb
        .prepare(
          `UPDATE mem_admissions
           SET ready_state = 'brewing', preflight_json = ?
           WHERE proposal_id = ?`,
        )
        .run(JSON.stringify(nextPreflight), params.proposalId);

      const sig = this.recordSignalAndDistill({
        kind: "snooze",
        targetKind: "admission",
        targetId: params.proposalId,
        scopeId,
        actor: params.actorId,
        payload: { summary: `暂缓「${String(row.title)}」`, reason: params.reason ?? "snoozed" },
      });
      return { found: true as const, idempotent: false as const, scopeId, signalId: sig.signalId };
    });

    if (!txResult.found) {
      return { ok: false, code: "PROPOSAL_NOT_FOUND", message: `Proposal not found: ${params.proposalId}` };
    }
    if (txResult.idempotent) {
      const existingDecay = this.controlDb
        .prepare(
          "SELECT downgrade_level FROM sf_attention_states WHERE target_kind = 'human' AND target_id = 'owner' AND topic_key = ?",
        )
        .get(`scope:${txResult.scopeId}`);
      return {
        ok: true,
        signalId: txResult.signalId,
        downgradeLevel: Number(existingDecay?.downgrade_level ?? 0),
      };
    }
    const downgradeLevel = this.bumpAttentionDecay(`scope:${txResult.scopeId}`, 1);
    return { ok: true, signalId: txResult.signalId, downgradeLevel };
  }

  recordConversationCaseTag(params: {
    readonly scopeId: string;
    readonly kind: "golden" | "negative";
    readonly title: string;
    readonly excerpt: string;
    readonly note?: string;
    readonly sessionId?: string;
    readonly actorId: string;
  }): { readonly signalId: string; readonly distilledCaseId: string } {
    const sig = this.recordSignalAndDistill({
      kind: "case_tag",
      targetKind: "conversation",
      targetId: params.sessionId ?? "chat",
      scopeId: params.scopeId,
      actor: params.actorId,
      payload: {
        summary: `会话内标记${params.kind === "golden" ? "好案例" : "反例"}：${params.title}`,
        excerpt: params.excerpt.slice(0, 400),
      },
      silentCase: {
        kind: params.kind,
        sourceKind: "human_tag",
        title: params.title,
        expectedBehavior: params.kind === "golden" ? params.excerpt.slice(0, 320) : (params.note || "避免重复该问题"),
        avoidBehavior: params.kind === "negative" ? params.excerpt.slice(0, 320) : "",
      },
    });
    return { signalId: sig.signalId, distilledCaseId: sig.distilledCaseId! };
  }

  // ── 3-Stage Lock-Free `sf_ai_tasks` Queue Operations ──────────────────────

  private ensureDefaultDecider(): { readonly deciderId: string; readonly targetKind: string; readonly targetRef: string } {
    const existing = this.controlDb.prepare("SELECT * FROM sf_deciders WHERE enabled = 1 ORDER BY created_at ASC LIMIT 1").get();
    if (existing) {
      return {
        deciderId: String(existing.decider_id),
        targetKind: String(existing.target_kind),
        targetRef: String(existing.target_ref),
      };
    }
    const deciderId = nextId("decider");
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT INTO sf_deciders (decider_id, kind, tier_tag, target_kind, target_ref, enabled, created_at, updated_at)
         VALUES (?, 'review', 'standard', 'model', 'model:dsh-default', 1, ?, ?)`,
      )
      .run(deciderId, now, now);
    return { deciderId, targetKind: "model", targetRef: "model:dsh-default" };
  }

  private mapAiTask(r: Record<string, unknown>): AiTaskRowView {
    return {
      taskId: String(r.task_id),
      kind: String(r.kind),
      scope: String(r.scope),
      payload: parseJsonSafe<Record<string, unknown>>(r.payload_json, {}),
      status: String(r.status) as AiTaskRowView["status"],
      estimateUnits: Number(r.estimate_units),
      actualUnits: r.actual_units === null || r.actual_units === undefined ? null : Number(r.actual_units),
      deciderId: strOrNull(r.decider_id),
      targetRef: strOrNull(r.target_ref),
      parkReason: strOrNull(r.park_reason),
      result: parseJsonSafe<Record<string, unknown>>(r.result_json, {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  enqueueAiTask(params: {
    readonly kind: string;
    readonly scope?: string;
    readonly payload: Record<string, unknown>;
    readonly estimateUnits?: number;
  }): AiTaskRowView {
    const taskId = nextId("aiTask");
    const now = nowIso();
    const scope = params.scope ?? "global";
    const units = Math.max(1, Math.floor(params.estimateUnits ?? 1));
    this.controlDb
      .prepare(
        `INSERT INTO sf_ai_tasks (task_id, kind, scope, payload_json, status, estimate_units, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(taskId, params.kind, scope, JSON.stringify(params.payload), units, now, now);
    const row = this.controlDb.prepare("SELECT * FROM sf_ai_tasks WHERE task_id = ?").get(taskId)!;
    return this.mapAiTask(row);
  }

  listAiTasks(limit: number = 40): readonly AiTaskRowView[] {
    return this.controlDb
      .prepare("SELECT * FROM sf_ai_tasks ORDER BY created_at DESC LIMIT ?")
      .all(Math.max(1, Math.min(100, limit)))
      .map((r) => this.mapAiTask(r));
  }

  /**
   * Stage 1 (sync short tx): first reclaims any expired stale `running` leases (preventing permanent
   * budget deadlock after crash/restart), then leases the next queued task or parks it on budget exhaustion.
   */
  leaseNextAiTask(options?: { readonly staleLeaseMs?: number }): {
    readonly leased: AiTaskRowView | null;
    readonly parkedTaskId?: string;
    readonly reclaimedExpiredCount?: number;
  } {
    return inImmediateTx(this.controlDb, () => {
      const staleLeaseMs =
        typeof options?.staleLeaseMs === "number"
        && Number.isFinite(options.staleLeaseMs)
        && options.staleLeaseMs > 0
          ? Math.floor(options.staleLeaseMs)
          : DEFAULT_AI_TASK_STALE_LEASE_MS;
      const now = nowIso();
      const cutoffIso = new Date(Date.now() - staleLeaseMs).toISOString();

      const reclaimed = this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'expired', finished_at = ?, park_reason = 'lease_expired', updated_at = ?
           WHERE status = 'running' AND started_at IS NOT NULL AND started_at < ?`,
        )
        .run(now, now, cutoffIso);
      const reclaimedExpiredCount = Number(reclaimed.changes ?? 0);

      const next = this.controlDb
        .prepare("SELECT * FROM sf_ai_tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
        .get();
      if (!next) return { leased: null, reclaimedExpiredCount };

      const taskId = String(next.task_id);
      const scope = String(next.scope);
      const estimate = Number(next.estimate_units);

      // Check sf_ai_budget (default limit 8 if not configured)
      const budgetRow =
        this.controlDb.prepare("SELECT limit_units FROM sf_ai_budget WHERE scope = ?").get(scope)
        ?? this.controlDb.prepare("SELECT limit_units FROM sf_ai_budget WHERE scope = 'global'").get();
      const limitUnits = budgetRow ? Number(budgetRow.limit_units) : 8;
      const inFlightRow = this.controlDb
        .prepare("SELECT COALESCE(SUM(estimate_units), 0) AS used FROM sf_ai_tasks WHERE status = 'running'")
        .get();
      const inFlight = Number(inFlightRow?.used ?? 0);

      if (inFlight + estimate > limitUnits) {
        this.controlDb
          .prepare("UPDATE sf_ai_tasks SET status = 'parked', park_reason = 'budget_exhausted', parked_at = ?, updated_at = ? WHERE task_id = ?")
          .run(now, now, taskId);
        return { leased: null, parkedTaskId: taskId, reclaimedExpiredCount };
      }

      const decider = this.ensureDefaultDecider();
      this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'running', decider_id = ?, target_kind = ?, target_ref = ?, started_at = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(decider.deciderId, decider.targetKind, decider.targetRef, now, now, taskId);

      const row = this.controlDb.prepare("SELECT * FROM sf_ai_tasks WHERE task_id = ?").get(taskId)!;
      return { leased: this.mapAiTask(row), reclaimedExpiredCount };
    });
  }

  /** Stage 3a (sync short tx): settles completed task. */
  completeAiTask(taskId: string, actualUnits: number, result: Record<string, unknown>): void {
    const now = nowIso();
    this.controlDb
      .prepare(
        `UPDATE sf_ai_tasks
         SET status = 'done', actual_units = ?, finished_at = ?, result_json = ?, updated_at = ?
         WHERE task_id = ?`,
      )
      .run(Math.max(0, Math.floor(actualUnits)), now, JSON.stringify(result), now, taskId);
  }

  /** Stage 3b (sync short tx): fail-closed parking + pending diagnostic record. */
  parkAiTask(taskId: string, reasonCode: string, detail: Record<string, unknown>): void {
    const now = nowIso();
    inImmediateTx(this.controlDb, () => {
      this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'parked', park_reason = ?, parked_at = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(reasonCode, now, now, taskId);
      this.controlDb
        .prepare(
          `INSERT INTO sf_ai_pending (pending_id, task_id, kind, reason_code, detail_json, status, created_at)
           VALUES (?, ?, 'judge', ?, ?, 'open', ?)`,
        )
        .run(nextId("aiPending"), taskId, reasonCode, JSON.stringify(detail), now);
    });
  }

  // ── v2.2 Unmount Strongest Negative Signal + High-Risk Approvals ──────────

  recordUnmountFeedbackSignal(botId: string, functionId: string, actorId: string): {
    readonly signalId: string;
    readonly distilledCaseId: string | null;
  } {
    const bot = this.controlDb.prepare("SELECT name FROM sf_bots WHERE bot_id = ?").get(botId);
    const fn = this.controlDb.prepare("SELECT name, slug FROM sf_functions WHERE function_id = ?").get(functionId);
    const botName = bot ? String(bot.name) : botId;
    const fnName = fn ? String(fn.name) : functionId;
    return this.recordSignalAndDistill({
      kind: "reject_reason",
      targetKind: "bot_function_unmount",
      targetId: functionId,
      scopeId: fn ? String(fn.slug) : functionId,
      actor: actorId,
      payload: {
        summary: `从「${botName}」主动卸载职能「${fnName}」（最强负反馈信号）`,
        botId,
        botName,
        functionId,
        functionName: fnName,
      },
      silentCase: {
        kind: "negative",
        sourceKind: "reject_reason",
        title: `主动卸载负反馈：${botName} 卸载 ${fnName}`,
        expectedBehavior: `复核职能「${fnName}」的适用边界与 does_not_cover，确保匹配「${botName}」真实场景`,
        avoidBehavior: `避免未核对边界就将「${fnName}」继续挂载给「${botName}」`,
      },
    });
  }

  listPendingHighRiskApprovals(): readonly PendingApprovalCardView[] {
    const rows = this.controlDb
      .prepare("SELECT * FROM sf_approvals WHERE status = 'pending' ORDER BY requested_at DESC LIMIT 30")
      .all();
    return rows.map((r) => {
      const card = parseJsonSafe<Record<string, unknown>>(r.story_card_json, {});
      const headline =
        typeof card.headline === "string" && card.headline.trim().length > 0
          ? card.headline.trim()
          : String(r.note || `高风险放行请求（${String(r.subject_kind)}）`);
      return {
        approvalId: String(r.approval_id),
        subjectKind: String(r.subject_kind),
        subjectId: String(r.subject_id),
        headline,
        requestedBy: String(r.requested_by),
        requestedAt: String(r.requested_at),
        note: String(r.note ?? ""),
      };
    });
  }

  decideHighRiskApproval(params: {
    readonly approvalId: string;
    readonly decision: "approved" | "rejected";
    readonly actorId: string;
    readonly note?: string;
  }): boolean {
    const now = nowIso();
    const info = this.controlDb
      .prepare(
        `UPDATE sf_approvals
         SET status = ?, ready_state = 'decided', decided_by = ?, decided_at = ?,
             note = CASE WHEN length(trim(?)) > 0 THEN ? ELSE note END
         WHERE approval_id = ? AND status = 'pending'`,
      )
      .run(params.decision, params.actorId, now, params.note ?? "", params.note ?? "", params.approvalId);
    return Number(info.changes ?? 0) > 0;
  }

  // ── v2.2 Externalized Resumable Vault & Corpus Analysis Group Engine ──────

  private mapAnalysisBatch(r: Record<string, unknown>): AnalysisBatchView {
    const status = String(r.status) as AnalysisBatchView["status"];
    const itemCount = Number(r.item_count ?? 0);
    const summary = parseJsonSafe<Record<string, unknown>>(r.summary_json, {});
    const validPhases: readonly AnalysisBatchPhase[] = [
      "queued",
      "running_llm",
      "reporting",
      "done",
      "failed",
      "aborted",
    ];
    const rawPhase = typeof summary.phase === "string" ? summary.phase : "";
    const defaultPhase: AnalysisBatchPhase =
      status === "done"
        ? "done"
        : status === "failed"
          ? "failed"
          : status === "running"
            ? "running_llm"
            : "queued";
    const phase: AnalysisBatchPhase = validPhases.includes(rawPhase as AnalysisBatchPhase)
      ? (rawPhase as AnalysisBatchPhase)
      : defaultPhase;
    const rawProcessed = Number(summary.processedCount);
    const processedCount = Number.isFinite(rawProcessed) && rawProcessed >= 0
      ? Math.min(itemCount > 0 ? itemCount : rawProcessed, Math.floor(rawProcessed))
      : status === "done"
        ? itemCount
        : 0;
    const rawClassifications = Number(summary.classificationsSaved);
    const classificationsSaved = Number.isFinite(rawClassifications) && rawClassifications >= 0
      ? Math.floor(rawClassifications)
      : undefined;
    return {
      batchId: String(r.batch_id),
      groupKind: String(r.group_kind) as AnalysisBatchView["groupKind"],
      stage: Number(r.stage ?? 1),
      cursorStart: Number(r.cursor_start ?? 0),
      cursorEnd: Number(r.cursor_end ?? 0),
      itemCount,
      status,
      keptCount: Number(r.kept_count ?? 0),
      junkCount: Number(r.junk_count ?? 0),
      proposalsCreated: Number(r.proposals_created ?? 0),
      processedCount,
      phase,
      currentLabel: typeof summary.currentLabel === "string" ? summary.currentLabel : "",
      modelUsed: typeof summary.modelUsed === "string" ? summary.modelUsed : "",
      errorMessage: typeof summary.errorMessage === "string" && summary.errorMessage.trim().length > 0
        ? summary.errorMessage.trim()
        : null,
      startedAt: typeof summary.startedAt === "string" ? summary.startedAt : strOrNull(r.created_at),
      finishedAt: typeof summary.finishedAt === "string" ? summary.finishedAt : (status === "done" || status === "failed" ? strOrNull(r.updated_at) : null),
      ...(classificationsSaved !== undefined ? { classificationsSaved } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getAnalysisOverview(): AnalysisOverviewView {
    const vaultTotalDocs = Number(this.memoryDb.prepare("SELECT count(*) AS n FROM vault_doc").get()?.n ?? 0);
    const vaultAnalyzedDocs = Number(this.controlDb.prepare("SELECT count(*) AS n FROM sf_vault_doc_meta").get()?.n ?? 0);
    let corpusTotalSegments = 0;
    try {
      corpusTotalSegments = Number(
        this.corpusDb
          .prepare(
            `SELECT count(*) AS n
             FROM corpus_segment c
             JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
             WHERE c.shadowed = 0 AND c.record_kind = 'dialogue' AND COALESCE(s.is_analyst, 0) = 0`,
          )
          .get()?.n ?? 0,
      );
    } catch {
      corpusTotalSegments = Number(
        this.corpusDb.prepare("SELECT count(*) AS n FROM corpus_segment WHERE shadowed = 0").get()?.n ?? 0,
      );
    }
    const corpusTriagedSegments = Number(
      this.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_triage").get()?.n ?? 0,
    );
    const corpusHighValueSegments = Number(
      this.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_triage WHERE verdict = 'high_value'").get()?.n ?? 0,
    );
    const corpusJunkSegments = Number(
      this.controlDb.prepare("SELECT count(*) AS n FROM sf_corpus_triage WHERE verdict = 'junk'").get()?.n ?? 0,
    );
    const analystSessionsExcluded = Number(
      this.controlDb.prepare("SELECT count(*) AS n FROM sf_sessions WHERE is_analyst = 1").get()?.n ?? 0,
    );
    const recentBatches = this.controlDb
      .prepare("SELECT * FROM sf_analysis_batches ORDER BY created_at DESC LIMIT 12")
      .all()
      .map((r) => this.mapAnalysisBatch(r));

    return {
      vaultTotalDocs,
      vaultAnalyzedDocs,
      corpusTotalSegments,
      corpusTriagedSegments,
      corpusHighValueSegments,
      corpusJunkSegments,
      analystSessionsExcluded,
      recentBatches,
    };
  }

  /**
   * Anti-Recursion Gate (Gate 1/3): atomically UPSERTs `sf_sessions.is_analyst = 1`
   * even if `SessionRuntime`'s 150ms micro-batch has not yet flushed the session row!
   * Also attempts best-effort mirror onto `corpus_session` if writable, returning coordinates
   * for upper-layer mirroring when `corpusDb` is read-only.
   */
  markSessionAnalyst(
    sessionUidOrHostSid: string,
    options?: { readonly host?: string; readonly botId?: string | null },
  ): MarkSessionAnalystResult {
    const clean = sessionUidOrHostSid.trim();
    if (!clean) {
      throw new Error("INVALID_ANALYST_SESSION: sessionUidOrHostSid cannot be empty");
    }
    const now = nowIso();
    let result: { sessionUid: string; host: string; sessionId: string; created: boolean };

    const existing = this.controlDb
      .prepare("SELECT session_uid, host, session_id FROM sf_sessions WHERE session_uid = ? OR session_id = ? LIMIT 1")
      .get(clean, clean);
    if (existing) {
      const sessionUid = String(existing.session_uid);
      const host = String(existing.host);
      const sessionId = String(existing.session_id);
      this.controlDb
        .prepare("UPDATE sf_sessions SET is_analyst = 1, last_seen_at = COALESCE(last_seen_at, ?) WHERE session_uid = ?")
        .run(now, sessionUid);
      result = { sessionUid, host, sessionId, created: false };
    } else {
      // Resolve a valid FK `bot_id` from `sf_bots` (never fail FK on empty DB!)
      let resolvedBotId: string | null = null;
      if (options?.botId && options.botId.trim().length > 0) {
        const b = this.controlDb.prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ? LIMIT 1").get(options.botId.trim());
        if (b) resolvedBotId = String(b.bot_id);
      }
      if (!resolvedBotId) {
        const flagship = this.controlDb
          .prepare("SELECT bot_id FROM sf_bots WHERE is_flagship = 1 AND status = 'active' LIMIT 1")
          .get();
        if (flagship) resolvedBotId = String(flagship.bot_id);
      }
      if (!resolvedBotId) {
        const anyBot = this.controlDb.prepare("SELECT bot_id FROM sf_bots ORDER BY created_at ASC LIMIT 1").get();
        if (anyBot) resolvedBotId = String(anyBot.bot_id);
      }
      if (!resolvedBotId) {
        resolvedBotId = "bot_analyst_guard";
        this.controlDb
          .prepare(
            `INSERT OR IGNORE INTO sf_bots (bot_id, name, scope_kind, scope_id, status, active_version, is_flagship, created_at)
             VALUES (?, '分析防递归守护', 'org', 'org', 'active', 1, 0, ?)`,
          )
          .run(resolvedBotId, now);
      }

      const host = options?.host?.trim() || "dsh";
      const isUidForm = clean.startsWith("ses_");
      const sessionUid = isUidForm ? clean : nextId("session");
      const sessionId = clean;
      this.controlDb
        .prepare(
          `INSERT INTO sf_sessions
           (session_uid, host, session_id, bot_id, title, status, opened_at, last_seen_at, is_analyst)
           VALUES (?, ?, ?, ?, '分析组会话（防递归标记）', 'active', ?, ?, 1)
           ON CONFLICT(host, session_id) DO UPDATE SET
             is_analyst = 1,
             last_seen_at = excluded.last_seen_at`,
        )
        .run(sessionUid, host, sessionId, resolvedBotId, now, now);

      const row = this.controlDb
        .prepare("SELECT session_uid, host, session_id FROM sf_sessions WHERE host = ? AND session_id = ? LIMIT 1")
        .get(host, sessionId);
      result = {
        sessionUid: row ? String(row.session_uid) : sessionUid,
        host,
        sessionId,
        created: true,
      };
    }

    let corpusMirrored = false;
    try {
      const info = this.corpusDb
        .prepare("UPDATE corpus_session SET is_analyst = 1 WHERE session_uid = ? OR (host = ? AND session_id = ?) OR session_id = ?")
        .run(result.sessionUid, result.host, result.sessionId, result.sessionId);
      corpusMirrored = Number(info.changes ?? 0) > 0;
    } catch {
      // Expected when `corpusDb` is opened read-only; caller mirrors via corpus worker
      corpusMirrored = false;
    }

    return { ...result, corpusMirrored };
  }

  private releaseBatchClaimedItems(batchId: string, now: string): number {
    const info = this.controlDb
      .prepare(
        `UPDATE sf_analysis_batch_items
         SET status = 'released', updated_at = ?
         WHERE batch_id = ? AND status = 'claimed'`,
      )
      .run(now, batchId);
    return Number(info.changes ?? 0);
  }

  pullNextAnalysisBatch(params: {
    readonly groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill";
    readonly batchSize?: number;
    readonly analystSessionUid?: string | null;
    readonly order?: "newest" | "oldest";
    readonly includeSubagents?: boolean;
    readonly source?: "backend_runner" | "external_bot";
  }): {
    readonly batch: AnalysisBatchView;
    readonly items: ReadonlyArray<Record<string, unknown>>;
  } {
    const now = nowIso();
    const nowMs = Date.now();

    return inImmediateTx(this.controlDb, () => {
      // 1. Atomic Anti-Recursion Guard: UPSERT `sf_sessions.is_analyst = 1` immediately!
      const cleanAnalystSid =
        typeof params.analystSessionUid === "string" && params.analystSessionUid.trim().length > 0
          ? params.analystSessionUid.trim()
          : null;
      if (cleanAnalystSid) {
        this.markSessionAnalyst(cleanAnalystSid);
      }

      // 2. Same-`groupKind` Concurrency Protection (auto-reap genuine zombies >= 30min; reject active duplicate pulls!)
      const activeRows = this.controlDb
        .prepare(
          `SELECT batch_id, updated_at, summary_json FROM sf_analysis_batches
           WHERE group_kind = ? AND status = 'running'
           ORDER BY created_at DESC`,
        )
        .all(params.groupKind);
      for (const active of activeRows) {
        const activeId = String(active.batch_id);
        const updatedMs = Date.parse(String(active.updated_at ?? ""));
        const isZombie = Number.isFinite(updatedMs) && nowMs - updatedMs >= ZOMBIE_ANALYSIS_BATCH_MS;
        if (isZombie) {
          const prevSum = parseJsonSafe<Record<string, unknown>>(active.summary_json, {});
          this.controlDb
            .prepare("UPDATE sf_analysis_batches SET status = 'failed', summary_json = ?, updated_at = ? WHERE batch_id = ?")
            .run(
              JSON.stringify({
                ...prevSum,
                phase: "failed",
                errorMessage: "检测到超时僵尸批次，已自动回收并释放未完成样本",
                finishedAt: now,
              }),
              now,
              activeId,
            );
          this.releaseBatchClaimedItems(activeId, now);
          continue;
        }
        throw new AnalysisBatchConflictError(params.groupKind, activeId);
      }

      const batchId = nextId("analysisBatch");
      const items: Array<Record<string, unknown>> = [];
      const claimedItems: Array<{ readonly itemKey: string; readonly segmentId: number | null; readonly docId: string | null }> = [];
      let stage = 1;
      let cursorStart = 0;
      let cursorEnd = 0;

      if (params.groupKind === "vault_analysis") {
        const limit = Math.max(1, Math.min(30, Math.floor(params.batchSize ?? 10)));
        const analyzedSet = new Set(
          this.controlDb
            .prepare("SELECT doc_id FROM sf_vault_doc_meta")
            .all()
            .map((r) => String(r.doc_id)),
        );
        const claimedDocSet = new Set(
          this.controlDb
            .prepare("SELECT doc_id FROM sf_analysis_batch_items WHERE doc_id IS NOT NULL AND status = 'claimed'")
            .all()
            .map((r) => String(r.doc_id)),
        );
        // Step 1: Lightweight metadata scan only (NEVER load all vault_version.body rows into memory!)
        const metaRows = this.memoryDb
          .prepare(
            `SELECT doc_id, rel_path, title, current_version, ai_visible
             FROM vault_doc
             ORDER BY rel_path ASC`,
          )
          .all();
        const selectedMeta: Array<{
          readonly docId: string;
          readonly relPath: string;
          readonly title: string;
          readonly currentVersion: number;
          readonly aiVisible: boolean;
        }> = [];
        let idx = 0;
        for (const row of metaRows) {
          idx += 1;
          const docId = String(row.doc_id);
          if (analyzedSet.has(docId) || claimedDocSet.has(docId)) continue;
          if (selectedMeta.length === 0) cursorStart = idx;
          cursorEnd = idx;
          selectedMeta.push({
            docId,
            relPath: String(row.rel_path),
            title: String(row.title || row.rel_path),
            currentVersion: Number(row.current_version ?? 0),
            aiVisible: Number(row.ai_visible ?? 1) === 1,
          });
          if (selectedMeta.length >= limit) break;
        }

        // Step 2: Fetch `vault_version.body` ONLY for the selected batch of N doc_ids
        const bodyByDocVer = new Map<string, string>();
        if (selectedMeta.length > 0) {
          const docIds = selectedMeta.map((m) => m.docId);
          const ph = docIds.map(() => "?").join(", ");
          const verRows = this.memoryDb
            .prepare(
              `SELECT v.doc_id, v.version, v.body
               FROM vault_version v
               JOIN vault_doc d ON d.doc_id = v.doc_id AND d.current_version = v.version
               WHERE v.doc_id IN (${ph})`,
            )
            .all(...docIds);
          for (const v of verRows) {
            bodyByDocVer.set(`${String(v.doc_id)}:${String(v.version)}`, String(v.body ?? ""));
          }
        }

        for (const meta of selectedMeta) {
          const body = bodyByDocVer.get(`${meta.docId}:${String(meta.currentVersion)}`) ?? "";
          items.push({
            docId: meta.docId,
            relPath: meta.relPath,
            title: meta.title,
            aiVisible: meta.aiVisible,
            excerpt: body.slice(0, 1200),
          });
          claimedItems.push({ itemKey: `doc:${meta.docId}`, segmentId: null, docId: meta.docId });
        }
      } else if (params.groupKind === "corpus_triage") {
        const limit = Math.max(1, Math.min(200, Math.floor(params.batchSize ?? 50)));
        const order: "newest" | "oldest" = params.order === "oldest" ? "oldest" : "newest";
        const includeSubagents = params.includeSubagents === true;
        const analystHostIds = new Set<string>();
        for (const r of this.controlDb.prepare("SELECT session_id, session_uid FROM sf_sessions WHERE is_analyst = 1").all()) {
          analystHostIds.add(String(r.session_id));
          analystHostIds.add(String(r.session_uid));
        }
        const triagedSet = new Set<number>(
          this.controlDb
            .prepare("SELECT segment_id FROM sf_corpus_triage")
            .all()
            .map((r) => Number(r.segment_id)),
        );
        const claimedSegSet = new Set<number>(
          this.controlDb
            .prepare("SELECT segment_id FROM sf_analysis_batch_items WHERE segment_id IS NOT NULL AND status = 'claimed'")
            .all()
            .map((r) => Number(r.segment_id)),
        );

        // Paginated SQL scan with direct SQL filtering (`shadowed=0`, `record_kind='dialogue'`, `is_analyst=0`, `origin='main'`)
        // Eliminates >150 consecutive analyst/triaged segments stalling bug AND zero MAX(cursor_end) holes!
        const pageSize = Math.max(limit * 3, 200);
        let pageCursor: number | null = null;
        const originClause = includeSubagents ? "" : "AND s.origin = 'main'";
        const orderDir = order === "oldest" ? "ASC" : "DESC";
        const maxPages = 500;

        for (let page = 0; page < maxPages && items.length < limit; page += 1) {
          const cursorCond =
            pageCursor === null
              ? ""
              : order === "oldest"
                ? "AND c.id > ?"
                : "AND c.id < ?";
          const sql = `SELECT c.id, c.host, c.session_id, c.loc, c.part, c.role, c.occurred_at, c.text,
                              s.title AS session_title, s.privacy_tier
                       FROM corpus_segment c
                       JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
                       WHERE c.shadowed = 0
                         AND c.record_kind = 'dialogue'
                         AND COALESCE(s.is_analyst, 0) = 0
                         ${originClause}
                         ${cursorCond}
                       ORDER BY c.id ${orderDir}
                       LIMIT ?`;
          const rows: Record<string, unknown>[] = pageCursor === null
            ? this.corpusDb.prepare(sql).all(pageSize)
            : this.corpusDb.prepare(sql).all(pageCursor, pageSize);
          if (rows.length === 0) break;

          for (const r of rows) {
            const segId = Number(r.id);
            pageCursor = segId;
            const hostSid = String(r.session_id);
            if (analystHostIds.has(hostSid)) continue;
            if (triagedSet.has(segId) || claimedSegSet.has(segId)) continue;
            if (cursorStart === 0 || segId < cursorStart) cursorStart = segId;
            if (segId > cursorEnd) cursorEnd = segId;
            const host = String(r.host);
            const loc = String(r.loc ?? "");
            const part = Number(r.part ?? 0);
            items.push({
              segmentId: segId,
              host,
              sessionId: hostSid,
              loc,
              part,
              role: String(r.role),
              occurredAt: String(r.occurred_at),
              sessionTitle: strOrNull(r.session_title),
              pointer: formatCorpusSourcePointer(host, hostSid, loc, part),
              excerpt: String(r.text ?? "").slice(0, 500),
            });
            claimedItems.push({ itemKey: `seg:${segId}`, segmentId: segId, docId: null });
            if (items.length >= limit) break;
          }

          if (rows.length < pageSize) break;
        }
      } else {
        // Stage 2: Deep Distillation over `high_value` AND `distilled_at IS NULL` triaged segments
        stage = 2;
        const limit = Math.max(1, Math.min(50, Math.floor(params.batchSize ?? 20)));
        const orderDir = params.order === "newest" ? "DESC" : "ASC";
        const analystHostIds = new Set<string>();
        for (const r of this.controlDb.prepare("SELECT session_id, session_uid FROM sf_sessions WHERE is_analyst = 1").all()) {
          analystHostIds.add(String(r.session_id));
          analystHostIds.add(String(r.session_uid));
        }

        const pageSize = Math.max(limit * 2, 50);
        let lastSegCursor: number | null = null;
        for (let page = 0; page < 200 && items.length < limit; page += 1) {
          const cursorCond =
            lastSegCursor === null
              ? ""
              : orderDir === "ASC"
                ? "AND t.segment_id > ?"
                : "AND t.segment_id < ?";
          const hvSql = `SELECT t.segment_id, t.reason, t.bot_id
                         FROM sf_corpus_triage t
                         WHERE t.verdict = 'high_value'
                           AND t.distilled_at IS NULL
                           AND NOT EXISTS (
                             SELECT 1 FROM sf_analysis_batch_items bi
                             WHERE bi.segment_id = t.segment_id AND bi.status = 'claimed'
                           )
                           ${cursorCond}
                         ORDER BY t.segment_id ${orderDir}
                         LIMIT ?`;
          const hvRows: Record<string, unknown>[] = lastSegCursor === null
            ? this.controlDb.prepare(hvSql).all(pageSize)
            : this.controlDb.prepare(hvSql).all(lastSegCursor, pageSize);
          if (hvRows.length === 0) break;

          const segIds = hvRows.map((hv) => Number(hv.segment_id));
          lastSegCursor = segIds[segIds.length - 1]!;
          const ph = segIds.map(() => "?").join(", ");
          const segRows = this.corpusDb
            .prepare(
              `SELECT c.id, c.host, c.session_id, c.loc, c.part, c.role, c.occurred_at, c.text,
                      s.title AS session_title
               FROM corpus_segment c
               JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
               WHERE c.id IN (${ph})
                 AND c.shadowed = 0
                 AND c.record_kind = 'dialogue'
                 AND COALESCE(s.is_analyst, 0) = 0`,
            )
            .all(...segIds);
          const segMap = new Map<number, Record<string, unknown>>();
          for (const sr of segRows) {
            segMap.set(Number(sr.id), sr);
          }
          for (const hv of hvRows) {
            const segId = Number(hv.segment_id);
            const seg = segMap.get(segId);
            if (!seg) continue;
            const hostSid = String(seg.session_id);
            if (analystHostIds.has(hostSid)) continue;
            if (cursorStart === 0 || segId < cursorStart) cursorStart = segId;
            if (segId > cursorEnd) cursorEnd = segId;
            const host = String(seg.host);
            const loc = String(seg.loc ?? "");
            const part = Number(seg.part ?? 0);
            const fullText = String(seg.text ?? "");
            items.push({
              segmentId: segId,
              host,
              sessionId: hostSid,
              loc,
              part,
              role: String(seg.role),
              occurredAt: String(seg.occurred_at),
              sessionTitle: strOrNull(seg.session_title),
              pointer: formatCorpusSourcePointer(host, hostSid, loc, part),
              triageReason: String(hv.reason ?? ""),
              text: fullText,
              excerpt: fullText.slice(0, 1200),
            });
            claimedItems.push({ itemKey: `seg:${segId}`, segmentId: segId, docId: null });
            if (items.length >= limit) break;
          }
          if (hvRows.length < pageSize) break;
        }
      }

      const status = items.length > 0 ? "running" : "done";
      const managedBy = params.source ?? (cleanAnalystSid ? "external_bot" : "backend_runner");
      const initialSummary = items.length > 0
        ? {
            processedCount: 0,
            phase: "queued",
            currentLabel: "已拉取样本，等待后台分析执行…",
            modelUsed: "",
            errorMessage: null,
            startedAt: now,
            finishedAt: null,
            classificationsSaved: 0,
            triageSaved: 0,
            proposalsCreated: 0,
            managedBy,
          }
        : {
            processedCount: 0,
            phase: "done",
            currentLabel: "当前无待分析样本",
            modelUsed: "",
            errorMessage: null,
            startedAt: now,
            finishedAt: now,
            classificationsSaved: 0,
            triageSaved: 0,
            proposalsCreated: 0,
            managedBy,
          };
      this.controlDb
        .prepare(
          `INSERT INTO sf_analysis_batches
           (batch_id, group_kind, stage, cursor_start, cursor_end, item_count, status, analyst_session_uid,
            kept_count, junk_count, proposals_created, summary_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
        )
        .run(
          batchId,
          params.groupKind,
          stage,
          cursorStart,
          cursorEnd,
          items.length,
          status,
          cleanAnalystSid,
          JSON.stringify(initialSummary),
          now,
          now,
        );

      if (claimedItems.length > 0) {
        const insClaim = this.controlDb.prepare(
          `INSERT INTO sf_analysis_batch_items (batch_id, item_key, segment_id, doc_id, status, updated_at)
           VALUES (?, ?, ?, ?, 'claimed', ?)`,
        );
        for (const ci of claimedItems) {
          insClaim.run(batchId, ci.itemKey, ci.segmentId, ci.docId, now);
        }
      }

      // Record corpus access audit when pulling corpus batches
      if (items.length > 0 && (params.groupKind === "corpus_triage" || params.groupKind === "corpus_distill")) {
        this.controlDb
          .prepare(
            `INSERT INTO sf_corpus_access_log
             (access_id, actor_kind, actor_id, bot_id, session_uid, action, target_kind, target_ref, privacy_tier, decision, reason, created_at)
             VALUES (?, ?, ?, NULL, ?, ?, 'analysis_batch', ?, 'owner_private', 'allow', ?, ?)`,
          )
          .run(
            nextId("corpusAccess"),
            cleanAnalystSid ? "bot" : "worker",
            cleanAnalystSid ?? "analysis-runner",
            cleanAnalystSid,
            params.groupKind === "corpus_triage" ? "triage_pull" : "distill_pull",
            batchId,
            `pulled=${items.length}`,
            now,
          );
      }

      const row = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId)!;
      return { batch: this.mapAnalysisBatch(row), items };
    });
  }

  updateAnalysisBatchProgress(batchId: string, patch: M4AnalysisBatchProgressPatch): AnalysisBatchView | null {
    const existing = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId);
    if (!existing) return null;
    // State-machine race guard: never overwrite an already finished/aborted/failed batch!
    if (String(existing.status) !== "running") {
      return this.mapAnalysisBatch(existing);
    }
    const now = nowIso();
    const prevSummary = parseJsonSafe<Record<string, unknown>>(existing.summary_json, {});

    let classificationsAdded = 0;
    let triageAdded = 0;
    let keptAdded = 0;
    let junkAdded = 0;
    let proposalsAdded = 0;

    const hasControlUpdates =
      (patch.classifications && patch.classifications.length > 0)
      || (patch.triageVerdicts && patch.triageVerdicts.length > 0)
      || (patch.distilledSegmentIds && patch.distilledSegmentIds.length > 0);

    if (hasControlUpdates) {
      inImmediateTx(this.controlDb, () => {
        const markDocDone = this.controlDb.prepare(
          "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND doc_id = ? AND status = 'claimed'",
        );
        const markSegDone = this.controlDb.prepare(
          "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND segment_id = ? AND status = 'claimed'",
        );
        for (const c of patch.classifications ?? []) {
          if (!c.docId || !c.category.trim()) continue;
          this.controlDb
            .prepare(
              `INSERT INTO sf_vault_doc_meta (doc_id, category, summary, analyzed_batch_id, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(doc_id) DO UPDATE SET
                 category = excluded.category,
                 summary = excluded.summary,
                 analyzed_batch_id = excluded.analyzed_batch_id,
                 updated_at = excluded.updated_at`,
            )
            .run(c.docId, c.category.trim(), (c.summary ?? "").trim(), batchId, now);
          markDocDone.run(now, batchId, c.docId);
          classificationsAdded += 1;
        }

        for (const t of patch.triageVerdicts ?? []) {
          if (!Number.isFinite(t.segmentId)) continue;
          const segId = Math.floor(t.segmentId);
          const verdict = t.verdict === "high_value" || t.verdict === "junk" ? t.verdict : "skip";
          if (verdict === "high_value") keptAdded += 1;
          if (verdict === "junk") junkAdded += 1;
          this.controlDb
            .prepare(
              `INSERT INTO sf_corpus_triage (segment_id, batch_id, verdict, reason, bot_id, triaged_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(segment_id) DO UPDATE SET
                 batch_id = excluded.batch_id,
                 verdict = excluded.verdict,
                 reason = excluded.reason,
                 bot_id = excluded.bot_id,
                 triaged_at = excluded.triaged_at`,
            )
            .run(segId, batchId, verdict, (t.reason ?? "").trim(), t.botId ?? null, now);
          markSegDone.run(now, batchId, segId);
          triageAdded += 1;
        }

        for (const rawSegId of patch.distilledSegmentIds ?? []) {
          if (!Number.isFinite(rawSegId)) continue;
          const segId = Math.floor(rawSegId);
          this.controlDb
            .prepare(
              `UPDATE sf_corpus_triage
               SET distilled_at = COALESCE(distilled_at, ?),
                   distilled_batch_id = COALESCE(distilled_batch_id, ?)
               WHERE segment_id = ?`,
            )
            .run(now, batchId, segId);
          markSegDone.run(now, batchId, segId);
        }
      });
    }

    for (const p of patch.proposals ?? []) {
      if (!p.title.trim() || !p.body.trim()) continue;
      try {
        this.createProposal({
          scopeId: p.scopeId.trim() || "通用经验",
          kind: p.kind,
          title: p.title.trim(),
          body: p.body.trim(),
          proposedBy: `analysis:${batchId}`,
          autoPreflight: true,
          sourceRefs: p.sourceRefs,
        });
        proposalsAdded += 1;
      } catch {
        // Ignore exact content-hash duplicate proposals cleanly
      }
    }

    const prevClassSaved = Number(prevSummary.classificationsSaved ?? 0);
    const prevTriageSaved = Number(prevSummary.triageSaved ?? 0);
    const prevProposals = Number(existing.proposals_created ?? 0);
    const prevKept = Number(existing.kept_count ?? 0);
    const prevJunk = Number(existing.junk_count ?? 0);

    const nextSummary: Record<string, unknown> = {
      ...prevSummary,
      ...(patch.processedCount !== undefined ? { processedCount: Math.max(0, Math.floor(patch.processedCount)) } : {}),
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.currentLabel !== undefined ? { currentLabel: patch.currentLabel } : {}),
      ...(patch.modelUsed !== undefined ? { modelUsed: patch.modelUsed } : {}),
      ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
      ...(patch.startedAt !== undefined ? { startedAt: patch.startedAt } : {}),
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      managedBy: patch.managedBy ?? (typeof prevSummary.managedBy === "string" ? prevSummary.managedBy : "analysis_runner"),
      classificationsSaved: prevClassSaved + classificationsAdded,
      triageSaved: prevTriageSaved + triageAdded,
      proposalsCreated: prevProposals + proposalsAdded,
    };

    this.controlDb
      .prepare(
        `UPDATE sf_analysis_batches
         SET kept_count = ?, junk_count = ?, proposals_created = ?, summary_json = ?, updated_at = ?
         WHERE batch_id = ? AND status = 'running'`,
      )
      .run(
        prevKept + keptAdded,
        prevJunk + junkAdded,
        prevProposals + proposalsAdded,
        JSON.stringify(nextSummary),
        now,
        batchId,
      );

    const updated = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId)!;
    return this.mapAnalysisBatch(updated);
  }

  failAnalysisBatch(
    batchId: string,
    errorMessage: string,
    processedCount?: number,
    phase: "failed" | "aborted" = "failed",
  ): AnalysisBatchView | null {
    return inImmediateTx(this.controlDb, () => {
      const existing = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId);
      if (!existing) return null;
      // Never clobber an already completed batch
      if (String(existing.status) === "done") {
        return this.mapAnalysisBatch(existing);
      }
      const now = nowIso();
      const prevSummary = parseJsonSafe<Record<string, unknown>>(existing.summary_json, {});
      const nextSummary: Record<string, unknown> = {
        ...prevSummary,
        ...(processedCount !== undefined ? { processedCount: Math.max(0, Math.floor(processedCount)) } : {}),
        phase,
        errorMessage: errorMessage.trim() || (phase === "aborted" ? "已由用户手动中止" : "后台分析执行失败"),
        finishedAt: now,
      };
      this.controlDb
        .prepare(
          `UPDATE sf_analysis_batches
           SET status = 'failed', summary_json = ?, updated_at = ?
           WHERE batch_id = ? AND status IN ('queued', 'running')`,
        )
        .run(JSON.stringify(nextSummary), now, batchId);
      // Zero cursor holes: immediately release every unprocessed 'claimed' item back to the pullable pool!
      this.releaseBatchClaimedItems(batchId, now);
      const updated = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId)!;
      return this.mapAnalysisBatch(updated);
    });
  }

  markAnalysisBatchAborted(
    batchId: string,
    reason: string = "已由用户手动中止",
    processedCount?: number,
  ): AnalysisBatchView | null {
    return this.failAnalysisBatch(batchId, reason, processedCount, "aborted");
  }

  /**
   * Synchronously marks active in-flight running batches as aborted and releases their claimed items
   * during host/plugin shutdown so restart can resume immediately without waiting 10 minutes.
   */
  interruptRunningBatchesOnDispose(
    activeBatchIds?: ReadonlySet<string>,
    reason: string = "宿主退出或插件卸载，批次已安全中止并释放未完成样本",
  ): number {
    return inImmediateTx(this.controlDb, () => {
      const rows = this.controlDb
        .prepare("SELECT batch_id, analyst_session_uid, summary_json FROM sf_analysis_batches WHERE status = 'running'")
        .all();
      let interrupted = 0;
      const now = nowIso();
      for (const r of rows) {
        const batchId = String(r.batch_id);
        if (activeBatchIds) {
          if (!activeBatchIds.has(batchId)) continue;
        } else {
          const summary = parseJsonSafe<Record<string, unknown>>(r.summary_json, {});
          const isExternalBot = Boolean(r.analyst_session_uid) && summary.managedBy !== "analysis_runner";
          if (isExternalBot) continue;
        }
        const prevSummary = parseJsonSafe<Record<string, unknown>>(r.summary_json, {});
        this.controlDb
          .prepare(
            `UPDATE sf_analysis_batches
             SET status = 'failed', summary_json = ?, updated_at = ?
             WHERE batch_id = ? AND status = 'running'`,
          )
          .run(
            JSON.stringify({
              ...prevSummary,
              phase: "aborted",
              errorMessage: reason,
              finishedAt: now,
            }),
            now,
            batchId,
          );
        this.releaseBatchClaimedItems(batchId, now);
        interrupted += 1;
      }
      return interrupted;
    });
  }

  reapStaleAnalysisBatches(
    activeBatchIds: ReadonlySet<string>,
    staleMs: number = 10 * 60_000,
    options?: { readonly onlyBackendRunner?: boolean },
  ): number {
    const safeStaleMs = Math.max(1_000, Math.floor(staleMs));
    const nowMs = Date.now();
    const rows = this.controlDb
      .prepare("SELECT batch_id, analyst_session_uid, summary_json, updated_at FROM sf_analysis_batches WHERE status = 'running'")
      .all();
    let reaped = 0;
    for (const r of rows) {
      const batchId = String(r.batch_id);
      if (activeBatchIds.has(batchId)) continue;
      const summary = parseJsonSafe<Record<string, unknown>>(r.summary_json, {});
      const isBackendRunner = summary.managedBy === "analysis_runner" || !r.analyst_session_uid;
      if (options?.onlyBackendRunner === true && !isBackendRunner) continue;
      // Protect long-running external BOT batches from premature reaping by backend 10-min reaper
      const effectiveStaleMs =
        !isBackendRunner && options?.onlyBackendRunner !== false
          ? Math.max(safeStaleMs * 6, EXTERNAL_BOT_STALE_MIN_MS)
          : safeStaleMs;
      const updatedMs = Date.parse(String(r.updated_at ?? ""));
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < effectiveStaleMs) continue;
      this.failAnalysisBatch(batchId, "上次宿主退出时未完成，可重新拉取继续", undefined, "failed");
      reaped += 1;
    }
    return reaped;
  }

  reapStaleRunningBatches(
    staleMs: number = 10 * 60_000,
    options?: { readonly onlyBackendRunner?: boolean; readonly activeBatchIds?: ReadonlySet<string> },
  ): number {
    return this.reapStaleAnalysisBatches(options?.activeBatchIds ?? new Set<string>(), staleMs, {
      onlyBackendRunner: options?.onlyBackendRunner,
    });
  }

  reportAnalysisBatch(params: {
    readonly batchId: string;
    readonly classifications?: ReadonlyArray<{
      readonly docId: string;
      readonly category: string;
      readonly summary?: string;
    }>;
    readonly triageVerdicts?: ReadonlyArray<{
      readonly segmentId: number;
      readonly verdict: "high_value" | "junk" | "skip";
      readonly reason?: string;
      readonly botId?: string | null;
    }>;
    readonly proposals?: readonly AnalysisProposalInput[];
    readonly actorId: string;
  }): {
    readonly ok: true;
    readonly batch: AnalysisBatchView;
    readonly classificationsSaved: number;
    readonly triageSaved: number;
    readonly proposalsCreated: number;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const existing = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(params.batchId);
    if (!existing) {
      return { ok: false, code: "BATCH_NOT_FOUND", message: `未找到分析批次：${params.batchId}` };
    }
    // State-machine guard: refuse overwriting aborted / failed / already-done batches!
    const existingStatus = String(existing.status);
    if (existingStatus !== "running") {
      return {
        ok: false,
        code: "BATCH_STATE_CONFLICT",
        message: `分析批次 ${params.batchId} 当前状态为 ${existingStatus}（非 running），拒绝覆写结果`,
      };
    }
    const now = nowIso();
    const prevSummary = parseJsonSafe<Record<string, unknown>>(existing.summary_json, {});
    const prevClassSaved = Number(prevSummary.classificationsSaved ?? 0);
    const prevTriageSaved = Number(prevSummary.triageSaved ?? 0);
    const prevKept = Number(existing.kept_count ?? 0);
    const prevJunk = Number(existing.junk_count ?? 0);
    const prevProposals = Number(existing.proposals_created ?? 0);
    const itemCount = Number(existing.item_count ?? 0);
    const groupKind = String(existing.group_kind);

    let classificationsSaved = 0;
    let triageSaved = 0;
    let keptCount = 0;
    let junkCount = 0;
    let proposalsCreated = 0;

    const committedControl = inImmediateTx(this.controlDb, (): boolean => {
      // Re-check status inside IMMEDIATE tx to prevent TOCTOU race with concurrent abort!
      const fresh = this.controlDb
        .prepare("SELECT status FROM sf_analysis_batches WHERE batch_id = ?")
        .get(params.batchId);
      if (!fresh || String(fresh.status) !== "running") return false;

      const markDocDone = this.controlDb.prepare(
        "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND doc_id = ? AND status = 'claimed'",
      );
      const markSegDone = this.controlDb.prepare(
        "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND segment_id = ? AND status = 'claimed'",
      );

      for (const c of params.classifications ?? []) {
        if (!c.docId || !c.category.trim()) continue;
        this.controlDb
          .prepare(
            `INSERT INTO sf_vault_doc_meta (doc_id, category, summary, analyzed_batch_id, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(doc_id) DO UPDATE SET
               category = excluded.category,
               summary = excluded.summary,
               analyzed_batch_id = excluded.analyzed_batch_id,
               updated_at = excluded.updated_at`,
          )
          .run(c.docId, c.category.trim(), (c.summary ?? "").trim(), params.batchId, now);
        markDocDone.run(now, params.batchId, c.docId);
        classificationsSaved += 1;
      }

      for (const t of params.triageVerdicts ?? []) {
        if (!Number.isFinite(t.segmentId)) continue;
        const segId = Math.floor(t.segmentId);
        const verdict = t.verdict === "high_value" || t.verdict === "junk" ? t.verdict : "skip";
        if (verdict === "high_value") keptCount += 1;
        if (verdict === "junk") junkCount += 1;
        this.controlDb
          .prepare(
            `INSERT INTO sf_corpus_triage (segment_id, batch_id, verdict, reason, bot_id, triaged_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(segment_id) DO UPDATE SET
               batch_id = excluded.batch_id,
               verdict = excluded.verdict,
               reason = excluded.reason,
               bot_id = excluded.bot_id,
               triaged_at = excluded.triaged_at`,
          )
          .run(segId, params.batchId, verdict, (t.reason ?? "").trim(), t.botId ?? null, now);
        markSegDone.run(now, params.batchId, segId);
        triageSaved += 1;
      }

      // Stage 2 distillation completion: stamp `distilled_at` & `distilled_batch_id` on every claimed segment
      if (groupKind === "corpus_distill") {
        const claimedSegs = this.controlDb
          .prepare(
            `SELECT segment_id FROM sf_analysis_batch_items
             WHERE batch_id = ? AND segment_id IS NOT NULL AND status IN ('claimed', 'done')`,
          )
          .all(params.batchId);
        const stampDistilled = this.controlDb.prepare(
          `UPDATE sf_corpus_triage
           SET distilled_at = COALESCE(distilled_at, ?),
               distilled_batch_id = COALESCE(distilled_batch_id, ?)
           WHERE segment_id = ?`,
        );
        for (const cs of claimedSegs) {
          stampDistilled.run(now, params.batchId, Number(cs.segment_id));
        }
        this.controlDb
          .prepare("UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND status = 'claimed'")
          .run(now, params.batchId);
      } else {
        // Release any items that were claimed in this batch but not reported (zero orphaned claims!)
        this.releaseBatchClaimedItems(params.batchId, now);
      }
      return true;
    });

    if (!committedControl) {
      return {
        ok: false,
        code: "BATCH_STATE_CONFLICT",
        message: `分析批次 ${params.batchId} 在提交前已变更状态，已拒绝覆写`,
      };
    }

    // Proposals ALWAYS flow through Ready-Only DecisionHub (NEVER directly into mem_entries!)
    for (const p of params.proposals ?? []) {
      if (!p.title.trim() || !p.body.trim()) continue;
      try {
        this.createProposal({
          scopeId: p.scopeId.trim() || "通用经验",
          kind: p.kind,
          title: p.title.trim(),
          body: p.body.trim(),
          proposedBy: `analysis:${params.batchId}`,
          autoPreflight: true,
          sourceRefs: p.sourceRefs,
        });
        proposalsCreated += 1;
      } catch {
        // Ignore exact content-hash duplicate proposals cleanly
      }
    }

    const totalClassSaved = prevClassSaved + classificationsSaved;
    const totalTriageSaved = prevTriageSaved + triageSaved;
    const totalKept = prevKept + keptCount;
    const totalJunk = prevJunk + junkCount;
    const totalProposals = prevProposals + proposalsCreated;
    const finalSummary: Record<string, unknown> = {
      ...prevSummary,
      processedCount: itemCount > 0 ? itemCount : Math.max(Number(prevSummary.processedCount ?? 0), totalClassSaved, totalTriageSaved),
      phase: "done",
      currentLabel: "本批次分析已完成",
      errorMessage: null,
      finishedAt: now,
      classificationsSaved: totalClassSaved,
      triageSaved: totalTriageSaved,
      proposalsCreated: totalProposals,
      actorId: params.actorId,
    };

    const finalizeInfo = this.controlDb
      .prepare(
        `UPDATE sf_analysis_batches
         SET status = 'done', kept_count = ?, junk_count = ?, proposals_created = ?,
             summary_json = ?, updated_at = ?
         WHERE batch_id = ? AND status = 'running'`,
      )
      .run(
        totalKept,
        totalJunk,
        totalProposals,
        JSON.stringify(finalSummary),
        now,
        params.batchId,
      );
    if (Number(finalizeInfo.changes ?? 0) === 0) {
      return {
        ok: false,
        code: "BATCH_STATE_CONFLICT",
        message: `分析批次 ${params.batchId} 已被并发中止或修改，未写入 done 状态`,
      };
    }

    const updated = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(params.batchId)!;
    return {
      ok: true,
      batch: this.mapAnalysisBatch(updated),
      classificationsSaved,
      triageSaved,
      proposalsCreated,
    };
  }

  // ── v2.5 Corpus Governance: Access Audit Log, External Ingest Tokens & Adapters ─

  private mapCorpusAccessLogRow(r: Record<string, unknown>): CorpusAccessLogView {
    const rawTier = String(r.privacy_tier ?? "owner_private");
    const privacyTier: CorpusPrivacyTier =
      rawTier === "project_shared" || rawTier === "external_shared" ? rawTier : "owner_private";
    return {
      accessId: String(r.access_id),
      actorKind: String(r.actor_kind),
      actorId: String(r.actor_id),
      botId: strOrNull(r.bot_id),
      sessionUid: strOrNull(r.session_uid),
      action: String(r.action) as CorpusAccessAction,
      targetKind: String(r.target_kind),
      targetRef: String(r.target_ref),
      privacyTier,
      decision: String(r.decision) === "deny" ? "deny" : "allow",
      reason: String(r.reason ?? ""),
      createdAt: String(r.created_at),
    };
  }

  recordCorpusAccess(input: {
    readonly actorKind: string;
    readonly actorId: string;
    readonly botId?: string | null;
    readonly sessionUid?: string | null;
    readonly action: CorpusAccessAction;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly privacyTier?: CorpusPrivacyTier;
    readonly decision: "allow" | "deny";
    readonly reason?: string;
  }): CorpusAccessLogView {
    const accessId = nextId("corpusAccess");
    const now = nowIso();
    const privacyTier: CorpusPrivacyTier = input.privacyTier ?? "owner_private";
    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_access_log
         (access_id, actor_kind, actor_id, bot_id, session_uid, action, target_kind, target_ref, privacy_tier, decision, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        accessId,
        input.actorKind.trim() || "unknown",
        input.actorId.trim() || "unknown",
        input.botId ?? null,
        input.sessionUid ?? null,
        input.action,
        input.targetKind.trim() || "corpus_segment",
        input.targetRef.trim() || "",
        privacyTier,
        input.decision,
        (input.reason ?? "").trim(),
        now,
      );
    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_access_log WHERE access_id = ?").get(accessId)!;
    return this.mapCorpusAccessLogRow(row);
  }

  listCorpusAccessLogs(
    limit: number = 100,
    filter?: {
      readonly actorId?: string;
      readonly botId?: string;
      readonly action?: CorpusAccessAction;
    },
  ): readonly CorpusAccessLogView[] {
    const conds: string[] = [];
    const sqlParams: unknown[] = [];
    if (filter?.actorId && filter.actorId.trim().length > 0) {
      conds.push("actor_id = ?");
      sqlParams.push(filter.actorId.trim());
    }
    if (filter?.botId && filter.botId.trim().length > 0) {
      conds.push("bot_id = ?");
      sqlParams.push(filter.botId.trim());
    }
    if (filter?.action) {
      conds.push("action = ?");
      sqlParams.push(filter.action);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
    const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)));
    sqlParams.push(safeLimit);
    return this.controlDb
      .prepare(`SELECT * FROM sf_corpus_access_log ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...sqlParams)
      .map((r) => this.mapCorpusAccessLogRow(r));
  }

  private mapIngestTokenRow(r: Record<string, unknown>): CorpusIngestTokenView {
    return {
      tokenId: String(r.token_id),
      name: String(r.name),
      botId: strOrNull(r.bot_id),
      channelKind: String(r.channel_kind) as CorpusIngestTokenChannelKind,
      allowedHosts: parseJsonSafe<string[]>(r.allowed_hosts_json, ["*"]),
      tokenPrefix: String(r.token_prefix),
      scopes: parseJsonSafe<string[]>(r.scopes_json, ["corpus.ingest"]),
      enabled: Number(r.enabled ?? 0) === 1,
      lastUsedAt: strOrNull(r.last_used_at),
      createdAt: String(r.created_at),
      revokedAt: strOrNull(r.revoked_at),
    };
  }

  /**
   * Creates a new external corpus ingest token (`sfct_<random>`).
   * Persists ONLY `token_prefix` and `token_sha256` (NEVER plaintext!).
   * Returns `plainToken` ONCE in the creation receipt.
   */
  createIngestToken(input: {
    readonly name: string;
    readonly botId?: string | null;
    readonly channelKind: CorpusIngestTokenChannelKind;
    readonly allowedHosts?: readonly string[];
    readonly scopes?: readonly string[];
    readonly createdBy: string;
  }): CreatedCorpusIngestToken {
    const cleanName = input.name.trim();
    if (!cleanName) {
      throw new Error("INVALID_TOKEN_NAME: 令牌名称不能为空");
    }
    const tokenId = nextId("ingestToken");
    const plainToken = `sfct_${randomBytes(24).toString("hex")}`;
    const tokenPrefix = plainToken.slice(0, 12);
    const tokenSha256 = sha256Hex(plainToken);
    const allowedHosts =
      input.allowedHosts && input.allowedHosts.length > 0
        ? input.allowedHosts.map((h) => h.trim()).filter(Boolean)
        : ["*"];
    const scopes =
      input.scopes && input.scopes.length > 0
        ? input.scopes.map((s) => s.trim()).filter(Boolean)
        : ["corpus.ingest"];
    const now = nowIso();

    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_ingest_tokens
         (token_id, name, bot_id, channel_kind, allowed_hosts_json, token_prefix, token_sha256, scopes_json, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        tokenId,
        cleanName,
        input.botId ?? null,
        input.channelKind,
        JSON.stringify(allowedHosts),
        tokenPrefix,
        tokenSha256,
        JSON.stringify(scopes),
        input.createdBy.trim() || "owner",
        now,
      );

    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_id = ?").get(tokenId)!;
    return {
      ...this.mapIngestTokenRow(row),
      plainToken,
    };
  }

  listIngestTokens(): readonly CorpusIngestTokenView[] {
    return this.controlDb
      .prepare("SELECT * FROM sf_corpus_ingest_tokens ORDER BY created_at DESC")
      .all()
      .map((r) => this.mapIngestTokenRow(r));
  }

  revokeIngestToken(tokenId: string): CorpusIngestTokenView | null {
    const now = nowIso();
    const info = this.controlDb
      .prepare(
        `UPDATE sf_corpus_ingest_tokens
         SET enabled = 0, revoked_at = COALESCE(revoked_at, ?)
         WHERE token_id = ?`,
      )
      .run(now, tokenId);
    if (Number(info.changes ?? 0) === 0) return null;
    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_id = ?").get(tokenId);
    return row ? this.mapIngestTokenRow(row) : null;
  }

  verifyIngestToken(
    plainToken: string,
    options?: { readonly host?: string; readonly requiredScope?: string },
  ):
    | { readonly ok: true; readonly token: CorpusIngestTokenView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const trimmed = typeof plainToken === "string" ? plainToken.trim() : "";
    if (!trimmed.startsWith("sfct_") || trimmed.length < 16) {
      return { ok: false, code: "INVALID_TOKEN", message: "无效的收录令牌格式" };
    }
    const candidateHash = sha256Hex(trimmed);
    const row = this.controlDb
      .prepare("SELECT * FROM sf_corpus_ingest_tokens WHERE token_sha256 = ? LIMIT 1")
      .get(candidateHash);
    if (!row) {
      return { ok: false, code: "TOKEN_NOT_FOUND", message: "未匹配到有效的收录令牌" };
    }
    const storedBuf = Buffer.from(String(row.token_sha256), "utf8");
    const candBuf = Buffer.from(candidateHash, "utf8");
    if (storedBuf.length !== candBuf.length || !timingSafeEqual(storedBuf, candBuf)) {
      return { ok: false, code: "TOKEN_MISMATCH", message: "令牌校验未通过" };
    }
    if (Number(row.enabled ?? 0) !== 1 || row.revoked_at !== null) {
      return { ok: false, code: "TOKEN_REVOKED", message: "该收录令牌已被吊销或停用" };
    }

    const view = this.mapIngestTokenRow(row);
    if (options?.host && options.host.trim().length > 0) {
      const host = options.host.trim();
      const hostAllowed = view.allowedHosts.includes("*") || view.allowedHosts.includes(host);
      if (!hostAllowed) {
        return { ok: false, code: "TOKEN_HOST_FORBIDDEN", message: `该令牌未授权写入来源宿主「${host}」` };
      }
    }
    if (options?.requiredScope && options.requiredScope.trim().length > 0) {
      const reqScope = options.requiredScope.trim();
      const scopeAllowed = view.scopes.includes("*") || view.scopes.includes(reqScope);
      if (!scopeAllowed) {
        return { ok: false, code: "TOKEN_SCOPE_FORBIDDEN", message: `该令牌缺少权限范围「${reqScope}」` };
      }
    }

    const now = nowIso();
    this.controlDb
      .prepare("UPDATE sf_corpus_ingest_tokens SET last_used_at = ? WHERE token_id = ?")
      .run(now, view.tokenId);

    return { ok: true, token: { ...view, lastUsedAt: now } };
  }

  private mapAdapterStateRow(r: Record<string, unknown>): CorpusAdapterStateRow {
    return {
      adapterId: String(r.adapter_id),
      displayName: String(r.display_name),
      channelKind: String(r.channel_kind),
      enabled: Number(r.enabled ?? 1) === 1,
      config: parseJsonSafe<Record<string, unknown>>(r.config_json, {}),
      status: String(r.status ?? "idle"),
      lastSyncAt: strOrNull(r.last_sync_at),
      lastError: String(r.last_error ?? ""),
      sessionsTracked: Number(r.sessions_tracked ?? 0),
      segmentsIngested: Number(r.segments_ingested ?? 0),
      updatedAt: String(r.updated_at),
    };
  }

  upsertAdapterState(input: {
    readonly adapterId: string;
    readonly displayName: string;
    readonly channelKind: string;
    readonly enabled?: boolean;
    readonly config?: Record<string, unknown>;
    readonly status?: string;
    readonly lastSyncAt?: string | null;
    readonly lastError?: string;
    readonly sessionsTracked?: number;
    readonly segmentsIngested?: number;
  }): CorpusAdapterStateRow {
    const now = nowIso();
    const existing = this.controlDb
      .prepare("SELECT * FROM sf_corpus_adapters WHERE adapter_id = ?")
      .get(input.adapterId);
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? Number(existing.enabled ?? 1) : 1;
    const configJson =
      input.config !== undefined
        ? JSON.stringify(input.config)
        : existing
          ? String(existing.config_json ?? "{}")
          : "{}";
    const status = input.status ?? (existing ? String(existing.status ?? "idle") : "idle");
    const lastSyncAt = input.lastSyncAt !== undefined ? input.lastSyncAt : existing ? strOrNull(existing.last_sync_at) : null;
    const lastError = input.lastError !== undefined ? input.lastError : existing ? String(existing.last_error ?? "") : "";
    const sessionsTracked =
      input.sessionsTracked !== undefined
        ? Math.max(0, Math.floor(input.sessionsTracked))
        : existing
          ? Number(existing.sessions_tracked ?? 0)
          : 0;
    const segmentsIngested =
      input.segmentsIngested !== undefined
        ? Math.max(0, Math.floor(input.segmentsIngested))
        : existing
          ? Number(existing.segments_ingested ?? 0)
          : 0;

    this.controlDb
      .prepare(
        `INSERT INTO sf_corpus_adapters
         (adapter_id, display_name, channel_kind, enabled, config_json, status, last_sync_at, last_error, sessions_tracked, segments_ingested, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(adapter_id) DO UPDATE SET
           display_name = excluded.display_name,
           channel_kind = excluded.channel_kind,
           enabled = excluded.enabled,
           config_json = excluded.config_json,
           status = excluded.status,
           last_sync_at = excluded.last_sync_at,
           last_error = excluded.last_error,
           sessions_tracked = excluded.sessions_tracked,
           segments_ingested = excluded.segments_ingested,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.adapterId.trim(),
        input.displayName.trim() || input.adapterId.trim(),
        input.channelKind.trim() || "host_native",
        enabled,
        configJson,
        status,
        lastSyncAt,
        lastError,
        sessionsTracked,
        segmentsIngested,
        now,
      );

    const row = this.controlDb.prepare("SELECT * FROM sf_corpus_adapters WHERE adapter_id = ?").get(input.adapterId.trim())!;
    return this.mapAdapterStateRow(row);
  }

  listAdapterStates(): readonly CorpusAdapterStateRow[] {
    return this.controlDb
      .prepare("SELECT * FROM sf_corpus_adapters ORDER BY adapter_id ASC")
      .all()
      .map((r) => this.mapAdapterStateRow(r));
  }
}
