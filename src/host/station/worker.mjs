#!/usr/bin/env node
/**
 * SuperFish 远程驻点薄 worker（v32 / Worker Contract v1）
 * ---------------------------------------------------------------------------
 * 纯 Node.js ESM，只使用 Node 内置模块；不依赖 SuperFish / npm 包 / 网络 / 监听端口。
 * 运行时文件布局（全部位于 <workDir> 内）：
 *   station/config.json       归属与运行配置（只读；绝不读凭据文件）
 *   station/bin/worker.mjs    本文件（由 provisioner 拷入）
 *   station/inbox/*.json      等待认领的任务
 *   station/outbox/*.json     终态结果（等待本地 relay ACK）
 *   station/outbox/acked/     已 ACK 归档（worker 不自动清理）
 *   station/state/<id>.json   任务状态 accepted / running / completed / failed
 *   station/state/worker.json worker 心跳（含 assetSha256：启动时自身 worker.mjs 的哈希）
 *   station/state/<id>.claimed 认领后的临时任务文件（仅在执行/恢复期间保留；终态后删除，不长期留存 prompt）
 *   station/logs/             受控日志（不含 prompt 全文与凭据）
 *   station/worker.lock       单实例锁（pid + startedAt）
 *
 * 单任务生命周期（单并发、串行）：
 *   inbox/<taskId>.json --原子 rename--> state/<taskId>.claimed
 *   -> state accepted -> 尽力做 workspace sha256 快照（失败/超限只跳过产物采集，不阻塞任务）
 *   -> spawn DSH（prompt 走 UTF-8 stdin）
 *   -> state running（心跳）-> 用户墙钟超时 / 停止请求：先标状态，再杀整棵进程树
 *   -> 解析 --json NDJSON：首个 session 的 sessionId + 最后一个 final
 *   -> 采集变更 artifacts 元数据（不内嵌文件内容；采集失败不清空/改写 DSH 的真实答复）
 *   -> 原子写 outbox/<taskId>.json（tmp 写 UTF-8 无 BOM 后 rename）
 *   -> state completed/failed -> 清理 .claimed（原始 prompt）-> 下一个任务
 *
 * 安全与协议要点（实现理由见各处注释）：
 *   - prompt 绝不进 argv / 日志；只经 child.stdin.end(prompt, 'utf8') 传给 DSH。
 *   - 子进程 env = 继承 process.env，剥离 DSH_* / DEEPSEEK_* 及常见敏感名后，
 *     显式设置 DSH_HOME / DSH_AGENTS_HOME / DSH_TELEMETRY_DISABLED。不读取、不传递任何 API Key；
 *     模型凭据由远端 DSH 专用 profile 自行处理（worker 从不打开凭据文件）。
 *   - 成功当且仅当：exitCode===0 && final.reason?.kind==='completed'
 *     && final.sessionId===首个 session 的 sessionId && typeof final.text==='string'
 *     && final.text.trim().length>0，且没有 stdout 协议错误、没有被超时/停止终止。
 *     replyText 原样取 final.text（不 trim 内文、不拼中间 text/thinking/stderr）。
 *   - 超时/停止是 worker 自己的墙钟裁决；即使 launcher 收到 SIGTERM 后 exit 0 也不算成功。
 *     Windows 用 %SystemRoot%\System32\taskkill.exe /PID <pid> /T /F 杀整棵树（无 shell），
 *     POSIX 用 detached 进程组的 kill(-pid, SIGTERM) -> SIGKILL 兜底。
 *   - 双执行防护：单实例锁 + inbox->claimed 原子 rename + 认领前按 state/outbox 去重 +
 *     outbox 存在即拒绝覆盖 + 启动恢复只写 WORKER_INTERRUPTED failed，绝不重跑旧任务。
 *   - 产物：任务前后各遍历 workspace 普通文件（不跟随 symlink/junction；跳过 node_modules/.git/
 *     .venv/venv/dist/build/__pycache__ 目录整棵），
 *     比对 sha256/size/mtime；新增、内容变化或元数据变化的文件列出；执行中被删除的文件忽略。
 *     默认 transferable = 单文件 <= 8 MiB、最多 20 个、累计 <= 32 MiB；超出仍列元数据但
 *     transferable:false。可选 config 字段只能收紧限额（用于测试/运维）。
 *     快照超限/失败绝不使任务未执行或丢弃模型答复：outbox 照按 DSH 结果写，artifacts:[]，
 *     并附可选 artifactsWarning 供 relay 在回复末尾如实标注。
 *   - 资源上限：快照最多 2000 个普通文件；stdout/stderr 原始诊断各保留前 256 KiB；
 *     logs/<taskId>.log 与 logs/worker.log 都有字节上限；stdout 单行解析上限 32 Mi 字符。
 *   - 工作区摘要：worker.json 心跳附带只读 dirent 的 workspace 摘要（count/limit/overLimit/
 *     truncated/ignoredDirs/checkedAt），启动/终态/空闲每 60s 重算；只提示不阻断。可选
 *     config.snapshotIgnoredDirs 追加忽略目录（workspace 相对目录，1..3 段、最多 32 项；与默认集相加，
 *     单段按任意层目录名匹配、多段按相对路径后缀匹配）。
 *   - 单实例锁若指向存活 pid：worker.json 心跳新鲜且 pid 一致 → 直接认定同根活跃（免冷启查询）；
 *     否则核对命令行确属「本 root 的 worker.mjs」（轻量 WMI/cscript，失败回退 PowerShell+30s 超时）；
 *     真同根才拒绝，无关存活进程（PID 复用）按陈旧锁接管，核验失败保守拒绝。
 *   - 崩溃恢复强杀孤儿 childPid 前必须核验进程创建时间（±15s）与命令特征（dshEntry + --profile）：
 *     只有匹配才 taskkill /T /F；PID 复用/查询失败/旧状态缺身份字段一律不杀。
 *
 * CLI:
 *   worker.mjs [--root <workDir>] [--once] [--daemon]
 *   worker.mjs [--root <workDir>] --stop
 *   worker.mjs --help | --version
 *   root 默认由本文件位置推导：<workDir>/station/bin/worker.mjs -> <workDir>。
 *
 * 退出码：0 正常（含 --stop 已发出请求）；1 运行时致命错误；2 用法/配置错误；3 同根锁被占用。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const WORKER_VERSION = '1.1.0';
export const WORKER_PROTOCOL = 1;
export const DEFAULT_PROFILE = 'superfish-station';

export const EXIT_OK = 0;
export const EXIT_FATAL = 1;
export const EXIT_USAGE_OR_CONFIG = 2;
export const EXIT_LOCK_BUSY = 3;

/** 任务墙钟超时：默认 15 分钟；task.timeoutMs 只在 [1000, 1800000] 内被视为“合理”覆盖。 */
export const DEFAULT_TASK_TIMEOUT_MS = 900_000;
export const MIN_TASK_TIMEOUT_MS = 1_000;
export const MAX_TASK_TIMEOUT_MS = 1_800_000;
/** config.taskTimeoutMs 由运维/测试直接控制，允许比 task 覆盖更小的下限（便于快速超时测试）。 */
export const MIN_CONFIG_TIMEOUT_MS = 100;

/** 心跳/轮询/日志/快照的默认上限。 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 2_000;
export const MIN_HEARTBEAT_INTERVAL_MS = 50;
export const MAX_HEARTBEAT_INTERVAL_MS = 60_000;
export const DEFAULT_POLL_INTERVAL_MS = 500;
export const MIN_POLL_INTERVAL_MS = 25;
export const MAX_POLL_INTERVAL_MS = 30_000;

export const MAX_SNAPSHOT_FILES = 2000;
export const MAX_WORKSPACE_DEPTH = 64;
/** 常见大型依赖/内部目录：整棵跳过，不纳入产物快照（Windows 名称大小写不敏感）。 */
export const SNAPSHOT_IGNORED_DIRS = Object.freeze(['node_modules', '.git', '.venv', 'venv', 'dist', 'build', '__pycache__']);
/** 可选 config.snapshotIgnoredDirs 的边界（与内置集相加，绝不替换默认忽略集）。 */
export const MAX_SNAPSHOT_IGNORED_DIR_ENTRIES = 32;
export const MAX_SNAPSHOT_IGNORED_DIR_SEGMENTS = 3;
/** 空闲期工作区摘要的刷新间隔（不是每 2s 心跳都扫盘）。 */
const WORKSPACE_SUMMARY_REFRESH_MS = 60_000;
export const ARTIFACT_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const ARTIFACT_MAX_FILES = 20;
export const ARTIFACT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

export const MAX_TASK_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_RAW_STREAM_LOG_BYTES = 256 * 1024;
export const MAX_TASK_LOG_BYTES = 32 * 1024;
export const MAX_WORKER_LOG_BYTES = 128 * 1024;
export const MAX_ERROR_MESSAGE_CHARS = 600;
export const MAX_STDOUT_LINE_CHARS = 32 * 1024 * 1024;
const KILL_CLOSE_GRACE_MS = 15_000;
const LOCK_WRITE_SETTLE_MS = 400; // wx 创建后写入 pid 的瞬时窗口；空/坏锁超过此年龄按 stale 清理
// 锁身份核验：正常重复启动由 worker.json 新鲜心跳快速判定（免进程查询）；只有心跳缺失/过期才查
// 命令行。命令行走轻量 WSH/WMI（cscript，实测 ~2-4s），失败回退 PowerShell+CIM，并把超时放宽到
// 30s（本机冷启 Get-CimInstance 实测 6.9–15.8s，旧 8s 上限必超时）。
const LOCK_IDENTITY_QUERY_TIMEOUT_MS = 30_000;
const WSH_PROCESS_QUERY_TIMEOUT_MS = 12_000;
const LOCK_HEARTBEAT_FRESH_MS = 120_000; // 与 station-script Get-WorkerInfo 的 120s stale 窗口一致
const CHILD_START_TIME_TOLERANCE_MS = 15_000; // spawn() 返回与内核 CreationDate 的允许偏差
const PROCESS_IDENTITY_CACHE_TTL_MS = 5_000;

const TASK_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const NODE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const INTERRUPTED_MESSAGE = '远端任务被中断，未完成；请重新发起';

// ---------------------------------------------------------------------------
// 基础文本 / 错误 / 原子文件工具
// ---------------------------------------------------------------------------

