/**
 * Real DSH 0.4.0-rc.1 in-memory host integration tests for `agent-link-relay`.
 *
 * The host context, loop driver, session log, prompt assembly and agent-loop
 * test support are loaded from `DSH_SOURCE` (never a fake event bus). A
 * scripted adapter records every local model request; ports are local spies
 * that never send real messages. No file, network, credential or desktop
 * operation is performed by the relay or these fixtures.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { installAgentLinkRelay, type AgentLinkRelayPorts } from "../src/host/agent-link-relay.ts";
import { AgentLinkService } from "../src/app/orchestration/agent-link-service.ts";
import { createAgentLinkRuntime } from "../src/host/agent-link-runtime.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";

const source = process.env.DSH_SOURCE;
if (source === undefined || source.length === 0) {
  throw new Error("Set DSH_SOURCE to the DSH 0.4.0-rc.1 source tree");
}

function dshUrl(relative: string): string {
  return pathToFileURL(join(source, relative)).href;
}

interface DshModules {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic host modules are structural fixtures.
  Context: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic host modules are structural fixtures.
  mountAgentLoopTestDependencies: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic host modules are structural fixtures.
  mountAgentLoopTestHarness: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic host modules are structural fixtures.
  createUserMessage: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic host modules are structural fixtures.
  isAgentLoopRequest: any;
}

let modulesPromise: Promise<DshModules> | undefined;

function dshModules(): Promise<DshModules> {
  if (modulesPromise === undefined) {
    modulesPromise = (async () => {
      const [cordis, testkit, llm] = await Promise.all([
        import(/* @vite-ignore */ dshUrl("vendor/cordis/lib/index.js")),
        import(/* @vite-ignore */ dshUrl("packages/test-support/agent-loop-testkit/lib/index.js")),
        import(/* @vite-ignore */ dshUrl("packages/llm/llm/lib/index.js")),
      ]);
      return {
        Context: cordis.Context,
        mountAgentLoopTestDependencies: testkit.mountAgentLoopTestDependencies,
        mountAgentLoopTestHarness: testkit.mountAgentLoopTestHarness,
        createUserMessage: llm.createUserMessage,
        isAgentLoopRequest: llm.isAgentLoopRequest,
      };
    })();
  }
  return modulesPromise;
}

function textChunks(text: string): unknown[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...Array.from(text, character => ({ type: "text-delta", index: 0, text: character })),
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "usage", usage: { inputTokens: 4, outputTokens: text.length } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

type ScriptEntry = unknown[] | ((options: unknown) => unknown[]);

function makeScriptedAdapter(script: ScriptEntry[] = []) {
  const requests: unknown[] = [];
  const adapter = {
    requests,
    providerInfo(provider: string) {
      return { id: provider, name: provider };
    },
    providerRetryPolicy() {
      return undefined;
    },
    listModels() {
      return Promise.resolve([]);
    },
    async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model };
    },
    async prepareCall(provider: string, model: string) {
      const info = await adapter.resolveModel(provider, model);
      return { model: info, stream: (options: unknown) => adapter.stream(options) };
    },
    async *stream(options: unknown): AsyncIterable<unknown> {
      requests.push(options);
      const entry = script.shift();
      if (entry === undefined) throw new Error("ScriptedAdapter: script exhausted");
      const chunks = typeof entry === "function" ? entry(options) : entry;
      for (const chunk of chunks) yield chunk;
    },
  };
  return adapter;
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup === undefined) continue;
    try {
      await cleanup();
    } catch {
      /* test teardown best effort */
    }
  }
});

async function createHost(script: ScriptEntry[] = []) {
  const dsh = await dshModules();
  const ctx = new dsh.Context();
  cleanups.push(async () => { await ctx.fiber.dispose(); });
  await dsh.mountAgentLoopTestDependencies(ctx);
  const adapter = makeScriptedAdapter(script);
  const harness = await dsh.mountAgentLoopTestHarness(ctx);
  ctx.llm.registerAdapter(["mock"], adapter);
  return { ctx, adapter, harness, dsh };
}

interface Binding {
  sessionUid: string;
  generation: number;
  mode: "self" | "command" | "direct";
}

function makePorts(
  bindings: Map<string, Binding>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- send input is asserted as a plain object.
  sendImpl?: (input: any) => Promise<unknown>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror callback payload is asserted as a plain object.
  onMirroredImpl?: (input: any) => void,
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- send input is asserted as a plain object.
  const sends: any[] = [];
  const resolved: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror callback payload is asserted as a plain object.
  const mirrored: any[] = [];
  const ports: AgentLinkRelayPorts = {
    resolve(hostSessionId) {
      resolved.push(hostSessionId);
      return bindings.get(hostSessionId) ?? null;
    },
    send(input) {
      sends.push(input);
      return (sendImpl !== undefined
        ? sendImpl(input)
        : Promise.resolve({ status: "completed", reply: "remote reply" })) as Promise<never>;
    },
    onMirrored(input) {
      mirrored.push(input);
      onMirroredImpl?.(input);
    },
  };
  return { ports, sends, resolved, mirrored };
}

