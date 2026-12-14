/**
 * Function admission — server-side hard gates for Function revisions
 * (`src/domain/function-admission.ts`, policy `v2.9-hard-gates-v1`).
 *
 * v2.9: a Function revision may only go live after the domain has evaluated the four gates over
 * *server-derived* evidence. Callers never supply replay / no_regression evidence: this module
 * derives both from the revision text, the active case contracts and the real observed samples.
 *
 *   structure     evaluateStructureGate({ kind: "procedure", title: functionName, body })
 *   size          evaluateSizeGate({ kind: "procedure", body })
 *   replay        deterministic TEXT-contract replay over active `sf_function_cases`
 *                 (`DETERMINISTIC_REPLAY_METHOD`). This is NOT command execution: it tokenizes the
 *                 candidate revision (body + steps) and compares it with each case's expected /
 *                 avoid behaviour using the same clause-level matcher that background preflight
 *                 uses. `pass` means every active case matched; it never claims a command ran.
 *   no_regression compare the candidate's real observed samples with the CURRENT LIVE revision's
 *                 observed samples (both need >= MIN_SAMPLES_FOR_SCORE). A missing baseline or
 *                 too-few samples is `not_run`, never a synthetic `pass`.
 *
 * The blocking policy is separate from `gates.overall` (which truthfully aggregates the four gate
 * statuses): `blocking` lists the gates that must stop this revision from being published, taking
 * first-publish / deprecate / merge policy allowances into account. `not_run` is first-class.
 *
 * Layer discipline: pure domain, zero `@deepseek-ai/*` imports, no I/O, no clock reads.
 */
import {
  aggregateGateStatus,
  evaluateNoRegressionGate,
  evaluateReplayGate,
  evaluateSizeGate,
  evaluateStructureGate,
  type GateName,
  type GateResult,
  type GatesResult,
} from "./admission-gates.ts";
import {
  compareNoRegression,
  MIN_SAMPLES_FOR_SCORE,
  type ObservedSummary,
} from "./function-scorecard.ts";
import { sha256Hex } from "./hashing.ts";
import { tokenize } from "./search-provenance.ts";

export type { GateName, GateResult, GatesResult, GateStatus } from "./admission-gates.ts";

/** Policy stamp returned with every evaluation (stored alongside `gates_json` by the caller). */
export const FUNCTION_ADMISSION_POLICY = "v2.9-hard-gates-v1" as const;
export type FunctionRevisionGatePolicy = typeof FUNCTION_ADMISSION_POLICY;

/**
 * Honest method label for the replay gate. The replay is a deterministic text-contract match,
 * not a real command execution; every replay GateResult carries this as `method`.
 */
export const DETERMINISTIC_REPLAY_METHOD = "deterministic_text_contract_replay" as const;
export type DeterministicReplayMethod = typeof DETERMINISTIC_REPLAY_METHOD;

export type FunctionAdmissionGateName = GateName;

// ─────────────────────────────────────────────────────────────────────────────
// Case-contract matching (shared by background preflight and Function replay)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Minimal case contract consumed by the deterministic matcher. `ReplayCaseInput` from
 * `decision-evolution.ts` (which carries a required `caseId` and optional structured `input`) is
 * structurally assignable to this shape.
 */
export interface CaseContractInput {
  readonly caseId?: string;
  readonly kind: string;
  readonly title: string;
  readonly expectedBehavior: string;
  readonly avoidBehavior: string;
}

export interface CaseContractMatchParams {
  readonly title: string;
  readonly body: string;
  readonly cases: readonly CaseContractInput[];
}

export interface CaseContractMatchResult {
  readonly total: number;
  /** Unviolated negative cases + positive cases whose expected tokens matched. */
  readonly passed: number;
  /** Negative cases whose avoid-behaviour was affirmatively violated. */
  readonly failed: number;
  /** Positive (non-negative) cases whose expected tokens did not match. */
  readonly unverified: number;
  /** Titles of the negative cases that were violated (same order as `cases`). */
  readonly failedTitles: string[];
  /**
   * IDs of all cases considered for this replay, in input order (cases without an id are skipped).
   * Used for the deterministic replay digest and audit trail. On a passing replay these are the
   * full set of active case IDs that were matched.
   */
  readonly caseIds: string[];
}

const NEGATION_RE = /(不要|禁止|避免|切忌|绝不|不得|严禁|切勿|杜绝|不可|禁用|勿)/;

