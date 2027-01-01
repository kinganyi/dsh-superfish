import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { LinkDriver, LinkScope, LinkTarget, LinkTurn } from "../src/shared/agent-link.ts";
import {
  AgentLinkDshError,
  DSH_LINK_REQUEST_PREFIX,
  createDshLinkDriver,
  dshLinkHostRequestId,
  type DshLinkDriverOptions,
  type DshLinkEventLike,
  type DshLinkPreStepDecision,
  type DshLinkPreStepHandler,
  type DshLinkPreStepPayload,
  type DshLinkSessionControllerLike,
  type DshLinkWorkspaceRegistryLike,
} from "../src/host/adapters/agent-link-dsh.ts";

const SCOPE: LinkScope = { app: "dsh", deviceId: "dev-1", profileId: "prof-1", workspace: "ws-main" };

interface FakeMessage {
  readonly id: string;
  readonly role: "user";
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly source: Record<string, unknown>;
}

interface FakeSession {
  sessionId: string;
  title: string | null;
  cwd: string;
  origin?: string;
  parentSessionId?: string;
  running: boolean;
  queue: unknown[];
  blank: boolean;
  formatStatus?: string;
  events: DshLinkEventLike[];
  nextSeq: number;
  nextTurn: number;
  admitted: Set<string>;
  admittedMessages: Map<string, FakeMessage>;
  replies: string[];
  assistantTexts?: (string | null)[];
  hold: "unclaimed" | "running" | false;
  finishHeld?: () => void;
  failTurn?: string;
}

interface FakeWorkspace {
  id: string;
  defaultEnvironmentId: string;
  title: string;
  mainDir: string;
  sessionIds: string[];
  attachSession: (sessionId: string) => Promise<void>;
}

interface AddSessionInput {
  sessionId?: string;
  title?: string | null;
  cwd?: string;
  origin?: string;
  parentSessionId?: string;
  running?: boolean;
  queue?: unknown[];
  blank?: boolean;
  formatStatus?: string;
  archived?: boolean;
  workspaceId?: string | null;
  replies?: string[];
  assistantTexts?: (string | null)[];
  hold?: "unclaimed" | "running" | false;
}

let idSeq = 0;
const nextId = (prefix: string): string => `${prefix}-${++idSeq}`;

class FakeHost {
  readonly sessions = new Map<string, FakeSession>();
  readonly workspaces = new Map<string, FakeWorkspace>();
  readonly archived = new Set<string>();
  readonly wasDeletedSet = new Set<string>();
  readonly denied = new Set<string>();
  readonly occupied = new Set<string>();
  preStepHandler?: DshLinkPreStepHandler;
  deletedHandler?: (sessionIds: readonly string[]) => void;
  listCalls = 0;
  createCalls: Record<string, unknown>[] = [];
  renameCalls: { sessionId: string; title: string }[] = [];
  promptCalls: { requestId: string; sessionId: string; mode: string; content: readonly { type: string; text: string }[] }[] = [];
  listError?: unknown;
  stateError?: unknown;
  eventsError?: unknown;
  nextPromptError?: unknown;
  admitThenThrow = false;
  wasDeletedThrows = false;

  constructor() {
    const sessionIds: string[] = [];
    const workspace: FakeWorkspace = {
      id: "ws-main",
      defaultEnvironmentId: "env-main",
      title: "Main",
      mainDir: "/ws/main",
      sessionIds,
      attachSession: async (sessionId: string) => {
        if (!sessionIds.includes(sessionId)) sessionIds.unshift(sessionId);
      },
    };
    this.workspaces.set(workspace.id, workspace);
  }

  addWorkspace(id: string, mainDir: string): FakeWorkspace {
    const sessionIds: string[] = [];
    const workspace: FakeWorkspace = {
      id,
      defaultEnvironmentId: `env-${id}`,
      title: id,
      mainDir,
      sessionIds,
      attachSession: async (sessionId: string) => {
        if (!sessionIds.includes(sessionId)) sessionIds.unshift(sessionId);
      },
    };
    this.workspaces.set(id, workspace);
    return workspace;
  }

  addSession(input: AddSessionInput = {}): FakeSession {
    const sessionId = input.sessionId ?? nextId("session");
    const session: FakeSession = {
      sessionId,
      title: input.title === undefined ? null : input.title,
      cwd: input.cwd ?? "/ws/main",
      origin: input.origin,
      parentSessionId: input.parentSessionId,
      running: input.running ?? false,
      queue: input.queue ?? [],
      blank: input.blank ?? true,
      formatStatus: input.formatStatus,
      events: [],
      nextSeq: 0,
      nextTurn: 0,
      admitted: new Set<string>(),
      admittedMessages: new Map<string, FakeMessage>(),
      replies: input.replies ?? [],
      assistantTexts: input.assistantTexts,
      hold: input.hold ?? false,
    };
    this.sessions.set(sessionId, session);
    const workspaceId = input.workspaceId === null ? undefined : (input.workspaceId ?? "ws-main");
    if (workspaceId) {
      const workspace = this.workspaces.get(workspaceId);
      if (!workspace) throw new Error(`unknown fake workspace ${workspaceId}`);
      if (!workspace.sessionIds.includes(sessionId)) workspace.sessionIds.unshift(sessionId);
    }
    if (input.archived) this.archived.add(sessionId);
    return session;
  }

  append(session: FakeSession, type: string, data: unknown, surface = false): DshLinkEventLike {
    const event: DshLinkEventLike = {
      type,
      seq: session.nextSeq++,
      time: 1_700_000_000_000 + session.nextSeq,
      data,
      ...(surface ? { surfaceOp: "append" } : {}),
    };
    session.events.push(event);
    return event;
  }

  eventCountFor(session: FakeSession, type: string): number {
    return session.events.filter((event) => event.type === type).length;
  }

  registry(): DshLinkWorkspaceRegistryLike {
    const host = this;
    return {
      get archivedSessionIds() {
        return [...host.archived];
      },
      get: (id: string) => host.workspaces.get(id),
      list: () => [...host.workspaces.values()],
      resolveByPath: async (path: string) => [...host.workspaces.values()]
        .find((workspace) => workspace.mainDir.toLowerCase() === path.replace(/[\\/]+$/, "").toLowerCase()),
      findByMainDirectory: async (path: string) => [...host.workspaces.values()]
        .filter((workspace) => workspace.mainDir.toLowerCase() === path.replace(/[\\/]+$/, "").toLowerCase()),
      create: async (path: string) => {
        const found = [...host.workspaces.values()].find((workspace) => workspace.mainDir.toLowerCase() === path.replace(/[\\/]+$/, "").toLowerCase());
        if (!found) throw new Error("directory does not exist");
        return found;
      },
      environments: {
        mainDirectory: (id: string) => {
          const workspace = [...host.workspaces.values()].find((candidate) => candidate.defaultEnvironmentId === id);
          if (!workspace) throw new Error(`unknown environment ${id}`);
          return workspace.mainDir;
        },
      },
    };
  }

