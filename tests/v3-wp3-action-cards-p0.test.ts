/**
 * SEC-T11 (P0-12) — L1 action-card host handler regressions (node).
 *
 * Covers the two P0-12 host-side defects:
 *  1. `notify_proposal_ready` used to call `actionCards.record` and return early, so with any
 *     live agent the persistent `sf_attention` fallback never ran (0 rows). The rewrite always
 *     calls `enqueueAttentionNotification` first, with dedup key `proposal-ready:<proposalId>`
 *     (24h dedupe never swallows the first row), and touches neither `actionCards.record` nor
 *     `agents.list()`.
 *  2. The card button actor used to come from untrusted `payload.actor` with
 *     `actorKind:'human'` hard-coded. Only the Host-authenticated Remote invocation
 *     (`invocation.peer.principal`, kind `owner`) may sign; a forged `payload.actor` is refused.
 */
import { describe, expect, it, vi } from "vitest";
import { EffectsOutbox } from "../src/app/effects-outbox.ts";
import {
  ACTION_CARD_CALLER_NOT_HUMAN_REASON,
  ACTION_CARD_CALLER_REQUIRED_REASON,
  createProposalReadyDispatchHandler,
  installL1ActionCards,
  installProposalReadyDispatch,
  proposalReadyAttentionInput,
  resolveActionCardCaller,
  type ProposalReadyEffectLike,
} from "../src/host/l1-action-cards.ts";

const READY_EFFECT: ProposalReadyEffectLike = {
  proposalId: "prop-ready-1",
  scopeId: "scope-1",
  headline: "把这条经验记下来",
  summary: "上周的结论可以复用",
};

function asNotifyEffect(effect: ProposalReadyEffectLike): Record<string, unknown> & { kind: "notify_proposal_ready" } {
  return { kind: "notify_proposal_ready", ...effect };
}

