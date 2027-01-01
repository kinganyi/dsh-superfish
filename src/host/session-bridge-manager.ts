/**
 * Host-side session bridge manager (`src/host/session-bridge-manager.ts`).
 *
 * Opt-in fallback for Antigravity / ZCode only: the user lets the currently open interactive
 * session configure a local stdio MCP entry that launches `agent-session-bridge.mjs`. This module
 * is completely independent from the existing ACP / CLI / ZCode `localPorts` direct channels and
 * never touches WorkBuddy. It reuses the already verified `createWorkBuddyLocalPort` file-queue and
 * Ed25519 crypto engine on a per-lane isolated directory. `--app` only selects the CLI allowlist,
 * the lane namespace and the status field; every signed protocol body stays byte-for-byte
 * compatible with the engine, so host and target agree without sharing any WorkBuddy file.
 *
 * Safety model:
 *   - One lane per `app + canonical workspace`; its root is `<baseRoot>/<app>/<sha256(workspace)>`,
 *     which must never be the workspace or contain / be contained by it.
 *   - `invite()` is the only method that ever returns a one-time pairing code (explicit click only).
 *   - `status()` advances pairing acceptance exactly like the WorkBuddy probe and only reports
 *     `online` while a fresh signed waiting lease exists; a live process that is not claiming is
 *     never reported online.
 *   - `submitTask()` is idempotent per `requestId`, allows only one different task in flight per
 *     lane, never publishes a job while offline and returns the real reply only; `replyToken` never
 *     leaves the host engine. It never resends a task automatically and never fabricates a reply.
 *   - `resetPairing()` clears only the lane's local pair/invite/waiting files and refuses while a
 *     task is in flight. `close()` / `disposeAll()` are idempotent.
 */
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createWorkBuddyLocalPort,
  resolveWorkBuddyNodeCommand,
  type WorkBuddyLocalPort,
} from "./adapters/agent-link-workbuddy-local.ts";
import type { LinkScope } from "../shared/agent-link.ts";
import {
  SESSION_BRIDGE_MCP_NAME,
  buildSessionBridgeLaunch,
  buildSessionBridgePrompts,
  sessionBridgeMetadataFor,
  type SessionBridgeApp,
} from "./session-bridge-metadata.ts";

export type { SessionBridgeApp } from "./session-bridge-metadata.ts";

export type SessionBridgeState = "unpaired" | "paired-idle" | "online";

export interface SessionBridgeStatus {
  readonly state: SessionBridgeState;
  readonly detail: string;
}

export type SessionBridgeTaskStatus = "completed" | "rejected" | "uncertain" | "timeout";

export interface SessionBridgeTaskResult {
  readonly status: SessionBridgeTaskStatus;
  readonly reply?: string;
  readonly reason?: string;
}

/** The 14-field guide payload mirrored on the wire by `LinkSessionBridgeGuide`. */
export interface SessionBridgeGuide {
  readonly app: SessionBridgeApp;
  readonly workspace: string;
  readonly mcpName: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly mcpConfigPath: string;
  readonly uiEntry: string;
  readonly activationNote: string;
  readonly mcpJson: string;
  readonly code: string;
  readonly expiresAt: number;
  readonly setupPrompt: string;
  readonly pairRunPrompt: string;
  readonly resumePrompt: string;
}

export interface SessionBridgeManagerOptions {
  /** Host-provided isolated base directory (`<dataDir>/agent-link/session-bridge`). */
  readonly baseRoot: string;
  readonly nodeCommand?: string;
  readonly scriptPath?: string;
  readonly now?: () => number;
  readonly replyTimeoutMs?: number;
  readonly claimTtlMs?: number;
  readonly pollIntervalMs?: number;
}

