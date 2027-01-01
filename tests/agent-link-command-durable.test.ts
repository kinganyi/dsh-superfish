/**
 * Agent-link command durable/assembly regression tests.
 *
 * Every test here runs against the REAL host assembly (`createAgentLinkHostAssembly`), the REAL
 * `AgentLinkService`/`AgentLinkStore`/`createAgentLinkRuntime`, the REAL local DSH target driver
 * (`createDshLinkDriver`) and a REAL control database migrated in memory to v83. Only synthetic
 * host sessions/controllers/drivers are simulated; nothing touches a real app, account, session,
 * credential, desktop, network or production database.
 */
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LinkApp, LinkBinding, LinkScope } from "../src/shared/agent-link.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import {
  AGENT_LINK_COMMAND_ERROR_CODES as CODES,
  AGENT_LINK_COMMAND_TOOL_NAME,
  type AgentLinkCommandHandle,
} from "../src/host/agent-link-command.ts";
import type {
  DshLinkEventLike,
  DshLinkSessionControllerLike,
  DshLinkSessionSummaryLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";

const TS = "2026-12-29T00:00:00.000Z";
const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];

let root = "";
let dbSeq = 0;
let workspaceSeq = 0;
const originalCodexHome = process.env.CODEX_HOME;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-command-durable-"));
  mkdirSync(join(root, "codex-home"), { recursive: true });
  process.env.CODEX_HOME = join(root, "codex-home");
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      /* ignore */
    }
  }
});

afterAll(() => {
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-command-durable-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Minimal real-assembly fixture (in-memory v83 control DB + synthetic host/controller)       */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const db = openSqlite(":memory:");
  ensureMigrations(db, "control");
  openDbs.push(db);
  return db;
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++workspaceSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function sessionView(sessionUid: string, hostSessionId: string, cwd: string): SessionView {
  return {
    sessionUid,
    host: "dsh",
    sessionId: hostSessionId,
    botId: "bot-1",
    botName: "合成伙伴",
    projectId: null,
    projectKey: null,
    streamId: null,
    parentSessionUid: null,
    cwd,
    title: `会话 ${sessionUid}`,
    status: "active",
    timelineSummary: null,
    openedAt: TS,
    lastSeenAt: null,
    closedAt: null,
  };
}

function makeEngine(session: SessionView): AgentLinkHostEngine {
  return {
    getSessionByUid(sessionUid: string) {
      return { ok: true as const, data: sessionUid === session.sessionUid ? session : null, effects: [] };
    },
    getSessionByHostId(host: string, hostSessionId: string) {
      const found = host === "dsh" && hostSessionId === session.sessionId ? session : null;
      return { ok: true as const, data: found, effects: [] };
    },
    listRuntimeNodes() {
      return { ok: true as const, data: [], effects: [] };
    },
  };
}

function fakeDiscovery() {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
  }));
}

interface TargetSessionState {
  sessionId: string;
  cwd: string;
  title: string;
  events: DshLinkEventLike[];
  nextSeq: number;
  turn: number;
}

interface PromptRequest {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode: "queue" | "steer";
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
}

interface SyntheticController {
  readonly controller: DshLinkSessionControllerLike;
  readonly prompts: PromptRequest[];
  readonly sessions: Map<string, TargetSessionState>;
  setPromptImpl(impl: ((request: PromptRequest, session: TargetSessionState) => Promise<unknown> | unknown) | null): void;
  complete(request: PromptRequest, reply?: string): Promise<unknown>;
}

function createSyntheticController(): SyntheticController {
  const sessions = new Map<string, TargetSessionState>();
  for (const [sessionId, title] of [["native-A", "合成目标甲"], ["native-B", "合成目标乙"]] as const) {
    sessions.set(sessionId, {
      sessionId,
      cwd: "",
      title,
      events: [],
      nextSeq: 1,
      turn: 0,
    });
  }
  const prompts: PromptRequest[] = [];
  let promptImpl: ((request: PromptRequest, session: TargetSessionState) => Promise<unknown> | unknown) | null = null;
  let createdSeq = 0;
  const complete = async (request: PromptRequest, reply?: string): Promise<unknown> => {
    const session = sessions.get(request.sessionId);
    if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
    const text = request.content.map((block) => block.text).join("");
    session.turn += 1;
    const turn = session.turn;
    const nextSeq = (): number => {
      const seq = session.nextSeq;
      session.nextSeq += 1;
      return seq;
    };
    session.events.push({ type: "turn/start", seq: nextSeq(), surfaceOp: "append", data: { turn } });
    session.events.push({
      type: "user/message",
      seq: nextSeq(),
      surfaceOp: "append",
      data: {
        turn,
        content: [{ type: "text", text }],
        source: { kind: "user", rpcId: request.requestId },
      },
    });
    session.events.push({
      type: "assistant/message",
      seq: nextSeq(),
      surfaceOp: "append",
      data: {
        turn,
        step: 1,
        message: {
          id: `assistant-${turn}`,
          role: "assistant",
          content: [{ type: "text", text: reply ?? `回复：${text}` }],
        },
      },
    });
    session.events.push({
      type: "turn/end",
      seq: nextSeq(),
      surfaceOp: "append",
      data: { turn, reason: { kind: "completed" } },
    });
    return { accepted: true };
  };
  const controller: DshLinkSessionControllerLike = {
    async list(): Promise<{ items: readonly DshLinkSessionSummaryLike[] }> {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          cwd: session.cwd,
          origin: "user",
          formatStatus: "current",
          projections: { kind: "title", values: { title: session.title } },
        })),
      };
    },
    async create(request: Record<string, unknown>): Promise<{ sessionId: string }> {
      createdSeq += 1;
      const sessionId = `created-${createdSeq}`;
      const cwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : "";
      sessions.set(sessionId, { sessionId, cwd, title: "", events: [], nextSeq: 1, turn: 0 });
      return { sessionId };
    },
    async rename(request: { sessionId: string; title: string }): Promise<{ title: string }> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      session.title = request.title;
      return { title: request.title };
    },
    async prompt(request: PromptRequest): Promise<unknown> {
      prompts.push(request);
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      if (promptImpl !== null) return await promptImpl(request, session);
      return await complete(request);
    },
    async state(request: { sessionId: string }): Promise<{ running: boolean; queue: readonly unknown[] }> {
      const session = sessions.get(request.sessionId);
      void session;
      return { running: false, queue: [] };
    },
    async events(request: Record<string, unknown>): Promise<{ records: Array<{ type: string; event: DshLinkEventLike }>; hasMore: boolean }> {
      const address = request.address as { sessionId?: unknown } | undefined;
      const sessionId = typeof address?.sessionId === "string" ? address.sessionId : "";
      const session = sessions.get(sessionId);
      if (!session) return { records: [], hasMore: false };
      let events = [...session.events];
      if (typeof request.throughSeq === "number") events = events.filter((event) => event.seq <= (request.throughSeq as number));
      if (typeof request.beforeSeq === "number") events = events.filter((event) => event.seq < (request.beforeSeq as number));
      const max = typeof request.maxMessages === "number" ? (request.maxMessages as number) : 100;
      const hasMore = events.length > max;
      if (hasMore) events = events.slice(events.length - max);
      return { records: events.map((event) => ({ type: event.type, event })), hasMore };
    },
  };
  return {
    controller,
    prompts,
    sessions,
    setPromptImpl(impl): void {
      promptImpl = impl;
    },
    complete,
  };
}

