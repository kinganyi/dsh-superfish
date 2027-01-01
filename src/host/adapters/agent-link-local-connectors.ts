/**
 * Host-trusted registry of explicitly installed local background connectors
 * (WorkBuddy / ZCode only).
 *
 * Security invariants:
 *  - The registry is built exclusively from the host plugin's own trusted config
 *    (`agentLinkLocalConnectors`). It never reads commands, arguments, scripts,
 *    environment variables or trust claims from HTTP requests, messages or the
 *    frontend-style `selections`.
 *  - Default is unconfigured: nothing is registered and nothing starts. Reading
 *    the catalog only evaluates config/file metadata and never launches a process.
 *  - The fixed invocation is owned by this module: WorkBuddy is limited to the
 *    official independent CodeBuddy Code CLI (`codebuddy.exe --acp`); ZCode is
 *    limited to an explicitly registered dedicated compatible-protocol connector
 *    (`zcode-acp-connector.exe`, no arguments). Desktop launchers, versioned
 *    desktop executables, embedded lite packages, private app-server endpoints,
 *    interpreters, batch/script files and free-form arguments are rejected.
 *  - The fixed environment mapping is also owned by this module and cannot be
 *    supplied by config, HTTP or messages: WorkBuddy gets the official CLI
 *    `CODEBUDDY_CONFIG_DIR` override; the ZCode dedicated compatible connector gets
 *    the host-defined contract variable `ZCODE_ACP_CONFIG_DIR` (not a verified
 *    official ZCode CLI variable and not an official app-server interface).
 *  - Registered configuration paths are kept separate from the existing desktop
 *    data domains (`~/.workbuddy`, `~/.zcode`). WorkBuddy defaults to the official
 *    `~/.codebuddy` CLI path; ZCode requires an explicit dedicated `configDir`.
 *    The path is passed to the connector through the fixed environment variable,
 *    but whether the real connector program actually reads that path has not been
 *    verified against real programs; no runtime isolation is claimed.
 *    Profiles, account tags and fingerprints are derived from the actual service
 *    identity and include the executable/registered path, environment contract and
 *    file digest.
 *  - No official account is proven here: WorkBuddy/ZCode account assurance stays
 *    "unverified" in the shared contract and requires manual confirmation.
 */
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { AcpLaunch } from "../acp-prototype/PersistentAcpClientPool.ts";
import { isAgentLinkLocalPath } from "../routes/agent-link-routes.ts";

export const LOCAL_CONNECTOR_APPS = ["workbuddy", "zcode"] as const;
export type LocalConnectorApp = (typeof LOCAL_CONNECTOR_APPS)[number];

export interface LocalConnectorRegistrationConfig {
  /** Absolute path of the host-installed native connector program. */
  readonly executable: string;
  /** Expected SHA256 (64 hexadecimal characters) of the exact executable file. */
  readonly sha256: string;
  /** Expected protocol service name (`agentInfo.name` from the ACP initialize handshake). */
  readonly serverName: string;
  /**
   * Trusted configuration/data path for this independent connector. The host passes it to the
   * connector through the fixed environment variable for the app; whether the real program
   * reads it has not been verified. WorkBuddy defaults to the official `~/.codebuddy`; ZCode
   * requires an explicit dedicated directory.
   */
  readonly configDir?: string;
}

export interface AgentLinkLocalConnectorsConfig {
  readonly workbuddy?: LocalConnectorRegistrationConfig;
  readonly zcode?: LocalConnectorRegistrationConfig;
}

export interface NormalizedLocalConnector {
  readonly app: LocalConnectorApp;
  readonly kind: "codebuddy-cli" | "zcode-compatible-connector";
  readonly executable: string;
  readonly sha256: string;
  readonly serverName: string;
  readonly configDir: string;
  readonly args: readonly string[];
  readonly configDigest: string;
}

export type LocalConnectorState = "unconfigured" | "restricted" | "ready";

export interface LocalConnectorEvaluation {
  readonly app: LocalConnectorApp;
  readonly state: LocalConnectorState;
  /** Accurate, actionable reason for unconfigured/restricted states; summary for ready. */
  readonly reason: string;
  readonly connector?: NormalizedLocalConnector;
}

