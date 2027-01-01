// @vitest-environment node
/**
 * Offline regression for the packaged Codex entry lookup.
 *
 * Every OS read is synthetic: `node:child_process` is mocked so neither reg.exe
 * nor the real Codex binary can run, and package roots are temporary directories.
 */
import { mkdirSync, mkdtempSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());
const spawnSyncMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
  spawnSync: spawnSyncMock,
}));

import {
  CodexLinkError,
  createCodexLinkDriver,
  discoverCodexInstallation,
  sameCodexPath,
} from "../src/host/adapters/agent-link-codex.ts";

type FakeSpawnResult = {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string;
  stderr?: string;
  error?: { code?: string; message?: string };
};

type QueryCall = {
  kind: "registry-root" | "registry-package" | "version";
  command: string;
  args: string[];
  timeout: number | undefined;
};

const PACKAGES_OUTPUT_ROOT =
  "HKEY_CURRENT_USER\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
const PACKAGE_NAME = "OpenAI.Codex_1.2.3.0_x64__discoveryfixture";
const PACKAGE_OUTPUT_KEY = `${PACKAGES_OUTPUT_ROOT}\\${PACKAGE_NAME}`;

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnSyncMock.mockReset();
  spawnMock.mockReset();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function workspace(): string {
  return tempDir("sf-codex-discovery-ws-");
}

function scopeFor(workspaceDir: string) {
  return { app: "codex" as const, deviceId: "local", profileId: "cxp_discovery_fixture", workspace: workspaceDir };
}

function makePackageRoot(baseName = "pkg"): { base: string; root: string; executable: string } {
  const base = tempDir("sf-codex-discovery-");
  const root = join(base, baseName);
  mkdirSync(join(root, "app", "resources"), { recursive: true });
  const executable = join(root, "app", "resources", "codex.exe");
  writeFileSync(executable, "synthetic codex placeholder (spawnSync is mocked)", "utf8");
  return { base, root, executable };
}

function regRootOk(): FakeSpawnResult {
  return {
    status: 0,
    signal: null,
    stdout: `${PACKAGES_OUTPUT_ROOT}\r\n${PACKAGE_OUTPUT_KEY}\r\n`,
    stderr: "",
  };
}

function regPackageOk(root: string): FakeSpawnResult {
  return {
    status: 0,
    signal: null,
    stdout: `${PACKAGE_OUTPUT_KEY}\r\n    PackageRootFolder    REG_SZ    ${root}\r\n`,
    stderr: "",
  };
}

function versionOk(version = "1.2.3"): FakeSpawnResult {
  return { status: 0, signal: null, stdout: `codex-cli ${version}\n`, stderr: "" };
}

function timedOut(): FakeSpawnResult {
  return {
    status: null,
    signal: "SIGTERM",
    stdout: "",
    stderr: "",
    error: { code: "ETIMEDOUT", message: "spawnSync ... ETIMEDOUT" },
  };
}

function spawnError(code: string): FakeSpawnResult {
  return {
    status: null,
    signal: null,
    stdout: "",
    stderr: "",
    error: { code, message: `spawnSync ... ${code}` },
  };
}

function registryAbsent(): FakeSpawnResult {
  return {
    status: 1,
    signal: null,
    stdout: "",
    stderr: "ERROR: The system was unable to find the specified registry key or value.",
  };
}

function registryAccessDenied(): FakeSpawnResult {
  return { status: 1, signal: null, stdout: "", stderr: "ERROR: Access is denied." };
}

/**
 * Route every spawnSync call to an explicit per-stage queue. A call outside the
 * script is recorded and rejected so an over-retry cannot silently pass.
 */
