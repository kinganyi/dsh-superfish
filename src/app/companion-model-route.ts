/**
 * Shared Companion model-route selection (Phase 2 P2 extraction).
 *
 * `CompanionInquiry` and the manual thread-summary generator must pick a model the same way:
 * an explicit `modelRef` (for example `provider/model` or `model:provider/model`) is honoured
 * only when it names both sides; otherwise the live `agentDefaultModel.currentSelection()` is
 * used. Background-job fallback to other providers is never applied to Companion calls.
 */
import {
  listNormalizedLlmCatalog,
  splitProviderModelRef,
  type DshAgentDefaultModelLike,
} from "./llm-runtime-helper.ts";

/** One-turn model timeout shared by every Companion model call (`TURN_TIMEOUT_MS`). */
export const COMPANION_MODEL_TURN_TIMEOUT_MS = 55_000;

export interface CompanionModelRoute {
  readonly provider: string;
  readonly model: string;
}

export interface CompanionModelRouteSelectionInput {
  readonly modelRef?: string | null;
  readonly agentDefaultModel?: DshAgentDefaultModelLike | null;
}

export async function selectCompanionModelRoute(
  input: CompanionModelRouteSelectionInput,
): Promise<CompanionModelRoute | null> {
  // resolveLlmRoute intentionally falls back to other providers for background jobs.
  // Companion calls must stop at the explicit choice or the live DSH default.
  const ref = typeof input.modelRef === "string" ? input.modelRef.trim() : "";
  if (ref) {
    const { provider, model } = splitProviderModelRef(ref);
    return provider && model ? { provider, model } : null;
  }
  return (await listNormalizedLlmCatalog({
    llm: null, agentDefaultModel: input.agentDefaultModel ?? null,
  })).defaultSelection;
}
