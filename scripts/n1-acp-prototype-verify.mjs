#!/usr/bin/env node
// Run with Node 24+ and DSH_SOURCE. No plugin build, package installation or desktop profile access.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, lstat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { PersistentAcpClientPool } from "../src/host/acp-prototype/PersistentAcpClientPool.ts";

const source = process.env.DSH_SOURCE;
if (!source || !isAbsolute(source)) throw new Error("Set DSH_SOURCE to the absolute DSH checkout path");
const bin = join(source, "apps/cli/lib/bin.js");
const requireAcp = createRequire(join(source, "packages/acp/acp/package.json"));
const sdkDir = dirname(dirname(requireAcp.resolve("@agentclientprotocol/sdk")));
const pkg = async dir => JSON.parse(await readFile(join(dir, "package.json"), "utf8")).version;
const lookup = name => {
  const found = spawnSync(process.platform === "win32" ? "where.exe" : "which", [name], { encoding: "utf8", windowsHide: true });
  return { exit: found.status, path: found.stdout?.trim() || null };
};
function describe(error) {
  // Never dump a request, response body, full environment, stderr or stack.
  let detail = String(error?.message ?? error);
  if (process.env.DEEPSEEK_API_KEY) detail = detail.replaceAll(process.env.DEEPSEEK_API_KEY, "[redacted]");
  return { code: error?.code, message: detail.split(/\r?\n/)[0]
    .replace(/(?:bearer\s+|sk-)[^\s,;]+/gi, "[redacted]").slice(0, 400) };
}
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid ACP process id");
  try { process.kill(pid, 0); return true; } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}
async function evidence(file) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4096) throw new Error("Expected a small regular test file");
    return (await readFile(file, "utf8")).replaceAll("\r\n", "\n").trimEnd();
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

const result = {
  asOf: new Date().toISOString(), node: process.version, platform: process.platform,
  dsh: await pkg(join(source, "apps/cli")), sdk: await pkg(sdkDir),
  tools: { codex: lookup("codex"), claude: lookup("claude") },
  hasProviderKey: Boolean(process.env.DEEPSEEK_API_KEY), permissionPolicy: "reject", turns: [],
};
const base = resolve(tmpdir());
const root = await mkdtemp(join(base, "sf-n1-acp-"));
const cwd = join(root, "work");
const home = join(root, "home");
const file = join(cwd, "continuation.txt");
const pool = new PersistentAcpClientPool({ graceMs: 3000, timeoutMs: 90_000 });
const key = "n1-dsh";
let client;
let stage = "setup";
try {
  await mkdir(cwd);
  await mkdir(home);
  // Record the CLI process itself, not the Windows Job carrier. Do not touch stdio.
  const recordPid = "import {writeFileSync} from 'node:fs';writeFileSync('../server.pid',String(process.pid),{flag:'wx'})";
  const spec = {
    key, command: process.execPath,
    args: ["--import", `data:text/javascript,${encodeURIComponent(recordPid)}`, bin, "--profile", "acp"],
    cwd, permissionPolicy: result.permissionPolicy,
    env: {
      DSH_HOME: home, HOME: home, USERPROFILE: home, DSH_TELEMETRY_DISABLED: "1",
      DSH_PERMISSION_MODE: "workspace-write", DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    },
  };
  stage = "initialize";
  client = await pool.acquire(spec);
  const { protocolVersion, agentInfo } = client.initialized;
  result.initialize = { protocolVersion, agentInfo };
  result.pid = Number(await readFile(join(root, "server.pid"), "utf8"));
  stage = "session/new";
  const sessionId = await client.newSession(cwd);
  result.sessionId = sessionId;
  const prompts = [
    "In this new workspace, use the write tool to create continuation.txt containing exactly ALPHA-4271 and a newline. Remember this code for the next turn. Reply DONE. Do not touch any other file.",
    "Recall the code from my preceding message without reading any files. Reply with that code. Also append BETA-2 on a new line in continuation.txt without changing its existing first line. Do not touch any other file.",
  ];
  for (const [i, prompt] of prompts.entries()) {
    stage = `session/prompt#${i + 1}`;
    if (!alive(result.pid)) throw new Error("Original ACP server already exited");
    const turn = { stage, sessionId, pid: result.pid };
    result.turns.push(turn);
    try {
      const { text, stopReason } = await client.prompt(sessionId, prompt);
      turn.stopReason = stopReason;
      turn.textLength = text.length;
      if (i === 1) turn.recalled = /\bALPHA-4271\b/.test(text);
    } catch (error) {
      turn.error = describe(error);
    }
    const actual = await evidence(file);
    turn.file = actual === null ? "missing" : actual === (i === 0 ? "ALPHA-4271" : "ALPHA-4271\nBETA-2") ? "match" : "mismatch";
    turn.permissions = client.permissions;
  }
} catch (error) {
  result.failure = { stage, ...describe(error) };
} finally {
  result.permissions = client?.permissions;
  try {
    result.exit = await pool.close(key);
    if (result.pid) result.pidExited = !alive(result.pid);
  } catch (error) {
    result.cleanupFailure = describe(error);
  }
  if (dirname(root) !== base || !basename(root).startsWith("sf-n1-acp-")) throw new Error("Unexpected temp path");
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
}
result.pass = Boolean(!result.failure && result.initialize?.agentInfo?.name === "deepseek-harness-acp"
  && result.turns.length === 2 && result.turns.every(turn => turn.stopReason === "end_turn" && turn.file === "match")
  && result.turns[1].recalled && result.pidExited && result.exit?.treeExited && result.exit.exitCode === 0);
console.log(JSON.stringify(result, null, 2));
if (!result.pass) process.exitCode = 1;
