import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { inquireCompanion, type CompanionInquiry } from "../src/app/companion-inquiry.ts";
import {
  createCharEstimateCounter,
  ContextAssemblerError,
  type ContextTokenBudget,
} from "../src/app/companion-context.ts";
import {
  CompanionContextV2Error,
  type CompanionContextV2Options,
} from "../src/app/companion-context-adapter.ts";
import { CompanionAttemptRuntimeError } from "../src/app/companion-attempt-runtime.ts";
import { publishCompanionStreamFinalBestEffort } from "../src/app/companion-attempt-stream.ts";
import {
  CompanionStreamError,
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
  type CompanionStoredStreamEvent,
} from "../src/app/companion-stream-broker.ts";
import { createCompanionVisibleTextProjector } from "../src/app/companion-visible-text.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";

const OWNER = "owner-stream-inquiry";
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
  readonly dir: string;
  readonly storage: SqliteStorage;
  readonly store: CompanionStore;
  readonly selfStore: CompanionSelfStore;
  readonly attempts: CompanionAttemptStore;
}

function openHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-stream-inquiry-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: OWNER });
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
    engine: {} as never,
    llm: llm as never,
    agents: null,
    agentDefaultModel: null,
    contextV2: contextOptions(h, overrides),
  });
}

interface CapturedCall {
  readonly provider: string;
  readonly model: string;
  readonly system: string;
  readonly promptRaw: string;
  readonly prompt: any;
  readonly signal: AbortSignal;
}

function scriptedLlm(script: (args: any, index: number) => AsyncIterable<any> | Iterable<any>) {
  const calls: CapturedCall[] = [];
  const llm = {
    async *stream(args: any) {
      const index = calls.length;
      const promptRaw = args.messages?.[0]?.content?.[0]?.text ?? "";
      let prompt: any = null;
      try {
        prompt = JSON.parse(promptRaw);
      } catch {
        /* keep null */
      }
      calls.push({
        provider: args.provider, model: args.model, system: args.system, promptRaw, prompt,
        signal: args.signal,
      });
      for await (const chunk of script(args, index)) yield chunk;
    },
  };
  return { llm, calls };
}

function rawLlm(raw: string, options: { usage?: Record<string, number | null>; finishKind?: string } = {}) {
  return scriptedLlm(() => (async function* () {
    yield { type: "text-delta", delta: raw };
    yield {
      type: "finish",
      reason: { kind: options.finishKind ?? "stop" },
      ...(options.usage ? { usage: options.usage } : {}),
    };
  })());
}

function chunkLlm(
  chunks: readonly string[],
  options: { usage?: Record<string, number | null>; finishKind?: string } = {},
) {
  return scriptedLlm(() => (async function* () {
    for (const chunk of chunks) yield { type: "text-delta", delta: chunk };
    yield {
      type: "finish",
      reason: { kind: options.finishKind ?? "stop" },
      ...(options.usage ? { usage: options.usage } : {}),
    };
  })());
}

function eventsOf(broker: CompanionTurnStreamBroker, attemptId: string): readonly CompanionStoredStreamEvent[] {
  return broker.readSince(attemptId, 0, { max: 1_000 }).events;
}

function deltaText(events: readonly CompanionStoredStreamEvent[]): string {
  return events.filter((event) => event.type === "text-delta").map((event) => event.delta).join("");
}

function streamErrorCode(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CompanionStreamError);
    return (error as CompanionStreamError).code;
  }
  throw new Error("expected CompanionStreamError");
}

const EVIDENCE_QUESTION = "之前记的潮汐航标是什么";
const EVIDENCE_RECORD = "潮汐航标在东岸，之前确认过。";

