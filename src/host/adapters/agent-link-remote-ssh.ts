/**
 * Cross-device SSH transport for agent-link.
 *
 * Track 1 — remote bridge: a single persistent OpenSSH stdio channel carries newline-delimited
 * JSON-RPC to a generated runner planted in a unique remote temporary directory. The runner
 * loads a trusted factory module, exposes `handle(method, params)`, answers `__ping` and exits
 * after `__shutdown`. A local LinkDriver adapter forwards list/inspect/create/send/observe and
 * rewrites every returned target's `deviceId` to the outer remote scope; a request that has
 * already been flushed to stdin is never retried and is reported as uncertain when the link
 * breaks before a response arrives.
 *
 * Track 2 — isolated host access: a local loopback-only OpenSSH port forward (`127.0.0.1`) plus
 * a small fetch-based JSON client that adds a per-tunnel bearer token. When the trusted host
 * supplies a DSH process launch token (`webLaunchToken`), the tunnel first exchanges it at the
 * fixed same-origin loopback endpoint (`GET /?token=...`) for the official web session cookie;
 * business calls then carry that cookie alongside the bridge bearer. The two credentials stay
 * separate and are never placed in argv, remote files, logs, or error messages. A failed, stale,
 * or rejected login fails closed and business requests are never replayed automatically.
 *
 * Remote factory contract (the module deployed as `factory.mjs` by a caller):
 *   export createDriverHandler(config) // async or sync
 *     -> { handle(method, params) } | ((method, params) => result | Promise<result>)
 * `config` is `{ factoryModulePath, sessionToken }`. Reserved methods `__ping` and `__shutdown`
 * are answered by the runner itself. Handler errors may carry a string `code`.
 *
 * RPC params shapes sent by {@link createRemoteSshLinkDriver}:
 *   driver.list    { scope, query, bridgeKey }
 *   driver.inspect { scope, nativeId, bridgeKey }
 *   driver.create  { scope, input, bridgeKey }
 *   driver.send    { scope, input, bridgeKey }   // input is forwarded unchanged
 *   driver.observe { scope, nativeId, bridgeKey }
 *
 * Security: every ssh/scp spawn uses `shell:false`, `windowsHide:true` and the allow-listed
 * environment from `buildOpenSshEnv`; remote absolute paths are validated before being quoted;
 * temporary directories are only removed after strict name and non-reparse-point verification.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../../shared/agent-link.ts";
import {
  buildOpenSshArgs,
  buildOpenSshEnv,
  buildStationScpArgs,
  buildStationTempQueryEncodedCommand,
  resolveOpenSshPath,
  resolveOpenSshTool,
  validateRemoteTempDir,
  validateSshTarget,
  type ValidatedSshTarget,
} from "../station-ssh.ts";

const LOCAL_LINK_DIR_NAME_RE = /^sf-link-ssh-[A-Za-z0-9]{6,24}$/;
const REMOTE_LINK_DIR_NAME_RE = /^SF_LINK_[A-Za-z0-9]{8,32}$/;
/** Characters that must never reach a remote shell or a single-quoted PowerShell literal. */
const REMOTE_PATH_FORBIDDEN_RE = /[\u0000-\u001f\u007f"'%!&|^<>$`\[\]]/;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_STDERR_LIMIT_BYTES = 4 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_SCP_TIMEOUT_MS = 30_000;
const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;
const DEFAULT_CLOSE_GRACE_MS = 1_500;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 2_000;
const DEFAULT_TUNNEL_TIMEOUT_MS = 30_000;
const DEFAULT_WEB_LOGIN_TIMEOUT_MS = 10_000;
const WEB_LAUNCH_TOKEN_RE = /^[A-Za-z0-9_-]{1,4096}$/;
const DSH_AUTH_COOKIE_RE = /^dsh-auth-[A-Za-z0-9_-]{43}$/;
const DSH_COOKIE_CLOCK_SKEW_MS = 5 * 60_000;
const MAX_FACTORY_FILE_BYTES = 16 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const RESULT_STATUSES: ReadonlySet<string> = new Set(["completed", "accepted", "uncertain", "rejected"]);
const CHECK_STATUSES: ReadonlySet<string> = new Set([
  "deleted",
  "archived",
  "busy",
  "auth",
  "offline",
  "mismatch",
  "unknown",
  "unsupported",
]);

/** A remote SSH destination, structurally identical to the station transport target. */
export interface RemoteSshTarget {
  readonly nodeId: string;
  readonly host: string;
  readonly sshUser: string;
  readonly port: number;
}

export interface RemoteBridgeCallOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /**
   * Local-only, in-process dispatch guard for the final stdin write. Omitted keeps legacy
   * callers compatible; any other value must be a function returning literal true. It is
   * never serialized into the JSON-RPC line and never supplied by the remote endpoint.
   */
  readonly authorizeDispatch?: () => boolean;
}

/**
 * Failure raised by bridge calls. `sent` is true as soon as the whole request line has been
 * handed to the stdin writable stream (including while its write callback is still pending),
 * or conservatively when the child link dies with a request still pending. It is false only
 * when the request was definitely never written (for example the stream was closed, the write
 * rejected synchronously, or a pre-write check failed); callers must not resend `sent` requests.
 */
export class RemoteBridgeCallError extends Error {
  readonly code: string;
  readonly sent: boolean;

  constructor(code: string, message: string, options: { readonly sent?: boolean; readonly cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "RemoteBridgeCallError";
    this.code = code;
    this.sent = options.sent === true;
  }
}

/** The live JSON-lines channel. `ready` settles after the runner's first protocol line. */
export interface RemoteBridgeSession {
  readonly ready: Promise<void>;
  readonly remoteTempRoot?: string;
  readonly remoteDir?: string;
  readonly localDir?: string;
  call(method: string, params?: unknown, opts?: RemoteBridgeCallOptions): Promise<unknown>;
  /** Bounded, token-redacted tail of the child's stderr (diagnostics only). */
  getStderr(): string;
  close(): Promise<void>;
}

export interface StartRemoteSshBridgeOptions {
  readonly target: RemoteSshTarget;
  readonly remoteNodeExe: string;
  /** Base directory for the unique local staging directory (alias of localTempRoot). */
  readonly localRunnerDir?: string;
  readonly localTempRoot?: string;
  /** Absolute path of the factory module as seen on the remote machine. */
  readonly factoryModulePath?: string;
  /** When set, upload this local file as the remote `factory.mjs` instead of using factoryModulePath. */
  readonly localFactoryModuleFile?: string;
  /** Inline factory module source uploaded as remote `factory.mjs` (alternative to a local file). */
  readonly localFactoryModuleSource?: string;
  /**
   * Additional trusted local files uploaded below the unique remote session directory.
   * `remoteRelativePath` must be a safe relative path (for example `mod/src/host/x.ts`).
   */
  readonly extraLocalFiles?: ReadonlyArray<{
    readonly localPath?: string;
    readonly remoteRelativePath: string;
    /** Inline already-prepared source bytes; wins over localPath when present. */
    readonly sourceText?: string;
  }>;
  /** Additional non-secret configuration merged into remote `config.json`. */
  readonly extraConfig?: Readonly<Record<string, unknown>>;
  readonly sessionToken?: string;
  readonly sshToolPath?: string;
  readonly scpToolPath?: string;
  readonly spawnImpl?: typeof nodeSpawn;
  readonly connectTimeoutMs?: number;
  readonly callTimeoutMs?: number;
  readonly scpTimeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly onWarning?: (message: string) => void;
}

export interface BridgeChildSessionOptions {
  readonly sessionToken?: string;
  readonly remoteTempRoot?: string;
  readonly remoteDir?: string;
  readonly localDir?: string;
  readonly localTempRoot?: string;
  readonly cleanupRemote?: (remoteDir: string, remoteTempRoot: string) => Promise<void> | void;
  readonly cleanupLocal?: (localDir: string) => void;
  readonly onWarning?: (message: string) => void;
  readonly callTimeoutMs?: number;
  readonly maxLineBytes?: number;
  readonly stderrLimitBytes?: number;
  readonly shutdownTimeoutMs?: number;
  readonly closeGraceMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly platform?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly spawnImpl?: typeof nodeSpawn;
}

export interface RemoteSshLinkSession {
  call(method: string, params?: unknown, opts?: RemoteBridgeCallOptions): Promise<unknown>;
  close?: () => Promise<void> | void;
}

export interface RemoteSshLinkDriverOptions {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  readonly session: RemoteSshLinkSession;
  readonly bridgeKey?: string;
  /** Defaults to false: a driver only closes its underlying session when explicitly asked. */
  readonly closeSessionOnClose?: boolean;
}

export interface SshTunnelCallOptions {
  readonly timeoutMs?: number;
  readonly method?: string;
}

export interface StartSshLocalTunnelOptions {
  readonly target: RemoteSshTarget;
  readonly remotePort: number;
  readonly localPort?: number;
  readonly token: string;
  /**
   * DSH process launch token supplied only by the trusted host. When present, the tunnel
   * exchanges it at `http://127.0.0.1:<localPort>/?token=...` for the official same-origin
   * session cookie before returning. Never forwarded to ssh argv, files, logs, or errors.
   */
  readonly webLaunchToken?: string;
  /** Bound for the official login exchange; defaults to 10 seconds. */
  readonly webLoginTimeoutMs?: number;
  readonly sshToolPath?: string;
  readonly spawnImpl?: typeof nodeSpawn;
  readonly localConnectTimeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SshLocalTunnel {
  readonly localPort: number;
  readonly baseUrl: string;
  /**
   * Calls the isolated host through the loopback forward with the tunnel's bearer token.
   * `method` defaults to GET when `body` is undefined and POST otherwise. Redirects are refused;
   * the response body is read up to 16 MiB and parsed as JSON. When a web launch token was
   * supplied, a fresh session cookie accompanies the bearer as a separate `Cookie` header; an
   * expired, revoked, or rejected login raises {@link SshTunnelLoginError} without sending or
   * replaying business traffic. All fetch-level, timeout and non-2xx failures raise
   * {@link SshTunnelCallError} with `sent: true`; POST is never retried.
   */
  callJson<T = unknown>(pathname: string, body?: unknown, opts?: SshTunnelCallOptions): Promise<T>;
  close(): Promise<void>;
}

/** Client-side tunnel failure. Every fetch-level failure is conservatively marked `sent: true`. */
export class SshTunnelCallError extends Error {
  readonly status?: number;
  readonly sent: true = true;
  readonly code: string;

  constructor(message: string, options: { readonly status?: number; readonly code: string; readonly cause?: unknown }) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "SshTunnelCallError";
    this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
  }
}

/**
 * Pre-flight official web-login failure. Nothing was sent on the business channel when this is
 * raised, so `sent` is always false. Messages never contain the launch token, the tokenized
 * exchange URL, or any session cookie value.
 */
export class SshTunnelLoginError extends Error {
  readonly status?: number;
  readonly sent: false = false;
  readonly code: string;

