/**
 * Persistent identity pin tests: real AgentLinkService + AgentLinkStore (temporary SQLite)
 * + real agent-link runtime. Synthetic drivers/ports only; no real app, account or network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine";
import { ensureMigrations } from "../src/storage/migrator";
import {
  AgentLinkService,
  type AgentLinkAuthorization,
  type AgentLinkServiceOptions,
} from "../src/app/orchestration/agent-link-service";
import {
  COLD_IDENTITY_MISMATCH_CODE,
  createAgentLinkRuntime,
  type AgentLinkRuntime,
  type AgentLinkRuntimePorts,
  type AgentLinkSelections,
  type LinkAppSelection,
  type LinkBindRequest,
  type LinkEntry,
  type LinkCatalogResponse,
} from "../src/host/agent-link-runtime";
import type {
  LinkApp,
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkEvidence,
  LinkMode,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../src/shared/agent-link";
import { installAgentLinkRelay } from "../src/host/agent-link-relay";

const root = new URL("../", import.meta.url);
const control = join(fileURLToPath(root), "src/storage/migrations/control");
const LOCAL_WORKSPACE = resolvePath(process.cwd(), "identity-fixture-workspace");
const REMOTE_WORKSPACE = resolvePath(process.cwd(), "identity-fixture-remote");
const REMOTE_DEVICE = "remote-1";
const P1 = "fp-account-one";
const P2 = "fp-account-two";

const TIER_LIST: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
const APP_LIST: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];

function clone<T>(value: T): T {
  return structuredClone(value);
}

function capabilities(): LinkCapabilities {
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of TIER_LIST) tiers[tier] = tier === "connector" ? "unsupported" : "available";
  return { tiers, create: true, resume: true, context: true, observe: true };
}

function profileFor(app: LinkApp, workspace: string, deviceId: string): string {
  return `profile:${app}:${deviceId}:${workspace}`;
}

function scopeFor(app: LinkApp, workspace: string, deviceId: string): LinkScope {
  return { app, deviceId, profileId: profileFor(app, workspace, deviceId), workspace };
}

function scopeKey(scope: LinkScope): string {
  return JSON.stringify([scope.deviceId, scope.app, scope.profileId, scope.workspace]);
}

function localScope(app: LinkApp = "dsh"): LinkScope {
  return scopeFor(app, LOCAL_WORKSPACE, "local");
}

function remoteScope(app: LinkApp = "dsh"): LinkScope {
  return scopeFor(app, REMOTE_WORKSPACE, REMOTE_DEVICE);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function until(predicate: () => boolean, limit = 2000): Promise<void> {
  for (let index = 0; index < limit; index += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition not reached");
}

interface DriverCall {
  fingerprint: string;
  scope: LinkScope;
  driverId: number;
  method: "list" | "inspect" | "create" | "send" | "observe" | "close";
  input?: unknown;
}

interface DriverRecord {
  id: number;
  fingerprint: string;
  scope: LinkScope;
  hints: { expectedFingerprint?: string };
  driver: LinkDriver;
  closed: boolean;
}

interface IdentityState {
  fingerprints: Map<string, string | null>;
  targetTitles: Map<string, string>;
  deleted: Set<string>;
  inspectStatus: Map<string, "archived" | "busy" | "auth" | "offline" | "unknown" | "unsupported">;
  driverCapabilities: LinkCapabilities;
  verifiedCapabilities: LinkCapabilities;
  notes: string[];
  notesHook: ((sessionUid: string) => readonly string[] | Promise<readonly string[]>) | null;
  notesReads: string[];
  inspectHook: ((input: {
    nativeId: string; scope: LinkScope; fingerprint: string; state: IdentityState;
  }) => unknown) | null;
  listHook: ((query: string, scope: LinkScope) => unknown) | null;
  createHook: ((input: { title: string; requestId: string; model?: string }, ctx: {
    scope: LinkScope; fingerprint: string; state: IdentityState;
  }) => unknown) | null;
  coldCreateHook: ((scope: LinkScope, hints: { expectedFingerprint?: string; signal?: AbortSignal }) => unknown) | null;
  sendHook: ((input: {
    target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
  }, ctx: { scope: LinkScope; fingerprint: string; state: IdentityState; driverId: number }) => unknown) | null;
  observeHook: ((nativeId: string, ctx: {
    scope: LinkScope; fingerprint: string; state: IdentityState; driverId: number;
  }) => unknown) | null;
  observeTurns: LinkTurn[];
  createCounter: number;
  eventCounter: number;
  drivers: DriverRecord[];
  calls: DriverCall[];
  allow: boolean;
  remoteOnline: boolean;
  authorizeHook: ((context: AgentLinkAuthorization) => boolean) | null;
  hostSessionMap: Map<string, string>;
}

function createState(): IdentityState {
  return {
    fingerprints: new Map([
      [scopeKey(localScope()), P1],
      [scopeKey(remoteScope()), "fp-remote-one"],
    ]),
    targetTitles: new Map(),
    deleted: new Set(),
    inspectStatus: new Map(),
    driverCapabilities: capabilities(),
    verifiedCapabilities: capabilities(),
    notes: ["授权备注甲", "授权备注乙"],
    notesHook: null,
    notesReads: [],
    inspectHook: null,
    listHook: null,
    createHook: null,
    coldCreateHook: null,
    sendHook: null,
    observeHook: null,
    observeTurns: [
      { role: "user", text: "原端历史输入", eventId: "obs-u-1" },
      { role: "assistant", text: "原端历史回复", eventId: "obs-a-1" },
    ],
    createCounter: 0,
    eventCounter: 0,
    drivers: [],
    calls: [],
    allow: true,
    remoteOnline: true,
    authorizeHook: null,
    hostSessionMap: new Map([
      ["host-1", "sess-1"],
      ["host-2", "sess-2"],
      ["host-3", "sess-3"],
      ["host-4", "sess-4"],
      ["host-5", "sess-5"],
      ["host-legacy", "sess-legacy"],
      ["host-remote", "sess-remote"],
      ["host-direct", "sess-direct"],
    ]),
  };
}

function fingerprintFor(state: IdentityState, scope: LinkScope): string | null {
  const key = scopeKey(scope);
  if (state.fingerprints.has(key)) return state.fingerprints.get(key) ?? null;
  return `fp:${scope.app}:${scope.deviceId}`;
}

function setFingerprint(state: IdentityState, scope: LinkScope, fingerprint: string | null): void {
  state.fingerprints.set(scopeKey(scope), fingerprint);
}

function bindRequest(sessionUid: string, overrides: Partial<LinkBindRequest> = {}): LinkBindRequest {
  const deviceId = overrides.deviceId ?? "local";
  const app = overrides.app ?? "dsh";
  const workspace = overrides.workspace ?? (deviceId === "local" ? LOCAL_WORKSPACE : REMOTE_WORKSPACE);
  return {
    sessionUid,
    expectedGeneration: null,
    deviceId,
    app,
    profileId: profileFor(app, workspace, deviceId),
    workspace,
    nativeId: "native-1",
    title: "原会话",
    tier: "sidebar",
    mode: "command",
    keepContext: true,
    ...overrides,
  };
}

function entryOf(result: LinkCatalogResponse, app: LinkApp): LinkEntry {
  const entry = result.entries.find((item) => item.app === app);
  if (!entry) throw new Error(`missing entry ${app}`);
  return entry;
}

function bindingRow(db: SqlDatabase, sessionUid: string): {
  generation: number;
  status: string;
  nativeId: string | null;
  verificationJson: string | null;
  keepContext: number;
  createUnknown: number;
} | undefined {
  return db.prepare(
    `SELECT generation, status, native_id AS nativeId, verification_json AS verificationJson,
            keep_context AS keepContext, create_unknown AS createUnknown
     FROM sf_agent_link_bindings WHERE session_uid = ?`,
  ).get(sessionUid) as
    | {
        generation: number;
        status: string;
        nativeId: string | null;
        verificationJson: string | null;
        keepContext: number;
        createUnknown: number;
      }
    | undefined;
}

function allDbText(db: SqlDatabase): string {
  const bindings = db.prepare("SELECT verification_json AS v FROM sf_agent_link_bindings").all()
    .map((row) => String(row.v ?? ""));
  const requests = db.prepare("SELECT result_json AS v FROM sf_agent_link_requests").all()
    .map((row) => String(row.v ?? ""));
  const turns = db.prepare("SELECT text AS v FROM sf_agent_link_turns").all()
    .map((row) => String(row.v ?? ""));
  return [...bindings, ...requests, ...turns].join("\n");
}

function makeDriver(state: IdentityState, scope: LinkScope, fingerprint: string, caps: LinkCapabilities): DriverRecord {
  const id = state.drivers.length + 1;
  const driver: LinkDriver = {
    scope: { ...scope },
    capabilities: clone(caps),
    list: async (query: string) => {
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "list", input: query });
      if (state.listHook) return (await state.listHook(query, scope)) as { targets: LinkTarget[]; complete: boolean };
      const targets: LinkTarget[] = [];
      for (const [key, title] of state.targetTitles) {
        const separator = key.lastIndexOf("|");
        const owner = key.slice(0, separator);
        const nativeId = key.slice(separator + 1);
        if (owner !== scopeKey(scope) || state.deleted.has(nativeId)) continue;
        if (query.length > 0 && !title.includes(query)) continue;
        targets.push({ ...scope, nativeId, title });
      }
      return { targets, complete: true };
    },
    inspect: async (nativeId: string): Promise<LinkCheck> => {
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "inspect", input: nativeId });
      if (state.inspectHook) {
        const hooked = await state.inspectHook({ nativeId, scope, fingerprint, state });
        if (hooked !== undefined) return hooked as LinkCheck;
      }
      if (state.deleted.has(nativeId)) return { status: "deleted" };
      const forced = state.inspectStatus.get(nativeId);
      if (forced !== undefined) return { status: forced };
      const title = state.targetTitles.get(`${scopeKey(scope)}|${nativeId}`) ?? "原会话";
      return { status: "ready", target: { ...scope, nativeId, title } };
    },
    create: async (input: { title: string; requestId: string; model?: string }): Promise<LinkTarget> => {
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "create", input: clone(input) });
      if (state.createHook) {
        const hooked = await state.createHook(input, { scope, fingerprint, state });
        if (hooked !== undefined) return hooked as LinkTarget;
      }
      state.createCounter += 1;
      const nativeId = `created-${state.createCounter}`;
      state.targetTitles.set(`${scopeKey(scope)}|${nativeId}`, input.title);
      return { ...scope, nativeId, title: input.title };
    },
    send: async (input: {
      target: LinkTarget; requestId: string; text: string; history: LinkTurn[]; notes: string[]; model?: string;
    }): Promise<LinkResult> => {
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "send", input: clone(input) });
      if (state.sendHook) {
        const hooked = await state.sendHook(input, { scope, fingerprint, state, driverId: id });
        if (hooked !== undefined) return hooked as LinkResult;
      }
      state.eventCounter += 1;
      return { status: "completed", reply: `reply:${input.text}`, eventId: `evt-${state.eventCounter}` };
    },
    observe: async (nativeId: string): Promise<LinkTurn[]> => {
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "observe", input: nativeId });
      if (state.observeHook) {
        const hooked = await state.observeHook(nativeId, { scope, fingerprint, state, driverId: id });
        if (hooked !== undefined) return hooked as LinkTurn[];
      }
      return clone(state.observeTurns);
    },
    close: async (): Promise<void> => {
      record.closed = true;
      state.calls.push({ fingerprint, scope: { ...scope }, driverId: id, method: "close" });
    },
  };
  const record: DriverRecord = {
    id,
    fingerprint,
    scope: { ...scope },
    hints: {},
    driver,
    closed: false,
  };
  state.drivers.push(record);
  return record;
}

function makePorts(state: IdentityState): AgentLinkRuntimePorts {
  const ports: AgentLinkRuntimePorts = {
    service: null as unknown as AgentLinkRuntimePorts["service"],
    discoverMetadata: () => APP_LIST.map((app) => ({
      app,
      installed: true,
      executable: resolvePath(process.cwd(), `${app}.exe`),
      dataDir: resolvePath(process.cwd(), `${app}-data`),
      detail: `${app} 合成发现`,
    })),
    verifyApp: (app) => {
      const scope = localScope(app);
      const fingerprint = fingerprintFor(state, scope);
      if (fingerprint === null) return null;
      return { scope, capabilities: clone(state.verifiedCapabilities), fingerprint };
    },
    loadSelections: () => ({}),
    saveSelections: () => undefined,
    validateSelection: (_app, input) => {
      const out: LinkAppSelection = {};
      if (input.executable !== undefined) out.installDir = dirname(input.executable);
      if (input.dataDir !== undefined) out.dataDir = input.dataDir;
      return out;
    },
    listRemoteDevices: () => [{ deviceId: REMOTE_DEVICE, label: "合成远端设备", online: state.remoteOnline }],
    isDirectReady: () => true,
    isCommandReady: () => true,
    getHostSession: (sessionUid) => ({
      sessionUid,
      cwd: LOCAL_WORKSPACE,
    }),
    resolveSessionUid: (hostSessionId) => state.hostSessionMap.get(hostSessionId) ?? null,
    canonicalWorkspace: (workspace) => (isAbsolute(workspace) ? workspace : null),
    deriveProfileId: (app, info) => profileFor(app, info.workspace, info.deviceId),
    getAuthorizedNotes: async (sessionUid) => {
      state.notesReads.push(sessionUid);
      if (state.notesHook) return [...(await state.notesHook(sessionUid))];
      return [...state.notes];
    },
    createDriver: (scope, hints) => {
      if (state.coldCreateHook) {
        return state.coldCreateHook(scope, hints) as ReturnType<AgentLinkRuntimePorts["createDriver"]>;
      }
      const fingerprint = fingerprintFor(state, scope);
      if (fingerprint === null) return null;
      if (hints.expectedFingerprint !== undefined && hints.expectedFingerprint !== fingerprint) return null;
      const record = makeDriver(state, scope, fingerprint, state.driverCapabilities);
      record.hints = { ...(hints.expectedFingerprint !== undefined ? { expectedFingerprint: hints.expectedFingerprint } : {}) };
      return { driver: record.driver, expectedFingerprint: fingerprint };
    },
    readFingerprint: (scope) => fingerprintFor(state, scope),
    remoteBridge: {
      supportsDevice: (deviceId) => deviceId === REMOTE_DEVICE,
      catalogEntries: async () => [],
      verifyApp: async (deviceId, app) => {
        const scope = scopeFor(app, REMOTE_WORKSPACE, deviceId);
        const fingerprint = fingerprintFor(state, scope);
        if (fingerprint === null) return { ok: false, reason: "合成远端无法核验" };
        return { ok: true, scope, capabilities: clone(state.verifiedCapabilities), fingerprint };
      },
      canonicalWorkspace: async (_deviceId, workspace) => {
        if (!isAbsolute(workspace)) throw new Error("invalid workspace");
        return workspace;
      },
      deriveProfileId: async (app, scopeInfo) => profileFor(app, scopeInfo.workspace, scopeInfo.deviceId),
      readFingerprint: async (scope) => fingerprintFor(state, scope),
      invalidateVerification: () => undefined,
    },
  };
  return ports;
}

let dir: string;
let seedPath: string;
let serial = 0;
let clock = 0;
const openDbs: SqlDatabase[] = [];

function nowStamp(): string {
  clock += 1;
  return new Date(Date.UTC(2026, 11, 29, 0, 0, 0) + clock * 1000).toISOString();
}

function openCopiedDb(): { db: SqlDatabase; path: string } {
  const path = join(dir, `identity-${++serial}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return { db, path };
}

interface IdentityHarness {
  db: SqlDatabase;
  path: string;
  service: AgentLinkService;
  runtime: AgentLinkRuntime;
  ports: AgentLinkRuntimePorts;
  state: IdentityState;
}

function serviceOptions(state: IdentityState, extra: Partial<AgentLinkServiceOptions> = {}): AgentLinkServiceOptions {
  const allow = (context: AgentLinkAuthorization): boolean =>
    state.allow && (state.authorizeHook === null || state.authorizeHook(context));
  return {
    now: nowStamp,
    authorize: allow,
    authorizeNotes: allow,
    ...extra,
  };
}

function createHarness(extraOptions: Partial<AgentLinkServiceOptions> = {}): IdentityHarness {
  const { db, path } = openCopiedDb();
  const state = createState();
  const service = new AgentLinkService(db, serviceOptions(state, extraOptions));
  const ports = makePorts(state);
  (ports as { service: AgentLinkRuntimePorts["service"] }).service = service;
  const runtime = createAgentLinkRuntime(ports);
  return { db, path, service, runtime, ports, state };
}

/** Reopen the same persistent DB with a fresh service/runtime (empty process caches). */
async function reopenHarness(
  h: IdentityHarness,
  options: { disposeOld?: boolean; recoverWithoutDispose?: boolean } = {},
): Promise<IdentityHarness> {
  if (options.disposeOld !== false) await h.runtime.dispose();
  if (options.recoverWithoutDispose !== true) {
    try {
      h.db.close();
    } catch {
      /* already closed */
    }
  }
  const db = openSqlite(h.path);
  openDbs.push(db);
  const service = new AgentLinkService(db, serviceOptions(h.state));
  const ports = makePorts(h.state);
  (ports as { service: AgentLinkRuntimePorts["service"] }).service = service;
  const runtime = createAgentLinkRuntime(ports);
  return { ...h, db, service, runtime, ports };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-agent-link-identity-"));
  seedPath = join(dir, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

describe("冷启受信不符的持久隔离边界（真实 runtime + service + SQLite store）", () => {
  it("请求等待期间清除、解绑或重绑到新代次/新范围：晚到受信不符不隔离、不改写新 pin 与新留存", async () => {
    for (const scenario of ["clear", "unbind", "rebind"] as const) {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("sess-1"));
      const first = await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "id-old", text: "旧上下文机密ID",
      });
      expect(first.status, scenario).toBe("completed");
      const reopened = await reopenHarness(h);
      const entered = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      reopened.state.coldCreateHook = async () => {
        entered.resolve(undefined);
        await gate.promise;
        throw Object.assign(new Error("trusted cold mismatch"), { code: COLD_IDENTITY_MISMATCH_CODE });
      };
      const sendsBefore = reopened.state.calls.filter((call) => call.method === "send").length;
      const pending = reopened.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: `cold-late-${scenario}`, text: "旧请求不得投递",
      });
      await entered.promise;
      if (scenario === "clear") {
        await reopened.service.clear("sess-1", 1);
        reopened.db.prepare(
          "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
        ).run("sess-1", 2, 1, "user", "清除后新留存", "evt-clear-new", "clear-new-req", "2026-12-29T00:00:00.000Z");
        reopened.db.prepare(
          "INSERT INTO sf_agent_link_requests (request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run("clear-new-req", "sess-1", 2, "turn", "synthetic-clear-hash", "completed",
          JSON.stringify({ status: "completed", reply: "清除后新回复" }), "2026-12-29T00:00:00.000Z", "2026-12-29T00:00:00.000Z");
      } else {
        await reopened.service.unbind("sess-1", 1);
      }
      if (scenario === "rebind") {
        const newScope = scopeFor("codex", LOCAL_WORKSPACE, "local");
        setFingerprint(reopened.state, newScope, "fp-new-generation");
        const newDriver = makeDriver(reopened.state, newScope, "fp-new-generation", capabilities());
        await reopened.service.registerDriver(newDriver.driver);
        const rebound = await reopened.service.bindExisting({
          sessionUid: "sess-1",
          deviceId: "local",
          app: "codex",
          profileId: newScope.profileId,
          workspace: newScope.workspace,
          nativeId: "native-new",
          title: "新代次目标",
          tier: "sidebar",
          mode: "command",
          expectedGeneration: 0,
          keepContext: true,
        });
        expect(rebound.generation, scenario).toBe(3);
        reopened.db.prepare(
          "INSERT INTO sf_agent_link_turns (session_uid, generation, seq, role, text, event_id, request_id, created_at) VALUES (?,?,?,?,?,?,?,?)",
        ).run("sess-1", 3, 1, "user", "新代次留存", "evt-rebind-new", "rebind-new-req", "2026-12-29T00:00:00.000Z");
        reopened.db.prepare(
          "INSERT INTO sf_agent_link_requests (request_id, session_uid, generation, kind, payload_hash, status, result_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
        ).run("rebind-new-req", "sess-1", 3, "turn", "synthetic-rebind-hash", "completed",
          JSON.stringify({ status: "completed", reply: "新代次留存回复" }), "2026-12-29T00:00:00.000Z", "2026-12-29T00:00:00.000Z");
      }
      gate.resolve(undefined);
      const result = await pending;
      expect(result, scenario).toEqual({ status: "rejected", reason: "generation_mismatch" });
      expect(reopened.state.calls.filter((call) => call.method === "send"), scenario).toHaveLength(sendsBefore);
      if (scenario === "clear") {
        expect(reopened.service.getBinding("sess-1"), scenario).toMatchObject({ generation: 2, status: "ready" });
        expect(reopened.service.getBindingIdentity("sess-1"), scenario).toEqual({ fingerprint: P1, generation: 2, broken: false });
        expect(reopened.db.prepare("SELECT text FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").all())
          .toEqual([{ text: "清除后新留存" }]);
        const newReceipt = reopened.db.prepare(
          "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'clear-new-req'",
        ).get() as { status: string; resultJson: string };
        expect(newReceipt.status, scenario).toBe("completed");
        expect(newReceipt.resultJson, scenario).toContain("清除后新回复");
      } else if (scenario === "unbind") {
        expect(reopened.service.getBinding("sess-1"), scenario).toMatchObject({ generation: 2, status: "unbound" });
        expect(reopened.service.getBindingIdentity("sess-1"), scenario).toBeNull();
      } else {
        expect(reopened.service.getBinding("sess-1"), scenario).toMatchObject({
          generation: 3, app: "codex", status: "ready",
        });
        expect(reopened.service.getBindingIdentity("sess-1"), scenario).toEqual({
          fingerprint: "fp-new-generation", generation: 3, broken: false,
        });
        expect(reopened.db.prepare("SELECT text FROM sf_agent_link_turns WHERE session_uid = 'sess-1'").all())
          .toEqual([{ text: "新代次留存" }]);
        const newReceipt = reopened.db.prepare(
          "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'rebind-new-req'",
        ).get() as { status: string; resultJson: string };
        expect(newReceipt.status, scenario).toBe("completed");
        expect(newReceipt.resultJson, scenario).toContain("新代次留存回复");
      }
      await reopened.runtime.dispose();
    }
  });

});

