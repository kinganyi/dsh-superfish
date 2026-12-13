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
import { parseJudgeVerdict, type JudgeVerdict } from "../domain/decision-evolution.ts";
import type { EngineForWorker } from "../domain/engine.ts";
import type { Effect } from "../domain/types.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";
import {
  createCombinedAbortSignal,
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

    // Built-in strategy handlers (Phase C `function_draft` plugs in via `registerHandler` or `deps.handlers`)
    this.registerHandler(createJudgeTaskHandler({ kind: "taste_distill", isTasteDistill: true }));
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
