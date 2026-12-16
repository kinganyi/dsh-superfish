/**
 * DSH 0.3.0-alpha.1 Native L1 Action Cards Host Handler (`src/host/l1-action-cards.ts`).
 *
 * Strictly aligns with `packages/interaction/action-cards/src/{index,types}.ts`:
 *  - `actionCards.record(agent, decision)` uses the exact 2-argument signature where
 *    `decision = { cardId, action: SUPERFISH_DECISION_ACTION, phase, data }`.
 *  - `act(...)` returns a valid `ActionCardResult`:
 *    `{ status: "settled", decision }` or `{ status: "refused", reason }` (NEVER `"applied"`).
 *  - Passes full 4-slot attribution (`recordedBy: "l1:action-card"`, `onBehalfOf: "human:owner"`,
 *    `delegationRef: proposal.cardId`) to engine mutations.
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { EngineForPanel } from "../domain/engine.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export const SUPERFISH_DECISION_ACTION = "superfish.decision";

export interface SuperfishDecisionCardDetails {
  readonly proposalId: string;
  readonly headline?: string;
}

export interface ActionCardDecisionLike {
  readonly cardId: string;
  readonly action: string;
  readonly phase: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export type ActionCardResultLike =
  | { readonly status: "accepted" }
  | { readonly status: "settled"; readonly decision: ActionCardDecisionLike }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "unconfirmed"; readonly reason: string };

interface ActionCardsServiceLike {
  register?(kind: {
    readonly action: string;
    readonly details: {
      safeParse(
        input: unknown,
      ): { readonly success: true; readonly data: SuperfishDecisionCardDetails } | { readonly success: false };
    };
    readonly verbs: Readonly<Record<string, Record<string, unknown>>>;
    readonly openPhases?: readonly string[];
    readonly statusGuidance?: string;
    readonly reconcile?: (
      agent: unknown,
      proposal: { readonly cardId: string; readonly details: SuperfishDecisionCardDetails },
    ) => Promise<void>;
    readonly act: (
      agent: unknown,
      proposal: { readonly cardId: string; readonly details: SuperfishDecisionCardDetails },
      verb: string,
      payload: Record<string, unknown> | undefined,
    ) => Promise<ActionCardResultLike>;
  }): () => void;
  record?(agent: unknown, decision: ActionCardDecisionLike): void;
}

const detailsValidator = {
  safeParse(
    input: unknown,
  ): { readonly success: true; readonly data: SuperfishDecisionCardDetails } | { readonly success: false } {
    if (!input || typeof input !== "object") return { success: false };
    const rec = input as Record<string, unknown>;
    if (typeof rec.proposalId !== "string" || rec.proposalId.trim().length === 0) {
      return { success: false };
    }
    return {
      success: true,
      data: {
        proposalId: rec.proposalId.trim(),
        headline: typeof rec.headline === "string" ? rec.headline : undefined,
      },
    };
  },
};

function sanitizeCardData(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function installL1ActionCards(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
}): () => void {
  const actionCards = safeService<ActionCardsServiceLike>(deps.ctx, "actionCards");
  if (!actionCards || typeof actionCards.register !== "function") {
    return () => {};
  }

  return actionCards.register({
    action: SUPERFISH_DECISION_ACTION,
    details: detailsValidator,
    verbs: {
      adopt: {},
      edit_adopt: {},
      reject: {},
      snooze: {},
    },
    openPhases: ["ready", "snoozed"],
    statusGuidance: "SuperFish 已记录用户在对话中对该决策的反馈，并已同步到记忆与进化闭环。",
    async reconcile(agent, proposal): Promise<void> {
      const res = deps.engine.getEvolutionProposal(proposal.details.proposalId);
      if (!res.ok) return;
      const p = res.data;
      if (p.status === "published" || p.status === "admitted") {
        actionCards.record?.(agent, {
          cardId: proposal.cardId,
          action: SUPERFISH_DECISION_ACTION,
          phase: "adopted",
          data: sanitizeCardData({
            proposalId: p.proposalId,
            publishedEntryId: p.publishedEntryId,
          }),
        });
      } else if (p.status === "rejected") {
        actionCards.record?.(agent, {
          cardId: proposal.cardId,
          action: SUPERFISH_DECISION_ACTION,
          phase: "rejected",
          data: sanitizeCardData({ proposalId: p.proposalId }),
        });
      }
    },
    async act(agent, proposal, verb, payload): Promise<ActionCardResultLike> {
      const id = proposal.details.proposalId;
      const actor = typeof payload?.actor === "string" && payload.actor.trim() ? payload.actor.trim() : "owner";
      const attribution = {
        actorKind: "human" as const,
        actorId: actor,
        onBehalfOf: "human:owner",
        recordedBy: "l1:action-card",
        delegationRef: proposal.cardId,
      };

      if (verb === "adopt" || verb === "edit_adopt") {
        const res = deps.engine.adoptEvolutionProposal({
          proposalId: id,
          editedTitle: typeof payload?.title === "string" ? payload.title : undefined,
          editedBody: typeof payload?.body === "string" ? payload.body : undefined,
          note: typeof payload?.note === "string" ? payload.note : "l1_action_card",
          actorKind: "human",
          actorId: actor,
          attribution,
        });
        if (!res.ok) return { status: "refused", reason: res.message };
        if (res.effects.length > 0) await deps.outbox.flush(res.effects);
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: SUPERFISH_DECISION_ACTION,
          phase: "adopted",
          data: sanitizeCardData({
            proposalId: id,
            publishedEntryId: res.data.publishedEntryId,
            wasEdited: res.data.wasEdited,
            distilledCaseId: res.data.distilledCaseId,
            tasteTaskId: res.data.tasteTaskId ?? null,
          }),
        };
        actionCards.record?.(agent, decision);
        return { status: "settled", decision };
      }

      if (verb === "reject") {
        const reason = typeof payload?.reason === "string" ? payload.reason : "不符合预期";
        const res = deps.engine.rejectEvolutionProposal({
          proposalId: id,
          reason,
          actorKind: "human",
          actorId: actor,
          attribution,
        });
        if (!res.ok) return { status: "refused", reason: res.message };
        if (res.effects.length > 0) await deps.outbox.flush(res.effects);
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: SUPERFISH_DECISION_ACTION,
          phase: "rejected",
          data: sanitizeCardData({
            proposalId: id,
            reason,
            distilledCaseId: res.data.distilledCaseId,
          }),
        };
        actionCards.record?.(agent, decision);
        return { status: "settled", decision };
      }

      if (verb === "snooze") {
        const res = deps.engine.snoozeEvolutionProposal({
          proposalId: id,
          reason: typeof payload?.reason === "string" ? payload.reason : "snoozed_from_l1",
          actorId: actor,
        });
        if (!res.ok) return { status: "refused", reason: res.message };
        if (res.effects.length > 0) await deps.outbox.flush(res.effects);
        const decision: ActionCardDecisionLike = {
          cardId: proposal.cardId,
          action: SUPERFISH_DECISION_ACTION,
          phase: "snoozed",
          data: sanitizeCardData({
            proposalId: id,
            downgradeLevel: res.data.downgradeLevel,
          }),
        };
        actionCards.record?.(agent, decision);
        return { status: "settled", decision };
      }

      return { status: "refused", reason: `unsupported_verb:${verb}` };
    },
  });
}

interface AgentsServiceLike {
  list?(): unknown;
}

/**
 * v2.7 B1 — real delivery for a proposal that just became `ready`.
 *
 * `SuperfishEngine` only emits the declarative `notify_proposal_ready` effect; this host-side
 * handler is what actually reaches a human, in two tiers:
 *   1. a live agent + `actionCards.record` → a real L1 decision card (`phase: "ready"`), carrying
 *      the proposal id plus the plain-Chinese story headline/summary (no internal batch ids);
 *   2. otherwise (background analysis, no live session, or actionCards unavailable) → an
 *      `sf_attention` row (`kind: "ready"`, `sourceKind: "admission"`, `dedupKey: "ready:<id>"`) so
 *      the 熟件 is still visible in the panel and the queue is no longer永远 0.
 *
 * Registered independently from `installL1ActionCards` on purpose: the actionCards service may be
 * absent (or mount later), and the attention fallback must work in that case too.
 */