describe("Companion stream wiring — opt-in and successful turn", () => {
  it("W01: without stream (or stream without attemptStore) no session is opened and behavior is unchanged", async () => {
    const h = openHarness();
    const ignoredBroker = new CompanionTurnStreamBroker();
    const legacyFake = rawLlm(JSON.stringify({ text: "旧路径答复。" }));
    const home = homeWith(h, legacyFake.llm); // no stream option at all
    const first = await home.ask({ requestId: "nostream-1", text: "问题" }, SIGNAL);
    expect(first.assistant.text).toBe("旧路径答复。");
    expect(h.attempts.getByRequestId("nostream-1")!.state).toBe("final");
    expect(ignoredBroker.size).toBe(0);

    // stream is supplied but attemptStore is absent: no attempt id → option has no effect.
    const noLedgerBroker = new CompanionTurnStreamBroker();
    const noLedgerFake = rawLlm(JSON.stringify({ text: "无账本答复。" }));
    const noLedgerHome = new HomeService(h.store, {
      engine: {} as never, llm: noLedgerFake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: { selfStore: h.selfStore, tokenBudget: normalBudget(), stream: { broker: noLedgerBroker } },
    });
    const second = await noLedgerHome.ask({ requestId: "nostream-2", text: "第二问" }, SIGNAL);
    expect(second.assistant.text).toBe("无账本答复。");
    expect(noLedgerBroker.size).toBe(0);
    expect(h.attempts.getByRequestId("nostream-2")).toBeNull();
  });

  it("W27: a stream option supplied by resolveContextV2 is honored per turn; its replay adds no events and no model call", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "Resolver 流式答复。" }));
    const seenThreadIds: Array<string | undefined> = [];
    const home = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      resolveContextV2: (threadId) => {
        seenThreadIds.push(threadId);
        return contextOptions(h, { stream: { broker } });
      },
    });
    const turn = await home.ask({ requestId: "resolver-stream-1", text: "问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("Resolver 流式答复。");
    const attempt = h.attempts.getByRequestId("resolver-stream-1")!;
    expect(attempt.state).toBe("final");
    const events = eventsOf(broker, attempt.id);
    expect(events[0]).toEqual({ seq: 1, type: "started" });
    expect(deltaText(events)).toBe("Resolver 流式答复。");
    expect(events.at(-1)).toMatchObject({
      type: "final", assistantMessageId: turn.assistant.id, threadId: turn.thread.id,
    });
    const replay = await home.ask({ requestId: "resolver-stream-1", text: "问题" }, SIGNAL);
    expect(replay.assistant.id).toBe(turn.assistant.id);
    expect(fake.calls).toHaveLength(1);
    expect(eventsOf(broker, attempt.id)).toEqual(events);
    expect(seenThreadIds).toEqual([undefined, turn.thread.id]);
  });

  it("W28: inquireCompanion called directly opens the session after begin, appends started + visible deltas, and leaves attempt sent / stream open (no fabricated final before commit)", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = chunkLlm(["{\"text\":\"直连", "答复\"}"]);
    const profile = h.store.profile();
    const input: CompanionInquiry = {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      modelRef: profile.modelRef, allowContext: profile.allowContext,
      identity: { id: profile.id, createdAt: profile.createdAt },
      history: [], includeLocalHistory: false,
      currentRecord: () => null, records: [], text: "直连问题", signal: SIGNAL,
      contextV2: contextOptions(h, {
        attemptRequest: { requestId: "direct-1", threadId: "ct_direct_thread" },
        stream: { broker },
      }),
    };
    const reply = await inquireCompanion(input);
    expect(reply.text).toBe("直连答复");
    const attempt = h.attempts.getByRequestId("direct-1")!;
    expect(attempt.state).toBe("sent"); // the inquiry never commits/finalizes a turn on its own
    expect(attempt.threadId).toBe("ct_direct_thread");
    const events = eventsOf(broker, attempt.id);
    expect(events[0]).toEqual({ seq: 1, type: "started" });
    expect(deltaText(events)).toBe("直连答复");
    expect(events.some((event) => event.type === "final")).toBe(false);
    expect(broker.info(attempt.id)!.state).toBe("open");
    broker.close(attempt.id);
  });

  it("W02: success appends started + incremental visible text + one final with ids/metadata; no control JSON, proposal, thinking or tool args leak", async () => {
    const h = openHarness();
    h.store.saveRecord({ kind: "memory", text: EVIDENCE_RECORD });
    const broker = new CompanionTurnStreamBroker();
    const usage = { inputTokens: 121, outputTokens: 17, cacheReadTokens: 4 };
    const raw = JSON.stringify({
      thinking: "SECRET-THINKING",
      text: "潮汐航标在东岸 [1]。",
      proposal: { kind: "memory", text: "待确认建议-NESTED" },
      answer: "ALTERNATE-SECRET",
      lookup: "不执行-LOOKUP",
      tool_calls: [{ name: "x", arguments: "TOOL-ARGS-SECRET" }],
    });
    const fake = chunkLlm([raw.slice(0, 60), raw.slice(60, 160), raw.slice(160)], { usage });
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "ok-1", text: EVIDENCE_QUESTION }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(turn.assistant.text).toBe("潮汐航标在东岸 [1]。");
    expect(turn.assistant.sources).toHaveLength(1);
    expect(turn.assistant.proposal).toEqual({ kind: "memory", text: "待确认建议-NESTED" });

    const attempt = h.attempts.getByRequestId("ok-1")!;
    expect(attempt.state).toBe("final");
    expect(attempt.threadId).toBe(turn.thread.id);
    expect(attempt.assistantMessageId).toBe(turn.assistant.id);
    expect(attempt.turnId).toBe(turn.user.id);
    expect(h.store.threads().map((thread) => thread.id)).toContain(turn.thread.id);
    const events = eventsOf(broker, attempt.id);
    expect(events[0]).toEqual({ seq: 1, type: "started" });
    expect(events.map((event) => event.type).filter((type) => type === "final")).toHaveLength(1);
    const last = events.at(-1)!;
    expect(last.type).toBe("final");
    expect(last.seq).toBe(broker.info(attempt.id)!.lastSeq);
    expect(broker.info(attempt.id)!.state).toBe("terminal");
    expect(broker.info(attempt.id)!.terminal).toEqual({ type: "final", seq: last.seq, finishKind: "stop" });
    expect(deltaText(events)).toBe(turn.assistant.text);
    expect(events.filter((event) => event.type === "text-delta").length).toBeGreaterThan(0);

    const serialized = JSON.stringify(events);
    for (const forbidden of ["SECRET-THINKING", "ALTERNATE-SECRET", "不执行-LOOKUP", "TOOL-ARGS-SECRET"]) {
      expect(serialized).not.toContain(forbidden);
    }
    for (const event of events) {
      if (event.type === "text-delta") {
        expect(event.delta).not.toContain("待确认建议-NESTED");
        expect(event.delta).not.toContain("{");
        expect(event.delta).not.toContain("}");
        expect(event.delta).not.toContain("\"text\"");
      }
    }
    if (last.type !== "final") throw new Error("expected final");
    expect(last.threadId).toBe(turn.thread.id);
    expect(last.assistantMessageId).toBe(turn.assistant.id);
    expect(last.turnId).toBe(turn.user.id);
    expect(last.finishKind).toBe("stop");
    expect(last.sources).toEqual(turn.assistant.sources);
    expect(last.proposals).toEqual([{ kind: "memory", text: "待确认建议-NESTED" }]);
    expect(last.actionCapabilities).toEqual([]);
    expect(last.usage).toEqual(usage);
  });

  it("W31: a streamed follow-up on an existing thread carries that same persisted threadId; no fresh thread is minted", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = scriptedLlm((_args, index) => (async function* () {
      yield { type: "text-delta", delta: JSON.stringify({ text: index === 0 ? "首轮答复。" : "续轮答复。" }) };
      yield { type: "finish", reason: { kind: "stop" } };
    })());
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const first = await home.ask({ requestId: "existing-thread-1", text: "首轮问题" }, SIGNAL);
    expect(first.thread.id).toMatch(/^ct_/);
    const firstAttempt = h.attempts.getByRequestId("existing-thread-1")!;
    const firstFinal = eventsOf(broker, firstAttempt.id).at(-1)!;
    expect(firstFinal).toMatchObject({ type: "final", threadId: first.thread.id, turnId: first.user.id });

    const second = await home.ask({
      requestId: "existing-thread-2", text: "续轮问题", threadId: first.thread.id, previousId: first.assistant.id,
    }, SIGNAL);
    expect(second.thread.id).toBe(first.thread.id);
    expect(second.assistant.text).toBe("续轮答复。");
    const secondAttempt = h.attempts.getByRequestId("existing-thread-2")!;
    expect(secondAttempt.state).toBe("final");
    expect(secondAttempt.threadId).toBe(first.thread.id);
    const secondEvents = eventsOf(broker, secondAttempt.id);
    expect(secondEvents.at(-1)).toMatchObject({
      type: "final", threadId: first.thread.id, turnId: second.user.id, assistantMessageId: second.assistant.id,
    });
    // Same real thread row, no duplicate thread minted for the second streamed turn.
    expect(h.store.threads().map((thread) => thread.id)).toEqual([first.thread.id]);
    expect(h.store.messages(first.thread.id).map((message) => message.text)).toEqual([
      "首轮问题", "首轮答复。", "续轮问题", "续轮答复。",
    ]);
    expect(eventsOf(broker, firstAttempt.id).at(-1)).toEqual(firstFinal);
    expect(fake.calls).toHaveLength(2);
  });

  it("W03: a visible delta reaches the broker while the model is still streaming (real incremental, not after full JSON)", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstSeen!: () => void;
    const seen = new Promise<void>((resolve) => { firstSeen = resolve; });
    let calls = 0;
    const llm = {
      async *stream() {
        calls += 1;
        yield { type: "text-delta", delta: "{\"text\":\"增量第一段" };
        firstSeen();
        await gate;
        yield { type: "text-delta", delta: "，增量第二段\"}" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = homeWith(h, llm, { stream: { broker } });
    const pending = home.ask({ requestId: "inc-1", text: "问题" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("inc-1")!;
    const midEvents = eventsOf(broker, attempt.id);
    expect(midEvents.map((event) => event.type)).toEqual(["started", "text-delta"]);
    expect(midEvents[1]).toMatchObject({ seq: 2, type: "text-delta", delta: "增量第一段" });
    expect(broker.info(attempt.id)!.state).toBe("open");
    expect(h.store.threads()).toHaveLength(0); // not committed yet
    release();
    const turn = await pending;
    expect(calls).toBe(1);
    expect(turn.assistant.text).toBe("增量第一段，增量第二段");
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("增量第一段，增量第二段");
    const events = eventsOf(broker, attempt.id);
    expect(events.filter((event) => event.type === "text-delta").length).toBeGreaterThanOrEqual(2);
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id, turnId: turn.user.id,
    });
  });

  it("W04: chunk boundaries inside keys/colons/escapes/Unicode surrogate pairs and literal astral chars reconstruct the final text exactly", async () => {
    const h = openHarness();
    h.store.saveRecord({ kind: "memory", text: EVIDENCE_RECORD });
    const broker = new CompanionTurnStreamBroker();
    const emoji = "😀";
    // Raw JSON is deliberately split across the key, colon, escape sequences, \uXXXX units, a
    // literal surrogate pair and a citation. [9] is out of range for the single evidence source.
    const pieces = [
      "{\"te", "xt\"", ":", "\"第一行\\", "n第二行 \\", "\"引号\\", "\" 反斜杠 \\\\",
      " " + emoji.slice(0, 1), emoji.slice(1) + " \\u4f", "60\\u59", "7d \\uD8", "3D\\u", "DE00 [1] ",
      "末尾[9]\"", "}",
    ];
    const raw = pieces.join("");
    const expected = "第一行\n第二行 \"引号\" 反斜杠 \\ 😀 你好 😀 [1] 末尾";
    // The decoded JSON string still has the out-of-range [9]; the existing v2 reply parser drops it.
    expect(JSON.parse(raw).text).toBe(expected + "[9]");
    const fake = chunkLlm(pieces);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "unicode-1", text: EVIDENCE_QUESTION }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(turn.assistant.text).toBe(expected);
    const attempt = h.attempts.getByRequestId("unicode-1")!;
    const events = eventsOf(broker, attempt.id);
    const deltas = events.filter((event) => event.type === "text-delta");
    expect(deltas.length).toBeGreaterThanOrEqual(8);
    expect(deltas.map((event) => event.delta).join("")).toBe(expected);
    expect(deltaText(events)).toBe(turn.assistant.text);
    for (const event of deltas) {
      expect(event.delta).not.toContain("{");
      expect(event.delta).not.toContain("}");
      expect(event.delta).not.toContain("\\u");
      expect(event.delta).not.toContain("text");
    }
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id, turnId: turn.user.id,
    });
  });

  it("W05: plain-text (non-JSON) output uses the delayed single-delta fallback, not fake incremental", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstSeen!: () => void;
    const seen = new Promise<void>((resolve) => { firstSeen = resolve; });
    const llm = {
      async *stream() {
        yield { type: "text-delta", delta: "  这是纯文本" };
        firstSeen();
        await gate;
        yield { type: "text-delta", delta: "答复。  " };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = homeWith(h, llm, { stream: { broker } });
    const pending = home.ask({ requestId: "plain-1", text: "问题" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("plain-1")!;
    // Buffered fallback: nothing visible is emitted before the full answer is validated.
    expect(eventsOf(broker, attempt.id).map((event) => event.type)).toEqual(["started"]);
    release();
    const turn = await pending;
    expect(turn.assistant.text).toBe("这是纯文本答复。");
    const events = eventsOf(broker, attempt.id);
    const deltas = events.filter((event) => event.type === "text-delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.delta).toBe("这是纯文本答复。");
    expect(events.at(-1)!.type).toBe("final");
  });

  it("W06: fenced JSON also takes the delayed single-delta fallback and never leaks the fence/wrapper", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = chunkLlm(["```json\n", "{\"text\":\"围", "栏答复\"}\n", "```"]);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "fence-1", text: "问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("围栏答复");
    const attempt = h.attempts.getByRequestId("fence-1")!;
    const events = eventsOf(broker, attempt.id);
    const deltas = events.filter((event) => event.type === "text-delta");
    expect(deltas).toHaveLength(1);
    expect(deltas[0]!.delta).toBe("围栏答复");
    expect(JSON.stringify(events)).not.toContain("```");
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id,
    });
  });
});

