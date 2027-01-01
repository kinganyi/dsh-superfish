/**
 * Host location proof tests (offline, synthetic only).
 *
 * Verifies that a submitted executable/data directory candidate is proven against trusted host
 * facts (the running desktop process, DSH_HOME/CODEX_HOME, official ACP launch resolution or a
 * host-injected trusted factory) before it is saved or echoed back. Real DSH controllers are
 * read with read-only list calls; empty lists are valid. No real application, credential,
 * account, session or production database is touched: only temporary SQLite files, synthetic
 * placeholder binaries and injected in-memory ACP/Codex seams are used.
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type {
  LinkApp,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkScope,
  LinkTarget,
} from "../src/shared/agent-link.ts";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import {
  createAgentLinkHostAssembly,
  type AcpClientPoolLike,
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
import type { AgentLinkLocalConnectorsConfig } from "../src/host/adapters/agent-link-local-connectors.ts";
import type { SessionView } from "../src/domain/projects.ts";
import type { HostContextLike } from "../src/host/host-ctx.ts";

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const TS = "2026-12-28T00:00:00.000Z";
const ENV_KEYS = [
  "DSH_HOME",
  "CODEX_HOME",
  "PATH",
  "LOCALAPPDATA",
  "ANTIGRAVITY_HOME",
  "WORKBUDDY_HOME",
  "ZCODE_DATA_BASE_DIR",
  "ZCODE_HOME",
] as const;

let root = "";
let seedPath = "";
let dbSeq = 0;
let workspaceSeq = 0;
let dirSeq = 0;
const originalExecPath = process.execPath;
const savedEnv = new Map<string, string | undefined>();
const openDbs: SqlDatabase[] = [];
const cleanups: Array<() => unknown> = [];

beforeAll(() => {
  // Never inherit bridge/profile configuration from the host shell.
  for (const key of Object.keys(process.env)) {
    if (/^(?:AGENT_?LINK|SUPERFISH_AGENT_LINK)/i.test(key)) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  root = mkdtempSync(join(tmpdir(), "sf-agent-link-location-proof-"));
  seedPath = join(root, "seed.sqlite");
  const seed = openSqlite(seedPath);
  try {
    ensureMigrations(seed, "control");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    seed.close();
  }
});

beforeEach(() => {
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
});

afterEach(async () => {
  process.execPath = originalExecPath;
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    savedEnv.delete(key);
  }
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
  process.execPath = originalExecPath;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  if (root && dirname(root) === tmpdir() && basename(root).startsWith("sf-agent-link-location-proof-")) {
    rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
  }
});

/* ----------------------------------------------------------------------------------------- */
/* Synthetic fixtures                                                                        */
/* ----------------------------------------------------------------------------------------- */

function freshDb(): SqlDatabase {
  const path = join(root, `control-${++dbSeq}.sqlite`);
  copyFileSync(seedPath, path);
  const db = openSqlite(path);
  openDbs.push(db);
  return db;
}

function newDir(tag: string): string {
  const dir = mkdtempSync(join(root, `${tag}-${++dirSeq}-`));
  return realpathSync(dir);
}

function newWorkspace(tag: string): string {
  const dir = join(root, `ws-${tag}-${++workspaceSeq}`);
  mkdirSync(dir, { recursive: true });
  return realpathSync(dir);
}

function writeExe(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "MZ synthetic executable placeholder", "utf8");
  return realpathSync(file);
}

function writeTextExe(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "synthetic same-named text placeholder, not an executable", "utf8");
  return realpathSync(file);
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

function makeHostContext(): HostContextLike {
  return {
    on(): () => void {
      return () => {};
    },
    get(): unknown {
      return undefined;
    },
    logger: { info() {}, warn() {}, error() {} },
  } as unknown as HostContextLike;
}

function baseDiscovery(overrides: Partial<Record<LinkApp, Partial<LinkDiscovery>>> = {}): LinkDiscovery[] {
  return APP_ORDER.map((app) => ({
    app,
    installed: app === "dsh" || app === "codex",
    executable: null,
    dataDir: null,
    detail: `合成发现：${app}`,
    ...(overrides[app] ?? {}),
  }));
}

type ControllerOverrides = Partial<Record<string, unknown>>;

function makeController(overrides: ControllerOverrides = {}): DshLinkSessionControllerLike & Record<string, unknown> {
  const base = {
    async list(): Promise<unknown> {
      return { items: [] };
    },
    async create(request: Record<string, unknown>): Promise<unknown> {
      return { sessionId: `created-${String(request.cwd ?? "")}` };
    },
    async rename(request: { title: string }): Promise<unknown> {
      return { title: request.title };
    },
    async prompt(): Promise<unknown> {
      return { accepted: true };
    },
    async state(): Promise<unknown> {
      return { running: false, queue: [] };
    },
    async events(): Promise<unknown> {
      return { records: [], hasMore: false };
    },
  };
  return { ...base, ...overrides } as DshLinkSessionControllerLike & Record<string, unknown>;
}

function savedSelections(db: SqlDatabase): Record<string, unknown> | undefined {
  const row = db.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'agent_link_selections:v1'").get() as
    | { value_json?: string }
    | undefined;
  return row?.value_json ? JSON.parse(row.value_json) as Record<string, unknown> : undefined;
}

function entryOf(result: { entries: readonly { app: LinkApp }[] }, app: LinkApp): Record<string, any> {
  return result.entries.find((entry) => entry.app === app) as Record<string, any>;
}

function dispose(assembly: AgentLinkHostAssembly): void {
  cleanups.push(() => assembly.dispose());
}

function fakeDshFactoryRecord(calls: Array<Record<string, unknown>>, options?: { throwOnCreate?: boolean }): (options: DshLinkDriverOptions) => LinkDriver {
  return (driverOptions: DshLinkDriverOptions): LinkDriver => {
    const selection = (driverOptions as DshLinkDriverOptions & { selection?: Record<string, unknown> }).selection;
    calls.push({ selection: selection !== undefined ? { ...selection } : undefined, scope: driverOptions.scope });
    if (options?.throwOnCreate) throw new Error("synthetic candidate factory failure");
    const scope = driverOptions.scope;
    return {
      scope,
      capabilities: {
        tiers: { sidebar: "available", background: "available", task: "unknown", connector: "unsupported" },
        create: true,
        resume: true,
        context: true,
        observe: true,
      },
      async list() {
        return { targets: [], complete: true };
      },
      async inspect(nativeId: string) {
        return { status: "ready" as const, target: { ...scope, nativeId, title: "合成目标" } };
      },
      async create(input: { title: string; requestId: string }) {
        return { ...scope, nativeId: "created", title: input.title };
      },
      async send() {
        return { status: "completed" as const, reply: "合成回复" };
      },
      async observe() {
        return [];
      },
      async close() {},
    };
  };
}

