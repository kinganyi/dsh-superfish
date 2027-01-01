/**
 * Agent Link runtime tests: pure in-memory ports + real shared types, synthetic data only.
 * No host, no real app, no real account/session, no database and no external network.
 */
import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkEvidence,
  LinkMode,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import {
  COLD_IDENTITY_MISMATCH_CODE,
  createAgentLinkRuntime,
  type AgentLinkBindExistingCoreInput,
  type AgentLinkBindPendingCoreInput,
  type AgentLinkObserveResult,
  type AgentLinkRuntime,
  type AgentLinkRuntimePorts,
  type AgentLinkSendTurnInput,
  type AgentLinkSelections,
  type AgentLinkServiceLike,
  type LinkAppSelection,
  type LinkBindRequest,
  type LinkCatalogResponse,
  type LinkCreatedDriver,
  type LinkEntry,
  type LinkOtherAppEvidence,
  type LinkTierRecommendationLike,
} from "../src/host/agent-link-runtime.ts";
import { explainOtherAppWithoutService } from "../src/host/adapters/agent-link-acp.ts";

const APP_LIST: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TIER_LIST: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
const WORKSPACE = resolvePath(process.cwd(), "fixture-workspace");
const WORKSPACE_B = resolvePath(process.cwd(), "fixture-workspace-b");
const INACTIVE = new Set(["unbound", "cleared", "revoked"]);

/* ----------------------------------------------------------------------------------------- */
/* Pure fixture helpers                                                                      */
/* ----------------------------------------------------------------------------------------- */

function clone<T>(value: T): T {
  return structuredClone(value);
}
function codedError(code: string, message?: string): Error & { code: string } {
  return Object.assign(new Error(message ?? code), { code });
}
function capabilities(
  input: {
    tiers?: Partial<Record<LinkTier, LinkEvidence>>;
    create?: boolean;
    resume?: boolean;
    context?: boolean;
    observe?: boolean;
    models?: string[];
  } = {},
): LinkCapabilities {
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of TIER_LIST) tiers[tier] = input.tiers?.[tier] ?? "available";
  const cap: LinkCapabilities = {
    tiers,
    create: input.create ?? true,
    resume: input.resume ?? true,
    context: input.context ?? true,
    observe: input.observe ?? true,
  };
  if (input.models !== undefined) cap.models = [...input.models];
  return cap;
}
function defaultVerifiedCapabilities(): LinkCapabilities {
  return capabilities({
    tiers: { sidebar: "available", background: "available", task: "available", connector: "unsupported" },
    models: ["model-a", "model-b"],
  });
}
function defaultDriverCapabilities(): LinkCapabilities {
  return capabilities({ models: ["model-a", "model-b"] });
}
function profileFor(app: LinkApp, workspace: string, deviceId = "local"): string {
  return `profile:${app}:${deviceId}:${workspace}`;
}
function scopeFor(app: LinkApp, workspace = WORKSPACE, deviceId = "local"): LinkScope {
  return { app, deviceId, profileId: profileFor(app, workspace, deviceId), workspace };
}
function defaultFingerprint(scope: LinkScope): string {
  return `fp:${scope.app}:${scope.profileId}`;
}
function executableFor(app: LinkApp, folder = app): string {
  return resolvePath(process.cwd(), "fixture-apps", folder, `${app}.exe`);
}
function scopeKeyTest(scope: LinkScope): string {
  return JSON.stringify([scope.app, scope.deviceId, scope.profileId, scope.workspace]);
}
function entryOf(result: LinkCatalogResponse, app: LinkApp): LinkEntry {
  const entry = result.entries.find((item) => item.app === app);
  if (!entry) throw new Error(`missing entry ${app}`);
  return entry;
}
function bindRequest(app: LinkApp, overrides: Partial<LinkBindRequest> = {}): LinkBindRequest {
  const workspace = overrides.workspace ?? WORKSPACE;
  const deviceId = overrides.deviceId ?? "local";
  return {
    sessionUid: "sess-1",
    expectedGeneration: null,
    deviceId,
    app,
    profileId: profileFor(app, workspace, deviceId),
    workspace,
    nativeId: `native-${app}-1`,
    title: `${app} 会话`,
    tier: "sidebar",
    mode: "command",
    model: "model-a",
    keepContext: true,
    ...overrides,
  };
}

/* ----------------------------------------------------------------------------------------- */
/* Fake core service (mirrors tree agent-link 0a1b972 public behaviour)                      */
/* ----------------------------------------------------------------------------------------- */

type FakeBinding = LinkBinding & {
  createUnknown: boolean;
  verification?: null;
  lastVerifiedAt?: string;
  identityPin?: { fingerprint: string; generation: number; broken?: boolean };
};
type FakeObserveImpl = (sessionUid: string, expectedGeneration?: number | null) => AgentLinkObserveResult;

interface HarnessCalls {
  loadSelections: number;
  saveSelections: AgentLinkSelections[];
  discover: AgentLinkSelections[];
  validate: Array<{ app: LinkApp; input: { executable?: string; dataDir?: string } }>;
  verify: Array<{ app: LinkApp; selections: AgentLinkSelections; sessionUid?: string }>;
  listRemote: number;
  createDriver: Array<{ scope: LinkScope; hints: { expectedFingerprint?: string; signal?: AbortSignal } }>;
  readFingerprint: LinkScope[];
  getHostSession: string[];
  canonicalWorkspace: Array<[string, string | undefined]>;
  deriveProfileId: Array<{ app: LinkApp; params: { app: LinkApp; deviceId: string; workspace: string; sessionCwd?: string } }>;
  getAuthorizedNotes: string[];
  resolveSessionUid: string[];
  getBinding: string[];
  register: LinkScope[];
  unregister: LinkScope[];
  recommend: LinkCapabilities[];
  bindExisting: AgentLinkBindExistingCoreInput[];
  bindForNextTurn: AgentLinkBindPendingCoreInput[];
  unbind: Array<[string, number | null | undefined]>;
  clear: Array<[string, number | null | undefined]>;
  observe: Array<[string, number | null | undefined]>;
  sendTurn: AgentLinkSendTurnInput[];
  list: Array<{ query: string; scope: LinkScope }>;
  driverCreate: LinkScope[];
  close: LinkScope[];
}

class FakeAgentLinkService implements AgentLinkServiceLike {
  readonly bindings = new Map<string, FakeBinding>();
  readonly registered = new Map<string, LinkDriver>();
  sendImpl: ((input: AgentLinkSendTurnInput) => unknown) | null = null;
  observeImpl: FakeObserveImpl | null = null;
  clearImpl: ((sessionUid: string, expectedGeneration?: number | null) => boolean) | null = null;
  recommendImpl: ((capabilities: LinkCapabilities) => unknown) | null = null;

  constructor(
    private readonly calls: HarnessCalls,
    private readonly events: string[] = [],
  ) {}

  getBinding(sessionUid: string): FakeBinding | null {
    this.calls.getBinding.push(sessionUid);
    const binding = this.bindings.get(sessionUid);
    return binding ? clone(binding) : null;
  }

  private assertBindPrecondition(sessionUid: string, expectedGeneration: number | undefined): void {
    const existing = this.bindings.get(sessionUid) ?? null;
    if (expectedGeneration !== undefined) {
      if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw codedError("INVALID_INPUT", "expectedGeneration");
      if (existing === null) {
        if (expectedGeneration !== 0) throw codedError("STALE_BINDING");
      } else if (expectedGeneration === 0) {
        if (!INACTIVE.has(existing.status)) throw codedError("ALREADY_BOUND");
      } else if (existing.generation !== expectedGeneration) {
        throw codedError("STALE_BINDING");
      }
    }
    if (existing && !INACTIVE.has(existing.status)) throw codedError("ALREADY_BOUND");
  }

  async bindExisting(input: AgentLinkBindExistingCoreInput): Promise<LinkBinding> {
    this.calls.bindExisting.push(clone(input));
    this.assertBindPrecondition(input.sessionUid, input.expectedGeneration);
    const existing = this.bindings.get(input.sessionUid);
    const generation = existing ? existing.generation + 1 : 1;
    const binding: FakeBinding = {
      app: input.app,
      deviceId: input.deviceId,
      profileId: input.profileId,
      workspace: input.workspace,
      sessionUid: input.sessionUid,
      generation,
      title: `${input.app} 目标会话`,
      nativeId: input.nativeId,
      tier: input.tier,
      mode: input.mode,
      keepContext: input.keepContext ?? true,
      status: "ready",
      createUnknown: false,
      verification: null,
      lastVerifiedAt: "2026-12-28T00:00:00.000Z",
      ...(typeof input.identityFingerprint === "string" && input.identityFingerprint.length > 0
        ? { identityPin: { fingerprint: input.identityFingerprint, generation } }
        : {}),
      ...(input.model !== undefined && input.model !== null ? { model: input.model } : {}),
    };
    this.bindings.set(input.sessionUid, binding);
    return clone(binding) as LinkBinding;
  }

  bindForNextTurn(input: AgentLinkBindPendingCoreInput): LinkBinding {
    this.calls.bindForNextTurn.push(clone(input));
    this.assertBindPrecondition(input.sessionUid, input.expectedGeneration);
    const existing = this.bindings.get(input.sessionUid);
    const generation = existing ? existing.generation + 1 : 1;
    const binding: FakeBinding = {
      app: input.app,
      deviceId: input.deviceId,
      profileId: input.profileId,
      workspace: input.workspace,
      sessionUid: input.sessionUid,
      generation,
      title: input.title ?? "",
      nativeId: null,
      tier: input.tier,
      mode: input.mode,
      keepContext: input.keepContext ?? true,
      status: "pending",
      createUnknown: false,
      verification: null,
      ...(typeof input.identityFingerprint === "string" && input.identityFingerprint.length > 0
        ? { identityPin: { fingerprint: input.identityFingerprint, generation } }
        : {}),
      ...(input.model !== undefined && input.model !== null ? { model: input.model } : {}),
    };
    this.bindings.set(input.sessionUid, binding);
    return clone(binding) as LinkBinding;
  }

  private expectedGenCheck(sessionUid: string, expectedGeneration: number | null | undefined): void {
    if (expectedGeneration === undefined || expectedGeneration === null) return;
    const binding = this.bindings.get(sessionUid);
    if (binding && binding.generation !== expectedGeneration) throw codedError("STALE_BINDING");
  }

  unbind(sessionUid: string, expectedGeneration?: number | null): boolean {
    this.calls.unbind.push([sessionUid, expectedGeneration]);
    const binding = this.bindings.get(sessionUid);
    if (!binding) return false;
    this.expectedGenCheck(sessionUid, expectedGeneration);
    if (INACTIVE.has(binding.status)) return false;
    binding.generation += 1;
    binding.status = "unbound";
    binding.nativeId = null;
    binding.title = "";
    binding.keepContext = false;
    binding.createUnknown = false;
    delete binding.identityPin;
    return true;
  }

  clear(sessionUid: string, expectedGeneration?: number | null): boolean {
    this.calls.clear.push([sessionUid, expectedGeneration]);
    if (this.clearImpl) return this.clearImpl(sessionUid, expectedGeneration);
    const binding = this.bindings.get(sessionUid);
    if (!binding) return false;
    this.expectedGenCheck(sessionUid, expectedGeneration);
    binding.generation += 1;
    binding.keepContext = false;
    if (binding.identityPin) binding.identityPin.generation = binding.generation;
    return true;
  }

  getBindingIdentity(sessionUid: string): { fingerprint: string; generation: number; broken: boolean } | null {
    const binding = this.bindings.get(sessionUid);
    if (!binding || INACTIVE.has(binding.status) || !binding.identityPin) return null;
    return {
      fingerprint: binding.identityPin.fingerprint,
      generation: binding.identityPin.generation,
      broken: binding.identityPin.broken === true,
    };
  }

  quarantineIdentity(
    sessionUid: string,
    expectedGeneration: number,
    _reason = "IDENTITY_CHANGED",
    createUnknown = false,
  ): FakeBinding | null {
    const binding = this.bindings.get(sessionUid);
    if (!binding || INACTIVE.has(binding.status) || binding.generation !== expectedGeneration) return null;
    if (binding.identityPin) binding.identityPin.broken = true;
    binding.status = "mismatch";
    binding.keepContext = false;
    if (createUnknown) binding.createUnknown = true;
    return clone(binding);
  }

  async observe(sessionUid: string, expectedGeneration?: number | null): Promise<AgentLinkObserveResult> {
    this.calls.observe.push([sessionUid, expectedGeneration]);
    if (this.observeImpl) return this.observeImpl(sessionUid, expectedGeneration);
    const binding = this.bindings.get(sessionUid);
    if (!binding) return { status: "rejected", reason: "NOT_BOUND" };
    if (INACTIVE.has(binding.status)) return { status: "rejected", reason: binding.status === "cleared" ? "CLEARED" : binding.status === "revoked" ? "REVOKED" : "UNBOUND" };
    if (expectedGeneration !== undefined && expectedGeneration !== null && binding.generation !== expectedGeneration) {
      return { status: "rejected", reason: "STALE_BINDING" };
    }
    if (binding.createUnknown) return { status: "unknown", reason: "CREATE_UNKNOWN_PENDING" };
    return {
      status: "ok",
      turns: [
        { role: "user", text: "目标里的上一条输入", eventId: "evt-default-1" },
        { role: "assistant", text: "目标里的上一条回复", eventId: "evt-default-2" },
      ],
    };
  }

