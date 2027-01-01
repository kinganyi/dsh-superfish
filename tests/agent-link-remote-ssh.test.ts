import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  RemoteBridgeCallError,
  SshTunnelCallError,
  buildRemoteRunnerScript,
  buildSshStdioArgs,
  buildSshTunnelArgs,
  createBridgeSessionForChild,
  createRemoteSshLinkDriver,
  removeLocalSshTempDir,
  startRemoteSshBridge,
  startSshLocalTunnel,
} from "../src/host/adapters/agent-link-remote-ssh";
import type { LinkCapabilities, LinkScope, LinkTarget } from "../src/shared/agent-link";
import { buildOpenSshEnv } from "../src/host/station-ssh";

const TARGET = { nodeId: "node-fake", host: "127.0.0.1", sshUser: "probe-user", port: 2222 };
const SCOPE: LinkScope = {
  app: "codex",
  deviceId: "dev-remote-9",
  profileId: "prof-remote",
  workspace: "D:/remote/ws",
};
const CAPS: LinkCapabilities = {
  tiers: { sidebar: "available", background: "available", task: "unsupported", connector: "unsupported" },
  create: true,
  resume: true,
  context: true,
  observe: true,
  models: ["model-1"],
};
const SESSION_TOKEN = "synthetic-session-token-001";
const TUNNEL_TOKEN = "synthetic-tunnel-token-002";
const WRONG_TOKEN = "synthetic-wrong-token-003";

let testRoot = "";
const caseDirs: string[] = [];
const trackedChildren = new Set<ChildProcess>();
const trackedHttpServers = new Set<HttpServer>();
const trackedNetServers = new Set<NetServer>();

function makeCaseDir(): string {
  const dir = mkdtempSync(join(testRoot, "case-"));
  caseDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolveWait) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      child.removeListener("exit", done);
      resolveWait();
    };
    child.once("exit", done);
    timer = setTimeout(() => {
      child.removeListener("exit", done);
      resolveWait();
    }, timeoutMs);
  });
}

/** Test-only cleanup that never follows symlinks or junctions. */
function removeTreeWithoutFollowingLinks(root: string): void {
  let stat;
  try {
    stat = lstatSync(root);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(root);
    } catch {
      try {
        rmdirSync(root);
      } catch {
        /* ignore */
      }
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(root)) removeTreeWithoutFollowingLinks(join(root, name));
    try {
      rmdirSync(root);
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    unlinkSync(root);
  } catch {
    /* ignore */
  }
}

beforeAll(() => {
  testRoot = mkdtempSync(join(tmpdir(), "sf-link-ssh-test-"));
});

afterEach(async () => {
  for (const child of trackedChildren) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
  }
  await Promise.all(Array.from(trackedChildren).map((child) => waitForChildExit(child, 1500)));
  trackedChildren.clear();
  for (const server of trackedHttpServers) {
    try {
      server.closeAllConnections();
      server.close();
    } catch {
      /* ignore */
    }
  }
  trackedHttpServers.clear();
  for (const server of trackedNetServers) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
  }
  trackedNetServers.clear();
  for (const dir of caseDirs.splice(0)) removeTreeWithoutFollowingLinks(dir);
});

afterAll(() => {
  removeTreeWithoutFollowingLinks(testRoot);
});

/* ------------------------------------------------------------------------------------------------
 * Local test factory module (ESM) used by the real runner process
 * ---------------------------------------------------------------------------------------------- */

function buildFactorySource(counterPath: string): string {
  const recordLines = [
    "      const record = {",
    "        text: input.text,",
    "        history: input.history,",
    "        notes: input.notes,",
    "        model: input.model === undefined ? null : input.model,",
    "        requestId: input.requestId,",
    "        nativeId: input.target.nativeId,",
    "        scopeApp: params.scope.app,",
    "        scopeDevice: params.scope.deviceId,",
    "        bridgeKey: params.bridgeKey === undefined ? null : params.bridgeKey,",
    "        paramKeys: Object.keys(params),",
    "        inputKeys: Object.keys(input)",
    "      };",
    `      appendFileSync(${JSON.stringify(counterPath)}, JSON.stringify(record) + String.fromCharCode(10), "utf8");`,
  ].join("\n");
  return [
    'import { appendFileSync } from "node:fs";',
    "",
    "export function createDriverHandler(config) {",
    '  const scope = { app: "codex", deviceId: "dev-remote-9", profileId: "prof-remote", workspace: "D:/remote/ws" };',
    '  const turns = [{ role: "assistant", text: "你好，世界", eventId: "evt-r1" }];',
    "  const sessions = new Map();",
    '  console.log("session-token-log=" + config.sessionToken);',
    "  function makeTarget(nativeId, title, override) {",
    "    return Object.assign({}, scope, { nativeId: nativeId, title: title }, override || {});",
    "  }",
    "  async function handle(method, params) {",
    '    if (method === "hang") return await new Promise(function () {});',
    '    if (method === "token.error") throw new Error("失败 " + config.sessionToken + " " + "x".repeat(600));',
    '    if (method === "driver.list") {',
    '      if (params.query === "__WRONG_DEVICE__") return { targets: [makeTarget("nat-wrong-device", "错设备", { deviceId: "dev-other-remote" })], complete: true };',
    '      if (params.query === "__BLANK_ITEM__") return { targets: [makeTarget("   ", "全空白")], complete: true };',
    '      if (params.query === "__MALFORMED_ITEM__") return { targets: [null], complete: true };',
    "      return {",
    "        targets: [",
    '          makeTarget("nat-1", "会话一", { deviceId: "dev-remote-9" }),',
    '          makeTarget("nat-x", "范围外", { workspace: "D:/remote/other" }),',
    '          makeTarget("nat-y", "应用外", { app: "dsh" }),',
    '          makeTarget("nat-z", "账号外", { profileId: "prof-other" })',
    "        ],",
    "        complete: true",
    "      };",
    "    }",
    '    if (method === "driver.inspect") {',
    '      if (params.nativeId === "forged") return { status: "ready", target: makeTarget("forged", "越界", { workspace: "D:/remote/other" }) };',
    '      if (params.nativeId === "wrong-device") return { status: "ready", target: makeTarget("wrong-device", "错设备", { deviceId: "dev-other-remote" }) };',
    '      if (params.nativeId === "wrong-native") return { status: "ready", target: makeTarget("other-native", "错会话") };',
    '      if (params.nativeId === "blank-target") return { status: "ready", target: makeTarget("   ", "全空白") };',
    '      if (params.nativeId === "malformed-target") return { status: "ready", target: { nativeId: "malformed-target" } };',
    '      if (params.nativeId === "missing") return { status: "deleted" };',
    '      if (params.nativeId === "broken") throw Object.assign(new Error("检查失败"), { code: "INSPECT_FAILED" });',
    '      return { status: "ready", target: makeTarget(params.nativeId, "会话一") };',
    "    }",
    '    if (method === "driver.create") {',
    '      if (params.input.title === "__WRONG_DEVICE__") return makeTarget("nat-wrong-device", "错设备", { deviceId: "dev-other-remote" });',
    '      if (params.input.title === "__BLANK_NATIVE__") return makeTarget("   ", "全空白");',
    '      if (params.input.title === "__MALFORMED__") return null;',
    '      const created = makeTarget("nat-new-" + (sessions.size + 1), params.input.title);',
    "      sessions.set(created.nativeId, created);",
    "      return created;",
    "    }",
    '    if (method === "driver.observe") {',
    '      if (params.nativeId === "bad-turns") return [{ role: "system", text: "x", eventId: "e" }];',
    '      if (params.nativeId === "__BLANK_TURNS__") return [{ role: "assistant", text: "x", eventId: "   " }];',
    "      return turns;",
    "    }",
    '    if (method === "driver.send") {',
    "      const input = params.input;",
    recordLines,
    '      if (input.text.indexOf("__CRASH_AFTER_ACCEPT__") >= 0) process.exit(1);',
    '      if (input.text === "__INVALID_RESULT__") return { status: "mystery" };',
    '      if (input.text === "__SERVER_REJECT__") return { status: "rejected", reason: "target_busy" };',
    '      return { status: "completed", reply: "收到：" + input.text, eventId: "evt-" + input.requestId };',
    "    }",
    '    throw Object.assign(new Error("未知方法"), { code: "UNKNOWN_METHOD" });',
    "  }",
    "  return { handle: handle };",
    "}",
    "",
  ].join("\n");
}

