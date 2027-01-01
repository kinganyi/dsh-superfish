/**
 * Lifecycle review tests: return-to-self bind semantics and host/runtime shutdown races.
 *
 * Offline synthetic only: temporary SQLite files migrated from a fresh schema, a synthetic
 * session controller and an injected synthetic DSH driver factory with deferred gates and
 * close counters. No real application, account, session, database, network or credentials
 * are touched. Real HTTP routing is exercised through `tryHandleAgentLinkRoutes` with a
 * synthetic route context and the real host assembly route ports.
 */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  LinkApp,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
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
import type {
  DshLinkDriverOptions,
  DshLinkSessionControllerLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-28T00:00:00.000Z";

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
const originalEnv = new Map<string, string | undefined>();
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENT_?LINK|SUPERFISH_AGENT_LINK)/i.test(key)) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  for (const key of ["DSH_HOME", "CODEX_HOME"] as const) {
    originalEnv.set(key, process.env[key]);
  }
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-lifecycle-"));
  const dshHome = join(root, "dsh-home");
  const codexHome = join(root, "codex-home");
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  process.env.DSH_HOME = dshHome;
  process.env.CODEX_HOME = codexHome;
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
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  originalEnv.clear();
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-lifecycle-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Synthetic fixtures                                                                        */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++wsSeq}`);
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
    status: "idle",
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

function createFakeHostContext(): HostContextLike {
  const handlers = new Map<string, Array<{ listener: (...args: unknown[]) => unknown }>>();
  const services = new Map<string, unknown>([
    ["tools", { include: () => () => {} }],
    ["systemPrompt", { context: () => () => {} }],
    ["agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null }],
  ]);
  return {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void {
      const list = handlers.get(event) ?? [];
      const entry = { listener };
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
  } as unknown as HostContextLike;
}

function createController(seeds: Array<{ sessionId: string; cwd: string; title: string }>): DshLinkSessionControllerLike {
  const sessions = new Map<string, { sessionId: string; cwd: string; title: string }>();
  for (const seed of seeds) sessions.set(seed.sessionId, { ...seed });
  let created = 0;
  return {
    async list(): Promise<unknown> {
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
    async create(request: Record<string, unknown>): Promise<unknown> {
      created += 1;
      const sessionId = `created-session-${created}`;
      const cwd = typeof request.cwd === "string" && request.cwd.length > 0 ? request.cwd : root;
      sessions.set(sessionId, { sessionId, cwd, title: "" });
      return { sessionId };
    },
    async rename(request: { sessionId: string; title: string }): Promise<unknown> {
      const session = sessions.get(request.sessionId);
      if (!session) throw Object.assign(new Error("session not found"), { code: "session/not-found" });
      session.title = request.title;
      return { title: request.title };
    },
    async prompt(): Promise<unknown> {
      return { accepted: true };
    },
    async state(): Promise<unknown> {
      return { running: false, queue: [] };
    },
    async events(): Promise<unknown> {
      return { records: [], hasMore: false };
    },
  };
}

interface SyntheticDriverProbe {
  readonly scope: LinkScope;
  readonly driver: LinkDriver;
  listCalls: number;
  inspectCalls: string[];
  observeCalls: string[];
  sendCalls: number;
  closeCalls: number;
}

interface SyntheticControl {
  listEntered: (() => void) | null;
  listGate: (() => Promise<void>) | null;
  observeEntered: (() => void) | null;
  observeGate: (() => Promise<LinkTurn[]>) | null;
  observeError: Error | null;
  closeError: Error | null;
}

function makeSyntheticDshFactory(): {
  created: SyntheticDriverProbe[];
  control: SyntheticControl;
  factory: (options: DshLinkDriverOptions) => LinkDriver;
} {
  const created: SyntheticDriverProbe[] = [];
  const control: SyntheticControl = {
    listEntered: null,
    listGate: null,
    observeEntered: null,
    observeGate: null,
    observeError: null,
    closeError: null,
  };
  const defaultTurns: LinkTurn[] = [
    { role: "user", text: "合成目标上一条输入", eventId: "evt-turn-u1" },
    { role: "assistant", text: "合成目标上一条回复", eventId: "evt-turn-a1" },
  ];
  const factory = (driverOptions: DshLinkDriverOptions): LinkDriver => {
    const scope = driverOptions.scope;
    const probe: SyntheticDriverProbe = {
      scope,
      driver: null as unknown as LinkDriver,
      listCalls: 0,
      inspectCalls: [],
      observeCalls: [],
      sendCalls: 0,
      closeCalls: 0,
    };
    const capabilities: LinkCapabilities = {
      tiers: { sidebar: "available", background: "available", task: "unknown", connector: "unsupported" },
      create: true,
      resume: true,
      context: true,
      observe: true,
    };
    const driver: LinkDriver = {
      scope,
      capabilities,
      async list(_query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
        probe.listCalls += 1;
        if (control.listGate !== null) {
          control.listEntered?.();
          await control.listGate();
        }
        return {
          targets: [{ ...scope, nativeId: "native-A", title: "合成目标甲" }],
          complete: true,
        };
      },
      async inspect(nativeId: string) {
        probe.inspectCalls.push(nativeId);
        return {
          status: "ready" as const,
          target: {
            ...scope,
            nativeId,
            title: nativeId === "native-A" ? "合成目标甲" : "合成目标乙",
          },
        };
      },
      async create(input: { title: string; requestId: string }) {
        return { ...scope, nativeId: "native-created", title: input.title };
      },
      async send(_input: {
        target: LinkTarget;
        requestId: string;
        text: string;
        history: LinkTurn[];
        notes: string[];
        model?: string;
      }): Promise<LinkResult> {
        probe.sendCalls += 1;
        return { status: "completed", reply: "合成回复", eventId: "evt-reply-1" };
      },
      async observe(nativeId: string): Promise<LinkTurn[]> {
        probe.observeCalls.push(nativeId);
        if (control.observeError !== null) throw control.observeError;
        if (control.observeGate !== null) {
          control.observeEntered?.();
          return await control.observeGate();
        }
        return defaultTurns;
      },
      async close(): Promise<void> {
        probe.closeCalls += 1;
        if (control.closeError !== null) throw control.closeError;
      },
    };
    probe.driver = driver;
    created.push(probe);
    return driver;
  };
  return { created, control, factory };
}

interface Reply {
  readonly status: number;
  readonly ok: boolean;
  readonly data: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
}

function makeHttpCaller(ports: AgentLinkRoutePorts) {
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
            error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者访问与操作" },
          });
          return false;
        }
        return true;
      },
      panelAttribution: (owner: boolean, actorId: string, delegationRef?: string | null) =>
        panelAttribution(owner, actorId, delegationRef),
    } as unknown as RouteContext;
    const handled = await tryHandleAgentLinkRoutes(rctx, ports);
    return { handled, reply: replies[replies.length - 1] as Reply | undefined };
  };
}

interface LifecycleFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly assembly: AgentLinkHostAssembly;
  readonly synth: ReturnType<typeof makeSyntheticDshFactory>;
  readonly callHttp: ReturnType<typeof makeHttpCaller>;
  readonly bindPort: (input: Record<string, unknown>) => Promise<{ binding: any }>;
}

function createFixture(tag: string): LifecycleFixture {
  const workspace = newWorkspace(tag);
  const db = freshDb();
  const sessions = [sessionView("sess-1", "host-1", workspace)];
  const controller = createController([
    { sessionId: "native-A", cwd: workspace, title: "合成目标甲" },
    { sessionId: "native-B", cwd: workspace, title: "合成目标乙" },
  ]);
  const synth = makeSyntheticDshFactory();
  const discover: LinkDiscovery[] = APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
  }));
  const assembly = createAgentLinkHostAssembly({
    ctx: createFakeHostContext(),
    controlDb: db,
    engine: makeEngine(sessions),
    getSessionController: () => controller,
    drivers: {
      createDshDriver: (driverOptions) => synth.factory(driverOptions),
      discoverMetadata: async () => discover,
    },
  });
  cleanups.push(() => assembly.dispose());
  const callHttp = makeHttpCaller(assembly.routePorts);
  const bindPort = assembly.routePorts.bind as unknown as (input: Record<string, unknown>) => Promise<{ binding: any }>;
  return { db, workspace, assembly, synth, callHttp, bindPort };
}

async function probeDshScope(f: LifecycleFixture): Promise<LinkScope> {
  const probed = await f.assembly.runtime.handle.probe({
    deviceId: "local",
    app: "dsh",
    sessionUid: "sess-1",
  });
  const scope = probed.entries.find((entry) => entry.app === "dsh")?.scope ?? null;
  if (!scope) throw new Error("DSH probe did not return a verified scope");
  return scope;
}

async function bindDshViaPort(
  f: LifecycleFixture,
  scope: LinkScope,
  patch: Record<string, unknown> = {},
): Promise<{ binding: any }> {
  return await f.bindPort({
    sessionUid: "sess-1",
    expectedGeneration: null,
    deviceId: "local",
    app: "dsh",
    profileId: scope.profileId,
    workspace: scope.workspace,
    nativeId: "native-A",
    title: "合成目标甲",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    ...patch,
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/* ----------------------------------------------------------------------------------------- */
/* 1. routePorts.bind(self) semantics                                                        */
/* ----------------------------------------------------------------------------------------- */

describe("回本体 bind(self) 与 HTTP/运行时一致", () => {
  it("routePorts.bind(self) 合法回本体返回 {binding:null}，持久状态 unbound/代次递增/turns 清除，已解绑重复幂等，陈旧拒绝且不变库", async () => {
    const f = createFixture("self-port");
    const scope = await probeDshScope(f);
    const bound = await bindDshViaPort(f, scope);
    expect(bound.binding).toMatchObject({ generation: 1, status: "ready", nativeId: "native-A", title: "合成目标甲" });

    const marker = "回本体留存标记-4a7c";
    f.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, created_at) VALUES (?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "user", marker, "evt-self-1", TS);
    const bindingSnap = () => f.db.prepare(
      "SELECT status, generation, native_id AS nativeId, title, keep_context AS keepContext FROM sf_agent_link_bindings WHERE session_uid = ?",
    ).get("sess-1");
    const turnsCount = () => Number(f.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_agent_link_turns WHERE session_uid = ?",
    ).get("sess-1")?.n);
    const targetsCount = () => Number(f.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_agent_link_targets WHERE session_uid = ?",
    ).get("sess-1")?.n);
    expect(turnsCount()).toBe(1);

    // Before the fix the host threw UNKNOWN after the persistent unbind already succeeded.
    const self = await f.bindPort({ sessionUid: "sess-1", expectedGeneration: 1, mode: "self" });
    expect(self).toEqual({ binding: null });
    expect(bindingSnap()).toMatchObject({
      status: "unbound",
      generation: 2,
      nativeId: null,
      title: "",
      keepContext: 0,
    });
    expect(turnsCount()).toBe(0);
    expect(targetsCount()).toBe(0);
    expect(JSON.stringify(self)).not.toContain(marker);
    expect(await f.assembly.routePorts.binding!({ sessionUid: "sess-1" })).toEqual({ binding: null });

    // Repeating self on the already-unbound tombstone with its current generation is idempotent.
    const again = await f.bindPort({ sessionUid: "sess-1", expectedGeneration: 2, mode: "self" });
    expect(again).toEqual({ binding: null });
    expect(bindingSnap()).toMatchObject({ status: "unbound", generation: 2, nativeId: null });
    expect(turnsCount()).toBe(0);

    // Stale old generation and null (0) on the tombstone are rejected without touching storage.
    const unchanged = { binding: bindingSnap(), turns: turnsCount(), targets: targetsCount() };
    await expect(f.bindPort({ sessionUid: "sess-1", expectedGeneration: 1, mode: "self" }))
      .rejects.toMatchObject({ code: "STALE_BINDING" });
    expect({ binding: bindingSnap(), turns: turnsCount(), targets: targetsCount() }).toEqual(unchanged);
    await expect(f.bindPort({ sessionUid: "sess-1", expectedGeneration: null, mode: "self" }))
      .rejects.toMatchObject({ code: "STALE_BINDING" });
    expect({ binding: bindingSnap(), turns: turnsCount(), targets: targetsCount() }).toEqual(unchanged);
  });

  it("HTTP /bind self 与 routePorts.bind self 语义一致；活跃绑定 null 不绕过 CAS；普通 bind 无效仍不假成功", async () => {
    const f = createFixture("self-http");
    const scope = await probeDshScope(f);
    const bound = await bindDshViaPort(f, scope);
    expect(bound.binding).toMatchObject({ generation: 1, status: "ready", nativeId: "native-A" });
    const bindingSnap = () => f.db.prepare(
      "SELECT status, generation, native_id AS nativeId, title FROM sf_agent_link_bindings WHERE session_uid = ?",
    ).get("sess-1");
    const beforeActive = { binding: bindingSnap() };

    // expectedGeneration null maps to 0 and must not detach a live generation.
    await expect(f.bindPort({ sessionUid: "sess-1", expectedGeneration: null, mode: "self" }))
      .rejects.toMatchObject({ code: "STALE_BINDING" });
    expect({ binding: bindingSnap() }).toEqual(beforeActive);

    // Stale HTTP /bind self and direct routePorts.bind self both reject, storage unchanged.
    const staleHttp = await f.callHttp("POST", "/agent-links/bind", {
      sessionUid: "sess-1", expectedGeneration: 99, mode: "self",
    });
    expect(staleHttp.reply?.status).toBe(409);
    expect(staleHttp.reply?.error?.code).toBe("AGENT_LINK_STALE_BINDING");
    await expect(f.bindPort({ sessionUid: "sess-1", expectedGeneration: 99, mode: "self" }))
      .rejects.toMatchObject({ code: "STALE_BINDING" });
    expect({ binding: bindingSnap() }).toEqual(beforeActive);

    // Ordinary bind with invalid profileId/workspace/fields is never reported as success.
    await expect(bindDshViaPort(f, scope, { profileId: "wrong-profile", nativeId: "native-B", title: "错误身份" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(f.bindPort({ sessionUid: "sess-1", expectedGeneration: null, mode: "command" }))
      .rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect({ binding: bindingSnap() }).toEqual(beforeActive);

    // Host guard keeps rejecting a non-self null binding result from a faulty/unexpected runtime.
    const handle = f.assembly.runtime.handle as unknown as { bind: (...args: unknown[]) => Promise<{ binding: null }> };
    const originalBind = handle.bind;
    handle.bind = async () => ({ binding: null });
    try {
      await expect(bindDshViaPort(f, scope, { nativeId: "native-B", title: "普通绑定" }))
        .rejects.toMatchObject({ code: "TARGET_UNKNOWN" });
      const selfNull = await f.bindPort({ sessionUid: "sess-1", expectedGeneration: 1, mode: "self" });
      expect(selfNull).toEqual({ binding: null });
    } finally {
      handle.bind = originalBind;
    }
    expect({ binding: bindingSnap() }).toEqual(beforeActive);

    // HTTP /bind mode:self succeeds and matches routePorts.bind self's {binding:null} result.
    const okHttp = await f.callHttp("POST", "/agent-links/bind", {
      sessionUid: "sess-1", expectedGeneration: 1, mode: "self",
    });
    expect(okHttp.reply?.status).toBe(200);
    expect(okHttp.reply?.ok).toBe(true);
    expect(okHttp.reply?.data).toEqual({ binding: null });
    expect(bindingSnap()).toMatchObject({ status: "unbound", generation: 2, nativeId: null });
    expect(await f.assembly.routePorts.binding!({ sessionUid: "sess-1" })).toEqual({ binding: null });
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Host/runtime dispose lifecycle                                                         */
/* ----------------------------------------------------------------------------------------- */

describe("总装 dispose 与驱动租约生命周期", () => {
  it("在途 observe 持有租约时 dispose 等待其安全完成、不提前 close、不双关；并发/重复 dispose 返回同一 Promise；关闭后拒绝新操作", async () => {
    const f = createFixture("dispose-observe");
    const scope = await probeDshScope(f);
    const bound = await bindDshViaPort(f, scope);
    expect(bound.binding).toMatchObject({ generation: 1, status: "ready" });
    const verifyDriver = f.synth.created[0]!;
    const runtimeDriver = f.synth.created.at(-1)!;
    expect(f.synth.created).toHaveLength(2);
    expect(verifyDriver.closeCalls).toBe(1); // probe's temporary verification driver
    expect(runtimeDriver.closeCalls).toBe(0);

    const entered = deferred<void>();
    const gate = deferred<LinkTurn[]>();
    f.synth.control.observeEntered = () => entered.resolve();
    f.synth.control.observeGate = () => gate.promise;
    const observeP = f.assembly.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    await entered.promise;
    expect(runtimeDriver.observeCalls).toEqual(["native-A"]);

    const firstDispose = f.assembly.dispose();
    const secondDispose = f.assembly.dispose();
    expect(secondDispose).toBe(firstDispose);
    expect(f.assembly.runtime.closed).toBe(true);
    let disposedSettled = false;
    void firstDispose.then(() => { disposedSettled = true; }, () => { disposedSettled = true; });
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The in-flight observe still holds its lease: dispose must not finish or close early.
    expect(disposedSettled).toBe(false);
    expect(runtimeDriver.closeCalls).toBe(0);

    // New operations after close starts are rejected immediately, before dispose resolves.
    await expect(f.assembly.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "closed-request", text: "关闭后不应发送",
    })).toEqual({ status: "rejected", reason: "closed" });
    expect(f.assembly.runtime.resolveSendBinding("host-1")).toBeNull();
    expect(() => f.assembly.runtime.addCleanup(() => {})).toThrowError(/已关闭/);

    const turns: LinkTurn[] = [{ role: "user", text: "在途观察结果", eventId: "evt-observe-1" }];
    gate.resolve(turns);
    await expect(observeP).resolves.toEqual({ turns });
    await secondDispose;
    expect(runtimeDriver.closeCalls).toBe(1);
    expect(f.synth.created.every((probe) => probe.closeCalls === 1)).toBe(true);
    expect(f.assembly.dispose()).toBe(firstDispose);
    await f.assembly.dispose();
    expect(runtimeDriver.closeCalls).toBe(1);
    const registered = (f.assembly.service as unknown as { drivers?: Map<string, unknown> }).drivers;
    expect(registered?.size ?? 0).toBe(0);
    await expect(f.assembly.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("在途 observe 失败时 dispose 仍等待租约释放并恰好关闭一次，不吞失败状态", async () => {
    const f = createFixture("dispose-observe-fail");
    const scope = await probeDshScope(f);
    await bindDshViaPort(f, scope);
    const runtimeDriver = f.synth.created.at(-1)!;
    const entered = deferred<void>();
    const gate = deferred<LinkTurn[]>();
    f.synth.control.observeEntered = () => entered.resolve();
    f.synth.control.observeGate = () => gate.promise;
    const observeP = f.assembly.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    await entered.promise;
    const disposing = f.assembly.dispose();
    let settled = false;
    void disposing.then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(runtimeDriver.closeCalls).toBe(0);

    gate.reject(new Error("synthetic observe failure"));
    await expect(observeP).rejects.toMatchObject({ code: "UNKNOWN", message: "OBSERVE_UNKNOWN" });
    await disposing;
    expect(runtimeDriver.closeCalls).toBe(1);
    expect(f.synth.created.every((probe) => probe.closeCalls === 1)).toBe(true);
  });

  it("驱动 close 抛错不吞异常：仍完成其余清理并汇总为 AggregateError，重复 dispose 返回同一失败且不重关", async () => {
    const f = createFixture("dispose-close-fail");
    const scope = await probeDshScope(f);
    await bindDshViaPort(f, scope);
    const runtimeDriver = f.synth.created.at(-1)!;
    f.synth.control.closeError = new Error("synthetic driver close failure");
    const first = f.assembly.dispose();
    const second = f.assembly.dispose();
    expect(second).toBe(first);
    await expect(first).rejects.toMatchObject({ name: "AggregateError" });
    expect(runtimeDriver.closeCalls).toBe(1);
    expect(f.synth.created.every((probe) => probe.closeCalls === 1)).toBe(true);
    expect(f.assembly.runtime.closed).toBe(true);
    await expect(f.assembly.dispose()).rejects.toMatchObject({ name: "AggregateError" });
    expect(runtimeDriver.closeCalls).toBe(1);
    await expect(f.assembly.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("关闭后晚到的 probe 核验结果被拒绝且不保存选择、不注册驱动、不复活晚到数据", async () => {
    const f = createFixture("dispose-late-probe");
    const entered = deferred<void>();
    const gate = deferred<void>();
    f.synth.control.listEntered = () => entered.resolve();
    f.synth.control.listGate = () => gate.promise;
    const probeP = f.assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
    });
    await entered.promise;
    const disposing = f.assembly.dispose();
    let probeSettled = false;
    void probeP.then(() => { probeSettled = true; }, () => { probeSettled = true; });
    await disposing;
    expect(probeSettled).toBe(false);

    gate.resolve();
    await expect(probeP).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(f.synth.created[0]!.closeCalls).toBe(1);
    const row = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get();
    expect(row).toBeUndefined();
    await expect(f.assembly.runtime.handle.probe({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const registered = (f.assembly.service as unknown as { drivers?: Map<string, unknown> }).drivers;
    expect(registered?.size ?? 0).toBe(0);
  });
});