function userMessage(dsh: DshModules, text: string, options: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test may inject malformed content.
  content?: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test may inject alien sources.
  source?: any;
} = {}) {
  return dsh.createUserMessage({
    content: options.content ?? [{ type: "text", text }],
    source: options.source ?? { kind: "user" },
  });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host session events are structural fixtures.
function eventsOf(agent: any): any[] {
  return agent.session.snapshotEvents();
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host session events are structural fixtures.
function turnEndOf(agent: any): any {
  return eventsOf(agent).findLast((event: any) => event.type === "turn/end")?.data.reason;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host session events are structural fixtures.
function assistantMessagesOf(agent: any): any[] {
  return eventsOf(agent).filter((event: any) => event.type === "assistant/message");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- host session events are structural fixtures.
function userMessagesOf(agent: any): any[] {
  return eventsOf(agent).flatMap((event: any) => event.type === "user/message" ? [event.data] : []);
}

async function waitForSend(sends: unknown[], timeoutMs = 2000): Promise<void> {
  const started = Date.now();
  while (sends.length === 0) {
    if (Date.now() - started > timeoutMs) throw new Error("relay send was not called in time");
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

describe("agent-link relay — real host main-turn takeover", () => {
  it("takes over the matching frozen host loop request, preserves original text and records the full text reply without local inference", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const sessionId = "relay-direct-main";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "target-uid-1", generation: 7, mode: "direct" }],
    ]);
    const reply = "远端完整回复：第一行\n第二行 🙂";
    const order: string[] = [];
    const { ports, sends, mirrored } = makePorts(
      bindings,
      () => Promise.resolve({ status: "completed", reply, eventId: "remote-event-1" }),
      () => order.push("mirrored"),
    );
    const originalText = "  你好，世界 🌏\n第二行  \n";
    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
    const user = userMessage(dsh, originalText);

    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);

    // Registered after the relay (prepend puts this spy in front of it): it
    // observes the real loop request and appends a runtime context message
    // after the genuine user message so the last request message is not the
    // original user text.
    const seenRequests: any[] = [];
    const streamEnds: any[] = [];
    ctx.on("llm/stream", (options: unknown, next: () => unknown) => {
      seenRequests.push(options);
      return next();
    }, { prepend: true, global: true });
    ctx.on("agent/assistant-stream", ({ agent: subject, frame }: any) => {
      if (subject === agent) streamEnds.push(frame);
    });
    ctx.on("session/event", (session: any, event: any) => {
      if (session === agent.session && event.type === "assistant/message") order.push("assistant");
    });
    ctx.on("agent/pre-step", async ({ agent: subject, messages }: any, next: () => Promise<any>) => {
      const decision = await next();
      if (subject !== agent || decision.kind !== "enter") return decision;
      const contextMessage = dsh.createUserMessage({
        content: [{ type: "text", text: "<system-reminder>runtime context</system-reminder>" }],
        // Not `runtime-context`: the loop owns that source kind and replaces
        // it with the current runtime projection. A plugin-sourced user
        // message is persisted after the genuine user message instead.
        source: { kind: "test-context" },
      });
      return { ...decision, messages: [...messages, contextMessage] };
    });

    agent.followup(user);
    await agent.whenIdle();

    expect(adapter.requests).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toEqual({
      sessionUid: "target-uid-1",
      generation: 7,
      requestId: `agent-link:${user.id}`,
      text: originalText,
      signal: expect.any(AbortSignal),
    });
    expect(sends[0].signal.aborted).toBe(false);
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toEqual({
      hostSessionId: sessionId,
      turn: 1,
      step: 1,
      requestId: `agent-link:${user.id}`,
    });
    expect(Object.keys(mirrored[0]).sort()).toEqual(["hostSessionId", "requestId", "step", "turn"]);
    expect(order).toEqual(["mirrored", "assistant"]);

    const users = userMessagesOf(agent);
    const genuineUsers = users.filter(message => message.source.kind === "user");
    expect(genuineUsers).toHaveLength(1);
    expect(genuineUsers[0].content).toEqual([{ type: "text", text: originalText }]);
    expect(genuineUsers[0].source).toEqual({ kind: "user" });
    expect(users.some(message => message.source.kind === "test-context")).toBe(true);

    const replies = assistantMessagesOf(agent);
    expect(replies).toHaveLength(1);
    expect(replies[0].data.message.content).toEqual([{ type: "text", text: reply }]);
    expect(replies[0].data.message.content.some((block: any) => block.type === "tool-call")).toBe(false);
    expect(typeof replies[0].seq).toBe("number");
    expect(typeof replies[0].data.message.id).toBe("string");
    expect(replies[0].data.message.id.length).toBeGreaterThan(0);
    expect(turnEndOf(agent)).toEqual({ kind: "completed" });
    const committedEnd = streamEnds.findLast(frame => frame.type === "end");
    expect(committedEnd?.outcome).toEqual({
      kind: "committed",
      eventType: "assistant/message",
      seq: replies[0].seq,
    });

    expect(seenRequests).toHaveLength(1);
    const request = seenRequests[0] as Record<string, any>;
    expect(dsh.isAgentLoopRequest(request)).toBe(true);
    expect(Object.isFrozen(request)).toBe(true);
    expect(Object.isFrozen(request.messages)).toBe(true);
    expect(request.purpose).toBeUndefined();
    expect(request.sessionId).toBe(sessionId);
    expect(request.messages.at(-1).source.kind).toBe("test-context");
    expect(request.messages.find((message: any) => message.id === user.id)?.source).toEqual({ kind: "user" });
    // The relay only knows turn/step/requestId before handoff; the assistant
    // event's real seq and message id are assigned later by the host loop.
    expect(mirrored[0]).not.toHaveProperty("seq");
    expect(mirrored[0]).not.toHaveProperty("messageId");
  });

  it("keeps unbound, self and command sessions native with zero relay port calls to send", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([
      textChunks("native-unbound"),
      textChunks("native-self"),
      textChunks("native-command"),
    ]);
    const bindings = new Map<string, Binding>([
      ["relay-self", { sessionUid: "u-self", generation: 1, mode: "self" }],
      ["relay-command", { sessionUid: "u-command", generation: 1, mode: "command" }],
    ]);
    const { ports, sends, resolved } = makePorts(bindings);
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);

    const unbound = await harness.create("relay-unbound", { provider: "mock", model: "mock" });
    const self = await harness.create("relay-self", { provider: "mock", model: "mock" });
    const command = await harness.create("relay-command", { provider: "mock", model: "mock" });

    for (const [agent, text, expected] of [
      [unbound, "unbound text", "native-unbound"],
      [self, "self text", "native-self"],
      [command, "command text", "native-command"],
    ] as const) {
      agent.followup(userMessage(dsh, text));
      await agent.whenIdle();
      expect(assistantMessagesOf(agent).at(-1).data.message.content).toEqual([{ type: "text", text: expected }]);
      expect(turnEndOf(agent)).toEqual({ kind: "completed" });
    }

    expect(adapter.requests).toHaveLength(3);
    expect(sends).toHaveLength(0);
    expect(resolved).toEqual(expect.arrayContaining(["relay-unbound", "relay-self", "relay-command"]));
  });

  it("does not cross sessions while a direct send is pending: a bypass session still runs natively", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([textChunks("native-b")]);
    const bindings = new Map<string, Binding>([
      ["relay-a", { sessionUid: "uid-a", generation: 2, mode: "direct" }],
    ]);
    const sendStarted = Promise.withResolvers<void>();
    const releaseSend = Promise.withResolvers<unknown>();
    const { ports, sends } = makePorts(bindings, () => {
      sendStarted.resolve();
      return releaseSend.promise;
    });
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);

    const a = await harness.create("relay-a", { provider: "mock", model: "mock" });
    const b = await harness.create("relay-b", { provider: "mock", model: "mock" });
    const textA = "给 A 的原文";

    a.followup(userMessage(dsh, textA));
    await sendStarted.promise;
    expect(sends).toHaveLength(1);
    expect(sends[0].text).toBe(textA);
    expect(adapter.requests).toHaveLength(0);

    b.followup(userMessage(dsh, "给 B 的原文"));
    await b.whenIdle();
    expect(adapter.requests).toHaveLength(1);
    expect(assistantMessagesOf(b).at(-1).data.message.content).toEqual([{ type: "text", text: "native-b" }]);
    expect(sends).toHaveLength(1);

    releaseSend.resolve({ status: "completed", reply: "A 的远端回复" });
    await a.whenIdle();
    expect(adapter.requests).toHaveLength(1);
    expect(assistantMessagesOf(a).at(-1).data.message.content).toEqual([{ type: "text", text: "A 的远端回复" }]);
    expect(turnEndOf(a)).toEqual({ kind: "completed" });
    expect(turnEndOf(b)).toEqual({ kind: "completed" });
  });

  it("never mistakes an auxiliary hand-built call for the captured main request, while a direct turn routes once", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([textChunks("aux summary"), textChunks("unmarked native")]);
    const sessionId = "relay-aux";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-aux", generation: 5, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(bindings, () => Promise.resolve({ status: "completed", reply: "relay main reply" }));
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);

    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
    const originalText = "真正的原文只有这一句";
    let auxText = "";
    ctx.on("agent/pre-step", async ({ agent: subject, messages, signal }: any, next: () => Promise<any>) => {
      const decision = await next();
      if (subject !== agent || decision.kind !== "enter") return decision;
      // Compaction/title-like auxiliary call: same session id, same turn
      // signal, conversation-shaped messages and even the same text, but
      // hand-built, purpose-tagged and never passed through the loop marker.
      const auxiliary = ctx.llm.stream({
        provider: "mock",
        model: "mock",
        messages: [
          ...messages,
          dsh.createUserMessage({
            content: [{ type: "text", text: "请总结这段对话" }],
            source: { kind: "plugin", plugin: "compaction-test" },
          }),
        ],
        sessionId: subject.session.id,
        purpose: "compaction",
        signal,
      });
      for await (const chunk of auxiliary) {
        if (chunk.type === "block-end" && chunk.block?.type === "text") auxText += chunk.block.text;
      }
      return decision;
    });

    agent.followup(userMessage(dsh, originalText));
    await agent.whenIdle();

    expect(adapter.requests).toHaveLength(1);
    expect((adapter.requests[0] as Record<string, unknown>).purpose).toBe("compaction");
    expect(auxText).toBe("aux summary");
    expect(sends).toHaveLength(1);
    expect(sends[0].text).toBe(originalText);
    expect(assistantMessagesOf(agent).at(-1).data.message.content).toEqual([{ type: "text", text: "relay main reply" }]);
    expect(turnEndOf(agent)).toEqual({ kind: "completed" });

    // After the turn, an unmarked one-shot call on the same direct-bound
    // session must still go to its native adapter, never to the relay port.
    const handBuilt = ctx.llm.stream({
      provider: "mock",
      model: "mock",
      messages: [dsh.createUserMessage({ content: [{ type: "text", text: "unmarked" }], source: { kind: "user" } })],
      sessionId,
    });
    let handBuiltText = "";
    for await (const chunk of handBuilt) {
      if (chunk.type === "block-end" && chunk.block?.type === "text") handBuiltText += chunk.block.text;
    }
    expect(handBuiltText).toBe("unmarked native");
    expect(adapter.requests).toHaveLength(2);
    expect(sends).toHaveLength(1);
  });

  it("rejects unsupported or ambiguous direct input without send or local model call", async () => {
    const cases: Array<{ name: string; build: (dsh: DshModules, agent: any) => any[] }> = [
      {
        name: "multiple text blocks",
        build: (dsh) => [userMessage(dsh, "", {
          content: [{ type: "text", text: "第一块" }, { type: "text", text: "第二块" }],
        })],
      },
      {
        name: "image attachment",
        build: (dsh) => [userMessage(dsh, "", {
          content: [{ type: "image", attachment: { id: "att-1", mime: "image/png", bytes: 10, width: 1, height: 1 } }],
        })],
      },
      {
        name: "empty text",
        build: (dsh) => [userMessage(dsh, "")],
      },
      {
        name: "two genuine user messages in one step",
        build: (dsh, agent) => {
          agent.inject(userMessage(dsh, "first genuine"));
          return [userMessage(dsh, "second genuine")];
        },
      },
      {
        name: "empty message id",
        build: (dsh) => [{
          id: "",
          role: "user",
          content: [{ type: "text", text: "no identity" }],
          source: { kind: "user" },
        }],
      },
    ];

    for (const entry of cases) {
      const { ctx, adapter, harness, dsh } = await createHost([]);
      const sessionId = `relay-invalid-${entry.name}`;
      const bindings = new Map<string, Binding>([
        [sessionId, { sessionUid: "uid-invalid", generation: 1, mode: "direct" }],
      ]);
      const { ports, sends } = makePorts(bindings);
      const dispose = installAgentLinkRelay(ctx, ports);
      cleanups.push(dispose);
      const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
      const messages = entry.build(dsh, agent);
      for (const message of messages) agent.followup(message);
      await agent.whenIdle();
      expect(adapter.requests, entry.name).toHaveLength(0);
      expect(sends, entry.name).toHaveLength(0);
      expect(turnEndOf(agent), entry.name).toEqual({ kind: "blocked" });
      expect(assistantMessagesOf(agent), entry.name).toHaveLength(0);
    }
  });

  it("refuses the direct turn when the binding generation changes between pre-step and llm/stream", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const sessionId = "relay-rebind";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-old", generation: 3, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(bindings, () => Promise.resolve({ status: "completed", reply: "never sent" }));
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);
    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });

    ctx.on("agent/request", async ({ agent: subject }: any, next: () => Promise<any>) => {
      if (subject === agent) {
        bindings.set(sessionId, { sessionUid: "uid-new", generation: 4, mode: "direct" });
      }
      return next();
    });

    agent.followup(userMessage(dsh, "换绑测试"));
    await agent.whenIdle();

    expect(sends).toHaveLength(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }),
    });
  });

  it("does not fall back to local inference on accepted, uncertain, rejected, incomplete or throwing sends", async () => {
    const scenarios: Array<{ name: string; code: string; send: () => Promise<unknown> }> = [
      { name: "accepted", code: "AGENT_LINK_ACCEPTED", send: () => Promise.resolve({ status: "accepted" }) },
      { name: "uncertain", code: "AGENT_LINK_UNCERTAIN", send: () => Promise.resolve({ status: "uncertain" }) },
      { name: "rejected", code: "AGENT_LINK_REJECTED", send: () => Promise.resolve({ status: "rejected", reason: "busy" }) },
      { name: "completed-without-reply", code: "AGENT_LINK_REPLY_MISSING", send: () => Promise.resolve({ status: "completed" }) },
      { name: "send-throws", code: "AGENT_LINK_SEND_FAILED", send: () => Promise.reject(new Error("port failed")) },
      { name: "unknown-status", code: "AGENT_LINK_INVALID_RESULT", send: () => Promise.resolve({ status: "mystery" }) },
    ];

    for (const scenario of scenarios) {
      const { ctx, adapter, harness, dsh } = await createHost([]);
      const sessionId = `relay-${scenario.name}`;
      const bindings = new Map<string, Binding>([
        [sessionId, { sessionUid: "uid-error", generation: 9, mode: "direct" }],
      ]);
      const { ports, sends, mirrored } = makePorts(bindings, scenario.send);
      const dispose = installAgentLinkRelay(ctx, ports);
      cleanups.push(dispose);
      expect(dispose.ready, scenario.name).toBe(true);
      const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
      agent.followup(userMessage(dsh, `error scenario ${scenario.name}`));
      await agent.whenIdle();
      expect(sends, scenario.name).toHaveLength(1);
      expect(mirrored, scenario.name).toHaveLength(0);
      expect(adapter.requests, scenario.name).toHaveLength(0);
      expect(assistantMessagesOf(agent), scenario.name).toHaveLength(0);
      expect(turnEndOf(agent), scenario.name).toEqual({
        kind: "error",
        error: expect.objectContaining({ code: scenario.code }),
      });
    }
  });

  it("does not resend or run local inference when the host retries the finished request", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const sessionId = "relay-retry";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-retry", generation: 1, mode: "direct" }],
    ]);
    const { ports, sends, mirrored } = makePorts(bindings, () => Promise.resolve({ status: "completed", reply: "only once" }));
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);
    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });

    let retried = false;
    ctx.on("agent/request-finish", async ({ agent: subject, reason }: any, next: () => Promise<any>) => {
      if (subject === agent && !retried && reason.kind === "stop") {
        retried = true;
        return { kind: "retry" };
      }
      return next();
    });

    agent.followup(userMessage(dsh, "retry once"));
    await agent.whenIdle();

    expect(retried).toBe(true);
    expect(sends).toHaveLength(1);
    expect(mirrored).toHaveLength(1);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(eventsOf(agent).filter((event: any) => event.type === "assistant/attempt").length).toBeGreaterThanOrEqual(2);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_DUPLICATE" }),
    });
  });

  it("honours cancellation while the port send is pending and never falls back locally", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const sessionId = "relay-cancel";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-cancel", generation: 1, mode: "direct" }],
    ]);
    const started = Promise.withResolvers<void>();
    const { ports, sends, mirrored } = makePorts(bindings, () => {
      started.resolve();
      // Never settles: the relay itself must stop waiting when the turn aborts.
      return new Promise(() => {});
    });
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);
    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });

    agent.followup(userMessage(dsh, "cancel during send"));
    await started.promise;
    expect(sends).toHaveLength(1);
    expect(sends[0].signal.aborted).toBe(false);

    agent.cancel({ kind: "user" });
    await agent.whenIdle();

    expect(sends).toHaveLength(1);
    expect(sends[0].signal.aborted).toBe(true);
    expect(mirrored).toHaveLength(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(turnEndOf(agent)).toEqual({ kind: "aborted", reason: { kind: "user" } });
  });

  it("restores native handling after cleanup and keeps cleanup idempotent", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([textChunks("native after dispose")]);
    const sessionId = "relay-disposed";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-disposed", generation: 1, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(bindings, () => Promise.resolve({ status: "completed", reply: "should not send" }));
    const dispose = installAgentLinkRelay(ctx, ports);
    expect(dispose.ready).toBe(true);
    expect(() => { dispose(); dispose(); }).not.toThrow();
    expect(dispose.ready).toBe(false);

    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
    agent.followup(userMessage(dsh, "native again"));
    await agent.whenIdle();

    expect(sends).toHaveLength(0);
    expect(adapter.requests).toHaveLength(1);
    expect(assistantMessagesOf(agent).at(-1).data.message.content).toEqual([{ type: "text", text: "native after dispose" }]);
    expect(turnEndOf(agent)).toEqual({ kind: "completed" });
  });

  it("contains a throwing onMirrored recorder without resending or losing the completed reply", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const sessionId = "relay-mirror-throws";
    const bindings = new Map<string, Binding>([
      [sessionId, { sessionUid: "uid-mirror", generation: 11, mode: "direct" }],
    ]);
    let mirrorCalls = 0;
    const { ports, sends } = makePorts(
      bindings,
      () => Promise.resolve({ status: "completed", reply: "reply survives mirror failure" }),
      () => {
        mirrorCalls += 1;
        throw new Error("mirror record failed");
      },
    );
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);
    const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });

    agent.followup(userMessage(dsh, "mirror failure turn"));
    await agent.whenIdle();

    expect(mirrorCalls).toBe(1);
    expect(sends).toHaveLength(1);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(1);
    expect(assistantMessagesOf(agent)[0].data.message.content).toEqual([
      { type: "text", text: "reply survives mirror failure" },
    ]);
    expect(turnEndOf(agent)).toEqual({ kind: "completed" });
  });

  it("reports install failure through ready=false while keeping cleanup callable", async () => {
    const bindings = new Map<string, Binding>();
    const { ports, sends } = makePorts(bindings);
    const noBus = installAgentLinkRelay({} as any, ports);
    expect(noBus.ready).toBe(false);
    expect(() => { noBus(); noBus(); }).not.toThrow();

    const throwingBus = installAgentLinkRelay({
      on() { throw new Error("listener registration refused"); },
    } as any, ports);
    expect(throwingBus.ready).toBe(false);
    expect(() => { throwingBus(); }).not.toThrow();
    expect(sends).toHaveLength(0);
  });

  it("does not relay synthetic sf-agent-link-/sf- wake-only batches, while an unbound session stays native", async () => {
    const syntheticCases: Array<{ name: string; message: (dsh: DshModules) => any }> = [
      {
        name: "source kind sf-agent-link-",
        message: dsh => userMessage(dsh, "synthetic wake 1", { source: { kind: "sf-agent-link-wake" } }),
      },
      {
        name: "source kind sf-",
        message: dsh => userMessage(dsh, "synthetic wake 2", { source: { kind: "sf-wake" } }),
      },
      {
        name: "source rpcId sf-agent-link-",
        message: dsh => userMessage(dsh, "synthetic wake 3", {
          source: { kind: "user", rpcId: "sf-agent-link-wake-1" },
        }),
      },
      {
        name: "source rpcId sf-",
        message: dsh => userMessage(dsh, "synthetic wake 4", {
          source: { kind: "user", rpcId: "sf-wake-1" },
        }),
      },
      {
        name: "source plugin sf-",
        message: dsh => userMessage(dsh, "synthetic wake 5", {
          source: { kind: "user", plugin: "sf-agent-link-mirror" },
        }),
      },
      {
        name: "id sf-",
        message: () => ({
          id: "sf-wake-message",
          role: "user",
          content: [{ type: "text", text: "synthetic wake 6" }],
          source: { kind: "user" },
        }),
      },
    ];

    for (const entry of syntheticCases) {
      const { ctx, adapter, harness, dsh } = await createHost([]);
      const sessionId = `relay-synthetic-${entry.name}`;
      const bindings = new Map<string, Binding>([
        [sessionId, { sessionUid: "uid-synthetic", generation: 1, mode: "direct" }],
      ]);
      const { ports, sends, mirrored } = makePorts(bindings);
      const dispose = installAgentLinkRelay(ctx, ports);
      cleanups.push(dispose);
      const agent = await harness.create(sessionId, { provider: "mock", model: "mock" });
      agent.followup(entry.message(dsh));
      await agent.whenIdle();
      expect(sends, entry.name).toHaveLength(0);
      expect(mirrored, entry.name).toHaveLength(0);
      expect(adapter.requests, entry.name).toHaveLength(0);
      expect(turnEndOf(agent), entry.name).toEqual({ kind: "blocked" });
      expect(assistantMessagesOf(agent), entry.name).toHaveLength(0);
    }

    const { ctx, adapter, harness, dsh } = await createHost([textChunks("native synthetic wake")]);
    const { ports, sends, mirrored } = makePorts(new Map());
    const dispose = installAgentLinkRelay(ctx, ports);
    cleanups.push(dispose);
    const agent = await harness.create("relay-synthetic-unbound", { provider: "mock", model: "mock" });
    agent.followup(userMessage(dsh, "unbound synthetic wake", { source: { kind: "sf-agent-link-wake" } }));
    await agent.whenIdle();
    expect(adapter.requests).toHaveLength(1);
    expect(sends).toHaveLength(0);
    expect(mirrored).toHaveLength(0);
    expect(assistantMessagesOf(agent).at(-1).data.message.content).toEqual([
      { type: "text", text: "native synthetic wake" },
    ]);
  });
});

