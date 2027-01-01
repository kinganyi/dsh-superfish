/**
 * Local-workspace probe evidence isolation tests.
 *
 * Reproduces the unbound-session leak: two sessions in different canonical workspaces probe the
 * same local app A -> B (or cross A -> B -> A); a session must only see verified scope/targets
 * that match its own canonical cwd (unless its own explicit binding already names a scope).
 * Pure in-memory ports, synthetic paths/sessions only: no host, no real app, no network.
 */
import { isAbsolute } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkEvidence,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import {
  createAgentLinkRuntime,
  type AgentLinkBindExistingCoreInput,
  type AgentLinkBindPendingCoreInput,
  type AgentLinkObserveResult,
  type AgentLinkRuntime,
  type AgentLinkRuntimePorts,
  type AgentLinkSelections,
  type AgentLinkServiceLike,
  type AgentLinkSendTurnInput,
} from "../src/host/agent-link-runtime.ts";

const APP_LIST: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TIER_LIST: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
const WS_A = "C:\\work\\alpha";
const WS_B = "C:\\work\\beta";
const WS_C = "C:\\work\\gamma";
const WS_ALIAS_A = "C:\\work\\alpha-alias";
const REMOTE_WS = "D:\\remote\\workspace";
const TTL_MS = 5 * 60_000;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function codedError(code: string, message?: string): Error & { code: string } {
  return Object.assign(new Error(message ?? code), { code });
}

function capabilities(): LinkCapabilities {
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of TIER_LIST) tiers[tier] = "available";
  return { tiers, create: true, resume: true, context: true, observe: true, models: ["model-a"] };
}

function profileFor(app: LinkApp, workspace: string, deviceId = "local"): string {
  return `profile:${app}:${deviceId}:${workspace}`;
}
function scopeFor(app: LinkApp, workspace: string, deviceId = "local"): LinkScope {
  return { app, deviceId, profileId: profileFor(app, workspace, deviceId), workspace };
}
function fingerprintFor(scope: LinkScope): string {
  return `fp:${scope.app}:${scope.profileId}:${scope.workspace}`;
}
function scopeKey(scope: LinkScope): string {
  return JSON.stringify([scope.deviceId, scope.app, scope.profileId, scope.workspace]);
}

interface Calls {
  verify: Array<{ app: LinkApp; sessionUid?: string }>;
  list: Array<{ query: string; scope: LinkScope }>;
  createDriver: LinkScope[];
  canonicalWorkspace: Array<[string, string | undefined]>;
  getHostSession: string[];
  register: LinkScope[];
}

type VerifyFailure = { kind: "null" | "throw"; message?: string };

interface HarnessState {
  sessions: Map<string, { sessionUid: string; cwd: string }>;
  selections: AgentLinkSelections;
  verifyFailures: Map<string, VerifyFailure>;
  profileSuffix: Map<string, string>;
  remoteEnabled: boolean;
  remoteFailure: string | null;
}

interface Harness {
  runtime: AgentLinkRuntime;
  service: FakeService;
  ports: AgentLinkRuntimePorts;
  state: HarnessState;
  calls: Calls;
}

class FakeService implements AgentLinkServiceLike {
  readonly bindings = new Map<string, LinkBinding & {
    createUnknown: boolean;
    identityPin?: { fingerprint: string; generation: number; broken?: boolean };
  }>();
  readonly registered = new Map<string, LinkDriver>();

  constructor(private readonly calls: Calls) {}

