/**
 * Host assembly tests for the injectable local ports (WorkBuddy / ZCode).
 *
 * Everything is synthetic and offline: temporary SQLite control databases, temporary
 * workspaces, an in-memory LocalPort and a concrete LinkDriver implementation. No real
 * application, account, credential, network, model or personal session is touched.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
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
  LinkApp,
  LinkCapabilities,
  LinkCheck,
  LinkCreateRefusal,
  LinkDiscovery,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../src/shared/agent-link.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AcpClientPoolLike,
  type AgentLinkHostAssembly,
  type AgentLinkHostEngine,
  type LocalEntry,
  type LocalPort,
} from "../src/host/agent-link-host.ts";
import {
  createLocalConnectorRegistry,
  type AgentLinkLocalConnectorsConfig,
  type LocalConnectorRegistrationConfig,
} from "../src/host/adapters/agent-link-local-connectors.ts";
import {
  inspectLocalEntry,
  safeLocalPortFailureReason,
  type LocalPortApp,
} from "../src/host/adapters/agent-link-local-ports.ts";
import {
  createSessionBridgeManager,
  resolveSessionBridgeScriptPath,
  type SessionBridgeManager,
} from "../src/host/session-bridge-manager.ts";
import {
  SESSION_BRIDGE_MCP_NAME,
  SESSION_BRIDGE_METADATA,
  buildSessionBridgePrompts,
  sessionBridgeMetadataFor,
} from "../src/host/session-bridge-metadata.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-29T00:00:00.000Z";

const ZCODE_CAPABILITIES: LinkCapabilities = {
  tiers: { sidebar: "unsupported", background: "available", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: false,
  observe: true,
};

const WORKBUDDY_CAPABILITIES: LinkCapabilities = {
  tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "available" },
  create: false,
  resume: true,
  context: false,
  observe: false,
};

let root = "";
let seedPath = "";
let dbSeq = 0;
let wsSeq = 0;
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENT_?LINK|SUPERFISH)/i.test(key)) delete process.env[key];
  }
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-local-ports-"));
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
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-local-ports-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Helpers and synthetic fixtures                                                             */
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
  return realpathSync(dir);
}

function newWorkspace(tag: string): string {
  return newDir(`ws-${tag}`);
}

function cloneCapabilities(capabilities: LinkCapabilities): LinkCapabilities {
  return {
    tiers: { ...capabilities.tiers },
    create: capabilities.create,
    resume: capabilities.resume,
    context: capabilities.context,
    observe: capabilities.observe,
    ...(capabilities.models !== undefined ? { models: [...capabilities.models] } : {}),
  };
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
  readonly warnings: string[];
  listenerCount(event: string): number;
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
    logger: { info() {}, warn(message: string) { warnings.push(message); }, error() {} },
  } as unknown as HostContextLike;
  return {
    ctx,
    handlers,
    services,
    warnings,
    listenerCount: (event) => (handlers.get(event) ?? []).length,
  };
}

function fakeDiscovery(desktopDir: string, overrides: Partial<Record<LinkApp, Partial<LinkDiscovery>>> = {}): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "workbuddy" || app === "zcode",
    executable: null,
    dataDir: app === "workbuddy" || app === "zcode" ? desktopDir : null,
    detail: `合成发现：${app}`,
    ...(overrides[app] ?? {}),
  }));
}

function entryOf(result: { entries: Array<any> }, app: LinkApp): any {
  const entry = result.entries.find((item) => item && item.app === app);
  if (!entry) throw new Error(`missing catalog entry ${app}`);
  return entry;
}

function settingRows(
  db: SqlDatabase,
  pattern: string,
): Array<{ key: string; value_json: string }> {
  const rows = db.prepare("SELECT key, value_json FROM sf_settings_kv WHERE key LIKE ?").all(pattern);
  return Array.isArray(rows) ? rows as Array<{ key: string; value_json: string }> : [];
}

function makePreSubmitRefusal(message: string): LinkCreateRefusal {
  return Object.assign(new Error(message), {
    name: "SyntheticLocalLinkCreateRefusal",
    code: "AUTHORIZATION_UNVERIFIED" as const,
    preSubmit: true as const,
    sent: false as const,
  }) as unknown as LinkCreateRefusal;
}

interface DriverBehavior {
  sendGate?: Promise<void> | null;
  sendStarted?: () => void;
  /** Simulates the target leaving its waiting state at the moment a request is accepted. */
  onSubmit?: (driver: SyntheticLinkDriver) => void;
  uncertain?: boolean;
  reply?: (text: string) => string;
}

interface InitialTarget {
  readonly nativeId: string;
  readonly title: string;
}

class SyntheticLinkDriver implements LinkDriver {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  readonly targets: LinkTarget[];
  readonly prompts: Array<{ sessionId: string; text: string; requestId: string }> = [];
  readonly createdTargets: LinkTarget[] = [];
  listCalls = 0;
  inspectCalls = 0;
  createCalls = 0;
  sendCalls = 0;
  observeCalls = 0;
  closeCalls = 0;
  closed = false;
  private closePromise: Promise<void> | null = null;
  private eventSeq = 0;
  private readonly turns = new Map<string, LinkTurn[]>();

  constructor(
    scope: LinkScope,
    capabilities: LinkCapabilities,
    private readonly behavior: DriverBehavior,
    initialTargets: readonly InitialTarget[],
    private readonly readiness: () => boolean,
  ) {
    this.scope = { ...scope };
    this.capabilities = cloneCapabilities(capabilities);
    this.targets = initialTargets.map((target) => ({
      app: scope.app,
      deviceId: scope.deviceId,
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: target.nativeId,
      title: target.title,
    }));
    for (const target of this.targets) this.turns.set(target.nativeId, []);
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    this.listCalls += 1;
    if (this.closed) throw new Error("synthetic driver closed");
    const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
    const matched = this.targets.filter((target) =>
      needle.length === 0
      || target.title.toLowerCase().includes(needle)
      || target.nativeId.toLowerCase().includes(needle));
    return { targets: matched.map((target) => ({ ...target })), complete: true };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    this.inspectCalls += 1;
    const target = this.targets.find((item) => item.nativeId === nativeId);
    // A list miss never proves deletion; unknown targets yield the conservative unknown state.
    return target ? { status: "ready", target: { ...target } } : { status: "unknown" };
  }

  async create(
    input: { title: string; requestId: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    this.createCalls += 1;
    if (this.capabilities.create !== true) {
      throw makePreSubmitRefusal("本机连接器仅允许绑定已就绪目标，不能新建会话。");
    }
    if (authorizeCreate !== undefined && authorizeCreate() !== true) {
      throw makePreSubmitRefusal("授权复核未通过，未提交新建。");
    }
    const nativeId = `${this.scope.app}-created-${this.createCalls}`;
    const target: LinkTarget = {
      app: this.scope.app,
      deviceId: this.scope.deviceId,
      profileId: this.scope.profileId,
      workspace: this.scope.workspace,
      nativeId,
      title: input.title.length > 0 ? input.title : "新对话",
    };
    this.targets.push(target);
    this.turns.set(nativeId, []);
    this.createdTargets.push(target);
    return { ...target };
  }

  async send(
    input: {
      target: LinkTarget;
      requestId: string;
      text: string;
      history: LinkTurn[];
      notes: string[];
    },
    authorizeDispatch?: () => boolean,
  ): Promise<LinkResult> {
    this.sendCalls += 1;
    this.behavior.sendStarted?.();
    if (this.behavior.sendGate) await this.behavior.sendGate;
    if (authorizeDispatch !== undefined && authorizeDispatch() !== true) {
      return { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" };
    }
    if (this.closed) return { status: "rejected", reason: "DRIVER_CLOSED" };
    if (!this.readiness()) return { status: "rejected", reason: "NOT_READY" };
    const target = this.targets.find((item) => item.nativeId === input.target.nativeId);
    if (
      !target
      || input.target.app !== this.scope.app
      || input.target.deviceId !== this.scope.deviceId
      || input.target.profileId !== this.scope.profileId
      || input.target.workspace !== this.scope.workspace
    ) {
      return { status: "rejected", reason: "TARGET_SCOPE_MISMATCH" };
    }
    if (input.history.length > 0 && this.capabilities.context !== true) {
      return { status: "rejected", reason: "CONTEXT_UNSUPPORTED" };
    }
    if (input.notes.length > 0) {
      return { status: "rejected", reason: "NOTES_UNSUPPORTED" };
    }
    this.prompts.push({ sessionId: target.nativeId, text: input.text, requestId: input.requestId });
    const reply = this.behavior.reply ? this.behavior.reply(input.text) : `回复:${input.text}`;
    const seq = ++this.eventSeq;
    const userTurn: LinkTurn = { role: "user", text: input.text, eventId: `evt-${this.scope.app}-${seq}-u` };
    const assistantTurn: LinkTurn = { role: "assistant", text: reply, eventId: `evt-${this.scope.app}-${seq}-a` };
    this.turns.set(target.nativeId, [...(this.turns.get(target.nativeId) ?? []), userTurn, assistantTurn]);
    this.behavior.onSubmit?.(this);
    if (this.behavior.uncertain) return { status: "uncertain", reason: "RESULT_UNKNOWN" };
    return { status: "completed", reply, eventId: assistantTurn.eventId };
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    this.observeCalls += 1;
    if (this.closed) throw new Error("synthetic driver closed");
    return (this.turns.get(nativeId) ?? []).map((turn) => ({ ...turn }));
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.closePromise = Promise.resolve();
    return this.closePromise;
  }
}

interface SyntheticPortOptions {
  app: LocalPortApp;
  profileId: string;
  fingerprint: string;
  capabilities: LinkCapabilities;
  detail?: string;
  initialTargets?: Record<string, InitialTarget[]>;
  /** Set false to model a port without the optional WorkBuddy pairing-code method. */
  enableInvite?: boolean;
}

class SyntheticLocalPort implements LocalPort {
  readonly app: LocalPortApp;
  profileId: string;
  fingerprint: string;
  capabilities: LinkCapabilities;
  detail: string;
  readonly initialTargets: Record<string, InitialTarget[]>;
  readonly behavior: DriverBehavior = {};
  readonly waitingWorkspaces = new Set<string>();
  readonly identityWorkspaces = new Set<string>();
  readonly drivers: SyntheticLinkDriver[] = [];
  readonly probeArgs: string[] = [];
  readonly openArgs: Array<{ scope: LinkScope; expectedFingerprint: string }> = [];
  probeCalls = 0;
  currentCalls = 0;
  identityCalls = 0;
  openCalls = 0;
  closeCalls = 0;
  closed = false;
  probeNull = false;
  probeError: unknown = undefined;
  probeRawOverride: unknown = undefined;
  disconnected = false;
  currentNull = false;
  currentError: unknown = undefined;
  openNull = false;
  openError: unknown = undefined;
  currentMutator: ((entry: LocalEntry) => LocalEntry) | null = null;
  readonly inviteArgs: string[] = [];
  inviteCalls = 0;
  inviteError: unknown = undefined;
  inviteRaw: unknown = undefined;
  inviteCode = "SYNTH-PAIR-0001";
  inviteExpiresAt = 4_102_444_800_000;
  workbuddyInvite?: (workspace: string) => Promise<{ code: string; expiresAt: number }>;
  private closePromise: Promise<void> | null = null;

  constructor(options: SyntheticPortOptions) {
    this.app = options.app;
    this.profileId = options.profileId;
    this.fingerprint = options.fingerprint;
    this.capabilities = cloneCapabilities(options.capabilities);
    this.detail = options.detail ?? "合成本机端口当前已就绪。";
    this.initialTargets = options.initialTargets ?? {};
    if (options.enableInvite !== false) {
      this.workbuddyInvite = async (workspace: string) => {
        this.inviteCalls += 1;
        this.inviteArgs.push(workspace);
        if (this.closed || this.disconnected) throw new Error("本机配对入口当前不可用。");
        if (this.inviteError !== undefined) throw this.inviteError;
        if (this.inviteRaw !== undefined) return this.inviteRaw as { code: string; expiresAt: number };
        return { code: this.inviteCode, expiresAt: this.inviteExpiresAt };
      };
    }
  }

  setConfig(patch: Partial<Pick<SyntheticLocalPort, "profileId" | "fingerprint" | "capabilities" | "detail">>): void {
    if (patch.profileId !== undefined) this.profileId = patch.profileId;
    if (patch.fingerprint !== undefined) this.fingerprint = patch.fingerprint;
    if (patch.capabilities !== undefined) this.capabilities = cloneCapabilities(patch.capabilities);
    if (patch.detail !== undefined) this.detail = patch.detail;
  }

  setWaiting(workspace: string, waiting: boolean): void {
    if (waiting) {
      this.waitingWorkspaces.add(workspace);
      this.identityWorkspaces.add(workspace);
    } else {
      this.waitingWorkspaces.delete(workspace);
    }
  }

  revokeIdentity(workspace: string): void {
    this.waitingWorkspaces.delete(workspace);
    this.identityWorkspaces.delete(workspace);
  }

  disconnect(value: boolean): void {
    this.disconnected = value;
  }

  private entry(): LocalEntry {
    return {
      profileId: this.profileId,
      fingerprint: this.fingerprint,
      capabilities: cloneCapabilities(this.capabilities),
      detail: this.detail,
    };
  }

  private entryNow(workspace: string): LocalEntry | null {
    if (this.closed || this.disconnected || this.currentNull) return null;
    if (!this.waitingWorkspaces.has(workspace)) return null;
    const raw = this.entry();
    return this.currentMutator ? this.currentMutator(raw) : raw;
  }

  async probe(workspace: string): Promise<LocalEntry | null> {
    this.probeCalls += 1;
    this.probeArgs.push(workspace);
    if (this.closed) return null;
    if (this.probeError !== undefined) throw this.probeError;
    if (this.probeNull) return null;
    if (this.probeRawOverride !== undefined) return this.probeRawOverride as LocalEntry;
    this.waitingWorkspaces.add(workspace);
    this.identityWorkspaces.add(workspace);
    return this.entry();
  }

  current(workspace: string): LocalEntry | null {
    this.currentCalls += 1;
    if (this.currentError !== undefined) throw this.currentError;
    return this.entryNow(workspace);
  }

  readIdentity(workspace: string): LocalEntry | null {
    this.identityCalls += 1;
    if (this.closed || this.disconnected) return null;
    if (!this.identityWorkspaces.has(workspace)) return null;
    return this.entry();
  }

  async open(scope: LinkScope, expectedFingerprint: string): Promise<LinkDriver | null> {
    this.openCalls += 1;
    this.openArgs.push({ scope: { ...scope }, expectedFingerprint });
    if (this.closed || this.openNull) return null;
    if (this.openError !== undefined) throw this.openError;
    const current = this.entryNow(scope.workspace);
    if (current === null) return null;
    if (
      scope.app !== this.app
      || scope.deviceId !== "local"
      || scope.profileId !== current.profileId
      || scope.workspace !== scope.workspace.trim()
    ) return null;
    if (expectedFingerprint !== current.fingerprint) return null;
    const driver = new SyntheticLinkDriver(
      scope,
      current.capabilities,
      this.behavior,
      this.initialTargets[scope.workspace] ?? [],
      () => this.entryNow(scope.workspace) !== null,
    );
    this.drivers.push(driver);
    return driver;
  }

  async close(): Promise<void> {
    this.closeCalls += 1;
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      for (const driver of this.drivers) {
        try {
          await driver.close();
        } catch {
          /* best effort */
        }
      }
    })();
    return this.closePromise;
  }
}