describe("agent-link relay — direct resolve failure never falls back to local next()", () => {
  it("a restarted first llm/stream with no capture/lastDirect cache but a resolved direct binding errors without next()", async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    const bindings = new Map<string, Binding>([
      ["relay-restart-direct", { sessionUid: "uid-restart", generation: 1, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(bindings, () => Promise.resolve({ status: "rejected", reason: "identity_changed" }));
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);
    const llmStream = handlers.get("llm/stream")!;
    const controller = new AbortController();
    const original = Object.freeze({
      id: "restart-message-1",
      role: "user",
      content: Object.freeze([Object.freeze({ type: "text", text: "重启首轮原文" })]),
      source: Object.freeze({ kind: "user" }),
    });
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([original]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "relay-restart-direct",
      signal: controller.signal,
    });
    const next = vi.fn(() => ({ marker: "native-local" }) as any);
    const chunks: any[] = [];
    for await (const chunk of llmStream(request, next)) chunks.push(chunk);
    expect(next).not.toHaveBeenCalled();
    expect(sends).toHaveLength(0);
    expect(chunks).toEqual([
      { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_UNMATCHED" }) } },
    ]);
  });

  it("when resolve returns a direct binding and send rejects identity_changed, the stream errors with AGENT_LINK_REJECTED and next() is never called", async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    const bindings = new Map<string, Binding>([
      ["relay-rejected-identity", { sessionUid: "uid-rejected", generation: 2, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(
      bindings,
      () => Promise.resolve({ status: "rejected", reason: "identity_changed" }),
    );
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);
    const preStep = handlers.get("agent/pre-step")!;
    const llmStream = handlers.get("llm/stream")!;
    const controller = new AbortController();
    const original = {
      id: "rejected-message-1",
      role: "user",
      content: [{ type: "text", text: "直传拒绝原文" }],
      source: { kind: "user" },
    };
    const decision = await preStep({
      agent: { id: "relay-rejected-identity", session: { id: "relay-rejected-identity" } },
      messages: [original],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [original] }));
    expect(decision).toEqual({ kind: "enter", messages: [original] });
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([original]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "relay-rejected-identity",
      signal: controller.signal,
    });
    const next = vi.fn(() => ({ marker: "native-local" }) as any);
    const chunks: any[] = [];
    for await (const chunk of llmStream(request, next)) chunks.push(chunk);
    expect(next).not.toHaveBeenCalled();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ sessionUid: "uid-rejected", generation: 2, text: "直传拒绝原文" });
    expect(chunks).toEqual([
      {
        type: "finish",
        reason: {
          kind: "error",
          failure: expect.objectContaining({
            code: "AGENT_LINK_REJECTED",
            message: expect.stringContaining("identity_changed"),
          }),
        },
      },
    ]);
  });
});