interface AcpHarness {
  readonly pool: AcpClientPoolLike;
  readonly acquires: Array<{ command: string; args: string[]; cwd: string; permissionPolicy: string }>;
  readonly driverCreates: LinkScope[];
  readonly driverCloses: LinkScope[];
  readonly driverFactory: (options: any) => Promise<LinkDriver>;
}

function makeAcpHarness(): AcpHarness {
  const acquires: AcpHarness["acquires"] = [];
  const driverCreates: LinkScope[] = [];
  const driverCloses: LinkScope[] = [];
  const pool: AcpClientPoolLike = {
    async acquire(launch: any) {
      acquires.push({
        command: launch.command,
        args: Array.isArray(launch.args) ? [...launch.args] : [],
        cwd: launch.cwd,
        permissionPolicy: launch.permissionPolicy,
      });
      return {
        key: launch.key ?? "synthetic-acp",
        initialized: { protocolVersion: 1, agentInfo: { name: "synthetic-acp", version: "1.0.0" } },
      } as never;
    },
    async close() {},
    async shutdown() {},
  };
  const driverFactory = async (options: any): Promise<LinkDriver> => {
    driverCreates.push(options.scope);
    const scope = options.scope as LinkScope;
    const driver: LinkDriver = {
      scope,
      capabilities: {
        tiers: { sidebar: "unsupported", background: "available", task: "unknown", connector: "unsupported" },
        create: true,
        resume: true,
        context: true,
        observe: true,
      },
      async ready() {},
      async list() {
        return { targets: [{ ...scope, nativeId: `acp-${scope.app}-1`, title: "合成 ACP 目标" }], complete: true };
      },
      async inspect(nativeId: string) {
        return { status: "ready" as const, target: { ...scope, nativeId, title: "合成 ACP 目标" } };
      },
      async create(input: { title: string; requestId: string }) {
        return { ...scope, nativeId: "acp-created", title: input.title };
      },
      async send() {
        return { status: "completed" as const, reply: "合成 ACP 回复" };
      },
      async observe() {
        return [];
      },
      async close() {
        driverCloses.push(scope);
      },
    };
    return driver;
  };
  return { pool, acquires, driverCreates, driverCloses, driverFactory };
}

/* ----------------------------------------------------------------------------------------- */
/* 1. DSH controller read-only availability (with and without a candidate)                   */
/* ----------------------------------------------------------------------------------------- */

describe("本机 DSH 会话控制器真实只读可用性（含无候选）", () => {
  it("无候选 DSH 必须真实读取控制器：空列表通过，缺失/空壳/缺能力/抛错/无效列表拒绝，重复探测仍重读", async () => {
    const workspace = newWorkspace("dsh-controller");
    const db = freshDb();
    let listCalls = 0;
    let failList = false;
    let controller: any = makeController({
      async list() {
        listCalls += 1;
        if (failList) throw new Error("synthetic controller list failed");
        return { items: [] };
      },
    });
    const assembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: db,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => controller,
      drivers: { discoverMetadata: async () => baseDiscovery() },
    });
    dispose(assembly);

    const first = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    const firstEntry = entryOf(first, "dsh");
    expect(firstEntry.scope).not.toBeNull();
    expect(firstEntry.capabilities.tiers.sidebar).toBe("available");
    expect(firstEntry.capabilities.create).toBe(true);
    expect(firstEntry.capabilities.resume).toBe(true);
    expect(firstEntry.capabilities.observe).toBe(true);
    expect(listCalls).toBeGreaterThanOrEqual(2);

    // Cached/repeated verification must read the real controller again, not reuse a stale pass.
    const beforeRepeat = listCalls;
    const second = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(second, "dsh").scope).not.toBeNull();
    expect(listCalls).toBeGreaterThanOrEqual(beforeRepeat + 2);

    // A later controller failure is reported instead of reusing the previous successful probe.
    failList = true;
    const failedLater = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(failedLater, "dsh").scope).toBeNull();
    expect(String(entryOf(failedLater, "dsh").detail)).toContain("会话列表读取失败");
    failList = false;

    // Missing, empty shell and missing capabilities are all rejected without trusting the driver.
    controller = null;
    const missing = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(missing, "dsh").scope).toBeNull();
    expect(String(entryOf(missing, "dsh").detail)).toContain("会话控制器不可用");

    controller = {};
    const shell = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(shell, "dsh").scope).toBeNull();
    expect(String(entryOf(shell, "dsh").detail)).toContain("缺少必要的会话能力");

    controller = { list: async () => [] };
    const partial = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(partial, "dsh").scope).toBeNull();
    expect(String(entryOf(partial, "dsh").detail)).toContain("缺少必要的会话能力");

    controller = makeController({
      async list() {
        throw new Error("synthetic list throws");
      },
    });
    const thrown = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(thrown, "dsh").scope).toBeNull();
    expect(String(entryOf(thrown, "dsh").detail)).toContain("会话列表读取失败");

    controller = makeController({ async list() { return { wrong: true }; } });
    const invalid = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(invalid, "dsh").scope).toBeNull();
    expect(String(entryOf(invalid, "dsh").detail)).toContain("无法识别的会话列表");

    // A plain array empty list is also a valid read-only controller answer.
    controller = makeController({ async list() { return []; } });
    const plainArray = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(plainArray, "dsh").scope).not.toBeNull();

    // Optional events capability is reflected honestly: a missing events method downgrades observe.
    controller = makeController({ events: undefined });
    const noEvents = await assembly.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    const noEventsEntry = entryOf(noEvents, "dsh");
    expect(noEventsEntry.scope).not.toBeNull();
    expect(noEventsEntry.capabilities.observe).toBe(false);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 2. DSH host-authoritative candidate proof                                                 */
/* ----------------------------------------------------------------------------------------- */

