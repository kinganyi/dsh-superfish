#!/usr/bin/env node
/**
 * verify-v32-station-worker.mjs
 * ---------------------------------------------------------------------------
 * Standalone verification for the remote-station thin worker
 * (`src/host/station/worker.mjs`). Pure Node built-ins; no SuperFish / lib / build dependency.
 * Never touches a real remote, never invokes the real DSH, and never reads credentials.
 * Every scenario runs in an isolated fs.mkdtempSync(os.tmpdir()) station root with a generated
 * fake-dsh.mjs (run by the current Node executable). The fake records argv/cwd/env-presence booleans
 * and stdin (as data), and emulates DSH `--json` NDJSON streams.
 *
 * Usage:  node scripts/verify-v32-station-worker.mjs
 * Exit:   0 only when every test and every assertion passed (and temp dirs were cleaned).
 *         Non-zero on any failed assertion / timeout / leftover-process cleanup problem.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
// Exercise the built worker artifact copied by scripts/build.mjs (Artifact Truth), not raw src.
const WORKER_SRC = path.join(REPO_ROOT, 'lib', 'station-worker.mjs');
const BASELINE_NODE_ID = 'stn_worker_verify_01';
const IS_WIN = process.platform === 'win32';

if (!fs.existsSync(WORKER_SRC)) {
  console.error(`verify-v32-station-worker: worker source not found: ${WORKER_SRC}`);
  process.exit(1);
}

const TEMP_BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-v32-station-worker-'));
const liveChildren = new Set();
const createdStations = [];

// ---------------------------------------------------------------------------
// Tiny harness (assertions throw; runner counts PASS/FAIL/tests/assertions/duration)
// ---------------------------------------------------------------------------
const tests = [];
let checks = 0;

function test(name, fn) {
  tests.push({ name, fn });
}

function check(condition, message) {
  checks += 1;
  if (!condition) throw new Error(message || 'check failed');
}

function eq(actual, expected, message) {
  checks += 1;
  if (!isDeepStrictEqual(actual, expected)) {
    let a;
    let b;
    try { a = JSON.stringify(actual); } catch { a = String(actual); }
    try { b = JSON.stringify(expected); } catch { b = String(expected); }
    throw new Error(`${message || 'eq failed'}\n  actual:   ${String(a).slice(0, 1200)}\n  expected: ${String(b).slice(0, 1200)}`);
  }
}

function near(actual, expected, tolerance, message) {
  checks += 1;
  if (!(Math.abs(actual - expected) <= tolerance)) {
    throw new Error(`${message || 'near failed'}: actual=${actual} expected=${expected}±${tolerance}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label || 'operation'} timeout after ${ms}ms`)), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

async function waitFor(fn, { timeoutMs = 8000, intervalMs = 30, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timeout (${timeoutMs}ms): ${label}${lastError ? ` — last error: ${lastError.message}` : ''}`);
    }
    await sleep(intervalMs);
  }
}

// ---------------------------------------------------------------------------
// Filesystem / process helpers
// ---------------------------------------------------------------------------
function exists(p) {
  try { fs.accessSync(p); return true; } catch { return false; }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return Boolean(error && error.code === 'EPERM'); }
}

async function waitPidDead(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(25);
  }
}

function forceKillTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (IS_WIN) {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    try {
      spawnSync(taskkill, ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    } catch { /* ignore */ }
    return;
  }
  try { process.kill(-pid, 'SIGKILL'); } catch { /* ignore */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
}

/**
 * Spawn a child (tracked for reaping), capture bounded stdout/stderr as text.
 * `out.closed` resolves to `out` on close/error; callers await awaitExit(out, timeout).
 */
function spawnCaptured(cmd, args, { cwd, env } = {}) {
  const child = spawn(cmd, args, {
    cwd: cwd || TEMP_BASE,
    env: env || process.env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  liveChildren.add(child);
  const out = { child, pid: child.pid, stdout: '', stderr: '', code: undefined, signal: undefined, error: null, exited: false };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  const cap = 4 * 1024 * 1024;
  child.stdout.on('data', (chunk) => { if (out.stdout.length < cap) out.stdout += chunk.slice(0, cap - out.stdout.length); });
  child.stderr.on('data', (chunk) => { if (out.stderr.length < cap) out.stderr += chunk.slice(0, cap - out.stderr.length); });
  out.closed = new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      out.exited = true;
      liveChildren.delete(child);
      resolve(out);
    };
    child.on('close', (code, signal) => { out.code = code; out.signal = signal; finish(); });
    child.on('error', (error) => { out.error = error; finish(); });
  });
  return out;
}

async function awaitExit(out, timeoutMs = 20000) {
  try {
    return await withTimeout(out.closed, timeoutMs, `process ${out.pid} exit`);
  } catch (error) {
    if (out.pid) forceKillTree(out.pid);
    throw new Error(`${error.message}; partial stderr=${String(out.stderr).slice(-700)}`);
  }
}

function findProbePidFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        stack.push(full);
      } else if (entry.isFile() && entry.name === 'pids.json' && full.split(path.sep).includes('probe')) {
        out.push(full);
      }
    }
  }
  return out;
}

async function reapLeftovers() {
  for (const child of [...liveChildren]) {
    if (child.pid && child.exitCode === null) forceKillTree(child.pid);
  }
  // Any fake DSH sleeper that outlived its root must not leak into the developer machine.
  for (const s of createdStations) {
    const pf = path.join(s.root, 'tools', 'probe', 'pids.json');
    if (!exists(pf)) continue;
    try {
      const pids = readJson(pf);
      for (const pid of [pids.rootPid, pids.sleeperPid]) {
        if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && isPidAlive(pid)) forceKillTree(pid);
      }
    } catch { /* ignore */ }
  }
  await sleep(80);
}

// ---------------------------------------------------------------------------
// Fake DSH (written into each temp root; never the real DSH).
// Protocol emulation:
//   MODE=success | error | aborted | no-final | empty | bad-json | session-mismatch |
//        long | artifacts | bulk | noisy
// First stdin line selects mode; the full stdin is recorded verbatim as data.
// ---------------------------------------------------------------------------
const FAKE_DSH_SOURCE = String.raw`#!/usr/bin/env node
// fake-dsh.mjs — generated by verify-v32-station-worker.mjs; NOT a real DSH. Writes only under its own tools/probe dir.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const probeDir = path.join(here, 'probe');
fs.mkdirSync(probeDir, { recursive: true });
const countFile = path.join(probeDir, 'count.json');
let invocationNo = 0;
try { invocationNo = Number(JSON.parse(fs.readFileSync(countFile, 'utf8')).count) || 0; } catch {}
invocationNo += 1;
fs.writeFileSync(countFile, JSON.stringify({ count: invocationNo }), 'utf8');

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const firstLine = (raw.split(/\r?\n/, 1)[0] || '');
const modeMatch = /^MODE=([a-z-]+)/.exec(firstLine);
const mode = modeMatch ? modeMatch[1] : 'success';
const env = process.env;
const keys = Object.keys(env);
const hasEnv = (name) => keys.some((k) => k.toUpperCase() === name.toUpperCase());
const hasPath = keys.some((k) => k.toLowerCase() === 'path' && String(env[k] || '').length > 0);
const invocation = {
  n: invocationNo,
  mode,
  stdin: raw,
  argv: process.argv.slice(2),
  cwd: process.cwd(),
  argvContainsPromptMarker: process.argv.some((a) => a.includes('MODE=') || a.includes('机密正文')),
  env: {
    dshHome: env.DSH_HOME ?? null,
    dshAgentsHome: env.DSH_AGENTS_HOME ?? null,
    telemetryDisabled: env.DSH_TELEMETRY_DISABLED ?? null,
    hasPermissionMode: hasEnv('DSH_PERMISSION_MODE'),
    hasDeepseekApiKey: hasEnv('DEEPSEEK_API_KEY'),
    hasDeepseekBaseUrl: hasEnv('DEEPSEEK_BASE_URL'),
    hasDshSentinel: hasEnv('DSH_SOME_SENTINEL'),
    hasPath,
    keysWithPrefix: keys.filter((k) => /^(DSH_|DEEPSEEK_)/i.test(k)).sort(),
  },
};
fs.writeFileSync(path.join(probeDir, 'invocation-' + invocationNo + '.json'), JSON.stringify(invocation, null, 2), 'utf8');

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const session = (id) => emit({ type: 'session', sessionId: id, cwd: process.cwd() });
const finalEvent = (id, kind, text, extra) => emit({ type: 'final', sessionId: id, reason: Object.assign({ kind }, extra || {}), text });
const SESSION_OK = 'session-ok-1';
const FINAL_TEXT = ' \n最终答复：第一行\n第二行 —— 保留原样。\t \n';

if (mode === 'success') {
  session(SESSION_OK);
  emit({ type: 'status', phase: 'turn_start' });
  emit({ type: 'thinking', text: '内部思考不应进入答复' });
  emit({ type: 'text', text: '中间文字不应进入答复' });
  emit({ type: 'tool_call', name: 'read', args: {} });
  emit({ type: 'tool_result', status: 'completed' });
  emit({ type: 'final', sessionId: SESSION_OK, reason: { kind: 'completed' }, text: FINAL_TEXT });
} else if (mode === 'error') {
  session('session-err-1');
  emit({ type: 'text', text: '不完整的中间输出' });
  emit({ type: 'final', sessionId: 'session-err-1', reason: { kind: 'error', error: { code: 'SENTINEL_UPSTREAM', message: '模拟模型失败' } }, text: '' });
  process.exitCode = 1;
} else if (mode === 'aborted') {
  session('session-aborted-1');
  emit({ type: 'text', text: '部分文字' });
  emit({ type: 'final', sessionId: 'session-aborted-1', reason: { kind: 'aborted' }, text: '部分文字' });
  process.exitCode = 0;
} else if (mode === 'no-final') {
  session('session-nofinal-1');
  emit({ type: 'text', text: '半截输出，不应被当成答复' });
  process.exitCode = 0;
} else if (mode === 'empty') {
  session('session-empty-1');
  emit({ type: 'final', sessionId: 'session-empty-1', reason: { kind: 'completed' }, text: '   \n\t  ' });
  process.exitCode = 0;
} else if (mode === 'bad-json') {
  process.stdout.write('this-is-not-json\n');
  session('session-badjson-1');
  emit({ type: 'final', sessionId: 'session-badjson-1', reason: { kind: 'completed' }, text: '坏 JSON 行之后不应被当作成功' });
  process.exitCode = 0;
} else if (mode === 'session-mismatch') {
  emit({ type: 'session', sessionId: 'session-first-1', cwd: process.cwd() });
  emit({ type: 'final', sessionId: 'session-other-2', reason: { kind: 'completed' }, text: 'session 不一致的 final 不应被接受' });
  process.exitCode = 0;
} else if (mode === 'long') {
  session('session-long-1');
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });
  fs.writeFileSync(path.join(probeDir, 'pids.json'), JSON.stringify({ rootPid: process.pid, sleeperPid: sleeper.pid }), 'utf8');
  setInterval(() => {}, 1000);
} else if (mode === 'artifacts') {
  fs.mkdirSync('notes/deep', { recursive: true });
  fs.writeFileSync('notes/deep/new.md', '新增：深层路径文件\n', 'utf8');
  fs.writeFileSync('existing.md', '修改后的内容：比原来长一些，包含中文。\n', 'utf8');
  const st = fs.statSync('same-size.txt');
  fs.writeFileSync('same-size.txt', 'BBBB', 'utf8');
  fs.utimesSync('same-size.txt', st.atime, st.mtime);
  fs.writeFileSync('large.bin', Buffer.alloc(5000, 0x61));
  fs.writeFileSync('a-new.txt', 'alpha-new\n', 'utf8');
  fs.writeFileSync('b-new.txt', 'beta-new\n', 'utf8');
  fs.writeFileSync('z-new.txt', 'zeta-new\n', 'utf8');
  fs.mkdirSync('.git', { recursive: true });
  fs.writeFileSync('.git/ignored.txt', 'git 内部修改不应进入 artifacts\n', 'utf8');
  // O1：这些依赖/内部目录里新增或修改的文件永远不进入产物清单（整棵跳过）。
  fs.mkdirSync('node_modules/pkg', { recursive: true });
  fs.writeFileSync('node_modules/pkg/index.js', 'module.exports = 42;\n', 'utf8');
  fs.writeFileSync('node_modules/pkg/old.js', 'changed inside node_modules\n', 'utf8');
  fs.mkdirSync('.venv/lib', { recursive: true });
  fs.writeFileSync('.venv/lib/cache.py', 'venv cache changed\n', 'utf8');
  fs.mkdirSync('dist', { recursive: true });
  fs.writeFileSync('dist/out.js', 'built output changed\n', 'utf8');
  try { fs.unlinkSync('to-delete.txt'); } catch {}
  session('session-artifacts-1');
  finalEvent('session-artifacts-1', 'completed', '产物已生成，见清单。');
} else if (mode === 'bulk') {
  // O1：任务执行中新建 2500 个普通文件，越过 MAX_SNAPSHOT_FILES=2000。
  const dirs = [];
  for (let d = 0; d < 5; d += 1) {
    const sub = 'bulk-out/dir-' + d;
    fs.mkdirSync(sub, { recursive: true });
    dirs.push(sub);
  }
  const jobs = [];
  for (let i = 0; i < 2500; i += 1) jobs.push(dirs[Math.floor(i / 500)] + '/f-' + (i % 500) + '.txt');
  let next = 0;
  const writeWorker = async () => {
    for (;;) {
      const idx = next++;
      if (idx >= jobs.length) return;
      await fs.promises.writeFile(jobs[idx], '', 'utf8');
    }
  };
  await Promise.all(Array.from({ length: 64 }, () => writeWorker()));
  session('session-bulk-1');
  finalEvent('session-bulk-1', 'completed', '批量文件已生成。');
} else if (mode === 'noisy') {
  session('session-noisy-1');
  const big = '诊'.repeat(120);
  for (let i = 0; i < 1400; i += 1) emit({ type: 'thinking', text: big });
  process.stderr.write('诊断噪声 stderr '.repeat(30000) + '\n');
  finalEvent('session-noisy-1', 'completed', '噪声之后仍然是完整答复。');
} else {
  process.stderr.write('fake-dsh: unknown mode\n');
  process.exitCode = 2;
}
`;

