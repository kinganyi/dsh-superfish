/**
 * Layer 3 — Shared DSH LLM Runtime Helper (`src/app/llm-runtime-helper.ts`).
 *
 * Canonical primitives shared across `AiTaskWorker`, `AnalysisRunner`, `SteeringDispatcher`,
 * `GET /llm/models`, and Phase C handlers (`function_draft`, `memory_consolidate`):
 *  - DSH 0.3.0 LLM runtime & stream chunk contracts (`DshLlmRuntimeLike`, etc.)
 *  - Route & catalog resolution (`splitProviderModelRef`, `resolveLlmRoute`, `listNormalizedLlmCatalog`)
 *  - Bounded timeout abort signal (`createCombinedAbortSignal`) & `withoutInitiator` wrapper (`runWithoutInitiator`)
 *  - Unified stream consumer handling all 5 DSH `FinishReason` kinds (`streamLlmText`)
 *  - Strict JSON object extraction (`extractJsonObject`) & scope normalization (`normalizeScopeIdZh`)
 */
import type { EngineForWorker } from "../domain/engine.ts";
import type { DeciderView } from "../domain/executors-policy.ts";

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

export interface NormalizedLlmModelEntry {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly ref: string;
}

export interface NormalizedLlmProviderCatalog {
  readonly id: string;
  readonly name: string;
  readonly models: readonly NormalizedLlmModelEntry[];
}

export interface NormalizedLlmCatalog {
  readonly defaultSelection: { readonly provider: string; readonly model: string } | null;
  readonly providers: readonly NormalizedLlmProviderCatalog[];
}

export interface LlmStreamTextResult {
  readonly ok: boolean;
  readonly text: string;
  readonly finishKind: DshFinishReasonKind;
  readonly errorMsg?: string;
  readonly timedOut?: boolean;
  readonly threw?: boolean;
}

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

/**
 * Runs an async background host operation inside `agents.withoutInitiator` (preferred)
 * or `llm.withoutInitiator` (legacy fallback) so background tasks never inherit an active caller turn.
 */
