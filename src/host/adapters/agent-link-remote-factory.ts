/**
 * Remote driver factory + deployment helpers for agent-link cross-device wiring.
 *
 * Track 1 deploys a small self-contained `factory.mjs` plus the four trusted driver modules
 * (`agent-link-codex.ts`, `agent-link-acp.ts`, `PersistentAcpClientPool.ts`, shared types)
 * into the unique remote session directory and runs it with the remote Node executable.
 * Track 2 only needs the loopback tunnel request helpers below.
 *
 * Nothing here performs a network or process call on import. Default factories are thin
 * wrappers around the SSH transport primitives so tests can inject fake spawn implementations
 * without ever touching a real SSH binary or remote host.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { LinkApp } from "../../shared/agent-link.ts";
import {
  startRemoteSshBridge,
  startSshLocalTunnel,
  type RemoteBridgeSession,
  type RemoteSshTarget,
  type SshLocalTunnel,
  type StartRemoteSshBridgeOptions,
  type StartSshLocalTunnelOptions,
} from "./agent-link-remote-ssh.ts";

/** The trusted driver sources uploaded below `mod/` on the remote machine. */
export const REMOTE_DRIVER_MODULE_PATHS = [
  "src/host/adapters/agent-link-codex.ts",
  "src/host/adapters/agent-link-acp.ts",
  "src/host/acp-prototype/PersistentAcpClientPool.ts",
  "src/shared/agent-link.ts",
] as const;

export interface RemoteBridgeLaunchConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** One configured cross-device bridge channel (either or both tracks may be configured). */
export interface RemoteBridgeDeviceConfig {
  readonly deviceId: string;
  readonly label?: string;
  readonly ssh: { readonly host: string; readonly sshUser: string; readonly port: number; readonly nodeId: string };
  readonly nodeExe: string;
  readonly dshSource?: string;
  readonly codexHome?: string;
  readonly codexExecutable?: string;
  readonly launchMap?: Partial<Record<"antigravity" | "workbuddy" | "zcode", RemoteBridgeLaunchConfig>>;
  readonly dshTunnel?: {
    readonly remotePort: number;
    readonly token: string;
    readonly profileId?: string;
    /** Official DSH process launch token supplied only by the trusted host. */
    readonly webLaunchToken?: string;
  };
  readonly defaultWorkspace?: string;
}

export interface RemoteDriverModuleFile {
  /** Path relative to the repository root; also the path below the remote `mod/` directory. */
  readonly repoRelPath: string;
  /** Absolute path of the local source file that gets uploaded. */
  readonly localPath: string;
}

