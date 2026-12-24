/**
 * Host-side OpenSSH transport for remote stations (`src/host/station-ssh.ts`).
 *
 * Windows OpenSSH + remote powershell.exe deadlocks when the local child writes a large stdin
 * payload (observed pure `[Console]::In.ReadToEnd()` hang from ~10 KB; our full static request is
 * ~55 KB). Therefore this transport never sends the request body through ssh stdin:
 *
 *   1. tiny static `-EncodedCommand` query (no stdin) -> remote `$env:TEMP` (validated, cached)
 *   2. full request JSON (static stationScript + operation payload/prompt) -> unique local temp
 *      file -> `scp.exe -s` (SFTP protocol, same OpenSSH config/auth, StrictHostKeyChecking=yes,
 *      no accept-new, no new keys/passwords) -> remote TEMP `sf-station-<32 hex>.json`
 *   3. local temp file deleted; main `ssh.exe` gets only the tiny static loader via
 *      `-EncodedCommand` and a <1 KB stdin reference `{inputPath}`. The loader validates the strict
 *      random temp-file shape, reads the request into memory, DELETES the remote temp file
 *      immediately, then executes the compile-time static station script.
 *   4. if the main ssh call times out / is aborted / overflows / returns without a structured
 *      marker, a tiny static cleanup command (`{deletePath}` on stdin) best-effort deletes the
 *      remote temp file (bounded wall timeout + process-tree kill) before the call settles.
 *
 * Local ssh/scp: `spawn` with `shell:false`, fixed argv (never interpolate prompt/paths into command
 * lines), allow-listed environment (SystemRoot/PATH/USERPROFILE + SSH agent vars; DSH/DEEPSEEK/
 * KEY/SECRET/TOKEN/PASSWORD/CREDENTIAL names dropped), bounded stdout/stderr, wall-clock timeout +
 * AbortSignal -> `taskkill.exe /T /F`, per-station serial queue, normalized error codes / short
 * Chinese messages (raw stderr and paths never reach UI or DB).
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  normalizeRuntimeNodeHost,
  normalizeRuntimeNodePort,
  normalizeRuntimeNodeSshUser,
} from "../domain/runtime-stations.ts";
import {
  STATION_TRANSPORT_OPS,
  isPlainStationRecord,
  transportFailure,
  transportOk,
  type StationOp,
  type StationTransport,
  type StationTransportCall,
  type StationTransportCallOptions,
  type StationTransportResult,
  type StationTransportTarget,
} from "../app/station-transport.ts";
import {
  STATION_BOOTSTRAP_POWERSHELL,
  STATION_DELETE_POWERSHELL,
  STATION_REMOTE_POWERSHELL_SCRIPT,
  STATION_TEMP_QUERY_POWERSHELL,
} from "./station-script.ts";

export const STATION_OUTPUT_PREFIX = "SF_STATION_JSON:";
export const STATION_TEMP_PREFIX = "SF_STATION_TEMP:";
export const STATION_CLEANUP_PREFIX = "SF_STATION_CLEANUP:";
export const DEFAULT_STATION_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_STATION_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 2_000;
const STATION_REMOTE_REQUEST_NAME_RE = /^sf-station-[0-9a-f]{32}\.json$/;

/** Per-op wall-clock defaults (initialize includes one-time profile dump + worker start wait). */
export const STATION_OP_TIMEOUTS_MS: Readonly<Record<StationOp, number>> = Object.freeze({
  probe: 60_000,
  initialize: 240_000,
  enqueue: 30_000,
  status: 30_000,
  fetch_outbox: 60_000,
  fetch_artifact: 60_000,
  ack: 30_000,
  remove_autostart: 30_000,
});

export interface OpenSshTransportLoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface OpenSshTransportOptions {
  readonly logger?: OpenSshTransportLoggerLike | null;
  /** Test seams (production never sets these). */
  readonly sshPath?: string;
  readonly scpPath?: string;
  readonly spawnImpl?: typeof nodeSpawn;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: string;
  readonly killGraceMs?: number;
  readonly localTempRoot?: string;
  readonly tempQueryTimeoutMs?: number;
  readonly scpTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  /** Test seam: replace the local temp-dir remover (default rmSync) to simulate cleanup failures. */
  readonly removeLocalDirImpl?: (dir: string) => void;
}

const ENV_ALLOW_EXACT: ReadonlySet<string> = new Set(
  [
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATH",
    "PATHEXT",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "COMMONPROGRAMFILES(X86)",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "TEMP",
    "TMP",
    "LOGONSERVER",
    "USERNAME",
    "USERDOMAIN",
    "COMPUTERNAME",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
  ].map((name) => name.toUpperCase()),
);

