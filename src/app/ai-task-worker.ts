/**
 * Layer 3 — 3-Stage Lock-Free `AiTaskWorker` (`src/app/ai-task-worker.ts`).
 *
 * Strictly obeys the 3-stage SQLite lock discipline:
 *   Stage 1 (sync short DB tx): lease next queued `sf_ai_tasks` row (respecting `sf_ai_budget`) and release SQLite.
 *   Stage 2 (async LLM OUTSIDE SQLite): resolve `provider` + `model` via `llm-runtime-helper.ts`,
 *           stream via `streamLlmText` (inside `withoutInitiator`, handling all 5 `FinishReason` kinds),
 *           and parse via the registered `AiTaskHandler` strategy.
 *   Stage 3 (sync short DB tx): commit via `handler.commitResult` OR fail-closed to `parked`.
 *
 * Strategy registry (`AiTaskHandler` map) allows Phase C `function_draft` (and future task kinds)
 * to plug in cleanly with zero changes to the 3-stage lock-free core.
 * Strictly display-only stream weights are never consulted by this worker.
 */
import type { FunctionProposalKind, FunctionStepDraft } from "../domain/bots-functions.ts";
import { parseJudgeVerdict, type JudgeVerdict } from "../domain/decision-evolution.ts";
import type { EngineForWorker } from "../domain/engine.ts";
import type { Effect } from "../domain/types.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";
import {
  createCombinedAbortSignal,
  extractJsonObject,
  resolveLlmRoute,
  splitProviderModelRef,
  streamLlmText,
  type DshAgentDefaultModelLike,
  type DshAgentsRuntimeLike,
  type DshFinishReasonKind,
  type DshLlmGenerateOptions,
  type DshLlmRuntimeLike,
  type DshLlmStreamChunk,
} from "./llm-runtime-helper.ts";

export {
  createCombinedAbortSignal,
  resolveLlmRoute,
  splitProviderModelRef,
  type DshAgentDefaultModelLike,
  type DshAgentsRuntimeLike,
  type DshFinishReasonKind,
  type DshLlmGenerateOptions,
  type DshLlmRuntimeLike,
  type DshLlmStreamChunk,
};

export type LeasedAiTask = NonNullable<
  Extract<ReturnType<EngineForWorker["leaseNextAiTask"]>, { readonly ok: true }>["data"]["leased"]
>;

export interface WorkerTickOutcome {
  readonly status: "idle" | "done" | "parked";
  readonly taskId?: string;
  readonly action?: string;
  readonly proposalId?: string;
  readonly reason?: string;
}

export interface AiTaskPromptSpec {
  readonly system: string;
  readonly prompt: string;
  readonly maxTokens?: number;
}

export interface AiTaskCommitOutcome {
  readonly ok: boolean;
  readonly action?: string;
  readonly proposalId?: string;
  readonly parkReason?: string;
  readonly parkMeta?: Record<string, unknown>;
  readonly effects?: readonly Effect[];
}

export interface AiTaskHandler<TParsed = unknown> {
  readonly kind: string;
  preferredModelKinds(payload: Record<string, unknown>): readonly string[];
  buildPrompt(task: LeasedAiTask, engine: EngineForWorker): AiTaskPromptSpec;
  parseAndValidate(
    rawText: string,
    task: LeasedAiTask,
  ):
    | { readonly ok: true; readonly data: TParsed }
    | { readonly ok: false; readonly parkReason?: string; readonly reason: string };
  commitResult(
    engine: EngineForWorker,
    task: LeasedAiTask,
    parsed: TParsed,
    route: { readonly provider: string; readonly model: string },
  ): AiTaskCommitOutcome;
}

const DEFAULT_STREAM_TIMEOUT_MS = 60_000;

const DEFAULT_JUDGE_SYSTEM_PROMPT =
  "你是 SuperFish 进化评审助手。scopeId 请使用简洁中文领域名（如「通用经验」「AI漫剧」「软件研发」「内容运营」「个人偏好」，或沿用输入指定的职能/领域标识），严禁随意输出英文 general。" +
  "仅输出严格 JSON（不要附加解释）：" +
  '{"action":"NONE"|"NEW"|"REVISE","kind":"rule"|"lesson"|"procedure"|"preference","scopeId":"通用经验","title":"...","body":"...","rationale":"..."}';

const TASTE_DISTILL_SYSTEM_PROMPT =
  "你是 SuperFish 的「改后采纳」品味剖析器。请严格基于人类对同一条提案的「修改前原文」与「修改后定稿」之间的客观差异，" +
  "判断是否体现了可复用、可验证的表达或决策偏好。严禁臆造原文与定稿中未出现的新规则或扩大适用范围；" +
  "若仅属偶发笔误、局部措辞微调或无法归纳出稳定偏好，必须返回 NONE。" +
  "scopeId 请沿用原提案领域或使用简洁中文领域名（如「通用经验」「AI漫剧」「软件研发」「内容运营」「个人偏好」），严禁随意输出英文 general。" +
  "仅输出严格 JSON（不加额外说明）：" +
  '{"action":"NONE"|"NEW","kind":"preference","scopeId":"通用经验","title":"...","body":"...","rationale":"..."}';