function isoNow() {
  return new Date().toISOString();
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function errBrief(error) {
  if (!error) return 'unknown';
  let text;
  if (typeof error === 'string') text = error;
  else {
    const code = error.code ? String(error.code) : '';
    const message = error.message ? String(error.message) : String(error);
    text = code && !message.includes(code) ? `${code}: ${message}` : message;
  }
  return oneline(text, 300);
}

function oneline(text, max = 300) {
  const s = String(text == null ? '' : text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, Math.max(0, max - 1))}…` : s;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function redactKnownPaths(text, cfg) {
  if (!text || !cfg) return text;
  let out = String(text);
  const pairs = [
    [cfg.workspaceDir, '<workspace>'],
    [cfg.dshHome, '<dshHome>'],
    [cfg.stationDir, '<station>'],
    [cfg.root, '<workDir>'],
  ];
  for (const [needle, placeholder] of pairs) {
    if (typeof needle !== 'string' || needle.length === 0) continue;
    try {
      out = out.replace(new RegExp(escapeRegExp(path.resolve(needle)), 'gi'), placeholder);
    } catch {
      // 正则替换失败不致命：退化为原文（长度仍受限）。
    }
  }
  return out;
}

function shortenErrorMessage(message, cfg, max = MAX_ERROR_MESSAGE_CHARS) {
  let s = String(message == null ? '' : message)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = redactKnownPaths(s, cfg);
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 极端环境下 SharedArrayBuffer 不可用：跳过短暂退避。
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, ms)));
}

/** Windows 的 rename 可能短暂被读文件/杀毒占用（EPERM/EBUSY），做有限重试；ENOENT 等不重试。 */
function renameSyncWithRetry(from, to, attempts = 6) {
  let lastError;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      lastError = error;
      if (!error || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      if (i < attempts - 1) sleepSync(10 * (i + 1));
    }
  }
  throw lastError;
}

/** 同目录临时文件写 UTF-8（无 BOM）后 rename，保证读者只看见完整 JSON。 */
function writeFileAtomicSync(filePath, text) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomBytes(5).toString('hex')}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* fsync 不是所有文件系统都支持 */ }
    fs.closeSync(fd);
    fd = null;
    renameSyncWithRetry(tmp, filePath);
  } catch (error) {
    try { if (fd !== null) fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

/** 读普通 JSON 文件（拒绝 symlink、目录；限制字节数）；ENOENT 由调用者处理。 */
function readJsonFileStrict(filePath, maxBytes = MAX_TASK_FILE_BYTES) {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    const error = new Error('不是普通文件');
    error.code = 'E_NOT_REGULAR';
    throw error;
  }
  if (st.size > maxBytes) {
    const error = new Error(`文件超过 ${maxBytes} 字节上限`);
    error.code = 'E_TOO_LARGE';
    throw error;
  }
  return JSON.parse(stripBom(fs.readFileSync(filePath, 'utf8')));
}

function readJsonIfExists(filePath, maxBytes = MAX_TASK_FILE_BYTES) {
  try {
    return { exists: true, ok: true, value: readJsonFileStrict(filePath, maxBytes) };
  } catch (error) {
    if (error && error.code === 'ENOENT') return { exists: false, ok: false, error };
    return { exists: true, ok: false, error };
  }
}

function appendLimitedLog(filePath, line, maxBytes) {
  try {
    let size = 0;
    try { size = fs.statSync(filePath).size; } catch (error) { if (error.code !== 'ENOENT') return; }
    if (size >= maxBytes) return;
    const remaining = maxBytes - size;
    let text = `${line}\n`;
    let buf = Buffer.from(text, 'utf8');
    if (buf.length > remaining) {
      if (remaining < 24) return;
      text = `${line.slice(0, Math.max(1, Math.floor(line.length * (remaining - 16) / buf.length)))} …[truncated]\n`;
      buf = Buffer.from(text, 'utf8');
      if (buf.length > remaining) buf = buf.subarray(0, remaining);
    }
    fs.appendFileSync(filePath, buf);
  } catch {
    // 日志失败不能影响任务主流程。
  }
}

function appendWorkerLog(cfg, message) {
  const file = path.join(cfg.logsDir, 'worker.log');
  appendLimitedLog(file, `[${isoNow()}] ${oneline(message, 500)}`, MAX_WORKER_LOG_BYTES);
}

function appendTaskLog(cfg, taskId, message) {
  if (!isSafeTaskId(taskId)) return;
  const file = path.join(cfg.logsDir, `${taskId}.log`);
  appendLimitedLog(file, `[${isoNow()}] ${oneline(message, 500)}`, MAX_TASK_LOG_BYTES);
}

// ---------------------------------------------------------------------------
// 配置、参数、路径与纯函数（可单独测试）
// ---------------------------------------------------------------------------

const USAGE = [
  'SuperFish 远程驻点薄 worker',
  '',
  '用法:',
  '  worker.mjs [--root <workDir>] [--once] [--daemon]',
  '  worker.mjs [--root <workDir>] --stop',
  '  worker.mjs --help | --version',
  '',
  '  --root <workDir>  工作站根目录；默认由 worker.mjs 所在位置推导 (<workDir>/station/bin/worker.mjs -> <workDir>)',
  '  --once           处理当前 inbox 待执行任务（含启动恢复）后退出；不常驻',
  '  --daemon         常驻轮询 + 心跳（默认）',
  '  --stop           向同根运行中的 worker 写停止请求（不获取锁、不启动新 worker）',
  '',
  '退出码: 0 正常; 1 运行时错误; 2 用法/配置错误; 3 同根 worker.lock 被存活进程占用',
].join('\n');

export function parseWorkerArgs(argv) {
  const opts = { mode: 'daemon', root: null, help: false, version: false };
  const list = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < list.length; i += 1) {
    const arg = String(list[i]);
    if (arg === '--root') {
      const value = list[i + 1];
      if (typeof value !== 'string' || value.trim() === '') {
        const error = new Error('--root 需要一个目录参数');
        error.exitCode = EXIT_USAGE_OR_CONFIG;
        throw error;
      }
      opts.root = value;
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value.trim()) {
        const error = new Error('--root 需要一个目录参数');
        error.exitCode = EXIT_USAGE_OR_CONFIG;
        throw error;
      }
      opts.root = value;
    } else if (arg === '--once') {
      opts.mode = 'once';
    } else if (arg === '--daemon') {
      opts.mode = 'daemon';
    } else if (arg === '--stop') {
      opts.mode = 'stop';
    } else if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--version' || arg === '-V') {
      opts.version = true;
    } else {
      const error = new Error(`未知参数: ${oneline(arg, 80)}`);
      error.exitCode = EXIT_USAGE_OR_CONFIG;
      throw error;
    }
  }
  return opts;
}

export function isSafeTaskId(value) {
  return typeof value === 'string' && TASK_ID_RE.test(value);
}

/**
 * 相对产物路径安全校验：仅 `/` 分隔的相对路径；拒绝绝对路径、盘符、`..`/`.`/空段、
 * 反斜杠、控制字符与冒号（Windows ADS）。worker 自己用 path.relative 构造后再验证一次。
 */
export function isSafeRelPath(value) {
  if (typeof value !== 'string') return false;
  if (value.length === 0 || value.length > 4096) return false;
  if (/[\u0000-\u001f\u007f]/.test(value)) return false;
  if (value.includes('\\') || value.includes(':')) return false;
  if (value.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const parts = value.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false;
  return true;
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * task.timeoutMs 仅在 [1000, 1800000] 内是合理覆盖；否则回退 config.taskTimeoutMs（默认 900000）。
 * config.taskTimeoutMs 由运维控制，clamp 到 [100, 1800000]，允许测试用更小的墙钟值。
 */
export function resolveTaskTimeoutMs(taskTimeoutMs, configTimeoutMs) {
  let fromConfig = DEFAULT_TASK_TIMEOUT_MS;
  if (typeof configTimeoutMs === 'number' && Number.isFinite(configTimeoutMs) && configTimeoutMs > 0) {
    fromConfig = clampNumber(configTimeoutMs, MIN_CONFIG_TIMEOUT_MS, MAX_TASK_TIMEOUT_MS, DEFAULT_TASK_TIMEOUT_MS);
  }
  if (typeof taskTimeoutMs === 'number' && Number.isFinite(taskTimeoutMs)
    && taskTimeoutMs >= MIN_TASK_TIMEOUT_MS && taskTimeoutMs <= MAX_TASK_TIMEOUT_MS) {
    return Math.trunc(taskTimeoutMs);
  }
  return fromConfig;
}

const STRIPPED_ENV_RE = /^(?:DSH_|DEEPSEEK_)/i;
/**
 * 常见密钥/令牌类环境变量名（大小写不敏感）。只删不读：worker 从不记录 env 值。
 * 保留 PATH/SystemRoot/USERPROFILE/ELECTRON_RUN_AS_NODE 等运行所需变量（Electron Node 复跑时
 * ELECTRON_RUN_AS_NODE 必须保留，否则 Electron 可执行文件会以 GUI 方式启动）。
 */
const SENSITIVE_ENV_RE = /(?:api[_-]?key|secret|token|password|passwd|credential|private[_-]?key)/i;

/** 子进程 env：剥离继承的 DSH_ 与 DEEPSEEK_ 前缀变量及敏感名后，显式设置专用 home 与遥测关闭。 */
export function buildChildEnv(sourceEnv, cfg) {
  const out = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined) continue;
    if (STRIPPED_ENV_RE.test(key)) continue;
    if (SENSITIVE_ENV_RE.test(key)) continue;
    out[key] = value;
  }
  out.DSH_HOME = cfg.dshHome;
  out.DSH_AGENTS_HOME = path.join(cfg.dshHome, '.agents');
  out.DSH_TELEMETRY_DISABLED = '1';
  return out;
}

export function applyTransferLimits(artifacts, limits = {}) {
  const maxFileBytes = limits.maxFileBytes ?? ARTIFACT_MAX_FILE_BYTES;
  const maxFiles = limits.maxFiles ?? ARTIFACT_MAX_FILES;
  const maxTotalBytes = limits.maxTotalBytes ?? ARTIFACT_MAX_TOTAL_BYTES;
  const sorted = [...artifacts].sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const out = [];
  let count = 0;
  let total = 0;
  for (const item of sorted) {
    let transferable = false;
    if (item.sizeBytes <= maxFileBytes && count < maxFiles && total + item.sizeBytes <= maxTotalBytes) {
      transferable = true;
      count += 1;
      total += item.sizeBytes;
    }
    out.push({ relPath: item.relPath, sizeBytes: item.sizeBytes, sha256: item.sha256, transferable });
  }
  return out;
}

function configError(message) {
  const error = new Error(message);
  error.code = 'WORKER_CONFIG_INVALID';
  error.exitCode = EXIT_USAGE_OR_CONFIG;
  return error;
}

function resolvedConfigPath(root, value) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\u0000')) return null;
  return path.resolve(root, value);
}

function isWithinPath(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

/**
 * 解析可选 config.snapshotIgnoredDirs（相对目录名，1..3 段，最多 32 项）：与内置 SNAPSHOT_IGNORED_DIRS
 * 相加而不是替换默认集。单项目录名在任意层按名称匹配；多段路径（如 context/repo）按相对路径后缀匹配。
 * 非法配置抛出 WORKER_CONFIG_INVALID（与其它 config 校验一致），绝不静默放行 `..`/盘符/绝对路径。
 */
function normalizeSnapshotIgnoredDirs(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw configError('config.snapshotIgnoredDirs 必须是字符串数组');
  if (raw.length > MAX_SNAPSHOT_IGNORED_DIR_ENTRIES) {
    throw configError(`config.snapshotIgnoredDirs 最多 ${MAX_SNAPSHOT_IGNORED_DIR_ENTRIES} 项`);
  }
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') throw configError('config.snapshotIgnoredDirs 每一项必须是字符串');
    const text = item.trim();
    if (text.length === 0 || text.length > 200) throw configError('config.snapshotIgnoredDirs 每项长度必须在 1..200 之间');
    if (/[\u0000-\u001f\u007f]/.test(text)) throw configError('config.snapshotIgnoredDirs 不能包含控制字符');
    if (/^[A-Za-z]:/.test(text) || text.startsWith('/') || text.startsWith('\\')) {
      throw configError('config.snapshotIgnoredDirs 只能是 workspace 内的相对目录名');
    }
    const segs = text.replace(/\\/g, '/').split('/');
    if (segs.length < 1 || segs.length > MAX_SNAPSHOT_IGNORED_DIR_SEGMENTS) {
      throw configError(`config.snapshotIgnoredDirs 每项最多 ${MAX_SNAPSHOT_IGNORED_DIR_SEGMENTS} 段`);
    }
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..') throw configError('config.snapshotIgnoredDirs 不能包含 . / .. 或空路径段');
      if (/[<>:"|?*\u0000-\u001f]/.test(seg) || seg.endsWith('.') || seg.endsWith(' ')) {
        throw configError('config.snapshotIgnoredDirs 包含非法目录名');
      }
    }
    const normalized = segs.join('/').toLowerCase();
    if (!seen.has(normalized)) { seen.add(normalized); out.push(normalized); }
  }
  return out;
}

/**
 * 读取并校验 <root>/station/config.json。只读 config 本身，绝不打开凭据文件。
 * 校验项：formatVersion===1、nodeId、workspaceDir 在 root 内且不与 station/dshHome 重叠、
 * dshHome 存在且为目录、nodeExe/dshEntry 存在且为普通文件、profile 安全、可选数值 clamp。
 */
export function loadConfig(rootInput) {
  if (typeof rootInput !== 'string' || rootInput.trim() === '') throw configError('root 必须是非空目录路径');
  const root = path.resolve(rootInput);
  const stationDir = path.join(root, 'station');
  const configPath = path.join(stationDir, 'config.json');
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    throw configError(`无法读取 station/config.json（${error && error.code ? error.code : 'READ_FAILED'}）`);
  }
  let c;
  try {
    c = JSON.parse(stripBom(raw));
  } catch {
    throw configError('station/config.json 不是合法 JSON');
  }
  if (!isPlainObject(c)) throw configError('station/config.json 顶层必须是对象');
  if (c.formatVersion !== WORKER_PROTOCOL) throw configError('config.formatVersion 必须为 1');
  if (typeof c.nodeId !== 'string' || !NODE_ID_RE.test(c.nodeId)) {
    throw configError('config.nodeId 缺失或格式不合法（仅允许字母数字下划线连字符，1..128 字符）');
  }

  // workspaceDir：默认 <root>/workspace；必须严格位于 root 内、不能等于 root/station 或与其互相包含。
  const wsCandidate = c.workspaceDir === undefined ? path.join(root, 'workspace') : c.workspaceDir;
  const workspaceDir = resolvedConfigPath(root, wsCandidate);
  if (!workspaceDir) throw configError('config.workspaceDir 必须是非空路径字符串');
  if (!isWithinPath(root, workspaceDir) || workspaceDir === root) throw configError('config.workspaceDir 必须是 workDir 内的子目录');
  if (isWithinPath(stationDir, workspaceDir) || isWithinPath(workspaceDir, stationDir)) {
    throw configError('config.workspaceDir 不能与 station 目录重叠');
  }
  try {
    const lst = fs.lstatSync(workspaceDir);
    if (lst.isSymbolicLink()) throw configError('config.workspaceDir 不能是符号链接/重解析点');
    if (!lst.isDirectory()) throw configError('config.workspaceDir 已存在但不是目录');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      if (error.code === 'WORKER_CONFIG_INVALID') throw error;
      throw configError(`config.workspaceDir 无法访问（${error && error.code ? error.code : 'STAT_FAILED'}）`);
    }
  }

  // dshHome：默认 <root>/home；必须存在目录，不能落在 workspace 内或包含 workspace。
  const dshHomeCandidate = c.dshHome === undefined ? path.join(root, 'home') : c.dshHome;
  const dshHome = resolvedConfigPath(root, dshHomeCandidate);
  if (!dshHome) throw configError('config.dshHome 必须是非空路径字符串');
  try {
    if (!fs.statSync(dshHome).isDirectory()) throw configError('config.dshHome 不是目录');
  } catch (error) {
    if (error && error.code === 'WORKER_CONFIG_INVALID') throw error;
    throw configError(`config.dshHome 不存在或无法访问（${error && error.code ? error.code : 'STAT_FAILED'}）`);
  }
  if (isWithinPath(workspaceDir, dshHome) || isWithinPath(dshHome, workspaceDir)) {
    throw configError('config.dshHome 不能与 workspaceDir 重叠');
  }

  const nodeExe = resolvedConfigPath(root, c.nodeExe);
  if (!nodeExe) throw configError('config.nodeExe 必须是非空路径字符串');
  try {
    if (!fs.statSync(nodeExe).isFile()) throw configError('config.nodeExe 不是文件');
  } catch (error) {
    if (error && error.code === 'WORKER_CONFIG_INVALID') throw error;
    throw configError(`config.nodeExe 不存在（${error && error.code ? error.code : 'STAT_FAILED'}）`);
  }
  const dshEntry = resolvedConfigPath(root, c.dshEntry);
  if (!dshEntry) throw configError('config.dshEntry 必须是非空路径字符串');
  try {
    if (!fs.statSync(dshEntry).isFile()) throw configError('config.dshEntry 不是文件');
  } catch (error) {
    if (error && error.code === 'WORKER_CONFIG_INVALID') throw error;
    throw configError(`config.dshEntry 不存在（${error && error.code ? error.code : 'STAT_FAILED'}）`);
  }

  let profile = c.profile === undefined || c.profile === null || c.profile === '' ? DEFAULT_PROFILE : c.profile;
  if (typeof profile !== 'string' || !PROFILE_RE.test(profile)) throw configError('config.profile 不合法');

  // 可选产物阈值：仅允许比契约默认值更紧（≤ 默认），用于测试/运维收紧，不允许放大默认上限。
  const artifactMaxFileBytes = clampNumber(c.artifactMaxFileBytes, 1, ARTIFACT_MAX_FILE_BYTES, ARTIFACT_MAX_FILE_BYTES);
  const artifactMaxFiles = clampNumber(c.artifactMaxFiles, 1, ARTIFACT_MAX_FILES, ARTIFACT_MAX_FILES);
  const artifactMaxTotalBytes = clampNumber(c.artifactMaxTotalBytes, 1, ARTIFACT_MAX_TOTAL_BYTES, ARTIFACT_MAX_TOTAL_BYTES);
  const extraSnapshotIgnoredDirs = normalizeSnapshotIgnoredDirs(c.snapshotIgnoredDirs);
  const snapshotIgnoredDirs = [...new Set([...SNAPSHOT_IGNORED_DIRS.map((d) => d.toLowerCase()), ...extraSnapshotIgnoredDirs])];

  let artifactsDir = path.join(root, 'artifacts');
  if (c.artifactsDir !== undefined) {
    const parsed = resolvedConfigPath(root, c.artifactsDir);
    if (!parsed) throw configError('config.artifactsDir 必须是非空路径字符串');
    artifactsDir = parsed;
  }

  return {
    formatVersion: WORKER_PROTOCOL,
    nodeId: c.nodeId,
    root,
    workDir: root,
    stationDir,
    configPath,
    inboxDir: path.join(stationDir, 'inbox'),
    outboxDir: path.join(stationDir, 'outbox'),
    ackedDir: path.join(stationDir, 'outbox', 'acked'),
    stateDir: path.join(stationDir, 'state'),
    logsDir: path.join(stationDir, 'logs'),
    lockPath: path.join(stationDir, 'worker.lock'),
    stopRequestPath: path.join(stationDir, 'stop.request'),
    workspaceDir,
    artifactsDir,
    dshHome,
    nodeExe,
    dshEntry,
    profile,
    taskTimeoutMs: resolveTaskTimeoutMs(undefined, c.taskTimeoutMs),
    heartbeatIntervalMs: clampNumber(c.heartbeatIntervalMs, MIN_HEARTBEAT_INTERVAL_MS, MAX_HEARTBEAT_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS),
    pollIntervalMs: clampNumber(c.pollIntervalMs, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS),
    artifactMaxFileBytes,
    artifactMaxFiles,
    artifactMaxTotalBytes,
    /** 生效的忽略目录清单（内置 7 项 + 可选 snapshotIgnoredDirs，去重小写）。 */
    snapshotIgnoredDirs,
  };
}

// ---------------------------------------------------------------------------
// 单实例锁、pid 存活、--stop 请求
// ---------------------------------------------------------------------------

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function tryCreateLockFile(lockPath, text) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error && error.code === 'EEXIST') return false;
    throw error;
  }
  try {
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch { /* ignore */ }
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
  return true;
}

/** 解析 Windows 进程 CommandLine（CommandLineToArgvW 风格：引号、反斜杠转义）；仅用于只读身份核验。 */
export function parseWindowsCommandLine(commandLine) {
  const text = String(commandLine || '');
  const args = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[ \t\r\n]/.test(text[i])) i += 1;
    if (i >= text.length) break;
    let arg = '';
    let inQuotes = false;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        let slashes = 0;
        while (i < text.length && text[i] === '\\') { slashes += 1; i += 1; }
        if (i < text.length && text[i] === '"') {
          arg += '\\'.repeat(Math.floor(slashes / 2));
          if (slashes % 2 === 1) {
            arg += '"';
            i += 1;
          } else {
            inQuotes = !inQuotes;
            i += 1;
          }
        } else {
          arg += '\\'.repeat(slashes);
        }
        continue;
      }
      if (ch === '"') {
        if (inQuotes && i + 1 < text.length && text[i + 1] === '"') {
          arg += '"';
          i += 2;
        } else {
          inQuotes = !inQuotes;
          i += 1;
        }
        continue;
      }
      if (!inQuotes && /[ \t\r\n]/.test(ch)) break;
      arg += ch;
      i += 1;
    }
    args.push(arg);
  }
  return args;
}

/** 路径比较规范化：Windows 下斜杠→反斜杠、大小写不敏感、去尾分隔符。 */
function normalizePathForCompare(value) {
  let s = String(value == null ? '' : value);
  if (process.platform === 'win32') {
    s = s.replace(/\//g, '\\');
    try { s = path.win32.resolve(s); } catch { /* keep original */ }
    s = s.replace(/\\+$/, '');
    if (/^[a-z]:$/i.test(s)) s += '\\';
    return s.toLowerCase();
  }
  try { s = path.resolve(s); } catch { /* keep original */ }
  s = s.replace(/\/+$/, '');
  return s.length > 0 ? s : '/';
}

/**
 * 判断一条进程 argv 是否属于「本 root 的 worker.mjs」：
 *   - 脚本 token 必须规范化（并尝试 realpath 解析别名）匹配当前 worker 自身路径或
 *     <root>/station/bin/worker.mjs；
 *   - 带 --root 时必须与 cfg.root 规范化（或 realpath）相等（相对路径无法证明 → unknown）；
 *   - 不带 --root 时按「持有人脚本 token 自身的位置」上推默认 root（不是拿我们的 selfPath 去比，
 *     否则同一 root 的 worker 经其它路径拼写启动会被误判），必须等于 cfg.root；相对脚本路径
 *     无法在对方 cwd 下解析 → unknown（旧代码返回 other-or-unrelated 会抢占活跃锁）。
 * 返回 'same-root-worker' | 'other-or-unrelated' | 'unknown'（worker 形态但无法证明，保守处理）。
 */
export function classifyWorkerCommandTokens(tokens, cfg, selfPath) {
  if (!Array.isArray(tokens) || tokens.length === 0) return 'unknown';
  const isAbsolute = (value) => (process.platform === 'win32' ? path.win32.isAbsolute(value) : path.isAbsolute(value));
  const expectedPaths = [selfPath, path.join(cfg.stationDir, 'bin', 'worker.mjs')];
  const expectedKeys = new Set();
  for (const expected of expectedPaths) {
    expectedKeys.add(normalizePathForCompare(expected));
    const realKey = realpathCompareKey(expected);
    if (realKey) expectedKeys.add(realKey);
  }
  let scriptIndex = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (typeof token !== 'string' || token.trim() === '') continue;
    const raw = token.trim();
    if (expectedKeys.has(normalizePathForCompare(raw))) { scriptIndex = i; break; }
    // 同一文件的另一种拼写（symlink/junction/8.3/点段别名）：解析真实路径后再比。
    if (isAbsolute(raw)) {
      const realKey = realpathCompareKey(raw);
      if (realKey && expectedKeys.has(realKey)) { scriptIndex = i; break; }
    }
  }
  if (scriptIndex === -1) {
    // 形似 worker.mjs 但无法证明是本 root 的脚本：保守 unknown，绝不接管锁。
    // 完全无关的进程（如验证脚本自己的 node.exe）不属于 worker 形态 → other-or-unrelated。
    const looksLikeWorker = tokens.some((token) => typeof token === 'string' && /(^|[\\/])worker\.mjs$/i.test(token.trim()));
    return looksLikeWorker ? 'unknown' : 'other-or-unrelated';
  }

  let rootSeen = false;
  let rootValue = null;
  let rootMissingValue = false;
  for (let i = scriptIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--root') {
      rootSeen = true;
      const next = i + 1 < tokens.length ? tokens[i + 1] : null;
      if (typeof next !== 'string' || next.trim() === '') { rootMissingValue = true; rootValue = null; break; }
      rootValue = next;
      rootMissingValue = false;
      i += 1;
    } else if (token.startsWith('--root=')) {
      rootSeen = true;
      const value = token.slice('--root='.length);
      if (value.trim() === '') { rootMissingValue = true; rootValue = null; break; }
      rootValue = value;
      rootMissingValue = false;
    }
  }
  const scriptToken = tokens[scriptIndex].trim();
  if (!rootSeen) {
    if (!isAbsolute(scriptToken)) return 'unknown';
    const rootCandidates = [path.resolve(scriptToken, '../../..')];
    try { rootCandidates.push(path.resolve(fs.realpathSync.native(scriptToken), '../../..')); } catch { /* ignore */ }
    const rootKey = normalizePathForCompare(cfg.root);
    const rootRealKey = realpathCompareKey(cfg.root);
    for (const candidate of rootCandidates) {
      const key = normalizePathForCompare(candidate);
      if (key === rootKey || (rootRealKey !== null && key === rootRealKey)) return 'same-root-worker';
    }
    return 'other-or-unrelated';
  }
  if (rootMissingValue || typeof rootValue !== 'string' || rootValue.trim() === '') return 'unknown';
  const candidate = rootValue.trim();
  if (!isAbsolute(candidate)) return 'unknown';
  if (normalizePathForCompare(candidate) === normalizePathForCompare(cfg.root)) return 'same-root-worker';
  const candidateRealKey = realpathCompareKey(candidate);
  const rootRealKey = realpathCompareKey(cfg.root);
  if (candidateRealKey !== null && rootRealKey !== null && candidateRealKey === rootRealKey) return 'same-root-worker';
  return 'other-or-unrelated';
}

/** 路径规范化后的真实路径键（解析 symlink/junction/8.3 别名）；失败返回 null。 */
function realpathCompareKey(value) {
  try { return normalizePathForCompare(fs.realpathSync.native(String(value))); } catch { return null; }
}

/** 解析 WMI CIM_DATETIME（YYYYMMDDHHMMSS.ffffff±UUU，UUU 为 UTC 偏移分钟）为 epoch ms。 */
export function parseWmiCimDate(raw) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\.(\d{1,6}))?([+-])(\d{3})$/.exec(String(raw || '').trim());
  if (!m) return null;
  const millis = m[7] ? Number(`${m[7]}000`.slice(0, 3)) : 0;
  const base = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), millis);
  const offsetMinutes = Number(m[9]) * (m[8] === '-' ? -1 : 1);
  return base - offsetMinutes * 60_000;
}

/**
 * WSH/JScript 轻量 WMI 查询（cscript.exe，无 PowerShell/CimCmdlets 冷启开销）。
 * argv[0] = pid；stdout 仅一行 `SF_PROC_JSON:{creation,commandLine}`（非 ASCII 用 \uXXXX 转义）。
 */
const WMI_PROCESS_QUERY_JS = String.raw`var pid = parseInt(WScript.Arguments.Item(0), 10);
if (!(pid > 0)) { WScript.Quit(2); }
var svc = GetObject("winmgmts:{impersonationLevel=impersonate}!\\\\.\\root\\cimv2");
var col = svc.ExecQuery("SELECT ProcessId, CommandLine, CreationDate FROM Win32_Process WHERE ProcessId=" + pid);
var e = new Enumerator(col);
function q(s) {
  var r = '"';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    var code = s.charCodeAt(i);
    if (ch === '\\') r += '\\\\';
    else if (ch === '"') r += '\\"';
    else if (code < 32 || code > 126) r += '\\u' + ('0000' + code.toString(16)).slice(-4);
    else r += ch;
  }
  return r + '"';
}
for (; !e.atEnd(); e.moveNext()) {
  var p = e.item();
  var c = p.CreationDate ? String(p.CreationDate) : "";
  var cmd = p.CommandLine ? String(p.CommandLine) : "";
  WScript.StdOut.Write("SF_PROC_JSON:" + '{"creation":' + q(c) + ',"commandLine":' + q(cmd) + '}');
  WScript.Quit(0);
}
WScript.Quit(3);
`;

function queryProcessIdentityViaWsh(pid) {
  let dir = null;
  try {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const preferred = path.join(systemRoot, 'System32', 'cscript.exe');
    const cscript = fs.existsSync(preferred) ? preferred : 'cscript.exe';
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sf-worker-proc-'));
    const scriptPath = path.join(dir, 'proc.js');
    fs.writeFileSync(scriptPath, WMI_PROCESS_QUERY_JS, 'utf8');
    const result = spawnSync(cscript, ['//nologo', '//E:JScript', '//T:10', scriptPath, String(pid)], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: WSH_PROCESS_QUERY_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
    });
    if (!result || result.error || result.status !== 0 || typeof result.stdout !== 'string') {
      return { ok: false, tokens: null, createdAtMs: null, source: 'wmi-wsh', error: result && result.error ? String(result.error.code || result.error.message || result.error) : `exit=${result ? result.status : 'null'}` };
    }
    const m = /SF_PROC_JSON:(\{.*\})/.exec(result.stdout.trim());
    if (!m) return { ok: false, tokens: null, createdAtMs: null, source: 'wmi-wsh', error: 'bad_wsh_output' };
    let parsed = null;
    try { parsed = JSON.parse(m[1]); } catch { parsed = null; }
    const commandLine = parsed && typeof parsed.commandLine === 'string' ? parsed.commandLine : '';
    if (!commandLine.trim()) return { ok: false, tokens: null, createdAtMs: null, source: 'wmi-wsh', error: 'empty_commandline' };
    return {
      ok: true,
      tokens: parseWindowsCommandLine(commandLine),
      createdAtMs: parsed && parsed.creation ? parseWmiCimDate(parsed.creation) : null,
      source: 'wmi-wsh',
      error: null,
    };
  } catch (error) {
    return { ok: false, tokens: null, createdAtMs: null, source: 'wmi-wsh', error: errBrief(error) };
  } finally {
    if (dir) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }); } catch { /* ignore */ }
    }
  }
}

function queryProcessIdentityViaPowershell(pid) {
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const preferred = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const psExe = fs.existsSync(preferred) ? preferred : 'powershell.exe';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    "$id = [int]$env:SF_WORKER_LOCK_PID",
    "$p = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $id)",
    "if ($null -eq $p -or [string]::IsNullOrEmpty([string]$p.CommandLine)) { exit 2 }",
    "$cd = ''; try { if ($p.CreationDate) { $cd = ([DateTime]$p.CreationDate).ToUniversalTime().ToString('o') } } catch { $cd = '' }",
    "$payload = $cd + [char]10 + [string]$p.CommandLine",
    "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($payload)))",
  ].join('; ');
  let result;
  try {
    result = spawnSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: LOCK_IDENTITY_QUERY_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      env: { ...process.env, SF_WORKER_LOCK_PID: String(pid) },
    });
  } catch {
    return { ok: false, tokens: null, createdAtMs: null, source: 'powershell', error: 'spawn_failed' };
  }
  if (!result || result.error || result.status !== 0 || typeof result.stdout !== 'string') {
    return { ok: false, tokens: null, createdAtMs: null, source: 'powershell', error: result && result.error ? String(result.error.code || result.error.message || result.error) : `exit=${result ? result.status : 'null'}` };
  }
  const b64 = result.stdout.trim();
  if (b64.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return { ok: false, tokens: null, createdAtMs: null, source: 'powershell', error: 'bad_output' };
  let payload;
  try { payload = Buffer.from(b64, 'base64').toString('utf8'); } catch { return { ok: false, tokens: null, createdAtMs: null, source: 'powershell', error: 'decode_failed' }; }
  const nl = payload.indexOf('\n');
  const createdRaw = nl >= 0 ? payload.slice(0, nl).trim() : '';
  const commandLine = nl >= 0 ? payload.slice(nl + 1) : payload;
  if (!commandLine.trim()) return { ok: false, tokens: null, createdAtMs: null, source: 'powershell', error: 'empty_commandline' };
  const createdParsed = createdRaw ? Date.parse(createdRaw) : NaN;
  return {
    ok: true,
    tokens: parseWindowsCommandLine(commandLine),
    createdAtMs: Number.isFinite(createdParsed) ? createdParsed : null,
    source: 'powershell',
    error: null,
  };
}

function queryProcessIdentityPosix(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const tokens = raw.split('\u0000').filter((token) => token.length > 0);
    if (tokens.length === 0) return { ok: false, tokens: null, createdAtMs: null, source: 'proc', error: 'empty_cmdline' };
    let createdAtMs = null;
    try {
      const statRaw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = statRaw.slice(statRaw.lastIndexOf(')') + 2).split(' ');
      const startTicks = Number(fields[19]); // /proc/pid/stat 第 22 字段 starttime（USER_HZ=100）
      const m = /^btime\s+(\d+)/m.exec(fs.readFileSync('/proc/stat', 'utf8'));
      if (Number.isFinite(startTicks) && m) createdAtMs = Number(m[1]) * 1000 + Math.round((startTicks / 100) * 1000);
    } catch { /* ignore */ }
    if (createdAtMs === null) {
      try { createdAtMs = fs.statSync(`/proc/${pid}`).mtimeMs; } catch { /* ignore */ }
    }
    return { ok: true, tokens, createdAtMs, source: 'proc', error: null };
  } catch {
    return { ok: false, tokens: null, createdAtMs: null, source: 'proc', error: 'proc_read_failed' };
  }
}

/** 成功结果短暂缓存（同 pid 连续查询免重复 WSH 冷启）；失败不缓存以便 PowerShell 回退。 */
const processIdentityCache = new Map();

/**
 * 只读查询 pid 的 argv + 进程创建时间。Windows：cscript(WMI) 优先，失败回退 PowerShell+CIM（30s 超时）；
 * POSIX：/proc/<pid>/cmdline + stat。任何失败返回 { ok:false } 由调用者保守处理。
 */
export function queryProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, tokens: null, createdAtMs: null, source: 'none', error: 'invalid_pid' };
  const cached = processIdentityCache.get(pid);
  if (cached && Date.now() - cached.at < PROCESS_IDENTITY_CACHE_TTL_MS) return cached.value;
  let value;
  if (process.platform === 'win32') {
    value = queryProcessIdentityViaWsh(pid);
    if (!value.ok) {
      const ps = queryProcessIdentityViaPowershell(pid);
      value = ps.ok ? ps : { ...ps, error: `${value.error || 'wsh_failed'};ps:${ps.error || 'failed'}` };
    }
  } else {
    value = queryProcessIdentityPosix(pid);
  }
  if (value.ok) processIdentityCache.set(pid, { at: Date.now(), value });
  return value;
}

/**
 * 只读查询 pid 的 argv（classifyLiveLockHolder 的兼容包装）。
 */
function queryProcessCommandLineTokens(pid) {
  const info = queryProcessIdentity(pid);
  return { ok: info.ok === true, tokens: info.tokens || null, error: info.error || null };
}

/** 三态身份核验：'same-root-worker' 拒绝；'other-or-unrelated' 视为 PID 复用陈旧锁接管；'unknown' 保守拒绝。 */
function classifyLiveLockHolder(cfg, pid, selfPath = path.resolve(fileURLToPath(import.meta.url))) {
  const query = queryProcessCommandLineTokens(pid);
  if (!query.ok) return 'unknown';
  return classifyWorkerCommandTokens(query.tokens, cfg, selfPath);
}

/**
 * 快速心跳判定：同 root 活跃 worker 每个 heartbeat 周期原子重写 station/state/worker.json。
 * pid 与锁一致且 heartbeatAt 在 120s 新鲜窗口内 → 直接认定同根 worker 活跃，避免冷启进程查询。
 * 心跳缺失/过期/pid 不符 → 交回命令行核验（PID 复用或崩溃遗留场景）。
 */
function hasFreshWorkerHeartbeat(cfg, pid) {
  try {
    const raw = fs.readFileSync(path.join(cfg.stateDir, 'worker.json'), 'utf8');
    const hb = JSON.parse(stripBom(raw));
    if (!isPlainObject(hb)) return false;
    if (hb.pid !== pid) return false;
    if (typeof hb.nodeId === 'string' && hb.nodeId !== cfg.nodeId) return false;
    const at = Date.parse(hb.heartbeatAt);
    if (!Number.isFinite(at)) return false;
    const age = Date.now() - at;
    return age <= LOCK_HEARTBEAT_FRESH_MS && age >= -LOCK_HEARTBEAT_FRESH_MS;
  } catch {
    return false;
  }
}

/**
 * 崩溃恢复孤儿 childPid 的身份裁决：
 *   'match'    = 创建时间与状态记录相差 ≤ 15s 且命令行含记录的 dshEntry 与 --profile <profile> → 可杀；
 *   'mismatch' = 时间或命令特征不符 → 极可能 PID 复用，绝不杀；
 *   'unknown'  = 查询失败/无创建时间/记录缺失 → 不杀。
 */
export function classifyRecordedChildIdentity(state, cfg, identity) {
  if (!identity || identity.ok !== true || !Array.isArray(identity.tokens) || identity.tokens.length === 0) return 'unknown';
  const recordedAt = Date.parse(state && typeof state.childStartedAt === 'string' ? state.childStartedAt : '');
  if (!Number.isFinite(recordedAt) || !Number.isFinite(identity.createdAtMs)) return 'unknown';
  if (Math.abs(identity.createdAtMs - recordedAt) > CHILD_START_TIME_TOLERANCE_MS) return 'mismatch';
  const expectedEntry = typeof state.childEntry === 'string' && state.childEntry ? state.childEntry : cfg && cfg.dshEntry;
  const expectedProfile = typeof state.childProfile === 'string' && state.childProfile ? state.childProfile : cfg && cfg.profile;
  if (!expectedEntry || !expectedProfile) return 'unknown';
  const entryKey = normalizePathForCompare(expectedEntry);
  const entryReal = realpathCompareKey(expectedEntry);
  const hasEntry = identity.tokens.some((token) => {
    if (typeof token !== 'string' || token.trim() === '') return false;
    const raw = token.trim();
    if (normalizePathForCompare(raw) === entryKey) return true;
    if (entryReal !== null) {
      const realKey = realpathCompareKey(raw);
      if (realKey !== null && realKey === entryReal) return true;
    }
    return false;
  });
  if (!hasEntry) return 'mismatch';
  let profileSeen = false;
  for (let i = 0; i < identity.tokens.length - 1; i += 1) {
    if (identity.tokens[i] === '--profile' && String(identity.tokens[i + 1]) === expectedProfile) { profileSeen = true; break; }
  }
  if (!profileSeen) return 'mismatch';
  return 'match';
}

/**
 * 单实例锁：wx 创建 worker.lock（pid + startedAt + nodeId + version）。
 * 已存在 → 读 pid：process.kill(pid,0) 存活时不能只凭存活判占用（O4 PID 复用），必须核对命令行
 * 确属「本 root 的 worker.mjs」才拒绝；无关存活进程（PID 复用）按陈旧锁接管；核验失败保守拒绝。
 * 不存活 / 空锁 / 坏 JSON（给瞬时写入窗口后）按 stale 清理重试。stale 清理用 rename 隔离 + 复核内容，
 * 避免把另一并发启动者刚写的新锁误删。
 */
export function acquireWorkerLock(cfg) {
  const startedAt = isoNow();
  const payload = { pid: process.pid, startedAt, nodeId: cfg.nodeId, version: WORKER_VERSION };
  const text = `${JSON.stringify(payload)}\n`;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (tryCreateLockFile(cfg.lockPath, text)) return { ...payload, lockPath: cfg.lockPath };
    let raw;
    try {
      raw = fs.readFileSync(cfg.lockPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    let existing = null;
    try { existing = JSON.parse(stripBom(raw)); } catch { existing = null; }
    const existingPid = existing && Number.isInteger(existing.pid) && existing.pid > 0 ? existing.pid : null;
    if (existingPid !== null && isPidAlive(existingPid)) {
      // O4：pid 存活不等于锁属于 worker。核对命令行：确认同根 worker 或无法核验 → 拒绝；
      // 只有已证明是无关进程（PID 复用）才把当前锁当陈旧锁接管（继续走隔离/重命名清理）。
      // 快速路径：活跃同根 worker 的 worker.json 心跳新鲜且 pid 一致 → 无需冷启进程查询。
      const holder = hasFreshWorkerHeartbeat(cfg, existingPid) ? 'same-root-worker' : classifyLiveLockHolder(cfg, existingPid);
      if (holder === 'same-root-worker') {
        const error = new Error(`已有同根 worker 在运行（pid=${existingPid}），拒绝重复启动`);
        error.code = 'WORKER_LOCK_BUSY';
        error.holderPid = existingPid;
        throw error;
      }
      if (holder === 'unknown') {
        const error = new Error(`worker.lock 指向存活进程 pid=${existingPid}，但无法确认其为本 root worker，保守拒绝启动`);
        error.code = 'WORKER_LOCK_BUSY';
        error.holderPid = existingPid;
        throw error;
      }
      // holder === 'other-or-unrelated'：存活进程与本 root worker 无关（PID 复用）→ 视为陈旧锁继续接管。
    }
    if (existingPid === null) {
      // 可能撞上另一进程刚 wx 创建但尚未写完的瞬间：只给短暂写入窗口；空/坏锁超过窗口按 stale 清理。
      let st = null;
      try { st = fs.statSync(cfg.lockPath); } catch { /* ignore */ }
      if (st && Date.now() - st.mtimeMs < LOCK_WRITE_SETTLE_MS) {
        sleepSync(30);
        continue;
      }
    }
    let rawAgain;
    try {
      rawAgain = fs.readFileSync(cfg.lockPath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    if (rawAgain !== raw) continue;
    const quarantine = `${cfg.lockPath}.stale-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      renameSyncWithRetry(cfg.lockPath, quarantine);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue;
      throw error;
    }
    let quarantinedRaw = null;
    try { quarantinedRaw = fs.readFileSync(quarantine, 'utf8'); } catch { /* ignore */ }
    if (quarantinedRaw !== raw) {
      // 隔离到的不是刚才判定的 stale 内容：说明并发者刚写入了新锁，尽量还原后报告占用。
      try {
        if (!fs.existsSync(cfg.lockPath)) fs.renameSync(quarantine, cfg.lockPath);
        else fs.unlinkSync(quarantine);
      } catch { /* ignore */ }
      const error = new Error('worker.lock 正在被其他进程更新，无法安全接管');
      error.code = 'WORKER_LOCK_BUSY';
      throw error;
    }
    try { fs.unlinkSync(quarantine); } catch { /* ignore */ }
  }
  const error = new Error('无法获取 worker.lock（并发竞争或锁文件异常）');
  error.code = 'WORKER_LOCK_BUSY';
  throw error;
}