  constructor(message: string, options: { readonly status?: number; readonly code: string }) {
    super(message);
    this.name = "SshTunnelLoginError";
    this.code = options.code;
    if (options.status !== undefined) this.status = options.status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Local-only dispatch guard. Omitted (undefined) preserves direct callers; any other value
 * must be a function returning the literal boolean true. Throws, non-boolean values, async
 * values and non-functions are refused, and a returned rejected promise is consumed.
 */
function dispatchAuthorized(authorizeDispatch: unknown): boolean {
  if (authorizeDispatch === undefined) return true;
  if (typeof authorizeDispatch !== "function") return false;
  let verdict: unknown;
  try {
    verdict = (authorizeDispatch as () => unknown)();
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict !== null && (typeof verdict === "object" || typeof verdict === "function")) {
    try {
      void Promise.resolve(verdict).catch(() => {});
    } catch {
      /* a hostile thenable getter cannot escape the refused dispatch */
    }
  }
  return false;
}

function createPreSubmitRefusal(): Error {
  return Object.assign(new Error("AUTHORIZATION_UNVERIFIED"), {
    name: "LinkCreateRefused",
    code: "AUTHORIZATION_UNVERIFIED",
    preSubmit: true,
    sent: false,
  });
}

function normalizeTimeout(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.max(1, Math.floor(value));
  return fallback;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join("[redacted]");
}

function clipText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function errorCodeOf(error: unknown): string {
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  return /^[A-Za-z0-9_.:-]{1,40}$/.test(code) ? code : "UNEXPECTED";
}

function requireTarget(raw: unknown): ValidatedSshTarget {
  const target = validateSshTarget(raw as RemoteSshTarget);
  if (!target) throw new RangeError("远端 SSH 目标参数不合法");
  return target;
}

function assertPort(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`${label} 必须是 1 到 65535 的整数`);
  }
  return value;
}

/** Strict remote Windows absolute path: drive-rooted, short, free of shell/PS metacharacters. */
function assertRemoteAbsolutePath(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 240) {
    throw new RangeError(`${label} 必须是有效的远端绝对路径`);
  }
  if (!/^[A-Za-z]:[\\/]/.test(raw)) throw new RangeError(`${label} 必须使用盘符绝对路径`);
  if (REMOTE_PATH_FORBIDDEN_RE.test(raw)) throw new RangeError(`${label} 包含不允许的字符`);
  return raw;
}