describe("冷启错误 driver.scope 只拒发不清文，真实摘要变化才隔离（对照 offline）", () => {
  it("范围错误与 offline 保留原身份和两条留存并只关错误驱动一次；摘要真的变化才清空留存", async () => {
    const scopeA = localScope("dsh");
    const seedDirect = async () => {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("sess-1", { mode: "direct", tier: "sidebar", keepContext: true }));
      const sent = await h.runtime.sendForMode("direct", {
        sessionUid: "sess-1", generation: 1, requestId: "seed-scope", text: "原身份合成输入",
      });
      expect(sent.status).toBe("completed");
      expect(h.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get()).toMatchObject({ count: 2 });
      return reopenHarness(h);
    };

    // Wrong driver.scope carries no same-domain identity evidence: refuse, close that exact
    // driver once, and keep the old pin plus both retained turns untouched.
    const wrong = await seedDirect();
    wrong.state.fingerprints.set(scopeKey(scopeA), null);
    let wrongDriverId = 0;
    wrong.state.coldCreateHook = () => {
      const wrongScope = { ...scopeA, workspace: `${scopeA.workspace}/other` };
      const record = makeDriver(wrong.state, wrongScope, P1, capabilities());
      wrongDriverId = record.id;
      return { driver: record.driver, expectedFingerprint: P1 };
    };
    const wrongSendsBefore = wrong.state.calls.filter((call) => call.method === "send").length;
    const wrongResult = await wrong.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "scope-wrong", text: "不得发送",
    });
    expect(wrongResult).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(wrong.state.calls.filter((call) => call.method === "send")).toHaveLength(wrongSendsBefore);
    expect(wrong.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 2 });
    expect(wrong.service.getBinding("sess-1")).toMatchObject({
      generation: 1, status: "ready", mode: "direct", keepContext: true,
    });
    expect(wrong.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    expect(wrongDriverId).toBeGreaterThan(0);
    expect(wrong.state.calls.filter((call) => call.method === "close" && call.driverId === wrongDriverId))
      .toHaveLength(1);
    await wrong.runtime.dispose();

    // Offline/ordinary failure with the same unreadable live fingerprint still only refuses.
    const offline = await seedDirect();
    offline.state.fingerprints.set(scopeKey(scopeA), null);
    offline.state.coldCreateHook = () => {
      throw new Error("synthetic offline");
    };
    const offlineResult = await offline.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "scope-offline", text: "不得发送",
    });
    expect(offlineResult).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(offline.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 2 });
    expect(offline.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    await offline.runtime.dispose();

    // Control: a genuinely different trusted live fingerprint is the real identity change.
    const changed = await seedDirect();
    changed.state.fingerprints.set(scopeKey(scopeA), P2);
    const changedResult = await changed.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "scope-changed", text: "不得发送",
    });
    expect(changedResult).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(changed.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 0 });
    expect(changed.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "mismatch" });
    expect(changed.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    await changed.runtime.dispose();
  });
});

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      /* already closed */
    }
  }
});

