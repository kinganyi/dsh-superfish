/**
 * Agent Link host assembly tests for the three ACP apps (antigravity / workbuddy / zcode).
 *
 * Everything runs against temporary SQLite files, a synthetic host session view and an
 * in-memory fake ACP pool/client. No real ACP CLI, account, credential, model or network
 * call is made: the only real pieces are the assembly, runtime, service and ACP driver.
 */
import { createHash } from "node:crypto";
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
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  LinkApp,
  LinkDiscovery,
  LinkScope,
} from "../src/shared/agent-link.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AcpClientPoolLike,
  type AcpLaunchResolver,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import type {
  AcpLaunch,
  AcpSessionListPage,
  PersistentAcpClient,
} from "../src/host/acp-prototype/PersistentAcpClientPool.ts";
import type { AgentLinkLocalConnectorsConfig } from "../src/host/adapters/agent-link-local-connectors.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-28T00:00:00.000Z";

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-acp-host-"));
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-acp-host-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Host fixtures (synthetic sessions / SQLite / host context)                                 */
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

type Listener = (...args: unknown[]) => unknown;

interface FakeHostContext {
  readonly ctx: HostContextLike;
  readonly handlers: Map<string, Array<{ listener: Listener; options?: unknown }>>;
  readonly services: Map<string, unknown>;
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
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  };
  return { ctx, handlers, services };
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

function acpDiscovery(accountDir: string): LinkDiscovery[] {
  return fakeDiscovery({
    antigravity: { installed: true, dataDir: accountDir, detail: "合成发现：antigravity" },
    workbuddy: { installed: true, dataDir: accountDir, detail: "合成发现：workbuddy" },
    zcode: { installed: true, dataDir: accountDir, detail: "合成发现：zcode" },
  });
}

type DiscoveryFn = (selections: Record<string, { installDir?: string; dataDir?: string } | undefined>) => LinkDiscovery[];

interface FixtureOptions {
  tag: string;
  /** Reuse one persistent SQLite database to model a fresh-process cold start. */
  db?: SqlDatabase;
  workspace?: string;
  discovery?: DiscoveryFn;
  acpPool?: AcpClientPoolLike;
  acpLaunchResolver?: AcpLaunchResolver;
  localConnectors?: AgentLinkLocalConnectorsConfig;
}

interface HostFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly assembly: AgentLinkHostAssembly;
  readonly host: FakeHostContext;
}

