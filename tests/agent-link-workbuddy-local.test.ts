/**
 * WorkBuddy local connector (fourth tier "connector") — offline synthetic verification.
 *
 * Everything here uses only temporary directories, synthetic text and real local child processes:
 * the production target-side MCP stdio server (`src/host/assets/workbuddy-link.mjs`) is spawned
 * as an actual child process and driven over newline-delimited JSON-RPC 2.0 (MCP), while the
 * production host-side LocalPort/LinkDriver executes in-process. No real WorkBuddy app, account,
 * configuration, chat, credential or network is touched.
 *
 * Covered: explicit pairing (one-time code, expiry, wrong code, unpaired refusal), readiness only
 * while actively claiming (process alive is NOT ready), scope/workspace/identity/fence/input
 * refusals with zero delivery, real send→claim→reply→completed flow, replay rejection for
 * requestId / claim / reply, concurrent claim and concurrent send, tampered job and forged reply
 * ignored, expiry, abrupt disconnect (mid-wait and after claim) with uncertain-without-resend,
 * other session rejected, replacement pairing invalidates the old target, and absence of stored
 * raw chat / pairing code / one-time token in the isolated state and stderr logs.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { LinkDriver, LinkResult, LinkScope, LinkTarget } from "../src/shared/agent-link.ts";
import {
  buildWorkBuddyPairingGuide,
  createWorkBuddyLocalPort,
  resolveWorkBuddyNodeCommand,
  resolveWorkBuddyLinkScriptPath,
  type LocalEntry,
  type WorkBuddyLocalPort,
  type WorkBuddyLocalPortDeps,
} from "../src/host/adapters/agent-link-workbuddy-local.ts";

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

const cleanupClients: McpClient[] = [];
const cleanupPorts: WorkBuddyLocalPort[] = [];
const cleanupDirs: string[] = [];

afterEach(async () => {
  for (const client of cleanupClients.splice(0)) {
    try { await client.kill(true); } catch { /* ignore */ }
  }
  for (const port of cleanupPorts.splice(0)) {
    try { await port.close(); } catch { /* ignore */ }
  }
  for (const dir of cleanupDirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 }); } catch { /* ignore */ }
  }
});

interface ToolCallResult {
  isError: boolean;
  payload: any;
}

class McpClient {
  readonly child: ChildProcessWithoutNullStreams;
  #buffer = "";
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  #stderr = "";
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  #exit: { code: number | null; signal: string | null } | null = null;

  constructor(scriptPath: string, args: string[]) {
    this.child = spawn(process.execPath, [scriptPath, ...args], {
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
        for (const [, pending] of this.#pending) pending.reject(new Error(`connector exited code=${String(code)} signal=${String(signal)}`));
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
        reject(new Error("connector already exited"));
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
      clientInfo: { name: "sf-workbuddy-local-offline-test", version: "0.0.0" },
    });
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    return res;
  }

  async listTools(): Promise<any[]> {
    const res = await this.request("tools/list", {});
    return res.result.tools as any[];
  }

  async call(name: string, args: Record<string, unknown>, timeoutMs = 15_000): Promise<ToolCallResult> {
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

  async close(): Promise<{ code: number | null; signal: string | null }> {
    if (!this.#exit) {
      try { this.child.stdin.end(); } catch { /* ignore */ }
      const timer = setTimeout(() => {
        if (!this.#exit) {
          try { this.child.kill(); } catch { /* ignore */ }
        }
      }, 2500);
      await this.exited;
      clearTimeout(timer);
    }
    return this.#exit ?? { code: null, signal: null };
  }
}

interface Env {
  base: string;
  root: string;
  workspace: string;
  port: WorkBuddyLocalPort;
}

async function makeEnv(deps: WorkBuddyLocalPortDeps = {}): Promise<Env> {
  const base = mkdtempSync(join(tmpdir(), "sf-wb-local-"));
  cleanupDirs.push(base);
  const root = join(base, "host-root");
  const workspace = join(base, "workspace");
  mkdirSync(workspace, { recursive: true });
  const port = createWorkBuddyLocalPort({ root }, deps);
  cleanupPorts.push(port);
  return { base, root, workspace, port };
}

function spawnTarget(env: Env, extraArgs: string[] = []): McpClient {
  const script = resolveWorkBuddyLinkScriptPath();
  expect(script, "bundled workbuddy-link.mjs must resolve").toBeTruthy();
  const client = new McpClient(script as string, ["--root", env.root, "--workspace", env.workspace, ...extraArgs]);
  cleanupClients.push(client);
  return client;
}

const CODE_PATTERN = /[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}/;

async function probeError(port: WorkBuddyLocalPort, workspace: string): Promise<string> {
  try {
    await port.probe(workspace);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Every probe exception across the whole suite is checked here: probe never carries a code.
    expect(message, `probe error must never contain a pairing code: ${message}`).not.toMatch(CODE_PATTERN);
    return message;
  }
  throw new Error("expected probe() to reject");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Keep a deliberately pending long-poll request observed so killing its child never surfaces as an unhandled rejection. */
function silent<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => {});
  return promise;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await sleep(intervalMs);
  }
}

async function waitValue<T>(read: () => T | null | undefined | false, timeoutMs = 4000, intervalMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("waitValue timed out");
    await sleep(intervalMs);
  }
}