function readRecords(counterPath: string): Array<Record<string, unknown>> {
  if (!existsSync(counterPath)) return [];
  const raw = readFileSync(counterPath, "utf8").trim();
  if (raw.length === 0) return [];
  return raw.split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function startLocalRunner(caseDir: string, token: string = SESSION_TOKEN) {
  const counterPath = join(caseDir, "counter.ndjson");
  const factoryPath = join(caseDir, "factory.mjs");
  const runnerPath = join(caseDir, "runner.mjs");
  const configPath = join(caseDir, "config.json");
  writeFileSync(factoryPath, buildFactorySource(counterPath), "utf8");
  writeFileSync(runnerPath, buildRemoteRunnerScript(), "utf8");
  writeFileSync(configPath, JSON.stringify({ factoryModulePath: factoryPath, sessionToken: token }), "utf8");
  const child = spawn(process.execPath, [runnerPath, configPath], {
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
    env: buildOpenSshEnv(process.env),
  });
  trackedChildren.add(child);
  const session = createBridgeSessionForChild(child, { sessionToken: token, callTimeoutMs: 3000 });
  return { child, session, counterPath, factoryPath, runnerPath, configPath };
}

function linkTarget(nativeId = "nat-1", title = "会话一"): LinkTarget {
  return { ...SCOPE, nativeId, title };
}

function sendInput(text: string, requestId: string) {
  return {
    target: linkTarget(),
    requestId,
    text,
    history: [{ role: "user" as const, text: "历史  ", eventId: "h-1" }],
    notes: ["备注一", "备注二"],
    model: "model-1",
  };
}

function createFakeBridgeChild() {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  (child as Record<string, unknown>).pid = 919191;
  (child as Record<string, unknown>).stdin = stdin;
  (child as Record<string, unknown>).stdout = stdout;
  (child as Record<string, unknown>).stderr = stderr;
  (child as Record<string, unknown>).kill = () => true;
  return { child, stdin, stdout, stderr };
}

/* ------------------------------------------------------------------------------------------------
 * argv builders
 * ---------------------------------------------------------------------------------------------- */

describe("SSH argv builders", () => {
  it("隧道 argv 固定安全选项与回环转发参数", () => {
    const args = buildSshTunnelArgs(TARGET, 15000, 17000);
    expect(args).toEqual([
      "-N",
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ExitOnForwardFailure=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=2",
      "-o",
      "StrictHostKeyChecking=yes",
      "-p",
      "2222",
      "-l",
      "probe-user",
      "127.0.0.1",
      "-L",
      "127.0.0.1:15000:127.0.0.1:17000",
    ]);
    const forwardIndex = args.indexOf("-L");
    expect(forwardIndex).toBeGreaterThan(0);
    expect(args[forwardIndex + 1]).toBe("127.0.0.1:15000:127.0.0.1:17000");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("StrictHostKeyChecking=yes");
  });

  it("隧道拒绝非法端口与非法目标", () => {
    for (const bad of [0, -1, 1.5, 65536, Number.NaN, Number.POSITIVE_INFINITY, "15000" as unknown as number]) {
      expect(() => buildSshTunnelArgs(TARGET, bad, 17000)).toThrow();
      expect(() => buildSshTunnelArgs(TARGET, 15000, bad)).toThrow();
    }
    expect(() => buildSshTunnelArgs({ ...TARGET, host: "bad host name" }, 15000, 17000)).toThrow();
    expect(() => buildSshTunnelArgs({ ...TARGET, port: 0 }, 15000, 17000)).toThrow();
    expect(() => buildSshStdioArgs({ ...TARGET, sshUser: "" }, "D:\\node\\node.exe", "D:\\b\\r.mjs", "D:\\b\\c.json")).toThrow();
  });

  it("stdio argv 使用固定选项、独立 argv 元素与双引号包裹的远端路径", () => {
    const args = buildSshStdioArgs(
      TARGET,
      "D:\\tools\\node 24\\node.exe",
      "D:\\bridge dir\\runner.mjs",
      "D:\\bridge dir\\config.json",
    );
    expect(args).toEqual([
      "-T",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=2",
      "-o",
      "StrictHostKeyChecking=yes",
      "-p",
      "2222",
      "-l",
      "probe-user",
      "127.0.0.1",
      "--",
      '"D:\\tools\\node 24\\node.exe"',
      '"D:\\bridge dir\\runner.mjs"',
      '"D:\\bridge dir\\config.json"',
    ]);
    const separator = args.indexOf("--");
    expect(separator).toBe(args.length - 4);
    expect(args[separator + 1]).toBe('"D:\\tools\\node 24\\node.exe"');
  });

  it("stdio argv 拒绝危险字符、非绝对路径与 UNC 路径", () => {
    const dangerous = [
      '"',
      "%",
      "&",
      "\n",
      "\r",
      "$",
      "`",
      "!",
      "|",
      "<",
      ">",
      "^",
      "'",
      "\u0000",
    ];
    for (const char of dangerous) {
      const bad = `D:\\tools\\bad${char}name\\node.exe`;
      expect(() => buildSshStdioArgs(TARGET, bad, "D:\\b\\r.mjs", "D:\\b\\c.json")).toThrow();
      expect(() => buildSshStdioArgs(TARGET, "D:\\tools\\node.exe", bad, "D:\\b\\c.json")).toThrow();
      expect(() => buildSshStdioArgs(TARGET, "D:\\tools\\node.exe", "D:\\b\\r.mjs", bad)).toThrow();
    }
    for (const bad of ["node.exe", "tools\\node.exe", "\\\\server\\share\\node.exe", "D:", ""]) {
      expect(() => buildSshStdioArgs(TARGET, bad, "D:\\b\\r.mjs", "D:\\b\\c.json")).toThrow();
      expect(() => buildSshStdioArgs(TARGET, "D:\\tools\\node.exe", bad, "D:\\b\\c.json")).toThrow();
      expect(() => buildSshStdioArgs(TARGET, "D:\\tools\\node.exe", "D:\\b\\r.mjs", bad)).toThrow();
    }
  });
});

/* ------------------------------------------------------------------------------------------------
 * Runner script
 * ---------------------------------------------------------------------------------------------- */

describe("remote runner script", () => {
  it("生成的 runner 脚本通过 node --check，且不含本机盘符路径", () => {
    const script = buildRemoteRunnerScript();
    expect(script).toContain('type: "ready", protocol: 1');
    expect(script).toContain("__ping");
    expect(script).toContain("__shutdown");
    expect(script).not.toMatch(/[A-Za-z]:\\/);
    expect(script).not.toMatch(/[A-Za-z]:\//);
    const caseDir = makeCaseDir();
    const runnerPath = join(caseDir, "runner.mjs");
    writeFileSync(runnerPath, script, "utf8");
    const checked = spawnSync(process.execPath, ["--check", runnerPath], {
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      env: buildOpenSshEnv(process.env),
    });
    expect(checked.status).toBe(0);
    expect(checked.stderr).toBe("");
  });

  it("runner 原始协议：stdout 纯净、错误脱敏并截断至 500 字符", async () => {
    const caseDir = makeCaseDir();
    const counterPath = join(caseDir, "raw-counter.ndjson");
    const factoryPath = join(caseDir, "factory.mjs");
    const runnerPath = join(caseDir, "runner.mjs");
    const configPath = join(caseDir, "config.json");
    writeFileSync(factoryPath, buildFactorySource(counterPath), "utf8");
    writeFileSync(runnerPath, buildRemoteRunnerScript(), "utf8");
    writeFileSync(
      configPath,
      JSON.stringify({ factoryModulePath: factoryPath, sessionToken: SESSION_TOKEN }),
      "utf8",
    );
    const child = spawn(process.execPath, [runnerPath, configPath], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: buildOpenSshEnv(process.env),
    });
    trackedChildren.add(child);
    const stdoutLines: string[] = [];
    let stdoutBuffer = "";
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newline = stdoutBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = stdoutBuffer.slice(0, newline).replace(/\r$/, "");
        stdoutBuffer = stdoutBuffer.slice(newline + 1);
        if (line.trim().length > 0) stdoutLines.push(line);
        newline = stdoutBuffer.indexOf("\n");
      }
    });
    let stderrText = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      stderrText += chunk;
    });
    const waitFor = async (predicate: () => boolean): Promise<void> => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        if (predicate()) return;
        await delay(20);
      }
      throw new Error("runner output not observed in time");
    };
    await waitFor(() => stdoutLines.length >= 1);
    expect(JSON.parse(stdoutLines[0]!)).toEqual({ type: "ready", protocol: 1 });
    child.stdin!.write(`${JSON.stringify({ id: 7, method: "token.error", params: {} })}\n`);
    await waitFor(() => stdoutLines.length >= 2);
    const response = JSON.parse(stdoutLines[1]!) as {
      id: number;
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(response.id).toBe(7);
    expect(response.ok).toBe(false);
    expect(response.error.code).toBe("HANDLER_ERROR");
    expect(response.error.message).not.toContain(SESSION_TOKEN);
    expect(response.error.message).toContain("[redacted]");
    expect(response.error.message.length).toBeLessThanOrEqual(500);
    for (const line of stdoutLines) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(stderrText).toContain("session-token-log=");
    child.stdin!.write(`${JSON.stringify({ id: 8, method: "__shutdown", params: null })}\n`);
    await waitForChildExit(child, 2000);
    expect(
      stdoutLines.some((line) => {
        try {
          const parsed = JSON.parse(line) as { id?: number; ok?: boolean };
          return parsed.id === 8 && parsed.ok === true;
        } catch {
          return false;
        }
      }),
    ).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Bridge session + LinkDriver against a real local child process
 * ---------------------------------------------------------------------------------------------- */

describe("bridge session and LinkDriver over real local stdio", () => {
  it("RemoteBridgeCallError 默认 sent=false，可显式标记 sent=true", () => {
    const plain = new RemoteBridgeCallError("X_CODE", "说明");
    expect(plain).toBeInstanceOf(Error);
    expect(plain.name).toBe("RemoteBridgeCallError");
    expect(plain.code).toBe("X_CODE");
    expect(plain.sent).toBe(false);
    expect(new RemoteBridgeCallError("Y_CODE", "说明", { sent: true }).sent).toBe(true);
  });

  it("正常调用：ping、原文透传、deviceId 映射、scope 过滤与 observe 校验", async () => {
    const caseDir = makeCaseDir();
    const { session, counterPath } = startLocalRunner(caseDir);
    await session.ready;
    expect(await session.call("__ping")).toEqual({ pong: true });
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      bridgeKey: "bridge-1",
    });

    const listed = await driver.list("会话");
    expect(listed.complete).toBe(false);
    expect(listed.targets).toHaveLength(1);
    expect(listed.targets[0]).toEqual({ ...SCOPE, nativeId: "nat-1", title: "会话一" });
    expect(listed.targets[0]!.deviceId).toBe(SCOPE.deviceId);

    const checked = await driver.inspect("nat-1");
    expect(checked.status).toBe("ready");
    if (checked.status === "ready") {
      expect(checked.target.deviceId).toBe(SCOPE.deviceId);
      expect(checked.target.nativeId).toBe("nat-1");
    }
    expect(await driver.inspect("forged")).toEqual({ status: "mismatch" });
    expect(await driver.inspect("missing")).toEqual({ status: "deleted" });
    expect(await driver.inspect("broken")).toEqual({ status: "unknown" });

    const created = await driver.create({ title: "新会话", requestId: "req-create" });
    expect(created.deviceId).toBe(SCOPE.deviceId);
    expect(created.nativeId).toMatch(/^nat-new-/);

    const observe = driver.observe!.bind(driver);
    expect(await observe("nat-1")).toEqual([{ role: "assistant", text: "你好，世界", eventId: "evt-r1" }]);
    await expect(observe("bad-turns")).rejects.toThrow();

    const text = "  你好\n第二行 😀  ";
    const input = sendInput(text, "req-1");
    const result = await driver.send(input);
    expect(result).toEqual({ status: "completed", reply: `收到：${text}`, eventId: "evt-req-1" });
    const records = readRecords(counterPath);
    expect(records).toHaveLength(1);
    expect(records[0]!.text).toBe(text);
    expect(records[0]!.history).toEqual(input.history);
    expect(records[0]!.notes).toEqual(input.notes);
    expect(records[0]!.model).toBe("model-1");
    expect(records[0]!.requestId).toBe("req-1");
    expect(records[0]!.nativeId).toBe("nat-1");
    expect(records[0]!.scopeApp).toBe(SCOPE.app);
    expect(records[0]!.scopeDevice).toBe(SCOPE.deviceId);
    expect(records[0]!.bridgeKey).toBe("bridge-1");

    const invalidResult = await driver.send({
      ...sendInput("__INVALID_RESULT__", "req-invalid"),
    });
    expect(invalidResult).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    const serverRejected = await driver.send({ ...sendInput("__SERVER_REJECT__", "req-busy") });
    expect(serverRejected).toEqual({ status: "rejected", reason: "target_busy" });

    const noObserve = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: { ...CAPS, observe: false },
      session,
    });
    await expect(noObserve.observe!.bind(noObserve)("nat-1")).rejects.toThrow();

    expect(session.getStderr()).not.toContain(SESSION_TOKEN);
    expect(session.getStderr()).toContain("session-token-log=[redacted]");
    await session.close();
    await session.close();
  });

  it("错设备、错会话、全空白与畸形项目不被改写为可信目标，列表缺项不完整", async () => {
    const caseDir = makeCaseDir();
    const { session, counterPath } = startLocalRunner(caseDir);
    await session.ready;
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      bridgeKey: "bridge-1",
    });

    for (const query of ["__WRONG_DEVICE__", "__BLANK_ITEM__", "__MALFORMED_ITEM__"]) {
      const listed = await driver.list(query);
      expect(listed.targets, query).toEqual([]);
      expect(listed.complete, query).toBe(false);
    }
    expect(await driver.inspect("wrong-device")).toEqual({ status: "mismatch" });
    expect(await driver.inspect("wrong-native")).toEqual({ status: "mismatch" });
    expect(await driver.inspect("blank-target")).toEqual({ status: "unknown" });
    expect(await driver.inspect("malformed-target")).toEqual({ status: "mismatch" });
    expect(await driver.inspect("   ")).toEqual({ status: "unknown" });

    await expect(driver.create({ title: "__WRONG_DEVICE__", requestId: "req-wrong-device" })).rejects.toMatchObject({
      code: "BRIDGE_SCOPE_MISMATCH",
      sent: true,
    });
    await expect(driver.create({ title: "__BLANK_NATIVE__", requestId: "req-blank-native" })).rejects.toMatchObject({
      code: "BRIDGE_INVALID_RESPONSE",
      sent: true,
    });
    await expect(driver.create({ title: "__MALFORMED__", requestId: "req-malformed-create" })).rejects.toMatchObject({
      code: "BRIDGE_INVALID_RESPONSE",
      sent: true,
    });

    const rejectedTargets: Array<Record<string, unknown>> = [
      { deviceId: "dev-other-remote" },
      { profileId: "prof-other" },
      { workspace: "D:/remote/other" },
      { app: "dsh" },
      { nativeId: "   " },
      { nativeId: 123 },
      { title: null },
    ];
    for (const override of rejectedTargets) {
      const result = await driver.send({
        ...sendInput("不应写入远端驱动", "req-rejected-target"),
        target: { ...linkTarget(), ...override } as LinkTarget,
      });
      expect(result, JSON.stringify(override)).toEqual({ status: "rejected", reason: "TARGET_MISMATCH" });
    }
    expect(readRecords(counterPath)).toEqual([]);

    const observe = driver.observe!.bind(driver);
    await expect(observe("   ")).rejects.toThrow(/目标标识/);
    await expect(observe("__BLANK_TURNS__")).rejects.toThrow();
    await session.close();
  });

  it("在途断连：远端只收到一次，返回 uncertain 且不自动重投", async () => {
    const caseDir = makeCaseDir();
    const { session, counterPath } = startLocalRunner(caseDir);
    await session.ready;
    const driver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session });
    const text = " 原文 __CRASH_AFTER_ACCEPT__  \n尾随 😀 ";
    const result = await driver.send(sendInput(text, "req-crash"));
    expect(result).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    await delay(100);
    const records = readRecords(counterPath);
    expect(records).toHaveLength(1);
    expect(records[0]!.text).toBe(text);
    expect(records[0]!.requestId).toBe("req-crash");
    await session.close();
    await session.close();
  });

  it("send 错误映射：sent=false 或未标记才 rejected，sent=true 一律 uncertain 且不重试", async () => {
    const target = linkTarget();
    const baseInput = {
      target,
      requestId: "req-x",
      text: "原文",
      history: [] as Array<{ role: "user" | "assistant"; text: string; eventId: string }>,
      notes: [] as string[],
    };
    const run = async (error: unknown) => {
      let calls = 0;
      const driver = createRemoteSshLinkDriver({
        scope: SCOPE,
        capabilities: CAPS,
        session: {
          call: async () => {
            calls += 1;
            throw error;
          },
        },
      });
      const result = await driver.send(baseInput);
      return { result, calls };
    };
    const notSent = await run(new RemoteBridgeCallError("BROKEN_PIPE", "断流", { sent: false }));
    expect(notSent.result).toEqual({ status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" });
    expect(notSent.calls).toBe(1);
    const sent = await run(new RemoteBridgeCallError("BROKEN_PIPE", "断流", { sent: true }));
    expect(sent.result).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(sent.calls).toBe(1);
    const unmarked = await run(new Error("普通错误"));
    expect(unmarked.result).toEqual({ status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" });
    expect(unmarked.calls).toBe(1);
    const plainObject = await run({ sent: true });
    expect(plainObject.result).toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    expect(plainObject.calls).toBe(1);

    let listCalls = 0;
    const failingList = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session: {
        call: async () => {
          listCalls += 1;
          throw new RemoteBridgeCallError("BROKEN", "断流", { sent: true });
        },
      },
    });
    await expect(failingList.list("x")).rejects.toMatchObject({ code: "BROKEN", sent: true });
    expect(listCalls).toBe(1);
  });

  it("并发乱序响应、超时与中止：请求均标记 sent=true 且桥仍可继续使用", async () => {
    const caseDir = makeCaseDir();
    const { session } = startLocalRunner(caseDir);
    await session.ready;

    const [pingA, pingB, pingC] = await Promise.all([
      session.call("__ping"),
      session.call("__ping"),
      session.call("__ping"),
    ]);
    expect(pingA).toEqual({ pong: true });
    expect(pingB).toEqual({ pong: true });
    expect(pingC).toEqual({ pong: true });

    let timeoutError: unknown;
    try {
      await session.call("hang", {}, { timeoutMs: 120 });
    } catch (error) {
      timeoutError = error;
    }
    expect(timeoutError).toBeInstanceOf(RemoteBridgeCallError);
    expect((timeoutError as RemoteBridgeCallError).code).toBe("BRIDGE_TIMEOUT");
    expect((timeoutError as RemoteBridgeCallError).sent).toBe(true);

    const controller = new AbortController();
    const abortPromise = session.call("hang", {}, { signal: controller.signal, timeoutMs: 5000 });
    setTimeout(() => controller.abort(), 60);
    let abortError: unknown;
    try {
      await abortPromise;
    } catch (error) {
      abortError = error;
    }
    expect(abortError).toBeInstanceOf(RemoteBridgeCallError);
    expect((abortError as RemoteBridgeCallError).code).toBe("BRIDGE_ABORTED");
    expect((abortError as RemoteBridgeCallError).sent).toBe(true);

    expect(await session.call("__ping")).toEqual({ pong: true });

    let tokenError: unknown;
    try {
      await session.call("token.error");
    } catch (error) {
      tokenError = error;
    }
    expect(tokenError).toBeInstanceOf(RemoteBridgeCallError);
    const tokenErrorMessage = (tokenError as RemoteBridgeCallError).message;
    expect(tokenErrorMessage).not.toContain(SESSION_TOKEN);
    expect(tokenErrorMessage).toContain("[redacted]");
    expect(tokenErrorMessage.length).toBeLessThanOrEqual(500);
    expect((tokenError as RemoteBridgeCallError).sent).toBe(true);
    expect(session.getStderr()).not.toContain(SESSION_TOKEN);

    await expect(session.call("unknown.method")).rejects.toMatchObject({
      code: "UNKNOWN_METHOD",
      sent: true,
    });
    await session.close();
  });

  it("子进程退出时挂起请求按 sent=true 拒绝，即使输出通道尚未结束", async () => {
    const fake = createFakeBridgeChild();
    const session = createBridgeSessionForChild(fake.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 5000,
    });
    fake.stdout.write('{"type":"ready","protocol":1}\n');
    await session.ready;
    const pending = session.call("driver.send", { text: "x" });
    await delay(20);
    fake.child.emit("exit", 1, null);
    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RemoteBridgeCallError);
    expect((caught as RemoteBridgeCallError).code).toBe("BRIDGE_EXITED");
    expect((caught as RemoteBridgeCallError).sent).toBe(true);
    await session.close();
  });

  it("桥接外层对异常 runner 的错误消息与 stderr 再次脱敏", async () => {
    const fake = createFakeBridgeChild();
    const session = createBridgeSessionForChild(fake.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 2000,
    });
    const written: string[] = [];
    fake.stdin.setEncoding("utf8");
    fake.stdin.on("data", (chunk: string) => {
      written.push(chunk);
    });
    fake.stdout.write('{"type":"ready","protocol":1}\n');
    await session.ready;
    const pending = session.call("driver.send", { text: "x" });
    await delay(10);
    const requestLine = written.join("").split(/\r?\n/).find((line) => line.trim().length > 0) as string;
    const request = JSON.parse(requestLine) as { id: number };
    fake.stdout.write(
      `${JSON.stringify({
        id: request.id,
        ok: false,
        error: { code: "TOKEN_LEAK", message: `secret ${SESSION_TOKEN} tail` },
      })}\n`,
    );
    let caught: unknown;
    try {
      await pending;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RemoteBridgeCallError);
    expect((caught as RemoteBridgeCallError).message).not.toContain(SESSION_TOKEN);
    expect((caught as RemoteBridgeCallError).message).toContain("[redacted]");
    fake.stderr.write(`stderr ${SESSION_TOKEN} end`);
    await delay(10);
    expect(session.getStderr()).not.toContain(SESSION_TOKEN);
    expect(session.getStderr()).toContain("[redacted]");
    expect(session.getStderr().length).toBeLessThanOrEqual(4096);
    fake.child.emit("exit", 0, null);
    await session.close();
  });

  it("runner 启动失败：ready 以 sent=false 拒绝且不泄露 token", async () => {
    const caseDir = makeCaseDir();
    const runnerPath = join(caseDir, "runner.mjs");
    const configPath = join(caseDir, "config.json");
    writeFileSync(runnerPath, buildRemoteRunnerScript(), "utf8");
    writeFileSync(
      configPath,
      JSON.stringify({ factoryModulePath: join(caseDir, "missing-factory.mjs"), sessionToken: SESSION_TOKEN }),
      "utf8",
    );
    const child = spawn(process.execPath, [runnerPath, configPath], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: buildOpenSshEnv(process.env),
    });
    trackedChildren.add(child);
    const session = createBridgeSessionForChild(child, { sessionToken: SESSION_TOKEN, callTimeoutMs: 2000 });
    let caught: unknown;
    try {
      await session.ready;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RemoteBridgeCallError);
    expect((caught as RemoteBridgeCallError).sent).toBe(false);
    expect((caught as RemoteBridgeCallError).message).not.toContain(SESSION_TOKEN);
    await session.close();
    await waitForChildExit(child, 1500);
  });

  it("驱动构造校验与 close 语义：远端 deviceId 必填、默认不关闭共享会话且幂等", async () => {
    let closed = 0;
    const session = {
      call: async () => ({}),
      close: async () => {
        closed += 1;
      },
    };
    expect(() =>
      createRemoteSshLinkDriver({
        scope: { ...SCOPE, deviceId: "local" },
        capabilities: CAPS,
        session,
      }),
    ).toThrow();
    expect(() =>
      createRemoteSshLinkDriver({
        scope: { ...SCOPE, deviceId: "  " },
        capabilities: CAPS,
        session,
      }),
    ).toThrow();
    expect(() =>
      createRemoteSshLinkDriver({
        scope: SCOPE,
        capabilities: CAPS,
        session: {} as unknown as { call: () => Promise<unknown> },
      }),
    ).toThrow();

    const defaultDriver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session });
    await defaultDriver.close?.();
    expect(closed).toBe(0);
    const closingDriver = createRemoteSshLinkDriver({
      scope: SCOPE,
      capabilities: CAPS,
      session,
      closeSessionOnClose: true,
    });
    await closingDriver.close?.();
    await closingDriver.close?.();
    expect(closed).toBe(1);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Bridge deployment through fake ssh/scp spawns (no network, no real ssh binary)
 * ---------------------------------------------------------------------------------------------- */