function installDiscoveryScript(script: {
  root: FakeSpawnResult[];
  packageRoot?: FakeSpawnResult[];
  version?: FakeSpawnResult[];
}): QueryCall[] {
  const recorded: QueryCall[] = [];
  const rootQueue = [...script.root];
  const packageQueue = script.packageRoot ? [...script.packageRoot] : null;
  const versionQueue = script.version ? [...script.version] : null;
  const take = (queue: FakeSpawnResult[] | null, kind: QueryCall["kind"]): FakeSpawnResult => {
    if (queue === null) throw new Error(`unexpected ${kind} query (no queue installed)`);
    const next = queue.shift();
    if (next === undefined) throw new Error(`unexpected extra ${kind} query attempt`);
    return next;
  };
  spawnSyncMock.mockImplementation((command: string, args: string[], options?: { timeout?: number }) => {
    if (/\\reg\.exe$/i.test(command)) {
      if (args.includes("/f")) {
        recorded.push({ kind: "registry-root", command, args: [...args], timeout: options?.timeout });
        return take(rootQueue, "registry-root");
      }
      if (args.includes("/v")) {
        recorded.push({ kind: "registry-package", command, args: [...args], timeout: options?.timeout });
        return take(packageQueue, "registry-package");
      }
    }
    recorded.push({ kind: "version", command, args: [...args], timeout: options?.timeout });
    return take(versionQueue, "version");
  });
  return recorded;
}

function codexErrorFrom(run: () => unknown): CodexLinkError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(CodexLinkError);
    return error as CodexLinkError;
  }
  throw new Error("expected createCodexLinkDriver to throw");
}

const describeWindows = process.platform === "win32" ? describe : describe.skip;

