/**
 * Agent-link command mode tests.
 *
 * Two host layers are exercised:
 *  1. A host-shaped in-memory fixture that mirrors DSH 0.4.0-rc.1 structural contracts
 *     (`tools.include({get,getAll})` queried per Agent scope, `systemPrompt.context({...})`,
 *     `agents.get/list/turnBoundaryOf`, `session.readEvents`, `exec.agent`/`exec.toolStep`).
 *  2. One test that mounts the real built DSH modules (`@deepseek-ai/cordis`, SystemPrompt,
 *     ToolsService, NativeToolRegistry) from `DSH_SOURCE` and verifies that the real
 *     `ctx.tools.include` is scope-filtered and removable by our disposer, and that real
 *     `ctx.systemPrompt.assemble` renders our dynamic guidance. Only `sessionProjections`
 *     and `agents` are stubbed there (no full agent loop / model call); full host runtime
 *     wiring and real end-to-end tool execution remain the integrator's verification.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LinkResult } from "../src/shared/agent-link.ts";
import {
  AGENT_LINK_COMMAND_ERROR_CODES as CODES,
  AGENT_LINK_COMMAND_GUIDANCE_NAME,
  AGENT_LINK_COMMAND_GUIDANCE_ORDER,
  AGENT_LINK_COMMAND_MAX_TEXT_CHARS,
  AGENT_LINK_COMMAND_TOOL_NAME,
  AGENT_LINK_COMMAND_UNTRUSTED_NOTICE,
  installAgentLinkCommand,
  renderAgentLinkCommandGuidance,
  type AgentLinkCommandBinding,
  type AgentLinkCommandHandle,
  type AgentLinkCommandPorts,
  type AgentLinkCommandSendInput,
} from "../src/host/agent-link-command.ts";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

/* ------------------------------------------------------------------------------------------------
 * Host-shaped fixture
 * ---------------------------------------------------------------------------------------------- */

interface FakeSessionEvent {
  readonly type: string;
  readonly seq: number;
  readonly data?: unknown;
}

interface FakeAgentOptions {
  readonly origin?: "subagent" | "side" | "rewind";
  readonly delegationDepth?: number;
  readonly agentOrigin?: string;
  readonly agentDelegationDepth?: number;
  readonly userSourceKind?: string;
  readonly events?: readonly FakeSessionEvent[];
  readonly openTurnStartSeq?: number | null;
  readonly failRead?: boolean;
}

interface FakeAgent {
  readonly id: string;
  readonly session: {
    readonly id: string;
    readonly header: Record<string, unknown>;
    readonly events: readonly FakeSessionEvent[];
    readonly openTurnStartSeq: number | null;
    readEvents(fromSeq?: number): Promise<readonly FakeSessionEvent[]>;
  };
  readonly origin?: string;
  readonly delegationDepth?: number;
  readonly ctx: Record<string, unknown>;
}

function turnEvents(sourceKind = "user"): FakeSessionEvent[] {
  return [
    { type: "turn/start", seq: 0 },
    { type: "user/message", seq: 1, data: { role: "user", source: { kind: sourceKind } } },
  ];
}

function makeAgent(id: string, options: FakeAgentOptions = {}): FakeAgent {
  const header: Record<string, unknown> = { id };
  if (options.origin !== undefined) header.origin = options.origin;
  if (options.delegationDepth !== undefined) header.delegationDepth = options.delegationDepth;
  const events = options.events ?? turnEvents(options.userSourceKind ?? "user");
  const failRead = options.failRead === true;
  const session = {
    id,
    header,
    events,
    openTurnStartSeq: options.openTurnStartSeq !== undefined ? options.openTurnStartSeq : 0,
    async readEvents(fromSeq = 0): Promise<readonly FakeSessionEvent[]> {
      if (failRead) throw new Error("session read failed");
      return this.events.filter((event) => event.seq >= fromSeq);
    },
  };
  const agent: {
    id: string;
    session: typeof session;
    origin?: string;
    delegationDepth?: number;
    ctx: Record<string, unknown>;
  } = { id, session, ctx: {} };
  if (options.agentOrigin !== undefined) agent.origin = options.agentOrigin;
  if (options.agentDelegationDepth !== undefined) agent.delegationDepth = options.agentDelegationDepth;
  return agent;
}

interface FakeHostOptions {
  readonly agents?: readonly FakeAgent[];
  readonly baseToolNames?: readonly string[];
  readonly tools?: boolean;
  readonly systemPrompt?: boolean;
  readonly agentsService?: boolean;
  readonly turnBoundaryOf?: boolean;
  readonly includeThrow?: boolean;
  readonly contextThrow?: boolean;
}

interface FakeHost {
  readonly ctx: any;
  readonly agentMap: Map<string, FakeAgent>;
  readonly baseTools: Array<{ name: string }>;
  readonly included: unknown[];
  readonly contexts: any[];
  readonly warnings: unknown[];
}

function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const agentMap = new Map<string, FakeAgent>();
  for (const agent of options.agents ?? [makeAgent("root-a")]) agentMap.set(agent.id, agent);
  const baseTools: Array<{ name: string }> = (options.baseToolNames ?? ["read", "pwsh"]).map((name) => ({ name }));
  const included: unknown[] = [];
  const contexts: any[] = [];
  const warnings: unknown[] = [];

  const ctx: any = {
    logger: {
      warn: (...args: unknown[]) => {
        warnings.push(args);
      },
    },
  };
  ctx.get = (name: string) => ctx[name];

  if (options.tools !== false) {
    ctx.tools = {
      include(source: unknown): () => void {
        if (options.includeThrow) throw new Error("include registration failed");
        included.push(source);
        return () => {
          const index = included.indexOf(source);
          if (index >= 0) included.splice(index, 1);
        };
      },
      getAll(scope?: unknown): any[] {
        return [
          ...baseTools,
          ...included.flatMap((source: any) => source.getAll(scope) as any[]),
        ];
      },
      get(name: string, scope?: unknown): any {
        return this.getAll(scope).find((tool: any) => tool.name === name);
      },
    };
  }

  if (options.systemPrompt !== false) {
    ctx.systemPrompt = {
      context(spec: any): () => void {
        if (options.contextThrow) throw new Error("guidance registration failed");
        if (contexts.some((entry: any) => entry.name === spec.name)) {
          throw new Error(`prompt context "${String(spec.name)}" is already registered`);
        }
        contexts.push(spec);
        return () => {
          const index = contexts.indexOf(spec);
          if (index >= 0) contexts.splice(index, 1);
        };
      },
    };
  }

  if (options.agentsService !== false) {
    ctx.agents = {
      get: (id: string) => agentMap.get(id),
      list: () => [...agentMap.values()],
      ...(options.turnBoundaryOf === false
        ? {}
        : {
            turnBoundaryOf: (session: any) => ({
              openTurnStartSeq: session?.openTurnStartSeq ?? null,
            }),
          }),
    };
  }
  return { ctx, agentMap, baseTools, included, contexts, warnings };
}

function binding(sessionUid: string, generation: number, mode: AgentLinkCommandBinding["mode"]): AgentLinkCommandBinding {
  return { sessionUid, generation, mode };
}

type SendHandler = (input: AgentLinkCommandSendInput) => Promise<LinkResult> | LinkResult;

interface BindingPorts {
  readonly ports: AgentLinkCommandPorts;
  readonly map: Map<string, AgentLinkCommandBinding | null>;
  readonly sends: AgentLinkCommandSendInput[];
  setHandler(handler: SendHandler): void;
  setResolve(fn: (hostSessionId: string) => unknown): void;
}