// ---------------------------------------------------------------------------
// Station fixture helpers
// ---------------------------------------------------------------------------
function createStation(name, configOverrides = {}) {
  const root = path.join(TEMP_BASE, name);
  fs.mkdirSync(path.join(root, 'station', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home'), { recursive: true });
  fs.mkdirSync(path.join(root, 'workspace'), { recursive: true });
  fs.copyFileSync(WORKER_SRC, path.join(root, 'station', 'bin', 'worker.mjs'));
  fs.writeFileSync(path.join(root, 'tools', 'fake-dsh.mjs'), FAKE_DSH_SOURCE, 'utf8');
  const cfg = {
    formatVersion: 1,
    nodeId: BASELINE_NODE_ID,
    root,
    workDir: root,
    workspaceDir: path.join(root, 'workspace'),
    artifactsDir: path.join(root, 'artifacts'),
    dshHome: path.join(root, 'home'),
    nodeExe: process.execPath,
    dshEntry: path.join(root, 'tools', 'fake-dsh.mjs'),
    profile: 'superfish-station',
    taskTimeoutMs: 900000,
    createdAt: new Date().toISOString(),
    workerVersion: '1.1.0',
    ...configOverrides,
  };
  writeJson(path.join(root, 'station', 'config.json'), cfg);
  const station = { name, root, cfg, workspaceDir: cfg.workspaceDir };
  createdStations.push(station);
  return station;
}

const stationDir = (s, ...parts) => path.join(s.root, 'station', ...parts);
const inboxDir = (s) => stationDir(s, 'inbox');
const outboxPath = (s, taskId) => stationDir(s, 'outbox', `${taskId}.json`);
const statePath = (s, taskId) => stationDir(s, 'state', `${taskId}.json`);
const probeDir = (s) => path.join(s.root, 'tools', 'probe');
const taskStateDir = (s, taskId) => stationDir(s, 'state', taskId);

function makeTask(taskId, prompt, extra = {}) {
  return {
    protocol: 1,
    taskId,
    nodeId: BASELINE_NODE_ID,
    botId: 'bot_verify_01',
    botName: '验证 BOT',
    projectId: 'proj_verify_01',
    roomId: 'room_verify_01',
    roomMessageId: `msg_${taskId}`,
    threadId: 'thread_verify_01',
    createdAt: new Date().toISOString(),
    prompt,
    ...extra,
  };
}

function enqueueTask(s, task, fileName = `${task.taskId}.json`) {
  const dir = inboxDir(s);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, fileName);
  const tmp = path.join(dir, `.enqueue-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(task)}\n`, 'utf8');
  fs.renameSync(tmp, target);
  return target;
}

function workerEnv(s, extra = {}) {
  return {
    ...process.env,
    DSH_PERMISSION_MODE: 'danger-full-access',
    DEEPSEEK_API_KEY: 'sentinel-not-a-real-key',
    DEEPSEEK_BASE_URL: 'http://sentinel.invalid',
    DSH_SOME_SENTINEL: 'sentinel',
    DSH_HOME: path.join(s.root, 'wrong-home-sentinel'),
    ...extra,
  };
}

function launchWorker(s, args) {
  return spawnCaptured(process.execPath, [path.join(s.root, 'station', 'bin', 'worker.mjs'), ...args], {
    cwd: TEMP_BASE,
    env: workerEnv(s),
  });
}

async function runWorkerOnce(s, { rootArg = true, timeoutMs = 20000 } = {}) {
  const out = launchWorker(s, [...(rootArg ? ['--root', s.root] : []), '--once']);
  return await awaitExit(out, timeoutMs);
}

async function runWorkerCli(s, args, { timeoutMs = 10000 } = {}) {
  const out = launchWorker(s, ['--root', s.root, ...args]);
  return await awaitExit(out, timeoutMs);
}

function readInvocation(s, n = 1) {
  return readJson(path.join(probeDir(s), `invocation-${n}.json`));
}

function countInvocations(s) {
  try {
    return Number(readJson(path.join(probeDir(s), 'count.json')).count) || 0;
  } catch {
    return 0;
  }
}

function readWorkerJson(s) {
  return readJson(stationDir(s, 'state', 'worker.json'));
}

function installedWorkerPath(s) {
  return path.join(s.root, 'station', 'bin', 'worker.mjs');
}

function installedWorkerSha(s) {
  return sha256File(installedWorkerPath(s));
}

/** 在 dir 下铺 count 个普通小文件（O1 workspace 预置超限场景）；并发 64 写入以避开逐文件同步开销。 */
async function createBulkFiles(dir, prefix, count) {
  const dirs = [];
  for (let d = 0; d * 500 < count; d += 1) {
    const sub = path.join(dir, `${prefix}-dir-${d}`);
    fs.mkdirSync(sub, { recursive: true });
    dirs.push(sub);
  }
  const jobs = [];
  for (let i = 0; i < count; i += 1) jobs.push(path.join(dirs[Math.floor(i / 500)], `f-${i % 500}.txt`));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const idx = next++;
      if (idx >= jobs.length) return;
      await fs.promises.writeFile(jobs[idx], '', 'utf8');
    }
  };
  await Promise.all(Array.from({ length: 64 }, () => worker()));
  return jobs.length;
}

function listFilesRecursive(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('00 纯函数: 超时常量/解析、安全路径、默认传输限额、子进程 env 剥离', async () => {
  const m = await import(pathToFileURL(WORKER_SRC).href);
  eq(m.WORKER_VERSION, '1.1.0');
  eq(m.WORKER_PROTOCOL, 1);
  eq([m.ARTIFACT_MAX_FILE_BYTES, m.ARTIFACT_MAX_FILES, m.ARTIFACT_MAX_TOTAL_BYTES], [8 * 1024 * 1024, 20, 32 * 1024 * 1024], '契约默认产物限额');
  eq([m.DEFAULT_TASK_TIMEOUT_MS, m.MAX_TASK_TIMEOUT_MS, m.MAX_SNAPSHOT_FILES], [900000, 1800000, 2000]);
  eq([...m.SNAPSHOT_IGNORED_DIRS].sort(), ['.git', '.venv', '__pycache__', 'build', 'dist', 'node_modules', 'venv'].sort(), 'O1 默认忽略目录集');
  eq(m.parseWindowsCommandLine('"C:\\Program Files\\node.exe" "D:\\应用 目录\\station\\bin\\worker.mjs" --root "D:\\应用 目录" --flag a'),
    ['C:\\Program Files\\node.exe', 'D:\\应用 目录\\station\\bin\\worker.mjs', '--root', 'D:\\应用 目录', '--flag', 'a'], 'O4 Windows CommandLine 解析（空格/中文路径）');
  eq(m.resolveTaskTimeoutMs(undefined, 300), 300, 'config 可下调超时便于测试');
  eq(m.resolveTaskTimeoutMs(undefined, undefined), 900000);
  eq(m.resolveTaskTimeoutMs(undefined, 99999999), 1800000, 'config 上限 clamp');
  eq(m.resolveTaskTimeoutMs(undefined, -5), 900000, '无效 config 回退默认');
  eq(m.resolveTaskTimeoutMs(5000, 300), 5000, 'task.timeoutMs 合理覆盖');
  eq(m.resolveTaskTimeoutMs(500, 300), 300, 'task.timeoutMs 过小被忽略');
  eq(m.resolveTaskTimeoutMs(1800001, 300), 300, 'task.timeoutMs 过大被忽略');
  eq(m.resolveTaskTimeoutMs('100', 300), 300, '非数字 task.timeoutMs 被忽略');
  for (const okId of ['stask_verify_0001', 'abcdefgh', 'A_B-c_12345']) check(m.isSafeTaskId(okId), `safe id ${okId}`);
  for (const badId of ['short', '../escape', 'bad id_12345', 'a'.repeat(65), '', null]) check(!m.isSafeTaskId(badId), `unsafe id ${String(badId)}`);
  check(m.isSafeRelPath('a/b.txt'));
  check(m.isSafeRelPath('notes/deep/new.md'));
  for (const bad of ['../a', '/abs', 'C:/x', 'a\\b', 'a/../b', 'a/./b', 'a//b', 'a/\u0000b', 'a/\nb', 'a:b', '', '.', '..']) {
    check(!m.isSafeRelPath(bad), `unsafe relPath ${JSON.stringify(bad)}`);
  }

  const synth = (prefix, count, size) => Array.from({ length: count }, (_, i) => ({
    relPath: `${prefix}-${String(i).padStart(2, '0')}.bin`, sizeBytes: size, sha256: '0'.repeat(64),
  }));
  let out = m.applyTransferLimits(synth('a', 21, 1024 * 1024));
  eq(out.filter((a) => a.transferable).length, 20, '默认最多 20 个 transferable');
  eq(out[20].transferable, false, '第 21 个超数量限额');
  out = m.applyTransferLimits([
    { relPath: 'b', sizeBytes: 8 * 1024 * 1024, sha256: '0'.repeat(64) },
    { relPath: 'a', sizeBytes: 8 * 1024 * 1024 + 1, sha256: '0'.repeat(64) },
  ]);
  eq(out[0].relPath, 'a');
  eq([out[0].transferable, out[1].transferable], [false, true], '单文件 >8MiB false；8MiB 边界 true；输出按 relPath 排序');
  out = m.applyTransferLimits(synth('c', 9, 4 * 1024 * 1024));
  eq(out.filter((a) => a.transferable).length, 8, '累计 >32MiB 截断');
  out = m.applyTransferLimits(synth('d', 5, 1024), { maxFileBytes: 2048, maxFiles: 2, maxTotalBytes: 100000 });
  eq(out.map((a) => a.transferable), [true, true, false, false, false], '收紧的 maxFiles 生效');
  for (const item of out) eq(Object.keys(item).sort(), ['relPath', 'sha256', 'sizeBytes', 'transferable'], 'artifact 字段固定');

  const env = m.buildChildEnv({
    PATH: 'x', Path: 'keep', SystemRoot: 'y', USERPROFILE: 'z', NORMAL_VAR: 'keep', ELECTRON_RUN_AS_NODE: '1',
    DSH_PERMISSION_MODE: 'danger-full-access', DSH_HOME: 'bad', Deepseek_API_KEY: 'k', DEEPSEEK_BASE_URL: 'u',
    GITHUB_TOKEN: 't', MY_SECRET: 's', DB_PASSWORD: 'p', SOME_CREDENTIAL: 'c',
  }, { dshHome: 'H:/dsh-home' });
  eq(env.PATH, 'x');
  eq(env.Path, 'keep');
  eq(env.SystemRoot, 'y');
  eq(env.USERPROFILE, 'z');
  eq(env.NORMAL_VAR, 'keep');
  eq(env.ELECTRON_RUN_AS_NODE, '1', 'Electron-as-Node 复跑需要保留');
  eq(env.DSH_HOME, 'H:/dsh-home');
  eq(env.DSH_AGENTS_HOME, path.join('H:/dsh-home', '.agents'));
  eq(env.DSH_TELEMETRY_DISABLED, '1');
  for (const key of ['DSH_PERMISSION_MODE', 'Deepseek_API_KEY', 'DEEPSEEK_BASE_URL', 'GITHUB_TOKEN', 'MY_SECRET', 'DB_PASSWORD', 'SOME_CREDENTIAL']) {
    check(!(key in env), `${key} 必须被剥离`);
  }
});

test('01 正常完成: 默认 root 推导、stdin 多行中文 prompt、仅最后一个 final.text/无 error', async () => {
  const s = createStation('success-default-root');
  const prompt = 'MODE=success\n请完成一个多行中文任务：\n- 第一行包含「机密正文」与 emoji 🚀\n- 第二行：不要把我放进 argv\n结束。';
  const task = makeTask('stask_verify_success_0001', prompt, { createdAt: '2026-12-18T21:00:00.000Z' });
  enqueueTask(s, task);

  // 不传 --root：worker 必须从 <root>/station/bin/worker.mjs 的位置推导出 root。
  const res = await runWorkerOnce(s, { rootArg: false });
  eq(res.code, 0, `worker exit code (stderr=${res.stderr.slice(0, 500)})`);

  const inv = readInvocation(s, 1);
  eq(inv.mode, 'success');
  eq(inv.stdin, prompt, 'stdin 必须逐字节等于 prompt（不增删换行）');
  eq(inv.argvContainsPromptMarker, false, 'prompt 不得出现在 argv');
  eq(countInvocations(s), 1);

  const ob = readJson(outboxPath(s, task.taskId));
  eq(Object.keys(ob).sort(), ['artifacts', 'botId', 'botName', 'finishedAt', 'nodeId', 'protocol', 'replyText', 'sessionId', 'startedAt', 'status', 'taskId', 'workerVersion'].sort(), '成功 outbox 字段集合');
  eq(ob.protocol, 1);
  eq(ob.taskId, task.taskId);
  eq(ob.nodeId, s.cfg.nodeId);
  eq(ob.botId, task.botId);
  eq(ob.botName, task.botName);
  eq(ob.status, 'completed');
  eq(ob.replyText, ' \n最终答复：第一行\n第二行 —— 保留原样。\t \n', 'replyText 必须原样等于 final.text（不 trim，不拼中间 text）');
  check(!('error' in ob), '成功 outbox 不得含 error 字段');
  eq(ob.sessionId, 'session-ok-1');
  eq(ob.workerVersion, '1.1.0');
  eq(ob.artifacts, []);
  check(Number.isFinite(Date.parse(ob.startedAt)) && Number.isFinite(Date.parse(ob.finishedAt)), 'startedAt/finishedAt 为 ISO 时间');
  check(Date.parse(ob.startedAt) <= Date.parse(ob.finishedAt), 'startedAt <= finishedAt');

  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'completed');
  eq(st.sessionId, 'session-ok-1');
  eq(st.error, undefined);
  eq(st.attempts, 1);
  eq(st.exitCode, 0);
  check(typeof st.finishedAt === 'string' && Number.isFinite(Date.parse(st.finishedAt)));
  check(typeof st.pid === 'number' && st.pid > 0, 'state.pid worker pid');
  check(!exists(path.join(inboxDir(s), `${task.taskId}.json`)), 'inbox 原件已被认领移走');
  check(!exists(stationDir(s, 'state', `${task.taskId}.claimed`)), 'Y-02: 终态后 .claimed（原始 prompt）已清理');
  check(!exists(stationDir(s, 'worker.lock')), '退出后 worker.lock 已释放');
  const wj = readWorkerJson(s);
  check(['idle', 'stopping'].includes(wj.state), `final worker.json state=${wj.state}`);
  eq(wj.currentTaskId, null);
  eq(wj.nodeId, s.cfg.nodeId);
  eq(wj.version, '1.1.0');
  eq(wj.pid !== undefined, true);
  check(/^[0-9a-f]{64}$/.test(wj.assetSha256), 'O3: worker.json.assetSha256 为 64 位小写 hex');
  eq(wj.assetSha256, installedWorkerSha(s), 'O3: assetSha256 等于磁盘 worker.mjs SHA-256');
  check(typeof wj.startedAt === 'string' && typeof wj.heartbeatAt === 'string');
  check(wj.workspace && typeof wj.workspace === 'object', 'worker.json.workspace 摘要随心跳输出');
  eq(wj.workspace.limit, 2000, 'workspace.limit = MAX_SNAPSHOT_FILES');
  eq(wj.workspace.overLimit, false, '正常 workspace overLimit=false');
  eq(wj.workspace.truncated, false, '正常 workspace truncated=false');
  check(Number.isFinite(Date.parse(wj.workspace.checkedAt)), 'workspace.checkedAt 为 ISO 时间');

  // 受控日志不含 prompt 全文；outbox 不含本机绝对路径（cwd）。
  const logText = fs.readFileSync(stationDir(s, 'logs', `${task.taskId}.log`), 'utf8');
  check(!logText.includes('机密正文') && !logText.includes('MODE=success'), 'logs/<taskId>.log 不得含 prompt 全文');
  check(!logText.includes(prompt), 'logs 不得含 prompt 全文');
  const obText = fs.readFileSync(outboxPath(s, task.taskId), 'utf8');
  check(!obText.includes(s.root) && !obText.includes(s.root.replace(/\\/g, '\\\\')), 'outbox 不得包含本机绝对路径/cwd');
  const raw = fs.readFileSync(path.join(taskStateDir(s, task.taskId), 'stdout.ndjson'), 'utf8');
  check(raw.includes('"session-ok-1"') && raw.includes('"final"'), '原始 stdout 诊断已落盘');
  check(raw.length <= 256 * 1024, '原始 stdout 落盘限长');
});

