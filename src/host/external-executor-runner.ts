/**
 * Layer 4 Host External Executor Runner (`src/host/external-executor-runner.ts`).
 *
 * Security Invariants:
 *  - Uses `execFile` ONLY (NEVER `shell: true`, NEVER string-interpolated shell commands).
 *  - Sanitizes child environment via `buildSanitizedEnv()`: strips `ELECTRON_RUN_AS_NODE`,
 *    all `DSH_*`, and any `/(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i` secrets.
 *  - Windows `.cmd` / `.bat` compatibility: safely invokes via `COMSPEC` (`/d /s /c`) after
 *    strict zero-metacharacter validation (eliminating Node 24 `execFile` `EINVAL`).
 *  - Validates `extraArgs` (<= 32 items, <= 2048 chars each, zero null bytes) and enforces
 *    `cwdPolicy === "readonly"` by rejecting mutating flags and passing read-only markers.
 *  - Kills the entire child process tree on timeout (`taskkill /PID <pid> /T /F` on Windows).
 *  - Enforces 6-layer policy (`engine.evaluatePolicy`) + Layer 5/6 Outbound Human Gate +
 *    verified human owner checks + full 4-slot attribution (`recordedBy: "host:executor-runner"`).
 */
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, posix as posixPath, relative, resolve, win32 as win32Path } from "node:path";
import {
  validateExecutorCommand,
  type AttributionEnvelope,
  type ExecutorProbeStatus,
  type ExecutorView,
} from "../domain/executors-policy.ts";
import type { EngineForPanel } from "../domain/engine.ts";
import { canonicalJson } from "../domain/events-hashchain.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { nextId, nowIso } from "../domain/ids.ts";
import { OUTBOUND_APPROVAL_TTL_MS } from "../storage/m5-executors-policy-store.ts";

