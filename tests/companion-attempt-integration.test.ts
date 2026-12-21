import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { inquireCompanion, type CompanionInquiry } from "../src/app/companion-inquiry.ts";
import {
  CompanionContextV2Error,
  DESKTOP_PET_BRIEF,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import {
  ContextAssemblerError,
  createCharEstimateCounter,
  type ContextTokenBudget,
} from "../src/app/companion-context.ts";
import { recordSource } from "../src/app/companion-evidence.ts";
import {
  COMPANION_ATTEMPT_SAFE_MESSAGES,
  CompanionAttemptRuntimeError,
  companionAttemptHttpStatus,
  companionAttemptInputDigest,
  type CompanionModelRunObservation,
} from "../src/app/companion-attempt-runtime.ts";
import {
  isCompanionAttemptSuccessful,
  type CompanionAttemptView,
} from "../src/domain/companion-attempt.ts";
import { CompanionError, type CompanionTurn } from "../src/domain/companion.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner-attempt-integration";
const SIGNAL = new AbortController().signal;
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface Harness {
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly store: CompanionStore;
  readonly selfStore: CompanionSelfStore;
  readonly attempts: CompanionAttemptStore;
}

function openHarness(options: { attemptOwnerId?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-attempt-integration-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: options.attemptOwnerId ?? OWNER });
  return { dir, storage, store, selfStore, attempts };
}

const CHAR_COUNTER = createCharEstimateCounter();
const TIGHT_BUDGET: ContextTokenBudget = {
  contextWindowSource: "test-window-declared-by-caller",
  inputWindowTokens: 40,
  outputReserveTokens: 0,
  safetyMarginTokens: 0,
  toolSchemaReserveTokens: 0,
  ...CHAR_COUNTER,
};

function normalBudget(): ContextTokenBudget {
  return {
    contextWindowSource: "test-window-declared-by-caller",
    inputWindowTokens: 80_000,
    outputReserveTokens: 8_000,
    safetyMarginTokens: 2_000,
    toolSchemaReserveTokens: 4_000,
    ...CHAR_COUNTER,
  };
}

function contextOptions(
  h: Harness,
  overrides: Partial<CompanionContextV2Options> = {},
): CompanionContextV2Options {
  return {
    selfStore: h.selfStore,
    tokenBudget: normalBudget(),
    attemptStore: h.attempts,
    ...overrides,
  };
}

function homeWith(
  h: Harness,
  llm: unknown,
  overrides: Partial<CompanionContextV2Options> = {},
): HomeService {
  return new HomeService(h.store, {
    engine: {} as never, llm: llm as never, agents: null, agentDefaultModel: null,
    contextV2: contextOptions(h, overrides),
  });
}

interface CapturedCall {
  readonly provider: string;
  readonly model: string;
  readonly system: string;
  readonly promptRaw: string;
  readonly prompt: any;
  readonly maxTokens: number | undefined;
}

function fakeLlm(
  respond: string | ((prompt: any, index: number) => string),
  options: { usage?: Record<string, number | null> } = {},
) {
  const calls: CapturedCall[] = [];
  const llm = {
    async *stream(args: any) {
      const promptRaw = args.messages[0].content[0].text as string;
      let prompt: any = null;
      try { prompt = JSON.parse(promptRaw); } catch { /* legacy prompt can include non-JSON? it is JSON */ }
      const index = calls.length;
      calls.push({ provider: args.provider, model: args.model, system: args.system, promptRaw, prompt, maxTokens: args.maxTokens });
      const raw = typeof respond === "function" ? respond(prompt, index) : respond;
      yield { type: "text-delta", delta: raw };
      yield { type: "finish", reason: { kind: "stop" }, ...(options.usage ? { usage: options.usage } : {}) };
    },
  };
  return { llm, calls };
}