test('02 调用契约: --profile/--json/--permission-mode workspace-write/--approval-policy never、cwd、env 隔离', async () => {
  const s = createStation('invocation-contract');
  const task = makeTask('stask_verify_invoke_0001', 'MODE=success\n调用参数检查');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, `exit code (stderr=${res.stderr.slice(0, 500)})`);

  const inv = readInvocation(s, 1);
  eq(inv.argv, ['--profile', 'superfish-station', '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never'], 'DSH argv 顺序与值（launcher flags 在前）');
  eq(inv.cwd, s.workspaceDir, '子进程 cwd 必须为 config.workspaceDir');
  eq(inv.env.dshHome, s.cfg.dshHome);
  eq(inv.env.dshAgentsHome, path.join(s.cfg.dshHome, '.agents'));
  eq(inv.env.telemetryDisabled, '1');
  eq(inv.env.hasPermissionMode, false, '不得继承 DSH_PERMISSION_MODE');
  eq(inv.env.hasDeepseekApiKey, false, '不得继承/传递 DEEPSEEK_API_KEY');
  eq(inv.env.hasDeepseekBaseUrl, false, '不得继承 DEEPSEEK_BASE_URL');
  eq(inv.env.hasDshSentinel, false, '不得继承 DSH_SOME_SENTINEL');
  eq(inv.env.hasPath, true, '保留 PATH/Path 以供运行');
  eq(inv.env.keysWithPrefix, ['DSH_AGENTS_HOME', 'DSH_HOME', 'DSH_TELEMETRY_DISABLED'], '子进程只应有 worker 显式设置的 DSH_* 变量');
  eq(inv.argvContainsPromptMarker, false, 'prompt 不进 argv');
});

test('03 失败: final.reason.kind=error + exit 1 → DSH_EXIT_NONZERO，error.message 含上游 code/message', async () => {
  const s = createStation('fail-error-exit1');
  const task = makeTask('stask_verify_error_0001', 'MODE=error\n模拟上游错误');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, `worker should survive failed task (stderr=${res.stderr.slice(0, 400)})`);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_EXIT_NONZERO');
  check(ob.error.message.includes('SENTINEL_UPSTREAM') && ob.error.message.includes('模拟模型失败'), `error.message 应含上游 code/message: ${ob.error.message}`);
  eq(ob.sessionId, 'session-err-1');
  eq(ob.artifacts, []);
  check(!('replyText' in ob && ob.replyText.length > 0));
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'failed');
  eq(st.error.code, 'DSH_EXIT_NONZERO');
  eq(st.exitCode, 1);
  eq(st.sessionId, 'session-err-1');
  check(!exists(stationDir(s, 'state', `${task.taskId}.claimed`)), 'Y-02: DSH 失败终态后 .claimed 同样清理');
  eq(countInvocations(s), 1);
});

test('04 失败: exit 0 但 final.reason.kind=aborted → DSH_NONCOMPLETED，不得当成功', async () => {
  const s = createStation('fail-aborted');
  const task = makeTask('stask_verify_aborted_0001', 'MODE=aborted\n非 completed');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_NONCOMPLETED');
  check(ob.error.message.includes('aborted'), 'message 提及 reason.kind');
  eq(ob.sessionId, 'session-aborted-1');
  eq(ob.artifacts, []);
  eq(readJson(statePath(s, task.taskId)).status, 'failed');
});

test('05 失败: 无 final（exit 0）→ DSH_NO_FINAL，中间 text 不得当答复', async () => {
  const s = createStation('fail-no-final');
  const task = makeTask('stask_verify_nofinal_0001', 'MODE=no-final\n没有 final');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_NO_FINAL');
  eq(ob.sessionId, 'session-nofinal-1');
  eq(ob.artifacts, []);
  const obText = fs.readFileSync(outboxPath(s, task.taskId), 'utf8');
  check(!obText.includes('半截输出'), '中间 text 不得泄漏进失败 outbox 的 replyText');
});

test('06 失败: completed 但 final.text 空白 → DSH_EMPTY_REPLY', async () => {
  const s = createStation('fail-empty');
  const task = makeTask('stask_verify_empty_0001', 'MODE=empty\n空白答复');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_EMPTY_REPLY');
  eq(ob.sessionId, 'session-empty-1');
  eq(ob.artifacts, []);
});

test('07 失败: stdout 非 JSON 协议行即使后续 final 完整且 exit 0 → DSH_PROTOCOL', async () => {
  const s = createStation('fail-bad-json');
  const task = makeTask('stask_verify_badjson_0001', 'MODE=bad-json\n坏 JSON 行');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_PROTOCOL');
  check(ob.error.message.includes('不是合法 JSON'), `message: ${ob.error.message}`);
  eq(ob.artifacts, []);
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'failed');
  eq(st.protocolErrors, 1);
});

test('08 失败: final.sessionId 与首个 session 不一致 → DSH_PROTOCOL', async () => {
  const s = createStation('fail-session-mismatch');
  const task = makeTask('stask_verify_sessmismatch_0001', 'MODE=session-mismatch\nsession 不一致');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.replyText, '');
  eq(ob.error.code, 'DSH_PROTOCOL');
  check(ob.error.message.includes('sessionId'), `message: ${ob.error.message}`);
});

test('09 墙钟超时: 先标 timedOut 再 taskkill /T /F 杀整棵树（含孙进程）→ TASK_TIMEOUT，有限时间返回', async () => {
  const s = createStation('timeout-tree', { taskTimeoutMs: 800, heartbeatIntervalMs: 120 });
  // 故意给一个不合理的 task.timeoutMs=500（<1000）：必须被忽略并回退 config.taskTimeoutMs=800。
  const task = makeTask('stask_verify_timeout_0001', 'MODE=long\n超时任务', { timeoutMs: 500 });
  enqueueTask(s, task);
  const started = Date.now();
  const res = await runWorkerOnce(s, { timeoutMs: 15000 });
  const elapsed = Date.now() - started;
  eq(res.code, 0, `worker should exit cleanly after timeout (stderr=${res.stderr.slice(0, 500)})`);
  // 超时判定必须贴近配置的墙钟（不是等 DSH 自己退）：timedOutAt - startedAt ≈ 800ms；上限放宽防共享机抖动。
  const timedOutDelayMs = Date.parse(readJson(statePath(s, task.taskId)).timedOutAt) - Date.parse(readJson(statePath(s, task.taskId)).startedAt);
  check(timedOutDelayMs >= 500 && timedOutDelayMs < 5000, `墙钟超时应在配置的 800ms 附近触发，实际 ${timedOutDelayMs}ms`);
  // Windows 上 worker 启动 + taskkill.exe 自身启动有固定开销（共享机上 1.5~3s 不等）；总耗时上限只防挂死，
  // 另有 pids 死亡断言严格证明整棵树被杀（不依赖某个脆弱的毫秒阈值）。
  check(elapsed < 12000, `超时任务应在有限时间返回（elapsed=${elapsed}ms，期望 <12000）`);

  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.error.code, 'TASK_TIMEOUT');
  eq(ob.replyText, '');
  eq(ob.artifacts, []);
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'failed');
  eq(st.timedOut, true, 'state 必须记录 timedOut 标记');
  eq(st.error.code, 'TASK_TIMEOUT');
  eq(st.timeoutMs, 800, '不合理的 task.timeoutMs 回退 config.taskTimeoutMs');
  eq(countInvocations(s), 1);

  const pidsFile = path.join(probeDir(s), 'pids.json');
  check(exists(pidsFile), 'fake DSH 应已写出 root/sleeper pids');
  const pids = readJson(pidsFile);
  check(Number.isInteger(pids.rootPid) && Number.isInteger(pids.sleeperPid), 'pid 文件含 rootPid/sleeperPid');
  await waitPidDead(pids.rootPid, 3000);
  await waitPidDead(pids.sleeperPid, 3000);
  check(!isPidAlive(pids.rootPid), 'fake DSH 根进程必须被杀死');
  check(!isPidAlive(pids.sleeperPid), 'fake DSH 孙进程必须随 /T 被杀');
  check(!exists(stationDir(s, 'worker.lock')), '超时退出后锁释放');
});