describe("agent-link relay — strict request-origin correlation", () => {
  it("accepts only a frozen loop-shaped request with the exact captured signal and message identity, and refuses duplicates", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-local handler types.
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    const bindings = new Map<string, Binding>([
      ["fake-session", { sessionUid: "fake-uid", generation: 2, mode: "direct" }],
    ]);
    const { ports, sends } = makePorts(bindings, () => Promise.resolve({ status: "completed", reply: "strict ok" }));
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);

    const preStep = handlers.get("agent/pre-step")!;
    const llmStream = handlers.get("llm/stream")!;
    const controller = new AbortController();
    const original = {
      id: "message-1",
      role: "user",
      content: [{ type: "text", text: "  exact \n" }],
      source: { kind: "user" },
    };
    const context = {
      id: "message-2",
      role: "user",
      content: [{ type: "text", text: "<context>" }],
      source: { kind: "runtime-context" },
    };

    const decision = await preStep({
      agent: { id: "fake-session", session: { id: "fake-session" } },
      messages: [original],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [original, context] }));
    expect(decision).toEqual({ kind: "enter", messages: [original, context] });

    const sentinel = { marker: "downstream-next" };
    const next = vi.fn(() => sentinel as any);
    const frozenMessages = Object.freeze([original, context]);
    const base = {
      provider: "mock",
      model: "mock",
      messages: frozenMessages,
      toolHistory: { tools: [], updates: [] },
      sessionId: "fake-session",
      signal: controller.signal,
    };

    // 1. Same fields but unfrozen (even with frozen messages): a hand-built
    // request is never taken over.
    const unfrozen = { ...base, messages: frozenMessages };
    expect(llmStream(unfrozen, next)).toBe(sentinel);
    expect(next).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(0);

    // 2. Frozen but carries auxiliary purpose: still native.
    const auxiliary = Object.freeze({ ...base, purpose: "compaction" });
    expect(llmStream(auxiliary, next)).toBe(sentinel);
    expect(next).toHaveBeenCalledTimes(2);
    expect(sends).toHaveLength(0);

    // 3. A frozen loop-shaped request with a different signal while the
    // direct session has an armed capture: refuse without send or local call.
    const otherSignal = Object.freeze({ ...base, signal: new AbortController().signal });
    const otherChunks: any[] = [];
    for await (const chunk of llmStream(otherSignal, next)) otherChunks.push(chunk);
    expect(next).toHaveBeenCalledTimes(2);
    expect(sends).toHaveLength(0);
    expect(otherChunks).toEqual([
      { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_UNMATCHED" }) } },
    ]);

    // 4. Frozen strict shape, exact signal, exact message id not at the end:
    // takeover, one send, complete reply.
    const request = Object.freeze(base);
    const stream = llmStream(request, next);
    const chunks: any[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(next).toHaveBeenCalledTimes(2);
    expect(sends).toHaveLength(1);
    expect(sends[0].text).toBe("  exact \n");
    expect(sends[0].sessionUid).toBe("fake-uid");
    expect(sends[0].generation).toBe(2);
    expect(chunks).toEqual([
      { type: "block-start", index: 0, blockType: "text" },
      { type: "text-delta", index: 0, text: "strict ok" },
      { type: "block-end", index: 0, block: { type: "text", text: "strict ok" } },
      { type: "finish", reason: { kind: "stop" } },
    ]);

    // 5. Duplicate call for the same request: no second send, no local fallback.
    const duplicate = llmStream(request, next);
    const duplicateChunks: any[] = [];
    for await (const chunk of duplicate) duplicateChunks.push(chunk);
    expect(next).toHaveBeenCalledTimes(2);
    expect(sends).toHaveLength(1);
    expect(duplicateChunks).toEqual([
      { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_DUPLICATE" }) } },
    ]);
  });

  it("allows only one concurrent send for the same armed step and stops an already-aborted turn before send", async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-local handler types.
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    const bindings = new Map<string, Binding>([
      ["fake-concurrent", { sessionUid: "uid-concurrent", generation: 1, mode: "direct" }],
      ["fake-aborted", { sessionUid: "uid-aborted", generation: 1, mode: "direct" }],
    ]);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<unknown>();
    const { ports, sends, mirrored } = makePorts(bindings, () => {
      started.resolve();
      return gate.promise;
    });
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);

    const preStep = handlers.get("agent/pre-step")!;
    const llmStream = handlers.get("llm/stream")!;
    const next = vi.fn(() => ({ marker: "downstream" }) as any);

    const controller = new AbortController();
    const original = {
      id: "concurrent-message",
      role: "user",
      content: [{ type: "text", text: "same step" }],
      source: { kind: "user" },
    };
    await preStep({
      agent: { id: "fake-concurrent", session: { id: "fake-concurrent" } },
      messages: [original],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [original] }));
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([original]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "fake-concurrent",
      signal: controller.signal,
    });

    const firstChunks: any[] = [];
    const first = (async () => {
      for await (const chunk of llmStream(request, next)) firstChunks.push(chunk);
    })();
    await started.promise;
    expect(sends).toHaveLength(1);

    const secondChunks: any[] = [];
    for await (const chunk of llmStream(request, next)) secondChunks.push(chunk);
    expect(secondChunks).toEqual([
      { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_DUPLICATE" }) } },
    ]);
    expect(sends).toHaveLength(1);
    expect(mirrored).toHaveLength(0);

    gate.resolve({ status: "completed", reply: "winner reply" });
    await first;
    expect(firstChunks).toEqual([
      { type: "block-start", index: 0, blockType: "text" },
      { type: "text-delta", index: 0, text: "winner reply" },
      { type: "block-end", index: 0, block: { type: "text", text: "winner reply" } },
      { type: "finish", reason: { kind: "stop" } },
    ]);
    expect(sends).toHaveLength(1);
    expect(mirrored).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();

    // A turn already canceled before llm/stream never calls send and never
    // falls through to local inference.
    const abortedController = new AbortController();
    abortedController.abort();
    const abortedOriginal = {
      id: "aborted-message",
      role: "user",
      content: [{ type: "text", text: "aborted before request" }],
      source: { kind: "user" },
    };
    await preStep({
      agent: { id: "fake-aborted", session: { id: "fake-aborted" } },
      messages: [abortedOriginal],
      turn: 1,
      step: 1,
      signal: abortedController.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [abortedOriginal] }));
    const abortedRequest = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([abortedOriginal]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "fake-aborted",
      signal: abortedController.signal,
    });
    const abortedChunks: any[] = [];
    for await (const chunk of llmStream(abortedRequest, next)) abortedChunks.push(chunk);
    expect(abortedChunks).toEqual([
      { type: "finish", reason: { kind: "aborted", failure: expect.objectContaining({ code: "ABORTED" }) } },
    ]);
    expect(sends).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
  });
});

describe("M1 known direct resolve unavailable never falls back locally", () => {
  it("keeps lastDirect on marker/throw/async failure and stops known direct; never-direct error stays native", async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    let resolveMode: "direct" | "unavailable" | "throw" | "async" = "direct";
    const binds: Array<{ sessionUid: string; generation: number; mode: "direct" }> = [];
    const ports: AgentLinkRelayPorts = {
      resolve(hostSessionId: string) {
        if (hostSessionId !== "host-known" && hostSessionId !== "host-unbound") return null;
        if (resolveMode === "unavailable") return { unavailable: true };
        if (resolveMode === "throw") throw new Error("mapping DB temporarily unavailable");
        if (resolveMode === "async") return Promise.resolve({ sessionUid: "uid-known", generation: 1, mode: "direct" }) as never;
        if (hostSessionId === "host-unbound") return null;
        return { sessionUid: "uid-known", generation: 1, mode: "direct" };
      },
      send: async (input) => {
        binds.push({ sessionUid: input.sessionUid, generation: input.generation, mode: "direct" });
        return { status: "completed", reply: "remote reply" };
      },
    };
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);
    const preStep = handlers.get("agent/pre-step")!;
    const llmStream = handlers.get("llm/stream")!;
    const controller = new AbortController();
    const original = {
      id: "m1-message-1",
      role: "user",
      content: [{ type: "text", text: "M1原文" }],
      source: { kind: "user" },
    };
    const decision = await preStep({
      agent: { id: "host-known", session: { id: "host-known" } },
      messages: [original],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [original] }));
    expect(decision).toEqual({ kind: "enter", messages: [original] });
    // Establish lastDirect, then clear the armed capture as a later turn would.
    const statusHandler = handlers.get("agent/status")!;
    statusHandler({ status: "idle", agent: { id: "host-known", session: { id: "host-known" } } });

    for (const mode of ["unavailable", "throw", "async"] as const) {
      resolveMode = mode;
      const next = vi.fn(() => ({ sentinel: true }) as any);
      const chunks: any[] = [];
      for await (const chunk of llmStream(Object.freeze({
        provider: "mock",
        model: "mock",
        messages: Object.freeze([original]),
        toolHistory: { tools: [], updates: [] },
        sessionId: "host-known",
        signal: controller.signal,
      }), next)) chunks.push(chunk);
      expect(next, mode).not.toHaveBeenCalled();
      expect(binds, mode).toHaveLength(0);
      expect(chunks, mode).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_RESOLVE_FAILED" }) } },
      ]);
    }

    // A session that never had direct evidence keeps its native handling on the same resolve error.
    resolveMode = "unavailable";
    const nextNative = vi.fn(() => (async function* () {
      yield { type: "finish", reason: { kind: "stop" } };
    })());
    const nativeChunks: any[] = [];
    for await (const chunk of llmStream(Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([original]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "host-unbound",
      signal: controller.signal,
    }), nextNative)) nativeChunks.push(chunk);
    expect(nextNative).toHaveBeenCalledTimes(1);
    expect(nativeChunks).toEqual([{ type: "finish", reason: { kind: "stop" } }]);
    expect(binds).toHaveLength(0);
  });
});

