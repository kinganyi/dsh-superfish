import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  accessSync as fsAccessSync,
  constants as fsConstants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync as fsStatSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  discoverAgentLinks,
  parseWindowsShortcutTarget,
  type AgentLinkDiscoveryFs,
  type AgentLinkRegistration,
  type AgentLinkSystemSnapshot,
} from "../src/host/adapters/agent-link-discovery.ts";
import { ZCodeAdapter } from "../src/app/adapters/zcode-adapter.ts";
import type { CorpusAdapterConfig, CorpusAdapterContext } from "../src/app/adapters/types.ts";

const tempRoots: string[] = [];
const ENV_KEYS = ["USERPROFILE", "HOME", "ZCODE_HOME", "ZCODE_DATA_BASE_DIR"] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function tempDir(prefix = "sf-agent-link-catalog-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFixture(path: string, content = "synthetic metadata fixture"): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

function makeExe(path: string): string {
  return writeFixture(path, "synthetic executable header only; never launched");
}

function baseEnv(home: string): Record<string, string> {
  return {
    USERPROFILE: home,
    HOME: home,
    APPDATA: join(home, "AppData", "Roaming"),
    ProgramData: join(home, "ProgramData"),
    ProgramFiles: "C:\\Program Files",
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    PATH: "C:\\Windows\\System32",
  };
}

function snapshotOf(
  registrations: AgentLinkRegistration[],
  complete = true,
): AgentLinkSystemSnapshot {
  return { status: "ok", registrations, complete };
}

function byApp(results: Awaited<ReturnType<typeof discoverAgentLinks>>) {
  return Object.fromEntries(results.map((entry) => [entry.app, entry])) as Record<
    Awaited<ReturnType<typeof discoverAgentLinks>>[number]["app"],
    Awaited<ReturnType<typeof discoverAgentLinks>>[number]
  >;
}

function makeFs(overrides: Partial<AgentLinkDiscoveryFs> = {}): AgentLinkDiscoveryFs {
  return {
    statSync(path) {
      const st = fsStatSync(path);
      return { isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
    },
    accessSync(path, mode) {
      fsAccessSync(path, mode);
    },
    readTextFile(path, maxBytes) {
      const st = fsStatSync(path);
      if (!st.isFile() || st.size > maxBytes) return null;
      return readFileSync(path, "utf8");
    },
    readBinaryFile(path, maxBytes) {
      const st = fsStatSync(path);
      if (!st.isFile() || st.size > maxBytes) return null;
      return readFileSync(path);
    },
    listDir(path) {
      return readdirSync(path);
    },
    constants: { F_OK: fsConstants.F_OK, R_OK: fsConstants.R_OK },
    ...overrides,
  };
}

function createMainDb(
  path: string,
  options: { title?: string | null; directory?: string | null; ownerProjectPath?: string | null } = {},
): string {
  rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE session (
        id TEXT, parent_id TEXT, directory TEXT, owner_project_path TEXT, title TEXT,
        time_created INTEGER, time_updated INTEGER, time_deleted INTEGER
      );
      CREATE TABLE message (
        id TEXT, session_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT
      );
      CREATE TABLE part (
        id TEXT, message_id TEXT, time_created INTEGER, sequence INTEGER, data TEXT
      );
    `);
    const now = Date.now();
    db.prepare(
      `INSERT INTO session (id, parent_id, directory, owner_project_path, title, time_created, time_updated, time_deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "synthetic-session-1",
      null,
      options.directory ?? null,
      options.ownerProjectPath ?? null,
      options.title ?? null,
      now,
      now,
      null,
    );
    db.prepare(
      "INSERT INTO message (id, session_id, time_created, sequence, data) VALUES (?, ?, ?, ?, ?)",
    ).run("synthetic-message-1", "synthetic-session-1", now, 1, JSON.stringify({ role: "user" }));
    db.prepare(
      "INSERT INTO part (id, message_id, time_created, sequence, data) VALUES (?, ?, ?, ?, ?)",
    ).run(
      "synthetic-part-1",
      "synthetic-message-1",
      now,
      1,
      JSON.stringify({ type: "text", text: "synthetic user message; no real content" }),
    );
  } finally {
    db.close();
  }
  return path;
}

function createTasksIndex(path: string, taskId: string, title: string, cwd: string, deleted = 0): string {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE tasks (
        task_id TEXT, title TEXT, cli_title TEXT, workspace_path TEXT, root_path TEXT, deleted INTEGER
      );
    `);
    db.prepare(
      `INSERT INTO tasks (task_id, title, cli_title, workspace_path, root_path, deleted)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(taskId, title, null, cwd, cwd, deleted);
  } finally {
    db.close();
  }
  return path;
}

function setZCodeEnv(home: string): void {
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  delete process.env.ZCODE_HOME;
  delete process.env.ZCODE_DATA_BASE_DIR;
}

