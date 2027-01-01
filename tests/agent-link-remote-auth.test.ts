/**
 * Remote tunnel official-login auth wiring tests for the real host assembly.
 *
 * Offline only: synthetic SQLite in a temp dir, synthetic sessions, controllable tunnel and
 * session doubles, and local loopback-free fake factories. No real SSH, network target, app,
 * account, credential, or production database is touched.
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  LinkApp,
  LinkCapabilities,
  LinkDiscovery,
  LinkScope,
} from "../src/shared/agent-link.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import {
  createAgentLinkHostAssembly,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
} from "../src/host/agent-link-host.ts";
import {
  RemoteBridgeCallError,
  SshTunnelCallError,
  SshTunnelLoginError,
  type RemoteBridgeSession,
  type SshLocalTunnel,
} from "../src/host/adapters/agent-link-remote-ssh.ts";
import type { RemoteTunnelRequest } from "../src/host/adapters/agent-link-remote-factory.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";

const TS = "2026-12-28T00:00:00.000Z";
const REMOTE_A = "stn_test_remote_auth_a";
const BRIDGE_TOKEN = ["synthetic", "bridge", "token", "remote", "auth", "tests"].join("-");
const LAUNCH_V1 = "synthetic_webLaunchToken_remote_auth_v1";
const LAUNCH_V2 = "synthetic_webLaunchToken_remote_auth_v2";
const PROFILE_ID = "dshp_synthetic_remote_auth_profile_0001";
const FINGERPRINT = "dsht_synthetic_remote_auth_fp_v1";

const DSH_CAPS: LinkCapabilities = {
  tiers: { sidebar: "available", background: "available", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

const CODEX_CAPS: LinkCapabilities = {
  tiers: { sidebar: "unsupported", background: "available", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
};

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];

let root = "";
let seedPath = "";
let dbSeq = 0;
let localWs = "";
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-remote-auth-"));
  seedPath = join(root, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
  localWs = newWorkspace("auth-local");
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-remote-auth-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${dbSeq}-${Date.now()}-${Math.floor(Math.random() * 100000)}`);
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

function createFakeHostContext(warnings: string[] = []): HostContextLike {
  const services = new Map<string, unknown>();
  services.set("tools", { include: () => () => {} });
  services.set("systemPrompt", { context: () => () => {} });
  services.set("agents", { list: () => [], get: () => undefined, turnBoundaryOf: () => null });
  return {
    on(): () => void {
      return () => {};
    },
    get(name: string): unknown {
      return services.get(name);
    },
    logger: {
      info() {},
      warn(message: unknown) {
        warnings.push(String(message));
      },
      error() {},
    },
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

interface MutableRemoteConfig {
  deviceId: string;
  label: string;
  ssh: { host: string; sshUser: string; port: number; nodeId: string };
  nodeExe: string;
  codexHome: string;
  defaultWorkspace: string;
  dshTunnel?: { remotePort: number; token: string; profileId?: string; webLaunchToken?: string };
}

function makeRemoteConfig(workspace: string, webLaunchToken: string | undefined): MutableRemoteConfig {
  const config: MutableRemoteConfig = {
    deviceId: REMOTE_A,
    label: "合成远端设备甲",
    ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-auth" },
    nodeExe: "D:\\synthetic-node\\node.exe",
    codexHome: "D:\\synthetic-codex-home",
    defaultWorkspace: workspace,
  };
  config.dshTunnel = { remotePort: 17000, token: BRIDGE_TOKEN };
  if (webLaunchToken !== undefined) config.dshTunnel.webLaunchToken = webLaunchToken;
  return config;
}

function makeAssembly(options: {
  readonly config?: MutableRemoteConfig;
  readonly tunnelFactory?: (request: RemoteTunnelRequest) => Promise<SshLocalTunnel>;
  readonly sessionFactory?: () => Promise<RemoteBridgeSession>;
  readonly warnings?: string[];
}): AgentLinkHostAssembly {
  const assembly = createAgentLinkHostAssembly({
    ctx: createFakeHostContext(options.warnings),
    controlDb: freshDb(),
    engine: makeEngine([sessionView("sess-1", "host-1", localWs)]),
    getSessionController: () => null,
    drivers: {
      createDshDriver: () => {
        throw new Error("本机 DSH 驱动不应被用于远端用例");
      },
      discoverMetadata: async () => fakeDiscovery(),
    },
    ...(options.config ? { remoteBridges: [options.config] } : {}),
    ...(options.tunnelFactory ? { remoteTunnelFactory: options.tunnelFactory } : {}),
    ...(options.sessionFactory ? { remoteBridgeSessionFactory: options.sessionFactory } : {}),
  });
  cleanups.push(() => assembly.dispose());
  return assembly;
}

interface FakeTunnelState {
  readonly calls: Array<Record<string, unknown>>;
  closeCalls: number;
  closeResolved: number;
  readonly closeMode: "resolve" | "hang" | "reject";
  handler: ((body: Record<string, unknown>, state: FakeTunnelState) => unknown) | undefined;
}

function createFakeTunnel(options: {
  readonly handler?: (body: Record<string, unknown>, state: FakeTunnelState) => unknown;
  readonly closeMode?: "resolve" | "hang" | "reject";
} = {}): { readonly tunnel: SshLocalTunnel; readonly state: FakeTunnelState } {
  const state: FakeTunnelState = {
    calls: [],
    closeCalls: 0,
    closeResolved: 0,
    closeMode: options.closeMode ?? "resolve",
    handler: options.handler,
  };
  const tunnel: SshLocalTunnel = {
    localPort: 1,
    baseUrl: "http://127.0.0.1:1",
    async callJson(_pathname: string, body?: unknown): Promise<unknown> {
      const bodyRecord = (body ?? {}) as Record<string, unknown>;
      state.calls.push(bodyRecord);
      if (!state.handler) throw new Error("unexpected synthetic tunnel call");
      const data = await state.handler(bodyRecord, state);
      return { ok: true, data };
    },
    close(): Promise<void> {
      state.closeCalls += 1;
      if (state.closeMode === "reject") return Promise.reject(new Error("synthetic tunnel close failed"));
      if (state.closeMode === "hang") return new Promise<void>(() => {});
      state.closeResolved += 1;
      return Promise.resolve();
    },
  };
  return { tunnel, state };
}

function makeDshHandler(
  workspace: string,
  options: { readonly profileId?: string; readonly fingerprint?: string } = {},
): (body: Record<string, unknown>) => unknown {
  const profileId = options.profileId ?? PROFILE_ID;
  const fingerprint = options.fingerprint ?? FINGERPRINT;
  return (body: Record<string, unknown>): unknown => {
    const op = body.op;
    if (op === "deriveProfile") return { profileId };
    if (op === "verify") {
      return {
        ok: true,
        scope: { app: "dsh", deviceId: "local", profileId, workspace },
        capabilities: DSH_CAPS,
        fingerprint,
        detail: "合成远端宿主核验通过",
      };
    }
    if (op === "fingerprint") return { fingerprint };
    if (op === "checkWorkspace") return { ok: true, workspace };
    if (op === "list") {
      return {
        targets: [{ app: "dsh", deviceId: "local", profileId, workspace, nativeId: "nat-1", title: "合成远端会话" }],
        complete: true,
      };
    }
    if (op === "inspect") {
      return {
        status: "ready",
        target: { app: "dsh", deviceId: "local", profileId, workspace, nativeId: String(body.nativeId), title: "合成远端会话" },
      };
    }
    if (op === "create") {
      return { app: "dsh", deviceId: "local", profileId, workspace, nativeId: "nat-new", title: "新会话" };
    }
    if (op === "send") {
      const input = body.input as { requestId?: unknown } | undefined;
      return { status: "completed", reply: "好", eventId: `evt-${String(input?.requestId ?? "x")}` };
    }
    if (op === "observe") return [{ role: "assistant", text: "历史", eventId: "evt-observe-1" }];
    throw new Error(`unsupported synthetic tunnel op: ${String(op)}`);
  };
}

function dshEntryOf(catalog: { entries?: readonly unknown[] }): Record<string, unknown> | undefined {
  const entries = Array.isArray(catalog.entries) ? catalog.entries as Array<Record<string, unknown>> : [];
  return entries.find((entry) => entry.app === "dsh");
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void } {
  let resolveFn: (value: T) => void = () => {};
  let rejectFn: (error: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function assertNoSecrets(value: unknown, secrets: readonly string[], label: string): void {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of secrets) {
    expect(text, `${label} must not expose a credential`).not.toContain(secret);
  }
}

describe("远端隔离宿主隧道官方登录令牌接线", () => {
  it("验证与工作区规范化路径传入受信任 webLaunchToken；缺失/空值明确失败且不降级", async () => {
    const remoteWs = newWorkspace("auth-verify");
    const tunnel = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const requests: RemoteTunnelRequest[] = [];
    const config = makeRemoteConfig(remoteWs, LAUNCH_V1);
    const assembly = makeAssembly({
      config,
      tunnelFactory: async (request) => {
        requests.push(request);
        return tunnel.tunnel;
      },
    });
    const probed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(probed)?.scope).not.toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      remotePort: 17000,
      token: BRIDGE_TOKEN,
      webLaunchToken: LAUNCH_V1,
    });
    expect(tunnel.state.calls.some((call) => call.op === "deriveProfile")).toBe(true);
    expect(tunnel.state.calls.some((call) => call.op === "verify")).toBe(true);
    assertNoSecrets(probed, [LAUNCH_V1, BRIDGE_TOKEN], "probe result");

    const canonicalWs = newWorkspace("auth-canonical");
    const canonicalTunnel = createFakeTunnel({ handler: makeDshHandler(canonicalWs) });
    const canonicalRequests: RemoteTunnelRequest[] = [];
    const canonicalAssembly = makeAssembly({
      config: makeRemoteConfig(canonicalWs, LAUNCH_V1),
      tunnelFactory: async (request) => {
        canonicalRequests.push(request);
        return canonicalTunnel.tunnel;
      },
    });
    await expect(
      canonicalAssembly.runtime.handle.bind({
        sessionUid: "sess-1",
        expectedGeneration: null,
        deviceId: REMOTE_A,
        app: "dsh",
        profileId: PROFILE_ID,
        workspace: canonicalWs,
        nativeId: "nat-1",
        title: "合成远端会话",
        tier: "sidebar",
        mode: "command",
        keepContext: true,
      }),
    ).rejects.toThrow();
    expect(canonicalRequests).toHaveLength(1);
    expect(canonicalRequests[0]).toMatchObject({
      remotePort: 17000,
      token: BRIDGE_TOKEN,
      webLaunchToken: LAUNCH_V1,
    });
    expect(canonicalTunnel.state.calls.some((call) => call.op === "checkWorkspace")).toBe(true);

    for (const [label, tokenValue] of [
      ["missing", undefined],
      ["empty", ""],
      ["blank", "   "],
    ] as const) {
      const missingWs = newWorkspace(`auth-missing-${label}`);
      const badRequests: RemoteTunnelRequest[] = [];
      let sessionFactoryCalls = 0;
      const badAssembly = makeAssembly({
        config: makeRemoteConfig(missingWs, tokenValue),
        tunnelFactory: async (request) => {
          badRequests.push(request);
          throw new Error("缺少登录令牌时不应创建隧道");
        },
        sessionFactory: async () => {
          sessionFactoryCalls += 1;
          throw new Error("缺少登录令牌时不应回退到 SSH 会话桥");
        },
      });
      const failedProbe = await badAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
      const detail = String(dshEntryOf(failedProbe)?.detail ?? "");
      expect(detail, label).toContain("官方登录令牌");
      expect(detail, label).toContain("webLaunchToken");
      expect(dshEntryOf(failedProbe)?.scope, label).toBeNull();
      expect(badRequests, label).toHaveLength(0);
      await expect(
        badAssembly.runtime.handle.bind({
          sessionUid: "sess-1",
          expectedGeneration: null,
          deviceId: REMOTE_A,
          app: "dsh",
          profileId: PROFILE_ID,
          workspace: missingWs,
          nativeId: "nat-1",
          title: "合成远端会话",
          tier: "sidebar",
          mode: "command",
          keepContext: true,
        }),
        label,
      ).rejects.toThrow(/webLaunchToken/);
      expect(badRequests, label).toHaveLength(0);
      expect(sessionFactoryCalls, label).toBe(0);
    }
  });

  it("只读指纹与驱动创建路径在令牌轮换后失效旧验证并关闭旧隧道，新令牌仅在显式探测后重新验证", async () => {
    const remoteWs = newWorkspace("auth-fingerprint");
    const tunnelV1 = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const tunnelV2 = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const requests: RemoteTunnelRequest[] = [];
    const config = makeRemoteConfig(remoteWs, LAUNCH_V1);
    const assembly = makeAssembly({
      config,
      tunnelFactory: async (request) => {
        requests.push(request);
        return requests.length === 1 ? tunnelV1.tunnel : tunnelV2.tunnel;
      },
    });
    const first = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(first)?.scope).not.toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.webLaunchToken).toBe(LAUNCH_V1);

    config.dshTunnel!.webLaunchToken = LAUNCH_V2;
    const catalogAfterRotation = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(catalogAfterRotation)?.scope).toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.webLaunchToken).toBe(LAUNCH_V2);
    expect(tunnelV1.state.closeCalls).toBe(1);
    expect(tunnelV2.state.closeCalls).toBe(0);
    expect(tunnelV2.state.calls).toHaveLength(0);
    assertNoSecrets(catalogAfterRotation, [LAUNCH_V1, LAUNCH_V2, BRIDGE_TOKEN], "rotated catalog");

    const reprobed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(reprobed)?.scope).not.toBeNull();
    expect(requests).toHaveLength(2);
    expect(tunnelV2.state.calls.some((call) => call.op === "verify")).toBe(true);
    const catalogAfterProbe = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(catalogAfterProbe)?.scope).not.toBeNull();
    expect(tunnelV2.state.calls.some((call) => call.op === "fingerprint")).toBe(true);

    const createWs = newWorkspace("auth-driver-create");
    const createV1 = createFakeTunnel({ handler: makeDshHandler(createWs) });
    const createV2 = createFakeTunnel({ handler: makeDshHandler(createWs) });
    const createRequests: RemoteTunnelRequest[] = [];
    const createConfig = makeRemoteConfig(createWs, LAUNCH_V1);
    const createAssembly = makeAssembly({
      config: createConfig,
      tunnelFactory: async (request) => {
        createRequests.push(request);
        return createRequests.length === 1 ? createV1.tunnel : createV2.tunnel;
      },
    });
    const beforeRotation = await createAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(beforeRotation)?.scope).not.toBeNull();
    createConfig.dshTunnel!.webLaunchToken = LAUNCH_V2;
    await expect(
      createAssembly.runtime.handle.targets({
        sessionUid: "sess-1",
        deviceId: REMOTE_A,
        app: "dsh",
        query: "",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(createRequests).toHaveLength(2);
    expect(createRequests[1]!.webLaunchToken).toBe(LAUNCH_V2);
    expect(createV1.state.closeCalls).toBe(1);
    expect(createV2.state.calls).toHaveLength(0);
    const afterRotationProbe = await createAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(afterRotationProbe)?.scope).not.toBeNull();
    expect(createRequests).toHaveLength(2);
    expect(createV2.state.calls.some((call) => call.op === "verify")).toBe(true);
  });

  it("旧隧道关闭挂起不阻塞轮换；晚到的旧构造只关闭旧对象且不覆盖新隧道", async () => {
    const remoteWs = newWorkspace("auth-close-hang");
    const oldTunnel = createFakeTunnel({ handler: makeDshHandler(remoteWs), closeMode: "hang" });
    const newTunnel = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const requests: RemoteTunnelRequest[] = [];
    const config = makeRemoteConfig(remoteWs, LAUNCH_V1);
    const assembly = makeAssembly({
      config,
      tunnelFactory: async (request) => {
        requests.push(request);
        return requests.length === 1 ? oldTunnel.tunnel : newTunnel.tunnel;
      },
    });
    const first = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(first)?.scope).not.toBeNull();
    config.dshTunnel!.webLaunchToken = LAUNCH_V2;
    const started = Date.now();
    const second = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(dshEntryOf(second)?.scope).not.toBeNull();
    expect(requests).toHaveLength(2);
    expect(requests[1]!.webLaunchToken).toBe(LAUNCH_V2);
    expect(oldTunnel.state.closeCalls).toBe(1);
    expect(oldTunnel.state.closeResolved).toBe(0);
    expect(newTunnel.state.closeCalls).toBe(0);

    const authHangWs = newWorkspace("auth-close-hang-401");
    const authHangBase = makeDshHandler(authHangWs);
    let authHangFail = false;
    const authHangTunnel = createFakeTunnel({
      handler: (body) => {
        if (body.op === "fingerprint" && authHangFail) {
          throw new SshTunnelLoginError("远端官方登录已过期", { code: "WEB_LOGIN_EXPIRED" });
        }
        return authHangBase(body);
      },
      closeMode: "hang",
    });
    const authHangRequests: RemoteTunnelRequest[] = [];
    const authHangAssembly = makeAssembly({
      config: makeRemoteConfig(authHangWs, LAUNCH_V1),
      tunnelFactory: async (request) => {
        authHangRequests.push(request);
        return authHangTunnel.tunnel;
      },
    });
    const authHangProbe = await authHangAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    expect(dshEntryOf(authHangProbe)?.scope).not.toBeNull();
    authHangFail = true;
    const authHangStarted = Date.now();
    const authHangCatalog = await authHangAssembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(Date.now() - authHangStarted).toBeLessThan(1500);
    expect(dshEntryOf(authHangCatalog)?.scope).toBeNull();
    expect(authHangTunnel.state.closeCalls).toBe(1);
    expect(authHangTunnel.state.closeResolved).toBe(0);
    expect(authHangRequests).toHaveLength(1);

    const lateWs = newWorkspace("auth-late-completion");
    const firstFinishes = deferred<SshLocalTunnel>();
    const lateTunnel = createFakeTunnel({ handler: makeDshHandler(lateWs), closeMode: "hang" });
    const currentTunnel = createFakeTunnel({ handler: makeDshHandler(lateWs) });
    const lateRequests: RemoteTunnelRequest[] = [];
    const lateConfig = makeRemoteConfig(lateWs, LAUNCH_V1);
    const lateAssembly = makeAssembly({
      config: lateConfig,
      tunnelFactory: (request) => {
        lateRequests.push(request);
        if (lateRequests.length === 1) return firstFinishes.promise;
        return Promise.resolve(currentTunnel.tunnel);
      },
    });
    const staleProbe = lateAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    await waitFor(() => lateRequests.length === 1, 2000, "first late tunnel request");
    lateConfig.dshTunnel!.webLaunchToken = LAUNCH_V2;
    const currentProbe = lateAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    await waitFor(() => lateRequests.length === 2, 2000, "replacement tunnel request");
    const currentResult = await currentProbe;
    expect(dshEntryOf(currentResult)?.scope).not.toBeNull();
    expect(lateRequests[1]!.webLaunchToken).toBe(LAUNCH_V2);

    const releasedAt = Date.now();
    firstFinishes.resolve(lateTunnel.tunnel);
    const staleResult = await staleProbe;
    expect(Date.now() - releasedAt).toBeLessThan(1500);
    expect(dshEntryOf(staleResult)?.scope).toBeNull();
    expect(String(dshEntryOf(staleResult)?.detail ?? "")).toContain("配置已变更");
    expect(lateTunnel.state.closeCalls).toBe(1);
    expect(lateTunnel.state.closeResolved).toBe(0);
    expect(currentTunnel.state.closeCalls).toBe(0);
    expect(lateRequests).toHaveLength(2);
    expect(lateRequests[1]!.webLaunchToken).toBe(LAUNCH_V2);

    const afterLate = await lateAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(afterLate)?.scope).not.toBeNull();
    expect(lateRequests).toHaveLength(2);
    expect(currentTunnel.state.calls.filter((call) => call.op === "verify")).toHaveLength(2);
    assertNoSecrets(staleResult, [LAUNCH_V1, LAUNCH_V2, BRIDGE_TOKEN], "stale probe result");
  });

  it("webLaunchToken 被删除或清空时旧隧道关闭、验证失效，恢复配置后需显式探测才重建", async () => {
    const remoteWs = newWorkspace("auth-config-break");
    const tunnelV1 = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const tunnelV2 = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
    const requests: RemoteTunnelRequest[] = [];
    const config = makeRemoteConfig(remoteWs, LAUNCH_V1);
    const assembly = makeAssembly({
      config,
      tunnelFactory: async (request) => {
        requests.push(request);
        return requests.length === 1 ? tunnelV1.tunnel : tunnelV2.tunnel;
      },
    });
    const probed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(probed)?.scope).not.toBeNull();
    expect(requests).toHaveLength(1);

    delete config.dshTunnel!.webLaunchToken;
    const broken = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(broken)?.scope).toBeNull();
    expect(tunnelV1.state.closeCalls).toBe(1);
    expect(requests).toHaveLength(1);
    assertNoSecrets(broken, [LAUNCH_V1, BRIDGE_TOKEN], "config-break catalog");

    const missing = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(missing)?.scope).toBeNull();
    expect(String(dshEntryOf(missing)?.detail ?? "")).toContain("webLaunchToken");
    expect(requests).toHaveLength(1);

    config.dshTunnel!.webLaunchToken = LAUNCH_V1;
    const restored = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(restored)?.scope).not.toBeNull();
    expect(requests).toHaveLength(2);
    expect(tunnelV1.state.closeCalls).toBe(1);
    expect(tunnelV2.state.calls.filter((call) => call.op === "verify")).toHaveLength(1);
  });

  it("401、过期失效、auth rejected 与创建被拒都清除验证和缓存，不自动新建或重发，下一显式探测才唯一新建", async () => {
    const cases: Array<{
      readonly label: string;
      readonly makeError: () => unknown;
      readonly expectDetail?: string;
    }> = [
      {
        label: "http-401",
        makeError: () => new SshTunnelCallError("远端宿主返回 HTTP 401", { status: 401, code: "HTTP_ERROR" }),
        expectDetail: "401",
      },
      {
        label: "cookie-expired",
        makeError: () => new SshTunnelLoginError("远端官方登录已过期", { code: "WEB_LOGIN_EXPIRED" }),
        expectDetail: "过期",
      },
      {
        label: "tunnel-auth-rejected",
        makeError: () => new SshTunnelLoginError("远端宿主认证已失效，需要重新探测", { code: "TUNNEL_AUTH_REJECTED" }),
        expectDetail: "认证已失效",
      },
      {
        label: "bridge-unauthorized",
        makeError: () => Object.assign(new Error("桥接鉴权未通过"), { code: "AGENT_LINK_UNAUTHORIZED" }),
        expectDetail: "桥接鉴权",
      },
    ];

    for (const spec of cases) {
      const remoteWs = newWorkspace(`auth-fail-${spec.label}`);
      const baseHandler = makeDshHandler(remoteWs);
      let failFingerprint = false;
      const tunnelV1 = createFakeTunnel({
        handler: (body, state) => {
          if (body.op === "fingerprint" && failFingerprint) throw spec.makeError();
          return baseHandler(body);
        },
      });
      const tunnelV2 = createFakeTunnel({ handler: makeDshHandler(remoteWs) });
      const requests: RemoteTunnelRequest[] = [];
      const assembly = makeAssembly({
        config: makeRemoteConfig(remoteWs, LAUNCH_V1),
        tunnelFactory: async (request) => {
          requests.push(request);
          return requests.length === 1 ? tunnelV1.tunnel : tunnelV2.tunnel;
        },
      });
      const probed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
      expect(dshEntryOf(probed)?.scope, spec.label).not.toBeNull();
      expect(requests, spec.label).toHaveLength(1);

      failFingerprint = true;
      const failedCatalog = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
      expect(dshEntryOf(failedCatalog)?.scope, spec.label).toBeNull();
      expect(requests, spec.label).toHaveLength(1);
      expect(tunnelV1.state.closeCalls, spec.label).toBe(1);
      expect(tunnelV1.state.calls.filter((call) => call.op === "fingerprint"), spec.label).toHaveLength(2);

      const stillFailedCatalog = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
      expect(dshEntryOf(stillFailedCatalog)?.scope, spec.label).toBeNull();
      expect(requests, spec.label).toHaveLength(1);
      await expect(
        assembly.runtime.handle.bind({
          sessionUid: "sess-1",
          expectedGeneration: null,
          deviceId: REMOTE_A,
          app: "dsh",
          profileId: PROFILE_ID,
          workspace: remoteWs,
          nativeId: "nat-1",
          title: "合成远端会话",
          tier: "sidebar",
          mode: "command",
          keepContext: true,
        }),
        spec.label,
      ).rejects.toThrow(/重新探测/);
      expect(requests, spec.label).toHaveLength(1);
      expect(tunnelV1.state.calls.filter((call) => call.op === "fingerprint"), spec.label).toHaveLength(2);

      const reprobed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
      expect(dshEntryOf(reprobed)?.scope, spec.label).not.toBeNull();
      expect(requests, spec.label).toHaveLength(2);
      expect(requests[1]!.webLaunchToken, spec.label).toBe(LAUNCH_V1);
      expect(tunnelV2.state.calls.filter((call) => call.op === "verify"), spec.label).toHaveLength(1);
      const again = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
      expect(dshEntryOf(again)?.scope, spec.label).not.toBeNull();
      expect(requests, spec.label).toHaveLength(2);
      expect(tunnelV1.state.closeCalls, spec.label).toBe(1);
      expect(tunnelV2.state.closeCalls, spec.label).toBe(0);
    }

    const createWs = newWorkspace("auth-create-rejected");
    const factoryErrors: unknown[] = [
      new SshTunnelLoginError("远端官方登录交换被拒绝", { code: "WEB_LOGIN_REJECTED", status: 401 }),
    ];
    const createdTunnel = createFakeTunnel({ handler: makeDshHandler(createWs) });
    const createRequests: RemoteTunnelRequest[] = [];
    const warnings: string[] = [];
    const assembly = makeAssembly({
      config: makeRemoteConfig(createWs, LAUNCH_V1),
      warnings,
      tunnelFactory: async (request) => {
        createRequests.push(request);
        if (createRequests.length === 1) throw factoryErrors[0];
        return createdTunnel.tunnel;
      },
    });
    const failed = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    const detail = String(dshEntryOf(failed)?.detail ?? "");
    expect(detail).toContain("远端官方登录交换被拒绝");
    expect(dshEntryOf(failed)?.scope).toBeNull();
    expect(createRequests).toHaveLength(1);
    const catalogWhileBlocked = await assembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(catalogWhileBlocked)?.scope).toBeNull();
    expect(createRequests).toHaveLength(1);
    const retriedProbe = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(retriedProbe)?.scope).not.toBeNull();
    expect(createRequests).toHaveLength(2);
    expect(createdTunnel.state.calls.filter((call) => call.op === "verify")).toHaveLength(1);
    assertNoSecrets(failed, [LAUNCH_V1, BRIDGE_TOKEN], "creation failure result");
    expect(warnings.join("\n")).not.toContain(LAUNCH_V1);
    expect(warnings.join("\n")).not.toContain(BRIDGE_TOKEN);
  });

  it("失败真实原因透传且不泄漏令牌/Cookie/URL；非认证传输错误保留 uncertain 且不重投", async () => {
    const leakWs = newWorkspace("auth-leak");
    const baseHandler = makeDshHandler(leakWs);
    const leakTunnel = createFakeTunnel({
      handler: (body) => {
        if (body.op === "deriveProfile") {
          throw new SshTunnelLoginError(
            `官方登录失败 token=${LAUNCH_V1} bridge=${BRIDGE_TOKEN} cookie=dsh-auth-abc123=v1.synthetic.secret url=http://127.0.0.1:1/?token=${LAUNCH_V1}`,
            { code: "WEB_LOGIN_REJECTED", status: 401 },
          );
        }
        return baseHandler(body);
      },
    });
    const leakWarnings: string[] = [];
    const leakAssembly = makeAssembly({
      config: makeRemoteConfig(leakWs, LAUNCH_V1),
      warnings: leakWarnings,
      tunnelFactory: async () => leakTunnel.tunnel,
    });
    const leakedProbe = await leakAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    const leakDetail = String(dshEntryOf(leakedProbe)?.detail ?? "");
    expect(leakDetail).toContain("官方登录失败");
    expect(leakDetail).toContain("[redacted]");
    assertNoSecrets(leakedProbe, [LAUNCH_V1, BRIDGE_TOKEN, "v1.synthetic.secret", "dsh-auth-abc123=v1.synthetic.secret"], "leaking failure result");
    assertNoSecrets(leakWarnings.join("\n"), [LAUNCH_V1, BRIDGE_TOKEN, "v1.synthetic.secret"], "warnings");

    const reasonWs = newWorkspace("auth-reason");
    const reasonTunnel = createFakeTunnel({
      handler: (body) => {
        if (body.op === "verify") return { ok: false, reason: `远端拒绝访问 ${LAUNCH_V1} ${BRIDGE_TOKEN}` };
        return makeDshHandler(reasonWs)(body);
      },
    });
    const reasonAssembly = makeAssembly({
      config: makeRemoteConfig(reasonWs, LAUNCH_V1),
      tunnelFactory: async () => reasonTunnel.tunnel,
    });
    const reasonProbe = await reasonAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    const reasonDetail = String(dshEntryOf(reasonProbe)?.detail ?? "");
    expect(reasonDetail).toContain("远端拒绝访问");
    expect(reasonDetail).toContain("[redacted]");
    assertNoSecrets(reasonProbe, [LAUNCH_V1, BRIDGE_TOKEN], "remote reason result");

    const createLeakWs = newWorkspace("auth-create-leak");
    const createLeakAssembly = makeAssembly({
      config: makeRemoteConfig(createLeakWs, LAUNCH_V1),
      tunnelFactory: async () => {
        throw new SshTunnelLoginError(
          `远端官方登录交换被拒绝 ${LAUNCH_V1} ${BRIDGE_TOKEN}`,
          { code: "WEB_LOGIN_REJECTED", status: 401 },
        );
      },
    });
    const createLeakProbe = await createLeakAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    const createLeakDetail = String(dshEntryOf(createLeakProbe)?.detail ?? "");
    expect(createLeakDetail).toContain("远端官方登录交换被拒绝");
    expect(createLeakDetail).toContain("[redacted]");
    assertNoSecrets(createLeakProbe, [LAUNCH_V1, BRIDGE_TOKEN], "factory rejection result");

    const transportWs = newWorkspace("auth-transport");
    const transportBase = makeDshHandler(transportWs);
    let sendCalls = 0;
    const transportTunnel = createFakeTunnel({
      handler: (body) => {
        if (body.op === "send") {
          sendCalls += 1;
          throw new SshTunnelCallError("远端宿主请求超时", { code: "REQUEST_TIMEOUT" });
        }
        return transportBase(body);
      },
    });
    const transportRequests: RemoteTunnelRequest[] = [];
    const transportAssembly = makeAssembly({
      config: makeRemoteConfig(transportWs, LAUNCH_V1),
      tunnelFactory: async (request) => {
        transportRequests.push(request);
        return transportTunnel.tunnel;
      },
    });
    const probed = await transportAssembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "dsh", sessionUid: "sess-1" });
    expect(dshEntryOf(probed)?.scope).not.toBeNull();
    const bound = await transportAssembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: REMOTE_A,
      app: "dsh",
      profileId: PROFILE_ID,
      workspace: transportWs,
      nativeId: "nat-1",
      title: "合成远端会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(bound.binding).toMatchObject({ app: "dsh", deviceId: REMOTE_A, generation: 1, mode: "command" });
    const sent = await transportAssembly.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "req-transport-uncertain",
      text: "原文保持不变",
    });
    expect(sent).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(sendCalls).toBe(1);
    expect(transportRequests).toHaveLength(1);
    expect(transportTunnel.state.closeCalls).toBe(0);
    const catalogAfterTransport = await transportAssembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(catalogAfterTransport)?.scope).not.toBeNull();
    expect(sendCalls).toBe(1);
    expect(transportTunnel.state.calls.filter((call) => call.op === "fingerprint").length).toBeGreaterThanOrEqual(1);

    const authSendWs = newWorkspace("auth-send-401");
    const authSendBase = makeDshHandler(authSendWs);
    let authSendCalls = 0;
    const authSendV1 = createFakeTunnel({
      handler: (body) => {
        if (body.op === "send") {
          authSendCalls += 1;
          throw new SshTunnelCallError(`远端宿主返回 HTTP 401 ${LAUNCH_V1}`, { status: 401, code: "HTTP_ERROR" });
        }
        return authSendBase(body);
      },
    });
    const authSendV2 = createFakeTunnel({ handler: makeDshHandler(authSendWs) });
    const authSendRequests: RemoteTunnelRequest[] = [];
    const authSendAssembly = makeAssembly({
      config: makeRemoteConfig(authSendWs, LAUNCH_V1),
      tunnelFactory: async (request) => {
        authSendRequests.push(request);
        return authSendRequests.length === 1 ? authSendV1.tunnel : authSendV2.tunnel;
      },
    });
    const authSendProbe = await authSendAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    expect(dshEntryOf(authSendProbe)?.scope).not.toBeNull();
    const authSendBind = await authSendAssembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: REMOTE_A,
      app: "dsh",
      profileId: PROFILE_ID,
      workspace: authSendWs,
      nativeId: "nat-1",
      title: "合成远端会话",
      tier: "sidebar",
      mode: "command",
      keepContext: true,
    });
    expect(authSendBind.binding).toMatchObject({ app: "dsh", deviceId: REMOTE_A, generation: 1, mode: "command" });
    const authSendResult = await authSendAssembly.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "req-auth-send-401",
      text: "原文保持不变",
    });
    expect(authSendResult).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(authSendCalls).toBe(1);
    expect(authSendRequests).toHaveLength(1);
    expect(authSendV1.state.closeCalls).toBe(1);
    const afterAuthSendCatalog = await authSendAssembly.runtime.handle.catalog({ deviceId: REMOTE_A });
    expect(dshEntryOf(afterAuthSendCatalog)?.scope).toBeNull();
    assertNoSecrets(afterAuthSendCatalog, [LAUNCH_V1, BRIDGE_TOKEN], "auth send catalog");
    expect(authSendRequests).toHaveLength(1);
    expect(authSendCalls).toBe(1);
    const afterAuthSendProbe = await authSendAssembly.runtime.handle.probe({
      deviceId: REMOTE_A,
      app: "dsh",
      sessionUid: "sess-1",
    });
    expect(dshEntryOf(afterAuthSendProbe)?.scope).not.toBeNull();
    expect(authSendRequests).toHaveLength(2);
    expect(authSendV2.state.calls.filter((call) => call.op === "verify")).toHaveLength(1);
  });

  it("dropRemoteBridgeSession 仅摘除旧会话引用，不关闭旧会话也不误删替代对象", async () => {
    const remoteWs = newWorkspace("auth-drop-session");
    interface ScriptedSession {
      readonly calls: Array<{ readonly method: string; readonly params: unknown }>;
      readonly verifyWaiters: Array<{ readonly resolve: (value: unknown) => void; readonly reject: (error: unknown) => void }>;
      closeCalls: number;
      readonly session: RemoteBridgeSession;
    }
    const makeSession = (fingerprint: string, deferredVerify: boolean): ScriptedSession => {
      const record: ScriptedSession = {
        calls: [],
        verifyWaiters: [],
        closeCalls: 0,
        session: {
          ready: Promise.resolve(),
          getStderr: () => "",
          async call(method: string, params?: unknown): Promise<unknown> {
            record.calls.push({ method, params });
            if (method === "verify") {
              const response = {
                ok: true,
                scope: { app: "codex", deviceId: REMOTE_A, profileId: "rpf_synthetic_codex_auth_0001", workspace: remoteWs },
                capabilities: CODEX_CAPS,
                fingerprint,
                detail: "合成 Codex 核验通过",
              };
              if (!deferredVerify) return response;
              return await new Promise((resolve, reject) => {
                record.verifyWaiters.push({ resolve: (value) => resolve(value), reject: (error) => reject(error) });
              });
            }
            if (method === "driver.fingerprint") return { fingerprint };
            throw new Error(`unexpected synthetic session method: ${method}`);
          },
          async close(): Promise<void> {
            record.closeCalls += 1;
          },
        },
      };
      return record;
    };

    const sessionA = makeSession("fp-codex-auth-a", true);
    const sessionB = makeSession("fp-codex-auth-b", false);
    const sessions: ScriptedSession[] = [sessionA, sessionB];
    let factoryCalls = 0;
    const config: MutableRemoteConfig = {
      deviceId: REMOTE_A,
      label: "合成远端设备甲",
      ssh: { host: "127.0.0.1", sshUser: "probe-user", port: 2222, nodeId: "node-synthetic-auth" },
      nodeExe: "D:\\synthetic-node\\node.exe",
      codexHome: "D:\\synthetic-codex-home",
      defaultWorkspace: remoteWs,
    };
    const assembly = makeAssembly({
      config,
      sessionFactory: async () => {
        const next = sessions[factoryCalls] ?? sessionB;
        factoryCalls += 1;
        return next.session;
      },
    });

    const probe1 = assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "codex", sessionUid: "sess-1" });
    await waitFor(() => sessionA.calls.filter((call) => call.method === "verify").length === 1, 2000, "probe1 verify");
    const probe2 = assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "codex", sessionUid: "sess-1" });
    await waitFor(() => sessionA.calls.filter((call) => call.method === "verify").length === 2, 2000, "probe2 verify");
    expect(factoryCalls).toBe(1);

    sessionA.verifyWaiters[0]!.reject(new RemoteBridgeCallError("BRIDGE_TIMEOUT", "合成在途超时", { sent: true }));
    const firstResult = await probe1;
    const firstCodex = firstResult.entries.find((entry) => entry.app === "codex");
    expect(firstCodex?.scope).toBeNull();
    expect(sessionA.closeCalls).toBe(0);
    expect(factoryCalls).toBe(1);

    const probe3 = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "codex", sessionUid: "sess-1" });
    expect(probe3.entries.find((entry) => entry.app === "codex")?.scope).not.toBeNull();
    expect(factoryCalls).toBe(2);
    expect(sessionA.closeCalls).toBe(0);
    expect(sessionB.closeCalls).toBe(0);

    sessionA.verifyWaiters[1]!.reject(new RemoteBridgeCallError("BRIDGE_TIMEOUT", "合成迟到超时", { sent: true }));
    const lateResult = await probe2;
    expect(lateResult.entries.find((entry) => entry.app === "codex")?.scope).toBeNull();
    expect(sessionA.closeCalls).toBe(0);
    expect(sessionB.closeCalls).toBe(0);
    expect(factoryCalls).toBe(2);

    const probe4 = await assembly.runtime.handle.probe({ deviceId: REMOTE_A, app: "codex", sessionUid: "sess-1" });
    expect(probe4.entries.find((entry) => entry.app === "codex")?.scope).not.toBeNull();
    expect(factoryCalls).toBe(2);
    expect(sessionB.calls.filter((call) => call.method === "verify")).toHaveLength(2);
    expect(sessionA.closeCalls).toBe(0);
    expect(sessionB.closeCalls).toBe(0);
  });
});