test('10 产物: 新增/修改（含同 size 同 mtime 内容变化）列 sha256/size，未变/删除/.git 排除，限额 transferable=false', async () => {
  const s = createStation('artifacts', { artifactMaxFileBytes: 1000, artifactMaxFiles: 3, artifactMaxTotalBytes: 2000000 });
  const ws = s.workspaceDir;
  fs.writeFileSync(path.join(ws, 'existing.md'), '旧内容\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'unchanged.txt'), '保持不动\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'same-size.txt'), 'AAAA', 'utf8');
  // 整秒 mtime：fake 在重写等长内容后能精确还原到同一个 mtimeMs，从而验证内容 sha256 检测。
  const fixedMtime = new Date('2026-12-18T12:00:00.000Z');
  fs.utimesSync(path.join(ws, 'same-size.txt'), fixedMtime, fixedMtime);
  fs.writeFileSync(path.join(ws, 'to-delete.txt'), '将被删除\n', 'utf8');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'sub', 'keep.txt'), '子目录不变\n', 'utf8');
  fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'old.js'), 'module.exports = 1;\n', 'utf8');
  const beforeSameMtime = fs.statSync(path.join(ws, 'same-size.txt')).mtimeMs;

  const task = makeTask('stask_verify_artifacts_0001', 'MODE=artifacts\n产物测试');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, `exit (stderr=${res.stderr.slice(0, 500)})`);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'completed');
  eq(ob.replyText, '产物已生成，见清单。');

  const expectedPaths = ['a-new.txt', 'b-new.txt', 'existing.md', 'large.bin', 'notes/deep/new.md', 'same-size.txt', 'z-new.txt'];
  eq(ob.artifacts.map((a) => a.relPath), expectedPaths, 'artifacts 必须按 relPath 排序且只含新增/修改（同 size 同 mtime 内容变化也要命中）');
  for (const a of ob.artifacts) {
    eq(Object.keys(a).sort(), ['relPath', 'sha256', 'sizeBytes', 'transferable'], `artifact 字段固定: ${a.relPath}`);
    check(!a.relPath.startsWith('/') && !a.relPath.includes('\\') && !/^[A-Za-z]:/.test(a.relPath), `relPath 无绝对/盘符/反斜杠: ${a.relPath}`);
    check(a.relPath.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), `relPath 无 ..: ${a.relPath}`);
    const full = path.join(ws, ...a.relPath.split('/'));
    eq(a.sizeBytes, fs.statSync(full).size, `size 正确: ${a.relPath}`);
    eq(a.sha256, sha256File(full), `sha256 正确: ${a.relPath}`);
    check(/^[0-9a-f]{64}$/.test(a.sha256), `sha256 64 hex: ${a.relPath}`);
  }
  const transferableMap = Object.fromEntries(ob.artifacts.map((a) => [a.relPath, a.transferable]));
  eq(transferableMap, {
    'a-new.txt': true,
    'b-new.txt': true,
    'existing.md': true,
    'large.bin': false,
    'notes/deep/new.md': false,
    'same-size.txt': false,
    'z-new.txt': false,
  }, '限额: 前 3 个小文件 transferable=true，>1000B 或超数量均 false；大文件元数据仍列出');
  check(ob.artifacts.find((a) => a.relPath === 'same-size.txt').sizeBytes === 4, 'same-size.txt 修改后仍 4 字节');
  check(fs.statSync(path.join(ws, 'same-size.txt')).mtimeMs === beforeSameMtime, 'same-size.txt mtime 被 fake 还原（靠 sha256 检测）');
  const listed = new Set(ob.artifacts.map((a) => a.relPath));
  for (const absent of [
    'unchanged.txt', 'sub/keep.txt', 'to-delete.txt', '.git/ignored.txt',
    'node_modules/pkg/index.js', 'node_modules/pkg/old.js', '.venv/lib/cache.py', 'dist/out.js',
  ]) {
    check(!listed.has(absent), `${absent} 必须被排除`);
  }
  check(!fs.existsSync(path.join(ws, 'to-delete.txt')) && fs.existsSync(path.join(ws, '.git', 'ignored.txt')), 'fake 确实删除/创建了对照文件');
  check(exists(path.join(ws, 'node_modules', 'pkg', 'index.js')) && exists(path.join(ws, 'node_modules', 'pkg', 'old.js'))
    && exists(path.join(ws, '.venv', 'lib', 'cache.py')) && exists(path.join(ws, 'dist', 'out.js')), 'fake 确实在忽略目录内创建/修改了文件（整棵跳过）');
  check(!('artifactsWarning' in ob), '正常采集成功时 outbox 不应有 artifactsWarning');
  eq(ob.artifacts.filter((a) => a.transferable === true).length, 3);
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'completed');
  eq(st.artifactsCount, expectedPaths.length);
  eq(st.transferableArtifacts, 3);
  const obText = fs.readFileSync(outboxPath(s, task.taskId), 'utf8');
  check(!obText.includes(s.root) && !obText.includes('base64') && !obText.includes('旧内容'), 'outbox 只含元数据，不含绝对路径/文件内容');
});

test('11 幂等: 同 taskId 重复投递 + 再次 --once 不重跑、outbox 不覆写，重复件隔离 .duplicate', async () => {
  const s = createStation('idempotency');
  const task = makeTask('stask_verify_idem_0001', 'MODE=success\n幂等测试');
  enqueueTask(s, task);
  let res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  eq(countInvocations(s), 1);
  const ob1 = readJson(outboxPath(s, task.taskId));
  const state1 = readJson(statePath(s, task.taskId));
  eq(ob1.status, 'completed');

  enqueueTask(s, task); // 同 taskId 第二次投递
  res = await runWorkerOnce(s);
  eq(res.code, 0, res.stderr);
  eq(countInvocations(s), 1, '重复投递不得重跑');
  eq(readJson(outboxPath(s, task.taskId)), ob1, 'outbox 不得被覆写');
  eq(readJson(statePath(s, task.taskId)), state1, 'state 不变');
  check(!exists(path.join(inboxDir(s), `${task.taskId}.json`)), '重复 inbox 已移走');
  const dups = fs.readdirSync(stationDir(s, 'state')).filter((n) => n.startsWith(`${task.taskId}.duplicate`));
  check(dups.length >= 1, '重复件应隔离到 state/<taskId>.duplicate');
  const dupText = fs.readFileSync(path.join(stationDir(s, 'state'), dups[0]), 'utf8');
  check(dupText.includes('"promptRedacted": true') && !dupText.includes('幂等测试'), 'Y-02: 重复件归档已脱敏，不含 prompt 全文');

  res = await runWorkerOnce(s); // 再次 --once：空队列
  eq(res.code, 0, res.stderr);
  eq(countInvocations(s), 1);
  eq(readJson(outboxPath(s, task.taskId)), ob1);
});

test('12 启动恢复: 遗留 running state / claimed-only 无存活子进程 → 一次 WORKER_INTERRUPTED failed，不重复执行；后续有效任务照常', async () => {
  const s = createStation('recovery');
  const runningId = 'stask_verify_interrupted_01';
  const claimedOnlyId = 'stask_verify_claimedonly_01';
  const validId = 'stask_verify_afterrecover_0001';
  const stateDir = stationDir(s, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const oldIso = '2026-12-18T20:00:00.000Z';
  writeJson(path.join(stateDir, `${runningId}.json`), {
    protocol: 1, taskId: runningId, nodeId: s.cfg.nodeId, botId: 'bot_dead', botName: '旧任务',
    status: 'running', pid: 999999, childPid: null, acceptedAt: oldIso, startedAt: oldIso, heartbeatAt: oldIso, attempts: 1,
  });
  const claimedTask = makeTask(claimedOnlyId, 'MODE=success\n这条仅认领，恢复后不得执行');
  fs.writeFileSync(path.join(stateDir, `${claimedOnlyId}.claimed`), `${JSON.stringify(claimedTask)}\n`, 'utf8');
  enqueueTask(s, makeTask(validId, 'MODE=success\n恢复后正常新任务'));

  const res = await runWorkerOnce(s);
  eq(res.code, 0, `exit (stderr=${res.stderr.slice(0, 500)})`);
  eq(countInvocations(s), 1, '恢复绝不能重跑旧任务，只执行 inbox 新任务');
  eq(readInvocation(s, 1).stdin.includes('恢复后正常新任务'), true, '唯一一次调用属于新任务');
  eq(readJson(outboxPath(s, validId)).status, 'completed');

  for (const [id, botId] of [[runningId, 'bot_dead'], [claimedOnlyId, claimedTask.botId]]) {
    const ob = readJson(outboxPath(s, id));
    eq(ob.protocol, 1);
    eq(ob.taskId, id);
    eq(ob.nodeId, s.cfg.nodeId);
    eq(ob.botId, botId);
    eq(ob.status, 'failed');
    eq(ob.replyText, '');
    eq(ob.artifacts, []);
    eq(ob.error.code, 'WORKER_INTERRUPTED');
    eq(ob.error.message, '远端任务被中断，未完成；请重新发起');
    eq(ob.workerVersion, '1.1.0');
    check(Number.isFinite(Date.parse(ob.startedAt)) && Number.isFinite(Date.parse(ob.finishedAt)), 'ISO 时间');
    check(!('sessionId' in ob), '未产生 session 的恢复任务不带 sessionId');
    const st = readJson(statePath(s, id));
    eq(st.status, 'failed');
    eq(st.error.code, 'WORKER_INTERRUPTED');
    check(typeof st.interruptedAt === 'string' && Number.isFinite(Date.parse(st.interruptedAt)), 'state.interruptedAt 必须记录');
  }
  const stRunning = readJson(statePath(s, runningId));
  eq(stRunning.attempts, 1);
  eq(stRunning.startedAt, oldIso, '原 startedAt 保留');
  eq(stRunning.error.message, '远端任务被中断，未完成；请重新发起');
  check(!exists(path.join(stateDir, `${claimedOnlyId}.claimed`)), 'Y-02: 恢复路径的 .claimed（prompt 全文）已清理');

  // 再跑一次 --once：不重写、不重跑。
  const obSnap = fs.readFileSync(outboxPath(s, runningId), 'utf8');
  const stSnap = fs.readFileSync(statePath(s, runningId), 'utf8');
  const res2 = await runWorkerOnce(s);
  eq(res2.code, 0, res2.stderr);
  eq(fs.readFileSync(outboxPath(s, runningId), 'utf8'), obSnap, '恢复 outbox 不得被重写');
  eq(fs.readFileSync(statePath(s, runningId), 'utf8'), stSnap, '恢复 state 不得被改写');
  eq(countInvocations(s), 1);

  // 再投递旧 runningId：只隔离为 duplicate，绝不执行。
  enqueueTask(s, makeTask(runningId, 'MODE=success\n不应执行旧 taskId'));
  const res3 = await runWorkerOnce(s);
  eq(res3.code, 0, res3.stderr);
  eq(countInvocations(s), 1, '旧 taskId 再投递也不得执行');
  check(fs.readdirSync(stateDir).some((n) => n.startsWith(`${runningId}.duplicate`)), '旧 taskId 重投被隔离 duplicate');
});

test('13 坏任务隔离: 坏 JSON/错 nodeId/错 protocol/空 prompt/taskId 错配 → state/*.rejected，不阻塞后续有效任务', async () => {
  const s = createStation('bad-inbox');
  const dir = inboxDir(s);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'broken.json'), '{"protocol":1, not json', 'utf8');
  const wrongNode = makeTask('stask_verify_badnode_0001', 'MODE=success\n错节点', { createdAt: '2026-12-18T21:00:01.000Z', nodeId: 'stn_other_node' });
  const badProto = makeTask('stask_verify_badproto_0001', 'MODE=success\n错协议', { createdAt: '2026-12-18T21:00:02.000Z' });
  badProto.protocol = 2;
  const emptyPrompt = makeTask('stask_verify_badempty_0001', '   \n  ', { createdAt: '2026-12-18T21:00:03.000Z' });
  const mismatch = makeTask('stask_verify_mismatch_0001', 'MODE=success\n任务与文件名不一致', { createdAt: '2026-12-18T21:00:04.000Z' });
  mismatch.taskId = 'stask_verify_mismatch_9999';
  const good = makeTask('stask_verify_goodafter_0001', 'MODE=success\n坏任务之后仍应执行', { createdAt: '2026-12-18T21:00:05.000Z' });
  for (const task of [wrongNode, badProto, emptyPrompt, mismatch, good]) enqueueTask(s, task);
  // mismatch.taskId 已被改成 ...9999：显式用原文件名 ...0001 投递，制造 taskId 与文件名错配。
  fs.renameSync(path.join(dir, 'stask_verify_mismatch_9999.json'), path.join(dir, 'stask_verify_mismatch_0001.json'));

  const res = await runWorkerOnce(s);
  eq(res.code, 0, `exit (stderr=${res.stderr.slice(0, 400)})`);
  eq(countInvocations(s), 1, '只有有效任务被执行一次');
  const inv = readInvocation(s, 1);
  check(inv.stdin.includes('坏任务之后仍应执行'), '唯一调用应是有效任务');
  eq(readJson(outboxPath(s, good.taskId)).status, 'completed');

  for (const id of [wrongNode.taskId, badProto.taskId, emptyPrompt.taskId, 'stask_verify_mismatch_0001']) {
    check(exists(stationDir(s, 'state', `${id}.rejected`)), `应隔离到 state/${id}.rejected`);
    check(!exists(outboxPath(s, id)), `被拒任务不写 outbox: ${id}`);
    check(!exists(statePath(s, id)), `被拒任务不写 state: ${id}`);
  }
  check(exists(stationDir(s, 'state', 'broken.rejected')), '非法文件名 JSON 隔离为 broken.rejected');
  eq(fs.readFileSync(stationDir(s, 'state', 'broken.rejected'), 'utf8'), '{"protocol":1, not json', 'rejected 原件保留原字节');
  check(!exists(outboxPath(s, mismatch.taskId)), '错配任务声明的 taskId 不写 outbox');
  const leftoverInbox = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  eq(leftoverInbox, [], 'inbox 不应被坏文件卡住');
  const workerLog = fs.readFileSync(stationDir(s, 'logs', 'worker.log'), 'utf8');
  check(workerLog.includes('rejected'), 'worker.log 记录隔离事件');
  check(!workerLog.includes('错节点'), 'worker.log 不记录任务正文');
});