  async sendTurn(input: AgentLinkSendTurnInput): Promise<LinkResult> {
    this.calls.sendTurn.push({
      sessionUid: input.sessionUid,
      requestId: input.requestId,
      text: input.text,
      expectedGeneration: input.expectedGeneration,
      notes: [...(input.notes ?? [])],
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    if (this.sendImpl) return (await this.sendImpl(input)) as LinkResult;
    return {
      status: "completed",
      reply: "来自目标的回复",
      eventId: "evt-1",
      sessionUid: input.sessionUid,
      requestId: input.requestId,
      generation: input.expectedGeneration,
      target: null,
    };
  }

  registerDriver(driver: LinkDriver): void {
    const scope = driver.scope;
    this.calls.register.push(clone(scope));
    this.events.push(`register:${scope.app}`);
    const key = scopeKeyTest(scope);
    const existing = this.registered.get(key);
    if (existing !== undefined) {
      if (existing === driver) return;
      throw codedError("DRIVER_CONFLICT");
    }
    this.registered.set(key, driver);
  }

  unregisterDriver(scope: LinkScope): boolean {
    this.calls.unregister.push(clone(scope));
    this.events.push(`unregister:${scope.app}`);
    return this.registered.delete(scopeKeyTest(scope));
  }

  recommendTier(target: LinkCapabilities): LinkTierRecommendationLike | LinkTier | null {
    this.calls.recommend.push(clone(target));
    if (this.recommendImpl) return this.recommendImpl(target) as LinkTierRecommendationLike | LinkTier | null;
    for (const tier of TIER_LIST) {
      const evidence = target.tiers[tier];
      if (evidence === "available") return { tier, evidence, blockedBy: null, reason: "available" };
      if (evidence === "unsupported") continue;
      return { tier: null, evidence, blockedBy: tier, reason: "blocked" };
    }
    return { tier: null, evidence: "unsupported", blockedBy: null, reason: "none" };
  }
}

/* ----------------------------------------------------------------------------------------- */
/* Harness: in-memory ports only                                                             */
/* ----------------------------------------------------------------------------------------- */

interface DriverRecord {
  id: number;
  scope: LinkScope;
  driver: LinkDriver;
  closed: boolean;
}
type VerifySpec =
  | { kind: "null" }
  | { kind: "throw"; message: string }
  | {
      kind: "ok";
      scope?: LinkScope;
      capabilities?: LinkCapabilities;
      fingerprint?: string | null;
      omitFingerprint?: boolean;
      omitCapabilities?: boolean;
    };

interface HarnessState {
  selections: AgentLinkSelections;
  remoteDevices: Array<{ deviceId: string; label: string; online: boolean }>;
  directReady: boolean;
  commandReady: boolean;
  hostSessions: Map<string, { sessionUid?: string; cwd: string; ownerId?: string }>;
  hostSessionMap: Map<string, string>;
  authorizedNotes: string[];
  notesImpl: ((sessionUid: string) => readonly string[]) | null;
  metadata: LinkDiscovery[] | null;
  metadataImpl: ((selections: AgentLinkSelections) => LinkDiscovery[]) | null;
  verifyByApp: Partial<Record<LinkApp, VerifySpec | ((app: LinkApp, selections: AgentLinkSelections, sessionUid?: string) => unknown)>>;
  verifyImpl: ((app: LinkApp, selections: AgentLinkSelections, sessionUid?: string) => unknown) | null;
  validateImpl: ((app: LinkApp, input: { executable?: string; dataDir?: string }) => unknown) | null;
  canonicalImpl: ((workspace: string, sessionCwd?: string) => string | null) | null;
  deriveImpl: ((app: LinkApp, params: { app: LinkApp; deviceId: string; workspace: string; sessionCwd?: string }) => string) | null;
  fingerprintFn: (scope: LinkScope) => string | null;
  driverCapabilities: Partial<Record<LinkApp, LinkCapabilities>>;
  createDriverImpl: ((scope: LinkScope, hints: { expectedFingerprint?: string; signal?: AbortSignal }) => unknown) | null;
  driverScopeFactory: ((scope: LinkScope) => LinkScope) | null;
  listImpl: ((query: string, scope: LinkScope) => unknown) | null;
  closeImpl: ((scope: LinkScope) => void) | null;
  otherAppEvidenceImpl: ((app: LinkApp) => LinkOtherAppEvidence | null) | null;
  allowRemoteDriver: boolean;
  events: string[];
  drivers: DriverRecord[];
}

interface Harness {
  runtime: AgentLinkRuntime;
  service: FakeAgentLinkService;
  ports: AgentLinkRuntimePorts;
  state: HarnessState;
  calls: HarnessCalls;
}

function emptyCalls(): HarnessCalls {
  return {
    loadSelections: 0,
    saveSelections: [],
    discover: [],
    validate: [],
    verify: [],
    listRemote: 0,
    createDriver: [],
    readFingerprint: [],
    getHostSession: [],
    canonicalWorkspace: [],
    deriveProfileId: [],
    getAuthorizedNotes: [],
    resolveSessionUid: [],
    getBinding: [],
    register: [],
    unregister: [],
    recommend: [],
    bindExisting: [],
    bindForNextTurn: [],
    unbind: [],
    clear: [],
    observe: [],
    sendTurn: [],
    list: [],
    driverCreate: [],
    close: [],
  };
}

function createHarness(): Harness {
  const calls = emptyCalls();
  const state: HarnessState = {
    selections: {},
    remoteDevices: [{ deviceId: "remote-1", label: "办公室电脑", online: true }],
    directReady: true,
    commandReady: true,
    hostSessions: new Map([
      ["sess-1", { sessionUid: "sess-1", cwd: WORKSPACE, ownerId: "owner-1" }],
      ["sess-2", { sessionUid: "sess-2", cwd: WORKSPACE_B, ownerId: "owner-2" }],
    ]),
    hostSessionMap: new Map([
      ["host-1", "sess-1"],
      ["host-2", "sess-2"],
    ]),
    authorizedNotes: ["已授权备注一", "已授权备注二"],
    notesImpl: null,
    metadata: null,
    metadataImpl: null,
    verifyByApp: {},
    verifyImpl: null,
    validateImpl: null,
    canonicalImpl: null,
    deriveImpl: null,
    fingerprintFn: (scope) => defaultFingerprint(scope),
    driverCapabilities: {},
    createDriverImpl: null,
    driverScopeFactory: null,
    listImpl: null,
    closeImpl: null,
    otherAppEvidenceImpl: null,
    allowRemoteDriver: false,
    events: [],
    drivers: [],
  };

  let driverSeq = 0;
  function makeDriver(scope: LinkScope, caps: LinkCapabilities, driverScope: LinkScope = { ...scope }): LinkDriver {
    const id = ++driverSeq;
    const record: DriverRecord = { id, scope, driver: null as unknown as LinkDriver, closed: false };
    const driver: LinkDriver = {
      scope: driverScope,
      capabilities: caps,
      list: async (query: string) => {
        calls.list.push({ query, scope: { ...scope } });
        if (state.listImpl) return (await state.listImpl(query, scope)) as { targets: LinkTarget[]; complete: boolean };
        return {
          targets: [{ ...scope, nativeId: `${scope.app}-native-1`, title: `${scope.app} 会话`, secret: "hidden-driver-field" } as unknown as LinkTarget],
          complete: true,
        };
      },
      inspect: async (nativeId: string) => ({
        status: "ready" as const,
        target: { ...scope, nativeId, title: `${scope.app} 已核验会话` },
      }),
      create: async (input: { title: string; requestId: string; model?: string }) => {
        calls.driverCreate.push({ ...scope });
        return { ...scope, nativeId: `created-${input.requestId}`, title: input.title };
      },
      send: async () => ({ status: "completed" as const, reply: "驱动回复", eventId: "driver-evt" }),
      observe: async (): Promise<LinkTurn[]> => [],
      close: async () => {
        record.closed = true;
        calls.close.push({ ...scope });
        state.events.push(`close:${scope.app}`);
        state.closeImpl?.(scope);
      },
    };
    record.driver = driver;
    state.drivers.push(record);
    return driver;
  }

  const ports: AgentLinkRuntimePorts = {
    service: null as unknown as AgentLinkServiceLike, // replaced below
    discoverMetadata: (selections) => {
      calls.discover.push(clone(selections));
      if (state.metadataImpl) return state.metadataImpl(selections);
      if (state.metadata) return clone(state.metadata);
      return APP_LIST.map(
        (app) =>
          ({
            app,
            installed: true,
            executable: executableFor(app),
            dataDir: resolvePath(process.cwd(), "fixture-data", app),
            detail: `${app} 已发现`,
            secret: "hidden-discovery-field",
          }) as unknown as LinkDiscovery,
      );
    },
    verifyApp: (app, selections, sessionUid) => {
      calls.verify.push({ app, selections: clone(selections), ...(sessionUid !== undefined ? { sessionUid } : {}) });
      if (state.verifyImpl) return state.verifyImpl(app, selections, sessionUid) as LinkVerifiedAppResult;
      const spec = state.verifyByApp[app];
      if (typeof spec === "function") return spec(app, selections, sessionUid) as LinkVerifiedAppResult;
      if (spec?.kind === "null") return null;
      if (spec?.kind === "throw") throw codedError("VERIFY_FAILED", spec.message);
      if (spec?.kind === "ok") {
        const scope = spec.scope ? clone(spec.scope) : scopeFor(app);
        const out: Record<string, unknown> = { scope };
        if (!spec.omitCapabilities) out.capabilities = spec.capabilities ? clone(spec.capabilities) : defaultVerifiedCapabilities();
        if (!spec.omitFingerprint) {
          const fingerprint = spec.fingerprint !== undefined ? spec.fingerprint : state.fingerprintFn(scope);
          out.fingerprint = fingerprint ?? "";
        }
        return out as unknown as LinkVerifiedAppResult;
      }
      const scope = scopeFor(app);
      return { scope, capabilities: defaultVerifiedCapabilities(), fingerprint: state.fingerprintFn(scope) ?? "" };
    },
    loadSelections: () => {
      calls.loadSelections += 1;
      return clone(state.selections);
    },
    saveSelections: (next) => {
      calls.saveSelections.push(clone(next));
      state.selections = clone(next);
    },
    validateSelection: (app, input) => {
      calls.validate.push({ app, input: { ...input } });
      if (state.validateImpl) return state.validateImpl(app, input) as LinkAppSelection | null;
      const out: LinkAppSelection = {};
      if (input.executable !== undefined) out.installDir = dirname(input.executable);
      if (input.dataDir !== undefined) out.dataDir = input.dataDir;
      return out;
    },
    listRemoteDevices: () => {
      calls.listRemote += 1;
      return clone(state.remoteDevices);
    },
    isDirectReady: () => state.directReady,
    isCommandReady: () => state.commandReady,
    getHostSession: (sessionUid) => {
      calls.getHostSession.push(sessionUid);
      const host = state.hostSessions.get(sessionUid);
      return host ? clone(host) : null;
    },
    resolveSessionUid: (hostSessionId) => {
      calls.resolveSessionUid.push(hostSessionId);
      return state.hostSessionMap.get(hostSessionId) ?? null;
    },
    canonicalWorkspace: (workspace, sessionCwd) => {
      calls.canonicalWorkspace.push([workspace, sessionCwd]);
      if (state.canonicalImpl) return state.canonicalImpl(workspace, sessionCwd);
      if (workspace === "missing-workspace") return null;
      if (workspace === "alias-workspace") return WORKSPACE;
      if (isAbsolute(workspace)) return workspace;
      if (sessionCwd !== undefined && isAbsolute(sessionCwd)) return resolvePath(sessionCwd, workspace);
      return null;
    },
    deriveProfileId: (app, params) => {
      calls.deriveProfileId.push({ app, params: clone(params) });
      if (state.deriveImpl) return state.deriveImpl(app, params);
      return profileFor(app, params.workspace, params.deviceId);
    },
    getAuthorizedNotes: (sessionUid) => {
      calls.getAuthorizedNotes.push(sessionUid);
      if (state.notesImpl) return state.notesImpl(sessionUid);
      return [...state.authorizedNotes];
    },
    createDriver: async (scope, hints) => {
      calls.createDriver.push({ scope: clone(scope), hints: { ...hints } });
      if (state.createDriverImpl) return (await state.createDriverImpl(scope, hints)) as LinkCreatedDriver | null;
      if (scope.deviceId !== "local" && !state.allowRemoteDriver) return null;
      const fp = state.fingerprintFn(scope);
      if (fp === null) return null;
      if (hints.expectedFingerprint !== undefined && hints.expectedFingerprint !== fp) return null;
      const caps = state.driverCapabilities[scope.app] ? clone(state.driverCapabilities[scope.app] as LinkCapabilities) : defaultDriverCapabilities();
      const driverScope = state.driverScopeFactory ? state.driverScopeFactory(scope) : { ...scope };
      const driver = makeDriver(scope, caps, driverScope);
      state.events.push(`create:${scope.app}`);
      return { driver, expectedFingerprint: fp };
    },
    readFingerprint: (scope) => {
      calls.readFingerprint.push(clone(scope));
      return state.fingerprintFn(scope);
    },
    otherAppEvidence: (app) => (state.otherAppEvidenceImpl ? state.otherAppEvidenceImpl(app) : null),
  };

  const service = new FakeAgentLinkService(calls, state.events);
  (ports as { service: AgentLinkServiceLike }).service = service;
  const runtime = createAgentLinkRuntime(ports);
  return { runtime, service, ports, state, calls };
}

type LinkVerifiedAppResult = ReturnType<AgentLinkRuntimePorts["verifyApp"]> extends infer R ? Awaited<R> : never;

/* ----------------------------------------------------------------------------------------- */
/* Tests: catalog / probe                                                                    */
/* ----------------------------------------------------------------------------------------- */

describe("catalog 与 probe 的只读与核验语义", () => {
  it("GET catalog 零副作用：只读元数据与实时 ready，不核验、不建驱动、不写选择、不发送", async () => {
    const h = createHarness();
    const result = await h.runtime.handle.catalog({ deviceId: "local" });

    expect(result.entries.map((entry) => entry.app)).toEqual([...APP_LIST]);
    for (const entry of result.entries) {
      expect(entry.scope).toBeNull();
      expect(entry.capabilities.tiers).toEqual({
        sidebar: "unknown",
        background: "unknown",
        task: "unknown",
        connector: "unknown",
      });
      expect(entry.capabilities.create).toBe(false);
      expect(entry.capabilities.resume).toBe(false);
      expect(entry.capabilities.context).toBe(false);
      expect(entry.capabilities.observe).toBe(false);
      expect(entry.recommended).toBeNull();
      expect("secret" in entry).toBe(false);
    }
    expect(entryOf(result, "dsh").detail).toBe("dsh 已发现");
    expect(result.devices).toEqual([
      { deviceId: "local", label: "本机", online: true },
      { deviceId: "remote-1", label: "办公室电脑", online: true },
    ]);
    expect(result.directReady).toBe(true);
    expect(result.commandReady).toBe(true);

    expect(h.calls.discover).toHaveLength(1);
    expect(h.calls.discover[0]).toEqual({});
    expect(h.calls.verify).toHaveLength(0);
    expect(h.calls.createDriver).toHaveLength(0);
    expect(h.calls.register).toHaveLength(0);
    expect(h.calls.sendTurn).toHaveLength(0);
    expect(h.calls.bindExisting).toHaveLength(0);
    expect(h.calls.bindForNextTurn).toHaveLength(0);
    expect(h.calls.saveSelections).toHaveLength(0);
    expect(h.calls.getAuthorizedNotes).toHaveLength(0);
    expect(h.calls.recommend).toHaveLength(0);
    expect(h.calls.unregister).toHaveLength(0);
    expect(h.calls.list).toHaveLength(0);
    expect(h.calls.driverCreate).toHaveLength(0);
  });

  it("未核验能力不被升级；recommended 只能来自已验证且 available 的档位", async () => {
    const h = createHarness();
    h.state.verifyByApp.dsh = {
      kind: "ok",
      capabilities: capabilities({
        tiers: { sidebar: "setup", background: "unknown", task: "available", connector: "unknown" },
      }),
    };

    const probed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    const dsh = entryOf(probed, "dsh");
    expect(dsh.scope).toEqual(scopeFor("dsh"));
    expect(dsh.capabilities.tiers.sidebar).toBe("setup");
    expect(dsh.capabilities.tiers.background).toBe("unknown");
    // Core recommendation is blocked by the higher-tier setup evidence.
    expect(dsh.recommended).toBeNull();
    expect(entryOf(probed, "codex").recommended).toBeNull();
    expect(entryOf(probed, "codex").scope).toBeNull();

    // Even a service lying about the recommended tier must not surface an unavailable tier.
    h.service.recommendImpl = () => ({ tier: "sidebar", evidence: "setup", blockedBy: "sidebar", reason: "blocked" });
    const readAgain = await h.runtime.handle.catalog({ deviceId: "local" });
    expect(entryOf(readAgain, "dsh").recommended).toBeNull();

    // A verified available tier after an explicit unsupported higher tier is recommended.
    h.service.recommendImpl = null;
    h.state.verifyByApp.dsh = {
      kind: "ok",
      capabilities: capabilities({
        tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "unknown" },
      }),
    };
    const reprobed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(reprobed, "dsh").recommended).toBe("background");
    // Unverified apps still never get a recommendation.
    expect(entryOf(reprobed, "codex").recommended).toBeNull();
  });

  it("probe 省略 app 时逐一显式核验六款本机应用；失败项隔离、不缓存 scope 且保留真实原因", async () => {
    const h = createHarness();
    h.state.verifyByApp.codex = { kind: "null" };
    h.state.verifyByApp.chatgpt = { kind: "throw", message: "需要先登录 ChatGPT" };

    const result = await h.runtime.handle.probe({ deviceId: "local" });
    expect(h.calls.verify.map((call) => call.app)).toEqual([...APP_LIST]);
    expect(h.calls.createDriver).toHaveLength(0);

    const codex = entryOf(result, "codex");
    expect(codex.scope).toBeNull();
    expect(codex.capabilities.tiers.sidebar).toBe("unknown");
    expect(codex.recommended).toBeNull();
    expect(codex.detail).toContain("核验未通过");
    expect(codex.detail).toContain("codex 已发现");

    const chatgpt = entryOf(result, "chatgpt");
    expect(chatgpt.scope).toBeNull();
    expect(chatgpt.detail).toContain("需要先登录 ChatGPT");

    const dsh = entryOf(result, "dsh");
    expect(dsh.scope).toEqual(scopeFor("dsh"));
    expect(dsh.capabilities.tiers.sidebar).toBe("available");
    expect(dsh.recommended).toBe("sidebar");
    for (const app of ["antigravity", "workbuddy", "zcode"] as LinkApp[]) {
      expect(entryOf(result, app).scope).toEqual(scopeFor(app));
    }

    // A following GET reads the cache only: no new verify calls, failures stay unscoped.
    const verifyBefore = h.calls.verify.length;
    const catalog = await h.runtime.handle.catalog({ deviceId: "local" });
    expect(h.calls.verify).toHaveLength(verifyBefore);
    expect(entryOf(catalog, "codex").scope).toBeNull();
    expect(entryOf(catalog, "chatgpt").scope).toBeNull();
    expect(entryOf(catalog, "dsh").scope).toEqual(scopeFor("dsh"));
    expect(entryOf(catalog, "codex").detail).toContain("核验未通过");

    // A single-app probe verifies only that app.
    h.state.verifyByApp.codex = { kind: "ok" };
    h.state.verifyByApp.dsh = { kind: "throw", message: "dsh 进程不可用" };
    const single = await h.runtime.handle.probe({ deviceId: "local", app: "codex" });
    expect(h.calls.verify.slice(verifyBefore).map((call) => call.app)).toEqual(["codex"]);
    expect(entryOf(single, "codex").scope).toEqual(scopeFor("codex"));
    expect(entryOf(single, "dsh").scope).toEqual(scopeFor("dsh"));

    // A failed re-probe invalidates the prior scope and shows the real reason.
    const failed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(failed, "dsh").scope).toBeNull();
    expect(entryOf(failed, "dsh").detail).toContain("dsh 进程不可用");
    expect(entryOf(failed, "codex").scope).toEqual(scopeFor("codex"));
  });

