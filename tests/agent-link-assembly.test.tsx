// @vitest-environment jsdom
/**
 * Agent Link host assembly tests.
 *
 * Everything runs against temporary SQLite files (migrated from a synthetic seed), synthetic
 * session controllers/drivers, and in-memory host events. No real app, account, credential,
 * session or external process is touched: the Codex driver factory is always injected, and
 * CODEX_HOME points inside the per-run temp directory.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { panelAttribution, type RouteContext } from "../src/host/route-helpers.ts";
import {
  tryHandleAgentLinkRoutes,
  type AgentLinkRoutePorts,
} from "../src/host/routes/agent-link-routes.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import { createAgentLinkMirror, type AgentLinkMirror } from "../src/app/adapters/agent-link-mirror.ts";
import {
  DshBackfillAdapter,
  extractDshLiveEvent,
  type CorpusAdapterContext,
  type CorpusSegmentInput,
  type DshEventLike,
  type DshListedSessionLike,
  type DshSessionHeaderLike,
  type DshSessionMetaLike,
  type DshSessionPersistenceLike,
} from "../src/app/adapters/index.ts";
import {
  createDshLinkDriver,
  type DshLinkEventLike,
  type DshLinkSessionControllerLike,
  type DshLinkSessionSummaryLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type {
  CodexIdentity,
  CodexLinkDriver,
  CodexLinkDriverOptions,
} from "../src/host/adapters/agent-link-codex.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { RuntimeNodeView } from "../src/domain/runtime-stations.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import { AgentLinkPanel } from "../src/client/agent-link/AgentLinkPanel.tsx";
import { SUPERFISH_AGENT_LINK_SPECTATE_EVENT } from "../src/client/spectate/index.tsx";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { PanelRequestHandler, WebServerPeerLike } from "../src/host/panel-routes.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-28T00:00:00.000Z";

let root = "";
let seedPath = "";
let dbSeq = 0;
let workspaceSeq = 0;
const originalCodexHome = process.env.CODEX_HOME;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-assembly-"));
  mkdirSync(join(root, "codex-home"), { recursive: true });
  process.env.CODEX_HOME = join(root, "codex-home");
  seedPath = join(root, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-assembly-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Fixtures                                                                                  */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++workspaceSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function sessionView(
  sessionUid: string,
  hostSessionId: string,
  cwd: string,
  status: SessionView["status"] = "idle",
): SessionView {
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
    status,
    timelineSummary: null,
    openedAt: TS,
    lastSeenAt: null,
    closedAt: null,
  };
}

function makeEngine(sessions: readonly SessionView[], nodes: readonly RuntimeNodeView[] = []): AgentLinkHostEngine {
  return {
    getSessionByUid(sessionUid: string) {
      const found = sessions.find((session) => session.sessionUid === sessionUid) ?? null;
      return { ok: true as const, data: found, effects: [] };
    },
    getSessionByHostId(host: string, hostSessionId: string) {
      const found = sessions.find((session) => session.host === host && session.sessionId === hostSessionId) ?? null;
      return { ok: true as const, data: found, effects: [] };
    },
    listRuntimeNodes() {
      return { ok: true as const, data: nodes, effects: [] };
    },
  };
}

type Listener = (...args: unknown[]) => unknown;

interface FakeHostContext {
  readonly ctx: HostContextLike;
  readonly handlers: Map<string, Array<{ listener: Listener; options?: unknown }>>;
  readonly services: Map<string, unknown>;
  listenerCount(event: string): number;
  emit(event: string, ...args: unknown[]): unknown[];
}

function createFakeHostContext(withCommandServices = false): FakeHostContext {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const services = new Map<string, unknown>();
  if (withCommandServices) {
    services.set("tools", { include: () => () => {} });
    services.set("systemPrompt", { context: () => () => {} });
    services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  }
  const ctx: HostContextLike = {
    on(event: string, listener: Listener, options?: unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener, options };
      list.push(entry);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  return {
    ctx,
    handlers,
    services,
    listenerCount: (event: string) => (handlers.get(event) ?? []).length,
    emit: (event: string, ...args: unknown[]) =>
      [...(handlers.get(event) ?? [])].map(({ listener }) => listener(...args)),
  };
}

interface SyntheticSession {
  sessionId: string;
  cwd: string;
  title: string;
  origin: "user";
  events: DshLinkEventLike[];
  nextSeq: number;
  turn: number;
  running: boolean;
  queue: unknown[];
}

interface SyntheticController {
  readonly controller: DshLinkSessionControllerLike;
  readonly prompts: Array<{ requestId: string; sessionId: string; text: string }>;
  readonly sessions: Map<string, SyntheticSession>;
}

function createSyntheticController(seedSessions: Array<{ sessionId: string; cwd: string; title: string }>): SyntheticController {
  const sessions = new Map<string, SyntheticSession>();
  for (const seed of seedSessions) {
    sessions.set(seed.sessionId, {
      ...seed,
      origin: "user",
      events: [],
      nextSeq: 1,
      turn: 0,
      running: false,
      queue: [],
    });
  }
  const prompts: Array<{ requestId: string; sessionId: string; text: string }> = [];
  let createdSeq = 0;
  const controller: DshLinkSessionControllerLike = {
    async list(): Promise<{ items: readonly DshLinkSessionSummaryLike[] }> {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          cwd: session.cwd,
          origin: session.origin,
          formatStatus: "current",
          projections: { kind: "title", values: { title: session.title } },
        })),
      };
    },
    async create(request: Record<string, unknown>): Promise<{ sessionId: string }> {
      createdSeq += 1;
      const sessionId = `created-session-${createdSeq}`;
      const cwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : root;
      sessions.set(sessionId, {
        sessionId,
        cwd,
        title: "",
        origin: "user",
        events: [],
        nextSeq: 1,
        turn: 0,
        running: false,
        queue: [],
      });
      return { sessionId };
    },
    async rename(request: { sessionId: string; title: string }): Promise<{ title: string }> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      session.title = request.title;
      return { title: request.title };
    },
    async prompt(request: {
      requestId: string;
      sessionId: string;
      mode: "queue" | "steer";
      content: readonly { type: "text"; text: string }[];
    }): Promise<{ accepted: true }> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      const text = request.content.map((block) => block.text).join("");
      prompts.push({ requestId: request.requestId, sessionId: request.sessionId, text });
      session.turn += 1;
      const turn = session.turn;
      const nextSeq = (): number => {
        const seq = session.nextSeq;
        session.nextSeq += 1;
        return seq;
      };
      session.events.push({ type: "turn/start", seq: nextSeq(), data: { turn } });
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
          message: { id: `assistant-${turn}`, role: "assistant", content: [{ type: "text", text: `回复：${text}` }] },
        },
      });
      session.events.push({
        type: "turn/end",
        seq: nextSeq(),
        surfaceOp: "append",
        data: { turn, reason: { kind: "completed" } },
      });
      return { accepted: true };
    },
    async state(request: { sessionId: string }): Promise<{ running: boolean; queue: readonly unknown[] }> {
      const session = sessions.get(request.sessionId);
      return { running: session?.running === true, queue: session ? [...session.queue] : [] };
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
  return { controller, prompts, sessions };
}

function fakeDiscovery(overrides: Partial<Record<LinkApp, Partial<LinkDiscovery>>> = {}): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh" || app === "codex",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
    ...(overrides[app] ?? {}),
  }));
}

interface FakeCodex {
  readonly factory: (options: CodexLinkDriverOptions) => CodexLinkDriver;
  readonly calls: Array<{ expectedFingerprint?: string; scope: LinkScope; closed: boolean; closeCount: number }>;
  readonly sends: Array<{ requestId: string; text: string; targetNativeId: string }>;
  closedCount(): number;
}

interface FakeCodexBehavior {
  reply?: string;
  /** Digest returned by the trusted identity after ready (defaults to the factory symbol). */
  identityFingerprint?: string;
  /** Let ready resolve with a differing digest so the host's own post-ready comparison is exercised. */
  skipReadyMismatchCheck?: boolean;
  /** Ready failure (structured code mismatch/offline or an ordinary Error). */
  readyError?: unknown;
  /** Optional async barrier inside ready, e.g. to race an external rebind with cold start. */
  readyHook?: (options: CodexLinkDriverOptions) => void | Promise<void>;
}

function makeFakeCodex(fingerprint: string, behavior: FakeCodexBehavior = {}): FakeCodex {
  const calls: Array<{ expectedFingerprint?: string; scope: LinkScope; closed: boolean; closeCount: number }> = [];
  const sends: Array<{ requestId: string; text: string; targetNativeId: string }> = [];
  const reply = behavior.reply ?? "codex 合成回复";
  const factory = (options: CodexLinkDriverOptions): CodexLinkDriver => {
    const record = {
      ...(options.expectedFingerprint !== undefined ? { expectedFingerprint: options.expectedFingerprint } : {}),
      scope: options.scope,
      closed: false,
      closeCount: 0,
    };
    calls.push(record);
    let identity: CodexIdentity | null = null;
    let closed = false;
    const driver: CodexLinkDriver = {
      scope: options.scope,
      executable: "C:\\Synthetic\\Codex\\codex.exe",
      codexHome: "C:\\Synthetic\\codex-home",
      get identity(): CodexIdentity | null {
        return identity;
      },
      capabilities: {
        tiers: { sidebar: "unknown", background: "available", task: "available", connector: "unsupported" },
        create: true,
        resume: true,
        context: true,
        observe: true,
      },
      async ready(): Promise<void> {
        await behavior.readyHook?.(options);
        if (behavior.readyError !== undefined) throw behavior.readyError;
        if (
          behavior.skipReadyMismatchCheck !== true
          && options.expectedFingerprint !== undefined
          && options.expectedFingerprint !== fingerprint
        ) {
          throw Object.assign(new Error("codex identity changed"), { code: "mismatch" });
        }
        identity = {
          fingerprint: behavior.identityFingerprint ?? fingerprint,
          codexHome: "C:\\Synthetic\\codex-home",
          userAgent: "synthetic-codex",
          platformFamily: "windows",
          platformOs: "windows",
          workspace: options.scope.workspace,
          accountKind: "synthetic",
          accountPresent: true,
          requiresOpenaiAuth: false,
        };
      },
      async list() {
        return { targets: [], complete: true };
      },
      async inspect(nativeId: string) {
        return { status: "ready" as const, target: { ...options.scope, nativeId, title: "Codex 合成目标" } };
      },
      async create(input: { title: string; requestId: string }) {
        return { ...options.scope, nativeId: "codex-created", title: input.title };
      },
      async send(input: Parameters<CodexLinkDriver["send"]>[0]): Promise<LinkResult> {
        sends.push({ requestId: input.requestId, text: input.text, targetNativeId: input.target.nativeId });
        return { status: "completed", reply };
      },
      async observe(): Promise<LinkTurn[]> {
        return [];
      },
      async close(): Promise<void> {
        closed = true;
        record.closed = true;
        record.closeCount += 1;
        identity = null;
        void closed;
      },
    };
    return driver;
  };
  return { factory, calls, sends, closedCount: () => calls.filter((call) => call.closed).length };
}

interface FixtureOptions {
  tag: string;
  /** Reuse one persistent SQLite database to model a fresh-process cold start. */
  db?: SqlDatabase;
  workspace?: string;
  mirror?: AgentLinkMirror;
  codex?: FakeCodex;
  /** Test-only observation hook fired before every real DSH driver inspect call. */
  beforeDshInspect?: () => void;
  discovery?: (selections: Record<string, { installDir?: string; dataDir?: string } | undefined>) => LinkDiscovery[];
  sessions?: SessionView[];
  nodes?: RuntimeNodeView[];
  preloadedTargets?: Array<{ sessionId: string; title: string }>;
}

interface HostFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly host: FakeHostContext;
  readonly engine: AgentLinkHostEngine;
  readonly controller: SyntheticController;
  readonly assembly: AgentLinkHostAssembly;
  readonly mirror: AgentLinkMirror;
  readonly prompts: SyntheticController["prompts"];
  readonly sessions: SessionView[];
  readonly dbs: SqlDatabase;
  dshCreated(): number;
}

function createFixture(options: FixtureOptions): HostFixture {
  const workspace = options.workspace ?? newWorkspace(options.tag);
  const db = options.db ?? freshDb();
  const sessions = options.sessions ?? [
    sessionView("sess-1", "host-1", workspace),
    sessionView("sess-2", "host-2", workspace),
  ];
  const engine = makeEngine(sessions, options.nodes ?? []);
  const host = createFakeHostContext(true);
  const controller = createSyntheticController(
    options.preloadedTargets ?? [
      { sessionId: "native-A", cwd: workspace, title: "合成目标会话" },
      { sessionId: "native-B", cwd: workspace, title: "合成目标乙" },
    ],
  );
  const mirror = options.mirror ?? createAgentLinkMirror(db);
  let dshCreated = 0;
  const discovery = options.discovery ?? (() => fakeDiscovery());
  const assembly = createAgentLinkHostAssembly({
    ctx: host.ctx,
    controlDb: db,
    engine,
    getSessionController: () => controller.controller as never,
    mirror,
    drivers: {
      createDshDriver: (driverOptions) => {
        dshCreated += 1;
        const driver = createDshLinkDriver(driverOptions);
        if (options.beforeDshInspect) {
          const originalInspect = driver.inspect.bind(driver);
          driver.inspect = async (nativeId: string) => {
            options.beforeDshInspect?.();
            return originalInspect(nativeId);
          };
        }
        return driver;
      },
      ...(options.codex ? { createCodexDriver: options.codex.factory } : {}),
      discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
    },
  });
  cleanups.push(() => assembly.dispose());
  return {
    db,
    workspace,
    host,
    engine,
    controller,
    assembly,
    mirror,
    prompts: controller.prompts,
    sessions,
    dbs: db,
    dshCreated: () => dshCreated,
  };
}