test('14 单实例锁 + 运行中 --stop: 第二 worker 被拒(exit 3) 不重复执行；停止杀树并写 WORKER_STOPPING failed；心跳刷新', async () => {
  const s = createStation('daemon-stop', { heartbeatIntervalMs: 100, pollIntervalMs: 60 });
  const task = makeTask('stask_verify_long_0001', 'MODE=long\n运行中等待停止', { timeoutMs: 600000 });
  enqueueTask(s, task);
  const daemon = launchWorker(s, ['--root', s.root]); // 默认常驻模式（不带 --once）

  const runningState = await waitFor(() => {
    if (!exists(statePath(s, task.taskId))) return null;
    const st = readJson(statePath(s, task.taskId));
    return st.status === 'running' && st.childPid ? st : null;
  }, { timeoutMs: 10000, label: '任务进入 running' });
  const pids = await waitFor(() => {
    const p = path.join(probeDir(s), 'pids.json');
    return exists(p) ? readJson(p) : null;
  }, { timeoutMs: 6000, label: 'fake DSH 写出 pids.json' });
  eq(pids.rootPid, runningState.childPid, 'state.childPid 应等于 fake DSH 的进程 pid');

  const hbBefore = readJson(statePath(s, task.taskId)).heartbeatAt;
  await waitFor(() => readJson(statePath(s, task.taskId)).heartbeatAt !== hbBefore, { timeoutMs: 5000, label: 'running 任务 heartbeatAt 持续刷新' });
  const wjRunning = readWorkerJson(s);
  eq(wjRunning.currentTaskId, task.taskId);
  eq(wjRunning.state, 'running');
  eq(wjRunning.pid, daemon.pid);
  eq(wjRunning.version, '1.1.0');
  eq(wjRunning.assetSha256, installedWorkerSha(s), 'O3: 运行中心跳 assetSha256 等于本副本 worker.mjs 哈希');
  check(exists(stationDir(s, 'worker.lock')), '常驻期间持有 worker.lock');

  // 第二个 worker 同 root 启动：必须被 lock 拒绝，不能处理任何东西。
  const secondStarted = Date.now();
  const second = await runWorkerOnce(s);
  const secondMs = Date.now() - secondStarted;
  eq(second.code, 3, `第二个 worker 应 exit 3 (stderr=${second.stderr.slice(0, 300)})`);
  check(second.stderr.includes('已有同根 worker 在运行'), `O4: 真实同根活跃 worker 的命令行核验后仍应拒绝（stderr=${second.stderr.slice(0, 300)}）`);
  check(secondMs < 6000, `O4: 活跃同根心跳快速路径应避免冷启 PS/WMI（实际 ${secondMs}ms，旧 8s 超时路径实测 9-15s）`);
  eq(countInvocations(s), 1, '第二个 worker 未重复执行');
  check(!exists(outboxPath(s, task.taskId)), '任务仍在运行，尚无 outbox');

  // --stop：写 stop.request → 常驻循环杀整棵树 → outbox failed WORKER_STOPPING。
  const stopRes = await runWorkerCli(s, ['--stop']);
  eq(stopRes.code, 0, `--stop exit (stderr=${stopRes.stderr.slice(0, 300)})`);
  const closed = await awaitExit(daemon, 10000);
  eq(closed.code, 0, `daemon 应优雅退出 0 (stderr=${closed.stderr.slice(0, 500)})`);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'failed');
  eq(ob.error.code, 'WORKER_STOPPING');
  eq(ob.replyText, '');
  eq(ob.artifacts, []);
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'failed');
  eq(st.cancelled, true);
  eq(st.error.code, 'WORKER_STOPPING');
  await waitPidDead(pids.rootPid, 3000);
  await waitPidDead(pids.sleeperPid, 3000);
  check(!isPidAlive(pids.rootPid) && !isPidAlive(pids.sleeperPid), '--stop 必须杀死整棵 DSH 进程树');
  check(!exists(stationDir(s, 'worker.lock')), '常驻退出后锁释放');
  check(!exists(stationDir(s, 'stop.request')), 'stop.request 已被消费');
  const wjFinal = readWorkerJson(s);
  eq(wjFinal.currentTaskId, null);
  check(['idle', 'stopping'].includes(wjFinal.state), `final worker.json state=${wjFinal.state}`);
  eq(wjFinal.assetSha256, installedWorkerSha(s));
  eq(countInvocations(s), 1);
});

test('15 常驻默认模式: 空闲 worker.json 心跳递增 → 轮询 inbox 认领执行 → 空闲 --stop 退出 0', async () => {
  const s = createStation('daemon-idle', { heartbeatIntervalMs: 80, pollIntervalMs: 40 });
  const daemon = launchWorker(s, ['--root', s.root]);
  const wj1 = await waitFor(() => {
    if (!exists(stationDir(s, 'state', 'worker.json'))) return null;
    return readWorkerJson(s);
  }, { timeoutMs: 5000, label: '初始 worker.json' });
  eq(wj1.nodeId, s.cfg.nodeId);
  eq(wj1.pid, daemon.pid);
  eq(wj1.version, '1.1.0');
  check(/^[0-9a-f]{64}$/.test(wj1.assetSha256), 'O3: worker.json.assetSha256 64hex');
  eq(wj1.assetSha256, installedWorkerSha(s), 'O3: assetSha256 等于磁盘 worker.mjs SHA-256');
  eq(wj1.state, 'idle');
  eq(wj1.currentTaskId, null);
  check(typeof wj1.startedAt === 'string' && typeof wj1.heartbeatAt === 'string');

  await waitFor(() => {
    const wj = readWorkerJson(s);
    return wj.heartbeatAt !== wj1.heartbeatAt && wj.state === 'idle';
  }, { timeoutMs: 4000, label: '空闲心跳 heartbeatAt 递增' });
  check(exists(stationDir(s, 'worker.lock')), '常驻空闲时持锁');

  const task = makeTask('stask_verify_daemonidle_0001', 'MODE=success\n常驻轮询任务');
  enqueueTask(s, task);
  await waitFor(() => exists(outboxPath(s, task.taskId)) && readJson(outboxPath(s, task.taskId)).status === 'completed', { timeoutMs: 10000, label: '常驻 worker 轮询并完成任务' });
  eq(countInvocations(s), 1);
  // outbox 先原子落盘、state 随后写终态（同一 tick 内）；常驻轮询下要给 state 留出可见时间，避免读早。
  await waitFor(() => {
    try { return readJson(statePath(s, task.taskId)).status === 'completed'; } catch { return false; }
  }, { timeoutMs: 3000, label: '常驻任务 state 终态 completed 落盘' });
  await waitFor(() => {
    const wj = readWorkerJson(s);
    return wj.state === 'idle' && wj.currentTaskId === null;
  }, { timeoutMs: 3000, label: '任务结束后回 idle' });

  const stopRes = await runWorkerCli(s, ['--stop']);
  eq(stopRes.code, 0, stopRes.stderr);
  const closed = await awaitExit(daemon, 8000);
  eq(closed.code, 0, `idle daemon --stop 应 exit 0 (stderr=${closed.stderr.slice(0, 400)})`);
  check(!exists(stationDir(s, 'worker.lock')), 'idle stop 后锁释放');
  const wjFinal = readWorkerJson(s);
  check(['idle', 'stopping'].includes(wjFinal.state));
  eq(wjFinal.currentTaskId, null);
  eq(wjFinal.assetSha256, wj1.assetSha256, 'O3: 心跳沿用启动时算出的 assetSha256');
  eq(countInvocations(s), 1);
});

test('16 stale 锁清理: worker.lock 指向已退出 pid → 自动清理并成功执行；无残留', async () => {
  const s = createStation('stale-lock');
  const short = spawnCaptured(process.execPath, ['-e', 'process.exit(0)'], { env: process.env });
  const shortRes = await awaitExit(short, 5000);
  eq(shortRes.code, 0);
  const deadPid = shortRes.pid;
  await waitPidDead(deadPid, 2000);
  check(!isPidAlive(deadPid), '短命子进程 pid 应已不存活');
  writeJson(stationDir(s, 'worker.lock'), { pid: deadPid, startedAt: new Date().toISOString(), nodeId: s.cfg.nodeId, version: '1.1.0' });
  const task = makeTask('stask_verify_stalelock_0001', 'MODE=success\n过期锁清理');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s);
  eq(res.code, 0, `stale lock 应被清理并运行 (stderr=${res.stderr.slice(0, 400)})`);
  eq(countInvocations(s), 1);
  eq(readJson(outboxPath(s, task.taskId)).status, 'completed');
  check(!exists(stationDir(s, 'worker.lock')), '正常退出后锁释放');
  const leftovers = fs.readdirSync(stationDir(s)).filter((n) => n.includes('stale-'));
  eq(leftovers, [], 'stale 隔离文件不应残留');
});

test('17 日志上限: 噪声 stdout/stderr 原始诊断各截断到 256KiB，final 仍完整成功；logs 限长且不含 prompt', async () => {
  const s = createStation('noisy-logs', { heartbeatIntervalMs: 200 });
  const task = makeTask('stask_verify_noisy_0001', 'MODE=noisy\n噪声日志测试');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s, { timeoutMs: 30000 });
  eq(res.code, 0, `exit (stderr=${res.stderr.slice(0, 400)})`);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'completed');
  eq(ob.replyText, '噪声之后仍然是完整答复。', '大量噪声后 final.text 仍完整');
  eq(ob.sessionId, 'session-noisy-1');
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'completed');
  eq(st.stdoutTruncated, true);
  eq(st.stderrTruncated, true);
  check(st.stdoutBytes > 256 * 1024, `stdoutBytes 记录完整字节数 (>256KiB)，got ${st.stdoutBytes}`);
  check(st.stderrBytes > 256 * 1024, `stderrBytes 记录完整字节数 (>256KiB)，got ${st.stderrBytes}`);
  eq(fs.statSync(path.join(taskStateDir(s, task.taskId), 'stdout.ndjson')).size, 256 * 1024, 'stdout.ndjson 硬上限 256KiB');
  eq(fs.statSync(path.join(taskStateDir(s, task.taskId), 'stderr.log')).size, 256 * 1024, 'stderr.log 硬上限 256KiB');
  check(fs.statSync(stationDir(s, 'logs', `${task.taskId}.log`)).size <= 32 * 1024, 'logs/<taskId>.log <= 32KiB');
  check(fs.statSync(stationDir(s, 'logs', 'worker.log')).size <= 128 * 1024, 'logs/worker.log <= 128KiB');
  const combined = fs.readFileSync(stationDir(s, 'logs', `${task.taskId}.log`), 'utf8')
    + fs.readFileSync(stationDir(s, 'logs', 'worker.log'), 'utf8');
  check(!combined.includes('MODE=noisy') && !combined.includes('噪声日志测试'), '受控 logs 不含 prompt 全文');
});

