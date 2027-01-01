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

/** Optional per-stream token usage. Missing/null means unknown and is never defaulted to zero. */
export interface DshLlmStreamUsage {
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly cacheReadTokens?: number | null;
  readonly cacheWriteTokens?: number | null;
  readonly reasoningTokens?: number | null;
}

export interface DshLlmStreamChunk {
  readonly type: string;
  readonly text?: string;
  readonly delta?: string;
  readonly usage?: DshLlmStreamUsage | null;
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
  /** DSH rc.2+: whether a provider currently advertises this exact model id (used for honest steering preflight). */
  isModelInCatalog?(provider: string, model: string): Promise<boolean> | boolean;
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
  /** Present only when the provider actually reported usage on a stream chunk. */
  readonly usage?: DshLlmStreamUsage;
}

const USAGE_FIELDS = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
] as const;

function sanitizeStreamUsage(value: unknown): DshLlmStreamUsage | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const out: Partial<Record<(typeof USAGE_FIELDS)[number], number | null>> = {};
  let seen = false;
  for (const field of USAGE_FIELDS) {
    const metric = raw[field];
    if (metric === undefined) continue;
    if (metric === null) {
      out[field] = null;
      seen = true;
    } else if (typeof metric === "number" && Number.isSafeInteger(metric) && metric >= 0) {
      out[field] = metric;
      seen = true;
    }
  }
  return seen ? out : null;
}