function inquiryFor(
  h: Harness,
  llm: unknown,
  overrides: Partial<CompanionInquiry> = {},
): CompanionInquiry {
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

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

function rawAttemptRow(h: Harness, id: string): Record<string, unknown> | undefined {
  return h.storage.controlDb.prepare("SELECT * FROM sf_companion_attempts WHERE id=?").get(id) as
    Record<string, unknown> | undefined;
}

function countRows(h: Harness, table: string): number {
  const row = h.storage.controlDb.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
  return row.c;
}

function spyLifecycle(store: CompanionAttemptStore, events: string[]): void {
  const begin = store.begin.bind(store);
  const markSent = store.markSent.bind(store);
  const markUnknown = store.markUnknown.bind(store);
  const cancel = store.cancel.bind(store);
  const finalize = store.finalize.bind(store);
  const recordModelRun = store.recordModelRun.bind(store);
  vi.spyOn(store, "begin").mockImplementation((input) => { events.push("begin"); return begin(input); });
  vi.spyOn(store, "markSent").mockImplementation((id, input) => { events.push("markSent"); return markSent(id, input); });
  vi.spyOn(store, "markUnknown").mockImplementation((id, input) => { events.push("markUnknown"); return markUnknown(id, input); });
  vi.spyOn(store, "cancel").mockImplementation((id, input) => { events.push("cancel"); return cancel(id, input); });
  vi.spyOn(store, "finalize").mockImplementation((id, input) => { events.push("finalize"); return finalize(id, input); });
  vi.spyOn(store, "recordModelRun").mockImplementation((input) => { events.push("recordModelRun"); return recordModelRun(input); });
}

function expectFinalLinked(attempt: CompanionAttemptView, turn: CompanionTurn): void {
  expect(attempt.state).toBe("final");
  expect(isCompanionAttemptSuccessful(attempt)).toBe(true);
  expect(attempt.assistantMessageId).toBe(turn.assistant.id);
  expect(attempt.turnId).toBe(turn.user.id);
  expect(attempt.threadId).toBe(turn.thread.id);
  expect(attempt.sentAt).not.toBeNull();
  expect(attempt.finishedAt).not.toBeNull();
  expect(attempt.errorCode).toBeNull();
}

describe("Companion attempt integration — opt-in gating and existing behavior", () => {
  it("A1: legacy and contextV2-without-attemptStore never create attempts or ModelRuns", async () => {
    const h = openHarness();
    const legacyFake = fakeLlm(JSON.stringify({ text: "传统答复。" }));
    const legacy = new HomeService(h.store, {
      engine: {} as never, llm: legacyFake.llm as never, agents: null, agentDefaultModel: null,
    });
    const legacyTurn = await legacy.ask({ requestId: "legacy-1", text: "旧路径问题" }, SIGNAL);
    expect(legacyTurn.assistant.text).toBe("传统答复。");
    expect(legacyFake.calls[0]!.system).toContain("你是 SuperFish 主页助手");
    expect(legacyFake.calls[0]!.system).not.toContain("Context V2 适配层");

    const v2Fake = fakeLlm(JSON.stringify({ text: "V2 答复。" }));
    const v2 = new HomeService(h.store, {
      engine: {} as never, llm: v2Fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: { selfStore: h.selfStore, tokenBudget: normalBudget() },
    });
    const v2Turn = await v2.ask({ requestId: "v2-no-ledger-1", text: "V2 问题" }, SIGNAL);
    expect(v2Turn.assistant.text).toBe("V2 答复。");
    expect(v2Fake.calls[0]!.system).toContain("Context V2 适配层");
    expect(countRows(h, "sf_companion_attempts")).toBe(0);
    expect(countRows(h, "sf_companion_model_runs")).toBe(0);
  });

  it("A2: missing trusted attemptRequest with attemptStore wired fails closed before any model call", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const input = inquiryFor(h, fake.llm, {
      text: "没有请求绑定",
      contextV2: contextOptions(h, { attemptRequest: undefined }),
    });
    await expect(inquireCompanion(input)).rejects.toMatchObject({ code: "ATTEMPT_NOT_SENT" });
    expect(fake.calls).toHaveLength(0);
    expect(countRows(h, "sf_companion_attempts")).toBe(0);
  });

  it("A3: attempt owner comes from the host-bound self store; a forged ownerId field and a mismatched store fail closed", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "正常答复。" }));
    const seen: Array<{ ownerId: string }> = [];
    const begin = h.attempts.begin.bind(h.attempts);
    vi.spyOn(h.attempts, "begin").mockImplementation((input) => {
      seen.push({ ownerId: input.ownerId });
      return begin(input);
    });
    const home = homeWith(h, fake.llm);
    const forged = { requestId: "spoof-1", text: "身份伪造", ownerId: "attacker", surface: "desktop-pet" } as never;
    const turn = await home.ask(forged, SIGNAL);
    const attempt = h.attempts.getByRequestId("spoof-1")!;
    expect(seen).toEqual([{ ownerId: OWNER }]);
    expect(attempt.ownerId).toBe(OWNER);
    expect(attempt.surface).toBe("home"); // surface comes from the trusted delivery field, not a body field
    expectFinalLinked(attempt, turn);

    const mismatched = openHarness({ attemptOwnerId: "another-owner" });
    const mismatchedFake = fakeLlm(JSON.stringify({ text: "不应调用" }));
    const mismatchedHome = homeWith(mismatched, mismatchedFake.llm);
    await expect(mismatchedHome.ask({ requestId: "owner-mismatch-1", text: "问题" }, SIGNAL))
      .rejects.toMatchObject({ code: "ATTEMPT_CONFLICT" });
    expect(mismatchedFake.calls).toHaveLength(0);
    expect(countRows(mismatched, "sf_companion_attempts")).toBe(0);
  });
});