test('18 配置校验: 错 formatVersion / 空 nodeId / 不存在的 dshEntry 均 exit 2、不执行、不留锁', async () => {
  const cases = [
    ['fmt', (c) => { c.formatVersion = 2; }],
    ['nodeid', (c) => { c.nodeId = ''; }],
    ['dshpath', (c, s) => { c.dshEntry = path.join(s.root, 'tools', 'missing-dsh-entry.mjs'); }],
  ];
  for (const [label, mutate] of cases) {
    const s = createStation(`config-invalid-${label}`);
    const cfgPath = stationDir(s, 'config.json');
    const c = readJson(cfgPath);
    mutate(c, s);
    writeJson(cfgPath, c);
    const task = makeTask(`stask_verify_cfg_${label}_0001`, 'MODE=success\n配置无效时不得执行');
    enqueueTask(s, task);
    const res = await runWorkerOnce(s);
    eq(res.code, 2, `${label}: exit 2 (stderr=${res.stderr.slice(0, 300)})`);
    check(res.stderr.includes('配置无效'), `${label}: 应输出可读配置错误`);
    eq(countInvocations(s), 0, `${label}: 不得调用 DSH`);
    check(!exists(outboxPath(s, task.taskId)), `${label}: 不得写 outbox`);
    check(!exists(stationDir(s, 'worker.lock')), `${label}: 不得留锁`);
  }
});

test('19 O1 预置 2500 文件大 workspace: 不阻止 DSH 执行；completed/完整 replyText/artifacts=[] + artifactsWarning', async () => {
  const s = createStation('o1-preexisting-2500');
  const created = await createBulkFiles(s.workspaceDir, 'pre', 2500);
  eq(created, 2500, 'fixture 应预置 2500 个普通文件');
  check(exists(path.join(s.workspaceDir, 'pre-dir-4', 'f-499.txt')), 'fixture 第 2500 个文件存在（超过 MAX_SNAPSHOT_FILES=2000）');
  const prompt = 'MODE=success\nO1 预置 2500 文件仍必须执行\n隐私标记-O1-PRE-2500';
  const task = makeTask('stask_verify_o1pre_0001', prompt);
  enqueueTask(s, task);

  const res = await runWorkerOnce(s, { timeoutMs: 40000 });
  eq(res.code, 0, `超限预置绝不能使 worker 失败 (stderr=${res.stderr.slice(0, 500)})`);
  eq(countInvocations(s), 1, 'DSH 必须真正被调用执行');
  const inv = readInvocation(s, 1);
  eq(inv.mode, 'success');
  eq(inv.stdin, prompt, 'stdin prompt 仍完整传递');

  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'completed', '任务必须 completed（不得 failed）');
  eq(ob.replyText, ' \n最终答复：第一行\n第二行 —— 保留原样。\t \n', 'replyText 原样保留');
  eq(ob.artifacts, []);
  eq(ob.artifactsWarning, '产物清单未生成：工作区文件数量超过上限');
  eq(ob.workerVersion, '1.1.0');
  check(!('error' in ob), '成功 outbox 不得含 error');
  check(!('error' in readJson(statePath(s, task.taskId))), '成功 state 不得含 error');

  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'completed');
  eq(st.artifactsCount, 0);
  eq(st.artifactsWarning, '产物清单未生成：工作区文件数量超过上限');
  check(!exists(stationDir(s, 'state', `${task.taskId}.claimed`)), 'Y-02: 超限场景终态后 .claimed 仍清理');
  check(exists(path.join(s.workspaceDir, 'pre-dir-4', 'f-499.txt')), 'workspace 原有文件未被破坏');
  const wj19 = readWorkerJson(s);
  check(wj19.workspace && typeof wj19.workspace === 'object', '超限时 worker.json 仍带 workspace 摘要');
  eq(wj19.workspace.overLimit, true, 'worker.json.workspace.overLimit=true');
  eq(wj19.workspace.truncated, true, 'worker.json.workspace.truncated=true（计数到上限+1 即停）');
  eq(wj19.workspace.count, 2001, 'worker.json.workspace.count 截断在 limit+1');
  eq(wj19.workspace.limit, 2000, 'worker.json.workspace.limit=2000');
});

test('20 O1 执行中 fake DSH 新建 2500 文件: completed/完整 replyText 不丢，artifacts=[] + artifactsWarning', async () => {
  const s = createStation('o1-created-2500');
  const prompt = 'MODE=bulk\n执行中创建 2500 个文件，但真实答复不得被改写\n隐私标记-O1-BULK-2500';
  const task = makeTask('stask_verify_o1bulk_0001', prompt);
  enqueueTask(s, task);

  const res = await runWorkerOnce(s, { timeoutMs: 60000 });
  eq(res.code, 0, `执行中超限不得使 worker 崩溃 (stderr=${res.stderr.slice(0, 500)})`);
  eq(countInvocations(s), 1);
  check(exists(path.join(s.workspaceDir, 'bulk-out', 'dir-4', 'f-499.txt')), 'fake 确实在任务中创建了 2500 个文件');

  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'completed', '产物采集超限绝不能把成功任务改判 failed');
  eq(ob.replyText, '批量文件已生成。', '完整 replyText 必须原样保留，不得清空/改写');
  eq(ob.sessionId, 'session-bulk-1');
  eq(ob.artifacts, [], '超限时 artifacts 必须为空数组');
  eq(ob.artifactsWarning, '产物清单未生成：工作区文件数量超过上限');
  eq(ob.error, undefined);
  const st = readJson(statePath(s, task.taskId));
  eq(st.status, 'completed');
  eq(st.artifactsCount, 0);
  eq(st.replyChars, ob.replyText.length);
  eq(st.artifactsWarning, '产物清单未生成：工作区文件数量超过上限');
  check(!('error' in st));
  check(!exists(stationDir(s, 'state', `${task.taskId}.claimed`)), 'Y-02: 执行中超限终态后 .claimed 仍清理');
});