interface FixtureOptions {
  tag: string;
  db?: SqlDatabase;
  workspace?: string;
  sessions?: readonly SessionView[];
  ports?: Partial<Record<"workbuddy" | "zcode", LocalPort>>;
  localConnectors?: AgentLinkLocalConnectorsConfig;
  acpPool?: AcpClientPoolLike;
  discovery?: (selections: Record<string, { installDir?: string; dataDir?: string } | undefined>) => LinkDiscovery[];
}

interface HostFixture {
  readonly db: SqlDatabase;
  readonly workspace: string;
  readonly assembly: AgentLinkHostAssembly;
  readonly host: FakeHostContext;
  readonly sessions: readonly SessionView[];
}

function createFixture(options: FixtureOptions): HostFixture {
  const workspace = options.workspace ?? newWorkspace(options.tag);
  const db = options.db ?? freshDb();
  const sessions = options.sessions ?? [
    sessionView("sess-1", "host-1", workspace),
    sessionView("sess-2", "host-2", workspace),
  ];
  const host = createFakeHostContext();
  const desktopDir = join(root, "fake-desktop-domain");
  const discovery = options.discovery
    ?? (() => fakeDiscovery(desktopDir));
  const assembly = createAgentLinkHostAssembly({
    ctx: host.ctx,
    controlDb: db,
    engine: makeEngine(sessions),
    getSessionController: () => null,
    drivers: {
      discoverMetadata: async (selections) => discovery(
        selections as Record<string, { installDir?: string; dataDir?: string } | undefined>,
      ),
      ...(options.acpPool !== undefined ? { acpPool: options.acpPool } : {}),
    },
    ...(options.localConnectors !== undefined ? { localConnectors: options.localConnectors } : {}),
    ...(options.ports !== undefined ? { localPorts: options.ports } : {}),
  });
  cleanups.push(() => assembly.dispose());
  return { db, workspace, assembly, host, sessions };
}

function writeNativeProgram(dir: string, name: string, marker = "v1"): { path: string; sha256: string } {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, Buffer.concat([
    Buffer.from("MZ synthetic local connector fixture ", "utf8"),
    Buffer.from(marker, "utf8"),
    Buffer.from([0, 0, 0, 0]),
  ]));
  const real = realpathSync(file);
  return { path: real, sha256: createHash("sha256").update(readFileSync(real)).digest("hex") };
}

function registration(
  executable: string,
  sha256: string,
  serverName: string,
  configDir: string,
): LocalConnectorRegistrationConfig {
  return { executable, sha256, serverName, configDir };
}

/* ----------------------------------------------------------------------------------------- */
/* Synthetic legacy ACP pool (for explicit-config priority only)                              */
/* ----------------------------------------------------------------------------------------- */

function makeLegacyAcpPool(agentName: string, workspace: string): {
  pool: AcpClientPoolLike;
  acquires: Array<Record<string, any>>;
  closeCalls: string[];
} {
  const acquires: Array<Record<string, any>> = [];
  const closeCalls: string[] = [];
  const client: any = {
    key: "synthetic-legacy-acp-client",
    initialized: {
      protocolVersion: 1,
      agentInfo: { name: agentName, version: "1.0.0" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      authMethods: [],
    },
    permissions: { allow_once: 0, reject_once: 0, cancelled: 0 },
    async newSession(_cwd: string): Promise<string> {
      return "legacy-new-1";
    },
    async listSessions(_input: any = {}): Promise<any> {
      return {
        sessions: [{ sessionId: "legacy-native-1", cwd: workspace, title: "旧显式连接器目标", updatedAt: "v1" }],
        nextCursor: null,
      };
    },
    async loadSession(): Promise<any> {
      return { configOptions: null, replay: [] };
    },
    async refreshSession(): Promise<any> {
      return { configOptions: null, replay: [] };
    },
    async prompt(): Promise<any> {
      return { text: "旧显式回复", stopReason: "end_turn" };
    },
    async enqueuePrompt(): Promise<any> {
      return { text: "旧显式回复", stopReason: "end_turn" };
    },
    async cancel(): Promise<boolean> {
      return false;
    },
    readModel(): null {
      return null;
    },
    async setModel(): Promise<never> {
      throw new Error("synthetic legacy ACP has no model negotiation");
    },
    releaseSession(): boolean {
      return true;
    },
  };
  const pool = {
    async acquire(launch: any): Promise<any> {
      acquires.push({
        ...launch,
        args: [...(launch.args ?? [])],
        env: { ...(launch.env ?? {}) },
      });
      return client;
    },
    async close(key: string): Promise<void> {
      closeCalls.push(key);
    },
  };
  return { pool: pool as unknown as AcpClientPoolLike, acquires, closeCalls };
}

/* ----------------------------------------------------------------------------------------- */
/* Tests                                                                                     */
/* ----------------------------------------------------------------------------------------- */

describe("本机端口总装：显式探测、ZCode 新建直传、WorkBuddy 配对连接器", () => {
  it("ZCode：真实驱动新建目标、直传原文、只读旁观；WorkBuddy：仅 connector 档已配对目标", async () => {
    const workspaceZc = newWorkspace("zc-main");
    const workspaceWb = newWorkspace("wb-main");
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_main",
      fingerprint: "zfp_synthetic_main_1",
      capabilities: ZCODE_CAPABILITIES,
    });
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_main",
      fingerprint: "wfp_synthetic_main_1",
      capabilities: WORKBUDDY_CAPABILITIES,
      initialTargets: {
        [workspaceWb]: [{ nativeId: "wb-paired-1", title: "WorkBuddy 合成已配对会话" }],
      },
    });
    const f = createFixture({
      tag: "main",
      sessions: [
        sessionView("sess-zc", "host-zc", workspaceZc),
        sessionView("sess-wb", "host-wb", workspaceWb),
      ],
      ports: { zcode: zcPort, workbuddy: wbPort },
    });
    expect(f.assembly.directReady()).toBe(true);

    // Catalog is metadata-only: injecting ports never probes, opens, starts or advertises apps.
    const before = await f.assembly.runtime.handle.catalog({ deviceId: "local" });
    for (const app of ["zcode", "workbuddy"] as const) {
      const entry = entryOf(before, app);
      expect(entry.scope).toBeNull();
      expect(entry.installed).toBeNull();
      expect(entry.executable).toBeNull();
      expect(entry.dataDir).toBeNull();
      expect(entry.detail).toContain("本机连接通道");
      expect(entry.capabilities.tiers.background).not.toBe("available");
      expect(entry.capabilities.tiers.connector).not.toBe("available");
    }
    for (const port of [zcPort, wbPort]) {
      expect(port.probeCalls).toBe(0);
      expect(port.openCalls).toBe(0);
      // Catalog reads must not even query current().
      expect(port.currentCalls).toBe(0);
    }

    // Explicit ZCode probe uses the source session's canonical workspace and the port's evidence.
    const zcProbed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-zc",
    });
    const zcEntry = entryOf(zcProbed, "zcode");
    expect(zcEntry.scope).toEqual({
      app: "zcode",
      deviceId: "local",
      profileId: zcPort.profileId,
      workspace: workspaceZc,
    });
    expect(zcEntry.capabilities.tiers.background).toBe("available");
    expect(zcEntry.capabilities.create).toBe(true);
    expect(zcEntry.capabilities.observe).toBe(true);
    expect(zcEntry.capabilities.context).toBe(false);
    expect(zcPort.probeCalls).toBe(1);
    expect(zcPort.probeArgs).toEqual([workspaceZc]);
    expect(zcPort.openCalls).toBe(0);
    // Local-port proofs are not written into the legacy connector KV baseline.
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);

    const zcTargets = await f.assembly.runtime.handle.targets({
      sessionUid: "sess-zc", deviceId: "local", app: "zcode", query: "",
    });
    expect(zcTargets.complete).toBe(true);
    expect(zcTargets.targets).toEqual([]);
    expect(zcPort.openCalls).toBe(1);
    expect(zcPort.openArgs[0]).toEqual({
      scope: {
        app: "zcode", deviceId: "local", profileId: zcPort.profileId, workspace: workspaceZc,
      },
      expectedFingerprint: zcPort.fingerprint,
    });
    const zcDriver = zcPort.drivers[0]!;
    expect(zcDriver.scope).toEqual(zcPort.openArgs[0]!.scope);
    expect(zcDriver.listCalls).toBe(1);

    // Pending new target: bindForNextTurn stores intent only; the first send creates once.
    const pendingBind = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-zc",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcEntry.scope.profileId,
      workspace: zcEntry.scope.workspace,
      nativeId: null,
      title: "ZCode 合成新会话",
      tier: "background",
      mode: "direct",
      keepContext: false,
    });
    expect(pendingBind.binding).toMatchObject({
      app: "zcode",
      profileId: zcPort.profileId,
      workspace: workspaceZc,
      nativeId: null,
      tier: "background",
      mode: "direct",
      generation: 1,
      status: "pending",
    });
    expect(zcDriver.createCalls).toBe(0);
    expect(zcDriver.prompts).toHaveLength(0);

    const originalZc = "  ZCode 原文\r\n第二行 😀 `code`  \n";
    const zcSent = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-zc", generation: 1, requestId: "zc-direct-1", text: originalZc,
    });
    expect(zcSent).toMatchObject({ status: "completed", reply: `回复:${originalZc}` });
    expect(zcDriver.createCalls).toBe(1);
    expect(zcDriver.createdTargets).toHaveLength(1);
    expect(zcDriver.prompts).toEqual([
      { sessionId: zcDriver.createdTargets[0]!.nativeId, text: originalZc, requestId: "zc-direct-1" },
    ]);
    const zcBindingAfterSend = (await f.assembly.runtime.handle.binding({ sessionUid: "sess-zc" })).binding!;
    expect(zcBindingAfterSend.nativeId).toBe(zcDriver.createdTargets[0]!.nativeId);
    expect(zcBindingAfterSend.status).toBe("ready");

    // Read-only observation goes through the same real LinkDriver and never prompts again.
    const zcObserved = await f.assembly.runtime.handle.observe({
      sessionUid: "sess-zc", expectedGeneration: zcBindingAfterSend.generation,
    });
    expect(zcObserved.turns.map((turn) => ({ role: turn.role, text: turn.text }))).toEqual([
      { role: "user", text: originalZc },
      { role: "assistant", text: `回复:${originalZc}` },
    ]);
    expect(new Set(zcObserved.turns.map((turn) => turn.eventId)).size).toBe(2);
    expect(zcDriver.observeCalls).toBe(1);
    expect(zcDriver.prompts).toHaveLength(1);

    // WorkBuddy is a paired connector-tier target: probe, list, bind, direct send, no observe.
    const wbProbed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-wb",
    });
    const wbEntry = entryOf(wbProbed, "workbuddy");
    expect(wbEntry.scope).toEqual({
      app: "workbuddy",
      deviceId: "local",
      profileId: wbPort.profileId,
      workspace: workspaceWb,
    });
    expect(wbEntry.capabilities.tiers.connector).toBe("available");
    expect(wbEntry.capabilities.tiers.background).toBe("unsupported");
    expect(wbEntry.capabilities.create).toBe(false);
    expect(wbEntry.capabilities.context).toBe(false);
    expect(wbEntry.capabilities.observe).toBe(false);
    expect(wbPort.probeCalls).toBe(1);
    expect(wbPort.probeArgs).toEqual([workspaceWb]);

    // Wrong tier is refused from the driver's declared capabilities, not a hardcoded allow-list.
    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-wb",
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: wbEntry.scope.profileId,
      workspace: wbEntry.scope.workspace,
      nativeId: "wb-paired-1",
      title: "错误档位目标",
      tier: "background",
      mode: "direct",
      keepContext: false,
    })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-wb" })).binding).toBeNull();
    const wbDriver = wbPort.drivers[0]!;
    expect(wbDriver.inspectCalls).toBe(0);

    const wbTargets = await f.assembly.runtime.handle.targets({
      sessionUid: "sess-wb", deviceId: "local", app: "workbuddy", query: "配对",
    });
    expect(wbTargets.complete).toBe(true);
    expect(wbTargets.targets.map((target) => target.nativeId)).toEqual(["wb-paired-1"]);
    expect(wbTargets.targets[0]).toMatchObject({
      app: "workbuddy",
      deviceId: "local",
      profileId: wbPort.profileId,
      workspace: workspaceWb,
      title: "WorkBuddy 合成已配对会话",
    });
    expect(wbDriver.listCalls).toBeGreaterThanOrEqual(1);

    const wbBind = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-wb",
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: wbEntry.scope.profileId,
      workspace: wbEntry.scope.workspace,
      nativeId: "wb-paired-1",
      title: "WorkBuddy 合成已配对会话",
      tier: "connector",
      mode: "direct",
      keepContext: false,
    });
    expect(wbBind.binding).toMatchObject({
      app: "workbuddy",
      nativeId: "wb-paired-1",
      tier: "connector",
      mode: "direct",
      generation: 1,
      status: "ready",
      profileId: wbPort.profileId,
      workspace: workspaceWb,
    });
    expect(wbDriver.createCalls).toBe(0);
    expect(wbDriver.prompts).toHaveLength(0);

    const originalWb = "  WorkBuddy 配对原文\n保留空白 😀  ";
    const wbSent = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-direct-1", text: originalWb,
    });
    expect(wbSent).toMatchObject({ status: "completed", reply: `回复:${originalWb}` });
    expect(wbDriver.createCalls).toBe(0);
    expect(wbDriver.prompts).toEqual([
      { sessionId: "wb-paired-1", text: originalWb, requestId: "wb-direct-1" },
    ]);

    // Unsupported observe is refused explicitly; the driver's observe method is never called.
    await expect(f.assembly.runtime.handle.observe({
      sessionUid: "sess-wb", expectedGeneration: 1,
    })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(wbDriver.observeCalls).toBe(0);
    expect(wbDriver.prompts).toHaveLength(1);
  });

  it("探针未就绪/握手畸形/故障均不标已通、不打开驱动、不保存基线，诊断不泄漏原始异常或一次性码", async () => {
    const workspace = newWorkspace("not-ready");
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_not_ready",
      fingerprint: "zfp_not_ready_1",
      capabilities: ZCODE_CAPABILITIES,
    });
    const f = createFixture({
      tag: "not-ready",
      workspace,
      sessions: [sessionView("sess-1", "host-1", workspace)],
      ports: { zcode: zcPort },
    });

    // Before explicit probe: catalog stays unverified and both listing and bind refuse without probing.
    const catalog0 = await f.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    expect(entryOf(catalog0, "zcode").scope).toBeNull();
    expect(entryOf(catalog0, "zcode").capabilities.tiers.background).not.toBe("available");
    await expect(f.assembly.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "zcode", query: "",
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcPort.profileId,
      workspace,
      nativeId: null,
      title: "未探测不得绑定",
      tier: "background",
      mode: "direct",
      keepContext: false,
    })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(zcPort.probeCalls).toBe(0);
    expect(zcPort.openCalls).toBe(0);

    // Null probe result: conservative detail and no open.
    zcPort.probeNull = true;
    const nullProbe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    expect(entryOf(nullProbe, "zcode").scope).toBeNull();
    expect(entryOf(nullProbe, "zcode").detail).toContain("未发现可用状态");
    expect(entryOf(nullProbe, "zcode").capabilities.tiers.background).not.toBe("available");
    expect(zcPort.openCalls).toBe(0);

    // A port error with a one-time code may keep its concise Chinese reason, never the code.
    zcPort.probeNull = false;
    zcPort.probeError = new Error(
      "尚未配对。请由本人在 SuperFish 点击生成配对码，再在 WorkBuddy 专用会话中调用 workbuddy_pair。"
      + "不要输入配对码 ABCD-EFGH-IJKL。",
    );
    const codedProbe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const codedEntry = entryOf(codedProbe, "zcode");
    expect(codedEntry.scope).toBeNull();
    expect(codedEntry.detail).toContain("尚未配对");
    expect(codedEntry.detail).toContain("SuperFish");
    expect(codedEntry.detail).toContain("WorkBuddy");
    expect(codedEntry.detail).toContain("workbuddy_pair");
    expect(codedEntry.detail).not.toContain("ABCD-EFGH-IJKL");
    expect(codedEntry.detail).not.toContain("ABCD");

    // Raw technical exceptions/stacks are replaced by fixed Chinese copy and never forwarded.
    zcPort.probeError = new Error("boom at C:\\secret\\token.js:12:3\n    at stack frame");
    const rawProbe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const rawEntry = entryOf(rawProbe, "zcode");
    expect(rawEntry.scope).toBeNull();
    expect(rawEntry.detail).toContain("本机连接通道探测失败");
    for (const forbidden of ["boom", "secret", "token.js", "stack frame"]) {
      expect(rawEntry.detail).not.toContain(forbidden);
    }

    // Malformed or no-available-tier handshake is rejected before any current/open call.
    zcPort.probeError = undefined;
    const baseCapabilities = {
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "unsupported" },
      create: false,
      resume: false,
      context: false,
      observe: false,
    };
    const malformedCases: Array<{ raw: unknown; expected: RegExp }> = [
      {
        raw: { profileId: "zcp_x", fingerprint: "", capabilities: ZCODE_CAPABILITIES, detail: "坏摘要" },
        expected: /摘要/,
      },
      {
        raw: { profileId: "", fingerprint: "zfp_x", capabilities: ZCODE_CAPABILITIES, detail: "坏配置域" },
        expected: /配置域标识/,
      },
      {
        raw: { profileId: "zcp_x", fingerprint: "zfp_x", capabilities: { tiers: [] }, detail: "坏能力" },
        expected: /能力描述/,
      },
      {
        raw: { profileId: "zcp_x", fingerprint: "zfp_x", capabilities: baseCapabilities, detail: "无可用档位" },
        expected: /未声明任何可用能力档位/,
      },
    ];
    const openBeforeMalformed = zcPort.openCalls;
    for (const item of malformedCases) {
      zcPort.probeRawOverride = item.raw;
      const malformed = await f.assembly.runtime.handle.probe({
        deviceId: "local", app: "zcode", sessionUid: "sess-1",
      });
      const entry = entryOf(malformed, "zcode");
      expect(entry.scope).toBeNull();
      expect(entry.detail).toMatch(item.expected);
      expect(entry.capabilities.tiers.background).not.toBe("available");
    }
    expect(zcPort.openCalls).toBe(openBeforeMalformed);

    // Valid probe return but current() cannot confirm it: verification must fail closed.
    zcPort.probeRawOverride = undefined;
    zcPort.currentNull = true;
    const unconfirmed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const unconfirmedEntry = entryOf(unconfirmed, "zcode");
    expect(unconfirmedEntry.scope).toBeNull();
    expect(unconfirmedEntry.detail).toContain("握手后未能保持可用状态");
    expect(zcPort.openCalls).toBe(openBeforeMalformed);
    zcPort.currentNull = false;

    // Hand-entered executable/data directory corrections cannot mix into the injected-port route.
    const probeCallsBeforeCorrection = zcPort.probeCalls;
    for (const correction of [
      { executable: join(workspace, "ZCode.exe") },
      { dataDir: workspace },
    ]) {
      await expect(f.assembly.runtime.handle.probe({
        deviceId: "local", app: "zcode", sessionUid: "sess-1", ...correction,
      })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(zcPort.probeCalls).toBe(probeCallsBeforeCorrection);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);

    // Explicit success after the failures: only then is scope/capability recorded.
    const success = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const successEntry = entryOf(success, "zcode");
    expect(successEntry.scope).toEqual({
      app: "zcode", deviceId: "local", profileId: zcPort.profileId, workspace,
    });
    expect(successEntry.capabilities).toEqual(ZCODE_CAPABILITIES);
    expect(zcPort.probeCalls).toBe(probeCallsBeforeCorrection + 1);
    // No local-port fingerprint KV proof is invented; the legacy baseline stays untouched.
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    // And the diagnostic type checker itself never upgrades incomplete evidence.
    expect(inspectLocalEntry({ profileId: "", fingerprint: "x", capabilities: {}, detail: "" }).ok).toBe(false);
  });
});