function createFixture(options: FixtureOptions): HostFixture {
  const workspace = options.workspace ?? newWorkspace(options.tag);
  const db = options.db ?? freshDb();
  const sessions = [sessionView("sess-1", "host-1", workspace), sessionView("sess-2", "host-2", workspace)];
  const engine = makeEngine(sessions);
  const host = createFakeHostContext();
  const discovery: DiscoveryFn = options.discovery ?? (() => fakeDiscovery());
  const assembly = createAgentLinkHostAssembly({
    ctx: host.ctx,
    controlDb: db,
    engine,
    getSessionController: () => null,
    drivers: {
      discoverMetadata: async (selections) => discovery(
        selections as Record<string, { installDir?: string; dataDir?: string } | undefined>,
      ),
      ...(options.acpPool !== undefined ? { acpPool: options.acpPool } : {}),
      ...(options.acpLaunchResolver !== undefined ? { acpLaunchResolver: options.acpLaunchResolver } : {}),
    },
    ...(options.localConnectors !== undefined ? { localConnectors: options.localConnectors } : {}),
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, assembly, host };
}

function entryOf(
  result: { entries: Array<{ app: LinkApp; scope: LinkScope | null; capabilities: { tiers: Record<string, string>; create: boolean; resume: boolean; context: boolean; observe: boolean }; detail: string }> },
  app: LinkApp,
) {
  const entry = result.entries.find((item) => item.app === app);
  if (!entry) throw new Error(`missing catalog entry ${app}`);
  return entry;
}

function expectedAcpProfileId(app: LinkApp, accountDir: string): string {
  let real = accountDir;
  try {
    real = realpathSync(accountDir);
  } catch {
    /* keep the lexical path */
  }
  real = real.replace(/[\\/]+$/, "");
  if (process.platform === "win32") real = real.toLowerCase();
  return `acpp_${createHash("sha256").update(`acp-profile\0${app}\0${real}`).digest("hex").slice(0, 40)}`;
}

/* ----------------------------------------------------------------------------------------- */
/* In-memory fake ACP pool / client                                                           */
/* ----------------------------------------------------------------------------------------- */

type FakeTurn = { role: "user" | "assistant"; text: string };

interface FakeAcpBehavior {
  agentName?: string;
  agentVersion?: string;
  agentInfo?: { name: string; version: string } | null;
  /** Optional acquire failure (e.g. offline/process not started), thrown before any client exists. */
  acquireError?: unknown;
  agentCapabilities?: Record<string, unknown> | null;
  allowOnce?: number;
  listError?: { code: number; message: string };
  sessions?: Array<{ sessionId: string; cwd: string; title?: string }>;
  histories?: Record<string, FakeTurn[]>;
  promptReply?: (text: string) => { text: string; stopReason: string };
  prompts?: Array<{ sessionId: string; text: string }>;
}

interface FakeAcpClientBundle {
  client: PersistentAcpClient;
  histories: Map<string, FakeTurn[]>;
  prompts: Array<{ sessionId: string; text: string }>;
}

function makeFakeAcpClient(behavior: FakeAcpBehavior, workspace: string): FakeAcpClientBundle {
  const sessions = (behavior.sessions ?? [
    { sessionId: "acp-native-1", cwd: workspace, title: "合成目标一" },
    { sessionId: "acp-native-2", cwd: workspace, title: "合成目标二" },
  ]).map((session) => ({ ...session }));
  const histories = new Map<string, FakeTurn[]>();
  for (const session of sessions) {
    histories.set(session.sessionId, (behavior.histories?.[session.sessionId] ?? []).map((turn) => ({ ...turn })));
  }
  const prompts: Array<{ sessionId: string; text: string }> = behavior.prompts ?? [];
  let seq = 0;

  async function promptFn(sessionId: string, text: string): Promise<{ text: string; stopReason: string }> {
    prompts.push({ sessionId, text });
    const result = behavior.promptReply
      ? behavior.promptReply(text)
      : { text: `回复:${text}`, stopReason: "end_turn" };
    if (result.stopReason === "end_turn") {
      const history = histories.get(sessionId) ?? [];
      history.push({ role: "user", text });
      history.push({ role: "assistant", text: result.text });
      histories.set(sessionId, history);
    }
    return result;
  }

  const initializedAgentInfo = behavior.agentInfo === undefined
    ? {
        name: behavior.agentName ?? "agy-acp",
        version: behavior.agentVersion ?? "1.0.0",
      }
    : behavior.agentInfo;

  const rawClient = {
    key: "fake-acp-client",
    initialized: {
      protocolVersion: 1,
      agentInfo: initializedAgentInfo,
      agentCapabilities: behavior.agentCapabilities === null
        ? null
        : behavior.agentCapabilities ?? { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    },
    permissions: { allow_once: behavior.allowOnce ?? 0, reject_once: 0, cancelled: 0 },
    async newSession(cwd: string): Promise<string> {
      seq += 1;
      const sessionId = `acp-new-${seq}`;
      sessions.push({ sessionId, cwd });
      histories.set(sessionId, []);
      return sessionId;
    },
    async listSessions(input: { cwd?: string; cursor?: string | null } = {}): Promise<AcpSessionListPage> {
      if (behavior.listError) {
        throw Object.assign(new Error(behavior.listError.message), { code: behavior.listError.code });
      }
      const cwd = typeof input.cwd === "string" ? input.cwd : null;
      const filtered = cwd === null
        ? sessions
        : sessions.filter((session) => session.cwd.toLowerCase() === cwd.toLowerCase());
      return { sessions: filtered.map((session) => ({ ...session })), nextCursor: null };
    },
    async loadSession(sessionId: string): Promise<{ configOptions: null; replay: FakeTurn[] }> {
      return {
        configOptions: null,
        replay: (histories.get(sessionId) ?? []).map((turn) => ({ ...turn })),
      };
    },
    prompt: promptFn,
    enqueuePrompt: promptFn,
    async cancel(): Promise<boolean> {
      return false;
    },
    readModel(): null {
      return null;
    },
    async setModel(): Promise<never> {
      throw new Error("ACP model negotiation unsupported");
    },
    releaseSession(): boolean {
      return true;
    },
  };
  return {
    client: rawClient as unknown as PersistentAcpClient,
    histories,
    prompts,
  };
}

function makeFakeAcpPool(behavior: FakeAcpBehavior, workspace: string) {
  const bundles = new Map<string, FakeAcpClientBundle>();
  const acquireCalls: AcpLaunch[] = [];
  const closeCalls: string[] = [];
  const pool: AcpClientPoolLike = {
    async acquire(launch: AcpLaunch): Promise<PersistentAcpClient> {
      if (behavior.acquireError !== undefined) throw behavior.acquireError;
      acquireCalls.push({ ...launch, args: [...(launch.args ?? [])], env: { ...(launch.env ?? {}) } });
      const key = typeof launch.key === "string" && launch.key.length > 0 ? launch.key : "default";
      let bundle = bundles.get(key);
      if (!bundle) {
        bundle = makeFakeAcpClient(behavior, workspace);
        bundles.set(key, bundle);
      }
      return bundle.client;
    },
    async close(key: string) {
      closeCalls.push(key);
      bundles.delete(key);
    },
  };
  return { pool, bundles, acquireCalls, closeCalls };
}

function fakeLaunchResolver(workspace: string): AcpLaunchResolver {
  return (app, context) => app === "antigravity" && context.workspace === workspace
    ? { command: process.execPath, args: ["--fake-acp"], cwd: context.workspace, permissionPolicy: "reject" }
    : null;
}

/* ----------------------------------------------------------------------------------------- */
/* Tests                                                                                      */
/* ----------------------------------------------------------------------------------------- */

describe("宿主总装 · 三家 ACP 接线（真实 assembly + runtime + service，内存假池）", () => {
  it("antigravity fake ACP 握手通过：probe/targets/bind/send（原文逐字节）/observe/unbind 全链路", async () => {
    const workspace = newWorkspace("acp-success");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = { prompts: [] };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-success",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: fakeLaunchResolver(workspace),
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).not.toBeNull();
    expect(entry.capabilities.tiers.background).toBe("available");
    expect(entry.capabilities.create).toBe(true);
    expect(entry.capabilities.observe).toBe(true);
    expect(entry.capabilities.context).toBe(false);
    const scope = entry.scope!;
    expect(scope).toMatchObject({ app: "antigravity", deviceId: "local", workspace });
    expect(scope.profileId).toMatch(/^acpp_[0-9a-f]{40}$/);
    expect(scope.profileId).toBe(expectedAcpProfileId("antigravity", accountDir));
    // The fingerprint baseline is persisted (opaque value only, no workspace plaintext).
    const fpRow = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key LIKE 'agent_link_fp:%'")
      .get() as { value_json?: string } | undefined;
    expect(fpRow?.value_json).toMatch(/^\{.*"fingerprint":"acpf_[0-9a-f]{40}".*\}$/);
    expect(fpRow?.value_json).not.toContain(workspace);
    expect(fakePool.acquireCalls.length).toBeGreaterThanOrEqual(1);
    expect(fakePool.acquireCalls[0]!.permissionPolicy).toBe("reject");
    expect(fakePool.acquireCalls[0]!.cwd).toBe(workspace);

    const targets = await f.assembly.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "antigravity", query: "",
    });
    expect(targets.complete).toBe(true);
    expect(targets.targets.map((target) => target.nativeId)).toEqual(["acp-native-1", "acp-native-2"]);
    expect(targets.targets.every((target) =>
      target.app === "antigravity" && target.deviceId === "local"
      && target.profileId === scope.profileId && target.workspace === workspace)).toBe(true);

    const bound = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({
      app: "antigravity",
      deviceId: "local",
      profileId: scope.profileId,
      workspace,
      nativeId: "acp-native-1",
      tier: "background",
      mode: "command",
      generation: 1,
    });
    expect(bound.binding?.status).toBe("ready");

    const original = "  中文原文\r\n第二行 😀 `code`  \n";
    const sent = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-send-1", text: original,
    });
    expect(sent).toMatchObject({ status: "completed", reply: `回复:${original}` });
    expect(behavior.prompts).toEqual([{ sessionId: "acp-native-1", text: original }]);

    // O8 at assembly level: the same live ACP driver now reports the confirmed turn pair.
    const observed = await f.assembly.runtime.handle.observe({
      sessionUid: "sess-1", expectedGeneration: 1,
    });
    expect(observed.turns.map((turn) => ({ role: turn.role, text: turn.text }))).toEqual([
      { role: "user", text: original },
      { role: "assistant", text: `回复:${original}` },
    ]);
    expect(new Set(observed.turns.map((turn) => turn.eventId)).size).toBe(2);

    const unbound = await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(unbound.binding).toBeNull();
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
  });

  it("认证未通过：probe 后 background=auth、create=false、scope=null，bind 失败且不产生绑定", async () => {
    const workspace = newWorkspace("acp-auth");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = {
      prompts: [],
      listError: { code: -32000, message: "Authentication required" },
    };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-auth",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: fakeLaunchResolver(workspace),
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).toBe("auth");
    expect(entry.capabilities.create).toBe(false);
    expect(entry.capabilities.resume).toBe(false);
    expect(entry.capabilities.observe).toBe(false);
    expect(entry.detail).toMatch(/认证|Authentication required/);

    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: expectedAcpProfileId("antigravity", accountDir),
      workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
    expect(behavior.prompts).toEqual([]);
  });

  it("无入口：解析器返回 null 时 catalog 不抛错、不假报可用、scope=null 且保留原因", async () => {
    const workspace = newWorkspace("acp-no-entry");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = { prompts: [] };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-no-entry",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: () => null,
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).not.toBe("available");
    expect(entry.capabilities.create).toBe(false);
    expect(entry.detail).toContain("未找到已验证的 ACP 启动入口");
    expect(fakePool.acquireCalls).toHaveLength(0);

    // workbuddy / zcode stay null without a verified default; their catalog shows the
    // conservative ACP evidence and a specific reason instead of throwing.
    const wb = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "workbuddy", sessionUid: "sess-1" });
    const wbEntry = entryOf(wb, "workbuddy");
    expect(wbEntry.scope).toBeNull();
    expect(wbEntry.capabilities.tiers.background).not.toBe("available");
    expect(wbEntry.detail).toContain("未经证实");
    const zc = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "zcode", sessionUid: "sess-1" });
    const zcEntry = entryOf(zc, "zcode");
    expect(zcEntry.scope).toBeNull();
    expect(zcEntry.capabilities.tiers.background).not.toBe("available");
    expect(zcEntry.detail).toContain("未经证实");
    expect(zcEntry.detail).toContain("私有接口");
    expect(fakePool.acquireCalls).toHaveLength(0);
  });

  it("权限策略护栏：allow_once>0 时驱动拒绝建立，不能绑定也不发送", async () => {
    const workspace = newWorkspace("acp-perm");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = { prompts: [], allowOnce: 1 };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-perm",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: fakeLaunchResolver(workspace),
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).not.toBe("available");
    expect(entry.capabilities.create).toBe(false);
    expect(entry.detail).toMatch(/allowed permission|reject-only/);

    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: expectedAcpProfileId("antigravity", accountDir),
      workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
    expect(f.assembly.service.getBinding("sess-1")).toBeNull();
    expect(behavior.prompts).toEqual([]);
  });

  it("握手身份不全（缺 agentInfo 版本）时不建立 scope，也不产生绑定", async () => {
    const workspace = newWorkspace("acp-identity");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = { prompts: [], agentInfo: null };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-identity",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: fakeLaunchResolver(workspace),
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).not.toBe("available");
    expect(entry.detail).toContain("身份信息不完整");
    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: expectedAcpProfileId("antigravity", accountDir),
      workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
  });

  it("默认解析器对 workbuddy/zcode 保守返回 null（不触碰池），catalog 给出未证实原因", async () => {
    const workspace = newWorkspace("acp-default");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior: FakeAcpBehavior = { prompts: [] };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    // No acpLaunchResolver injected: production default resolver is used for these apps.
    const f = createFixture({
      tag: "acp-default",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
    });

    const wb = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "workbuddy", sessionUid: "sess-1" });
    const wbEntry = entryOf(wb, "workbuddy");
    expect(wbEntry.scope).toBeNull();
    expect(wbEntry.capabilities.tiers.background).toBe("unknown");
    expect(wbEntry.capabilities.create).toBe(false);
    expect(wbEntry.detail).toContain("未经证实");
    expect(wbEntry.detail).toContain("官方连接器");
    const zc = await f.assembly.runtime.handle.probe({ deviceId: "local", app: "zcode", sessionUid: "sess-1" });
    const zcEntry = entryOf(zc, "zcode");
    expect(zcEntry.scope).toBeNull();
    expect(zcEntry.capabilities.tiers.background).toBe("unsupported");
    expect(zcEntry.detail).toContain("未经证实");
    expect(zcEntry.detail).toContain("私有接口");
    expect(fakePool.acquireCalls).toHaveLength(0);
  });

  it("O2：zcode 假文本 exe 位置校正核验失败时不写入 agent_link_selections:v1", async () => {
    const workspace = newWorkspace("acp-o2");
    const accountDir = join(workspace, "account");
    const installDir = join(workspace, "fake-zcode-install");
    mkdirSync(accountDir, { recursive: true });
    mkdirSync(installDir, { recursive: true });
    const fakeExe = join(installDir, "ZCode.exe");
    writeFileSync(fakeExe, "synthetic non-executable text");
    const realInstall = realpathSync(installDir);
    const behavior: FakeAcpBehavior = { prompts: [] };
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag: "acp-o2",
      workspace,
      discovery: (selections) => {
        const selected = selections.zcode?.installDir;
        const installed = selected !== undefined && realpathSync(selected) === realInstall && existsSync(fakeExe);
        return acpDiscovery(accountDir).map((item) => item.app === "zcode"
          ? {
              ...item,
              installed,
              executable: installed ? fakeExe : null,
              dataDir: accountDir,
              detail: installed ? "合成发现：已按校正目录确认程序" : "合成发现：zcode",
            }
          : item);
      },
      acpPool: fakePool.pool,
      acpLaunchResolver: () => null,
    });

    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1", executable: fakeExe,
    });
    const entry = entryOf(probed, "zcode");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).not.toBe("available");
    expect(entry.detail).toContain("未经证实");
    expect(fakePool.acquireCalls).toHaveLength(0);
    const row = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'")
      .get() as { value_json?: string } | undefined;
    expect(row).toBeUndefined();

    // A follow-up catalog must not inherit any unverified corrected location.
    const catalog = await f.assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(entryOf(catalog, "zcode").scope).toBeNull();
    const rowAfter = f.db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'")
      .get() as { value_json?: string } | undefined;
    expect(rowAfter).toBeUndefined();
  });
});