function mergeStreamUsage(previous: DshLlmStreamUsage | null, next: DshLlmStreamUsage | null): DshLlmStreamUsage | null {
  if (!next) return previous;
  return { ...(previous ?? {}), ...next };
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
  readonly engine: Pick<EngineForWorker, "listDeciders" | "recordDeciderCall">;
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
        // v2.7 B4 — record the routing decision. `sf_decider_calls` shipped with control/0001 but had
        // no INSERT anywhere, so "which decider routed this call" was never persisted.
        // Never let bookkeeping break routing.
        try {
          deps.engine.recordDeciderCall({
            decidedKind: "decider",
            decidedBy: `decider:${chosen.deciderId}`,
            deciderId: chosen.deciderId,
            targetKind: "model",
            targetRef: chosen.targetRef,
            decision: `${provider || "?"}/${model || "?"}`,
            basisRef: `kind=${chosen.kind}|preferredKinds=${deps.preferredKinds.join(",")}`,
            evidence: {
              kind: chosen.kind,
              preferredKinds: [...deps.preferredKinds],
              resolvedProvider: provider,
              resolvedModel: model,
            },
          });
        } catch {
          // Bookkeeping must never fail a routing decision.
        }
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
export interface ListNormalizedLlmCatalogOptions {
  /** Bypass the SWR cache and probe the providers right now (`GET /llm/models?refresh=1`). */
  readonly forceRefresh?: boolean;
}

/**
 * v2.6: hard per-provider probe budget. A single hung/switching provider used to stretch
 * `GET /llm/models` to seconds (strictly serial `await listModels(pId)` per provider); with this
 * bound the whole cold probe is capped at ~3 s no matter how many providers are mounted.
 */
export const PER_PROVIDER_TIMEOUT_MS = 3_000;
/** Cache hit window: inside this age a request answers from memory in <0.2 ms. */
export const LLM_CATALOG_FRESH_TTL_MS = 60_000;
/** Stale-while-revalidate window: return the last snapshot immediately and refresh in the background. */
export const LLM_CATALOG_STALE_TTL_MS = 300_000;

interface LlmCatalogCacheEntry {
  providers: readonly NormalizedLlmProviderCatalog[];
  builtAtMs: number;
  /** Capability fingerprint of the llm service; a mount/unmount invalidates the snapshot. */
  fingerprint: string;
  /** Single-flight refresh so concurrent panel requests can never stampede the providers. */
  inFlight: Promise<readonly NormalizedLlmProviderCatalog[]> | null;
}

/**
 * Per-`llm`-instance cache (`WeakMap`) — deliberately NOT module-global state: different engines
 * (unit tests, offline preview, two hosts in one process) can never read each other's catalog.
 */
const llmCatalogCache = new WeakMap<object, LlmCatalogCacheEntry>();
/** Sentinel key for the "no llm service mounted" case. */
const NO_LLM_CACHE_KEY: object = {};

function resolveLlmCacheKey(llm: DshLlmRuntimeLike | null): object {
  return llm && typeof llm === "object" ? (llm as object) : NO_LLM_CACHE_KEY;
}

function llmCapabilityFingerprint(llm: DshLlmRuntimeLike | null): string {
  if (!llm) return "none";
  const canProviders = typeof llm.listProviders === "function" ? "p1" : "p0";
  const canModels = typeof llm.listModels === "function" ? "m1" : "m0";
  return `${canProviders}:${canModels}`;
}

/** Rejects with `LLM_CATALOG_TIMEOUT` after `timeoutMs`; the timer is always cleaned up. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`LLM_CATALOG_TIMEOUT: ${label} exceeded ${String(timeoutMs)}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

function normalizeProviderModels(
  providerId: string,
  rawModels: readonly unknown[],
): NormalizedLlmModelEntry[] {
  const models: NormalizedLlmModelEntry[] = [];
  for (const m of rawModels) {
    if (typeof m === "string" && m.trim()) {
      const mId = m.trim();
      models.push({ id: mId, name: mId, ref: `model:${providerId}/${mId}` });
      continue;
    }
    if (m && typeof m === "object") {
      const rec = m as {
        readonly id?: unknown;
        readonly model?: unknown;
        readonly name?: unknown;
        readonly description?: unknown;
      };
      const mId = String(rec.id ?? rec.model ?? "").trim();
      if (!mId) continue;
      const mName = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : mId;
      const desc =
        typeof rec.description === "string" && rec.description.trim()
          ? rec.description.trim()
          : undefined;
      models.push({
        id: mId,
        name: mName,
        ...(desc ? { description: desc } : {}),
        ref: `model:${providerId}/${mId}`,
      });
    }
  }
  return models;
}

/**
 * v2.6 concurrent probe: `Promise.allSettled` + a per-provider hard timeout. One slow, offline or
 * throwing provider contributes `models: []` and never blocks (or fails) the whole catalog.
 */
async function probeLlmCatalog(
  llm: DshLlmRuntimeLike | null,
): Promise<readonly NormalizedLlmProviderCatalog[]> {
  if (!llm || typeof llm.listProviders !== "function") return [];

  let rawProviders: readonly unknown[];
  try {
    rawProviders = await withTimeout(
      Promise.resolve(llm.listProviders()),
      PER_PROVIDER_TIMEOUT_MS,
      "listProviders",
    );
  } catch {
    return [];
  }
  if (!Array.isArray(rawProviders)) return [];

  const specs: Array<{ readonly id: string; readonly name: string }> = [];
  for (const p of rawProviders) {
    const pId = typeof p === "string"
      ? p.trim()
      : String((p as { readonly id?: unknown } | null)?.id ?? "").trim();
    if (!pId) continue;
    const pName = typeof p === "string"
      ? pId
      : (String((p as { readonly name?: unknown }).name ?? "").trim() || pId);
    specs.push({ id: pId, name: pName });
  }
  if (specs.length === 0) return [];

  const listModels = typeof llm.listModels === "function" ? llm.listModels : null;
  if (!listModels) {
    return specs.map((spec) => ({ id: spec.id, name: spec.name, models: [] }));
  }

  const settledModels = await Promise.allSettled(
    specs.map((spec) =>
      withTimeout(
        Promise.resolve().then(() => listModels.call(llm, spec.id)),
        PER_PROVIDER_TIMEOUT_MS,
        spec.id,
      ),
    ),
  );

  return specs.map((spec, idx) => {
    const settled = settledModels[idx];
    const rawModels = settled && settled.status === "fulfilled" && Array.isArray(settled.value)
      ? settled.value
      : [];
    return {
      id: spec.id,
      name: spec.name,
      models: normalizeProviderModels(spec.id, rawModels),
    };
  });
}

function startCatalogRefresh(
  entry: LlmCatalogCacheEntry,
  llm: DshLlmRuntimeLike | null,
  fingerprint: string,
): Promise<readonly NormalizedLlmProviderCatalog[]> {
  if (entry.inFlight) return entry.inFlight;
  const refresh = (async (): Promise<readonly NormalizedLlmProviderCatalog[]> => {
    const providers = await probeLlmCatalog(llm);
    entry.providers = providers;
    entry.builtAtMs = Date.now();
    entry.fingerprint = fingerprint;
    return providers;
  })().finally(() => {
    if (entry.inFlight === refresh) entry.inFlight = null;
  });
  entry.inFlight = refresh;
  return refresh;
}

/** `defaultSelection` is pure in-memory state: always read live so a DSH model switch is instant. */
function readLiveDefaultSelection(
  agentDefaultModel: DshAgentDefaultModelLike | null,
): { readonly provider: string; readonly model: string } | null {
  try {
    const sel = agentDefaultModel?.currentSelection?.();
    if (
      sel
      && typeof sel.provider === "string"
      && sel.provider.trim().length > 0
      && typeof sel.model === "string"
      && sel.model.trim().length > 0
    ) {
      return { provider: sel.provider.trim(), model: sel.model.trim() };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Enumerates the normalized DSH LLM provider/model catalog together with `defaultSelection`
 * (`GET /llm/models`), with v2.6 concurrency + SWR caching:
 *  - providers probed concurrently, each capped at `PER_PROVIDER_TIMEOUT_MS` (3 s);
 *  - fresh hit (<60 s) answers in well under 0.2 ms;
 *  - stale hit (60–300 s) answers the last snapshot immediately and refreshes in the background
 *    (single-flight, so N concurrent requests share one probe);
 *  - `{ forceRefresh: true }` (`?refresh=1`) re-probes synchronously;
 *  - `defaultSelection` is always read live and merged, so switching the default model is instant.
 */
export async function listNormalizedLlmCatalog(
  deps: {
    readonly llm: DshLlmRuntimeLike | null;
    readonly agentDefaultModel: DshAgentDefaultModelLike | null;
  },
  options?: ListNormalizedLlmCatalogOptions,
): Promise<NormalizedLlmCatalog> {
  const defaultSelection = readLiveDefaultSelection(deps.agentDefaultModel);
  const cacheKey = resolveLlmCacheKey(deps.llm);
  const fingerprint = llmCapabilityFingerprint(deps.llm);

  let entry = llmCatalogCache.get(cacheKey);
  if (!entry) {
    entry = { providers: [], builtAtMs: 0, fingerprint: "", inFlight: null };
    llmCatalogCache.set(cacheKey, entry);
  }

  const ageMs = Date.now() - entry.builtAtMs;
  const sameShape = entry.builtAtMs > 0 && entry.fingerprint === fingerprint;
  const forceRefresh = options?.forceRefresh === true;

  if (!forceRefresh && sameShape && ageMs < LLM_CATALOG_FRESH_TTL_MS) {
    return { defaultSelection, providers: entry.providers };
  }

  if (!forceRefresh && sameShape && ageMs < LLM_CATALOG_STALE_TTL_MS) {
    // Stale-while-revalidate: answer instantly from the last snapshot, refresh in the background.
    void startCatalogRefresh(entry, deps.llm, fingerprint).catch(() => {});
    return { defaultSelection, providers: entry.providers };
  }

  const providers = await startCatalogRefresh(entry, deps.llm, fingerprint);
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
    /**
     * Observation of each raw provider text chunk as it arrives (the exact strings appended to
     * the result text). Protocol parsing stays with the caller; a throwing observer is ignored
     * and can never alter the collected text/finish result.
     */
    readonly onTextChunk?: (chunk: string) => void;
  },
): Promise<LlmStreamTextResult> {
  const { signal: combinedSignal, cleanup } = createCombinedAbortSignal(params.signal, params.timeoutMs);

  const runStream = async (): Promise<LlmStreamTextResult> => {
    let collected = "";
    // No finish chunk has been observed yet. A clean end-of-stream without an explicit finish
    // must NOT be treated as a complete "stop" answer: providers/transports can end a truncated
    // stream this way (including after our internal timeout). See the null check below.
    let finishKind: DshFinishReasonKind | null = null;
    let errorMsg: string | undefined;
    let usage: DshLlmStreamUsage | null = null;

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
      // Usage may ride on any chunk (usually the finish chunk); only explicit numeric counters count.
      usage = mergeStreamUsage(usage, sanitizeStreamUsage(chunk.usage));
      if (chunk.type === "text-delta" || chunk.type === "text" || chunk.type === "delta") {
        const delta = chunk.delta ?? chunk.text ?? "";
        collected += delta;
        if (delta.length > 0 && params.onTextChunk) {
          try {
            params.onTextChunk(delta);
          } catch {
            /* Stream observation is best effort and must not change the model result. */
          }
        }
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

    if (finishKind === null) {
      const timedOut = combinedSignal.aborted && !params.signal.aborted;
      return {
        ok: false,
        text: collected,
        finishKind: params.signal.aborted ? "aborted" : "error",
        ...(timedOut ? { timedOut: true } : {}),
        errorMsg: timedOut
          ? (params.defaultStreamErrorMsg ?? "llm_stream_timeout_before_finish")
          : (params.defaultFinishErrorMsg ?? "llm_finish_missing"),
      };
    }
    if (combinedSignal.aborted) {
      const timedOut = !params.signal.aborted;
      return {
        ok: false,
        text: collected,
        finishKind: params.signal.aborted ? "aborted" : "error",
        ...(timedOut ? { timedOut: true } : {}),
        errorMsg: timedOut
          ? (params.defaultStreamErrorMsg ?? "模型生成超时已取消")
          : (params.defaultStreamErrorMsg ?? "模型生成已取消"),
      };
    }
    return {
      ok: finishKind === "stop" || finishKind === "tool-calls",
      text: collected,
      finishKind,
      errorMsg,
      ...(usage ? { usage } : {}),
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

function tryParsePlainJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // not a standalone JSON object
  }
  return null;
}

/**
 * Finds the first complete balanced `{...}` span that parses as a plain JSON object.
 * Tracks JSON string state and `\` escapes so braces inside string values (for example a
 * `body` containing `{functionName}` templates) never unbalance the span. Falls back from a
 * non-JSON outer `{` to nested `{` starts so wrappers with non-JSON text still yield the inner object.
 */
function extractBalancedJsonObject(text: string): Record<string, unknown> | null {
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i]!;
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth <= 0) {
          if (depth === 0) {
            const candidate = text.slice(start, i + 1);
            const parsed = tryParsePlainJsonObject(candidate);
            if (parsed) return parsed;
          }
          break;
        }
      }
    }
  }
  return null;
}