  it("畸形核验结果（设备不符/缺指纹/缺能力）不缓存 scope", async () => {
    const h = createHarness();
    h.state.verifyByApp.dsh = { kind: "ok", scope: { ...scopeFor("dsh"), deviceId: "remote-1" } };
    h.state.verifyByApp.chatgpt = { kind: "ok", omitFingerprint: true };
    h.state.verifyByApp.codex = { kind: "ok", omitCapabilities: true };
    h.state.verifyByApp.antigravity = { kind: "ok", fingerprint: "   " };
    h.state.verifyByApp.workbuddy = { kind: "ok", capabilities: { tiers: {} } as unknown as LinkCapabilities };

    const result = await h.runtime.handle.probe({ deviceId: "local" });
    for (const app of ["dsh", "chatgpt", "codex", "antigravity", "workbuddy"] as LinkApp[]) {
      const entry = entryOf(result, app);
      expect(entry.scope).toBeNull();
      expect(entry.capabilities.tiers.sidebar).toBe("unknown");
      expect(entry.recommended).toBeNull();
      expect(entry.detail).toMatch(/核验/);
    }
    expect(entryOf(result, "zcode").scope).toEqual(scopeFor("zcode"));

    const catalog = await h.runtime.handle.catalog({ deviceId: "local" });
    expect(entryOf(catalog, "dsh").scope).toBeNull();
    expect(entryOf(catalog, "zcode").scope).toEqual(scopeFor("zcode"));
  });

