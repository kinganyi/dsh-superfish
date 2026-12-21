import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import { CompanionContextV2Error, type CompanionContextV2Options } from "../src/app/companion-context-adapter.ts";
import { createCharEstimateCounter, type ContextTokenBudget } from "../src/app/companion-context.ts";
import {
  COMPANION_STREAM_LIMITS,
  CompanionStreamError,
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
} from "../src/app/companion-stream-broker.ts";
import {
  COMPANION_ATTEMPT_SAFE_MESSAGES,
  CompanionAttemptRuntimeError,
} from "../src/app/companion-attempt-runtime.ts";
import { CompanionError, type CompanionTurn } from "../src/domain/companion.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { createCompanionV2DesktopStreamCallbacks } from "../src/host/companion-v2-stream-adapter.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER = "owner-wiring-integration";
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
  readonly broker: CompanionTurnStreamBroker;
  readonly cancellation: CompanionTurnCancellationRegistry;
  readonly clock: { now: number };
  readonly contextV2: CompanionContextV2Options;
}

function normalBudget(): ContextTokenBudget {
  return {
    contextWindowSource: "test-owner-declared-window",
    inputWindowTokens: 80_000,
    outputReserveTokens: 8_000,
    safetyMarginTokens: 2_000,
    toolSchemaReserveTokens: 4_000,
    ...createCharEstimateCounter(),
  };
}

function openHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-companion-v2-wiring-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  const attempts = new CompanionAttemptStore(storage.controlDb, { ownerId: OWNER });
  const clock = { now: 1_000_000 };
  const broker = new CompanionTurnStreamBroker({ now: () => clock.now });
  const cancellation = new CompanionTurnCancellationRegistry();
  const contextV2: CompanionContextV2Options = {
    selfStore,
    tokenBudget: normalBudget(),
    attemptStore: attempts,
    stream: { broker, cancellation },
  };
  return { dir, storage, store, selfStore, attempts, broker, cancellation, clock, contextV2 };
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
    contextV2: { ...h.contextV2, ...overrides },
  });
}

function scriptedLlm(script: (args: any, index: number) => AsyncIterable<any> | Iterable<any>) {
  const calls: any[] = [];
  const llm = {
    async *stream(args: any) {
      calls.push(args);
      for await (const chunk of script(args, calls.length - 1)) yield chunk;
    },
  };
  return { llm, calls };
}

function chunkLlm(chunks: readonly string[]) {
  return scriptedLlm(() => (async function* () {
    for (const chunk of chunks) yield { type: "text-delta", delta: chunk };
    yield { type: "finish", reason: { kind: "stop" } };
  })());
}

function gatedLlm(first: string, rest: string, gate: Promise<void>) {
  return scriptedLlm(() => (async function* () {
    yield { type: "text-delta", delta: first };
    await gate;
    yield { type: "text-delta", delta: rest };
    yield { type: "finish", reason: { kind: "stop" } };
  })());
}

