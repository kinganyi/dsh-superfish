/**
 * Codex link driver.
 *
 * Product entry: `createCodexLinkDriver`. It only uses an official Codex CLI
 * discovered from official Appx package registration / fixed application bundle
 * paths plus the host's own CODEX_HOME. It never accepts an executable, endpoint,
 * model provider or environment from a renderer/HTTP request.
 *
 * The isolated entry `createCodexIsolatedLinkDriver` exists only for offline
 * tests. It requires `forTestOnly: true`, a loopback lab endpoint, explicit
 * fresh home directories and a fixed local lab provider. It is not a product
 * configuration path.
 */
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type {
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkEvidence,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTurn,
} from "../../shared/agent-link.ts";

const CLIENT_NAME = "superfish-agent-link";
const CLIENT_TITLE = "SuperFish Agent Link";
const CLIENT_VERSION = "0.1.0";
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;
const DEFAULT_COMPLETION_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const MAX_LIST_PAGES = 50;
const MAX_BUFFERED_COMPLETIONS = 200;
const FORCED_APPROVAL_POLICY = "never";
const FORCED_THREAD_SANDBOX = "read-only";
const FORCED_TURN_SANDBOX_POLICY = Object.freeze({ type: "readOnly" as const, networkAccess: false as const });

export type CodexLinkErrorCode =
  | "deleted"
  | "archived"
  | "busy"
  | "auth"
  | "offline"
  | "mismatch"
  | "unknown"
  | "unsupported"
  | "invalid-input"
  | "not-found"
  | "uncertain"
  | "timeout";

export class CodexLinkError extends Error {
  readonly code: CodexLinkErrorCode;
  /** True when the native side definitely did not accept the operation. */
  readonly definite: boolean;

  constructor(code: CodexLinkErrorCode, message: string, options: { definite?: boolean } = {}) {
    super(message);
    this.name = "CodexLinkError";
    this.code = code;
    this.definite = options.definite !== false;
  }
}

export interface CodexLinkTimeouts {
  requestMs?: number;
  completionMs?: number;
  closeMs?: number;
}

export interface CodexIdentity {
  fingerprint: string;
  codexHome: string;
  userAgent: string;
  platformFamily: string;
  platformOs: string;
  workspace: string;
  accountKind: string;
  accountPresent: boolean;
  requiresOpenaiAuth: boolean;
}

/** Product-facing driver; `identity` is available after the first verified operation. */
export interface CodexLinkDriver extends LinkDriver {
  readonly executable: string;
  readonly codexHome: string;
  readonly identity: CodexIdentity | null;
  ready(): Promise<void>;
}

export interface CodexLinkDriverOptions {
  scope: LinkScope;
  /**
   * Fingerprint recorded by the host for this binding. When supplied, the
   * driver refuses to operate if the native account/runtime domain differs.
   */
  expectedFingerprint?: string;
  timeouts?: CodexLinkTimeouts;
}

export interface CodexLabHome {
  homeDir: string;
  codexHome: string;
  tempDir: string;
  appDataDir: string;
  localAppDataDir: string;
}

export interface CodexIsolatedLabOptions {
  /** Explicit test-only acknowledgement; the isolated factory refuses without it. */
  forTestOnly: true;
  scope: LinkScope;
  executable: string;
  /** Test-only prefix (for a fake JSON-RPC server); real codex leaves this empty. */
  executableArgsPrefix?: string[];
  labHome: CodexLabHome;
  lab: {
    provider: "lab";
    model: string;
    /** Must be http://127.0.0.1:<port>/...; non-loopback endpoints are rejected. */
    baseUrl: string;
  };
  expectedFingerprint?: string;
  timeouts?: CodexLinkTimeouts;
}

type RequiredTimeouts = {
  requestMs: number;
  completionMs: number;
  closeMs: number;
};

type InternalConfig = {
  scope: LinkScope;
  executable: string;
  executableArgsPrefix: string[];
  cwd: string;
  env: Record<string, string>;
  expectedCodexHome: string;
  expectedFingerprint?: string;
  timeouts: RequiredTimeouts;
  lab?: { provider: "lab"; model: string; baseUrl: string };
};

type InitResult = {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
};

type AccountReadResult = {
  account: null | { type?: string; email?: string | null; planType?: string; workspaceName?: string | null; usesCodexManagedCredentials?: boolean };
  userId?: string | null;
  requiresOpenaiAuth?: boolean | null;
  workspaceRouting?: null | { chatgptAccountId?: string; backendOrigin?: string };
};

type RawThread = {
  id: string;
  name?: string | null;
  preview?: string | null;
  cwd: string;
  status?: { type?: string; activeFlags?: string[] };
  ephemeral?: boolean;
  parentThreadId?: string | null;
  attachedToThreadId?: string | null;
  modelProvider?: string;
  model?: string | null;
  turns?: RawTurn[];
};

type RawItem = {
  id?: string;
  type?: string;
  clientId?: string | null;
  text?: string;
  phase?: string | null;
  content?: Array<{ type?: string; text?: string }>;
};

type RawTurn = {
  id?: string;
  status?: string;
  items?: RawItem[];
  error?: { message?: string } | null;
};

type ThreadResponse = { thread?: RawThread; cwd?: string; model?: string; modelProvider?: string; turns?: RawTurn[] };
type ListResponse = { data?: RawThread[]; nextCursor?: string | null };
type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingRpc = {
  method: string;
  resolve: (value: any) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type CompletionWaiter = {
  resolve: (turn: RawTurn) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

type CachedSendRecord =
  | { state: "pending"; promise: Promise<LinkResult> }
  | { state: "settled"; result: LinkResult };

type CreateRecord =
  | { state: "pending"; promise: Promise<LinkTarget> }
  | { state: "done"; target: LinkTarget }
  | { state: "uncertain"; error: CodexLinkError };

const OS_ENV_KEYS = [
  "SYSTEMROOT",
  "SYSTEMDRIVE",
  "WINDIR",
  "COMSPEC",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
] as const;

function osEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of OS_ENV_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) out[key] = value;
  }
  return out;
}

function canonicalPath(input: string): string {
  const abs = resolve(input);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

function pathKey(input: string): string {
  let text = canonicalPath(input);
  if (process.platform === "win32") text = text.toLowerCase();
  if (text.length > 1) {
    const trimmed = text.replace(/[\\/]+$/, "");
    text = trimmed.length === 2 && trimmed[1] === ":" ? `${trimmed}\\` : trimmed;
  }
  return text;
}

export function sameCodexPath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null;
}

function normalizeTimeouts(input: CodexLinkTimeouts | undefined): RequiredTimeouts {
  const pick = (value: unknown, fallback: number): number =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
  return {
    requestMs: pick(input?.requestMs, DEFAULT_REQUEST_TIMEOUT_MS),
    completionMs: pick(input?.completionMs, DEFAULT_COMPLETION_TIMEOUT_MS),
    closeMs: pick(input?.closeMs, DEFAULT_CLOSE_TIMEOUT_MS),
  };
}

function validateScope(scope: LinkScope): void {
  if (!isObject(scope)) throw new CodexLinkError("invalid-input", "LinkScope is required");
  if (scope.app !== "codex") throw new CodexLinkError("invalid-input", "scope.app must be 'codex'");
  if (!isNonEmptyString(scope.deviceId)) throw new CodexLinkError("invalid-input", "scope.deviceId is required");
  if (!isNonEmptyString(scope.profileId)) throw new CodexLinkError("invalid-input", "scope.profileId is required");
  if (!isNonEmptyString(scope.workspace) || !isAbsolute(scope.workspace)) {
    throw new CodexLinkError("invalid-input", "scope.workspace must be an absolute path");
  }
}

function copyScope(scope: LinkScope): LinkScope {
  return { app: scope.app, deviceId: scope.deviceId, profileId: scope.profileId, workspace: scope.workspace };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

const DISCOVERY_TOTAL_BUDGET_MS = 12_000;
const DISCOVERY_MAX_QUERY_ATTEMPTS = 3;
const DISCOVERY_RETRY_DELAY_MS = 150;
const REGISTRY_QUERY_TIMEOUT_MS = 6_000;
const VERSION_QUERY_TIMEOUT_MS = 4_000;

/**
 * Recovery is allowed only for read-only discovery queries (registry reads and
 * `--version`). A healthy first pass keeps the previous path and latency; retries
 * start only after a transient query failure and share one wall-clock budget.
 */
const TRANSIENT_SPAWN_ERROR_CODES = new Set([
  "ETIMEDOUT",
  "EAGAIN",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "EINTR",
  "EBUSY",
  "EACCES",
  "EPERM",
  "UNKNOWN",
]);

export type CodexDiscoveryStage =
  | "registry-query"
  | "package-root-query"
  | "package-path"
  | "version-check"
  | "complete";

export type CodexDiscoveryFailureKind = "timeout" | "temporarily-unavailable" | "unavailable";

export interface CodexDiscoveryDiagnostic {
  readonly stage: CodexDiscoveryStage;
  readonly outcome: "ok" | "absent" | "transient" | "rejected" | "unavailable";
  readonly attempts: number;
  readonly detail: string;
}

export interface CodexDiscoveryFailure {
  readonly stage: CodexDiscoveryStage;
  readonly kind: CodexDiscoveryFailureKind;
  readonly transient: boolean;
  readonly detail: string;
}

export interface CodexDiscoveryResult {
  app: "codex";
  installed: boolean | null;
  executable: string | null;
  dataDir: string | null;
  detail: string;
  version?: string;
  /** Phase that produced this outcome; "complete" only when an executable was verified. */
  stage: CodexDiscoveryStage;
  /** Present only when installed === null: the read-only checks could not finish. */
  failure?: CodexDiscoveryFailure;
  /** Per-stage attempts and rejection reasons; never contains credentials or session data. */
  diagnostics: readonly CodexDiscoveryDiagnostic[];
}

type QueryProblem = CodexDiscoveryFailure;

type SpawnSyncOutcome = {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: { code?: unknown; message?: unknown } | null;
};

type RegistryQueryResult =
  | { kind: "ok"; stdout: string; attempts: number }
  | { kind: "absent"; attempts: number }
  | { kind: "failure"; problem: QueryProblem; attempts: number };

type VersionQueryResult =
  | { kind: "ok"; version: string; attempts: number }
  | { kind: "rejected"; detail: string; attempts: number }
  | { kind: "failure"; problem: QueryProblem; attempts: number };

type RejectedCandidate = { stage: CodexDiscoveryStage; detail: string };

type CandidateDiscovery = {
  candidates: string[];
  failures: QueryProblem[];
  rejected: RejectedCandidate[];
  finalStage: CodexDiscoveryStage;
};

const DISCOVERY_STAGE_LABEL: Readonly<Record<CodexDiscoveryStage, string>> = {
  "registry-query": "官方包注册表查询",
  "package-root-query": "包根目录查询",
  "package-path": "程序路径核验",
  "version-check": "版本核验",
  complete: "完成",
};

function oneLine(value: unknown, maxLength = 180): string {
  return `${typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)}`
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Environments without SharedArrayBuffer skip the short backoff.
  }
}