describe("配置/身份变化、断线与重连", () => {
  it("断线仅拒发并保留绑定，重连可续发；随后指纹变化立即隔离并清文", async () => {
    const workspace = newWorkspace("zc-lifecycle");
    const zcCaps: LinkCapabilities = { ...ZCODE_CAPABILITIES, context: true };
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_lifecycle",
      fingerprint: "zfp_synthetic_lifecycle_1",
      capabilities: zcCaps,
      initialTargets: {
        [workspace]: [{ nativeId: "zc-one", title: "ZCode 生命周期目标" }],
      },
    });
    const f = createFixture({
      tag: "zc-lifecycle",
      workspace,
      sessions: [sessionView("sess-1", "host-1", workspace)],
      ports: { zcode: zcPort },
    });
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const scope = entryOf(probed, "zcode").scope!;
    await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "zc-one",
      title: "ZCode 生命周期目标",
      tier: "background",
      mode: "direct",
      keepContext: true,
    });
    const driver = zcPort.drivers[0]!;
    const first = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "life-1", text: "生命周期第一轮",
    });
    expect(first).toMatchObject({ status: "completed", reply: "回复:生命周期第一轮" });
    const retainedAfterFirst = (f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedAfterFirst).toBeGreaterThanOrEqual(2);
    const pinBefore = f.assembly.service.getBindingIdentity("sess-1");

    // Disconnect: identity and readiness are unreadable; catalog drops verified scope and send rejects.
    zcPort.disconnect(true);
    const catalogDown = await f.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    const downEntry = entryOf(catalogDown, "zcode");
    expect(downEntry.scope).toBeNull();
    expect(downEntry.capabilities.tiers.background).not.toBe("available");
    const sendsBeforeDown = driver.sendCalls;
    const down = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "life-down", text: "断线不得投递",
    });
    expect(down).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(driver.sendCalls).toBe(sendsBeforeDown);
    expect(f.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "ready", generation: 1, keepContext: true,
    });
    expect(f.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    expect((f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBe(retainedAfterFirst);

    // Reconnect with unchanged identity: stored driver may resume and a new turn completes.
    zcPort.disconnect(false);
    const resumed = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "life-resume", text: "重连后的原文",
    });
    expect(resumed).toMatchObject({ status: "completed", reply: "回复:重连后的原文" });
    expect(driver.prompts.map((prompt) => prompt.text)).toEqual(["生命周期第一轮", "重连后的原文"]);
    expect(f.assembly.service.getBinding("sess-1")).toMatchObject({ status: "ready", generation: 1 });
    const retainedAfterResume = (f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedAfterResume).toBeGreaterThan(retainedAfterFirst);

    // Fingerprint/config change: rejected and quarantined before the driver is entered again.
    const sendsBeforeChange = driver.sendCalls;
    zcPort.setConfig({ fingerprint: "zfp_synthetic_lifecycle_2" });
    const changed = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "life-changed", text: "配置变更不得投递",
    });
    expect(changed).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(driver.sendCalls).toBe(sendsBeforeChange);
    expect(driver.prompts).toHaveLength(2);
    expect(f.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false,
    });
    expect(f.assembly.service.getBindingIdentity("sess-1")).toMatchObject({
      generation: 1, broken: true,
    });
    expect((f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBe(0);
  });

  it("配置域 profileId 变化拒发但不偷偷改写原绑定摘要与留存", async () => {
    const workspace = newWorkspace("zc-profile-change");
    const zcCaps: LinkCapabilities = { ...ZCODE_CAPABILITIES, context: true };
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_profile_old",
      fingerprint: "zfp_synthetic_profile_1",
      capabilities: zcCaps,
      initialTargets: {
        [workspace]: [{ nativeId: "zc-one", title: "ZCode 配置域目标" }],
      },
    });
    const f = createFixture({
      tag: "zc-profile-change",
      workspace,
      sessions: [
        sessionView("sess-1", "host-1", workspace),
        sessionView("sess-2", "host-2", workspace),
      ],
      ports: { zcode: zcPort },
    });
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const scope = entryOf(probed, "zcode").scope!;
    await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "zc-one",
      title: "ZCode 配置域目标",
      tier: "background",
      mode: "direct",
      keepContext: true,
    });
    const driver = zcPort.drivers[0]!;
    const first = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "profile-1", text: "旧配置域上下文",
    });
    expect(first).toMatchObject({ status: "completed", reply: "回复:旧配置域上下文" });
    const pinBefore = f.assembly.service.getBindingIdentity("sess-1");
    const bindingBefore = f.assembly.service.getBinding("sess-1");
    const retainedBefore = (f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedBefore).toBeGreaterThanOrEqual(2);

    zcPort.setConfig({ profileId: "zcp_synthetic_profile_new" });
    const sendsBefore = driver.sendCalls;
    const refused = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "profile-new", text: "换配置域不得投递",
    });
    expect(refused).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(driver.sendCalls).toBe(sendsBefore);
    expect(driver.prompts).toHaveLength(1);
    expect(f.assembly.service.getBinding("sess-1")).toEqual(bindingBefore);
    expect(f.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    expect((f.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBe(retainedBefore);

    // Explicit reprobe reports only the new scope/profile; it does not rewrite the old binding.
    const reprobed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-2",
    });
    expect(entryOf(reprobed, "zcode").scope).toEqual({
      app: "zcode", deviceId: "local", profileId: "zcp_synthetic_profile_new", workspace,
    });
    expect(f.assembly.service.getBinding("sess-1")).toEqual(bindingBefore);
    expect(f.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
  });
});