afterAll(() => {
  if (dir && dirname(dir) === tmpdir() && basename(dir).startsWith("sf-agent-link-identity-")) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

describe("冷启同域不同摘要：受信工厂返回非空不同摘要隔离己方旧代次，空/畸形不误隔离", () => {
  const FP_CHANGED = "fp-changed";

  async function seedTwoTurns() {
    const scopeA = localScope("dsh");
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1", { mode: "direct", tier: "sidebar", keepContext: true }));
    const sent = await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "seed-digest", text: "同域摘要对照输入",
    });
    expect(sent.status).toBe("completed");
    expect(h.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 2 });
    const reopened = await reopenHarness(h);
    reopened.state.fingerprints.set(scopeKey(scopeA), null);
    return { reopened, scopeA };
  }

  it("结构合法、scope 完全一致、能力可信但 expectedFingerprint 为明确不同的非空摘要：隔离己方旧代次并清文，零发送、驱动仅关一次", async () => {
    const { reopened, scopeA } = await seedTwoTurns();
    let driverId = 0;
    reopened.state.coldCreateHook = () => {
      const record = makeDriver(reopened.state, scopeA, FP_CHANGED, capabilities());
      driverId = record.id;
      return { driver: record.driver, expectedFingerprint: FP_CHANGED };
    };
    const sendsBefore = reopened.state.calls.filter((call) => call.method === "send").length;
    const result = await reopened.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "digest-changed", text: "不得发送",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(reopened.state.calls.filter((call) => call.method === "send")).toHaveLength(sendsBefore);
    expect(reopened.db.prepare(
      "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
    ).get()).toMatchObject({ count: 0 });
    expect(reopened.service.getBinding("sess-1")).toMatchObject({
      generation: 1, status: "mismatch", mode: "direct", keepContext: false,
    });
    expect(reopened.service.getBindingIdentity("sess-1")).toEqual({
      fingerprint: P1, generation: 1, broken: true,
    });
    expect(driverId).toBeGreaterThan(0);
    expect(reopened.state.calls.filter((call) => call.method === "close" && call.driverId === driverId))
      .toHaveLength(1);
    await reopened.runtime.dispose();
  });

  it("空或畸形 produced 摘要不误隔离：拒发 driver_unavailable、留存保留、pin 未坏、驱动仅关一次", async () => {
    const cases: Array<[string, unknown]> = [
      ["missing", undefined],
      ["empty-string", ""],
      ["space-only", "  "],
      ["tabs-newline", "\t\n "],
      ["leading-space", " fp-a"],
      ["trailing-space", "fp-a "],
      ["inner-space", "fp a"],
      ["punctuation-only", "---"],
      ["control-char", "fp-\u0000-a"],
      ["oversized", "a".repeat(513)],
      ["object", { fingerprint: "not-a-string" }],
      ["number", 42],
      ["boolean", true],
    ];
    for (const [name, malformed] of cases) {
      const { reopened, scopeA } = await seedTwoTurns();
      let driverId = 0;
      reopened.state.coldCreateHook = () => {
        const record = makeDriver(reopened.state, scopeA, P1, capabilities());
        driverId = record.id;
        return { driver: record.driver, expectedFingerprint: malformed };
      };
      const sendsBefore = reopened.state.calls.filter((call) => call.method === "send").length;
      const result = await reopened.runtime.sendForMode("direct", {
        sessionUid: "sess-1", generation: 1, requestId: `digest-malformed-${name}`, text: "不得发送",
      });
      expect(result, name).toEqual({ status: "rejected", reason: "driver_unavailable" });
      expect(reopened.state.calls.filter((call) => call.method === "send"), name).toHaveLength(sendsBefore);
      expect(reopened.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get(), name).toMatchObject({ count: 2 });
      expect(reopened.service.getBinding("sess-1"), name).toMatchObject({
        generation: 1, status: "ready", mode: "direct", keepContext: true,
      });
      expect(reopened.service.getBindingIdentity("sess-1"), name).toEqual({
        fingerprint: P1, generation: 1, broken: false,
      });
      expect(driverId, name).toBeGreaterThan(0);
      expect(reopened.state.calls.filter((call) => call.method === "close" && call.driverId === driverId), name)
        .toHaveLength(1);
      await reopened.runtime.dispose();
    }
  });

  it("空白、带空格或畸形的实时摘要不当作变化：拒发 driver_unavailable、留存保留、pin 未坏、零关闭", async () => {
    const cases: Array<[string, unknown]> = [
      ["space", "   "],
      ["tabs-newline", "\t\r\n "],
      ["leading-space", " fp-changed"],
      ["trailing-space", "fp-changed "],
      ["inner-space", "fp changed"],
      ["punctuation-only", "---"],
      ["control-char", "fp\u0000changed"],
      ["object", { fingerprint: "fp-changed" }],
      ["number", 7],
    ];
    for (const [name, bad] of cases) {
      const { reopened, scopeA } = await seedTwoTurns();
      reopened.state.fingerprints.set(scopeKey(scopeA), bad as string | null);
      reopened.state.coldCreateHook = () => null;
      const sendsBefore = reopened.state.calls.filter((call) => call.method === "send").length;
      const closesBefore = reopened.state.calls.filter((call) => call.method === "close").length;
      const result = await reopened.runtime.sendForMode("direct", {
        sessionUid: "sess-1", generation: 1, requestId: `live-bad-${name}`, text: "不得发送",
      });
      expect(result, name).toEqual({ status: "rejected", reason: "driver_unavailable" });
      expect(reopened.state.calls.filter((call) => call.method === "close"), name).toHaveLength(closesBefore);
      expect(reopened.state.calls.filter((call) => call.method === "send"), name).toHaveLength(sendsBefore);
      expect(reopened.db.prepare(
        "SELECT COUNT(*) AS count FROM sf_agent_link_turns WHERE session_uid = 'sess-1'",
      ).get(), name).toMatchObject({ count: 2 });
      expect(reopened.service.getBinding("sess-1"), name).toMatchObject({
        generation: 1, status: "ready", mode: "direct", keepContext: true,
      });
      expect(reopened.service.getBindingIdentity("sess-1"), name).toEqual({
        fingerprint: P1, generation: 1, broken: false,
      });
      await reopened.runtime.dispose();
    }
  });

  it("produced 摘要缺省保留可选契约：仅可信当前摘要可读且匹配旧基线时允许发送，不凭旧 hint 直接放行", async () => {
    const { reopened, scopeA } = await seedTwoTurns();
    reopened.state.fingerprints.set(scopeKey(scopeA), P1);
    reopened.state.coldCreateHook = () => {
      const record = makeDriver(reopened.state, scopeA, P1, capabilities());
      return { driver: record.driver };
    };
    const sendsBefore = reopened.state.calls.filter((call) => call.method === "send").length;
    const result = await reopened.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "missing-produced-ok", text: "兼容旧端口发送",
    });
    expect(result).toMatchObject({ status: "completed", reply: "reply:兼容旧端口发送" });
    expect(reopened.state.calls.filter((call) => call.method === "send")).toHaveLength(sendsBefore + 1);
    expect(reopened.service.getBinding("sess-1")).toMatchObject({
      generation: 1, status: "ready", mode: "direct",
    });
    expect(reopened.service.getBindingIdentity("sess-1")).toEqual({
      fingerprint: P1, generation: 1, broken: false,
    });
    await reopened.runtime.dispose();
  });
});

