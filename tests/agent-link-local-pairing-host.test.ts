/**
 * Host assembly tests for the owner WorkBuddy pairing route ports and the production local-port
 * injection. Synthetic sessions, temporary SQLite control DBs and temporary directories only:
 * no real WorkBuddy/ZCode process, account, credential, network or personal session is touched.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  LinkCapabilities,
  LinkDriver,
  LinkScope,
} from "../src/shared/agent-link.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
  type LocalEntry,
  type LocalPort,
} from "../src/host/agent-link-host.ts";
import type { AgentLinkLocalConnectorsConfig } from "../src/host/adapters/agent-link-local-connectors.ts";
import { resolveWorkBuddyLinkScriptPath } from "../src/host/adapters/agent-link-workbuddy-local.ts";
import { resolveSessionBridgeScriptPath } from "../src/host/session-bridge-manager.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { PanelRequestHandler, WebServerPeerLike } from "../src/host/panel-routes.ts";

const TS = "2026-12-29T00:00:00.000Z";
const PAIRING_CODE = "SYNTH-PAIR-0001";
const PAIRING_EXPIRES_AT = 4_102_444_800_000;

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];
const savedEnv = new Map<string, string>();

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENT_?LINK|SUPERFISH)/i.test(key)) {
      savedEnv.set(key, process.env[key]!);
      delete process.env[key];
    }
  }
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-local-pair-"));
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
  for (const [key, value] of savedEnv) process.env[key] = value;
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-local-pair-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Helpers and synthetic fixtures                                                            */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function newDir(tag: string): string {
  const dir = join(root, `${tag}-${++wsSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync.native(dir);
}

function newWorkspace(tag: string): string {
  return newDir(`ws-${tag}`);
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
  readonly warnings: string[];
}

function createFakeHostContext(): FakeHostContext {
  const handlers = new Map<string, Array<{ listener: Listener; options?: unknown }>>();
  const services = new Map<string, unknown>();
  services.set("tools", { include: () => () => {} });
  services.set("systemPrompt", { context: () => () => {} });
  services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  const warnings: string[] = [];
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
    logger: {
      info() {},
      warn(message: string) { warnings.push(message); },
      error() {},
    },
  } as unknown as HostContextLike;
  return { ctx, warnings };
}

const WORKBUDDY_CAPABILITIES: LinkCapabilities = {
  tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "available" },
  create: false,
  resume: true,
  context: false,
  observe: false,
};

/** Synthetic WorkBuddy local port: records calls, never touches the real app or a network. */
class SyntheticWorkBuddyPort implements LocalPort {
  readonly app = "workbuddy" as const;
  readonly root?: string;
  profileId = "wbp_synthetic_pair";
  fingerprint = "wfp_synthetic_pair";
  capabilities: LinkCapabilities = WORKBUDDY_CAPABILITIES;
  detail = "合成本机端口当前已就绪。";
  closed: boolean;
  probeCalls = 0;
  currentCalls = 0;
  openCalls = 0;
  closeCalls = 0;
  readonly inviteArgs: string[] = [];
  inviteCalls = 0;
  inviteCode = PAIRING_CODE;
  inviteExpiresAt = PAIRING_EXPIRES_AT;
  inviteRaw: unknown = undefined;
  inviteError: unknown = undefined;

  constructor(options: { root?: string; closed?: boolean } = {}) {
    if (options.root !== undefined) this.root = options.root;
    this.closed = options.closed === true;
  }

  async probe(_workspace: string): Promise<LocalEntry | null> {
    this.probeCalls += 1;
    return null;
  }

  current(_workspace: string): LocalEntry | null {
    this.currentCalls += 1;
    return null;
  }

  async open(_scope: LinkScope, _expectedFingerprint: string): Promise<LinkDriver | null> {
    this.openCalls += 1;
    return null;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    this.closed = true;
  }

  async invite(workspace: string): Promise<{ code: string; expiresAt: number }> {
    this.inviteCalls += 1;
    this.inviteArgs.push(workspace);
    if (this.closed) throw new Error("本机端口已关闭。");
    if (this.inviteError !== undefined) throw this.inviteError;
    if (this.inviteRaw !== undefined) return this.inviteRaw as { code: string; expiresAt: number };
    return { code: this.inviteCode, expiresAt: this.inviteExpiresAt };
  }
}

interface FixtureOptions {
  tag: string;
  workspace?: string;
  sessions?: readonly SessionView[];
  ports?: Partial<Record<"workbuddy" | "zcode", LocalPort>>;
  localConnectors?: AgentLinkLocalConnectorsConfig;
  sessionBridgeRoot?: string;
}

interface HostFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly assembly: AgentLinkHostAssembly;
  readonly host: FakeHostContext;
}

function createFixture(options: FixtureOptions): HostFixture {
  const workspace = options.workspace ?? newWorkspace(options.tag);
  const db = freshDb();
  const sessions = options.sessions ?? [sessionView("sess-wb", "host-wb", workspace)];
  const host = createFakeHostContext();
  const assembly = createAgentLinkHostAssembly({
    ctx: host.ctx,
    controlDb: db,
    engine: makeEngine(sessions),
    getSessionController: () => null,
    ...(options.localConnectors !== undefined ? { localConnectors: options.localConnectors } : {}),
    ...(options.ports !== undefined ? { localPorts: options.ports } : {}),
    ...(options.sessionBridgeRoot !== undefined ? { sessionBridgeRoot: options.sessionBridgeRoot } : {}),
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, assembly, host };
}

function settingRows(db: SqlDatabase, pattern: string): Array<{ key: string; value_json: string }> {
  const rows = db.prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE ?").all(pattern);
  return Array.isArray(rows) ? rows as Array<{ key: string; value_json: string }> : [];
}

/* ----------------------------------------------------------------------------------------- */
/* Owner pairing route ports                                                                 */
/* ----------------------------------------------------------------------------------------- */

describe("workbuddyPairing：setup 先于 invite，返回准确启动配置与两步接入向导", () => {
  it("返回 11 字段；args 精确为 [随包 workbuddy-link.mjs, --root, root, --workspace, 规范化工作区]；command 为可用 node 路径；向导自洽", async () => {
    const workspace = newWorkspace("pair-ok");
    const portRoot = newDir("pair-root");
    const wbPort = new SyntheticWorkBuddyPort({ root: portRoot });
    const f = createFixture({
      tag: "pair-ok",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    const beforeRootEntries = readdirSync(portRoot);

    const result = await f.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" });
    const scriptPath = resolveWorkBuddyLinkScriptPath();
    expect(scriptPath).toBeTruthy();
    expect(basename(scriptPath!)).toBe("workbuddy-link.mjs");
    expect(scriptPath).toContain("src");
    // command is either the literal "node" fallback or an absolute real node/node.exe path.
    expect(result.command === "node" || /^(?:[A-Za-z]:[\\/]|\/).*[\\/]node(?:\.exe)?$/i.test(result.command)).toBe(true);
    expect(result.code).toBe(PAIRING_CODE);
    expect(result.expiresAt).toBe(PAIRING_EXPIRES_AT);
    expect(result.args).toEqual([scriptPath, "--root", portRoot, "--workspace", workspace]);
    expect(result.root).toBe(portRoot);
    expect(result.workspace).toBe(workspace);
    expect(Object.keys(result).sort()).toEqual([
      "args",
      "code",
      "command",
      "expiresAt",
      "mcpConfigPath",
      "mcpJson",
      "pairRunPrompt",
      "reconnectPrompt",
      "root",
      "setupPrompt",
      "workspace",
    ]);

    // mcpJson: exactly the validated launch entry under mcpServers; never the pairing code.
    const parsedMcp = JSON.parse(result.mcpJson);
    expect(parsedMcp).toEqual({
      mcpServers: {
        "superfish-link": {
          type: "stdio",
          command: result.command,
          args: [...result.args],
        },
      },
    });
    expect(result.mcpJson.includes(PAIRING_CODE)).toBe(false);
    expect(result.mcpConfigPath.endsWith("mcp.json")).toBe(true);
    expect(result.mcpConfigPath.endsWith(".mcp.json")).toBe(false);
    expect(result.mcpConfigPath).toContain(".workbuddy");

    // Two-step guide consistency: setupPrompt embeds pairRunPrompt verbatim; reconnect has no code.
    expect(result.setupPrompt).toContain(PAIRING_CODE);
    expect(result.setupPrompt).toContain(result.mcpConfigPath);
    expect(result.setupPrompt).toContain("信任");
    expect(result.setupPrompt.includes(result.pairRunPrompt)).toBe(true);
    expect(result.pairRunPrompt).toContain(PAIRING_CODE);
    expect(result.pairRunPrompt).toContain("workbuddy_pair");
    expect(result.pairRunPrompt).toContain("workbuddy_claim");
    expect(result.reconnectPrompt).toContain("workbuddy_claim");
    expect(result.reconnectPrompt).not.toContain(PAIRING_CODE);

    // Setup reports the very same command/args without asking for another code.
    const setup = f.assembly.routePorts.workbuddyConnectorSetup("sess-wb");
    expect(setup).toEqual({
      command: result.command,
      args: [scriptPath, "--root", portRoot, "--workspace", workspace],
      root: portRoot,
      workspace,
    });

    // Only the explicit invite ran; nothing probed/queried/opened and no pairing code logged.
    expect(wbPort.inviteCalls).toBe(1);
    expect(wbPort.inviteArgs).toEqual([workspace]);
    expect(wbPort.probeCalls + wbPort.currentCalls + wbPort.openCalls).toBe(0);
    expect(readdirSync(portRoot)).toEqual(beforeRootEntries);
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);
    expect(f.host.warnings.some((message) => message.includes(PAIRING_CODE))).toBe(false);

    // Existing requestLocalPairingCode response shape stays exactly { code, expiresAt }.
    const legacy = await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    expect(legacy).toEqual({ code: PAIRING_CODE, expiresAt: PAIRING_EXPIRES_AT });
    expect(Object.keys(legacy).sort()).toEqual(["code", "expiresAt"]);
    expect(wbPort.inviteCalls).toBe(2);
  });

  it("setup 失败（工作区落在隔离根目录内）时抛 UNSUPPORTED 且绝不生成配对码", async () => {
    const portRoot = newDir("pair-order-root");
    const nested = join(portRoot, "workspace");
    mkdirSync(nested, { recursive: true });
    const workspace = realpathSync.native(nested);
    const wbPort = new SyntheticWorkBuddyPort({ root: portRoot });
    const f = createFixture({
      tag: "pair-order",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    await expect(f.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED", message: "WorkBuddy 本机连接器启动脚本不可用" });
    expect(wbPort.inviteCalls).toBe(0);
    expect(wbPort.probeCalls + wbPort.currentCalls + wbPort.openCalls).toBe(0);
    expect(f.host.warnings.some((message) => message.includes(PAIRING_CODE))).toBe(false);
  });

  it("端口缺少 root 时拒绝且不调用 invite", async () => {
    const workspace = newWorkspace("pair-no-root");
    const wbPort = new SyntheticWorkBuddyPort({});
    const f = createFixture({
      tag: "pair-no-root",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    await expect(f.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(wbPort.inviteCalls).toBe(0);
  });

  it("四个端口对远端/缺失/非法 deviceId 一律先拒 UNSUPPORTED，不解析工作区也不创建 manager 状态", async () => {
    const workspace = newWorkspace("bridge-device");
    const bridgeRoot = newDir("bridge-device-root");
    const f = createFixture({
      tag: "bridge-device",
      workspace,
      sessions: [sessionView("sess-bridge", "host-bridge", workspace)],
      sessionBridgeRoot: bridgeRoot,
    });
    const ports = f.assembly.routePorts as unknown as {
      sessionBridgeGuide(input: Record<string, unknown>): Promise<unknown>;
      sessionBridgeStatus(input: Record<string, unknown>): Promise<unknown>;
      sessionBridgeSend(input: Record<string, unknown>): Promise<unknown>;
      sessionBridgeReset(input: Record<string, unknown>): Promise<unknown>;
    };
    for (const deviceBase of [
      { deviceId: "dev-2" },
      { deviceId: "" },
      { deviceId: 42 },
      {},
    ]) {
      const label = JSON.stringify(deviceBase);
      // Invalid sessionUid / app / requestId / text would each raise INVALID_INPUT if they were
      // reached first: getting UNSUPPORTED proves the device guard runs before any resolution.
      await expect(
        ports.sessionBridgeGuide({ sessionUid: "sess-missing", app: "zcode", ...deviceBase }),
        label,
      ).rejects.toMatchObject({
        code: "UNSUPPORTED",
        message: "本机桥接备选仅支持本机设备，不能对远端设备操作。",
      });
      await expect(
        ports.sessionBridgeStatus({ sessionUid: "sess-missing", app: "workbuddy", ...deviceBase }),
        label,
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
      await expect(
        ports.sessionBridgeSend({ sessionUid: "sess-missing", app: "workbuddy", requestId: "bad id", text: "", ...deviceBase }),
        label,
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
      await expect(
        ports.sessionBridgeReset({ sessionUid: "sess-missing", app: "workbuddy", ...deviceBase }),
        label,
      ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    }
    // The bridge root is still empty: no lane/manager state was created by any rejected call.
    expect(readdirSync(bridgeRoot)).toEqual([]);
  });

  it("reset 在配对文件无法清除时 reject UNAVAILABLE（不返回 reset:true）；移除障碍后成功并可幂等重试", async () => {
    const workspace = newWorkspace("bridge-reset-fail");
    const bridgeRoot = newDir("bridge-reset-fail-root");
    const f = createFixture({
      tag: "bridge-reset-fail",
      workspace,
      sessions: [sessionView("sess-bridge", "host-bridge", workspace)],
      sessionBridgeRoot: bridgeRoot,
    });
    const guide = await f.assembly.routePorts.sessionBridgeGuide({
      sessionUid: "sess-bridge",
      app: "zcode",
      deviceId: "local",
    });
    const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
    const stateRoot = join(laneRoot, "state");
    const stateDirs = readdirSync(stateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    expect(stateDirs).toHaveLength(1);
    const stateDir = join(stateRoot, stateDirs[0]!.name);
    const pairPath = join(stateDir, "pair.json");
    const invitePath = join(stateDir, "invite.json");
    expect(existsSync(pairPath)).toBe(false);
    expect(existsSync(invitePath)).toBe(true);

    // A non-empty directory occupying pair.json cannot be removed by a plain file rmSync: the
    // reset must fail, keep every other file, and never report { reset: true }.
    mkdirSync(pairPath);
    const blocker = join(pairPath, "blocker.txt");
    writeFileSync(blocker, "synthetic blocker", "utf8");
    await expect(
      f.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", message: "重置本机桥接配对失败，请稍后重试。" });
    expect(existsSync(pairPath)).toBe(true);
    expect(existsSync(blocker)).toBe(true);
    expect(existsSync(invitePath)).toBe(true);

    // Remove the obstacle explicitly (never recursively delete unknown paths), then reset succeeds.
    rmSync(blocker, { force: true });
    rmdirSync(pairPath);
    await expect(
      f.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }),
    ).resolves.toEqual({ app: "zcode", reset: true });
    expect(existsSync(invitePath)).toBe(false);
    await expect(
      f.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }),
    ).resolves.toEqual({ app: "zcode", reset: true });
  });
});

describe("workbuddyPairing / workbuddyConnectorSetup：拒绝路径均不调用 invite", () => {
  it("无效源会话（不存在/已关闭/丢失/无有效工作区/空）→ INVALID_INPUT", async () => {
    const workspace = newWorkspace("pair-bad-source");
    const wbPort = new SyntheticWorkBuddyPort({ root: newDir("pair-bad-root") });
    const f = createFixture({
      tag: "pair-bad-source",
      workspace,
      sessions: [
        sessionView("sess-wb", "host-wb", workspace),
        sessionView("sess-closed", "host-closed", workspace, "closed"),
        sessionView("sess-lost", "host-lost", workspace, "lost"),
        sessionView("sess-badcwd", "host-badcwd", join(root, "missing-workspace")),
      ],
      ports: { workbuddy: wbPort },
    });
    for (const sessionUid of ["sess-missing", "sess-closed", "sess-lost", "sess-badcwd", ""]) {
      await expect(f.assembly.routePorts.workbuddyPairing({ sessionUid }))
        .rejects.toMatchObject({ code: "INVALID_INPUT" });
      expect(() => f.assembly.routePorts.workbuddyConnectorSetup(sessionUid))
        .toThrowError(expect.objectContaining({ code: "INVALID_INPUT" }));
    }
    expect(wbPort.inviteCalls).toBe(0);
    expect(wbPort.probeCalls + wbPort.currentCalls + wbPort.openCalls).toBe(0);
  });

  it("无端口、旧 localConnectors 已配置、端口已关闭、宿主已 dispose → 拒绝且不调用 invite；dispose 关闭注入端口", async () => {
    const workspace = newWorkspace("pair-unavailable");
    const sessions = [sessionView("sess-wb", "host-wb", workspace)];

    const noPort = createFixture({ tag: "pair-no-port", workspace, sessions });
    await expect(noPort.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(() => noPort.assembly.routePorts.workbuddyConnectorSetup("sess-wb"))
      .toThrowError(expect.objectContaining({ code: "UNSUPPORTED" }));

    const legacyPort = new SyntheticWorkBuddyPort({ root: newDir("pair-legacy-root") });
    const legacy = createFixture({
      tag: "pair-legacy",
      workspace,
      sessions,
      ports: { workbuddy: legacyPort },
      localConnectors: {
        workbuddy: {
          executable: join(workspace, "missing-codebuddy.exe"),
          sha256: "bad",
          serverName: "never-started",
          configDir: workspace,
        },
      },
    });
    await expect(legacy.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(legacyPort.inviteCalls).toBe(0);
    expect(legacyPort.probeCalls + legacyPort.openCalls).toBe(0);

    const externallyClosedPort = new SyntheticWorkBuddyPort({ root: newDir("pair-closed-root"), closed: true });
    const externallyClosed = createFixture({
      tag: "pair-closed",
      workspace,
      sessions,
      ports: { workbuddy: externallyClosedPort },
    });
    await expect(externallyClosed.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(externallyClosedPort.inviteCalls).toBe(0);

    const disposedPort = new SyntheticWorkBuddyPort({ root: newDir("pair-disposed-root") });
    const disposed = createFixture({
      tag: "pair-disposed",
      workspace,
      sessions,
      ports: { workbuddy: disposedPort },
    });
    const ok = await disposed.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" });
    expect(ok.code).toBe(PAIRING_CODE);
    const callsBeforeDispose = disposedPort.inviteCalls;
    await disposed.assembly.dispose();
    expect(disposedPort.closed).toBe(true);
    expect(disposedPort.closeCalls).toBe(1);
    await expect(disposed.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(() => disposed.assembly.routePorts.workbuddyConnectorSetup("sess-wb"))
      .toThrowError(expect.objectContaining({ code: "UNAVAILABLE" }));
    expect(disposedPort.inviteCalls).toBe(callsBeforeDispose);
  });

  it("invite 失败时错误与日志不出现一次性码样式文本", async () => {
    const workspace = newWorkspace("pair-invite-fail");
    const wbPort = new SyntheticWorkBuddyPort({ root: newDir("pair-fail-root") });
    wbPort.inviteError = new Error("获取配对码失败 SECRET-PAIR-9999");
    const f = createFixture({
      tag: "pair-invite-fail",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    let caught: unknown = null;
    try {
      await f.assembly.routePorts.workbuddyPairing({ sessionUid: "sess-wb" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).not.toContain("SECRET-PAIR-9999");
    expect(f.host.warnings.join("\n")).not.toContain("SECRET-PAIR-9999");
    expect(wbPort.inviteCalls).toBe(1);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Production injection through the real applyForTest boot                                   */
/* ----------------------------------------------------------------------------------------- */

const OWNER_PEER: WebServerPeerLike = { id: "pair-owner", principal: { kind: "owner", id: "owner-1" } };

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
  await handler(req, res, peer);
  return result;
}

async function callCatalog(handle: SuperfishRuntimeHandle): Promise<any> {
  const response = await invokePanel(
    handle.panelHandler,
    OWNER_PEER,
    "GET",
    "/superfish/api/agent-links/catalog?deviceId=local",
  );
  expect(response.status).toBe(200);
  expect(response.body?.ok).toBe(true);
  expect(Array.isArray(response.body?.data?.entries)).toBe(true);
  return response.body.data;
}

describe("生产注入：真实 applyForTest（不传 testSeams）", () => {
  it("GET catalog 中 workbuddy 与 zcode 的 detail 含「本机连接通道已接入」；不探测、不创建配对码、不落盘", async () => {
    const dataDir = mkdtempSync(join(root, "apply-prod-"));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | null = null;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir,
        aiWorkerEnabled: false,
        corpusBackfillOnBoot: false,
        stationRelayOnBoot: false,
        factoryPresetOnBoot: false,
        allowUnauthenticatedLocalOwner: false,
      });
      const data = await callCatalog(handle);
      for (const app of ["workbuddy", "zcode"] as const) {
        const entry = data.entries.find((item: any) => item && item.app === app);
        expect(entry, `catalog entry ${app}`).toBeTruthy();
        expect(entry.detail).toContain("本机连接通道已接入");
        expect(entry.executable).toBeNull();
        expect(entry.dataDir).toBeNull();
      }
      // Metadata-only catalog read: injected ports create no isolated root, no invite, no probe.
      expect(existsSync(join(dataDir, "agent-link"))).toBe(false);
      expect(host.warnings.some((message) => message.includes(PAIRING_CODE))).toBe(false);
    } finally {
      try {
        await handle?.disposeAsync();
      } catch {
        /* best effort */
      }
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {
        /* best effort */
      }
    }
  });

  it("带 testSeams 的 applyForTest 不自动注入本机端口（旧连接器测试不被影响）", async () => {
    const dataDir = mkdtempSync(join(root, "apply-seams-"));
    const host = createFakeHostContext();
    let handle: SuperfishRuntimeHandle | null = null;
    try {
      handle = applyForTest(
        host.ctx as never,
        {
          dataDir,
          aiWorkerEnabled: false,
          corpusBackfillOnBoot: false,
          stationRelayOnBoot: false,
          factoryPresetOnBoot: false,
          allowUnauthenticatedLocalOwner: false,
        },
        {
          discoverMetadata: async () => [
            { app: "workbuddy" as const, installed: true, executable: null, dataDir: null, detail: "合成发现：workbuddy" },
            { app: "zcode" as const, installed: true, executable: null, dataDir: null, detail: "合成发现：zcode" },
          ],
        },
      );
      const data = await callCatalog(handle);
      for (const app of ["workbuddy", "zcode"] as const) {
        const entry = data.entries.find((item: any) => item && item.app === app);
        expect(entry, `catalog entry ${app}`).toBeTruthy();
        expect(entry.detail).not.toContain("本机连接通道已接入");
      }
      expect(existsSync(join(dataDir, "agent-link"))).toBe(false);
    } finally {
      try {
        await handle?.disposeAsync();
      } catch {
        /* best effort */
      }
      try {
        rmSync(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
      } catch {
        /* best effort */
      }
    }
  });

  it("index.ts 源码含两个端口工厂导入与按 dataDir 的 isolated root 注入，且受 testSeams === undefined 保护", () => {
    const indexSource = readFileSync(join(process.cwd(), "src/host/index.ts"), "utf8");
    expect(indexSource).toContain(
      'import { createWorkBuddyLocalPort } from "./adapters/agent-link-workbuddy-local.ts";',
    );
    expect(indexSource).toContain(
      'import { createZCodeLocalPort } from "./adapters/agent-link-zcode-local.ts";',
    );
    expect(indexSource).toContain('join(dataDir, "agent-link", "workbuddy")');
    expect(indexSource).toContain('join(dataDir, "agent-link", "zcode")');
    expect(indexSource).toContain("createWorkBuddyLocalPort({ root:");
    expect(indexSource).toContain("createZCodeLocalPort({ root:");
    expect(indexSource).toContain("testSeams === undefined");
    expect(indexSource).toContain("localPorts: {");
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Opt-in session bridge route ports                                                         */
/* ----------------------------------------------------------------------------------------- */

describe("sessionBridge：显式 sessionBridgeRoot 测试缝、14 字段 guide、状态/重置与 dispose 拒绝", () => {
  it("zcode guide：14 键、源会话 canonical workspace、--app zcode + 解析到的 .mjs、mcp.servers 且不含 code；status/reset/清场拒绝", async () => {
    const workspace = newWorkspace("bridge-ok");
    const bridgeRoot = newDir("bridge-root");
    const f = createFixture({
      tag: "bridge-ok",
      workspace,
      sessions: [sessionView("sess-bridge", "host-bridge", workspace)],
      sessionBridgeRoot: bridgeRoot,
    });
    const scriptPath = resolveSessionBridgeScriptPath();
    expect(scriptPath).toBeTruthy();
    expect(basename(scriptPath as string)).toBe("agent-session-bridge.mjs");

    const guide = await f.assembly.routePorts.sessionBridgeGuide({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" });
    expect(Object.keys(guide).sort()).toEqual([
      "activationNote",
      "app",
      "args",
      "code",
      "command",
      "expiresAt",
      "mcpConfigPath",
      "mcpJson",
      "mcpName",
      "pairRunPrompt",
      "resumePrompt",
      "setupPrompt",
      "uiEntry",
      "workspace",
    ]);
    expect(guide.app).toBe("zcode");
    expect(guide.workspace).toBe(workspace);
    expect(guide.mcpName).toBe("superfish-bridge");
    expect(guide.command === "node" || /^(?:[A-Za-z]:[\\/]|\/).*[\\/]node(?:\.exe)?$/i.test(guide.command)).toBe(true);
    expect(guide.args[0]).toBe(scriptPath);
    expect(guide.args.slice(1, 3)).toEqual(["--app", "zcode"]);
    const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
    expect(laneRoot.startsWith(join(bridgeRoot, "zcode"))).toBe(true);
    expect(guide.args[guide.args.indexOf("--workspace") + 1]).toBe(workspace);
    expect(guide.args).not.toContain(guide.code);
    expect(guide.args.some((item) => item.includes(guide.code))).toBe(false);
    expect(guide.mcpJson).not.toContain(guide.code);
    expect(guide.mcpConfigPath.endsWith(join(".zcode", "cli", "config.json"))).toBe(true);
    expect(guide.uiEntry).toBe("设置 → MCP（用户级配置在 config.json 的 mcp.servers 下）");
    expect(guide.activationNote).toContain("重启");
    expect(guide.activationNote).toContain("mcp__");
    const parsed = JSON.parse(guide.mcpJson);
    expect(parsed).toEqual({
      mcp: {
        servers: {
          "superfish-bridge": {
            type: "stdio",
            command: guide.command,
            args: [...guide.args],
            enabled: true,
          },
        },
      },
    });
    expect(guide.setupPrompt).toContain(guide.code);
    expect(guide.setupPrompt.includes(guide.pairRunPrompt)).toBe(true);
    expect(guide.setupPrompt).toContain("mcp.servers");
    expect(guide.setupPrompt).toContain("mcp__superfish-bridge__bridge_pair");
    expect(guide.pairRunPrompt).toContain("bridge_pair");
    expect(guide.pairRunPrompt).toContain("bridge_claim");
    expect(guide.pairRunPrompt).toContain(guide.code);
    expect(guide.resumePrompt).toContain("bridge_claim");
    expect(guide.resumePrompt).not.toContain(guide.code);

    const status = await f.assembly.routePorts.sessionBridgeStatus({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" });
    expect(status).toEqual({
      app: "zcode",
      workspace,
      state: "unpaired",
      detail: "尚未完成配对。请按第 1、2 步把指令发到目标应用的会话，等它开始接单后再检查。",
    });
    expect(status.detail).not.toContain(guide.code);

    const reset = await f.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" });
    expect(reset).toEqual({ app: "zcode", reset: true });

    await f.assembly.dispose();
    await expect(f.assembly.routePorts.sessionBridgeGuide({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.routePorts.sessionBridgeStatus({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      f.assembly.routePorts.sessionBridgeSend({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local", requestId: "req-1", text: "任务" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "zcode", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("无 sessionBridgeRoot 且无注入端口 → UNSUPPORTED；无效源会话/app → INVALID_INPUT；注入 WorkBuddy 端口时从兄弟目录派生", async () => {
    const workspace = newWorkspace("bridge-unsupported");
    const sessions = [
      sessionView("sess-bridge", "host-bridge", workspace),
      sessionView("sess-closed", "host-closed", workspace, "closed"),
      sessionView("sess-lost", "host-lost", workspace, "lost"),
      sessionView("sess-badcwd", "host-badcwd", join(root, "missing-bridge-workspace")),
    ];
    const noRoot = createFixture({ tag: "bridge-no-root", workspace, sessions });
    await expect(noRoot.assembly.routePorts.sessionBridgeGuide({ sessionUid: "sess-bridge", app: "antigravity", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED", message: "本机桥接存储目录不可用，暂时无法生成接入指令。" });
    await expect(noRoot.assembly.routePorts.sessionBridgeStatus({ sessionUid: "sess-bridge", app: "antigravity", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(noRoot.assembly.routePorts.sessionBridgeReset({ sessionUid: "sess-bridge", app: "antigravity", deviceId: "local" }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(
      noRoot.assembly.routePorts.sessionBridgeSend({ sessionUid: "sess-bridge", app: "antigravity", deviceId: "local", requestId: "req-1", text: "任务" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });

    const withRoot = createFixture({
      tag: "bridge-invalid",
      workspace,
      sessions,
      sessionBridgeRoot: newDir("bridge-invalid-root"),
    });
    for (const sessionUid of ["sess-missing", "sess-closed", "sess-lost", "sess-badcwd", ""]) {
      await expect(withRoot.assembly.routePorts.sessionBridgeGuide({ sessionUid, app: "zcode", deviceId: "local" }))
        .rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    for (const app of ["workbuddy", "dsh", "codex", "chatgpt", "", "ZCODE"]) {
      await expect(
        withRoot.assembly.routePorts.sessionBridgeGuide({ sessionUid: "sess-bridge", app: app as never, deviceId: "local" }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }

    // Production shape: no explicit test seam, but the WorkBuddy port root is injected. The bridge
    // base root becomes the sibling `<dirname(workbuddyRoot)>/session-bridge`.
    const linkBase = newDir("bridge-sibling-base");
    const wbRoot = join(linkBase, "workbuddy");
    mkdirSync(wbRoot, { recursive: true });
    const wbPort = new SyntheticWorkBuddyPort({ root: wbRoot });
    const sibling = createFixture({
      tag: "bridge-sibling",
      workspace,
      sessions,
      ports: { workbuddy: wbPort },
    });
    const siblingGuide = await sibling.assembly.routePorts.sessionBridgeGuide({
      sessionUid: "sess-bridge",
      app: "antigravity",
      deviceId: "local",
    });
    const siblingLaneRoot = siblingGuide.args[siblingGuide.args.indexOf("--root") + 1] as string;
    expect(siblingLaneRoot.startsWith(join(linkBase, "session-bridge", "antigravity"))).toBe(true);
    expect(siblingGuide.args.slice(1, 3)).toEqual(["--app", "antigravity"]);
    expect(siblingGuide.mcpConfigPath.endsWith(join(".gemini", "config", "mcp_config.json"))).toBe(true);
    expect(JSON.parse(siblingGuide.mcpJson)).toEqual({
      mcpServers: {
        "superfish-bridge": {
          type: "stdio",
          command: siblingGuide.command,
          args: [...siblingGuide.args],
        },
      },
    });
    expect(wbPort.inviteCalls).toBe(0);
  });
});
