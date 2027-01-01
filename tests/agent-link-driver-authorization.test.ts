/**
 * Driver-delivery authorization fence tests.
 *
 * Real `createAgentLinkHostAssembly` + real `createDshLinkDriver` over a v83 in-memory
 * control database. Host session controllers, events, sessions and `agent/pre-step`
 * invocations are synthetic only. No real app, account, network, credential or session.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  LinkBinding,
  LinkCapabilities,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { AgentLinkService } from "../src/app/orchestration/agent-link-service.ts";
import { createAgentLinkMirror } from "../src/app/adapters/agent-link-mirror.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import {
  createDshLinkDriver,
  dshLinkHostRequestId,
  type DshLinkDriverOptions,
  type DshLinkEventLike,
  type DshLinkPreStepHandler,
  type DshLinkPreStepPayload,
  type DshLinkSessionControllerLike,
  type DshLinkSessionSummaryLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";

const TS = "2026-12-29T00:00:00.000Z";
const NOTE_A_BODY = "备注甲机密原文";
const NOTE_B_BODY = "备注乙机密原文";
const NOTE_A_EDITED_BODY = "备注甲机密新文";
const NOTE_A_TEXT = `备注甲：${NOTE_A_BODY}`;
const NOTE_B_TEXT = `备注乙：${NOTE_B_BODY}`;
const NOTE_A_EDITED_TEXT = `备注甲：${NOTE_A_EDITED_BODY}`;

let root = "";
let workspace = "";

const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-driver-auth-"));
  mkdirSync(join(root, "ws"), { recursive: true });
  workspace = realpathSync(join(root, "ws"));
});

afterEach(async () => {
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-driver-auth-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ---------------------------------------------------------------------------------------- */
/* Shared synthetic fixtures                                                                 */
/* ---------------------------------------------------------------------------------------- */

function dshScope(): LinkScope {
  return { app: "dsh", deviceId: "local", profileId: "synthetic-profile", workspace };
}

function sessionView(sessionUid: string, hostSessionId: string, cwd: string, status: SessionView["status"] = "idle"): SessionView {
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

function makeEngine(sessions: readonly SessionView[]): AgentLinkHostEngine {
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
      return { ok: true as const, data: [], effects: [] };
    },
  };
}

type Listener = (...args: unknown[]) => unknown;

interface FakeHostContext {
  readonly ctx: HostContextLike;
  readonly handlers: Map<string, Array<{ listener: Listener; options?: unknown }>>;
  listenerCount(event: string): number;
}

function createFakeHostContext(): FakeHostContext {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const services = new Map<string, unknown>();
  services.set("tools", { include: () => () => {} });
  services.set("systemPrompt", { context: () => () => {} });
  services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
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
    get(name: string) {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  return {
    ctx,
    handlers,
    listenerCount: (event: string) => (handlers.get(event) ?? []).length,
  };
}

interface SyntheticMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly source: Record<string, unknown>;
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
  admitted: Set<string>;
}

interface PromptRequest {
  requestId: string;
  sessionId: string;
  mode: "queue" | "steer";
  content: readonly { readonly type: "text"; readonly text: string }[];
}

interface WorldHooks {
  onState?: (
    info: { call: number; sessionId: string; session: SyntheticSession | undefined },
    world: SyntheticWorld,
  ) => void | Promise<void>;
  onEvents?: (
    info: { call: number; sessionId: string; session: SyntheticSession | undefined },
    world: SyntheticWorld,
  ) => void | Promise<void>;
  onPrompt?: (request: PromptRequest, session: SyntheticSession, world: SyntheticWorld) => Promise<unknown>;
}

interface SyntheticWorld {
  readonly controller: DshLinkSessionControllerLike;
  readonly sessions: Map<string, SyntheticSession>;
  readonly promptCalls: PromptRequest[];
  readonly hooks: WorldHooks;
  preStep: DshLinkPreStepHandler | null;
  addSession(sessionId: string, title?: string): SyntheticSession;
  append(session: SyntheticSession, type: string, data: unknown, surface?: boolean): DshLinkEventLike;
  stateCalls(): number;
  eventsCalls(): number;
  messageFrom(request: PromptRequest, session: SyntheticSession): SyntheticMessage;
  runPromptDefault(request: PromptRequest, session: SyntheticSession): Promise<unknown>;
}

