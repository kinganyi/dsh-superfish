/**
 * M4 Storage Delegate — DecisionHub (Ready-Only Admissions + Append-Only Edits),
 * HumanSignalBus (`mem_outcome_signals` -> silent calibration/negative cases + attention decay),
 * and 3-Stage Lock-Free `sf_ai_tasks` Queue.
 */
import {
  formatCorpusPointer,
  type CorpusAccessLogView,
  type CorpusAdapterStateRow,
  type CorpusIngestTokenView,
  type CreatedCorpusIngestToken,
} from "../domain/corpus-v3.ts";
import {
  buildHumanStoryCard,
  classifyProposalRiskTier,
  distillEditPreference,
  localizeLegacyStoryCardScope,
  runBackgroundPreflight,
  type AnalysisBatchPhase,
  type AiTaskRowView,
  type AnalysisProposalInput,
  type AnalysisBatchView,
  type AnalysisGroupKind,
  type AnalysisOverviewView,
  type AdmissionDecisionState,
  type AiDelegationView,
  type DecisionProposalView,
  type EvolutionInboxView,
  type EvolutionSignalsPageView,
  type HumanSignalView,
  type MarkSessionAnalystResult,
  type PendingApprovalCardView,
  type PreflightCheckSummary,
  type ReplayCaseInput,
  type VaultCategoryVocabularyItem,
} from "../domain/decision-evolution.ts";
import {
  aggregateGateStatus,
  DEFAULT_SCOPE_QUOTA,
  evaluateSizeGate,
  evaluateStructureGate,
  type GateResult,
  type GatesResult,
} from "../domain/admission-gates.ts";
import { DETERMINISTIC_REPLAY_METHOD, matchCaseContract } from "../domain/function-admission.ts";
import type { AnalysisBatchReport, AnalysisProgressWrite } from "../domain/storage-port.ts";
import { contentHash } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { readCorpusTextSafe, redactMemoryFieldsForPersistence } from "../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import type { M3MemoryVaultStore } from "./m3-memory-vault-store.ts";
import { M5CorpusGovernanceStore } from "./m5-corpus-governance-store.ts";
import { loadAnalystSessionIds, parseJsonSafe, strOrNull } from "./store-helpers.ts";

export type { CorpusAdapterStateRow, MarkSessionAnalystResult };

export const DEFAULT_AI_TASK_STALE_LEASE_MS = 180_000;
/** C2: conflict code for an attempt-fenced AI task write-back that matched no row. */
export const AI_TASK_CLAIM_STALE_CODE = "AI_TASK_CLAIM_STALE" as const;
export interface AiTaskAttemptFenceResult {
  readonly applied: boolean;
  readonly code: typeof AI_TASK_CLAIM_STALE_CODE | null;
}
const ZOMBIE_ANALYSIS_BATCH_MS = 30 * 60_000;
const EXTERNAL_BOT_STALE_MIN_MS = 60 * 60_000;

/**
 * C2: attempt-fenced completion for callers that hold only the control DB handle (the AI task
 * worker's write-back path). Matches 0 rows when the task was re-queued/re-claimed (attempts
 * advanced) or is no longer running, so a stale slot cannot overwrite the new slot's state.
 */
export function completeAiTaskAtAttempt(
  db: SqlDatabase,
  taskId: string,
  actualUnits: number,
  result: Record<string, unknown>,
  expectedAttempts: number,
): AiTaskAttemptFenceResult {
  const now = nowIso();
  const res = db
    .prepare(
      `UPDATE sf_ai_tasks
       SET status = 'done', actual_units = ?, finished_at = ?, result_json = ?, updated_at = ?
       WHERE task_id = ? AND attempts = ? AND status = 'running'`,
    )
    .run(Math.max(0, Math.floor(actualUnits)), now, JSON.stringify(result), now, taskId, expectedAttempts);
  return Number(res.changes ?? 0) === 1
    ? { applied: true, code: null }
    : { applied: false, code: AI_TASK_CLAIM_STALE_CODE };
}

/**
 * C2: attempt-fenced parking (mirror of `parkAiTask` with `AND attempts = ? AND status =
 * 'running'`). A stale slot neither parks the new claim nor adds an `sf_ai_pending` diagnostic.
 */
export function parkAiTaskAtAttempt(
  db: SqlDatabase,
  taskId: string,
  reasonCode: string,
  detail: Record<string, unknown>,
  expectedAttempts: number,
): AiTaskAttemptFenceResult {
  const now = nowIso();
  return inImmediateTx(db, () => {
    const res = db
      .prepare(
        `UPDATE sf_ai_tasks
         SET status = 'parked', park_reason = ?, parked_at = ?, updated_at = ?
         WHERE task_id = ? AND attempts = ? AND status = 'running'`,
      )
      .run(reasonCode, now, now, taskId, expectedAttempts);
    if (Number(res.changes ?? 0) !== 1) return { applied: false, code: AI_TASK_CLAIM_STALE_CODE };
    db.prepare(
      `INSERT INTO sf_ai_pending (pending_id, task_id, kind, reason_code, detail_json, status, created_at)
       VALUES (?, ?, 'judge', ?, ?, 'open', ?)`,
    ).run(nextId("aiPending"), taskId, reasonCode, JSON.stringify(detail), now);
    return { applied: true, code: null };
  });
}

export class AnalysisBatchConflictError extends Error {
  readonly code = "ANALYSIS_BATCH_CONFLICT";
  readonly groupKind: AnalysisGroupKind;
  readonly activeBatchId: string;

  constructor(groupKind: AnalysisGroupKind, activeBatchId: string) {
    super(`ANALYSIS_BATCH_CONFLICT: 分析组「${groupKind}」已有运行中批次（${activeBatchId}），请等待完成或先中止后再拉取`);
    this.name = "AnalysisBatchConflictError";
    this.groupKind = groupKind;
    this.activeBatchId = activeBatchId;
  }
}

/**
 * ADR-4 runtime/evolution isolation: a project-bound session is a normal business session and may
 * never be silently marked `is_analyst=1` or pull an evolution batch. The error carries a stable
 * code so the engine/tool layers surface a typed refusal instead of a generic failure.
 */
export class AnalysisSessionIsolationError extends Error {
  readonly code = "ANALYSIS_SESSION_NOT_DEDICATED";

  constructor() {
    super(
      "ANALYSIS_SESSION_NOT_DEDICATED: 该会话已绑定项目/成员席位，属于普通业务会话，不能拉取分析批次或被标记为分析会话；请使用未绑定项目的专用分析会话",
    );
    this.name = "AnalysisSessionIsolationError";
  }
}