describe("持久绑定身份摘要：绑定确认、待建与公共视图", () => {
  it("既有目标与首次待建都在确认时保存身份钉；能力刷新不覆盖，公共/驱动视图不泄露", async () => {
    const h = createHarness();
    const bound = await h.runtime.handle.bind(bindRequest("sess-1"));
    expect(bound.binding).toMatchObject({ generation: 1, nativeId: "native-1", status: "ready" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    const stored = bindingRow(h.db, "sess-1")!;
    expect(stored.verificationJson).toContain(P1);
    expect(JSON.parse(stored.verificationJson!)).toHaveProperty("_bindingIdentity");
    // Public views never project the raw identity fingerprint or internal pin.
    expect(JSON.stringify(bound)).not.toContain(P1);
    expect(JSON.stringify(await h.runtime.handle.binding({ sessionUid: "sess-1" }))).not.toContain(P1);
    expect(JSON.stringify(await h.runtime.handle.binding({ sessionUid: "sess-1" }))).not.toContain("_bindingIdentity");
    expect(JSON.stringify(h.service.getBinding("sess-1"))).not.toContain(P1);
    expect(JSON.stringify(h.service.getBinding("sess-1"))).not.toContain("_bindingIdentity");
    // A client-supplied proof-like field is ignored; only the runtime-confirmed identity is pinned.
    const forged = await h.runtime.handle.bind({
      ...bindRequest("sess-forged", { nativeId: "native-forged" }),
      identityFingerprint: "forged-proof",
    } as unknown as LinkBindRequest);
    expect(JSON.stringify(forged)).not.toContain("forged-proof");
    expect(h.service.getBindingIdentity("sess-forged")).toEqual({ fingerprint: P1, generation: 1, broken: false });

    // First pending bind pins the same trusted identity; first send creates exactly one target.
    const pendingBind = await h.runtime.handle.bind(bindRequest("sess-pending", { nativeId: null, title: "首次待建" }));
    expect(pendingBind.binding).toMatchObject({ nativeId: null, status: "pending", generation: 1 });
    expect(h.service.getBindingIdentity("sess-pending")).toEqual({ fingerprint: P1, generation: 1, broken: false });

    const first = await h.runtime.sendForMode("command", {
      sessionUid: "sess-pending", generation: 1, requestId: "pending-1", text: "首次待建原文",
    });
    expect(first).toEqual({ status: "completed", reply: "reply:首次待建原文", eventId: expect.any(String) });
    const afterFirst = h.service.getBinding("sess-pending")!;
    expect(afterFirst.nativeId).toBe("created-1");
    expect(afterFirst.generation).toBe(2);
    expect(h.service.getBindingIdentity("sess-pending")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    const sendRecords = h.state.calls.filter((call) => call.method === "send");
    expect(sendRecords).toHaveLength(1);
    expect(JSON.stringify(sendRecords[0]!.input)).not.toContain(P1);
    expect(JSON.stringify(sendRecords[0]!.input)).toContain("首次待建原文");

    const second = await h.runtime.sendForMode("command", {
      sessionUid: "sess-pending", generation: 2, requestId: "pending-2", text: "第二轮",
    });
    expect(second.status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.service.getBindingIdentity("sess-pending")).toEqual({ fingerprint: P1, generation: 2, broken: false });
  });

  it("旧记录缺少身份摘要：绑定仍可见，但运行时拒绝读取与投递、不静默补签，显式重绑后恢复", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-legacy"));
    const row = bindingRow(h.db, "sess-legacy")!;
    const parsed = JSON.parse(row.verificationJson!) as Record<string, unknown>;
    delete parsed._bindingIdentity;
    h.db.prepare("UPDATE sf_agent_link_bindings SET verification_json = ? WHERE session_uid = ?")
      .run(JSON.stringify(parsed), "sess-legacy");
    expect(h.service.getBindingIdentity("sess-legacy")).toBeNull();

    const visible = await h.runtime.handle.binding({ sessionUid: "sess-legacy" });
    expect(visible.binding).toMatchObject({ sessionUid: "sess-legacy", generation: 1, status: "ready" });
    expect(JSON.stringify(visible)).not.toContain(P1);
    const callsBefore = h.state.calls.length;
    const notesBefore = h.state.notesReads.length;

    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-legacy", generation: 1, requestId: "legacy-send", text: "不得投递",
    })).toEqual({ status: "rejected", reason: "identity_unverified" });
    await expect(h.runtime.handle.observe({ sessionUid: "sess-legacy", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "UNAVAILABLE" });
    await expect(h.runtime.handle.targets({
      sessionUid: "sess-legacy", deviceId: "local", app: "dsh", query: "",
    })).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.runtime.resolveSendBinding("host-legacy")).toEqual({
      sessionUid: "sess-legacy", generation: 1, mode: "command",
    });
    // Resolve is only route classification: the persisted active binding is returned so the
    // async identity gate (not a native-inference fallback) decides the send outcome.
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-legacy", generation: 1, requestId: "legacy-send-after-resolve", text: "解析后仍不得投递",
    })).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(await h.runtime.forwardSummary("sess-legacy")).toBeNull();
    expect(h.state.calls).toHaveLength(callsBefore);
    expect(h.state.notesReads).toHaveLength(notesBefore);
    expect(bindingRow(h.db, "sess-legacy")!.verificationJson).not.toContain("_bindingIdentity");

    // Probing does not silently backfill the old binding either.
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(bindingRow(h.db, "sess-legacy")!.verificationJson).not.toContain("_bindingIdentity");
    expect(h.service.getBindingIdentity("sess-legacy")).toBeNull();

    // Explicit unbind → bind is the only path that writes a fresh pin.
    await h.runtime.handle.unbind({ sessionUid: "sess-legacy", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("sess-legacy", { expectedGeneration: null }));
    expect(rebound.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-legacy")).toEqual({ fingerprint: P1, generation: 3, broken: false });
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-legacy", generation: 3, requestId: "legacy-fresh", text: "重新绑定后发送",
    })).status).toBe("completed");
  });
});