describe("SEC-T11 l1-action-cards: notify_proposal_ready no longer drops the attention reminder", () => {
  it("A1: a proposal notification with NO assistant action-card fence still writes sf_attention (old code: 0 because of the early return)", async () => {
    const enqueued: Array<Record<string, unknown>> = [];
    const engine = {
      enqueueAttentionNotification: vi.fn((input: Record<string, unknown>) => {
        enqueued.push(input);
        return { ok: true, data: { item: {}, downgradeLevel: 0, deduplicated: false }, effects: [] };
      }),
    };
    const record = vi.fn();
    const list = vi.fn(() => [{ id: "agent-0", origin: "root" }]);
    const ctx = {
      get(name: string): unknown {
        if (name === "actionCards") return { record };
        if (name === "agents") return { list };
        return undefined;
      },
      logger: { warn: vi.fn() },
    };
    const outbox = new EffectsOutbox();
    installProposalReadyDispatch({ ctx: ctx as never, engine: engine as never, outbox });

    await outbox.flush([asNotifyEffect(READY_EFFECT)]);

    expect(engine.enqueueAttentionNotification).toHaveBeenCalledTimes(1);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({
      kind: "ready",
      targetKind: "human",
      targetId: "owner",
      sourceKind: "admission",
      sourceId: "prop-ready-1",
      priority: 90,
      dedupKey: "proposal-ready:prop-ready-1",
      topicKey: "scope:scope-1",
    });
    expect(String(enqueued[0]!["reason"])).toContain("把这条经验记下来");
    // The old side effects are gone: no orphan action-card decision, no agents.list() scan.
    expect(record).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
  });

  it("A2: same proposalId repeated inside 24h — first row always lands, repeats share one dedup key (no flood)", async () => {
    const rows = new Map<string, { count: number }>();
    const outcomes: boolean[] = [];
    const engine = {
      enqueueAttentionNotification: vi.fn((input: Record<string, unknown>) => {
        const key = String(input["dedupKey"]);
        const seen = rows.get(key);
        if (seen) {
          seen.count += 1;
          outcomes.push(true);
          return { ok: true, data: { item: {}, downgradeLevel: 0, deduplicated: true }, effects: [] };
        }
        rows.set(key, { count: 1 });
        outcomes.push(false);
        return { ok: true, data: { item: {}, downgradeLevel: 0, deduplicated: false }, effects: [] };
      }),
    };
    const ctx = { get: () => undefined, logger: { warn: vi.fn() } };
    const outbox = new EffectsOutbox();
    installProposalReadyDispatch({ ctx: ctx as never, engine: engine as never, outbox });

    await outbox.flush([asNotifyEffect(READY_EFFECT)]);
    await outbox.flush([asNotifyEffect(READY_EFFECT)]);

    expect(engine.enqueueAttentionNotification).toHaveBeenCalledTimes(2);
    expect(rows.size).toBe(1);
    expect([...rows.values()][0]!.count).toBe(2);
    expect(outcomes).toEqual([false, true]);
    expect(proposalReadyAttentionInput(READY_EFFECT).dedupKey).toBe("proposal-ready:prop-ready-1");
    expect(proposalReadyAttentionInput(READY_EFFECT).dedupKey).not.toBe("ready:prop-ready-1");
  });

  it("A3: the exported pure factory always calls enqueueAttention first and never lets a throw escape", () => {
    const calls: string[] = [];
    const warn = vi.fn();
    const handler = createProposalReadyDispatchHandler({
      enqueueAttention: (effect) => { calls.push(`enqueue:${effect.proposalId}`); },
      warn,
    });
    handler(READY_EFFECT);
    expect(calls).toEqual(["enqueue:prop-ready-1"]);
    expect(warn).not.toHaveBeenCalled();

    const throwing = createProposalReadyDispatchHandler({
      enqueueAttention: () => { throw new Error("boom"); },
      warn,
    });
    expect(() => throwing(READY_EFFECT)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("SEC-T11 l1-action-cards: the card actor only accepts a Host-authenticated owner principal", () => {
  it("A4: resolveActionCardCaller accepts only peer.principal.kind === 'owner' (never payload.actor)", () => {
    expect(resolveActionCardCaller(undefined)).toEqual({ ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON });
    expect(resolveActionCardCaller({})).toEqual({ ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON });
    expect(resolveActionCardCaller({ peer: {} })).toEqual({ ok: false, reason: ACTION_CARD_CALLER_REQUIRED_REASON });
    expect(resolveActionCardCaller({ peer: { principal: { kind: "share-viewer", id: "viewer-1" } } }))
      .toEqual({ ok: false, reason: ACTION_CARD_CALLER_NOT_HUMAN_REASON });
    expect(resolveActionCardCaller({ peer: { principal: { kind: "owner", id: "owner-1" } } }))
      .toEqual({ ok: true, actorId: "owner-1" });
    expect(resolveActionCardCaller({ peer: { principal: { kind: "owner" } } }))
      .toEqual({ ok: true, actorId: "owner" });
    expect(resolveActionCardCaller({ peer: { principal: { kind: "owner", id: "bot_fake" } } }))
      .toEqual({ ok: false, reason: ACTION_CARD_CALLER_NOT_HUMAN_REASON });
  });

  it("A5: forged payload.actor='bot_fake' with NO authenticated peer is refused and never writes a human-gate actor", async () => {
    const harness = makeHarness();
    const result = await harness.registered().act(harness.agent, harness.proposal, "adopt", { actor: "bot_fake" });
    expect(result.status).toBe("refused");
    expect(String((result as { reason?: string }).reason)).toContain("已拒绝");
    expect(harness.engine.adoptEvolutionProposal).not.toHaveBeenCalled();
    expect(harness.record).not.toHaveBeenCalled();
  });

  it("A6: an authenticated owner principal can adopt; payload.actor is ignored in favour of peer.principal.id", async () => {
    const harness = makeHarness(() => ({ peer: { principal: { kind: "owner", id: "owner-42" } } }));
    const result = await harness.registered().act(harness.agent, harness.proposal, "adopt", { actor: "bot_fake" });
    expect(result.status).toBe("settled");
    expect(harness.engine.adoptEvolutionProposal).toHaveBeenCalledTimes(1);
    const arg = harness.engine.adoptEvolutionProposal.mock.calls[0]![0] as Record<string, unknown>;
    expect(arg["actorKind"]).toBe("human");
    expect(arg["actorId"]).toBe("owner-42");
    expect(arg["attribution"]).toMatchObject({
      actorKind: "human",
      actorId: "owner-42",
      onBehalfOf: "human:owner",
      recordedBy: "l1:action-card",
    });
    expect(JSON.stringify(arg)).not.toContain("bot_fake");
  });

  it("A7: a non-owner principal is refused; the host-context invocation shape (ctx.invocation) also works", async () => {
    const rejected = makeHarness(() => ({ peer: { principal: { kind: "share-viewer", id: "v-1" } } }));
    const refused = await rejected.registered().act(rejected.agent, rejected.proposal, "adopt", {});
    expect(refused.status).toBe("refused");
    expect(rejected.engine.adoptEvolutionProposal).not.toHaveBeenCalled();

    const viaCtx = makeHarness(undefined, { peer: { principal: { kind: "owner", id: "owner-7" } } });
    const ok = await viaCtx.registered().act(viaCtx.agent, viaCtx.proposal, "adopt", {});
    expect(ok.status).toBe("settled");
    expect((viaCtx.engine.adoptEvolutionProposal.mock.calls[0]![0] as Record<string, unknown>)["actorId"]).toBe("owner-7");
  });
});

interface Harness {
  readonly agent: { id: string };
  readonly proposal: { cardId: string; details: { proposalId: string } };
  readonly engine: { adoptEvolutionProposal: ReturnType<typeof vi.fn> };
  readonly record: ReturnType<typeof vi.fn>;
  registered(): {
    act(
      agent: unknown,
      proposal: { cardId: string; details: { proposalId: string } },
      verb: string,
      payload: Record<string, unknown> | undefined,
    ): Promise<{ status: string; reason?: string }>;
  };
}

function makeHarness(
  readInvocation?: () => unknown,
  ctxInvocation?: unknown,
): Harness {
  let captured: { act: (...args: never[]) => Promise<{ status: string; reason?: string }> } | null = null;
  const record = vi.fn();
  const actionCards = {
    register(kind: { act: (...args: never[]) => Promise<{ status: string; reason?: string }> }): () => void {
      captured = kind;
      return () => {};
    },
    record,
  };
  const engine = {
    adoptEvolutionProposal: vi.fn(() => ({
      ok: true,
      data: { publishedEntryId: "entry-1", wasEdited: false, distilledCaseId: "case-1", tasteTaskId: null },
      effects: [],
    })),
  };
  const ctx: Record<string, unknown> = {
    get(name: string): unknown { return name === "actionCards" ? actionCards : undefined; },
    logger: { warn: vi.fn() },
  };
  if (ctxInvocation !== undefined) ctx["invocation"] = ctxInvocation;
  installL1ActionCards({
    ctx: ctx as never,
    engine: engine as never,
    outbox: new EffectsOutbox(),
    ...(readInvocation ? { readInvocation } : {}),
  });
  return {
    agent: { id: "agent-1" },
    proposal: { cardId: "card-1", details: { proposalId: "prop-x" } },
    engine,
    record,
    registered: () => {
      if (captured === null) throw new Error("actionCards.register was not called");
      return captured;
    },
  };
}
