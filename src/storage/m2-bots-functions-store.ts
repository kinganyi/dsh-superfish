/**
 * M2 Storage Delegate — BOT Registry, Versions, Single-Writer, avoid_frozen,
 * Function Registry, Revisions, Steps, Cases, Circuit-Breaker & Mounts.
 *
 * Single-Writer (`sf_bot_writers`) Scope Boundary (v2.4):
 * `sf_bot_writers` ONLY protects whole-package overwrite mutations on a BOT:
 *   - BOT persona / red-line (`avoid`) edits & BOT version switches;
 *   - Function mount / unmount mutations;
 *   - Flagship main-brain BOT switches.
 * Memory writes (`mem_entries`) are append-only + content-hash deduplicated and
 * MUST NOT acquire or check `sf_bot_writers`.
 */
import {
  CIRCUIT_BREAKER_THRESHOLD,
  computeRevisionBodyHash,
  computeStepsHash,
  isBotKind,
  normalizeSkillSlug,
  type BotKind,
  type BotDetailView,
  type BotVersionView,
  type BotWriterView,
  type CreateFunctionRevisionDraftInput,
  type FunctionBriefView,
  type FunctionCaseKind,
  type FunctionCaseSource,
  type FunctionCaseView,
  type FunctionDetailView,
  type FunctionLevel,
  type FunctionPackage,
  type FunctionRevisionStatus,
  type FunctionRevisionView,
  type FunctionStatus,
  type FunctionStepDraft,
  type FunctionStepView,
  type MergeFunctionsInput,
  type MergeFunctionsResult,
  type UpdateFunctionRevisionDraftPatch,
} from "../domain/bots-functions.ts";
import type {
  FunctionOutcomeSource,
  FunctionOutcomeRecordOptions,
  FunctionOutcomeRecordResult,
  NativePresetFunctionResult,
  NativePresetFunctionSeed,
  PersonaWriteCleanupResult,
  PersonaWriteRecord,
} from "../domain/storage-port.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import {
  appendOutcome,
  computeUtility,
  parseObservedSummary,
  type ObservedSummary,
  type UtilityScore,
} from "../domain/function-scorecard.ts";
import { evaluateSizeGate, evaluateStructureGate, type GateName, type GatesResult } from "../domain/admission-gates.ts";
import {
  evaluateFunctionRevisionGates,
  summarizeGateBlocking,
  type CaseContractInput,
  type FunctionRevisionGateEvaluation,
} from "../domain/function-admission.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { escapeLikePattern, parseJsonSafe, strOrNull } from "./store-helpers.ts";
import type { VersionedFileStore } from "./versioned-file-store.ts";

// ── v2.9 Function outcome ledger + publish gate types ────────────────────────────────────────

export type { FunctionOutcomeSource, FunctionOutcomeRecordOptions, FunctionOutcomeRecordResult };

const FUNCTION_OUTCOME_SOURCES: readonly FunctionOutcomeSource[] = ["tool", "api", "manual", "trial", "legacy"];
const TRIALABLE_REVISION_STATUSES: readonly FunctionRevisionStatus[] = ["draft", "proposed", "admitted", "published"];

/**
 * v2.9 R1 — caller-editable draft `contextJson` must never carry server-trusted keys. Gate/merge
 * policy comes only from controlled call arguments, never from `context_json`. `calibrationCaseIds`
 * and `autoTrigger` remain writable provenance metadata (worker commitResult persists them via
 * contextJson; they are NOT consulted by any gate or authorization decision).
 */
const RESERVED_DRAFT_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  "proposalKind",
  "mergeStrategy",
  "mergeSourceIds",
  "mergedFrom",
  "mergedFromSlugs",
  "copiedStepCount",
  "copiedCaseCount",
  "autoWhyChange",
  "trustedKind",
]);

