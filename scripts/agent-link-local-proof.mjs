#!/usr/bin/env node
/**
 * Agent-link isolated local acceptance proof tool (offline-first).
 *
 * Scope of this phase: packaged Codex multi-round send/receive proof and
 * Antigravity backend model query only. Nothing here touches the network on
 * its own and importing this module performs no I/O. Only an explicit CLI
 * invocation made by the operator (after the delegation is registered) uses
 * the production components of this repository:
 *
 *   - codex:       `createCodexLinkDriver` (src/host/adapters/agent-link-codex.ts)
 *   - antigravity: `PersistentAcpClientPool` (src/host/acp-prototype/PersistentAcpClientPool.ts)
 *                  with the trusted `agy acp` launcher. No prompt is ever sent,
 *                  no model is ever switched and no existing session is listed
 *                  or loaded.
 *
 * Hard guarantees enforced by this file:
 *   - codex: explicit isolated CODEX_HOME only (never falls back to the real
 *     HOME profile); fresh dedicated workspace; at most 3 sends per entry
 *     across runs; exclusive state directory with a write-ahead ledger that is
 *     fsynced BEFORE every send; any failed/unknown/accepted-not-completed
 *     outcome stops immediately and leaves the entry blocked against a re-run
 *     (no automatic retry).
 *   - codex protocol: a unique random short word; round 1 asks for the word,
 *     round 2 asks a question that never contains the word, then the driver is
 *     closed and a new driver is created and asked the same context question
 *     in round 3 using the same nativeId without creating a new session;
 *     `observe` is compared item by item against every sent prompt and reply.
 *   - antigravity: fresh empty temp workspace + isolated config directory
 *     (`--gemini-dir`); only `session/new` and `readModel` are invoked;
 *     `prompt`, `setModel`, `loadSession`, `listSessions` are instrumented and
 *     refused/failed-closed. If isolation cannot be established the run is
 *     refused or blocked with a reason code.
 *   - evidence contains only booleans, counters, statuses and hashes; prompt
 *     text, reply text, the short word, session ids, model ids and raw error
 *     messages never appear in stdout, the evidence file or the ledger.
 *
 * Usage:
 *   node scripts/agent-link-local-proof.mjs codex --state-dir <dir> [--temp-root <dir>] [--out <file>] [--completion-ms N]
 *   node scripts/agent-link-local-proof.mjs antigravity --state-dir <dir> [--temp-root <dir>] [--agy-config-dir <dir>] [--out <file>] [--timeout-ms N]
 *
 *   codex: CODEX_HOME must be explicitly set to an isolated account copy
 *   prepared by the operator; --state-dir is a dedicated directory owned by
 *   this tool; --temp-root, when given, must be an empty dedicated directory.
 *
 * Exit codes: 0 verified, 1 verification failed/blocked during run,
 *             2 refused before touching any application (usage/guard/isolation).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SCHEMA = 'sf-agent-link/local-proof@1';
export const LEDGER_SCHEMA = 'sf-agent-link/local-proof-ledger@1';
export const MAX_SENDS_PER_ENTRY = 3;
export const APPS = Object.freeze(['codex', 'antigravity']);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_REQUEST_MS = 60_000;
const DEFAULT_COMPLETION_MS = 150_000;
const DEFAULT_CLOSE_MS = 5_000;
const DEFAULT_ACP_TIMEOUT_MS = 60_000;
const LEDGER_FILES = new Set(['ledger.json', 'ledger.lock', 'ledger.json.tmp']);
const WORD_DOMAIN = 'sf-local-proof-word\0';

/** Only these driver result reasons are copied into evidence; anything else becomes `other`. */
const REASON_ALLOWLIST = new Set([
  'auth', 'busy', 'deleted', 'archived', 'offline', 'mismatch', 'unsupported', 'unknown',
  'invalid-input', 'not-found', 'uncertain', 'timeout', 'send-timeout', 'completion-timeout',
  'connection-lost', 'already-in-progress', 'already-accepted', 'turn-failed', 'turn-interrupted',
  'turn-not-completed', 'requestId-reused', 'malformed-turn-start', 'scope-mismatch',
  'AUTHORIZATION_UNVERIFIED', 'quota', 'quota-exceeded', 'rate-limit',
]);

/** Scrubbed child environment allowlist (same shape as the earlier read-only agy probe). */
const SAFE_ENV_KEYS = [
  'SystemRoot', 'windir', 'ComSpec', 'PATH', 'PATHEXT',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_IDENTIFIER', 'NUMBER_OF_PROCESSORS', 'OS',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'TMP', 'TEMP',
  'APPDATA', 'LOCALAPPDATA', 'USERNAME', 'USERDOMAIN', 'COMPUTERNAME',
  'SystemDrive', 'ProgramData', 'ProgramFiles', 'ProgramFiles(x86)',
  'CommonProgramFiles', 'CommonProgramFiles(x86)',
];

export class ProofUsageError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'ProofUsageError';
    this.code = code;
  }
}

/** Refusal before any application/session/send is touched (exit code 2). */
export class ProofRefusal extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'ProofRefusal';
    this.code = code;
  }
}

/** A verification step failed during the run (exit code 1). */
export class ProofFailure extends Error {
  constructor(code, step, cause) {
    super(code);
    this.name = 'ProofFailure';
    this.code = code;
    this.step = step;
    this.cause = cause;
  }
}

/* -------------------------------------------------------------------------- */
/* Small pure helpers                                                         */
/* -------------------------------------------------------------------------- */