describe("宿主总装 · ACP 冷启动：受信配置域/摘要不符仅隔离己方旧代次，普通不可用只拒发", () => {
  function acpFixture(
    tag: string,
    workspace: string,
    accountDir: string,
    behavior: FakeAcpBehavior,
    db?: SqlDatabase,
  ): HostFixture & { readonly behavior: FakeAcpBehavior } {
    const fakePool = makeFakeAcpPool(behavior, workspace);
    const f = createFixture({
      tag,
      workspace,
      ...(db !== undefined ? { db } : {}),
      discovery: () => acpDiscovery(accountDir),
      acpPool: fakePool.pool,
      acpLaunchResolver: fakeLaunchResolver(workspace),
    });
    return { ...f, behavior };
  }

  async function bindAntigravity(f: HostFixture, accountDir: string) {
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    if (!entry.scope) throw new Error("missing antigravity scope");
    expect(entry.scope.profileId).toBe(expectedAcpProfileId("antigravity", accountDir));
    const bound = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: entry.scope.profileId,
      workspace: entry.scope.workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({ generation: 1, status: "ready", app: "antigravity" });
    return entry.scope;
  }

  it("ACP 指纹不符：冷启只隔离己方旧代次并清文，恢复旧程序摘要也不得复用已坏 pin", async () => {
    const workspace = newWorkspace("acp-cold-fp");
    const accountDir = join(workspace, "account");
    mkdirSync(accountDir, { recursive: true });
    const behavior1: FakeAcpBehavior = { prompts: [] };
    const first = acpFixture("acp-cold-fp-1", workspace, accountDir, behavior1);
    await bindAntigravity(first, accountDir);
    const sent = await first.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-old-1", text: "ACP旧上下文机密",
    });
    expect(sent).toMatchObject({ status: "completed", reply: "回复:ACP旧上下文机密" });
    expect(behavior1.prompts).toEqual([{ sessionId: "acp-native-1", text: "ACP旧上下文机密" }]);
    first.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "user", "ACP旧上下文机密", "evt-acp-old-u", "acp-old-1", TS);
    const retainedBefore = (first.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedBefore).toBeGreaterThan(0);
    await first.assembly.dispose();

    const behavior2: FakeAcpBehavior = { prompts: [], agentVersion: "2.0.0" };
    const cold = acpFixture("acp-cold-fp-2", workspace, accountDir, behavior2, first.db);
    const result = await cold.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-cold-mismatch", text: "不得投递",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(behavior2.prompts).toHaveLength(0);
    expect(cold.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false, app: "antigravity",
    });
    expect(cold.assembly.service.getBindingIdentity("sess-1")).toMatchObject({
      generation: 1, broken: true,
    });
    expect(cold.db.prepare("SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").get())
      .toMatchObject({ count: 0 });
    const receipt = (cold.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'acp-old-1'",
    ).get() as { resultJson: string }).resultJson;
    expect(receipt).toContain("IDENTITY_CHANGED");
    expect(receipt).not.toContain("ACP旧上下文机密");
    await cold.assembly.dispose();

    const behavior3: FakeAcpBehavior = { prompts: [] };
    const restored = acpFixture("acp-cold-fp-3", workspace, accountDir, behavior3, first.db);
    const replay = await restored.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-restored", text: "旧身份恢复也不得复用",
    });
    expect(replay).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(behavior3.prompts).toHaveLength(0);
    expect(restored.assembly.service.getBinding("sess-1")).toMatchObject({ status: "mismatch", generation: 1 });
    expect(restored.assembly.service.getBindingIdentity("sess-1")).toMatchObject({ generation: 1, broken: true });
  });

  it("ACP 配置域 profile 不符：冷启只隔离己方旧代次并清文", async () => {
    const workspace = newWorkspace("acp-cold-profile");
    const accountDirA = join(workspace, "account-a");
    const accountDirB = join(workspace, "account-b");
    mkdirSync(accountDirA, { recursive: true });
    mkdirSync(accountDirB, { recursive: true });
    const behavior1: FakeAcpBehavior = { prompts: [] };
    const first = acpFixture("acp-cold-profile-1", workspace, accountDirA, behavior1);
    await bindAntigravity(first, accountDirA);
    const sent = await first.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-profile-old", text: "ACP配置域旧上下文",
    });
    expect(sent).toMatchObject({ status: "completed", reply: "回复:ACP配置域旧上下文" });
    first.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "user", "ACP配置域旧上下文", "evt-acp-prof-u", "acp-profile-old", TS);
    const retainedBefore = (first.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedBefore).toBeGreaterThan(0);
    await first.assembly.dispose();

    const behavior2: FakeAcpBehavior = { prompts: [] };
    const cold = acpFixture("acp-cold-profile-2", workspace, accountDirB, behavior2, first.db);
    const result = await cold.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "acp-profile-mismatch", text: "不得投递",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(behavior2.prompts).toHaveLength(0);
    expect(cold.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false, app: "antigravity",
    });
    expect(cold.assembly.service.getBindingIdentity("sess-1")).toMatchObject({ generation: 1, broken: true });
    expect(cold.db.prepare("SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").get())
      .toMatchObject({ count: 0 });
    const receipt = (cold.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'acp-profile-old'",
    ).get() as { resultJson: string }).resultJson;
    expect(receipt).toContain("IDENTITY_CHANGED");
    expect(receipt).not.toContain("ACP配置域旧上下文");
  });

  it("ACP 离线与空摘要只拒发不误隔离：pin 不坏、留存保留，恢复后原绑定可冷启发送", async () => {
    const variants = [
      {
        name: "offline",
        makeFail: (): FakeAcpBehavior => ({ prompts: [], acquireError: new Error("synthetic acp offline") }),
      },
      {
        name: "empty-digest",
        makeFail: (): FakeAcpBehavior => ({ prompts: [], agentInfo: null }),
      },
      {
        name: "ordinary-exception",
        makeFail: (): FakeAcpBehavior => ({ prompts: [], allowOnce: 1 }),
      },
    ];
    for (const variant of variants) {
      const workspace = newWorkspace(`acp-ordinary-${variant.name}`);
      const accountDir = join(workspace, "account");
      mkdirSync(accountDir, { recursive: true });
      const goodBehavior: FakeAcpBehavior = { prompts: [] };
      const first = acpFixture(`acp-ordinary-first-${variant.name}`, workspace, accountDir, goodBehavior);
      await bindAntigravity(first, accountDir);
      const before = await first.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `before-${variant.name}`, text: "ACP原上下文",
      });
      expect(before.status, variant.name).toBe("completed");
      first.db.prepare(
        "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
      ).run("sess-1", 1, 1, "user", "ACP留存上下文", `evt-acp-ordinary-${variant.name}`, `before-${variant.name}`, TS);
      const retainedBefore = (first.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get() as { count: number }).count;
      expect(retainedBefore, variant.name).toBeGreaterThan(0);
      await first.assembly.dispose();

      const failBehavior = variant.makeFail();
      const cold = acpFixture(`acp-ordinary-fail-${variant.name}`, workspace, accountDir, failBehavior, first.db);
      const result = await cold.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `fail-${variant.name}`, text: "普通失败轮不得投递",
      });
      expect(result, variant.name).toEqual({ status: "rejected", reason: "driver_unavailable" });
      expect(failBehavior.prompts, variant.name).toHaveLength(0);
      expect(cold.assembly.service.getBinding("sess-1"), variant.name).toMatchObject({
        status: "ready", generation: 1, keepContext: true,
      });
      expect(cold.assembly.service.getBindingIdentity("sess-1"), variant.name).toMatchObject({
        generation: 1, broken: false,
      });
      expect(cold.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get(), variant.name).toMatchObject({ count: retainedBefore });
      expect(JSON.stringify(cold.db.prepare("SELECT * FROM sf_agent_link_requests").all()), variant.name)
        .not.toContain("普通失败轮不得投递");
      await cold.assembly.dispose();

      const recoveredBehavior: FakeAcpBehavior = { prompts: [] };
      const recovered = acpFixture(
        `acp-ordinary-recovered-${variant.name}`, workspace, accountDir, recoveredBehavior, first.db,
      );
      const ok = await recovered.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `recovered-${variant.name}`, text: "恢复后发送",
      });
      expect(ok, variant.name).toMatchObject({ status: "completed", reply: "回复:恢复后发送" });
      expect(recoveredBehavior.prompts, variant.name).toEqual([{ sessionId: "acp-native-1", text: "恢复后发送" }]);
      expect(recovered.assembly.service.getBinding("sess-1"), variant.name).toMatchObject({
        status: "ready", generation: 1,
      });
      expect(recovered.assembly.service.getBindingIdentity("sess-1"), variant.name).toMatchObject({
        generation: 1, broken: false,
      });
      await recovered.assembly.dispose();
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Local connector registry (WorkBuddy / ZCode) through the real ACP driver                  */
/* ----------------------------------------------------------------------------------------- */

