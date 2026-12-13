/**
 * Layer 3 — 3-Stage Lock-Free `AiTaskWorker` (`src/app/ai-task-worker.ts`).
 *
 * Strictly obeys the 3-stage SQLite lock discipline:
 *   Stage 1 (sync short DB tx): lease next queued `sf_ai_tasks` row (respecting `sf_ai_budget`) and release SQLite.
 *   Stage 2 (async LLM OUTSIDE SQLite): resolve `provider` + `model` (payload -> sf_deciders -> agentDefaultModel -> listProviders/listModels),
 *           call DSH 0.3.0 `ctx.llm.stream(...)` (via `ctx.agents.withoutInitiator` when present) with stream timeout,
 *           handle ALL 5 DSH 0.3.0 `FinishReason` kinds (`stop | tool-calls | max-tokens | aborted | error`),
 *           and parse strict Judge verdict (`NONE | NEW | REVISE`).
 *   Stage 3 (sync short DB tx): commit proposal + run Ready-Only background pre-flight OR fail-closed to `parked`.
 *
 * Strictly display-only stream weights are never consulted by this worker.
 */
import type { EngineForWorker } from "../domain/engine.ts";
import { parseJudgeVerdict } from "../domain/decision-evolution.ts";
import type { DeciderView } from "../domain/executors-policy.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";

export type DshFinishReasonKind = "stop" | "tool-calls" | "max-tokens" | "aborted" | "error";

export interface DshLlmStreamChunk {
  readonly type: string;
  readonly text?: string;
  readonly delta?: string;
  readonly reason?: {
    readonly kind?: DshFinishReasonKind;
    readonly message?: string;
    readonly failure?: { readonly message?: string; readonly code?: string };
  };
  readonly error?: { readonly message?: string; readonly code?: string };
}

export interface DshLlmGenerateOptions {
  readonly provider: string;
  readonly model: string;
  readonly system?: string;
  readonly messages: ReadonlyArray<{
    readonly role: "user" | "assistant";
    readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  }>;
  readonly signal?: AbortSignal;
  readonly maxTokens?: number;
}

export interface DshLlmRuntimeLike {
  stream?(request: DshLlmGenerateOptions): AsyncIterable<DshLlmStreamChunk>;
  listProviders?():
    | ReadonlyArray<string | { readonly id?: string; readonly name?: string }>
    | Promise<ReadonlyArray<string | { readonly id?: string; readonly name?: string }>>;
  listModels?(provider?: string):
    | ReadonlyArray<
        | string
        | {
            readonly id?: string;
            readonly model?: string;
            readonly name?: string;
            readonly description?: string;
            readonly provider?: string;
          }
      >
    | Promise<
        ReadonlyArray<
          | string
          | {
              readonly id?: string;
              readonly model?: string;
              readonly name?: string;
              readonly description?: string;
              readonly provider?: string;
            }
        >
      >;
  /** @deprecated Legacy fallback when `agents.withoutInitiator` is not injected. */
  withoutInitiator?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface DshAgentsRuntimeLike {
  withoutInitiator?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface DshAgentDefaultModelLike {
  currentSelection?(): { readonly provider?: string; readonly model?: string } | null | undefined;
}

export interface WorkerTickOutcome {
  readonly status: "idle" | "done" | "parked";
  readonly taskId?: string;
  readonly action?: string;
  readonly proposalId?: string;
  readonly reason?: string;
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

const PLACEHOLDER_MODEL_REFS = new Set(["model:dsh-default", "dsh-default", "default", "auto"]);

export function splitProviderModelRef(ref: string): { readonly provider?: string; readonly model?: string } {
  let trimmed = ref.trim();
  if (!trimmed) return {};
  if (PLACEHOLDER_MODEL_REFS.has(trimmed.toLowerCase())) return {};
  if (trimmed.toLowerCase().startsWith("model:")) {
    trimmed = trimmed.slice(6).trim();
    if (!trimmed || PLACEHOLDER_MODEL_REFS.has(trimmed.toLowerCase())) return {};
  }
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slash).trim(),
      model: trimmed.slice(slash + 1).trim(),
    };
  }
  return { model: trimmed };
}