function createWorld(hooks: WorldHooks = {}): SyntheticWorld {
  const sessions = new Map<string, SyntheticSession>();
  const promptCalls: PromptRequest[] = [];
  let stateCalls = 0;
  let eventsCalls = 0;
  let messageSeq = 0;
  const nextId = (prefix: string): string => `${prefix}-${++messageSeq}`;

  const world: SyntheticWorld = {
    controller: null as unknown as DshLinkSessionControllerLike,
    sessions,
    promptCalls,
    hooks,
    preStep: null,
    addSession(sessionId: string, title = "合成目标会话"): SyntheticSession {
      const session: SyntheticSession = {
        sessionId,
        cwd: workspace,
        title,
        origin: "user",
        events: [],
        nextSeq: 1,
        turn: 0,
        running: false,
        queue: [],
        admitted: new Set<string>(),
      };
      sessions.set(sessionId, session);
      return session;
    },
    append(session: SyntheticSession, type: string, data: unknown, surface = false): DshLinkEventLike {
      const event: DshLinkEventLike = {
        type,
        seq: session.nextSeq++,
        time: 1_700_000_000_000 + session.nextSeq,
        data,
        ...(surface ? { surfaceOp: "append" } : {}),
      };
      session.events.push(event);
      return event;
    },
    stateCalls: () => stateCalls,
    eventsCalls: () => eventsCalls,
    messageFrom(request: PromptRequest, session: SyntheticSession): SyntheticMessage {
      void session;
      return {
        id: nextId("msg"),
        role: "user",
        content: request.content.map((part) => ({ type: "text" as const, text: part.text })),
        source: { kind: "user", rpcId: request.requestId },
      };
    },
    async runPromptDefault(request: PromptRequest, session: SyntheticSession): Promise<unknown> {
      if (session.admitted.has(request.requestId)) return { accepted: true };
      session.admitted.add(request.requestId);
      const text = request.content.map((part) => part.text).join("");
      const message = world.messageFrom(request, session);
      world.append(session, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] }, true);
      session.running = true;
      const turn = ++session.turn;
      world.append(session, "turn/start", { turn });
      let messages: unknown[] = [message];
      if (world.preStep) {
        const payload: DshLinkPreStepPayload = {
          agent: { id: session.sessionId },
          messages: [message],
          turn,
          step: 1,
        };
        const decision = await world.preStep(payload, async () => ({ kind: "enter", messages: [message] }));
        if (decision && decision.kind === "enter" && Array.isArray(decision.messages)) {
          messages = decision.messages as unknown[];
        }
      }
      for (const item of messages) world.append(session, "user/message", item, true);
      world.append(session, "assistant/message", {
        turn,
        step: 1,
        message: {
          id: nextId("amsg"),
          role: "assistant",
          content: [{ type: "text", text: `reply:${text}` }],
          source: { kind: "model" },
        },
      }, true);
      world.append(session, "step/end", { turn, step: 1 });
      world.append(session, "turn/end", { turn, reason: { kind: "completed" } });
      session.running = false;
      return { accepted: true };
    },
  };

  const controller: DshLinkSessionControllerLike = {
    async list(): Promise<{ items: readonly DshLinkSessionSummaryLike[] }> {
      return {
        items: [...sessions.values()].map((session) => ({
          sessionId: session.sessionId,
          updatedAt: session.nextSeq,
          running: session.running,
          blank: false,
          origin: session.origin,
          cwd: session.cwd,
          agentAvailable: true,
          formatStatus: "current",
          projections: { kind: "sequenced", asOfSeq: session.nextSeq, values: { title: session.title } },
        })),
      };
    },
    async create(): Promise<{ sessionId: string }> {
      throw new Error("synthetic controller create is not expected");
    },
    async rename(request: { sessionId: string; title: string }): Promise<{ title: string }> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      session.title = request.title;
      return { title: request.title };
    },
    async prompt(request: PromptRequest): Promise<unknown> {
      promptCalls.push(request);
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      if (world.hooks.onPrompt) return await world.hooks.onPrompt(request, session, world);
      return await world.runPromptDefault(request, session);
    },
    async state(request: { sessionId: string }): Promise<unknown> {
      stateCalls += 1;
      const session = sessions.get(request.sessionId);
      if (world.hooks.onState) await world.hooks.onState({ call: stateCalls, sessionId: request.sessionId, session }, world);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      return {
        cursor: session.nextSeq - 1,
        active: true,
        running: session.running,
        queue: [...session.queue],
        pendingInput: [],
      };
    },
    async events(request: Record<string, unknown>): Promise<unknown> {
      eventsCalls += 1;
      const address = request.address as { sessionId?: unknown } | undefined;
      const sessionId = typeof address?.sessionId === "string" ? address.sessionId : "";
      const session = sessions.get(sessionId);
      if (world.hooks.onEvents) await world.hooks.onEvents({ call: eventsCalls, sessionId, session }, world);
      if (!session) return { records: [], hasMore: false };
      const throughSeq = typeof request.throughSeq === "number" ? request.throughSeq : session.nextSeq - 1;
      const beforeSeq = typeof request.beforeSeq === "number" ? request.beforeSeq : undefined;
      const maxMessages = typeof request.maxMessages === "number" ? request.maxMessages : 50;
      const candidates = session.events.filter((event) => event.seq <= throughSeq
        && (beforeSeq === undefined || event.seq < beforeSeq));
      const hasMore = candidates.length > maxMessages;
      const pageEvents = hasMore ? candidates.slice(-maxMessages) : candidates;
      return {
        records: pageEvents.map((event) => ({ type: "event", event })),
        hasMore,
        cursor: throughSeq,
      };
    },
  };
  (world as { controller: DshLinkSessionControllerLike }).controller = controller;
  return world;
}

interface HarnessOptions {
  seedSessions?: Array<{ sessionId: string; title?: string }>;
  turnTimeoutMs?: number;
  pollIntervalMs?: number;
  onDriverSend?: (info: {
    input: Record<string, unknown>;
    authorizeDispatch: (() => boolean) | undefined;
  }) => void;
}

interface Harness {
  db: SqlDatabase;
  assembly: AgentLinkHostAssembly;
  world: SyntheticWorld;
  sessions: SessionView[];
  hostCtx: FakeHostContext;
  sends: Array<{ input: Record<string, unknown>; authorizeDispatch: (() => boolean) | undefined }>;
  created: Array<{ driver: LinkDriver; options: DshLinkDriverOptions }>;
  onDriverSend?: HarnessOptions["onDriverSend"];
}

interface ProbeResult {
  entries?: Array<{ app: string; scope: LinkScope | null }>;
}

function createHarness(options: HarnessOptions = {}): Harness {
  const db = openSqlite(":memory:");
  openDbs.push(db);
  expect(ensureMigrations(db, "control").version).toBe(83);
  const hostCtx = createFakeHostContext();
  const sessions: SessionView[] = [sessionView("sess-1", "host-1", workspace)];
  const engine = makeEngine(sessions);
  const world = createWorld();
  for (const seed of options.seedSessions ?? [{ sessionId: "native-A" }]) world.addSession(seed.sessionId, seed.title);
  const harness: Harness = {
    db,
    assembly: null as unknown as AgentLinkHostAssembly,
    world,
    sessions,
    hostCtx,
    sends: [],
    created: [],
    onDriverSend: options.onDriverSend,
  };
  const discovery = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"].map((app) => ({
    app,
    installed: app === "dsh" || app === "codex",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
  }));
  const assembly = createAgentLinkHostAssembly({
    ctx: hostCtx.ctx,
    controlDb: db,
    engine,
    getSessionController: () => world.controller as never,
    mirror: createAgentLinkMirror(db),
    drivers: {
      discoverMetadata: async () => discovery,
      createDshDriver: (driverOptions) => {
        const originalSubscribe = driverOptions.subscribePreStep;
        const patched: DshLinkDriverOptions = {
          ...driverOptions,
          turnTimeoutMs: options.turnTimeoutMs ?? 160,
          pollIntervalMs: options.pollIntervalMs ?? 4,
          requestTimeoutMs: 800,
          ...(originalSubscribe ? {
            subscribePreStep: (handler: DshLinkPreStepHandler) => {
              world.preStep = handler;
              return originalSubscribe(handler);
            },
          } : {}),
        };
        const driver = createDshLinkDriver(patched);
        const originalSend = driver.send.bind(driver);
        driver.send = (input, authorizeDispatch?: () => boolean) => {
          const record = {
            input: input as unknown as Record<string, unknown>,
            authorizeDispatch,
          };
          harness.sends.push(record);
          harness.onDriverSend?.(record);
          return originalSend(input, authorizeDispatch);
        };
        harness.created.push({ driver, options: patched });
        return driver;
      },
    },
  });
  harness.assembly = assembly;
  cleanups.push(() => assembly.dispose());
  return harness;
}

