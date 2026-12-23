import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopPresenceExporter,
  type DesktopChatRequest,
  type DesktopChatStreamHandle,
  type DesktopChatStreamReadResult,
  type DesktopPresenceExportOptions,
} from "../src/host/desktop-presence.ts";

type Cleanup = () => unknown | Promise<unknown>;
const cleanups: Cleanup[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

interface LogRecord {
  level: string;
  event: string;
  fields?: Record<string, unknown>;
}

let presenceSeq = 0;
async function startPresence(extra: Partial<DesktopPresenceExportOptions> = {}) {
  presenceSeq += 1;
  const dir = mkdtempSync(join(tmpdir(), "sf-desktop-stream-"));
  const logs: LogRecord[] = [];
  const exporter = new DesktopPresenceExporter({
    stateDirectory: join(dir, "presence"),
    port: 0,
    pollIntervalMs: 60_000,
    feed: () => ({ attention: [], commitments: [] }),
    log: (level, event, fields) => { logs.push({ level, event, ...(fields ? { fields } : {}) }); },
    ...extra,
  });
  cleanups.push(async () => {
    await exporter.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const address = await exporter.start();
  const pairing = JSON.parse(readFileSync(exporter.pairingFile, "utf8")) as { token: string };
  return { exporter, dir, logs, baseUrl: address.baseUrl, token: pairing.token };
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function chatBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { requestId: "req-stream-1", text: "你好，流式测试", ...overrides };
}

async function postJson(
  baseUrl: string,
  path: string,
  token: string | null,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...extraHeaders };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  return await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

async function readJson(response: Response): Promise<{
  status: number;
  json: Record<string, any>;
  text: string;
  headers: Headers;
}> {
  const text = await response.text();
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(text) as Record<string, any>;
  } catch {
    /* not JSON */
  }
  return { status: response.status, json, text, headers: response.headers };
}

function parseNdjson(raw: string): Array<Record<string, any>> {
  return raw.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line) as Record<string, any>);
}

async function readNdjson(response: Response): Promise<{
  status: number;
  headers: Headers;
  frames: Array<Record<string, any>>;
  raw: string;
}> {
  const raw = await response.text();
  return { status: response.status, headers: response.headers, frames: parseNdjson(raw), raw };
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

  async next(): Promise<Record<string, any> | null> {
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        if (line.trim().length === 0) continue;
        return JSON.parse(line) as Record<string, any>;
      }
      if (this.ended) {
        if (this.buffer.trim().length === 0) return null;
        const line = this.buffer;
        this.buffer = "";
        return JSON.parse(line) as Record<string, any>;
      }
      const chunk = await this.reader.read();
      if (chunk.done) this.ended = true;
      else this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async rest(): Promise<Array<Record<string, any>>> {
    const frames: Array<Record<string, any>> = [];
    for (;;) {
      const frame = await this.next();
      if (frame === null) return frames;
      frames.push(frame);
    }
  }

  async cancel(): Promise<void> {
    try {
      await this.reader.cancel();
    } catch {
      /* already aborted */
    }
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

interface FakeEvent {
  type: string;
  [key: string]: unknown;
}

interface FakeReader {
  closed: number;
}

interface FakeStream {
  readonly attemptId: string;
  readonly events: Array<Record<string, any>>;
  terminal: boolean;
  gap: string | null;
  readonly cancelCalls: Array<string | undefined>;
  cancelImpl: (reason?: string) => unknown;
  readonly readers: FakeReader[];
  readonly done: Promise<void>;
  resolveDone: () => void;
  append(event: FakeEvent): number;
  finish(): void;
  handle(): DesktopChatStreamHandle;
}

function makeFakeStream(attemptId: string): FakeStream {
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  const stream: FakeStream = {
    attemptId,
    events: [],
    terminal: false,
    gap: null,
    cancelCalls: [],
    cancelImpl: () => ({ cancelled: true }),
    readers: [],
    done,
    resolveDone: () => resolveDone(),
    append(event: FakeEvent): number {
      const seq = stream.events.length + 1;
      stream.events.push({ ...event, seq });
      return seq;
    },
    finish(): void {
      stream.terminal = true;
    },
    handle(): DesktopChatStreamHandle {
      const reader: FakeReader = { closed: 0 };
      stream.readers.push(reader);
      return {
        attemptId,
        readSince(afterSeq: number, maxEvents = 256): DesktopChatStreamReadResult {
          if (stream.gap !== null) {
            return { events: [], nextSeq: afterSeq, terminal: stream.terminal, gap: stream.gap };
          }
          if (afterSeq > stream.events.length) {
            const error = new Error("cursor beyond end") as Error & { code: string };
            error.code = "STREAM_INVALID";
            throw error;
          }
          const events = stream.events.filter((event) => event.seq > afterSeq).slice(0, maxEvents);
          return {
            events,
            nextSeq: events.length > 0 ? events[events.length - 1]!.seq : afterSeq,
            terminal: stream.terminal,
            gap: null,
          };
        },
        cancel(reason?: string): unknown {
          stream.cancelCalls.push(reason);
          return stream.cancelImpl(reason);
        },
        done,
        close(): void {
          reader.closed += 1;
        },
      };
    },
  };
  return stream;
}

function finalEvent(overrides: Record<string, unknown> = {}): FakeEvent {
  return {
    type: "final",
    threadId: "ct_stream_test_thread",
    assistantMessageId: "assistant-1",
    turnId: "turn-1",
    finishKind: "stop",
    ...overrides,
  };
}

describe("desktop chat stream transport: auth and availability", () => {
  it("requires the loopback Bearer for POST stream, GET resume and POST cancel without touching callbacks", async () => {
    let streamCalls = 0;
    let resumeCalls = 0;
    const stream = makeFakeStream("att-auth");
    const p = await startPresence({
      streamChat: async () => { streamCalls += 1; return stream.handle(); },
      resumeChatStream: () => { resumeCalls += 1; return stream.handle(); },
    });
    const cases: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "POST", path: "/v1/chat/stream", body: chatBody() },
      { method: "GET", path: "/v1/chat/stream/att-auth?afterSeq=0" },
      { method: "POST", path: "/v1/chat/cancel", body: { attemptId: "att-auth" } },
    ];
    for (const item of cases) {
      for (const token of [null, `wrong-${"x".repeat(40)}`]) {
        const headers: Record<string, string> = {};
        if (item.method === "POST") headers["Content-Type"] = "application/json";
        if (token !== null) headers.Authorization = `Bearer ${token}`;
        const response = await fetch(`${p.baseUrl}${item.path}`, {
          method: item.method,
          headers,
          ...(item.body !== undefined ? { body: JSON.stringify(item.body) } : {}),
          signal: AbortSignal.timeout(10_000),
        });
        const got = await readJson(response);
        expect(got.status, `${item.method} ${item.path} auth=${String(token)}`).toBe(401);
        expect(got.json).toMatchObject({ ok: false, error: { code: "UNAUTHORIZED" } });
        expect(got.text).not.toContain(p.token);
      }
    }
    expect(streamCalls).toBe(0);
    expect(resumeCalls).toBe(0);
    expect(stream.events).toEqual([]);
  });

  it("keeps the stream routes clearly unavailable when host callbacks are absent", async () => {
    const p = await startPresence();
    const post = await readJson(await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody()));
    expect(post.status).toBe(501);
    expect(post.json).toMatchObject({ ok: false, error: { code: "STREAM_UNAVAILABLE" } });
    expect(post.text).not.toContain(p.token);

    const get = await readJson(await fetch(`${p.baseUrl}/v1/chat/stream/att-1?afterSeq=0`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    }));
    expect(get.status).toBe(404);
    expect(get.json).toMatchObject({ ok: false, error: { code: "STREAM_NOT_FOUND" } });

    const cancel = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-1" }));
    expect(cancel.status).toBe(404);
    expect(cancel.json).toMatchObject({ ok: false, error: { code: "CANCEL_NOT_FOUND" } });

    const snapshot = await fetch(`${p.baseUrl}/v1/snapshot`, { headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000) });
    expect(snapshot.status).toBe(200);
    expect((await snapshot.json() as { protocolVersion: number }).protocolVersion).toBe(1);
  });

  it("rejects malformed or oversized POST bodies with 400/413 before calling streamChat", async () => {
    let calls = 0;
    const p = await startPresence({
      streamChat: async () => { calls += 1; return makeFakeStream("att-never").handle(); },
    });
    const cases: Array<[string, number, string]> = [
      ["{not json", 400, "INVALID_JSON"],
      [JSON.stringify(chatBody({ requestId: "bad id with space" })), 400, "INVALID_CHAT"],
      [JSON.stringify(chatBody({ text: "   " })), 400, "INVALID_CHAT"],
      [JSON.stringify(chatBody({ text: "x".repeat(4001) })), 400, "INVALID_CHAT"],
      [JSON.stringify(chatBody({ includeLocalHistory: "yes" })), 400, "INVALID_CHAT"],
      [JSON.stringify(chatBody({ threadId: "../bad" })), 400, "INVALID_CHAT"],
      ["x".repeat(64 * 1024 + 1), 413, "BODY_TOO_LARGE"],
    ];
    for (const [body, status, code] of cases) {
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/stream", p.token, body));
      expect(got.status, body.slice(0, 40)).toBe(status);
      expect(got.json).toMatchObject({ ok: false, error: { code } });
      expect(got.text).not.toContain(p.token);
    }
    expect(calls).toBe(0);
  });
});