interface RecordedSpawn {
  command: string;
  args: string[];
  options: Record<string, unknown>;
}

interface DeploymentFakeOptions {
  remoteRoot: string;
  tempRootOutput?: string;
  calls: RecordedSpawn[];
  uploads: Map<string, string>;
  children: ChildProcess[];
  failScpName?: string;
}

function createFakeOneShot(exitCode: number, stdoutText: string, pid: number): ChildProcess {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdin = new PassThrough();
  (child as Record<string, unknown>).pid = pid;
  (child as Record<string, unknown>).stdin = stdin;
  (child as Record<string, unknown>).stdout = stdout;
  (child as Record<string, unknown>).stderr = stderr;
  let killed = false;
  (child as Record<string, unknown>).kill = () => {
    if (!killed) {
      killed = true;
      setImmediate(() => {
        child.emit("exit", null, "SIGTERM");
        child.emit("close", null, "SIGTERM");
      });
    }
    return true;
  };
  setImmediate(() => {
    if (stdoutText.length > 0) stdout.write(stdoutText);
    stdout.end();
    stderr.end();
    child.emit("close", exitCode, null);
    child.emit("exit", exitCode, null);
  });
  return child as unknown as ChildProcess;
}

function createDeploymentFake(options: DeploymentFakeOptions): typeof spawn {
  let counter = 0;
  const nextPid = (): number => {
    counter += 1;
    return 900000 + counter;
  };
  const fake = (command: string, args: string[], spawnOptions: Record<string, unknown>): ChildProcess => {
    options.calls.push({ command, args: [...args], options: spawnOptions });
    const base = basename(command).toLowerCase();
    if (base === "scp.exe" || base === "scp") {
      const localFile = args[args.length - 2] as string;
      const destination = args[args.length - 1] as string;
      const remotePath = destination.slice(destination.indexOf(":") + 1);
      if (options.failScpName && remotePath.endsWith(`\\${options.failScpName}`)) {
        return createFakeOneShot(1, "", nextPid());
      }
      options.uploads.set(remotePath, localFile);
      return createFakeOneShot(0, "", nextPid());
    }
    if (base === "ssh.exe" || base === "ssh") {
      const encodedIndex = args.indexOf("-EncodedCommand");
      if (encodedIndex >= 0) {
        const script = Buffer.from(String(args[encodedIndex + 1]), "base64").toString("utf16le");
        if (script.includes("SF_STATION_TEMP:")) {
          return createFakeOneShot(
            0,
            `SF_STATION_TEMP:${options.tempRootOutput ?? options.remoteRoot}\r\n`,
            nextPid(),
          );
        }
        if (script.includes("SF_LINK_DIR_OK")) return createFakeOneShot(0, "SF_LINK_DIR_OK\r\n", nextPid());
        if (script.includes("SF_LINK_DIRS_OK")) return createFakeOneShot(0, "SF_LINK_DIRS_OK\r\n", nextPid());
        if (script.includes("SF_LINK_UPLOAD_OK")) return createFakeOneShot(0, "SF_LINK_UPLOAD_OK\r\n", nextPid());
        if (script.includes("SF_LINK_CLEANUP")) return createFakeOneShot(0, "SF_LINK_CLEANUP:ok\r\n", nextPid());
        return createFakeOneShot(1, "SF_LINK_UNKNOWN\r\n", nextPid());
      }
      const separator = args.indexOf("--");
      const remoteArgv = args.slice(separator + 1).map((value) => value.replace(/^"|"$/g, ""));
      const runnerLocal = options.uploads.get(String(remoteArgv[1]));
      const configLocal = options.uploads.get(String(remoteArgv[2]));
      if (!runnerLocal || !configLocal) throw new Error("fake ssh: uploaded runner or config missing");
      const loaded = JSON.parse(readFileSync(configLocal, "utf8")) as {
        factoryModulePath: string;
        sessionToken: string;
      };
      const factoryLocal = options.uploads.get(loaded.factoryModulePath);
      if (!factoryLocal) throw new Error("fake ssh: uploaded factory missing");
      const localConfigPath = join(dirname(configLocal), "config.local.json");
      writeFileSync(
        localConfigPath,
        JSON.stringify({ ...loaded, factoryModulePath: factoryLocal }),
        "utf8",
      );
      const real = spawn(process.execPath, [runnerLocal, localConfigPath], {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
        env: buildOpenSshEnv(process.env),
      });
      options.children.push(real);
      trackedChildren.add(real);
      return real;
    }
    if (base === "taskkill.exe" || base === "taskkill") {
      const pidIndex = args.indexOf("/PID");
      const pid = pidIndex >= 0 ? Number(args[pidIndex + 1]) : Number.NaN;
      const real = options.children.find((item) => item.pid === pid);
      if (real && real.exitCode === null) real.kill();
      return createFakeOneShot(0, "", nextPid());
    }
    throw new Error(`fake spawn: unexpected command ${base}`);
  };
  return fake as unknown as typeof spawn;
}