  it("远端设备绝不回退本机：不读本机元数据、不核验、无 scope、ready 固定 false", async () => {
    const h = createHarness();
    await h.runtime.handle.probe({ deviceId: "local" });
    const discoverBefore = h.calls.discover.length;
    const verifyBefore = h.calls.verify.length;

    const remote = await h.runtime.handle.catalog({ deviceId: "remote-1" });
    expect(h.calls.discover).toHaveLength(discoverBefore);
    expect(h.calls.verify).toHaveLength(verifyBefore);
    expect(remote.directReady).toBe(false);
    expect(remote.commandReady).toBe(false);
    expect(remote.entries).toHaveLength(6);
    for (const entry of remote.entries) {
      expect(entry.scope).toBeNull();
      expect(entry.executable).toBeNull();
      expect(entry.dataDir).toBeNull();
      expect(entry.capabilities.tiers).toEqual({
        sidebar: "unknown",
        background: "unknown",
        task: "unknown",
        connector: "unknown",
      });
      expect(entry.recommended).toBeNull();
      expect(entry.detail).toContain("未接通跨设备驱动");
    }

    // Probe on a remote device performs no verification either.
    const probed = await h.runtime.handle.probe({ deviceId: "remote-1", sessionUid: "sess-1" });
    expect(h.calls.verify).toHaveLength(verifyBefore);
    expect(probed.entries.every((entry) => entry.scope === null)).toBe(true);

    // Unknown device / remote correction are explicit failures.
    await expect(h.runtime.handle.catalog({ deviceId: "nope" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(h.runtime.handle.probe({ deviceId: "nope" })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      h.runtime.handle.probe({ deviceId: "remote-1", app: "codex", executable: executableFor("codex") }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(h.calls.validate).toHaveLength(0);

    // Binding a remote device must not reuse a local scope or local driver.
    const createBefore = h.calls.createDriver.length;
    await expect(
      h.runtime.handle.bind(bindRequest("codex", { deviceId: "remote-1", workspace: WORKSPACE })),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(h.calls.createDriver).toHaveLength(createBefore + 1);
    expect(h.calls.createDriver.at(-1)?.scope.deviceId).toBe("remote-1");
    expect(h.calls.bindExisting).toHaveLength(0);
    expect(h.calls.bindForNextTurn).toHaveLength(0);
    expect(h.calls.register).toHaveLength(0);
  });

  it("probe 校正 executable/dataDir：先校验成目录、与旧选择合并保存、再核验；无效输入不落盘", async () => {
    const h = createHarness();
    h.state.selections = { codex: { installDir: "/old/install", dataDir: "/old/data" } };
    const exe = executableFor("codex");
    const dataDir = resolvePath(process.cwd(), "fixture-data", "codex");

    const result = await h.runtime.handle.probe({ deviceId: "local", app: "codex", executable: exe, dataDir });
    expect(h.calls.validate).toEqual([{ app: "codex", input: { executable: exe, dataDir } }]);
    expect(h.calls.saveSelections).toHaveLength(1);
    const saved = h.calls.saveSelections[0];
    expect(saved.codex).toEqual({ installDir: dirname(exe), dataDir });
    expect(h.calls.discover.at(-1)).toEqual(saved);
    expect(h.calls.verify.at(-1)).toMatchObject({ app: "codex", selections: saved });
    expect(entryOf(result, "codex").scope).toEqual(scopeFor("codex"));

    // executable-only correction keeps the previously stored dataDir.
    const exe2 = resolvePath(process.cwd(), "fixture-apps", "codex-new", "Codex.exe");
    await h.runtime.handle.probe({ deviceId: "local", app: "codex", executable: exe2 });
    expect(h.calls.saveSelections[1].codex).toEqual({ installDir: dirname(exe2), dataDir });

    // No correction → validate/save are not touched.
    await h.runtime.handle.probe({ deviceId: "local", app: "codex" });
    expect(h.calls.validate).toHaveLength(2);
    expect(h.calls.saveSelections).toHaveLength(2);

    // Correction requires an explicit app; paths must be absolute and executable must be .exe.
    await expect(h.runtime.handle.probe({ deviceId: "local", executable: exe })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      h.runtime.handle.probe({ deviceId: "local", app: "codex", executable: "relative\\Codex.exe" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      h.runtime.handle.probe({ deviceId: "local", app: "codex", executable: resolvePath(process.cwd(), "Codex.cmd") }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      h.runtime.handle.probe({ deviceId: "local", app: "codex", dataDir: "relative-data" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // A refusing validator rejects the probe without saving or verifying.
    h.state.validateImpl = () => null;
    const verifyCount = h.calls.verify.length;
    const saveCount = h.calls.saveSelections.length;
    await expect(
      h.runtime.handle.probe({ deviceId: "local", app: "codex", executable: exe }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(h.calls.saveSelections).toHaveLength(saveCount);
    expect(h.calls.verify).toHaveLength(verifyCount);
  });

  it("O2：位置校正只在核验通过后保存；核验失败/联网错误不写坏位置并保留原选择", async () => {
    const h = createHarness();
    h.state.selections = { zcode: { installDir: "/旧目录/zcode" } };
    const original = clone(h.state.selections);
    const fakeExe = executableFor("zcode");
    h.state.verifyByApp.zcode = { kind: "null" };

    const failed = await h.runtime.handle.probe({ deviceId: "local", app: "zcode", executable: fakeExe });
    expect(h.calls.validate).toHaveLength(1);
    // verifyApp still sees the merged in-memory candidate; only persistence waits for success.
    expect(h.calls.verify.at(-1)?.selections.zcode).toEqual({ installDir: dirname(fakeExe) });
    expect(h.calls.saveSelections).toHaveLength(0);
    expect(h.state.selections).toEqual(original);
    expect(entryOf(failed, "zcode").scope).toBeNull();
    expect(entryOf(failed, "zcode").detail).toContain("核验未通过");

    // A throwing verify is also a failure: nothing is saved.
    h.state.verifyByApp.zcode = { kind: "throw", message: "ACP 启动入口文件不存在" };
    const dataDir = resolvePath(process.cwd(), "fixture-data", "zcode");
    const thrown = await h.runtime.handle.probe({ deviceId: "local", app: "zcode", dataDir });
    expect(h.calls.saveSelections).toHaveLength(0);
    expect(h.state.selections).toEqual(original);
    expect(entryOf(thrown, "zcode").detail).toContain("ACP 启动入口文件不存在");

    // Successful verification persists exactly once, and later catalogs read the new choice.
    h.state.verifyByApp.zcode = { kind: "ok" };
    const ok = await h.runtime.handle.probe({ deviceId: "local", app: "zcode", executable: fakeExe });
    expect(h.calls.saveSelections).toHaveLength(1);
    expect(h.state.selections.zcode).toEqual({ installDir: dirname(fakeExe) });
    expect(entryOf(ok, "zcode").scope).toEqual(scopeFor("zcode"));
  });

  it("三家 ACP 未核验时展示保守分档与原因；认证失败标 auth，证据源不得假报可用", async () => {
    const h = createHarness();
    h.state.otherAppEvidenceImpl = (app) =>
      app === "antigravity" || app === "workbuddy" || app === "zcode"
        ? explainOtherAppWithoutService(app)
        : null;

    // Before any probe: conservative baseline evidence, scope=null, no action flags.
    const catalog = await h.runtime.handle.catalog({ deviceId: "local" });
    const ag = entryOf(catalog, "antigravity");
    expect(ag.scope).toBeNull();
    expect(ag.capabilities.tiers).toEqual({
      sidebar: "unsupported", background: "auth", task: "unknown", connector: "setup",
    });
    expect(ag.capabilities).toMatchObject({ create: false, resume: false, context: false, observe: false });
    expect(ag.detail).toContain("antigravity 已发现");
    expect(ag.detail).toContain("Authentication required");
    expect(ag.detail).toContain("需认证");
    const wb = entryOf(catalog, "workbuddy");
    expect(wb.scope).toBeNull();
    expect(wb.capabilities.tiers).toEqual({
      sidebar: "unknown", background: "unknown", task: "setup", connector: "setup",
    });
    expect(wb.capabilities.create).toBe(false);
    const zc = entryOf(catalog, "zcode");
    expect(zc.scope).toBeNull();
    expect(zc.capabilities.tiers.background).toBe("unsupported");
    // Non-ACP apps never receive ACP evidence.
    expect(entryOf(catalog, "codex").capabilities.tiers.background).toBe("unknown");

    // Explicit probe fails with an authentication challenge: scope stays null, auth shown.
    h.state.verifyByApp.antigravity = {
      kind: "throw",
      message: "ACP 核验未通过：服务端要求认证（Authentication required，-32000）",
    };
    const authEntry = entryOf(await h.runtime.handle.probe({ deviceId: "local", app: "antigravity" }), "antigravity");
    expect(authEntry.scope).toBeNull();
    expect(authEntry.capabilities.tiers.background).toBe("auth");
    expect(authEntry.capabilities.create).toBe(false);
    expect(authEntry.capabilities.observe).toBe(false);
    expect(authEntry.detail).toContain("认证");

    // WorkBuddy's baseline background is unknown; an auth failure promotes it to auth.
    h.state.verifyByApp.workbuddy = { kind: "throw", message: "Authentication required" };
    const wbAuth = entryOf(await h.runtime.handle.probe({ deviceId: "local", app: "workbuddy" }), "workbuddy");
    expect(wbAuth.scope).toBeNull();
    expect(wbAuth.capabilities.tiers.background).toBe("auth");
    expect(wbAuth.capabilities.create).toBe(false);

    // A missing ACP launch entry is reported as setup, never available.
    h.state.verifyByApp.zcode = { kind: "throw", message: "未找到已验证的 ACP 启动入口" };
    const zcEntry = entryOf(await h.runtime.handle.probe({ deviceId: "local", app: "zcode" }), "zcode");
    expect(zcEntry.scope).toBeNull();
    expect(zcEntry.capabilities.tiers.background).toBe("setup");
    expect(zcEntry.detail).toContain("未找到已验证的 ACP 启动入口");

    // A malicious/broken evidence source can never upgrade an unverified entry to available.
    const h2 = createHarness();
    h2.state.otherAppEvidenceImpl = () => ({
      capabilities: {
        tiers: { sidebar: "available", background: "available", task: "unknown", connector: "unknown" },
        create: true, resume: true, context: true, observe: true,
      },
      reasons: { background: "不应采纳" },
    });
    const hostile = entryOf(await h2.runtime.handle.catalog({ deviceId: "local" }), "antigravity");
    expect(hostile.scope).toBeNull();
    expect(hostile.capabilities.tiers.sidebar).toBe("unknown");
    expect(hostile.capabilities.tiers.background).toBe("unknown");
    expect(hostile.capabilities).toMatchObject({ create: false, resume: false, context: false, observe: false });
  });
});

describe("同步解析与末次同步读取：就地消费异步拒绝，不等待不复用", () => {
  function trackUnhandled(): { count: () => number; dispose: () => void } {
    let seen = 0;
    const listener = (): void => {
      seen += 1;
    };
    process.on("unhandledRejection", listener);
    return {
      count: () => seen,
      dispose: () => {
        process.off("unhandledRejection", listener);
      },
    };
  }

  it("resolveSendBinding：映射/绑定 thenable 拒绝或兑现均为 unavailable，零未处理异常；确定无映射/非活动仍为 null", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const tracker = trackUnhandled();
    const originalResolve = h.ports.resolveSessionUid;
    const originalGetBinding = h.service.getBinding.bind(h.service);
    try {
      h.ports.resolveSessionUid = (() => Promise.reject(codedError("MAP_DOWN", "映射拒绝"))) as typeof h.ports.resolveSessionUid;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.ports.resolveSessionUid = (() => Promise.resolve("sess-1")) as typeof h.ports.resolveSessionUid;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.ports.resolveSessionUid = originalResolve;
      h.service.getBinding = (() => Promise.reject(codedError("BIND_DOWN", "绑定拒绝"))) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.service.getBinding = (() => Promise.resolve(originalGetBinding("sess-1"))) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.service.getBinding = originalGetBinding;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tracker.count()).toBe(0);
      expect(h.runtime.resolveSendBinding("host-unknown")).toBeNull();
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    } finally {
      h.ports.resolveSessionUid = originalResolve;
      h.service.getBinding = originalGetBinding;
      tracker.dispose();
      await h.runtime.dispose();
    }
  });

  it("resolveSendBinding：generation=0、会话不符为 unavailable；合法非活动/self 为 null；不误伤首次绑定占位 0", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const binding = h.service.bindings.get("sess-1")!;
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });

    binding.generation = 0;
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
    binding.generation = 1;

    for (const status of ["unbound", "cleared", "revoked"] as const) {
      binding.status = status;
      expect(h.runtime.resolveSendBinding("host-1"), status).toBeNull();
    }
    binding.status = "ready";
    binding.mode = "self";
    expect(h.runtime.resolveSendBinding("host-1")).toBeNull();
    binding.mode = "command";
    binding.sessionUid = "other-session";
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
    binding.sessionUid = "sess-1";

    // Legitimate first-bind placeholder expectedGeneration=0 remains valid at the core boundary.
    const pending = createHarness();
    await pending.runtime.handle.bind(bindRequest("dsh", {
      tier: "sidebar", model: "model-a", mode: "command", nativeId: null,
    }));
    expect(pending.service.bindings.get("sess-1")?.generation).toBe(1);
    expect(pending.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    await pending.runtime.dispose();
  });

  it("正常可等待的 getBinding 路径仍等待；末次同步绑定读取遇 thenable 拒绝时拒发且零未处理异常", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const originalGetBinding = h.service.getBinding.bind(h.service);
    const tracker = trackUnhandled();
    try {
      // Awaitable paths keep awaiting the async adapter normally.
      h.service.getBinding = (async (sessionUid: string) => originalGetBinding(sessionUid)) as unknown as typeof h.service.getBinding;
      expect(await h.runtime.handle.binding({ sessionUid: "sess-1" })).toMatchObject({
        binding: { sessionUid: "sess-1", generation: 1 },
      });
      expect(await h.runtime.forwardSummary("sess-1")).toMatchObject({
        app: "dsh", mode: "command", generation: 1, deviceId: "local",
      });
      h.service.getBinding = originalGetBinding;

      // The final synchronous fence cannot await; an unexpected rejection is consumed locally
      // and the send is refused without reusing the previously read value or sending.
      let calls = 0;
      h.service.getBinding = (function (this: unknown, sessionUid: string) {
        calls += 1;
        if (calls === 4) return Promise.reject(codedError("SYNC_BIND_DOWN", "末次同步绑定读取拒绝"));
        return originalGetBinding(sessionUid);
      }) as unknown as typeof h.service.getBinding;
      const sendsBefore = h.calls.sendTurn.length;
      const result = await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "sync-binding-reject", text: "不得发送",
      });
      expect(result).toEqual({ status: "rejected", reason: "binding_lookup_failed" });
      expect(calls).toBe(4);
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tracker.count()).toBe(0);
    } finally {
      h.service.getBinding = originalGetBinding;
      tracker.dispose();
      await h.runtime.dispose();
    }
  });

  it("末次同步身份读取遇 thenable 拒绝时拒发，不等待不复用旧 pin，零未处理异常", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const originalGetBindingIdentity = h.service.getBindingIdentity.bind(h.service);
    const tracker = trackUnhandled();
    try {
      let calls = 0;
      h.service.getBindingIdentity = (function (this: unknown, sessionUid: string) {
        calls += 1;
        if (calls === 4) return Promise.reject(codedError("SYNC_PIN_DOWN", "末次同步身份读取拒绝")) as never;
        return originalGetBindingIdentity(sessionUid);
      }) as unknown as typeof h.service.getBindingIdentity;
      const sendsBefore = h.calls.sendTurn.length;
      const result = await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "sync-pin-reject", text: "不得发送",
      });
      expect(result).toEqual({ status: "rejected", reason: "identity_unverified" });
      expect(calls).toBe(4);
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(tracker.count()).toBe(0);
    } finally {
      h.service.getBindingIdentity = originalGetBindingIdentity;
      tracker.dispose();
      await h.runtime.dispose();
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: bind                                                                               */
/* ----------------------------------------------------------------------------------------- */

describe("bind 前置复核与核心调用", () => {
  it("伪造 profileId 直接拒绝；工作区先规范化再派生；缺失会话/不可用目录/未就绪模式均前置拒绝", async () => {
    const h = createHarness();
    const forged = bindRequest("dsh", { profileId: "forged-profile" });
    await expect(h.runtime.handle.bind(forged)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(h.calls.createDriver).toHaveLength(0);
    expect(h.calls.bindExisting).toHaveLength(0);
    expect(h.calls.bindForNextTurn).toHaveLength(0);

    // Workspace alias is canonicalized first; deriveProfileId receives the canonical path.
    const alias = bindRequest("dsh", { workspace: "alias-workspace", profileId: profileFor("dsh", WORKSPACE) });
    const bound = await h.runtime.handle.bind(alias, { actor: "owner-1", traceId: "t-1" });
    expect(bound.binding?.generation).toBe(1);
    expect(bound.binding?.workspace).toBe(WORKSPACE);
    const deriveCall = h.calls.deriveProfileId.at(-1);
    expect(deriveCall?.params).toMatchObject({ app: "dsh", deviceId: "local", workspace: WORKSPACE });

    // Missing source session.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { sessionUid: "sess-none" })),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    // Uncanonicalizable workspace.
    await expect(
      h.runtime.handle.bind(
        bindRequest("dsh", { workspace: "missing-workspace", profileId: profileFor("dsh", "missing-workspace") }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // Mode readiness is read live from ports; failing readiness never creates a driver.
    const createBefore = h.calls.createDriver.length;
    h.state.directReady = false;
    await expect(
      h.runtime.handle.bind(
        bindRequest("dsh", {
          sessionUid: "sess-2",
          workspace: WORKSPACE_B,
          profileId: profileFor("dsh", WORKSPACE_B),
          mode: "direct",
        }),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.calls.createDriver).toHaveLength(createBefore);

    h.state.commandReady = false;
    await expect(
      h.runtime.handle.bind(
        bindRequest("codex", {
          sessionUid: "sess-2",
          workspace: WORKSPACE_B,
          profileId: profileFor("codex", WORKSPACE_B),
          mode: "command",
        }),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.calls.createDriver).toHaveLength(createBefore);

    // Attribution is opaque audit context (CallAttributionOptions), never an ownership gate here.
    h.state.commandReady = true;
    const second = await h.runtime.handle.bind(
      bindRequest("codex", {
        sessionUid: "sess-2",
        workspace: WORKSPACE_B,
        profileId: profileFor("codex", WORKSPACE_B),
        mode: "command",
      }),
      { actor: "another-actor", ownerId: "not-the-session-owner" },
    );
    expect(second.binding?.sessionUid).toBe("sess-2");
  });

  it("tier/model 能力校验；nativeId 分支与 expectedGeneration 0；返回仅共享 LinkBinding 字段", async () => {
    const h = createHarness();
    h.state.driverCapabilities.dsh = capabilities({
      tiers: { sidebar: "available", background: "available", task: "unknown", connector: "unsupported" },
      models: ["model-a"],
    });

    // Unknown tier capability is refused before touching core.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { tier: "task", model: "model-a" })),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(h.calls.bindExisting).toHaveLength(0);
    expect(h.calls.bindForNextTurn).toHaveLength(0);

    // Model outside the driver-declared list is refused.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-x" })),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(h.calls.bindExisting).toHaveLength(0);

    // Empty nativeId is invalid input.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { nativeId: "", tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // nativeId null → bindForNextTurn; expectedGeneration null → 0; title goes to the pending input.
    const created = await h.runtime.handle.bind(
      bindRequest("dsh", { nativeId: null, expectedGeneration: null, tier: "sidebar", model: "model-a", mode: "command" }),
    );
    expect(h.calls.bindForNextTurn).toHaveLength(1);
    expect(h.calls.bindExisting).toHaveLength(0);
    const pendingInput = h.calls.bindForNextTurn[0] as unknown as Record<string, unknown>;
    expect(pendingInput).toMatchObject({
      sessionUid: "sess-1",
      app: "dsh",
      deviceId: "local",
      profileId: profileFor("dsh", WORKSPACE),
      workspace: WORKSPACE,
      tier: "sidebar",
      mode: "command",
      expectedGeneration: 0,
      model: "model-a",
      keepContext: true,
      title: "dsh 会话",
    });
    expect(pendingInput).not.toHaveProperty("nativeId");
    expect(created.binding).toMatchObject({ nativeId: null, status: "pending", generation: 1, mode: "command", model: "model-a" });
    // Core's extra fields never leak through the response.
    expect(created.binding).not.toHaveProperty("createUnknown");
    expect(created.binding).not.toHaveProperty("verification");
    expect(created.binding).not.toHaveProperty("lastVerifiedAt");

    // Unbind → {binding:null}; the core tombstone stays in storage with a bumped generation.
    const unbound = await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(unbound.binding).toBeNull();
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", 1]);
    expect(h.service.bindings.get("sess-1")?.status).toBe("unbound");
    expect(h.service.bindings.get("sess-1")?.generation).toBe(2);

    // nativeId non-null → bindExisting; expectedGeneration null → 0; new generation continues from the tombstone.
    const rebound = await h.runtime.handle.bind(
      bindRequest("dsh", { nativeId: "native-9", expectedGeneration: null, tier: "sidebar", model: "model-a" }),
    );
    expect(h.calls.bindExisting).toHaveLength(1);
    const existingInput = h.calls.bindExisting[0] as unknown as Record<string, unknown>;
    expect(existingInput.nativeId).toBe("native-9");
    expect(existingInput.expectedGeneration).toBe(0);
    expect(existingInput).not.toHaveProperty("title");
    expect(rebound.binding).toMatchObject({ nativeId: "native-9", status: "ready", generation: 3 });
    expect(rebound.binding).not.toHaveProperty("verification");

    // While an active binding exists: 0 → ALREADY_BOUND, stale generation → STALE_BINDING.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { nativeId: "native-10", expectedGeneration: null, tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "ALREADY_BOUND" });
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { nativeId: "native-11", expectedGeneration: 1, tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "STALE_BINDING" });
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: unbind / clear / binding / self / forward                                          */
/* ----------------------------------------------------------------------------------------- */

describe("解绑、清除、binding 可见性与 self 语义", () => {
  it("clear 保留非 null 有效绑定（代次+1、keepContext=false、nativeId 保留）；unbind/self 返回 null", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));

    // clear: core returns boolean; runtime reads the fresh binding and returns an object.
    const cleared = await h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(h.calls.clear.at(-1)).toEqual(["sess-1", 1]);
    expect(cleared.binding).not.toBeNull();
    expect(cleared.binding).toMatchObject({
      generation: 2,
      keepContext: false,
      nativeId: "native-dsh-1",
      status: "ready",
      app: "dsh",
      sessionUid: "sess-1",
    });
    expect(cleared.binding).not.toHaveProperty("createUnknown");

    // binding() shows the same binding; forwardSummary carries the new generation.
    expect((await h.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toEqual(cleared.binding);
    expect(await h.runtime.forwardSummary("sess-1")).toEqual({
      app: "dsh",
      mode: "command",
      generation: 2,
      title: "dsh 目标会话",
      deviceId: "local",
    });

    // Stale clear generation propagates the core code.
    await expect(
      h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 1 }),
    ).rejects.toMatchObject({ code: "STALE_BINDING" });

    // unbind → {binding:null}; tombstone exists in storage; binding() and forwardSummary treat it as none.
    const unbound = await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 2 });
    expect(unbound.binding).toBeNull();
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", 2]);
    expect(h.service.bindings.get("sess-1")?.status).toBe("unbound");
    expect((await h.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
    expect(await h.runtime.forwardSummary("sess-1")).toBeNull();

    // Rebind codex (expectedGeneration 0). mode=self now follows the same null→0 CAS rule
    // as bind: null means "no active binding" and must never detach a live generation.
    await h.runtime.handle.bind(bindRequest("codex", { tier: "sidebar", model: "model-a" }));
    const liveGeneration = h.service.bindings.get("sess-1")?.generation;
    expect(liveGeneration).toBeGreaterThan(0);
    await expect(
      h.runtime.handle.bind({
        ...bindRequest("codex", { tier: "sidebar", model: "model-a" }),
        mode: "self",
        expectedGeneration: null,
      }),
    ).rejects.toMatchObject({ code: "STALE_BINDING" });
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", 0]);
    expect(h.service.bindings.get("sess-1")?.status).toBe("ready");
    expect(h.service.bindings.get("sess-1")?.generation).toBe(liveGeneration);
    const self = await h.runtime.handle.bind({
      ...bindRequest("codex", { tier: "sidebar", model: "model-a" }),
      mode: "self",
      expectedGeneration: liveGeneration,
    });
    expect(self.binding).toBeNull();
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", liveGeneration]);

    // clear that leaves no active binding is an error, not a silent null.
    h.service.clearImpl = (sessionUid) => {
      const binding = h.service.bindings.get(sessionUid);
      if (binding) binding.status = "unbound";
      return true;
    };
    await expect(
      h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 5 }),
    ).rejects.toMatchObject({ code: "UNKNOWN" });
  });

  it("O4：mode=self 且 expectedGeneration=null 按 0 走 CAS，活跃绑定不被解绑；正确代次才返回 null", async () => {
    const h = createHarness();
    const created = await h.runtime.handle.bind(
      bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command", expectedGeneration: null }),
    );
    expect(created.binding).toMatchObject({ generation: 1, status: "ready", mode: "command" });

    await expect(
      h.runtime.handle.bind({
        ...bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }),
        mode: "self",
        expectedGeneration: null,
      }),
    ).rejects.toMatchObject({ code: "STALE_BINDING" });
    // Core received 0 (the documented "no active binding" expectation), never null.
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", 0]);
    const still = await h.runtime.handle.binding({ sessionUid: "sess-1" });
    expect(still.binding).toMatchObject({ generation: 1, status: "ready", nativeId: "native-dsh-1" });
    expect(h.service.bindings.get("sess-1")?.status).toBe("ready");
    expect(h.service.bindings.get("sess-1")?.generation).toBe(1);

    const self = await h.runtime.handle.bind({
      ...bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }),
      mode: "self",
      expectedGeneration: 1,
    });
    expect(self.binding).toBeNull();
    expect(h.calls.unbind.at(-1)).toEqual(["sess-1", 1]);
    expect((await h.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: observe                                                                            */
/* ----------------------------------------------------------------------------------------- */

describe("observe 回流语义", () => {
  it("ok 取 turns（缺省 []）；unsupported/unauthorized/rejected/unknown 抛带 code 错误，不返回空 turns", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const observe = (generation: number | null = 1) =>
      h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: generation });

    h.service.observeImpl = () => ({
      status: "ok",
      turns: [{ role: "assistant", text: "回流正文", eventId: "ev-1", secret: "hidden-turn" } as unknown as LinkTurn],
    });
    const ok = await observe(1);
    expect(h.calls.observe.at(-1)).toEqual(["sess-1", 1]);
    expect(ok.turns).toEqual([{ role: "assistant", text: "回流正文", eventId: "ev-1" }]);

    // Core may omit turns for ok → empty list, still a real ok observation.
    h.service.observeImpl = () => ({ status: "ok" });
    expect((await observe(1)).turns).toEqual([]);

    h.service.observeImpl = () => ({ status: "unsupported", reason: "OBSERVE_UNSUPPORTED" });
    await expect(observe()).rejects.toMatchObject({ code: "UNSUPPORTED", message: "OBSERVE_UNSUPPORTED" });
    h.service.observeImpl = () => ({ status: "unauthorized", reason: "UNAUTHORIZED" });
    await expect(observe()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    h.service.observeImpl = () => ({ status: "rejected", reason: "STALE_BINDING" });
    await expect(observe()).rejects.toMatchObject({ code: "UNKNOWN", message: "STALE_BINDING" });
    h.service.observeImpl = () => ({ status: "unknown", reason: "OBSERVE_UNKNOWN" });
    await expect(observe()).rejects.toMatchObject({ code: "UNKNOWN", message: "OBSERVE_UNKNOWN" });

    // Non-ok never silently turns into an empty (or stale) list.
    h.service.observeImpl = () => ({
      status: "rejected",
      reason: "STALE_BINDING",
      turns: [{ role: "user", text: "旧回复不得串台", eventId: "old" }],
    });
    await expect(observe()).rejects.toMatchObject({ code: "UNKNOWN" });

    // A thrown core error with a code propagates that code.
    h.service.observeImpl = () => {
      throw codedError("STALE_BINDING", "代次不匹配");
    };
    await expect(observe()).rejects.toMatchObject({ code: "STALE_BINDING" });

    // Malformed turn records are rejected rather than passed through.
    h.service.observeImpl = () => ({ status: "ok", turns: [{ role: "system", text: "x", eventId: "e" } as unknown as LinkTurn] });
    await expect(observe()).rejects.toMatchObject({ code: "UNKNOWN" });

    // Default fake follows core: matching generation → ok; stale generation → rejected → UNKNOWN.
    h.service.observeImpl = null;
    const real = await observe(1);
    expect(real.turns[0]).toMatchObject({ role: "user", eventId: "evt-default-1" });
    await expect(observe(2)).rejects.toMatchObject({ code: "UNKNOWN", message: "STALE_BINDING" });
    await expect(observe(null)).resolves.toMatchObject({ turns: expect.any(Array) });
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: send isolation / resolve / notes / identity / driver cache / targets / close        */
/* ----------------------------------------------------------------------------------------- */

describe("sendForMode、resolveSendBinding 与 forwardSummary", () => {
  it("direct/command 发送隔离；代次/模式/非活动状态复核；非 unbound 状态不误拦（含 pending 首轮创建）", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));

    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    expect(Object.keys(h.runtime.resolveSendBinding("host-1")!).sort()).toEqual(["generation", "mode", "sessionUid"]);
    expect(h.runtime.resolveSendBinding("host-unknown")).toBeNull();
    expect(h.runtime.resolveSendBinding("")).toBeNull();

    // command binding refuses direct; nothing reaches sendTurn.
    let result = await h.runtime.sendForMode("direct", { sessionUid: "sess-1", generation: 1, requestId: "r-1", text: "hello" });
    expect(result).toEqual({ status: "rejected", reason: "mode_mismatch" });
    expect(h.calls.sendTurn).toHaveLength(0);

    // Stale generation is refused before notes or send.
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 2, requestId: "r-2", text: "hello" });
    expect(result).toEqual({ status: "rejected", reason: "generation_mismatch" });
    expect(h.calls.sendTurn).toHaveLength(0);
    expect(h.calls.getAuthorizedNotes).toHaveLength(0);

    // Correct command send: verbatim text/ids/generation, notes from the port, result sanitized to shared fields.
    result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "r-3",
      text: "  原样\n输入 😀  ",
    });
    expect(result).toEqual({ status: "completed", reply: "来自目标的回复", eventId: "evt-1" });
    expect(h.calls.sendTurn).toHaveLength(1);
    expect(h.calls.sendTurn[0]).toMatchObject({
      sessionUid: "sess-1",
      requestId: "r-3",
      text: "  原样\n输入 😀  ",
      expectedGeneration: 1,
      notes: ["已授权备注一", "已授权备注二"],
    });

    // Direct binding in sess-2: command mode refuses, direct mode works; resolve reports direct.
    await h.runtime.handle.bind(
      bindRequest("codex", {
        sessionUid: "sess-2",
        workspace: WORKSPACE_B,
        profileId: profileFor("codex", WORKSPACE_B),
        tier: "background",
        mode: "direct",
        model: "model-a",
      }),
    );
    expect(h.runtime.resolveSendBinding("host-2")).toEqual({ sessionUid: "sess-2", generation: 1, mode: "direct" });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-2", generation: 1, requestId: "r-4", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "mode_mismatch" });
    result = await h.runtime.sendForMode("direct", { sessionUid: "sess-2", generation: 1, requestId: "r-5", text: "direct text" });
    expect(result.status).toBe("completed");
    expect(h.calls.sendTurn.at(-1)).toMatchObject({ sessionUid: "sess-2", text: "direct text", expectedGeneration: 1 });

    // Only unbound/cleared/revoked are inactive. pending (nativeId null) still resolves and is
    // left for core sendTurn to decide; deleted/offline are likewise not blocked here.
    const binding = h.service.bindings.get("sess-1")!;
    binding.status = "pending";
    binding.nativeId = null;
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-6", text: "首轮创建" });
    expect(result.status).toBe("completed");
    expect(h.calls.sendTurn.at(-1)).toMatchObject({ text: "首轮创建" });

    binding.status = "deleted";
    binding.nativeId = "native-dsh-1";
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    expect(await h.runtime.forwardSummary("sess-1")).toEqual({
      app: "dsh",
      mode: "command",
      generation: 1,
      title: "dsh 目标会话",
      deviceId: "local",
    });

    for (const status of ["unbound", "cleared", "revoked"] as const) {
      binding.status = status;
      expect(h.runtime.resolveSendBinding("host-1")).toBeNull();
      const before = h.calls.sendTurn.length;
      result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: `r-${status}`, text: "x" });
      expect(result).toEqual({ status: "rejected", reason: "binding_inactive" });
      expect(h.calls.sendTurn).toHaveLength(before);
      // binding() hides only the unbound tombstone; cleared/revoked are returned to the UI.
      const shown = await h.runtime.handle.binding({ sessionUid: "sess-1" });
      expect(shown.binding === null).toBe(status === "unbound");
      if (status !== "unbound") expect(shown.binding?.status).toBe(status);
    }
    expect(await h.runtime.forwardSummary("sess-1")).toBeNull();
    expect(h.runtime.resolveSendBinding("host-2")).not.toBeNull();

    // createUnknown blocks sending even for a ready binding; resolve may still report it.
    binding.status = "ready";
    binding.nativeId = "native-dsh-1";
    binding.createUnknown = true;
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 1, mode: "command" });
    const sendBeforeUnknown = h.calls.sendTurn.length;
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-cu", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "create_unknown" });
    expect(h.calls.sendTurn).toHaveLength(sendBeforeUnknown);
    binding.createUnknown = false;

    // Resolver errors (sync mapping throw / async getBinding adapter) yield an explicit
    // unavailable marker instead of pretending the session is unbound.
    const originalResolve = h.ports.resolveSessionUid;
    h.ports.resolveSessionUid = () => {
      throw codedError("DB_DOWN", "映射不可用");
    };
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
    h.ports.resolveSessionUid = originalResolve;
    const originalGetBinding = h.service.getBinding.bind(h.service);
    h.service.getBinding = async (sessionUid: string) => originalGetBinding(sessionUid);
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
    h.service.getBinding = originalGetBinding;
    expect(h.runtime.resolveSendBinding("host-1")).not.toBeNull();

    // Pre-aborted signal refuses before any note authorization or send.
    const controller = new AbortController();
    controller.abort();
    const notesBefore = h.calls.getAuthorizedNotes.length;
    const sendBeforeAbort = h.calls.sendTurn.length;
    result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "r-abort",
      text: "x",
      signal: controller.signal,
    });
    expect(result).toEqual({ status: "rejected", reason: "aborted" });
    expect(h.calls.getAuthorizedNotes).toHaveLength(notesBefore);
    expect(h.calls.sendTurn).toHaveLength(sendBeforeAbort);
  });

  it("resolveSendBinding：可交付资格独立于 direct 路由；冷启持久钉健康仍 ok，身份隔离/坏钉 changed，缺钉 unverified", async () => {
    const deliverySymbol = Symbol.for("superfish.agentLink.deliveryBindingMeta.v1");
    const metaOf = (value: unknown) => {
      if (value === null || typeof value !== "object") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, deliverySymbol);
      expect(descriptor?.enumerable).toBe(false);
      return descriptor?.value as { state?: string; verify?: () => unknown } | undefined;
    };
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", mode: "direct" }));
    const healthy = h.runtime.resolveSendBinding("host-1");
    expect(healthy).toEqual({ sessionUid: "sess-1", generation: 1, mode: "direct" });
    expect(Object.keys(healthy as unknown as Record<string, unknown>).sort()).toEqual(["generation", "mode", "sessionUid"]);
    expect(metaOf(healthy)).toMatchObject({ state: "ok" });
    expect(metaOf(healthy)?.verify?.()).toBe("ok");

    // Cold start with an unreadable live fingerprint must not misclassify a healthy persisted direct route.
    const previousFingerprint = h.state.fingerprintFn;
    h.state.fingerprintFn = () => null;
    const cold = h.runtime.resolveSendBinding("host-1");
    expect(cold).toEqual({ sessionUid: "sess-1", generation: 1, mode: "direct" });
    expect(metaOf(cold)).toMatchObject({ state: "ok" });
    const sendsBeforeCold = h.calls.sendTurn.length;
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "meta-cold", text: "冷启不可读",
    })).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(h.calls.sendTurn).toHaveLength(sendsBeforeCold);
    h.state.fingerprintFn = previousFingerprint;
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "meta-cold-recovered", text: "恢复可读",
    })).toMatchObject({ status: "completed" });
    expect(h.calls.sendTurn).toHaveLength(sendsBeforeCold + 1);

    // Quarantine keeps the route classified as direct (never a native fallback) but revokes deliverability.
    h.service.quarantineIdentity("sess-1", 1, "IDENTITY_CHANGED");
    const isolated = h.runtime.resolveSendBinding("host-1");
    expect(isolated).toEqual({ sessionUid: "sess-1", generation: 1, mode: "direct" });
    expect(metaOf(isolated)).toMatchObject({ state: "changed" });
    expect(metaOf(isolated)?.verify?.()).toBe("changed");
    const sendAfterQuarantine = h.calls.sendTurn.length;
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "meta-quarantine", text: "隔离后不得发送",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendAfterQuarantine);

    // A missing pin is still a direct route, but deliverability is unverified (fail-closed), not "ok".
    const missingPin = createHarness();
    await missingPin.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", mode: "direct" }));
    missingPin.service.bindings.get("sess-1")!.identityPin = undefined;
    const missing = missingPin.runtime.resolveSendBinding("host-1");
    expect(missing).toEqual({ sessionUid: "sess-1", generation: 1, mode: "direct" });
    expect(metaOf(missing)).toMatchObject({ state: "unverified" });
    expect(metaOf(missing)?.verify?.()).toBe("unverified");
  });

  it("notes 每次发送前重新授权：变化立即生效、撤权传空、异常拒绝且绝不缓存", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const send = (n: number) =>
      h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: `req-${n}`, text: `消息 ${n}` });

    expect((await send(1)).status).toBe("completed");
    expect((h.calls.sendTurn[0] as AgentLinkSendTurnInput).notes).toEqual(["已授权备注一", "已授权备注二"]);

    // Authorization changes between sends; the new value is used, the old send record is untouched.
    h.state.authorizedNotes.splice(0, h.state.authorizedNotes.length, "第二版授权备注");
    expect((await send(2)).status).toBe("completed");
    expect((h.calls.sendTurn[1] as AgentLinkSendTurnInput).notes).toEqual(["第二版授权备注"]);
    expect((h.calls.sendTurn[0] as AgentLinkSendTurnInput).notes).toEqual(["已授权备注一", "已授权备注二"]);
    expect(h.calls.getAuthorizedNotes).toHaveLength(2);

    // Revoked → empty notes; the user message itself is still sent.
    h.state.authorizedNotes.splice(0);
    expect((await send(3)).status).toBe("completed");
    expect((h.calls.sendTurn[2] as AgentLinkSendTurnInput).notes).toEqual([]);
    expect(h.calls.getAuthorizedNotes).toHaveLength(3);

    // Authorization exception → rejected before sendTurn; nothing cached from before.
    h.state.notesImpl = () => {
      throw codedError("NOTES_REVOKED", "授权校验异常");
    };
    const before = h.calls.sendTurn.length;
    expect(await send(4)).toEqual({ status: "rejected", reason: "notes_unauthorized" });
    expect(h.calls.sendTurn).toHaveLength(before);
    expect(h.calls.getAuthorizedNotes).toHaveLength(4);

    // Malformed notes payload → rejected too.
    h.state.notesImpl = () => "not-an-array" as unknown as string[];
    expect(await send(5)).toEqual({ status: "rejected", reason: "notes_unauthorized" });
    expect(h.calls.sendTurn).toHaveLength(before);

    // Identity fingerprint changes while notes are being re-authorized → final check refuses and evicts.
    h.state.notesImpl = () => {
      h.state.fingerprintFn = (scope) => `fp-mid:${scope.app}`;
      return ["备注"];
    };
    const unregisterBefore = h.calls.unregister.length;
    expect(await send(6)).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(before);
    expect(h.calls.unregister).toHaveLength(unregisterBefore + 1);
    expect(h.state.drivers[0].closed).toBe(true);
  });

  it("发送前复核：备注授权期间换绑即拒绝；驱动未注册/指纹变化/无法核实时拒绝且身份变化驱逐缓存", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));

    // Binding changes while notes are being authorized → final check rejects, no send.
    h.state.notesImpl = () => {
      const binding = h.service.bindings.get("sess-1")!;
      binding.generation = 99;
      return ["备注"];
    };
    const sendBefore = h.calls.sendTurn.length;
    let result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-1", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "generation_mismatch" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);
    h.state.notesImpl = null;
    h.service.bindings.get("sess-1")!.generation = 1;

    // Fingerprint changes → identity_changed, old driver evicted (unregister then close), no send.
    const newFp = (scope: LinkScope) => `fp-new:${scope.app}`;
    h.state.fingerprintFn = newFp;
    const unregisterBefore = h.calls.unregister.length;
    const oldDriver = h.state.drivers[0];
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-2", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);
    expect(h.calls.unregister).toHaveLength(unregisterBefore + 1);
    expect(oldDriver.closed).toBe(true);

    // Identity drift is persistent: later sends keep refusing until an explicit rebind.
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-3", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);

    // Explicit re-probe refreshes catalog evidence only. The old binding stays pinned to the
    // original account: reads and sends keep refusing, and no replacement driver is used.
    const probed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(probed, "dsh").scope).toEqual(scopeFor("dsh"));
    await expect(h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "周报" }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-4", text: "重探测不得恢复" });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);
    expect(h.calls.list).toHaveLength(0);

    // Only an explicit new lifecycle (unbind → bind) pins the newly verified identity.
    await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("dsh", {
      expectedGeneration: null, tier: "sidebar", model: "model-a", mode: "command",
    }));
    expect(rebound.binding?.generation).toBe(3);
    expect(h.calls.createDriver).toHaveLength(2);
    expect(h.calls.register).toHaveLength(2);
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 3, requestId: "r-5", text: "显式重绑后发送" });
    expect(result.status).toBe("completed");

    // Fingerprint cannot be read now → identity_unverified, no send and no eviction.
    h.state.fingerprintFn = () => null;
    const sendBeforeNull = h.calls.sendTurn.length;
    const unregisterBeforeNull = h.calls.unregister.length;
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 3, requestId: "r-6", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(h.calls.sendTurn).toHaveLength(sendBeforeNull);
    expect(h.calls.unregister).toHaveLength(unregisterBeforeNull);

    // The cached driver has not been silently dropped by the failed fingerprint read:
    // restoring the verified fingerprint lets the next send proceed again.
    h.state.fingerprintFn = newFp;
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 3, requestId: "r-7", text: "x" });
    expect(result.status).toBe("completed");
  });

  it("sendTurn 抛错保守为 uncertain 不重试；INVALID_INPUT 拒绝；畸形结果 uncertain；accepted/rejected 透传", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));

    h.service.sendImpl = () => {
      throw codedError("INVALID_INPUT", "text_too_long");
    };
    let result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-1", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "INVALID_INPUT" });
    expect(h.calls.sendTurn).toHaveLength(1);

    // Unknown exception → delivery unknown; exactly one attempt, no retry.
    h.service.sendImpl = () => {
      throw codedError("TRANSPORT_DROPPED", "目标端断开");
    };
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-2", text: "x" });
    expect(result).toEqual({ status: "uncertain", reason: "TRANSPORT_DROPPED" });
    expect(h.calls.sendTurn).toHaveLength(2);

    h.service.sendImpl = () => ({ status: "done" });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-3", text: "x" });
    expect(result).toEqual({ status: "uncertain", reason: "send_result_unrecognized" });

    // Receipt with extra core fields is projected to shared LinkResult fields only.
    h.service.sendImpl = () => ({
      status: "accepted",
      sessionUid: "sess-1",
      requestId: "r-4",
      generation: 1,
      target: null,
      eventId: "ev-9",
      notice: "queued",
      contextTruncated: false,
    });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-4", text: "x" });
    expect(result).toEqual({ status: "accepted", eventId: "ev-9" });

    h.service.sendImpl = () => ({ status: "rejected", reason: "STALE_BINDING", generation: 1 });
    result = await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r-5", text: "x" });
    expect(result).toEqual({ status: "rejected", reason: "STALE_BINDING" });
    expect(h.calls.sendTurn).toHaveLength(5);
  });

  it("账号口径文案回归：pin缺失/摘要变化/实时摘要不可读统一指向程序/配置域，不谎称账号身份", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const binding = h.service.bindings.get("sess-1")!;
    const targets = () => h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "周报" });
    const observe = () => h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    const oldPhrases = /账号身份已变化|无法核实账号身份|原绑定的账号身份|绑定未保存可信身份|应用账号身份在核验后|账号身份在绑定确认时/;

    // Pin missing: ordinary read paths stay UNAVAILABLE and name the program/config-domain summary.
    const pin = binding.identityPin!;
    binding.identityPin = undefined;
    for (const call of [targets, observe]) {
      const error = await call().catch((failure) => failure);
      expect(error).toMatchObject({ code: "UNAVAILABLE" });
      expect(String(error.message)).toContain("程序/配置域");
      expect(String(error.message)).not.toMatch(oldPhrases);
    }
    binding.identityPin = pin;

    // Live summary unreadable: paused, and official-account change cannot be determined.
    h.state.fingerprintFn = () => null;
    for (const call of [targets, observe]) {
      const error = await call().catch((failure) => failure);
      expect(error).toMatchObject({ code: "UNAVAILABLE" });
      expect(String(error.message)).toContain("程序/配置域");
      expect(String(error.message)).toContain("无法判断官方账号是否变化");
      expect(String(error.message)).not.toMatch(oldPhrases);
    }

    // Live summary changed: change copy includes not-equal-to-account-switch, no auto rebind/rebuild,
    // and explicit manual account reconfirmation; reason/code semantics stay MISMATCH.
    h.state.fingerprintFn = (scope: LinkScope) => `fp-new:${scope.app}`;
    for (const call of [targets, observe]) {
      const error = await call().catch((failure) => failure);
      expect(error).toMatchObject({ code: "MISMATCH" });
      const message = String(error.message);
      expect(message).toContain("程序/配置域");
      expect(message).toContain("不等于换号");
      expect(message).toContain("不会自动重绑/重建");
      expect(message).toContain("人工确认账号");
      expect(message).not.toMatch(oldPhrases);
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: drivers & targets                                                                  */
/* ----------------------------------------------------------------------------------------- */

describe("驱动缓存、替换与 targets", () => {
  it("同 scope 复用同一驱动实例；核验到新指纹时先 unregister 旧实例再 register 新实例", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    expect(h.calls.createDriver).toHaveLength(1);
    expect(h.calls.register).toHaveLength(1);

    // targets reuses the cached driver (same instance; no new create/register).
    const firstDriver = h.state.drivers[0].driver;
    const listed = await h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "周报" });
    expect(listed.targets).toHaveLength(1);
    expect(h.calls.createDriver).toHaveLength(1);
    expect(h.calls.register).toHaveLength(1);
    expect(h.service.registered.get(scopeKeyTest(scopeFor("dsh")))).toBe(firstDriver);

    // A later bind within the same cached scope reuses the same driver instance.
    await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    await h.runtime.handle.bind(bindRequest("dsh", { expectedGeneration: null, tier: "sidebar", model: "model-a" }));
    expect(h.calls.createDriver).toHaveLength(1);
    expect(h.calls.register).toHaveLength(1);
    expect(h.service.registered.get(scopeKeyTest(scopeFor("dsh")))).toBe(firstDriver);

    // Explicit re-probe reports a new fingerprint → stale driver evicted (unregister then close).
    h.state.fingerprintFn = (scope) => `fp-v2:${scope.app}`;
    const eventStart = h.state.events.length;
    const probed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(probed, "dsh").scope).toEqual(scopeFor("dsh"));
    expect(h.calls.unregister).toHaveLength(1);
    expect(h.state.drivers[0].closed).toBe(true);
    expect(h.service.registered.size).toBe(0);

    // The old pinned binding refuses the new account instead of lazily creating a replacement.
    await expect(h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    expect(h.calls.createDriver).toHaveLength(1);

    // Explicit rebind creates the replacement with the verified new fingerprint and registers after unregister.
    await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 3 });
    const rebound = await h.runtime.handle.bind(bindRequest("dsh", {
      expectedGeneration: null, tier: "sidebar", model: "model-a",
    }));
    expect(rebound.binding?.generation).toBe(5);
    expect(h.calls.createDriver).toHaveLength(2);
    expect(h.calls.register).toHaveLength(2);
    expect(h.calls.createDriver.at(-1)?.hints.expectedFingerprint).toBe("fp-v2:dsh");
    expect(h.state.drivers[1].driver).not.toBe(firstDriver);
    const listedNew = await h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" });
    expect(listedNew.targets).toHaveLength(1);
    expect(h.calls.createDriver).toHaveLength(2);
    const events = h.state.events.slice(eventStart);
    expect(events.indexOf("unregister:dsh")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("unregister:dsh")).toBeLessThan(events.indexOf("register:dsh"));
  });

  it("外部已注册同 scope 驱动时注册冲突：拒绝绑定、关闭新建驱动且不注销/不覆盖外部实例", async () => {
    const h = createHarness();
    const scope = scopeFor("dsh");
    const foreign = {
      scope,
      capabilities: defaultDriverCapabilities(),
      list: async () => ({ targets: [], complete: true }),
      inspect: async () => ({ status: "unknown" as const }),
      create: async () => ({ ...scope, nativeId: "f", title: "f" }),
      send: async () => ({ status: "rejected" as const, reason: "foreign" }),
      close: async () => {
        h.state.events.push("foreign-close");
      },
    } satisfies LinkDriver;
    h.service.registerDriver(foreign);
    h.calls.register.length = 0;
    h.state.events.length = 0;

    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "DRIVER_CONFLICT" });
    expect(h.calls.register).toHaveLength(1);
    expect(h.calls.unregister).toHaveLength(0);
    expect(h.service.registered.get(scopeKeyTest(scope))).toBe(foreign);
    expect(h.state.events).not.toContain("foreign-close");
    // The runtime's own newly created driver was closed again.
    expect(h.state.drivers).toHaveLength(1);
    expect(h.state.drivers[0].closed).toBe(true);
    expect(h.state.drivers[0].driver).not.toBe(foreign);
    // Nothing was cached: a retry creates another own driver and hits the same conflict.
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "DRIVER_CONFLICT" });
    expect(h.calls.createDriver).toHaveLength(2);
  });

  it("驱动声明的 scope 与请求不一致时拒绝且不注册；createDriver 返回 null 时不给 scope/驱动", async () => {
    const h = createHarness();
    h.state.driverScopeFactory = (scope) => ({ ...scope, profileId: "another-profile" });
    await expect(
      h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "MISMATCH" });
    expect(h.calls.register).toHaveLength(0);
    expect(h.state.drivers[0].closed).toBe(true);

    const h2 = createHarness();
    h2.state.createDriverImpl = () => null;
    await expect(
      h2.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" })),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h2.calls.register).toHaveLength(0);
    expect(h2.calls.bindExisting).toHaveLength(0);
  });

  it("targets 仅转交 scope 完全一致的项；驱动抛错/畸形/缺项都不伪造 complete=true，空列表不建目标", async () => {
    const h = createHarness();
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    const targets = () => h.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "周报" });

    const base = await targets();
    expect(base).toEqual({
      targets: [{ ...scopeFor("dsh"), nativeId: "dsh-native-1", title: "dsh 会话" }],
      complete: true,
    });
    expect(h.calls.list).toHaveLength(1);
    expect(h.calls.list[0].query).toBe("周报");
    expect(base.targets[0]).not.toHaveProperty("secret");

    // Driver throws → rejects with a coded error, never resolves as complete:true.
    h.state.listImpl = () => {
      throw codedError("LIST_FAILED", "索引不可读");
    };
    await expect(targets()).rejects.toMatchObject({ code: "LIST_FAILED" });
    h.state.listImpl = () => {
      throw new Error("子进程退出");
    };
    await expect(targets()).rejects.toMatchObject({ code: "UNAVAILABLE" });

    // Any scope-mismatched target is dropped and downgrades complete.
    h.state.listImpl = (_query, scope) => ({
      targets: [
        { ...scope, nativeId: "ok-1", title: "匹配" },
        { ...scope, profileId: "other-profile", nativeId: "bad-1", title: "越界" },
      ],
      complete: true,
    });
    const mixed = await targets();
    expect(mixed.targets.map((item) => item.nativeId)).toEqual(["ok-1"]);
    expect(mixed.complete).toBe(false);

    // Driver-declared incomplete stays incomplete.
    h.state.listImpl = (_query, scope) => ({
      targets: [{ ...scope, nativeId: "ok-1", title: "匹配" }],
      complete: false,
    });
    expect((await targets()).complete).toBe(false);
    // Non-boolean complete is treated as false.
    h.state.listImpl = (_query, scope) => ({
      targets: [{ ...scope, nativeId: "ok-1", title: "匹配" }],
      complete: "yes",
    });
    expect((await targets()).complete).toBe(false);

    // Honest complete empty list; nothing is auto-created.
    h.state.listImpl = () => ({ targets: [], complete: true });
    expect(await targets()).toEqual({ targets: [], complete: true });
    expect(h.calls.driverCreate).toHaveLength(0);

    // Malformed result is an error, not an empty complete list.
    h.state.listImpl = () => ({ targets: "nope", complete: true });
    await expect(targets()).rejects.toMatchObject({ code: "UNKNOWN" });

    // Without a verified scope / binding: local is UNAVAILABLE, remote is UNSUPPORTED, no driver created.
    const fresh = createHarness();
    await expect(
      fresh.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "" }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(
      fresh.runtime.handle.targets({ sessionUid: "sess-1", deviceId: "remote-1", app: "dsh", query: "" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(fresh.calls.createDriver).toHaveLength(0);
    await expect(
      fresh.runtime.handle.targets({ sessionUid: "sess-none", deviceId: "local", app: "dsh", query: "" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: O3 driver lease — long sends do not block other sessions, retirement waits          */
/* ----------------------------------------------------------------------------------------- */

describe("O3：驱动租约与并发", () => {
  async function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<{ ok: true; value: T } | { ok: false }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ ok: false }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), ms);
    });
    try {
      return await Promise.race([promise.then((value) => ({ ok: true as const, value })), timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  it("长轮 sendTurn 不再持有 scope 驱动锁：另一会话的 observe/targets 在 S1 释放前均可完成", async () => {
    const h = createHarness();
    // Two sessions share one scope (same app/profile/workspace) with distinct native ids.
    const s1 = await h.runtime.handle.bind(
      bindRequest("dsh", {
        sessionUid: "sess-1", nativeId: "native-1", tier: "sidebar", mode: "command", model: "model-a",
      }),
    );
    expect(s1.binding?.generation).toBe(1);
    const s2 = await h.runtime.handle.bind(
      bindRequest("dsh", {
        sessionUid: "sess-2",
        workspace: WORKSPACE,
        profileId: profileFor("dsh", WORKSPACE),
        nativeId: "native-2",
        tier: "sidebar",
        mode: "command",
        model: "model-a",
      }),
    );
    expect(s2.binding?.generation).toBe(1);

    // Warm the shared driver cache for the scope via S2 targets.
    const preheated = await h.runtime.handle.targets({
      sessionUid: "sess-2", deviceId: "local", app: "dsh", query: "",
    });
    expect(preheated.targets).toHaveLength(1);

    const entered = deferred<void>();
    const gate = deferred<LinkResult>();
    h.service.sendImpl = async () => {
      entered.resolve();
      return await gate.promise;
    };
    const pSend = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "o3-send", text: "挂起的长轮发送",
    });
    await entered.promise;

    // While S1's sendTurn is still pending, S2's read-only observe and targets must finish
    // well before S1 is released (the old scope lock made both wait for the whole send).
    const observed = await settlesWithin(
      h.runtime.handle.observe({ sessionUid: "sess-2", expectedGeneration: 1 }),
      200,
    );
    expect(observed.ok).toBe(true);
    if (observed.ok) {
      expect(observed.value.turns.map((turn) => turn.text)).toEqual([
        "目标里的上一条输入",
        "目标里的上一条回复",
      ]);
    }
    const listed = await settlesWithin(
      h.runtime.handle.targets({ sessionUid: "sess-2", deviceId: "local", app: "dsh", query: "" }),
      200,
    );
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.value.targets[0]?.nativeId).toBe("dsh-native-1");
      expect(listed.value.complete).toBe(true);
    }

    gate.resolve({ status: "completed", reply: "gate-released", eventId: "evt-gate" });
    await expect(pSend).resolves.toEqual({ status: "completed", reply: "gate-released", eventId: "evt-gate" });
    expect(h.calls.sendTurn).toHaveLength(1);
  });

  it("在用驱动被核验替换/驱逐时延迟关闭：旧驱动在 sendTurn 未完成前不关闭，完成后恰好关闭一次", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const oldDriver = h.state.drivers[0];
    expect(oldDriver.closed).toBe(false);

    const entered = deferred<void>();
    const gate = deferred<LinkResult>();
    h.service.sendImpl = async () => {
      entered.resolve();
      return await gate.promise;
    };
    const pSend = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "o3-lease", text: "在用驱动",
    });
    await entered.promise;

    // A fresh verification reports a changed fingerprint: reconcile evicts the old instance
    // while the send still holds a lease, so close() must be deferred.
    h.state.fingerprintFn = (scope) => `fp-v2:${scope.app}`;
    const probed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(probed, "dsh").scope).toEqual(scopeFor("dsh"));
    expect(h.calls.unregister).toContainEqual(scopeFor("dsh"));
    expect(oldDriver.closed).toBe(false);
    expect(h.calls.close).toHaveLength(0);

    // The in-flight result arrived after the account changed: it must stay uncertain, without
    // the old reply, and the old binding must not resume under the newly probed identity.
    gate.resolve({ status: "completed", reply: "old-driver-done", eventId: "evt-old" });
    await expect(pSend).resolves.toEqual({ status: "uncertain", reason: "identity_changed" });
    expect(oldDriver.closed).toBe(true);
    expect(h.calls.close).toHaveLength(1);

    // Old binding reads are refused after drift; only an explicit rebind gets the new driver.
    await expect(h.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    })).rejects.toMatchObject({ code: "MISMATCH" });
    expect(h.calls.createDriver).toHaveLength(1);
    await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("dsh", {
      expectedGeneration: null, tier: "sidebar", model: "model-a",
    }));
    expect(rebound.binding?.generation).toBe(3);
    const listed = await h.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    });
    expect(listed.targets).toHaveLength(1);
    expect(h.calls.createDriver).toHaveLength(2);
    expect(h.calls.createDriver.at(-1)?.hints.expectedFingerprint).toBe("fp-v2:dsh");
    expect(h.state.drivers[1].closed).toBe(false);
    await h.runtime.dispose();
    expect(h.state.drivers[1].closed).toBe(true);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: close / dispose / import boundary                                                  */