describe("冷启动/重启：不自动探测或发信，重探后同身份可续，换摘要不得复用旧绑定", () => {
  it("冷启无 current/identity 时只拒发；显式重探后原绑定可续；摘要变化后隔离旧代次", async () => {
    const workspace = newWorkspace("zc-restart");
    const db = freshDb();
    const sessions = [sessionView("sess-1", "host-1", workspace)];
    const zcCaps: LinkCapabilities = { ...ZCODE_CAPABILITIES, context: true };
    const initialTargets = {
      [workspace]: [{ nativeId: "zc-one", title: "ZCode 重启目标" }],
    };

    // Boot 1: explicit probe, bind, send and retain context.
    const port1 = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_restart",
      fingerprint: "zfp_synthetic_restart_1",
      capabilities: zcCaps,
      initialTargets,
    });
    const first = createFixture({
      tag: "zc-restart-1", db, workspace, sessions, ports: { zcode: port1 },
    });
    const probed1 = await first.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const scope1 = entryOf(probed1, "zcode").scope!;
    await first.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: scope1.profileId,
      workspace: scope1.workspace,
      nativeId: "zc-one",
      title: "ZCode 重启目标",
      tier: "background",
      mode: "direct",
      keepContext: true,
    });
    const sent1 = await first.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "restart-1", text: "重启前上下文",
    });
    expect(sent1).toMatchObject({ status: "completed", reply: "回复:重启前上下文" });
    const bindingBefore = first.assembly.service.getBinding("sess-1");
    const pinBefore = first.assembly.service.getBindingIdentity("sess-1");
    expect(pinBefore).toMatchObject({
      fingerprint: port1.fingerprint, generation: 1, broken: false,
    });
    const retainedBefore = (db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count;
    expect(retainedBefore).toBeGreaterThanOrEqual(2);
    expect(bindingBefore).toMatchObject({
      status: "ready", app: "zcode", profileId: port1.profileId, workspace, nativeId: "zc-one",
    });
    await first.assembly.dispose();
    expect(port1.closed).toBe(true);

    // Boot 2: fresh process has no handshake yet. Cold start must refuse without probing or opening.
    const port2 = new SyntheticLocalPort({
      app: "zcode",
      profileId: port1.profileId,
      fingerprint: port1.fingerprint,
      capabilities: zcCaps,
      initialTargets,
    });
    const second = createFixture({
      tag: "zc-restart-2", db, workspace, sessions, ports: { zcode: port2 },
    });
    expect(port2.probeCalls + port2.currentCalls + port2.identityCalls + port2.openCalls).toBe(0);
    const catalogCold = await second.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    const coldEntry = entryOf(catalogCold, "zcode");
    expect(coldEntry.scope).toBeNull();
    expect(coldEntry.capabilities.tiers.background).not.toBe("available");
    expect(port2.probeCalls + port2.currentCalls + port2.identityCalls + port2.openCalls).toBe(0);
    const cold = await second.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "restart-cold", text: "冷启动不得偷偷探测发信",
    });
    expect(cold).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(port2.probeCalls).toBe(0);
    expect(port2.openCalls).toBe(0);
    expect(port2.drivers).toHaveLength(0);
    expect(second.assembly.service.getBinding("sess-1")).toEqual(bindingBefore);
    expect(second.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    expect((db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBe(retainedBefore);

    // Explicit probe makes the same identity current; the persisted binding may send again.
    const reprobed = await second.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    expect(entryOf(reprobed, "zcode").scope).toEqual(scope1);
    expect(port2.probeCalls).toBe(1);
    const sent2 = await second.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "restart-2", text: "重探后续聊",
    });
    expect(sent2).toMatchObject({ status: "completed", reply: "回复:重探后续聊" });
    expect(port2.openCalls).toBe(1);
    expect(port2.drivers[0]!.prompts.map((prompt) => prompt.text)).toEqual(["重探后续聊"]);
    expect(second.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    expect((db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBeGreaterThan(retainedBefore);
    await second.assembly.dispose();

    // Boot 3: changed fingerprint. Cold start still refuses; after explicit reprobe the old pin
    // is positively mismatched and quarantined, never silently replaced or sent.
    const port3 = new SyntheticLocalPort({
      app: "zcode",
      profileId: port1.profileId,
      fingerprint: "zfp_synthetic_restart_changed_2",
      capabilities: zcCaps,
      initialTargets,
    });
    const third = createFixture({
      tag: "zc-restart-3", db, workspace, sessions, ports: { zcode: port3 },
    });
    const coldChanged = await third.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "restart-changed-cold", text: "换摘要冷启不得探测",
    });
    expect(coldChanged).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(port3.probeCalls).toBe(0);
    expect(port3.openCalls).toBe(0);
    expect(third.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    const probed3 = await third.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    expect(entryOf(probed3, "zcode").scope).toEqual({
      app: "zcode", deviceId: "local", profileId: port1.profileId, workspace,
    });
    // Re-probe reports the new fingerprint to new consent, but the old binding still has its pin.
    expect(third.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "ready", profileId: port1.profileId, workspace, nativeId: "zc-one",
    });
    expect(third.assembly.service.getBindingIdentity("sess-1")).toEqual(pinBefore);
    const changed = await third.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "restart-changed", text: "换摘要不得投递",
    });
    expect(changed).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(port3.openCalls).toBe(0);
    expect(third.assembly.service.getBinding("sess-1")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false,
    });
    expect(third.assembly.service.getBindingIdentity("sess-1")).toEqual({
      ...pinBefore!, broken: true,
    });
    expect((db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get() as { count: number }).count).toBe(0);
  });
});

describe("授权复核与销毁", () => {
  it("异步等待后撤权不派发；销毁幂等关闭驱动与端口，运行时关闭后拒绝访问", async () => {
    const workspace = newWorkspace("auth-dispose");
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_auth",
      fingerprint: "zfp_synthetic_auth_1",
      capabilities: ZCODE_CAPABILITIES,
      initialTargets: {
        [workspace]: [{ nativeId: "zc-one", title: "ZCode 授权目标" }],
      },
    });
    const f = createFixture({
      tag: "auth-dispose",
      workspace,
      sessions: [sessionView("sess-1", "host-1", workspace)],
      ports: { zcode: zcPort },
    });
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const scope = entryOf(probed, "zcode").scope!;
    await f.assembly.runtime.handle.bind({
      sessionUid: "sess-1",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "zc-one",
      title: "ZCode 授权目标",
      tier: "background",
      mode: "direct",
      keepContext: false,
    });
    const driver = zcPort.drivers[0]!;

    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    zcPort.behavior.sendGate = gate;
    zcPort.behavior.sendStarted = markStarted;
    const pendingSend = f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "auth-race-1", text: "撤权后不得派发",
    });
    await started;
    const unbound = await f.assembly.runtime.handle.unbind({
      sessionUid: "sess-1", expectedGeneration: 1,
    });
    expect(unbound.binding).toBeNull();
    releaseGate();
    const raced = await pendingSend;
    // The service may conservatively settle a late in-flight result as uncertain after unbind;
    // either way nothing was submitted and the binding is gone.
    expect(["rejected", "uncertain"]).toContain(raced.status);
    expect(driver.prompts).toHaveLength(0);
    expect(driver.sendCalls).toBe(1);
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toBeNull();

    await f.assembly.dispose();
    await f.assembly.dispose();
    expect(zcPort.closed).toBe(true);
    expect(zcPort.closeCalls).toBe(1);
    expect(driver.closed).toBe(true);
    expect(driver.closeCalls).toBeGreaterThanOrEqual(1);
    expect(f.host.listenerCount("agent/pre-step")).toBe(0);
    expect(f.host.listenerCount("workspace/session-deleted")).toBe(0);
    expect(f.assembly.runtime.closed).toBe(true);
    await expect(f.assembly.runtime.handle.catalog({ deviceId: "local" })).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    const afterDispose = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "auth-after-dispose", text: "销毁后不得投递",
    });
    expect(afterDispose).toEqual({ status: "rejected", reason: "closed" });
    expect(driver.prompts).toHaveLength(0);
    expect(zcPort.current(workspace)).toBeNull();
    expect(zcPort.readIdentity(workspace)).toBeNull();
  });

  it("未探测使用的端口也会在销毁时关闭且幂等；畸形/不完整注入端口被忽略并记录告警", async () => {
    const workspace = newWorkspace("dispose-unused");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_unused",
      fingerprint: "wfp_synthetic_unused",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const badPort = { probe: async () => null } as unknown as LocalPort;
    const f = createFixture({
      tag: "dispose-unused",
      workspace,
      sessions: [sessionView("sess-1", "host-1", workspace)],
      ports: { workbuddy: wbPort, zcode: badPort },
    });
    expect(wbPort.probeCalls + wbPort.openCalls).toBe(0);
    expect(f.host.warnings.some((message) => message.includes("incomplete local port entry (zcode)"))).toBe(true);
    const catalog = await f.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    expect(entryOf(catalog, "workbuddy").scope).toBeNull();
    expect(entryOf(catalog, "zcode").scope).toBeNull();
    await f.assembly.dispose();
    await f.assembly.dispose();
    expect(wbPort.closed).toBe(true);
    expect(wbPort.closeCalls).toBe(1);
  });
});

describe("旧显式连接器优先与路径隔离", () => {
  it("ready/restricted 旧配置时注入端口不被探测、查询或打开；目录与探测仍走旧显式连接器", async () => {
    const workspace = newWorkspace("legacy-priority");
    const dir = newDir("legacy-fixtures");
    const wbExe = writeNativeProgram(dir, "codebuddy.exe", "legacy-wb");
    const zcExe = writeNativeProgram(dir, "zcode-acp-connector.exe", "legacy-zc");
    const configDirWb = newDir("legacy-config-wb");
    const configDirZc = newDir("legacy-config-zc");
    const config: AgentLinkLocalConnectorsConfig = {
      workbuddy: registration(wbExe.path, wbExe.sha256, "legacy-wb-acp", configDirWb),
      zcode: registration(zcExe.path, "0".repeat(64), "legacy-zc-acp", configDirZc),
    };
    const registry = createLocalConnectorRegistry(config);
    const oldWbProfile = registry.profileIdFor(registry.evaluate("workbuddy").connector!);
    expect(registry.evaluate("zcode").state).toBe("restricted");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_injected_should_not_use",
      fingerprint: "wfp_injected_priority",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_injected_should_not_use",
      fingerprint: "zfp_injected_priority",
      capabilities: ZCODE_CAPABILITIES,
    });
    const legacy = makeLegacyAcpPool("legacy-wb-acp", workspace);
    const f = createFixture({
      tag: "legacy-priority",
      workspace,
      sessions: [sessionView("sess-1", "host-1", workspace)],
      localConnectors: config,
      acpPool: legacy.pool,
      ports: { workbuddy: wbPort, zcode: zcPort },
    });

    const catalog0 = await f.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    const wb0 = entryOf(catalog0, "workbuddy");
    const zc0 = entryOf(catalog0, "zcode");
    expect(wb0.scope).toBeNull();
    expect(wb0.installed).toBe(true);
    expect(wb0.executable).toBe(wbExe.path);
    expect(wb0.detail).toContain("已登记独立后台连接器");
    expect(wb0.detail).not.toContain("本机连接通道");
    expect(zc0.scope).toBeNull();
    expect(zc0.capabilities.tiers.background).toBe("setup");
    expect(zc0.detail).toMatch(/受限|摘要/);
    for (const port of [wbPort, zcPort]) {
      expect(port.probeCalls).toBe(0);
      expect(port.currentCalls).toBe(0);
      expect(port.identityCalls).toBe(0);
      expect(port.openCalls).toBe(0);
    }

    const wbProbe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-1",
    });
    const wb1 = entryOf(wbProbe, "workbuddy");
    expect(wb1.scope).not.toBeNull();
    expect(wb1.scope.profileId).toBe(oldWbProfile);
    expect(wb1.scope.profileId).not.toBe(wbPort.profileId);
    expect(wb1.detail).toContain("已登记独立后台连接器");
    expect(wb1.capabilities.tiers.background).toBe("available");
    expect(legacy.acquires.length).toBeGreaterThanOrEqual(1);
    expect(legacy.acquires.every((launch) => launch.command === wbExe.path)).toBe(true);
    expect(wbPort.probeCalls).toBe(0);
    expect(wbPort.currentCalls).toBe(0);
    expect(wbPort.identityCalls).toBe(0);
    expect(wbPort.openCalls).toBe(0);

    const zcProbe = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-1",
    });
    const zc1 = entryOf(zcProbe, "zcode");
    expect(zc1.scope).toBeNull();
    expect(zc1.capabilities.tiers.background).not.toBe("available");
    expect(zc1.detail).toMatch(/受限|摘要/);
    expect(zcPort.probeCalls).toBe(0);
    expect(zcPort.currentCalls).toBe(0);
    expect(zcPort.identityCalls).toBe(0);
    expect(zcPort.openCalls).toBe(0);
    expect(legacy.acquires.every((launch) => launch.command === wbExe.path)).toBe(true);
  });
});

describe("工作区与设备隔离", () => {
  it("按源会话 canonical 工作区探测并打开独立驱动；未探测工作区与远端设备不借用本机端口", async () => {
    const workspaceA = newWorkspace("iso-a");
    const workspaceB = newWorkspace("iso-b");
    const workspaceC = newWorkspace("iso-c");
    const zcPort = new SyntheticLocalPort({
      app: "zcode",
      profileId: "zcp_synthetic_iso",
      fingerprint: "zfp_synthetic_iso",
      capabilities: ZCODE_CAPABILITIES,
      initialTargets: {
        [workspaceA]: [{ nativeId: "zc-a", title: "A 区目标" }],
        [workspaceB]: [{ nativeId: "zc-b", title: "B 区目标" }],
      },
    });
    const f = createFixture({
      tag: "iso",
      workspace: workspaceA,
      sessions: [
        sessionView("sess-a", "host-a", workspaceA),
        sessionView("sess-b", "host-b", workspaceB),
        sessionView("sess-c", "host-c", workspaceC),
      ],
      ports: { zcode: zcPort },
    });

    const probeA = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-a",
    });
    expect(entryOf(probeA, "zcode").scope).toEqual({
      app: "zcode", deviceId: "local", profileId: zcPort.profileId, workspace: workspaceA,
    });
    const probeB = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "zcode", sessionUid: "sess-b",
    });
    expect(entryOf(probeB, "zcode").scope).toEqual({
      app: "zcode", deviceId: "local", profileId: zcPort.profileId, workspace: workspaceB,
    });
    expect(zcPort.probeArgs).toEqual([workspaceA, workspaceB]);
    expect(zcPort.probeCalls).toBe(2);

    const bindA = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-a",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcPort.profileId,
      workspace: workspaceA,
      nativeId: "zc-a",
      title: "A 区目标",
      tier: "background",
      mode: "direct",
      keepContext: false,
    });
    expect(bindA.binding).toMatchObject({ workspace: workspaceA, nativeId: "zc-a", generation: 1, status: "ready" });
    const bindB = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-b",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcPort.profileId,
      workspace: workspaceB,
      nativeId: "zc-b",
      title: "B 区目标",
      tier: "background",
      mode: "direct",
      keepContext: false,
    });
    expect(bindB.binding).toMatchObject({ workspace: workspaceB, nativeId: "zc-b", generation: 1, status: "ready" });
    expect(zcPort.openCalls).toBe(2);
    expect(zcPort.drivers).toHaveLength(2);
    const driverA = zcPort.drivers.find((driver) => driver.scope.workspace === workspaceA)!;
    const driverB = zcPort.drivers.find((driver) => driver.scope.workspace === workspaceB)!;
    expect(driverA).toBeDefined();
    expect(driverB).toBeDefined();
    expect(driverA).not.toBe(driverB);
    expect(zcPort.openArgs.map((item) => item.scope.workspace)).toEqual([workspaceA, workspaceB]);
    expect(zcPort.openArgs.every((item) => item.scope.deviceId === "local")).toBe(true);

    const sendA = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-a", generation: 1, requestId: "iso-a-1", text: "来自 A 工作区的原文",
    });
    const sendB = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-b", generation: 1, requestId: "iso-b-1", text: "来自 B 工作区的原文",
    });
    expect(sendA).toMatchObject({ status: "completed", reply: "回复:来自 A 工作区的原文" });
    expect(sendB).toMatchObject({ status: "completed", reply: "回复:来自 B 工作区的原文" });
    expect(driverA.prompts.map((prompt) => prompt.text)).toEqual(["来自 A 工作区的原文"]);
    expect(driverB.prompts.map((prompt) => prompt.text)).toEqual(["来自 B 工作区的原文"]);
    expect(driverA.targets.every((target) => target.workspace === workspaceA)).toBe(true);
    expect(driverB.targets.every((target) => target.workspace === workspaceB)).toBe(true);

    // Remote devices never fall back to a local port.
    const probesBeforeRemote = zcPort.probeCalls;
    await expect(f.assembly.runtime.handle.probe({
      deviceId: "remote-device-9", app: "zcode", sessionUid: "sess-a",
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(zcPort.probeCalls).toBe(probesBeforeRemote);
    expect(zcPort.openCalls).toBe(2);

    // A valid source workspace that was never probed cannot derive a domain or open a driver.
    await expect(f.assembly.runtime.handle.bind({
      sessionUid: "sess-c",
      expectedGeneration: null,
      deviceId: "local",
      app: "zcode",
      profileId: zcPort.profileId,
      workspace: workspaceC,
      nativeId: "zc-c",
      title: "未探测工作区",
      tier: "background",
      mode: "direct",
      keepContext: false,
    })).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(zcPort.openCalls).toBe(2);
    expect(zcPort.openArgs.some((item) => item.scope.workspace === workspaceC)).toBe(false);
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-c" })).binding).toBeNull();
  });
});