describe("DSH 程序与数据目录须匹配当前可信宿主事实", () => {
  it("数据目录单独按 DSH_HOME 核验通过；命令行宿主下程序候选无证据拒存且不影响已保存数据目录", async () => {
    const workspace = newWorkspace("dsh-data-only");
    const dshHome = newDir("dsh-home");
    process.env.DSH_HOME = dshHome;
    process.execPath = originalExecPath; // real CLI Node host, not the desktop executable
    const db = freshDb();
    const assembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: db,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeController(),
      drivers: { discoverMetadata: async () => baseDiscovery() },
    });
    dispose(assembly);

    const dataOnly = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      dataDir: dshHome,
    });
    const dataEntry = entryOf(dataOnly, "dsh");
    expect(dataEntry.scope).not.toBeNull();
    expect(dataEntry.installed).toBe(true);
    expect(dataEntry.dataDir).toBe(dshHome);
    expect(savedSelections(db)).toEqual({ dsh: { dataDir: dshHome } });

    // Program evidence is absent under the command-line host: reject the candidate, do not
    // fall back to the desktop program or touch the separately proven data directory.
    const installDir = newDir("dsh-cli-install");
    const guiExe = writeExe(installDir, "DeepSeek Harness.exe");
    const programOnly = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: guiExe,
    });
    const programEntry = entryOf(programOnly, "dsh");
    expect(programEntry.scope).toBeNull();
    expect(programEntry.executable).toBeNull();
    expect(String(programEntry.detail)).toContain("无法由当前运行宿主证明");
    expect(savedSelections(db)).toEqual({ dsh: { dataDir: dshHome } });

    // An unrelated empty directory is not the real DSH home.
    const emptyData = newDir("dsh-empty-data");
    const wrongData = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      dataDir: emptyData,
    });
    expect(entryOf(wrongData, "dsh").scope).toBeNull();
    expect(String(entryOf(wrongData, "dsh").detail)).toContain("无法由当前运行宿主证明");
    expect(savedSelections(db)).toEqual({ dsh: { dataDir: dshHome } });
  });

  it("桌面宿主下程序与数据目录严格匹配 process.execPath / DSH_HOME：大小写与目录链接可用，错位、文本、空目录拒绝", async () => {
    const workspace = newWorkspace("dsh-desktop");
    const hostInstallDir = newDir("dsh-host-install");
    const hostExe = writeExe(hostInstallDir, "DeepSeek Harness.exe");
    const hostDataDir = newDir("dsh-host-data");
    process.execPath = hostExe;
    process.env.DSH_HOME = hostDataDir;
    const db = freshDb();
    const assembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: db,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeController(),
      drivers: { discoverMetadata: async () => baseDiscovery() },
    });
    dispose(assembly);

    // Case-insensitive slash spelling resolves to the same real host locations.
    const upperExe = hostExe.replace(/\\/g, "/").toUpperCase();
    const ok = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: upperExe,
      dataDir: hostDataDir.replace(/\\/g, "/"),
    });
    const okEntry = entryOf(ok, "dsh");
    expect(okEntry.scope).not.toBeNull();
    expect(okEntry.installed).toBe(true);
    expect(okEntry.executable).toBe(hostExe);
    expect(okEntry.dataDir).toBe(hostDataDir);
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });

    // A directory link (junction) pointing at the real host install dir is canonicalized.
    const linkDir = join(root, `dsh-host-link-${++dirSeq}`);
    let linked = false;
    try {
      symlinkSync(hostInstallDir, linkDir, "junction");
      linked = true;
    } catch {
      linked = false;
    }
    if (linked) {
      const linkedExe = join(linkDir, "DeepSeek Harness.exe");
      const throughLink = await assembly.runtime.handle.probe({
        deviceId: "local",
        app: "dsh",
        sessionUid: "sess-1",
        executable: linkedExe,
        dataDir: hostDataDir,
      });
      const linkedEntry = entryOf(throughLink, "dsh");
      expect(linkedEntry.scope).not.toBeNull();
      expect(linkedEntry.executable).toBe(hostExe);
      expect(savedSelections(db)).toEqual({
        dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
      });
    }

    // Another same-named binary in a different directory does not match the running host.
    const otherDir = newDir("dsh-other-install");
    const otherExe = writeExe(otherDir, "DeepSeek Harness.exe");
    const mismatch = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: otherExe,
    });
    const mismatchEntry = entryOf(mismatch, "dsh");
    expect(mismatchEntry.scope).toBeNull();
    // The failed correction leaves and echoes only the previously verified host candidate.
    expect(mismatchEntry.executable).toBe(hostExe);
    expect(mismatchEntry.executable).not.toBe(otherExe);
    expect(String(mismatchEntry.detail)).toContain("不一致");
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });

    // A same-named text file is rejected even though the path/name and selection validation pass.
    const textDir = newDir("dsh-text-install");
    const textExe = writeTextExe(textDir, "DeepSeek Harness.exe");
    const textProbe = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: textExe,
    });
    const textEntry = entryOf(textProbe, "dsh");
    expect(textEntry.scope).toBeNull();
    expect(textEntry.executable).toBe(hostExe);
    expect(String(textEntry.detail)).toContain("无法由当前运行宿主证明");
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });

    // Empty directory candidate: the official file does not exist, so validation rejects it.
    const emptyDir = newDir("dsh-empty-install");
    await expect(assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: join(emptyDir, "DeepSeek Harness.exe"),
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });

    // Even if process.execPath itself points at a same-named text placeholder, it is no proof.
    const fakeHostDir = newDir("dsh-fake-host");
    const fakeHostExe = writeTextExe(fakeHostDir, "DeepSeek Harness.exe");
    process.execPath = fakeHostExe;
    const fakeHostProbe = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: fakeHostExe,
    });
    expect(entryOf(fakeHostProbe, "dsh").scope).toBeNull();
    expect(String(entryOf(fakeHostProbe, "dsh").detail)).toContain("无法由当前运行宿主证明");
    process.execPath = hostExe;

    // A wrong data directory rejects the whole correction even when the executable matches.
    const wrongDataDir = newDir("dsh-wrong-data");
    const wrongData = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: hostExe,
      dataDir: wrongDataDir,
    });
    expect(entryOf(wrongData, "dsh").scope).toBeNull();
    expect(entryOf(wrongData, "dsh").dataDir).toBe(hostDataDir);
    expect(entryOf(wrongData, "dsh").executable).toBe(hostExe);
    expect(String(entryOf(wrongData, "dsh").detail)).toContain("实际数据目录不一致");
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });
  });

  it("注入 createDshDriver 与 driver.list 成功不能自证位置；真实驱动转发包装仍失败", async () => {
    const workspace = newWorkspace("dsh-injected");
    const hostInstallDir = newDir("dsh-injected-host");
    const hostExe = writeExe(hostInstallDir, "DeepSeek Harness.exe");
    const hostDataDir = newDir("dsh-injected-data");
    process.execPath = hostExe;
    process.env.DSH_HOME = hostDataDir;

    // A fake factory returns a perfectly "successful" driver/list for an unrelated candidate.
    const unrelatedDir = newDir("dsh-unrelated");
    const unrelatedExe = writeExe(unrelatedDir, "DeepSeek Harness.exe");
    let fakeListCalled = 0;
    const dbFake = freshDb();
    const fakeAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbFake,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeController(),
      drivers: {
        createDshDriver: (driverOptions) => {
          const scope = driverOptions.scope;
          return {
            scope,
            capabilities: {
              tiers: { sidebar: "available", background: "unknown", task: "unsupported", connector: "unsupported" },
              create: true,
              resume: true,
              context: true,
              observe: true,
            },
            async list() {
              fakeListCalled += 1;
              return { targets: [], complete: true };
            },
            async inspect() { return { status: "unknown" as const }; },
            async create() { throw new Error("not used"); },
            async send() { return { status: "rejected" as const, reason: "not used" }; },
            async close() {},
          };
        },
        discoverMetadata: async () => baseDiscovery({ dsh: { installed: true, executable: unrelatedExe } }),
      },
    });
    dispose(fakeAssembly);
    const fakeProbe = await fakeAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: unrelatedExe,
      dataDir: hostDataDir,
    });
    expect(fakeListCalled).toBeGreaterThan(0);
    expect(entryOf(fakeProbe, "dsh").scope).toBeNull();
    expect(String(entryOf(fakeProbe, "dsh").detail)).toContain("无法由当前运行宿主证明");
    expect(savedSelections(dbFake)).toBeUndefined();

    // Forwarding to the real DSH driver with a successful list still cannot prove a wrong path.
    let realListCalls = 0;
    const dbReal = freshDb();
    const realAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbReal,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeController(),
      drivers: {
        createDshDriver: (driverOptions) => {
          const driver = createDshLinkDriver(driverOptions);
          const originalList = driver.list.bind(driver);
          driver.list = async (query: string) => {
            realListCalls += 1;
            return await originalList(query);
          };
          return driver;
        },
        discoverMetadata: async () => baseDiscovery(),
      },
    });
    dispose(realAssembly);
    const realProbe = await realAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: unrelatedExe,
      dataDir: hostDataDir,
    });
    expect(realListCalls).toBeGreaterThan(0);
    expect(entryOf(realProbe, "dsh").scope).toBeNull();
    expect(String(entryOf(realProbe, "dsh").detail)).toContain("不一致");
    expect(savedSelections(dbReal)).toBeUndefined();
  });

  it("保存后再次探测、重启挂载、发现回显与创建驱动一致；篡改选择不会回显也不会回落宿主默认", async () => {
    const workspace = newWorkspace("dsh-restart");
    const hostInstallDir = newDir("dsh-restart-host");
    const hostExe = writeExe(hostInstallDir, "DeepSeek Harness.exe");
    const hostDataDir = newDir("dsh-restart-data");
    process.execPath = hostExe;
    process.env.DSH_HOME = hostDataDir;
    const db = freshDb();
    const factoryCalls: Array<Record<string, unknown>> = [];

    const makeAssembly = () => {
      const assembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: db,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => makeController(),
        drivers: {
          createDshDriver: (driverOptions) => {
            const selection = (driverOptions as DshLinkDriverOptions & { selection?: Record<string, unknown> }).selection;
            factoryCalls.push({ selection: selection !== undefined ? { ...selection } : undefined });
            return createDshLinkDriver(driverOptions);
          },
          discoverMetadata: async () => baseDiscovery(),
        },
      });
      dispose(assembly);
      return assembly;
    };

    const first = makeAssembly();
    const probed = await first.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: hostExe,
      dataDir: hostDataDir,
    });
    expect(entryOf(probed, "dsh").scope).not.toBeNull();
    expect(savedSelections(db)).toEqual({
      dsh: { installDir: hostInstallDir, dataDir: hostDataDir },
    });

    const reprobed = await first.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(reprobed, "dsh").scope).not.toBeNull();
    expect(entryOf(reprobed, "dsh").executable).toBe(hostExe);
    expect(entryOf(reprobed, "dsh").dataDir).toBe(hostDataDir);
    await first.dispose();

    // Restart: a fresh assembly on the same DB still echoes the proven candidate, then re-probes
    // and creates its driver with the saved selection (never silently falling back to defaults).
    factoryCalls.length = 0;
    const restarted = makeAssembly();
    const catalog = await restarted.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    const catalogEntry = entryOf(catalog, "dsh");
    expect(catalogEntry.installed).toBe(true);
    expect(catalogEntry.executable).toBe(hostExe);
    expect(catalogEntry.dataDir).toBe(hostDataDir);

    const afterRestart = await restarted.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(afterRestart, "dsh").scope).not.toBeNull();
    const targets = await restarted.runtime.handle.targets({
      sessionUid: "sess-1",
      deviceId: "local",
      app: "dsh",
      query: "",
    });
    expect(Array.isArray(targets.targets)).toBe(true);
    expect(factoryCalls.at(-1)?.selection).toEqual({ installDir: hostInstallDir, dataDir: hostDataDir });

    // Tampering with the saved selection (without a matching verified proof) must not echo it
    // and must not fall back to the host's default verified state.
    const tamperedDir = newDir("dsh-tampered-install");
    const tamperedExe = writeExe(tamperedDir, "DeepSeek Harness.exe");
    const tamperedData = newDir("dsh-tampered-data");
    db.prepare("UPDATE sf_settings_kv SET value_json = ? WHERE key = 'agent_link_selections:v1'")
      .run(JSON.stringify({ dsh: { installDir: tamperedDir, dataDir: tamperedData } }));
    const tamperedCatalog = await restarted.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    const tamperedEntry = entryOf(tamperedCatalog, "dsh");
    expect(tamperedEntry.installed).toBe(false);
    expect(tamperedEntry.executable).toBeNull();
    expect(tamperedEntry.dataDir).toBeNull();
    const tamperedProbe = await restarted.runtime.handle.probe({ deviceId: "local", app: "dsh", sessionUid: "sess-1" });
    expect(entryOf(tamperedProbe, "dsh").scope).toBeNull();
    expect(String(entryOf(tamperedProbe, "dsh").detail)).toContain("无法由当前运行宿主证明");
    // The tampered executable path is never echoed or launched as a fallback.
    expect(tamperedEntry.executable).not.toBe(tamperedExe);
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 3. Codex candidate                                                                        */
/* ----------------------------------------------------------------------------------------- */