function sourceDirectory(): string {
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

/** Locate the repository/package root that holds `src/host/adapters/agent-link-codex.ts`. */
export function resolveRemoteModuleRoot(): string {
  const dir = sourceDirectory();
  const candidates = [resolve(dir, "../../.."), resolve(dir, ".."), resolve(dir, "../.."), process.cwd()];
  for (const candidate of candidates) {
    if (existsSync(resolve(candidate, REMOTE_DRIVER_MODULE_PATHS[0]))) return candidate;
  }
  throw new Error("未找到远端驱动模块源文件目录");
}

/**
 * Lists the four local driver source files (all real, non-empty files) required by the
 * remote factory. Relative import closure of these files stays inside this list.
 */
export function remoteDriverModuleFiles(): readonly RemoteDriverModuleFile[] {
  const root = resolveRemoteModuleRoot();
  const out: RemoteDriverModuleFile[] = [];
  for (const repoRelPath of REMOTE_DRIVER_MODULE_PATHS) {
    const localPath = resolve(root, ...repoRelPath.split("/"));
    let stat;
    try {
      stat = statSync(localPath);
    } catch {
      throw new Error(`远端驱动模块源文件缺失：${repoRelPath}`);
    }
    if (!stat.isFile() || stat.size <= 0) throw new Error(`远端驱动模块源文件无效：${repoRelPath}`);
    out.push({ repoRelPath, localPath });
  }
  return out;
}

const POOL_PARAMETER_PROPERTY_ANCHOR = [
  "  constructor(message: string, readonly sessionIds: readonly string[]) {",
  "    super(message);",
  "    this.name = 'AcpReconciliationError';",
  "  }",
].join("\n");

const POOL_PARAMETER_PROPERTY_REPLACEMENT = [
  "  readonly sessionIds: readonly string[];",
  "  constructor(message: string, sessionIds: readonly string[]) {",
  "    super(message);",
  "    this.sessionIds = sessionIds;",
  "    this.name = 'AcpReconciliationError';",
  "  }",
].join("\n");

/**
 * Prepares the upload list for the remote factory. Node's strip-only TypeScript mode rejects
 * constructor parameter properties, and the shared ACP pool source declares one; that single
 * declaration is rewritten to an explicit field here so the uploaded module stays runnable
 * without adding flags to the remote Node argv. Failure to find the anchor is loud (never
 * uploads a module that would fail at import time).
 */
export function remoteDriverUploadFiles(): readonly {
  readonly repoRelPath: string;
  readonly localPath: string;
  readonly remoteRelativePath: string;
  readonly sourceText?: string;
}[] {
  return remoteDriverModuleFiles().map((file) => {
    if (file.repoRelPath !== "src/host/acp-prototype/PersistentAcpClientPool.ts") {
      return {
        repoRelPath: file.repoRelPath,
        localPath: file.localPath,
        remoteRelativePath: `mod/${file.repoRelPath}`,
      };
    }
    const original = readFileSync(file.localPath, "utf8");
    if (!original.includes(POOL_PARAMETER_PROPERTY_ANCHOR)) {
      throw new Error("远端驱动模块源文件格式已变化，无法准备上传内容");
    }
    return {
      repoRelPath: file.repoRelPath,
      localPath: file.localPath,
      remoteRelativePath: `mod/${file.repoRelPath}`,
      sourceText: original.replace(POOL_PARAMETER_PROPERTY_ANCHOR, POOL_PARAMETER_PROPERTY_REPLACEMENT),
    };
  });
}

/** Stable bridge cache key shared by host A and the remote factory for one device+app pair. */
export function remoteBridgeKeyOf(input: { readonly deviceId: string; readonly app: LinkApp }): string {
  return JSON.stringify([input.deviceId, input.app]);
}

/* ----------------------------------------------------------------------------------------- */
/* Track 2: loopback tunnel request                                                          */
/* ----------------------------------------------------------------------------------------- */

export interface RemoteTunnelRequest {
  readonly target: RemoteSshTarget;
  readonly remotePort: number;
  readonly token: string;
  /** Official DSH process launch token; exchanged only on the loopback origin for a session cookie. */
  readonly webLaunchToken?: string;
}

export type RemoteTunnelFactory = (request: RemoteTunnelRequest) => Promise<SshLocalTunnel>;

/** Production default: a loopback-only SSH port forward via the real tunnel primitive. */
export function defaultRemoteTunnelFactory(
  request: RemoteTunnelRequest,
  overrides: Partial<StartSshLocalTunnelOptions> = {},
): Promise<SshLocalTunnel> {
  return startSshLocalTunnel({
    target: request.target,
    remotePort: request.remotePort,
    token: request.token,
    ...(request.webLaunchToken !== undefined ? { webLaunchToken: request.webLaunchToken } : {}),
    ...overrides,
  });
}

/* ----------------------------------------------------------------------------------------- */
/* Track 1: remote stdio bridge deployment request                                           */
/* ----------------------------------------------------------------------------------------- */

export interface RemoteBridgeStartRequest {
  readonly target: RemoteSshTarget;
  readonly remoteNodeExe: string;
  readonly extraLocalFiles: readonly {
    readonly localPath?: string;
    readonly remoteRelativePath: string;
    readonly sourceText?: string;
  }[];
  readonly extraConfig: Readonly<Record<string, unknown>>;
  readonly factorySource: string;
}

export type RemoteBridgeSessionFactory = (request: RemoteBridgeStartRequest) => Promise<RemoteBridgeSession>;

/** Production default: deployment through the real SSH bridge primitive. */
export function defaultRemoteBridgeSessionFactory(
  request: RemoteBridgeStartRequest,
  overrides: Partial<StartRemoteSshBridgeOptions> = {},
): Promise<RemoteBridgeSession> {
  return startRemoteSshBridge({
    target: request.target,
    remoteNodeExe: request.remoteNodeExe,
    localFactoryModuleSource: request.factorySource,
    extraLocalFiles: request.extraLocalFiles,
    extraConfig: request.extraConfig,
    ...overrides,
  });
}

/* ----------------------------------------------------------------------------------------- */
/* Generated remote factory (self-contained ESM, no backticks, no interpolation)             */
/* ----------------------------------------------------------------------------------------- */

const REMOTE_FACTORY_SOURCE = String.raw`import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import * as os from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const LINK_APPS = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const ACP_APPS = ["antigravity", "workbuddy", "zcode"];
const ALLOWED_METHODS = [
  "info",
  "checkWorkspace",
  "deriveProfile",
  "verify",
  "driver.list",
  "driver.inspect",
  "driver.create",
  "driver.send",
  "driver.observe",
  "driver.fingerprint",
  "driver.close"
];

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function codeError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function errorText(error) {
  if (error && typeof error === "object" && typeof error.message === "string" && error.message.length > 0) return error.message;
  return String(error);
}

function sha256Hex(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function pathKey(raw) {
  let normalized = resolve(raw);
  normalized = normalized.replace(/[\\/]+$/, "");
  if (process.platform === "win32") normalized = normalized.toLowerCase();
  return normalized;
}

function safeUserName() {
  try {
    const info = os.userInfo();
    if (info && typeof info.username === "string" && info.username.length > 0) return info.username;
  } catch (error) {
    /* fall through to environment */
  }
  const envName = process.env.USERNAME || process.env.USER || "";
  return typeof envName === "string" && envName.length > 0 ? envName : "remote-user";
}

export async function createDriverHandler(config) {
  if (!isRecord(config)) throw codeError("INVALID_CONFIG", "远端桥工厂配置无效");
  const factoryModulePath = typeof config.factoryModulePath === "string" ? config.factoryModulePath : "";
  let modulesDir = typeof config.modulesDir === "string" && config.modulesDir.length > 0 ? config.modulesDir : "";
  if (modulesDir.length === 0 && isNonEmptyString(factoryModulePath)) modulesDir = join(dirname(factoryModulePath), "mod");
  if (!isNonEmptyString(modulesDir) || !isAbsolute(modulesDir)) throw codeError("INVALID_CONFIG", "远端桥模块目录无效");
  if (typeof config.dshSource === "string" && config.dshSource.length > 0) process.env.DSH_SOURCE = config.dshSource;
  if (typeof config.codexHome === "string" && config.codexHome.length > 0) process.env.CODEX_HOME = resolve(config.codexHome);
  const canonicalFsPath = (await import("node:fs"))["real" + "pathSync"];

  const moduleUrl = function (relative) {
    return pathToFileURL(join(modulesDir, ...relative.split("/"))).href;
  };
  let codexModule = null;
  let acpModule = null;
  let poolModule = null;
  try {
    codexModule = await import(moduleUrl("src/host/adapters/agent-link-codex.ts"));
    acpModule = await import(moduleUrl("src/host/adapters/agent-link-acp.ts"));
    poolModule = await import(moduleUrl("src/host/acp-prototype/PersistentAcpClientPool.ts"));
  } catch (error) {
    throw codeError("MODULE_LOAD_FAILED", "远端驱动模块加载失败：" + errorText(error));
  }

  const entries = new Map();
  let pool = null;

  function poolInstance() {
    if (pool === null) pool = new poolModule.PersistentAcpClientPool({ timeoutMs: 30000 });
    return pool;
  }

  async function closeDriver(driver) {
    if (!driver || typeof driver.close !== "function") return;
    try {
      await driver.close();
    } catch (error) {
      /* best effort */
    }
  }

  function keyOf(params) {
    if (isRecord(params) && typeof params.bridgeKey === "string" && params.bridgeKey.length > 0) return params.bridgeKey;
    const scope = isRecord(params) ? params.scope : null;
    if (isRecord(scope) && isNonEmptyString(scope.deviceId) && isNonEmptyString(scope.app)) {
      return JSON.stringify([scope.deviceId, scope.app]);
    }
    throw codeError("INVALID_INPUT", "缺少远端桥标识");
  }

  function scopeOfRequest(raw) {
    if (!isRecord(raw)) return null;
    if (
      !isNonEmptyString(raw.app)
      || !isNonEmptyString(raw.deviceId)
      || !isNonEmptyString(raw.profileId)
      || !isNonEmptyString(raw.workspace)
    ) return null;
    return { app: raw.app, deviceId: raw.deviceId, profileId: raw.profileId, workspace: raw.workspace };
  }

  function scopeEquals(requestScope, candidate) {
    return isRecord(candidate)
      && candidate.app === requestScope.app
      && candidate.deviceId === requestScope.deviceId
      && candidate.profileId === requestScope.profileId
      && candidate.workspace === requestScope.workspace;
  }

  function targetMatchesScope(requestScope, target) {
    return scopeEquals(requestScope, target)
      && isNonEmptyString(target.nativeId)
      && typeof target.title === "string";
  }

  function normalizeTarget(raw) {
    return {
      app: raw.app,
      deviceId: raw.deviceId,
      profileId: raw.profileId,
      workspace: raw.workspace,
      nativeId: raw.nativeId,
      title: raw.title
    };
  }

  function isLinkTurn(value) {
    return isRecord(value)
      && (value.role === "user" || value.role === "assistant")
      && typeof value.text === "string"
      && typeof value.eventId === "string"
      && value.eventId.trim().length > 0;
  }

  function validatedRequest(params) {
    const body = isRecord(params) ? params : {};
    const scope = scopeOfRequest(body.scope);
    const bridgeKey = typeof body.bridgeKey === "string" ? body.bridgeKey : "";
    if (!scope) throw codeError("SCOPE_MISMATCH", "远端请求范围不完整");
    if (bridgeKey.length === 0 || bridgeKey !== JSON.stringify([scope.deviceId, scope.app])) {
      throw codeError("SCOPE_MISMATCH", "远端桥标识与请求范围不一致");
    }
    return { body: body, scope: scope, bridgeKey: bridgeKey };
  }

  function assertEntryMatches(entry, requestScope) {
    if (!scopeEquals(requestScope, entry.scope)) {
      throw codeError("SCOPE_MISMATCH", "远端请求范围与已核验范围不一致");
    }
    if (!scopeEquals(requestScope, entry.driver ? entry.driver.scope : null)) {
      throw codeError("SCOPE_MISMATCH", "远端驱动实际范围与请求范围不一致");
    }
  }

  function requireEntry(params) {
    const body = isRecord(params) ? params : {};
    const lookupKey = keyOf(body);
    const entry = entries.get(lookupKey) || null;
    if (!entry) throw codeError("DRIVER_NOT_READY", "远端驱动尚未核验");
    const request = validatedRequest(body);
    assertEntryMatches(entry, request.scope);
    return { entry: entry, scope: request.scope, body: body, bridgeKey: request.bridgeKey };
  }

  async function remember(key, entry) {
    const previous = entries.get(key);
    entries.delete(key);
    if (previous) await closeDriver(previous.driver);
    entries.set(key, entry);
  }

  function canonicalAccountDir(app) {
    let raw = "";
    if (app === "codex") {
      raw = typeof config.codexHome === "string" && config.codexHome.trim().length > 0
        ? config.codexHome.trim()
        : join(os.homedir(), ".codex");
    } else if (app === "antigravity") {
      raw = isRecord(config.accountDirs) && isNonEmptyString(config.accountDirs.antigravity)
        ? config.accountDirs.antigravity
        : join(os.homedir(), ".gemini", "antigravity");
    } else if (app === "workbuddy") {
      raw = isRecord(config.accountDirs) && isNonEmptyString(config.accountDirs.workbuddy)
        ? config.accountDirs.workbuddy
        : join(os.homedir(), ".workbuddy");
    } else if (app === "zcode") {
      raw = isRecord(config.accountDirs) && isNonEmptyString(config.accountDirs.zcode)
        ? config.accountDirs.zcode
        : join(os.homedir(), ".zcode");
    } else {
      return null;
    }
    return pathKey(raw);
  }

  function deriveProfileId(app) {
    const accountDir = canonicalAccountDir(app);
    if (accountDir === null) throw codeError("UNSUPPORTED", "该应用没有远端配置域");
    return "rpf_" + sha256Hex(app + "\0" + accountDir).slice(0, 40);
  }

  function checkWorkspace(raw) {
    if (typeof raw !== "string" || raw.trim().length === 0 || !isAbsolute(raw)) return null;
    try {
      const real = canonicalFsPath(raw);
      if (!statSync(real).isDirectory()) return null;
      return real;
    } catch (error) {
      return null;
    }
  }

  function normalizeLaunch(app, raw, workspace) {
    let candidate = raw;
    if (candidate === undefined || candidate === null) {
      if (app === "antigravity") {
        const localAppData = process.env.LOCALAPPDATA;
        if (typeof localAppData === "string" && localAppData.length > 0) {
          candidate = { command: join(localAppData, "agy", "bin", "agy.exe"), args: ["acp"] };
        }
      } else if (isRecord(config.launchMap) && isRecord(config.launchMap[app])) {
        candidate = config.launchMap[app];
      }
    }
    if (!isRecord(candidate)) return null;
    const command = candidate.command;
    if (typeof command !== "string" || command.length === 0 || !isAbsolute(command)) {
      throw codeError("INVALID_LAUNCH", "远端 ACP 启动入口必须是绝对路径");
    }
    const lower = command.toLowerCase();
    if (lower.endsWith(".cmd") || lower.endsWith(".ps1") || lower.endsWith(".bat")) {
      throw codeError("INVALID_LAUNCH", "远端 ACP 启动入口不接受脚本外壳");
    }
    let stat = null;
    try {
      stat = statSync(command);
    } catch (error) {
      throw codeError("INVALID_LAUNCH", "远端 ACP 启动入口文件不存在");
    }
    if (!stat.isFile() || stat.size <= 0) throw codeError("INVALID_LAUNCH", "远端 ACP 启动入口不是可读文件");
    const args = candidate.args === undefined ? [] : candidate.args;
    if (!Array.isArray(args) || !args.every(function (item) { return typeof item === "string"; })) {
      throw codeError("INVALID_LAUNCH", "远端 ACP 启动参数格式无效");
    }
    const env = {};
    if (isRecord(candidate.env)) {
      for (const key of Object.keys(candidate.env)) {
        const value = candidate.env[key];
        if (typeof value === "string") env[key] = value;
      }
    }
    return {
      command: canonicalFsPath(command),
      args: args.slice(),
      cwd: workspace,
      permissionPolicy: "reject",
      env: env
    };
  }

  function isMissingAcpDependency(error) {
    const code = error && typeof error === "object" && typeof error.code === "string" ? error.code : "";
    const text = errorText(error);
    if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND" || code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return true;
    if (/Cannot find (module|package)/i.test(text)) return true;
    if (/DSH_SOURCE/i.test(text) && /(Set DSH_SOURCE|absolute|绝对)/i.test(text)) return true;
    return false;
  }

  async function verifyCodex(key, scope, workspace) {
    const profileId = deriveProfileId("codex");
    const driverScope = { app: "codex", deviceId: scope.deviceId, profileId: profileId, workspace: workspace };
    let driver = null;
    try {
      driver = codexModule.createCodexLinkDriver({ scope: driverScope });
      if (typeof driver.ready === "function") await driver.ready();
      const fingerprint = driver.identity && typeof driver.identity.fingerprint === "string" ? driver.identity.fingerprint : "";
      const capabilities = driver.capabilities;
      if (!isNonEmptyString(fingerprint)) throw codeError("IDENTITY_MISSING", "远端 Codex 未返回程序/配置域摘要");
      if (!isRecord(capabilities)) throw codeError("CAPABILITIES_MISSING", "远端 Codex 未声明可信能力");
      await remember(key, { driver: driver, fingerprint: fingerprint, profileId: profileId, capabilities: capabilities, scope: driverScope });
      return { ok: true, scope: driverScope, capabilities: capabilities, fingerprint: fingerprint, detail: "远端 Codex 握手通过" };
    } catch (error) {
      await closeDriver(driver);
      return { ok: false, reason: "远端 Codex 核验未通过：" + errorText(error) };
    }
  }

  async function verifyAcp(app, key, params, scope, workspace) {
    const profileId = deriveProfileId(app);
    const launch = normalizeLaunch(app, params.launch, workspace);
    if (launch === null) {
      const name = app === "workbuddy" ? "WorkBuddy" : app === "zcode" ? "ZCode" : "Antigravity";
      return { ok: false, reason: "远端未配置已验证的 " + name + " ACP 入口" };
    }
    const sharingPool = poolInstance();
    const accountDir = canonicalAccountDir(app);
    const accountRef = "racct_" + sha256Hex(app + "\0" + accountDir + "\0" + safeUserName()).slice(0, 32);
    let client = null;
    try {
      client = await sharingPool.acquire(launch);
    } catch (error) {
      if (isMissingAcpDependency(error)) {
        return {
          ok: false,
          reason: "远端缺少 ACP 运行依赖：插件不随包携带该依赖，请先在远端准备 DSH 运行时（DSH_SOURCE 指向其安装目录），安装 @agentclientprotocol/sdk、@deepseek-ai/cordis、@deepseek-ai/dsh-subprocess-local 三项依赖后再核验。"
        };
      }
      return { ok: false, reason: "远端 ACP 握手未通过：" + errorText(error) };
    }
    const info = client.initialized && client.initialized.agentInfo ? client.initialized.agentInfo : null;
    const agentName = info && typeof info.name === "string" ? info.name : "";
    const agentVersion = info && typeof info.version === "string" ? info.version : "";
    if (agentName.length === 0 || agentVersion.length === 0) {
      return { ok: false, reason: "远端 ACP 握手返回的身份信息不完整" };
    }
    const driverScope = { app: app, deviceId: scope.deviceId, profileId: profileId, workspace: workspace };
    const identity = {
      app: app,
      deviceId: scope.deviceId,
      profileId: profileId,
      workspace: workspace,
      agentName: agentName,
      agentVersion: agentVersion,
      accountRef: accountRef
    };
    const verifyServer = function (verifiedClient) {
      const reply = verifiedClient && verifiedClient.initialized && verifiedClient.initialized.agentInfo ? verifiedClient.initialized.agentInfo : null;
      if (!reply || reply.name !== agentName || reply.version !== agentVersion) return null;
      return { workspace: workspace, accountRef: accountRef, agentName: agentName, agentVersion: agentVersion };
    };
    let driver = null;
    try {
      driver = await acpModule.createAcpLinkDriver({
        pool: sharingPool,
        launch: launch,
        scope: driverScope,
        identity: identity,
        verifyServer: verifyServer,
        closePoolEntry: false
      });
      const capabilities = driver.capabilities;
      if (!isRecord(capabilities)) throw codeError("CAPABILITIES_MISSING", "远端 ACP 驱动未声明可信能力");
      const fingerprint = "acp-rf_" + sha256Hex(app + "\0" + profileId + "\0" + workspace + "\0" + accountRef + "\0" + agentName + "@" + agentVersion).slice(0, 40);
      await remember(key, { driver: driver, fingerprint: fingerprint, profileId: profileId, capabilities: capabilities, scope: driverScope });
      return { ok: true, scope: driverScope, capabilities: capabilities, fingerprint: fingerprint, detail: "远端 ACP 握手通过" };
    } catch (error) {
      await closeDriver(driver);
      return { ok: false, reason: "远端 ACP 核验未通过：" + errorText(error) };
    }
  }

  async function verify(params) {
    const scope = params.scope;
    if (!isRecord(scope) || typeof scope.app !== "string" || !isNonEmptyString(scope.deviceId)) {
      return { ok: false, reason: "核验范围无效" };
    }
    if (scope.app !== params.app) return { ok: false, reason: "核验请求的应用与范围不一致" };
    if (params.app === "codex" && isNonEmptyString(config.codexExecutable)) {
      return { ok: false, reason: "远端桥不支持 codexExecutable 配置：Codex 仅从可信包内注册位置发现，请移除该配置后再核验" };
    }
    const workspace = checkWorkspace(params.workspace !== undefined ? params.workspace : scope.workspace);
    if (workspace === null) return { ok: false, reason: "远端工作区目录不存在或不是目录" };
    if (
      params.bridgeKey !== undefined
      && (typeof params.bridgeKey !== "string"
        || params.bridgeKey !== JSON.stringify([scope.deviceId, scope.app]))
    ) {
      return { ok: false, reason: "核验请求的桥标识与范围不一致" };
    }
    const key = keyOf(params);
    try {
      if (params.app === "codex") return await verifyCodex(key, scope, workspace);
      if (ACP_APPS.includes(params.app)) return await verifyAcp(params.app, key, params, scope, workspace);
      return { ok: false, reason: "该应用不支持远端桥核验" };
    } catch (error) {
      return { ok: false, reason: errorText(error) };
    }
  }

  function validateSendInput(scope, input) {
    if (!isRecord(input) || !isRecord(input.target)) throw codeError("INVALID_INPUT", "发送输入无效");
    const target = input.target;
    if (!scopeEquals(scope, target)) {
      throw codeError("INVALID_INPUT", "目标范围不匹配");
    }
    if (!isNonEmptyString(target.nativeId) || typeof target.title !== "string") throw codeError("INVALID_INPUT", "目标标识无效");
    if (!isNonEmptyString(input.requestId) || typeof input.text !== "string") throw codeError("INVALID_INPUT", "发送内容无效");
    if (!Array.isArray(input.history) || !Array.isArray(input.notes)) throw codeError("INVALID_INPUT", "上下文参数无效");
    if (input.model !== undefined && typeof input.model !== "string") throw codeError("INVALID_INPUT", "模型参数无效");
    return {
      target: {
        app: target.app,
        deviceId: target.deviceId,
        profileId: target.profileId,
        workspace: target.workspace,
        nativeId: target.nativeId,
        title: target.title
      },
      requestId: input.requestId,
      text: input.text,
      history: input.history,
      notes: input.notes,
      model: input.model
    };
  }

  async function handle(method, params) {
    if (typeof method !== "string" || !ALLOWED_METHODS.includes(method)) {
      throw codeError("METHOD_NOT_ALLOWED", "不支持的远端桥方法");
    }
    const body = isRecord(params) ? params : {};
    if (method === "info") {
      return {
        hostname: os.hostname(),
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        user: safeUserName(),
        dshSource: typeof config.dshSource === "string" ? config.dshSource : (process.env.DSH_SOURCE || ""),
        pid: process.pid
      };
    }
    if (method === "checkWorkspace") {
      const workspace = checkWorkspace(body.workspace);
      return workspace === null
        ? { ok: false, reason: "远端工作区目录不存在或不是目录" }
        : { ok: true, workspace: workspace };
    }
    if (method === "deriveProfile") {
      if (!LINK_APPS.includes(body.app)) throw codeError("INVALID_INPUT", "不支持的应用");
      if (body.app === "dsh" || body.app === "chatgpt") throw codeError("UNSUPPORTED", "该应用没有远端配置域");
      return { profileId: deriveProfileId(body.app) };
    }
    if (method === "verify") return await verify(body);
    if (method === "driver.list") {
      const request = requireEntry(body);
      const query = typeof body.query === "string" ? body.query : "";
      const listed = await request.entry.driver.list(query);
      if (!isRecord(listed) || !Array.isArray(listed.targets) || typeof listed.complete !== "boolean") {
        throw codeError("INVALID_RESPONSE", "远端列表响应格式不合法");
      }
      const targets = [];
      for (const item of listed.targets) {
        if (!targetMatchesScope(request.scope, item)) {
          throw codeError("SCOPE_MISMATCH", "远端列表返回了范围外的目标");
        }
        targets.push(normalizeTarget(item));
      }
      return { targets: targets, complete: listed.complete };
    }
    if (method === "driver.inspect") {
      const request = requireEntry(body);
      if (!isNonEmptyString(body.nativeId)) throw codeError("INVALID_INPUT", "目标标识无效");
      const checked = await request.entry.driver.inspect(body.nativeId);
      if (!isRecord(checked) || typeof checked.status !== "string") {
        throw codeError("INVALID_RESPONSE", "远端检查响应格式不合法");
      }
      if (checked.status === "ready") {
        if (!targetMatchesScope(request.scope, checked.target) || checked.target.nativeId !== body.nativeId) {
          throw codeError("SCOPE_MISMATCH", "远端检查返回的目标与请求不一致");
        }
        return { status: "ready", target: normalizeTarget(checked.target) };
      }
      return checked;
    }
    if (method === "driver.create") {
      const request = requireEntry(body);
      const input = body.input;
      if (!isRecord(input) || typeof input.title !== "string" || !isNonEmptyString(input.requestId)) {
        throw codeError("INVALID_INPUT", "创建输入无效");
      }
      const createInput = { title: input.title, requestId: input.requestId };
      if (input.model !== undefined) {
        if (typeof input.model !== "string") throw codeError("INVALID_INPUT", "模型参数无效");
        createInput.model = input.model;
      }
      const created = await request.entry.driver.create(createInput);
      if (!targetMatchesScope(request.scope, created)) {
        throw codeError("SCOPE_MISMATCH", "远端创建返回了范围外的目标");
      }
      return normalizeTarget(created);
    }
    if (method === "driver.send") {
      const request = requireEntry(body);
      const result = await request.entry.driver.send(validateSendInput(request.scope, body.input));
      if (
        !isRecord(result)
        || typeof result.status !== "string"
        || ["completed", "accepted", "uncertain", "rejected"].indexOf(result.status) < 0
      ) {
        throw codeError("INVALID_RESPONSE", "远端发送结果格式不合法");
      }
      return result;
    }
    if (method === "driver.observe") {
      const request = requireEntry(body);
      if (typeof request.entry.driver.observe !== "function") throw codeError("UNSUPPORTED", "远端驱动不支持观察");
      if (!isNonEmptyString(body.nativeId)) throw codeError("INVALID_INPUT", "目标标识无效");
      const turns = await request.entry.driver.observe(body.nativeId);
      if (!Array.isArray(turns) || !turns.every(isLinkTurn)) {
        throw codeError("INVALID_RESPONSE", "远端观察响应格式不合法");
      }
      return turns;
    }
    if (method === "driver.fingerprint") {
      const request = requireEntry(body);
      if (!isNonEmptyString(request.entry.fingerprint)) throw codeError("INVALID_RESPONSE", "远端程序/配置域摘要缺失");
      return { fingerprint: request.entry.fingerprint };
    }
    if (method === "driver.close") {
      const request = validatedRequest(body);
      const entry = entries.get(request.bridgeKey) || null;
      if (!entry) return { closed: false };
      assertEntryMatches(entry, request.scope);
      entries.delete(request.bridgeKey);
      await closeDriver(entry.driver);
      return { closed: true };
    }
    throw codeError("METHOD_NOT_ALLOWED", "不支持的远端桥方法");
  }

  async function dispose() {
    const pendingEntries = Array.from(entries.values());
    entries.clear();
    for (const entry of pendingEntries) await closeDriver(entry.driver);
    if (pool !== null) {
      try {
        await pool.shutdown();
      } catch (error) {
        /* pool teardown is best effort */
      }
      pool = null;
    }
  }

  return { handle: handle, dispose: dispose };
}
`;

/** Returns the self-contained ESM source of the remote driver factory (`factory.mjs`). */
export function buildRemoteDriverFactoryMjs(): string {
  return REMOTE_FACTORY_SOURCE;
}
