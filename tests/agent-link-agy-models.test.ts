/**
 * Antigravity `agy models` advisory listing + host probe integration tests.
 *
 * Everything is synthetic and offline: temporary SQLite files, a fake ACP pool/client,
 * a synthetic `agy models` executor and a fake spawn implementation for the default
 * executor. No real agy process, account, credential, network or model call is made.
 */
import { EventEmitter } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {

  LinkApp,
  LinkDiscovery,
  LinkDriver,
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
import type { AcpLinkDriverOptions } from "../src/host/adapters/agent-link-acp.ts";
import {
  AGY_MODELS_MAX_BYTES,
  AGY_MODELS_MAX_ENTRIES,
  createAgyModelsExecutor,
  parseAgyModelsStdout,
  queryAgyModels,
  safeAgyModelsEnv,
  validateAgyModelsSource,
  type AgyModelsExecutorResult,
  type AgyModelsQueryExecutor,
  type AgyModelsQueryRequest,
} from "../src/host/adapters/agent-link-agy-models.ts";

const TS = "2026-12-28T00:00:00.000Z";
const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const SAMPLE_STDOUT = [
  "group/deepseek-v4.1-flash\tDeepSeek V4.1 Flash",
  "auto/kimi-k3.2-flash\tKimi K3.2 Flash",
  "",
].join("\n");

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
let binSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-agy-models-"));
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-agy-models-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Module-level fixtures                                                                      */
/* ----------------------------------------------------------------------------------------- */

function writeFakeAgy(dir: string, name = "agy.exe"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "MZ synthetic agy placeholder", "utf8");
  return realpathSync.native(file);
}

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly kills: Array<string | number | undefined> = [];
  kill(signal?: NodeJS.Signals | number): boolean {
    this.kills.push(signal);
    return true;
  }
}

function makeFakeSpawn(onSpawn?: (child: FakeChild, args: readonly string[], options: Record<string, unknown>) => void) {
  const calls: Array<{ command: string; args: readonly string[]; options: Record<string, unknown> }> = [];
  let latest: FakeChild | null = null;
  const spawnImpl = ((command: string, args: readonly string[], options: Record<string, unknown>) => {
    latest = new FakeChild();
    calls.push({ command, args: [...args], options });
    onSpawn?.(latest, args, options);
    return latest;
  }) as unknown as typeof spawn;
  return { spawnImpl, calls, child: () => latest! };
}

function makeExecutor(handler: (request: AgyModelsQueryRequest) => AgyModelsExecutorResult | Promise<AgyModelsExecutorResult>) {
  const calls: AgyModelsQueryRequest[] = [];
  let current = handler;
  const executor: AgyModelsQueryExecutor = {
    async run(request) {
      calls.push({ ...request });
      return await current(request);
    },
  };
  return {
    executor,
    calls,
    setHandler(next: typeof handler) {
      current = next;
    },
  };
}

/* ----------------------------------------------------------------------------------------- */
/* Host fixture (synthetic SQLite / host context / ACP pool)                                  */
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
  return realpathSync.native(dir);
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
      return { ok: true as const, data: sessions.find((session) => session.sessionUid === sessionUid) ?? null, effects: [] };
    },
    getSessionByHostId(host: string, hostSessionId: string) {
      return {
        ok: true as const,
        data: sessions.find((session) => session.host === host && session.sessionId === hostSessionId) ?? null,
        effects: [],
      };
    },
    listRuntimeNodes() {
      return { ok: true as const, data: [], effects: [] };
    },
  };
}

type Listener = (...args: unknown[]) => unknown;

function createFakeHostContext(): HostContextLike {
  const services = new Map<string, unknown>();
  services.set("tools", { include: () => () => {} });
  services.set("systemPrompt", { context: () => () => {} });
  services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  return {
    on(_event: string, _listener: Listener) {
      return () => {};
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  };
}

function acpDiscovery(accountDir: string): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app !== "chatgpt",
    executable: null,
    dataDir: app === "dsh" || app === "codex" || app === "chatgpt" ? null : accountDir,
    detail: `合成发现：${app}`,
  }));
}