export function installProposalReadyDispatch(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
}): () => void {
  const actionCards = safeService<ActionCardsServiceLike>(deps.ctx, "actionCards");
  const agents = safeService<AgentsServiceLike>(deps.ctx, "agents");

  const resolveLiveAgent = (): unknown | null => {
    try {
      if (!agents || typeof agents.list !== "function") return null;
      const listed = agents.list();
      if (!Array.isArray(listed)) return null;
      const candidates = listed.filter(
        (candidate): candidate is Record<string, unknown> =>
          candidate !== null && typeof candidate === "object",
      );
      if (candidates.length === 0) return null;
      // Prefer a root agent; a subagent's conversation is not the owner-facing timeline.
      const root = candidates.find(
        (candidate) => candidate.origin === "root" || candidate.isRoot === true,
      );
      return root ?? candidates[0] ?? null;
    } catch {
      return null;
    }
  };

  const enqueueAttention = (effect: {
    readonly proposalId: string;
    readonly scopeId: string;
    readonly headline: string;
    readonly summary: string;
  }): void => {
    const res = deps.engine.enqueueAttentionNotification({
      kind: "ready",
      targetKind: "human",
      targetId: "owner",
      sourceKind: "admission",
      sourceId: effect.proposalId,
      priority: 90,
      reason: effect.summary ? `${effect.headline} · ${effect.summary}` : effect.headline,
      dedupKey: `ready:${effect.proposalId}`,
      topicKey: `scope:${effect.scopeId}`,
    });
    if (!res.ok) {
      deps.ctx.logger?.warn?.(
        `[superfish] ready attention fallback failed for ${effect.proposalId}: ${res.message}`,
      );
    }
  };

  return deps.outbox.on("notify_proposal_ready", (effect) => {
    const agent = resolveLiveAgent();
    if (agent && actionCards && typeof actionCards.record === "function") {
      try {
        actionCards.record(agent, {
          cardId: `sf-ready:${effect.proposalId}`,
          action: SUPERFISH_DECISION_ACTION,
          phase: "ready",
          data: sanitizeCardData({
            proposalId: effect.proposalId,
            scopeId: effect.scopeId,
            headline: effect.headline,
            summary: effect.summary,
          }),
        });
        return;
      } catch (err) {
        deps.ctx.logger?.warn?.(
          `[superfish] ready action card failed, falling back to attention: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    enqueueAttention(effect);
  });
}