function isRemoteLinkDir(dir: string, remoteTempRoot: string): boolean {
  const normDir = dir.replace(/\//g, "\\").replace(/\\+$/g, "");
  const normRoot = remoteTempRoot.replace(/\//g, "\\").replace(/\\+$/g, "");
  if (normDir.length <= normRoot.length + 1) return false;
  if (!normDir.toLowerCase().startsWith(`${normRoot.toLowerCase()}\\`)) return false;
  const leaf = normDir.slice(normRoot.length + 1);
  return REMOTE_LINK_DIR_NAME_RE.test(leaf) && !leaf.includes("\\");
}

function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

function psQuote(value: string): string {
  if (value.includes("'") || /[\u0000-\u001f\u007f]/.test(value)) throw new RangeError("远端路径不能用于脚本");
  return `'${value}'`;
}

/** Pure argv builder for the persistent stdio bridge. Each remote argument is one argv element. */
export function buildSshStdioArgs(
  target: RemoteSshTarget,
  remoteNodeExe: string,
  remoteScriptPath: string,
  remoteConfigPath: string,
): string[] {
  const validated = requireTarget(target);
  const nodeExe = assertRemoteAbsolutePath(remoteNodeExe, "remoteNodeExe");
  const scriptPath = assertRemoteAbsolutePath(remoteScriptPath, "remoteScriptPath");
  const configPath = assertRemoteAbsolutePath(remoteConfigPath, "remoteConfigPath");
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
    String(validated.port),
    "-l",
    validated.sshUser,
    validated.host,
    "--",
    `"${nodeExe}"`,
    `"${scriptPath}"`,
    `"${configPath}"`,
  ];
}

/** Pure argv builder for the loopback-only local port forward (127.0.0.1 on both ends). */
export function buildSshTunnelArgs(target: RemoteSshTarget, localPort: number, remotePort: number): string[] {
  const validated = requireTarget(target);
  const local = assertPort(localPort, "localPort");
  const remote = assertPort(remotePort, "remotePort");
  return [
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
    String(validated.port),
    "-l",
    validated.sshUser,
    validated.host,
    "-L",
    `127.0.0.1:${local}:127.0.0.1:${remote}`,
  ];
}

/* ------------------------------------------------------------------------------------------------
 * Remote runner (generated self-contained ESM; no drive paths and no embedded secrets)
 * ---------------------------------------------------------------------------------------------- */

const REMOTE_RUNNER_SCRIPT = `import { readFileSync, writeSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

const NEWLINE = String.fromCharCode(10);
const scriptDir = dirname(fileURLToPath(import.meta.url));
const configPath = process.argv[2] ? process.argv[2] : join(scriptDir, "config.json");
const config = JSON.parse(readFileSync(configPath, "utf8"));
const sessionToken = typeof config.sessionToken === "string" ? config.sessionToken : "";

console.log = (...args) => { console.error(...args); };
console.info = console.log;
console.debug = console.log;

function redact(value) {
  const text = typeof value === "string" ? value : String(value);
  return sessionToken.length > 0 ? text.split(sessionToken).join("[redacted]") : text;
}

function clip(value, max) {
  const text = redact(value);
  return text.length > max ? text.slice(0, max) : text;
}

function describeError(error) {
  let code = "HANDLER_ERROR";
  let message = "";
  if (error && typeof error === "object") {
    if (typeof error.code === "string" && error.code.length <= 80) code = error.code;
    if (typeof error.message === "string") message = error.message;
    else message = String(error);
  } else {
    message = String(error);
  }
  return { code: clip(code, 80), message: clip(message, 500) };
}

function writeLine(value) {
  const data = Buffer.from(JSON.stringify(value) + NEWLINE, "utf8");
  let offset = 0;
  while (offset < data.length) offset += writeSync(1, data, offset, data.length - offset);
}

let handle = null;
let disposeHandler = null;
try {
  if (typeof config.factoryModulePath !== "string" || !isAbsolute(config.factoryModulePath)) {
    throw new Error("factoryModulePath 必须是绝对路径");
  }
  const loaded = await import(pathToFileURL(config.factoryModulePath).href);
  let creator = null;
  if (loaded && typeof loaded.createDriverHandler === "function") creator = loaded.createDriverHandler;
  else if (loaded && loaded.default && typeof loaded.default.createDriverHandler === "function") creator = loaded.default.createDriverHandler;
  if (!creator) throw new Error("工厂模块缺少 createDriverHandler");
  const created = await creator({ ...config });
  if (typeof created === "function") handle = created;
  else if (created && typeof created.handle === "function") {
    handle = created.handle.bind(created);
    if (typeof created.dispose === "function") disposeHandler = created.dispose.bind(created);
  }
  else throw new Error("工厂返回值缺少 handle");
} catch (error) {
  const detail = describeError(error);
  process.stderr.write("runner start failed: " + detail.code + " " + detail.message + NEWLINE);
  writeLine({ type: "fatal", error: detail });
  process.exit(1);
}

const DISPOSE_TIMEOUT_MS = 800;
const INFLIGHT_DRAIN_TIMEOUT_MS = 500;
const inflight = new Set();
let closing = false;
let disposePromise = null;

function runDisposeOnce() {
  if (disposePromise) return disposePromise;
  if (typeof disposeHandler !== "function") {
    disposePromise = Promise.resolve();
    return disposePromise;
  }
  const handler = disposeHandler;
  disposePromise = Promise.resolve().then(function () { return handler(); }).catch(function () {});
  return disposePromise;
}

function boundedWait(promise, ms) {
  return new Promise(function (resolveWait) {
    let done = false;
    const timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolveWait(false);
    }, ms);
    Promise.resolve(promise).then(function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveWait(true);
    }, function () {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

async function dispatch(request) {
  const id = request.id;
  const method = request.method;
  if (method === "__ping") {
    writeLine({ id, ok: true, result: { pong: true } });
    return;
  }
  if (method === "__shutdown") {
    closing = true;
    await boundedWait(runDisposeOnce(), DISPOSE_TIMEOUT_MS);
    writeLine({ id, ok: true, result: { shutdown: true } });
    process.exit(0);
  }
  try {
    const result = await handle(method, request.params);
    writeLine({ id, ok: true, result: result === undefined ? null : result });
  } catch (error) {
    writeLine({ id, ok: false, error: describeError(error) });
  }
}

function onLine(line) {
  const text = line.trim();
  if (text.length === 0) return;
  let request = null;
  try {
    request = JSON.parse(text);
  } catch (error) {
    writeLine({ id: null, ok: false, error: { code: "INVALID_JSON", message: "请求不是合法 JSON" } });
    return;
  }
  if (!request || typeof request !== "object" || Array.isArray(request) || typeof request.method !== "string" || request.method.length === 0 || !("id" in request)) {
    writeLine({ id: request && typeof request === "object" && "id" in request ? request.id : null, ok: false, error: { code: "INVALID_REQUEST", message: "请求格式不合法" } });
    return;
  }
  if (request.method === "__ping" || request.method === "__shutdown") {
    void dispatch(request);
    return;
  }
  if (closing) return;
  const task = dispatch(request);
  inflight.add(task);
  task.then(() => inflight.delete(task), () => inflight.delete(task));
}

writeLine({ type: "ready", protocol: 1 });

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
reader.on("line", onLine);
reader.on("close", () => {
  if (closing) return;
  closing = true;
  const drain = Promise.allSettled(Array.from(inflight));
  Promise.all([
    boundedWait(drain, INFLIGHT_DRAIN_TIMEOUT_MS),
    boundedWait(runDisposeOnce(), DISPOSE_TIMEOUT_MS)
  ]).then(function () { process.exit(0); });
});
`;

/** Returns the self-contained ESM source of the remote runner (only Node built-in imports). */
export function buildRemoteRunnerScript(): string {
  return REMOTE_RUNNER_SCRIPT;
}

/* ------------------------------------------------------------------------------------------------
 * PowerShell control scripts (only validated paths are embedded; every script re-checks the shape)
 * ---------------------------------------------------------------------------------------------- */

function remoteDirCheckLines(remoteDir: string, remoteTempRoot: string): string[] {
  const rootLiteral = psQuote(remoteTempRoot.replace(/\//g, "\\").replace(/\\+$/g, ""));
  const dirLiteral = psQuote(remoteDir.replace(/\//g, "\\").replace(/\\+$/g, ""));
  return [
    `  $rootNorm = ${rootLiteral}`,
    `  $dirRaw = ${dirLiteral}`,
    "  $full = [IO.Path]::GetFullPath($dirRaw).TrimEnd('\\')",
    "  $rootFull = [IO.Path]::GetFullPath($rootNorm).TrimEnd('\\')",
    "  if (-not $full.StartsWith($rootFull + '\\', [StringComparison]::OrdinalIgnoreCase)) { throw 'outside root' }",
    "  $leaf = $full.Substring($rootFull.Length + 1)",
    "  if (-not $leaf.StartsWith('SF_LINK_', [StringComparison]::Ordinal)) { throw 'bad prefix' }",
    "  $suffix = $leaf.Substring(8)",
    "  if ($suffix.Length -lt 8 -or $suffix.Length -gt 32) { throw 'bad length' }",
    "  if ($suffix -notmatch '^[A-Za-z0-9]+$') { throw 'bad name' }",
  ];
}

function buildRemoteCreateDirScript(remoteDir: string, remoteTempRoot: string): string {
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    "try {",
    ...remoteDirCheckLines(remoteDir, remoteTempRoot),
    "  if (Test-Path -LiteralPath $full) { throw 'already exists' }",
    "  New-Item -ItemType Directory -Path $full -ErrorAction Stop | Out-Null",
    "  $item = Get-Item -LiteralPath $full -Force",
    "  if (-not $item.PSIsContainer) { throw 'not a directory' }",
    "  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    "  [Console]::Out.WriteLine('SF_LINK_DIR_OK')",
    "} catch { [Console]::Out.WriteLine('SF_LINK_DIR_FAILED'); exit 1 }",
  ].join("\n");
}

function buildRemoteVerifyUploadScript(
  remoteDir: string,
  remoteTempRoot: string,
  fileNames: readonly string[],
): string {
  const files = fileNames.map((name) => {
    const segments = name.replace(/\\/g, "/").split("/");
    if (segments.length === 0) throw new RangeError("远端文件名不合法");
    for (const segment of segments) {
      if (!/^[A-Za-z0-9._-]+$/.test(segment) || segment === "." || segment === "..") {
        throw new RangeError("远端文件名不合法");
      }
    }
    return psQuote(segments.join("\\"));
  }).join(", ");
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    "try {",
    ...remoteDirCheckLines(remoteDir, remoteTempRoot),
    "  $item = Get-Item -LiteralPath $full -Force",
    "  if (-not $item.PSIsContainer) { throw 'not a directory' }",
    "  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    `  $rels = @(${files})`,
    "  foreach ($rel in $rels) {",
    "    $f = [IO.Path]::GetFullPath((Join-Path -Path $full -ChildPath $rel))",
    "    if (-not $f.StartsWith($full + '\\', [StringComparison]::OrdinalIgnoreCase)) { throw 'outside root' }",
    "    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw 'missing file' }",
    "    $fi = Get-Item -LiteralPath $f -Force",
    "    if (($fi.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    "    if ($fi.Length -le 0) { throw 'empty file' }",
    "  }",
    "  [Console]::Out.WriteLine('SF_LINK_UPLOAD_OK')",
    "} catch { [Console]::Out.WriteLine('SF_LINK_UPLOAD_FAILED'); exit 1 }",
  ].join("\n");
}

const REMOTE_RELATIVE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;
const RESERVED_REMOTE_FILE_NAMES: ReadonlySet<string> = new Set(["runner.mjs", "config.json", "factory.mjs"]);

/**
 * Normalizes a caller-supplied path relative to the unique remote session directory.
 * Absolute paths, drive prefixes, traversal segments and reserved top-level names are rejected.
 */
function normalizeRemoteRelativePath(raw: unknown): { readonly relative: string; readonly segments: readonly string[] } {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 240) throw new RangeError("远端相对路径不合法");
  if (/^[A-Za-z]:/.test(raw) || raw.startsWith("/") || raw.startsWith("\\")) {
    throw new RangeError("远端相对路径必须是相对路径");
  }
  const segments = raw.replace(/\\/g, "/").split("/");
  if (segments.length === 0) throw new RangeError("远端相对路径不合法");
  for (const segment of segments) {
    if (!REMOTE_RELATIVE_SEGMENT_RE.test(segment) || segment === "." || segment === "..") {
      throw new RangeError("远端相对路径不合法");
    }
  }
  if (segments.length === 1 && RESERVED_REMOTE_FILE_NAMES.has((segments[0] as string).toLowerCase())) {
    throw new RangeError("远端相对路径不能覆盖保留文件");
  }
  return { relative: segments.join("/"), segments };
}

function buildRemoteCreateSubdirsScript(
  remoteDir: string,
  remoteTempRoot: string,
  relativeSegments: readonly (readonly string[])[],
): string {
  const uniqueDirs = new Set<string>();
  for (const segments of relativeSegments) {
    let relative = "";
    for (let index = 0; index < segments.length - 1; index += 1) {
      relative = relative.length === 0 ? (segments[index] as string) : `${relative}\\${segments[index] as string}`;
      uniqueDirs.add(relative);
    }
  }
  const dirs = [...uniqueDirs].map((dir) => psQuote(dir)).join(", ");
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    "try {",
    ...remoteDirCheckLines(remoteDir, remoteTempRoot),
    "  $item = Get-Item -LiteralPath $full -Force",
    "  if (-not $item.PSIsContainer) { throw 'not a directory' }",
    "  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    `  $rels = @(${dirs})`,
    "  foreach ($rel in $rels) {",
    "    $d = [IO.Path]::GetFullPath((Join-Path -Path $full -ChildPath $rel))",
    "    if (-not $d.StartsWith($full + '\\', [StringComparison]::OrdinalIgnoreCase)) { throw 'outside root' }",
    "    if (Test-Path -LiteralPath $d) {",
    "      $di = Get-Item -LiteralPath $d -Force",
    "      if (-not $di.PSIsContainer) { throw 'not a directory' }",
    "      if (($di.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    "    } else {",
    "      New-Item -ItemType Directory -Path $d -Force -ErrorAction Stop | Out-Null",
    "      $di = Get-Item -LiteralPath $d -Force",
    "      if (-not $di.PSIsContainer) { throw 'not a directory' }",
    "      if (($di.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse point' }",
    "    }",
    "  }",
    "  [Console]::Out.WriteLine('SF_LINK_DIRS_OK')",
    "} catch { [Console]::Out.WriteLine('SF_LINK_DIRS_FAILED'); exit 1 }",
  ].join("\n");
}

function buildRemoteCleanupScript(remoteDir: string, remoteTempRoot: string): string {
  return [
    "$ProgressPreference='SilentlyContinue'",
    "$ErrorActionPreference='Stop'",
    "try {",
    ...remoteDirCheckLines(remoteDir, remoteTempRoot),
    "  if (-not (Test-Path -LiteralPath $full)) { [Console]::Out.WriteLine('SF_LINK_CLEANUP:missing'); exit 0 }",
    "  $item = Get-Item -LiteralPath $full -Force",
    "  if (-not $item.PSIsContainer) { [Console]::Out.WriteLine('SF_LINK_CLEANUP:refused'); exit 0 }",
    "  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { [Console]::Out.WriteLine('SF_LINK_CLEANUP:refused'); exit 0 }",
    "  $pending = New-Object System.Collections.Stack",
    "  $pending.Push($full)",
    "  $bad = $false",
    "  while ($pending.Count -gt 0 -and -not $bad) {",
    "    $dir = [string]$pending.Pop()",
    "    $children = @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction Stop)",
    "    foreach ($c in $children) {",
    "      if (($c.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { $bad = $true; break }",
    "      if ($c.PSIsContainer) { $pending.Push($c.FullName) }",
    "    }",
    "  }",
    "  if ($bad) { [Console]::Out.WriteLine('SF_LINK_CLEANUP:refused'); exit 0 }",
    "  Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction Stop",
    "  if (Test-Path -LiteralPath $full) { [Console]::Out.WriteLine('SF_LINK_CLEANUP:failed'); exit 1 }",
    "  [Console]::Out.WriteLine('SF_LINK_CLEANUP:ok')",
    "} catch { [Console]::Out.WriteLine('SF_LINK_CLEANUP:failed'); exit 1 }",
  ].join("\n");
}

/* ------------------------------------------------------------------------------------------------
 * Local temporary directory verification / removal
 * ---------------------------------------------------------------------------------------------- */

function assertNoLinksBelow(root: string): void {
  const pending: string[] = [root];
  while (pending.length > 0) {
    const current = pending.pop() as string;
    const names = readdirSync(current);
    for (const name of names) {
      const child = join(current, name);
      const stat = lstatSync(child);
      if (stat.isSymbolicLink()) throw new Error("临时目录包含链接，拒绝继续删除");
      if (stat.isDirectory()) pending.push(child);
    }
  }
}

/**
 * Removes a local staging directory created by this module. Refuses anything that is not a
 * direct `sf-link-ssh-*` child of the given temp root, or that contains any symlink/junction.
 */
export function removeLocalSshTempDir(dir: string, localTempRoot: string = tmpdir()): void {
  if (typeof dir !== "string" || dir.length === 0) throw new RangeError("临时目录路径不能为空");
  const abs = resolve(dir);
  const rootAbs = resolve(localTempRoot);
  const parent = dirname(abs);
  if (parent.toLowerCase() !== rootAbs.toLowerCase()) throw new Error("临时目录不在允许的根目录下");
  if (!LOCAL_LINK_DIR_NAME_RE.test(basename(abs))) throw new Error("临时目录名称不符合本模块规则");
  let stat;
  try {
    stat = lstatSync(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error("临时目录本身是链接，拒绝删除");
  if (!stat.isDirectory()) throw new Error("临时目录不是普通目录");
  assertNoLinksBelow(abs);
  rmSync(abs, { recursive: true, force: false, maxRetries: 3, retryDelay: 50 });
}

/* ------------------------------------------------------------------------------------------------
 * Child process helpers (bounded control calls + own-PID-tree termination only)
 * ---------------------------------------------------------------------------------------------- */

function killChildTree(
  child: ChildProcess,
  platform: string,
  env: NodeJS.ProcessEnv,
  spawnImpl: typeof nodeSpawn,
): void {
  const pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;
  if (platform === "win32" && pid !== null) {
    try {
      const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? "";
      const taskkill = root ? join(root, "System32", "taskkill.exe") : "taskkill.exe";
      const killer = spawnImpl(taskkill, ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
        shell: false,
      });
      if (killer && typeof killer.on === "function") killer.on("error", () => {});
    } catch {
      /* fall through to the direct kill of this same child */
    }
  }
  try {
    // Direct kill of this same child PID only (never a name-based kill), as a fallback
    // when the taskkill spawn above failed or did not finish.
    child.kill();
  } catch {
    /* ignore */
  }
}

interface ControlRunOptions {
  readonly stdin: string | null;
  readonly timeoutMs: number;
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  readonly env: NodeJS.ProcessEnv;
  readonly spawnImpl: typeof nodeSpawn;
  readonly platform: string;
}

interface ControlRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly overflowed: boolean;
  readonly spawnError: Error | null;
}

function runChildProcess(
  command: string,
  args: readonly string[],
  options: ControlRunOptions,
): Promise<ControlRunResult> {
  const maxStdoutBytes = options.maxStdoutBytes ?? 64 * 1024;
  const maxStderrBytes = options.maxStderrBytes ?? 8 * 1024;
  return new Promise<ControlRunResult>((resolveRun) => {
    let child: ChildProcess | null = null;
    let settled = false;
    let timedOut = false;
    let overflowed = false;
    let spawnError: Error | null = null;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      resolveRun({
        exitCode,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        timedOut,
        overflowed,
        spawnError,
      });
    };
    const terminate = (): void => {
      if (!child) return;
      killChildTree(child, options.platform, options.env, options.spawnImpl);
      if (!hardTimer) {
        hardTimer = setTimeout(() => finish(null), 800);
        hardTimer.unref?.();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(1, Math.floor(options.timeoutMs)));
    timer.unref?.();

    try {
      child = options.spawnImpl(command, [...args], {
        env: buildOpenSshEnv(options.env),
        shell: false,
        windowsHide: true,
        stdio: [options.stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
      });
    } catch (error) {
      spawnError = error instanceof Error ? error : new Error(String(error));
      finish(null);
      return;
    }

    child.on("error", (error: Error) => {
      spawnError = error;
      finish(null);
    });
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      stdoutBytes += buf.length;
      if (stdoutBytes > maxStdoutBytes) {
        overflowed = true;
        terminate();
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (settled || stderrBytes >= maxStderrBytes) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      const room = maxStderrBytes - stderrBytes;
      const slice = buf.length > room ? buf.subarray(0, room) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on("close", (code: number | null) => finish(code));
    if (options.stdin !== null) {
      try {
        child.stdin?.on("error", () => {});
        if (options.stdin.length > 0) child.stdin?.end(options.stdin, "utf8");
        else child.stdin?.end();
      } catch {
        /* timeout / close path reports the failure */
      }
    }
  });
}

function runFailureMessage(result: ControlRunResult, prefix: string): string | null {
  if (result.spawnError) return `${prefix}：无法启动本机 OpenSSH 工具`;
  if (result.timedOut) return `${prefix}：等待超时`;
  if (result.overflowed) return `${prefix}：输出超过上限`;
  if (result.exitCode !== 0) return `${prefix}（退出码 ${result.exitCode === null ? "null" : String(result.exitCode)}）`;
  return null;
}

function assertMarker(result: ControlRunResult, marker: string, prefix: string): void {
  const failure = runFailureMessage(result, prefix);
  if (failure) throw new Error(failure);
  if (!result.stdout.includes(marker)) throw new Error(`${prefix}：远端未确认`);
}

/* ------------------------------------------------------------------------------------------------
 * Child-backed bridge session
 * ---------------------------------------------------------------------------------------------- */

interface PendingRequest {
  readonly id: number;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  sent: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

class ChildBridgeSession implements RemoteBridgeSession {
  readonly ready: Promise<void>;
  readonly remoteTempRoot?: string;
  readonly remoteDir?: string;
  readonly localDir?: string;
  private readonly child: ChildProcess;
  private readonly sessionToken: string;
  private readonly defaultCallTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly stderrLimitBytes: number;
  private readonly shutdownTimeoutMs: number;
  private readonly closeGraceMs: number;
  private readonly cleanupTimeoutMs: number;
  private readonly platform: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnImpl: typeof nodeSpawn;
  private readonly onWarning: (message: string) => void;
  private readonly cleanupRemote?: (remoteDir: string, remoteTempRoot: string) => Promise<void> | void;
  private readonly cleanupLocal?: (localDir: string) => void;
  private readonly localTempRoot: string;
  private state: "starting" | "open" | "closing" | "closed" = "starting";
  private readonly pending = new Map<number, PendingRequest>();
  private nextId = 1;
  private stdoutBuffer: Buffer = Buffer.alloc(0);
  private stderrBuffer = "";
  private exited = false;
  private closePromise: Promise<void> | null = null;
  private cleanupOnce: Promise<void> | null = null;
  private resolveReadyFn: (() => void) | null = null;
  private rejectReadyFn: ((error: Error) => void) | null = null;
  private readySettled = false;

  constructor(child: ChildProcess, options: BridgeChildSessionOptions) {
    if (!child || typeof child.on !== "function" || !child.stdout || !child.stderr || !child.stdin) {
      throw new TypeError("子进程需要 stdin/stdout/stderr 管道");
    }
    this.child = child;
    this.sessionToken = typeof options.sessionToken === "string" ? options.sessionToken : "";
    this.defaultCallTimeoutMs = normalizeTimeout(options.callTimeoutMs, DEFAULT_CALL_TIMEOUT_MS);
    this.maxLineBytes = normalizeTimeout(options.maxLineBytes, DEFAULT_MAX_LINE_BYTES);
    this.stderrLimitBytes = normalizeTimeout(options.stderrLimitBytes, DEFAULT_STDERR_LIMIT_BYTES);
    this.shutdownTimeoutMs = normalizeTimeout(options.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS);
    this.closeGraceMs = normalizeTimeout(options.closeGraceMs, DEFAULT_CLOSE_GRACE_MS);
    this.cleanupTimeoutMs = normalizeTimeout(options.cleanupTimeoutMs, DEFAULT_CLEANUP_TIMEOUT_MS);
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.spawnImpl = options.spawnImpl ?? nodeSpawn;
    this.onWarning = typeof options.onWarning === "function" ? options.onWarning : () => {};
    this.cleanupRemote = options.cleanupRemote;
    this.cleanupLocal = options.cleanupLocal;
    this.localTempRoot = options.localTempRoot ?? tmpdir();
    if (typeof options.remoteTempRoot === "string") this.remoteTempRoot = options.remoteTempRoot;
    if (typeof options.remoteDir === "string") this.remoteDir = options.remoteDir;
    if (typeof options.localDir === "string") this.localDir = options.localDir;

    this.ready = new Promise<void>((resolveReady, rejectReady) => {
      this.resolveReadyFn = resolveReady;
      this.rejectReadyFn = rejectReady;
    });
    this.ready.catch(() => {});
    this.attachEvents();
  }

  private attachEvents(): void {
    const stdout = this.child.stdout;
    const stderr = this.child.stderr;
    const stdin = this.child.stdin;
    if (!stdout || !stderr || !stdin) return;
    stdout.on("data", (chunk: Buffer | string) => this.onStdout(chunk));
    stdout.on("end", () => this.onStdoutEnded());
    stdout.on("error", () => this.onStdoutEnded());
    stderr.on("data", (chunk: Buffer | string) => this.onStderr(chunk));
    stderr.on("error", () => {});
    stdin.on("error", () => this.onStdinError());
    this.child.on("error", (error: Error) => this.onChildError(error));
    this.child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => this.onChildExit(code, signal));
    this.child.on("close", (code: number | null, signal: NodeJS.Signals | null) => this.onChildExit(code, signal));
  }

  private sanitize(text: string): string {
    return redactSecret(text, this.sessionToken);
  }

  private resolveReady(): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.resolveReadyFn?.();
  }

  private rejectReady(error: Error): void {
    if (this.readySettled) return;
    this.readySettled = true;
    this.rejectReadyFn?.(error);
  }

  private warn(message: string): void {
    try {
      this.onWarning(message);
    } catch {
      /* warning callbacks must never break close */
    }
  }

  private onStdout(chunk: Buffer | string): void {
    if (this.state === "closed" && this.readySettled) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    this.stdoutBuffer = this.stdoutBuffer.length === 0 ? buf : Buffer.concat([this.stdoutBuffer, buf]);
    while (true) {
      const newline = this.stdoutBuffer.indexOf(0x0a);
      if (newline < 0) break;
      if (newline > this.maxLineBytes) {
        this.failBridge("BRIDGE_LINE_TOO_LARGE", "远端桥接单行响应超过上限");
        return;
      }
      const line = this.stdoutBuffer.subarray(0, newline).toString("utf8").replace(/\r$/, "");
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      this.handleProtocolLine(line);
      if (this.state === "closed") return;
    }
    if (this.stdoutBuffer.length > this.maxLineBytes) {
      this.failBridge("BRIDGE_LINE_TOO_LARGE", "远端桥接单行响应超过上限");
    }
  }

  private onStderr(chunk: Buffer | string): void {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    const redacted = redactSecret(this.stderrBuffer + text, this.sessionToken);
    let buffer = Buffer.from(redacted, "utf8");
    if (buffer.length > this.stderrLimitBytes) buffer = buffer.subarray(buffer.length - this.stderrLimitBytes);
    this.stderrBuffer = buffer.toString("utf8");
  }

  private onStdoutEnded(): void {
    if (this.state === "starting") {
      this.rejectReady(new RemoteBridgeCallError("BRIDGE_STREAM_ENDED", "远端桥接输出通道提前结束", { sent: false }));
    }
    if (this.state === "open" || this.state === "closing") {
      this.failAllPending("BRIDGE_STREAM_ENDED", "远端桥接输出通道已结束", true);
    }
    if (this.state === "open" || this.state === "starting") {
      this.state = "closed";
      this.killChild();
    }
    if (this.state === "closed" || this.state === "closing") {
      void this.scheduleCleanup();
    }
  }

  private onStdinError(): void {
    if (this.state === "starting") {
      this.rejectReady(new RemoteBridgeCallError("BRIDGE_STDIN_ERROR", "远端桥接输入通道异常", { sent: false }));
    }
    this.failAllPending("BRIDGE_STDIN_ERROR", "远端桥接输入通道异常", true);
    if (this.state === "open" || this.state === "starting") {
      this.state = "closed";
      this.killChild();
    }
    if (this.state === "closed") {
      void this.scheduleCleanup();
    }
  }

  private onChildError(_error: Error): void {
    if (this.state === "starting") {
      this.rejectReady(new RemoteBridgeCallError("BRIDGE_SPAWN_FAILED", "远端桥接进程无法启动", { sent: false }));
    }
    this.failAllPending("BRIDGE_SPAWN_FAILED", "远端桥接进程无法启动", true);
    this.exited = true;
    if (this.state === "open" || this.state === "starting") this.state = "closed";
    void this.scheduleCleanup();
  }

  private onChildExit(code: number | null, _signal: NodeJS.Signals | null): void {
    const first = !this.exited;
    this.exited = true;
    if (this.state === "starting") {
      this.rejectReady(
        new RemoteBridgeCallError(
          "BRIDGE_EXITED",
          `远端桥接进程在就绪前退出（退出码 ${code === null ? "null" : String(code)}）`,
          { sent: false },
        ),
      );
    }
    if (first) this.failAllPending("BRIDGE_EXITED", "远端桥接进程已退出", true);
    if (this.state === "open" || this.state === "starting") this.state = "closed";
    if (first || this.state === "closed") void this.scheduleCleanup();
  }

  private failBridge(code: string, message: string): void {
    if (this.state === "starting") {
      this.rejectReady(new RemoteBridgeCallError(code, this.sanitize(message), { sent: false }));
    }
    this.failAllPending(code, message, true);
    if (this.state !== "closing") this.state = "closed";
    this.killChild();
    void this.scheduleCleanup();
  }

  private failAllPending(code: string, message: string, sent: boolean): void {
    for (const pending of Array.from(this.pending.values())) {
      this.settleReject(pending, new RemoteBridgeCallError(code, this.sanitize(message), { sent }));
    }
  }

  private scheduleCleanup(): Promise<void> {
    if (!this.cleanupOnce) this.cleanupOnce = this.runCleanup();
    return this.cleanupOnce;
  }

  private async boundedCleanup(run: () => Promise<void> | void, prefix: string): Promise<void> {
    let invocation: Promise<void>;
    try {
      invocation = Promise.resolve().then(run);
    } catch (error) {
      this.warn(`${prefix}（${errorCodeOf(error)}）`);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    type Outcome = { readonly kind: "ok" } | { readonly kind: "error"; readonly error: unknown } | { readonly kind: "timeout" };
    const wrapped: Promise<Outcome> = invocation.then(
      () => ({ kind: "ok" as const }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    const timeout = new Promise<Outcome>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout({ kind: "timeout" }), Math.max(1, Math.floor(this.cleanupTimeoutMs)));
      timer.unref?.();
    });
    const outcome = await Promise.race([wrapped, timeout]);
    if (timer) clearTimeout(timer);
    if (outcome.kind === "timeout") {
      invocation.catch(() => {});
      this.warn(`${prefix}（CLEANUP_TIMEOUT）`);
    } else if (outcome.kind === "error") {
      this.warn(`${prefix}（${errorCodeOf(outcome.error)}）`);
    }
  }

  private async runCleanup(): Promise<void> {
    const remoteDir = this.remoteDir;
    const remoteTempRoot = this.remoteTempRoot;
    const cleanupRemote = this.cleanupRemote;
    if (remoteDir && remoteTempRoot && cleanupRemote) {
      await this.boundedCleanup(
        () => Promise.resolve(cleanupRemote(remoteDir, remoteTempRoot)).then(() => undefined),
        "远端临时目录清理未完成",
      );
    }
    const localDir = this.localDir;
    if (localDir) {
      const cleanupLocal = this.cleanupLocal;
      await this.boundedCleanup(
        () => {
          if (cleanupLocal) cleanupLocal(localDir);
          else removeLocalSshTempDir(localDir, this.localTempRoot);
        },
        "本地临时目录清理未完成",
      );
    }
  }

  private settleResolve(pending: PendingRequest, value: unknown): void {
    if (this.pending.get(pending.id) !== pending) return;
    this.pending.delete(pending.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      try {
        pending.signal.removeEventListener("abort", pending.onAbort);
      } catch {
        /* ignore */
      }
    }
    pending.resolve(value);
  }

  private settleReject(pending: PendingRequest, error: Error): void {
    if (this.pending.get(pending.id) !== pending) return;
    this.pending.delete(pending.id);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      try {
        pending.signal.removeEventListener("abort", pending.onAbort);
      } catch {
        /* ignore */
      }
    }
    pending.reject(error);
  }

  private handleProtocolLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(trimmed);
    } catch {
      this.failBridge("BRIDGE_PROTOCOL_ERROR", "远端桥接返回了非协议输出");
      return;
    }
    if (!isRecord(message)) {
      this.failBridge("BRIDGE_PROTOCOL_ERROR", "远端桥接返回了非协议输出");
      return;
    }
    if (this.state === "starting") {
      if (message.type === "ready" && message.protocol === 1) {
        this.state = "open";
        this.resolveReady();
        return;
      }
      if (message.type === "fatal") {
        const detail = isRecord(message.error) ? message.error : {};
        const code = typeof detail.code === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(detail.code)
          ? detail.code
          : "BRIDGE_START_FAILED";
        const text = typeof detail.message === "string" ? clipText(this.sanitize(detail.message), 500) : "远端桥接启动失败";
        this.rejectReady(new RemoteBridgeCallError(code, text, { sent: false }));
        this.state = "closed";
        this.killChild();
        return;
      }
      this.rejectReady(new RemoteBridgeCallError("BRIDGE_PROTOCOL_ERROR", "远端桥接首行不是就绪协议", { sent: false }));
      this.state = "closed";
      this.killChild();
      return;
    }
    if (message.type === "ready") return;
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    if (message.ok === true) {
      this.settleResolve(pending, message.result);
      return;
    }
    const detail = isRecord(message.error) ? message.error : {};
    const code = typeof detail.code === "string" && /^[A-Za-z0-9_.:-]{1,80}$/.test(detail.code)
      ? detail.code
      : "REMOTE_ERROR";
    const rawMessage = typeof detail.message === "string" ? detail.message : "远端调用失败";
    this.settleReject(pending, new RemoteBridgeCallError(code, clipText(this.sanitize(rawMessage), 500), { sent: true }));
  }

  private killChild(): void {
    killChildTree(this.child, this.platform, this.env, this.spawnImpl);
  }

  private waitForExit(ms: number): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise<void>((resolveWait) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onExit = (): void => {
        if (timer) clearTimeout(timer);
        resolveWait();
      };
      this.child.once("exit", onExit);
      timer = setTimeout(() => {
        this.child.removeListener("exit", onExit);
        resolveWait();
      }, Math.max(1, ms));
      timer.unref?.();
    });
  }

  private sendRequest(
    method: string,
    params: unknown,
    opts: RemoteBridgeCallOptions | undefined,
    allowClosing: boolean,
  ): Promise<unknown> {
    // Last local check after any ready wait in call(), before an id is assigned or a byte is
    // written to stdin. Denied requests are definitely unsent and stay local.
    if (!dispatchAuthorized(opts?.authorizeDispatch)) {
      return Promise.reject(
        new RemoteBridgeCallError("AUTHORIZATION_UNVERIFIED", "AUTHORIZATION_UNVERIFIED", { sent: false }),
      );
    }
    const allowedState = allowClosing ? (this.state === "open" || this.state === "closing") : this.state === "open";
    if (!allowedState) {
      return Promise.reject(new RemoteBridgeCallError("BRIDGE_CLOSED", "远端桥接尚未就绪或已关闭", { sent: false }));
    }
    if (typeof method !== "string" || method.length === 0) {
      return Promise.reject(new RemoteBridgeCallError("BRIDGE_INVALID_METHOD", "方法名不能为空", { sent: false }));
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      return Promise.reject(new RemoteBridgeCallError("BRIDGE_ABORTED", "远端桥接请求已取消", { sent: false }));
    }
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new RemoteBridgeCallError("BRIDGE_NOT_WRITABLE", "远端桥接输入通道不可写", { sent: false }));
    }
    const id = this.nextId;
    this.nextId += 1;
    let line: string;
    try {
      line = `${JSON.stringify({ id, method, params })}\n`;
    } catch {
      return Promise.reject(new RemoteBridgeCallError("BRIDGE_SERIALIZE_FAILED", "远端桥接请求无法序列化", { sent: false }));
    }
    const timeoutMs = normalizeTimeout(opts?.timeoutMs, this.defaultCallTimeoutMs);
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const pending: PendingRequest = {
        id,
        resolve: resolveRequest,
        reject: rejectRequest,
        sent: false,
        timer: null,
        ...(signal ? { signal } : {}),
      };
      pending.timer = setTimeout(() => {
        if (this.pending.get(id) !== pending) return;
        this.settleReject(pending, new RemoteBridgeCallError("BRIDGE_TIMEOUT", "远端桥接请求超时", { sent: pending.sent }));
      }, timeoutMs);
      if (signal) {
        const onAbort = (): void => {
          if (this.pending.get(id) !== pending) return;
          this.settleReject(pending, new RemoteBridgeCallError("BRIDGE_ABORTED", "远端桥接请求已取消", { sent: pending.sent }));
        };
        pending.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.pending.set(id, pending);
      // Once the line is handed to the writable stream the request may already be in flight;
      // a late write callback, timeout, abort, or async write error must never downgrade it to
      // "not sent". Only a synchronous throw before the stream accepts the call stays unsent.
      pending.sent = true;
      try {
        stdin.write(line, "utf8", (error?: Error | null) => {
          if (error) {
            if (this.pending.get(id) === pending) {
              this.settleReject(
                pending,
                new RemoteBridgeCallError("BRIDGE_WRITE_FAILED", "远端桥接请求写入失败", { sent: true, cause: error }),
              );
            }
            return;
          }
        });
      } catch (error) {
        if (this.pending.get(id) === pending) {
          pending.sent = false;
          this.settleReject(
            pending,
            new RemoteBridgeCallError("BRIDGE_WRITE_FAILED", "远端桥接请求写入失败", { sent: false, cause: error }),
          );
        }
      }
    });
  }

  async call(method: string, params?: unknown, opts?: RemoteBridgeCallOptions): Promise<unknown> {
    if (this.state === "starting") {
      try {
        await this.ready;
      } catch (error) {
        if (error instanceof RemoteBridgeCallError) throw error;
        throw new RemoteBridgeCallError("BRIDGE_NOT_READY", "远端桥接尚未就绪", { sent: false });
      }
    }
    if (this.state !== "open") {
      throw new RemoteBridgeCallError("BRIDGE_CLOSED", "远端桥接尚未就绪或已关闭", { sent: false });
    }
    return await this.sendRequest(method, params, opts, false);
  }

  getStderr(): string {
    return this.stderrBuffer;
  }

  close(): Promise<void> {
    if (!this.closePromise) this.closePromise = this.doClose();
    return this.closePromise;
  }

  private async doClose(): Promise<void> {
    if (this.state === "open") {
      this.state = "closing";
      try {
        await this.sendRequest("__shutdown", undefined, { timeoutMs: this.shutdownTimeoutMs }, true);
      } catch {
        /* shutdown is best effort; the process is killed after the grace period */
      }
    } else if (this.state === "starting") {
      this.state = "closing";
      this.rejectReady(new RemoteBridgeCallError("BRIDGE_CLOSED", "远端桥接在就绪前关闭", { sent: false }));
    }
    if (!this.exited) {
      try {
        this.child.stdin?.end();
      } catch {
        /* ignore */
      }
      await this.waitForExit(this.closeGraceMs);
      if (!this.exited) {
        this.killChild();
        await this.waitForExit(300);
      }
    }
    this.failAllPending("BRIDGE_CLOSED", "远端桥接已关闭", true);
    await this.scheduleCleanup();
    this.state = "closed";
  }
}