describe("M1 undefined resolve is unavailable; only explicit null is confirmed absent", () => {
  it("known direct undefined rejects with no text/mirror/next; explicit null goes native; restored direct still replies", async () => {
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    let resolveMode: "direct" | "undefined" | "null" = "direct";
    const binds: Array<{ sessionUid: string; generation: number; mode: "direct" }> = [];
    let mirrored = 0;
    const ports: AgentLinkRelayPorts = {
      resolve(hostSessionId: string) {
        if (hostSessionId !== "host-known" && hostSessionId !== "host-unbound") return null;
        if (hostSessionId === "host-unbound") return null;
        if (resolveMode === "undefined") return undefined as never;
        if (resolveMode === "null") return null;
        return { sessionUid: "uid-known", generation: 1, mode: "direct" };
      },
      send: async (input) => {
        binds.push({ sessionUid: input.sessionUid, generation: input.generation, mode: "direct" });
        return { status: "completed", reply: "remote reply" };
      },
      onMirrored: () => {
        mirrored += 1;
      },
    };
    const dispose = installAgentLinkRelay(fakeCtx as any, ports);
    cleanups.push(dispose);
    const preStep = handlers.get("agent/pre-step")!;
    const llmStream = handlers.get("llm/stream")!;
    const controller = new AbortController();
    const agent = { id: "host-known", session: { id: "host-known" } };
    const original = {
      id: "undefined-m1-1",
      role: "user",
      content: [{ type: "text", text: "M1 原文" }],
      source: { kind: "user" },
    };
    const pre = (message: typeof original) => preStep({
      agent,
      messages: [message],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [message] }));
    const runStream = async (message: typeof original, sessionId = "host-known") => {
      const next = vi.fn(() => (async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      })());
      const chunks: any[] = [];
      const request = Object.freeze({
        provider: "mock",
        model: "mock",
        messages: Object.freeze([message]),
        toolHistory: { tools: [], updates: [] },
        sessionId,
        signal: controller.signal,
      });
      for await (const chunk of llmStream(request, next)) chunks.push(chunk);
      return { nextCalls: next.mock.calls.length, chunks };
    };

    expect(await pre(original)).toEqual({ kind: "enter", messages: [original] });
    handlers.get("agent/status")!({ status: "idle", agent });

    resolveMode = "undefined";
    const blocked = await runStream(original);
    expect(blocked.nextCalls).toBe(0);
    expect(binds).toHaveLength(0);
    expect(mirrored).toBe(0);
    expect(blocked.chunks).toEqual([
      { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_RESOLVE_FAILED" }) } },
    ]);
    expect(JSON.stringify(blocked.chunks)).not.toContain("remote reply");

    // Only explicit null mapping is confirmed absence for the ordinary native path.
    resolveMode = "null";
    const native = await runStream(original);
    expect(native.nextCalls).toBe(1);
    expect(native.chunks).toEqual([{ type: "finish", reason: { kind: "stop" } }]);
    expect(binds).toHaveLength(0);
    expect(mirrored).toBe(0);

    // Restored direct still takes over and returns its reply once.
    resolveMode = "direct";
    const second = { ...original, id: "undefined-m1-2" };
    expect(await pre(second)).toEqual({ kind: "enter", messages: [second] });
    const replied = await runStream(second);
    expect(replied.nextCalls).toBe(0);
    expect(binds).toEqual([{ sessionUid: "uid-known", generation: 1, mode: "direct" }]);
    expect(mirrored).toBe(1);
    const text = replied.chunks
      .filter((chunk: any) => chunk?.type === "text-delta")
      .map((chunk: any) => chunk.text)
      .join("");
    expect(text).toBe("remote reply");
  });
});

