import { describe, expect, it, vi } from "vitest";
import {
  CompanionCancellationError,
  CompanionStreamError,
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
  createTurnStreamProducer,
  type CompanionStreamEvent,
  type CompanionStreamOpenOptions,
} from "../src/app/companion-stream-broker.ts";

const T0 = 10_000;

function openDefault(overrides: Partial<CompanionStreamOpenOptions> = {}) {
  const clock = { now: T0 };
  const broker = new CompanionTurnStreamBroker({ now: () => clock.now });
  const attemptId = overrides.attemptId ?? "att_BROKER_01";
  const opened = broker.open({ ...overrides, attemptId });
  return { broker, clock, attemptId, opened };
}

function appendRaw(broker: CompanionTurnStreamBroker, attemptId: string, event: unknown): unknown {
  return broker.append(attemptId, event as never);
}

function errorCodeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toMatchObject({ code: expect.any(String) });
    return (error as { code: string }).code;
  }
  throw new Error("expected a typed error");
}

function expectStreamCode(fn: () => unknown, code: string): Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CompanionStreamError);
    expect((error as CompanionStreamError).code).toBe(code);
    return error as Error;
  }
  throw new Error(`expected stream error ${code}`);
}

function expectCancelCode(fn: () => unknown, code: string): Error {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(CompanionCancellationError);
    expect((error as CompanionCancellationError).code).toBe(code);
    return error as Error;
  }
  throw new Error(`expected cancellation error ${code}`);
}

function finalEvent(overrides: Record<string, unknown> = {}): CompanionStreamEvent {
  return {
    type: "final",
    threadId: "ct_stream_thread_01",
    assistantMessageId: "msg_01",
    turnId: "turn_01",
    finishKind: "stop",
    ...overrides,
  } as CompanionStreamEvent;
}

function startedSession(overrides: Partial<CompanionStreamOpenOptions> = {}) {
  const opened = openDefault(overrides);
  opened.broker.append(opened.attemptId, { type: "started" });
  return opened;
}

describe("CompanionTurnStreamBroker — open, bounds and sequence assignment", () => {
  it("T01 open is idempotent with defaults, bounds options and never extends TTL on replay", () => {
    const { broker, opened, attemptId, clock } = openDefault({ attemptId: "att_open_01" });
    expect(opened.created).toBe(true);
    expect(opened.info).toMatchObject({
      attemptId,
      state: "open",
      createdAt: T0,
      expiresAt: T0 + 300_000,
      ttlMs: 300_000,
      maxEvents: 2_048,
      maxBytes: 262_144,
      oldestSeq: 0,
      lastSeq: 0,
      evictedThroughSeq: 0,
      bufferedEvents: 0,
      bufferedBytes: 0,
      subscribers: 0,
      terminal: null,
    });
    expect(Object.isFrozen(opened.info)).toBe(true);
    expect(broker.size).toBe(1);
    expect(broker.state(attemptId)).toBe("open");

    clock.now += 1_234;
    const replay = broker.open({ attemptId });
    expect(replay.created).toBe(false);
    expect(replay.info.createdAt).toBe(T0);
    expect(replay.info.expiresAt).toBe(T0 + 300_000);
    expect(broker.size).toBe(1);

    const explicit = broker.open({ attemptId, ttlMs: 300_000, maxEvents: 2_048, maxBytes: 262_144, now: 1 });
    expect(explicit.created).toBe(false);
    expect(explicit.info.createdAt).toBe(T0);
  });

  it("T02 open rejects conflicting options, invalid ids/options and enforces the session cap", () => {
    const { broker } = openDefault({ attemptId: "att_conflict", ttlMs: 5_000 });
    expectStreamCode(() => broker.open({ attemptId: "att_conflict", ttlMs: 5_001 }), "STREAM_CONFLICT");
    expectStreamCode(() => broker.open({ attemptId: "att_conflict", maxEvents: 10 }), "STREAM_CONFLICT");
    expectStreamCode(() => broker.open({ attemptId: "att_conflict", maxBytes: 300 }), "STREAM_CONFLICT");
    expect(broker.open({ attemptId: "att_conflict", ttlMs: 5_000 }).created).toBe(false);

    for (const attemptId of ["", "bad/id", "has space", "x".repeat(129), "att\0x", "att\n"]) {
      expectStreamCode(() => broker.open({ attemptId }), "STREAM_INVALID");
    }
    const invalidOptions: Array<Record<string, unknown>> = [
      { ttlMs: 0 },
      { ttlMs: 600_001 },
      { ttlMs: 1.5 },
      { maxEvents: 1 },
      { maxEvents: 8_193 },
      { maxBytes: 255 },
      { maxBytes: 4_194_305 },
      { now: -1 },
      { unknown: true },
    ];
    for (const bad of invalidOptions) {
      expectStreamCode(() => broker.open({ attemptId: "att_bad_option", ...bad } as never), "STREAM_INVALID");
    }
    expect(broker.info("att_bad_option")).toBeNull();

    const capped = new CompanionTurnStreamBroker({ now: () => T0, maxSessions: 1 });
    expect(capped.open({ attemptId: "att_cap_one" }).created).toBe(true);
    expectStreamCode(() => capped.open({ attemptId: "att_cap_two" }), "STREAM_CAPACITY");
    expect(capped.info("att_cap_two")).toBeNull();
    expect(errorCodeOf(() => new CompanionTurnStreamBroker({ maxSessions: 0 }))).toBe("STREAM_INVALID");
    expect(errorCodeOf(() => new CompanionTurnStreamBroker({ now: "bad" } as never))).toBe("STREAM_INVALID");
  });

  it("T03 started must be first and unique; seq is monotonic and rejected appends consume no seq", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_seq" });
    expectStreamCode(() => broker.append(attemptId, { type: "text-delta", delta: "x" }), "STREAM_INVALID_EVENT");
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 0, oldestSeq: 0, bufferedEvents: 0 });

    const first = broker.append(attemptId, { type: "started" });
    const second = broker.append(attemptId, { type: "text-delta", delta: "你好" });
    const third = broker.append(attemptId, { type: "text-delta", delta: "，世界" });
    expect([first.seq, second.seq, third.seq]).toEqual([1, 2, 3]);
    expect(first).toEqual({ seq: 1, type: "started" });
    expect(Object.isFrozen(first)).toBe(true);

    expectStreamCode(() => broker.append(attemptId, { type: "started" }), "STREAM_INVALID_EVENT");
    expect(broker.append(attemptId, { type: "text-delta", delta: "!" }).seq).toBe(4);
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 4, oldestSeq: 1, bufferedEvents: 4 });

    const read = broker.readSince(attemptId, 0);
    expect(read.events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(read.events[1]).toEqual({ seq: 2, type: "text-delta", delta: "你好" });
    expect(read.nextSeq).toBe(4);
    expect(read.gap).toBeNull();
    expect(read.terminal).toBeNull();
    expect(Object.isFrozen(read.events)).toBe(true);
    expect(Object.isFrozen(read.events[1])).toBe(true);
  });
});