function encodedCommands(call: RecordedSpawn): string[] {
  const out: string[] = [];
  for (let index = 0; index < call.args.length; index += 1) {
    if (call.args[index] === "-EncodedCommand" && index + 1 < call.args.length) {
      out.push(Buffer.from(String(call.args[index + 1]), "base64").toString("utf16le"));
    }
  }
  return out;
}

describe("startRemoteSshBridge through fake SSH/SCP spawns", () => {
  it("部署：只读查询、scp 上传、校验、stdio 启动、返回映射与清理", async () => {
    const caseDir = makeCaseDir();
    const localTempRoot = join(caseDir, "staging-root");
    const counterPath = join(caseDir, "deploy-counter.ndjson");
    const factoryFile = join(caseDir, "source-factory.mjs");
    writeFileSync(factoryFile, buildFactorySource(counterPath), "utf8");
    const calls: RecordedSpawn[] = [];
    const uploads = new Map<string, string>();
    const children: ChildProcess[] = [];
    const fake = createDeploymentFake({ remoteRoot: "D:\\fake-temp", calls, uploads, children });
    const envWithSecret = {
      ...process.env,
      DSH_SOURCE: "D:\\fake-dsh",
      SYNTHETIC_API_KEY: "synthetic-secret-value",
    };
    const session = await startRemoteSshBridge({
      target: TARGET,
      remoteNodeExe: "D:\\fake-node\\node.exe",
      localFactoryModuleFile: factoryFile,
      localTempRoot,
      sessionToken: SESSION_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      scpToolPath: "D:\\fake-tools\\scp.exe",
      spawnImpl: fake,
      env: envWithSecret,
      connectTimeoutMs: 5000,
    });
    await session.ready;
    expect(session.remoteTempRoot).toBe("D:\\fake-temp");
    const remoteDir = session.remoteDir as string;
    expect(remoteDir).toMatch(/^D:\\fake-temp\\SF_LINK_[0-9a-f]{16}$/);
    const localDir = session.localDir as string;
    expect(readFileSync(join(localDir, "runner.mjs"), "utf8")).toBe(buildRemoteRunnerScript());
    const localConfig = JSON.parse(readFileSync(join(localDir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(localConfig).toEqual({ factoryModulePath: `${remoteDir}\\factory.mjs`, sessionToken: SESSION_TOKEN });

    expect(calls.length).toBeGreaterThanOrEqual(7);
    for (const call of calls) {
      expect(call.options.shell).toBe(false);
      expect(call.options.windowsHide).toBe(true);
      expect(JSON.stringify(call.args)).not.toContain(SESSION_TOKEN);
      const usedEnv = call.options.env as NodeJS.ProcessEnv | undefined;
      if (usedEnv) {
        expect(usedEnv.DSH_SOURCE).toBeUndefined();
        expect(usedEnv.SYNTHETIC_API_KEY).toBeUndefined();
        expect(JSON.stringify(usedEnv)).not.toContain(SESSION_TOKEN);
      }
    }

    const scpCalls = calls.filter((call) => basename(call.command).toLowerCase() === "scp.exe");
    expect(scpCalls).toHaveLength(3);
    for (const call of scpCalls) {
      expect(call.args).toContain("-s");
      expect(call.args).toContain("BatchMode=yes");
      expect(call.args).toContain("StrictHostKeyChecking=yes");
      expect(call.args).toContain("User=probe-user");
      expect(call.args).toContain("-P");
      expect(call.args).toContain("2222");
      expect(call.args[call.args.length - 1]).toMatch(
        /^127\.0\.0\.1:D:\\fake-temp\\SF_LINK_[0-9a-f]{16}\\(runner\.mjs|config\.json|factory\.mjs)$/,
      );
    }
    expect(uploads.size).toBe(3);

    const stdioCall = calls.find((call) => call.args.includes("--") && !call.args.includes("-EncodedCommand"));
    expect(stdioCall).toBeDefined();
    expect(stdioCall!.args).toEqual(
      buildSshStdioArgs(
        TARGET,
        "D:\\fake-node\\node.exe",
        `${remoteDir}\\runner.mjs`,
        `${remoteDir}\\config.json`,
      ),
    );
    const separator = stdioCall!.args.indexOf("--");
    expect(stdioCall!.args[separator + 1]).toBe('"D:\\fake-node\\node.exe"');
    expect(stdioCall!.args[separator + 2]).toBe(`"${remoteDir}\\runner.mjs"`);
    expect(stdioCall!.args[separator + 3]).toBe(`"${remoteDir}\\config.json"`);

    const driver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session });
    const text = "  部署验证\n😀  ";
    const sent = await driver.send(sendInput(text, "req-deploy"));
    expect(sent).toEqual({ status: "completed", reply: `收到：${text}`, eventId: "evt-req-deploy" });
    const records = readRecords(counterPath);
    expect(records).toHaveLength(1);
    expect(records[0]!.text).toBe(text);

    await session.close();
    await session.close();
    expect(existsSync(localDir)).toBe(false);
    const cleanupCall = calls.find((call) =>
      encodedCommands(call).some((script) => script.includes("SF_LINK_CLEANUP")),
    );
    expect(cleanupCall).toBeDefined();
    const cleanupScript = encodedCommands(cleanupCall!).find((script) => script.includes("SF_LINK_CLEANUP")) as string;
    expect(cleanupScript).toContain("ReparsePoint");
    expect(cleanupScript).toContain("Remove-Item -LiteralPath");
    expect(cleanupScript).toContain("SF_LINK_CLEANUP:refused");
    expect(cleanupScript).toContain(remoteDir);
    expect(cleanupScript).not.toContain("*");
    await Promise.all(children.map((child) => waitForChildExit(child, 1000)));
    if (existsSync(localTempRoot)) expect(readdirSync(localTempRoot)).toEqual([]);
  });

  it("上传失败：不启动持久桥，清理远端目录与本地临时目录", async () => {
    const caseDir = makeCaseDir();
    const localTempRoot = join(caseDir, "staging-root");
    const counterPath = join(caseDir, "fail-counter.ndjson");
    const factoryFile = join(caseDir, "source-factory.mjs");
    writeFileSync(factoryFile, buildFactorySource(counterPath), "utf8");
    const calls: RecordedSpawn[] = [];
    const uploads = new Map<string, string>();
    const children: ChildProcess[] = [];
    const fake = createDeploymentFake({
      remoteRoot: "D:\\fake-temp",
      calls,
      uploads,
      children,
      failScpName: "config.json",
    });
    await expect(
      startRemoteSshBridge({
        target: TARGET,
        remoteNodeExe: "D:\\fake-node\\node.exe",
        localFactoryModuleFile: factoryFile,
        localTempRoot,
        sessionToken: SESSION_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        scpToolPath: "D:\\fake-tools\\scp.exe",
        spawnImpl: fake,
        connectTimeoutMs: 5000,
      }),
    ).rejects.toThrow(/上传 config\.json 失败/);
    expect(calls.some((call) => call.args.includes("--"))).toBe(false);
    const cleanupCall = calls.find((call) =>
      encodedCommands(call).some((script) => script.includes("SF_LINK_CLEANUP")),
    );
    expect(cleanupCall).toBeDefined();
    if (existsSync(localTempRoot)) expect(readdirSync(localTempRoot)).toEqual([]);
  });

  it("远端临时根不合法时在部署前拒绝", async () => {
    const caseDir = makeCaseDir();
    const localTempRoot = join(caseDir, "staging-root");
    const counterPath = join(caseDir, "bad-root-counter.ndjson");
    const factoryFile = join(caseDir, "source-factory.mjs");
    writeFileSync(factoryFile, buildFactorySource(counterPath), "utf8");
    const calls: RecordedSpawn[] = [];
    const uploads = new Map<string, string>();
    const children: ChildProcess[] = [];
    const fake = createDeploymentFake({
      remoteRoot: "D:\\fake-temp",
      tempRootOutput: "D:\\fake-temp\\..\\escape",
      calls,
      uploads,
      children,
    });
    await expect(
      startRemoteSshBridge({
        target: TARGET,
        remoteNodeExe: "D:\\fake-node\\node.exe",
        localFactoryModuleFile: factoryFile,
        localTempRoot,
        sessionToken: SESSION_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        scpToolPath: "D:\\fake-tools\\scp.exe",
        spawnImpl: fake,
        connectTimeoutMs: 5000,
      }),
    ).rejects.toThrow(/远端临时目录路径校验失败/);
    expect(calls).toHaveLength(1);
    expect(existsSync(localTempRoot)).toBe(false);
  });

  it("200 字符远端临时根：五类 PowerShell 命令均低于 Windows 8191 字符上限且保留相对清单校验", async () => {
    const caseDir = makeCaseDir();
    const localTempRoot = join(caseDir, "staging-root");
    const counterPath = join(caseDir, "long-root-counter.ndjson");
    const factoryFile = join(caseDir, "source-factory.mjs");
    writeFileSync(factoryFile, buildFactorySource(counterPath), "utf8");
    let longRoot = "D:\\";
    while (longRoot.length < 200) {
      const remaining = 200 - longRoot.length;
      longRoot += "r".repeat(Math.min(40, remaining));
      if (longRoot.length < 200) longRoot += "\\";
    }
    expect(longRoot.length).toBe(200);
    expect(longRoot.endsWith("\\")).toBe(false);
    const calls: RecordedSpawn[] = [];
    const uploads = new Map<string, string>();
    const children: ChildProcess[] = [];
    const fake = createDeploymentFake({ remoteRoot: longRoot, calls, uploads, children });
    const session = await startRemoteSshBridge({
      target: TARGET,
      remoteNodeExe: "D:\\fake-node\\node.exe",
      localFactoryModuleFile: factoryFile,
      extraLocalFiles: [
        { sourceText: "// synthetic\n", remoteRelativePath: "mod\\src\\host\\adapters\\agent-link-codex.ts" },
        { sourceText: "// synthetic\n", remoteRelativePath: "mod\\src\\host\\adapters\\agent-link-acp.ts" },
        { sourceText: "// synthetic\n", remoteRelativePath: "mod\\src\\host\\acp-prototype\\PersistentAcpClientPool.ts" },
        { sourceText: "// synthetic\n", remoteRelativePath: "mod\\src\\shared\\agent-link.ts" },
        { sourceText: "// synthetic\n", remoteRelativePath: "mod\\dir-1_x.2\\file-name_1.ts" },
      ],
      localTempRoot,
      sessionToken: SESSION_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      scpToolPath: "D:\\fake-tools\\scp.exe",
      spawnImpl: fake,
      connectTimeoutMs: 8000,
    });
    await session.ready;
    await session.close();
    await session.close();
    await Promise.all(children.map((child) => waitForChildExit(child, 1500)));

    const encodedCalls = calls.filter((call) => call.args.includes("-EncodedCommand"));
    expect(encodedCalls.length).toBeGreaterThanOrEqual(5);
    const scripts: string[] = [];
    for (const call of encodedCalls) {
      const decoded = encodedCommands(call);
      scripts.push(...decoded);
      const encodedIndex = call.args.indexOf("-EncodedCommand");
      const encoded = String(call.args[encodedIndex + 1] ?? "");
      const label = decoded.some((script) => script.includes("SF_STATION_TEMP:"))
        ? "query"
        : decoded.some((script) => script.includes("SF_LINK_DIRS_OK"))
          ? "createSubdirs"
          : decoded.some((script) => script.includes("SF_LINK_UPLOAD_OK"))
            ? "verifyUpload"
            : decoded.some((script) => script.includes("SF_LINK_CLEANUP"))
              ? "cleanup"
              : decoded.some((script) => script.includes("SF_LINK_DIR_OK"))
                ? "createDir"
                : "unknown";
      expect(encoded.length, label).toBeLessThan(8191);
      const commandLineLength = call.command.length + 1 + call.args.join(" ").length;
      expect(commandLineLength, `${label} command line`).toBeLessThan(8191);
    }
    for (const marker of ["SF_STATION_TEMP:", "SF_LINK_DIR_OK", "SF_LINK_DIRS_OK", "SF_LINK_UPLOAD_OK", "SF_LINK_CLEANUP"]) {
      expect(scripts.some((script) => script.includes(marker)), marker).toBe(true);
    }
    const dirsScript = scripts.find((script) => script.includes("SF_LINK_DIRS_OK")) as string;
    const verifyScript = scripts.find((script) => script.includes("SF_LINK_UPLOAD_OK")) as string;
    expect(dirsScript).toContain("$rels = @(");
    expect(dirsScript).toContain("'mod\\src\\host\\adapters'");
    expect(dirsScript).toContain("'mod\\dir-1_x.2'");
    expect(dirsScript).toContain("Join-Path -Path $full -ChildPath $rel");
    expect(dirsScript).toContain("outside root");
    expect(dirsScript.split(longRoot).length - 1).toBe(2);
    expect(verifyScript).toContain("$rels = @(");
    expect(verifyScript).toContain("'mod\\src\\host\\adapters\\agent-link-codex.ts'");
    expect(verifyScript).toContain("'mod\\dir-1_x.2\\file-name_1.ts'");
    expect(verifyScript).toContain("Join-Path -Path $full -ChildPath $rel");
    expect(verifyScript).toContain("outside root");
    expect(verifyScript).toContain("ReparsePoint");
    expect(verifyScript).toContain("Length -le 0");
    expect(verifyScript.split(longRoot).length - 1).toBe(2);
    if (existsSync(localTempRoot)) expect(readdirSync(localTempRoot)).toEqual([]);
  });

  it("相对清单拒绝穿越、引号、保留名、控制字符与超长，且不触发任何子进程", async () => {
    const caseDir = makeCaseDir();
    const factoryFile = join(caseDir, "source-factory.mjs");
    writeFileSync(factoryFile, buildFactorySource(join(caseDir, "counter.ndjson")), "utf8");
    const calls: RecordedSpawn[] = [];
    const fake = ((command: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ command, args: [...args], options });
      throw new Error("spawn must not be called for rejected upload paths");
    }) as unknown as typeof spawn;
    const rejectedPaths: Array<{ readonly path: string; readonly error: RegExp }> = [
      { path: "../escape.ts", error: /远端相对路径/ },
      { path: "mod\\..\\escape.ts", error: /远端相对路径/ },
      { path: "C:\\absolute.ts", error: /远端相对路径/ },
      { path: "/absolute.ts", error: /远端相对路径/ },
      { path: "mod\\evil'quote.ts", error: /远端相对路径/ },
      { path: "mod\\semi;colon.ts", error: /远端相对路径/ },
      { path: "mod\\space name.ts", error: /远端相对路径/ },
      { path: "mod\\dollar$sign.ts", error: /远端相对路径/ },
      { path: "runner.mjs", error: /保留文件/ },
      { path: "config.json", error: /保留文件/ },
      { path: "factory.mjs", error: /保留文件/ },
      { path: "mod//double.ts", error: /远端相对路径/ },
      { path: "", error: /远端相对路径/ },
      { path: `mod\\${"x".repeat(300)}.ts`, error: /远端相对路径/ },
    ];
    for (const [index, item] of rejectedPaths.entries()) {
      await expect(
        startRemoteSshBridge({
          target: TARGET,
          remoteNodeExe: "D:\\fake-node\\node.exe",
          localFactoryModuleFile: factoryFile,
          extraLocalFiles: [{ sourceText: "// synthetic\n", remoteRelativePath: item.path }],
          localTempRoot: join(caseDir, `staging-${index}`),
          sessionToken: SESSION_TOKEN,
          sshToolPath: "D:\\fake-tools\\ssh.exe",
          scpToolPath: "D:\\fake-tools\\scp.exe",
          spawnImpl: fake,
          connectTimeoutMs: 5000,
        }),
        `bad path index ${index}`,
      ).rejects.toThrow(item.error);
    }
    await expect(
      startRemoteSshBridge({
        target: TARGET,
        remoteNodeExe: "D:\\fake-node\\node.exe",
        localFactoryModuleFile: factoryFile,
        extraConfig: { webLaunchToken: "synthetic-launch-secret" },
        localTempRoot: join(caseDir, "staging-config"),
        sessionToken: SESSION_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        scpToolPath: "D:\\fake-tools\\scp.exe",
        spawnImpl: fake,
        connectTimeoutMs: 5000,
      }),
    ).rejects.toThrow(/webLaunchToken/);
    expect(calls).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Local staging cleanup guards
 * ---------------------------------------------------------------------------------------------- */

describe("removeLocalSshTempDir guards", () => {
  it("仅删除根目录下匹配名称且无链接的普通目录", () => {
    const caseDir = makeCaseDir();
    const root = join(caseDir, "stage-root");
    mkdirSync(root, { recursive: true });
    const good = join(root, "sf-link-ssh-abc123");
    mkdirSync(good);
    writeFileSync(join(good, "runner.mjs"), "// runner", "utf8");
    removeLocalSshTempDir(good, root);
    expect(existsSync(good)).toBe(false);
    removeLocalSshTempDir(good, root);

    const wrongName = join(root, "not-ours");
    mkdirSync(wrongName);
    expect(() => removeLocalSshTempDir(wrongName, root)).toThrow();
    expect(existsSync(wrongName)).toBe(true);

    const nestedRoot = join(root, "nested");
    const nested = join(nestedRoot, "sf-link-ssh-abcdef");
    mkdirSync(nested, { recursive: true });
    expect(() => removeLocalSshTempDir(nested, root)).toThrow();
    expect(existsSync(nested)).toBe(true);

    const victim = join(caseDir, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "keep", "utf8");
    const withLink = join(root, "sf-link-ssh-abcdef");
    mkdirSync(withLink);
    const innerLink = join(withLink, "linked");
    symlinkSync(victim, innerLink, "junction");
    expect(() => removeLocalSshTempDir(withLink, root)).toThrow(/链接/);
    expect(existsSync(innerLink)).toBe(true);
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);
    expect(existsSync(withLink)).toBe(true);
    rmdirSync(innerLink);
    removeLocalSshTempDir(withLink, root);
    expect(existsSync(withLink)).toBe(false);

    const realTarget = join(caseDir, "real-target");
    mkdirSync(realTarget);
    writeFileSync(join(realTarget, "keep.txt"), "keep", "utf8");
    const junctionDir = join(root, "sf-link-ssh-zzzzzz");
    symlinkSync(realTarget, junctionDir, "junction");
    expect(() => removeLocalSshTempDir(junctionDir, root)).toThrow();
    expect(existsSync(junctionDir)).toBe(true);
    expect(existsSync(join(realTarget, "keep.txt"))).toBe(true);
    rmdirSync(junctionDir);
    expect(existsSync(join(realTarget, "keep.txt"))).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Tunnel + JSON client against a real local HTTP server and fake ssh child
 * ---------------------------------------------------------------------------------------------- */

interface FakeTunnelHandle {
  readonly child: EventEmitter;
  readonly killCount: () => number;
}

function createFakeTunnelChild(exitAfterMs?: number, exitCode = 1): FakeTunnelHandle {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  (child as Record<string, unknown>).pid = 910000 + Math.floor(Math.random() * 10000);
  (child as Record<string, unknown>).stdout = new PassThrough();
  (child as Record<string, unknown>).stdin = new PassThrough();
  (child as Record<string, unknown>).stderr = new PassThrough();
  let kills = 0;
  let exited = false;
  const emitExit = (code: number | null): void => {
    if (exited) return;
    exited = true;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  };
  (child as Record<string, unknown>).kill = () => {
    kills += 1;
    setImmediate(() => emitExit(null));
    return true;
  };
  if (exitAfterMs !== undefined) {
    const timer = setTimeout(() => emitExit(exitCode), exitAfterMs);
    timer.unref?.();
  }
  return { child, killCount: () => kills };
}

function createTunnelFake(options: { exitAfterMs?: number; exitCode?: number; listenFromArgs?: boolean } = {}) {
  const calls: RecordedSpawn[] = [];
  const tunnels: FakeTunnelHandle[] = [];
  const fake = (command: string, args: string[], spawnOptions: Record<string, unknown>): ChildProcess => {
    calls.push({ command, args: [...args], options: spawnOptions });
    if (basename(command).toLowerCase().startsWith("taskkill")) {
      const killer = new EventEmitter() as EventEmitter & Record<string, unknown>;
      (killer as Record<string, unknown>).pid = 999999;
      (killer as Record<string, unknown>).kill = () => true;
      setImmediate(() => {
        killer.emit("exit", 0, null);
        killer.emit("close", 0, null);
      });
      return killer as unknown as ChildProcess;
    }
    if (options.listenFromArgs) {
      const forwardIndex = args.indexOf("-L");
      const forward = forwardIndex >= 0 ? String(args[forwardIndex + 1]) : "";
      const match = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(\d+)$/.exec(forward);
      if (match) {
        const port = Number(match[1]);
        const listener = createNetServer((socket) => {
          socket.end();
        });
        trackedNetServers.add(listener);
        listener.listen(port, "127.0.0.1");
      }
    }
    const handle = createFakeTunnelChild(options.exitAfterMs, options.exitCode);
    tunnels.push(handle);
    return handle.child as unknown as ChildProcess;
  };
  return { spawnImpl: fake as unknown as typeof spawn, calls, tunnels };
}

interface HttpTestServer {
  server: HttpServer;
  port: number;
  hits: Record<string, number>;
  requests: Array<{ path: string; authorization?: string; body: string }>;
}

async function startHttpTestServer(expectedToken: string): Promise<HttpTestServer> {
  const hits: Record<string, number> = {};
  const requests: Array<{ path: string; authorization?: string; body: string }> = [];
  const server = createHttpServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    hits[path] = (hits[path] ?? 0) + 1;
    let rawBody = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      rawBody += chunk;
    });
    req.on("end", () => {
      requests.push({ path, authorization: req.headers.authorization, body: rawBody });
      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (path === "/ping") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            method: req.method,
            echo: rawBody.length > 0 ? JSON.parse(rawBody) : null,
            authSeen: true,
          }),
        );
        return;
      }
      if (path === "/fail") {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom", echo: req.headers.authorization ?? "" }));
        return;
      }
      if (path === "/slow") {
        const timer = setTimeout(() => {
          try {
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ ok: true }));
            }
          } catch {
            /* client already aborted */
          }
        }, 400);
        timer.unref?.();
        return;
      }
      if (path === "/drop") {
        req.socket.destroy();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
    });
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  trackedHttpServers.add(server);
  const address = server.address() as AddressInfo;
  return { server, port: address.port, hits, requests };
}