  controller(): DshLinkSessionControllerLike {
    const host = this;
    return {
      list: async () => {
        host.listCalls += 1;
        if (host.listError !== undefined) throw host.listError;
        return {
          items: [...host.sessions.values()].map((session) => ({
            sessionId: session.sessionId,
            updatedAt: session.nextSeq,
            running: session.running,
            blank: session.blank,
            parentSessionId: session.parentSessionId,
            origin: session.origin,
            cwd: session.cwd,
            agentAvailable: true,
            formatStatus: session.formatStatus,
            projections: { kind: "sequenced", asOfSeq: session.nextSeq, values: { title: session.title } },
          })),
        };
      },
      state: async (request: { sessionId: string }) => {
        if (host.stateError !== undefined) throw host.stateError;
        const session = host.sessions.get(request.sessionId);
        if (!session) {
          const error = Object.assign(new Error("session not found"), { code: "session/not-found" });
          throw error;
        }
        return {
          cursor: session.nextSeq - 1,
          active: true,
          running: session.running,
          queue: session.queue,
          pendingInput: [],
        };
      },
      events: async (request: Record<string, unknown>) => {
        if (host.eventsError !== undefined) throw host.eventsError;
        const address = request.address as { sessionId?: string } | undefined;
        const session = address?.sessionId ? host.sessions.get(address.sessionId) : undefined;
        if (!session) {
          const error = Object.assign(new Error("session not found"), { code: "session/not-found" });
          throw error;
        }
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
      create: async (request: Record<string, unknown>) => {
        host.createCalls.push(request);
        const workspaceId = typeof request.workspaceId === "string" ? request.workspaceId : undefined;
        const cwd = typeof request.cwd === "string" ? request.cwd : undefined;
        if (workspaceId !== undefined) {
          const workspace = host.workspaces.get(workspaceId);
          if (!workspace) {
            const error = Object.assign(new Error("workspace not found"), { code: "workspace/not-found" });
            throw error;
          }
          const sessionId = nextId("session");
          const session = host.addSession({ sessionId, cwd: workspace.mainDir, workspaceId: null });
          workspace.sessionIds.unshift(sessionId);
          void session;
          return { sessionId };
        }
        if (cwd === undefined) throw new Error("cwd required");
        const sessionId = nextId("session");
        host.addSession({ sessionId, cwd, workspaceId: null });
        return { sessionId };
      },
      rename: async (request: { sessionId: string; title: string }) => {
        host.renameCalls.push(request);
        const session = host.sessions.get(request.sessionId);
        if (!session) {
          const error = Object.assign(new Error("session not found"), { code: "session/not-found" });
          throw error;
        }
        session.title = request.title.trim();
        return { title: session.title, seq: session.nextSeq++ };
      },
      prompt: async (request: {
        requestId: string;
        sessionId: string;
        mode: "queue" | "steer";
        content: readonly { type: "text"; text: string }[];
      }) => {
        host.promptCalls.push(request);
        if (host.nextPromptError !== undefined) {
          const error = host.nextPromptError;
          host.nextPromptError = undefined;
          throw error;
        }
        const session = host.sessions.get(request.sessionId);
        if (!session) {
          const error = Object.assign(new Error("session not found"), { code: "session/not-found" });
          throw error;
        }
        if (session.admitted.has(request.requestId)) return { accepted: true };
        session.admitted.add(request.requestId);
        const message: FakeMessage = {
          id: nextId("msg"),
          role: "user",
          content: request.content.map((part) => ({ type: "text" as const, text: part.text })),
          source: { kind: "user", rpcId: request.requestId },
        };
        session.admittedMessages.set(request.requestId, message);
        host.append(session, "agent/inbox/spliced", { target: "next-turn", start: 0, inserted: [message] }, true);
        if (host.admitThenThrow) {
          host.admitThenThrow = false;
          void host.runTurn(session, message, false);
          throw new Error("transport reset after admission");
        }
        if (session.hold === "unclaimed") return { accepted: true };
        void host.runTurn(session, message, session.hold === "running");
        return { accepted: true };
      },
    };
  }

  async runTurn(session: FakeSession, message: FakeMessage, holdBeforeEnd = false): Promise<void> {
    const turn = ++session.nextTurn;
    const turnStart = this.append(session, "turn/start", { turn });
    void turnStart;
    this.append(session, "step/start", { turn, step: 1 });
    let messages: FakeMessage[] = [message];
    if (this.preStepHandler) {
      const payload: DshLinkPreStepPayload = { agent: { id: session.sessionId }, messages: [message], turn, step: 1 };
      const decision: DshLinkPreStepDecision = await this.preStepHandler(payload, async () => ({ kind: "enter", messages: [message] }));
      if (decision && decision.kind === "enter" && Array.isArray(decision.messages)) {
        messages = decision.messages as FakeMessage[];
      }
    }
    for (const item of messages) this.append(session, "user/message", item, true);
    if (holdBeforeEnd) {
      session.finishHeld = () => this.finishTurn(session, turn);
      session.running = true;
      return;
    }
    this.finishTurn(session, turn);
  }

  finishTurn(session: FakeSession, turn: number): void {
    const texts = session.assistantTexts && session.assistantTexts.length > 0
      ? session.assistantTexts.splice(0)
      : [session.replies.shift() ?? `reply-${turn}`];
    for (let index = 0; index < texts.length; index++) {
      const text = texts[index];
      this.append(session, "assistant/message", {
        turn,
        step: 1,
        message: {
          id: nextId("amsg"),
          role: "assistant",
          content: text === null ? [{ type: "reasoning", text: "hidden-reasoning" }] : [{ type: "text", text }],
          source: { kind: "model", provider: "mock", model: "mock" },
        },
      }, true);
    }
    this.append(session, "step/end", { turn, step: 1 });
    const reason = session.failTurn ? { kind: session.failTurn } : { kind: "completed" };
    session.failTurn = undefined;
    this.append(session, "turn/end", { turn, reason });
    session.running = false;
    session.finishHeld = undefined;
  }

  async runOrdinaryUser(session: FakeSession, text: string): Promise<void> {
    const message: FakeMessage = {
      id: nextId("msg"),
      role: "user",
      content: [{ type: "text", text }],
      source: { kind: "user" },
    };
    await this.runTurn(session, message, false);
  }

  emitDeleted(sessionIds: readonly string[]): void {
    this.deletedHandler?.(sessionIds);
  }
}

function makeDriver(host: FakeHost, overrides: Partial<DshLinkDriverOptions> = {}): LinkDriver {
  return createDshLinkDriver({
    scope: SCOPE,
    getSessionController: () => host.controller(),
    getWorkspaceRegistry: () => host.registry(),
    canAccessSession: (nativeId) => !host.denied.has(nativeId),
    wasDeleted: (nativeId) => {
      if (host.wasDeletedThrows) throw new Error("deletion ledger unavailable");
      return host.wasDeletedSet.has(nativeId);
    },
    subscribeSessionDeleted: (handler) => {
      host.deletedHandler = handler;
      return () => {
        if (host.deletedHandler === handler) host.deletedHandler = undefined;
      };
    },
    subscribePreStep: (handler) => {
      host.preStepHandler = handler;
      return () => {
        if (host.preStepHandler === handler) host.preStepHandler = undefined;
      };
    },
    isTargetOccupied: (nativeId) => host.occupied.has(nativeId),
    turnTimeoutMs: 400,
    pollIntervalMs: 5,
    requestTimeoutMs: 1000,
    ...overrides,
  });
}

function targetOf(session: FakeSession): LinkTarget {
  return { ...SCOPE, nativeId: session.sessionId, title: session.title ?? "" };
}

async function sendText(
  driver: LinkDriver,
  target: LinkTarget,
  requestId: string,
  text: string,
  extras: { notes?: string[]; history?: LinkTurn[] } = {},
) {
  return await driver.send({
    target,
    requestId,
    text,
    notes: extras.notes ?? [],
    history: extras.history ?? [],
  });
}

function eventTexts(session: FakeSession, type: string): string[] {
  return session.events
    .filter((event) => event.type === type)
    .map((event) => {
      const data = event.data as Record<string, any>;
      if (type === "user/message") return data?.content?.[0]?.text as string;
      return data?.message?.content?.[0]?.text as string;
    });
}

function contextEvents(session: FakeSession): DshLinkEventLike[] {
  return session.events.filter((event) => event.type === "user/message"
    && (event.data as any)?.source?.kind === "agent-link-context");
}

/* ------------------------------------------------------------------ */
/* Unit tests against the structural host surface                      */
/* ------------------------------------------------------------------ */

describe("agent-link-dsh driver (host-shaped fake)", () => {
  it("lists only ordinary, unarchived, permitted sessions in the bound workspace", async () => {
    const host = new FakeHost();
    host.addWorkspace("ws-other", "/ws/other");
    const ready = host.addSession({ title: "周报整理" });
    const untitled = host.addSession({ title: null });
    const archived = host.addSession({ title: "归档旧件", archived: true });
    const other = host.addSession({ title: "别的项目", cwd: "/ws/other", workspaceId: "ws-other" });
    const subagent = host.addSession({ title: "子代理", origin: "subagent" });
    const side = host.addSession({ title: "侧向会话", origin: "side" });
    const denied = host.addSession({ title: "无权会话" });
    host.denied.add(denied.sessionId);
    const deleted = host.addSession({ title: "已删除" });
    const driver = makeDriver(host);
    host.emitDeleted([deleted.sessionId]);
    try {
      const all = await driver.list("");
      expect(all.complete).toBe(true);
      expect(all.targets.map((target) => target.nativeId).sort()).toEqual([ready.sessionId, untitled.sessionId].sort());
      expect(all.targets.every((target) => target.app === "dsh"
        && target.deviceId === SCOPE.deviceId
        && target.profileId === SCOPE.profileId
        && target.workspace === SCOPE.workspace)).toBe(true);
      expect(all.targets.find((target) => target.nativeId === ready.sessionId)?.title).toBe("周报整理");
      expect(all.targets.find((target) => target.nativeId === untitled.sessionId)?.title).toBe("");
      const filtered = await driver.list("周报");
      expect(filtered.targets.map((target) => target.nativeId)).toEqual([ready.sessionId]);
      expect([archived, other, subagent, side, denied, deleted].every((session) => !all.targets.some((t) => t.nativeId === session.sessionId))).toBe(true);
      // A missing archived-set projection makes completeness unproven, not silently true.
      const noArchiveInfo = makeDriver(host, {
        getWorkspaceRegistry: () => {
          const registry = host.registry();
          return { ...registry, archivedSessionIds: undefined };
        },
      });
      const partial = await noArchiveInfo.list("");
      expect(partial.complete).toBe(false);
    } finally {
      await driver.close();
    }
  });

  it("inspect distinguishes ready/busy/archived/auth/mismatch/unsupported/unknown and never treats list miss or disposal as deleted", async () => {
    const host = new FakeHost();
    host.addWorkspace("ws-other", "/ws/other");
    const ready = host.addSession({ title: "就绪" });
    const busy = host.addSession({ title: "在忙", running: true });
    const queued = host.addSession({ title: "有队列", queue: [{ id: "m1" }] });
    const archived = host.addSession({ title: "归档", archived: true });
    const other = host.addSession({ title: "别的", cwd: "/ws/other", workspaceId: "ws-other" });
    const subagent = host.addSession({ title: "子代理", origin: "subagent" });
    const denied = host.addSession({ title: "无权" });
    host.denied.add(denied.sessionId);
    const driver = makeDriver(host);
    try {
      await expect(driver.inspect(ready.sessionId)).resolves.toEqual({
        status: "ready",
        target: { ...SCOPE, nativeId: ready.sessionId, title: "就绪" },
      });
      await expect(driver.inspect(busy.sessionId)).resolves.toEqual({ status: "busy" });
      await expect(driver.inspect(queued.sessionId)).resolves.toEqual({ status: "busy" });
      await expect(driver.inspect(archived.sessionId)).resolves.toEqual({ status: "archived" });
      await expect(driver.inspect(other.sessionId)).resolves.toEqual({ status: "mismatch" });
      await expect(driver.inspect(subagent.sessionId)).resolves.toEqual({ status: "unsupported" });
      await expect(driver.inspect(denied.sessionId)).resolves.toEqual({ status: "auth" });

      // A removed live session (session/disposed -> api-session/removed) is NOT deleted.
      host.sessions.delete(ready.sessionId);
      await expect(driver.inspect(ready.sessionId)).resolves.toEqual({ status: "unknown" });

      // Only an authoritative deletion event or trusted wasDeleted query proves deletion.
      host.emitDeleted([ready.sessionId]);
      await expect(driver.inspect(ready.sessionId)).resolves.toEqual({ status: "deleted" });

      // Restart-safe trusted query: no subscription event needed.
      const restartDeleted = host.addSession({ title: "重启前已删" });
      host.wasDeletedSet.add(restartDeleted.sessionId);
      const restartDriver = makeDriver(host);
      await expect(restartDriver.inspect(restartDeleted.sessionId)).resolves.toEqual({ status: "deleted" });

      // A failing authoritative query must not be read as alive/ready or deleted.
      const broken = host.addSession({ title: "账本故障" });
      host.wasDeletedThrows = true;
      await expect(driver.inspect(broken.sessionId)).resolves.toEqual({ status: "unknown" });
      host.wasDeletedThrows = false;
    } finally {
      await driver.close();
    }
  });

  it("reports offline without a controller and maps permission failures to auth", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "x" });
    const offline = makeDriver(host, { getSessionController: () => null });
    await expect(offline.inspect(session.sessionId)).resolves.toEqual({ status: "offline" });
    // A permission-shaped list failure is auth, not offline.
    const driver = makeDriver(host);
    host.listError = Object.assign(new Error("remote access denied"), { code: "remote-access/denied" });
    await expect(driver.inspect(session.sessionId)).resolves.toEqual({ status: "auth" });
    const listed = await driver.list("").catch((error: unknown) => error);
    expect(listed).toBeInstanceOf(AgentLinkDshError);
    expect((listed as AgentLinkDshError).code).toBe("list-failed");
  });

  it("creates and renames a native session without sending any placeholder or prompt", async () => {
    const host = new FakeHost();
    const driver = makeDriver(host);
    try {
      const target = await driver.create({ title: "  新会话  ", requestId: "create-1" });
      expect(host.createCalls).toEqual([{ workspaceId: "ws-main" }]);
      expect(host.renameCalls).toHaveLength(1);
      expect(host.renameCalls[0]!.title).toBe("  新会话  ");
      expect(host.promptCalls).toHaveLength(0);
      const created = host.sessions.get(target.nativeId);
      expect(created).toBeDefined();
      expect(target).toEqual({ ...SCOPE, nativeId: created!.sessionId, title: "新会话" });
      expect(created!.title).toBe("新会话");
      expect(host.workspaces.get("ws-main")!.sessionIds).toContain(created!.sessionId);
      // No user message, inbox splice, or assistant event was fabricated.
      expect(created!.events.filter((event) => event.type === "user/message" || event.type === "assistant/message")).toHaveLength(0);
      expect(await driver.list("新会话")).toEqual({
        targets: [target],
        complete: true,
      });
      // Same requestId returns the same native identity; a different title conflicts.
      expect(await driver.create({ title: "  新会话  ", requestId: "create-1" })).toEqual(target);
      await expect(driver.create({ title: "另一个", requestId: "create-1" })).rejects.toMatchObject({ code: "request-conflict" });
      await expect(driver.create({ title: "x", requestId: "create-2", model: "provider/model" }))
        .rejects.toMatchObject({ code: "model-override-unsupported" });
      await expect(driver.create({ title: "   ", requestId: "create-3" })).rejects.toMatchObject({ code: "title-invalid" });
    } finally {
      await driver.close();
    }
  });

  it("create rechecks the local guard after workspace resolution before controller.create; refusals are pre-submit and uncached", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    const host = new FakeHost();
    const baseRegistry = host.registry();
    let allow = true;
    let flipOnResolve = false;
    const guardCalls: boolean[] = [];
    const registry: DshLinkWorkspaceRegistryLike = {
      ...baseRegistry,
      get: (id: string) => {
        const found = baseRegistry.get?.(id);
        if (flipOnResolve) {
          flipOnResolve = false;
          allow = false;
        }
        return found;
      },
    };
    const driver = makeDriver(host, { getWorkspaceRegistry: () => registry });
    const guardedCreate = driver.create.bind(driver) as unknown as (
      input: { title: string; requestId: string; model?: string }, guard?: unknown,
    ) => Promise<LinkTarget>;
    try {
      flipOnResolve = true;
      let caught: unknown;
      try {
        await guardedCreate({ title: "门禁", requestId: "create-fence-denied" }, () => {
          guardCalls.push(allow);
          return allow;
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false });
      expect(guardCalls).toEqual([false]);
      expect(host.createCalls).toHaveLength(0);
      expect(host.renameCalls).toHaveLength(0);

      // A pre-submit denial is not cached: the same requestId creates once after fresh true.
      const guard = Object.assign(() => true, { marker: "LOCAL-DSH-CREATE-GUARD" });
      const created = await guardedCreate({ title: "门禁", requestId: "create-fence-denied" }, guard);
      expect(created.title).toBe("门禁");
      expect(host.createCalls).toHaveLength(1);
      expect(host.renameCalls).toHaveLength(1);
      expect(JSON.stringify(host.createCalls[0])).not.toContain("LOCAL-DSH-CREATE-GUARD");
      expect(JSON.stringify(host.createCalls[0])).not.toContain("authorizeCreate");

      const invalidGuards: Array<[string, unknown]> = [
        ["false", () => false],
        ["throw", () => { throw new Error("synthetic-revoked"); }],
        ["truthy-number", () => 1],
        ["truthy-string", () => "true"],
        ["object", () => ({})],
        ["null-return", () => null],
        ["async-true", async () => true],
        ["async-reject", () => Promise.reject(new Error("synthetic-revoked-later"))],
        ["thenable-reject", () => ({
          then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error("synthetic-thenable")); },
        })],
        ["null-guard", null],
        ["boolean-guard", false],
        ["object-guard", {}],
        ["string-guard", "yes"],
      ];
      for (const [label, badGuard] of invalidGuards) {
        let invalidCaught: unknown;
        try {
          await guardedCreate({ title: "拒绝", requestId: `create-bad-${label}` }, badGuard);
        } catch (error) {
          invalidCaught = error;
        }
        expect(invalidCaught, label).toMatchObject({
          code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
        });
      }
      expect(host.createCalls).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unhandled).toEqual([]);

      // Explicit undefined and a one-argument call keep legacy direct-call compatibility.
      await expect(guardedCreate({ title: "兼容", requestId: "create-undef" }, undefined)).resolves.toMatchObject({ title: "兼容" });
      await expect(driver.create({ title: "旧调用", requestId: "create-legacy" })).resolves.toMatchObject({ title: "旧调用" });
      expect(host.createCalls).toHaveLength(3);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await driver.close();
    }
  });

  it("a rename failure after controller.create stays a submitted failure and is never reported as a pre-submit authorization refusal", async () => {
    const host = new FakeHost();
    let guardCalls = 0;
    const baseController = host.controller();
    const driver = makeDriver(host, {
      getSessionController: () => ({
        ...baseController,
        rename: async (request: { sessionId: string; title: string }) => {
          host.renameCalls.push(request);
          throw new Error("rename transport lost");
        },
      }),
    });
    const guardedCreate = driver.create.bind(driver) as unknown as (
      input: { title: string; requestId: string }, guard?: () => boolean,
    ) => Promise<LinkTarget>;
    try {
      let caught: unknown;
      try {
        await guardedCreate({ title: "已创建", requestId: "create-rename-lost" }, () => {
          guardCalls += 1;
          return true;
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({ code: "rename-failed" });
      expect((caught as { preSubmit?: unknown }).preSubmit).not.toBe(true);
      expect(guardCalls).toBe(1);
      expect(host.createCalls).toHaveLength(1);
      expect(host.renameCalls).toHaveLength(1);
    } finally {
      await driver.close();
    }
  });

  it("sends the exact first prompt with the fixed host prefix and correlates the reply by explicit turn identity", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "已有会话" });
    // Older history: an assistant message that must never be mistaken for the reply.
    host.append(session, "turn/start", { turn: 1 });
    host.append(session, "user/message", {
      id: nextId("msg"), role: "user", content: [{ type: "text", text: "旧问题" }], source: { kind: "user" },
    }, true);
    host.append(session, "assistant/message", {
      turn: 1, step: 1, message: { id: nextId("amsg"), role: "assistant", content: [{ type: "text", text: "旧回复" }], source: { kind: "model" } },
    }, true);
    host.append(session, "turn/end", { turn: 1, reason: { kind: "completed" } });
    session.nextTurn = 1;
    session.running = false;

    const text = "  第一行  两个空格\n第二行　全角\n`代码` 😀\n";
    const reply = "  回复开头\n中间  两格\n结尾😀\n";
    session.replies.push(reply);
    const driver = makeDriver(host);
    try {
      const target = targetOf(session);
      const result = await sendText(driver, target, "req-1", text);
      expect(host.promptCalls).toHaveLength(1);
      const call = host.promptCalls[0]!;
      expect(call.requestId).toBe(`${DSH_LINK_REQUEST_PREFIX}req-1`);
      expect(call.requestId).toBe(dshLinkHostRequestId("req-1"));
      expect(call.sessionId).toBe(session.sessionId);
      expect(call.mode).toBe("queue");
      expect(call.content).toEqual([{ type: "text", text }]);
      expect(result.status).toBe("completed");
      expect(result.reply).toBe(reply);
      const assistantEvents = session.events.filter((event) => event.type === "assistant/message");
      expect(result.eventId).toBe(String(assistantEvents[assistantEvents.length - 1]!.seq));
      const delivered = session.events.filter((event) => event.type === "user/message"
        && (event.data as any).source.rpcId === dshLinkHostRequestId("req-1"));
      expect(delivered).toHaveLength(1);
      expect((delivered[0]!.data as any).content).toEqual([{ type: "text", text }]);
      expect(eventTexts(session, "user/message")).toContain(text);
    } finally {
      await driver.close();
    }
  });

  it("uses multiple assistant messages in the same turn with the final one as reply and produces exact continuation output", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "续接" });
    session.assistantTexts = ["中间步骤", "最终  回复\n"];
    const driver = makeDriver(host);
    try {
      const target = targetOf(session);
      const first = await sendText(driver, target, "c-1", "第一轮\n");
      expect(first).toMatchObject({ status: "completed", reply: "最终  回复\n" });
      session.assistantTexts = ["第二轮  回复\n"];
      const second = await sendText(driver, target, "c-2", "第二轮\n");
      expect(second).toMatchObject({ status: "completed", reply: "第二轮  回复\n" });
      expect(host.promptCalls.map((call) => call.requestId)).toEqual([
        dshLinkHostRequestId("c-1"),
        dshLinkHostRequestId("c-2"),
      ]);
      expect(eventTexts(session, "user/message")).toEqual(["第一轮\n", "第二轮\n"]);
    } finally {
      await driver.close();
    }
  });

  it("attaches notes and history as separate pre-step context messages only to the unique matching prompt; ordinary user interleaving and rejection never pollute", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "上下文" });
    const driver = makeDriver(host);
    try {
      expect(driver.capabilities.context).toBe(true);
      const target = targetOf(session);
      const history: LinkTurn[] = [
        { role: "user", text: "  旧输入\n第二行 ", eventId: "1" },
        { role: "assistant", text: "旧回复  ", eventId: "2" },
      ];
      const firstText = "  保留首尾空白\n正文 😀\n";
      session.replies.push("答复一");
      const first = await sendText(driver, target, "ctx-1", firstText, {
        notes: ["备注 A：  保留两格", "备注 B\n换行"],
        history,
      });
      expect(first).toMatchObject({ status: "completed", reply: "答复一" });
      expect(host.promptCalls[0]!.content).toEqual([{ type: "text", text: firstText }]);
      const ctxEvents = contextEvents(session);
      expect(ctxEvents).toHaveLength(2);
      expect((ctxEvents[0]!.data as any).source.form).toBe("recall");
      expect((ctxEvents[1]!.data as any).source.form).toBe("relay");
      expect((ctxEvents[0]!.data as any).source.linkRequestId).toBe(dshLinkHostRequestId("ctx-1"));
      expect(String((ctxEvents[0]!.data as any).content[0].text)).toContain("  旧输入\n第二行 ");
      expect(String((ctxEvents[0]!.data as any).content[0].text)).toContain("旧回复  ");
      expect(String((ctxEvents[1]!.data as any).content[0].text)).toContain("备注 A：  保留两格");
      // Context messages precede the user prompt inside the SAME turn.
      const turnOne = session.events.filter((event) => event.seq <= session.events.find((e) => e.type === "turn/end")!.seq);
      const types = turnOne.filter((event) => event.type === "user/message").map((event) => (event.data as any).source.kind);
      expect(types).toEqual(["agent-link-context", "agent-link-context", "user"]);

      // Ordinary user message interleaves: no pending context may leak into it.
      const before = contextEvents(session).length;
      await host.runOrdinaryUser(session, "普通用户插话");
      expect(contextEvents(session).length).toBe(before);

      // A rejected prompt discards pending context; a later ordinary turn stays clean.
      host.nextPromptError = Object.assign(new Error("busy"), { code: "session/agent-busy" });
      const rejected = await sendText(driver, target, "ctx-reject", "不会被接纳", { notes: ["不应出现"] });
      expect(rejected).toEqual({ status: "rejected", reason: "target-busy" });
      await host.runOrdinaryUser(session, "又问一句");
      expect(contextEvents(session).length).toBe(before);

      // Second real request gets its own fresh, request-scoped context.
      session.replies.push("答复二");
      const second = await sendText(driver, target, "ctx-2", "第二次输入", { notes: ["仅给第二次"] });
      expect(second).toMatchObject({ status: "completed", reply: "答复二" });
      const ctxNow = contextEvents(session);
      expect(ctxNow).toHaveLength(before + 1);
      expect((ctxNow[ctxNow.length - 1]!.data as any).source.linkRequestId).toBe(dshLinkHostRequestId("ctx-2"));
    } finally {
      await driver.close();
    }
  });

  it("attaches pre-step context only to the unique matching message and consumes it once", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "唯一匹配", hold: "unclaimed" });
    const driver = makeDriver(host, { turnTimeoutMs: 50, pollIntervalMs: 5 });
    try {
      const pending = await sendText(driver, targetOf(session), "uniq-1", "唯一文本\n", { notes: ["唯一备注"] });
      expect(pending).toEqual({ status: "accepted", reason: "admitted-unclaimed" });
      expect(host.preStepHandler).toBeDefined();
      const makeClaimed = () => ({
        id: nextId("msg"),
        role: "user" as const,
        content: [{ type: "text" as const, text: "唯一文本\n" }],
        source: { kind: "user", rpcId: dshLinkHostRequestId("uniq-1") },
      });
      // Two identical candidates in the claimed batch: ambiguous, attach nothing.
      const duplicate = [makeClaimed(), makeClaimed()];
      const ambiguousDecision = await host.preStepHandler!(
        { agent: { id: session.sessionId }, messages: duplicate },
        async () => ({ kind: "enter", messages: duplicate }),
      );
      expect(ambiguousDecision.messages).toEqual(duplicate);
      // A single match attaches the separate context message immediately before the prompt.
      const single = [makeClaimed()];
      const attached = await host.preStepHandler!(
        { agent: { id: session.sessionId }, messages: single },
        async () => ({ kind: "enter", messages: single }),
      );
      expect(attached.messages).toHaveLength(2);
      expect((attached.messages![0] as any).source.kind).toBe("agent-link-context");
      expect((attached.messages![0] as any).source.form).toBe("relay");
      expect((attached.messages![1] as any).id).toBe(single[0]!.id);
      // Already consumed: a later step/claim gets no duplicate context.
      const again = await host.preStepHandler!(
        { agent: { id: session.sessionId }, messages: single },
        async () => ({ kind: "enter", messages: single }),
      );
      expect(again.messages).toEqual(single);
      // Another session never receives another session's context, even with matching rpcId/text.
      const other = host.addSession({ title: "其他会话" });
      const wrongSession = await host.preStepHandler!(
        { agent: { id: other.sessionId }, messages: single },
        async () => ({ kind: "enter", messages: single }),
      );
      expect(wrongSession.messages).toEqual(single);
    } finally {
      await driver.close();
    }
  });

  it("rejects non-empty notes/history when context is unsupported and never falls back to agent.inject", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "no-context" });
    const driver = makeDriver(host, { context: false });
    try {
      expect(driver.capabilities.context).toBe(false);
      const result = await sendText(driver, targetOf(session), "nc-1", "只有正文", {
        notes: ["不许发送"],
        history: [{ role: "user", text: "旧", eventId: "1" }],
      });
      expect(result).toEqual({ status: "rejected", reason: "context-unsupported" });
      expect(host.promptCalls).toHaveLength(0);
      // Without subscribePreStep the default capability is false too.
      const noHook = createDshLinkDriver({
        scope: SCOPE,
        getSessionController: () => host.controller(),
        getWorkspaceRegistry: () => host.registry(),
        isTargetOccupied: () => false,
      });
      expect(noHook.capabilities.context).toBe(false);
      await noHook.close();
    } finally {
      await driver.close();
    }
  });

  it("rejects busy/archived/deleted/mismatched/occupied/writer-held sends and in-flight double sends without calling prompt", async () => {
    const host = new FakeHost();
    const busy = host.addSession({ title: "忙", running: true });
    const archived = host.addSession({ title: "归档", archived: true });
    const deleted = host.addSession({ title: "删" });
    const occupied = host.addSession({ title: "被占" });
    const free = host.addSession({ title: "空闲" });
    host.occupied.add(occupied.sessionId);
    const driver = makeDriver(host);
    host.emitDeleted([deleted.sessionId]);
    try {
      expect(await sendText(driver, targetOf(busy), "b-1", "x")).toEqual({ status: "rejected", reason: "target-busy" });
      expect(await sendText(driver, targetOf(archived), "b-2", "x")).toEqual({ status: "rejected", reason: "target-archived" });
      expect(await sendText(driver, targetOf(deleted), "b-3", "x")).toEqual({ status: "rejected", reason: "target-deleted" });
      expect(await sendText(driver, targetOf(occupied), "b-4", "x")).toEqual({ status: "rejected", reason: "target-busy" });
      expect(await driver.inspect(occupied.sessionId)).toEqual({ status: "busy" });
      const wrongScope = { ...SCOPE, workspace: "ws-other", nativeId: free.sessionId, title: "空闲" };
      expect(await sendText(driver, wrongScope, "b-5", "x")).toEqual({ status: "rejected", reason: "scope-mismatch" });
      expect(await sendText(driver, targetOf(free), "b-6", "   ")).toEqual({ status: "rejected", reason: "empty-input" });
      host.nextPromptError = Object.assign(new Error("writer held"), { code: "session/writer-held" });
      expect(await sendText(driver, targetOf(free), "b-7", "正文")).toEqual({ status: "rejected", reason: "target-busy" });
      expect(host.promptCalls).toHaveLength(1);

      // In-flight target: a second request is rejected; public inspect reports busy while ours runs.
      free.hold = "unclaimed";
      const driver2 = makeDriver(host, { turnTimeoutMs: 60, pollIntervalMs: 5 });
      const firstPromise = sendText(driver2, targetOf(free), "b-8", "占住");
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(await driver2.inspect(free.sessionId)).toEqual({ status: "busy" });
      const second = await sendText(driver2, targetOf(free), "b-9", "抢发");
      expect(second).toEqual({ status: "rejected", reason: "target-busy" });
      const first = await firstPromise;
      expect(first).toEqual({ status: "accepted", reason: "admitted-unclaimed" });
      expect(host.promptCalls.filter((call) => call.requestId === dshLinkHostRequestId("b-9"))).toHaveLength(0);
      await driver2.close();
    } finally {
      await driver.close();
    }
  });

  it("keeps an admitted request's unknown outcome uncertain and reconciles duplicates by the explicit host rpcId without resending", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "对账" });
    const driver = makeDriver(host);
    try {
      const target = targetOf(session);
      // Admission happened, then the transport failed: result is uncertain and kept pending.
      session.replies.push("已经生成的回复");
      host.admitThenThrow = true;
      const uncertain = await sendText(driver, target, "u-1", "第一句", { notes: ["上下文保留"] });
      expect(uncertain).toEqual({ status: "uncertain", reason: "send-result-unknown" });
      expect(host.promptCalls).toHaveLength(1);
      // The admitted turn completes; retrying the same requestId reconciles the existing turn without another prompt.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const reconciled = await sendText(driver, target, "u-1", "第一句", { notes: ["上下文保留"] });
      expect(reconciled.status).toBe("completed");
      expect(reconciled.reply).toBe("已经生成的回复");
      expect(host.promptCalls).toHaveLength(1);
      // Reusing the explicit request identity with DIFFERENT text is a conflict, never reconciled as the old request.
      const conflict = await sendText(driver, target, "u-1", "换了正文");
      expect(conflict).toEqual({ status: "uncertain", reason: "request-id-conflict" });
      expect(host.promptCalls).toHaveLength(1);

      // A non-matching plain user message never satisfies correlation.
      const plain = host.addSession({ title: "普通消息" });
      host.append(plain, "turn/start", { turn: 1 });
      host.append(plain, "user/message", {
        id: nextId("msg"), role: "user", content: [{ type: "text", text: "偶发同文" }], source: { kind: "user" },
      }, true);
      host.append(plain, "assistant/message", {
        turn: 1, step: 1, message: { id: nextId("amsg"), role: "assistant", content: [{ type: "text", text: "不归你" }], source: { kind: "model" } },
      }, true);
      host.append(plain, "turn/end", { turn: 1, reason: { kind: "completed" } });
      plain.nextTurn = 1;
      plain.replies.push("新回复");
      const sent = await sendText(driver, targetOf(plain), "u-2", "新输入");
      expect(sent).toMatchObject({ status: "completed", reply: "新回复" });
    } finally {
      await driver.close();
    }
  });

  it("reports turn errors as uncertain, keeps pending context out of unrelated input, and cleans on close", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "失败回合" });
    session.failTurn = "error";
    const driver = makeDriver(host);
    try {
      const target = targetOf(session);
      const failed = await sendText(driver, target, "f-1", "会失败", { notes: ["失败备注"] });
      expect(failed.status).toBe("uncertain");
      expect(failed.reason).toBe("turn-ended:error");
      expect(failed.eventId).toBeDefined();
      // Context attached to the failed turn, not left for the next message.
      await host.runOrdinaryUser(session, "下一位真实用户");
      expect(contextEvents(session).filter((event) => (event.data as any).source.linkRequestId === dshLinkHostRequestId("f-1"))).toHaveLength(1);

      // Unclaimed admission + close clears pending context; an ordinary turn afterwards stays clean.
      session.hold = "unclaimed";
      const pending = await sendText(driver, target, "f-2", "尚未被认领", { notes: ["不得泄漏"] });
      expect(pending).toEqual({ status: "accepted", reason: "admitted-unclaimed" });
      await driver.close();
      expect(host.preStepHandler).toBeUndefined();
      expect(host.deletedHandler).toBeUndefined();
      session.nextTurn = 100; // a later ordinary turn can only be claimed by the same fake
      await host.runOrdinaryUser(session, "普通消息");
      expect(contextEvents(session).filter((event) => (event.data as any).source.linkRequestId === dshLinkHostRequestId("f-2"))).toHaveLength(0);
      expect(await sendText(driver, target, "f-3", "关闭后")).toEqual({ status: "rejected", reason: "driver-closed" });
    } finally {
      await driver.close();
    }
  });

  it("observe reads passively and returns only real user/assistant text turns verbatim", async () => {
    const host = new FakeHost();
    const session = host.addSession({ title: "旁观" });
    const driver = makeDriver(host);
    try {
      const target = targetOf(session);
      session.replies.push("  真实回复\n第二行  ");
      await sendText(driver, target, "o-1", " 真实输入\n ", { notes: ["旁观不应看到备注"] });
      await host.runOrdinaryUser(session, "手动输入 😀");
      const promptCalls = host.promptCalls.length;
      const createCalls = host.createCalls.length;
      const renameCalls = host.renameCalls.length;
      const turns = await driver.observe(session.sessionId);
      expect(turns).toEqual([
        { role: "user", text: " 真实输入\n ", eventId: expect.any(String) },
        { role: "assistant", text: "  真实回复\n第二行  ", eventId: expect.any(String) },
        { role: "user", text: "手动输入 😀", eventId: expect.any(String) },
        { role: "assistant", text: "reply-2", eventId: expect.any(String) },
      ]);
      expect(turns.every((turn) => turn.role === "user" || turn.role === "assistant")).toBe(true);
      expect(host.promptCalls.length).toBe(promptCalls);
      expect(host.createCalls.length).toBe(createCalls);
      expect(host.renameCalls.length).toBe(renameCalls);
      // A non-matching id is unknown, and a removed session is not silently empty or deleted.
      host.sessions.delete(session.sessionId);
      await expect(driver.observe(session.sessionId)).rejects.toMatchObject({ code: "target-unknown" });
    } finally {
      await driver.close();
    }
  });

  it("rejects invalid scope at construction", () => {
    expect(() => createDshLinkDriver({
      scope: { ...SCOPE, app: "chatgpt" },
      getSessionController: () => null,
    })).toThrowError(AgentLinkDshError);
    expect(() => createDshLinkDriver({
      scope: { ...SCOPE, workspace: "" },
      getSessionController: () => null,
    })).toThrowError(AgentLinkDshError);
    expect(() => createDshLinkDriver({
      scope: SCOPE,
      getSessionController: () => null,
      context: true,
    })).toThrowError(/requires subscribePreStep/);
  });
});