/* ----------------------------------------------------------------------------------------- */

describe("卸载清理与导入边界", () => {
  it("close/dispose 注销并关闭全部驱动、逆序执行清理函数、幂等，关闭后拒绝操作", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    await h.runtime.handle.bind(
      bindRequest("codex", {
        sessionUid: "sess-2",
        workspace: WORKSPACE_B,
        profileId: profileFor("codex", WORKSPACE_B),
        tier: "sidebar",
        mode: "command",
        model: "model-a",
      }),
    );
    expect(h.calls.register).toHaveLength(2);
    expect(h.service.registered.size).toBe(2);

    const cleanupOrder: string[] = [];
    const removeA = h.runtime.addCleanup(async () => {
      cleanupOrder.push("a");
    });
    h.runtime.addCleanup(() => {
      cleanupOrder.push("b");
    });
    h.runtime.addCleanup(() => {
      cleanupOrder.push("c");
    });
    removeA(); // only b and c remain → LIFO

    await h.runtime.close();
    expect(h.runtime.closed).toBe(true);
    expect(h.service.registered.size).toBe(0);
    expect(h.calls.unregister).toHaveLength(2);
    expect(h.state.drivers.every((record) => record.closed)).toBe(true);
    expect(cleanupOrder).toEqual(["c", "b"]);

    // Idempotent: close/dispose again does not repeat any side effect.
    const counts = {
      register: h.calls.register.length,
      unregister: h.calls.unregister.length,
      close: h.calls.close.length,
    };
    await h.runtime.close();
    await h.runtime.dispose();
    expect(h.calls.register).toHaveLength(counts.register);
    expect(h.calls.unregister).toHaveLength(counts.unregister);
    expect(h.calls.close).toHaveLength(counts.close);

    await expect(h.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.probe({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await h.runtime.sendForMode("command", { sessionUid: "sess-1", generation: 1, requestId: "r", text: "x" })).toEqual({
      status: "rejected",
      reason: "closed",
    });
    expect(h.runtime.resolveSendBinding("host-1")).toBeNull();
    expect(() => h.runtime.addCleanup(() => {})).toThrowError(/已关闭/);
    expect(h.calls.sendTurn).toHaveLength(0);
  });

  it("清理函数抛错时仍执行其余清理并汇总报告，驱动仍被注销/关闭", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const ran: string[] = [];
    h.runtime.addCleanup(() => {
      ran.push("first");
    });
    h.runtime.addCleanup(() => {
      ran.push("broken");
      throw new Error("清理失败");
    });
    await expect(h.runtime.close()).rejects.toMatchObject({ name: "AggregateError" });
    expect(ran).toEqual(["broken", "first"]);
    expect(h.service.registered.size).toBe(0);
    expect(h.state.drivers.every((record) => record.closed)).toBe(true);
  });

  it("runtime 源码只导入共享类型与 node 内置模块", () => {
    const source = readFileSync(new URL("../src/host/agent-link-runtime.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/\bfrom\s+["']([^"']+)["']/g)].map((match) => match[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const specifier of imports) {
      expect(specifier === "../shared/agent-link.ts" || specifier.startsWith("node:")).toBe(true);
    }
    expect(source).not.toMatch(/child_process|node:fs|node:net|node:http|node:child_process/);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: close/dispose lifecycle with in-flight leases and late results                     */
/* ----------------------------------------------------------------------------------------- */

describe("生命周期关闭：等待在途租约、幂等收尾与晚到结果不复活", () => {
  function gateDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("close/dispose 返回同一收尾，等在途 observe 租约结束后才关闭驱动一次，关闭后立即拒绝新操作且结果不复活", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const driver = h.state.drivers[0];
    const entered = gateDeferred<void>();
    const gate = gateDeferred<AgentLinkObserveResult>();
    h.service.observeImpl = (() => {
      entered.resolve();
      return gate.promise;
    }) as unknown as FakeObserveImpl;

    const observeP = h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    await entered.promise;
    const closing = h.runtime.close();
    const disposing = h.runtime.dispose();
    expect(disposing).toBe(closing);
    expect(h.runtime.closed).toBe(true);
    expect(driver.closed).toBe(false);
    expect(h.calls.close).toHaveLength(0);
    await expect(h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.binding({ sessionUid: "sess-1" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "closed-send", text: "x",
    })).toEqual({ status: "rejected", reason: "closed" });
    expect(h.runtime.resolveSendBinding("host-1")).toBeNull();

    gate.resolve({ status: "ok", turns: [{ role: "assistant", text: "租约结束前的回流", eventId: "evt-lease-1" }] });
    await expect(observeP).resolves.toEqual({
      turns: [{ role: "assistant", text: "租约结束前的回流", eventId: "evt-lease-1" }],
    });
    await closing;
    expect(driver.closed).toBe(true);
    expect(h.calls.close).toHaveLength(1);
    expect(h.calls.unregister).toHaveLength(1);
    // Repeated close/dispose returns the same settled promise with no repeated side effect.
    expect(h.runtime.close()).toBe(closing);
    expect(h.runtime.dispose()).toBe(closing);
    await h.runtime.dispose();
    expect(h.calls.close).toHaveLength(1);
    expect(h.calls.unregister).toHaveLength(1);
  });

  it("驱动 close 抛错不吞：仍注销并汇总报告 AggregateError，重复 close 不重关", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a" }));
    const driver = h.state.drivers[0];
    h.state.closeImpl = () => {
      throw new Error("synthetic driver close failed");
    };
    const closing = h.runtime.close();
    await expect(closing).rejects.toMatchObject({ name: "AggregateError" });
    expect(driver.closed).toBe(true);
    expect(h.calls.close).toHaveLength(1);
    expect(h.service.registered.size).toBe(0);
    await expect(h.runtime.dispose()).rejects.toMatchObject({ name: "AggregateError" });
    expect(h.calls.close).toHaveLength(1);
  });

  it("关闭期间晚到的 probe/verify 结果被拒绝且不写回选择/核验，不复活晚到数据", async () => {
    const h = createHarness();
    const entered = gateDeferred<void>();
    const gate = gateDeferred<unknown>();
    h.state.verifyImpl = (() => {
      entered.resolve();
      return gate.promise;
    }) as unknown as NonNullable<HarnessState["verifyImpl"]>;
    const probeP = h.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      executable: executableFor("dsh"),
      dataDir: resolvePath(process.cwd(), "fixture-data", "dsh"),
    });
    await entered.promise;
    const closing = h.runtime.close();
    await closing;
    const scope = scopeFor("dsh");
    gate.resolve({ scope, capabilities: defaultVerifiedCapabilities(), fingerprint: defaultFingerprint(scope) });
    await expect(probeP).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.calls.saveSelections).toHaveLength(0);
    expect(h.calls.verify).toHaveLength(1);
    await expect(h.runtime.handle.probe({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });

  it("关闭期间才创建完成的驱动立即关闭且不注册、不复活", async () => {
    const h = createHarness();
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    const entered = gateDeferred<void>();
    const gate = gateDeferred<void>();
    let closeCalls = 0;
    h.state.createDriverImpl = async (scope) => {
      entered.resolve();
      await gate.promise;
      const capabilities = defaultDriverCapabilities();
      const driver: LinkDriver = {
        scope,
        capabilities,
        async list() { return { targets: [], complete: true }; },
        async inspect() { return { status: "unknown" as const }; },
        async create() { throw new Error("not used"); },
        async send() { return { status: "rejected" as const, reason: "not used" }; },
        async observe() { return [] as LinkTurn[]; },
        async close() { closeCalls += 1; },
      };
      return { driver, expectedFingerprint: defaultFingerprint(scope) };
    };
    const targetsP = h.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    });
    await entered.promise;
    const closing = h.runtime.close();
    expect(h.runtime.closed).toBe(true);
    gate.resolve();
    await expect(targetsP).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await closing;
    expect(closeCalls).toBe(1);
    expect(h.calls.register).toHaveLength(0);
    expect(h.calls.unregister).toHaveLength(0);
    expect(h.calls.close).toHaveLength(0);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Tests: lazy driver (re)mount after restart (empty in-memory cache, persisted binding)      */
/* ----------------------------------------------------------------------------------------- */

function restartHarness(h: Harness): { runtime: AgentLinkRuntime; service: FakeAgentLinkService } {
  // Simulates a host process restart: a brand new service instance over the same persisted
  // bindings and a brand new runtime with an empty drivers cache (registered map starts empty).
  const service = new FakeAgentLinkService(h.calls, h.state.events);
  for (const [sessionUid, binding] of h.service.bindings) service.bindings.set(sessionUid, clone(binding));
  const runtime = createAgentLinkRuntime({ ...h.ports, service });
  return { runtime, service };
}

describe("重启后懒挂载驱动（send/observe 均不预挂载所有驱动）", () => {
  it("新 runtime 首次 sendForMode 失败后不再直接 rejected：懒挂载匹配指纹的驱动并成功投递", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    expect(h.calls.createDriver).toHaveLength(1);
    expect(h.calls.register).toHaveLength(1);

    const { runtime, service } = restartHarness(h);
    expect(service.registered.size).toBe(0);
    const result = await runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "r-after-restart",
      text: "重启后的第一条",
    });
    expect(result).toEqual({ status: "completed", reply: "来自目标的回复", eventId: "evt-1" });
    expect(h.calls.createDriver).toHaveLength(2);
    expect(h.calls.register).toHaveLength(2);
    expect(service.registered.size).toBe(1);
    expect(h.calls.sendTurn.at(-1)).toMatchObject({
      sessionUid: "sess-1",
      requestId: "r-after-restart",
      text: "重启后的第一条",
      expectedGeneration: 1,
    });
    await runtime.dispose();
  });

  it("createDriver 返回 null（不可信/未配置）时 send 拒绝为 driver_unavailable 且绝不调用 sendTurn", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const { runtime } = restartHarness(h);
    h.state.createDriverImpl = () => null;
    const sendsBefore = h.calls.sendTurn.length;
    const result = await runtime.sendForMode("command", {
      sessionUid: "sess-1",
      generation: 1,
      requestId: "r-no-driver",
      text: "不得投递",
    });
    expect(result).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(h.calls.sendTurn).toHaveLength(sendsBefore);
    await runtime.dispose();
  });

  it("新 runtime 首次 observe 能懒挂载本地驱动并返回回合；驱动失败则拒绝且不调用核心 observe", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const { runtime } = restartHarness(h);
    const observed = await runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(observed.turns.map((turn) => turn.eventId)).toEqual(["evt-default-1", "evt-default-2"]);
    expect(h.calls.createDriver).toHaveLength(2);
    expect(h.calls.observe.at(-1)).toEqual(["sess-1", 1]);
    await runtime.dispose();

    const h2 = createHarness();
    await h2.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const second = restartHarness(h2);
    h2.state.createDriverImpl = () => null;
    const observeBefore = h2.calls.observe.length;
    await expect(second.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h2.calls.observe).toHaveLength(observeBefore);
    await second.runtime.dispose();
  });

  it("observe 前置拒绝：nativeId=null 抛 NO_TARGET；远端设备抛 UNSUPPORTED，均不挂载驱动也不调核心", async () => {
    const pending = createHarness();
    await pending.runtime.handle.bind(bindRequest("dsh", {
      tier: "sidebar", model: "model-a", mode: "command", nativeId: null,
    }));
    const pendingRestart = restartHarness(pending);
    const createsBefore = pending.calls.createDriver.length;
    const observesBefore = pending.calls.observe.length;
    await expect(pendingRestart.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "NO_TARGET" });
    expect(pending.calls.createDriver).toHaveLength(createsBefore);
    expect(pending.calls.observe).toHaveLength(observesBefore);
    await pendingRestart.runtime.dispose();

    const remote = createHarness();
    await remote.runtime.handle.bind(bindRequest("dsh", {
      tier: "sidebar", model: "model-a", mode: "command", nativeId: "native-dsh-1",
    }));
    remote.service.bindings.get("sess-1")!.deviceId = "remote-1";
    const remoteRestart = restartHarness(remote);
    const remoteCreatesBefore = remote.calls.createDriver.length;
    const remoteObservesBefore = remote.calls.observe.length;
    await expect(remoteRestart.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(remote.calls.createDriver).toHaveLength(remoteCreatesBefore);
    expect(remote.calls.observe).toHaveLength(remoteObservesBefore);
    await remoteRestart.runtime.dispose();
  });

  it("冷启受信 MISMATCH 只隔离己方旧代次并拒绝；普通失败不隔离且同绑定恢复后可发送", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const { runtime, service } = restartHarness(h);
    const sendBefore = h.calls.sendTurn.length;
    h.state.createDriverImpl = () => {
      throw codedError(COLD_IDENTITY_MISMATCH_CODE, "合成冷启受信不符");
    };
    const mismatched = await runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-mismatch", text: "不得投递",
    });
    expect(mismatched).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);
    expect(service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "mismatch", keepContext: false });
    expect(service.getBindingIdentity("sess-1")).toMatchObject({ fingerprint: defaultFingerprint(scopeFor("dsh")), generation: 1, broken: true });
    // Restoring the old identity cannot bypass the broken pin without an explicit new lifecycle.
    h.state.createDriverImpl = null;
    expect(await runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "after-broken", text: "仍不得投递",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendBefore);
    await runtime.dispose();

    const ordinary = createHarness();
    await ordinary.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const recovered = restartHarness(ordinary);
    const ordinarySendBefore = ordinary.calls.sendTurn.length;
    ordinary.state.createDriverImpl = () => {
      throw codedError("OFFLINE", "合成暂时不可读");
    };
    expect(await recovered.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-offline", text: "此时不发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(recovered.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    expect(recovered.service.getBindingIdentity("sess-1")).toMatchObject({ broken: false });
    ordinary.state.createDriverImpl = () => {
      throw new Error("普通异常，无结构化不符证据");
    };
    expect(await recovered.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-ordinary", text: "此时也不发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(recovered.service.getBindingIdentity("sess-1")).toMatchObject({ broken: false });
    expect(ordinary.calls.sendTurn).toHaveLength(ordinarySendBefore);
    ordinary.state.createDriverImpl = null;
    const ok = await recovered.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-recovered", text: "恢复后发送",
    });
    expect(ok.status).toBe("completed");
    expect(recovered.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    await recovered.runtime.dispose();
  });

  it("冷启晚到 MISMATCH 遇失代或新范围不隔离新代次与新 pin", async () => {
    for (const mode of ["advanced", "scope-changed"] as const) {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
      const { runtime, service } = restartHarness(h);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      h.state.createDriverImpl = async () => {
        entered.resolve(undefined);
        await gate.promise;
        throw codedError(COLD_IDENTITY_MISMATCH_CODE, "旧请求晚到的受信不符");
      };
      const sendsBefore = h.calls.sendTurn.length;
      const pending = runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `cold-late-${mode}`, text: "旧请求不得投递",
      });
      await entered.promise;
      const binding = service.bindings.get("sess-1")!;
      if (mode === "advanced") {
        binding.generation = 2;
        binding.identityPin = { fingerprint: "fp-new-generation", generation: 2, broken: false };
      } else {
        binding.profileId = "dshp-new-range";
        if (binding.identityPin) binding.identityPin.fingerprint = "fp-new-range";
      }
      gate.resolve(undefined);
      const result = await pending;
      expect(result).toEqual({ status: "rejected", reason: "generation_mismatch" });
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);
      const after = service.bindings.get("sess-1")!;
      expect(after.generation, mode).toBe(mode === "advanced" ? 2 : 1);
      expect(after.status, mode).toBe("ready");
      expect(after.identityPin?.broken === true, mode).toBe(false);
      expect(after.profileId, mode).toBe(mode === "advanced" ? scopeFor("dsh").profileId : "dshp-new-range");
      expect(after.identityPin?.fingerprint, mode).toBe(mode === "advanced" ? "fp-new-generation" : "fp-new-range");
      await runtime.dispose();
    }
  });

  it("泛 MISMATCH、错误 driver.scope 或注册期异常只拒发：不清留存、不标 broken", async () => {
    const pinnedScope = scopeFor("dsh");
    const pinnedFingerprint = defaultFingerprint(pinnedScope);

    const generic = createHarness();
    await generic.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const genericCold = restartHarness(generic);
    const genericSends = generic.calls.sendTurn.length;
    generic.state.createDriverImpl = () => {
      throw codedError("MISMATCH", "无关的泛 MISMATCH 异常");
    };
    expect(await genericCold.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "generic-mismatch", text: "不得发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(generic.calls.sendTurn).toHaveLength(genericSends);
    expect(genericCold.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    expect(genericCold.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: pinnedFingerprint, generation: 1, broken: false,
    });
    await genericCold.runtime.dispose();

    const wrongScope = createHarness();
    await wrongScope.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const wrongScopeCold = restartHarness(wrongScope);
    const wrongScopeSends = wrongScope.calls.sendTurn.length;
    wrongScope.state.driverScopeFactory = (scope) => ({ ...scope, profileId: "another-profile" });
    expect(await wrongScopeCold.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "wrong-scope", text: "不得发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(wrongScope.calls.sendTurn).toHaveLength(wrongScopeSends);
    expect(wrongScope.state.drivers.at(-1)?.closed).toBe(true);
    expect(wrongScopeCold.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    expect(wrongScopeCold.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: pinnedFingerprint, generation: 1, broken: false,
    });
    await wrongScopeCold.runtime.dispose();

    const registerFail = createHarness();
    await registerFail.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const registerCold = restartHarness(registerFail);
    const registerSends = registerFail.calls.sendTurn.length;
    registerCold.service.registerDriver = () => {
      throw codedError("MISMATCH", "注册期非身份异常");
    };
    expect(await registerCold.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "register-mismatch", text: "不得发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(registerFail.calls.sendTurn).toHaveLength(registerSends);
    expect(registerFail.state.drivers.at(-1)?.closed).toBe(true);
    expect(registerCold.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    expect(registerCold.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: pinnedFingerprint, generation: 1, broken: false,
    });
    await registerCold.runtime.dispose();
  });

  it("受信工厂返回同域非空不同摘要：发送隔离己方旧代次，observe 保留 MISMATCH 契约且不隔离", async () => {
    const pinnedFingerprint = defaultFingerprint(scopeFor("dsh"));
    const makeCreated = (scope: LinkScope, fingerprint: string, onClose: () => void) => {
      const driver: LinkDriver = {
        scope,
        capabilities: defaultDriverCapabilities(),
        list: async () => ({ targets: [], complete: true }),
        inspect: async (nativeId: string) => ({ status: "ready" as const, target: { ...scope, nativeId, title: "目标" } }),
        create: async (input: { title: string; requestId: string }) => ({ ...scope, nativeId: "created", title: input.title }),
        send: async () => ({ status: "completed" as const, reply: "合成回复", eventId: "evt-driver" }),
        observe: async () => [],
        close: async () => {
          onClose();
        },
      };
      return { driver, expectedFingerprint: fingerprint };
    };

    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const cold = restartHarness(h);
    let sendCloseCount = 0;
    h.state.createDriverImpl = (scope) => makeCreated(scope, "fp-changed-send", () => {
      sendCloseCount += 1;
    });
    const sendsBefore = h.calls.sendTurn.length;
    const result = await cold.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "digest-send", text: "不得发送",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.calls.sendTurn).toHaveLength(sendsBefore);
    expect(sendCloseCount).toBe(1);
    expect(cold.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "mismatch" });
    expect(cold.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: pinnedFingerprint, generation: 1, broken: true,
    });
    await cold.runtime.dispose();

    const h2 = createHarness();
    await h2.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const observing = restartHarness(h2);
    let observeCloseCount = 0;
    h2.state.createDriverImpl = (scope) => makeCreated(scope, "fp-changed-observe", () => {
      observeCloseCount += 1;
    });
    await expect(observing.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    expect(observeCloseCount).toBe(1);
    expect(observing.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
    expect(observing.service.getBindingIdentity("sess-1")).toMatchObject({
      fingerprint: pinnedFingerprint, generation: 1, broken: false,
    });
    await observing.runtime.dispose();
  });
});