describe("Companion attempt integration — successful lifecycle", () => {
  it("S1: requested→sent→final after commitTurn, exact ordering and linked message/turn ids, one model call", async () => {
    const h = openHarness();
    const events: string[] = [];
    spyLifecycle(h.attempts, events);
    const calls: CapturedCall[] = [];
    const llm = {
      async *stream(args: any) {
        events.push("model");
        calls.push(args);
        yield { type: "text-delta", delta: JSON.stringify({ text: "成功答复。" }) };
        yield { type: "finish", reason: { kind: "stop" }, usage: { inputTokens: 121, outputTokens: 17, cacheReadTokens: 4 } };
      },
    };
    const home = homeWith(h, llm);
    const turn = await home.ask({ requestId: "ok-1", text: "问题" }, SIGNAL);
    expect(events).toEqual(["begin", "markSent", "model", "recordModelRun", "finalize"]);
    expect(calls).toHaveLength(1);
    expect(turn.assistant.text).toBe("成功答复。");
    expect(turn.assistant.model).toBe("test/one");
    expect(h.store.messages(turn.thread.id).map((m) => m.text)).toEqual(["问题", "成功答复。"]);

    const attempt = h.attempts.getByRequestId("ok-1")!;
    expectFinalLinked(attempt, turn);
    expect(attempt.surface).toBe("home");
    expect(attempt.delivery).toBeNull();
    expect(attempt.previousMessageId).toBeNull();
    expect(attempt.routeMeta).toEqual({ engine: "direct", providerRoute: "test", modelRef: "one", fallbackKind: null });

    const run = h.attempts.getModelRun(attempt.id)!;
    expect(run).toMatchObject({
      attemptId: attempt.id, ownerId: OWNER, engine: "direct", providerRoute: "test", modelRef: "one",
      finishKind: "stop", inputTokens: 121, outputTokens: 17, cacheReadTokens: 4,
      cacheWriteTokens: null, reasoningTokens: null, fallbackKind: null, errorCode: null,
    });
    expect(run.durationMs).not.toBeNull();
    expect(run.durationMs!).toBeGreaterThanOrEqual(0);

    // The stored digest is the canonical payload hash (trimmed text, real thread id), and is never projected.
    const digest = companionAttemptInputDigest({
      text: "问题", threadId: turn.thread.id, previousMessageId: null,
      originId: null, includeLocalHistory: false, delivery: null,
    });
    expect(rawAttemptRow(h, attempt.id)?.input_digest).toBe(digest);
    expect(Object.keys(attempt)).not.toContain("inputDigest");
  });

  it("S2: follow-up turn on an existing thread records the real threadId and previousMessageId", async () => {
    const h = openHarness();
    const fake = fakeLlm((prompt) => JSON.stringify({ text: prompt.volatileTail.question === "第一问" ? "答复一" : "答复二" }));
    const home = homeWith(h, fake.llm);
    const first = await home.ask({ requestId: "thread-1", text: "第一问" }, SIGNAL);
    const second = await home.ask({
      requestId: "thread-2", text: "第二问", threadId: first.thread.id, previousId: first.assistant.id,
    }, SIGNAL);
    expect(fake.calls).toHaveLength(2);
    const a1 = h.attempts.getByRequestId("thread-1")!;
    const a2 = h.attempts.getByRequestId("thread-2")!;
    expectFinalLinked(a1, first);
    expectFinalLinked(a2, second);
    expect(a1.threadId).toBe(first.thread.id);
    expect(a1.previousMessageId).toBeNull();
    expect(a2.threadId).toBe(first.thread.id);
    expect(a2.previousMessageId).toBe(first.assistant.id);
    expect(second.thread.id).toBe(first.thread.id);
    const storedDigest = companionAttemptInputDigest({
      text: "第二问", threadId: first.thread.id, previousMessageId: first.assistant.id,
      originId: null, includeLocalHistory: false, delivery: null,
    });
    expect(rawAttemptRow(h, a2.id)?.input_digest).toBe(storedDigest);
  });

  it("S3: replaying a successful requestId returns the stored turn with zero additional model calls", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "只应调用一次。" }));
    const home = homeWith(h, fake.llm);
    const first = await home.ask({ requestId: "replay-ok-1", text: "同一问题" }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    const attemptBefore = h.attempts.getByRequestId("replay-ok-1")!;
    const replayed = await home.ask({ requestId: "replay-ok-1", text: "同一问题" }, SIGNAL);
    expect(replayed.assistant.id).toBe(first.assistant.id);
    expect(replayed.user.id).toBe(first.user.id);
    expect(fake.calls).toHaveLength(1);
    const attemptAfter = h.attempts.getByRequestId("replay-ok-1")!;
    expect(attemptAfter).toEqual(attemptBefore);
    expectFinalLinked(attemptAfter, first);
    expect(h.store.messages(first.thread.id)).toHaveLength(2);

    const freshHome = homeWith(h, fake.llm);
    const again = await freshHome.ask({ requestId: "replay-ok-1", text: "同一问题" }, SIGNAL);
    expect(again.assistant.id).toBe(first.assistant.id);
    expect(fake.calls).toHaveLength(1);
  });

  it("S4: reusing a requestId for a different payload conflicts before any model call and leaves the final attempt untouched", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "首次答复。" }));
    const home = homeWith(h, fake.llm);
    const first = await home.ask({ requestId: "dup-payload-1", text: "第一问" }, SIGNAL);
    const before = h.attempts.getByRequestId("dup-payload-1")!;
    const error = await rejection(home.ask({ requestId: "dup-payload-1", text: "完全不同的第二问" }, SIGNAL));
    expect(error).toBeInstanceOf(CompanionError);
    expect((error as CompanionError).code).toBe("CONFLICT");
    expect(fake.calls).toHaveLength(1);
    expect(h.attempts.getByRequestId("dup-payload-1")).toEqual(before);
    expect(h.store.messages(first.thread.id)).toHaveLength(2);
  });

  it("S5: desktop-pet delivery maps to surface/delivery desktop-pet while home stays home/null", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "简短答复。" }));
    const home = homeWith(h, fake.llm);
    const pet = await home.ask({ requestId: "pet-attempt-1", text: "桌宠问题", delivery: "desktop-pet" }, SIGNAL);
    const petAttempt = h.attempts.getByRequestId("pet-attempt-1")!;
    expectFinalLinked(petAttempt, pet);
    expect(petAttempt.surface).toBe("desktop-pet");
    expect(petAttempt.delivery).toBe("desktop-pet");
    expect(fake.calls[0]!.system).toContain(DESKTOP_PET_BRIEF);
    expect(fake.calls[0]!.prompt.volatileTail.delivery).toBe("desktop-pet");

    const homeTurn = await home.ask({ requestId: "home-attempt-1", text: "主页问题" }, SIGNAL);
    const homeAttempt = h.attempts.getByRequestId("home-attempt-1")!;
    expectFinalLinked(homeAttempt, homeTurn);
    expect(homeAttempt.surface).toBe("home");
    expect(homeAttempt.delivery).toBeNull();
    expect(fake.calls[1]!.system).not.toContain("桌宠专用通道");
  });
});