/* ----------------------------------------------------------------------------------------- */
/* Synthetic root agent + fake host context with a functional tools registry                  */
/* ----------------------------------------------------------------------------------------- */

interface RootAgent {
  readonly id: string;
  readonly session: {
    readonly id: string;
    readonly header: { readonly id: string };
    events: Array<Record<string, unknown>>;
    openTurnStartSeq: number | null;
    readEvents(fromSeq?: number): Promise<readonly Record<string, unknown>[]>;
  };
  readonly ctx: Record<string, unknown>;
}

function rootTurnEvents(startSeq: number, sourceKind = "user"): Array<Record<string, unknown>> {
  return [
    { type: "turn/start", seq: startSeq, data: { turn: startSeq } },
    {
      type: "user/message",
      seq: startSeq + 1,
      data: {
        id: `msg-user-${startSeq}`,
        role: "user",
        source: sourceKind === "user"
          ? { kind: "user", rpcId: `rpc-human-${startSeq}` }
          : { kind: sourceKind, rpcId: `rpc-${sourceKind}-${startSeq}` },
        content: [{ type: "text", text: "真实用户原文" }],
      },
    },
  ];
}

function makeRootAgent(hostSessionId: string): RootAgent {
  const session: RootAgent["session"] = {
    id: hostSessionId,
    header: { id: hostSessionId },
    events: rootTurnEvents(0),
    openTurnStartSeq: 0,
    async readEvents(fromSeq = 0): Promise<readonly Record<string, unknown>[]> {
      return this.events.filter((event) => Number(event.seq) >= fromSeq);
    },
  };
  return { id: hostSessionId, session, ctx: {} };
}

function openRootTurn(agent: RootAgent, startSeq: number, sourceKind = "user"): void {
  agent.session.openTurnStartSeq = startSeq;
  agent.session.events = rootTurnEvents(startSeq, sourceKind);
}

interface FakeHostContext {
  readonly ctx: HostContextLike;
  readonly agentMap: Map<string, RootAgent>;
  readonly tools: Array<{ name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<Record<string, unknown>> }>;
}

