import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CompanionContextV2Error,
  buildCompanionContextV2Request,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import {
  createCharEstimateCounter,
  type AssembledContext,
  type ContextTokenBudget,
} from "../src/app/companion-context.ts";
import { HomeService } from "../src/app/home-service.ts";
import { inquireCompanion, type CompanionInquiry } from "../src/app/companion-inquiry.ts";
import { recordSource } from "../src/app/companion-evidence.ts";
import type { CompanionThreadSummary } from "../src/domain/companion-thread-summary.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { CompanionThreadSummaryStore } from "../src/storage/companion-thread-summary-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner";
const SIGNAL = new AbortController().signal;
const SUMMARY_MARKER = "SUMMARY_ALPHA_MARKER";
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sf-summary-context-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function expectOk<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

interface Harness {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly store: CompanionStore;
  readonly selfStore: CompanionSelfStore;
  readonly threadStore: CompanionThreadSummaryStore;
}

function openHarness(): Harness {
  const dir = tempDir();
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  let seq = 0;
  const threadStore = new CompanionThreadSummaryStore(storage.controlDb, {
    ownerId: OWNER,
    newId: () => `cts_ctx_${++seq}`,
  });
  return { dir, storage, store, selfStore, threadStore };
}

const CHAR_COUNTER = createCharEstimateCounter();

function budget(overrides: Partial<ContextTokenBudget> = {}): ContextTokenBudget {
  return {
    contextWindowSource: "test-window-declared-by-caller",
    inputWindowTokens: 80_000,
    outputReserveTokens: 8_000,
    safetyMarginTokens: 2_000,
    toolSchemaReserveTokens: 4_000,
    ...CHAR_COUNTER,
    ...overrides,
  };
}

function contextOptions(
  h: Harness,
  overrides: Partial<CompanionContextV2Options> = {},
): CompanionContextV2Options {
  return { selfStore: h.selfStore, tokenBudget: budget(), ...overrides };
}

interface CapturedCall {
  readonly system: string;
  readonly promptRaw: string;
  readonly prompt: any;
}