const ADMISSION_JUDGE_SYSTEM_PROMPT =
  "你是 SuperFish 的记忆准入评审官。人类所有者已明确授权你代其裁决一条待拍板记忆是否准入（采纳上线或拒绝）。" +
  "只依据给定材料独立判断，不要臆造材料外事实。采纳标准：事实正确、边界清楚、可复用，且不与已有规则冲突；" +
  "纯技术类条目重点核对技术判断是否成立、是否有前提条件/版本或场景限定。若内容含糊、证据不足、可能误导或只是低价值重复，应拒绝；不要因为『看起来专业』而采纳。" +
  "仅输出严格 JSON（不要附加解释或 markdown）：" +
  '{"action":"adopt"|"reject","reason":"不超过100字的中文理由","confidence":0到100的整数}';

const FUNCTION_DRAFT_SYSTEM_PROMPT =
  "你是 SuperFish 职能修订起草助手。请结合给定职能的当前版本正文、步骤、边界（covers / doesNotCover）、修订动机（whyChange）以及相关活跃记忆，起草一份高质量的职能修订草案（仅进入 proposed 待审态，绝不宣称已发布）。" +
  "必须输出非空 prediction 对象（包含预期改善效果与可观测指标）。" +
  "必须仅输出严格 JSON（不要输出解释性文字）：" +
  '{"body":"修订后的完整职能正文（Markdown）","covers":["覆盖范围1"],"doesNotCover":["明确排除边界1"],"steps":[{"title":"步骤标题","instruction":"具体执行说明","acceptance":"验收标准","evidenceRequired":true}],"whyChange":"本次修订原因","rootCause":"问题根因分析","prediction":{"expectedImpact":"预期收益说明","metrics":["可观测指标1"]}}';

interface ParsedFunctionDraft {
  readonly body: string;
  readonly covers?: readonly string[];
  readonly doesNotCover?: readonly string[];
  readonly steps?: readonly FunctionStepDraft[];
  readonly whyChange: string;
  readonly rootCause: string;
  readonly prediction: Record<string, unknown>;
}

interface AdmissionJudgeVerdict {
  readonly action: "adopt" | "reject";
  readonly reason: string;
  readonly confidence: number | null;
}

export function parseAdmissionJudgeVerdict(rawText: string):
  | { readonly ok: true; readonly data: AdmissionJudgeVerdict }
  | { readonly ok: false; readonly parkReason: string; readonly reason: string } {
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return { ok: false, parkReason: "invalid_admission_judge_output", reason: "模型输出无法解析为合法 JSON 对象" };
  }
  const rawAction = typeof obj.action === "string" ? obj.action.trim().toLowerCase() : "";
  if (rawAction !== "adopt" && rawAction !== "reject") {
    return { ok: false, parkReason: "invalid_admission_judge_output", reason: `invalid action: ${rawAction || "(empty)"}` };
  }
  const reason = typeof obj.reason === "string" ? obj.reason.trim().slice(0, 500) : "";
  if (!reason) {
    return { ok: false, parkReason: "invalid_admission_judge_output", reason: "missing reason" };
  }
  let confidence: number | null = null;
  if (typeof obj.confidence === "number" && Number.isFinite(obj.confidence)) {
    confidence = Math.max(0, Math.min(100, Math.round(obj.confidence)));
  }
  return { ok: true, data: { action: rawAction === "adopt" ? "adopt" : "reject", reason, confidence } };
}

function buildAdmissionJudgePrompt(payload: Record<string, unknown>): string {
  const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const lines: string[] = [
    `领域: ${str(payload.scopeId) || "通用经验"}`,
    `类型: ${str(payload.kind) || "lesson"}`,
    `风险档: ${str(payload.riskTier) || "unknown"}`,
    `提案标题: ${str(payload.title)}`,
    `拟入库正文:\n${str(payload.body).slice(0, 4000)}`,
  ];
  const tags = Array.isArray(payload.tags) ? payload.tags.map((t) => String(t)).filter(Boolean) : [];
  if (tags.length > 0) lines.push(`标签: ${tags.join("、")}`);
  const card = payload.storyCard;
  if (card && typeof card === "object" && !Array.isArray(card)) {
    const c = card as Record<string, unknown>;
    const cardLines = [
      str(c.originStory) ? `来源故事: ${str(c.originStory).slice(0, 600)}` : "",
      str(c.evidenceBasis) ? `证据依据: ${str(c.evidenceBasis).slice(0, 800)}` : "",
      str(c.impactSummary) ? `生效影响: ${str(c.impactSummary).slice(0, 400)}` : "",
      str(c.safetyBadge) ? `安全徽标: ${str(c.safetyBadge)}` : "",
      str(c.preflightSummary) ? `预检摘要: ${str(c.preflightSummary).slice(0, 400)}` : "",
    ].filter(Boolean);
    if (cardLines.length > 0) lines.push(cardLines.join("\n"));
  }
  const preflight = payload.preflight;
  if (preflight && typeof preflight === "object" && !Array.isArray(preflight)) {
    const p = preflight as Record<string, unknown>;
    lines.push(
      `预检事实: passed=${String(p.passed ?? "")}, conflictCount=${String(p.conflictCount ?? 0)}, replayTotalCases=${String(p.replayTotalCases ?? 0)}, replayFailedTitles=${Array.isArray(p.replayFailedTitles) ? p.replayFailedTitles.length : 0}`,
    );
  }
  lines.push("请裁决：这条提案应被采纳上线（action=\"adopt\"）还是拒绝（action=\"reject\"）？只返回严格 JSON。");
  return lines.join("\n\n");
}