/* ----------------------------------------------------------------------------------------- */
/* Route helpers                                                                             */
/* ----------------------------------------------------------------------------------------- */

interface Reply {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

function makeRouteCaller(ports: AgentLinkRoutePorts) {
  return async (method: string, path: string, body?: Record<string, unknown>, isOwner = true) => {
    const queryIndex = path.indexOf("?");
    const subpath = queryIndex >= 0 ? path.slice(0, queryIndex) : path;
    const sp = new URLSearchParams(queryIndex >= 0 ? path.slice(queryIndex + 1) : "");
    const replies: Reply[] = [];
    const rctx = {
      method,
      subpath,
      seg: subpath.split("/").filter((part) => part.length > 0),
      sp,
      isOwner,
      deps: {},
      engine: {},
      outbox: {},
      readJsonBodyOrReply: async () => ({ body: body ?? {}, rawText: JSON.stringify(body ?? {}) }),
      envelope: (ok: boolean, data: unknown, error: Reply["error"]) => ({ ok, data, error }),
      sendJson: (status: number, ok: boolean, data: unknown, error: Reply["error"]) => {
        replies.push({ status, ok, data, error });
      },
      requireOwner: () => {
        if (!isOwner) {
          replies.push({
            status: 403,
            ok: false,
            data: null,
            error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者（owner）访问与操作" },
          });
          return false;
        }
        return true;
      },
      panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
        panelAttribution(owner, actorId, delegationRef),
    } as unknown as RouteContext;
    const handled = await tryHandleAgentLinkRoutes(rctx, ports);
    return { handled, replies, reply: replies[replies.length - 1] as Reply | undefined };
  };
}

function scopeFromProbe(reply: Reply | undefined, app: LinkApp): LinkScope {
  const data = reply?.data as { entries?: Array<{ app: LinkApp; scope: LinkScope | null }> } | undefined;
  const scope = data?.entries?.find((entry) => entry.app === app)?.scope ?? null;
  if (!scope) throw new Error(`probe did not return a scope for ${app}`);
  return scope;
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Routes + business error codes over the real service/SQLite                             */
/* ----------------------------------------------------------------------------------------- */

describe("宿主总装 · 路由端口与业务错误码", () => {
  it("catalog 只读不建驱动；probe/bind/observe 全链路；过期代次的 bind/unbind/clear/observe 全部 409 STALE_BINDING", async () => {
    const f = createFixture({ tag: "routes", codex: makeFakeCodex("fp-codex-routes") });
    const call = makeRouteCaller(f.assembly.routePorts);

    const catalog = await call("GET", "/agent-links/catalog?deviceId=local&sessionUid=sess-1");
    expect(catalog.handled).toBe(true);
    expect(catalog.reply?.status).toBe(200);
    const catalogData = catalog.reply?.data as {
      devices: Array<{ deviceId: string; online: boolean }>;
      entries: unknown[];
      directReady: boolean;
      commandReady: boolean;
    };
    expect(catalogData.devices).toEqual([{ deviceId: "local", label: "本机", online: true }]);
    expect(catalogData.entries).toHaveLength(6);
    expect(catalogData.directReady).toBe(true);
    expect(catalogData.commandReady).toBe(true);
    expect(f.dshCreated()).toBe(0);
    expect(f.prompts).toHaveLength(0);

    const probe = await call("POST", "/agent-links/probe", { deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(probe.reply?.status).toBe(200);
    const scope = scopeFromProbe(probe.reply, "dsh");
    expect(scope).toMatchObject({ app: "dsh", deviceId: "local", workspace: f.workspace });
    expect(scope.profileId).toMatch(/^dshp_[0-9a-f]{40}$/);
    expect(f.dshCreated()).toBe(1); // the temporary verification driver only
    expect(f.prompts).toHaveLength(0);

    const bindBody = {
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "native-A",
      title: "原会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    };
    const bound = await call("POST", "/agent-links/bind", bindBody);
    expect(bound.reply?.status).toBe(200);
    expect(bound.reply?.data).toMatchObject({
      binding: {
        sessionUid: "sess-1",
        generation: 1,
        nativeId: "native-A",
        app: "dsh",
        mode: "command",
        tier: "sidebar",
        status: "ready",
      },
    });
    expect(f.prompts).toHaveLength(0);

    const binding = await call("GET", "/agent-links/binding?sessionUid=sess-1");
    expect(binding.reply?.status).toBe(200);
    expect(binding.reply?.data).toMatchObject({ binding: { generation: 1, nativeId: "native-A" } });

    const staleCases: Array<[string, string, Record<string, unknown>]> = [
      ["POST", "/agent-links/bind", { ...bindBody, expectedGeneration: 99 }],
      ["POST", "/agent-links/unbind", { sessionUid: "sess-1", expectedGeneration: 99 }],
      ["POST", "/agent-links/clear", { sessionUid: "sess-1", expectedGeneration: 99 }],
      ["POST", "/agent-links/observe", { sessionUid: "sess-1", expectedGeneration: 99 }],
    ];
    for (const [method, path, body] of staleCases) {
      const stale = await call(method, path, body);
      expect(stale.reply?.status, path).toBe(409);
      expect(stale.reply?.error?.code, path).toBe("AGENT_LINK_STALE_BINDING");
      expect(stale.reply?.error?.code, path).not.toBe("AGENT_LINK_FAILED");
    }

    const observed = await call("POST", "/agent-links/observe", { sessionUid: "sess-1", expectedGeneration: 1 });
    expect(observed.reply?.status).toBe(200);
    expect(observed.reply?.data).toEqual({ turns: [] });

    const cleared = await call("POST", "/agent-links/clear", { sessionUid: "sess-1", expectedGeneration: 1 });
    expect(cleared.reply?.status).toBe(200);
    expect(cleared.reply?.data).toMatchObject({ binding: { generation: 2, nativeId: "native-A", keepContext: false } });

    const unbound = await call("POST", "/agent-links/unbind", { sessionUid: "sess-1", expectedGeneration: 2 });
    expect(unbound.reply?.status).toBe(200);
    expect(unbound.reply?.data).toEqual({ binding: null });
  });

  it("未核验/远端/未接入驱动/无目标均返回友好业务码而不是 500 AGENT_LINK_FAILED", async () => {
    const f = createFixture({ tag: "errors", codex: makeFakeCodex("fp-codex-errors") });
    const call = makeRouteCaller(f.assembly.routePorts);

    // Local app listed before verification → runtime UNAVAILABLE → DRIVER_UNAVAILABLE (503).
    let result = await call("POST", "/agent-links/targets", {
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    });
    expect(result.reply?.status).toBe(503);
    expect(result.reply?.error?.code).toBe("AGENT_LINK_UNAVAILABLE");

    // Remote device without a wired driver → runtime UNSUPPORTED → TIER_NOT_AVAILABLE (409).
    result = await call("POST", "/agent-links/targets", {
      sessionUid: "sess-1", deviceId: "remote-1", app: "dsh", query: "",
    });
    expect(result.reply?.status).toBe(409);
    expect(result.reply?.error?.code).toBe("AGENT_LINK_UNSUPPORTED");

    // App without a trusted driver (chatgpt) → runtime UNSUPPORTED → 409 unsupported.
    result = await call("POST", "/agent-links/bind", {
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "chatgpt",
      profileId: "not-used",
      workspace: f.workspace,
      nativeId: "x",
      title: "x",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(result.reply?.status).toBe(409);
    expect(result.reply?.error?.code).toBe("AGENT_LINK_UNSUPPORTED");

    // Pending target (nativeId=null): observe → runtime NO_TARGET → INVALID_INPUT (400).
    const probe = await call("POST", "/agent-links/probe", { deviceId: "local", app: "dsh", sessionUid: "sess-2" });
    const scope = scopeFromProbe(probe.reply, "dsh");
    const pending = await call("POST", "/agent-links/bind", {
      sessionUid: "sess-2",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: null,
      title: "待创建目标",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(pending.reply?.status).toBe(200);
    const pendingGen = (pending.reply?.data as { binding: { generation: number } }).binding.generation;
    result = await call("POST", "/agent-links/observe", { sessionUid: "sess-2", expectedGeneration: pendingGen });
    expect(result.reply?.status).toBe(400);
    expect(result.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");

    for (const reply of [result.reply]) {
      expect(reply?.error?.code).not.toBe("AGENT_LINK_FAILED");
    }
  });

  it("位置校正：官方 exe 名 + 真实目录 + discovery installed 确认；非法位置拒绝且不覆盖已保存选择", async () => {
    const installDir = join(root, "dsh-install");
    const dataDir = join(root, "dsh-data");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const goodExe = join(installDir, "DeepSeek Harness.exe");
    writeFileSync(goodExe, "MZ synthetic placeholder");
    writeFileSync(join(installDir, "evil.exe"), "MZ synthetic placeholder");
    const realInstall = realpathSync(installDir);
    const realData = realpathSync(dataDir);
    const realGoodExe = realpathSync(goodExe);

    const f = createFixture({
      tag: "selection",
      discovery: (selections) => APP_ORDER.map((app) => {
        const selection = selections[app];
        const installed = app === "dsh"
          && typeof selection?.installDir === "string"
          && existsSync(join(selection.installDir, "DeepSeek Harness.exe"));
        return {
          app,
          installed,
          executable: installed && selection?.installDir ? join(selection.installDir, "DeepSeek Harness.exe") : null,
          dataDir: selection?.dataDir ?? null,
          detail: `合成发现：${app}`,
        };
      }),
    });
    const call = makeRouteCaller(f.assembly.routePorts);
    const originalExecPath = process.execPath;
    const originalDshHome = process.env.DSH_HOME;
    try {
      // The synthetic success fixture now matches the running host facts: this is the host
      // process executable and the host DSH_HOME, not just a fake discovery echo.
      process.execPath = realGoodExe;
      process.env.DSH_HOME = realData;
      const ok = await call("POST", "/agent-links/probe", {
        deviceId: "local", app: "dsh", sessionUid: "sess-1", executable: goodExe, dataDir,
      });
      expect(ok.reply?.status).toBe(200);
      const okEntry = (ok.reply?.data as { entries?: Array<Record<string, unknown>> } | undefined)?.entries
        ?.find((entry) => entry.app === "dsh");
      expect(okEntry?.installed).toBe(true);
      expect(okEntry?.executable).toBe(realGoodExe);
      expect(okEntry?.dataDir).toBe(realData);
      const row = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as
        | { value_json?: string }
        | undefined;
      const saved = JSON.parse(String(row?.value_json ?? "{}")) as {
        dsh?: { installDir?: string; dataDir?: string };
      };
      expect(saved.dsh?.installDir).toBe(realInstall);
      expect(saved.dsh?.dataDir).toBe(realData);

      const bad = await call("POST", "/agent-links/probe", {
        deviceId: "local", app: "dsh", sessionUid: "sess-1", executable: join(installDir, "evil.exe"),
      });
      expect(bad.reply?.status).toBe(400);
      expect(bad.reply?.error?.code).toBe("AGENT_LINK_INVALID_INPUT");
      const rowAfter = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as
        | { value_json?: string }
        | undefined;
      expect(JSON.parse(String(rowAfter?.value_json))).toEqual(saved);
    } finally {
      process.execPath = originalExecPath;
      if (originalDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = originalDshHome;
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Real DSH driver wiring (synthetic controller)                                          */
/* ----------------------------------------------------------------------------------------- */

describe("宿主总装 · DSH 驱动真实接线（合成 sessionController）", () => {
  async function bindDsh(
    f: HostFixture,
    overrides: Record<string, unknown> = {},
  ): Promise<LinkBinding> {
    const probe = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    const scope = scopeFromProbe({ status: 200, ok: true, data: probe, error: null }, "dsh");
    const result = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "native-A",
      title: "原会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
      ...overrides,
    });
    if (!result.binding) throw new Error("bind returned no binding");
    return result.binding;
  }

  it("同一绑定连续两次 sendTurn 均成功（isTargetOccupied=false 不误判 busy）；第二会话抢绑同一目标被 TARGET_CLAIMED 拒绝", async () => {
    const f = createFixture({ tag: "dsh-send", codex: makeFakeCodex("fp-codex-dsh-send") });
    const binding = await bindDsh(f);
    expect(binding).toMatchObject({ generation: 1, nativeId: "native-A", mode: "command" });

    const first = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "send-1", text: "第一轮",
    });
    expect(first).toEqual({ status: "completed", reply: "回复：第一轮", eventId: expect.any(String) });
    const second = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "send-2", text: "第二轮",
    });
    expect(second).toEqual({ status: "completed", reply: "回复：第二轮", eventId: expect.any(String) });
    expect(f.prompts.map((prompt) => prompt.text)).toEqual(["第一轮", "第二轮"]);

    // Another session in the same scope cannot claim the same native target.
    const probe = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-2" });
    const scope2 = scopeFromProbe({ status: 200, ok: true, data: probe, error: null }, "dsh");
    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-2",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope2.profileId,
      workspace: scope2.workspace,
      nativeId: "native-A",
      title: "抢占",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    })).rejects.toMatchObject({ code: "TARGET_CLAIMED" });
    expect(f.prompts).toHaveLength(2);
  });

  it("共享备注每次发送前重读并即时生效：有共享备注才附带上下文；撤销共享后不再携带旧备注", async () => {
    const f = createFixture({ tag: "dsh-notes", codex: makeFakeCodex("fp-codex-dsh-notes") });
    await bindDsh(f);
    f.db.prepare(
      `INSERT INTO sf_rail_session_notes
         (note_id, session_uid, project_id, title, body, color, pinned, done, share_with_bot,
          library_item_id, base_revision, deleted_at, last_sent_at, last_sent_status, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?, NULL, 0, 0, 1, NULL, 1, NULL, NULL, NULL, ?, ?)`,
    ).run("note-1", "sess-1", "核对要点", "保留原样\n不要改写", TS, TS);

    // With a shared note the driver requests the injected notes context. The synthetic
    // controller never runs an agent/pre-step injection, so the turn is honestly uncertain
    // (context-not-attached) rather than pretending the notes were delivered.
    const withNotes = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "notes-1", text: "带备注发送",
    });
    expect(withNotes).toMatchObject({ status: "uncertain", reason: "context-not-attached" });
    expect(f.prompts.map((prompt) => prompt.text)).toEqual(["带备注发送"]);

    // Revoking the shared note takes effect on the very next send (no cached authorization).
    f.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 0 WHERE note_id = 'note-1'").run();
    const withoutNotes = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "notes-2", text: "撤权后发送",
    });
    expect(withoutNotes).toMatchObject({ status: "completed", reply: "回复：撤权后发送" });
    expect(f.prompts.map((prompt) => prompt.text)).toEqual(["带备注发送", "撤权后发送"]);
  });

  it("shared notes exact-array authorization rejects partial revoke/content change/full revoke/addition during send preparation with zero dispatch", async () => {
    const insertNote = (
      f: HostFixture, noteId: string, title: string, body: string,
    ): void => {
      f.db.prepare(
        `INSERT INTO sf_rail_session_notes
           (note_id, session_uid, project_id, title, body, color, pinned, done, share_with_bot,
            library_item_id, base_revision, deleted_at, last_sent_at, last_sent_status, created_at, updated_at)
         VALUES (?, ?, NULL, ?, ?, NULL, 0, 0, 1, NULL, 1, NULL, NULL, NULL, ?, ?)`,
      ).run(noteId, "sess-1", title, body, TS, TS);
    };
    const scenarios: Array<{ name: string; mutate: (f: HostFixture) => void; markers: string[] }> = [
      {
        name: "partial-revoke",
        mutate: (f) => { f.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 0 WHERE note_id = 'note-a'").run(); },
        markers: ["备注甲机密原文", "备注乙机密原文"],
      },
      {
        name: "content-change",
        mutate: (f) => { f.db.prepare("UPDATE sf_rail_session_notes SET body = '备注乙已改新文' WHERE note_id = 'note-b'").run(); },
        markers: ["备注甲机密原文", "备注乙机密原文", "备注乙已改新文"],
      },
      {
        name: "full-revoke",
        mutate: (f) => { f.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 0 WHERE note_id IN ('note-a', 'note-b')").run(); },
        markers: ["备注甲机密原文", "备注乙机密原文"],
      },
      {
        name: "addition",
        mutate: (f) => { insertNote(f, "note-c", "备注丙", "备注丙新增机密"); },
        markers: ["备注甲机密原文", "备注乙机密原文", "备注丙新增机密"],
      },
    ];
    for (const scenario of scenarios) {
      let armed = false;
      let mutated = false;
      const f = createFixture({
        tag: `dsh-notes-exact-${scenario.name}`,
        codex: makeFakeCodex(`fp-codex-notes-exact-${scenario.name}`),
        beforeDshInspect: () => {
          if (!armed || mutated) return;
          mutated = true;
          scenario.mutate(f);
        },
      });
      await bindDsh(f);
      insertNote(f, "note-a", "备注甲", "备注甲机密原文");
      insertNote(f, "note-b", "备注乙", "备注乙机密原文");
      armed = true;
      const rejected = await f.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `notes-exact-${scenario.name}`, text: "正文",
      });
      expect(rejected, scenario.name).toMatchObject({ status: "rejected", reason: "REVOKED" });
      expect(mutated, scenario.name).toBe(true);
      expect(f.prompts, scenario.name).toHaveLength(0);
      const bindingRow = f.db.prepare(
        "SELECT status FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'",
      ).get() as { status?: string } | undefined;
      expect(bindingRow?.status, scenario.name).toBe("revoked");
      const requestText = f.db.prepare("SELECT result_json AS v FROM sf_agent_link_requests").all()
        .map((row) => String(row.v ?? "")).join("\n");
      const turnText = f.db.prepare("SELECT text AS v FROM sf_agent_link_turns").all()
        .map((row) => String(row.v ?? "")).join("\n");
      expect(f.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n, scenario.name).toBe(0);
      for (const marker of scenario.markers) {
        expect(requestText, scenario.name).not.toContain(marker);
        expect(turnText, scenario.name).not.toContain(marker);
      }
    }
  });

  it("workspace/session-deleted 写入持久墓碑；重启后 wasDeleted 仍为 true；disposed 类事件绝不写墓碑", async () => {
    const f = createFixture({ tag: "dsh-tombstone", codex: makeFakeCodex("fp-codex-tombstone") });
    await bindDsh(f);
    await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });

    f.host.emit("workspace/session-deleted", { sessionIds: ["native-A"] });
    const tombstoneRows = (): Array<{ key: string; value_json: string }> =>
      f.db.prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE 'agent_link_tombstone:dsh:%' ORDER BY key")
        .all() as Array<{ key: string; value_json: string }>;
    const rows = tombstoneRows();
    expect(rows.map((row) => row.key)).toEqual([
      `agent_link_tombstone:dsh:${encodeURIComponent("native-A")}`,
    ]);
    expect(JSON.parse(rows[0]!.value_json)).toMatchObject({ deletedAt: expect.any(String) });
    expect(rows[0]!.value_json).not.toContain("合成目标");

    const countBeforeDisposed = tombstoneRows().length;
    f.host.emit("session/disposed", { sessionId: "native-B" });
    f.host.emit("agent/disposed", { sessionId: "native-B" });
    await Promise.resolve();
    expect(tombstoneRows()).toHaveLength(countBeforeDisposed);
    expect(tombstoneRows().some((row) => row.key.includes("native-B"))).toBe(false);

    // Simulate a host restart: new assembly over the same database (new driver/service instances).
    await f.assembly.dispose();
    expect(f.host.listenerCount("workspace/session-deleted")).toBe(0);
    expect(f.host.listenerCount("agent/pre-step")).toBe(0);

    const restarted = createFixture({ tag: "dsh-tombstone-restart", codex: makeFakeCodex("fp-codex-tombstone-2") });
    // Use the same DB (copy the tombstone row into the restart DB to model the same control.sqlite).
    for (const row of tombstoneRows()) {
      restarted.db.prepare(
        "INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)",
      ).run(row.key, row.value_json, TS, "test");
    }
    const probe = await restarted.assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-2" });
    const scope = scopeFromProbe({ status: 200, ok: true, data: probe, error: null }, "dsh");
    await expect(restarted.assembly.runtime.handle.bind({
      sessionUid: "sess-2",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "native-A",
      title: "已删除目标",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    })).rejects.toMatchObject({ code: "TARGET_DELETED" });
    expect(restarted.prompts).toHaveLength(0);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. Forward port, mirror instance, Codex baseline                                          */
/* ----------------------------------------------------------------------------------------- */

describe("宿主总装 · Forward / Mirror / Codex", () => {
  it("agentLinkForward.resolve 同步返回（过滤 self 与 unbound/cleared/revoked）；send 走 runtime direct 投递", async () => {
    const mirror = createAgentLinkMirror(freshDb());
    const f = createFixture({ tag: "forward", mirror, codex: makeFakeCodex("fp-codex-forward") });
    // The exact instance handed to the assembly is the one exposed back (never a second mirror).
    expect(f.assembly.mirror).toBe(mirror);

    const probe = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    const scope = scopeFromProbe({ status: 200, ok: true, data: probe, error: null }, "dsh");
    await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "native-A",
      title: "转发目标",
      tier: "sidebar",
      mode: "direct",
      keepContext: true,
    });
    const summary = f.assembly.agentLinkForward.resolve("sess-1");
    expect(summary).toEqual({
      app: "dsh",
      mode: "direct",
      generation: 1,
      title: "合成目标会话",
      deviceId: "local",
    });
    expect(typeof (summary as unknown as { then?: unknown }).then).not.toBe("function");
    expect(f.assembly.agentLinkForward.resolve("sess-unknown")).toBeNull();

    const sent = await f.assembly.agentLinkForward.send({
      sessionUid: "sess-1",
      generation: 1,
      requestId: "fwd-1",
      text: "  转发原文\n保留空白  ",
      signal: new AbortController().signal,
    });
    expect(sent).toEqual({ status: "completed", reply: "回复：  转发原文\n保留空白  ", eventId: expect.any(String) });
    expect(f.prompts.at(-1)?.text).toBe("  转发原文\n保留空白  ");

    await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(f.assembly.agentLinkForward.resolve("sess-1")).toBeNull();

    // Manually write inactive/self states to prove the sync resolver filters them.
    await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: 2,
      deviceId: "local",
      app: "dsh",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "native-A",
      title: "再次绑定",
      tier: "sidebar",
      mode: "direct",
      keepContext: true,
    });
    f.db.prepare("UPDATE sf_agent_link_bindings SET mode = 'self' WHERE session_uid = 'sess-1'").run();
    expect(f.assembly.agentLinkForward.resolve("sess-1")).toBeNull();
    f.db.prepare("UPDATE sf_agent_link_bindings SET mode = 'direct' WHERE session_uid = 'sess-1'").run();
    for (const status of ["unbound", "cleared", "revoked"]) {
      f.db.prepare("UPDATE sf_agent_link_bindings SET status = ? WHERE session_uid = 'sess-1'").run(status);
      expect(f.assembly.agentLinkForward.resolve("sess-1")).toBeNull();
    }
    f.db.prepare("UPDATE sf_agent_link_bindings SET status = 'ready' WHERE session_uid = 'sess-1'").run();

    // The mirror record written through the assembly instance is visible to live extraction
    // and historical backfill sharing that exact instance.
    expect(f.assembly.mirror.recordMirroredAssistant({
      hostSessionId: "host-mirror-1", turn: 1, step: 1, requestId: "fwd-1",
    })).toBe(true);
    expect(f.assembly.mirror.isMirroredAssistant({ hostSessionId: "host-mirror-1", turn: 1, step: 1 })).toBe(true);
    const meta: DshSessionMetaLike = { sessionId: "host-mirror-1", origin: "main", inheritedEventCount: 0 };
    const mirroredEvent: DshEventLike = {
      type: "assistant/message",
      seq: 1,
      surfaceOp: { op: "append" },
      timestamp: TS,
      data: {
        turn: 1,
        step: 1,
        message: { id: "a-1", role: "assistant", content: [{ type: "text", text: "回复：  转发原文\n保留空白  " }] },
      },
    };
    expect(extractDshLiveEvent(meta, mirroredEvent, { agentLinkMirror: f.assembly.mirror }).segments).toEqual([]);
    const persistence = mirrorPersistence("host-mirror-1", [mirroredEvent]);
    const adapter = new DshBackfillAdapter({ sessionPersistence: persistence, agentLinkMirror: f.assembly.mirror });
    const batches: CorpusSegmentInput[] = [];
    const scan = await adapter.scanIncremental(mirrorContext(batches));
    expect(scan.warnings).toEqual([]);
    expect(batches).toHaveLength(0);
  });

  it("Codex：注入工厂核验并持久化 agent_link_fp: 基线；冷启受信摘要不符只隔离己方旧代次并清文，旧身份恢复也不得复用已坏 pin", async () => {
    const codex = makeFakeCodex("fp-codex-one");
    const f = createFixture({ tag: "codex", codex });
    const callRoute = makeRouteCaller(f.assembly.routePorts);

    const probe = await callRoute("POST", "/agent-links/probe", { deviceId: "local", app: "codex", sessionUid: "sess-1" });
    expect(probe.reply?.status).toBe(200);
    const scope = scopeFromProbe(probe.reply, "codex");
    expect(scope.profileId).toMatch(/^cxp_[0-9a-f]{40}$/);
    expect(scope.workspace).toBe(f.workspace);
    expect(codex.calls).toHaveLength(1);
    expect(codex.closedCount()).toBe(1); // verify driver is closed in finally
    const fpRows = f.db.prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE 'agent_link_fp:%'")
      .all() as Array<{ key: string; value_json: string }>;
    expect(fpRows).toHaveLength(1);
    expect(JSON.parse(fpRows[0]!.value_json)).toEqual({ fingerprint: "fp-codex-one" });
    expect(fpRows[0]!.value_json).not.toContain(f.workspace);

    const bound = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "codex",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "codex-native-1",
      title: "Codex 目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding?.generation).toBe(1);
    expect(codex.calls.at(-1)?.expectedFingerprint).toBe("fp-codex-one");

    // Simulate a restart with a changed account identity: the persisted baseline must refuse.
    const changed = makeFakeCodex("fp-codex-two");
    const restarted = createFixture({ tag: "codex-restart", codex: changed });
    // Copy the binding + persisted fingerprint rows into the restart DB (same control.sqlite model).
    const bindingRow = f.db.prepare("SELECT * FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'").get() as
      | Record<string, unknown>
      | undefined;
    if (!bindingRow) throw new Error("missing binding row");
    const columns = Object.keys(bindingRow);
    restarted.db.prepare(
      `INSERT INTO sf_agent_link_bindings (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
    ).run(...columns.map((column) => bindingRow[column] as never));
    for (const row of fpRows) {
      restarted.db.prepare("INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?)")
        .run(row.key, row.value_json, TS, "test");
    }
    // Seed retained conversation/receipt content for the old generation to prove it is scrubbed.
    restarted.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "user", "旧上下文机密", "evt-old-u", "codex-old", TS);
    restarted.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 2, "assistant", "旧回复机密", "evt-old-a", "codex-old", TS);
    restarted.db.prepare(
      "INSERT INTO sf_agent_link_requests (request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run("codex-old", "sess-1", 1, "turn", "synthetic-hash", "completed",
      JSON.stringify({ status: "completed", reply: "旧回复机密", eventId: "evt-old-a" }), TS, TS);
    const result = await restarted.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "codex-change", text: "不得投递",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(changed.calls.length).toBeGreaterThanOrEqual(1);
    expect(changed.calls.at(-1)?.expectedFingerprint).toBe("fp-codex-one");
    expect(changed.calls).toHaveLength(1);
    expect(changed.calls.every((call) => call.closeCount === 1)).toBe(true);
    expect(changed.closedCount()).toBe(1);
    expect(changed.sends).toHaveLength(0);
    expect(restarted.prompts).toHaveLength(0);
    const after = restarted.db.prepare(
      "SELECT status, generation, keep_context AS keepContext, verification_json AS verificationJson FROM sf_agent_link_bindings WHERE session_uid = 'sess-1'",
    ).get() as { status: string; generation: number; keepContext: number; verificationJson: string };
    expect(after).toMatchObject({ status: "mismatch", generation: 1, keepContext: 0 });
    expect(JSON.parse(after.verificationJson)._bindingIdentity).toMatchObject({
      fingerprint: "fp-codex-one", generation: 1, broken: true,
    });
    expect(restarted.db.prepare("SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").get())
      .toMatchObject({ count: 0 });
    const receiptText = (restarted.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'codex-old'",
    ).get() as { resultJson: string }).resultJson;
    expect(receiptText).toContain("IDENTITY_CHANGED");
    expect(receiptText).not.toContain("旧回复机密");
    expect(JSON.stringify(restarted.db.prepare("SELECT * FROM sf_agent_link_turns").all())).not.toContain("旧上下文机密");

    // Restoring the original identity must not make the quarantined pin reusable.
    await restarted.assembly.dispose();
    const originalAgain = makeFakeCodex("fp-codex-one");
    const restored = createFixture({ tag: "codex-restored", db: restarted.db, workspace: f.workspace, codex: originalAgain });
    const replay = await restored.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "codex-restored", text: "恢复旧身份也不得复用",
    });
    expect(replay).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(originalAgain.sends).toHaveLength(0);
    expect(restored.assembly.service.getBinding("sess-1")).toMatchObject({ status: "mismatch", generation: 1 });
    expect(restored.assembly.service.getBindingIdentity("sess-1")).toMatchObject({ fingerprint: "fp-codex-one", broken: true });
  });
});

describe("宿主总装 · Codex 冷启动：受信不符仅隔离己方旧代次，普通不可用只拒发", () => {
  async function probeAndBindCodex(f: HostFixture) {
    const probe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "codex", sessionUid: "sess-1",
    });
    const entry = probe.entries.find((item) => item.app === "codex");
    if (!entry?.scope) throw new Error("codex probe missing scope");
    const bound = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "codex",
      profileId: entry.scope.profileId,
      workspace: entry.scope.workspace,
      nativeId: "codex-native-1",
      title: "Codex 目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    return { scope: entry.scope, bound };
  }

  it("ready 后返回的受信摘要与绑定基线不符同样只隔离己方旧代次并清文", async () => {
    const first = makeFakeCodex("fp-ready-1");
    const f = createFixture({ tag: "codex-ready-digest", codex: first });
    await probeAndBindCodex(f);
    await f.assembly.dispose();
    const changed = makeFakeCodex("fp-ready-2", { skipReadyMismatchCheck: true });
    const cold = createFixture({
      tag: "codex-ready-digest-cold", db: f.db, workspace: f.workspace, codex: changed,
    });
    cold.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "assistant", "ready后不符旧留存", "evt-ready-old", "ready-old", TS);
    const result = await cold.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "ready-mismatch", text: "不得投递",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(changed.sends).toHaveLength(0);
    expect(changed.calls).toHaveLength(1);
    expect(changed.calls.every((call) => call.closeCount === 1)).toBe(true);
    expect(cold.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false,
    });
    expect(cold.assembly.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: "fp-ready-1", generation: 1, broken: true,
    });
    expect(cold.db.prepare("SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").get())
      .toMatchObject({ count: 0 });
  });

  it("离线、空摘要、普通异常只拒发：pin 不坏、留存保留，恢复后原绑定仍可冷启发送", async () => {
    const variants = [
      {
        name: "offline",
        makeFail: () => makeFakeCodex("fp-normal", { readyError: Object.assign(new Error("codex offline"), { code: "offline" }) }),
      },
      {
        name: "empty-digest",
        makeFail: () => makeFakeCodex("fp-normal", { identityFingerprint: "" }),
      },
      {
        name: "whitespace-digest",
        makeFail: () => makeFakeCodex("fp-normal", { identityFingerprint: "   " }),
      },
      {
        name: "tabs-newline-digest",
        makeFail: () => makeFakeCodex("fp-normal", { identityFingerprint: "\t\r\n " }),
      },
      {
        name: "trim-bait-digest",
        makeFail: () => makeFakeCodex("fp-normal", { identityFingerprint: " fp-normal " }),
      },
      {
        name: "malformed-digest",
        makeFail: () => makeFakeCodex("fp-normal", { identityFingerprint: "---" }),
      },
      {
        name: "ordinary-exception",
        makeFail: () => makeFakeCodex("fp-normal", { readyError: new Error("synthetic ordinary failure") }),
      },
    ];
    for (const variant of variants) {
      const good = makeFakeCodex("fp-normal", { reply: "正常回复" });
      const f = createFixture({ tag: `codex-ok-${variant.name}`, codex: good });
      await probeAndBindCodex(f);
      const before = await f.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `before-${variant.name}`, text: "普通失败前上下文",
      });
      expect(before.status, variant.name).toBe("completed");
      expect(good.sends, variant.name).toHaveLength(1);
      const retainedBefore = (f.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get() as { count: number }).count;
      expect(retainedBefore, variant.name).toBeGreaterThan(0);
      await f.assembly.dispose();

      const fail = variant.makeFail();
      const cold = createFixture({
        tag: `codex-fail-${variant.name}`, db: f.db, workspace: f.workspace, codex: fail,
      });
      const result = await cold.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `cold-fail-${variant.name}`, text: "普通失败轮不得投递",
      });
      expect(result, variant.name).toEqual({ status: "rejected", reason: "driver_unavailable" });
      expect(fail.sends, variant.name).toHaveLength(0);
      expect(fail.calls, variant.name).toHaveLength(1);
      expect(fail.calls.every((call) => call.closeCount === 1), variant.name).toBe(true);
      expect(cold.assembly.service.getBinding("sess-1"), variant.name).toMatchObject({
        generation: 1, status: "ready", keepContext: true,
      });
      expect(cold.assembly.service.getBindingIdentity("sess-1"), variant.name).toMatchObject({
        fingerprint: "fp-normal", generation: 1, broken: false,
      });
      const retainedAfter = (f.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get() as { count: number }).count;
      expect(retainedAfter, variant.name).toBe(retainedBefore);
      expect(JSON.stringify(cold.db.prepare("SELECT * FROM sf_agent_link_requests").all()), variant.name)
        .not.toContain("普通失败轮不得投递");
      await cold.assembly.dispose();

      const recoveredCodex = makeFakeCodex("fp-normal", { reply: "恢复冷启成功" });
      const recovered = createFixture({
        tag: `codex-recovered-${variant.name}`, db: f.db, workspace: f.workspace, codex: recoveredCodex,
      });
      const ok = await recovered.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `recovered-${variant.name}`, text: "恢复后发送",
      });
      expect(ok, variant.name).toMatchObject({ status: "completed", reply: "恢复冷启成功" });
      expect(recoveredCodex.sends, variant.name).toEqual([
        { requestId: `recovered-${variant.name}`, text: "恢复后发送", targetNativeId: "codex-native-1" },
      ]);
      expect(recovered.assembly.service.getBinding("sess-1"), variant.name).toMatchObject({
        generation: 1, status: "ready",
      });
      expect(recovered.assembly.service.getBindingIdentity("sess-1"), variant.name).toMatchObject({
        fingerprint: "fp-normal", broken: false,
      });
      await recovered.assembly.dispose();
    }
  });

  it("Codex 核验返回空白/带空格/畸形摘要不持久化基线也不建立 scope，驱动仅关一次", async () => {
    const badValues: unknown[] = [
      "   ",
      "\t\r\n ",
      " fp-normal ",
      "fp normal",
      "---",
      "fp\u0000normal",
      "a".repeat(513),
      42,
      { fingerprint: "fp-normal" },
    ];
    for (const [index, bad] of badValues.entries()) {
      const codex = makeFakeCodex("fp-normal", { identityFingerprint: bad as string });
      const f = createFixture({ tag: `codex-verify-bad-${index}`, codex });
      const probed = await f.assembly.runtime.handle.probe({
        deviceId: "local", app: "codex", sessionUid: "sess-1",
      });
      const entry = probed.entries.find((item) => item.app === "codex");
      expect(entry?.scope, String(bad)).toBeNull();
      expect(codex.calls, String(bad)).toHaveLength(1);
      expect(codex.calls.every((call) => call.closeCount === 1), String(bad)).toBe(true);
      const fpRows = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key LIKE 'agent_link_fp:%'").all();
      expect(fpRows, String(bad)).toHaveLength(0);
      await f.assembly.dispose();
    }
  });

  it("旧请求冷启等待期间重绑新代次与新范围：晚到不符不隔离、不清文新绑定", async () => {
    const first = makeFakeCodex("fp-race-old");
    const f = createFixture({ tag: "codex-race", codex: first });
    await probeAndBindCodex(f);
    await f.assembly.dispose();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const lateCodex = makeFakeCodex("fp-race-new", {
      readyHook: async (options) => {
        if (options.expectedFingerprint === "fp-race-old") {
          entered.resolve(undefined);
          await gate.promise;
        }
      },
      readyError: Object.assign(new Error("old request saw mismatch"), { code: "mismatch" }),
    });
    const cold = createFixture({
      tag: "codex-race-cold", db: f.db, workspace: f.workspace, codex: lateCodex,
    });
    const dshProbe = await cold.assembly.runtime.handle.probe({
      deviceId: "local", app: "dsh", sessionUid: "sess-1",
    });
    const dshEntry = dshProbe.entries.find((item) => item.app === "dsh");
    if (!dshEntry?.scope) throw new Error("missing dsh scope");
    const oldSend = cold.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "race-old", text: "旧请求待发机密",
    });
    await entered.promise;
    await cold.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const rebound = await cold.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "dsh",
      profileId: dshEntry.scope.profileId,
      workspace: dshEntry.scope.workspace,
      nativeId: "native-A",
      title: "新代次目标",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(rebound.binding).toMatchObject({ generation: 3, app: "dsh", mode: "command", status: "ready" });
    const newPinBefore = cold.assembly.service.getBindingIdentity("sess-1");
    expect(newPinBefore).toMatchObject({ generation: 3, broken: false });
    expect(newPinBefore?.fingerprint).toBeTruthy();
    cold.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 3, 1, "user", "新代次机密保留", "evt-new-u", "new-gen-old-req", TS);
    cold.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 3, 2, "assistant", "新代次机密回复", "evt-new-a", "new-gen-old-req", TS);
    cold.db.prepare(
      "INSERT INTO sf_agent_link_requests (request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run("new-gen-old-req", "sess-1", 3, "turn", "synthetic-hash-new", "completed",
      JSON.stringify({ status: "completed", reply: "新代次机密回复", eventId: "evt-new-a" }), TS, TS);
    gate.resolve(undefined);
    const result = await oldSend;
    expect(result).toEqual({ status: "rejected", reason: "generation_mismatch" });
    expect(lateCodex.sends).toHaveLength(0);
    expect(lateCodex.calls).toHaveLength(1);
    expect(lateCodex.calls.every((call) => call.closeCount === 1)).toBe(true);
    expect(cold.assembly.service.getBinding("sess-1")).toMatchObject({ generation: 3, app: "dsh", status: "ready" });
    expect(cold.assembly.service.getBindingIdentity("sess-1")).toEqual(newPinBefore);
    expect(cold.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1' AND generation = 3",
    ).get()).toMatchObject({ count: 2 });
    const newReceipt = cold.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'new-gen-old-req'",
    ).get() as { resultJson: string };
    expect(newReceipt.resultJson).toContain("新代次机密回复");
    expect(JSON.stringify(cold.db.prepare("SELECT text FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").all()))
      .toContain("新代次机密保留");
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Mirror integration helpers (synthetic adapter fixtures)                                   */
/* ----------------------------------------------------------------------------------------- */

function mirrorPersistence(sessionId: string, events: readonly DshEventLike[]): DshSessionPersistenceLike {
  const header: DshSessionHeaderLike = {
    id: sessionId,
    cwd: root,
    title: "合成会话（不含真实数据）",
    inheritedEventCount: 0,
    persistedEventCount: events.length,
    eventCount: events.length,
    createdAt: TS,
    updatedAt: TS,
  };
  const listed = (): readonly DshListedSessionLike[] => [{
    id: sessionId,
    header,
    revision: `rev-${sessionId}`,
    persistedEventCount: events.length,
    filePath: `synthetic://${sessionId}`,
  }];
  return {
    list: listed,
    open(id: string) {
      if (id !== sessionId) return null;
      return {
        header,
        persistedEventCount: events.length,
        eventCount: events.length,
        async readEvents(startSeq: number, endSeq?: number): Promise<readonly DshEventLike[]> {
          const end = endSeq ?? events.length;
          return events.filter((event, index) => {
            const seq = typeof event.seq === "number" ? event.seq : index;
            return seq >= startSeq && seq < end;
          });
        },
        close() {},
      };
    },
  };
}

function mirrorContext(batches: CorpusSegmentInput[]): CorpusAdapterContext {
  return {
    resolveProjectIdByCwd: () => null,
    isAnalystSession: () => false,
    isTombstoned: () => false,
    getWatermark: () => null,
    emitBatch: async (batch) => {
      const turns = "turns" in batch ? batch.turns : [batch];
      let count = 0;
      for (const turn of turns) {
        batches.push(...turn.segments);
        count += turn.segments.length;
      }
      return {
        accepted: count,
        inserted: count,
        updated: 0,
        deduplicated: 0,
        redactedSegments: 0,
        tombstonedSkipped: 0,
        sessionsUpserted: count > 0 ? 1 : 0,
        errors: [],
      };
    },
    markSessionShadowed: async () => ({ updated: 0 }),
    signal: new AbortController().signal,
    config: { includeReasoning: false, includeToolSummaries: true, maxAgeDays: null },
  };
}

/* ----------------------------------------------------------------------------------------- */
/* 4. Panel static import + spectate button                                                  */
/* ----------------------------------------------------------------------------------------- */

function jsonEnvelope(data: unknown, status = 200): Response {
  const text = JSON.stringify({ ok: status >= 200 && status < 300, data, error: null, meta: { ts: TS, durationMs: 1 } });
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

const PANEL_CATALOG = {
  devices: [{ deviceId: "local", label: "本机", online: true }],
  entries: [{
    app: "dsh", installed: true, executable: null, dataDir: null, detail: "合成发现",
    capabilities: {
      tiers: { sidebar: "available", background: "unknown", task: "unknown", connector: "unknown" },
      create: true, resume: true, context: true, observe: true,
    },
    scope: { app: "dsh", deviceId: "local", profileId: "prof-1", workspace: "C:\\Work\\demo" },
    recommended: "sidebar",
  }],
  directReady: true,
  commandReady: true,
};

function panelBinding(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    app: "dsh",
    deviceId: "local",
    profileId: "prof-1",
    workspace: "C:\\Work\\demo",
    sessionUid: "sess-1",
    generation: 4,
    title: "方案讨论",
    nativeId: "native-observe-1",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    status: "ready",
    ...overrides,
  };
}

describe("AgentLinkPanel · 在旁观窗打开", () => {
  it("只读观察区按钮 type=button、字号>=15px；点击派发 CustomEvent（sessionUid/generation/title），不产生新 POST", async () => {
    const binding = panelBinding();
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: (init?.method ?? "GET").toUpperCase() });
      if (url.includes("/agent-links/binding")) return jsonEnvelope({ binding });
      if (url.includes("/agent-links/catalog")) return jsonEnvelope(PANEL_CATALOG);
      return jsonEnvelope(null, 404);
    }));
    const events: CustomEvent[] = [];
    const listener = (event: Event): void => {
      events.push(event as CustomEvent);
    };
    window.addEventListener(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, listener);
    try {
      render(<AgentLinkPanel sessionUid="sess-1" />);
      await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("方案讨论"));
      const button = await screen.findByRole("button", { name: "在旁观窗打开" }) as HTMLButtonElement;
      expect(button.type).toBe("button");
      expect(button.disabled).toBe(false);
      expect(Number.parseFloat(button.style.fontSize || window.getComputedStyle(button).fontSize || "15")).toBeGreaterThanOrEqual(15);
      const callsBefore = calls.length;
      const postsBefore = calls.filter((call) => call.method !== "GET").length;
      fireEvent.click(button);
      expect(events).toHaveLength(1);
      expect(events[0]!.type).toBe(SUPERFISH_AGENT_LINK_SPECTATE_EVENT);
      expect(events[0]!.detail).toEqual({ sessionUid: "sess-1", generation: 4, title: "方案讨论" });
      expect(calls.filter((call) => call.method !== "GET").length).toBe(postsBefore);
      expect(calls).toHaveLength(callsBefore);
    } finally {
      window.removeEventListener(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, listener);
    }
  });

  it("未创建原端会话（nativeId=null）时按钮禁用且不派发事件", async () => {
    const binding = panelBinding({ nativeId: null, title: "待创建目标", status: "pending" });
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/agent-links/binding")) return jsonEnvelope({ binding });
      if (url.includes("/agent-links/catalog")) return jsonEnvelope(PANEL_CATALOG);
      return jsonEnvelope(null, 404);
    }));
    const events: CustomEvent[] = [];
    const listener = (event: Event): void => {
      events.push(event as CustomEvent);
    };
    window.addEventListener(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, listener);
    try {
      render(<AgentLinkPanel sessionUid="sess-1" />);
      await waitFor(() => expect(screen.getByLabelText("当前绑定").textContent).toContain("待创建目标"));
      const button = await screen.findByRole("button", { name: "在旁观窗打开" }) as HTMLButtonElement;
      expect(button.disabled).toBe(true);
      fireEvent.click(button);
      expect(events).toHaveLength(0);
    } finally {
      window.removeEventListener(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, listener);
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 5. applyForTest host coupling smoke test                                                  */
/* ----------------------------------------------------------------------------------------- */

const OWNER_PEER: WebServerPeerLike = { id: "assembly-owner", principal: { kind: "owner", id: "owner-1" } };
const PET_PEER: WebServerPeerLike = { id: "assembly-pet", principal: { kind: "pet", id: "pet-1" } };

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
): Promise<{ status: number; body: any }> {
  const result = { status: 0, body: null as any };
  const req = { method, url, headers: {} } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      void headers;
      return this;
    },
    setHeader() {},
    end(payload: unknown) {
      try {
        result.body = JSON.parse(typeof payload === "string" ? payload : String(payload ?? ""));
      } catch {
        result.body = null;
      }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

describe("宿主 applyForTest 接线", () => {
  it("agent-links 路由已挂载（owner 200 / 非 owner 403），卸载后监听器归零", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-agent-link-host-smoke-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | null = null;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir,
        aiWorkerEnabled: false,
        corpusBackfillOnBoot: false,
        stationRelayOnBoot: false,
        factoryPresetOnBoot: false,
        allowUnauthenticatedLocalOwner: false,
      });
      expect(host.listenerCount("workspace/session-deleted")).toBeGreaterThanOrEqual(1);
      expect(host.listenerCount("agent/pre-step")).toBeGreaterThanOrEqual(1);

      const owner = await invokePanel(
        handle.panelHandler,
        OWNER_PEER,
        "GET",
        "/superfish/api/agent-links/binding?sessionUid=no-such-uid",
      );
      expect(owner.status).toBe(200);
      expect(owner.body.ok).toBe(true);
      expect(owner.body.data).toEqual({ binding: null });

      const pet = await invokePanel(
        handle.panelHandler,
        PET_PEER,
        "GET",
        "/superfish/api/agent-links/binding?sessionUid=no-such-uid",
      );
      expect(pet.status).toBe(403);

      // Non-agent-link path still reaches the existing 404 branch (not swallowed).
      const other = await invokePanel(handle.panelHandler, OWNER_PEER, "GET", "/superfish/api/no-such-route");
      expect(other.status).toBe(404);
      expect(other.body?.error?.code).toBe("NOT_FOUND");
    } finally {
      try {
        await handle?.disposeAsync();
      } catch {
        /* best effort */
      }
      while (cleanups.length > 0) {
        try {
          await cleanups.pop()!();
        } catch {
          /* ignore */
        }
      }
    }
    expect(host.listenerCount("workspace/session-deleted")).toBe(0);
    expect(host.listenerCount("agent/pre-step")).toBe(0);

    // Wiring source check: index.ts passes the same mirror instance to adapters, live extraction
    // and the assembly, and mounts the assembly in the existing teardown chain.
    const indexSource = readFileSync(join(process.cwd(), "src/host/index.ts"), "utf8");
    expect(indexSource).toContain("const agentLinkMirror = createAgentLinkMirror(storage.controlDb);");
    expect(indexSource).toContain("agentLinkMirror,");
    expect(indexSource).toContain("mirror: agentLinkMirror,");
    expect(indexSource).toContain("agentLinkRoutes: agentLinkHost.routePorts,");
    expect(indexSource).toContain("agentLinkForward: agentLinkHost.agentLinkForward,");
    expect(indexSource).toContain("agentLinkHost.dispose()");
  });
});