describeWindows("Codex 官方入口发现 · 离线合成（mock child_process + 临时目录）", () => {
  it("正常路径：生产流程按 注册表→包根→版本 三步返回官方路径与版本", () => {
    const pkg = makePackageRoot();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [versionOk("0.5.0")],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.app).toBe("codex");
    expect(discovery.installed).toBe(true);
    expect(discovery.version).toBe("0.5.0");
    expect(discovery.executable).toBeTruthy();
    expect(sameCodexPath(discovery.executable!, pkg.executable)).toBe(true);
    expect(discovery.stage).toBe("complete");
    expect(discovery.failure).toBeUndefined();
    expect(discovery.detail).toContain("侧栏未验证");
    expect(discovery.diagnostics.map((item) => [item.stage, item.outcome, item.attempts])).toEqual([
      ["registry-query", "ok", 1],
      ["package-root-query", "ok", 1],
      ["version-check", "ok", 1],
    ]);
    expect(recorded.map((call) => call.kind)).toEqual(["registry-root", "registry-package", "version"]);
    expect(recorded[0]!.args).toContain("OpenAI.Codex_");
    expect(recorded[2]!.args).toEqual(["--version"]);
    expect(recorded[0]!.timeout).toBe(6_000);
    expect(recorded[2]!.timeout).toBe(4_000);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("注册表根查询首次超时后在总预算内重查并恢复，诊断标明尝试次数", () => {
    const pkg = makePackageRoot();
    const start = Date.now();
    const recorded = installDiscoveryScript({
      root: [timedOut(), regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [versionOk("0.5.1")],
    });

    const discovery = discoverCodexInstallation();

    expect(Date.now() - start).toBeLessThan(2_000);
    expect(discovery.installed).toBe(true);
    expect(discovery.version).toBe("0.5.1");
    expect(recorded.map((call) => call.kind)).toEqual([
      "registry-root",
      "registry-root",
      "registry-package",
      "version",
    ]);
    const rootDiagnostic = discovery.diagnostics.find((item) => item.stage === "registry-query");
    expect(rootDiagnostic).toMatchObject({ outcome: "ok", attempts: 2 });
    expect(rootDiagnostic?.detail).toContain("第 2 次尝试");
  });

  it("包根目录查询首次超时后恢复，仍保持官方注册来源与路径校验", () => {
    const pkg = makePackageRoot();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [timedOut(), regPackageOk(pkg.root)],
      version: [versionOk("0.5.2")],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(true);
    expect(discovery.version).toBe("0.5.2");
    expect(recorded.map((call) => call.kind)).toEqual([
      "registry-root",
      "registry-package",
      "registry-package",
      "version",
    ]);
    expect(discovery.diagnostics.find((item) => item.stage === "package-root-query")).toMatchObject({
      outcome: "ok",
      attempts: 2,
    });
  });

  it("版本核验首次超时后重查并恢复，两次都只查询 --version", () => {
    const pkg = makePackageRoot();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [timedOut(), versionOk("0.5.3")],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(true);
    expect(discovery.version).toBe("0.5.3");
    expect(recorded.map((call) => call.kind)).toEqual(["registry-root", "registry-package", "version", "version"]);
    expect(recorded.filter((call) => call.kind === "version").every((call) => call.args.join(" ") === "--version")).toBe(true);
    expect(discovery.diagnostics.find((item) => item.stage === "version-check")).toMatchObject({
      outcome: "ok",
      attempts: 2,
    });
  });

  it("版本查询首次暂时无法启动（EAGAIN）后重查并恢复", () => {
    const pkg = makePackageRoot();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [spawnError("EAGAIN"), versionOk("0.5.4")],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(true);
    expect(discovery.version).toBe("0.5.4");
    expect(recorded.filter((call) => call.kind === "version")).toHaveLength(2);
  });

  it("注册表持续超时：installed=null 而非无安装；创建抛 timeout/definite=false 且最多 3 次", () => {
    const ws = workspace();
    const start = Date.now();
    const discoveryCalls = installDiscoveryScript({ root: [timedOut(), timedOut(), timedOut()] });

    const discovery = discoverCodexInstallation();

    expect(Date.now() - start).toBeLessThan(2_000);
    expect(discovery.installed).toBeNull();
    expect(discovery.executable).toBeNull();
    expect(discovery.stage).toBe("registry-query");
    expect(discovery.failure).toMatchObject({ stage: "registry-query", kind: "timeout", transient: true });
    expect(discovery.detail).toContain("官方包注册表查询");
    expect(discovery.detail).toContain("超时");
    expect(discovery.detail).not.toContain("不支持");
    expect(discoveryCalls.map((call) => call.kind)).toEqual(["registry-root", "registry-root", "registry-root"]);
    expect(discovery.diagnostics.at(-1)).toMatchObject({
      stage: "registry-query",
      outcome: "transient",
      attempts: 3,
    });
    expect(spawnMock).not.toHaveBeenCalled();

    const creationCalls = installDiscoveryScript({ root: [timedOut(), timedOut(), timedOut()] });
    const error = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(error.code).toBe("timeout");
    expect(error.definite).toBe(false);
    expect(error.message).toContain("官方包注册表查询");
    expect(error.message).toContain("超时");
    expect(creationCalls).toHaveLength(3);
  });

  it("版本核验持续超时：阶段=version-check、installed=null，不误判 unsupported", () => {
    const pkg = makePackageRoot();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [timedOut(), timedOut(), timedOut()],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBeNull();
    expect(discovery.executable).toBeNull();
    expect(discovery.stage).toBe("version-check");
    expect(discovery.failure).toMatchObject({ stage: "version-check", kind: "timeout", transient: true });
    expect(discovery.detail).toContain("版本核验");
    expect(discovery.detail).not.toContain("不支持");
    expect(recorded.map((call) => call.kind)).toEqual([
      "registry-root",
      "registry-package",
      "version",
      "version",
      "version",
    ]);
    expect(discovery.diagnostics.at(-1)).toMatchObject({
      stage: "version-check",
      outcome: "transient",
      attempts: 3,
    });
  });

  it("版本查询持续暂时无法启动（EAGAIN）：创建抛 unknown/definite=false 且阶段明确", () => {
    const pkg = makePackageRoot();
    const ws = workspace();
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [spawnError("EAGAIN"), spawnError("EAGAIN"), spawnError("EAGAIN")],
    });

    const error = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));

    expect(error.code).toBe("unknown");
    expect(error.definite).toBe(false);
    expect(error.message).toContain("版本核验");
    expect(error.message).toContain("EAGAIN");
    expect(recorded.filter((call) => call.kind === "version")).toHaveLength(3);
  });

  it("注册表拒绝访问：归为 unavailable、不重试、不判定无安装，创建报 unknown/definite=false", () => {
    const ws = workspace();
    const discoveryCalls = installDiscoveryScript({ root: [registryAccessDenied()] });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBeNull();
    expect(discovery.stage).toBe("registry-query");
    expect(discovery.failure).toMatchObject({ stage: "registry-query", kind: "unavailable", transient: false });
    expect(discovery.detail).toContain("官方包注册表查询");
    expect(discovery.detail).not.toContain("不支持");
    expect(discoveryCalls).toHaveLength(1);
    expect(discovery.diagnostics).toEqual([
      expect.objectContaining({ stage: "registry-query", outcome: "unavailable", attempts: 1 }),
    ]);

    installDiscoveryScript({ root: [registryAccessDenied()] });
    const error = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(error.code).toBe("unknown");
    expect(error.definite).toBe(false);
    expect(error.message).toContain("官方包注册表查询");
  });

  it("确定无安装：单次查询即返回 installed=false；创建抛 unsupported/definite=true 且不重试", () => {
    const ws = workspace();
    const recorded = installDiscoveryScript({ root: [registryAbsent()] });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(false);
    expect(discovery.executable).toBeNull();
    expect(discovery.stage).toBe("registry-query");
    expect(discovery.failure).toBeUndefined();
    expect(discovery.detail).toContain("未在官方包注册/固定应用包路径中发现 Codex");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.kind).toBe("registry-root");
    expect(discovery.diagnostics).toEqual([
      expect.objectContaining({ stage: "registry-query", outcome: "absent", attempts: 1 }),
    ]);

    installDiscoveryScript({ root: [registryAbsent()] });
    const error = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(error.code).toBe("unsupported");
    expect(error.definite).toBe(true);
    expect(error.message).toContain("无法创建驱动");
  });

  it("清晰不受信路径：PATH 上的同名 codex.exe 永不查询、永不使用", () => {
    const fakeBin = tempDir("sf-codex-discovery-path-");
    writeFileSync(join(fakeBin, "codex.exe"), "synthetic PATH decoy (never executed)", "utf8");
    vi.stubEnv("PATH", `${fakeBin};${process.env.PATH ?? ""}`);
    const recorded = installDiscoveryScript({ root: [registryAbsent()] });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(false);
    expect(discovery.executable).toBeNull();
    expect(recorded.map((call) => call.kind)).toEqual(["registry-root"]);
    expect(recorded.some((call) => sameCodexPath(call.command, join(fakeBin, "codex.exe")))).toBe(false);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("清晰不受信路径：相对 PackageRootFolder 被拒绝且不发起版本查询", () => {
    const recorded = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk("relative\\codex-pkg")],
    });

    const discovery = discoverCodexInstallation();

    expect(discovery.installed).toBe(false);
    expect(discovery.stage).toBe("package-path");
    expect(discovery.detail).toContain("不是绝对路径");
    expect(recorded.map((call) => call.kind)).toEqual(["registry-root", "registry-package"]);
    expect(discovery.diagnostics.some((item) => item.stage === "package-path" && item.outcome === "rejected")).toBe(true);
  });

  it("清晰不受信路径：codex.exe 经目录联接逃出包根时被拒绝、不查询版本", () => {
    const base = tempDir("sf-codex-discovery-junction-");
    const root = join(base, "pkg");
    const outside = join(base, "outside");
    mkdirSync(join(root, "app"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "codex.exe"), "synthetic outside decoy (never executed)", "utf8");
    const junction = join(root, "app", "resources");
    symlinkSync(outside, junction, "junction");
    try {
      const recorded = installDiscoveryScript({
        root: [regRootOk()],
        packageRoot: [regPackageOk(root)],
      });

      const discovery = discoverCodexInstallation();

      expect(discovery.installed).toBe(false);
      expect(discovery.stage).toBe("package-path");
      expect(discovery.detail).toContain("位于包根目录之外");
      expect(recorded.map((call) => call.kind)).toEqual(["registry-root", "registry-package"]);
      expect(discovery.diagnostics.some((item) => item.detail.includes("包根目录之外"))).toBe(true);
    } finally {
      try {
        rmdirSync(junction);
      } catch {
        // The temporary base is removed recursively in afterEach.
      }
    }
  });

  it("版本信任判断保持：非零退出或非 codex-cli 输出立即拒绝、不重试、不降级", () => {
    const pkg = makePackageRoot();
    const ws = workspace();
    const exitCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [{ status: 1, signal: null, stdout: "", stderr: "boom" }],
    });

    const exitResult = discoverCodexInstallation();
    expect(exitResult.installed).toBe(false);
    expect(exitResult.stage).toBe("version-check");
    expect(exitResult.detail).toContain("退出码 1");
    expect(exitCalls.filter((call) => call.kind === "version")).toHaveLength(1);
    expect(exitResult.diagnostics.at(-1)).toMatchObject({
      stage: "version-check",
      outcome: "rejected",
      attempts: 1,
    });

    const outputCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [{ status: 0, signal: null, stdout: "not-codex 1.0\n", stderr: "" }],
    });

    const outputResult = discoverCodexInstallation();
    expect(outputResult.installed).toBe(false);
    expect(outputResult.stage).toBe("version-check");
    expect(outputResult.detail).toContain("不符合 codex-cli");
    expect(outputCalls.filter((call) => call.kind === "version")).toHaveLength(1);

    installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [{ status: 1, signal: null, stdout: "", stderr: "boom" }],
    });
    const error = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(error.code).toBe("unsupported");
    expect(error.definite).toBe(true);
    expect(error.message).toContain("版本核验");
  });

  it("两次创建间失败可恢复：第一次成功、第二次版本查询超时后重查成功，每次创建都重新核验", async () => {
    const pkg = makePackageRoot();
    const ws = workspace();
    const home = tempDir("sf-codex-discovery-home-");
    vi.stubEnv("CODEX_HOME", home);

    const firstCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [versionOk("1.0.0")],
    });
    const first = createCodexLinkDriver({ scope: scopeFor(ws) });
    expect(sameCodexPath(first.executable, pkg.executable)).toBe(true);
    expect(sameCodexPath(first.codexHome, home)).toBe(true);
    expect(firstCalls.map((call) => call.kind)).toEqual(["registry-root", "registry-package", "version"]);
    await first.close();

    const secondCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [timedOut(), versionOk("1.0.1")],
    });
    const second = createCodexLinkDriver({ scope: scopeFor(ws) });
    expect(sameCodexPath(second.executable, pkg.executable)).toBe(true);
    expect(secondCalls.map((call) => call.kind)).toEqual([
      "registry-root",
      "registry-package",
      "version",
      "version",
    ]);
    await second.close();
  });

  it("两次创建间持续暂时失败：第二次抛 timeout/definite=false，不沿用旧驱动；第三次仍重验并因坏版本 unsupported", async () => {
    const pkg = makePackageRoot();
    const ws = workspace();
    const home = tempDir("sf-codex-discovery-home-");
    vi.stubEnv("CODEX_HOME", home);

    installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [versionOk("1.0.0")],
    });
    const first = createCodexLinkDriver({ scope: scopeFor(ws) });
    expect(sameCodexPath(first.executable, pkg.executable)).toBe(true);
    await first.close();

    const secondCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [timedOut(), timedOut(), timedOut()],
    });
    const secondError = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(secondError.code).toBe("timeout");
    expect(secondError.definite).toBe(false);
    expect(secondError.message).toContain("版本核验");
    expect(secondCalls.filter((call) => call.kind === "version")).toHaveLength(3);

    const thirdCalls = installDiscoveryScript({
      root: [regRootOk()],
      packageRoot: [regPackageOk(pkg.root)],
      version: [{ status: 0, signal: null, stdout: "decoy 1.0\n", stderr: "" }],
    });
    const thirdError = codexErrorFrom(() => createCodexLinkDriver({ scope: scopeFor(ws) }));
    expect(thirdError.code).toBe("unsupported");
    expect(thirdError.definite).toBe(true);
    expect(thirdCalls.map((call) => call.kind)).toEqual(["registry-root", "registry-package", "version"]);
  });

  it("重试共享有界总预算：按剩余预算收紧单次超时上限，最多 3 次", () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    const recorded: QueryCall[] = [];
    spawnSyncMock.mockImplementation((command: string, args: string[], options?: { timeout?: number }) => {
      now += 5_000;
      recorded.push({ kind: "registry-root", command, args: [...args], timeout: options?.timeout });
      return timedOut();
    });
    try {
      const discovery = discoverCodexInstallation();
      expect(discovery.installed).toBeNull();
      expect(recorded).toHaveLength(3);
      expect(recorded[0]!.timeout).toBe(6_000);
      expect(recorded[1]!.timeout).toBe(6_000);
      expect(recorded[2]!.timeout).toBeLessThanOrEqual(2_000);
      expect(discovery.diagnostics.at(-1)).toMatchObject({
        stage: "registry-query",
        outcome: "transient",
        attempts: 3,
      });
    } finally {
      nowSpy.mockRestore();
    }
  });
});