/* ------------------------------------------------------------------ */
/* Real host source (built from DSH_SOURCE) + in-memory fixed replies   */
/* ------------------------------------------------------------------ */

const DSH_SOURCE = process.env.DSH_SOURCE;
if (!DSH_SOURCE) throw new Error("DSH_SOURCE environment variable is required");
const nativeImport = (specifier: string): Promise<any> => import(/* @vite-ignore */ specifier);
const hostDir = (relative: string): string => pathToFileURL(join(DSH_SOURCE, relative)).href;

class FixedReplyAdapter {
  public readonly requests: unknown[] = [];
  private readonly replies: string[];
  constructor(replies: string[]) {
    this.replies = replies;
  }
  async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model };
  }
  async *stream(options: unknown) {
    this.requests.push(options);
    const text = this.replies.shift() ?? "";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 1, outputTokens: text.length } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

async function buildRealHost(replies: string[]) {
  if (!existsSync(DSH_SOURCE)) throw new Error(`DSH_SOURCE does not exist: ${DSH_SOURCE}`);
  const dep = async (name: string) => await nativeImport(hostDir(`packages/core/agent-loop/node_modules/@deepseek-ai/${name}/lib/index.js`));
  const { Context, Service } = await dep("cordis");
  const llmModule = await dep("dsh-llm");
  const LlmRuntime = llmModule.default;
  const { LlmAdapter } = llmModule;
  const AgentRegistry = (await dep("dsh-agent")).default;
  const AgentLoop = (await nativeImport(hostDir("packages/core/agent-loop/lib/index.js"))).default;
  const SessionStore = (await dep("dsh-session-store")).default;
  const PersistedSessionDataService = (await dep("dsh-session-data-persisted")).default;
  const SessionProjectionRegistry = (await dep("dsh-session-projection")).default;
  const SystemPrompt = (await dep("dsh-system-prompt")).default;
  const ToolRuntime = (await dep("dsh-tools")).default;
  const NativeToolRegistry = await dep("dsh-tool-registry-native");
  const SessionController = (await nativeImport(hostDir("packages/api/session-controller/lib/index.js"))).default;
  const { SessionQueryEngine } = await nativeImport(hostDir("packages/session-query/session-query/lib/index.js"));
  const SessionTitle = (await nativeImport(hostDir("packages/session/session-title/lib/index.js"))).default;

  class FixedAdapter extends LlmAdapter {
    public readonly requests: unknown[] = [];
    constructor(private readonly script: string[]) {
      super();
    }
    async resolveModel(provider: string, model: string) {
      return { provider, id: model, name: model };
    }
    async *stream(options: unknown) {
      this.requests.push(options);
      const text = this.script.shift() ?? "";
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "usage", usage: { inputTokens: 1, outputTokens: text.length } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  class TestQuery extends SessionQueryEngine {
    async initialize() {
      return this[Service.init]();
    }
    searchSessions() {
      return Promise.reject(new Error("not configured"));
    }
    searchEvents() {
      return Promise.reject(new Error("not configured"));
    }
  }

  const ctx = new Context();
  await ctx.plugin(LlmRuntime);
  await ctx.plugin(SessionStore);
  await ctx.plugin(PersistedSessionDataService);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(NativeToolRegistry);
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(AgentLoop, {});
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 64, fallbackMaxBytes: 256, maxTitleBytes: 512 });

  const adapter = new FixedAdapter(replies);
  ctx.llm.registerAdapter(["mock"], adapter);
  const query = new TestQuery(ctx);
  await query.initialize();
  ctx.provide("typert", {
    lookups: { configure: () => () => {} },
    contexts: { configureHost: () => () => {} },
    resources: { register: () => () => {} },
  });
  ctx.provide("typertGateway", { getPendingRemoteEvents: () => [] });
  ctx.provide("remoteAccess", { allows: () => true });
  ctx.provide("agentDefaultModel", {
    currentSelection: () => ({ provider: "mock", model: "mock" }),
    saveSelection: async () => {},
  });
  ctx.provide("attachments", {
    imageLimits: { maxCount: 4, maxBytes: 1, maxTotalBytes: 1, maxDimension: 1, mediaTypes: [] },
    admitPromptContent: async (content: unknown[]) => content,
  });
  ctx.provide("fileUploads", {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit: () => {}, [Symbol.dispose]: () => {} }),
    retirePrompt: () => {},
  });
  const sessionIds: string[] = [];
  const archivedSessionIds: string[] = [];
  const workspace = {
    id: "ws-real",
    defaultEnvironmentId: "env-real",
    title: "Real",
    mainDir: "/real/workspace",
    sessionIds,
    attachSession: async (sessionId: string) => {
      if (!sessionIds.includes(sessionId)) sessionIds.unshift(sessionId);
    },
    getSessionHeaders: () => [],
  };
  ctx.provide("workspaceRegistry", {
    archivedSessionIds,
    get: (id: string) => (id === workspace.id ? workspace : undefined),
    list: () => [workspace],
    environments: { mainDirectory: (id: string) => (id === workspace.defaultEnvironmentId ? workspace.mainDir : "") },
    resolveByPath: async () => workspace,
    findByMainDirectory: async () => [workspace],
    resolveBySession: () => workspace,
  });
  const controller = new SessionController(ctx, {});
  await controller[Service.init]();
  return {
    ctx,
    controller,
    adapter,
    adapterCtor: LlmAdapter,
    workspace,
    sessionIds,
    archivedSessionIds,
  };
}

