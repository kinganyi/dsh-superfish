/**
 * Antigravity CLI (`agy models`) advisory model-catalog query.
 *
 * Security boundary:
 * - Only local `antigravity` with the host-verified `agy` executable path is accepted;
 *   nothing here may be constructed from HTTP input or another app/device source.
 * - The command line is fixed to the single argument `models` and no shell is used.
 * - The child runs in a non-project cwd with a scrubbed allowlisted environment, never the
 *   parent environment; stderr is discarded so progress/config material is never read or logged.
 * - Bounded time, bytes and entry count. Any malformed, control-character, duplicate or mixed
 *   line rejects the whole list; a timeout/failure yields no models.
 * - Results are advisory only (`advisory: true`, `source: "agy-models"`). They never prove that
 *   an ACP session accepts a model: the ACP driver still re-verifies the chosen model against
 *   the live session and reads it back before sending, and a failure never sends a message.
 */
import { spawn } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute } from "node:path";

/** Fixed argv for the advisory listing command; never assembled from requests. */
export const AGY_MODELS_ARGS = ["models"] as const;
/** Hard cap on bytes read from the child stdout. */
export const AGY_MODELS_MAX_BYTES = 64 * 1024;
/** Hard cap on parsed model entries. */
export const AGY_MODELS_MAX_ENTRIES = 256;
/** Default wall-clock limit for one listing query. */
export const AGY_MODELS_TIMEOUT_MS = 5_000;

const AGY_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,127}$/;
const AGY_MODEL_DISPLAY_MAX_CHARS = 200;
/** C0 controls except TAB/LF, C1 controls, DEL and Unicode line separators are rejected. */
const AGY_CONTROL_RE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/;
/** Allowlisted OS essentials only; never secrets, tokens, PATH or app config overrides. */
const AGY_SAFE_ENV_KEYS = [
  "SystemRoot",
  "WINDIR",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "TEMP",
  "TMP",
  "HOME",
  "LANG",
  "LC_ALL",
] as const;

export interface AgyModelsQueryRequest {
  readonly app: "antigravity";
  readonly deviceId: "local";
  readonly executable: string;
}

export type AgyModelsExecutorFailureReason =
  | "untrusted-source"
  | "timeout"
  | "oversized"
  | "exit-failed"
  | "spawn-failed";

export type AgyModelsExecutorResult =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly reason: AgyModelsExecutorFailureReason };

/** Injectable query seam: run only, bounded raw stdout out; parsing stays in queryAgyModels. */
export interface AgyModelsQueryExecutor {
  run(request: AgyModelsQueryRequest): Promise<AgyModelsExecutorResult>;
}

export type AgyModelsFailureReason =
  | AgyModelsExecutorFailureReason
  | "empty"
  | "malformed"
  | "duplicate"
  | "control-character"
  | "malformed-executor";

export interface AgyModelSuggestion {
  readonly id: string;
  readonly display: string;
}

export type AgyModelsQueryResult =
  | {
      readonly ok: true;
      /** Advisory only: ACP session verification still decides actual availability. */
      readonly advisory: true;
      readonly source: "agy-models";
      readonly models: readonly AgyModelSuggestion[];
    }
  | { readonly ok: false; readonly reason: AgyModelsFailureReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function samePath(left: string, right: string): boolean {
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Validate the source of a listing query. Only a real, non-empty, absolute `agy` executable
 * on the local device for the `antigravity` app is accepted; the host passes the same
 * verified launch command it used for the ACP handshake.
 */
export function validateAgyModelsSource(
  raw: unknown,
): { ok: true; request: AgyModelsQueryRequest } | { ok: false; reason: "untrusted-source" } {
  if (!isRecord(raw)) return { ok: false, reason: "untrusted-source" };
  if (raw.app !== "antigravity" || raw.deviceId !== "local") return { ok: false, reason: "untrusted-source" };
  if (typeof raw.executable !== "string" || raw.executable.length === 0 || !isAbsolute(raw.executable)) {
    return { ok: false, reason: "untrusted-source" };
  }
  const allowedName = process.platform === "win32" ? "agy.exe" : "agy";
  if (basename(raw.executable).toLowerCase() !== allowedName) {
    return { ok: false, reason: "untrusted-source" };
  }
  let real: string;
  try {
    real = realpathSync.native(raw.executable);
    if (!samePath(real, raw.executable)) return { ok: false, reason: "untrusted-source" };
    const stat = statSync(real);
    if (!stat.isFile() || stat.size <= 0) return { ok: false, reason: "untrusted-source" };
  } catch {
    return { ok: false, reason: "untrusted-source" };
  }
  const request: AgyModelsQueryRequest = { app: "antigravity", deviceId: "local", executable: real };
  return { ok: true, request };
}

/** Build the allowlisted child environment; never inherit the full parent environment. */
export function safeAgyModelsEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of AGY_SAFE_ENV_KEYS) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
}

/**
 * Parse `id<TAB>display` lines. Any blank internal line, malformed line, control character,
 * duplicate id (case-insensitive) or limit violation rejects the entire output.
 */