async function bindDsh(h: Harness, overrides: Record<string, unknown> = {}): Promise<LinkBinding> {
  const probe = await h.assembly.runtime.handle.probe({
    deviceId: "local",
    app: "dsh",
    sessionUid: "sess-1",
  }) as ProbeResult;
  const scope = probe.entries?.find((entry) => entry.app === "dsh")?.scope ?? null;
  if (!scope) throw new Error("probe did not return a dsh scope");
  const result = await h.assembly.runtime.handle.bind({
    sessionUid: "sess-1",
    expectedGeneration: null,
    deviceId: "local",
    app: "dsh",
    profileId: scope.profileId,
    workspace: scope.workspace,
    nativeId: "native-A",
    title: "合成目标会话",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    ...overrides,
  });
  if (!result.binding) throw new Error("bind returned no binding");
  return result.binding;
}

function insertNote(db: SqlDatabase, noteId: string, title: string, body: string): void {
  db.prepare(
    `INSERT INTO sf_rail_session_notes
       (note_id, session_uid, project_id, title, body, color, pinned, done, share_with_bot,
        library_item_id, base_revision, deleted_at, last_sent_at, last_sent_status, created_at, updated_at)
     VALUES (?, ?, NULL, ?, ?, NULL, 0, 0, 1, NULL, 1, NULL, NULL, NULL, ?, ?)`,
  ).run(noteId, "sess-1", title, body, TS, TS);
}

function contextEventsOf(session: SyntheticSession): DshLinkEventLike[] {
  return session.events.filter((event) => event.type === "user/message"
    && (event.data as { source?: { kind?: string } } | undefined)?.source?.kind === "agent-link-context");
}

function requestRow(db: SqlDatabase, requestId: string): { status?: string; resultJson?: string } | undefined {
  return db.prepare("SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = ?")
    .get(requestId) as { status?: string; resultJson?: string } | undefined;
}

function bindingRow(
  db: SqlDatabase,
  sessionUid = "sess-1",
): { status?: string; generation?: number; activeRequestId?: string | null; verificationJson?: string | null } | undefined {
  return db.prepare(
    `SELECT status, generation, active_request_id AS activeRequestId, verification_json AS verificationJson
     FROM sf_agent_link_bindings WHERE session_uid = ?`,
  ).get(sessionUid) as { status?: string; generation?: number; activeRequestId?: string | null; verificationJson?: string | null } | undefined;
}

function dbSnapshot(db: SqlDatabase): string {
  const names = [
    "sf_agent_link_bindings",
    "sf_agent_link_targets",
    "sf_agent_link_requests",
    "sf_agent_link_turns",
    "sf_rail_session_notes",
    "sf_settings_kv",
  ];
  const existing = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => String(row.name)),
  );
  return JSON.stringify(names.filter((name) => existing.has(name)).map((name) => [
    name,
    db.prepare(`SELECT * FROM ${name}`).all(),
  ]));
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T | PromiseLike<T>) => void; reject: (reason?: unknown) => void } {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await Promise.resolve();
}

function trackUnhandledRejections(): { count: () => number; stop: () => void } {
  let count = 0;
  const onUnhandled = (): void => { count += 1; };
  process.on("unhandledRejection", onUnhandled);
  return {
    count: () => count,
    stop: () => { process.off("unhandledRejection", onUnhandled); },
  };
}

function makeStandaloneDriver(world: SyntheticWorld, overrides: Partial<DshLinkDriverOptions> = {}): LinkDriver {
  return createDshLinkDriver({
    scope: dshScope(),
    getSessionController: () => world.controller,
    getWorkspaceRegistry: () => null,
    subscribePreStep: (handler) => {
      world.preStep = handler;
      return () => {
        if (world.preStep === handler) world.preStep = null;
      };
    },
    isTargetOccupied: () => false,
    turnTimeoutMs: 80,
    pollIntervalMs: 4,
    requestTimeoutMs: 800,
    ...overrides,
  });
}

function standaloneTarget(nativeId = "native-A"): LinkTarget {
  return { ...dshScope(), nativeId, title: "合成目标会话" };
}

/* ---------------------------------------------------------------------------------------- */
/* 1. Real host assembly + real DshLinkDriver + v83 in-memory DB                             */
/* ---------------------------------------------------------------------------------------- */