describe("agent-link relay — post-settlement re-verification and trusted settlement generation", () => {
  const REPLY = "OLD-CONTENT-绝不可重放";

  function makeSettlementHarness(options: {
    binding?: Binding | null;
    send?: () => unknown;
    resolve?: (hostSessionId: string) => unknown;
    resolveAfterSend?: (hostSessionId: string) => unknown;
    mirroredImpl?: (input: unknown) => unknown;
  } = {}) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test-local handler types.
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    const bindings = new Map<string, Binding>();
    if (options.binding !== null) {
      bindings.set("host-post", options.binding ?? { sessionUid: "uid-a", generation: 1, mode: "direct" });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- send input is asserted as plain data.
    const sends: any[] = [];
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirror payload is asserted as plain data.
    const mirrored: any[] = [];
    let afterSend = false;
    let dispose!: () => void;
    const ports: AgentLinkRelayPorts = {
      resolve(hostSessionId) {
        if (afterSend && options.resolveAfterSend !== undefined) return options.resolveAfterSend(hostSessionId) as never;
        if (options.resolve !== undefined) return options.resolve(hostSessionId) as never;
        return (bindings.get(hostSessionId) ?? null) as never;
      },
      send(input) {
        sends.push(input);
        const result = options.send !== undefined
          ? options.send()
          : { status: "completed", reply: REPLY, eventId: "evt-old" };
        afterSend = true;
        return Promise.resolve(result) as Promise<never>;
      },
      onMirrored(input) {
        mirrored.push(input);
        return options.mirroredImpl?.(input) as void;
      },
    };
    dispose = installAgentLinkRelay(fakeCtx as never, ports);
    cleanups.push(dispose);
    return { handlers, bindings, sends, mirrored, dispose };
  }

  async function runSettlementTurn(
    h: ReturnType<typeof makeSettlementHarness>,
    options: { sessionId?: string; onChunk?: (chunk: any, controller: AbortController) => void } = {},
  ) {
    const sessionId = options.sessionId ?? "host-post";
    const preStep = h.handlers.get("agent/pre-step")!;
    const llmStream = h.handlers.get("llm/stream")!;
    const controller = new AbortController();
    const original = {
      id: "settlement-message-1",
      role: "user",
      content: [{ type: "text", text: "结算复核原文" }],
      source: { kind: "user" },
    };
    const decision = await preStep({
      agent: { id: sessionId, session: { id: sessionId } },
      messages: [original],
      turn: 1,
      step: 1,
      signal: controller.signal,
    }, () => Promise.resolve({ kind: "enter", messages: [original] }));
    expect(decision).toEqual({ kind: "enter", messages: [original] });
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([original]),
      toolHistory: { tools: [], updates: [] },
      sessionId,
      signal: controller.signal,
    });
    const next = vi.fn(() => ({ sentinel: "native-local" }) as any);
    const chunks: any[] = [];
    for await (const chunk of llmStream(request, next)) {
      chunks.push(chunk);
      options.onChunk?.(chunk, controller);
    }
    return { chunks, next, controller, request };
  }

  function withSettlement(value: Record<string, unknown>, generation: number): Record<string, unknown> {
    Object.defineProperty(value, "generation", {
      value: generation, enumerable: false, configurable: true, writable: false,
    });
    return value;
  }

  it("discards the settled reply when the host mapping changes, disagrees, is lost or cannot be resolved after the send", async () => {
    const cases: Array<{
      name: string;
      code: string;
      mutate?: (bindings: Map<string, Binding>) => void;
      resolveAfterSend?: () => unknown;
    }> = [
      {
        name: "session-uid-changed", code: "AGENT_LINK_BINDING_CHANGED",
        mutate: (b) => { b.set("host-post", { sessionUid: "uid-other", generation: 1, mode: "direct" }); },
      },
      {
        name: "mode-changed", code: "AGENT_LINK_BINDING_CHANGED",
        mutate: (b) => { b.set("host-post", { sessionUid: "uid-a", generation: 1, mode: "self" }); },
      },
      {
        name: "generation-advanced-without-proof", code: "AGENT_LINK_BINDING_CHANGED",
        mutate: (b) => { b.set("host-post", { sessionUid: "uid-a", generation: 2, mode: "direct" }); },
      },
      {
        name: "mapping-lost", code: "AGENT_LINK_BINDING_CHANGED",
        mutate: (b) => { b.delete("host-post"); },
      },
      { name: "resolve-unavailable", code: "AGENT_LINK_RESOLVE_FAILED", resolveAfterSend: () => ({ unavailable: true }) },
      { name: "resolve-throws", code: "AGENT_LINK_RESOLVE_FAILED", resolveAfterSend: () => { throw new Error("mapping down"); } },
      { name: "resolve-rejects", code: "AGENT_LINK_RESOLVE_FAILED", resolveAfterSend: () => Promise.reject(new Error("mapping rejected")) },
      { name: "resolve-async-pending", code: "AGENT_LINK_RESOLVE_FAILED", resolveAfterSend: () => new Promise(() => {}) },
    ];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const entry of cases) {
        let bindings!: Map<string, Binding>;
        const h = makeSettlementHarness({
          send: () => {
            entry.mutate?.(bindings);
            return { status: "completed", reply: REPLY, eventId: "evt-old" };
          },
          ...(entry.resolveAfterSend !== undefined ? { resolveAfterSend: entry.resolveAfterSend } : {}),
        });
        bindings = h.bindings;
        const { chunks, next } = await runSettlementTurn(h);
        expect(next, entry.name).not.toHaveBeenCalled();
        expect(h.sends, entry.name).toHaveLength(1);
        expect(h.mirrored, entry.name).toHaveLength(0);
        expect(chunks, entry.name).toEqual([
          { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: entry.code }) } },
        ]);
        expect(JSON.stringify(chunks), entry.name).not.toContain(REPLY);
      }
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("accepts only this request's own trusted settlement generation (G or G+1) and refuses arbitrary newer or unproven generations", async () => {
    {
      let bindings!: Map<string, Binding>;
      const h = makeSettlementHarness({
        send: () => {
          bindings.set("host-post", { sessionUid: "uid-a", generation: 2, mode: "direct" });
          return withSettlement({ status: "completed", reply: "trusted-create-reply", eventId: "evt-t" }, 2);
        },
      });
      bindings = h.bindings;
      const { chunks, next } = await runSettlementTurn(h);
      expect(next).not.toHaveBeenCalled();
      expect(h.sends).toHaveLength(1);
      expect(h.mirrored).toHaveLength(1);
      expect(chunks).toEqual([
        { type: "block-start", index: 0, blockType: "text" },
        { type: "text-delta", index: 0, text: "trusted-create-reply" },
        { type: "block-end", index: 0, block: { type: "text", text: "trusted-create-reply" } },
        { type: "finish", reason: { kind: "stop" } },
      ]);
    }
    {
      const h = makeSettlementHarness({
        send: () => withSettlement({ status: "completed", reply: "stable-reply", eventId: "evt-s" }, 1),
      });
      const { chunks } = await runSettlementTurn(h);
      expect(h.mirrored).toHaveLength(1);
      expect(chunks.filter(chunk => chunk.type === "text-delta" && chunk.text === "stable-reply")).toHaveLength(1);
    }
    {
      let bindings!: Map<string, Binding>;
      const h = makeSettlementHarness({
        send: () => {
          bindings.set("host-post", { sessionUid: "uid-a", generation: 2, mode: "direct" });
          return { status: "completed", reply: REPLY, eventId: "evt-n" };
        },
      });
      bindings = h.bindings;
      const { chunks } = await runSettlementTurn(h);
      expect(h.mirrored).toHaveLength(0);
      expect(chunks).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }) } },
      ]);
      expect(JSON.stringify(chunks)).not.toContain(REPLY);
    }
    {
      let bindings!: Map<string, Binding>;
      const h = makeSettlementHarness({
        send: () => {
          bindings.set("host-post", { sessionUid: "uid-a", generation: 3, mode: "direct" });
          return withSettlement({ status: "completed", reply: REPLY, eventId: "evt-a" }, 3);
        },
      });
      bindings = h.bindings;
      const { chunks } = await runSettlementTurn(h);
      expect(h.mirrored).toHaveLength(0);
      expect(chunks).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }) } },
      ]);
      expect(JSON.stringify(chunks)).not.toContain(REPLY);
    }
    {
      const h = makeSettlementHarness({
        send: () => withSettlement({ status: "completed", reply: REPLY, eventId: "evt-m" }, 2),
      });
      const { chunks } = await runSettlementTurn(h);
      expect(h.mirrored).toHaveLength(0);
      expect(chunks).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }) } },
      ]);
    }
  });

  it("between block-start and the first content block, clear, cancel, unload or mapping loss suppresses old text, block-end and mirror", async () => {
    const cases: Array<{ name: "clear" | "cancel" | "dispose" | "mapping-lost"; kind: "error" | "aborted"; code: string }> = [
      { name: "clear", kind: "error", code: "AGENT_LINK_BINDING_CHANGED" },
      { name: "cancel", kind: "aborted", code: "ABORTED" },
      { name: "dispose", kind: "error", code: "AGENT_LINK_DISPOSED" },
      { name: "mapping-lost", kind: "error", code: "AGENT_LINK_BINDING_CHANGED" },
    ];
    for (const scenario of cases) {
      const h = makeSettlementHarness();
      const { chunks, next } = await runSettlementTurn(h, {
        onChunk: (chunk, controller) => {
          if (chunk.type !== "block-start") return;
          if (scenario.name === "clear") {
            h.bindings.set("host-post", { sessionUid: "uid-a", generation: 2, mode: "direct" });
          } else if (scenario.name === "cancel") {
            controller.abort();
          } else if (scenario.name === "dispose") {
            h.dispose();
          } else {
            h.bindings.delete("host-post");
          }
        },
      });
      expect(next, scenario.name).not.toHaveBeenCalled();
      expect(h.sends, scenario.name).toHaveLength(1);
      expect(h.mirrored, scenario.name).toHaveLength(0);
      expect(chunks, scenario.name).toEqual([
        { type: "block-start", index: 0, blockType: "text" },
        { type: "finish", reason: { kind: scenario.kind, failure: expect.objectContaining({ code: scenario.code }) } },
      ]);
      expect(chunks.some(chunk => chunk.type === "text-delta" || chunk.type === "block-end"), scenario.name).toBe(false);
      expect(JSON.stringify(chunks), scenario.name).not.toContain(REPLY);
    }
  });

  it("dispose between the completed send and first block suppresses all output; a rejecting mirror recorder is observed without unhandled rejections", async () => {
    {
      const holder: { h?: ReturnType<typeof makeSettlementHarness> } = {};
      const h = makeSettlementHarness({
        send: () => {
          holder.h!.dispose();
          return { status: "completed", reply: REPLY, eventId: "evt-d" };
        },
      });
      holder.h = h;
      const { chunks, next } = await runSettlementTurn(h);
      expect(next).not.toHaveBeenCalled();
      expect(h.sends).toHaveLength(1);
      expect(h.mirrored).toHaveLength(0);
      expect(chunks).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_DISPOSED" }) } },
      ]);
      expect(JSON.stringify(chunks)).not.toContain(REPLY);
    }
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const h = makeSettlementHarness({
        send: () => ({ status: "completed", reply: "mirror-reject-reply", eventId: "evt-mr" }),
        mirroredImpl: () => Promise.reject(new Error("mirror async failed")),
      });
      const { chunks } = await runSettlementTurn(h);
      expect(h.mirrored).toHaveLength(1);
      expect(chunks.filter(chunk => chunk.type === "text-delta" && chunk.text === "mirror-reject-reply")).toHaveLength(1);
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("agent-link relay — real host stream boundaries with the real runtime, service and store", () => {
  const RELAY_REPLY = "FIXTURE-REPLY-真实流";
  const FP = "fp-relay-flow";

  async function createRelayFlow(options: { pending?: boolean } = {}) {
    const db = new DatabaseSync(":memory:");
    ensureMigrations(db as never, "control");
    const scope = { app: "dsh", deviceId: "local", profileId: "scope-a", workspace: process.cwd() };
    const capabilities = {
      tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
      create: true, resume: true, context: true, observe: true,
    };
    const counters = { sent: 0, created: 0, mirrored: 0 };
    const driver = {
      scope,
      capabilities,
      async list() { return { complete: true, targets: [] }; },
      async inspect(nativeId: string) { return { status: "ready", target: { ...scope, nativeId, title: "control" } }; },
      async create() { counters.created += 1; return { ...scope, nativeId: "new", title: "created" }; },
      async send() { counters.sent += 1; return { status: "completed", reply: RELAY_REPLY, eventId: "evt-1" }; },
      async close() {},
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- minimal trusted ports for the relay path only.
    const service = new AgentLinkService(db as any, { authorize: () => true, authorizeNotes: () => true });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- only resolve/send ports are exercised here.
    const runtime = createAgentLinkRuntime({
      service,
      getHostSession: (sessionUid: string) => ({ sessionUid, cwd: scope.workspace }),
      resolveSessionUid: () => "src",
      getAuthorizedNotes: () => [],
      createDriver: () => ({ driver, expectedFingerprint: FP }),
      readFingerprint: () => FP,
    } as any);
    service.registerDriver(driver as never);
    if (options.pending === true) {
      await service.bindForNextTurn({
        ...scope, sessionUid: "src", mode: "direct", tier: "sidebar", keepContext: true,
        identityFingerprint: FP, title: "control",
      });
    } else {
      await service.bindExisting({
        ...scope, sessionUid: "src", mode: "direct", tier: "sidebar", keepContext: true,
        identityFingerprint: FP, nativeId: "original",
      });
    }
    service.unregisterDriver(scope as never);
    const close = async (): Promise<void> => {
      try { await runtime.close(); } catch { /* best effort */ }
      try { db.close(); } catch { /* best effort */ }
    };
    return { db, scope, service, runtime, driver, counters, close };
  }

  it("real host stream: clearing the binding right after the first block-start emits no old text, no block-end, no mirror and no local inference", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const flow = await createRelayFlow();
    cleanups.push(flow.close);
    const dispose = installAgentLinkRelay(ctx, {
      resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
      send: (input) => flow.runtime.sendForMode("direct", input),
      onMirrored: () => { flow.counters.mirrored += 1; },
    });
    cleanups.push(dispose);
    const agent = await harness.create("relay-flow-clear-after-block-start", { provider: "mock", model: "mock" });
    const frames: any[] = [];
    let cleared = false;
    ctx.on("agent/assistant-stream", ({ agent: subject, frame }: any) => {
      if (subject !== agent) return;
      frames.push(frame);
      if (!cleared && frame?.type === "chunk" && frame.chunk?.type === "block-start") {
        cleared = true;
        expect(flow.service.clear("src", 1)).toBe(true);
      }
    });
    agent.followup(userMessage(dsh, "首块后撤销原文"));
    await agent.whenIdle();
    expect(cleared).toBe(true);
    expect(flow.counters.sent).toBe(1);
    expect(flow.counters.created).toBe(0);
    expect(flow.counters.mirrored).toBe(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(frames.some(frame => frame?.type === "chunk" && (
      frame.chunk?.type === "text-delta" || frame.chunk?.type === "block-end"
    ))).toBe(false);
    expect(JSON.stringify(eventsOf(agent))).not.toContain(RELAY_REPLY);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }),
    });
  });

  it("real host stream: quarantining the identity right after block-start emits no old text, no block-end, no stop, no mirror and no local inference", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const flow = await createRelayFlow();
    cleanups.push(flow.close);
    const dispose = installAgentLinkRelay(ctx, {
      resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
      send: (input) => flow.runtime.sendForMode("direct", input),
      onMirrored: () => { flow.counters.mirrored += 1; },
    });
    cleanups.push(dispose);
    const agent = await harness.create("relay-flow-quarantine-after-block-start", { provider: "mock", model: "mock" });
    const frames: any[] = [];
    let quarantined = false;
    ctx.on("agent/assistant-stream", ({ agent: subject, frame }: any) => {
      if (subject !== agent) return;
      frames.push(frame);
      if (!quarantined && frame?.type === "chunk" && frame.chunk?.type === "block-start") {
        quarantined = true;
        expect(flow.service.quarantineIdentity("src", 1, "IDENTITY_CHANGED")).not.toBeNull();
      }
    });
    agent.followup(userMessage(dsh, "身份隔离后旧文不得输出"));
    await agent.whenIdle();
    expect(quarantined).toBe(true);
    expect(flow.counters.sent).toBe(1);
    expect(flow.counters.created).toBe(0);
    expect(flow.counters.mirrored).toBe(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(frames.some(frame => frame?.type === "chunk" && (
      frame.chunk?.type === "text-delta" || frame.chunk?.type === "block-end"
    ))).toBe(false);
    expect(JSON.stringify(eventsOf(agent))).not.toContain(RELAY_REPLY);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }),
    });
    // Route classification stays direct; the row is mismatch with a broken pin and no retained old content.
    expect(flow.runtime.resolveSendBinding("host-relay-flow")).toMatchObject({
      sessionUid: "src", generation: 1, mode: "direct",
    });
    expect(flow.service.getBinding("src")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false,
    });
    expect(flow.service.getBindingIdentity("src")).toMatchObject({ broken: true });
    expect(flow.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns WHERE session_uid = 'src'").get())
      .toMatchObject({ n: 0 });
    const receipts = flow.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE session_uid = 'src'",
    ).all() as Array<{ resultJson?: string }>;
    expect(receipts.length).toBeGreaterThan(0);
    expect(receipts.some(row => String(row.resultJson ?? "").includes(RELAY_REPLY))).toBe(false);
  });

  it("real host stream: cancelling the turn right after block-start commits no old text and no mirror", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const flow = await createRelayFlow();
    cleanups.push(flow.close);
    const dispose = installAgentLinkRelay(ctx, {
      resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
      send: (input) => flow.runtime.sendForMode("direct", input),
      onMirrored: () => { flow.counters.mirrored += 1; },
    });
    cleanups.push(dispose);
    const agent = await harness.create("relay-flow-cancel-after-block-start", { provider: "mock", model: "mock" });
    const frames: any[] = [];
    let cancelled = false;
    ctx.on("agent/assistant-stream", ({ agent: subject, frame }: any) => {
      if (subject !== agent) return;
      frames.push(frame);
      if (!cancelled && frame?.type === "chunk" && frame.chunk?.type === "block-start") {
        cancelled = true;
        agent.cancel({ kind: "user" });
      }
    });
    agent.followup(userMessage(dsh, "首块后取消原文"));
    await agent.whenIdle();
    expect(cancelled).toBe(true);
    expect(flow.counters.sent).toBe(1);
    expect(flow.counters.mirrored).toBe(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(frames.some(frame => frame?.type === "chunk" && (
      frame.chunk?.type === "text-delta" || frame.chunk?.type === "block-end"
    ))).toBe(false);
    expect(JSON.stringify(eventsOf(agent))).not.toContain(RELAY_REPLY);
    expect(turnEndOf(agent)).toEqual({ kind: "aborted", reason: { kind: "user" } });
  });

  it("real host stream: unloading the relay between the completed send and the first block outputs nothing and mirrors nothing", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const flow = await createRelayFlow();
    cleanups.push(flow.close);
    let dispose: (() => void) | null = null;
    dispose = installAgentLinkRelay(ctx, {
      resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
      send: async (input) => {
        const result = await flow.runtime.sendForMode("direct", input);
        dispose?.();
        return result;
      },
      onMirrored: () => { flow.counters.mirrored += 1; },
    });
    cleanups.push(() => { dispose?.(); });
    const agent = await harness.create("relay-flow-dispose-before-output", { provider: "mock", model: "mock" });
    const frames: any[] = [];
    ctx.on("agent/assistant-stream", ({ agent: subject, frame }: any) => {
      if (subject === agent) frames.push(frame);
    });
    agent.followup(userMessage(dsh, "卸载原文"));
    await agent.whenIdle();
    expect(flow.counters.sent).toBe(1);
    expect(flow.counters.mirrored).toBe(0);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(frames.some(frame => frame?.type === "chunk" && (
      frame.chunk?.type === "block-start" || frame.chunk?.type === "text-delta" || frame.chunk?.type === "block-end"
    ))).toBe(false);
    expect(JSON.stringify(eventsOf(agent))).not.toContain(RELAY_REPLY);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_DISPOSED" }),
    });
  });

  it("real host stream: a host retry after the completed relay emits the reply once, mirrors once and never replays old plaintext locally", async () => {
    const { ctx, adapter, harness, dsh } = await createHost([]);
    const flow = await createRelayFlow();
    cleanups.push(flow.close);
    const dispose = installAgentLinkRelay(ctx, {
      resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
      send: (input) => flow.runtime.sendForMode("direct", input),
      onMirrored: () => { flow.counters.mirrored += 1; },
    });
    cleanups.push(dispose);
    const agent = await harness.create("relay-flow-retry", { provider: "mock", model: "mock" });
    let retried = false;
    ctx.on("agent/request-finish", async ({ agent: subject, reason }: any, next: () => Promise<any>) => {
      if (subject === agent && !retried && reason.kind === "stop") {
        retried = true;
        return { kind: "retry" };
      }
      return next();
    });
    agent.followup(userMessage(dsh, "重试原文"));
    await agent.whenIdle();
    expect(retried).toBe(true);
    expect(flow.counters.sent).toBe(1);
    expect(flow.counters.created).toBe(0);
    expect(flow.counters.mirrored).toBe(1);
    expect(adapter.requests).toHaveLength(0);
    expect(assistantMessagesOf(agent)).toHaveLength(0);
    expect(turnEndOf(agent)).toEqual({
      kind: "error",
      error: expect.objectContaining({ code: "AGENT_LINK_DUPLICATE" }),
    });
    expect(eventsOf(agent).filter((event: any) => event.type === "assistant/attempt").length).toBeGreaterThanOrEqual(2);
  });

  it("real host stream controls: an existing target completes once, and a pending first creation advances its own settlement generation and completes once", async () => {
    for (const pending of [false, true]) {
      const { ctx, adapter, harness, dsh } = await createHost([]);
      const flow = await createRelayFlow({ pending });
      cleanups.push(flow.close);
      const order: string[] = [];
      const dispose = installAgentLinkRelay(ctx, {
        resolve: (hostSessionId) => flow.runtime.resolveSendBinding(hostSessionId),
        send: (input) => flow.runtime.sendForMode("direct", input),
        onMirrored: () => {
          flow.counters.mirrored += 1;
          order.push("mirrored");
        },
      });
      cleanups.push(dispose);
      const agent = await harness.create(`relay-flow-control-${pending ? "create" : "existing"}`, { provider: "mock", model: "mock" });
      ctx.on("session/event", (session: any, event: any) => {
        if (session === agent.session && event.type === "assistant/message") order.push("assistant");
      });
      agent.followup(userMessage(dsh, "首次创建对照原文"));
      await agent.whenIdle();
      expect(flow.counters.sent, String(pending)).toBe(1);
      expect(flow.counters.created, String(pending)).toBe(pending ? 1 : 0);
      expect(flow.counters.mirrored, String(pending)).toBe(1);
      expect(adapter.requests, String(pending)).toHaveLength(0);
      const replies = assistantMessagesOf(agent);
      expect(replies, String(pending)).toHaveLength(1);
      expect(replies[0].data.message.content, String(pending)).toEqual([{ type: "text", text: RELAY_REPLY }]);
      expect(turnEndOf(agent), String(pending)).toEqual({ kind: "completed" });
      expect(order, String(pending)).toEqual(["mirrored", "assistant"]);
      expect(flow.service.getBinding("src"), String(pending)).toMatchObject({
        status: "ready", generation: pending ? 2 : 1, nativeId: pending ? "new" : "original",
      });
    }
  });
});