describe("Codex 候选程序与数据目录", () => {
  function makeCodexFactory(options: {
    honorSelection: boolean;
    installDir: string;
    codexExe: string;
    defaultHome: string;
    calls: Array<Record<string, unknown>>;
  }): (options: CodexLinkDriverOptions) => CodexLinkDriver {
    return (driverOptions: CodexLinkDriverOptions): CodexLinkDriver => {
      const selection = (driverOptions as CodexLinkDriverOptions & {
        selection?: { installDir?: string; dataDir?: string };
      }).selection;
      options.calls.push({ selection: selection !== undefined ? { ...selection } : undefined });
      const executable = options.honorSelection && selection?.installDir !== undefined
        ? join(selection.installDir, "codex.exe")
        : options.codexExe;
      const codexHome = options.honorSelection && selection?.dataDir !== undefined
        ? selection.dataDir
        : options.defaultHome;
      let identity: CodexIdentity | null = null;
      const driver: CodexLinkDriver = {
        scope: driverOptions.scope,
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
          identity = {
            fingerprint: "cxp_synthetic_location_proof",
            codexHome,
            userAgent: "synthetic-codex",
            platformFamily: "windows",
            platformOs: "windows",
            workspace: driverOptions.scope.workspace,
            accountKind: "synthetic",
            accountPresent: true,
            requiresOpenaiAuth: false,
          };
        },
        async list() {
          return {
            targets: [{ ...driverOptions.scope, nativeId: "codex-target-1", title: "合成 Codex 目标" }],
            complete: true,
          };
        },
        async inspect(nativeId: string) {
          return { status: "ready" as const, target: { ...driverOptions.scope, nativeId, title: "合成 Codex 目标" } };
        },
        async create(input: { title: string; requestId: string }) {
          return { ...driverOptions.scope, nativeId: "codex-created", title: input.title };
        },
        async send() {
          return { status: "completed" as const, reply: "合成 Codex 回复" };
        },
        async observe() {
          return [];
        },
        async close(): Promise<void> {
          identity = null;
        },
      };
      return driver;
    };
  }

  it("程序与数据目录须匹配实际握手驱动与当前 CODEX_HOME，回显精确路径并保存/重探测/重启/创建驱动一致", async () => {
    const workspace = newWorkspace("codex-proof");
    const installDir = newDir("codex-install");
    const codexExe = writeExe(installDir, "codex.exe");
    const codexHome = newDir("codex-home");
    process.env.CODEX_HOME = codexHome;
    const db = freshDb();
    const calls: Array<Record<string, unknown>> = [];
    const factory = makeCodexFactory({ honorSelection: true, installDir, codexExe, defaultHome: codexHome, calls });

    const makeAssembly = () => {
      const assembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: db,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        drivers: { createCodexDriver: factory, discoverMetadata: async () => baseDiscovery() },
      });
      dispose(assembly);
      return assembly;
    };

    const first = makeAssembly();
    const probed = await first.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: codexExe,
      dataDir: codexHome,
    });
    const entry = entryOf(probed, "codex");
    expect(entry.scope).not.toBeNull();
    expect(entry.installed).toBe(true);
    expect(entry.executable).toBe(codexExe);
    expect(entry.dataDir).toBe(codexHome);
    expect(savedSelections(db)).toEqual({ codex: { installDir, dataDir: codexHome } });

    const reprobed = await first.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-1" });
    expect(entryOf(reprobed, "codex").scope).not.toBeNull();
    expect(entryOf(reprobed, "codex").executable).toBe(codexExe);
    await first.dispose();

    // Restart: catalog echoes the proven candidate, probe succeeds again and driver creation
    // receives the saved selection (never silently uses a default directory).
    calls.length = 0;
    const restarted = makeAssembly();
    const catalog = await restarted.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    expect(entryOf(catalog, "codex").installed).toBe(true);
    expect(entryOf(catalog, "codex").executable).toBe(codexExe);
    expect(entryOf(catalog, "codex").dataDir).toBe(codexHome);
    const afterRestart = await restarted.runtime.handle.probe({ deviceId: "local", app: "codex", sessionUid: "sess-1" });
    expect(entryOf(afterRestart, "codex").scope).not.toBeNull();
    const targets = await restarted.runtime.handle.targets({
      sessionUid: "sess-1",
      deviceId: "local",
      app: "codex",
      query: "",
    });
    expect(targets.targets.map((target) => target.nativeId)).toContain("codex-target-1");
    expect(calls.at(-1)?.selection).toEqual({ installDir, dataDir: codexHome });
  });

  it("错误 CODEX_HOME、忽略候选的工厂、同名文本程序、空目录与无程序数据目录正例", async () => {
    const workspace = newWorkspace("codex-failures");
    const installDir = newDir("codex-fail-install");
    const codexExe = writeExe(installDir, "codex.exe");
    const codexHome = newDir("codex-fail-home");
    process.env.CODEX_HOME = codexHome;

    // 1) Candidate data directory differs from the current CODEX_HOME -> reject with explanation.
    const otherHome = newDir("codex-other-home");
    const dbMismatch = freshDb();
    const mismatchCalls: Array<Record<string, unknown>> = [];
    const mismatchFactory = makeCodexFactory({
      honorSelection: true,
      installDir,
      codexExe,
      defaultHome: codexHome,
      calls: mismatchCalls,
    });
    const mismatchAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbMismatch,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => null,
      drivers: { createCodexDriver: mismatchFactory, discoverMetadata: async () => baseDiscovery() },
    });
    dispose(mismatchAssembly);
    const wrongHome = await mismatchAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: codexExe,
      dataDir: otherHome,
    });
    expect(entryOf(wrongHome, "codex").scope).toBeNull();
    expect(String(entryOf(wrongHome, "codex").detail)).toContain("CODEX_HOME");
    expect(savedSelections(dbMismatch)).toBeUndefined();

    // 2) Factory ignores the candidate and reports a default program/home -> rejected as mismatch.
    const dbIgnore = freshDb();
    const ignoreCalls: Array<Record<string, unknown>> = [];
    const ignoreFactory = makeCodexFactory({
      honorSelection: false,
      installDir,
      codexExe,
      defaultHome: "D:\\synthetic-codex-home",
      calls: ignoreCalls,
    });
    const ignoreAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbIgnore,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => null,
      drivers: { createCodexDriver: ignoreFactory, discoverMetadata: async () => baseDiscovery() },
    });
    dispose(ignoreAssembly);
    const ignored = await ignoreAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: codexExe,
      dataDir: codexHome,
    });
    expect(entryOf(ignored, "codex").scope).toBeNull();
    expect(String(entryOf(ignored, "codex").detail)).toContain("不一致");
    expect(savedSelections(dbIgnore)).toBeUndefined();

    // 3) Text file with the official name is rejected before/at proof; empty dir fails validation.
    const textDir = newDir("codex-text-install");
    const textExe = writeTextExe(textDir, "codex.exe");
    const textCalls: Array<Record<string, unknown>> = [];
    const textFactory = makeCodexFactory({
      honorSelection: true,
      installDir,
      codexExe,
      defaultHome: "D:\\synthetic-codex-home",
      calls: textCalls,
    });
    const dbText = freshDb();
    const textAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbText,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => null,
      drivers: { createCodexDriver: textFactory, discoverMetadata: async () => baseDiscovery() },
    });
    dispose(textAssembly);
    const textProbe = await textAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: textExe,
      dataDir: codexHome,
    });
    expect(entryOf(textProbe, "codex").scope).toBeNull();
    expect(String(entryOf(textProbe, "codex").detail)).toContain("不一致");
    expect(savedSelections(dbText)).toBeUndefined();
    const emptyDir = newDir("codex-empty-install");
    await expect(textAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      executable: join(emptyDir, "codex.exe"),
      dataDir: codexHome,
    })).rejects.toMatchObject({ code: "INVALID_INPUT" });

    // 4) Supported positive case: the real CODEX_HOME alone is provable without submitting a
    // program candidate; the actual verified driver program is still reported honestly.
    const defaultInstallDir = newDir("codex-default-install");
    const defaultExe = writeExe(defaultInstallDir, "codex.exe");
    const dataOnlyHome = newDir("codex-data-only-home");
    process.env.CODEX_HOME = dataOnlyHome;
    const dbDataOnly = freshDb();
    const dataOnlyCalls: Array<Record<string, unknown>> = [];
    const dataOnlyFactory = makeCodexFactory({
      honorSelection: true,
      installDir: defaultInstallDir,
      codexExe: defaultExe,
      defaultHome: dataOnlyHome,
      calls: dataOnlyCalls,
    });
    const dataOnlyAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbDataOnly,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => null,
      drivers: { createCodexDriver: dataOnlyFactory, discoverMetadata: async () => baseDiscovery() },
    });
    dispose(dataOnlyAssembly);
    const dataOnly = await dataOnlyAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "codex",
      sessionUid: "sess-1",
      dataDir: dataOnlyHome,
    });
    const dataOnlyEntry = entryOf(dataOnly, "codex");
    expect(dataOnlyEntry.scope).not.toBeNull();
    expect(dataOnlyEntry.installed).toBe(true);
    expect(dataOnlyEntry.dataDir).toBe(dataOnlyHome);
    expect(dataOnlyEntry.executable).toBe(defaultExe);
    expect(savedSelections(dbDataOnly)).toEqual({ codex: { dataDir: dataOnlyHome } });
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 4. Three ACP apps                                                                         */
/* ----------------------------------------------------------------------------------------- */