const DEFAULT_REPLY_TIMEOUT_MS = 180 * 1000;
const DEFAULT_CLAIM_TTL_MS = 30 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 30;
const MAX_TASK_TEXT_CHARS = 32_000;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const DETAIL_ONLINE = "已配对，专用会话正在循环接单。";
const DETAIL_PAIRED_IDLE =
  "已配对，但专用会话当前没有在循环接单（租约只在领取调用期间有效）。请复制继续接单口令发回该会话。";
const DETAIL_UNPAIRED =
  "尚未完成配对。请按第 1、2 步把指令发到目标应用的会话，等它开始接单后再检查。";

/* -------------------------------------------------------------------------- */
/* Path helpers (same canonicalization rules as the host engine)              */
/* -------------------------------------------------------------------------- */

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

interface WorkspaceInfo {
  readonly canonical: string;
  readonly key: string;
}

function inspectWorkspaceDirectory(raw: unknown): WorkspaceInfo | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096 || !isAbsolute(raw)) return null;
  let stat;
  try {
    stat = statSync(raw);
  } catch {
    return null;
  }
  if (!stat.isDirectory()) return null;
  let real: string;
  try {
    real = realpathSync.native(raw);
  } catch {
    return null;
  }
  if (real.length === 0) return null;
  return { canonical: real, key: canonicalPathKey(real) };
}

function errorMessage(error: unknown): string {
  try {
    return error instanceof Error && typeof error.message === "string" ? error.message : "";
  } catch {
    return "";
  }
}

/** Replace WorkBuddy-specific wording from the reused engine with neutral bridge wording. */
function neutralBridgeMessage(error: unknown, fallback: string): string {
  const raw = errorMessage(error);
  const clean = raw
    .replace(/workbuddy_pair/g, "bridge_pair")
    .replace(/workbuddy_claim/g, "bridge_claim")
    .replace(/workbuddy_reply/g, "bridge_reply")
    .replace(/WorkBuddy/g, "当前应用");
  return clean.length > 0 ? clean : fallback;
}

/* -------------------------------------------------------------------------- */
/* Script / node resolution                                                   */
/* -------------------------------------------------------------------------- */

export interface ResolveSessionBridgeNodeCommandDeps {
  existsSync?(p: string): boolean;
  statSync?(p: string): { isFile(): boolean };
  realpathSync?(p: string): string;
}

/**
 * Resolve the absolute path of a real local Node executable from PATH so the generated MCP entry
 * uses the same interpreter the host runs on. Delegates to the verified WorkBuddy resolver; pure
 * lookup, never writes and never executes.
 */
export function resolveBridgeNodeCommand(
  pathEnv: string = process.env.PATH ?? "",
  options: {
    platform?: string;
    deps?: ResolveSessionBridgeNodeCommandDeps;
  } = {},
): string {
  return resolveWorkBuddyNodeCommand(pathEnv, options);
}

/**
 * Locate the bundled target-side MCP module using only the trusted source/build layouts derived
 * from this module's own URL (never cwd, environment, PATH or caller-supplied paths):
 *   1. Source/vitest layout:  <pkg>/src/host/session-bridge-manager.ts
 *                             → <pkg>/src/host/assets/agent-session-bridge.mjs
 *   2. Built layout:          <pkg>/lib/index.js
 *                             → <pkg>/lib/host/assets/agent-session-bridge.mjs (preferred)
 *                             → <pkg>/src/host/assets/agent-session-bridge.mjs (fallback)
 */