export function releaseWorkerLock(cfg, lock) {
  if (!lock) return false;
  try {
    const raw = fs.readFileSync(cfg.lockPath, 'utf8');
    const current = JSON.parse(stripBom(raw));
    if (current && current.pid === lock.pid && current.startedAt === lock.startedAt && current.nodeId === cfg.nodeId) {
      fs.unlinkSync(cfg.lockPath);
      return true;
    }
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
  }
  return false;
}

/** --stop：只读 lock 找存活 pid，原子写 station/stop.request（targetPid 精确匹配本 worker）。 */
export async function stopRunningWorker(rootInput) {
  const root = path.resolve(rootInput);
  const stationDir = path.join(root, 'station');
  const lockPath = path.join(stationDir, 'worker.lock');
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      console.log('worker 未在运行（未发现 worker.lock）');
      return EXIT_OK;
    }
    throw error;
  }
  let lock = null;
  try { lock = JSON.parse(stripBom(raw)); } catch { lock = null; }
  const pid = lock && Number.isInteger(lock.pid) && lock.pid > 0 ? lock.pid : null;
  if (!pid || !isPidAlive(pid)) {
    console.log('worker 未在运行（锁已过期或无效）');
    return EXIT_OK;
  }
  writeFileAtomicSync(path.join(stationDir, 'stop.request'), `${JSON.stringify({ targetPid: pid, requestedAt: isoNow() })}\n`);
  console.log(`已向 worker pid=${pid} 发送停止请求`);
  return EXIT_OK;
}