describe("real host assembly + real DshLinkDriver: last state wait authorization fence", () => {
  interface SubmitScenario {
    name: string;
    notes?: Array<{ id: string; title: string; body: string }>;
    mutate: (h: Harness, requestId: string) => void;
    expect: { status: "rejected" | "uncertain"; reason: string };
    bindingStatus: string;
    forbidden?: string[];
  }

  const scenarios: SubmitScenario[] = [
    {
      name: "notes-revoked",
      notes: [
        { id: "note-a", title: "备注甲", body: NOTE_A_BODY },
        { id: "note-b", title: "备注乙", body: NOTE_B_BODY },
      ],
      mutate: (h) => {
        h.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 0 WHERE note_id = 'note-a'").run();
      },
      expect: { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" },
      bindingStatus: "ready",
      forbidden: [NOTE_A_BODY, NOTE_B_BODY, NOTE_A_TEXT, NOTE_B_TEXT],
    },
    {
      name: "notes-equal-length-edit",
      notes: [
        { id: "note-a", title: "备注甲", body: NOTE_A_BODY },
        { id: "note-b", title: "备注乙", body: NOTE_B_BODY },
      ],
      mutate: (h) => {
        h.db.prepare("UPDATE sf_rail_session_notes SET body = ? WHERE note_id = 'note-a'").run(NOTE_A_EDITED_BODY);
      },
      expect: { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" },
      bindingStatus: "ready",
      forbidden: [NOTE_A_BODY, NOTE_B_BODY, NOTE_A_EDITED_BODY],
    },
    {
      name: "no-notes-source-closed",
      mutate: (h) => {
        h.sessions[0]!.status = "closed";
      },
      expect: { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" },
      bindingStatus: "ready",
    },
    {
      name: "unbind",
      mutate: (h) => {
        expect(h.assembly.service.unbind("sess-1", 1)).toBe(true);
      },
      expect: { status: "uncertain", reason: "UNBOUND" },
      bindingStatus: "unbound",
    },
    {
      name: "clear",
      mutate: (h) => {
        expect(h.assembly.service.clear("sess-1", 1)).toBe(true);
      },
      expect: { status: "uncertain", reason: "CLEARED" },
      bindingStatus: "ready",
    },
  ];

  it("revoked/edited notes, closed source, unbind and clear during the final state wait all stop before prompt (0 prompts)", async () => {
    for (const scenario of scenarios) {
      const h = createHarness();
      await bindDsh(h);
      for (const note of scenario.notes ?? []) insertNote(h.db, note.id, note.title, note.body);
      const session = h.world.sessions.get("native-A")!;
      const requestId = `pre-${scenario.name}`;
      let fired = false;
      const entered = deferred();
      const release = deferred();
      h.world.hooks.onState = async () => {
        if (fired || h.world.eventsCalls() === 0) return;
        fired = true;
        entered.resolve();
        await release.promise;
      };
      const pending = h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1",
        generation: 1,
        requestId,
        text: "正文",
      });
      try {
        await entered.promise;
        expect(fired, scenario.name).toBe(true);
        scenario.mutate(h, requestId);
      } finally {
        release.resolve();
      }
      const result = await pending;
      expect(result, scenario.name).toMatchObject({ status: scenario.expect.status, reason: scenario.expect.reason });
      expect(result, scenario.name).not.toHaveProperty("reply");
      expect(h.world.promptCalls, scenario.name).toHaveLength(0);
      expect(h.sends, scenario.name).toHaveLength(1);
      expect(typeof h.sends[0]!.authorizeDispatch, scenario.name).toBe("function");
      expect(session.events, scenario.name).toHaveLength(0);
      const request = requestRow(h.db, requestId);
      expect(request?.status, scenario.name).toBe(scenario.expect.status === "rejected" ? "rejected" : "uncertain");
      expect(request?.resultJson, scenario.name).toContain(scenario.expect.reason);
      expect(request?.resultJson, scenario.name).not.toContain("正文");
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n, scenario.name).toBe(0);
      expect(bindingRow(h.db)?.status, scenario.name).toBe(scenario.bindingStatus);
      for (const marker of scenario.forbidden ?? []) {
        expect(JSON.stringify(session.events), scenario.name).not.toContain(marker);
        expect(request?.resultJson ?? "", scenario.name).not.toContain(marker);
        expect(JSON.stringify(h.db.prepare("SELECT text FROM sf_agent_link_turns").all()), scenario.name).not.toContain(marker);
      }
    }
  });

  it("same binding recovers after a pre-submit authorization refusal; the settled request replays without a second prompt", async () => {
    const h = createHarness();
    await bindDsh(h);
    // Close the source while the driver awaits its final state read inside send(), after
    // the service's own pre-dispatch fence has already passed.
    let closed = false;
    h.world.hooks.onState = () => {
      if (!closed && h.world.eventsCalls() > 0) {
        closed = true;
        h.sessions[0]!.status = "closed";
      }
    };
    const requestId = "recover-request";
    const input = { sessionUid: "sess-1", generation: 1, requestId, text: "暂不可发正文" };
    const refused = await h.assembly.runtime.sendForMode("command", input);
    expect(closed).toBe(true);
    expect(refused).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(h.world.promptCalls).toHaveLength(0);
    expect(bindingRow(h.db)).toMatchObject({ status: "ready", generation: 1, activeRequestId: null });
    expect(requestRow(h.db, requestId)).toMatchObject({ status: "rejected" });

    const replay = await h.assembly.runtime.sendForMode("command", input);
    expect(replay).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(h.world.promptCalls).toHaveLength(0);
    expect(h.sends).toHaveLength(1);

    h.sessions[0]!.status = "idle";
    const recovered = await h.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "recover-next", text: "恢复后正文",
    });
    expect(recovered).toMatchObject({ status: "completed", reply: "reply:恢复后正文" });
    expect(h.world.promptCalls).toHaveLength(1);
    expect(h.sends).toHaveLength(2);
    expect(bindingRow(h.db)).toMatchObject({ status: "ready", generation: 1 });
  });

  it("unbind permits an explicit rebuild at the next generation; clear accepts the new generation and the old generation remains stale", async () => {
    {
      const h = createHarness();
      await bindDsh(h);
      h.sessions[0]!.status = "idle";
      expect(h.assembly.service.unbind("sess-1", 1)).toBe(true);
      expect(bindingRow(h.db)).toMatchObject({ status: "unbound", generation: 2 });
      const probe = await h.assembly.runtime.handle.probe({
        deviceId: "local", app: "dsh", sessionUid: "sess-1",
      }) as ProbeResult;
      const scope = probe.entries?.find((entry) => entry.app === "dsh")?.scope;
      if (!scope) throw new Error("probe did not return scope");
      const rebuilt = await h.assembly.runtime.handle.bind({
        sessionUid: "sess-1",
        expectedGeneration: 2,
        deviceId: "local",
        app: "dsh",
        profileId: scope.profileId,
        workspace: scope.workspace,
        nativeId: "native-A",
        title: "重建目标",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
      });
      expect(rebuilt.binding).toMatchObject({ generation: 3, status: "ready", nativeId: "native-A" });
      const old = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "rebuilt-stale", text: "旧代次",
      });
      expect(old).toMatchObject({ status: "rejected" });
      expect(h.world.promptCalls).toHaveLength(0);
      const sent = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 3, requestId: "rebuilt-send", text: "重建后正文",
      });
      expect(sent).toMatchObject({ status: "completed", reply: "reply:重建后正文" });
      expect(h.world.promptCalls).toHaveLength(1);
    }
    {
      const h = createHarness();
      await bindDsh(h);
      expect(h.assembly.service.clear("sess-1", 1)).toBe(true);
      expect(bindingRow(h.db)).toMatchObject({ status: "ready", generation: 2, activeRequestId: null });
      const stale = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "clear-stale", text: "清除前代次",
      });
      expect(stale).toMatchObject({ status: "rejected" });
      expect(h.world.promptCalls).toHaveLength(0);
      const fresh = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 2, requestId: "clear-next", text: "清除后正文",
      });
      expect(fresh).toMatchObject({ status: "completed", reply: "reply:清除后正文" });
      expect(h.world.promptCalls).toHaveLength(1);
      // clear() turned retaining off, so the new turn completes once without persisted turns.
      expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    }
  });

  it("notes and no-notes controls each deliver exactly once; the service passes the callback outside input and it is repeatable without changing persisted state", async () => {
    for (const withNotes of [true, false]) {
      let checks: unknown[] = [];
      let before = "";
      let after = "";
      let extra = "";
      let captured: (() => boolean) | undefined;
      let db!: SqlDatabase;
      const h = createHarness({
        onDriverSend: ({ input, authorizeDispatch }) => {
          expect(Object.keys(input)).toEqual(["target", "requestId", "text", "history", "notes"]);
          expect(JSON.stringify(input)).not.toContain("authorize");
          expect(typeof authorizeDispatch).toBe("function");
          captured = authorizeDispatch;
          before = dbSnapshot(db);
          checks = [authorizeDispatch!(), authorizeDispatch!(), authorizeDispatch!()];
          after = dbSnapshot(db);
        },
      });
      db = h.db;
      await bindDsh(h);
      if (withNotes) insertNote(h.db, "note-a", "备注甲", NOTE_A_BODY);
      const requestId = `control-${withNotes ? "notes" : "plain"}`;
      const result = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId, text: "正文",
      });
      expect(result, String(withNotes)).toMatchObject({ status: "completed", reply: "reply:正文" });
      expect(h.world.promptCalls, String(withNotes)).toHaveLength(1);
      expect(h.sends, String(withNotes)).toHaveLength(1);
      expect(h.sends[0]!.input.notes, String(withNotes)).toEqual(withNotes ? [NOTE_A_TEXT] : []);
      expect(checks, String(withNotes)).toEqual([true, true, true]);
      expect(before, String(withNotes)).toBe(after);
      const session = h.world.sessions.get("native-A")!;
      const contexts = contextEventsOf(session);
      if (withNotes) {
        expect(contexts, "notes-context").toHaveLength(1);
        expect(JSON.stringify(contexts[0]!.data), "notes-context").toContain(NOTE_A_BODY);
        expect((contexts[0]!.data as { source?: { linkRequestId?: string } }).source?.linkRequestId)
          .toBe(dshLinkHostRequestId(requestId));
      } else {
        expect(contexts, "plain-context").toHaveLength(0);
      }
      const userPrompts = session.events.filter((event) => event.type === "user/message"
        && (event.data as { source?: { kind?: string; rpcId?: string } } | undefined)?.source?.kind === "user"
        && (event.data as { source?: { rpcId?: string } }).source?.rpcId === dshLinkHostRequestId(requestId));
      expect(userPrompts, String(withNotes)).toHaveLength(1);
      const promptData = userPrompts[0]!.data as { content?: Array<{ text?: string }> };
      expect(promptData.content?.map((part) => part.text).join(""), String(withNotes)).toBe("正文");
      expect(typeof captured, String(withNotes)).toBe("function");
      const snapshotBeforePost = dbSnapshot(db);
      expect(captured!(), "post-send callback").toBe(false);
      extra = dbSnapshot(db);
      expect(snapshotBeforePost, String(withNotes)).toBe(extra);
      expect(h.world.promptCalls, String(withNotes)).toHaveLength(1);
    }
  });

  it("an old generation closure returns false without touching a legally rebuilt newer generation; cancelling the signal refuses before prompt", async () => {
    {
      const h = createHarness();
      await bindDsh(h);
      const first = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "old-1", text: "旧代次正文",
      });
      expect(first).toMatchObject({ status: "completed" });
      const oldClosure = h.sends[0]!.authorizeDispatch!;
      expect(oldClosure()).toBe(false);

      expect(h.assembly.service.unbind("sess-1", 1)).toBe(true);
      const probe = await h.assembly.runtime.handle.probe({
        deviceId: "local", app: "dsh", sessionUid: "sess-1",
      }) as ProbeResult;
      const scope = probe.entries?.find((entry) => entry.app === "dsh")?.scope;
      if (!scope) throw new Error("probe did not return scope");
      const rebound = await h.assembly.runtime.handle.bind({
        sessionUid: "sess-1",
        expectedGeneration: 2,
        deviceId: "local",
        app: "dsh",
        profileId: scope.profileId,
        workspace: scope.workspace,
        nativeId: "native-A",
        title: "新一代次目标",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
      });
      expect(rebound.binding).toMatchObject({ generation: 3, status: "ready" });
      const before = dbSnapshot(h.db);
      expect(oldClosure()).toBe(false);
      expect(dbSnapshot(h.db)).toBe(before);
      expect(bindingRow(h.db)).toMatchObject({ generation: 3, status: "ready" });
      const newer = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 3, requestId: "new-3", text: "新代次正文",
      });
      expect(newer).toMatchObject({ status: "completed", reply: "reply:新代次正文" });
    }
    {
      const h = createHarness();
      await bindDsh(h);
      const controller = new AbortController();
      h.onDriverSend = ({ authorizeDispatch }) => {
        controller.abort();
        expect(typeof authorizeDispatch).toBe("function");
      };
      const result = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "cancel-1", text: "取消正文", signal: controller.signal,
      });
      expect(result).toMatchObject({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      expect(h.world.promptCalls).toHaveLength(0);
      expect(requestRow(h.db, "cancel-1")).toMatchObject({ status: "rejected" });
      expect(requestRow(h.db, "cancel-1")?.resultJson).toContain("AUTHORIZATION_UNVERIFIED");
    }
  });
});