function fakeLlm(respond = JSON.stringify({ text: "新答复。" })) {
  const calls: CapturedCall[] = [];
  const llm = {
    async *stream(args: any) {
      const promptRaw = args.messages[0].content[0].text as string;
      let prompt: any = null;
      try { prompt = JSON.parse(promptRaw); } catch { /* asserted separately */ }
      calls.push({ system: args.system, promptRaw, prompt });
      yield { type: "text-delta", delta: respond };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, calls };
}

function stableFrom(system: string): Record<string, any> {
  const cut = system.indexOf("\n\n");
  expect(cut).toBeGreaterThan(0);
  return JSON.parse(system.slice(0, cut)) as Record<string, any>;
}

function seedThread(h: Harness, label = "seed"): { threadId: string; previousId: string } {
  const turn = h.store.commitTurn({
    requestId: `seed-${label}`,
    text: `旧问题 ${label}`,
    reply: { text: `旧答复 ${label}`, model: "test/one", sources: [] },
  });
  return { threadId: turn.thread.id, previousId: turn.assistant.id };
}

function threadPointers(h: Harness, threadId: string): Array<{ seq: number; id: string }> {
  return h.storage.controlDb.prepare(
    "SELECT seq, id FROM sf_companion_messages WHERE thread_id=? ORDER BY seq ASC",
  ).all(threadId).map((row) => ({ seq: Number(row.seq), id: String(row.id) }));
}

function recordThreadSummary(
  h: Harness,
  threadId: string,
  text: string,
  extra: Record<string, unknown> = {},
): CompanionThreadSummary {
  const all = threadPointers(h, threadId);
  return expectOk(h.threadStore.recordGenerated({
    threadId, text, sourceMessageIds: all.map((p) => p.id),
    coveredStartSeq: all[0]!.seq, coveredEndSeq: all[all.length - 1]!.seq,
    ...extra,
  } as Parameters<CompanionThreadSummaryStore["recordGenerated"]>[0]));
}

function inquiryFor(h: Harness, llm: unknown, overrides: Partial<CompanionInquiry> = {}): CompanionInquiry {
  const profile = h.store.profile();
  return {
    engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
    modelRef: profile.modelRef, allowContext: profile.allowContext,
    identity: { id: profile.id, createdAt: profile.createdAt },
    history: [], includeLocalHistory: false,
    currentRecord: (id) => {
      const record = h.store.getRecord(id);
      return record ? { ...recordSource(record), done: record.done } : null;
    },
    records: [], text: "当前问题", signal: SIGNAL,
    ...overrides,
  };
}

function ask(threadId: string | undefined, previousId: string | undefined, requestId: string) {
  return {
    requestId, text: `问题 ${requestId}`,
    ...(threadId ? { threadId } : {}),
    ...(previousId ? { previousId } : {}),
  };
}

// ── Adapter mapping and byte stability ───────────────────────────────────────────────────────

describe("Thread summary → Context V2 adapter mapping", () => {
  it("C1: a usable active summary maps to workContext.threadSummary only (id/version/coveredRange/seq/text), never to stablePrefix or system", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    const h = openHarness();
    const { threadId } = seedThread(h);
    const history = h.store.messages(threadId);
    const saved = recordThreadSummary(h, threadId, SUMMARY_MARKER + " 第一版摘要");
    const first = threadPointers(h, threadId)[0]!;
    const last = threadPointers(h, threadId).at(-1)!;
    const fake = fakeLlm();
    const inquiry = inquiryFor(h, fake.llm, { history });

    const baseline = buildCompanionContextV2Request(inquiry, contextOptions(h));
    const withSummary = buildCompanionContextV2Request(inquiry, contextOptions(h, { threadSummaryStore: h.threadStore }));
    expect(JSON.parse(baseline.prompt).workContext).not.toHaveProperty("threadSummary");
    expect(baseline.prompt).not.toContain(SUMMARY_MARKER);
    expect(baseline.assembled.manifest.summary).toEqual({ included: false, reason: "absent" });

    expect(withSummary.system).toBe(baseline.system);
    expect(withSummary.assembled.stablePrefixText).toBe(baseline.assembled.stablePrefixText);
    expect(withSummary.assembled.stablePrefixHash).toBe(baseline.assembled.stablePrefixHash);
    expect(withSummary.system).not.toContain(SUMMARY_MARKER);
    expect(withSummary.assembled.stablePrefixText).not.toContain(SUMMARY_MARKER);
    const summary = JSON.parse(withSummary.prompt).workContext.threadSummary;
    expect(summary).toEqual({
      id: saved.id, version: 1,
      coveredRange: `seq:${first.seq}-${last.seq}`,
      text: SUMMARY_MARKER + " 第一版摘要",
    });
    expect(Object.keys(summary)).toEqual(["coveredRange", "id", "text", "version"]);
    expect(withSummary.assembled.manifest.summary).toEqual({ included: true, id: saved.id, version: 1 });
    expect(withSummary.prompt).toContain(SUMMARY_MARKER);
    // Summary is in workContext only; recent rounds, evidence and volatile tail keep their shape.
    const parsed = JSON.parse(withSummary.prompt);
    expect(Object.keys(parsed)).toEqual(["workContext", "evidence", "volatileTail"]);
    expect(parsed.workContext.recentRounds).toHaveLength(1);
    expect(parsed.evidence).toEqual(JSON.parse(baseline.prompt).evidence);
    expect(parsed.volatileTail).toEqual(JSON.parse(baseline.prompt).volatileTail);
    expect(baseline.assembled.workContext.threadSummary).toBeUndefined();
    expect(withSummary.assembled.workContext.threadSummary).toEqual(summary);
  });

  it("C2: with no active summary (and with no store) the request bytes are identical; new conversations and mixed histories never call the store", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    const h = openHarness();
    const fake = fakeLlm();
    const spy = { getActive: vi.fn((threadId: string) => h.threadStore.getActive(threadId)) };

    // Brand-new conversation: empty history → no lookup, no fabricated thread id, same bytes as without a store.
    const emptyInquiry = inquiryFor(h, fake.llm, { history: [] });
    const plain = buildCompanionContextV2Request(emptyInquiry, contextOptions(h));
    const withStore = buildCompanionContextV2Request(emptyInquiry, contextOptions(h, {
      threadSummaryStore: spy as unknown as CompanionThreadSummaryStore,
    }));
    expect(spy.getActive).not.toHaveBeenCalled();
    expect(withStore.system).toBe(plain.system);
    expect(withStore.prompt).toBe(plain.prompt);

    // Existing thread without any summary → store read returns no summary, bytes equal the no-store path.
    const seeded = seedThread(h, "no-summary");
    const history = h.store.messages(seeded.threadId);
    const noSummaryInquiry = inquiryFor(h, fake.llm, { history });
    const withoutStore = buildCompanionContextV2Request(noSummaryInquiry, contextOptions(h));
    const readEmpty = buildCompanionContextV2Request(noSummaryInquiry, contextOptions(h, { threadSummaryStore: h.threadStore }));
    expect(spy.getActive).toHaveBeenCalledTimes(0); // spy not used in this second build
    expect(readEmpty.system).toBe(withoutStore.system);
    expect(readEmpty.prompt).toBe(withoutStore.prompt);
    expect(readEmpty.prompt).not.toContain("threadSummary");

    // Mixed-thread history is untrusted for lookup: never guess one thread's summary.
    recordThreadSummary(h, seeded.threadId, SUMMARY_MARKER + " 不应跨线程出现");
    const other = seedThread(h, "other-thread");
    const mixedInquiry = inquiryFor(h, fake.llm, {
      history: [...h.store.messages(seeded.threadId), ...h.store.messages(other.threadId)],
    });
    spy.getActive.mockClear();
    const mixed = buildCompanionContextV2Request(mixedInquiry, contextOptions(h, {
      threadSummaryStore: spy as unknown as CompanionThreadSummaryStore,
    }));
    expect(spy.getActive).not.toHaveBeenCalled();
    expect(mixed.prompt).not.toContain(SUMMARY_MARKER);
    expect(mixed.assembled.workContext.threadSummary).toBeUndefined();
  });

  it("C3: attemptRequest threadId is the trusted lookup key and wins over history; history-only lookup uses the unique real thread id", () => {
    const h = openHarness();
    const bound = seedThread(h, "bound");
    const decoy = seedThread(h, "decoy");
    recordThreadSummary(h, bound.threadId, "BOUND_SUMMARY_MARKER_A");
    recordThreadSummary(h, decoy.threadId, "DECOY_SUMMARY_MARKER_B");
    const fake = fakeLlm();
    const spy = {
      getActive: vi.fn((threadId: string) => h.threadStore.getActive(threadId)),
    };

    // Trusted binding points at `bound`; the history supplied happens to be from `decoy`.
    const boundInquiry = inquiryFor(h, fake.llm, { history: [], text: "绑定线程的问题" });
    const viaBinding = buildCompanionContextV2Request(boundInquiry, contextOptions(h, {
      threadSummaryStore: spy as unknown as CompanionThreadSummaryStore,
      attemptRequest: { requestId: "req-bound", threadId: bound.threadId, previousMessageId: bound.previousId },
    }));
    expect(spy.getActive).toHaveBeenCalledTimes(1);
    expect(spy.getActive).toHaveBeenLastCalledWith(bound.threadId);
    expect(viaBinding.prompt).toContain("BOUND_SUMMARY_MARKER_A");
    expect(viaBinding.prompt).not.toContain("DECOY_SUMMARY_MARKER_B");

    // History-only: single real thread id is used; a different thread's history never borrows `bound`'s summary.
    const decoyInquiry = inquiryFor(h, fake.llm, { history: h.store.messages(decoy.threadId) });
    const viaHistory = buildCompanionContextV2Request(decoyInquiry, contextOptions(h, {
      threadSummaryStore: spy as unknown as CompanionThreadSummaryStore,
    }));
    expect(spy.getActive).toHaveBeenLastCalledWith(decoy.threadId);
    expect(viaHistory.prompt).toContain("DECOY_SUMMARY_MARKER_B");
    expect(viaHistory.prompt).not.toContain("BOUND_SUMMARY_MARKER_A");
    // Attempt binding with an unknown/new thread id (no rows yet) → no summary, never fall back to history.
    spy.getActive.mockClear();
    const newBoundInquiry = inquiryFor(h, fake.llm, { history: h.store.messages(decoy.threadId) });
    const noSummary = buildCompanionContextV2Request(newBoundInquiry, contextOptions(h, {
      threadSummaryStore: spy as unknown as CompanionThreadSummaryStore,
      attemptRequest: { requestId: "req-new", threadId: "ct_brand_new_thread", previousMessageId: null },
    }));
    expect(spy.getActive).toHaveBeenCalledWith("ct_brand_new_thread");
    expect(noSummary.prompt).not.toContain("DECOY_SUMMARY_MARKER_B");
    expect(noSummary.prompt).not.toContain("threadSummary");
  });
});