describe("Companion attempt integration — pre-send failures", () => {
  it("P1: budget rejection after begin cancels the requested attempt without sent/unknown and calls no model", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm, { tokenBudget: TIGHT_BUDGET });
    const error = await rejection(home.ask({ requestId: "budget-1", text: "预算测试" }, SIGNAL));
    expect(error).toBeInstanceOf(ContextAssemblerError);
    expect((error as ContextAssemblerError).code).toBe("CONTEXT_BUDGET_UNAVAILABLE");
    expect(fake.calls).toHaveLength(0);
    expect(h.store.threads()).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("budget-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.sentAt).toBeNull();
    expect(attempt.finishedAt).not.toBeNull();
    expect(attempt.errorCode).toBe("requested_expired");
    expect(attempt.assistantMessageId).toBeNull();
    expect(attempt.turnId).toBeNull();
    expect(isCompanionAttemptSuccessful(attempt)).toBe(false);
    expect(h.attempts.getModelRun(attempt.id)).toBeNull();
  });

  it("P2: a cancelled pre-send attempt is not auto-resent; a different payload on the same id is an explicit ATTEMPT_CONFLICT with zero model calls", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应出现" }));
    const tinyHome = homeWith(h, fake.llm, { tokenBudget: TIGHT_BUDGET });
    await rejection(tinyHome.ask({ requestId: "budget-replay-1", text: "预算测试" }, SIGNAL));
    const before = h.attempts.getByRequestId("budget-replay-1")!;
    expect(before.state).toBe("cancelled");

    const normalHome = homeWith(h, fake.llm);
    const error = await rejection(normalHome.ask({ requestId: "budget-replay-1", text: "预算测试" }, SIGNAL));
    expect(error).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((error as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_CONFLICT");
    expect(fake.calls).toHaveLength(0);
    expect(h.attempts.getByRequestId("budget-replay-1")).toEqual(before);

    // Different payload also reaches the ledger's canonical-digest binding check (begin → REQUEST_CONFLICT).
    await rejection(tinyHome.ask({ requestId: "budget-payload-1", text: "第一段" }, SIGNAL));
    const conflict = await rejection(normalHome.ask({ requestId: "budget-payload-1", text: "不同的负载" }, SIGNAL));
    expect(conflict).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((conflict as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_CONFLICT");
    expect((conflict as Error).message).not.toMatch(/[0-9a-f]{64}/);
    expect((conflict as Error).message).toBe(COMPANION_ATTEMPT_SAFE_MESSAGES.conflict);
    expect(fake.calls).toHaveLength(0);
  });

  it("P3: a pre-send model-unavailable/route error cancels requested (no sent/unknown) and keeps the v2 error type", async () => {
    const h = openHarness();
    h.store.configure({ modelRef: "not-a-provider-model-ref", allowContext: true, quiet: false });
    const fake = fakeLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm);
    const error = await rejection(home.ask({ requestId: "route-bad-1", text: "问题" }, SIGNAL));
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_UNAVAILABLE");
    expect(fake.calls).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("route-bad-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.sentAt).toBeNull();
    expect(attempt.errorCode).toBe("requested_expired");
    expect(h.store.threads()).toHaveLength(0);
  });

  it("P4: begin failure means no ledger row and no model call; markSent failure closes requested and surfaces ATTEMPT_NOT_SENT", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "不应出现" }));
    const beginSpy = vi.spyOn(h.attempts, "begin").mockImplementationOnce(
      () => ({ ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "ledger unavailable" }) as never,
    );
    const home = homeWith(h, fake.llm);
    const beginError = await rejection(home.ask({ requestId: "begin-fail-1", text: "问题" }, SIGNAL));
    expect(beginError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((beginError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_STORAGE_FAILED");
    expect(fake.calls).toHaveLength(0);
    expect(countRows(h, "sf_companion_attempts")).toBe(0);
    beginSpy.mockRestore();

    const markSpy = vi.spyOn(h.attempts, "markSent").mockImplementation(
      () => ({ ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "ledger unavailable" }) as never,
    );
    const markError = await rejection(home.ask({ requestId: "mark-fail-1", text: "问题" }, SIGNAL));
    expect(markError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((markError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_NOT_SENT");
    expect(fake.calls).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("mark-fail-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.sentAt).toBeNull();
    expect(attempt.errorCode).toBe("requested_expired");
    expect(h.store.threads()).toHaveLength(0);
    markSpy.mockRestore();
  });
});

describe("Companion attempt integration — post-send failures are unknown and never retried", () => {
  it("F1: a provider exception after sent records unknown(transport_error), commits nothing, and replay returns ATTEMPT_UNKNOWN with zero model calls", async () => {
    const h = openHarness();
    let calls = 0;
    const throwing = {
      async *stream() {
        calls += 1;
        throw new Error("private-provider-secret");
      },
    };
    const home = homeWith(h, throwing);
    const error = await rejection(home.ask({ requestId: "post-send-1", text: "会失败" }, SIGNAL));
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_FAILED");
    expect((error as Error).message).not.toContain("private-provider-secret");
    expect(calls).toBe(1);
    const attempt = h.attempts.getByRequestId("post-send-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("transport_error");
    expect(attempt.sentAt).not.toBeNull();
    expect(attempt.assistantMessageId).toBeNull();
    expect(attempt.turnId).toBeNull();
    expect(isCompanionAttemptSuccessful(attempt)).toBe(false);
    expect(h.store.threads()).toHaveLength(0);
    const failedRun = h.attempts.getModelRun(attempt.id)!;
    expect(failedRun).toMatchObject({
      engine: "direct", providerRoute: "test", modelRef: "one", finishKind: "error",
      errorCode: "transport_error", inputTokens: null, outputTokens: null,
    });

    const secondFake = fakeLlm(JSON.stringify({ text: "新请求成功。" }));
    const secondHome = homeWith(h, secondFake.llm);
    const replayError = await rejection(secondHome.ask({ requestId: "post-send-1", text: "会失败" }, SIGNAL));
    expect(replayError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((replayError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_UNKNOWN");
    expect(secondFake.calls).toHaveLength(0);
    expect(h.attempts.getByRequestId("post-send-1")!.state).toBe("unknown");

    // Explicitly retrying with a fresh requestId is allowed and produces a new attempt.
    const retried = await secondHome.ask({ requestId: "post-send-2", text: "会失败" }, SIGNAL);
    expect(secondFake.calls).toHaveLength(1);
    const retriedAttempt = h.attempts.getByRequestId("post-send-2")!;
    expectFinalLinked(retriedAttempt, retried);
    expect(retriedAttempt.parentAttemptId).toBeNull(); // service never auto-creates an explicitRetry child
  });

  it("F2: finish error / malformed JSON / disallowed lookup after sent all record unknown(provider_error) and submit no assistant message", async () => {
    const h = openHarness();
    const cases: Array<{ requestId: string; llm: unknown; expectedMessage: string }> = [
      {
        requestId: "finish-error-1",
        llm: { async *stream() { yield { type: "finish", reason: { kind: "error" } }; } },
        expectedMessage: "未能正常回复",
      },
      {
        requestId: "malformed-1",
        llm: fakeLlm("{broken").llm,
        expectedMessage: "未返回可用的文本答复",
      },
      {
        requestId: "lookup-1",
        llm: fakeLlm(JSON.stringify({ lookup: "再查一次" })).llm,
        expectedMessage: "lookup 已禁用",
      },
    ];
    for (const testCase of cases) {
      const home = homeWith(h, testCase.llm);
      const error = await rejection(home.ask({ requestId: testCase.requestId, text: "问题" }, SIGNAL));
      expect(error, testCase.requestId).toBeInstanceOf(CompanionContextV2Error);
      expect((error as Error).message, testCase.requestId).toContain(testCase.expectedMessage);
      const attempt = h.attempts.getByRequestId(testCase.requestId)!;
      expect(attempt.state, testCase.requestId).toBe("unknown");
      expect(attempt.errorCode, testCase.requestId).toBe("provider_error");
      expect(attempt.assistantMessageId, testCase.requestId).toBeNull();
      expect(attempt.turnId, testCase.requestId).toBeNull();
    }
    expect(h.store.threads()).toHaveLength(0);
    expect(countRows(h, "sf_companion_messages")).toBe(0);
  });

  it("F4: caller abort during the model call records unknown(owner_cancelled) and never submits a partial answer", async () => {
    const h = openHarness();
    const abort = new AbortController();
    const aborting = {
      async *stream(args: any) {
        abort.abort(new Error("owner-stopped"));
        if (!args.signal.aborted) {
          // The helper will observe its own signal abort on the next tick regardless.
        }
        yield { type: "finish", reason: { kind: "aborted" } };
      },
    };
    const home = homeWith(h, aborting);
    const error = await rejection(home.ask({ requestId: "abort-1", text: "中止问题" }, abort.signal));
    expect((error as Error).message).toContain("owner-stopped");
    const attempt = h.attempts.getByRequestId("abort-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("owner_cancelled");
    expect(attempt.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
  });
});

describe("Companion attempt integration — commit/finalize consistency", () => {
  it("C1: commitTurn throwing after model success interrupts the attempt (never final) and leaves no message rows", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "模型成功但提交失败。" }));
    const home = homeWith(h, fake.llm);
    const commitSpy = vi.spyOn(h.store, "commitTurn").mockImplementationOnce(() => {
      throw new Error("injected-commit-failure");
    });
    const error = await rejection(home.ask({ requestId: "commit-fail-1", text: "问题" }, SIGNAL));
    expect((error as Error).message).toBe("injected-commit-failure");
    expect(fake.calls).toHaveLength(1);
    const attempt = h.attempts.getByRequestId("commit-fail-1")!;
    expect(attempt.state).toBe("interrupted");
    expect(attempt.errorCode).toBe("result_missing");
    expect(attempt.assistantMessageId).toBeNull();
    expect(attempt.turnId).toBeNull();
    expect(isCompanionAttemptSuccessful(attempt)).toBe(false);
    expect(h.store.threads()).toHaveLength(0);
    expect(countRows(h, "sf_companion_messages")).toBe(0);
    const failedRun = h.attempts.getModelRun(attempt.id)!;
    expect(failedRun).toMatchObject({
      engine: "direct", providerRoute: "test", modelRef: "one", finishKind: "stop",
      errorCode: "result_missing", inputTokens: null, outputTokens: null,
    });
    commitSpy.mockRestore();

    // The requestId is now terminal non-success: replay must not re-run the model.
    const replayError = await rejection(home.ask({ requestId: "commit-fail-1", text: "问题" }, SIGNAL));
    expect(replayError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((replayError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_CONFLICT");
    expect(fake.calls).toHaveLength(1);
  });

  it("C2: finalize failure after commit surfaces ATTEMPT_FINALIZE_FAILED (never success), leaves attempt sent; replay finalizes idempotently with zero new model calls", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "已保存但待确认。" }));
    const home = homeWith(h, fake.llm);
    const finalizeSpy = vi.spyOn(h.attempts, "finalize").mockImplementation(
      () => ({ ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "injected-finalize-failure" }) as never,
    );
    const error = await rejection(home.ask({ requestId: "finalize-fail-1", text: "问题" }, SIGNAL));
    expect(error).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((error as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_FINALIZE_FAILED");
    expect((error as Error).message).not.toContain("injected-finalize-failure");
    expect(fake.calls).toHaveLength(1);
    expect(finalizeSpy).toHaveBeenCalledTimes(2); // one idempotent retry
    const attemptSent = h.attempts.getByRequestId("finalize-fail-1")!;
    expect(attemptSent.state).toBe("sent");
    expect(attemptSent.assistantMessageId).toBeNull();
    expect(attemptSent.turnId).toBeNull();
    expect(isCompanionAttemptSuccessful(attemptSent)).toBe(false);
    const messages = h.store.messages(attemptSent.threadId);
    expect(messages.map((m) => m.text)).toEqual(["问题", "已保存但待确认。"]);
    const committedAssistantId = messages[1]!.id;
    const committedTurnId = messages[0]!.id;
    finalizeSpy.mockRestore();

    // Same requestId replay: no model, reconcile committed ids → final.
    const replayed = await home.ask({ requestId: "finalize-fail-1", text: "问题" }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(replayed.assistant.id).toBe(committedAssistantId);
    expect(replayed.user.id).toBe(committedTurnId);
    const attemptFinal = h.attempts.getByRequestId("finalize-fail-1")!;
    expect(attemptFinal.state).toBe("final");
    expect(attemptFinal.assistantMessageId).toBe(committedAssistantId);
    expect(attemptFinal.turnId).toBe(committedTurnId);
    expect(h.store.messages(attemptFinal.threadId)).toHaveLength(2);

    // A differing finalize for the same final attempt is refused without mutating it.
    const conflicting = h.attempts.finalize(attemptFinal.id, {
      assistantMessageId: "cm_other", turnId: "other-turn", finishKind: "stop",
    });
    expect(conflicting.ok).toBe(false);
    expect(h.attempts.getByRequestId("finalize-fail-1")).toEqual(attemptFinal);
  });

  it("C3: a single transient finalize failure is retried idempotently inside one request and succeeds", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "重试后成功。" }));
    const home = homeWith(h, fake.llm);
    const original = h.attempts.finalize.bind(h.attempts);
    const finalizeSpy = vi.spyOn(h.attempts, "finalize")
      .mockImplementationOnce(() => ({ ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "transient" }) as never)
      .mockImplementation((id, input) => original(id, input));
    const turn = await home.ask({ requestId: "finalize-once-1", text: "问题" }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(finalizeSpy).toHaveBeenCalledTimes(2);
    const attempt = h.attempts.getByRequestId("finalize-once-1")!;
    expectFinalLinked(attempt, turn);
    expect(h.store.messages(turn.thread.id)).toHaveLength(2);
  });

  it("C4: a committed turn reached through the resolver-configured attemptStore finalizes the same way", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "Resolver 答复。" }));
    const seenThreadIds: Array<string | undefined> = [];
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      resolveContextV2: (threadId) => {
        seenThreadIds.push(threadId);
        return contextOptions(h);
      },
    });
    const turn = await home.ask({ requestId: "resolver-1", text: "Resolver 问题" }, SIGNAL);
    expect(seenThreadIds).toEqual([undefined]);
    expectFinalLinked(h.attempts.getByRequestId("resolver-1")!, turn);
  });
});

