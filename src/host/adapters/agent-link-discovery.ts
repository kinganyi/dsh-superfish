/**
 * Host-only, read-only discovery of installed desktop agents.
 *
 * Security invariants:
 *  - Corrections from the renderer are directories only (installDir/dataDir). No
 *    command, script, argument or credential path is accepted.
 *  - Fixed executable basenames are checked as regular `.exe` files with stat().
 *    The WorkBuddy versioned program name (WorkBuddy-app.exe) must match its
 *    exact canonical spelling and directory entry, never a fuzzy pattern.
 *    Nothing is launched here and the corrected path is never handed to a shell.
 *  - System metadata is read from the current user's Start Menu shortcuts and
 *    the AppX package registry. The only child process is the Windows built-in
 *    `reg.exe` with constant arguments, resolved through the repository's
 *    trusted executable resolver (never through a corrected directory).
 *  - Discovery proves only program/data metadata. `installed` never means that
 *    a session can be listed, resumed or sent to; drivers own those checks.
 */
import { spawn } from "node:child_process";
import * as nodeFs from "node:fs";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import type { LinkApp, LinkDiscovery } from "../../shared/agent-link.ts";
import { resolveExecutableInPath } from "../external-executor-runner.ts";

export interface AgentLinkDirectorySelection {
  /**
   * User-corrected installation/program directory (for example the folder containing
   * WorkBuddy.exe, or WorkBuddy's versions/<version> folder containing WorkBuddy-app.exe).
   */
  readonly installDir?: string;
  /** User-corrected application data directory (for example ~/.codex or ZCode's dataBaseDir). */
  readonly dataDir?: string;
}

export type AgentLinkDirectorySelections = Partial<Record<LinkApp, AgentLinkDirectorySelection>>;

export type AgentLinkRegistrationSource = "shortcut" | "start-app" | "package" | "uninstall";

export interface AgentLinkRegistration {
  readonly source: AgentLinkRegistrationSource;
  readonly name: string;
  readonly appId?: string;
  readonly executable?: string;
  readonly version?: string;
  readonly installLocation?: string;
  readonly packageName?: string;
}

export interface AgentLinkSystemSnapshot {
  readonly status: "ok" | "unsupported" | "unavailable";
  readonly registrations?: readonly AgentLinkRegistration[];
  /**
   * false means at least one registration source could not be read. A missing
   * app is then reported as installed:null, never as installed:false.
   */
  readonly complete?: boolean;
}

export interface AgentLinkDiscoveryFs {
  statSync(path: string): { isFile(): boolean; isDirectory(): boolean; size: number; mtimeMs: number };
  accessSync(path: string, mode: number): void;
  readTextFile(path: string, maxBytes: number): string | null;
  readBinaryFile(path: string, maxBytes: number): Buffer | null;
  listDir(path: string): readonly string[];
  readonly constants: { readonly F_OK: number; readonly R_OK: number };
}

export interface AgentLinkDiscoveryOptions {
  /** Per-app corrections chosen by the user. Only directory paths are accepted. */
  readonly selections?: AgentLinkDirectorySelections;
  /** Injectable for Windows/POSIX behavior tests; defaults to process.platform. */
  readonly platform?: NodeJS.Platform;
  /** Injectable environment; defaults to process.env. Keys are read case-insensitively on Windows. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Injectable home directory; defaults to USERPROFILE (Windows) / HOME, then os.homedir(). */
  readonly homeDir?: string;
  /** Trusted host seam for pre-read system registrations. Production omits this. */
  readonly system?: AgentLinkSystemSnapshot | (() => AgentLinkSystemSnapshot | Promise<AgentLinkSystemSnapshot>);
  /** Test seam for permission failures/unreadable directories. Production omits this. */
  readonly fs?: AgentLinkDiscoveryFs;
}

const APP_ORDER: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
const SOURCE_RANK: Readonly<Record<AgentLinkRegistrationSource, number>> = {
  shortcut: 0,
  "start-app": 1,
  package: 2,
  uninstall: 3,
};
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WINDOWS_ILLEGAL_PATH_CHARS = /[<>:"|?*]/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const MAX_PATH_LENGTH = 4096;
const MAX_SETTING_BYTES = 64 * 1024;
const MAX_SHORTCUT_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_SCAN_ENTRIES = 4000;
const MAX_SCAN_DEPTH = 6;
const CREDENTIAL_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".azure",
  "credentials",
  "secrets",
  "tokens",
  "cookies",
]);

const DEFAULT_FS: AgentLinkDiscoveryFs = {
  statSync(path) {
    const st = nodeFs.statSync(path);
    return { isFile: () => st.isFile(), isDirectory: () => st.isDirectory(), size: st.size, mtimeMs: st.mtimeMs };
  },
  accessSync(path, mode) {
    nodeFs.accessSync(path, mode);
  },
  readTextFile(path, maxBytes) {
    const st = nodeFs.statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return nodeFs.readFileSync(path, "utf8");
  },
  readBinaryFile(path, maxBytes) {
    const st = nodeFs.statSync(path);
    if (!st.isFile() || st.size > maxBytes) return null;
    return nodeFs.readFileSync(path);
  },
  listDir(path) {
    return nodeFs.readdirSync(path);
  },
  constants: { F_OK: nodeFs.constants.F_OK, R_OK: nodeFs.constants.R_OK },
};

