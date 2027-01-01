/**
 * Trusted process bridge for the ZCode bundled headless CLI (0.18.4).
 *
 * Isolation invariants:
 *  - Only a verified official install directory with the pinned CLI digest is accepted.
 *  - A trusted plain Node runtime is executed with Node's permission model: reads are
 *    limited to the ZCode install, the read-only personal provider config and this
 *    binding's private runtime root; writes are limited to that runtime root and no
 *    child process / addon / worker is permitted.
 *  - The user prompt never appears in OS process arguments. It travels through the
 *    child's standard input as one JSON request and stays in memory only. The bridge
 *    then sets the in-memory argv of the bundled CLI and loads it.
 *  - ZCode 0.18.4 does not read `.zcode/v2/model-selection.json`; it only honours
 *    `config.defaultModelSelection` from the personal provider config and otherwise
 *    falls back to the first visible registry model. To honour an explicit user
 *    selection without copying or rewriting the real personal config, the bridge
 *    overlays only `config.defaultModelSelection` in memory when the CLI reads that
 *    exact read-only path. Nothing is written back to the original config.
 *  - Plugins, MCP servers, skills and memory are disabled in the isolated HOME
 *    config; tools are removed for this run and `--mode plan` is fixed.
 *  - No raw stderr/exception text is propagated to callers.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, win32 } from 'node:path';

/** Verified official Windows bundle on this machine (ZCode 4.2.1.11467, CLI 0.18.4). */
export const ZCODE_CLI_VERSION = '0.18.4';
export const ZCODE_CLI_SHA256 = '9241ffb15cec3daeea518936fe6ce9d64fb9963b51b9c6c9f006a3773eeb0f31';

const MAX_PROMPT_CHARS = 120_000;
const MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 360_000;
const SESSION_ID_RE = /^sess_[A-Za-z0-9._-]{1,160}$/;
const SELECTION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface ZCodeSelection {
  readonly providerId: string;
  readonly modelId: string;
  readonly options?: Readonly<{ reasoningLevel?: string }>;
}

export interface ZCodeInstallation {
  readonly installDir: string;
  readonly cliPath: string;
  readonly builtinConfigPath: string;
  readonly cliSha256: string;
  readonly nodePath: string;
}

export interface ZCodePromptRequest {
  readonly runtimeRoot: string;
  readonly installDir: string;
  readonly cliPath: string;
  readonly builtinConfigPath: string;
  readonly nodePath: string;
  /** Real official personal provider config: read-only, never copied or rewritten. */
  readonly providerConfigPath: string;
  /** Full personal config JSON with only defaultModelSelection overlaid; memory only. */
  readonly providerConfigJson: string;
  readonly selection: ZCodeSelection;
  readonly prompt: string;
  /** Real external session id (`sess_...`) to resume; never a local handle. */
  readonly sessionId?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface ZCodePromptResult {
  readonly sessionId: string;
  readonly response: string;
  readonly turnId?: string;
  readonly traceId?: string;
  readonly eventCount?: number;
}

export type ZCodeProcessFailureKind =
  | 'not-installed' | 'version' | 'config' | 'spawn' | 'timeout' | 'cancelled' | 'protocol' | 'cli';

export class ZCodeProcessError extends Error {
  readonly kind: ZCodeProcessFailureKind;
  /** True when a native request may already have been submitted and must not be retried. */
  readonly uncertain: boolean;
  constructor(kind: ZCodeProcessFailureKind, message: string, uncertain: boolean) {
    super(message);
    this.name = 'ZCodeProcessError';
    this.kind = kind;
    this.uncertain = uncertain;
  }
}

export interface ZCodeResolveOptions {
  readonly installDir?: string;
  readonly nodePath?: string;
  readonly expectedCliSha256?: string;
  /** Injected environment for deterministic tests; production defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
  /** Injected read-only registry query seam (`args => stdout`), used by offline tests. */
  readonly registryQuery?: (args: readonly string[]) => string | null;
}

/** Standard Windows uninstall keys queried in order (HKCU, HKLM, 32-bit WOW6432Node). */
export const ZCODE_REGISTRY_UNINSTALL_KEYS: readonly string[] = [
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
];

/** DisplayName must be exactly ZCode or ZCode followed by a numeric version (e.g. ZCode 4.2.1). */
const ZCODE_DISPLAY_NAME_RE = /^zcode(?:\s+\d.*)?$/i;

export interface ZCodeRegistryEntry {
  readonly keyPath: string;
  readonly displayName?: string;
  readonly installLocation?: string;
  readonly displayIcon?: string;
  readonly uninstallString?: string;
}

export type ZCodeRegistryQuery = (args: readonly string[]) => string | null;

/**
 * Parse `reg.exe query <key> /s` output into uninstall entries. Only the four non-sensitive
 * metadata values needed for install discovery are extracted; values are kept verbatim here.
 */
export function parseUninstallRegistryOutput(output: string): ZCodeRegistryEntry[] {
  const entries: ZCodeRegistryEntry[] = [];
  let current: { keyPath: string; values: Record<string, string> } | null = null;
  const flush = (): void => {
    if (current === null) return;
    const values = current.values;
    entries.push({
      keyPath: current.keyPath,
      ...(values.DisplayName !== undefined ? { displayName: values.DisplayName } : {}),
      ...(values.InstallLocation !== undefined ? { installLocation: values.InstallLocation } : {}),
      ...(values.DisplayIcon !== undefined ? { displayIcon: values.DisplayIcon } : {}),
      ...(values.UninstallString !== undefined ? { uninstallString: values.UninstallString } : {}),
    });
    current = null;
  };
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (line.length === 0) continue;
    if (/^HKEY_(?:LOCAL_MACHINE|CURRENT_USER|USERS|CLASSES_ROOT)\\/i.test(line)) {
      flush();
      current = { keyPath: line, values: {} };
      continue;
    }
    if (current === null) continue;
    const match = /^\s{2,}(.+?)\s{2,}(REG_[A-Z_]+)(?:\s{2,}(.*))?$/.exec(line);
    if (match === null) continue;
    const name = match[1]!.trim();
    if (name !== 'DisplayName' && name !== 'InstallLocation' && name !== 'DisplayIcon' && name !== 'UninstallString') continue;
    const data = (match[3] ?? '').trim();
    if (data.length > 0) current.values[name] = data;
  }
  flush();
  return entries;
}