/** Wait before retrying a transient query only while the discovery budget still allows it. */
function waitBeforeRetry(completedAttempt: number, deadline: number): boolean {
  const remaining = deadline - Date.now();
  if (remaining <= DISCOVERY_RETRY_DELAY_MS / 2) return false;
  const wait = Math.min(DISCOVERY_RETRY_DELAY_MS * completedAttempt, Math.max(0, remaining - 1));
  sleepSync(wait);
  return Date.now() < deadline;
}

function classifySpawnProblem(
  result: {
    status: number | null;
    signal?: NodeJS.Signals | null;
    error?: { code?: unknown; message?: unknown } | null;
  },
  stage: CodexDiscoveryStage,
  label: string,
  timeoutMs: number,
): QueryProblem {
  const code = typeof result.error?.code === "string" ? result.error.code : undefined;
  const timedOut =
    code === "ETIMEDOUT" ||
    (result.error == null && result.status === null && (result.signal ?? null) !== null);
  if (timedOut) {
    return {
      stage,
      kind: "timeout",
      transient: true,
      detail: `${label}超时（单次上限 ${timeoutMs}ms）`,
    };
  }
  const transient = code !== undefined && TRANSIENT_SPAWN_ERROR_CODES.has(code);
  const message = oneLine(result.error?.message) || (result.signal ? `signal ${result.signal}` : "未知错误");
  return {
    stage,
    kind: transient ? "temporarily-unavailable" : "unavailable",
    transient,
    detail: `${label}无法执行（${code ? `${code}: ` : ""}${message}）`,
  };
}

function diagnostic(
  stage: CodexDiscoveryStage,
  outcome: CodexDiscoveryDiagnostic["outcome"],
  attempts: number,
  detail: string,
): CodexDiscoveryDiagnostic {
  return { stage, outcome, attempts, detail };
}

/** `reg query` exits 1 for a missing key/value; access denial is not evidence of absence. */
function isRegistryMiss(result: SpawnSyncOutcome): boolean {
  if (result.status !== 1) return false;
  if (`${result.stdout ?? ""}`.trim().length > 0) return false;
  const stderr = `${result.stderr ?? ""}`.trim();
  if (stderr.length === 0) return true;
  return !/access is denied|拒绝访问|permission denied|权限不足/i.test(stderr);
}

function codexVersion(
  executable: string,
  deadline: number,
  diagnostics: CodexDiscoveryDiagnostic[],
): VersionQueryResult {
  let attempts = 0;
  let lastProblem: QueryProblem | null = null;
  for (let attempt = 1; attempt <= DISCOVERY_MAX_QUERY_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 1) {
      lastProblem = lastProblem ?? {
        stage: "version-check",
        kind: "timeout",
        transient: true,
        detail: "发现总预算已耗尽，未发起版本核验",
      };
      break;
    }
    const timeoutMs = Math.max(1, Math.min(VERSION_QUERY_TIMEOUT_MS, remaining));
    attempts = attempt;
    let result: SpawnSyncOutcome;
    try {
      result = spawnSync(executable, ["--version"], {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        env: osEnv(process.env),
      });
    } catch (error) {
      const wrapped = isObject(error) ? (error as { code?: unknown; message?: unknown }) : { message: String(error) };
      lastProblem = classifySpawnProblem(
        { status: null, signal: null, error: wrapped },
        "version-check",
        "版本核验",
        timeoutMs,
      );
      if (!lastProblem.transient || attempt >= DISCOVERY_MAX_QUERY_ATTEMPTS) break;
      if (!waitBeforeRetry(attempt, deadline)) break;
      continue;
    }
    if (result.error != null || result.status === null) {
      const problem = classifySpawnProblem(result, "version-check", "版本核验", timeoutMs);
      lastProblem = problem;
      if (!problem.transient || attempt >= DISCOVERY_MAX_QUERY_ATTEMPTS) break;
      if (!waitBeforeRetry(attempt, deadline)) break;
      continue;
    }
    if (result.status !== 0) {
      const detail = `--version 返回退出码 ${result.status}`;
      diagnostics.push(diagnostic("version-check", "rejected", attempt, detail));
      return { kind: "rejected", detail, attempts: attempt };
    }
    const output = `${result.stdout ?? ""}`.trim();
    const match = /^codex-cli\s+(\S+)/.exec(output);
    if (!match) {
      const detail = "--version 输出不符合 codex-cli <版本> 格式";
      diagnostics.push(diagnostic("version-check", "rejected", attempt, detail));
      return { kind: "rejected", detail, attempts: attempt };
    }
    diagnostics.push(diagnostic("version-check", "ok", attempt, `版本核验通过（第 ${attempt} 次尝试）`));
    return { kind: "ok", version: match[1]!, attempts: attempt };
  }
  const problem = lastProblem ?? {
    stage: "version-check",
    kind: "timeout",
    transient: true,
    detail: "版本核验未完成",
  };
  diagnostics.push(
    diagnostic(
      "version-check",
      problem.transient ? "transient" : "unavailable",
      attempts,
      `${problem.detail}；共尝试 ${attempts} 次`,
    ),
  );
  return { kind: "failure", problem, attempts };
}

/** Host-side trusted discovery. No renderer input is involved. */
export function resolveCodexHome(): string {
  const configured = process.env.CODEX_HOME;
  if (typeof configured === "string" && configured.trim().length > 0) return resolve(configured);
  const home = process.env.USERPROFILE || process.env.HOME || homedir();
  return join(home, ".codex");
}

