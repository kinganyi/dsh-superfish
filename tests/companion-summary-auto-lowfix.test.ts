/**
 * Phase II P2 红队 F1-3..F1-6 low-risk residues — scheduler accounting / deterministic block /
 * timeout-abort / in-memory stats. Pure fakes only: no database, no model, no production.
 */
import { describe, expect, it, vi } from "vitest";
import {
  COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS,
  COMPANION_SUMMARY_AUTO_DETERMINISTIC_BLOCK_FACTOR,
  CompanionSummaryAutoScheduler,
  type CompanionSummaryAutoSchedulerOptions,
} from "../src/app/companion-summary-auto-scheduler.ts";
import { CompanionThreadSummaryService } from "../src/app/companion-thread-summary-service.ts";
import type { CompanionThreadSummaryRunResult } from "../src/app/companion-thread-summary-service.ts";
import type { DomainResult } from "../src/domain/types.ts";
import type { CompanionThreadSummaryThreadState } from "../src/storage/companion-thread-summary-store.ts";

const T0 = 1_000_000;
const COOLDOWN_MS = 30_000;

function threadState(latestSeq = 5, extra: Partial<CompanionThreadSummaryThreadState> = {}): CompanionThreadSummaryThreadState {
  return {
    threadId: "ct_low",
    latestSeq,
    activeVersion: null,
    activeCoveredEndSeq: null,
    previousCoveredEndSeq: null,
    ...extra,
  };
}

function successResult(version = 1): DomainResult<CompanionThreadSummaryRunResult> {
  return { ok: true, data: { summary: { version } as never, generated: true, didCallModel: true }, effects: [] };
}

function upToDateResult(version = 1): DomainResult<CompanionThreadSummaryRunResult> {
  return {
    ok: true,
    data: { summary: { version } as never, generated: false, reason: "up_to_date", didCallModel: false },
    effects: [],
  };
}

function failureResult(
  code: string,
  didCallModel: boolean | undefined = undefined,
): DomainResult<CompanionThreadSummaryRunResult> {
  return {
    ok: false,
    code,
    message: "fixed safe message",
    ...(didCallModel === undefined ? {} : { detail: { didCallModel } }),
    effects: [],
  };
}

interface Harness {
  readonly scheduler: CompanionSummaryAutoScheduler;
  readonly summarizeThread: ReturnType<typeof vi.fn>;
  readonly listThreads: ReturnType<typeof vi.fn>;
  readonly state: () => CompanionThreadSummaryThreadState;
  readonly setState: (next: CompanionThreadSummaryThreadState) => void;
  readonly now: () => number;
  readonly setNow: (next: number) => void;
}

function harness(
  options: {
    readonly state?: CompanionThreadSummaryThreadState;
    readonly policy?: Record<string, unknown>;
    readonly summarizeThread?: ReturnType<typeof vi.fn>;
    readonly extra?: Partial<CompanionSummaryAutoSchedulerOptions>;
  } = {},
): Harness {
  let state = options.state ?? threadState();
  let now = T0;
  const summarizeThread = options.summarizeThread ?? vi.fn(async () => successResult(1));
  const listThreads = vi.fn(() => [{ id: state.threadId, updatedAt: "2026-12-22T10:00:00.000Z" }]);
  const scheduler = new CompanionSummaryAutoScheduler({
    policyStore: {
      get: () => ({ enabled: true, minNewMessages: 1, cooldownSeconds: 30, version: 1, ...(options.policy ?? {}) }),
    } as never,
    threadSummaryStore: { readThreadState: () => state },
    listThreads,
    summaryService: { summarizeThread } as never,
    profile: () => ({ allowContext: true, quiet: false }),
    now: () => now,
    ...(options.extra ?? {}),
  });
  return {
    scheduler,
    summarizeThread,
    listThreads,
    state: () => state,
    setState: (next) => { state = next; },
    now: () => now,
    setNow: (next) => { now = next; },
  };
}

