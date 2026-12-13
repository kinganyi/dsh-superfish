/**
 * M4 Storage Delegate — DecisionHub (Ready-Only Admissions + Append-Only Edits),
 * HumanSignalBus (`mem_outcome_signals` -> silent calibration/negative cases + attention decay),
 * and 3-Stage Lock-Free `sf_ai_tasks` Queue.
 */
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
import { contentHash } from "../domain/hashing.ts";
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
  }): DecisionProposalView {
    const proposalId = nextId("admission");
    const now = nowIso();
    const hash = contentHash(input.title, input.body);
    this.memoryDb
      .prepare(
        `INSERT INTO mem_admissions
         (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, gates_json,
          story_card_json, cold_start_flag, preflight_json, proposed_by, proposed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'proposed', 'brewing', '{}', '{}', 0, '{}', ?, ?)`,
      )
      .run(proposalId, input.scopeId.trim(), input.kind, input.title.trim(), input.body, hash, input.proposedBy, now);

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
    const writeRes = this.m3.writeMemory({
      scopeKind,
      scopeId,
      kind: String(row.kind) as "rule" | "lesson" | "procedure" | "preference",
      title: finalTitle,
      body: finalBody,
      sourceRefs: [{ kind: "admission", id: params.proposalId }],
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
    const corpusTotalSegments = Number(
      this.corpusDb.prepare("SELECT count(*) AS n FROM corpus_segment WHERE shadowed = 0").get()?.n ?? 0,
    );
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

  pullNextAnalysisBatch(params: {
    readonly groupKind: "vault_analysis" | "corpus_triage" | "corpus_distill";
    readonly batchSize?: number;
    readonly analystSessionUid?: string | null;
  }): {
    readonly batch: AnalysisBatchView;
    readonly items: ReadonlyArray<Record<string, unknown>>;
  } {
    const now = nowIso();
    // Recursion Guard: immediately flag the analyst session so its own dialogue NEVER re-enters corpus analysis!
    if (params.analystSessionUid && params.analystSessionUid.trim().length > 0) {
      const sid = params.analystSessionUid.trim();
      this.controlDb
        .prepare("UPDATE sf_sessions SET is_analyst = 1 WHERE session_uid = ? OR session_id = ?")
        .run(sid, sid);
    }

    const batchId = nextId("analysisBatch");
    const items: Array<Record<string, unknown>> = [];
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
        if (analyzedSet.has(docId)) continue;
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
      }
    } else if (params.groupKind === "corpus_triage") {
      const limit = Math.max(1, Math.min(200, Math.floor(params.batchSize ?? 50)));
      const analystHostIds = new Set(
        this.controlDb
          .prepare("SELECT session_id FROM sf_sessions WHERE is_analyst = 1")
          .all()
          .map((r) => String(r.session_id)),
      );
      const maxTriaged = Number(
        this.controlDb.prepare("SELECT COALESCE(MAX(segment_id), 0) AS mx FROM sf_corpus_triage").get()?.mx ?? 0,
      );
      const maxRunningEnd = Number(
        this.controlDb
          .prepare(
            "SELECT COALESCE(MAX(cursor_end), 0) AS mx FROM sf_analysis_batches WHERE group_kind = 'corpus_triage' AND status IN ('running', 'done')",
          )
          .get()?.mx ?? 0,
      );
      const afterId = Math.max(maxTriaged, maxRunningEnd);
      const rows = this.corpusDb
        .prepare(
          `SELECT id, host, session_id, role, occurred_at, text
           FROM corpus_segment
           WHERE shadowed = 0 AND id > ?
           ORDER BY id ASC LIMIT ?`,
        )
        .all(afterId, limit * 3);

      for (const r of rows) {
        const hostSid = String(r.session_id);
        if (analystHostIds.has(hostSid)) continue;
        const segId = Number(r.id);
        if (items.length === 0) cursorStart = segId;
        cursorEnd = segId;
        items.push({
          segmentId: segId,
          host: String(r.host),
          sessionId: hostSid,
          role: String(r.role),
          occurredAt: String(r.occurred_at),
          excerpt: String(r.text ?? "").slice(0, 500),
        });
        if (items.length >= limit) break;
      }
    } else {
      // Stage 2: Deep Distillation over high_value triaged segments (read-only on corpus.sqlite!)
      stage = 2;
      const limit = Math.max(1, Math.min(50, Math.floor(params.batchSize ?? 20)));
      const afterId = Number(
        this.controlDb
          .prepare(
            "SELECT COALESCE(MAX(cursor_end), 0) AS mx FROM sf_analysis_batches WHERE group_kind = 'corpus_distill' AND status IN ('running', 'done')",
          )
          .get()?.mx ?? 0,
      );
      const hvRows = this.controlDb
        .prepare(
          `SELECT segment_id, reason, bot_id FROM sf_corpus_triage
           WHERE verdict = 'high_value' AND segment_id > ?
           ORDER BY segment_id ASC LIMIT ?`,
        )
        .all(afterId, limit);
      if (hvRows.length > 0) {
        const segIds = hvRows.map((hv) => Number(hv.segment_id));
        const ph = segIds.map(() => "?").join(", ");
        const segRows = this.corpusDb
          .prepare(`SELECT id, host, session_id, role, occurred_at, text FROM corpus_segment WHERE id IN (${ph})`)
          .all(...segIds);
        const segMap = new Map<number, Record<string, unknown>>();
        for (const sr of segRows) {
          segMap.set(Number(sr.id), sr);
        }
        for (const hv of hvRows) {
          const segId = Number(hv.segment_id);
          const seg = segMap.get(segId);
          if (!seg) continue;
          if (items.length === 0) cursorStart = segId;
          cursorEnd = segId;
          items.push({
            segmentId: segId,
            host: String(seg.host),
            sessionId: String(seg.session_id),
            role: String(seg.role),
            occurredAt: String(seg.occurred_at),
            triageReason: String(hv.reason ?? ""),
            excerpt: String(seg.text ?? "").slice(0, 1200),
          });
        }
      }
    }

    const status = items.length > 0 ? "running" : "done";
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
        params.analystSessionUid ?? null,
        JSON.stringify(initialSummary),
        now,
        now,
      );

    const row = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId)!;
    return { batch: this.mapAnalysisBatch(row), items };
  }

  updateAnalysisBatchProgress(batchId: string, patch: AnalysisBatchProgressPatch): AnalysisBatchView | null {
    const existing = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId);
    if (!existing) return null;
    const now = nowIso();
    const prevSummary = parseJsonSafe<Record<string, unknown>>(existing.summary_json, {});

    let classificationsAdded = 0;
    let triageAdded = 0;
    let keptAdded = 0;
    let junkAdded = 0;
    let proposalsAdded = 0;

    if ((patch.classifications && patch.classifications.length > 0) || (patch.triageVerdicts && patch.triageVerdicts.length > 0)) {
      inImmediateTx(this.controlDb, () => {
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
          classificationsAdded += 1;
        }

        for (const t of patch.triageVerdicts ?? []) {
          if (!Number.isFinite(t.segmentId)) continue;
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
            .run(Math.floor(t.segmentId), batchId, verdict, (t.reason ?? "").trim(), t.botId ?? null, now);
          triageAdded += 1;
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
      classificationsSaved: prevClassSaved + classificationsAdded,
      triageSaved: prevTriageSaved + triageAdded,
      proposalsCreated: prevProposals + proposalsAdded,
    };

    this.controlDb
      .prepare(
        `UPDATE sf_analysis_batches
         SET kept_count = ?, junk_count = ?, proposals_created = ?, summary_json = ?, updated_at = ?
         WHERE batch_id = ?`,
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
    const existing = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId);
    if (!existing) return null;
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
         WHERE batch_id = ?`,
      )
      .run(JSON.stringify(nextSummary), now, batchId);
    const updated = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(batchId)!;
    return this.mapAnalysisBatch(updated);
  }

  reapStaleAnalysisBatches(activeBatchIds: ReadonlySet<string>, staleMs: number = 10 * 60_000): number {
    const safeStaleMs = Math.max(1_000, Math.floor(staleMs));
    const nowMs = Date.now();
    const rows = this.controlDb
      .prepare("SELECT batch_id, updated_at FROM sf_analysis_batches WHERE status = 'running'")
      .all();
    let reaped = 0;
    for (const r of rows) {
      const batchId = String(r.batch_id);
      if (activeBatchIds.has(batchId)) continue;
      const updatedMs = Date.parse(String(r.updated_at ?? ""));
      if (Number.isFinite(updatedMs) && nowMs - updatedMs < safeStaleMs) continue;
      this.failAnalysisBatch(batchId, "上次宿主退出时未完成，可重新拉取继续", undefined, "failed");
      reaped += 1;
    }
    return reaped;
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
    readonly proposals?: ReadonlyArray<{
      readonly scopeId: string;
      readonly kind: "rule" | "lesson" | "procedure" | "preference";
      readonly title: string;
      readonly body: string;
    }>;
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
    const now = nowIso();
    const prevSummary = parseJsonSafe<Record<string, unknown>>(existing.summary_json, {});
    const prevClassSaved = Number(prevSummary.classificationsSaved ?? 0);
    const prevTriageSaved = Number(prevSummary.triageSaved ?? 0);
    const prevKept = Number(existing.kept_count ?? 0);
    const prevJunk = Number(existing.junk_count ?? 0);
    const prevProposals = Number(existing.proposals_created ?? 0);
    const itemCount = Number(existing.item_count ?? 0);

    let classificationsSaved = 0;
    let triageSaved = 0;
    let keptCount = 0;
    let junkCount = 0;
    let proposalsCreated = 0;

    inImmediateTx(this.controlDb, () => {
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
        classificationsSaved += 1;
      }

      for (const t of params.triageVerdicts ?? []) {
        if (!Number.isFinite(t.segmentId)) continue;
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
          .run(Math.floor(t.segmentId), params.batchId, verdict, (t.reason ?? "").trim(), t.botId ?? null, now);
        triageSaved += 1;
      }
    });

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

    this.controlDb
      .prepare(
        `UPDATE sf_analysis_batches
         SET status = 'done', kept_count = ?, junk_count = ?, proposals_created = ?,
             summary_json = ?, updated_at = ?
         WHERE batch_id = ?`,
      )
      .run(
        totalKept,
        totalJunk,
        totalProposals,
        JSON.stringify(finalSummary),
        now,
        params.batchId,
      );

    const updated = this.controlDb.prepare("SELECT * FROM sf_analysis_batches WHERE batch_id = ?").get(params.batchId)!;
    return {
      ok: true,
      batch: this.mapAnalysisBatch(updated),
      classificationsSaved,
      triageSaved,
      proposalsCreated,
    };
  }
}
