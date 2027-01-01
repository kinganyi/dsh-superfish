/**
 * DSH 0.4.0-alpha.1 Native L1 Action Cards Host Handler (`src/host/l1-action-cards.ts`).
 *
 * Strictly aligns with `packages/interaction/action-cards/src/{index,types}.ts`:
 *  - `actionCards.record(agent, decision)` uses the exact 2-argument signature where
 *    `decision = { cardId, action: SUPERFISH_DECISION_ACTION, phase, data }`.
 *  - `act(...)` returns a valid `ActionCardResult`:
 *    `{ status: "settled", decision }` or `{ status: "refused", reason }` (NEVER `"applied"`).
 *  - Passes full 4-slot attribution (`recordedBy: "l1:action-card"`, `onBehalfOf: "human:owner"`,
 *    `delegationRef: proposal.cardId`) to engine mutations — but the actor identity comes only
 *    from the transport-authenticated DSH Remote invocation (`invocation.peer.principal`),
 *    never from client-supplied `payload.actor`.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type { EngineForPanel } from "../domain/engine.ts";
import { NON_HUMAN_ACTOR_ID_RE } from "../domain/governance-kernel.ts";
import type { EnqueueAttentionInput } from "../domain/storage-port.ts";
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

// ── Authenticated action-card caller (P0-12 / SEC-T11) ───────────────────────
//
// DSH 0.4.0-alpha.1 `RemoteInvocation` (packages/typert/protocol/src/types.ts:498-524):
//   { request, service, peer: PeerScope, signal, ... }
// `PeerScope.principal` is fixed by in-process Host code when the Peer is created (no wire
// field can set it, packages/typert/protocol/src/types.ts:468-483); the built-in owner
// entry is `PrincipalMap.owner = { readonly kind: "owner" }` — this DSH version has no
// `id` field on the owner principal. `peer.id` is only a random per-connection PeerId.
//
// The actionCards kind callback receives only (agent, proposal, verb, payload) — no peer
// argument (packages/interaction/action-cards/src/index.ts:74-114). The authenticated
// invocation is reachable only on the call-derived Context (`this.ctx.invocation`) that the
// Gateway builds for the Remote receiver. `installActionCardInvocationBridge` below captures
// that invocation from the receiver's `this.ctx` and exposes it through AsyncLocalStorage.

export const ACTION_CARD_CALLER_REQUIRED_REASON =
  "已拒绝：这张卡片没有经过宿主认证的操作身份，不能写入主人签字的记录。";
export const ACTION_CARD_CALLER_NOT_HUMAN_REASON =
  "已拒绝：这张卡片不是主人本人发起的，不能写入主人签字的记录。";

export type ActionCardCallerResolution =
  | { readonly ok: true; readonly actorId: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Resolve the authenticated human caller from a DSH Remote invocation object.
 * Only `peer.principal.kind === "owner"` (the Host-fixed local owner identity) is accepted.
 * `payload.actor` is deliberately never an input here (the caller cannot forge this).
 */
export function resolveActionCardCaller(invocation: unknown): ActionCardCallerResolution {
  if (invocation === null || invocation === undefined || typeof invocation !== "object") {
    return { ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON };
  }
  const peer = (invocation as { readonly peer?: unknown }).peer;
  if (peer === null || peer === undefined || typeof peer !== "object") {
    return { ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON };
  }
  const principal = (peer as { readonly principal?: unknown }).principal;
  if (principal === null || principal === undefined || typeof principal !== "object") {
    return { ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON };
  }
  const record = principal as { readonly kind?: unknown; readonly id?: unknown };
  if (record.kind !== "owner") {
    return { ok: false, reason: ACTION_CARD_CALLER_NOT_HUMAN_REASON };
  }
  const rawId = record.id;
  if (rawId !== undefined && typeof rawId !== "string") {
    return { ok: false, reason: ACTION_CARD_CALLER_NOT_HUMAN_REASON };
  }
  const trimmed = typeof rawId === "string" ? rawId.trim() : "";
  if (trimmed.length > 0) {
    if (NON_HUMAN_ACTOR_ID_RE.test(trimmed)) {
      return { ok: false, reason: ACTION_CARD_CALLER_NOT_HUMAN_REASON };
    }
    return { ok: true, actorId: trimmed };
  }
  // DSH 0.4.0-alpha.1's built-in owner principal carries only `kind` (no `id` field).
  // The protocol's canonical fixed human actor id for the local owner is "owner".
  return { ok: true, actorId: "owner" };
}

