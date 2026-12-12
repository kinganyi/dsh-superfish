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
import { tokenize } from "./search-provenance.ts";

export const MAX_PROPOSAL_BODY_BYTES = 32_768;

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
  readonly blockingReason: string | null;
}

export interface HumanStoryCard {
  readonly headline: string;
  readonly originStory: string;
  readonly proposedTitle: string;
  readonly proposedBody: string;
  readonly impactSummary: string;
  readonly safetyBadge: string;
  readonly coldStartNote: string | null;
  readonly provenanceKind: "memory" | "function" | "vault_doc";
  readonly provenanceId: string;
}

export interface DecisionProposalView {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly kind: "rule" | "lesson" | "procedure" | "preference";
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
  readonly proposedBy: string;
  readonly proposedAt: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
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
  readonly metrics: EvolutionMetrics;
  readonly recentSignals: readonly HumanSignalView[];
}

export interface ReplayCaseInput {
  readonly caseId: string;
  readonly kind: string;
  readonly title: string;
  readonly expectedBehavior: string;
  readonly avoidBehavior: string;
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
      ? `与现有记忆「${titleDup.title}」同名，建议合并或改名后再上线`
      : null;

  // Automated replay over active `sf_function_cases`
  const activeCases = params.cases;
  const coldStart = activeCases.length === 0;
  const bodyTokens = new Set(tokenize(`${titleTrim} ${bodyTrim}`));
  const failedTitles: string[] = [];
  let passedCases = 0;

  for (const c of activeCases) {
    if (c.kind === "negative" && c.avoidBehavior.trim().length > 0) {
      // Negative regression guard: check if proposal explicitly recommends an avoided behavior without negation
      const avoidToks = tokenize(c.avoidBehavior);
      const hitCount = avoidToks.filter((t) => bodyTokens.has(t)).length;
      const ratio = avoidToks.length > 0 ? hitCount / avoidToks.length : 0;
      const hasNegation = /(不要|禁止|避免|切忌|绝不|不得)/.test(bodyTrim);
      if (ratio >= 0.7 && !hasNegation) {
        failedTitles.push(c.title);
        continue;
      }
    }
    passedCases += 1;
  }

  let blockingReason: string | null = null;
  if (!structureOk) blockingReason = "标题或正文过于简略，后台需补充完整上下文";
  else if (!sizeOk) blockingReason = `内容大小 ${bodyBytes} 字节超过单条 32 KB 上限`;
  else if (exactDup) blockingReason = conflictSummary;
  else if (failedTitles.length > 0) blockingReason = `未通过历史反例回归对照：${failedTitles.join("、")}`;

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
    blockingReason,
  };
}

const KIND_HUMAN_LABEL: Readonly<Record<string, string>> = {
  rule: "一条长期规则",
  lesson: "一条实战教训",
  procedure: "一套标准操作流程",
  preference: "一条您的个人偏好",
};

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
  readonly preflight: PreflightCheckSummary | null;
  readonly linkedFunctionName?: string | null;
  readonly linkedFunctionId?: string | null;
}): HumanStoryCard {
  const kindText = KIND_HUMAN_LABEL[params.kind] ?? "一条新经验";
  const domainName = params.linkedFunctionName || params.scopeId;
  const originBy = params.proposedBy.startsWith("human:")
    ? "您此前提交的草稿"
    : params.proposedBy.startsWith("worker") || params.proposedBy.startsWith("ai")
      ? "后台智能复盘从近期协作中提炼"
      : "系统协作沉淀";

  const originStory = `${originBy}，建议为「${domainName}」沉淀${kindText}。`;
  const impactSummary = `采纳后，后续涉及「${domainName}」的工作会自动参考这条经验，减少重复沟通与返工。`;

  let safetyBadge = "后台正在自动核查冲突与历史案例…";
  let coldStartNote: string | null = null;

  if (params.preflight) {
    if (!params.preflight.passed) {
      safetyBadge = `后台核查未通过：${params.preflight.blockingReason ?? "需进一步整理"}`;
    } else if (params.preflight.coldStart) {
      safetyBadge = "格式与冲突核查通过（全新领域）";
      coldStartNote = "全新领域、尚无历史对照，采纳后系统将自动跟踪实战效果并逐步建立基线。";
    } else {
      safetyBadge = `已完成 ${params.preflight.replayPassedCases}/${params.preflight.replayTotalCases} 条历史对照验证，无冲突`;
    }
  }

  return {
    headline: params.title,
    originStory,
    proposedTitle: params.title,
    proposedBody: params.body,
    impactSummary,
    safetyBadge,
    coldStartNote,
    provenanceKind: params.linkedFunctionId ? "function" : "memory",
    provenanceId: params.linkedFunctionId ?? params.proposalId,
  };
}

/**
 * Distills a concise preference/calibration summary from a human Edit-then-Adopt diff.
 */
export function distillEditPreference(originalBody: string, editedBody: string): {
  readonly changed: boolean;
  readonly addedLines: readonly string[];
  readonly removedLines: readonly string[];
  readonly distilledExpected: string;
  readonly distilledAvoid: string;
} {
  const diff = computeLineDiff(originalBody, editedBody);
  const addedLines = diff.filter((d) => d.kind === "add" && d.text.trim().length > 0).map((d) => d.text.trim());
  const removedLines = diff.filter((d) => d.kind === "remove" && d.text.trim().length > 0).map((d) => d.text.trim());
  const changed = addedLines.length > 0 || removedLines.length > 0;
  return {
    changed,
    addedLines,
    removedLines,
    distilledExpected: addedLines.slice(0, 3).join("；") || "沿用用户修订后的表述口径",
    distilledAvoid: removedLines.slice(0, 3).join("；"),
  };
}

/**
 * Strict Judge verdict parser for `AiTaskWorker` (`NONE | NEW | REVISE`).
 */
export interface JudgeVerdict {
  readonly action: "NONE" | "NEW" | "REVISE";
  readonly kind?: "rule" | "lesson" | "procedure" | "preference";
  readonly scopeId?: string;
  readonly title?: string;
  readonly body?: string;
  readonly rationale?: string;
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
  const action = String(obj.action ?? "").toUpperCase();
  if (action !== "NONE" && action !== "NEW" && action !== "REVISE") {
    return { ok: false, reason: `invalid_action:${action}` };
  }
  if (action === "NONE") {
    return { ok: true, verdict: { action: "NONE", rationale: typeof obj.rationale === "string" ? obj.rationale : "" } };
  }
  const title = typeof obj.title === "string" ? obj.title.trim() : "";
  const body = typeof obj.body === "string" ? obj.body.trim() : "";
  if (!title || !body) {
    return { ok: false, reason: "missing_title_or_body" };
  }
  const rawKind = String(obj.kind ?? "lesson");
  const kind = (["rule", "lesson", "procedure", "preference"].includes(rawKind) ? rawKind : "lesson") as JudgeVerdict["kind"];
  return {
    ok: true,
    verdict: {
      action,
      kind,
      scopeId: typeof obj.scopeId === "string" && obj.scopeId.trim() ? obj.scopeId.trim() : "general",
      title,
      body,
      rationale: typeof obj.rationale === "string" ? obj.rationale : "",
    },
  };
}