/* ---------------------------------------------------------------------------------------- */
/* 2. agent/pre-step must re-verify after next() resolves                                    */
/* ---------------------------------------------------------------------------------------- */

describe("real host assembly + real agent/pre-step: revoking or editing before context attachment", () => {
  type PreStepVariant = "notes-revoke" | "notes-edit" | "binding-revoke";

  async function runPreStepScenario(variant: PreStepVariant): Promise<void> {
    const h = createHarness();
    await bindDsh(h);
    insertNote(h.db, "note-a", "备注甲", NOTE_A_BODY);
    insertNote(h.db, "note-b", "备注乙", NOTE_B_BODY);
    const session = h.world.sessions.get("native-A")!;
    const requestId = `prestep-${variant}`;
    const hostRequestId = dshLinkHostRequestId(requestId);
    const nextEntered = deferred();
    const releaseNext = deferred();
    h.world.hooks.onPrompt = async (request, targetSession, w) => {
      targetSession.admitted.add(request.requestId);
      const message = w.messageFrom(request, targetSession);
      w.append(targetSession, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] }, true);
      targetSession.running = true;
      const turn = ++targetSession.turn;
      w.append(targetSession, "turn/start", { turn });
      const payload: DshLinkPreStepPayload = {
        agent: { id: targetSession.sessionId },
        messages: [message],
        turn,
        step: 1,
      };
      const decision = await w.preStep!(payload, async () => {
        nextEntered.resolve();
        await releaseNext.promise;
        return { kind: "enter", messages: [message] };
      });
      let messages: unknown[] = [message];
      if (decision && decision.kind === "enter" && Array.isArray(decision.messages)) {
        messages = decision.messages as unknown[];
      }
      for (const item of messages) w.append(targetSession, "user/message", item, true);
      w.append(targetSession, "assistant/message", {
        turn,
        step: 1,
        message: {
          id: `assistant-${variant}`,
          role: "assistant",
          content: [{ type: "text", text: `reply:${request.content.map((part) => part.text).join("")}` }],
          source: { kind: "model" },
        },
      }, true);
      w.append(targetSession, "step/end", { turn, step: 1 });
      w.append(targetSession, "turn/end", { turn, reason: { kind: "completed" } });
      targetSession.running = false;
      return { accepted: true };
    };

    const pending = h.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId, text: "正文",
    });
    try {
      await nextEntered.promise;
      if (variant === "notes-revoke") {
        h.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 0 WHERE note_id = 'note-a'").run();
      } else if (variant === "notes-edit") {
        h.db.prepare("UPDATE sf_rail_session_notes SET body = ? WHERE note_id = 'note-a'").run(NOTE_A_EDITED_BODY);
      } else {
        expect(h.assembly.service.revoke("sess-1", 1)).toBe(true);
      }
    } finally {
      releaseNext.resolve();
    }
    const result = await pending;
    const expected = variant === "binding-revoke"
      ? { status: "uncertain", reason: "REVOKED" }
      : { status: "uncertain", reason: "AUTHORIZATION_UNVERIFIED" };
    expect(result, variant).toMatchObject(expected);
    expect(result, variant).not.toHaveProperty("reply");
    expect(JSON.stringify(result), variant).not.toContain("reply:正文");
    expect(h.world.promptCalls, variant).toHaveLength(1);
    expect(h.sends, variant).toHaveLength(1);
    expect(contextEventsOf(session), variant).toHaveLength(0);
    const eventsText = JSON.stringify(session.events);
    for (const marker of [NOTE_A_BODY, NOTE_B_BODY, NOTE_A_EDITED_BODY, NOTE_A_TEXT, NOTE_B_TEXT, NOTE_A_EDITED_TEXT]) {
      expect(eventsText, variant).not.toContain(marker);
    }
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n, variant).toBe(0);

    // The request settled; replaying the exact payload returns the terminal receipt without re-dispatch.
    const originalInput = h.sends[0]!.input;
    const replay = await h.assembly.service.sendTurn({
      sessionUid: "sess-1",
      requestId,
      text: originalInput.text as string,
      notes: [...(originalInput.notes as string[])],
      expectedGeneration: 1,
    });
    expect(replay, variant).toMatchObject(expected);
    expect(h.world.promptCalls, variant).toHaveLength(1);
    expect(h.sends, variant).toHaveLength(1);

    // A late pre-step with the same admitted message must not receive any old context.
    const userEvent = session.events.find((event) => event.type === "user/message"
      && (event.data as { source?: { kind?: string; rpcId?: string } } | undefined)?.source?.kind === "user"
      && (event.data as { source?: { rpcId?: string } })?.source?.rpcId === hostRequestId);
    expect(userEvent, variant).toBeDefined();
    const claimed = userEvent!.data as SyntheticMessage;
    const lateDecision = await h.world.preStep!({
      agent: { id: session.sessionId },
      messages: [claimed],
      turn: 1,
      step: 1,
    }, async () => ({ kind: "enter", messages: [claimed] }));
    expect(lateDecision, variant).toEqual({ kind: "enter", messages: [claimed] });

    if (variant === "notes-revoke") {
      h.db.prepare("UPDATE sf_rail_session_notes SET share_with_bot = 1 WHERE note_id = 'note-a'").run();
      const recovered = await h.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `${requestId}-recover`, text: "恢复后正文",
      });
      expect(recovered, variant).toMatchObject({ status: "completed", reply: "reply:恢复后正文" });
      expect(h.world.promptCalls, variant).toHaveLength(2);
      expect(contextEventsOf(session).length, variant).toBeGreaterThanOrEqual(1);
    }
  }

  it("notes revocation, equal-length notes edit and binding revocation during pre-step next() inject nothing old, never report completed and never redeliver", async () => {
    await runPreStepScenario("notes-revoke");
    await runPreStepScenario("notes-edit");
    await runPreStepScenario("binding-revoke");
  });
});