  getBinding(sessionUid: string): LinkBinding | null {
    return this.bindings.get(sessionUid) ?? null;
  }
  getBindingIdentity(sessionUid: string): { fingerprint: string; generation: number; broken: boolean } | null {
    const binding = this.bindings.get(sessionUid);
    const pin = binding?.identityPin;
    if (!binding || !pin) return null;
    return { fingerprint: pin.fingerprint, generation: pin.generation, broken: pin.broken === true };
  }
  bindExisting(input: AgentLinkBindExistingCoreInput): LinkBinding {
    return this.writeBinding(input.sessionUid, {
      ...input,
      nativeId: input.nativeId,
      title: input.title ?? "目标会话",
    });
  }
  bindForNextTurn(input: AgentLinkBindPendingCoreInput): LinkBinding {
    return this.writeBinding(input.sessionUid, {
      ...input,
      nativeId: null,
      title: input.title ?? "待接续目标",
    });
  }
  private writeBinding(
    sessionUid: string,
    input: AgentLinkBindPendingCoreInput & { nativeId: string | null; title: string },
  ): LinkBinding {
    const prior = this.bindings.get(sessionUid);
    const generation = (prior?.generation ?? 0) + 1;
    const binding = {
      app: input.app,
      deviceId: input.deviceId,
      profileId: input.profileId,
      workspace: input.workspace,
      sessionUid,
      generation,
      title: input.title,
      nativeId: input.nativeId,
      tier: input.tier,
      mode: input.mode,
      ...(input.model !== undefined && input.model !== null ? { model: input.model } : {}),
      keepContext: input.keepContext === true,
      status: "ready",
      createUnknown: false,
      identityPin: { fingerprint: input.identityFingerprint ?? "", generation, broken: false },
    };
    this.bindings.set(sessionUid, binding);
    return binding;
  }
  unbind(sessionUid: string, expectedGeneration?: number | null): boolean {
    const prior = this.bindings.get(sessionUid);
    const generation = (prior?.generation ?? 0) + 1;
    this.bindings.set(sessionUid, {
      ...(prior ?? {
        app: "dsh" as LinkApp,
        deviceId: "local",
        profileId: "profile:unbound",
        workspace: WS_A,
        sessionUid,
        title: "",
        nativeId: null,
        tier: "sidebar" as LinkTier,
        mode: "self" as const,
        keepContext: false,
        createUnknown: false,
      }),
      sessionUid,
      generation,
      status: "unbound",
    });
    void expectedGeneration;
    return true;
  }
  clear(sessionUid: string, expectedGeneration?: number | null): boolean {
    const binding = this.bindings.get(sessionUid);
    if (binding) {
      binding.generation += 1;
      binding.keepContext = false;
      if (binding.identityPin) binding.identityPin.generation = binding.generation;
    }
    void expectedGeneration;
    return true;
  }
  observe(): AgentLinkObserveResult {
    return { status: "ok", turns: [] };
  }
  sendTurn(input: AgentLinkSendTurnInput): { status: "completed"; reply: string; eventId: string } {
    void input;
    return { status: "completed", reply: "驱动回复", eventId: "evt-1" };
  }
  registerDriver(driver: LinkDriver): void {
    const key = scopeKey(driver.scope);
    if (this.registered.has(key)) throw codedError("DRIVER_CONFLICT");
    this.registered.set(key, driver);
    this.calls.register.push(clone(driver.scope));
  }
  unregisterDriver(scope: LinkScope): boolean {
    return this.registered.delete(scopeKey(scope));
  }
  recommendTier(target: LinkCapabilities): { tier: LinkTier; evidence: LinkEvidence; blockedBy: null; reason: string } | null {
    return target.tiers.sidebar === "available"
      ? { tier: "sidebar", evidence: "available", blockedBy: null, reason: "available" }
      : null;
  }
}