describe("Companion stream wiring — invalid output, errors and pre-send failures", () => {
  it("W07: malformed JSON, truncated JSON and lookup-only output never final; broker reports one invalid_output error terminal", async () => {
    const h = openHarness();
    const cases = [
      { requestId: "invalid-broken", raw: "{broken", visible: "" },
      { requestId: "invalid-truncated", raw: "{\"text\":\"截断答复", visible: "截断答复" },
      { requestId: "invalid-lookup", raw: JSON.stringify({ lookup: "再查一次" }), visible: "" },
    ];
    for (const testCase of cases) {
      const broker = new CompanionTurnStreamBroker();
      const fake = chunkLlm([testCase.raw.slice(0, 5), testCase.raw.slice(5)]);
      const home = homeWith(h, fake.llm, { stream: { broker } });
      const error = await home.ask({ requestId: testCase.requestId, text: "问题" }, SIGNAL)
        .then(() => null, (thrown: unknown) => thrown);
      expect(error, testCase.requestId).toBeInstanceOf(CompanionContextV2Error);
      expect((error as CompanionContextV2Error).code, testCase.requestId).toBe("CONTEXT_MODEL_INVALID");
      const attempt = h.attempts.getByRequestId(testCase.requestId)!;
      expect(attempt.state, testCase.requestId).toBe("unknown");
      expect(attempt.errorCode, testCase.requestId).toBe("provider_error");
      expect(attempt.assistantMessageId, testCase.requestId).toBeNull();
      const events = eventsOf(broker, attempt.id);
      expect(events[0], testCase.requestId).toEqual({ seq: 1, type: "started" });
      expect(events.filter((event) => event.type === "final"), testCase.requestId).toHaveLength(0);
      const terminal = events.at(-1)!;
      expect(terminal, testCase.requestId).toMatchObject({
        type: "error", code: "invalid_output", phase: "after-send",
      });
      expect(events.filter((event) => event.type === "error"), testCase.requestId).toHaveLength(1);
      expect(broker.info(attempt.id)!.state, testCase.requestId).toBe("terminal");
      const serialized = JSON.stringify(events);
      expect(serialized, testCase.requestId).not.toContain("lookup");
      // Invalid JSON either emitted no visible delta, or only the genuine top-level text prefix
      // before ending in an error terminal (never the JSON wrapper/key syntax).
      expect(deltaText(events), testCase.requestId).toBe(testCase.visible);
      expect(deltaText(events), testCase.requestId).not.toContain("{");
      expect(deltaText(events), testCase.requestId).not.toContain("{\"");
      // The broker refuses any further terminal after this one.
      expect(streamErrorCode(() => broker.append(attempt.id, {
        type: "final", threadId: "ct_should_not_append", assistantMessageId: "m", turnId: "t", finishKind: "stop",
      })), testCase.requestId).toBe("STREAM_TERMINAL");
    }
    expect(h.store.threads()).toHaveLength(0);
  });

  it("W08: finalize failure leaves the broker OPEN (no final) with attempt sent; same-requestId replay finalizes and appends exactly one final, zero new model calls", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = chunkLlm([JSON.stringify({ text: "已保存待确认。" })]);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const originalFinalize = h.attempts.finalize.bind(h.attempts);
    let failing = true;
    vi.spyOn(h.attempts, "finalize").mockImplementation((id, input) => {
      if (failing) return { ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "injected-finalize-failure" } as never;
      return originalFinalize(id, input);
    });
    const firstError = await home.ask({ requestId: "finalize-fail-1", text: "问题" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(firstError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((firstError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_FINALIZE_FAILED");
    expect(fake.calls).toHaveLength(1);
    const attempt = h.attempts.getByRequestId("finalize-fail-1")!;
    expect(attempt.state).toBe("sent");
    expect(attempt.assistantMessageId).toBeNull();
    expect(broker.info(attempt.id)!.state).toBe("open");
    expect(broker.info(attempt.id)!.terminal).toBeNull();
    const openEvents = eventsOf(broker, attempt.id);
    expect(openEvents.filter((event) => event.type === "final")).toHaveLength(0);
    expect(openEvents.filter((event) => event.type === "error")).toHaveLength(0);
    expect(deltaText(openEvents)).toBe("已保存待确认。");
    const committed = h.store.messages(attempt.threadId);
    expect(committed.map((message) => message.text)).toEqual(["问题", "已保存待确认。"]);

    failing = false;
    const replay = await home.ask({ requestId: "finalize-fail-1", text: "问题" }, SIGNAL);
    expect(fake.calls).toHaveLength(1); // no new model call on reconciliation
    expect(replay.assistant.id).toBe(committed[1]!.id);
    expect(replay.user.id).toBe(committed[0]!.id);
    expect(h.attempts.getByRequestId("finalize-fail-1")!.state).toBe("final");
    const events = eventsOf(broker, attempt.id);
    expect(events.filter((event) => event.type === "final")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: replay.thread.id,
      assistantMessageId: replay.assistant.id, turnId: replay.user.id, finishKind: "stop",
      sources: replay.assistant.sources ?? [],
    });
    expect(replay.thread.id).toBe(attempt.threadId);
    expect(deltaText(events)).toBe(replay.assistant.text);
    expect(broker.info(attempt.id)!.state).toBe("terminal");
    const seqAfterFinal = broker.info(attempt.id)!.lastSeq;

    const again = await home.ask({ requestId: "finalize-fail-1", text: "问题" }, SIGNAL);
    expect(again.assistant.id).toBe(replay.assistant.id);
    expect(fake.calls).toHaveLength(1);
    expect(broker.info(attempt.id)!.lastSeq).toBe(seqAfterFinal);
  });

  it("W32: publishing final is refused when the turn threadId does not match the ledger-bound attempt thread", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = chunkLlm([JSON.stringify({ text: "已落库答复。" })]);
    const home = homeWith(h, fake.llm);
    const turn = await home.ask({ requestId: "thread-mismatch-1", text: "问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("thread-mismatch-1")!;
    expect(attempt.state).toBe("final");
    expect(attempt.threadId).toBe(turn.thread.id);
    broker.open({ attemptId: attempt.id });
    broker.append(attempt.id, { type: "started" });

    // A producer that supplies an otherwise well-formed but different threadId cannot append final.
    const forged = { ...turn, thread: { ...turn.thread, id: "ct_forged_other_thread" } };
    expect(publishCompanionStreamFinalBestEffort(broker, h.attempts, "thread-mismatch-1", forged)).toBe(false);
    expect(broker.info(attempt.id)).toMatchObject({ state: "open", lastSeq: 1 });
    expect(eventsOf(broker, attempt.id).some((event) => event.type === "final")).toBe(false);

    // The real committed turn (the same thread as the ledger binding) is accepted with its true id.
    expect(publishCompanionStreamFinalBestEffort(broker, h.attempts, "thread-mismatch-1", turn)).toBe(true);
    expect(eventsOf(broker, attempt.id).at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id, turnId: turn.user.id,
    });
    broker.close(attempt.id);
  });

  it("W09: commitTurn failure interrupts the attempt and appends error(result_missing, finalizing); never final", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "模型成功但提交失败。" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    vi.spyOn(h.store, "commitTurn").mockImplementationOnce(() => {
      throw new Error("injected-commit-failure");
    });
    const error = await home.ask({ requestId: "commit-fail-1", text: "问题" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect((error as Error).message).toBe("injected-commit-failure");
    expect(fake.calls).toHaveLength(1);
    const attempt = h.attempts.getByRequestId("commit-fail-1")!;
    expect(attempt.state).toBe("interrupted");
    expect(attempt.errorCode).toBe("result_missing");
    expect(attempt.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events.filter((event) => event.type === "final")).toHaveLength(0);
    const terminal = events.at(-1)!;
    expect(terminal).toMatchObject({ type: "error", code: "result_missing", phase: "finalizing" });
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
    expect(broker.info(attempt.id)!.terminal).toEqual({
      type: "error", seq: terminal.seq, code: "result_missing", phase: "finalizing",
    });
    expect(deltaText(events)).toBe("模型成功但提交失败。");
    expect(streamErrorCode(() => broker.append(attempt.id, {
      type: "final", threadId: "ct_should_not_append", assistantMessageId: "m", turnId: "t", finishKind: "stop",
    }))).toBe("STREAM_TERMINAL");
  });

  it("W10: budget failure before any model call cancels the requested attempt and appends error(context_invalid, before-send), no open session", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm, { tokenBudget: TIGHT_BUDGET, stream: { broker } });
    const error = await home.ask({ requestId: "budget-1", text: "预算测试" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(ContextAssemblerError);
    expect((error as ContextAssemblerError).code).toBe("CONTEXT_BUDGET_UNAVAILABLE");
    expect(fake.calls).toHaveLength(0);
    expect(h.store.threads()).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("budget-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.sentAt).toBeNull();
    expect(attempt.errorCode).toBe("requested_expired");
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "error"]);
    expect(events[1]).toMatchObject({ seq: 2, type: "error", code: "context_invalid", phase: "before-send" });
    expect(broker.info(attempt.id)!.state).toBe("terminal");
    expect(broker.info(attempt.id)!.terminal).toEqual({
      type: "error", seq: 2, code: "context_invalid", phase: "before-send",
    });
    expect(deltaText(events)).toBe("");
  });

  it("W11: pre-send model unavailability (bad route) appends error(model_unavailable, before-send) and cancels requested", async () => {
    const h = openHarness();
    h.store.configure({ modelRef: "not-a-provider-model-ref", allowContext: true, quiet: false });
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const error = await home.ask({ requestId: "route-bad-1", text: "问题" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_UNAVAILABLE");
    expect(fake.calls).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("route-bad-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.sentAt).toBeNull();
    expect(attempt.errorCode).toBe("requested_expired");
    const events = eventsOf(broker, attempt.id);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "model_unavailable", phase: "before-send" });
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  it("W12: markSent failure cancels requested and appends error(internal_error, before-send), zero model calls", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    vi.spyOn(h.attempts, "markSent").mockImplementation(
      () => ({ ok: false, code: "ATTEMPT_STORAGE_FAILED", message: "ledger unavailable" }) as never,
    );
    const error = await home.ask({ requestId: "mark-fail-1", text: "问题" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((error as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_NOT_SENT");
    expect(fake.calls).toHaveLength(0);
    const attempt = h.attempts.getByRequestId("mark-fail-1")!;
    expect(attempt.state).toBe("cancelled");
    expect(attempt.errorCode).toBe("requested_expired");
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "error"]);
    expect(events[1]).toMatchObject({ type: "error", code: "internal_error", phase: "before-send" });
  });
});

describe("Companion stream wiring — post-send failures and cancellation", () => {
  it("W13: provider exception after sent records unknown(transport_error), appends one error(transport_error, streaming), leaks no raw provider text, and replay does not re-run", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    let calls = 0;
    const throwing = {
      async *stream() {
        calls += 1;
        throw new Error("private-provider-secret");
      },
    };
    const home = homeWith(h, throwing, { stream: { broker } });
    const error = await home.ask({ requestId: "post-send-1", text: "会失败" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_FAILED");
    expect((error as Error).message).not.toContain("private-provider-secret");
    expect(calls).toBe(1);
    const attempt = h.attempts.getByRequestId("post-send-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("transport_error");
    expect(attempt.sentAt).not.toBeNull();
    expect(attempt.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "error"]);
    expect(events[1]).toMatchObject({ type: "error", code: "transport_error", phase: "streaming" });
    expect(JSON.stringify(events)).not.toContain("private-provider-secret");
    expect(events.at(-1)!.seq).toBe(broker.info(attempt.id)!.lastSeq);
    expect(streamErrorCode(() => broker.append(attempt.id, { type: "cancelled", reasonCode: "owner_cancelled" })))
      .toBe("STREAM_TERMINAL");

    const replayError = await home.ask({ requestId: "post-send-1", text: "会失败" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(replayError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((replayError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_UNKNOWN");
    expect(calls).toBe(1);
    expect(eventsOf(broker, attempt.id)).toEqual(events);
  });

  it("W14: a provider error chunk after sent yields unknown(provider_error) and error(provider_error, streaming); raw error message is never in events", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = scriptedLlm(() => (async function* () {
      yield { type: "text-delta", delta: "{\"text\":\"" };
      yield { type: "error", error: { message: "sk-RAW-PROVIDER-SECRET", code: "E_X" } };
    })());
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const error = await home.ask({ requestId: "stream-error-1", text: "问题" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as Error).message).not.toContain("sk-RAW-PROVIDER-SECRET");
    const attempt = h.attempts.getByRequestId("stream-error-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("provider_error");
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "error"]);
    expect(events[1]).toMatchObject({ type: "error", code: "provider_error", phase: "streaming" });
    expect(JSON.stringify(events)).not.toContain("sk-RAW-PROVIDER-SECRET");
    expect(JSON.stringify(events)).not.toContain("{\"text\"");
  });

  it("W15: caller abort during the model call keeps unknown(owner_cancelled) and appends one cancelled(owner_cancelled) terminal, no assistant commit", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const abort = new AbortController();
    let calls = 0;
    const aborting = {
      async *stream() {
        calls += 1;
        abort.abort(new Error("owner-stopped"));
        yield { type: "finish", reason: { kind: "aborted" } };
      },
    };
    const home = homeWith(h, aborting, { stream: { broker } });
    const error = await home.ask({ requestId: "abort-1", text: "中止问题" }, abort.signal)
      .then(() => null, (thrown: unknown) => thrown);
    expect((error as Error).message).toContain("owner-stopped");
    expect(calls).toBe(1);
    const attempt = h.attempts.getByRequestId("abort-1")!;
    expect(attempt.state).toBe("unknown");
    expect(attempt.errorCode).toBe("owner_cancelled");
    expect(attempt.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events[0]).toEqual({ seq: 1, type: "started" });
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
    expect(events.filter((event) => event.type === "cancelled")).toHaveLength(1);
    expect(events.filter((event) => event.type === "final")).toHaveLength(0);
    expect(broker.info(attempt.id)!.terminal?.type).toBe("cancelled");
  });

  it("W16: cancellationRegistry.cancel during the stream stops streamLlmText, rejects CONTEXT_MODEL_CANCELLED, appends cancelled once, marks attempt unknown(owner_cancelled), cleans registry, is repeat-idempotent", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const registry = new CompanionTurnCancellationRegistry();
    let calls = 0;
    let releaseAbort!: () => void;
    const streamAborted = new Promise<void>((resolve) => { releaseAbort = resolve; });
    let entered!: () => void;
    const seen = new Promise<void>((resolve) => { entered = resolve; });
    let finished!: () => void;
    const generatorDone = new Promise<void>((resolve) => { finished = resolve; });
    const llm = {
      async *stream(args: any) {
        calls += 1;
        try {
          yield { type: "text-delta", delta: "{\"text\":\"取消前" };
          entered();
          await new Promise<void>((resolve) => {
            if (args.signal.aborted) resolve();
            else args.signal.addEventListener("abort", () => resolve(), { once: true });
          });
          releaseAbort();
          // A late chunk from the aborted provider must not become another visible delta.
          yield { type: "text-delta", delta: "不应出现\"}" };
          yield { type: "finish", reason: { kind: "stop" } };
        } finally {
          finished();
        }
      },
    };
    const home = homeWith(h, llm, { stream: { broker, cancellation: registry } });
    const pending = home.ask({ requestId: "cancel-stream-1", text: "取消问题" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("cancel-stream-1")!;
    expect(eventsOf(broker, attempt.id).map((event) => event.type)).toEqual(["started", "text-delta"]);
    const first = registry.cancel(attempt.id, "owner_cancelled");
    const repeat = registry.cancel(attempt.id, "provider_timeout");
    expect(first).toMatchObject({ cancelled: true, alreadyCancelled: false, reasonCode: "owner_cancelled" });
    expect(repeat).toMatchObject({ cancelled: false, alreadyCancelled: true, reasonCode: "owner_cancelled" });
    const error = await pending.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_CANCELLED");
    await streamAborted;
    await generatorDone;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(calls).toBe(1);
    const after = h.attempts.getByRequestId("cancel-stream-1")!;
    expect(after.state).toBe("unknown"); // existing ledger rule: cancelled after sent => unknown(owner_cancelled)
    expect(after.errorCode).toBe("owner_cancelled");
    expect(after.assistantMessageId).toBeNull();
    expect(after.turnId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "text-delta", "cancelled"]);
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
    expect(deltaText(events)).toBe("取消前");
    expect(deltaText(events)).not.toContain("不应出现");
    expect(JSON.stringify(events)).not.toContain("不应出现");
    expect(registry.size).toBe(0); // finally unregister removed the entry
    expect(() => registry.cancel(attempt.id)).toThrowError(/取消/);
  });

  it("W17: cancellationRegistry.cancel before sent (during catalog check) cancels requested(owner_cancelled), appends cancelled, calls no model, and replay conflicts without re-running", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const registry = new CompanionTurnCancellationRegistry();
    let streamCalls = 0;
    let entered!: () => void;
    const seen = new Promise<void>((resolve) => { entered = resolve; });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const llm = {
      async isModelInCatalog() {
        entered();
        await gate;
        return true;
      },
      async *stream() {
        streamCalls += 1;
        yield { type: "text-delta", delta: "{\"text\":\"不应调用\"}" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = homeWith(h, llm, { stream: { broker, cancellation: registry } });
    const pending = home.ask({ requestId: "cancel-pre-1", text: "预检取消" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("cancel-pre-1")!;
    expect(registry.cancel(attempt.id, "owner_cancelled").cancelled).toBe(true);
    release();
    const error = await pending.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_CANCELLED");
    expect(streamCalls).toBe(0);
    const after = h.attempts.getByRequestId("cancel-pre-1")!;
    expect(after.state).toBe("cancelled"); // never sent → cancelled(owner_cancelled)
    expect(after.sentAt).toBeNull();
    expect(after.errorCode).toBe("owner_cancelled");
    expect(after.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events.map((event) => event.type)).toEqual(["started", "cancelled"]);
    expect(events[1]).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
    expect(registry.size).toBe(0);

    const replayError = await home.ask({ requestId: "cancel-pre-1", text: "预检取消" }, SIGNAL)
      .then(() => null, (thrown: unknown) => thrown);
    expect(replayError).toBeInstanceOf(CompanionAttemptRuntimeError);
    expect((replayError as CompanionAttemptRuntimeError).code).toBe("ATTEMPT_CONFLICT");
    expect(streamCalls).toBe(0);
    expect(eventsOf(broker, attempt.id)).toEqual(events);
  });

  it("W18: an already-aborted caller signal creates neither an attempt nor a broker session", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "不应出现" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const controller = new AbortController();
    controller.abort(new Error("already-aborted-reason"));
    const error = await home.ask({ requestId: "preabort-1", text: "问题" }, controller.signal)
      .then(() => null, (thrown: unknown) => thrown);
    expect((error as Error).message).toContain("already-aborted-reason");
    expect(fake.calls).toHaveLength(0);
    expect(h.attempts.getByRequestId("preabort-1")).toBeNull();
    expect(broker.size).toBe(0);
  });
});

describe("Companion stream wiring — isolation, reconnect and TTL", () => {
  it("W19: two concurrent attempts get separate ordered sessions, no cross-talk, each final linked to its own turn", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const gates: Record<string, () => void> = {};
    const gateA = new Promise<void>((resolve) => { gates.a = resolve; });
    const gateB = new Promise<void>((resolve) => { gates.b = resolve; });
    const llmFor = (label: string, gate: Promise<void>) => {
      let mark!: () => void;
      const seenP = new Promise<void>((resolve) => { mark = resolve; });
      return {
        async *stream() {
          yield { type: "text-delta", delta: `{"text":"${label}` };
          mark();
          await gate;
          yield { type: "text-delta", delta: "答复\"}" };
          yield { type: "finish", reason: { kind: "stop" } };
        },
        _seen: seenP,
      };
    };
    const llmA = llmFor("甲", gateA);
    const llmB = llmFor("乙", gateB);
    const homeA = homeWith(h, llmA, { stream: { broker } });
    const homeB = homeWith(h, llmB, { stream: { broker } });
    const pendingA = homeA.ask({ requestId: "iso-a", text: "甲问题" }, SIGNAL);
    const pendingB = homeB.ask({ requestId: "iso-b", text: "乙问题" }, SIGNAL);
    await Promise.all([llmA._seen, llmB._seen]);
    const attemptA = h.attempts.getByRequestId("iso-a")!;
    const attemptB = h.attempts.getByRequestId("iso-b")!;
    expect(attemptA.id).not.toBe(attemptB.id);
    expect(deltaText(eventsOf(broker, attemptA.id))).toBe("甲");
    expect(deltaText(eventsOf(broker, attemptB.id))).toBe("乙");
    gates.b!();
    const turnB = await pendingB;
    gates.a!();
    const turnA = await pendingA;
    expect(turnA.assistant.text).toBe("甲答复");
    expect(turnB.assistant.text).toBe("乙答复");

    const eventsA = eventsOf(broker, attemptA.id);
    const eventsB = eventsOf(broker, attemptB.id);
    expect(deltaText(eventsA)).toBe("甲答复");
    expect(deltaText(eventsB)).toBe("乙答复");
    expect(JSON.stringify(eventsA)).not.toContain("乙");
    expect(JSON.stringify(eventsB)).not.toContain("甲");
    expect(eventsA.at(-1)).toMatchObject({
      type: "final", threadId: turnA.thread.id, assistantMessageId: turnA.assistant.id, turnId: turnA.user.id,
    });
    expect(eventsB.at(-1)).toMatchObject({
      type: "final", threadId: turnB.thread.id, assistantMessageId: turnB.assistant.id, turnId: turnB.user.id,
    });
    expect(turnA.thread.id).not.toBe(turnB.thread.id);
    expect(eventsA[0]).toEqual({ seq: 1, type: "started" });
    expect(eventsB[0]).toEqual({ seq: 1, type: "started" });
    expect(h.attempts.getByRequestId("iso-a")!.state).toBe("final");
    expect(h.attempts.getByRequestId("iso-b")!.state).toBe("final");
  });

  it("W20: eventTtlMs is forwarded; after TTL readSince throws STREAM_EXPIRED, the stored turn stays authoritative and replay does not re-run the model", async () => {
    const h = openHarness();
    let now = 10_000;
    const broker = new CompanionTurnStreamBroker({ now: () => now });
    const fake = rawLlm(JSON.stringify({ text: "有时效答复。" }));
    const home = homeWith(h, fake.llm, { stream: { broker, eventTtlMs: 100 } });
    const turn = await home.ask({ requestId: "ttl-1", text: "问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("ttl-1")!;
    expect(broker.info(attempt.id)!.ttlMs).toBe(100);
    expect(deltaText(eventsOf(broker, attempt.id))).toBe("有时效答复。");
    now += 99;
    expect(broker.readSince(attempt.id, 0).terminal?.type).toBe("final");
    now += 1; // expiresAt reached
    expect(streamErrorCode(() => broker.readSince(attempt.id, 0))).toBe("STREAM_EXPIRED");
    expect(broker.info(attempt.id)!.state).toBe("expired");
    const replay = await home.ask({ requestId: "ttl-1", text: "问题" }, SIGNAL);
    expect(fake.calls).toHaveLength(1);
    expect(replay.assistant.id).toBe(turn.assistant.id);
    expect(h.store.replayTurn({ requestId: "ttl-1", text: "问题" })?.assistant.text).toBe("有时效答复。");
    // The replay branch never recreates a session; the expired tombstone is still there until an
    // opportunistic sweep (no timer) removes it.
    expect(broker.info(attempt.id)!.state).toBe("expired");
    expect(streamErrorCode(() => broker.readSince(attempt.id, 0))).toBe("STREAM_EXPIRED");
    expect(broker.sweep()).toEqual([attempt.id]);
    expect(broker.info(attempt.id)).toBeNull();
    expect(streamErrorCode(() => broker.readSince(attempt.id, 0))).toBe("STREAM_NOT_FOUND");
    expect(broker.size).toBe(0);
  });

  it("W21: reconnect readSince(afterSeq) replays without calling the model, paginates, and terminal replay adds no events", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = chunkLlm(["{\"text\":\"", "重连", "答复", "\"}"]);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "reconnect-1", text: "问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("reconnect-1")!;
    const all = eventsOf(broker, attempt.id);
    expect(all[0]).toEqual({ seq: 1, type: "started" });
    const afterOne = broker.readSince(attempt.id, 1);
    expect(afterOne.events[0]).toMatchObject({ seq: 2, type: "text-delta" });
    expect(afterOne.nextSeq).toBe(all.at(-1)!.seq);
    expect(afterOne.terminal?.type).toBe("final");
    const lastEvent = all.at(-1)!;
    expect(lastEvent).toMatchObject({ type: "final", threadId: turn.thread.id });
    const page = broker.readSince(attempt.id, 1, { max: 1 });
    expect(page.events).toHaveLength(1);
    expect(page.nextSeq).toBe(2);
    const tail = broker.readSince(attempt.id, all.at(-1)!.seq);
    expect(tail.events).toEqual([]);
    expect(tail.nextSeq).toBe(all.at(-1)!.seq);
    expect(tail.terminal?.type).toBe("final");
    // Resuming with the cursor just before the terminal replays the final still carrying the real threadId.
    const finalOnly = broker.readSince(attempt.id, all.at(-1)!.seq - 1);
    expect(finalOnly.events).toHaveLength(1);
    expect(finalOnly.events[0]).toMatchObject({
      seq: all.at(-1)!.seq, type: "final", threadId: turn.thread.id, turnId: turn.user.id,
    });
    expect(fake.calls).toHaveLength(1);

    const seqBefore = broker.info(attempt.id)!.lastSeq;
    const replay = await home.ask({ requestId: "reconnect-1", text: "问题" }, SIGNAL);
    expect(replay.assistant.id).toBe(turn.assistant.id);
    expect(fake.calls).toHaveLength(1);
    expect(broker.info(attempt.id)!.lastSeq).toBe(seqBefore);
    expect(eventsOf(broker, attempt.id)).toEqual(all);
  });

  it("W22: replay with a fresh broker returns the stored turn without recreating a session or fabricating deltas (STREAM_NOT_FOUND)", async () => {
    const h = openHarness();
    const broker1 = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "旧会话答复。" }));
    const home1 = homeWith(h, fake.llm, { stream: { broker: broker1 } });
    const turn = await home1.ask({ requestId: "fresh-1", text: "问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("fresh-1")!;
    expect(broker1.size).toBe(1);

    const broker2 = new CompanionTurnStreamBroker();
    const home2 = homeWith(h, fake.llm, { stream: { broker: broker2 } });
    const replay = await home2.ask({ requestId: "fresh-1", text: "问题" }, SIGNAL);
    expect(replay.assistant.id).toBe(turn.assistant.id);
    expect(fake.calls).toHaveLength(1);
    expect(broker2.size).toBe(0);
    expect(streamErrorCode(() => broker2.readSince(attempt.id, 0))).toBe("STREAM_NOT_FOUND");
    expect(h.store.replayTurn({ requestId: "fresh-1", text: "问题" })?.assistant.text).toBe("旧会话答复。");
    // The original broker's buffer is untouched by the replay.
    expect(deltaText(eventsOf(broker1, attempt.id))).toBe("旧会话答复。");
  });
});

describe("Companion stream wiring — broker failure isolation", () => {
  it("W23: a text-delta append failure loses stream pieces but never breaks the committed reply or final link", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const originalAppend = broker.append.bind(broker);
    let dropped = 0;
    vi.spyOn(broker, "append").mockImplementation((attemptId, event) => {
      if (event.type === "text-delta" && dropped === 0) {
        dropped += 1;
        throw new CompanionStreamError("STREAM_INVALID_EVENT");
      }
      return originalAppend(attemptId, event);
    });
    const fake = chunkLlm(["{\"text\":\"AB", "CD\"}"]);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "broker-delta-fail-1", text: "问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("ABCD");
    expect(h.store.messages(turn.thread.id).map((message) => message.text)).toEqual(["问题", "ABCD"]);
    const attempt = h.attempts.getByRequestId("broker-delta-fail-1")!;
    expect(attempt.state).toBe("final");
    expect(attempt.assistantMessageId).toBe(turn.assistant.id);
    const events = eventsOf(broker, attempt.id);
    // Streaming stopped after the failed append (observation loss only), yet the final was recorded.
    expect(events.map((event) => event.type)).toEqual(["started", "final"]);
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id, turnId: turn.user.id,
    });
    expect(dropped).toBe(1);
  });

  it("W24: a final append failure never turns the committed turn into an error; the session is closed, not left open, and replay adds no fake final", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const originalAppend = broker.append.bind(broker);
    vi.spyOn(broker, "append").mockImplementation((attemptId, event) => {
      if (event.type === "final") throw new Error("injected-broker-final-failure");
      return originalAppend(attemptId, event);
    });
    const fake = chunkLlm([JSON.stringify({ text: "核心成功。" })]);
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "broker-final-fail-1", text: "问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("核心成功。");
    const attempt = h.attempts.getByRequestId("broker-final-fail-1")!;
    expect(attempt.state).toBe("final");
    expect(attempt.assistantMessageId).toBe(turn.assistant.id);
    expect(attempt.turnId).toBe(turn.user.id);
    // Helper closed the session after the failed terminal append; HomeService's finally sweep
    // then removed the expired tombstone: no open session leak, and no readable partial stream.
    expect(broker.info(attempt.id)).toBeNull();
    expect(streamErrorCode(() => broker.readSince(attempt.id, 0))).toBe("STREAM_NOT_FOUND");
    expect(broker.size).toBe(0);
    const eventsBefore = JSON.stringify(broker);
    const replay = await home.ask({ requestId: "broker-final-fail-1", text: "问题" }, SIGNAL);
    expect(replay.assistant.id).toBe(turn.assistant.id);
    expect(fake.calls).toHaveLength(1);
    expect(JSON.stringify(broker)).toBe(eventsBefore); // no session recreated / no fabricated final
  });

  it("W29: a caller abort that races commit leaves interrupted(client_disconnected) in the ledger and error(client_disconnected, finalizing) on the stream, never final", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    const fake = rawLlm(JSON.stringify({ text: "返回后提交失败。" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const controller = new AbortController();
    vi.spyOn(h.store, "commitTurn").mockImplementationOnce(() => {
      controller.abort(new Error("caller-left"));
      throw new Error("commit-after-disconnect");
    });
    const error = await home.ask({ requestId: "commit-abort-1", text: "问题" }, controller.signal)
      .then(() => null, (thrown: unknown) => thrown);
    expect((error as Error).message).toBe("commit-after-disconnect");
    const attempt = h.attempts.getByRequestId("commit-abort-1")!;
    expect(attempt.state).toBe("interrupted");
    expect(attempt.errorCode).toBe("client_disconnected");
    expect(attempt.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(broker, attempt.id);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "client_disconnected", phase: "finalizing" });
    expect(events.filter((event) => event.type === "final")).toHaveLength(0);
    expect(events.filter((event) => event.type === "error")).toHaveLength(1);
  });

  it("W25: broker open failure (capacity) disables stream observation without affecting the core turn or attempt", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker({ maxSessions: 1 });
    broker.open({ attemptId: "dummy_held_slot" });
    const fake = rawLlm(JSON.stringify({ text: "容量已满仍成功。" }));
    const home = homeWith(h, fake.llm, { stream: { broker } });
    const turn = await home.ask({ requestId: "capacity-1", text: "问题" }, SIGNAL);
    expect(turn.assistant.text).toBe("容量已满仍成功。");
    const attempt = h.attempts.getByRequestId("capacity-1")!;
    expect(attempt.state).toBe("final");
    expect(attempt.assistantMessageId).toBe(turn.assistant.id);
    expect(broker.size).toBe(1);
    expect(broker.info(attempt.id)).toBeNull();
    expect(streamErrorCode(() => broker.readSince(attempt.id, 0))).toBe("STREAM_NOT_FOUND");
    expect(h.store.messages(turn.thread.id).map((message) => message.text)).toEqual(["问题", "容量已满仍成功。"]);
  });

  it("W26: a throwing subscriber is dropped with STREAM_LISTENER_FAILED and never affects the producer or the committed turn", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstSeen!: () => void;
    const seen = new Promise<void>((resolve) => { firstSeen = resolve; });
    let calls = 0;
    const llm = {
      async *stream() {
        calls += 1;
        yield { type: "text-delta", delta: "{\"text\":\"订阅" };
        firstSeen();
        await gate;
        yield { type: "text-delta", delta: "隔离\"}" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = homeWith(h, llm, { stream: { broker } });
    const pending = home.ask({ requestId: "sub-1", text: "问题" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("sub-1")!;
    let observedError: string | null = null;
    const unsubscribe = broker.subscribe(attempt.id, 0, () => {
      throw new Error("bad-consumer");
    }, { onError: (error) => { observedError = error.code; } });
    expect(observedError).toBe("STREAM_LISTENER_FAILED");
    release();
    const turn = await pending;
    unsubscribe();
    expect(calls).toBe(1);
    expect(turn.assistant.text).toBe("订阅隔离");
    expect(h.attempts.getByRequestId("sub-1")!.state).toBe("final");
    const events = eventsOf(broker, attempt.id);
    expect(deltaText(events)).toBe("订阅隔离");
    expect(events.at(-1)).toMatchObject({
      type: "final", threadId: turn.thread.id, assistantMessageId: turn.assistant.id, turnId: turn.user.id,
    });
  });

  it("W30: a slow subscriber whose cursor falls behind the bounded ring is dropped with STREAM_SLOW_CONSUMER; the producer and committed turn stay intact", async () => {
    const h = openHarness();
    const broker = new CompanionTurnStreamBroker();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let firstSeen!: () => void;
    const seen = new Promise<void>((resolve) => { firstSeen = resolve; });
    let calls = 0;
    const llm = {
      async *stream() {
        calls += 1;
        yield { type: "text-delta", delta: "{\"text\":\"慢" };
        firstSeen();
        await gate;
        yield { type: "text-delta", delta: "消费者\"}" };
        yield { type: "finish", reason: { kind: "stop" } };
      },
    };
    const home = homeWith(h, llm, { stream: { broker } });
    const pending = home.ask({ requestId: "slow-1", text: "问题" }, SIGNAL);
    await seen;
    const attempt = h.attempts.getByRequestId("slow-1")!;
    let observedError: string | null = null;
    const unsubscribe = broker.subscribe(attempt.id, 0, (event) => {
      if (event.type === "started") {
        // Re-entrant flood while this subscriber is draining overflows the ring under its cursor.
        for (let i = 0; i < 2_100; i += 1) {
          broker.append(attempt.id, { type: "tool-status", name: "flood", status: "running" });
        }
      }
    }, { onError: (error) => { observedError = error.code; } });
    expect(observedError).toBe("STREAM_SLOW_CONSUMER");
    unsubscribe();
    release();
    const turn = await pending;
    expect(calls).toBe(1);
    expect(turn.assistant.text).toBe("慢消费者");
    expect(h.attempts.getByRequestId("slow-1")!.state).toBe("final");
    const info = broker.info(attempt.id)!;
    expect(info.state).toBe("terminal");
    expect(info.terminal?.type).toBe("final");
    expect(info.evictedThroughSeq).toBeGreaterThan(1);
    // Old deltas may have been evicted (bounded ring); nothing was fabricated; the authoritative
    // committed turn is complete and survives the dropped live subscription.
    expect(h.store.replayTurn({ requestId: "slow-1", text: "问题" })?.assistant.text).toBe("慢消费者");
  });
});

describe("CompanionVisibleTextProjector — pure protocol edge cases", () => {
  it("P1: incrementally extracts only the top-level text, skipping nested text fields, and complete reports unchanged", () => {
    const deltas: string[] = [];
    const projector = createCompanionVisibleTextProjector({
      sourceCount: 2,
      emit: (delta) => { deltas.push(delta); },
    });
    const raw = JSON.stringify({
      proposal: { kind: "memory", text: "NESTED-NOT-VISIBLE" },
      text: " 顶层 [1] 文本 [7] 结束 ",
      other: { text: "ANOTHER-NESTED" },
    });
    for (const ch of raw) projector.push(ch);
    expect(projector.incremental).toBe(true);
    expect(deltas.join("")).toBe("顶层 [1] 文本  结束");
    expect(deltas.join("")).not.toContain("NESTED");
    expect(projector.complete("顶层 [1] 文本  结束")).toBe("unchanged");
    expect(projector.emitted).toBe("顶层 [1] 文本  结束");
  });

  it("P2: duplicated top-level text keys report mismatch instead of silently showing the wrong (first) value", () => {
    const deltas: string[] = [];
    const projector = createCompanionVisibleTextProjector({ sourceCount: 0, emit: (delta) => { deltas.push(delta); } });
    projector.push("{\"text\":\"first\",\"text\":\"second\"}");
    expect(deltas.join("")).toBe("first");
    expect(projector.complete("second")).toBe("mismatch");
  });

  it("P3: a lone surrogate escape aborts incremental emission safely; an emit failure is reported without throwing", () => {
    const deltas: string[] = [];
    const projector = createCompanionVisibleTextProjector({ sourceCount: 0, emit: (delta) => { deltas.push(delta); } });
    projector.push("{\"text\":\"ok\\uD83Dx\"}");
    expect(deltas.join("")).toBe("ok");
    expect(deltas.join("").isWellFormed()).toBe(true);
    // The caller only calls complete() with an already validated final text; a prefix is reconciled.
    expect(projector.complete("okx")).toBe("incremental");
    expect(projector.emitted).toBe("okx");

    let calls = 0;
    const failing = createCompanionVisibleTextProjector({
      sourceCount: 0,
      emit: () => {
        calls += 1;
        throw new Error("broker-down");
      },
    });
    failing.push("{\"text\":\"hello world\"}");
    expect(failing.emitFailed).toBe(true);
    expect(failing.complete("hello world")).toBe("emit-failed");
    expect(calls).toBe(1);
    expect(failing.emitted).toBe("");
  });

  it("P4: citation filtering matches trim-then-replace, including whitespace exposed by a dropped citation and an unmatched '['", () => {
    const run = (rawText: string, sourceCount: number): string => {
      const deltas: string[] = [];
      const projector = createCompanionVisibleTextProjector({
        sourceCount,
        emit: (delta) => { deltas.push(delta); },
      });
      projector.push(JSON.stringify({ text: rawText }));
      projector.complete(JSON.parse(JSON.stringify({ text: rawText })).text.trim().replace(/\[(\d+)\]/g, (marker: string, n: string) =>
        Number(n) > 0 && Number(n) <= sourceCount ? marker : ""));
      return deltas.join("");
    };
    // "hello [99]".trim() → unchanged; replace → "hello " (trailing space stays).
    expect(run("hello [99]", 1)).toBe("hello ");
    expect(run("  [1] hi [2]  ", 1)).toBe("[1] hi ");
    expect(run("a [x] b [ 1 ] c [", 0)).toBe("a [x] b [ 1 ] c [");
    expect(run("[[1]]", 1)).toBe("[[1]]");
  });
});