test('21 Y-02 claimed prompt 隐私: 成功/DSH 失败/恢复/旧终态残留后 .claimed 均清理，prompt 标记不残留在 state/outbox/logs', async () => {
  const scanForMarker = (s, marker) => {
    const hits = [];
    for (const dir of [stationDir(s, 'state'), stationDir(s, 'logs'), stationDir(s, 'outbox')]) {
      for (const file of listFilesRecursive(dir)) {
        let text = '';
        try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
        if (text.includes(marker)) hits.push(path.relative(s.root, file));
      }
    }
    return hits;
  };

  // 正常成功
  const markerOk = 'Y02-MARKER-SUCCESS-8f3c';
  const sOk = createStation('y02-success');
  const taskOk = makeTask('stask_verify_y02ok_0001', `MODE=success\n${markerOk}\n成功任务正文机密`);
  enqueueTask(sOk, taskOk);
  const rOk = await runWorkerOnce(sOk);
  eq(rOk.code, 0, rOk.stderr);
  eq(readJson(outboxPath(sOk, taskOk.taskId)).status, 'completed');
  check(!exists(stationDir(sOk, 'state', `${taskOk.taskId}.claimed`)), '成功终态后 state/<id>.claimed 必须删除');
  eq(scanForMarker(sOk, markerOk), [], '成功终态后 state/outbox/logs 不得残留 prompt 标记');

  // DSH 失败（error exit 1）
  const markerFail = 'Y02-MARKER-FAIL-1c2d';
  const sFail = createStation('y02-failure');
  const taskFail = makeTask('stask_verify_y02fail_0001', `MODE=error\n${markerFail}\n失败任务正文机密`);
  enqueueTask(sFail, taskFail);
  const rFail = await runWorkerOnce(sFail);
  eq(rFail.code, 0, rFail.stderr);
  eq(readJson(outboxPath(sFail, taskFail.taskId)).status, 'failed');
  check(!exists(stationDir(sFail, 'state', `${taskFail.taskId}.claimed`)), 'DSH 失败终态后 state/<id>.claimed 必须删除');
  eq(scanForMarker(sFail, markerFail), [], 'DSH 失败终态后 state/outbox/logs 不得残留 prompt 标记');

  // 恢复：running 遗留 + claimed；旧版本终态（completed）遗留 claimed 启动时补清
  const markerRun = 'Y02-MARKER-RECOVERY-5e6f';
  const markerLegacy = 'Y02-LEGACY-TERMINAL-9a8b';
  const sRec = createStation('y02-recovery');
  const stateDir = stationDir(sRec, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const old = '2026-12-19T00:00:00.000Z';
  const runId = 'stask_verify_y02running_0001';
  const legacyId = 'stask_verify_y02terminal_0001';
  writeJson(path.join(stateDir, `${runId}.json`), {
    protocol: 1, taskId: runId, nodeId: sRec.cfg.nodeId, botId: 'bot_y02', botName: 'Y02',
    status: 'running', pid: 999999, childPid: null, acceptedAt: old, startedAt: old, heartbeatAt: old, attempts: 1,
  });
  fs.writeFileSync(path.join(stateDir, `${runId}.claimed`), `${JSON.stringify(makeTask(runId, `MODE=success\n${markerRun}`))}\n`, 'utf8');
  writeJson(path.join(stateDir, `${legacyId}.json`), {
    protocol: 1, taskId: legacyId, nodeId: sRec.cfg.nodeId, status: 'completed', finishedAt: old, heartbeatAt: old,
  });
  fs.writeFileSync(path.join(stateDir, `${legacyId}.claimed`), `${JSON.stringify(makeTask(legacyId, `MODE=success\n${markerLegacy}`))}\n`, 'utf8');

  const rRec = await runWorkerOnce(sRec);
  eq(rRec.code, 0, rRec.stderr);
  eq(countInvocations(sRec), 0, '恢复不得重跑旧任务');
  const obRun = readJson(outboxPath(sRec, runId));
  eq(obRun.status, 'failed');
  eq(obRun.error.code, 'WORKER_INTERRUPTED');
  check(!exists(path.join(stateDir, `${runId}.claimed`)), 'running 恢复后 .claimed 必须删除');
  check(!exists(path.join(stateDir, `${legacyId}.claimed`)), '旧版本终态遗留 .claimed 启动恢复时补清');
  eq(readJson(path.join(stateDir, `${legacyId}.json`)).status, 'completed', '旧终态记录保持 completed');
  eq(scanForMarker(sRec, markerRun), [], '恢复终态后不得残留 recovery prompt 标记');
  eq(scanForMarker(sRec, markerLegacy), [], '旧终态遗留 claimed 清理后不得残留 prompt 标记');
});

test('22 O3 资产可识别/受控升级: assetSha256=磁盘哈希且旧实例保持启动值；--stop 释放锁；新实例新哈希且不被旧 stop 误杀', async () => {
  const s = createStation('o3-assets', { heartbeatIntervalMs: 80, pollIntervalMs: 40 });
  const daemon1 = launchWorker(s, ['--root', s.root]);
  const wj1 = await waitFor(() => (exists(stationDir(s, 'state', 'worker.json')) ? readWorkerJson(s) : null), { timeoutMs: 6000, label: 'O3 初始 worker.json' });
  eq(wj1.version, '1.1.0');
  check(/^[0-9a-f]{64}$/.test(wj1.assetSha256), 'assetSha256 必须为 64 位小写 hex');
  const hash1 = installedWorkerSha(s);
  eq(wj1.assetSha256, hash1, 'assetSha256 必须等于磁盘 worker.mjs SHA-256');
  eq(wj1.pid, daemon1.pid);

  // 模拟 host 已覆盖安装新资产（只修改本临时 station 的 worker 副本，绝不动源码原件）。
  const wjBeforeEdit = readWorkerJson(s);
  fs.appendFileSync(installedWorkerPath(s), '\n// O3 test asset variant A (temp copy only)\n', 'utf8');
  const hash2 = installedWorkerSha(s);
  check(hash2 !== hash1, '修改临时 worker 副本后磁盘 hash 必须变化');
  await waitFor(() => {
    const wj = readWorkerJson(s);
    return wj.pid === daemon1.pid && wj.heartbeatAt !== wjBeforeEdit.heartbeatAt;
  }, { timeoutMs: 4000, label: '旧实例在资产变更后的下一次心跳' });
  const wjOldAfterEdit = readWorkerJson(s);
  eq(wjOldAfterEdit.assetSha256, hash1, '旧实例心跳继续上报启动时的旧哈希（不能运行中重读磁盘）');
  check(wjOldAfterEdit.assetSha256 !== hash2, '旧实例 assetSha256 与新磁盘资产不一致（host 据此受控重启）');

  // --stop 正常退出并清理锁/请求文件；host 随后拉起新实例。
  const stop1 = await runWorkerCli(s, ['--stop']);
  eq(stop1.code, 0, `--stop exit (stderr=${stop1.stderr.slice(0, 300)})`);
  const closed1 = await awaitExit(daemon1, 10000);
  eq(closed1.code, 0, `旧实例应经 --stop 正常退出 0 (stderr=${closed1.stderr.slice(0, 400)})`);
  check(!exists(stationDir(s, 'worker.lock')), 'O3: --stop 退出后 worker.lock 已清理');
  check(!exists(stationDir(s, 'stop.request')), 'O3: 旧实例已消费 stop.request');
  const oldPid = daemon1.pid;

  // 模拟遗留旧 stop 文件（targetPid=旧实例 pid）：下一实例绝不能因此被误杀。
  writeJson(stationDir(s, 'stop.request'), { targetPid: oldPid, requestedAt: new Date().toISOString() });
  const daemon2 = launchWorker(s, ['--root', s.root]); // 启动的是被修改后的新资产
  const wj2 = await waitFor(() => {
    if (!exists(stationDir(s, 'state', 'worker.json'))) return null;
    const wj = readWorkerJson(s);
    return wj.pid === daemon2.pid ? wj : null;
  }, { timeoutMs: 8000, label: 'O3 新实例 worker.json' });
  eq(wj2.version, '1.1.0');
  eq(wj2.assetSha256, hash2, '新实例 assetSha256 应等于修改后的磁盘 worker.mjs hash');
  check(wj2.assetSha256 !== hash1, '新实例哈希应与旧值不同');
  const hb2 = wj2.heartbeatAt;
  await waitFor(() => {
    const wj = readWorkerJson(s);
    return wj.pid === daemon2.pid && wj.heartbeatAt !== hb2;
  }, { timeoutMs: 4000, label: '新实例心跳递增（旧 stop 文件不得停掉它）' });
  check(!daemon2.exited && isPidAlive(daemon2.pid), '旧 targetPid 的 stop 文件不得误杀下一实例');
  eq(readWorkerJson(s).assetSha256, hash2);

  const stop2 = await runWorkerCli(s, ['--stop']);
  eq(stop2.code, 0, stop2.stderr);
  const closed2 = await awaitExit(daemon2, 10000);
  eq(closed2.code, 0, `新实例 --stop 应正常退出 0 (stderr=${closed2.stderr.slice(0, 400)})`);
  check(!exists(stationDir(s, 'worker.lock')), 'O3: 新实例退出后 worker.lock 已释放');
  check(!exists(stationDir(s, 'stop.request')), 'O3: 新实例已消费自己的 stop.request');
  const wjFinal = readWorkerJson(s);
  eq(wjFinal.pid, daemon2.pid);
  eq(wjFinal.assetSha256, hash2);

  // 复制到另一临时路径并进一步修改：重启后 assetSha256 等于该副本 hash（不是源码原件的值）。
  const s2 = createStation('o3-assets-b', { heartbeatIntervalMs: 80, pollIntervalMs: 40 });
  eq(installedWorkerSha(s2), hash1, '同一源码副本的初始内容 hash 应稳定一致');
  fs.appendFileSync(installedWorkerPath(s2), '\n// O3 test asset variant B (another temp copy only)\n', 'utf8');
  const hashB = installedWorkerSha(s2);
  check(hashB !== hash1 && hashB !== hash2, '另一路径修改副本 hash 不同');
  const resB = await runWorkerOnce(s2, { timeoutMs: 15000 });
  eq(resB.code, 0, `另一副本 --once exit (stderr=${resB.stderr.slice(0, 300)})`);
  eq(readWorkerJson(s2).assetSha256, hashB, '另一路径修改副本重启后上报新哈希');
});

test('23 O4 PID 复用: 锁指向存活无关进程（当前验证进程）→ 接管启动不误拒；空锁/坏 JSON 锁按 stale 清理', async () => {
  const s = createStation('o4-pid-reuse');
  const lockPath = stationDir(s, 'worker.lock');

  // 存活但与本 root worker 无关的进程：当前验证进程（node verify-v32-station-worker.mjs）。
  writeJson(lockPath, { pid: process.pid, startedAt: new Date().toISOString(), nodeId: s.cfg.nodeId, version: '1.1.0' });
  const task1 = makeTask('stask_verify_o4reuse_0001', 'MODE=success\nPID 复用接管');
  enqueueTask(s, task1);
  const res1 = await runWorkerOnce(s, { timeoutMs: 25000 });
  eq(res1.code, 0, `O4: 存活无关进程占锁不应阻止启动 (stderr=${res1.stderr.slice(0, 500)})`);
  eq(countInvocations(s), 1);
  eq(readJson(outboxPath(s, task1.taskId)).status, 'completed');
  check(!exists(lockPath), 'PID 复用接管后正常退出并释放锁');
  check(isPidAlive(process.pid), '无关存活进程不应被误杀');

  // 空锁（新鲜 mtime）：给短暂写入窗口后按 stale 清理。
  fs.writeFileSync(lockPath, '', 'utf8');
  const task2 = makeTask('stask_verify_o4empty_0001', 'MODE=success\n空锁清理');
  enqueueTask(s, task2);
  const res2 = await runWorkerOnce(s, { timeoutMs: 20000 });
  eq(res2.code, 0, `O4: 空锁应按 stale 清理 (stderr=${res2.stderr.slice(0, 400)})`);
  eq(readJson(outboxPath(s, task2.taskId)).status, 'completed');
  eq(countInvocations(s), 2);
  check(!exists(lockPath), '空锁接管后退出释放锁');

  // 坏 JSON 锁。
  fs.writeFileSync(lockPath, '{not valid json', 'utf8');
  const task3 = makeTask('stask_verify_o4badlock_0001', 'MODE=success\n坏 JSON 锁清理');
  enqueueTask(s, task3);
  const res3 = await runWorkerOnce(s, { timeoutMs: 20000 });
  eq(res3.code, 0, `O4: 坏 JSON 锁应按 stale 清理 (stderr=${res3.stderr.slice(0, 400)})`);
  eq(readJson(outboxPath(s, task3.taskId)).status, 'completed');
  eq(countInvocations(s), 3);
  check(!exists(lockPath), '坏锁接管后退出释放锁');
  const leftovers = fs.readdirSync(stationDir(s)).filter((n) => n.includes('stale-'));
  eq(leftovers, [], 'stale 隔离文件不应残留');
});

test('24 classifyWorkerCommandTokens: 默认根/异路径/相对 cwd 不再误判 other-or-unrelated；无关进程仍可接管 PID 复用锁', async () => {
  const m = await import(pathToFileURL(WORKER_SRC).href);
  const root = path.join(TEMP_BASE, 'classify-root');
  const stationDirPath = path.join(root, 'station');
  const cfg = {
    root,
    stationDir: stationDirPath,
    dshEntry: path.join(root, 'tools', 'fake-dsh.mjs'),
    profile: 'superfish-station',
    nodeId: BASELINE_NODE_ID,
  };
  const self = path.join(stationDirPath, 'bin', 'worker.mjs');
  const otherSelf = path.join(TEMP_BASE, 'another-copy', 'station', 'bin', 'worker.mjs');
  const nodeExe = 'C:\\Program Files\\nodejs\\node.exe';
  eq(m.classifyWorkerCommandTokens([nodeExe, self], cfg, self), 'same-root-worker', '无 --root 默认根推导 = 同根');
  eq(m.classifyWorkerCommandTokens([nodeExe, self], cfg, otherSelf), 'same-root-worker', '新 worker 的 selfPath 在异处：按持有人脚本 token 推导默认根 → 同根（旧代码误判 other 并抢锁）');
  eq(m.classifyWorkerCommandTokens([nodeExe, self, '--root', root], cfg, self), 'same-root-worker');
  eq(m.classifyWorkerCommandTokens([nodeExe, self, `--root=${root}`], cfg, self), 'same-root-worker');
  eq(m.classifyWorkerCommandTokens([nodeExe, self, '--root', root.toUpperCase()], cfg, self), 'same-root-worker', 'Windows 路径大小写不敏感');
  eq(m.classifyWorkerCommandTokens([nodeExe, self, '--root', path.join(TEMP_BASE, 'other-root')], cfg, self), 'other-or-unrelated', '绝对 --root 证明为其它 root');
  eq(m.classifyWorkerCommandTokens([nodeExe, self, '--root', 'relative-root'], cfg, self), 'unknown', '相对 --root 无法证明 → 保守 unknown');
  eq(m.classifyWorkerCommandTokens([nodeExe, path.join('station', 'bin', 'worker.mjs')], cfg, self), 'unknown', '相对脚本 token 不能按新进程 cwd 解析 → 保守 unknown，绝不抢锁');
  eq(m.classifyWorkerCommandTokens([nodeExe, '.\\station\\bin\\worker.mjs'], cfg, self), 'unknown');
  eq(m.classifyWorkerCommandTokens([nodeExe, path.join(TEMP_BASE, 'foreign-root', 'station', 'bin', 'worker.mjs')], cfg, self), 'unknown', '其它 root 的 worker 形态路径不可证明 → 保守 unknown');
  eq(m.classifyWorkerCommandTokens([nodeExe, path.join(TEMP_BASE, 'verify-v32-station-worker.mjs')], cfg, self), 'other-or-unrelated', '验证器自身 node 进程非 worker 形态 → PID 复用可接管');
  eq(m.classifyWorkerCommandTokens(['C:\\Windows\\System32\\notepad.exe'], cfg, self), 'other-or-unrelated');
  eq(m.classifyWorkerCommandTokens([], cfg, self), 'unknown');
  eq(m.parseWmiCimDate('20261219155237.151773+480'), Date.UTC(2026, 11, 19, 7, 52, 37, 151), 'WMI CIM_DATETIME 时区换算');
  eq(m.parseWmiCimDate('not-a-date'), null);
});

test('25 childPid 身份核验: 仅创建时间+命令特征匹配才杀；PID 复用/查询失败/旧状态缺失一律不杀；真实 WMI 查询可用', async () => {
  const m = await import(pathToFileURL(WORKER_SRC).href);
  const s = createStation('child-identity');
  for (const sub of ['state', 'logs', 'outbox', 'outbox/acked', 'inbox']) fs.mkdirSync(stationDir(s, sub), { recursive: true });
  const cfg = m.loadConfig(s.root);
  const fakeEntry = path.join(s.root, 'tools', 'fake-dsh.mjs');
  const tokensFor = (entry, profile = 'superfish-station') => [
    'C:\\Program Files\\nodejs\\node.exe', entry, '--profile', profile, '--json',
    '--permission-mode', 'workspace-write', '--approval-policy', 'never',
  ];
  const startIso = new Date().toISOString();
  const identityOk = { ok: true, createdAtMs: Date.parse(startIso) + 350, tokens: tokensFor(fakeEntry) };
  const recorded = { childStartedAt: startIso, childEntry: fakeEntry, childProfile: 'superfish-station' };
  eq(m.classifyRecordedChildIdentity(recorded, cfg, identityOk), 'match', '创建时间在容差内 + dshEntry/--profile 匹配');
  eq(m.classifyRecordedChildIdentity({ ...recorded, childStartedAt: new Date(Date.parse(startIso) - 60_000).toISOString() }, cfg, identityOk), 'mismatch', '创建时间相差 60s → PID 复用');
  eq(m.classifyRecordedChildIdentity({ ...recorded, childProfile: 'other-profile' }, cfg, identityOk), 'mismatch', 'profile 不符');
  eq(m.classifyRecordedChildIdentity({ ...recorded, childEntry: path.join(s.root, 'tools', 'other-entry.mjs') }, cfg, identityOk), 'mismatch', 'dshEntry 不符');
  eq(m.classifyRecordedChildIdentity(recorded, cfg, { ok: false, error: 'wmi_timeout' }), 'unknown', '查询失败 → 不杀');
  eq(m.classifyRecordedChildIdentity({ childEntry: fakeEntry, childProfile: 'superfish-station' }, cfg, identityOk), 'unknown', '缺 childStartedAt → unknown');
  eq(m.classifyRecordedChildIdentity(recorded, cfg, { ok: true, createdAtMs: identityOk.createdAtMs, tokens: ['C:\\Windows\\System32\\notepad.exe'] }), 'mismatch', '命令特征不符');

  const stateBase = (taskId, extra = {}) => ({
    protocol: 1, taskId, nodeId: s.cfg.nodeId, botId: 'bot_verify_01', botName: '验证 BOT', status: 'running',
    pid: 999999, childPid: null, attempts: 1, acceptedAt: startIso, heartbeatAt: startIso, startedAt: startIso, ...extra,
  });
  const spawnSleeper = () => spawnCaptured(process.execPath, ['-e', 'setInterval(() => {}, 1000);']);

  // 1) mismatch（PID 复用/时间不符）→ 绝不 taskkill；任务仍按 WORKER_INTERRUPTED 终结
  const sleeperA = spawnSleeper();
  await sleep(80);
  const idA = 'stask_verify_childpid_mismatch_0001';
  writeJson(statePath(s, idA), stateBase(idA, {
    childPid: sleeperA.pid, childEntry: fakeEntry, childProfile: 'superfish-station',
    childStartedAt: new Date(Date.parse(startIso) - 120_000).toISOString(),
  }));
  let queried = 0;
  let recovered = await m.recoverInterrupted(cfg, {}, {
    queryIdentity: (pid) => { queried += 1; eq(pid, sleeperA.pid); return { ok: true, createdAtMs: Date.now(), tokens: tokensFor(fakeEntry) }; },
  });
  eq(recovered, 1, 'mismatch case recovered one task');
  eq(queried, 1, 'mismatch case queried identity once');
  await sleep(250);
  check(isPidAlive(sleeperA.pid), '时间不符的存活进程不得被误杀（PID 复用防护）');
  eq(readJson(outboxPath(s, idA)).error.code, 'WORKER_INTERRUPTED');
  const logA = fs.readFileSync(stationDir(s, 'logs', `${idA}.log`), 'utf8');
  check(logA.includes('identity mismatch') && logA.includes('refusing to kill'), `mismatch log: ${logA.slice(-400)}`);
  forceKillTree(sleeperA.pid);
  await sleep(100);

  // 2) 查询失败（unknown）→ 不杀
  const sleeperB = spawnSleeper();
  await sleep(80);
  const idB = 'stask_verify_childpid_unknown_0001';
  writeJson(statePath(s, idB), stateBase(idB, {
    childPid: sleeperB.pid, childEntry: fakeEntry, childProfile: 'superfish-station', childStartedAt: new Date().toISOString(),
  }));
  recovered = await m.recoverInterrupted(cfg, {}, { queryIdentity: () => ({ ok: false, error: 'wmi_timeout' }) });
  eq(recovered, 1);
  await sleep(250);
  check(isPidAlive(sleeperB.pid), '身份无法核验的存活进程不得被误杀');
  const logB = fs.readFileSync(stationDir(s, 'logs', `${idB}.log`), 'utf8');
  check(logB.includes('identity unverifiable') && logB.includes('refusing to kill'), `unknown log: ${logB.slice(-400)}`);
  forceKillTree(sleeperB.pid);
  await sleep(100);

  // 3) 旧状态缺身份字段 → 不查不杀
  const sleeperC = spawnSleeper();
  await sleep(80);
  const idC = 'stask_verify_childpid_legacy_0001';
  writeJson(statePath(s, idC), stateBase(idC, { childPid: sleeperC.pid }));
  let legacyQueried = 0;
  recovered = await m.recoverInterrupted(cfg, {}, { queryIdentity: () => { legacyQueried += 1; return identityOk; } });
  eq(recovered, 1);
  eq(legacyQueried, 0, 'legacy state (no childStartedAt/childEntry/childProfile) → no identity query');
  await sleep(250);
  check(isPidAlive(sleeperC.pid), '缺身份字段的旧状态不得凭 childPid 强杀');
  const logC = fs.readFileSync(stationDir(s, 'logs', `${idC}.log`), 'utf8');
  check(logC.includes('identity fields missing') && logC.includes('refusing to kill'), `legacy log: ${logC.slice(-400)}`);
  forceKillTree(sleeperC.pid);
  await sleep(100);

  // 4) match（创建时间 + 命令特征都对）→ 仍应杀树
  const sleeperD = spawnSleeper();
  await sleep(80);
  const idD = 'stask_verify_childpid_match_0001';
  writeJson(statePath(s, idD), stateBase(idD, {
    childPid: sleeperD.pid, childEntry: fakeEntry, childProfile: 'superfish-station', childStartedAt: new Date().toISOString(),
  }));
  recovered = await m.recoverInterrupted(cfg, {}, {
    queryIdentity: () => ({ ok: true, createdAtMs: Date.now(), tokens: tokensFor(fakeEntry) }),
  });
  eq(recovered, 1);
  await waitPidDead(sleeperD.pid, 5000);
  check(!isPidAlive(sleeperD.pid), '身份匹配的孤儿 DSH 进程树必须被杀');
  eq(readJson(outboxPath(s, idD)).error.code, 'WORKER_INTERRUPTED');
  const logD = fs.readFileSync(stationDir(s, 'logs', `${idD}.log`), 'utf8');
  check(logD.includes('identity verified') && logD.includes('killing tree'), `match log: ${logD.slice(-400)}`);

  // 5) 真实查询冒烟：当前验证进程 pid 的创建时间/命令行可由 WMI(cscript) 或 PowerShell 回退读出
  const real = m.queryProcessIdentity(process.pid);
  check(real.ok === true, `queryProcessIdentity(current pid) failed: ${real.error || 'unknown'}`);
  check(typeof real.createdAtMs === 'number' && Math.abs(Date.now() - real.createdAtMs) < 5 * 60_000, `createdAtMs sane: ${real.createdAtMs}`);
  check(Array.isArray(real.tokens) && real.tokens.length > 0, 'tokens non-empty');
  const cmdline = real.tokens.join(' ').toLowerCase();
  check(cmdline.includes('node') || cmdline.includes('electron') || cmdline.includes('deepseek') || cmdline.includes('verify-v32-station-worker'), `current process command line tokens: ${cmdline.slice(0, 300)}`);
});

test('26 workspace 摘要预检: inspectWorkspace 与快照同口径、到上限+1 即停、不哈希；snapshotIgnoredDirs 校验与默认集兼容', async () => {
  const m = await import(pathToFileURL(WORKER_SRC).href);
  const dir = fs.mkdtempSync(path.join(TEMP_BASE, 'inspect-'));
  fs.mkdirSync(path.join(dir, 'notes', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  fs.writeFileSync(path.join(dir, 'notes', 'b.txt'), 'b');
  fs.writeFileSync(path.join(dir, 'notes', 'deep', 'c.txt'), 'c');
  fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'x.js'), 'x');
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'x');
  fs.mkdirSync(path.join(dir, 'DIST'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'DIST', 'o.js'), 'o');

  const small = m.inspectWorkspace(dir, { maxFiles: 2 });
  eq(small.count, 3, 'count 到 limit+1 即停');
  eq(small.limit, 2);
  eq(small.overLimit, true);
  eq(small.truncated, true);
  check(small.ignoredDirs.includes('node_modules') && small.ignoredDirs.includes('.git'), '摘要报告生效忽略集');
  check(Number.isFinite(Date.parse(small.checkedAt)), 'checkedAt ISO');
  const all = m.inspectWorkspace(dir, { maxFiles: 2000 });
  eq(all.count, 3, '默认忽略集（大小写不敏感）排除 node_modules/.git/DIST');
  eq(all.overLimit, false);
  eq(all.truncated, false);
  const snap = await m.snapshotWorkspace(dir, { maxFiles: 2000 });
  eq([...snap.keys()].sort(), ['a.txt', 'notes/b.txt', 'notes/deep/c.txt'], 'inspect 与 snapshot 的普通文件口径一致');
  let limitErr = null;
  try { await m.snapshotWorkspace(dir, { maxFiles: 2 }); } catch (error) { limitErr = error; }
  eq(limitErr && limitErr.code, 'WORKSPACE_SNAPSHOT_LIMIT', '超限时 snapshot 仍抛 WORKSPACE_SNAPSHOT_LIMIT');
  eq(limitErr && limitErr.message, '工作区普通文件数超过快照上限 2');

  const s = createStation('inspect-config');
  const cfgPath = stationDir(s, 'config.json');
  const rawCfg = readJson(cfgPath);
  const base = m.loadConfig(s.root);
  check(base.snapshotIgnoredDirs.includes('node_modules') && base.snapshotIgnoredDirs.includes('__pycache__'), '默认忽略集不变');
  check(!base.snapshotIgnoredDirs.includes('context'), '默认不忽略 context');
  writeJson(cfgPath, { ...rawCfg, snapshotIgnoredDirs: ['context', 'cache/data', 'CONTEXT'] });
  const withExtra = m.loadConfig(s.root);
  eq(withExtra.snapshotIgnoredDirs.filter((d) => d === 'context').length, 1, '额外忽略目录去重小写');
  check(withExtra.snapshotIgnoredDirs.includes('cache/data'), '多段忽略目录生效');
  check(withExtra.snapshotIgnoredDirs.includes('node_modules'), '追加配置不替换默认集');
  fs.mkdirSync(path.join(dir, 'context', 'repo'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'context', 'repo', 'f.txt'), 'f');
  const ctxInspect = m.inspectWorkspace(dir, { maxFiles: 2000, ignoredDirs: withExtra.snapshotIgnoredDirs });
  eq(ctxInspect.count, 3, 'snapshotIgnoredDirs 以相同口径跳过 context');
  eq(ctxInspect.ignoredDirs.includes('context'), true);
  const badConfigs = [['..'], ['a/../b'], ['C:\\temp'], ['/abs'], ['a//b'], [''], ['.'], Array.from({ length: 33 }, (_, i) => `d${i}`)];
  for (const bad of badConfigs) {
    writeJson(cfgPath, { ...rawCfg, snapshotIgnoredDirs: bad });
    let threw = null;
    try { m.loadConfig(s.root); } catch (error) { threw = error; }
    check(threw && threw.code === 'WORKER_CONFIG_INVALID', `非法 snapshotIgnoredDirs 应拒绝：${JSON.stringify(bad).slice(0, 60)}`);
  }
});