function hasNonEmptyPredictionValue(obj: unknown): obj is Record<string, unknown> {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const rec = obj as Record<string, unknown>;
  return Object.values(rec).some((v) => {
    if (v === null || v === undefined) return false;
    if (typeof v === "string") return v.trim().length > 0;
    if (Array.isArray(v)) return v.length > 0;
    if (typeof v === "object") return Object.keys(v as Record<string, unknown>).length > 0;
    return true;
  });
}

function parseFunctionDraftOutput(rawText: string):
  | { readonly ok: true; readonly data: ParsedFunctionDraft }
  | { readonly ok: false; readonly parkReason: string; readonly reason: string } {
  const obj = extractJsonObject(rawText);
  if (!obj) {
    return {
      ok: false,
      parkReason: "invalid_function_draft_output",
      reason: "模型输出无法解析为合法 JSON 对象",
    };
  }
  const body = typeof obj.body === "string" ? obj.body.trim() : "";
  if (body.length < 8) {
    return {
      ok: false,
      parkReason: "invalid_function_draft_output",
      reason: "function_draft 缺少有效的 body 正文（至少 8 字符）",
    };
  }
  const rawPrediction = obj.prediction ?? obj.predictionJson;
  if (!hasNonEmptyPredictionValue(rawPrediction)) {
    return {
      ok: false,
      parkReason: "invalid_function_draft_output",
      reason: "function_draft 必须包含非空 prediction 对象（禁止空预测提交审核）",
    };
  }

  const covers = Array.isArray(obj.covers)
    ? obj.covers.map((c) => String(c).trim()).filter(Boolean)
    : undefined;
  const doesNotCover = Array.isArray(obj.doesNotCover)
    ? obj.doesNotCover.map((c) => String(c).trim()).filter(Boolean)
    : undefined;

  let steps: FunctionStepDraft[] | undefined;
  if (Array.isArray(obj.steps)) {
    const parsedSteps: FunctionStepDraft[] = [];
    for (let i = 0; i < obj.steps.length; i += 1) {
      const item = obj.steps[i];
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === "string" ? rec.title.trim() : "";
      const instruction = typeof rec.instruction === "string" ? rec.instruction.trim() : "";
      if (!title && !instruction) continue;
      parsedSteps.push({
        ordinal:
          typeof rec.ordinal === "number" && Number.isFinite(rec.ordinal)
            ? Math.floor(rec.ordinal)
            : i + 1,
        title: (title || `步骤 ${i + 1}`).slice(0, 160),
        instruction: (instruction || title).slice(0, 2000),
        acceptance:
          typeof rec.acceptance === "string" && rec.acceptance.trim().length > 0
            ? rec.acceptance.trim().slice(0, 500)
            : "步骤完成并留存可核查产物证据",
        evidenceRequired: rec.evidenceRequired !== false,
      });
    }
    if (parsedSteps.length > 0) steps = parsedSteps;
  }

  const whyChange = typeof obj.whyChange === "string" ? obj.whyChange.trim().slice(0, 1000) : "";
  const rootCause = typeof obj.rootCause === "string" ? obj.rootCause.trim().slice(0, 1000) : "";

  return {
    ok: true,
    data: {
      body: body.slice(0, 16_000),
      ...(covers ? { covers } : {}),
      ...(doesNotCover ? { doesNotCover } : {}),
      ...(steps ? { steps } : {}),
      whyChange,
      rootCause,
      prediction: rawPrediction,
    },
  };
}

