/**
 * Cross-device agent-link wiring tests (track 1 SSH stdio bridge + track 2 isolated host tunnel).
 *
 * Offline only: in-memory/temp SQLite, synthetic sessions and drivers, a loopback-only HTTP
 * server standing in for the isolated remote host, and fake SSH sessions/tunnels. No real SSH
 * binary, remote host, account, credential, model or production database is touched.
 */
import { spawn as spawnProcess, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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
import type { SessionView } from "../src/domain/projects.ts";
import type { RuntimeNodeView } from "../src/domain/runtime-stations.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import {
  createDshLinkDriver,
  type DshLinkDriverOptions,
  type DshLinkSessionControllerLike,
} from "../src/host/adapters/agent-link-dsh.ts";
import type {
  CodexIdentity,
  CodexLinkDriver,
  CodexLinkDriverOptions,
} from "../src/host/adapters/agent-link-codex.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import {
  tryHandleAgentLinkRoutes,
  type AgentLinkRoutePorts,
} from "../src/host/routes/agent-link-routes.ts";
import {
  buildRemoteDriverFactoryMjs,
  defaultRemoteBridgeSessionFactory,
  defaultRemoteTunnelFactory,
  remoteBridgeKeyOf,
  remoteDriverModuleFiles,
  remoteDriverUploadFiles,
  REMOTE_DRIVER_MODULE_PATHS,
} from "../src/host/adapters/agent-link-remote-factory.ts";
import {
  RemoteBridgeCallError,
  type RemoteBridgeSession,
  type SshLocalTunnel,
} from "../src/host/adapters/agent-link-remote-ssh.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-28T00:00:00.000Z";
const REMOTE_A = "stn_test_remote_wire_a";
const REMOTE_B = "stn_test_remote_wire_b";
const BRIDGE_TOKEN = ["synthetic", "bridge", "token", "remote", "wire", "tests"].join("-");
const LAUNCH_TOKEN = "synthetic_webLaunchToken_remote_wire_tests_01";

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-remote-wire-"));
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-remote-wire-")) {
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

function createFakeHostContext(withCommandServices = true): HostContextLike {
  const services = new Map<string, unknown>();
  if (withCommandServices) {
    services.set("tools", { include: () => () => {} });
    services.set("systemPrompt", { context: () => () => {} });
    services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  }
  return {
    on(): () => void {
      return () => {};
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: { info() {}, warn() {}, error() {} },
  } as HostContextLike;
}

function fakeDiscovery(): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh" || app === "codex",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
  }));
}

interface FakeDshState {
  readonly sessions: Map<string, { readonly title: string; readonly cwd: string }>;
  readonly sends: Array<{
    readonly target: LinkTarget;
    readonly text: string;
    readonly requestId: string;
    readonly history: LinkTurn[];
    readonly notes: string[];
    readonly model?: string;
  }>;
  closed: number;
}

const DSH_CAPS: LinkCapabilities = {
  tiers: { sidebar: "available", background: "available", task: "unknown", connector: "unknown" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

function makeFakeDshFactory(state: FakeDshState) {
  return (options: DshLinkDriverOptions): LinkDriver => {
    const scope = { ...options.scope };
    const driver: LinkDriver = {
      scope,
      capabilities: {
        tiers: { ...DSH_CAPS.tiers },
        create: DSH_CAPS.create,
        resume: DSH_CAPS.resume,
        context: DSH_CAPS.context,
        observe: DSH_CAPS.observe,
      },
      async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
        const needle = query.trim().toLowerCase();
        const targets: LinkTarget[] = [];
        for (const [nativeId, session] of state.sessions) {
          if (needle.length > 0 && !nativeId.toLowerCase().includes(needle) && !session.title.toLowerCase().includes(needle)) {
            continue;
          }
          targets.push({ ...scope, nativeId, title: session.title });
        }
        return { targets, complete: true };
      },
      async inspect(nativeId: string) {
        const session = state.sessions.get(nativeId);
        if (!session) return { status: "unknown" as const };
        return { status: "ready" as const, target: { ...scope, nativeId, title: session.title } };
      },
      async create(input: { title: string; requestId: string; model?: string }) {
        const nativeId = `remote-created-${state.sessions.size + 1}`;
        state.sessions.set(nativeId, { title: input.title, cwd: scope.workspace });
        return { ...scope, nativeId, title: input.title };
      },
      async send(input: {
        target: LinkTarget;
        requestId: string;
        text: string;
        history: LinkTurn[];
        notes: string[];
        model?: string;
      }): Promise<LinkResult> {
        state.sends.push({
          target: { ...input.target },
          text: input.text,
          requestId: input.requestId,
          history: input.history.map((turn) => ({ ...turn })),
          notes: [...input.notes],
          ...(input.model !== undefined ? { model: input.model } : {}),
        });
        return { status: "completed", reply: `远端回复：${input.text}`, eventId: `evt-${input.requestId}` };
      },
      async observe(nativeId: string): Promise<LinkTurn[]> {
        const session = state.sessions.get(nativeId);
        return [
          { role: "user", text: `历史提问：${session?.title ?? nativeId}`, eventId: "remote-obs-1" },
          { role: "assistant", text: "历史回答", eventId: "remote-obs-2" },
        ];
      },
      async close(): Promise<void> {
        state.closed += 1;
      },
    };
    return driver;
  };
}

function makeSyntheticBridgeController(
  state?: FakeDshState,
  overrides: Partial<DshLinkSessionControllerLike> = {},
): DshLinkSessionControllerLike {
  return {
    async list(): Promise<{ items: readonly Record<string, unknown>[] }> {
      return {
        items: state
          ? [...state.sessions.entries()].map(([sessionId, session]) => ({
              sessionId,
              cwd: session.cwd,
              origin: "user",
              formatStatus: "current",
              projections: { kind: "title", values: { title: session.title } },
            }))
          : [],
      };
    },
    async create(): Promise<{ sessionId: string }> {
      throw new Error("synthetic create is not expected in bridge verification");
    },
    async rename(request: { readonly sessionId: string; readonly title: string }): Promise<{ title: string }> {
      return { title: request.title };
    },
    async prompt(): Promise<{ accepted: true }> {
      throw new Error("synthetic prompt is not expected in bridge verification");
    },
    async state(): Promise<{ running: boolean; queue: readonly unknown[] }> {
      return { running: false, queue: [] };
    },
    async events(): Promise<{ records: readonly []; hasMore: boolean }> {
      return { records: [], hasMore: false };
    },
    ...overrides,
  };
}

interface FakeHttpBridge {
  readonly port: number;
  readonly requests: Array<{ readonly status: number; readonly body: unknown }>;
  close(): Promise<void>;
}

/** Loopback-only HTTP server exposing one assembly's route ports at the bridge RPC path. */
async function startBridgeHttpServer(ports: AgentLinkRoutePorts): Promise<FakeHttpBridge> {
  const requests: Array<{ readonly status: number; readonly body: unknown }> = [];
  const server: Server = createHttpServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = {};
      try {
        body = raw.length > 0 ? (JSON.parse(raw) as unknown) : {};
      } catch {
        body = {};
      }
      let status = 200;
      let payload = "";
      const rctx = {
        req,
        res,
        method: req.method ?? "GET",
        subpath: "/agent-links/bridge-rpc",
        seg: ["agent-links", "bridge-rpc"],
        sp: new URLSearchParams(""),
        isOwner: false,
        deps: {},
        engine: {},
        outbox: {},
        readJsonBodyOrReply: async () => ({ body: body as Record<string, unknown>, rawText: raw }),
        envelope: (ok: boolean, data: unknown, error: unknown) => ({ ok, data, error }),
        sendJson: (code: number, ok: boolean, data: unknown, error: unknown) => {
          status = code;
          payload = JSON.stringify({ ok, data, error, meta: {} });
        },
        requireOwner: () => {
          status = 403;
          payload = JSON.stringify({
            ok: false,
            data: null,
            error: { code: "OWNER_REQUIRED", message: "该接口仅限宿主所有者访问与操作" },
            meta: {},
          });
          return false;
        },
        panelAttribution: () => ({}),
      } as unknown as RouteContext;
      await tryHandleAgentLinkRoutes(rctx, ports);
      requests.push({ status, body: payload.length > 0 ? (JSON.parse(payload) as unknown) : null });
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(payload);
    })().catch((error: unknown) => {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: { message: String(error) } }));
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    requests,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function bridgeBodyOf(response: unknown): Record<string, unknown> {
  if (typeof response !== "object" || response === null) throw new Error("响应不是对象");
  const record = response as Record<string, unknown>;
  const data = record.data;
  if (typeof data !== "object" || data === null) throw new Error("响应缺少数据");
  return data as Record<string, unknown>;
}

/* ----------------------------------------------------------------------------------------- */
/* 1. Generated remote factory and module closure                                            */
/* ----------------------------------------------------------------------------------------- */