function expectToolError(result: ToolCallResult, code: string): void {
  expect(result.isError, `expected ${code}, got ${JSON.stringify(result.payload).slice(0, 240)}`).toBe(true);
  expect(result.payload.error).toBe(code);
}

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function findStateDir(root: string): string {
  const stateRoot = join(root, "state");
  const dirs = readdirSync(stateRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  expect(dirs.length).toBe(1);
  return join(stateRoot, dirs[0]!.name);
}

interface ReadySession {
  client: McpClient;
  code: string;
  entry: LocalEntry;
  scope: LinkScope;
  target: LinkTarget;
  driver: LinkDriver;
  claimPromise: Promise<ToolCallResult>;
}

/** Probe → parse pairing code → spawn real MCP child → pair → confirm → claim-wait → open driver. */
async function openReadySession(env: Env, clientArgs: string[], claimWaitSeconds = 45): Promise<ReadySession> {
  // probe only reports a status (never a pairing code).
  const status = await probeError(env.port, env.workspace);
  expect(status).not.toMatch(CODE_PATTERN);
  // The owner-only explicit action returns the one-time code.
  const invitation = await env.port.invite(env.workspace);
  expect(invitation.code).toMatch(CODE_PATTERN);
  expect(typeof invitation.expiresAt).toBe("number");
  expect(invitation.expiresAt).toBeGreaterThan(Date.now());
  const code = invitation.code;
  const client = spawnTarget(env, clientArgs);
  const init = await client.initialize();
  expect(init.result.serverInfo.name).toBe("superfish-workbuddy-link");
  const paired = await client.call("workbuddy_pair", { code });
  expect(paired.isError).toBe(false);
  expect(paired.payload.paired).toBe(true);
  const confirm = await probeError(env.port, env.workspace);
  expect(confirm).toContain("尚未开始领取等待");
  expect(confirm).not.toMatch(CODE_PATTERN);
  const claimPromise = silent(client.call("workbuddy_claim", { waitSeconds: claimWaitSeconds }, (claimWaitSeconds + 15) * 1000));
  const entry = await waitValue(() => env.port.current(env.workspace), 4000);
  const probed = await env.port.probe(env.workspace);
  expect(probed?.fingerprint).toBe(entry.fingerprint);
  const scope: LinkScope = { app: "workbuddy", deviceId: "local", profileId: entry.profileId, workspace: env.workspace };
  const driver = await env.port.open(scope, entry.fingerprint);
  expect(driver).not.toBeNull();
  const listed = await driver!.list("");
  expect(listed.complete).toBe(true);
  expect(listed.targets.length).toBe(1);
  return { client, code, entry, scope, target: listed.targets[0]!, driver: driver!, claimPromise };
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("WorkBuddy local connector (real MCP stdio subprocess + LocalPort)", () => {
  it("refuses to start without explicit root and workspace (no default server, no env fallback)", async () => {
    const script = resolveWorkBuddyLinkScriptPath();
    expect(script).toBeTruthy();
    const base = mkdtempSync(join(tmpdir(), "sf-wb-cli-"));
    cleanupDirs.push(base);
    const workspace = join(base, "workspace");
    mkdirSync(workspace, { recursive: true });
    const missingRoot = join(base, "not-created-root");

    const run = async (args: string[], extraEnv: Record<string, string> = {}) => {
      const child = spawn(process.execPath, [script as string, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      });
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => { stderr += chunk; });
      const code = await new Promise<number | null>((resolve) => child.once("exit", (exitCode) => resolve(exitCode)));
      return { code, stderr };
    };

    // Even if ambient environment looks like a configuration, there is no default server.
    const none = await run([], { WORKBUDDY_LINK_ROOT: missingRoot, SF_WORKBUDDY_LOCAL_ROOT: missingRoot });
    expect(none.code).toBe(2);
    expect(none.stderr).toContain("缺少 --root");

    const noWorkspace = await run(["--root", missingRoot]);
    expect(noWorkspace.code).toBe(2);
    expect(noWorkspace.stderr).toContain("缺少 --workspace");

    const missing = await run(["--root", missingRoot, "--workspace", workspace]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("--root 不存在或不可访问");

    const unknown = await run(["--root", missingRoot, "--workspace", workspace, "--command", "whoami"]);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("无法识别的参数");
  });

  it("pairs through the real MCP stdio child, is ready ONLY while claiming, completes a send with the real reply, and rejects replay", async () => {
    const env = await makeEnv({ replyTimeoutMs: 5000, pollIntervalMs: 15 });
    const first = await probeError(env.port, env.workspace);
    expect(first).toContain("尚未配对");
    expect(first).toContain("workbuddy_pair");
    expect(first).not.toMatch(CODE_PATTERN);
    // probe never creates or returns a pairing code; the owner-only explicit invite() does.
    const invitation = await env.port.invite(env.workspace);
    expect(invitation.code).toMatch(CODE_PATTERN);
    expect(typeof invitation.expiresAt).toBe("number");
    expect(invitation.expiresAt).toBeGreaterThan(Date.now());
    const code = invitation.code;
    const stillNoCode = await probeError(env.port, env.workspace);
    expect(stillNoCode).toContain("尚未配对");
    expect(stillNoCode).not.toContain(code);
    expect(stillNoCode).not.toMatch(CODE_PATTERN);
    expect(env.port.readIdentity(env.workspace)).toBeNull();

    const client = spawnTarget(env, ["--lease-ms", "1200", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    const init = await client.initialize();
    expect(init.result.serverInfo.name).toBe("superfish-workbuddy-link");
    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["workbuddy_pair", "workbuddy_claim", "workbuddy_reply", "workbuddy_status"]);

    // Unpaired target cannot claim.
    expectToolError(await client.call("workbuddy_claim", { waitSeconds: 1 }), "NOT_PAIRED");

    // Wrong code does not pair.
    const wrongCode = `${code.slice(0, -1)}${code.endsWith("A") ? "B" : "A"}`;
    expectToolError(await client.call("workbuddy_pair", { code: wrongCode }), "PAIR_CODE_INVALID");

    // Correct code pairs (one-time code, verified against the scrypt verifier only).
    const paired = await client.call("workbuddy_pair", { code });
    expect(paired.isError).toBe(false);
    expect(paired.payload.paired).toBe(true);
    const targetId = paired.payload.targetId as string;
    expect(targetId).toMatch(/^wbt_[a-f0-9]{24}$/);

    // A live paired process that is NOT claiming is NOT ready.
    expect(env.port.current(env.workspace)).toBeNull();
    const notWaiting = await probeError(env.port, env.workspace);
    expect(notWaiting).toContain("尚未开始领取等待");
    expect(notWaiting).not.toMatch(CODE_PATTERN);
    const identityBeforeClaim = env.port.readIdentity(env.workspace);
    expect(identityBeforeClaim).not.toBeNull();
    expect(identityBeforeClaim!.capabilities.tiers.connector).toBe("unknown");
    expect(identityBeforeClaim!.detail).toContain("不代表目标正在领取等待");

    // Start active claim-wait (领取并等待): only now does readiness appear.
    const claimPromise = silent(client.call("workbuddy_claim", { waitSeconds: 45 }, 60_000));
    const entry = await waitValue(() => env.port.current(env.workspace), 4000);
    expect(entry.profileId).toMatch(/^wbc_[a-f0-9]{24}$/);
    expect(entry.fingerprint).toMatch(/^wbf_[a-f0-9]{40}$/);
    expect(entry.capabilities).toEqual({
      tiers: { sidebar: "unsupported", background: "unsupported", task: "unsupported", connector: "available" },
      create: false,
      resume: true,
      context: false,
      observe: false,
    });
    const probed = await env.port.probe(env.workspace);
    expect(probed).not.toBeNull();
    expect(probed!.fingerprint).toBe(entry.fingerprint);
    expect(identityBeforeClaim!.fingerprint).toBe(entry.fingerprint);
    // While actively claiming, invite() must refuse and expose no code.
    let inviteWhileClaiming = "";
    try { await env.port.invite(env.workspace); } catch (error) { inviteWhileClaiming = error instanceof Error ? error.message : String(error); }
    expect(inviteWhileClaiming).toContain("正在领取等待");
    expect(inviteWhileClaiming).not.toMatch(CODE_PATTERN);

    const scope: LinkScope = { app: "workbuddy", deviceId: "local", profileId: entry.profileId, workspace: env.workspace };
    expect(await env.port.open({ ...scope, app: "zcode" }, entry.fingerprint)).toBeNull();
    expect(await env.port.open({ ...scope, deviceId: "remote" }, entry.fingerprint)).toBeNull();
    expect(await env.port.open({ ...scope, profileId: "wbc_000000000000000000000000" }, entry.fingerprint)).toBeNull();
    expect(await env.port.open(scope, "wbf_wrong")).toBeNull();
    const driver = await env.port.open(scope, entry.fingerprint);
    expect(driver).not.toBeNull();
    const drv = driver!;
    expect(drv.scope).toEqual(scope);
    expect(drv.capabilities).toEqual(entry.capabilities);

    const listed = await drv.list("");
    expect(listed.complete).toBe(true);
    expect(listed.targets).toHaveLength(1);
    const target = listed.targets[0]!;
    expect(target).toEqual({
      app: "workbuddy",
      deviceId: "local",
      profileId: entry.profileId,
      workspace: env.workspace,
      nativeId: targetId,
      title: expect.stringContaining("WorkBuddy 专用会话"),
    });
    expect(await drv.inspect(targetId)).toEqual({ status: "ready", target });
    expect((await drv.inspect("wbt_ffffffffffffffffffffffff")).status).toBe("offline");
    expect(await drv.list("no-such-target-needle")).toEqual({ targets: [], complete: true });

    // Connector cannot create a new target; refusal is the recognized pre-submit shape.
    let createError: any = null;
    try { await drv.create({ title: "x", requestId: "create-1" }, () => true); } catch (error) { createError = error; }
    expect(createError).not.toBeNull();
    expect(createError.code).toBe("AUTHORIZATION_UNVERIFIED");
    expect(createError.preSubmit).toBe(true);
    expect(createError.sent).toBe(false);

    const text = "合成委托：请只回答数字 5（2+3）。";
    const sendPromise = drv.send({ target, requestId: "req-basic-1", text, history: [], notes: [] }, () => true);
    let sendSettledBeforeClaim: LinkResult | null = null;
    sendPromise.then((value) => { sendSettledBeforeClaim = value; }, () => undefined);
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    const task = claimed.payload;
    expect(task.status, `send settled before claim: ${JSON.stringify(sendSettledBeforeClaim)}`).toBe("task");
    expect(task.text).toBe(text);
    expect(task.taskId).toMatch(/^[a-f0-9]{32}$/);
    expect(task.replyToken).toMatch(/^[a-f0-9]{48}$/);
    expect(task.requestId).toBe("req-basic-1");
    // claim() removed waiting.json: readiness drops, but identity-only re-check still knows the
    // paired profile/fingerprint so the in-flight real reply is not discarded as identity loss.
    const identityDuringTask = env.port.readIdentity(env.workspace);
    expect(identityDuringTask).not.toBeNull();
    expect(identityDuringTask!.fingerprint).toBe(entry.fingerprint);
    expect(identityDuringTask!.capabilities.tiers.connector).toBe("unknown");

    // While answering, the target is busy (not claiming): not ready, second send refused.
    expect(env.port.current(env.workspace)).toBeNull();
    expect(await probeError(env.port, env.workspace)).toMatch(/领取等待/);
    const second = await drv.send({ target, requestId: "req-basic-2", text: "第二条不应投递", history: [], notes: [] }, () => true);
    expect(second.status).toBe("rejected");
    expectToolError(await client.call("workbuddy_claim", { waitSeconds: 1 }), "TASK_PENDING");

    // Wrong one-time identifier / unknown task are rejected and do not complete anything.
    expectToolError(await client.call("workbuddy_reply", { taskId: task.taskId, replyToken: "f".repeat(48), reply: "伪造答复" }), "TOKEN_MISMATCH");
    expectToolError(await client.call("workbuddy_reply", { taskId: "0".repeat(32), replyToken: task.replyToken, reply: "伪造答复" }), "TASK_NOT_ACTIVE");

    const replyText = "合成真实答复：5";
    const answered = await client.call("workbuddy_reply", { taskId: task.taskId, replyToken: task.replyToken, reply: replyText });
    expect(answered.isError).toBe(false);
    expect(answered.payload.status).toBe("answered");
    const sendResult = await sendPromise;
    expect(sendResult).toEqual({ status: "completed", reply: replyText, eventId: answered.payload.eventId });
    expect(env.port.readIdentity(env.workspace)?.fingerprint).toBe(entry.fingerprint);

    // Replay of the same send requestId is refused before submit; replay of the reply is refused.
    const replaySend = await drv.send({ target, requestId: "req-basic-1", text: "重放请求", history: [], notes: [] }, () => true);
    expect(replaySend.status).toBe("rejected");
    expect(replaySend.reason).toContain("replay");
    expectToolError(await client.call("workbuddy_reply", { taskId: task.taskId, replyToken: task.replyToken, reply: replyText }), "REPLAY_REJECTED");

    // Claim that returns idle while the process stays alive: still NOT ready.
    const idle = await client.call("workbuddy_claim", { waitSeconds: 1 }, 6000);
    expect(idle.isError).toBe(false);
    expect(idle.payload.status).toBe("idle");
    expect(env.port.current(env.workspace)).toBeNull();
    const status = await client.call("workbuddy_status", {});
    expect(status.isError).toBe(false);
    expect(status.payload).toMatchObject({ paired: true, claiming: false, hasActiveTask: false });

    // Privacy: no raw chat, pairing code or reply token stored in the isolated state; no raw
    // request id or chat in the replay ledger; nothing sensitive on stderr.
    const stateDir = findStateDir(env.root);
    expect(readdirSync(join(stateDir, "pending"))).toEqual([]);
    expect(readdirSync(join(stateDir, "claims"))).toEqual([]);
    expect(readdirSync(join(stateDir, "replies"))).toEqual([]);
    const normalizedCode = code.replace(/-/g, "");
    for (const file of walkFiles(env.root)) {
      if (file.endsWith("host-key.json")) continue;
      const content = readFileSync(file, "utf8");
      expect(content, file).not.toContain(normalizedCode);
      expect(content, file).not.toContain(code);
      expect(content, file).not.toContain(text);
      expect(content, file).not.toContain(replyText);
      expect(content, file).not.toContain(task.replyToken);
      expect(content, file).not.toContain("req-basic-1");
    }
    expect(client.stderr()).not.toContain(code);
    expect(client.stderr()).not.toContain(replyText);
    expect(client.stderr()).not.toContain(task.replyToken);

    // Repeated close is safe; closed driver/port never report ready.
    await drv.close();
    await drv.close();
    expect((await drv.list("")).complete).toBe(false);
    expect(await drv.inspect(targetId)).toEqual({ status: "offline" });
    const exit = await client.close();
    expect(exit.code).toBe(0);
    await env.port.close();
    await env.port.close();
    expect(env.port.current(env.workspace)).toBeNull();
    expect(await env.port.probe(env.workspace)).toBeNull();
    expect(env.port.readIdentity(env.workspace)).toBeNull();
    await expect(env.port.invite(env.workspace)).rejects.toThrow("本地端口已关闭");
    expect(await env.port.open(scope, entry.fingerprint)).toBeNull();
  }, 90_000);

  it("refuses scope/identity/context/fence violations before submit: nothing is delivered and only the legal task is claimed", async () => {
    const env = await makeEnv({ replyTimeoutMs: 4000, pollIntervalMs: 15 });
    const session = await openReadySession(env, ["--lease-ms", "1200", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    const { client, driver: drv, target, claimPromise } = session;
    const otherWorkspace = join(env.base, "other-workspace");
    mkdirSync(otherWorkspace, { recursive: true });

    const base = { target, requestId: "req-reject-x", text: "不应投递", history: [], notes: [] };
    const expectRejected = async (input: any, reasonPart: string, fence?: any): Promise<void> => {
      const result = await drv.send(input, fence);
      expect(result.status, `expected rejected, got ${JSON.stringify(result)}`).toBe("rejected");
      expect(result.reason ?? "").toContain(reasonPart);
    };

    await expectRejected({ ...base, target: { ...target, workspace: otherWorkspace } }, "workspace mismatch");
    await expectRejected({ ...base, target: { ...target, profileId: "wbc_other" } }, "scope mismatch");
    await expectRejected({ ...base, target: { ...target, app: "zcode" } }, "scope mismatch");
    await expectRejected({ ...base, target: { ...target, deviceId: "remote" } }, "scope mismatch");
    await expectRejected({ ...base, target: { ...target, nativeId: "wbt_other" } }, "identity mismatch");
    await expectRejected({ ...base, text: "" }, "empty prompt");
    await expectRejected({ ...base, text: "x".repeat(100_001) }, "too long");
    await expectRejected({ ...base, history: [{ role: "user", text: "h", eventId: "e" }] }, "history or notes");
    await expectRejected({ ...base, notes: ["备注"] }, "history or notes");
    await expectRejected({ ...base, model: "some-model" }, "model selection");
    await expectRejected({ ...base, requestId: "" }, "requestId");
    await expectRejected({ ...base, requestId: "bad\u0007id" }, "requestId");
    await expectRejected(base, "AUTHORIZATION_UNVERIFIED", () => false);
    await expectRejected(base, "AUTHORIZATION_UNVERIFIED", () => { throw new Error("boom"); });
    await expectRejected(base, "AUTHORIZATION_UNVERIFIED", async () => true);
    // First fence call true, second (immediately before publish) false ⇒ no delivery.
    let fenceCalls = 0;
    await expectRejected(base, "AUTHORIZATION_UNVERIFIED", () => { fenceCalls += 1; return fenceCalls === 1; });
    expect(fenceCalls).toBe(2);

    const stateDir = findStateDir(env.root);
    expect(readdirSync(join(stateDir, "pending"))).toEqual([]);
    expect(readdirSync(join(stateDir, "claims"))).toEqual([]);
    expect(env.port.current(env.workspace)).not.toBeNull();

    // Only the legal task reaches the waiting target; a concurrent second send is refused busy.
    const sendPromise = drv.send({ target, requestId: "req-fence-ok", text: "唯一合法委托", history: [], notes: [] }, () => true);
    const concurrent = drv.send({ target, requestId: "req-concurrent-2", text: "并发第二条", history: [], notes: [] }, () => true);
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    expect(claimed.payload.text).toBe("唯一合法委托");
    expect(claimed.payload.requestId).toBe("req-fence-ok");
    const concurrentResult = await concurrent;
    expect(concurrentResult.status).toBe("rejected");
    expect(concurrentResult.reason ?? "").toContain("busy");

    const answered = await client.call("workbuddy_reply", { taskId: claimed.payload.taskId, replyToken: claimed.payload.replyToken, reply: "合法答复" });
    expect(answered.isError).toBe(false);
    expect(await sendPromise).toEqual({ status: "completed", reply: "合法答复", eventId: answered.payload.eventId });
    expect(readdirSync(join(stateDir, "pending"))).toEqual([]);
    expect(readdirSync(join(stateDir, "claims"))).toEqual([]);
    expect(readdirSync(join(stateDir, "replies"))).toEqual([]);

    // No second task was ever queued for the rejected/concurrent attempts.
    const idle = await client.call("workbuddy_claim", { waitSeconds: 1 }, 6000);
    expect(idle.isError).toBe(false);
    expect(idle.payload.status).toBe("idle");
  }, 60_000);

  it("expires one-time pairing codes and replies, and rejects a concurrent claim from the same dedicated session", async () => {
    const env = await makeEnv({
      pairingTtlMs: 2000,
      replyTimeoutMs: 1300,
      pollIntervalMs: 15,
      codeFactory: () => "ABCD-EFGH-JKLM",
    });
    // probe reports status only; the explicit invite() returns the code and its ms timestamp.
    const firstError = await probeError(env.port, env.workspace);
    expect(firstError).toContain("尚未配对");
    expect(firstError).not.toMatch(CODE_PATTERN);
    expect(firstError).not.toContain("ABCD-EFGH-JKLM");
    const invite1 = await env.port.invite(env.workspace);
    expect(invite1.code).toBe("ABCD-EFGH-JKLM");
    expect(invite1.expiresAt).toBeGreaterThan(Date.now() - 10);
    await sleep(2300);
    const client = spawnTarget(env, ["--lease-ms", "900", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "300"]);
    await client.initialize();
    expectToolError(await client.call("workbuddy_pair", { code: invite1.code }), "PAIR_CODE_INVALID");

    // Expired invite: probe still only reports unpaired (no code); a fresh invite() is required.
    const expiredProbe = await probeError(env.port, env.workspace);
    expect(expiredProbe).toContain("尚未配对");
    expect(expiredProbe).not.toMatch(CODE_PATTERN);
    const invite2 = await env.port.invite(env.workspace);
    expect(invite2.code).toMatch(CODE_PATTERN);
    expect(invite2.expiresAt).toBeGreaterThan(invite1.expiresAt);
    const paired = await client.call("workbuddy_pair", { code: invite2.code });
    expect(paired.isError, `second pair failed: ${JSON.stringify(paired.payload)}`).toBe(false);
    const confirm = await probeError(env.port, env.workspace);
    expect(confirm).toContain("尚未开始领取等待");
    expect(confirm).not.toMatch(CODE_PATTERN);

    const claim1Promise = silent(client.call("workbuddy_claim", { waitSeconds: 45 }, 60_000));
    const entry = await waitValue(() => env.port.current(env.workspace), 4000);
    const scope: LinkScope = { app: "workbuddy", deviceId: "local", profileId: entry.profileId, workspace: env.workspace };
    const driver = await env.port.open(scope, entry.fingerprint);
    expect(driver).not.toBeNull();
    const target = (await driver!.list("")).targets[0]!;

    // Concurrent claim from the same MCP server is rejected without disturbing the active wait.
    expectToolError(await client.call("workbuddy_claim", { waitSeconds: 2 }), "CLAIM_BUSY");
    expect(env.port.current(env.workspace)).not.toBeNull();

    const sendPromise = driver!.send({ target, requestId: "req-expire-1", text: "合成过期测试委托", history: [], notes: [] }, () => true);
    const claimed = await claim1Promise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    const task = claimed.payload;

    // Reply inside the 300 ms reply TTL is fine; wait past it and the target refuses as expired.
    await sleep(450);
    expectToolError(await client.call("workbuddy_reply", { taskId: task.taskId, replyToken: task.replyToken, reply: "迟到的答复" }), "REPLY_EXPIRED");
    const sendResult = await sendPromise;
    expect(sendResult.status).toBe("uncertain");
    expect(sendResult.reason ?? "").toContain("no confirmed reply");
    // Neither an expired reply nor a late retry can complete the task afterwards.
    expectToolError(await client.call("workbuddy_reply", { taskId: task.taskId, replyToken: task.replyToken, reply: "再试一次" }), "TASK_NOT_ACTIVE");
    const replaySend = await driver!.send({ target, requestId: "req-expire-1", text: "合成过期测试委托", history: [], notes: [] }, () => true);
    expect(replaySend.status).toBe("rejected");
    expect(replaySend.reason ?? "").toContain("replay");

    // A new requestId with a new claim/reply does complete (no automatic resend of the old one).
    const claim2Promise = silent(client.call("workbuddy_claim", { waitSeconds: 30 }, 45_000));
    await waitValue(() => env.port.current(env.workspace), 4000);
    const send2Promise = driver!.send({ target, requestId: "req-expire-2", text: "合成恢复委托", history: [], notes: [] }, () => true);
    const claimed2 = await claim2Promise;
    expect(claimed2.isError).toBe(false);
    expect(claimed2.payload.status).toBe("task");
    expect(claimed2.payload.text).toBe("合成恢复委托");
    const answered2 = await client.call("workbuddy_reply", { taskId: claimed2.payload.taskId, replyToken: claimed2.payload.replyToken, reply: "及时的真实答复" });
    expect(answered2.isError).toBe(false);
    expect(await send2Promise).toEqual({ status: "completed", reply: "及时的真实答复", eventId: answered2.payload.eventId });
  }, 90_000);

  it("ignores a tampered job and a forged reply: unclaimed task is rejected as not delivered and a new request succeeds", async () => {
    // The target polls slowly (1200 ms) and its first poll already happened before the job is
    // published, so the test can always tamper while the child is asleep: the next target poll
    // observes only the tampered file and must refuse it.
    const env = await makeEnv({ replyTimeoutMs: 2600, pollIntervalMs: 15 });
    const session = await openReadySession(env, ["--lease-ms", "2500", "--heartbeat-ms", "500", "--poll-ms", "1200", "--reply-ttl-ms", "30000"], 4);
    const { client, driver: drv, target, claimPromise } = session;
    const stateDir = findStateDir(env.root);
    const pendingDir = join(stateDir, "pending");

    const originalText = "合成原始委托文本-甲";
    const sendPromise = drv.send({ target, requestId: "req-tamper-1", text: originalText, history: [], notes: [] }, () => true);
    // Wait for the host to publish the signed pending job, then tamper with it before the slow
    // target poll can pick it up, and drop a forged (unsigned) reply claiming completion.
    const jobFile = await waitValue(() => {
      const names = readdirSync(pendingDir).filter((name) => name.endsWith(".json"));
      return names.length > 0 ? join(pendingDir, names[0]!) : null;
    }, 500, 5);
    const job = JSON.parse(readFileSync(jobFile, "utf8"));
    expect(job.jobId).toMatch(/^[a-f0-9]{32}$/);
    expect(job.text).toBe(originalText);
    writeFileSync(jobFile, `${JSON.stringify({ ...job, text: "被篡改的委托文本" })}\n`, "utf8");
    const pair = JSON.parse(readFileSync(join(stateDir, "pair.json"), "utf8"));
    const forgedReply = {
      v: 1, kind: "reply", jobId: job.jobId, requestId: "req-tamper-1", targetId: pair.targetId,
      pairId: pair.pairId, workspaceKey: pair.workspaceKey, profileId: pair.profileId,
      reply: "伪造的完成答复", eventId: "wbe_forged", completedAt: new Date().toISOString(), sig: "AAAA",
    };
    writeFileSync(join(stateDir, "replies", `${job.jobId}.json`), `${JSON.stringify(forgedReply)}\n`, "utf8");

    const sendResult = await sendPromise;
    expect(sendResult.status).toBe("rejected");
    expect(sendResult.reason ?? "").toContain("did not claim");

    // The target never received a task: its waiting ended as idle, not task.
    const claimResult = await claimPromise;
    expect(claimResult.isError).toBe(false);
    expect(claimResult.payload.status).toBe("idle");
    expect(readdirSync(pendingDir)).toEqual([]);
    expect(readdirSync(join(stateDir, "claims"))).toEqual([]);
    expect(readdirSync(join(stateDir, "replies"))).toEqual([]);

    // Recovery: a new claim and a NEW requestId deliver the untouched text and complete.
    const claim2Promise = silent(client.call("workbuddy_claim", { waitSeconds: 20 }, 35_000));
    await waitValue(() => env.port.current(env.workspace), 4000);
    const secondText = "合成第二次合法委托文本-乙";
    const send2Promise = drv.send({ target, requestId: "req-tamper-2", text: secondText, history: [], notes: [] }, () => true);
    const claimed2 = await claim2Promise;
    expect(claimed2.isError).toBe(false);
    expect(claimed2.payload.status).toBe("task");
    expect(claimed2.payload.text).toBe(secondText);
    const answer = "第二次真实答复";
    const answered = await client.call("workbuddy_reply", { taskId: claimed2.payload.taskId, replyToken: claimed2.payload.replyToken, reply: answer });
    expect(answered.isError).toBe(false);
    expect(await send2Promise).toEqual({ status: "completed", reply: answer, eventId: answered.payload.eventId });
  }, 60_000);

  it("treats an abrupt disconnect after claim as uncertain (never resent), rejects another session, and lets an explicit re-pair replace the dead target", async () => {
    const env = await makeEnv({ replyTimeoutMs: 900, pollIntervalMs: 15 });
    const first = await openReadySession(env, ["--lease-ms", "500", "--heartbeat-ms", "120", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    const sendPromise = first.driver.send({ target: first.target, requestId: "req-kill-1", text: "断线测试委托", history: [], notes: [] }, () => true);
    const claimed = await first.claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");

    // Target is killed after it already claimed the task (accepted ⇒ possibly handled).
    await first.client.kill(true);
    const sendResult = await sendPromise;
    expect(sendResult.status).toBe("uncertain");
    expect(sendResult.reason ?? "").toContain("no confirmed reply");
    expect(env.port.current(env.workspace)).toBeNull();
    const replay = await first.driver.send({ target: first.target, requestId: "req-kill-1", text: "断线测试委托", history: [], notes: [] }, () => true);
    expect(replay.status).toBe("rejected");
    expect(replay.reason ?? "").toContain("replay");
    const notReady = await first.driver.send({ target: first.target, requestId: "req-kill-2", text: "新请求", history: [], notes: [] }, () => true);
    expect(notReady.status).toBe("rejected");
    expect(notReady.reason ?? "").toMatch(/not ready|changed|offline|replay/);
    expect(await first.driver.inspect(first.target.nativeId)).not.toEqual(expect.objectContaining({ status: "deleted" }));

    // Another session cannot use the old pairing or the old one-time code.
    const intruder = spawnTarget(env, ["--lease-ms", "500", "--heartbeat-ms", "120", "--poll-ms", "20"]);
    await intruder.initialize();
    expectToolError(await intruder.call("workbuddy_claim", { waitSeconds: 1 }), "NOT_PAIRED");
    expectToolError(await intruder.call("workbuddy_reply", { taskId: claimed.payload.taskId, replyToken: claimed.payload.replyToken, reply: "越权答复" }), "NOT_PAIRED");
    expectToolError(await intruder.call("workbuddy_pair", { code: first.code }), "PAIR_CODE_INVALID");
    await intruder.close();

    // Human probes again after the target died: paired-but-not-waiting status only, no code.
    const recovery = await probeError(env.port, env.workspace);
    expect(recovery).toContain("没有在领取等待");
    expect(recovery).not.toMatch(CODE_PATTERN);
    expect(recovery).not.toContain(first.code);
    // Identity-only re-check still sees the accepted old pair although it is not ready.
    expect(env.port.current(env.workspace)).toBeNull();
    expect(env.port.readIdentity(env.workspace)?.fingerprint).toBe(first.entry.fingerprint);
    // Rotating invite() issues a brand-new code; the old code can never be read back.
    const rotated = await env.port.invite(env.workspace);
    expect(rotated.code).toMatch(CODE_PATTERN);
    expect(rotated.code).not.toBe(first.code);

    // Replacement dedicated session pairs with the fresh code (the helper's explicit invite()
    // rotates once more because the old accepted pair is not claiming); the old driver stays
    // pinned to the old identity and must not silently follow the new target.
    const second = await openReadySession(env, ["--lease-ms", "900", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    expect(second.code).not.toBe(first.code);
    expect(second.code).not.toBe(rotated.code);
    expect(second.entry.fingerprint).not.toBe(first.entry.fingerprint);
    expect(second.target.nativeId).not.toBe(first.target.nativeId);
    const oldSend = await first.driver.send({ target: first.target, requestId: "req-kill-3", text: "旧驱动不得切换目标", history: [], notes: [] }, () => true);
    expect(oldSend.status).toBe("rejected");
    expect(oldSend.reason ?? "").toMatch(/changed|replaced|revoked/);

    const newSend = second.driver.send({ target: second.target, requestId: "req-replace-1", text: "替换后的新委托", history: [], notes: [] }, () => true);
    const newClaim = await second.claimPromise;
    expect(newClaim.isError).toBe(false);
    expect(newClaim.payload.status).toBe("task");
    expect(newClaim.payload.text).toBe("替换后的新委托");
    const answered = await second.client.call("workbuddy_reply", { taskId: newClaim.payload.taskId, replyToken: newClaim.payload.replyToken, reply: "替换后的真实答复" });
    expect(answered.isError).toBe(false);
    expect(await newSend).toEqual({ status: "completed", reply: "替换后的真实答复", eventId: answered.payload.eventId });
  }, 90_000);

  it("stops reporting ready when a claiming process is abruptly killed: lease expiry (not process liveness) drives readiness", async () => {
    const env = await makeEnv({ replyTimeoutMs: 900, pollIntervalMs: 15 });
    const session = await openReadySession(env, ["--lease-ms", "450", "--heartbeat-ms", "100", "--poll-ms", "20", "--reply-ttl-ms", "30000"], 20);
    expect(env.port.current(env.workspace)).not.toBeNull();

    // Kill while it is merely waiting: its signed lease stops heartbeating and expires.
    await session.client.kill(true);
    await waitUntil(() => env.port.current(env.workspace) === null, 2500);
    expect(env.port.current(env.workspace)).toBeNull();
    expect(await env.port.open(session.scope, session.entry.fingerprint)).toBeNull();
    expect(await session.driver.inspect(session.target.nativeId)).toEqual({ status: "offline" });
    const rejected = await session.driver.send({ target: session.target, requestId: "req-wait-kill-1", text: "不应投递", history: [], notes: [] }, () => true);
    expect(rejected.status).toBe("rejected");
    expect(rejected.reason ?? "").toContain("not ready");
    // Nothing was published, claimed or replied for the refused send.
    const stateDir = findStateDir(env.root);
    expect(readdirSync(join(stateDir, "pending"))).toEqual([]);
    expect(readdirSync(join(stateDir, "claims"))).toEqual([]);
    expect(readdirSync(join(stateDir, "replies"))).toEqual([]);
    // The pairing itself is not "deleted": inspect never claims deletion.
    expect(await session.driver.inspect(session.target.nativeId)).not.toEqual(expect.objectContaining({ status: "deleted" }));
  }, 45_000);

  it("probe errors never carry a pairing code; invite is explicit and rotates an old code away; readIdentity never replaces readiness; script resolution trusts only release layouts", async () => {
    const env = await makeEnv({ replyTimeoutMs: 4000, pollIntervalMs: 15 });
    const probeNoCode = async (): Promise<string> => {
      const message = await probeError(env.port, env.workspace);
      expect(message).not.toMatch(CODE_PATTERN);
      return message;
    };

    // (1) probe on an unpaired workspace reports status only.
    const unpaired = await probeNoCode();
    expect(unpaired).toContain("尚未配对");
    expect(env.port.readIdentity(env.workspace)).toBeNull();
    expect(env.port.readIdentity(join(env.base, "does-not-exist"))).toBeNull();
    // invalid-workspace probe failure also carries no code
    const badWs = await probeError(env.port, join(env.base, "does-not-exist"));
    expect(badWs).toContain("工作区路径无效");
    expect(badWs).not.toMatch(CODE_PATTERN);

    // (2) invite() is the explicit owner-only action returning { code, expiresAt }.
    const inv = await env.port.invite(env.workspace);
    expect(inv.code).toMatch(CODE_PATTERN);
    expect(typeof inv.expiresAt).toBe("number");
    expect(inv.expiresAt).toBeGreaterThan(Date.now());
    const invReuse = await env.port.invite(env.workspace);
    expect(invReuse.code).toBe(inv.code);
    expect(invReuse.expiresAt).toBe(inv.expiresAt);
    // probe after invite still never exposes the pending code.
    const afterInvite = await probeNoCode();
    expect(afterInvite).toContain("尚未配对");
    expect(afterInvite).not.toContain(inv.code);
    expect(afterInvite).not.toContain(inv.code.replace(/-/g, ""));

    // A forged/stale target pairing request is rejected by probe with a status-only error:
    // no code is revealed, the bad pair file is discarded and the pending invite stays valid.
    const stateDirForForgery = findStateDir(env.root);
    const forgedPairPath = join(stateDirForForgery, "pair.json");
    writeFileSync(forgedPairPath, `${JSON.stringify({
      v: 1, pairId: "wbp_forged", workspaceKey: "0".repeat(32), workspace: env.workspace,
      profileId: "wbc_forged", targetId: "wbt_forged", targetPublicKey: "AA==", hostPublicKey: "AA==",
      pairedAt: new Date().toISOString(), proof: "ab".repeat(32),
    })}\n`, "utf8");
    const invalidPairRequest = await probeNoCode();
    expect(invalidPairRequest).toContain("配对请求无效或已过期");
    expect(invalidPairRequest).not.toContain(inv.code);
    expect(existsSync(forgedPairPath)).toBe(false);
    expect(env.port.readIdentity(env.workspace)).toBeNull();
    const invAfterForgery = await env.port.invite(env.workspace);
    expect(invAfterForgery.code).toBe(inv.code);
    expect(invAfterForgery.expiresAt).toBe(inv.expiresAt);

    // (3) pair with the real code but do not claim.
    const client = spawnTarget(env, ["--lease-ms", "600", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    await client.initialize();
    const paired = await client.call("workbuddy_pair", { code: inv.code });
    expect(paired.isError).toBe(false);

    // probe accepts the proof then reports not-yet-claiming; no error ever contains the code.
    const confirm = await probeNoCode();
    expect(confirm).toContain("尚未开始领取等待");
    expect(confirm).not.toContain(inv.code);
    const pairedNotWaiting = await probeNoCode();
    expect(pairedNotWaiting).toContain("没有在领取等待");
    expect(pairedNotWaiting).not.toContain(inv.code);

    // (4) readIdentity works for an accepted pair without waiting, but cannot substitute
    //     for readiness: connector tier stays "unknown" and open() with it still returns null.
    const identity1 = env.port.readIdentity(env.workspace);
    expect(identity1).not.toBeNull();
    expect(identity1!.fingerprint).toMatch(/^wbf_[a-f0-9]{40}$/);
    expect(identity1!.capabilities.tiers.connector).toBe("unknown");
    expect(identity1!.detail).toContain("不代表");
    expect(env.port.current(env.workspace)).toBeNull();
    expect(env.port.current(join(env.base, "does-not-exist"))).toBeNull();
    const scope: LinkScope = { app: "workbuddy", deviceId: "local", profileId: identity1!.profileId, workspace: env.workspace };
    expect(await env.port.open(scope, identity1!.fingerprint)).toBeNull();

    // (5) paired but not waiting: invite() rotates to a brand-new code; the old code can never
    //     be read back and is no longer honoured. Each rotation invalidates the previous code.
    const rotated = await env.port.invite(env.workspace);
    expect(rotated.code).toMatch(CODE_PATTERN);
    expect(rotated.code).not.toBe(inv.code);
    expect(rotated.expiresAt).toBeGreaterThan(inv.expiresAt);
    const rotatedAgain = await env.port.invite(env.workspace);
    expect(rotatedAgain.code).toMatch(CODE_PATTERN);
    expect(rotatedAgain.code).not.toBe(inv.code);
    expect(rotatedAgain.code).not.toBe(rotated.code);
    expectToolError(await client.call("workbuddy_pair", { code: inv.code }), "PAIR_CODE_INVALID");
    expectToolError(await client.call("workbuddy_pair", { code: rotated.code }), "PAIR_CODE_INVALID");
    // the failed old-code attempts did not disturb the accepted pairing
    expect(env.port.readIdentity(env.workspace)?.fingerprint).toBe(identity1!.fingerprint);
    expect(await probeNoCode()).toContain("没有在领取等待");

    // (6) actively claiming: probe/current/open are ready; invite() refuses without any code.
    const claimPromise = silent(client.call("workbuddy_claim", { waitSeconds: 30 }, 45_000));
    const entry = await waitValue(() => env.port.current(env.workspace), 4000);
    expect(entry.fingerprint).toBe(identity1!.fingerprint);
    expect(entry.capabilities.tiers.connector).toBe("available");
    expect(env.port.readIdentity(env.workspace)?.fingerprint).toBe(entry.fingerprint);
    expect(env.port.readIdentity(env.workspace)?.capabilities.tiers.connector).toBe("unknown");
    let inviteWhileClaiming = "";
    try { await env.port.invite(env.workspace); } catch (error) { inviteWhileClaiming = error instanceof Error ? error.message : String(error); }
    expect(inviteWhileClaiming).toContain("正在领取等待");
    expect(inviteWhileClaiming).not.toMatch(CODE_PATTERN);
    const driver = await env.port.open(scope, entry.fingerprint);
    expect(driver).not.toBeNull();
    const target = (await driver!.list("")).targets[0]!;

    // (7) claim removes waiting.json: current() drops to null immediately, yet readIdentity()
    //     still confirms the pinned identity, so the in-flight real reply is not discarded.
    const sendPromise = driver!.send({ target, requestId: "req-identity-1", text: "身份复核委托", history: [], notes: [] }, () => true);
    const claimed = await claimPromise;
    expect(claimed.isError).toBe(false);
    expect(claimed.payload.status).toBe("task");
    expect(env.port.current(env.workspace)).toBeNull();
    const identityDuringTask = env.port.readIdentity(env.workspace);
    expect(identityDuringTask).not.toBeNull();
    expect(identityDuringTask!.fingerprint).toBe(entry.fingerprint);
    expect(identityDuringTask!.capabilities.tiers.connector).toBe("unknown");
    const answered = await client.call("workbuddy_reply", { taskId: claimed.payload.taskId, replyToken: claimed.payload.replyToken, reply: "身份复核真实答复" });
    expect(answered.isError).toBe(false);
    expect(await sendPromise).toEqual({ status: "completed", reply: "身份复核真实答复", eventId: answered.payload.eventId });
    expect(env.port.current(env.workspace)).toBeNull();
    expect(env.port.readIdentity(env.workspace)?.fingerprint).toBe(entry.fingerprint);

    // (8) explicit reset clears identity; probe is unpaired again with no code.
    expect(env.port.resetPairing(env.workspace)).toBe(true);
    expect(env.port.readIdentity(env.workspace)).toBeNull();
    expect(env.port.current(env.workspace)).toBeNull();
    const afterReset = await probeNoCode();
    expect(afterReset).toContain("尚未配对");
    await client.kill(true);

    // (9) resolveWorkBuddyLinkScriptPath trusts only the source and lib release layouts.
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    const sourceAsset = realpathSync(join(repoRoot, "src", "host", "assets", "workbuddy-link.mjs"));
    expect(resolveWorkBuddyLinkScriptPath()).toBe(sourceAsset);
    const builtModuleUrl = pathToFileURL(join(repoRoot, "lib", "index.js")).href;
    // Before a build only the source layout exists; after a clean build the packaged copy under
    // lib/host/assets is preferred and must be byte-identical to the source asset.
    const builtAsset = join(repoRoot, "lib", "host", "assets", "workbuddy-link.mjs");
    const builtResolved = resolveWorkBuddyLinkScriptPath(builtModuleUrl);
    if (existsSync(builtAsset)) {
      expect(builtResolved).toBe(realpathSync(builtAsset));
      expect(readFileSync(builtResolved as string, "utf8")).toBe(readFileSync(sourceAsset, "utf8"));
    } else {
      expect(builtResolved).toBe(sourceAsset);
    }

    const decoyBase = mkdtempSync(join(tmpdir(), "sf-wb-script-decoy-"));
    cleanupDirs.push(decoyBase);
    mkdirSync(join(decoyBase, "src", "host", "assets"), { recursive: true });
    writeFileSync(join(decoyBase, "src", "host", "assets", "workbuddy-link.mjs"), "// decoy outside any trusted layout\n", "utf8");
    mkdirSync(join(decoyBase, "unrelated"), { recursive: true });
    expect(resolveWorkBuddyLinkScriptPath(pathToFileURL(join(decoyBase, "unrelated", "index.js")).href)).toBeNull();
    expect(resolveWorkBuddyLinkScriptPath(pathToFileURL(join(env.workspace, "index.js")).href)).toBeNull();
    expect(resolveWorkBuddyLinkScriptPath("not-a-file-url")).toBeNull();
  }, 60_000);
});

describe("WorkBuddy resetPairing：幂等成功与真实删除失败透传", () => {
  it("根目录/状态文件都不存在时幂等成功；无效工作区、路径互相包含与已关闭端口仍返回 false", async () => {
    const env = await makeEnv();
    expect(existsSync(env.root)).toBe(false);
    expect(env.port.resetPairing(env.workspace)).toBe(true);
    expect(env.port.resetPairing(env.workspace)).toBe(true);
    expect(existsSync(env.root)).toBe(false);
    expect(env.port.resetPairing(join(env.base, "missing-workspace"))).toBe(false);
    expect(env.port.resetPairing("relative")).toBe(false);

    // Containment with the workspace is refused even before the root directory exists.
    const nested = createWorkBuddyLocalPort({ root: join(env.workspace, "nested-host-root") });
    cleanupPorts.push(nested);
    expect(nested.resetPairing(env.workspace)).toBe(false);
    expect(existsSync(join(env.workspace, "nested-host-root"))).toBe(false);
    // A root that contains the workspace is refused too.
    const outer = createWorkBuddyLocalPort({ root: env.base });
    cleanupPorts.push(outer);
    expect(outer.resetPairing(env.workspace)).toBe(false);

    const invite = await env.port.invite(env.workspace);
    expect(invite.code).toMatch(CODE_PATTERN);
    expect(existsSync(env.root)).toBe(true);
    expect(env.port.resetPairing(env.workspace)).toBe(true);
    expect(env.port.resetPairing(env.workspace)).toBe(true);

    const closedEnv = await makeEnv();
    await closedEnv.port.close();
    expect(closedEnv.port.resetPairing(closedEnv.workspace)).toBe(false);
  });

  it("pair.json 位置被非空目录占用时返回 false、文件与内存邀请原样保留；移除障碍后恢复成功", async () => {
    const env = await makeEnv();
    const first = await env.port.invite(env.workspace);
    expect(first.code).toMatch(CODE_PATTERN);
    const stateDir = findStateDir(env.root);
    const pairPath = join(stateDir, "pair.json");
    const invitePath = join(stateDir, "invite.json");
    expect(existsSync(pairPath)).toBe(false);
    expect(existsSync(invitePath)).toBe(true);
    mkdirSync(pairPath);
    const blocker = join(pairPath, "blocker.txt");
    writeFileSync(blocker, "synthetic blocker", "utf8");

    expect(env.port.resetPairing(env.workspace)).toBe(false);
    expect(existsSync(pairPath)).toBe(true);
    expect(existsSync(blocker)).toBe(true);
    expect(existsSync(invitePath)).toBe(true);
    // The failed reset must not drop the remembered invite: the same pending code is reused.
    expect(await env.port.invite(env.workspace)).toEqual(first);

    // Remove the obstacle explicitly (never recursively delete a directory we did not create).
    rmSync(blocker, { force: true });
    rmdirSync(pairPath);
    expect(env.port.resetPairing(env.workspace)).toBe(true);
    expect(existsSync(invitePath)).toBe(false);
    expect(env.port.resetPairing(env.workspace)).toBe(true);
  });

  it("配置的 root 路径被普通文件占用时返回 false（绝不把无法确认误报为幂等成功）", async () => {
    const env = await makeEnv();
    expect(existsSync(env.root)).toBe(false);
    // Occupy the configured root path with a regular file instead of a directory.
    writeFileSync(env.root, "synthetic root blocker", "utf8");
    expect(existsSync(env.root)).toBe(true);
    expect(env.port.resetPairing(env.workspace)).toBe(false);
    expect(env.port.resetPairing(env.workspace)).toBe(false);
    // The blocker file is untouched: reset never removes a root it cannot confirm as state dir.
    expect(readFileSync(env.root, "utf8")).toBe("synthetic root blocker");
    // Removing the blocker restores the normal absent-root idempotent success path.
    rmSync(env.root, { force: true });
    expect(env.port.resetPairing(env.workspace)).toBe(true);
  });
});

describe("WorkBuddy two-step onboarding helpers (pure)", () => {
  it("resolveWorkBuddyNodeCommand resolves a real node realpath from PATH, skips WindowsApps/relative/non-files, falls back to node", () => {
    const base = mkdtempSync(join(tmpdir(), "sf-wb-nodecmd-"));
    cleanupDirs.push(base);
    const dirGood = join(base, "good");
    const dirStore = join(base, "WindowsApps");
    const dirNotFile = join(base, "node-is-a-directory");
    mkdirSync(dirGood, { recursive: true });
    mkdirSync(dirStore, { recursive: true });
    // A directory literally named node.exe must be skipped (statSync().isFile() is false).
    mkdirSync(join(dirNotFile, "node.exe"), { recursive: true });
    const goodNode = join(dirGood, "node.exe");
    const storeNode = join(dirStore, "node.exe");
    writeFileSync(goodNode, "// synthetic node.exe, never executed\n", "utf8");
    writeFileSync(storeNode, "// synthetic WindowsApps stub, never executed\n", "utf8");

    const pathEnv = [
      "",
      "relative-dir",
      join(base, "missing-dir"),
      dirStore,
      join(dirNotFile),
      dirGood,
    ].join(";");
    const resolved = resolveWorkBuddyNodeCommand(pathEnv, { platform: "win32" });
    expect(resolved).toBe(realpathSync(goodNode));
    expect(resolved.toLowerCase()).not.toContain("windowsapps");
    expect(resolved.toLowerCase().endsWith("node.exe")).toBe(true);

    // Empty PATH / only invalid candidates / WindowsApps only → literal "node".
    expect(resolveWorkBuddyNodeCommand("", { platform: "win32" })).toBe("node");
    expect(resolveWorkBuddyNodeCommand(join(base, "missing-dir"), { platform: "win32" })).toBe("node");
    expect(resolveWorkBuddyNodeCommand(dirStore, { platform: "win32" })).toBe("node");
    expect(resolveWorkBuddyNodeCommand(join(dirNotFile), { platform: "win32" })).toBe("node");

    // POSIX layout: candidate file name is `node`; WindowsApps / relative segments still skipped.
    // Injected fs deps keep the POSIX branch host-independent while the suite runs on Windows.
    const linuxDeps = {
      existsSync: (p: string) => p.replace(/\\/g, "/").endsWith("/good-bin/node"),
      statSync: () => ({ isFile: () => true }),
      realpathSync: (p: string) => p.replace(/\\/g, "/"),
    };
    expect(
      resolveWorkBuddyNodeCommand("/good-bin:/WindowsApps:relative/segment", { platform: "linux", deps: linuxDeps }),
    ).toBe("/good-bin/node");
    expect(resolveWorkBuddyNodeCommand("", { platform: "linux" })).toBe("node");

    // Every filesystem exception is swallowed: a throwing realpath simply skips the candidate.
    const throwingDeps = {
      existsSync: () => true,
      statSync: () => ({ isFile: () => true }),
      realpathSync: () => { throw new Error("synthetic realpath failure"); },
    };
    expect(resolveWorkBuddyNodeCommand("C:\\tools", { platform: "win32", deps: throwingDeps })).toBe("node");
    const throwingStatDeps = {
      existsSync: () => true,
      statSync: () => { throw new Error("synthetic stat failure"); },
      realpathSync: () => "C:\\tools\\node.exe",
    };
    expect(resolveWorkBuddyNodeCommand("C:\\tools", { platform: "win32", deps: throwingStatDeps })).toBe("node");
  });

  it("buildWorkBuddyPairingGuide builds a code-free mcp.json plus verbatim two-step prompts", () => {
    const input = {
      code: "PAIR-0001-SYNTH",
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [
        "C:\\Apps\\SuperFish\\src\\host\\assets\\workbuddy-link.mjs",
        "--root",
        "C:\\Data\\SF\\agent-link\\workbuddy",
        "--workspace",
        "C:\\Work\\demo",
      ],
      workspace: "C:\\Work\\demo",
      homeDir: "C:\\Users\\synthetic-home",
    } as const;
    const guide = buildWorkBuddyPairingGuide(input);

    // mcp.json: the exact single stdio entry under mcpServers, with zero pairing-code material.
    const parsed = JSON.parse(guide.mcpJson);
    expect(parsed).toEqual({
      mcpServers: {
        "superfish-link": {
          type: "stdio",
          command: input.command,
          args: [...input.args],
        },
      },
    });
    expect(Object.keys(parsed.mcpServers)).toEqual(["superfish-link"]);
    expect(guide.mcpJson.includes(input.code)).toBe(false);
    expect(guide.mcpJson).toContain(JSON.stringify(input.command));

    // Config path: <home>/.workbuddy/mcp.json (no leading dot in the file name).
    expect(guide.mcpConfigPath.endsWith("mcp.json")).toBe(true);
    expect(guide.mcpConfigPath.endsWith(".mcp.json")).toBe(false);
    expect(guide.mcpConfigPath).toContain(".workbuddy");
    expect(guide.mcpConfigPath).toBe(join(input.homeDir, ".workbuddy", "mcp.json"));

    // Step 2 prompt carries the one-time code and the full claim/reply loop.
    for (const needle of [input.code, "workbuddy_pair", "workbuddy_claim", "workbuddy_reply", "60", "ALREADY_PAIRED"]) {
      expect(guide.pairRunPrompt, needle).toContain(needle);
    }

    // Step 1 prompt: exact config target, backup/merge protections and the human-only trust step.
    expect(guide.setupPrompt).toContain(input.code);
    expect(guide.setupPrompt).toContain(guide.mcpConfigPath);
    expect(guide.setupPrompt).toContain("不带点");
    expect(guide.setupPrompt).toContain(".mcp.json");
    expect(guide.setupPrompt).toContain("信任");
    expect(guide.setupPrompt).toContain("备份");
    expect(guide.setupPrompt).toContain("保留");
    expect(guide.setupPrompt).toContain("mcpServers");
    expect(guide.setupPrompt).toContain("superfish-link");
    expect(guide.setupPrompt).toContain(JSON.stringify([...input.args]));
    expect(guide.setupPrompt).toContain("mcp-approvals.json");
    expect(guide.setupPrompt).toContain("新建会话");
    expect(guide.setupPrompt).toContain("不要调用");
    // The prompt shown by the WorkBuddy session must equal the SuperFish step-2 copy button verbatim.
    expect(guide.setupPrompt.includes(guide.pairRunPrompt)).toBe(true);
    expect(guide.setupPrompt).toContain("```text\n" + guide.pairRunPrompt + "\n```");

    // Recovery prompt: claim loop only, never the one-time code.
    expect(guide.reconnectPrompt).not.toContain(input.code);
    expect(guide.reconnectPrompt).toContain("workbuddy_claim");
    expect(guide.reconnectPrompt).toContain("60");
  });

  it("workbuddy-link.mjs texts guide「生成接入指令」, the continuous claim loop and keep every safety sentence", async () => {
    const env = await makeEnv({ pollIntervalMs: 15, replyTimeoutMs: 2000 });
    // Root must exist for the child to start; with no invite.json yet, pairing reports PAIR_CODE_INVALID.
    mkdirSync(env.root, { recursive: true });
    const unpaired = spawnTarget(env, ["--lease-ms", "500", "--heartbeat-ms", "120", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    await unpaired.initialize();
    const tools = await unpaired.listTools();
    const pairTool = tools.find((tool) => tool.name === "workbuddy_pair");
    const claimTool = tools.find((tool) => tool.name === "workbuddy_claim");
    expect(pairTool).toBeTruthy();
    expect(claimTool).toBeTruthy();
    // Pair tool: points at the new button and carries the loop guidance, safety sentence intact.
    expect(pairTool.description).toContain("生成接入指令");
    expect(pairTool.description).toContain("workbuddy_claim");
    expect(pairTool.description).toContain("60");
    expect(pairTool.description).toContain("不要保存、不要写入文件、不要向用户重复输出");
    // Claim tool: idle now means keep calling instead of ending the turn; replyToken sentence intact.
    expect(claimTool.description).toContain("立即再次调用本工具");
    expect(claimTool.description).toContain("不要结束回合");
    expect(claimTool.description).toContain("不要让用户代写答复，不要编造答复，不要向用户展示 replyToken");

    // No invite yet → the error points at「生成接入指令」and never at the removed probe wording.
    const noInvite = await unpaired.call("workbuddy_pair", { code: "PAIR-0001-SYNTH" });
    expectToolError(noInvite, "PAIR_CODE_INVALID");
    expect(noInvite.payload.message).toContain("生成接入指令");
    expect(noInvite.payload.message).not.toContain("点击探测获取配对码");
    expect(noInvite.payload.message).not.toContain("重新探测获取配对码");
    await unpaired.close();

    const scriptText = readFileSync(resolveWorkBuddyLinkScriptPath() as string, "utf8");
    expect(scriptText).not.toContain("点击探测获取配对码");
    expect(scriptText).not.toContain("重新探测获取配对码");

    // Pair with a real invite: next carries the continuous loop; idle note keeps calling.
    const invitation = await env.port.invite(env.workspace);
    const client = spawnTarget(env, ["--lease-ms", "900", "--heartbeat-ms", "150", "--poll-ms", "20", "--reply-ttl-ms", "30000"]);
    await client.initialize();
    const paired = await client.call("workbuddy_pair", { code: invitation.code });
    expect(paired.isError).toBe(false);
    expect(paired.payload.next).toContain("workbuddy_claim");
    expect(paired.payload.next).toContain("60");
    expect(paired.payload.next).toContain("idle");
    const idle = await client.call("workbuddy_claim", { waitSeconds: 1 }, 6000);
    expect(idle.isError).toBe(false);
    expect(idle.payload.status).toBe("idle");
    expect(idle.payload.note).toContain("立即再次调用 workbuddy_claim");
    expect(idle.payload.note).toContain("不要结束本轮回复");
    expect(idle.payload.note).toContain("60");
    await client.close();
  }, 30_000);
});