const ENV_DENY_SENSITIVE = /(DSH_|DEEPSEEK_|KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)/i;

/**
 * Allow-listed environment for the local ssh.exe/scp.exe. Keeps SystemRoot/PATH/USERPROFILE and
 * the SSH agent socket/pid so existing OpenSSH config & agent auth work, while dropping all DSH_*,
 * DEEPSEEK_*, *_API_KEY, TOKEN, SECRET, PASSWORD, CREDENTIAL and non-agent AUTH variables.
 */
export function buildOpenSshEnv(rawEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(rawEnv)) {
    if (typeof value !== "string") continue;
    const upper = name.toUpperCase();
    if (!ENV_ALLOW_EXACT.has(upper)) continue;
    if (ENV_DENY_SENSITIVE.test(upper)) continue;
    out[name] = value;
  }
  return out;
}

export function buildStationBootstrapEncodedCommand(): string {
  return Buffer.from(STATION_BOOTSTRAP_POWERSHELL, "utf16le").toString("base64");
}

export function buildStationTempQueryEncodedCommand(): string {
  return Buffer.from(STATION_TEMP_QUERY_POWERSHELL, "utf16le").toString("base64");
}

export function buildStationDeleteEncodedCommand(): string {
  return Buffer.from(STATION_DELETE_POWERSHELL, "utf16le").toString("base64");
}

export function getStationRemoteScript(): string {
  return STATION_REMOTE_POWERSHELL_SCRIPT;
}

/** @internal exported for unit tests */
export function getStationBootstrapLoaderText(): string {
  return STATION_BOOTSTRAP_POWERSHELL;
}

export interface ValidatedSshTarget {
  readonly nodeId: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
}

export function validateSshTarget(raw: StationTransportTarget): ValidatedSshTarget | null {
  if (!isPlainStationRecord(raw)) return null;
  const nodeId = typeof raw.nodeId === "string" ? raw.nodeId.trim() : "";
  if (nodeId.length === 0 || nodeId.length > 128 || /[\u0000-\u001f]/.test(nodeId)) return null;
  const host = normalizeRuntimeNodeHost(raw.host);
  if (!host.ok) return null;
  const user = normalizeRuntimeNodeSshUser(raw.sshUser);
  if (!user.ok) return null;
  const port = normalizeRuntimeNodePort(raw.port);
  if (!port.ok) return null;
  return { nodeId, host: host.value, sshUser: user.value, port: port.value };
}

/** Builds the fixed ssh.exe argv. All station-specific values are arguments, never shell text. */
export function buildOpenSshArgs(
  target: ValidatedSshTarget | StationTransportTarget,
  encodedCommand: string = buildStationBootstrapEncodedCommand(),
): string[] {
  return [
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
    String(target.port),
    "-l",
    target.sshUser,
    target.host,
    "powershell.exe",
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    encodedCommand,
  ];
}

/**
 * Builds the fixed scp.exe argv used to upload the unique request JSON to remote TEMP.
 * `-s` forces the SFTP protocol (no remote shell quoting of the path); `-o User=` plus a plain
 * host destination avoids user@host parsing; strict host-key checking is never relaxed.
 */
export function buildStationScpArgs(
  target: ValidatedSshTarget | StationTransportTarget,
  localFilePath: string,
  remoteFilePath: string,
): string[] {
  const host = String(target.host).includes(":") && !String(target.host).startsWith("[")
    ? `[${target.host}]`
    : String(target.host);
  return [
    "-s",
    "-q",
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
    "-o",
    `User=${target.sshUser}`,
    "-P",
    String(target.port),
    localFilePath,
    `${host}:${remoteFilePath}`,
  ];
}