export async function runWithoutInitiator<T>(
  deps: {
    readonly agents?: DshAgentsRuntimeLike | null;
    readonly llm?: Pick<DshLlmRuntimeLike, "withoutInitiator"> | null;
  },
  fn: () => Promise<T>,
): Promise<T> {
  if (typeof deps.agents?.withoutInitiator === "function") {
    return await deps.agents.withoutInitiator(fn);
  }
  if (typeof deps.llm?.withoutInitiator === "function") {
    return await deps.llm.withoutInitiator(fn);
  }
  return await fn();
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

/**
 * Enumerates the normalized DSH LLM provider/model catalog together with `defaultSelection`
 * (reused by `GET /llm/models`).
 */
export async function listNormalizedLlmCatalog(deps: {
  readonly llm: DshLlmRuntimeLike | null;
  readonly agentDefaultModel: DshAgentDefaultModelLike | null;
}): Promise<NormalizedLlmCatalog> {
  let defaultSelection: { readonly provider: string; readonly model: string } | null = null;
  try {
    const sel = deps.agentDefaultModel?.currentSelection?.();
    if (
      sel
      && typeof sel.provider === "string"
      && sel.provider.trim().length > 0
      && typeof sel.model === "string"
      && sel.model.trim().length > 0
    ) {
      defaultSelection = { provider: sel.provider.trim(), model: sel.model.trim() };
    }
  } catch {
    defaultSelection = null;
  }

  const providers: NormalizedLlmProviderCatalog[] = [];
  if (deps.llm && typeof deps.llm.listProviders === "function") {
    try {
      const rawProviders = await deps.llm.listProviders();
      for (const p of rawProviders) {
        const pId = typeof p === "string" ? p.trim() : String(p?.id ?? "").trim();
        if (!pId) continue;
        const pName = typeof p === "string" ? pId : (String(p?.name ?? "").trim() || pId);
        const models: NormalizedLlmModelEntry[] = [];
        if (typeof deps.llm.listModels === "function") {
          try {
            const rawModels = await deps.llm.listModels(pId);
            for (const m of rawModels) {
              if (typeof m === "string" && m.trim()) {
                const mId = m.trim();
                models.push({ id: mId, name: mId, ref: `model:${pId}/${mId}` });
              } else if (m && typeof m === "object") {
                const mId = String(m.id ?? m.model ?? "").trim();
                if (!mId) continue;
                const mName = typeof m.name === "string" && m.name.trim() ? m.name.trim() : mId;
                const desc =
                  typeof m.description === "string" && m.description.trim()
                    ? m.description.trim()
                    : undefined;
                models.push({
                  id: mId,
                  name: mName,
                  ...(desc ? { description: desc } : {}),
                  ref: `model:${pId}/${mId}`,
                });
              }
            }
          } catch {
            // Single provider catalog error must not block other providers
          }
        }
        providers.push({ id: pId, name: pName, models });
      }
    } catch {
      // Graceful fallback when llm service throws
    }
  }

  return { defaultSelection, providers };
}

/**
 * Streams a single prompt completion through DSH `ctx.llm.stream` inside `withoutInitiator`,
 * enforcing a bounded timeout and normalizing all 5 DSH `FinishReason` kinds.
 */
export async function streamLlmText(
  deps: {
    readonly llm: DshLlmRuntimeLike;
    readonly agents?: DshAgentsRuntimeLike | null;
  },
  params: {
    readonly provider: string;
    readonly model: string;
    readonly system?: string;
    readonly prompt: string;
    readonly signal: AbortSignal;
    readonly timeoutMs: number;
    readonly maxTokens?: number;
    readonly defaultFinishErrorMsg?: string;
    readonly defaultStreamErrorMsg?: string;
  },
): Promise<LlmStreamTextResult> {
  const { signal: combinedSignal, cleanup } = createCombinedAbortSignal(params.signal, params.timeoutMs);

  const runStream = async (): Promise<LlmStreamTextResult> => {
    let collected = "";
    let finishKind: DshFinishReasonKind = "stop";
    let errorMsg: string | undefined;

    const iterable = deps.llm.stream!({
      provider: params.provider,
      model: params.model,
      ...(params.system !== undefined ? { system: params.system } : {}),
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: params.prompt }],
        },
      ],
      signal: combinedSignal,
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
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
            ?? params.defaultFinishErrorMsg
            ?? "llm_finish_error";
        }
      } else if (chunk.type === "error") {
        finishKind = "error";
        errorMsg = chunk.error?.message ?? params.defaultStreamErrorMsg ?? "llm_stream_error";
      }
    }

    return {
      ok: finishKind === "stop" || finishKind === "tool-calls",
      text: collected,
      finishKind,
      errorMsg,
    };
  };

  try {
    return await runWithoutInitiator(deps, runStream);
  } catch (err) {
    const timedOut = combinedSignal.aborted && !params.signal.aborted;
    return {
      ok: false,
      text: "",
      finishKind: params.signal.aborted ? "aborted" : "error",
      timedOut,
      threw: true,
      errorMsg: err instanceof Error ? err.message : String(err),
    };
  } finally {
    cleanup();
  }
}

/**
 * Extracts a plain JSON object from raw LLM text (strips ```json fences and falls back to outermost `{...}`).
 */
export function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fallback to outermost braces extraction
  }
  const firstBrace = candidate.indexOf("{");
  const lastBrace = candidate.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Normalizes default/English placeholder scope names (`general`, `default`, `global`, `all`, empty)
 * into the canonical Chinese scope `"通用经验"`.
 */
export function normalizeScopeIdZh(rawScope: unknown): string {
  const trimmed = typeof rawScope === "string" ? rawScope.trim() : "";
  if (!trimmed || /^(general|default|global|all)$/i.test(trimmed)) {
    return "通用经验";
  }
  return trimmed;
}