describe("CompanionTurnStreamBroker — event validation (visible whitelist only)", () => {
  it("T04 text-delta rejects empty/unsafe/unknown-key payloads while preserving visible text and isolating input mutation", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_delta" });
    const badEvents: unknown[] = [
      { type: "text-delta", delta: "" },
      { type: "text-delta", delta: 5 },
      { type: "text-delta", delta: "\0" },
      { type: "text-delta", delta: "a\u0007b" },
      { type: "text-delta", delta: "\ud800" },
      { type: "text-delta", delta: "x", thinking: "private reasoning" },
      { type: "text-delta", delta: "x", raw: "secret" },
      { type: "reasoning", text: "private reasoning" },
      { type: "thinking", text: "private reasoning" },
      { type: "tool-call", name: "x", args: { secret: "token" } },
      { type: "tool-result", name: "x", result: "raw" },
      { type: "proposal-meta", kind: "memory", text: "x" },
      { type: "text-delta", delta: "a".repeat(16_385) },
      null,
      "text",
      42,
      [],
      {},
      { no: "type" },
    ];
    for (const bad of badEvents) {
      expectStreamCode(() => appendRaw(broker, attemptId, bad), "STREAM_INVALID_EVENT");
    }
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 1, bufferedEvents: 1 });

    const visible = broker.append(attemptId, { type: "text-delta", delta: "第一行\n\t第二行\r\n🙂" });
    expect(visible).toEqual({ seq: 2, type: "text-delta", delta: "第一行\n\t第二行\r\n🙂" });

    const mutable = { type: "text-delta" as const, delta: "原始" };
    broker.append(attemptId, mutable);
    (mutable as { delta: string }).delta = "被调用方改写";
    expect(broker.readSince(attemptId, 0).events[2]).toEqual({ seq: 3, type: "text-delta", delta: "原始" });
  });

  it("T05 tool-status only accepts the four statuses, a safe token name and an optional safeSummary", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_tool" });
    const statuses = ["running", "ok", "denied", "failed"] as const;
    for (const [index, status] of statuses.entries()) {
      const event = index === 0
        ? broker.append(attemptId, { type: "tool-status", name: "search.web", status, safeSummary: "正在检索\n公开资料" })
        : broker.append(attemptId, { type: "tool-status", name: "search.web", status });
      expect(event.seq).toBe(index + 2);
      expect(event).toMatchObject({ type: "tool-status", name: "search.web", status });
    }
    const before = broker.info(attemptId)!.lastSeq;
    expect(before).toBe(5);
    const badEvents: unknown[] = [
      { type: "tool-status", name: "search.web", status: "cancelled" },
      { type: "tool-status", name: "search.web", status: "unknown" },
      { type: "tool-status", name: "search.web", status: "pending" },
      { type: "tool-status", name: "search.web", status: "ok", args: { secret: true } },
      { type: "tool-status", name: "search.web", status: "ok", result: "raw result" },
      { type: "tool-status", name: "search.web", status: "failed", error: "raw error text" },
      { type: "tool-status", name: "", status: "ok" },
      { type: "tool-status", name: "bad name", status: "ok" },
      { type: "tool-status", name: "x".repeat(65), status: "ok" },
      { type: "tool-status", name: "search.web", status: "ok", safeSummary: "x".repeat(1_025) },
      { type: "tool-status", name: "search.web", status: "ok", safeSummary: "bad\0summary" },
      { type: "tool-status", name: "search.web", status: "ok", safeSummary: 7 },
      { type: "tool-status", name: null, status: "ok" },
      { type: "tool-status", name: "search.web" },
    ];
    for (const bad of badEvents) {
      expectStreamCode(() => appendRaw(broker, attemptId, bad), "STREAM_INVALID_EVENT");
    }
    expect(broker.info(attemptId)!.lastSeq).toBe(before);
  });

  it("T06 usage accepts nullable non-negative counters once before terminal, and is also valid on final", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_usage" });
    const usage = broker.append(attemptId, {
      type: "usage",
      usage: { inputTokens: null, outputTokens: 0, cacheReadTokens: null },
    });
    expect(usage).toEqual({
      seq: 2,
      type: "usage",
      usage: { inputTokens: null, outputTokens: 0, cacheReadTokens: null },
    });
    expectStreamCode(
      () => broker.append(attemptId, { type: "usage", usage: { inputTokens: 1 } }),
      "STREAM_INVALID_EVENT",
    );

    const badUsages: unknown[] = [
      null,
      { inputTokens: -1 },
      { outputTokens: 1.5 },
      { cacheReadTokens: Number.NaN },
      { cacheWriteTokens: Number.POSITIVE_INFINITY },
      { reasoningTokens: "3" },
      { inputTokens: null, totalTokens: 4 },
      { inputTokens: null, apiKey: "sk-secret" },
    ];
    for (const bad of badUsages) {
      const fresh = startedSession({ attemptId: "att_usage_bad" });
      expectStreamCode(
        () => appendRaw(fresh.broker, fresh.attemptId, { type: "usage", usage: bad }),
        "STREAM_INVALID_EVENT",
      );
      expect(fresh.broker.info(fresh.attemptId)!.lastSeq).toBe(1);
    }

    const withFinal = startedSession({ attemptId: "att_usage_final" });
    const final = withFinal.broker.append(withFinal.attemptId, finalEvent({ usage: { inputTokens: 5, outputTokens: null } }));
    expect(final).toMatchObject({ seq: 2, type: "final", usage: { inputTokens: 5, outputTokens: null } });
  });

  it("T07 final carries only validated metadata; raw/secret fields are rejected and stored copies are immutable", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_final" });
    const source = { kind: "memory", id: "mem_1", title: "一条记忆", excerpt: "可见摘要\n第二行", signature: "sig-1" };
    const sources = [source];
    const proposals = [
      { kind: "memory" as const, text: "待确认的记忆\n多行", dueAt: "2026-12-31" },
      { kind: "theme" as const, theme: "dark" as const, text: "深色" },
      { kind: "quiet" as const, quiet: true, text: "安静" },
    ];
    const actionCapabilities = ["cap_1"];
    const usage = { inputTokens: 12, outputTokens: null };
    const event = broker.append(attemptId, finalEvent({ sources, proposals, actionCapabilities, usage }));
    expect(event.seq).toBe(2);
    expect(event).toMatchObject({
      type: "final", threadId: "ct_stream_thread_01", assistantMessageId: "msg_01", turnId: "turn_01", finishKind: "stop",
    });
    const read = broker.readSince(attemptId, 0);
    expect(read.events[1]).toEqual({
      seq: 2, type: "final", threadId: "ct_stream_thread_01",
      assistantMessageId: "msg_01", turnId: "turn_01", finishKind: "stop", sources, proposals, actionCapabilities, usage,
    });
    expect(read.terminal).toEqual({ type: "final", seq: 2, finishKind: "stop" });

    (source as { title: string }).title = "被改写";
    (sources as unknown[]).push({ kind: "memory", id: "mem_2", title: "新增", excerpt: "不应出现" });
    (proposals as unknown[]).push({ kind: "memory", text: "不应出现" });
    (actionCapabilities as string[])[0] = "mutated";
    (usage as { inputTokens: number | null }).inputTokens = 99;
    const again = broker.readSince(attemptId, 0).events[1] as Extract<CompanionStreamEvent, { type: "final" }>;
    expect(again.sources).toHaveLength(1);
    expect(again.sources![0]!.title).toBe("一条记忆");
    expect(again.proposals).toHaveLength(3);
    expect(again.actionCapabilities).toEqual(["cap_1"]);
    expect(again.usage).toEqual({ inputTokens: 12, outputTokens: null });

    const badFinals: Array<Record<string, unknown>> = [
      { token: "secret" },
      { apiKey: "sk-secret" },
      { actionCapabilities: ["cac1_bearer_secret"] },
      { actionCapabilities: ["cap with space"] },
      { actionCapabilities: Array.from({ length: 33 }, (_, i) => `cap_${i}`) },
      { sources: [{ kind: "memory", id: "m", title: "t", excerpt: "e", raw: "secret" }] },
      { sources: [{ kind: "memory", id: "m", title: "t" }] },
      { sources: Array.from({ length: 33 }, (_, i) => ({ kind: "memory", id: `m${i}`, title: "t", excerpt: "e" })) },
      { sources: "not-an-array" },
      { proposals: [{ kind: "memory", text: "x", raw: "secret" }] },
      { proposals: [{ kind: "memory", text: "" }] },
      { proposals: [{ kind: "memory", text: "x".repeat(4_001) }] },
      { proposals: [{ kind: "setting", text: "x" }] },
      { proposals: [{ kind: "quiet", quiet: "yes", text: "x" }] },
      { proposals: Array.from({ length: 17 }, () => ({ kind: "memory", text: "x" })) },
      { finishKind: "done" },
      { finishKind: undefined },
      { assistantMessageId: "" },
      { assistantMessageId: "bad\nid" },
      { assistantMessageId: "x".repeat(257) },
      { turnId: undefined },
      { usage: { inputTokens: -1 } },
      // final.threadId is required and must be a real Companion thread id (ct_...).
      { threadId: undefined },
      { threadId: "" },
      { threadId: 7 },
      { threadId: "thread_01" },
      { threadId: "ct_bad thread" },
      { threadId: "ct_bad\nthread" },
      { threadId: "ct_bad\u0000thread" },
      { threadId: "ct_" + "x".repeat(126) },
    ];
    for (const bad of badFinals) {
      const fresh = startedSession({ attemptId: "att_final_bad" });
      expectStreamCode(
        () => fresh.broker.append(fresh.attemptId, finalEvent(bad)),
        "STREAM_INVALID_EVENT",
      );
      expect(fresh.broker.info(fresh.attemptId)).toMatchObject({ state: "open", lastSeq: 1 });
    }
    const fresh = startedSession({ attemptId: "att_final_after_bad" });
    expectStreamCode(() => fresh.broker.append(fresh.attemptId, finalEvent({ token: "x" })), "STREAM_INVALID_EVENT");
    expect(fresh.broker.append(fresh.attemptId, finalEvent()).seq).toBe(2);

    // The length bound is inclusive: 128 chars total is accepted, 129 rejected; threadId never leaks
    // into started/delta events and is preserved in every replay copy.
    const boundary = startedSession({ attemptId: "att_final_thread_boundary" });
    const longest = "ct_" + "a".repeat(125);
    expect(longest).toHaveLength(128);
    const stored = boundary.broker.append(boundary.attemptId, finalEvent({ threadId: longest })) as
      Extract<CompanionStreamEvent, { type: "final" }>;
    expect(stored.threadId).toBe(longest);
    expect(boundary.broker.readSince(boundary.attemptId, 0).events[1]).toMatchObject({ threadId: longest });
    expect(boundary.broker.readSince(boundary.attemptId, 0).events[0]).toEqual({ seq: 1, type: "started" });
    const tooLong = startedSession({ attemptId: "att_final_thread_too_long" });
    expectStreamCode(
      () => tooLong.broker.append(tooLong.attemptId, finalEvent({ threadId: "ct_" + "a".repeat(126) })),
      "STREAM_INVALID_EVENT",
    );
  });

  it("T08 error/cancelled use closed safe codes and reject raw detail, stack or message keys", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_error" });
    const badErrors: unknown[] = [
      { type: "error", code: "TypeError: secret provider message" },
      { type: "error", code: "provider_timeout", message: "raw provider detail" },
      { type: "error", code: "provider_timeout", detail: "raw" },
      { type: "error", code: "provider_timeout", stack: "at ..." },
      { type: "error", code: "provider_timeout", phase: "starting" },
      { type: "error", code: "provider_timeout", phase: "streaming", raw: "x" },
      { type: "error" },
      { type: "error", code: 500 },
    ];
    for (const bad of badErrors) {
      expectStreamCode(() => appendRaw(broker, attemptId, bad), "STREAM_INVALID_EVENT");
    }
    expect(broker.info(attemptId)).toMatchObject({ state: "open", lastSeq: 1 });
    const errorEvent = broker.append(attemptId, { type: "error", code: "provider_timeout", phase: "streaming" });
    expect(errorEvent).toEqual({ seq: 2, type: "error", code: "provider_timeout", phase: "streaming" });
    expect(broker.info(attemptId)!.terminal).toEqual({ type: "error", seq: 2, code: "provider_timeout", phase: "streaming" });
    expect(broker.readSince(attemptId, 1).events).toEqual([errorEvent]);

    const cancelledSession = startedSession({ attemptId: "att_cancel_event" });
    const badCancelled: unknown[] = [
      { type: "cancelled", reasonCode: "user said secret" },
      { type: "cancelled", reasonCode: "owner_cancelled", detail: "raw" },
      { type: "cancelled" },
      { type: "cancelled", reasonCode: 1 },
    ];
    for (const bad of badCancelled) {
      expectStreamCode(() => appendRaw(cancelledSession.broker, cancelledSession.attemptId, bad), "STREAM_INVALID_EVENT");
    }
    const cancelled = cancelledSession.broker.append(cancelledSession.attemptId, { type: "cancelled", reasonCode: "owner_cancelled" });
    expect(cancelled).toEqual({ seq: 2, type: "cancelled", reasonCode: "owner_cancelled" });
    expect(cancelledSession.broker.info(cancelledSession.attemptId)!.terminal).toEqual({ type: "cancelled", seq: 2, reasonCode: "owner_cancelled" });
  });

  it("T09 terminal is exclusive: one terminal event, immutable, and nothing appends afterwards", () => {
    const finalSession = startedSession({ attemptId: "att_term_final" });
    const { broker: b1, attemptId: a1 } = finalSession;
    b1.append(a1, { type: "text-delta", delta: "answer" });
    const final = b1.append(a1, finalEvent());
    expect(final.seq).toBe(3);
    const after: CompanionStreamEvent[] = [
      finalEvent(),
      { type: "error", code: "provider_error" },
      { type: "cancelled", reasonCode: "owner_cancelled" },
      { type: "text-delta", delta: "late" },
      { type: "started" },
    ];
    for (const event of after) expectStreamCode(() => b1.append(a1, event), "STREAM_TERMINAL");
    expect(b1.info(a1)).toMatchObject({ state: "terminal", lastSeq: 3, bufferedEvents: 3, subscribers: 0 });
    expect(b1.readSince(a1, 0).events.map((event) => event.type)).toEqual(["started", "text-delta", "final"]);
    expect(b1.readSince(a1, 0).events.filter((event) => event.type === "final")).toHaveLength(1);
    expect(b1.readSince(a1, 0).terminal).toEqual({ type: "final", seq: 3, finishKind: "stop" });

    const errorSession = startedSession({ attemptId: "att_term_error" });
    errorSession.broker.append(errorSession.attemptId, { type: "error", code: "provider_error" });
    expectStreamCode(() => errorSession.broker.append(errorSession.attemptId, finalEvent()), "STREAM_TERMINAL");
    expect(errorSession.broker.info(errorSession.attemptId)).toMatchObject({ state: "terminal", lastSeq: 2, terminal: { type: "error", seq: 2, code: "provider_error" } });

    const cancelledSession = startedSession({ attemptId: "att_term_cancel" });
    cancelledSession.broker.append(cancelledSession.attemptId, { type: "cancelled", reasonCode: "owner_interrupted" });
    expectStreamCode(() => cancelledSession.broker.append(cancelledSession.attemptId, { type: "text-delta", delta: "late" }), "STREAM_TERMINAL");
    expect(cancelledSession.broker.info(cancelledSession.attemptId)).toMatchObject({ state: "terminal", lastSeq: 2, terminal: { type: "cancelled", seq: 2, reasonCode: "owner_interrupted" } });
  });
});

