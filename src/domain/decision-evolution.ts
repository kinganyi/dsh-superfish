/**
 * Canonical Kernel #2 (Pure Domain Core) — DecisionHub + HumanSignalBus + ReplayRunner + HumanCardTranslator.
 *
 * Product Laws:
 *  1. Ready-Only Human Inbox: structure, size, conflict scan, and automated `sf_function_cases` replay
 *     run silently in background. Only decision-ready items enter the human inbox.
 *  2. Honest Cold-Start Disclosure: brand-new domains with 0 historical cases are NOT blocked;
 *     they pass structure/size/conflict and enter Ready with an honest plain-Chinese note.
 *  3. 100% Natural Chinese Story Cards: ZERO table names, gate IDs, or DB jargon exposed to humans.
 *  4. Every Interaction Fuels Evolution (`HumanSignalBus`):
 *       - Edit-then-Adopt diff -> silently distills calibration case
 *       - Reject-with-Reason -> silently records negative case + Push down-ranking
 *       - Repeated Snooze -> attention downgrade (0 -> 1 -> 2)
 */
import { computeLineDiff } from "./projects.ts";
import { matchCaseContract } from "./function-admission.ts";
import type { ActorKind } from "./executors-policy.ts";

export const MAX_PROPOSAL_BODY_BYTES = 32_768;

export type ProposalRiskTier = "low" | "medium" | "high";

export interface PreflightCheckSummary {
  readonly passed: boolean;
  readonly structureOk: boolean;
  readonly sizeOk: boolean;
  readonly conflictCount: number;
  readonly conflictSummary: string | null;
  readonly replayTotalCases: number;
  readonly replayPassedCases: number;
  readonly replayFailedTitles: readonly string[];
  readonly coldStart: boolean;
  readonly rateLimited?: boolean;
  readonly snoozed?: boolean;
  readonly snoozedAt?: string | null;
  readonly replayUnverifiedCount?: number;
  readonly replayNote?: string | null;
  readonly blockingReason: string | null;
}

export interface HumanStoryCard {
  readonly headline: string;
  readonly originStory: string;
  readonly evidenceBasis: string;
  readonly proposedTitle: string;
  readonly proposedBody: string;
  readonly impactSummary: string;
  readonly safetyBadge: string;
  readonly preflightBadge?: string;
  readonly preflightSummary?: string;
  readonly coldStartNote: string | null;
  readonly provenanceKind: "admission" | "memory" | "function" | "vault_doc";
  readonly provenanceId: string;
}

export const EVOLUTION_PROPOSAL_KINDS = ["rule", "lesson", "procedure", "preference"] as const;
export type EvolutionProposalKind = (typeof EVOLUTION_PROPOSAL_KINDS)[number];

export function isEvolutionProposalKind(kind: string): kind is EvolutionProposalKind {
  return (EVOLUTION_PROPOSAL_KINDS as readonly string[]).includes(kind);
}

/** Permissive analysis / judge paths only. Role memory writes must reject invalid kinds. */
export function parseEvolutionProposalKind(kind: string): EvolutionProposalKind {
  return isEvolutionProposalKind(kind) ? kind : "lesson";
}

/** AI-produced tags preserve first spelling and order. Each entrypoint keeps its own cap. */
export function uniqueProposalTags(raw: unknown, limit: 16 | 20): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim().slice(0, 48);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

export interface DecisionProposalView {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly kind: EvolutionProposalKind;
  readonly riskTier: ProposalRiskTier;
  readonly title: string;
  readonly body: string;
  readonly status: "proposed" | "admitted" | "rejected" | "published" | "withdrawn";
  readonly readyState: "brewing" | "ready" | "decided" | "archived";
  readonly coldStart: boolean;
  readonly preflight: PreflightCheckSummary | null;
  readonly storyCard: HumanStoryCard;
  readonly editCount: number;
  readonly adoptedEditId: string | null;
  readonly publishedEntryId: string | null;
  readonly tags?: readonly string[];
  readonly supersedesEntryId?: string | null;
  readonly proposedBy: string;
  readonly proposedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  /** v2.9: optional "录入说明" written by the owner during review; appended to published body on adoption. */
  readonly admissionNote?: string | null;
  /** v2.9: owner-authorized AI delegation state for this admission (null when never delegated). */
  readonly aiDelegation?: AiDelegationView | null;
}