function expandRegistryValue(value: string, env: NodeJS.ProcessEnv): string | null {
  let missing = false;
  const expanded = value.replace(/%([^%]+)%/g, (_match, rawName: string) => {
    const wanted = rawName.toLowerCase();
    const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === wanted);
    const replacement = key !== undefined ? env[key] : undefined;
    if (typeof replacement !== 'string' || replacement.length === 0) {
      missing = true;
      return '';
    }
    return replacement;
  });
  return missing ? null : expanded;
}

/** Reject relative, UNC/device, traversal, quoted, control-character and root-only paths. */
function sanitizeWindowsPath(raw: string): string | null {
  const value = raw.trim();
  if (value.length === 0 || value.length > 4096) return null;
  if (/[\u0000-\u001f\u007f"]/.test(value)) return null;
  if (!/^[A-Za-z]:[\\/]/.test(value)) return null;
  if (value.split(/[\\/]+/).includes('..')) return null;
  const normalized = win32.normalize(value).replace(/[\\/]+$/, '');
  if (normalized.length === 0 || /^[A-Za-z]:$/.test(normalized)) return null;
  return normalized;
}

function sanitizeCandidateDirectory(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (process.platform === 'win32') return sanitizeWindowsPath(raw);
  const value = raw.trim();
  if (value.length === 0 || value.length > 4096 || /[\u0000-\u001f\u007f"]/.test(value)) return null;
  if (!isAbsolute(value) || value.split('/').includes('..')) return null;
  const normalized = posix.normalize(value).replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : null;
}

function registryValueDirectory(raw: string | undefined, env: NodeJS.ProcessEnv, kind: 'directory' | 'file'): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  if (value.length === 0) return null;
  let candidate: string;
  if (value.startsWith('"')) {
    const end = value.indexOf('"', 1);
    if (end < 0) return null;
    candidate = value.slice(1, end);
  } else if (kind === 'file') {
    const exe = /^(.+?\.(?:exe|ico|dll))(?=$|[,\s])/i.exec(value);
    if (exe !== null) {
      candidate = exe[1]!;
    } else {
      const comma = value.lastIndexOf(',');
      if (comma <= 0) return null;
      candidate = value.slice(0, comma);
    }
  } else {
    candidate = value.replace(/,\s*-?\d+\s*$/, '');
  }
  const expanded = expandRegistryValue(candidate.trim(), env);
  if (expanded === null) return null;
  const sanitized = sanitizeWindowsPath(expanded);
  if (sanitized === null) return null;
  if (kind === 'directory') return sanitized;
  return sanitizeWindowsPath(win32.dirname(sanitized));
}

function defaultRegistryQuery(args: readonly string[], env: NodeJS.ProcessEnv): string | null {
  if (process.platform !== 'win32') return null;
  const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? env.WINDIR ?? '';
  if (!isAbsolute(systemRoot)) return null;
  const regExe = win32.join(systemRoot, 'System32', 'reg.exe');
  if (!isFile(regExe)) return null;
  try {
    const result = spawnSync(regExe, [...args], {
      encoding: 'utf8', timeout: 15_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') return null;
    return result.stdout;
  } catch {
    return null;
  }
}

/**
 * Ordered, deduplicated install candidates: matching HKCU/HKLM/WOW6432Node Uninstall entries
 * (InstallLocation, then DisplayIcon and UninstallString directories) first, then standard
 * Program Files / LocalAppData locations derived from environment variables only.
 */
export function discoverInstallCandidates(
  env: NodeJS.ProcessEnv = process.env,
  registryQuery?: ZCodeRegistryQuery,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | null | undefined): void => {
    if (typeof dir !== 'string') return;
    const sanitized = sanitizeCandidateDirectory(dir);
    if (sanitized === null) return;
    const key = process.platform === 'win32' ? sanitized.toLowerCase() : sanitized;
    if (seen.has(key)) return;
    seen.add(key);
    result.push(sanitized);
  };
  const query = registryQuery ?? ((args: readonly string[]) => defaultRegistryQuery(args, env));
  if (process.platform === 'win32' || registryQuery !== undefined) {
    for (const key of ZCODE_REGISTRY_UNINSTALL_KEYS) {
      // Fast server-side filter: only value data mentioning ZCode is returned for the whole
      // Uninstall subtree. A second focused query reads every value of each matched key, so
      // an InstallLocation that does not itself contain "ZCode" is still captured.
      const output = query(['query', key, '/s', '/f', 'ZCode', '/d']);
      if (typeof output !== 'string' || output.length === 0) continue;
      const seenKeys = new Set<string>();
      for (const entry of parseUninstallRegistryOutput(output)) {
        if (seenKeys.has(entry.keyPath)) continue;
        const display = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
        if (!ZCODE_DISPLAY_NAME_RE.test(display)) continue;
        seenKeys.add(entry.keyPath);
        let resolvedEntry = entry;
        const detailOutput = query(['query', entry.keyPath]);
        if (typeof detailOutput === 'string' && detailOutput.length > 0) {
          const detail = parseUninstallRegistryOutput(detailOutput).find((candidate) => candidate.keyPath === entry.keyPath);
          if (detail !== undefined && (detail.displayName === undefined || ZCODE_DISPLAY_NAME_RE.test(detail.displayName.trim()))) {
            resolvedEntry = { ...entry, ...detail };
          }
        }
        add(registryValueDirectory(resolvedEntry.installLocation, env, 'directory'));
        add(registryValueDirectory(resolvedEntry.displayIcon, env, 'file'));
        add(registryValueDirectory(resolvedEntry.uninstallString, env, 'file'));
      }
    }
  }
  const pf = env.ProgramFiles ?? env.PROGRAMFILES;
  const pf86 = env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'];
  const pf64 = env.ProgramW6432 ?? env.PROGRAMW6432;
  const local = env.LOCALAPPDATA ?? env.LocalAppData
    ?? (typeof env.USERPROFILE === 'string' && env.USERPROFILE.length > 0
      ? join(env.USERPROFILE, 'AppData', 'Local') : join(homedir(), 'AppData', 'Local'));
  for (const base of [pf64, pf, pf86]) {
    if (typeof base === 'string' && base.length > 0) add(join(base, 'ZCode'));
  }
  if (local.length > 0) {
    add(join(local, 'Programs', 'ZCode'));
    add(join(local, 'ZCode'));
  }
  return result;
}

function hashFileSync(filePath: string): string {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

export function fileSha256Sync(filePath: string): string {
  return hashFileSync(filePath);
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function realDirectory(dirPath: string): string | null {
  try {
    const real = realpathSync.native(dirPath);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function insideDirectory(parent: string, child: string): boolean {
  const normalize = (value: string): string => {
    let key = value.replace(/[\\/]+$/, '');
    if (key.length === 0) key = value;
    return process.platform === 'win32' ? key.toLowerCase() : key;
  };
  const a = normalize(parent);
  const b = normalize(child);
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  return b.startsWith(a.endsWith(sep) ? a : `${a}${sep}`);
}

function trustedNodePath(explicit: string | undefined, env: NodeJS.ProcessEnv): string | null {
  const candidates: string[] = [];
  if (explicit !== undefined) candidates.push(explicit);
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase === 'node' || execBase === 'node.exe') candidates.push(process.execPath);
  if (process.platform === 'win32') {
    const pf = env.ProgramFiles ?? env.PROGRAMFILES;
    const pf86 = env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'];
    const pf64 = env.ProgramW6432 ?? env.PROGRAMW6432;
    const local = env.LOCALAPPDATA ?? env.LocalAppData;
    for (const base of [pf64, pf, pf86]) {
      if (typeof base === 'string' && base.length > 0) {
        candidates.push(join(base, 'nodejs', 'node.exe'));
        candidates.push(join(base, 'nodejs', 'node'));
      }
    }
    if (typeof local === 'string' && local.length > 0) candidates.push(join(local, 'Programs', 'nodejs', 'node.exe'));
  } else {
    candidates.push('/usr/local/bin/node', '/usr/bin/node');
  }
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !isAbsolute(candidate) || !isFile(candidate)) continue;
    try {
      return realpathSync.native(candidate);
    } catch {
      /* try next */
    }
  }
  return null;
}

export function resolveZCodeInstallation(options: ZCodeResolveOptions = {}): ZCodeInstallation {
  const env = options.env ?? process.env;
  const expectedSha = (options.expectedCliSha256 ?? ZCODE_CLI_SHA256).toLowerCase();
  const nodePath = trustedNodePath(options.nodePath, env);
  if (nodePath === null) {
    throw new ZCodeProcessError('not-installed', '未找到可用的受信 Node 运行时，无法启动 ZCode 无界面会话。', false);
  }
  const dirs = options.installDir !== undefined
    ? [options.installDir]
    : discoverInstallCandidates(env, options.registryQuery);
  let sawVersionMismatch = false;
  for (const rawDir of dirs) {
    const dir = sanitizeCandidateDirectory(rawDir);
    if (dir === null) continue;
    const realDir = realDirectory(dir);
    if (realDir === null) continue;
    const cliCandidate = join(realDir, 'resources', 'glm', 'zcode.cjs');
    if (!isFile(cliCandidate)) continue;
    let cliPath: string;
    try {
      cliPath = realpathSync.native(cliCandidate);
    } catch {
      continue;
    }
    if (!insideDirectory(realDir, cliPath)) {
      sawVersionMismatch = true;
      continue;
    }
    let digest: string;
    try {
      digest = hashFileSync(cliPath);
    } catch {
      continue;
    }
    if (digest !== expectedSha) {
      sawVersionMismatch = true;
      continue;
    }
    const builtinConfigPath = join(realDir, 'resources', 'config', 'provider', 'zcode-builtin.json');
    if (!isFile(builtinConfigPath)) {
      throw new ZCodeProcessError('config', 'ZCode 随包内置模型配置缺失，尚未核验该安装，已停止。', false);
    }
    return { installDir: realDir, cliPath, builtinConfigPath, cliSha256: digest, nodePath };
  }
  if (sawVersionMismatch) {
    throw new ZCodeProcessError('version', 'ZCode 随包命令行与已核验的 0.18.4 版本不一致，尚未重新核验，已停止。', false);
  }
  throw new ZCodeProcessError('not-installed', '未在本机已核验的官方目录找到 ZCode 随包无界面命令行。', false);
}

/** Isolated CLI user config: no plugins, MCP servers, skills, memory or subagents. */
export function isolatedCliConfig(): Record<string, unknown> {
  return {
    features: { mcp: false, skill: false, memory: false, subagent: false, compact: false, rewind: false },
    mcp: { servers: {} },
    plugins: { enabled: false, suppressedBuiltins: [] },
    skills: { enabled: false },
    memory: { use: false },
    logging: { level: 'error', format: 'text' },
  };
}

/** Known bundled tool names removed for this run (`--disallowed-tools`). */
export const ZCODE_DISALLOWED_TOOLS: readonly string[] = [
  'Read', 'Write', 'Edit', 'ApplyPatch', 'Bash', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'web_search',
  'TodoRead', 'TodoWrite', 'GoalRead', 'ReadSessionContext', 'AskUserQuestion', 'SendMessage',
  'RespondToCoordinator', 'TaskOutput', 'TaskStop', 'js', 'js_reset', 'js_add_node_module_dir',
  'mcp__node_repl__js', 'mcp__node_repl__js_reset', 'mcp__node_repl__js_add_node_module_dir',
  'Agent', 'Task', 'Skill', 'CreateWorkflow', 'AmendWorkflow', 'FillWorkflowHole', 'submit_result',
  'EnterPlanMode', 'ExitPlanMode', 'ListSessions', 'ReadSession', 'CreateSession', 'ForkSession',
  'SendToSession', 'WaitSessions', 'InterruptSession', 'RenameSession', 'ListModels',
];

export function selectionConfiguredDefault(selection: ZCodeSelection): Record<string, unknown> {
  return {
    schemaVersion: 1,
    configuredDefault: {
      providerId: selection.providerId,
      modelId: selection.modelId,
      ...(selection.options?.reasoningLevel ? { options: { reasoningLevel: selection.options.reasoningLevel } } : {}),
    },
  };
}

function buildChildEnv(request: ZCodePromptRequest, roots: {
  home: string; data: string; workspace: string; tmp: string; configPath: string;
}): NodeJS.ProcessEnv {
  const isWindows = process.platform === 'win32';
  const systemRoot = isWindows
    ? (process.env.SystemRoot ?? process.env.WINDIR ?? '')
    : undefined;
  const nodeDir = dirname(request.nodePath);
  const pathParts = isWindows
    ? [nodeDir, ...(systemRoot && isAbsolute(systemRoot) ? [join(systemRoot, 'System32')] : [])]
    : [nodeDir, '/usr/bin', '/bin'];
  const env: NodeJS.ProcessEnv = {
    HOME: roots.home,
    USERPROFILE: roots.home,
    APPDATA: join(roots.home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(roots.home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(roots.home, '.config'),
    XDG_CACHE_HOME: join(roots.home, '.cache'),
    XDG_DATA_HOME: join(roots.home, '.local', 'share'),
    TMPDIR: roots.tmp,
    TEMP: roots.tmp,
    TMP: roots.tmp,
    PATH: pathParts.join(isWindows ? ';' : ':'),
    NO_COLOR: '1',
    CI: '1',
    ZCODE_AUTO_UPDATE_ENABLED: 'false',
    ZCODE_MODEL_TELEMETRY_ENABLED: 'false',
    ZCODE_TELEMETRY_DISABLED: 'true',
    DO_NOT_TRACK: '1',
    ZCODE_DATA_BASE_DIR: roots.data,
    ZCODE_STORAGE_DIR: roots.data,
    ZCODE_CREDENTIALS_FILE: join(roots.data, 'credentials.json'),
    ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: request.providerConfigPath,
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: request.builtinConfigPath,
    ZCODE_APP_VERSION: '4.2.1',
  };
  if (isWindows) {
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
    if (process.env.WINDIR) env.WINDIR = process.env.WINDIR;
    if (process.env.ComSpec) env.ComSpec = process.env.ComSpec;
    if (process.env.PATHEXT) env.PATHEXT = process.env.PATHEXT;
    if (process.env.OS) env.OS = process.env.OS;
    if (process.env.NUMBER_OF_PROCESSORS) env.NUMBER_OF_PROCESSORS = process.env.NUMBER_OF_PROCESSORS;
    if (process.env.PROCESSOR_ARCHITECTURE) env.PROCESSOR_ARCHITECTURE = process.env.PROCESSOR_ARCHITECTURE;
  } else if (process.env.LANG) {
    env.LANG = process.env.LANG;
  }
  return env;
}

/**
 * The bridge is passed with `node -e`; it contains no prompt and no config content.
 *
 * It reads one JSON request from stdin. Only the exact provider config file is served
 * from memory (`memText`); its atomic temp/backup siblings live in `memTemps` and never
 * reach the real filesystem. Lock directories/files under the provider config directory
 * are mapped to the isolated `lock-mirror` directory inside `runtimeRoot` so Node's real
 * fs lock semantics still run (`mkdir/stat/readdir/writeFile/rm/rmdir/...`). Everything
 * outside those paths is forwarded to the original fs functions unchanged. When the
 * provider config directory strictly contains `runtimeRoot` (nested layout), paths at or
 * under `runtimeRoot` are forwarded unchanged instead, so the CLI's own runtime files
 * stay on their already-authorized path. The prompt is assigned only to the child's
 * in-memory argv.
 */
export const BRIDGE_SOURCE = String.raw`'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const url = require('node:url');

const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  try {
    const req = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const target = path.resolve(req.patchPath);
    const provDir = path.dirname(target);
    const mirrorDir = path.resolve(req.lockMirrorDir);
    const isWin = process.platform === 'win32';
    const keyOf = (p) => { const r = path.resolve(p); return isWin ? r.toLowerCase() : r; };
    const targetKey = keyOf(target);
    const provDirKey = keyOf(provDir);
    const runtimeRoot = typeof req.runtimeRoot === 'string' && req.runtimeRoot.length > 0 ? path.resolve(req.runtimeRoot) : null;
    const runtimeRootKey = runtimeRoot === null ? null : keyOf(runtimeRoot);
    const strictlyInside = (parent, child) => {
      const rel = path.relative(parent, child);
      return rel !== '' && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
    };
    const runtimeNested = runtimeRoot !== null && strictlyInside(provDir, runtimeRoot);
    const insideRuntime = (abs) => runtimeRoot !== null && runtimeRootKey !== null && runtimeNested
      && (keyOf(abs) === runtimeRootKey || strictlyInside(runtimeRoot, abs));
    let memText = typeof req.patchJson === 'string' ? req.patchJson : String(req.patchJson);
    const memTemps = new Map();

    const origP = {
      readFile: fsp.readFile.bind(fsp), writeFile: fsp.writeFile.bind(fsp), rename: fsp.rename.bind(fsp),
      mkdir: fsp.mkdir.bind(fsp), stat: fsp.stat.bind(fsp), lstat: fsp.lstat.bind(fsp), access: fsp.access.bind(fsp),
      readdir: fsp.readdir.bind(fsp), rm: fsp.rm.bind(fsp), rmdir: fsp.rmdir.bind(fsp), unlink: fsp.unlink.bind(fsp),
      chmod: fsp.chmod.bind(fsp), open: fsp.open.bind(fsp),
    };
    const origS = {
      readFileSync: fs.readFileSync.bind(fs), writeFileSync: fs.writeFileSync.bind(fs), renameSync: fs.renameSync.bind(fs),
      mkdirSync: fs.mkdirSync.bind(fs), statSync: fs.statSync.bind(fs), lstatSync: fs.lstatSync.bind(fs), accessSync: fs.accessSync.bind(fs),
      readdirSync: fs.readdirSync.bind(fs), rmSync: fs.rmSync.bind(fs), rmdirSync: fs.rmdirSync.bind(fs), unlinkSync: fs.unlinkSync.bind(fs),
      chmodSync: fs.chmodSync.bind(fs), openSync: fs.openSync.bind(fs),
    };
    origS.mkdirSync(mirrorDir, { recursive: true });

    const mkErr = (code, syscall, p) => Object.assign(new Error(code + ': ' + syscall + ' ' + String(p)), { code, syscall });
    const toPath = (p) => {
      try {
        if (typeof p === 'string') return p;
        if (Buffer.isBuffer(p)) return p.toString('utf8');
        if (p && typeof p === 'object' && typeof p.protocol === 'string' && typeof p.href === 'string') {
          return p.protocol === 'file:' ? url.fileURLToPath(p) : null;
        }
      } catch (e) {}
      return null;
    };
    const classify = (p) => {
      const raw = toPath(p);
      if (raw === null) return { kind: 'forward' };
      const abs = path.resolve(raw);
      const k = keyOf(abs);
      if (k === targetKey) return { kind: 'target', key: k, raw: raw };
      if (k === provDirKey) return { kind: 'provDir', key: k, raw: raw };
      if (insideRuntime(abs)) return { kind: 'forward' };
      const rel = path.relative(provDir, abs);
      if (rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const base = path.basename(abs);
        const segs = rel.split(/[\\/]+/);
        if (segs.some((s) => s.endsWith('.lock')) || base.startsWith('owner-')) {
          return { kind: 'lock', key: k, raw: raw, rel: rel, mapped: path.join(mirrorDir, rel) };
        }
        if (/\.(?:tmp|bak)$/i.test(base)) return { kind: 'temp', key: k, raw: raw, rel: rel };
        return { kind: 'other', key: k, raw: raw, rel: rel };
      }
      return { kind: 'forward' };
    };
    const encOf = (rest) => {
      const o = rest[0];
      if (typeof o === 'string') return o;
      if (o && typeof o === 'object' && typeof o.encoding === 'string' && o.encoding !== 'buffer') return o.encoding;
      return null;
    };
    const dataText = (data) => {
      if (typeof data === 'string') return data;
      if (Buffer.isBuffer(data)) return data.toString('utf8');
      if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
      return String(data);
    };
    const memStat = (value) => {
      const now = Date.now();
      const d = new Date(now);
      return {
        size: Buffer.byteLength(value, 'utf8'), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false,
        isBlockDevice: () => false, isCharacterDevice: () => false, isFIFO: () => false, isSocket: () => false,
        mode: 33188, uid: 0, gid: 0, dev: 0, ino: 0, nlink: 1,
        mtimeMs: now, ctimeMs: now, birthtimeMs: now, atimeMs: now, mtime: d, ctime: d, birthtime: d, atime: d,
      };
    };
    const flagHasX = (rest) => {
      const o = rest[0];
      return !!(o && typeof o === 'object' && typeof o.flag === 'string' && o.flag.includes('x'));
    };
    const forceOpt = (rest) => {
      const o = rest[0];
      return !!(o && typeof o === 'object' && o.force === true);
    };

    async function readFileP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') { const enc = encOf(rest); return enc ? memText : Buffer.from(memText, 'utf8'); }
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'open', c.raw); const v = memTemps.get(c.key); const enc = encOf(rest); return enc ? v : Buffer.from(v, 'utf8'); }
      if (c.kind === 'lock') return origP.readFile(c.mapped, ...rest);
      return origP.readFile(p, ...rest);
    }
    async function writeFileP(p, data, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') { memText = dataText(data); return; }
      if (c.kind === 'temp') { if (flagHasX(rest) && memTemps.has(c.key)) throw mkErr('EEXIST', 'open', c.raw); memTemps.set(c.key, dataText(data)); return; }
      if (c.kind === 'lock') return origP.writeFile(c.mapped, data, ...rest);
      return origP.writeFile(p, data, ...rest);
    }
    async function renameP(oldP, newP, ...rest) {
      const s = classify(oldP);
      const d = classify(newP);
      if (d.kind === 'target') {
        if (s.kind === 'temp') {
          if (!memTemps.has(s.key)) throw mkErr('ENOENT', 'rename', s.raw);
          memText = memTemps.get(s.key);
          memTemps.delete(s.key);
        }
        return;
      }
      if (s.kind === 'temp' || d.kind === 'temp') {
        let v;
        if (s.kind === 'target') v = memText;
        else if (s.kind === 'temp') {
          if (!memTemps.has(s.key)) throw mkErr('ENOENT', 'rename', s.raw);
          v = memTemps.get(s.key);
        } else throw mkErr('ENOENT', 'rename', s.kind === 'lock' ? s.mapped : (typeof oldP === 'string' ? oldP : ''));
        if (d.kind === 'temp') memTemps.set(d.key, v);
        if (s.kind === 'temp') memTemps.delete(s.key);
        return;
      }
      return origP.rename(s.kind === 'lock' ? s.mapped : oldP, d.kind === 'lock' ? d.mapped : newP, ...rest);
    }
    async function mkdirP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir' || c.kind === 'temp') return origP.mkdir(mirrorDir, { recursive: true });
      if (c.kind === 'lock') return origP.mkdir(c.mapped, ...rest);
      return origP.mkdir(p, ...rest);
    }
    async function statP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return memStat(memText);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'stat', c.raw); return memStat(memTemps.get(c.key)); }
      if (c.kind === 'provDir') return origP.stat(mirrorDir, ...rest);
      if (c.kind === 'lock') return origP.stat(c.mapped, ...rest);
      return origP.stat(p, ...rest);
    }
    async function lstatP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return memStat(memText);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'lstat', c.raw); return memStat(memTemps.get(c.key)); }
      if (c.kind === 'provDir') return origP.lstat(mirrorDir, ...rest);
      if (c.kind === 'lock') return origP.lstat(c.mapped, ...rest);
      return origP.lstat(p, ...rest);
    }
    async function accessP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return;
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'access', c.raw); return; }
      if (c.kind === 'provDir') return origP.access(mirrorDir, ...rest);
      if (c.kind === 'lock') return origP.access(c.mapped, ...rest);
      return origP.access(p, ...rest);
    }
    async function readdirP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'lock') return origP.readdir(c.mapped, ...rest);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'scandir', c.raw); return []; }
      return origP.readdir(p, ...rest);
    }
    async function rmP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir') return;
      if (c.kind === 'temp') {
        if (!memTemps.has(c.key)) { if (forceOpt(rest)) return; throw mkErr('ENOENT', 'rm', c.raw); }
        memTemps.delete(c.key);
        return;
      }
      if (c.kind === 'lock') return origP.rm(c.mapped, ...rest);
      return origP.rm(p, ...rest);
    }
    async function rmdirP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir' || c.kind === 'temp') return;
      if (c.kind === 'lock') return origP.rmdir(c.mapped, ...rest);
      return origP.rmdir(p, ...rest);
    }
    async function unlinkP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir') return;
      if (c.kind === 'temp') {
        if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'unlink', c.raw);
        memTemps.delete(c.key);
        return;
      }
      if (c.kind === 'lock') return origP.unlink(c.mapped, ...rest);
      return origP.unlink(p, ...rest);
    }
    async function chmodP(p, mode, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return;
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'chmod', c.raw); return; }
      if (c.kind === 'lock') return origP.chmod(c.mapped, mode, ...rest);
      return origP.chmod(p, mode, ...rest);
    }
    async function openP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'lock') return origP.open(c.mapped, ...rest);
      if (c.kind === 'temp') {
        const flags = typeof rest[0] === 'string' ? rest[0] : 'r';
        const exists = memTemps.has(c.key);
        if (flags.includes('x') && exists) throw mkErr('EEXIST', 'open', c.raw);
        if (flags.startsWith('r') && !flags.includes('+') && !exists) throw mkErr('ENOENT', 'open', c.raw);
        if (!exists) memTemps.set(c.key, '');
        return {
          fd: -1,
          async writeFile(data) { memTemps.set(c.key, dataText(data)); },
          async write(data) {
            const cur = memTemps.get(c.key) || '';
            const text = dataText(data);
            memTemps.set(c.key, cur + text);
            return { bytesWritten: Buffer.byteLength(text, 'utf8'), buffer: data };
          },
          async appendFile(data) { memTemps.set(c.key, (memTemps.get(c.key) || '') + dataText(data)); },
          async sync() {},
          async datasync() {},
          async close() {},
          async truncate() {},
          async stat() { return memStat(memTemps.get(c.key) || ''); },
          async chmod() {},
          async readFile() { return Buffer.from(memTemps.get(c.key) || '', 'utf8'); },
        };
      }
      return origP.open(p, ...rest);
    }

    function readFileSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') { const enc = encOf(rest); return enc ? memText : Buffer.from(memText, 'utf8'); }
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'open', c.raw); const v = memTemps.get(c.key); const enc = encOf(rest); return enc ? v : Buffer.from(v, 'utf8'); }
      if (c.kind === 'lock') return origS.readFileSync(c.mapped, ...rest);
      return origS.readFileSync(p, ...rest);
    }
    function writeFileSyncP(p, data, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') { memText = dataText(data); return; }
      if (c.kind === 'temp') { if (flagHasX(rest) && memTemps.has(c.key)) throw mkErr('EEXIST', 'open', c.raw); memTemps.set(c.key, dataText(data)); return; }
      if (c.kind === 'lock') return origS.writeFileSync(c.mapped, data, ...rest);
      return origS.writeFileSync(p, data, ...rest);
    }
    function renameSyncP(oldP, newP, ...rest) {
      const s = classify(oldP);
      const d = classify(newP);
      if (d.kind === 'target') {
        if (s.kind === 'temp') {
          if (!memTemps.has(s.key)) throw mkErr('ENOENT', 'rename', s.raw);
          memText = memTemps.get(s.key);
          memTemps.delete(s.key);
        }
        return;
      }
      if (s.kind === 'temp' || d.kind === 'temp') {
        let v;
        if (s.kind === 'target') v = memText;
        else if (s.kind === 'temp') {
          if (!memTemps.has(s.key)) throw mkErr('ENOENT', 'rename', s.raw);
          v = memTemps.get(s.key);
        } else throw mkErr('ENOENT', 'rename', s.kind === 'lock' ? s.mapped : (typeof oldP === 'string' ? oldP : ''));
        if (d.kind === 'temp') memTemps.set(d.key, v);
        if (s.kind === 'temp') memTemps.delete(s.key);
        return;
      }
      return origS.renameSync(s.kind === 'lock' ? s.mapped : oldP, d.kind === 'lock' ? d.mapped : newP, ...rest);
    }
    function mkdirSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir' || c.kind === 'temp') return origS.mkdirSync(mirrorDir, { recursive: true });
      if (c.kind === 'lock') return origS.mkdirSync(c.mapped, ...rest);
      return origS.mkdirSync(p, ...rest);
    }
    function statSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return memStat(memText);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'stat', c.raw); return memStat(memTemps.get(c.key)); }
      if (c.kind === 'provDir') return origS.statSync(mirrorDir, ...rest);
      if (c.kind === 'lock') return origS.statSync(c.mapped, ...rest);
      return origS.statSync(p, ...rest);
    }
    function lstatSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return memStat(memText);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'lstat', c.raw); return memStat(memTemps.get(c.key)); }
      if (c.kind === 'provDir') return origS.lstatSync(mirrorDir, ...rest);
      if (c.kind === 'lock') return origS.lstatSync(c.mapped, ...rest);
      return origS.lstatSync(p, ...rest);
    }
    function accessSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return;
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'access', c.raw); return; }
      if (c.kind === 'provDir') return origS.accessSync(mirrorDir, ...rest);
      if (c.kind === 'lock') return origS.accessSync(c.mapped, ...rest);
      return origS.accessSync(p, ...rest);
    }
    function readdirSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'lock') return origS.readdirSync(c.mapped, ...rest);
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'scandir', c.raw); return []; }
      return origS.readdirSync(p, ...rest);
    }
    function rmSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir') return;
      if (c.kind === 'temp') {
        if (!memTemps.has(c.key)) { if (forceOpt(rest)) return; throw mkErr('ENOENT', 'rm', c.raw); }
        memTemps.delete(c.key);
        return;
      }
      if (c.kind === 'lock') return origS.rmSync(c.mapped, ...rest);
      return origS.rmSync(p, ...rest);
    }
    function rmdirSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir' || c.kind === 'temp') return;
      if (c.kind === 'lock') return origS.rmdirSync(c.mapped, ...rest);
      return origS.rmdirSync(p, ...rest);
    }
    function unlinkSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'provDir') return;
      if (c.kind === 'temp') {
        if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'unlink', c.raw);
        memTemps.delete(c.key);
        return;
      }
      if (c.kind === 'lock') return origS.unlinkSync(c.mapped, ...rest);
      return origS.unlinkSync(p, ...rest);
    }
    function chmodSyncP(p, mode, ...rest) {
      const c = classify(p);
      if (c.kind === 'target') return;
      if (c.kind === 'temp') { if (!memTemps.has(c.key)) throw mkErr('ENOENT', 'chmod', c.raw); return; }
      if (c.kind === 'lock') return origS.chmodSync(c.mapped, mode, ...rest);
      return origS.chmodSync(p, mode, ...rest);
    }
    function openSyncP(p, ...rest) {
      const c = classify(p);
      if (c.kind === 'lock') return origS.openSync(c.mapped, ...rest);
      return origS.openSync(p, ...rest);
    }

    const promises = { readFile: readFileP, writeFile: writeFileP, rename: renameP, mkdir: mkdirP, stat: statP, lstat: lstatP, access: accessP, readdir: readdirP, rm: rmP, rmdir: rmdirP, unlink: unlinkP, chmod: chmodP, open: openP };
    for (const name of Object.keys(promises)) {
      fsp[name] = promises[name];
      if (fs.promises && fs.promises !== fsp) fs.promises[name] = promises[name];
    }
    const syncs = { readFileSync: readFileSyncP, writeFileSync: writeFileSyncP, renameSync: renameSyncP, mkdirSync: mkdirSyncP, statSync: statSyncP, lstatSync: lstatSyncP, accessSync: accessSyncP, readdirSync: readdirSyncP, rmSync: rmSyncP, rmdirSync: rmdirSyncP, unlinkSync: unlinkSyncP, chmodSync: chmodSyncP, openSync: openSyncP };
    for (const name of Object.keys(syncs)) fs[name] = syncs[name];

    const cli = req.cli;
    process.argv = [process.execPath, cli].concat(req.args || [], ['--prompt', req.prompt]);
    require(cli);
  } catch (e) {
    process.stderr.write('BRIDGE_ERROR' + String.fromCharCode(10));
    process.exitCode = 1;
  }
});`;

function writeFileAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, { encoding: 'utf8' });
  renameSync(temp, filePath);
}

export interface PreparedZCodeRuntime {
  readonly runtimeRoot: string;
  readonly home: string;
  readonly data: string;
  readonly workspace: string;
  readonly tmp: string;
}

/** Prepare isolated HOME/data/workspace for one workspace binding. */
export function prepareZCodeRuntime(runtimeRoot: string, selection: ZCodeSelection): PreparedZCodeRuntime {
  if (typeof runtimeRoot !== 'string' || !isAbsolute(runtimeRoot)) {
    throw new ZCodeProcessError('config', 'ZCode 隔离运行目录无效。', false);
  }
  const home = join(runtimeRoot, 'home');
  const data = join(runtimeRoot, 'data');
  const workspace = join(runtimeRoot, 'workspace');
  const tmp = join(runtimeRoot, 'tmp');
  for (const dir of [runtimeRoot, home, data, workspace, tmp, join(home, 'AppData', 'Roaming'), join(home, 'AppData', 'Local'), join(home, '.zcode', 'cli'), join(data, '.zcode', 'v2')]) {
    mkdirSync(dir, { recursive: true });
  }
  // A valid isolated user config is written as UTF-8 without BOM.
  writeFileAtomic(join(home, '.zcode', 'cli', 'config.json'), JSON.stringify(isolatedCliConfig()));
  // Guard so the CLI's upward .env search stops at an empty file and loads no project secrets.
  writeFileAtomic(join(workspace, '.env'), '');
  // Non-sensitive explicit selection inside the isolated data root only.
  writeFileAtomic(join(data, '.zcode', 'v2', 'model-selection.json'), JSON.stringify(selectionConfiguredDefault(selection), null, 2));
  return { runtimeRoot, home, data, workspace, tmp };
}

function parseCliOutput(stdout: string, expectedSessionId?: string): ZCodePromptResult {
  const trimmed = stdout.trim();
  let parsed: unknown;
  if (trimmed.length > 0) {
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0);
      for (let i = lines.length - 1; i >= 0 && parsed === undefined; i--) {
        try {
          parsed = JSON.parse(lines[i]);
        } catch {
          /* continue */
        }
      }
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ZCodeProcessError('protocol', 'ZCode 无界面会话未返回可核验的结果，发送结果未知，不会自动重投。', true);
  }
  const record = parsed as Record<string, unknown>;
  const sessionId = record.sessionId;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new ZCodeProcessError('protocol', 'ZCode 未返回真实外部会话标识，发送结果未知，不会自动重投。', true);
  }
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    throw new ZCodeProcessError('protocol', 'ZCode 续聊返回了不同的会话标识，已暂停且不会自动重投。', true);
  }
  if (typeof record.response !== 'string' || record.response.trim().length === 0) {
    throw new ZCodeProcessError('protocol', 'ZCode 未返回可核验的回复，发送结果未知，不会自动重投。', true);
  }
  const result: { sessionId: string; response: string; turnId?: string; traceId?: string; eventCount?: number } = {
    sessionId,
    response: record.response,
  };
  if (typeof record.turnId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(record.turnId)) result.turnId = record.turnId;
  if (typeof record.traceId === 'string' && /^[A-Za-z0-9._:-]{1,160}$/.test(record.traceId)) result.traceId = record.traceId;
  if (typeof record.eventCount === 'number' && Number.isFinite(record.eventCount)) result.eventCount = record.eventCount;
  return result;
}

/** Validate the explicit selection shape; callers still check it against the provider config. */
export function isValidSelection(value: unknown): value is ZCodeSelection {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (typeof record.providerId !== 'string' || !SELECTION_ID_RE.test(record.providerId)) return false;
  if (typeof record.modelId !== 'string' || !SELECTION_ID_RE.test(record.modelId)) return false;
  const options = record.options;
  if (options !== undefined) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) return false;
    const level = (options as Record<string, unknown>).reasoningLevel;
    if (level !== undefined && (typeof level !== 'string' || !/^[A-Za-z0-9._:-]{1,64}$/.test(level))) return false;
  }
  return true;
}