/**
 * Extracts a JSON object from raw LLM text without loosening validation:
 *  1. Direct `JSON.parse` on the trimmed text;
 *  2. Markdown code fences (prioritizing ```json, then untagged, then other fences, never stopping
 *     at a non-JSON leading fence);
 *  3. String-aware balanced `{...}` spans over the full text (handles prose before/after JSON).
 * Only objects that genuinely pass `JSON.parse` are returned; malformed/truncated output returns null.
 */
export function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const direct = tryParsePlainJsonObject(trimmed);
  if (direct) return direct;

  const fences: Array<{ rank: number; body: string }> = [];
  const fenceRe = /```([a-zA-Z0-9_-]*)\s*([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(trimmed)) !== null) {
    const lang = (match[1] ?? "").toLowerCase();
    const body = (match[2] ?? "").trim();
    if (!body) continue;
    const rank = lang === "json" || lang === "jsonc" ? 0 : lang === "" ? 1 : 2;
    fences.push({ rank, body });
  }
  fences.sort((a, b) => a.rank - b.rank);
  for (const fence of fences) {
    const inFence = tryParsePlainJsonObject(fence.body) ?? extractBalancedJsonObject(fence.body);
    if (inFence) return inFence;
  }

  return extractBalancedJsonObject(trimmed);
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
