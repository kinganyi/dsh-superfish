import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { streamLlmText } from "../src/app/llm-runtime-helper.ts";
import {
  createCharEstimateCounter,
  type ContextTokenBudget,
} from "../src/app/companion-context.ts";
import {
  CompanionContextV2Error,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import {
  recordCompanionModelRunBestEffort,
  type CompanionModelRunObservation,
} from "../src/app/companion-attempt-runtime.ts";
import {
  CompanionTurnStreamBroker,
  type CompanionStoredStreamEvent,
} from "../src/app/companion-stream-broker.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner-observability";
const SIGNAL = new AbortController().signal;
const cleanups: Array<() => void> = [];

afterEach(() => {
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
  readonly storage: SqliteStorage;
  readonly store: CompanionStore;
  readonly selfStore: CompanionSelfStore;
  readonly attempts: CompanionAttemptStore;
}

function openHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-observability-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: OWNER });
  return { storage, store, selfStore, attempts };
}

const CHAR_COUNTER = createCharEstimateCounter();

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

function homeWith(
  h: Harness,
  llm: unknown,
  overrides: Partial<CompanionContextV2Options> = {},
): HomeService {
  return new HomeService(h.store, {
    engine: {} as never,
    llm: llm as never,
    agents: null,
    agentDefaultModel: null,
    contextV2: {
      selfStore: h.selfStore,
      tokenBudget: normalBudget(),
      attemptStore: h.attempts,
      ...overrides,
    },
  });
}

function manualClock(startMs: number) {
  let value = startMs;
  return {
    now: (): number => value,
    set: (next: number): void => { value = next; },
  };
}

function eventsOf(broker: CompanionTurnStreamBroker, attemptId: string): readonly CompanionStoredStreamEvent[] {
  return broker.readSince(attemptId, 0, { max: 1_000 }).events;
}

function deltaText(events: readonly CompanionStoredStreamEvent[]): string {
  return events.flatMap((event) => event.type === "text-delta" ? [event.delta] : []).join("");
}

/** DSH 0.3.0-rc.4 StreamChunk shapes: text-delta carries `text`; usage is a separate chunk. */
function textChunk(text: string, index = 0): Record<string, unknown> {
  return { type: "text-delta", index, text };
}

function usageChunk(usage: Record<string, unknown>): Record<string, unknown> {
  return { type: "usage", usage };
}

function finishChunk(kind = "stop"): Record<string, unknown> {
  return { type: "finish", reason: { kind } };
}

function chunkStream(chunks: readonly unknown[]) {
  return {
    async *stream() {
      for (const chunk of chunks) yield chunk;
    },
  };
}

describe("observability — DSH StreamChunk usage contract", () => {
  it("U1: a separate rc.4 usage chunk maps input/output/cache-read/cache-write/reasoning exactly", async () => {
    const seen: string[] = [];
    const usage = { inputTokens: 12, outputTokens: 5, cacheReadTokens: 30, cacheWriteTokens: 7, reasoningTokens: 2 };
    const reply = await streamLlmText(
      { llm: chunkStream([
        textChunk('{"text":"答"}'),
        usageChunk(usage),
        finishChunk(),
      ]) as never },
      {
        provider: "test", model: "one", prompt: "prompt", signal: SIGNAL, timeoutMs: 5_000,
        onTextChunk: (chunk) => { seen.push(chunk); },
      },
    );
    expect(reply.ok).toBe(true);
    expect(reply.usage).toEqual(usage);
    expect(seen).toEqual(['{"text":"答"}']);
  });

  it("U2: real zero is preserved, explicit null is kept, and missing counters stay absent on the helper result", async () => {
    const reply = await streamLlmText(
      { llm: chunkStream([
        textChunk('{"text":"零"}'),
        usageChunk({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null }),
        finishChunk(),
      ]) as never },
      { provider: "test", model: "one", prompt: "prompt", signal: SIGNAL, timeoutMs: 5_000 },
    );
    expect(reply.usage).toEqual({ inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: null });
    expect(reply.usage).not.toHaveProperty("reasoningTokens");
  });

  it("U3: raw snake_case provider names are NOT guessed by the helper; only the DSH TokenUsage contract counts", async () => {
    const reply = await streamLlmText(
      { llm: chunkStream([
        textChunk('{"text":"合同"}'),
        usageChunk({
          inputTokens: 3,
          outputTokens: 2,
          prompt_cache_hit_tokens: 100,
          prompt_cache_miss_tokens: 4,
          cached_tokens: 9,
          cache_read_input_tokens: 11,
          cache_creation_input_tokens: 12,
          reasoning_tokens: 13,
          cacheRead: 88,
          cacheWrite: 99,
        }),
        finishChunk(),
      ]) as never },
      { provider: "test", model: "one", prompt: "prompt", signal: SIGNAL, timeoutMs: 5_000 },
    );
    expect(reply.usage).toEqual({ inputTokens: 3, outputTokens: 2 });
    expect(Object.keys(reply.usage!)).toEqual(["inputTokens", "outputTokens"]);
  });

  it("U4: usage chunks merge cumulatively; a later chunk that omits a previously reported cache counter does not erase it", async () => {
    const reply = await streamLlmText(
      { llm: chunkStream([
        textChunk('{"text":"合并"}'),
        usageChunk({ inputTokens: 4, outputTokens: 1, cacheReadTokens: 9 }),
        usageChunk({ inputTokens: 4, outputTokens: 2 }),
        finishChunk(),
      ]) as never },
      { provider: "test", model: "one", prompt: "prompt", signal: SIGNAL, timeoutMs: 5_000 },
    );
    expect(reply.usage).toEqual({ inputTokens: 4, outputTokens: 2, cacheReadTokens: 9 });
  });
});