export function createCombinedAbortSignal(
  base: AbortSignal,
  timeoutMs: number,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  const safeTimeout = Math.max(1_000, Math.floor(timeoutMs));
  if (typeof AbortSignal.any === "function" && typeof AbortSignal.timeout === "function") {
    return {
      signal: AbortSignal.any([base, AbortSignal.timeout(safeTimeout)]),
      cleanup: () => {},
    };
  }
  const ctrl = new AbortController();
  const onBaseAbort = (): void => ctrl.abort(base.reason);
  if (base.aborted) {
    ctrl.abort(base.reason);
    return { signal: ctrl.signal, cleanup: () => {} };
  }
  base.addEventListener("abort", onBaseAbort, { once: true });
  const timer = setTimeout(() => {
    ctrl.abort(new Error(`LLM stream timed out after ${safeTimeout}ms`));
  }, safeTimeout);
  (timer as { unref?: () => void }).unref?.();
  return {
    signal: ctrl.signal,
    cleanup: () => {
      clearTimeout(timer);
      base.removeEventListener("abort", onBaseAbort);
    },
  };
}

export async function resolveLlmRoute(deps: {
  readonly engine: Pick<EngineForWorker, "listDeciders">;
  readonly llm: DshLlmRuntimeLike | null;
  readonly agentDefaultModel: DshAgentDefaultModelLike | null;
  readonly preferredKinds: readonly string[];
  readonly explicitProvider?: string;
  readonly explicitModel?: string;
}): Promise<{ readonly provider: string; readonly model: string } | null> {
  let provider = typeof deps.explicitProvider === "string" && deps.explicitProvider.trim() ? deps.explicitProvider.trim() : "";
  let model = typeof deps.explicitModel === "string" && deps.explicitModel.trim() ? deps.explicitModel.trim() : "";
  if (!provider && model.includes("/")) {
    const split = splitProviderModelRef(model);
    provider = split.provider ?? "";
    model = split.model ?? model;
  }
  if (provider && model) return { provider, model };

  // 2. Check enabled sf_deciders routing
  try {
    const decidersRes = typeof deps.engine.listDeciders === "function" ? deps.engine.listDeciders() : null;
    if (decidersRes && decidersRes.ok) {
      const enabledModels: readonly DeciderView[] = decidersRes.data.filter(
        (d) => d.enabled && d.targetKind === "model" && d.targetRef.trim().length > 0,
      );
      let chosen: DeciderView | undefined;
      for (const k of deps.preferredKinds) {
        chosen = enabledModels.find((d) => d.kind === k);
        if (chosen) break;
      }
      if (chosen) {
        const split = splitProviderModelRef(chosen.targetRef);
        if (!provider && split.provider) provider = split.provider;
        if (!model && split.model) model = split.model;
      }
    }
  } catch {
    // ignore decider lookup error; continue to fallback
  }
  if (provider && model) return { provider, model };

  // 3. Fallback to DSH agentDefaultModel.currentSelection()
  try {
    const sel = deps.agentDefaultModel?.currentSelection?.();
    if (sel) {
      if (!provider && typeof sel.provider === "string" && sel.provider.trim()) {
        provider = sel.provider.trim();
      }
      if (!model && typeof sel.model === "string" && sel.model.trim()) {
        if (provider) {
          // Preserve model IDs containing slashes (e.g. `aimxapi/gemini-4-neon-t`) when provider is already known
          model = sel.model.trim();
        } else {
          const split = splitProviderModelRef(sel.model);
          if (split.provider) provider = split.provider;
          model = split.model ?? sel.model.trim();
        }
      }
    }
  } catch {
    // continue to provider/model discovery
  }
  if (provider && model) return { provider, model };

  // 4. Fallback to llm.listProviders() / llm.listModels()
  if (deps.llm) {
    try {
      const candidateProviders: string[] = [];
      if (provider) {
        candidateProviders.push(provider);
      } else if (typeof deps.llm.listProviders === "function") {
        const providers = await deps.llm.listProviders();
        for (const p of providers) {
          const id = typeof p === "string" ? p.trim() : String(p?.id ?? p?.name ?? "").trim();
          if (id) candidateProviders.push(id);
        }
      }
      if (!provider && candidateProviders.length > 0) {
        provider = candidateProviders[0]!;
      }
      if (!model && typeof deps.llm.listModels === "function") {
        const tryList = candidateProviders.length > 0 ? candidateProviders : [undefined];
        for (const prov of tryList) {
          try {
            const models = await deps.llm.listModels(prov);
            for (const m of models) {
              if (typeof m === "string" && m.trim()) {
                if (prov) {
                  if (!provider) provider = prov;
                  model = m.trim();
                } else {
                  const split = splitProviderModelRef(m);
                  if (!provider && split.provider) provider = split.provider;
                  model = split.model ?? m.trim();
                }
                break;
              }
              if (m && typeof m === "object") {
                const mProvider = typeof m.provider === "string" ? m.provider.trim() : "";
                const mId = String(m.id ?? m.model ?? "").trim();
                if (mId) {
                  if (!provider && mProvider) provider = mProvider;
                  else if (prov) provider = prov;
                  model = mId;
                  break;
                }
              }
            }
            if (provider && model) break;
          } catch {
            // continue to next provider
          }
        }
      }
    } catch {
      // ignore discovery error; fail closed below
    }
  }

  if (provider && model) return { provider, model };
  return null;
}