async function reserveClosedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
}

describe("startSshLocalTunnel and callJson", () => {
  it("Bearer 校验、JSON 往返、错误不泄露 token、断线与超时不自动重试", async () => {
    const srv = await startHttpTestServer(TUNNEL_TOKEN);
    const fake = createTunnelFake();
    const env = { ...process.env, SYNTHETIC_API_KEY: "synthetic-secret-value" };
    const tunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: srv.port,
      token: TUNNEL_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: fake.spawnImpl,
      localConnectTimeoutMs: 3000,
      env,
    });
    expect(tunnel.baseUrl).toBe(`http://127.0.0.1:${srv.port}`);
    const sshCall = fake.calls[0]!;
    expect(basename(sshCall.command).toLowerCase()).toBe("ssh.exe");
    expect(sshCall.args).toEqual(buildSshTunnelArgs(TARGET, srv.port, 17000));
    expect(sshCall.options.shell).toBe(false);
    expect(sshCall.options.windowsHide).toBe(true);
    expect(sshCall.options.stdio).toEqual(["ignore", "ignore", "pipe"]);
    expect(JSON.stringify(sshCall.args)).not.toContain(TUNNEL_TOKEN);
    const usedEnv = sshCall.options.env as NodeJS.ProcessEnv;
    expect(usedEnv.SYNTHETIC_API_KEY).toBeUndefined();
    expect(JSON.stringify(usedEnv)).not.toContain(TUNNEL_TOKEN);

    const post = await tunnel.callJson<{ ok: boolean; method: string; echo: { hello: string }; authSeen: boolean }>(
      "/ping",
      { hello: "世界" },
    );
    expect(post).toEqual({ ok: true, method: "POST", echo: { hello: "世界" }, authSeen: true });
    const lastRequest = srv.requests[srv.requests.length - 1]!;
    expect(lastRequest.authorization).toBe(`Bearer ${TUNNEL_TOKEN}`);
    const get = await tunnel.callJson<{ method: string; echo: unknown }>("/ping");
    expect(get.method).toBe("GET");

    let httpError: unknown;
    try {
      await tunnel.callJson("/fail", { a: 1 });
    } catch (error) {
      httpError = error;
    }
    expect(httpError).toBeInstanceOf(SshTunnelCallError);
    expect((httpError as SshTunnelCallError).status).toBe(500);
    expect((httpError as SshTunnelCallError).sent).toBe(true);
    expect((httpError as Error).message).toContain("500");
    expect((httpError as Error).message).not.toContain(TUNNEL_TOKEN);

    const dropBefore = srv.hits["/drop"] ?? 0;
    let dropError: unknown;
    try {
      await tunnel.callJson("/drop", { payload: "x" });
    } catch (error) {
      dropError = error;
    }
    expect(dropError).toBeInstanceOf(SshTunnelCallError);
    expect((dropError as SshTunnelCallError).sent).toBe(true);
    await delay(80);
    expect(srv.hits["/drop"]).toBe(dropBefore + 1);

    const slowBefore = srv.hits["/slow"] ?? 0;
    let slowError: unknown;
    try {
      await tunnel.callJson("/slow", { payload: "y" }, { timeoutMs: 60 });
    } catch (error) {
      slowError = error;
    }
    expect(slowError).toBeInstanceOf(SshTunnelCallError);
    expect((slowError as SshTunnelCallError).sent).toBe(true);
    expect((slowError as SshTunnelCallError).code).toBe("REQUEST_TIMEOUT");
    await delay(80);
    expect(srv.hits["/slow"]).toBe(slowBefore + 1);

    await expect(tunnel.callJson("//evil.example/x", { a: 1 })).rejects.toThrow();
    await expect(tunnel.callJson("http://evil.example/x", { a: 1 })).rejects.toThrow();

    await tunnel.close();
    await tunnel.close();
    expect(fake.tunnels[0]!.killCount()).toBeGreaterThan(0);

    const wrongFake = createTunnelFake();
    const wrongTunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17000,
      localPort: srv.port,
      token: WRONG_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: wrongFake.spawnImpl,
      localConnectTimeoutMs: 3000,
    });
    let unauthorized: unknown;
    try {
      await wrongTunnel.callJson("/ping", { a: 1 });
    } catch (error) {
      unauthorized = error;
    }
    expect(unauthorized).toBeInstanceOf(SshTunnelCallError);
    expect((unauthorized as SshTunnelCallError).status).toBe(401);
    expect((unauthorized as SshTunnelCallError).sent).toBe(true);
    const unauthorizedText = (unauthorized as Error).message;
    expect(unauthorizedText).not.toContain(WRONG_TOKEN);
    expect(unauthorizedText).not.toContain(TUNNEL_TOKEN);
    await wrongTunnel.close();
  });

  it("自动分配本地端口、提前退出立即拒绝与就绪超时", async () => {
    const autoFake = createTunnelFake({ listenFromArgs: true });
    const autoTunnel = await startSshLocalTunnel({
      target: TARGET,
      remotePort: 17001,
      token: TUNNEL_TOKEN,
      sshToolPath: "D:\\fake-tools\\ssh.exe",
      spawnImpl: autoFake.spawnImpl,
      localConnectTimeoutMs: 3000,
    });
    expect(Number.isInteger(autoTunnel.localPort)).toBe(true);
    expect(autoTunnel.localPort).toBeGreaterThan(0);
    expect(autoTunnel.localPort).not.toBe(17001);
    expect(autoTunnel.baseUrl).toBe(`http://127.0.0.1:${autoTunnel.localPort}`);
    const forwardIndex = autoFake.calls[0]!.args.indexOf("-L");
    expect(autoFake.calls[0]!.args[forwardIndex + 1]).toBe(
      `127.0.0.1:${autoTunnel.localPort}:127.0.0.1:17001`,
    );
    await autoTunnel.close();

    const closedPort = await reserveClosedPort();
    const earlyFake = createTunnelFake({ exitAfterMs: 5, exitCode: 3 });
    await expect(
      startSshLocalTunnel({
        target: TARGET,
        remotePort: 17001,
        localPort: closedPort,
        token: TUNNEL_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: earlyFake.spawnImpl,
        localConnectTimeoutMs: 2000,
      }),
    ).rejects.toThrow(/提前退出/);

    const timeoutFake = createTunnelFake();
    await expect(
      startSshLocalTunnel({
        target: TARGET,
        remotePort: 17001,
        localPort: closedPort,
        token: TUNNEL_TOKEN,
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: timeoutFake.spawnImpl,
        localConnectTimeoutMs: 150,
      }),
    ).rejects.toThrow(/等待 SSH 隧道就绪超时/);
    expect(timeoutFake.tunnels[0]!.killCount()).toBeGreaterThan(0);

    expect(() =>
      buildSshTunnelArgs(TARGET, 17000, 17001),
    ).not.toThrow();
    await expect(
      startSshLocalTunnel({
        target: TARGET,
        remotePort: 17000,
        localPort: closedPort,
        token: "bad token with spaces",
        sshToolPath: "D:\\fake-tools\\ssh.exe",
        spawnImpl: timeoutFake.spawnImpl,
      }),
    ).rejects.toThrow();
  });
});