describe("resolutionPolicy fail-closed — cold unreadable resolution never falls back to native", () => {
  type StrictMode =
    | "direct" | "unavailable" | "undefined" | "reject" | "throw"
    | "malformed" | "zero-generation" | "self" | "command" | "null";
  const errorFinish = (code: string) => [{
    type: "finish",
    reason: { kind: "error", failure: expect.objectContaining({ code }) },
  }];

  function makeStrictHarness(options: { withResolve?: boolean } = {}) {
    const handlers = new Map<string, (...args: any[]) => any>();
    const fakeCtx = {
      on(event: string, listener: (...args: any[]) => any) {
        handlers.set(event, listener);
        return () => { handlers.delete(event); };
      },
    };
    let mode: StrictMode = "direct";
    let sends = 0;
    let mirrored = 0;
    const sendInputs: any[] = [];
    const ports: Record<string, unknown> = {
      resolutionPolicy: "fail-closed",
      ...(options.withResolve === false ? {} : {
        resolve(hostSessionId: string) {
          if (hostSessionId !== "host-strict") return null;
          if (mode === "direct") return { sessionUid: "uid-strict", generation: 3, mode: "direct" as const };
          if (mode === "unavailable") return { unavailable: true } as const;
          if (mode === "undefined") return undefined;
          if (mode === "reject") return Promise.reject(new Error("mapping rejected")) as never;
          if (mode === "throw") throw new Error("mapping read failed");
          if (mode === "malformed") return { sessionUid: "uid-strict", generation: 3, mode: "mystery" } as never;
          if (mode === "zero-generation") return { sessionUid: "uid-strict", generation: 0, mode: "direct" } as never;
          if (mode === "null") return null;
          return { sessionUid: "uid-strict", generation: 3, mode: mode as "self" | "command" };
        },
      }),
      send: async (input: any) => {
        sends += 1;
        sendInputs.push(input);
        return { status: "completed", reply: "strict remote reply" };
      },
      onMirrored: () => { mirrored += 1; },
    };
    const dispose = installAgentLinkRelay(fakeCtx as never, ports as unknown as AgentLinkRelayPorts);
    cleanups.push(dispose);
    const llmStream = handlers.get("llm/stream")!;
    const agent = { id: "host-strict", session: { id: "host-strict" } };
    let seq = 0;
    const makeMessage = (text: string) => ({
      id: `strict-cold-${++seq}`,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    });
    const pre = (message: any, signal: AbortSignal) => handlers.get("agent/pre-step")!({
      agent, messages: [message], turn: 1, step: 1, signal,
    }, () => Promise.resolve({ kind: "enter", messages: [message] }));
    const stream = async (message: any, signal: AbortSignal) => {
      const next = vi.fn(() => (async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      })());
      const chunks: any[] = [];
      const request = Object.freeze({
        provider: "mock",
        model: "mock",
        messages: Object.freeze([message]),
        toolHistory: { tools: [], updates: [] },
        sessionId: "host-strict",
        signal,
      });
      for await (const chunk of llmStream(request, next)) chunks.push(chunk);
      return { next, chunks };
    };
    const nativeTurn = async (message: any, signal: AbortSignal) => ({
      decision: await pre(message, signal),
      ...await stream(message, signal),
    });
    return {
      handlers,
      llmStream,
      pre,
      stream,
      nativeTurn,
      makeMessage,
      idle: () => handlers.get("agent/status")!({ status: "idle", agent }),
      setMode: (next: StrictMode) => { mode = next; },
      sends: () => sends,
      mirrored: () => mirrored,
      sendInputs,
    };
  }

  it("cold unavailable/undefined/reject/throw/malformed/zero-generation rejects at pre-step and on a skipped-pre-step main stream; explicit null and self/command stay native; direct recovers once", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      for (const mode of ["unavailable", "undefined", "reject", "throw", "malformed", "zero-generation"] as const) {
        const h = makeStrictHarness();
        h.setMode(mode);
        const signal = new AbortController().signal;
        const skipped = await h.stream(h.makeMessage(`skipped ${mode}`), signal);
        expect(h.sends(), mode).toBe(0);
        expect(h.mirrored(), mode).toBe(0);
        expect(h.sendInputs, mode).toHaveLength(0);
        expect(skipped.next, mode).not.toHaveBeenCalled();
        expect(skipped.chunks, mode).toEqual(errorFinish(mode === "zero-generation" ? "AGENT_LINK_UNMATCHED" : "AGENT_LINK_RESOLVE_FAILED"));
        expect(JSON.stringify(skipped.chunks), mode).not.toContain("strict remote reply");
        expect(await h.pre(h.makeMessage(`pre ${mode}`), signal), mode).toEqual({ kind: "reject" });
        for (const nativeMode of ["null", "self", "command"] as const) {
          h.setMode(nativeMode);
          const message = h.makeMessage(`${nativeMode} ${mode}`);
          const native = await h.nativeTurn(message, signal);
          expect(native.decision, `${mode}/${nativeMode}`).toEqual({ kind: "enter", messages: [message] });
          expect(native.next, `${mode}/${nativeMode}`).toHaveBeenCalledTimes(1);
          expect(native.chunks, `${mode}/${nativeMode}`).toEqual([{ type: "finish", reason: { kind: "stop" } }]);
          expect(h.sends(), `${mode}/${nativeMode}`).toBe(0);
          expect(h.mirrored(), `${mode}/${nativeMode}`).toBe(0);
        }
        h.setMode("direct");
        const recoverMessage = h.makeMessage(`recover ${mode}`);
        const recovered = await h.nativeTurn(recoverMessage, signal);
        expect(recovered.decision, mode).toEqual({ kind: "enter", messages: [recoverMessage] });
        expect(recovered.next, mode).not.toHaveBeenCalled();
        expect(h.sends(), mode).toBe(1);
        expect(h.mirrored(), mode).toBe(1);
        expect(h.sendInputs[0], mode).toMatchObject({
          sessionUid: "uid-strict",
          generation: 3,
          requestId: `agent-link:${recoverMessage.id}`,
          text: `recover ${mode}`,
        });
        const text = recovered.chunks
          .filter((chunk: any) => chunk?.type === "text-delta")
          .map((chunk: any) => chunk.text)
          .join("");
        expect(text, mode).toBe("strict remote reply");
        expect(recovered.chunks.at(-1), mode).toEqual({ type: "finish", reason: { kind: "stop" } });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("keeps known-direct evidence strict, refuses mismatch while resolution is unavailable, and leaves auxiliary non-main streams native", async () => {
    const h = makeStrictHarness();
    const signal = new AbortController().signal;
    const firstMessage = h.makeMessage("warm direct");
    expect(await h.pre(firstMessage, signal)).toEqual({ kind: "enter", messages: [firstMessage] });
    h.idle();
    h.setMode("throw");
    const blockedMessage = h.makeMessage("after warm");
    expect(await h.pre(blockedMessage, signal)).toEqual({ kind: "reject" });
    const blocked = await h.stream(blockedMessage, signal);
    expect(blocked.next).not.toHaveBeenCalled();
    expect(blocked.chunks).toEqual(errorFinish("AGENT_LINK_RESOLVE_FAILED"));
    expect(h.sends()).toBe(0);

    h.setMode("direct");
    const armedMessage = h.makeMessage("armed");
    expect(await h.pre(armedMessage, signal)).toEqual({ kind: "enter", messages: [armedMessage] });
    h.setMode("throw");
    const mismatch = await h.stream(h.makeMessage("mismatch"), signal);
    expect(mismatch.next).not.toHaveBeenCalled();
    expect(mismatch.chunks).toEqual(errorFinish("AGENT_LINK_UNMATCHED"));
    expect(h.sends()).toBe(0);

    const auxNext = vi.fn(() => "native-auxiliary");
    const auxRequest = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([h.makeMessage("aux")]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "host-strict",
      signal,
      purpose: "compaction",
    });
    expect(h.llmStream(auxRequest, auxNext)).toBe("native-auxiliary");
    expect(auxNext).toHaveBeenCalledTimes(1);
    const unmarkedNext = vi.fn(() => "native-unmarked");
    const unmarkedRequest = {
      provider: "mock",
      model: "mock",
      messages: [h.makeMessage("unmarked")],
      toolHistory: { tools: [], updates: [] },
      sessionId: "host-strict",
      signal,
    };
    expect(h.llmStream(unmarkedRequest, unmarkedNext)).toBe("native-unmarked");
    expect(unmarkedNext).toHaveBeenCalledTimes(1);
    expect(h.sends()).toBe(0);
    expect(h.mirrored()).toBe(0);
  });

  it("rejects invalid or throwing resolutionPolicy instead of silently permitting fallback, and a fail-closed port without resolve is unavailable", async () => {
    for (const variant of ["invalid-policy", "throwing-policy", "missing-resolve"] as const) {
      const handlers = new Map<string, (...args: any[]) => any>();
      const fakeCtx = {
        on(event: string, listener: (...args: any[]) => any) {
          handlers.set(event, listener);
          return () => { handlers.delete(event); };
        },
      };
      let sends = 0;
      const ports: Record<string, unknown> = {
        resolve: () => ({ unavailable: true }),
        send: async () => {
          sends += 1;
          return { status: "completed", reply: "never" };
        },
      };
      if (variant === "invalid-policy") ports.resolutionPolicy = "bogus";
      if (variant === "throwing-policy") {
        Object.defineProperty(ports, "resolutionPolicy", {
          get() { throw new Error("policy getter failed"); },
        });
      }
      if (variant === "missing-resolve") {
        ports.resolutionPolicy = "fail-closed";
        delete ports.resolve;
      }
      const dispose = installAgentLinkRelay(fakeCtx as never, ports as unknown as AgentLinkRelayPorts);
      cleanups.push(dispose);
      const agent = { id: "host-invalid", session: { id: "host-invalid" } };
      const signal = new AbortController().signal;
      const message = { id: `invalid-${variant}`, role: "user", content: [{ type: "text", text: "x" }], source: { kind: "user" } };
      const decision = await handlers.get("agent/pre-step")!({
        agent, messages: [message], turn: 1, step: 1, signal,
      }, () => Promise.resolve({ kind: "enter", messages: [message] }));
      expect(decision, variant).toEqual({ kind: "reject" });
      let next = 0;
      const chunks: any[] = [];
      for await (const chunk of handlers.get("llm/stream")!(Object.freeze({
        provider: "mock",
        model: "mock",
        messages: Object.freeze([message]),
        toolHistory: { tools: [], updates: [] },
        sessionId: "host-invalid",
        signal,
      }), () => {
        next += 1;
        return (async function* () {
          yield { type: "finish", reason: { kind: "stop" } };
        })();
      })) chunks.push(chunk);
      expect(next, variant).toBe(0);
      expect(chunks, variant).toEqual(errorFinish("AGENT_LINK_RESOLVE_FAILED"));
      expect(sends, variant).toBe(0);
    }
  });
});