describe("远端驱动工厂自检", () => {
  it("四个驱动源文件真实存在，非类型相对导入的闭包全部落在这四个文件内", () => {
    const files = remoteDriverModuleFiles();
    expect(files.map((file) => file.repoRelPath)).toEqual([...REMOTE_DRIVER_MODULE_PATHS]);
    expect(REMOTE_DRIVER_MODULE_PATHS).toHaveLength(4);
    const allowed = new Set(REMOTE_DRIVER_MODULE_PATHS);
    for (const file of files) {
      const stat = statSync(file.localPath);
      expect(stat.isFile()).toBe(true);
      expect(stat.size).toBeGreaterThan(0);
      const text = readFileSync(file.localPath, "utf8");
      const specifiers = extractRuntimeSpecifiers(text);
      for (const specifier of specifiers) {
        if (specifier.startsWith("node:")) continue;
        if (specifier.startsWith(".")) {
          const resolved = resolve(dirname(file.localPath), specifier)
            .replace(/\\/g, "/")
            .toLowerCase();
          const match = [...allowed].some((candidate) => resolved.endsWith(candidate.toLowerCase()));
          expect(match, `${file.repoRelPath} -> ${specifier}`).toBe(true);
          continue;
        }
        throw new Error(`驱动模块出现未预期的外部依赖：${file.repoRelPath} -> ${specifier}`);
      }
    }
  });

  it("工厂脚本通过 node --check，并可加载四个驱动模块执行只读核心方法", async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const caseDir = mkdtempSync(join(root, "factory-"));
    const factoryPath = join(caseDir, "factory.mjs");
    const source = buildRemoteDriverFactoryMjs();
    writeFileSync(factoryPath, source, "utf8");
    const checked = spawnSync(process.execPath, ["--check", factoryPath], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    expect(checked.status).toBe(0);
    expect(checked.stderr).toBe("");

    const loaded = (await import(pathToFileURL(factoryPath).href)) as {
      createDriverHandler: (config: Record<string, unknown>) => Promise<{
        handle: (method: string, params?: unknown) => Promise<unknown>;
        dispose: () => Promise<void>;
      }>;
    };
    const handler = await loaded.createDriverHandler({
      factoryModulePath: factoryPath,
      modulesDir: repoRoot,
      dshSource: "D:\\synthetic-dsh-source",
      sessionToken: "synthetic-session-token",
    });
    try {
      const info = (await handler.handle("info")) as Record<string, unknown>;
      expect(info.platform).toBe(process.platform);
      expect(info.arch).toBe(process.arch);
      expect(typeof info.hostname).toBe("string");
      expect(info.dshSource).toBe("D:\\synthetic-dsh-source");
      expect(typeof info.pid).toBe("number");
      expect(String(info.nodeVersion)).toContain("v");

      const workspace = newWorkspace("factory-ws");
      const checkedWorkspace = await handler.handle("checkWorkspace", { workspace });
      expect(checkedWorkspace).toEqual({ ok: true, workspace });
      const missingWorkspace = await handler.handle("checkWorkspace", {
        workspace: join(workspace, "definitely-missing"),
      });
      expect(missingWorkspace).toMatchObject({ ok: false });
      expect(String((missingWorkspace as { reason?: unknown }).reason)).toContain("不存在");

      const derived = (await handler.handle("deriveProfile", { app: "codex", workspace })) as { profileId: string };
      expect(derived.profileId).toMatch(/^rpf_[0-9a-f]{40}$/);

      const workbuddy = await handler.handle("verify", {
        app: "workbuddy",
        scope: { app: "workbuddy", deviceId: "stn_test_remote_factory", profileId: "pending", workspace },
        workspace,
      });
      expect(workbuddy).toMatchObject({ ok: false });
      expect(String((workbuddy as { reason?: unknown }).reason)).toContain("WorkBuddy");

      // Method whitelist: anything else must fail loudly without touching the filesystem.
      await expect(handler.handle("process.exec", { command: "whoami" })).rejects.toMatchObject({
        code: "METHOD_NOT_ALLOWED",
      });
      await expect(handler.handle("driver.list", { scope: { deviceId: "stn_test_remote_factory", app: "codex" } })).rejects.toMatchObject({
        code: "DRIVER_NOT_READY",
      });
    } finally {
      await handler.dispose();
    }
  });
});

/** Extracts non-type static/dynamic import specifiers from TS source (ignores `import type`). */
function extractRuntimeSpecifiers(text: string): string[] {
  const out: string[] = [];
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[\s\S]*?from\s+["']([^"']+)["']/g;
  let match: RegExpExecArray | null;
  while ((match = staticRe.exec(text)) !== null) out.push(match[1] as string);
  const dynamicRe = /\bimport\(\s*["']([^"']+)["']\s*\)/g;
  while ((match = dynamicRe.exec(text)) !== null) out.push(match[1] as string);
  return out;
}

/* ----------------------------------------------------------------------------------------- */
/* 2. Track 2: remote isolated DSH host over the loopback bridge RPC                         */
/* ----------------------------------------------------------------------------------------- */