describe("agent-link-dsh driver (real DSH 0.4.0-rc.1 SessionController + real AgentLoop + fixed in-memory model)", () => {
  it("runs create/rename/list/inspect/first-turn/context/continuation against real host source and never treats disposal as deletion", async () => {
    const ctxHost = await (async () => {
      // Fixed replies for two sends.
      return await buildRealHost(["  真实回复一\n", "真实回复二"]);
    })();
    const { ctx, controller, workspace } = ctxHost;
    const driver = createDshLinkDriver({
      scope: { app: "dsh", deviceId: "dev-real", profileId: "prof-real", workspace: "ws-real" },
      getSessionController: () => controller,
      getWorkspaceRegistry: () => ctx.workspaceRegistry,
      canAccessSession: (id) => ctx.remoteAccess.allows({ kind: "session", id }),
      wasDeleted: () => false,
      subscribeSessionDeleted: (handler) => ctx.on("workspace/session-deleted", ({ sessionIds }: { sessionIds: readonly string[] }) => handler(sessionIds)),
      subscribePreStep: (handler) => ctx.on("agent/pre-step", handler as never),
      isTargetOccupied: () => false,
      context: true,
      turnTimeoutMs: 5000,
      pollIntervalMs: 10,
      requestTimeoutMs: 5000,
    });
    try {
      const created = await driver.create({ title: "  真实会话  ", requestId: "real-create-1" });
      expect(created.app).toBe("dsh");
      expect(created.workspace).toBe("ws-real");
      expect(created.title).toBe("真实会话");
      expect(created.nativeId).toMatch(/^session-/);
      const listed = await driver.list("真实");
      expect(listed.complete).toBe(true);
      expect(listed.targets.map((target) => target.nativeId)).toEqual([created.nativeId]);
      expect(await driver.inspect(created.nativeId)).toEqual({ status: "ready", target: created });
      // Creation must not emit a prompt or any placeholder user message.
      expect(ctxHost.adapter.requests).toHaveLength(0);
      expect(workspace.sessionIds).toContain(created.nativeId);

      const firstText = "  首轮原文  两格\n第二行 `反引号` 😀\n";
      const first = await driver.send({
        target: created,
        requestId: "real-send-1",
        text: firstText,
        notes: ["  真实备注  ", "第二条"],
        history: [{ role: "user", text: " 旧对话 ", eventId: "1" }],
      });
      expect(first.status).toBe("completed");
      expect(first.reply).toBe("  真实回复一\n");
      expect(ctxHost.adapter.requests).toHaveLength(1);
      const events1 = await controller.events({
        address: { kind: "session", sessionId: created.nativeId },
        maxMessages: 100,
      }, new AbortController().signal);
      const rawEvents1 = events1.records.map((record: any) => record.event);
      const userEvents1 = rawEvents1.filter((event: any) => event.type === "user/message");
      const contextEvents1 = userEvents1.filter((event: any) => event.data.source.kind === "agent-link-context");
      const promptEvents1 = userEvents1.filter((event: any) => event.data.source.kind === "user");
      expect(contextEvents1).toHaveLength(2);
      expect(contextEvents1.map((event: any) => event.data.source.form)).toEqual(["recall", "relay"]);
      expect(promptEvents1).toHaveLength(1);
      expect(promptEvents1[0].data.source.rpcId).toBe(dshLinkHostRequestId("real-send-1"));
      expect(promptEvents1[0].data.content).toEqual([{ type: "text", text: firstText }]);
      // Context is durable and separate; the prompt event itself stays raw.
      expect(contextEvents1.some((event: any) => String(event.data.content[0].text).includes("  真实备注  "))).toBe(true);
      const assistantEvents1 = rawEvents1.filter((event: any) => event.type === "assistant/message");
      expect(assistantEvents1[assistantEvents1.length - 1].data.message.content[0].text).toBe("  真实回复一\n");

      // Continuation in the same native session.
      const second = await driver.send({
        target: created,
        requestId: "real-send-2",
        text: "第二轮  原文\n",
        notes: [],
        history: [],
      });
      expect(second.status).toBe("completed");
      expect(second.reply).toBe("真实回复二");
      expect(ctxHost.adapter.requests).toHaveLength(2);
      const observed = await driver.observe(created.nativeId);
      expect(observed).toEqual([
        { role: "user", text: firstText, eventId: expect.any(String) },
        { role: "assistant", text: "  真实回复一\n", eventId: expect.any(String) },
        { role: "user", text: "第二轮  原文\n", eventId: expect.any(String) },
        { role: "assistant", text: "真实回复二", eventId: expect.any(String) },
      ]);

      // Authoritative deletion event injection flips the state for the bound native id.
      await ctx.parallel("workspace/session-deleted", { sessionIds: [created.nativeId] });
      await expect(driver.inspect(created.nativeId)).resolves.toEqual({ status: "deleted" });

      // Dispose a separate live agent through the real registry: session/disposed
      // (api-session/removed) is a live-registry removal, NOT deletion.
      const handle = await ctx.agents.create({
        sessionId: "session-disposed-not-deleted",
        agentOptions: { provider: "mock", model: "mock" },
        meta: { cwd: workspace.mainDir },
      });
      workspace.sessionIds.unshift(handle.agent.id);
      await expect(driver.inspect(handle.agent.id)).resolves.toMatchObject({ status: "ready" });
      await handle.dispose();
      expect(ctx.sessions.get(handle.agent.id)).toBeUndefined();
      const inspectAfterDispose = await driver.inspect(handle.agent.id);
      expect(inspectAfterDispose.status).not.toBe("deleted");
      expect(["unknown", "offline", "ready"]).toContain(inspectAfterDispose.status);
    } finally {
      await driver.close();
      try { await ctx.fiber.dispose(); } catch { /* already disposed */ }
    }
  });
});