/**
 * Minimal authoritative decision facts for one admission (`mem_admissions` row).
 * Read-only host projections use this narrow shape instead of materializing a full proposal view.
 */
export interface AdmissionDecisionState {
  readonly status: DecisionProposalView["status"];
  readonly readyState: DecisionProposalView["readyState"];
}

export interface AiDelegationView {
  readonly authorizationId: string;
  readonly status: "pending" | "done" | "failed";
  readonly taskId: string;
  readonly requestedAt: string;
  readonly authorizedBy?: string | null;
  readonly authorizedByKind?: string | null;
  readonly onBehalfOf?: string | null;
  readonly recordedBy?: string | null;
  readonly decision?: "adopt" | "reject" | null;
  readonly reason?: string | null;
  readonly confidence?: number | null;
  readonly modelUsed?: string | null;
  readonly decidedAt?: string | null;
  readonly error?: string | null;
}

export interface PendingApprovalCardView {
  readonly approvalId: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly headline: string;
  readonly requestedBy: string;
  readonly requestedAt: string;
  readonly note: string;
}

export type AnalysisBatchPhase = "queued" | "running_llm" | "reporting" | "done" | "failed" | "aborted";
export const ANALYSIS_GROUP_KINDS = ["vault_analysis", "corpus_triage", "corpus_distill", "memory_consolidate"] as const;
export type AnalysisGroupKind = (typeof ANALYSIS_GROUP_KINDS)[number];

export interface VaultCategoryVocabularyItem {
  readonly category: string;
  readonly count: number;
}

export interface MarkSessionAnalystResult {
  readonly sessionUid: string;
  readonly host: string;
  readonly sessionId: string;
  readonly created: boolean;
  readonly corpusMirrored: boolean;
}