/**
 * Wraps an already running child process (for tests or other owners of the pipe) in a bridge
 * session. No deployment or remote cleanup is performed unless the matching options are given.
 */
export function createBridgeSessionForChild(
  child: ChildProcess,
  options: BridgeChildSessionOptions = {},
): RemoteBridgeSession {
  return new ChildBridgeSession(child, options);
}

/* ------------------------------------------------------------------------------------------------
 * Bridge deployment (remote temp query -> local staging -> remote create/upload/verify -> spawn)
 * ---------------------------------------------------------------------------------------------- */

async function awaitReadyWithTimeout(session: RemoteBridgeSession, timeoutMs: number): Promise<void> {
  await new Promise<void>((resolveReady, rejectReady) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      rejectReady(new RemoteBridgeCallError("BRIDGE_READY_TIMEOUT", "等待远端桥接就绪超时", { sent: false }));
    }, Math.max(1, Math.floor(timeoutMs)));
    session.ready.then(
      () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveReady();
      },
      (error: unknown) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        rejectReady(error instanceof Error ? error : new Error("远端桥接无法就绪"));
      },
    );
  });
}

/**
 * Deploys runner/config/factory into a unique remote temp directory and starts the persistent
 * stdio bridge. Every control SSH/SCP call goes through `spawnImpl` with `shell:false`.
 */