describe("身份钉与公开代次镜像解耦（v2 回归）", () => {
  it("同指纹下直接推进 binding.generation：旧代次 CAS 拒绝，新代次 send/uncertain/observe/targets/forward 可用，换号与 broken pin 仍拒绝", async () => {
    const h = createHarness();
    h.state.targetTitles.set(`${scopeKey(localScope())}|native-1`, "原会话");
    const bound = await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: "native-1", mode: "direct" }));
    expect(bound.binding?.generation).toBe(1);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "bump-1", text: "代次推进前",
    })).toEqual({ status: "completed", reply: "reply:代次推进前", eventId: expect.any(String) });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);

    // Same control as the browser 409 harness: public generation advances by direct SQL,
    // while the identity pin's audit mirror keeps the old generation value.
    h.db.prepare("UPDATE sf_agent_link_bindings SET generation = generation + 1 WHERE session_uid = ?").run("sess-1");
    expect(bindingRow(h.db, "sess-1")!.generation).toBe(2);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    expect(h.service.getBinding("sess-1")?.generation).toBe(2);

    const sendsAfterInit = h.state.calls.filter((call) => call.method === "send").length;
    // The public generation CAS still rejects stale requests and delivers nothing.
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "bump-stale", text: "旧代次不得发送",
    })).toEqual({ status: "rejected", reason: "generation_mismatch" });
    expect(await h.service.sendTurn({
      sessionUid: "sess-1", requestId: "bump-stale-core", text: "旧代次核心也不得发送", expectedGeneration: 1,
    })).toMatchObject({ status: "rejected", reason: "STALE_BINDING" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(sendsAfterInit);

    // The identity pin mirror must not block a fresh generation with the same live fingerprint.
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({ sessionUid: "sess-1", generation: 2, mode: "direct" });
    expect(await h.runtime.forwardSummary("sess-1")).toEqual({
      app: "dsh", mode: "direct", generation: 2, title: "原会话", deviceId: "local",
    });
    const sentAfterBump = await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 2, requestId: "bump-2", text: "代次推进后",
    });
    expect(sentAfterBump).toEqual({ status: "completed", reply: "reply:代次推进后", eventId: expect.any(String) });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });

    // Temporary unreadability still fails closed without corrupting the pin; restoring lets it resume.
    setFingerprint(h.state, localScope(), null);
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 2, requestId: "bump-unverified", text: "不可读不得发送",
    })).toEqual({ status: "rejected", reason: "identity_unverified" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    setFingerprint(h.state, localScope(), P1);

    // The browser scenario's uncertain direct receipt is recorded as uncertain, not rejected.
    h.state.sendHook = () => ({ status: "uncertain", reason: "synthetic-uncertain" });
    const uncertain = await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 2, requestId: "bump-uncertain", text: "不确定文本",
    });
    expect(uncertain).toEqual({ status: "uncertain", reason: "synthetic-uncertain" });
    expect(uncertain).not.toHaveProperty("reply");
    expect(h.state.calls.filter((call) => call.method === "send").at(-1)?.input).toMatchObject({
      requestId: "bump-uncertain", text: "不确定文本",
    });
    expect(h.service.getBinding("sess-1")?.status).toBe("unknown");
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    h.state.sendHook = null;

    // Observe and target listing remain available for the same live identity and current generation.
    const observed = await h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 2 });
    expect(observed.turns.map((turn) => turn.eventId)).toEqual(["obs-u-1", "obs-a-1"]);
    const listed = await h.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    });
    expect(listed).toEqual({
      targets: [{ ...localScope(), nativeId: "native-1", title: "原会话" }],
      complete: true,
    });

    // Fingerprint drift is still a real identity change even when the pin mirror already lagged.
    const sendsBeforeDrift = h.state.calls.filter((call) => call.method === "send").length;
    setFingerprint(h.state, localScope(), P2);
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 2, requestId: "bump-drift", text: "换号不得发送",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(sendsBeforeDrift);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);

    // A broken pin stays rejected even if the fingerprint returns, until explicit rebind.
    setFingerprint(h.state, localScope(), P1);
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 2, requestId: "bump-broken", text: "坏 pin 不得发送",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(sendsBeforeDrift);
    expect((await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 2 })).binding).toBeNull();
    const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
      nativeId: "native-1", mode: "direct", expectedGeneration: null,
    }));
    expect(rebound.binding?.generation).toBe(4);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 4, broken: false });
    expect((await h.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 4, requestId: "bump-rebound", text: "重绑后发送",
    })).status).toBe("completed");
  });
});

describe("冷启动直传解析与失败关闭（route classification only）", () => {
  it("Codex 直传在无驱动/实时摘要不可读的冷启动仍解析为 direct；sendForMode 拒绝零发送零备注，恢复可读后按持久钉安全续发", async () => {
    const h = createHarness();
    const codexScope = localScope("codex");
    const codexFp = fingerprintFor(h.state, codexScope)!;
    const bound = await h.runtime.handle.bind(bindRequest("sess-1", {
      app: "codex", nativeId: "codex-native-1", mode: "direct",
    }));
    expect(bound.binding).toMatchObject({ generation: 1, app: "codex", mode: "direct", status: "ready" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: codexFp, generation: 1, broken: false });

    // Cold start: process driver cache is empty and the host Codex live fingerprint is null
    // until its driver exists. Routing must still classify the persisted direct binding.
    setFingerprint(h.state, codexScope, null);
    const cold = await reopenHarness(h);
    expect(cold.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: codexFp, generation: 1, broken: false });
    expect(cold.runtime.resolveSendBinding("host-1")).toEqual({
      sessionUid: "sess-1", generation: 1, mode: "direct",
    });
    const callsBefore = cold.state.calls.length;
    const notesBefore = cold.state.notesReads.length;
    const denied = await cold.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-1", text: "冷启动不得回落或发送",
    });
    expect(denied).toMatchObject({ status: "rejected" });
    expect(denied).not.toHaveProperty("reply");
    expect(cold.state.calls).toHaveLength(callsBefore);
    expect(cold.state.notesReads).toHaveLength(notesBefore);
    expect(cold.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: codexFp, generation: 1, broken: false });

    // Same persisted pin + restored live fingerprint: lazy mount sends exactly once.
    setFingerprint(cold.state, codexScope, codexFp);
    const sent = await cold.runtime.sendForMode("direct", {
      sessionUid: "sess-1", generation: 1, requestId: "cold-2", text: "冷启动恢复后发送",
    });
    expect(sent).toMatchObject({ status: "completed", reply: "reply:冷启动恢复后发送" });
    expect(cold.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(cold.state.notesReads).toHaveLength(notesBefore + 1);
    expect(cold.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: codexFp, generation: 1, broken: false });
  });
});

describe("换号重探测负例、显式重绑正例与无泄露", () => {
  it("重探测换号不能让旧绑定恢复：拒绝发送/旁观/列目标/回放；清除旧文与旧回复后显式重绑才可继续", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    h.state.notes = ["旧私密备注"];
    const first = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "secret-1", text: "旧私密输入",
    });
    expect(first).toEqual({ status: "completed", reply: "reply:旧私密输入", eventId: expect.any(String) });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);
    const oldDriver = h.state.drivers[0]!;
    expect(oldDriver.closed).toBe(false);

    setFingerprint(h.state, localScope(), P2);
    const probed = await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(entryOf(probed, "dsh").scope).toEqual(localScope());
    expect(oldDriver.closed).toBe(true);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });

    const callsBefore = h.state.calls.length;
    const notesBefore = h.state.notesReads.length;
    const rejected = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "secret-2", text: "不得发出的新文本", notes: ["新备注"],
    });
    expect(rejected).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.state.notesReads).toHaveLength(notesBefore);
    expect(h.state.calls).toHaveLength(callsBefore);
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(allDbText(h.db)).not.toContain("旧私密输入");
    expect(allDbText(h.db)).not.toContain("旧私密备注");
    expect(allDbText(h.db)).not.toContain("reply:旧私密输入");
    expect(allDbText(h.db)).not.toContain("不得发出的新文本");
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    expect((await h.runtime.handle.binding({ sessionUid: "sess-1" })).binding).toMatchObject({
      generation: 1, status: "mismatch",
    });

    // Replaying the old completed requestId must not return the old reply or resend.
    const replay = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "secret-1", text: "旧私密输入", notes: ["旧私密备注"],
    });
    expect(replay).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(replay).not.toHaveProperty("reply");
    expect(h.state.calls).toHaveLength(callsBefore);
    await expect(h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    await expect(h.runtime.handle.targets({
      sessionUid: "sess-1", deviceId: "local", app: "dsh", query: "",
    })).rejects.toMatchObject({ code: "MISMATCH" });
    expect(await h.service.verifyBinding("sess-1")).toEqual({ status: "rejected", reason: "IDENTITY_CHANGED" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    expect(h.runtime.resolveSendBinding("host-1")).toEqual({
      sessionUid: "sess-1", generation: 1, mode: "command",
    });
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "secret-after-resolve", text: "解析后仍不得发送",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(await h.runtime.forwardSummary("sess-1")).toBeNull();
    expect(h.state.calls).toHaveLength(callsBefore);
    expect(h.state.notesReads).toHaveLength(notesBefore);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });

    // Re-probing the new account again still cannot revive the old binding.
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "secret-3", text: "重探测也不恢复",
    })).toEqual({ status: "rejected", reason: "identity_changed" });

    // Explicit rebind (unbind → bind) advances generation and pins the new account identity.
    expect((await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 })).binding).toBeNull();
    expect(bindingRow(h.db, "sess-1")!.verificationJson).toBeNull();
    const rebound = await h.runtime.handle.bind(bindRequest("sess-1", { expectedGeneration: null }));
    expect(rebound.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P2, generation: 3, broken: false });
    h.state.notes = ["新账号备注"];
    const callsBeforeFresh = h.state.calls.length;
    const fresh = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 3, requestId: "fresh-1", text: "新账号消息",
    });
    expect(fresh).toEqual({ status: "completed", reply: "reply:新账号消息", eventId: expect.any(String) });
    const freshSend = h.state.calls.slice(callsBeforeFresh).find((call) => call.method === "send")!;
    expect(freshSend.fingerprint).toBe(P2);
    const freshInput = freshSend.input as {
      text: string; history: LinkTurn[]; notes: string[];
    };
    expect(freshInput.text).toBe("新账号消息");
    expect(freshInput.history).toEqual([]);
    expect(freshInput.notes).toEqual(["新账号备注"]);
    expect(JSON.stringify(freshInput)).not.toMatch(/旧私密|reply:旧私密输入/);
    expect(allDbText(h.db)).not.toContain("旧私密输入");
    expect(allDbText(h.db)).not.toContain("reply:旧私密输入");
    expect(allDbText(h.db)).not.toContain("旧私密备注");
  });
});