describe("Antigravity / WorkBuddy / ZCode 候选位置", () => {
  function acpDiscovery(accountDirs: Record<string, string>, officialNameByApp: Record<string, string>) {
    return (selections: Record<string, { installDir?: string; dataDir?: string } | undefined> = {}): LinkDiscovery[] =>
      APP_ORDER.map((app) => {
        if (app !== "antigravity" && app !== "workbuddy" && app !== "zcode") {
          return { app, installed: false, executable: null, dataDir: null, detail: `合成发现：${app}` };
        }
        const sel = selections[app];
        let installed = false;
        let executable: string | null = null;
        if (sel?.installDir !== undefined) {
          const desktop = join(sel.installDir, officialNameByApp[app] ?? "");
          if (existsSync(desktop)) {
            installed = true;
            executable = desktop;
          }
        }
        return {
          app,
          installed,
          executable,
          dataDir: accountDirs[app] ?? null,
          detail: `合成发现：${app}`,
        };
      });
  }

  it("Antigravity：可信 PATH 解析 agy.exe 并精确回显；同目录桌面程序、缺失、任意目录、文本程序均不成功且不握手", async () => {
    const workspace = newWorkspace("antigravity-proof");
    const accountDir = newDir("antigravity-account");
    const cliDir = newDir("antigravity-cli");
    const desktopExe = writeExe(cliDir, "Antigravity.exe");
    const agyExe = writeExe(cliDir, "agy.exe");
    const localAppData = newDir("antigravity-localappdata");
    process.env.LOCALAPPDATA = localAppData;
    process.env.PATH = cliDir;
    process.env.ANTIGRAVITY_HOME = accountDir;

    const harness = makeAcpHarness();
    const db = freshDb();
    const makeAssembly = () => {
      const assembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: db,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        drivers: {
          acpPool: harness.pool,
          createAcpDriver: harness.driverFactory,
          discoverMetadata: async (selections) => acpDiscovery({ antigravity: accountDir, workbuddy: accountDir, zcode: accountDir }, {
            antigravity: "Antigravity.exe",
            workbuddy: "WorkBuddy.exe",
            zcode: "ZCode.exe",
          })(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
        },
      });
      dispose(assembly);
      return assembly;
    };

    const first = makeAssembly();
    const probed = await first.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: agyExe,
    });
    const entry = entryOf(probed, "antigravity");
    expect(entry.scope).not.toBeNull();
    expect(entry.installed).toBe(true);
    // Exact echo of the submitted CLI program, never the sibling desktop program in the same dir.
    expect(entry.executable).toBe(agyExe);
    expect(entry.executable).not.toBe(desktopExe);
    expect(savedSelections(db)).toEqual({ antigravity: { installDir: cliDir } });
    expect(harness.acquires.at(-1)?.command).toBe(agyExe);
    expect(harness.acquires.at(-1)?.permissionPolicy).toBe("reject");

    const reprobed = await first.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
    });
    expect(entryOf(reprobed, "antigravity").scope).not.toBeNull();
    expect(entryOf(reprobed, "antigravity").executable).toBe(agyExe);
    await first.dispose();

    // Restart consistency: catalog echo, re-probe, and driver creation all use the selected dir.
    const restarted = makeAssembly();
    const catalog = await restarted.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
    expect(entryOf(catalog, "antigravity").installed).toBe(true);
    expect(entryOf(catalog, "antigravity").executable).toBe(agyExe);
    const afterRestart = await restarted.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
    });
    expect(entryOf(afterRestart, "antigravity").scope).not.toBeNull();
    const targets = await restarted.runtime.handle.targets({
      sessionUid: "sess-1",
      deviceId: "local",
      app: "antigravity",
      query: "",
    });
    expect(targets.targets.map((target) => target.nativeId)).toContain("acp-antigravity-1");
    expect(harness.acquires.at(-1)?.command).toBe(agyExe);
    expect(harness.driverCreates.some((scope) => scope.app === "antigravity")).toBe(true);

    // Submitting the sibling desktop program while the CLI is the verified launch target fails
    // before any pool handshake; nothing is launched or saved.
    const dbDesktop = freshDb();
    const desktopHarness = makeAcpHarness();
    const desktopAssembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: dbDesktop,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => null,
      drivers: {
        acpPool: desktopHarness.pool,
        createAcpDriver: desktopHarness.driverFactory,
        discoverMetadata: async (selections) => acpDiscovery({ antigravity: accountDir, workbuddy: accountDir, zcode: accountDir }, {
          antigravity: "Antigravity.exe",
          workbuddy: "WorkBuddy.exe",
          zcode: "ZCode.exe",
        })(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
      },
    });
    dispose(desktopAssembly);
    const desktopProbe = await desktopAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: desktopExe,
    });
    expect(entryOf(desktopProbe, "antigravity").scope).toBeNull();
    expect(String(entryOf(desktopProbe, "antigravity").detail)).toContain("实际 ACP 启动入口不一致");
    expect(desktopHarness.acquires).toHaveLength(0);
    expect(savedSelections(dbDesktop)).toBeUndefined();

    // Desktop-only directory (no agy.exe) has no trusted CLI entry -> missing, no handshake.
    const desktopOnlyDir = newDir("antigravity-desktop-only");
    const desktopOnlyExe = writeExe(desktopOnlyDir, "Antigravity.exe");
    process.env.PATH = desktopOnlyDir;
    const desktopOnlyProbe = await desktopAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: desktopOnlyExe,
    });
    expect(entryOf(desktopOnlyProbe, "antigravity").scope).toBeNull();
    expect(String(entryOf(desktopOnlyProbe, "antigravity").detail)).toContain("ACP");
    expect(desktopHarness.acquires).toHaveLength(0);
    expect(savedSelections(dbDesktop)).toBeUndefined();

    // Arbitrary candidate directory not on trusted PATH: never launched, even when another
    // trusted CLI exists elsewhere or none exists at all.
    const arbitraryDir = newDir("antigravity-arbitrary");
    const arbitraryExe = writeExe(arbitraryDir, "agy.exe");
    process.env.PATH = cliDir;
    const acquireBefore = desktopHarness.acquires.length;
    const arbitraryProbe = await desktopAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: arbitraryExe,
    });
    expect(entryOf(arbitraryProbe, "antigravity").scope).toBeNull();
    expect(String(entryOf(arbitraryProbe, "antigravity").detail)).toContain("实际 ACP 启动入口不一致");
    expect(desktopHarness.acquires.length).toBe(acquireBefore);
    expect(savedSelections(dbDesktop)).toBeUndefined();

    process.env.PATH = localAppData; // trusted PATH now contains no agy.exe
    const arbitraryNoPath = await desktopAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: arbitraryExe,
    });
    expect(entryOf(arbitraryNoPath, "antigravity").scope).toBeNull();
    expect(String(entryOf(arbitraryNoPath, "antigravity").detail)).toContain("ACP");
    expect(desktopHarness.acquires.length).toBe(acquireBefore);
    expect(savedSelections(dbDesktop)).toBeUndefined();

    // Same-named text placeholder in PATH is not an executable entry and never launched.
    const textDir = newDir("antigravity-text");
    const textExe = writeTextExe(textDir, "agy.exe");
    process.env.PATH = textDir;
    const textProbe = await desktopAssembly.runtime.handle.probe({
      deviceId: "local",
      app: "antigravity",
      sessionUid: "sess-1",
      executable: textExe,
    });
    expect(entryOf(textProbe, "antigravity").scope).toBeNull();
    expect(String(entryOf(textProbe, "antigravity").detail)).toContain("ACP");
    expect(desktopHarness.acquires.length).toBe(acquireBefore);
    expect(savedSelections(dbDesktop)).toBeUndefined();
  });

  it("WorkBuddy / ZCode：默认未配置保守拒绝；仅显式登记的固定连接器可发现、握手、回显、重启、创建驱动；桌面程序/近名/文本/数据目录拒存", async () => {
    const workspace = newWorkspace("acp-other-proof");
    for (const spec of [
      { app: "workbuddy" as const, desktopName: "WorkBuddy.exe", connectorName: "codebuddy.exe", args: ["--acp"] },
      { app: "zcode" as const, desktopName: "ZCode.exe", connectorName: "zcode-acp-connector.exe", args: [] as string[] },
    ]) {
      const accountDir = newDir(`acp-${spec.app}-account`);
      const connectorConfigDir = newDir(`acp-${spec.app}-connector-config`);
      const installDir = newDir(`acp-${spec.app}-install`);
      const desktopExe = writeExe(installDir, spec.desktopName);
      const connectorExe = writeExe(installDir, spec.connectorName);
      const connectorSha256 = createHash("sha256").update(readFileSync(connectorExe)).digest("hex");
      const connectorConfig = {
        [spec.app]: {
          executable: connectorExe,
          sha256: connectorSha256,
          serverName: "synthetic-acp",
          configDir: connectorConfigDir,
        },
      } as AgentLinkLocalConnectorsConfig;
      process.env.ANTIGRAVITY_HOME = accountDir;
      process.env.WORKBUDDY_HOME = accountDir;
      process.env.ZCODE_HOME = accountDir;
      process.env.ZCODE_DATA_BASE_DIR = accountDir;
      process.env.PATH = newDir(`acp-${spec.app}-empty-path`);
      process.env.LOCALAPPDATA = newDir(`acp-${spec.app}-localappdata`);

      const discovery = acpDiscovery(
        { workbuddy: accountDir, zcode: accountDir, antigravity: accountDir },
        { antigravity: "Antigravity.exe", workbuddy: "WorkBuddy.exe", zcode: "ZCode.exe" },
      );

      // 1) Unconfigured: desktop candidate/launcher path is never used as the launch command.
      const dbDefault = freshDb();
      const defaultHarness = makeAcpHarness();
      const defaultAssembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: dbDefault,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        drivers: {
          acpPool: defaultHarness.pool,
          createAcpDriver: defaultHarness.driverFactory,
          discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
        },
      });
      dispose(defaultAssembly);
      const rejected = await defaultAssembly.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
        executable: desktopExe,
      });
      expect(entryOf(rejected, spec.app).scope).toBeNull();
      expect(String(entryOf(rejected, spec.app).detail)).toContain("未经证实");
      expect(defaultHarness.acquires).toHaveLength(0);
      expect(savedSelections(dbDefault)).toBeUndefined();

      // 2) Only the explicitly registered host connector is accepted. An injected resolver must
      // not override the connector path for these apps (no frontend candidate launch).
      const resolverCalls: Array<{ app: string; dir?: string }> = [];
      const resolver = (app: string, context: { selection?: { installDir?: string }; workspace: string }) => {
        resolverCalls.push({ app, ...(context.selection?.installDir !== undefined ? { dir: context.selection.installDir } : {}) });
        return null;
      };
      const harness = makeAcpHarness();
      const db = freshDb();
      const makeAssembly = () => {
        const assembly = createAgentLinkHostAssembly({
          ctx: makeHostContext(),
          controlDb: db,
          engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
          getSessionController: () => null,
          localConnectors: connectorConfig,
          drivers: {
            acpPool: harness.pool,
            createAcpDriver: harness.driverFactory,
            acpLaunchResolver: resolver as never,
            discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
          },
        });
        dispose(assembly);
        return assembly;
      };

      const first = makeAssembly();
      const probed = await first.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
        executable: connectorExe,
      });
      const entry = entryOf(probed, spec.app);
      expect(entry.scope).not.toBeNull();
      expect(entry.installed).toBe(true);
      expect(entry.executable).toBe(connectorExe);
      expect(savedSelections(db)).toEqual({ [spec.app]: { installDir } });
      expect(harness.acquires.at(-1)?.command).toBe(connectorExe);
      expect(harness.acquires.at(-1)?.args).toEqual(spec.args);
      expect(resolverCalls).toHaveLength(0);

      const reprobed = await first.runtime.handle.probe({ deviceId: "local", app: spec.app, sessionUid: "sess-1" });
      expect(entryOf(reprobed, spec.app).scope).not.toBeNull();
      expect(entryOf(reprobed, spec.app).executable).toBe(connectorExe);
      expect(resolverCalls).toHaveLength(0);
      await first.dispose();

      // 3) Restart consistency: catalog echo, probe and driver creation use the registered connector.
      const restarted = makeAssembly();
      const catalog = await restarted.runtime.handle.catalog({ deviceId: "local", sessionUid: "sess-1" });
      expect(entryOf(catalog, spec.app).installed).toBe(true);
      expect(entryOf(catalog, spec.app).executable).toBe(connectorExe);
      expect(entryOf(catalog, spec.app).dataDir).toBe(connectorConfigDir);
      const afterRestart = await restarted.runtime.handle.probe({ deviceId: "local", app: spec.app, sessionUid: "sess-1" });
      expect(entryOf(afterRestart, spec.app).scope).not.toBeNull();
      const targets = await restarted.runtime.handle.targets({
        sessionUid: "sess-1",
        deviceId: "local",
        app: spec.app,
        query: "",
      });
      expect(targets.targets.map((target) => target.nativeId)).toContain(`acp-${spec.app}-1`);
      expect(harness.acquires.at(-1)?.command).toBe(connectorExe);

      // 4) Candidate data directory cannot be proven by the ACP handshake -> rejected with reason,
      // previous saved selection untouched and nothing launched.
      const acquireBeforeData = harness.acquires.length;
      const extraDataDir = newDir(`acp-${spec.app}-extra-data`);
      const dataDirProbe = await restarted.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
        executable: connectorExe,
        dataDir: extraDataDir,
      });
      expect(entryOf(dataDirProbe, spec.app).scope).toBeNull();
      expect(String(entryOf(dataDirProbe, spec.app).detail)).toContain("候选数据目录");
      expect(harness.acquires.length).toBe(acquireBeforeData);
      expect(savedSelections(db)).toEqual({ [spec.app]: { installDir } });

      // 4b) A frontend candidate pointing at the desktop executable is refused even when the
      // registered connector lives in the same directory; the registry path is the only authority.
      const wrongCandidateProbe = await restarted.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
        executable: desktopExe,
      });
      expect(entryOf(wrongCandidateProbe, spec.app).scope).toBeNull();
      expect(String(entryOf(wrongCandidateProbe, spec.app).detail)).toContain("实际 ACP 启动入口不一致");
      expect(harness.acquires.length).toBe(acquireBeforeData);
      expect(savedSelections(db)).toEqual({ [spec.app]: { installDir } });

      // 5) Same-named text placeholder at the registered path: rejected as a non-native file
      // before any handshake, never saved.
      const textDir = newDir(`acp-${spec.app}-text`);
      const textExe = writeTextExe(textDir, spec.connectorName);
      const textSha256 = createHash("sha256").update(readFileSync(textExe)).digest("hex");
      const dbText = freshDb();
      const textHarness = makeAcpHarness();
      const textAssembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: dbText,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        localConnectors: {
          [spec.app]: {
            executable: textExe,
            sha256: textSha256,
            serverName: "synthetic-acp",
            configDir: connectorConfigDir,
          },
        } as AgentLinkLocalConnectorsConfig,
        drivers: {
          acpPool: textHarness.pool,
          createAcpDriver: textHarness.driverFactory,
          discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
        },
      });
      dispose(textAssembly);
      const textProbe = await textAssembly.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
        executable: textExe,
      });
      expect(entryOf(textProbe, spec.app).scope).toBeNull();
      expect(String(entryOf(textProbe, spec.app).detail)).toContain("有效的可执行文件");
      expect(textHarness.acquires).toHaveLength(0);
      expect(savedSelections(dbText)).toBeUndefined();

      // 6) Registering the desktop launcher itself (even with a valid digest) is refused.
      const dbDesktop = freshDb();
      const desktopHarness = makeAcpHarness();
      const desktopSha256 = createHash("sha256").update(readFileSync(desktopExe)).digest("hex");
      const desktopAssembly = createAgentLinkHostAssembly({
        ctx: makeHostContext(),
        controlDb: dbDesktop,
        engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
        getSessionController: () => null,
        localConnectors: {
          [spec.app]: {
            executable: desktopExe,
            sha256: desktopSha256,
            serverName: "synthetic-acp",
            configDir: connectorConfigDir,
          },
        } as AgentLinkLocalConnectorsConfig,
        drivers: {
          acpPool: desktopHarness.pool,
          createAcpDriver: desktopHarness.driverFactory,
          discoverMetadata: async (selections) => discovery(selections as Record<string, { installDir?: string; dataDir?: string } | undefined>),
        },
      });
      dispose(desktopAssembly);
      const registeredDesktopProbe = await desktopAssembly.runtime.handle.probe({
        deviceId: "local",
        app: spec.app,
        sessionUid: "sess-1",
      });
      expect(entryOf(registeredDesktopProbe, spec.app).scope).toBeNull();
      expect(String(entryOf(registeredDesktopProbe, spec.app).detail)).toMatch(/桌面程序|桌面启动器/);
      expect(desktopHarness.acquires).toHaveLength(0);
      expect(savedSelections(dbDesktop)).toBeUndefined();
    }
  });
});