/** Validate the remote TEMP directory reported by the tiny read-only query. */
export function validateRemoteTempDir(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return null;
  if (/[\u0000-\u001f\u007f"<>|?*]/.test(trimmed)) return null;
  if (!/^[A-Za-z]:[\\/]/.test(trimmed)) return null;
  const normalized = trimmed.replace(/\//g, "\\").replace(/\\+$/g, "");
  if (/^[A-Za-z]:$/.test(normalized)) return null;
  for (const seg of normalized.split("\\").slice(1)) {
    if (seg.length === 0 || seg === "." || seg === "..") return null;
  }
  return normalized;
}

/** True for the only remote request filenames this transport ever creates/references. */
export function isStationRemoteRequestPath(remotePath: unknown, remoteTempDir?: string): boolean {
  if (typeof remotePath !== "string" || remotePath.length > 400) return false;
  if (/[\u0000-\u001f\u007f"<>|?*]/.test(remotePath)) return false;
  if (!/^[A-Za-z]:[\\/]/.test(remotePath)) return false;
  const normalized = remotePath.replace(/\//g, "\\");
  const parts = normalized.split("\\");
  const name = parts[parts.length - 1] ?? "";
  if (!STATION_REMOTE_REQUEST_NAME_RE.test(name)) return false;
  for (const seg of parts.slice(1, -1)) {
    if (seg.length === 0 || seg === "." || seg === "..") return false;
  }
  if (remoteTempDir) {
    const dirNorm = validateRemoteTempDir(remoteTempDir);
    if (!dirNorm) return false;
    const parent = normalized.slice(0, normalized.length - name.length).replace(/\\+$/g, "");
    if (parent.toLowerCase() !== dirNorm.toLowerCase()) return false;
  }
  return true;
}

export function resolveOpenSshTool(toolName: "ssh.exe" | "scp.exe", env: NodeJS.ProcessEnv = process.env): string | null {
  const systemRoots = [env.SystemRoot, env.SYSTEMROOT, env.windir, env.WINDIR].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  for (const root of systemRoots) {
    const p = join(root.trim(), "System32", "OpenSSH", toolName);
    if (existsSync(p)) return p;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const p = join(trimmed, toolName);
    if (existsSync(p)) return p;
  }
  return null;
}

export function resolveOpenSshPath(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveOpenSshTool("ssh.exe", env);
}

const REMOTE_FAILURE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  STATION_WORKDIR_NOT_EMPTY: "工作目录非空且没有本系统的驻点标记，拒绝覆盖已有内容",
  STATION_WORKDIR_FOREIGN: "工作目录属于另一个驻点（nodeId 不一致）",
  STATION_PROFILE_NOT_MANAGED: "远端已有同名 profile 但不是本系统管理的 headless 驻点 profile，拒绝覆盖",
  STATION_PROFILE_INIT_FAILED: "远端创建专用 headless profile 失败",
  STATION_PROFILE_CHECK_FAILED: "远端专用 profile 的配置组合检查未通过",
  STATION_CREDENTIALS_MISSING: "远端 USERPROFILE\\.dsh\\.credentials.yaml 不存在；不会复制本机凭据，请先在远端准备模型凭据",
  STATION_CONFIG_MISSING: "远端驻点尚未初始化（缺少 station/config.json）",
  STATION_NODE_ID_MISMATCH: "远端驻点配置的 nodeId 不匹配",
  STATION_INBOX_CONFLICT: "远端 inbox 已有不同内容的任务文件，拒绝覆盖",
  STATION_WORKER_ASSET_INVALID: "构建产物中的 worker 资产为空或缺失",
  STATION_WORKER_HASH_MISMATCH: "worker 资产校验哈希不匹配",
  STATION_WORKER_INSTALL_FAILED: "远端 worker 安装失败",
  STATION_ERR: "远端驻点脚本返回错误",
  NEED_NODE_EXE: "未找到可用的远端 Node（需要 >= 24.22.3），可在驻点高级设置中手填 nodeExe",
  NEED_DSH_ENTRY: "未找到可用的远端 DSH 入口（0.3.0-rc.4 或 0.4.0-alpha.1），可在驻点高级设置中手填 dshEntry",
  INVALID_STATION_PROFILE_PATCH: "驻点 profile 补丁内容不合法",
  INVALID_STATION_CREDENTIALS_PATH: "远端凭据文件路径不是 USERPROFILE\\.dsh\\.credentials.yaml",
  INVALID_STATION_DSH_HOME: "驻点 DSH_HOME 必须是 <workDir>\\home",
  INVALID_ARTIFACT_PATH: "产物路径不合法（必须是 workspace 内的普通相对路径）",
  ARTIFACT_NOT_FOUND: "远端产物文件不存在",
  ARTIFACT_METADATA_MISMATCH: "远端产物大小与 outbox 元数据不一致",
  ARTIFACT_HASH_MISMATCH: "远端产物 sha256 与 outbox 元数据不一致",
  STATION_ARTIFACT_TOO_LARGE: "产物超过单文件回传上限（8 MiB）",
  INVALID_STATION_TASK: "入站任务 JSON 不合法",
  INVALID_STATION_TASK_ID: "任务标识不合法",
  INVALID_STATION_ID: "驻点标识不合法",
  INVALID_STATION_PROFILE: "远端 profile 名称不合法",
  INVALID_STATION_WORK_DIR: "工作目录不合法",
  OUTBOX_NOT_FOUND: "远端 outbox 不存在（结果可能尚未写出）",
  OUTBOX_ALREADY_ACKED: "远端 outbox 已被 ACK 归档",
  OUTBOX_TOO_LARGE: "远端 outbox 超过 32 MiB 协议上限，未自动丢弃",
  INVALID_OUTBOX_RANGE: "远端 outbox 分块范围不合法",
  INVALID_OUTBOX: "远端 outbox 结果格式不合法",
  STATION_INPUT_PATH_INVALID: "远端临时请求文件路径校验失败",
  STATION_INPUT_MISSING: "远端临时请求文件不存在（可能已被清理）",
  STATION_BOOTSTRAP_NO_SCRIPT: "远端引导缺少静态脚本",
});

function clipMessage(raw: unknown, max = 300): string {
  const text = typeof raw === "string" ? raw : raw === undefined || raw === null ? "" : String(raw);
  const clean = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function remoteFailure(codeRaw: unknown, messageRaw: unknown): StationTransportResult {
  const code =
    typeof codeRaw === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(codeRaw) ? codeRaw : "REMOTE_SCRIPT_ERROR";
  const known = REMOTE_FAILURE_MESSAGES[code];
  const fallback = clipMessage(messageRaw, 240);
  return transportFailure(code, known ?? (fallback ? `远端驻点操作失败：${fallback}` : "远端驻点操作失败"));
}

function transportStderrFailure(stderrText: string): StationTransportResult | null {
  const stderr = stderrText || "";
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No (?:ECDSA|ED25519|RSA) host key is known|Host key for .* has changed/i.test(stderr)) {
    return transportFailure(
      "SSH_HOST_KEY_UNVERIFIED",
      "尚未信任远端主机密钥。请先在本机终端手动 ssh 该主机确认指纹并写入 known_hosts；插件不会自动接受未知密钥，也不会写 ssh 配置。",
    );
  }
  if (/Permission denied|Authentication failed|Too many authentication failures|no such identity|Load key .*invalid format/i.test(stderr)) {
    return transportFailure(
      "SSH_AUTH_FAILED",
      "SSH 认证失败：请检查本机 OpenSSH 配置、密钥或 ssh-agent（插件不会读取或保存密钥）。",
    );
  }
  if (/Connection timed out|connect to host .* timed out|Operation timed out/i.test(stderr)) {
    return transportFailure("SSH_CONNECT_TIMEOUT", "连接远端 SSH 超时：请检查地址、端口与网络（如 Tailscale）。");
  }
  if (/Connection refused|Could not resolve hostname|No route to host|Network is unreachable|Name or service not known|Temporary failure in name resolution/i.test(stderr)) {
    return transportFailure("SSH_CONNECT_FAILED", "无法连接远端 SSH 服务：请检查地址、端口、网络与远端 sshd 是否在监听。");
  }
  if (/powershell(?:\.exe)?[^\r\n]*(?:not found|not recognized|No such file)|['"]?powershell(?:\.exe)?['"]?\s+(?:is not recognized|command not found)|command not found[^\r\n]*powershell/i.test(stderr)) {
    return transportFailure(
      "UNSUPPORTED_OS",
      "仅支持 Windows 远端：远端 SSH 会话未找到 Windows PowerShell（powershell.exe）。",
    );
  }
  return null;
}

function classifyStderrAndExit(exitCode: number | null, stderrText: string): StationTransportResult {
  const stderr = stderrText || "";
  if (exitCode === 127) {
    return transportFailure("UNSUPPORTED_OS", "仅支持 Windows 远端：远端 SSH 会话未找到 Windows PowerShell（powershell.exe）。");
  }
  const known = transportStderrFailure(stderr);
  if (known) return known;
  if (exitCode === 0) {
    return transportFailure(
      "REMOTE_SCRIPT_ERROR",
      "远端静态引导脚本未返回结果标记（可能被远端 shell 或安全策略拦截）",
    );
  }
  return transportFailure(
    "REMOTE_SCRIPT_ERROR",
    `远端 PowerShell 引导脚本执行失败（exit ${exitCode === null ? "null" : String(exitCode)}）`,
  );
}

function classifyScpFailure(exitCode: number | null, stderrText: string): StationTransportResult {
  const known = transportStderrFailure(stderrText || "");
  if (known) return known;
  if (exitCode === 127) {
    return transportFailure("UNSUPPORTED_OS", "仅支持 Windows 远端：远端 SFTP/SCP 子系统不可用。");
  }
  return transportFailure(
    "SSH_SCP_FAILED",
    `上传驻点临时请求文件失败（scp exit ${exitCode === null ? "null" : String(exitCode)}）`,
  );
}

function parseProtocol(stdoutText: string): StationTransportResult | null {
  const lines = stdoutText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]!;
    if (!line.startsWith(STATION_OUTPUT_PREFIX)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line.slice(STATION_OUTPUT_PREFIX.length));
    } catch {
      return transportFailure("REMOTE_SCRIPT_ERROR", "远端引导脚本返回了无法解析的结果标记");
    }
    if (!isPlainStationRecord(parsed)) {
      return transportFailure("REMOTE_SCRIPT_ERROR", "远端引导脚本返回的结果标记不是对象");
    }
    if (parsed.ok === true) {
      return transportOk("probe", parsed.data);
    }
    return remoteFailure(parsed.code, parsed.message);
  }
  return null;
}

interface RawRunOptions {
  readonly stdin: string | null;
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly maxStderrBytes?: number;
  readonly signal?: AbortSignal;
}

interface RawRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  readonly overflowed: boolean;
  readonly spawnError: Error | null;
}

export function createOpenSshTransport(options: OpenSshTransportOptions = {}): StationTransport {
  const logger = options.logger ?? null;
  const env = options.env ?? process.env;
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const platform = options.platform ?? process.platform;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  const localTempRoot = options.localTempRoot ?? tmpdir();
  const tempQueryTimeoutMs = options.tempQueryTimeoutMs ?? 15_000;
  const scpTimeoutMs = options.scpTimeoutMs ?? 30_000;
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? 5_000;
  /** Per-station serial tail: each call awaits the previous call's completion. */
  const tails = new Map<string, Promise<void>>();
  const remoteTempCache = new Map<string, string>();
  const pendingLocalCleanupDirs = new Set<string>();
  const removeLocalDirImpl =
    options.removeLocalDirImpl ??
    ((dir: string): void => {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 });
    });
  const encodedCommand = buildStationBootstrapEncodedCommand();
  const tempQueryEncoded = buildStationTempQueryEncodedCommand();
  const deleteEncoded = buildStationDeleteEncodedCommand();

  const logWarn = (text: string): void => {
    try {
      logger?.warn?.(`[dsh-superfish:station] ${text}`);
    } catch {
      /* logging must never break transport */
    }
  };

  /** Remove a local request temp dir; on failure retain it for a bounded retry on the next call. */
  function removeLocalDir(dir: string): boolean {
    try {
      removeLocalDirImpl(dir);
      pendingLocalCleanupDirs.delete(dir);
      return true;
    } catch (err) {
      pendingLocalCleanupDirs.add(dir);
      const code = (err as NodeJS.ErrnoException | null)?.code;
      logWarn(`local request temp cleanup failed (will retry): ${typeof code === "string" ? code : "unknown_error"}`);
      return false;
    }
  }

  function retryPendingLocalCleanups(): void {
    for (const dir of [...pendingLocalCleanupDirs]) removeLocalDir(dir);
  }

  function killTree(child: ChildProcess | null): void {
    if (!child) return;
    const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
    if (platform === "win32" && pid !== null) {
      try {
        const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? "";
        const taskkill = root ? join(root, "System32", "taskkill.exe") : "taskkill.exe";
        const tk = spawnImpl(taskkill, ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          shell: false,
        });
        tk.on("error", () => {});
      } catch {
        /* fall through to child.kill */
      }
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  async function spawnRaw(cmdPath: string, args: string[], run: RawRunOptions): Promise<RawRunResult> {
    if (run.signal?.aborted) {
      return { exitCode: null, stdout: "", stderr: "", timedOut: false, cancelled: true, overflowed: false, spawnError: null };
    }
    return await new Promise<RawRunResult>((resolve) => {
      let settled = false;
      let timedOut = false;
      let cancelled = false;
      let overflowed = false;
      let spawnError: Error | null = null;
      let stdoutChunks: Buffer[] = [];
      let stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let hardKillTimer: ReturnType<typeof setTimeout> | null = null;
      const maxStderrBytes = run.maxStderrBytes ?? MAX_STATION_STDERR_BYTES;
      let child: ChildProcess | null = null;

      const finish = (exitCode: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (hardKillTimer) clearTimeout(hardKillTimer);
        try {
          run.signal?.removeEventListener("abort", onAbort);
        } catch {
          /* ignore */
        }
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut,
          cancelled,
          overflowed,
          spawnError,
        });
        stdoutChunks = [];
        stderrChunks = [];
      };
      const terminate = (): void => {
        killTree(child);
        if (!hardKillTimer) {
          hardKillTimer = setTimeout(() => {
            finish(null);
          }, Math.max(200, killGraceMs));
          (hardKillTimer as { unref?: () => void }).unref?.();
        }
      };
      const onAbort = (): void => {
        cancelled = true;
        terminate();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, Math.max(1, Math.floor(run.timeoutMs)));
      (timer as { unref?: () => void }).unref?.();

      try {
        child = spawnImpl(cmdPath, args, {
          env: buildOpenSshEnv(env),
          shell: false,
          windowsHide: true,
          stdio: [run.stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
        });
      } catch (err) {
        spawnError = err instanceof Error ? err : new Error(String(err));
        finish(null);
        return;
      }

      if (run.signal) run.signal.addEventListener("abort", onAbort, { once: true });

      child.on("error", (err: Error) => {
        spawnError = err;
        finish(null);
      });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stdoutBytes += buf.length;
        if (stdoutBytes > run.maxOutputBytes) {
          overflowed = true;
          terminate();
          return;
        }
        stdoutChunks.push(buf);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (stderrBytes < maxStderrBytes) {
          const room = maxStderrBytes - stderrBytes;
          const slice = buf.length > room ? buf.subarray(0, room) : buf;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
      });
      child.on("close", (code: number | null) => {
        finish(code);
      });
      if (run.stdin !== null) {
        try {
          child.stdin?.on("error", () => {
            /* EPIPE when ssh exits early — classified on close */
          });
          child.stdin?.end(run.stdin, "utf8");
        } catch {
          /* timeout/close path classifies the failure */
        }
      }
    });
  }

  function rawFailureOrNull(raw: RawRunResult, timeoutMessage: string): StationTransportResult | null {
    if (raw.spawnError) {
      return transportFailure(
        "SSH_NOT_FOUND",
        `无法执行本机 OpenSSH 客户端：${clipMessage(raw.spawnError.message, 120)}`,
      );
    }
    if (raw.cancelled) return transportFailure("SSH_CANCELLED", "SSH 操作已取消");
    if (raw.timedOut) return transportFailure("SSH_TIMEOUT", timeoutMessage);
    if (raw.overflowed) return transportFailure("SSH_OUTPUT_OVERFLOW", "远端 SSH 输出超过允许上限，已终止并拒绝该结果");
    return null;
  }

  async function resolveRemoteTempDir(
    target: ValidatedSshTarget,
    sshPath: string,
    signal: AbortSignal | undefined,
  ): Promise<{ readonly ok: true; readonly dir: string } | { readonly ok: false; readonly failure: StationTransportResult }> {
    const key = `${target.host.toLowerCase()}|${target.sshUser.toLowerCase()}|${target.port}`;
    const cached = remoteTempCache.get(key);
    if (cached) return { ok: true, dir: cached };
    const raw = await spawnRaw(sshPath, buildOpenSshArgs(target, tempQueryEncoded), {
      stdin: "",
      timeoutMs: tempQueryTimeoutMs,
      maxOutputBytes: 64 * 1024,
      ...(signal ? { signal } : {}),
    });
    const rawFail = rawFailureOrNull(raw, "查询远端临时目录超时（SSH 未返回）");
    if (rawFail) return { ok: false, failure: rawFail };
    if (raw.exitCode === 0) {
      const lines = raw.stdout.split(/\r?\n/);
      let reported: string | null = null;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        if (lines[i]!.startsWith(STATION_TEMP_PREFIX)) {
          reported = lines[i]!.slice(STATION_TEMP_PREFIX.length);
          break;
        }
      }
      const dir = validateRemoteTempDir(reported);
      if (dir) {
        remoteTempCache.set(key, dir);
        return { ok: true, dir };
      }
      return {
        ok: false,
        failure: transportFailure("REMOTE_SCRIPT_ERROR", "远端未返回可用的 TEMP 临时目录（路径校验失败）"),
      };
    }
    return { ok: false, failure: classifyStderrAndExit(raw.exitCode, raw.stderr) };
  }

  async function cleanupRemoteRequest(
    target: ValidatedSshTarget,
    sshPath: string,
    remotePath: string,
  ): Promise<void> {
    try {
      if (!isStationRemoteRequestPath(remotePath)) return;
      const raw = await spawnRaw(sshPath, buildOpenSshArgs(target, deleteEncoded), {
        stdin: JSON.stringify({ deletePath: remotePath }),
        timeoutMs: cleanupTimeoutMs,
        maxOutputBytes: 32 * 1024,
        maxStderrBytes: 8 * 1024,
      });
      const confirmed = /SF_STATION_CLEANUP:(deleted|missing)/.test(raw.stdout || "");
      if (!confirmed) {
        logWarn(`remote request cleanup not confirmed (timedOut=${raw.timedOut} cancel=${raw.cancelled})`);
      }
    } catch {
      /* best effort only — the caller still returns the original failure */
    }
  }

  async function executeValidated(
    call: StationTransportCall,
    target: ValidatedSshTarget,
    sshPath: string,
  ): Promise<StationTransportResult> {
    const op = call.op;
    const timeoutMs =
      typeof call.options?.timeoutMs === "number" && Number.isFinite(call.options.timeoutMs) && call.options.timeoutMs > 0
        ? Math.floor(call.options.timeoutMs)
        : STATION_OP_TIMEOUTS_MS[op];
    const maxOutputBytes =
      typeof call.options?.maxOutputBytes === "number" && Number.isFinite(call.options.maxOutputBytes)
        ? Math.max(64 * 1024, Math.min(8 * 1024 * 1024, Math.floor(call.options.maxOutputBytes)))
        : DEFAULT_STATION_MAX_OUTPUT_BYTES;
    const signal = call.options?.signal;
    const startedAt = Date.now();
    const timeoutMessage =
      "远端 SSH 操作超时，已终止本机 ssh 进程树；未完成的任务保持原状态等待下轮幂等重试";

    if (signal?.aborted) return transportFailure("SSH_CANCELLED", "SSH 操作已取消");
    retryPendingLocalCleanups();

    const scpPath = options.scpPath ?? resolveOpenSshTool("scp.exe", env);
    if (!scpPath) {
      return transportFailure(
        "SSH_NOT_FOUND",
        "未找到本机 OpenSSH 客户端 scp.exe；请安装 Windows OpenSSH 客户端或将其加入 PATH。",
      );
    }

    // 1) remote TEMP (tiny static command, no stdin payload; cached per target identity)
    const tempRes = await resolveRemoteTempDir(target, sshPath, signal);
    if (!tempRes.ok) {
      if (!tempRes.failure.ok) logWarn(`${op} temp-dir query failed code=${tempRes.failure.code} node=${target.nodeId}`);
      return tempRes.failure;
    }
    const remoteDirSlash = tempRes.dir.replace(/\\/g, "/");
    const remoteName = `sf-station-${randomBytes(16).toString("hex")}.json`;
    const remotePath = `${remoteDirSlash}/${remoteName}`;
    if (!isStationRemoteRequestPath(remotePath, tempRes.dir)) {
      return transportFailure("REMOTE_SCRIPT_ERROR", "生成的远端临时请求路径未通过严格校验");
    }

    // 2) local unique request JSON (deleted immediately after scp / on any error)
    let localDir: string | null = null;
    let localFile: string | null = null;
    const removeLocal = (): void => {
      if (localDir) {
        const dir = localDir;
        localDir = null;
        localFile = null;
        removeLocalDir(dir);
      }
    };

    try {
      try {
        mkdirSync(localTempRoot, { recursive: true });
        localDir = mkdtempSync(join(localTempRoot, "sf-station-req-"));
        localFile = join(localDir, "request.json");
        const wire: Record<string, unknown> = {
          ...(call.payload ?? {}),
          op,
          stationScript: STATION_REMOTE_POWERSHELL_SCRIPT,
        };
        writeFileSync(localFile, JSON.stringify(wire), { encoding: "utf8", mode: 0o600, flag: "wx" });
      } catch (err) {
        removeLocal();
        return transportFailure(
          "STATION_LOCAL_TEMP_FAILED",
          `无法创建本地临时请求文件：${clipMessage(err instanceof Error ? err.message : String(err), 120)}`,
        );
      }

      // 3) upload via scp -s (same auth/config; strict host key; fixed argv; no shell)
      const scpRaw = await spawnRaw(scpPath, buildStationScpArgs(target, localFile, remotePath), {
        stdin: null,
        timeoutMs: scpTimeoutMs,
        maxOutputBytes: 256 * 1024,
        ...(signal ? { signal } : {}),
      });
      removeLocal();
      const scpRawFail = rawFailureOrNull(scpRaw, "上传驻点临时请求文件超时（SCP 未完成）");
      if (scpRawFail) {
        // Any scp failure may have left a partial/complete request file: attempt a bounded cleanup
        // of our own unique temp name, preserving the original failure even if cleanup fails.
        await cleanupRemoteRequest(target, sshPath, remotePath);
        logWarn(`${op} upload failed code=${scpRawFail.ok ? "?" : scpRawFail.code} node=${target.nodeId}`);
        return scpRawFail;
      }
      if (scpRaw.exitCode !== 0) {
        const scpFail = classifyScpFailure(scpRaw.exitCode, scpRaw.stderr);
        await cleanupRemoteRequest(target, sshPath, remotePath);
        logWarn(`${op} upload failed code=${scpFail.ok ? "?" : scpFail.code} node=${target.nodeId}`);
        return scpFail;
      }

      // 4) main call: ssh + tiny static loader, stdin only {inputPath} (<1 KB)
      let cleanupNeeded = true;
      try {
        const mainRaw = await spawnRaw(sshPath, buildOpenSshArgs(target, encodedCommand), {
          stdin: JSON.stringify({ inputPath: remotePath }),
          timeoutMs,
          maxOutputBytes,
          ...(signal ? { signal } : {}),
        });
        const mainRawFail = rawFailureOrNull(mainRaw, timeoutMessage);
        if (mainRawFail) {
          logWarn(`${op} failed code=${mainRawFail.ok ? "?" : mainRawFail.code} node=${target.nodeId} in ${Date.now() - startedAt}ms`);
          return mainRawFail;
        }
        const parsed = parseProtocol(mainRaw.stdout);
        if (parsed) {
          cleanupNeeded = false; // loader ran (its own finally already deleted the request file)
          if (parsed.ok) {
            return transportOk(op, parsed.data);
          }
          logWarn(`${op} failed code=${parsed.code} node=${target.nodeId} in ${Date.now() - startedAt}ms`);
          return parsed;
        }
        const failure = classifyStderrAndExit(mainRaw.exitCode, mainRaw.stderr);
        logWarn(`${op} failed code=${failure.ok ? "?" : failure.code} node=${target.nodeId} in ${Date.now() - startedAt}ms`);
        return failure;
      } finally {
        removeLocal();
        if (cleanupNeeded) {
          // Timeout / cancel / overflow / no-marker failure: the loader might never have run.
          await cleanupRemoteRequest(target, sshPath, remotePath);
        }
      }
    } finally {
      removeLocal();
    }
  }

  async function runUnlocked(call: StationTransportCall): Promise<StationTransportResult> {
    if (!call || typeof call !== "object") {
      return transportFailure("SSH_INVALID_TARGET", "无效的驻点调用参数");
    }
    if (!STATION_TRANSPORT_OPS.includes(call.op)) {
      return transportFailure("SSH_INVALID_TARGET", "未知的驻点操作");
    }
    const target = validateSshTarget(call.target);
    if (!target) return transportFailure("SSH_INVALID_TARGET", "驻点连接参数不合法（主机/账号/端口校验失败）");
    if (call.options?.signal?.aborted) {
      return transportFailure("SSH_CANCELLED", "SSH 操作已取消");
    }
    const sshPath = options.sshPath ?? resolveOpenSshPath(env);
    if (!sshPath || (options.sshPath === undefined && !existsSync(sshPath))) {
      return transportFailure(
        "SSH_NOT_FOUND",
        "未找到本机 OpenSSH 客户端 ssh.exe；请安装 Windows OpenSSH 客户端或将其加入 PATH。",
      );
    }
    return await executeValidated(call, target, sshPath);
  }

  return {
    call(call: StationTransportCall): Promise<StationTransportResult> {
      const key = call && call.target && typeof call.target.nodeId === "string" ? call.target.nodeId.trim() : "";
      if (!key) return runUnlocked(call);
      const prev = tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const done = new Promise<void>((resolveDone) => {
        release = resolveDone;
      });
      const next = prev.catch(() => {}).then(() => done);
      tails.set(key, next);
      return (async () => {
        await prev.catch(() => {});
        try {
          if (call.options?.signal?.aborted) {
            return transportFailure("SSH_CANCELLED", "SSH 操作已取消");
          }
          return await runUnlocked(call);
        } catch (err) {
          return transportFailure("REMOTE_SCRIPT_ERROR", `远端驻点 SSH 调用异常：${clipMessage(err instanceof Error ? err.message : String(err), 120)}`);
        } finally {
          release();
          if (tails.get(key) === next) tails.delete(key);
        }
      })();
    },
  };
}

/** @internal exported for unit tests only */
export function buildStationWirePayload(
  op: StationOp,
  payload: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...(payload ?? {}), op, stationScript: STATION_REMOTE_POWERSHELL_SCRIPT };
}

export type { StationTransportCallOptions };
export const _stationSshInternalsForTest = Object.freeze({
  parseProtocol,
  classifyStderrAndExit,
  classifyScpFailure,
  buildStationWirePayload,
});