const actionCardInvocationStore = new AsyncLocalStorage<unknown>();

/** The authenticated Remote invocation of the in-flight actionCards.act call, if any. */
export function currentActionCardInvocation(hostCtx?: unknown): unknown {
  const fromCall = actionCardInvocationStore.getStore();
  if (fromCall !== undefined) return fromCall;
  if (hostCtx !== null && hostCtx !== undefined && typeof hostCtx === "object") {
    return (hostCtx as { readonly invocation?: unknown }).invocation;
  }
  return undefined;
}

/**
 * Wrap the raw ActionCards service's `act` so every kind callback can see the call-derived
 * `this.ctx.invocation` (the only place DSH exposes `peer.principal`). The wrapper keeps the
 * exact call semantics and restores the prototype method on dispose.
 */
function installActionCardInvocationBridge(actionCards: ActionCardsServiceLike): () => void {
  try {
    const original = (actionCards as unknown as Record<PropertyKey, unknown>)[Symbol.for("cordis.original")];
    if (original === null || original === undefined || typeof original !== "object") return () => {};
    const host = original as { act?: unknown };
    const hostRecord = original as Record<string, unknown>;
    const originalAct = host.act;
    if (typeof originalAct !== "function") return () => {};
    const hadOwnAct = Object.prototype.hasOwnProperty.call(hostRecord, "act");
    const originalDescriptor = Object.getOwnPropertyDescriptor(hostRecord, "act");
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const receiver = this as { readonly ctx?: { readonly invocation?: unknown } } | null | undefined;
      const invocation = receiver?.ctx?.invocation;
      return actionCardInvocationStore.run(invocation, () =>
        (originalAct as (...callArgs: unknown[]) => unknown).apply(this, args));
    };
    hostRecord.act = wrapped;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (hostRecord.act === wrapped) {
        // Y6: only restore an own property when the original really was one. Otherwise delete
        // the own shadow so the prototype method is visible again (no permanent own shadow).
        if (hadOwnAct && originalDescriptor) Object.defineProperty(hostRecord, "act", originalDescriptor);
        else delete hostRecord.act;
      }
    };
  } catch {
    return () => {};
  }
}

export interface L1ActionCardsInstallDeps {
  readonly ctx: HostContextLike;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
  /** Test seam: reads the authenticated DSH Remote invocation of the current call. */
  readonly readInvocation?: () => unknown;
}

export function installL1ActionCards(deps: L1ActionCardsInstallDeps): () => void {
  const actionCards = safeService<ActionCardsServiceLike>(deps.ctx, "actionCards");
  if (!actionCards || typeof actionCards.register !== "function") {
    return () => {};
  }
  const readInvocation = deps.readInvocation ?? (() => currentActionCardInvocation(deps.ctx));

  const disposeKind = actionCards.register({
    action: SUPERFISH_DECISION_ACTION,
    details: detailsValidator,
    verbs: {
      adopt: { writes: true },
      edit_adopt: { writes: true },
      reject: { writes: true },
      snooze: { writes: true },
    },
    openPhases: ["ready", "snoozed"],
    statusGuidance: "已记录该决策反馈并更新相关记忆。",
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
      // Actor anti-forgery: only the Host-authenticated Remote peer's principal can sign the
      // human gate slot. `payload.actor` (what a caller types) is never trusted.
      const caller = resolveActionCardCaller(readInvocation());
      if (!caller.ok) return { status: "refused", reason: caller.reason };
      const actor = caller.actorId;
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
          note: typeof payload?.note === "string" ? payload.note : "",
          actorKind: "human",
          actorId: actor,
          // The caller was verified above by resolveActionCardCaller (host-authenticated
          // peer.principal.kind === "owner"): pass the explicit owner-verified flag so the
          // fail-closed human gate accepts this legitimate L1 owner decision.
          humanApprovalVerified: true,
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
          reason: typeof payload?.reason === "string" ? payload.reason : "暂缓处理",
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

      return { status: "refused", reason: `不支持的操作：${verb}` };
    },
  });
  const disposeBridge = installActionCardInvocationBridge(actionCards);
  return () => {
    disposeBridge();
    disposeKind();
  };
}