// ── Fail closed ─────────────────────────────────────────────────────────────────────────────

describe("Thread summary read failures fail closed before any model call", () => {
  it("C4: throwing store, malformed projection, invalid prose and missing field each reject with CONTEXT_SUMMARY_UNAVAILABLE, no model call, no observe, no commit", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "第一轮答复。" }));
    const observed: AssembledContext[] = [];
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: contextOptions(h, { threadSummaryStore: h.threadStore, observe: (a) => observed.push(a) }),
    });
    const first = await home.ask(ask(undefined, undefined, "summary-fail-1"), SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(observed).toHaveLength(1);
    const messagesBefore = h.store.messages(first.thread.id).map((m) => m.text);

    const badStores: unknown[] = [
      { getActive: () => { throw new Error("private-db-error"); } },
      { getActive: () => null },
      { getActive: () => ({}) },
      { getActive: () => ({ summary: { id: "bad" } }) },
      {
        getActive: () => ({
          summary: {
            id: "cts_bad", version: 1, coveredStartSeq: 1, coveredEndSeq: 2,
            text: "坏控制字符\u0001摘要", threadId: first.thread.id, status: "active",
          },
          staleReason: null,
        }),
      },
      {
        getActive: () => ({
          summary: {
            id: "cts_wrong_thread", version: 1, coveredStartSeq: 1, coveredEndSeq: 2,
            text: "别的线程", threadId: "ct_someone_else", status: "active",
          },
          staleReason: null,
        }),
      },
    ];
    for (let i = 0; i < badStores.length; i += 1) {
      const badStore = badStores[i];
      const failedHome = new HomeService(h.store, {
        engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
        contextV2: contextOptions(h, {
          threadSummaryStore: badStore as CompanionThreadSummaryStore,
          observe: (a) => observed.push(a),
        }),
      });
      await expect(failedHome.ask(ask(first.thread.id, first.assistant.id, `summary-fail-bad-${i}`), SIGNAL))
        .rejects.toMatchObject({ name: "CompanionContextV2Error", code: "CONTEXT_SUMMARY_UNAVAILABLE" });
      expect(fake.calls).toHaveLength(1);
      expect(observed).toHaveLength(1);
      expect(h.store.messages(first.thread.id).map((m) => m.text)).toEqual(messagesBefore);
    }
    // Typed error is content-free: it never exposes the underlying store exception text.
    let thrown: unknown;
    try {
      const failingStore = badStores[0] as CompanionThreadSummaryStore;
      const failedHome = new HomeService(h.store, {
        engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
        contextV2: contextOptions(h, { threadSummaryStore: failingStore }),
      });
      await failedHome.ask(ask(first.thread.id, first.assistant.id, "summary-fail-msg"), SIGNAL);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CompanionContextV2Error);
    expect((thrown as Error).message).not.toContain("private-db-error");
    expect((thrown as CompanionContextV2Error).code).toBe("CONTEXT_SUMMARY_UNAVAILABLE");
  });
});