const MAX_EXTRA_ARGS = 32;
const MAX_ARG_LENGTH = 2048;
const SENSITIVE_ENV_KEY_RE = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;
const WIN_BATCH_EXT_RE = /\.(cmd|bat)$/i;
const WIN_EXEC_EXT_RE = /\.(exe|com)$/i;
const WIN_DIRECT_EXEC_EXTENSIONS = new Set([".com", ".exe", ".bat", ".cmd"]);
const WIN_DEFAULT_PATHEXT = [".COM", ".EXE", ".BAT", ".CMD"];
const WIN_CMD_META_RE = /[&|<>^%;`$\r\n\0]/;
const READONLY_FORBIDDEN_ARG_RE =
  /^(?:--write|-w|--fix|--in-place|-i|--delete|--remove|--force|--edit|--apply|--full-auto|--yolo|-y|--allow-write|--dangerously-bypass-approvals-and-sandbox|--dangerously-skip-permissions|--sandbox=(?:danger-full-access|workspace-write|full-access|unrestricted)|-s=(?:danger-full-access|workspace-write|full-access|unrestricted)|--approval-mode=(?:full-auto|yolo|auto-edit|never)|--ask-for-approval=(?:never|on-failure)|-a=(?:never)|--permission-mode=(?:bypasspermissions|acceptedits|dontask|yolo))$/i;

const READONLY_FORBIDDEN_SANDBOX_VALUES = new Set([
  "workspace-write",
  "danger-full-access",
  "full-access",
  "unrestricted",
]);
const READONLY_FORBIDDEN_APPROVAL_VALUES = new Set([
  "yolo",
  "full-auto",
  "auto-edit",
  "never",
]);
const READONLY_FORBIDDEN_PERMISSION_VALUES = new Set([
  "bypasspermissions",
  "acceptedits",
  "dontask",
  "yolo",
]);

export interface ExecutorProbeResult {
  readonly executorId: string;
  readonly status: ExecutorProbeStatus;
  readonly detail: string;
  readonly resolvedPath: string | null;
}

export interface ExecutorCaptureRecord {
  readonly executorId: string;
  readonly kind: ExecutorView["kind"];
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string | null;
  readonly actorId: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly traceId: string;
}

export interface ExternalExecutorRunnerOptions {
  readonly allowedProjectRoots?: () => readonly string[];
  readonly onExecutionComplete?: (record: ExecutorCaptureRecord) => void;
}

export interface ExecutorDispatchRequest {
  readonly executorId: string;
  readonly actorKind: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly actorId: string;
  readonly cwd?: string;
  readonly extraArgs?: readonly string[];
  readonly dryRun?: boolean;
  readonly humanApprovalId?: string;
  readonly humanConfirmed?: boolean;
  /** Explicit host-verified owner flag from transport peer (false blocks human privilege). */
  readonly verifiedHumanOwner?: boolean;
  readonly summary?: string;
  readonly timeoutMs?: number;
  readonly attribution?: Partial<AttributionEnvelope>;
}

export interface ExecutorDispatchResult {
  readonly ok: boolean;
  readonly code: string;
  readonly message: string;
  readonly approvalId?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly dryRun?: boolean;
}

/** P0-07 / O1: the exact action an outbound executor approval is bound to. */
export interface ExecutorDispatchActionDigestInput {
  readonly executorId: string;
  readonly kind: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly extraArgs: readonly string[];
  readonly cwd: string | null;
  readonly timeoutMs: number | null;
}

/**
 * Canonical digest over everything that is actually executed: executor identity + kind + command
 * + the complete argv (fixed args + extraArgs) + cwd + timeout. Changing any one of them makes
 * a previously granted approval fail the digest check.
 */
export function computeExecutorDispatchActionDigest(input: ExecutorDispatchActionDigestInput): string {
  return sha256Hex(canonicalJson({
    executorId: String(input.executorId ?? ""),
    kind: String(input.kind ?? ""),
    command: String(input.command ?? ""),
    args: [...(input.args ?? [])].map(String),
    extraArgs: [...(input.extraArgs ?? [])].map(String),
    cwd: input.cwd ?? null,
    timeoutMs: input.timeoutMs ?? null,
  }));
}

type OutboundApprovalRequestFn = (params: {
  readonly executorId: string;
  readonly summary: string;
  readonly requestedBy: string;
  readonly boundActionDigest?: string | null;
  readonly expiresAt?: string | null;
}) => ReturnType<EngineForPanel["requestOutboundApproval"]>;

/**
 * Builds an isolated child process environment:
 *  - Strips `ELECTRON_RUN_AS_NODE` (prevents Electron child apps from degenerating into plain Node).
 *  - Strips all `DSH_*` internal variables.
 *  - Strips any key matching `/(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i`.
 *  - Preserves essential OS variables (`PATH`, `PATHEXT`, `SYSTEMROOT`, `COMSPEC`, `TEMP`, `TMP`,
 *    `USERPROFILE`, `HOME`, `APPDATA`, `LOCALAPPDATA`, etc.).
 */
export function buildSanitizedEnv(
  sourceEnv: Readonly<Record<string, string | undefined>> = process.env,
  extraEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (typeof value !== "string") continue;
    const upper = key.toUpperCase();
    if (upper === "ELECTRON_RUN_AS_NODE") continue;
    if (upper.startsWith("DSH_")) continue;
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue;
    clean[key] = value;
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      clean[key] = value;
    }
  }
  return clean;
}

function validateExtraArgs(
  extraArgs: readonly string[] | undefined,
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
  if (!extraArgs || extraArgs.length === 0) return { ok: true };
  if (extraArgs.length > MAX_EXTRA_ARGS) {
    return {
      ok: false,
      code: "INVALID_EXTRA_ARGS",
      message: `附加参数数量 ${extraArgs.length} 超过上限（最多 ${MAX_EXTRA_ARGS} 项）`,
    };
  }
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]!;
    if (typeof arg !== "string") {
      return { ok: false, code: "INVALID_EXTRA_ARGS", message: `附加参数第 ${i + 1} 项不是字符串` };
    }
    if (arg.length > MAX_ARG_LENGTH) {
      return {
        ok: false,
        code: "INVALID_EXTRA_ARGS",
        message: `附加参数第 ${i + 1} 项长度超过上限（最多 ${MAX_ARG_LENGTH} 字符）`,
      };
    }
    if (arg.includes("\0")) {
      return {
        ok: false,
        code: "INVALID_EXTRA_ARGS",
        message: `附加参数第 ${i + 1} 项包含非法空字节`,
      };
    }
  }
  return { ok: true };
}

/**
 * Validates both preset `exec.args` and `req.extraArgs` (individually & concatenated)
 * against single-flag AND two-argument mutating forms when `cwdPolicy === "readonly"`.
 */
function validateReadonlyArgs(
  presetArgs: readonly string[],
  extraArgs: readonly string[] | undefined,
): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly message: string } {
  const combined = [...presetArgs, ...(extraArgs ?? [])];
  for (let i = 0; i < combined.length; i += 1) {
    const raw = combined[i]!;
    if (typeof raw !== "string" || raw.includes("\0")) {
      return {
        ok: false,
        code: "INVALID_EXTRA_ARGS",
        message: `参数第 ${i + 1} 项包含非法字符`,
      };
    }
    const trimmed = raw.trim();
    if (READONLY_FORBIDDEN_ARG_RE.test(trimmed)) {
      return {
        ok: false,
        code: "READONLY_POLICY_VIOLATION",
        message: `只读策略（cwd_policy=readonly）禁止传递写操作参数：${raw}`,
      };
    }
    const lower = trimmed.toLowerCase();
    const nextRaw = i + 1 < combined.length ? combined[i + 1]! : "";
    const nextLower = typeof nextRaw === "string" ? nextRaw.trim().toLowerCase() : "";
    if ((lower === "--sandbox" || lower === "-s") && READONLY_FORBIDDEN_SANDBOX_VALUES.has(nextLower)) {
      return {
        ok: false,
        code: "READONLY_POLICY_VIOLATION",
        message: `只读策略（cwd_policy=readonly）禁止传递写操作参数：${raw} ${nextRaw}`,
      };
    }
    if (
      (lower === "--approval-mode" || lower === "--ask-for-approval" || lower === "-a")
      && READONLY_FORBIDDEN_APPROVAL_VALUES.has(nextLower)
    ) {
      return {
        ok: false,
        code: "READONLY_POLICY_VIOLATION",
        message: `只读策略（cwd_policy=readonly）禁止传递自动审批参数：${raw} ${nextRaw}`,
      };
    }
    if (lower === "--permission-mode" && READONLY_FORBIDDEN_PERMISSION_VALUES.has(nextLower)) {
      return {
        ok: false,
        code: "READONLY_POLICY_VIOLATION",
        message: `只读策略（cwd_policy=readonly）禁止传递写入模式参数：${raw} ${nextRaw}`,
      };
    }
  }
  return { ok: true };
}

function canonicalRealOrResolvedPath(input: string): string {
  const abs = resolve(input);
  let target = abs;
  try {
    if (existsSync(abs)) {
      target = realpathSync(abs);
    }
  } catch {
    target = abs;
  }
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isPathWithinDirectory(rootDir: string, candidateDir: string): boolean {
  const normRoot = canonicalRealOrResolvedPath(rootDir);
  const normCand = canonicalRealOrResolvedPath(candidateDir);
  const rel = relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function killProcessTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      const killer = execFile(
        "taskkill.exe",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true, timeout: 3_000, env: buildSanitizedEnv() },
        () => {
          /* best-effort non-blocking cleanup */
        },
      );
      killer.unref?.();
    } catch {
      /* ignore */
    }
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    /* ignore */
  }
}

interface ExecOutput {
  readonly stdout: string;
  readonly stderr: string;
}

class ControlledExecError extends Error {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(message: string, stdout: string, stderr: string, exitCode: number | null) {
    super(message);
    this.name = "ControlledExecError";
    this.stdout = stdout;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

function runControlledExecFile(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd?: string;
    readonly timeoutMs: number;
    readonly maxBuffer: number;
    readonly env: Record<string, string>;
  },
): Promise<ExecOutput> {
  const isWinBatch = process.platform === "win32" && WIN_BATCH_EXT_RE.test(command);
  let file = command;
  let finalArgs: string[] = [...args];

  if (isWinBatch) {
    if (WIN_CMD_META_RE.test(command)) {
      return Promise.reject(new Error("批处理命令路径包含非法 Shell 元字符，已拒绝"));
    }
    for (const arg of args) {
      if (WIN_CMD_META_RE.test(arg)) {
        return Promise.reject(new Error(`Windows .cmd/.bat 参数包含非法元字符，已拒绝: ${arg.slice(0, 48)}`));
      }
    }
    file = process.env.COMSPEC || "cmd.exe";
    finalArgs = ["/d", "/s", "/c", command, ...args];
  }

  return new Promise<ExecOutput>((resolve, reject) => {
    let settled = false;
    let timedOut = false;

    const child = execFile(
      file,
      finalArgs,
      {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        maxBuffer: options.maxBuffer,
      },
      (err, stdout, stderr) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (settled) return;
        settled = true;
        if (timedOut) {
          reject(
            new ControlledExecError(
              `执行器超时（${options.timeoutMs}ms），已强制回收进程树`,
              String(stdout ?? ""),
              String(stderr ?? ""),
              null,
            ),
          );
          return;
        }
        if (err) {
          const rawCode = (err as { code?: unknown }).code;
          const exitCode = typeof rawCode === "number" && Number.isInteger(rawCode) ? rawCode : null;
          reject(
            new ControlledExecError(
              err instanceof Error ? err.message : String(err),
              String(stdout ?? ""),
              String(stderr ?? ""),
              exitCode,
            ),
          );
          return;
        }
        resolve({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );

    // Close child stdin immediately via pipe EOF: CLIs like `codex exec` block waiting for piped stdin EOF
    // even when a prompt argument is supplied ("Reading additional input from stdin. Close stdin to start
    // the turn."). Note: stdio:'ignore' alone does NOT emit 'end' reliably on Windows, child.stdin.end() does.
    try {
      child.stdin?.end();
    } catch {
      // Child may have already exited.
    }

    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, Math.max(100, options.timeoutMs));
    (timer as { unref?: () => void }).unref?.();
  });
}

export interface ExecutableResolution {
  readonly found: boolean;
  readonly path: string | null;
  readonly detail: string;
}

export interface ResolveExecutableOptions {
  /** Defaults to `process.platform`; injectable so Windows/POSIX rules can be unit-tested on any host. */
  readonly platform?: NodeJS.Platform;
  /** Defaults to `process.env`; keys are read case-insensitively (notably `Path` vs `PATH` on Windows). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Test seam; production uses stat + POSIX X_OK. */
  readonly isExecutableFile?: (candidate: string, platform: NodeJS.Platform) => boolean;
}

function readEnvCaseInsensitive(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  const wanted = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === wanted && typeof value === "string") return value;
  }
  return undefined;
}

function defaultIsExecutableFile(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    if (platform !== "win32") accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExecutableExtensions(env: Readonly<Record<string, string | undefined>>): string[] {
  const raw = readEnvCaseInsensitive(env, "PATHEXT") ?? WIN_DEFAULT_PATHEXT.join(";");
  const found: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (!trimmed || !WIN_DIRECT_EXEC_EXTENSIONS.has(trimmed.toLowerCase())) continue;
    if (!found.some((ext) => ext.toLowerCase() === trimmed.toLowerCase())) found.push(trimmed);
  }
  return found.length > 0 ? found : [...WIN_DEFAULT_PATHEXT];
}

/**
 * Pure in-process PATH (+ PATHEXT on Windows) resolver. Never spawns `where.exe` / `which`,
 * which can exceed a 3s timeout under Electron Node load.
 *
 * Safety invariants:
 *  - Only regular executable files (and POSIX X_OK) are accepted.
 *  - PATH entries must be absolute; empty/relative entries are ignored (no CWD hijack).
 *  - A path-bearing command is only resolved directly, never searched through PATH.
 *  - On Windows only the direct-executable extensions .EXE/.COM/.BAT/.CMD are honored, so
 *    untrusted PATHEXT entries cannot point outside a PATH directory.
 */
export function resolveExecutableInPath(
  rawCmd: string,
  options: ResolveExecutableOptions = {},
): ExecutableResolution {
  const cmd = rawCmd.trim();
  if (!cmd || cmd.includes("\0") || cmd.includes("\n") || cmd.includes("\r")) {
    return { found: false, path: null, detail: `无效的可执行命令名：${rawCmd}` };
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isExecutableFile = options.isExecutableFile ?? defaultIsExecutableFile;

  // Support direct existing executable paths directly (absolute or explicit relative path).
  if (isExecutableFile(cmd, platform)) {
    return { found: true, path: cmd, detail: `已找到可执行文件：${cmd}` };
  }

  const pathApi = platform === "win32" ? win32Path : posixPath;
  const hasPathSeparator = /[\\/]/.test(cmd) || /^[A-Za-z]:/.test(cmd);
  if (hasPathSeparator) {
    return { found: false, path: null, detail: `未找到可执行文件：${cmd}` };
  }

  const rawPath = readEnvCaseInsensitive(env, "PATH") ?? "";
  const pathEntries = rawPath.split(platform === "win32" ? ";" : ":");
  const dirs: string[] = [];
  for (const rawEntry of pathEntries) {
    const entry = platform === "win32"
      ? rawEntry.trim().replace(/^"(.*)"$/, "$1")
      : rawEntry;
    if (!entry || !pathApi.isAbsolute(entry)) continue;
    const key = platform === "win32" ? entry.toLowerCase() : entry;
    if (!dirs.some((existing) => (platform === "win32" ? existing.toLowerCase() : existing) === key)) {
      dirs.push(entry);
    }
  }

  const fileNames: string[] = [];
  if (platform === "win32") {
    const exts = windowsExecutableExtensions(env);
    const currentExt = pathApi.extname(cmd).toLowerCase();
    const exactOnly =
      currentExt.length > 0
      && (WIN_DIRECT_EXEC_EXTENSIONS.has(currentExt) || exts.some((ext) => ext.toLowerCase() === currentExt));
    for (const ext of exactOnly ? [""] : exts) fileNames.push(cmd + ext);
  } else {
    fileNames.push(cmd);
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const fileName of fileNames) {
      const candidate = pathApi.join(dir, fileName);
      const key = platform === "win32" ? candidate.toLowerCase() : candidate;
      if (seen.has(key)) continue;
      seen.add(key);
      if (isExecutableFile(candidate, platform)) candidates.push(candidate);
    }
  }
  if (candidates.length === 0) {
    return { found: false, path: null, detail: `PATH 中未找到命令 ${cmd}` };
  }
  // Match the previous where.exe preference: native .exe/.com before .cmd/.bat shims.
  const preferred = platform === "win32"
    ? (candidates.find((c) => WIN_EXEC_EXT_RE.test(c))
        ?? candidates.find((c) => WIN_BATCH_EXT_RE.test(c))
        ?? candidates[0]!)
    : candidates[0]!;
  return { found: true, path: preferred, detail: `已找到可执行文件：${preferred}` };
}

export class ExternalExecutorRunner {
  private readonly engine: EngineForPanel;
  private readonly allowedProjectRoots?: () => readonly string[];
  private readonly onExecutionComplete?: (record: ExecutorCaptureRecord) => void;

  constructor(engine: EngineForPanel, options?: ExternalExecutorRunnerOptions) {
    this.engine = engine;
    this.allowedProjectRoots = options?.allowedProjectRoots;
    this.onExecutionComplete = options?.onExecutionComplete;
  }

  private dispatchActionDigestFor(exec: ExecutorView, req: ExecutorDispatchRequest): string {
    const timeoutMs = typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
      ? Math.min(req.timeoutMs, 120_000)
      : null;
    return computeExecutorDispatchActionDigest({
      executorId: exec.executorId,
      kind: exec.kind,
      command: exec.command,
      args: exec.args,
      extraArgs: req.extraArgs ?? [],
      cwd: typeof req.cwd === "string" ? req.cwd.trim() : null,
      timeoutMs,
    });
  }

  /**
   * Resolve the P0-07 single-use outbound-approval consumer: a dedicated engine method (wiring)
   * or the M5 policy store reachable from `engine.storage` (same source ChannelNotifier uses).
   */
  private consumeOutboundApproval(input: {
    readonly approvalId: string;
    readonly actionDigest: string;
    readonly consumerRef: string;
    readonly executorId?: string;
  }): void {
    const engine = this.engine as unknown as Record<string, unknown>;
    if (typeof engine.consumeOutboundApprovalTx === "function") {
      (engine.consumeOutboundApprovalTx as (i: unknown) => unknown).call(this.engine, input);
      return;
    }
    const storage = engine.storage as Record<string, unknown> | undefined;
    const m5 = storage?.m5 as Record<string, unknown> | undefined;
    if (m5 && typeof m5.consumeOutboundApprovalTx === "function") {
      (m5.consumeOutboundApprovalTx as (i: unknown) => unknown).call(m5, input);
      return;
    }
    throw new Error("OUTBOUND_APPROVAL_CONSUMER_UNAVAILABLE");
  }

  private collectRegisteredProjectRoots(): readonly string[] {
    if (this.allowedProjectRoots) {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const raw of this.allowedProjectRoots()) {
        const trimmed = typeof raw === "string" ? raw.trim() : "";
        if (!trimmed) continue;
        const key = canonicalRealOrResolvedPath(trimmed);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
      }
      return out;
    }
    const seen = new Set<string>();
    const out: string[] = [];
    const addRoot = (raw: string | null | undefined): void => {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed) return;
      const key = canonicalRealOrResolvedPath(trimmed);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(trimmed);
    };
    try {
      const projsRes = this.engine.listProjects();
      if (projsRes.ok) {
        for (const p of projsRes.data) {
          addRoot(p.rootPath);
          const detail = this.engine.getProjectDetail(p.key);
          if (detail.ok) {
            for (const r of detail.data.roots ?? []) {
              addRoot(r.path);
            }
          }
        }
      }
    } catch {
      // Fallback to empty if engine cannot enumerate projects
    }
    return out;
  }

  async probe(executorId: string): Promise<ExecutorProbeResult> {
    return this.inspectExecutor(executorId, true);
  }

  /** K9 discovery must not change the executor ledger or return command lines/paths. */
  async probeReadOnly(executorId: string): Promise<Pick<ExecutorProbeResult, 'executorId' | 'status'>> {
    const { status } = await this.inspectExecutor(executorId, false);
    return { executorId, status };
  }

  private async inspectExecutor(executorId: string, persist: boolean): Promise<ExecutorProbeResult> {
    const res = this.engine.getExecutor(executorId);
    if (!res.ok) {
      return { executorId, status: "unavailable", detail: res.message, resolvedPath: null };
    }
    const exec: ExecutorView = res.data;
    if (!persist && (!exec.enabled || exec.kind === 'channel_webhook' || exec.capabilityTier !== 'local')) {
      return { executorId, status: 'unknown', detail: '', resolvedPath: null };
    }
    const valid = validateExecutorCommand(exec.kind, exec.command);
    if (!valid.ok) {
      if (persist) this.engine.recordExecutorProbe(executorId, "unavailable", valid.reason ?? "invalid_command");
      return { executorId, status: "unavailable", detail: valid.reason ?? "invalid_command", resolvedPath: null };
    }

    if (exec.kind === "channel_webhook") {
      if (!exec.enabled || !exec.command.trim()) {
        const detail = "外发通道处于预留关闭状态（Layer 5/6 人门保护已就绪）";
        this.engine.recordExecutorProbe(executorId, "unavailable", detail);
        return { executorId, status: "unavailable", detail, resolvedPath: null };
      }
      const detail = "HTTPS 外发目标格式有效，受 Layer 5/6 人类审批门禁保护";
      this.engine.recordExecutorProbe(executorId, "ready", detail);
      return { executorId, status: "ready", detail, resolvedPath: exec.command };
    }

    // CLI executor probe
    const located = resolveExecutableInPath(exec.command);
    if (!located.found) {
      if (persist) this.engine.recordExecutorProbe(executorId, "unavailable", located.detail);
      return { executorId, status: "unavailable", detail: located.detail, resolvedPath: null };
    }

    // Attempt safe non-mutating `--version` probe (short timeout, sanitized env, Windows .cmd compatible)
    let versionText = "";
    try {
      const { stdout, stderr } = await runControlledExecFile(located.path ?? exec.command, ["--version"], {
        timeoutMs: 3_000,
        maxBuffer: 32 * 1024,
        env: buildSanitizedEnv(),
      });
      versionText = (stdout || stderr).trim().split(/\r?\n/)[0]?.slice(0, 120) ?? "";
    } catch {
      // Binary exists even if `--version` returns non-zero
    }
    const detail = versionText ? `${located.detail} (${versionText})` : located.detail;
    if (persist) this.engine.recordExecutorProbe(executorId, "ready", detail);
    return { executorId, status: "ready", detail, resolvedPath: located.path };
  }

  async dispatch(req: ExecutorDispatchRequest): Promise<ExecutorDispatchResult> {
    if (req.actorKind === "human" && req.verifiedHumanOwner === false) {
      return {
        ok: false,
        code: "OWNER_REQUIRED",
        message: "仅经过验证的宿主所有者（owner）可执行该人类权限调度",
      };
    }

    const execRes = this.engine.getExecutor(req.executorId);
    if (!execRes.ok) return { ok: false, code: execRes.code, message: execRes.message };
    const exec = execRes.data;

    if (!exec.enabled) {
      return { ok: false, code: "EXECUTOR_DISABLED", message: `执行器「${exec.name}」当前未启用` };
    }

    const validCmd = validateExecutorCommand(exec.kind, exec.command);
    if (!validCmd.ok) {
      return { ok: false, code: "INVALID_COMMAND", message: validCmd.reason ?? "非法命令" };
    }

    const argsCheck = validateExtraArgs(req.extraArgs);
    if (!argsCheck.ok) {
      return { ok: false, code: argsCheck.code, message: argsCheck.message };
    }
    if (exec.cwdPolicy === "readonly") {
      const roCheck = validateReadonlyArgs(exec.args, req.extraArgs);
      if (!roCheck.ok) {
        return { ok: false, code: roCheck.code, message: roCheck.message };
      }
    }

    const isOutbound = exec.kind === "channel_webhook" || exec.capabilityTier === "remote";
    const capability = isOutbound ? "executor.outbound" : "executor.dispatch";

    // P0-07 R2/O1: only a real Layer 5/6 approval record can verify an outbound dispatch.
    // The old humanConfirmed:true boolean bypass is removed: no approval id -> human gate.
    let humanApprovalVerified = false;
    if (isOutbound) {
      if (req.humanApprovalId && this.engine.verifyOutboundApproval(req.humanApprovalId, exec.executorId)) {
        humanApprovalVerified = true;
      }
    }

    const attribution: Partial<AttributionEnvelope> = {
      actorKind: req.actorKind,
      actorId: req.actorId,
      onBehalfOf: req.attribution?.onBehalfOf ?? (req.actorKind === "human" ? "human:owner" : null),
      recordedBy: req.attribution?.recordedBy ?? "host:executor-runner",
      delegationRef: req.attribution?.delegationRef ?? req.humanApprovalId ?? null,
    };

    const auditReason = [
      req.summary?.trim() || "",
      `cwdPolicy=${exec.cwdPolicy}`,
    ]
      .filter(Boolean)
      .join(" | ");

    const policyRes = this.engine.evaluatePolicy({
      actorKind: req.actorKind,
      actorId: req.actorId,
      capability,
      scopeKind: isOutbound ? "channel" : "host",
      scopeId: exec.executorId,
      capabilityTier: exec.capabilityTier,
      humanApprovalVerified,
      reason: auditReason,
      auditAction: isOutbound ? "executor.outbound" : "executor.dispatch",
      auditTargetKind: "executor",
      auditTargetId: exec.executorId,
      attribution,
    });

    if (!policyRes.ok || !policyRes.data.allowed) {
      const verdict = policyRes.ok ? policyRes.data : null;
      if (verdict?.requiresHumanGate) {
        const suppliedApprovalId = typeof req.humanApprovalId === "string" ? req.humanApprovalId.trim() : "";
        if (isOutbound && suppliedApprovalId.length > 0) {
          // A supplied but non-verifiable approval (consumed / expired / cross-consumer) is a
          // typed refusal, not a reason to mint a fresh approval.
          return {
            ok: false,
            code: "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED",
            message: "外发审批无效、已过期或已被消费，已拦截本次执行",
          };
        }
        const boundActionDigest = this.dispatchActionDigestFor(exec, req);
        const requestOutboundApproval = this.engine.requestOutboundApproval as unknown as OutboundApprovalRequestFn;
        const created = requestOutboundApproval.call(this.engine, {
          executorId: exec.executorId,
          summary: req.summary ?? `请求通过「${exec.name}」执行外发动作`,
          requestedBy: `${req.actorKind}:${req.actorId}`,
          boundActionDigest,
          expiresAt: new Date(Date.now() + OUTBOUND_APPROVAL_TTL_MS).toISOString(),
        });
        return {
          ok: false,
          code: "HUMAN_GATE_REQUIRED",
          message: verdict.reason,
          approvalId: created.ok ? created.data.approvalId : undefined,
        };
      }
      return {
        ok: false,
        code: "POLICY_DENIED",
        message: verdict?.reason ?? (policyRes.ok ? "策略拒绝" : policyRes.message),
      };
    }

    // Validate cwd_policy
    let resolvedCwd: string | undefined;
    const requestedCwd = typeof req.cwd === "string" ? req.cwd.trim() : "";
    if (exec.cwdPolicy === "project_root") {
      const allowedRoots = this.collectRegisteredProjectRoots();
      if (requestedCwd.length > 0) {
        if (!existsSync(requestedCwd) || !statSync(requestedCwd).isDirectory()) {
          return { ok: false, code: "INVALID_CWD", message: `工作目录不存在：${requestedCwd}` };
        }
        if (allowedRoots.length === 0 || !allowedRoots.some((root) => isPathWithinDirectory(root, requestedCwd))) {
          return {
            ok: false,
            code: "CWD_OUT_OF_PROJECT_ROOT",
            message: `工作目录「${requestedCwd}」不在任何已注册项目根目录下（cwd_policy=project_root）`,
          };
        }
        resolvedCwd = requestedCwd;
      } else if (allowedRoots.length === 1) {
        const onlyRoot = allowedRoots[0]!;
        if (!existsSync(onlyRoot) || !statSync(onlyRoot).isDirectory()) {
          return { ok: false, code: "INVALID_CWD", message: `项目根目录不存在：${onlyRoot}` };
        }
        resolvedCwd = onlyRoot;
      } else if (allowedRoots.length > 1 || this.allowedProjectRoots !== undefined) {
        return {
          ok: false,
          code: allowedRoots.length === 0 ? "CWD_OUT_OF_PROJECT_ROOT" : "CWD_REQUIRED",
          message:
            allowedRoots.length === 0
              ? "未注册任何项目根目录，无法执行 cwd_policy=project_root 的执行器"
              : "存在多个已注册项目根目录，请显式指定位于项目根内的工作目录（cwd_policy=project_root）",
        };
      }
    } else {
      if (requestedCwd.length > 0) {
        if (!existsSync(requestedCwd) || !statSync(requestedCwd).isDirectory()) {
          return { ok: false, code: "INVALID_CWD", message: `工作目录不存在：${requestedCwd}` };
        }
        resolvedCwd = requestedCwd;
      } else if (exec.cwdPolicy === "explicit") {
        return { ok: false, code: "CWD_REQUIRED", message: "该执行器要求显式指定工作目录（cwd_policy=explicit）" };
      }
    }

    if (req.dryRun !== false || exec.kind === "channel_webhook") {
      return {
        ok: true,
        code: "DRY_RUN_OK",
        message:
          exec.kind === "channel_webhook"
            ? "已通过 6 层策略与 Layer 5/6 人门校验（外发通道按安全策略完成预演记录）"
            : `已通过 6 层策略校验（预演模式，命令：${exec.command}，cwdPolicy=${exec.cwdPolicy}）`,
        dryRun: true,
      };
    }

    // P0-07 R2/O1: single-use atomic consumption immediately before a real spawn — the same
    // gate ChannelNotifier uses. 0 changed rows (used / expired / digest mismatch / wrong
    // executor) blocks the spawn with a typed refusal. dryRun never burns an approval.
    if (isOutbound) {
      const suppliedApprovalId = typeof req.humanApprovalId === "string" ? req.humanApprovalId.trim() : "";
      if (suppliedApprovalId.length === 0) {
        return { ok: false, code: "HUMAN_GATE_REQUIRED", message: "外发操作需要有效的外发审批" };
      }
      const actionDigest = this.dispatchActionDigestFor(exec, req);
      try {
        this.consumeOutboundApproval({
          approvalId: suppliedApprovalId,
          actionDigest,
          consumerRef: `external-executor-runner:${exec.executorId}`,
          executorId: exec.executorId,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          code: "OUTBOUND_APPROVAL_INVALID_OR_CONSUMED",
          message: `外发审批无效、已过期或已被消费，已拦截本次执行：${message}`,
        };
      }
    }

    // Controlled CLI execution (`execFile`, sanitized env, Windows .cmd support, bounded args & process-tree kill on timeout)
    const args = [...exec.args, ...(req.extraArgs ?? [])];
    const extraEnv: Record<string, string> =
      exec.cwdPolicy === "readonly" ? { SUPERFISH_CWD_POLICY: "readonly" } : {};
    const sanitizedEnv = buildSanitizedEnv(process.env, extraEnv);

    // Resolve full path on Windows so `.cmd`/`.bat` shims are detected before execFile
    let targetCommand = exec.command;
    if (process.platform === "win32" && !WIN_BATCH_EXT_RE.test(targetCommand) && !/\.exe$/i.test(targetCommand)) {
      const located = resolveExecutableInPath(targetCommand);
      if (located.found && located.path) {
        targetCommand = located.path;
      }
    }

    const timeoutMs =
      typeof req.timeoutMs === "number" && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
        ? Math.min(req.timeoutMs, 120_000)
        : 15_000;

    const traceId = nextId("trace");
    const startedMs = Date.now();
    const startedAt = nowIso(new Date(startedMs));
    const emitCapture = (stdout: string, stderr: string, exitCode: number | null): void => {
      if (!this.onExecutionComplete) return;
      const finishedMs = Date.now();
      try {
        this.onExecutionComplete({
          executorId: exec.executorId,
          kind: exec.kind,
          command: targetCommand,
          args,
          cwd: resolvedCwd ?? null,
          actorId: req.actorId,
          stdout,
          stderr,
          exitCode,
          durationMs: Math.max(0, finishedMs - startedMs),
          startedAt,
          finishedAt: nowIso(new Date(finishedMs)),
          traceId,
        });
      } catch {
        // Capture hook failure must never break executor dispatch result
      }
    };

    try {
      const { stdout, stderr } = await runControlledExecFile(targetCommand, args, {
        cwd: resolvedCwd,
        timeoutMs,
        maxBuffer: 256 * 1024,
        env: sanitizedEnv,
      });
      emitCapture(stdout, stderr, 0);
      return {
        ok: true,
        code: "EXECUTED",
        message: `执行器「${exec.name}」运行完成`,
        stdout: stdout.slice(0, 8192),
        stderr: stderr.slice(0, 4096),
        dryRun: false,
      };
    } catch (err) {
      const failStdout = err instanceof ControlledExecError ? err.stdout : "";
      const failStderr = err instanceof ControlledExecError ? err.stderr : (err instanceof Error ? err.message : String(err));
      const failExitCode = err instanceof ControlledExecError ? err.exitCode : null;
      emitCapture(failStdout, failStderr, failExitCode);
      return {
        ok: false,
        code: "EXECUTION_FAILED",
        message: err instanceof Error ? err.message : String(err),
        ...(failStdout ? { stdout: failStdout.slice(0, 8192) } : {}),
        ...(failStderr ? { stderr: failStderr.slice(0, 4096) } : {}),
        dryRun: false,
      };
    }
  }
}