describe("轨 2：远端隔离 DSH 宿主隧道桥 RPC", () => {
  it("设备目录 → 探测 → 目标 → 绑定（远端工作区规范化）→ 原文发送 → 旁观 → 解绑 → 清理", async () => {
    const aWorkspace = newWorkspace("a-local");
    const bWorkspace = newWorkspace("b-remote");
    const bNested = join(bWorkspace, "nested");
    mkdirSync(bNested, { recursive: true });
    const submittedWorkspace = bWorkspace.split("\\").join("/");

    const bState: FakeDshState = {
      sessions: new Map([["remote-native-1", { title: "远端合成会话", cwd: bWorkspace }]]),
      sends: [],
      closed: 0,
    };

    const bAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(false),
      controlDb: freshDb(),
      engine: makeEngine([]),
      getSessionController: () => makeSyntheticBridgeController(bState),
      bridgeToken: BRIDGE_TOKEN,
      drivers: { createDshDriver: makeFakeDshFactory(bState) },
    });
    const server = await startBridgeHttpServer(bAssembly.routePorts);
    cleanups.push(() => server.close());
    cleanups.push(() => bAssembly.dispose());

    const tunnelRequests: Array<Record<string, unknown>> = [];
    const tunnelBodies: Array<Record<string, unknown>> = [];
    let tunnelClosed = 0;
    const tunnel = {
      localPort: server.port,
      baseUrl: `http://127.0.0.1:${server.port}`,
      async callJson(pathname: string, body?: unknown): Promise<unknown> {
        tunnelBodies.push(body as Record<string, unknown>);
        const response = await fetch(`http://127.0.0.1:${server.port}${pathname}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${BRIDGE_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });
        return (await response.json()) as unknown;
      },
      async close(): Promise<void> {
        tunnelClosed += 1;
      },
    } as SshLocalTunnel;

    const aAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: freshDb(),
      engine: makeEngine([sessionView("sess-1", "host-1", aWorkspace)]),
      getSessionController: () => null,
      drivers: {
        createDshDriver: () => {
          throw new Error("本机 A 不应为本远端用例创建本机驱动");
        },
        discoverMetadata: async () => fakeDiscovery(),
      },
      remoteBridges: [
        {
          deviceId: REMOTE_A,
          label: "远端合成设备甲",
          ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-a" },
          nodeExe: "D:\\synthetic-node\\node.exe",
          defaultWorkspace: bWorkspace,
          dshTunnel: { remotePort: 17000, token: BRIDGE_TOKEN, webLaunchToken: LAUNCH_TOKEN },
        },
      ],
      remoteTunnelFactory: async (request) => {
        tunnelRequests.push(request as unknown as Record<string, unknown>);
        return tunnel;
      },
    });
    cleanups.push(() => aAssembly.dispose());

    // Device dropdown merges configured remote bridges with runtime nodes. A configured-only
    // bridge is explicitly unverified (not real offline, and never online without evidence).
    const localCatalog = await aAssembly.runtime.handle.catalog({ deviceId: "local" });
    expect(localCatalog.devices).toEqual(expect.arrayContaining([
      { deviceId: "local", label: "本机", online: true },
      { deviceId: REMOTE_A, label: "远端合成设备甲", online: false, onlineState: "unverified" },
    ]));
    expect(localCatalog.directReady).toBe(true);
    expect(localCatalog.commandReady).toBe(true);

    // Unverified remote catalog stays conservative.
    const remoteCatalog = await aAssembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(remoteCatalog.entries).toHaveLength(6);
    for (const entry of remoteCatalog.entries) {
      expect(entry.scope).toBeNull();
      expect(entry.capabilities.tiers.background).toBe("unknown");
      if (entry.app !== "chatgpt") expect(entry.detail).toContain("桥接通道");
    }
    expect(remoteCatalog.directReady).toBe(true);
    expect(remoteCatalog.commandReady).toBe(true);
    expect(tunnelRequests).toHaveLength(0);

    // Probe performs real RPC verification against the isolated host.
    const probed = await aAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    const dshEntry = probed.entries.find((entry) => entry.app === "dsh");
    expect(dshEntry?.scope).not.toBeNull();
    expect(dshEntry?.scope?.deviceId).toBe(REMOTE_A);
    expect(dshEntry?.scope?.workspace).toBe(bWorkspace);
    expect(dshEntry?.capabilities.tiers.background).toBe("available");
    expect(dshEntry?.capabilities.observe).toBe(true);
    expect(dshEntry?.scope?.profileId).toMatch(/^dshp_[0-9a-f]{40}$/);
    expect(tunnelRequests).toHaveLength(1);
    expect(tunnelRequests[0]).toMatchObject({ remotePort: 17000, token: BRIDGE_TOKEN });
    expect(tunnelRequests[0]).toMatchObject({ webLaunchToken: LAUNCH_TOKEN });
    expect(tunnelBodies.some((body) => body.op === "verify")).toBe(true);

    // ChatGPT is honestly unsupported on the remote host.
    const chatgptProbe = await aAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "chatgpt",
      sessionUid: "sess-1",
    });
    const chatgptEntry = chatgptProbe.entries.find((entry) => entry.app === "chatgpt");
    expect(chatgptEntry?.scope).toBeNull();
    expect(chatgptEntry?.detail).toContain("ChatGPT");

    const scope = dshEntry!.scope as LinkScope;
    const targets = await aAssembly.runtime.handle.targets({
      sessionUid: "sess-1",
      deviceId: REMOTE_A,
      app: "dsh",
      query: "",
    });
    expect(targets.complete).toBe(true);
    expect(targets.targets).toHaveLength(1);
    expect(targets.targets[0]).toMatchObject({
      app: "dsh",
      deviceId: REMOTE_A,
      profileId: scope.profileId,
      workspace: bWorkspace,
      nativeId: "remote-native-1",
      title: "远端合成会话",
    });

    const bound = await aAssembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: REMOTE_A,
      app: "dsh",
      profileId: scope.profileId,
      workspace: submittedWorkspace,
      nativeId: "remote-native-1",
      title: "远端合成会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({
      app: "dsh",
      deviceId: REMOTE_A,
      profileId: scope.profileId,
      workspace: bWorkspace,
      nativeId: "remote-native-1",
      generation: 1,
      mode: "command",
    });
    expect(submittedWorkspace).not.toBe(bWorkspace);
    expect(tunnelBodies.some((body) => body.op === "checkWorkspace")).toBe(true);

    const exactText = "  第一行：远端原文\n😀 尾随空格保留  ";
    const sent = await aAssembly.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "req-remote-1",
      text: exactText,
    });
    expect(sent).toEqual({ status: "completed", reply: `远端回复：${exactText}`, eventId: "evt-req-remote-1" });
    expect(bState.sends).toHaveLength(1);
    expect(bState.sends[0]!.text).toBe(exactText);
    expect(bState.sends[0]!.target.deviceId).toBe("local");
    expect(bState.sends[0]!.target.nativeId).toBe("remote-native-1");

    const observed = await aAssembly.runtime.handle.observe({
      sessionUid: "sess-1",
      expectedGeneration: 1,
    });
    expect(observed.turns).toEqual([
      { role: "user", text: "历史提问：远端合成会话", eventId: "remote-obs-1" },
      { role: "assistant", text: "历史回答", eventId: "remote-obs-2" },
    ]);
    expect(bState.sends).toHaveLength(1);

    // Unbind with the current generation detaches cleanly.
    const unbound = await aAssembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(unbound).toEqual({ binding: null });
    await expect(
      aAssembly.runtime.sendForMode("command", {
        sessionUid: "sess-1",
        generation: 1,
        requestId: "req-after-unbind",
        text: "不应发送",
      }),
    ).resolves.toMatchObject({ status: "rejected" });
    expect(bState.sends).toHaveLength(1);

    await aAssembly.dispose();
    expect(tunnelClosed).toBeGreaterThanOrEqual(1);
    await bAssembly.dispose();
    expect(bState.closed).toBeGreaterThanOrEqual(1);
    await server.close();
  });

  it("鉴权：无 Authorization 或错误令牌返回未授权且不触碰远端驱动；未配置令牌的主机不挂载 bridgeRpc", async () => {
    const bState: FakeDshState = {
      sessions: new Map([["remote-native-9", { title: "鉴权会话", cwd: root }]]),
      sends: [],
      closed: 0,
    };
    const dbToken = freshDb();
    const bAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(false),
      controlDb: dbToken,
      engine: makeEngine([]),
      getSessionController: () => null,
      bridgeToken: BRIDGE_TOKEN,
      drivers: { createDshDriver: makeFakeDshFactory(bState) },
    });
    const server = await startBridgeHttpServer(bAssembly.routePorts);
    cleanups.push(() => server.close());
    cleanups.push(() => bAssembly.dispose());

    const post = async (headers: Record<string, string>, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server.port}/superfish/api/agent-links/bridge-rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };

    const sendBody = {
      op: "send",
      scope: { app: "dsh", deviceId: "local", profileId: "any", workspace: root },
      input: { target: {}, requestId: "r", text: "恶意直发", history: [], notes: [] },
    };
    const noAuth = await post({}, sendBody);
    expect(noAuth.status).toBe(401);
    expect(noAuth.json.ok).toBe(false);
    const wrongTokenValue = ["synthetic", "wrong", "token", "value", "000000000000"].join("-");
    const wrongToken = await post({ Authorization: `Bearer ${wrongTokenValue}` }, sendBody);
    expect(wrongToken.status).toBe(401);
    expect(bState.sends).toHaveLength(0);
    expect(bState.closed).toBe(0);

    const badOp = await post({ Authorization: `Bearer ${BRIDGE_TOKEN}` }, { op: "shell", workspace: root });
    expect(badOp.status).toBe(400);
    expect(server.requests.every((item) => item.status === 401 || item.status === 400)).toBe(true);

    // A host without any bridge token never installs the port: owner-less callers keep 403.
    const plain = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(false),
      controlDb: freshDb(),
      engine: makeEngine([]),
      getSessionController: () => null,
    });
    cleanups.push(() => plain.dispose());
    expect(plain.routePorts.bridgeRpc).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(plain.routePorts, "bridgeRpc")).toBe(false);
    const plainServer = await startBridgeHttpServer(plain.routePorts);
    cleanups.push(() => plainServer.close());
    try {
      const denied = await fetch(`http://127.0.0.1:${plainServer.port}/superfish/api/agent-links/bridge-rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ op: "checkWorkspace", workspace: root }),
      });
      expect(denied.status).toBe(403);
      const deniedJson = (await denied.json()) as { error?: { code?: string } };
      expect(deniedJson.error?.code).toBe("OWNER_REQUIRED");
    } finally {
      await plainServer.close();
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2b. Device evidence, bridge controller verification and candidate location proof          */
/* ----------------------------------------------------------------------------------------- */

describe("远端设备在线证据与核验失效", () => {
  function runtimeNode(
    nodeId: string,
    enabled: boolean,
    lastProbeStatus: RuntimeNodeView["lastProbeStatus"],
    lastProbeAt: string | null,
  ): RuntimeNodeView {
    return {
      nodeId,
      name: "合成节点",
      transport: "ssh",
      host: "127.0.0.1",
      sshUser: "probe-user",
      port: 2222,
      workDir: "D:\\synthetic-remote",
      nodeExe: "D:\\synthetic-node\\node.exe",
      dshEntry: "D:\\synthetic-dsh",
      dshHome: "D:\\synthetic-dsh-home",
      profile: "default",
      enabled,
      lastProbeStatus,
      lastProbeDetail: "",
      lastProbeAt,
      lastInitAt: null,
      workerState: {},
      createdAt: TS,
      updatedAt: TS,
    };
  }

  function deviceOf(catalog: { devices?: readonly unknown[] }, deviceId: string): Record<string, unknown> | undefined {
    const devices = Array.isArray(catalog.devices) ? catalog.devices as Array<Record<string, unknown>> : [];
    return devices.find((item) => item.deviceId === deviceId);
  }

  it("仅配置不报在线；禁用/过期/引擎异常不放权；成功、失联、身份变化、过期和失败后的能力均不沿用", async () => {
    const localWs = newWorkspace("proof-local");
    const remoteWs = newWorkspace("proof-remote");
    const profileId = "dshp_synthetic_remote_proof_0001";
    let fingerprint = "dsht_synthetic_proof_v1";
    let verifyOk = true;
    let nodes: RuntimeNodeView[] = [];
    let engineThrows = false;
    let tunnelClosed = 0;
    const tunnel: SshLocalTunnel = {
      localPort: 1,
      baseUrl: "http://127.0.0.1:1",
      async callJson(_path: string, body?: unknown): Promise<unknown> {
        const req = (body ?? {}) as Record<string, unknown>;
        if (req.op === "deriveProfile") return { ok: true, data: { profileId } };
        if (req.op === "verify") {
          if (!verifyOk) return { ok: true, data: { ok: false, reason: "合成控制器不可用" } };
          return {
            ok: true,
            data: {
              ok: true,
              scope: { app: "dsh", deviceId: "local", profileId, workspace: remoteWs },
              capabilities: DSH_CAPS,
              fingerprint,
              detail: "合成远端宿主核验通过",
            },
          };
        }
        if (req.op === "fingerprint") return { ok: true, data: { fingerprint } };
        if (req.op === "checkWorkspace") return { ok: true, data: { ok: true, workspace: remoteWs } };
        return { ok: true, data: { ok: false, reason: "unsupported synthetic bridge op" } };
      },
      async close(): Promise<void> {
        tunnelClosed += 1;
      },
    } as SshLocalTunnel;
    const engine: AgentLinkHostEngine = {
      ...makeEngine([sessionView("sess-1", "host-1", localWs)]),
      listRuntimeNodes() {
        if (engineThrows) throw new Error("合成引擎读取异常");
        return { ok: true as const, data: nodes, effects: [] };
      },
    };
    const assembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: freshDb(),
      engine,
      getSessionController: () => null,
      now: () => "2026-12-29T00:00:00.000Z",
      drivers: {
        createDshDriver: () => {
          throw new Error("本机不应为远端用例创建驱动");
        },
        discoverMetadata: async () => fakeDiscovery(),
      },
      remoteBridges: [
        {
          deviceId: REMOTE_A,
          label: "远端合成设备甲",
          ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-a" },
          nodeExe: "D:\\synthetic-node\\node.exe",
          defaultWorkspace: remoteWs,
          dshTunnel: { remotePort: 17000, token: BRIDGE_TOKEN, webLaunchToken: LAUNCH_TOKEN },
        },
      ],
      remoteTunnelFactory: async () => tunnel,
    });
    cleanups.push(() => assembly.dispose());

    let localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toEqual({
      deviceId: REMOTE_A,
      label: "远端合成设备甲",
      online: false,
      onlineState: "unverified",
    });
    const conservative = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(conservative.entries.every((entry) => entry.scope === null)).toBe(true);

    // Stale ready evidence is not online; fresh evidence is. A disabled node is real offline.
    nodes = [runtimeNode(REMOTE_A, true, "ready", "2026-12-28T23:50:00.000Z")];
    localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toMatchObject({ online: false, onlineState: "unverified" });
    nodes = [runtimeNode(REMOTE_A, true, "ready", "2026-12-28T23:59:00.000Z")];
    localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toMatchObject({ online: true, onlineState: "online" });
    nodes = [runtimeNode(REMOTE_A, false, "ready", "2026-12-28T23:59:00.000Z")];
    localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toEqual({
      deviceId: REMOTE_A,
      label: "合成节点",
      online: false,
      onlineState: "offline",
    });
    await expect(
      assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" }),
    ).rejects.toMatchObject({ code: "OFFLINE" });

    // Engine read failure cannot be overridden by configuration into an online grant.
    nodes = [];
    engineThrows = true;
    localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toEqual({
      deviceId: REMOTE_A,
      label: "远端合成设备甲",
      online: false,
      onlineState: "unverified",
    });
    engineThrows = false;

    const probed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(probed.entries.find((entry) => entry.app === "dsh")?.scope?.deviceId).toBe(REMOTE_A);
    expect(probed.entries.find((entry) => entry.app === "dsh")?.capabilities.tiers.sidebar).toBe("available");
    localCatalog = await assembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceOf(localCatalog, REMOTE_A)).toMatchObject({ online: true, onlineState: "online" });

    // Losing the device drops both the catalog capability and the runtime-online upgrade.
    nodes = [runtimeNode(REMOTE_A, false, "ready", "2026-12-28T23:59:00.000Z")];
    const lost = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(lost.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(lost.entries.find((entry) => entry.app === "dsh")?.capabilities.tiers.background).toBe("unknown");
    expect(deviceOf(lost, REMOTE_A)).toMatchObject({ online: false, onlineState: "offline" });
    nodes = [];
    const afterLoss = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(afterLoss.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(deviceOf(afterLoss, REMOTE_A)).toMatchObject({ online: false, onlineState: "unverified" });

    // A changed live identity invalidates the previous proof for this remote scope.
    await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    fingerprint = "dsht_synthetic_proof_v2";
    const changed = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(changed.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(deviceOf(changed, REMOTE_A)).toMatchObject({ online: false, onlineState: "unverified" });

    // A failed explicit re-probe also clears the old verified capability.
    await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    verifyOk = false;
    const failed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(failed.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(failed.entries.find((entry) => entry.app === "dsh")?.detail).toContain("合成控制器不可用");

    // Verification evidence has a bounded lifetime; after expiry the scope is not reused.
    verifyOk = true;
    await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    const baseNow = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(baseNow + 6 * 60_000);
      const expired = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
      expect(expired.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
      expect(deviceOf(expired, REMOTE_A)).toMatchObject({ online: false, onlineState: "unverified" });
    } finally {
      vi.useRealTimers();
    }
    await assembly.dispose();
    expect(tunnelClosed).toBeGreaterThanOrEqual(1);
  });
});

describe("轨 2 bridgeVerify 实际控制器核验", () => {
  it("缺控制器、空壳、缺能力、抛错均拒绝；正常空列表通过且缓存每次重读；失效后重探测恢复；不回退本机", async () => {
    const remoteWs = newWorkspace("bridge-verify-remote");
    let controller: DshLinkSessionControllerLike | null = null;
    const bAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(false),
      controlDb: freshDb(),
      engine: makeEngine([]),
      getSessionController: () => controller,
      bridgeToken: BRIDGE_TOKEN,
    });
    cleanups.push(() => bAssembly.dispose());
    const verify = async (): Promise<Record<string, unknown>> => {
      expect(bAssembly.routePorts.bridgeRpc).toBeTruthy();
      return await bAssembly.routePorts.bridgeRpc!({
        body: {
          op: "verify",
          scope: { app: "dsh", deviceId: "local", workspace: remoteWs },
          workspace: remoteWs,
        },
        headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
      }) as Record<string, unknown>;
    };

    controller = null;
    let result = await verify();
    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain("会话控制器不可用");

    controller = {} as DshLinkSessionControllerLike;
    result = await verify();
    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain("缺少必要的会话能力");

    controller = {
      list: async () => ({ items: [] }),
    } as unknown as DshLinkSessionControllerLike;
    result = await verify();
    expect(result.ok).toBe(false);

    controller = makeSyntheticBridgeController(undefined, {
      async list() {
        throw new Error("synthetic controller list failed");
      },
    });
    result = await verify();
    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain("会话列表读取失败");

    let listCalls = 0;
    let listFails = false;
    controller = makeSyntheticBridgeController(undefined, {
      async list() {
        listCalls += 1;
        if (listFails) throw new Error("synthetic later list failed");
        return { items: [] };
      },
    });
    result = await verify();
    expect(result.ok).toBe(true);
    const capabilities = result.capabilities as LinkCapabilities;
    expect(capabilities.tiers.sidebar).toBe("available");
    expect(capabilities.create).toBe(true);
    expect(capabilities.resume).toBe(true);
    expect(capabilities.observe).toBe(true);
    expect(listCalls).toBe(2);

    // The cached driver is still re-verified by reading the real controller every time.
    result = await verify();
    expect(result.ok).toBe(true);
    expect(listCalls).toBe(4);

    // Cached driver does not mask a controller failure; a fixed controller allows re-probe.
    listFails = true;
    result = await verify();
    expect(result.ok).toBe(false);
    listFails = false;
    result = await verify();
    expect(result.ok).toBe(true);
    expect(listCalls).toBeGreaterThanOrEqual(6);

    controller = null;
    result = await verify();
    expect(result.ok).toBe(false);
    controller = makeSyntheticBridgeController();
    result = await verify();
    expect(result.ok).toBe(true);

    // Backend must not fall back to the calling host's working local controller.
    controller = null;
    const localWs = newWorkspace("bridge-verify-local");
    const forwardingTunnel: SshLocalTunnel = {
      localPort: 1,
      baseUrl: "http://127.0.0.1:1",
      async callJson(_path: string, body?: unknown): Promise<unknown> {
        const data = await bAssembly.routePorts.bridgeRpc!({
          body,
          headers: { authorization: `Bearer ${BRIDGE_TOKEN}` },
        });
        return { ok: true, data };
      },
      async close(): Promise<void> {},
    } as SshLocalTunnel;
    const aAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: freshDb(),
      engine: makeEngine([sessionView("sess-1", "host-1", localWs)]),
      getSessionController: () => makeSyntheticBridgeController(),
      drivers: {
        createDshDriver: () => {
          throw new Error("不回退本机时不应创建本机驱动");
        },
        discoverMetadata: async () => fakeDiscovery(),
      },
      remoteBridges: [
        {
          deviceId: REMOTE_A,
          label: "远端合成设备甲",
          ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-a" },
          nodeExe: "D:\\synthetic-node\\node.exe",
          defaultWorkspace: remoteWs,
          dshTunnel: { remotePort: 17000, token: BRIDGE_TOKEN, webLaunchToken: LAUNCH_TOKEN },
        },
      ],
      remoteTunnelFactory: async () => forwardingTunnel,
    });
    cleanups.push(() => aAssembly.dispose());
    const probed = await aAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    expect(probed.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(probed.entries.find((entry) => entry.app === "dsh")?.detail).toContain("会话控制器不可用");
  });
});

describe("候选位置与数据目录核验", () => {
  interface CandidatePaths {
    readonly installDir: string;
    readonly dataDir: string;
    readonly executable: string;
  }
  function makeCandidate(tag: string, executableName: string, content: string): CandidatePaths {
    const base = mkdtempSync(join(root, `candidate-${tag}-`));
    const installDir = join(base, "install");
    const dataDir = join(base, "data");
    mkdirSync(installDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const executable = join(installDir, executableName);
    writeFileSync(executable, content, "utf8");
    const realInstall = realpathSync(installDir);
    const realData = realpathSync(dataDir);
    return { installDir: realInstall, dataDir: realData, executable: join(realInstall, executableName) };
  }
  function savedSelections(db: SqlDatabase): Record<string, unknown> | undefined {
    const row = db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as
      | { value_json?: string }
      | undefined;
    return row?.value_json ? JSON.parse(row.value_json) as Record<string, unknown> : undefined;
  }

  it("DSH 默认运行宿主不能证明候选即拒绝；注入候选驱动时坏候选失败且不保存、正常候选通过并保存", async () => {
    const workspace = newWorkspace("a-o2-dsh");
    const bad = makeCandidate("dsh-bad-default", "DeepSeek Harness.exe", "synthetic non-executable placeholder");
    const dbDefault = freshDb();
    const defaultAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: dbDefault,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeSyntheticBridgeController(),
      drivers: { discoverMetadata: async () => fakeDiscovery() },
    });
    cleanups.push(() => defaultAssembly.dispose());
    const defaultProbe = await defaultAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: bad.executable,
      dataDir: bad.dataDir,
    });
    expect(defaultProbe.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(defaultProbe.entries.find((entry) => entry.app === "dsh")?.detail).toContain("无法由当前运行宿主证明");
    expect(savedSelections(dbDefault)).toBeUndefined();

    const seen: Array<{ installDir?: string; dataDir?: string }> = [];
    const factory = (options: DshLinkDriverOptions): LinkDriver => {
      const selection = (options as DshLinkDriverOptions & {
        selection?: { installDir?: string; dataDir?: string };
      }).selection;
      if (selection !== undefined) seen.push({ ...selection });
      if (selection?.installDir !== undefined) {
        const exe = join(selection.installDir, "DeepSeek Harness.exe");
        const content = existsSync(exe) ? readFileSync(exe, "utf8") : "";
        if (content !== "MZ synthetic-valid-dsh-candidate") throw new Error("合成 DSH 候选程序无法启动");
      }
      return createDshLinkDriver(options);
    };
    const db = freshDb();
    const assembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: db,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeSyntheticBridgeController(),
      drivers: { createDshDriver: factory, discoverMetadata: async () => fakeDiscovery() },
    });
    cleanups.push(() => assembly.dispose());

    const badCandidate = makeCandidate("dsh-bad", "DeepSeek Harness.exe", "synthetic non-executable placeholder");
    const badProbe = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: badCandidate.executable,
      dataDir: badCandidate.dataDir,
    });
    expect(badProbe.entries.find((entry) => entry.app === "dsh")?.scope).toBeNull();
    expect(badProbe.entries.find((entry) => entry.app === "dsh")?.detail).toContain("DSH 候选位置握手失败");
    expect(savedSelections(db)).toBeUndefined();
    expect(seen.at(-1)).toEqual({ installDir: badCandidate.installDir, dataDir: badCandidate.dataDir });

    const goodCandidate = makeCandidate("dsh-good", "DeepSeek Harness.exe", "MZ synthetic-valid-dsh-candidate");
    const goodExecutable = realpathSync(goodCandidate.executable);
    const originalExecPath = process.execPath;
    const originalDshHome = process.env.DSH_HOME;
    try {
      // The running host facts are independent of the request: this synthetic desktop process
      // executable and DSH_HOME are what make the candidate provable.
      process.execPath = goodExecutable;
      process.env.DSH_HOME = goodCandidate.dataDir;
      const goodProbe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "dsh",
        sessionUid: "sess-1",
        executable: goodCandidate.executable,
        dataDir: goodCandidate.dataDir,
      });
      const goodEntry = goodProbe.entries.find((entry) => entry.app === "dsh");
      expect(goodEntry?.scope).not.toBeNull();
      expect(goodEntry?.installed).toBe(true);
      expect(goodEntry?.executable).toBe(goodExecutable);
      expect(goodEntry?.dataDir).toBe(goodCandidate.dataDir);
      expect(savedSelections(db)).toMatchObject({
        dsh: { installDir: goodCandidate.installDir, dataDir: goodCandidate.dataDir },
      });
      expect(seen.at(-1)).toEqual({ installDir: goodCandidate.installDir, dataDir: goodCandidate.dataDir });

      const reprobe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "dsh",
        sessionUid: "sess-1",
      });
      const reprobedEntry = reprobe.entries.find((entry) => entry.app === "dsh");
      expect(reprobedEntry?.scope).not.toBeNull();
      expect(reprobedEntry?.executable).toBe(goodExecutable);
      expect(reprobedEntry?.dataDir).toBe(goodCandidate.dataDir);
    } finally {
      process.execPath = originalExecPath;
      if (originalDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = originalDshHome;
    }
  });

  it("Codex 握手驱动必须实际使用候选程序与数据目录；不一致或握手抛错失败不保存，正常候选成功保存", async () => {
    const workspace = newWorkspace("a-o2-codex");
    interface CandidateCodexOptions extends CodexLinkDriverOptions {
      selection?: { installDir?: string; dataDir?: string };
    }
    const makeCodexFactory = (behavior: { honorCandidate: boolean; failReady?: boolean }) => {
      const seen: Array<{ installDir?: string; dataDir?: string }> = [];
      const factory = (options: CodexLinkDriverOptions): CodexLinkDriver => {
        const selection = (options as CandidateCodexOptions).selection;
        if (selection !== undefined) seen.push({ ...selection });
        const executable = behavior.honorCandidate && selection?.installDir
          ? join(selection.installDir, "codex.exe")
          : "D:\\synthetic-codex\\codex.exe";
        const codexHome = behavior.honorCandidate && selection?.dataDir
          ? selection.dataDir
          : "D:\\synthetic-codex-home";
        let identity: CodexIdentity | null = null;
        const driver: CodexLinkDriver = {
          scope: options.scope,
          executable,
          codexHome,
          get identity(): CodexIdentity | null {
            return identity;
          },
          capabilities: {
            tiers: { sidebar: "unknown", background: "available", task: "unknown", connector: "unsupported" },
            create: true,
            resume: true,
            context: true,
            observe: true,
          },
          async ready(): Promise<void> {
            if (behavior.failReady) throw new Error("合成 Codex 握手失败");
            identity = {
              fingerprint: "cxp_synthetic_candidate",
              codexHome,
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
            return { status: "ready" as const, target: { ...options.scope, nativeId, title: "合成候选会话" } };
          },
          async create(input: { title: string; requestId: string }) {
            return { ...options.scope, nativeId: "created", title: input.title };
          },
          async send() {
            return { status: "completed" as const, reply: "合成回复" };
          },
          async close(): Promise<void> {
            identity = null;
          },
        };
        return driver;
      };
      return { factory, seen };
    };
    const assemblyFor = (behavior: { honorCandidate: boolean; failReady?: boolean }) => {
      const db = freshDb();
      const made = makeCodexFactory(behavior);
      const assembly = createAgentLinkHostAssembly({
        ctx: createFakeHostContext(true),
        controlDb: db,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        drivers: { createCodexDriver: made.factory, discoverMetadata: async () => fakeDiscovery() },
      });
      cleanups.push(() => assembly.dispose());
      return { db, assembly, seen: made.seen };
    };

    const good = makeCandidate("codex-good", "codex.exe", "MZ synthetic codex placeholder");
    const goodHost = assemblyFor({ honorCandidate: true });
    const goodExecutable = realpathSync(good.executable);
    const originalCodexHome = process.env.CODEX_HOME;
    try {
      // The candidate data directory is the host's current CODEX_HOME (independent of the request).
      process.env.CODEX_HOME = good.dataDir;
      const goodProbe = await goodHost.assembly.runtime.handle.probe({
        deviceId: "local",
        app: "codex",
        sessionUid: "sess-1",
        executable: good.executable,
        dataDir: good.dataDir,
      });
      const goodEntry = goodProbe.entries.find((entry) => entry.app === "codex");
      expect(goodEntry?.scope).not.toBeNull();
      expect(goodEntry?.installed).toBe(true);
      expect(goodEntry?.executable).toBe(goodExecutable);
      expect(goodEntry?.dataDir).toBe(good.dataDir);
      expect(savedSelections(goodHost.db)).toMatchObject({
        codex: { installDir: good.installDir, dataDir: good.dataDir },
      });
      expect(goodHost.seen.at(-1)).toEqual({ installDir: good.installDir, dataDir: good.dataDir });

      const reprobe = await goodHost.assembly.runtime.handle.probe({
        deviceId: "local",
        app: "codex",
        sessionUid: "sess-1",
      });
      const reprobedEntry = reprobe.entries.find((entry) => entry.app === "codex");
      expect(reprobedEntry?.scope).not.toBeNull();
      expect(reprobedEntry?.executable).toBe(goodExecutable);
      expect(reprobedEntry?.dataDir).toBe(good.dataDir);
    } finally {
      if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = originalCodexHome;
    }

    const mismatch = makeCandidate("codex-mismatch", "codex.exe", "MZ synthetic codex placeholder");
    const mismatchHost = assemblyFor({ honorCandidate: false });
    const mismatched = await mismatchHost.assembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: mismatch.executable,
      dataDir: mismatch.dataDir,
    });
    expect(mismatched.entries.find((entry) => entry.app === "codex")?.scope).toBeNull();
    expect(mismatched.entries.find((entry) => entry.app === "codex")?.detail).toContain("不一致");
    expect(savedSelections(mismatchHost.db)).toBeUndefined();

    const notReady = makeCandidate("codex-not-ready", "codex.exe", "MZ synthetic codex placeholder");
    const notReadyHost = assemblyFor({ honorCandidate: true, failReady: true });
    const failed = await notReadyHost.assembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: notReady.executable,
      dataDir: notReady.dataDir,
    });
    expect(failed.entries.find((entry) => entry.app === "codex")?.scope).toBeNull();
    expect(failed.entries.find((entry) => entry.app === "codex")?.detail).toContain("Codex 候选位置握手失败");
    expect(savedSelections(notReadyHost.db)).toBeUndefined();
  });
});