export function resolveSessionBridgeScriptPath(moduleUrl: string = import.meta.url): string | null {
  let here: string;
  try {
    here = dirname(fileURLToPath(moduleUrl));
  } catch {
    return null;
  }
  const hereBase = basename(here);
  const parentBase = basename(dirname(here));
  const candidates: string[] = [];
  if (hereBase === "host" && parentBase === "src") {
    candidates.push(join(here, "assets", "agent-session-bridge.mjs"));
  } else if (hereBase === "host" && parentBase === "lib") {
    candidates.push(join(here, "assets", "agent-session-bridge.mjs"));
  } else if (hereBase === "lib") {
    candidates.push(join(here, "host", "assets", "agent-session-bridge.mjs"));
    candidates.push(join(here, "..", "src", "host", "assets", "agent-session-bridge.mjs"));
  }
  for (const candidate of candidates) {
    try {
      const real = realpathSync.native(candidate);
      const stat = statSync(real);
      if (stat.isFile() && stat.size > 0) return real;
    } catch {
      /* try next */
    }
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Lane                                                                       */
/* -------------------------------------------------------------------------- */

export interface SessionBridgeLaneOptions {
  readonly app: SessionBridgeApp;
  readonly laneRoot: string;
  /** Canonical real path of the source session's workspace. */
  readonly workspace: string;
  readonly nodeCommand: string;
  readonly scriptPath?: string;
  readonly now?: () => number;
  readonly replyTimeoutMs?: number;
  readonly claimTtlMs?: number;
  readonly pollIntervalMs?: number;
}

export class SessionBridgeLane {
  readonly app: SessionBridgeApp;
  readonly laneRoot: string;
  readonly workspace: string;
  readonly nodeCommand: string;
  readonly #engine: WorkBuddyLocalPort;
  readonly #requests = new Map<string, Promise<SessionBridgeTaskResult>>();
  #scriptPath: string | null;
  #inFlight: string | null = null;
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(options: SessionBridgeLaneOptions) {
    this.app = options.app;
    this.laneRoot = options.laneRoot;
    this.workspace = options.workspace;
    this.nodeCommand = options.nodeCommand;
    this.#scriptPath = typeof options.scriptPath === "string" && options.scriptPath.length > 0
      ? options.scriptPath
      : null;
    const deps: {
      now?: () => number;
      replyTimeoutMs?: number;
      claimTtlMs?: number;
      pollIntervalMs?: number;
    } = {};
    if (typeof options.now === "function") deps.now = options.now;
    if (typeof options.replyTimeoutMs === "number") deps.replyTimeoutMs = options.replyTimeoutMs;
    if (typeof options.claimTtlMs === "number") deps.claimTtlMs = options.claimTtlMs;
    if (typeof options.pollIntervalMs === "number") deps.pollIntervalMs = options.pollIntervalMs;
    this.#engine = createWorkBuddyLocalPort({ root: options.laneRoot }, deps);
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("本机桥接管理器已关闭。");
  }

  /** Resolve the bundled bridge script on first use; throws a neutral Chinese error when absent. */
  requireScriptPath(): string {
    if (this.#scriptPath !== null) return this.#scriptPath;
    const resolved = resolveSessionBridgeScriptPath();
    if (resolved === null) throw new Error("本机桥接启动脚本不可用，无法生成接入指令。");
    this.#scriptPath = resolved;
    return resolved;
  }

  /** Explicit owner-only action: one-time pairing code + expiry for this lane's workspace. */
  async invite(): Promise<{ code: string; expiresAt: number }> {
    this.#assertOpen();
    try {
      const invitation = await this.#engine.invite(this.workspace);
      return { code: invitation.code, expiresAt: invitation.expiresAt };
    } catch (error) {
      throw new Error(neutralBridgeMessage(error, "生成 MCP 接入指令失败，请稍后重试。"));
    }
  }

  /** Explicit owner-only status check; advances pairing acceptance exactly like the probe. */
  async status(): Promise<SessionBridgeStatus> {
    if (this.#closed) return { state: "unpaired", detail: DETAIL_UNPAIRED };
    try {
      const entry = await this.#engine.probe(this.workspace);
      if (entry !== null) return { state: "online", detail: DETAIL_ONLINE };
    } catch (error) {
      const message = errorMessage(error);
      if (message.includes("已配对") || message.includes("配对已确认")) {
        return { state: "paired-idle", detail: DETAIL_PAIRED_IDLE };
      }
    }
    return { state: "unpaired", detail: DETAIL_UNPAIRED };
  }

  /** Build the full 14-field guide for this lane. Launch construction happens before `invite()`. */
  async guide(homeDir?: string): Promise<SessionBridgeGuide> {
    this.#assertOpen();
    const scriptPath = this.requireScriptPath();
    const launch = buildSessionBridgeLaunch({
      app: this.app,
      scriptPath,
      laneRoot: this.laneRoot,
      workspace: this.workspace,
      nodeCommand: this.nodeCommand,
    });
    const metadata = sessionBridgeMetadataFor(this.app);
    const invitation = await this.invite();
    const prompts = buildSessionBridgePrompts({
      app: this.app,
      command: launch.command,
      args: launch.args,
      code: invitation.code,
      homeDir: typeof homeDir === "string" && homeDir.length > 0 ? homeDir : homedir(),
    });
    return {
      app: this.app,
      workspace: this.workspace,
      mcpName: SESSION_BRIDGE_MCP_NAME,
      command: launch.command,
      args: [...launch.args],
      mcpConfigPath: prompts.mcpConfigPath,
      uiEntry: metadata.uiEntry,
      activationNote: metadata.activationRule,
      mcpJson: prompts.mcpJson,
      code: invitation.code,
      expiresAt: invitation.expiresAt,
      setupPrompt: prompts.setupPrompt,
      pairRunPrompt: prompts.pairRunPrompt,
      resumePrompt: prompts.resumePrompt,
    };
  }

  /**
   * Send one task to the currently claiming session and wait for the real signed reply.
   *
   * - Same `requestId` returns the same in-flight/settled result and never writes a second job.
   * - Offline (no accepted pair + fresh waiting lease) or a busy lane is rejected immediately and
   *   never cached, so the same requestId can be used after the session comes online.
   * - Never includes `replyToken`; never resends a job; never fabricates a reply.
   */
  async submitTask(input: {
    readonly requestId: string;
    readonly text: string;
    readonly timeoutMs?: number;
  }): Promise<SessionBridgeTaskResult> {
    if (this.#closed) return { status: "rejected", reason: "not-online" };
    if (input === null || typeof input !== "object") return { status: "rejected", reason: "invalid-input" };
    const { requestId, text } = input;
    if (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId)) {
      return { status: "rejected", reason: "invalid-input" };
    }
    if (
      typeof text !== "string"
      || text.trim().length === 0
      || text.length > MAX_TASK_TEXT_CHARS
      || text.includes("\u0000")
    ) {
      return { status: "rejected", reason: "invalid-input" };
    }
    const existing = this.#requests.get(requestId);
    if (existing !== undefined) return existing;
    if (this.#inFlight !== null) return { status: "rejected", reason: "lane-busy" };

    this.#inFlight = requestId;
    const run = (async (): Promise<SessionBridgeTaskResult> => {
      try {
        let entry = null;
        try {
          entry = await this.#engine.probe(this.workspace);
        } catch {
          entry = null;
        }
        if (entry === null) return { status: "rejected", reason: "not-online" };
        const scope: LinkScope = {
          app: "workbuddy",
          deviceId: "local",
          profileId: entry.profileId,
          workspace: this.workspace,
        };
        const driver = await this.#engine.open(scope, entry.fingerprint);
        if (driver === null) return { status: "rejected", reason: "not-online" };
        try {
          let listed;
          try {
            listed = await driver.list("");
          } catch {
            listed = { targets: [], complete: false };
          }
          const target = listed.targets.length > 0 ? listed.targets[0] : undefined;
          if (!target) return { status: "rejected", reason: "not-online" };
          let result;
          try {
            result = await driver.send({
              target,
              requestId,
              text,
              history: [],
              notes: [],
            });
          } catch {
            return { status: "uncertain", reason: "outcome-unknown" };
          }
          if (result.status === "completed") {
            if (typeof result.reply !== "string" || result.reply.length === 0) {
              return { status: "uncertain", reason: "outcome-unknown" };
            }
            return { status: "completed", reply: result.reply };
          }
          if (result.status === "uncertain" || result.status === "accepted") {
            return { status: "uncertain", reason: "outcome-unknown" };
          }
          const reason = typeof result.reason === "string" ? result.reason : "";
          if (reason.includes("did not claim")) return { status: "timeout", reason: "reply-timeout" };
          if (reason.includes("not ready")) return { status: "rejected", reason: "not-online" };
          if (reason.includes("busy")) return { status: "rejected", reason: "lane-busy" };
          return { status: "rejected", reason: "rejected" };
        } finally {
          try {
            await driver.close?.();
          } catch {
            /* best effort */
          }
        }
      } finally {
        if (this.#inFlight === requestId) this.#inFlight = null;
      }
    })();
    this.#requests.set(requestId, run);
    let outcome: SessionBridgeTaskResult;
    try {
      outcome = await run;
    } catch {
      this.#requests.delete(requestId);
      return { status: "uncertain", reason: "outcome-unknown" };
    }
    if (outcome.status === "rejected") {
      // Transient refusals must not poison the requestId cache (an accepted pair can go online later).
      this.#requests.delete(requestId);
    }
    return outcome;
  }

  /** Explicit owner-only recovery: clear this lane's pair/invite/waiting; refuse while a task runs. */
  async resetPairing(): Promise<void> {
    this.#assertOpen();
    if (this.#inFlight !== null) {
      throw new Error("上一个任务还在执行中，暂时不能重置配对。请等它返回后再试。");
    }
    // false means at least one pair / invite / waiting file could not be confirmed absent; that
    // must surface as a failure (never a fake success), and the requestId cache stays intact.
    const cleared = this.#engine.resetPairing(this.workspace);
    if (!cleared) {
      throw new Error("重置本机桥接配对失败，配对文件未能清除。");
    }
    this.#requests.clear();
  }

  async close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#closing = (async () => {
      try {
        await this.#engine.close();
      } catch {
        /* closing must stay idempotent and never reject teardown */
      }
    })();
    return this.#closing;
  }
}

/* -------------------------------------------------------------------------- */
/* Manager                                                                    */
/* -------------------------------------------------------------------------- */

export class SessionBridgeManager {
  readonly baseRoot: string;
  readonly #nodeCommand: string;
  readonly #scriptPath: string | undefined;
  readonly #now: (() => number) | undefined;
  readonly #replyTimeoutMs: number;
  readonly #claimTtlMs: number;
  readonly #pollIntervalMs: number;
  readonly #lanes = new Map<string, SessionBridgeLane>();
  #closed = false;
  #closing: Promise<void> | null = null;

  constructor(options: SessionBridgeManagerOptions) {
    if (!options || typeof options !== "object") throw new Error("创建本机桥接管理器需要配置。");
    if (typeof options.baseRoot !== "string" || options.baseRoot.length === 0 || !isAbsolute(options.baseRoot)) {
      throw new Error("本机桥接存储目录必须是绝对路径。");
    }
    this.baseRoot = options.baseRoot;
    this.#nodeCommand = typeof options.nodeCommand === "string" && options.nodeCommand.length > 0
      ? options.nodeCommand
      : resolveBridgeNodeCommand();
    this.#scriptPath = typeof options.scriptPath === "string" && options.scriptPath.length > 0
      ? options.scriptPath
      : undefined;
    this.#now = typeof options.now === "function" ? options.now : undefined;
    const positive = (value: number | undefined, fallback: number, min: number): number =>
      typeof value === "number" && Number.isFinite(value) && value >= min ? Math.floor(value) : fallback;
    this.#replyTimeoutMs = positive(options.replyTimeoutMs, DEFAULT_REPLY_TIMEOUT_MS, 50);
    this.#claimTtlMs = positive(options.claimTtlMs, DEFAULT_CLAIM_TTL_MS, 100);
    this.#pollIntervalMs = positive(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS, 5);
  }

  get closed(): boolean {
    return this.#closed;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("本机桥接管理器已关闭。");
  }

  #lane(app: SessionBridgeApp, workspace: string): SessionBridgeLane {
    this.#assertOpen();
    if (app !== "antigravity" && app !== "zcode") throw new Error("本机桥接只支持 Antigravity 或 ZCode。");
    const ws = inspectWorkspaceDirectory(workspace);
    if (ws === null) throw new Error("工作区路径无效、不存在或不可访问。");
    const key = `${app}\n${ws.key}`;
    const cached = this.#lanes.get(key);
    if (cached !== undefined) return cached;
    const laneRoot = join(
      this.baseRoot,
      app,
      createHash("sha256").update(ws.canonical, "utf8").digest("hex").slice(0, 24),
    );
    const laneKey = canonicalPathKey(laneRoot);
    if (pathContains(ws.key, laneKey) || pathContains(laneKey, ws.key)) {
      throw new Error("本机桥接状态目录不能与工作区相同或互相包含。");
    }
    mkdirSync(laneRoot, { recursive: true, mode: 0o700 });
    let laneReal = laneRoot;
    try {
      laneReal = realpathSync.native(laneRoot);
    } catch {
      laneReal = resolve(laneRoot);
    }
    const lane = new SessionBridgeLane({
      app,
      laneRoot: laneReal,
      workspace: ws.canonical,
      nodeCommand: this.#nodeCommand,
      scriptPath: this.#scriptPath,
      now: this.#now,
      replyTimeoutMs: this.#replyTimeoutMs,
      claimTtlMs: this.#claimTtlMs,
      pollIntervalMs: this.#pollIntervalMs,
    });
    this.#lanes.set(key, lane);
    return lane;
  }

  async guide(input: {
    readonly app: SessionBridgeApp;
    readonly workspace: string;
    readonly homeDir?: string;
  }): Promise<SessionBridgeGuide> {
    const lane = this.#lane(input.app, input.workspace);
    return lane.guide(input.homeDir);
  }

  async status(input: { readonly app: SessionBridgeApp; readonly workspace: string }): Promise<SessionBridgeStatus> {
    const lane = this.#lane(input.app, input.workspace);
    return lane.status();
  }

  async submitTask(input: {
    readonly app: SessionBridgeApp;
    readonly workspace: string;
    readonly requestId: string;
    readonly text: string;
    readonly timeoutMs?: number;
  }): Promise<SessionBridgeTaskResult> {
    const lane = this.#lane(input.app, input.workspace);
    return lane.submitTask({ requestId: input.requestId, text: input.text, timeoutMs: input.timeoutMs });
  }

  async resetPairing(input: { readonly app: SessionBridgeApp; readonly workspace: string }): Promise<void> {
    const lane = this.#lane(input.app, input.workspace);
    await lane.resetPairing();
  }

  /** Close every lazily created lane. Idempotent; in-flight sends settle as uncertain/rejected. */
  async disposeAll(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    const lanes = [...this.#lanes.values()];
    this.#lanes.clear();
    this.#closing = (async () => {
      await Promise.all(lanes.map(async (lane) => {
        try {
          await lane.close();
        } catch {
          /* best effort */
        }
      }));
    })();
    return this.#closing;
  }
}

export function createSessionBridgeManager(options: SessionBridgeManagerOptions): SessionBridgeManager {
  return new SessionBridgeManager(options);
}

/** Test-only / diagnostics export of the lane layout rules. */
export const SESSION_BRIDGE_INTERNALS = Object.freeze({
  MAX_TASK_TEXT_CHARS,
  REQUEST_ID_RE,
  DETAIL_ONLINE,
  DETAIL_PAIRED_IDLE,
  DETAIL_UNPAIRED,
});