function abortReasonError(kind: 'cancelled' | 'timeout'): ZCodeProcessError {
  return kind === 'timeout'
    ? new ZCodeProcessError('timeout', 'ZCode 无界面会话超时，发送结果未知，已暂停且不会自动重投。', true)
    : new ZCodeProcessError('cancelled', 'ZCode 无界面会话已取消，发送结果未知，不会自动重投。', true);
}

/**
 * Run one headless prompt against a fresh isolated runtime. All failures after the child
 * process has been spawned are marked uncertain; the caller must never retry them.
 */
export async function runZCodePrompt(request: ZCodePromptRequest): Promise<ZCodePromptResult> {
  if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
    throw new ZCodeProcessError('config', '发送内容不能为空。', false);
  }
  if (request.prompt.length > MAX_PROMPT_CHARS || request.prompt.includes('\0')) {
    throw new ZCodeProcessError('config', '发送内容过长或包含不支持的字符。', false);
  }
  if (!isValidSelection(request.selection)) {
    throw new ZCodeProcessError('config', 'ZCode 显式模型选型无效。', false);
  }
  if (request.sessionId !== undefined && !SESSION_ID_RE.test(request.sessionId)) {
    throw new ZCodeProcessError('config', 'ZCode 续聊会话标识无效。', false);
  }
  if (!isAbsolute(request.cliPath) || !isAbsolute(request.builtinConfigPath) || !isAbsolute(request.nodePath)
    || !isAbsolute(request.providerConfigPath) || !isAbsolute(request.runtimeRoot) || !isAbsolute(request.installDir)) {
    throw new ZCodeProcessError('config', 'ZCode 运行参数无效。', false);
  }
  if (request.signal?.aborted) throw abortReasonError('cancelled');

  let prepared: PreparedZCodeRuntime;
  const lockMirrorDir = join(request.runtimeRoot, 'lock-mirror');
  try {
    prepared = prepareZCodeRuntime(request.runtimeRoot, request.selection);
    // Lock directories/files are mirrored here with real fs semantics; the real provider
    // config directory is never granted write permission or touched by the bridge.
    mkdirSync(lockMirrorDir, { recursive: true });
  } catch {
    throw new ZCodeProcessError('config', '无法准备 ZCode 隔离运行目录。', false);
  }

  const args: string[] = [
    '--cwd', prepared.workspace,
    '--mode', 'plan',
    '--output-format', 'json',
    '--disallowed-tools', ...ZCODE_DISALLOWED_TOOLS,
    ...(request.sessionId !== undefined ? ['--resume', request.sessionId] : []),
  ];
  const env = buildChildEnv(request, {
    home: prepared.home,
    data: prepared.data,
    workspace: prepared.workspace,
    tmp: prepared.tmp,
    configPath: request.providerConfigPath,
  });

  const permissionArgs = [
    '--permission',
    '--allow-net',
    '--no-warnings',
    `--allow-fs-read=${request.installDir}`,
    `--allow-fs-read=${request.builtinConfigPath}`,
    `--allow-fs-read=${request.providerConfigPath}`,
    `--allow-fs-read=${request.runtimeRoot}`,
    `--allow-fs-write=${request.runtimeRoot}`,
  ];

  const timeoutMs = typeof request.timeoutMs === 'number' && Number.isFinite(request.timeoutMs) && request.timeoutMs > 0
    ? Math.min(Math.trunc(request.timeoutMs), 3_600_000)
    : DEFAULT_TIMEOUT_MS;

  return await new Promise<ZCodePromptResult>((resolvePromise, rejectPromise) => {
    let settled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let cancelled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(request.nodePath, [...permissionArgs, '-e', BRIDGE_SOURCE], {
        cwd: prepared.workspace,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        detached: false,
      });
    } catch {
      rejectPromise(new ZCodeProcessError('spawn', '无法启动 ZCode 无界面会话。', false));
      return;
    }

    const finish = (error: ZCodeProcessError | null, result?: ZCodePromptResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
      if (error !== null) rejectPromise(error);
      else resolvePromise(result as ZCodePromptResult);
    };
    const killChild = (): void => {
      try {
        child.stdin?.destroy();
      } catch {
        /* ignore */
      }
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    };
    const onAbort = (): void => {
      if (settled) return;
      cancelled = true;
      killChild();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChild();
    }, timeoutMs);
    timer.unref?.();
    request.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stdoutBytes += Buffer.byteLength(text);
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        killChild();
        finish(new ZCodeProcessError('protocol', 'ZCode 输出异常增大，发送结果未知，已暂停。', true));
        return;
      }
      stdout += text;
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderrBytes += Buffer.byteLength(text);
      if (stderrBytes <= MAX_STDERR_BYTES) stderr += text;
    });
    child.on('error', () => {
      // Spawn failure happens before any prompt can be submitted.
      finish(new ZCodeProcessError('spawn', '无法启动 ZCode 无界面会话。', false));
    });
    child.stdin?.on('error', () => {
      /* ignore; exit/close reports the real outcome */
    });
    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) return finish(abortReasonError('timeout'));
      if (cancelled) return finish(abortReasonError('cancelled'));
      if (code !== 0) {
        const safe = /auth|login|unauthori[sz]ed|not (?:logged|signed) in/i.test(stderr)
          ? 'ZCode 无界面会话未通过认证，发送结果未知，已暂停且不会自动重投。'
          : 'ZCode 无界面会话未能完成，发送结果未知，已暂停且不会自动重投。';
        return finish(new ZCodeProcessError('cli', safe, true));
      }
      try {
        const result = parseCliOutput(stdout, request.sessionId);
        finish(null, result);
      } catch (error) {
        finish(error instanceof ZCodeProcessError ? error : new ZCodeProcessError('protocol', 'ZCode 返回结果无法核验，发送结果未知。', true));
      }
    });

    const payload = JSON.stringify({
      cli: request.cliPath,
      args,
      prompt: request.prompt,
      patchPath: request.providerConfigPath,
      patchJson: request.providerConfigJson,
      lockMirrorDir,
      runtimeRoot: request.runtimeRoot,
    });
    try {
      child.stdin?.end(payload, 'utf8');
    } catch {
      /* close/error handler settles */
    }
  });
}