/* ----------------------------------------------------------------------------------------- */
/* 5. Old-fixture failure counterexample                                                     */
/* ----------------------------------------------------------------------------------------- */

describe("旧式成功夹具在真实位置证明下必须失败", () => {
  it("注入成功驱动 + 名称正确的文本占位 + 自报发现 + 空壳控制器不再产生成功或保存", async () => {
    const workspace = newWorkspace("old-fixture");
    const oldInstallDir = newDir("old-install");
    const oldExe = writeTextExe(oldInstallDir, "DeepSeek Harness.exe");
    const oldDataDir = newDir("old-data");
    process.env.DSH_HOME = newDir("old-real-dsh-home");
    process.execPath = originalExecPath;
    const db = freshDb();
    const calls: Array<Record<string, unknown>> = [];
    const assembly = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: db,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      // Old empty shell controller used to be enough together with a injected driver.
      getSessionController: () => ({}) as never,
      drivers: {
        createDshDriver: fakeDshFactoryRecord(calls),
        discoverMetadata: async () => baseDiscovery(),
      },
    });
    dispose(assembly);
    const probed = await assembly.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: oldExe,
      dataDir: oldDataDir,
    });
    const entry = entryOf(probed, "dsh");
    expect(entry.scope).toBeNull();
    expect(entry.executable).toBeNull();
    expect(String(entry.detail)).toContain("会话控制器");
    expect(savedSelections(db)).toBeUndefined();
    // The injected driver must not be treated as location proof (controller check fails first).
    expect(calls).toHaveLength(0);

    // Even with a real controller, the old text placeholder and wrong host facts still fail.
    process.execPath = oldExe; // same-named text placeholder is not a trusted executable
    const db2 = freshDb();
    const assembly2 = createAgentLinkHostAssembly({
      ctx: makeHostContext(),
      controlDb: db2,
      engine: makeEngine([sessionView("sess-1", "host-1", workspace)]),
      getSessionController: () => makeController(),
      drivers: { discoverMetadata: async () => baseDiscovery() },
    });
    dispose(assembly2);
    const probed2 = await assembly2.runtime.handle.probe({
      deviceId: "local",
      app: "dsh",
      sessionUid: "sess-1",
      executable: oldExe,
      dataDir: oldDataDir,
    });
    expect(entryOf(probed2, "dsh").scope).toBeNull();
    expect(String(entryOf(probed2, "dsh").detail)).toContain("无法由当前运行宿主证明");
    expect(savedSelections(db2)).toBeUndefined();
  });
});