const PROGRAM_CANDIDATES: Readonly<Record<LinkApp, readonly (readonly string[])[]>> = {
  dsh: [["DeepSeek Harness.exe"], ["app", "DeepSeek Harness.exe"]],
  chatgpt: [["ChatGPT.exe"], ["app", "ChatGPT.exe"]],
  codex: [["resources", "codex.exe"], ["app", "resources", "codex.exe"]],
  antigravity: [["Antigravity.exe"]],
  // WorkBuddy 5.13.2 ships the root launcher WorkBuddy.exe and the actual program
  // versions/<version>/WorkBuddy-app.exe. The launcher stays first so a directory
  // holding both resolves deterministically; version folders are never guessed.
  workbuddy: [["WorkBuddy.exe"], ["WorkBuddy-app.exe"]],
  zcode: [["ZCode.exe"]],
};
const EXECUTABLE_BASENAMES: Readonly<Record<LinkApp, string>> = {
  dsh: "DeepSeek Harness.exe",
  chatgpt: "ChatGPT.exe",
  codex: "codex.exe",
  antigravity: "Antigravity.exe",
  workbuddy: "WorkBuddy.exe",
  zcode: "ZCode.exe",
};
/**
 * Additional official program names accepted only with their exact canonical
 * spelling (including case) and exact on-disk directory entry. WorkBuddy's
 * versioned program `WorkBuddy-app.exe` is the same published product as the root
 * `WorkBuddy.exe` launcher; like every other name here it proves program metadata
 * only and never grants session, launch or protocol capability.
 */
const EXACT_EXECUTABLE_BASENAMES: Readonly<Partial<Record<LinkApp, readonly string[]>>> = {
  workbuddy: ["WorkBuddy-app.exe"],
};
const SHORTCUT_NAMES: Readonly<Record<string, string>> = {
  "deepseek harness": "DeepSeek Harness",
  chatgpt: "ChatGPT",
  antigravity: "Antigravity",
  workbuddy: "WorkBuddy",
  zcode: "ZCode",
};
const EXACT_NAMES: Readonly<Record<LinkApp, readonly string[]>> = {
  dsh: ["deepseek harness"],
  chatgpt: ["chatgpt"],
  codex: ["codex", "openai codex", "codex cli"],
  antigravity: ["antigravity"],
  workbuddy: ["workbuddy"],
  zcode: ["zcode"],
};
const UNINSTALL_NAMES: Readonly<Record<LinkApp, RegExp>> = {
  dsh: /^deepseek harness(?:\s+\d.*)?$/i,
  chatgpt: /^chatgpt(?:\s+\d.*)?$/i,
  codex: /^codex(?:\s+\d.*)?$/i,
  antigravity: /^antigravity(?:\s+\d.*)?$/i,
  workbuddy: /^workbuddy(?:\s+\d.*)?$/i,
  zcode: /^zcode(?:\s+\d.*)?$/i,
};

interface DiscoveryContext {
  readonly platform: NodeJS.Platform;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly fs: AgentLinkDiscoveryFs;
  readonly path: typeof win32 | typeof posix;
}

interface SelectionField {
  readonly provided: boolean;
  readonly dir: string | null;
  readonly reason: string | null;
}

interface ProgramResolution {
  readonly installed: boolean | null;
  readonly executable: string | null;
  readonly version: string | null;
  readonly detail: string;
}

interface DataResolution {
  readonly dataDir: string | null;
  readonly indexPath: string | null;
  readonly databasePath: string | null;
  readonly detail: string;
}

function readEnv(env: Readonly<Record<string, string | undefined>>, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env[name];
  const wanted = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === wanted && typeof value === "string") return value;
  }
  return undefined;
}

function errorCodeOf(error: unknown): string | null {
  if (error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string") {
    return (error as { code: string }).code;
  }
  return null;
}