// ---------------------------------------------------------------------------
// 杀进程树（Windows taskkill /T /F；POSIX 进程组 SIGTERM -> SIGKILL）
// ---------------------------------------------------------------------------

export async function killProcessTree(pid, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'invalid_pid' };
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const taskkill = path.join(systemRoot, 'System32', 'taskkill.exe');
    return await new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        resolve(result);
      };
      let killer;
      try {
        killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
      } catch (error) {
        // 兜底只杀根进程；日志保留错误供运维诊断。
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        log(`taskkill spawn failed: ${errBrief(error)}`);
        finish({ ok: false, error: errBrief(error), method: 'taskkill' });
        return;
      }
      const guard = setTimeout(() => {
        try { killer.kill('SIGKILL'); } catch { /* ignore */ }
        finish({ ok: false, error: 'taskkill_timeout', method: 'taskkill' });
      }, 15_000);
      killer.on('error', (error) => {
        clearTimeout(guard);
        try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        log(`taskkill error: ${errBrief(error)}`);
        finish({ ok: false, error: errBrief(error), method: 'taskkill' });
      });
      killer.on('close', (code) => {
        clearTimeout(guard);
        // taskkill 128 = 进程已不存在（可能已自然退出），视作可接受。
        finish({ ok: code === 0 || code === 128, exitCode: code, method: 'taskkill' });
      });
    });
  }
  // POSIX：spawn 时 detached=true 令子进程成为进程组组长，先组内 SIGTERM 再 SIGKILL。
  try { process.kill(-pid, 'SIGTERM'); } catch (error) {
    if (error && error.code !== 'ESRCH') { try { process.kill(pid, 'SIGTERM'); } catch { /* ignore */ } }
  }
  await delay(300);
  try { process.kill(-pid, 'SIGKILL'); } catch (error) {
    if (error && error.code !== 'ESRCH') { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
  return { ok: true, method: 'posix-process-group' };
}

async function waitForPidExit(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50);
  }
  return !isPidAlive(pid);
}

// ---------------------------------------------------------------------------
// Workspace 快照与产物收集
// ---------------------------------------------------------------------------

async function hashFileSha256(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  try {
    for await (const chunk of stream) hash.update(chunk);
  } finally {
    stream.destroy();
  }
  return hash.digest('hex');
}

/**
 * O3：启动时一次性计算本 worker 自身文件的 SHA-256（64 位小写 hex，按磁盘原始字节）。
 * 结果保存在 runtime 中并写入每次 worker.json 心跳；运行期间 host 覆盖磁盘资产后旧进程仍上报
 * 启动时的旧哈希，host 才能发现「运行中资产 != 新安装资产」并受控重启（心跳绝不可重新读盘哈希）。
 */
export function computeSelfAssetSha256(selfUrl = import.meta.url) {
  const selfPath = path.resolve(fileURLToPath(selfUrl));
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(selfPath));
  return hash.digest('hex');
}

/**
 * 把忽略目录清单编译成匹配器。单段项（含内置七个）按目录名在任意层匹配；多段项（如
 * `context/repo`）按 workspace 相对路径后缀匹配。列表保留用于摘要展示（小写、去重）。
 */
function buildIgnoredDirMatcher(ignoredDirs) {
  const source = Array.isArray(ignoredDirs) ? ignoredDirs : SNAPSHOT_IGNORED_DIRS;
  const names = new Set();
  const paths = [];
  const list = [];
  const seen = new Set();
  for (const raw of source) {
    if (typeof raw !== 'string') continue;
    const norm = raw.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
    if (!norm) continue;
    if (seen.has(norm)) continue;
    seen.add(norm);
    list.push(norm);
    if (norm.includes('/')) paths.push(norm);
    else names.add(norm);
  }
  return { names, paths, list };
}

function isIgnoredSnapshotDir(relLower, nameLower, matcher) {
  if (matcher.names.has(nameLower)) return true;
  for (const p of matcher.paths) {
    if (relLower === p || relLower.endsWith(`/${p}`)) return true;
  }
  return false;
}

/**
 * 快照与预检共用的第一遍枚举：只读目录 dirent（目录再 lstat 确认非 reparse），不逐文件
 * lstat、不读内容、不哈希。遇到第 maxFiles+1 个普通文件立即停止（capped=true）。
 */