export class AiTaskWorker {
  private readonly engine: EngineForWorker;
  private readonly llm: DshLlmRuntimeLike | null;
  private readonly outbox: EffectsOutbox;
  private readonly agents: DshAgentsRuntimeLike | null;
  private readonly agentDefaultModel: DshAgentDefaultModelLike | null;
  private readonly streamTimeoutMs: number;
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

  private async resolveLlmRoute(
    taskKind: string,
    payload: Record<string, unknown>,
  ): Promise<{ readonly provider: string; readonly model: string } | null> {
    const preferredKinds =
      taskKind === "taste_distill" ? ["taste_distill", "distill", "review"] : [taskKind, "review"];
    return resolveLlmRoute({
      engine: this.engine,
      llm: this.llm,
      agentDefaultModel: this.agentDefaultModel,
      preferredKinds,
      explicitProvider: typeof payload.provider === "string" ? payload.provider : undefined,
      explicitModel: typeof payload.model === "string" ? payload.model : undefined,
    });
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
    // ── Stage 1: short synchronous DB lease ──────────────────────────────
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

    // ── Stage 2: async LLM streaming OUTSIDE SQLite ──────────────────────
    if (!this.llm || typeof this.llm.stream !== "function") {
      if (this.disposed) return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
      this.engine.parkAiTask(task.taskId, "llm_service_unavailable", {
        note: "ctx.llm.stream is unavailable in current host",
      });
      return { status: "parked", taskId: task.taskId, reason: "llm_service_unavailable" };
    }

    const route = await this.resolveLlmRoute(task.kind, task.payload);
    if (this.disposed) return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    if (!route) {
      this.engine.parkAiTask(task.taskId, "llm_route_unavailable", {
        taskKind: task.kind,
        note: "No valid provider/model resolved from payload, sf_deciders, agentDefaultModel, or llm catalog",
      });
      return { status: "parked", taskId: task.taskId, reason: "llm_route_unavailable" };
    }

    const systemPrompt = task.kind === "taste_distill" ? TASTE_DISTILL_SYSTEM_PROMPT : DEFAULT_JUDGE_SYSTEM_PROMPT;
    const prompt = buildJudgePrompt(task.kind, task.payload);
    const { signal: combinedSignal, cleanup: cleanupSignal } = createCombinedAbortSignal(
      this.abortController.signal,
      this.streamTimeoutMs,
    );

    const runStream = async (): Promise<{
      readonly ok: boolean;
      readonly text: string;
      readonly finishKind: DshFinishReasonKind;
      readonly errorMsg?: string;
    }> => {
      let collected = "";
      let finishKind: DshFinishReasonKind = "stop";
      let errorMsg: string | undefined;

      const iterable = this.llm!.stream!({
        provider: route.provider,
        model: route.model,
        system: systemPrompt,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: prompt }],
          },
        ],
        signal: combinedSignal,
        maxTokens: 1200,
      });

      for await (const chunk of iterable) {
        if (chunk.type === "text-delta" || chunk.type === "text" || chunk.type === "delta") {
          collected += chunk.delta ?? chunk.text ?? "";
        } else if (chunk.type === "finish") {
          finishKind = chunk.reason?.kind ?? "stop";
          if (finishKind === "error") {
            errorMsg =
              chunk.reason?.failure?.message
              ?? chunk.reason?.message
              ?? chunk.error?.message
              ?? "llm_finish_error";
          }
        } else if (chunk.type === "error") {
          finishKind = "error";
          errorMsg = chunk.error?.message ?? "llm_stream_error";
        }
      }
      return {
        ok: finishKind === "stop" || finishKind === "tool-calls",
        text: collected,
        finishKind,
        errorMsg,
      };
    };

    let streamOutcome: {
      readonly ok: boolean;
      readonly text: string;
      readonly finishKind: DshFinishReasonKind;
      readonly errorMsg?: string;
    };
    try {
      const withoutInitiator =
        typeof this.agents?.withoutInitiator === "function"
          ? this.agents.withoutInitiator.bind(this.agents)
          : typeof this.llm.withoutInitiator === "function"
            ? this.llm.withoutInitiator.bind(this.llm)
            : null;
      streamOutcome = withoutInitiator ? await withoutInitiator(runStream) : await runStream();
    } catch (err) {
      if (this.disposed) return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
      const timedOut = combinedSignal.aborted && !this.abortController.signal.aborted;
      const reasonCode = timedOut ? "llm_timeout" : "llm_exception";
      this.engine.parkAiTask(task.taskId, reasonCode, {
        provider: route.provider,
        model: route.model,
        message: err instanceof Error ? err.message : String(err),
      });
      return { status: "parked", taskId: task.taskId, reason: reasonCode };
    } finally {
      cleanupSignal();
    }

    // Guard against dispose race before touching SQLite in Stage 3
    if (this.disposed) {
      return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    }

    if (!streamOutcome.ok) {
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

    const parsed = parseJudgeVerdict(streamOutcome.text);
    if (!parsed.ok) {
      this.engine.parkAiTask(task.taskId, "invalid_judge_output", {
        parseError: parsed.reason,
        excerpt: streamOutcome.text.slice(0, 160),
      });
      return { status: "parked", taskId: task.taskId, reason: "invalid_judge_output" };
    }

    // ── Stage 3: short synchronous DB settle ─────────────────────────────
    if (this.disposed) {
      return { status: "idle", taskId: task.taskId, reason: "worker_disposed" };
    }
    const verdict = parsed.verdict;
    if (verdict.action === "NONE") {
      this.engine.completeAiTask(task.taskId, task.estimateUnits, {
        action: "NONE",
        provider: route.provider,
        model: route.model,
        rationale: verdict.rationale ?? "",
      });
      return { status: "done", taskId: task.taskId, action: "NONE" };
    }

    const scopeId = verdict.scopeId ?? String(task.payload.scopeId ?? "通用经验");
    const proposalKind = task.kind === "taste_distill" ? "preference" : (verdict.kind ?? "lesson");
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

    const proposed = this.engine.proposeEvolutionItem({
      scopeId,
      kind: proposalKind,
      title: verdict.title!,
      body: proposalBody,
      proposedBy: `worker:${task.taskId}`,
      proposerKind: "worker",
      autoPreflight: true,
    });

    if (!proposed.ok) {
      this.engine.parkAiTask(task.taskId, "proposal_insert_failed", {
        code: proposed.code,
        message: proposed.message,
      });
      return { status: "parked", taskId: task.taskId, reason: "proposal_insert_failed" };
    }

    this.engine.completeAiTask(task.taskId, task.estimateUnits, {
      action: verdict.action,
      provider: route.provider,
      model: route.model,
      proposalId: proposed.data.proposalId,
      readyState: proposed.data.readyState,
    });
    if (proposed.effects.length > 0 && !this.disposed) {
      await this.outbox.flush(proposed.effects);
    }

    return {
      status: "done",
      taskId: task.taskId,
      action: verdict.action,
      proposalId: proposed.data.proposalId,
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