describe("CompanionTurnStreamBroker — replay, reconnect and bounded ring", () => {
  it("T10 readSince paginates by cursor, repeats replay deterministically and validates cursor/page options", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_read" });
    broker.append(attemptId, { type: "text-delta", delta: "a" });
    broker.append(attemptId, { type: "text-delta", delta: "b" });
    broker.append(attemptId, finalEvent());

    const page1 = broker.readSince(attemptId, 0, { max: 2 });
    expect(page1.events.map((event) => event.seq)).toEqual([1, 2]);
    expect(page1.nextSeq).toBe(2);
    // The session is already terminal, so its safe terminal summary is visible even mid-page.
    expect(page1.terminal).toEqual({ type: "final", seq: 4, finishKind: "stop" });
    expect(page1.gap).toBeNull();

    const page2 = broker.readSince(attemptId, 2, { max: 2 });
    expect(page2.events.map((event) => event.seq)).toEqual([3, 4]);
    expect(page2.nextSeq).toBe(4);
    expect(page2.gap).toBeNull();
    expect(page2.terminal).toEqual({ type: "final", seq: 4, finishKind: "stop" });

    const done = broker.readSince(attemptId, 4);
    expect(done.events).toEqual([]);
    expect(done.nextSeq).toBe(4);
    expect(done.gap).toBeNull();
    expect(done.terminal).toEqual({ type: "final", seq: 4, finishKind: "stop" });

    const rollback = broker.readSince(attemptId, 2);
    expect(rollback.events.map((event) => event.seq)).toEqual([3, 4]);
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 4, bufferedEvents: 4, oldestSeq: 1 });

    for (const badCursor of [-1, 1.5, Number.NaN, 5]) {
      expectStreamCode(() => broker.readSince(attemptId, badCursor), "STREAM_INVALID");
    }
    for (const badMax of [0, -1, 1.5, 1_025, "2"]) {
      expectStreamCode(() => broker.readSince(attemptId, 0, { max: badMax as never }), "STREAM_INVALID");
    }
    expectStreamCode(() => broker.readSince(attemptId, 0, { limit: 1 } as never), "STREAM_INVALID");
    expectStreamCode(() => broker.readSince(attemptId, 0, null as never), "STREAM_INVALID");
  });

  it("T11 live subscriber receives replay then incoming events exactly once in order; unsubscribe is idempotent", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_live" });
    broker.append(attemptId, { type: "started" });
    broker.append(attemptId, { type: "text-delta", delta: "a" });

    const seenA: number[] = [];
    const unsubA = broker.subscribe(attemptId, 1, (event) => seenA.push(event.seq));
    expect(seenA).toEqual([2]);
    const seenB: number[] = [];
    const unsubB = broker.subscribe(attemptId, 0, (event) => seenB.push(event.seq));
    expect(seenB).toEqual([1, 2]);
    expect(broker.info(attemptId)!.subscribers).toBe(2);

    broker.append(attemptId, { type: "text-delta", delta: "b" });
    broker.append(attemptId, finalEvent());
    expect(seenA).toEqual([2, 3, 4]);
    expect(seenB).toEqual([1, 2, 3, 4]);
    expect(broker.info(attemptId)!.subscribers).toBe(0);

    unsubA();
    unsubA();
    unsubB();
    unsubB();

    const late: number[] = [];
    const unsubLate = broker.subscribe(attemptId, 2, (event) => late.push(event.seq));
    expect(late).toEqual([3, 4]);
    unsubLate();
    const upToDate: number[] = [];
    const unsubUpToDate = broker.subscribe(attemptId, 4, (event) => upToDate.push(event.seq));
    expect(upToDate).toEqual([]);
    unsubUpToDate();

    expect(broker.readSince(attemptId, 0).events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 4, bufferedEvents: 4, subscribers: 0 });
  });

  it("T12 ring count overflow stays bounded and produces STREAM_GAP instead of silent truncation", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_ring", maxEvents: 3 });
    broker.append(attemptId, { type: "started" });
    broker.append(attemptId, { type: "text-delta", delta: "d2" });
    broker.append(attemptId, { type: "text-delta", delta: "d3" });
    broker.append(attemptId, { type: "text-delta", delta: "d4" });
    expect(broker.info(attemptId)).toMatchObject({
      bufferedEvents: 3,
      oldestSeq: 2,
      lastSeq: 4,
      evictedThroughSeq: 1,
      maxEvents: 3,
    });

    const gap = broker.readSince(attemptId, 0);
    expect(gap.events).toEqual([]);
    expect(gap.nextSeq).toBe(0);
    expect(gap.terminal).toBeNull();
    expect(gap.gap).toEqual({ code: "STREAM_GAP", oldestSeq: 2, requestedAfterSeq: 0 });
    expectStreamCode(() => broker.subscribe(attemptId, 0, () => undefined), "STREAM_GAP");

    const valid = broker.readSince(attemptId, 1);
    expect(valid.gap).toBeNull();
    expect(valid.events.map((event) => event.seq)).toEqual([2, 3, 4]);
    expect(valid.nextSeq).toBe(4);

    const got: number[] = [];
    const unsub = broker.subscribe(attemptId, 1, (event) => got.push(event.seq));
    expect(got).toEqual([2, 3, 4]);
    unsub();

    const final = broker.append(attemptId, finalEvent());
    expect(final.seq).toBe(5);
    expect(broker.info(attemptId)).toMatchObject({
      bufferedEvents: 3,
      oldestSeq: 3,
      lastSeq: 5,
      evictedThroughSeq: 2,
      terminal: { type: "final", seq: 5, finishKind: "stop" },
    });
    expect(broker.readSince(attemptId, 1).gap).toEqual({ code: "STREAM_GAP", oldestSeq: 3, requestedAfterSeq: 1 });
    expect(broker.readSince(attemptId, 2).events.map((event) => event.seq)).toEqual([3, 4, 5]);
    expect(broker.readSince(attemptId, 2).terminal).toEqual({ type: "final", seq: 5, finishKind: "stop" });
  });

  it("T13 byte budget evicts oldest events and rejects a single event that cannot fit alone", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_bytes", maxBytes: 256 });
    broker.append(attemptId, { type: "started" });
    const afterStarted = broker.info(attemptId)!;
    expect(afterStarted.bufferedBytes).toBeLessThanOrEqual(256);
    expect(afterStarted.bufferedBytes).toBeGreaterThan(0);

    expectStreamCode(() => broker.append(attemptId, { type: "text-delta", delta: "x".repeat(400) }), "STREAM_EVENT_TOO_LARGE");
    const afterReject = broker.info(attemptId)!;
    expect(afterReject).toMatchObject({ lastSeq: 1, oldestSeq: 1, bufferedEvents: 1, bufferedBytes: afterStarted.bufferedBytes });

    broker.append(attemptId, { type: "text-delta", delta: "ok" });
    broker.append(attemptId, finalEvent());
    const info = broker.info(attemptId)!;
    expect(info.lastSeq).toBe(3);
    // The final now carries threadId, so under the 256-byte budget both earlier events are evicted
    // and only the terminal (still within budget) stays buffered.
    expect(info.oldestSeq).toBe(3);
    expect(info.evictedThroughSeq).toBe(2);
    expect(info.bufferedEvents).toBe(1);
    expect(info.bufferedBytes).toBeLessThanOrEqual(256);

    const gap = broker.readSince(attemptId, 0);
    expect(gap.gap).toEqual({ code: "STREAM_GAP", oldestSeq: 3, requestedAfterSeq: 0 });
    const partial = broker.readSince(attemptId, 1);
    expect(partial.gap).toEqual({ code: "STREAM_GAP", oldestSeq: 3, requestedAfterSeq: 1 });
    const tail = broker.readSince(attemptId, 2);
    expect(tail.gap).toBeNull();
    expect(tail.events.map((event) => event.seq)).toEqual([3]);
    expect(tail.events[0]).toMatchObject({ seq: 3, type: "final", threadId: "ct_stream_thread_01" });
    expect(tail.terminal).toEqual({ type: "final", seq: 3, finishKind: "stop" });
  });
});