function isMissingError(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function cleanString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength || CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

function normalizeLocalPath(raw: unknown, platform: NodeJS.Platform): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH || CONTROL_CHARS.test(trimmed)) return null;
  if (trimmed.split(/[\\/]/).includes("..")) return null;
  if (platform === "win32") {
    const slashed = trimmed.replace(/\//g, "\\");
    if (!/^[A-Za-z]:\\/.test(slashed)) return null;
    if (/^[A-Za-z]:\\?$/.test(slashed)) return null;
    if (slashed.slice(2).includes(":")) return null;
    if (WINDOWS_ILLEGAL_PATH_CHARS.test(slashed.slice(2))) return null;
    const normalized = win32.normalize(slashed);
    if (!/^[A-Za-z]:\\/.test(normalized) || /^[A-Za-z]:\\?$/.test(normalized)) return null;
    return normalized.replace(/\\+$/, "") || normalized;
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null;
  const normalized = posix.normalize(trimmed);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function looksLikeCredentialPath(path: string): boolean {
  return path
    .toLowerCase()
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => CREDENTIAL_SEGMENTS.has(segment));
}

function samePath(a: string, b: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isReadableDirectory(path: string, ctx: DiscoveryContext): { ok: boolean; reason: string | null } {
  try {
    const st = ctx.fs.statSync(path);
    if (!st.isDirectory()) return { ok: false, reason: "不是目录" };
    ctx.fs.accessSync(path, ctx.fs.constants.R_OK);
    ctx.fs.listDir(path);
    return { ok: true, reason: null };
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === "EACCES" || code === "EPERM") return { ok: false, reason: "无读取权限" };
    return { ok: false, reason: "目录不可用" };
  }
}

function isReadableFile(path: string, ctx: DiscoveryContext): boolean {
  try {
    const st = ctx.fs.statSync(path);
    if (!st.isFile()) return false;
    ctx.fs.accessSync(path, ctx.fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSelectionField(
  raw: unknown,
  provided: boolean,
  ctx: DiscoveryContext,
): SelectionField {
  if (!provided) return { provided: false, dir: null, reason: null };
  if (typeof raw !== "string") return { provided: true, dir: null, reason: "必须是目录路径" };
  if (!raw.trim()) return { provided: true, dir: null, reason: "目录路径为空" };
  if (looksLikeCredentialPath(raw)) return { provided: true, dir: null, reason: "不接受凭据目录" };
  const normalized = normalizeLocalPath(raw, ctx.platform);
  if (!normalized) return { provided: true, dir: null, reason: "目录路径无效" };
  const check = isReadableDirectory(normalized, ctx);
  if (!check.ok) return { provided: true, dir: null, reason: check.reason ?? "目录不可用" };
  return { provided: true, dir: normalized, reason: null };
}

function resolveSelections(
  raw: unknown,
  app: LinkApp,
  ctx: DiscoveryContext,
): { install: SelectionField; data: SelectionField } {
  if (raw === undefined || raw === null) {
    return { install: { provided: false, dir: null, reason: null }, data: { provided: false, dir: null, reason: null } };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    const invalid = { provided: true, dir: null, reason: "校正项格式无效" };
    return { install: invalid, data: invalid };
  }
  const record = raw as Record<string, unknown>;
  const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined;
  return {
    install: resolveSelectionField(record.installDir, has("installDir"), ctx),
    data: resolveSelectionField(record.dataDir, has("dataDir"), ctx),
  };
}

function normalizeSnapshot(raw: unknown): AgentLinkSystemSnapshot {
  if (!raw || typeof raw !== "object") {
    return { status: "unavailable", registrations: [], complete: false };
  }
  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (status !== "ok" && status !== "unsupported" && status !== "unavailable") {
    return { status: "unavailable", registrations: [], complete: false };
  }
  const registrations: AgentLinkRegistration[] = [];
  let invalidItems = 0;
  if (status === "ok" && Array.isArray(record.registrations)) {
    for (const item of record.registrations.slice(0, 512)) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        invalidItems += 1;
        continue;
      }
      const reg = item as Record<string, unknown>;
      const source = reg.source;
      if (source !== "shortcut" && source !== "start-app" && source !== "package" && source !== "uninstall") {
        invalidItems += 1;
        continue;
      }
      const name = cleanString(reg.name, 256);
      if (!name) {
        invalidItems += 1;
        continue;
      }
      const clean: {
        source: AgentLinkRegistrationSource;
        name: string;
        appId?: string;
        executable?: string;
        version?: string;
        installLocation?: string;
        packageName?: string;
      } = { source, name };
      const appId = cleanString(reg.appId, 512);
      if (appId) clean.appId = appId;
      const executable = cleanString(reg.executable, MAX_PATH_LENGTH);
      if (executable) clean.executable = executable;
      const version = cleanString(reg.version, 64);
      if (version && VERSION_RE.test(version)) clean.version = version;
      const installLocation = cleanString(reg.installLocation, MAX_PATH_LENGTH);
      if (installLocation) clean.installLocation = installLocation;
      const packageName = cleanString(reg.packageName, 256);
      if (packageName) clean.packageName = packageName;
      registrations.push(clean);
    }
  }
  if (status === "unsupported") return { status, registrations: [], complete: true };
  if (status === "unavailable") return { status, registrations: [], complete: false };
  const registrationsPresent = Array.isArray(record.registrations);
  return {
    status,
    registrations,
    complete: registrationsPresent && record.complete !== false && invalidItems === 0,
  };
}

function verifyExecutable(
  candidateRaw: unknown,
  app: LinkApp,
  ctx: DiscoveryContext,
): string | null {
  const candidate = normalizeLocalPath(candidateRaw, ctx.platform);
  if (!candidate) return null;
  const base = ctx.platform === "win32" ? win32.basename(candidate) : posix.basename(candidate);
  if (!base.toLowerCase().endsWith(".exe")) return null;
  const exactNames = EXACT_EXECUTABLE_BASENAMES[app] ?? [];
  if (exactNames.includes(base)) {
    if (!hasExactDirectoryEntry(candidate, base, ctx)) return null;
  } else if (base.toLowerCase() !== EXECUTABLE_BASENAMES[app].toLowerCase()) {
    return null;
  }
  if (app === "codex") {
    const parent = (ctx.platform === "win32" ? win32.basename(dirname(candidate)) : posix.basename(dirname(candidate))).toLowerCase();
    if (parent !== "resources") return null;
  }
  return isReadableFile(candidate, ctx) ? candidate : null;
}

/**
 * Windows volumes are case-insensitive, so stat() alone would accept a wrong-case
 * lookalike. The versioned WorkBuddy name additionally requires the canonical
 * directory entry to exist with that exact spelling.
 */
function hasExactDirectoryEntry(candidate: string, base: string, ctx: DiscoveryContext): boolean {
  const parentDir = ctx.platform === "win32" ? win32.dirname(candidate) : posix.dirname(candidate);
  try {
    return ctx.fs.listDir(parentDir).includes(base);
  } catch {
    return false;
  }
}

function acceptedExecutableNames(app: LinkApp): readonly string[] {
  return [EXECUTABLE_BASENAMES[app], ...(EXACT_EXECUTABLE_BASENAMES[app] ?? [])];
}

function joinWithin(root: string, parts: readonly string[], ctx: DiscoveryContext): string | null {
  const normalizedRoot = normalizeLocalPath(root, ctx.platform);
  if (!normalizedRoot) return null;
  if (parts.some((part) => !part || part === ".." || part.includes("/") || part.includes("\\"))) return null;
  return normalizeLocalPath(ctx.path.join(normalizedRoot, ...parts), ctx.platform);
}

function findExecutableInDirectory(
  app: LinkApp,
  dir: string,
  ctx: DiscoveryContext,
): string | null {
  for (const parts of PROGRAM_CANDIDATES[app]) {
    const candidate = joinWithin(dir, parts, ctx);
    if (!candidate) continue;
    const verified = verifyExecutable(candidate, app, ctx);
    if (verified) return verified;
  }
  if (app === "codex") {
    const selectedBase = (ctx.platform === "win32" ? win32.basename(dir) : posix.basename(dir)).toLowerCase();
    if (selectedBase === "resources") {
      const direct = joinWithin(dir, ["codex.exe"], ctx);
      const verified = direct ? verifyExecutable(direct, app, ctx) : null;
      if (verified) return verified;
    }
  }
  return null;
}

function registrationNameMatches(
  app: LinkApp,
  reg: AgentLinkRegistration,
): boolean {
  const name = reg.name.trim().toLowerCase();
  if (reg.source === "uninstall") {
    return UNINSTALL_NAMES[app].test(reg.name) && !/workbuddy\s+ai/i.test(reg.name);
  }
  if (EXACT_NAMES[app].includes(name)) return true;
  if (app === "chatgpt" && reg.source === "package") {
    const packageName = (reg.packageName ?? reg.name).toLowerCase();
    return packageName === "openai.codex";
  }
  if (app === "codex" && reg.source === "package") {
    const packageName = (reg.packageName ?? reg.name).toLowerCase();
    return packageName === "openai.codex";
  }
  return false;
}

function executableFromRegistration(
  app: LinkApp,
  reg: AgentLinkRegistration,
  ctx: DiscoveryContext,
): string | null {
  if (app === "chatgpt" && reg.source === "package" && (reg.packageName ?? reg.name).toLowerCase() === "openai.codex") {
    const fromField = reg.executable ? verifyExecutable(reg.executable, app, ctx) : null;
    if (fromField) return fromField;
    if (reg.installLocation) {
      const candidate = joinWithin(reg.installLocation, ["app", "ChatGPT.exe"], ctx);
      return candidate ? verifyExecutable(candidate, app, ctx) : null;
    }
    return null;
  }
  if (app === "codex" && reg.source === "package" && (reg.packageName ?? reg.name).toLowerCase() === "openai.codex") {
    if (!reg.installLocation) return null;
    for (const parts of [["app", "resources", "codex.exe"], ["resources", "codex.exe"]]) {
      const candidate = joinWithin(reg.installLocation, parts, ctx);
      const verified = candidate ? verifyExecutable(candidate, app, ctx) : null;
      if (verified) return verified;
    }
    return null;
  }
  if (app === "codex") {
    const verified = reg.executable ? verifyExecutable(reg.executable, app, ctx) : null;
    return verified;
  }
  return reg.executable ? verifyExecutable(reg.executable, app, ctx) : null;
}

function resolveProgram(
  app: LinkApp,
  selection: SelectionField,
  snapshot: AgentLinkSystemSnapshot,
  ctx: DiscoveryContext,
): ProgramResolution {
  if (selection.provided) {
    if (!selection.dir) {
      return {
        installed: null,
        executable: null,
        version: null,
        detail: `校正的程序目录不可用（${selection.reason ?? "目录无效"}）`,
      };
    }
    const found = findExecutableInDirectory(app, selection.dir, ctx);
    if (found) {
      return { installed: true, executable: found, version: null, detail: "已按校正目录确认程序" };
    }
    return {
      installed: false,
      executable: null,
      version: null,
      detail: `校正目录中未找到 ${acceptedExecutableNames(app).join(" 或 ")}`,
    };
  }

  if (snapshot.status === "unsupported") {
    return {
      installed: null,
      executable: null,
      version: null,
      detail: "当前平台未启用系统登记探测，暂不能确认是否安装",
    };
  }
  if (snapshot.status === "unavailable") {
    return {
      installed: null,
      executable: null,
      version: null,
      detail: "系统当前登记暂不可读，暂不能确认是否安装",
    };
  }

  const registrations = snapshot.registrations ?? [];
  const ordered = registrations
    .map((reg, index) => ({ reg, index }))
    .filter(({ reg }) => registrationNameMatches(app, reg))
    .sort((a, b) => {
      const rank = SOURCE_RANK[a.reg.source] - SOURCE_RANK[b.reg.source];
      return rank !== 0 ? rank : a.index - b.index;
    });
  const resolved = ordered
    .map(({ reg }) => ({ reg, executable: executableFromRegistration(app, reg, ctx) }))
    .filter((entry): entry is { reg: AgentLinkRegistration; executable: string } => entry.executable !== null);
  if (resolved.length > 0) {
    const chosen = resolved[0]!;
    const version = resolved.find(
      (entry) => entry.reg.version && samePath(entry.executable, chosen.executable, ctx.platform),
    )?.reg.version ?? chosen.reg.version ?? null;
    return {
      installed: true,
      executable: chosen.executable,
      version,
      detail: "已在系统当前登记中找到程序",
    };
  }
  if (snapshot.complete === false) {
    return {
      installed: null,
      executable: null,
      version: null,
      detail: "系统登记读取不完整，暂不能确认是否安装",
    };
  }
  return {
    installed: false,
    executable: null,
    version: null,
    detail: "系统当前登记中未找到程序",
  };
}

function readZCodeBootstrap(ctx: DiscoveryContext): { state: "valid"; dataBaseDir: string } | { state: "missing" } | { state: "invalid" } {
  const settingPath = ctx.path.join(ctx.homeDir, ".zcode", "v2", "setting.json");
  let st: ReturnType<AgentLinkDiscoveryFs["statSync"]>;
  try {
    st = ctx.fs.statSync(settingPath);
  } catch (error) {
    return isMissingError(error) ? { state: "missing" } : { state: "invalid" };
  }
  if (!st.isFile() || st.size > MAX_SETTING_BYTES) return { state: "invalid" };
  let raw: string | null;
  try {
    raw = ctx.fs.readTextFile(settingPath, MAX_SETTING_BYTES);
  } catch {
    return { state: "invalid" };
  }
  if (typeof raw !== "string") return { state: "invalid" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { state: "invalid" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "invalid" };
  const value = (parsed as Record<string, unknown>).dataBaseDir;
  if (value === undefined || value === null || value === "") return { state: "missing" };
  const normalized = normalizeLocalPath(value, ctx.platform);
  if (!normalized || looksLikeCredentialPath(normalized)) return { state: "invalid" };
  return { state: "valid", dataBaseDir: normalized };
}

function resolveData(
  app: LinkApp,
  selection: SelectionField,
  ctx: DiscoveryContext,
): DataResolution {
  if (selection.provided) {
    if (!selection.dir) {
      return {
        dataDir: null,
        indexPath: null,
        databasePath: null,
        detail: `校正的数据目录不可用（${selection.reason ?? "目录无效"}）`,
      };
    }
    if (app !== "zcode") {
      return { dataDir: selection.dir, indexPath: null, databasePath: null, detail: "已按校正目录确认数据目录" };
    }
    const selected = selection.dir;
    const base = ctx.platform === "win32" ? win32.basename(selected) : posix.basename(selected);
    let home = selected;
    if (base.toLowerCase() !== ".zcode") {
      const nested = normalizeLocalPath(ctx.path.join(selected, ".zcode"), ctx.platform);
      if (nested && isReadableDirectory(nested, ctx).ok) home = nested;
    }
    const defaultMain = normalizeLocalPath(ctx.path.join(ctx.homeDir, ".zcode", "cli", "db", "db.sqlite"), ctx.platform);
    const selectedMain = normalizeLocalPath(ctx.path.join(home, "cli", "db", "db.sqlite"), ctx.platform);
    const selectedIndex = normalizeLocalPath(ctx.path.join(home, "v2", "tasks-index.sqlite"), ctx.platform);
    const databasePath = selectedMain && isReadableFile(selectedMain, ctx)
      ? selectedMain
      : defaultMain && isReadableFile(defaultMain, ctx)
        ? defaultMain
        : null;
    const indexPath = selectedIndex && isReadableFile(selectedIndex, ctx) ? selectedIndex : null;
    return {
      dataDir: home,
      indexPath,
      databasePath,
      detail: "已按校正目录解析 ZCode 数据位置",
    };
  }

  if (app === "chatgpt") {
    return {
      dataDir: null,
      indexPath: null,
      databasePath: null,
      detail: "普通 ChatGPT 未确认可安全读取的数据目录",
    };
  }

  if (app === "zcode") {
    return resolveZCodeData(ctx);
  }

  const envName: Record<Exclude<LinkApp, "chatgpt" | "zcode" | "codex">, string> = {
    dsh: "DSH_HOME",
    antigravity: "ANTIGRAVITY_HOME",
    workbuddy: "WORKBUDDY_HOME",
  };
  const defaultRelative: Record<Exclude<LinkApp, "chatgpt" | "zcode">, readonly string[]> = {
    dsh: [".dsh"],
    codex: [".codex"],
    antigravity: [".gemini", "antigravity"],
    workbuddy: [".workbuddy"],
  };
  let envCandidate: string | null = null;
  if (app === "codex") {
    envCandidate = readEnv(ctx.env, "CODEX_HOME", ctx.platform) ?? null;
  } else {
    envCandidate = readEnv(ctx.env, envName[app], ctx.platform) ?? null;
  }
  if (envCandidate) {
    const normalized = normalizeLocalPath(envCandidate, ctx.platform);
    if (normalized && !looksLikeCredentialPath(normalized) && isReadableDirectory(normalized, ctx).ok) {
      return { dataDir: normalized, indexPath: null, databasePath: null, detail: "已确认环境变量指定的数据目录" };
    }
  }
  const defaultDir = normalizeLocalPath(ctx.path.join(ctx.homeDir, ...defaultRelative[app]), ctx.platform);
  if (defaultDir && isReadableDirectory(defaultDir, ctx).ok) {
    return { dataDir: defaultDir, indexPath: null, databasePath: null, detail: "已确认默认数据目录" };
  }
  return { dataDir: null, indexPath: null, databasePath: null, detail: "未确认数据目录" };
}

function resolveZCodeData(ctx: DiscoveryContext): DataResolution {
  const defaultHome = normalizeLocalPath(ctx.path.join(ctx.homeDir, ".zcode"), ctx.platform);
  const defaultMain = defaultHome
    ? normalizeLocalPath(ctx.path.join(defaultHome, "cli", "db", "db.sqlite"), ctx.platform)
    : null;
  const defaultDataDir = defaultHome && isReadableDirectory(defaultHome, ctx).ok ? defaultHome : null;
  const databasePath = defaultMain && isReadableFile(defaultMain, ctx) ? defaultMain : null;

  const bootstrap = readZCodeBootstrap(ctx);
  if (bootstrap.state === "invalid") {
    return {
      dataDir: defaultDataDir,
      indexPath: null,
      databasePath,
      detail: "ZCode 数据根配置无法读取，未配对索引",
    };
  }
  let activeBaseRoot: string | null = null;
  let source = "default";
  if (bootstrap.state === "valid") {
    activeBaseRoot = bootstrap.dataBaseDir;
    source = "dataBaseDir";
  } else {
    const envBase = readEnv(ctx.env, "ZCODE_DATA_BASE_DIR", ctx.platform);
    if (envBase) {
      const normalized = normalizeLocalPath(envBase, ctx.platform);
      if (normalized && !looksLikeCredentialPath(normalized)) {
        activeBaseRoot = normalized;
        source = "env";
      }
    }
  }
  if (!activeBaseRoot) {
    activeBaseRoot = ctx.homeDir;
    source = "default";
  }
  const activeHome = normalizeLocalPath(ctx.path.join(activeBaseRoot, ".zcode"), ctx.platform);
  if (!activeHome) {
    return { dataDir: null, indexPath: null, databasePath, detail: "未确认 ZCode 数据目录" };
  }
  const activeExists = isReadableDirectory(activeHome, ctx).ok;
  if (!activeExists) {
    return {
      dataDir: null,
      indexPath: null,
      databasePath,
      detail: "ZCode 配置的数据根不存在，未回退旧索引",
    };
  }
  const activeIndex = normalizeLocalPath(ctx.path.join(activeHome, "v2", "tasks-index.sqlite"), ctx.platform);
  const indexPath = activeIndex && isReadableFile(activeIndex, ctx) ? activeIndex : null;
  let finalMain = databasePath;
  if (!finalMain) {
    const activeMain = normalizeLocalPath(ctx.path.join(activeHome, "cli", "db", "db.sqlite"), ctx.platform);
    if (activeMain && isReadableFile(activeMain, ctx)) finalMain = activeMain;
  }
  const label =
    source === "dataBaseDir"
      ? "已按 ZCode dataBaseDir 确认数据目录"
      : source === "env"
        ? "已按 ZCODE_DATA_BASE_DIR 确认数据目录"
        : "已确认 ZCode 默认数据目录";
  return {
    dataDir: activeHome,
    indexPath,
    databasePath: finalMain,
    detail: indexPath ? label : `${label}，任务索引未就绪`,
  };
}

/* ── Windows system registration reader (default implementation) ─────────── */

export function parseWindowsShortcutTarget(data: Buffer): string | null {
  if (!Buffer.isBuffer(data) || data.length < 76 || data.readUInt32LE(0) !== 0x4c) return null;
  const flags = data.readUInt32LE(20);
  let offset = 76;
  if (flags & 0x01) {
    if (offset + 2 > data.length) return null;
    offset += 2 + data.readUInt16LE(offset);
    if (offset > data.length) return null;
  }
  if (!(flags & 0x02) || offset + 4 > data.length) return null;
  const linkInfo = offset;
  const size = data.readUInt32LE(linkInfo);
  const headerSize = data.readUInt32LE(linkInfo + 4);
  if (size < 28 || headerSize < 28 || linkInfo + size > data.length) return null;
  const limit = linkInfo + size;
  const localAnsi = data.readUInt32LE(linkInfo + 16);
  const localUnicode = headerSize >= 36 ? data.readUInt32LE(linkInfo + 28) : 0;
  if (localUnicode > 0 && localUnicode < size) {
    let end = linkInfo + localUnicode;
    while (end + 1 < limit && !(data[end] === 0 && data[end + 1] === 0)) end += 2;
    if (end > linkInfo + localUnicode) {
      const target = data.subarray(linkInfo + localUnicode, end).toString("utf16le");
      if (target && !CONTROL_CHARS.test(target)) return target;
    }
  }
  if (localAnsi > 0 && localAnsi < size) {
    let end = linkInfo + localAnsi;
    while (end < limit && data[end] !== 0) end += 1;
    if (end > linkInfo + localAnsi) {
      const target = data.subarray(linkInfo + localAnsi, end).toString("latin1");
      if (target && !CONTROL_CHARS.test(target)) return target;
    }
  }
  return null;
}

function expandEnvVars(raw: string, env: Readonly<Record<string, string | undefined>>): string {
  return raw.replace(/%([^%]+)%/g, (whole, name: string) => {
    const value = readEnv(env, name, "win32");
    return value !== undefined ? value : whole;
  });
}

function resolveWindowsBuiltin(
  name: string,
  ctx: DiscoveryContext,
): string | null {
  const root = readEnv(ctx.env, "SystemRoot", "win32") ?? readEnv(ctx.env, "WINDIR", "win32");
  if (!root || !/^[A-Za-z]:\\/.test(root)) return null;
  const system32 = win32.join(root, "System32");
  const resolution = resolveExecutableInPath(name, {
    platform: "win32",
    env: { ...ctx.env, PATH: system32, PATHEXT: ".EXE;.COM" },
  });
  return resolution.found ? resolution.path : null;
}

function runFixedProcess(
  executable: string,
  args: readonly string[],
  ctx: DiscoveryContext,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let total = 0;
    const chunks: Buffer[] = [];
    const finish = (value: { code: number | null; stdout: string }): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      const env: Record<string, string> = {};
      for (const key of ["SystemRoot", "WINDIR", "USERPROFILE"]) {
        const value = readEnv(ctx.env, key, ctx.platform);
        if (value) env[key] = value;
      }
      child = spawn(executable, args as string[], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        env,
      });
    } catch {
      resolve({ code: null, stdout: "" });
      return;
    }
    timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      finish({ code: null, stdout: "" });
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (total >= maxBytes) return;
      const take = chunk.subarray(0, maxBytes - total);
      chunks.push(take);
      total += take.length;
      if (total >= maxBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish({ code: null, stdout: "" });
      }
    });
    child.on("error", () => finish({ code: null, stdout: "" }));
    child.on("close", (code) => finish({ code: typeof code === "number" ? code : null, stdout: Buffer.concat(chunks).toString("utf8") }));
  });
}