/* ---------------------------------------------------------------------------------------- */
/* 3. Pre-admitted `inserted` branch and timeout cleanup                                    */
/* ---------------------------------------------------------------------------------------- */

describe("real DshLinkDriver: pre-admitted inserted branch keeps submitted semantics and timeout cleans pending context", () => {
  it("refuses an already admitted inserted request as uncertain without prompt, registers no context, and leaves no pending notes for a later pre-step", async () => {
    const world = createWorld();
    const session = world.addSession("native-A");
    const requestId = "inserted-authorized-lost";
    const hostRequestId = dshLinkHostRequestId(requestId);
    const message: SyntheticMessage = {
      id: "msg-inserted",
      role: "user",
      content: [{ type: "text", text: "已插入正文" }],
      source: { kind: "user", rpcId: hostRequestId },
    };
    world.append(session, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] }, true);
    const driver = makeStandaloneDriver(world);
    const result = await driver.send({
      target: standaloneTarget(),
      requestId,
      text: "已插入正文",
      history: [],
      notes: ["待发备注"],
    }, () => false);
    expect(result).toEqual({ status: "uncertain", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(world.promptCalls).toHaveLength(0);
    const decision = await world.preStep!({
      agent: { id: "native-A" },
      messages: [message],
      turn: 1,
      step: 1,
    }, async () => ({ kind: "enter", messages: [message] }));
    expect(decision).toEqual({ kind: "enter", messages: [message] });
    expect(contextEventsOf(session)).toHaveLength(0);
  });

  it("a timeout on the inserted branch clears the lingering pending context so a later claim cannot consume old notes", async () => {
    const world = createWorld();
    const session = world.addSession("native-A");
    const requestId = "inserted-timeout";
    const hostRequestId = dshLinkHostRequestId(requestId);
    const message: SyntheticMessage = {
      id: "msg-timeout",
      role: "user",
      content: [{ type: "text", text: "超时正文" }],
      source: { kind: "user", rpcId: hostRequestId },
    };
    world.append(session, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] }, true);
    const driver = makeStandaloneDriver(world, { turnTimeoutMs: 60, pollIntervalMs: 4 });
    const result = await driver.send({
      target: standaloneTarget(),
      requestId,
      text: "超时正文",
      history: [],
      notes: ["超时旧备注机密"],
    }, () => true);
    expect(result).toMatchObject({ status: "accepted", reason: "admitted-unclaimed" });
    expect(world.promptCalls).toHaveLength(0);
    const decision = await world.preStep!({
      agent: { id: "native-A" },
      messages: [message],
      turn: 1,
      step: 1,
    }, async () => ({ kind: "enter", messages: [message] }));
    expect(decision).toEqual({ kind: "enter", messages: [message] });
    expect(JSON.stringify(decision)).not.toContain("超时旧备注机密");
  });
});