export async function startRemoteSshBridge(
  options: StartRemoteSshBridgeOptions,
): Promise<RemoteBridgeSession> {
  if (!isRecord(options)) throw new RangeError("远端桥接参数缺失");
  const validated = requireTarget(options.target);
  const env = options.env ?? process.env;
  const platform = process.platform;
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const localTempRoot = options.localRunnerDir ?? options.localTempRoot ?? tmpdir();
  const connectTimeoutMs = normalizeTimeout(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS);
  const callTimeoutMs = normalizeTimeout(options.callTimeoutMs, DEFAULT_CALL_TIMEOUT_MS);
  const scpTimeoutMs = normalizeTimeout(options.scpTimeoutMs, DEFAULT_SCP_TIMEOUT_MS);
  const cleanupTimeoutMs = normalizeTimeout(options.cleanupTimeoutMs, DEFAULT_CLEANUP_TIMEOUT_MS);
  const closeGraceMs = normalizeTimeout(options.closeGraceMs, DEFAULT_CLOSE_GRACE_MS);
  const onWarning = typeof options.onWarning === "function" ? options.onWarning : () => {};
  const warn = (message: string): void => {
    try {
      onWarning(message);
    } catch {
      /* ignore */
    }
  };

  const remoteNodeExe = assertRemoteAbsolutePath(options.remoteNodeExe, "remoteNodeExe");
  const localFactoryFile = typeof options.localFactoryModuleFile === "string" && options.localFactoryModuleFile.length > 0
    ? resolve(options.localFactoryModuleFile)
    : null;
  let factoryBytes: Buffer | null = null;
  let remoteFactoryPath = "";
  if (localFactoryFile !== null) {
    let factoryStat;
    try {
      factoryStat = statSync(localFactoryFile);
    } catch {
      throw new Error("本地工厂模块文件不存在");
    }
    if (!factoryStat.isFile() || factoryStat.size <= 0) throw new Error("本地工厂模块文件无效");
    if (factoryStat.size > MAX_FACTORY_FILE_BYTES) throw new Error("本地工厂模块文件过大");
    factoryBytes = readFileSync(localFactoryFile);
  } else if (typeof options.localFactoryModuleSource === "string" && options.localFactoryModuleSource.length > 0) {
    factoryBytes = Buffer.from(options.localFactoryModuleSource, "utf8");
    if (factoryBytes.length === 0) throw new Error("本地工厂模块内容无效");
    if (factoryBytes.length > MAX_FACTORY_FILE_BYTES) throw new Error("本地工厂模块内容过大");
  } else if (typeof options.factoryModulePath === "string" && options.factoryModulePath.length > 0) {
    remoteFactoryPath = assertRemoteAbsolutePath(options.factoryModulePath, "factoryModulePath");
  } else {
    throw new RangeError("必须提供远端工厂模块路径或本地工厂模块文件");
  }

  // Validate extra uploads before any remote call: each local file must be a real non-empty
  // file and every destination must be a safe relative path below the remote session dir.
  const preparedExtraFiles: Array<{ readonly relative: string; readonly segments: readonly string[]; readonly bytes: Buffer }> = [];
  if (options.extraLocalFiles !== undefined) {
    if (!Array.isArray(options.extraLocalFiles)) throw new RangeError("额外上传文件列表格式不合法");
    for (const item of options.extraLocalFiles) {
      if (!isRecord(item)) throw new RangeError("额外上传文件格式不合法");
      const normalized = normalizeRemoteRelativePath(item.remoteRelativePath);
      let bytes: Buffer;
      if (typeof item.sourceText === "string") {
        bytes = Buffer.from(item.sourceText, "utf8");
        if (bytes.length === 0) throw new Error(`额外上传文件无效：${normalized.relative}`);
        if (bytes.length > MAX_FACTORY_FILE_BYTES) throw new Error(`额外上传文件过大：${normalized.relative}`);
      } else {
        if (typeof item.localPath !== "string" || item.localPath.length === 0) {
          throw new RangeError("额外上传文件缺少本地路径");
        }
        const localPath = resolve(item.localPath);
        let extraStat;
        try {
          extraStat = statSync(localPath);
        } catch {
          throw new Error(`额外上传文件不存在：${normalized.relative}`);
        }
        if (!extraStat.isFile() || extraStat.size <= 0) throw new Error(`额外上传文件无效：${normalized.relative}`);
        if (extraStat.size > MAX_FACTORY_FILE_BYTES) throw new Error(`额外上传文件过大：${normalized.relative}`);
        bytes = readFileSync(localPath);
      }
      preparedExtraFiles.push({ relative: normalized.relative, segments: normalized.segments, bytes });
    }
  }
  let extrasConfig: Record<string, unknown> = {};
  if (options.extraConfig !== undefined) {
    if (!isRecord(options.extraConfig)) throw new RangeError("工厂附加配置格式不合法");
    for (const [key, value] of Object.entries(options.extraConfig)) {
      if (key === "factoryModulePath" || key === "sessionToken") continue;
      if (key === "webLaunchToken") throw new RangeError("webLaunchToken 不能写入远端桥配置");
      extrasConfig[key] = value;
    }
    try {
      JSON.stringify(extrasConfig);
    } catch {
      throw new RangeError("工厂附加配置无法序列化");
    }
  }

  let sessionToken: string;
  if (options.sessionToken === undefined) {
    sessionToken = randomBytes(24).toString("hex");
  } else {
    if (
      !isNonEmptyString(options.sessionToken)
      || options.sessionToken.length > 512
      || /[\u0000-\u001f\u007f]/.test(options.sessionToken)
    ) {
      throw new RangeError("sessionToken 不合法");
    }
    sessionToken = options.sessionToken;
  }

  const sshPath = options.sshToolPath ?? resolveOpenSshPath(env);
  const scpPath = options.scpToolPath ?? resolveOpenSshTool("scp.exe", env);
  if (!sshPath) throw new Error("未找到本机 OpenSSH 客户端");
  if (!scpPath) throw new Error("未找到本机 OpenSSH 传输工具");

  let remoteTempRoot: string | null = null;
  let remoteDir: string | null = null;
  let localDir: string | null = null;
  let child: ChildProcess | null = null;
  let session: ChildBridgeSession | null = null;

  const cleanupRemote = async (dir: string, root: string): Promise<void> => {
    if (!isRemoteLinkDir(dir, root)) throw new Error("远端临时目录路径未通过校验");
    const script = buildRemoteCleanupScript(dir, root);
    const result = await runChildProcess(sshPath, buildOpenSshArgs(validated, encodePowerShell(script)), {
      stdin: "",
      timeoutMs: cleanupTimeoutMs,
      maxStdoutBytes: 32 * 1024,
      maxStderrBytes: 4 * 1024,
      env,
      spawnImpl,
      platform,
    });
    const failure = runFailureMessage(result, "远端临时目录清理失败");
    if (failure) throw new Error(failure);
    if (!/SF_LINK_CLEANUP:(ok|missing)/.test(result.stdout)) throw new Error("远端临时目录清理未确认");
  };

  try {
    // 1) remote temp root (tiny read-only PowerShell query)
    const query = await runChildProcess(
      sshPath,
      buildOpenSshArgs(validated, buildStationTempQueryEncodedCommand()),
      {
        stdin: "",
        timeoutMs: connectTimeoutMs,
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: 8 * 1024,
        env,
        spawnImpl,
        platform,
      },
    );
    const queryFailure = runFailureMessage(query, "查询远端临时目录失败");
    if (queryFailure) throw new Error(queryFailure);
    if (query.exitCode !== 0) throw new Error("查询远端临时目录失败");
    const queryLines = query.stdout.split(/\r?\n/);
    let reportedRoot: string | null = null;
    for (let index = queryLines.length - 1; index >= 0; index -= 1) {
      const lineText = queryLines[index] as string;
      if (lineText.startsWith("SF_STATION_TEMP:")) {
        reportedRoot = lineText.slice("SF_STATION_TEMP:".length);
        break;
      }
    }
    const checkedRoot = validateRemoteTempDir(reportedRoot);
    if (!checkedRoot) throw new Error("远端临时目录路径校验失败");
    if (REMOTE_PATH_FORBIDDEN_RE.test(checkedRoot)) throw new Error("远端临时目录路径包含不允许的字符");
    remoteTempRoot = checkedRoot;

    // 2) local staging directory with runner, config and optionally the factory module
    mkdirSync(localTempRoot, { recursive: true });
    localDir = mkdtempSync(join(localTempRoot, "sf-link-ssh-"));
    if (!LOCAL_LINK_DIR_NAME_RE.test(basename(localDir))) throw new Error("本地临时目录名称不符合规则");
    const runnerLocalPath = join(localDir, "runner.mjs");
    const configLocalPath = join(localDir, "config.json");
    writeFileSync(runnerLocalPath, buildRemoteRunnerScript(), { encoding: "utf8", mode: 0o600, flag: "wx" });
    if (factoryBytes) {
      writeFileSync(join(localDir, "factory.mjs"), factoryBytes, { mode: 0o600, flag: "wx" });
    }
    const stagedExtraPaths: Array<{ readonly relative: string; readonly segments: readonly string[]; readonly stagedPath: string }> = [];
    for (const extra of preparedExtraFiles) {
      const stagedPath = join(localDir, ...extra.segments);
      mkdirSync(dirname(stagedPath), { recursive: true });
      writeFileSync(stagedPath, extra.bytes, { mode: 0o600, flag: "wx" });
      stagedExtraPaths.push({ relative: extra.relative, segments: extra.segments, stagedPath });
    }

    remoteDir = `${remoteTempRoot}\\SF_LINK_${randomBytes(8).toString("hex")}`;
    if (!isRemoteLinkDir(remoteDir, remoteTempRoot)) throw new Error("远端临时目录名称不符合规则");
    if (factoryBytes) remoteFactoryPath = `${remoteDir}\\factory.mjs`;
    else assertRemoteAbsolutePath(remoteFactoryPath, "factoryModulePath");
    const configPayload: Record<string, unknown> = { factoryModulePath: remoteFactoryPath, sessionToken };
    for (const [key, value] of Object.entries(extrasConfig)) configPayload[key] = value;
    if (stagedExtraPaths.length > 0 && typeof configPayload.modulesDir !== "string") {
      configPayload.modulesDir = `${remoteDir}\\mod`;
    }
    writeFileSync(
      configLocalPath,
      JSON.stringify(configPayload),
      { encoding: "utf8", mode: 0o600, flag: "wx" },
    );
    const uploads: Array<{ localPath: string; remotePath: string; name: string }> = [
      { localPath: runnerLocalPath, remotePath: `${remoteDir}\\runner.mjs`, name: "runner.mjs" },
      { localPath: configLocalPath, remotePath: `${remoteDir}\\config.json`, name: "config.json" },
    ];
    if (factoryBytes) {
      uploads.push({ localPath: join(localDir, "factory.mjs"), remotePath: `${remoteDir}\\factory.mjs`, name: "factory.mjs" });
    }
    for (const extra of stagedExtraPaths) {
      uploads.push({
        localPath: extra.stagedPath,
        remotePath: `${remoteDir}\\${extra.segments.join("\\")}`,
        name: extra.relative,
      });
    }

    // 3) create the unique remote directory
    const createResult = await runChildProcess(
      sshPath,
      buildOpenSshArgs(validated, encodePowerShell(buildRemoteCreateDirScript(remoteDir, remoteTempRoot))),
      {
        stdin: "",
        timeoutMs: connectTimeoutMs,
        maxStdoutBytes: 32 * 1024,
        maxStderrBytes: 8 * 1024,
        env,
        spawnImpl,
        platform,
      },
    );
    assertMarker(createResult, "SF_LINK_DIR_OK", "创建远端临时目录失败");
    if (stagedExtraPaths.some((extra) => extra.segments.length > 1)) {
      const subdirResult = await runChildProcess(
        sshPath,
        buildOpenSshArgs(
          validated,
          encodePowerShell(
            buildRemoteCreateSubdirsScript(
              remoteDir,
              remoteTempRoot,
              stagedExtraPaths.map((extra) => extra.segments),
            ),
          ),
        ),
        {
          stdin: "",
          timeoutMs: connectTimeoutMs,
          maxStdoutBytes: 32 * 1024,
          maxStderrBytes: 8 * 1024,
          env,
          spawnImpl,
          platform,
        },
      );
      assertMarker(subdirResult, "SF_LINK_DIRS_OK", "创建远端子目录失败");
    }

    // 4) upload runner, config and optional factory with fixed scp argv
    for (const upload of uploads) {
      const scpResult = await runChildProcess(
        scpPath,
        buildStationScpArgs(validated, upload.localPath, upload.remotePath),
        {
          stdin: null,
          timeoutMs: scpTimeoutMs,
          maxStdoutBytes: 64 * 1024,
          maxStderrBytes: 8 * 1024,
          env,
          spawnImpl,
          platform,
        },
      );
      const scpFailure = runFailureMessage(scpResult, `上传 ${upload.name} 失败`);
      if (scpFailure) throw new Error(scpFailure);
    }

    // 5) verify every uploaded file exists, is non-empty and not a reparse point
    const verifyResult = await runChildProcess(
      sshPath,
      buildOpenSshArgs(
        validated,
        encodePowerShell(buildRemoteVerifyUploadScript(remoteDir, remoteTempRoot, uploads.map((upload) => upload.name))),
      ),
      {
        stdin: "",
        timeoutMs: connectTimeoutMs,
        maxStdoutBytes: 32 * 1024,
        maxStderrBytes: 8 * 1024,
        env,
        spawnImpl,
        platform,
      },
    );
    assertMarker(verifyResult, "SF_LINK_UPLOAD_OK", "远端上传文件校验失败");

    // 6) start the persistent bridge over ssh stdio
    child = spawnImpl(
      sshPath,
      buildSshStdioArgs(validated, remoteNodeExe, `${remoteDir}\\runner.mjs`, `${remoteDir}\\config.json`),
      {
        env: buildOpenSshEnv(env),
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      },
    );
    session = new ChildBridgeSession(child, {
      sessionToken,
      remoteTempRoot,
      remoteDir,
      localDir,
      localTempRoot,
      cleanupRemote,
      cleanupLocal: (dir) => removeLocalSshTempDir(dir, localTempRoot),
      onWarning: warn,
      callTimeoutMs,
      closeGraceMs,
      cleanupTimeoutMs,
      env,
      spawnImpl,
      platform,
    });
    await awaitReadyWithTimeout(session, connectTimeoutMs);
    return session;
  } catch (error) {
    if (session) {
      try {
        await session.close();
      } catch {
        /* teardown is bounded and reported through warnings; the original failure wins */
      }
    } else {
      if (child) killChildTree(child, platform, env, spawnImpl);
      if (remoteDir && remoteTempRoot) {
        try {
          await cleanupRemote(remoteDir, remoteTempRoot);
        } catch (cleanupError) {
          warn(`远端临时目录清理未完成（${errorCodeOf(cleanupError)}）`);
        }
      }
      if (localDir) {
        try {
          removeLocalSshTempDir(localDir, localTempRoot);
        } catch (cleanupError) {
          warn(`本地临时目录清理未完成（${errorCodeOf(cleanupError)}）`);
        }
      }
    }
    throw error;
  }
}