describe("CompanionTurnStreamBroker — subscriber isolation and backpressure", () => {
  it("T14 throwing listener and throwing onError are isolated and the bad subscription is dropped safely", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_throw" });
    const errors: string[] = [];
    const aSeen: number[] = [];
    const bSeen: number[] = [];
    const unsubA = broker.subscribe(attemptId, 0, (event) => {
      aSeen.push(event.seq);
      throw new Error("secret-listener-error sk-SECRET");
    }, { onError: (error) => errors.push(error.code) });
    const unsubB = broker.subscribe(attemptId, 0, (event) => bSeen.push(event.seq));

    broker.append(attemptId, { type: "started" });
    broker.append(attemptId, { type: "text-delta", delta: "a" });
    broker.append(attemptId, { type: "text-delta", delta: "b" });
    expect(errors).toEqual(["STREAM_LISTENER_FAILED"]);
    expect(aSeen).toEqual([1]);
    expect(bSeen).toEqual([1, 2, 3]);
    expect(broker.info(attemptId)!.subscribers).toBe(1);
    unsubA();
    unsubA();

    let cAttempted = 0;
    const unsubC = broker.subscribe(attemptId, 3, () => {
      cAttempted += 1;
      throw new Error("another secret");
    }, { onError: () => {
      throw new Error("onError also throws");
    } });
    broker.append(attemptId, { type: "text-delta", delta: "c" });
    expect(bSeen).toEqual([1, 2, 3, 4]);
    expect(cAttempted).toBe(1);
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 4, subscribers: 1 });
    unsubC();
    unsubB();
    expect(broker.info(attemptId)!.subscribers).toBe(0);
  });

  it("T15 a slow re-entrant consumer is dropped with STREAM_SLOW_CONSUMER without hurting producer or other subscribers", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_slow", maxEvents: 4 });
    broker.append(attemptId, { type: "started" });
    const aErrors: string[] = [];
    const aSeen: number[] = [];
    const bSeen: number[] = [];
    let reentered = false;
    const unsubA = broker.subscribe(attemptId, 0, (event) => {
      aSeen.push(event.seq);
      if (event.seq === 2 && !reentered) {
        reentered = true;
        for (let i = 3; i <= 7; i++) broker.append(attemptId, { type: "text-delta", delta: `d${i}` });
      }
    }, { onError: (error) => aErrors.push(error.code) });
    const unsubB = broker.subscribe(attemptId, 0, (event) => bSeen.push(event.seq));

    broker.append(attemptId, { type: "text-delta", delta: "d2" });
    expect(bSeen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(aSeen).toEqual([1, 2]);
    expect(aErrors).toEqual(["STREAM_SLOW_CONSUMER"]);
    expect(broker.info(attemptId)).toMatchObject({
      bufferedEvents: 4,
      oldestSeq: 4,
      lastSeq: 7,
      evictedThroughSeq: 3,
      subscribers: 1,
    });

    const final = broker.append(attemptId, finalEvent());
    expect(final.seq).toBe(8);
    expect(bSeen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(aSeen).toEqual([1, 2]);
    expect(aErrors).toEqual(["STREAM_SLOW_CONSUMER"]);
    expect(broker.info(attemptId)).toMatchObject({ lastSeq: 8, bufferedEvents: 4, subscribers: 0 });
    unsubA();
    unsubB();
  });

  it("T16 terminal re-entrancy still delivers final exactly once to both the draining and other subscribers", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_term_reentrant" });
    const aSeen: number[] = [];
    const bSeen: number[] = [];
    let appendedFromListener = false;
    const unsubA = broker.subscribe(attemptId, 0, (event) => {
      aSeen.push(event.seq);
      if (event.seq === 2 && !appendedFromListener) {
        appendedFromListener = true;
        broker.append(attemptId, finalEvent());
      }
    });
    const unsubB = broker.subscribe(attemptId, 0, (event) => bSeen.push(event.seq));
    broker.append(attemptId, { type: "started" });
    broker.append(attemptId, { type: "text-delta", delta: "a" });
    expect(aSeen).toEqual([1, 2, 3]);
    expect(bSeen).toEqual([1, 2, 3]);
    expect(broker.readSince(attemptId, 0).events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(broker.info(attemptId)).toMatchObject({ state: "terminal", lastSeq: 3, subscribers: 0 });
    unsubA();
    unsubB();
  });
});

