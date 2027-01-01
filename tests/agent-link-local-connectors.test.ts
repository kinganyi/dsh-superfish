/**
 * Local background connector registration tests (WorkBuddy / ZCode only).
 *
 * Two layers:
 *  1. Pure registry validation of the host-trusted plugin configuration (no process launch).
 *  2. Production host wiring through `applyForTest` in `src/host/index.ts` into the real ACP
 *     protocol driver (`createAcpLinkDriver` / PersistentAcpClientPool contract) with a
 *     synthetic in-memory pool port, temporary SQLite control database and temporary
 *     workspaces/config directories. No real WorkBuddy/ZCode/CLI application, account,
 *     credential, network or personal directory is touched.
 */
import { createHash } from "node:crypto";
import {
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
import type { LinkApp, LinkDiscovery, LinkScope } from "../src/shared/agent-link.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import {
  applyForTest,
  type AgentLinkHostTestSeams,
  type SuperfishRuntimeHandle,
} from "../src/host/index.ts";
import type { PanelRequestHandler, WebServerPeerLike } from "../src/host/panel-routes.ts";
import type {
  AcpLaunch,
  AcpSessionListPage,
  PersistentAcpClient,
} from "../src/host/acp-prototype/PersistentAcpClientPool.ts";
import type { AcpClientPoolLike } from "../src/host/agent-link-host.ts";
import {
  createLocalConnectorRegistry,
  LOCAL_CONNECTOR_APPS,
  LOCAL_CONNECTOR_EXECUTABLES,
  type AgentLinkLocalConnectorsConfig,
  type LocalConnectorRegistrationConfig,
} from "../src/host/adapters/agent-link-local-connectors.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const OWNER_PEER: WebServerPeerLike = { id: "connector-owner", principal: { kind: "owner", id: "owner-1" } };

let root = "";
let workspaceSeq = 0;
let dirSeq = 0;
let hostSeq = 0;
let sessionSeq = 0;
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENT_?LINK|SUPERFISH)/i.test(key)) delete process.env[key];
  }
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-local-connectors-"));
});

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

