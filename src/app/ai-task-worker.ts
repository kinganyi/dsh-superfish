/**
 * Layer 3 — 3-Stage Lock-Free `AiTaskWorker` (`src/app/ai-task-worker.ts`).
 *
 * Strictly obeys the 3-stage SQLite lock discipline:
 *   Stage 1 (sync short DB tx): lease next queued `sf_ai_tasks` row (respecting `sf_ai_budget`) and release SQLite.
 *   Stage 2 (async LLM OUTSIDE SQLite): call DSH `ctx.llm.stream(...)` (via `withoutInitiator` when present),
 *           handle ALL 5 DSH 0.3.0 `FinishReason` kinds (`stop | tool-calls | max-tokens | aborted | error`),
 *           and parse strict Judge verdict (`NONE | NEW | REVISE`).
 *   Stage 3 (sync short DB tx): commit proposal + run Ready-Only background pre-flight OR fail-closed to `parked`.
 *
 * Strictly display-only stream weights are never consulted by this worker.
 */
import type { EngineForWorker } from "../domain/engine.ts";
import { parseJudgeVerdict } from "../domain/decision-evolution.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";

export type DshFinishReasonKind = "stop" | "tool-calls" | "max-tokens" | "aborted" | "error";

export interface DshLlmStreamChunk {
  readonly type: string;
  readonly text?: string;
  readonly delta?: string;
  readonly reason?: { readonly kind?: DshFinishReasonKind; readonly message?: string };
  readonly error?: { readonly message?: string; readonly code?: string };
}

export interface DshLlmRuntimeLike {
  stream?(request: {
    readonly model?: string;
    readonly messages: ReadonlyArray<{ readonly role: string; readonly content: string }>;
    readonly signal?: AbortSignal;
    readonly maxTokens?: number;
  }): AsyncIterable<DshLlmStreamChunk>;
  withoutInitiator?<T>(fn: () => Promise<T>): Promise<T>;
}

export interface WorkerTickOutcome {
  readonly status: "idle" | "done" | "parked";
  readonly taskId?: string;
  readonly action?: string;
  readonly proposalId?: string;
  readonly reason?: string;
}

export class AiTaskWorker {
  private readonly engine: EngineForWorker;
  private readonly llm: DshLlmRuntimeLike | null;
  private readonly outbox: EffectsOutbox;
  private readonly abortController = new AbortController();
  private running = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: {
    readonly engine: EngineForWorker;
    readonly llm: DshLlmRuntimeLike | null;
    readonly outbox: EffectsOutbox;
  }) {
    this.engine = deps.engine;
    this.llm = deps.llm;
    this.outbox = deps.outbox;
  }

  startPolling(intervalMs: number = 15_000): () => void {
    if (this.timer) return () => this.dispose();
    this.timer = setInterval(() => {
      void this.tick();
    }, Math.max(500, intervalMs));
    return () => this.dispose();
  }

  async tick(): Promise<WorkerTickOutcome> {
    if (this.running || this.abortController.signal.aborted) {
      return { status: "idle" };
    }
    this.running = true;
    try {
      // ── Stage 1: short synchronous DB lease ──────────────────────────────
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
        this.engine.parkAiTask(task.taskId, "llm_service_unavailable", {
          note: "ctx.llm.stream is unavailable in current host",
        });
        return { status: "parked", taskId: task.taskId, reason: "llm_service_unavailable" };
      }

      const prompt = buildJudgePrompt(task.kind, task.payload);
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
          model: typeof task.payload.model === "string" ? task.payload.model : undefined,
          messages: [
            {
              role: "system",
              content:
                "You are SuperFish Evolution Judge. Respond ONLY with strict JSON: "
                + '{"action":"NONE"|"NEW"|"REVISE","kind":"rule"|"lesson"|"procedure"|"preference","scopeId":"...","title":"...","body":"...","rationale":"..."}',
            },
            { role: "user", content: prompt },
          ],
          signal: this.abortController.signal,
          maxTokens: 1200,
        });

        for await (const chunk of iterable) {
          if (chunk.type === "text-delta" || chunk.type === "text" || chunk.type === "delta") {
            collected += chunk.delta ?? chunk.text ?? "";
          } else if (chunk.type === "finish") {
            finishKind = chunk.reason?.kind ?? "stop";
            if (finishKind === "error") {
              errorMsg = chunk.reason?.message ?? chunk.error?.message ?? "llm_finish_error";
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
        streamOutcome =
          typeof this.llm.withoutInitiator === "function"
            ? await this.llm.withoutInitiator(runStream)
            : await runStream();
      } catch (err) {
        this.engine.parkAiTask(task.taskId, "llm_exception", {
          message: err instanceof Error ? err.message : String(err),
        });
        return { status: "parked", taskId: task.taskId, reason: "llm_exception" };
      }

      if (!streamOutcome.ok) {
        const code =
          streamOutcome.finishKind === "max-tokens"
            ? "llm_max_tokens"
            : streamOutcome.finishKind === "aborted"
              ? "llm_aborted"
              : "llm_provider_error";
        this.engine.parkAiTask(task.taskId, code, {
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
      const verdict = parsed.verdict;
      if (verdict.action === "NONE") {
        this.engine.completeAiTask(task.taskId, task.estimateUnits, {
          action: "NONE",
          rationale: verdict.rationale ?? "",
        });
        return { status: "done", taskId: task.taskId, action: "NONE" };
      }

      const proposed = this.engine.proposeEvolutionItem({
        scopeId: verdict.scopeId ?? String(task.payload.scopeId ?? "general"),
        kind: verdict.kind ?? "lesson",
        title: verdict.title!,
        body: verdict.body!,
        proposedBy: `worker:${task.taskId}`,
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
        proposalId: proposed.data.proposalId,
        readyState: proposed.data.readyState,
      });
      if (proposed.effects.length > 0) {
        await this.outbox.flush(proposed.effects);
      }

      return {
        status: "done",
        taskId: task.taskId,
        action: verdict.action,
        proposalId: proposed.data.proposalId,
      };
    } finally {
      this.running = false;
    }
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.abortController.abort();
  }
}

function buildJudgePrompt(kind: string, payload: Record<string, unknown>): string {
  const scope = typeof payload.scopeId === "string" ? payload.scopeId : "general";
  const summary = typeof payload.summary === "string" ? payload.summary : JSON.stringify(payload).slice(0, 1200);
  return `Task kind: ${kind}\nScope: ${scope}\nContext:\n${summary}\nDecide whether to emit NONE, NEW, or REVISE.`;
}