describe("WorkBuddy 领取等待消失后的身份回读", () => {
  it("send 后 current 变 null 仍以同身份返回正确回执；同身份不复投，身份变更立即拒绝", async () => {
    const workspace = newWorkspace("wb-waiting");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_waiting",
      fingerprint: "wfp_synthetic_waiting_1",
      capabilities: WORKBUDDY_CAPABILITIES,
      initialTargets: {
        [workspace]: [{ nativeId: "wb-paired-1", title: "WorkBuddy 等待中目标" }],
      },
    });
    const f = createFixture({
      tag: "wb-waiting",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    const probed = await f.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-wb",
    });
    const scope = entryOf(probed, "workbuddy").scope!;
    expect(scope).toEqual({
      app: "workbuddy", deviceId: "local", profileId: wbPort.profileId, workspace,
    });
    const bound = await f.assembly.runtime.handle.bind({
      sessionUid: "sess-wb",
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "wb-paired-1",
      title: "WorkBuddy 等待中目标",
      tier: "connector",
      mode: "direct",
      keepContext: false,
    });
    expect(bound.binding).toMatchObject({ generation: 1, status: "ready" });
    expect(wbPort.openCalls).toBe(1);
    const driver = wbPort.drivers[0]!;

    // The target leaves waiting as soon as the request is accepted; the reply is still real.
    wbPort.behavior.onSubmit = () => {
      wbPort.setWaiting(workspace, false);
    };
    const original = "  WorkBuddy 提交原文\n😀  ";
    const sent = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-wait-1", text: original,
    });
    expect(sent).toMatchObject({ status: "completed", reply: `回复:${original}` });
    expect(driver.prompts).toHaveLength(1);
    expect(driver.sendCalls).toBe(1);
    expect(wbPort.current(workspace)).toBeNull();
    expect(wbPort.readIdentity(workspace)).toMatchObject({
      profileId: wbPort.profileId, fingerprint: wbPort.fingerprint,
    });

    // A thrown/broken current() read is unknown state: identity must not be used to continue.
    const sendsBeforeUnknown = driver.sendCalls;
    wbPort.currentError = new Error("current 状态读取失败");
    const unknownState = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-wait-unknown", text: "状态不明不得投递",
    });
    expect(unknownState).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(driver.sendCalls).toBe(sendsBeforeUnknown);
    expect(driver.prompts).toHaveLength(1);
    expect(f.assembly.service.getBinding("sess-wb")).toMatchObject({
      status: "ready", generation: 1,
    });
    wbPort.currentError = undefined;

    // Identity readback never makes verified catalog state valid while waiting is gone.
    const catalog = await f.assembly.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-wb" });
    const entry = entryOf(catalog, "workbuddy");
    expect(entry.scope).toBeNull();
    expect(entry.capabilities.tiers.connector).not.toBe("available");
    expect(wbPort.probeCalls).toBe(1);
    expect(wbPort.openCalls).toBe(1);

    // A second send with unchanged identity may re-check identity, but readiness still refuses
    // before the driver simulates submission; the first prompt is never replayed.
    const second = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-wait-2", text: "未就绪不得投递",
    });
    expect(second).toMatchObject({ status: "rejected", reason: "NOT_READY" });
    expect(driver.prompts).toHaveLength(1);
    expect(driver.sendCalls).toBe(2);
    expect((await f.assembly.runtime.handle.binding({ sessionUid: "sess-wb" })).binding).toMatchObject({
      status: "unknown", generation: 1,
    });

    // Pair identity change while waiting is gone is rejected before any driver call.
    const sendsBeforeChange = driver.sendCalls;
    wbPort.setConfig({ fingerprint: "wfp_changed_while_not_waiting" });
    const changed = await f.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-wait-changed", text: "身份变更不得投递",
    });
    expect(changed).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(driver.sendCalls).toBe(sendsBeforeChange);
    expect(driver.prompts).toHaveLength(1);
    expect(f.assembly.service.getBinding("sess-wb")).toMatchObject({
      status: "mismatch", generation: 1, keepContext: false,
    });
    expect(f.assembly.service.getBindingIdentity("sess-wb")).toMatchObject({
      generation: 1, broken: true,
    });
  });

  it("readIdentity 非空但 current 为空：冷启不探测、不打开驱动、不发信，等待恢复后经显式探测可发", async () => {
    const workspace = newWorkspace("wb-identity-only");
    const db = freshDb();
    const wbPort1 = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_identity_only",
      fingerprint: "wfp_synthetic_identity_only_1",
      capabilities: WORKBUDDY_CAPABILITIES,
      initialTargets: {
        [workspace]: [{ nativeId: "wb-paired-1", title: "已配对等待目标" }],
      },
    });
    const sessions = [sessionView("sess-wb", "host-wb", workspace)];
    const first = createFixture({
      tag: "wb-identity-only-1",
      db,
      workspace,
      sessions,
      ports: { workbuddy: wbPort1 },
    });
    const probed = await first.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-wb",
    });
    const scope = entryOf(probed, "workbuddy").scope!;
    await first.assembly.runtime.handle.bind({
      sessionUid: "sess-wb",
      expectedGeneration: null,
      deviceId: "local",
      app: "workbuddy",
      profileId: scope.profileId,
      workspace: scope.workspace,
      nativeId: "wb-paired-1",
      title: "已配对等待目标",
      tier: "connector",
      mode: "direct",
      keepContext: false,
    });
    const pinBefore = first.assembly.service.getBindingIdentity("sess-wb");
    expect(pinBefore).toMatchObject({ fingerprint: wbPort1.fingerprint, broken: false });
    await first.assembly.dispose();

    // Fresh process: paired identity is readable from disk, but nobody is claiming/waiting yet.
    const wbPort2 = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: wbPort1.profileId,
      fingerprint: wbPort1.fingerprint,
      capabilities: WORKBUDDY_CAPABILITIES,
      initialTargets: {
        [workspace]: [{ nativeId: "wb-paired-1", title: "已配对等待目标" }],
      },
    });
    wbPort2.identityWorkspaces.add(workspace);
    const second = createFixture({
      tag: "wb-identity-only-2",
      db,
      workspace,
      sessions,
      ports: { workbuddy: wbPort2 },
    });
    expect(wbPort2.current(workspace)).toBeNull();
    expect(wbPort2.readIdentity(workspace)).not.toBeNull();
    const cold = await second.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-identity-only-cold", text: "仅有身份不得投递",
    });
    expect(cold).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(wbPort2.probeCalls).toBe(0);
    expect(wbPort2.openCalls).toBe(0);
    expect(wbPort2.drivers).toHaveLength(0);
    expect(second.assembly.service.getBinding("sess-wb")).toMatchObject({
      status: "ready", generation: 1,
    });
    expect(second.assembly.service.getBindingIdentity("sess-wb")).toEqual(pinBefore);
    expect(settingRows(db, "agent_link_selections:v1")).toHaveLength(0);

    // Explicit probe establishes waiting again; only then may open() and send happen.
    const reprobed = await second.assembly.runtime.handle.probe({
      deviceId: "local", app: "workbuddy", sessionUid: "sess-wb",
    });
    expect(entryOf(reprobed, "workbuddy").scope?.profileId).toBe(wbPort2.profileId);
    expect(wbPort2.probeCalls).toBe(1);
    const sent = await second.assembly.runtime.sendForMode("direct", {
      sessionUid: "sess-wb", generation: 1, requestId: "wb-identity-only-ready", text: "等待恢复后发送",
    });
    expect(sent).toMatchObject({ status: "completed", reply: "回复:等待恢复后发送" });
    expect(wbPort2.openCalls).toBe(1);
    expect(wbPort2.drivers[0]!.prompts.map((prompt) => prompt.text)).toEqual(["等待恢复后发送"]);
    expect(second.assembly.service.getBindingIdentity("sess-wb")).toEqual(pinBefore);
  });
});