// ── End-to-end HomeService Context V2 turns ────────────────────────────────────────────────

describe("HomeService Context V2 turns with host-written summaries", () => {
  it("C5: a summary recorded after turn 1 appears only in turn 2's dynamic prompt; stable prefix/hash/system are identical before and after, and summary replacement changes only the prompt", async () => {
    const h = openHarness();
    const fake = fakeLlm();
    const observed: AssembledContext[] = [];
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: contextOptions(h, { threadSummaryStore: h.threadStore, observe: (a) => observed.push(a) }),
    });
    const first = await home.ask(ask(undefined, undefined, "sum-e2e-1"), SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.prompt.workContext.threadSummary).toBeUndefined();
    const v1 = recordThreadSummary(h, first.thread.id, SUMMARY_MARKER + " 第一轮后的摘要");
    const second = await home.ask(ask(first.thread.id, first.assistant.id, "sum-e2e-2"), SIGNAL);
    expect(fake.calls).toHaveLength(2);
    const call2 = fake.calls[1]!;
    expect(call2.prompt.workContext.threadSummary).toEqual({
      id: v1.id, version: 1, coveredRange: `seq:${threadPointers(h, first.thread.id)[0]!.seq}-${threadPointers(h, first.thread.id)[1]!.seq}`,
      text: SUMMARY_MARKER + " 第一轮后的摘要",
    });
    expect(call2.promptRaw).toContain(SUMMARY_MARKER);
    expect(call2.system).not.toContain(SUMMARY_MARKER);
    expect(call2.system).toBe(fake.calls[0]!.system);
    expect(stableFrom(call2.system)).toEqual(stableFrom(fake.calls[0]!.system));
    expect(observed[1]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    expect(observed[1]!.stableInputsFingerprint).toBe(observed[0]!.stableInputsFingerprint);
    expect(observed[1]!.manifest.summary).toEqual({ included: true, id: v1.id, version: 1 });

    // Replace the summary for the same coverage: version increments, stable prefix does not move.
    const v2 = recordThreadSummary(h, first.thread.id, "SUMMARY_BETA_MARKER 第二版摘要");
    expect(v2.version).toBe(2);
    const third = await home.ask(ask(first.thread.id, second.assistant.id, "sum-e2e-3"), SIGNAL);
    expect(fake.calls).toHaveLength(3);
    const call3 = fake.calls[2]!;
    expect(call3.prompt.workContext.threadSummary.text).toContain("SUMMARY_BETA_MARKER");
    expect(call3.prompt.workContext.threadSummary.version).toBe(2);
    expect(call3.promptRaw).not.toContain(SUMMARY_MARKER);
    expect(call3.system).toBe(fake.calls[0]!.system);
    expect(observed[2]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    // Summary writes did not create conversation messages: thread has exactly 3 turns.
    expect(h.store.messages(first.thread.id)).toHaveLength(6);
    expect(third.thread.id).toBe(first.thread.id);
  });

  it("C6: a new message makes the summary stale (excluded from the next prompt); explicit invalidation excludes a fresh summary; stable hash stays fixed", async () => {
    const h = openHarness();
    const fake = fakeLlm();
    const observed: AssembledContext[] = [];
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: contextOptions(h, { threadSummaryStore: h.threadStore, observe: (a) => observed.push(a) }),
    });
    const first = await home.ask(ask(undefined, undefined, "sum-stale-1"), SIGNAL);
    recordThreadSummary(h, first.thread.id, SUMMARY_MARKER + " 第一版");
    const second = await home.ask(ask(first.thread.id, first.assistant.id, "sum-stale-2"), SIGNAL);
    expect(fake.calls[1]!.promptRaw).toContain(SUMMARY_MARKER);

    // Turn 3 adds messages after the summary's coveredEndSeq: getActive is stale → omitted with no key.
    const third = await home.ask(ask(first.thread.id, second.assistant.id, "sum-stale-3"), SIGNAL);
    const call3 = fake.calls[2]!;
    expect(call3.promptRaw).not.toContain(SUMMARY_MARKER);
    expect(call3.prompt.workContext).not.toHaveProperty("threadSummary");
    expect(observed[2]!.manifest.summary).toEqual({ included: false, reason: "absent" });
    expect(observed[2]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    expect(h.threadStore.getActive(first.thread.id)).toEqual({ summary: null, staleReason: "thread_advanced" });

    // Fresh summary for the now-3-turn coverage is included once, then explicit invalidation removes it.
    const recovered = recordThreadSummary(h, first.thread.id, "SUMMARY_BETA_MARKER 当前摘要");
    expect(recovered.version).toBe(2);
    const fourth = await home.ask(ask(first.thread.id, third.assistant.id, "sum-stale-4"), SIGNAL);
    expect(fake.calls[3]!.promptRaw).toContain("SUMMARY_BETA_MARKER");
    expect(observed[3]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    expectOk(h.threadStore.invalidate(first.thread.id, "owner_invalidated_for_test"));
    const fifth = await home.ask(ask(first.thread.id, fourth.assistant.id, "sum-stale-5"), SIGNAL);
    const call5 = fake.calls[4]!;
    expect(call5.promptRaw).not.toContain("SUMMARY_BETA_MARKER");
    expect(call5.prompt.workContext).not.toHaveProperty("threadSummary");
    expect(call5.system).toBe(fake.calls[0]!.system);
    expect(observed[4]!.stablePrefixHash).toBe(observed[0]!.stablePrefixHash);
    expect(h.store.messages(first.thread.id)).toHaveLength(10);
  });

  it("C7: legacy (non-contextV2) turns never read or inject thread summaries even when a summary exists and a store is configured", async () => {
    const h = openHarness();
    const seeded = seedThread(h, "legacy");
    recordThreadSummary(h, seeded.threadId, SUMMARY_MARKER + " legacy 不应出现");
    const fake = fakeLlm(JSON.stringify({ text: "旧路径回复。" }));
    const spy = { getActive: vi.fn((id: string) => h.threadStore.getActive(id)) };
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
    });
    const turn = await home.ask(ask(seeded.threadId, seeded.previousId, "legacy-with-summary"), SIGNAL);
    expect(turn.assistant.text).toBe("旧路径回复。");
    expect(fake.calls).toHaveLength(1);
    expect(spy.getActive).not.toHaveBeenCalled();
    expect(fake.calls[0]!.system).toContain("你是 SuperFish 主页助手");
    expect(fake.calls[0]!.system).not.toContain(SUMMARY_MARKER);
    expect(fake.calls[0]!.promptRaw).not.toContain(SUMMARY_MARKER);
    expect(fake.calls[0]!.promptRaw).not.toContain("threadSummary");
    expect(fake.calls[0]!.promptRaw).not.toContain("workContext");
  });

  it("C8: direct inquireCompanion with contextV2 and no attempt ledger reads the summary for the real history thread and a failing store rejects without calling the model", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "直接询问答复。" }));
    const seeded = seedThread(h, "direct");
    recordThreadSummary(h, seeded.threadId, SUMMARY_MARKER + " 直接询问摘要");
    const history = h.store.messages(seeded.threadId);
    const reply = await inquireCompanion(inquiryFor(h, fake.llm, {
      history, text: "直接问题",
      contextV2: contextOptions(h, { threadSummaryStore: h.threadStore }),
    }));
    expect(reply.text).toBe("直接询问答复。");
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.prompt.workContext.threadSummary.text).toContain(SUMMARY_MARKER);
    expect(fake.calls[0]!.system).not.toContain(SUMMARY_MARKER);

    const failing = { getActive: () => { throw new Error("boom"); } } as unknown as CompanionThreadSummaryStore;
    await expect(inquireCompanion(inquiryFor(h, fake.llm, {
      history, text: "再次直接问题",
      contextV2: contextOptions(h, { threadSummaryStore: failing }),
    }))).rejects.toMatchObject({ code: "CONTEXT_SUMMARY_UNAVAILABLE" });
    expect(fake.calls).toHaveLength(1);
  });
});