describe("CompanionTurnStreamBroker — TTL, close, isolation and unknown ids", () => {
  it("T17 TTL expiry is lazy, reports STREAM_EXPIRED, frees buffers and sweep removes tombstones", () => {
    const clock = { now: 1_000 };
    const broker = new CompanionTurnStreamBroker({ now: () => clock.now });
    const id = "att_ttl";
    const opened = broker.open({ attemptId: id, ttlMs: 1_000 });
    expect(opened.info.expiresAt).toBe(2_000);
    broker.append(id, { type: "started" });
    broker.append(id, { type: "text-delta", delta: "hi" });
    const seen: number[] = [];
    const unsub = broker.subscribe(id, 0, (event) => seen.push(event.seq));
    expect(seen).toEqual([1, 2]);
    expect(broker.info(id)!.subscribers).toBe(1);
    unsub();

    const other = "att_ttl_other";
    broker.open({ attemptId: other, ttlMs: 5_000 });
    broker.append(other, { type: "started" });

    clock.now = 1_999;
    expect(broker.readSince(id, 0).events).toHaveLength(2);
    clock.now = 2_000;
    expectStreamCode(() => broker.readSince(id, 1), "STREAM_EXPIRED");
    const info = broker.info(id)!;
    expect(info).toMatchObject({ state: "expired", oldestSeq: 0, lastSeq: 2, bufferedEvents: 0, bufferedBytes: 0, subscribers: 0, terminal: null });
    expect(broker.state(id)).toBe("expired");
    expectStreamCode(() => broker.append(id, { type: "text-delta", delta: "x" }), "STREAM_EXPIRED");
    expectStreamCode(() => broker.subscribe(id, 2, () => undefined), "STREAM_EXPIRED");
    expectStreamCode(() => broker.open({ attemptId: id, ttlMs: 1_000 }), "STREAM_EXPIRED");
    expect(broker.size).toBe(2);

    expect(broker.sweep()).toEqual([id]);
    expect(broker.info(id)).toBeNull();
    expectStreamCode(() => broker.readSince(id, 0), "STREAM_NOT_FOUND");
    expect(broker.sweep()).toEqual([]);
    expect(broker.info(other)).toMatchObject({ state: "open", lastSeq: 1 });
    clock.now = 6_000;
    expect(broker.sweep()).toEqual([other]);
    expect(broker.size).toBe(0);
  });

  it("T18 close immediately expires a session, frees its buffers and leaves a typed tombstone until sweep", () => {
    const { broker, attemptId, clock } = openDefault({ attemptId: "att_close", ttlMs: 500_000 });
    broker.append(attemptId, { type: "started" });
    broker.append(attemptId, { type: "text-delta", delta: "bye" });
    const seen: number[] = [];
    broker.subscribe(attemptId, 0, (event) => seen.push(event.seq));
    expect(seen).toEqual([1, 2]);

    expect(broker.close(attemptId)).toBe(true);
    expect(broker.info(attemptId)).toMatchObject({ state: "expired", bufferedEvents: 0, bufferedBytes: 0, oldestSeq: 0, subscribers: 0, terminal: null });
    expectStreamCode(() => broker.readSince(attemptId, 0), "STREAM_EXPIRED");
    expectStreamCode(() => broker.open({ attemptId, ttlMs: 500_000 }), "STREAM_EXPIRED");
    clock.now += 10;
    expect(broker.close(attemptId)).toBe(true);
    expect(broker.sweep()).toEqual([attemptId]);
    expect(broker.close(attemptId)).toBe(false);
    expect(broker.info(attemptId)).toBeNull();
    expect(broker.state(attemptId)).toBeNull();
    expectStreamCode(() => broker.readSince(attemptId, 0), "STREAM_NOT_FOUND");
  });

  it("T19 attempts are isolated: interleaved sequences, subscribers, limits, close and terminal state never cross", () => {
    const clock = { now: 5_000 };
    const broker = new CompanionTurnStreamBroker({ now: () => clock.now });
    const a = "att_iso_A";
    const b = "att_iso_B";
    broker.open({ attemptId: a });
    broker.open({ attemptId: b });
    broker.append(a, { type: "started" });
    broker.append(b, { type: "started" });
    broker.append(a, { type: "text-delta", delta: "A" });
    broker.append(b, { type: "text-delta", delta: "B" });
    const aSeen: number[] = [];
    const bSeen: number[] = [];
    broker.subscribe(a, 0, (event) => aSeen.push(event.seq));
    broker.subscribe(b, 0, (event) => bSeen.push(event.seq));
    expect(aSeen).toEqual([1, 2]);
    expect(bSeen).toEqual([1, 2]);
    expect(broker.readSince(a, 0).events[1]).toEqual({ seq: 2, type: "text-delta", delta: "A" });
    expect(broker.readSince(b, 0).events[1]).toEqual({ seq: 2, type: "text-delta", delta: "B" });

    expect(broker.close(a)).toBe(true);
    expect(broker.info(a)!.state).toBe("expired");
    expect(broker.info(b)!.state).toBe("open");
    expect(broker.readSince(b, 0).events.map((event) => event.seq)).toEqual([1, 2]);
    broker.append(b, finalEvent());
    expect(bSeen).toEqual([1, 2, 3]);
    expect(aSeen).toEqual([1, 2]);
    expect(broker.state(b)).toBe("terminal");
    expect(broker.readSince(b, 0).events[2]).toMatchObject({ seq: 3, type: "final" });
    expectStreamCode(() => broker.readSince(a, 0), "STREAM_EXPIRED");
  });

  it("T20 unknown attempts return typed errors/null and malformed attempt ids are rejected consistently", () => {
    const { broker } = openDefault({ attemptId: "att_known" });
    expect(broker.info("att_missing")).toBeNull();
    expect(broker.state("att_missing")).toBeNull();
    expect(broker.close("att_missing")).toBe(false);
    expectStreamCode(() => broker.readSince("att_missing", 0), "STREAM_NOT_FOUND");
    expectStreamCode(() => broker.append("att_missing", { type: "started" }), "STREAM_NOT_FOUND");
    expectStreamCode(() => broker.subscribe("att_missing", 0, () => undefined), "STREAM_NOT_FOUND");

    for (const bad of ["", "a b", "x".repeat(129), "att/1", "att\0", "att_😀"]) {
      expectStreamCode(() => broker.info(bad), "STREAM_INVALID");
      expectStreamCode(() => broker.state(bad), "STREAM_INVALID");
      expectStreamCode(() => broker.readSince(bad, 0), "STREAM_INVALID");
      expectStreamCode(() => broker.append(bad, { type: "started" }), "STREAM_INVALID");
      expectStreamCode(() => broker.subscribe(bad, 0, () => undefined), "STREAM_INVALID");
      expectStreamCode(() => broker.close(bad), "STREAM_INVALID");
    }
    expectStreamCode(() => broker.subscribe("att_known", 0, "not-a-function" as never), "STREAM_INVALID");
    expectStreamCode(() => broker.subscribe("att_known", -1, () => undefined), "STREAM_INVALID");
    expectStreamCode(() => broker.subscribe("att_known", 1, () => undefined), "STREAM_INVALID");
    expectStreamCode(() => broker.subscribe("att_known", 0, () => undefined, { onError: "bad" } as never), "STREAM_INVALID");
    expectStreamCode(() => broker.subscribe("att_known", 0, () => undefined, { bogus: true } as never), "STREAM_INVALID");
    expect(broker.open({ attemptId: "att_ABC-1.2:3" }).created).toBe(true);
    expectStreamCode(() => broker.sweep("bad" as never), "STREAM_INVALID");
    expectStreamCode(() => broker.sweep(-1), "STREAM_INVALID");
  });

  it("T21 no console output is emitted for normal, rejected, listener-failing or expiring operations", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined));
    try {
      const clock = { now: 100 };
      const broker = new CompanionTurnStreamBroker({ now: () => clock.now });
      const id = "att_silent";
      broker.open({ attemptId: id, ttlMs: 10 });
      broker.append(id, { type: "started" });
      expectStreamCode(() => appendRaw(broker, id, { type: "text-delta", delta: "x", thinking: "secret" }), "STREAM_INVALID_EVENT");
      broker.subscribe(id, 0, () => { throw new Error("listener secret"); }, { onError: (error) => { void error.message; } });
      broker.append(id, { type: "text-delta", delta: "ok" });
      broker.append(id, finalEvent());
      broker.readSince(id, 0);
      clock.now += 100;
      expectStreamCode(() => broker.readSince(id, 0), "STREAM_EXPIRED");
      broker.sweep();
      const registry = new CompanionTurnCancellationRegistry();
      registry.register("att_silent_cancel");
      registry.cancel("att_silent_cancel");
      expectCancelCode(() => registry.cancel("att_unknown"), "CANCEL_NOT_FOUND");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("CompanionTurnStreamBroker — producer helper and cancellation registry", () => {
  it("T22 producer starts at seq 1, maps the safe helper calls and keeps finish idempotent", () => {
    const { broker, attemptId } = openDefault({ attemptId: "att_producer" });
    const producer = createTurnStreamProducer(broker, attemptId);
    const started = producer.start();
    expect(started).toEqual({ seq: 1, type: "started" });
    expect(producer.start()).toBe(started);
    expect(producer.sendDelta("你好")).toEqual({ seq: 2, type: "text-delta", delta: "你好" });
    expect(producer.toolStatus("search.web", "running", "正在检索")).toEqual({
      seq: 3, type: "tool-status", name: "search.web", status: "running", safeSummary: "正在检索",
    });
    expect(producer.toolStatus("search.web", "ok")).toEqual({
      seq: 4, type: "tool-status", name: "search.web", status: "ok",
    });
    expect(producer.usage({ inputTokens: 10, outputTokens: null })).toEqual({
      seq: 5, type: "usage", usage: { inputTokens: 10, outputTokens: null },
    });
    const final = producer.finish({
      threadId: "ct_producer_thread",
      assistantMessageId: "msg_01",
      turnId: "turn_01",
      finishKind: "stop",
      sources: [{ kind: "memory", id: "mem_1", title: "记忆", excerpt: "可见摘要" }],
      proposals: [{ kind: "memory", text: "待确认" }],
      actionCapabilities: ["cap_1"],
      usage: { inputTokens: 10, outputTokens: 2 },
    });
    expect(final.seq).toBe(6);
    expect(final.type).toBe("final");
    expect(final).toMatchObject({ threadId: "ct_producer_thread" });
    expect(producer.finish({
      threadId: "ct_other_thread", assistantMessageId: "msg_other", turnId: "turn_other", finishKind: "error",
    })).toBe(final);
    expect(broker.info(attemptId)!.lastSeq).toBe(6);
    expectStreamCode(() => producer.fail("provider_error"), "STREAM_TERMINAL");
    expectStreamCode(() => producer.cancel(), "STREAM_TERMINAL");
    expectStreamCode(() => producer.sendDelta("late"), "STREAM_TERMINAL");
    expect(broker.readSince(attemptId, 0).events.map((event) => event.type)).toEqual([
      "started", "text-delta", "tool-status", "tool-status", "usage", "final",
    ]);
  });

  it("T23 producer auto-starts on the first event, supports fail/cancel terminals and recovers after an invalid final", () => {
    const a = openDefault({ attemptId: "att_prod_fail" });
    const pa = createTurnStreamProducer(a.broker, a.attemptId);
    expect(pa.sendDelta("x")).toEqual({ seq: 2, type: "text-delta", delta: "x" });
    expect(a.broker.readSince(a.attemptId, 0).events[0]).toEqual({ seq: 1, type: "started" });
    expect(pa.fail("provider_timeout", "streaming")).toEqual({
      seq: 3, type: "error", code: "provider_timeout", phase: "streaming",
    });
    expect(a.broker.info(a.attemptId)!.terminal).toEqual({
      type: "error", seq: 3, code: "provider_timeout", phase: "streaming",
    });
    expectStreamCode(
      () => pa.finish({ threadId: "ct_t", assistantMessageId: "m", turnId: "t", finishKind: "stop" }),
      "STREAM_TERMINAL",
    );

    const b = openDefault({ attemptId: "att_prod_cancel" });
    const pb = createTurnStreamProducer(b.broker, b.attemptId);
    expect(pb.cancel()).toEqual({ seq: 2, type: "cancelled", reasonCode: "owner_cancelled" });
    expect(b.broker.info(b.attemptId)!.terminal).toEqual({ type: "cancelled", seq: 2, reasonCode: "owner_cancelled" });
    expect(b.broker.readSince(b.attemptId, 0).events[0]).toEqual({ seq: 1, type: "started" });

    const c = openDefault({ attemptId: "att_prod_recover" });
    const pc = createTurnStreamProducer(c.broker, c.attemptId);
    expectStreamCode(
      () => pc.finish({ threadId: "ct_t", assistantMessageId: "", turnId: "t", finishKind: "stop" }),
      "STREAM_INVALID_EVENT",
    );
    expect(c.broker.info(c.attemptId)).toMatchObject({ state: "open", lastSeq: 1 });
    const recovered = pc.finish({ threadId: "ct_t", assistantMessageId: "m", turnId: "t", finishKind: "stop" });
    expect(recovered.seq).toBe(2);
    expect(pc.finish({
      threadId: "ct_other", assistantMessageId: "other", turnId: "other", finishKind: "stop",
    })).toBe(recovered);
    expect(c.broker.info(c.attemptId)!.lastSeq).toBe(2);

    // An invalid threadId from the producer is rejected without terminating the session.
    const e = openDefault({ attemptId: "att_prod_bad_thread" });
    const pe = createTurnStreamProducer(e.broker, e.attemptId);
    expectStreamCode(
      () => pe.finish({ threadId: "thread-bad", assistantMessageId: "m", turnId: "t", finishKind: "stop" }),
      "STREAM_INVALID_EVENT",
    );
    expect(e.broker.info(e.attemptId)).toMatchObject({ state: "open", lastSeq: 1 });
    expect(pe.finish({ threadId: "ct_good", assistantMessageId: "m", turnId: "t", finishKind: "stop" }))
      .toMatchObject({ seq: 2, type: "final", threadId: "ct_good" });

    const d = openDefault({ attemptId: "att_prod_cancel_reason" });
    const pd = createTurnStreamProducer(d.broker, d.attemptId);
    expect(pd.cancel("owner_interrupted")).toEqual({ seq: 2, type: "cancelled", reasonCode: "owner_interrupted" });
  });

  it("T24 cancellation registry aborts exactly once with a safe reason and is idempotent", () => {
    const registry = new CompanionTurnCancellationRegistry();
    const id = "att_cancel_1";
    const handle = registry.register(id);
    expect(handle.attemptId).toBe(id);
    expect(handle.signal.aborted).toBe(false);
    expect(handle.settled).toBe(false);
    expect(registry.size).toBe(1);
    const reasons: unknown[] = [];
    let callbacks = 0;
    handle.signal.addEventListener("abort", () => {
      callbacks += 1;
      reasons.push(handle.signal.reason);
    }, { once: true });

    const first = registry.cancel(id);
    expect(first).toEqual({ attemptId: id, cancelled: true, alreadyCancelled: false, reasonCode: "owner_cancelled" });
    expect(handle.settled).toBe(true);
    expect(handle.signal.aborted).toBe(true);
    expect(handle.signal.reason).toBe("owner_cancelled");
    expect(callbacks).toBe(1);

    const second = registry.cancel(id, "provider_timeout");
    expect(second).toEqual({ attemptId: id, cancelled: false, alreadyCancelled: true, reasonCode: "owner_cancelled" });
    const third = handle.cancel("lease_expired");
    expect(third).toEqual({ attemptId: id, cancelled: false, alreadyCancelled: true, reasonCode: "owner_cancelled" });
    expect(callbacks).toBe(1);
    expect(reasons).toEqual(["owner_cancelled"]);
    expect(handle.signal.reason).toBe("owner_cancelled");
    expect(registry.size).toBe(1);
    expect(registry.unregister(id)).toBe(true);
    expect(registry.size).toBe(0);

    const other = registry.register("att_cancel_2");
    expect(other.cancel("owner_interrupted")).toEqual({
      attemptId: "att_cancel_2", cancelled: true, alreadyCancelled: false, reasonCode: "owner_interrupted",
    });
    expect(other.signal.reason).toBe("owner_interrupted");
    expect(other.settled).toBe(true);
    expect(registry.unregister("att_cancel_2")).toBe(true);
  });

  it("T25 cancellation registry validates ids/reasons, rejects duplicates, cleans up without aborting and enforces capacity", () => {
    const registry = new CompanionTurnCancellationRegistry({ maxEntries: 1 });
    expectCancelCode(() => registry.cancel("att_none"), "CANCEL_NOT_FOUND");
    for (const bad of ["", "bad id", "x".repeat(129), "a/b", "att\0"]) {
      expectCancelCode(() => registry.register(bad), "CANCEL_INVALID");
      expectCancelCode(() => registry.cancel(bad), "CANCEL_INVALID");
      expectCancelCode(() => registry.unregister(bad), "CANCEL_INVALID");
    }
    expectCancelCode(() => registry.cancel("att_ok", "raw reason: secret" as never), "CANCEL_INVALID");
    expect(registry.size).toBe(0);

    const handle = registry.register("att_ok");
    expectCancelCode(() => registry.register("att_ok"), "CANCEL_CONFLICT");
    expectCancelCode(() => registry.register("att_full"), "CANCEL_CAPACITY");
    expectCancelCode(() => handle.cancel("not_a_reason" as never), "CANCEL_INVALID");
    expect(handle.signal.aborted).toBe(false);

    expect(handle.unregister()).toBe(true);
    expect(handle.unregister()).toBe(false);
    expect(handle.signal.aborted).toBe(false);
    expect(handle.settled).toBe(true);
    expect(registry.size).toBe(0);
    expect(registry.unregister("att_ok")).toBe(false);
    expectCancelCode(() => registry.cancel("att_ok"), "CANCEL_NOT_FOUND");
    expectCancelCode(() => handle.cancel(), "CANCEL_NOT_FOUND");

    const fresh = registry.register("att_ok");
    expect(fresh.signal.aborted).toBe(false);
    expectCancelCode(() => handle.cancel(), "CANCEL_NOT_FOUND");
    expect(fresh.signal.aborted).toBe(false);
    expect(registry.cancel("att_ok").cancelled).toBe(true);
    expect(fresh.signal.aborted).toBe(true);
    expectCancelCode(() => registry.register("att_ok"), "CANCEL_CONFLICT");
    expectCancelCode(() => registry.register("att_other"), "CANCEL_CAPACITY");
    expect(registry.unregister("att_ok")).toBe(true);
    const next = registry.register("att_other");
    expect(next.signal.aborted).toBe(false);
    expect(registry.size).toBe(1);
    expect(errorCodeOf(() => new CompanionTurnCancellationRegistry({ maxEntries: 0 }))).toBe("CANCEL_INVALID");
    expect(errorCodeOf(() => new CompanionTurnCancellationRegistry({ bogus: true } as never))).toBe("CANCEL_INVALID");
    expect(errorCodeOf(() => new CompanionTurnCancellationRegistry(null as never))).toBe("CANCEL_INVALID");
  });

  it("T26 broker errors expose only fixed safe messages and never echo raw event or listener text", () => {
    const { broker, attemptId } = startedSession({ attemptId: "att_safe_errors" });
    const secret = "sk-SECRET-raw-provider-text";
    const invalid = expectStreamCode(
      () => appendRaw(broker, attemptId, { type: "text-delta", delta: secret, thinking: "hidden" }),
      "STREAM_INVALID_EVENT",
    );
    expect(invalid.message).not.toContain(secret);
    expect(invalid.message).not.toContain("hidden");
    const tooLarge = expectStreamCode(
      () => appendRaw(broker, attemptId, { type: "text-delta", delta: secret, extra: 1 }),
      "STREAM_INVALID_EVENT",
    );
    expect(tooLarge.message).not.toContain(secret);
    const gap = expectStreamCode(
      () => broker.subscribe(attemptId, 99, () => undefined),
      "STREAM_INVALID",
    );
    expect(gap.message).not.toContain("99");
    const cancelled = expectStreamCode(() => {
      const other = startedSession({ attemptId: "att_safe_cancel" });
      other.broker.append(other.attemptId, { type: "cancelled", reasonCode: "owner_cancelled" });
      other.broker.append(other.attemptId, {
        type: "final", threadId: "ct_other_thread", assistantMessageId: "m", turnId: "t", finishKind: "stop",
      });
    }, "STREAM_TERMINAL");
    expect(cancelled.message).not.toContain("owner_cancelled");
  });
});