function collectWorkspaceCandidates(workspaceDir, { maxFiles = MAX_SNAPSHOT_FILES, ignoredDirs = SNAPSHOT_IGNORED_DIRS, tolerateReadErrors = false } = {}) {
  const matcher = buildIgnoredDirMatcher(ignoredDirs);
  const candidates = [];
  const stack = [{ dir: workspaceDir, rel: '', depth: 0 }];
  let capped = false;
  while (stack.length > 0 && !capped) {
    const cur = stack.pop();
    let dirents;
    try {
      dirents = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch (error) {
      if (error && error.code === 'ENOENT' && cur.rel !== '') continue;
      if (tolerateReadErrors && cur.rel !== '') continue;
      throw error;
    }
    for (const dirent of dirents) {
      const name = dirent.name;
      if (!name || name === '.' || name === '..') continue;
      if (dirent.isSymbolicLink()) continue; // 不跟随 symlink / junction / reparse point
      const rel = cur.rel ? `${cur.rel}/${name}` : name;
      const absPath = path.join(cur.dir, name);
      if (dirent.isDirectory()) {
        if (isIgnoredSnapshotDir(rel.toLowerCase(), name.toLowerCase(), matcher)) continue; // 跳过整棵
        if (cur.depth + 1 > MAX_WORKSPACE_DEPTH) continue;
        // 目录数通常很少：lstat 一次确认不是 reparse/symlink 再入栈。
        try {
          const dlst = fs.lstatSync(absPath);
          if (dlst.isSymbolicLink() || !dlst.isDirectory()) continue;
        } catch (error) {
          if (error && (error.code === 'ENOENT' || tolerateReadErrors)) continue;
          throw error;
        }
        stack.push({ dir: absPath, rel, depth: cur.depth + 1 });
        continue;
      }
      if (!dirent.isFile()) continue; // FIFO/socket/设备等非普通文件不采集
      if (!isSafeRelPath(rel)) continue;
      candidates.push({ relPath: rel, absPath });
      if (candidates.length > maxFiles) { capped = true; break; }
    }
  }
  return { candidates, capped, matcher };
}

/**
 * 只读 dirent 的工作区摘要（Probe/心跳输出用）：与 snapshotWorkspace 同一忽略集 / 深度 /
 * 链接 / 安全路径规则，不哈希任何内容。count 最多为 limit+1（超限时 truncated=true 表示下界）。
 */
export function inspectWorkspace(workspaceDir, { maxFiles = MAX_SNAPSHOT_FILES, ignoredDirs = SNAPSHOT_IGNORED_DIRS } = {}) {
  const { candidates, capped, matcher } = collectWorkspaceCandidates(workspaceDir, {
    maxFiles,
    ignoredDirs,
    tolerateReadErrors: false,
  });
  return {
    count: candidates.length,
    limit: maxFiles,
    overLimit: capped,
    truncated: capped,
    ignoredDirs: [...matcher.list],
    checkedAt: isoNow(),
  };
}

/**
 * 遍历 workspace 内普通文件并逐个 sha256。不跟随 symlink/junction（lstat isSymbolicLink），
 * 跳过任意层位于忽略目录集（内置 SNAPSHOT_IGNORED_DIRS + 可选 config.snapshotIgnoredDirs）的
 * 目录整棵；最多 maxFiles 个普通文件（超出抛 WORKSPACE_SNAPSHOT_LIMIT）。
 * tolerateReadErrors=true 时单个目录/文件读取/哈希失败跳过不抛。
 * 返回 Map<relPath, {sizeBytes, mtimeMs, sha256}>。relPath 统一用 `/`。
 */
export async function snapshotWorkspace(workspaceDir, { maxFiles = MAX_SNAPSHOT_FILES, tolerateReadErrors = false, ignoredDirs = SNAPSHOT_IGNORED_DIRS } = {}) {
  // 第一遍只用 dirent（不逐文件 lstat）：先判上限，超限时无需为数千个文件做任何 stat/hash。
  const { candidates, capped } = collectWorkspaceCandidates(workspaceDir, { maxFiles, ignoredDirs, tolerateReadErrors });
  if (capped) {
    const error = new Error(`工作区普通文件数超过快照上限 ${maxFiles}`);
    error.code = 'WORKSPACE_SNAPSHOT_LIMIT';
    throw error;
  }
  // 第二遍：对（≤maxFiles 个）候选逐个 lstat 取 size/mtime，并复核非 symlink 的普通文件。
  const found = [];
  for (const candidate of candidates) {
    let lst;
    try {
      lst = fs.lstatSync(candidate.absPath);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || tolerateReadErrors)) continue;
      throw error;
    }
    if (lst.isSymbolicLink() || !lst.isFile()) continue;
    found.push({ relPath: candidate.relPath, absPath: candidate.absPath, sizeBytes: lst.size, mtimeMs: lst.mtimeMs });
  }
  found.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const files = new Map();
  for (const entry of found) {
    let sha256;
    try {
      sha256 = await hashFileSha256(entry.absPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // 快照过程中消失：忽略（执行后再出现按新增处理）
      if (tolerateReadErrors) continue; // 单文件哈希/读取错误不拖垮整次采集（执行后采集为容忍模式）
      throw error;
    }
    files.set(entry.relPath, { sizeBytes: entry.sizeBytes, mtimeMs: entry.mtimeMs, sha256 });
  }
  return files;
}

/** 对比前后快照：新增 / sha256 变化 / size 或 mtime 变化 → 列出；删除的文件忽略。 */
export async function collectChangedArtifacts(cfg, before) {
  const after = await snapshotWorkspace(cfg.workspaceDir, {
    maxFiles: MAX_SNAPSHOT_FILES,
    tolerateReadErrors: true,
    ignoredDirs: cfg.snapshotIgnoredDirs ?? SNAPSHOT_IGNORED_DIRS,
  });
  const changed = [];
  for (const [relPath, a] of after) {
    const b = before.get(relPath);
    if (!b || b.sha256 !== a.sha256 || b.sizeBytes !== a.sizeBytes || b.mtimeMs !== a.mtimeMs) {
      changed.push({ relPath, sizeBytes: a.sizeBytes, sha256: a.sha256 });
    }
  }
  return applyTransferLimits(changed, {
    maxFileBytes: cfg.artifactMaxFileBytes,
    maxFiles: cfg.artifactMaxFiles,
    maxTotalBytes: cfg.artifactMaxTotalBytes,
  });
}

/** 产物采集不可用时的可选 outbox 说明（供 relay 在回复末尾如实标注；绝不改写 replyText/status）。 */
function artifactWarningFor(error) {
  if (error && error.code === 'WORKSPACE_SNAPSHOT_LIMIT') return '产物清单未生成：工作区文件数量超过上限';
  return '产物清单未生成：工作区快照失败';
}

// ---------------------------------------------------------------------------
// Outbox / state 构造与 DSH 结果判定
// ---------------------------------------------------------------------------

function buildOutbox(cfg, task, v) {
  const outbox = {
    protocol: WORKER_PROTOCOL,
    taskId: task.taskId,
    nodeId: cfg.nodeId,
    botId: typeof task.botId === 'string' ? task.botId : '',
    botName: typeof task.botName === 'string' ? task.botName : '',
    status: v.status,
    replyText: v.status === 'completed' ? v.replyText : '',
    artifacts: Array.isArray(v.artifacts) ? v.artifacts : [],
    startedAt: v.startedAt,
    finishedAt: v.finishedAt,
    workerVersion: WORKER_VERSION,
  };
  if (typeof v.sessionId === 'string' && v.sessionId.length > 0) outbox.sessionId = v.sessionId;
  if (typeof v.artifactsWarning === 'string' && v.artifactsWarning.trim().length > 0) {
    outbox.artifactsWarning = oneline(v.artifactsWarning, 200);
  }
  if (v.status === 'failed') {
    const e = isPlainObject(v.error) ? v.error : {};
    outbox.error = {
      code: typeof e.code === 'string' && e.code ? e.code : 'WORKER_INTERNAL_ERROR',
      message: typeof e.message === 'string' && e.message ? e.message : '任务执行失败',
    };
  }
  return outbox;
}

function writeOutboxAtomic(cfg, taskId, outbox) {
  const outPath = path.join(cfg.outboxDir, `${taskId}.json`);
  if (fs.existsSync(outPath)) {
    const error = new Error('outbox 已存在，拒绝覆盖（防重复终态）');
    error.code = 'OUTBOX_EXISTS';
    throw error;
  }
  writeFileAtomicSync(outPath, `${JSON.stringify(outbox, null, 2)}\n`);
}

function writeTaskStateFile(cfg, taskId, state) {
  writeFileAtomicSync(path.join(cfg.stateDir, `${taskId}.json`), `${JSON.stringify(state, null, 2)}\n`);
}

function unlinkWithRetrySync(filePath, attempts = 5) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (error) {
      if (error && error.code === 'ENOENT') return false;
      lastError = error;
      if (i < attempts - 1) sleepSync(15 * (i + 1));
    }
  }
  throw lastError;
}

/**
 * Y-02：终态 outbox 已原子落盘且 state 已写终态后，删除 state/<taskId>.claimed（原始任务含 prompt 全文）。
 * 只在终态持久化成功后调用；清理失败只记日志，绝不回滚终态，下次启动恢复/清理可重试。
 */
function cleanupClaimedPromptFile(cfg, taskId, log) {
  if (!isSafeTaskId(taskId)) return false;
  const claimedPath = path.join(cfg.stateDir, `${taskId}.claimed`);
  try {
    const removed = unlinkWithRetrySync(claimedPath);
    if (removed) {
      const message = 'claimed 原件已清理：终态后不保留 prompt 全文';
      if (typeof log === 'function') log(message); else appendTaskLog(cfg, taskId, message);
    }
    return removed;
  } catch (error) {
    const message = `claimed 清理失败: ${errBrief(error)}`;
    if (typeof log === 'function') log(message); else appendTaskLog(cfg, taskId, message);
    return false;
  }
}

function extractUpstreamDetail(run) {
  const f = run.finalEvent;
  const reason = f && isPlainObject(f.reason) ? f.reason : null;
  const upstream = reason && isPlainObject(reason.error) ? reason.error : null;
  if (upstream) {
    const code = typeof upstream.code === 'string' ? upstream.code : '';
    const message = typeof upstream.message === 'string' ? upstream.message : '';
    if (code || message) return [code, message].filter(Boolean).join(': ');
  }
  if (typeof run.errorMessage === 'string' && run.errorMessage) return run.errorMessage;
  return '';
}

/**
 * 判定一次 DSH 运行的成败。优先级：内部错误 > spawn 失败 > 超时 > 停止 > 协议错误 >
 * 非零退出 > 无 final > 非 completed > session 不一致 > text 非字符串 > 空白答复。
 * 超时/停止先于 exitCode（SIGTERM 可能让 launcher exit 0，绝不能当成功）。
 */
function evaluateDshRun(run, cfg, state) {
  const sessionId = typeof run.sessionId === 'string' && run.sessionId.length > 0 ? run.sessionId : undefined;
  const fail = (code, message) => ({
    ok: false,
    replyText: '',
    sessionId,
    error: { code, message: shortenErrorMessage(message, cfg, MAX_ERROR_MESSAGE_CHARS) || 'DSH 执行失败' },
  });
  if (run.internalError) return fail('WORKER_INTERNAL_ERROR', 'DSH 调用内部错误');
  if (run.spawnError) {
    const code = run.spawnError && run.spawnError.code ? String(run.spawnError.code) : 'SPAWN_ERROR';
    return fail('DSH_SPAWN_FAILED', `无法启动 DSH 进程（${code}）`);
  }
  if (state.timedOut === true) return fail('TASK_TIMEOUT', '任务执行超时，已终止 DSH 进程树');
  if (state.cancelled === true) return fail('WORKER_STOPPING', '远端 worker 正在停止，任务被中断，请重新发起');
  if ((run.protocolErrors || 0) > 0) {
    return fail('DSH_PROTOCOL', `DSH 输出协议错误：${run.firstProtocolError || '无法解析 stdout'}`);
  }
  const upstreamDetail = extractUpstreamDetail(run);
  const upstreamSuffix = upstreamDetail ? `：${upstreamDetail}` : '';
  if (run.exitCode !== 0) {
    const exitPart = `exit=${run.exitCode === null || run.exitCode === undefined ? 'null' : run.exitCode}`;
    const signalPart = run.signal ? `, signal=${run.signal}` : '';
    return fail('DSH_EXIT_NONZERO', `DSH 进程异常退出（${exitPart}${signalPart}）${upstreamSuffix}`);
  }
  if (!run.finalEvent || !isPlainObject(run.finalEvent)) {
    return fail('DSH_NO_FINAL', `DSH 未输出 final 事件${upstreamSuffix}`);
  }
  const finalEvent = run.finalEvent;
  const reason = isPlainObject(finalEvent.reason) ? finalEvent.reason : null;
  const kind = reason ? reason.kind : undefined;
  if (kind !== 'completed') {
    const kindText = typeof kind === 'string' ? kind : 'null';
    return fail('DSH_NONCOMPLETED', `DSH 未正常完成（reason.kind=${kindText}）${upstreamSuffix}`);
  }
  if (typeof run.sessionId !== 'string' || run.sessionId.length === 0
    || typeof finalEvent.sessionId !== 'string' || finalEvent.sessionId !== run.sessionId) {
    return fail('DSH_PROTOCOL', 'DSH final.sessionId 缺失或与首个 session 事件不一致');
  }
  if (typeof finalEvent.text !== 'string') return fail('DSH_PROTOCOL', 'DSH final.text 不是字符串');
  if (finalEvent.text.trim().length === 0) return fail('DSH_EMPTY_REPLY', 'DSH 最终答复为空');
  return { ok: true, replyText: finalEvent.text, sessionId: run.sessionId };
}

function pickRunDiagnostics(run) {
  return {
    exitCode: run && (typeof run.exitCode === 'number' || run.exitCode === null) ? run.exitCode : null,
    signal: run && typeof run.signal === 'string' ? run.signal : null,
    protocolErrors: run && Number.isFinite(run.protocolErrors) ? run.protocolErrors : 0,
    stdoutBytes: run && Number.isFinite(run.stdoutBytes) ? run.stdoutBytes : 0,
    stderrBytes: run && Number.isFinite(run.stderrBytes) ? run.stderrBytes : 0,
    stdoutWritten: run && Number.isFinite(run.stdoutWritten) ? run.stdoutWritten : 0,
    stderrWritten: run && Number.isFinite(run.stderrWritten) ? run.stderrWritten : 0,
    stdoutTruncated: run && run.stdoutTruncated === true,
    stderrTruncated: run && run.stderrTruncated === true,
  };
}

// ---------------------------------------------------------------------------
// 调起 DSH headless、stdout 流式 NDJSON 解析、墙钟超时/停止
// ---------------------------------------------------------------------------

/**
 * 运行一次 DSH。stdin 只传 prompt；stdout 逐块按 UTF-8 行缓冲解析（单行上限防失控），
 * 原始 stdout/stderr 另存 state/<taskId>/（各最多 256 KiB）；只有 final.text 留在内存最终交回。
 * 不把 prompt 拼进 argv、环境变量或日志。
 */
