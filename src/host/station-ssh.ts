/**
 * Host-side OpenSSH transport for remote stations (`src/host/station-ssh.ts`).
 *
 * - Locates the Windows OpenSSH client (`%SystemRoot%\System32\OpenSSH\ssh.exe` first, then PATH);
 *   never writes ssh config / keys and never reads private key material.
 * - Spawns `ssh.exe` through `child_process.spawn` with `shell:false` and a fixed argv:
 *     -T -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15
 *     -o ServerAliveCountMax=2 -o StrictHostKeyChecking=yes -p <port> -l <user> <host>
 *     powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand <STATIC loader>
 *   Unknown host keys are rejected (StrictHostKeyChecking=yes, never accept-new).
 * - Every dynamic value (op, workDir, task prompt, paths, file bytes) is sent as one UTF-8 JSON
 *   document on the child's stdin. The -EncodedCommand argument is a compile-time static loader;
 *   the full static operation script is attached from the local compile-time constant
 *   `STATION_REMOTE_POWERSHELL_SCRIPT` inside that JSON (`stationScript`). Nothing from a task,
 *   message, model or remote host is ever interpolated into the remote command line or into the
 *   station script field.
 * - Environment passed to ssh.exe is a strict allow-list (SystemRoot/PATH/USERPROFILE/... plus SSH
 *   agent variables); DSH prefix, DEEPSEEK prefix, KEY/SECRET/TOKEN/PASSWORD/CREDENTIAL/AUTH names are dropped.
 * - stdout/stderr are bounded, wall-clock timeout + AbortSignal kill the process tree via
 *   taskkill.exe /T /F, and all failures are normalized to stable codes with short Chinese
 *   messages (raw stderr never reaches UI or the database).
 * - Calls for one station are serialized (single-flight queue) inside the transport as a second
 *   line of defence on top of the provisioner/relay per-station locks.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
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
  STATION_REMOTE_POWERSHELL_SCRIPT,
} from "./station-script.ts";

export const STATION_OUTPUT_PREFIX = "SF_STATION_JSON:";
export const DEFAULT_STATION_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_STATION_STDERR_BYTES = 64 * 1024;
const KILL_GRACE_MS = 2_000;

/** Per-op wall-clock defaults (initialize includes one-time profile dump + worker start wait). */
export const STATION_OP_TIMEOUTS_MS: Readonly<Record<StationOp, number>> = Object.freeze({
  probe: 60_000,
  initialize: 240_000,
  enqueue: 30_000,
  status: 30_000,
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
  readonly spawnImpl?: typeof nodeSpawn;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: string;
  readonly killGraceMs?: number;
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
 * Allow-listed environment for the local ssh.exe. Keeps SystemRoot/PATH/USERPROFILE and the SSH
 * agent socket/pid so existing OpenSSH config & agent auth work, while dropping all DSH_*,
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

export function getStationRemoteScript(): string {
  return STATION_REMOTE_POWERSHELL_SCRIPT;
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

export function resolveOpenSshPath(env: NodeJS.ProcessEnv = process.env): string | null {
  const systemRoots = [env.SystemRoot, env.SYSTEMROOT, env.windir, env.WINDIR].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  for (const root of systemRoots) {
    const p = join(root.trim(), "System32", "OpenSSH", "ssh.exe");
    if (existsSync(p)) return p;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, "");
    if (!trimmed) continue;
    const p = join(trimmed, "ssh.exe");
    if (existsSync(p)) return p;
  }
  return null;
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
  NEED_DSH_ENTRY: "未找到可用的远端 DSH 入口（0.3.0-rc.4），可在驻点高级设置中手填 dshEntry",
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

function classifyStderrAndExit(exitCode: number | null, stderrText: string): StationTransportResult {
  if (exitCode === 0) {
    return transportFailure(
      "REMOTE_SCRIPT_ERROR",
      "远端静态引导脚本未返回结果标记（可能被远端 shell 或安全策略拦截）",
    );
  }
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
  if (
    exitCode === 127
    || /powershell(?:\.exe)?[^\r\n]*(?:not found|not recognized|No such file)|['"]?powershell(?:\.exe)?['"]?\s+(?:is not recognized|command not found)|command not found[^\r\n]*powershell/i.test(stderr)
  ) {
    return transportFailure(
      "UNSUPPORTED_OS",
      "仅支持 Windows 远端：远端 SSH 会话未找到 Windows PowerShell（powershell.exe）。",
    );
  }
  return transportFailure(
    "REMOTE_SCRIPT_ERROR",
    `远端 PowerShell 引导脚本执行失败（exit ${exitCode === null ? "null" : String(exitCode)}）`,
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

interface RunningChild {
  readonly child: ChildProcess;
  readonly pid: number | null;
}

export function createOpenSshTransport(options: OpenSshTransportOptions = {}): StationTransport {
  const logger = options.logger ?? null;
  const env = options.env ?? process.env;
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const platform = options.platform ?? process.platform;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  /** Per-station serial tail: each call awaits the previous call's completion. */
  const tails = new Map<string, Promise<void>>();
  const encodedCommand = buildStationBootstrapEncodedCommand();

  const logWarn = (text: string): void => {
    try {
      logger?.warn?.(`[dsh-superfish:station] ${text}`);
    } catch {
      /* logging must never break transport */
    }
  };

  function killTree(child: ChildProcess): void {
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

    return await new Promise<StationTransportResult>((resolve) => {
      let settled = false;
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutChunks: Buffer[] = [];
      let stderrChunks: Buffer[] = [];
      let timedOut = false;
      let cancelled = false;
      let overflowed = false;
      let hardKillTimer: ReturnType<typeof setTimeout> | null = null;

      let child: ChildProcess;
      try {
        child = spawnImpl(sshPath, buildOpenSshArgs(target, encodedCommand), {
          env: buildOpenSshEnv(env),
          shell: false,
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err) {
        resolve(
          transportFailure(
            "SSH_NOT_FOUND",
            `无法启动本机 OpenSSH 客户端 ssh.exe：${clipMessage(err instanceof Error ? err.message : String(err), 120)}`,
          ),
        );
        return;
      }

      const finish = (result: StationTransportResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (hardKillTimer) clearTimeout(hardKillTimer);
        try {
          signal?.removeEventListener("abort", onAbort);
        } catch {
          /* ignore */
        }
        stdoutChunks = [];
        stderrChunks = [];
        const elapsed = Date.now() - startedAt;
        if (!result.ok) {
          logWarn(`${op} failed code=${result.code} node=${target.nodeId} in ${elapsed}ms`);
        }
        resolve(result);
      };

      const killAndFinish = (code: string, message: string): void => {
        if (settled) return;
        killTree(child);
        if (!hardKillTimer) {
          hardKillTimer = setTimeout(() => {
            finish(transportFailure(code, message));
          }, Math.max(200, killGraceMs));
          (hardKillTimer as { unref?: () => void }).unref?.();
        }
      };

      const onAbort = (): void => {
        cancelled = true;
        killAndFinish("SSH_CANCELLED", "SSH 操作已取消");
      };

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killAndFinish("SSH_TIMEOUT", "远端 SSH 操作超时，已终止本机 ssh 进程树；未完成的任务保持原状态等待下轮幂等重试");
      }, timeoutMs);
      (timer as { unref?: () => void }).unref?.();

      if (signal) {
        if (signal.aborted) {
          cancelled = true;
          finish(transportFailure("SSH_CANCELLED", "SSH 操作已取消"));
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      child.on("error", (err: Error) => {
        if (settled) return;
        finish(
          transportFailure(
            "SSH_NOT_FOUND",
            `无法执行本机 OpenSSH 客户端 ssh.exe：${clipMessage(err.message, 120)}`,
          ),
        );
      });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        stdoutBytes += buf.length;
        if (stdoutBytes > maxOutputBytes) {
          overflowed = true;
          killAndFinish("SSH_OUTPUT_OVERFLOW", "远端 SSH 输出超过允许上限，已终止并拒绝该结果");
          return;
        }
        stdoutChunks.push(buf);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        if (settled) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        if (stderrBytes < MAX_STATION_STDERR_BYTES) {
          const room = MAX_STATION_STDERR_BYTES - stderrBytes;
          const slice = buf.length > room ? buf.subarray(0, room) : buf;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        }
      });
      child.stdin?.on("error", () => {
        /* EPIPE when ssh exits early — classified on close */
      });
      child.on("close", (exitCode: number | null) => {
        if (settled) return;
        if (cancelled) {
          finish(transportFailure("SSH_CANCELLED", "SSH 操作已取消"));
          return;
        }
        if (overflowed) {
          finish(transportFailure("SSH_OUTPUT_OVERFLOW", "远端 SSH 输出超过允许上限，已终止并拒绝该结果"));
          return;
        }
        if (timedOut) {
          finish(transportFailure("SSH_TIMEOUT", "远端 SSH 操作超时，已终止本机 ssh 进程树；未完成的任务保持原状态等待下轮幂等重试"));
          return;
        }
        const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
        const stderrText = Buffer.concat(stderrChunks).toString("utf8");
        const parsed = parseProtocol(stdoutText);
        if (parsed) {
          if (parsed.ok) {
            finish(transportOk(op, parsed.data));
          } else {
            finish(parsed);
          }
          return;
        }
        finish(classifyStderrAndExit(exitCode, stderrText));
      });

      try {
        const wire: Record<string, unknown> = {
          ...(call.payload ?? {}),
          op,
          stationScript: STATION_REMOTE_POWERSHELL_SCRIPT,
        };
        child.stdin?.end(`${JSON.stringify(wire)}\n`, "utf8");
      } catch {
        /* the timeout/close path classifies the failure */
      }
    });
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
    if (!sshPath || !existsSync(sshPath)) {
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
  buildStationWirePayload,
});