describe("WorkBuddy 配对码宿主受信入口", () => {
  it("仅真实源会话工作区调用 workbuddyInvite；只返回 {code,expiresAt}，不探测/查询/打开/落盘/记日志/缓存", async () => {
    const workspace = newWorkspace("wb-invite");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_invite",
      fingerprint: "wfp_synthetic_invite",
      capabilities: WORKBUDDY_CAPABILITIES,
      detail: "status=ready reason=WRONG_REASON_FAKE_CODE",
    });
    wbPort.inviteRaw = {
      code: "SYNTH-PAIR-0001",
      expiresAt: 4_102_444_800_000,
      status: "ready",
      reason: "WRONG_REASON_FAKE_CODE",
    };
    const f = createFixture({
      tag: "wb-invite",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });

    const result = await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    expect(result).toEqual({ code: "SYNTH-PAIR-0001", expiresAt: 4_102_444_800_000 });
    expect(Object.keys(result).sort()).toEqual(["code", "expiresAt"]);
    expect(wbPort.inviteCalls).toBe(1);
    expect(wbPort.inviteArgs).toEqual([workspace]);
    expect(wbPort.probeCalls).toBe(0);
    expect(wbPort.currentCalls).toBe(0);
    expect(wbPort.identityCalls).toBe(0);
    expect(wbPort.openCalls).toBe(0);
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);
    expect(f.host.warnings.some((message) => message.includes("SYNTH-PAIR-0001"))).toBe(false);

    // No caching: a second request calls the port again and returns a fresh object.
    const second = await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    expect(wbPort.inviteCalls).toBe(2);
    expect(wbPort.inviteArgs).toEqual([workspace, workspace]);
    expect(second).toEqual(result);
    expect(second).not.toBe(result);
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
  });

  it("拒绝错误 app、不存在/关闭/无有效工作区的源会话；都不调用 invite", async () => {
    const workspace = newWorkspace("wb-invite-bad-source");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_bad_source",
      fingerprint: "wfp_synthetic_bad_source",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const badCwd = join(root, "missing-source-workspace");
    const f = createFixture({
      tag: "wb-invite-bad-source",
      workspace,
      sessions: [
        sessionView("sess-wb", "host-wb", workspace),
        { ...sessionView("sess-closed", "host-closed", workspace), status: "closed" },
        sessionView("sess-badcwd", "host-badcwd", badCwd),
      ],
      ports: { workbuddy: wbPort },
    });
    for (const [app, sessionUid] of [
      ["zcode", "sess-wb"],
      ["chatgpt", "sess-wb"],
      ["workbuddy", "sess-missing"],
      ["workbuddy", "sess-closed"],
      ["workbuddy", "sess-badcwd"],
      ["workbuddy", ""],
    ] as Array<[string, string]>) {
      await expect(f.assembly.routePorts.requestLocalPairingCode(
        app as "workbuddy",
        sessionUid,
      )).rejects.toMatchObject({ code: "INVALID_INPUT" });
    }
    expect(wbPort.inviteCalls).toBe(0);
    expect(wbPort.probeCalls + wbPort.currentCalls + wbPort.identityCalls + wbPort.openCalls).toBe(0);
  });

  it("端口未配、旧显式优先、无 invite 方法或已关闭时拒绝且不调用", async () => {
    const workspace = newWorkspace("wb-invite-unavailable");
    const sessions = [sessionView("sess-wb", "host-wb", workspace)];

    const noPort = createFixture({ tag: "invite-no-port", workspace, sessions, ports: {} });
    await expect(noPort.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });

    const noInvitePort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_no_invite",
      fingerprint: "wfp_synthetic_no_invite",
      capabilities: WORKBUDDY_CAPABILITIES,
      enableInvite: false,
    });
    const noInvite = createFixture({
      tag: "invite-no-method", workspace, sessions, ports: { workbuddy: noInvitePort },
    });
    await expect(noInvite.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(noInvitePort.inviteCalls).toBe(0);
    expect(noInvitePort.probeCalls + noInvitePort.openCalls).toBe(0);

    const legacyWbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_legacy_blocked",
      fingerprint: "wfp_synthetic_legacy_blocked",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const legacy = createFixture({
      tag: "invite-legacy-blocked",
      workspace,
      sessions,
      ports: { workbuddy: legacyWbPort },
      localConnectors: {
        workbuddy: registration(join(workspace, "missing-codebuddy.exe"), "bad", "never-started", workspace),
      },
    });
    await expect(legacy.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(legacyWbPort.inviteCalls).toBe(0);
    expect(legacyWbPort.probeCalls + legacyWbPort.openCalls).toBe(0);

    const externallyClosedPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_external_closed",
      fingerprint: "wfp_synthetic_external_closed",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    externallyClosedPort.closed = true;
    const externallyClosed = createFixture({
      tag: "invite-external-closed",
      workspace,
      sessions,
      ports: { workbuddy: externallyClosedPort },
    });
    await expect(externallyClosed.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(externallyClosedPort.inviteCalls).toBe(0);

    const disposedPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_disposed",
      fingerprint: "wfp_synthetic_disposed",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const disposed = createFixture({
      tag: "invite-disposed", workspace, sessions, ports: { workbuddy: disposedPort },
    });
    expect(await disposed.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .toEqual({ code: disposedPort.inviteCode, expiresAt: disposedPort.inviteExpiresAt });
    const inviteCallsBeforeDispose = disposedPort.inviteCalls;
    await disposed.assembly.dispose();
    await expect(disposed.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb"))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(disposedPort.inviteCalls).toBe(inviteCallsBeforeDispose);
    expect(disposedPort.closed).toBe(true);
    expect(disposedPort.closeCalls).toBe(1);
  });

  it("非法 invite 返回不把 status/reason 当码；原始异常与一次性码样式文本不泄漏、不落盘", async () => {
    const workspace = newWorkspace("wb-invite-invalid");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_invalid_invite",
      fingerprint: "wfp_synthetic_invalid_invite",
      capabilities: WORKBUDDY_CAPABILITIES,
    });
    const f = createFixture({
      tag: "wb-invite-invalid",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });

    const malformedReturns: unknown[] = [
      { status: "ready", reason: "REASON-LOOKS-LIKE-CODE", expiresAt: 4_102_444_800_000 },
      { code: "", expiresAt: 4_102_444_800_000 },
      { code: "SYNTH-PAIR-0002", expiresAt: "non-number" },
      { code: "SYNTH-PAIR-0002", expiresAt: Number.NaN },
      { code: "SYNTH-PAIR-0002\nNEXT", expiresAt: 4_102_444_800_000 },
      null,
    ];
    for (const raw of malformedReturns) {
      wbPort.inviteRaw = raw;
      wbPort.inviteError = undefined;
      let caught: unknown;
      try {
        await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      const message = (caught as Error).message;
      expect(message).toContain("配对码返回格式无效");
      expect(message).not.toContain("REASON-LOOKS-LIKE-CODE");
      expect(message).not.toContain("SYNTH-PAIR-0002");
    }
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);

    wbPort.inviteRaw = undefined;
    wbPort.inviteError = new Error("获取配对码失败，状态 REASON-CODE-ABC123");
    let codedErrorCaught: unknown;
    try {
      await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    } catch (error) {
      codedErrorCaught = error;
    }
    expect(codedErrorCaught).toBeInstanceOf(Error);
    expect((codedErrorCaught as Error).message).toContain("获取配对码失败");
    expect((codedErrorCaught as Error).message).not.toContain("REASON-CODE-ABC123");

    wbPort.inviteError = new Error("socket hang up at /private/path/secret.js:1:2");
    let rawErrorCaught: unknown;
    try {
      await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    } catch (error) {
      rawErrorCaught = error;
    }
    expect(rawErrorCaught).toBeInstanceOf(Error);
    expect((rawErrorCaught as Error).message).toBe("获取 WorkBuddy 配对码失败，请稍后重试。");
    expect((rawErrorCaught as Error).message).not.toContain("socket");
    expect((rawErrorCaught as Error).message).not.toContain("private");
    expect(f.host.warnings.some((message) =>
      message.includes("SYNTH-PAIR") || message.includes("REASON-CODE"))).toBe(false);
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);
  });

  it("兼容具体 WorkBuddyLocalPort 当前导出的 invite(workspace) 别名，且仍只认方法返回", async () => {
    const workspace = newWorkspace("wb-invite-alias");
    const wbPort = new SyntheticLocalPort({
      app: "workbuddy",
      profileId: "wbp_synthetic_invite_alias",
      fingerprint: "wfp_synthetic_invite_alias",
      capabilities: WORKBUDDY_CAPABILITIES,
      enableInvite: false,
    });
    const actualInviteCalls: string[] = [];
    (wbPort as unknown as { invite: (ws: string) => Promise<{ code: string; expiresAt: number }> }).invite =
      async (ws: string) => {
        actualInviteCalls.push(ws);
        return { code: "SYNTH-ALIAS-0003", expiresAt: 4_102_444_800_000 };
      };
    const f = createFixture({
      tag: "wb-invite-alias",
      workspace,
      sessions: [sessionView("sess-wb", "host-wb", workspace)],
      ports: { workbuddy: wbPort },
    });
    const result = await f.assembly.routePorts.requestLocalPairingCode("workbuddy", "sess-wb");
    expect(result).toEqual({ code: "SYNTH-ALIAS-0003", expiresAt: 4_102_444_800_000 });
    expect(Object.keys(result).sort()).toEqual(["code", "expiresAt"]);
    expect(actualInviteCalls).toEqual([workspace]);
    expect(wbPort.inviteCalls).toBe(0);
    expect(wbPort.probeCalls + wbPort.currentCalls + wbPort.identityCalls + wbPort.openCalls).toBe(0);
    expect(settingRows(f.db, "agent_link_fp:%")).toHaveLength(0);
    expect(settingRows(f.db, "agent_link_selections:v1")).toHaveLength(0);
  });

  it("诊断脱敏仅精确豁免固定产品/工具名，同句配对码、令牌、链接与邮箱仍严格脱敏", () => {
    const whitelist = [
      "WorkBuddy",
      "SuperFish",
      "ZCode",
      "Node",
      "workbuddy_pair",
      "workbuddy_claim",
      "workbuddy_reply",
      "workbuddy_status",
    ];
    const realPrompt = [
      "尚未配对。请由本人在 SuperFish 点击生成配对码，再在 WorkBuddy专用会话中调用 workbuddy_pair；",
      "收到配对码后由 WorkBuddy 专用会话调用 workbuddy_claim 领取，完成后用 workbuddy_reply 回传，",
      "并可用 workbuddy_status 查询；ZCode 与 Node 的其他提示名也应保留。",
      "不要泄露以下混入值：ABCD-EFGH-IJKL、WXYZ、A1B2C3、QwErTyUi、AbCdEfGhIjKlMnOp+/=、",
      "https://example.invalid/path?token=secret123 以及 user@example.invalid。",
    ].join("");
    const redacted = safeLocalPortFailureReason(new Error(realPrompt), "兜底提示");
    for (const name of whitelist) {
      expect(redacted).toContain(name);
    }
    for (const secret of [
      "ABCD-EFGH-IJKL",
      "ABCD",
      "WXYZ",
      "A1B2C3",
      "QwErTyUi",
      "AbCdEfGhIjKlMnOp+/=",
      "https://example.invalid",
      "token=secret123",
      "user@example.invalid",
      "example.invalid",
    ]) {
      expect(redacted).not.toContain(secret);
    }
    expect(redacted).toContain("[已隐藏]");
    expect(redacted).toContain("[链接已隐藏]");
    expect(redacted).toContain("[联系方式已隐藏]");

    // A name with any attached suffix/separator is NOT an exact whitelist match and is redacted
    // together with the whole token; standalone exact names in the same sentence still remain.
    const embeddedPrompt = [
      "不要把 WorkBuddyABCD、SuperFish-FAKE-0001、workbuddy_pair_TOKEN123、ZCode9、Node=abc 当成可用名称，",
      "真正的 WorkBuddy、SuperFish、ZCode、Node、workbuddy_pair、workbuddy_claim、workbuddy_reply、workbuddy_status 才保留。",
    ].join("");
    const embeddedRedacted = safeLocalPortFailureReason(new Error(embeddedPrompt), "兜底提示");
    expect(embeddedRedacted).toContain(
      "真正的 WorkBuddy、SuperFish、ZCode、Node、workbuddy_pair、workbuddy_claim、workbuddy_reply、workbuddy_status 才保留。",
    );
    for (const attached of [
      "WorkBuddyABCD",
      "SuperFish-FAKE-0001",
      "workbuddy_pair_TOKEN123",
      "ZCode9",
      "Node=abc",
    ]) {
      expect(embeddedRedacted).not.toContain(attached);
    }

    // A whitelisted name embedded in a link or e-mail address is hidden as part of that
    // contact/link, never restored by the whitelist pass.
    const contactPrompt = "WorkBuddy@example.invalid 与 https://WorkBuddy.example.invalid/claim 以及 SuperFish 的提示。";
    const contactRedacted = safeLocalPortFailureReason(new Error(contactPrompt), "兜底提示");
    expect(contactRedacted).toContain("[联系方式已隐藏]");
    expect(contactRedacted).toContain("[链接已隐藏]");
    expect(contactRedacted).toContain("SuperFish");
    expect(contactRedacted).not.toContain("example.invalid");
    expect(contactRedacted).not.toContain("WorkBuddy@");
    expect(contactRedacted).not.toContain("https://");
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Opt-in MCP self-config session bridge (Antigravity / ZCode) — real stdio and pure builders */
/* ----------------------------------------------------------------------------------------- */

interface BridgeToolCallResult {
  isError: boolean;
  payload: any;
}

/** Minimal MCP stdio client for the real bundled bridge script (newline-delimited JSON-RPC). */
class BridgeMcpClient {
  readonly child: ChildProcessWithoutNullStreams;
  #buffer = "";
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  #stderr = "";
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  #exit: { code: number | null; signal: string | null } | null = null;

  constructor(command: string, args: string[]) {
    this.child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env },
    });
    this.child.stdout.setEncoding("utf8");
    this.child.stderr.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.#onData(chunk));
    this.child.stderr.on("data", (chunk: string) => { this.#stderr += chunk; });
    this.exited = new Promise((resolve) => {
      this.child.once("exit", (code, signal) => {
        this.#exit = { code, signal: signal ?? null };
        for (const [, pending] of this.#pending) {
          pending.reject(new Error(`bridge exited code=${String(code)} signal=${String(signal)}`));
        }
        this.#pending.clear();
        resolve(this.#exit);
      });
    });
  }

  stderr(): string {
    return this.#stderr;
  }

  #onData(chunk: string): void {
    this.#buffer += chunk;
    for (;;) {
      const index = this.#buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.#buffer.slice(0, index).trim();
      this.#buffer = this.#buffer.slice(index + 1);
      if (line.length === 0) continue;
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const id = message?.id;
      if (typeof id === "number" && this.#pending.has(id)) {
        const pending = this.#pending.get(id)!;
        this.#pending.delete(id);
        pending.resolve(message);
      }
    }
  }

  request(method: string, params?: unknown, timeoutMs = 10_000): Promise<any> {
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      if (this.#exit) {
        reject(new Error("bridge already exited"));
        return;
      }
      const timer = setTimeout(() => {
        if (this.#pending.delete(id)) reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      const frame: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined) frame.params = params;
      try {
        this.child.stdin.write(`${JSON.stringify(frame)}\n`);
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error as Error);
      }
    });
  }

  async initialize(): Promise<any> {
    const res = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "sf-session-bridge-offline-test", version: "0.0.0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return res;
  }

  async listTools(): Promise<any[]> {
    const res = await this.request("tools/list", {});
    return res.result.tools as any[];
  }

  async call(name: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<BridgeToolCallResult> {
    const res = await this.request("tools/call", { name, arguments: args }, timeoutMs);
    expect(res.error, `JSON-RPC error for ${name}: ${JSON.stringify(res.error)}`).toBeUndefined();
    const result = res.result;
    const payload = result.structuredContent ?? JSON.parse(result.content[0].text);
    return { isError: result.isError === true, payload };
  }

  async kill(force = false): Promise<void> {
    if (!this.#exit) {
      try { this.child.kill(force ? "SIGKILL" : "SIGTERM"); } catch { /* ignore */ }
    }
    await this.exited;
  }
}

function bridgeSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface BridgeOfflineEnv {
  readonly base: string;
  readonly baseRoot: string;
  readonly workspace: string;
  readonly manager: SessionBridgeManager;
}

function makeBridgeOfflineEnv(overrides: {
  replyTimeoutMs?: number;
  claimTtlMs?: number;
  pollIntervalMs?: number;
} = {}): BridgeOfflineEnv {
  const base = mkdtempSync(join(tmpdir(), "sf-session-bridge-"));
  const baseRoot = join(base, "bridge-root");
  const workspace = join(base, "workspace");
  mkdirSync(workspace, { recursive: true });
  const realWorkspace = realpathSync.native(workspace);
  const manager = createSessionBridgeManager({
    baseRoot,
    replyTimeoutMs: overrides.replyTimeoutMs ?? 3000,
    claimTtlMs: overrides.claimTtlMs ?? 1500,
    pollIntervalMs: overrides.pollIntervalMs ?? 20,
  });
  // LIFO cleanup: child kill (pushed later) → manager dispose → temp dir removal.
  cleanups.push(() => {
    try { rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch { /* ignore */ }
  });
  cleanups.push(async () => {
    try { await manager.disposeAll(); } catch { /* ignore */ }
  });
  return { base, baseRoot, workspace: realWorkspace, manager };
}

function spawnBridgeClient(args: readonly string[]): BridgeMcpClient {
  const client = new BridgeMcpClient(process.execPath, [...args]);
  cleanups.push(async () => {
    try { await client.kill(true); } catch { /* ignore */ }
  });
  return client;
}

function countBridgeJobFiles(laneRoot: string): number {
  const stateRoot = join(laneRoot, "state");
  if (!existsSync(stateRoot)) return 0;
  let total = 0;
  for (const entry of readdirSync(stateRoot)) {
    for (const sub of ["pending", "claims", "replies", "cancelled"]) {
      try {
        total += readdirSync(join(stateRoot, entry, sub)).filter((name) => name.endsWith(".json")).length;
      } catch {
        /* missing sub-directory */
      }
    }
  }
  return total;
}

/**
 * Spawn a REAL external process that keeps re-reading the given state files (waiting lease, pair,
 * ledger) for a bounded time. This is how the Windows rename-over-reader EPERM race is forced:
 * the bridge/host must still finish their atomic writes instead of returning INTERNAL.
 */
function startStateFileReader(paths: readonly string[], durationMs: number): { done: Promise<number>; kill: () => void } {
  const source = [
    "const fs=require('node:fs');",
    // With `node -e`, user args start at argv[1] (there is no script path at argv[1]).
    "const files=process.argv.slice(1,-1);",
    "const end=Date.now()+Number(process.argv[process.argv.length-1]);",
    "let reads=0;",
    "while(Date.now()<end){for(const p of files){try{fs.readFileSync(p,'utf8');reads++;}catch{}}}",
    "process.stdout.write(String(reads));",
  ].join("");
  const child = spawn(process.execPath, ["-e", source, ...paths, String(durationMs)], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => { out += chunk; });
  const done = new Promise<number>((resolve) => {
    child.on("close", () => {
      const value = Number.parseInt(out.trim(), 10);
      resolve(Number.isFinite(value) ? value : 0);
    });
  });
  return { done, kill: () => { try { child.kill("SIGKILL"); } catch { /* ignore */ } } };
}

describe("会话 MCP 自配置兜底桥：真实 .mjs stdio 端到端与元数据/口令", () => {
  it("真实子进程：配对→在线→接单→真实回复；replyToken 不外泄；重放拒绝；幂等不重写；离线不投递；--app 白名单", async () => {
    const env = makeBridgeOfflineEnv();
    const guide = await env.manager.guide({ app: "antigravity", workspace: env.workspace });
    const scriptPath = resolveSessionBridgeScriptPath();
    expect(scriptPath).toBeTruthy();
    expect(basename(scriptPath as string)).toBe("agent-session-bridge.mjs");
    expect(guide.app).toBe("antigravity");
    expect(guide.mcpName).toBe(SESSION_BRIDGE_MCP_NAME);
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
    expect(guide.workspace).toBe(env.workspace);
    expect(guide.args[0]).toBe(scriptPath);
    expect(guide.args.slice(1, 3)).toEqual(["--app", "antigravity"]);
    const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
    expect(laneRoot).toContain(join(env.baseRoot, "antigravity"));
    expect(guide.args[guide.args.indexOf("--workspace") + 1]).toBe(env.workspace);
    expect(guide.args).not.toContain(guide.code);
    expect(guide.args.some((item) => item.includes(guide.code))).toBe(false);
    expect(guide.mcpJson).not.toContain(guide.code);
    expect(JSON.parse(guide.mcpJson)).toEqual({
      mcpServers: {
        "superfish-bridge": {
          type: "stdio",
          command: guide.command,
          args: [...guide.args],
        },
      },
    });
    expect(guide.setupPrompt).toContain(guide.code);
    expect(guide.setupPrompt.includes(guide.pairRunPrompt)).toBe(true);
    expect(guide.pairRunPrompt).toContain("bridge_pair");
    expect(guide.pairRunPrompt).toContain("bridge_claim");
    expect(guide.resumePrompt).toContain("bridge_claim");
    expect(guide.resumePrompt).not.toContain(guide.code);

    // Offline (no target process, no claiming lease): rejected immediately and no job is written.
    const offline = await env.manager.submitTask({
      app: "antigravity",
      workspace: env.workspace,
      requestId: "req-offline",
      text: "离线不应投递",
    });
    expect(offline).toEqual({ status: "rejected", reason: "not-online" });
    expect(countBridgeJobFiles(laneRoot)).toBe(0);

    const client = spawnBridgeClient(guide.args);
    const init = await client.initialize();
    expect(init.result.serverInfo.name).toBe("superfish-session-bridge");
    const tools = await client.listTools();
    expect(tools.map((tool: any) => tool.name).sort()).toEqual([
      "bridge_claim",
      "bridge_pair",
      "bridge_reply",
      "bridge_status",
    ]);

    const wrong = await client.call("bridge_pair", { code: "PAIR-0001-SYNTH" });
    expect(wrong.isError).toBe(true);
    expect(wrong.payload.error).toBe("PAIR_CODE_INVALID");
    expect(JSON.stringify(wrong.payload)).not.toContain(guide.code);

    const paired = await client.call("bridge_pair", { code: guide.code });
    expect(paired.isError).toBe(false);
    expect(paired.payload.paired).toBe(true);
    expect(String(paired.payload.targetId).startsWith("sbt_")).toBe(true);
    const statusTool = await client.call("bridge_status", {});
    expect(statusTool.isError).toBe(false);
    expect(statusTool.payload.paired).toBe(true);
    expect(statusTool.payload.app).toBe("antigravity");
    expect(JSON.stringify(statusTool.payload)).not.toContain(guide.code);

    // Explicit status check advances pairing acceptance; without a claim lease it is paired-idle.
    const pairedIdle = await env.manager.status({ app: "antigravity", workspace: env.workspace });
    expect(pairedIdle.state).toBe("paired-idle");
    expect(pairedIdle.detail).not.toContain(guide.code);

    const claimPromise = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    claimPromise.catch(() => {});
    let online = false;
    const onlineDeadline = Date.now() + 3000;
    while (Date.now() < onlineDeadline) {
      const current = await env.manager.status({ app: "antigravity", workspace: env.workspace });
      if (current.state === "online") {
        online = true;
        break;
      }
      await bridgeSleep(20);
    }
    expect(online).toBe(true);

    const submitPromise = env.manager.submitTask({
      app: "antigravity",
      workspace: env.workspace,
      requestId: "req-1",
      text: "测试桥接任务",
    });
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    expect(claimed.payload.text).toBe("测试桥接任务");
    expect(typeof claimed.payload.replyToken).toBe("string");
    expect(claimed.payload.replyToken.length).toBeGreaterThanOrEqual(16);
    const taskId = claimed.payload.taskId as string;
    const replyToken = claimed.payload.replyToken as string;

    // The claim ended, so the waiting lease is gone while the task is still pending reply.
    const pendingStatus = await env.manager.status({ app: "antigravity", workspace: env.workspace });
    expect(pendingStatus.state).toBe("paired-idle");

    const replied = await client.call("bridge_reply", {
      taskId,
      replyToken,
      reply: "桥接真实答复OK",
    });
    expect(replied.isError).toBe(false);
    expect(replied.payload.status).toBe("answered");

    const submitted = await submitPromise;
    expect(submitted).toEqual({ status: "completed", reply: "桥接真实答复OK" });
    expect(JSON.stringify(submitted)).not.toContain(replyToken);

    const replay = await client.call("bridge_reply", {
      taskId,
      replyToken,
      reply: "重复回传",
    });
    expect(replay.isError).toBe(true);
    expect(replay.payload.error).toBe("REPLAY_REJECTED");

    // Same requestId returns the cached settled result and writes no new job files.
    const filesBefore = countBridgeJobFiles(laneRoot);
    const repeated = await env.manager.submitTask({
      app: "antigravity",
      workspace: env.workspace,
      requestId: "req-1",
      text: "不应重新投递",
    });
    expect(repeated).toEqual({ status: "completed", reply: "桥接真实答复OK" });
    expect(countBridgeJobFiles(laneRoot)).toBe(filesBefore);
    expect(client.stderr()).not.toContain(guide.code);
    expect(client.stderr()).not.toContain(replyToken);

    // --app allowlist: WorkBuddy is rejected before any service starts (exit 2).
    const badApp = new BridgeMcpClient(process.execPath, [
      scriptPath as string,
      "--app",
      "workbuddy",
      "--root",
      laneRoot,
      "--workspace",
      env.workspace,
    ]);
    const badExit = await badApp.exited;
    expect(badExit.code).toBe(2);
    expect(badApp.stderr()).toContain("--app");

    // Different --app can never reuse the same lane state directory (app.json marker).
    const otherApp = new BridgeMcpClient(process.execPath, [
      scriptPath as string,
      "--app",
      "zcode",
      "--root",
      laneRoot,
      "--workspace",
      env.workspace,
    ]);
    const otherExit = await otherApp.exited;
    expect(otherExit.code).toBe(2);
    expect(otherApp.stderr()).toContain("另一个应用");
  });

  it("元数据四款齐全；ZCode mcp.servers 仅允许键；口令自洽且 mcpJson/resumePrompt 不含 code", () => {
    expect(SESSION_BRIDGE_METADATA.map((item) => item.app)).toEqual([
      "workbuddy",
      "antigravity",
      "zcode",
      "dsh",
    ]);
    for (const item of SESSION_BRIDGE_METADATA) {
      for (const key of [
        "app",
        "label",
        "configPath",
        "uiEntry",
        "activationRule",
        "formatRuleNote",
        "allowAgentFileWrite",
        "bridgeEnabled",
      ]) {
        expect(Object.prototype.hasOwnProperty.call(item, key), `${item.app}.${key}`).toBe(true);
      }
    }
    expect(sessionBridgeMetadataFor("workbuddy").formatRuleNote).toContain("不带点");
    expect(sessionBridgeMetadataFor("workbuddy").activationRule).toContain("信任");
    expect(sessionBridgeMetadataFor("workbuddy").bridgeEnabled).toBe(false);
    expect(sessionBridgeMetadataFor("antigravity").configPath).toBe("~/.gemini/config/mcp_config.json");
    expect(sessionBridgeMetadataFor("antigravity").activationRule).toContain("bridge_pair");
    expect(sessionBridgeMetadataFor("zcode").formatRuleNote).toContain("mcp.servers");
    expect(sessionBridgeMetadataFor("zcode").formatRuleNote).toContain("不会展开");
    expect(sessionBridgeMetadataFor("zcode").activationRule).toContain("重启");
    expect(sessionBridgeMetadataFor("zcode").bridgeEnabled).toBe(true);
    expect(sessionBridgeMetadataFor("dsh").allowAgentFileWrite).toBe(false);
    expect(sessionBridgeMetadataFor("dsh").formatRuleNote).toContain("cordis.patch.yml");
    expect(sessionBridgeMetadataFor("dsh").formatRuleNote).toContain("HMR");

    const code = "PAIR-0001-SYNTH";
    const args = [
      "C:\\Apps\\SuperFish\\src\\host\\assets\\agent-session-bridge.mjs",
      "--app",
      "zcode",
      "--root",
      "C:\\Data\\SF\\agent-link\\session-bridge\\zcode\\lane",
      "--workspace",
      "C:\\Work\\demo",
    ];
    const zcode = buildSessionBridgePrompts({
      app: "zcode",
      command: "node",
      args,
      code,
      homeDir: "C:\\Users\\synthetic",
    });
    const parsedZcode = JSON.parse(zcode.mcpJson);
    expect(parsedZcode).toEqual({
      mcp: {
        servers: {
          "superfish-bridge": { type: "stdio", command: "node", args: [...args], enabled: true },
        },
      },
    });
    expect(Object.keys(parsedZcode.mcp.servers["superfish-bridge"]).sort()).toEqual([
      "args",
      "command",
      "enabled",
      "type",
    ]);
    expect(zcode.mcpJson).not.toContain(code);
    expect(zcode.mcpConfigPath).toBe(join("C:\\Users\\synthetic", ".zcode", "cli", "config.json"));
    expect(zcode.setupPrompt).toContain(code);
    expect(zcode.setupPrompt).toContain(zcode.mcpConfigPath);
    expect(zcode.setupPrompt.includes(zcode.pairRunPrompt)).toBe(true);
    expect(zcode.pairRunPrompt).toContain(code);
    expect(zcode.pairRunPrompt).toContain("bridge_pair");
    expect(zcode.pairRunPrompt).toContain("bridge_claim");
    expect(zcode.pairRunPrompt).toContain("mcp__superfish-bridge__");
    expect(zcode.resumePrompt).toContain("bridge_claim");
    expect(zcode.resumePrompt).not.toContain(code);
    expect(zcode.setupPrompt).toContain("mcp.servers");
    expect(zcode.setupPrompt).toContain("重启");

    const antigravity = buildSessionBridgePrompts({
      app: "antigravity",
      command: "node",
      args,
      code,
      homeDir: "C:\\Users\\synthetic",
    });
    expect(JSON.parse(antigravity.mcpJson)).toEqual({
      mcpServers: {
        "superfish-bridge": { type: "stdio", command: "node", args: [...args] },
      },
    });
    expect(antigravity.mcpConfigPath).toBe(join("C:\\Users\\synthetic", ".gemini", "config", "mcp_config.json"));
    expect(antigravity.setupPrompt.includes(antigravity.pairRunPrompt)).toBe(true);
    expect(antigravity.mcpJson).not.toContain(code);
    expect(antigravity.resumePrompt).not.toContain(code);
  });

  it("manager 拒绝状态目录与工作区互相包含；ZCode 车道 --app zcode 且脚本可解析", async () => {
    const base = mkdtempSync(join(tmpdir(), "sf-session-bridge-layout-"));
    cleanups.push(() => {
      try { rmSync(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 }); } catch { /* ignore */ }
    });
    const workspace = join(base, "workspace");
    mkdirSync(workspace, { recursive: true });
    const nestedBase = join(workspace, "bridge-root");
    const nestedManager = createSessionBridgeManager({ baseRoot: nestedBase });
    try {
      await expect(nestedManager.guide({ app: "antigravity", workspace }))
        .rejects.toThrow("不能与工作区相同或互相包含");
    } finally {
      await nestedManager.disposeAll();
    }
    expect(existsSync(nestedBase)).toBe(false);

    const baseRoot = join(base, "outer-bridge-root");
    const outerManager = createSessionBridgeManager({ baseRoot });
    cleanups.push(async () => {
      try { await outerManager.disposeAll(); } catch { /* ignore */ }
    });
    const guide = await outerManager.guide({ app: "zcode", workspace });
    expect(guide.args.slice(1, 3)).toEqual(["--app", "zcode"]);
    expect(JSON.parse(guide.mcpJson).mcp.servers["superfish-bridge"].enabled).toBe(true);
    expect(guide.args[0]).toBe(resolveSessionBridgeScriptPath());
  });

  it("resolveSessionBridgeScriptPath 只信任随包布局，任意外部模块 URL 返回 null", () => {
    const script = resolveSessionBridgeScriptPath();
    expect(script).toBeTruthy();
    expect(basename(script as string)).toBe("agent-session-bridge.mjs");
    expect(script as string).toContain(join("src", "host", "assets"));
    expect(resolveSessionBridgeScriptPath("file:///C:/unrelated/agent-session-bridge.mjs")).toBeNull();
  });
});

/* ----------------------------------------------------------------------------------------- */
/* Session bridge audit fixes: reset failure, stale claim cleanup, reply limits              */
/* ----------------------------------------------------------------------------------------- */

function findBridgeStateDir(laneRoot: string): string {
  const stateRoot = join(laneRoot, "state");
  const dirs = readdirSync(stateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  expect(dirs.length).toBe(1);
  return join(stateRoot, dirs[0]!.name);
}

async function waitBridgeOnline(env: BridgeOfflineEnv, app: "antigravity" | "zcode", timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = await env.manager.status({ app, workspace: env.workspace });
    if (current.state === "online") return;
    await bridgeSleep(20);
  }
  throw new Error("bridge did not become online in time");
}

async function pairBridgeClient(
  env: BridgeOfflineEnv,
  app: "antigravity" | "zcode",
  extraArgs: string[] = [],
): Promise<{ readonly guide: Awaited<ReturnType<SessionBridgeManager["guide"]>>; readonly client: BridgeMcpClient; readonly laneRoot: string }> {
  const guide = await env.manager.guide({ app, workspace: env.workspace });
  const client = spawnBridgeClient([...guide.args, ...extraArgs]);
  const init = await client.initialize();
  expect(init.result.serverInfo.name).toBe("superfish-session-bridge");
  const paired = await client.call("bridge_pair", { code: guide.code });
  expect(paired.isError).toBe(false);
  expect(paired.payload.paired).toBe(true);
  const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
  return { guide, client, laneRoot };
}

describe("会话 MCP 自配置兜底桥：reset 失败透传、过期/失效任务清理与回传上限", () => {
  it("manager.resetPairing 在配对文件无法清除时 rejects（不假成功）；移除障碍后成功且幂等", async () => {
    const env = makeBridgeOfflineEnv();
    const guide = await env.manager.guide({ app: "zcode", workspace: env.workspace });
    const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
    const stateDir = findBridgeStateDir(laneRoot);
    const pairPath = join(stateDir, "pair.json");
    const invitePath = join(stateDir, "invite.json");
    expect(existsSync(pairPath)).toBe(false);
    expect(existsSync(invitePath)).toBe(true);
    mkdirSync(pairPath);
    const blocker = join(pairPath, "blocker.txt");
    writeFileSync(blocker, "synthetic blocker", "utf8");

    await expect(env.manager.resetPairing({ app: "zcode", workspace: env.workspace }))
      .rejects.toThrow("重置本机桥接配对失败");
    expect(existsSync(pairPath)).toBe(true);
    expect(existsSync(invitePath)).toBe(true);

    // Remove the obstacle explicitly (never recursively delete unknown paths), then reset works.
    rmSync(blocker, { force: true });
    rmdirSync(pairPath);
    await expect(env.manager.resetPairing({ app: "zcode", workspace: env.workspace })).resolves.toBeUndefined();
    expect(existsSync(invitePath)).toBe(false);
    await expect(env.manager.resetPairing({ app: "zcode", workspace: env.workspace })).resolves.toBeUndefined();
  });

  it("未过期的 activeTask 仍拒绝新 claim（TASK_PENDING）；claim 记录消失后自动清理并能领取下一任务且正常回传", async () => {
    // Generous host reply timeout: the TASK_PENDING probe below must always run while the
    // unconsumed task is still unexpired and its host-side job is still live.
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 3000, claimTtlMs: 1500, pollIntervalMs: 20 });
    const app = "antigravity" as const;
    const { client, laneRoot } = await pairBridgeClient(env, app, ["--reply-ttl-ms", "10000"]);

    const firstClaim = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    const firstSubmit = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-stale-claim-gone",
      text: "第一个任务（回传丢失）",
    });
    const claimed = await firstClaim;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    const firstTaskId = claimed.payload.taskId as string;

    // Unexpired task with its claim record still present: a second claim must be refused.
    const blocked = await client.call("bridge_claim", { waitSeconds: 1 }, 5_000);
    expect(blocked.isError).toBe(true);
    expect(blocked.payload.error).toBe("TASK_PENDING");

    // The host cancelled / cleaned the claim record while the task was still unexpired.
    const claimPath = join(findBridgeStateDir(laneRoot), "claims", `${firstTaskId}.json`);
    expect(existsSync(claimPath)).toBe(true);
    rmSync(claimPath, { force: true });
    expect(existsSync(claimPath)).toBe(false);

    const secondClaim = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    // The old submit resolves as uncertain after its own reply timeout; the lane is free again.
    expect(await firstSubmit).toEqual({ status: "uncertain", reason: "outcome-unknown" });
    const secondSubmit = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-after-claim-gone",
      text: "第二个任务",
    });
    const secondClaimed = await secondClaim;
    expect(secondClaimed.isError).toBe(false);
    expect(secondClaimed.payload.status).toBe("task");
    expect(secondClaimed.payload.text).toBe("第二个任务");
    const secondTaskId = secondClaimed.payload.taskId as string;
    expect(secondTaskId).not.toBe(firstTaskId);
    const replied = await client.call("bridge_reply", {
      taskId: secondTaskId,
      replyToken: secondClaimed.payload.replyToken,
      reply: "第二个任务的真实回传",
    });
    expect(replied.isError).toBe(false);
    expect(replied.payload.status).toBe("answered");
    expect(await secondSubmit).toEqual({ status: "completed", reply: "第二个任务的真实回传" });
  });

  it("已过 replyDeadline 的 activeTask 清理后可立即重新领取下一任务并正常回传", async () => {
    // The host reply timeout is far above the spawned client's 300ms reply TTL, so the claim
    // file disappearing early can only come from the .mjs stale-task cleanup under test.
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 4000, claimTtlMs: 1500, pollIntervalMs: 20 });
    const app = "antigravity" as const;
    const { client, laneRoot } = await pairBridgeClient(env, app, ["--reply-ttl-ms", "300"]);

    const firstClaim = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    const firstSubmit = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-expired-reply",
      text: "第一个任务（超时未回传）",
    });
    const claimed = await firstClaim;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    const firstTaskId = claimed.payload.taskId as string;
    const oldClaimPath = join(findBridgeStateDir(laneRoot), "claims", `${firstTaskId}.json`);
    expect(existsSync(oldClaimPath)).toBe(true);

    // Wait past the 300ms reply deadline (configured on this spawned test client only).
    await bridgeSleep(500);
    const secondClaim = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    // The stale cleanup at toolClaim entry removes the leftover claim file well before the host's
    // own reply timeout (1500ms) could clean it.
    const goneDeadline = Date.now() + 1000;
    while (Date.now() < goneDeadline && existsSync(oldClaimPath)) await bridgeSleep(10);
    expect(existsSync(oldClaimPath)).toBe(false);

    expect(await firstSubmit).toEqual({ status: "uncertain", reason: "outcome-unknown" });
    const secondSubmit = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-after-expired-reply",
      text: "第二个任务",
    });
    const secondClaimed = await secondClaim;
    expect(secondClaimed.isError).toBe(false);
    expect(secondClaimed.payload.status).toBe("task");
    expect(secondClaimed.payload.text).toBe("第二个任务");
    expect(secondClaimed.payload.taskId).not.toBe(firstTaskId);
    const replied = await client.call("bridge_reply", {
      taskId: secondClaimed.payload.taskId,
      replyToken: secondClaimed.payload.replyToken,
      reply: "过期清理后的真实回传",
    });
    expect(replied.isError).toBe(false);
    expect(replied.payload.status).toBe("answered");
    expect(await secondSubmit).toEqual({ status: "completed", reply: "过期清理后的真实回传" });
  });

  it("bridge_reply 上限 64000 且拒 NUL：64001 与含 NUL 为 INVALID_ARGUMENTS，随后合法回复仍成功；schema maxLength=64000", async () => {
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 8000 });
    const app = "antigravity" as const;
    const { client } = await pairBridgeClient(env, app);
    const tools = await client.listTools();
    const replyTool = tools.find((tool: any) => tool.name === "bridge_reply");
    expect(replyTool).toBeTruthy();
    expect(replyTool.inputSchema.properties.reply.maxLength).toBe(64_000);

    const claimPromise = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    const submitted = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-reply-limits",
      text: "回传上限测试任务",
    });
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    const taskId = claimed.payload.taskId as string;
    const replyToken = claimed.payload.replyToken as string;

    const tooLong = await client.call("bridge_reply", { taskId, replyToken, reply: "a".repeat(64_001) });
    expect(tooLong.isError).toBe(true);
    expect(tooLong.payload.error).toBe("INVALID_ARGUMENTS");
    const withNul = await client.call("bridge_reply", { taskId, replyToken, reply: "合法前缀\u0000后缀" });
    expect(withNul.isError).toBe(true);
    expect(withNul.payload.error).toBe("INVALID_ARGUMENTS");

    // The rejections left the active task untouched: a valid reply still completes it exactly once.
    const replied = await client.call("bridge_reply", { taskId, replyToken, reply: "合法短回复-OK" });
    expect(replied.isError).toBe(false);
    expect(replied.payload.status).toBe("answered");
    expect(await submitted).toEqual({ status: "completed", reply: "合法短回复-OK" });
    const replay = await client.call("bridge_reply", { taskId, replyToken, reply: "重复回传" });
    expect(replay.isError).toBe(true);
    expect(replay.payload.error).toBe("REPLAY_REJECTED");
  });

  it("外部读进程持续读 waiting/pair/ledger 时 bridge_claim 不因短暂 EPERM 返回 INTERNAL，真实任务正常领取回传", async () => {
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 8000 });
    const app = "antigravity" as const;
    const { client, laneRoot } = await pairBridgeClient(env, app);
    const stateDir = findBridgeStateDir(laneRoot);
    // Two real external readers: one hammering the bridge's waiting lease, one hammering the
    // host-written pair/ledger files. This makes the Windows rename-over-reader race deterministic
    // enough that removing the bounded retry turns this test red instead of green.
    const waitingReader = startStateFileReader([join(stateDir, "waiting.json")], 5000);
    const hostReader = startStateFileReader([join(stateDir, "pair.json"), join(stateDir, "ledger.json")], 5000);
    let reads = 0;
    try {
      const claimPromise = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
      await waitBridgeOnline(env, app);
      // Ten real 250ms waiting-lease heartbeats must land while the readers keep the files busy.
      await bridgeSleep(2500);
      const submitted = env.manager.submitTask({
        app,
        workspace: env.workspace,
        requestId: "req-read-race-lease",
        text: "外部读竞争下的任务",
      });
      const claimed = await claimPromise;
      expect(claimed.isError, JSON.stringify(claimed.payload)).toBe(false);
      expect(claimed.payload.status).toBe("task");
      expect(claimed.payload.text).toBe("外部读竞争下的任务");
      const replied = await client.call("bridge_reply", {
        taskId: claimed.payload.taskId,
        replyToken: claimed.payload.replyToken,
        reply: "读竞争下的真实回传",
      });
      expect(replied.isError).toBe(false);
      expect(replied.payload.status).toBe("answered");
      expect(await submitted).toEqual({ status: "completed", reply: "读竞争下的真实回传" });
    } finally {
      reads = (await waitingReader.done) + (await hostReader.done);
      waitingReader.kill();
      hostReader.kill();
    }
    // The contention was real, not a lucky quiet window: the reader did keep the files busy.
    expect(reads).toBeGreaterThan(1000);
  });

  it("兄弟资产 workbuddy-link.mjs 的等待租约写入在外部读竞争下同样正常领取回传", async () => {
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 8000 });
    const app = "antigravity" as const;
    const guide = await env.manager.guide({ app, workspace: env.workspace });
    const laneRoot = guide.args[guide.args.indexOf("--root") + 1] as string;
    const bridgeScript = resolveSessionBridgeScriptPath();
    expect(bridgeScript).toBeTruthy();
    const workbuddyScript = join(dirname(bridgeScript as string), "workbuddy-link.mjs");
    const client = spawnBridgeClient([workbuddyScript, "--root", laneRoot, "--workspace", env.workspace]);
    const init = await client.initialize();
    expect(init.result.serverInfo.name).toBe("superfish-workbuddy-link");
    const paired = await client.call("workbuddy_pair", { code: guide.code });
    expect(paired.isError).toBe(false);
    expect(paired.payload.paired).toBe(true);
    const stateDir = findBridgeStateDir(laneRoot);
    const waitingReader = startStateFileReader([join(stateDir, "waiting.json")], 5000);
    const hostReader = startStateFileReader([join(stateDir, "pair.json"), join(stateDir, "ledger.json")], 5000);
    let reads = 0;
    try {
      const claimPromise = client.call("workbuddy_claim", { waitSeconds: 10 }, 15_000);
      await waitBridgeOnline(env, app);
      await bridgeSleep(2500);
      const submitted = env.manager.submitTask({
        app,
        workspace: env.workspace,
        requestId: "req-read-race-workbuddy",
        text: "兄弟资产读竞争任务",
      });
      const claimed = await claimPromise;
      expect(claimed.isError, JSON.stringify(claimed.payload)).toBe(false);
      expect(claimed.payload.status).toBe("task");
      expect(claimed.payload.text).toBe("兄弟资产读竞争任务");
      const replied = await client.call("workbuddy_reply", {
        taskId: claimed.payload.taskId,
        replyToken: claimed.payload.replyToken,
        reply: "兄弟资产真实回传",
      });
      expect(replied.isError).toBe(false);
      expect(replied.payload.status).toBe("answered");
      expect(await submitted).toEqual({ status: "completed", reply: "兄弟资产真实回传" });
    } finally {
      reads = (await waitingReader.done) + (await hostReader.done);
      waitingReader.kill();
      hostReader.kill();
    }
    expect(reads).toBeGreaterThan(1000);
  });

  it("等待租约路径被永久占用时 bridge_claim 在有界时间内真实报错且不伪造成功，移除后恢复领取回传", async () => {
    const env = makeBridgeOfflineEnv({ replyTimeoutMs: 8000 });
    const app = "antigravity" as const;
    const { client, laneRoot } = await pairBridgeClient(env, app);
    const stateDir = findBridgeStateDir(laneRoot);
    const waitingPath = join(stateDir, "waiting.json");
    // A directory at the lease path makes EVERY rename fail permanently (not a transient reader).
    mkdirSync(waitingPath);
    const started = Date.now();
    const failed = await client.call("bridge_claim", { waitSeconds: 2 }, 10_000);
    const elapsedMs = Date.now() - started;
    expect(failed.isError).toBe(true);
    expect(failed.payload.error).toBe("INTERNAL");
    expect(failed.payload.status).toBeUndefined();
    // Bounded retry only: still a loud, timely failure, never an endless wait or a fake claim.
    expect(elapsedMs).toBeLessThan(8000);

    rmdirSync(waitingPath);
    const claimPromise = client.call("bridge_claim", { waitSeconds: 10 }, 15_000);
    await waitBridgeOnline(env, app);
    const submitted = env.manager.submitTask({
      app,
      workspace: env.workspace,
      requestId: "req-after-permanent-lease-error",
      text: "移除永久占用后的任务",
    });
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    const replied = await client.call("bridge_reply", {
      taskId: claimed.payload.taskId,
      replyToken: claimed.payload.replyToken,
      reply: "恢复后的真实回传",
    });
    expect(replied.isError).toBe(false);
    expect(replied.payload.status).toBe("answered");
    expect(await submitted).toEqual({ status: "completed", reply: "恢复后的真实回传" });
  });
});