describe("Companion attempt integration — observers, accounting and concurrency", () => {
  it("O1: observeModelRun reports actual route/finish/timing/usage, missing usage stays null in the ModelRun, real zero is preserved", async () => {
    const h = openHarness();
    const observations: CompanionModelRunObservation[] = [];
    const withoutUsage = fakeLlm(JSON.stringify({ text: "无用量。" }));
    const homeA = homeWith(h, withoutUsage.llm, {
      observeModelRun: (observation) => {
        observations.push(observation);
        throw new Error("observer-boom-must-not-break-reply");
      },
    });
    const turnA = await homeA.ask({ requestId: "usage-null-1", text: "无用量问题" }, SIGNAL);
    expect(turnA.assistant.text).toBe("无用量。");
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      engine: "direct", providerRoute: "test", modelRef: "one", finishKind: "stop",
      timedOut: false, threw: false, usage: null, errorCode: null,
    });
    expect(Date.parse(observations[0]!.endedAt)).toBeGreaterThanOrEqual(Date.parse(observations[0]!.startedAt));
    const runA = h.attempts.getModelRun(h.attempts.getByRequestId("usage-null-1")!.id)!;
    expect(runA).toMatchObject({
      engine: "direct", providerRoute: "test", modelRef: "one", finishKind: "stop",
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
      toolCallCount: null, errorCode: null,
    });
    // A successful reply with visible正文 records its first-visible-text timing even when no
    // stream broker is attached (measurement-only projector); it does not require usage.
    expect(runA.firstTokenAt).not.toBeNull();
    expect(runA.firstTokenMs).not.toBeNull();
    expect(runA.firstTokenMs!).toBeGreaterThanOrEqual(0);
    expect(runA.durationMs!).toBeGreaterThanOrEqual(runA.firstTokenMs!);

    const withUsage = fakeLlm(JSON.stringify({ text: "有用量。" }), {
      usage: { inputTokens: 0, outputTokens: 9, reasoningTokens: 3 },
    });
    const homeB = homeWith(h, withUsage.llm, {
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turnB = await homeB.ask({ requestId: "usage-actual-1", text: "有用量问题" }, SIGNAL);
    expect(turnB.assistant.text).toBe("有用量。");
    expect(observations).toHaveLength(2);
    expect(observations[1]!.usage).toEqual({ inputTokens: 0, outputTokens: 9, reasoningTokens: 3 });
    const runB = h.attempts.getModelRun(h.attempts.getByRequestId("usage-actual-1")!.id)!;
    expect(runB).toMatchObject({
      inputTokens: 0, outputTokens: 9, reasoningTokens: 3,
      cacheReadTokens: null, cacheWriteTokens: null, finishKind: "stop",
    });
  });

  it("O2: finalize retry after a committed turn is idempotent; conflicting finalize inputs are rejected", async () => {
    const h = openHarness();
    const fake = fakeLlm(JSON.stringify({ text: "幂等答复。" }));
    const home = homeWith(h, fake.llm);
    const turn = await home.ask({ requestId: "idempotent-1", text: "问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("idempotent-1")!;
    expectFinalLinked(attempt, turn);
    const replay = h.attempts.finalize(attempt.id, {
      assistantMessageId: turn.assistant.id, turnId: turn.user.id, finishKind: "stop",
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) expect(replay.data).toEqual(attempt);
    const conflict = h.attempts.finalize(attempt.id, {
      assistantMessageId: turn.assistant.id, turnId: "different-turn", finishKind: "stop",
    });
    expect(conflict.ok).toBe(false);
    expect(h.attempts.getByRequestId("idempotent-1")).toEqual(attempt);
    expect(fake.calls).toHaveLength(1);
  });

  it("R1: two HomeServices racing the same new-requestId call the model exactly once; the loser is ATTEMPT_CONFLICT", async () => {
    const h = openHarness();
    let modelCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const fake = {
      async *stream() {
        modelCalls += 1;
        entered();
        await gate;
        yield { type: "text-delta", delta: JSON.stringify({ text: "并发唯一答复。" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const homeA = homeWith(h, fake);
    const homeB = homeWith(h, fake);
    const first = homeA.ask({ requestId: "race-new-1", text: "并发问题" }, SIGNAL);
    await started;
    const secondOutcome = await rejection(homeB.ask({ requestId: "race-new-1", text: "并发问题" }, SIGNAL));
    expect(secondOutcome).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect(["ATTEMPT_CONFLICT", "ATTEMPT_IN_PROGRESS"]).toContain((secondOutcome as CompanionAttemptRuntimeError).code);
    release();
    const turn = await first;
    expect(modelCalls).toBe(1);
    expect(turn.assistant.text).toBe("并发唯一答复。");
    const attempt = h.attempts.getByRequestId("race-new-1")!;
    expectFinalLinked(attempt, turn);
    expect(countRows(h, "sf_companion_attempts")).toBe(1);
    expect(h.store.messages(turn.thread.id)).toHaveLength(2);
  });

  it("R2: two HomeServices racing the same requestId on an existing thread call the model once; the loser sees ATTEMPT_IN_PROGRESS", async () => {
    const h = openHarness();
    const seedFake = fakeLlm(JSON.stringify({ text: "首轮答复。" }));
    const seedHome = homeWith(h, seedFake.llm);
    const seed = await seedHome.ask({ requestId: "race-seed-1", text: "首轮" }, SIGNAL);

    let modelCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const fake = {
      async *stream() {
        modelCalls += 1;
        entered();
        await gate;
        yield { type: "text-delta", delta: JSON.stringify({ text: "续轮唯一答复。" }) };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const homeA = homeWith(h, fake);
    const homeB = homeWith(h, fake);
    const request = {
      requestId: "race-follow-1", text: "续轮", threadId: seed.thread.id, previousId: seed.assistant.id,
    };
    const first = homeA.ask(request, SIGNAL);
    await started;
    const loser = await rejection(homeB.ask(request, SIGNAL));
    expect(loser).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((loser as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_IN_PROGRESS");
    expect(modelCalls).toBe(1);
    release();
    const turn = await first;
    expect(modelCalls).toBe(1);
    expectFinalLinked(h.attempts.getByRequestId("race-follow-1")!, turn);
    expect(h.store.messages(seed.thread.id).map((m) => m.text)).toEqual(["首轮", "首轮答复。", "续轮", "续轮唯一答复。"]);
  });

  it("E1: safe error mapping exposes typed codes/statuses without digest or token material", () => {
    expect(companionAttemptHttpStatus("ATTEMPT_CONFLICT")).toBe(409);
    expect(companionAttemptHttpStatus("ATTEMPT_UNKNOWN")).toBe(409);
    expect(companionAttemptHttpStatus("ATTEMPT_IN_PROGRESS")).toBe(409);
    expect(companionAttemptHttpStatus("ATTEMPT_NOT_SENT")).toBe(400);
    expect(companionAttemptHttpStatus("ATTEMPT_FINALIZE_FAILED")).toBe(503);
    expect(companionAttemptHttpStatus("ATTEMPT_STORAGE_FAILED")).toBe(503);
    for (const message of Object.values(COMPANION_ATTEMPT_SAFE_MESSAGES)) {
      expect(message).not.toMatch(/[0-9a-f]{64}/i);
      expect(message).not.toContain("digest");
      expect(message).not.toContain("token");
    }
    const error = new CompanionAttemptRuntimeError("ATTEMPT_UNKNOWN", COMPANION_ATTEMPT_SAFE_MESSAGES.unknown);
    expect(error.code).toBe("ATTEMPT_UNKNOWN");
    expect(error).toBeInstanceOf(Error);
  });

  it("D1: digest distinguishes includeLocalHistory/origin/delivery while ignoring nothing trusted", () => {
    const base = {
      text: "问题", threadId: "ct_thread", previousMessageId: "cm_prev", originId: "rec_origin",
      includeLocalHistory: false, delivery: null,
    };
    const digest = companionAttemptInputDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(companionAttemptInputDigest({ ...base, includeLocalHistory: true })).not.toBe(digest);
    expect(companionAttemptInputDigest({ ...base, originId: null })).not.toBe(digest);
    expect(companionAttemptInputDigest({ ...base, delivery: "desktop-pet" })).not.toBe(digest);
    expect(companionAttemptInputDigest({ ...base, text: "不同问题" })).not.toBe(digest);
    expect(companionAttemptInputDigest({ ...base })).toBe(digest);
  });

});