async function scanZCode(adapter: ZCodeAdapter, config: CorpusAdapterConfig = {}) {
  const batches: unknown[] = [];
  const ctx = {
    resolveProjectIdByCwd: () => null,
    isAnalystSession: () => false,
    isTombstoned: () => false,
    getWatermark: () => null,
    emitBatch: async (batch: unknown) => {
      batches.push(batch);
      return { inserted: 1, updated: 0, skipped: 0 };
    },
    signal: new AbortController().signal,
    config,
  } as unknown as CorpusAdapterContext;
  const result = await adapter.scanIncremental(ctx);
  return { result, batches: batches as Array<Record<string, any>> };
}

describe("agent-link discovery: metadata, separation and corrections", () => {
  it("finds all six products separately, including ChatGPT vs same-package Codex and WorkBuddy (not WorkBuddy AI)", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const dshDir = join(root, "apps", "dsh");
    const dshExe = makeExe(join(dshDir, "DeepSeek Harness.exe"));
    const oldDshExe = makeExe(join(root, "apps", "old-dsh", "DeepSeek Harness.exe"));
    const pkgRoot = join(root, "apps", "OpenAI.Codex_26.1218.6710.0_x64__fixture");
    const chatgptExe = makeExe(join(pkgRoot, "app", "ChatGPT.exe"));
    const codexCliExe = makeExe(join(pkgRoot, "app", "resources", "codex.exe"));
    makeExe(join(pkgRoot, "app", "Codex.exe")); // launcher decoy: never the CLI entry
    const antiDir = join(root, "apps", "antigravity");
    const antiExe = makeExe(join(antiDir, "Antigravity.exe"));
    const wbDir = join(root, "apps", "workbuddy");
    const wbExe = makeExe(join(wbDir, "WorkBuddy.exe"));
    const wbAiExe = makeExe(join(root, "apps", "workbuddy-ai", "WorkBuddyAI.exe"));
    const zcDir = join(root, "apps", "zcode");
    const zcExe = makeExe(join(zcDir, "ZCode.exe"));

    const dshData = join(root, "data", "dsh");
    const codexData = join(root, "data", "codex");
    const antiData = join(root, "data", "antigravity");
    const wbData = join(root, "data", "workbuddy");
    for (const dir of [dshData, codexData, antiData, wbData]) mkdirSync(dir, { recursive: true });
    const zcodeRoot = join(root, "data", "zcode-root");
    const zcodeDefaultHome = join(home, ".zcode");
    const oldIndex = createTasksIndex(
      join(zcodeDefaultHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD-INDEX-TITLE",
      "C:\\old-workspace",
    );
    const mainDb = createMainDb(join(zcodeDefaultHome, "cli", "db", "db.sqlite"));
    const newIndex = createTasksIndex(
      join(zcodeRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "NEW-INDEX-TITLE",
      "C:\\new-workspace",
    );
    writeFixture(
      join(zcodeDefaultHome, "v2", "setting.json"),
      JSON.stringify({ dataBaseDir: zcodeRoot, ignoredCredential: "fixture-must-not-leak" }),
    );

    const registrations: AgentLinkRegistration[] = [
      { source: "start-app", name: "DeepSeek Harness", appId: dshExe, executable: dshExe, version: "0.4.0-rc.1" },
      { source: "shortcut", name: "WorkBuddy", executable: wbExe },
      { source: "shortcut", name: "WorkBuddy AI", executable: wbAiExe, version: "5.12.5" },
      { source: "uninstall", name: "WorkBuddy 5.13.2", executable: wbExe, version: "5.13.2" },
      { source: "shortcut", name: "Antigravity", executable: antiExe, version: "2.43.1" },
      { source: "shortcut", name: "ZCode", executable: zcExe, version: "4.2.1.11467" },
      {
        source: "package",
        name: "OpenAI.Codex",
        packageName: "OpenAI.Codex",
        appId: "OpenAI.Codex_fixture!App",
        executable: chatgptExe,
        installLocation: pkgRoot,
        version: "26.1218.6710.0",
      },
      { source: "uninstall", name: "DeepSeek Harness 0.2.0-rc.2", executable: oldDshExe, version: "0.2.0-rc.2" },
    ];
    let systemCalls = 0;
    const results = await discoverAgentLinks({
      platform: "win32",
      env: {
        ...env,
        DSH_HOME: dshData,
        CODEX_HOME: codexData,
        ANTIGRAVITY_HOME: antiData,
        WORKBUDDY_HOME: wbData,
      },
      homeDir: home,
      system: () => {
        systemCalls += 1;
        return snapshotOf(registrations);
      },
    });
    expect(systemCalls).toBe(1);
    expect(results.map((entry) => entry.app)).toEqual([
      "dsh",
      "chatgpt",
      "codex",
      "antigravity",
      "workbuddy",
      "zcode",
    ]);
    const apps = byApp(results);
    for (const app of ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"] as const) {
      expect(apps[app].installed).toBe(true);
      expect(typeof apps[app].executable).toBe("string");
      expect(apps[app].detail).toContain("不代表已验证可发送或会话控制能力");
    }
    expect(apps.dsh.executable).toBe(dshExe);
    expect(apps.dsh.version).toBe("0.4.0-rc.1");
    expect(apps.chatgpt.executable).toBe(chatgptExe);
    expect(apps.codex.executable).toBe(codexCliExe);
    expect(apps.chatgpt.executable).not.toBe(apps.codex.executable);
    expect(apps.codex.executable!.toLowerCase()).toContain("\\resources\\codex.exe");
    expect(apps.codex.executable).not.toBe(join(pkgRoot, "app", "Codex.exe"));
    expect(apps.antigravity.executable).toBe(antiExe);
    expect(apps.workbuddy.executable).toBe(wbExe);
    expect(apps.workbuddy.executable).not.toBe(wbAiExe);
    expect(apps.zcode.executable).toBe(zcExe);
    expect(apps.dsh.dataDir).toBe(dshData);
    expect(apps.codex.dataDir).toBe(codexData);
    expect(apps.antigravity.dataDir).toBe(antiData);
    expect(apps.workbuddy.dataDir).toBe(wbData);
    expect(apps.chatgpt.dataDir).toBeNull();
    expect(apps.zcode.dataDir).toBe(join(zcodeRoot, ".zcode"));
    expect(apps.zcode.indexPath).toBe(newIndex);
    expect(apps.zcode.indexPath).not.toBe(oldIndex);
    expect(apps.zcode.databasePath).toBe(mainDb);
    expect(Object.keys(apps.dsh).sort()).toEqual(
      ["app", "dataDir", "detail", "executable", "installed", "version"].sort(),
    );
    expect(JSON.stringify(results)).not.toContain("fixture-must-not-leak");
  });

  it("discovers WorkBuddy 5.13.2 root launcher and versioned WorkBuddy-app.exe via registrations and a selected version directory", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const wbRoot = join(root, "apps", "WorkBuddy");
    const rootLauncher = makeExe(join(wbRoot, "WorkBuddy.exe"));
    const versionDir = join(wbRoot, "versions", "5.13.2");
    const versionedExe = makeExe(join(versionDir, "WorkBuddy-app.exe"));

    // 1) Both official names resolve from registered targets (shortcut and uninstall entries).
    const shortcut = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([{ source: "shortcut", name: "WorkBuddy", executable: versionedExe }]),
    }));
    expect(shortcut.workbuddy.installed).toBe(true);
    expect(shortcut.workbuddy.executable).toBe(versionedExe);
    expect(shortcut.workbuddy.version).toBeUndefined();
    expect(shortcut.workbuddy.detail).toContain("已在系统当前登记中找到程序");
    expect(shortcut.workbuddy.detail).toContain("仅确认元数据，不代表已验证可发送或会话控制能力");
    expect(Object.keys(shortcut.workbuddy).sort()).toEqual(
      ["app", "dataDir", "detail", "executable", "installed"].sort(),
    );

    const uninstall = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([
        { source: "uninstall", name: "WorkBuddy 5.13.2", executable: versionedExe, version: "5.13.2" },
      ]),
    }));
    expect(uninstall.workbuddy.installed).toBe(true);
    expect(uninstall.workbuddy.executable).toBe(versionedExe);
    expect(uninstall.workbuddy.version).toBe("5.13.2");

    const registeredLauncher = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([{ source: "shortcut", name: "WorkBuddy", executable: rootLauncher }]),
    }));
    expect(registeredLauncher.workbuddy.installed).toBe(true);
    expect(registeredLauncher.workbuddy.executable).toBe(rootLauncher);

    // 2) Selecting the version directory (holding only WorkBuddy-app.exe) discovers the
    //    actual program; selecting the install root still prefers the root launcher.
    const selectedVersion = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: { workbuddy: { installDir: versionDir } },
      system: snapshotOf([]),
    }));
    expect(selectedVersion.workbuddy.installed).toBe(true);
    expect(selectedVersion.workbuddy.executable).toBe(versionedExe);
    expect(selectedVersion.workbuddy.version).toBeUndefined();
    expect(selectedVersion.workbuddy.detail).toContain("已按校正目录确认程序");
    expect(selectedVersion.workbuddy.detail).toContain("仅确认元数据，不代表已验证可发送或会话控制能力");
    expect(Object.keys(selectedVersion.workbuddy).sort()).toEqual(
      ["app", "dataDir", "detail", "executable", "installed"].sort(),
    );

    const selectedRoot = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: { workbuddy: { installDir: wbRoot } },
      system: snapshotOf([]),
    }));
    expect(selectedRoot.workbuddy.installed).toBe(true);
    expect(selectedRoot.workbuddy.executable).toBe(rootLauncher);

    // 3) When both names exist in one selected directory the choice is deterministic
    //    and stable across repeated discovery: the root launcher wins.
    const bothDir = join(root, "apps", "WorkBuddy-both");
    const bothLauncher = makeExe(join(bothDir, "WorkBuddy.exe"));
    makeExe(join(bothDir, "WorkBuddy-app.exe"));
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const both = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        selections: { workbuddy: { installDir: bothDir } },
        system: snapshotOf([]),
      }));
      expect(both.workbuddy.installed).toBe(true);
      expect(both.workbuddy.executable).toBe(bothLauncher);
    }

    // 4) A registration snapshot listing both official targets resolves deterministically.
    const bothRegistered = [
      { source: "shortcut" as const, name: "WorkBuddy", executable: rootLauncher },
      { source: "uninstall" as const, name: "WorkBuddy 5.13.2", executable: versionedExe, version: "5.13.2" },
    ];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const picked = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        system: snapshotOf(bothRegistered),
      }));
      expect(picked.workbuddy.installed).toBe(true);
      expect(picked.workbuddy.executable).toBe(rootLauncher);
    }
  });

  it("keeps WorkBuddy AI, WorkBuddy Skin Manager, wrong names/case/paths and missing files from impersonating WorkBuddy", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const versionDir = join(root, "apps", "WorkBuddy", "versions", "5.13.2");
    const versionedExe = makeExe(join(versionDir, "WorkBuddy-app.exe"));

    // 1) Similar products never resolve from a registration, even when its executable
    //    field points at a real official WorkBuddy binary.
    for (const reg of [
      { source: "shortcut" as const, name: "WorkBuddy AI", executable: versionedExe, version: "5.12.5" },
      { source: "uninstall" as const, name: "WorkBuddy AI", executable: versionedExe },
      { source: "shortcut" as const, name: "WorkBuddy Skin Manager", executable: versionedExe },
      { source: "uninstall" as const, name: "WorkBuddy Skin Manager", executable: versionedExe },
    ]) {
      const apps = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        system: snapshotOf([reg]),
      }));
      expect(apps.workbuddy.installed, reg.name).toBe(false);
      expect(apps.workbuddy.executable, reg.name).toBeNull();
      expect(apps.workbuddy.detail, reg.name).toContain("未找到程序");
    }

    // 2) Wrong file names and wrong case variants cannot masquerade as WorkBuddy,
    //    neither as a registered target nor as the only program in a selected directory.
    const decoyNames = [
      "WorkBuddy-App.exe",
      "workbuddy-app.exe",
      "WORKBUDDY-APP.EXE",
      "WorkBuddyAI.exe",
      "WorkBuddy-app2.exe",
      "WorkBuddy-app-tool.exe",
      "WorkBuddy_app.exe",
      "WorkBuddy-app.exe.exe",
      "WorkBuddy-app.exe.bak",
      "WorkBuddy-appx.exe",
      "MyWorkBuddy-app.exe",
      "WorkBuddy-app",
    ];
    for (const [index, name] of decoyNames.entries()) {
      const decoyDir = join(root, "apps", "wb-decoys", String(index));
      const decoy = makeExe(join(decoyDir, name));
      const registered = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        system: snapshotOf([{ source: "shortcut", name: "WorkBuddy", executable: decoy }]),
      }));
      expect(registered.workbuddy.installed, name).toBe(false);
      expect(registered.workbuddy.executable, name).toBeNull();

      const selected = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        selections: { workbuddy: { installDir: decoyDir } },
        system: snapshotOf([]),
      }));
      expect(selected.workbuddy.installed, name).toBe(false);
      expect(selected.workbuddy.executable, name).toBeNull();
      expect(selected.workbuddy.detail, name).toContain("WorkBuddy.exe");
      expect(selected.workbuddy.detail, name).toContain("WorkBuddy-app.exe");
    }

    // 3) Relative paths, traversal, directories named like the program and missing
    //    files cannot impersonate an installed WorkBuddy.
    const directoryNamedExe = join(root, "apps", "wb-dir-as-exe");
    mkdirSync(join(directoryNamedExe, "WorkBuddy-app.exe"), { recursive: true });
    const emptyVersionDir = join(root, "apps", "WorkBuddy-missing", "versions", "5.13.2");
    mkdirSync(emptyVersionDir, { recursive: true });
    const badTargets: Array<{ executable: string; label: string }> = [
      { executable: "versions\\5.13.2\\WorkBuddy-app.exe", label: "relative path" },
      { executable: "C:\\apps\\WorkBuddy\\..\\WorkBuddy-app.exe", label: "traversal path" },
      { executable: join(root, "apps", "WorkBuddy", "..", "WorkBuddy-app.exe"), label: "normalized traversal" },
      { executable: join(emptyVersionDir, "WorkBuddy-app.exe"), label: "missing file" },
      { executable: join(directoryNamedExe, "WorkBuddy-app.exe"), label: "directory named like exe" },
    ];
    for (const { executable, label } of badTargets) {
      const apps = byApp(await discoverAgentLinks({
        platform: "win32",
        env,
        homeDir: home,
        system: snapshotOf([{ source: "uninstall", name: "WorkBuddy 5.13.2", executable, version: "5.13.2" }]),
      }));
      expect(apps.workbuddy.installed, label).toBe(false);
      expect(apps.workbuddy.executable, label).toBeNull();
      expect(apps.workbuddy.detail, label).toContain("未找到程序");
    }

    const missingIncomplete = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf(
        [{ source: "uninstall", name: "WorkBuddy 5.13.2", executable: join(emptyVersionDir, "WorkBuddy-app.exe") }],
        false,
      ),
    }));
    expect(missingIncomplete.workbuddy.installed).toBeNull();
    expect(missingIncomplete.workbuddy.executable).toBeNull();
    expect(missingIncomplete.workbuddy.detail).toContain("读取不完整");

    const directoryOnlySelection = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: { workbuddy: { installDir: directoryNamedExe } },
      system: snapshotOf([]),
    }));
    expect(directoryOnlySelection.workbuddy.installed).toBe(false);
    expect(directoryOnlySelection.workbuddy.executable).toBeNull();

    const emptyVersionSelection = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: { workbuddy: { installDir: emptyVersionDir } },
      system: snapshotOf([]),
    }));
    expect(emptyVersionSelection.workbuddy.installed).toBe(false);
    expect(emptyVersionSelection.workbuddy.executable).toBeNull();
    expect(emptyVersionSelection.workbuddy.detail).toContain("校正目录中未找到 WorkBuddy.exe 或 WorkBuddy-app.exe");
  });

  it("keeps installation status honest when system registration is unavailable or incomplete; data paths remain separate", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const codexData = join(home, ".codex");
    mkdirSync(codexData, { recursive: true });
    const unavailable = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: { status: "unavailable", registrations: [], complete: false },
    });
    for (const entry of unavailable) {
      expect(entry.installed).toBeNull();
      expect(entry.executable).toBeNull();
    }
    expect(byApp(unavailable).codex.dataDir).toBe(codexData);
    expect(byApp(unavailable).dsh.detail).toContain("暂不可读");

    const incomplete = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([], false),
    });
    expect(byApp(incomplete).workbuddy.installed).toBeNull();
    expect(byApp(incomplete).workbuddy.detail).toContain("读取不完整");

    const absent = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([]),
    });
    expect(byApp(absent).workbuddy.installed).toBe(false);
    expect(byApp(absent).workbuddy.detail).toContain("未找到程序");
  });

  it("supports user-corrected directories without shell interpolation and rejects scripts/credential paths", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const oddDir = join(root, "odd & %PATH% $(calc) dir");
    const oddExe = makeExe(join(oddDir, "ZCode.exe"));
    const wbCustom = join(root, "custom workbuddy");
    const wbExe = makeExe(join(wbCustom, "WorkBuddy.exe"));
    makeExe(join(wbCustom, "WorkBuddyAI.exe")); // decoy beside the real one
    const customRoot = join(root, "moved-zcode");
    const customHome = join(customRoot, ".zcode");
    const customIndex = createTasksIndex(
      join(customHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "CUSTOM-INDEX",
      "C:\\custom",
    );
    const defaultHome = join(home, ".zcode");
    const oldIndex = createTasksIndex(
      join(defaultHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD-INDEX",
      "C:\\old",
    );
    const defaultMain = createMainDb(join(defaultHome, "cli", "db", "db.sqlite"));
    writeFixture(join(defaultHome, "v2", "setting.json"), JSON.stringify({ dataBaseDir: join(root, "elsewhere") }));
    const spyArgs: unknown[][] = [];
    const results = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: {
        zcode: { installDir: oddDir, dataDir: customRoot },
        workbuddy: { installDir: wbCustom },
      },
      system: (...args: unknown[]) => {
        spyArgs.push(args);
        return snapshotOf([
          { source: "shortcut", name: "ZCode", executable: makeExe(join(root, "stale", "ZCode.exe")) },
          { source: "shortcut", name: "WorkBuddy", executable: wbExe },
        ]);
      },
    });
    const apps = byApp(results);
    expect(spyArgs).toEqual([[]]);
    expect(apps.zcode.installed).toBe(true);
    expect(apps.zcode.executable).toBe(oddExe);
    expect(apps.workbuddy.executable).toBe(wbExe);
    expect(apps.workbuddy.executable).not.toContain("WorkBuddyAI");
    expect(apps.zcode.dataDir).toBe(customHome);
    expect(apps.zcode.indexPath).toBe(customIndex);
    expect(apps.zcode.indexPath).not.toBe(oldIndex);
    expect(apps.zcode.databasePath).toBe(defaultMain);

    // A forged object may carry extra command/args/script fields; they are ignored and never executed.
    const forged = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: {
        workbuddy: { command: "powershell.exe", args: ["-EncodedCommand", "AAAA"], installDir: wbCustom } as never,
        zcode: { installDir: "..\\escape", dataDir: "C:\\Users\\fixture\\.ssh" },
      },
      system: snapshotOf([]),
    });
    const forgedApps = byApp(forged);
    expect(forgedApps.workbuddy.executable).toBe(wbExe);
    expect(forgedApps.zcode.installed).toBeNull();
    expect(forgedApps.zcode.executable).toBeNull();
    expect(forgedApps.zcode.dataDir).toBeNull();
    expect(forgedApps.zcode.detail).toContain("校正的程序目录不可用");
    expect(forgedApps.zcode.detail).toContain("校正的数据目录不可用");
    expect(forgedApps.zcode.detail).toContain("不接受凭据目录");
    expect(JSON.stringify(forged)).not.toContain("powershell");

    const scriptFile = writeFixture(join(root, "script.ps1"), "Write-Output 'never'");
    const scriptResult = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      selections: { dsh: { installDir: scriptFile, dataDir: join(root, "no-such-dir") } },
      system: snapshotOf([]),
    });
    expect(byApp(scriptResult).dsh.installed).toBeNull();
    expect(byApp(scriptResult).dsh.executable).toBeNull();
    expect(byApp(scriptResult).dsh.dataDir).toBeNull();
    expect(byApp(scriptResult).dsh.detail).toContain("校正的程序目录不可用");
  });

  it("reports unreadable directories and settings as unavailable without throwing", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const deniedDir = join(root, "denied-install");
    makeExe(join(deniedDir, "DeepSeek Harness.exe"));
    const codexData = join(home, ".codex");
    mkdirSync(codexData, { recursive: true });
    const zcodeHome = join(home, ".zcode");
    const mainDb = createMainDb(join(zcodeHome, "cli", "db", "db.sqlite"));
    const oldIndex = createTasksIndex(
      join(zcodeHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD",
      "C:\\old",
    );
    const settingPath = join(zcodeHome, "v2", "setting.json");
    writeFixture(settingPath, JSON.stringify({ dataBaseDir: join(root, "moved") }));
    const deniedFs = makeFs({
      accessSync(path, mode) {
        if (path.toLowerCase() === deniedDir.toLowerCase() || path.toLowerCase() === codexData.toLowerCase()) {
          const error = new Error("fixture permission denied") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        fsAccessSync(path, mode);
      },
      readTextFile(path, maxBytes) {
        if (path.toLowerCase() === settingPath.toLowerCase()) {
          const error = new Error("fixture settings unreadable") as NodeJS.ErrnoException;
          error.code = "EACCES";
          throw error;
        }
        const st = fsStatSync(path);
        if (!st.isFile() || st.size > maxBytes) return null;
        return readFileSync(path, "utf8");
      },
    });
    const results = await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      fs: deniedFs,
      selections: { dsh: { installDir: deniedDir } },
      system: snapshotOf([]),
    });
    const apps = byApp(results);
    expect(apps.dsh.installed).toBeNull();
    expect(apps.dsh.detail).toContain("无读取权限");
    expect(apps.codex.dataDir).toBeNull();
    expect(apps.zcode.dataDir).toBe(zcodeHome);
    expect(apps.zcode.indexPath).toBeUndefined();
    expect(apps.zcode.indexPath).not.toBe(oldIndex);
    expect(apps.zcode.databasePath).toBe(mainDb);
    expect(apps.zcode.detail).toContain("配置无法读取，未配对索引");
  });

  it("detects version/executable changes from metadata rather than constants, and keeps invalid/duplicate registrations honest", async () => {
    const root = tempDir();
    const home = join(root, "home");
    const env = baseEnv(home);
    const zcExe = makeExe(join(root, "z1", "ZCode.exe"));
    const missingExe = join(root, "missing", "ZCode.exe");
    const snapshot = (version: string) =>
      snapshotOf([
        { source: "uninstall", name: "ZCode 1.0", executable: zcExe, version },
        { source: "shortcut", name: "ZCode", executable: missingExe },
        { source: "shortcut", name: "ZCode", executable: zcExe, version },
      ]);
    const first = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshot("4.2.1.11467"),
    }));
    const second = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshot("9.9.9"),
    }));
    expect(first.zcode.installed).toBe(true);
    expect(first.zcode.executable).toBe(zcExe);
    expect(first.zcode.version).toBe("4.2.1.11467");
    expect(second.zcode.version).toBe("9.9.9");
    expect(first.zcode.version).not.toBe(second.zcode.version);

    const pkgRoot = join(root, "pkg");
    makeExe(join(pkgRoot, "app", "ChatGPT.exe"));
    makeExe(join(pkgRoot, "app", "Codex.exe")); // top-level launcher only, not resources/codex.exe
    const packageResult = byApp(await discoverAgentLinks({
      platform: "win32",
      env,
      homeDir: home,
      system: snapshotOf([{
        source: "package",
        name: "OpenAI.Codex",
        packageName: "OpenAI.Codex",
        installLocation: pkgRoot,
        version: "26.1218.6710.0",
      }]),
    }));
    expect(packageResult.chatgpt.installed).toBe(true);
    expect(packageResult.chatgpt.executable).toBe(join(pkgRoot, "app", "ChatGPT.exe"));
    expect(packageResult.codex.installed).toBe(false);
    expect(packageResult.codex.executable).toBeNull();

    const nonWindows = await discoverAgentLinks({
      platform: "linux",
      env: { HOME: home },
      homeDir: home,
    });
    expect(nonWindows.every((entry) => entry.installed === null && entry.executable === null)).toBe(true);
  });

  it("parses local shortcut targets and rejects malformed shortcut bytes", () => {
    const root = tempDir();
    const fakeLnk = writeFixture(join(root, "broken.lnk"), "not a shortcut");
    expect(parseWindowsShortcutTarget(readFileSync(fakeLnk))).toBeNull();
    const header = Buffer.alloc(76);
    header.writeUInt32LE(0x4c, 0);
    header.writeUInt32LE(0x02, 20); // HasLinkInfo only
    const pathBytes = Buffer.from("C:\\Apps\\ZCode.exe\0", "latin1");
    const linkInfo = Buffer.alloc(28 + pathBytes.length);
    linkInfo.writeUInt32LE(linkInfo.length, 0);
    linkInfo.writeUInt32LE(28, 4);
    linkInfo.writeUInt32LE(1, 8);
    linkInfo.writeUInt32LE(28, 16); // LocalBasePathOffset
    linkInfo.set(pathBytes, 28);
    expect(parseWindowsShortcutTarget(Buffer.concat([header, linkInfo]))).toBe("C:\\Apps\\ZCode.exe");
  });
});