describe("desktop chat stream transport: POST NDJSON", () => {
  it("emits started/text-delta/final as ordered NDJSON with safe headers and strips non-whitelisted fields", async () => {
    const stream = makeFakeStream("att-basic");
    stream.append({ type: "started", token: "leak-me", accessToken: "also-secret" });
    stream.append({ type: "text-delta", delta: "你好", reasoning: "private chain of thought" });
    stream.append({ ...finalEvent(), apiKey: "nope", extra: { deep: true } });
    stream.finish();
    const inputs: DesktopChatRequest[] = [];
    const signals: AbortSignal[] = [];
    const p = await startPresence({
      streamChat: async (input, signal) => { inputs.push(input); signals.push(signal); return stream.handle(); },
    });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-basic" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const raw = await response.text();
    const frames = parseNdjson(raw);
    expect(frames.map((frame) => frame.type)).toEqual(["event", "event", "event"]);
    expect(frames.every((frame) => frame.attemptId === "att-basic")).toBe(true);
    expect(frames.map((frame) => frame.event.seq)).toEqual([1, 2, 3]);
    expect(frames[0]!.event).toEqual({ seq: 1, type: "started" });
    expect(frames[1]!.event).toEqual({ seq: 2, type: "text-delta", delta: "你好" });
    expect(frames[2]!.event).toMatchObject({
      seq: 3, type: "final", threadId: "ct_stream_test_thread",
      assistantMessageId: "assistant-1", turnId: "turn-1", finishKind: "stop",
    });
    expect(frames[2]!.event.threadId).toBe("ct_stream_test_thread");
    expect(frames[2]!.event).not.toHaveProperty("apiKey");
    expect(frames[2]!.event).not.toHaveProperty("extra");
    expect(raw).not.toContain("leak-me");
    expect(raw).not.toContain("also-secret");
    expect(raw).not.toContain("private chain of thought");
    expect(raw).not.toContain(p.token);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ requestId: "req-basic", delivery: "desktop-pet", text: "你好，流式测试" });
    expect(signals[0]!.aborted).toBe(false);
    expect(stream.readers).toHaveLength(1);
    expect(stream.readers[0]!.closed).toBe(1);
    expect(stream.cancelCalls).toEqual([]);
  });

  it("whitelists final.threadId (bounded ct_ id) and rejects missing or unsafe threadId without a pseudo-final", async () => {
    const badThreadIds: unknown[] = [
      undefined, "", 7, "thread-no-prefix", "ct_bad thread", "ct_bad\nthread", "ct_bad\u0000thread",
      "ct_" + "x".repeat(126),
    ];
    // An invalid first page is a clean 502 JSON; nothing is guessed or forwarded.
    for (const threadId of badThreadIds) {
      const stream = makeFakeStream("att-bad-thread");
      stream.append({ type: "started" });
      stream.append({ ...finalEvent(), threadId });
      stream.finish();
      const p = await startPresence({ streamChat: async () => stream.handle() });
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody()));
      expect(got.status, JSON.stringify(threadId)).toBe(502);
      expect(got.json).toMatchObject({ ok: false, error: { code: "STREAM_UNAVAILABLE" } });
      expect(got.text).not.toContain('"type":"event"');
      await waitFor(() => stream.readers[0]!.closed === 1);
      expect(stream.cancelCalls).toEqual([]);
    }

    // After headers: a bad threadId is a terminal stream-error, never emitted as an event.
    const live = makeFakeStream("att-live-bad-thread");
    live.append({ type: "started" });
    const p = await startPresence({ streamChat: async () => live.handle(), streamPollIntervalMs: 5 });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    expect(response.status).toBe(200);
    const reader = new NdjsonReader(response);
    expect((await reader.next())?.event).toEqual({ seq: 1, type: "started" });
    live.append(finalEvent({ threadId: "ct_forged\nthread" }));
    live.finish();
    const rest = await reader.rest();
    expect(rest).toEqual([{ type: "stream-error", attemptId: "att-live-bad-thread", code: "STREAM_INVALID" }]);
    expect(rest.some((frame) => frame.type === "event")).toBe(false);

    // The 128-char bound is inclusive and the field survives whitelist reserialization.
    const longest = "ct_" + "a".repeat(125);
    expect(longest).toHaveLength(128);
    const boundary = makeFakeStream("att-thread-boundary");
    boundary.append({ type: "started" });
    boundary.append(finalEvent({ threadId: longest }));
    boundary.finish();
    const pb = await startPresence({ streamChat: async () => boundary.handle() });
    const got = await readNdjson(await postJson(pb.baseUrl, "/v1/chat/stream", pb.token, chatBody()));
    expect(got.status).toBe(200);
    expect(got.frames[1]!.event).toMatchObject({ type: "final", threadId: longest });
  });

  it("streams live events incrementally and ends only after the sticky terminal read yields no more events", async () => {
    const stream = makeFakeStream("att-live");
    const signals: AbortSignal[] = [];
    const p = await startPresence({
      streamChat: async (_input, signal) => {
        signals.push(signal);
        stream.append({ type: "started" });
        return stream.handle();
      },
      streamPollIntervalMs: 5,
    });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    expect(response.status).toBe(200);
    const reader = new NdjsonReader(response);
    expect(await reader.next()).toEqual({ type: "event", attemptId: "att-live", event: { seq: 1, type: "started" } });

    const pending = reader.next();
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(settled).toBe(false);

    stream.append({ type: "text-delta", delta: "实时" });
    stream.append({ type: "text-delta", delta: "分块" });
    expect(await pending).toEqual({ type: "event", attemptId: "att-live", event: { seq: 2, type: "text-delta", delta: "实时" } });
    expect(await reader.next()).toEqual({ type: "event", attemptId: "att-live", event: { seq: 3, type: "text-delta", delta: "分块" } });

    stream.append(finalEvent());
    stream.finish();
    stream.resolveDone();
    expect(await reader.next()).toMatchObject({
      type: "event", attemptId: "att-live",
      event: { seq: 4, type: "final", threadId: "ct_stream_test_thread", assistantMessageId: "assistant-1" },
    });
    expect(await reader.next()).toBeNull();
    expect(signals[0]!.aborted).toBe(false);
    await waitFor(() => stream.readers[0]!.closed === 1);
    expect(stream.cancelCalls).toEqual([]);
    const cancel = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-live" }));
    expect(cancel.status).toBe(404);
    expect(cancel.json.error.code).toBe("CANCEL_NOT_FOUND");
  });

  it("drains terminal histories larger than one read page with every seq exactly once", async () => {
    const stream = makeFakeStream("att-pages");
    const deltas = 300; // > 2 * the 128-event read page; the terminal flag stays true while paging.
    stream.append({ type: "started" });
    for (let i = 1; i <= deltas; i += 1) stream.append({ type: "text-delta", delta: `d${i}` });
    stream.append(finalEvent());
    stream.finish();
    const p = await startPresence({ streamChat: async () => stream.handle(), streamPollIntervalMs: 5 });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const { frames } = await readNdjson(response);
    expect(frames).toHaveLength(deltas + 2);
    expect(frames.map((frame) => frame.event.seq)).toEqual(Array.from({ length: deltas + 2 }, (_, i) => i + 1));
    expect(new Set(frames.map((frame) => frame.event.seq)).size).toBe(deltas + 2);
    expect(frames[0]!.event).toEqual({ seq: 1, type: "started" });
    expect(frames.slice(1, -1).map((frame) => frame.event.delta)).toEqual(Array.from({ length: deltas }, (_, i) => `d${i + 1}`));
    expect(frames[frames.length - 1]!.event).toMatchObject({ seq: deltas + 2, type: "final" });
    await waitFor(() => stream.readers[0]!.closed === 1);
    expect(stream.cancelCalls).toEqual([]);
  });

  it("maps streamChat coded failures to safe HTTP statuses and generic failures to redacted 502", async () => {
    const conflict = await startPresence({
      streamChat: async () => { throw Object.assign(new Error("internal detail SHOULD_NOT_LEAK"), { code: "STREAM_CONFLICT" }); },
    });
    const conflictResponse = await readJson(await postJson(conflict.baseUrl, "/v1/chat/stream", conflict.token, chatBody()));
    expect(conflictResponse.status).toBe(409);
    expect(conflictResponse.json).toMatchObject({ ok: false, error: { code: "STREAM_CONFLICT" } });
    expect(conflictResponse.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(conflictResponse.text).not.toContain("SHOULD_NOT_LEAK");
    expect(conflictResponse.text).not.toContain("internal detail");

    const capacity = await startPresence({
      streamChat: async () => { throw Object.assign(new Error("capacity raw text"), { code: "STREAM_CAPACITY" }); },
    });
    const capacityResponse = await readJson(await postJson(capacity.baseUrl, "/v1/chat/stream", capacity.token, chatBody()));
    expect(capacityResponse.status).toBe(503);
    expect(capacityResponse.json.error.code).toBe("STREAM_CAPACITY");
    expect(capacityResponse.text).not.toContain("capacity raw text");

    let secret = "";
    const generic = await startPresence({
      streamChat: async () => { throw new Error(`provider exploded: Bearer ${secret} C:\\private\\secret-file.txt`); },
    });
    secret = generic.token;
    const genericResponse = await readJson(await postJson(generic.baseUrl, "/v1/chat/stream", generic.token, chatBody()));
    expect(genericResponse.status).toBe(502);
    expect(genericResponse.json).toMatchObject({ ok: false, error: { code: "STREAM_UNAVAILABLE" } });
    expect(genericResponse.text).not.toContain(generic.token);
    expect(genericResponse.text).not.toContain("provider exploded");
    expect(genericResponse.text).not.toContain("secret-file");
    const logs = JSON.stringify(generic.logs);
    expect(logs).not.toContain(generic.token);
    expect(logs).not.toContain("secret-file.txt");
  });

  it("maps initial gap/expired/unknown gap reads to 409/409/404 JSON without a pseudo-final", async () => {
    const cases: Array<[string, number, string]> = [
      ["STREAM_GAP", 409, "STREAM_GAP"],
      ["STREAM_EXPIRED", 409, "STREAM_EXPIRED"],
      ["STREAM_ODD", 404, "STREAM_NOT_FOUND"],
    ];
    for (const [gap, status, code] of cases) {
      const stream = makeFakeStream("att-gap");
      stream.gap = gap;
      const p = await startPresence({ streamChat: async () => stream.handle() });
      const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
      const got = await readJson(response);
      expect(got.status, gap).toBe(status);
      expect(got.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(got.json).toMatchObject({ ok: false, error: { code } });
      expect(got.text).not.toContain('"type":"final"');
      expect(stream.readers[0]!.closed).toBe(1);
      expect(stream.cancelCalls).toEqual([]);
    }
  });

  it("rejects an invalid handle before committing 200 and closes any valid handle on invalid first pages", async () => {
    const invalidHandles: unknown[] = [
      null,
      { attemptId: "bad$id", readSince: () => ({ events: [] }) },
      { attemptId: "att-ok", readSince: "not a function" },
      { attemptId: "att-ok", readSince: () => ({ events: [] }), cancel: "not a function" },
    ];
    for (const handle of invalidHandles) {
      const p = await startPresence({ streamChat: async () => handle as DesktopChatStreamHandle });
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody()));
      expect(got.status).toBe(502);
      expect(got.json).toMatchObject({ ok: false, error: { code: "STREAM_UNAVAILABLE" } });
      expect(got.headers.get("content-type")).toBe("application/json; charset=utf-8");
      expect(got.text).not.toContain('"type":"event"');
    }

    let closed = 0;
    const badSeq = {
      attemptId: "att-bad-seq",
      readSince: () => ({ events: [{ seq: 2, type: "started" }], terminal: true, nextSeq: 2 }),
      close: () => { closed += 1; },
    };
    const p2 = await startPresence({ streamChat: async () => badSeq });
    const got = await readJson(await postJson(p2.baseUrl, "/v1/chat/stream", p2.token, chatBody()));
    expect(got.status).toBe(502);
    expect(got.json.error.code).toBe("STREAM_UNAVAILABLE");
    expect(closed).toBe(1);
  });

  it("latches terminal and ends cleanly when a host reports it only once before empty non-terminal pages", async () => {
    let reads = 0;
    let closed = 0;
    const handle: DesktopChatStreamHandle = {
      attemptId: "att-latch",
      readSince: (afterSeq) => {
        reads += 1;
        if (reads === 1) {
          return {
            events: [
              { seq: 1, type: "started" },
              { seq: 2, type: "text-delta", delta: "x" },
              { seq: 3, type: "final", threadId: "ct_latch_thread", assistantMessageId: "a1", turnId: "t1", finishKind: "stop" },
            ],
            nextSeq: 3,
            terminal: true,
            gap: null,
          };
        }
        return { events: [], nextSeq: afterSeq, terminal: false, gap: null };
      },
      close: () => { closed += 1; },
    };
    const p = await startPresence({ streamChat: async () => handle, streamPollIntervalMs: 5 });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const { frames } = await readNdjson(response);
    expect(frames.map((frame) => frame.event.seq)).toEqual([1, 2, 3]);
    expect(frames[2]!.event.type).toBe("final");
    expect(frames[2]!.event.threadId).toBe("ct_latch_thread");
    expect(closed).toBe(1);
    expect(reads).toBe(2);
  });
});