function createFunctionDraftTaskHandler(): AiTaskHandler<ParsedFunctionDraft> {
  return {
    kind: "function_draft",
    preferredModelKinds: () => ["function_draft", "distill", "review", "default"],
    buildPrompt(task, engine) {
      const functionId =
        typeof task.payload.functionId === "string" && task.payload.functionId.trim().length > 0
          ? task.payload.functionId.trim()
          : "";
      const whyChange = typeof task.payload.whyChange === "string" ? task.payload.whyChange.trim() : "";
      const proposalKind =
        typeof task.payload.proposalKind === "string" && task.payload.proposalKind.trim().length > 0
          ? task.payload.proposalKind.trim()
          : "improve";
      const explicitMemIds = Array.isArray(task.payload.memEntryIds)
        ? task.payload.memEntryIds.map((m) => String(m).trim()).filter(Boolean)
        : [];
      // Phase v2.7 (W5.4): carry registered cases into the draft prompt. Without them the model
      // rewrote a function blind to what had actually gone right / wrong in past executions.
      const explicitCaseIds = Array.isArray(task.payload.caseIds)
        ? task.payload.caseIds.map((c) => String(c).trim()).filter(Boolean)
        : [];

      // Stage 1 sync read: load current function detail + top-12 active memories
      const fnRes = functionId ? engine.getFunctionDetail(functionId) : null;
      const fn = fnRes && fnRes.ok ? fnRes.data : null;
      const memRes = engine.listMemories({ limit: 12 });
      const allMems = memRes.ok ? memRes.data : [];
      const memDigest = allMems.slice(0, 12).map((m) => ({
        entryId: m.entryId,
        kind: m.kind,
        scope: `${m.scopeKind}:${m.scopeId}`,
        title: m.title,
        excerpt: (m.body ?? "").replace(/\s+/g, " ").trim().slice(0, 220),
        priority: explicitMemIds.includes(m.entryId) ? "referenced" : "context",
      }));

      const fnSection = fn
        ? JSON.stringify(
            {
              functionId: fn.functionId,
              slug: fn.slug,
              name: fn.name,
              summary: fn.summary,
              level: fn.level,
              status: fn.status,
              revision: fn.revision,
              covers: fn.covers,
              doesNotCover: fn.doesNotCover,
              body: fn.body.slice(0, 4000),
              steps: fn.steps.map((s) => ({
                ordinal: s.ordinal,
                title: s.title,
                instruction: s.instruction,
                acceptance: s.acceptance,
                evidenceRequired: s.evidenceRequired,
              })),
            },
            null,
            2,
          )
        : `未找到现有职能详情（functionId=${functionId || "unknown"}）`;

      const allCases = fn ? fn.cases.filter((c) => c.status === "active") : [];
      const selectedCases = (
        explicitCaseIds.length > 0
          ? allCases.filter((c) => explicitCaseIds.includes(c.caseId))
          : allCases
      )
        .slice(0, 6)
        .map((c) => ({
          caseId: c.caseId,
          kind: c.kind,
          title: c.title,
          expectedBehavior: String(c.expectedBehavior ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
          avoidBehavior: String(c.avoidBehavior ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
        }));
      const caseSection =
        selectedCases.length > 0
          ? `--- 关联案例（${selectedCases.length} 条，务必遵守其期望行为、规避其反例） ---\n${JSON.stringify(selectedCases, null, 2)}`
          : "--- 关联案例 ---\n本次无历史案例参照（该职能尚无已登记案例）。请在 rootCause 中如实说明缺乏历史证据。";

      // v2.10 — a revision draft must see how the CURRENT LIVE revision actually scored.
      const liveRevision = fn?.currentRevisionId
        ? (fn.revisions ?? []).find((r) => r.revisionId === fn.currentRevisionId) ?? null
        : null;
      const liveHasObserved =
        liveRevision !== null && liveRevision.observedJson !== null
        && typeof liveRevision.observedJson === "object"
        && Object.keys(liveRevision.observedJson).length > 0;
      const liveHasUtility =
        liveRevision !== null && liveRevision.utilityJson !== null
        && typeof liveRevision.utilityJson === "object"
        && Object.keys(liveRevision.utilityJson).length > 0;
      const scorecardSection = [
        "--- 当前线上版本实测记分卡（observed_json / utility_json） ---",
        liveRevision !== null && (liveHasObserved || liveHasUtility)
          ? JSON.stringify(
              {
                revisionId: liveRevision.revisionId,
                revision: liveRevision.revision,
                observed: liveRevision.observedJson,
                utility: liveRevision.utilityJson,
              },
              null,
              2,
            )
          : "暂无实测样本",
      ].join("\n");

      return {
        system: FUNCTION_DRAFT_SYSTEM_PROMPT,
        prompt: [
          `任务类型: function_draft（提案类型: ${proposalKind}）`,
          `目标职能 ID: ${functionId || "未指定"}`,
          whyChange ? `修订动机 / 人类要求: ${whyChange}` : "",
          explicitMemIds.length > 0 ? `重点参考记忆 ID: ${explicitMemIds.join(", ")}` : "",
          `--- 当前职能详情 ---\n${fnSection}`,
          `--- 相关活跃记忆（Top-12） ---\n${JSON.stringify(memDigest, null, 2)}`,
          caseSection,
          scorecardSection,
          "请输出严格 JSON 格式的修订草案（body, covers, doesNotCover, steps, whyChange, rootCause, prediction）。",
        ]
          .filter(Boolean)
          .join("\n\n"),
        maxTokens: 4096,
      };
    },
    parseAndValidate(rawText) {
      return parseFunctionDraftOutput(rawText);
    },
    commitResult(engine, task, parsed, route) {
      const functionId =
        typeof task.payload.functionId === "string" && task.payload.functionId.trim().length > 0
          ? task.payload.functionId.trim()
          : "";
      if (!functionId) {
        return {
          ok: false,
          parkReason: "missing_function_id",
          parkMeta: { message: "function_draft 任务缺少有效 payload.functionId" },
        };
      }
      const memEntryIds = Array.isArray(task.payload.memEntryIds)
        ? task.payload.memEntryIds.map((m) => String(m).trim()).filter(Boolean)
        : [];
      const firstMemId = memEntryIds[0] ?? null;
      const rawProposalKind =
        typeof task.payload.proposalKind === "string" ? task.payload.proposalKind.trim().toLowerCase() : "improve";
      const proposalKind: FunctionProposalKind = (["create", "improve", "deprecate", "merge"].includes(
        rawProposalKind,
      )
        ? rawProposalKind
        : "improve") as FunctionProposalKind;
      const mergeSourceIds =
        proposalKind === "merge" && Array.isArray(task.payload.mergeSourceIds)
          ? task.payload.mergeSourceIds.map((id) => String(id).trim()).filter(Boolean)
          : undefined;
      const mergeStrategy = proposalKind === "merge" ? ("deep_copy" as const) : undefined;
      const payloadWhy = typeof task.payload.whyChange === "string" ? task.payload.whyChange.trim() : "";

      // v2.10 — persist the ACTUAL cases used to draft (same rule as buildPrompt) + auto-trigger
      // provenance into the revision's context_json so "case -> revision" is traceable.
      const fnResForCases = engine.getFunctionDetail(functionId);
      const fnForCases = fnResForCases.ok ? fnResForCases.data : null;
      const allActiveCases = fnForCases ? fnForCases.cases.filter((c) => c.status === "active") : [];
      const explicitCaseIds = Array.isArray(task.payload.caseIds)
        ? task.payload.caseIds.map((c) => String(c).trim()).filter(Boolean)
        : [];
      const selectedCaseIds = (
        explicitCaseIds.length > 0
          ? allActiveCases.filter((c) => explicitCaseIds.includes(c.caseId))
          : allActiveCases
      )
        .slice(0, 6)
        .map((c) => c.caseId);
      const trigger = typeof task.payload.trigger === "string" ? task.payload.trigger.trim() : "";
      const draftContextJson: Record<string, unknown> = {
        ...(selectedCaseIds.length > 0 ? { calibrationCaseIds: selectedCaseIds } : {}),
        ...(trigger ? { autoTrigger: trigger } : {}),
      };

      // Stage 3 sync short tx: create draft -> submit to `proposed` (NEVER auto-publish!)
      const draftRes = engine.createFunctionRevisionDraft(
        functionId,
        {
          body: parsed.body,
          steps: parsed.steps,
          covers: parsed.covers,
          doesNotCover: parsed.doesNotCover,
          whyChange: parsed.whyChange || payloadWhy || "由 AI 起草职能修订提案",
          rootCause: parsed.rootCause,
          predictionJson: parsed.prediction,
          memEntryId: firstMemId,
          memEntryIds: memEntryIds.length > 0 ? memEntryIds : undefined,
          proposalKind,
          mergeSourceIds,
          mergeStrategy,
          contextJson: draftContextJson,
        },
        "ai-task-worker",
      );
      if (!draftRes.ok) {
        return {
          ok: false,
          parkReason: "function_draft_create_failed",
          parkMeta: { code: draftRes.code, message: draftRes.message, functionId },
        };
      }

      const revisionId = draftRes.data.revisionId;
      const submitRes = engine.submitFunctionRevisionProposal(revisionId, "ai-task-worker");
      if (!submitRes.ok) {
        return {
          ok: false,
          parkReason: "function_draft_submit_failed",
          parkMeta: { code: submitRes.code, message: submitRes.message, functionId, revisionId },
        };
      }

      engine.completeAiTask(task.taskId, task.estimateUnits, {
        action: "FUNCTION_DRAFT_PROPOSED",
        provider: route.provider,
        model: route.model,
        functionId,
        revisionId: submitRes.data.revisionId,
        revision: submitRes.data.revision,
        status: submitRes.data.status,
      });

      return {
        ok: true,
        action: "FUNCTION_DRAFT_PROPOSED",
        proposalId: submitRes.data.revisionId,
        effects: [...draftRes.effects, ...submitRes.effects],
      };
    },
  };
}

function commitJudgeVerdict(
  engine: EngineForWorker,
  task: LeasedAiTask,
  verdict: JudgeVerdict,
  route: { readonly provider: string; readonly model: string },
  forceProposalKind?: "preference",
): AiTaskCommitOutcome {
  if (verdict.action === "NONE") {
    engine.completeAiTask(task.taskId, task.estimateUnits, {
      action: "NONE",
      provider: route.provider,
      model: route.model,
      rationale: verdict.rationale ?? "",
    });
    return { ok: true, action: "NONE" };
  }

  const scopeId = verdict.scopeId ?? String(task.payload.scopeId ?? "通用经验");
  const proposalKind = forceProposalKind ?? verdict.kind ?? "lesson";
  let proposalBody = verdict.body!;
  if (verdict.action === "REVISE") {
    const refId =
      verdict.targetProposalId
      ?? (typeof task.payload.proposalId === "string" && task.payload.proposalId.trim()
        ? task.payload.proposalId.trim()
        : null);
    const revNote = [
      refId ? `【修订参考提案】${refId}` : "【修订建议】",
      verdict.rationale?.trim() ? `修订理由：${verdict.rationale.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (revNote && !proposalBody.includes(revNote)) {
      proposalBody = `${revNote}\n\n${proposalBody}`;
    }
  }

  const proposed = engine.proposeEvolutionItem({
    scopeId,
    kind: proposalKind,
    title: verdict.title!,
    body: proposalBody,
    proposedBy: `worker:${task.taskId}`,
    proposerKind: "worker",
    autoPreflight: true,
  });

  if (!proposed.ok) {
    return {
      ok: false,
      parkReason: "proposal_insert_failed",
      parkMeta: {
        code: proposed.code,
        message: proposed.message,
      },
    };
  }

  engine.completeAiTask(task.taskId, task.estimateUnits, {
    action: verdict.action,
    provider: route.provider,
    model: route.model,
    proposalId: proposed.data.proposalId,
    readyState: proposed.data.readyState,
  });

  return {
    ok: true,
    action: verdict.action,
    proposalId: proposed.data.proposalId,
    effects: proposed.effects,
  };
}

function createJudgeTaskHandler(options: {
  readonly kind: string;
  readonly isTasteDistill: boolean;
}): AiTaskHandler<JudgeVerdict> {
  return {
    kind: options.kind,
    preferredModelKinds: () =>
      options.isTasteDistill ? ["taste_distill", "distill", "review"] : [options.kind, "review"],
    buildPrompt: (task) => ({
      system: options.isTasteDistill ? TASTE_DISTILL_SYSTEM_PROMPT : DEFAULT_JUDGE_SYSTEM_PROMPT,
      prompt: buildJudgePrompt(task.kind, task.payload),
      maxTokens: 1200,
    }),
    parseAndValidate: (rawText) => {
      const parsed = parseJudgeVerdict(rawText);
      if (!parsed.ok) {
        return { ok: false, parkReason: "invalid_judge_output", reason: parsed.reason };
      }
      return { ok: true, data: parsed.verdict };
    },
    commitResult: (engine, task, verdict, route) =>
      commitJudgeVerdict(engine, task, verdict, route, options.isTasteDistill ? "preference" : undefined),
  };
}

function createAdmissionJudgeTaskHandler(): AiTaskHandler<AdmissionJudgeVerdict> {
  return {
    kind: "admission_judge",
    preferredModelKinds: () => ["review", "distill", "extract"],
    buildPrompt: (task) => ({
      system: ADMISSION_JUDGE_SYSTEM_PROMPT,
      prompt: buildAdmissionJudgePrompt(task.payload),
      maxTokens: 1000,
    }),
    parseAndValidate: (rawText) => {
      const parsed = parseAdmissionJudgeVerdict(rawText);
      if (!parsed.ok) return { ok: false, parkReason: parsed.parkReason, reason: parsed.reason };
      return { ok: true, data: parsed.data };
    },
    commitResult: (engine, task, verdict, route) => {
      const proposalId = typeof task.payload.proposalId === "string" ? task.payload.proposalId.trim() : "";
      const authorizationId = typeof task.payload.authorizationId === "string" ? task.payload.authorizationId.trim() : "";
      if (!proposalId || !authorizationId) {
        return { ok: false, parkReason: "invalid_task_payload", parkMeta: { message: "admission_judge 缺少 proposalId/authorizationId" } };
      }
      const finalized = engine.finalizeAiDelegatedAdmission({
        proposalId,
        authorizationId,
        taskId: task.taskId,
        decision: verdict.action,
        reason: verdict.reason,
        confidence: verdict.confidence,
        modelUsed: `${route.provider}/${route.model}`,
      });
      if (!finalized.ok) {
        return {
          ok: false,
          parkReason: "ai_delegation_finalize_failed",
          parkMeta: { code: finalized.code, message: finalized.message, proposalId, authorizationId },
        };
      }
      engine.completeAiTask(task.taskId, task.estimateUnits, {
        action: verdict.action,
        decision: verdict.action,
        proposalId,
        authorizationId,
        provider: route.provider,
        model: route.model,
        reason: verdict.reason,
        confidence: verdict.confidence,
        publishedEntryId: finalized.data.publishedEntryId,
      });
      return {
        ok: true,
        action: verdict.action,
        proposalId,
        effects: finalized.effects,
      };
    },
  };
}

export class AiTaskWorker {
  private readonly engine: EngineForWorker;
  private readonly llm: DshLlmRuntimeLike | null;
  private readonly outbox: EffectsOutbox;
  private readonly agents: DshAgentsRuntimeLike | null;
  private readonly agentDefaultModel: DshAgentDefaultModelLike | null;
  private readonly streamTimeoutMs: number;
  private readonly handlers = new Map<string, AiTaskHandler>();
  private readonly abortController = new AbortController();
  private running = false;
  private disposed = false;
  private inFlight: Promise<WorkerTickOutcome> | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: {
    readonly engine: EngineForWorker;
    readonly llm: DshLlmRuntimeLike | null;
    readonly outbox: EffectsOutbox;
    readonly agents?: DshAgentsRuntimeLike | null;
    readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
    readonly streamTimeoutMs?: number;
    readonly handlers?: readonly AiTaskHandler[];
  }) {
    this.engine = deps.engine;
    this.llm = deps.llm;
    this.outbox = deps.outbox;
    this.agents = deps.agents ?? null;
    this.agentDefaultModel = deps.agentDefaultModel ?? null;
    this.streamTimeoutMs =
      typeof deps.streamTimeoutMs === "number" && Number.isFinite(deps.streamTimeoutMs) && deps.streamTimeoutMs > 0
        ? deps.streamTimeoutMs
        : DEFAULT_STREAM_TIMEOUT_MS;

    // Built-in strategy handlers (`taste_distill` + Phase C `function_draft`)
    this.registerHandler(createJudgeTaskHandler({ kind: "taste_distill", isTasteDistill: true }));
    this.registerHandler(createAdmissionJudgeTaskHandler());
    this.registerHandler(createFunctionDraftTaskHandler());
    if (deps.handlers) {
      for (const h of deps.handlers) {
        this.registerHandler(h);
      }
    }
  }

  registerHandler(handler: AiTaskHandler): void {
    this.handlers.set(handler.kind, handler);
  }

  private resolveHandler(taskKind: string): AiTaskHandler {
    return this.handlers.get(taskKind) ?? createJudgeTaskHandler({ kind: taskKind, isTasteDistill: false });
  }

  startPolling(intervalMs: number = 15_000): () => void {
    if (this.timer) return () => this.dispose();
    this.timer = setInterval(() => {
      if (this.disposed) return;
      void this.tick().catch(() => {});
    }, Math.max(500, intervalMs));
    (this.timer as { unref?: () => void }).unref?.();
    return () => this.dispose();
  }

  async waitForIdle(): Promise<void> {
    if (this.inFlight) {
      try {
        await this.inFlight;
      } catch {
        // ignore
      }
    }
  }

  async tick(): Promise<WorkerTickOutcome> {
    if (this.running || this.disposed || this.abortController.signal.aborted) {
      return { status: "idle" };
    }
    this.running = true;
    const runPromise = this.runTickInternal();
    this.inFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this.inFlight === runPromise) {
        this.inFlight = null;
      }
      this.running = false;
    }
  }

  private async runTickInternal(): Promise<WorkerTickOutcome> {
    // ── Stage 1: short synchronous DB lease & prompt preparation ─────────
    if (this.disposed) return { status: "idle" };
    const leaseRes = this.engine.leaseNextAiTask();
    if (!leaseRes.ok) return { status: "idle", reason: leaseRes.message };
    if (!leaseRes.data.leased) {
      if (leaseRes.data.parkedTaskId) {
        return { status: "parked", taskId: leaseRes.data.parkedTaskId, reason: "budget_exhausted" };
      }
      return { status: "idle" };
    }

    const task = leaseRes.data.leased;
    const handler = this.resolveHandler(task.kind);

    if (!this.llm || typeof this.llm.stream !== "function") {
      if (this.disposed) return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
      this.engine.parkAiTask(task.taskId, "llm_service_unavailable", {
        note: "ctx.llm.stream is unavailable in current host",
      });
      return { status: "parked", taskId: task.taskId, reason: "llm_service_unavailable" };
    }

    // Build prompt synchronously while Stage 1 DB reads are cheap & lock-free
    const promptSpec = handler.buildPrompt(task, this.engine);

    // ── Stage 2: async LLM streaming OUTSIDE SQLite ──────────────────────
    const route = await resolveLlmRoute({
      engine: this.engine,
      llm: this.llm,
      agentDefaultModel: this.agentDefaultModel,
      preferredKinds: handler.preferredModelKinds(task.payload),
      explicitProvider: typeof task.payload.provider === "string" ? task.payload.provider : undefined,
      explicitModel: typeof task.payload.model === "string" ? task.payload.model : undefined,
    });
    if (this.disposed) return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    if (!route) {
      this.engine.parkAiTask(task.taskId, "llm_route_unavailable", {
        taskKind: task.kind,
        note: "No valid provider/model resolved from payload, sf_deciders, agentDefaultModel, or llm catalog",
      });
      return { status: "parked", taskId: task.taskId, reason: "llm_route_unavailable" };
    }

    const streamOutcome = await streamLlmText(
      { llm: this.llm, agents: this.agents },
      {
        provider: route.provider,
        model: route.model,
        system: promptSpec.system,
        prompt: promptSpec.prompt,
        signal: this.abortController.signal,
        timeoutMs: this.streamTimeoutMs,
        maxTokens: promptSpec.maxTokens ?? 1200,
        defaultFinishErrorMsg: "llm_finish_error",
        defaultStreamErrorMsg: "llm_stream_error",
      },
    );

    // Guard against dispose race before touching SQLite in Stage 3
    if (this.disposed) {
      return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    }

    if (!streamOutcome.ok) {
      if (streamOutcome.threw) {
        const reasonCode = streamOutcome.timedOut ? "llm_timeout" : "llm_exception";
        this.engine.parkAiTask(task.taskId, reasonCode, {
          provider: route.provider,
          model: route.model,
          message: streamOutcome.errorMsg ?? "",
        });
        return { status: "parked", taskId: task.taskId, reason: reasonCode };
      }
      const code =
        streamOutcome.finishKind === "max-tokens"
          ? "llm_max_tokens"
          : streamOutcome.finishKind === "aborted"
            ? "llm_aborted"
            : "llm_provider_error";
      this.engine.parkAiTask(task.taskId, code, {
        provider: route.provider,
        model: route.model,
        finishKind: streamOutcome.finishKind,
        error: streamOutcome.errorMsg ?? "",
      });
      return { status: "parked", taskId: task.taskId, reason: code };
    }

    const parsed = handler.parseAndValidate(streamOutcome.text, task);
    if (!parsed.ok) {
      const parkReason = parsed.parkReason ?? "invalid_judge_output";
      this.engine.parkAiTask(task.taskId, parkReason, {
        parseError: parsed.reason,
        excerpt: streamOutcome.text.slice(0, 160),
      });
      return { status: "parked", taskId: task.taskId, reason: parkReason };
    }

    // ── Stage 3: short synchronous DB settle ─────────────────────────────
    if (this.disposed) {
      return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    }
    const commit = handler.commitResult(this.engine, task, parsed.data, route);
    if (!commit.ok) {
      const parkReason = commit.parkReason ?? "proposal_insert_failed";
      this.engine.parkAiTask(task.taskId, parkReason, commit.parkMeta ?? {});
      return { status: "parked", taskId: task.taskId, reason: parkReason };
    }

    if (commit.effects && commit.effects.length > 0 && !this.disposed) {
      await this.outbox.flush(commit.effects);
    }

    return {
      status: "done",
      taskId: task.taskId,
      ...(commit.action !== undefined ? { action: commit.action } : {}),
      ...(commit.proposalId !== undefined ? { proposalId: commit.proposalId } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortController.abort();
  }
}

function buildJudgePrompt(kind: string, payload: Record<string, unknown>): string {
  const scope = typeof payload.scopeId === "string" && payload.scopeId.trim() ? payload.scopeId.trim() : "通用经验";
  if (kind === "taste_distill") {
    const origTitle = typeof payload.originalTitle === "string" ? payload.originalTitle : "";
    const editedTitle = typeof payload.editedTitle === "string" ? payload.editedTitle : "";
    const origExcerpt =
      typeof payload.originalExcerpt === "string"
        ? payload.originalExcerpt
        : typeof payload.originalBody === "string"
          ? payload.originalBody.slice(0, 800)
          : "";
    const editedExcerpt =
      typeof payload.editedExcerpt === "string"
        ? payload.editedExcerpt
        : typeof payload.editedBody === "string"
          ? payload.editedBody.slice(0, 800)
          : "";
    const diffSummary = typeof payload.diffSummary === "string" ? payload.diffSummary : "";
    return [
      `任务类型: taste_distill（改后采纳品味剖析）`,
      `所属作用域: ${scope}`,
      `原提案号: ${typeof payload.proposalId === "string" ? payload.proposalId : ""}`,
      diffSummary ? `客观变更统计: ${diffSummary}` : "",
      `--- 修改前标题 ---\n${origTitle}`,
      `--- 修改后标题 ---\n${editedTitle}`,
      `--- 修改前正文节选 ---\n${origExcerpt}`,
      `--- 修改后定稿节选 ---\n${editedExcerpt}`,
      "请仅基于上述客观差异判断是否值得沉淀为一条可复用的偏好草稿（kind=preference）；无显著稳定偏好则返回 NONE。",
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const summary = typeof payload.summary === "string" ? payload.summary : JSON.stringify(payload).slice(0, 1200);
  return `Task kind: ${kind}\nScope: ${scope}\nContext:\n${summary}\nDecide whether to emit NONE, NEW, or REVISE.`;
}