export function parseAgyModelsStdout(
  rawStdout: string,
  maxBytes = AGY_MODELS_MAX_BYTES,
  maxEntries = AGY_MODELS_MAX_ENTRIES,
): { ok: true; models: AgyModelSuggestion[] } | { ok: false; reason: AgyModelsFailureReason } {
  if (typeof rawStdout !== "string") return { ok: false, reason: "malformed" };
  if (Buffer.byteLength(rawStdout, "utf8") > maxBytes) return { ok: false, reason: "oversized" };
  const normalized = rawStdout.replace(/\r\n/g, "\n");
  if (AGY_CONTROL_RE.test(normalized)) return { ok: false, reason: "control-character" };
  if (normalized.trim().length === 0) return { ok: false, reason: "empty" };
  const lines = normalized.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length > 0 && lines[0] === "") lines.shift();
  if (lines.length === 0) return { ok: false, reason: "empty" };
  if (lines.length > maxEntries) return { ok: false, reason: "oversized" };
  const models: AgyModelSuggestion[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (line.length === 0 || line.trim().length === 0) return { ok: false, reason: "malformed" };
    const parts = line.split("\t");
    if (parts.length !== 2) return { ok: false, reason: "malformed" };
    const id = parts[0]!;
    const display = parts[1]!.trim();
    if (!AGY_MODEL_ID_RE.test(id)) return { ok: false, reason: "malformed" };
    if (
      display.length === 0
      || display.length > AGY_MODEL_DISPLAY_MAX_CHARS
      || display.includes("\uFFFD")
    ) {
      return { ok: false, reason: "malformed" };
    }
    const dedupeKey = id.toLowerCase();
    if (seen.has(dedupeKey)) return { ok: false, reason: "duplicate" };
    seen.add(dedupeKey);
    models.push({ id, display });
  }
  if (models.length === 0) return { ok: false, reason: "empty" };
  return { ok: true, models };
}

export interface AgyModelsExecutorOptions {
  /** Test seam replacing node's spawn; production uses `node:child_process` spawn directly. */
  readonly spawnImpl?: typeof spawn;
  /** Non-project cwd; defaults to the OS temp directory. */
  readonly cwd?: string;
  /** Source environment before the fixed allowlist; defaults to process.env. */
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly maxStdoutBytes?: number;
}

/** Production executor: fixed argv, no shell, scrubbed env, bounded stdout/time, stderr ignored. */
export function createAgyModelsExecutor(options: AgyModelsExecutorOptions = {}): AgyModelsQueryExecutor {
  const spawnImpl = options.spawnImpl ?? spawn;
  const cwd = options.cwd ?? tmpdir();
  const sourceEnv = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? AGY_MODELS_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? AGY_MODELS_MAX_BYTES;

  return {
    run(request: AgyModelsQueryRequest): Promise<AgyModelsExecutorResult> {
      return new Promise<AgyModelsExecutorResult>((resolve) => {
        const source = validateAgyModelsSource(request);
        if (!source.ok) {
          resolve({ ok: false, reason: "untrusted-source" });
          return;
        }
        if (typeof cwd !== "string" || cwd.length === 0 || !isAbsolute(cwd)) {
          resolve({ ok: false, reason: "spawn-failed" });
          return;
        }
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const chunks: Buffer[] = [];
        let total = 0;
        const finish = (result: AgyModelsExecutorResult): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          resolve(result);
        };
        let child: ReturnType<typeof spawn>;
        try {
          child = spawnImpl(source.request.executable, [...AGY_MODELS_ARGS], {
            cwd,
            env: safeAgyModelsEnv(sourceEnv),
            shell: false,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          });
        } catch {
          finish({ ok: false, reason: "spawn-failed" });
          return;
        }
        const killChild = (): void => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* best effort termination */
          }
        };
        timer = setTimeout(() => {
          killChild();
          finish({ ok: false, reason: "timeout" });
        }, timeoutMs);
        timer.unref?.();
        child.stdout?.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          total += buffer.length;
          if (total > maxStdoutBytes) {
            killChild();
            finish({ ok: false, reason: "oversized" });
            return;
          }
          chunks.push(buffer);
        });
        child.on("error", () => finish({ ok: false, reason: "spawn-failed" }));
        child.on("close", (code: number | null) => {
          if (settled) return;
          if (code !== 0) {
            finish({ ok: false, reason: "exit-failed" });
            return;
          }
          finish({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
        });
      });
    },
  };
}

const EXECUTOR_FAILURE_REASONS = new Set<string>([
  "untrusted-source",
  "timeout",
  "oversized",
  "exit-failed",
  "spawn-failed",
]);

/**
 * Trusted query function: validate the source, call the injected executor, then parse and
 * validate stdout here regardless of what the executor returned. Failures return no models.
 */
export async function queryAgyModels(
  executor: AgyModelsQueryExecutor,
  rawRequest: unknown,
): Promise<AgyModelsQueryResult> {
  const source = validateAgyModelsSource(rawRequest);
  if (!source.ok) return { ok: false, reason: "untrusted-source" };
  if (!isRecord(executor) || typeof (executor as { run?: unknown }).run !== "function") {
    return { ok: false, reason: "malformed-executor" };
  }
  let raw: unknown;
  try {
    raw = await executor.run(source.request);
  } catch {
    return { ok: false, reason: "spawn-failed" };
  }
  if (!isRecord(raw) || raw.ok !== true || typeof raw.stdout !== "string") {
    const reason = isRecord(raw) && typeof raw.reason === "string" && EXECUTOR_FAILURE_REASONS.has(raw.reason)
      ? (raw.reason as AgyModelsExecutorFailureReason)
      : "spawn-failed";
    return { ok: false, reason };
  }
  const parsed = parseAgyModelsStdout(raw.stdout);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  return { ok: true, advisory: true, source: "agy-models", models: parsed.models };
}