/* ------------------------------------------------------------------------------------------------
 * LinkDriver proxy (deviceId rewritten to the outer remote scope; scope must otherwise match)
 * ---------------------------------------------------------------------------------------------- */

function targetMatchesScope(scope: LinkScope, value: unknown): value is LinkTarget {
  if (!isRecord(value)) return false;
  if (typeof value.nativeId !== "string" || value.nativeId.trim().length === 0) return false;
  if (typeof value.title !== "string") return false;
  if (typeof value.deviceId !== "string" || value.deviceId !== scope.deviceId) return false;
  return value.app === scope.app && value.profileId === scope.profileId && value.workspace === scope.workspace;
}

function isLinkTurn(value: unknown): value is LinkTurn {
  return isRecord(value)
    && (value.role === "user" || value.role === "assistant")
    && typeof value.text === "string"
    && typeof value.eventId === "string"
    && value.eventId.trim().length > 0;
}

class RemoteSshLinkDriverImpl implements LinkDriver {
  readonly scope: LinkScope;
  readonly capabilities: LinkCapabilities;
  private readonly session: RemoteSshLinkSession;
  private readonly bridgeKey?: string;
  private readonly closeSessionOnClose: boolean;
  private closePromise: Promise<void> | null = null;

  constructor(options: RemoteSshLinkDriverOptions) {
    this.scope = {
      app: options.scope.app,
      deviceId: options.scope.deviceId,
      profileId: options.scope.profileId,
      workspace: options.scope.workspace,
    };
    const caps: LinkCapabilities = {
      tiers: { ...options.capabilities.tiers },
      create: options.capabilities.create === true,
      resume: options.capabilities.resume === true,
      context: options.capabilities.context === true,
      observe: options.capabilities.observe === true,
    };
    if (Array.isArray(options.capabilities.models)) caps.models = [...options.capabilities.models];
    this.capabilities = caps;
    this.session = options.session;
    if (typeof options.bridgeKey === "string") this.bridgeKey = options.bridgeKey;
    this.closeSessionOnClose = options.closeSessionOnClose === true;
  }