describe("observability — first visible token, model-run timing and usage persistence", () => {
  it("F1: first_token waits for the first visible answer character after the JSON preamble and is stored in ModelRun", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"'); // protocol preamble: NOT a visible token
        clock.set(1_350);
        yield textChunk("你");
        clock.set(1_400);
        yield textChunk('好"}');
        yield finishChunk();
        clock.set(1_700);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-first-1", text: "观察首字" }, SIGNAL);
    expect(turn.assistant.text).toBe("你好");
    expect(observations).toHaveLength(1);
    const obs = observations[0]!;
    expect(obs.finishKind).toBe("stop");
    expect(obs.durationMs).toBe(700);
    expect(obs.firstTokenMs).toBe(350);
    expect(obs.firstTokenAt).toBe(new Date(Date.parse(obs.startedAt) + 350).toISOString());
    expect(obs.endedAt).toBe(new Date(Date.parse(obs.startedAt) + 700).toISOString());
    expect(obs.usage).toBeNull();

    const attempt = h.attempts.getByRequestId("obs-first-1")!;
    expect(attempt.state).toBe("final");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      startedAt: obs.startedAt, endedAt: obs.endedAt, durationMs: 700,
      firstTokenAt: obs.firstTokenAt, firstTokenMs: 350, finishKind: "stop",
      inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
      reasoningTokens: null, errorCode: null,
    });
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("你好");
  });

  it("F2: reasoning deltas and proposal text never count as the first visible token", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield { type: "reasoning-delta", index: 0, text: "先想一想，这不是正文" };
        clock.set(1_200);
        yield textChunk('{"proposal":{"kind":"memory","text":"建议正文"},"text":"');
        clock.set(1_500);
        yield textChunk("正");
        clock.set(1_600);
        yield textChunk('文"}');
        yield finishChunk();
        clock.set(1_900);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-hidden-1", text: "只算正文" }, SIGNAL);
    expect(turn.assistant.text).toBe("正文");
    const obs = observations[0]!;
    expect(obs.firstTokenMs).toBe(500); // 1500 - 1000, not 1100 (reasoning) or 1200 (proposal)
    expect(obs.durationMs).toBe(900);
    const attempt = h.attempts.getByRequestId("obs-hidden-1")!;
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("正文");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({ firstTokenMs: 500, durationMs: 900 });
  });

  it("F3a: a completed stream with no answer text records NULL first-token and preserves reported zero/usage", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_150);
        yield usageChunk({ inputTokens: 5, outputTokens: 0, cacheReadTokens: 0 });
        yield finishChunk();
        clock.set(1_450);
      },
    };
    const home = homeWith(h, llm, {
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-empty-1", text: "没有正文" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_INVALID");
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({ firstTokenAt: null, firstTokenMs: null, durationMs: 450 });
    const attempt = h.attempts.getByRequestId("obs-empty-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_error");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      firstTokenAt: null, firstTokenMs: null, durationMs: 450, finishKind: "stop",
      errorCode: "provider_error", inputTokens: 5, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: null, reasoningTokens: null,
    });
  });

  it("F3b: whitespace-only text and proposal-only text emit nothing and keep first_token NULL", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"proposal":{"text":"只是建议"},"text":"   \\n "}');
        yield finishChunk();
        clock.set(1_400);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-blank-1", text: "空白正文" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_INVALID");
    expect(observations[0]).toMatchObject({ firstTokenAt: null, firstTokenMs: null, durationMs: 400 });
    const attempt = h.attempts.getByRequestId("obs-blank-1")!;
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      firstTokenAt: null, firstTokenMs: null, durationMs: 400, inputTokens: null, outputTokens: null,
    });
  });

  it("F4: an error finish after visible text still stores NULL first-token while keeping reported usage", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"部分');
        clock.set(1_200);
        yield textChunk('可见"}');
        clock.set(1_300);
        yield usageChunk({ inputTokens: 9, outputTokens: 2, reasoningTokens: 1 });
        yield { type: "finish", reason: { kind: "error", message: "provider exploded" } };
        clock.set(1_600);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-error-1", text: "中途报错" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_FAILED");
    const obs = observations[0]!;
    expect(obs).toMatchObject({
      finishKind: "error", timedOut: false, threw: false, errorCode: "provider_error",
      firstTokenAt: null, firstTokenMs: null, durationMs: 600,
      usage: { inputTokens: 9, outputTokens: 2, reasoningTokens: 1 },
    });
    const attempt = h.attempts.getByRequestId("obs-error-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_error");
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("部分可见");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      finishKind: "error", errorCode: "provider_error", firstTokenAt: null, firstTokenMs: null,
      durationMs: 600, inputTokens: 9, outputTokens: 2, reasoningTokens: 1,
      cacheReadTokens: null, cacheWriteTokens: null,
    });
  });

  it("F5: a provider throw after visible text records transport_error with NULL first-token and NULL usage", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"先吐');
        clock.set(1_400);
        throw new Error("socket closed");
      },
    };
    const home = homeWith(h, llm, {
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-throw-1", text: "流异常" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_FAILED");
    expect(observations[0]).toMatchObject({
      finishKind: "error", threw: true, timedOut: false, errorCode: "transport_error",
      firstTokenAt: null, firstTokenMs: null, durationMs: 400, usage: null,
    });
    const attempt = h.attempts.getByRequestId("obs-throw-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("transport_error");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      finishKind: "error", errorCode: "transport_error", firstTokenAt: null, firstTokenMs: null,
      durationMs: 400, inputTokens: null, outputTokens: null, cacheReadTokens: null,
      cacheWriteTokens: null, reasoningTokens: null,
    });
  });

  it("F6a: explicit owner cancellation after visible text never fabricates a first-token or a ModelRun row", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const abort = new AbortController();
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"取消前');
        clock.set(1_300);
        abort.abort(new Error("owner-stopped"));
        clock.set(1_400);
        yield textChunk('不应出现"}');
        yield finishChunk();
        clock.set(1_700);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
    });
    const error = await home.ask({ requestId: "obs-cancel-1", text: "取消测试" }, abort.signal)
      .then(() => null, (thrown: unknown) => thrown);
    expect((error as Error).message).toContain("owner-stopped");
    const attempt = h.attempts.getByRequestId("obs-cancel-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("owner_cancelled");
    expect(attempt.assistantMessageId).toBeNull();
    // The cancellable race settles before the stream helper returns, so no completed-call
    // observation exists to persist: in particular no first_token is ever backfilled.
    expect(h.attempts.getModelRun(attempt.id)).toBeNull();
    const events = eventsOf(broker, attempt.id);
    expect(deltaText(events)).toBe("取消前");
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
  });

  it("F6b: a provider-reported aborted finish after visible text records first_token NULL and provider_aborted", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"中止前');
        clock.set(1_250);
        yield textChunk('可见"}');
        clock.set(1_300);
        yield finishChunk("aborted");
        clock.set(1_550);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-aborted-1", text: "中止测试" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_FAILED");
    expect(observations[0]).toMatchObject({
      finishKind: "aborted", firstTokenAt: null, firstTokenMs: null, durationMs: 550,
      errorCode: "provider_aborted",
    });
    const attempt = h.attempts.getByRequestId("obs-aborted-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_aborted");
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("中止前可见");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      finishKind: "aborted", errorCode: "provider_aborted", firstTokenAt: null,
      firstTokenMs: null, durationMs: 550,
    });
  });

  it("F7: a buffered plain-text reply becomes visible only on complete(), so it does not backfill a streaming first-token", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk("  这是纯文本答复。  ");
        clock.set(1_500);
        yield finishChunk();
        clock.set(1_800);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-buffer-1", text: "纯文本" }, SIGNAL);
    expect(turn.assistant.text).toBe("这是纯文本答复。");
    expect(observations[0]).toMatchObject({
      finishKind: "stop", durationMs: 800, firstTokenAt: null, firstTokenMs: null,
    });
    const attempt = h.attempts.getByRequestId("obs-buffer-1")!;
    expect(attempt.state).toBe("final");
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("这是纯文本答复。");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      firstTokenAt: null, firstTokenMs: null, durationMs: 800, finishKind: "stop",
    });
  });

  it("F8: all five usage counters from a real usage chunk reach the ModelRun; zero is not NULL", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const usage = {
      inputTokens: 121, outputTokens: 17, cacheReadTokens: 4, cacheWriteTokens: 0, reasoningTokens: 3,
    };
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"用量"}');
        clock.set(1_250);
        yield usageChunk(usage);
        yield finishChunk();
        clock.set(1_600);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-usage-1", text: "用量映射" }, SIGNAL);
    expect(turn.assistant.text).toBe("用量");
    const obs = observations[0]!;
    expect(obs.usage).toEqual(usage);
    expect(obs).toMatchObject({
      durationMs: 600, firstTokenMs: 100,
      firstTokenAt: new Date(Date.parse(obs.startedAt) + 100).toISOString(),
    });
    const attempt = h.attempts.getByRequestId("obs-usage-1")!;
    expect(attempt.state).toBe("final");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      inputTokens: 121, outputTokens: 17, cacheReadTokens: 4, cacheWriteTokens: 0,
      reasoningTokens: 3, durationMs: 600, firstTokenMs: 100, firstTokenAt: obs.firstTokenAt,
      finishKind: "stop", errorCode: null,
    });
  });

  it("F9: missing cache counters and unknown/snake_case keys stay NULL in the ModelRun; explicit null stays unknown", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_050);
        yield textChunk('{"text":"未知保持空"}');
        clock.set(1_200);
        yield usageChunk({
          inputTokens: 10, outputTokens: 3,
          cacheReadTokens: null, cacheWriteTokens: null,
          prompt_cache_hit_tokens: 500, prompt_cache_miss_tokens: 2,
          cached_tokens: 400, cache_read_input_tokens: 300, cache_creation_input_tokens: 200,
          reasoning_tokens: 50, cachedTokens: 77, cacheRead: 88, cacheWrite: 99,
        });
        yield finishChunk();
        clock.set(1_500);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-unknown-1", text: "缺失与未知" }, SIGNAL);
    expect(turn.assistant.text).toBe("未知保持空");
    expect(observations[0]!.usage).toEqual({
      inputTokens: 10, outputTokens: 3, cacheReadTokens: null, cacheWriteTokens: null,
    });
    const attempt = h.attempts.getByRequestId("obs-unknown-1")!;
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      inputTokens: 10, outputTokens: 3, cacheReadTokens: null, cacheWriteTokens: null,
      reasoningTokens: null, durationMs: 500, firstTokenMs: 50,
    });
  });

  it("F10: durationMs and endedAt come from the monotonic clock even when wall time jumps forward mid-stream", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const observations: CompanionModelRunObservation[] = [];
    const realNow = Date.now.bind(Date);
    let jumpMs = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + jumpMs);
    const llm = {
      async *stream() {
        clock.set(1_100);
        jumpMs = 3_600_000; // wall clock jumps one hour forward during the provider call
        yield textChunk('{"text":"单调"}');
        clock.set(1_900);
        yield finishChunk();
      },
    };
    const home = homeWith(h, llm, {
      attemptStore: undefined,
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const turn = await home.ask({ requestId: "obs-wall-1", text: "墙钟跳变" }, SIGNAL);
    expect(turn.assistant.text).toBe("单调");
    expect(observations).toHaveLength(1);
    const obs = observations[0]!;
    expect(obs.durationMs).toBe(900);
    expect(Date.parse(obs.endedAt) - Date.parse(obs.startedAt)).toBe(900);
    expect(Date.parse(obs.endedAt)).toBeLessThan(realNow() + 60_000); // not start + 1 hour
    // Observer-only turns also measure first visible text through the protocol-aware projector.
    expect(obs.firstTokenMs).toBe(100);
    expect(obs.firstTokenAt).toBe(new Date(Date.parse(obs.startedAt) + 100).toISOString());
    expect(h.attempts.getByRequestId("obs-wall-1")).toBeNull();
  });

  it("F11: re-recording the same observation and the same recordModelRun payload is an idempotent no-op", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"幂等"}');
        clock.set(1_250);
        yield usageChunk({ inputTokens: 7, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 0, reasoningTokens: 0 });
        yield finishChunk();
        clock.set(1_500);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    await home.ask({ requestId: "obs-idem-1", text: "幂等写入" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("obs-idem-1")!;
    const first = h.attempts.getModelRun(attempt.id)!;
    const obs = observations[0]!;
    expect(first).toMatchObject({ firstTokenMs: 100, durationMs: 500, version: 1 });

    recordCompanionModelRunBestEffort(h.attempts, attempt.id, obs, { finishKind: "stop", errorCode: null });
    expect(h.attempts.getModelRun(attempt.id)).toEqual(first);

    const payload = {
      attemptId: attempt.id,
      engine: obs.engine,
      providerRoute: obs.providerRoute,
      modelRef: obs.modelRef,
      startedAt: obs.startedAt,
      endedAt: obs.endedAt,
      firstTokenAt: obs.firstTokenAt,
      firstTokenMs: obs.firstTokenMs,
      durationMs: obs.durationMs,
      finishKind: "stop" as const,
      inputTokens: 7,
      outputTokens: 2,
      cacheReadTokens: 1,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      fallbackKind: null,
      errorCode: null,
    };
    const second = h.attempts.recordModelRun(payload);
    const third = h.attempts.recordModelRun(payload);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    if (second.ok && third.ok) {
      expect(second.data).toEqual(first);
      expect(third.data).toEqual(first);
      expect(third.data.version).toBe(1);
    }
  });

  it("F12: the streaming production entry (startStreamingAsk) persists first-token, monotonic duration and usage in ModelRun", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"流式入库"}');
        clock.set(1_250);
        yield usageChunk({
          inputTokens: 40, outputTokens: 8, cacheReadTokens: 6, cacheWriteTokens: 2, reasoningTokens: 1,
        });
        yield finishChunk();
        clock.set(1_600);
      },
    };
    const home = homeWith(h, llm, { stream: { broker }, monotonicNowMs: clock.now });
    const handle = home.startStreamingAsk({ requestId: "obs-stream-1", text: "流式路径" }, SIGNAL);
    const turn = await handle.done;
    expect(turn.assistant.text).toBe("流式入库");
    const attempt = h.attempts.getByRequestId("obs-stream-1")!;
    expect(attempt.id).toBe(handle.attemptId);
    expect(attempt.state).toBe("final");
    const run = h.attempts.getModelRun(attempt.id)!;
    expect(run).toMatchObject({
      firstTokenMs: 100, durationMs: 600, finishKind: "stop",
      inputTokens: 40, outputTokens: 8, cacheReadTokens: 6, cacheWriteTokens: 2, reasoningTokens: 1,
    });
    expect(run.firstTokenAt).toBe(new Date(Date.parse(run.startedAt!) + 100).toISOString());
    expect(Date.parse(run.endedAt!) - Date.parse(run.startedAt!)).toBe(600);
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("流式入库");
  });

  it("F13: an errored run from post-stream invalid output never persists first-token, even after a visible prefix", async () => {
    const h = openHarness();
    const clock = manualClock(1_000);
    const broker = new CompanionTurnStreamBroker();
    const observations: CompanionModelRunObservation[] = [];
    const llm = {
      async *stream() {
        clock.set(1_100);
        yield textChunk('{"text":"截断答复'); // valid visible prefix, truncated JSON wrapper
        clock.set(1_300);
        yield finishChunk();
        clock.set(1_500);
      },
    };
    const home = homeWith(h, llm, {
      stream: { broker },
      monotonicNowMs: clock.now,
      observeModelRun: (observation) => { observations.push(observation); },
    });
    const error = await home.ask({ requestId: "obs-invalid-1", text: "截断输出" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_INVALID");
    // The stream helper observed a stop reply, but the final parser rejected the output.
    expect(observations[0]).toMatchObject({ finishKind: "stop", firstTokenMs: 100, durationMs: 500 });
    const attempt = h.attempts.getByRequestId("obs-invalid-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_error");
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("截断答复");
    expect(h.attempts.getModelRun(attempt.id)).toMatchObject({
      finishKind: "stop", errorCode: "provider_error", durationMs: 500,
      firstTokenAt: null, firstTokenMs: null,
    });
  });
});