describe("存储更新路径保留身份钉", () => {
  it("同身份清除上下文与拒绝路径只改能力/状态，身份钉随代次保留；发送前无旧上下文/旧回复", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "清除前输入",
    })).status).toBe("completed");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);

    const cleared = await h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(cleared.binding).toMatchObject({ generation: 2, keepContext: false, nativeId: "native-1", status: "ready" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(allDbText(h.db)).not.toContain("清除前输入");
    expect(allDbText(h.db)).not.toContain("reply:清除前输入");

    const callsBefore = h.state.calls.length;
    const afterClear = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r2", text: "清除后输入",
    });
    expect(afterClear.status).toBe("completed");
    const afterClearSend = h.state.calls.slice(callsBefore).find((call) => call.method === "send")!;
    expect((afterClearSend.input as { history: LinkTurn[] }).history).toEqual([]);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });

    // Rejected inspect updates status/capabilities only; the pin is still the original one.
    h.state.inspectStatus.set("native-1", "busy");
    const busy = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r3", text: "忙时",
    });
    expect(busy).toEqual({ status: "rejected", reason: "TARGET_BUSY" });
    expect(h.service.getBinding("sess-1")?.status).toBe("busy");
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    h.state.inspectStatus.delete("native-1");
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r4", text: "恢复后",
    })).status).toBe("completed");
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });

    // Re-probing the same identity does not change the existing binding's authorization.
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r5", text: "同号重探测后",
    })).status).toBe("completed");
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
  });

  it("首次待建创建失败走 markCreateUnknown：保留原身份钉，不误标漂移；重绑前拒绝盲目重试，重绑后唯一创建", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-pending-fail", { nativeId: null, title: "待建失败" }));
    h.state.createHook = () => {
      throw new Error("create timeout");
    };
    const failed = await h.runtime.sendForMode("command", {
      sessionUid: "sess-pending-fail", generation: 1, requestId: "cf-1", text: "创建失败文本",
    });
    expect(failed).toEqual({ status: "uncertain", reason: "CREATE_UNKNOWN" });
    expect(failed).not.toHaveProperty("reply");
    expect(h.service.getBinding("sess-pending-fail")).toMatchObject({
      generation: 1, status: "unknown", createUnknown: true,
    });
    expect(h.service.getBindingIdentity("sess-pending-fail")).toEqual({
      fingerprint: P1, generation: 1, broken: false,
    });
    expect(allDbText(h.db)).not.toContain("创建失败文本");
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-pending-fail", generation: 1, requestId: "cf-2", text: "不得重试",
    })).toEqual({ status: "rejected", reason: "create_unknown" });
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(0);

    await h.runtime.handle.unbind({ sessionUid: "sess-pending-fail", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("sess-pending-fail", {
      nativeId: null, expectedGeneration: null, title: "重绑待建",
    }));
    expect(rebound.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-pending-fail")).toEqual({
      fingerprint: P1, generation: 3, broken: false,
    });
    h.state.createHook = null;
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-pending-fail", generation: 3, requestId: "cf-3", text: "重绑后创建",
    })).status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(2);
    expect(h.service.getBindingIdentity("sess-pending-fail")).toEqual({
      fingerprint: P1, generation: 4, broken: false,
    });
  });

  it("中断恢复推进代次但保留原身份钉；在途请求转不确定且无重发/旧回复泄露，恢复后同身份可继续", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "恢复前输入",
    })).status).toBe("completed");

    const entered = deferred<void>();
    const gate = deferred<LinkResult>();
    h.state.sendHook = async () => {
      entered.resolve();
      return await gate.promise;
    };
    const pSend = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r-inflight", text: "在途原文",
    });
    await until(() => h.state.calls.filter((call) => call.method === "send").length === 2);

    // A new connection + new service instance recovers the interrupted dispatch.
    const restarted = await reopenHarness(h, { disposeOld: false, recoverWithoutDispose: true });
    expect(restarted.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    expect(restarted.service.getBinding("sess-1")).toMatchObject({
      generation: 2, status: "unknown", nativeId: "native-1",
    });
    const recoveredRequest = restarted.db.prepare(
      "SELECT status, result_json AS resultJson FROM sf_agent_link_requests WHERE request_id = 'r-inflight'",
    ).get() as { status: string; resultJson: string };
    expect(recoveredRequest.status).toBe("uncertain");
    expect(recoveredRequest.resultJson).not.toContain("在途原文");

    gate.resolve({ status: "completed", reply: "迟到旧回复", eventId: "evt-late" });
    const late = await pSend;
    expect(late.status).toBe("uncertain");
    expect(late).not.toHaveProperty("reply");
    expect(late).not.toHaveProperty("eventId");
    expect(allDbText(h.db)).not.toContain("迟到旧回复");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);

    const replay = await restarted.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r-inflight", text: "在途原文",
    });
    expect(replay.status).toBe("uncertain");
    expect(replay).not.toHaveProperty("reply");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);

    const fresh = await restarted.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r-after-recover", text: "恢复后新输入",
    });
    expect(fresh.status).toBe("completed");
    expect(restarted.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    await restarted.runtime.dispose();
    await h.runtime.dispose();
  });

  it("同身份确认删除后唯一续建：保留身份钉、只新建一次并携带既有上下文；换号时创建前拒绝且无新建无发送", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "续接前输入",
    })).status).toBe("completed");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(2);

    h.state.deleted.add("native-1");
    const replaced = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "删除后续接",
    });
    expect(replaced.status).toBe("completed");
    expect(h.service.getBinding("sess-1")).toMatchObject({
      generation: 2, nativeId: "created-1", status: "ready",
    });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);
    const replacementSend = h.state.calls.filter((call) => call.method === "send").at(-1)!.input as {
      target: LinkTarget; history: LinkTurn[];
    };
    expect(replacementSend.target.nativeId).toBe("created-1");
    expect(replacementSend.history.map((turn) => turn.text)).toEqual(["续接前输入", "reply:续接前输入"]);

    const next = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "r3", text: "后续正常发送",
    });
    expect(next.status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });

    // Separate harness: inspect reports deleted and mutates identity before create → no create/send/leak.
    const h2 = createHarness();
    await h2.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h2.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "旧上下文",
    })).status).toBe("completed");
    h2.state.deleted.add("native-1");
    h2.state.inspectHook = () => {
      setFingerprint(h2.state, localScope(), P2);
      return undefined;
    };
    const denied = await h2.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "不得新建或外发",
    });
    expect(denied).toEqual({ status: "rejected", reason: "IDENTITY_CHANGED" });
    expect(h2.state.calls.filter((call) => call.method === "create")).toHaveLength(0);
    expect(h2.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(allDbText(h2.db)).not.toContain("不得新建或外发");
    expect(allDbText(h2.db)).not.toContain("旧上下文");
    expect(h2.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(h2.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
  });
});

describe("异步边界：备注、检查、创建、投递、观察与回执到达", () => {
  it("读备注期间换号：拒绝且不读备注给外部、不发送；旧内容被清除", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "变更前输入",
    })).status).toBe("completed");
    h.state.notes = ["备注原文"];
    h.state.notesHook = () => {
      setFingerprint(h.state, localScope(), P2);
      return ["变更时备注"];
    };
    const result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "不得发送文本",
    });
    expect(result).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(allDbText(h.db)).not.toContain("变更时备注");
    expect(allDbText(h.db)).not.toContain("不得发送文本");
    expect(allDbText(h.db)).not.toContain("变更前输入");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
  });

  it("真实服务内部异步检查（service.sendTurn → inspect）期间换号：服务层拒绝并清除，不进入创建/投递", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "旧上下文",
    })).status).toBe("completed");
    h.state.notes = ["保留备注"];
    h.state.inspectHook = ({ nativeId, scope }) => {
      setFingerprint(h.state, localScope(), P2);
      return { status: "ready", target: { ...scope, nativeId, title: "原会话" } };
    };
    const result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "不得外泄文本",
    });
    expect(result).toEqual({ status: "rejected", reason: "IDENTITY_CHANGED" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(0);
    expect(allDbText(h.db)).not.toContain("不得外泄文本");
    expect(allDbText(h.db)).not.toContain("保留备注");
    expect(allDbText(h.db)).not.toContain("旧上下文");
    expect(allDbText(h.db)).not.toContain("reply:旧上下文");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
  });

  it("真实服务内部首次创建期间换号：结果不确定、不发送文本、不重复创建，显式重绑后唯一续建", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: null, title: "首次待建" }));
    h.state.createHook = () => {
      setFingerprint(h.state, localScope(), P2);
      return undefined;
    };
    const result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "create-change-1", text: "不得外泄的创建文本",
    });
    expect(result).toEqual({ status: "uncertain", reason: "IDENTITY_CHANGED" });
    expect(result).not.toHaveProperty("reply");
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(0);
    expect(allDbText(h.db)).not.toContain("不得外泄的创建文本");
    expect(allDbText(h.db)).not.toContain("首次待建");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(h.service.getBinding("sess-1")).toMatchObject({
      generation: 1, status: "mismatch", createUnknown: true,
    });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });

    const replay = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "create-change-1", text: "不得外泄的创建文本",
    });
    expect(replay).toEqual({ status: "rejected", reason: "create_unknown" });
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "create-change-2", text: "也不得重试",
    })).toEqual({ status: "rejected", reason: "create_unknown" });
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(0);

    await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
      nativeId: null, expectedGeneration: null, title: "重绑待建",
    }));
    expect(rebound.binding).toMatchObject({ generation: 3, status: "pending", nativeId: null });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P2, generation: 3, broken: false });
    h.state.createHook = null;
    // The new verified account identity needs a fresh probe-compatible driver hint; re-probe P2.
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    const fresh = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 3, requestId: "create-fresh-1", text: "重绑后创建",
    });
    expect(fresh.status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "create")).toHaveLength(2);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P2, generation: 4, broken: false });
  });

  it("真实服务内部投递在途换号：维持不确定、无旧回复/原文泄露、不重发", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "旧上下文输入",
    })).status).toBe("completed");
    h.state.sendHook = () => {
      setFingerprint(h.state, localScope(), P2);
      return { status: "completed", reply: "迟到旧回复", eventId: "evt-late" };
    };
    const result = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "在途投递文本",
    });
    expect(result).toEqual({ status: "uncertain", reason: "IDENTITY_CHANGED" });
    expect(result).not.toHaveProperty("reply");
    expect(result).not.toHaveProperty("eventId");
    expect(allDbText(h.db)).not.toContain("迟到旧回复");
    expect(allDbText(h.db)).not.toContain("在途投递文本");
    expect(allDbText(h.db)).not.toContain("旧上下文输入");
    expect(allDbText(h.db)).not.toContain("reply:旧上下文输入");
    expect(h.db.prepare("SELECT COUNT(*) AS n FROM sf_agent_link_turns").get()?.n).toBe(0);
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });

    const replay = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "在途投递文本",
    });
    expect(replay).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(replay).not.toHaveProperty("reply");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);
  });

  it("观察在途遇清除推进代次：丢弃迟到回流并拒绝，不泄露回合；同身份清除后继续可发", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    const entered = deferred<void>();
    const gate = deferred<LinkTurn[]>();
    h.state.observeHook = async () => {
      entered.resolve();
      return await gate.promise;
    };
    const pObserve = h.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 });
    await entered.promise;
    const cleared = await h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 1 });
    expect(cleared.binding).toMatchObject({ generation: 2, keepContext: false });
    gate.resolve([{ role: "assistant", text: "不应泄露的观察内容", eventId: "ev-obs" }]);
    await expect(pObserve).rejects.toMatchObject({ code: "STALE_BINDING" });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 2, broken: false });
    const sent = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 2, requestId: "after-clear", text: "清除后发送",
    });
    expect(sent.status).toBe("completed");
  });

  it("备注等待期间其它会话重探测并显式重绑：旧会话不复用被替换驱动、不发送旧文本", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: "native-1" }));
    await h.runtime.handle.bind(bindRequest("sess-2", { nativeId: "native-2" }));
    const entered = deferred<void>();
    const gate = deferred<readonly string[]>();
    h.state.notesHook = (sessionUid) => {
      if (sessionUid === "sess-1") {
        entered.resolve();
        return gate.promise;
      }
      return ["新会话备注"];
    };
    const pSend = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "old-session-send", text: "旧会话不得串号文本",
    });
    await entered.promise;

    setFingerprint(h.state, localScope(), P2);
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    await h.runtime.handle.unbind({ sessionUid: "sess-2", expectedGeneration: 1 });
    const rebound2 = await h.runtime.handle.bind(bindRequest("sess-2", {
      nativeId: "native-2", expectedGeneration: null,
    }));
    expect(rebound2.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-2")).toEqual({ fingerprint: P2, generation: 3, broken: false });
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });

    gate.resolve(["旧会话备注"]);
    const old = await pSend;
    expect(old).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(0);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    expect(h.service.getBindingIdentity("sess-2")).toEqual({ fingerprint: P2, generation: 3, broken: false });

    const fresh = await h.runtime.sendForMode("command", {
      sessionUid: "sess-2", generation: 3, requestId: "new-session-send", text: "新会话正常文本",
    });
    expect(fresh.status).toBe("completed");
    const sends = h.state.calls.filter((call) => call.method === "send");
    expect(sends).toHaveLength(1);
    expect(sends[0]!.fingerprint).toBe(P2);
    expect(JSON.stringify(sends[0]!.input)).not.toContain("旧会话不得串号文本");
    expect(JSON.stringify(sends[0]!.input)).toContain("新会话正常文本");
  });

  it("授权在投递在途被撤销：结果维持不确定且无旧回复/重发，绑定转 revoked", async () => {
    const h = createHarness();
    h.state.authorizeHook = () => true;
    await h.runtime.handle.bind(bindRequest("sess-1"));
    const entered = deferred<void>();
    const gate = deferred<LinkResult>();
    h.state.sendHook = async () => {
      entered.resolve();
      return await gate.promise;
    };
    const pSend = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "revoke-1", text: "撤权时在途文本",
    });
    await entered.promise;
    h.state.allow = false;
    gate.resolve({ status: "completed", reply: "撤权后旧回复", eventId: "evt-revoked" });
    const result = await pSend;
    expect(result.status).toBe("uncertain");
    expect(result).not.toHaveProperty("reply");
    expect(allDbText(h.db)).not.toContain("撤权后旧回复");
    expect(allDbText(h.db)).not.toContain("撤权时在途文本");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(h.service.getBinding("sess-1")).toMatchObject({ status: "revoked", generation: 2 });
    expect(h.service.getBindingIdentity("sess-1")).toBeNull();
    const replay = await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "revoke-1", text: "撤权时在途文本",
    });
    expect(replay).toEqual({ status: "rejected", reason: "generation_mismatch" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
  });
});