function isPathInside(child: string, parent: string): boolean {
  const childKey = pathKey(child);
  const parentKey = pathKey(parent);
  const sep = process.platform === "win32" ? "\\" : "/";
  return childKey.startsWith(parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`);
}

function runRegistryQuery(
  args: string[],
  stage: "registry-query" | "package-root-query",
  deadline: number,
  diagnostics: CodexDiscoveryDiagnostic[],
): RegistryQueryResult {
  if (process.platform !== "win32") return { kind: "absent", attempts: 0 };
  const label = stage === "registry-query" ? "官方包注册表查询" : "包根目录查询";
  const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  const regExe = join(systemRoot, "System32", "reg.exe");
  let attempts = 0;
  let lastProblem: QueryProblem | null = null;
  for (let attempt = 1; attempt <= DISCOVERY_MAX_QUERY_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 1) {
      lastProblem = lastProblem ?? {
        stage,
        kind: "timeout",
        transient: true,
        detail: "发现总预算已耗尽，未发起注册表查询",
      };
      break;
    }
    const timeoutMs = Math.max(1, Math.min(REGISTRY_QUERY_TIMEOUT_MS, remaining));
    attempts = attempt;
    let result: SpawnSyncOutcome;
    try {
      result = spawnSync(regExe, args, {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        env: osEnv(process.env),
      });
    } catch (error) {
      const wrapped = isObject(error) ? (error as { code?: unknown; message?: unknown }) : { message: String(error) };
      lastProblem = classifySpawnProblem(
        { status: null, signal: null, error: wrapped },
        stage,
        label,
        timeoutMs,
      );
      if (!lastProblem.transient || attempt >= DISCOVERY_MAX_QUERY_ATTEMPTS) break;
      if (!waitBeforeRetry(attempt, deadline)) break;
      continue;
    }
    if (result.error == null && result.status === 0) {
      const stdout = `${result.stdout ?? ""}`;
      diagnostics.push(diagnostic(stage, "ok", attempt, `注册表查询成功（第 ${attempt} 次尝试）`));
      return { kind: "ok", stdout, attempts: attempt };
    }
    if (result.error == null && isRegistryMiss(result)) {
      diagnostics.push(diagnostic(stage, "absent", attempt, "注册表项或值不存在（明确未命中，不重试）"));
      return { kind: "absent", attempts: attempt };
    }
    if (result.error == null) {
      const stderr = oneLine(result.stderr);
      const problem: QueryProblem = {
        stage,
        kind: "unavailable",
        transient: false,
        detail: `注册表查询返回退出码 ${result.status ?? "null"}${stderr ? `（${stderr}）` : ""}`,
      };
      diagnostics.push(diagnostic(stage, "unavailable", attempt, problem.detail));
      return { kind: "failure", problem, attempts: attempt };
    }
    const problem = classifySpawnProblem(result, stage, label, timeoutMs);
    lastProblem = problem;
    if (!problem.transient || attempt >= DISCOVERY_MAX_QUERY_ATTEMPTS) break;
    if (!waitBeforeRetry(attempt, deadline)) break;
  }
  const problem = lastProblem ?? {
    stage,
    kind: "timeout",
    transient: true,
    detail: "发现总预算耗尽，注册表查询未完成",
  };
  diagnostics.push(
    diagnostic(stage, problem.transient ? "transient" : "unavailable", attempts, `${problem.detail}；共尝试 ${attempts} 次`),
  );
  return { kind: "failure", problem, attempts };
}

/**
 * Official packaged app discovery. Only OS package registration is trusted;
 * PATH and caller-supplied executable paths are deliberately never consulted.
 */
function packagedExecutableCandidates(
  deadline: number,
  diagnostics: CodexDiscoveryDiagnostic[],
): CandidateDiscovery {
  if (process.platform !== "win32") {
    // Fixed official bundle locations only; no PATH lookup.
    const candidates = [
      "/Applications/Codex.app/Contents/Resources/codex",
      join(homedir(), "Applications", "Codex.app", "Contents", "Resources", "codex"),
    ].filter((candidate) => existsSync(candidate));
    return { candidates, failures: [], rejected: [], finalStage: "package-path" };
  }
  const packagesRoot =
    "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
  const keyList = runRegistryQuery(
    ["query", packagesRoot, "/f", "OpenAI.Codex_", "/k"],
    "registry-query",
    deadline,
    diagnostics,
  );
  if (keyList.kind === "failure") {
    return { candidates: [], failures: [keyList.problem], rejected: [], finalStage: "registry-query" };
  }
  if (keyList.kind === "absent") {
    return { candidates: [], failures: [], rejected: [], finalStage: "registry-query" };
  }
  const keys = keyList.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("HKEY_CURRENT_USER\\") && line.includes("\\Packages\\OpenAI.Codex_"))
    .filter((line) => !line.slice(line.indexOf("\\Packages\\OpenAI.Codex_") + 10).includes("\\"))
    .sort()
    .reverse();
  if (keys.length === 0) {
    return { candidates: [], failures: [], rejected: [], finalStage: "registry-query" };
  }
  const candidates: string[] = [];
  const failures: QueryProblem[] = [];
  const rejected: RejectedCandidate[] = [];
  let finalStage: CodexDiscoveryStage = "package-root-query";
  for (const key of keys) {
    const values = runRegistryQuery(
      ["query", key, "/v", "PackageRootFolder"],
      "package-root-query",
      deadline,
      diagnostics,
    );
    if (values.kind === "failure") {
      failures.push(values.problem);
      continue;
    }
    if (values.kind === "absent") {
      const detail = `包注册表项缺少 PackageRootFolder（${key}）`;
      rejected.push({ stage: "package-root-query", detail });
      diagnostics.push(diagnostic("package-root-query", "rejected", values.attempts, detail));
      continue;
    }
    const match = /PackageRootFolder\s+REG_SZ\s+(.+?)\s*$/m.exec(values.stdout);
    const root = match ? match[1].trim() : "";
    if (!root || !isAbsolute(root)) {
      finalStage = "package-path";
      const detail = `PackageRootFolder 缺失或不是绝对路径（${key}）`;
      rejected.push({ stage: "package-path", detail });
      diagnostics.push(diagnostic("package-path", "rejected", 1, detail));
      continue;
    }
    const executable = join(root, "app", "resources", "codex.exe");
    if (!existsSync(executable)) {
      finalStage = "package-path";
      const detail = `官方包路径下未找到 app\\resources\\codex.exe（${key}）`;
      rejected.push({ stage: "package-path", detail });
      diagnostics.push(diagnostic("package-path", "rejected", 1, detail));
      continue;
    }
    const canonical = canonicalPath(executable);
    if (!isPathInside(canonical, root)) {
      finalStage = "package-path";
      const detail = `规范化后的 codex.exe 位于包根目录之外（${key}）`;
      rejected.push({ stage: "package-path", detail });
      diagnostics.push(diagnostic("package-path", "rejected", 1, detail));
      continue;
    }
    candidates.push(canonical);
  }
  if (candidates.length > 0) finalStage = "package-path";
  return { candidates, failures, rejected, finalStage };
}

/** Trusted package-internal discovery exposed to the SuperFish host. */
export function discoverCodexInstallation(): CodexDiscoveryResult {
  const dataDir = resolveCodexHome();
  const diagnostics: CodexDiscoveryDiagnostic[] = [];
  const deadline = Date.now() + DISCOVERY_TOTAL_BUDGET_MS;
  const candidateDiscovery = packagedExecutableCandidates(deadline, diagnostics);
  const failures: QueryProblem[] = [...candidateDiscovery.failures];
  const rejected: RejectedCandidate[] = [...candidateDiscovery.rejected];
  const seen = new Set<string>();
  for (const executable of candidateDiscovery.candidates) {
    const key = pathKey(executable);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (!statSync(executable).isFile()) {
        const detail = "候选 codex.exe 不是普通文件";
        rejected.push({ stage: "package-path", detail });
        diagnostics.push(diagnostic("package-path", "rejected", 1, detail));
        continue;
      }
    } catch (error) {
      const detail = `候选 codex.exe 不可读（${oneLine(error instanceof Error ? error.message : error)}）`;
      rejected.push({ stage: "package-path", detail });
      diagnostics.push(diagnostic("package-path", "rejected", 1, detail));
      continue;
    }
    const lookup = codexVersion(executable, deadline, diagnostics);
    if (lookup.kind === "ok") {
      return {
        app: "codex",
        installed: true,
        executable,
        dataDir,
        version: lookup.version,
        detail:
          "已发现官方包内 Codex（可信 Appx 注册/固定应用包路径；注册表查询与版本核验通过）。app-server stdio 可后台续接；原生桌面侧栏未验证。",
        stage: "complete",
        diagnostics,
      };
    }
    if (lookup.kind === "failure") {
      failures.push(lookup.problem);
    } else {
      const detail = `候选未通过版本核验：${lookup.detail}`;
      rejected.push({ stage: "version-check", detail });
    }
  }
  if (failures.length > 0) {
    const first = failures[0]!;
    const extra = failures.length > 1 ? `（另有 ${failures.length - 1} 项查询未完成）` : "";
    return {
      app: "codex",
      installed: null,
      executable: null,
      dataDir,
      detail: `Codex 入口发现未完成（阶段：${DISCOVERY_STAGE_LABEL[first.stage]}）：${first.detail}${extra}；暂不能确认是否安装，本次只读查询失败仅表示暂时无法核验。`,
      stage: first.stage,
      failure: { ...first },
      diagnostics,
    };
  }
  const lastRejected = rejected.length > 0 ? rejected[rejected.length - 1]! : null;
  const finalStage = lastRejected?.stage ?? candidateDiscovery.finalStage;
  return {
    app: "codex",
    installed: false,
    executable: null,
    dataDir,
    detail: lastRejected
      ? `官方包注册/固定应用包路径中未发现通过校验的 Codex（阶段：${DISCOVERY_STAGE_LABEL[lastRejected.stage]}：${lastRejected.detail}）；不接受 PATH 同名程序或调用方路径。`
      : `未在官方包注册/固定应用包路径中发现 Codex（阶段：${DISCOVERY_STAGE_LABEL[candidateDiscovery.finalStage]}）；不接受 PATH 同名程序或调用方路径。`,
    stage: finalStage,
    diagnostics,
  };
}

function buildProductConfig(options: CodexLinkDriverOptions): InternalConfig {
  if (!isObject(options)) throw new CodexLinkError("invalid-input", "options are required");
  validateScope(options.scope);
  const discovery = discoverCodexInstallation();
  if (!discovery.installed || !discovery.executable) {
    if (discovery.installed === null) {
      const failure = discovery.failure;
      const stage = DISCOVERY_STAGE_LABEL[failure?.stage ?? discovery.stage];
      const code: CodexLinkErrorCode = failure?.kind === "timeout" ? "timeout" : "unknown";
      throw new CodexLinkError(
        code,
        `暂时无法核验官方 Codex CLI（阶段：${stage}）：${failure?.detail ?? discovery.detail}`,
        { definite: false },
      );
    }
    throw new CodexLinkError(
      "unsupported",
      `未发现受信任的官方 Codex CLI，无法创建驱动：${discovery.detail}`,
    );
  }
  const env = osEnv(process.env);
  for (const key of ["USERPROFILE", "HOME", "TMP", "TEMP", "APPDATA", "LOCALAPPDATA"] as const) {
    const value = process.env[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  const userHome = env.USERPROFILE || env.HOME || homedir();
  env.USERPROFILE = userHome;
  env.HOME = env.HOME || userHome;
  env.TMP = env.TMP || tmpdir();
  env.TEMP = env.TEMP || env.TMP;
  if (!env.APPDATA) env.APPDATA = join(userHome, "AppData", "Roaming");
  if (!env.LOCALAPPDATA) env.LOCALAPPDATA = join(userHome, "AppData", "Local");
  const codexHome = resolveCodexHome();
  env.CODEX_HOME = codexHome;
  return {
    scope: copyScope(options.scope),
    executable: discovery.executable,
    executableArgsPrefix: [],
    cwd: existsSync(userHome) ? userHome : tmpdir(),
    env,
    expectedCodexHome: codexHome,
    expectedFingerprint: isNonEmptyString(options.expectedFingerprint) ? options.expectedFingerprint : undefined,
    timeouts: normalizeTimeouts(options.timeouts),
  };
}

function assertLabDirectory(input: string, label: string): void {
  if (!isNonEmptyString(input) || !isAbsolute(input)) {
    throw new CodexLinkError("invalid-input", `labHome.${label} must be an absolute path`);
  }
  let stat;
  try {
    stat = statSync(input);
  } catch {
    throw new CodexLinkError("invalid-input", `labHome.${label} must exist`);
  }
  if (!stat.isDirectory()) throw new CodexLinkError("invalid-input", `labHome.${label} must be a directory`);
}

function buildLabConfig(options: CodexIsolatedLabOptions): InternalConfig {
  if (!isObject(options) || options.forTestOnly !== true) {
    throw new CodexLinkError("invalid-input", "isolated lab entry requires forTestOnly: true");
  }
  validateScope(options.scope);
  if (!isNonEmptyString(options.executable) || !isAbsolute(options.executable)) {
    throw new CodexLinkError("invalid-input", "lab executable must be an absolute path");
  }
  try {
    if (!statSync(options.executable).isFile()) throw new Error("not a file");
  } catch {
    throw new CodexLinkError("invalid-input", "lab executable must exist");
  }
  const prefix = options.executableArgsPrefix ?? [];
  if (!Array.isArray(prefix) || prefix.some((arg) => typeof arg !== "string")) {
    throw new CodexLinkError("invalid-input", "executableArgsPrefix must be a string array");
  }
  if (!isObject(options.labHome)) throw new CodexLinkError("invalid-input", "labHome is required");
  for (const key of ["homeDir", "codexHome", "tempDir", "appDataDir", "localAppDataDir"] as const) {
    assertLabDirectory(options.labHome[key], key);
  }
  if (!isObject(options.lab)) throw new CodexLinkError("invalid-input", "lab options are required");
  if (options.lab.provider !== "lab") throw new CodexLinkError("invalid-input", "lab.provider must be 'lab'");
  if (!isNonEmptyString(options.lab.model)) throw new CodexLinkError("invalid-input", "lab.model is required");
  let url: URL;
  try {
    url = new URL(options.lab.baseUrl);
  } catch {
    throw new CodexLinkError("invalid-input", "lab.baseUrl must be a valid URL");
  }
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port) {
    throw new CodexLinkError("invalid-input", "lab.baseUrl must be http://127.0.0.1:<port>/...");
  }
  const env = osEnv(process.env);
  env.USERPROFILE = options.labHome.homeDir;
  env.HOME = options.labHome.homeDir;
  env.CODEX_HOME = options.labHome.codexHome;
  env.TMP = options.labHome.tempDir;
  env.TEMP = options.labHome.tempDir;
  env.APPDATA = options.labHome.appDataDir;
  env.LOCALAPPDATA = options.labHome.localAppDataDir;
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
    env[key] = "http://127.0.0.1:1";
  }
  env.NO_PROXY = "127.0.0.1,localhost";
  env.no_proxy = "127.0.0.1,localhost";
  return {
    scope: copyScope(options.scope),
    executable: options.executable,
    executableArgsPrefix: [...prefix],
    cwd: options.labHome.homeDir,
    env,
    expectedCodexHome: options.labHome.codexHome,
    expectedFingerprint: isNonEmptyString(options.expectedFingerprint) ? options.expectedFingerprint : undefined,
    timeouts: normalizeTimeouts(options.timeouts),
    lab: { provider: "lab", model: options.lab.model, baseUrl: options.lab.baseUrl },
  };
}

function labConfigFlags(lab: { model: string; baseUrl: string }): string[] {
  const settings = [
    "analytics.enabled=false",
    "check_for_update_on_startup=false",
    'model_providers.lab.name="lab"',
    `model_providers.lab.base_url=${JSON.stringify(lab.baseUrl)}`,
    'model_providers.lab.wire_api="responses"',
    'model_provider="lab"',
    `model=${JSON.stringify(lab.model)}`,
    "model_providers.lab.request_max_retries=0",
    "model_providers.lab.stream_max_retries=0",
    "features.shell_tool=false",
    "features.memories=false",
    "features.web_search_request=false",
  ];
  return settings.flatMap((setting) => ["-c", setting]);
}

function mapRpcError(method: string, error: { code?: number; message?: string } | undefined): CodexLinkError {
  const message = typeof error?.message === "string" ? error.message : "unknown Codex app-server error";
  const lower = message.toLowerCase();
  if (lower.includes("archived")) return new CodexLinkError("archived", message);
  if (method === "thread/read" && lower.startsWith("thread not loaded")) {
    return new CodexLinkError("not-found", message);
  }
  if (lower.includes("no rollout found") || lower.includes("thread not found") || lower.includes("not found")) {
    return new CodexLinkError("not-found", message);
  }
  if (
    lower.includes("already active") ||
    lower.includes("turn in progress") ||
    lower.includes("thread is active") ||
    lower.includes("already running") ||
    lower.includes("busy")
  ) {
    return new CodexLinkError("busy", message);
  }
  if (
    lower.includes("unauthorized") ||
    lower.includes("authentication") ||
    lower.includes("not logged in") ||
    lower.includes("login required") ||
    lower.includes("http 401") ||
    lower.includes("401") ||
    lower.includes("api key")
  ) {
    return new CodexLinkError("auth", message);
  }
  if (lower.includes("additional context") || lower.includes("invalid")) {
    return new CodexLinkError("invalid-input", message);
  }
  return new CodexLinkError("unknown", message);
}

function checkStatusFor(code: CodexLinkErrorCode): LinkCheck {
  switch (code) {
    case "deleted":
    case "archived":
    case "busy":
    case "auth":
    case "offline":
    case "mismatch":
    case "unsupported":
      return { status: code };
    default:
      return { status: "unknown" };
  }
}

function sendReasonFor(code: CodexLinkErrorCode): string {
  switch (code) {
    case "not-found":
      return "not-found";
    case "deleted":
    case "archived":
    case "busy":
    case "auth":
    case "offline":
    case "mismatch":
    case "unsupported":
    case "invalid-input":
    case "unknown":
      return code;
    case "timeout":
      return "send-timeout";
    case "uncertain":
      return "uncertain";
  }
}

/**
 * Local quota detection. The remote bridge and offline ACP staging ship only the four fixed
 * driver source files, so this driver must not add a runtime import outside that closure.
 * The patterns, the canonical code and the matching behaviour are identical to
 * `isQuotaLimitText` / `QUOTA_EXCEEDED_REASON` in `agent-link-failure-reason.ts` (keep them
 * in sync; the shared rules module is verified against the same cases).
 */
const QUOTA_EXCEEDED_REASON = "quota-exceeded";

const QUOTA_LIMIT_PATTERNS: readonly RegExp[] = [
  /usage\s+limit/i,
  /hit\s+your\s+usage\s+limit/i,
  /exceeded\s+(?:your\s+)?(?:current\s+)?quota/i,
  /insufficient[_\s-]*quota/i,
  /quota\s+(?:exceeded|exhausted|limit)/i,
  /额度(?:已)?(?:用尽|耗尽|不足|上限)/,
  /用量上限/,
  /配额(?:已)?(?:用尽|耗尽|不足)/,
];

/**
 * True only when the text explicitly says the quota / usage limit is exhausted. Rates such
 * as "rate limit exceeded, retry in 1s" or "429 Too Many Requests" are not quota exhaustion.
 */
function isQuotaLimitText(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const value = text.trim();
  if (value.length === 0) return false;
  return QUOTA_LIMIT_PATTERNS.some((pattern) => pattern.test(value));
}

/**
 * A failed turn whose error text explicitly reports quota / usage-limit exhaustion is
 * collapsed to the single canonical code. Every other message keeps the exact historical
 * `turn-failed: <message>` (or bare `turn-failed`) wording, byte for byte.
 */
function reasonForTurnFailure(message: string): string {
  if (message.length > 0 && isQuotaLimitText(message)) return QUOTA_EXCEEDED_REASON;
  return message ? `turn-failed: ${message}` : "turn-failed";
}

/**
 * Map an RPC / send failure to a reason without changing its status classification: an
 * explicit quota-limit message becomes `quota-exceeded`, everything else is the original
 * `sendReasonFor(code)` result. Callers keep `rejected` / `uncertain` exactly as before.
 */
function reasonForSendFailure(code: CodexLinkErrorCode, message: string | undefined): string {
  return isQuotaLimitText(message) ? QUOTA_EXCEEDED_REASON : sendReasonFor(code);
}

function normalizeError(error: unknown): CodexLinkError {
  if (error instanceof CodexLinkError) return error;
  return new CodexLinkError("unknown", error instanceof Error ? error.message : String(error));
}

function turnKey(threadId: string, turnId: string): string {
  return `${threadId}\u0000${turnId}`;
}

function threadTitle(thread: RawThread): string {
  if (typeof thread.name === "string" && thread.name.length > 0) return thread.name;
  if (typeof thread.preview === "string" && thread.preview.length > 0) return thread.preview;
  return "未命名";
}

function extractMessages(thread: RawThread): LinkTurn[] {
  const out: LinkTurn[] = [];
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turn of turns) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (!isObject(item)) continue;
      if (item.type === "userMessage") {
        const content = Array.isArray(item.content) ? item.content : [];
        const text = content
          .filter((part) => isObject(part) && part.type === "text" && typeof part.text === "string")
          .map((part) => part.text as string)
          .join("");
        if (text.length > 0 && typeof item.id === "string") {
          out.push({ role: "user", text, eventId: item.id });
        }
      } else if (item.type === "agentMessage" && typeof item.text === "string" && item.text.length > 0) {
        if (typeof item.id === "string") out.push({ role: "assistant", text: item.text, eventId: item.id });
      }
    }
  }
  return out;
}

function userMessageText(item: RawItem): string {
  const content = Array.isArray(item.content) ? item.content : [];
  return content
    .filter((part) => isObject(part) && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("");
}

function findNativeRequest(thread: RawThread, requestId: string): { turn: RawTurn; text: string } | null {
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  for (const turn of turns) {
    const items = Array.isArray(turn.items) ? turn.items : [];
    for (const item of items) {
      if (isObject(item) && item.type === "userMessage" && item.clientId === requestId) {
        return { turn, text: userMessageText(item) };
      }
    }
  }
  return null;
}

function pickFinalAgentMessage(turn: RawTurn): RawItem | null {
  const items = Array.isArray(turn.items) ? turn.items : [];
  const agents = items.filter(
    (item) => isObject(item) && item.type === "agentMessage" && typeof item.text === "string",
  );
  if (agents.length === 0) return null;
  const finals = agents.filter((item) => item.phase === "final_answer");
  if (finals.length > 0) return finals[finals.length - 1];
  for (let index = agents.length - 1; index >= 0; index -= 1) {
    if (typeof agents[index].text === "string" && agents[index].text!.length > 0) return agents[index];
  }
  return agents[agents.length - 1];
}

function sanitizeReason(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 240);
}

function sameScope(target: LinkTarget, scope: LinkScope): boolean {
  return (
    isObject(target) &&
    target.app === scope.app &&
    target.deviceId === scope.deviceId &&
    target.profileId === scope.profileId &&
    isNonEmptyString(target.workspace) &&
    sameCodexPath(target.workspace, scope.workspace) &&
    isNonEmptyString(target.nativeId)
  );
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
      // A hostile thenable getter cannot escape the refused dispatch.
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

function isCreatePreSubmitRefusal(error: unknown): boolean {
  return isObject(error)
    && error.code === "AUTHORIZATION_UNVERIFIED"
    && error.preSubmit === true
    && error.sent === false;
}

class CodexLinkDriverImpl implements CodexLinkDriver {
  readonly scope: LinkScope;

  private readonly cfg: InternalConfig;
  private readonly workspace: string;
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<void> | null = null;
  private initInfo: InitResult | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private completionBuffer = new Map<string, RawTurn>();
  private completionWaiters = new Map<string, CompletionWaiter[]>();
  private deletedConfirmed = new Set<string>();
  private archivedNotified = new Set<string>();
  private unarchivedNotified = new Set<string>();
  private sendRecords = new Map<string, CachedSendRecord>();
  private createRecords = new Map<string, CreateRecord>();
  private inFlight = new Map<string, string>();
  private expectedFingerprint: string | undefined;
  private accountPresent = false;
  private verifiedIdentity: CodexIdentity | null = null;
  private lastFailure: CodexLinkErrorCode | null = null;
  private closed = false;
  private closing: Promise<void> | null = null;
  private stderrTail: string[] = [];

  constructor(cfg: InternalConfig) {
    this.cfg = cfg;
    this.scope = Object.freeze({ ...cfg.scope });
    this.workspace = canonicalPath(cfg.scope.workspace);
    this.expectedFingerprint = cfg.expectedFingerprint;
  }

  get executable(): string {
    return this.cfg.executable;
  }

  get codexHome(): string {
    return this.cfg.expectedCodexHome;
  }

  get identity(): CodexIdentity | null {
    return this.verifiedIdentity;
  }

  get capabilities(): LinkCapabilities {
    const verified = this.verifiedIdentity !== null && this.isChildAlive() && !this.closed;
    let evidence: LinkEvidence = "unknown";
    if (verified) evidence = "available";
    else if (this.lastFailure === "auth") evidence = "auth";
    else if (this.lastFailure === "offline" || this.closed) evidence = "offline";
    return {
      tiers: {
        // Never claim the real desktop sidebar without operating the actual desktop UI.
        sidebar: "unknown",
        background: evidence,
        task: evidence,
        connector: "unsupported",
      },
      create: verified,
      resume: verified,
      context: true,
      observe: verified,
    };
  }

  async ready(): Promise<void> {
    await this.ensureIdentity();
  }

  private isChildAlive(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  private handleChildExit(child: ChildProcessWithoutNullStreams, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.initInfo = null;
    this.verifiedIdentity = null;
    this.lastFailure = "offline";
    const detail = `codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})`;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new CodexLinkError("offline", detail, { definite: false }));
    }
    this.pending.clear();
    for (const [key, waiters] of this.completionWaiters) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new CodexLinkError("offline", detail, { definite: false }));
      }
      this.completionWaiters.delete(key);
    }
  }

  private async spawnServer(): Promise<void> {
    if (this.closed) throw new CodexLinkError("offline", "driver is closed");
    if (this.isChildAlive() && this.initInfo) return;
    if (this.starting) return this.starting;
    this.starting = this.startServerInner().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startServerInner(): Promise<void> {
    const args = [
      ...this.cfg.executableArgsPrefix,
      "app-server",
      "--listen",
      "stdio://",
      ...(this.cfg.lab ? labConfigFlags(this.cfg.lab) : []),
    ];
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.cfg.executable, args, {
        cwd: this.cfg.cwd,
        env: this.cfg.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      this.lastFailure = "offline";
      throw new CodexLinkError("offline", `failed to spawn codex app-server: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.child = child;
    this.stderrTail = [];
    child.stdin.on("error", () => {});
    child.on("error", () => {
      this.handleChildExit(child, null, null);
    });
    child.on("exit", (code, signal) => {
      this.handleChildExit(child, code, signal);
    });
    const stderr = createInterface({ input: child.stderr });
    stderr.on("line", (line) => {
      const text = line.trim();
      if (!text) return;
      this.stderrTail.push(text.slice(0, 300));
      if (this.stderrTail.length > 20) this.stderrTail.shift();
    });
    const stdout = createInterface({ input: child.stdout });
    stdout.on("line", (line) => {
      if (line.trim().length === 0) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        return;
      }
      this.handleMessage(child, message);
    });
    try {
      const init = await this.rpc<InitResult>(
        "initialize",
        {
          clientInfo: { name: CLIENT_NAME, title: CLIENT_TITLE, version: CLIENT_VERSION },
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        this.cfg.timeouts.requestMs,
      );
      if (
        !isObject(init) ||
        !isNonEmptyString(init.userAgent) ||
        !isNonEmptyString(init.codexHome) ||
        !isNonEmptyString(init.platformFamily) ||
        !isNonEmptyString(init.platformOs)
      ) {
        throw new CodexLinkError("unknown", "initialize returned an incomplete identity response");
      }
      if (!sameCodexPath(init.codexHome, this.cfg.expectedCodexHome)) {
        throw new CodexLinkError(
          "mismatch",
          `codexHome mismatch: expected ${this.cfg.expectedCodexHome}, received ${init.codexHome}`,
        );
      }
      this.writeNotification("initialized", {});
      this.initInfo = {
        userAgent: init.userAgent,
        codexHome: init.codexHome,
        platformFamily: init.platformFamily,
        platformOs: init.platformOs,
      };
      this.lastFailure = null;
    } catch (error) {
      const mapped = normalizeError(error);
      this.lastFailure = mapped.code;
      this.initInfo = null;
      if (this.child === child) {
        this.child = null;
        try {
          await this.shutdownChild(child);
        } catch {
          // Best-effort cleanup of our own child only.
        }
      }
      throw mapped;
    }
  }

  private writeRaw(payload: unknown, mutating: boolean): void {
    const child = this.child;
    if (!child || child.exitCode !== null || !child.stdin.writable) {
      throw new CodexLinkError("offline", "codex app-server is not running", { definite: !mutating });
    }
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        // The pending request rejects when the child exits; this callback keeps
        // stream errors from becoming uncaught EventEmitter errors.
        void error;
      });
    } catch (error) {
      throw new CodexLinkError(
        "offline",
        `failed to write to codex app-server: ${error instanceof Error ? error.message : String(error)}`,
        { definite: !mutating },
      );
    }
  }

  private writeNotification(method: string, params: unknown): void {
    this.writeRaw({ method, params }, false);
  }

  private rpc<T>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const child = this.child;
      if (!child || child.exitCode !== null || this.closed) {
        rejectPromise(new CodexLinkError("offline", "codex app-server is not running", { definite: true }));
        return;
      }
      const id = this.nextId++;
      const mutating = method === "thread/start" || method === "turn/start";
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          rejectPromise(
            new CodexLinkError("timeout", `${method} timed out after ${timeoutMs}ms`, { definite: !mutating }),
          );
        }
      }, timeoutMs);
      this.pending.set(id, { method, resolve: resolvePromise, reject: rejectPromise, timer });
      try {
        this.writeRaw({ id, method, params }, mutating);
      } catch (error) {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          rejectPromise(normalizeError(error));
        }
      }
    });
  }

  private handleMessage(child: ChildProcessWithoutNullStreams, message: RpcMessage): void {
    if (this.child !== child) return;
    if (typeof message.method === "string") {
      if (message.id !== undefined) {
        // Server-initiated interactive approvals are outside this driver's contract;
        // answer with a JSON-RPC error so a turn never hangs waiting on us.
        try {
          this.writeRaw(
            {
              id: message.id,
              error: { code: -32601, message: "SuperFish agent-link does not handle interactive server requests" },
            },
            false,
          );
        } catch {
          // Child exit handling will settle pending work.
        }
        return;
      }
      this.handleNotification(message.method, message.params);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return; // Wrong receipt for an unknown or already settled request.
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(mapRpcError(pending.method, message.error));
    } else {
      pending.resolve(message.result);
    }
  }

  private handleNotification(method: string, params: any): void {
    if (!isObject(params)) return;
    if (method === "turn/completed") {
      const threadId = params.threadId;
      const turn = params.turn as RawTurn | undefined;
      if (!isNonEmptyString(threadId) || !isObject(turn) || !isNonEmptyString(turn.id)) return;
      const key = turnKey(threadId, turn.id);
      const waiters = this.completionWaiters.get(key);
      if (waiters && waiters.length > 0) {
        this.completionWaiters.delete(key);
        for (const waiter of waiters) {
          clearTimeout(waiter.timer);
          waiter.resolve(turn);
        }
        return;
      }
      this.completionBuffer.set(key, turn);
      if (this.completionBuffer.size > MAX_BUFFERED_COMPLETIONS) {
        const oldest = this.completionBuffer.keys().next().value;
        if (typeof oldest === "string") this.completionBuffer.delete(oldest);
      }
      return;
    }
    if (method === "thread/deleted" && isNonEmptyString(params.threadId)) {
      this.deletedConfirmed.add(params.threadId);
      return;
    }
    if (method === "thread/archived" && isNonEmptyString(params.threadId)) {
      this.archivedNotified.add(params.threadId);
      this.unarchivedNotified.delete(params.threadId);
      return;
    }
    if (method === "thread/unarchived" && isNonEmptyString(params.threadId)) {
      this.archivedNotified.delete(params.threadId);
      this.unarchivedNotified.add(params.threadId);
      return;
    }
    // All other notifications (including notifications for other threads) are
    // intentionally ignored; they never settle a target turn.
  }

  private waitForCompletion(key: string, timeoutMs: number): Promise<RawTurn> {
    return new Promise<RawTurn>((resolvePromise, rejectPromise) => {
      const waiter: CompletionWaiter = {
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: setTimeout(() => {
          const current = this.completionWaiters.get(key);
          if (current) {
            const remaining = current.filter((entry) => entry !== waiter);
            if (remaining.length > 0) this.completionWaiters.set(key, remaining);
            else this.completionWaiters.delete(key);
          }
          rejectPromise(new CodexLinkError("timeout", "turn completion timed out", { definite: false }));
        }, timeoutMs),
      };
      const current = this.completionWaiters.get(key) ?? [];
      current.push(waiter);
      this.completionWaiters.set(key, current);
    });
  }

  private async ensureServer(): Promise<void> {
    if (this.closed) throw new CodexLinkError("offline", "driver is closed");
    if (this.isChildAlive() && this.initInfo) return;
    await this.spawnServer();
  }

  private async verifyIdentity(): Promise<CodexIdentity> {
    await this.ensureServer();
    const init = this.initInfo;
    if (!init) throw new CodexLinkError("offline", "codex app-server is not initialized");
    let accountResult: AccountReadResult;
    try {
      accountResult = await this.rpc<AccountReadResult>(
        "account/read",
        { refreshToken: false },
        this.cfg.timeouts.requestMs,
      );
    } catch (error) {
      const mapped = normalizeError(error);
      this.lastFailure = mapped.code;
      this.verifiedIdentity = null;
      throw mapped;
    }
    if (!isObject(accountResult)) {
      const error = new CodexLinkError("unknown", "account/read returned a malformed response");
      this.lastFailure = error.code;
      this.verifiedIdentity = null;
      throw error;
    }
    const account = accountResult.account && isObject(accountResult.account) ? accountResult.account : null;
    const requiresOpenaiAuth = accountResult.requiresOpenaiAuth === true;
    if (requiresOpenaiAuth && !account) {
      const error = new CodexLinkError("auth", "Codex requires authentication for this account/runtime");
      this.lastFailure = error.code;
      this.verifiedIdentity = null;
      throw error;
    }
    const routing = accountResult.workspaceRouting && isObject(accountResult.workspaceRouting)
      ? accountResult.workspaceRouting
      : null;
    const normalizedAccount = account
      ? {
          type: typeof account.type === "string" ? account.type : "unknown",
          email: typeof account.email === "string" ? account.email : null,
          planType: typeof account.planType === "string" ? account.planType : null,
          workspaceName: typeof account.workspaceName === "string" ? account.workspaceName : null,
          usesCodexManagedCredentials:
            typeof account.usesCodexManagedCredentials === "boolean" ? account.usesCodexManagedCredentials : null,
        }
      : null;
    const normalizedRouting = routing
      ? {
          chatgptAccountId: typeof routing.chatgptAccountId === "string" ? routing.chatgptAccountId : null,
          backendOrigin: typeof routing.backendOrigin === "string" ? routing.backendOrigin : null,
        }
      : null;
    const stableAccountIdentity = account
      ? [
          typeof accountResult.userId === "string" && accountResult.userId.trim().length > 0
            ? `user:${accountResult.userId}`
            : null,
          normalizedRouting?.chatgptAccountId && normalizedRouting.chatgptAccountId.trim().length > 0
            ? `account:${normalizedRouting.chatgptAccountId}`
            : null,
          normalizedAccount?.email && normalizedAccount.email.trim().length > 0
            ? `email:${normalizedAccount.email}`
            : null,
        ].filter((value): value is string => value !== null)
      : [];
    if (account && stableAccountIdentity.length === 0) {
      const error = new CodexLinkError(
        "unsupported",
        "Codex account has no independently verifiable stable identity; refusing to treat the same account type as the same user",
      );
      this.lastFailure = error.code;
      this.verifiedIdentity = null;
      throw error;
    }
    const canonical = {
      schema: "sf-codex-identity/v1",
      codexHome: pathKey(init.codexHome),
      userAgent: init.userAgent,
      platformFamily: init.platformFamily,
      platformOs: init.platformOs,
      workspace: pathKey(this.workspace),
      account: normalizedAccount,
      userId: typeof accountResult.userId === "string" ? accountResult.userId : null,
      workspaceRouting: normalizedRouting,
      requiresOpenaiAuth,
      // An anonymous account type alone is never an identity; it was rejected above.
      stableAccountIdentity,
    };
    const fingerprint = sha256Hex(JSON.stringify(canonical));
    if (this.expectedFingerprint && this.expectedFingerprint !== fingerprint) {
      const error = new CodexLinkError(
        "mismatch",
        "Codex account/runtime identity changed for this binding; refusing to continue",
      );
      this.lastFailure = error.code;
      this.verifiedIdentity = null;
      throw error;
    }
    if (!this.expectedFingerprint) this.expectedFingerprint = fingerprint;
    this.accountPresent = account !== null;
    this.verifiedIdentity = {
      fingerprint,
      codexHome: init.codexHome,
      userAgent: init.userAgent,
      platformFamily: init.platformFamily,
      platformOs: init.platformOs,
      workspace: this.workspace,
      accountKind: normalizedAccount ? normalizedAccount.type : "none",
      accountPresent: account !== null,
      requiresOpenaiAuth,
    };
    this.lastFailure = null;
    return this.verifiedIdentity;
  }

  private async ensureIdentity(): Promise<CodexIdentity> {
    return this.verifyIdentity();
  }

  async list(query: string): Promise<{ targets: LinkTarget[]; complete: boolean }> {
    try {
      await this.ensureIdentity();
    } catch {
      return { targets: [], complete: false };
    }
    const needle = typeof query === "string" ? query.toLocaleLowerCase() : "";
    const targets: LinkTarget[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let complete = false;
    try {
      for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
        const params: Record<string, unknown> = { limit: 100, cwd: this.workspace };
        if (cursor) params.cursor = cursor;
        if (this.accountPresent) params.currentAccountOnly = true;
        const response = await this.rpc<ListResponse>("thread/list", params, this.cfg.timeouts.requestMs);
        if (!isObject(response) || !Array.isArray(response.data)) {
          throw new CodexLinkError("unknown", "thread/list returned a malformed response");
        }
        for (const thread of response.data) {
          if (!isObject(thread) || !isNonEmptyString(thread.id)) continue;
          if (thread.ephemeral === true) continue;
          if (thread.parentThreadId || thread.attachedToThreadId) continue;
          if (typeof thread.cwd !== "string" || !sameCodexPath(thread.cwd, this.scope.workspace)) continue;
          const title = threadTitle(thread);
          if (needle && !title.toLocaleLowerCase().includes(needle)) continue;
          if (seen.has(thread.id)) continue;
          seen.add(thread.id);
          targets.push({ ...this.scope, nativeId: thread.id, title });
        }
        const nextCursor = typeof response.nextCursor === "string" && response.nextCursor.length > 0
          ? response.nextCursor
          : null;
        if (!nextCursor) {
          complete = true;
          break;
        }
        if (nextCursor === cursor) break;
        cursor = nextCursor;
      }
    } catch {
      return { targets, complete: false };
    }
    return { targets, complete };
  }

  private async isArchived(nativeId: string): Promise<boolean> {
    if (this.archivedNotified.has(nativeId)) return true;
    const response = await this.rpc<ListResponse>(
      "thread/list",
      {
        limit: 1,
        cwd: this.workspace,
        includedThreadIds: [nativeId],
        archived: true,
      },
      this.cfg.timeouts.requestMs,
    );
    const data = Array.isArray(response?.data) ? response.data : [];
    return data.some(
      (thread) =>
        isObject(thread) &&
        thread.id === nativeId &&
        typeof thread.cwd === "string" &&
        sameCodexPath(thread.cwd, this.scope.workspace),
    );
  }

  async inspect(nativeId: string): Promise<LinkCheck> {
    if (!isNonEmptyString(nativeId)) return { status: "unknown" };
    try {
      await this.ensureIdentity();
    } catch (error) {
      return checkStatusFor(normalizeError(error).code);
    }
    if (this.deletedConfirmed.has(nativeId)) return { status: "deleted" };
    try {
      const response = await this.rpc<ThreadResponse>(
        "thread/read",
        { threadId: nativeId, includeTurns: false },
        this.cfg.timeouts.requestMs,
      );
      const thread = response?.thread;
      if (!isObject(thread) || thread.id !== nativeId || typeof thread.cwd !== "string") {
        return { status: "unknown" };
      }
      if (!sameCodexPath(thread.cwd, this.scope.workspace)) return { status: "mismatch" };
      if (await this.isArchived(nativeId)) return { status: "archived" };
      const statusType = thread.status?.type;
      if (statusType === "active") return { status: "busy" };
      if (statusType === "systemError") return { status: "unknown" };
      return {
        status: "ready",
        target: { ...this.scope, nativeId, title: threadTitle(thread) },
      };
    } catch (error) {
      const mapped = normalizeError(error);
      if (mapped.code === "not-found") {
        // After a process restart Codex returns the same "thread not loaded"
        // error for a deleted id as for an unknown id (no tombstone query).
        // Only an explicit live `thread/deleted` notification proves deletion.
        return { status: this.deletedConfirmed.has(nativeId) ? "deleted" : "unknown" };
      }
      return checkStatusFor(mapped.code);
    }
  }

  async create(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    if (
      !isObject(input) ||
      typeof input.title !== "string" ||
      !isNonEmptyString(input.requestId) ||
      (input.model !== undefined && !isNonEmptyString(input.model))
    ) {
      throw new CodexLinkError("invalid-input", "create requires title, requestId and optional model");
    }
    const key = input.requestId;
    const existing = this.createRecords.get(key);
    if (existing) {
      if (existing.state === "pending") return existing.promise;
      if (existing.state === "done") return { ...existing.target };
      throw existing.error;
    }
    const record: CreateRecord = { state: "pending", promise: Promise.resolve(null as never) };
    this.createRecords.set(key, record);
    const promise = this.doCreate(input, authorizeCreate).then(
      (target) => {
        this.createRecords.set(key, { state: "done", target });
        return target;
      },
      (error: unknown) => {
        if (isCreatePreSubmitRefusal(error)) {
          // Nothing reached thread/start: do not poison the requestId as uncertain.
          this.createRecords.delete(key);
          throw error;
        }
        const mapped = normalizeError(error);
        if (mapped.definite) {
          this.createRecords.delete(key);
        } else {
          const uncertain = new CodexLinkError(
            "uncertain",
            `create outcome is uncertain; refusing to create again: ${mapped.message}`,
            { definite: false },
          );
          this.createRecords.set(key, { state: "uncertain", error: uncertain });
          throw uncertain;
        }
        throw mapped;
      },
    );
    this.createRecords.set(key, { state: "pending", promise });
    return promise;
  }

  private async doCreate(
    input: { title: string; requestId: string; model?: string },
    authorizeCreate?: () => boolean,
  ): Promise<LinkTarget> {
    await this.ensureIdentity();
    if (this.cfg.lab && input.model !== undefined && input.model !== this.cfg.lab.model) {
      throw new CodexLinkError("invalid-input", "lab mode fixes the model to lab.model");
    }
    const params: Record<string, unknown> = {
      cwd: this.workspace,
      approvalPolicy: FORCED_APPROVAL_POLICY,
      sandbox: FORCED_THREAD_SANDBOX,
    };
    if (this.cfg.lab) {
      params.modelProvider = "lab";
      params.model = this.cfg.lab.model;
    } else if (input.model !== undefined) {
      params.model = input.model;
    }
    // Last local check after the asynchronous app-server identity handshake and immediately
    // before thread/start is written. The callback never enters the JSON-RPC params.
    if (!dispatchAuthorized(authorizeCreate)) throw createPreSubmitRefusal();
    const response = await this.rpc<ThreadResponse>("thread/start", params, this.cfg.timeouts.requestMs);
    const thread = response?.thread;
    if (!isObject(thread) || !isNonEmptyString(thread.id) || typeof thread.cwd !== "string") {
      throw new CodexLinkError("uncertain", "thread/start returned a malformed response", { definite: false });
    }
    if (!sameCodexPath(thread.cwd, this.scope.workspace) || !sameCodexPath(response.cwd ?? thread.cwd, this.scope.workspace)) {
      throw new CodexLinkError("mismatch", "thread/start workspace does not match the bound scope", { definite: false });
    }
    if (this.cfg.lab) {
      if (response.modelProvider !== "lab" || response.model !== this.cfg.lab.model) {
        throw new CodexLinkError("mismatch", "thread/start did not keep the fixed lab provider/model", {
          definite: false,
        });
      }
    }
    let title = threadTitle(thread);
    if (input.title.length > 0) {
      try {
        await this.rpc("thread/name/set", { threadId: thread.id, name: input.title }, this.cfg.timeouts.requestMs);
        title = input.title;
      } catch {
        // The native thread exists and remains usable; report its honest native title.
      }
    }
    return { ...this.scope, nativeId: thread.id, title };
  }

  async send(input: {
    target: LinkTarget;
    requestId: string;
    text: string;
    history: LinkTurn[];
    notes: string[];
    model?: string;
  }, authorizeDispatch?: () => boolean): Promise<LinkResult> {
    if (!isObject(input) || !sameScope(input.target, this.scope)) {
      return { status: "rejected", reason: "scope-mismatch" };
    }
    if (
      !isNonEmptyString(input.requestId) ||
      typeof input.text !== "string" ||
      input.text.length === 0 ||
      !Array.isArray(input.history) ||
      !Array.isArray(input.notes) ||
      input.notes.some((note) => typeof note !== "string") ||
      input.history.some(
        (turn) =>
          !isObject(turn) ||
          (turn.role !== "user" && turn.role !== "assistant") ||
          typeof turn.text !== "string" ||
          typeof turn.eventId !== "string",
      ) ||
      (input.model !== undefined && !isNonEmptyString(input.model))
    ) {
      return { status: "rejected", reason: "invalid-input" };
    }
    const nativeId = input.target.nativeId;
    const key = `${nativeId}\u0000${input.requestId}`;
    const existing = this.sendRecords.get(key);
    if (existing) {
      if (existing.state === "pending") return existing.promise;
      return { ...existing.result };
    }
    if (this.inFlight.has(nativeId)) return { status: "rejected", reason: "busy" };
    this.inFlight.set(nativeId, input.requestId);
    const record: CachedSendRecord = { state: "pending", promise: Promise.resolve({ status: "uncertain", reason: "pending" }) };
    this.sendRecords.set(key, record);
    const promise = this.doSend(input, authorizeDispatch).then(
      (outcome) => {
        this.inFlight.delete(nativeId);
        if (outcome.cache) {
          this.sendRecords.set(key, { state: "settled", result: outcome.result });
        } else {
          this.sendRecords.delete(key);
        }
        return outcome.result;
      },
      (error: unknown) => {
        this.inFlight.delete(nativeId);
        const mapped = normalizeError(error);
        const result: LinkResult = {
          status: "uncertain",
          reason: reasonForSendFailure(mapped.code, mapped.message),
        };
        this.sendRecords.set(key, { state: "settled", result });
        return result;
      },
    );
    this.sendRecords.set(key, { state: "pending", promise });
    return promise;
  }

  private buildAdditionalContext(history: LinkTurn[], notes: string[]): Record<string, { value: string; kind: "untrusted"; name: string }> | undefined {
    if (history.length === 0 && notes.length === 0) return undefined;
    const context: Record<string, { value: string; kind: "untrusted"; name: string }> = {};
    history.forEach((turn, index) => {
      const name = `sf_history_${index}`;
      context[name] = {
        value: `${turn.role === "user" ? "USER" : "ASSISTANT"}:\n${turn.text}`,
        kind: "untrusted",
        name,
      };
    });
    notes.forEach((note, index) => {
      const name = `sf_note_${index}`;
      context[name] = { value: note, kind: "untrusted", name };
    });
    return context;
  }

  private async doSend(input: {
    target: LinkTarget;
    requestId: string;
    text: string;
    history: LinkTurn[];
    notes: string[];
    model?: string;
  }, authorizeDispatch?: () => boolean): Promise<{ result: LinkResult; cache: boolean }> {
    const nativeId = input.target.nativeId;
    try {
      await this.ensureIdentity();
    } catch (error) {
      const mapped = normalizeError(error);
      return { result: { status: "rejected", reason: reasonForSendFailure(mapped.code, mapped.message) }, cache: false };
    }
    if (this.deletedConfirmed.has(nativeId)) {
      return { result: { status: "rejected", reason: "deleted" }, cache: false };
    }
    if (this.cfg.lab && input.model !== undefined && input.model !== this.cfg.lab.model) {
      return { result: { status: "rejected", reason: "invalid-input" }, cache: false };
    }
    // Cross-restart idempotency: never auto-resend a request that is already
    // present in native history under the same clientUserMessageId.
    try {
      const history = await this.rpc<ThreadResponse>(
        "thread/read",
        { threadId: nativeId, includeTurns: true },
        this.cfg.timeouts.requestMs,
      );
      const nativeThread = history?.thread;
      if (!isObject(nativeThread) || typeof nativeThread.cwd !== "string") {
        return { result: { status: "rejected", reason: "unknown" }, cache: false };
      }
      if (!sameCodexPath(nativeThread.cwd, this.scope.workspace)) {
        return { result: { status: "rejected", reason: "mismatch" }, cache: false };
      }
      const existingRequest = findNativeRequest(nativeThread, input.requestId);
      if (existingRequest) {
        if (existingRequest.text !== input.text) {
          return { result: { status: "rejected", reason: "requestId-reused" }, cache: true };
        }
        const existingTurn = existingRequest.turn;
        const existingTurnId = isNonEmptyString(existingTurn.id) ? existingTurn.id : "unknown-turn";
        if (existingTurn.status === "completed") {
          const finalMessage = pickFinalAgentMessage(existingTurn);
          const eventId = finalMessage && isNonEmptyString(finalMessage.id) ? finalMessage.id : existingTurnId;
          if (finalMessage && typeof finalMessage.text === "string") {
            return { result: { status: "completed", reply: finalMessage.text, eventId }, cache: true };
          }
          return { result: { status: "completed", eventId }, cache: true };
        }
        if (existingTurn.status === "failed") {
          const message =
            existingTurn.error && typeof existingTurn.error.message === "string"
              ? sanitizeReason(existingTurn.error.message)
              : "";
          return {
            result: {
              status: "rejected",
              reason: reasonForTurnFailure(message),
              eventId: existingTurnId,
            },
            cache: true,
          };
        }
        if (existingTurn.status === "interrupted") {
          return { result: { status: "rejected", reason: "turn-interrupted", eventId: existingTurnId }, cache: true };
        }
        return {
          result: {
            status: "accepted",
            eventId: existingTurnId,
            reason: existingTurn.status === "inProgress" ? "already-in-progress" : "already-accepted",
          },
          cache: true,
        };
      }
    } catch (error) {
      const mapped = normalizeError(error);
      if (mapped.code !== "not-found") {
        return { result: { status: "rejected", reason: reasonForSendFailure(mapped.code, mapped.message) }, cache: false };
      }
      // A list/read miss is not deletion; let resume decide the native state.
    }
    const resumeParams: Record<string, unknown> = {
      threadId: nativeId,
      cwd: this.workspace,
      excludeTurns: true,
      approvalPolicy: FORCED_APPROVAL_POLICY,
      sandbox: FORCED_THREAD_SANDBOX,
    };
    if (this.cfg.lab) {
      resumeParams.modelProvider = "lab";
      resumeParams.model = this.cfg.lab.model;
    } else if (input.model !== undefined) {
      resumeParams.model = input.model;
    }
    let resumed: ThreadResponse;
    try {
      resumed = await this.rpc<ThreadResponse>("thread/resume", resumeParams, this.cfg.timeouts.requestMs);
    } catch (error) {
      const mapped = normalizeError(error);
      return { result: { status: "rejected", reason: reasonForSendFailure(mapped.code, mapped.message) }, cache: false };
    }
    const resumedThread = resumed?.thread;
    if (!isObject(resumedThread) || resumedThread.id !== nativeId || typeof resumedThread.cwd !== "string") {
      return { result: { status: "rejected", reason: "unknown" }, cache: false };
    }
    if (
      !sameCodexPath(resumedThread.cwd, this.scope.workspace) ||
      typeof resumed.cwd !== "string" ||
      !sameCodexPath(resumed.cwd, this.scope.workspace)
    ) {
      return { result: { status: "rejected", reason: "mismatch" }, cache: false };
    }
    if (this.cfg.lab && (resumed.modelProvider !== "lab" || resumed.model !== this.cfg.lab.model)) {
      return { result: { status: "rejected", reason: "mismatch" }, cache: false };
    }
    const statusType = resumedThread.status?.type;
    if (statusType === "active") {
      return { result: { status: "rejected", reason: "busy" }, cache: false };
    }
    if (statusType === "systemError") {
      return { result: { status: "rejected", reason: "unknown" }, cache: false };
    }
    try {
      await this.ensureIdentity();
    } catch (error) {
      const mapped = normalizeError(error);
      return { result: { status: "rejected", reason: reasonForSendFailure(mapped.code, mapped.message) }, cache: false };
    }
    const turnParams: Record<string, unknown> = {
      threadId: nativeId,
      clientUserMessageId: input.requestId,
      input: [{ type: "text", text: input.text, text_elements: [] }],
      cwd: this.workspace,
      approvalPolicy: FORCED_APPROVAL_POLICY,
      sandboxPolicy: { ...FORCED_TURN_SANDBOX_POLICY },
    };
    const additionalContext = this.buildAdditionalContext(input.history, input.notes);
    if (additionalContext) turnParams.additionalContext = additionalContext;
    if (this.cfg.lab) {
      turnParams.model = input.model ?? this.cfg.lab.model;
    } else if (input.model !== undefined) {
      turnParams.model = input.model;
    }
    // Last synchronous authorization point: after identity reads, native history checks and
    // thread/resume, immediately before turn/start carries the text and additional context.
    // A locally refused turn was never submitted, so it is not cached and may be retried.
    if (!dispatchAuthorized(authorizeDispatch)) {
      return { result: { status: "rejected", reason: "AUTHORIZATION_UNVERIFIED" }, cache: false };
    }
    let turnStart: { turn?: RawTurn };
    try {
      turnStart = await this.rpc<{ turn?: RawTurn }>("turn/start", turnParams, this.cfg.timeouts.requestMs);
    } catch (error) {
      const mapped = normalizeError(error);
      const reason = reasonForSendFailure(mapped.code, mapped.message);
      if (mapped.code === "timeout" || mapped.code === "uncertain" || !mapped.definite) {
        return {
          result: {
            status: "uncertain",
            reason: mapped.code === "timeout" ? "send-timeout" : reason,
          },
          cache: true,
        };
      }
      return { result: { status: "rejected", reason }, cache: false };
    }
    const startedTurn = turnStart?.turn;
    if (!isObject(startedTurn) || !isNonEmptyString(startedTurn.id)) {
      return { result: { status: "uncertain", reason: "malformed-turn-start" }, cache: true };
    }
    const turnId = startedTurn.id;
    const key = turnKey(nativeId, turnId);
    let completedTurn: RawTurn | null = null;
    if (startedTurn.status === "completed" || startedTurn.status === "failed" || startedTurn.status === "interrupted") {
      completedTurn = startedTurn;
    } else {
      const buffered = this.completionBuffer.get(key);
      if (buffered) {
        this.completionBuffer.delete(key);
        completedTurn = buffered;
      } else {
        try {
          completedTurn = await this.waitForCompletion(key, this.cfg.timeouts.completionMs);
        } catch (error) {
          const mapped = normalizeError(error);
          if (mapped.code === "timeout") {
            return { result: { status: "accepted", eventId: turnId, reason: "completion-timeout" }, cache: true };
          }
          return { result: { status: "accepted", eventId: turnId, reason: "connection-lost" }, cache: true };
        }
      }
    }
    try {
      await this.ensureIdentity();
    } catch (error) {
      const mapped = normalizeError(error);
      return {
        result: { status: "uncertain", reason: `identity-${sendReasonFor(mapped.code)}`, eventId: turnId },
        cache: true,
      };
    }
    if (completedTurn.status === "failed") {
      const message = completedTurn.error && typeof completedTurn.error.message === "string"
        ? sanitizeReason(completedTurn.error.message)
        : "";
      return {
        result: {
          status: "rejected",
          reason: reasonForTurnFailure(message),
          eventId: turnId,
        },
        cache: true,
      };
    }
    if (completedTurn.status === "interrupted") {
      return { result: { status: "rejected", reason: "turn-interrupted", eventId: turnId }, cache: true };
    }
    if (completedTurn.status !== "completed") {
      return { result: { status: "accepted", eventId: turnId, reason: "turn-not-completed" }, cache: true };
    }
    let finalMessage = pickFinalAgentMessage(completedTurn);
    if (!finalMessage) {
      try {
        const read = await this.rpc<ThreadResponse>(
          "thread/read",
          { threadId: nativeId, includeTurns: true },
          this.cfg.timeouts.requestMs,
        );
        const turn = read?.thread?.turns?.find((candidate) => candidate.id === turnId);
        if (turn) {
          completedTurn = turn;
          finalMessage = pickFinalAgentMessage(turn);
        }
      } catch {
        // Keep the completion object from the notification.
      }
    }
    const eventId = finalMessage && isNonEmptyString(finalMessage.id) ? finalMessage.id : turnId;
    if (finalMessage && typeof finalMessage.text === "string") {
      return {
        result: {
          status: "completed",
          reply: finalMessage.text,
          eventId,
        },
        cache: true,
      };
    }
    return { result: { status: "completed", eventId }, cache: true };
  }

  async observe(nativeId: string): Promise<LinkTurn[]> {
    if (!isNonEmptyString(nativeId)) throw new CodexLinkError("invalid-input", "nativeId is required");
    await this.ensureIdentity();
    if (this.deletedConfirmed.has(nativeId)) throw new CodexLinkError("deleted", "thread deletion was confirmed by native notification");
    let thread: RawThread | undefined;
    try {
      const response = await this.rpc<ThreadResponse>(
        "thread/read",
        { threadId: nativeId, includeTurns: true },
        this.cfg.timeouts.requestMs,
      );
      thread = response?.thread;
    } catch (error) {
      const mapped = normalizeError(error);
      if (mapped.code !== "not-found") throw mapped;
    }
    if (!thread) {
      // An existing persisted thread may need an explicit native load.
      let resumed: ThreadResponse;
      try {
        resumed = await this.rpc<ThreadResponse>(
          "thread/resume",
          {
            threadId: nativeId,
            cwd: this.workspace,
            approvalPolicy: FORCED_APPROVAL_POLICY,
            sandbox: FORCED_THREAD_SANDBOX,
            ...(this.cfg.lab
              ? {
                  modelProvider: "lab",
                  model: this.cfg.lab.model,
                }
              : {}),
          },
          this.cfg.timeouts.requestMs,
        );
      } catch (error) {
        const mapped = normalizeError(error);
        if (mapped.code === "not-found") throw new CodexLinkError("not-found", "thread not found or not loaded", { definite: false });
        throw mapped;
      }
      thread = resumed?.thread;
    }
    if (!isObject(thread) || thread.id !== nativeId || typeof thread.cwd !== "string") {
      throw new CodexLinkError("unknown", "thread/read returned a malformed or mismatched thread");
    }
    if (!sameCodexPath(thread.cwd, this.scope.workspace)) {
      throw new CodexLinkError("mismatch", "thread workspace does not match the bound scope");
    }
    return extractMessages(thread);
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.lastFailure = "offline";
    this.verifiedIdentity = null;
    this.closing = this.closeInner();
    return this.closing;
  }

  private async closeInner(): Promise<void> {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new CodexLinkError("offline", "driver closed", { definite: false }));
    }
    this.pending.clear();
    for (const [key, waiters] of this.completionWaiters) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new CodexLinkError("offline", "driver closed", { definite: false }));
      }
      this.completionWaiters.delete(key);
    }
    const child = this.child;
    this.child = null;
    this.initInfo = null;
    if (child) await this.shutdownChild(child);
  }

  private async shutdownChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    if (child.exitCode !== null) return;
    const exited = new Promise<void>((resolvePromise) => {
      if (child.exitCode !== null) resolvePromise();
      else child.once("exit", () => resolvePromise());
    });
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    const timedOut = await new Promise<boolean>((resolvePromise) => {
      const timer = setTimeout(() => resolvePromise(true), this.cfg.timeouts.closeMs);
      void exited.then(() => {
        clearTimeout(timer);
        resolvePromise(false);
      });
    });
    if (!timedOut && child.exitCode !== null) return;
    if (child.exitCode !== null) return;
    if (process.platform === "win32" && typeof child.pid === "number") {
      await new Promise<void>((resolvePromise) => {
        try {
          const systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
          const killer = spawn(join(systemRoot, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
            env: osEnv(process.env),
          });
          killer.once("exit", () => resolvePromise());
          killer.once("error", () => resolvePromise());
        } catch {
          resolvePromise();
        }
      });
    } else {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    await Promise.race([
      exited,
      new Promise<void>((resolvePromise) => {
        const timer = setTimeout(resolvePromise, 1_000);
        if (typeof timer.unref === "function") timer.unref();
      }),
    ]);
  }
}

/** Product entry point. Uses only trusted discovery and the host's own CODEX_HOME. */
export function createCodexLinkDriver(options: CodexLinkDriverOptions): CodexLinkDriver {
  return new CodexLinkDriverImpl(buildProductConfig(options));
}

/** Test-only isolated entry point; never call from production code or a UI/HTTP request. */
export function createCodexIsolatedLinkDriver(options: CodexIsolatedLabOptions): CodexLinkDriver {
  return new CodexLinkDriverImpl(buildLabConfig(options));
}