function stripReservedDraftContextKeys(raw: unknown): Record<string, unknown> {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (RESERVED_DRAFT_CONTEXT_KEYS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Server-side Function admission failure. Carries a machine-readable `code`
 * (`ADMISSION_GATE_FAILED` / `PREDICTION_REQUIRED` / rollback codes / revision validation codes)
 * plus the evaluated four-gate snapshot when the failure came from the publish gate.
 */
export class FunctionAdmissionError extends Error {
  readonly code: string;
  readonly gates?: GatesResult;
  readonly blocking?: readonly GateName[];

  constructor(
    code: string,
    message: string,
    extra?: { readonly gates?: GatesResult; readonly blocking?: readonly GateName[] },
  ) {
    super(message);
    this.name = "FunctionAdmissionError";
    this.code = code;
    if (extra?.gates) this.gates = extra.gates;
    if (extra?.blocking) this.blocking = [...extra.blocking];
  }
}

/**
 * Machine-readable error code raised when a mount is requested for a Function that is not
 * effectively published: `sf_functions.status = 'published'` AND the current revision
 * (`sf_functions.current_revision_id` → `sf_function_revisions.status = 'published'`) are both
 * required before any NEW active mount row may be created (P0-10 / SEC-T09).
 */
export const FUNCTION_NOT_PUBLISHED_CODE = "FUNCTION_NOT_PUBLISHED";
/** Alias of {@link FUNCTION_NOT_PUBLISHED_CODE} for callers that match the plan wording verbatim. */
export const FUNCTION_NOT_PUBLISHED = FUNCTION_NOT_PUBLISHED_CODE;

/** Resolved publication state of a Function at mount time. */
export interface FunctionMountPublishState {
  readonly functionId: string;
  readonly functionStatus: string;
  readonly currentRevisionId: string | null;
  readonly revisionStatus: string | null;
  readonly published: boolean;
}

/**
 * Raised by `M2BotsFunctionsStore.mountBotFunction` when a new mount targets a Function that is
 * not effectively published. Carries `code = 'FUNCTION_NOT_PUBLISHED'` so callers/tests can map
 * it without parsing the message; the transaction rolls back and no mount row is written.
 */
export class FunctionNotPublishedError extends Error {
  readonly code: string = FUNCTION_NOT_PUBLISHED_CODE;
  readonly functionId: string;
  readonly functionStatus: string;
  readonly currentRevisionId: string | null;
  readonly revisionStatus: string | null;

  constructor(state: FunctionMountPublishState, detail?: string) {
    super(
      `${FUNCTION_NOT_PUBLISHED_CODE}: ${detail ?? "Function is not published; only published Functions with a published current revision may be mounted"}`
        + ` (functionId=${state.functionId}, status=${state.functionStatus}, currentRevisionStatus=${state.revisionStatus ?? "missing"})`,
    );
    this.name = "FunctionNotPublishedError";
    this.functionId = state.functionId;
    this.functionStatus = state.functionStatus;
    this.currentRevisionId = state.currentRevisionId;
    this.revisionStatus = state.revisionStatus;
  }
}

/** Same non-empty prediction rule as submit (extracted so publish and submit can never drift). */
function hasNonEmptyPredictionObject(raw: unknown): boolean {
  if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return Object.values(rec).some((v) => {
    if (v === null || v === undefined) return false;
    if (typeof v === "string") return v.trim().length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
    return true;
  });
}

function parseObservedSummaryFromStored(raw: unknown): ObservedSummary | null {
  const obj = typeof raw === "string" ? parseJsonSafe<unknown>(raw, null) : raw;
  if (obj === null || obj === undefined || typeof obj !== "object") return null;
  return parseObservedSummary(obj);
}

function parseUtilityFromStored(raw: unknown): UtilityScore | null {
  const obj = typeof raw === "string" ? parseJsonSafe<unknown>(raw, null) : raw;
  if (obj === null || obj === undefined || typeof obj !== "object" || Array.isArray(obj)) return null;
  return Object.keys(obj as Record<string, unknown>).length > 0 ? (obj as UtilityScore) : null;
}

export interface CreateBotInput {
  readonly name: string;
  readonly kind?: BotKind;
  readonly scopeKind?: "project" | "org";
  readonly scopeId?: string;
  readonly roleKey?: string | null;
  readonly personaRef?: string | null;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly promptContent?: string;
  readonly owner?: string | null;
}

export interface UpdateBotVersionInput {
  readonly profileBio?: string;
  readonly whenText?: string;
  readonly expectedText?: string;
  readonly avoidText?: string;
  readonly promptContent?: string;
  readonly personaRef?: string | null;
}

export interface CreateFunctionInput {
  readonly slug: string;
  readonly name: string;
  readonly summary: string;
  readonly level?: FunctionLevel;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly body?: string;
  readonly steps?: readonly FunctionStepDraft[];
  readonly status?: FunctionStatus;
  readonly ownerBotId?: string | null;
}

export interface AddFunctionCaseInput {
  readonly kind: FunctionCaseKind;
  readonly sourceKind: FunctionCaseSource;
  readonly sourceRef?: string;
  readonly title: string;
  readonly input?: Record<string, unknown>;
  readonly expectedBehavior: string;
  readonly avoidBehavior?: string;
}

interface FunctionBriefStatsBatch {
  readonly stepCountByRevId: Map<string, number>;
  readonly caseCountByFnId: Map<string, number>;
  readonly mountedBotCountByFnId: Map<string, number>;
  readonly totalMountedEverByFnId: Map<string, number>;
  readonly unmountCountByFnId: Map<string, number>;
  readonly execStatsByFnId: Map<string, { readonly executionCount: number; readonly successCount: number }>;
}

interface BotListBatchContext {
    readonly versionsByBotId: Map<string, Record<string, unknown>[]>;
    readonly docPathById: Map<string, string>;
    readonly activeWriterByBotId: Map<string, BotWriterView>;
    readonly mountedFunctionsByBotId: Map<string, Record<string, unknown>[]>;
    readonly fnStats: FunctionBriefStatsBatch;
  }

export class M2BotsFunctionsStore {
  private readonly db: SqlDatabase;
  private readonly files: VersionedFileStore;

  constructor(db: SqlDatabase, files: VersionedFileStore) {
    this.db = db;
    this.files = files;
  }

  /** P2-3: transient journal of persona files written during a native preset replacement. */
  private personaWriteJournal: Array<{ readonly relPath: string; readonly botId: string; readonly created: boolean }> | null = null;

  /** P2-3: start recording persona files written by following createBot/updateBotVersion calls. */
  beginPersonaWritesTracking(): void {
    this.personaWriteJournal = [];
  }

  /** P2-3: stop recording and return the records (idempotent; clears the journal). */
  takePersonaWritesTracking(): readonly PersonaWriteRecord[] {
    const out = this.personaWriteJournal ?? [];
    this.personaWriteJournal = null;
    return out;
  }

  /**
   * P2-3: best-effort cleanup of persona files newly created by a replacement transaction that
   * was rolled back. Only records with `created: true` whose relative path is NOT referenced by any
   * `sf_docs` row are removed; pre-existing or still-referenced files are never touched. Failures
   * are reported (not thrown) so the original transaction error is never masked.
   */
  cleanupOrphanedPersonaWrites(records: readonly PersonaWriteRecord[]): PersonaWriteCleanupResult {
    const removed: string[] = [];
    const failed: string[] = [];
    const referenced = this.db.prepare("SELECT 1 AS hit FROM sf_docs WHERE path = ? LIMIT 1");
    for (const rec of records) {
      if (!rec.created) continue;
      let isReferenced = false;
      try {
        isReferenced = Boolean(referenced.get(rec.relPath));
      } catch {
        isReferenced = true; // unknown reference state: keep the file (fail safe)
      }
      if (isReferenced) continue;
      try {
        if (this.files.exists(rec.relPath) && this.files.remove(rec.relPath)) removed.push(rec.relPath);
      } catch {
        failed.push(rec.relPath);
      }
    }
    return { removed, failed };
  }

  // ── v2.9 Function publish gates (server-derived evidence only) ─────────────

  private loadActiveCaseContracts(functionId: string): CaseContractInput[] {
    return this.db
      .prepare(
        `SELECT case_id, kind, title, expected_behavior, avoid_behavior
           FROM sf_function_cases
          WHERE function_id = ? AND status = 'active'
          ORDER BY created_at ASC, case_id ASC`,
      )
      .all(functionId)
      .map((c) => ({
        caseId: String(c.case_id),
        kind: String(c.kind),
        title: String(c.title),
        expectedBehavior: String(c.expected_behavior ?? ""),
        avoidBehavior: String(c.avoid_behavior ?? ""),
      }));
  }

  private revisionStepsForGate(revisionId: string): FunctionStepDraft[] {
    return this.loadRevisionSteps(revisionId).map((s) => ({
      ordinal: s.ordinal,
      title: s.title,
      instruction: s.instruction,
      acceptance: s.acceptance,
      evidenceRequired: s.evidenceRequired,
    }));
  }

  /**
   * v2.9 — THE single server-side publish-readiness evaluator shared by every publish path
   * (createFunction published / import publish / publishFunctionRevision / setFunctionStatus /
   * mergeFunctions / flagship preset through the same publish path).
   *
   * Evidence is derived from real rows only:
   *   - active cases come from `sf_function_cases` (never from caller args);
   *   - the no_regression baseline is `sf_functions.current_revision_id` only when that revision
   *     is currently `published` and is not the candidate;
   *   - candidate observed comes from the candidate revision's own `observed_json`;
   *   - caller-supplied `gates_json` is never consulted (callers persist the snapshot returned here).
   *
   * `candidateIsCurrentLive` (re-publishing / re-enabling the already-published current revision)
   * evaluates the same four gates; the wrapper then does not treat the policy's
   * `no_regression=not_run「候选即当前基线」` as blocking (structure / size / replay still block).
   *
   * Throws `FunctionAdmissionError` with `code` = `PREDICTION_REQUIRED` or `ADMISSION_GATE_FAILED`.
   * `predictionFirst:false` (import path) reports gate failures first so a live-slug package import
   * gets the actionable gate explanation rather than the missing-prediction error.
   */
  private evaluateRevisionPublishReadiness(
    fnRow: Record<string, unknown>,
    revRow: Record<string, unknown>,
    opts?: {
      /**
       * v2.9 R1 — TRUSTED policy kind, supplied only by controlled server call sites
       * (`mergeFunctions` -> "merge"; deprecate publish -> "deprecate"; everything else ->
       * "improve"). NEVER derived from the editable `context_json.proposalKind`.
       */
      readonly trustedProposalKind?: "improve" | "deprecate" | "merge";
      readonly requirePrediction?: boolean;
      readonly predictionFirst?: boolean;
      readonly evaluatedAt?: string;
      readonly messageSuffix?: string;
      /** First publish of a brand-new Function: there is no baseline even though the row was
       *  inserted with `current_revision_id` already pointing at the published revision. */
      readonly firstPublish?: boolean;
      /**
       * Server-internal native preset replacement ONLY (owner-confirmed full replacement of an
       * existing database). The replacement of an existing published Function has no prediction,
       * active cases or observed samples yet, so it gets the same cold-start tolerance as the
       * first-run factory preset: `replay` not_run with ZERO active cases and `no_regression`
       * not_run (insufficient samples) do not block. Structure / size and any real `fail` still
       * block. Never sourced from caller-editable context or an HTTP request body.
       */
      readonly internalNativePresetReplacement?: boolean;
    },
  ): {
    readonly evaluation: FunctionRevisionGateEvaluation;
    readonly blocking: readonly GateName[];
    readonly gatesJson: Record<string, unknown>;
    readonly candidateIsCurrentLive: boolean;
  } {
    const functionId = String(fnRow.function_id);
    const revisionId = String(revRow.revision_id);
    const revision = Number(revRow.revision);
    const body = String(revRow.body ?? "");
    const steps = this.revisionStepsForGate(revisionId);
    const trustedProposalKind = opts?.trustedProposalKind ?? "improve";

    const candidateObserved = parseObservedSummaryFromStored(revRow.observed_json);
    const currentLiveId = opts?.firstPublish ? null : strOrNull(fnRow.current_revision_id);
    const fnStatus = String(fnRow.status ?? "");
    const revStatus = String(revRow.status ?? "");
    const candidateIsCurrentLive =
      fnStatus === "published"
      && currentLiveId !== null
      && currentLiveId === revisionId
      && revStatus === "published";

    let liveRevision: { readonly revisionId: string; readonly revision: number; readonly observed: ObservedSummary | null } | null =
      null;
    if (currentLiveId !== null) {
      if (candidateIsCurrentLive) {
        // Candidate IS the current baseline: the domain evaluator reports 「候选即当前基线」 as
        // not_run; see the wrapper policy below.
        liveRevision = { revisionId, revision, observed: candidateObserved };
      } else {
        // Current revision row (itself when the candidate equals current_revision_id but the
        // Function is NOT published: blocked/deprecated/retired/review/draft). Only a revision whose
        // status is 'published' counts as the live baseline. When candidate == that row but the
        // Function status is not 'published', the evaluator still reports 「候选即当前基线」
        // (not_run) and blocking policy keeps no_regression blocking — no silent exemption.
        const liveRow =
          currentLiveId === revisionId
            ? revRow
            : this.db
                .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ? AND function_id = ?")
                .get(currentLiveId, functionId);
        if (liveRow && String(liveRow.status) === "published") {
          liveRevision = {
            revisionId: String(liveRow.revision_id),
            revision: Number(liveRow.revision),
            observed: parseObservedSummaryFromStored(liveRow.observed_json),
          };
        }
      }
    }

    const evaluation = evaluateFunctionRevisionGates({
      functionId,
      functionName: String(fnRow.name ?? ""),
      revision: { revisionId, revision, body, steps },
      activeCases: this.loadActiveCaseContracts(functionId),
      liveRevision,
      candidateObserved,
      proposalKind: trustedProposalKind,
    });
    const internalReplacement = opts?.internalNativePresetReplacement === true;
    let blocking = candidateIsCurrentLive
      ? evaluation.blocking.filter((name) => name !== "no_regression")
      : [...evaluation.blocking];
    const coldStart = {
      replay: evaluation.coldStart.replay,
      noRegression:
        candidateIsCurrentLive && evaluation.gates.no_regression.status === "not_run"
          ? true
          : evaluation.coldStart.noRegression,
    };
    if (internalReplacement) {
      if (evaluation.gates.replay.status === "not_run" && evaluation.activeCaseIds.length === 0) {
        blocking = blocking.filter((name) => name !== "replay");
        coldStart.replay = true;
      }
      if (evaluation.gates.no_regression.status === "not_run") {
        blocking = blocking.filter((name) => name !== "no_regression");
        coldStart.noRegression = true;
      }
    }

    const evaluatedAt = opts?.evaluatedAt ?? nowIso();
    const gatesJson: Record<string, unknown> = {
      ...evaluation.gates,
      _policy: {
        version: evaluation.policy,
        blocking: [...blocking],
        coldStart,
        baselineRevisionId: evaluation.baselineRevisionId,
        candidateRevisionId: evaluation.candidateRevisionId,
        activeCaseIds: [...evaluation.activeCaseIds],
        evaluatedAt,
        candidateIsCurrentLive,
        trustedProposalKind,
        ...(internalReplacement ? { internalNativePresetReplacement: true } : {}),
      },
    };

    const predictionOk = hasNonEmptyPredictionObject(parseJsonSafe(revRow.prediction_json, {}));
    const wantsPrediction = opts?.requirePrediction ?? String(revRow.status) !== "published";
    const needsPrediction = wantsPrediction && !predictionOk;
    const suffix = opts?.messageSuffix ? `｜${opts.messageSuffix}` : "";
    if (needsPrediction && opts?.predictionFirst !== false) {
      throw new FunctionAdmissionError(
        "PREDICTION_REQUIRED",
        `发布职能修订前必须填写非空的 prediction_json（预测收益/观测指标），拒绝空预测上线${suffix}`,
        { gates: evaluation.gates, blocking },
      );
    }
    if (blocking.length > 0) {
      throw new FunctionAdmissionError(
        "ADMISSION_GATE_FAILED",
        `${summarizeGateBlocking({ gates: evaluation.gates, blocking })}${suffix}`,
        { gates: evaluation.gates, blocking },
      );
    }
    if (needsPrediction) {
      throw new FunctionAdmissionError(
        "PREDICTION_REQUIRED",
        `发布职能修订前必须填写非空的 prediction_json（预测收益/观测指标），拒绝空预测上线${suffix}`,
        { gates: evaluation.gates, blocking },
      );
    }

    return { evaluation, blocking, gatesJson, candidateIsCurrentLive };
  }

  /**
   * Shared transactional publish finalizer. Caller must hold the transaction and have evaluated
   * the gate; this writes the real snapshot, supersedes the old published revision, syncs the
   * function row + boundary columns and appends the `status` op.
   */
  private applyPublishedRevisionInTx(params: {
    readonly fnRow: Record<string, unknown>;
    readonly revRow: Record<string, unknown>;
    readonly actorId: string;
    readonly now: string;
    readonly approvalId?: string | null;
    readonly gatesJson: Record<string, unknown>;
    readonly nextCovers: readonly string[];
    readonly nextDoesNotCover: readonly string[];
    readonly nextFunctionStatus: FunctionStatus;
    readonly updateMetadata?: { readonly name?: string; readonly summary?: string; readonly level?: string };
    readonly opAction: string;
    readonly opPayload?: Record<string, unknown>;
  }): void {
    const fnId = String(params.fnRow.function_id);
    const revId = String(params.revRow.revision_id);
    const revNum = Number(params.revRow.revision);

    this.db
      .prepare(
        `UPDATE sf_function_revisions
            SET status = 'superseded'
          WHERE function_id = ? AND status = 'published' AND revision_id <> ?`,
      )
      .run(fnId, revId);

    this.db
      .prepare(
        `UPDATE sf_function_revisions
            SET status = 'published',
                gates_json = ?,
                covers_json = ?,
                does_not_cover_json = ?,
                boundary_snapshot_at = ?,
                approval_id = COALESCE(?, approval_id),
                decided_by = COALESCE(decided_by, ?),
                decided_at = COALESCE(decided_at, ?),
                published_at = COALESCE(published_at, ?)
          WHERE revision_id = ?`,
      )
      .run(
        JSON.stringify(params.gatesJson),
        JSON.stringify(params.nextCovers),
        JSON.stringify(params.nextDoesNotCover),
        params.now,
        params.approvalId ?? null,
        params.actorId,
        params.now,
        params.now,
        revId,
      );

    this.db
      .prepare(
        `UPDATE sf_functions
            SET status = ?, name = ?, summary = ?, level = ?, revision = ?, current_revision_id = ?,
                covers_json = ?, does_not_cover_json = ?, failure_streak = 0, blocked_reason = NULL, updated_at = ?
          WHERE function_id = ?`,
      )
      .run(
        params.nextFunctionStatus,
        params.updateMetadata?.name ?? String(params.fnRow.name),
        params.updateMetadata?.summary ?? String(params.fnRow.summary),
        params.updateMetadata?.level ?? String(params.fnRow.level),
        revNum,
        revId,
        JSON.stringify(params.nextCovers),
        JSON.stringify(params.nextDoesNotCover),
        params.now,
        fnId,
      );

    this.db
      .prepare(
        `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
         VALUES (?, ?, 'status', ?, ?, ?, ?)`,
      )
      .run(
        nextId("funcOp"),
        fnId,
        params.actorId,
        revNum,
        JSON.stringify({
          action: params.opAction,
          revisionId: revId,
          revision: revNum,
          ...(params.opPayload ?? {}),
        }),
        params.now,
      );
  }

  // ── BOT Queries & Mutations ────────────────────────────────────────────────

  private loadFunctionBriefStatsBatch(): FunctionBriefStatsBatch {
    const stepCountByRevId = new Map<string, number>();
    for (const r of this.db.prepare("SELECT revision_id, count(*) AS n FROM sf_function_steps GROUP BY revision_id").all()) {
      stepCountByRevId.set(String(r.revision_id), Number(r.n ?? 0));
    }

    const caseCountByFnId = new Map<string, number>();
    for (const r of this.db.prepare("SELECT function_id, count(*) AS n FROM sf_function_cases WHERE status = 'active' GROUP BY function_id").all()) {
      caseCountByFnId.set(String(r.function_id), Number(r.n ?? 0));
    }

    const mountedBotCountByFnId = new Map<string, number>();
    const totalMountedEverByFnId = new Map<string, number>();
    const unmountCountByFnId = new Map<string, number>();
    for (const r of this.db
      .prepare(
        `SELECT function_id,
                count(DISTINCT CASE WHEN unmounted_at IS NULL THEN bot_id END) AS active_bots,
                count(DISTINCT bot_id) AS total_bots,
                sum(CASE WHEN unmounted_at IS NOT NULL THEN 1 ELSE 0 END) AS unmounts
         FROM sf_bot_functions
         GROUP BY function_id`,
      )
      .all()) {
      const fnId = String(r.function_id);
      mountedBotCountByFnId.set(fnId, Number(r.active_bots ?? 0));
      totalMountedEverByFnId.set(fnId, Number(r.total_bots ?? 0));
      unmountCountByFnId.set(fnId, Number(r.unmounts ?? 0));
    }

    const execStatsByFnId = new Map<string, { readonly executionCount: number; readonly successCount: number }>();
    for (const r of this.db
      .prepare(
        `SELECT function_id,
                count(*) AS exec_cnt,
                sum(CASE WHEN payload_json LIKE '%"outcome":"success"%' THEN 1 ELSE 0 END) AS ok_cnt
         FROM sf_function_ops
         WHERE op = 'circuit_break' OR (op = 'update' AND payload_json LIKE '%"outcome"%')
         GROUP BY function_id`,
      )
      .all()) {
      execStatsByFnId.set(String(r.function_id), {
        executionCount: Number(r.exec_cnt ?? 0),
        successCount: Number(r.ok_cnt ?? 0),
      });
    }

    return {
      stepCountByRevId,
      caseCountByFnId,
      mountedBotCountByFnId,
      totalMountedEverByFnId,
      unmountCountByFnId,
      execStatsByFnId,
    };
  }

  private loadBotListBatchContext(): BotListBatchContext {
    const versionsByBotId = new Map<string, Record<string, unknown>[]>();
    const promptDocIds = new Set<string>();
    for (const v of this.db.prepare("SELECT * FROM sf_bot_versions ORDER BY version DESC").all()) {
      const bid = String(v.bot_id);
      const arr = versionsByBotId.get(bid) ?? [];
      arr.push(v);
      versionsByBotId.set(bid, arr);
      const pid = strOrNull(v.prompt_doc_id);
      if (pid) promptDocIds.add(pid);
    }

    const docPathById = new Map<string, string>();
    if (promptDocIds.size > 0) {
      const ids = [...promptDocIds];
      const placeholders = ids.map(() => "?").join(", ");
      for (const d of this.db.prepare(`SELECT doc_id, path FROM sf_docs WHERE doc_id IN (${placeholders})`).all(...ids)) {
        docPathById.set(String(d.doc_id), String(d.path));
      }
    }

    const activeWriterByBotId = new Map<string, BotWriterView>();
    for (const r of this.db
      .prepare(
        `SELECT w.*, s.session_id AS host_session_id
         FROM sf_bot_writers w
         LEFT JOIN sf_sessions s ON s.session_uid = w.session_uid
         WHERE w.status = 'active'`,
      )
      .all()) {
      const botId = String(r.bot_id);
      if (!activeWriterByBotId.has(botId)) {
        activeWriterByBotId.set(botId, {
          writerId: String(r.writer_id),
          botId,
          sessionUid: String(r.session_uid),
          hostSessionId: strOrNull(r.host_session_id),
          status: String(r.status) as "active" | "transferred_out",
          acquiredAt: String(r.acquired_at),
          heartbeatAt: strOrNull(r.heartbeat_at),
          expiresAt: strOrNull(r.expires_at),
          releasedAt: strOrNull(r.released_at),
          releaseReason: strOrNull(r.release_reason),
        });
      }
    }

    const mountedFunctionsByBotId = new Map<string, Record<string, unknown>[]>();
    for (const f of this.db
      .prepare(
        `SELECT bf.bot_id AS mount_bot_id, f.*
         FROM sf_functions f
         JOIN sf_bot_functions bf ON bf.function_id = f.function_id
         WHERE bf.unmounted_at IS NULL
         ORDER BY f.name ASC`,
      )
      .all()) {
      const bid = String(f.mount_bot_id);
      const arr = mountedFunctionsByBotId.get(bid) ?? [];
      arr.push(f);
      mountedFunctionsByBotId.set(bid, arr);
    }

    return {
      versionsByBotId,
      docPathById,
      activeWriterByBotId,
      mountedFunctionsByBotId,
      fnStats: this.loadFunctionBriefStatsBatch(),
    };
  }

  private mapBotVersion(r: Record<string, unknown>, docPathById?: Map<string, string>): BotVersionView & { profileBio?: string } {
    const promptDocId = strOrNull(r.prompt_doc_id);
    let promptText = "";
    if (promptDocId) {
      const path = docPathById
        ? docPathById.get(promptDocId)
        : (() => {
            const docRow = this.db.prepare("SELECT path FROM sf_docs WHERE doc_id = ?").get(promptDocId);
            return docRow ? String(docRow.path) : undefined;
          })();
      if (path) promptText = this.files.readText(path) ?? "";
    }
    const spec = parseJsonSafe<{ profileBio?: unknown }>(r.spec_json, {});
    let expectedText = String(r.expected_text ?? "");
    let profileBio = typeof spec?.profileBio === "string" ? spec.profileBio : undefined;
    // Old N1 versions appended this line to the task. Split it only for legacy rows;
    // the next version will carry the bio separately, even on a preset rewrite.
    const marker = "\n- 伙伴简介：";
    const at = expectedText.lastIndexOf(marker);
    if (profileBio === undefined && at >= 0) {
      profileBio = expectedText.slice(at + marker.length);
      expectedText = expectedText.slice(0, at);
    }
    return {
      versionId: String(r.version_id),
      botId: String(r.bot_id),
      version: Number(r.version),
      promptDocId,
      promptText,
      ...(profileBio !== undefined ? { profileBio } : {}),
      whenText: String(r.when_text ?? ""),
      expectedText,
      avoidText: String(r.avoid_text ?? ""),
      avoidFrozen: Number(r.avoid_frozen) === 1,
      createdBy: String(r.created_by ?? "system"),
      createdAt: String(r.created_at),
    };
  }

  private getActiveWriter(botId: string): BotWriterView | null {
    const r = this.db
      .prepare(
        `SELECT w.*, s.session_id AS host_session_id
         FROM sf_bot_writers w
         LEFT JOIN sf_sessions s ON s.session_uid = w.session_uid
         WHERE w.bot_id = ? AND w.status = 'active' LIMIT 1`,
      )
      .get(botId);
    if (!r) return null;
    return {
      writerId: String(r.writer_id),
      botId: String(r.bot_id),
      sessionUid: String(r.session_uid),
      hostSessionId: strOrNull(r.host_session_id),
      status: String(r.status) as "active" | "transferred_out",
      acquiredAt: String(r.acquired_at),
      heartbeatAt: strOrNull(r.heartbeat_at),
      expiresAt: strOrNull(r.expires_at),
      releasedAt: strOrNull(r.released_at),
      releaseReason: strOrNull(r.release_reason),
    };
  }

  private mapFunctionBrief(r: Record<string, unknown>, stats?: FunctionBriefStatsBatch): FunctionBriefView {
    const fnId = String(r.function_id);
    const revId = strOrNull(r.current_revision_id);
    let stepCount: number;
    let caseCount: number;
    let mountedBotCount: number;
    let totalMountedEver: number;
    let unmountCount: number;
    let executionCount: number;
    let successCount: number;

    if (stats) {
      stepCount = revId ? (stats.stepCountByRevId.get(revId) ?? 0) : 0;
      caseCount = stats.caseCountByFnId.get(fnId) ?? 0;
      mountedBotCount = stats.mountedBotCountByFnId.get(fnId) ?? 0;
      totalMountedEver = stats.totalMountedEverByFnId.get(fnId) ?? 0;
      unmountCount = stats.unmountCountByFnId.get(fnId) ?? 0;
      const ex = stats.execStatsByFnId.get(fnId);
      executionCount = ex?.executionCount ?? 0;
      successCount = ex?.successCount ?? 0;
    } else {
      stepCount = revId
        ? Number(this.db.prepare("SELECT count(*) AS n FROM sf_function_steps WHERE revision_id = ?").get(revId)?.n ?? 0)
        : 0;
      caseCount = Number(
        this.db.prepare("SELECT count(*) AS n FROM sf_function_cases WHERE function_id = ? AND status = 'active'").get(fnId)?.n ?? 0,
      );
      mountedBotCount = Number(
        this.db.prepare("SELECT count(DISTINCT bot_id) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL").get(fnId)?.n ?? 0,
      );
      totalMountedEver = Number(
        this.db
          .prepare("SELECT count(DISTINCT bot_id) AS n FROM sf_bot_functions WHERE function_id = ?")
          .get(fnId)?.n ?? 0,
      );
      unmountCount = Number(
        this.db
          .prepare("SELECT count(*) AS n FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NOT NULL")
          .get(fnId)?.n ?? 0,
      );
      const execRows = this.db
        .prepare("SELECT op, payload_json FROM sf_function_ops WHERE function_id = ? AND (op = 'circuit_break' OR (op = 'update' AND payload_json LIKE '%\"outcome\"%'))")
        .all(fnId);
      executionCount = execRows.length;
      successCount = execRows.filter((er) => String(er.payload_json).includes('"outcome":"success"')).length;
    }

    return {
      functionId: fnId,
      slug: String(r.slug),
      name: String(r.name),
      summary: String(r.summary),
      level: String(r.level) as FunctionLevel,
      status: String(r.status) as FunctionStatus,
      revision: Number(r.revision),
      failureStreak: Number(r.failure_streak ?? 0),
      stepCount,
      caseCount,
      mountedBotCount,
      totalMountedEver,
      unmountCount,
      executionCount,
      successCount,
      updatedAt: String(r.updated_at),
    };
  }

  private buildBotDetail(r: Record<string, unknown>, batch?: BotListBatchContext): BotDetailView {
    const botId = String(r.bot_id);
    const activeVersion = Number(r.active_version ?? 1);
    let verRow: Record<string, unknown> | undefined;
    let mountedRows: Record<string, unknown>[];
    let activeWriter: BotWriterView | null;

    if (batch) {
      const botVersions = batch.versionsByBotId.get(botId) ?? [];
      verRow = botVersions.find((v) => Number(v.version) === activeVersion) ?? botVersions[0];
      mountedRows = batch.mountedFunctionsByBotId.get(botId) ?? [];
      activeWriter = batch.activeWriterByBotId.get(botId) ?? null;
    } else {
      verRow =
        this.db
          .prepare("SELECT * FROM sf_bot_versions WHERE bot_id = ? AND version = ?")
          .get(botId, activeVersion)
        ?? this.db
          .prepare("SELECT * FROM sf_bot_versions WHERE bot_id = ? ORDER BY version DESC LIMIT 1")
          .get(botId);

      mountedRows = this.db
        .prepare(
          `SELECT f.*
           FROM sf_functions f
           JOIN sf_bot_functions bf ON bf.function_id = f.function_id
           WHERE bf.bot_id = ? AND bf.unmounted_at IS NULL
           ORDER BY f.name ASC`,
        )
        .all(botId);
      activeWriter = this.getActiveWriter(botId);
    }

    return {
      botId,
      name: String(r.name),
      kind: isBotKind(r.kind) ? r.kind : "agent",
      roleKey: strOrNull(r.role_key),
      scopeKind: String(r.scope_kind) as "project" | "org",
      scopeId: String(r.scope_id),
      personaRef: strOrNull(r.persona_ref),
      memoryScope: strOrNull(r.memory_scope),
      status: String(r.status) as "active" | "paused" | "retired",
      isFlagship: Number(r.is_flagship) === 1,
      activeVersion,
      avoidFrozen: Number(r.avoid_frozen) === 1,
      avoidFrozenAt: strOrNull(r.avoid_frozen_at),
      avoidFrozenBy: strOrNull(r.avoid_frozen_by),
      owner: strOrNull(r.owner),
      createdAt: String(r.created_at),
      lastSeenAt: strOrNull(r.last_seen_at),
      runtimeNodeId: null,
      runtimeNodeName: null,
      currentVersion: verRow ? this.mapBotVersion(verRow, batch?.docPathById) : null,
      activeWriter,
      mountedFunctions: mountedRows.map((f) => this.mapFunctionBrief(f, batch?.fnStats)),
    };
  }

  listBots(): readonly BotDetailView[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM sf_bots
         ORDER BY is_flagship DESC, CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, created_at ASC`,
      )
      .all();
    if (rows.length === 0) return [];
    const batch = this.loadBotListBatchContext();
    return rows.map((r) => this.buildBotDetail(r, batch));
  }

  getBotDetail(botId: string): BotDetailView | null {
    const r = this.db.prepare("SELECT * FROM sf_bots WHERE bot_id = ?").get(botId);
    return r ? this.buildBotDetail(r) : null;
  }

  createBot(input: CreateBotInput, actorId: string): BotDetailView {
    const rawKind: unknown = input.kind === undefined ? "agent" : input.kind;
    if (!isBotKind(rawKind)) {
      throw new Error(`INVALID_BOT_KIND: BOT kind must be one of agent/tool_carrier (got ${String(rawKind)})`);
    }
    const kind: BotKind = rawKind;
    const botId = nextId("bot");
    const now = nowIso();
    const scopeKind = input.scopeKind ?? "org";
    const scopeId = input.scopeId ?? "org:default";
    const memoryScope = kind === "tool_carrier" ? null : `bot:${botId}`;
    let promptDocId: string | null = null;

    inImmediateTx(this.db, () => {
      if (input.promptContent && input.promptContent.trim().length > 0) {
        const relPath = `docs/bots/${botId}/prompt.v1.md`;
        const existedBefore = this.files.exists(relPath);
        const written = this.files.write(relPath, input.promptContent);
        if (this.personaWriteJournal) {
          this.personaWriteJournal.push({ relPath, botId, created: !existedBefore });
        }
        promptDocId = nextId("doc");
        this.db
          .prepare(
            `INSERT INTO sf_docs (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
             VALUES (?, NULL, 'bot', ?, ?, ?, 'skill', 1, ?, 'active', ?, ?)`,
          )
          .run(promptDocId, botId, relPath, `${input.name.trim()} 人格提示词`, written.rawSha256, now, now);
      }

      this.db
        .prepare(
          `INSERT INTO sf_bots
           (bot_id, name, role_key, scope_kind, scope_id, persona_ref, memory_scope, status,
            is_flagship, active_version, avoid_frozen, created_by, created_at, owner, kind)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, 1, 0, ?, ?, ?, ?)`,
        )
        .run(
          botId,
          input.name.trim(),
          input.roleKey ?? null,
          scopeKind,
          scopeId,
          input.personaRef ?? null,
          memoryScope,
          actorId,
          now,
          input.owner ?? actorId,
          kind,
        );

      this.db
        .prepare(
          `INSERT INTO sf_bot_versions
           (version_id, bot_id, version, prompt_doc_id, spec_json, when_text, expected_text, avoid_text, avoid_frozen, created_by, created_at)
           VALUES (?, ?, 1, ?, '{}', ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          nextId("botVersion"),
          botId,
          promptDocId,
          input.whenText ?? "",
          input.expectedText ?? "",
          input.avoidText ?? "",
          actorId,
          now,
        );
    });

    return this.getBotDetail(botId)!;
  }

  /**
   * v3.1 owner-only BOT rename. Updates ONLY `sf_bots.name` (never active_version / persona /
   * avoid_frozen). Same-scope name collisions raise `BOT_NAME_CONFLICT`.
   */
  renameBot(botId: string, name: string): BotDetailView | null {
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean) throw new Error("BOT_NAME_REQUIRED: BOT 名称不能为空");
    const ok = inImmediateTx(this.db, () => {
      const row = this.db
        .prepare("SELECT bot_id, name, scope_kind, scope_id FROM sf_bots WHERE bot_id = ?")
        .get(botId);
      if (!row) return false;
      if (String(row.name) === clean) return true;
      const conflict = this.db
        .prepare(
          "SELECT bot_id FROM sf_bots WHERE name = ? AND scope_kind = ? AND scope_id = ? AND bot_id <> ? LIMIT 1",
        )
        .get(clean, String(row.scope_kind), String(row.scope_id), botId);
      if (conflict) {
        throw new Error(`BOT_NAME_CONFLICT: 同一作用域内已存在同名 BOT「${clean}」`);
      }
      try {
        this.db.prepare("UPDATE sf_bots SET name = ? WHERE bot_id = ?").run(clean, botId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed/i.test(msg)) {
          throw new Error(`BOT_NAME_CONFLICT: 同一作用域内已存在同名 BOT「${clean}」`);
        }
        throw err;
      }
      return true;
    });
    return ok ? this.getBotDetail(botId) : null;
  }

  /**
   * Owner-confirmed native preset replacement ONLY: bring a `paused` (never `retired`) BOT back to
   * `active` so the replacement converges on exactly ten active partners. Idempotent; a retired
   * row is never resurrected here (returns null).
   */
  reactivateBot(botId: string, actorId: string): BotDetailView | null {
    const row = this.db.prepare("SELECT status FROM sf_bots WHERE bot_id = ?").get(botId);
    if (!row) return null;
    if (String(row.status) === "retired") return null;
    if (String(row.status) !== "active") {
      inImmediateTx(this.db, () => {
        this.db
          .prepare("UPDATE sf_bots SET status = 'active', last_seen_at = COALESCE(last_seen_at, ?) WHERE bot_id = ? AND status <> 'retired'")
          .run(nowIso(), botId);
      });
    }
    return this.getBotDetail(botId);
  }

  /**
   * Soft-retire one BOT (native preset replacement / retirement): the `sf_bots` row is NEVER
   * deleted so `sf_sessions.bot_id` and every other historical FK stay valid. Sets
   * `status = 'retired'` + `retired_at`, releases any active single-writer lease, and is
   * idempotent on an already-retired row. The flagship BOT can never be retired.
   */
  retireBot(botId: string, actorId: string, reason: string = "retired"): BotDetailView | null {
    return inImmediateTx(this.db, () => {
      const row = this.db.prepare("SELECT status, is_flagship FROM sf_bots WHERE bot_id = ?").get(botId);
      if (!row) return null;
      if (Number(row.is_flagship) === 1) {
        throw Object.assign(new Error("FLAGSHIP_BOT_CANNOT_RETIRE: 旗舰 BOT 不能退役"), {
          code: "FLAGSHIP_BOT_CANNOT_RETIRE",
        });
      }
      if (String(row.status) === "retired") return this.getBotDetail(botId);
      const now = nowIso();
      this.db
        .prepare("UPDATE sf_bots SET status = 'retired', retired_at = ? WHERE bot_id = ?")
        .run(now, botId);
      // Release any active single-writer lease so a retired partner cannot keep editing ownership.
      try {
        this.db
          .prepare(
            `UPDATE sf_bot_writers
                SET status = 'transferred_out', released_at = ?, release_reason = ?
              WHERE bot_id = ? AND status = 'active'`,
          )
          .run(now, `bot_retired:${(reason || "retired").slice(0, 120)}:${actorId}`.slice(0, 200), botId);
      } catch {
        /* lease table may be absent on very old schemas; retirement must not depend on it */
      }
      return this.getBotDetail(botId);
    });
  }

  updateBotVersion(botId: string, input: UpdateBotVersionInput, actorId: string): BotDetailView | null {
    const existing = this.getBotDetail(botId);
    if (!existing) return null;
    const now = nowIso();
    const cur = existing.currentVersion;
    const nextVersion = existing.activeVersion + 1;
    const nextWhen = input.whenText !== undefined ? input.whenText : (cur?.whenText ?? "");
    const nextExpected = input.expectedText !== undefined ? input.expectedText : (cur?.expectedText ?? "");
    const nextAvoid = input.avoidText !== undefined ? input.avoidText : (cur?.avoidText ?? "");

    // Note: if bot is avoid_frozen=1 and nextAvoid differs from cur.avoidText,
    // SQLite trigger `trg_sf_bot_versions_inherit_frozen_avoid` will ALSO hard-abort!
    let promptDocId = cur?.promptDocId ?? null;
    inImmediateTx(this.db, () => {
      const row = cur ? this.db.prepare("SELECT spec_json FROM sf_bot_versions WHERE version_id = ?").get(cur.versionId) : null;
      const spec = parseJsonSafe<Record<string, unknown>>(row?.spec_json, {});
      const inherited = cur && "profileBio" in cur ? cur.profileBio : undefined;
      const bio = input.profileBio ?? inherited;
      const specJson = typeof bio === "string" ? JSON.stringify({ ...spec, profileBio: bio }) : String(row?.spec_json ?? "{}");
      if (input.promptContent !== undefined) {
        const relPath = `docs/bots/${botId}/prompt.v${nextVersion}.md`;
        const existedBefore = this.files.exists(relPath);
        const written = this.files.write(relPath, input.promptContent);
        if (this.personaWriteJournal) {
          this.personaWriteJournal.push({ relPath, botId, created: !existedBefore });
        }
        promptDocId = nextId("doc");
        this.db
          .prepare(
            `INSERT INTO sf_docs (doc_id, project_id, scope_kind, scope_id, path, title, kind, version, sha256, status, created_at, updated_at)
             VALUES (?, NULL, 'bot', ?, ?, ?, 'skill', ?, ?, 'active', ?, ?)`,
          )
          .run(promptDocId, botId, relPath, `${existing.name} 人格提示词 v${nextVersion}`, nextVersion, written.rawSha256, now, now);
      }

      this.db
        .prepare(
          `INSERT INTO sf_bot_versions
           (version_id, bot_id, version, prompt_doc_id, spec_json, when_text, expected_text, avoid_text, avoid_frozen, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          nextId("botVersion"),
          botId,
          nextVersion,
          promptDocId,
          specJson,
          nextWhen,
          nextExpected,
          nextAvoid,
          existing.avoidFrozen ? 1 : 0,
          actorId,
          now,
        );

      this.db
        .prepare(
          `UPDATE sf_bots SET active_version = ?, persona_ref = COALESCE(?, persona_ref), last_seen_at = ?
           WHERE bot_id = ?`,
        )
        .run(nextVersion, input.personaRef ?? null, now, botId);
    });

    return this.getBotDetail(botId);
  }

  freezeBotAvoid(botId: string, actorId: string): BotDetailView | null {
    const existing = this.getBotDetail(botId);
    if (!existing) return null;
    if (existing.avoidFrozen) return existing;
    const now = nowIso();
    inImmediateTx(this.db, () => {
      this.db
        .prepare("UPDATE sf_bots SET avoid_frozen = 1, avoid_frozen_at = ?, avoid_frozen_by = ? WHERE bot_id = ?")
        .run(now, actorId, botId);
      this.db
        .prepare("UPDATE sf_bot_versions SET avoid_frozen = 1 WHERE bot_id = ? AND version = ?")
        .run(botId, existing.activeVersion);
    });
    return this.getBotDetail(botId);
  }

  setFlagshipBot(botId: string): BotDetailView | null {
    const target = this.db.prepare("SELECT bot_id, status, kind FROM sf_bots WHERE bot_id = ?").get(botId);
    if (!target || String(target.status) !== "active") return null;
    if (String(target.kind) === "tool_carrier") {
      throw new Error("TOOL_CARRIER_FLAGSHIP_FORBIDDEN: 工具载体 BOT 不能成为旗舰 BOT");
    }
    inImmediateTx(this.db, () => {
      this.db.prepare("UPDATE sf_bots SET is_flagship = 0 WHERE is_flagship = 1").run();
      this.db.prepare("UPDATE sf_bots SET is_flagship = 1 WHERE bot_id = ?").run(botId);
    });
    return this.getBotDetail(botId);
  }

  // ── Single-Writer Operations ───────────────────────────────────────────────

  /**
   * Acquires or renews the single-writer lease for whole-package BOT configuration mutations
   * (persona/red-line edits, function mount/unmount, BOT version switch, flagship switch).
   * Memory writes are append-only and intentionally bypass `sf_bot_writers`.
   */
  acquireBotWriter(botId: string, sessionUid: string, ttlMs: number = 30 * 60 * 1000): {
    readonly ok: true;
    readonly writer: BotWriterView;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const now = nowIso();
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    const current = this.getActiveWriter(botId);
    if (current) {
      if (current.sessionUid === sessionUid) {
        this.db
          .prepare("UPDATE sf_bot_writers SET heartbeat_at = ?, expires_at = ? WHERE writer_id = ?")
          .run(now, expiresAt, current.writerId);
        return { ok: true, writer: this.getActiveWriter(botId)! };
      }
      return {
        ok: false,
        code: "BOT_WRITER_BUSY",
        message: `BOT ${botId} 当前由会话 ${current.sessionUid} 占用写入，需显式交接或等待过期接管`,
      };
    }

    const writerId = nextId("botWriter");
    this.db
      .prepare(
        `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(writerId, botId, sessionUid, now, now, expiresAt);
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  transferBotWriter(
    botId: string,
    fromSessionUid: string,
    toSessionUid: string,
    reason: string,
    ttlMs: number = 30 * 60 * 1000,
  ): { readonly ok: true; readonly writer: BotWriterView } | { readonly ok: false; readonly code: string; readonly message: string } {
    const current = this.getActiveWriter(botId);
    if (!current || current.sessionUid !== fromSessionUid) {
      return {
        ok: false,
        code: "BOT_WRITER_NOT_HOLDER",
        message: `会话 ${fromSessionUid} 并非 BOT ${botId} 的当前活跃写入会话`,
      };
    }
    const now = nowIso();
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_bot_writers
           SET status = 'transferred_out', released_at = ?, release_reason = ?
           WHERE writer_id = ?`,
        )
        .run(now, reason || `transferred_to:${toSessionUid}`, current.writerId);

      this.db
        .prepare(
          `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(nextId("botWriter"), botId, toSessionUid, now, now, expiresAt);
    });
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  takeoverBotWriter(
    botId: string,
    toSessionUid: string,
    reason: string,
    force: boolean = false,
    ttlMs: number = 30 * 60 * 1000,
  ): { readonly ok: true; readonly writer: BotWriterView } | { readonly ok: false; readonly code: string; readonly message: string } {
    const current = this.getActiveWriter(botId);
    const now = nowIso();
    if (current && !force) {
      const isExpired = current.expiresAt !== null && current.expiresAt <= now;
      if (!isExpired) {
        return {
          ok: false,
          code: "BOT_WRITER_NOT_EXPIRED",
          message: `当前写入占用尚未过期（expiresAt=${String(current.expiresAt)}），拒绝未授权抢占`,
        };
      }
    }
    const expiresAt = new Date(Date.now() + Math.max(1000, ttlMs)).toISOString();
    inImmediateTx(this.db, () => {
      if (current) {
        this.db
          .prepare(
            `UPDATE sf_bot_writers
             SET status = 'transferred_out', released_at = ?, release_reason = ?
             WHERE writer_id = ?`,
          )
          .run(now, reason || (force ? "owner_forced_takeover" : "expired_takeover"), current.writerId);
      }
      this.db
        .prepare(
          `INSERT INTO sf_bot_writers (writer_id, bot_id, session_uid, status, acquired_at, heartbeat_at, expires_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?)`,
        )
        .run(nextId("botWriter"), botId, toSessionUid, now, now, expiresAt);
    });
    return { ok: true, writer: this.getActiveWriter(botId)! };
  }

  /**
   * Release the active single-writer lease without granting it to a successor.
   * `fromSessionUid` must still match the holder: a stale panel action must not
   * release a lease that has just been transferred elsewhere. No new active
   * row is inserted — the partial unique index stays free for the next real
   * session to acquire. The historical terminal status value is reused because
   * `sf_bot_writers.status` only allows ('active','transferred_out'); the
   * release is recorded in `released_at` / `release_reason`.
   */
  releaseBotWriter(botId: string, fromSessionUid: string, reason: string): {
    readonly ok: true;
    readonly writer: BotWriterView;
  } | {
    readonly ok: false;
    readonly code: string;
    readonly message: string;
  } {
    const current = this.getActiveWriter(botId);
    if (!current) {
      return {
        ok: false,
        code: "BOT_WRITER_NOT_HELD",
        message: `BOT ${botId} 当前没有可释放的编辑权限`,
      };
    }
    if (!fromSessionUid || current.sessionUid !== fromSessionUid) {
      return {
        ok: false,
        code: "BOT_WRITER_NOT_HOLDER",
        message: `会话 ${fromSessionUid} 当前不持有 BOT ${botId} 的编辑权限`,
      };
    }
    const now = nowIso();
    const releaseReason = reason.trim() || "owner_panel_release";
    this.db
      .prepare(
        `UPDATE sf_bot_writers
         SET status = 'transferred_out', released_at = ?, release_reason = ?
         WHERE writer_id = ? AND status = 'active'`,
      )
      .run(now, releaseReason, current.writerId);
    return {
      ok: true,
      writer: { ...current, status: "transferred_out", releasedAt: now, releaseReason },
    };
  }

  // ── Mount / Unmount BOT x Function ────────────────────────────────────────

  /** Read the Function + current-revision publication state used by the mount hard guard. */
  private readFunctionMountPublishState(functionId: string): FunctionMountPublishState | null {
    const row = this.db
      .prepare(
        `SELECT f.function_id, f.status AS function_status, f.current_revision_id, r.status AS revision_status
           FROM sf_functions f
           LEFT JOIN sf_function_revisions r ON r.revision_id = f.current_revision_id
          WHERE f.function_id = ?`,
      )
      .get(functionId);
    if (!row) return null;
    const functionStatus = String(row.function_status ?? "");
    const currentRevisionId = strOrNull(row.current_revision_id);
    const revisionStatus = strOrNull(row.revision_status);
    return {
      functionId: String(row.function_id),
      functionStatus,
      currentRevisionId,
      revisionStatus,
      published:
        functionStatus === "published"
        && currentRevisionId !== null
        && revisionStatus === "published",
    };
  }

  /**
   * Narrow bootstrap exemption for the shipped first-run factory preset ONLY.
   *
   * A brand-new empty database is seeded once by `applyFactoryPresetOnFirstRun()` (actor
   * `"factory-preset"`): it intentionally mounts three NOT-yet-published role functions
   * (security-audit: review, release-canary: draft, delivery-retro: draft) alongside the six
   * published ones — that contract is locked by the existing factory-preset verification suite.
   * Existing databases are never touched by that path (it is a no-op once any bot/function exists
   * or once the `factory_preset_v1` marker is present).
   *
   * The exemption is derived from persisted rows inside the same immediate transaction — not from
   * the caller-supplied `actorId` alone — so an owner API call passing `actor="factory-preset"`
   * can never widen it:
   *   - the `factory_preset_v1` marker is still absent (first-run seeding is in progress);
   *   - the BOT row was created by `factory-preset`;
   *   - the Function's `create` op was recorded with actor `factory-preset`;
   *   - the Function is owned by that very BOT (`owner_bot_id = bot_id`).
   * After the preset transaction commits the marker exists and every new unpublished mount is
   * hard-rejected with FUNCTION_NOT_PUBLISHED.
   */
  private isFactoryPresetBootstrapMount(botId: string, functionId: string, actorId: string): boolean {
    if (actorId !== "factory-preset") return false;
    const marker = this.db
      .prepare("SELECT 1 AS hit FROM sf_settings_kv WHERE key = 'factory_preset_v1' LIMIT 1")
      .get();
    if (marker) return false;
    const bot = this.db.prepare("SELECT created_by FROM sf_bots WHERE bot_id = ?").get(botId);
    if (!bot || String(bot.created_by ?? "") !== "factory-preset") return false;
    const fn = this.db.prepare("SELECT owner_bot_id FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!fn || String(fn.owner_bot_id ?? "") !== botId) return false;
    const createOp = this.db
      .prepare(
        "SELECT 1 AS hit FROM sf_function_ops WHERE function_id = ? AND op = 'create' AND actor = 'factory-preset' LIMIT 1",
      )
      .get(functionId);
    return Boolean(createOp);
  }

  mountBotFunction(botId: string, functionId: string, note: string, actorId: string): boolean {
    return inImmediateTx(this.db, () => {
      const bot = this.db.prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ?").get(botId);
      const fn = this.db.prepare("SELECT function_id FROM sf_functions WHERE function_id = ?").get(functionId);
      if (!bot || !fn) return false;
      const already = this.db
        .prepare("SELECT bot_id FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL")
        .get(botId, functionId);
      // An already-active mount is an idempotent no-op: legacy non-published mount rows stay as-is
      // (never deleted) and this call creates no new mount.
      if (already) return true;

      // P0-10 hard guard: validate the Function + current-revision publication state inside the
      // same immediate transaction before inserting any new mount row.
      const publishState = this.readFunctionMountPublishState(functionId);
      if (!publishState) return false;
      if (!publishState.published && !this.isFactoryPresetBootstrapMount(botId, functionId, actorId)) {
        throw new FunctionNotPublishedError(publishState);
      }

      this.db
        .prepare(
          `INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(botId, functionId, nowIso(), actorId, note);
      return true;
    });
  }

  unmountBotFunction(botId: string, functionId: string, actorId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE sf_bot_functions
         SET unmounted_at = ?, unmounted_by = ?
         WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL`,
      )
      .run(nowIso(), actorId, botId, functionId);
    return Number(res.changes) > 0;
  }

  /**
   * Server-internal mount for the owner-confirmed native preset replacement ONLY. The shipped
   * first-run factory preset intentionally mounts three not-yet-published role functions
   * (`security-audit`: review, `release-canary`: draft, `delivery-retro`: draft) so each partner
   * owns exactly one mount; the replacement of an existing database preserves that contract.
   *
   * Not reachable from HTTP and never a generic bypass: the public `mountBotFunction` above keeps
   * its `FUNCTION_NOT_PUBLISHED` hard guard, and no route accepts an exemption flag. Only
   * `SuperfishEngine.replaceNativePreset` (explicit `{ confirmed: true }` human gate) calls this.
   */
  mountBotFunctionForNativePreset(botId: string, functionId: string, note: string, actorId: string): boolean {
    return inImmediateTx(this.db, () => {
      const bot = this.db.prepare("SELECT bot_id FROM sf_bots WHERE bot_id = ?").get(botId);
      const fn = this.db.prepare("SELECT function_id FROM sf_functions WHERE function_id = ?").get(functionId);
      if (!bot || !fn) return false;
      const already = this.db
        .prepare("SELECT bot_id FROM sf_bot_functions WHERE bot_id = ? AND function_id = ? AND unmounted_at IS NULL")
        .get(botId, functionId);
      if (already) return true;
      this.db
        .prepare(
          `INSERT INTO sf_bot_functions (bot_id, function_id, mounted_at, mounted_by, note)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(botId, functionId, nowIso(), actorId, note);
      return true;
    });
  }

  // ── Function Queries & Mutations ──────────────────────────────────────────

  private loadRevisionSteps(revisionId: string): FunctionStepView[] {
    return this.db
      .prepare("SELECT * FROM sf_function_steps WHERE revision_id = ? ORDER BY ordinal ASC")
      .all(revisionId)
      .map((s) => ({
        stepId: String(s.step_id),
        revisionId: String(s.revision_id),
        ordinal: Number(s.ordinal),
        title: String(s.title),
        instruction: String(s.instruction),
        acceptance: String(s.acceptance),
        evidenceRequired: Number(s.evidence_required) === 1,
      }));
  }

  private mapRevisionRow(
    r: Record<string, unknown>,
    steps?: readonly FunctionStepView[],
  ): FunctionRevisionView {
    const revisionId = String(r.revision_id);
    return {
      revisionId,
      functionId: String(r.function_id),
      revision: Number(r.revision),
      status: String(r.status) as FunctionRevisionStatus,
      body: String(r.body ?? ""),
      whyChange: String(r.why_change ?? ""),
      rootCause: String(r.root_cause ?? ""),
      gatesJson: parseJsonSafe<Record<string, unknown>>(r.gates_json, {}),
      predictionJson: parseJsonSafe<Record<string, unknown>>(r.prediction_json, {}),
      observedJson: parseJsonSafe<Record<string, unknown>>(r.observed_json, {}),
      contextJson: parseJsonSafe<Record<string, unknown>>(r.context_json, {}),
      utilityJson: parseJsonSafe<Record<string, unknown>>(r.utility_json, {}),
      memEntryId: strOrNull(r.mem_entry_id),
      admissionId: strOrNull(r.admission_id),
      approvalId: strOrNull(r.approval_id),
      proposedBy: String(r.proposed_by ?? "system"),
      createdAt: String(r.proposed_at),
      decidedBy: strOrNull(r.decided_by),
      decidedAt: strOrNull(r.decided_at),
      publishedAt: strOrNull(r.published_at),
      steps: steps ?? this.loadRevisionSteps(revisionId),
    };
  }

  private insertStepsForRevision(revisionId: string, steps: readonly FunctionStepDraft[]): void {
    const insStep = this.db.prepare(
      `INSERT INTO sf_function_steps (step_id, revision_id, ordinal, title, instruction, acceptance, evidence_required)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    const usedOrdinals = new Set<number>();
    let nextAutoOrdinal = 1;
    for (let i = 0; i < steps.length; i += 1) {
      const s = steps[i]!;
      let ord = typeof s.ordinal === "number" && Number.isFinite(s.ordinal) && s.ordinal >= 1
        ? Math.floor(s.ordinal)
        : nextAutoOrdinal;
      while (usedOrdinals.has(ord)) ord += 1;
      usedOrdinals.add(ord);
      nextAutoOrdinal = Math.max(nextAutoOrdinal, ord + 1);
      const title = s.title.trim().slice(0, 200) || `Step ${ord}`;
      const instruction = s.instruction.trim() || title;
      const acceptance = s.acceptance.trim() || "步骤已完成且有可核查产物";
      insStep.run(
        nextId("funcStep"),
        revisionId,
        ord,
        title,
        instruction,
        acceptance,
        s.evidenceRequired !== false ? 1 : 0,
      );
    }
  }

  /**
   * Shared transactional helper inserting a `sf_function_revisions` row and all its `sf_function_steps`.
   * Caller must hold an active transaction on `this.db`.
   */
  private insertRevisionWithSteps(params: {
    readonly revisionId?: string;
    readonly functionId: string;
    readonly revision: number;
    readonly body: string;
    readonly steps: readonly FunctionStepDraft[];
    readonly status: FunctionRevisionStatus;
    readonly actorId: string;
    readonly now: string;
    readonly whyChange?: string;
    readonly rootCause?: string;
    readonly predictionJson?: Record<string, unknown>;
    /** @deprecated v2.9 — ignored. Caller-supplied gate evidence is never persisted; the server
     *  computes and writes the truthful snapshot at publish time. Kept only for source compat. */
    readonly gatesJson?: Record<string, unknown>;
    readonly coversJson?: readonly string[];
    readonly doesNotCoverJson?: readonly string[];
    readonly boundarySnapshotAt?: string | null;
    readonly contextJson?: Record<string, unknown>;
    readonly memEntryId?: string | null;
    readonly approvalId?: string | null;
    readonly publishedAt?: string | null;
    readonly decidedBy?: string | null;
    readonly decidedAt?: string | null;
  }): string {
    const revId = params.revisionId ?? nextId("funcRevision");
    this.db
      .prepare(
        `INSERT INTO sf_function_revisions
         (revision_id, function_id, revision, body, body_hash, steps_hash, status,
          gates_json, root_cause, why_change, prediction_json, observed_json, context_json, utility_json,
          approval_id, mem_entry_id, proposed_by, proposed_at, decided_by, decided_at, published_at,
          covers_json, does_not_cover_json, boundary_snapshot_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, '{}', ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revId,
        params.functionId,
        params.revision,
        params.body,
        computeRevisionBodyHash(params.body),
        computeStepsHash(params.steps),
        params.status,
        (params.rootCause ?? "").trim(),
        (params.whyChange ?? "").trim(),
        JSON.stringify(params.predictionJson ?? {}),
        JSON.stringify(params.contextJson ?? {}),
        params.approvalId ?? null,
        params.memEntryId ?? null,
        params.actorId,
        params.now,
        params.decidedBy ?? null,
        params.decidedAt ?? null,
        params.publishedAt ?? null,
        JSON.stringify(params.coversJson ?? []),
        JSON.stringify(params.doesNotCoverJson ?? []),
        params.boundarySnapshotAt ?? null,
      );

    this.insertStepsForRevision(revId, params.steps);
    return revId;
  }

  getFunctionRevision(revisionId: string): FunctionRevisionView | null {
    const row = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    return row ? this.mapRevisionRow(row) : null;
  }

  /**
   * Returns active/review/published function IDs whose revisions reference `entryId`
   * via `mem_entry_id` or `context_json.memEntryIds`.
   */
  findFunctionsReferencingMemory(entryId: string): readonly string[] {
    const clean = entryId.trim();
    if (!clean) return [];
    const likePattern = `%${escapeLikePattern(clean)}%`;
    const rows = this.db
      .prepare(
        `SELECT DISTINCT f.function_id, r.mem_entry_id, r.context_json
         FROM sf_functions f
         JOIN sf_function_revisions r ON r.function_id = f.function_id
         WHERE f.status IN ('published', 'review', 'draft')
           AND (r.mem_entry_id = ? OR r.context_json LIKE ? ESCAPE '\\')`,
      )
      .all(clean, likePattern);

    const matched = new Set<string>();
    for (const r of rows) {
      if (strOrNull(r.mem_entry_id) === clean) {
        matched.add(String(r.function_id));
        continue;
      }
      const ctx = parseJsonSafe<Record<string, unknown>>(r.context_json, {});
      const list = Array.isArray(ctx.memEntryIds) ? ctx.memEntryIds : [];
      if (list.some((id) => String(id).trim() === clean)) {
        matched.add(String(r.function_id));
      }
    }
    return [...matched];
  }

  listFunctions(filter?: { readonly status?: FunctionStatus }): readonly FunctionBriefView[] {
    const sql = filter?.status
      ? "SELECT * FROM sf_functions WHERE status = ? ORDER BY updated_at DESC"
      : `SELECT * FROM sf_functions
         ORDER BY CASE status WHEN 'published' THEN 0 WHEN 'review' THEN 1 WHEN 'draft' THEN 2 WHEN 'blocked' THEN 3 ELSE 4 END, updated_at DESC`;
    const rows = filter?.status ? this.db.prepare(sql).all(filter.status) : this.db.prepare(sql).all();
    if (rows.length === 0) return [];
    const stats = this.loadFunctionBriefStatsBatch();
    return rows.map((r) => this.mapFunctionBrief(r, stats));
  }

  getFunctionDetail(functionIdOrSlug: string): FunctionDetailView | null {
    const r =
      this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionIdOrSlug)
      ?? this.db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(functionIdOrSlug);
    if (!r) return null;

    const fnId = String(r.function_id);
    const revId = strOrNull(r.current_revision_id);
    const revRows = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE function_id = ? ORDER BY revision DESC")
      .all(fnId);
    const revStepsByRevId = new Map<string, FunctionStepView[]>();
    if (revRows.length > 0) {
      const revIds = revRows.map((rr) => String(rr.revision_id));
      const ph = revIds.map(() => "?").join(", ");
      for (const s of this.db
        .prepare(`SELECT * FROM sf_function_steps WHERE revision_id IN (${ph}) ORDER BY revision_id ASC, ordinal ASC`)
        .all(...revIds)) {
        const rid = String(s.revision_id);
        const arr = revStepsByRevId.get(rid) ?? [];
        arr.push({
          stepId: String(s.step_id),
          revisionId: rid,
          ordinal: Number(s.ordinal),
          title: String(s.title),
          instruction: String(s.instruction),
          acceptance: String(s.acceptance),
          evidenceRequired: Number(s.evidence_required) === 1,
        });
        revStepsByRevId.set(rid, arr);
      }
    }
    const revisions: FunctionRevisionView[] = revRows.map((rr) =>
      this.mapRevisionRow(rr, revStepsByRevId.get(String(rr.revision_id)) ?? []),
    );

    const revRow = revId
      ? revRows.find((rr) => String(rr.revision_id) === revId)
      : revRows[0];

    const effectiveRevId = revRow ? String(revRow.revision_id) : revId;
    const steps: FunctionStepView[] = effectiveRevId
      ? (revStepsByRevId.get(effectiveRevId) ?? this.loadRevisionSteps(effectiveRevId))
      : [];

    const cases: FunctionCaseView[] = this.db
      .prepare("SELECT * FROM sf_function_cases WHERE function_id = ? ORDER BY created_at DESC")
      .all(fnId)
      .map((c) => ({
        caseId: String(c.case_id),
        functionId: String(c.function_id),
        kind: String(c.kind) as FunctionCaseKind,
        sourceKind: String(c.source_kind) as FunctionCaseSource,
        sourceRef: String(c.source_ref ?? ""),
        title: String(c.title),
        input: parseJsonSafe<Record<string, unknown>>(c.input_json, {}),
        expectedBehavior: String(c.expected_behavior ?? ""),
        avoidBehavior: String(c.avoid_behavior ?? ""),
        status: String(c.status) as "active" | "archived",
        createdBy: String(c.created_by ?? "system"),
        createdAt: String(c.created_at),
      }));

    const mountedBots = this.db
      .prepare(
        `SELECT DISTINCT b.bot_id, b.name, b.is_flagship
         FROM sf_bots b
         JOIN sf_bot_functions bf ON bf.bot_id = b.bot_id
         WHERE bf.function_id = ? AND bf.unmounted_at IS NULL
         ORDER BY b.is_flagship DESC, b.name ASC`,
      )
      .all(fnId)
      .map((b) => ({
        botId: String(b.bot_id),
        name: String(b.name),
        isFlagship: Number(b.is_flagship) === 1,
      }));

    return {
      functionId: fnId,
      slug: String(r.slug),
      name: String(r.name),
      summary: String(r.summary),
      level: String(r.level) as FunctionLevel,
      status: String(r.status) as FunctionStatus,
      revision: Number(r.revision),
      currentRevisionId: effectiveRevId,
      covers: parseJsonSafe<string[]>(r.covers_json, []),
      doesNotCover: parseJsonSafe<string[]>(r.does_not_cover_json, []),
      skillRef: strOrNull(r.skill_ref),
      originRoleKey: strOrNull(r.origin_role_key),
      ownerBotId: strOrNull(r.owner_bot_id),
      failureStreak: Number(r.failure_streak ?? 0),
      blockedReason: strOrNull(r.blocked_reason),
      body: revRow ? String(revRow.body ?? "") : "",
      steps,
      cases,
      mountedBots,
      revisions,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listPublishedFunctionsDetailed(): readonly FunctionDetailView[] {
    const rows = this.db
      .prepare("SELECT function_id FROM sf_functions WHERE status = 'published' ORDER BY slug ASC")
      .all();
    const out: FunctionDetailView[] = [];
    for (const r of rows) {
      const detail = this.getFunctionDetail(String(r.function_id));
      if (detail) out.push(detail);
    }
    return out;
  }

  createFunction(input: CreateFunctionInput, actorId: string): FunctionDetailView {
    const slug = normalizeSkillSlug(input.slug || input.name);
    if (!slug || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
      throw Object.assign(
        new Error("唯一标识需为 2–64 位小写字母或数字，可用单个短横线分隔（例如 layout-review）"),
        { code: "INVALID_FUNCTION_SLUG" },
      );
    }
    if (this.db.prepare("SELECT 1 FROM sf_functions WHERE slug = ?").get(slug)) {
      throw Object.assign(new Error("唯一标识已被其它职能占用，请换一个标识"), { code: "FUNCTION_SLUG_CONFLICT" });
    }
    const fnId = nextId("func");
    const revId = nextId("funcRevision");
    const now = nowIso();
    const status = input.status ?? "draft";
    const body = input.body?.trim() || `# ${input.name.trim()}\n\n${input.summary.trim()}`;
    const steps = input.steps ?? [];
    const covers = [...(input.covers ?? [])];
    const doesNotCover = [...(input.doesNotCover ?? [])];

    try {
      inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sf_functions
           (function_id, slug, name, summary, level, status, revision, current_revision_id,
            covers_json, does_not_cover_json, skill_ref, owner_bot_id, failure_streak, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          fnId,
          slug,
          input.name.trim().slice(0, 64),
          input.summary.trim(),
          input.level ?? "L2",
          status,
          revId,
          JSON.stringify(covers),
          JSON.stringify(doesNotCover),
          `skill:${slug}`,
          input.ownerBotId ?? null,
          now,
          now,
        );

      this.insertRevisionWithSteps({
        revisionId: revId,
        functionId: fnId,
        revision: 1,
        body,
        steps,
        status: status === "published" ? "published" : "draft",
        actorId,
        now,
        publishedAt: status === "published" ? now : null,
        decidedBy: status === "published" ? actorId : null,
        decidedAt: status === "published" ? now : null,
        coversJson: covers,
        doesNotCoverJson: doesNotCover,
        boundarySnapshotAt: now,
      });

      if (status === "published") {
        // v2.9 — first publish runs the SAME server-side four-gate evaluator. Cold start is only
        // tolerated because there is no live baseline; structure / size failures still block and
        // roll the whole creation back.
        const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(fnId)!;
        const revRow = this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(revId)!;
        const ready = this.evaluateRevisionPublishReadiness(fnRow, revRow, {
          trustedProposalKind: "improve",
          requirePrediction: false,
          predictionFirst: false,
          evaluatedAt: now,
          firstPublish: true,
        });
        this.db
          .prepare("UPDATE sf_function_revisions SET gates_json = ? WHERE revision_id = ?")
          .run(JSON.stringify(ready.gatesJson), revId);
      }

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'create', ?, 1, ?, ?)`,
        )
        .run(nextId("funcOp"), fnId, actorId, JSON.stringify({ slug, status }), now);
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/UNIQUE constraint failed: sf_functions\.slug/i.test(message)) {
        throw Object.assign(new Error("唯一标识已被其它职能占用，请换一个标识"), { code: "FUNCTION_SLUG_CONFLICT" });
      }
      throw error;
    }

    return this.getFunctionDetail(fnId)!;
  }

  importFunctionPackage(pkg: FunctionPackage, actorId: string, publishImmediately: boolean = false): FunctionDetailView {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(pkg.slug);
    if (!existing) {
      return this.createFunction(
        {
          slug: pkg.slug,
          name: pkg.name,
          summary: pkg.summary,
          level: pkg.level,
          covers: pkg.covers,
          doesNotCover: pkg.doesNotCover,
          body: pkg.body,
          steps: pkg.steps,
          status: publishImmediately ? "published" : "review",
        },
        actorId,
      );
    }

    const fnId = String(existing.function_id);
    const maxRevRow = this.db
      .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
      .get(fnId);
    const nextRev = Math.max(Number(existing.revision ?? 0), Number(maxRevRow?.mv ?? 0)) + 1;
    const revId = nextId("funcRevision");
    const now = nowIso();

    inImmediateTx(this.db, () => {
      // v2.9 — an existing slug NEVER auto-publishes. The imported package always lands as a
      // private draft revision; the live revision / status / metadata stay untouched. With
      // `publishImmediately=true` the draft is then evaluated by the unified gate inside this same
      // transaction; any gate failure throws FunctionAdmissionError and rolls the draft back.
      this.insertRevisionWithSteps({
        revisionId: revId,
        functionId: fnId,
        revision: nextRev,
        body: pkg.body,
        steps: pkg.steps,
        status: "draft",
        actorId,
        now,
        contextJson: {
          covers: [...pkg.covers],
          doesNotCover: [...pkg.doesNotCover],
          proposalKind: "import",
        },
        coversJson: pkg.covers,
        doesNotCoverJson: pkg.doesNotCover,
        boundarySnapshotAt: now,
      });

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'import', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          nextRev,
          JSON.stringify({
            slug: pkg.slug,
            stepCount: pkg.steps.length,
            revisionId: revId,
            mode: publishImmediately ? "draft_then_publish" : "draft_only",
            status: "draft",
          }),
          now,
        );

      if (publishImmediately) {
        const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(fnId)!;
        const revRow = this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(revId)!;
        const ready = this.evaluateRevisionPublishReadiness(fnRow, revRow, {
          trustedProposalKind: "improve",
          requirePrediction: false,
          predictionFirst: false,
          evaluatedAt: now,
          messageSuffix:
            "已上线职能的包导入不会直接发布：请以 publish=false 导入草案，补齐 active 验收案例并调用 superfish_record_function_outcome（带 revisionId）回报试运行样本后，再经发布闸口发布",
        });
        // Only reachable for an existing slug that has no live published revision yet (cold start).
        this.applyPublishedRevisionInTx({
          fnRow,
          revRow,
          actorId,
          now,
          gatesJson: ready.gatesJson,
          nextCovers: pkg.covers.map(String),
          nextDoesNotCover: pkg.doesNotCover.map(String),
          nextFunctionStatus: "published",
          updateMetadata: {
            name: pkg.name.slice(0, 64),
            summary: pkg.summary,
            level: pkg.level,
          },
          opAction: "revision_published_via_import",
          opPayload: { via: "import_publish", approvalId: null },
        });
      }
    });

    return this.getFunctionDetail(fnId)!;
  }

  /**
   * Creates a new `draft` revision (`MAX(revision) + 1`) on an existing function
   * WITHOUT altering the currently live `current_revision_id` or `sf_functions.status`.
   */
  createFunctionRevisionDraft(
    functionId: string,
    input: CreateFunctionRevisionDraftInput,
    actorId: string,
  ): FunctionRevisionView | null {
    const fn = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!fn) return null;
    const now = nowIso();
    const maxRevRow = this.db
      .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
      .get(functionId);
    const nextRev = Math.max(Number(fn.revision ?? 0), Number(maxRevRow?.mv ?? 0)) + 1;

    const cleanMemEntryIds = (input.memEntryIds ?? [])
      .map((id) => String(id).trim())
      .filter(Boolean);
    const memEntryId =
      typeof input.memEntryId === "string" && input.memEntryId.trim().length > 0
        ? input.memEntryId.trim()
        : (cleanMemEntryIds[0] ?? null);
    const mergedContext: Record<string, unknown> = {
      // v2.9 R1 — caller-editable contextJson cannot plant gate/merge/retirement policy keys.
      ...stripReservedDraftContextKeys(input.contextJson),
      ...(input.proposalKind ? { proposalKind: input.proposalKind } : {}),
      ...(input.mergeSourceIds && input.mergeSourceIds.length > 0 ? { mergeSourceIds: [...input.mergeSourceIds] } : {}),
      ...(input.mergeStrategy ? { mergeStrategy: input.mergeStrategy } : {}),
      ...(cleanMemEntryIds.length > 0 ? { memEntryIds: cleanMemEntryIds } : {}),
      ...(input.covers !== undefined ? { covers: [...input.covers] } : {}),
      ...(input.doesNotCover !== undefined ? { doesNotCover: [...input.doesNotCover] } : {}),
    };

    // v2.9 — draft-private boundary snapshot: explicit input covers / contextJson.covers /
    // otherwise the target function's current boundary. Caller-supplied gatesJson is IGNORED.
    const fnCovers = parseJsonSafe<string[]>(fn.covers_json, []);
    const fnDoesNotCover = parseJsonSafe<string[]>(fn.does_not_cover_json, []);
    const ctxCovers =
      input.covers !== undefined
        ? [...input.covers]
        : Array.isArray(mergedContext.covers)
          ? mergedContext.covers.map(String)
          : fnCovers;
    const ctxDoesNotCover =
      input.doesNotCover !== undefined
        ? [...input.doesNotCover]
        : Array.isArray(mergedContext.doesNotCover)
          ? mergedContext.doesNotCover.map(String)
          : fnDoesNotCover;

    const revId = inImmediateTx(this.db, () => {
      const createdRevId = this.insertRevisionWithSteps({
        functionId,
        revision: nextRev,
        body: input.body,
        steps: input.steps ?? [],
        status: "draft",
        actorId,
        now,
        whyChange: input.whyChange,
        rootCause: input.rootCause,
        predictionJson: input.predictionJson,
        contextJson: mergedContext,
        memEntryId,
        coversJson: ctxCovers,
        doesNotCoverJson: ctxDoesNotCover,
        boundarySnapshotAt: now,
      });

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          functionId,
          actorId,
          nextRev,
          JSON.stringify({
            action: "revision_draft_created",
            revisionId: createdRevId,
            revision: nextRev,
            proposalKind: input.proposalKind ?? "improve",
            memEntryId,
          }),
          now,
        );
      return createdRevId;
    });

    return this.getFunctionRevision(revId);
  }

  /**
   * Full-field human edit of a `draft` or `proposed` revision (`body`, `steps`, `covers`,
   * `doesNotCover`, `whyChange`, `rootCause`, `predictionJson`, `gatesJson`, `contextJson`).
   * Hard-rejects editing `published` (or any non-editable) revisions with `PUBLISHED_REVISION_IMMUTABLE`.
   */
  updateFunctionRevisionDraft(
    revisionId: string,
    patch: UpdateFunctionRevisionDraftPatch,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft" && status !== "proposed") {
      return {
        ok: false,
        code: "PUBLISHED_REVISION_IMMUTABLE",
        message: `职能修订版本 ${revisionId} 当前状态为 ${status}（不可直接原地编辑，请先新建草案修订）`,
      };
    }

    const now = nowIso();
    const fnId = String(revRow.function_id);
    const revNum = Number(revRow.revision);
    const nextBody = patch.body !== undefined ? patch.body : String(revRow.body ?? "");
    const nextWhy = patch.whyChange !== undefined ? patch.whyChange.trim() : String(revRow.why_change ?? "");
    const nextRootCause = patch.rootCause !== undefined ? patch.rootCause.trim() : String(revRow.root_cause ?? "");
    const nextPrediction = patch.predictionJson !== undefined
      ? patch.predictionJson
      : parseJsonSafe<Record<string, unknown>>(revRow.prediction_json, {});
    // v2.9 — `patch.gatesJson` is deliberately IGNORED: gate evidence is server-derived at publish.
    const prevContext = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    const nextContext: Record<string, unknown> = {
      ...prevContext,
      // v2.9 R1 — same reserved-key strip on edit: a PATCH cannot overwrite controlled fields.
      ...stripReservedDraftContextKeys(patch.contextJson),
      ...(patch.covers !== undefined ? { covers: [...patch.covers] } : {}),
      ...(patch.doesNotCover !== undefined ? { doesNotCover: [...patch.doesNotCover] } : {}),
      lastEditedBy: actorId,
      lastEditedAt: now,
    };
    const nextCoversSnapshot = Array.isArray(nextContext.covers)
      ? nextContext.covers.map(String)
      : parseJsonSafe<string[]>(revRow.covers_json, []);
    const nextDoesNotCoverSnapshot = Array.isArray(nextContext.doesNotCover)
      ? nextContext.doesNotCover.map(String)
      : parseJsonSafe<string[]>(revRow.does_not_cover_json, []);

    const existingSteps = this.loadRevisionSteps(revisionId);
    const nextStepsForHash: readonly FunctionStepDraft[] =
      patch.steps !== undefined
        ? patch.steps
        : existingSteps.map((s) => ({
            ordinal: s.ordinal,
            title: s.title,
            instruction: s.instruction,
            acceptance: s.acceptance,
            evidenceRequired: s.evidenceRequired,
          }));

    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_function_revisions
           SET body = ?, body_hash = ?, steps_hash = ?, why_change = ?, root_cause = ?,
               prediction_json = ?, context_json = ?,
               covers_json = ?, does_not_cover_json = ?, boundary_snapshot_at = ?
           WHERE revision_id = ?`,
        )
        .run(
          nextBody,
          computeRevisionBodyHash(nextBody),
          computeStepsHash(nextStepsForHash),
          nextWhy,
          nextRootCause,
          JSON.stringify(nextPrediction),
          JSON.stringify(nextContext),
          JSON.stringify(nextCoversSnapshot),
          JSON.stringify(nextDoesNotCoverSnapshot),
          now,
          revisionId,
        );

      if (patch.steps !== undefined) {
        this.db.prepare("DELETE FROM sf_function_steps WHERE revision_id = ?").run(revisionId);
        this.insertStepsForRevision(revisionId, patch.steps);
      }

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          revNum,
          JSON.stringify({
            action: "revision_draft_updated",
            revisionId,
            editedSteps: patch.steps !== undefined,
            editedBody: patch.body !== undefined,
            editedCovers: patch.covers !== undefined,
            editedDoesNotCover: patch.doesNotCover !== undefined,
          }),
          now,
        );
    });

    return { ok: true, revision: this.getFunctionRevision(revisionId)! };
  }

  /**
   * Promotes a `draft` revision to `proposed` after enforcing non-empty `prediction_json`
   * (and merge strategy declaration when `proposalKind === "merge"`).
   */
  submitFunctionRevisionProposal(
    revisionId: string,
    actorId: string,
  ):
    | { readonly ok: true; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft") {
      return {
        ok: false,
        code: "REVISION_NOT_DRAFT",
        message: `仅 draft 状态的修订可提交审核（当前状态：${status}）`,
      };
    }

    const prediction = parseJsonSafe<Record<string, unknown>>(revRow.prediction_json, {});
    const hasNonEmptyPrediction = hasNonEmptyPredictionObject(prediction);
    if (!hasNonEmptyPrediction) {
      return {
        ok: false,
        code: "PREDICTION_REQUIRED",
        message: "提交职能修订提案前必须填写非空的 predictionJson（预测收益/观测指标），拒绝空预测上线",
      };
    }

    // v2.7 A7 — structure + size are decidable with ZERO external evidence (unlike replay /
    // no_regression, which need a replay digest and a live baseline). A structurally broken or
    // oversized revision should never reach a human reviewer's queue at all, so these two are
    // enforced at submit time.
    //
    // On `kind = "procedure"`: the four gates were authored for MEMORY admission, where a proposal
    // carries (kind, title, body). A Function revision has no memory `kind` and takes its title from
    // `sf_functions.name`. A Function is inherently a procedure, so it gets the 32 KiB ceiling rather
    // than the 16 KiB rule/lesson ceiling — mapping it to `procedure` is the honest fit, not a hack.
    const submitFnName = String(
      this.db.prepare("SELECT name FROM sf_functions WHERE function_id = ?").get(String(revRow.function_id))?.name ?? "",
    );
    const submitBody = String(revRow.body ?? "");
    const submitStructure = evaluateStructureGate({ kind: "procedure", title: submitFnName, body: submitBody });
    if (submitStructure.status !== "pass") {
      return {
        ok: false,
        code: "ADMISSION_STRUCTURE_FAILED",
        message: `提交前结构门未通过：${submitStructure.detail ?? "未知原因"}`,
      };
    }
    const submitSize = evaluateSizeGate({ kind: "procedure", body: submitBody });
    if (submitSize.status !== "pass") {
      return {
        ok: false,
        code: "ADMISSION_SIZE_FAILED",
        message: `提交前体量门未通过：${submitSize.detail ?? "未知原因"}`,
      };
    }

    const ctx = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    if (ctx.proposalKind === "merge") {
      const mergeStrategy = typeof ctx.mergeStrategy === "string" ? ctx.mergeStrategy.trim() : "";
      const mergeSources = Array.isArray(ctx.mergeSourceIds) ? ctx.mergeSourceIds.filter(Boolean) : [];
      if (mergeStrategy !== "deep_copy" || mergeSources.length === 0) {
        return {
          ok: false,
          code: "MERGE_STRATEGY_REQUIRED",
          message:
            "合并提案必须显式声明 mergeStrategy='deep_copy' 及非空 mergeSourceIds；"
            + "来源职能须从既有职能中选择（不允许自合并），且案例与步骤一律完整复制而非共享引用",
        };
      }
    }

    const now = nowIso();
    const fnId = String(revRow.function_id);
    const revNum = Number(revRow.revision);
    inImmediateTx(this.db, () => {
      this.db
        .prepare("UPDATE sf_function_revisions SET status = 'proposed' WHERE revision_id = ? AND status = 'draft'")
        .run(revisionId);
      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'update', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          fnId,
          actorId,
          revNum,
          JSON.stringify({ action: "revision_proposed", revisionId }),
          now,
        );
    });

    return { ok: true, revision: this.getFunctionRevision(revisionId)! };
  }

  /**
   * Human-Gate ONLY publish transition: evaluates the server-side four gates (never caller-supplied
   * gatesJson), promotes the revision to `published`, supersedes any prior `published` revision,
   * writes the real gate snapshot + boundary snapshot, and syncs `sf_functions`.
   *
   * `options.requirePrediction:false` is reserved for the flagship first-publish preset path only;
   * every normal revision publish requires a non-empty `prediction_json`.
   */
  publishFunctionRevision(
    revisionId: string,
    actorId: string,
    approvalId?: string | null,
    options?: {
      readonly requirePrediction?: boolean;
      /** TRUSTED server-side publish intent (R1): never sourced from caller-writable context. */
      readonly trustedProposalKind?: "improve" | "deprecate" | "merge";
    },
  ):
    | { readonly ok: true; readonly detail: FunctionDetailView; readonly revision: FunctionRevisionView }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const revRow = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(revisionId);
    if (!revRow) {
      return { ok: false, code: "REVISION_NOT_FOUND", message: `未找到职能修订版本：${revisionId}` };
    }
    const status = String(revRow.status);
    if (status !== "draft" && status !== "proposed" && status !== "admitted" && status !== "published") {
      return {
        ok: false,
        code: "REVISION_NOT_PUBLISHABLE",
        message: `修订版本 ${revisionId} 当前状态为 ${status}，不可直接发布`,
      };
    }

    const fnId = String(revRow.function_id);
    const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(fnId);
    if (!fnRow) {
      return { ok: false, code: "FUNCTION_NOT_FOUND", message: `未找到所属职能：${fnId}` };
    }

    // v2.9 — idempotent re-publish of the current live revision: no re-evaluation, no writes.
    if (status === "published") {
      if (strOrNull(fnRow.current_revision_id) === revisionId) {
        return {
          ok: true,
          detail: this.getFunctionDetail(fnId)!,
          revision: this.getFunctionRevision(revisionId)!,
        };
      }
      return {
        ok: false,
        code: "REVISION_NOT_PUBLISHABLE",
        message: `修订版本 ${revisionId} 已是 published 但并非当前 live 版本，不可重复发布`,
      };
    }

    const revNum = Number(revRow.revision);
    const now = nowIso();
    const ctx = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
    const trustedProposalKind = options?.trustedProposalKind ?? "improve";
    const nextCovers = Array.isArray(ctx.covers)
      ? ctx.covers.map(String)
      : parseJsonSafe<string[]>(fnRow.covers_json, []);
    const nextDoesNotCover = Array.isArray(ctx.doesNotCover)
      ? ctx.doesNotCover.map(String)
      : parseJsonSafe<string[]>(fnRow.does_not_cover_json, []);

    // Phase v2.7 (W4.3) + R1: only the explicit, trusted publish intent may RETIRE the function.
    // `context_json.proposalKind` is caller-editable and is never consulted here.
    const isDeprecateProposal = trustedProposalKind === "deprecate";
    const nextFunctionStatus: FunctionStatus = isDeprecateProposal ? "deprecated" : "published";

    let ready: {
      readonly evaluation: FunctionRevisionGateEvaluation;
      readonly blocking: readonly GateName[];
      readonly gatesJson: Record<string, unknown>;
      readonly candidateIsCurrentLive: boolean;
    };
    try {
      // v2.9 — ALL four gates are computed server-side from active cases + real observed samples.
      ready = this.evaluateRevisionPublishReadiness(fnRow, revRow, {
        trustedProposalKind,
        requirePrediction: options?.requirePrediction ?? true,
        predictionFirst: true,
        evaluatedAt: now,
      });
    } catch (err) {
      if (err instanceof FunctionAdmissionError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }

    inImmediateTx(this.db, () => {
      this.applyPublishedRevisionInTx({
        fnRow,
        revRow,
        actorId,
        now,
        approvalId: approvalId ?? null,
        gatesJson: ready.gatesJson,
        nextCovers,
        nextDoesNotCover,
        nextFunctionStatus,
        opAction: isDeprecateProposal ? "revision_published_and_deprecated" : "revision_published",
        opPayload: {
          ...(isDeprecateProposal ? { deprecated_via_proposal: true } : {}),
          approvalId: approvalId ?? null,
        },
      });
    });

    return {
      ok: true,
      detail: this.getFunctionDetail(fnId)!,
      revision: this.getFunctionRevision(revisionId)!,
    };
  }

  /**
   * Owner-confirmed native preset replacement ONLY (server-internal; no HTTP route / no public
   * engine parameter reaches this method). Replaces ONE target Function with the shipped native
   * seed:
   *
   *  - missing slug            -> created through the normal `createFunction` path (published seeds
   *                               run the first-publish four gates; review/draft seeds stay so);
   *  - existing, identical     -> untouched (`unchanged`), which makes a second replacement a no-op;
   *  - existing, different     -> a NEW revision (`MAX(revision) + 1`) carrying the seed body AND
   *                               the full `sf_function_steps` rows + `context_json.covers/doesNotCover`.
   *      * `published` target: published through the trusted internal replacement evaluation
   *        (`requirePrediction:false` + cold-start tolerance for replay/no_regression when they are
   *        merely `not_run`; structure/size and any real `fail` still block), old live revision
   *        superseded, `sf_functions` name/summary/level/covers/doesNotCover updated via
   *        `applyPublishedRevisionInTx({ updateMetadata })`;
   *      * `review` / `draft` target: stays UNPUBLISHED (revision `draft`, function status aligned
   *        to the seed) with old published revisions superseded — never auto-published.
   *
   * The whole replacement runs inside the caller's control transaction (`inImmediateTx` nests via
   * savepoints), so any failure rolls every revision/step back.
   */
  replaceFunctionForNativePreset(seed: NativePresetFunctionSeed, actorId: string): NativePresetFunctionResult {
    const now = nowIso();
    const name = seed.name.trim().slice(0, 64);
    const summary = seed.summary.trim();
    const body = seed.body.trim();
    const covers = seed.covers.map(String);
    const doesNotCover = seed.doesNotCover.map(String);
    const canonicalSteps = (() => {
      const used = new Set<number>();
      let nextAuto = 1;
      const out: Array<{ ordinal: number; title: string; instruction: string; acceptance: string; evidenceRequired: boolean }> = [];
      for (const s of seed.steps) {
        let ord = typeof s.ordinal === "number" && Number.isFinite(s.ordinal) && s.ordinal >= 1
          ? Math.floor(s.ordinal)
          : nextAuto;
        while (used.has(ord)) ord += 1;
        used.add(ord);
        nextAuto = Math.max(nextAuto, ord + 1);
        const title = s.title.trim().slice(0, 200) || `Step ${ord}`;
        const instruction = s.instruction.trim() || title;
        const acceptance = s.acceptance.trim() || "步骤已完成且有可核查产物";
        out.push({
          ordinal: ord,
          title,
          instruction,
          acceptance,
          evidenceRequired: s.evidenceRequired !== false,
        });
      }
      return out.sort((a, b) => a.ordinal - b.ordinal);
    })();

    return inImmediateTx(this.db, () => {
      const existing = this.db.prepare("SELECT * FROM sf_functions WHERE slug = ?").get(seed.slug) as
        | Record<string, unknown>
        | undefined;
      if (!existing) {
        const created = this.createFunction(
          {
            slug: seed.slug,
            name,
            summary,
            level: seed.level,
            covers,
            doesNotCover,
            body,
            steps: [...seed.steps],
            status: seed.status,
            ownerBotId: seed.ownerBotId ?? null,
          },
          actorId,
        );
        // Keep the revision context uniform with the replaced path: covers/doesNotCover live in
        // `context_json` as well as in the boundary columns.
        if (created.currentRevisionId) {
          this.db
            .prepare("UPDATE sf_function_revisions SET context_json = ? WHERE revision_id = ? AND function_id = ?")
            .run(
              JSON.stringify({
                covers: [...covers],
                doesNotCover: [...doesNotCover],
                proposalKind: "native_preset_replacement",
                replacement: "native-10-bot-preset",
              }),
              created.currentRevisionId,
              created.functionId,
            );
        }
        return { detail: created, action: "created" as const, revisionId: created.currentRevisionId };
      }

      const fnId = String(existing.function_id);
      const currentRevId = strOrNull(existing.current_revision_id);
      const currentRev = currentRevId
        ? (this.db
            .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ? AND function_id = ?")
            .get(currentRevId, fnId) as Record<string, unknown> | undefined)
        : undefined;
      const currentSteps = currentRevId
        ? this.loadRevisionSteps(currentRevId).map((s) => ({
            ordinal: s.ordinal,
            title: s.title,
            instruction: s.instruction,
            acceptance: s.acceptance,
            evidenceRequired: s.evidenceRequired,
          }))
        : null;
      const sameContent =
        currentRev !== undefined
        && currentSteps !== null
        && String(existing.status) === seed.status
        && String(existing.name) === name
        && String(existing.summary) === summary
        && String(existing.level) === seed.level
        && JSON.stringify(parseJsonSafe<string[]>(existing.covers_json, [])) === JSON.stringify(covers)
        && JSON.stringify(parseJsonSafe<string[]>(existing.does_not_cover_json, [])) === JSON.stringify(doesNotCover)
        && String(currentRev.body ?? "") === body
        && JSON.stringify(currentSteps) === JSON.stringify(canonicalSteps)
        && (seed.status === "published"
          ? String(currentRev.status) === "published"
          : String(currentRev.status) === "draft");
      if (sameContent) {
        return { detail: this.getFunctionDetail(fnId)!, action: "unchanged" as const, revisionId: currentRevId };
      }

      const maxRevRow = this.db
        .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
        .get(fnId);
      const nextRev = Math.max(Number(existing.revision ?? 0), Number(maxRevRow?.mv ?? 0)) + 1;
      const revId = nextId("funcRevision");
      this.insertRevisionWithSteps({
        revisionId: revId,
        functionId: fnId,
        revision: nextRev,
        body,
        steps: [...seed.steps],
        status: "draft",
        actorId,
        now,
        whyChange: "原生 10 伙伴出厂职能完全替换（owner 确认的受控替换事务）",
        rootCause: "旧预设正文/步骤/元数据被新版原生预置整体替换",
        contextJson: {
          covers: [...covers],
          doesNotCover: [...doesNotCover],
          proposalKind: "native_preset_replacement",
          replacement: "native-10-bot-preset",
        },
        coversJson: covers,
        doesNotCoverJson: doesNotCover,
        boundarySnapshotAt: now,
      });

      if (seed.status === "published") {
        const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(fnId)!;
        const revRow = this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(revId)!;
        const ready = this.evaluateRevisionPublishReadiness(fnRow, revRow, {
          trustedProposalKind: "improve",
          requirePrediction: false,
          predictionFirst: false,
          evaluatedAt: now,
          internalNativePresetReplacement: true,
        });
        this.applyPublishedRevisionInTx({
          fnRow,
          revRow,
          actorId,
          now,
          approvalId: null,
          gatesJson: ready.gatesJson,
          nextCovers: covers,
          nextDoesNotCover: doesNotCover,
          nextFunctionStatus: "published",
          updateMetadata: { name, summary, level: seed.level },
          opAction: "revision_published_via_native_preset_replacement",
          opPayload: { replacement: "native-10-bot-preset", revisionId: revId },
        });
      } else {
        // Never auto-publish review/draft seeds: new revision stays `draft`, old published revisions
        // are superseded so nothing old remains live, and the function row aligns to the seed.
        this.db
          .prepare(
            "UPDATE sf_function_revisions SET status = 'superseded' WHERE function_id = ? AND status = 'published' AND revision_id <> ?",
          )
          .run(fnId, revId);
        this.db
          .prepare(
            `UPDATE sf_functions
                SET status = ?, name = ?, summary = ?, level = ?, revision = ?, current_revision_id = ?,
                    covers_json = ?, does_not_cover_json = ?, failure_streak = 0, blocked_reason = NULL, updated_at = ?
              WHERE function_id = ?`,
          )
          .run(
            seed.status,
            name,
            summary,
            seed.level,
            nextRev,
            revId,
            JSON.stringify(covers),
            JSON.stringify(doesNotCover),
            now,
            fnId,
          );
        this.db
          .prepare(
            `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
             VALUES (?, ?, 'status', ?, ?, ?, ?)`,
          )
          .run(
            nextId("funcOp"),
            fnId,
            actorId,
            nextRev,
            JSON.stringify({
              action: "native_preset_replacement",
              replacement: "native-10-bot-preset",
              revisionId: revId,
              revision: nextRev,
              status: seed.status,
              published: false,
            }),
            now,
          );
      }

      return { detail: this.getFunctionDetail(fnId)!, action: "replaced" as const, revisionId: revId };
    });
  }

  /**
   * Owner-confirmed native preset replacement ONLY (explicit `removeNonTargetFunctions: true`;
   * server-internal, no HTTP route / no public engine parameter reaches this method directly).
   * Physically deletes the given non-target function rows inside the caller's control transaction:
   *
   *  - The RW connection enforces `PRAGMA foreign_keys = ON`; every child table references
   *    `sf_functions` with `ON DELETE CASCADE` (revisions -> steps, ops, relations, cases, scope
   *    aliases, outcome samples, mount history), so all dependent rows disappear atomically.
   *  - Refuses when foreign keys are OFF (would leave orphan revisions/steps), when any target id
   *    is still actively mounted (caller must unmount through the formal path first), or when
   *    `PRAGMA foreign_key_check` reports any violation after the deletes.
   */
  deleteFunctionsForNativePreset(functionIds: readonly string[]): number {
    return inImmediateTx(this.db, () => {
      const ids = [...new Set(functionIds.map((id) => String(id).trim()).filter((id) => id.length > 0))];
      if (ids.length === 0) return 0;
      const fkRow = this.db.prepare("PRAGMA foreign_keys").get();
      const fkOn = fkRow ? Number(Object.values(fkRow)[0] ?? 0) === 1 : false;
      if (!fkOn) {
        throw Object.assign(
          new Error("FOREIGN_KEYS_DISABLED: 拒绝在未开启外键约束的连接上物理删除职能（避免遗留孤儿修订/步骤）"),
          { code: "FOREIGN_KEYS_DISABLED" },
        );
      }
      const activeMount = this.db.prepare(
        "SELECT bot_id FROM sf_bot_functions WHERE function_id = ? AND unmounted_at IS NULL LIMIT 1",
      );
      for (const id of ids) {
        if (activeMount.get(id)) {
          throw Object.assign(
            new Error(`FUNCTION_STILL_MOUNTED: 职能 ${id} 仍存在活跃挂载，拒绝物理删除`),
            { code: "FUNCTION_STILL_MOUNTED" },
          );
        }
      }
      const del = this.db.prepare("DELETE FROM sf_functions WHERE function_id = ?");
      let deleted = 0;
      for (const id of ids) {
        const res = del.run(id);
        deleted += Number(res.changes ?? 0);
      }
      const fkViolations = this.db.prepare("PRAGMA foreign_key_check").all();
      if (fkViolations.length > 0) {
        throw Object.assign(
          new Error(`FOREIGN_KEY_CHECK_FAILED: 物理删除后外键校验未通过（残留 ${fkViolations.length} 行）`),
          { code: "FOREIGN_KEY_CHECK_FAILED" },
        );
      }
      return deleted;
    });
  }

  /**
   * Human-Gate ONLY deep-copy function merge (Decision A):
   * Deep-copies `sf_function_steps` and active `sf_function_cases` from all `sourceFunctionIds`
   * into a new revision of `targetFunctionId`, records `mergedFrom` provenance, and marks every
   * source function `deprecated` (read-only archived) with a `superseded_by` relation.
   */
  mergeFunctions(
    input: MergeFunctionsInput,
  ):
    | { readonly ok: true; readonly result: MergeFunctionsResult }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const targetId = input.targetFunctionId.trim();
    const uniqueSourceIds = [
      ...new Set(input.sourceFunctionIds.map((id) => id.trim()).filter(Boolean)),
    ];
    if (!targetId) {
      return { ok: false, code: "INVALID_TARGET_FUNCTION", message: "目标职能 ID 不能为空" };
    }
    if (uniqueSourceIds.length === 0) {
      return { ok: false, code: "EMPTY_SOURCE_FUNCTIONS", message: "至少需要指定一个待合并来源职能" };
    }
    if (uniqueSourceIds.includes(targetId)) {
      return { ok: false, code: "MERGE_SELF_FORBIDDEN", message: "来源职能列表不得包含目标职能自身" };
    }

    const targetDetail = this.getFunctionDetail(targetId);
    if (!targetDetail) {
      return { ok: false, code: "FUNCTION_NOT_FOUND", message: `未找到目标职能：${targetId}` };
    }

    const sourceDetails: FunctionDetailView[] = [];
    for (const srcId of uniqueSourceIds) {
      const sd = this.getFunctionDetail(srcId);
      if (!sd) {
        return { ok: false, code: "SOURCE_FUNCTION_NOT_FOUND", message: `未找到来源职能：${srcId}` };
      }
      sourceDetails.push(sd);
    }

    const now = nowIso();
    const targetStatus: "published" | "proposed" = input.targetStatus === "proposed" ? "proposed" : "published";

    // Build merged steps: custom override OR ordered deep-copy deduplicated from target + sources
    let finalSteps: FunctionStepDraft[];
    let copiedStepCount = 0;
    if (input.steps !== undefined) {
      finalSteps = input.steps.map((s, idx) => ({
        ordinal: idx + 1,
        title: s.title,
        instruction: s.instruction,
        acceptance: s.acceptance,
        evidenceRequired: s.evidenceRequired,
      }));
      copiedStepCount = finalSteps.length;
    } else {
      finalSteps = [];
      const seenStepKey = new Set<string>();
      const pushStep = (st: FunctionStepView, fromSource: boolean): void => {
        const key = `${st.title.trim().toLowerCase()}\n${st.instruction.trim().toLowerCase()}`;
        if (seenStepKey.has(key)) return;
        seenStepKey.add(key);
        finalSteps.push({
          ordinal: finalSteps.length + 1,
          title: st.title,
          instruction: st.instruction,
          acceptance: st.acceptance,
          evidenceRequired: st.evidenceRequired,
        });
        if (fromSource) copiedStepCount += 1;
      };
      for (const st of targetDetail.steps) pushStep(st, false);
      for (const sd of sourceDetails) {
        for (const st of sd.steps) pushStep(st, true);
      }
    }

    // Merge covers / doesNotCover deduplicated
    const mergeStrings = (lists: ReadonlyArray<readonly string[]>): string[] => {
      const out: string[] = [];
      const seen = new Set<string>();
      for (const list of lists) {
        for (const item of list) {
          const clean = item.trim();
          if (!clean) continue;
          const k = clean.toLowerCase();
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(clean);
        }
      }
      return out;
    };
    const mergedCovers = input.covers !== undefined
      ? [...input.covers]
      : mergeStrings([targetDetail.covers, ...sourceDetails.map((s) => s.covers)]);
    const mergedDoesNotCover = input.doesNotCover !== undefined
      ? [...input.doesNotCover]
      : mergeStrings([targetDetail.doesNotCover, ...sourceDetails.map((s) => s.doesNotCover)]);

    const mergedBody =
      typeof input.body === "string" && input.body.trim().length > 0
        ? input.body
        : [
            targetDetail.body.trim(),
            ...sourceDetails
              .filter((s) => s.body.trim().length > 0)
              .map((s) => `## 合并自职能：${s.name} (${s.slug})\n\n${s.body.trim()}`),
          ]
            .filter(Boolean)
            .join("\n\n");

    const nextTitle =
      typeof input.title === "string" && input.title.trim().length > 0
        ? input.title.trim().slice(0, 64)
        : targetDetail.name;
    const nextSummary =
      typeof input.summary === "string" && input.summary.trim().length > 0
        ? input.summary.trim()
        : targetDetail.summary;

    let txOut: { readonly newRevId: string; readonly copiedCaseCount: number };
    try {
      txOut = inImmediateTx(this.db, () => {
      // Deep-copy active cases from every source function into targetFunctionId
      const existingCaseKeys = new Set<string>(
        targetDetail.cases.map((c) => `${c.kind}:${c.title.trim().toLowerCase()}`),
      );
      const insCase = this.db.prepare(
        `INSERT INTO sf_function_cases
         (case_id, function_id, kind, source_kind, source_ref, title, input_json,
          expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      );
      let casesCopied = 0;
      for (const sd of sourceDetails) {
        const srcCases = this.db
          .prepare("SELECT * FROM sf_function_cases WHERE function_id = ? AND status = 'active' ORDER BY created_at ASC")
          .all(sd.functionId);
        for (const sc of srcCases) {
          const title = String(sc.title ?? "").trim();
          const kind = String(sc.kind ?? "calibration");
          const key = `${kind}:${title.toLowerCase()}`;
          if (existingCaseKeys.has(key)) continue;
          existingCaseKeys.add(key);
          const origRef = String(sc.source_ref ?? "").trim();
          const nextRef = origRef || `merged_from:${sd.functionId}:${String(sc.case_id)}`;
          insCase.run(
            nextId("funcCase"),
            targetId,
            kind,
            String(sc.source_kind ?? "manual"),
            nextRef,
            title,
            String(sc.input_json ?? "{}"),
            String(sc.expected_behavior ?? ""),
            String(sc.avoid_behavior ?? ""),
            input.actorId,
            now,
            now,
          );
          casesCopied += 1;
        }
      }

      const maxRevRow = this.db
        .prepare("SELECT MAX(revision) AS mv FROM sf_function_revisions WHERE function_id = ?")
        .get(targetId);
      const nextRev = Math.max(targetDetail.revision, Number(maxRevRow?.mv ?? 0)) + 1;

      const revContext: Record<string, unknown> = {
        proposalKind: "merge",
        mergeStrategy: "deep_copy",
        mergedFrom: uniqueSourceIds,
        mergedFromSlugs: sourceDetails.map((s) => s.slug),
        copiedStepCount,
        copiedCaseCount: casesCopied,
        covers: mergedCovers,
        doesNotCover: mergedDoesNotCover,
      };

      // v2.9 — the merged revision is inserted as a draft; for `targetStatus === "published"` it is
      // then evaluated by the SAME server-side gate (proposalKind "merge": no_regression may stay
      // not_run because the human merge gate already passed; replay still must pass when cases
      // exist). A gate failure throws and rolls back the copied cases, supersede, and deprecations.
      const createdRevId = this.insertRevisionWithSteps({
        functionId: targetId,
        revision: nextRev,
        body: mergedBody,
        steps: finalSteps,
        status: targetStatus === "published" ? "draft" : "proposed",
        actorId: input.actorId,
        now,
        whyChange: input.whyChange ?? `完整复制合并职能：${sourceDetails.map((s) => s.name).join("、")}`,
        predictionJson: input.predictionJson ?? { expectedImpact: "收敛重叠职能并保留全部历史案例与步骤" },
        contextJson: revContext,
        coversJson: mergedCovers,
        doesNotCoverJson: mergedDoesNotCover,
        boundarySnapshotAt: now,
      });

      if (targetStatus === "published") {
        const fnRowAfter = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(targetId)!;
        const revRowAfter = this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(createdRevId)!;
        const ready = this.evaluateRevisionPublishReadiness(fnRowAfter, revRowAfter, {
          trustedProposalKind: "merge",
          evaluatedAt: now,
        });
        this.applyPublishedRevisionInTx({
          fnRow: fnRowAfter,
          revRow: revRowAfter,
          actorId: input.actorId,
          now,
          gatesJson: ready.gatesJson,
          nextCovers: mergedCovers,
          nextDoesNotCover: mergedDoesNotCover,
          nextFunctionStatus: "published",
          updateMetadata: { name: nextTitle, summary: nextSummary },
          opAction: "revision_published_via_merge",
          opPayload: { mergedFrom: uniqueSourceIds, mergeStrategy: "deep_copy" },
        });
      } else {
        this.db
          .prepare("UPDATE sf_functions SET updated_at = ? WHERE function_id = ?")
          .run(now, targetId);
      }

      // Deprecate every source function as read-only archive + write `superseded_by` relation + op log
      const depStmt = this.db.prepare(
        "UPDATE sf_functions SET status = 'deprecated', updated_at = ? WHERE function_id = ?",
      );
      const relStmt = this.db.prepare(
        `INSERT OR IGNORE INTO sf_function_relations (from_id, rel, to_id, created_at, created_by)
         VALUES (?, 'superseded_by', ?, ?, ?)`,
      );
      const opStmt = this.db.prepare(
        `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const sd of sourceDetails) {
        depStmt.run(now, sd.functionId);
        relStmt.run(sd.functionId, targetId, now, input.actorId);
        opStmt.run(
          nextId("funcOp"),
          sd.functionId,
          "status",
          input.actorId,
          sd.revision,
          JSON.stringify({
            from: sd.status,
            to: "deprecated",
            reason: `merged_into:${targetId}`,
            mergedInto: targetId,
            targetRevisionId: createdRevId,
            mergeStrategy: "deep_copy",
          }),
          now,
        );
      }

      opStmt.run(
        nextId("funcOp"),
        targetId,
        "update",
        input.actorId,
        nextRev,
        JSON.stringify({
          action: "functions_merged",
          mergedFrom: uniqueSourceIds,
          mergeStrategy: "deep_copy",
          revisionId: createdRevId,
          revision: nextRev,
          copiedStepCount,
          copiedCaseCount: casesCopied,
          targetStatus,
        }),
        now,
      );

      return { newRevId: createdRevId, copiedCaseCount: casesCopied };
      });
    } catch (err) {
      if (err instanceof FunctionAdmissionError) {
        return { ok: false, code: err.code, message: err.message };
      }
      throw err;
    }
    const newRevId = txOut.newRevId;
    const copiedCaseCount = txOut.copiedCaseCount;

    return {
      ok: true,
      result: {
        target: this.getFunctionDetail(targetId)!,
        revision: this.getFunctionRevision(newRevId)!,
        deprecatedSourceIds: uniqueSourceIds,
        copiedStepCount,
        copiedCaseCount,
      },
    };
  }

  setFunctionStatus(functionId: string, status: FunctionStatus, actorId: string, reason?: string): FunctionDetailView | null {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const now = nowIso();
    const curRevId = strOrNull(existing.current_revision_id);
    const currentStatus = String(existing.status);

    // ── v2.9 R2 — no status-side bypass of the circuit breaker or reactivation without evidence ──
    if (currentStatus === "blocked" && (status === "draft" || status === "review")) {
      throw new FunctionAdmissionError(
        "BLOCKED_FROZEN_UNTIL_UNBLOCK",
        `职能当前处于熔断状态（blocked），不得降级为 ${status} 绕过解冻；必须由你本人绑定更高修复修订并发布（补齐 prediction / active 案例 / 实测样本后走统一解冻发布）`,
      );
    }
    if (currentStatus === "blocked" && status === "published") {
      throw new FunctionAdmissionError(
        "UNBLOCK_REVISION_REQUIRED",
        "blocked 职能不能直接重新启用旧 live 修订；必须绑定更高修复修订并通过统一发布闸口解冻",
      );
    }
    if ((currentStatus === "deprecated" || currentStatus === "retired") && status === "published") {
      throw new FunctionAdmissionError(
        "FUNCTION_REACTIVATION_REQUIRES_NEW_REVISION",
        "已弃用/退役职能不可直接重新启用当前旧修订；请使用 rollbackFunctionRevision 回到曾发布版本，或新建并发布新的修订",
      );
    }

    if (status === "published") {
      // v2.9 — `published` is never a raw column flip: the current revision must pass the SAME
      // server-side gate first (prediction is required for a non-published revision).
      if (!curRevId) {
        throw new FunctionAdmissionError(
          "ADMISSION_GATE_FAILED",
          "当前职能没有 current_revision_id，无法通过发布闸口（四门未评估）",
        );
      }
      const revRow = this.db
        .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ? AND function_id = ?")
        .get(curRevId, functionId);
      if (!revRow) {
        throw new FunctionAdmissionError("REVISION_NOT_FOUND", `未找到当前修订版本：${curRevId}`);
      }

      if (String(revRow.status) !== "published") {
        // Current revision is draft/proposed/admitted -> publish it through the unified gate.
        const res = this.publishFunctionRevision(curRevId, actorId, null);
        if (!res.ok) throw new FunctionAdmissionError(res.code, res.message);
        return this.getFunctionDetail(functionId);
      }

      // Already-published current revision on a currently `published` Function: same four-gate
      // evaluator; candidate-is-current-live tolerates no_regression=not_run「候选即当前基线」,
      // while structure / size / replay still block. (blocked/deprecated/retired were rejected above.)
      const ctx = parseJsonSafe<Record<string, unknown>>(revRow.context_json, {});
      const nextCovers = Array.isArray(ctx.covers)
        ? ctx.covers.map(String)
        : parseJsonSafe<string[]>(existing.covers_json, []);
      const nextDoesNotCover = Array.isArray(ctx.doesNotCover)
        ? ctx.doesNotCover.map(String)
        : parseJsonSafe<string[]>(existing.does_not_cover_json, []);
      const ready = this.evaluateRevisionPublishReadiness(existing, revRow, {
        // Re-enabling a live revision is NOT a deprecate/merge proposal: no first-publish,
        // deprecate or merge allowance may leak in from the caller-editable context.
        trustedProposalKind: "improve",
        requirePrediction: false,
        predictionFirst: false,
        evaluatedAt: now,
      });
      inImmediateTx(this.db, () => {
        this.applyPublishedRevisionInTx({
          fnRow: existing,
          revRow,
          actorId,
          now,
          gatesJson: ready.gatesJson,
          nextCovers,
          nextDoesNotCover,
          nextFunctionStatus: "published",
          opAction: "status_reenabled",
          opPayload: { from: String(existing.status), requestedStatus: status, reason: reason ?? null },
        });
      });
      return this.getFunctionDetail(functionId);
    }

    // Non-published status transitions keep their existing semantics (no publish evaluation).
    inImmediateTx(this.db, () => {
      this.db
        .prepare(
          `UPDATE sf_functions
           SET status = ?,
               failure_streak = CASE WHEN ? = 'published' THEN 0 ELSE failure_streak END,
               blocked_reason = CASE WHEN ? = 'blocked' THEN COALESCE(?, blocked_reason) ELSE NULL END,
               updated_at = ?
           WHERE function_id = ?`,
        )
        .run(status, status, status, reason ?? null, now, functionId);

      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'status', ?, ?, ?, ?)`,
        )
        .run(nextId("funcOp"), functionId, actorId, Number(existing.revision), JSON.stringify({ from: existing.status, to: status, reason }), now);
    });
    return this.getFunctionDetail(functionId);
  }

  recordFunctionOutcome(
    functionId: string,
    success: boolean,
    note: string,
    actor: string,
    options?: FunctionOutcomeRecordOptions,
  ): FunctionOutcomeRecordResult | null {
    const existing = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const now = nowIso();
    const cleanNote = typeof note === "string" ? note.trim().slice(0, 200) : "";
    const liveRevId = strOrNull(existing.current_revision_id);
    const explicitRevId =
      typeof options?.revisionId === "string" && options.revisionId.trim().length > 0
        ? options.revisionId.trim()
        : null;

    let targetRevRow: Record<string, unknown> | null = null;
    if (explicitRevId !== null) {
      const rr = this.db.prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?").get(explicitRevId);
      if (!rr || String(rr.function_id) !== functionId) {
        throw new FunctionAdmissionError("REVISION_NOT_FOUND", `未找到属于该职能的修订版本：${explicitRevId}`);
      }
      if (!TRIALABLE_REVISION_STATUSES.includes(String(rr.status) as FunctionRevisionStatus)) {
        throw new FunctionAdmissionError(
          "REVISION_NOT_TRIALABLE",
          `修订版本 ${explicitRevId} 当前状态为 ${String(rr.status)}，仅 draft/proposed/admitted/published 修订可记录实测样本`,
        );
      }
      targetRevRow = rr;
    }
    const targetRevId = explicitRevId ?? liveRevId;
    const isLiveTarget = targetRevId !== null && targetRevId === liveRevId;
    const trial = targetRevId !== null && !isLiveTarget;
    // Only the live target (and the legacy no-revision case) maintains the failure streak / breaker.
    const maintainsBreaker = isLiveTarget || targetRevId === null;
    const cleanExecutionId =
      typeof options?.executionId === "string" && options.executionId.trim().length > 0
        ? options.executionId.trim().slice(0, 200)
        : null;
    const sourceRaw = options?.source;
    // O1/Y1 — source is SERVER-DERIVED: candidate-revision (trial) samples are always 'trial',
    // regardless of what the caller sent; a live target never records 'trial' (coerced to manual).
    const requestedSource: FunctionOutcomeSource =
      sourceRaw && FUNCTION_OUTCOME_SOURCES.includes(sourceRaw) ? sourceRaw : isLiveTarget ? "tool" : "trial";
    let source: FunctionOutcomeSource;
    if (targetRevId !== null && !isLiveTarget) {
      source = "trial";
    } else if (requestedSource === "trial") {
      source = "manual";
    } else {
      source = requestedSource;
    }
    const actorKind =
      typeof options?.actorKind === "string" && options.actorKind.trim().length > 0 ? options.actorKind.trim() : "worker";

    if (targetRevId !== null && targetRevRow === null) {
      targetRevRow =
        this.db
          .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ? AND function_id = ?")
          .get(targetRevId, functionId) ?? null;
    }

    const prevStreak = Number(existing.failure_streak ?? 0);
    const nextStreak = success ? 0 : prevStreak + 1;
    let circuitBroken = false;
    let deduplicated = false;
    let observedOut: ObservedSummary | null = null;
    let utilityOut: UtilityScore | null = null;

    inImmediateTx(this.db, () => {
      // executionId idempotency: the same revision + executionId never double counts (and never
      // re-increments the live failure streak).
      if (cleanExecutionId !== null && targetRevId !== null) {
        const dup = this.db
          .prepare("SELECT sample_id FROM sf_function_outcome_samples WHERE revision_id = ? AND execution_id = ? LIMIT 1")
          .get(targetRevId, cleanExecutionId);
        if (dup) {
          deduplicated = true;
          return;
        }
      }

      // 1) Append the ledger row + fold it into the target revision's observed / utility.
      // Deliberately before the circuit-breaker branch: the failing outcome that trips the breaker
      // must still be recorded, otherwise the scorecard drops exactly the evidence that matters.
      if (targetRevId !== null && targetRevRow !== null) {
        const previousObserved = parseObservedSummaryFromStored(targetRevRow.observed_json);
        const nextObserved = appendOutcome(previousObserved, { at: now, success, note: cleanNote });
        const nextUtility = computeUtility(nextObserved, { computedAt: now });
        observedOut = nextObserved;
        utilityOut = nextUtility;
        this.db
          .prepare(
            `INSERT INTO sf_function_outcome_samples
             (sample_id, function_id, revision_id, success, note, source, actor_kind, actor_id, execution_id, observed_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            nextId("funcOutcome"),
            functionId,
            targetRevId,
            success ? 1 : 0,
            cleanNote,
            source,
            actorKind,
            actor,
            cleanExecutionId,
            now,
            now,
          );
        this.db
          .prepare("UPDATE sf_function_revisions SET observed_json = ?, utility_json = ? WHERE revision_id = ?")
          .run(JSON.stringify(nextObserved), JSON.stringify(nextUtility), targetRevId);
      }

      // 2) Live targets maintain failure_streak / circuit breaker; candidate trials never do.
      if (maintainsBreaker) {
        const breaker = !success && nextStreak >= CIRCUIT_BREAKER_THRESHOLD;
        circuitBroken = breaker;
        if (breaker) {
          const reason = `连续失败 ${nextStreak} 次自动熔断：${cleanNote || "未提供细节"}`;
          this.db
            .prepare(
              `UPDATE sf_functions
               SET failure_streak = ?, status = 'blocked', blocked_reason = ?, updated_at = ?
               WHERE function_id = ?`,
            )
            .run(nextStreak, reason, now, functionId);
          this.db
            .prepare(
              `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
               VALUES (?, ?, 'circuit_break', ?, ?, ?, ?)`,
            )
            .run(
              nextId("funcOp"),
              functionId,
              actor,
              Number(existing.revision),
              JSON.stringify({
                outcome: "failure",
                streak: nextStreak,
                note: cleanNote,
                ...(targetRevId ? { revisionId: targetRevId, trial: false } : {}),
                ...(cleanExecutionId ? { executionId: cleanExecutionId } : {}),
              }),
              now,
            );
        } else {
          this.db
            .prepare("UPDATE sf_functions SET failure_streak = ?, updated_at = ? WHERE function_id = ?")
            .run(nextStreak, now, functionId);
          this.db
            .prepare(
              `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
               VALUES (?, ?, 'update', ?, ?, ?, ?)`,
            )
            .run(
              nextId("funcOp"),
              functionId,
              actor,
              Number(existing.revision),
              JSON.stringify({
                outcome: success ? "success" : "failure",
                streak: nextStreak,
                note: cleanNote,
                ...(targetRevId ? { revisionId: targetRevId, trial: false } : {}),
                ...(cleanExecutionId ? { executionId: cleanExecutionId } : {}),
              }),
              now,
            );
        }
      } else {
        // Candidate trial: only the revision scorecard changes. `action` + `success` (no `outcome`
        // key) keeps the legacy execution-count statistic from counting trial runs as live runs.
        this.db
          .prepare(
            `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
             VALUES (?, ?, 'update', ?, ?, ?, ?)`,
          )
          .run(
            nextId("funcOp"),
            functionId,
            actor,
            targetRevRow ? Number(targetRevRow.revision) : Number(existing.revision),
            JSON.stringify({
              action: "trial_outcome_recorded",
              success,
              streak: prevStreak,
              note: cleanNote,
              revisionId: targetRevId,
              trial: true,
              ...(cleanExecutionId ? { executionId: cleanExecutionId } : {}),
            }),
            now,
          );
      }
    });

    // Deduplicated calls did not change anything: read back the current observed/utility truth.
    if (deduplicated) {
      const freshFn = this.db.prepare("SELECT current_revision_id FROM sf_functions WHERE function_id = ?").get(functionId)!;
      const readId = explicitRevId ?? strOrNull(freshFn.current_revision_id) ?? targetRevId;
      if (readId !== null) {
        const freshRev = this.db
          .prepare("SELECT observed_json, utility_json FROM sf_function_revisions WHERE revision_id = ?")
          .get(readId);
        if (freshRev) {
          observedOut = parseObservedSummaryFromStored(freshRev.observed_json);
          utilityOut = parseUtilityFromStored(freshRev.utility_json);
        }
      }
    }

    return {
      detail: this.getFunctionDetail(functionId)!,
      circuitBroken,
      revisionId: targetRevId,
      trial,
      deduplicated,
      observed: observedOut,
      utility: utilityOut,
    };
  }

  /**
   * ADR-4 silent-sampling brake: count the ledger rows written by one sampler actor inside the
   * rolling window. Backed by the existing `(revision_id, observed_at)` index; the ledger is
   * append-only and tiny compared with events.
   */
  countFunctionOutcomeSamplesByActorSince(actorId: string, sinceIso: string): number {
    const cleanActor = typeof actorId === "string" ? actorId.trim() : "";
    const cleanSince = typeof sinceIso === "string" ? sinceIso.trim() : "";
    if (!cleanActor || !cleanSince) return 0;
    const row = this.db
      .prepare(
        "SELECT count(*) AS n FROM sf_function_outcome_samples WHERE actor_id = ? AND observed_at >= ?",
      )
      .get(cleanActor, cleanSince);
    return Math.max(0, Number(row?.n ?? 0));
  }

  /**
   * v2.9 — human-gated rollback to a previously published (now `superseded`) revision.
   * CAS on `expectedCurrentRevisionId`, requires the target's immutable boundary snapshot
   * (`boundary_snapshot_at` non-null) + `published_at`; restores covers / doesNotCover from that
   * snapshot. No auto-selection by utility.
   */
  rollbackFunctionRevision(params: {
    readonly functionId: string;
    readonly targetRevisionId: string;
    readonly expectedCurrentRevisionId: string;
    readonly reason: string;
    readonly actorId: string;
  }):
    | { readonly ok: true; readonly detail: FunctionDetailView; readonly fromRevisionId: string; readonly toRevisionId: string }
    | { readonly ok: false; readonly code: string; readonly message: string } {
    const functionId = params.functionId.trim();
    const targetRevisionId = params.targetRevisionId.trim();
    const expectedCurrentRevisionId = params.expectedCurrentRevisionId.trim();
    const reason = params.reason.trim();
    if (!functionId) return { ok: false, code: "FUNCTION_NOT_FOUND", message: "职能 ID 不能为空" };
    if (!reason) {
      return { ok: false, code: "ROLLBACK_REASON_REQUIRED", message: "回滚必须提供非空 reason 说明（写入审计与事件）" };
    }
    const fnRow = this.db.prepare("SELECT * FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!fnRow) return { ok: false, code: "FUNCTION_NOT_FOUND", message: `未找到职能：${functionId}` };

    const currentId = strOrNull(fnRow.current_revision_id);
    if (currentId === null || expectedCurrentRevisionId !== currentId) {
      return {
        ok: false,
        code: "ROLLBACK_BASELINE_MISMATCH",
        message: `回滚基线不匹配：expectedCurrentRevisionId=${expectedCurrentRevisionId || "(empty)"}，当前 live=${currentId ?? "(none)"}；请刷新页面后重试（拒绝覆盖更新的发布）`,
      };
    }
    if (!targetRevisionId) {
      return { ok: false, code: "ROLLBACK_TARGET_INVALID", message: "targetRevisionId 不能为空" };
    }
    if (targetRevisionId === currentId) {
      return { ok: false, code: "ROLLBACK_TARGET_INVALID", message: "目标修订已是当前 live 版本，无需回滚" };
    }
    const target = this.db
      .prepare("SELECT * FROM sf_function_revisions WHERE revision_id = ?")
      .get(targetRevisionId);
    if (!target || String(target.function_id) !== functionId) {
      return { ok: false, code: "ROLLBACK_TARGET_INVALID", message: `目标修订 ${targetRevisionId} 不存在或不属于该职能` };
    }
    if (String(target.status) !== "superseded") {
      return {
        ok: false,
        code: "ROLLBACK_TARGET_INVALID",
        message: `仅 superseded（曾发布后被替代）的修订可回滚，目标 ${targetRevisionId} 当前状态为 ${String(target.status)}`,
      };
    }
    const targetPublishedAt = strOrNull(target.published_at);
    const boundarySnapshotAt = strOrNull(target.boundary_snapshot_at);
    if (targetPublishedAt === null || boundarySnapshotAt === null) {
      return {
        ok: false,
        code: "ROLLBACK_BOUNDARY_EVIDENCE_MISSING",
        message: `目标修订 ${targetRevisionId} 缺少发布边界快照（published_at / boundary_snapshot_at），证据不足，拒绝回滚`,
      };
    }
    const reasonTrim = reason.slice(0, 500);
    const now = nowIso();
    const targetCoversJson = String(target.covers_json ?? "[]");
    const targetDoesNotCoverJson = String(target.does_not_cover_json ?? "[]");
    const targetRevNo = Number(target.revision);

    inImmediateTx(this.db, () => {
      const cur = this.db
        .prepare("UPDATE sf_function_revisions SET status = 'rolled_back' WHERE revision_id = ? AND function_id = ?")
        .run(currentId, functionId);
      if (Number(cur.changes ?? 0) !== 1) {
        throw new FunctionAdmissionError("ROLLBACK_BASELINE_MISMATCH", "当前 live 修订在回滚校验后发生变化，回滚已中止");
      }
      const tgt = this.db
        .prepare("UPDATE sf_function_revisions SET status = 'published' WHERE revision_id = ? AND function_id = ? AND status = 'superseded'")
        .run(targetRevisionId, functionId);
      if (Number(tgt.changes ?? 0) !== 1) {
        throw new FunctionAdmissionError("ROLLBACK_TARGET_INVALID", "目标修订在回滚校验后已不再处于 superseded，回滚已中止");
      }
      this.db
        .prepare(
          `UPDATE sf_functions
              SET current_revision_id = ?, revision = ?, status = 'published',
                  covers_json = ?, does_not_cover_json = ?,
                  failure_streak = 0, blocked_reason = NULL, updated_at = ?
            WHERE function_id = ?`,
        )
        .run(targetRevisionId, targetRevNo, targetCoversJson, targetDoesNotCoverJson, now, functionId);
      this.db
        .prepare(
          `INSERT INTO sf_function_ops (op_id, function_id, op, actor, revision, payload_json, at)
           VALUES (?, ?, 'status', ?, ?, ?, ?)`,
        )
        .run(
          nextId("funcOp"),
          functionId,
          params.actorId,
          targetRevNo,
          JSON.stringify({
            action: "revision_rolled_back",
            fromRevisionId: currentId,
            toRevisionId: targetRevisionId,
            reason: reasonTrim,
          }),
          now,
        );
    });

    return {
      ok: true,
      detail: this.getFunctionDetail(functionId)!,
      fromRevisionId: currentId,
      toRevisionId: targetRevisionId,
    };
  }


  addFunctionCase(functionId: string, input: AddFunctionCaseInput, actorId: string): FunctionCaseView | null {
    const existing = this.db.prepare("SELECT function_id FROM sf_functions WHERE function_id = ?").get(functionId);
    if (!existing) return null;
    const caseId = nextId("funcCase");
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO sf_function_cases
         (case_id, function_id, kind, source_kind, source_ref, title, input_json, expected_behavior, avoid_behavior, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(
        caseId,
        functionId,
        input.kind,
        input.sourceKind,
        input.sourceRef ?? "",
        input.title.trim(),
        JSON.stringify(input.input ?? {}),
        input.expectedBehavior.trim(),
        (input.avoidBehavior ?? "").trim(),
        actorId,
        now,
        now,
      );
    return {
      caseId,
      functionId,
      kind: input.kind,
      sourceKind: input.sourceKind,
      sourceRef: input.sourceRef ?? "",
      title: input.title.trim(),
      input: input.input ?? {},
      expectedBehavior: input.expectedBehavior.trim(),
      avoidBehavior: (input.avoidBehavior ?? "").trim(),
      status: "active",
      createdBy: actorId,
      createdAt: now,
    };
  }
}