// ── Proposal-ready dispatch (P0-12 / SEC-T11) ────────────────────────────────

/** The declarative `notify_proposal_ready` effect payload (src/domain/types.ts). */
export interface ProposalReadyEffectLike {
  readonly proposalId: string;
  readonly scopeId: string;
  readonly headline: string;
  readonly summary: string;
}

export const PROPOSAL_READY_DEDUP_PREFIX = "proposal-ready:";

/** The one true `sf_attention` row payload for a ready proposal (24h dedup key included). */
export function proposalReadyAttentionInput(effect: ProposalReadyEffectLike): EnqueueAttentionInput {
  return {
    kind: "ready",
    targetKind: "human",
    targetId: "owner",
    sourceKind: "admission",
    sourceId: effect.proposalId,
    priority: 90,
    reason: effect.summary ? `${effect.headline} · ${effect.summary}` : effect.headline,
    dedupKey: `${PROPOSAL_READY_DEDUP_PREFIX}${effect.proposalId}`,
    topicKey: `scope:${effect.scopeId}`,
  };
}

export interface ProposalReadyDispatchDeps {
  readonly enqueueAttention: (effect: ProposalReadyEffectLike) => void;
  readonly warn?: (message: string) => void;
}

/**
 * Exported pure factory for the `notify_proposal_ready` handler. Default behaviour: ALWAYS
 * call `enqueueAttention` first (the caller wires it to `enqueueAttentionNotification` -> the
 * persistent `sf_attention` queue with dedup key `proposal-ready:<proposalId>`). No action
 * card record is attempted: DSH only creates a clickable proposal from an `assistant/message`
 * action-card fence, never from a backend `record`, so a record here can only create an
 * orphan decision. A throw is logged via `warn` and never escapes.
 */
export function createProposalReadyDispatchHandler(
  deps: ProposalReadyDispatchDeps,
): (effect: ProposalReadyEffectLike) => void {
  return (effect): void => {
    try {
      deps.enqueueAttention(effect);
    } catch (err) {
      deps.warn?.(
        `[superfish] proposal ready attention dispatch failed for ${effect.proposalId}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  };
}

/**
 * v2.7 B1 / P0-12 — real delivery for a proposal that just became `ready`.
 *
 * `SuperfishEngine` only emits the declarative `notify_proposal_ready` effect. P0-12 rewrites
 * the old two-tier handler (which called `actionCards.record` for `agents.list()[0]` and
 * returned early, silently skipping the attention fallback) into one unconditional path:
 * every notification goes to `sf_attention` via `enqueueAttentionNotification` with the
 * unique dedup key `proposal-ready:<proposalId>` (24h dedup, first row always lands). It no
 * longer reads `agents.list()` and no longer records orphan action-card decisions.
 */
export function installProposalReadyDispatch(deps: {
  readonly ctx: HostContextLike;
  readonly engine: EngineForPanel;
  readonly outbox: EffectsOutbox;
}): () => void {
  const warn = (message: string): void => {
    deps.ctx.logger?.warn?.(message);
  };
  const handler = createProposalReadyDispatchHandler({
    enqueueAttention: (effect) => {
      const res = deps.engine.enqueueAttentionNotification(proposalReadyAttentionInput(effect));
      if (!res.ok) {
        warn(`[superfish] proposal ready attention failed for ${effect.proposalId}: ${res.message}`);
      }
    },
    warn,
  });
  return deps.outbox.on("notify_proposal_ready", handler);
}