async function runDshForTask({ cfg, task, runtime, state, timeoutMs, log }) {
  const diagDir = path.join(cfg.stateDir, task.taskId);
  fs.mkdirSync(diagDir, { recursive: true });
  const stdoutPath = path.join(diagDir, 'stdout.ndjson');
  const stderrPath = path.join(diagDir, 'stderr.log');

  let stdoutFd = null;
  let stderrFd = null;
  let timeoutTimer = null;
  let graceTimer = null;
  let child = null;
  let execution = null;
  let closeResolved = false;
  let stdoutFinalized = false;
  let skippingLongLine = false;
  let lineBuf = '';
  let lineNo = 0;
  let resolveClose;
  const closePromise = new Promise((resolve) => { resolveClose = resolve; });

  const acc = {
    exitCode: null,
    signal: null,
    spawnError: null,
    sessionId: undefined,
    sawSession: false,
    finalEvent: null,
    finalCount: 0,
    textEvents: 0,
    thinkingEvents: 0,
    toolEvents: 0,
    statusEvents: 0,
    otherEvents: 0,
    protocolErrors: 0,
    firstProtocolError: '',
    errorEventsCount: 0,
    errorMessage: '',
    stdoutBytes: 0,
    stderrBytes: 0,
    stdoutWritten: 0,
    stderrWritten: 0,
    stdoutTruncated: false,
    stderrTruncated: false,
    killError: null,
    closeGraceExpired: false,
    childProcessError: null,
  };

  const logSafe = (message) => {
    try { log(message); } catch { /* ignore */ }
  };

  const finishCloseOnce = (code, signal) => {
    if (closeResolved) return;
    closeResolved = true;
    acc.exitCode = typeof code === 'number' ? code : null;
    acc.signal = typeof signal === 'string' ? signal : null;
    resolveClose();
  };

  function recordProtocol(detail) {
    acc.protocolErrors += 1;
    if (!acc.firstProtocolError) acc.firstProtocolError = oneline(detail, 200);
  }

  function appendRawLog(fd, which, text) {
    if (fd === null) return;
    const writtenKey = which === 'stdout' ? 'stdoutWritten' : 'stderrWritten';
    const truncatedKey = which === 'stdout' ? 'stdoutTruncated' : 'stderrTruncated';
    if (acc[writtenKey] >= MAX_RAW_STREAM_LOG_BYTES) {
      acc[truncatedKey] = true;
      return;
    }
    const buf = Buffer.from(text, 'utf8');
    const remaining = MAX_RAW_STREAM_LOG_BYTES - acc[writtenKey];
    const part = buf.length > remaining ? buf.subarray(0, remaining) : buf;
    try {
      fs.writeSync(fd, part);
    } catch (error) {
      acc.childProcessError = acc.childProcessError || `raw-log-write: ${errBrief(error)}`;
    }
    acc[writtenKey] += part.length;
    if (buf.length > remaining) acc[truncatedKey] = true;
  }

  function handleEvent(ev) {
    const type = ev.type;
    if (type === 'session') {
      if (!acc.sawSession) {
        acc.sawSession = true;
        if (typeof ev.sessionId === 'string' && ev.sessionId.length > 0) acc.sessionId = ev.sessionId;
        else recordProtocol('session 事件缺少 sessionId');
      } else if (typeof ev.sessionId === 'string' && ev.sessionId !== acc.sessionId) {
        recordProtocol('出现不一致的 session 事件 sessionId');
      }
      return;
    }
    if (type === 'final') {
      acc.finalCount += 1;
      acc.finalEvent = ev; // 只认最后一个 final
      return;
    }
    if (type === 'text') { acc.textEvents += 1; return; }
    if (type === 'thinking') { acc.thinkingEvents += 1; return; }
    if (type === 'tool_call' || type === 'tool_result') { acc.toolEvents += 1; return; }
    if (type === 'status') { acc.statusEvents += 1; return; }
    if (type === 'error') {
      acc.errorEventsCount += 1;
      if (typeof ev.message === 'string') acc.errorMessage = ev.message.slice(0, 2000);
      else if (isPlainObject(ev.error) && typeof ev.error.message === 'string') acc.errorMessage = ev.error.message.slice(0, 2000);
      return;
    }
    acc.otherEvents += 1;
  }

  function processStdoutLine(line, n) {
    if (typeof line !== 'string' || line.trim() === '') return; // 空行跳过
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      recordProtocol(`stdout 第 ${n} 行不是合法 JSON`);
      return;
    }
    if (!isPlainObject(ev)) {
      recordProtocol(`stdout 第 ${n} 行不是 JSON 对象`);
      return;
    }
    handleEvent(ev);
  }

  function flushStdout() {
    if (stdoutFinalized) return;
    stdoutFinalized = true;
    if (!skippingLongLine && lineBuf.length > 0) processStdoutLine(lineBuf, ++lineNo);
    lineBuf = '';
    skippingLongLine = false;
  }

  function feedStdout(s) {
    let chunk = s;
    if (skippingLongLine) {
      // 丢弃超长行的剩余部分直到换行；避免为失控输出无限攒内存。
      const nl = chunk.indexOf('\n');
      if (nl === -1) return;
      skippingLongLine = false;
      chunk = chunk.slice(nl + 1);
    }
    lineBuf += chunk;
    for (;;) {
      const idx = lineBuf.indexOf('\n');
      if (idx === -1) break;
      let line = lineBuf.slice(0, idx);
      lineBuf = lineBuf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lineNo += 1;
      processStdoutLine(line, lineNo);
    }
    if (lineBuf.length > MAX_STDOUT_LINE_CHARS) {
      recordProtocol(`stdout 单行超过 ${MAX_STDOUT_LINE_CHARS} 字符上限`);
      skippingLongLine = true;
      lineBuf = '';
    }
  }

  function abortExecution(reason) {
    if (!execution || execution.abortReason) return;
    execution.abortReason = reason;
    const at = isoNow();
    execution.abortAt = at;
    if (reason === 'timeout') {
      state.timedOut = true;
      state.timedOutAt = at;
      logSafe(`wall-clock timeout timeoutMs=${timeoutMs}; killing process tree pid=${child && child.pid}`);
    } else {
      state.cancelled = true;
      state.cancelledAt = at;
      logSafe(`stop requested; killing process tree pid=${child && child.pid}`);
    }
    state.heartbeatAt = at;
    // 先写状态标记（timedOut/cancelled），再杀树：不依赖子进程退出行为/exitCode。
    try { writeTaskStateFile(cfg, task.taskId, state); } catch (error) { logSafe(`abort state write failed: ${errBrief(error)}`); }
    const pid = child && child.pid;
    if (pid) {
      execution.killPromise = killProcessTree(pid, { log: logSafe }).then((result) => {
        if (result && result.ok === false) {
          acc.killError = result.error ? String(result.error) : 'kill_failed';
          logSafe(`kill tree warning: ${acc.killError}`);
        }
        if (closeResolved || execution.finished) return;
        graceTimer = setTimeout(() => {
          if (closeResolved || execution.finished) return;
          acc.closeGraceExpired = true;
          logSafe('child close did not arrive after kill; finalizing as failed');
          finishCloseOnce(null, null);
        }, KILL_CLOSE_GRACE_MS);
      }, (error) => {
        acc.killError = errBrief(error);
        logSafe(`kill tree promise failed: ${acc.killError}`);
      });
    }
  }

  try {
    stdoutFd = fs.openSync(stdoutPath, 'w');
    stderrFd = fs.openSync(stderrPath, 'w');

    // launcher 旗标必须位于 app 旗标之前；prompt 走 stdin。不要添加 --cwd/--prompt/--timeout。
    const args = [cfg.dshEntry, '--profile', cfg.profile, '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never'];
    const env = buildChildEnv(process.env, cfg);
    try {
      child = spawn(cfg.nodeExe, args, {
        cwd: cfg.workspaceDir,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      acc.spawnError = error;
      return acc;
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      const s = typeof chunk === 'string' ? chunk : String(chunk);
      acc.stdoutBytes += Buffer.byteLength(s, 'utf8');
      appendRawLog(stdoutFd, 'stdout', s);
      feedStdout(s);
    });
    child.stdout.on('end', flushStdout);
    child.stdout.on('error', () => { /* 子进程退出导致管道错误：由 close/exit 判定 */ });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const s = typeof chunk === 'string' ? chunk : String(chunk);
      acc.stderrBytes += Buffer.byteLength(s, 'utf8');
      appendRawLog(stderrFd, 'stderr', s); // 仅诊断，不参与答案
    });
    child.stderr.on('error', () => {});

    child.on('error', (error) => {
      if (!child.pid) {
        if (!acc.spawnError) acc.spawnError = error;
        finishCloseOnce(null, null); // spawn 失败时保证等待不会悬挂
      } else {
        acc.childProcessError = errBrief(error);
      }
    });
    child.on('close', (code, signal) => { finishCloseOnce(code ?? null, signal ?? null); });

    if (child.pid) {
      state.childPid = child.pid;
      // PID 复用防护：记录子进程创建时刻与命令特征，崩溃恢复强杀前由 classifyRecordedChildIdentity 核验。
      state.childStartedAt = isoNow();
      state.childEntry = cfg.dshEntry;
      state.childProfile = cfg.profile;
      state.heartbeatAt = isoNow();
      try { writeTaskStateFile(cfg, task.taskId, state); } catch (error) { logSafe(`running state write failed: ${errBrief(error)}`); }
    } else {
      logSafe('spawn did not return a pid');
    }

    execution = {
      abortReason: null,
      abortAt: null,
      killPromise: null,
      finished: false,
      abort: (reason) => abortExecution(reason),
    };
    runtime.active = execution;

    timeoutTimer = setTimeout(() => {
      try { abortExecution('timeout'); } catch (error) { logSafe(`timeout handler error: ${errBrief(error)}`); }
    }, Math.max(1, Math.trunc(timeoutMs)));

    // prompt 只走 stdin（UTF-8），不进入 argv/env/日志。子进程提前退出时 EPIPE 忽略，由结果判定。
    child.stdin.on('error', () => {});
    try {
      child.stdin.end(task.prompt, 'utf8');
    } catch (error) {
      acc.childProcessError = errBrief(error);
    }

    // 补一次检查：信号/停止请求可能落在 spawn 与 active 注册之间。
    if (runtime.stopRequested) abortExecution('stop');

    await closePromise;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    flushStdout();
    if (execution.killPromise) {
      try { await execution.killPromise; } catch { /* 已记录 */ }
    }
    return acc;
  } finally {
    if (execution) execution.finished = true;
    if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    if (runtime.active === execution) runtime.active = null;
    try { if (stdoutFd !== null) fs.closeSync(stdoutFd); } catch { /* ignore */ }
    try { if (stderrFd !== null) fs.closeSync(stderrFd); } catch { /* ignore */ }
    if (child && !closeResolved) {
      // 内部异常提前离开：不能留下仍在写 workspace 的子进程。
      try { if (child.pid) await killProcessTree(child.pid, { log: logSafe }); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// 任务终态（outbox -> state）与单任务执行
// ---------------------------------------------------------------------------

async function finalizeTask(cfg, task, state, runtime, verdict, log) {
  const finishedAt = isoNow();
  const ok = verdict.ok === true;
  const startedAt = typeof state.startedAt === 'string' && state.startedAt
    ? state.startedAt
    : (typeof state.acceptedAt === 'string' && state.acceptedAt ? state.acceptedAt : finishedAt);
  let error;
  if (!ok) {
    const raw = isPlainObject(verdict.error) ? verdict.error : {};
    error = {
      code: typeof raw.code === 'string' && raw.code ? raw.code : 'WORKER_INTERNAL_ERROR',
      message: shortenErrorMessage(
        typeof raw.message === 'string' && raw.message ? raw.message : '任务执行失败',
        cfg,
        MAX_ERROR_MESSAGE_CHARS,
      ) || '任务执行失败',
    };
  }
  const artifacts = Array.isArray(verdict.artifacts) ? verdict.artifacts : [];
  const artifactsWarning = typeof verdict.artifactsWarning === 'string' && verdict.artifactsWarning.trim().length > 0
    ? verdict.artifactsWarning
    : undefined;
  const outbox = buildOutbox(cfg, task, {
    status: ok ? 'completed' : 'failed',
    replyText: ok ? String(verdict.replyText) : '',
    artifacts,
    startedAt,
    finishedAt,
    sessionId: typeof verdict.sessionId === 'string' && verdict.sessionId.length > 0 ? verdict.sessionId : undefined,
    artifactsWarning,
    error,
  });

  // 先落唯一公开终态 outbox（原子 rename）；state 仅作本地面板/恢复用。
  writeOutboxAtomic(cfg, task.taskId, outbox);

  state.status = outbox.status;
  state.finishedAt = finishedAt;
  state.heartbeatAt = finishedAt;
  if (outbox.sessionId) state.sessionId = outbox.sessionId;
  if (outbox.error) state.error = outbox.error; else delete state.error;
  if (verdict.timedOut === true) state.timedOut = true;
  if (verdict.cancelled === true) state.cancelled = true;
  state.artifactsCount = outbox.artifacts.length;
  state.transferableArtifacts = outbox.artifacts.filter((item) => item.transferable === true).length;
  if (outbox.artifactsWarning) state.artifactsWarning = outbox.artifactsWarning; else delete state.artifactsWarning;
  if (ok) state.replyChars = outbox.replyText.length;
  const t0 = Date.parse(startedAt);
  const t1 = Date.parse(finishedAt);
  state.durationMs = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, t1 - t0) : 0;
  let statePersisted = false;
  try {
    writeTaskStateFile(cfg, task.taskId, state);
    statePersisted = true;
  } catch (error2) {
    log(`state write failed after outbox: ${errBrief(error2)}`);
  }
  if (statePersisted) cleanupClaimedPromptFile(cfg, task.taskId, log);
  log(`finished status=${outbox.status}${outbox.error ? ` code=${outbox.error.code}` : ''} artifacts=${artifacts.length}${artifactsWarning ? ' artifactsWarning=yes' : ''} durationMs=${state.durationMs}`);
  return outbox;
}

async function executeClaimedTask(cfg, task, runtime) {
  const taskId = task.taskId;
  const log = (message) => appendTaskLog(cfg, taskId, message);
  const acceptedAt = isoNow();
  const state = {
    protocol: WORKER_PROTOCOL,
    taskId,
    nodeId: cfg.nodeId,
    botId: task.botId,
    botName: task.botName,
    status: 'accepted',
    pid: process.pid,
    childPid: null,
    attempts: 1,
    acceptedAt,
    heartbeatAt: acceptedAt,
    startedAt: null,
  };
  let outbox = null;
  let before = null;
  let artifactsWarning = '';

  runtime.currentTaskId = taskId;
  runtime.activeState = state;
  try {
    writeTaskStateFile(cfg, taskId, state);
    try { writeWorkerState(runtime); } catch { /* heartbeat 文件尽力而为 */ }
    log(`accepted promptChars=${task.prompt.length} botId=${task.botId ? 'set' : 'empty'}`);
  } catch (error) {
    // 连 accepted state 都写不出来：交给外层；但仍尽力不重复执行。
    log(`accepted state write failed: ${errBrief(error)}`);
  }

  try {
    // 1) 执行前快照：只用于产物 diff；失败/超限绝不能使任务不执行（O1）。
    //    失败时记 artifactsWarning，照常启动 DSH；之后不再尝试采集（artifacts:[]）。
    try {
      before = await snapshotWorkspace(cfg.workspaceDir, {
        maxFiles: MAX_SNAPSHOT_FILES,
        ignoredDirs: cfg.snapshotIgnoredDirs ?? SNAPSHOT_IGNORED_DIRS,
      });
      log(`snapshot before files=${before.size}`);
    } catch (error) {
      before = null;
      artifactsWarning = artifactWarningFor(error);
      log(`snapshot before skipped (execution continues): ${errBrief(error)} warning=${artifactsWarning}`);
    }

    if (runtime.stopRequested) {
      outbox = await finalizeTask(cfg, task, state, runtime, {
        ok: false,
        error: { code: 'WORKER_STOPPING', message: '远端 worker 正在停止，任务未执行' },
        artifacts: [],
        artifactsWarning: artifactsWarning || undefined,
        cancelled: true,
      }, log);
      return outbox;
    }

    // 2) running + 墙钟超时（优先 task.timeoutMs 合理覆盖，否则 config.taskTimeoutMs）。
    const timeoutMs = resolveTaskTimeoutMs(task.timeoutMs, cfg.taskTimeoutMs);
    state.timeoutMs = timeoutMs;
    state.status = 'running';
    state.startedAt = isoNow();
    state.heartbeatAt = state.startedAt;
    try { writeTaskStateFile(cfg, taskId, state); } catch (error) { log(`running state write failed: ${errBrief(error)}`); }
    log(`running timeoutMs=${timeoutMs}`);

    let run;
    try {
      run = await runDshForTask({ cfg, task, runtime, state, timeoutMs, log });
    } catch (error) {
      log(`runner internal error: ${errBrief(error)}`);
      run = { internalError: error, exitCode: null, signal: null, protocolErrors: 0 };
    }
    Object.assign(state, pickRunDiagnostics(run));
    const verdict = evaluateDshRun(run, cfg, state);

    // 3) 执行后产物采集：仅当执行前快照可用。失败/超限绝不清空/改写 replyText 与 status（O1）；
    //    只降级为 artifacts:[] + 可选 artifactsWarning，供 relay 在回复末尾如实标注。
    let artifacts = [];
    if (before) {
      try {
        artifacts = await collectChangedArtifacts(cfg, before);
        log(`artifacts collected changed=${artifacts.length} transferable=${artifacts.filter((a) => a.transferable === true).length}`);
      } catch (error) {
        log(`artifact collection skipped (verdict preserved): ${errBrief(error)}`);
        artifacts = [];
        artifactsWarning = artifactWarningFor(error);
      }
    } else {
      log('artifact collection skipped: no pre-snapshot baseline');
    }

    outbox = await finalizeTask(cfg, task, state, runtime, {
      ok: verdict.ok === true,
      replyText: verdict.replyText,
      sessionId: verdict.sessionId,
      error: verdict.error,
      artifacts,
      artifactsWarning: artifactsWarning || undefined,
      timedOut: state.timedOut === true,
      cancelled: state.cancelled === true,
    }, log);
    return outbox;
  } catch (error) {
    log(`internal error: ${errBrief(error)}`);
    if (!outbox) {
      try {
        outbox = await finalizeTask(cfg, task, state, runtime, {
          ok: false,
          error: { code: 'WORKER_INTERNAL_ERROR', message: 'worker 内部错误，任务未完成' },
          artifacts: [],
          artifactsWarning: artifactsWarning || undefined,
          timedOut: state.timedOut === true,
          cancelled: state.cancelled === true,
        }, log);
      } catch (error2) {
        log(`internal-error finalize failed: ${errBrief(error2)}`);
      }
    }
    return outbox;
  } finally {
    runtime.active = null;
    runtime.activeState = null;
    runtime.currentTaskId = null;
    // 任务终态后强制重算一次工作区摘要（只读 dirent，到上限即停），随后写入 worker.json。
    refreshWorkspaceSummary(runtime, { force: true });
    try { writeWorkerState(runtime); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Inbox 认领 / 去重 / 隔离 / 任务校验
// ---------------------------------------------------------------------------

/** 是否已有该 taskId 的终态记录（state json 或 outbox json）。 */
function hasOutcomeRecord(cfg, taskId) {
  return fs.existsSync(path.join(cfg.stateDir, `${taskId}.json`))
    || fs.existsSync(path.join(cfg.outboxDir, `${taskId}.json`));
}

/** 是否已有该 taskId 的任何处理痕迹（含认领后的 .claimed）：用于认领前的重复投递隔离。 */
function hasHandledRecord(cfg, taskId) {
  return hasOutcomeRecord(cfg, taskId)
    || fs.existsSync(path.join(cfg.stateDir, `${taskId}.claimed`));
}

function uniqueArchivePath(dir, baseName) {
  let candidate = path.join(dir, baseName);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 1; i < 10000; i += 1) {
    candidate = path.join(dir, `${baseName}.${i}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${baseName}.${Date.now()}`);
}

function sanitizeStem(stem) {
  const cleaned = String(stem || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  return cleaned || 'invalid';
}

/** 重复投递归档与已执行任务同内容：只写脱敏标记，不让同一 prompt 以 .duplicate 形式长期留存。 */
function redactDuplicateArchive(targetPath, stem, reason) {
  try {
    writeFileAtomicSync(targetPath, `${JSON.stringify({
      taskId: stem,
      archiveKind: 'duplicate',
      archivedAt: isoNow(),
      promptRedacted: true,
      reason: oneline(reason, 200),
    }, null, 2)}\n`);
  } catch { /* 脱敏失败不阻塞；归档仍被隔离在 state 内 */ }
}

function archiveInboxProblem(cfg, fullPath, stem, kind, reason) {
  const safeStem = isSafeTaskId(stem) ? stem : sanitizeStem(stem);
  const target = uniqueArchivePath(cfg.stateDir, `${safeStem}.${kind}`);
  try {
    renameSyncWithRetry(fullPath, target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    appendWorkerLog(cfg, `inbox ${kind} archive failed file=${sanitizeStem(stem)} error=${errBrief(error)}`);
    return;
  }
  if (kind === 'duplicate') redactDuplicateArchive(target, safeStem, reason);
  appendWorkerLog(cfg, `inbox ${kind} file=${sanitizeStem(stem)} reason=${oneline(reason, 220)}`);
  if (isSafeTaskId(stem)) appendTaskLog(cfg, stem, `inbox ${kind}: ${oneline(reason, 220)}`);
}

function archiveClaimedProblem(cfg, stem, kind, reason) {
  const source = path.join(cfg.stateDir, `${stem}.claimed`);
  const target = uniqueArchivePath(cfg.stateDir, `${stem}.${kind}`);
  try {
    renameSyncWithRetry(source, target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    appendWorkerLog(cfg, `claimed ${kind} archive failed taskId=${stem} error=${errBrief(error)}`);
    return;
  }
  if (kind === 'duplicate') redactDuplicateArchive(target, stem, reason);
  appendWorkerLog(cfg, `claimed ${kind} taskId=${stem} reason=${oneline(reason, 220)}`);
  appendTaskLog(cfg, stem, `claimed ${kind}: ${oneline(reason, 220)}`);
}

/**
 * 扫描 inbox/*.json 并按 createdAt（解析失败则 mtime）升序、文件名次序排序。
 * 读取文件只为拿 createdAt；真正的字段校验在原子认领之后对 claimed 副本进行。
 */
function listInboxCandidates(cfg) {
  let dirents;
  try {
    dirents = fs.readdirSync(cfg.inboxDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const list = [];
  for (const dirent of dirents) {
    const name = dirent.name;
    if (!name.toLowerCase().endsWith('.json')) continue;
    if (!dirent.isFile()) continue;
    const fullPath = path.join(cfg.inboxDir, name);
    let st;
    try { st = fs.lstatSync(fullPath); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (st.isSymbolicLink() || !st.isFile()) continue;
    let createdAtMs = Number.NaN;
    if (st.size <= MAX_TASK_FILE_BYTES) {
      try {
        const obj = JSON.parse(stripBom(fs.readFileSync(fullPath, 'utf8')));
        if (isPlainObject(obj) && typeof obj.createdAt === 'string') createdAtMs = Date.parse(obj.createdAt);
      } catch { /* 坏 JSON 留给认领后隔离 */ }
    }
    list.push({ name, stem: name.slice(0, -5), fullPath, createdAtMs, mtimeMs: st.mtimeMs });
  }
  list.sort((a, b) => {
    const ak = Number.isFinite(a.createdAtMs) ? a.createdAtMs : a.mtimeMs;
    const bk = Number.isFinite(b.createdAtMs) ? b.createdAtMs : b.mtimeMs;
    if (ak !== bk) return ak - bk;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return list;
}

function validateTaskObject(obj, cfg, stem) {
  if (!isPlainObject(obj)) return { ok: false, reason: '任务文件不是 JSON 对象' };
  if (obj.protocol !== WORKER_PROTOCOL) return { ok: false, reason: 'protocol 必须为 1' };
  if (typeof obj.taskId !== 'string' || !isSafeTaskId(obj.taskId)) return { ok: false, reason: 'taskId 缺失或格式不合法' };
  if (obj.taskId !== stem) return { ok: false, reason: 'taskId 与文件名不一致' };
  if (obj.nodeId !== cfg.nodeId) return { ok: false, reason: 'nodeId 与本机 config.nodeId 不匹配' };
  if (typeof obj.prompt !== 'string' || obj.prompt.trim().length === 0) return { ok: false, reason: 'prompt 必须是非空字符串' };

  // 可选字段宽松读取：仅接受 string，未知字段忽略；不把可选字段写进日志。
  const optString = (value) => (typeof value === 'string' ? value : '');
  return {
    ok: true,
    task: {
      protocol: WORKER_PROTOCOL,
      taskId: obj.taskId,
      nodeId: cfg.nodeId,
      botId: optString(obj.botId),
      botName: optString(obj.botName),
      projectId: optString(obj.projectId),
      roomId: optString(obj.roomId),
      roomMessageId: optString(obj.roomMessageId),
      threadId: optString(obj.threadId),
      createdAt: optString(obj.createdAt),
      prompt: obj.prompt,
      timeoutMs: typeof obj.timeoutMs === 'number' ? obj.timeoutMs : undefined,
    },
  };
}

/**
 * 处理本轮排序最靠前的一个可执行任务；坏文件/错节点/重复投递会被隔离后继续看下一个。
 * 返回 'ran'（执行了一个任务）或 'none'（队列空/仅剩被隔离项/收到停止）。
 */
async function processNextInboxItem(cfg, runtime) {
  const candidates = listInboxCandidates(cfg);
  for (const candidate of candidates) {
    if (runtime.stopRequested) return 'none';
    const { fullPath, stem, name } = candidate;
    if (!isSafeTaskId(stem)) {
      archiveInboxProblem(cfg, fullPath, stem, 'rejected', '文件名不是合法 taskId');
      continue;
    }
    if (hasHandledRecord(cfg, stem)) {
      archiveInboxProblem(cfg, fullPath, stem, 'duplicate', '同 taskId 已有 state/outbox/claimed，拒绝重复执行');
      continue;
    }
    const claimedPath = path.join(cfg.stateDir, `${stem}.claimed`);
    try {
      renameSyncWithRetry(fullPath, claimedPath); // 同盘原子认领：只有一个消费者能 rename 成功
    } catch (error) {
      if (error && error.code === 'ENOENT') continue; // 被 relay/其他人移走
      appendWorkerLog(cfg, `claim rename failed taskId=${stem} error=${errBrief(error)}`);
      continue;
    }

    let parsed;
    try {
      parsed = readJsonFileStrict(claimedPath, MAX_TASK_FILE_BYTES);
    } catch (error) {
      archiveClaimedProblem(cfg, stem, 'rejected', `任务文件无法解析（${error && error.code ? error.code : 'PARSE_ERROR'}）`);
      continue;
    }
    const checked = validateTaskObject(parsed, cfg, stem);
    if (!checked.ok) {
      archiveClaimedProblem(cfg, stem, 'rejected', checked.reason);
      continue;
    }
    // 认领后复核终态记录（防御异常竞态）：state/outbox 已存在绝不执行第二次。
    // 注意此时 .claimed 正是本次认领的文件，不能用 hasHandledRecord（它会包含 .claimed）。
    if (hasOutcomeRecord(cfg, stem)) {
      archiveClaimedProblem(cfg, stem, 'duplicate', '认领后发现已有 state/outbox 记录，拒绝重复执行');
      continue;
    }
    appendTaskLog(cfg, stem, `claimed from inbox/${sanitizeStem(name)}`);
    await executeClaimedTask(cfg, checked.task, runtime);
    return 'ran';
  }
  return 'none';
}

// ---------------------------------------------------------------------------
// 启动恢复：遗留 accepted/running/.claimed → 只写一次 WORKER_INTERRUPTED failed，绝不重跑
// ---------------------------------------------------------------------------

function readClaimedMeta(cfg, stem) {
  const claimedPath = path.join(cfg.stateDir, `${stem}.claimed`);
  try {
    const obj = readJsonFileStrict(claimedPath, MAX_TASK_FILE_BYTES);
    return isPlainObject(obj) ? obj : null;
  } catch {
    return null;
  }
}

async function recoverOneTask(cfg, stem, stateExists, claimedExists, runtime, queryIdentity = queryProcessIdentity) {
  const statePath = path.join(cfg.stateDir, `${stem}.json`);
  const outboxPath = path.join(cfg.outboxDir, `${stem}.json`);
  const claimedMeta = claimedExists ? readClaimedMeta(cfg, stem) : null;

  let state = null;
  if (stateExists) {
    const parsed = readJsonIfExists(statePath, MAX_TASK_FILE_BYTES);
    if (!parsed.ok) {
      appendWorkerLog(cfg, `recovery skipped unreadable state taskId=${stem}`);
      return 0;
    }
    if (!isPlainObject(parsed.value)) {
      appendWorkerLog(cfg, `recovery skipped non-object state taskId=${stem}`);
      return 0;
    }
    state = parsed.value;
    if (state.status !== 'accepted' && state.status !== 'running') {
      // 已有终态：兼容旧版本遗留的 .claimed（含 prompt 全文），启动时补清且不改终态。
      if (claimedExists) {
        cleanupClaimedPromptFile(cfg, stem, (message) => appendTaskLog(cfg, stem, `recovery: ${oneline(message, 240)}`));
      }
      return 0;
    }
  } else if (claimedExists) {
    // 认领后尚未写 accepted 就崩溃：按 accepted 遗留恢复。
    const now = isoNow();
    state = {
      protocol: WORKER_PROTOCOL,
      taskId: stem,
      nodeId: cfg.nodeId,
      botId: '',
      botName: '',
      status: 'accepted',
      pid: null,
      childPid: null,
      attempts: 1,
      acceptedAt: now,
      heartbeatAt: now,
      startedAt: null,
    };
  } else {
    return 0;
  }

  const recoverLog = (message) => appendTaskLog(cfg, stem, `recovery: ${oneline(message, 240)}`);
  const now = isoNow();
  const botId = typeof state.botId === 'string' && state.botId
    ? state.botId
    : (claimedMeta && typeof claimedMeta.botId === 'string' ? claimedMeta.botId : '');
  const botName = typeof state.botName === 'string' && state.botName
    ? state.botName
    : (claimedMeta && typeof claimedMeta.botName === 'string' ? claimedMeta.botName : '');

  // 1) 若 outbox 已存在（崩溃发生在 outbox 之后、state 之前）：绝不覆盖 outbox，只把 state 对齐终态。
  const existingOutbox = readJsonIfExists(outboxPath, MAX_TASK_FILE_BYTES);
  if (existingOutbox.exists) {
    let reconciled = false;
    const ob = existingOutbox.ok ? existingOutbox.value : null;
    if (isPlainObject(ob) && (ob.status === 'completed' || ob.status === 'failed')) {
      state.status = ob.status;
      state.finishedAt = typeof ob.finishedAt === 'string' ? ob.finishedAt : now;
      state.heartbeatAt = now;
      state.interruptedAt = now;
      if (typeof ob.sessionId === 'string' && ob.sessionId) state.sessionId = ob.sessionId;
      if (ob.status === 'failed') {
        state.error = isPlainObject(ob.error) && typeof ob.error.code === 'string'
          ? { code: ob.error.code, message: typeof ob.error.message === 'string' ? ob.error.message : INTERRUPTED_MESSAGE }
          : { code: 'WORKER_INTERRUPTED', message: INTERRUPTED_MESSAGE };
      } else {
        delete state.error;
      }
      reconciled = true;
    } else {
      // 已有 outbox 但无法解析：不覆盖（可能仍可被人工/relay 诊断），state 明确标 failed。
      state.status = 'failed';
      state.error = { code: 'WORKER_INTERRUPTED', message: INTERRUPTED_MESSAGE };
      state.finishedAt = now;
      state.heartbeatAt = now;
      state.interruptedAt = now;
    }
    let statePersisted = false;
    try {
      writeTaskStateFile(cfg, stem, state);
      statePersisted = true;
    } catch (error) { appendWorkerLog(cfg, `recovery state write failed taskId=${stem}: ${errBrief(error)}`); }
    if (statePersisted) cleanupClaimedPromptFile(cfg, stem, recoverLog);
    appendWorkerLog(cfg, `recovery reconciled existing outbox taskId=${stem} reconciled=${reconciled}`);
    recoverLog(reconciled ? `existing outbox reconciled status=${ob.status}; not overwritten` : 'existing outbox unreadable; left untouched');
    return 1;
  }

  // 2) 无 outbox：若状态为 running 且记录了仍存活的 childPid（旧 worker 崩溃留下孤儿子进程），
  //    先核验进程创建时间与命令特征（防 PID 复用误杀宿主机无关进程树），只有 'match' 才杀树。
  if (state.status === 'running' && Number.isInteger(state.childPid) && state.childPid > 0 && state.childPid !== process.pid && isPidAlive(state.childPid)) {
    const hasRecordedIdentity = typeof state.childStartedAt === 'string' && state.childStartedAt.length > 0
      && typeof state.childEntry === 'string' && state.childEntry.length > 0
      && typeof state.childProfile === 'string' && state.childProfile.length > 0;
    if (!hasRecordedIdentity) {
      recoverLog(`orphan childPid=${state.childPid} alive but identity fields missing (legacy state); refusing to kill`);
    } else {
      let identity;
      try { identity = queryIdentity(state.childPid); } catch (error) { identity = { ok: false, error: errBrief(error) }; }
      const verdict = classifyRecordedChildIdentity(state, cfg, identity);
      if (verdict === 'match') {
        recoverLog(`orphan childPid=${state.childPid} identity verified (creation time + dsh command); killing tree`);
        try {
          await killProcessTree(state.childPid, { log: (message) => recoverLog(message) });
          await waitForPidExit(state.childPid, 2000);
        } catch (error) {
          recoverLog(`orphan kill failed: ${errBrief(error)}`);
        }
      } else if (verdict === 'mismatch') {
        recoverLog(`orphan childPid=${state.childPid} identity mismatch (creation time/command line); refusing to kill (possible PID reuse)`);
      } else {
        const reason = identity && identity.error ? String(identity.error).slice(0, 80) : 'no process identity';
        recoverLog(`orphan childPid=${state.childPid} identity unverifiable (${reason}); refusing to kill`);
      }
    }
  }

  // 3) 写一次 failed outbox（WORKER_INTERRUPTED），绝不重跑同一 taskId。
  const startedAt = typeof state.startedAt === 'string' && state.startedAt
    ? state.startedAt
    : (typeof state.acceptedAt === 'string' && state.acceptedAt ? state.acceptedAt : now);
  const outbox = buildOutbox(cfg, { taskId: stem, botId, botName }, {
    status: 'failed',
    replyText: '',
    artifacts: [],
    startedAt,
    finishedAt: now,
    sessionId: typeof state.sessionId === 'string' ? state.sessionId : undefined,
    error: { code: 'WORKER_INTERRUPTED', message: INTERRUPTED_MESSAGE },
  });
  try {
    writeOutboxAtomic(cfg, stem, outbox);
  } catch (error) {
    if (error && error.code === 'OUTBOX_EXISTS') {
      // 竞态：另一个流程刚写了 outbox。保留它，不覆盖；只把 state 标 failed。
      appendWorkerLog(cfg, `recovery outbox race taskId=${stem}; kept existing outbox`);
    } else {
      throw error;
    }
  }
  state.status = 'failed';
  state.error = { code: 'WORKER_INTERRUPTED', message: INTERRUPTED_MESSAGE };
  state.finishedAt = now;
  state.heartbeatAt = now;
  state.interruptedAt = now;
  if (typeof outbox.sessionId === 'string' && outbox.sessionId) state.sessionId = outbox.sessionId;
  let statePersisted = false;
  try {
    writeTaskStateFile(cfg, stem, state);
    statePersisted = true;
  } catch (error) { appendWorkerLog(cfg, `recovery state write failed taskId=${stem}: ${errBrief(error)}`); }
  if (statePersisted) cleanupClaimedPromptFile(cfg, stem, recoverLog);
  appendWorkerLog(cfg, `recovery interrupted taskId=${stem} -> failed WORKER_INTERRUPTED`);
  recoverLog('interrupted -> failed WORKER_INTERRUPTED (not re-executed)');
  return 1;
}

/**
 * 启动恢复：只在取得单实例锁之后调用（此时任何既有 accepted/running/.claimed 必属上一 worker）。
 * 遍历 state/*.json（排除 worker.json）与 state/*.claimed；逐任务捕获错误，一个坏记录不拖垮其余。
 */
export async function recoverInterrupted(cfg, runtime, options = {}) {
  const queryIdentity = options && typeof options.queryIdentity === 'function' ? options.queryIdentity : queryProcessIdentity;
  let entries;
  try {
    entries = fs.readdirSync(cfg.stateDir, { withFileTypes: true });
  } catch (error) {
    if (error && error.code === 'ENOENT') return 0;
    throw error;
  }
  const fileNames = new Set();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    fileNames.add(entry.name);
  }
  const stateStems = new Set();
  const claimedStems = new Set();
  for (const name of fileNames) {
    if (name.endsWith('.claimed')) {
      const stem = name.slice(0, -'.claimed'.length);
      if (isSafeTaskId(stem)) claimedStems.add(stem);
      continue;
    }
    if (name.endsWith('.json') && name !== 'worker.json') {
      const stem = name.slice(0, -'.json'.length);
      if (isSafeTaskId(stem)) stateStems.add(stem);
    }
  }
  const stems = [...new Set([...stateStems, ...claimedStems])].sort();
  let recovered = 0;
  for (const stem of stems) {
    try {
      recovered += await recoverOneTask(cfg, stem, stateStems.has(stem), claimedStems.has(stem), runtime, queryIdentity);
    } catch (error) {
      appendWorkerLog(cfg, `recovery error taskId=${stem}: ${errBrief(error)}`);
    }
  }
  if (recovered > 0) appendWorkerLog(cfg, `startup recovery finalized ${recovered} interrupted task(s)`);
  return recovered;
}

// ---------------------------------------------------------------------------
// worker 心跳 / 停止 / 信号 / 主循环
// ---------------------------------------------------------------------------

function createRuntime(cfg, lock, assetSha256) {
  return {
    cfg,
    lock,
    assetSha256,
    startedAt: isoNow(),
    currentTaskId: null,
    activeState: null,
    active: null,
    stopRequested: false,
    stopSource: null,
    shuttingDown: false,
    ticker: null,
    removeSignals: null,
    workspaceSummary: null,
    workspaceSummaryAt: 0,
  };
}

function deriveWorkerPhase(runtime) {
  if (runtime.shuttingDown || runtime.stopRequested) return 'stopping';
  if (runtime.currentTaskId) return 'running';
  return 'idle';
}

/** 原子写 station/state/worker.json 心跳。 */
function writeWorkerState(runtime, forcedState) {
  const cfg = runtime.cfg;
  const payload = {
    nodeId: cfg.nodeId,
    pid: process.pid,
    version: WORKER_VERSION,
    assetSha256: runtime.assetSha256,
    startedAt: runtime.startedAt,
    heartbeatAt: isoNow(),
    currentTaskId: forcedState === 'idle' ? null : (runtime.currentTaskId ?? null),
    state: forcedState || deriveWorkerPhase(runtime),
    ...(runtime.workspaceSummary ? { workspace: runtime.workspaceSummary } : {}),
  };
  writeFileAtomicSync(path.join(cfg.stateDir, 'worker.json'), `${JSON.stringify(payload, null, 2)}\n`);
}

/**
 * 刷新 runtime.workspaceSummary（overLimit 决定 relay/UI 是否显示产物告警，不阻断任务）。
 * 默认按 WORKSPACE_SUMMARY_REFRESH_MS 节流且任务运行中不扫盘；force=true 用于启动与终态。
 */
function refreshWorkspaceSummary(runtime, { force = false } = {}) {
  if (!runtime || !runtime.cfg) return null;
  if (!force && runtime.currentTaskId) return runtime.workspaceSummary;
  const nowMs = Date.now();
  if (!force && runtime.workspaceSummary && nowMs - runtime.workspaceSummaryAt < WORKSPACE_SUMMARY_REFRESH_MS) {
    return runtime.workspaceSummary;
  }
  try {
    runtime.workspaceSummary = inspectWorkspace(runtime.cfg.workspaceDir, {
      maxFiles: MAX_SNAPSHOT_FILES,
      ignoredDirs: runtime.cfg.snapshotIgnoredDirs ?? SNAPSHOT_IGNORED_DIRS,
    });
    runtime.workspaceSummaryAt = nowMs;
  } catch {
    /* 摘要失败不阻断任务/心跳：保留上一次摘要（无则 worker.json 不写 workspace 字段） */
  }
  return runtime.workspaceSummary;
}

function ensureRuntimeDirs(cfg) {
  for (const dir of [cfg.inboxDir, cfg.outboxDir, cfg.ackedDir, cfg.stateDir, cfg.logsDir, cfg.workspaceDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/** 读取 stop.request：仅 targetPid === 本进程 pid 的请求有效；有效则消费（删除）并返回 true。 */
function consumeStopRequestIfOurs(cfg) {
  let raw;
  try {
    raw = fs.readFileSync(cfg.stopRequestPath, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return false;
  }
  let req = null;
  try { req = JSON.parse(stripBom(raw)); } catch { req = null; }
  if (!isPlainObject(req)) return false;
  if (req.targetPid !== process.pid) return false;
  try { fs.unlinkSync(cfg.stopRequestPath); } catch { /* ignore */ }
  return true;
}

function requestStop(runtime, source) {
  if (runtime.stopRequested) return;
  runtime.stopRequested = true;
  runtime.stopSource = source;
  try { appendWorkerLog(runtime.cfg, `stop requested source=${source}`); } catch { /* ignore */ }
  if (runtime.active && typeof runtime.active.abort === 'function') {
    try { runtime.active.abort('stop'); } catch { /* ignore */ }
  }
}

function heartbeatTick(runtime) {
  if (runtime.shuttingDown) return;
  const cfg = runtime.cfg;
  try {
    if (!runtime.stopRequested && consumeStopRequestIfOurs(cfg)) requestStop(runtime, 'stop-file');
    if (runtime.stopRequested && runtime.active && typeof runtime.active.abort === 'function') {
      try { runtime.active.abort('stop'); } catch { /* ignore */ }
    }
    const active = runtime.activeState;
    if (active && (active.status === 'accepted' || active.status === 'running') && isSafeTaskId(active.taskId)) {
      active.heartbeatAt = isoNow();
      try { writeTaskStateFile(cfg, active.taskId, active); } catch (error) {
        appendTaskLog(cfg, active.taskId, `heartbeat state write failed: ${errBrief(error)}`);
      }
    }
    if (!runtime.currentTaskId) refreshWorkspaceSummary(runtime);
    writeWorkerState(runtime);
  } catch (error) {
    try { appendWorkerLog(cfg, `heartbeat tick error: ${errBrief(error)}`); } catch { /* ignore */ }
  }
}

function startRuntime(runtime) {
  const cfg = runtime.cfg;
  runtime.ticker = setInterval(() => heartbeatTick(runtime), cfg.heartbeatIntervalMs);
  const onSignal = (signalName) => { requestStop(runtime, `signal:${signalName}`); };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  runtime.removeSignals = () => {
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  };
}

async function shutdownRuntime(runtime) {
  if (runtime.shuttingDown) return;
  runtime.shuttingDown = true;
  if (runtime.ticker) { clearInterval(runtime.ticker); runtime.ticker = null; }
  if (runtime.removeSignals) { try { runtime.removeSignals(); } catch { /* ignore */ } runtime.removeSignals = null; }
  if (runtime.active && typeof runtime.active.abort === 'function') {
    try { runtime.active.abort('stop'); } catch { /* ignore */ }
  }
  try { writeWorkerState(runtime, 'stopping'); } catch { /* ignore */ }
  try { writeWorkerState(runtime, 'idle'); } catch { /* ignore */ }
}

function pollStopRequest(runtime) {
  if (runtime.stopRequested) return;
  if (consumeStopRequestIfOurs(runtime.cfg)) requestStop(runtime, 'stop-file');
}

/** --once：处理当前 inbox 直到空（含连续新到的）/仅剩隔离项，然后退出。 */
async function drainInbox(cfg, runtime) {
  for (;;) {
    pollStopRequest(runtime);
    if (runtime.stopRequested) return;
    const result = await processNextInboxItem(cfg, runtime);
    if (result === 'none') return;
    if (runtime.stopRequested) return;
  }
}

/** 默认常驻：串行处理；空闲时按 pollIntervalMs 轮询；心跳由独立 timer 更新。 */
async function runDaemonLoop(cfg, runtime) {
  while (!runtime.stopRequested) {
    pollStopRequest(runtime);
    if (runtime.stopRequested) break;
    const result = await processNextInboxItem(cfg, runtime);
    if (runtime.stopRequested) break;
    if (result === 'none') await delay(cfg.pollIntervalMs);
  }
}

// ---------------------------------------------------------------------------
// main / CLI
// ---------------------------------------------------------------------------

export async function main(argv = process.argv.slice(2)) {
  let args;
  try {
    args = parseWorkerArgs(argv);
  } catch (error) {
    console.error(`worker: ${errBrief(error)}`);
    console.error(USAGE);
    return EXIT_USAGE_OR_CONFIG;
  }
  if (args.help) { console.log(USAGE); return EXIT_OK; }
  if (args.version) { console.log(WORKER_VERSION); return EXIT_OK; }

  const root = args.root ? path.resolve(args.root) : path.resolve(fileURLToPath(import.meta.url), '../../..');

  if (args.mode === 'stop') {
    try {
      return await stopRunningWorker(root);
    } catch (error) {
      console.error(`worker: 发送停止请求失败：${errBrief(error)}`);
      return EXIT_FATAL;
    }
  }

  let cfg;
  try {
    cfg = loadConfig(root);
  } catch (error) {
    console.error(`worker: 配置无效：${errBrief(error)}`);
    return EXIT_USAGE_OR_CONFIG;
  }

  let lock = null;
  try {
    lock = acquireWorkerLock(cfg);
  } catch (error) {
    if (error && error.code === 'WORKER_LOCK_BUSY') {
      console.error(`worker: ${errBrief(error)}`);
      try { appendWorkerLog(cfg, `lock busy; refusing start (${errBrief(error)})`); } catch { /* ignore */ }
      return EXIT_LOCK_BUSY;
    }
    console.error(`worker: 获取单实例锁失败：${errBrief(error)}`);
    return EXIT_FATAL;
  }

  let runtime = null;
  try {
    ensureRuntimeDirs(cfg);
    runtime = createRuntime(cfg, lock, computeSelfAssetSha256());
    refreshWorkspaceSummary(runtime, { force: true });
    writeWorkerState(runtime);
    startRuntime(runtime);
    appendWorkerLog(cfg, `started mode=${args.mode} pid=${process.pid} version=${WORKER_VERSION} nodeId=${cfg.nodeId}`);
    await recoverInterrupted(cfg, runtime);
    if (args.mode === 'once') await drainInbox(cfg, runtime);
    else await runDaemonLoop(cfg, runtime);
    appendWorkerLog(cfg, `stopped mode=${args.mode} stopSource=${runtime.stopSource || 'none'}`);
    return EXIT_OK;
  } catch (error) {
    console.error(`worker: 运行失败：${errBrief(error)}`);
    try { appendWorkerLog(cfg, `fatal: ${errBrief(error)}`); } catch { /* ignore */ }
    return EXIT_FATAL;
  } finally {
    if (runtime) {
      try { await shutdownRuntime(runtime); } catch { /* ignore */ }
    }
    try { releaseWorkerLock(cfg, lock); } catch { /* ignore */ }
  }
}

const invokedAsScript = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsScript) {
  main().then((code) => {
    process.exitCode = typeof code === 'number' ? code : EXIT_OK;
  }, (error) => {
    console.error(`worker: 未捕获错误：${errBrief(error)}`);
    process.exitCode = EXIT_FATAL;
  });
}