// Type-only compatibility exports. The domain owns the wire and persistence contracts.
export type { AiTaskRowView, AnalysisProposalInput, AnalysisProgressWrite as M4AnalysisBatchProgressPatch };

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
  private readonly corpusGov: M5CorpusGovernanceStore;

  constructor(deps: {
    readonly controlDb: SqlDatabase;
    readonly memoryDb: SqlDatabase;
    readonly corpusDb: SqlDatabase;
    readonly m3: M3MemoryVaultStore;
    readonly corpusGov?: M5CorpusGovernanceStore;
  }) {
    this.controlDb = deps.controlDb;
    this.memoryDb = deps.memoryDb;
    this.corpusDb = deps.corpusDb;
    this.m3 = deps.m3;
    this.corpusGov = deps.corpusGov ?? new M5CorpusGovernanceStore(deps.controlDb);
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
    if (bot) return "bot";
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
    const clean = scopeId.trim();
    if (clean.length === 0) return null;
    // v2.7 A1 — alias table FIRST (data-driven, see control/0008).
    // The legacy three-column equality below can never match a Chinese scope: `fn_role_ai_manju`
    // carries slug='ai-manju' / origin_role_key='ai-manju', never 'AI漫剧'. Before this, every miss
    // fell through to the caller's `ORDER BY created_at ASC LIMIT 1`, silently piling unrelated
    // domains' calibration cases onto whichever Function happened to be created first (measured:
    // 30 cases from 5 domains on one Function; the 36 「AI漫剧」 proposals never ran a single case).
    try {
      const byAlias = this.controlDb
        .prepare(
          `SELECT f.function_id, f.name
             FROM sf_function_scope_aliases a
             JOIN sf_functions f ON f.function_id = a.function_id
            WHERE a.alias = ?
            ORDER BY CASE a.origin WHEN 'manual' THEN 0 ELSE 1 END, a.created_at ASC
            LIMIT 1`,
        )
        .get(clean);
      if (byAlias) return { functionId: String(byAlias.function_id), name: String(byAlias.name) };
    } catch {
      // Pre-v8 database (control/0008 not applied yet): degrade to legacy matching instead of
      // failing the whole read path. The migrator upgrades to v8 on startup, so this is transient.
    }
    // Legacy exact match (ASCII slugs / role keys / raw ids) retained for backward compatibility.
    const r = this.controlDb
      .prepare("SELECT function_id, name FROM sf_functions WHERE slug = ? OR origin_role_key = ? OR function_id = ? LIMIT 1")
      .get(clean, clean, clean);
    return r ? { functionId: String(r.function_id), name: String(r.name) } : null;
  }

  /**
   * v2.9 — public read-only accessor over the SAME `findLinkedFunction` mapping (alias table first,
   * then legacy slug / origin_role_key / function_id equality). Used by the engine's automatic
   * `function_draft` trigger: a scope only ever links to a confirmed Function, never a guess.
   */
  findLinkedFunctionForScope(scopeId: string): { readonly functionId: string; readonly name: string } | null {
    return this.findLinkedFunction(scopeId);
  }

  /**
   * v2.9 — read-only task state for the automatic `function_draft` trigger: when was the last
   * function_draft task for this scope created (ANY status), and is one currently queued/running?
   */
  getFunctionDraftTaskState(scope: string): { readonly lastTaskAt: string | null; readonly activeTask: boolean } {
    const last = this.controlDb
      .prepare(
        "SELECT created_at FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(scope);
    const active = this.controlDb
      .prepare(
        "SELECT task_id FROM sf_ai_tasks WHERE kind = 'function_draft' AND scope = ? AND status IN ('queued', 'running') LIMIT 1",
      )
      .get(scope);
    return { lastTaskAt: last ? String(last.created_at) : null, activeTask: active !== undefined };
  }

  /**
   * v2.9 Y2 — per-function one-time watermark for the automatic `function_draft` trigger. Stored in
   * the existing `sf_meta` table (no migration): a Function with 29 legacy active cases must not
   * treat all of them as "new" the first time an auto-draft is considered.
   */
  getFunctionDraftWatermark(functionId: string): string | null {
    const row = this.controlDb
      .prepare("SELECT value FROM sf_meta WHERE key = ?")
      .get(`function_draft_auto_since:${functionId}`);
    return row ? String(row.value) : null;
  }

  setFunctionDraftWatermark(functionId: string, iso: string): void {
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT INTO sf_meta (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .run(`function_draft_auto_since:${functionId}`, iso, now);
  }

  private getCasesForScope(scopeId: string): {
    readonly fn: { readonly functionId: string; readonly name: string } | null;
    readonly cases: readonly ReplayCaseInput[];
  } {
    const fn = this.findLinkedFunction(scopeId);
    if (!fn) return { fn: null, cases: [] };
    const rows = this.controlDb
      .prepare(
        "SELECT case_id, kind, title, expected_behavior, avoid_behavior, input_json FROM sf_function_cases WHERE function_id = ? AND status = 'active'",
      )
      .all(fn.functionId);
    return {
      fn,
      cases: rows.map((r) => ({
        caseId: String(r.case_id),
        kind: String(r.kind),
        title: String(r.title),
        expectedBehavior: String(r.expected_behavior ?? ""),
        avoidBehavior: String(r.avoid_behavior ?? ""),
        // v2.7 A6: carry the captured input through instead of discarding it at this boundary.
        // It is intentionally not scored by the replay matcher (see ReplayCaseInput.input docs).
        input: parseJsonSafe<Record<string, unknown>>(r.input_json, {}),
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
      tags: parseJsonSafe<string[]>(r.tags_json, []),
      supersedesEntryId: strOrNull(r.supersedes_entry_id),
      proposedBy: String(r.proposed_by),
      proposedAt: String(r.proposed_at),
      decidedBy: strOrNull(r.decided_by),
      decidedAt: strOrNull(r.decided_at),
      admissionNote: strOrNull(r.admission_note),
      aiDelegation: parseJsonSafe<AiDelegationView | null>(r.ai_delegation_json, null),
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
    readonly tags?: readonly string[];
    readonly sourceRefs?: readonly unknown[];
    readonly supersedesEntryId?: string | null;
  }): DecisionProposalView {
    const proposalId = nextId("admission");
    const now = nowIso();
    const hash = contentHash(input.title, input.body);
    const sourceRefsJson = JSON.stringify(input.sourceRefs ?? []);
    const tagsJson = JSON.stringify(
      (input.tags ?? [])
        .map((t) => String(t).trim())
        .filter(Boolean),
    );
    const supersedesEntryId =
      typeof input.supersedesEntryId === "string" && input.supersedesEntryId.trim().length > 0
        ? input.supersedesEntryId.trim()
        : null;
    this.memoryDb
      .prepare(
        `INSERT INTO mem_admissions
         (proposal_id, scope_id, kind, title, body, content_hash, status, ready_state, gates_json,
          story_card_json, cold_start_flag, preflight_json, source_refs_json, tags_json, supersedes_entry_id,
          proposed_by, proposed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'proposed', 'brewing', '{}', '{}', 0, '{}', ?, ?, ?, ?, ?)`,
      )
      .run(
        proposalId,
        input.scopeId.trim(),
        input.kind,
        input.title.trim(),
        input.body,
        hash,
        sourceRefsJson,
        tagsJson,
        supersedesEntryId,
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

    // v2.9 §2.5 — server-computed four-gate snapshot (`gates_json`). This does not replace the
    // existing ready policy except that structure/size hard failures always block readiness.
    const structureGate = evaluateStructureGate({ kind: String(row.kind), title, body });
    const sizeGate = evaluateSizeGate({
      kind: String(row.kind),
      body,
      usedInScope: existingEntries.length,
      scopeQuota: DEFAULT_SCOPE_QUOTA,
    });
    const replayMatch = matchCaseContract({
      title,
      body,
      cases: cases.map((c) => ({
        caseId: c.caseId,
        kind: c.kind,
        title: c.title,
        expectedBehavior: c.expectedBehavior,
        avoidBehavior: c.avoidBehavior,
      })),
    });
    let replayGate: GateResult;
    if (replayMatch.total === 0) {
      replayGate = {
        status: "not_run",
        detail: "无 active 验收案例（记忆预检冷启动，不计通过）",
        method: DETERMINISTIC_REPLAY_METHOD,
      };
    } else if (replayMatch.failed > 0) {
      replayGate = {
        status: "fail",
        detail: `未通过反例契约：${replayMatch.failedTitles.join("、")}`,
        method: DETERMINISTIC_REPLAY_METHOD,
      };
    } else if (replayMatch.unverified > 0) {
      replayGate = {
        status: "not_run",
        detail: `确定性文本契约预检：命中 ${replayMatch.passed}/${replayMatch.total}，${replayMatch.unverified} 条正向未验证`,
        method: DETERMINISTIC_REPLAY_METHOD,
      };
    } else {
      replayGate = {
        status: "pass",
        detail: `确定性文本契约预检：${replayMatch.passed}/${replayMatch.total} 条命中`,
        command: "memory_preflight_text_contract",
        exit_code: 0,
        method: DETERMINISTIC_REPLAY_METHOD,
      };
    }
    const noRegressionGate: GateResult = {
      status: "not_run",
      detail: "记忆准入不适用函数执行基线",
    };
    const gates: GatesResult = {
      structure: structureGate,
      size: sizeGate,
      replay: replayGate,
      no_regression: noRegressionGate,
      overall: aggregateGateStatus([structureGate, sizeGate, replayGate, noRegressionGate]),
    };
    const hardGateReasons: string[] = [];
    if (structureGate.status === "fail") {
      hardGateReasons.push(structureGate.detail ?? "记忆结构检查未通过");
    }
    if (sizeGate.status === "fail") {
      hardGateReasons.push(sizeGate.detail ?? "记忆体量检查未通过");
    }
    if (hardGateReasons.length > 0) {
      preflight = {
        ...preflight,
        passed: false,
        blockingReason: hardGateReasons.join("；"),
      };
      nextReadyState = "brewing";
    }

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
         SET ready_state = ?, preflight_json = ?, story_card_json = ?, cold_start_flag = ?, gates_json = ?
         WHERE proposal_id = ?`,
      )
      .run(
        nextReadyState,
        JSON.stringify(preflight),
        JSON.stringify(storyCard),
        preflight.coldStart ? 1 : 0,
        JSON.stringify(gates),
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

  /**
   * Narrow read-only admission state used by host projections (desktop presence).
   * Single primary-key SELECT on the existing memory connection; never writes or opens another DB.
   */
  getAdmissionDecisionState(proposalId: string): AdmissionDecisionState | null {
    const row = this.memoryDb
      .prepare("SELECT status, ready_state FROM mem_admissions WHERE proposal_id = ?")
      .get(proposalId);
    if (!row) return null;
    return {
      status: String(row.status) as AdmissionDecisionState["status"],
      readyState: String(row.ready_state ?? "brewing") as AdmissionDecisionState["readyState"],
    };
  }

  /**
   * v2.7 B1 — proposals that just became `ready` for one proposer.
   *
   * `reportAnalysisBatch` creates proposals deep inside the storage layer, so the engine has no
   * handle on them to emit a ready effect. This narrow read lets the engine ask "which of the
   * proposals this batch just created are actually ready?" and emit one `notify_proposal_ready`
   * effect each, which is what makes the L1 ready card / `sf_attention` fallback fire for
   * background analysis too (not only for direct `proposeEvolutionItem` calls).
   */
  listReadyProposalsByProposer(proposedBy: string, limit: number = 50): readonly DecisionProposalView[] {
    const clean = typeof proposedBy === "string" ? proposedBy.trim() : "";
    if (!clean) return [];
    const capped = Math.max(1, Math.min(100, Math.floor(limit)));
    return this.memoryDb
      .prepare(
        `SELECT * FROM mem_admissions
         WHERE proposed_by = ? AND status = 'proposed' AND ready_state = 'ready'
         ORDER BY proposed_at DESC, rowid DESC LIMIT ?`,
      )
      .all(clean, capped)
      .map((r) => this.mapProposalRow(r));
  }

  getEvolutionInbox(): EvolutionInboxView {
    // v2.9: settle any pending AI delegation whose background task has already left queued/running.
    this.reconcilePendingAiDelegations();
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
      .map((s) => this.mapHumanSignalRow(s));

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
      // Owner decision (2026-12-16): both counters are the cumulative distilled total, never the
      // raw row count nor the 20-row preview window.
      signalsTotal: signalsDistilled,
      signalsTotalDistilled: signalsDistilled,
      analysisOverview: this.getAnalysisOverview(),
      maxReadyPerScope: this.getMaxReadyPerScope(),
    };
  }

  private mapHumanSignalRow(s: Record<string, unknown>): HumanSignalView {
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
  }

  /**
   * Page over cumulative distilled signals only. `total` uses the same predicate as the tab
   * counter (`distilled_status='distilled'`); raw / pending / skipped rows are never returned.
   * Deterministic order: newest first, with `rowid ASC` as the same-millisecond tie-breaker.
   */
  listDistilledSignals(params?: { readonly limit?: number; readonly offset?: number }): EvolutionSignalsPageView {
    const rawLimit = params?.limit;
    const rawOffset = params?.offset;
    const limit = typeof rawLimit === "number" && Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(100, Math.floor(rawLimit)))
      : 50;
    const offset = typeof rawOffset === "number" && Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
    const total = Number(
      this.memoryDb.prepare("SELECT count(*) AS n FROM mem_outcome_signals WHERE distilled_status = 'distilled'").get()?.n ?? 0,
    );
    const rows = this.memoryDb
      .prepare(
        `SELECT * FROM mem_outcome_signals
         WHERE distilled_status = 'distilled'
         ORDER BY created_at DESC, rowid ASC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset);
    const items = rows.map((s) => this.mapHumanSignalRow(s));
    return { items, total, limit, offset, hasMore: offset + items.length < total };
  }

  // ── Adopt / Edit-then-Adopt + HumanSignalBus Silent Distillation ──────────

  /**
   * Resolve the calibration bucket for a scope.
   *
   * v2.7 A1: returns `null` when the scope has no confirmed Function. Callers MUST skip the case in
   * that situation rather than attach it to some Function. The previous implementation did
   * `ORDER BY created_at ASC LIMIT 1`, which is exactly how 30 cases from 5 unrelated domains ended
   * up on `fn_role_ai_manju`. "Unknown" has to stay unknown — swapping one wrong bucket for another
   * would not fix the pollution, it would only move it.
   *
   * v2.7 C3: the bootstrap row below is created as `draft`, never `published` (docs/01 拍板 5).
   */
  private ensureCalibrationFunction(scopeId: string): string | null {
    const existing = this.findLinkedFunction(scopeId);
    if (existing) return existing.functionId;
    // No confirmed mapping. Bootstrap a bucket ONLY when the DB holds zero Functions, so a fresh
    // install still has somewhere to put signals; otherwise return null and let the caller skip.
    const anyFn = this.controlDb.prepare("SELECT function_id FROM sf_functions LIMIT 1").get();
    if (anyFn) return null;
    // Bootstrap a general calibration bucket if DB has 0 functions.
    //
    // v2.7 C3 hard rule (docs/01 拍板 5「BOT 是提案人不是签字人」):
    // this bucket MUST be created as `draft`, never `published`. Publishing is a human-gated
    // action (`publishFunctionRevision` requires humanApprovalVerified) — a background signal
    // distillation path has no authority to bring a Function live. Before v2.7 this row was
    // inserted as `published`, i.e. an AI-adjacent code path auto-published a Function.
    const fnId = "fn_general_calibration";
    const now = nowIso();
    this.controlDb
      .prepare(
        `INSERT OR IGNORE INTO sf_functions
         (function_id, slug, name, summary, level, status, revision, created_at, updated_at)
         VALUES (?, 'general-calibration', '通用协作偏好校准', '沉淀用户在日常审批中反馈的通用偏好与反例', 'L1', 'draft', 1, ?, ?)`,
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
      // v2.7 A1: an unmapped scope yields `null` and NO case is created. The signal row is still
      // written below — it simply carries no calibration case, instead of polluting a Function that
      // has nothing to do with this domain.
      if (fnId !== null) {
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
    /** v2.9: optional owner "录入说明"; appended to the published memory body as “录入说明：…”. */
    readonly admissionNote?: string;
    /** v2.9: actual authoring actor kind (human by default; worker for owner-authorized AI delegation). */
    readonly actorKind?: "human" | "worker" | "bot" | "system";
  }): {
    readonly ok: true;
    readonly proposal: DecisionProposalView;
    readonly publishedEntryId: string;
    readonly wasEdited: boolean;
    readonly signalId: string;
    readonly distilledCaseId: string | null;
    readonly redactedCount?: number;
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
    // v2.7 C4 hard rule (docs/01 拍板 1「熟件呈批」+「诚实冷启动」):
    // only a `ready` proposal may be adopted. `brewing` = preflight still running or this scope has
    // hit its ready-rate limit; `snoozed` = deliberately deferred by the owner. Before v2.7 this path
    // checked `status` alone, so L1 (`l1-action-cards`) and L2 (`POST /evolution/proposals/:id/adopt`)
    // could both publish a half-baked proposal the moment it existed — the UI only printed a hint.
    // Rejection (`rejectProposal`) intentionally keeps NO ready gate: a human may veto anything.
    const readyState = String(row.ready_state ?? "brewing");
    if (readyState !== "ready") {
      return {
        ok: false,
        code: "PROPOSAL_NOT_READY",
        message:
          `Proposal is not ready for adoption (ready_state=${readyState}); only ready proposals `
          + "can be adopted. Wait for preflight to settle, or re-run preflight first.",
      };
    }

    const origTitle = String(row.title);
    const origBody = String(row.body);
    const admissionTagsRaw = parseJsonSafe<string[]>(row.tags_json, []);
    const rawFinalTitle = params.editedTitle !== undefined && params.editedTitle.trim().length > 0 ? params.editedTitle.trim() : origTitle;
    const baseBody = params.editedBody !== undefined && params.editedBody.trim().length > 0 ? params.editedBody : origBody;
    const rawAdmissionNote = typeof params.admissionNote === "string" ? params.admissionNote.trim() : "";
    const rawFinalBody = rawAdmissionNote.length > 0 ? `${baseBody}\n\n录入说明：${rawAdmissionNote}` : baseBody;
    const wasEdited = rawFinalTitle !== origTitle || rawFinalBody !== origBody;
    // P0-08 R3: adoptProposal bypasses engine.writeMemory and writes mem_entries directly.
    // Redact the final title/body (incl. admissionNote) and tags right before the insert so a
    // historical ready proposal or an edited body / admission note can never leak plaintext.
    const finalRedacted = redactMemoryFieldsForPersistence({
      title: rawFinalTitle,
      body: rawFinalBody,
      tags: admissionTagsRaw,
    });
    const finalTitle = finalRedacted.title;
    const finalBody = finalRedacted.body;
    const admissionTags = finalRedacted.tags ?? admissionTagsRaw;
    const admissionNote = redactMemoryFieldsForPersistence({ body: rawAdmissionNote }).body;
    const redactedCount = finalRedacted.redactedCount;
    const finalHash = contentHash(finalTitle, finalBody);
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
    let scopeKind = this.resolveMemoryScopeKind(scopeId);
    const admissionSourceRefs = parseJsonSafe<unknown[]>(row.source_refs_json, []);
    const admissionSupersedesId = strOrNull(row.supersedes_entry_id);
    if (admissionSupersedesId) {
      const targetRow = this.memoryDb
        .prepare("SELECT scope_kind, scope_id FROM mem_entries WHERE entry_id = ? LIMIT 1")
        .get(admissionSupersedesId);
      if (targetRow && String(targetRow.scope_id) === scopeId) {
        scopeKind = String(targetRow.scope_kind) as "project" | "role" | "bot" | "session";
      }
    }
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
      tags: admissionTags,
      sourceRefs: mergedSourceRefs,
      supersedesEntryId: admissionSupersedesId,
      aiVisible: true,
      createdByKind: params.actorKind ?? "human",
      createdById: params.actorId,
      origin: (params.actorKind ?? "human") === "human" ? "human" : "bot",
    });
    if (!writeRes.ok) return writeRes;

    // Preserve original proposal title/body/content_hash on `mem_admissions` (append-only audit invariant);
    // edited wording lives in `mem_admission_edits` (`adopted_edit_id`) and published `mem_entries`!
    this.memoryDb
      .prepare(
        `UPDATE mem_admissions
         SET status = 'published', ready_state = 'decided',
             adopted_edit_id = COALESCE(?, adopted_edit_id),
             admission_note = COALESCE(?, admission_note),
             decided_by = ?, decided_at = ?, published_entry_id = ?
         WHERE proposal_id = ?`,
      )
      .run(adoptedEditId, admissionNote.length > 0 ? admissionNote : null, params.actorId, now, writeRes.entry.entryId, params.proposalId);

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
      redactedCount,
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
        blockingReason: "已由你暂缓处理（已收起至后台稍后处理区，随时可点「恢复处理」重新开启）",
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
      // C2: the claim generation this lease belongs to. The worker passes it back as
      // `expectedAttempts` so a stale slot's late write-back cannot overwrite a newer claim.
      attempts: Number(r.attempts ?? 0),
    } as AiTaskRowView & { readonly attempts: number };
  }

  setAdmissionAiDelegation(proposalId: string, delegation: AiDelegationView | null): boolean {
    const res = this.memoryDb
      .prepare("UPDATE mem_admissions SET ai_delegation_json = ? WHERE proposal_id = ?")
      .run(delegation ? JSON.stringify(delegation) : null, proposalId);
    return Number(res.changes ?? 0) > 0;
  }

  getAiTask(taskId: string): AiTaskRowView | null {
    const row = this.controlDb.prepare("SELECT * FROM sf_ai_tasks WHERE task_id = ?").get(taskId);
    return row ? this.mapAiTask(row) : null;
  }

  /**
   * Pending AI delegations whose task is no longer queued/running (parked, expired, failed, missing)
   * are marked `failed` so the review pane never stays locked on “AI 判断中…” forever.
   */
  reconcilePendingAiDelegations(): void {
    const rows = this.memoryDb
      .prepare("SELECT proposal_id, ai_delegation_json FROM mem_admissions WHERE status = 'proposed' AND ai_delegation_json IS NOT NULL")
      .all();
    for (const row of rows) {
      const delegation = parseJsonSafe<AiDelegationView | null>(row.ai_delegation_json, null);
      if (!delegation || delegation.status !== "pending") continue;
      const task = this.controlDb.prepare("SELECT status, park_reason FROM sf_ai_tasks WHERE task_id = ?").get(delegation.taskId);
      const taskStatus = task ? String(task.status) : "missing";
      if (taskStatus === "queued" || taskStatus === "running") continue;
      const reason = task?.park_reason ? `:${String(task.park_reason)}` : "";
      const failed: AiDelegationView = {
        ...delegation,
        status: "failed",
        error: `ai_task_${taskStatus}${reason}`,
        decidedAt: nowIso(),
      };
      this.memoryDb
        .prepare("UPDATE mem_admissions SET ai_delegation_json = ? WHERE proposal_id = ?")
        .run(JSON.stringify(failed), String(row.proposal_id));
    }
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
  leaseNextAiTask(options?: { readonly staleLeaseMs?: number; readonly maxSameScopeConsecutive?: number }): {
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

      const maxSameRaw = options?.maxSameScopeConsecutive;
      const maxSame =
        typeof maxSameRaw === "number" && Number.isFinite(maxSameRaw)
          ? Math.max(0, Math.floor(maxSameRaw))
          : 3;
      let next: Record<string, unknown> | undefined;
      let fairPrevScope: string | null = null;
      let fairPrevRunLen = 0;
      if (maxSame <= 0) {
        // maxSameScopeConsecutive <= 0：严格回退原始 created_at 全序 FIFO（不附加 tie 改写，不读写公平游标）。
        next = this.controlDb
          .prepare("SELECT * FROM sf_ai_tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1")
          .get() as Record<string, unknown> | undefined;
      } else {
        // IN-2026-12-28 Q7 方案二（盲审 O-2/Y-1/Y-2 根治版）：按 scope 轮转，同 scope 连续上限 maxSame（默认 3）。
        // 游标持久化在 sf_settings_kv，与租约/泊车更新同处一个 BEGIN IMMEDIATE 事务内原子提交，跨线程/重启一致，零迁移。
        // 语义：runLen < maxSame 且 lastScope 仍有排队任务时优先续取 lastScope；达到上限后切到紧接 lastScope 之后的下一个
        // 有排队任务的 scope；只剩单一 scope 时不排除它，绝不卡死。同 scope 内按 created_at ASC, rowid ASC 保持插入序 FIFO。
        const scopeRows = this.controlDb
          .prepare("SELECT scope, MIN(created_at) AS min_created FROM sf_ai_tasks WHERE status = 'queued' GROUP BY scope")
          .all() as Array<Record<string, unknown>>;
        if (scopeRows.length === 0) return { leased: null, reclaimedExpiredCount };
        const ordered = scopeRows
          .map((r) => ({ scope: String(r.scope), minCreated: String(r.min_created ?? "") }))
          .sort((a, b) => (a.minCreated !== b.minCreated
            ? (a.minCreated < b.minCreated ? -1 : 1)
            : (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0)));
        const curRow = this.controlDb
          .prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'ai_task_queue_fair_cursor'")
          .get() as { value_json?: unknown } | undefined;
        const parsed = parseJsonSafe<{ lastScope?: unknown; runLen?: unknown }>(curRow?.value_json, {});
        const lastScope = typeof parsed.lastScope === "string" && parsed.lastScope.length > 0 ? parsed.lastScope : null;
        const runLen =
          typeof parsed.runLen === "number" && Number.isFinite(parsed.runLen)
            ? Math.max(0, Math.floor(parsed.runLen))
            : 0;
        fairPrevScope = lastScope;
        fairPrevRunLen = runLen;
        const lastIdx = lastScope !== null ? ordered.findIndex((s) => s.scope === lastScope) : -1;
        // 紧接 lastScope 之后的环形顺序（排除 lastScope 自身）；lastIdx=-1（首次或 lastScope 已无排队任务）时从最早 scope 起。
        const othersInOrder = ordered
          .map((s, idx) => ({
            scope: s.scope,
            dist: lastIdx === -1 ? idx : (idx - lastIdx - 1 + ordered.length) % ordered.length,
          }))
          .filter((s) => s.scope !== lastScope)
          .sort((a, b) => a.dist - b.dist)
          .map((s) => s.scope);
        const chosenScope =
          lastIdx >= 0 && lastScope !== null && runLen < maxSame
            ? lastScope
            : (othersInOrder[0] ?? ordered[0]!.scope);
        next = this.controlDb
          .prepare("SELECT * FROM sf_ai_tasks WHERE status = 'queued' AND scope = ? ORDER BY created_at ASC, rowid ASC LIMIT 1")
          .get(chosenScope) as Record<string, unknown> | undefined;
      }
      if (!next) return { leased: null, reclaimedExpiredCount };

      const taskId = String(next.task_id);
      const scope = String(next.scope);
      const estimate = Number(next.estimate_units);
      // 游标推进函数：租约成功与预算泊车两条支路统一调用（O-2 根治：被泊车的 scope 同样消耗本轮连续名额，
      // 防止超预算任务的 scope 在游标不动的情况下连续占位、推迟有预算的其它 scope）。
      const advanceFairCursor = (): void => {
        if (maxSame > 0) {
          const nextRunLen = fairPrevScope === scope ? fairPrevRunLen + 1 : 1;
          this.controlDb
            .prepare(
              `INSERT OR REPLACE INTO sf_settings_kv (key, value_json, updated_at, updated_by)
               VALUES ('ai_task_queue_fair_cursor', ?, ?, 'leaseNextAiTask')`,
            )
            .run(JSON.stringify({ lastScope: scope, runLen: nextRunLen }), now);
        }
      };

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
        // v2.7 B3: budget parking must leave the same `sf_ai_pending` diagnostic row as the worker's
        // fail-closed parking path, otherwise the recovery executor has nothing to settle and the
        // "why is this task parked" question is unanswerable after a restart.
        this.controlDb
          .prepare(
            `INSERT INTO sf_ai_pending (pending_id, task_id, kind, reason_code, detail_json, status, created_at)
             VALUES (?, ?, 'judge', 'budget_exhausted', ?, 'open', ?)`,
          )
          .run(
            nextId("aiPending"),
            taskId,
            JSON.stringify({ inFlight, estimate, limitUnits }),
            now,
          );
        advanceFairCursor();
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
      advanceFairCursor();
      return { leased: this.mapAiTask(row), reclaimedExpiredCount };
    });
  }

  /**
   * Stage 3a (sync short tx): settles completed task.
   * C2: when `expectedAttempts` is given the UPDATE is attempt-fenced (`AND attempts = ? AND
   * status = 'running'`); a stale/foreign claim matches 0 rows and returns `{ applied: false,
   * code: 'AI_TASK_CLAIM_STALE' }` without touching the newer claim's row. Omitting it keeps the
   * original unconditional behavior for legacy callers/tests.
   */
  completeAiTask(
    taskId: string,
    actualUnits: number,
    result: Record<string, unknown>,
    expectedAttempts?: number,
  ): AiTaskAttemptFenceResult {
    const now = nowIso();
    if (expectedAttempts === undefined) {
      const res = this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'done', actual_units = ?, finished_at = ?, result_json = ?, updated_at = ?
           WHERE task_id = ?`,
        )
        .run(Math.max(0, Math.floor(actualUnits)), now, JSON.stringify(result), now, taskId);
      return Number(res.changes ?? 0) > 0
        ? { applied: true, code: null }
        : { applied: false, code: null };
    }
    return completeAiTaskAtAttempt(this.controlDb, taskId, actualUnits, result, expectedAttempts);
  }

  /**
   * Stage 3b (sync short tx): fail-closed parking + pending diagnostic record.
   * C2: `expectedAttempts` adds the same attempt fence; only an applied UPDATE writes the
   * `sf_ai_pending` diagnostic row (a stale slot must not add a diagnostic to the new slot's task).
   */
  parkAiTask(
    taskId: string,
    reasonCode: string,
    detail: Record<string, unknown>,
    expectedAttempts?: number,
  ): AiTaskAttemptFenceResult {
    const now = nowIso();
    return inImmediateTx(this.controlDb, () => {
      if (expectedAttempts === undefined) {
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
        return { applied: true, code: null } as AiTaskAttemptFenceResult;
      }
      const res = this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'parked', park_reason = ?, parked_at = ?, updated_at = ?
           WHERE task_id = ? AND attempts = ? AND status = 'running'`,
        )
        .run(reasonCode, now, now, taskId, expectedAttempts);
      if (Number(res.changes ?? 0) !== 1) return { applied: false, code: AI_TASK_CLAIM_STALE_CODE };
      this.controlDb
        .prepare(
          `INSERT INTO sf_ai_pending (pending_id, task_id, kind, reason_code, detail_json, status, created_at)
           VALUES (?, ?, 'judge', ?, ?, 'open', ?)`,
        )
        .run(nextId("aiPending"), taskId, reasonCode, JSON.stringify(detail), now);
      return { applied: true, code: null };
    });
  }

  private closeAiPendingRows(
    taskId: string,
    resolvedBy: string,
    resolvedAt: string,
    resolution: string,
  ): number {
    const info = this.controlDb
      .prepare(
        `UPDATE sf_ai_pending
         SET status = 'resolved', resolved_at = ?, resolved_by = ?, resolution = ?
         WHERE task_id = ? AND status = 'open'`,
      )
      .run(resolvedAt, resolvedBy, resolution, taskId);
    return Number(info.changes ?? 0);
  }

  /**
   * v2.7 B3 — the missing `parked` recovery executor.
   *
   * Before this, `parkAiTask` could only ever write `status = 'parked'`; nothing in the repo ever
   * moved a parked task back to `queued`, and nothing ever wrote `resolved_by` / `resolved_at` /
   * `resolution` even though `control/0001` shipped those columns (`resolution` CHECK enum:
   * `'unparked' | 'retried' | 'expired'`) plus the matching `sf_ai_pending` resolution columns.
   * Recovery is deliberately explicit (owner-driven) rather than automatic: re-running a task the
   * worker parked for quota/timeout is a human decision, so this API never requeues by itself.
   *
   * `requeue` maps to the schema's `'unparked'` (the enum does NOT contain `'requeued'`) and the
   * schema *requires* a non-empty `resolution_note` for that value, hence the default note.
   * `dismiss` maps to `'expired'` and sets `finished_at`, as the table CHECK demands.
   */
  resolveParkedAiTask(
    taskId: string,
    action: "requeue" | "dismiss",
    resolvedBy: string,
    note?: string,
  ):
    | {
        readonly ok: true;
        readonly task: AiTaskRowView;
        readonly action: "requeue" | "dismiss";
        readonly resolution: "unparked" | "expired";
        readonly resolvedAt: string;
        readonly pendingClosed: number;
      }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const cleanId = typeof taskId === "string" ? taskId.trim() : "";
    if (!cleanId) return { ok: false, code: "TASK_NOT_FOUND", message: "任务 ID 不能为空" };
    const actor = typeof resolvedBy === "string" && resolvedBy.trim().length > 0 ? resolvedBy.trim() : "owner";
    const noteText = typeof note === "string" ? note.trim() : "";
    if (action !== "requeue" && action !== "dismiss") {
      return { ok: false, code: "INVALID_UNPARK_ACTION", message: `不支持的任务恢复动作：${String(action)}` };
    }

    return inImmediateTx(this.controlDb, () => {
      const row = this.controlDb.prepare("SELECT status FROM sf_ai_tasks WHERE task_id = ?").get(cleanId);
      if (!row) {
        return { ok: false as const, code: "TASK_NOT_FOUND", message: `未找到 AI 任务：${cleanId}` };
      }
      if (String(row.status) !== "parked") {
        return {
          ok: false as const,
          code: "TASK_NOT_PARKED",
          message: `只有 parked 状态的任务可以恢复（当前 status=${String(row.status)}）`,
        };
      }

      const now = nowIso();
      if (action === "requeue") {
        const resolutionNote = noteText || "人工恢复：重新排队等待执行";
        this.controlDb
          .prepare(
            `UPDATE sf_ai_tasks
             SET status = 'queued', park_reason = NULL, parked_at = NULL, started_at = NULL,
                 finished_at = NULL, resolved_by = ?, resolved_at = ?, resolution = 'unparked',
                 resolution_note = ?, updated_at = ?
             WHERE task_id = ? AND status = 'parked'`,
          )
          .run(actor, now, resolutionNote, now, cleanId);
        const pendingClosed = this.closeAiPendingRows(cleanId, actor, now, "unparked");
        return {
          ok: true as const,
          task: this.getAiTask(cleanId)!,
          action,
          resolution: "unparked" as const,
          resolvedAt: now,
          pendingClosed,
        };
      }

      const resolutionNote = noteText || "人工放弃：任务不再执行";
      this.controlDb
        .prepare(
          `UPDATE sf_ai_tasks
           SET status = 'expired', finished_at = ?, resolved_by = ?, resolved_at = ?,
               resolution = 'expired', resolution_note = ?, updated_at = ?
           WHERE task_id = ? AND status = 'parked'`,
        )
        .run(now, actor, now, resolutionNote, now, cleanId);
      const pendingClosed = this.closeAiPendingRows(cleanId, actor, now, "expired");
      return {
        ok: true as const,
        task: this.getAiTask(cleanId)!,
        action,
        resolution: "expired" as const,
        resolvedAt: now,
        pendingClosed,
      };
    });
  }

  // ── High-Risk Approvals ───────────────────────────────────────────────────
  //
  // v2.7 C6: `recordUnmountFeedbackSignal` was DELETED (PM ruling, do not re-add).
  //
  // Unmounting a Function from a BOT is frequently a re-assignment (調岗 / 重新分工) rather than a
  // rejection of that Function, so auto-writing a negative example would pollute the Function's
  // score with a signal it never earned. The two were deliberately decoupled before; the dead method
  // only created a risk of someone "helpfully" wiring it back in. Unmount now records NO signal.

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

  getVaultCategoryVocabulary(limit: number = 30): readonly VaultCategoryVocabularyItem[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.controlDb
      .prepare(
        `SELECT trim(category) AS category, count(*) AS cnt
         FROM sf_vault_doc_meta
         WHERE length(trim(category)) > 0
         GROUP BY trim(category)
         ORDER BY cnt DESC, category ASC
         LIMIT ?`,
      )
      .all(clamped)
      .map((r) => ({
        category: String(r.category),
        count: Number(r.cnt ?? 0),
      }));
  }

  getAnalysisOverview(): AnalysisOverviewView {
    const vaultTotalDocs = Number(this.memoryDb.prepare("SELECT count(*) AS n FROM vault_doc").get()?.n ?? 0);
    const vaultAnalyzedDocs = Number(this.controlDb.prepare("SELECT count(*) AS n FROM sf_vault_doc_meta").get()?.n ?? 0);
    let corpusTotalSegments = 0;
    try {
      // v2.6 coverage-only subtraction rewrite (audit "改写 1") kept intact for performance:
      //     (all dialogue segments) - (dialogue segments owned by excluded sessions)
      // is answered from covering partial indexes (`ix_cseg_dialogue_id`,
      // `ix_cseg_dialogue_host_sess`) without a random lookup per dialogue row (the naive
      // JOIN over 133,439 rows measured 3,523 ms E2E / 8,913 ms cold).
      //
      // v2.8 会话身份分级：被减集合同时覆盖 analyst 会话与子代理会话
      // （`is_analyst=1 OR origin='subagent' OR delegation_depth>0`）。JOIN 由稀疏的
      // `corpus_session` 驱动（生产约 2k 行），每段只可能命中一行（PK host+session_id），
      // 因此与「LEFT JOIN 后 WHERE 排除」的语义完全等价（含缺 session 行的孤儿段：
      // 它们既不在总数里被错误排除，也不在被减集合里出现）。
      const overviewRow = this.corpusDb
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM corpus_segment WHERE record_kind = 'dialogue' AND shadowed = 0)
             - COALESCE(
                 (SELECT COUNT(*)
                  FROM corpus_session s
                  JOIN corpus_segment c
                    ON c.host = s.host AND c.session_id = s.session_id
                   AND c.record_kind = 'dialogue' AND c.shadowed = 0
                  WHERE COALESCE(s.is_analyst, 0) = 1
                     OR COALESCE(s.origin, 'main') = 'subagent'
                     OR COALESCE(s.delegation_depth, 0) <> 0),
                 0) AS n`,
        )
        .get();
      corpusTotalSegments = Math.max(0, Number(overviewRow?.n ?? 0));
    } catch {
      // Fallback: same main-session-only predicate (subagents + analyst excluded).
      corpusTotalSegments = Number(
        this.corpusDb
          .prepare(
            `SELECT count(*) AS n
               FROM corpus_segment c
               LEFT JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
              WHERE c.shadowed = 0
                AND COALESCE(s.is_analyst, 0) = 0
                AND COALESCE(s.origin, 'main') <> 'subagent'
                AND COALESCE(s.delegation_depth, 0) = 0`,
          )
          .get()?.n ?? 0,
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

  /** Exact count of unfinished batches across the whole table (not the 12-row display window). */
  countActiveAnalysisBatches(): number {
    return Number(
      this.controlDb
        .prepare("SELECT count(*) AS n FROM sf_analysis_batches WHERE status IN ('running', 'queued')")
        .get()?.n ?? 0,
    );
  }

  /**
   * ADR-4 runtime/evolution isolation: rejects a session that is bound to a project (directly via
   * `sf_sessions.project_id` / `stream_id` or through a seat in `sf_project_memberships`). Unbound
   * sessions are the dedicated analysis sessions this guard allows through.
   */
  private assertDedicatedAnalysisSession(sessionUidOrHostSid: string): void {
    const clean = typeof sessionUidOrHostSid === "string" ? sessionUidOrHostSid.trim() : "";
    if (!clean) return;
    const row = this.controlDb
      .prepare(
        `SELECT s.project_id, s.stream_id,
                EXISTS(
                  SELECT 1 FROM sf_project_memberships m WHERE m.session_uid = s.session_uid
                ) AS member_bound
           FROM sf_sessions s
          WHERE s.session_uid = ? OR s.session_id = ?
          ORDER BY CASE WHEN s.session_uid = ? THEN 0 ELSE 1 END
          LIMIT 1`,
      )
      .get(clean, clean, clean) as
      | {
          readonly project_id?: unknown;
          readonly stream_id?: unknown;
          readonly member_bound?: unknown;
        }
      | undefined;
    if (!row) return;
    const hasProject = row.project_id !== null && row.project_id !== undefined;
    const hasStream = row.stream_id !== null && row.stream_id !== undefined;
    const memberBound = Number(row.member_bound ?? 0) === 1;
    if (hasProject || hasStream || memberBound) {
      throw new AnalysisSessionIsolationError();
    }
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
    // ADR-4: normal project/member-bound business sessions are never silently marked as analysts.
    this.assertDedicatedAnalysisSession(clean);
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
        const b = this.controlDb
          .prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ? AND kind = 'agent' LIMIT 1")
          .get(options.botId.trim());
        if (b) resolvedBotId = String(b.bot_id);
      }
      if (!resolvedBotId) {
        const flagship = this.controlDb
          .prepare("SELECT bot_id FROM sf_bots WHERE is_flagship = 1 AND status = 'active' AND kind = 'agent' LIMIT 1")
          .get();
        if (flagship) resolvedBotId = String(flagship.bot_id);
      }
      if (!resolvedBotId) {
        const anyBot = this.controlDb
          .prepare("SELECT bot_id FROM sf_bots WHERE kind = 'agent' ORDER BY created_at ASC LIMIT 1")
          .get();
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

    // Main thread keeps `corpusDb` strictly read-only; corpus mirroring is performed asynchronously
    // via the single-writer corpus worker (never attempt speculative UPDATE against RO corpusDb).
    return { ...result, corpusMirrored: false };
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
    readonly groupKind: AnalysisGroupKind;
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
        // ADR-4: refuse BEFORE any mutation — a project/member-bound business session can neither
        // pull an evolution batch nor be silently marked is_analyst=1.
        this.assertDedicatedAnalysisSession(cleanAnalystSid);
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
        // `ai_visible = 1` 是隐私红线：私密文档的正文摘录绝不允许进入 LLM 提示词。
        // 与检索路径（m3-memory-vault-store 的 searchFederated）保持同一过滤口径。
        const metaRows = this.memoryDb
          .prepare(
            `SELECT doc_id, rel_path, title, current_version, ai_visible
             FROM vault_doc
             WHERE ai_visible = 1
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
               WHERE v.doc_id IN (${ph}) AND d.ai_visible = 1`,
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
        const analystHostIds = loadAnalystSessionIds(this.controlDb, { includeSessionUids: true });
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
        // v2.6 planner pinning: `ORDER BY c.id DESC LIMIT n` over the hot dialogue partial index is
        // the whole point of this query (early exit after n rows). With fresh `sqlite_stat1` the
        // optimizer can instead prefer a covering join index and materialize ALL matching rows into
        // a TEMP B-TREE (the measured 1,275x regression). `INDEXED BY` makes the ordered walk
        // deterministic; if an unknown/legacy corpus schema lacks the index we degrade to the
        // unhinted query instead of failing the pull.
        const pinIdx = "INDEXED BY ix_cseg_dialogue_id";

        for (let page = 0; page < maxPages && items.length < limit; page += 1) {
          const cursorCond =
            pageCursor === null
              ? ""
              : order === "oldest"
                ? "AND c.id > ?"
                : "AND c.id < ?";
          const buildSql = (indexHint: string): string =>
            `SELECT c.id, c.host, c.session_id, c.loc, c.part, c.role, c.occurred_at, c.text,
                    s.title AS session_title, s.privacy_tier
             FROM corpus_segment c ${indexHint}
             JOIN corpus_session s ON s.host = c.host AND s.session_id = c.session_id
             WHERE c.shadowed = 0
               AND c.record_kind = 'dialogue'
               AND COALESCE(s.is_analyst, 0) = 0
               ${originClause}
               ${cursorCond}
             ORDER BY c.id ${orderDir}
             LIMIT ?`;
          const runPage = (indexHint: string): Record<string, unknown>[] => {
            const sql = buildSql(indexHint);
            return pageCursor === null
              ? this.corpusDb.prepare(sql).all(pageSize)
              : this.corpusDb.prepare(sql).all(pageCursor, pageSize);
          };
          let rows: Record<string, unknown>[];
          try {
            rows = runPage(pinIdx);
          } catch {
            rows = runPage("");
          }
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
              pointer: formatCorpusPointer(host, hostSid, loc, part, "corpus"),
              // P0-08 O4: the batch item excerpt is an exit to the analysis prompt/LLM.
              excerpt: readCorpusTextSafe(String(r.text ?? "")).slice(0, 500),
            });
            claimedItems.push({ itemKey: `seg:${segId}`, segmentId: segId, docId: null });
            if (items.length >= limit) break;
          }

          if (rows.length < pageSize) break;
        }
      } else if (params.groupKind === "memory_consolidate") {
        // Memory Consolidation Group: claim active `mem_entries` grouped by `(scope_kind, scope_id, kind)`
        stage = 1;
        const limit = Math.max(1, Math.min(80, Math.floor(params.batchSize ?? 25)));
        const orderDir = params.order === "oldest" ? "ASC" : "DESC";

        const claimedMemKeys = new Set<string>(
          this.controlDb
            .prepare(
              `SELECT item_key FROM sf_analysis_batch_items
               WHERE item_key LIKE 'mem:%' AND status IN ('claimed', 'done')`,
            )
            .all()
            .map((r) => String(r.item_key)),
        );

        // Phase 1 (v2.6): scan LIGHT metadata only. The previous query materialized the full `body`
        // column of EVERY active memory (unbounded growth: ~40 ms at 595 rows, >800 ms at 10k)
        // while only `limit` (<= 80) entries were ever used.
        // Phase v2.7 (W5.3): `content_hash` participates in the claim key so a memory that is
        // later REVISED (new body / new tags → new hash) becomes eligible for consolidation again.
        // Previously the key was `mem:<id>` forever, so a single pass made every memory ineligible
        // for the rest of the database's life — contradicting "重复/矛盾/可合并" being re-evaluated.
        const memMetaRows = this.memoryDb
          .prepare(
            `SELECT entry_id, scope_kind, scope_id, kind, title, tags_json, content_hash,
                    source_refs_json, decay_class, status, access_count, supersedes_entry_id, updated_at
             FROM mem_entries
             WHERE status = 'active' AND ai_visible = 1
             ORDER BY scope_kind ASC, scope_id ASC, kind ASC, updated_at ${orderDir}`,
          )
          .all();

        const memItemKeyOf = (row: Record<string, unknown>): string => {
          const id = String(row.entry_id);
          const hash = typeof row.content_hash === "string" ? row.content_hash.trim().slice(0, 8) : "";
          return hash ? `mem:${id}:${hash}` : `mem:${id}`;
        };

        const selectedMemRows: Array<Record<string, unknown>> = [];
        let idx = 0;
        for (const row of memMetaRows) {
          idx += 1;
          const itemKey = memItemKeyOf(row);
          if (claimedMemKeys.has(itemKey)) continue;
          if (selectedMemRows.length === 0) cursorStart = idx;
          cursorEnd = idx;
          selectedMemRows.push(row);
          if (selectedMemRows.length >= limit) break;
        }

        // Phase 2: fetch `body` ONLY for the selected N entries (single indexed IN lookup).
        const bodyByEntryId = new Map<string, string>();
        if (selectedMemRows.length > 0) {
          const bodyIds = selectedMemRows.map((row) => String(row.entry_id));
          const bodyPh = bodyIds.map(() => "?").join(", ");
          for (const bodyRow of this.memoryDb
            .prepare(`SELECT entry_id, body FROM mem_entries WHERE status='active' AND ai_visible=1 AND entry_id IN (${bodyPh})`)
            .all(...bodyIds)) {
            bodyByEntryId.set(String(bodyRow.entry_id), String(bodyRow.body ?? ""));
          }
        }

        // Only a live boolean crosses the restricted tools boundary. No raw memory reader is exposed.
        const visible = this.memoryDb.prepare(`SELECT 1 FROM mem_entries
          WHERE entry_id=? AND content_hash=? AND status='active' AND ai_visible=1`);
        for (const row of selectedMemRows) {
          const entryId = String(row.entry_id);
          const itemKey = memItemKeyOf(row);
          const body = bodyByEntryId.get(entryId);
          if (body === undefined) continue;
          items.push({
            entryId,
            get aiVisible() {
              try { return !!visible.get(entryId, row.content_hash); } catch { return false; }
            },
            scopeKind: String(row.scope_kind),
            scopeId: String(row.scope_id),
            kind: String(row.kind),
            title: String(row.title ?? ""),
            body,
            excerpt: body.slice(0, 800),
            tags: parseJsonSafe<string[]>(row.tags_json, []),
            sourceRefs: parseJsonSafe<unknown[]>(row.source_refs_json, []),
            decayClass: String(row.decay_class ?? "slow"),
            status: String(row.status),
            accessCount: Number(row.access_count ?? 0),
            supersedesEntryId: strOrNull(row.supersedes_entry_id),
            updatedAt: String(row.updated_at ?? ""),
          });
          claimedItems.push({ itemKey, segmentId: null, docId: null });
        }
      } else {
        // Stage 2: Deep Distillation over `high_value` AND `distilled_at IS NULL` triaged segments
        stage = 2;
        const limit = Math.max(1, Math.min(50, Math.floor(params.batchSize ?? 20)));
        const orderDir = params.order === "newest" ? "DESC" : "ASC";
        const analystHostIds = loadAnalystSessionIds(this.controlDb, { includeSessionUids: true });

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
            const fullText = readCorpusTextSafe(String(seg.text ?? ""));
            items.push({
              segmentId: segId,
              host,
              sessionId: hostSid,
              loc,
              part,
              role: String(seg.role),
              occurredAt: String(seg.occurred_at),
              sessionTitle: strOrNull(seg.session_title),
              pointer: formatCorpusPointer(host, hostSid, loc, part, "corpus"),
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

  /**
   * Shared transactional persistence for classifications, triage verdicts, and distilled stamps
   * inside `controlDb`. Caller must already hold an active `inImmediateTx(this.controlDb, ...)`.
   */
  private applyAnalysisBatchItemsTx(
    batchId: string,
    now: string,
    input: Pick<
      AnalysisProgressWrite,
      "classifications" | "triageVerdicts" | "distilledSegmentIds" | "completedEntryIds"
    >,
  ): {
    readonly classificationsAdded: number;
    readonly triageAdded: number;
    readonly keptAdded: number;
    readonly junkAdded: number;
  } {
    let classificationsAdded = 0;
    let triageAdded = 0;
    let keptAdded = 0;
    let junkAdded = 0;

    const markDocDone = this.controlDb.prepare(
      "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND doc_id = ? AND status = 'claimed'",
    );
    const markSegDone = this.controlDb.prepare(
      "UPDATE sf_analysis_batch_items SET status = 'done', updated_at = ? WHERE batch_id = ? AND segment_id = ? AND status = 'claimed'",
    );

    for (const c of input.classifications ?? []) {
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

    for (const t of input.triageVerdicts ?? []) {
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

    for (const rawSegId of input.distilledSegmentIds ?? []) {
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

    // O-05: memory_consolidate commits each chunk's claims as `done` immediately (same durability
    // contract as `distilledSegmentIds`). A later chunk failure re-releases ONLY still-claimed
    // items, so already persisted chunks are never re-consolidated on retry.
    const markMemDone = this.controlDb.prepare(
      `UPDATE sf_analysis_batch_items
       SET status = 'done', updated_at = ?
       WHERE batch_id = ? AND status = 'claimed'
         AND (item_key = ? OR (substr(item_key, 1, ?) = ? AND substr(item_key, ?, 1) = ':'))`,
    );
    for (const rawEntryId of input.completedEntryIds ?? []) {
      const entryId = typeof rawEntryId === "string" ? rawEntryId.trim() : "";
      if (!entryId) continue;
      const prefix = `mem:${entryId}`;
      markMemDone.run(now, batchId, prefix, prefix.length, prefix, prefix.length + 1);
    }

    return { classificationsAdded, triageAdded, keptAdded, junkAdded };
  }

  /**
   * Routes analysis-batch proposals exclusively through Ready-Only DecisionHub (never directly to `mem_entries`).
   */
  private ingestBatchProposals(
    batchId: string,
    proposals: readonly AnalysisProposalInput[] | undefined,
  ): number {
    let added = 0;
    for (const p of proposals ?? []) {
      if (!p.title.trim() || !p.body.trim()) continue;
      try {
        this.createProposal({
          scopeId: p.scopeId.trim() || "通用经验",
          kind: p.kind,
          title: p.title.trim(),
          body: p.body.trim(),
          proposedBy: `analysis:${batchId}`,
          autoPreflight: true,
          tags: p.tags,
          sourceRefs: p.sourceRefs,
          supersedesEntryId: p.supersedesEntryId ?? null,
        });
        added += 1;
      } catch {
        // Ignore exact content-hash duplicate proposals cleanly
      }
    }
    return added;
  }

  updateAnalysisBatchProgress(batchId: string, patch: AnalysisProgressWrite): AnalysisBatchView | null {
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

    const hasControlUpdates =
      (patch.classifications && patch.classifications.length > 0)
      || (patch.triageVerdicts && patch.triageVerdicts.length > 0)
      || (patch.distilledSegmentIds && patch.distilledSegmentIds.length > 0)
      || (patch.completedEntryIds && patch.completedEntryIds.length > 0);

    if (hasControlUpdates) {
      const delta = inImmediateTx(this.controlDb, () =>
        this.applyAnalysisBatchItemsTx(batchId, now, {
          classifications: patch.classifications,
          triageVerdicts: patch.triageVerdicts,
          distilledSegmentIds: patch.distilledSegmentIds,
          completedEntryIds: patch.completedEntryIds,
        }),
      );
      classificationsAdded = delta.classificationsAdded;
      triageAdded = delta.triageAdded;
      keptAdded = delta.keptAdded;
      junkAdded = delta.junkAdded;
    }

    const proposalsAdded = this.ingestBatchProposals(batchId, patch.proposals);

    const prevClassSaved = Number(prevSummary.classificationsSaved ?? 0);
    const prevTriageSaved = Number(prevSummary.triageSaved ?? 0);
    const prevProposals = Number(existing.proposals_created ?? 0);
    const prevKept = Number(existing.kept_count ?? 0);
    const prevJunk = Number(existing.junk_count ?? 0);

    const prevRejected = Array.isArray(prevSummary.rejectedProposals)
      ? (prevSummary.rejectedProposals as readonly unknown[])
      : [];
    const nextRejected =
      patch.rejectedProposals && patch.rejectedProposals.length > 0
        ? [...prevRejected, ...patch.rejectedProposals]
        : prevRejected;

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
      // Phase v2.7 (W4.1): keep the rejection ledger bounded so a pathological batch can't bloat.
      rejectedProposals: nextRejected.slice(-200),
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

  /** @deprecated Prefer `reapStaleAnalysisBatches`. Retained as backward-compatible wrapper. */
  reapStaleRunningBatches(
    staleMs: number = 10 * 60_000,
    options?: { readonly onlyBackendRunner?: boolean; readonly activeBatchIds?: ReadonlySet<string> },
  ): number {
    return this.reapStaleAnalysisBatches(options?.activeBatchIds ?? new Set<string>(), staleMs, {
      onlyBackendRunner: options?.onlyBackendRunner,
    });
  }

  reportAnalysisBatch(params: AnalysisBatchReport): {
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

    const committedControl = inImmediateTx(this.controlDb, (): boolean => {
      // Re-check status inside IMMEDIATE tx to prevent TOCTOU race with concurrent abort!
      const fresh = this.controlDb
        .prepare("SELECT status FROM sf_analysis_batches WHERE batch_id = ?")
        .get(params.batchId);
      if (!fresh || String(fresh.status) !== "running") return false;

      const delta = this.applyAnalysisBatchItemsTx(params.batchId, now, {
        classifications: params.classifications,
        triageVerdicts: params.triageVerdicts,
      });
      classificationsSaved = delta.classificationsAdded;
      triageSaved = delta.triageAdded;
      keptCount = delta.keptAdded;
      junkCount = delta.junkAdded;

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
      } else if (groupKind === "memory_consolidate") {
        // Mark claimed memory items as done upon consolidation report so subsequent sweeps advance cleanly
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
    const proposalsCreated = this.ingestBatchProposals(params.batchId, params.proposals);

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

  // ── v2.5 Corpus Governance thin compatibility delegates (canonical store: M5CorpusGovernanceStore) ─

  recordCorpusAccess(input: Parameters<M5CorpusGovernanceStore["recordCorpusAccess"]>[0]): CorpusAccessLogView {
    return this.corpusGov.recordCorpusAccess(input);
  }
  listCorpusAccessLogs(
    limit?: number,
    filter?: Parameters<M5CorpusGovernanceStore["listCorpusAccessLogs"]>[1],
  ): readonly CorpusAccessLogView[] {
    return this.corpusGov.listCorpusAccessLogs(limit, filter);
  }
  createIngestToken(input: Parameters<M5CorpusGovernanceStore["createIngestToken"]>[0]): CreatedCorpusIngestToken {
    return this.corpusGov.createIngestToken(input);
  }
  listIngestTokens(): readonly CorpusIngestTokenView[] {
    return this.corpusGov.listIngestTokens();
  }
  revokeIngestToken(tokenId: string): CorpusIngestTokenView | null {
    return this.corpusGov.revokeIngestToken(tokenId);
  }
  verifyIngestToken(
    plainToken: string,
    options?: Parameters<M5CorpusGovernanceStore["verifyIngestToken"]>[1],
  ) {
    return this.corpusGov.verifyIngestToken(plainToken, options);
  }
  upsertAdapterState(input: Parameters<M5CorpusGovernanceStore["upsertAdapterState"]>[0]): CorpusAdapterStateRow {
    return this.corpusGov.upsertAdapterState(input);
  }
  listAdapterStates(): readonly CorpusAdapterStateRow[] {
    return this.corpusGov.listAdapterStates();
  }
}