describe("desktop chat stream transport: GET resume and gaps", () => {
  it("resumes only the missing suffix after afterSeq (and defaults afterSeq to 0) without calling streamChat", async () => {
    const stream = makeFakeStream("att-resume");
    stream.append({ type: "started" });
    stream.append({ type: "text-delta", delta: "a" });
    stream.append({ type: "text-delta", delta: "b" });
    stream.append(finalEvent());
    stream.finish();
    let streamCalls = 0;
    const resumeArgs: Array<[string, number]> = [];
    const p = await startPresence({
      streamChat: async () => { streamCalls += 1; return stream.handle(); },
      resumeChatStream: (attemptId, afterSeq) => { resumeArgs.push([attemptId, afterSeq]); return stream.handle(); },
    });
    const response = await fetch(`${p.baseUrl}/v1/chat/stream/att-resume?afterSeq=2`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-accel-buffering")).toBe("no");
    const { frames } = await readNdjson(response);
    expect(frames.map((frame) => frame.event.seq)).toEqual([3, 4]);
    expect(frames[0]!.event).toEqual({ seq: 3, type: "text-delta", delta: "b" });
    expect(frames[1]!.event).toMatchObject({
      seq: 4, type: "final", threadId: "ct_stream_test_thread", assistantMessageId: "assistant-1",
    });
    expect(resumeArgs).toEqual([["att-resume", 2]]);
    expect(streamCalls).toBe(0);
    expect(stream.cancelCalls).toEqual([]);
    expect(stream.readers[0]!.closed).toBe(1);

    const again = await fetch(`${p.baseUrl}/v1/chat/stream/att-resume`, { headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000) });
    const replay = await readNdjson(again);
    expect(replay.frames.map((frame) => frame.event.seq)).toEqual([1, 2, 3, 4]);
    expect(resumeArgs).toEqual([["att-resume", 2], ["att-resume", 0]]);
    expect(streamCalls).toBe(0);
  });

  it("validates attemptId and bounded non-negative afterSeq before any resume lookup", async () => {
    const resumeArgs: Array<[string, number]> = [];
    const p = await startPresence({
      resumeChatStream: (attemptId, afterSeq) => { resumeArgs.push([attemptId, afterSeq]); return null; },
    });
    for (const raw of ["-1", "1.5", "abc", "", "9007199254740992", "10000000000000000"]) {
      const response = await fetch(`${p.baseUrl}/v1/chat/stream/att-1?afterSeq=${encodeURIComponent(raw)}`, {
        headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
      });
      const got = await readJson(response);
      expect(got.status, `afterSeq=${JSON.stringify(raw)}`).toBe(400);
      expect(got.json).toMatchObject({ ok: false, error: { code: "INVALID_SEQUENCE" } });
      expect(got.text).not.toContain(p.token);
    }
    for (const id of ["bad$id", "a".repeat(129), "%E0%A4%A", "a%2Fb"]) {
      const response = await fetch(`${p.baseUrl}/v1/chat/stream/${id}?afterSeq=0`, {
        headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
      });
      const got = await readJson(response);
      expect(got.status, `attemptId=${id}`).toBe(400);
      expect(got.json).toMatchObject({ ok: false, error: { code: "INVALID_ATTEMPT_ID" } });
    }
    expect(resumeArgs).toEqual([]);

    const boundary = await fetch(`${p.baseUrl}/v1/chat/stream/att-boundary?afterSeq=9007199254740991`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    });
    expect(boundary.status).toBe(404);
    expect(resumeArgs).toEqual([["att-boundary", 9007199254740991]]);
  });

  it("returns 404 STREAM_NOT_FOUND for null/unknown resume lookups or when resume is not attached", async () => {
    const noResume = await startPresence({ streamChat: async () => makeFakeStream("att-x").handle() });
    const missing = await readJson(await fetch(`${noResume.baseUrl}/v1/chat/stream/att-x?afterSeq=0`, {
      headers: authHeaders(noResume.token), signal: AbortSignal.timeout(10_000),
    }));
    expect(missing.status).toBe(404);
    expect(missing.json).toMatchObject({ ok: false, error: { code: "STREAM_NOT_FOUND" } });

    const withResume = await startPresence({ resumeChatStream: () => null });
    const unknown = await readJson(await fetch(`${withResume.baseUrl}/v1/chat/stream/att-nope?afterSeq=0`, {
      headers: authHeaders(withResume.token), signal: AbortSignal.timeout(10_000),
    }));
    expect(unknown.status).toBe(404);
    expect(unknown.json).toMatchObject({ ok: false, error: { code: "STREAM_NOT_FOUND" } });
  });

  it("maps resumed-handle initial gap/expired/unknown gaps and thrown STREAM_* errors to safe JSON errors", async () => {
    for (const [gap, status, code] of [
      ["STREAM_GAP", 409, "STREAM_GAP"],
      ["STREAM_EXPIRED", 409, "STREAM_EXPIRED"],
      ["STREAM_UNKNOWN_GAP", 404, "STREAM_NOT_FOUND"],
    ] as const) {
      const stream = makeFakeStream("att-resume-gap");
      stream.gap = gap;
      const p = await startPresence({ resumeChatStream: () => stream.handle() });
      const got = await readJson(await fetch(`${p.baseUrl}/v1/chat/stream/att-resume-gap?afterSeq=1`, {
        headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
      }));
      expect(got.status, gap).toBe(status);
      expect(got.json).toMatchObject({ ok: false, error: { code } });
      expect(got.text).not.toContain('"type":"final"');
      expect(stream.readers[0]!.closed).toBe(1);
    }

    const throwing: DesktopChatStreamHandle = {
      attemptId: "att-resume-throw",
      readSince: () => { throw Object.assign(new Error("raw expiry details"), { code: "STREAM_EXPIRED" }); },
    };
    const pThrow = await startPresence({ resumeChatStream: () => throwing });
    const thrown = await readJson(await fetch(`${pThrow.baseUrl}/v1/chat/stream/att-resume-throw?afterSeq=0`, {
      headers: authHeaders(pThrow.token), signal: AbortSignal.timeout(10_000),
    }));
    expect(thrown.status).toBe(409);
    expect(thrown.json).toMatchObject({ ok: false, error: { code: "STREAM_EXPIRED" } });
    expect(thrown.text).not.toContain("raw expiry details");
  });

  it("emits a terminal stream-error frame when a gap appears after streaming started (never a fake final)", async () => {
    for (const [gap, expectedCode] of [
      ["STREAM_GAP", "STREAM_GAP"],
      ["STREAM_EXPIRED", "STREAM_EXPIRED"],
      ["STREAM_ODD", "STREAM_GAP"],
    ] as const) {
      const stream = makeFakeStream(`att-live-gap-${gap.toLowerCase()}`);
      stream.append({ type: "started" });
      const p = await startPresence({ resumeChatStream: () => stream.handle(), streamPollIntervalMs: 5 });
      const response = await fetch(`${p.baseUrl}/v1/chat/stream/${stream.attemptId}?afterSeq=0`, {
        headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      const reader = new NdjsonReader(response);
      expect((await reader.next())?.event).toEqual({ seq: 1, type: "started" });
      stream.gap = gap;
      const rest = await reader.rest();
      expect(rest, gap).toEqual([{ type: "stream-error", attemptId: stream.attemptId, code: expectedCode }]);
      expect(rest.some((frame) => frame.type === "event" && frame.event.type === "final")).toBe(false);
      await waitFor(() => stream.readers[0]!.closed === 1);
      expect(stream.cancelCalls).toEqual([]);
    }
  });

  it("stops with stream-error STREAM_INVALID on duplicate/jumping seq after headers (no duplicate line)", async () => {
    let closed = 0;
    const pages: DesktopChatStreamReadResult[] = [
      {
        events: [{ seq: 1, type: "started" }, { seq: 2, type: "text-delta", delta: "ok" }],
        nextSeq: 2,
        terminal: false,
        gap: null,
      },
      {
        events: [{ seq: 2, type: "text-delta", delta: "duplicate" }],
        nextSeq: 2,
        terminal: false,
        gap: null,
      },
    ];
    const handle: DesktopChatStreamHandle = {
      attemptId: "att-dup",
      readSince: () => pages.shift() ?? { events: [], nextSeq: 2, terminal: false, gap: null },
      done: new Promise<void>(() => {}),
      close: () => { closed += 1; },
    };
    const p = await startPresence({ streamChat: async () => handle, streamPollIntervalMs: 5 });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const { frames } = await readNdjson(response);
    const eventFrames = frames.filter((frame) => frame.type === "event");
    expect(eventFrames.map((frame) => frame.event.seq)).toEqual([1, 2]);
    expect(eventFrames.map((frame) => frame.event.delta)).toEqual([undefined, "ok"]);
    expect(frames[frames.length - 1]).toEqual({ type: "stream-error", attemptId: "att-dup", code: "STREAM_INVALID" });
    expect(closed).toBe(1);
  });
});

describe("desktop chat stream transport: explicit cancel and registry", () => {
  it("POST /v1/chat/cancel cancels only the target active attempt with owner_cancelled", async () => {
    const a = makeFakeStream("att-cancel-a");
    const b = makeFakeStream("att-cancel-b");
    a.append({ type: "started" });
    b.append({ type: "started" });
    const p = await startPresence({
      streamChat: async (input) => (input.requestId === "req-a" ? a : b).handle(),
      streamPollIntervalMs: 5,
    });
    const responseA = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-a" }));
    const responseB = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-b" }));
    const readerA = new NdjsonReader(responseA);
    const readerB = new NdjsonReader(responseB);
    expect((await readerA.next())?.attemptId).toBe("att-cancel-a");
    expect((await readerB.next())?.attemptId).toBe("att-cancel-b");

    const cancel = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-cancel-a" }));
    expect(cancel.status).toBe(200);
    expect(cancel.json).toEqual({ ok: true });
    expect(cancel.headers.get("cache-control")).toBe("no-store");
    expect(a.cancelCalls).toEqual(["owner_cancelled"]);
    expect(b.cancelCalls).toEqual([]);
    expect(a.readers[0]!.closed).toBe(0);
    expect(b.readers[0]!.closed).toBe(0);

    b.append({ type: "text-delta", delta: "still running" });
    b.append(finalEvent());
    b.finish();
    b.resolveDone();
    const restB = await readerB.rest();
    expect(restB.map((frame) => frame.event.seq)).toEqual([2, 3]);
    expect(restB[1]!.event).toMatchObject({
      type: "final", threadId: "ct_stream_test_thread", assistantMessageId: "assistant-1",
    });
    expect(b.cancelCalls).toEqual([]);

    a.append({ type: "cancelled", reasonCode: "owner_cancelled" });
    a.finish();
    a.resolveDone();
    const restA = await readerA.rest();
    expect(restA).toEqual([{ type: "event", attemptId: "att-cancel-a", event: { seq: 2, type: "cancelled", reasonCode: "owner_cancelled" } }]);
    expect(a.cancelCalls).toEqual(["owner_cancelled"]);
    await waitFor(() => a.readers[0]!.closed === 1 && b.readers[0]!.closed === 1);
  });

  it("rejects unknown, terminal, malformed and non-cancellable cancel requests without touching handles", async () => {
    const stream = makeFakeStream("att-terminal-cancel");
    stream.append({ type: "started" });
    stream.append(finalEvent());
    stream.finish();
    const p = await startPresence({ streamChat: async () => stream.handle(), streamPollIntervalMs: 5 });
    const ok = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    await ok.text();
    await waitFor(() => stream.readers[0]!.closed === 1);

    for (const attemptId of ["att-missing", "att-terminal-cancel"]) {
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId }));
      expect(got.status, attemptId).toBe(404);
      expect(got.json).toMatchObject({ ok: false, error: { code: "CANCEL_NOT_FOUND" } });
    }
    expect(stream.cancelCalls).toEqual([]);

    for (const body of [
      null,
      [],
      { attemptId: "att-terminal-cancel", reasonCode: "session_closed" },
      { attemptId: "att-terminal-cancel", action: "close" },
      { attemptId: "bad$" },
      { attemptId: 7 },
      { foo: "bar" },
    ]) {
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, body));
      expect(got.status, JSON.stringify(body)).toBe(400);
      expect(got.json).toMatchObject({ ok: false, error: { code: "INVALID_CANCEL" } });
    }
    const malformed = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, "{bad"));
    expect(malformed.status).toBe(400);
    expect(malformed.json.error.code).toBe("INVALID_JSON");
    const oversized = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-x", padding: "x".repeat(9000) }));
    expect(oversized.status).toBe(413);
    expect(oversized.json.error.code).toBe("BODY_TOO_LARGE");
    expect(stream.cancelCalls).toEqual([]);

    const noCancel = makeFakeStream("att-no-cancel");
    noCancel.append({ type: "started" });
    const p2 = await startPresence({
      streamChat: async () => {
        const full = noCancel.handle();
        return { attemptId: full.attemptId, readSince: full.readSince, done: full.done, close: full.close };
      },
      streamPollIntervalMs: 5,
    });
    const live = await postJson(p2.baseUrl, "/v1/chat/stream", p2.token, chatBody());
    const reader = new NdjsonReader(live);
    expect((await reader.next())?.event.type).toBe("started");
    const got = await readJson(await postJson(p2.baseUrl, "/v1/chat/cancel", p2.token, { attemptId: "att-no-cancel" }));
    expect(got.status).toBe(404);
    expect(got.json.error.code).toBe("CANCEL_NOT_FOUND");
    await reader.cancel();
  });

  it("is idempotent on repeated cancel successes and maps CANCEL_NOT_FOUND/CANCEL_CONFLICT/CANCEL_UNAVAILABLE safely", async () => {
    const idem = makeFakeStream("att-cancel-idem");
    idem.append({ type: "started" });
    idem.cancelImpl = () => ({ cancelled: false, alreadyCancelled: true });
    const p = await startPresence({ streamChat: async () => idem.handle(), streamPollIntervalMs: 5 });
    const live = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const reader = new NdjsonReader(live);
    await reader.next();
    for (let i = 0; i < 2; i += 1) {
      const got = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-cancel-idem" }));
      expect(got.status).toBe(200);
      expect(got.json).toEqual({ ok: true });
    }
    expect(idem.cancelCalls).toEqual(["owner_cancelled", "owner_cancelled"]);
    await reader.cancel();
    await waitFor(() => idem.readers[0]!.closed === 1);

    const conflict = makeFakeStream("att-cancel-conflict");
    conflict.append({ type: "started" });
    conflict.cancelImpl = () => { throw Object.assign(new Error("raw conflict detail"), { code: "CANCEL_CONFLICT" }); };
    const pConflict = await startPresence({ streamChat: async () => conflict.handle(), streamPollIntervalMs: 5 });
    const liveConflict = await postJson(pConflict.baseUrl, "/v1/chat/stream", pConflict.token, chatBody());
    const readerConflict = new NdjsonReader(liveConflict);
    await readerConflict.next();
    const gotConflict = await readJson(await postJson(pConflict.baseUrl, "/v1/chat/cancel", pConflict.token, { attemptId: "att-cancel-conflict" }));
    expect(gotConflict.status).toBe(409);
    expect(gotConflict.json).toMatchObject({ ok: false, error: { code: "CANCEL_CONFLICT" } });
    expect(gotConflict.text).not.toContain("raw conflict detail");
    await readerConflict.cancel();
    await waitFor(() => conflict.readers[0]!.closed === 1);

    const gone = makeFakeStream("att-cancel-gone");
    gone.append({ type: "started" });
    gone.cancelImpl = () => { throw Object.assign(new Error("gone raw"), { code: "CANCEL_NOT_FOUND" }); };
    const pGone = await startPresence({ streamChat: async () => gone.handle(), streamPollIntervalMs: 5 });
    const liveGone = await postJson(pGone.baseUrl, "/v1/chat/stream", pGone.token, chatBody());
    const readerGone = new NdjsonReader(liveGone);
    await readerGone.next();
    for (let i = 0; i < 2; i += 1) {
      const got = await readJson(await postJson(pGone.baseUrl, "/v1/chat/cancel", pGone.token, { attemptId: "att-cancel-gone" }));
      expect(got.status).toBe(404);
      expect(got.json).toMatchObject({ ok: false, error: { code: "CANCEL_NOT_FOUND" } });
      expect(got.text).not.toContain("gone raw");
    }
    expect(gone.cancelCalls).toHaveLength(1);
    await readerGone.cancel();
    await waitFor(() => gone.readers[0]!.closed === 1);

    let secret = "";
    const boom = makeFakeStream("att-cancel-boom");
    boom.append({ type: "started" });
    boom.cancelImpl = () => { throw new Error(`cancel failed: Bearer ${secret} C:\\private\\cancel.txt`); };
    const pBoom = await startPresence({ streamChat: async () => boom.handle(), streamPollIntervalMs: 5 });
    secret = pBoom.token;
    const liveBoom = await postJson(pBoom.baseUrl, "/v1/chat/stream", pBoom.token, chatBody());
    const readerBoom = new NdjsonReader(liveBoom);
    await readerBoom.next();
    const gotBoom = await readJson(await postJson(pBoom.baseUrl, "/v1/chat/cancel", pBoom.token, { attemptId: "att-cancel-boom" }));
    expect(gotBoom.status).toBe(502);
    expect(gotBoom.json).toMatchObject({ ok: false, error: { code: "CANCEL_UNAVAILABLE" } });
    expect(gotBoom.text).not.toContain(pBoom.token);
    expect(gotBoom.text).not.toContain("cancel failed");
    const boomLogs = JSON.stringify(pBoom.logs);
    expect(boomLogs).not.toContain(pBoom.token);
    expect(boomLogs).not.toContain("cancel.txt");
    await readerBoom.cancel();
    await waitFor(() => boom.readers[0]!.closed === 1);
  });
});