  private baseParams(): Record<string, unknown> {
    return this.bridgeKey === undefined
      ? { scope: this.scope }
      : { scope: this.scope, bridgeKey: this.bridgeKey };
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    if (typeof query !== "string") throw new RangeError("查询文本必须是字符串");
    const response = await this.session.call("driver.list", { ...this.baseParams(), query });
    if (!isRecord(response) || !Array.isArray(response.targets)) {
      throw new RemoteBridgeCallError("BRIDGE_INVALID_RESPONSE", "远端列表响应格式不合法", { sent: true });
    }
    const targets: LinkTarget[] = [];
    let dropped = false;
    for (const item of response.targets) {
      if (targetMatchesScope(this.scope, item)) {
        targets.push({ ...item });
      } else {
        dropped = true;
      }
    }
    return { targets, complete: response.complete === true && !dropped };
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    if (typeof nativeId !== "string" || nativeId.trim().length === 0) return { status: "unknown" };
    try {
      const response = await this.session.call("driver.inspect", { ...this.baseParams(), nativeId });
      return this.validateCheck(response, nativeId);
    } catch {
      return { status: "unknown" };
    }
  }

  private validateCheck(value: unknown, requestedNativeId: string): LinkCheck {
    if (!isRecord(value) || typeof value.status !== "string") return { status: "unknown" };
    if (value.status === "ready") {
      if (targetMatchesScope(this.scope, value.target)) {
        if (value.target.nativeId !== requestedNativeId) return { status: "mismatch" };
        return { status: "ready", target: { ...value.target } };
      }
      if (
        isRecord(value.target)
        && (value.target.app !== this.scope.app
          || value.target.deviceId !== this.scope.deviceId
          || value.target.profileId !== this.scope.profileId
          || value.target.workspace !== this.scope.workspace)
      ) {
        return { status: "mismatch" };
      }
      return { status: "unknown" };
    }
    if (CHECK_STATUSES.has(value.status)) {
      return { status: value.status as Exclude<LinkCheck["status"], "ready"> };
    }
    return { status: "unknown" };
  }

  async create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    // Last local check before touching the bridge session; the transport repeats it after any
    // ready wait and immediately before writing the JSON-RPC line to stdin.
    if (!dispatchAuthorized(authorizeCreate)) throw createPreSubmitRefusal();
    let response: unknown;
    try {
      const params = { ...this.baseParams(), input };
      response = authorizeCreate === undefined
        ? await this.session.call("driver.create", params)
        : await this.session.call("driver.create", params, { authorizeDispatch: authorizeCreate });
    } catch (error) {
      // Only a local refusal proven unsent maps to the pre-submit refusal shape. Once the line
      // was written (sent === true) or the error says nothing about sent, keep it submitted.
      if (isRecord(error) && error.code === "AUTHORIZATION_UNVERIFIED" && error.sent === false) {
        throw createPreSubmitRefusal();
      }
      throw error;
    }
    if (!targetMatchesScope(this.scope, response)) {
      if (
        isRecord(response)
        && (response.app !== this.scope.app
          || response.deviceId !== this.scope.deviceId
          || response.profileId !== this.scope.profileId
          || response.workspace !== this.scope.workspace)
      ) {
        throw new RemoteBridgeCallError("BRIDGE_SCOPE_MISMATCH", "远端目标身份与当前范围不一致", { sent: true });
      }
      throw new RemoteBridgeCallError("BRIDGE_INVALID_RESPONSE", "远端创建响应格式不合法", { sent: true });
    }
    return { ...response };
  }

  async send(input: {
    target: LinkTarget;
    requestId: string;
    text: string;
    history: LinkTurn[];
    notes: string[];
    model?: string;
  }, authorizeDispatch?: () => boolean): Promise<LinkResult> {
    if (
      !isRecord(input)
      || !targetMatchesScope(this.scope, input.target)
      || input.target.deviceId !== this.scope.deviceId
    ) {
      return { status: "rejected", reason: "TARGET_MISMATCH" };
    }
    if (!dispatchAuthorized(authorizeDispatch)) {
      return { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" };
    }
    let response: unknown;
    try {
      const params = { ...this.baseParams(), input };
      response = authorizeDispatch === undefined
        ? await this.session.call("driver.send", params)
        : await this.session.call("driver.send", params, { authorizeDispatch });
    } catch (error) {
      const sent = isRecord(error) && error.sent === true;
      if (!sent && isRecord(error) && error.code === "AUTHORIZATION_UNVERIFIED") {
        // The local transport refused before writing; nothing was delivered.
        return { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" };
      }
      return sent
        ? { status: "uncertain", reason: "RESULT_UNKNOWN" }
        : { status: "rejected", reason: "REMOTE_BRIDGE_NOT_SENT" };
    }
    if (!isRecord(response) || typeof response.status !== "string" || !RESULT_STATUSES.has(response.status)) {
      // The request was already delivered; a malformed answer cannot justify a resend.
      return { status: "uncertain", reason: "RESULT_UNKNOWN" };
    }
    return response as unknown as LinkResult;
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    if (this.capabilities.observe !== true) throw new Error("远端驱动未声明可观察能力");
    if (typeof nativeId !== "string" || nativeId.trim().length === 0) throw new RangeError("目标标识不能为空");
    const response = await this.session.call("driver.observe", { ...this.baseParams(), nativeId });
    if (!Array.isArray(response) || !response.every(isLinkTurn)) {
      throw new RemoteBridgeCallError("BRIDGE_INVALID_RESPONSE", "远端观察响应格式不合法", { sent: true });
    }
    return response as LinkTurn[];
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = (async () => {
        if (this.closeSessionOnClose && typeof this.session.close === "function") {
          await this.session.close();
        }
      })();
    }
    return this.closePromise;
  }
}

/**
 * Creates the LinkDriver proxy for one verified remote scope. The remote factory checks every
 * returned target's app/device/profile/workspace against the actual driver scope, and this
 * proxy independently requires the exact same scope, deviceId, and non-blank nativeId before
 * returning anything. Targets that differ are never rewritten into trusted identities: list
 * items are dropped (forcing `complete:false`), `inspect` reports mismatch/unknown, `create`
 * rejects, and `send` refuses any target outside the bound scope before touching the session.
 */
export function createRemoteSshLinkDriver(options: RemoteSshLinkDriverOptions): LinkDriver {
  if (!isRecord(options)) throw new RangeError("远端驱动参数缺失");
  const scope = options.scope;
  if (
    !isRecord(scope)
    || !isNonEmptyString(scope.app)
    || !isNonEmptyString(scope.deviceId)
    || scope.deviceId === "local"
    || !isNonEmptyString(scope.profileId)
    || !isNonEmptyString(scope.workspace)
  ) {
    throw new RangeError("驱动 scope 必须是有效的远端设备身份");
  }
  if (
    !isRecord(options.capabilities)
    || !isRecord(options.capabilities.tiers)
    || !isRecord(options.session)
    || typeof options.session.call !== "function"
  ) {
    throw new RangeError("远端驱动参数不完整");
  }
  return new RemoteSshLinkDriverImpl(options);
}

/* ------------------------------------------------------------------------------------------------
 * Track 2: loopback-only SSH tunnel and bearer-token JSON client
 * ---------------------------------------------------------------------------------------------- */

function validateTunnelToken(token: unknown): string {
  if (
    typeof token !== "string"
    || token.length === 0
    || token.length > 4096
    || /[\s\u0000-\u001f\u007f]/.test(token)
  ) {
    throw new RangeError("token 不合法");
  }
  return token;
}

function validateWebLaunchToken(raw: unknown): string {
  if (typeof raw !== "string" || !WEB_LAUNCH_TOKEN_RE.test(raw)) {
    throw new RangeError("webLaunchToken 不合法");
  }
  return raw;
}

function loginError(code: string, message: string, status?: number): SshTunnelLoginError {
  return new SshTunnelLoginError(message, status === undefined ? { code } : { code, status });
}

/** Official DSH browser cookie name for the loopback authority (`127.0.0.1:<port>`). */
function dshAuthCookieName(authority: string): string {
  return `dsh-auth-${createHash("sha256").update(authority).digest("base64url")}`;
}