function sha256(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function wordHash(word) {
  return sha256(`${WORD_DOMAIN}${word}`);
}

function nowIso() {
  return new Date().toISOString();
}

function pathKey(raw) {
  let real = String(raw ?? '');
  try {
    real = fs.realpathSync.native(real);
  } catch {
    /* keep lexical path when it does not exist yet */
  }
  real = real.replace(/[\\/]+$/, '');
  if (real.length === 0) real = path.resolve(String(raw ?? ''));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function canonicalPath(raw) {
  let real = raw;
  try {
    real = fs.realpathSync.native(raw);
  } catch {
    real = path.resolve(raw);
  }
  real = real.replace(/[\\/]+$/, '');
  if (real.length === 0) real = path.resolve(raw);
  return real;
}

function isInside(child, parent) {
  const c = pathKey(child);
  const p = pathKey(parent);
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = p.endsWith(sep) ? p : `${p}${sep}`;
  return c === p || c.startsWith(prefix);
}

function isInsideRepo(target) {
  return isInside(target, REPO_ROOT);
}

function sanitizeError(error) {
  if (error && typeof error === 'object') {
    const out = { name: typeof error.name === 'string' ? error.name.slice(0, 60) : 'Error' };
    if (typeof error.code === 'string' && /^[A-Za-z0-9_.:-]{1,60}$/.test(error.code)) out.code = error.code;
    if (typeof error.kind === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(error.kind)) out.kind = error.kind;
    if (typeof error.definite === 'boolean') out.definite = error.definite;
    return out;
  }
  return { name: typeof error === 'string' ? 'Error' : typeof error, messageRedacted: true };
}

function classifyReason(reason) {
  if (typeof reason !== 'string' || reason.length === 0) return null;
  if (REASON_ALLOWLIST.has(reason)) return reason;
  return 'other';
}

/** Coarse, non-identifying classification for thrown ACP/driver errors. */
function classifyErrorClass(error) {
  if (!error || typeof error !== 'object') return 'unknown';
  const code = typeof error.code === 'string' ? error.code : '';
  const kind = typeof error.kind === 'string' ? error.kind : '';
  const name = typeof error.name === 'string' ? error.name : '';
  const message = typeof error.message === 'string' ? error.message : '';
  if (kind === 'auth' || code === 'auth') return 'auth-required';
  if (/-32000|authentication required|not logged in|login required|unauthori[sz]ed/i.test(message)) return 'auth-required';
  if (kind === 'timeout' || code === 'timeout' || /timed out|timeout/i.test(message)) return 'timeout';
  if (kind === 'closed' || code === 'closed') return 'connection-closed';
  if (kind === 'protocol' || name === 'AcpReconciliationError') return 'protocol';
  if (name === 'CodexLinkError' && /^[a-z-]+$/.test(code)) return code;
  if (kind && /^[a-z-]+$/.test(kind)) return kind;
  return 'unknown';
}

function readPositiveIntArg(flag, raw) {
  if (!/^\d+$/.test(String(raw ?? ''))) throw new ProofUsageError('invalid-number', `${flag} 需要正整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new ProofUsageError('invalid-number', `${flag} 需要正整数`);
  return value;
}

/* -------------------------------------------------------------------------- */
/* CLI argument parsing                                                       */
/* -------------------------------------------------------------------------- */

export const USAGE = [
  '用法:',
  '  node scripts/agent-link-local-proof.mjs codex --state-dir <隔离状态目录> [--temp-root <空临时目录>] [--out <独占证据文件>] [--completion-ms N]',
  '  node scripts/agent-link-local-proof.mjs antigravity --state-dir <隔离状态目录> [--temp-root <空临时目录>] [--agy-config-dir <隔离配置副本目录>] [--out <独占证据文件>] [--timeout-ms N]',
  '',
  '说明:',
  '  - 导入本模块无任何副作用；只有显式执行上述命令才会使用当前仓库的生产组件，且仍须总控事先登记。',
  '  - codex: 环境变量 CODEX_HOME 必须指向总控准备的隔离账号副本（绝不回落到真实 HOME）；每入口累计最多 3 次发送；',
  '    状态目录独占加锁，每次发送前先将记录落盘，失败/未知即停且不自动重试。',
  '    隔离副本须为不含链接的专用目录（根自身及父路径均不得为链接/联接点），且只含两个普通文件 auth.json 与 config.toml；含旧会话目录或其它文件一律拒绝。',
  '  - antigravity: 只在全新临时工作区新建会话，查询后台可选模型与当前模型；不发送 prompt、不切换模型、不读取已有会话。',
  '    未提供 --agy-config-dir 时使用全新空配置目录；没有登录态则阻断并给出原因码。',
  '    模型证据只给计数与 sha256(utf8(modelId)) 哈希（hashAlgorithm=sha256-utf8），可与 agy models 输出离线比对，不输出模型名原文。',
  '  - 不接受 --executable 等外部可执行路径参数。',
  '',
  '退出码: 0 已验证；1 运行中验证失败/阻断；2 使用错误或隔离校验拒绝（未触碰任何应用）。',
].join('\n');

/**
 * Parse CLI argv (without node/script). Pure; performs no filesystem or env access.
 * @param {string[]} argv
 */
export function parseProofArgs(argv) {
  const list = Array.isArray(argv) ? [...argv] : [];
  if (list.includes('--help') || list.includes('-h')) return { help: true };
  if (list.length === 0) throw new ProofUsageError('missing-app', '缺少应用参数（codex 或 antigravity）');
  const app = list.shift();
  if (!APPS.includes(app)) {
    throw new ProofUsageError('unsupported-app', `本阶段仅支持 codex 与 antigravity（收到 ${String(app).slice(0, 20)}）`);
  }
  const out = {
    help: false, app, stateDir: null, tempRoot: null, agyConfigDir: null, out: null,
    completionMs: null, timeoutMs: null,
  };
  const seen = new Set();
  const takeValue = (flag) => {
    if (list.length === 0) throw new ProofUsageError('missing-value', `${flag} 缺少取值`);
    const value = list.shift();
    if (typeof value !== 'string' || value.startsWith('--')) throw new ProofUsageError('missing-value', `${flag} 缺少取值`);
    return value;
  };
  while (list.length > 0) {
    const flag = list.shift();
    if (!flag.startsWith('--')) throw new ProofUsageError('unexpected-positional', '存在未识别的位置参数');
    if (flag === '--executable' || flag === '--command' || flag === '--codex-home' || flag === '--workspace') {
      throw new ProofUsageError('option-not-allowed', `${flag} 不被接受：可执行路径与账号目录只能来自可信位置或总控预置环境`);
    }
    if (seen.has(flag)) throw new ProofUsageError('duplicate-option', `${flag} 重复`);
    seen.add(flag);
    switch (flag) {
      case '--state-dir': out.stateDir = takeValue(flag); break;
      case '--temp-root': out.tempRoot = takeValue(flag); break;
      case '--out': out.out = takeValue(flag); break;
      case '--agy-config-dir':
        if (app !== 'antigravity') throw new ProofUsageError('option-not-applicable', `${flag} 仅适用于 antigravity`);
        out.agyConfigDir = takeValue(flag);
        break;
      case '--completion-ms':
        if (app !== 'codex') throw new ProofUsageError('option-not-applicable', `${flag} 仅适用于 codex`);
        out.completionMs = readPositiveIntArg(flag, takeValue(flag));
        break;
      case '--timeout-ms':
        if (app !== 'antigravity') throw new ProofUsageError('option-not-applicable', `${flag} 仅适用于 antigravity`);
        out.timeoutMs = readPositiveIntArg(flag, takeValue(flag));
        break;
      default:
        throw new ProofUsageError('unknown-option', `未知参数 ${String(flag).slice(0, 40)}`);
    }
  }
  if (out.stateDir === null || out.stateDir.length === 0) throw new ProofUsageError('state-dir-required', '必须提供 --state-dir');
  return out;
}

/* -------------------------------------------------------------------------- */
/* Dedicated directories, exclusive state and write-ahead ledger              */
/* -------------------------------------------------------------------------- */

function requireAbsolute(raw, label) {
  if (typeof raw !== 'string' || raw.trim().length === 0) throw new ProofRefusal(`${label}-required`);
  if (!path.isAbsolute(raw)) throw new ProofRefusal(`${label}-not-absolute`);
  return canonicalPath(raw);
}

function writeLedgerAtomic(stateDir, ledger) {
  ledger.updatedAt = nowIso();
  const tmp = path.join(stateDir, 'ledger.json.tmp');
  const target = path.join(stateDir, 'ledger.json');
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, `${JSON.stringify(ledger, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

/**
 * Open the dedicated state directory: exclusive lock + ledger.
 * Throws ProofRefusal (exit 2) when the directory is not dedicated, a lock is
 * already held, or the ledger is corrupt.
 */
function openState(stateDirRaw, app, runId) {
  const stateDir = requireAbsolute(stateDirRaw, 'state-dir');
  if (isInsideRepo(stateDir)) throw new ProofRefusal('state-dir-inside-worktree');
  let exists = false;
  try {
    const st = fs.statSync(stateDir);
    if (!st.isDirectory()) throw new ProofRefusal('state-dir-not-directory');
    exists = true;
  } catch (error) {
    if (error instanceof ProofRefusal) throw error;
    exists = false;
  }
  if (!exists) fs.mkdirSync(stateDir, { recursive: true });
  const canon = canonicalPath(stateDir);
  if (isInsideRepo(canon)) throw new ProofRefusal('state-dir-inside-worktree');
  const entries = fs.readdirSync(canon);
  if (entries.some((name) => !LEDGER_FILES.has(name))) throw new ProofRefusal('state-dir-not-dedicated');
  const lockPath = path.join(canon, 'ledger.lock');
  let lockFd;
  try {
    lockFd = fs.openSync(lockPath, 'wx');
  } catch (error) {
    if (error && error.code === 'EEXIST') throw new ProofRefusal('state-lock-held');
    throw error;
  }
  const cleanupLock = () => {
    try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
  };
  try {
    fs.writeSync(lockFd, JSON.stringify({ pid: process.pid, runId, app, startedAt: nowIso() }));
    fs.fsyncSync(lockFd);
  } finally {
    fs.closeSync(lockFd);
  }
  const ledgerPath = path.join(canon, 'ledger.json');
  let ledger;
  try {
    if (fs.existsSync(ledgerPath)) {
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      } catch {
        throw new ProofRefusal('ledger-corrupt');
      }
      if (!raw || raw.schema !== LEDGER_SCHEMA || raw.app !== app || !Array.isArray(raw.history) || !Array.isArray(raw.runs)
        || !Array.isArray(raw.wordHashes) || typeof raw.sendsAttempted !== 'number' || typeof raw.sendsConfirmed !== 'number') {
        throw new ProofRefusal('ledger-invalid');
      }
      ledger = raw;
    } else {
      ledger = {
        schema: LEDGER_SCHEMA,
        app,
        maxSendsPerEntry: MAX_SENDS_PER_ENTRY,
        sendsAttempted: 0,
        sendsConfirmed: 0,
        wordHashes: [],
        history: [],
        runs: [],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      writeLedgerAtomic(canon, ledger);
    }
  } catch (error) {
    cleanupLock();
    throw error;
  }
  return { stateDir: canon, lockPath, ledgerPath, ledger, created: !exists };
}

function releaseState(state) {
  if (!state) return;
  try {
    if (fs.existsSync(state.lockPath)) fs.unlinkSync(state.lockPath);
  } catch {
    /* best effort */
  }
}

/** Fail-closed budget check for sending entries; runs across all prior runs. */
function assertSendingAllowed(ledger) {
  if (!Number.isSafeInteger(ledger.maxSendsPerEntry) || ledger.maxSendsPerEntry < 1) {
    throw new ProofRefusal('ledger-invalid');
  }
  const unsettled = ledger.history.filter((entry) => entry && (entry.state === 'sending' || entry.state === 'uncertain'));
  if (unsettled.length > 0) throw new ProofRefusal('unsettled-prior-send');
  if (ledger.history.length >= ledger.maxSendsPerEntry) throw new ProofRefusal('send-budget-exhausted');
  // A complete proof needs all 3 rounds; any earlier attempt (even a definite
  // rejection) consumed budget, so a fresh run must not reuse this entry's ledger.
  if (ledger.history.length > 0) throw new ProofRefusal('prior-attempts-exist');
  return { attemptedBefore: ledger.history.length, budgetRemaining: ledger.maxSendsPerEntry - ledger.history.length };
}

function prepareDedicatedTempRoot(tempRootRaw, env) {
  let root;
  let created = false;
  if (tempRootRaw === null || tempRootRaw === undefined || String(tempRootRaw).trim().length === 0) {
    const base = canonicalPath(env?.TEMP || env?.TMP || os.tmpdir());
    root = fs.mkdtempSync(path.join(base, 'sf-agent-link-local-proof-'));
    created = true;
  } else {
    if (!path.isAbsolute(tempRootRaw)) throw new ProofRefusal('temp-root-not-absolute');
    if (isInsideRepo(tempRootRaw)) throw new ProofRefusal('temp-root-inside-worktree');
    root = canonicalPath(tempRootRaw);
    if (isInsideRepo(root)) throw new ProofRefusal('temp-root-inside-worktree');
    if (fs.existsSync(root)) {
      const st = fs.statSync(root);
      if (!st.isDirectory()) throw new ProofRefusal('temp-root-not-directory');
      if (fs.readdirSync(root).length > 0) throw new ProofRefusal('temp-root-not-empty');
    } else {
      fs.mkdirSync(root, { recursive: true });
      created = true;
    }
  }
  return { root, created };
}

function createFreshWorkspace(tempInfo) {
  const workspace = path.join(tempInfo.root, 'workspace');
  if (fs.existsSync(workspace)) throw new ProofRefusal('workspace-not-fresh');
  fs.mkdirSync(workspace, { recursive: false });
  const canon = canonicalPath(workspace);
  if (!isInside(canon, tempInfo.root)) throw new ProofRefusal('workspace-outside-temp-root');
  if (fs.readdirSync(canon).length !== 0) throw new ProofRefusal('workspace-not-empty');
  return canon;
}

/**
 * Symlink/junction/reparse detection that FAILS CLOSED: any lstat/readdir
 * error is treated as unsafe, and the root itself is inspected too.
 */
function hasUnsafeLinks(root) {
  const inspect = (target) => {
    let st;
    try {
      st = fs.lstatSync(target);
    } catch {
      return true; // unreadable/inaccessible => unsafe
    }
    if (st.isSymbolicLink() || (typeof st.fileAttributes === 'number' && (st.fileAttributes & 0x400) !== 0)) return true;
    if (!st.isDirectory()) return false;
    let names;
    try {
      names = fs.readdirSync(target);
    } catch {
      return true; // directory listing failed => unsafe
    }
    for (const name of names) {
      if (inspect(path.join(target, name))) return true;
    }
    return false;
  };
  return inspect(root);
}

/** True when the path exists OR cannot be probed safely (probe errors are treated as present). */
function pathPresent(target) {
  try {
    return fs.lstatSync(target) !== null;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return true;
  }
}

function cleanupTemp(tempInfo, workspace) {
  if (!tempInfo || !tempInfo.root) {
    return { workspaceRemoved: true, rootRemoved: true, skipped: false, reason: 'nothing-created' };
  }
  const hasWorkspace = typeof workspace === 'string' && workspace.length > 0;
  if (hasWorkspace && pathPresent(workspace) && hasUnsafeLinks(workspace)) {
    return { workspaceRemoved: false, rootRemoved: false, skipped: true, reason: 'reparse-point-or-unreadable' };
  }
  try {
    if (hasWorkspace && pathPresent(workspace)) fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    let rootRemoved = false;
    if (tempInfo.created) {
      if (pathPresent(tempInfo.root)) {
        if (hasUnsafeLinks(tempInfo.root)) {
          return {
            workspaceRemoved: !hasWorkspace || !pathPresent(workspace),
            rootRemoved: false,
            skipped: true,
            reason: 'reparse-point-or-unreadable',
          };
        }
        fs.rmSync(tempInfo.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
      rootRemoved = !pathPresent(tempInfo.root);
    }
    let tempRootEmpty = true;
    if (!tempInfo.created && pathPresent(tempInfo.root)) {
      try {
        tempRootEmpty = fs.readdirSync(tempInfo.root).length === 0;
      } catch {
        tempRootEmpty = false; // unreadable root => not proven empty
      }
    }
    return {
      workspaceRemoved: !hasWorkspace || !pathPresent(workspace),
      rootRemoved,
      tempRootEmpty,
      skipped: false,
    };
  } catch (error) {
    let workspaceRemoved = false;
    try {
      workspaceRemoved = !hasWorkspace || !pathPresent(workspace);
    } catch {
      workspaceRemoved = false;
    }
    let rootRemoved = false;
    try {
      rootRemoved = !tempInfo.created || !pathPresent(tempInfo.root);
    } catch {
      rootRemoved = false;
    }
    return {
      workspaceRemoved,
      rootRemoved,
      skipped: false,
      error: sanitizeError(error),
    };
  }
}

/* -------------------------------------------------------------------------- */
/* Codex environment guards                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Validate that `codexHome` is an explicit, dedicated isolated account copy.
 * Never reads any file inside it; only canonical path comparisons and stat.
 */
export function verifyIsolatedCodexHome(codexHomeRaw, env = process.env) {
  if (typeof codexHomeRaw !== 'string' || codexHomeRaw.trim().length === 0) {
    throw new ProofRefusal('codex-home-required', '必须由总控显式准备 CODEX_HOME；拒绝回落到真实 HOME');
  }
  if (!path.isAbsolute(codexHomeRaw)) throw new ProofRefusal('codex-home-not-absolute');
  // The root itself must be a plain directory, not a link/junction/reparse point,
  // and must canonicalize to itself (a linked parent component is also refused).
  let rootStat;
  try {
    rootStat = fs.lstatSync(codexHomeRaw);
  } catch {
    throw new ProofRefusal('codex-home-missing');
  }
  if (rootStat.isSymbolicLink() || (typeof rootStat.fileAttributes === 'number' && (rootStat.fileAttributes & 0x400) !== 0)) {
    throw new ProofRefusal('codex-home-link');
  }
  let real;
  try {
    real = fs.realpathSync.native(codexHomeRaw);
  } catch {
    throw new ProofRefusal('codex-home-missing');
  }
  if (pathKey(real) !== pathKey(codexHomeRaw)) throw new ProofRefusal('codex-home-link');
  const home = canonicalPath(real);
  const realCandidates = [path.join(os.homedir(), '.codex')];
  for (const key of ['USERPROFILE', 'HOME']) {
    const value = env && typeof env[key] === 'string' ? env[key] : '';
    if (value.trim().length > 0) realCandidates.push(path.join(value, '.codex'));
  }
  for (const candidate of realCandidates) {
    if (pathKey(home) === pathKey(candidate) || pathKey(codexHomeRaw) === pathKey(candidate)) {
      throw new ProofRefusal('codex-home-not-isolated');
    }
  }
  if (isInsideRepo(home)) throw new ProofRefusal('codex-home-inside-worktree');
  if (!rootStat.isDirectory()) throw new ProofRefusal('codex-home-not-directory');
  // Dedicated isolated account copy contract: an empty fresh root plus exactly
  // two regular, non-link files (auth.json, config.toml). No subdirectories
  // (so no old `sessions` store), no extra files, no links. File contents are
  // never opened or read by this tool.
  let names;
  try {
    names = fs.readdirSync(home);
  } catch {
    throw new ProofRefusal('codex-home-unreadable');
  }
  const expected = ['auth.json', 'config.toml'];
  if (names.length !== expected.length || !expected.every((name) => names.includes(name))) {
    throw new ProofRefusal('codex-home-not-dedicated');
  }
  for (const name of expected) {
    let entry;
    try {
      entry = fs.lstatSync(path.join(home, name));
    } catch {
      throw new ProofRefusal('codex-home-not-dedicated');
    }
    if (entry.isSymbolicLink() || (typeof entry.fileAttributes === 'number' && (entry.fileAttributes & 0x400) !== 0)
      || !entry.isFile()) {
      throw new ProofRefusal('codex-home-not-dedicated');
    }
  }
  return { canonical: home };
}

/* -------------------------------------------------------------------------- */
/* Codex multi-round proof                                                    */
/* -------------------------------------------------------------------------- */

const ROUND_KINDS = ['first-answer', 'context-question', 'reopen-context-question'];

function codexPrompts(word) {
  return [
    `请只回复下面的短词，不要添加任何其他文字：${word}`,
    '上一轮我让你只回复的那个短词是什么？请只回复那个短词本身，不要加引号或解释。',
    '请继续刚才的会话：我在第一轮让你只回复的那个短词是什么？请只回复那个短词本身，不要加引号或解释。',
  ];
}

function generateShortWord(ledger) {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const word = `QW${randomBytes(3).toString('hex').toUpperCase()}`;
    const hash = wordHash(word);
    if (!ledger.wordHashes.includes(hash)) {
      ledger.wordHashes.push(hash);
      return word;
    }
  }
  throw new ProofFailure('word-generation-failed', 'generate-word');
}

export async function loadProductionCodexFactory() {
  try {
    const modPath = path.join(REPO_ROOT, 'src', 'host', 'adapters', 'agent-link-codex.ts');
    const mod = await import(pathToFileURL(modPath).href);
    if (typeof mod.createCodexLinkDriver !== 'function') throw new Error('missing export');
    return mod.createCodexLinkDriver;
  } catch (error) {
    throw new ProofRefusal('production-codex-driver-unavailable', `无法加载生产 Codex 驱动: ${sanitizeError(error).name}`);
  }
}

function sourceFileHashes() {
  const files = {
    codexAdapter: 'src/host/adapters/agent-link-codex.ts',
    acpAdapter: 'src/host/adapters/agent-link-acp.ts',
    acpPool: 'src/host/acp-prototype/PersistentAcpClientPool.ts',
  };
  const out = {};
  for (const [key, rel] of Object.entries(files)) {
    try {
      const abs = path.join(REPO_ROOT, rel);
      out[`${key}Sha256`] = sha256(fs.readFileSync(abs));
    } catch {
      out[`${key}Sha256`] = null;
    }
  }
  return out;
}

function normalizeOptionalReason(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Run the packed-Codex 3-round proof.
 * All external effects are injectable for offline tests through `driverFactory`;
 * default is the repository's production `createCodexLinkDriver`.
 *
 * @param {object} options
 * @param {string} options.stateDir dedicated exclusive state directory
 * @param {string|null} [options.tempRoot] empty dedicated temp directory; tool-owned temp root when omitted
 * @param {string} [options.codexHome] explicit isolated CODEX_HOME (default process.env.CODEX_HOME)
 * @param {Record<string,string|undefined>} [options.env] environment for guards (default process.env)
 * @param {number} [options.completionMs]
 * @param {number} [options.requestMs]
 * @param {number} [options.closeMs]
 * @param {(opts: object) => any} [options.driverFactory] test seam; default production driver factory
 * @param {() => string} [options.now]
 */
export async function runCodexProof(options = {}) {
  const env = options.env ?? process.env;
  const now = typeof options.now === 'function' ? options.now : nowIso;
  const runId = randomUUID();
  const startedAt = now();
  const completionMs = Number.isSafeInteger(options.completionMs) && options.completionMs > 0 ? options.completionMs : DEFAULT_COMPLETION_MS;
  const requestMs = Number.isSafeInteger(options.requestMs) && options.requestMs > 0 ? options.requestMs : DEFAULT_REQUEST_MS;
  const closeMs = Number.isSafeInteger(options.closeMs) && options.closeMs > 0 ? options.closeMs : DEFAULT_CLOSE_MS;
  const result = {
    schema: SCHEMA,
    app: 'codex',
    mode: 'codex-multi-round',
    runId,
    startedAt,
    ok: false,
    exitCode: 2,
    status: 'not-started',
    maxSendsPerEntry: MAX_SENDS_PER_ENTRY,
    sendsAttempted: 0,
    sendsConfirmed: 0,
    createCalls: 0,
    driversCreated: 0,
    listCalls: 0,
    inspectCalls: 0,
    rounds: [],
    checks: {},
    isolation: {},
    source: sourceFileHashes(),
  };
  let state = null;
  let tempInfo = null;
  let workspace = null;
  let activeDriver = null;
  let word = null;
  let target = null;
  let nativeIdHash = null;
  let identityFingerprint = null;
  let expectedTurns = [];
  let currentStep = 'guard';
  let reopenInfo = null;
  let closeInfo = { closedDrivers: 0, closeErrors: 0, finalDriverClosed: false, readyFailureCloses: 0 };
  let failure = null;

  const assertIdentity = (driver, label) => {
    const identity = driver && driver.identity;
    if (!identity || typeof identity.fingerprint !== 'string' || identity.fingerprint.length === 0) {
      throw new ProofFailure('identity-unverified', label);
    }
    if (pathKey(identity.codexHome) !== pathKey(state?.codexHome ?? '')) {
      throw new ProofFailure('codex-home-mismatch', label);
    }
    if (pathKey(identity.workspace ?? '') !== pathKey(workspace ?? '')) {
      throw new ProofFailure('workspace-mismatch', label);
    }
  };

  try {
    // ---- guards (pure; no writes yet) --------------------------------------
    currentStep = 'guard-env';
    if (options.codexHome !== undefined && env && typeof env.CODEX_HOME === 'string' && env.CODEX_HOME.trim().length > 0
      && pathKey(options.codexHome) !== pathKey(env.CODEX_HOME)) {
      throw new ProofRefusal('codex-home-conflict', '传入的隔离 CODEX_HOME 与环境变量 CODEX_HOME 不一致');
    }
    const codexHome = verifyIsolatedCodexHome(options.codexHome ?? env.CODEX_HOME, env);
    result.isolation.codexHomeIsolated = true;
    result.isolation.codexHomeSha256 = sha256(pathKey(codexHome.canonical));

    // ---- exclusive state + write-ahead ledger ------------------------------
    currentStep = 'state';
    state = openState(options.stateDir, 'codex', runId);
    state.codexHome = codexHome.canonical;
    result.ledger = { stateDirSha256: sha256(state.stateDir), attemptsBefore: state.ledger.history.length };
    const budget = assertSendingAllowed(state.ledger);
    result.ledger.budgetRemainingBefore = budget.budgetRemaining;
    result.ledger.maxSendsPerEntry = state.ledger.maxSendsPerEntry;

    // ---- fresh dedicated workspace ----------------------------------------
    currentStep = 'temp';
    tempInfo = prepareDedicatedTempRoot(options.tempRoot ?? null, env);
    workspace = createFreshWorkspace(tempInfo);
    result.isolation.workspaceFreshEmpty = true;
    result.isolation.workspaceSha256 = sha256(pathKey(workspace));
    result.isolation.tempRootOwnedByTool = tempInfo.created === true;

    // ---- driver: create once, never list existing sessions ----------------
    currentStep = 'driver';
    const factory = typeof options.driverFactory === 'function' ? options.driverFactory : await loadProductionCodexFactory();
    const scope = { app: 'codex', deviceId: 'local', profileId: 'local-proof-codex', workspace };
    const newDriver = async (expectedFingerprint) => {
      let driver;
      try {
        driver = await factory({
          scope,
          ...(expectedFingerprint !== undefined ? { expectedFingerprint } : {}),
          timeouts: { requestMs, completionMs, closeMs },
        });
      } catch (error) {
        throw new ProofFailure('driver-create-failed', 'driver', error);
      }
      if (!driver || typeof driver.ready !== 'function') throw new ProofFailure('driver-malformed', 'driver');
      result.driversCreated += 1;
      try {
        await driver.ready();
      } catch (error) {
        // A driver whose ready() failed may still hold a child process or
        // connection; always attempt to close it before reporting the failure.
        if (typeof driver.close === 'function') {
          try {
            await driver.close();
            closeInfo.closedDrivers += 1;
            closeInfo.readyFailureCloses += 1;
          } catch {
            closeInfo.closeErrors += 1;
          }
        }
        const cls = classifyErrorClass(error);
        if (cls === 'auth-required') throw new ProofFailure('driver-auth-failed', 'driver', error);
        throw new ProofFailure('driver-ready-failed', 'driver', error);
      }
      return driver;
    };
    activeDriver = await newDriver(undefined);
    assertIdentity(activeDriver, 'driver-ready');
    if (activeDriver.scope?.app !== 'codex' || activeDriver.scope?.deviceId !== scope.deviceId
      || activeDriver.scope?.profileId !== scope.profileId || pathKey(activeDriver.scope?.workspace ?? '') !== pathKey(workspace)) {
      throw new ProofFailure('scope-mismatch', 'driver-ready');
    }
    if (typeof activeDriver.codexHome === 'string' && pathKey(activeDriver.codexHome) !== pathKey(codexHome.canonical)) {
      throw new ProofFailure('codex-home-mismatch', 'driver-ready');
    }
    identityFingerprint = activeDriver.identity.fingerprint;
    result.identity = { initialFingerprintSha256: sha256(identityFingerprint), stable: null };

    // ---- create exactly one fresh target session ---------------------------
    currentStep = 'create';
    result.createCalls += 1;
    try {
      target = await activeDriver.create({
        title: `SF local proof ${runId.slice(0, 8)}`,
        requestId: `local-proof-create-${runId}`,
      });
    } catch (error) {
      throw new ProofFailure('create-failed', 'create', error);
    }
    if (!target || typeof target.nativeId !== 'string' || target.nativeId.length === 0) {
      throw new ProofFailure('create-malformed', 'create');
    }
    if (target.app !== scope.app || target.deviceId !== scope.deviceId || target.profileId !== scope.profileId
      || pathKey(target.workspace ?? '') !== pathKey(workspace)) {
      throw new ProofFailure('create-scope-mismatch', 'create');
    }
    nativeIdHash = sha256(target.nativeId);
    result.session = { created: true, nativeIdSha256: nativeIdHash, nativeIdLength: target.nativeId.length };

    // ---- unique random short word and non-leaking prompts ------------------
    currentStep = 'word';
    word = generateShortWord(state.ledger);
    const prompts = codexPrompts(word);
    if (prompts[1].includes(word) || prompts[2].includes(word)) {
      throw new ProofFailure('prompt-leaks-answer', 'word');
    }
    result.wordSha256 = wordHash(word);

    // ---- rounds 1..3 --------------------------------------------------------
    for (let index = 0; index < 3; index += 1) {
      const round = index + 1;
      const kind = ROUND_KINDS[index];
      currentStep = `round-${round}`;

      // Round 3 runs on a freshly reopened driver, same nativeId, no new session.
      if (round === 3) {
        currentStep = 'reopen';
        reopenInfo = {
          attempted: true, driverCloseOk: false, driversCreatedBefore: result.driversCreated,
          expectedFingerprintPinned: true, sameNativeId: true, identityFingerprintMatches: null,
        };
        result.reopen = reopenInfo;
        try {
          await activeDriver.close();
          closeInfo.closedDrivers += 1;
          reopenInfo.driverCloseOk = true;
        } catch (error) {
          closeInfo.closeErrors += 1;
          throw new ProofFailure('reopen-close-failed', 'reopen', error);
        }
        activeDriver = null;
        try {
          activeDriver = await newDriver(identityFingerprint);
        } catch (error) {
          const cause = error && typeof error === 'object' && 'cause' in error && error.cause ? error.cause : error;
          const cls = classifyErrorClass(cause);
          if (cls === 'mismatch') throw new ProofFailure('identity-drift', 'reopen', cause);
          throw new ProofFailure('reopen-failed', 'reopen', cause);
        }
        assertIdentity(activeDriver, 'reopen');
        if (activeDriver.identity.fingerprint !== identityFingerprint) {
          throw new ProofFailure('identity-drift', 'reopen');
        }
        if (activeDriver.scope?.app !== scope.app || pathKey(activeDriver.scope?.workspace ?? '') !== pathKey(workspace)) {
          throw new ProofFailure('scope-mismatch', 'reopen');
        }
        reopenInfo.driversCreatedAfter = result.driversCreated;
        reopenInfo.identityFingerprintMatches = true;
        result.reopen = reopenInfo;
        currentStep = 'round-3';
      }

      const prompt = prompts[index];
      const requestId = `local-proof-send-${runId}-r${round}`;
      const requestIdHash = sha256(requestId);
      // Defensive cap: the ledger is the single source of truth for sends across runs.
      if (state.ledger.history.length >= state.ledger.maxSendsPerEntry) {
        throw new ProofFailure('send-budget-exceeded', `round-${round}`);
      }

      // Durable write-ahead record BEFORE invoking send. If the process dies
      // inside send(), the next run sees state 'sending' and refuses to send.
      const journal = {
        runId,
        round,
        kind,
        requestIdSha256: requestIdHash,
        nativeIdSha256: nativeIdHash,
        promptSha256: sha256(prompt),
        expectedReplySha256: wordHash(word),
        state: 'sending',
        startedAt: now(),
        settledAt: null,
        resultStatus: null,
        reasonClass: null,
        replySha256: null,
        replyTrimmedMatchesExpected: null,
      };
      state.ledger.history.push(journal);
      state.ledger.sendsAttempted = state.ledger.history.length;
      writeLedgerAtomic(state.stateDir, state.ledger);
      result.sendsAttempted += 1;

      const roundSummary = {
        round,
        kind,
        status: 'send-pending',
        replyMatchesExpected: false,
        replyPresent: false,
        replyLength: 0,
        replySha256: null,
        expectedReplySha256: wordHash(word),
        promptSha256: sha256(prompt),
        questionContainsWord: round === 1 ? true : prompt.includes(word),
        reasonClass: null,
        observe: null,
      };
      result.rounds.push(roundSummary);

      let sendResult;
      try {
        sendResult = await activeDriver.send({ target, requestId, text: prompt, history: [], notes: [] });
      } catch (error) {
        journal.state = 'uncertain';
        journal.resultStatus = 'threw';
        journal.reasonClass = classifyErrorClass(error);
        journal.settledAt = now();
        writeLedgerAtomic(state.stateDir, state.ledger);
        roundSummary.status = 'send-threw';
        roundSummary.reasonClass = journal.reasonClass;
        throw new ProofFailure('send-threw', `round-${round}`, error);
      }

      const status = sendResult && typeof sendResult.status === 'string' ? sendResult.status : 'malformed';
      const reply = sendResult && typeof sendResult.reply === 'string' ? sendResult.reply : '';
      const replyTrimmed = reply.trim();
      const replyMatches = status === 'completed' && replyTrimmed.length > 0 && wordHash(replyTrimmed) === wordHash(word);
      const reasonClass = classifyReason(normalizeOptionalReason(sendResult?.reason));

      journal.resultStatus = status;
      journal.reasonClass = reasonClass;
      journal.replySha256 = status === 'completed' ? sha256(reply) : null;
      journal.replyTrimmedMatchesExpected = replyMatches;
      journal.settledAt = now();
      journal.state = status === 'completed' ? 'completed' : status === 'rejected' ? 'rejected' : 'uncertain';
      if (status === 'completed') {
        state.ledger.sendsConfirmed += 1;
        result.sendsConfirmed += 1;
      }
      writeLedgerAtomic(state.stateDir, state.ledger);

      roundSummary.status = status === 'completed' ? (replyMatches ? 'verified' : 'reply-mismatch') : `send-${status}`;
      roundSummary.replyMatchesExpected = replyMatches;
      roundSummary.replyPresent = reply.length > 0;
      roundSummary.replyLength = reply.length;
      roundSummary.replySha256 = status === 'completed' ? sha256(reply) : null;
      roundSummary.reasonClass = reasonClass;

      const roundFailure = (() => {
        if (status === 'rejected') return new ProofFailure('send-rejected', `round-${round}`);
        if (status === 'uncertain') return new ProofFailure('send-uncertain', `round-${round}`);
        if (status === 'accepted') return new ProofFailure('send-not-completed', `round-${round}`);
        if (status !== 'completed') return new ProofFailure('send-malformed', `round-${round}`);
        if (!replyMatches) return new ProofFailure('reply-mismatch', `round-${round}`);
        return null;
      })();

      // Always compare the observation when the driver can still be reached,
      // even after a wrong reply, so evidence records what the native side holds.
      if (status === 'completed' || status === 'accepted') {
        expectedTurns = [...expectedTurns, { role: 'user', text: prompt }, { role: 'assistant', text: reply }];
      }
      let observed = null;
      let observeThrew = null;
      if (status === 'completed') {
        try {
          observed = await activeDriver.observe(target.nativeId);
        } catch (error) {
          observeThrew = sanitizeError(error);
        }
      }
      if (status === 'completed') {
        const list = Array.isArray(observed) ? observed : [];
        const items = expectedTurns.map((turn, i) => {
          const got = i < list.length ? list[i] : null;
          const roleOk = got !== null && got.role === turn.role;
          const textOk = got !== null && typeof got.text === 'string' && got.text === turn.text;
          return {
            role: turn.role,
            present: got !== null,
            matched: roleOk && textOk,
            expectedSha256: sha256(turn.text),
            observedSha256: got !== null && typeof got.text === 'string' ? sha256(got.text) : null,
          };
        });
        const countMatches = list.length === expectedTurns.length;
        const allMatched = countMatches && items.every((item) => item.matched);
        roundSummary.observe = {
          ok: observeThrew === null && allMatched,
          threw: observeThrew !== null,
          error: observeThrew,
          turnCount: list.length,
          expectedTurnCount: expectedTurns.length,
          countMatches,
          rolesMatch: countMatches && items.every((item) => item.present && item.role === expectedTurns[items.indexOf(item)]?.role),
          textsMatch: allMatched,
          items: items.map((item) => ({ role: item.role, matched: item.matched, expectedSha256: item.expectedSha256, observedSha256: item.observedSha256 })),
        };
      }

      if (roundFailure !== null) throw roundFailure;
      if (roundSummary.observe === null || roundSummary.observe.ok !== true) {
        throw new ProofFailure('observe-mismatch', `round-${round}`);
      }

      // Identity must not drift while the same driver is in use.
      if (!activeDriver.identity || activeDriver.identity.fingerprint !== identityFingerprint) {
        throw new ProofFailure('identity-drift', `round-${round}`);
      }
    }

    result.checks = {
      threeSendsAttempted: result.sendsAttempted === 3,
      threeRepliesConfirmed: result.sendsConfirmed === 3,
      singleSessionCreated: result.createCalls === 1,
      twoDriversUsed: result.driversCreated === 2,
      reopenSameNativeId: reopenInfo?.driverCloseOk === true && reopenInfo?.identityFingerprintMatches === true
        && result.rounds.length === 3 && result.rounds[2].kind === 'reopen-context-question',
      round2QuestionDidNotLeakWord: result.rounds[1]?.questionContainsWord === false,
      round3QuestionDidNotLeakWord: result.rounds[2]?.questionContainsWord === false,
      allRepliesMatched: result.rounds.length === 3 && result.rounds.every((round) => round.replyMatchesExpected === true),
      observationMatchedItemByItem: result.rounds.length === 3 && result.rounds.every((round) => round.observe?.ok === true),
      noListOrInspectOnExistingSessions: result.listCalls === 0 && result.inspectCalls === 0,
      sameNativeIdAcrossRounds: state.ledger.history.length === 3 && state.ledger.history.every((entry) => entry.nativeIdSha256 === nativeIdHash),
    };
    result.identity.stable = true;
    failure = Object.values(result.checks).every(Boolean) ? null : new ProofFailure('checks-failed', 'finalize');
    if (failure === null) {
      result.ok = true;
      result.exitCode = 0;
      result.status = 'verified';
    } else {
      throw failure;
    }
  } catch (error) {
    if (error instanceof ProofRefusal) {
      result.status = `refused:${error.code}`;
      result.refusedReason = error.code;
      result.exitCode = 2;
      failure = error;
    } else if (error instanceof ProofFailure) {
      result.status = error.code;
      result.exitCode = 1;
      result.failure = { code: error.code, step: error.step, error: error.cause ? sanitizeError(error.cause) : null };
      failure = error;
    } else {
      result.status = 'error';
      result.exitCode = 1;
      result.failure = { code: 'unexpected', step: currentStep, error: sanitizeError(error) };
      failure = error;
    }
  } finally {
    // Close any live driver exactly once.
    if (activeDriver && typeof activeDriver.close === 'function') {
      try {
        await activeDriver.close();
        closeInfo.closedDrivers += 1;
        closeInfo.finalDriverClosed = true;
      } catch {
        closeInfo.closeErrors += 1;
        closeInfo.finalDriverClosed = false;
      }
      activeDriver = null;
    }
    result.close = closeInfo;
    // Cleanup only this tool's fresh workspace / tool-owned temp root.
    result.cleanup = cleanupTemp(tempInfo, workspace);
    result.cleanupOk = result.cleanup?.workspaceRemoved === true
      && (tempInfo === null || tempInfo === undefined || tempInfo.created !== true || result.cleanup?.rootRemoved === true);
    if (result.exitCode === 0) {
      if (closeInfo.finalDriverClosed !== true || closeInfo.closeErrors !== 0) {
        result.ok = false;
        result.exitCode = 1;
        result.status = 'close-failed';
      } else if (result.cleanupOk !== true) {
        result.ok = false;
        result.exitCode = 1;
        result.status = 'cleanup-failed';
      }
    }
    // Ledger run summary (never contains prompt/reply/word/session/model text).
    if (state) {
      try {
        state.ledger.runs.push({
          runId,
          app: 'codex',
          status: result.status,
          ok: result.ok === true,
          exitCode: result.exitCode,
          sendsAttempted: result.sendsAttempted,
          sendsConfirmed: result.sendsConfirmed,
          rounds: result.rounds.map((round) => ({
            round: round.round,
            kind: round.kind,
            status: round.status,
            replyMatchesExpected: round.replyMatchesExpected,
            observeOk: round.observe?.ok ?? null,
          })),
          startedAt,
          finishedAt: now(),
        });
        writeLedgerAtomic(state.stateDir, state.ledger);
        result.ledger.attemptsAfter = state.ledger.history.length;
        result.ledger.sendsAttemptedTotal = state.ledger.sendsAttempted;
        result.ledger.sendsConfirmedTotal = state.ledger.sendsConfirmed;
        result.ledger.unsettledRemaining = state.ledger.history.some((entry) => entry.state === 'sending' || entry.state === 'uncertain');
      } catch (error) {
        result.ledger.writeError = sanitizeError(error);
        if (result.exitCode === 0) {
          result.ok = false;
          result.exitCode = 1;
          result.status = 'ledger-write-failed';
        }
      }
      releaseState(state);
    }
    result.finishedAt = now();
    if (result.status === 'not-started' || result.exitCode === 2) {
      // Refusal/guard failure: checks stay empty; ok stays false.
      result.ok = false;
    }
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* Antigravity model-query-only proof                                         */
/* -------------------------------------------------------------------------- */

/** Trusted agy executable resolution, mirroring host trusted locations only. Never takes caller input. */
export function resolveTrustedAgyExecutable(env = process.env) {
  const names = process.platform === 'win32' ? ['agy.exe'] : ['agy'];
  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    if (localAppData.length > 0 && path.isAbsolute(localAppData)) {
      candidates.push(path.join(localAppData, 'agy', 'bin', 'agy.exe'));
    }
  }
  const pathValue = typeof env.PATH === 'string' ? env.PATH : '';
  for (const entry of pathValue.split(path.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (dir.length === 0 || !path.isAbsolute(dir)) continue;
    for (const name of names) candidates.push(path.join(dir, name));
  }
  for (const candidate of candidates) {
    try {
      const real = fs.realpathSync.native(candidate);
      if (isInsideRepo(real)) continue;
      const st = fs.statSync(real);
      if (!st.isFile() || st.size <= 0) continue;
      const base = path.basename(real).toLowerCase();
      if (!names.includes(base)) continue;
      return real;
    } catch {
      /* try the next trusted candidate */
    }
  }
  return null;
}

function buildScrubbedChildEnv(sourceEnv, overrides) {
  const out = {};
  const allowedUpper = new Set(SAFE_ENV_KEYS.map((key) => key.toUpperCase()));
  const sourceByUpper = new Map(Object.keys(sourceEnv ?? {}).map((key) => [key.toUpperCase(), key]));
  for (const key of SAFE_ENV_KEYS) {
    const actual = sourceByUpper.get(key.toUpperCase());
    if (actual !== undefined && sourceEnv[actual] !== undefined) out[key] = sourceEnv[actual];
  }
  // Explicit undefined tombstones override the subprocess runtime's scrubbed base
  // so DSH_*, proxy, proxy-credential and AGY/ANTIGRAVITY variables cannot leak in.
  for (const key of Object.keys(sourceEnv ?? {})) {
    if (!allowedUpper.has(key.toUpperCase())) out[key] = undefined;
  }
  Object.assign(out, overrides);
  return out;
}

function validateIsolatedAgyConfigDir(configDirRaw, env) {
  if (!path.isAbsolute(configDirRaw)) throw new ProofRefusal('agy-config-not-absolute');
  const dir = canonicalPath(configDirRaw);
  const forbidden = [];
  for (const home of new Set([os.homedir(), env?.USERPROFILE, env?.HOME].filter((v) => typeof v === 'string' && v.trim().length > 0))) {
    forbidden.push(path.join(home, '.gemini'));
    forbidden.push(path.join(home, '.gemini', 'antigravity'));
  }
  if (typeof env?.ANTIGRAVITY_HOME === 'string' && env.ANTIGRAVITY_HOME.trim().length > 0) {
    forbidden.push(env.ANTIGRAVITY_HOME);
  }
  if (typeof env?.ANTIGRAVITY_CLI_HOME === 'string' && env.ANTIGRAVITY_CLI_HOME.trim().length > 0) {
    forbidden.push(env.ANTIGRAVITY_CLI_HOME);
  }
  for (const candidate of forbidden) {
    if (pathKey(dir) === pathKey(candidate) || isInside(dir, candidate)) throw new ProofRefusal('agy-config-not-isolated');
  }
  if (isInsideRepo(dir)) throw new ProofRefusal('agy-config-inside-worktree');
  let st;
  try { st = fs.statSync(dir); } catch { throw new ProofRefusal('agy-config-missing'); }
  if (!st.isDirectory()) throw new ProofRefusal('agy-config-not-directory');
  return dir;
}

/** Wrap the ACP client so any prompt/model-switch/history-read is counted and refused. */
function instrumentAcpClient(client, counts) {
  const guard = (name) => {
    counts[name] += 1;
    throw new ProofFailure('forbidden-operation', `acp-${name}`);
  };
  return {
    get initialized() { return client.initialized; },
    get permissions() { return client.permissions; },
    get key() { return client.key; },
    async newSession(cwd, opts) {
      counts.newSession += 1;
      return client.newSession(cwd, opts);
    },
    readModel(sessionId) {
      counts.readModel += 1;
      return client.readModel(sessionId);
    },
    prompt() { return guard('prompt'); },
    enqueuePrompt() { return guard('enqueuePrompt'); },
    setModel() { return guard('setModel'); },
    loadSession() { return guard('loadSession'); },
    refreshSession() { return guard('refreshSession'); },
    listSessions() { return guard('listSessions'); },
    cancel() { return guard('cancel'); },
    releaseSession() { return guard('releaseSession'); },
  };
}

export async function loadProductionAcpPool(env = process.env) {
  const modPath = path.join(REPO_ROOT, 'src', 'host', 'acp-prototype', 'PersistentAcpClientPool.ts');
  // Fast path: Node's native type stripping loads the file directly when it
  // only uses erasable TypeScript syntax.
  try {
    const mod = await import(pathToFileURL(modPath).href);
    if (typeof mod.PersistentAcpClientPool === 'function') return mod.PersistentAcpClientPool;
  } catch {
    // Node's strip-only mode rejects non-erasable syntax such as constructor
    // parameter properties used by AcpReconciliationError. Fall through to an
    // in-memory transpile with the trusted TypeScript compiler from DSH_SOURCE
    // (required anyway by the pool's runtime resolution). No file is written.
  }
  try {
    const dshSource = env && typeof env.DSH_SOURCE === 'string' && path.isAbsolute(env.DSH_SOURCE) ? env.DSH_SOURCE : null;
    if (dshSource === null) throw new ProofRefusal('production-acp-pool-unavailable', '未设置绝对路径 DSH_SOURCE，无法在内存中转换生产 ACP 池');
    const tsPath = path.join(dshSource, 'node_modules', 'typescript', 'lib', 'typescript.js');
    if (!fs.existsSync(tsPath)) throw new ProofRefusal('production-acp-pool-unavailable', 'DSH_SOURCE 下缺少 TypeScript 编译器');
    const tsMod = await import(pathToFileURL(tsPath).href);
    const ts = tsMod.default ?? tsMod;
    const source = fs.readFileSync(modPath, 'utf8');
    const output = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        verbatimModuleSyntax: false,
        removeComments: false,
      },
      fileName: 'PersistentAcpClientPool.ts',
    }).outputText;
    const mod = await import(`data:text/javascript;base64,${Buffer.from(output, 'utf8').toString('base64')}`);
    if (typeof mod.PersistentAcpClientPool !== 'function') throw new Error('missing export');
    return mod.PersistentAcpClientPool;
  } catch (error) {
    if (error instanceof ProofRefusal) throw error;
    throw new ProofRefusal('production-acp-pool-unavailable', `无法加载生产 ACP 池: ${sanitizeError(error).name}`);
  }
}

function modelStateEvidence(modelState) {
  if (!modelState || typeof modelState !== 'object') return null;
  const current = typeof modelState.current === 'string' ? modelState.current : '';
  const available = Array.isArray(modelState.available) ? modelState.available.filter((item) => typeof item === 'string') : [];
  // Never emit raw model ids; hashes let the operator compare with `agy models` offline.
  return {
    supported: true,
    hashAlgorithm: 'sha256-utf8',
    configIdSha256: typeof modelState.configId === 'string' ? sha256(modelState.configId) : null,
    currentPresent: current.length > 0,
    currentSha256: current.length > 0 ? sha256(current) : null,
    availableCount: available.length,
    availableSha256: available.map((item) => sha256(item)),
    availableUnique: new Set(available).size === available.length,
    currentInAvailable: current.length > 0 && available.includes(current),
  };
}

/**
 * Antigravity model-query-only proof.
 * Only `session/new` (in a fresh temp workspace) and `readModel` are executed on
 * an isolated `agy acp` launch. No prompt, no model switch, no existing session.
 */
export async function runAntigravityModelProof(options = {}) {
  const env = options.env ?? process.env;
  const now = typeof options.now === 'function' ? options.now : nowIso;
  const runId = randomUUID();
  const startedAt = now();
  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_ACP_TIMEOUT_MS;
  const result = {
    schema: SCHEMA,
    app: 'antigravity',
    mode: 'antigravity-models-only',
    runId,
    startedAt,
    ok: false,
    exitCode: 2,
    status: 'not-started',
    sendsAttempted: 0,
    sendsConfirmed: 0,
    rounds: [],
    checks: {},
    isolation: {},
    calls: {
      newSession: 0, readModel: 0, prompt: 0, enqueuePrompt: 0, setModel: 0,
      loadSession: 0, refreshSession: 0, listSessions: 0, cancel: 0, releaseSession: 0,
    },
    source: sourceFileHashes(),
  };
  let state = null;
  let tempInfo = null;
  let workspace = null;
  let pool = null;
  let launch = null;
  let client = null;
  let currentStep = 'guard';
  let recon = null;
  let failure = null;
  let closeInfo = { attempted: false, poolCloseOk: null, poolExit: null, shutdownOk: null, poolSizeAfter: null };
  let configDir = null;

  try {
    // ---- guards (pure; no writes yet) --------------------------------------
    currentStep = 'guard-env';
    const agyExe = typeof options.resolveAgy === 'function'
      ? options.resolveAgy(env)
      : resolveTrustedAgyExecutable(env);
    if (typeof agyExe !== 'string' || agyExe.length === 0 || !path.isAbsolute(agyExe) || !fs.existsSync(agyExe)) {
      throw new ProofRefusal('agy-not-found');
    }
    const agyReal = canonicalPath(agyExe);
    if (isInsideRepo(agyReal)) throw new ProofRefusal('agy-inside-worktree');
    result.launch = {
      executableSha256: sha256(pathKey(agyReal)),
      executableName: path.basename(agyReal).toLowerCase(),
      argsShape: ['acp', '--gemini-dir', '<isolated-config-dir>'],
      permissionPolicy: 'reject',
    };

    // ---- exclusive state ----------------------------------------------------
    currentStep = 'state';
    state = openState(options.stateDir, 'antigravity', runId);
    result.ledger = { stateDirSha256: sha256(state.stateDir), attemptsBefore: state.ledger.history.length };

    // ---- isolated config dir ------------------------------------------------
    currentStep = 'config';
    if (typeof options.agyConfigDir === 'string' && options.agyConfigDir.trim().length > 0) {
      configDir = validateIsolatedAgyConfigDir(options.agyConfigDir, env);
      result.isolation.configMode = 'isolated-copy';
    } else {
      result.isolation.configMode = 'fresh-empty';
    }

    // ---- fresh workspace ----------------------------------------------------
    currentStep = 'temp';
    tempInfo = prepareDedicatedTempRoot(options.tempRoot ?? null, env);
    workspace = createFreshWorkspace(tempInfo);
    if (configDir === null) {
      configDir = path.join(tempInfo.root, 'agy-config');
      fs.mkdirSync(configDir, { recursive: false });
      if (fs.readdirSync(configDir).length !== 0) throw new ProofRefusal('agy-config-not-empty');
    }
    result.isolation.workspaceFreshEmpty = true;
    result.isolation.workspaceSha256 = sha256(pathKey(workspace));
    result.isolation.configDirSha256 = sha256(pathKey(configDir));
    result.isolation.configDirDiffersFromRealProfile = true;
    result.isolation.tempRootOwnedByTool = tempInfo.created === true;

    // ---- scrubbed launch ----------------------------------------------------
    currentStep = 'launch';
    const childEnv = buildScrubbedChildEnv(env, { ANTIGRAVITY_HOME: configDir });
    const launchKey = `acp-link:${sha256(`acp-launch\0antigravity\0${pathKey(configDir)}\0${pathKey(workspace)}`).slice(0, 32)}`;
    launch = {
      key: launchKey,
      command: agyReal,
      args: ['acp', '--gemini-dir', configDir],
      cwd: workspace,
      env: childEnv,
      permissionPolicy: 'reject',
    };
    result.isolation.envTombstones = Object.values(childEnv).filter((value) => value === undefined).length;
    result.isolation.envOverridesOnlyIsolation = true;

    // ---- production pool + instrumented client -----------------------------
    currentStep = 'pool';
    const PoolClass = typeof options.poolFactory === 'function' ? options.poolFactory : await loadProductionAcpPool(env);
    const poolOptions = {
      graceMs: 1500,
      timeoutMs,
      idleMs: 60_000,
      onReconciliationRequired: (_key, error) => {
        recon = { occurred: true, errorClass: classifyErrorClass(error) };
      },
    };
    pool = typeof options.poolFactory === 'function'
      ? await options.poolFactory(poolOptions)
      : new PoolClass(poolOptions);

    currentStep = 'acquire';
    const rawClient = await pool.acquire(launch);
    client = instrumentAcpClient(rawClient, result.calls);
    const info = rawClient?.initialized?.agentInfo;
    const agentName = info && typeof info.name === 'string' ? info.name : '';
    const agentVersion = info && typeof info.version === 'string' ? info.version : '';
    if (agentName.length === 0 || agentVersion.length === 0) {
      throw new ProofFailure('handshake-incomplete', 'acquire');
    }
    const permissions = rawClient.permissions ?? {};
    result.handshake = {
      ok: true,
      protocolVersion: rawClient.initialized?.protocolVersion ?? null,
      agentName: agentName.slice(0, 80),
      agentVersion: agentVersion.slice(0, 40),
      permissions: {
        allow_once: typeof permissions.allow_once === 'number' ? permissions.allow_once : null,
        reject_once: typeof permissions.reject_once === 'number' ? permissions.reject_once : null,
        cancelled: typeof permissions.cancelled === 'number' ? permissions.cancelled : null,
      },
    };

    // ---- create ONE fresh session in the fresh workspace (no prompt) --------
    currentStep = 'new-session';
    const sessionId = await client.newSession(workspace, { authorizeCreate: () => true });
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new ProofFailure('session-create-malformed', 'new-session');
    }
    result.session = { created: true, sessionIdSha256: sha256(sessionId), sessionIdLength: sessionId.length };

    // ---- read model state only ---------------------------------------------
    currentStep = 'read-model';
    let modelState = null;
    try {
      modelState = client.readModel(sessionId);
    } catch (error) {
      result.models = { supported: false, errorClass: classifyErrorClass(error) };
      throw new ProofFailure('models-query-failed', 'read-model', error);
    }
    result.models = modelStateEvidence(modelState);
    if (result.models === null) {
      result.models = {
        supported: false,
        hashAlgorithm: 'sha256-utf8',
        configIdSha256: null,
        currentPresent: false,
        currentSha256: null,
        availableCount: 0,
        availableSha256: [],
        availableUnique: true,
        currentInAvailable: false,
      };
      result.status = 'models-unavailable';
      result.failure = { code: 'models-unavailable', step: 'read-model', error: null };
      throw new ProofFailure('models-unavailable', 'read-model');
    }
    if (result.models.availableCount === 0) {
      throw new ProofFailure('models-empty', 'read-model');
    }
    if (!result.models.currentPresent) {
      throw new ProofFailure('current-model-missing', 'read-model');
    }
    if (!result.models.currentInAvailable) {
      throw new ProofFailure('current-model-not-listed', 'read-model');
    }

    // ---- close pool ---------------------------------------------------------
    currentStep = 'close';
    closeInfo.attempted = true;
    try {
      const exit = await pool.close(launch.key);
      closeInfo.poolCloseOk = true;
      closeInfo.poolExit = exit ? {
        exitCode: exit.exitCode ?? null,
        signal: exit.signal ?? null,
        forced: exit.forced === true,
        treeExited: exit.treeExited === true,
      } : null;
    } catch (error) {
      closeInfo.poolCloseOk = false;
      closeInfo.poolCloseError = sanitizeError(error);
      throw new ProofFailure('pool-close-failed', 'close', error);
    }
    try {
      await pool.shutdown(0);
      closeInfo.shutdownOk = true;
    } catch (error) {
      closeInfo.shutdownOk = false;
      closeInfo.shutdownError = sanitizeError(error);
      throw new ProofFailure('pool-shutdown-failed', 'close', error);
    }
    closeInfo.poolSizeAfter = typeof pool.size === 'number' ? pool.size : null;

    result.checks = {
      handshakeOk: result.handshake.ok === true,
      freshWorkspaceSessionCreated: result.session.created === true,
      modelsReported: result.models.supported === true && result.models.availableCount > 0,
      currentModelReported: result.models.currentPresent === true && result.models.currentInAvailable === true,
      zeroPrompts: result.calls.prompt === 0 && result.calls.enqueuePrompt === 0,
      zeroModelChanges: result.calls.setModel === 0,
      zeroExistingSessionReads: result.calls.loadSession === 0 && result.calls.listSessions === 0 && result.calls.refreshSession === 0,
      permissiveActionsZero: result.handshake.permissions.allow_once === 0,
      poolClosedAndEmpty: closeInfo.poolCloseOk === true && closeInfo.poolExit?.treeExited === true
        && closeInfo.shutdownOk === true && closeInfo.poolSizeAfter === 0,
    };
    if (!Object.values(result.checks).every(Boolean)) throw new ProofFailure('checks-failed', 'finalize');
    result.ok = true;
    result.exitCode = 0;
    result.status = 'models-verified';
  } catch (error) {
    if (error instanceof ProofRefusal) {
      result.status = `refused:${error.code}`;
      result.refusedReason = error.code;
      result.exitCode = 2;
      failure = error;
    } else if (error instanceof ProofFailure) {
      if (result.status === 'not-started' || result.status === 'models-unavailable') {
        /* keep the specific models-unavailable status */
        if (error.code !== 'models-unavailable') result.status = error.code;
      } else {
        result.status = error.code;
      }
      result.exitCode = 1;
      result.failure = { code: error.code, step: error.step, error: error.cause ? sanitizeError(error.cause) : null };
      failure = error;
    } else {
      // Anything thrown by acquire/newSession/readModel is reduced to a class,
      // never a raw message (which may contain paths, auth links or account hints).
      result.status = 'blocked';
      result.exitCode = 1;
      result.failure = { code: 'blocked', step: currentStep, errorClass: classifyErrorClass(error), error: sanitizeError(error) };
      failure = error;
    }
  } finally {
    // If the pool is still open (failure path), close the entry and shut down.
    if (pool) {
      if (launch && closeInfo.poolCloseOk !== true && (result.handshake?.ok === true || client !== null)) {
        closeInfo.attempted = true;
        try {
          const exit = await pool.close(launch.key);
          closeInfo.poolCloseOk = true;
          closeInfo.poolExit = exit ? {
            exitCode: exit.exitCode ?? null,
            signal: exit.signal ?? null,
            forced: exit.forced === true,
            treeExited: exit.treeExited === true,
          } : null;
        } catch (error) {
          closeInfo.poolCloseOk = false;
          closeInfo.poolCloseError = sanitizeError(error);
        }
      }
      if (closeInfo.shutdownOk !== true) {
        try {
          await pool.shutdown(0);
          closeInfo.shutdownOk = true;
        } catch (error) {
          closeInfo.shutdownOk = false;
          closeInfo.shutdownError = sanitizeError(error);
        }
      }
      closeInfo.poolSizeAfter = typeof pool.size === 'number' ? pool.size : null;
    }
    result.close = closeInfo;
    if (recon !== null) result.reconciliation = recon;
    result.cleanup = cleanupTemp(tempInfo, workspace);
    result.cleanupOk = result.cleanup?.workspaceRemoved === true
      && (tempInfo === null || tempInfo === undefined || tempInfo.created !== true || result.cleanup?.rootRemoved === true);
    if (result.exitCode === 0 && result.cleanupOk !== true) {
      result.ok = false;
      result.exitCode = 1;
      result.status = 'cleanup-failed';
    }
    if (state) {
      try {
        state.ledger.runs.push({
          runId,
          app: 'antigravity',
          status: result.status,
          ok: result.ok === true,
          exitCode: result.exitCode,
          sendsAttempted: 0,
          sendsConfirmed: 0,
          sessionCreates: result.calls.newSession,
          startedAt,
          finishedAt: now(),
        });
        writeLedgerAtomic(state.stateDir, state.ledger);
      } catch (error) {
        result.ledger.writeError = sanitizeError(error);
        if (result.exitCode === 0) {
          result.ok = false;
          result.exitCode = 1;
          result.status = 'ledger-write-failed';
        }
      }
      releaseState(state);
    }
    result.finishedAt = now();
    if (result.exitCode === 2) result.ok = false;
  }
  return result;
}

/* -------------------------------------------------------------------------- */
/* CLI main                                                                   */
/* -------------------------------------------------------------------------- */

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseProofArgs(argv);
  } catch (error) {
    if (error instanceof ProofUsageError) {
      process.stderr.write(`${JSON.stringify({ ok: false, status: 'usage-error', code: error.code })}\n`);
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
    throw error;
  }
  if (parsed.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  // Validate optional evidence output path before running anything.
  let outPath = null;
  if (parsed.out !== null) {
    outPath = canonicalPath(parsed.out);
    if (isInsideRepo(outPath)) {
      process.stderr.write(`${JSON.stringify({ ok: false, status: 'usage-error', code: 'out-inside-worktree' })}\n`);
      return 2;
    }
    if (fs.existsSync(outPath)) {
      process.stderr.write(`${JSON.stringify({ ok: false, status: 'usage-error', code: 'out-exists' })}\n`);
      return 2;
    }
    if (!fs.existsSync(path.dirname(outPath))) {
      process.stderr.write(`${JSON.stringify({ ok: false, status: 'usage-error', code: 'out-parent-missing' })}\n`);
      return 2;
    }
  }
  const env = process.env;
  let result;
  if (parsed.app === 'codex') {
    result = await runCodexProof({
      stateDir: parsed.stateDir,
      tempRoot: parsed.tempRoot,
      codexHome: env.CODEX_HOME,
      completionMs: parsed.completionMs ?? undefined,
      env,
    });
  } else {
    result = await runAntigravityModelProof({
      stateDir: parsed.stateDir,
      tempRoot: parsed.tempRoot,
      agyConfigDir: parsed.agyConfigDir,
      timeoutMs: parsed.timeoutMs ?? undefined,
      env,
    });
  }
  if (outPath !== null) {
    try {
      fs.writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
      result.evidenceWrite = { ok: true, bytes: fs.statSync(outPath).size };
    } catch (error) {
      result.evidenceWrite = { ok: false, error: sanitizeError(error) };
      if (result.exitCode === 0) {
        result.ok = false;
        result.exitCode = 1;
        result.status = 'evidence-write-failed';
      }
    }
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      process.stderr.write(`${JSON.stringify({ ok: false, status: 'fatal', error: sanitizeError(error) })}\n`);
      process.exitCode = 1;
    },
  );
}