function readXmlAttribute(tag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, "i").exec(tag);
  if (!match) return null;
  return match[1]!
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function resolveManifestExecutable(root: string, relative: string, ctx: DiscoveryContext): string | null {
  const normalized = relative.replace(/\//g, "\\");
  if (!normalized || normalized.startsWith("\\") || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split("\\").filter(Boolean);
  if (parts.some((part) => part === "..")) return null;
  const full = joinWithin(root, parts, ctx);
  if (!full) return null;
  return isReadableFile(full, ctx) ? full : null;
}

function parseVersionParts(version: string | undefined): number[] {
  if (!version) return [];
  return version.split(/[^0-9]+/).filter(Boolean).slice(0, 8).map((part) => Number(part));
}

function compareVersionsDesc(a: string | undefined, b: string | undefined): number {
  const left = parseVersionParts(a);
  const right = parseVersionParts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (right[i] ?? 0) - (left[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

async function readCodexPackageRegistrations(
  ctx: DiscoveryContext,
): Promise<{ registrations: AgentLinkRegistration[]; complete: boolean }> {
  const regExe = resolveWindowsBuiltin("reg.exe", ctx);
  if (!regExe) return { registrations: [], complete: false };
  const key = "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  const result = await runFixedProcess(regExe, ["query", key, "/f", "OpenAI.Codex_", "/k"], ctx, 3000, 256 * 1024);
  if (result.code === null) return { registrations: [], complete: false };
  if (result.code !== 0 && result.stdout.trim().length === 0) {
    // `reg query` exits 1 when no key matches the filter.
    return { registrations: [], complete: result.code === 1 };
  }
  const packageKeys = new Set<string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    const match = /^HKEY_[A-Z_]+\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages\\(OpenAI\.Codex_[0-9A-Za-z._-]+)\s*$/i.exec(line.trim());
    if (match) packageKeys.add(match[1]!);
  }
  let complete = true;
  const registrations: AgentLinkRegistration[] = [];
  const programFiles = readEnv(ctx.env, "ProgramW6432", "win32") ?? readEnv(ctx.env, "ProgramFiles", "win32") ?? "C:\\Program Files";
  for (const packageKey of packageKeys) {
    const root = normalizeLocalPath(win32.join(programFiles, "WindowsApps", packageKey), "win32");
    if (!root) {
      complete = false;
      continue;
    }
    const manifestPath = win32.join(root, "AppxManifest.xml");
    let manifest: string | null = null;
    try {
      manifest = ctx.fs.readTextFile(manifestPath, MAX_MANIFEST_BYTES);
    } catch {
      manifest = null;
    }
    if (!manifest) {
      complete = false;
      continue;
    }
    const identityMatch = /<Identity\b[^>]*>/i.exec(manifest);
    if (!identityMatch) {
      complete = false;
      continue;
    }
    const identity = identityMatch[0];
    if (readXmlAttribute(identity, "Name") !== "OpenAI.Codex") {
      complete = false;
      continue;
    }
    const version = readXmlAttribute(identity, "Version") ?? undefined;
    let executable: string | null = null;
    const appTags = manifest.match(/<Application\b[^>]*>/gi) ?? [];
    for (const tag of appTags) {
      if (readXmlAttribute(tag, "Id") !== "App") continue;
      const relative = readXmlAttribute(tag, "Executable");
      if (relative) executable = resolveManifestExecutable(root, relative, ctx);
      break;
    }
    if (!executable) complete = false;
    const registration: {
      source: AgentLinkRegistrationSource;
      name: string;
      appId: string;
      executable?: string;
      version?: string;
      installLocation: string;
      packageName: string;
    } = {
      source: "package",
      name: "OpenAI.Codex",
      appId: `${packageKey}!App`,
      installLocation: root,
      packageName: "OpenAI.Codex",
    };
    if (executable) registration.executable = executable;
    if (version && VERSION_RE.test(version)) registration.version = version;
    registrations.push(registration);
  }
  registrations.sort((a, b) => compareVersionsDesc(a.version, b.version));
  return { registrations, complete };
}

function scanShortcutDirectory(
  root: string,
  depth: number,
  ctx: DiscoveryContext,
  budget: { left: number },
  registrations: AgentLinkRegistration[],
  failures: { count: number },
): void {
  if (depth > MAX_SCAN_DEPTH || budget.left <= 0) return;
  let names: readonly string[];
  try {
    names = ctx.fs.listDir(root);
  } catch (error) {
    if (!isMissingError(error)) failures.count += 1;
    return;
  }
  for (const name of names) {
    if (budget.left <= 0) return;
    budget.left -= 1;
    const full = ctx.path.join(root, name);
    let st: ReturnType<AgentLinkDiscoveryFs["statSync"]>;
    try {
      st = ctx.fs.statSync(full);
    } catch {
      failures.count += 1;
      continue;
    }
    if (st.isDirectory()) {
      scanShortcutDirectory(full, depth + 1, ctx, budget, registrations, failures);
      continue;
    }
    if (!st.isFile() || !name.toLowerCase().endsWith(".lnk")) continue;
    const baseName = name.slice(0, -4);
    const displayName = SHORTCUT_NAMES[baseName.toLowerCase()];
    if (!displayName) continue;
    let data: Buffer | null = null;
    try {
      data = ctx.fs.readBinaryFile(full, MAX_SHORTCUT_BYTES);
    } catch {
      data = null;
    }
    if (!data) {
      failures.count += 1;
      continue;
    }
    const target = parseWindowsShortcutTarget(data);
    if (!target) {
      failures.count += 1;
      continue;
    }
    const expanded = expandEnvVars(target, ctx.env);
    const normalized = normalizeLocalPath(expanded, "win32");
    if (!normalized) {
      failures.count += 1;
      continue;
    }
    registrations.push({ source: "shortcut", name: displayName, executable: normalized });
  }
}

async function defaultWindowsSnapshot(ctx: DiscoveryContext): Promise<AgentLinkSystemSnapshot> {
  if (ctx.platform !== "win32") return { status: "unsupported", registrations: [], complete: true };
  const registrations: AgentLinkRegistration[] = [];
  const failures = { count: 0 };
  const budget = { left: MAX_SCAN_ENTRIES };
  const roots = new Set<string>();
  const appData = readEnv(ctx.env, "APPDATA", "win32");
  const programData = readEnv(ctx.env, "ProgramData", "win32");
  if (appData) {
    const root = normalizeLocalPath(win32.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"), "win32");
    if (root) roots.add(root);
  }
  if (programData) {
    const root = normalizeLocalPath(win32.join(programData, "Microsoft", "Windows", "Start Menu", "Programs"), "win32");
    if (root) roots.add(root);
  }
  if (roots.size === 0) failures.count += 1;
  for (const root of roots) {
    scanShortcutDirectory(root, 0, ctx, budget, registrations, failures);
  }
  let packageComplete = true;
  try {
    const packages = await readCodexPackageRegistrations(ctx);
    registrations.push(...packages.registrations);
    packageComplete = packages.complete;
  } catch {
    packageComplete = false;
  }
  return {
    status: "ok",
    registrations,
    complete: failures.count === 0 && packageComplete,
  };
}

function defaultHomeDir(ctxPlatform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): string {
  const candidate = ctxPlatform === "win32"
    ? readEnv(env, "USERPROFILE", ctxPlatform)
    : readEnv(env, "HOME", ctxPlatform);
  if (candidate) {
    const normalized = normalizeLocalPath(candidate, ctxPlatform);
    if (normalized) return normalized;
  }
  return homedir();
}

/**
 * Discover local desktop-agent metadata. The result always contains the six
 * link apps in a stable order. Program paths/data paths/`installed` describe
 * only what was verified from metadata; sending/session capabilities remain
 * the LinkDriver's responsibility.
 */
export async function discoverAgentLinks(options: AgentLinkDiscoveryOptions = {}): Promise<LinkDiscovery[]> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fs = options.fs ?? DEFAULT_FS;
  const pathApi = platform === "win32" ? win32 : posix;
  let homeDir = defaultHomeDir(platform, env);
  if (typeof options.homeDir === "string" && options.homeDir.trim()) {
    const normalized = normalizeLocalPath(options.homeDir, platform);
    if (normalized) homeDir = normalized;
  }
  const ctx: DiscoveryContext = { platform, env, homeDir, fs, path: pathApi };

  const selectionsRaw = options.selections && typeof options.selections === "object" && !Array.isArray(options.selections)
    ? (options.selections as Record<string, unknown>)
    : {};
  const resolvedSelections = new Map<LinkApp, { install: SelectionField; data: SelectionField }>();
  let needsSystem = false;
  for (const app of APP_ORDER) {
    const selection = resolveSelections(selectionsRaw[app], app, ctx);
    resolvedSelections.set(app, selection);
    if (!selection.install.provided) needsSystem = true;
  }

  let rawSnapshot: unknown;
  if (options.system !== undefined) {
    try {
      rawSnapshot = typeof options.system === "function" ? await options.system() : options.system;
    } catch {
      rawSnapshot = { status: "unavailable", registrations: [], complete: false };
    }
  } else if (needsSystem) {
    try {
      rawSnapshot = await defaultWindowsSnapshot(ctx);
    } catch {
      rawSnapshot = { status: "unavailable", registrations: [], complete: false };
    }
  } else {
    rawSnapshot = { status: "ok", registrations: [], complete: true };
  }
  const snapshot = normalizeSnapshot(rawSnapshot);

  const results: LinkDiscovery[] = [];
  for (const app of APP_ORDER) {
    const selected = resolvedSelections.get(app) ?? {
      install: { provided: false, dir: null, reason: null },
      data: { provided: false, dir: null, reason: null },
    };
    const program = resolveProgram(app, selected.install, snapshot, ctx);
    const data = resolveData(app, selected.data, ctx);
    const result: {
      app: LinkApp;
      installed: boolean | null;
      executable: string | null;
      dataDir: string | null;
      detail: string;
      version?: string;
      indexPath?: string;
      databasePath?: string;
    } = {
      app,
      installed: program.installed,
      executable: program.executable,
      dataDir: data.dataDir,
      detail: `${program.detail}；${data.detail}；仅确认元数据，不代表已验证可发送或会话控制能力。`,
    };
    if (program.version) result.version = program.version;
    if (data.indexPath) result.indexPath = data.indexPath;
    if (data.databasePath) result.databasePath = data.databasePath;
    results.push(result);
  }
  return results;
}