export interface AnalysisBatchView {
  readonly batchId: string;
  readonly groupKind: AnalysisGroupKind;
  readonly stage: number;
  readonly cursorStart: number;
  readonly cursorEnd: number;
  readonly itemCount: number;
  readonly status: "queued" | "running" | "done" | "failed";
  readonly keptCount: number;
  readonly junkCount: number;
  readonly proposalsCreated: number;
  readonly processedCount: number;
  readonly phase: AnalysisBatchPhase;
  readonly currentLabel: string;
  readonly modelUsed: string;
  readonly errorMessage: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly classificationsSaved?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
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

export interface AnalysisProposalInput {
  readonly scopeId: string;
  readonly kind: EvolutionProposalKind;
  readonly title: string;
  readonly body: string;
  readonly tags?: readonly string[];
  readonly sourceRefs?: readonly unknown[];
  readonly supersedesEntryId?: string | null;
}

export interface AnalysisBatchItems {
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
}

export interface AnalysisBatchProgressPatch extends AnalysisBatchItems {
  readonly processedCount?: number;
  readonly phase?: AnalysisBatchPhase;
  readonly currentLabel?: string;
  readonly modelUsed?: string;
  readonly errorMessage?: string | null;
  /**
   * Phase v2.7 (W4.1): proposals that were deliberately DROPPED during normalization, recorded so
   * that "merge proposal without sources" stops being a silent no-op. Appended (not replaced) per
   * chunk, so a batch accumulates the full rejection ledger in `summary_json.rejectedProposals`.
   */
  readonly rejectedProposals?: ReadonlyArray<{
    readonly proposalKind: string;
    readonly reasonCode: string;
    readonly targetFunctionId?: string | null;
    readonly detail?: string;
  }>;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
}

export interface AnalysisOverviewView {
  readonly vaultTotalDocs: number;
  readonly vaultAnalyzedDocs: number;
  readonly corpusTotalSegments: number;
  readonly corpusTriagedSegments: number;
  readonly corpusHighValueSegments: number;
  readonly corpusJunkSegments: number;
  readonly analystSessionsExcluded: number;
  readonly recentBatches: readonly AnalysisBatchView[];
}

export interface HumanSignalView {
  readonly signalId: string;
  readonly kind: "edit_diff" | "reject_reason" | "snooze" | "case_tag" | "outcome_ack";
  readonly targetKind: string;
  readonly targetId: string;
  readonly actor: string;
  readonly summary: string;
  readonly distilledStatus: "pending" | "distilled" | "skipped";
  readonly distilledCaseId: string | null;
  readonly createdAt: string;
}

export interface EvolutionMetrics {
  readonly readyCount: number;
  readonly brewingCount: number;
  readonly adoptedTotal: number;
  readonly editAdoptedTotal: number;
  readonly rejectedTotal: number;
  readonly signalsDistilled: number;
  readonly activeCases: number;
}

export interface EvolutionInboxView {
  readonly ready: readonly DecisionProposalView[];
  readonly brewing: readonly DecisionProposalView[];
  readonly highRiskApprovals: readonly PendingApprovalCardView[];
  readonly metrics: EvolutionMetrics;
  readonly recentSignals: readonly HumanSignalView[];
  /** Cumulative distilled signals (owner口径 2026-12-16); equals `metrics.signalsDistilled`. */
  readonly signalsTotal: number;
  /** Alias of `signalsTotal` kept explicit for the UI tab/查看全部 count. */
  readonly signalsTotalDistilled: number;
  readonly analysisOverview: AnalysisOverviewView;
  readonly maxReadyPerScope: number;
}

/** KPI-2: page over cumulative distilled signals only (`distilled_status='distilled'`). */
export interface EvolutionSignalsPageView {
  readonly items: readonly HumanSignalView[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

const HIGH_RISK_SIGNAL_RE =
  /(外发|对外发布|公开发布|飞书发送|webhook|硬删除|硬删|不可恢复|清空数据|删改生产|生产库|生产表|drop\s+table|rm\s+-rf|权限|授权策略|人门|human[\s_-]?gate|跳过审批|绕过审批|冻结红线|avoid_frozen|强制接管|takeover|凭证|密钥|api[_-]?key|token)/i;

export function classifyProposalRiskTier(
  kind: string,
  title?: string,
  body?: string,
): ProposalRiskTier {
  const normalizedKind = kind.trim().toLowerCase();
  if (
    normalizedKind === "outbound" ||
    normalizedKind === "policy" ||
    normalizedKind === "destructive" ||
    normalizedKind === "high_risk"
  ) {
    return "high";
  }
  const material = `${title ?? ""}\n${body ?? ""}`.trim();
  if (material.length > 0 && HIGH_RISK_SIGNAL_RE.test(material)) {
    return "high";
  }
  if (normalizedKind === "procedure" || normalizedKind === "rule") return "medium";
  return "low";
}

export interface ReplayCaseInput {
  readonly caseId: string;
  readonly kind: string;
  readonly title: string;
  readonly expectedBehavior: string;
  readonly avoidBehavior: string;
  /**
   * Structured input context recorded when the case was captured (`sf_function_cases.input_json`).
   *
   * v2.7 A6: plumbed through so a case's actual input is no longer discarded at the store boundary.
   * Note this is deliberately NOT consumed by `runBackgroundPreflight`'s replay matcher yet: that
   * matcher is a deterministic token-coverage check over `expectedBehavior` / `avoidBehavior`, and
   * letting free-form input text score against it would silently change gate outcomes. Defining
   * "how should the case's input constrain replay" is a product decision, not a plumbing fix.
   * Until that is specified, this field travels intact and stays visible to callers.
   */
  readonly input?: Readonly<Record<string, unknown>>;
}

/**
 * Deterministic background pre-flight & automated case replay engine.
 */
export function runBackgroundPreflight(params: {
  readonly title: string;
  readonly body: string;
  readonly existingScopeEntries: ReadonlyArray<{ readonly entryId: string; readonly title: string; readonly contentHash: string }>;
  readonly contentHash: string;
  readonly cases: readonly ReplayCaseInput[];
}): PreflightCheckSummary {
  const titleTrim = params.title.trim();
  const bodyTrim = params.body.trim();
  const structureOk = titleTrim.length >= 2 && bodyTrim.length >= 8;
  const bodyBytes = Buffer.byteLength(bodyTrim, "utf8");
  const sizeOk = bodyBytes > 0 && bodyBytes <= MAX_PROPOSAL_BODY_BYTES;

  // Duplicate / conflict scan against active scope memories
  const exactDup = params.existingScopeEntries.find((e) => e.contentHash === params.contentHash);
  const titleDup = !exactDup
    ? params.existingScopeEntries.find((e) => e.title.trim().toLowerCase() === titleTrim.toLowerCase())
    : undefined;
  const conflictCount = exactDup ? 1 : titleDup ? 1 : 0;
  const conflictSummary = exactDup
    ? `与现有记忆「${exactDup.title}」内容完全重复`
    : titleDup
      ? `与现有记忆「${titleDup.title}」同名，建议合并或改名后再提交`
      : null;

  // Automated replay over active `sf_function_cases` — delegated to the shared deterministic
  // case-contract matcher, the exact same core used by Function revision replay gates.
  const activeCases = params.cases;
  const coldStart = activeCases.length === 0;
  const replayMatch = matchCaseContract({ title: titleTrim, body: bodyTrim, cases: activeCases });
  const failedTitles = replayMatch.failedTitles;
  const passedCases = replayMatch.passed;
  const unverifiedPositiveCases = replayMatch.unverified;

  const replayNote = coldStart
    ? null
    : unverifiedPositiveCases > 0
      ? passedCases === 0
        ? "自动预检：未匹配到历史正例关键词（需人工复核）"
        : `自动预检：命中 ${passedCases}/${activeCases.length} 条用例，另有 ${unverifiedPositiveCases} 条待人工复核`
      : `自动预检：${passedCases}/${activeCases.length} 条历史用例对照通过`;

  let blockingReason: string | null = null;
  if (!structureOk) blockingReason = "标题或正文过于简略，请补充内容";
  else if (!sizeOk) blockingReason = "内容超过单条 32 KB 上限";
  else if (exactDup) blockingReason = conflictSummary;
  else if (failedTitles.length > 0) blockingReason = `未通过历史反例检查：${failedTitles.join("、")}`;

  return {
    passed: blockingReason === null,
    structureOk,
    sizeOk,
    conflictCount,
    conflictSummary,
    replayTotalCases: activeCases.length,
    replayPassedCases: passedCases,
    replayFailedTitles: failedTitles,
    coldStart,
    replayUnverifiedCount: unverifiedPositiveCases,
    replayNote,
    blockingReason,
  };
}

const KIND_HUMAN_LABEL: Readonly<Record<string, string>> = {
  rule: "一条长期规则",
  lesson: "一条实战教训",
  procedure: "一套标准操作流程",
  preference: "一条个人偏好",
};

const SCOPE_DISPLAY_ZH: Readonly<Record<string, string>> = {
  general: "通用经验",
  default: "通用经验",
  global: "通用经验",
  all: "通用经验",
  "ai-manju": "AI 漫剧",
  "ppt-master": "PPT 制作",
  "super-agent-pm": "项目总控",
  video: "视频创作",
  work: "日常工作",
  life: "个人生活",
  code: "软件研发",
  ops: "运营推进",
};

const LEGACY_SCOPE_QUOTE_RE = /「(general|default|global)」/gi;

/**
 * Maps raw scope identifiers (e.g. `general`, `ai-manju`, `code`) to natural Chinese display names.
 */
export function formatScopeDisplayName(
  scopeId: string,
  linkedFunctionName?: string | null,
): string {
  const linked = typeof linkedFunctionName === "string" ? linkedFunctionName.trim() : "";
  if (linked.length > 0) return linked;
  const trimmed = typeof scopeId === "string" ? scopeId.trim() : "";
  if (!trimmed) return "通用经验";
  const mapped = SCOPE_DISPLAY_ZH[trimmed.toLowerCase()];
  return mapped ?? trimmed;
}

export function localizeLegacyStoryCardScope(text: string): string {
  return text.replace(LEGACY_SCOPE_QUOTE_RE, "「通用经验」");
}

/**
 * Translates any proposal + preflight summary into a 100% plain natural Chinese Story Card.
 * ZERO table names, ZERO gate codes, ZERO technical jargon.
 */
export function buildHumanStoryCard(params: {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly kind: string;
  readonly title: string;
  readonly body: string;
  readonly proposedBy: string;
  readonly proposerKind?: ActorKind;
  readonly preflight: PreflightCheckSummary | null;
  readonly linkedFunctionName?: string | null;
  readonly linkedFunctionId?: string | null;
}): HumanStoryCard {
  const kindText = KIND_HUMAN_LABEL[params.kind] ?? "一条新经验";
  const domainName = formatScopeDisplayName(params.scopeId, params.linkedFunctionName);
  const isVerifiedHuman = params.proposerKind === "human";
  const originBy = isVerifiedHuman
    ? "你提交的草稿"
    : params.proposedBy.startsWith("worker") || params.proposedBy.startsWith("ai")
      ? "来自近期复盘"
      : "来自近期协作记录";

  const originStory = `${originBy}，建议新增${kindText}（适用于「${domainName}」）。`;
  const impactSummary = `适用于「${domainName}」。`;

  let safetyBadge = "后台正在自动核查冲突与历史案例…";
  let preflightBadge = safetyBadge;
  let preflightSummary = "后台尚未完成预检。";
  let coldStartNote: string | null = null;

  if (params.preflight) {
    if (params.preflight.snoozed === true) {
      safetyBadge = "已暂缓";
      preflightBadge = "已暂缓";
      preflightSummary =
        params.preflight.blockingReason
        ?? "已暂缓，可随时恢复处理。";
    } else if (params.preflight.rateLimited === true) {
      safetyBadge = "预检已通过 · 排队等候中";
      preflightBadge = safetyBadge;
      preflightSummary =
        params.preflight.blockingReason
        ?? "当前待处理数量已达上限，本条已通过检查并排队等候。";
    } else if (!params.preflight.passed) {
      safetyBadge = `预检未通过：${params.preflight.blockingReason ?? "需进一步整理"}`;
      preflightBadge = "预检未通过";
      preflightSummary = params.preflight.blockingReason ?? "预检未通过，请整理后重试。";
    } else if (params.preflight.coldStart) {
      safetyBadge = "格式与冲突检查通过（全新领域）";
      preflightBadge = safetyBadge;
      preflightSummary = "格式与冲突检查通过，当前领域暂无历史对照用例。";
      coldStartNote = "全新领域，暂无历史对照用例。";
    } else if (
      (params.preflight.replayUnverifiedCount ?? 0) > 0 ||
      params.preflight.replayPassedCases < params.preflight.replayTotalCases
    ) {
      safetyBadge = `预检通过 · 命中 ${params.preflight.replayPassedCases}/${params.preflight.replayTotalCases} 条用例`;
      preflightBadge = safetyBadge;
      preflightSummary =
        params.preflight.replayNote
        ?? `自动预检命中 ${params.preflight.replayPassedCases}/${params.preflight.replayTotalCases} 条用例，无冲突。`;
    } else {
      safetyBadge = `已完成 ${params.preflight.replayPassedCases}/${params.preflight.replayTotalCases} 条历史用例对照，无冲突`;
      preflightBadge = safetyBadge;
      preflightSummary = params.preflight.replayNote ?? safetyBadge;
    }
  }

  const evidenceBasis = isVerifiedHuman
    ? "依据：由你本人直接录入，并已通过格式与冲突检查。"
    : params.proposedBy.startsWith("analysis:")
      ? "依据：来自文档与历史对话分析。"
      : params.proposedBy.startsWith("worker")
        ? "依据：来自近期对话复盘。"
        : "依据：来自近期协作记录。";

  return {
    headline: params.title,
    originStory,
    evidenceBasis,
    proposedTitle: params.title,
    proposedBody: params.body,
    impactSummary,
    safetyBadge,
    preflightBadge,
    preflightSummary,
    coldStartNote,
    provenanceKind: params.linkedFunctionId ? "function" : "admission",
    provenanceId: params.linkedFunctionId ?? params.proposalId,
  };
}

/**
 * Pure factual Edit-then-Adopt diff capture (ZERO AI-fabricated abstract generalization!).
 * Preserves verbatim original vs edited excerpts and objective line/character change counts.
 */
export function distillEditPreference(originalBody: string, editedBody: string): {
  readonly changed: boolean;
  readonly changedLines: number;
  readonly addedChars: number;
  readonly removedChars: number;
  readonly addedLines: readonly string[];
  readonly removedLines: readonly string[];
  readonly originalExcerpt: string;
  readonly editedExcerpt: string;
  readonly distilledExpected: string;
  readonly distilledAvoid: string;
} {
  const diff = computeLineDiff(originalBody, editedBody);
  const addedLines = diff.filter((d) => d.kind === "add" && d.text.trim().length > 0).map((d) => d.text.trim());
  const removedLines = diff.filter((d) => d.kind === "remove" && d.text.trim().length > 0).map((d) => d.text.trim());
  const changed = addedLines.length > 0 || removedLines.length > 0;
  const changedLines = Math.max(addedLines.length, removedLines.length);
  const addedChars = addedLines.reduce((sum, l) => sum + l.length, 0);
  const removedChars = removedLines.reduce((sum, l) => sum + l.length, 0);
  const originalExcerpt = originalBody.trim().slice(0, 600);
  const editedExcerpt = editedBody.trim().slice(0, 600);
  return {
    changed,
    changedLines,
    addedChars,
    removedChars,
    addedLines,
    removedLines,
    originalExcerpt,
    editedExcerpt,
    // Strictly factual verbatim comparison — NEVER invent synthetic rules on behalf of the human!
    distilledExpected: `【定稿原文】${editedExcerpt}`,
    distilledAvoid: `【修订前原稿】${originalExcerpt}`,
  };
}

/**
 * Strict Judge verdict parser for `AiTaskWorker` (`NONE | NEW | REVISE`).
 */
export interface JudgeVerdict {
  readonly action: "NONE" | "NEW" | "REVISE";
  readonly kind?: EvolutionProposalKind;
  readonly scopeId?: string;
  readonly title?: string;
  readonly body?: string;
  readonly rationale?: string;
  readonly targetProposalId?: string;
}

export function parseJudgeVerdict(rawText: string):
  | { readonly ok: true; readonly verdict: JudgeVerdict }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = rawText.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const jsonText = fenced ? fenced[1]!.trim() : trimmed;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "not_an_object" };
  }
  const obj = parsed as Record<string, unknown>;