describe("真实装配同步解析重放：异步拒绝就地消费、确定无映射/无绑定才原生、失效来源不交付", () => {
  const fixtureCapabilities = {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
    create: true,
    resume: true,
    context: true,
    observe: true,
  } as const;

  async function makeResolutionAssembly(options: {
    getSessionByHostId: (hostSessionId: string) => unknown;
    getSessionByUid?: (sessionUid: string) => unknown;
    forRuntimeSend?: boolean;
  }) {
    const db = openSqlite(":memory:");
    expect(ensureMigrations(db, "control").version).toBe(83);
    const hooks = new Map<string, (...args: any[]) => any>();
    const ctx = {
      on(event: string, listener: (...args: any[]) => any) {
        hooks.set(event, listener);
        return () => {
          if (hooks.get(event) === listener) hooks.delete(event);
        };
      },
      get() {
        return undefined;
      },
      logger: { info() {}, warn() {}, error() {} },
    } as unknown as HostContextLike;
    const engine = {
      getSessionByUid(sessionUid: string) {
        return options.getSessionByUid
          ? options.getSessionByUid(sessionUid)
          : { ok: true, data: null, effects: [] };
      },
      getSessionByHostId(_host: string, hostSessionId: string) {
        return options.getSessionByHostId(hostSessionId);
      },
      listRuntimeNodes() {
        return { ok: true, data: [], effects: [] };
      },
    } as unknown as AgentLinkHostEngine;
    let sends = 0;
    const scope: LinkScope = {
      deviceId: "local",
      app: "dsh",
      workspace: process.cwd(),
      profileId: "fixture-domain",
    };
    const driver: LinkDriver = {
      scope,
      capabilities: fixtureCapabilities as unknown as LinkCapabilities,
      async list() {
        return { targets: [], complete: true };
      },
      async inspect(nativeId: string) {
        return { status: "ready", target: { ...scope, nativeId, title: "fixture" } };
      },
      async create() {
        throw new Error("unexpected create");
      },
      async send() {
        sends += 1;
        return { status: "completed", reply: "fixture", eventId: "fixture-event" };
      },
      async close() {},
    };
    const assembly = createAgentLinkHostAssembly({
      controlDb: db,
      ctx,
      engine,
      getSessionController: () => null,
      remoteBridges: [],
      bridgeToken: "",
      drivers: { discoverMetadata: async () => [], createDshDriver: () => driver },
    });
    assembly.service.registerDriver(driver);
    await assembly.service.bindExisting({
      ...scope,
      mode: "direct",
      tier: "sidebar",
      nativeId: "target",
      sessionUid: "src",
      keepContext: true,
    });
    if (options.forRuntimeSend === true) {
      // Runtime direct send lazily creates/registers the injected driver; avoid registration conflict.
      assembly.service.unregisterDriver(scope);
    }
    return { db, hooks, assembly, sends: () => sends };
  }

  it("重放 15 组映射/绑定/来源/空代次/恢复场景：零错投、零未处理拒绝，仅确定无映射/无绑定原生进入", async () => {
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const variants = [
        "empty",
        "unbound",
        "failure",
        "throw",
        "asyncMapping",
        "rejectMapping",
        "rejectBinding",
        "asyncBinding",
        "empty-id",
        "wrong-host",
        "wrong-session",
        "lost",
        "closed",
        "empty-bound",
        "recovered",
      ] as const;
      for (const variant of variants) {
        let mode = "normal";
        const session = {
          sessionUid: "src",
          host: "dsh",
          sessionId: "host-a",
          status: "idle",
          cwd: process.cwd(),
        };
        const ok = (data: unknown) => ({ ok: true, data, effects: [] });
        const fixture = await makeResolutionAssembly({
          getSessionByHostId: (hostSessionId) => {
            if (hostSessionId !== "host-a") return ok(null);
            switch (mode) {
              case "empty":
                return ok(null);
              case "failure":
                return { ok: false, effects: [] };
              case "throw":
                throw new Error("controlled");
              case "asyncMapping":
                return Promise.resolve(ok(session));
              case "rejectMapping":
                return Promise.reject(new Error("controlled"));
              case "empty-id":
                return ok({ ...session, sessionUid: "" });
              case "wrong-host":
                return ok({ ...session, host: "other" });
              case "wrong-session":
                return ok({ ...session, sessionId: "other" });
              case "closed":
              case "lost":
                return ok({ ...session, status: mode });
              default:
                return ok(session);
            }
          },
          getSessionByUid: () => ok(session),
        });
        const { assembly, hooks, db } = fixture;
        try {
          const controller = new AbortController();
          const msg = {
            id: `fixture-${variant}`,
            role: "user",
            content: [{ type: "text", text: "fixture" }],
            source: { kind: "user" },
          };
          const pre = () => hooks.get("agent/pre-step")!({
            agent: { id: "host-a", session: { id: "host-a" } },
            messages: [msg],
            turn: 1,
            step: 1,
            signal: controller.signal,
          }, async () => ({ kind: "enter", messages: [msg] }));
          expect((await pre()).kind).toBe("enter");
          const before = unhandled;
          mode = variant;
          const originalGetBinding = assembly.service.getBinding.bind(assembly.service);
          if (variant === "unbound") assembly.service.unbind("src", 1);
          if (variant === "rejectBinding") {
            assembly.service.getBinding = (() => Promise.reject(new Error("controlled"))) as unknown as typeof assembly.service.getBinding;
          }
          if (variant === "asyncBinding") {
            assembly.service.getBinding = (() => Promise.resolve(originalGetBinding("src"))) as unknown as typeof assembly.service.getBinding;
          }
          if (variant === "empty-bound") {
            assembly.service.getBinding = (() => ({
              ...originalGetBinding("src")!,
              generation: 0,
            })) as unknown as typeof assembly.service.getBinding;
          }
          if (variant === "recovered") {
            mode = "failure";
            expect((await pre()).kind).toBe("reject");
            mode = "normal";
          }
          const read = assembly.runtime.resolveSendBinding("host-a");
          const result = await pre();
          let next = 0;
          if (variant !== "recovered") {
            const request = Object.freeze({
              provider: "mock",
              model: "mock",
              messages: Object.freeze([msg]),
              toolHistory: { tools: [], updates: [] },
              sessionId: "host-a",
              signal: controller.signal,
            });
            for await (const _chunk of hooks.get("llm/stream")!(request, () => {
              next += 1;
              return [];
            })) {
              /* consume */
            }
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
          const native = variant === "empty" || variant === "unbound";
          const expectedRead = variant === "recovered"
            ? { sessionUid: "src", generation: 1, mode: "direct" }
            : native
              ? null
              : { unavailable: true };
          expect(read, variant).toEqual(expectedRead);
          expect(result.kind, variant).toBe(native || variant === "recovered" ? "enter" : "reject");
          expect(next, variant).toBe(native ? 1 : 0);
          expect(fixture.sends(), variant).toBe(0);
          expect(unhandled - before, variant).toBe(0);
        } finally {
          await assembly.dispose();
          db.close();
        }
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("宿主 getSessionByUid 异步拒绝/兑现均就地消费：拒绝发送、零未处理异常并保持撤销", async () => {
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    const session = {
      sessionUid: "src",
      host: "dsh",
      sessionId: "host-a",
      status: "idle",
      cwd: process.cwd(),
    };
    const ok = (data: unknown) => ({ ok: true, data, effects: [] });
    try {
      for (const asyncMode of ["reject", "resolve"] as const) {
        let unusable = false;
        const fixture = await makeResolutionAssembly({
          getSessionByHostId: () => ok(session),
          getSessionByUid: (sessionUid) => {
            if (unusable) {
              return asyncMode === "reject"
                ? Promise.reject(new Error("controlled"))
                : Promise.resolve(ok(session));
            }
            return ok(sessionUid === "src" ? session : null);
          },
        });
        const { assembly, db } = fixture;
        try {
          unusable = true;
          const blocked = await assembly.service.sendTurn({
            sessionUid: "src", requestId: `uid-async-${asyncMode}`, expectedGeneration: 1, text: "不得发送",
          });
          expect(blocked, asyncMode).toMatchObject({ status: "rejected", reason: "REVOKED" });
          expect(fixture.sends(), asyncMode).toBe(0);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(assembly.service.getBinding("src")?.status, asyncMode).toBe("revoked");
        } finally {
          await assembly.dispose();
          db.close();
        }
      }
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("宿主 getSessionByHostId 缺 data(undefined) 为 unavailable 拒发且不清直传证据；显式 data:null 才原生", async () => {
    let mappingMode: "normal" | "missing-data" | "null-data" = "normal";
    const session = {
      sessionUid: "src",
      host: "dsh",
      sessionId: "host-a",
      status: "idle",
      cwd: process.cwd(),
    };
    const ok = (data: unknown) => ({ ok: true, data, effects: [] });
    const fixture = await makeResolutionAssembly({
      forRuntimeSend: true,
      getSessionByHostId: (hostSessionId) => {
        if (hostSessionId !== "host-a") return ok(null);
        if (mappingMode === "missing-data") return { ok: true, effects: [] };
        if (mappingMode === "null-data") return ok(null);
        return ok(session);
      },
      getSessionByUid: () => ok(session),
    });
    const { assembly, hooks, db } = fixture;
    try {
      const agent = { id: "host-a", session: { id: "host-a" } };
      const makeSignal = () => new AbortController();
      let messageSeq = 0;
      const makeMessage = () => {
        messageSeq += 1;
        return {
          id: `undef-host-${messageSeq}`,
          role: "user",
          content: [{ type: "text", text: `原文-${messageSeq}` }],
          source: { kind: "user" },
        };
      };
      const pre = (message: ReturnType<typeof makeMessage>, signal: AbortSignal) =>
        hooks.get("agent/pre-step")!({
          agent,
          messages: [message],
          turn: 1,
          step: 1,
          signal,
        }, async () => ({ kind: "enter", messages: [message] }));
      const stream = async (message: ReturnType<typeof makeMessage>, signal: AbortSignal) => {
        let next = 0;
        const chunks: unknown[] = [];
        const request = Object.freeze({
          provider: "mock",
          model: "mock",
          messages: Object.freeze([message]),
          toolHistory: { tools: [], updates: [] },
          sessionId: "host-a",
          signal,
        });
        for await (const chunk of hooks.get("llm/stream")!(request, () => {
          next += 1;
          return (async function* () {
            yield { type: "finish", reason: { kind: "stop" } };
          })();
        })) {
          chunks.push(chunk);
        }
        return { next, chunks };
      };
      const idle = () => hooks.get("agent/status")!({ status: "idle", agent });

      const signal = makeSignal().signal;
      const first = makeMessage();
      expect((await pre(first, signal)).kind).toBe("enter");
      idle();

      // Missing data on a successful wrapper is unavailable: refuse and keep known direct evidence.
      mappingMode = "missing-data";
      expect(assembly.runtime.resolveSendBinding("host-a")).toEqual({ unavailable: true });
      const blockedMessage = makeMessage();
      expect((await pre(blockedMessage, signal)).kind).toBe("reject");
      const blocked = await stream(blockedMessage, signal);
      expect(blocked.next).toBe(0);
      expect(blocked.chunks).toEqual([
        { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_RESOLVE_FAILED" }) } },
      ]);
      expect(fixture.sends()).toBe(0);

      // Normal direct mapping recovers and still completes once without native inference.
      mappingMode = "normal";
      const directMessage = makeMessage();
      expect((await pre(directMessage, signal)).kind).toBe("enter");
      const direct = await stream(directMessage, signal);
      expect(direct.next).toBe(0);
      const directText = direct.chunks
        .filter((chunk: any) => chunk?.type === "text-delta")
        .map((chunk: any) => chunk.text)
        .join("");
      expect(directText).toBe("fixture");
      expect(fixture.sends()).toBe(1);

      // Only an explicit null mapping is a confirmed absence and allows ordinary native handling.
      mappingMode = "null-data";
      expect(assembly.runtime.resolveSendBinding("host-a")).toBeNull();
      const nativeMessage = makeMessage();
      expect((await pre(nativeMessage, signal)).kind).toBe("enter");
      const native = await stream(nativeMessage, signal);
      expect(native.next).toBe(1);
      expect(native.chunks).toEqual([{ type: "finish", reason: { kind: "stop" } }]);
      expect(fixture.sends()).toBe(1);
    } finally {
      await assembly.dispose();
      db.close();
    }
  });

  it("宿主 getSessionByUid 缺 data(undefined) 与显式 null 对照：均保守拒绝发送并保持撤销、零未处理异常", async () => {
    let unhandled = 0;
    const onUnhandled = (): void => {
      unhandled += 1;
    };
    process.on("unhandledRejection", onUnhandled);
    const session = {
      sessionUid: "src",
      host: "dsh",
      sessionId: "host-a",
      status: "idle",
      cwd: process.cwd(),
    };
    const ok = (data: unknown) => ({ ok: true, data, effects: [] });
    try {
      for (const uidMode of ["missing-data", "null-data"] as const) {
        let malformed = false;
        const fixture = await makeResolutionAssembly({
          getSessionByHostId: () => ok(session),
          getSessionByUid: (sessionUid) => {
            if (malformed) return uidMode === "missing-data" ? { ok: true, effects: [] } : ok(null);
            return ok(sessionUid === "src" ? session : null);
          },
        });
        const { assembly, db } = fixture;
        try {
          malformed = true;
          // The awaitable host-session port distinguishes malformed/unavailable from
          // confirmed absence: undefined -> UNAVAILABLE, explicit null -> INVALID_INPUT.
          await expect(assembly.runtime.handle.bind({
            sessionUid: "src", expectedGeneration: null, mode: "self",
          } as never)).rejects.toMatchObject({
            code: uidMode === "missing-data" ? "UNAVAILABLE" : "INVALID_INPUT",
          });
          const blocked = await assembly.service.sendTurn({
            sessionUid: "src", requestId: `uid-${uidMode}`, expectedGeneration: 1, text: "不得发送",
          });
          expect(blocked, uidMode).toMatchObject({ status: "rejected", reason: "REVOKED" });
          expect(fixture.sends(), uidMode).toBe(0);
          expect(assembly.service.getBinding("src")?.status, uidMode).toBe("revoked");
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          await assembly.dispose();
          db.close();
        }
      }
      expect(unhandled).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("宿主总装冷启动 fail-closed：映射/绑定不可读禁止回落本机（不依赖 lastDirect 预热）", () => {
  const COLD_REPLY = "冷启动恢复远端合成回复";
  const coldCapabilities = {
    tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
    create: true,
    resume: true,
    context: true,
    observe: true,
  } as const;
  const coldScope: LinkScope = {
    deviceId: "local",
    app: "dsh",
    workspace: process.cwd(),
    profileId: "fixture-domain",
  };
  const coldSession = {
    sessionUid: "src",
    host: "dsh",
    sessionId: "host-a",
    status: "idle",
    cwd: process.cwd(),
  };
  type ColdMappingMode =
    | "normal" | "null-data" | "missing-data" | "undefined-data" | "undefined-result"
    | "throw" | "reject" | "resolve" | "malformed" | "ok-false"
    | "wrong-host" | "wrong-session" | "empty-uid" | "closed" | "lost" | "getter-throws";
  type ColdBindingMode =
    | "normal" | "undefined" | "throw" | "reject" | "resolve"
    | "malformed" | "wrong-uid" | "zero-generation" | "invalid-mode" | "null" | "self" | "command";
  interface ColdCounters {
    sends: number;
    creates: number;
    closes: number;
    factoryCalls: number;
    mirrorCalls: number;
  }
  interface ColdState {
    mapping: ColdMappingMode;
    binding: ColdBindingMode;
  }

  function makeColdDriver(counters: ColdCounters): LinkDriver {
    return {
      scope: coldScope,
      capabilities: coldCapabilities as unknown as LinkCapabilities,
      async list() {
        return { targets: [], complete: true };
      },
      async inspect(nativeId: string) {
        return { status: "ready", target: { ...coldScope, nativeId, title: "fixture" } };
      },
      async create() {
        counters.creates += 1;
        return { ...coldScope, nativeId: "created", title: "created" };
      },
      async send() {
        counters.sends += 1;
        return { status: "completed", reply: COLD_REPLY, eventId: "cold-fixture-event" };
      },
      async close() {
        counters.closes += 1;
      },
    };
  }

  async function seedColdDirectBinding(): Promise<SqlDatabase> {
    const db = openSqlite(":memory:");
    expect(ensureMigrations(db, "control").version).toBe(83);
    const host = createFakeHostContext();
    const counters: ColdCounters = { sends: 0, creates: 0, closes: 0, factoryCalls: 0, mirrorCalls: 0 };
    const driver = makeColdDriver(counters);
    const assembly = createAgentLinkHostAssembly({
      controlDb: db,
      ctx: host.ctx,
      engine: makeEngine([sessionView("src", "host-a", process.cwd())]),
      getSessionController: () => null,
      remoteBridges: [],
      bridgeToken: "",
      drivers: { discoverMetadata: async () => [], createDshDriver: () => driver },
    });
    try {
      assembly.service.registerDriver(driver);
      await assembly.service.bindExisting({
        ...coldScope,
        mode: "direct",
        tier: "sidebar",
        nativeId: "target",
        sessionUid: "src",
        keepContext: true,
      });
      expect(assembly.service.getBinding("src")).toMatchObject({
        sessionUid: "src",
        generation: 1,
        mode: "direct",
        status: "ready",
        nativeId: "target",
      });
    } finally {
      await assembly.dispose();
    }
    expect(counters.sends).toBe(0);
    return db;
  }

  function createColdAssembly(db: SqlDatabase, state: ColdState, withCommandServices = false) {
    const host = createFakeHostContext(withCommandServices);
    const counters: ColdCounters = { sends: 0, creates: 0, closes: 0, factoryCalls: 0, mirrorCalls: 0 };
    const ok = (data: unknown) => ({ ok: true, data, effects: [] });
    const engine = {
      getSessionByUid(sessionUid: string) {
        return ok(sessionUid === "src" ? coldSession : null);
      },
      getSessionByHostId(_host: string, hostSessionId: string) {
        if (hostSessionId !== "host-a") return ok(null);
        switch (state.mapping) {
          case "normal":
            return ok(coldSession);
          case "null-data":
            return ok(null);
          case "missing-data":
            return { ok: true, effects: [] };
          case "undefined-data":
            return ok(undefined);
          case "undefined-result":
            return undefined;
          case "throw":
            throw new Error("controlled mapping throw");
          case "reject":
            return Promise.reject(new Error("controlled mapping reject"));
          case "resolve":
            return Promise.resolve(ok(coldSession));
          case "malformed":
            return ok("not-a-session");
          case "ok-false":
            return { ok: false, effects: [] };
          case "wrong-host":
            return ok({ ...coldSession, host: "other" });
          case "wrong-session":
            return ok({ ...coldSession, sessionId: "other" });
          case "empty-uid":
            return ok({ ...coldSession, sessionUid: "" });
          case "closed":
            return ok({ ...coldSession, status: "closed" });
          case "lost":
            return ok({ ...coldSession, status: "lost" });
          case "getter-throws":
            return Object.defineProperty({ ok: true, effects: [] }, "data", {
              enumerable: true,
              get() {
                throw new Error("controlled data getter throw");
              },
            });
        }
      },
      listRuntimeNodes() {
        return { ok: true, data: [], effects: [] };
      },
    } as unknown as AgentLinkHostEngine;
    const mirror = createAgentLinkMirror(db);
    const originalMirrorRecord = mirror.recordMirroredAssistant.bind(mirror);
    mirror.recordMirroredAssistant = (input) => {
      counters.mirrorCalls += 1;
      return originalMirrorRecord(input);
    };
    const assembly = createAgentLinkHostAssembly({
      controlDb: db,
      ctx: host.ctx,
      engine,
      mirror,
      getSessionController: () => null,
      remoteBridges: [],
      bridgeToken: "",
      drivers: {
        discoverMetadata: async () => [],
        createDshDriver: () => {
          counters.factoryCalls += 1;
          return makeColdDriver(counters);
        },
      },
    });
    const originalGetBinding = assembly.service.getBinding.bind(assembly.service);
    const persistedBinding = originalGetBinding("src");
    const bindingMode = state.binding;
    let bindingOverridden = false;
    if (bindingMode !== "normal") {
      expect(persistedBinding).not.toBeNull();
      bindingOverridden = true;
      assembly.service.getBinding = ((sessionUid: string) => {
        if (sessionUid !== "src") return originalGetBinding(sessionUid);
        switch (bindingMode) {
          case "undefined":
            return undefined as never;
          case "throw":
            throw new Error("controlled binding throw");
          case "reject":
            return Promise.reject(new Error("controlled binding reject")) as never;
          case "resolve":
            return Promise.resolve(persistedBinding) as never;
          case "malformed":
            return {} as never;
          case "wrong-uid":
            return { ...persistedBinding!, sessionUid: "other" } as never;
          case "zero-generation":
            return { ...persistedBinding!, generation: 0 } as never;
          case "invalid-mode":
            return { ...persistedBinding!, mode: "mystery" } as never;
          case "null":
            return null as never;
          case "self":
            return { ...persistedBinding!, mode: "self" } as never;
          case "command":
            return { ...persistedBinding!, mode: "command" } as never;
        }
      }) as unknown as typeof assembly.service.getBinding;
    }
    const restore = (): void => {
      if (!bindingOverridden) return;
      assembly.service.getBinding = originalGetBinding;
      bindingOverridden = false;
    };
    return { host, counters, assembly, restore };
  }

  function messageFor(id: string, text: string) {
    return {
      id,
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    };
  }

  function relayHandlers(host: FakeHostContext) {
    return {
      preStep: host.handlers.get("agent/pre-step")![0].listener as (...args: any[]) => any,
      llmStream: host.handlers.get("llm/stream")![0].listener as (...args: any[]) => any,
    };
  }

  function runPre(host: FakeHostContext, message: ReturnType<typeof messageFor>, signal: AbortSignal) {
    return relayHandlers(host).preStep({
      agent: { id: "host-a", session: { id: "host-a" } },
      messages: [message],
      turn: 1,
      step: 1,
      signal,
    }, async () => ({ kind: "enter", messages: [message] }));
  }

  async function runMainStream(host: FakeHostContext, message: ReturnType<typeof messageFor>, signal: AbortSignal) {
    const { llmStream } = relayHandlers(host);
    let nativeNext = 0;
    const chunks: any[] = [];
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([message]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "host-a",
      signal,
    });
    for await (const chunk of llmStream(request, () => {
      nativeNext += 1;
      return (async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    })) chunks.push(chunk);
    return { nativeNext, chunks };
  }

  function openMainStream(host: FakeHostContext, message: ReturnType<typeof messageFor>, signal: AbortSignal) {
    const { llmStream } = relayHandlers(host);
    let nativeNext = 0;
    const request = Object.freeze({
      provider: "mock",
      model: "mock",
      messages: Object.freeze([message]),
      toolHistory: { tools: [], updates: [] },
      sessionId: "host-a",
      signal,
    });
    const iterable = llmStream(request, () => {
      nativeNext += 1;
      return (async function* () {
        yield { type: "finish", reason: { kind: "stop" } };
      })();
    }) as AsyncIterable<unknown>;
    return { iterable, nativeNext: () => nativeNext };
  }

  function textOf(chunks: any[]): string {
    return chunks
      .filter((chunk: any) => chunk?.type === "text-delta")
      .map((chunk: any) => chunk.text)
      .join("");
  }

  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

  it("真实 v83 内存库持久 direct G1 后销毁旧装配重建、首次请求不预热：映射/绑定 22 组不可读状态 pre-step 拒绝、跳过 pre-step 的冻结主流禁 next，零发送/镜像/文本/重建/未处理异常；恢复正常直传恰一次", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const db = await seedColdDirectBinding();
      try {
        const mappingFailures = [
          "missing-data", "undefined-data", "undefined-result", "throw", "reject", "resolve",
          "malformed", "ok-false", "wrong-host", "wrong-session", "empty-uid", "closed", "lost", "getter-throws",
        ] as const satisfies readonly ColdMappingMode[];
        const bindingFailures = [
          "undefined", "throw", "reject", "resolve", "malformed", "wrong-uid", "zero-generation", "invalid-mode",
        ] as const satisfies readonly ColdBindingMode[];
        const variants: Array<{ name: string; mapping: ColdMappingMode; binding: ColdBindingMode }> = [
          ...mappingFailures.map((mapping) => ({ name: `mapping:${mapping}`, mapping, binding: "normal" as const })),
          ...bindingFailures.map((binding) => ({ name: `binding:${binding}`, mapping: "normal" as const, binding })),
        ];
        expect(variants).toHaveLength(22);
        for (const variant of variants) {
          const before = unhandled.length;
          const state: ColdState = { mapping: variant.mapping, binding: variant.binding };
          // Each iteration builds a brand-new assembly over the same persisted v83 binding;
          // no pre-step/idle/direct resolution has warmed it before its first request.
          const f = createColdAssembly(db, state);
          try {
            expect(await f.assembly.runtime.resolveSendBinding("host-a"), variant.name).toEqual({ unavailable: true });
            // 1) Skip pre-step and go straight to a frozen host-loop main stream.
            const skipped = await runMainStream(f.host, messageFor(`cold-skip-${variant.name}`, `跳过 ${variant.name}`), new AbortController().signal);
            expect(skipped.nativeNext, variant.name).toBe(0);
            expect(skipped.chunks, variant.name).toEqual([
              { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_RESOLVE_FAILED" }) } },
            ]);
            expect(
              skipped.chunks.some((chunk: any) => chunk?.type === "text-delta" || chunk?.type === "block-start" || chunk?.type === "block-end"),
              variant.name,
            ).toBe(false);
            expect(JSON.stringify(skipped.chunks), variant.name).not.toContain(COLD_REPLY);
            // 2) Ordinary pre-step entry is also refused before any capture/arming.
            expect(
              await runPre(f.host, messageFor(`cold-pre-${variant.name}`, `预拒绝 ${variant.name}`), new AbortController().signal),
              variant.name,
            ).toEqual({ kind: "reject" });
            expect(f.counters, variant.name).toEqual({ sends: 0, creates: 0, closes: 0, factoryCalls: 0, mirrorCalls: 0 });
            expect(f.host.listenerCount("session/disposed"), variant.name).toBe(0);
            await flush();
            expect(unhandled.length - before, variant.name).toBe(0);
            // 3) Readable again: exactly one direct send/mirror/reply, zero native next.
            state.mapping = "normal";
            f.restore();
            const recoverSignal = new AbortController().signal;
            const recoverMessage = messageFor(`cold-recover-${variant.name}`, `恢复 ${variant.name}`);
            expect(await runPre(f.host, recoverMessage, recoverSignal), variant.name).toEqual({
              kind: "enter", messages: [recoverMessage],
            });
            const recovered = await runMainStream(f.host, recoverMessage, recoverSignal);
            expect(recovered.nativeNext, variant.name).toBe(0);
            expect(f.counters.sends, variant.name).toBe(1);
            expect(f.counters.mirrorCalls, variant.name).toBe(1);
            expect(f.counters.factoryCalls, variant.name).toBe(1);
            expect(f.counters.creates, variant.name).toBe(0);
            expect(f.host.listenerCount("session/disposed"), variant.name).toBe(1);
            expect(textOf(recovered.chunks), variant.name).toBe(COLD_REPLY);
            expect(recovered.chunks.at(-1), variant.name).toEqual({ type: "finish", reason: { kind: "stop" } });
            await flush();
            expect(unhandled.length - before, variant.name).toBe(0);
          } finally {
            await f.assembly.dispose();
          }
        }
        expect(
          db.prepare("SELECT generation, mode FROM sf_agent_link_bindings WHERE session_uid = 'src'").get(),
        ).toMatchObject({ generation: 1, mode: "direct" });
      } finally {
        db.close();
      }
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("仅真实当场显式 null 无映射/无绑定与已确定 command/self 保留普通原生处理；辅助非主请求不误伤", async () => {
    const zeroCounters: ColdCounters = { sends: 0, creates: 0, closes: 0, factoryCalls: 0, mirrorCalls: 0 };
    const assertNative = async (f: ReturnType<typeof createColdAssembly>, id: string) => {
      const signal = new AbortController().signal;
      const message = messageFor(`native-${id}`, `普通 ${id}`);
      expect(await runPre(f.host, message, signal), id).toEqual({ kind: "enter", messages: [message] });
      const streamed = await runMainStream(f.host, message, signal);
      expect(streamed.nativeNext, id).toBe(1);
      expect(streamed.chunks, id).toEqual([{ type: "finish", reason: { kind: "stop" } }]);
      expect(f.counters, id).toEqual(zeroCounters);
    };
    // Real explicit null mapping and real unbind (no binding row) keep ordinary native handling.
    for (const variant of ["null-mapping", "unbound"] as const) {
      const db = await seedColdDirectBinding();
      const f = createColdAssembly(db, { mapping: variant === "null-mapping" ? "null-data" : "normal", binding: "normal" });
      try {
        if (variant === "unbound") expect(await f.assembly.service.unbind("src", 1), variant).toBe(true);
        expect(f.assembly.runtime.resolveSendBinding("host-a"), variant).toBeNull();
        await assertNative(f, variant);
        expect(f.host.listenerCount("session/disposed"), variant).toBe(0);
      } finally {
        await f.assembly.dispose();
        db.close();
      }
    }
    // Confirmed command/self bindings stay native here (command mode belongs to the command tool).
    for (const mode of ["command", "self"] as const) {
      const db = await seedColdDirectBinding();
      const f = createColdAssembly(db, { mapping: "normal", binding: mode });
      try {
        expect(f.assembly.runtime.resolveSendBinding("host-a"), mode).toEqual(
          mode === "command" ? { sessionUid: "src", generation: 1, mode: "command" } : null,
        );
        await assertNative(f, mode);
      } finally {
        await f.assembly.dispose();
        db.close();
      }
    }
    // Auxiliary compaction-like / unmarked requests bypass relay resolution and stay native even
    // while the mapping is cold-unreadable; the main request on the same session still rejects.
    const db = await seedColdDirectBinding();
    const f = createColdAssembly(db, { mapping: "throw", binding: "normal" });
    try {
      const { preStep, llmStream } = relayHandlers(f.host);
      const signal = new AbortController().signal;
      const auxNext = vi.fn(() => "native-aux");
      const auxRequest = Object.freeze({
        provider: "mock",
        model: "mock",
        messages: Object.freeze([messageFor("aux-compaction", "辅助摘要")]),
        toolHistory: { tools: [], updates: [] },
        sessionId: "host-a",
        signal,
        purpose: "compaction",
      });
      expect(llmStream(auxRequest, auxNext)).toBe("native-aux");
      expect(auxNext).toHaveBeenCalledTimes(1);
      const unmarkedNext = vi.fn(() => "native-unmarked");
      expect(llmStream({
        provider: "mock",
        model: "mock",
        messages: [messageFor("unmarked", "未标记")],
        toolHistory: { tools: [], updates: [] },
        sessionId: "host-a",
        signal,
      }, unmarkedNext)).toBe("native-unmarked");
      expect(unmarkedNext).toHaveBeenCalledTimes(1);
      const mainMessage = messageFor("aux-main", "主流");
      expect(await preStep({
        agent: { id: "host-a", session: { id: "host-a" } },
        messages: [mainMessage],
        turn: 1,
        step: 1,
        signal,
      }, async () => ({ kind: "enter", messages: [mainMessage] }))).toEqual({ kind: "reject" });
      expect(f.counters.sends).toBe(0);
      expect(f.counters.mirrorCalls).toBe(0);
    } finally {
      await f.assembly.dispose();
      db.close();
    }
  });

  it("真实 v83 内存库：同代身份隔离后，直传流在各等待点复核可交付资格且不回落本机；隔离后路由仍为 direct", async () => {
    const timings = ["after-pre-step", "after-block-start", "after-text-delta", "after-block-end"] as const;
    for (const timing of timings) {
      const db = await seedColdDirectBinding();
      const f = createColdAssembly(db, { mapping: "normal", binding: "normal" });
      try {
        const signal = new AbortController().signal;
        const message = messageFor(`quarantine-${timing}`, `隔离 ${timing}`);
        expect(await runPre(f.host, message, signal), timing).toEqual({ kind: "enter", messages: [message] });
        let isolated = false;
        const isolate = (): void => {
          if (isolated) return;
          isolated = true;
          expect(
            f.assembly.service.quarantineIdentity("src", 1, "IDENTITY_CHANGED"),
            timing,
          ).not.toBeNull();
          // Route classification is preserved as direct; only deliverability went away.
          const routed = f.assembly.runtime.resolveSendBinding("host-a") as unknown as Record<string, unknown>;
          expect(routed, timing).toMatchObject({ sessionUid: "src", generation: 1, mode: "direct" });
          expect(routed.unavailable, timing).toBeUndefined();
        };
        if (timing === "after-pre-step") isolate();
        const targetType = timing === "after-block-start" ? "block-start"
          : timing === "after-text-delta" ? "text-delta"
            : timing === "after-block-end" ? "block-end" : null;
        const opened = openMainStream(f.host, message, signal);
        const chunks: any[] = [];
        const iterator = opened.iterable[Symbol.asyncIterator]();
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) break;
          chunks.push(next.value);
          if (!isolated && targetType !== null && (next.value as any)?.type === targetType) isolate();
        }
        expect(isolated, timing).toBe(true);
        expect(opened.nativeNext(), timing).toBe(0);
        expect(f.counters.sends, timing).toBe(timing === "after-pre-step" ? 0 : 1);
        expect(f.counters.creates, timing).toBe(0);
        expect(chunks.at(-1), timing).toEqual({
          type: "finish",
          reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_BINDING_CHANGED" }) },
        });
        expect(chunks.some((chunk) => chunk?.type === "finish" && chunk.reason?.kind === "stop"), timing).toBe(false);
        const delivered = chunks.filter((chunk) => chunk?.type !== "finish");
        if (timing === "after-pre-step") {
          expect(delivered, timing).toHaveLength(0);
          expect(f.counters.mirrorCalls, timing).toBe(0);
        } else if (timing === "after-block-start") {
          expect(delivered.map((chunk) => chunk?.type), timing).toEqual(["block-start"]);
          expect(f.counters.mirrorCalls, timing).toBe(0);
        } else if (timing === "after-text-delta") {
          expect(delivered.map((chunk) => chunk?.type), timing).toEqual(["block-start", "text-delta"]);
          expect(chunks.some((chunk) => chunk?.type === "block-end"), timing).toBe(false);
          expect(f.counters.mirrorCalls, timing).toBe(1);
        } else {
          expect(delivered.map((chunk) => chunk?.type), timing).toEqual(["block-start", "text-delta", "block-end"]);
          expect(f.counters.mirrorCalls, timing).toBe(1);
        }
        if (timing !== "after-text-delta" && timing !== "after-block-end") {
          expect(JSON.stringify(chunks), timing).not.toContain(COLD_REPLY);
        }
        // The public quarantine action really retired this lifecycle and scrubbed retained/old content.
        expect(f.assembly.service.getBinding("src"), timing).toMatchObject({
          status: "mismatch", generation: 1, keepContext: false,
        });
        expect(f.assembly.service.getBindingIdentity("src"), timing).toMatchObject({ broken: true });
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns WHERE session_uid = 'src'").get(),
          timing,
        ).toMatchObject({ n: 0 });
        const receipts = db.prepare(
          "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE session_uid = 'src'",
        ).all() as Array<{ resultJson?: string }>;
        if (timing !== "after-pre-step") expect(receipts.length, timing).toBeGreaterThan(0);
        expect(
          receipts.some((row) => String(row.resultJson ?? "").includes(COLD_REPLY)),
          timing,
        ).toBe(false);
      } finally {
        await f.assembly.dispose();
        db.close();
      }
    }
  });

  it("真实 v83 内存库：仅 session/disposed 或 agent/disposed 使旧捕获自身失效，旧流无正文/block-end/stop/镜像，后续新请求正常", async () => {
    for (const event of ["session/disposed", "agent/disposed"] as const) {
      const db = await seedColdDirectBinding();
      const f = createColdAssembly(db, { mapping: "normal", binding: "normal" });
      try {
        const signal = new AbortController().signal;
        const message = messageFor(`disposed-${event}`, `销毁 ${event}`);
        expect(await runPre(f.host, message, signal), event).toEqual({ kind: "enter", messages: [message] });
        const opened = openMainStream(f.host, message, signal);
        const chunks: any[] = [];
        const iterator = opened.iterable[Symbol.asyncIterator]();
        let disposed = false;
        for (;;) {
          const next = await iterator.next();
          if (next.done === true) break;
          chunks.push(next.value);
          if (!disposed && (next.value as any)?.type === "block-start") {
            disposed = true;
            const payload = event === "session/disposed"
              ? { id: "host-a" }
              : { agent: { id: "host-a", session: { id: "host-a" } } };
            f.host.emit(event, payload);
          }
        }
        expect(disposed, event).toBe(true);
        expect(signal.aborted, event).toBe(false);
        expect(f.assembly.service.getBinding("src"), event).toMatchObject({
          sessionUid: "src", generation: 1, mode: "direct", status: "ready",
        });
        expect(f.assembly.runtime.resolveSendBinding("host-a"), event).toEqual({
          sessionUid: "src", generation: 1, mode: "direct",
        });
        expect(opened.nativeNext(), event).toBe(0);
        expect(f.counters.sends, event).toBe(1);
        expect(f.counters.mirrorCalls, event).toBe(0);
        expect(chunks, event).toEqual([
          { type: "block-start", index: 0, blockType: "text" },
          { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_DISPOSED" }) } },
        ]);
        expect(JSON.stringify(chunks), event).not.toContain(COLD_REPLY);
        // A later new request on the same live binding is not affected by the old capture.
        const nextSignal = new AbortController().signal;
        const nextMessage = messageFor(`disposed-next-${event}`, `后续 ${event}`);
        expect(await runPre(f.host, nextMessage, nextSignal), event).toEqual({
          kind: "enter", messages: [nextMessage],
        });
        const second = await runMainStream(f.host, nextMessage, nextSignal);
        expect(second.nativeNext, event).toBe(0);
        expect(f.counters.sends, event).toBe(2);
        expect(f.counters.mirrorCalls, event).toBe(1);
        expect(textOf(second.chunks), event).toBe(COLD_REPLY);
        expect(second.chunks.at(-1), event).toEqual({ type: "finish", reason: { kind: "stop" } });
      } finally {
        await f.assembly.dispose();
        db.close();
      }
    }
  });

  it("冷启动错误路径不急切注册 session/disposed 钩子；正常直传首次注册一次；卸载后全部监听归零且 direct/command/外部接口保持", async () => {
    const db = await seedColdDirectBinding();
    const state: ColdState = { mapping: "throw", binding: "normal" };
    const f = createColdAssembly(db, state, true);
    try {
      expect(f.assembly.directReady()).toBe(true);
      expect(f.assembly.commandReady()).toBe(true);
      expect(f.assembly.relayCleanup.ready).toBe(true);
      expect(f.host.listenerCount("session/disposed")).toBe(0);
      expect(f.host.listenerCount("agent/pre-step")).toBeGreaterThanOrEqual(1);
      expect(f.host.listenerCount("llm/stream")).toBeGreaterThanOrEqual(1);
      expect(f.host.listenerCount("agent/status")).toBe(1);
      expect(f.host.listenerCount("agent/disposed")).toBe(1);
      expect(f.assembly.agentLinkForward.resolve("src")).toMatchObject({
        app: "dsh", mode: "direct", generation: 1, deviceId: "local",
      });
      const signal = new AbortController().signal;
      expect(await runPre(f.host, messageFor("lifecycle-blocked", "阻塞"), signal)).toEqual({ kind: "reject" });
      const blocked = await runMainStream(f.host, messageFor("lifecycle-skip", "跳过"), signal);
      expect(blocked.nativeNext).toBe(0);
      expect(f.host.listenerCount("session/disposed")).toBe(0);
      // First genuine direct state registers the cleanup hook lazily, exactly once.
      state.mapping = "normal";
      const recoveryMessage = messageFor("lifecycle-recover", "恢复");
      expect(await runPre(f.host, recoveryMessage, signal)).toEqual({ kind: "enter", messages: [recoveryMessage] });
      expect(f.host.listenerCount("session/disposed")).toBe(1);
      expect(f.assembly.runtime.resolveSendBinding("host-a")).toEqual({
        sessionUid: "src", generation: 1, mode: "direct",
      });
      expect(f.host.listenerCount("session/disposed")).toBe(1);
      expect(f.assembly.commandReady()).toBe(true);
      expect(f.assembly.directReady()).toBe(true);
    } finally {
      await f.assembly.dispose();
    }
    for (const event of ["agent/pre-step", "llm/stream", "agent/status", "agent/disposed", "session/disposed"]) {
      expect(f.host.listenerCount(event), event).toBe(0);
    }
    expect(f.assembly.relayCleanup.ready).toBe(false);
    expect(f.assembly.commandHandle.ready).toBe(false);
    expect(f.assembly.commandHandle.disposed).toBe(true);
    db.close();
  });
});