export interface LocalConnectorRegistry {
  readonly apps: readonly LocalConnectorApp[];
  evaluate(app: LocalConnectorApp): LocalConnectorEvaluation;
  launchFor(connector: NormalizedLocalConnector, workspace: string): AcpLaunch;
  profileIdFor(connector: NormalizedLocalConnector): string;
  accountRefFor(connector: NormalizedLocalConnector, userName: string): string;
  fingerprintFor(
    connector: NormalizedLocalConnector,
    workspace: string,
    accountRef: string,
    agentName: string,
    agentVersion: string,
  ): string;
  configDigestOf(connector: NormalizedLocalConnector): string;
}

export const LOCAL_CONNECTOR_FIELDS: readonly string[] = ["executable", "sha256", "serverName", "configDir"];

export const LOCAL_CONNECTOR_EXECUTABLES: Readonly<Record<LocalConnectorApp, readonly string[]>> = {
  workbuddy: process.platform === "win32" ? ["codebuddy.exe"] : ["codebuddy"],
  zcode: process.platform === "win32" ? ["zcode-acp-connector.exe"] : ["zcode-acp-connector"],
};

/**
 * Fixed host-owned environment keys for passing the registered configuration path to the
 * connector. WorkBuddy's key is the documented override for the official independent
 * CodeBuddy Code CLI; ZCode's key is a host-defined contract for an explicitly registered
 * dedicated compatible-protocol connector, not a verified official ZCode CLI variable.
 */
export const LOCAL_CONNECTOR_CONFIG_ENV_KEYS: Readonly<Record<LocalConnectorApp, string>> = Object.freeze({
  workbuddy: "CODEBUDDY_CONFIG_DIR",
  zcode: "ZCODE_ACP_CONFIG_DIR",
});

export function localConnectorConfigEnvKey(app: LocalConnectorApp): string {
  return LOCAL_CONNECTOR_CONFIG_ENV_KEYS[app];
}

interface LocalConnectorSpec {
  readonly app: LocalConnectorApp;
  readonly displayName: string;
  readonly kind: NormalizedLocalConnector["kind"];
  readonly allowedNames: readonly string[];
  readonly fixedArgs: readonly string[];
  readonly configDirEnvKey: string;
  readonly desktopNames: readonly string[];
  readonly requiresConfigDir: boolean;
}

const LOCAL_CONNECTOR_SPECS: Readonly<Record<LocalConnectorApp, LocalConnectorSpec>> = {
  workbuddy: {
    app: "workbuddy",
    displayName: "WorkBuddy",
    kind: "codebuddy-cli",
    allowedNames: LOCAL_CONNECTOR_EXECUTABLES.workbuddy,
    fixedArgs: ["--acp"],
    configDirEnvKey: LOCAL_CONNECTOR_CONFIG_ENV_KEYS.workbuddy,
    desktopNames: ["workbuddy.exe", "workbuddy-app.exe", "workbuddy ai.exe"],
    requiresConfigDir: false,
  },
  zcode: {
    app: "zcode",
    displayName: "ZCode",
    kind: "zcode-compatible-connector",
    allowedNames: LOCAL_CONNECTOR_EXECUTABLES.zcode,
    fixedArgs: [],
    configDirEnvKey: LOCAL_CONNECTOR_CONFIG_ENV_KEYS.zcode,
    desktopNames: ["zcode.exe", "zcode-app.exe", "zcode ai.exe"],
    requiresConfigDir: true,
  },
};

const GENERIC_FORBIDDEN_NAMES = new Set([
  "workbuddy.exe",
  "workbuddy-app.exe",
  "zcode.exe",
  "zcode-app.exe",
  "node.exe",
  "node",
  "electron.exe",
  "electron",
  "cmd.exe",
  "powershell.exe",
  "pwsh.exe",
  "wscript.exe",
  "cscript.exe",
  "python.exe",
  "python",
  "python3.exe",
  "bun.exe",
  "deno.exe",
  "deno",
]);