describe("摘要原始格式校验：空白/变形坏值不当变化，也不 trim 成合格证据", () => {
  it("readCurrentFingerprint 与身份钉的空白/畸形只判不可读，不隔离清文", async () => {
    const badLiveValues: unknown[] = [
      "   ",
      "\t\r\n ",
      " fp-changed",
      "fp-changed ",
      "fp changed",
      "---",
      "fp\u0000changed",
      "a".repeat(513),
      42,
      { fingerprint: "fp-changed" },
    ];
    for (const bad of badLiveValues) {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
      const cold = restartHarness(h);
      const pinnedScope = scopeFor("dsh");
      h.state.fingerprintFn = () => bad as string | null;
      const sendsBefore = h.calls.sendTurn.length;
      const result = await cold.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `bad-live-${String(bad)}`, text: "不得发送",
      });
      expect(result, String(bad)).toEqual({ status: "rejected", reason: "driver_unavailable" });
      expect(h.calls.sendTurn, String(bad)).toHaveLength(sendsBefore);
      expect(cold.service.getBinding("sess-1"), String(bad)).toMatchObject({ generation: 1, status: "ready" });
      expect(cold.service.getBindingIdentity("sess-1"), String(bad)).toMatchObject({
        fingerprint: defaultFingerprint(pinnedScope), generation: 1, broken: false,
      });
      await cold.runtime.dispose();
    }

    const pinned = createHarness();
    await pinned.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const badPin = restartHarness(pinned);
    badPin.service.bindings.get("sess-1")!.identityPin = { fingerprint: "   ", generation: 1, broken: false };
    const sendsBefore = pinned.calls.sendTurn.length;
    const pinnedResult = await badPin.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "bad-pin", text: "不得发送",
    });
    expect(pinnedResult).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(pinned.calls.sendTurn).toHaveLength(sendsBefore);
    expect(badPin.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
  });

  it("interpretVerification 拒绝空白、带空格、控制字符和明显畸形摘要且不缓存 scope", async () => {
    const badVerifiedValues: unknown[] = [
      "   ",
      "\t\r\n ",
      " fp-a ",
      "fp a",
      "---",
      "fp\u0000a",
      "a".repeat(513),
      42,
      { fingerprint: "fp-a" },
    ];
    for (const bad of badVerifiedValues) {
      const h = createHarness();
      h.state.verifyByApp.antigravity = { kind: "ok", fingerprint: bad as string };
      const probed = await h.runtime.handle.probe({ deviceId: "local", app: "antigravity", sessionUid: "sess-1" });
      const entry = entryOf(probed, "antigravity");
      expect(entry.scope, String(bad)).toBeNull();
      expect(entry.detail, String(bad)).toMatch(/核验/);
      const catalog = await h.runtime.handle.catalog({ deviceId: "local" });
      expect(entryOf(catalog, "antigravity").scope, String(bad)).toBeNull();
      await h.runtime.dispose();
    }
  });
});