describe("重启清缓存、本机与远端、指挥与直传", () => {
  it("重启后同身份凭持久钉懒挂载并可继续；离线换号重启拒绝旧绑定，重探测+显式重绑才恢复", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1"));
    expect((await h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r1", text: "重启前",
    })).status).toBe("completed");
    const createsBefore = h.state.calls.filter((call) => call.method === "create").length;
    const restarted = await reopenHarness(h);
    expect(restarted.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    const sent = await restarted.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r2", text: "重启后同号",
    });
    expect(sent.status).toBe("completed");
    const driversAfter = restarted.state.drivers.length;
    expect(restarted.state.drivers[driversAfter - 1]!.hints.expectedFingerprint).toBe(P1);
    expect(restarted.state.calls.filter((call) => call.method === "send")).toHaveLength(2);

    // Simulate a restart while the account changed offline.
    setFingerprint(restarted.state, localScope(), P2);
    const changed = await reopenHarness(restarted);
    expect(changed.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    const denied = await changed.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r3", text: "换号后旧绑定不得发送",
    });
    expect(denied).toEqual({ status: "rejected", reason: "identity_changed" });
    expect(changed.state.calls.filter((call) => call.method === "send")).toHaveLength(2);
    await expect(changed.runtime.handle.observe({ sessionUid: "sess-1", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    expect(changed.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });

    await changed.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    expect(await changed.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "r4", text: "重探测不恢复",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    await changed.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
    const rebound = await changed.runtime.handle.bind(bindRequest("sess-1", { expectedGeneration: null }));
    expect(rebound.binding?.generation).toBe(3);
    expect(changed.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P2, generation: 3, broken: false });
    expect((await changed.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 3, requestId: "r5", text: "换号显式重绑后",
    })).status).toBe("completed");
    expect(changed.state.calls.filter((call) => call.method === "send")).toHaveLength(3);
  });

  it("远端设备与程序直传：远端核验、投递、换号拒绝与显式重绑；本机 direct 与 command 隔离", async () => {
    const h = createHarness();
    const remote = await h.runtime.handle.probe({ deviceId: REMOTE_DEVICE, app: "dsh" });
    expect(entryOf(remote, "dsh").scope).toEqual(remoteScope());
    const boundRemote = await h.runtime.handle.bind(bindRequest("sess-remote", {
      deviceId: REMOTE_DEVICE, workspace: REMOTE_WORKSPACE, nativeId: "remote-native-1", mode: "direct",
    }));
    expect(boundRemote.binding?.generation).toBe(1);
    const remoteP1 = fingerprintFor(h.state, remoteScope())!;
    expect(h.service.getBindingIdentity("sess-remote")).toEqual({
      fingerprint: remoteP1, generation: 1, broken: false,
    });
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-remote", generation: 1, requestId: "rd-wrong", text: "x",
    })).toEqual({ status: "rejected", reason: "mode_mismatch" });
    expect((await h.runtime.sendForMode("direct", {
      sessionUid: "sess-remote", generation: 1, requestId: "rd-1", text: "远端直传原文",
    })).status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
    expect(h.state.calls.filter((call) => call.method === "send")[0]!.fingerprint).toBe(remoteP1);

    // Offline / reconnect neither clears nor changes the pinned authorization.
    h.state.remoteOnline = false;
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-remote", generation: 1, requestId: "rd-offline", text: "离线不发送",
    })).toEqual({ status: "rejected", reason: "driver_unavailable" });
    expect(h.service.getBindingIdentity("sess-remote")).toEqual({
      fingerprint: remoteP1, generation: 1, broken: false,
    });
    h.state.remoteOnline = true;
    await h.runtime.handle.probe({ deviceId: REMOTE_DEVICE, app: "dsh" });
    expect((await h.runtime.sendForMode("direct", {
      sessionUid: "sess-remote", generation: 1, requestId: "rd-reconnect", text: "重连后同号",
    })).status).toBe("completed");
    expect(h.service.getBindingIdentity("sess-remote")).toEqual({
      fingerprint: remoteP1, generation: 1, broken: false,
    });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);

    setFingerprint(h.state, remoteScope(), "fp-remote-two");
    await h.runtime.handle.probe({ deviceId: REMOTE_DEVICE, app: "dsh" });
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-remote", generation: 1, requestId: "rd-2", text: "远端换号不得发送",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
    await expect(h.runtime.handle.observe({ sessionUid: "sess-remote", expectedGeneration: 1 }))
      .rejects.toMatchObject({ code: "MISMATCH" });
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(2);
    expect(h.service.getBindingIdentity("sess-remote")).toEqual({
      fingerprint: remoteP1, generation: 1, broken: true,
    });

    await h.runtime.handle.unbind({ sessionUid: "sess-remote", expectedGeneration: 1 });
    const rebound = await h.runtime.handle.bind(bindRequest("sess-remote", {
      deviceId: REMOTE_DEVICE, workspace: REMOTE_WORKSPACE, nativeId: "remote-native-1",
      mode: "direct", expectedGeneration: null,
    }));
    expect(rebound.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-remote")).toEqual({
      fingerprint: "fp-remote-two", generation: 3, broken: false,
    });
    expect((await h.runtime.sendForMode("direct", {
      sessionUid: "sess-remote", generation: 3, requestId: "rd-3", text: "远端重绑后",
    })).status).toBe("completed");
    expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(3);

    // Local direct binding: direct works, command is refused, drift blocks direct too.
    await h.runtime.handle.bind(bindRequest("sess-direct", { nativeId: "direct-native-1", mode: "direct" }));
    expect((await h.runtime.sendForMode("direct", {
      sessionUid: "sess-direct", generation: 1, requestId: "ld-1", text: "本机直传",
    })).status).toBe("completed");
    expect(await h.runtime.sendForMode("command", {
      sessionUid: "sess-direct", generation: 1, requestId: "ld-wrong", text: "x",
    })).toEqual({ status: "rejected", reason: "mode_mismatch" });
    setFingerprint(h.state, localScope(), P2);
    expect(await h.runtime.sendForMode("direct", {
      sessionUid: "sess-direct", generation: 1, requestId: "ld-2", text: "本机换号",
    })).toEqual({ status: "rejected", reason: "identity_changed" });
  });

  it("同一范围多条绑定与代次隔离：其它会话显式重绑不改本会话身份钉；迟到回执保持不确定且不串到新驱动", async () => {
    const h = createHarness();
    await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: "native-1" }));
    await h.runtime.handle.bind(bindRequest("sess-2", { nativeId: "native-2" }));
    const entered = deferred<void>();
    const gate = deferred<LinkResult>();
    h.state.sendHook = async (input) => {
      if (input.requestId === "late-1") {
        entered.resolve();
        return await gate.promise;
      }
      return undefined;
    };
    const pLate = h.runtime.sendForMode("command", {
      sessionUid: "sess-1", generation: 1, requestId: "late-1", text: "迟到会话旧文本",
    });
    await entered.promise;

    setFingerprint(h.state, localScope(), P2);
    await h.runtime.handle.probe({ deviceId: "local", app: "dsh" });
    await h.runtime.handle.unbind({ sessionUid: "sess-2", expectedGeneration: 1 });
    const rebound2 = await h.runtime.handle.bind(bindRequest("sess-2", {
      nativeId: "native-2", expectedGeneration: null,
    }));
    expect(rebound2.binding?.generation).toBe(3);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: false });
    expect(h.service.getBindingIdentity("sess-2")).toEqual({ fingerprint: P2, generation: 3, broken: false });

    const callsBeforeRelease = h.state.calls.length;
    gate.resolve({ status: "completed", reply: "串号旧回复", eventId: "evt-cross" });
    const late = await pLate;
    expect(late).toEqual({ status: "uncertain", reason: "IDENTITY_CHANGED" });
    expect(late).not.toHaveProperty("reply");
    expect(allDbText(h.db)).not.toContain("串号旧回复");
    expect(allDbText(h.db)).not.toContain("迟到会话旧文本");
    expect(h.state.calls.slice(callsBeforeRelease).filter((call) => call.method === "send")).toHaveLength(0);
    expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P1, generation: 1, broken: true });
    expect(h.service.getBindingIdentity("sess-2")).toEqual({ fingerprint: P2, generation: 3, broken: false });

    const sent2 = await h.runtime.sendForMode("command", {
      sessionUid: "sess-2", generation: 3, requestId: "fresh-2", text: "另一会话新文本",
    });
    expect(sent2.status).toBe("completed");
    const sends = h.state.calls.filter((call) => call.method === "send");
    const sess1Sends = sends.filter((call) => (call.input as { requestId: string }).requestId === "late-1");
    expect(sess1Sends).toHaveLength(1);
    expect(sess1Sends[0]!.input).toMatchObject({ text: "迟到会话旧文本" });
    const sess2Sends = sends.filter((call) => (call.input as { requestId: string }).requestId === "fresh-2");
    expect(sess2Sends).toHaveLength(1);
    expect(sess2Sends[0]!.fingerprint).toBe(P2);
    expect(JSON.stringify(sess2Sends[0]!.input)).not.toContain("迟到会话旧文本");
  });
});