const SHA256_RE = /^[0-9a-fA-F]{64}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_SERVER_NAME_LENGTH = 128;
const MAX_CONFIG_DIR_LENGTH = 4096;
const HASH_CHUNK_BYTES = 1024 * 1024;

export function isLocalConnectorApp(value: unknown): value is LocalConnectorApp {
  return value === "workbuddy" || value === "zcode";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ownValue(record: Record<string, unknown>, key: string): unknown {
  try {
    return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
  } catch {
    return undefined;
  }
}

function safeFieldName(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_.$-]/g, "?").slice(0, 40);
  return cleaned.length > 0 ? cleaned : "?";
}

function homeDir(): string | null {
  try {
    const home = homedir();
    return typeof home === "string" && home.length > 0 && isAbsolute(home) ? home : null;
  } catch {
    return null;
  }
}

/** Canonical path key: realpath when present, lexical resolve otherwise; Windows lowercased. */
function canonicalPathKey(raw: string): string {
  let real = raw;
  try {
    real = realpathSync.native(raw);
  } catch {
    real = resolve(raw);
  }
  real = real.replace(/[\\/]+$/, "");
  if (real.length === 0) real = resolve(raw);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function pathContains(parentKey: string, childKey: string): boolean {
  if (parentKey === childKey) return true;
  const sep = process.platform === "win32" ? "\\" : "/";
  const withSep = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return childKey.startsWith(withSep);
}

function executableNameAllowed(app: LocalConnectorApp, filePath: string): boolean {
  const name = basename(filePath);
  const spec = LOCAL_CONNECTOR_SPECS[app];
  if (process.platform === "win32") {
    const lower = name.toLowerCase();
    return spec.allowedNames.some((allowed) => allowed.toLowerCase() === lower);
  }
  return spec.allowedNames.includes(name);
}

function desktopExecutableName(app: LocalConnectorApp, filePath: string): boolean {
  const lower = basename(filePath).toLowerCase();
  return LOCAL_CONNECTOR_SPECS[app].desktopNames.includes(lower);
}

function forbiddenProgramName(filePath: string): boolean {
  return GENERIC_FORBIDDEN_NAMES.has(basename(filePath).toLowerCase());
}

/** Native executable header: PE on Windows, ELF/Mach-O on POSIX. Text/script placeholders fail. */
function hasNativeExecutableHeader(realPath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(realPath, "r");
    const header = Buffer.alloc(4);
    const count = readSync(fd, header, 0, 4, 0);
    if (process.platform === "win32") return count >= 2 && header[0] === 0x4d && header[1] === 0x5a;
    if (count >= 4 && header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46) return true;
    if (count < 4) return false;
    const magic = header.readUInt32BE(0);
    return magic === 0xfeedface || magic === 0xfeedfacf || magic === 0xcafebabe
      || magic === 0xcefaedfe || magic === 0xcffaedfe;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function hashFileSync(realPath: string): string {
  const hash = createHash("sha256");
  const fd = openSync(realPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

function desktopDomainKeys(app: LocalConnectorApp): string[] {
  const keys = new Set<string>();
  const home = homeDir();
  if (home !== null) {
    keys.add(canonicalPathKey(app === "workbuddy" ? join(home, ".workbuddy") : join(home, ".zcode")));
  }
  const envList = app === "workbuddy"
    ? ["WORKBUDDY_HOME", "WORKBUDDY_DATA_DIR"]
    : ["ZCODE_HOME", "ZCODE_DATA_BASE_DIR"];
  for (const name of envList) {
    const raw = process.env[name];
    if (typeof raw === "string" && raw.length > 0 && isAbsolute(raw) && isAgentLinkLocalPath(raw)) {
      keys.add(canonicalPathKey(raw));
      if (app === "zcode" && name === "ZCODE_DATA_BASE_DIR") {
        keys.add(canonicalPathKey(join(raw, ".zcode")));
      }
    }
  }
  // Cross-app isolation: neither desktop data domain is a valid independent connector domain.
  if (home !== null) {
    keys.add(canonicalPathKey(join(home, ".workbuddy")));
    keys.add(canonicalPathKey(join(home, ".zcode")));
  }
  return [...keys];
}

/** Join UI copy fragments so each literal stays readable without huge single strings. */
function m(...parts: readonly string[]): string {
  return parts.join("");
}

export function localConnectorUnconfiguredReason(app: LocalConnectorApp): string {
  if (app === "workbuddy") {
    return m(
      "未配置 WorkBuddy 独立后台连接器：宿主未经证实不会启动桌面程序。",
      "请在受信任的插件配置 agentLinkLocalConnectors.workbuddy 显式登记官方独立 CodeBuddy Code 命令行原生程序 codebuddy.exe、预期 SHA256 与预期协议服务名。",
      "固定以 --acp 启动；未登记时不使用前端候选路径或内嵌精简包。",
      "官方连接器配置完成并通过 ACP 探测握手后才可使用。",
    );
  }
  return m(
    "未配置 ZCode 独立后台连接器：宿主未经证实不会启动桌面程序或 ZCode app-server 私有接口。",
    "请在受信任的插件配置 agentLinkLocalConnectors.zcode 显式登记专用兼容协议连接器。",
    "固定原生程序 zcode-acp-connector.exe、预期 SHA256、预期协议服务名与独立 configDir，固定无参数启动。",
    "未登记时不使用前端候选路径，桌面侧栏与后台接续均未证实。",
    "专用连接器配置完成并通过 ACP 探测握手后才可使用。",
  );
}

const ROOT_FORMAT_REASON = m(
  "agentLinkLocalConnectors 配置格式无效：必须是仅含 workbuddy 与 zcode 两类登记的普通对象。",
  "不接受命令、参数、脚本、环境变量或信任声明。",
);

interface SnapshotEntry {
  readonly present: boolean;
  readonly valid: boolean;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly reason?: string;
}

interface Snapshot {
  readonly rootValid: boolean;
  readonly rootReason?: string;
  readonly entries: Partial<Record<LocalConnectorApp, SnapshotEntry>>;
}

function snapshotEntry(raw: unknown, app: LocalConnectorApp): SnapshotEntry {
  const display = LOCAL_CONNECTOR_SPECS[app].displayName;
  if (raw === undefined) return { present: false, valid: true, fields: {} };
  if (!isRecord(raw)) {
    return {
      present: true,
      valid: false,
      fields: {},
      reason: m(
        `${display} 本地连接器登记格式无效。`,
        "必须仅含 executable、sha256、serverName、configDir 四个固定字段。",
        "不接受命令、参数、脚本、环境变量或信任声明。",
      ),
    };
  }
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return { present: true, valid: false, fields: {}, reason: `${display} 本地连接器登记无法读取。` };
  }
  const unknown = keys.filter((key) => !LOCAL_CONNECTOR_FIELDS.includes(key));
  if (unknown.length > 0) {
    return {
      present: true,
      valid: false,
      fields: {},
      reason: m(
        `${display} 本地连接器登记包含不支持的字段：`,
        unknown.map(safeFieldName).join("、"),
        "。仅接受固定字段 executable、sha256、serverName、configDir。",
        "不接受自定义参数、脚本、解释器、批处理或环境变量。",
      ),
    };
  }
  const fields: Record<string, unknown> = {};
  try {
    for (const key of keys) fields[key] = ownValue(raw, key);
  } catch {
    return { present: true, valid: false, fields: {}, reason: `${display} 本地连接器登记无法读取。` };
  }
  return { present: true, valid: true, fields };
}

function snapshotConfig(raw: unknown): Snapshot {
  if (raw === undefined) return { rootValid: true, entries: {} };
  if (!isRecord(raw)) return { rootValid: false, rootReason: ROOT_FORMAT_REASON, entries: {} };
  let keys: string[];
  try {
    keys = Object.keys(raw);
  } catch {
    return { rootValid: false, rootReason: ROOT_FORMAT_REASON, entries: {} };
  }
  const unknown = keys.filter((key) => key !== "workbuddy" && key !== "zcode");
  if (unknown.length > 0) {
    return {
      rootValid: false,
      rootReason: m(
        "agentLinkLocalConnectors 仅允许登记 WorkBuddy 与 ZCode 两类连接器。",
        `不支持字段：${unknown.map(safeFieldName).join("、")}。`,
      ),
      entries: {},
    };
  }
  const entries: Partial<Record<LocalConnectorApp, SnapshotEntry>> = {};
  for (const app of LOCAL_CONNECTOR_APPS) {
    let rawEntry: unknown;
    try {
      rawEntry = Object.prototype.hasOwnProperty.call(raw, app) ? raw[app] : undefined;
    } catch {
      rawEntry = null;
    }
    entries[app] = snapshotEntry(rawEntry, app);
  }
  return { rootValid: true, entries };
}

function validateServerName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_SERVER_NAME_LENGTH) return null;
  if (CONTROL_RE.test(raw)) return null;
  if (raw.trim() !== raw) return null;
  return raw;
}

interface RawRegistration {
  readonly executable: string;
  readonly sha256: string;
  readonly serverName: string;
  readonly configDir?: string;
}

function readRegistrationFields(entry: SnapshotEntry, app: LocalConnectorApp): RawRegistration | string {
  const display = LOCAL_CONNECTOR_SPECS[app].displayName;
  const fields = entry.fields;
  const executable = fields.executable;
  if (typeof executable !== "string" || executable.length === 0) {
    return `${display} 本地连接器登记的可执行文件必须是本机绝对路径的原生程序。`;
  }
  if (!isAbsolute(executable) || !isAgentLinkLocalPath(executable)) {
    return `${display} 本地连接器登记的可执行文件必须是本机绝对路径的原生程序。`;
  }
  const sha256 = fields.sha256;
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) {
    return `${display} 本地连接器登记的预期文件校验值格式无效：需要 64 位十六进制 SHA256。`;
  }
  const serverName = validateServerName(fields.serverName);
  if (serverName === null) {
    return `${display} 本地连接器登记的预期协议服务名格式无效：需要 1-128 个非控制字符且首尾无空白。`;
  }
  const rawConfigDir = fields.configDir;
  let configDir: string | undefined;
  if (rawConfigDir !== undefined) {
    if (typeof rawConfigDir !== "string" || rawConfigDir.length === 0 || rawConfigDir.length > MAX_CONFIG_DIR_LENGTH
      || !isAbsolute(rawConfigDir) || !isAgentLinkLocalPath(rawConfigDir)) {
      return `${display} 本地连接器登记的配置域无效：必须是与桌面数据域隔离的本机绝对目录。`;
    }
    configDir = rawConfigDir;
  } else if (LOCAL_CONNECTOR_SPECS[app].requiresConfigDir) {
    return "未登记 ZCode 专用连接器的独立配置域（configDir），不能复用桌面 ZCode 数据目录。";
  }
  return { executable, sha256: sha256.toLowerCase(), serverName, ...(configDir !== undefined ? { configDir } : {}) };
}