function decodeBase64UrlStrict(value: string): Buffer | null {
  if (value.length === 0 || value.length % 4 === 1 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.toString("base64url") === value ? decoded : null;
}

interface DshSessionCookie {
  readonly cookieHeader: string;
  readonly expiresAt: number;
}

/**
 * Validates the single cookie minted by DSH's official `/?token=` exchange. Only the exact
 * generated browser-cookie name for this loopback authority is accepted; API-operator cookies,
 * cookies for other authorities, expired/deletion cookies, and malformed or ambiguous responses
 * fail closed. The payload claims are checked locally; the real server still verifies its HMAC.
 */
function parseDshLoginCookie(setCookies: readonly string[], authority: string, now: number): DshSessionCookie {
  if (setCookies.length !== 1) {
    throw loginError("WEB_LOGIN_COOKIE_MISMATCH", "远端官方登录未返回唯一的同源会话 Cookie");
  }
  const raw = setCookies[0] as string;
  const segments = raw.split(";");
  const pair = (segments.shift() ?? "").trim();
  const equals = pair.indexOf("=");
  if (equals <= 0) throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 格式无效");
  const name = pair.slice(0, equals).trim();
  const value = pair.slice(equals + 1).trim();
  const expectedName = dshAuthCookieName(authority);
  if (!DSH_AUTH_COOKIE_RE.test(name) || name !== expectedName) {
    throw loginError("WEB_LOGIN_COOKIE_MISMATCH", "远端官方登录 Cookie 与当前回环来源不匹配");
  }
  if (value.length === 0 || value.length > 8192) {
    throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 内容无效");
  }
  let pathOk = false;
  let maxAge: number | null = null;
  for (const segment of segments) {
    const attribute = segment.trim();
    if (attribute.length === 0) continue;
    const index = attribute.indexOf("=");
    const key = (index < 0 ? attribute : attribute.slice(0, index)).trim().toLowerCase();
    const attrValue = index < 0 ? "" : attribute.slice(index + 1).trim();
    if (key === "path") pathOk = attrValue === "/";
    if (key === "domain" || key === "secure") {
      throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 带有非回环明文作用域属性");
    }
    if (key === "max-age") {
      if (!/^-?\d{1,12}$/.test(attrValue)) {
        throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 时效属性无效");
      }
      maxAge = Number(attrValue);
    }
  }
  if (!pathOk) throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 作用路径无效");
  if (maxAge !== null && maxAge <= 0) throw loginError("WEB_LOGIN_EXPIRED", "远端官方登录已过期");
  const parts = value.split(".");
  if (parts.length !== 3) {
    throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 格式无效");
  }
  if (parts[0] !== "v1") {
    throw loginError("WEB_LOGIN_COOKIE_MISMATCH", "远端官方登录 Cookie 类型不匹配");
  }
  const bodyBytes = decodeBase64UrlStrict(parts[1] as string);
  const signature = decodeBase64UrlStrict(parts[2] as string);
  if (bodyBytes === null || signature === null || signature.length !== 32) {
    throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 格式无效");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(bodyBytes.toString("utf8"));
  } catch {
    throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 内容无效");
  }
  if (!isRecord(payload) || payload.version !== 1 || payload.authority !== authority) {
    throw loginError("WEB_LOGIN_COOKIE_MISMATCH", "远端官方登录 Cookie 与当前回环来源不匹配");
  }
  if (
    typeof payload.issuedAt !== "number" || !Number.isSafeInteger(payload.issuedAt)
    || typeof payload.expiresAt !== "number" || !Number.isSafeInteger(payload.expiresAt)
    || payload.expiresAt <= payload.issuedAt
    || payload.issuedAt > now + DSH_COOKIE_CLOCK_SKEW_MS
  ) {
    throw loginError("WEB_LOGIN_COOKIE_INVALID", "远端官方登录 Cookie 时效无效");
  }
  if (payload.expiresAt <= now) throw loginError("WEB_LOGIN_EXPIRED", "远端官方登录已过期");
  return { cookieHeader: `${name}=${value}`, expiresAt: payload.expiresAt };
}

function isSameOriginLoginRedirect(location: string | null, baseUrl: string): boolean {
  if (typeof location !== "string" || location.length === 0 || location.length > 2048) return false;
  let resolved: URL;
  try {
    resolved = new URL(location, `${baseUrl}/`);
  } catch {
    return false;
  }
  return resolved.origin === baseUrl
    && resolved.username === ""
    && resolved.password === ""
    && resolved.pathname === "/"
    && resolved.search === ""
    && resolved.hash === "";
}

/**
 * Exchanges the DSH process launch token at the fixed loopback origin. Redirects are never
 * followed; only the official 303 to the same-origin clean root with one authority-bound
 * browser cookie is accepted. No launch token, URL, cookie value, or raw fetch error is included
 * in any thrown error or log.
 */
async function exchangeDshWebLogin(
  baseUrl: string,
  localPort: number,
  launchToken: string,
  timeoutMs: number,
): Promise<DshSessionCookie> {
  const authority = `127.0.0.1:${localPort}`;
  if (baseUrl !== `http://${authority}`) throw loginError("WEB_LOGIN_FAILED", "远端官方登录交换失败");
  const endpoint = new URL("/", `${baseUrl}/`);
  endpoint.searchParams.set("token", launchToken);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1, Math.floor(timeoutMs)));
  timer.unref?.();
  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "GET",
      redirect: "manual",
      credentials: "omit",
      headers: { Accept: "text/html", "Cache-Control": "no-store" },
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    throw timedOut
      ? loginError("WEB_LOGIN_TIMEOUT", "远端官方登录交换超时")
      : loginError("WEB_LOGIN_NETWORK_ERROR", "远端官方登录交换未完成");
  }
  try {
    if (response.status === 303) {
      if (!isSameOriginLoginRedirect(response.headers.get("location"), baseUrl)) {
        throw loginError("WEB_LOGIN_REDIRECT", "远端官方登录返回了非预期重定向", response.status);
      }
      const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
      return parseDshLoginCookie(setCookies, authority, Date.now());
    }
    if (response.status >= 300 && response.status < 400) {
      throw loginError("WEB_LOGIN_REDIRECT", "远端官方登录返回了非预期重定向", response.status);
    }
    if (response.status === 401 || response.status === 403) {
      throw loginError("WEB_LOGIN_REJECTED", "远端官方登录交换被拒绝", response.status);
    }
    throw loginError("WEB_LOGIN_FAILED", "远端官方登录交换失败", response.status);
  } finally {
    clearTimeout(timer);
    try {
      await response.body?.cancel();
    } catch {
      /* response body is discarded and never surfaced */
    }
  }
}

function assertLoopbackPort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError("端口不合法");
}

async function findFreeLoopbackPort(): Promise<number> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const port = await new Promise<number>((resolvePort, rejectPort) => {
        const server = createNetServer();
        server.once("error", rejectPort);
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          const value = typeof address === "object" && address !== null ? address.port : 0;
          server.close((error) => {
            if (error) rejectPort(error);
            else resolvePort(value);
          });
        });
      });
      if (Number.isInteger(port) && port >= 1 && port <= 65535) return port;
    } catch {
      /* try another ephemeral binding */
    }
  }
  throw new Error("未能分配本地回环端口");
}

function probeLoopback(port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let done = false;
    const finish = (ok: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolveProbe(ok);
    };
    const timer = setTimeout(() => finish(false), Math.max(1, timeoutMs));
    timer.unref?.();
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolveDelay) => {
    setTimeout(resolveDelay, ms);
  });
}

async function readBoundedJsonText(response: Response, controller: AbortController): Promise<string> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > MAX_JSON_RESPONSE_BYTES) {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      controller.abort();
      throw new SshTunnelCallError("远端宿主响应超过上限", { status: response.status, code: "RESPONSE_TOO_LARGE" });
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
}

/**
 * Starts `ssh -N -T ... -L 127.0.0.1:<localPort>:127.0.0.1:<remotePort>` and resolves once the
 * local loopback port accepts TCP connections. `remoteHost` is fixed to loopback on both ends.
 */
export async function startSshLocalTunnel(options: StartSshLocalTunnelOptions): Promise<SshLocalTunnel> {
  if (!isRecord(options)) throw new RangeError("隧道参数缺失");
  const validated = requireTarget(options.target);
  const remotePort = assertPort(options.remotePort, "remotePort");
  const token = validateTunnelToken(options.token);
  const webLaunchToken = options.webLaunchToken === undefined ? null : validateWebLaunchToken(options.webLaunchToken);
  const webLoginTimeoutMs = normalizeTimeout(options.webLoginTimeoutMs, DEFAULT_WEB_LOGIN_TIMEOUT_MS);
  const localPort = options.localPort === undefined
    ? await findFreeLoopbackPort()
    : assertPort(options.localPort, "localPort");
  assertLoopbackPort(localPort);
  const env = options.env ?? process.env;
  const platform = process.platform;
  const spawnImpl = options.spawnImpl ?? nodeSpawn;
  const sshPath = options.sshToolPath ?? resolveOpenSshPath(env);
  if (!sshPath) throw new Error("未找到本机 OpenSSH 客户端");
  const connectTimeoutMs = normalizeTimeout(options.localConnectTimeoutMs, 15_000);

  let child: ChildProcess;
  try {
    child = spawnImpl(sshPath, buildSshTunnelArgs(validated, localPort, remotePort), {
      env: buildOpenSshEnv(env),
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch {
    throw new Error("启动 SSH 隧道失败");
  }

  let exited = false;
  let exitCode: number | null = null;
  let exitResolve: (() => void) | null = null;
  const exitPromise = new Promise<void>((resolveExit) => {
    exitResolve = resolveExit;
  });
  const markExit = (code: number | null): void => {
    if (exited) return;
    exited = true;
    exitCode = code;
    exitResolve?.();
  };
  child.on("exit", (code: number | null) => markExit(code));
  child.on("close", (code: number | null) => markExit(code));
  child.on("error", () => markExit(null));
  let stderrTail = "";
  child.stderr?.on("data", (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let redacted = redactSecret(stderrTail + text, token);
    if (webLaunchToken !== null) redacted = redactSecret(redacted, webLaunchToken);
    let buffer = Buffer.from(redacted, "utf8");
    if (buffer.length > 2048) buffer = buffer.subarray(buffer.length - 2048);
    stderrTail = buffer.toString("utf8");
  });
  child.stderr?.on("error", () => {});

  try {
    const startedAt = Date.now();
    for (;;) {
      if (exited) throw new Error(`SSH 隧道进程提前退出（退出码 ${exitCode === null ? "null" : String(exitCode)}）`);
      const elapsed = Date.now() - startedAt;
      if (elapsed >= connectTimeoutMs) throw new Error("等待 SSH 隧道就绪超时");
      const probe = await probeLoopback(localPort, Math.min(300, Math.max(1, connectTimeoutMs - elapsed)));
      if (probe) break;
      if (exited) throw new Error(`SSH 隧道进程提前退出（退出码 ${exitCode === null ? "null" : String(exitCode)}）`);
      await Promise.race([delay(60), exitPromise]);
    }
  } catch (error) {
    if (!exited) {
      killChildTree(child, platform, env, spawnImpl);
      await Promise.race([exitPromise, delay(300)]);
    }
    throw error;
  }

  const baseUrl = `http://127.0.0.1:${localPort}`;
  let sessionCookie: DshSessionCookie | null = null;
  let loginRejected = false;
  if (webLaunchToken !== null) {
    try {
      sessionCookie = await exchangeDshWebLogin(baseUrl, localPort, webLaunchToken, webLoginTimeoutMs);
    } catch (error) {
      if (!exited) {
        killChildTree(child, platform, env, spawnImpl);
        await Promise.race([exitPromise, delay(300)]);
      }
      if (error instanceof SshTunnelLoginError) throw error;
      throw loginError("WEB_LOGIN_FAILED", "远端官方登录交换失败");
    }
  }
  let closePromise: Promise<void> | null = null;

  async function callJson<T = unknown>(pathname: string, body?: unknown, opts: SshTunnelCallOptions = {}): Promise<T> {
    if (
      typeof pathname !== "string"
      || !pathname.startsWith("/")
      || pathname.startsWith("//")
      || /[\r\n]/.test(pathname)
    ) {
      throw new RangeError("请求路径不合法");
    }
    let url: URL;
    try {
      url = new URL(pathname, `${baseUrl}/`);
    } catch {
      throw new RangeError("请求路径不合法");
    }
    if (url.origin !== baseUrl) throw new RangeError("请求路径不合法");
    if (loginRejected) throw loginError("TUNNEL_AUTH_REJECTED", "远端宿主认证已失效，需要重新探测");
    if (sessionCookie !== null && Date.now() >= sessionCookie.expiresAt) {
      throw loginError("WEB_LOGIN_EXPIRED", "远端官方登录已过期，需要重新探测");
    }
    const method = (opts.method ?? (body === undefined ? "GET" : "POST")).toUpperCase();
    if (!/^[A-Z]+$/.test(method)) throw new RangeError("请求方法不合法");
    const timeoutMs = normalizeTimeout(opts.timeoutMs, DEFAULT_TUNNEL_TIMEOUT_MS);
    let requestBody: string | undefined;
    if (body !== undefined) {
      try {
        requestBody = JSON.stringify(body);
      } catch {
        throw new TypeError("请求内容无法序列化");
      }
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    try {
      let response: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        };
        if (sessionCookie !== null) headers.Cookie = sessionCookie.cookieHeader;
        response = await fetch(url, {
          method,
          headers,
          body: requestBody,
          redirect: "error",
          signal: controller.signal,
          credentials: "omit",
        });
      } catch {
        throw new SshTunnelCallError(
          timedOut ? "远端宿主请求超时" : "远端宿主请求未完成",
          { code: timedOut ? "REQUEST_TIMEOUT" : "NETWORK_ERROR" },
        );
      }
      if (sessionCookie !== null && response.status === 401) loginRejected = true;
      let text: string;
      try {
        text = await readBoundedJsonText(response, controller);
      } catch (error) {
        if (error instanceof SshTunnelCallError) throw error;
        throw new SshTunnelCallError(
          timedOut ? "读取远端宿主响应超时" : "读取远端宿主响应失败",
          { status: response.status, code: timedOut ? "REQUEST_TIMEOUT" : "READ_FAILED" },
        );
      }
      if (!response.ok) {
        throw new SshTunnelCallError(`远端宿主返回 HTTP ${response.status}`, {
          status: response.status,
          code: "HTTP_ERROR",
        });
      }
      if (text.trim().length === 0) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new SshTunnelCallError("远端宿主响应不是合法 JSON", {
          status: response.status,
          code: "INVALID_JSON",
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  function close(): Promise<void> {
    if (!closePromise) {
      closePromise = (async () => {
        if (sessionCookie !== null) {
          sessionCookie = null;
          loginRejected = true;
        }
        if (!exited) {
          killChildTree(child, platform, env, spawnImpl);
          await Promise.race([exitPromise, delay(300)]);
        }
      })();
    }
    return closePromise;
  }

  return { localPort, baseUrl, callJson, close };
}
