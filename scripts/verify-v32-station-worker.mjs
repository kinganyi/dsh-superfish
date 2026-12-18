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
const WORKER_SRC = path.join(REPO_ROOT, 'src', 'host', 'station', 'worker.mjs');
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
//        long | artifacts | noisy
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
  try { fs.unlinkSync('to-delete.txt'); } catch {}
  session('session-artifacts-1');
  finalEvent('session-artifacts-1', 'completed', '产物已生成，见清单。');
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
    workerVersion: '1.0.0',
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

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('00 纯函数: 超时常量/解析、安全路径、默认传输限额、子进程 env 剥离', async () => {
  const m = await import(pathToFileURL(WORKER_SRC).href);
  eq(m.WORKER_VERSION, '1.0.0');
  eq(m.WORKER_PROTOCOL, 1);
  eq([m.ARTIFACT_MAX_FILE_BYTES, m.ARTIFACT_MAX_FILES, m.ARTIFACT_MAX_TOTAL_BYTES], [8 * 1024 * 1024, 20, 32 * 1024 * 1024], '契约默认产物限额');
  eq([m.DEFAULT_TASK_TIMEOUT_MS, m.MAX_TASK_TIMEOUT_MS, m.MAX_SNAPSHOT_FILES], [900000, 1800000, 2000]);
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
  eq(ob.workerVersion, '1.0.0');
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
  check(exists(stationDir(s, 'state', `${task.taskId}.claimed`)), 'claimed 原件保留审计');
  check(!exists(stationDir(s, 'worker.lock')), '退出后 worker.lock 已释放');
  const wj = readWorkerJson(s);
  check(['idle', 'stopping'].includes(wj.state), `final worker.json state=${wj.state}`);
  eq(wj.currentTaskId, null);
  eq(wj.nodeId, s.cfg.nodeId);
  eq(wj.version, '1.0.0');
  eq(wj.pid !== undefined, true);
  check(typeof wj.startedAt === 'string' && typeof wj.heartbeatAt === 'string');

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
  for (const absent of ['unchanged.txt', 'sub/keep.txt', 'to-delete.txt', '.git/ignored.txt']) {
    check(!listed.has(absent), `${absent} 必须被排除`);
  }
  check(!fs.existsSync(path.join(ws, 'to-delete.txt')) && fs.existsSync(path.join(ws, '.git', 'ignored.txt')), 'fake 确实删除/创建了对照文件');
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
    eq(ob.workerVersion, '1.0.0');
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
  check(exists(stationDir(s, 'worker.lock')), '常驻期间持有 worker.lock');

  // 第二个 worker 同 root 启动：必须被 lock 拒绝，不能处理任何东西。
  const second = await runWorkerOnce(s);
  eq(second.code, 3, `第二个 worker 应 exit 3 (stderr=${second.stderr.slice(0, 300)})`);
  check(second.stderr.includes('已有同根 worker') || second.stderr.includes('worker'), '锁拒绝应有可读 stderr');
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
  eq(wj1.version, '1.0.0');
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
  eq(readJson(statePath(s, task.taskId)).status, 'completed');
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
  writeJson(stationDir(s, 'worker.lock'), { pid: deadPid, startedAt: new Date().toISOString(), nodeId: s.cfg.nodeId, version: '1.0.0' });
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
        fs.rmSync(TEMP_BASE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  try { fs.rmSync(TEMP_BASE, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
  process.exitCode = 1;
});