type ConfigDirResult = { readonly ok: true; readonly configDir: string } | { readonly ok: false; readonly reason: string };

function resolveRegistrationConfigDir(app: LocalConnectorApp, raw: RawRegistration): ConfigDirResult {
  const display = LOCAL_CONNECTOR_SPECS[app].displayName;
  let chosen = raw.configDir;
  if (chosen === undefined) {
    const home = homeDir();
    if (home === null) return { ok: false, reason: `${display} 本地连接器的默认配置域无法确定（缺少本机用户目录）。` };
    chosen = join(home, ".codebuddy");
  }
  let real = chosen;
  try {
    const stat = statSync(chosen);
    if (!stat.isDirectory()) return { ok: false, reason: `${display} 本地连接器登记的配置域不是目录。` };
    real = realpathSync.native(chosen);
  } catch {
    real = resolve(chosen);
  }
  if (!isAgentLinkLocalPath(real)) {
    return { ok: false, reason: `${display} 本地连接器登记的配置域无效：必须是与桌面数据域隔离的本机绝对目录。` };
  }
  const key = canonicalPathKey(real);
  for (const desktopKey of desktopDomainKeys(app)) {
    if (pathContains(desktopKey, key) || pathContains(key, desktopKey)) {
      return {
        ok: false,
        reason: m(
          `${display} 本地连接器的配置域不得与桌面数据目录相同或互相包含。`,
          "独立连接器必须登记与桌面数据目录分开的配置路径。",
          "WorkBuddy CLI 默认 ~/.codebuddy，不得复用 ~/.workbuddy；ZCode 不得复用 ~/.zcode。",
        ),
      };
    }
  }
  const home = homeDir();
  if (home !== null && pathContains(key, canonicalPathKey(home))) {
    return { ok: false, reason: `${display} 本地连接器的配置域范围过大：不得为本机用户主目录或其上级目录。` };
  }
  return { ok: true, configDir: real };
}