  // Support `taste_distill` preference draft JSON envelopes
  const nestedDraft =
    (obj.preferenceDraft && typeof obj.preferenceDraft === "object" && !Array.isArray(obj.preferenceDraft)
      ? (obj.preferenceDraft as Record<string, unknown>)
      : obj.draft && typeof obj.draft === "object" && !Array.isArray(obj.draft)
        ? (obj.draft as Record<string, unknown>)
        : null);

  if (obj.action === undefined && (obj.hasPreference === false || obj.preferenceDraft === null)) {
    return {
      ok: true,
      verdict: {
        action: "NONE",
        rationale: typeof obj.rationale === "string" ? obj.rationale : typeof obj.reason === "string" ? obj.reason : "",
      },
    };
  }

  const sourceObj = nestedDraft ?? obj;
  const rawAction =
    typeof obj.action === "string" && obj.action.trim().length > 0
      ? obj.action.trim().toUpperCase()
      : nestedDraft || obj.hasPreference === true || (typeof obj.preference === "string" && obj.preference.trim().length > 0)
        ? "NEW"
        : "";
  const action = rawAction;
  if (action !== "NONE" && action !== "NEW" && action !== "REVISE") {
    return { ok: false, reason: `invalid_action:${action}` };
  }
  if (action === "NONE") {
    return {
      ok: true,
      verdict: {
        action: "NONE",
        rationale: typeof obj.rationale === "string" ? obj.rationale : typeof obj.reason === "string" ? obj.reason : "",
      },
    };
  }
  const title =
    typeof sourceObj.title === "string"
      ? sourceObj.title.trim()
      : typeof obj.title === "string"
        ? obj.title.trim()
        : "";
  const body =
    typeof sourceObj.body === "string"
      ? sourceObj.body.trim()
      : typeof sourceObj.preference === "string"
        ? sourceObj.preference.trim()
        : typeof obj.body === "string"
          ? obj.body.trim()
          : typeof obj.preference === "string"
            ? obj.preference.trim()
            : "";
  if (!title || !body) {
    return { ok: false, reason: "missing_title_or_body" };
  }
  const rawKind = String(sourceObj.kind ?? obj.kind ?? (nestedDraft || obj.hasPreference === true ? "preference" : "lesson"));
  const kind = parseEvolutionProposalKind(rawKind);
  const scopeCandidate =
    typeof sourceObj.scopeId === "string" && sourceObj.scopeId.trim()
      ? sourceObj.scopeId.trim()
      : typeof obj.scopeId === "string" && obj.scopeId.trim()
        ? obj.scopeId.trim()
        : "通用经验";
  const rationale =
    typeof sourceObj.rationale === "string"
      ? sourceObj.rationale
      : typeof obj.rationale === "string"
        ? obj.rationale
        : typeof obj.reason === "string"
          ? obj.reason
          : "";
  const targetProposalId =
    typeof sourceObj.targetProposalId === "string" && sourceObj.targetProposalId.trim()
      ? sourceObj.targetProposalId.trim()
      : typeof obj.targetProposalId === "string" && obj.targetProposalId.trim()
        ? obj.targetProposalId.trim()
        : undefined;
  return {
    ok: true,
    verdict: {
      action,
      kind,
      scopeId: scopeCandidate,
      title,
      body,
      rationale,
      ...(targetProposalId ? { targetProposalId } : {}),
    },
  };
}