describe("ACP 候选入口不以默认 CLI 或数据目录代证", () => {
  it("Antigravity 显式桌面候选无配套 CLI 时不回退默认入口；正常 CLI 候选通过；数据目录候选拒存；无候选默认探测不受损", async () => {
    const workspace = newWorkspace("acp-candidate-workspace");
    const accountDir = newWorkspace("acp-candidate-account");
    const fakeBin = mkdtempSync(join(root, "acp-default-path-"));
    const fakeLocalAppData = mkdtempSync(join(root, "acp-default-localappdata-"));
    const defaultCliName = process.platform === "win32" ? "agy.exe" : "agy";
    const defaultCli = join(fakeBin, defaultCliName);
    writeFileSync(defaultCli, "MZ synthetic default CLI placeholder", "utf8");
    const originalPath = process.env.PATH;
    const originalLocalAppData = process.env.LOCALAPPDATA;

    const acquired: string[] = [];
    const pool = {
      async acquire(launch: { readonly command: string }) {
        acquired.push(launch.command);
        return { initialized: { agentInfo: { name: "synthetic-antigravity", version: "1.0.0" } } } as never;
      },
      async close() {},
      async shutdown() {},
    };
    const makeAssembly = () => {
      const db = freshDb();
      const assembly = createAgentLinkHostAssembly({
        ctx: createFakeHostContext(true),
        controlDb: db,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        drivers: {
          acpPool: pool as never,
          createAcpDriver: async (driverOptions) => {
            const driver: LinkDriver = {
              scope: driverOptions.scope,
              capabilities: {
                tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "unsupported" },
                create: true,
                resume: true,
                context: true,
                observe: true,
              },
              async ready(): Promise<void> {},
              async list() {
                return { targets: [], complete: true };
              },
              async inspect() {
                return { status: "unknown" as const };
              },
              async create() {
                throw new Error("synthetic create not used");
              },
              async send() {
                return { status: "rejected" as const, reason: "SYNTHETIC" };
              },
            };
            return driver;
          },
          discoverMetadata: async () => fakeDiscovery().map((item) => item.app === "antigravity"
            ? { ...item, installed: true, dataDir: accountDir, detail: "合成发现：antigravity" }
            : item),
        },
      });
      cleanups.push(() => assembly.dispose());
      return { db, assembly };
    };
    const savedSelections = (db: SqlDatabase): Record<string, unknown> | undefined => {
      const row = db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as
        | { value_json?: string }
        | undefined;
      return row?.value_json ? JSON.parse(row.value_json) as Record<string, unknown> : undefined;
    };

    try {
      process.env.PATH = fakeBin;
      if (process.platform === "win32") process.env.LOCALAPPDATA = fakeLocalAppData;

      const { db, assembly } = makeAssembly();
      const desktopDir = mkdtempSync(join(root, "acp-desktop-candidate-"));
      const desktopExe = join(desktopDir, "Antigravity.exe");
      writeFileSync(desktopExe, "MZ synthetic desktop placeholder without agy.exe", "utf8");
      const desktopProbe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "antigravity",
        sessionUid: "sess-1",
        executable: desktopExe,
      });
      expect(desktopProbe.entries.find((entry) => entry.app === "antigravity")?.scope).toBeNull();
      expect(desktopProbe.entries.find((entry) => entry.app === "antigravity")?.detail).toContain("ACP");
      expect(acquired).toHaveLength(0);
      expect(savedSelections(db)).toBeUndefined();

      const defaultProbe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "antigravity",
        sessionUid: "sess-1",
      });
      expect(defaultProbe.entries.find((entry) => entry.app === "antigravity")?.scope).not.toBeNull();
      expect(acquired).toHaveLength(1);
      expect(acquired[0]).toBe(realpathSync(defaultCli));
      expect(savedSelections(db)).toBeUndefined();

      const cliDir = mkdtempSync(join(root, "acp-cli-candidate-"));
      const cliExe = join(cliDir, defaultCliName);
      writeFileSync(cliExe, "MZ synthetic agy CLI placeholder", "utf8");
      // The candidate directory must be one of the trusted official locations the production
      // resolver actually selects; never make an arbitrary user directory launchable.
      process.env.PATH = `${cliDir}${delimiter}${fakeBin}`;
      const cliProbe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "antigravity",
        sessionUid: "sess-1",
        executable: cliExe,
      });
      const cliEntry = cliProbe.entries.find((entry) => entry.app === "antigravity");
      expect(cliEntry?.scope).not.toBeNull();
      expect(cliEntry?.installed).toBe(true);
      expect(cliEntry?.executable).toBe(realpathSync(cliExe));
      expect(acquired.at(-1)).toBe(realpathSync(cliExe));
      expect(savedSelections(db)).toEqual({
        antigravity: { installDir: realpathSync(cliDir) },
      });
      const reprobe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "antigravity",
        sessionUid: "sess-1",
      });
      const reprobedEntry = reprobe.entries.find((entry) => entry.app === "antigravity");
      expect(reprobedEntry?.scope).not.toBeNull();
      expect(reprobedEntry?.executable).toBe(realpathSync(cliExe));

      const dataDir = mkdtempSync(join(root, "acp-data-candidate-"));
      const dataDirProbe = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "antigravity",
        sessionUid: "sess-1",
        executable: cliExe,
        dataDir,
      });
      expect(dataDirProbe.entries.find((entry) => entry.app === "antigravity")?.scope).toBeNull();
      expect(dataDirProbe.entries.find((entry) => entry.app === "antigravity")?.detail).toContain("候选数据目录");
      expect(savedSelections(db)).toEqual({
        antigravity: { installDir: realpathSync(cliDir) },
      });
    } finally {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      if (process.platform === "win32") {
        if (originalLocalAppData === undefined) delete process.env.LOCALAPPDATA;
        else process.env.LOCALAPPDATA = originalLocalAppData;
      }
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. Track 1: remote SSH stdio bridge                                                       */
/* ----------------------------------------------------------------------------------------- */

const CODEX_CAPS: LinkCapabilities = {
  tiers: { sidebar: "unknown", background: "available", task: "unknown", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

describe("轨 1：远端 SSH 桥工厂与会话", () => {
  it("上传 4 个驱动文件并生成工厂源码；codex 全链路 probe → targets → bind → send → observe → unbind → 清理", async () => {
    const aWorkspace = newWorkspace("a-codex");
    const bWorkspace = newWorkspace("b-codex");
    const profileId = "rpf_synthetic_codex_profile_0001";
    const fingerprint = "remote-codex-fingerprint-001";
    const sessionCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let sessionClosed = 0;
    const session: RemoteBridgeSession = {
      ready: Promise.resolve(),
      async call(method: string, params?: unknown): Promise<unknown> {
        const body = (params ?? {}) as Record<string, unknown>;
        sessionCalls.push({ method, params: body });
        const scope = body.scope as Record<string, unknown> | undefined;
        if (method === "verify") {
          return {
            ok: true,
            scope: { app: "codex", deviceId: REMOTE_B, profileId, workspace: bWorkspace },
            capabilities: CODEX_CAPS,
            fingerprint,
            detail: "合成远端 Codex 握手通过",
          };
        }
        if (method === "checkWorkspace") return { ok: true, workspace: bWorkspace };
        if (method === "driver.fingerprint") return { fingerprint };
        if (method === "driver.list") {
          return {
            targets: [
              { app: "codex", deviceId: REMOTE_B, profileId, workspace: bWorkspace, nativeId: "codex-native-1", title: "远端 Codex 会话" },
              { app: "codex", deviceId: REMOTE_B, profileId, workspace: bWorkspace, nativeId: "codex-other-1", title: "范围外会话" },
            ],
            complete: true,
          };
        }
        if (method === "driver.inspect") {
          const nativeId = typeof body.nativeId === "string" ? body.nativeId : "";
          return {
            status: "ready",
            target: {
              app: "codex",
              deviceId: REMOTE_B,
              profileId,
              workspace: bWorkspace,
              nativeId: nativeId === "codex-other-1" ? "codex-native-1" : nativeId,
              title: "远端 Codex 会话",
            },
          };
        }
        if (method === "driver.send") {
          const input = body.input as { text: string; requestId: string };
          return { status: "completed", reply: `远端 Codex 回复：${input.text}`, eventId: `evt-${input.requestId}` };
        }
        if (method === "driver.observe") {
          return [{ role: "assistant", text: "远端 Codex 历史", eventId: "codex-obs-1" }];
        }
        if (method === "driver.close") return { closed: true };
        throw new Error(`unexpected bridge method ${method}`);
      },
      getStderr: () => "",
      async close(): Promise<void> {
        sessionClosed += 1;
      },
    };
    const factoryRequests: Array<Record<string, unknown>> = [];
    const aAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: freshDb(),
      engine: makeEngine([sessionView("sess-1", "host-1", aWorkspace)]),
      getSessionController: () => null,
      drivers: {
        createDshDriver: () => {
          throw new Error("本机 A 不应为本远端用例创建本机驱动");
        },
        discoverMetadata: async () => fakeDiscovery(),
      },
      remoteBridges: [
        {
          deviceId: REMOTE_B,
          label: "远端合成设备乙",
          ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-b" },
          nodeExe: "D:\\synthetic-node\\node.exe",
          dshSource: "D:\\synthetic-dsh",
          codexHome: "D:\\synthetic-codex-home",
          defaultWorkspace: bWorkspace,
        },
      ],
      remoteBridgeSessionFactory: async (request) => {
        factoryRequests.push(request as unknown as Record<string, unknown>);
        return session;
      },
    });
    cleanups.push(() => aAssembly.dispose());

    const deviceList = await aAssembly.runtime.handle.catalog({ deviceId: "local" });
    expect(deviceList.devices.some((device) => device.deviceId === REMOTE_B)).toBe(true);

    const probed = await aAssembly.runtime.handle.probe({
      deviceId: REMOTE_B,
      app: "codex",
      sessionUid: "sess-1",
    });
    const codexEntry = probed.entries.find((entry) => entry.app === "codex");
    expect(codexEntry?.scope).toEqual({ app: "codex", deviceId: REMOTE_B, profileId, workspace: bWorkspace });
    expect(codexEntry?.capabilities.tiers.background).toBe("available");
    expect(factoryRequests).toHaveLength(1);
    const request = factoryRequests[0]!;
    const extraFiles = request.extraLocalFiles as Array<{ localPath: string; remoteRelativePath: string }>;
    expect(extraFiles).toHaveLength(4);
    for (const file of extraFiles) {
      expect(file.remoteRelativePath.startsWith("mod/src/")).toBe(true);
      expect(existsSync(file.localPath)).toBe(true);
    }
    expect(String(request.factorySource)).toContain("createDriverHandler");
    expect(request.extraConfig).toEqual({ dshSource: "D:\\synthetic-dsh", codexHome: "D:\\synthetic-codex-home" });

    const verifyCall = sessionCalls.find((call) => call.method === "verify");
    expect(verifyCall?.params).toMatchObject({
      app: "codex",
      bridgeKey: remoteBridgeKeyOf({ deviceId: REMOTE_B, app: "codex" }),
      scope: { app: "codex", deviceId: REMOTE_B, profileId: "pending", workspace: bWorkspace },
    });

    const targets = await aAssembly.runtime.handle.targets({
      sessionUid: "sess-1",
      deviceId: REMOTE_B,
      app: "codex",
      query: "",
    });
    expect(targets.complete).toBe(true);
    expect(targets.targets.map((target) => target.nativeId)).toEqual(["codex-native-1", "codex-other-1"]);
    expect(targets.targets.every((target) => target.deviceId === REMOTE_B)).toBe(true);

    const bound = await aAssembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: REMOTE_B,
      app: "codex",
      profileId,
      workspace: bWorkspace,
      nativeId: "codex-native-1",
      title: "远端 Codex 会话",
      tier: "background",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({
      app: "codex",
      deviceId: REMOTE_B,
      generation: 1,
      nativeId: "codex-native-1",
      mode: "command",
    });

    const exactText = "  远端 Codex 原文\n😀 双空格  ";
    const sent = await aAssembly.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "req-codex-1",
      text: exactText,
    });
    expect(sent).toEqual({ status: "completed", reply: `远端 Codex 回复：${exactText}`, eventId: "evt-req-codex-1" });
    const sendCall = sessionCalls.find((call) => call.method === "driver.send");
    const sentInput = sendCall?.params.input as { text: string; target: { nativeId: string; deviceId: string } };
    expect(sentInput.text).toBe(exactText);
    expect(sentInput.target).toMatchObject({ nativeId: "codex-native-1", deviceId: REMOTE_B });

    const observed = await aAssembly.runtime.handle.observe({
      sessionUid: "sess-1",
      expectedGeneration: 1,
    });
    expect(observed.turns).toEqual([{ role: "assistant", text: "远端 Codex 历史", eventId: "codex-obs-1" }]);

    const unbound = await aAssembly.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(unbound).toEqual({ binding: null });
    await aAssembly.dispose();
    expect(sessionClosed).toBeGreaterThanOrEqual(1);
  });

  it("未配置默认工作区时远端核验如实失败，不借用本机工作区", async () => {
    const aWorkspace = newWorkspace("a-no-default");
    const aAssembly = createAgentLinkHostAssembly({
      ctx: createFakeHostContext(true),
      controlDb: freshDb(),
      engine: makeEngine([sessionView("sess-1", "host-1", aWorkspace)]),
      getSessionController: () => null,
      drivers: {
        createDshDriver: () => {
          throw new Error("不应创建驱动");
        },
        discoverMetadata: async () => fakeDiscovery(),
      },
      remoteBridges: [
        {
          deviceId: REMOTE_B,
          ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-b" },
          nodeExe: "D:\\synthetic-node\\node.exe",
        },
      ],
      remoteBridgeSessionFactory: async () => {
        throw new Error("没有默认工作区时不应建立远端会话");
      },
    });
    cleanups.push(() => aAssembly.dispose());

    const probed = await aAssembly.runtime.handle.probe({ deviceId: REMOTE_B, app: "codex", sessionUid: "sess-1" });
    const codexEntry = probed.entries.find((entry) => entry.app === "codex");
    expect(codexEntry?.scope).toBeNull();
    expect(codexEntry?.detail).toContain("默认工作区");
    await expect(
      aAssembly.runtime.handle.bind({
        sessionUid: "sess-1",
        expectedGeneration: null,
        deviceId: REMOTE_B,
        app: "codex",
        profileId: "rpf_whatever",
        workspace: aWorkspace,
        nativeId: null,
        title: "不应绑定",
        tier: "background",
        mode: "command",
        keepContext: true,
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("生产默认工厂经真实 startSshLocalTunnel / startRemoteSshBridge 实现执行（假 spawn，无真实 SSH）", async () => {
    // Direct tunnel factory: fake spawn keeps the tunnel child synthetic, a real loopback
    // listener lets the readiness probe pass.
    const listener = createNetServer();
    await new Promise<void>((resolveListen) => listener.listen(0, "127.0.0.1", () => resolveListen()));
    const address = listener.address();
    const localPort = typeof address === "object" && address !== null ? address.port : 0;
    cleanups.push(() => new Promise<void>((resolveClose) => listener.close(() => resolveClose())));

    const recorded: Array<{ command: string; args: string[] }> = [];
    const fakeSpawn = ((command: string, args: string[]) => {
      recorded.push({ command, args: [...args] });
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      (child as Record<string, unknown>).pid = 910001;
      (child as Record<string, unknown>).stderr = new PassThrough();
      (child as Record<string, unknown>).kill = () => true;
      return child;
    }) as unknown as typeof spawnProcess;

    const tunnel = await defaultRemoteTunnelFactory(
      {
        target: { nodeId: "node-synthetic", host: "127.0.0.1", sshUser: "probe-user", port: 2222 },
        remotePort: 17000,
        token: "synthetic-tunnel-token-value",
      },
      { spawnImpl: fakeSpawn, sshToolPath: "D:\\fake-tools\\ssh.exe", localPort, localConnectTimeoutMs: 2000 },
    );
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.command).toBe("D:\\fake-tools\\ssh.exe");
    expect(recorded[0]!.args).toContain("-L");
    expect(recorded[0]!.args).toContain(`127.0.0.1:${localPort}:127.0.0.1:17000`);
    expect(recorded[0]!.args).toContain("BatchMode=yes");
    expect(JSON.stringify(recorded[0]!.args)).not.toContain("synthetic-tunnel-token-value");
    expect(tunnel.baseUrl).toBe(`http://127.0.0.1:${localPort}`);
    await tunnel.close();

    // Bridge session factory with the real deployment primitive: fake ssh/scp spawns answer
    // the control scripts and launch the real local runner with the uploaded factory/types.
    const calls: Array<{ command: string; args: string[] }> = [];
    const uploads = new Map<string, string>();
    let pid = 920000;
    const oneShot = (exitCode: number, stdoutText: string) => {
      pid += 1;
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const stdin = new PassThrough();
      (child as Record<string, unknown>).pid = pid;
      (child as Record<string, unknown>).stdin = stdin;
      (child as Record<string, unknown>).stdout = stdout;
      (child as Record<string, unknown>).stderr = stderr;
      (child as Record<string, unknown>).kill = () => true;
      setImmediate(() => {
        if (stdoutText.length > 0) stdout.write(stdoutText);
        stdout.end();
        stderr.end();
        child.emit("close", exitCode, null);
        child.emit("exit", exitCode, null);
      });
      return child as unknown as ChildProcess;
    };
    const realChildren: ChildProcess[] = [];
    const deploymentSpawn = ((command: string, args: string[], spawnOptions: Record<string, unknown>) => {
      calls.push({ command, args: [...args] });
      const base = basename(command).toLowerCase();
      if (base === "scp.exe") {
        const localFile = args[args.length - 2] as string;
        const destination = args[args.length - 1] as string;
        uploads.set(destination.slice(destination.indexOf(":") + 1), localFile);
        return oneShot(0, "");
      }
      if (base === "ssh.exe") {
        const encodedIndex = args.indexOf("-EncodedCommand");
        if (encodedIndex >= 0) {
          const script = Buffer.from(String(args[encodedIndex + 1]), "base64").toString("utf16le");
          if (script.includes("SF_STATION_TEMP:")) return oneShot(0, "SF_STATION_TEMP:D:\\fake-temp\r\n");
          if (script.includes("SF_LINK_DIR_OK")) return oneShot(0, "SF_LINK_DIR_OK\r\n");
          if (script.includes("SF_LINK_DIRS_OK")) return oneShot(0, "SF_LINK_DIRS_OK\r\n");
          if (script.includes("SF_LINK_UPLOAD_OK")) return oneShot(0, "SF_LINK_UPLOAD_OK\r\n");
          if (script.includes("SF_LINK_CLEANUP")) return oneShot(0, "SF_LINK_CLEANUP:ok\r\n");
          return oneShot(1, "SF_LINK_UNKNOWN\r\n");
        }
        const separator = args.indexOf("--");
        const remoteArgv = args.slice(separator + 1).map((value) => value.replace(/^"|"$/g, ""));
        const runnerLocal = uploads.get(String(remoteArgv[1]));
        const configLocal = uploads.get(String(remoteArgv[2]));
        if (!runnerLocal || !configLocal) throw new Error("fake ssh: uploaded runner or config missing");
        const loaded = JSON.parse(readFileSync(configLocal, "utf8")) as Record<string, unknown>;
        const factoryLocal = uploads.get(String(loaded.factoryModulePath));
        if (!factoryLocal) throw new Error("fake ssh: uploaded factory missing");
        const localConfigPath = join(dirname(configLocal), "config.local.json");
        const localConfig: Record<string, unknown> = { ...loaded, factoryModulePath: factoryLocal };
        if (typeof loaded.modulesDir === "string") {
          localConfig.modulesDir = join(dirname(configLocal), "mod");
        }
        writeFileSync(localConfigPath, JSON.stringify(localConfig), "utf8");
        const child = spawnProcess(process.execPath, [runnerLocal, localConfigPath], {
          stdio: ["pipe", "pipe", "pipe"],
          shell: false,
          windowsHide: true,
        });
        realChildren.push(child);
        cleanups.push(async () => {
          if (child.exitCode === null) {
            try {
              child.kill();
            } catch {
              /* ignore */
            }
          }
        });
        return child;
      }
      throw new Error(`fake spawn: unexpected command ${base}`);
    }) as unknown as typeof spawnProcess;

    const startError = await defaultRemoteBridgeSessionFactory(
      {
        target: { nodeId: "node-synthetic", host: "127.0.0.1", sshUser: "probe-user", port: 0 },
        remoteNodeExe: "D:\\fake-node\\node.exe",
        extraLocalFiles: [],
        extraConfig: {},
        factorySource: buildRemoteDriverFactoryMjs(),
      },
      { spawnImpl: deploymentSpawn, connectTimeoutMs: 2000 },
    ).catch((error: unknown) => error);
    expect(startError).toBeInstanceOf(Error);
    expect(JSON.stringify(String(startError))).toContain("远端 SSH 目标参数不合法");

    const tempRoot = join(root, "bridge-staging");
    const tempWorkspace = newWorkspace("bridge-factory-ws");
    const session = await defaultRemoteBridgeSessionFactory(
      {
        target: { nodeId: "node-synthetic", host: "127.0.0.1", sshUser: "probe-user", port: 2222 },
        remoteNodeExe: "D:\\fake-node\\node.exe",
        extraLocalFiles: remoteDriverUploadFiles().map((file) => ({
          localPath: file.localPath,
          remoteRelativePath: file.remoteRelativePath,
          ...(file.sourceText !== undefined ? { sourceText: file.sourceText } : {}),
        })),
        extraConfig: { dshSource: "D:\\synthetic-dsh-source" },
        factorySource: buildRemoteDriverFactoryMjs(),
      },
      {
        spawnImpl: deploymentSpawn,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        scpToolPath: "D:\\fake-tools\\scp.exe",
        localTempRoot: tempRoot,
        connectTimeoutMs: 5000,
        callTimeoutMs: 5000,
      },
    );
    try {
      await session.ready;
      // 4 driver modules + runner + config + factory = 7 uploads; subdir script shows up.
      const scpCalls = calls.filter((call) => basename(call.command).toLowerCase() === "scp.exe");
      expect(scpCalls).toHaveLength(7);
      expect(scpCalls.some((call) => String(call.args[call.args.length - 1]).includes("\\mod\\src\\host\\adapters\\agent-link-codex.ts"))).toBe(true);
      expect(calls.some((call) => call.args.includes("-EncodedCommand"))).toBe(true);
      const info = (await session.call("info")) as Record<string, unknown>;
      expect(info.dshSource).toBe("D:\\synthetic-dsh-source");
      const checkedWorkspace = await session.call("checkWorkspace", { workspace: tempWorkspace });
      expect(checkedWorkspace).toEqual({ ok: true, workspace: tempWorkspace });
      const derived = (await session.call("deriveProfile", { app: "codex", workspace: tempWorkspace })) as { profileId: string };
      expect(derived.profileId).toMatch(/^rpf_[0-9a-f]{40}$/);
      const verified = await session.call("verify", {
        app: "workbuddy",
        scope: { app: "workbuddy", deviceId: REMOTE_A, profileId: "pending", workspace: tempWorkspace },
        workspace: tempWorkspace,
      });
      expect(verified).toMatchObject({ ok: false });
      await expect(session.call("process.exec", { command: "whoami" })).rejects.toMatchObject({ code: "METHOD_NOT_ALLOWED" });
    } finally {
      await session.close();
      await Promise.all(realChildren.map((child) => new Promise<void>((resolveWait) => {
        if (child.exitCode !== null) return resolveWait();
        const timer = setTimeout(resolveWait, 1500);
        child.once("exit", () => {
          clearTimeout(timer);
          resolveWait();
        });
      })));
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 4. Remote proxy drivers: scope mapping and failure semantics                              */
/* ----------------------------------------------------------------------------------------- */

describe("远端隧道代理驱动的范围与失败语义", () => {
  it("send 在通道失败时返回 uncertain 且不重试，明确的业务拒绝原样透传；目标 deviceId 映射回外层", async () => {
    const { createRemoteTunnelDshDriver } = await import("../src/host/adapters/agent-link-remote-dsh-driver.ts");
    const scope: LinkScope = {
      app: "dsh",
      deviceId: REMOTE_A,
      profileId: "dshp_synthetic_profile",
      workspace: "D:\\remote-workspace",
    };
    const calls: Array<{ op: string; payload: Record<string, unknown> }> = [];
    let mode: "complete" | "throw" | "reject" = "complete";
    const driver = createRemoteTunnelDshDriver({
      scope,
      capabilities: DSH_CAPS,
      fingerprint: "dsht_synthetic_fingerprint",
      callRpc: async (op, payload) => {
        calls.push({ op, payload });
        if (op === "send") {
          if (mode === "throw") throw new RemoteBridgeCallError("BRIDGE_TIMEOUT", "超时", { sent: true });
          if (mode === "reject") return { status: "rejected", reason: "TARGET_BUSY" };
          return { status: "completed", reply: "好", eventId: "evt-1" };
        }
        if (op === "list") {
          return {
            targets: [
              { ...scope, deviceId: "local", nativeId: "ok-1", title: "范围内" },
              { ...scope, deviceId: "local", nativeId: "bad-1", title: "范围外", workspace: "D:\\other" },
            ],
            complete: true,
          };
        }
        return {};
      },
    });
    const input = {
      target: { ...scope, nativeId: "ok-1", title: "范围内" },
      requestId: "req-1",
      text: "原文\n😀  ",
      history: [] as LinkTurn[],
      notes: [] as string[],
    };
    expect(await driver.send(input)).toMatchObject({ status: "completed" });
    expect((calls.at(-1)!.payload.scope as LinkScope).deviceId).toBe("local");
    expect((calls.at(-1)!.payload.input as { target: LinkTarget }).target.deviceId).toBe("local");

    const before = calls.filter((call) => call.op === "send").length;
    mode = "throw";
    const uncertain = await driver.send(input);
    expect(uncertain).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(calls.filter((call) => call.op === "send")).toHaveLength(before + 1);

    mode = "reject";
    expect(await driver.send(input)).toEqual({ status: "rejected", reason: "TARGET_BUSY" });
    expect(calls.filter((call) => call.op === "send")).toHaveLength(before + 2);

    const listed = await driver.list("");
    expect(listed.complete).toBe(false);
    expect(listed.targets).toHaveLength(1);
    expect(listed.targets[0]!.deviceId).toBe(REMOTE_A);
    await driver.close();
  });
});