function invalidRemoteSshGuards(): Array<[string, unknown]> {
  return [
    ["false", () => false],
    ["throw", () => { throw new Error("synthetic-revoked"); }],
    ["truthy-number", () => 1],
    ["truthy-string", () => "true"],
    ["object", () => ({})],
    ["null-return", () => null],
    ["async-true", async () => true],
    ["async-reject", () => Promise.reject(new Error("synthetic-revoked-later"))],
    ["thenable-reject", () => ({
      then: (_resolve: unknown, reject: (error: Error) => void) => { reject(new Error("synthetic-thenable")); },
    })],
    ["null-guard", null],
    ["boolean-guard", false],
    ["object-guard", {}],
    ["string-guard", "yes"],
  ];
}

describe("SSH 桥驱动与实际 runner：发送提交前的最后授权复核", () => {
  it("true 放行只投递一次且参数无回调；拒绝类回调零投递并消费异步拒绝；未传兼容", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const caseDir = makeCaseDir();
      const { session, counterPath } = startLocalRunner(caseDir);
      await session.ready;
      const driver = createRemoteSshLinkDriver({
        scope: SCOPE, capabilities: CAPS, session, bridgeKey: "bridge-1",
      });
      const guardedSend = driver.send.bind(driver) as unknown as (
        input: ReturnType<typeof sendInput>, guard?: unknown,
      ) => Promise<{ status: string; reason?: string; reply?: string; eventId?: string }>;
      const input = sendInput(" 授权原文  \n🙂 ", "req-auth-ok");
      const guard = Object.assign(() => true, { marker: "LOCAL-GUARD-ONLY" });
      await expect(guardedSend(input, guard)).resolves.toEqual({
        status: "completed", reply: `收到：${input.text}`, eventId: "evt-req-auth-ok",
      });
      let records = readRecords(counterPath);
      expect(records).toHaveLength(1);
      expect(records[0]!.requestId).toBe("req-auth-ok");
      expect(records[0]!.text).toBe(input.text);
      expect(records[0]!.history).toEqual(input.history);
      expect(records[0]!.notes).toEqual(input.notes);
      expect((records[0]!.paramKeys as string[]).slice().sort()).toEqual(["bridgeKey", "input", "scope"]);
      expect(records[0]!.inputKeys).not.toContain("authorizeDispatch");
      expect(JSON.stringify(records[0])).not.toContain("LOCAL-GUARD-ONLY");

      for (const [label, badGuard] of invalidRemoteSshGuards()) {
        const result = await guardedSend(sendInput(`不应投递-${label}`, `req-auth-bad-${label}`), badGuard);
        expect(result, label).toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      }
      records = readRecords(counterPath);
      expect(records).toHaveLength(1);
      await delay(30);
      expect(unhandled).toEqual([]);

      await expect(guardedSend(sendInput("显式-undefined", "req-auth-undef"), undefined)).resolves.toMatchObject({
        status: "completed",
      });
      await expect(driver.send(sendInput("无第二参", "req-auth-plain"))).resolves.toMatchObject({ status: "completed" });
      records = readRecords(counterPath);
      expect(records).toHaveLength(3);
      expect(records.map((record) => (record.paramKeys as string[]).slice().sort())).toEqual([
        ["bridgeKey", "input", "scope"],
        ["bridgeKey", "input", "scope"],
        ["bridgeKey", "input", "scope"],
      ]);
      await session.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 20000);

  it("已投递后断连仍是 uncertain 且只收到一次；撤权不改写已提交结果，新发送被拒绝", async () => {
    const caseDir = makeCaseDir();
    const { session, counterPath } = startLocalRunner(caseDir);
    await session.ready;
    const driver = createRemoteSshLinkDriver({ scope: SCOPE, capabilities: CAPS, session });
    const guardedSend = driver.send.bind(driver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: () => boolean,
    ) => Promise<{ status: string; reason?: string }>;
    let allowed = true;
    let guardCalls = 0;
    const pending = guardedSend(sendInput("原文 __CRASH_AFTER_ACCEPT__", "req-auth-crash"), () => {
      guardCalls += 1;
      return allowed;
    });
    const deadline = Date.now() + 4000;
    while (readRecords(counterPath).length === 0 && Date.now() < deadline) await delay(10);
    expect(readRecords(counterPath)).toHaveLength(1);
    allowed = false;
    await expect(pending).resolves.toEqual({ status: "uncertain", reason: "RESULT_UNKNOWN" });
    await delay(100);
    let records = readRecords(counterPath);
    expect(records).toHaveLength(1);
    expect(records[0]!.requestId).toBe("req-auth-crash");
    expect(guardCalls).toBeLessThanOrEqual(2);

    await expect(guardedSend(sendInput("撤权后的新发送", "req-auth-after-crash"), () => allowed)).resolves.toEqual({
      status: "rejected", reason: "AUTHORIZATION_UNVERIFIED",
    });
    await delay(50);
    records = readRecords(counterPath);
    expect(records).toHaveLength(1);
    await session.close();
  }, 20000);

  it("等待桥 ready 期间 true→false：本机写入前复核，AUTHORIZATION_UNVERIFIED 且零写入", async () => {
    const fake = createFakeBridgeChild();
    const session = createBridgeSessionForChild(fake.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 400,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    const written: string[] = [];
    fake.stdin.setEncoding("utf8");
    fake.stdin.on("data", (chunk: string) => {
      written.push(chunk);
    });
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE, capabilities: CAPS, session, bridgeKey: "bridge-1",
    });
    let allowed = true;
    const guardCalls: boolean[] = [];
    const readySend = driver.send.bind(driver) as unknown as (
      input: ReturnType<typeof sendInput>, guard?: () => boolean,
    ) => Promise<{ status: string; reason?: string }>;
    const pending = readySend(sendInput("等待就绪", "req-ready-wait"), () => {
      guardCalls.push(allowed);
      return allowed;
    });
    try {
      await delay(10);
      expect(guardCalls).toEqual([true]);
      expect(written).toEqual([]);
      allowed = false;
      fake.stdout.write('{"type":"ready","protocol":1}\n');
      await session.ready;
      await expect(pending).resolves.toEqual({ status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" });
      expect(guardCalls).toEqual([true, false]);
      expect(written).toEqual([]);
    } finally {
      fake.child.emit("exit", 0, null);
      await session.close();
    }
  });
});

describe("SSH 桥驱动与实际桥：创建提交前的最后授权复核", () => {
  it("非法回调零 session.call；true 仅作为本地选项且不进报文；未传兼容；sent=true 不降级而 sent=false 映射为 pre-submit", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const calls: Array<{ method: string; params: any; opts: any }> = [];
      const mockSession = {
        async call(method: string, params: unknown, opts?: unknown) {
          calls.push({ method, params, opts });
          return { ...SCOPE, nativeId: `nat-create-${calls.length}`, title: "新会话" };
        },
      };
      const driver = createRemoteSshLinkDriver({
        scope: SCOPE, capabilities: CAPS, session: mockSession as never, bridgeKey: "bridge-1",
      });
      const guardedCreate = driver.create.bind(driver) as unknown as (
        input: { title: string; requestId: string }, guard?: unknown,
      ) => Promise<LinkTarget>;
      for (const [label, badGuard] of invalidRemoteSshGuards()) {
        let caught: unknown;
        try {
          await guardedCreate({ title: "拒绝", requestId: `req-create-bad-${label}` }, badGuard);
        } catch (error) {
          caught = error;
        }
        expect(caught, label).toMatchObject({
          code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
        });
      }
      expect(calls).toHaveLength(0);
      await delay(30);
      expect(unhandled).toEqual([]);

      const guard = Object.assign(() => true, { marker: "LOCAL-SSH-CREATE-GUARD" });
      const created = await guardedCreate({ title: "新会话", requestId: "req-create-ok" }, guard);
      expect(created.nativeId).toBe("nat-create-1");
      expect(calls).toHaveLength(1);
      expect(calls[0]!.method).toBe("driver.create");
      expect(Object.keys(calls[0]!.params as object).sort()).toEqual(["bridgeKey", "input", "scope"]);
      expect(calls[0]!.opts.authorizeDispatch).toBe(guard);
      expect((calls[0]!.params as any).input).toEqual({ title: "新会话", requestId: "req-create-ok" });
      expect(JSON.stringify(calls[0]!.params)).not.toContain("LOCAL-SSH-CREATE-GUARD");
      expect(JSON.stringify(calls[0]!.params)).not.toContain("authorizeCreate");

      await expect(driver.create({ title: "旧调用", requestId: "req-create-legacy" })).resolves.toMatchObject({
        nativeId: "nat-create-2",
      });
      expect(calls).toHaveLength(2);
      expect(calls[1]!.opts).toBeUndefined();

      const sentSession = {
        async call() {
          throw new RemoteBridgeCallError("AUTHORIZATION_UNVERIFIED", "已投递", { sent: true });
        },
      };
      const sentDriver = createRemoteSshLinkDriver({
        scope: SCOPE, capabilities: CAPS, session: sentSession as never, bridgeKey: "bridge-1",
      });
      let sentCaught: unknown;
      try {
        await (sentDriver.create.bind(sentDriver) as unknown as (
          input: { title: string; requestId: string }, guard?: () => boolean,
        ) => Promise<LinkTarget>)({ title: "已投递", requestId: "req-create-sent" }, () => true);
      } catch (error) {
        sentCaught = error;
      }
      expect(sentCaught).toMatchObject({ code: "AUTHORIZATION_UNVERIFIED", sent: true });
      expect((sentCaught as { preSubmit?: unknown }).preSubmit).not.toBe(true);

      const unsentSession = {
        async call() {
          throw new RemoteBridgeCallError("AUTHORIZATION_UNVERIFIED", "未写入", { sent: false });
        },
      };
      const unsentDriver = createRemoteSshLinkDriver({
        scope: SCOPE, capabilities: CAPS, session: unsentSession as never, bridgeKey: "bridge-1",
      });
      await expect((unsentDriver.create.bind(unsentDriver) as unknown as (
        input: { title: string; requestId: string }, guard?: () => boolean,
      ) => Promise<LinkTarget>)({ title: "未写入", requestId: "req-create-unsent" }, () => true)).rejects.toMatchObject({
        code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("等待桥 ready 期间 true→false：创建请求零写入，拒绝为 pre-submit；未传兼容", async () => {
    const fake = createFakeBridgeChild();
    const session = createBridgeSessionForChild(fake.child as unknown as ChildProcess, {
      sessionToken: SESSION_TOKEN,
      callTimeoutMs: 400,
      shutdownTimeoutMs: 40,
      closeGraceMs: 30,
    });
    const written: string[] = [];
    fake.stdin.setEncoding("utf8");
    fake.stdin.on("data", (chunk: string) => {
      written.push(chunk);
    });
    const driver = createRemoteSshLinkDriver({
      scope: SCOPE, capabilities: CAPS, session, bridgeKey: "bridge-1",
    });
    let allowed = true;
    const guardCalls: boolean[] = [];
    const pending = (driver.create.bind(driver) as unknown as (
      input: { title: string; requestId: string }, guard?: () => boolean,
    ) => Promise<LinkTarget>)({ title: "等待就绪", requestId: "req-create-ready" }, () => {
      guardCalls.push(allowed);
      return allowed;
    });
    try {
      await delay(10);
      expect(guardCalls).toEqual([true]);
      expect(written).toEqual([]);
      allowed = false;
      fake.stdout.write('{"type":"ready","protocol":1}\n');
      await session.ready;
      let caught: unknown;
      try {
        await pending;
      } catch (error) {
        caught = error;
      }
      expect(caught).toMatchObject({
        code: "AUTHORIZATION_UNVERIFIED", preSubmit: true, sent: false,
      });
      expect(guardCalls).toEqual([true, false]);
      expect(written).toEqual([]);
    } finally {
      fake.child.emit("exit", 0, null);
      await session.close();
    }
  });
});