/* ---------------------------------------------------------------------------------------- */
/* 4. Direct LinkDriver.send callback contract                                              */
/* ---------------------------------------------------------------------------------------- */

describe("real DshLinkDriver: authorizeDispatch callback contract", () => {
  it("omitted callback keeps legacy direct calls; literal true passes once; non-true, non-function, throwing and async values refuse with AUTHORIZATION_UNVERIFIED and zero prompt", async () => {
    const unhandled = trackUnhandledRejections();
    try {
      {
        const world = createWorld();
        world.addSession("native-A");
        const driver = makeStandaloneDriver(world);
        const send = driver.send.bind(driver);
        const legacy = await send({ target: standaloneTarget(), requestId: "legacy-0", text: "旧调用零", history: [], notes: [] });
        expect(legacy).toMatchObject({ status: "completed", reply: "reply:旧调用零" });
        const explicitUndefined = await send(
          { target: standaloneTarget(), requestId: "legacy-1", text: "旧调用一", history: [], notes: [] },
          undefined,
        );
        expect(explicitUndefined).toMatchObject({ status: "completed", reply: "reply:旧调用一" });
        const literalTrue = await send(
          { target: standaloneTarget(), requestId: "legacy-2", text: "旧调用二", history: [], notes: [] },
          () => true,
        );
        expect(literalTrue).toMatchObject({ status: "completed", reply: "reply:旧调用二" });
        expect(world.promptCalls).toHaveLength(3);
      }
      const refusals: Array<{ name: string; second: unknown }> = [
        { name: "false", second: () => false },
        { name: "number-one", second: () => 1 },
        { name: "string-true", second: () => "true" },
        { name: "object", second: () => ({ ok: true }) },
        { name: "throw", second: () => { throw new Error("synthetic callback throw"); } },
        { name: "promise-reject", second: () => Promise.reject(new Error("synthetic callback rejection")) },
        { name: "promise-resolve-true", second: () => Promise.resolve(true) },
        { name: "null", second: null },
        { name: "boolean-true", second: true },
        { name: "object-as-callback", second: {} },
      ];
      for (const entry of refusals) {
        const world = createWorld();
        world.addSession("native-A");
        const driver = makeStandaloneDriver(world);
        const sendAny = (driver.send as unknown as (input: unknown, second: unknown) => Promise<LinkResult>).bind(driver);
        const result = await sendAny({
          target: standaloneTarget(),
          requestId: `refuse-${entry.name}`,
          text: "正文",
          history: [],
          notes: [],
        }, entry.second);
        expect(result, entry.name).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        expect(world.promptCalls, entry.name).toHaveLength(0);
        expect(world.sessions.get("native-A")!.events, entry.name).toHaveLength(0);
      }
      await flushAsync();
      expect(unhandled.count()).toBe(0);
    } finally {
      unhandled.stop();
    }
  });

  it("a callback that turns false, throws, rejects or resolves asynchronously during the last state wait refuses before prompt and consumes rejections", async () => {
    const unhandled = trackUnhandledRejections();
    try {
      const variants = ["false", "throw", "reject", "async-true"] as const;
      for (const variant of variants) {
        const world = createWorld();
        world.addSession("native-A");
        let armed = false;
        world.hooks.onState = () => {
          if (world.eventsCalls() > 0) armed = true;
        };
        const driver = makeStandaloneDriver(world);
        const callback = (): boolean => {
          if (!armed) return true;
          if (variant === "false") return false;
          if (variant === "throw") throw new Error("synthetic state-wait throw");
          if (variant === "reject") return Promise.reject(new Error("synthetic state-wait rejection")) as unknown as boolean;
          return Promise.resolve(true) as unknown as boolean;
        };
        const result = await driver.send({
          target: standaloneTarget(),
          requestId: `state-${variant}`,
          text: "正文",
          history: [],
          notes: ["状态等待备注"],
        }, callback);
        expect(result, variant).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
        expect(armed, variant).toBe(true);
        expect(world.promptCalls, variant).toHaveLength(0);
        expect(world.sessions.get("native-A")!.events, variant).toHaveLength(0);
      }
      await flushAsync();
      expect(unhandled.count()).toBe(0);
    } finally {
      unhandled.stop();
    }
  });

  it("after host admission a false callback yields uncertain (not rejected/completed), never leaks an old reply, and replaying the same input never prompts again", async () => {
    let allowed = true;
    const world = createWorld({
      async onPrompt(request, session, w) {
        const outcome = await w.runPromptDefault(request, session);
        allowed = false;
        return outcome;
      },
    });
    world.addSession("native-A");
    const driver = makeStandaloneDriver(world);
    const input = {
      target: standaloneTarget(),
      requestId: "post-submit",
      text: "正文",
      history: [] as LinkTurn[],
      notes: ["提交后备注"],
    };
    const result = await driver.send(input, () => allowed);
    expect(result).toMatchObject({ status: "uncertain", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(result).not.toHaveProperty("reply");
    expect(world.promptCalls).toHaveLength(1);
    const replay = await driver.send(input, () => allowed);
    expect(replay).toMatchObject({ status: "uncertain", reason: "AUTHORIZATION_UNVERIFIED" });
    expect(replay).not.toHaveProperty("reply");
    expect(world.promptCalls).toHaveLength(1);
  });
});

/* ---------------------------------------------------------------------------------------- */
/* 5. Service callback: async-only remote identity and synchronous identity drift           */
/* ---------------------------------------------------------------------------------------- */

describe("AgentLinkService dispatch callback: async-only remote identity compatibility and sync identity drift", () => {
  class ProbeDriver implements LinkDriver {
    readonly scope: LinkScope;
    readonly capabilities: LinkCapabilities;
    readonly inputs: Array<Record<string, unknown>> = [];
    readonly callbacks: Array<(() => boolean) | undefined> = [];
    readonly callbackResults: unknown[][] = [];
    beforeCallback?: () => void;

    constructor(scope: LinkScope) {
      this.scope = scope;
      this.capabilities = {
        tiers: { sidebar: "available", background: "unsupported", task: "unsupported", connector: "unsupported" },
        create: true,
        resume: true,
        context: true,
        observe: true,
      };
    }

    async list() {
      return { targets: [], complete: true };
    }

    async inspect(nativeId: string) {
      return { status: "ready" as const, target: { ...this.scope, nativeId, title: "远端合成目标" } };
    }

    async create(input: { title: string; requestId: string }): Promise<LinkTarget> {
      return { ...this.scope, nativeId: "remote-created", title: input.title };
    }

    async send(input: unknown, authorizeDispatch?: () => boolean): Promise<LinkResult> {
      this.inputs.push(input as Record<string, unknown>);
      this.callbacks.push(authorizeDispatch);
      this.beforeCallback?.();
      const first = authorizeDispatch?.();
      const second = authorizeDispatch?.();
      this.callbackResults.push([first, second]);
      if (first !== true || second !== true) {
        return { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" };
      }
      return { status: "completed", reply: "remote-reply", eventId: "remote-evt" };
    }
  }

  it("an async-only identity reader passes a valid remote through the callback without starting another async read; a sync identity change is still caught", async () => {
    {
      const db = openSqlite(":memory:");
      openDbs.push(db);
      expect(ensureMigrations(db, "control").version).toBe(83);
      const scope: LinkScope = { app: "codex", deviceId: "remote-device", profileId: "remote-prof", workspace: "/synthetic/remote" };
      const driver = new ProbeDriver(scope);
      let reads = 0;
      const service = new AgentLinkService(db, {
        now: () => TS,
        authorize: () => true,
        authorizeNotes: () => true,
      });
      service.registerDriver(driver);
      service.setIdentityReader(async () => {
        reads += 1;
        return "fp-remote";
      });
      await service.bindExisting({
        sessionUid: "sess-remote",
        ...scope,
        nativeId: "remote-native",
        title: "远端合成目标",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
        identityFingerprint: "fp-remote",
      });
      let readsAtCallbackStart = -1;
      let readsAfterCallbacks = -1;
      driver.beforeCallback = () => {
        readsAtCallbackStart = reads;
      };
      const originalPush = driver.callbackResults.push.bind(driver.callbackResults);
      driver.callbackResults.push = (...items: unknown[][]): number => {
        readsAfterCallbacks = reads;
        return originalPush(...items);
      };
      const result = await service.sendTurn({
        sessionUid: "sess-remote",
        requestId: "remote-1",
        text: "远端正文",
        expectedGeneration: 1,
      });
      expect(result).toMatchObject({ status: "completed", reply: "remote-reply" });
      expect(driver.callbacks).toHaveLength(1);
      expect(typeof driver.callbacks[0]).toBe("function");
      expect(Object.keys(driver.inputs[0]!)).toEqual(["target", "requestId", "text", "history", "notes"]);
      expect(driver.callbackResults[0]).toEqual([true, true]);
      expect(readsAtCallbackStart).toBeGreaterThan(0);
      expect(readsAfterCallbacks).toBe(readsAtCallbackStart);
    }
    {
      const db = openSqlite(":memory:");
      openDbs.push(db);
      expect(ensureMigrations(db, "control").version).toBe(83);
      const scope: LinkScope = { app: "codex", deviceId: "remote-device", profileId: "remote-prof", workspace: "/synthetic/remote" };
      const driver = new ProbeDriver(scope);
      let live = "fp-sync";
      const service = new AgentLinkService(db, {
        now: () => new Date().toISOString(),
        authorize: () => true,
        authorizeNotes: () => true,
      });
      service.registerDriver(driver);
      service.setIdentityReader(() => live);
      await service.bindExisting({
        sessionUid: "sess-sync",
        ...scope,
        nativeId: "remote-native",
        title: "同步身份目标",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
        identityFingerprint: "fp-sync",
      });
      driver.beforeCallback = () => {
        live = "fp-changed";
      };
      const result = await service.sendTurn({
        sessionUid: "sess-sync",
        requestId: "sync-drift-1",
        text: "身份漂移正文",
        expectedGeneration: 1,
      });
      expect(driver.callbackResults[0]).toEqual([false, false]);
      expect(result.status).not.toBe("completed");
      expect(result).not.toHaveProperty("reply");
      expect(JSON.stringify(result)).not.toContain("remote-reply");
      const binding = service.getBinding("sess-sync");
      expect(binding?.status).toBe("mismatch");
      expect(service.getBindingIdentity("sess-sync")?.broken).toBe(true);
    }
  });
});