function createHarness(): Harness {
  const calls: Calls = {
    verify: [],
    list: [],
    createDriver: [],
    canonicalWorkspace: [],
    getHostSession: [],
    register: [],
  };
  const state: HarnessState = {
    sessions: new Map([
      ["sess-a", { sessionUid: "sess-a", cwd: WS_A }],
      ["sess-a2", { sessionUid: "sess-a2", cwd: WS_ALIAS_A }],
      ["sess-b", { sessionUid: "sess-b", cwd: WS_B }],
      ["sess-c", { sessionUid: "sess-c", cwd: WS_C }],
    ]),
    selections: {},
    verifyFailures: new Map(),
    profileSuffix: new Map(),
    remoteEnabled: false,
    remoteFailure: null,
  };

  const canonical = (input: string | undefined): string | null => {
    const text = typeof input === "string" ? input.trim() : "";
    if (text.length === 0) return null;
    const lower = text.toLowerCase();
    if (lower === WS_ALIAS_A.toLowerCase()) return WS_A;
    if (lower === WS_A.toLowerCase()) return WS_A;
    if (lower === WS_B.toLowerCase()) return WS_B;
    if (lower === WS_C.toLowerCase()) return WS_C;
    if (lower === REMOTE_WS.toLowerCase()) return REMOTE_WS;
    if (!isAbsolute(text)) return null;
    return text;
  };

  const workspaceOfSession = (sessionUid: string | undefined): string => {
    if (!sessionUid) return WS_A;
    const session = state.sessions.get(sessionUid);
    if (!session) return WS_A;
    return canonical(session.cwd) ?? WS_A;
  };

  const profileIdOf = (app: LinkApp, workspace: string, deviceId = "local"): string => {
    const base = profileFor(app, workspace, deviceId);
    const suffix = state.profileSuffix.get(`${app}|${workspace}`);
    return suffix ? `${base}:${suffix}` : base;
  };

  const makeDriver = (scope: LinkScope): LinkDriver => ({
    scope: { ...scope },
    capabilities: capabilities(),
    list: async (query: string) => {
      calls.list.push({ query, scope: { ...scope } });
      return {
        targets: [{
          ...scope,
          nativeId: `${scope.app}:${scope.workspace}:native`,
          title: `${scope.workspace} 的目标`,
        }],
        complete: true,
      };
    },
    inspect: async (nativeId: string) => ({
      status: "ready" as const,
      target: { ...scope, nativeId, title: `${scope.workspace} 的目标` },
    }),
    create: async (input: { title: string; requestId: string }) => ({
      ...scope,
      nativeId: `created-${input.requestId}`,
      title: input.title,
    }),
    send: async () => ({ status: "completed" as const, reply: "驱动回复", eventId: "driver-evt" }),
    observe: async (): Promise<LinkTurn[]> => [],
    close: async () => undefined,
  });

  const ports: AgentLinkRuntimePorts = {
    service: null as unknown as AgentLinkServiceLike,
    discoverMetadata: () => APP_LIST.map((app) => ({
      app,
      installed: true,
      executable: `C:\\apps\\${app}\\${app}.exe`,
      dataDir: `C:\\apps\\${app}\\data`,
      detail: `${app} 已发现`,
    }) as LinkDiscovery),
    verifyApp: (app, _selections, sessionUid) => {
      calls.verify.push({ app, ...(sessionUid !== undefined ? { sessionUid } : {}) });
      const failure = state.verifyFailures.get(`${app}|${sessionUid ?? ""}`)
        ?? state.verifyFailures.get(`${app}|*`);
      if (failure?.kind === "null") return null;
      if (failure?.kind === "throw") throw codedError("VERIFY_FAILED", failure.message ?? "核验失败");
      const workspace = workspaceOfSession(sessionUid);
      const scope: LinkScope = { app, deviceId: "local", profileId: profileIdOf(app, workspace), workspace };
      return { scope, capabilities: capabilities(), fingerprint: fingerprintFor(scope) };
    },
    loadSelections: () => clone(state.selections),
    saveSelections: (next) => {
      state.selections = clone(next);
    },
    validateSelection: (_app, input) => {
      const out: { installDir?: string; dataDir?: string } = {};
      if (input.executable !== undefined) out.installDir = input.executable.replace(/[\\/][^\\/]+$/, "");
      if (input.dataDir !== undefined) out.dataDir = input.dataDir;
      return out.installDir !== undefined || out.dataDir !== undefined ? out : null;
    },
    listRemoteDevices: () => (state.remoteEnabled ? [{ deviceId: "remote-1", label: "远端机", online: true }] : []),
    isDirectReady: () => true,
    isCommandReady: () => true,
    getHostSession: (sessionUid) => {
      calls.getHostSession.push(sessionUid);
      const session = state.sessions.get(sessionUid);
      return session ? { sessionUid: session.sessionUid, cwd: session.cwd } : null;
    },
    resolveSessionUid: (hostSessionId) => hostSessionId,
    canonicalWorkspace: (workspace, sessionCwd) => {
      calls.canonicalWorkspace.push([workspace, sessionCwd]);
      return canonical(workspace);
    },
    deriveProfileId: (app, info) => profileIdOf(app, info.workspace, info.deviceId),
    getAuthorizedNotes: () => [],
    createDriver: (scope) => {
      calls.createDriver.push(clone(scope));
      return { driver: makeDriver(scope), expectedFingerprint: fingerprintFor(scope) };
    },
    readFingerprint: (scope) => {
      if (scope.deviceId !== "local") {
        return state.remoteFailure === null ? fingerprintFor(scope) : null;
      }
      return fingerprintFor(scope);
    },
    remoteBridge: {
      supportsDevice: (deviceId) => state.remoteEnabled && deviceId === "remote-1",
      catalogEntries: async () => APP_LIST.map((app) => ({
        app,
        installed: true,
        executable: `D:\\remote\\apps\\${app}.exe`,
        dataDir: `D:\\remote\\data\\${app}`,
        detail: `${app} 远端已发现`,
      })),
      verifyApp: async (_deviceId, app) => {
        const scope = scopeFor(app, REMOTE_WS, "remote-1");
        return { scope, capabilities: capabilities(), fingerprint: fingerprintFor(scope) };
      },
      canonicalWorkspace: async (_deviceId, workspace) => workspace,
      deriveProfileId: async (app, info) => profileFor(app, info.workspace, info.deviceId),
      readFingerprint: async (scope) => fingerprintFor(scope),
    },
  };

  const service = new FakeService(calls);
  (ports as { service: AgentLinkServiceLike }).service = service;
  const runtime = createAgentLinkRuntime(ports);
  return { runtime, service, ports, state, calls };
}