afterAll(() => {
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-local-connectors-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Fixtures                                                                                   */
/* ----------------------------------------------------------------------------------------- */

function newDir(tag: string): string {
  const dir = join(root, `${tag}-${++dirSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++workspaceSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function sha256OfFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function writeNativeProgram(dir: string, name: string, marker = "v1"): { path: string; sha256: string } {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  // Synthetic PE placeholder: only the native "MZ" header and stable bytes matter here.
  writeFileSync(file, Buffer.concat([
    Buffer.from("MZ synthetic native connector fixture ", "utf8"),
    Buffer.from(marker, "utf8"),
    Buffer.from([0, 0, 0, 0]),
  ]));
  const real = realpathSync(file);
  return { path: real, sha256: sha256OfFile(real) };
}

function writeTextProgram(dir: string, name: string, text = "synthetic text placeholder, not native"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, text, "utf8");
  return realpathSync(file);
}

function registration(
  executable: string,
  sha256: string,
  serverName: string,
  configDir: string,
): LocalConnectorRegistrationConfig {
  return { executable, sha256, serverName, configDir };
}

function fakeDiscovery(desktopDir: string): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "workbuddy" || app === "zcode",
    executable: null,
    dataDir: app === "workbuddy" || app === "zcode" ? desktopDir : null,
    detail: `合成发现：${app}`,
  }));
}

function expectedDesktopProfileId(app: LinkApp, accountDir: string): string {
  let real = accountDir;
  try {
    real = realpathSync(accountDir);
  } catch {
    /* keep lexical */
  }
  real = real.replace(/[\\/]+$/, "");
  if (process.platform === "win32") real = real.toLowerCase();
  return `acpp_${createHash("sha256").update(`acp-profile\0${app}\0${real}`).digest("hex").slice(0, 40)}`;
}

interface FakeHost {
  readonly ctx: HostContextLike;
  readonly listenerCount: (event: string) => number;
}

function createFakeHost(workspace: string): FakeHost {
  const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
  const services = new Map<string, unknown>();
  services.set("workspaceRegistry", {
    list: async () => [{ mainDirectory: workspace }],
  });
  services.set("tools", { include: () => () => {} });
  services.set("systemPrompt", { context: () => () => {} });
  services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  const ctx = {
    on(event: string, listener: (...args: unknown[]) => unknown): () => void {
      const list = handlers.get(event) ?? [];
      list.push(listener);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(listener);
        if (index >= 0) current.splice(index, 1);
      };
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as HostContextLike;
  return {
    ctx,
    listenerCount: (event) => (handlers.get(event) ?? []).length,
  };
}

interface InvokeResult {
  status: number;
  body: any;
}

async function invokePanel(
  handler: PanelRequestHandler,
  method: string,
  url: string,
  body?: Record<string, unknown>,
): Promise<InvokeResult> {
  const result: InvokeResult = { status: 0, body: null };
  const req = {
    method,
    url: `/superfish/api${url}`,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number) {
      result.status = status;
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
  await handler(req, res, OWNER_PEER);
  return result;
}

function entryOf(result: InvokeResult, app: LinkApp): Record<string, any> {
  const entries = result.body?.data?.entries;
  if (!Array.isArray(entries)) throw new Error(`response has no catalog entries: ${JSON.stringify(result.body)}`);
  const entry = entries.find((item: any) => item && item.app === app);
  if (!entry) throw new Error(`missing catalog entry ${app}`);
  return entry;
}

interface Booted {
  readonly handle: SuperfishRuntimeHandle;
  readonly host: FakeHost;
  readonly dataDir: string;
  stopped: boolean;
}

interface BootOptions {
  readonly workspace: string;
  readonly dataDir?: string;
  readonly host?: FakeHost;
  readonly config?: AgentLinkLocalConnectorsConfig;
  readonly pool?: AcpClientPoolLike;
}

function boot(options: BootOptions): Booted {
  const dataDir = options.dataDir ?? join(root, `data-${++dirSeq}`);
  mkdirSync(dataDir, { recursive: true });
  const host = options.host ?? createFakeHost(options.workspace);
  const seams: AgentLinkHostTestSeams = {
    discoverMetadata: async () => fakeDiscovery(join(root, "fake-desktop-domain")),
    ...(options.pool !== undefined ? { acpPool: options.pool } : {}),
  };
  const handle = applyForTest(
    host.ctx as never,
    {
      dataDir,
      aiWorkerEnabled: false,
      corpusBackfillOnBoot: false,
      stationRelayOnBoot: false,
      factoryPresetOnBoot: false,
      allowUnauthenticatedLocalOwner: false,
      ...(options.config !== undefined ? { agentLinkLocalConnectors: options.config } : {}),
    },
    seams,
  );
  const booted: Booted = { handle, host, dataDir, stopped: false };
  cleanups.push(async () => {
    if (!booted.stopped) {
      booted.stopped = true;
      await handle.disposeAsync().catch(() => {});
    }
  });
  return booted;
}

async function stop(booted: Booted): Promise<void> {
  if (booted.stopped) return;
  booted.stopped = true;
  await booted.handle.disposeAsync();
}

function ensureSourceSession(booted: Booted, workspace: string): string {
  const result = booted.handle.engine.upsertSession({
    host: "dsh",
    sessionId: `host-connector-${++sessionSeq}`,
    cwd: workspace,
    title: `连接器源会话 ${sessionSeq}`,
    status: "active",
  });
  if (!result.ok || !result.data) throw new Error(`session upsert failed: ${JSON.stringify(result)}`);
  return result.data.sessionUid;
}

function readSettingsKv(dataDir: string, pattern: string): Array<{ key: string; value_json: string }> {
  const db = openSqlite(join(dataDir, "control.sqlite"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE ?").all(pattern);
    return Array.isArray(rows)
      ? rows.filter((row): row is { key: string; value_json: string } =>
          typeof row === "object" && row !== null && typeof (row as any).key === "string"
          && typeof (row as any).value_json === "string")
      : [];
  } finally {
    db.close();
  }
}

/* ----------------------------------------------------------------------------------------- */
/* Synthetic ACP pool port / client                                                           */
/* ----------------------------------------------------------------------------------------- */

interface FakeTurn {
  role: "user" | "assistant";
  text: string;
}

interface ConnectorBehavior {
  agentName: string;
  agentVersion?: string;
  agentCapabilities?: Record<string, unknown> | null;
  allowOnce?: number;
  acquireError?: unknown;
  listError?: { code: number; message: string };
  sessions?: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>;
  histories?: Record<string, FakeTurn[]>;
  promptReply?: (text: string) => { text: string; stopReason: string };
}

interface ConnectorBundle {
  readonly key: string;
  readonly command: string;
  readonly behavior: ConnectorBehavior;
  readonly client: PersistentAcpClient;
  readonly prompts: Array<{ sessionId: string; text: string }>;
  readonly histories: Map<string, FakeTurn[]>;
  readonly sessions: Array<{ sessionId: string; cwd: string; title?: string; updatedAt?: string }>;
  listCalls: number;
  loadCalls: number;
  refreshCalls: number;
  newSessionCalls: number;
  readonly releaseCalls: string[];
}

interface FakeConnectorPool {
  readonly pool: AcpClientPoolLike;
  readonly acquires: AcpLaunch[];
  readonly bundles: Map<string, ConnectorBundle>;
  readonly closeCalls: string[];
  readonly stats: { shutdownCalls: number };
  readonly behaviorFor: (launch: AcpLaunch) => ConnectorBehavior;
}

function makeConnectorBundle(
  launch: AcpLaunch,
  key: string,
  workspace: string,
  behavior: ConnectorBehavior,
): ConnectorBundle {
  const sessions = (behavior.sessions ?? [
    { sessionId: "connector-native-1", cwd: workspace, title: "合成后台会话一", updatedAt: "v0" },
    { sessionId: "connector-native-2", cwd: workspace, title: "合成后台会话二", updatedAt: "v0" },
  ]).map((session) => ({ ...session }));
  const histories = new Map<string, FakeTurn[]>();
  for (const session of sessions) {
    histories.set(session.sessionId, (behavior.histories?.[session.sessionId] ?? []).map((turn) => ({ ...turn })));
  }
  const prompts: Array<{ sessionId: string; text: string }> = [];
  let seq = 0;
  let version = 0;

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
    const listed = sessions.find((session) => session.sessionId === sessionId);
    if (listed) listed.updatedAt = `v${++version}`;
    return result;
  }

  const initializedAgentInfo = {
    name: behavior.agentName,
    version: behavior.agentVersion ?? "1.0.0",
  };
  const rawClient = {
    key,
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
      bundle.newSessionCalls += 1;
      seq += 1;
      const sessionId = `connector-new-${seq}`;
      sessions.push({ sessionId, cwd, updatedAt: `v${++version}` });
      histories.set(sessionId, []);
      return sessionId;
    },
    async listSessions(input: { cwd?: string; cursor?: string | null } = {}): Promise<AcpSessionListPage> {
      bundle.listCalls += 1;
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
      bundle.loadCalls += 1;
      return {
        configOptions: null,
        replay: (histories.get(sessionId) ?? []).map((turn) => ({ ...turn })),
      };
    },
    async refreshSession(sessionId: string): Promise<{ configOptions: null; replay: FakeTurn[] }> {
      bundle.refreshCalls += 1;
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
    releaseSession(sessionId: string): boolean {
      bundle.releaseCalls.push(sessionId);
      return true;
    },
  };
  const bundle: ConnectorBundle = {
    key,
    command: launch.command,
    behavior,
    client: rawClient as unknown as PersistentAcpClient,
    prompts,
    histories,
    sessions,
    listCalls: 0,
    loadCalls: 0,
    refreshCalls: 0,
    newSessionCalls: 0,
    releaseCalls: [],
  };
  return bundle;
}

function makeFakeConnectorPool(
  workspace: string,
  behaviorFor: ConnectorBehavior | ((launch: AcpLaunch) => ConnectorBehavior),
): FakeConnectorPool {
  const acquires: AcpLaunch[] = [];
  const bundles = new Map<string, ConnectorBundle>();
  const closeCalls: string[] = [];
  const stats = { shutdownCalls: 0 };
  const resolveBehavior = typeof behaviorFor === "function" ? behaviorFor : () => behaviorFor;
  const pool: AcpClientPoolLike = {
    async acquire(launch: AcpLaunch): Promise<PersistentAcpClient> {
      const behavior = resolveBehavior(launch);
      if (behavior.acquireError !== undefined) throw behavior.acquireError;
      acquires.push({
        ...launch,
        args: [...(launch.args ?? [])],
        env: { ...(launch.env ?? {}) },
      });
      const key = typeof launch.key === "string" && launch.key.length > 0 ? launch.key : `cmd:${launch.command}`;
      let bundle = bundles.get(key);
      if (!bundle) {
        bundle = makeConnectorBundle(launch, key, workspace, behavior);
        bundles.set(key, bundle);
      }
      return bundle.client;
    },
    async close(key: string) {
      closeCalls.push(key);
      bundles.delete(key);
    },
    async shutdown() {
      stats.shutdownCalls += 1;
      bundles.clear();
    },
  };
  return { pool, acquires, bundles, closeCalls, stats, behaviorFor: resolveBehavior };
}

function bundleForCommand(fakePool: FakeConnectorPool, command: string): ConnectorBundle {
  for (const bundle of fakePool.bundles.values()) {
    if (bundle.command === command) return bundle;
  }
  throw new Error(`no bundle for command ${command}`);
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Pure registry validation                                                                */
/* ----------------------------------------------------------------------------------------- */

describe("本地连接器登记（仅宿主以受信配置显式登记 WorkBuddy / ZCode）", () => {
  it("默认未配置；坏格式、未知应用/字段、缺字段、错摘要格式、坏协议名一律保守拒绝", () => {
    for (const app of LOCAL_CONNECTOR_APPS) {
      const none = createLocalConnectorRegistry(undefined).evaluate(app);
      expect(none.state).toBe("unconfigured");
      expect(none.reason).toMatch(/未配置|未经证实/);
      expect(none.connector).toBeUndefined();
    }
    for (const badRoot of [null, [], "workbuddy", 42, { antigravity: {} }, { workbuddy: {}, chatgpt: {} }]) {
      const registry = createLocalConnectorRegistry(badRoot);
      for (const app of LOCAL_CONNECTOR_APPS) {
        const evaluated = registry.evaluate(app);
        expect(evaluated.state, JSON.stringify(badRoot)).toBe("restricted");
        expect(evaluated.connector).toBeUndefined();
      }
    }

    const dir = newDir("unit-bad-format");
    const exe = writeNativeProgram(dir, "codebuddy.exe");
    const configDir = newDir("unit-bad-format-config");
    const base = { executable: exe.path, sha256: exe.sha256, serverName: "connector-svc", configDir };
    const badEntries: Array<{ label: string; entry: Record<string, unknown> }> = [
      { label: "custom args", entry: { ...base, args: ["--acp", "--danger"] } },
      { label: "custom env", entry: { ...base, env: { EVIL: "1" } } },
      { label: "command instead of executable", entry: { ...base, command: exe.path } },
      { label: "script field", entry: { ...base, script: "evil.ps1" } },
      { label: "trusted claim", entry: { ...base, trusted: true } },
      { label: "missing executable", entry: { sha256: exe.sha256, serverName: "connector-svc", configDir } },
      { label: "relative executable", entry: { ...base, executable: "codebuddy.exe" } },
      { label: "bad sha length", entry: { ...base, sha256: "abcd" } },
      { label: "non-hex sha", entry: { ...base, sha256: "z".repeat(64) } },
      { label: "empty server name", entry: { ...base, serverName: "" } },
      { label: "padded server name", entry: { ...base, serverName: " connector-svc " } },
      { label: "relative configDir", entry: { ...base, configDir: "relative-config" } },
    ];
    for (const item of badEntries) {
      const registry = createLocalConnectorRegistry({ workbuddy: item.entry });
      const evaluated = registry.evaluate("workbuddy");
      expect(evaluated.state, item.label).toBe("restricted");
      expect(evaluated.connector, item.label).toBeUndefined();
      expect(evaluated.reason, item.label).toMatch(/不支持|格式|字段|校验值|协议服务名|配置域|参数|可执行文件/);
    }

    // ZCode requires an explicit isolated configDir (never guessed / never desktop ~/.zcode).
    const zcode = createLocalConnectorRegistry({
      zcode: { executable: join(dir, "zcode-acp-connector.exe"), sha256: exe.sha256, serverName: "connector-svc" },
    }).evaluate("zcode");
    expect(zcode.state).toBe("restricted");
    expect(zcode.reason).toContain("configDir");

    // Unknown application names / merge attempts are rejected at the root.
    const unknownRoot = createLocalConnectorRegistry({ workbuddy: base, zcode: base, extra: base });
    expect(unknownRoot.evaluate("workbuddy").state).toBe("restricted");
    expect(unknownRoot.evaluate("zcode").state).toBe("restricted");
  });

  it("错误程序、桌面启动器、近似名、解释器/脚本、文本占位与过期摘要均拒绝，绝不构造启动命令", () => {
    const dir = newDir("unit-wrong-program");
    const desktop = writeNativeProgram(dir, "WorkBuddy.exe");
    const desktopVersioned = writeNativeProgram(dir, "WorkBuddy-app.exe");
    const zcodeDesktop = writeNativeProgram(dir, "ZCode.exe");
    const node = writeNativeProgram(dir, "node.exe");
    const cmd = writeTextProgram(dir, "codebuddy.cmd", "@echo off\r\ncodebuddy --acp\r\n");
    const nearNames = ["codebuddy-lite.exe", "codebuddy-cli.exe", "CodeBuddy2.exe", "codebuddy.exe.bak"];
    const zcodeNearNames = ["zcode-connector.exe", "zcode-acp-connector-lite.exe", "ZCode-ACP-Connector2.exe"];
    const textExe = writeTextProgram(dir, "codebuddy.exe", "not a native executable");
    const configDir = newDir("unit-wrong-config");
    const serverName = "connector-svc";

    const checkRejected = (app: "workbuddy" | "zcode", entry: LocalConnectorRegistrationConfig, pattern: RegExp): void => {
      const registry = createLocalConnectorRegistry({ [app]: entry });
      const evaluated = registry.evaluate(app);
      expect(evaluated.state, `${app}:${entry.executable}`).toBe("restricted");
      expect(evaluated.connector).toBeUndefined();
      expect(evaluated.reason, `${app}:${entry.executable}`).toMatch(pattern);
    };

    checkRejected("workbuddy", registration(desktop.path, desktop.sha256, serverName, configDir), /桌面启动器|桌面程序|后台服务/);
    checkRejected("workbuddy", registration(desktopVersioned.path, desktopVersioned.sha256, serverName, configDir), /桌面启动器|桌面程序|后台服务/);
    checkRejected("zcode", registration(zcodeDesktop.path, zcodeDesktop.sha256, serverName, configDir), /桌面程序|私有 app-server|后台服务/);
    checkRejected("workbuddy", registration(node.path, node.sha256, serverName, configDir), /解释器|批处理|桌面程序|后台服务/);
    checkRejected("workbuddy", registration(cmd, sha256OfFile(cmd), serverName, configDir), /可执行文件|原生|批处理|固定入口/);
    for (const name of nearNames) {
      const near = writeNativeProgram(dir, name);
      checkRejected("workbuddy", registration(near.path, near.sha256, serverName, configDir), /固定入口|可执行文件名|原生/);
    }

    const zcodeConnector = writeNativeProgram(dir, "zcode-acp-connector.exe");
    checkRejected("zcode", registration(node.path, node.sha256, serverName, configDir), /解释器|批处理|桌面程序|后台服务/);
    for (const name of zcodeNearNames) {
      const near = writeNativeProgram(dir, name);
      checkRejected("zcode", registration(near.path, near.sha256, serverName, configDir), /固定入口|可执行文件名/);
    }

    // Text placeholder named exactly like the fixed entry: valid digest but not a native executable.
    checkRejected("workbuddy", registration(textExe, sha256OfFile(textExe), serverName, configDir), /有效的可执行文件|原生/);

    // Stale/expired expected digest for an otherwise valid native connector.
    const fresh = writeNativeProgram(dir, "codebuddy.exe", "fresh");
    const stale = createLocalConnectorRegistry({
      workbuddy: registration(fresh.path, "0".repeat(64), serverName, configDir),
    }).evaluate("workbuddy");
    expect(stale.state).toBe("restricted");
    expect(stale.reason).toMatch(/摘要不符|摘要已过期|校验值/);

    // A well-formed native connector with matching digest is ready.
    const good = writeNativeProgram(dir, "codebuddy.exe", "good");
    const ready = createLocalConnectorRegistry({
      workbuddy: registration(good.path, good.sha256, serverName, configDir),
    }).evaluate("workbuddy");
    expect(ready.state).toBe("ready");
    expect(ready.connector?.executable).toBe(good.path);
  });

  it("配置域隔离桌面目录：WorkBuddy 默认 ~/.codebuddy；ZCode 必须显式独立 configDir；两连接器不得共用", () => {
    const saved = {
      USERPROFILE: process.env.USERPROFILE,
      HOME: process.env.HOME,
      WORKBUDDY_HOME: process.env.WORKBUDDY_HOME,
      ZCODE_HOME: process.env.ZCODE_HOME,
      ZCODE_DATA_BASE_DIR: process.env.ZCODE_DATA_BASE_DIR,
    };
    const home = newDir("unit-home");
    const desktopWb = join(home, ".workbuddy");
    const desktopZc = join(home, ".zcode");
    mkdirSync(desktopWb, { recursive: true });
    mkdirSync(desktopZc, { recursive: true });
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    delete process.env.WORKBUDDY_HOME;
    delete process.env.ZCODE_HOME;
    delete process.env.ZCODE_DATA_BASE_DIR;
    try {
      const dir = newDir("unit-domain");
      const wbExe = writeNativeProgram(dir, "codebuddy.exe");
      const zcExe = writeNativeProgram(dir, "zcode-acp-connector.exe");

      // WorkBuddy without configDir defaults to official CLI ~/.codebuddy (not desktop ~/.workbuddy).
      const defaultWb = createLocalConnectorRegistry({
        workbuddy: { executable: wbExe.path, sha256: wbExe.sha256, serverName: "svc" },
      }).evaluate("workbuddy");
      expect(defaultWb.state).toBe("ready");
      expect(defaultWb.connector?.configDir.toLowerCase()).toBe(join(home, ".codebuddy").toLowerCase());

      for (const [label, configDir] of [
        ["workbuddy desktop domain", join(home, ".workbuddy")],
        ["workbuddy desktop subdir", join(home, ".workbuddy", "sessions")],
        ["zcode desktop domain", join(home, ".zcode")],
        ["zcode desktop subdir", join(home, ".zcode", "cli", "db")],
        ["home directory", home],
      ] as const) {
        const wb = createLocalConnectorRegistry({
          workbuddy: { executable: wbExe.path, sha256: wbExe.sha256, serverName: "svc", configDir },
        }).evaluate("workbuddy");
        expect(wb.state, label).toBe("restricted");
        expect(wb.reason, label).toMatch(/配置域|桌面数据|范围过大/);
        const zc = createLocalConnectorRegistry({
          zcode: { executable: zcExe.path, sha256: zcExe.sha256, serverName: "svc", configDir },
        }).evaluate("zcode");
        expect(zc.state, label).toBe("restricted");
      }

      const shared = newDir("unit-shared-domain");
      const bothSame = createLocalConnectorRegistry({
        workbuddy: { executable: wbExe.path, sha256: wbExe.sha256, serverName: "svc", configDir: shared },
        zcode: { executable: zcExe.path, sha256: zcExe.sha256, serverName: "svc", configDir: shared },
      });
      for (const app of LOCAL_CONNECTOR_APPS) {
        const evaluated = bothSame.evaluate(app);
        expect(evaluated.state).toBe("restricted");
        expect(evaluated.reason).toContain("不得与其他连接器共用");
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("就绪登记固定调用方式/permissionPolicy=reject/固定配置环境映射，配置档案与桌面域分开并随配置变化", () => {
    const dir = newDir("unit-ready");
    const wb = writeNativeProgram(dir, "codebuddy.exe");
    const zc = writeNativeProgram(dir, "zcode-acp-connector.exe");
    const wbConfig = newDir("unit-ready-wb-config");
    const zcConfig = newDir("unit-ready-zc-config");
    const config: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wb.path, wb.sha256, "wb-acp-svc", wbConfig),
      zcode: registration(zc.path, zc.sha256, "zc-acp-svc", zcConfig),
    };
    const registry = createLocalConnectorRegistry(config);
    const wbEval = registry.evaluate("workbuddy");
    const zcEval = registry.evaluate("zcode");
    expect(wbEval.state).toBe("ready");
    expect(zcEval.state).toBe("ready");
    expect(wbEval.reason).toContain("CODEBUDDY_CONFIG_DIR");
    expect(wbEval.reason).toContain("尚未经真实程序实测");
    expect(wbEval.reason).not.toContain("配置域已隔离");
    expect(zcEval.reason).toContain("ZCODE_ACP_CONFIG_DIR");
    expect(zcEval.reason).toContain("尚未经真实程序实测");
    expect(zcEval.reason).not.toContain("配置域已隔离");
    const wbConnector = wbEval.connector!;
    const zcConnector = zcEval.connector!;

    const workspace = newDir("unit-ready-ws");
    expect(registry.launchFor(wbConnector, workspace)).toEqual({
      command: wb.path,
      args: ["--acp"],
      cwd: workspace,
      permissionPolicy: "reject",
      env: { CODEBUDDY_CONFIG_DIR: wbConfig },
    });
    expect(registry.launchFor(zcConnector, workspace)).toEqual({
      command: zc.path,
      args: [],
      cwd: workspace,
      permissionPolicy: "reject",
      env: { ZCODE_ACP_CONFIG_DIR: zcConfig },
    });
    expect(Object.keys(registry.launchFor(wbConnector, workspace).env ?? {})).toEqual(["CODEBUDDY_CONFIG_DIR"]);
    expect(Object.keys(registry.launchFor(zcConnector, workspace).env ?? {})).toEqual(["ZCODE_ACP_CONFIG_DIR"]);

    // Profile/account/fingerprint reflect the actual service and isolated domain, never just
    // the OS user name or the legacy desktop domain.
    const wbProfile = registry.profileIdFor(wbConnector);
    const zcProfile = registry.profileIdFor(zcConnector);
    expect(wbProfile).toMatch(/^acpp_[0-9a-f]{40}$/);
    expect(zcProfile).toMatch(/^acpp_[0-9a-f]{40}$/);
    expect(wbProfile).not.toBe(zcProfile);
    expect(wbProfile).not.toBe(expectedDesktopProfileId("workbuddy", wbConfig));
    expect(zcProfile).not.toBe(expectedDesktopProfileId("zcode", zcConfig));
    const wbAccount = registry.accountRefFor(wbConnector, "user-a");
    const zcAccount = registry.accountRefFor(zcConnector, "user-a");
    expect(wbAccount).toMatch(/^acct_[0-9a-f]{32}$/);
    expect(wbAccount).not.toBe(zcAccount);
    const wbFp = registry.fingerprintFor(wbConnector, workspace, wbAccount, "wb-acp-svc", "1.2.3");
    expect(wbFp).toMatch(/^acpf_[0-9a-f]{40}$/);
    const wbFpOtherVersion = registry.fingerprintFor(wbConnector, workspace, wbAccount, "wb-acp-svc", "1.2.4");
    expect(wbFpOtherVersion).not.toBe(wbFp);
    const wbFpOtherWorkspace = registry.fingerprintFor(wbConnector, newDir("unit-other-ws"), wbAccount, "wb-acp-svc", "1.2.3");
    expect(wbFpOtherWorkspace).not.toBe(wbFp);

    // Any trusted configuration change produces a new config digest/profile/fingerprint.
    const config2: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wb.path, wb.sha256, "wb-acp-svc-v2", wbConfig),
      zcode: registration(zc.path, zc.sha256, "zc-acp-svc", zcConfig),
    };
    const registry2 = createLocalConnectorRegistry(config2);
    const wbConnector2 = registry2.evaluate("workbuddy").connector!;
    expect(registry2.profileIdFor(wbConnector2)).not.toBe(wbProfile);
    expect(registry2.configDigestOf(wbConnector2)).not.toBe(registry.configDigestOf(wbConnector));
    // Changing only configDir changes the fixed env value, profile, account tag and fingerprint.
    const configDirB = newDir("unit-ready-wb-config-b");
    const registry3 = createLocalConnectorRegistry({
      workbuddy: registration(wb.path, wb.sha256, "wb-acp-svc", configDirB),
      zcode: registration(zc.path, zc.sha256, "zc-acp-svc", zcConfig),
    });
    const wbConnector3 = registry3.evaluate("workbuddy").connector!;
    expect(registry3.launchFor(wbConnector3, workspace).env).toEqual({ CODEBUDDY_CONFIG_DIR: configDirB });
    expect(registry3.profileIdFor(wbConnector3)).not.toBe(wbProfile);
    expect(registry3.configDigestOf(wbConnector3)).not.toBe(registry.configDigestOf(wbConnector));
    const wbAccount3 = registry3.accountRefFor(wbConnector3, "user-a");
    expect(wbAccount3).not.toBe(wbAccount);
    const wbFp3 = registry3.fingerprintFor(wbConnector3, workspace, wbAccount3, "wb-acp-svc", "1.2.3");
    expect(wbFp3).not.toBe(wbFp);
    // Source mapping is snapshotted: mutating the input object later cannot change the registry.
    const mutable = { workbuddy: { ...registration(wb.path, wb.sha256, "wb-acp-svc", wbConfig) } };
    const snapshotRegistry = createLocalConnectorRegistry(mutable);
    (mutable.workbuddy as any).executable = zc.path;
    (mutable.workbuddy as any).args = ["--evil"];
    expect(snapshotRegistry.evaluate("workbuddy").state).toBe("ready");
    expect(snapshotRegistry.evaluate("workbuddy").connector?.executable).toBe(wb.path);
    expect(snapshotRegistry.evaluate("workbuddy").connector?.args).toEqual(["--acp"]);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. Production wiring: applyForTest -> assembly -> runtime -> real ACP driver -> fake pool  */
/* ----------------------------------------------------------------------------------------- */

describe("生产接线 applyForTest → 真实 ACP 驱动 → 合成池端口", () => {
  it("未配置：目录/探测只读不启动，给出未配置的准确原因，前端候选路径不被保存或当命令", async () => {
    const workspace = newWorkspace("unconfigured");
    const candidates = newDir("unconfigured-candidates");
    const wbDesktop = writeNativeProgram(candidates, "WorkBuddy.exe");
    const zcDesktop = writeNativeProgram(candidates, "ZCode.exe");
    const fakePool = makeFakeConnectorPool(workspace, {
      agentName: "never-started",
    });
    const booted = boot({ workspace, pool: fakePool.pool });

    const before = await invokePanel(booted.handle.panelHandler, "GET", "/agent-links/catalog?deviceId=local");
    expect(before.status).toBe(200);
    expect(before.body.ok).toBe(true);
    const wbBefore = entryOf(before, "workbuddy");
    const zcBefore = entryOf(before, "zcode");
    expect(wbBefore.scope).toBeNull();
    expect(wbBefore.capabilities.tiers.background).toBe("unknown");
    expect(wbBefore.detail).toContain("未配置 WorkBuddy 独立后台连接器");
    expect(wbBefore.detail).toContain("未经证实");
    expect(zcBefore.scope).toBeNull();
    expect(zcBefore.capabilities.tiers.background).toBe("unsupported");
    expect(zcBefore.detail).toContain("未配置 ZCode 独立后台连接器");
    expect(zcBefore.detail).toContain("私有接口");
    expect(fakePool.acquires).toHaveLength(0);
    expect(readSettingsKv(booted.dataDir, "agent_link_selections:v1")).toHaveLength(0);

    for (const [app, executable] of [
      ["workbuddy", wbDesktop.path],
      ["zcode", zcDesktop.path],
    ] as const) {
      const probed = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local",
        app,
        executable,
      });
      expect(probed.status, app).toBe(200);
      const entry = entryOf(probed, app);
      expect(entry.scope, app).toBeNull();
      expect(entry.capabilities.tiers.background, app).not.toBe("available");
      expect(entry.capabilities.create, app).toBe(false);
      expect(entry.detail, app).toMatch(/未配置|未经证实/);
    }
    expect(fakePool.acquires).toHaveLength(0);
    expect(readSettingsKv(booted.dataDir, "agent_link_selections:v1")).toHaveLength(0);
    // Request-supplied env/configDir are unknown fields and can never launch or configure an
    // unconfigured local connector.
    for (const forgedField of ["env", "configDir"] as const) {
      const forged = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local",
        app: "workbuddy",
        [forgedField]: forgedField === "env" ? { CODEBUDDY_CONFIG_DIR: candidates } : candidates,
      });
      expect(forged.status, forgedField).toBe(400);
      expect(forged.body.ok, forgedField).toBe(false);
      expect(String(forged.body.error?.code ?? ""), forgedField).toMatch(/UNKNOWN_FIELD|INVALID_INPUT/);
    }
    expect(fakePool.acquires).toHaveLength(0);

    await stop(booted);
    expect(booted.host.listenerCount("workspace/session-deleted")).toBe(0);
    expect(booted.host.listenerCount("agent/pre-step")).toBe(0);
  });

  it("错误程序、近似名、坏格式与过期摘要在真实装配中均拒绝启动并给出受限原因", async () => {
    const workspace = newWorkspace("restricted");
    const dir = newDir("restricted-fixtures");
    const desktop = writeNativeProgram(dir, "WorkBuddy.exe");
    const near = writeNativeProgram(dir, "codebuddy-lite.exe");
    const connectorDir = newDir("restricted-install");
    const zcConnector = writeNativeProgram(connectorDir, "zcode-acp-connector.exe", "stale-v1");
    const configDir = newDir("restricted-config");

    // Boot A: WorkBuddy desktop launcher + ZCode stale digest.
    const poolA = makeFakeConnectorPool(workspace, { agentName: "never-started" });
    const bootA = boot({
      workspace,
      pool: poolA.pool,
      config: {
        workbuddy: registration(desktop.path, desktop.sha256, "never-started", configDir),
        zcode: registration(zcConnector.path, "0".repeat(64), "never-started", configDir),
      },
    });
    const catalogA = await invokePanel(bootA.handle.panelHandler, "GET", "/agent-links/catalog?deviceId=local");
    expect(catalogA.status).toBe(200);
    const wbA = entryOf(catalogA, "workbuddy");
    const zcA = entryOf(catalogA, "zcode");
    expect(wbA.scope).toBeNull();
    expect(wbA.capabilities.tiers.background).toBe("setup");
    expect(wbA.detail).toMatch(/桌面程序|桌面启动器/);
    expect(zcA.scope).toBeNull();
    expect(zcA.capabilities.tiers.background).toBe("setup");
    expect(zcA.detail).toMatch(/摘要不符|摘要已过期/);
    expect(poolA.acquires).toHaveLength(0);

    for (const app of ["workbuddy", "zcode"] as const) {
      const probed = await invokePanel(bootA.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local",
        app,
      });
      expect(probed.status, app).toBe(200);
      const entry = entryOf(probed, app);
      expect(entry.scope, app).toBeNull();
      expect(entry.capabilities.tiers.background, app).toBe("setup");
      expect(entry.capabilities.create, app).toBe(false);
    }
    expect(poolA.acquires).toHaveLength(0);
    expect(readSettingsKv(bootA.dataDir, "agent_link_fp:%")).toHaveLength(0);
    expect(readSettingsKv(bootA.dataDir, "agent_link_selections:v1")).toHaveLength(0);
    await stop(bootA);

    // Boot B: near-name executable + bad config shape (custom args field).
    const poolB = makeFakeConnectorPool(workspace, { agentName: "never-started" });
    const bootB = boot({
      workspace,
      pool: poolB.pool,
      config: {
        workbuddy: registration(near.path, near.sha256, "never-started", configDir),
        zcode: {
          executable: zcConnector.path,
          sha256: zcConnector.sha256,
          serverName: "never-started",
          configDir,
          args: ["--evil"],
        } as unknown as LocalConnectorRegistrationConfig,
      },
    });
    const catalogB = await invokePanel(bootB.handle.panelHandler, "GET", "/agent-links/catalog?deviceId=local");
    const wbB = entryOf(catalogB, "workbuddy");
    const zcB = entryOf(catalogB, "zcode");
    expect(wbB.scope).toBeNull();
    expect(wbB.capabilities.tiers.background).toBe("setup");
    expect(wbB.detail).toContain("固定入口");
    expect(zcB.scope).toBeNull();
    expect(zcB.capabilities.tiers.background).toBe("setup");
    expect(zcB.detail).toContain("不支持的字段");
    expect(poolB.acquires).toHaveLength(0);
    await stop(bootB);
  });

  it("错误候选/权限拒绝/错误服务名/缺列表与加载：不建立范围、不写证明、不启动任意候选路径", async () => {
    const workspace = newWorkspace("handshake-reject");
    const installDir = newDir("handshake-install");
    const wbConnector = writeNativeProgram(installDir, "codebuddy.exe", "wb-good");
    const zcConnector = writeNativeProgram(installDir, "zcode-acp-connector.exe", "zc-good");
    const desktop = writeNativeProgram(installDir, "WorkBuddy.exe", "desktop");
    const configDirWb = newDir("handshake-config-wb");
    const configDirZc = newDir("handshake-config-zc");
    const config: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wbConnector.path, wbConnector.sha256, "local-connector-acp", configDirWb),
      zcode: registration(zcConnector.path, zcConnector.sha256, "local-connector-acp", configDirZc),
    };

    // Boot 1: frontend desktop candidate + permission allow_once>0 for workbuddy; wrong server name for zcode.
    const pool1 = makeFakeConnectorPool(workspace, (launch) => {
      if (launch.command === wbConnector.path) {
        return { agentName: "local-connector-acp", allowOnce: 1 };
      }
      return { agentName: "wrong-server" };
    });
    const boot1 = boot({ workspace, pool: pool1.pool, config });

    const wrongCandidate = await invokePanel(boot1.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local",
      app: "workbuddy",
      executable: desktop.path,
    });
    expect(wrongCandidate.status).toBe(200);
    const wrongEntry = entryOf(wrongCandidate, "workbuddy");
    expect(wrongEntry.scope).toBeNull();
    expect(wrongEntry.detail).toContain("实际 ACP 启动入口不一致");
    expect(pool1.acquires).toHaveLength(0);
    expect(readSettingsKv(boot1.dataDir, "agent_link_selections:v1")).toHaveLength(0);

    const wbProbe = await invokePanel(boot1.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local",
      app: "workbuddy",
    });
    expect(wbProbe.status).toBe(200);
    const wbEntry = entryOf(wbProbe, "workbuddy");
    expect(wbEntry.scope).toBeNull();
    expect(wbEntry.detail).toMatch(/allowed permission|reject-only/);
    expect(pool1.acquires).toHaveLength(2);
    expect(pool1.acquires.every((launch) => launch.command === wbConnector.path)).toBe(true);
    expect(pool1.acquires[0]!.args).toEqual(["--acp"]);
    expect(pool1.acquires[0]!.permissionPolicy).toBe("reject");

    const zcProbe = await invokePanel(boot1.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local",
      app: "zcode",
    });
    expect(zcProbe.status).toBe(200);
    const zcEntry = entryOf(zcProbe, "zcode");
    expect(zcEntry.scope).toBeNull();
    expect(zcEntry.detail).toContain("协议服务名");
    expect(zcEntry.detail).toContain("不符");
    expect(pool1.acquires).toHaveLength(3);
    expect(pool1.acquires.filter((launch) => launch.command === zcConnector.path)).toHaveLength(1);
    expect(pool1.acquires[2]!.command).toBe(zcConnector.path);
    expect(pool1.acquires[2]!.args).toEqual([]);
    expect(readSettingsKv(boot1.dataDir, "agent_link_fp:%")).toHaveLength(0);
    await stop(boot1);

    // Boot 2: correct server name but missing load capability / missing list capability.
    const pool2 = makeFakeConnectorPool(workspace, (launch) => {
      if (launch.command === wbConnector.path) {
        return {
          agentName: "local-connector-acp",
          agentCapabilities: { loadSession: false, sessionCapabilities: { list: {} } },
        };
      }
      return {
        agentName: "local-connector-acp",
        agentCapabilities: { loadSession: true, sessionCapabilities: {} },
      };
    });
    const boot2 = boot({ workspace, pool: pool2.pool, config });
    for (const app of ["workbuddy", "zcode"] as const) {
      const probed = await invokePanel(boot2.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local",
        app,
      });
      expect(probed.status, app).toBe(200);
      const entry = entryOf(probed, app);
      expect(entry.scope, app).toBeNull();
      expect(entry.detail, app).toMatch(/session\/list|session\/load/);
      expect(entry.capabilities.create, app).toBe(false);
      expect(entry.capabilities.resume, app).toBe(false);
      expect(entry.capabilities.observe, app).toBe(false);
    }
    expect(pool2.acquires).toHaveLength(6);
    expect(pool2.acquires.filter((launch) => launch.command === wbConnector.path)).toHaveLength(3);
    expect(pool2.acquires.filter((launch) => launch.command === zcConnector.path)).toHaveLength(3);
    expect(readSettingsKv(boot2.dataDir, "agent_link_fp:%")).toHaveLength(0);
    await stop(boot2);
  });

  it("已核验全链路：固定启动、握手、列表/加载、绑定、只读观察、正文不改写；目录读取不启动，清理释放", async () => {
    const workspace = newWorkspace("full-flow");
    const otherWorkspace = newWorkspace("full-flow-other");
    const dir = newDir("full-flow-fixtures");
    const wbConnector = writeNativeProgram(dir, "codebuddy.exe", "wb-full");
    const zcConnector = writeNativeProgram(dir, "zcode-acp-connector.exe", "zc-full");
    const configDirWb = newDir("full-flow-config-wb");
    const configDirZc = newDir("full-flow-config-zc");
    const config: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wbConnector.path, wbConnector.sha256, "local-connector-acp", configDirWb),
      zcode: registration(zcConnector.path, zcConnector.sha256, "local-connector-acp", configDirZc),
    };
    const registry = createLocalConnectorRegistry(config);
    const wbExpectedProfile = registry.profileIdFor(registry.evaluate("workbuddy").connector!);
    const zcExpectedProfile = registry.profileIdFor(registry.evaluate("zcode").connector!);

    const fakePool = makeFakeConnectorPool(workspace, (launch) => {
      if (launch.command === wbConnector.path) {
        return {
          agentName: "local-connector-acp",
          agentVersion: "2.3.4",
          sessions: [
            { sessionId: "wb-native-1", cwd: workspace, title: "WorkBuddy 合成会话", updatedAt: "wb-v1" },
            { sessionId: "wb-foreign", cwd: otherWorkspace, title: "其他工作区", updatedAt: "wb-v1" },
          ],
          histories: {
            "wb-native-1": [
              { role: "user", text: "历史用户正文  " },
              { role: "assistant", text: "历史助手回复 😀" },
            ],
          },
        };
      }
      return {
        agentName: "local-connector-acp",
        agentVersion: "2.3.4",
        sessions: [
          { sessionId: "zc-native-1", cwd: workspace, title: "ZCode 合成会话", updatedAt: "zc-v1" },
          { sessionId: "zc-foreign", cwd: otherWorkspace, title: "其他工作区", updatedAt: "zc-v1" },
        ],
        histories: {
          "zc-native-1": [
            { role: "user", text: "ZCode 历史正文" },
            { role: "assistant", text: "ZCode 历史回复" },
          ],
        },
      };
    });
    const booted = boot({ workspace, pool: fakePool.pool, config });

    // Catalog read only evaluates registration metadata: it must not acquire/launch anything,
    // and must reflect the connector entry/config domain instead of the desktop discovery data.
    const catalogBefore = await invokePanel(booted.handle.panelHandler, "GET", "/agent-links/catalog?deviceId=local");
    expect(catalogBefore.status).toBe(200);
    const wbBefore = entryOf(catalogBefore, "workbuddy");
    const zcBefore = entryOf(catalogBefore, "zcode");
    expect(wbBefore.scope).toBeNull();
    expect(zcBefore.scope).toBeNull();
    expect(wbBefore.installed).toBe(true);
    expect(wbBefore.executable).toBe(wbConnector.path);
    expect(wbBefore.dataDir).toBe(configDirWb);
    expect(wbBefore.capabilities.tiers.background).toBe("unknown");
    expect(wbBefore.detail).toContain("已登记独立后台连接器");
    expect(wbBefore.detail).toContain("CODEBUDDY_CONFIG_DIR");
    expect(wbBefore.detail).toContain("尚未经真实程序实测");
    expect(wbBefore.detail).not.toContain("配置域已隔离");
    expect(zcBefore.installed).toBe(true);
    expect(zcBefore.executable).toBe(zcConnector.path);
    expect(zcBefore.dataDir).toBe(configDirZc);
    expect(zcBefore.detail).toContain("已登记独立后台连接器");
    expect(zcBefore.detail).toContain("ZCODE_ACP_CONFIG_DIR");
    expect(zcBefore.detail).toContain("尚未经真实程序实测");
    expect(zcBefore.detail).not.toContain("配置域已隔离");
    expect(fakePool.acquires).toHaveLength(0);

    const sessionWb = ensureSourceSession(booted, workspace);
    const sessionZc = ensureSourceSession(booted, workspace);

    // WorkBuddy probe -> handshake via real driver/fake pool.
    const wbProbe = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local",
      app: "workbuddy",
      sessionUid: sessionWb,
    });
    expect(wbProbe.status).toBe(200);
    expect(wbProbe.body.ok).toBe(true);
    const wbEntry = entryOf(wbProbe, "workbuddy");
    expect(wbEntry.scope).not.toBeNull();
    const wbScope = wbEntry.scope as LinkScope;
    expect(wbScope).toMatchObject({ app: "workbuddy", deviceId: "local", workspace });
    expect(wbScope.profileId).toBe(wbExpectedProfile);
    expect(wbScope.profileId).not.toBe(expectedDesktopProfileId("workbuddy", configDirWb));
    expect(wbEntry.installed).toBe(true);
    expect(wbEntry.executable).toBe(wbConnector.path);
    expect(wbEntry.dataDir).toBe(configDirWb);
    expect(wbEntry.capabilities.tiers.background).toBe("available");
    expect(wbEntry.capabilities.tiers.sidebar).toBe("unsupported");
    expect(wbEntry.capabilities.create).toBe(true);
    expect(wbEntry.capabilities.resume).toBe(true);
    expect(wbEntry.capabilities.observe).toBe(true);
    expect(wbEntry.capabilities.context).toBe(false);
    expect(fakePool.acquires).toHaveLength(3);
    expect(fakePool.acquires.every((launch) => launch.command === wbConnector.path)).toBe(true);
    expect(fakePool.acquires[0]).toMatchObject({
      command: wbConnector.path,
      args: ["--acp"],
      cwd: workspace,
      permissionPolicy: "reject",
    });
    for (const launch of fakePool.acquires) {
      expect(launch.command).toBe(wbConnector.path);
      expect(launch.args).toEqual(["--acp"]);
      expect(launch.cwd).toBe(workspace);
      expect(launch.permissionPolicy).toBe("reject");
      expect(launch.env).toEqual({ CODEBUDDY_CONFIG_DIR: configDirWb });
    }

    // Catalog now shows verified capability only for the connector scope and isolated domain.
    const catalogAfter = await invokePanel(booted.handle.panelHandler, "GET", `/agent-links/catalog?deviceId=local&sessionUid=${sessionWb}`);
    const wbAfter = entryOf(catalogAfter, "workbuddy");
    expect(wbAfter.scope?.profileId).toBe(wbExpectedProfile);
    expect(wbAfter.executable).toBe(wbConnector.path);
    expect(wbAfter.dataDir).toBe(configDirWb);
    expect(wbAfter.capabilities.tiers.background).toBe("available");

    // Targets: only sessions belonging to the actual verified workspace are returned.
    const wbTargets = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid: sessionWb,
      deviceId: "local",
      app: "workbuddy",
      query: "",
    });
    expect(wbTargets.status).toBe(200);
    expect(wbTargets.body.data.complete).toBe(true);
    expect(wbTargets.body.data.targets.map((target: any) => target.nativeId)).toEqual(["wb-native-1"]);
    expect(wbTargets.body.data.targets[0]).toMatchObject({
      app: "workbuddy",
      deviceId: "local",
      profileId: wbExpectedProfile,
      workspace,
      title: "WorkBuddy 合成会话",
    });

    // Wrong scope claims (forged profileId / unprobed workspace) are rejected and never create
    // a binding; the frontend cannot borrow another configuration domain or workspace proof.
    const forgedProfile = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/bind", {
      sessionUid: sessionWb,
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: expectedDesktopProfileId("workbuddy", configDirWb),
      workspace,
      nativeId: "wb-native-1",
      title: "伪造范围",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(forgedProfile.status).toBeGreaterThanOrEqual(400);
    expect(forgedProfile.body.ok).toBe(false);
    const wrongWorkspace = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/bind", {
      sessionUid: sessionWb,
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: wbExpectedProfile,
      workspace: otherWorkspace,
      nativeId: "wb-native-1",
      title: "错误工作区",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(wrongWorkspace.status).toBeGreaterThanOrEqual(400);
    expect(wrongWorkspace.body.ok).toBe(false);
    const bindingAfterRejectedScopes = await invokePanel(
      booted.handle.panelHandler,
      "GET",
      `/agent-links/binding?sessionUid=${sessionWb}`,
    );
    expect(bindingAfterRejectedScopes.body.data.binding).toBeNull();

    const wbBind = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/bind", {
      sessionUid: sessionWb,
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: wbExpectedProfile,
      workspace,
      nativeId: "wb-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(wbBind.status).toBe(200);
    expect(wbBind.body.data.binding).toMatchObject({
      app: "workbuddy",
      deviceId: "local",
      profileId: wbExpectedProfile,
      workspace,
      nativeId: "wb-native-1",
      tier: "background",
      mode: "command",
      generation: 1,
      status: "ready",
    });
    const wbBundle = bundleForCommand(fakePool, wbConnector.path);
    expect(wbBundle.prompts).toHaveLength(0);

    // Read-only observe: returns the loaded/observed history without any prompt/send.
    const wbObserved = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/observe", {
      sessionUid: sessionWb,
      expectedGeneration: 1,
    });
    expect(wbObserved.status).toBe(200);
    expect(wbObserved.body.data.turns.map((turn: any) => ({ role: turn.role, text: turn.text }))).toEqual([
      { role: "user", text: "历史用户正文  " },
      { role: "assistant", text: "历史助手回复 😀" },
    ]);
    expect(new Set(wbObserved.body.data.turns.map((turn: any) => turn.eventId)).size).toBe(2);
    expect(wbBundle.loadCalls).toBeGreaterThanOrEqual(1);
    expect(wbBundle.prompts).toHaveLength(0);

    // ZCode uses the dedicated no-arg fixed invocation and its own isolated domain.
    const zcProbe = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local",
      app: "zcode",
      sessionUid: sessionZc,
    });
    expect(zcProbe.status).toBe(200);
    const zcEntry = entryOf(zcProbe, "zcode");
    expect(zcEntry.scope).not.toBeNull();
    const zcScope = zcEntry.scope as LinkScope;
    expect(zcScope).toMatchObject({ app: "zcode", deviceId: "local", workspace });
    expect(zcScope.profileId).toBe(zcExpectedProfile);
    expect(zcScope.profileId).not.toBe(wbExpectedProfile);
    expect(zcScope.profileId).not.toBe(expectedDesktopProfileId("zcode", configDirZc));
    expect(zcEntry.executable).toBe(zcConnector.path);
    expect(zcEntry.dataDir).toBe(configDirZc);
    expect(zcEntry.capabilities.tiers.background).toBe("available");
    const zcAcquires = fakePool.acquires.filter((launch) => launch.command === zcConnector.path);
    expect(zcAcquires).toHaveLength(3);
    for (const launch of zcAcquires) {
      expect(launch.command).toBe(zcConnector.path);
      expect(launch.args).toEqual([]);
      expect(launch.cwd).toBe(workspace);
      expect(launch.permissionPolicy).toBe("reject");
      expect(launch.env).toEqual({ ZCODE_ACP_CONFIG_DIR: configDirZc });
    }

    const zcTargets = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid: sessionZc,
      deviceId: "local",
      app: "zcode",
      query: "ZCode",
    });
    expect(zcTargets.status).toBe(200);
    expect(zcTargets.body.data.targets.map((target: any) => target.nativeId)).toEqual(["zc-native-1"]);
    const zcBind = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/bind", {
      sessionUid: sessionZc,
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcExpectedProfile,
      workspace,
      nativeId: "zc-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(zcBind.status).toBe(200);
    expect(zcBind.body.data.binding).toMatchObject({ app: "zcode", generation: 1, status: "ready" });
    const zcBundle = bundleForCommand(fakePool, zcConnector.path);
    const zcObserved = await invokePanel(booted.handle.panelHandler, "POST", "/agent-links/observe", {
      sessionUid: sessionZc,
      expectedGeneration: 1,
    });
    expect(zcObserved.status).toBe(200);
    expect(zcObserved.body.data.turns.map((turn: any) => ({ role: turn.role, text: turn.text }))).toEqual([
      { role: "user", text: "ZCode 历史正文" },
      { role: "assistant", text: "ZCode 历史回复" },
    ]);
    expect(zcBundle.prompts).toHaveLength(0);

    // Proofs carry opaque hashes/metadata only; no workspace/config/executable plaintext.
    const proofRows = readSettingsKv(booted.dataDir, "agent_link_fp:%");
    expect(proofRows).toHaveLength(2);
    for (const row of proofRows) {
      const parsed = JSON.parse(row.value_json);
      expect(parsed.fingerprint).toMatch(/^acpf_[0-9a-f]{40}$/);
      expect(parsed.connectorApp === "workbuddy" || parsed.connectorApp === "zcode").toBe(true);
      expect(parsed.connectorProfileId === wbExpectedProfile || parsed.connectorProfileId === zcExpectedProfile).toBe(true);
      expect(parsed.connectorConfigDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(row.value_json).not.toContain(workspace);
      expect(row.value_json).not.toContain(configDirWb);
      expect(row.value_json).not.toContain(wbConnector.path);
    }

    // Clean dispose: listeners removed and loaded ACP sessions released through driver close.
    await stop(booted);
    expect(booted.host.listenerCount("workspace/session-deleted")).toBe(0);
    expect(booted.host.listenerCount("agent/pre-step")).toBe(0);
    expect(wbBundle.releaseCalls).toContain("wb-native-1");
    expect(zcBundle.releaseCalls).toContain("zc-native-1");
  });

  it("仅改 configDir A→B：真实池 env 随登记值变化并覆盖父环境噪声，profile/fingerprint 同变；请求伪造 env/configDir 无效", async () => {
    const workspace = newWorkspace("config-env-ab");
    const dir = newDir("config-env-ab-fixtures");
    const wb = writeNativeProgram(dir, "codebuddy.exe", "env-ab-wb");
    const zc = writeNativeProgram(dir, "zcode-acp-connector.exe", "env-ab-zc");
    const wbA = newDir("config-env-wb-a");
    const wbB = newDir("config-env-wb-b");
    const zcA = newDir("config-env-zc-a");
    const zcB = newDir("config-env-zc-b");
    const forgedDir = newDir("config-env-forged");
    const ambientDir = newDir("config-env-ambient-wrong");
    const savedAmbient = {
      CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
      ZCODE_ACP_CONFIG_DIR: process.env.ZCODE_ACP_CONFIG_DIR,
    };
    const restoreAmbient = (): void => {
      for (const [key, value] of Object.entries(savedAmbient)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    };
    process.env.CODEBUDDY_CONFIG_DIR = ambientDir;
    process.env.ZCODE_ACP_CONFIG_DIR = ambientDir;
    const makeConfig = (wbDir: string, zcDir: string): AgentLinkLocalConnectorsConfig => ({
      workbuddy: registration(wb.path, wb.sha256, "env-ab-svc", wbDir),
      zcode: registration(zc.path, zc.sha256, "env-ab-svc", zcDir),
    });
    const behavior: ConnectorBehavior = {
      agentName: "env-ab-svc",
      sessions: [
        { sessionId: "env-ab-native", cwd: workspace, title: "配置域对照", updatedAt: "v1" },
      ],
    };
    const proofOf = (dataDir: string, app: "workbuddy" | "zcode") => {
      const rows = readSettingsKv(dataDir, "agent_link_fp:%")
        .map((row) => JSON.parse(row.value_json) as Record<string, unknown>)
        .filter((row) => row.connectorApp === app);
      expect(rows, `${app} proof`).toHaveLength(1);
      return rows[0] as unknown as {
        fingerprint: string;
        connectorConfigDigest: string;
        connectorProfileId: string;
      };
    };
    try {
      const configA = makeConfig(wbA, zcA);
      const registryA = createLocalConnectorRegistry(configA);
      const expectedWbProfileA = registryA.profileIdFor(registryA.evaluate("workbuddy").connector!);
      const expectedZcProfileA = registryA.profileIdFor(registryA.evaluate("zcode").connector!);
      const poolA = makeFakeConnectorPool(workspace, behavior);
      const bootA = boot({ workspace, pool: poolA.pool, config: configA });

      // Request-level env/configDir forgery cannot reach the pool or change the fixed mapping.
      for (const forgedField of ["env", "configDir"] as const) {
        const forged = await invokePanel(bootA.handle.panelHandler, "POST", "/agent-links/probe", {
          deviceId: "local",
          app: "workbuddy",
          [forgedField]: forgedField === "env"
            ? { CODEBUDDY_CONFIG_DIR: forgedDir }
            : forgedDir,
        });
        expect(forged.status, forgedField).toBe(400);
        expect(forged.body.ok, forgedField).toBe(false);
        expect(String(forged.body.error?.code ?? ""), forgedField).toMatch(/UNKNOWN_FIELD|INVALID_INPUT/);
      }
      expect(poolA.acquires).toHaveLength(0);
      // dataDir is an allowed request field but is rejected as an unproven candidate for a
      // registered connector: no launch, no pool acquire and no saved selection.
      const forgedDataDir = await invokePanel(bootA.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local", app: "workbuddy", dataDir: forgedDir,
      });
      expect(forgedDataDir.status).toBe(200);
      const forgedDataEntry = entryOf(forgedDataDir, "workbuddy");
      expect(forgedDataEntry.scope).toBeNull();
      expect(String(forgedDataEntry.detail)).toContain("候选数据目录");
      expect(poolA.acquires).toHaveLength(0);
      expect(readSettingsKv(bootA.dataDir, "agent_link_selections:v1")).toHaveLength(0);

      const probeAwb = await invokePanel(bootA.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local", app: "workbuddy",
      });
      const probeAzc = await invokePanel(bootA.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local", app: "zcode",
      });
      const scopeAwb = entryOf(probeAwb, "workbuddy").scope as LinkScope;
      const scopeAzc = entryOf(probeAzc, "zcode").scope as LinkScope;
      expect(scopeAwb).not.toBeNull();
      expect(scopeAzc).not.toBeNull();
      expect(scopeAwb.profileId).toBe(expectedWbProfileA);
      expect(scopeAzc.profileId).toBe(expectedZcProfileA);
      const wbAcquiresA = poolA.acquires.filter((launch) => launch.command === wb.path);
      const zcAcquiresA = poolA.acquires.filter((launch) => launch.command === zc.path);
      expect(wbAcquiresA).toHaveLength(3);
      expect(zcAcquiresA).toHaveLength(3);
      for (const launch of wbAcquiresA) {
        expect(launch.args).toEqual(["--acp"]);
        expect(launch.cwd).toBe(workspace);
        expect(launch.permissionPolicy).toBe("reject");
        // Ambient CODEBUDDY_CONFIG_DIR (wrong dir) is overridden by the explicit registered value.
        expect(launch.env).toEqual({ CODEBUDDY_CONFIG_DIR: wbA });
        expect(Object.keys(launch.env ?? {})).toEqual(["CODEBUDDY_CONFIG_DIR"]);
      }
      for (const launch of zcAcquiresA) {
        expect(launch.args).toEqual([]);
        expect(launch.cwd).toBe(workspace);
        expect(launch.permissionPolicy).toBe("reject");
        // Ambient ZCODE_ACP_CONFIG_DIR (wrong dir) is overridden by the explicit registered value.
        expect(launch.env).toEqual({ ZCODE_ACP_CONFIG_DIR: zcA });
        expect(Object.keys(launch.env ?? {})).toEqual(["ZCODE_ACP_CONFIG_DIR"]);
      }
      const proofAwb = proofOf(bootA.dataDir, "workbuddy");
      const proofAzc = proofOf(bootA.dataDir, "zcode");
      expect(proofAwb.connectorProfileId).toBe(scopeAwb.profileId);
      expect(proofAzc.connectorProfileId).toBe(scopeAzc.profileId);
      await stop(bootA);

      // Same executable/workspace, only configDir changed A -> B.
      const configB = makeConfig(wbB, zcB);
      const registryB = createLocalConnectorRegistry(configB);
      const expectedWbProfileB = registryB.profileIdFor(registryB.evaluate("workbuddy").connector!);
      const expectedZcProfileB = registryB.profileIdFor(registryB.evaluate("zcode").connector!);
      const poolB = makeFakeConnectorPool(workspace, behavior);
      const bootB = boot({ workspace, pool: poolB.pool, config: configB });
      const probeBwb = await invokePanel(bootB.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local", app: "workbuddy",
      });
      const probeBzc = await invokePanel(bootB.handle.panelHandler, "POST", "/agent-links/probe", {
        deviceId: "local", app: "zcode",
      });
      const scopeBwb = entryOf(probeBwb, "workbuddy").scope as LinkScope;
      const scopeBzc = entryOf(probeBzc, "zcode").scope as LinkScope;
      expect(scopeBwb.profileId).toBe(expectedWbProfileB);
      expect(scopeBzc.profileId).toBe(expectedZcProfileB);
      expect(scopeBwb.profileId).not.toBe(scopeAwb.profileId);
      expect(scopeBzc.profileId).not.toBe(scopeAzc.profileId);
      const wbAcquiresB = poolB.acquires.filter((launch) => launch.command === wb.path);
      const zcAcquiresB = poolB.acquires.filter((launch) => launch.command === zc.path);
      expect(wbAcquiresB).toHaveLength(3);
      expect(zcAcquiresB).toHaveLength(3);
      for (const launch of wbAcquiresB) {
        expect(launch.env).toEqual({ CODEBUDDY_CONFIG_DIR: wbB });
        expect(Object.keys(launch.env ?? {})).toEqual(["CODEBUDDY_CONFIG_DIR"]);
      }
      for (const launch of zcAcquiresB) {
        expect(launch.env).toEqual({ ZCODE_ACP_CONFIG_DIR: zcB });
        expect(Object.keys(launch.env ?? {})).toEqual(["ZCODE_ACP_CONFIG_DIR"]);
      }
      const proofBwb = proofOf(bootB.dataDir, "workbuddy");
      const proofBzc = proofOf(bootB.dataDir, "zcode");
      expect(proofBwb.fingerprint).not.toBe(proofAwb.fingerprint);
      expect(proofBzc.fingerprint).not.toBe(proofAzc.fingerprint);
      expect(proofBwb.connectorConfigDigest).not.toBe(proofAwb.connectorConfigDigest);
      expect(proofBzc.connectorConfigDigest).not.toBe(proofAzc.connectorConfigDigest);
      expect(proofBwb.connectorProfileId).toBe(scopeBwb.profileId);
      expect(proofBzc.connectorProfileId).toBe(scopeBzc.profileId);
      await stop(bootB);
    } finally {
      restoreAmbient();
    }
  });

  it("停用、恢复与更换配置：旧证明被清除、旧绑定拒绝；恢复后必须重新探测，不自动沿用旧绑定", async () => {
    const workspace = newWorkspace("cold-lifecycle");
    const dir = newDir("cold-lifecycle-fixtures");
    const wbConnector = writeNativeProgram(dir, "codebuddy.exe", "cold-v1");
    // The second fixture is renamed into the fixed entry name inside its own directory.
    const v2Dir = newDir("cold-lifecycle-v2");
    const v2Exe = writeNativeProgram(v2Dir, "codebuddy.exe", "cold-v2");
    const configDir = newDir("cold-lifecycle-config");
    const configV1: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wbConnector.path, wbConnector.sha256, "connector-v1", configDir),
    };
    const configV2: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(v2Exe.path, v2Exe.sha256, "connector-v2", configDir),
    };
    const behaviorV1: ConnectorBehavior = {
      agentName: "connector-v1",
      sessions: [
        { sessionId: "cold-native-1", cwd: workspace, title: "冷启动目标", updatedAt: "v1" },
      ],
    };
    const behaviorV2: ConnectorBehavior = {
      agentName: "connector-v2",
      sessions: [
        { sessionId: "cold-v2-native-1", cwd: workspace, title: "新配置目标", updatedAt: "v1" },
      ],
    };
    const dataDir = join(root, `data-cold-${++dirSeq}`);
    const sharedHost = createFakeHost(workspace);

    // Boot 1: configured + probe + bind (proof stored).
    const pool1 = makeFakeConnectorPool(workspace, behaviorV1);
    const boot1 = boot({ workspace, dataDir, host: sharedHost, pool: pool1.pool, config: configV1 });
    const sessionUid = ensureSourceSession(boot1, workspace);
    const probed1 = await invokePanel(boot1.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local", app: "workbuddy", sessionUid,
    });
    const scope1 = entryOf(probed1, "workbuddy").scope as LinkScope;
    expect(scope1).not.toBeNull();
    const bind1 = await invokePanel(boot1.handle.panelHandler, "POST", "/agent-links/bind", {
      sessionUid,
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: scope1.profileId,
      workspace,
      nativeId: "cold-native-1",
      title: "合成目标",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bind1.status).toBe(200);
    expect(bind1.body.data.binding.generation).toBe(1);
    expect(readSettingsKv(dataDir, "agent_link_fp:%")).toHaveLength(1);
    await stop(boot1);

    // Boot 2: connector disabled (no config). Old proof must be swept; old binding stays visible
    // but targets/observe must be refused; nothing launches.
    const pool2 = makeFakeConnectorPool(workspace, behaviorV1);
    const boot2 = boot({ workspace, dataDir, host: sharedHost, pool: pool2.pool });
    const catalog2 = await invokePanel(boot2.handle.panelHandler, "GET", `/agent-links/catalog?deviceId=local&sessionUid=${sessionUid}`);
    const wbCatalog2 = entryOf(catalog2, "workbuddy");
    expect(wbCatalog2.scope).toBeNull();
    expect(wbCatalog2.capabilities.tiers.background).not.toBe("available");
    expect(wbCatalog2.detail).toContain("未配置 WorkBuddy 独立后台连接器");
    expect(pool2.acquires).toHaveLength(0);
    const binding2 = await invokePanel(boot2.handle.panelHandler, "GET", `/agent-links/binding?sessionUid=${sessionUid}`);
    expect(binding2.status).toBe(200);
    expect(binding2.body.data.binding).toMatchObject({
      app: "workbuddy", profileId: scope1.profileId, nativeId: "cold-native-1", generation: 1, status: "ready",
    });
    const targetsDisabled = await invokePanel(boot2.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid, deviceId: "local", app: "workbuddy", query: "",
    });
    expect(targetsDisabled.status).toBeGreaterThanOrEqual(400);
    expect(targetsDisabled.body.ok).toBe(false);
    expect(["AGENT_LINK_UNAVAILABLE", "DRIVER_UNAVAILABLE"]).toContain(targetsDisabled.body.error?.code);
    expect(pool2.acquires).toHaveLength(0);
    const proofAfterDisable = readSettingsKv(dataDir, "agent_link_fp:%");
    expect(proofAfterDisable.filter((row) => row.value_json.includes("\"connectorApp\""))).toHaveLength(0);
    await stop(boot2);

    // Boot 3: original config restored. The swept proof is not resurrected: old binding still
    // rejected until a fresh explicit probe, then the old binding may list targets again.
    const pool3 = makeFakeConnectorPool(workspace, behaviorV1);
    const boot3 = boot({ workspace, dataDir, host: sharedHost, pool: pool3.pool, config: configV1 });
    const catalog3 = await invokePanel(boot3.handle.panelHandler, "GET", `/agent-links/catalog?deviceId=local&sessionUid=${sessionUid}`);
    const wbCatalog3 = entryOf(catalog3, "workbuddy");
    expect(wbCatalog3.scope).toBeNull();
    expect(wbCatalog3.detail).toContain("已登记独立后台连接器");
    const targetsBeforeProbe = await invokePanel(boot3.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid, deviceId: "local", app: "workbuddy", query: "",
    });
    expect(targetsBeforeProbe.status).toBeGreaterThanOrEqual(400);
    expect(targetsBeforeProbe.body.ok).toBe(false);
    expect(pool3.acquires).toHaveLength(0);

    const reprobe = await invokePanel(boot3.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local", app: "workbuddy", sessionUid,
    });
    expect(reprobe.status).toBe(200);
    expect(entryOf(reprobe, "workbuddy").scope?.profileId).toBe(scope1.profileId);
    expect(pool3.acquires).toHaveLength(3);
    const targetsAfterProbe = await invokePanel(boot3.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid, deviceId: "local", app: "workbuddy", query: "",
    });
    expect(targetsAfterProbe.status).toBe(200);
    expect(targetsAfterProbe.body.data.targets.map((target: any) => target.nativeId)).toEqual(["cold-native-1"]);
    await stop(boot3);

    // Boot 4: replaced configuration (new executable path + new server identity). Old proof is
    // swept, old binding's profile/domain is rejected, and probe yields only the new scope.
    const pool4 = makeFakeConnectorPool(workspace, behaviorV2);
    const boot4 = boot({ workspace, dataDir, host: sharedHost, pool: pool4.pool, config: configV2 });
    const catalog4 = await invokePanel(boot4.handle.panelHandler, "GET", `/agent-links/catalog?deviceId=local&sessionUid=${sessionUid}`);
    const wbCatalog4 = entryOf(catalog4, "workbuddy");
    expect(wbCatalog4.scope).toBeNull();
    expect(wbCatalog4.executable).toBe(v2Exe.path);
    expect(wbCatalog4.dataDir).toBe(configDir);
    const targetsChanged = await invokePanel(boot4.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid, deviceId: "local", app: "workbuddy", query: "",
    });
    expect(targetsChanged.status).toBeGreaterThanOrEqual(400);
    expect(targetsChanged.body.ok).toBe(false);
    expect(pool4.acquires).toHaveLength(0);

    const probedV2 = await invokePanel(boot4.handle.panelHandler, "POST", "/agent-links/probe", {
      deviceId: "local", app: "workbuddy", sessionUid,
    });
    const scopeV2 = entryOf(probedV2, "workbuddy").scope as LinkScope;
    expect(scopeV2).not.toBeNull();
    expect(scopeV2.profileId).not.toBe(scope1.profileId);
    expect(pool4.acquires).toHaveLength(3);
    // Old binding belongs to the old configuration domain and cannot be silently reused.
    const targetsV2 = await invokePanel(boot4.handle.panelHandler, "POST", "/agent-links/targets", {
      sessionUid, deviceId: "local", app: "workbuddy", query: "",
    });
    expect(targetsV2.status).toBeGreaterThanOrEqual(400);
    expect(targetsV2.body.ok).toBe(false);
    const binding4 = await invokePanel(boot4.handle.panelHandler, "GET", `/agent-links/binding?sessionUid=${sessionUid}`);
    expect(binding4.body.data.binding.profileId).toBe(scope1.profileId);
    await stop(boot4);
  });
});