describe("H2 old receipt never quarantines a newly rebound binding", () => {
  it("same-pin new target, same-app new pin, cross-app rebind and thrown send all preserve the generation-3 binding", async () => {
    for (const variant of ["same-pin-new-target", "same-app-new-pin", "cross-app", "throw"] as const) {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: "native-1", mode: "command" }));
      const entered = deferred<void>();
      const gate = deferred<LinkResult>();
      let originalSendTurn: ((input: unknown) => Promise<unknown>) | null = null;
      if (variant === "throw") {
        const serviceAny = h.service as unknown as { sendTurn: (input: unknown) => Promise<unknown> };
        originalSendTurn = serviceAny.sendTurn.bind(h.service);
        serviceAny.sendTurn = async () => {
          entered.resolve();
          await gate.promise;
          throw Object.assign(new Error("old send boom"), { code: "BOOM" });
        };
      } else {
        h.state.sendHook = async (input) => {
          if (input.requestId !== "old-1") return undefined;
          entered.resolve();
          return await gate.promise;
        };
      }
      const pOld = h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 1, requestId: "old-1", text: "旧请求正文",
      });
      await entered.promise;
      expect(h.service.getBinding("sess-1")).toMatchObject({ generation: 1, status: "ready" });
      await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
      if (variant === "same-pin-new-target") {
        const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
          nativeId: "native-2", mode: "command", expectedGeneration: null,
        }));
        expect(rebound.binding?.generation).toBe(3);
      } else if (variant === "same-app-new-pin") {
        setFingerprint(h.state, localScope(), P2);
        const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
          nativeId: "native-2", mode: "command", expectedGeneration: null,
        }));
        expect(rebound.binding?.generation).toBe(3);
        expect(h.service.getBindingIdentity("sess-1")).toEqual({ fingerprint: P2, generation: 3, broken: false });
      } else if (variant === "cross-app") {
        const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
          app: "codex", nativeId: "codex-native-1", mode: "command", expectedGeneration: null,
        }));
        expect(rebound.binding).toMatchObject({ generation: 3, app: "codex", mode: "command" });
      } else {
        setFingerprint(h.state, localScope(), P2);
        const rebound = await h.runtime.handle.bind(bindRequest("sess-1", {
          nativeId: "native-2", mode: "command", expectedGeneration: null,
        }));
        expect(rebound.binding?.generation).toBe(3);
      }
      expect(h.service.getBinding("sess-1")).toMatchObject({ generation: 3, status: "ready" });
      expect(h.service.getBindingIdentity("sess-1")?.broken, variant).toBe(false);
      expect(h.service.listTargets("sess-1").some((row) => row.generation === 3 && row.status === "active"), variant).toBe(true);

      gate.resolve({ status: "completed", reply: "旧绑定私密回复", eventId: "evt-old" });
      const oldResult = await pOld;
      expect(oldResult.status, variant).toBe("uncertain");
      expect(oldResult, variant).not.toHaveProperty("reply");
      expect(allDbText(h.db), variant).not.toContain("旧绑定私密回复");
      expect(allDbText(h.db), variant).not.toContain("旧请求正文");
      expect(h.service.getBinding("sess-1"), variant).toMatchObject({ generation: 3, status: "ready" });
      expect(h.service.getBindingIdentity("sess-1")?.broken, variant).toBe(false);
      expect(h.service.listTargets("sess-1").some((row) => row.generation === 3 && row.status === "active"), variant).toBe(true);
      if (originalSendTurn !== null) {
        (h.service as unknown as { sendTurn: (input: unknown) => Promise<unknown> }).sendTurn = originalSendTurn;
      }
      h.state.sendHook = null;
      const newResult = await h.runtime.sendForMode("command", {
        sessionUid: "sess-1", generation: 3, requestId: "new-1", text: "新绑定正文",
      });
      expect(newResult.status, variant).toBe("completed");
      expect((newResult as { generation?: unknown }).generation, variant).toBe(3);
      expect(Object.keys(newResult), variant).not.toContain("generation");
      expect(h.service.getBinding("sess-1"), variant).toMatchObject({ generation: 3, status: "ready" });
    }
  });
});

describe("H3 real relay chain discards a completed result when unbound/cleared after settlement", () => {
  for (const scenario of ["normal", "unbind", "clear"] as const) {
    it(`real relay + runtime + service + store: ${scenario}`, async () => {
      const h = createHarness();
      await h.runtime.handle.bind(bindRequest("sess-1", { nativeId: "native-1", mode: "direct" }));
      const requestId = "agent-link:h3-message-1";
      const originalRead = h.ports.readFingerprint;
      const entered = deferred<void>();
      const gate = deferred<string | null>();
      let usedBarrier = false;
      h.ports.readFingerprint = (async (scope: LinkScope) => {
        if (!usedBarrier) {
          const row = h.db.prepare(
            "SELECT status FROM sf_agent_link_requests WHERE request_id = ?",
          ).get(requestId) as { status?: string } | undefined;
          if (row?.status === "completed") {
            usedBarrier = true;
            entered.resolve();
            return await gate.promise;
          }
        }
        return originalRead(scope);
      }) as typeof h.ports.readFingerprint;
      const handlers = new Map<string, (...args: any[]) => any>();
      const fakeCtx = {
        on(event: string, listener: (...args: any[]) => any, _options?: unknown) {
          handlers.set(event, listener);
          return () => { handlers.delete(event); };
        },
      };
      const mirrored: unknown[] = [];
      const dispose = installAgentLinkRelay(fakeCtx as never, {
        resolve: (hostSessionId: string) => h.runtime.resolveSendBinding(hostSessionId),
        send: (input) => h.runtime.sendForMode("direct", input),
        onMirrored: (input) => { mirrored.push(input); },
      });
      try {
        const preStep = handlers.get("agent/pre-step")!;
        const llmStream = handlers.get("llm/stream")!;
        const controller = new AbortController();
        const original = {
          id: "h3-message-1",
          role: "user",
          content: [{ type: "text", text: "H3原文" }],
          source: { kind: "user" },
        };
        const decision = await preStep({
          agent: { id: "host-1", session: { id: "host-1" } },
          messages: [original],
          turn: 1,
          step: 1,
          signal: controller.signal,
        }, () => Promise.resolve({ kind: "enter", messages: [original] }));
        expect(decision).toEqual({ kind: "enter", messages: [original] });
        const request = Object.freeze({
          provider: "mock",
          model: "mock",
          messages: Object.freeze([original]),
          toolHistory: { tools: [], updates: [] },
          sessionId: "host-1",
          signal: controller.signal,
        });
        const next = vi.fn(() => ({ marker: "native-local" }) as any);
        const chunks: any[] = [];
        const consuming = (async () => {
          for await (const chunk of llmStream(request, next)) chunks.push(chunk);
        })();
        await entered.promise;
        if (scenario === "unbind") {
          await h.runtime.handle.unbind({ sessionUid: "sess-1", expectedGeneration: 1 });
        } else if (scenario === "clear") {
          await h.runtime.handle.clear({ sessionUid: "sess-1", expectedGeneration: 1 });
        }
        gate.resolve(P1);
        await consuming;
        expect(next).not.toHaveBeenCalled();
        expect(h.state.calls.filter((call) => call.method === "send")).toHaveLength(1);
        if (scenario === "normal") {
          expect(mirrored).toHaveLength(1);
          expect(chunks.some((chunk) => chunk.type === "text-delta" && String(chunk.text).includes("reply:H3原文"))).toBe(true);
          expect(chunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });
        } else {
          expect(mirrored).toHaveLength(0);
          expect(chunks.some((chunk) => chunk.type === "text-delta")).toBe(false);
          expect(chunks).toEqual([
            { type: "finish", reason: { kind: "error", failure: expect.objectContaining({ code: "AGENT_LINK_UNCERTAIN" }) } },
          ]);
          expect(allDbText(h.db)).not.toContain("reply:H3原文");
          expect(allDbText(h.db)).not.toContain("H3原文");
        }
      } finally {
        dispose();
      }
    });
  }
});