interface FakeBehavior {
  allowOnce?: number;
  models?: { current: string; available: string[] };
  negotiateFailure?: string;
}

interface FakePrompt {
  sessionId: string;
  text: string;
  modelId?: string;
}

function makeFakePool(behavior: FakeBehavior, workspace: string) {
  const acquireCalls: AcpLaunch[] = [];
  const prompts: FakePrompt[] = [];
  const model = behavior.models
    ? { current: behavior.models.current, available: [...behavior.models.available] }
    : null;
  const sessions = [{ sessionId: "acp-native-1", cwd: workspace, title: "合成目标" }];
  let seq = 0;

  async function promptFn(sessionId: string, text: string, options?: { modelId?: string }) {
    if (options?.modelId !== undefined) {
      if (!model) throw new Error("ACP model negotiation unsupported");
      if (behavior.negotiateFailure) throw new Error(behavior.negotiateFailure);
      if (!model.available.includes(options.modelId)) throw new Error(`ACP model not offered: ${options.modelId}`);
      model.current = options.modelId;
    }
    prompts.push({
      sessionId,
      text,
      ...(options?.modelId !== undefined ? { modelId: options.modelId } : {}),
    });
    return { text: `回复:${text}`, stopReason: "end_turn" };
  }

  const rawClient = {
    key: "fake-agy-acp-client",
    initialized: {
      protocolVersion: 1,
      agentInfo: { name: "agy-acp", version: "1.0.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    },
    permissions: { allow_once: behavior.allowOnce ?? 0, reject_once: 0, cancelled: 0 },
    async newSession(cwd: string): Promise<string> {
      seq += 1;
      const sessionId = `acp-new-${seq}`;
      sessions.push({ sessionId, cwd, title: "" });
      return sessionId;
    },
    async listSessions(input: { cwd?: string; cursor?: string | null } = {}): Promise<AcpSessionListPage> {
      const cwd = typeof input.cwd === "string" ? input.cwd.toLowerCase() : null;
      return {
        sessions: sessions
          .filter((session) => cwd === null || session.cwd.toLowerCase() === cwd)
          .map((session) => ({ ...session })),
        nextCursor: null,
      };
    },
    async loadSession() {
      return { configOptions: null, replay: [] };
    },
    prompt: promptFn,
    enqueuePrompt: promptFn,
    async cancel(): Promise<boolean> {
      return false;
    },
    readModel() {
      return model ? { configId: "model", current: model.current, available: [...model.available] } : null;
    },
    async setModel(_sessionId: string, value: string) {
      if (!model) throw new Error("ACP model negotiation unsupported");
      if (behavior.negotiateFailure) throw new Error(behavior.negotiateFailure);
      if (!model.available.includes(value)) throw new Error("ACP model not offered");
      model.current = value;
      return { configId: "model", current: value, available: [...model.available] };
    },
    releaseSession(): boolean {
      return true;
    },
  };

  const pool: AcpClientPoolLike = {
    async acquire(launch: AcpLaunch): Promise<PersistentAcpClient> {
      acquireCalls.push({ ...launch, args: [...(launch.args ?? [])], env: { ...(launch.env ?? {}) } });
      return rawClient as unknown as PersistentAcpClient;
    },
    async close() {},
  };
  return { pool, acquireCalls, prompts };
}

type CatalogResult = {
  entries: Array<{
    app: LinkApp;
    scope: LinkScope | null;
    capabilities: {
      tiers: Record<string, string>;
      create: boolean;
      resume: boolean;
      context: boolean;
      observe: boolean;
      models?: string[];
    };
    detail: string;
  }>;
};

function entryOf(result: unknown, app: LinkApp) {
  const entries = (result as CatalogResult).entries;
  const entry = entries.find((item) => item.app === app);
  if (!entry) throw new Error(`missing catalog entry ${app}`);
  return entry;
}

interface FixtureOptions {
  tag: string;
  executor?: AgyModelsQueryExecutor;
  launchCommand?: string;
  behavior?: FakeBehavior;
  createDriverOverride?: (options: AcpLinkDriverOptions) => Promise<LinkDriver>;
}

function createFixture(options: FixtureOptions) {
  const workspace = newWorkspace(options.tag);
  const accountDir = join(workspace, "account");
  mkdirSync(accountDir, { recursive: true });
  const db = freshDb();
  const engine = makeEngine([sessionView("sess-1", "host-1", workspace)]);
  const host = createFakeHostContext();
  const behavior: FakeBehavior = options.behavior ?? {
    models: { current: "group/deepseek-v4.1-flash", available: ["group/deepseek-v4.1-flash", "auto/kimi-k3.2-flash"] },
  };
  const fake = makeFakePool(behavior, workspace);
  const agyExe = options.launchCommand ?? writeFakeAgy(join(root, `bin-${++binSeq}`));
  const resolver: AcpLaunchResolver = (app, context) => app === "antigravity" && context.workspace === workspace
    ? { command: agyExe, args: ["acp"], cwd: context.workspace, permissionPolicy: "reject" }
    : null;
  const assembly = createAgentLinkHostAssembly({
    ctx: host,
    controlDb: db,
    engine,
    getSessionController: () => null,
    drivers: {
      discoverMetadata: async () => acpDiscovery(accountDir),
      acpPool: fake.pool,
      acpLaunchResolver: resolver,
      ...(options.executor !== undefined ? { agyModelsExecutor: options.executor } : {}),
      ...(options.createDriverOverride !== undefined ? { createAcpDriver: options.createDriverOverride } : {}),
    },
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, accountDir, assembly, host, fake, agyExe };
}

/* ----------------------------------------------------------------------------------------- */
/* Pure parser / source / executor tests                                                      */
/* ----------------------------------------------------------------------------------------- */

describe("agy models 纯解析与执行器（无真实进程）", () => {
  it("解析实测 id<TAB>display 格式，保留顺序与显示名并接受 CRLF", () => {
    const parsed = parseAgyModelsStdout(SAMPLE_STDOUT);
    expect(parsed).toEqual({
      ok: true,
      models: [
        { id: "group/deepseek-v4.1-flash", display: "DeepSeek V4.1 Flash" },
        { id: "auto/kimi-k3.2-flash", display: "Kimi K3.2 Flash" },
      ],
    });
    expect(parseAgyModelsStdout(SAMPLE_STDOUT.replace(/\n/g, "\r\n"))).toEqual(parsed);
  });

  it("空输出、恶意控制字符、坏行/混用、重复与超限整表拒绝", () => {
    expect(parseAgyModelsStdout("")).toEqual({ ok: false, reason: "empty" });
    expect(parseAgyModelsStdout(" \n\n")).toEqual({ ok: false, reason: "empty" });
    expect(parseAgyModelsStdout("group/x\tBad\u001b[31m\n")).toEqual({ ok: false, reason: "control-character" });
    expect(parseAgyModelsStdout("group/x\tBad\rline\n")).toEqual({ ok: false, reason: "control-character" });
    expect(parseAgyModelsStdout("group/x\u0000\tX\n")).toEqual({ ok: false, reason: "control-character" });
    for (const malformed of [
      "group/x\n",
      "group/x\tA\tB\n",
      "group/x\tA\nbad-line\n",
      "group/x;calc\tX\n",
      "group/x\t   \n",
      "group/x\tA\n\nother/y\tB\n",
    ]) {
      expect(parseAgyModelsStdout(malformed).ok).toBe(false);
    }
    expect(parseAgyModelsStdout("group/x\tA\ngroup/x\tB\n")).toEqual({ ok: false, reason: "duplicate" });
    expect(parseAgyModelsStdout("group/X\tA\ngroup/x\tB\n")).toEqual({ ok: false, reason: "duplicate" });
    expect(parseAgyModelsStdout(`group/x\t${"x".repeat(AGY_MODELS_MAX_BYTES)}\n`)).toEqual({
      ok: false,
      reason: "oversized",
    });
    const many = Array.from(
      { length: AGY_MODELS_MAX_ENTRIES + 1 },
      (_, index) => `group/m${index}\tModel ${index}`,
    ).join("\n");
    expect(parseAgyModelsStdout(many)).toEqual({ ok: false, reason: "oversized" });
  });

  it("只接受本机 antigravity 且以真实 agy 为名的可执行入口；安全环境剔除密钥与配置覆盖", () => {
    const agy = writeFakeAgy(join(root, "bin-unit"));
    expect(validateAgyModelsSource({ app: "antigravity", deviceId: "local", executable: agy })).toEqual({
      ok: true,
      request: { app: "antigravity", deviceId: "local", executable: agy },
    });
    for (const bad of [
      { app: "workbuddy", deviceId: "local", executable: agy },
      { app: "antigravity", deviceId: "remote", executable: agy },
      { app: "antigravity", deviceId: "local", executable: process.execPath },
      { app: "antigravity", deviceId: "local", executable: "agy.exe" },
      { app: "antigravity", deviceId: "local", executable: join(root, "missing-agy.exe") },
      null,
    ]) {
      expect(validateAgyModelsSource(bad)).toEqual({ ok: false, reason: "untrusted-source" });
    }
    const env = safeAgyModelsEnv({
      SystemRoot: "C:\\Windows",
      USERPROFILE: "C:\\Users\\x",
      TEMP: "C:\\Temp",
      PATH: "C:\\evil",
      GEMINI_API_KEY: "secret-value",
      OPENAI_API_KEY: "another-secret",
      ANTIGRAVITY_HOME: "C:\\config-override",
      AGENT_LINK_REMOTE_BRIDGES_JSON: "[]",
    } as NodeJS.ProcessEnv);
    expect(env).toEqual({ SystemRoot: "C:\\Windows", USERPROFILE: "C:\\Users\\x", TEMP: "C:\\Temp" });
    expect(JSON.stringify(env)).not.toMatch(/secret|config-override|evil/);
  });

  it("注入执行器返回恶意/混用/重复/超时/空结果时查询函数 fail closed", async () => {
    const agy = writeFakeAgy(join(root, "bin-mixed"));
    const request = { app: "antigravity", deviceId: "local", executable: agy };
    const make = (stdout: string): AgyModelsQueryExecutor => ({
      async run() {
        return { ok: true, stdout };
      },
    });
    expect(await queryAgyModels(make(`${SAMPLE_STDOUT}bad/model\tBad\u001b[31m\n`), request)).toMatchObject({ ok: false });
    expect(await queryAgyModels(make(`${SAMPLE_STDOUT}malformed-without-tab\n`), request)).toMatchObject({ ok: false });
    expect(await queryAgyModels(make(`${SAMPLE_STDOUT}group/deepseek-v4.1-flash\tDuplicate\n`), request)).toEqual({
      ok: false,
      reason: "duplicate",
    });
    expect(await queryAgyModels({ async run() { return { ok: false, reason: "timeout" }; } }, request)).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(await queryAgyModels(make(""), request)).toEqual({ ok: false, reason: "empty" });
    expect(await queryAgyModels(make(SAMPLE_STDOUT), { app: "workbuddy", deviceId: "local", executable: agy })).toEqual({
      ok: false,
      reason: "untrusted-source",
    });
  });

  it("默认执行器固定 models 参数、无 shell、安全环境与非项目 cwd，stderr 不读取", async () => {
    const agy = writeFakeAgy(join(root, "bin-exec"));
    const fakeSpawn = makeFakeSpawn((child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", Buffer.from(SAMPLE_STDOUT));
        child.emit("close", 0);
      });
    });
    const executor = createAgyModelsExecutor({
      spawnImpl: fakeSpawn.spawnImpl,
      cwd: tmpdir(),
      timeoutMs: 200,
      maxStdoutBytes: 1024,
      env: {
        SystemRoot: "C:\\Windows",
        USERPROFILE: "C:\\u",
        PATH: "C:\\bin",
        GEMINI_API_KEY: "secret",
        AGY_CONFIG: "secret-config",
      },
    });
    const result = await queryAgyModels(executor, { app: "antigravity", deviceId: "local", executable: agy });
    expect(result).toMatchObject({ ok: true, advisory: true, source: "agy-models" });
    if (!result.ok) throw new Error("expected ok");
    expect(result.models.map((model) => model.id)).toEqual([
      "group/deepseek-v4.1-flash",
      "auto/kimi-k3.2-flash",
    ]);
    expect(fakeSpawn.calls).toHaveLength(1);
    expect(fakeSpawn.calls[0]!.command).toBe(agy);
    expect(fakeSpawn.calls[0]!.args).toEqual(["models"]);
    expect(fakeSpawn.calls[0]!.options.shell).toBe(false);
    expect(fakeSpawn.calls[0]!.options.cwd).toBe(tmpdir());
    expect(fakeSpawn.calls[0]!.options.stdio).toEqual(["ignore", "pipe", "ignore"]);
    expect(fakeSpawn.calls[0]!.options.env).toEqual({ SystemRoot: "C:\\Windows", USERPROFILE: "C:\\u" });
    expect(JSON.stringify(fakeSpawn.calls[0]!.options.env)).not.toContain("secret");
  });

  it("默认执行器超时与过大输出会终止子进程；非零退出/启动错误/不可信来源拒绝且不启动", async () => {
    const agy = writeFakeAgy(join(root, "bin-exec-timeout"));
    const timeoutSpawn = makeFakeSpawn();
    const timeoutExecutor = createAgyModelsExecutor({ spawnImpl: timeoutSpawn.spawnImpl, timeoutMs: 15 });
    expect(await queryAgyModels(timeoutExecutor, { app: "antigravity", deviceId: "local", executable: agy })).toEqual({
      ok: false,
      reason: "timeout",
    });
    expect(timeoutSpawn.child().kills.length).toBeGreaterThan(0);

    const overSpawn = makeFakeSpawn((child) => {
      queueMicrotask(() => child.stdout.emit("data", Buffer.alloc(40, 65)));
    });
    const overExecutor = createAgyModelsExecutor({
      spawnImpl: overSpawn.spawnImpl,
      timeoutMs: 200,
      maxStdoutBytes: 32,
    });
    expect(await queryAgyModels(overExecutor, { app: "antigravity", deviceId: "local", executable: agy })).toEqual({
      ok: false,
      reason: "oversized",
    });
    expect(overSpawn.child().kills.length).toBeGreaterThan(0);

    const exitSpawn = makeFakeSpawn((child) => {
      queueMicrotask(() => child.emit("close", 2));
    });
    expect(await queryAgyModels(
      createAgyModelsExecutor({ spawnImpl: exitSpawn.spawnImpl, timeoutMs: 100 }),
      { app: "antigravity", deviceId: "local", executable: agy },
    )).toEqual({ ok: false, reason: "exit-failed" });

    const errorSpawn = makeFakeSpawn((child) => {
      queueMicrotask(() => child.emit("error", new Error("ENOENT")));
    });
    expect(await queryAgyModels(
      createAgyModelsExecutor({ spawnImpl: errorSpawn.spawnImpl, timeoutMs: 100 }),
      { app: "antigravity", deviceId: "local", executable: agy },
    )).toEqual({ ok: false, reason: "spawn-failed" });

    let called = 0;
    const forbiddenSpawn = ((..._args: unknown[]) => {
      called += 1;
      throw new Error("must not spawn");
    }) as unknown as typeof spawn;
    const executor = createAgyModelsExecutor({ spawnImpl: forbiddenSpawn, timeoutMs: 50 });
    expect(await queryAgyModels(executor, { app: "workbuddy", deviceId: "local", executable: agy })).toEqual({
      ok: false,
      reason: "untrusted-source",
    });
    expect(await queryAgyModels(executor, { app: "antigravity", deviceId: "local", executable: process.execPath })).toEqual({
      ok: false,
      reason: "untrusted-source",
    });
    expect(called).toBe(0);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Host assembly probe integration tests                                                      */
/* ----------------------------------------------------------------------------------------- */

describe("宿主探测接线：agy models 只在本地 antigravity 明确握手成功后调用", () => {
  it("探测成功列出建议模型，仅建议列表进入能力；后续 targets/bind/send/observe 不再查询", async () => {
    const executed = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f = createFixture({ tag: "agy-models-success", executor: executed.executor });
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).not.toBeNull();
    expect(entry.capabilities.tiers.background).toBe("available");
    expect(entry.capabilities.models).toEqual(["group/deepseek-v4.1-flash", "auto/kimi-k3.2-flash"]);
    expect(executed.calls).toEqual([{ app: "antigravity", deviceId: "local", executable: f.agyExe }]);

    const targets = await f.assembly.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "antigravity", query: "",
    });
    expect(targets.complete).toBe(true);
    const scope = entry.scope!;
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
      model: "auto/kimi-k3.2-flash",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({
      app: "antigravity",
      deviceId: "local",
      nativeId: "acp-native-1",
      model: "auto/kimi-k3.2-flash",
    });
    expect(executed.calls).toHaveLength(1);

    const sent = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: bound.binding!.generation, requestId: "model-ok-1", text: "原文",
    });
    expect(sent.status).toBe("completed");
    expect(f.fake.prompts).toEqual([
      { sessionId: "acp-native-1", text: "原文", modelId: "auto/kimi-k3.2-flash" },
    ]);
    expect(executed.calls).toHaveLength(1);

    const observed = await f.assembly.runtime.handle.observe({
      sessionUid: "sess-1", expectedGeneration: bound.binding!.generation,
    });
    expect(observed.turns.length).toBeGreaterThan(0);
    expect(executed.calls).toHaveLength(1);

    const wb = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-1",
    });
    expect(entryOf(wb, "workbuddy").capabilities.models).toBeUndefined();
    expect(executed.calls).toHaveLength(1);
  });

  it("已有驱动模型证据优先：驱动自带 models 时不再调用 agy models 查询", async () => {
    const executed = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f = createFixture({
      tag: "agy-models-driver-first",
      executor: executed.executor,
      createDriverOverride: async (driverOptions) => {
        const driver: LinkDriver = {
          scope: driverOptions.scope,
          capabilities: {
            tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "unknown" },
            create: true,
            resume: true,
            context: false,
            observe: true,
            models: ["driver/verified-model"],
          },
          async ready(): Promise<void> {},
          async list() {
            return { targets: [], complete: true };
          },
          async inspect(nativeId: string) {
            return { status: "ready", target: { ...driverOptions.scope, nativeId, title: "合成" } };
          },
          async create(input) {
            return { ...driverOptions.scope, nativeId: "created", title: input.title };
          },
          async send() {
            return { status: "completed", reply: "ok" };
          },
          async close(): Promise<void> {},
        };
        return driver;
      },
    });
    const entry = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(entry.scope).not.toBeNull();
    expect(entry.capabilities.models).toEqual(["driver/verified-model"]);
    expect(executed.calls).toHaveLength(0);
  });

  it("查询超时、空输出、恶意控制字符与混用坏行均不伪造模型，探测握手仍保留真实可用性", async () => {
    const outcomes: Array<{ name: string; outcome: AgyModelsExecutorResult }> = [
      { name: "timeout", outcome: { ok: false, reason: "timeout" } },
      { name: "empty", outcome: { ok: true, stdout: "" } },
      {
        name: "malicious",
        outcome: { ok: true, stdout: `${SAMPLE_STDOUT}bad/model\tBad\u001b[31m\n` },
      },
      {
        name: "mixed",
        outcome: { ok: true, stdout: `${SAMPLE_STDOUT}malformed-without-tab\n` },
      },
    ];
    for (const item of outcomes) {
      let calls = 0;
      const executor: AgyModelsQueryExecutor = {
        async run() {
          calls += 1;
          return item.outcome;
        },
      };
      const f = createFixture({ tag: `agy-models-${item.name}`, executor });
      const entry = entryOf(await f.assembly.runtime.handle.probe({
        deviceId: "local", app: "antigravity", sessionUid: "sess-1",
      }), "antigravity");
      expect(entry.scope).not.toBeNull();
      expect(entry.capabilities.tiers.background).toBe("available");
      expect(entry.capabilities.models).toBeUndefined();
      expect(entry.detail).not.toMatch(/timeout|malformed|secret|Bad/i);
      expect(calls).toBe(1);
    }
  });

  it("查询失败后重探不沿用旧模型，不跨应用复用", async () => {
    let outcome: AgyModelsExecutorResult = { ok: true, stdout: SAMPLE_STDOUT };
    const calls: AgyModelsQueryRequest[] = [];
    const executor: AgyModelsQueryExecutor = {
      async run(request) {
        calls.push({ ...request });
        return outcome;
      },
    };
    const f = createFixture({ tag: "agy-models-fresh", executor });
    const first = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(first.capabilities.models).toEqual(["group/deepseek-v4.1-flash", "auto/kimi-k3.2-flash"]);
    outcome = { ok: false, reason: "timeout" };
    const second = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(second.scope).not.toBeNull();
    expect(second.capabilities.models).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("自定义启动入口不是 agy 可执行文件时不触发注入的模型查询（不可信来源）", async () => {
    const executed = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f = createFixture({
      tag: "agy-models-untrusted",
      executor: executed.executor,
      launchCommand: process.execPath,
    });
    const entry = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(entry.scope).not.toBeNull();
    expect(entry.capabilities.models).toBeUndefined();
    expect(executed.calls).toHaveLength(0);
  });

  it("会话不认所选模型时在投递前拒绝且不发信；协商失败同样零投递", async () => {
    const executed = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f = createFixture({
      tag: "agy-models-session-reject",
      executor: executed.executor,
      behavior: {
        models: { current: "group/deepseek-v4.1-flash", available: ["group/deepseek-v4.1-flash"] },
      },
    });
    const entry = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(entry.capabilities.models).toEqual(["group/deepseek-v4.1-flash", "auto/kimi-k3.2-flash"]);
    const scope = entry.scope!;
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
      model: "auto/kimi-k3.2-flash",
      keepContext: true,
    });
    expect(bound.binding?.model).toBe("auto/kimi-k3.2-flash");
    const sent = await f.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: bound.binding!.generation, requestId: "model-reject-1", text: "不得发出",
    });
    expect(sent.status).toBe("rejected");
    expect(sent.reason).toMatch(/ACP model not offered/);
    expect(f.fake.prompts).toEqual([]);

    const executed2 = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f2 = createFixture({
      tag: "agy-models-negotiate-fail",
      executor: executed2.executor,
      behavior: {
        models: {
          current: "group/deepseek-v4.1-flash",
          available: ["group/deepseek-v4.1-flash", "auto/kimi-k3.2-flash"],
        },
        negotiateFailure: "ACP model readback mismatch",
      },
    });
    const entry2 = entryOf(await f2.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    const scope2 = entry2.scope!;
    const bound2 = await f2.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "antigravity",
      profileId: scope2.profileId,
      workspace: scope2.workspace,
      nativeId: "acp-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      model: "auto/kimi-k3.2-flash",
      keepContext: true,
    });
    const sent2 = await f2.assembly.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: bound2.binding!.generation, requestId: "model-negotiate-fail-1", text: "不得发出",
    });
    expect(sent2.status).not.toBe("completed");
    expect(sent2.status).not.toBe("accepted");
    expect(f2.fake.prompts).toEqual([]);
  });

  it("握手权限负例（allow_once>0）不调用模型查询、不伪造模型、不发送", async () => {
    const executed = makeExecutor(() => ({ ok: true, stdout: SAMPLE_STDOUT }));
    const f = createFixture({
      tag: "agy-models-permission",
      executor: executed.executor,
      behavior: {
        allowOnce: 1,
        models: { current: "group/deepseek-v4.1-flash", available: ["group/deepseek-v4.1-flash"] },
      },
    });
    const entry = entryOf(await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "antigravity", sessionUid: "sess-1",
    }), "antigravity");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.background).not.toBe("available");
    expect(entry.capabilities.models).toBeUndefined();
    expect(executed.calls).toHaveLength(0);
    expect(f.fake.prompts).toEqual([]);
  });
});