describe("F1-3 — modelCalls comes from the actual didCallModel result, not the attempt", () => {
  it("L1: a pre-model failure with detail.didCallModel:false reports modelCalls:0", async () => {
    const summarizeThread = vi.fn(async () => failureResult("SUMMARY_ROLLUP_REQUIRED", false));
    const h = harness({ summarizeThread });
    const result = await h.scheduler.tick(T0);
    expect(result).toMatchObject({
      modelCalls: 0,
      skipped: "failed",
      errors: 1,
      errorCode: "SUMMARY_ROLLUP_REQUIRED",
    });
    expect(summarizeThread).toHaveBeenCalledTimes(1);
  });

  it("L2: a legacy pre-model error code without detail is still conservatively modelCalls:0", async () => {
    const summarizeThread = vi.fn(async () => failureResult("SUMMARY_INPUT_TOO_LARGE"));
    const h = harness({ summarizeThread });
    const result = await h.scheduler.tick(T0);
    expect(result).toMatchObject({ modelCalls: 0, skipped: "failed", errorCode: "SUMMARY_INPUT_TOO_LARGE" });
  });

  it("L3: an unknown failure without a didCallModel flag stays conservatively modelCalls:1 and only uses normal cooldown", async () => {
    const summarizeThread = vi.fn(async () => failureResult("SUMMARY_GENERATION_FAILED"));
    const h = harness({ summarizeThread });
    const first = await h.scheduler.tick(T0);
    expect(first).toEqual({ modelCalls: 1, skipped: "failed", errors: 1, errorCode: "SUMMARY_GENERATION_FAILED" });
    const cooling = await h.scheduler.tick(T0 + 1);
    expect(cooling.skipped).toBe("cooldown");
    expect(summarizeThread).toHaveBeenCalledTimes(1);
  });

  it("L4: a pre-model failure blocks the same thread on the next tick as skipped:\"blocked\" without another call", async () => {
    const summarizeThread = vi.fn(async () => failureResult("SUMMARY_ROLLUP_REQUIRED", false));
    const h = harness({ summarizeThread });
    await h.scheduler.tick(T0);
    const blocked = await h.scheduler.tick(T0 + 1_000);
    expect(blocked).toEqual({ modelCalls: 0, skipped: "blocked" });
    expect(summarizeThread).toHaveBeenCalledTimes(1);
    expect(h.scheduler.stats().recent.at(-1)?.outcome).toBe("blocked");
  });

  it("L5: the deterministic block outlasts the normal cooldown and expires at cooldown * factor", async () => {
    const summarizeThread = vi
      .fn()
      .mockResolvedValueOnce(failureResult("SUMMARY_INPUT_TOO_LARGE", false))
      .mockResolvedValueOnce(successResult(1));
    const h = harness({ summarizeThread });
    await h.scheduler.tick(T0);
    // normal cooldown elapsed, deterministic block still holds
    expect((await h.scheduler.tick(T0 + COOLDOWN_MS + 1)).skipped).toBe("blocked");
    const blockEnd = T0 + COOLDOWN_MS * COMPANION_SUMMARY_AUTO_DETERMINISTIC_BLOCK_FACTOR;
    expect((await h.scheduler.tick(blockEnd - 1)).skipped).toBe("blocked");
    const retry = await h.scheduler.tick(blockEnd);
    expect(retry.skipped).toBeNull();
    expect(retry.modelCalls).toBe(1);
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("L6: a new message (latestSeq changed) clears the block immediately and allows a retry", async () => {
    const summarizeThread = vi
      .fn()
      .mockResolvedValueOnce(failureResult("SUMMARY_ROLLUP_REQUIRED", false))
      .mockResolvedValueOnce(successResult(1));
    const h = harness({ summarizeThread });
    await h.scheduler.tick(T0);
    expect((await h.scheduler.tick(T0 + 1)).skipped).toBe("blocked");
    h.setState(threadState(6));
    const retry = await h.scheduler.tick(T0 + 2);
    expect(retry).toEqual({ modelCalls: 1, skipped: null, generated: { threadId: "ct_low", version: 1 } });
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("L7: an ordinary (post-model) error uses the normal cooldown, not the deterministic block", async () => {
    const summarizeThread = vi
      .fn()
      .mockResolvedValueOnce(failureResult("SUMMARY_GENERATION_FAILED", true))
      .mockResolvedValueOnce(successResult(1));
    const h = harness({ summarizeThread });
    const failed = await h.scheduler.tick(T0);
    expect(failed).toMatchObject({ modelCalls: 1, skipped: "failed", errorCode: "SUMMARY_GENERATION_FAILED" });
    expect((await h.scheduler.tick(T0 + 1)).skipped).toBe("cooldown");
    const retry = await h.scheduler.tick(T0 + COOLDOWN_MS);
    expect(retry.skipped).toBeNull();
    expect(summarizeThread).toHaveBeenCalledTimes(2);
  });

  it("L8: success clears a deterministic block (after a new-message retry the next tick is cooldown, not blocked)", async () => {
    const summarizeThread = vi
      .fn()
      .mockResolvedValueOnce(failureResult("SUMMARY_SOURCE_INCOMPLETE", false))
      .mockResolvedValueOnce(successResult(1));
    const h = harness({ summarizeThread });
    await h.scheduler.tick(T0);
    h.setState(threadState(6));
    await h.scheduler.tick(T0 + 1);
    const after = await h.scheduler.tick(T0 + 2);
    expect(after.skipped).toBe("cooldown");
  });
});

describe("F1-5 — automatic path signal / timeout", () => {
  it("L9: a hung summarizeThread times out safely with a timeout token, aborts the passed signal and frees single-flight", async () => {
    let seenSignal: AbortSignal | undefined;
    const summarizeThread = vi.fn((_threadId: string, options?: { signal?: AbortSignal }) => {
      seenSignal = options?.signal;
      return new Promise<DomainResult<CompanionThreadSummaryRunResult>>(() => {});
    });
    const h = harness({ summarizeThread });
    const startedAt = Date.now();
    const result = await h.scheduler.tick(T0, { timeoutMs: 25 });
    expect(result).toEqual({ modelCalls: 1, skipped: "timeout", errors: 1 });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(seenSignal?.aborted).toBe(true);
    const next = await h.scheduler.tick(T0 + 1);
    expect(next.skipped).toBe("cooldown");
    expect(summarizeThread).toHaveBeenCalledTimes(1);
  });

  it("L10: a late rejection after timeout is absorbed (no unhandled) and the scheduler stays usable", async () => {
    let rejectLate!: (reason: Error) => void;
    const pending = new Promise<DomainResult<CompanionThreadSummaryRunResult>>((_resolve, reject) => {
      rejectLate = reject;
    });
    const summarizeThread = vi.fn(() => pending);
    const h = harness({ summarizeThread });
    const result = await h.scheduler.tick(T0, { timeoutMs: 10 });
    expect(result.skipped).toBe("timeout");
    rejectLate(new Error("late provider secret must not leak"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(JSON.stringify(h.scheduler.stats())).not.toContain("late provider secret");
    expect(h.scheduler.stats().lastOutcomeCode).toBe("timeout");
  });

  it("L11: a pre-aborted caller signal returns aborted with zero calls and does not even list threads", async () => {
    const ac = new AbortController();
    ac.abort();
    const h = harness();
    const result = await h.scheduler.tick({ signal: ac.signal });
    expect(result).toEqual({ modelCalls: 0, skipped: "aborted" });
    expect(h.listThreads).not.toHaveBeenCalled();
    expect(h.summarizeThread).not.toHaveBeenCalled();
  });

  it("L12: aborting mid-flight returns aborted quickly and releases the running flag", async () => {
    const summarizeThread = vi.fn(() => new Promise<DomainResult<CompanionThreadSummaryRunResult>>(() => {}));
    const h = harness({ summarizeThread });
    const ac = new AbortController();
    const pending = h.scheduler.tick({ signal: ac.signal, timeoutMs: 5_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    ac.abort();
    const result = await pending;
    expect(result.skipped).toBe("aborted");
    expect(result.modelCalls).toBe(1);
    const after = await h.scheduler.tick(T0 + 1);
    expect(after.skipped).toBe("cooldown");
  });

  it("L13: the default timeout constant is a sane bound and tick accepts both option shapes", async () => {
    expect(COMPANION_SUMMARY_AUTO_DEFAULT_TIMEOUT_MS).toBe(120_000);
    const h = harness();
    const viaOptions = await h.scheduler.tick({ now: T0, timeoutMs: 1_000 });
    expect(viaOptions.skipped).toBeNull();
    const h2 = harness();
    const viaPositional = await h2.scheduler.tick(T0);
    expect(viaPositional.skipped).toBeNull();
  });
});

describe("F1-4 — minimal in-memory stats and audit ring", () => {
  it("L14: stats() counts ticks/modelCalls/successes/errors and lastOutcomeCode", async () => {
    const summarizeThread = vi
      .fn()
      .mockResolvedValueOnce(successResult(1))
      .mockResolvedValueOnce(failureResult("SUMMARY_GENERATION_FAILED", true));
    const h = harness({ summarizeThread });
    await h.scheduler.tick(T0);
    expect(h.scheduler.stats()).toMatchObject({
      ticks: 1, modelCalls: 1, successes: 1, errors: 0, lastOutcomeCode: "generated",
    });
    await h.scheduler.tick(T0 + COOLDOWN_MS);
    expect(h.scheduler.stats()).toMatchObject({
      ticks: 2, modelCalls: 2, successes: 1, errors: 1, lastOutcomeCode: "failed",
    });
    expect(h.scheduler.stats().recent.at(-1)).toMatchObject({
      threadId: "ct_low", outcome: "failed", modelCalls: 1, errorCode: "SUMMARY_GENERATION_FAILED",
    });
  });

  it("L15: stats().recent is a content-free tuple ring capped at the last 50 entries", async () => {
    const h = harness({ policy: { enabled: false } });
    for (let i = 0; i < 60; i += 1) await h.scheduler.tick(T0 + i);
    const stats = h.scheduler.stats();
    expect(stats.ticks).toBe(60);
    expect(stats.recent).toHaveLength(50);
    expect(Object.keys(stats.recent[0]!).sort()).toEqual(["at", "errorCode", "modelCalls", "outcome", "threadId"]);
    expect(stats.recent[0]!.outcome).toBe("disabled");
    expect(stats.lastOutcomeCode).toBe("disabled");
    expect(JSON.stringify(stats)).not.toContain("ct_low");
  });

  it("L16: an optional logger receives the same tuple; a throwing logger never breaks a tick", async () => {
    const logger = vi.fn();
    const h = harness({ extra: { logger } });
    await h.scheduler.tick(T0);
    expect(logger).toHaveBeenCalledTimes(1);
    expect(logger.mock.calls[0]![0]).toEqual(h.scheduler.stats().recent[0]);
    const bad = harness({ extra: { logger: () => { throw new Error("logger broke"); } } });
    expect((await bad.scheduler.tick(T0)).skipped).toBeNull();
  });

  it("L17: the default disabled policy still reaches zero modelCalls and only counts a tick", async () => {
    const listThreads = vi.fn(() => []);
    const summarizeThread = vi.fn(async () => successResult(1));
    const scheduler = new CompanionSummaryAutoScheduler({
      policyStore: { get: () => ({ enabled: false, minNewMessages: 8, cooldownSeconds: 300, version: 0 }) } as never,
      threadSummaryStore: { readThreadState: () => threadState() },
      listThreads,
      summaryService: { summarizeThread } as never,
      profile: () => ({ allowContext: true, quiet: false }),
    });
    const result = await scheduler.tick();
    expect(result).toEqual({ modelCalls: 0, skipped: "disabled" });
    expect(listThreads).not.toHaveBeenCalled();
    expect(summarizeThread).not.toHaveBeenCalled();
    expect(scheduler.stats()).toMatchObject({ ticks: 1, modelCalls: 0, successes: 0, errors: 0, lastOutcomeCode: "disabled" });
  });
});

describe("didCallModel on CompanionThreadSummaryRunResult (service)", () => {
  function serviceHarness(options: {
    readonly count: number;
    readonly active?: unknown;
    readonly generate?: (input: unknown, context?: unknown) => Promise<{ text: string }>;
  }) {
    const messages = Array.from({ length: options.count }, (_, i) => ({
      id: `m_${i + 1}`,
      seq: i + 1,
      role: i % 2 === 0 ? "user" : "assistant",
      text: `msg ${i + 1}`,
      createdAt: "2026-12-22T10:00:00.000Z",
    }));
    const summaryStore = {
      getActive: () => ({ summary: options.active ?? null, staleReason: null }),
      listHistory: () => [],
      recordGenerated: () => ({
        ok: true as const,
        data: { version: 1, text: "summary" },
        effects: [],
      }),
    };
    const companionStore = {
      getThread: () => ({ id: "ct_low" }),
      messagesWithSeq: () => messages,
    };
    const generate = options.generate ?? (async () => ({ text: "摘要" }));
    const service = new CompanionThreadSummaryService({
      summaryStore: summaryStore as never,
      companionStore: companionStore as never,
      generate: generate as never,
    });
    return service;
  }

  it("L18: a generated run result carries didCallModel:true", async () => {
    const service = serviceHarness({ count: 2 });
    const result = await service.summarizeThread("ct_low");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.didCallModel).toBe(true);
  });

  it("L19: an up_to_date no-op carries didCallModel:false without calling generate", async () => {
    const generate = vi.fn(async () => ({ text: "x" }));
    const service = serviceHarness({ count: 2, active: { version: 1, text: "old" }, generate });
    const result = await service.summarizeThread("ct_low");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.generated).toBe(false);
      expect(result.data.didCallModel).toBe(false);
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it("L20: a pre-model failure (SUMMARY_ROLLUP_REQUIRED) carries detail.didCallModel:false", async () => {
    const generate = vi.fn(async () => ({ text: "x" }));
    const service = serviceHarness({ count: 81, generate });
    const result = await service.summarizeThread("ct_low");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SUMMARY_ROLLUP_REQUIRED");
      expect(result.detail?.didCallModel).toBe(false);
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it("L21: a post-generate failure carries detail.didCallModel:true", async () => {
    const service = serviceHarness({ count: 2, generate: async () => { throw new Error("provider secret"); } });
    const result = await service.summarizeThread("ct_low");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("SUMMARY_GENERATION_FAILED");
      expect(result.detail?.didCallModel).toBe(true);
    }
  });
});