function validateExecutable(app: LocalConnectorApp, raw: RawRegistration): { executable: string; sha256: string } | string {
  const display = LOCAL_CONNECTOR_SPECS[app].displayName;
  let real: string;
  try {
    real = realpathSync.native(raw.executable);
  } catch {
    return `${display} 本地连接器登记的可执行文件不存在或不可读。`;
  }
  if (!isAgentLinkLocalPath(real)) {
    return `${display} 本地连接器登记的可执行文件必须是本机原生程序。`;
  }
  let stat;
  try {
    stat = statSync(real);
  } catch {
    return `${display} 本地连接器登记的可执行文件不存在或不可读。`;
  }
  if (!stat.isFile() || stat.size <= 0) {
    return `${display} 本地连接器登记的可执行文件不存在或不可读。`;
  }
  const name = basename(real);
  if (desktopExecutableName(app, real)) {
    return app === "workbuddy"
      ? m(
          `不得将桌面启动器或桌面程序 ${name} 当作后台服务。`,
          "WorkBuddy 仅允许官方独立 CodeBuddy Code 命令行原生程序 codebuddy.exe 以 --acp 启动，内嵌精简包不能冒充独立 CLI。",
        )
      : m(
          `不得将桌面程序 ${name} 或私有 app-server 当作后台服务。`,
          "ZCode 仅允许显式登记的专用兼容协议连接器 zcode-acp-connector.exe。",
        );
  }
  if (forbiddenProgramName(real)) {
    return m(
      `${display} 本地连接器不得使用解释器、批处理或桌面程序作为后台服务：${name}。`,
      "仅允许本机原生连接器程序。",
    );
  }
  if (!executableNameAllowed(app, real)) {
    const allowed = LOCAL_CONNECTOR_SPECS[app].allowedNames.join(" / ");
    return app === "workbuddy"
      ? m(
          "可执行文件名与登记的固定入口不符：",
          `WorkBuddy 仅允许官方独立 CodeBuddy Code 命令行原生程序 ${allowed}。`,
          "不接受近似名、node/electron 解释器、.cmd/.ps1 批处理脚本或桌面内嵌精简包。",
        )
      : m(
          "可执行文件名与登记的固定入口不符：",
          `ZCode 仅允许显式登记的专用兼容协议连接器 ${allowed}。`,
          "不接受近似名、桌面程序或脚本/批处理解释器。",
        );
  }
  if (!hasNativeExecutableHeader(real)) {
    return m(
      `${display} 本地连接器登记的可执行文件不是有效的可执行文件。`,
      "需为本机原生程序，不接受批处理、脚本、解释器或文本占位。",
    );
  }
  let digest: string;
  try {
    digest = hashFileSync(real);
  } catch {
    return `${display} 本地连接器登记的可执行文件不可读，无法校验摘要。`;
  }
  let statAfter;
  try {
    statAfter = statSync(real);
  } catch {
    return `${display} 本地连接器登记的可执行文件在校验期间发生变化。`;
  }
  if (statAfter.size !== stat.size || statAfter.mtimeMs !== stat.mtimeMs || statAfter.ctimeMs !== stat.ctimeMs) {
    return `${display} 本地连接器登记的可执行文件在校验期间发生变化，已拒绝。`;
  }
  if (digest !== raw.sha256) {
    return m(
      `${display} 本地连接器登记的程序文件校验值与预期摘要不符。`,
      "程序已变更或摘要已过期，已拒绝启动。",
    );
  }
  return { executable: real, sha256: digest };
}