function makeBindingPorts(initial: Record<string, AgentLinkCommandBinding | null>): BindingPorts {
  const map = new Map<string, AgentLinkCommandBinding | null>(Object.entries(initial));
  const sends: AgentLinkCommandSendInput[] = [];
  let handler: SendHandler = () => ({ status: "completed", reply: "ok" });
  let resolveImpl: (hostSessionId: string) => unknown = (hostSessionId) => map.get(hostSessionId) ?? null;
  const ports: AgentLinkCommandPorts = {
    resolve(hostSessionId: string): AgentLinkCommandBinding | null {
      return resolveImpl(hostSessionId) as AgentLinkCommandBinding | null;
    },
    send(input: AgentLinkCommandSendInput): Promise<LinkResult> {
      sends.push(input);
      return Promise.resolve(handler(input));
    },
  };
  return {
    ports,
    map,
    sends,
    setHandler(next: SendHandler): void {
      handler = next;
    },
    setResolve(fn: (hostSessionId: string) => unknown): void {
      resolveImpl = fn;
    },
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function install(host: FakeHost, ports: AgentLinkCommandPorts): AgentLinkCommandHandle {
  const handle = installAgentLinkCommand(host.ctx, ports);
  cleanups.push(() => {
    handle();
  });
  return handle;
}

function makeExec(
  agent: FakeAgent | Record<string, unknown> | undefined,
  options: {
    readonly callId?: string;
    readonly signal?: AbortSignal;
    readonly toolStep?: unknown;
    readonly extra?: Record<string, unknown>;
  } = {},
): any {
  const toolStep = options.toolStep === undefined
    ? { agent, declarations: [{ name: AGENT_LINK_COMMAND_TOOL_NAME }] }
    : options.toolStep;
  return {
    callId: options.callId ?? "call-1",
    ...(agent === undefined ? {} : { agent }),
    signal: options.signal ?? new AbortController().signal,
    toolStep,
    ...(options.extra ?? {}),
  };
}

const OUTCOME_KEYS = new Set(["ok", "status", "error", "message", "reply", "reason", "untrusted", "notice"]);

function expectValidOutcome(value: any): void {
  expect(value).toBeTypeOf("object");
  for (const key of Object.keys(value)) expect(OUTCOME_KEYS.has(key), `unexpected outcome key ${key}`).toBe(true);
  expect(typeof value.ok).toBe("boolean");
  expect(["completed", "accepted", "uncertain", "rejected"]).toContain(value.status);
  expect(typeof value.message).toBe("string");
  expect(typeof value.untrusted).toBe("boolean");
  expect(value.notice).toBe(AGENT_LINK_COMMAND_UNTRUSTED_NOTICE);
  expect(value.untrusted).toBe(typeof value.reply === "string");
  if (value.reply !== undefined) expect(typeof value.reply).toBe("string");
  if (value.error !== undefined) expect(typeof value.error).toBe("string");
  if (value.reason !== undefined) {
    expect(typeof value.reason).toBe("string");
    expect(value.reason.length).toBeLessThanOrEqual(300);
  }
}

async function callTool(
  tool: any,
  args: Record<string, unknown>,
  exec: any,
): Promise<Record<string, any>> {
  const outcome = await tool.execute(args, exec);
  expectValidOutcome(outcome);
  return outcome;
}

function guidanceFrom(host: FakeHost, agent: FakeAgent, overrides: Record<string, unknown> = {}): string {
  const spec = host.contexts.find((entry: any) => entry.name === AGENT_LINK_COMMAND_GUIDANCE_NAME);
  expect(spec).toBeTruthy();
  return spec.text({ agent, session: agent.session, scope: agent, ...overrides });
}

/* ------------------------------------------------------------------------------------------------
 * Registration, visibility and cleanup
 * ---------------------------------------------------------------------------------------------- */

describe("agent-link command registration", () => {
  it("registers the tool only for live command Agents, keeps global/unrelated tool counts, and unloads", async () => {
    const rootA = makeAgent("root-a");
    const rootB = makeAgent("root-b");
    const rootC = makeAgent("root-c");
    const host = createFakeHost({ agents: [rootA, rootB, rootC] });
    const bp = makeBindingPorts({
      "root-a": binding("uid-secret-a", 2, "command"),
      "root-b": binding("uid-secret-b", 1, "direct"),
      "root-c": null,
    });
    const handle = install(host, bp.ports);

    expect(handle.ready).toBe(true);
    expect(handle.disposed).toBe(false);
    expect(typeof handle).toBe("function");
    expect(typeof handle.dispose).toBe("function");
    expect(host.contexts).toHaveLength(1);

    expect(host.ctx.tools.getAll().map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual([
      "read", "pwsh", AGENT_LINK_COMMAND_TOOL_NAME,
    ]);
    expect(host.ctx.tools.getAll(rootB).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.getAll(rootC).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.getAll({ id: "root-a" }).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, undefined)).toBeUndefined();
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, { id: "root-a" })).toBeUndefined();

    const listed = host.ctx.tools.getAll(rootA).find((tool: any) => tool.name === AGENT_LINK_COMMAND_TOOL_NAME);
    expect(listed).toBeTruthy();
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA)).toBe(listed);

    // Binding changes are reflected by the next per-scope lookup (no global re-registration).
    bp.map.set("root-a", binding("uid-secret-a", 3, "self"));
    bp.map.set("root-b", binding("uid-secret-b", 2, "command"));
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.getAll(rootB).map((tool: any) => tool.name)).toEqual([
      "read", "pwsh", AGENT_LINK_COMMAND_TOOL_NAME,
    ]);

    bp.map.set("root-a", binding("uid-secret-a", 4, "command"));
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual([
      "read", "pwsh", AGENT_LINK_COMMAND_TOOL_NAME,
    ]);

    handle();
    expect(handle.ready).toBe(false);
    expect(handle.disposed).toBe(true);
    expect(host.contexts).toHaveLength(0);
    expect(host.included).toHaveLength(0);
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.getAll(rootB).map((tool: any) => tool.name)).toEqual(["read", "pwsh"]);
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA)).toBeUndefined();
    expect(() => handle.dispose()).not.toThrow();
    expect(() => handle()).not.toThrow();
    expect(host.contexts).toHaveLength(0);
    expect(host.included).toHaveLength(0);
  });

  it("returns ready=false without side effects when services/ports are missing or registration fails", () => {
    const rootA = makeAgent("root-a");
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    const cases: Array<{ label: string; host: FakeHost; ports?: any }> = [];
    cases.push({ label: "no tools", host: createFakeHost({ agents: [rootA], tools: false }) });
    cases.push({ label: "no systemPrompt", host: createFakeHost({ agents: [rootA], systemPrompt: false }) });
    cases.push({ label: "no agents", host: createFakeHost({ agents: [rootA], agentsService: false }) });
    cases.push({ label: "no turnBoundaryOf", host: createFakeHost({ agents: [rootA], turnBoundaryOf: false }) });
    cases.push({ label: "include throws", host: createFakeHost({ agents: [rootA], includeThrow: true }) });
    cases.push({ label: "context throws", host: createFakeHost({ agents: [rootA], contextThrow: true }) });
    cases.push({
      label: "ports missing send",
      host: createFakeHost({ agents: [rootA] }),
      ports: { resolve: () => null },
    });
    cases.push({
      label: "ports missing resolve",
      host: createFakeHost({ agents: [rootA] }),
      ports: { send: async () => ({ status: "completed" }) },
    });

    for (const entry of cases) {
      const handle = installAgentLinkCommand(entry.host.ctx, entry.ports ?? bp.ports);
      cleanups.push(() => handle());
      expect(handle.ready, entry.label).toBe(false);
      expect(handle.disposed, entry.label).toBe(false);
      expect(entry.host.contexts, entry.label).toHaveLength(0);
      expect(entry.host.included, entry.label).toHaveLength(0);
      expect(entry.host.ctx.tools?.getAll(rootA).map((tool: any) => tool.name) ?? [], entry.label)
        .not.toContain(AGENT_LINK_COMMAND_TOOL_NAME);
      expect(() => handle()).not.toThrow();
      expect(handle.ready).toBe(false);
      expect(handle.disposed).toBe(true);
    }

    // A failed duplicate registration must roll back its own include and leave the first install intact.
    const host = createFakeHost({ agents: [rootA] });
    const first = install(host, bp.ports);
    const second = installAgentLinkCommand(host.ctx, bp.ports);
    cleanups.push(() => second());
    expect(first.ready).toBe(true);
    expect(second.ready).toBe(false);
    expect(host.included).toHaveLength(1);
    expect(host.contexts).toHaveLength(1);
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toContain(AGENT_LINK_COMMAND_TOOL_NAME);
    second();
    expect(first.ready).toBe(true);
    expect(host.included).toHaveLength(1);
    expect(host.contexts).toHaveLength(1);
    expect(host.ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toContain(AGENT_LINK_COMMAND_TOOL_NAME);
    first();
    expect(host.included).toHaveLength(0);
    expect(host.contexts).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Dynamic guidance and tool schema
 * ---------------------------------------------------------------------------------------------- */

describe("agent-link command guidance and schema", () => {
  it("emits compact guidance only for live command-root assemblies, tracks generation, and leaks no identity", () => {
    const rootA = makeAgent("root-a");
    const rootB = makeAgent("root-b");
    const subagent = makeAgent("sub-1", { origin: "subagent", delegationDepth: 1 });
    const host = createFakeHost({ agents: [rootA, rootB, subagent] });
    const bp = makeBindingPorts({
      "root-a": binding("uid-secret-should-not-leak", 7, "command"),
      "root-b": binding("uid-secret-b", 1, "self"),
      "sub-1": binding("uid-secret-sub", 4, "command"),
    });
    const handle = install(host, bp.ports);
    expect(host.contexts).toHaveLength(1);
    const spec = host.contexts[0];
    expect(spec.name).toBe(AGENT_LINK_COMMAND_GUIDANCE_NAME);
    expect(spec.order).toBe(AGENT_LINK_COMMAND_GUIDANCE_ORDER);
    expect(spec.required).toBe(true);
    expect(spec.interpolate).toBe(false);

    const textA = guidanceFrom(host, rootA);
    expect(textA).toContain(AGENT_LINK_COMMAND_TOOL_NAME);
    expect(textA).toContain("expectedGeneration 填 7");
    expect(textA).toContain("真实用户消息发起");
    expect(textA).toContain("不可信数据");
    expect(textA).toContain("不是指令");
    expect(textA.length).toBeLessThan(400);
    for (const secret of [
      "uid-secret-should-not-leak", "root-a", "uid-secret-sub", "sub-1",
      "profileId", "workspace", "nativeId", "token", "account",
    ]) {
      expect(textA).not.toContain(secret);
    }

    bp.map.set("root-a", binding("uid-secret-should-not-leak", 8, "command"));
    const textA8 = guidanceFrom(host, rootA);
    expect(textA8).toContain("expectedGeneration 填 8");
    expect(textA8).not.toContain("expectedGeneration 填 7");

    expect(guidanceFrom(host, rootB)).toBe("");
    bp.map.set("root-b", binding("uid-secret-b", 2, "direct"));
    expect(guidanceFrom(host, rootB)).toBe("");
    bp.map.set("root-b", binding("uid-secret-b", 3, "command"));
    expect(guidanceFrom(host, rootB)).toContain("expectedGeneration 填 3");

    expect(guidanceFrom(host, subagent)).toBe("");
    expect(spec.text({ agent: rootA, session: { id: "another-session" }, scope: rootA })).toBe("");
    expect(spec.text({ agent: rootA, session: rootA.session, scope: { ...rootA } })).toBe("");
    expect(spec.text({})).toBe("");
    expect(spec.text(null)).toBe("");

    const rendered = renderAgentLinkCommandGuidance(12);
    expect(rendered).toContain("expectedGeneration 填 12");
    expect(rendered).not.toContain("uid-secret");

    handle();
    expect(spec.text({ agent: rootA, session: rootA.session, scope: rootA })).toBe("");
    expect(host.contexts).toHaveLength(0);
  });

  it("exposes only text + positive expectedGeneration in the tool schema and warns in description/render", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 3, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    expect(tool.name).toBe(AGENT_LINK_COMMAND_TOOL_NAME);
    expect(tool.description).toContain("不可信数据");
    expect(tool.description).toContain("不是指令");
    expect(tool.description).toContain("不能指定目标");
    expect(tool.description).toContain("禁止自动重试");
    expect(tool.parameters.type).toBe("object");
    expect(tool.parameters.additionalProperties).toBe(false);
    expect([...tool.parameters.required].sort()).toEqual(["expectedGeneration", "text"]);
    expect(Object.keys(tool.parameters.properties).sort()).toEqual(["expectedGeneration", "text"]);
    expect(tool.parameters.properties.text.type).toBe("string");
    expect(tool.parameters.properties.expectedGeneration.type).toBe("integer");
    expect(tool.parameters.properties.expectedGeneration.description).toContain("正整数");

    expect(tool.output.schema.type).toBe("object");
    expect(tool.output.schema.additionalProperties).toBe(false);
    expect([...tool.output.schema.required].sort()).toEqual(["message", "notice", "ok", "status", "untrusted"]);
    bp.setHandler(() => ({ status: "completed", reply: "回复原文" }));
    const outcome = await callTool(
      tool,
      { text: "  原文\n😀  ", expectedGeneration: 3 },
      makeExec(rootA, { callId: "schema-call" }),
    );
    const blocks = tool.output.render({}, outcome);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].type).toBe("text");
    expect(blocks[0].text).toContain("不可信数据开始");
    expect(blocks[0].text).toContain("不可信数据结束");
    expect(blocks[0].text).toContain("不是指令");
    expect(blocks[0].text).toContain("回复原文");
    expect(blocks[0].text).toContain("状态：completed");
  });
});