describe("ZCode adapter: dataBaseDir pairing and legacy-index isolation", () => {
  it("pairs the default main database with the migrated dataBaseDir index, ignoring the old default index", async () => {
    const root = tempDir();
    const home = join(root, "home");
    setZCodeEnv(home);
    const defaultHome = join(home, ".zcode");
    const mainDb = createMainDb(join(defaultHome, "cli", "db", "db.sqlite"));
    const oldIndex = createTasksIndex(
      join(defaultHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD-INDEX-TITLE",
      "C:\\old-workspace",
    );
    const movedRoot = join(root, "moved data root");
    const newIndex = createTasksIndex(
      join(movedRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "NEW-INDEX-TITLE",
      "C:\\new-workspace",
    );
    writeFixture(
      join(defaultHome, "v2", "setting.json"),
      JSON.stringify({ dataBaseDir: movedRoot, credentials: "fixture-must-not-leak" }),
    );
    const adapter = new ZCodeAdapter();
    const paths = adapter.detectPaths();
    expect(paths).toEqual([mainDb, newIndex]);
    expect(paths).not.toContain(oldIndex);
    const { result, batches } = await scanZCode(adapter);
    expect(result.warnings).toEqual([]);
    expect(result.filesScanned).toBe(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.session.title).toBe("NEW-INDEX-TITLE");
    expect(batches[0]!.session.cwd).toBe("C:\\new-workspace");
    expect(batches[0]!.source.path).toBe(mainDb);
    expect(batches[0]!.segments[0].text).toBe("synthetic user message; no real content");
    expect(JSON.stringify(result)).not.toContain("fixture-must-not-leak");
  });

  it("uses dataBaseDir before ZCODE_DATA_BASE_DIR, falls back only when the pointer is missing, and never falls back to the old index", async () => {
    const root = tempDir();
    const home = join(root, "home");
    setZCodeEnv(home);
    const defaultHome = join(home, ".zcode");
    const mainDb = createMainDb(join(defaultHome, "cli", "db", "db.sqlite"));
    createTasksIndex(
      join(defaultHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD",
      "C:\\old",
    );
    const pointerRoot = join(root, "pointer-root");
    const pointerIndex = createTasksIndex(
      join(pointerRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "POINTER",
      "C:\\pointer",
    );
    const envRoot = join(root, "env-root");
    const envIndex = createTasksIndex(
      join(envRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "ENV",
      "C:\\env",
    );
    process.env.ZCODE_DATA_BASE_DIR = envRoot;
    writeFixture(join(defaultHome, "v2", "setting.json"), JSON.stringify({ dataBaseDir: pointerRoot }));
    const adapter = new ZCodeAdapter();
    expect(adapter.detectPaths()).toEqual([mainDb, pointerIndex]);

    writeFixture(join(defaultHome, "v2", "setting.json"), JSON.stringify({ unrelated: true }));
    expect(adapter.detectPaths()).toEqual([mainDb, envIndex]);

    // A valid but missing target root must not silently reuse the legacy default index.
    writeFixture(
      join(defaultHome, "v2", "setting.json"),
      JSON.stringify({ dataBaseDir: join(root, "missing-root") }),
    );
    expect(adapter.detectPaths()).toEqual([mainDb]);

    // Malformed/forged pointers are invalid and also do not pair the legacy index.
    for (const raw of ["{ not json", JSON.stringify({ dataBaseDir: "..\\escape" }), JSON.stringify({ dataBaseDir: 42 })]) {
      writeFixture(join(defaultHome, "v2", "setting.json"), raw);
      expect(adapter.detectPaths()).toEqual([mainDb]);
    }

    // Only top-level dataBaseDir is authoritative; nested lookalikes and extra fields are ignored.
    writeFixture(
      join(defaultHome, "v2", "setting.json"),
      JSON.stringify({ nested: { dataBaseDir: envRoot }, dataBaseDir: pointerRoot }),
    );
    expect(adapter.detectPaths()).toEqual([mainDb, pointerIndex]);
  });

  it("picks the active/new index regardless of customPaths order, and keeps explicit zcodeHome isolated", () => {
    const root = tempDir();
    const home = join(root, "home");
    setZCodeEnv(home);
    const defaultHome = join(home, ".zcode");
    const mainDb = createMainDb(join(defaultHome, "cli", "db", "db.sqlite"));
    const oldIndex = createTasksIndex(
      join(defaultHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "OLD",
      "C:\\old",
    );
    const movedRoot = join(root, "moved");
    const newIndex = createTasksIndex(
      join(movedRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "NEW",
      "C:\\new",
    );
    writeFixture(join(defaultHome, "v2", "setting.json"), JSON.stringify({ dataBaseDir: movedRoot }));
    const adapter = new ZCodeAdapter();
    expect(adapter.detectPaths({ customPaths: { zcode: [defaultHome, movedRoot] } })).toEqual([mainDb, newIndex]);
    expect(adapter.detectPaths({ customPaths: { zcode: [movedRoot, defaultHome] } })).toEqual([mainDb, newIndex]);
    expect(adapter.detectPaths({ customPaths: { zcode: [oldIndex, newIndex, mainDb] } })).toEqual([mainDb, newIndex]);

    const isolatedHome = join(root, "isolated", ".zcode");
    const isolatedMain = createMainDb(join(isolatedHome, "cli", "db", "db.sqlite"), { title: "ISOLATED" });
    const isolatedIndex = createTasksIndex(
      join(isolatedHome, "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "ISOLATED-TASK",
      "C:\\isolated",
    );
    expect(adapter.detectPaths({ zcodeHome: isolatedHome })).toEqual([isolatedMain, isolatedIndex]);
    expect(adapter.detectPaths({ zcodeHome: join(root, "isolated") })).toEqual([isolatedMain, isolatedIndex]);
  });

  it("handles missing main DB, corrupted DB/index and deleted task rows without throwing", async () => {
    const root = tempDir();
    const home = join(root, "home");
    setZCodeEnv(home);
    const defaultHome = join(home, ".zcode");
    const movedRoot = join(root, "moved");
    writeFixture(join(defaultHome, "v2", "setting.json"), JSON.stringify({ dataBaseDir: movedRoot }));
    const newIndex = createTasksIndex(
      join(movedRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "NEW",
      "C:\\new",
    );
    const adapter = new ZCodeAdapter();
    // Missing main DB: only the index exists, detection stays honest and scanning is empty.
    expect(adapter.detectPaths()).toEqual([newIndex]);
    const missingScan = await scanZCode(adapter);
    expect(missingScan.result.filesScanned).toBe(0);
    expect(missingScan.result.warnings).toEqual([]);

    // Corrupted main DB: detectPaths reports the file, scanning returns a warning/empty instead of throwing.
    const mainDb = writeFixture(join(defaultHome, "cli", "db", "db.sqlite"), "not a sqlite database");
    expect(adapter.detectPaths()).toEqual([mainDb, newIndex]);
    const corruptScan = await scanZCode(adapter);
    expect(corruptScan.result.filesScanned).toBe(0);
    expect(corruptScan.result.warnings.length).toBeGreaterThan(0);

    // Deleted task rows must not enrich titles; main DB title is authoritative.
    const main2 = createMainDb(join(defaultHome, "cli", "db", "db.sqlite"), { title: "MAIN-TITLE" });
    rmSync(newIndex, { force: true });
    const deletedIndex = createTasksIndex(
      join(movedRoot, ".zcode", "v2", "tasks-index.sqlite"),
      "synthetic-session-1",
      "DELETED-TITLE",
      "C:\\deleted",
      1,
    );
    expect(adapter.detectPaths()).toEqual([main2, deletedIndex]);
    const deletedScan = await scanZCode(adapter);
    expect(deletedScan.batches).toHaveLength(1);
    expect(deletedScan.batches[0]!.session.title).toBe("MAIN-TITLE");
    expect(deletedScan.batches[0]!.session.cwd).toBeNull();
  });
});