function slowAbortLlm() {
  let calls = 0;
  const llm = {
    async *stream(args: any) {
      calls += 1;
      yield { type: "text-delta", delta: '{"text":"取消前' };
      await new Promise<void>((resolve) => {
        if (args.signal.aborted) resolve();
        else args.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      yield { type: "text-delta", delta: '不应出现"}' };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, get calls() { return calls; } };
}

function eventsOf(broker: CompanionTurnStreamBroker, attemptId: string) {
  return broker.readSince(attemptId, 0, { max: 1_000 }).events;
}

function deltaText(events: readonly any[]): string {
  return events.filter((event) => event.type === "text-delta").map((event) => event.delta).join("");
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function thrownBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error("expected function to throw");
}

function countRows(storage: SqliteStorage, table: string): number {
  const row = storage.controlDb.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
  return row.c;
}

describe("HomeService.startStreamingAsk — opt-in streaming ask", () => {
  it("W01: startStreamingAsk is unavailable without both attemptStore and stream; no attempt or session is created", () => {
    const h = openHarness();
    const fake = chunkLlm(['{"text":"旧路径答复"}']);
    const legacy = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
    });
    expect(() => legacy.startStreamingAsk({ requestId: "unavailable-1", text: "旧问题" }, SIGNAL))
      .toThrowError(CompanionError);

    const withoutStream = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: { selfStore: h.selfStore, tokenBudget: normalBudget(), attemptStore: h.attempts },
    });
    expect(() => withoutStream.startStreamingAsk({ requestId: "unavailable-2", text: "问题" }, SIGNAL))
      .toThrowError("流式对话未启用。");

    const withoutAttempt = new HomeService(h.store, {
      engine: {} as never, llm: fake.llm as never, agents: null, agentDefaultModel: null,
      contextV2: { selfStore: h.selfStore, tokenBudget: normalBudget(), stream: { broker: h.broker } },
    });
    expect(() => withoutAttempt.startStreamingAsk({ requestId: "unavailable-3", text: "问题" }, SIGNAL))
      .toThrowError("流式对话未启用。");
    expect(h.broker.size).toBe(0);
    expect(countRows(h.storage, "sf_companion_attempts")).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it("W02: claims attempt+started synchronously, streams live delta before final, then commits DB and final event", async () => {
    const h = openHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = gatedLlm('{"text":"流式第一段', '，第二段"}', gate);
    const home = homeWith(h, fake.llm);
    const beginSpy = vi.spyOn(h.attempts, "begin");

    const handle = home.startStreamingAsk({ requestId: "stream-ok-1", text: "流式测试问题" }, SIGNAL);
    const attempt = h.attempts.getByRequestId("stream-ok-1")!;
    expect(attempt).not.toBeNull();
    expect(handle.attemptId).toBe(attempt.id);
    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(attempt.state).toBe("requested");
    expect(attempt.threadId).toMatch(/^ct_/);
    expect(h.broker.info(attempt.id)).toMatchObject({ state: "open", lastSeq: 1 });
    expect(eventsOf(h.broker, attempt.id)).toEqual([{ seq: 1, type: "started" }]);
    expect(h.store.messages(attempt.threadId)).toHaveLength(0);

    await waitFor(() => eventsOf(h.broker, attempt.id).some((event) => event.type === "text-delta"));
    const mid = eventsOf(h.broker, attempt.id);
    expect(mid[0]).toEqual({ seq: 1, type: "started" });
    expect(mid.some((event) => event.type === "final")).toBe(false);
    expect(deltaText(mid)).toBe("流式第一段");
    expect(h.store.messages(attempt.threadId)).toHaveLength(0);

    release();
    const turn = await handle.done;
    expect(turn.assistant.text).toBe("流式第一段，第二段");
    const after = h.attempts.getByRequestId("stream-ok-1")!;
    expect(after).toMatchObject({
      id: attempt.id,
      state: "final",
      errorCode: null,
      threadId: turn.thread.id,
      assistantMessageId: turn.assistant.id,
      turnId: turn.user.id,
    });
    expect(after.sentAt).not.toBeNull();
    const messages = h.store.messages(turn.thread.id);
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "流式测试问题"],
      ["assistant", "流式第一段，第二段"],
    ]);
    const events = eventsOf(h.broker, attempt.id);
    expect(events[0]).toEqual({ seq: 1, type: "started" });
    expect(events.map((event) => event.type)).toContain("text-delta");
    expect(events.filter((event) => event.type === "final")).toHaveLength(1);
    expect(deltaText(events)).toBe(turn.assistant.text);
    expect(events.at(-1)).toMatchObject({
      type: "final",
      threadId: turn.thread.id,
      assistantMessageId: turn.assistant.id,
      turnId: turn.user.id,
      finishKind: "stop",
    });
    const finalEvent = events.at(-1)!;
    if (finalEvent.type !== "final") throw new Error("expected final");
    expect(finalEvent.threadId).toBe(turn.thread.id);
    expect(finalEvent.threadId).toBe(after.threadId);
    expect(h.store.threads().map((thread) => thread.id)).toContain(finalEvent.threadId);
    const persisted = h.storage.controlDb.prepare(
      "SELECT thread_id FROM sf_companion_messages WHERE request_id=? ORDER BY seq",
    ).all("stream-ok-1") as Array<{ thread_id: string }>;
    expect(persisted.map((row) => row.thread_id)).toEqual([finalEvent.threadId, finalEvent.threadId]);
    expect(h.broker.info(attempt.id)?.state).toBe("terminal");
    expect(fake.calls).toHaveLength(1);
    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(() => home.assertIdle()).not.toThrow();
  });

  it("W02b: a streamed follow-up on an existing thread keeps and reports the same threadId in final", async () => {
    const h = openHarness();
    const fake = scriptedLlm((_args, index) => (async function* () {
      yield { type: "text-delta", delta: JSON.stringify({ text: index === 0 ? "已有会话首答" : "已有会话续答" }) };
      yield { type: "finish", reason: { kind: "stop" } };
    })());
    const home = homeWith(h, fake.llm);
    const first = await home.ask({ requestId: "stream-existing-base", text: "已有会话首问" }, SIGNAL);
    expect(first.thread.id).toMatch(/^ct_/);
    const threadCountBefore = countRows(h.storage, "sf_companion_threads");

    const handle = home.startStreamingAsk({
      requestId: "stream-existing-follow-1",
      text: "已有会话续问",
      threadId: first.thread.id,
      previousId: first.assistant.id,
    }, SIGNAL);
    const attempt = h.attempts.getByRequestId("stream-existing-follow-1")!;
    expect(attempt.threadId).toBe(first.thread.id);
    const second = await handle.done;
    expect(second.thread.id).toBe(first.thread.id);
    expect(second.assistant.text).toBe("已有会话续答");
    const after = h.attempts.getByRequestId("stream-existing-follow-1")!;
    expect(after.state).toBe("final");
    expect(after.threadId).toBe(first.thread.id);
    expect(after.threadId).toBe(second.thread.id);
    const events = eventsOf(h.broker, attempt.id);
    const finalEvent = events.at(-1)!;
    if (finalEvent.type !== "final") throw new Error("expected final");
    expect(finalEvent).toMatchObject({
      type: "final",
      threadId: first.thread.id,
      assistantMessageId: second.assistant.id,
      turnId: second.user.id,
      finishKind: "stop",
    });
    expect(countRows(h.storage, "sf_companion_threads")).toBe(threadCountBefore);
    const rows = h.storage.controlDb.prepare(
      "SELECT role, text FROM sf_companion_messages WHERE thread_id=? ORDER BY seq",
    ).all(finalEvent.threadId) as Array<{ role: string; text: string }>;
    expect(rows).toEqual([
      { role: "user", text: "已有会话首问" },
      { role: "assistant", text: "已有会话首答" },
      { role: "user", text: "已有会话续问" },
      { role: "assistant", text: "已有会话续答" },
    ]);
    expect(fake.calls).toHaveLength(2);
    expect(() => home.assertIdle()).not.toThrow();
  });

  it("W03: replaying the same requestId returns the stored turn, same attempt and unchanged broker—no model or new session", async () => {
    const h = openHarness();
    const fake = chunkLlm(['{"text":"可重放答复"}']);
    const home = homeWith(h, fake.llm);
    const input = { requestId: "stream-replay-1", text: "重放问题" } as const;
    const firstHandle = home.startStreamingAsk(input, SIGNAL);
    const first = await firstHandle.done;
    const attempt = h.attempts.getByRequestId(input.requestId)!;
    const before = eventsOf(h.broker, attempt.id);
    expect(h.broker.size).toBe(1);

    const secondHandle = home.startStreamingAsk(input, SIGNAL);
    expect(secondHandle.attemptId).toBe(attempt.id);
    const second = await secondHandle.done;
    expect(second.assistant.id).toBe(first.assistant.id);
    expect(second.user.id).toBe(first.user.id);
    expect(fake.calls).toHaveLength(1);
    expect(h.broker.size).toBe(1);
    expect(eventsOf(h.broker, attempt.id)).toEqual(before);
    expect(h.attempts.getByRequestId(input.requestId)).toEqual(attempt);
    expect(() => home.assertIdle()).not.toThrow();
  });

  it("W04: explicit handle.cancel aborts a sent stream without committing a turn or final; registry is cleaned", async () => {
    const h = openHarness();
    const fake = slowAbortLlm();
    const home = homeWith(h, fake.llm);
    const handle = home.startStreamingAsk({ requestId: "stream-cancel-1", text: "取消流式问题" }, SIGNAL);
    const attemptId = handle.attemptId;
    await waitFor(() => eventsOf(h.broker, attemptId).some((event) => event.type === "text-delta"));
    const beforeCancel = eventsOf(h.broker, attemptId);
    expect(deltaText(beforeCancel)).toBe("取消前");
    expect(h.attempts.getByRequestId("stream-cancel-1")?.state).toBe("sent");

    expect(handle.cancel("owner_cancelled")).toBe(true);
    expect(handle.cancel("owner_cancelled")).toBe(false);
    const error = await handle.done.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CompanionContextV2Error);
    expect((error as CompanionContextV2Error).code).toBe("CONTEXT_MODEL_CANCELLED");
    const after = h.attempts.getByRequestId("stream-cancel-1")!;
    expect(after.state).toBe("unknown");
    expect(after.errorCode).toBe("owner_cancelled");
    expect(after.assistantMessageId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    const events = eventsOf(h.broker, attemptId);
    expect(events.map((event) => event.type)).toEqual(["started", "text-delta", "cancelled"]);
    expect(events.at(-1)).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
    expect(deltaText(events)).not.toContain("不应出现");
    expect(events.some((event) => event.type === "final")).toBe(false);
    expect(h.cancellation.size).toBe(0);
    expect(fake.calls).toBe(1);
    expect(() => home.assertIdle()).not.toThrow();
  });

  it("W05: a commitTurn failure fails done with the original error, interrupts the attempt and never appends final", async () => {
    const h = openHarness();
    const fake = chunkLlm(['{"text":"待提交答复"}']);
    const home = homeWith(h, fake.llm);
    const boom = new Error("commit exploded");
    vi.spyOn(h.store, "commitTurn").mockImplementationOnce(() => { throw boom; });
    const handle = home.startStreamingAsk({ requestId: "stream-commit-fail-1", text: "提交失败问题" }, SIGNAL);
    const error = await handle.done.then(() => null, (thrown: unknown) => thrown);
    expect(error).toBe(boom);
    const attempt = h.attempts.getByRequestId("stream-commit-fail-1")!;
    expect(attempt.state).toBe("interrupted");
    expect(attempt.errorCode).toBe("result_missing");
    expect(attempt.assistantMessageId).toBeNull();
    expect(attempt.turnId).toBeNull();
    expect(h.store.threads()).toHaveLength(0);
    expect(countRows(h.storage, "sf_companion_messages")).toBe(0);
    const events = eventsOf(h.broker, handle.attemptId);
    expect(events.some((event) => event.type === "final")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "error", code: "result_missing", phase: "finalizing" });
    expect(h.broker.info(handle.attemptId)?.state).toBe("terminal");
    expect(() => home.assertIdle()).not.toThrow();
  });

  it("W06: one active turn is preserved; a concurrent stream/ask is rejected and a pre-aborted signal creates nothing", async () => {
    const h = openHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fake = gatedLlm('{"text":"占用中', '答复"}', gate);
    const home = homeWith(h, fake.llm);
    const handle = home.startStreamingAsk({ requestId: "stream-busy-1", text: "占用问题" }, SIGNAL);
    expect(thrownBy(() => home.startStreamingAsk({ requestId: "stream-busy-2", text: "第二问" }, SIGNAL)))
      .toMatchObject({ code: "CONFLICT" });
    await expect(home.ask({ requestId: "stream-busy-3", text: "第三问" }, SIGNAL)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(h.attempts.getByRequestId("stream-busy-2")).toBeNull();
    expect(h.attempts.getByRequestId("stream-busy-3")).toBeNull();
    release();
    await handle.done;

    const aborter = new AbortController();
    aborter.abort(new Error("already-aborted"));
    expect(() => home.startStreamingAsk({ requestId: "stream-preaborted", text: "预取消" }, aborter.signal))
      .toThrowError("already-aborted");
    expect(h.attempts.getByRequestId("stream-preaborted")).toBeNull();
    expect(h.broker.size).toBe(1);
  });

  it("W07: local/non-model answers are refused by startStreamingAsk before an attempt row or broker session exists", () => {
    const h = openHarness();
    h.store.configure({ allowContext: false });
    const fake = chunkLlm(['{"text":"不应调用"}']);
    const home = homeWith(h, fake.llm);
    expect(thrownBy(() => home.startStreamingAsk({ requestId: "local-no-stream", text: "查看系统状态" }, SIGNAL)))
      .toMatchObject({
        code: "ATTEMPT_NOT_SENT",
        message: COMPANION_ATTEMPT_SAFE_MESSAGES.notSent,
      });
    expect(h.attempts.getByRequestId("local-no-stream")).toBeNull();
    expect(h.broker.size).toBe(0);
    expect(countRows(h.storage, "sf_companion_messages")).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("Companion V2 Desktop stream adapter — narrow handle and TTL replay", () => {
  it("A01: streamChat returns a reader for the live attempt; close is reader-local and resume replays terminal events", async () => {
    const h = openHarness();
    const fake = chunkLlm(['{"text":"适配器答复"}']);
    const home = homeWith(h, fake.llm);
    const callbacks = createCompanionV2DesktopStreamCallbacks({
      home, broker: h.broker, cancellation: h.cancellation,
    });
    const handle = await callbacks.streamChat(
      { requestId: "adapter-stream-1", text: "适配器问题", delivery: "desktop-pet" },
      SIGNAL,
    );
    expect(handle.attemptId).toMatch(/^att_/);
    const done = await handle.done!;
    expect((done as CompanionTurn).assistant.text).toBe("适配器答复");
    const all = eventsOf(h.broker, handle.attemptId);
    expect(all[0]).toEqual({ seq: 1, type: "started" });
    expect(all.at(-1)?.type).toBe("final");
    const final = all.at(-1)!;
    if (final.type !== "final") throw new Error("expected final");
    expect(final.threadId).toBe((done as CompanionTurn).thread.id);
    const firstRead = await handle.readSince(0, 128);
    expect(firstRead.events).toEqual(all);
    expect(firstRead.terminal).toBe(true);
    expect(firstRead.gap).toBeNull();

    handle.close?.();
    expect(h.broker.info(handle.attemptId)?.state).toBe("terminal");
    const resumed = callbacks.resumeChatStream(handle.attemptId, 0);
    expect(resumed).not.toBeNull();
    expect(resumed!.attemptId).toBe(handle.attemptId);
    expect((await resumed!.readSince(0, 128)).events).toEqual(all);
    expect(await resumed!.readSince(all.at(-1)!.seq, 128)).toEqual({
      events: [], nextSeq: all.at(-1)!.seq, terminal: true, gap: null,
    });
    expect(callbacks.resumeChatStream("att_does_not_exist", 0)).toBeNull();
  });

  it("A02: after TTL, resumeChatStream still returns a handle whose readSince reports STREAM_EXPIRED; sweep makes it unknown", async () => {
    const h = openHarness();
    const fake = chunkLlm(['{"text":"过期答复"}']);
    const home = homeWith(h, fake.llm);
    const callbacks = createCompanionV2DesktopStreamCallbacks({
      home, broker: h.broker, cancellation: h.cancellation,
    });
    const handle = await callbacks.streamChat(
      { requestId: "adapter-expire-1", text: "过期问题", delivery: "desktop-pet" },
      SIGNAL,
    );
    await handle.done;
    h.clock.now += COMPANION_STREAM_LIMITS.defaultTtlMs + 1;
    const due = callbacks.resumeChatStream(handle.attemptId, 0);
    expect(due).not.toBeNull();
    let thrown: unknown = null;
    try {
      due!.readSince(0);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(CompanionStreamError);
    expect((thrown as CompanionStreamError).code).toBe("STREAM_EXPIRED");
    expect(h.broker.sweep()).toContain(handle.attemptId);
    expect(callbacks.resumeChatStream(handle.attemptId, 0)).toBeNull();
  });
});

type AnyRecord = Record<string, any>;

function parseNdjson(raw: string): AnyRecord[] {
  return raw.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as AnyRecord);
}

class NdjsonReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private ended = false;

  constructor(response: Response) {
    if (!response.body) throw new Error("response has no stream body");
    this.reader = response.body.getReader();
  }

  async next(): Promise<AnyRecord | null> {
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.trim().length === 0) continue;
        return JSON.parse(line) as AnyRecord;
      }
      if (this.ended) {
        if (this.buffer.trim().length === 0) return null;
        const line = this.buffer;
        this.buffer = "";
        return JSON.parse(line) as AnyRecord;
      }
      const chunk = await this.reader.read();
      if (chunk.done) this.ended = true;
      else this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async rest(): Promise<AnyRecord[]> {
    const frames: AnyRecord[] = [];
    for (;;) {
      const frame = await this.next();
      if (frame === null) return frames;
      frames.push(frame);
    }
  }
}

function hostContext(llm: unknown) {
  const logs: unknown[][] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: {
      info(...args: unknown[]) { logs.push(["info", ...args]); },
      warn(...args: unknown[]) { logs.push(["warn", ...args]); },
      error(...args: unknown[]) { logs.push(["error", ...args]); },
    },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, logs };
}