function configDigestFor(
  app: LocalConnectorApp,
  kind: NormalizedLocalConnector["kind"],
  executable: string,
  sha256: string,
  serverName: string,
  configDir: string,
  args: readonly string[],
): string {
  const material = JSON.stringify([
    "acp-local-connector/v2",
    app,
    kind,
    canonicalPathKey(executable),
    sha256.toLowerCase(),
    serverName,
    LOCAL_CONNECTOR_CONFIG_ENV_KEYS[app],
    canonicalPathKey(configDir),
    [...args],
  ]);
  return createHash("sha256").update(material).digest("hex");
}

export function createLocalConnectorRegistry(rawConfig: unknown): LocalConnectorRegistry {
  const snapshot = snapshotConfig(rawConfig);
  const cache = new Map<LocalConnectorApp, { signature: string; evaluation: LocalConnectorEvaluation }>();

  function configuredConfigDirRaw(app: LocalConnectorApp): string | null {
    if (!snapshot.rootValid) return null;
    const entry = snapshot.entries[app];
    if (entry === undefined || !entry.present || !entry.valid) return null;
    const raw = entry.fields.configDir;
    if (typeof raw === "string" && raw.length > 0 && isAbsolute(raw) && isAgentLinkLocalPath(raw)) return raw;
    if (raw === undefined && app === "workbuddy") {
      const home = homeDir();
      return home !== null ? join(home, ".codebuddy") : null;
    }
    return null;
  }

  function evaluateUncached(app: LocalConnectorApp): LocalConnectorEvaluation {
    const spec = LOCAL_CONNECTOR_SPECS[app];
    if (!snapshot.rootValid) {
      return { app, state: "restricted", reason: snapshot.rootReason ?? ROOT_FORMAT_REASON };
    }
    const entry = snapshot.entries[app];
    if (entry === undefined || !entry.present) {
      return { app, state: "unconfigured", reason: localConnectorUnconfiguredReason(app) };
    }
    if (!entry.valid) {
      return { app, state: "restricted", reason: entry.reason ?? `${spec.displayName} 本地连接器登记格式无效。` };
    }
    const raw = readRegistrationFields(entry, app);
    if (typeof raw === "string") return { app, state: "restricted", reason: raw };

    // Stat signature cache: a replaced/re-written program file invalidates the cached verdict.
    let signature = "";
    try {
      const real = realpathSync.native(raw.executable);
      const stat = statSync(real);
      let dirSignature = "default";
      if (raw.configDir !== undefined) {
        try {
          const dirReal = realpathSync.native(raw.configDir);
          const dirStat = statSync(dirReal);
          dirSignature = JSON.stringify([dirReal, dirStat.isDirectory(), dirStat.mtimeMs]);
        } catch {
          dirSignature = JSON.stringify(["missing", resolve(raw.configDir)]);
        }
      }
      signature = JSON.stringify([
        raw,
        real,
        stat.size,
        stat.mtimeMs,
        stat.ctimeMs,
        dirSignature,
        process.env.USERPROFILE ?? null,
        process.env.HOME ?? null,
        process.env.WORKBUDDY_HOME ?? null,
        process.env.ZCODE_HOME ?? null,
        process.env.ZCODE_DATA_BASE_DIR ?? null,
      ]);
    } catch {
      signature = "";
    }
    if (signature.length > 0) {
      const cached = cache.get(app);
      if (cached && cached.signature === signature) return cached.evaluation;
    }

    const verifiedExecutable = validateExecutable(app, raw);
    if (typeof verifiedExecutable === "string") {
      return { app, state: "restricted", reason: verifiedExecutable };
    }
    const resolvedConfigDir = resolveRegistrationConfigDir(app, raw);
    if (!resolvedConfigDir.ok) return { app, state: "restricted", reason: resolvedConfigDir.reason };
    const realConfigDir = resolvedConfigDir.configDir;
    const currentDirKey = canonicalPathKey(realConfigDir);
    for (const other of LOCAL_CONNECTOR_APPS) {
      if (other === app) continue;
      const otherRawDir = configuredConfigDirRaw(other);
      if (otherRawDir !== null && canonicalPathKey(otherRawDir) === currentDirKey) {
        return {
          app,
          state: "restricted",
          reason: m(
            `${spec.displayName} 本地连接器不得与其他连接器共用同一个配置域。`,
            "请为每类独立连接器登记独立配置路径。",
          ),
        };
      }
    }

    const args = [...spec.fixedArgs];
    const configDigest = configDigestFor(
      app,
      spec.kind,
      verifiedExecutable.executable,
      raw.sha256,
      raw.serverName,
      realConfigDir,
      args,
    );
    const connector: NormalizedLocalConnector = Object.freeze({
      app,
      kind: spec.kind,
      executable: verifiedExecutable.executable,
      sha256: raw.sha256,
      serverName: raw.serverName,
      configDir: realConfigDir,
      args: Object.freeze(args),
      configDigest,
    });
    const evaluation: LocalConnectorEvaluation = {
      app,
      state: "ready",
      reason: m(
        `已登记 ${spec.displayName} 独立后台连接器。`,
        `预期协议服务：${raw.serverName}；固定启动方式：${args.join(" ") || "无参数"}。`,
        `独立配置路径已登记，并通过固定环境变量 ${spec.configDirEnvKey} 传给连接器。`,
        "连接器实际读取该配置路径尚未经真实程序实测。",
        "不代表已确认运行时隔离。",
        "尚未核验，点击探测后握手。",
      ),
      connector,
    };
    if (signature.length > 0) cache.set(app, { signature, evaluation });
    return evaluation;
  }

  function evaluate(app: LocalConnectorApp): LocalConnectorEvaluation {
    if (!isLocalConnectorApp(app)) {
      return { app: app as LocalConnectorApp, state: "restricted", reason: "仅支持 WorkBuddy 与 ZCode 两类本地连接器。" };
    }
    return evaluateUncached(app);
  }

  function launchFor(connector: NormalizedLocalConnector, workspace: string): AcpLaunch {
    return {
      command: connector.executable,
      args: [...connector.args],
      cwd: workspace,
      permissionPolicy: "reject",
      env: { [LOCAL_CONNECTOR_CONFIG_ENV_KEYS[connector.app]]: connector.configDir },
    };
  }

  function profileIdFor(connector: NormalizedLocalConnector): string {
    const material = [
      "acp-connector-profile/v2",
      connector.app,
      connector.kind,
      LOCAL_CONNECTOR_CONFIG_ENV_KEYS[connector.app],
      canonicalPathKey(connector.configDir),
      canonicalPathKey(connector.executable),
      connector.serverName,
    ].join("\0");
    return `acpp_${createHash("sha256").update(material).digest("hex").slice(0, 40)}`;
  }

  function accountRefFor(connector: NormalizedLocalConnector, userName: string): string {
    const material = [
      "acp-connector-account/v2",
      connector.app,
      connector.kind,
      LOCAL_CONNECTOR_CONFIG_ENV_KEYS[connector.app],
      canonicalPathKey(connector.configDir),
      typeof userName === "string" && userName.length > 0 ? userName : "local-user",
    ].join("\0");
    return `acct_${createHash("sha256").update(material).digest("hex").slice(0, 32)}`;
  }

  function fingerprintFor(
    connector: NormalizedLocalConnector,
    workspace: string,
    accountRef: string,
    agentName: string,
    agentVersion: string,
  ): string {
    const material = [
      "acp-connector-fingerprint/v1",
      connector.app,
      connector.kind,
      profileIdFor(connector),
      canonicalPathKey(workspace),
      accountRef,
      connector.configDigest,
      `${agentName}@${agentVersion}`,
    ].join("\0");
    return `acpf_${createHash("sha256").update(material).digest("hex").slice(0, 40)}`;
  }

  return {
    apps: LOCAL_CONNECTOR_APPS,
    evaluate,
    launchFor,
    profileIdFor,
    accountRefFor,
    fingerprintFor,
    configDigestOf: (connector) => connector.configDigest,
  };
}