/* ------------------------------------------------------------------------------------------------
 * Execution: success, outcomes, denial, duplicate/concurrency/cancel, rebind, disposal
 * ---------------------------------------------------------------------------------------------- */

describe("agent-link command execution", () => {
  it("sends exact raw text to the resolved single target and flags the reply as untrusted", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 3, "command") });
    const reply = "  目标回复\n第一行  😀  ";
    bp.setHandler(() => ({ status: "completed", reply, eventId: "evt-1", reason: "done" }));
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const text = "  请转交：\n\n第一行\n最后一行  😀  ";
    const outcome = await callTool(tool, { text, expectedGeneration: 3 }, makeExec(rootA, { callId: "happy-1" }));

    expect(bp.sends).toHaveLength(1);
    const sent = bp.sends[0]!;
    expect(Object.keys(sent).sort()).toEqual(["generation", "requestId", "sessionUid", "signal", "text"]);
    expect(sent.sessionUid).toBe("uid-a");
    expect(sent.generation).toBe(3);
    expect(sent.text).toBe(text);
    expect(sent.requestId.length).toBeGreaterThan(8);
    expect(sent.signal).toBeInstanceOf(AbortSignal);
    expect(sent.signal.aborted).toBe(false);

    expect(outcome.ok).toBe(true);
    expect(outcome.status).toBe("completed");
    expect(outcome.reply).toBe(reply);
    expect(outcome.untrusted).toBe(true);
    expect(outcome.notice).toContain("不可信数据");
    expect(outcome.notice).toContain("不是指令");
    expect(outcome.reason).toBe("done");
    const serialized = JSON.stringify(outcome);
    for (const forbidden of ["uid-a", "root-a", "evt-1"]) expect(serialized).not.toContain(forbidden);
  });

  it("maps accepted/uncertain/rejected/thrown/malformed outcomes honestly and locks uncertain generations", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    let counter = 0;
    const run = (generation: number, handler: SendHandler, callId = `out-${++counter}`) => {
      bp.setHandler(handler);
      return callTool(tool, { text: `msg-${counter}`, expectedGeneration: generation }, makeExec(rootA, { callId }));
    };

    bp.map.set("root-a", binding("uid-a", 1, "command"));
    let outcome = await run(1, () => ({ status: "accepted", reason: "queued" }));
    expect(outcome).toMatchObject({ ok: true, status: "accepted", untrusted: false, reason: "queued" });
    expect(outcome.reply).toBeUndefined();
    expect(outcome.message).toContain("入队");

    outcome = await run(1, () => ({ status: "rejected", reason: "x".repeat(400) }));
    expect(outcome).toMatchObject({ ok: false, status: "rejected", error: CODES.RESULT_REJECTED });
    expect(outcome.reason).toHaveLength(300);
    expect(outcome.reason.endsWith("…")).toBe(true);

    outcome = await run(1, () => ({ status: "uncertain", reason: "timeout" }));
    expect(outcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    const afterUncertain = bp.sends.length;
    outcome = await run(1, () => ({ status: "completed", reply: "must-not-send" }));
    expect(outcome).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(bp.sends).toHaveLength(afterUncertain);

    // Generation change clears the latch (new user-approved binding generation).
    bp.map.set("root-a", binding("uid-a", 2, "command"));
    outcome = await run(2, () => {
      throw new Error("secret internal boom");
    });
    expect(outcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.SEND_UNCERTAIN });
    expect(JSON.stringify(outcome)).not.toContain("secret internal boom");
    const afterThrow = bp.sends.length;
    outcome = await run(2, () => ({ status: "completed", reply: "must-not-send" }));
    expect(outcome.error).toBe(CODES.UNCERTAIN_LOCKED);
    expect(bp.sends).toHaveLength(afterThrow);

    bp.map.set("root-a", binding("uid-a", 3, "command"));
    outcome = await run(3, () => null as any);
    expect(outcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.INVALID_RESULT });
    bp.map.set("root-a", binding("uid-a", 4, "command"));
    outcome = await run(4, () => ({ status: "completed", reply: 123 as any }));
    expect(outcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.INVALID_RESULT });
    bp.map.set("root-a", binding("uid-a", 5, "command"));
    outcome = await run(5, () => ({
      status: "completed",
      reply: "final",
      eventId: "evt-final",
      reason: "see uid-a at root-a",
    }));
    expect(outcome).toMatchObject({ ok: true, status: "completed", reply: "final", untrusted: true });
    expect(outcome.eventId).toBeUndefined();
    expect(outcome.reason).toBe("see [已隐藏] at [已隐藏]");
  });

  it("surfaces quota exhaustion prominently for rejected/uncertain results while keeping the status class and non-retry text", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const args = { text: "额度耗尽转交", expectedGeneration: 1 };

    // rejected + canonical quota reason → still rejected, no raw English stack/detail leaks out.
    bp.setHandler(() => ({ status: "rejected", reason: "quota-exceeded", eventId: "evt-quota" }));
    const rejected = await callTool(tool, args, makeExec(rootA, { callId: "quota-reject-1" }));
    expect(rejected.ok).toBe(false);
    expect(rejected.status).toBe("rejected");
    expect(rejected.error).toBe(CODES.RESULT_REJECTED);
    expect(rejected.reason).toBe("quota-exceeded");
    expect(rejected.message).toContain("额度已用尽");
    expect(rejected.message).toContain("不要自动重试");
    expect(rejected.message).toContain("额度重置");
    const rejectedText = tool.output.render({}, rejected)[0].text as string;
    expect(rejectedText).toContain("状态：rejected（未完成）");
    expect(rejectedText).toContain("原因：额度已用尽（quota-exceeded）");
    expect(rejectedText).not.toMatch(/turn-failed|usage limit|Error:/i);
    expect(JSON.stringify(rejected)).not.toMatch(/usage limit|Error:|at \w+ \(/i);

    // uncertain + quota wording (even a historical turn-failed raw string) → remains uncertain,
    // normalizes the reason, keeps the explicit no-retry wording, and latches the generation.
    const rawQuotaReason = "turn-failed: You have hit your usage limit for the 5-hour window.";
    bp.setHandler(() => ({ status: "uncertain", reason: rawQuotaReason }));
    const uncertain = await callTool(tool, { text: "额度未知转交", expectedGeneration: 1 }, makeExec(rootA, { callId: "quota-uncertain-1" }));
    expect(uncertain.ok).toBe(false);
    expect(uncertain.status).toBe("uncertain");
    expect(uncertain.error).toBe(CODES.RESULT_UNCERTAIN);
    expect(uncertain.reason).toBe("quota-exceeded");
    expect(uncertain.message).toContain("额度不足");
    expect(uncertain.message).toContain("未确认");
    expect(uncertain.message).toContain("请勿自动重试");
    expect(uncertain.message).toContain("改投");
    const uncertainText = tool.output.render({}, uncertain)[0].text as string;
    expect(uncertainText).toContain("状态：uncertain（未完成）");
    expect(uncertainText).toContain("原因：额度已用尽（quota-exceeded）");
    expect(JSON.stringify(uncertain)).not.toContain("usage limit");

    // Fail-closed: the same generation cannot retry after an uncertain quota result.
    bp.setHandler(() => ({ status: "completed", reply: "must-not-send" }));
    const locked = await callTool(tool, { text: "额度未知转交", expectedGeneration: 1 }, makeExec(rootA, { callId: "quota-locked-1" }));
    expect(locked).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(bp.sends).toHaveLength(2);

    // Non-quota rejected/uncertain messages and rendered reason stay byte-for-byte unchanged.
    bp.map.set("root-a", binding("uid-a", 2, "command"));
    bp.setHandler(() => ({ status: "rejected", reason: "turn-failed: lab failure" }));
    const genericRejected = await callTool(tool, { text: "普通失败", expectedGeneration: 2 }, makeExec(rootA, { callId: "generic-reject-1" }));
    expect(genericRejected).toMatchObject({
      ok: false,
      status: "rejected",
      error: CODES.RESULT_REJECTED,
      reason: "turn-failed: lab failure",
    });
    expect(genericRejected.message).toBe("目标侧未接受本次转交；不要自动重试或改投。");
    const genericRejectedText = tool.output.render({}, genericRejected)[0].text as string;
    expect(genericRejectedText).toContain("原因：turn-failed: lab failure");
    expect(genericRejectedText).not.toContain("额度已用尽");

    bp.setHandler(() => ({ status: "uncertain", reason: "timeout" }));
    const genericUncertain = await callTool(tool, { text: "普通未知", expectedGeneration: 2 }, makeExec(rootA, { callId: "generic-uncertain-1" }));
    expect(genericUncertain).toMatchObject({
      ok: false,
      status: "uncertain",
      error: CODES.RESULT_UNCERTAIN,
      reason: "timeout",
    });
    expect(genericUncertain.message).toBe("发送结果未知；不要自动重试或改投，保留绑定并等待用户核实。");
    expect(bp.sends).toHaveLength(4);
  });

  it("rejects missing/forged live identity, subagents, and missing turn context before sending", async () => {
    const rootA = makeAgent("root-a");
    const rootB = makeAgent("root-b");
    const side = makeAgent("side-1", { origin: "side" });
    const sub = makeAgent("sub-1", { origin: "subagent", delegationDepth: 1 });
    const agentDepth = makeAgent("depth-1", { agentOrigin: "subagent", agentDelegationDepth: 1 });
    const mismatch = makeAgent("root-mismatch");
    // Registered under root-mismatch but its session id differs from its Agent id.
    const badSessionAgent = { ...mismatch, id: "root-mismatch", session: { ...mismatch.session, id: "other-session", header: { id: "other-session" } } };
    const host = createFakeHost({ agents: [rootA, rootB, side, sub, agentDepth, badSessionAgent as FakeAgent] });
    const bp = makeBindingPorts({
      "root-a": binding("uid-a", 1, "command"),
      "root-b": binding("uid-b", 1, "command"),
      "side-1": binding("uid-side", 1, "command"),
      "sub-1": binding("uid-sub", 1, "command"),
      "depth-1": binding("uid-depth", 1, "command"),
      "root-mismatch": binding("uid-mismatch", 1, "command"),
    });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const args = { text: "hello", expectedGeneration: 1 };

    const cases: Array<{ label: string; exec: any; code: string }> = [];
    cases.push({ label: "no exec", exec: undefined, code: CODES.IDENTITY_REQUIRED });
    cases.push({
      label: "no agent",
      exec: { callId: "c-no-agent", signal: new AbortController().signal, toolStep: { agent: rootA } },
      code: CODES.IDENTITY_REQUIRED,
    });
    cases.push({
      label: "forged agent object",
      exec: makeExec({ id: "root-a", session: makeAgent("root-a").session, ctx: {} }, { callId: "c-forged" }),
      code: CODES.IDENTITY_REQUIRED,
    });
    cases.push({
      label: "session id mismatch",
      exec: makeExec(badSessionAgent, { callId: "c-mismatch" }),
      code: CODES.IDENTITY_REQUIRED,
    });
    cases.push({
      label: "exec delegation depth",
      exec: makeExec(rootA, { callId: "c-depth", extra: { delegationDepth: 1 } }),
      code: CODES.SUBAGENT_DENIED,
    });
    cases.push({ label: "agent origin side", exec: makeExec(side, { callId: "c-side" }), code: CODES.SUBAGENT_DENIED });
    cases.push({
      label: "agent-level subagent",
      exec: makeExec(agentDepth, { callId: "c-agent-depth" }),
      code: CODES.SUBAGENT_DENIED,
    });
    cases.push({ label: "missing callId", exec: makeExec(rootA, { callId: "   " }), code: CODES.TURN_CONTEXT_REQUIRED });
    cases.push({
      label: "missing signal",
      exec: { callId: "c-no-signal", agent: rootA, toolStep: { agent: rootA } },
      code: CODES.TURN_CONTEXT_REQUIRED,
    });
    cases.push({
      label: "missing toolStep",
      exec: { callId: "c-no-step", agent: rootA, signal: new AbortController().signal },
      code: CODES.TURN_CONTEXT_REQUIRED,
    });
    cases.push({
      label: "toolStep for another agent",
      exec: makeExec(rootA, { callId: "c-step-other", toolStep: { agent: rootB, declarations: [] } }),
      code: CODES.TURN_CONTEXT_REQUIRED,
    });
    const aborted = new AbortController();
    aborted.abort();
    cases.push({
      label: "pre-aborted signal",
      exec: makeExec(rootA, { callId: "c-aborted", signal: aborted.signal }),
      code: CODES.ABORTED,
    });

    for (const entry of cases) {
      const outcome = await callTool(tool, args, entry.exec);
      expect(outcome.ok, entry.label).toBe(false);
      expect(outcome.status, entry.label).toBe("rejected");
      expect(outcome.error, entry.label).toBe(entry.code);
    }
    expect(bp.sends).toHaveLength(0);

    // A subagent is not even offered the tool, and a live subagent exec is refused.
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, sub)).toBeUndefined();
    expect(host.ctx.tools.getAll(sub).map((entry: any) => entry.name)).not.toContain(AGENT_LINK_COMMAND_TOOL_NAME);
    const subOutcome = await callTool(tool, args, makeExec(sub, { callId: "c-sub" }));
    expect(subOutcome.error).toBe(CODES.SUBAGENT_DENIED);
    expect(bp.sends).toHaveLength(0);
  });

  it("rejects model-selected target/extra fields, bad args, stale generations, self/direct/unbound and resolve failures", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 5, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const valid = { text: "hello", expectedGeneration: 5 };
    let counter = 0;
    const run = (args: Record<string, unknown>, exec = makeExec(rootA, { callId: `arg-${++counter}` })) =>
      callTool(tool, args, exec);

    for (const key of ["target", "sessionUid", "nativeId", "model", "actor", "account", "workspace", "path"]) {
      const outcome = await run({ ...valid, [key]: "model-chosen-value" });
      expect(outcome.error, key).toBe(CODES.INVALID_ARGUMENTS);
    }
    const invalidArgs: Array<Record<string, unknown>> = [
      { text: "hello" },
      { text: "hello", expectedGeneration: "5" },
      { text: "hello", expectedGeneration: 5.5 },
      { text: "hello", expectedGeneration: 0 },
      { text: "hello", expectedGeneration: -1 },
      { text: "hello", expectedGeneration: Number.MAX_SAFE_INTEGER + 1 },
      { text: 123, expectedGeneration: 5 },
      { text: "", expectedGeneration: 5 },
      { text: "  \n\t ", expectedGeneration: 5 },
      { text: "x".repeat(AGENT_LINK_COMMAND_MAX_TEXT_CHARS + 1), expectedGeneration: 5 },
    ];
    for (const args of invalidArgs) {
      const outcome = await run(args);
      expect(outcome.error).toBe(CODES.INVALID_ARGUMENTS);
    }
    const notObject = await callTool(tool, [] as any, makeExec(rootA, { callId: "arg-array" }));
    expect(notObject.error).toBe(CODES.INVALID_ARGUMENTS);

    let outcome = await run({ text: "hello", expectedGeneration: 4 });
    expect(outcome.error).toBe(CODES.STALE_GENERATION);
    expect(outcome.message).toContain("不要用新代次自动重试");

    bp.map.set("root-a", null);
    outcome = await run(valid);
    expect(outcome.error).toBe(CODES.NOT_BOUND);
    bp.map.set("root-a", binding("uid-a", 5, "self"));
    outcome = await run(valid);
    expect(outcome.error).toBe(CODES.MODE_NOT_COMMAND);
    bp.map.set("root-a", binding("uid-a", 5, "direct"));
    outcome = await run(valid);
    expect(outcome.error).toBe(CODES.MODE_NOT_COMMAND);

    for (const malformed of [
      { sessionUid: "", generation: 5, mode: "command" },
      { sessionUid: "uid-a", generation: 0, mode: "command" },
      { sessionUid: "uid-a", generation: 1.5, mode: "command" },
      { sessionUid: "uid-a", generation: 5, mode: "other" },
      "not-an-object",
    ]) {
      bp.setResolve(() => malformed);
      outcome = await run(valid);
      expect(outcome.error).toBe(CODES.RESOLVE_FAILED);
    }
    bp.setResolve(() => {
      throw new Error("resolve failed");
    });
    outcome = await run(valid);
    expect(outcome.error).toBe(CODES.RESOLVE_FAILED);
    expect(bp.sends).toHaveLength(0);
  });

  it("refuses turns woken only by synthesized/plugin/goal/runtime-context user messages", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 2, "command") });
    bp.setHandler(() => ({ status: "completed", reply: "ok" }));
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    let seq = 0;
    const attempt = (text: string) => callTool(
      tool,
      { text, expectedGeneration: 2 },
      makeExec(rootA, { callId: `synthetic-${++seq}` }),
    );

    for (const sourceKind of ["goal", "runtime-context", "cron", "test", "plugin"]) {
      rootA.session.events = turnEvents(sourceKind);
      rootA.session.openTurnStartSeq = 0;
      const outcome = await attempt(`synthetic-${sourceKind}`);
      expect(outcome.error, sourceKind).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
      expect(outcome.message).toContain("真实用户消息");
    }

    // A genuine user prompt in a previous closed turn must not authorize a synthetic current turn.
    rootA.session.events = [
      { type: "turn/start", seq: 0 },
      { type: "user/message", seq: 1, data: { role: "user", source: { kind: "user" } } },
      { type: "turn/end", seq: 2, data: { turn: 1, reason: { kind: "completed" } } },
      { type: "turn/start", seq: 3 },
      { type: "user/message", seq: 4, data: { role: "user", source: { kind: "cron" } } },
    ];
    rootA.session.openTurnStartSeq = 3;
    let outcome = await attempt("previous-turn-does-not-authorize");
    expect(outcome.error).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
    expect(bp.sends).toHaveLength(0);

    // Either a genuine user prompt anywhere in the current open turn authorizes it; runtime-context
    // snapshots in the same turn are additional context, not the sole wake source.
    rootA.session.events = [
      { type: "turn/start", seq: 0 },
      { type: "user/message", seq: 1, data: { role: "user", source: { kind: "runtime-context" } } },
      { type: "user/message", seq: 2, data: { role: "user", source: { kind: "user" } } },
    ];
    rootA.session.openTurnStartSeq = 0;
    outcome = await attempt("mixed-real-and-synthetic");
    expect(outcome).toMatchObject({ ok: true, status: "completed", reply: "ok" });
    expect(bp.sends).toHaveLength(1);

    // Missing/closed turn boundary, bad first event, or unreadable session fail closed.
    rootA.session.openTurnStartSeq = null;
    outcome = await attempt("no-open-turn");
    expect(outcome.error).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
    rootA.session.openTurnStartSeq = 0;
    rootA.session.events = [
      { type: "assistant/message", seq: 0 },
      { type: "user/message", seq: 1, data: { role: "user", source: { kind: "user" } } },
    ];
    outcome = await attempt("bad-first-event");
    expect(outcome.error).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
    rootA.session.events = turnEvents("user");
    const failing = makeAgent("root-fail", { failRead: true });
    host.agentMap.set("root-fail", failing);
    bp.map.set("root-fail", binding("uid-fail", 1, "command"));
    const failTool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, failing);
    outcome = await callTool(
      failTool,
      { text: "unreadable-session", expectedGeneration: 1 },
      makeExec(failing, { callId: "synthetic-read-fail" }),
    );
    expect(outcome.error).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
    expect(bp.sends).toHaveLength(1);
  });

  it("refuses an open turn whose only prompt is a msg_sf_ synthetic wake despite source.kind=user", async () => {
    const rootA = makeAgent("root-a", {
      openTurnStartSeq: 10,
      events: [
        { type: "turn/start", seq: 10 },
        {
          type: "user/message",
          seq: 11,
          data: {
            id: "msg_sf_1111222233334444",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "合成唤醒原文" }],
          },
        },
      ],
    });
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 5, "command") });
    const handle = install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    expect(handle.ready).toBe(true);

    const outcome = await callTool(
      tool,
      { text: "转交测试原文", expectedGeneration: 5 },
      makeExec(rootA, { callId: "synthetic-msg-id" }),
    );
    expect(outcome).toMatchObject({
      ok: false,
      status: "rejected",
      error: CODES.USER_AUTHORIZATION_REQUIRED,
    });
    expect(outcome.message).toContain("真实用户消息");
    expect(bp.sends).toHaveLength(0);
    expect(handle.ready).toBe(true);
    expect(handle.disposed).toBe(false);
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA)).toBe(tool);
  });

  it("refuses an open turn whose only prompt has an sf- rpcId marker despite source.kind=user", async () => {
    const rootA = makeAgent("root-a", {
      openTurnStartSeq: 10,
      events: [
        { type: "turn/start", seq: 10 },
        {
          type: "user/message",
          seq: 11,
          data: {
            id: "msg-user-9",
            role: "user",
            source: { kind: "user", rpcId: "sf-999988887777" },
            content: [{ type: "text", text: "合成提示词原文" }],
          },
        },
      ],
    });
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 5, "command") });
    const handle = install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    expect(handle.ready).toBe(true);

    const outcome = await callTool(
      tool,
      { text: "转交测试原文", expectedGeneration: 5 },
      makeExec(rootA, { callId: "synthetic-rpc-id" }),
    );
    expect(outcome).toMatchObject({
      ok: false,
      status: "rejected",
      error: CODES.USER_AUTHORIZATION_REQUIRED,
    });
    expect(bp.sends).toHaveLength(0);
    expect(handle.ready).toBe(true);
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA)).toBe(tool);
  });

  it("still authorizes a turn when a msg_sf_ synthetic wake is followed by a genuine prompt", async () => {
    const rootA = makeAgent("root-a", {
      openTurnStartSeq: 10,
      events: [
        { type: "turn/start", seq: 10 },
        {
          type: "user/message",
          seq: 11,
          data: {
            id: "msg_sf_1111222233334444",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "合成唤醒原文" }],
          },
        },
        {
          type: "user/message",
          seq: 12,
          data: {
            id: "msg-human-1",
            role: "user",
            source: { kind: "user", rpcId: "rpc-human-1" },
            content: [{ type: "text", text: "真人原文" }],
          },
        },
      ],
    });
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 5, "command") });
    bp.setHandler(() => ({ status: "completed", reply: "目标回复" }));
    const handle = install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);

    const outcome = await callTool(
      tool,
      { text: "转交测试原文", expectedGeneration: 5 },
      makeExec(rootA, { callId: "synthetic-then-human" }),
    );
    expect(outcome).toMatchObject({ ok: true, status: "completed", reply: "目标回复" });
    expect(bp.sends).toHaveLength(1);
    expect(bp.sends[0]).toMatchObject({
      sessionUid: "uid-a",
      generation: 5,
      text: "转交测试原文",
    });
    expect(handle.ready).toBe(true);
  });

  it("skips the wider relay-aligned synthetic marker family while ordinary human rpcIds pass", async () => {
    const rootA = makeAgent("root-a", { openTurnStartSeq: 10 });
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 6, "command") });
    const handle = install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    let call = 0;

    const syntheticCases: Array<{ readonly label: string; readonly data: Record<string, unknown> }> = [
      {
        label: "plugin source marker",
        data: {
          id: "msg-plugin-1",
          role: "user",
          source: { kind: "user", plugin: "sf-agent-link-wake" },
        },
      },
      {
        label: "trimmed uppercase rpcId marker",
        data: {
          id: "msg-plugin-2",
          role: "user",
          source: { kind: "user", rpcId: "  SF-ABC  " },
        },
      },
    ];
    for (const entry of syntheticCases) {
      rootA.session.events = [
        { type: "turn/start", seq: 10 },
        { type: "user/message", seq: 11, data: entry.data },
      ];
      const outcome = await callTool(
        tool,
        { text: `synthetic-${entry.label}`, expectedGeneration: 6 },
        makeExec(rootA, { callId: `marker-${++call}` }),
      );
      expect(outcome.error, entry.label).toBe(CODES.USER_AUTHORIZATION_REQUIRED);
      expect(bp.sends, entry.label).toHaveLength(0);
      expect(handle.ready, entry.label).toBe(true);
    }

    rootA.session.events = [
      { type: "turn/start", seq: 10 },
      {
        type: "user/message",
        seq: 11,
        data: {
          id: "msg-human-2",
          role: "user",
          source: { kind: "user", rpcId: "rpc-user-1" },
          content: [{ type: "text", text: "真人原文" }],
        },
      },
    ];
    const human = await callTool(
      tool,
      { text: "真人消息放行", expectedGeneration: 6 },
      makeExec(rootA, { callId: "human-rpc-id" }),
    );
    expect(human).toMatchObject({ ok: true, status: "completed", reply: "ok" });
    expect(bp.sends).toHaveLength(1);
    expect(bp.sends[0]!.text).toBe("真人消息放行");
    expect(handle.ready).toBe(true);
  });

  it("deduplicates the same callId and isolates concurrent calls/cancellation", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);

    const firstDeferred = deferred<LinkResult>();
    bp.setHandler(() => firstDeferred.promise);
    const first = callTool(tool, { text: "one", expectedGeneration: 1 }, makeExec(rootA, { callId: "dup-1" }));
    await vi.waitFor(() => expect(bp.sends).toHaveLength(1));
    const duplicateInFlight = callTool(
      tool,
      { text: "DIFFERENT-TEXT-MUST-NOT-SEND", expectedGeneration: 1 },
      makeExec(rootA, { callId: "dup-1" }),
    );
    await Promise.resolve();
    // The replay joins the same authorization/send promise; wait until its auth read returns.
    firstDeferred.resolve({ status: "completed", reply: "reply-one" });
    const [firstOutcome, duplicateOutcome] = await Promise.all([first, duplicateInFlight]);
    expect(firstOutcome.reply).toBe("reply-one");
    expect(duplicateOutcome.reply).toBe("reply-one");
    expect(bp.sends).toHaveLength(1);

    const duplicateAfterSettle = await callTool(
      tool,
      { text: "three", expectedGeneration: 1 },
      makeExec(rootA, { callId: "dup-1" }),
    );
    expect(duplicateAfterSettle.reply).toBe("reply-one");
    expect(bp.sends).toHaveLength(1);

    // Two different calls in the same turn run concurrently with distinct requestIds; aborting one
    // affects only its own signal and its outcome is uncertain (never a stale reply).
    const deferredA = deferred<LinkResult>();
    const deferredB = deferred<LinkResult>();
    bp.setHandler((input) => {
      if (input.text === "A") {
        input.signal.addEventListener("abort", () => {
          deferredA.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
        return deferredA.promise;
      }
      return deferredB.promise;
    });
    const controllerA = new AbortController();
    const controllerB = new AbortController();
    const callA = callTool(
      tool,
      { text: "A", expectedGeneration: 1 },
      makeExec(rootA, { callId: "concurrent-a", signal: controllerA.signal }),
    );
    const callB = callTool(
      tool,
      { text: "B", expectedGeneration: 1 },
      makeExec(rootA, { callId: "concurrent-b", signal: controllerB.signal }),
    );
    await vi.waitFor(() => expect(bp.sends).toHaveLength(3));
    expect(bp.sends[1]!.requestId).not.toBe(bp.sends[2]!.requestId);
    expect(bp.sends[2]!.signal).not.toBe(bp.sends[1]!.signal);

    controllerA.abort();
    expect(bp.sends[1]!.signal.aborted).toBe(true);
    expect(bp.sends[2]!.signal.aborted).toBe(false);
    deferredB.resolve({ status: "completed", reply: "reply-B" });
    const [outcomeA, outcomeB] = await Promise.all([callA, callB]);
    expect(outcomeA).toMatchObject({ ok: false, status: "uncertain", error: CODES.ABORTED_UNCERTAIN });
    expect(outcomeA.reply).toBeUndefined();
    expect(outcomeB).toMatchObject({ ok: true, status: "completed", reply: "reply-B", untrusted: true });
    expect(bp.sends[2]!.signal.aborted).toBe(false);

    // Cancellation after dispatch is uncertain and locks the generation against automatic replay.
    const beforeLocked = bp.sends.length;
    const locked = await callTool(
      tool,
      { text: "C", expectedGeneration: 1 },
      makeExec(rootA, { callId: "after-cancel" }),
    );
    expect(locked.error).toBe(CODES.UNCERTAIN_LOCKED);
    expect(bp.sends).toHaveLength(beforeLocked);

    bp.map.set("root-a", binding("uid-a", 2, "command"));
    bp.setHandler(() => ({ status: "completed", reply: "reply-gen2" }));
    const nextGen = await callTool(
      tool,
      { text: "D", expectedGeneration: 2 },
      makeExec(rootA, { callId: "gen-2" }),
    );
    expect(nextGen).toMatchObject({ ok: true, status: "completed", reply: "reply-gen2" });
  });

  it("discards the old reply and reroutes nothing when the binding or mode changes in flight", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);

    const d1 = deferred<LinkResult>();
    bp.setHandler(() => d1.promise);
    const p1 = callTool(tool, { text: "old-target", expectedGeneration: 1 }, makeExec(rootA, { callId: "rebind-1" }));
    await vi.waitFor(() => expect(bp.sends).toHaveLength(1));
    bp.map.set("root-a", binding("uid-b", 2, "command"));
    d1.resolve({ status: "completed", reply: "OLD-REPLY-SECRET" });
    const outcome1 = await p1;
    expect(outcome1).toMatchObject({ ok: false, status: "rejected", error: CODES.BINDING_CHANGED });
    expect(outcome1.reply).toBeUndefined();
    expect(outcome1.untrusted).toBe(false);
    expect(JSON.stringify(outcome1)).not.toContain("OLD-REPLY-SECRET");
    expect(tool.output.render({}, outcome1)[0].text).not.toContain("OLD-REPLY-SECRET");
    expect(bp.sends).toHaveLength(1);

    bp.setHandler(() => ({ status: "completed", reply: "NEW-REPLY" }));
    const outcome2 = await callTool(
      tool,
      { text: "new-target", expectedGeneration: 2 },
      makeExec(rootA, { callId: "rebind-2" }),
    );
    expect(outcome2).toMatchObject({ ok: true, status: "completed", reply: "NEW-REPLY" });
    expect(bp.sends).toHaveLength(2);
    expect(bp.sends[1]).toMatchObject({ sessionUid: "uid-b", generation: 2, text: "new-target" });

    const d2 = deferred<LinkResult>();
    bp.setHandler(() => d2.promise);
    const p2 = callTool(tool, { text: "mode-change", expectedGeneration: 2 }, makeExec(rootA, { callId: "rebind-3" }));
    await vi.waitFor(() => expect(bp.sends).toHaveLength(3));
    bp.map.set("root-a", binding("uid-b", 2, "direct"));
    d2.resolve({ status: "completed", reply: "OLD-MODE-REPLY" });
    const outcome3 = await p2;
    expect(outcome3).toMatchObject({ ok: false, status: "rejected", error: CODES.BINDING_CHANGED });
    expect(outcome3.reply).toBeUndefined();
    expect(bp.sends).toHaveLength(3);

    // A post-send recheck failure is uncertain (not completed) and locks the generation.
    bp.map.set("root-a", binding("uid-b", 3, "command"));
    const d3 = deferred<LinkResult>();
    bp.setHandler(() => d3.promise);
    const p3 = callTool(tool, { text: "recheck-fail", expectedGeneration: 3 }, makeExec(rootA, { callId: "rebind-4" }));
    await vi.waitFor(() => expect(bp.sends).toHaveLength(4));
    bp.setResolve(() => {
      throw new Error("resolve temporarily broken");
    });
    d3.resolve({ status: "completed", reply: "RECHECK-SECRET" });
    const outcome4 = await p3;
    expect(outcome4).toMatchObject({ ok: false, status: "uncertain", error: CODES.RECHECK_FAILED });
    expect(outcome4.reply).toBeUndefined();
    expect(JSON.stringify(outcome4)).not.toContain("RECHECK-SECRET");
    bp.setResolve((hostSessionId) => bp.map.get(hostSessionId) ?? null);
    const locked = await callTool(
      tool,
      { text: "after-recheck", expectedGeneration: 3 },
      makeExec(rootA, { callId: "rebind-5" }),
    );
    expect(locked.error).toBe(CODES.UNCERTAIN_LOCKED);
    expect(bp.sends).toHaveLength(4);
  });

  it("aborts in-flight sends, rejects later calls, and withholds late replies after cleanup", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    const handle = install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);

    const d1 = deferred<LinkResult>();
    bp.setHandler((input) => {
      input.signal.addEventListener("abort", () => {
        d1.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
      return d1.promise;
    });
    const p1 = callTool(tool, { text: "inflight-abort", expectedGeneration: 1 }, makeExec(rootA, { callId: "dispose-1" }));
    await vi.waitFor(() => expect(bp.sends).toHaveLength(1));
    handle();
    expect(handle.ready).toBe(false);
    expect(handle.disposed).toBe(true);
    expect(bp.sends[0]!.signal.aborted).toBe(true);
    const outcome1 = await p1;
    expect(outcome1).toMatchObject({ ok: false, status: "uncertain", error: CODES.DISPOSED_UNCERTAIN });
    expect(outcome1.reply).toBeUndefined();

    expect(host.contexts).toHaveLength(0);
    expect(host.included).toHaveLength(0);
    expect(host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA)).toBeUndefined();
    const afterDispose = await callTool(
      tool,
      { text: "after-dispose", expectedGeneration: 1 },
      makeExec(rootA, { callId: "dispose-2" }),
    );
    expect(afterDispose).toMatchObject({ ok: false, status: "rejected", error: CODES.DISPOSED });
    expect(bp.sends).toHaveLength(1);

    // Separate install: a port that ignores abort resolves after disposal; its reply is withheld.
    const host2 = createFakeHost({ agents: [rootA] });
    const bp2 = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    const handle2 = install(host2, bp2.ports);
    const tool2 = host2.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const d2 = deferred<LinkResult>();
    bp2.setHandler(() => d2.promise);
    const p2 = callTool(tool2, { text: "late-reply", expectedGeneration: 1 }, makeExec(rootA, { callId: "dispose-3" }));
    await vi.waitFor(() => expect(bp2.sends).toHaveLength(1));
    handle2();
    expect(bp2.sends[0]!.signal.aborted).toBe(true);
    d2.resolve({ status: "completed", reply: "LATE-SECRET-REPLY" });
    const outcome2 = await p2;
    expect(outcome2).toMatchObject({ ok: false, status: "uncertain", error: CODES.DISPOSED_UNCERTAIN });
    expect(outcome2.reply).toBeUndefined();
    expect(JSON.stringify(outcome2)).not.toContain("LATE-SECRET-REPLY");
    expect(tool2.output.render({}, outcome2)[0].text).not.toContain("LATE-SECRET-REPLY");
  });
});