function createFakeHostContext(agent: RootAgent): FakeHostContext {
  const agentMap = new Map<string, RootAgent>([[agent.id, agent]]);
  const toolSources: Array<{ get(name: string, scope?: unknown): unknown; getAll(scope?: unknown): unknown[] }> = [];
  const promptContexts: unknown[] = [];
  const services = new Map<string, unknown>();
  const ctx: Record<string, unknown> = {
    logger: { info() {}, warn() {}, error() {} },
    on(): () => void {
      return () => {};
    },
    get(name: string): unknown {
      return services.get(name);
    },
  };
  const tools = {
    include(source: (typeof toolSources)[number]): () => void {
      toolSources.push(source);
      return () => {
        const index = toolSources.indexOf(source);
        if (index >= 0) toolSources.splice(index, 1);
      };
    },
    getAll(scope?: unknown): Array<{ name: string }> {
      return toolSources.flatMap((source) => source.getAll(scope) as Array<{ name: string }>);
    },
    get(name: string, scope?: unknown): unknown {
      return tools.getAll(scope).find((tool) => tool.name === name);
    },
  };
  services.set("tools", tools);
  services.set("systemPrompt", {
    context(spec: unknown): () => void {
      promptContexts.push(spec);
      return () => {
        const index = promptContexts.indexOf(spec);
        if (index >= 0) promptContexts.splice(index, 1);
      };
    },
  });
  services.set("agents", {
    get: (id: string) => agentMap.get(id),
    list: () => [...agentMap.values()],
    turnBoundaryOf: (session: { openTurnStartSeq?: unknown } | null | undefined) => ({
      openTurnStartSeq: session?.openTurnStartSeq ?? null,
    }),
  });
  ctx.tools = tools;
  ctx.systemPrompt = services.get("systemPrompt");
  ctx.agents = services.get("agents");
  return {
    ctx: ctx as unknown as HostContextLike,
    agentMap,
    tools: tools.getAll() as FakeHostContext["tools"],
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface Fixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly engine: AgentLinkHostEngine;
  readonly controller: SyntheticController;
  readonly agent: RootAgent;
  readonly hostCtx: FakeHostContext;
  readonly assembly: AgentLinkHostAssembly;
}

function createFixture(options: { tag: string; db?: SqlDatabase; workspace?: string } ): Fixture {
  const workspace = options.workspace ?? newWorkspace(options.tag);
  const db = options.db ?? freshDb();
  const session = sessionView("sess-1", "host-1", workspace);
  const engine = makeEngine(session);
  const controller = createSyntheticController();
  for (const state of controller.sessions.values()) state.cwd = workspace;
  const agent = makeRootAgent("host-1");
  const hostCtx = createFakeHostContext(agent);
  const assembly = createAgentLinkHostAssembly({
    ctx: hostCtx.ctx,
    controlDb: db,
    engine,
    getSessionController: () => controller.controller as never,
    drivers: { discoverMetadata: async () => fakeDiscovery() },
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, engine, controller, agent, hostCtx, assembly };
}

function commandTool(ctx: FakeHostContext, agent: RootAgent) {
  const found = (ctx.ctx.get?.("tools") as {
    get(name: string, scope?: unknown): { name: string; execute(args: Record<string, unknown>, exec: unknown): Promise<Record<string, unknown>> } | undefined;
  } | undefined)?.get(AGENT_LINK_COMMAND_TOOL_NAME, agent);
  if (!found) throw new Error("superfish_link_send is not registered for the live root agent");
  return found;
}

async function callCommand(
  fixture: Fixture,
  args: Record<string, unknown>,
  options: { callId: string; signal?: AbortSignal; agent?: RootAgent },
): Promise<Record<string, any>> {
  const agent = options.agent ?? fixture.agent;
  const tool = commandTool(fixture.hostCtx, agent);
  const exec = {
    callId: options.callId,
    agent,
    signal: options.signal ?? new AbortController().signal,
    toolStep: { agent, declarations: [{ name: AGENT_LINK_COMMAND_TOOL_NAME }] },
  };
  return await tool.execute(args, exec);
}

async function probeDshScope(assembly: AgentLinkHostAssembly): Promise<LinkScope> {
  const result = await assembly.runtime.handle.probe({
    deviceId: "local",
    app: "dsh",
    sessionUid: "sess-1",
  });
  const entry = result.entries.find((item) => item.app === "dsh");
  if (!entry?.scope) throw new Error("probe did not return a DSH scope");
  return entry.scope;
}

async function bindDsh(
  assembly: AgentLinkHostAssembly,
  options: {
    readonly nativeId?: string | null;
    readonly expectedGeneration?: number | null;
    readonly mode?: "command" | "direct";
    readonly title?: string;
  } = {},
): Promise<LinkBinding> {
  const scope = await probeDshScope(assembly);
  const result = await assembly.runtime.handle.bind({
    sessionUid: "sess-1",
    expectedGeneration: options.expectedGeneration ?? null,
    deviceId: "local",
    app: "dsh",
    profileId: scope.profileId,
    workspace: scope.workspace,
    nativeId: options.nativeId === undefined ? "native-A" : options.nativeId,
    title: options.title ?? "合成目标",
    tier: "sidebar",
    mode: options.mode ?? "command",
    keepContext: true,
  });
  if (!result.binding) throw new Error("bind returned no binding");
  return result.binding;
}

function requestRows(db: SqlDatabase): Array<{
  requestId: string;
  sessionUid: string;
  generation: number;
  status: string;
  resultJson: string;
}> {
  return db.prepare(
    `SELECT request_id AS requestId, session_uid AS sessionUid, generation, status, result_json AS resultJson
     FROM sf_agent_link_requests ORDER BY created_at, request_id`,
  ).all() as Array<{ requestId: string; sessionUid: string; generation: number; status: string; resultJson: string }>;
}

function commandSettingsText(db: SqlDatabase): string {
  return JSON.stringify(
    db.prepare(
      "SELECT key, value_json AS valueJson FROM sf_settings_kv WHERE key LIKE 'agent_link_command_%' ORDER BY key",
    ).all(),
  );
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Concurrency and commit-state generation locking                                        */
/* ----------------------------------------------------------------------------------------- */

describe("指挥真实装配 · 并发与提交状态", () => {
  it("同文不同 callId 并发：首条 uncertain 后，等待序列内第二条不得再投", async () => {
    const f = createFixture({ tag: "same-text-concurrent" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const pending = deferred<unknown>();
    let pendingRequest: PromptRequest | null = null;
    f.controller.setPromptImpl((request) => {
      pendingRequest = request;
      return pending.promise;
    });

    const first = callCommand(f, { text: "同文转交", expectedGeneration: 1 }, { callId: "call-same-text-1" });
    await vi.waitFor(() => expect(f.controller.prompts).toHaveLength(1));
    const second = callCommand(f, { text: "同文转交", expectedGeneration: 1 }, { callId: "call-same-text-2" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(f.controller.prompts).toHaveLength(1);

    pending.reject(new Error("synthetic transport drop after possible delivery"));
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(pendingRequest).not.toBeNull();
    expect(firstOutcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(firstOutcome.reply).toBeUndefined();
    expect(secondOutcome).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(secondOutcome.reply).toBeUndefined();
    expect(f.controller.prompts).toHaveLength(1);
    expect(requestRows(f.db)).toHaveLength(1);
    expect(requestRows(f.db)[0]).toMatchObject({ sessionUid: "sess-1", generation: 1, status: "uncertain" });
    // The durable call identity stores only hashes/sequence numbers, never message text or the callId.
    const durable = commandSettingsText(f.db);
    expect(durable).toContain("agent_link_command_call:");
    expect(durable).not.toContain("同文转交");
    expect(durable).not.toContain("call-same-text");
  });

  it("不同指令并发：首条未知后排队中的另一条也被锁拒绝；正常后续不同指令仍可投", async () => {
    const f = createFixture({ tag: "different-text-concurrent" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const pending = deferred<unknown>();
    f.controller.setPromptImpl((request) => {
      if (request.content[0]?.text === "甲指令") return pending.promise;
      return f.controller.complete(request);
    });

    const first = callCommand(f, { text: "甲指令", expectedGeneration: 1 }, { callId: "call-diff-1" });
    await vi.waitFor(() => expect(f.controller.prompts).toHaveLength(1));
    const second = callCommand(f, { text: "乙指令", expectedGeneration: 1 }, { callId: "call-diff-2" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(f.controller.prompts).toHaveLength(1);

    pending.reject(new Error("synthetic unknown after dispatch"));
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(firstOutcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(secondOutcome).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(f.controller.prompts).toHaveLength(1);

    // Generation change / explicit rebind is the safe way forward; a normal different instruction
    // after a successful turn is still delivered.
    await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    await bindDsh(f.assembly, { nativeId: "native-B", expectedGeneration: 2, title: "乙目标" });
    const next = await callCommand(f, { text: "乙指令-新代次", expectedGeneration: 3 }, { callId: "call-diff-3" });
    expect(next).toMatchObject({ ok: true, status: "completed", reply: "回复：乙指令-新代次" });
    expect(f.controller.prompts).toHaveLength(2);
    expect(f.controller.prompts[1]).toMatchObject({ sessionId: "native-B" });
  });

  it("明确拒绝且未提交时不误锁：后续新指令仍可正常投递", async () => {
    const f = createFixture({ tag: "rejected-no-lock" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    f.controller.setPromptImpl(() => {
      throw Object.assign(new Error("synthetic session busy"), { code: "session/agent-busy" });
    });
    const rejected = await callCommand(f, { text: "被忙拒绝", expectedGeneration: 1 }, { callId: "call-busy-1" });
    expect(rejected).toMatchObject({ ok: false, status: "rejected", error: CODES.RESULT_REJECTED });
    expect(rejected.reason).toBe("target-busy");
    expect(f.controller.prompts).toHaveLength(1);

    f.controller.setPromptImpl(null);
    const next = await callCommand(f, { text: "仍然可以发送", expectedGeneration: 1 }, { callId: "call-busy-2" });
    expect(next).toMatchObject({ ok: true, status: "completed", reply: "回复：仍然可以发送" });
    expect(f.controller.prompts).toHaveLength(2);
  });

  it("取消发生在已投递之后：首次 ABORTED_UNCERTAIN；同库重建后同 callId 回不确定、异 callId 仍锁且零重投无旧明文", async () => {
    const f = createFixture({ tag: "abort-after-dispatch" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const pending = deferred<unknown>();
    let pendingRequest: PromptRequest | null = null;
    f.controller.setPromptImpl((request) => {
      pendingRequest = request;
      return pending.promise;
    });
    const controller = new AbortController();
    const call = callCommand(
      f,
      { text: "取消前已出站", expectedGeneration: 1 },
      { callId: "call-abort-1", signal: controller.signal },
    );
    await vi.waitFor(() => expect(f.controller.prompts).toHaveLength(1));
    controller.abort();
    // The target actually commits the turn; the local caller still cancelled after dispatch.
    pending.resolve(await f.controller.complete(pendingRequest!, "旧目标完成回复：不得回放"));
    const outcome = await call;
    expect(outcome).toMatchObject({ ok: false, status: "uncertain", error: CODES.ABORTED_UNCERTAIN });
    expect(outcome.reply).toBeUndefined();
    expect(JSON.stringify(outcome)).not.toContain("旧目标完成回复");
    expect(f.controller.prompts).toHaveLength(1);

    // Same process: a new callId is locked.
    const blocked = await callCommand(f, { text: "取消后另一条", expectedGeneration: 1 }, { callId: "call-abort-2" });
    expect(blocked).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(f.controller.prompts).toHaveLength(1);

    // Destroy and rebuild the assembly over the same database.
    const db = f.db;
    const workspace = f.workspace;
    await f.assembly.dispose();
    cleanups.pop();
    const f2 = createFixture({ tag: "abort-after-dispatch-restart", db, workspace });
    const sameCall = await callCommand(f2, { text: "取消前已出站", expectedGeneration: 1 }, { callId: "call-abort-1" });
    expect(sameCall).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(sameCall.reply).toBeUndefined();
    expect(JSON.stringify(sameCall)).not.toContain("旧目标完成回复");
    expect(f2.controller.prompts).toHaveLength(0);
    const otherCall = await callCommand(f2, { text: "重启后新指令", expectedGeneration: 1 }, { callId: "call-abort-3" });
    expect(otherCall).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(otherCall.reply).toBeUndefined();
    expect(f2.controller.prompts).toHaveLength(0);
    // The persisted request is an uncertain receipt with no reply content; the old reply plaintext
    // never entered the durable row, so the idempotent same-call replay cannot expose it.
    const rows = requestRows(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ sessionUid: "sess-1", generation: 1, status: "uncertain" });
    expect(rows[0]!.resultJson).not.toContain("旧目标完成回复");
    expect(rows[0]!.resultJson).not.toContain("取消前已出站");
    expect(JSON.stringify(rows)).not.toContain("旧目标完成回复");
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Restart durability and explicit rebind                                                 */
/* ----------------------------------------------------------------------------------------- */

describe("指挥真实装配 · 重启未知与显式换绑", () => {
  it("同库销毁重建：首次 unknown 后原 callId 回放未知、不同 callId 被锁，均不再投", async () => {
    const f = createFixture({ tag: "restart-unknown" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    f.controller.setPromptImpl(() => {
      throw new Error("synthetic unknown after possible delivery");
    });
    const first = await callCommand(f, { text: "未知转交原文", expectedGeneration: 1 }, { callId: "call-unknown-1" });
    expect(first).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(first.reply).toBeUndefined();
    expect(f.controller.prompts).toHaveLength(1);

    const blockedSameProcess = await callCommand(
      f,
      { text: "未知转交原文", expectedGeneration: 1 },
      { callId: "call-unknown-2" },
    );
    expect(blockedSameProcess).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(f.controller.prompts).toHaveLength(1);

    const db = f.db;
    const workspace = f.workspace;
    await f.assembly.dispose();
    cleanups.pop();
    const f2 = createFixture({ tag: "restart-unknown-2", db, workspace });

    // Same callId, same real user turn, same payload: idempotently replays the stored unknown
    // receipt without touching the target.
    const replay = await callCommand(f2, { text: "未知转交原文", expectedGeneration: 1 }, { callId: "call-unknown-1" });
    expect(replay).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(replay.reply).toBeUndefined();
    expect(f2.controller.prompts).toHaveLength(0);

    // Different callId after restart: still locked.
    const different = await callCommand(f2, { text: "重启后不同指令", expectedGeneration: 1 }, { callId: "call-unknown-3" });
    expect(different).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(f2.controller.prompts).toHaveLength(0);
    expect(requestRows(db)).toHaveLength(1);

    // Explicit rebind (G1 -> G2 unbound -> G3 new target) reopens delivery for a new callId.
    await f2.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    await bindDsh(f2.assembly, { nativeId: "native-B", expectedGeneration: 2, title: "新目标" });
    openRootTurn(f2.agent, 10);
    const fresh = await callCommand(f2, { text: "换绑后的新指令", expectedGeneration: 3 }, { callId: "call-unknown-4" });
    expect(fresh).toMatchObject({ ok: true, status: "completed", reply: "回复：换绑后的新指令" });
    expect(f2.controller.prompts).toHaveLength(1);
    expect(f2.controller.prompts[0]).toMatchObject({ sessionId: "native-B" });

    // The old callId in G3 cannot replay the old target's receipt or be silently re-sent.
    const oldCallNewGen = await callCommand(
      f2,
      { text: "未知转交原文", expectedGeneration: 3 },
      { callId: "call-unknown-1" },
    );
    expect(oldCallNewGen.ok).toBe(false);
    expect(oldCallNewGen.reply).toBeUndefined();
    expect(f2.controller.prompts).toHaveLength(1);
  });

  it("重启恢复非终态请求推进 G→G+1 后，新代次同样封锁直至显式换绑", async () => {
    const f = createFixture({ tag: "recovery-bump" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const db = f.db;
    const workspace = f.workspace;
    await f.assembly.dispose();
    cleanups.pop();

    // Simulate a process that died mid-dispatch: the binding still owns a non-terminal request.
    const now = new Date().toISOString();
    db.prepare(
      `UPDATE sf_agent_link_bindings SET active_request_id = 'sim-dispatch-crash', updated_at = ? WHERE session_uid = 'sess-1'`,
    ).run(now);
    db.prepare(
      `INSERT INTO sf_agent_link_requests (request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at)
       VALUES ('sim-dispatch-crash', 'sess-1', 1, 'turn', 'sim-hash', 'dispatching', '{}', ?, ?)`,
    ).run(now, now);

    const restarted = createFixture({ tag: "recovery-bump-2", db, workspace });
    expect(restarted.assembly.service.getBinding("sess-1")).toMatchObject({
      generation: 2,
      status: "unknown",
    });
    expect(requestRows(db).find((row) => row.requestId === "sim-dispatch-crash")).toMatchObject({
      generation: 1,
      status: "uncertain",
    });

    openRootTurn(restarted.agent, 10);
    const byOldCall = await callCommand(
      restarted,
      { text: "恢复后不应重投", expectedGeneration: 2 },
      { callId: "call-recovery-1" },
    );
    expect(byOldCall).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    const byNewCall = await callCommand(
      restarted,
      { text: "恢复后新 callId 也不应投", expectedGeneration: 2 },
      { callId: "call-recovery-2" },
    );
    expect(byNewCall).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(restarted.controller.prompts).toHaveLength(0);

    await restarted.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 2 });
    await bindDsh(restarted.assembly, { nativeId: "native-B", expectedGeneration: 3, title: "恢复后新目标" });
    openRootTurn(restarted.agent, 20);
    const fresh = await callCommand(
      restarted,
      { text: "显式换绑后可投", expectedGeneration: 4 },
      { callId: "call-recovery-3" },
    );
    expect(fresh).toMatchObject({ ok: true, status: "completed", reply: "回复：显式换绑后可投" });
    expect(restarted.controller.prompts).toHaveLength(1);
    expect(restarted.controller.prompts[0]).toMatchObject({ sessionId: "native-B" });
  });

  it("本请求 G→G+1 首创结算：同一 callId 以新代次幂等，未知结算锁在 G+1 且重启不重投", async () => {
    const f = createFixture({ tag: "first-create-settled" });
    const created = await bindDsh(f.assembly, { nativeId: null, title: "首创目标" });
    expect(created).toMatchObject({ generation: 1, nativeId: null, mode: "command" });
    const first = await callCommand(f, { text: "首创指令", expectedGeneration: 1 }, { callId: "call-create-1" });
    expect(first).toMatchObject({ ok: true, status: "completed", reply: "回复：首创指令" });
    expect(f.controller.prompts).toHaveLength(1);
    expect(f.controller.prompts[0]).toMatchObject({ sessionId: "created-1" });
    expect(f.assembly.service.getBinding("sess-1")).toMatchObject({ generation: 2, nativeId: "created-1" });

    // The same request's own settlement generation (G+1) remains the same legal call.
    const replay = await callCommand(f, { text: "首创指令", expectedGeneration: 2 }, { callId: "call-create-1" });
    expect(replay).toMatchObject({ ok: true, status: "completed", reply: "回复：首创指令" });
    const next = await callCommand(f, { text: "新目标后续指令", expectedGeneration: 2 }, { callId: "call-create-2" });
    expect(next).toMatchObject({ ok: true, status: "completed", reply: "回复：新目标后续指令" });
    expect(f.controller.prompts).toHaveLength(2);
    expect(f.controller.prompts[1]).toMatchObject({ sessionId: "created-1" });

    // First-create whose send result is unknown settles and locks at its own G+1 generation.
    const g = createFixture({ tag: "first-create-uncertain" });
    await bindDsh(g.assembly, { nativeId: null, title: "首创未知目标" });
    g.controller.setPromptImpl(() => {
      throw new Error("synthetic unknown after first create");
    });
    const unknown = await callCommand(g, { text: "首创未知指令", expectedGeneration: 1 }, { callId: "call-create-u1" });
    expect(unknown).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(g.assembly.service.getBinding("sess-1")).toMatchObject({ generation: 2, nativeId: "created-1" });
    expect(requestRows(g.db).find((row) => row.requestId.startsWith("sfcmd:"))).toMatchObject({
      generation: 2,
      status: "uncertain",
    });
    const locked = await callCommand(g, { text: "同代次另一条", expectedGeneration: 2 }, { callId: "call-create-u2" });
    expect(locked).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(g.controller.prompts).toHaveLength(1);

    const db = g.db;
    const workspace = g.workspace;
    await g.assembly.dispose();
    cleanups.pop();
    const g2 = createFixture({ tag: "first-create-uncertain-2", db, workspace });
    const sameAfterRestart = await callCommand(g2, { text: "首创未知指令", expectedGeneration: 2 }, { callId: "call-create-u1" });
    expect(sameAfterRestart).toMatchObject({ ok: false, status: "uncertain", error: CODES.RESULT_UNCERTAIN });
    expect(sameAfterRestart.reply).toBeUndefined();
    const otherAfterRestart = await callCommand(g2, { text: "重启后另一条", expectedGeneration: 2 }, { callId: "call-create-u3" });
    expect(otherAfterRestart).toMatchObject({ ok: false, status: "rejected", error: CODES.UNCERTAIN_LOCKED });
    expect(g2.controller.prompts).toHaveLength(0);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. Cache replay revalidation, cross-generation/identity isolation                          */
/* ----------------------------------------------------------------------------------------- */

describe("指挥真实装配 · 跨代/跨轮与身份缓存回放", () => {
  it("G1 c1 成功后解除 G2、换绑 n2 G3：旧 c1 不回放不改投，c2 可投；同代跨轮缓存不回放", async () => {
    const f = createFixture({ tag: "rebind-cache" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const first = await callCommand(f, { text: "指令一", expectedGeneration: 1 }, { callId: "call-c1" });
    expect(first).toMatchObject({ ok: true, status: "completed", reply: "回复：指令一" });
    expect(f.controller.prompts).toHaveLength(1);

    // Same generation, same turn, same callId: idempotent replay without a second send.
    const replay = await callCommand(f, { text: "指令一", expectedGeneration: 1 }, { callId: "call-c1" });
    expect(replay).toMatchObject({ ok: true, status: "completed", reply: "回复：指令一" });
    expect(f.controller.prompts).toHaveLength(1);

    await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    await bindDsh(f.assembly, { nativeId: "native-B", expectedGeneration: 2, title: "新目标乙" });
    openRootTurn(f.agent, 10);

    // Old callId at G3: must not read the cached G1 reply nor silently re-send to the new target.
    const oldInNewGen = await callCommand(f, { text: "指令一", expectedGeneration: 3 }, { callId: "call-c1" });
    expect(oldInNewGen).toMatchObject({ ok: false, status: "rejected", error: CODES.STALE_GENERATION });
    expect(oldInNewGen.reply).toBeUndefined();
    expect(JSON.stringify(oldInNewGen)).not.toContain("回复：指令一");
    expect(f.controller.prompts).toHaveLength(1);

    // New callId in G3 delivers to the new target.
    const second = await callCommand(f, { text: "指令二", expectedGeneration: 3 }, { callId: "call-c2" });
    expect(second).toMatchObject({ ok: true, status: "completed", reply: "回复：指令二" });
    expect(f.controller.prompts).toHaveLength(2);
    expect(f.controller.prompts[1]).toMatchObject({ sessionId: "native-B" });

    // Same callId in the same generation but a different real user turn: cache must not replay.
    openRootTurn(f.agent, 20);
    const crossTurn = await callCommand(f, { text: "指令二", expectedGeneration: 3 }, { callId: "call-c2" });
    expect(crossTurn).toMatchObject({ ok: false, status: "rejected", error: CODES.TURN_CHANGED });
    expect(crossTurn.reply).toBeUndefined();
    expect(f.controller.prompts).toHaveLength(2);

    // Source recheck inside the same boundary: a non-user (synthetic) source no longer authorizes.
    openRootTurn(f.agent, 10);
    f.agent.session.events = rootTurnEvents(10, "plugin");
    const synthetic = await callCommand(f, { text: "指令二", expectedGeneration: 3 }, { callId: "call-c2" });
    expect(synthetic).toMatchObject({ ok: false, status: "rejected", error: CODES.TURN_CHANGED });
    expect(synthetic.reply).toBeUndefined();
    expect(f.controller.prompts).toHaveLength(2);
    openRootTurn(f.agent, 10);

    // Mode recheck: a mode change in the same generation blocks cached replay without sending.
    const declaredTool = commandTool(f.hostCtx, f.agent);
    f.db.prepare("UPDATE sf_agent_link_bindings SET mode = 'direct' WHERE session_uid = 'sess-1'").run();
    const modeChanged = await declaredTool.execute(
      { text: "指令二", expectedGeneration: 3 },
      {
        callId: "call-c2",
        agent: f.agent,
        signal: new AbortController().signal,
        toolStep: { agent: f.agent, declarations: [{ name: AGENT_LINK_COMMAND_TOOL_NAME }] },
      },
    );
    expect(modeChanged).toMatchObject({ ok: false, status: "rejected", error: CODES.MODE_NOT_COMMAND });
    expect(modeChanged.reply).toBeUndefined();
    f.db.prepare("UPDATE sf_agent_link_bindings SET mode = 'command' WHERE session_uid = 'sess-1'").run();
    expect(f.controller.prompts).toHaveLength(2);

    // Lifecycle recheck: a disposed command handle never replays cached text.
    const tool = commandTool(f.hostCtx, f.agent);
    (f.assembly.commandHandle as AgentLinkCommandHandle).dispose();
    const disposedOutcome = await tool.execute(
      { text: "指令二", expectedGeneration: 3 },
      {
        callId: "call-c2",
        agent: f.agent,
        signal: new AbortController().signal,
        toolStep: { agent: f.agent, declarations: [{ name: AGENT_LINK_COMMAND_TOOL_NAME }] },
      },
    );
    expect(disposedOutcome).toMatchObject({ ok: false, status: "rejected", error: CODES.DISPOSED });
    expect(disposedOutcome.reply).toBeUndefined();
    cleanups.pop();
  });

  it("重启后同 callId 同轮幂等回放，跨真实用户轮不回放旧回复也不改投", async () => {
    const f = createFixture({ tag: "restart-replay-turn" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const first = await callCommand(f, { text: "已完成指令", expectedGeneration: 1 }, { callId: "call-done-1" });
    expect(first).toMatchObject({ ok: true, status: "completed", reply: "回复：已完成指令" });
    expect(f.controller.prompts).toHaveLength(1);

    const db = f.db;
    const workspace = f.workspace;
    await f.assembly.dispose();
    cleanups.pop();
    const f2 = createFixture({ tag: "restart-replay-turn-2", db, workspace });

    const replay = await callCommand(f2, { text: "已完成指令", expectedGeneration: 1 }, { callId: "call-done-1" });
    expect(replay).toMatchObject({ ok: true, status: "completed", reply: "回复：已完成指令" });
    expect(f2.controller.prompts).toHaveLength(0);

    openRootTurn(f2.agent, 10);
    const crossTurn = await callCommand(f2, { text: "已完成指令", expectedGeneration: 1 }, { callId: "call-done-1" });
    expect(crossTurn).toMatchObject({ ok: false, status: "rejected", error: CODES.TURN_CHANGED });
    expect(crossTurn.reply).toBeUndefined();
    expect(JSON.stringify(crossTurn)).not.toContain("回复：已完成指令");
    expect(f2.controller.prompts).toHaveLength(0);
  });

  it("身份隔离 mismatch/broken 同代不回放旧回复也不发送；直传解析不降级为无绑定", async () => {
    const f = createFixture({ tag: "identity-isolation-command" });
    await bindDsh(f.assembly, { nativeId: "native-A" });
    const first = await callCommand(f, { text: "隔离前指令", expectedGeneration: 1 }, { callId: "call-id-1" });
    expect(first).toMatchObject({ ok: true, status: "completed", reply: "回复：隔离前指令" });
    expect(f.controller.prompts).toHaveLength(1);

    f.assembly.service.quarantineIdentity("sess-1", 1, "IDENTITY_CHANGED");
    expect(f.assembly.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "mismatch" });
    const cached = await callCommand(f, { text: "隔离前指令", expectedGeneration: 1 }, { callId: "call-id-1" });
    expect(cached).toMatchObject({ ok: false, status: "rejected", error: CODES.IDENTITY_UNVERIFIED });
    expect(cached.reply).toBeUndefined();
    expect(JSON.stringify(cached)).not.toContain("回复：隔离前指令");
    const fresh = await callCommand(f, { text: "隔离后新指令", expectedGeneration: 1 }, { callId: "call-id-2" });
    expect(fresh).toMatchObject({ ok: false, status: "rejected", error: CODES.IDENTITY_UNVERIFIED });
    expect(f.controller.prompts).toHaveLength(1);

    // Direct binding with a broken/unverifiable identity must stay a direct route (never null),
    // so the relay refuses instead of falling back to native inference.
    const direct = createFixture({ tag: "identity-isolation-direct" });
    await bindDsh(direct.assembly, { nativeId: "native-A", mode: "direct" });
    direct.assembly.service.quarantineIdentity("sess-1", 1, "IDENTITY_CHANGED");
    const brokenDirect = direct.assembly.runtime.resolveSendBinding("host-1");
    expect(brokenDirect).not.toBeNull();
    expect((brokenDirect as { unavailable?: unknown } | null)?.unavailable).toBeUndefined();
    expect(brokenDirect).toMatchObject({ sessionUid: "sess-1", generation: 1, mode: "direct" });

    const missingPin = createFixture({ tag: "identity-missing-pin-command" });
    await bindDsh(missingPin.assembly, { nativeId: "native-A" });
    const done = await callCommand(missingPin, { text: "缺钉前指令", expectedGeneration: 1 }, { callId: "call-pin-1" });
    expect(done).toMatchObject({ ok: true, status: "completed", reply: "回复：缺钉前指令" });
    const row = missingPin.db.prepare(
      "SELECT verification_json AS v FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'",
    ).get() as { v?: string } | undefined;
    const parsed = JSON.parse(String(row?.v ?? "{}")) as Record<string, unknown>;
    delete parsed._bindingIdentity;
    missingPin.db.prepare(
      "UPDATE sf_agent_link_bindings SET verification_json = ? WHERE session_uid = 'sess-1'",
    ).run(JSON.stringify(parsed));
    const unverified = await callCommand(missingPin, { text: "缺钉前指令", expectedGeneration: 1 }, { callId: "call-pin-1" });
    expect(unverified).toMatchObject({ ok: false, status: "rejected", error: CODES.IDENTITY_UNVERIFIED });
    expect(unverified.reply).toBeUndefined();
    expect(missingPin.controller.prompts).toHaveLength(1);
    await missingPin.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const directMissing = await bindDsh(missingPin.assembly, {
      nativeId: "native-B",
      expectedGeneration: 2,
      mode: "direct",
    });
    expect(directMissing.generation).toBe(3);
    const directRow = missingPin.db.prepare(
      "SELECT verification_json AS v FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'",
    ).get() as { v?: string } | undefined;
    const directParsed = JSON.parse(String(directRow?.v ?? "{}")) as Record<string, unknown>;
    delete directParsed._bindingIdentity;
    missingPin.db.prepare(
      "UPDATE sf_agent_link_bindings SET verification_json = ? WHERE session_uid = 'sess-1'",
    ).run(JSON.stringify(directParsed));
    const missingPinDirect = missingPin.assembly.runtime.resolveSendBinding("host-1");
    expect(missingPinDirect).not.toBeNull();
    expect(missingPinDirect).toMatchObject({ sessionUid: "sess-1", generation: 3, mode: "direct" });

    // Live program/configuration-domain summary drift without a persisted quarantine yet:
    // cache replay must still re-verify the real live identity and withhold the old reply.
    const live = createFixture({ tag: "identity-live-change" });
    await bindDsh(live.assembly, { nativeId: "native-A" });
    const before = await callCommand(live, { text: "活体变化前指令", expectedGeneration: 1 }, { callId: "call-live-1" });
    expect(before).toMatchObject({ ok: true, status: "completed", reply: "回复：活体变化前指令" });
    expect(live.controller.prompts).toHaveLength(1);
    const previousDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = join(root, "changed-dsh-home");
    try {
      const drifted = await callCommand(live, { text: "活体变化前指令", expectedGeneration: 1 }, { callId: "call-live-1" });
      expect(drifted).toMatchObject({ ok: false, status: "rejected", error: CODES.IDENTITY_UNVERIFIED });
      expect(drifted.reply).toBeUndefined();
      expect(JSON.stringify(drifted)).not.toContain("回复：活体变化前指令");
      expect(live.controller.prompts).toHaveLength(1);
    } finally {
      if (previousDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDshHome;
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 4. readEvents async race                                                                  */
/* ----------------------------------------------------------------------------------------- */

describe("指挥真实装配 · readEvents 异步竞态", () => {
  it("readEvents 等待期间结束用户轮、切换到另一轮或 agent 不再 live：不发信、不写账本", async () => {
    const scenarios: Array<{
      name: string;
      expectedError: string;
      mutate: (fixture: Fixture, snapshot: Array<Record<string, unknown>>) => void;
      resolveWith: (snapshot: Array<Record<string, unknown>>) => Array<Record<string, unknown>>;
    }> = [
      {
        name: "turn-ended",
        expectedError: CODES.TURN_CHANGED,
        mutate: (fixture) => {
          fixture.agent.session.openTurnStartSeq = null;
          fixture.agent.session.events = [
            ...rootTurnEvents(0),
            { type: "turn/end", seq: 2, data: { turn: 0, reason: { kind: "completed" } } },
          ];
        },
        resolveWith: (snapshot) => snapshot,
      },
      {
        name: "turn-switched",
        expectedError: CODES.TURN_CHANGED,
        mutate: (fixture) => {
          fixture.agent.session.openTurnStartSeq = 3;
          fixture.agent.session.events = [
            ...rootTurnEvents(0),
            { type: "turn/end", seq: 2, data: { turn: 0, reason: { kind: "completed" } } },
            ...rootTurnEvents(3),
          ];
        },
        // Returning the old snapshot is the counterexample: stale events still look authorized.
        resolveWith: (snapshot) => snapshot,
      },
      {
        name: "agent-no-longer-live",
        expectedError: CODES.IDENTITY_REQUIRED,
        mutate: (fixture) => {
          fixture.hostCtx.agentMap.delete(fixture.agent.id);
        },
        resolveWith: (snapshot) => snapshot,
      },
    ];

    for (const scenario of scenarios) {
      const f = createFixture({ tag: `read-events-${scenario.name}` });
      await bindDsh(f.assembly, { nativeId: "native-A" });
      const snapshot = rootTurnEvents(0);
      const readGate = deferred<readonly Record<string, unknown>[]>();
      let readStarted = false;
      f.agent.session.readEvents = (fromSeq = 0) => {
        readStarted = true;
        void fromSeq;
        return readGate.promise;
      };
      const call = callCommand(f, { text: `竞态原文-${scenario.name}`, expectedGeneration: 1 }, { callId: `call-race-${scenario.name}` });
      await vi.waitFor(() => expect(readStarted).toBe(true));
      scenario.mutate(f, snapshot);
      readGate.resolve(scenario.resolveWith(snapshot));
      const outcome = await call;
      expect(outcome.ok, scenario.name).toBe(false);
      expect(outcome.status, scenario.name).toBe("rejected");
      expect(outcome.error, scenario.name).toBe(scenario.expectedError);
      expect(outcome.reply, scenario.name).toBeUndefined();
      expect(f.controller.prompts, scenario.name).toHaveLength(0);
      expect(requestRows(f.db), scenario.name).toHaveLength(0);
      expect(commandSettingsText(f.db), scenario.name).not.toContain("readEvents");
      expect(commandSettingsText(f.db), scenario.name).not.toContain("verifyIdentity");
      expect(JSON.stringify(outcome), scenario.name).not.toContain("readEvents");
      await f.assembly.dispose();
      cleanups.pop();
    }
  });
});
