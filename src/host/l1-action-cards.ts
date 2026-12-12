/**
 * DSH 0.3.0-alpha.1 Native L1 Action Cards Host Handler (`src/host/l1-action-cards.ts`).
 *
 * Registers action kind `"superfish.decision"` on `ctx.actionCards`:
 *  - `reconcile(agent, proposal)`: checks SuperFish `DecisionHub` state so decisions made in L2 Console
 *    automatically settle any matching L1 card in the conversation!
 *  - `act(agent, proposal, verb, payload)`: executes `adopt`, `edit_adopt`, `reject`, `snooze` directly
 *    from the chat stream and routes every interaction through `HumanSignalBus`!
 */
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { EngineForPanel } from "../domain/engine.ts";
import { safeService, type HostContextLike } from "./host-ctx.ts";

export const SUPERFISH_DECISION_ACTION = "superfish.decision";

export interface SuperfishDecisionCardDetails {
  readonly proposalId: string;
  readonly headline?: string;
}

interface ActionCardsServiceLike {
  register?(kind: {
    readonly action: string;
    readonly details: {
      safeParse(input: unknown): { readonly success: true; readonly data: SuperfishDecisionCardDetails } | { readonly success: false };
    };
    readonly verbs: Readonly<Record<string, Record<string, unknown>>>;
    readonly openPhases?: readonly string[];
    readonly statusGuidance?: string;
    readonly reconcile?: (agent: unknown, proposal: { readonly cardId: string; readonly details: SuperfishDecisionCardDetails }) => Promise<void>;
    readonly act: (
      agent: unknown,
      proposal: { readonly cardId: string; readonly details: SuperfishDecisionCardDetails },
      verb: string,
      payload: Record<string, unknown> | undefined,
    ) => Promise<{ readonly status: string; readonly reason?: string; readonly data?: Record<string, unknown> }>;
  }): () => void;
  record?(agent: unknown, cardId: string, phase: string, data?: Record<string, unknown>): void;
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
        actionCards.record?.(agent, proposal.cardId, "adopted", {
          proposalId: p.proposalId,
          publishedEntryId: p.publishedEntryId,
        });
      } else if (p.status === "rejected") {
        actionCards.record?.(agent, proposal.cardId, "rejected", { proposalId: p.proposalId });
      }
    },
    async act(agent, proposal, verb, payload) {
      const id = proposal.details.proposalId;
      const actor = typeof payload?.actor === "string" && payload.actor.trim() ? payload.actor.trim() : "owner";

      if (verb === "adopt" || verb === "edit_adopt") {
        const res = deps.engine.adoptEvolutionProposal({
          proposalId: id,
          editedTitle: typeof payload?.title === "string" ? payload.title : undefined,
          editedBody: typeof payload?.body === "string" ? payload.body : undefined,
          note: typeof payload?.note === "string" ? payload.note : "l1_action_card",
          actorId: actor,
        });
        if (!res.ok) return { status: "refused", reason: res.message };
        if (res.effects.length > 0) await deps.outbox.flush(res.effects);
        actionCards.record?.(agent, proposal.cardId, "adopted", {
          proposalId: id,
          publishedEntryId: res.data.publishedEntryId,
          wasEdited: res.data.wasEdited,
          distilledCaseId: res.data.distilledCaseId,
        });
        return {
          status: "applied",
          data: {
            publishedEntryId: res.data.publishedEntryId,
            wasEdited: res.data.wasEdited,
            distilledCaseId: res.data.distilledCaseId,
          },
        };
      }

      if (verb === "reject") {
        const reason = typeof payload?.reason === "string" ? payload.reason : "不符合预期";
        const res = deps.engine.rejectEvolutionProposal({ proposalId: id, reason, actorId: actor });
        if (!res.ok) return { status: "refused", reason: res.message };
        if (res.effects.length > 0) await deps.outbox.flush(res.effects);
        actionCards.record?.(agent, proposal.cardId, "rejected", {
          proposalId: id,
          reason,
          distilledCaseId: res.data.distilledCaseId,
        });
        return { status: "applied", data: { distilledCaseId: res.data.distilledCaseId } };
      }

      if (verb === "snooze") {
        const res = deps.engine.snoozeEvolutionProposal({
          proposalId: id,
          reason: typeof payload?.reason === "string" ? payload.reason : "snoozed_from_l1",
          actorId: actor,
        });
        if (!res.ok) return { status: "refused", reason: res.message };
        actionCards.record?.(agent, proposal.cardId, "snoozed", {
          proposalId: id,
          downgradeLevel: res.data.downgradeLevel,
        });
        return { status: "applied", data: { downgradeLevel: res.data.downgradeLevel } };
      }

      return { status: "refused", reason: `unsupported_verb:${verb}` };
    },
  });
}