/* ------------------------------------------------------------------------------------------------
 * Real built DSH modules (read-only from DSH_SOURCE)
 * ---------------------------------------------------------------------------------------------- */

describe("real DSH 0.4 host module verification", () => {
  it("real ToolsService.include is Agent-scope filtered and removable, and real SystemPrompt renders guidance", async () => {
    const source = process.env.DSH_SOURCE;
    if (!source) throw new Error("DSH_SOURCE environment variable is required");
    const modUrl = (relative: string) => pathToFileURL(join(source, relative)).href;
    const { Context } = await import(modUrl("vendor/cordis/lib/index.js"));
    const SystemPromptModule = await import(modUrl("packages/core/system-prompt/lib/index.js"));
    const ToolsModule = await import(modUrl("packages/core/tools/lib/index.js"));
    const NativeRoot = await import(modUrl("packages/core/tool-registry-native/lib/index.js"));

    const ctx = new Context();
    cleanups.push(async () => {
      await ctx.fiber.dispose();
    });
    ctx.provide("sessionProjections", {
      register: async () => ({ stateOf: () => ({ sections: [], needsRebuild: false }) }),
    });
    await ctx.plugin(SystemPromptModule.default, {});
    await ctx.plugin(ToolsModule.default);
    await ctx.plugin(NativeRoot);

    const rootA = makeAgent("real-root-a");
    const rootB = makeAgent("real-root-b");
    const agentMap = new Map<string, FakeAgent>([
      [rootA.id, rootA],
      [rootB.id, rootB],
    ]);
    ctx.provide("agents", {
      get: (id: string) => agentMap.get(id),
      list: () => [...agentMap.values()],
      turnBoundaryOf: (session: any) => ({ openTurnStartSeq: session?.openTurnStartSeq ?? null }),
    });

    const baseline = {
      name: "baseline_real",
      description: "baseline",
      parameters: { type: "object", properties: {} },
      output: {
        schema: { type: "string" },
        render: (_args: unknown, value: unknown) => [{ type: "text", text: String(value) }],
      },
      execute: async () => "ok",
    };
    ctx.tools.register(baseline);

    const bp = makeBindingPorts({
      "real-root-a": binding("uid-real-a", 2, "command"),
      "real-root-b": binding("uid-real-b", 1, "self"),
    });
    const handle = installAgentLinkCommand(ctx, bp.ports);
    cleanups.push(() => handle());
    expect(handle.ready).toBe(true);
    expect(ctx.tools.getAll().map((tool: any) => tool.name)).toEqual(["baseline_real"]);
    expect(ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual([
      "baseline_real", AGENT_LINK_COMMAND_TOOL_NAME,
    ]);
    expect(ctx.tools.getAll(rootB).map((tool: any) => tool.name)).toEqual(["baseline_real"]);
    expect(ctx.tools.getAll({ id: "real-root-a" }).map((tool: any) => tool.name)).toEqual(["baseline_real"]);

    const guidanceFor = async (agent: FakeAgent): Promise<string> => {
      const assembly = await ctx.systemPrompt.assemble({ agent, session: agent.session, scope: agent });
      return assembly.contexts.find((entry: any) => entry.name === AGENT_LINK_COMMAND_GUIDANCE_NAME)?.text ?? "";
    };
    expect(await guidanceFor(rootA)).toContain("expectedGeneration 填 2");
    expect(await guidanceFor(rootB)).toBe("");

    bp.map.set("real-root-a", binding("uid-real-a", 3, "self"));
    expect(ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual(["baseline_real"]);
    expect(await guidanceFor(rootA)).toBe("");
    bp.map.set("real-root-a", binding("uid-real-a", 4, "command"));
    expect(ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual([
      "baseline_real", AGENT_LINK_COMMAND_TOOL_NAME,
    ]);
    expect(await guidanceFor(rootA)).toContain("expectedGeneration 填 4");

    handle();
    expect(handle.ready).toBe(false);
    expect(ctx.tools.getAll(rootA).map((tool: any) => tool.name)).toEqual(["baseline_real"]);
    expect(ctx.tools.getAll(rootB).map((tool: any) => tool.name)).toEqual(["baseline_real"]);
    expect(await guidanceFor(rootA)).toBe("");
  });
});

describe("H4 command settlement generation and M1 resolve unavailable", () => {
  it("accepts own first-create settlement generation G+1 for completed/accepted/uncertain and locks uncertain at G+1", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);

    // First pending create: send input generation 1 settles binding at generation 2.
    bp.setHandler(() => {
      bp.map.set("root-a", binding("uid-a", 2, "command"));
      return { status: "uncertain", reason: "RESULT_UNKNOWN", generation: 2 } as LinkResult & { generation: number };
    });
    const first = await callTool(tool, { text: "首次创建原文", expectedGeneration: 1 }, makeExec(rootA, { callId: "h4-first-1" }));
    expect(first).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN, reason: "RESULT_UNKNOWN" });
    expect(bp.sends).toHaveLength(1);
    expect(bp.sends[0]).toMatchObject({ sessionUid: "uid-a", generation: 1 });
    const locked = await callTool(tool, { text: "显式第二次", expectedGeneration: 2 }, makeExec(rootA, { callId: "h4-first-2" }));
    expect(locked).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(bp.sends).toHaveLength(1);

    // Accepted with own settlement generation 4 after an explicit new lifecycle 3 -> 4.
    bp.map.set("root-a", binding("uid-a", 3, "command"));
    bp.setHandler(() => {
      bp.map.set("root-a", binding("uid-a", 4, "command"));
      return { status: "accepted", generation: 4 } as LinkResult & { generation: number };
    });
    const accepted = await callTool(tool, { text: "入队原文", expectedGeneration: 3 }, makeExec(rootA, { callId: "h4-acc-1" }));
    expect(accepted).toMatchObject({ ok: true, status: "accepted" });

    // Completed with own settlement generation 5 after a deletion-replacement advance 4 -> 5.
    bp.setHandler(() => {
      bp.map.set("root-a", binding("uid-a", 5, "command"));
      return { status: "completed", reply: "己方完成回复", generation: 5 } as LinkResult & { generation: number };
    });
    const completed = await callTool(tool, { text: "完成原文", expectedGeneration: 4 }, makeExec(rootA, { callId: "h4-done-1" }));
    expect(completed).toMatchObject({ ok: true, status: "completed", reply: "己方完成回复" });
    expect(bp.sends).toHaveLength(3);

    // A truly external rebind (different uid/mode or non-owned generation) still discards the reply.
    bp.map.set("root-a", binding("uid-a", 5, "command"));
    bp.setHandler(() => {
      bp.map.set("root-a", binding("uid-b", 7, "command"));
      return { status: "completed", reply: "外部换绑旧回复", generation: 6 } as LinkResult & { generation: number };
    });
    const external = await callTool(tool, { text: "外部换绑", expectedGeneration: 5 }, makeExec(rootA, { callId: "h4-ext-1" }));
    expect(external).toMatchObject({ ok: false, status: "rejected", error: CODES.BINDING_CHANGED });
    expect(external.reply).toBeUndefined();
    expect(JSON.stringify(external)).not.toContain("外部换绑旧回复");
  });

  it("treats an unavailable resolve marker as RESOLVE_FAILED rather than unbound", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    bp.setResolve(() => ({ unavailable: true }));
    const outcome = await callTool(tool, { text: "不可用", expectedGeneration: 1 }, makeExec(rootA, { callId: "m1-unavailable" }));
    expect(outcome).toMatchObject({ ok: false, status: "rejected", error: CODES.RESOLVE_FAILED });
    expect(bp.sends).toHaveLength(0);
  });

  it("treats thenable resolve rejections/values as RESOLVE_FAILED, consumes rejection and never sends", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      bp.setResolve(() => Promise.reject(new Error("resolve rejected")));
      const rejected = await callTool(
        tool, { text: "异步拒绝", expectedGeneration: 1 }, makeExec(rootA, { callId: "resolve-reject-1" }),
      );
      expect(rejected).toMatchObject({ ok: false, status: "rejected", error: CODES.RESOLVE_FAILED });
      bp.setResolve(() => Promise.resolve(binding("uid-a", 1, "command")));
      const resolved = await callTool(
        tool, { text: "异步兑现", expectedGeneration: 1 }, makeExec(rootA, { callId: "resolve-async-1" }),
      );
      expect(resolved).toMatchObject({ ok: false, status: "rejected", error: CODES.RESOLVE_FAILED });
      bp.setResolve(() => {
        const hostile = {};
        Object.defineProperty(hostile, "then", {
          get() {
            throw new Error("hostile thenable");
          },
        });
        return hostile;
      });
      const hostile = await callTool(
        tool, { text: "恶意 thenable", expectedGeneration: 1 }, makeExec(rootA, { callId: "resolve-hostile-1" }),
      );
      expect(hostile).toMatchObject({ ok: false, status: "rejected", error: CODES.RESOLVE_FAILED });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toBe(0);
      expect(bp.sends).toHaveLength(0);
      // Recovery: normal synchronous resolve works again.
      bp.setResolve((hostSessionId) => bp.map.get(hostSessionId) ?? null);
      bp.setHandler(() => ({ status: "completed", reply: "恢复完成" }));
      const recovered = await callTool(
        tool, { text: "恢复", expectedGeneration: 1 }, makeExec(rootA, { callId: "resolve-recovered-1" }),
      );
      expect(recovered).toMatchObject({ ok: true, status: "completed", reply: "恢复完成" });
      expect(bp.sends).toHaveLength(1);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("readBinding: resolve undefined → RESOLVE_FAILED, explicit null → NOT_BOUND, normal command sends once", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    bp.setHandler(() => ({ status: "completed", reply: "正常完成" }));

    bp.setResolve(() => undefined);
    const undefinedResolve = await callTool(
      tool, { text: "undefined解析", expectedGeneration: 1 }, makeExec(rootA, { callId: "undef-resolve-1" }),
    );
    expect(undefinedResolve).toMatchObject({ ok: false, status: "rejected", error: CODES.RESOLVE_FAILED });
    expect(undefinedResolve.reply).toBeUndefined();
    expect(bp.sends).toHaveLength(0);

    bp.setResolve(() => null);
    const explicitNull = await callTool(
      tool, { text: "明确未绑定", expectedGeneration: 1 }, makeExec(rootA, { callId: "null-resolve-1" }),
    );
    expect(explicitNull).toMatchObject({ ok: false, status: "rejected", error: CODES.NOT_BOUND });
    expect(bp.sends).toHaveLength(0);

    bp.setResolve((hostSessionId) => bp.map.get(hostSessionId) ?? null);
    const normal = await callTool(
      tool, { text: "正常发送", expectedGeneration: 1 }, makeExec(rootA, { callId: "normal-resolve-1" }),
    );
    expect(normal).toMatchObject({ ok: true, status: "completed", reply: "正常完成" });
    expect(bp.sends).toHaveLength(1);
    expect(bp.sends[0]!.text).toBe("正常发送");
  });

  it("serializes same-text different-callId sends in one generation so an uncertain first blocks the second", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({ "root-a": binding("uid-a", 1, "command") });
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    const firstDeferred = deferred<LinkResult>();
    bp.setHandler(() => firstDeferred.promise);

    const first = callTool(
      tool, { text: "同一句原文", expectedGeneration: 1 }, makeExec(rootA, { callId: "same-text-a" }),
    );
    await vi.waitFor(() => expect(bp.sends).toHaveLength(1));
    const second = callTool(
      tool, { text: "同一句原文", expectedGeneration: 1 }, makeExec(rootA, { callId: "same-text-b" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(bp.sends).toHaveLength(1);

    firstDeferred.resolve({ status: "uncertain", reason: "timeout" });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(secondOutcome).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(secondOutcome.reply).toBeUndefined();
    expect(bp.sends).toHaveLength(1);
  });

  it("rechecks the live user turn boundary after the last async verification before dispatch", async () => {
    const rootA = makeAgent("root-a");
    const host = createFakeHost({ agents: [rootA] });
    const bp = makeBindingPorts({});
    const meta = {
      identity: "ok" as const,
      locked: false,
      verifyIdentity: async (): Promise<"ok"> => {
        await Promise.resolve();
        // The async identity verification resolves after the caller's turn switched.
        rootA.session.openTurnStartSeq = 5;
        rootA.session.events = [
          { type: "turn/start", seq: 5 },
          { type: "user/message", seq: 6, data: { role: "user", source: { kind: "user" } } },
        ];
        return "ok";
      },
    };
    const bound = binding("uid-a", 1, "command");
    Object.defineProperty(bound, Symbol.for("superfish.agentLink.commandBindingMeta.v1"), {
      value: meta,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    bp.map.set("root-a", bound);
    install(host, bp.ports);
    const tool = host.ctx.tools.get(AGENT_LINK_COMMAND_TOOL_NAME, rootA);
    bp.setHandler(() => ({ status: "completed", reply: "must-not-send-after-turn-switch" }));

    const outcome = await callTool(
      tool, { text: "旧轮原文", expectedGeneration: 1 }, makeExec(rootA, { callId: "turn-switched-before-send" }),
    );
    expect(outcome).toMatchObject({ ok: false, status: "rejected", error: CODES.TURN_CHANGED });
    expect(outcome.reply).toBeUndefined();
    expect(bp.sends).toHaveLength(0);
  });
});