describe("同步直传解析 undefined/null 契约：仅显式 null 表示确定无", () => {
  it("resolveSendBinding：resolveSessionUid/getBinding 的 undefined→unavailable，null→null，正常直传 G1 保持", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "direct" }));
    const originalResolve = h.ports.resolveSessionUid;
    const originalGetBinding = h.service.getBinding.bind(h.service);
    try {
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({
        sessionUid: "sess-1", generation: 1, mode: "direct",
      });
      h.ports.resolveSessionUid = (() => undefined) as unknown as typeof h.ports.resolveSessionUid;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.ports.resolveSessionUid = (() => null) as unknown as typeof h.ports.resolveSessionUid;
      expect(h.runtime.resolveSendBinding("host-1")).toBeNull();
      h.ports.resolveSessionUid = originalResolve;

      h.service.getBinding = (() => undefined) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.service.getBinding = (() => null) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toBeNull();
      h.service.getBinding = (() => ({})) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      h.service.getBinding = (() => Promise.reject(codedError("BIND_DOWN", "拒绝"))) as unknown as typeof h.service.getBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({ unavailable: true });
      await new Promise<void>((resolve) => setImmediate(resolve));
      h.service.getBinding = originalGetBinding;
      expect(h.runtime.resolveSendBinding("host-1")).toEqual({
        sessionUid: "sess-1", generation: 1, mode: "direct",
      });
    } finally {
      h.ports.resolveSessionUid = originalResolve;
      h.service.getBinding = originalGetBinding;
      await h.runtime.dispose();
    }
  });

  it("sanitizeBinding：getBinding 的 undefined 视为格式无效而非空绑定；显式 null 才为空，正常等待路径与末次同步读取区分", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const originalGetBinding = h.service.getBinding.bind(h.service);
    try {
      // Waitable path: awaitable getBinding still awaits; undefined is malformed (UNKNOWN),
      // explicit null is a genuine no-binding result.
      h.service.getBinding = (async () => undefined) as unknown as typeof h.service.getBinding;
      await expect(h.runtime.handle.binding({ sessionUid: "sess-1" })).rejects.toMatchObject({ code: "UNKNOWN" });
      h.service.getBinding = (async () => null) as unknown as typeof h.service.getBinding;
      await expect(h.runtime.handle.binding({ sessionUid: "sess-1" })).resolves.toEqual({ binding: null });

      // Synchronous/awaited send precondition: undefined binding is lookup failure, not "not_bound".
      h.service.getBinding = (() => undefined) as unknown as typeof h.service.getBinding;
      const sendsBefore = h.calls.sendTurn.length;
      expect(await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "undefined-binding", text: "不得发送",
      })).toEqual({ status: "rejected", reason: "binding_lookup_failed" });
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);

      // Final synchronous snapshot sees undefined: sanitizeBinding throws -> ok:false
      // (binding_lookup_failed), never ok:true binding:null reuse of the earlier value.
      let calls = 0;
      h.service.getBinding = (function (this: unknown, sessionUid: string) {
        calls += 1;
        if (calls === 4) return undefined as never;
        return originalGetBinding(sessionUid);
      }) as unknown as typeof h.service.getBinding;
      expect(await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "final-undefined-binding", text: "不得发送",
      })).toEqual({ status: "rejected", reason: "binding_lookup_failed" });
      expect(calls).toBe(4);
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);
    } finally {
      h.service.getBinding = originalGetBinding;
      await h.runtime.dispose();
    }
  });

  it("normalizePin：undefined 身份钉视为无效（PinRead ok:false）而非空钉；显式 null 才为空，拒发且零未处理", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("dsh", { tier: "sidebar", model: "model-a", mode: "command" }));
    const originalGetBindingIdentity = h.service.getBindingIdentity.bind(h.service);
    try {
      const sendsBefore = h.calls.sendTurn.length;
      h.service.getBindingIdentity = (() => undefined) as unknown as typeof h.service.getBindingIdentity;
      expect(await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "undefined-pin", text: "不得发送",
      })).toEqual({ status: "rejected", reason: "identity_unverified" });
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);

      let calls = 0;
      h.service.getBindingIdentity = (function (this: unknown, sessionUid: string) {
        calls += 1;
        if (calls === 4) return undefined as never;
        return originalGetBindingIdentity(sessionUid);
      }) as unknown as typeof h.service.getBindingIdentity;
      expect(await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "final-undefined-pin", text: "不得发送",
      })).toEqual({ status: "rejected", reason: "identity_unverified" });
      expect(calls).toBe(4);
      expect(h.calls.sendTurn).toHaveLength(sendsBefore);
    } finally {
      h.service.getBindingIdentity = originalGetBindingIdentity;
      await h.runtime.dispose();
    }
  });
});