async function postJson(
  baseUrl: string,
  path: string,
  token: string,
  body: unknown,
): Promise<Response> {
  return await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

async function withPresenceEnv<T>(fn: () => Promise<T>): Promise<T> {
  const previousPresence = process.env.SUPERFISH_DESKTOP_PRESENCE;
  const previousPort = process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
  process.env.SUPERFISH_DESKTOP_PRESENCE = "1";
  process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = "0";
  try {
    return await fn();
  } finally {
    if (previousPresence === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE;
    else process.env.SUPERFISH_DESKTOP_PRESENCE = previousPresence;
    if (previousPort === undefined) delete process.env.SUPERFISH_DESKTOP_PRESENCE_PORT;
    else process.env.SUPERFISH_DESKTOP_PRESENCE_PORT = previousPort;
  }
}

async function readyPresence(handle: SuperfishRuntimeHandle, dir: string) {
  const exporter = handle.desktopPresence;
  if (!exporter) throw new Error("desktop presence was not created");
  await waitFor(() => exporter.address !== null, 5_000);
  const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string };
  return { exporter, baseUrl: exporter.address!.baseUrl, token: pairing.token };
}

function validHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 8192,
      outputReserveTokens: 1024,
      safetyMarginTokens: 256,
      toolSchemaReserveTokens: 0,
      stream: true,
      windowSource: "host-test-owner-window",
    },
    attempt: true,
  };
}

function hostCleanupDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* best effort */
  }
}

describe("real Host wiring — default-off vs explicit local config", () => {
  it("H01: invalid enabled config keeps legacy /v1/chat, returns 501/404 for stream/resume, and warns without secrets", async () => {
    await withPresenceEnv(async () => {
      const dir = mkdtempSync(join(tmpdir(), "sf-host-v2-off-"));
      writeFileSync(join(dir, "companion-v2.json"), JSON.stringify({
        ...validHostConfig(),
        apiKey: "HOST_SECRET_SHOULD_NOT_LOG",
      }), "utf8");
      const fake = chunkLlm(['{"text":"旧路径回复。"}']);
      const host = hostContext(fake.llm);
      let handle: SuperfishRuntimeHandle | undefined;
      try {
        handle = applyForTest(host.ctx, {
          dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
        });
        const { baseUrl, token } = await readyPresence(handle, dir);
        const stream = await postJson(baseUrl, "/v1/chat/stream", token, {
          requestId: "host-disabled-stream-1", text: "你好",
        });
        expect(stream.status).toBe(501);
        expect((await stream.json()).error.code).toBe("STREAM_UNAVAILABLE");
        const resume = await fetch(`${baseUrl}/v1/chat/stream/att_unknown?afterSeq=0`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(resume.status).toBe(404);
        expect((await resume.json()).error.code).toBe("STREAM_NOT_FOUND");

        const legacy = await postJson(baseUrl, "/v1/chat", token, {
          requestId: "host-disabled-chat-1", text: "你好",
        });
        expect(legacy.status).toBe(200);
        const legacyPayload = await legacy.json() as AnyRecord;
        expect(legacyPayload.ok).toBe(true);
        expect(legacyPayload.turn.text).toBe("旧路径回复。");
        expect(fake.calls).toHaveLength(1);

        const configLogs = host.logs.filter((entry) => JSON.stringify(entry).includes("Companion V2"));
        const configLogText = JSON.stringify(configLogs);
        expect(configLogText).toContain("unknown_key");
        expect(configLogText).not.toContain("HOST_SECRET_SHOULD_NOT_LOG");
        expect(configLogText).not.toContain(dir);
        await handle.disposeAsync();
        handle = undefined;
        const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
        try {
          expect(countRows(storage, "sf_companion_identity")).toBe(0);
          expect(countRows(storage, "sf_companion_attempts")).toBe(0);
          expect(countRows(storage, "sf_companion_messages")).toBe(2);
        } finally {
          storage.close();
        }
      } finally {
        try { await handle?.disposeAsync(); } catch { /* best effort */ }
        hostCleanupDir(dir);
      }
    });
  }, 30_000);

  it("H02: enabled local config wires real Host → startStreamingAsk → broker → exporter NDJSON, commits final and resumes terminal", async () => {
    await withPresenceEnv(async () => {
      const dir = mkdtempSync(join(tmpdir(), "sf-host-v2-on-"));
      writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(validHostConfig()), "utf8");
      const fake = chunkLlm(['{"text":"主机流式', '最终"}']);
      const host = hostContext(fake.llm);
      let handle: SuperfishRuntimeHandle | undefined;
      try {
        handle = applyForTest(host.ctx, {
          dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
        });
        const { baseUrl, token } = await readyPresence(handle, dir);
        const response = await postJson(baseUrl, "/v1/chat/stream", token, {
          requestId: "host-stream-ok-1", text: "主机流式问题",
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type") ?? "").toContain("application/x-ndjson");
        const frames = parseNdjson(await response.text());
        expect(frames.length).toBeGreaterThanOrEqual(3);
        expect(frames.every((frame) => frame.type === "event")).toBe(true);
        const attemptId = frames[0]!.attemptId as string;
        expect(attemptId).toMatch(/^att_/);
        expect(frames.every((frame) => frame.attemptId === attemptId)).toBe(true);
        const events = frames.map((frame) => frame.event as AnyRecord);
        expect(events[0]).toEqual({ seq: 1, type: "started" });
        expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
        expect(events.some((event) => event.type === "text-delta")).toBe(true);
        expect(deltaText(events)).toBe("主机流式最终");
        const finalEvent = events.at(-1)!;
        expect(finalEvent).toMatchObject({ type: "final", finishKind: "stop" });
        expect(typeof finalEvent.assistantMessageId).toBe("string");
        expect(typeof finalEvent.turnId).toBe("string");
        expect(finalEvent.threadId).toMatch(/^ct_/);
        expect(finalEvent.threadId).toBe(finalEvent.threadId.trim());
        expect(finalEvent.threadId).not.toMatch(/[\u0000-\u0020\u007f-\u009f]/);
        const lastSeq = Number(finalEvent.seq);

        const resumed = await fetch(`${baseUrl}/v1/chat/stream/${encodeURIComponent(attemptId)}?afterSeq=0`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(resumed.status).toBe(200);
        const resumedFrames = parseNdjson(await resumed.text());
        expect(resumedFrames).toEqual(frames);
        const suffix = await fetch(
          `${baseUrl}/v1/chat/stream/${encodeURIComponent(attemptId)}?afterSeq=${lastSeq - 1}`,
          { headers: { Authorization: `Bearer ${token}` } },
        );
        expect(suffix.status).toBe(200);
        const suffixFrames = parseNdjson(await suffix.text());
        expect(suffixFrames).toHaveLength(1);
        expect(suffixFrames[0]!.event).toMatchObject({
          seq: lastSeq, type: "final", threadId: finalEvent.threadId,
          assistantMessageId: finalEvent.assistantMessageId, turnId: finalEvent.turnId,
        });
        expect(fake.calls).toHaveLength(1);
        expect(host.logs.some((entry) => JSON.stringify(entry).includes("非 provider 精确"))).toBe(true);

        await handle.disposeAsync();
        handle = undefined;
        const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
        try {
          const profile = storage.controlDb.prepare("SELECT id FROM sf_companion_profile WHERE singleton=1").get() as { id: string };
          const identity = storage.controlDb.prepare(
            "SELECT id, owner_id FROM sf_companion_identity WHERE singleton=1",
          ).get() as { id: string; owner_id: string };
          expect(identity.owner_id).toBe("owner");
          expect(identity.id).toBe(profile.id);
          expect(profile.id).not.toBe("owner");
          expect(countRows(storage, "sf_companion_identity")).toBe(1);
          const attempt = storage.controlDb.prepare(
            "SELECT * FROM sf_companion_attempts WHERE request_id=?",
          ).get("host-stream-ok-1") as AnyRecord;
          expect(attempt).toMatchObject({
            id: attemptId, owner_id: "owner", state: "final", error_code: null,
            thread_id: finalEvent.threadId,
            assistant_message_id: finalEvent.assistantMessageId, turn_id: finalEvent.turnId,
          });
          const threads = storage.controlDb.prepare(
            "SELECT id FROM sf_companion_threads",
          ).all() as Array<{ id: string }>;
          expect(threads.map((row) => row.id)).toEqual([finalEvent.threadId]);
          expect(attempt.thread_id).toBe(finalEvent.threadId);
          const messages = storage.controlDb.prepare(
            "SELECT role, text FROM sf_companion_messages WHERE thread_id=? ORDER BY seq",
          ).all(attempt.thread_id) as Array<{ role: string; text: string }>;
          expect(messages).toEqual([
            { role: "user", text: "主机流式问题" },
            { role: "assistant", text: "主机流式最终" },
          ]);
        } finally {
          storage.close();
        }
      } finally {
        try { await handle?.disposeAsync(); } catch { /* best effort */ }
        hostCleanupDir(dir);
      }
    });
  }, 30_000);

  it("H03: enabled Host cancel route aborts the active stream through the registry and leaves no committed turn", async () => {
    await withPresenceEnv(async () => {
      const dir = mkdtempSync(join(tmpdir(), "sf-host-v2-cancel-"));
      writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(validHostConfig()), "utf8");
      const fake = slowAbortLlm();
      const host = hostContext(fake.llm);
      let handle: SuperfishRuntimeHandle | undefined;
      try {
        handle = applyForTest(host.ctx, {
          dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
        });
        const { baseUrl, token } = await readyPresence(handle, dir);
        const response = await postJson(baseUrl, "/v1/chat/stream", token, {
          requestId: "host-stream-cancel-1", text: "主机取消问题",
        });
        expect(response.status).toBe(200);
        const reader = new NdjsonReader(response);
        const frames: AnyRecord[] = [];
        let attemptId = "";
        for (;;) {
          const frame = await reader.next();
          if (frame === null) break;
          frames.push(frame);
          if (frame.type === "event") {
            attemptId = String(frame.attemptId);
            if (frame.event?.type === "text-delta") break;
          }
        }
        expect(attemptId).toMatch(/^att_/);
        expect(frames.some((frame) => frame.type === "event" && frame.event?.type === "text-delta")).toBe(true);
        const cancel = await postJson(baseUrl, "/v1/chat/cancel", token, { attemptId });
        expect(cancel.status).toBe(200);
        expect(await cancel.json()).toEqual({ ok: true });
        frames.push(...await reader.rest());
        const events = frames.filter((frame) => frame.type === "event").map((frame) => frame.event as AnyRecord);
        expect(events[0]).toEqual({ seq: 1, type: "started" });
        expect(events.some((event) => event.type === "final")).toBe(false);
        expect(events.at(-1)).toMatchObject({ type: "cancelled", reasonCode: "owner_cancelled" });
        expect(deltaText(events)).toBe("取消前");
        expect(fake.calls).toBe(1);

        await handle.disposeAsync();
        handle = undefined;
        const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
        try {
          const attempt = storage.controlDb.prepare(
            "SELECT state, error_code, assistant_message_id FROM sf_companion_attempts WHERE id=?",
          ).get(attemptId) as AnyRecord;
          expect(attempt).toMatchObject({
            state: "unknown", error_code: "owner_cancelled", assistant_message_id: null,
          });
          expect(countRows(storage, "sf_companion_messages")).toBe(0);
          expect(countRows(storage, "sf_companion_threads")).toBe(0);
        } finally {
          storage.close();
        }
      } finally {
        try { await handle?.disposeAsync(); } catch { /* best effort */ }
        hostCleanupDir(dir);
      }
    });
  }, 30_000);
});