describe("desktop chat stream transport: disconnect, concurrency and cleanup", () => {
  it("on client disconnect only stops the writer: no cancel, signal stays live, attempt stays cancellable and GET resumes it", async () => {
    const stream = makeFakeStream("att-disconnect");
    stream.append({ type: "started" });
    let streamCalls = 0;
    const signals: AbortSignal[] = [];
    const p = await startPresence({
      streamChat: async (_input, signal) => { streamCalls += 1; signals.push(signal); return stream.handle(); },
      resumeChatStream: (attemptId, afterSeq) => (attemptId === "att-disconnect" ? stream.handle() : null),
      streamPollIntervalMs: 5,
    });
    const controller = new AbortController();
    const response = await fetch(`${p.baseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: { ...authHeaders(p.token), "Content-Type": "application/json" },
      body: JSON.stringify(chatBody()),
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    const reader = new NdjsonReader(response);
    expect((await reader.next())?.event).toEqual({ seq: 1, type: "started" });
    controller.abort();
    await reader.cancel();
    await waitFor(() => stream.readers[0]!.closed === 1);
    expect(stream.cancelCalls).toEqual([]);
    expect(streamCalls).toBe(1);
    expect(signals[0]!.aborted).toBe(false);

    // The active registry survives the disconnect: an explicit cancel is still accepted.
    const cancel = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-disconnect" }));
    expect(cancel.status).toBe(200);
    expect(stream.cancelCalls).toEqual(["owner_cancelled"]);

    stream.append({ type: "text-delta", delta: "after-disconnect" });
    stream.append(finalEvent());
    stream.finish();
    stream.resolveDone();
    const resumeResponse = await fetch(`${p.baseUrl}/v1/chat/stream/att-disconnect?afterSeq=1`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    });
    expect(resumeResponse.status).toBe(200);
    const resumed = await readNdjson(resumeResponse);
    expect(resumed.frames.map((frame) => frame.event.seq)).toEqual([2, 3]);
    expect(resumed.frames[0]!.event).toEqual({ seq: 2, type: "text-delta", delta: "after-disconnect" });
    expect(resumed.frames[1]!.event).toMatchObject({
      seq: 3, type: "final", threadId: "ct_stream_test_thread", assistantMessageId: "assistant-1",
    });
    expect(streamCalls).toBe(1);
    expect(stream.cancelCalls).toEqual(["owner_cancelled"]);
    expect(stream.readers).toHaveLength(2);
    await waitFor(() => stream.readers[1]!.closed === 1);
  });

  it("keeps two concurrent attempts isolated in frames and explicit cancellation", async () => {
    const a = makeFakeStream("att-concurrent-a");
    const b = makeFakeStream("att-concurrent-b");
    a.append({ type: "started" });
    b.append({ type: "started" });
    const p = await startPresence({
      streamChat: async (input) => (input.requestId === "req-ca" ? a : b).handle(),
      streamPollIntervalMs: 5,
    });
    const responseA = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-ca", text: "甲" }));
    const responseB = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-cb", text: "乙" }));
    const readerA = new NdjsonReader(responseA);
    const readerB = new NdjsonReader(responseB);
    const [firstA, firstB] = await Promise.all([readerA.next(), readerB.next()]);
    expect(firstA?.attemptId).toBe("att-concurrent-a");
    expect(firstB?.attemptId).toBe("att-concurrent-b");

    const cancel = await readJson(await postJson(p.baseUrl, "/v1/chat/cancel", p.token, { attemptId: "att-concurrent-a" }));
    expect(cancel.status).toBe(200);
    expect(a.cancelCalls).toEqual(["owner_cancelled"]);
    expect(b.cancelCalls).toEqual([]);

    a.append({ type: "cancelled", reasonCode: "owner_cancelled" });
    a.finish();
    a.resolveDone();
    b.append({ type: "text-delta", delta: "乙的正文" });
    b.append(finalEvent({ assistantMessageId: "assistant-b" }));
    b.finish();
    b.resolveDone();
    const [restA, restB] = await Promise.all([readerA.rest(), readerB.rest()]);
    expect(restA).toEqual([{ type: "event", attemptId: "att-concurrent-a", event: { seq: 2, type: "cancelled", reasonCode: "owner_cancelled" } }]);
    expect(restB.map((frame) => frame.attemptId)).toEqual(["att-concurrent-b", "att-concurrent-b"]);
    expect(restB.map((frame) => frame.event.seq)).toEqual([2, 3]);
    expect(restB[1]!.event).toMatchObject({
      type: "final", threadId: "ct_stream_test_thread", assistantMessageId: "assistant-b",
    });
    expect(JSON.stringify([...restA, ...restB])).not.toContain(p.token);
  });

  it("leaves /v1/carrier/* early-404, existing JSON /v1/chat unchanged, and unknown stream methods as 404 JSON", async () => {
    const chats: DesktopChatRequest[] = [];
    const p = await startPresence({
      chat: async (input) => { chats.push(input); return { threadId: "t", assistantId: "a", text: "普通回复" }; },
      streamChat: async () => { throw new Error("streamChat must not be called by /v1/chat"); },
    });
    for (const [method, path] of [["GET", "/v1/carrier/status"], ["POST", "/v1/carrier/invoke"]] as const) {
      const response = await fetch(`${p.baseUrl}${path}`, {
        method,
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: "{}" } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status, `${method} ${path}`).toBe(404);
      const got = await response.json() as { ok: boolean; error: { code: string } };
      expect(got).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
    }
    // Gate1 P1-1b: the retired proposal write path is 410 before auth for any method/credential
    // and never reaches the ordinary chat callback.
    for (const [method, bearer] of [["POST", p.token], ["POST", null], ["GET", p.token]] as const) {
      const response = await fetch(`${p.baseUrl}/v1/chat/proposal`, {
        method,
        headers: { "Content-Type": "application/json", ...(bearer ? authHeaders(bearer) : {}) },
        ...(method === "POST" ? { body: JSON.stringify({ messageId: "cm_any", decision: "save" }) } : {}),
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status, `${method} /v1/chat/proposal`).toBe(410);
      expect(await response.json()).toMatchObject({ ok: false, error: { code: "DESKTOP_PROPOSAL_WRITE_RETIRED" } });
    }
    const ordinary = await readJson(await postJson(p.baseUrl, "/v1/chat", p.token, chatBody({ requestId: "req-ordinary" })));
    expect(ordinary.status).toBe(200);
    expect(ordinary.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(ordinary.json).toEqual({ ok: true, turn: { threadId: "t", assistantId: "a", text: "普通回复" } });
    expect(chats).toHaveLength(1);
    const wrongMethod = await readJson(await fetch(`${p.baseUrl}/v1/chat/stream`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    }));
    expect(wrongMethod.status).toBe(404);
    expect(wrongMethod.json.error.code).toBe("NOT_FOUND");
  });

  it("bounds a stalled client with the backpressure timeout, closes only the reader, never cancels, and still allows full resume", async () => {
    const stream = makeFakeStream("att-slow");
    stream.append({ type: "started" });
    stream.append({ type: "text-delta", delta: "one" });
    stream.append({ type: "text-delta", delta: "two" });
    stream.append(finalEvent());
    stream.finish();
    const p = await startPresence({
      streamChat: async () => stream.handle(),
      resumeChatStream: () => stream.handle(),
      streamPollIntervalMs: 5,
      streamWriteTimeoutMs: 40,
    });
    const originalWrite = ServerResponse.prototype.write;
    let streamWrites = 0;
    (ServerResponse.prototype as any).write = function (this: ServerResponse, ...args: any[]) {
      const requestUrl = (this as unknown as { req?: { url?: string } }).req?.url;
      if (requestUrl === "/v1/chat/stream" && this.statusCode === 200) {
        streamWrites += 1;
        if (streamWrites > 1) return false; // never drains: simulate a client that stopped reading
      }
      return (originalWrite as (...writeArgs: any[]) => boolean).apply(this, args);
    };
    try {
      const response = await fetch(`${p.baseUrl}/v1/chat/stream`, {
        method: "POST",
        headers: { ...authHeaders(p.token), "Content-Type": "application/json" },
        body: JSON.stringify(chatBody()),
        signal: AbortSignal.timeout(10_000),
      });
      expect(response.status).toBe(200);
      const ended = await response.text().then((text) => ({ rejected: false, text }), () => ({ rejected: true, text: "" }));
      expect(ended.text).not.toContain('"type":"final"');
      await waitFor(() => stream.readers[0]!.closed === 1);
      expect(streamWrites).toBeGreaterThanOrEqual(2);
      expect(stream.cancelCalls).toEqual([]);
    } finally {
      (ServerResponse.prototype as any).write = originalWrite;
    }
    const resumed = await fetch(`${p.baseUrl}/v1/chat/stream/att-slow?afterSeq=0`, {
      headers: authHeaders(p.token), signal: AbortSignal.timeout(10_000),
    });
    expect(resumed.status).toBe(200);
    const { frames } = await readNdjson(resumed);
    expect(frames.map((frame) => frame.event.seq)).toEqual([1, 2, 3, 4]);
    expect(stream.cancelCalls).toEqual([]);
    await waitFor(() => stream.readers[1]!.closed === 1);
  });

  it("stop() wakes active writers, closes readers without cancel, and never leaks timers across attempts", async () => {
    const stream = makeFakeStream("att-stop");
    stream.append({ type: "started" });
    const p = await startPresence({ streamChat: async () => stream.handle(), streamPollIntervalMs: 1_000 });
    const response = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const reader = new NdjsonReader(response);
    expect((await reader.next())?.event.seq).toBe(1);
    const stopStarted = Date.now();
    await p.exporter.stop();
    expect(Date.now() - stopStarted).toBeLessThan(2_000);
    await waitFor(() => stream.readers[0]!.closed === 1);
    expect(stream.cancelCalls).toEqual([]);
    await reader.cancel();
  });

  it("aborts the streamChat signal only before hand-off when the client disappears during start", async () => {
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const p = await startPresence({
      streamChat: async (_input, signal) => {
        signals.push(signal);
        await gate;
        return makeFakeStream("att-pre-handoff").handle();
      },
    });
    const controller = new AbortController();
    const request = fetch(`${p.baseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: { ...authHeaders(p.token), "Content-Type": "application/json" },
      body: JSON.stringify(chatBody()),
      signal: controller.signal,
    }).catch(() => null);
    await waitFor(() => signals.length === 1);
    expect(signals[0]!.aborted).toBe(false);
    controller.abort();
    await waitFor(() => signals[0]!.aborted === true);
    release();
    expect(await request).toBeNull();
  });

  it("never puts the live Bearer token into NDJSON frames, error bodies or warning logs", async () => {
    let attempt = 0;
    let tokenForFailure = "";
    const p = await startPresence({
      streamChat: async () => {
        attempt += 1;
        if (attempt === 1) {
          const stream = makeFakeStream("att-safe");
          stream.append({ type: "started", authorization: `Bearer ${tokenForFailure}`, token: tokenForFailure, headers: { authorization: tokenForFailure } });
          stream.append({ type: "text-delta", delta: "safe" });
          stream.append(finalEvent());
          stream.finish();
          return stream.handle();
        }
        throw new Error(`upstream rejected Bearer ${tokenForFailure}`);
      },
    });
    tokenForFailure = p.token;
    const okResponse = await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody());
    const okText = await okResponse.text();
    expect(okResponse.status).toBe(200);
    expect(okText).not.toContain(p.token);
    expect(okText).not.toContain("authorization");
    expect(okText).not.toContain('"headers"');

    const failed = await readJson(await postJson(p.baseUrl, "/v1/chat/stream", p.token, chatBody({ requestId: "req-safe-2" })));
    expect(failed.status).toBe(502);
    expect(failed.text).not.toContain(p.token);
    expect(JSON.stringify(p.logs)).not.toContain(p.token);

    const unauthorized = await fetch(`${p.baseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: { Authorization: `Bearer ${p.token}-wrong`, "Content-Type": "application/json" },
      body: JSON.stringify(chatBody()),
      signal: AbortSignal.timeout(10_000),
    });
    const unauthorizedText = await unauthorized.text();
    expect(unauthorized.status).toBe(401);
    expect(unauthorizedText).not.toContain(p.token);
  });
});