function collectCaseIds(cases: readonly CaseContractInput[]): string[] {
  const ids: string[] = [];
  for (const c of cases) {
    if (typeof c.caseId === "string" && c.caseId.length > 0) ids.push(c.caseId);
  }
  return ids;
}

/**
 * Deterministic case-contract matcher (extracted verbatim from `runBackgroundPreflight`).
 *
 * Negative cases (`kind === "negative"` with a non-empty `avoidBehavior`) carry a clause-level
 * negation guard: a clause that mentions the avoid tokens is only a violation when that SAME
 * clause has no negation word. This stops an unrelated negation elsewhere in the body from
 * excusing an affirmative violation. When no clause reaches the 0.55 coverage bar, the total-body
 * coverage ratio (>= 0.7) is checked, and it is only a violation when not every matching clause is
 * negated. Unviolated negative cases count as passed.
 *
 * Positive cases (`golden` / `calibration` / `regression`, or a negative case without avoid
 * behaviour) pass when expected tokens are actually present: >= 2 hit tokens, or >= 35 % coverage,
 * or the single-token exact hit. Otherwise they are `unverified` and never count as passed.
 */
export function matchCaseContract(params: CaseContractMatchParams): CaseContractMatchResult {
  const titleTrim = params.title.trim();
  const bodyTrim = params.body.trim();
  const activeCases = params.cases;
  const bodyTokens = new Set(tokenize(`${titleTrim} ${bodyTrim}`));
  const clauses = `${titleTrim}\n${bodyTrim}`
    .split(/[。\n！？!?;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const failedTitles: string[] = [];
  let passedCases = 0;
  let unverifiedPositiveCases = 0;

  for (const c of activeCases) {
    if (c.kind === "negative" && c.avoidBehavior.trim().length > 0) {
      // Local clause-level negative regression guard: unrelated negation elsewhere in body never exempts an affirmative violation
      const avoidToks = tokenize(c.avoidBehavior);
      let violated = false;
      if (avoidToks.length > 0) {
        for (const clause of clauses) {
          const clauseToks = new Set(tokenize(clause));
          const clauseHits = avoidToks.filter((t) => clauseToks.has(t)).length;
          const clauseRatio = clauseHits / avoidToks.length;
          if (clauseRatio >= 0.55 && !NEGATION_RE.test(clause)) {
            violated = true;
            break;
          }
        }
        if (!violated) {
          const totalHits = avoidToks.filter((t) => bodyTokens.has(t)).length;
          const totalRatio = totalHits / avoidToks.length;
          if (totalRatio >= 0.7) {
            const matchingClauses = clauses.filter((clause) => {
              const clauseToks = new Set(tokenize(clause));
              return avoidToks.some((t) => clauseToks.has(t));
            });
            const allProtected =
              matchingClauses.length > 0 && matchingClauses.every((clause) => NEGATION_RE.test(clause));
            if (!allProtected) {
              violated = true;
            }
          }
        }
      }
      if (violated) {
        failedTitles.push(c.title);
        continue;
      }
      passedCases += 1;
      continue;
    }

    // Non-negative (`golden` / `calibration` / `regression`) cases: only count passed when expected behavior tokens actually match
    const expectedToks = tokenize(c.expectedBehavior);
    if (expectedToks.length > 0) {
      const hits = expectedToks.filter((t) => bodyTokens.has(t)).length;
      const ratio = hits / expectedToks.length;
      if (hits >= 2 || ratio >= 0.35 || (expectedToks.length === 1 && hits === 1)) {
        passedCases += 1;
      } else {
        unverifiedPositiveCases += 1;
      }
    } else {
      unverifiedPositiveCases += 1;
    }
  }

  return {
    total: activeCases.length,
    passed: passedCases,
    failed: failedTitles.length,
    unverified: unverifiedPositiveCases,
    failedTitles,
    caseIds: collectCaseIds(activeCases),
  };
}

/** DESIGN §2.1 name for the same shared matcher (kept as an alias for callers using the doc name). */
export const matchCasesAgainstText = matchCaseContract;

// ─────────────────────────────────────────────────────────────────────────────
// Function revision gates
// ─────────────────────────────────────────────────────────────────────────────

export interface FunctionRevisionStepInput {
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
}

export interface FunctionRevisionGateRevision {
  readonly revisionId: string;
  readonly revision: number;
  readonly body: string;
  readonly steps?: readonly FunctionRevisionStepInput[];
}

export interface FunctionRevisionLiveBaseline {
  readonly revisionId: string;
  readonly revision: number;
  readonly observed: ObservedSummary | null;
}

export interface FunctionRevisionGateInput {
  readonly functionId: string;
  readonly functionName: string;
  readonly revision: FunctionRevisionGateRevision;
  readonly activeCases: readonly CaseContractInput[];
  readonly liveRevision: FunctionRevisionLiveBaseline | null;
  readonly candidateObserved: ObservedSummary | null;
  readonly proposalKind?: string | null;
}

export interface FunctionRevisionGateEvaluation {
  readonly gates: GatesResult;
  /** Gates that block this revision from publishing, in canonical order. */
  readonly blocking: readonly GateName[];
  /** True when a gate is `not_run` AND the blocking policy explicitly tolerates it. */
  readonly coldStart: { readonly replay: boolean; readonly noRegression: boolean };
  readonly baselineRevisionId: string | null;
  readonly candidateRevisionId: string;
  readonly activeCaseIds: readonly string[];
  readonly policy: FunctionRevisionGatePolicy;
}

function replayCommand(functionId: string, revisionId: string): string {
  return `${DETERMINISTIC_REPLAY_METHOD}:${functionId}:${revisionId}`;
}

function replayTextOf(revision: FunctionRevisionGateRevision): string {
  const steps = revision.steps ?? [];
  const stepTexts = steps.map((s) => `${s.title}\n${s.instruction}\n${s.acceptance}`);
  return stepTexts.length > 0 ? `${revision.body}\n${stepTexts.join("\n")}` : revision.body;
}

function rateText(observed: ObservedSummary): string {
  const rate = observed.samples > 0 ? observed.successCount / observed.samples : 0;
  const pct = (rate * 100).toFixed(2);
  return `成功率 ${pct}%（${String(observed.successCount)}/${String(observed.samples)}，samples=${String(observed.samples)}）`;
}

/**
 * Evaluate the four hard gates for one Function revision and compute the blocking policy.
 *
 * Replay is derived only from the active case contracts and the candidate revision text:
 *   - zero active cases              -> `not_run` 「无 active 验收案例（冷启动，不计通过）」
 *   - any negative case violated      -> `fail` (detail names the failed case titles)
 *   - any positive case unverified    -> `not_run` with hit/unverified counts
 *   - all cases matched / unviolated  -> `pass` + command / exit_code 0 / output_digest / method
 * `output_digest` is sha256 over the stable JSON `{functionId, revisionId, caseIds, passed, failed:0}`.
 *
 * No-regression is derived only from real observed samples:
 *   - no live baseline                -> `not_run` 「冷启动：无已上线基线」
 *   - candidate is the live revision  -> `not_run` 「候选即当前基线」
 *   - either side missing / <3 samples -> `not_run` with real counts, threshold and baseline id
 *   - both sides comparable           -> compareNoRegression(candidate, live.observed)
 *                                        -> fail when candidate success rate < baseline, else pass
 * The live baseline is always `liveRevision.revisionId`; a candidate can never be compared
 * against itself silently and missing evidence never becomes `pass`.
 *
 * Blocking policy:
 *   - structure/size: any non-`pass` blocks.
 *   - replay: `pass` is always fine. A `not_run` is tolerated only for `deprecate`, or for a
 *     first publish with ZERO active cases. Having active cases but unverified/unmatched positive
 *     cases is NOT a cold start and blocks even on first publish / merge.
 *   - no_regression: `pass` is always fine. A `not_run` is tolerated for a first publish,
 *     `deprecate`, or `merge` (the human merge gate has already passed).
 * `coldStart.*` is true exactly when a gate is `not_run` AND tolerated by this policy.
 * `gates.overall` is the honest aggregate of the four gate statuses (it does not know policy).
 */
export function evaluateFunctionRevisionGates(params: FunctionRevisionGateInput): FunctionRevisionGateEvaluation {
  const { functionId, functionName, revision, activeCases, liveRevision, candidateObserved } = params;

  // ── structure / size: procedure semantics over the server-side revision ─────────────────
  const structure = evaluateStructureGate({ kind: "procedure", title: functionName, body: revision.body });
  const size = evaluateSizeGate({ kind: "procedure", body: revision.body });

  // ── replay: deterministic text-contract replay (NOT command execution) ─────────────────
  const match = matchCaseContract({
    title: functionName,
    body: replayTextOf(revision),
    cases: activeCases,
  });
  const activeCaseIds = collectCaseIds(activeCases);
  const command = replayCommand(functionId, revision.revisionId);

  let replay: GateResult;
  if (match.total === 0) {
    const reason = "无 active 验收案例（冷启动，不计通过）";
    const base = evaluateReplayGate({ status: "not_run", reason });
    replay = {
      ...base,
      method: DETERMINISTIC_REPLAY_METHOD,
      detail: `${reason}；${DETERMINISTIC_REPLAY_METHOD}：确定性文本契约回放，非真实命令执行`,
    };
  } else if (match.failed > 0) {
    const failReason = `确定性文本契约回放未通过：${String(match.failed)} 条反例被违背（${match.failedTitles.join("、")}）`;
    const base = evaluateReplayGate({ status: "fail", exit_code: 1, command, reason: failReason });
    replay = {
      ...base,
      status: "fail",
      exit_code: 1,
      command,
      method: DETERMINISTIC_REPLAY_METHOD,
      detail:
        `${failReason}；另有 ${String(match.passed)} 条通过、${String(match.unverified)} 条正向未验证；`
        + "确定性文本契约回放，非真实命令执行",
    };
  } else if (match.unverified > 0) {
    const reason =
      `确定性文本契约回放：${String(match.passed)}/${String(match.total)} 命中，${String(match.unverified)} 条正向未验证`;
    const base = evaluateReplayGate({ status: "not_run", reason });
    replay = {
      ...base,
      method: DETERMINISTIC_REPLAY_METHOD,
      detail: `${reason}；非真实命令执行`,
    };
  } else {
    // All active cases matched (positive hits, no negative violation). Digest is stable JSON with
    // fixed key order; `caseIds` preserves the caller's active-case order for later recomputation.
    const digest = sha256Hex(
      JSON.stringify({
        functionId,
        revisionId: revision.revisionId,
        caseIds: match.caseIds,
        passed: match.passed,
        failed: 0,
      }),
    );
    const base = evaluateReplayGate({
      status: "pass",
      exit_code: 0,
      command,
      output_digest: digest,
    });
    replay = {
      ...base,
      method: DETERMINISTIC_REPLAY_METHOD,
      detail:
        `确定性文本契约回放通过：${String(match.passed)}/${String(match.total)} 条 active 案例全部命中，无反例违背；`
        + "非真实命令执行",
    };
  }

  // ── no_regression: only real observed samples against the CURRENT LIVE revision ────────
  let noRegression: GateResult;
  if (liveRevision === null) {
    noRegression = evaluateNoRegressionGate({ status: "not_run", reason: "冷启动：无已上线基线" });
  } else if (liveRevision.revisionId === revision.revisionId) {
    const base = evaluateNoRegressionGate({ status: "not_run", reason: "候选即当前基线" });
    noRegression = { ...base, baseline: liveRevision.revisionId };
  } else {
    const candidateSamples = candidateObserved?.samples ?? 0;
    const baselineSamples = liveRevision.observed?.samples ?? 0;
    const missingObserved = candidateObserved === null || liveRevision.observed === null;
    const enoughSamples =
      candidateSamples >= MIN_SAMPLES_FOR_SCORE && baselineSamples >= MIN_SAMPLES_FOR_SCORE;

    if (!enoughSamples) {
      const reason =
        `不回归未运行（样本不足）：候选 samples=${String(candidateSamples)}，基线 samples=${String(baselineSamples)}，`
        + `门槛 MIN_SAMPLES_FOR_SCORE=${String(MIN_SAMPLES_FOR_SCORE)}`
        + (missingObserved ? "（null 记为 0 条实测样本，不合成通过）" : "")
        + `；baseline=${liveRevision.revisionId}`;
      const base = evaluateNoRegressionGate({ status: "not_run", reason });
      noRegression = { ...base, baseline: liveRevision.revisionId };
    } else {
      const comparison = compareNoRegression({
        candidate: candidateObserved,
        baseline: liveRevision.observed,
        baselineLocator: liveRevision.revisionId,
      });
      if (comparison === null) {
        // Defensive fallback: both sides met the sample threshold, so this should be unreachable.
        const reason =
          `不回归未运行（compareNoRegression 未给出可比结果）：候选 samples=${String(candidateSamples)}，`
          + `基线 samples=${String(baselineSamples)}，门槛 MIN_SAMPLES_FOR_SCORE=${String(MIN_SAMPLES_FOR_SCORE)}；`
          + `baseline=${liveRevision.revisionId}`;
        const base = evaluateNoRegressionGate({ status: "not_run", reason });
        noRegression = { ...base, baseline: liveRevision.revisionId };
      } else if (comparison.failed > 0) {
        const base = evaluateNoRegressionGate({
          status: "fail",
          failed: comparison.failed,
          passed: comparison.passed,
          baseline: comparison.baseline,
        });
        noRegression = {
          ...base,
          status: "fail",
          baseline: comparison.baseline,
          passed: comparison.passed,
          failed: comparison.failed,
          detail:
            `不回归未通过：候选 ${rateText(candidateObserved!)} 低于基线 ${rateText(liveRevision.observed!)}；`
            + `baseline=${comparison.baseline}`,
        };
      } else {
        const base = evaluateNoRegressionGate({
          status: "pass",
          failed: comparison.failed,
          passed: comparison.passed,
          baseline: comparison.baseline,
        });
        noRegression = {
          ...base,
          status: "pass",
          baseline: comparison.baseline,
          passed: comparison.passed,
          failed: comparison.failed,
          detail:
            `不回归通过：候选 ${rateText(candidateObserved!)} 不低于基线 ${rateText(liveRevision.observed!)}；`
            + `baseline=${comparison.baseline}`,
        };
      }
    }
  }

  // ── aggregate (honest four-status roll-up, independent of policy allowances) ───────────
  const gates: GatesResult = {
    structure,
    size,
    replay,
    no_regression: noRegression,
    overall: aggregateGateStatus([structure, size, replay, noRegression]),
  };

  // ── blocking policy (fixed gate order: structure → size → replay → no_regression) ──────
  const normalizedProposalKind = (params.proposalKind ?? "").toLowerCase();
  const isDeprecate = normalizedProposalKind === "deprecate";
  const isMerge = normalizedProposalKind === "merge";
  const isFirstPublish = liveRevision === null;

  const blocking: GateName[] = [];
  if (structure.status !== "pass") blocking.push("structure");
  if (size.status !== "pass") blocking.push("size");

  // A `fail` never becomes "cold start"; `not_run` is only tolerated by explicit policy.
  const replayToleratedNotRun =
    replay.status === "not_run"
    && (isDeprecate || (isFirstPublish && activeCases.length === 0));
  const replayAllowed = replay.status === "pass" || replayToleratedNotRun;
  if (!replayAllowed) blocking.push("replay");

  const noRegressionToleratedNotRun =
    noRegression.status === "not_run" && (isFirstPublish || isDeprecate || isMerge);
  const noRegressionAllowed = noRegression.status === "pass" || noRegressionToleratedNotRun;
  if (!noRegressionAllowed) blocking.push("no_regression");

  return {
    gates,
    blocking,
    coldStart: {
      replay: replayAllowed && replay.status !== "pass",
      noRegression: noRegressionAllowed && noRegression.status !== "pass",
    },
    baselineRevisionId: liveRevision === null ? null : liveRevision.revisionId,
    candidateRevisionId: revision.revisionId,
    activeCaseIds,
    policy: FUNCTION_ADMISSION_POLICY,
  };
}

/**
 * One-line Chinese summary of a gate evaluation (gate statuses, details and blocking gates),
 * suitable for `ADMISSION_GATE_FAILED` messages and audit rows. `detail` strings produced by this
 * module are single-line, so the result stays one line.
 */
export function summarizeGateBlocking(evaluation: {
  readonly gates: GatesResult;
  readonly blocking: readonly GateName[];
}): string {
  const parts = (["structure", "size", "replay", "no_regression"] as const).map((name) => {
    const gate = evaluation.gates[name];
    const detail = gate.detail && gate.detail.trim().length > 0 ? `：${gate.detail}` : "";
    return `${name}=${gate.status}${detail}`;
  });
  const blockingText = evaluation.blocking.length > 0 ? evaluation.blocking.join("、") : "无";
  return `四门实算（总体 ${evaluation.gates.overall}）：${parts.join("；")}；阻断门=${blockingText}`;
}