test('27 snapshotIgnoredDirs 集成: context 内 2500 文件被忽略时不触发快照上限/产物 warning；默认口径同目录仍超限', async () => {
  const s = createStation('ignored-context', { snapshotIgnoredDirs: ['context'] });
  const ctxDir = path.join(s.workspaceDir, 'context');
  fs.mkdirSync(ctxDir, { recursive: true });
  eq(await createBulkFiles(ctxDir, 'ctx', 2500), 2500, 'context 下预置 2500 文件');
  const task = makeTask('stask_verify_ignored_0001', 'MODE=success\ncontext 为忽略目录');
  enqueueTask(s, task);
  const res = await runWorkerOnce(s, { timeoutMs: 40000 });
  eq(res.code, 0, `忽略目录场景应正常退出 (stderr=${res.stderr.slice(0, 400)})`);
  const ob = readJson(outboxPath(s, task.taskId));
  eq(ob.status, 'completed');
  eq(ob.replyText, ' \n最终答复：第一行\n第二行 —— 保留原样。\t \n');
  check(!('artifactsWarning' in ob), '被忽略目录不计入快照，不应产生 artifactsWarning');
  const wj = readWorkerJson(s);
  check(wj.workspace && typeof wj.workspace === 'object', 'worker.json 含 workspace 摘要');
  eq(wj.workspace.limit, 2000);
  check(wj.workspace.count < 2000, `忽略 context 后计数应小于上限：${wj.workspace.count}`);
  eq(wj.workspace.overLimit, false);
  check(wj.workspace.ignoredDirs.includes('context'), '摘要列出额外忽略目录');

  const m = await import(pathToFileURL(WORKER_SRC).href);
  const defaultInspect = m.inspectWorkspace(s.workspaceDir, { maxFiles: 2000 });
  eq(defaultInspect.overLimit, true, '默认配置不忽略 context（同目录仍超限）');
  eq(defaultInspect.truncated, true);
  eq(defaultInspect.count, 2001);
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------
async function main() {
  const t0 = Date.now();
  let passed = 0;
  let failed = 0;
  const filter = process.env.VERIFY_V32_FILTER;
  const selectedTests = filter ? tests.filter((item) => item.name.includes(filter)) : tests;
  console.log(`verify-v32-station-worker: node ${process.version} (${process.platform}/${process.arch}), ${selectedTests.length} tests, temp=${TEMP_BASE}`);
  for (const item of selectedTests) {
    const start = Date.now();
    try {
      await item.fn();
      passed += 1;
      console.log(`PASS  ${item.name} (${Date.now() - start}ms)`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${item.name} (${Date.now() - start}ms)`);
      console.log(`      ${String(error && error.stack ? error.stack : error).split('\n').slice(0, 6).join('\n      ')}`);
    }
    try {
      await reapLeftovers();
    } catch (error) {
      console.log(`WARN  leftover reap failed: ${error && error.message ? error.message : error}`);
    }
  }
  const durationMs = Date.now() - t0;
  console.log(`SUMMARY: ${passed} passed, ${failed} failed, ${selectedTests.length} tests, ${checks} assertions, ${durationMs}ms (${(durationMs / 1000).toFixed(1)}s)`);

  // Cleanup temp tree only after all test processes are dead; retry briefly for Windows file handles.
  let cleanupError = null;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await fs.promises.rm(TEMP_BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        cleanupError = null;
        break;
      } catch (error) {
        cleanupError = error;
        await sleep(150);
      }
    }
  } catch (error) {
    cleanupError = error;
  }
  if (cleanupError) {
    console.log(`CLEANUP FAIL: could not remove temp dir ${TEMP_BASE}: ${cleanupError.message}`);
    process.exitCode = 1;
  } else if (!exists(TEMP_BASE)) {
    console.log('CLEANUP OK: temp dir removed');
    if (failed === 0) process.exitCode = 0;
  } else {
    console.log(`CLEANUP FAIL: temp dir still exists: ${TEMP_BASE}`);
    process.exitCode = 1;
  }
  if (failed > 0) process.exitCode = 1;
  if (failed === 0 && cleanupError) process.exitCode = 1;
}

main().catch(async (error) => {
  console.error('verify-v32-station-worker fatal:', error && error.stack ? error.stack : error);
  try { await reapLeftovers(); } catch { /* ignore */ }
  try { await fs.promises.rm(TEMP_BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  process.exitCode = 1;
});