function entryOf(result: { entries: Array<{ app: LinkApp; scope: LinkScope | null; detail: string }> }, app: LinkApp) {
  const entry = result.entries.find((item) => item.app === app);
  if (!entry) throw new Error(`missing entry ${app}`);
  return entry;
}

function targetFor(app: LinkApp, workspace: string, deviceId = "local"): LinkTarget {
  return {
    ...scopeFor(app, workspace, deviceId),
    nativeId: `${app}:${workspace}:native`,
    title: `${workspace} 的目标`,
  };
}

describe("本机探测证据按实际源会话 canonical cwd 隔离", () => {
  it("未绑定 A/B 连续与交叉探测同一应用：各自 catalog 仅见本工作区 scope，targets 绝不错拿另一工作区目标", async () => {
    const h = createHarness();
    try {
      // A probes first: A sees its own scope; B (unbound, different cwd) must not inherit A's.
      const probeA = await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(probeA, "codex").scope).toEqual(scopeFor("codex", WS_A));
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));

      const bCatalogBefore = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" });
      expect(entryOf(bCatalogBefore, "codex").scope).toBeNull();
      const listBefore = h.calls.list.length;
      await expect(
        h.runtime.handle.targets({ sessionUid: "sess-b", deviceId: "local", app: "codex", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.calls.list).toHaveLength(listBefore);

      // B probes: B sees B; A must NOT flip to B's scope or B's targets.
      const probeB = await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      expect(entryOf(probeB, "codex").scope).toEqual(scopeFor("codex", WS_B));
      const aCatalog = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" });
      expect(entryOf(aCatalog, "codex").scope).toEqual(scopeFor("codex", WS_A));
      const bCatalog = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" });
      expect(entryOf(bCatalog, "codex").scope).toEqual(scopeFor("codex", WS_B));

      const aTargets = await h.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "codex", query: "周报",
      });
      expect(aTargets).toEqual({ targets: [targetFor("codex", WS_A)], complete: true });
      expect(h.calls.list.at(-1)).toEqual({ query: "周报", scope: scopeFor("codex", WS_A) });
      const bTargets = await h.runtime.handle.targets({
        sessionUid: "sess-b", deviceId: "local", app: "codex", query: "周报",
      });
      expect(bTargets).toEqual({ targets: [targetFor("codex", WS_B)], complete: true });

      // Cross direction B -> A: A re-probes; B must still see only B.
      const crossProbeA = await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(crossProbeA, "codex").scope).toEqual(scopeFor("codex", WS_A));
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_B));
      const bTargetsAfter = await h.runtime.handle.targets({
        sessionUid: "sess-b", deviceId: "local", app: "codex", query: "",
      });
      expect(bTargetsAfter).toEqual({ targets: [targetFor("codex", WS_B)], complete: true });
      expect(h.calls.list.at(-1)?.scope).toEqual(scopeFor("codex", WS_B));

      // A third workspace with no probe evidence gets nothing, never the latest A or B.
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-c" }), "codex").scope)
        .toBeNull();
      const listCount = h.calls.list.length;
      await expect(
        h.runtime.handle.targets({ sessionUid: "sess-c", deviceId: "local", app: "codex", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.calls.list).toHaveLength(listCount);
    } finally {
      await h.runtime.dispose();
    }
  });

  it("同工作区可用：共享工作区两个会话互通；canonical 别名/cwd 大小写归一到同一工作区；无会话探测按工作区匹配", async () => {
    const h = createHarness();
    try {
      // Probe through the alias-cwd session: verified scope carries the canonical workspace.
      await h.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-a2" });
      expect(h.calls.verify.at(-1)).toEqual({ app: "dsh", sessionUid: "sess-a2" });

      // Plain canonical-cwd session in the same workspace reuses that evidence.
      const catalogA = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" });
      expect(entryOf(catalogA, "dsh").scope).toEqual(scopeFor("dsh", WS_A));
      const targetsA = await h.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "dsh", query: "",
      });
      expect(targetsA.targets).toEqual([targetFor("dsh", WS_A)]);

      // A cwd spelled with different case still canonicalizes to WS_A and matches.
      h.state.sessions.set("sess-a", { sessionUid: "sess-a", cwd: WS_A.toLowerCase() });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "dsh").scope)
        .toEqual(scopeFor("dsh", WS_A));
    } finally {
      await h.runtime.dispose();
    }

    // Settings-page style probe without sessionUid records WS_A; sess-a matches, sess-b does not.
    const h2 = createHarness();
    try {
      await h2.runtime.handle.probe({ deviceId: "local", app: "zcode" });
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "zcode").scope)
        .toEqual(scopeFor("zcode", WS_A));
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" }), "zcode").scope)
        .toBeNull();
      const listed = await h2.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "zcode", query: "",
      });
      expect(listed.targets).toEqual([targetFor("zcode", WS_A)]);
      const listCount = h2.calls.list.length;
      await expect(
        h2.runtime.handle.targets({ sessionUid: "sess-b", deviceId: "local", app: "zcode", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h2.calls.list).toHaveLength(listCount);
    } finally {
      await h2.runtime.dispose();
    }
  });

  it("失败隔离：B 工作区探测失败不清除 A 的已验证证据且 B 的失败原因不污染 A；A 失败只清 A 证据", async () => {
    const h = createHarness();
    try {
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });

      // B's probe fails: A's evidence and targets stay intact.
      h.state.verifyFailures.set("codex|sess-b", { kind: "throw", message: "B 工作区应用不可用" });
      const failedB = await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      expect(entryOf(failedB, "codex").scope).toBeNull();
      expect(entryOf(failedB, "codex").detail).toContain("B 工作区应用不可用");

      const catalogA = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" });
      expect(entryOf(catalogA, "codex").scope).toEqual(scopeFor("codex", WS_A));
      expect(entryOf(catalogA, "codex").detail).not.toContain("B 工作区应用不可用");
      const targetsA = await h.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "codex", query: "",
      });
      expect(targetsA.targets).toEqual([targetFor("codex", WS_A)]);

      // B later succeeds; then A's re-probe fails and must only drop A's evidence.
      h.state.verifyFailures.delete("codex|sess-b");
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      h.state.verifyFailures.set("codex|sess-a", { kind: "throw", message: "A 工作区应用不可用" });
      const failedA = await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(failedA, "codex").scope).toBeNull();
      expect(entryOf(failedA, "codex").detail).toContain("A 工作区应用不可用");

      const catalogB = await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" });
      expect(entryOf(catalogB, "codex").scope).toEqual(scopeFor("codex", WS_B));
      expect(entryOf(catalogB, "codex").detail).not.toContain("A 工作区应用不可用");
      const targetsB = await h.runtime.handle.targets({
        sessionUid: "sess-b", deviceId: "local", app: "codex", query: "",
      });
      expect(targetsB.targets).toEqual([targetFor("codex", WS_B)]);

      const listCount = h.calls.list.length;
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      await expect(
        h.runtime.handle.targets({ sessionUid: "sess-a", deviceId: "local", app: "codex", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.calls.list).toHaveLength(listCount);
    } finally {
      await h.runtime.dispose();
    }
  });

  it("过期：超过 5 分钟窗口后旧证据不再用于 catalog/targets，且不跨工作区回退到其他新鲜证据", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    let now = 2_000_000;
    nowSpy.mockImplementation(() => now);
    const h = createHarness();
    try {
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      now += TTL_MS + 1;
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      const listCount = h.calls.list.length;
      await expect(
        h.runtime.handle.targets({ sessionUid: "sess-a", deviceId: "local", app: "codex", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.calls.list).toHaveLength(listCount);

      // Re-probe at the new time restores A only for its own workspace.
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));

      // A's evidence expires while B's is still fresh: A must not borrow B's fresh scope.
      now += 4 * 60_000;
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      now += 2 * 60_000;
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-b" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_B));
    } finally {
      nowSpy.mockRestore();
      await h.runtime.dispose();
    }
  });

  it("换域：源会话 cwd 从 A 切到 B/C 后只按新工作区匹配；显式跨工作区绑定优先且不越权展示别域 scope", async () => {
    const h = createHarness();
    try {
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));

      // Session cwd switches to C (no verified evidence): no fallback to old A evidence.
      h.state.sessions.set("sess-a", { sessionUid: "sess-a", cwd: WS_C });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      const listCount = h.calls.list.length;
      await expect(
        h.runtime.handle.targets({ sessionUid: "sess-a", deviceId: "local", app: "codex", query: "" }),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.calls.list).toHaveLength(listCount);
    } finally {
      await h.runtime.dispose();
    }

    // Explicit cross-workspace bind: sess-a (cwd WS_A) binds to WS_B; binding identity wins.
    const h2 = createHarness();
    const nowSpy = vi.spyOn(Date, "now");
    let now = 3_000_000;
    nowSpy.mockImplementation(() => now);
    try {
      await h2.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      const bound = await h2.runtime.handle.bind({
        sessionUid: "sess-a",
        expectedGeneration: null,
        deviceId: "local",
        app: "codex",
        profileId: profileFor("codex", WS_B),
        workspace: WS_B,
        nativeId: "native-b-1",
        title: "显式跨域目标",
        tier: "sidebar",
        mode: "command",
        model: "model-a",
        keepContext: true,
      });
      expect(bound.binding).toMatchObject({ workspace: WS_B, sessionUid: "sess-a", app: "codex" });

      // Even after A gets newer verified evidence, the bound session keeps its explicit B scope.
      await h2.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_B));
      const boundTargets = await h2.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "codex", query: "",
      });
      expect(boundTargets.targets).toEqual([targetFor("codex", WS_B)]);
      expect(h2.calls.list.at(-1)?.scope).toEqual(scopeFor("codex", WS_B));

      // B evidence expires while A evidence is fresh: bound catalog must not fall back to A scope;
      // targets still authorizes through the binding's own scope/pin.
      now += 4 * 60_000;
      await h2.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      now += 2 * 60_000;
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      const boundStill = await h2.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "codex", query: "",
      });
      expect(boundStill.targets).toEqual([targetFor("codex", WS_B)]);

      // Unbind returns to self: catalog now matches cwd WS_A evidence (still fresh).
      await h2.runtime.handle.unbind({ sessionUid: "sess-a", expectedGeneration: 1 });
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));
      const afterUnbind = await h2.runtime.handle.targets({
        sessionUid: "sess-a", deviceId: "local", app: "codex", query: "",
      });
      expect(afterUnbind.targets).toEqual([targetFor("codex", WS_A)]);
    } finally {
      nowSpy.mockRestore();
      await h2.runtime.dispose();
    }
  });

  it("保留无会话设置页能力与远端设备既有行为", async () => {
    const h = createHarness();
    try {
      // Settings page (no sessionUid): latest verified evidence across workspaces is shown.
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      expect(entryOf(await h.runtime.handle.catalog({ deviceId: "local" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_B));

      // Remote device with bridge: verified remote scope is reused regardless of local session cwd.
      h.state.remoteEnabled = true;
      const remoteProbe = await h.runtime.handle.probe({
        deviceId: "remote-1", app: "codex", sessionUid: "sess-a",
      });
      expect(entryOf(remoteProbe, "codex").scope).toEqual(scopeFor("codex", REMOTE_WS, "remote-1"));
      const remoteCatalog = await h.runtime.handle.catalog({
        deviceId: "remote-1", sessionUid: "sess-b",
      });
      expect(entryOf(remoteCatalog, "codex").scope).toEqual(scopeFor("codex", REMOTE_WS, "remote-1"));
      const remoteTargets = await h.runtime.handle.targets({
        sessionUid: "sess-b", deviceId: "remote-1", app: "codex", query: "",
      });
      expect(remoteTargets).toEqual({
        targets: [targetFor("codex", REMOTE_WS, "remote-1")],
        complete: true,
      });
    } finally {
      await h.runtime.dispose();
    }
  });

  it("同工作区换配置域：旧绑定在重新 probe 后展示同工作区新 profileId scope；跨工作区绑定目标证据过期仍为 null", async () => {
    const nowSpy = vi.spyOn(Date, "now");
    let now = 4_000_000;
    nowSpy.mockImplementation(() => now);
    const h = createHarness();
    let restarted: AgentLinkRuntime | null = null;
    try {
      // 旧配置域：A 工作区探测成功，并由 sess-a 显式绑定到旧 profileId 的目标。
      await h.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      const oldProfile = profileFor("codex", WS_A);
      const bound = await h.runtime.handle.bind({
        sessionUid: "sess-a",
        expectedGeneration: null,
        deviceId: "local",
        app: "codex",
        profileId: oldProfile,
        workspace: WS_A,
        nativeId: "native-a-old",
        title: "旧配置域目标",
        tier: "sidebar",
        mode: "command",
        model: "model-a",
        keepContext: true,
      });
      expect(bound.binding).toMatchObject({ workspace: WS_A, profileId: oldProfile, app: "codex" });

      // 等价 Boot 4 的新进程：验证缓存清空、旧绑定仍在；更换配置域后同工作区重新探测。
      restarted = createAgentLinkRuntime({ ...h.ports, service: h.service });
      h.state.profileSuffix.set(`codex|${WS_A}`, "v2");
      const newProfile = `${oldProfile}:v2`;
      const probed = await restarted.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(probed, "codex").scope).toEqual({
        app: "codex", deviceId: "local", profileId: newProfile, workspace: WS_A,
      });

      // 旧绑定 profileId 的 verified 状态缺失；绑定工作区与会话 canonical cwd 相同 → 展示新 scope。
      const catalog = await restarted.handle.catalog({ deviceId: "local", sessionUid: "sess-a" });
      const entry = entryOf(catalog, "codex");
      expect(entry.scope).toEqual({
        app: "codex", deviceId: "local", profileId: newProfile, workspace: WS_A,
      });
      expect(entry.scope?.profileId).not.toBe(oldProfile);

      // 同工作区新证据过期后仍回 null；重新 probe 才恢复新 scope。
      now += TTL_MS + 1;
      expect(entryOf(await restarted.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      await restarted.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      expect(entryOf(await restarted.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toEqual({ app: "codex", deviceId: "local", profileId: newProfile, workspace: WS_A });
    } finally {
      if (restarted !== null) await restarted.dispose();
      await h.runtime.dispose();
    }

    // 显式跨工作区绑定（sess-a cwd=WS_A 绑定 WS_B）：WS_B 目标证据过期而 WS_A 有新鲜证据时仍为 null。
    const h2 = createHarness();
    try {
      await h2.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-b" });
      const boundB = await h2.runtime.handle.bind({
        sessionUid: "sess-a",
        expectedGeneration: null,
        deviceId: "local",
        app: "codex",
        profileId: profileFor("codex", WS_B),
        workspace: WS_B,
        nativeId: "native-b-1",
        title: "显式跨域目标",
        tier: "sidebar",
        mode: "command",
        model: "model-a",
        keepContext: true,
      });
      expect(boundB.binding).toMatchObject({ workspace: WS_B, sessionUid: "sess-a", app: "codex" });

      now += 4 * 60_000;
      await h2.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-a" });
      now += 2 * 60_000;
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a" }), "codex").scope)
        .toBeNull();
      // 源会话工作区的证据仍新鲜且可被未绑定会话使用，但不会替显式跨域绑定补位。
      expect(entryOf(await h2.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-a2" }), "codex").scope)
        .toEqual(scopeFor("codex", WS_A));
    } finally {
      nowSpy.mockRestore();
      await h2.runtime.dispose();
    }
  });
});
