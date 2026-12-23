/**
 * Phase II P3 real-provider tool-loop dispatch seam — Direct conversation wiring.
 *
 * The host only attaches `contextV2.toolLoopRunner` when companion-v2.json is enabled and
 * `toolLoop.enabled === true` (the same literal switch that constructs CompanionToolLoopRunner).
 * With it, `askContextV2` tries `runner.runTurn({text, signal})` before streamLlmText and returns
 * its text as a normal committed CompanionReply; every non-success falls through unchanged.
 * Without it the pre-existing path is untouched.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HomeService } from "../src/app/home-service.ts";
import type { CompanionContextV2Options } from "../src/app/companion-context-adapter.ts";
import { createCharEstimateCounter, type ContextTokenBudget } from "../src/app/companion-context.ts";
import { companionToolLoopSessionId } from "../src/app/companion-inquiry.ts";
import { CompanionAttemptStore } from "../src/storage/companion-attempt-store.ts";
import { CompanionSelfStore } from "../src/storage/companion-self-store.ts";
import { CompanionStore } from "../src/storage/companion-store.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import {
  CompanionTurnCancellationRegistry,
  CompanionTurnStreamBroker,
} from "../src/app/companion-stream-broker.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";

const OWNER = "owner-tool-loop-dispatch";
const SIGNAL = new AbortController().signal;
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-tld", principal: { kind: "owner", id: "human-tld" } };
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
}

function openHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "sf-tool-loop-dispatch-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const storage = SqliteStorage.open({ dataDir: dir, lock: false, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const store = new CompanionStore(storage.controlDb);
  store.configure({ modelRef: "test/one", allowContext: true, quiet: false });
  const selfStore = new CompanionSelfStore(storage.controlDb, { ownerId: OWNER });
  return { dir, storage, store, selfStore };
}

function budget(): ContextTokenBudget {
  return {
    contextWindowSource: "tld-test-window",
    inputWindowTokens: 80_000,
    outputReserveTokens: 8_000,
    safetyMarginTokens: 2_000,
    toolSchemaReserveTokens: 4_000,
    ...createCharEstimateCounter(),
  };
}

function fakeLlm(raw = '{"text":"原路答复"}') {
  const calls: any[] = [];
  const llm = {
    async *stream(args: any) {
      calls.push(args);
      yield { type: "text-delta", delta: raw };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, calls };
}

type Outcome =
  | { readonly ok: true; readonly text: string; readonly sessionId: string; readonly toolCalls: number }
  | { readonly ok: false; readonly code: string; readonly sessionId?: string };

function mockRunner(outcome: Outcome | (() => Promise<Outcome>)) {
  const calls: Array<{ text: string; signal?: AbortSignal; sessionId?: string; timeoutMs?: number }> = [];
  const runTurn = vi.fn(async (input: { text: string; signal?: AbortSignal; sessionId?: string }) => {
    calls.push(input);
    return typeof outcome === "function" ? await outcome() : outcome;
  });
  return { runner: { runTurn }, calls };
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
    contextV2: { selfStore: h.selfStore, tokenBudget: budget(), ...overrides },
  });
}

function attemptHarness(h: Harness): CompanionAttemptStore {
  return new CompanionAttemptStore(h.storage.controlDb, { ownerId: OWNER });
}

function streamHarness(): { broker: CompanionTurnStreamBroker; cancellation: CompanionTurnCancellationRegistry } {
  return { broker: new CompanionTurnStreamBroker(), cancellation: new CompanionTurnCancellationRegistry() };
}

describe("Companion tool-loop dispatch — Direct inquiry seam (mock runner)", () => {
  it("TLD01: no toolLoopRunner -> existing contextV2 streamLlmText path, answer unchanged", async () => {
    const h = openHarness();
    const fake = fakeLlm('{"text":"没有接线的答复"}');
    const home = homeWith(h, fake.llm);
    const turn = await home.ask({ requestId: "tld-01", text: "你好" }, SIGNAL);
    expect(turn.assistant.text).toBe("没有接线的答复");
    expect(fake.calls).toHaveLength(1);
  });

  it("TLD02: toolLoopRunner ok:true -> runner text committed, streamLlmText is not called", async () => {
    const h = openHarness();
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "工具循环答复", sessionId: "runner-sess", toolCalls: 2 });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-02", text: "帮我查一下系统状态" }, SIGNAL);
    expect(turn.assistant.text).toBe("工具循环答复");
    expect(turn.assistant.model).toBe("test/one");
    expect(turn.user.text).toBe("帮我查一下系统状态");
    expect(fake.calls).toHaveLength(0);
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.text).toBe("帮我查一下系统状态");
    expect(mock.calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(mock.calls[0]!.sessionId).toBe(companionToolLoopSessionId("tld-02"));
  });

  it("TLD03: requestId -> runner sessionId mapping is deterministic, bounded and distinct per requestId", () => {
    const a = companionToolLoopSessionId("request-A");
    const a2 = companionToolLoopSessionId("request-A");
    const b = companionToolLoopSessionId("request-B");
    expect(a).toBe(a2);
    expect(a).not.toBe(b);
    expect(a.startsWith("sf-companion-tool-loop-")).toBe(true);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(a).not.toContain("request-A");
  });

  it("TLD04: toolLoopRunner ok:false -> safe fallback to the original streamLlmText answer", async () => {
    const h = openHarness();
    const fake = fakeLlm('{"text":"兜底答复"}');
    const mock = mockRunner({ ok: false, code: "TOOL_LOOP_RUNNER_TURN_FAILED" });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-04", text: "你好" }, SIGNAL);
    expect(turn.assistant.text).toBe("兜底答复");
    expect(fake.calls).toHaveLength(1);
    expect(mock.calls).toHaveLength(1);
  });

  it("TLD05: a thrown runner error is swallowed and falls back; raw error text never reaches the reply", async () => {
    const h = openHarness();
    const fake = fakeLlm('{"text":"正常答复"}');
    const mock = mockRunner(async () => { throw new Error("RAW-SECRET-ERROR-TEXT"); });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-05", text: "你好" }, SIGNAL);
    expect(turn.assistant.text).toBe("正常答复");
    expect(JSON.stringify(turn)).not.toContain("RAW-SECRET-ERROR-TEXT");
    expect(fake.calls).toHaveLength(1);
  });

  it("TLD06: runner ok:true with unusable/empty text falls through to streamLlmText", async () => {
    const h = openHarness();
    const fake = fakeLlm('{"text":"原路可答"}');
    const mock = mockRunner({ ok: true, text: "   ", sessionId: "s", toolCalls: 0 });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-06", text: "你好" }, SIGNAL);
    expect(turn.assistant.text).toBe("原路可答");
    expect(fake.calls).toHaveLength(1);
    expect(mock.calls).toHaveLength(1);
  });

  it("TLD07: local short-circuit (modelRef local) never reaches the runner", async () => {
    const h = openHarness();
    h.store.configure({ modelRef: "local", allowContext: true, quiet: false });
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "不应出现", sessionId: "s", toolCalls: 0 });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-07", text: "你好" }, SIGNAL);
    expect(mock.calls).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
    expect(turn.assistant.localOnly).toBe(true);
  });

  it("TLD08: same-requestId replay returns the stored turn and calls the runner only once", async () => {
    const h = openHarness();
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "只答一次", sessionId: "s", toolCalls: 1 });
    const home = homeWith(h, fake.llm, { toolLoopRunner: mock.runner as never });
    const first = await home.ask({ requestId: "tld-08", text: "你好" }, SIGNAL);
    const replay = await home.ask({ requestId: "tld-08", text: "你好" }, SIGNAL);
    expect(replay.assistant.text).toBe(first.assistant.text);
    expect(mock.calls).toHaveLength(1);
    expect(fake.calls).toHaveLength(0);
  });

  it("TLD09: attempt ledger succeeds with runner: attempt reaches final on the runner text", async () => {
    const h = openHarness();
    const attempts = attemptHarness(h);
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "有账本的答复", sessionId: "s", toolCalls: 0 });
    const home = homeWith(h, fake.llm, { attemptStore: attempts, toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-09", text: "你好" }, SIGNAL);
    const attempt = attempts.getByRequestId("tld-09")!;
    expect(attempt.state).toBe("final");
    expect(attempt.assistantMessageId).toBe(turn.assistant.id);
    expect(attempt.turnId).toBe(turn.user.id);
    expect(attempt.threadId).toBe(turn.thread.id);
    expect(fake.calls).toHaveLength(0);
  });

  it("TLD10: attempt ledger + runner failure -> streamLlmText fallback still finalizes the attempt", async () => {
    const h = openHarness();
    const attempts = attemptHarness(h);
    const fake = fakeLlm('{"text":"尝试后兜底"}');
    const mock = mockRunner({ ok: false, code: "TOOL_LOOP_RUNNER_TURN_FAILED" });
    const home = homeWith(h, fake.llm, { attemptStore: attempts, toolLoopRunner: mock.runner as never });
    const turn = await home.ask({ requestId: "tld-10", text: "你好" }, SIGNAL);
    expect(turn.assistant.text).toBe("尝试后兜底");
    expect(attempts.getByRequestId("tld-10")!.state).toBe("final");
    expect(fake.calls).toHaveLength(1);
  });

  it("TLD11: streaming ask (startStreamingAsk) uses the runner and publishes a final stream event", async () => {
    const h = openHarness();
    const attempts = attemptHarness(h);
    const stream = streamHarness();
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "流式工具答复", sessionId: "s", toolCalls: 0 });
    const home = homeWith(h, fake.llm, { attemptStore: attempts, stream, toolLoopRunner: mock.runner as never });
    const handle = home.startStreamingAsk({ requestId: "tld-11", text: "你好" }, SIGNAL);
    const turn = await handle.done;
    expect(turn.assistant.text).toBe("流式工具答复");
    expect(fake.calls).toHaveLength(0);
    const events = stream.broker.readSince(handle.attemptId, 0, { max: 1_000 }).events;
    expect(events.some((event: any) => event.type === "final")).toBe(true);
    expect(attempts.getByRequestId("tld-11")!.state).toBe("final");
  });

  it("TLD12: streaming ask falls back to streamLlmText after runner ok:false", async () => {
    const h = openHarness();
    const attempts = attemptHarness(h);
    const stream = streamHarness();
    const fake = fakeLlm('{"text":"流式兜底答复"}');
    const mock = mockRunner({ ok: false, code: "TOOL_LOOP_RUNNER_TURN_TIMEOUT" });
    const home = homeWith(h, fake.llm, { attemptStore: attempts, stream, toolLoopRunner: mock.runner as never });
    const handle = home.startStreamingAsk({ requestId: "tld-12", text: "你好" }, SIGNAL);
    const turn = await handle.done;
    expect(turn.assistant.text).toBe("流式兜底答复");
    expect(fake.calls).toHaveLength(1);
    const events = stream.broker.readSince(handle.attemptId, 0, { max: 1_000 }).events;
    expect(events.some((event: any) => event.type === "final")).toBe(true);
  });

  it("TLD13: with the runner the model-run observation still reaches observeModelRun", async () => {
    const h = openHarness();
    const fake = fakeLlm();
    const mock = mockRunner({ ok: true, text: "观察一下", sessionId: "s", toolCalls: 1 });
    const observed: any[] = [];
    const home = homeWith(h, fake.llm, {
      toolLoopRunner: mock.runner as never,
      observeModelRun: (observation) => observed.push(observation),
    });
    await home.ask({ requestId: "tld-13", text: "你好" }, SIGNAL);
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({ engine: "direct", finishKind: "stop", timedOut: false, threw: false });
  });
});

// -------------------------------------------------------------------------------------------------
// Host boot wiring: the same gate (companionV2Config.config.toolLoop.enabled && runner) and the
// real /superfish/api/companion/ask route path.
// -------------------------------------------------------------------------------------------------

interface PanelResponse {
  status: number;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike,
  method: string,
  url: string,
  body?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, body: null, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number) { result.status = status; return this; },
    setHeader() { return this; },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function hostContext(reply = "主机原路回复。") {
  const llmCalls: unknown[] = [];
  return {
    llmCalls,
    ctx: {
      on(): () => void { return () => {}; },
      get(): unknown { return undefined; },
      logger: { info() {}, warn() {}, error() {} },
      llm: {
        async *stream(args: unknown) {
          llmCalls.push(args);
          yield { type: "text-delta", delta: JSON.stringify({ text: reply }) };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      },
      agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
    },
  };
}

function hostConfig(toolLoop?: unknown): Record<string, unknown> {
  const config: Record<string, unknown> = {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "tld-host-window",
    },
    attempt: false,
  };
  if (toolLoop !== undefined) config.toolLoop = toolLoop;
  return config;
}

describe("Companion tool-loop dispatch — host boot gate via /superfish/api/companion/ask", () => {
  it("TLD14: toolLoop.enabled true host -> /companion/ask returns the mocked runner reply and never calls llm.stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-loop-dispatch-host-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(hostConfig({ enabled: true })), "utf8");
    const host = hostContext();
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoopRunner).toBeDefined();
      const spy = vi.spyOn(handle.companionToolLoopRunner!, "runTurn")
        .mockResolvedValue({ ok: true, text: "宿主路由工具答复", sessionId: "mock-session", toolCalls: 1 });
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "tld-14", text: "你好",
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.assistant.text).toBe("宿主路由工具答复");
      expect(spy).toHaveBeenCalledTimes(1);
      expect(host.llmCalls).toHaveLength(0);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLD15: toolLoop disabled host -> /companion/ask keeps the pre-existing llm.stream answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-loop-dispatch-host-off-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(hostConfig()), "utf8");
    const host = hostContext("关掉就是原路。");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionToolLoopRunner).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "tld-15", text: "你好",
      });
      expect(res.status).toBe(200);
      expect(res.body.data.assistant.text).toBe("关掉就是原路。");
      expect(host.llmCalls).toHaveLength(1);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);

  it("TLD16: toolLoop.enabled true host + runner ok:false -> route falls back to the pre-existing llm.stream answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-tool-loop-dispatch-host-fb-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(hostConfig({ enabled: true })), "utf8");
    const host = hostContext("回退的宿主答复。");
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      vi.spyOn(handle.companionToolLoopRunner!, "runTurn")
        .mockResolvedValue({ ok: false, code: "TOOL_LOOP_RUNNER_TURN_FAILED" });
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "tld-16", text: "你好",
      });
      expect(res.status).toBe(200);
      expect(res.body.data.assistant.text).toBe("回退的宿主答复。");
      expect(host.llmCalls).toHaveLength(1);
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