function writeConnectorFixture(
  dir: string,
  app: "workbuddy" | "zcode",
  marker = "v1",
): { executable: string; sha256: string } {
  mkdirSync(dir, { recursive: true });
  const name = app === "workbuddy" ? "codebuddy.exe" : "zcode-acp-connector.exe";
  const file = join(dir, name);
  writeFileSync(file, Buffer.concat([
    Buffer.from("MZ synthetic native connector ", "utf8"),
    Buffer.from(marker, "utf8"),
    Buffer.from([0, 0, 0, 0]),
  ]));
  const real = realpathSync(file);
  return {
    executable: real,
    sha256: createHash("sha256").update(readFileSync(real)).digest("hex"),
  };
}

describe("宿主总装 · 本地已登记连接器（WorkBuddy / ZCode）真实驱动正文与观察、停用与旧绑定", () => {
  it("正文逐字节发送与只读观察：固定启动方式、permissionPolicy=reject、上下文隔离标记 false", async () => {
    for (const spec of [
      { app: "workbuddy" as const, args: ["--acp"], envKey: "CODEBUDDY_CONFIG_DIR" as const },
      { app: "zcode" as const, args: [] as string[], envKey: "ZCODE_ACP_CONFIG_DIR" as const },
    ]) {
      const workspace = newWorkspace(`connector-send-${spec.app}`);
      const accountDir = join(workspace, "account");
      const configDir = join(workspace, "connector-config");
      mkdirSync(accountDir, { recursive: true });
      mkdirSync(configDir, { recursive: true });
      const fixture = writeConnectorFixture(join(workspace, "install"), spec.app, `send-${spec.app}`);
      const behavior: FakeAcpBehavior = {
        prompts: [],
        agentName: "local-connector-acp",
        sessions: [
          { sessionId: "acp-native-1", cwd: workspace, title: "合成目标一" },
          { sessionId: "acp-native-2", cwd: workspace, title: "合成目标二" },
        ],
      };
      const fakePool = makeFakeAcpPool(behavior, workspace);
      const config = {
        [spec.app]: {
          executable: fixture.executable,
          sha256: fixture.sha256,
          serverName: "local-connector-acp",
          configDir,
        },
      } as AgentLinkLocalConnectorsConfig;
      const f = createFixture({
        tag: `connector-send-${spec.app}`,
        workspace,
        discovery: () => acpDiscovery(accountDir),
        acpPool: fakePool.pool,
        localConnectors: config,
      });

      const probed = await f.assembly.runtime.handle.probe({
        deviceId: "local", app: spec.app, sessionUid: "sess-1",
      });
      const entry = entryOf(probed, spec.app);
      expect(entry.scope).not.toBeNull();
      expect(entry.executable).toBe(fixture.executable);
      expect(entry.dataDir).toBe(configDir);
      expect(entry.capabilities.tiers.background).toBe("available");
      expect(entry.capabilities.create).toBe(true);
      expect(entry.capabilities.resume).toBe(true);
      expect(entry.capabilities.observe).toBe(true);
      expect(entry.capabilities.context).toBe(false);
      expect(fakePool.acquireCalls.length).toBeGreaterThanOrEqual(1);
      for (const launch of fakePool.acquireCalls) {
        expect(launch.command).toBe(fixture.executable);
        expect(launch.args).toEqual(spec.args);
        expect(launch.permissionPolicy).toBe("reject");
        expect(launch.cwd).toBe(workspace);
        expect(launch.env).toEqual({ [spec.envKey]: configDir });
        expect(Object.keys(launch.env ?? {})).toEqual([spec.envKey]);
      }
      const scope = entry.scope!;

      const targets = await f.assembly.runtime.handle.targets({
        sessionUid: "sess-1", deviceId: "local", app: spec.app, query: "",
      });
      expect(targets.complete).toBe(true);
      expect(targets.targets.map((target) => target.nativeId)).toEqual(["acp-native-1", "acp-native-2"]);

      const bound = await f.assembly.runtime.handle.bind({
        sessionUid: "sess-1",
        expectedGeneration: null,
        deviceId: "local",
        app: spec.app,
        profileId: scope.profileId,
        workspace: scope.workspace,
        nativeId: "acp-native-1",
        title: "合成目标",
        tier: "background",
        mode: "command",
        keepContext: true,
      });
      expect(bound.binding).toMatchObject({
        app: spec.app,
        profileId: scope.profileId,
        workspace,
        nativeId: "acp-native-1",
        tier: "background",
        mode: "command",
        generation: 1,
        status: "ready",
      });

      const original = "  中文原文\r\n第二行 😀 `code`  \n";
      const sent = await f.assembly.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `connector-send-${spec.app}`, text: original,
      });
      expect(sent).toMatchObject({ status: "completed", reply: `回复:${original}` });
      expect(behavior.prompts).toEqual([{ sessionId: "acp-native-1", text: original }]);

      // Read-only observation after a send returns the confirmed pair without another prompt.
      const observed = await f.assembly.runtime.handle.observe({
        sessionUid: "sess-1", expectedGeneration: 1,
      });
      expect(observed.turns.map((turn) => ({ role: turn.role, text: turn.text }))).toEqual([
        { role: "user", text: original },
        { role: "assistant", text: `回复:${original}` },
      ]);
      expect(new Set(observed.turns.map((turn) => turn.eventId)).size).toBe(2);
      expect(behavior.prompts).toHaveLength(1);

      // Read-only observe before any send on a second target also never prompts.
      const beforeSend = await f.assembly.runtime.handle.observe({
        sessionUid: "sess-1", expectedGeneration: 1,
      });
      expect(beforeSend.turns).toHaveLength(2);
      expect(behavior.prompts).toHaveLength(1);

      await f.assembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
      await f.assembly.dispose();
    }
  });

  it("停用/恢复/更换配置：旧绑定发送被拒且不复用旧证明；恢复须重新探测；配置域变更隔离旧代次并清文", async () => {
    const workspace = newWorkspace("connector-cold");
    const accountDir = join(workspace, "account");
    const configDir = join(workspace, "connector-config");
    mkdirSync(accountDir, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    const fixture1 = writeConnectorFixture(join(workspace, "install-v1"), "workbuddy", "cold-v1");
    const fixture2 = writeConnectorFixture(join(workspace, "install-v2"), "workbuddy", "cold-v2");
    const config1: AgentLinkLocalConnectorsConfig = {
      workbuddy: {
        executable: fixture1.executable,
        sha256: fixture1.sha256,
        serverName: "agy-acp",
        configDir,
      },
    };
    const config2: AgentLinkLocalConnectorsConfig = {
      workbuddy: {
        executable: fixture2.executable,
        sha256: fixture2.sha256,
        serverName: "agy-acp",
        configDir,
      },
    };

    // Boot 1: configured, probe + bind + send.
    const behavior1: FakeAcpBehavior = { prompts: [], agentName: "agy-acp" };
    const first = createFixture({
      tag: "connector-cold-1",
      workspace,
      discovery: () => acpDiscovery(accountDir),
      acpPool: makeFakeAcpPool(behavior1, workspace).pool,
      localConnectors: config1,
    });
    const probed1 = await first.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-1",
    });
    const scope1 = entryOf(probed1, "workbuddy").scope!;
    expect(scope1).not.toBeNull();
    const bound1 = await first.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: scope1.profileId,
      workspace: scope1.workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bound1.binding).toMatchObject({ generation: 1, status: "ready" });
    const sent1 = await first.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "conn-old-1", text: "连接器旧上下文",
    });
    expect(sent1).toMatchObject({ status: "completed", reply: "回复:连接器旧上下文" });
    first.db.prepare(
      "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
    ).run("sess-1", 1, 1, "user", "连接器旧上下文机密", "evt-conn-old-u", "conn-old-1", TS);
    const retainedBefore = (first.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedBefore).toBeGreaterThan(0);
    await first.assembly.dispose();

    // Boot 2: connector disabled (no config). Proof is swept; send rejects without launching.
    const behavior2: FakeAcpBehavior = { prompts: [], agentName: "agy-acp" };
    const disabled = createFixture({
      tag: "connector-cold-disabled",
      workspace,
      db: first.db,
      discovery: () => acpDiscovery(accountDir),
      acpPool: makeFakeAcpPool(behavior2, workspace).pool,
    });
    const disabledResult = await disabled.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "conn-disabled-send", text: "停用后不得投递",
    });
    expect(disabledResult).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(behavior2.prompts).toHaveLength(0);
    expect(disabled.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 1, keepContext: true,
    });
    expect(disabled.assembly.service.getBindingIdentity("sess-1")).toMatchObject({
      generation: 1, broken: false,
    });
    expect(disabled.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: retainedBefore });
    expect(disabled.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_settings_kv WHERE key LIKE 'agent_link_fp:%' AND value_json LIKE '%connectorApp%'",
    ).get()).toMatchObject({ count: 0 });
    await disabled.assembly.dispose();

    // Boot 3: same config restored. The old proof is not resurrected: send still rejects until
    // an explicit fresh probe; after probing, the binding can send again.
    const behavior3: FakeAcpBehavior = { prompts: [], agentName: "agy-acp" };
    const restored = createFixture({
      tag: "connector-cold-restored",
      workspace,
      db: first.db,
      discovery: () => acpDiscovery(accountDir),
      acpPool: makeFakeAcpPool(behavior3, workspace).pool,
      localConnectors: config1,
    });
    const beforeProbe = await restored.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "conn-before-probe", text: "未探测不得投递",
    });
    expect(beforeProbe).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(behavior3.prompts).toHaveLength(0);
    expect(restored.assembly.service.getBinding("sess-1")).toMatchObject({ status: "ready", generation: 1 });
    const reprobed = await restored.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-1",
    });
    expect(entryOf(reprobed, "workbuddy").scope?.profileId).toBe(scope1.profileId);
    const afterProbe = await restored.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "conn-restored-send", text: "恢复后新探测发送",
    });
    expect(afterProbe).toMatchObject({ status: "completed", reply: "回复:恢复后新探测发送" });
    expect(behavior3.prompts).toEqual([{ sessionId: "acp-native-1", text: "恢复后新探测发送" }]);
    expect(restored.assembly.service.getBinding("sess-1")).toMatchObject({ status: "ready", generation: 1 });
    await restored.assembly.dispose();

    // Boot 4: replaced config (different executable path/digest). Old binding must be quarantined.
    const behavior4: FakeAcpBehavior = { prompts: [], agentName: "agy-acp" };
    const replaced = createFixture({
      tag: "connector-cold-replaced",
      workspace,
      db: first.db,
      discovery: () => acpDiscovery(accountDir),
      acpPool: makeFakeAcpPool(behavior4, workspace).pool,
      localConnectors: config2,
    });
    const replacedResult = await replaced.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "conn-changed", text: "更换配置后不得投递",
    });
    expect(replacedResult).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(behavior4.prompts).toHaveLength(0);
    expect(replaced.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false, app: "workbuddy",
    });
    expect(replaced.assembly.service.getBindingIdentity("sess-1")).toMatchObject({
      generation: 1, broken: true,
    });
    expect(replaced.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 0 });
    const receipt = (replaced.db.prepare(
      "SELECT result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'conn-old-1'",
    ).get() as { resultJson: string }).resultJson;
    expect(receipt).toContain("IDENTITY_CHANGED");
    expect(receipt).not.toContain("连接器旧上下文机密");
    await replaced.assembly.dispose();
  });
});
