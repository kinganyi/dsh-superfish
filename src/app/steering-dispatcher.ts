/**
 * Layer 3 — SteeringDispatcher (`src/app/steering-dispatcher.ts`).
 *
 * Orchestrates native DSH 0.3.0-alpha.1 root sessions for Project PM / Leader / Worker roles
 * and performs bounded, loop-safe Steering Room dispatch + PM escalation wake-ups.
 *
 * Hard DSH 0.3.0-alpha.1 contracts enforced here:
 *  1. Preset rule: `pm` & `leader` -> `"super-agent-pm"` (fallback `"standard"` if unavailable);
 *     `worker` -> `"standard"`.
 *  2. Race prevention: pre-mint `session-${randomUUID()}` and `upsertSession` BEFORE `create()`;
 *     roll back (`status: "closed"`) on failure.
 *  3. Strict mutual exclusion of `workspaceId` vs `cwd`: probe `workspaceRegistry.resolveByPath(cwd)`
 *     first; pass `workspaceId` if matched, else `cwd` if directory exists, else neither.
 *  4. Mandatory `AbortSignal` on every `sessionController.prompt(request, signal)` call (with `.unref?.()`).
 *  5. Pre-flight `workspaceRegistry.archivedSessionIds` check before every `prompt()` — never fake success.
 *  6. Wrap all background host calls in `agents.withoutInitiator(...)` and NEVER `await` inside SQLite tx.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { EngineForRuntime } from "../domain/engine.ts";
import { nowIso } from "../domain/ids.ts";
import {
  computeHopFromStats,
  defaultPresetForProjectRole,
  MAX_STEERING_HOPS,
  resolveSteeringRecipients,
  type ProjectMemberRole,
} from "../domain/project-governance.ts";
import type { RoomMessageDeliveryStatus } from "../domain/projects.ts";
import type { EffectsOutbox } from "./effects-outbox.ts";
import {
  detectSubagentFromHostRecord,
  extractHostSessionId,
  hostRecordMatchesSessionId,
  readArchivedSessionSet,
} from "./host-session-identity.ts";
import { runWithoutInitiator as runWithAgentsInitiator } from "./llm-runtime-helper.ts";

export interface DshSessionPromptRequestLike {
  readonly requestId: string;
  readonly sessionId: string;
  readonly mode?: "queue" | "steer";
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
}

export interface DshSessionCreateResultLike {
  readonly sessionId?: string;
  readonly id?: string;
  readonly session?: {
    readonly id?: string;
    readonly sessionId?: string;
  };
}

export interface DshSessionControllerFullLike {
  list?(
    filter?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly items?: readonly Record<string, unknown>[] } | readonly Record<string, unknown>[]>;
  create?(
    request: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DshSessionCreateResultLike | string | void>;
  prompt?(request: DshSessionPromptRequestLike, signal: AbortSignal): Promise<unknown>;
  rename?(request: { readonly sessionId: string; readonly title: string }, signal?: AbortSignal): Promise<unknown>;
  resolveAgent?(sessionId: string, signal?: AbortSignal): Promise<unknown>;
}

export interface DshWorkspaceRegistryFullLike {
  readonly archivedSessionIds?: readonly string[];
  resolveByPath?(
    path: string,
  ): Promise<{ readonly id?: string } | null | undefined> | { readonly id?: string } | null | undefined;
  list?(): Promise<readonly Record<string, unknown>[]> | readonly Record<string, unknown>[];
}

export interface DshAgentPresetsLike {
  list?():
    | Promise<ReadonlyArray<string | { readonly id?: string; readonly name?: string }>>
    | ReadonlyArray<string | { readonly id?: string; readonly name?: string }>;
  get?(id: string): Promise<unknown> | unknown;
  has?(id: string): Promise<boolean> | boolean;
}

export interface DshAgentsInitiatorLike {
  withoutInitiator?<T>(fn: () => Promise<T>): Promise<T>;
  get?(id: string): unknown;
  list?(): unknown;
}

export interface TargetSessionOriginInfo {
  readonly isSubagent: boolean;
  readonly origin: string | null;
  readonly source: "agents" | "resolveAgent" | "sessionList" | "none";
}

export interface SteeringDispatcherLoggerLike {
  info?(...args: unknown[]): void;
  warn?(...args: unknown[]): void;
  error?(...args: unknown[]): void;
}

export interface SteeringDispatcherOptions {
  readonly getSessionController: () => DshSessionControllerFullLike | null;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly getAgentPresets?: () => DshAgentPresetsLike | null;
  readonly getAgents?: () => DshAgentsInitiatorLike | null;
  readonly engine: EngineForRuntime;
  readonly outbox?: EffectsOutbox;
  readonly promptTimeoutMs?: number;
  readonly logger?: SteeringDispatcherLoggerLike | null;
}

export interface PromptSessionParams {
  readonly hostSessionId: string;
  readonly text: string;
  readonly mode?: "queue" | "steer";
  readonly timeoutMs?: number;
}

export type PromptSessionResult =
  | {
      readonly ok: true;
      readonly status: "delivered";
      readonly requestId: string;
      readonly hostSessionId: string;
    }
  | {
      readonly ok: false;
      readonly status: "failed" | "skipped";
      readonly code: string;
      readonly reason: string;
      readonly requestId?: string;
      readonly hostSessionId: string;
    };

export interface SpawnRoleSessionParams {
  readonly projectId?: string;
  readonly projectKey?: string;
  readonly botId: string;
  readonly role: ProjectMemberRole;
  readonly streamId?: string | null;
  readonly membershipId?: string | null;
  readonly title?: string;
  readonly cwd?: string | null;
  readonly presetId?: string | null;
  readonly initialPrompt?: string | null;
  readonly actorId?: string;
  readonly bindToRole?: boolean;
}

export type SpawnRoleSessionResult =
  | {
      readonly ok: true;
      readonly sessionUid: string;
      readonly hostSessionId: string;
      readonly membershipId: string | null;
      readonly presetId: string;
      readonly presetFallbackFrom: string | null;
      readonly title: string;
      readonly workspaceId: string | null;
      readonly cwd: string | null;
      readonly initialPromptDelivery?: PromptSessionResult;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export interface SpawnGeneralSessionParams {
  readonly parentSessionUid?: string | null;
  readonly parentHostSessionId?: string | null;
  readonly parentCwd?: string | null;
  readonly parentBotId?: string | null;
  readonly botId?: string | null;
  readonly projectKey?: string | null;
  readonly projectId?: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly agentPreset?: string | null;
  readonly initialPrompt?: string | null;
}

export type SpawnGeneralSessionResult =
  | {
      readonly ok: true;
      readonly sessionUid: string;
      readonly hostSessionId: string;
      readonly parentSessionUid: string | null;
      readonly botId: string;
      readonly projectId: string | null;
      readonly presetId: string;
      readonly title: string;
      readonly workspaceId: string | null;
      readonly cwd: string | null;
      readonly initialPromptDelivery?: PromptSessionResult;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly availablePresets?: readonly string[];
    };

export type RenameSessionResult =
  | {
      readonly ok: true;
      readonly hostSessionId: string;
      readonly title: string;
      readonly hostRenamed: boolean;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
    };

export interface TargetDispatchReceipt {
  readonly membershipId: string;
  readonly botId: string;
  readonly botName: string;
  readonly role: ProjectMemberRole;
  readonly hostSessionId: string | null;
  readonly autoSpawned: boolean;
  readonly status: "delivered" | "failed" | "skipped";
  readonly code?: string;
  readonly reason?: string;
  readonly requestId?: string;
}

export interface DispatchSteeringResult {
  readonly messageId: string;
  readonly status: RoomMessageDeliveryStatus;
  readonly blockedByHopLimit: boolean;
  readonly nextHop: number;
  readonly targets: readonly TargetDispatchReceipt[];
  readonly reason: string | null;
}

export interface NotifyEscalatedTicketResult {
  readonly ok: boolean;
  readonly status: "delivered" | "failed" | "skipped";
  readonly code?: string;
  readonly reason?: string;
  readonly hostSessionId?: string | null;
}

const DEFAULT_PROMPT_TIMEOUT_MS = 30_000;
const MAX_TITLE_UTF8_BYTES = 80;
export const AGENT_PRESET_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Resolves the local DSH `.agent-presets` bridge directory without hardcoding any drive letter:
 *  1. `process.env.DSH_HOME` -> `<DSH_HOME>/.agent-presets`
 *  2. `realpathSync(join(homedir(), ".dsh"))` -> `<realDshDir>/.agent-presets`
 *  3. fallback `join(homedir(), ".dsh", ".agent-presets")`
 */
export function resolveAgentPresetsDir(): string {
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === "string" && envHome.trim().length > 0) {
    return join(resolve(envHome.trim()), ".agent-presets");
  }
  try {
    const realDshDir = realpathSync(join(homedir(), ".dsh"));
    if (realDshDir) {
      return join(realDshDir, ".agent-presets");
    }
  } catch {
    /* fall back to homedir */
  }
  return join(homedir(), ".dsh", ".agent-presets");
}

export function listPresetsOnDisk(): string[] {
  const presetsDir = resolveAgentPresetsDir();
  if (!existsSync(presetsDir)) return [];
  try {
    return readdirSync(presetsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && AGENT_PRESET_ID_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

export function presetExistsOnDisk(presetId: string): boolean {
  const clean = typeof presetId === "string" ? presetId.trim() : "";
  if (!AGENT_PRESET_ID_RE.test(clean)) return false;
  const target = join(resolveAgentPresetsDir(), clean);
  try {
    return existsSync(target) && statSync(target).isDirectory();
  } catch {
    return false;
  }
}

export function truncateUtf8Bytes(raw: string, maxBytes: number = MAX_TITLE_UTF8_BYTES): string {
  const clean = raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length === 0) return "";
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out.trim();
}

function extractCreatedHostSessionId(created: DshSessionCreateResultLike | string | void): string | null {
  return extractHostSessionId(created);
}

function roleLabelZh(role: ProjectMemberRole): string {
  if (role === "pm") return "项目经理";
  if (role === "leader") return "工作线负责人";
  return "执行成员";
}

export class SteeringDispatcher {
  private readonly getSessionController: () => DshSessionControllerFullLike | null;
  private readonly getWorkspaceRegistry: () => DshWorkspaceRegistryFullLike | null;
  private readonly getAgentPresets: () => DshAgentPresetsLike | null;
  private readonly getAgents: () => DshAgentsInitiatorLike | null;
  private readonly engine: EngineForRuntime;
  private readonly outbox?: EffectsOutbox;
  private readonly promptTimeoutMs: number;
  private readonly logger: SteeringDispatcherLoggerLike | null;
  private readonly activeControllers = new Set<AbortController>();
  private disposed = false;

  constructor(options: SteeringDispatcherOptions) {
    this.getSessionController = options.getSessionController;
    this.getWorkspaceRegistry = options.getWorkspaceRegistry ?? (() => null);
    this.getAgentPresets = options.getAgentPresets ?? (() => null);
    this.getAgents = options.getAgents ?? (() => null);
    this.engine = options.engine;
    this.outbox = options.outbox;
    this.promptTimeoutMs =
      typeof options.promptTimeoutMs === "number"
      && Number.isFinite(options.promptTimeoutMs)
      && options.promptTimeoutMs > 0
        ? options.promptTimeoutMs
        : DEFAULT_PROMPT_TIMEOUT_MS;
    this.logger = options.logger ?? null;
  }

  private warn(msg: string): void {
    try {
      this.logger?.warn?.(`[dsh-superfish:steering-dispatcher] ${msg}`);
    } catch {
      /* ignore */
    }
  }

  private async runWithoutInitiator<T>(fn: () => Promise<T>): Promise<T> {
    return await runWithAgentsInitiator({ agents: this.getAgents() }, fn);
  }

  private createTimedController(timeoutMs: number): {
    readonly controller: AbortController;
    readonly cleanup: () => void;
  } {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = setTimeout(() => {
      try {
        controller.abort(new Error(`SuperFish prompt timed out after ${timeoutMs}ms`));
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();
    return {
      controller,
      cleanup: () => {
        clearTimeout(timer);
        this.activeControllers.delete(controller);
      },
    };
  }

  isSessionArchived(hostSessionId: string): boolean {
    if (!hostSessionId) return false;
    return readArchivedSessionSet(this.getWorkspaceRegistry()).has(hostSessionId);
  }

  getArchivedSessionIds(): ReadonlySet<string> {
    return readArchivedSessionSet(this.getWorkspaceRegistry());
  }

  async inspectTargetSessionOrigin(hostSessionId: string): Promise<TargetSessionOriginInfo> {
    const cleanId = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (!cleanId) {
      return { isSubagent: false, origin: null, source: "none" };
    }

    // 1. Live `agents` registry probe (`agents.get` / `agents.list`)
    const agents = this.getAgents();
    if (agents) {
      if (typeof agents.get === "function") {
        try {
          const found = agents.get(cleanId);
          const detected = detectSubagentFromHostRecord(found);
          if (detected.isSubagent) {
            return { isSubagent: true, origin: detected.origin, source: "agents" };
          }
        } catch {
          /* fall through */
        }
      }
      if (typeof agents.list === "function") {
        try {
          const listed = agents.list();
          const items: unknown[] = Array.isArray(listed)
            ? listed
            : listed && typeof (listed as Iterable<unknown>)[Symbol.iterator] === "function"
              ? [...(listed as Iterable<unknown>)]
              : [];
          for (const item of items) {
            if (!hostRecordMatchesSessionId(item, cleanId)) continue;
            const detected = detectSubagentFromHostRecord(item);
            if (detected.isSubagent) {
              return { isSubagent: true, origin: detected.origin, source: "agents" };
            }
          }
        } catch {
          /* fall through */
        }
      }
    }

    const controller = this.getSessionController();
    if (!controller) {
      return { isSubagent: false, origin: null, source: "none" };
    }

    const probeTimeoutMs = Math.min(this.promptTimeoutMs, 5_000);

    // 2. Host `sessionController.resolveAgent(hostSessionId, signal)` inside `withoutInitiator`
    if (typeof controller.resolveAgent === "function") {
      const timed = this.createTimedController(probeTimeoutMs);
      try {
        const resolved = await this.runWithoutInitiator(async () => {
          return await controller.resolveAgent!(cleanId, timed.controller.signal);
        });
        const detected = detectSubagentFromHostRecord(resolved);
        if (detected.isSubagent) {
          return { isSubagent: true, origin: detected.origin, source: "resolveAgent" };
        }
      } catch {
        /* fall through */
      } finally {
        timed.cleanup();
      }
    }

    // 3. Host `sessionController.list({}, signal)` inside `withoutInitiator`
    if (typeof controller.list === "function") {
      const timed = this.createTimedController(probeTimeoutMs);
      try {
        const rawList = await this.runWithoutInitiator(async () => {
          return await controller.list!({}, timed.controller.signal);
        });
        const items = Array.isArray(rawList)
          ? rawList
          : rawList && typeof rawList === "object" && Array.isArray((rawList as { readonly items?: unknown }).items)
            ? (rawList as { readonly items: readonly Record<string, unknown>[] }).items
            : [];
        for (const item of items) {
          if (!hostRecordMatchesSessionId(item, cleanId)) continue;
          const detected = detectSubagentFromHostRecord(item);
          if (detected.isSubagent) {
            return { isSubagent: true, origin: detected.origin, source: "sessionList" };
          }
        }
      } catch {
        /* fall through */
      } finally {
        timed.cleanup();
      }
    }

    return { isSubagent: false, origin: null, source: "none" };
  }

  presetExistsOnDisk(presetId: string): boolean {
    return presetExistsOnDisk(presetId);
  }

  async validateGeneralAgentPreset(
    rawPresetId?: string | null,
  ): Promise<
    | { readonly ok: true; readonly presetId: string }
    | {
        readonly ok: false;
        readonly code: "INVALID_AGENT_PRESET";
        readonly message: string;
        readonly availablePresets: readonly string[];
      }
  > {
    const requested =
      typeof rawPresetId === "string" && rawPresetId.trim().length > 0
        ? rawPresetId.trim()
        : "standard";

    const presets = this.getAgentPresets();
    const collectAvailable = async (): Promise<string[]> => {
      const found = new Set<string>();
      if (presets && typeof presets.list === "function") {
        try {
          const items = await presets.list();
          if (Array.isArray(items)) {
            for (const entry of items) {
              if (typeof entry === "string" && AGENT_PRESET_ID_RE.test(entry.trim())) {
                found.add(entry.trim());
              } else if (entry && typeof entry === "object") {
                const id = typeof entry.id === "string" ? entry.id.trim() : "";
                const name = typeof entry.name === "string" ? entry.name.trim() : "";
                if (AGENT_PRESET_ID_RE.test(id)) found.add(id);
                else if (AGENT_PRESET_ID_RE.test(name)) found.add(name);
              }
            }
          }
        } catch {
          /* fall through to disk scan */
        }
      }
      if (found.size === 0) {
        for (const p of listPresetsOnDisk()) found.add(p);
      }
      return [...found].sort();
    };

    if (!AGENT_PRESET_ID_RE.test(requested)) {
      const availablePresets = await collectAvailable();
      return {
        ok: false,
        code: "INVALID_AGENT_PRESET",
        message: `预设 ID「${requested}」格式不合法，必须匹配 /^[a-z0-9][a-z0-9-]{0,63}$/`,
        availablePresets,
      };
    }

    let existsInService: boolean | null = null;
    if (presets) {
      try {
        if (typeof presets.has === "function") {
          existsInService = Boolean(await presets.has(requested));
        } else if (typeof presets.get === "function") {
          existsInService = Boolean(await presets.get(requested));
        } else if (typeof presets.list === "function") {
          const items = await presets.list();
          existsInService =
            Array.isArray(items)
            && items.some((entry) => {
              if (typeof entry === "string") return entry.trim() === requested;
              if (entry && typeof entry === "object") {
                return entry.id === requested || entry.name === requested;
              }
              return false;
            });
        }
      } catch {
        existsInService = null;
      }
    }

    if (existsInService === true) {
      return { ok: true, presetId: requested };
    }
    if (existsInService === null && presetExistsOnDisk(requested)) {
      return { ok: true, presetId: requested };
    }

    const availablePresets = await collectAvailable();
    return {
      ok: false,
      code: "INVALID_AGENT_PRESET",
      message: `未找到可用的 Agent 预设「${requested}」，拒绝创建会话`,
      availablePresets,
    };
  }

  async renameSession(hostSessionId: string, newTitle: string): Promise<RenameSessionResult> {
    const cleanSessionId = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (!cleanSessionId) {
      return { ok: false, code: "INVALID_SESSION_ID", message: "缺少目标宿主会话 ID" };
    }
    const safeTitle = truncateUtf8Bytes(newTitle, MAX_TITLE_UTF8_BYTES);
    if (!safeTitle) {
      return { ok: false, code: "INVALID_TITLE", message: "新标题不能为空" };
    }
    if (this.disposed) {
      return { ok: false, code: "DISPATCHER_DISPOSED", message: "调度器已释放，无法改名" };
    }
    let hostRenamed = false;
    const controller = this.getSessionController();
    if (controller && typeof controller.rename === "function") {
      try {
        await this.runWithoutInitiator(async () => {
          await controller.rename!({ sessionId: cleanSessionId, title: safeTitle });
        });
        hostRenamed = true;
      } catch (err) {
        this.warn(`renameSession(${cleanSessionId}) host rename failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const updated = this.engine.upsertSession({
      host: "dsh",
      sessionId: cleanSessionId,
      title: safeTitle,
      skipAutoMatch: true,
    });
    if (!updated.ok) {
      return { ok: false, code: updated.code, message: updated.message };
    }
    return {
      ok: true,
      hostSessionId: cleanSessionId,
      title: safeTitle,
      hostRenamed,
    };
  }

  async spawnGeneralSession(params: SpawnGeneralSessionParams): Promise<SpawnGeneralSessionResult> {
    if (this.disposed) {
      return { ok: false, code: "DISPATCHER_DISPOSED", message: "调度器已释放，无法创建会话" };
    }
    const sessionController = this.getSessionController();
    if (!sessionController || typeof sessionController.create !== "function") {
      return {
        ok: false,
        code: "SESSION_CONTROLLER_UNAVAILABLE",
        message: "宿主未提供 sessionController.create，无法拉起原生 DSH 根会话",
      };
    }

    // 1. Hard preset whitelist validation (format + host service / disk bridge)
    const presetCheck = await this.validateGeneralAgentPreset(params.agentPreset);
    if (!presetCheck.ok) {
      return presetCheck;
    }
    const presetId = presetCheck.presetId;

    // 2. Validate explicit cwd (never silently create missing directory)
    const explicitCwd =
      typeof params.cwd === "string" && params.cwd.trim().length > 0 ? params.cwd.trim() : null;
    if (explicitCwd) {
      let isDir = false;
      try {
        isDir = existsSync(explicitCwd) && statSync(explicitCwd).isDirectory();
      } catch {
        isDir = false;
      }
      if (!isDir) {
        return {
          ok: false,
          code: "INVALID_CWD",
          message: `指定的工作目录不存在或不是目录：${explicitCwd}（系统不会静默新建目录）`,
        };
      }
    }

    // 3. Optional project resolution
    let canonicalProjectId: string | null = null;
    let projectFirstRoot: string | null = null;
    const projectLookup = (params.projectKey ?? params.projectId ?? "").trim();
    if (projectLookup) {
      const projRes = this.engine.getProjectDetail(projectLookup);
      if (!projRes.ok) {
        return { ok: false, code: projRes.code, message: projRes.message };
      }
      canonicalProjectId = projRes.data.project.projectId;
      projectFirstRoot = projRes.data.roots[0]?.path ?? projRes.data.project.rootPath ?? null;
    }

    // 4. Persist parent lineage (`parent_session_uid`) before child insert so FK is always satisfied
    let resolvedParentUid: string | null = null;
    const explicitParentUid =
      typeof params.parentSessionUid === "string" && params.parentSessionUid.trim().length > 0
        ? params.parentSessionUid.trim()
        : null;
    if (explicitParentUid) {
      const parentByUid = this.engine.getSessionByUid(explicitParentUid);
      if (parentByUid.ok && parentByUid.data) {
        resolvedParentUid = parentByUid.data.sessionUid;
      }
    }
    if (!resolvedParentUid) {
      const parentHostId =
        typeof params.parentHostSessionId === "string" && params.parentHostSessionId.trim().length > 0
          ? params.parentHostSessionId.trim()
          : null;
      if (parentHostId) {
        const existingParent = this.engine.getSessionByHostId("dsh", parentHostId);
        if (existingParent.ok && existingParent.data) {
          resolvedParentUid = existingParent.data.sessionUid;
        } else {
          const createdParent = this.engine.upsertSession({
            host: "dsh",
            sessionId: parentHostId,
            botId: params.parentBotId?.trim() || undefined,
            cwd: params.parentCwd?.trim() || undefined,
            status: "active",
          });
          if (!createdParent.ok) {
            return { ok: false, code: createdParent.code, message: createdParent.message };
          }
          resolvedParentUid = createdParent.data.sessionUid;
        }
      }
    }

    // 5. Select candidate cwd (`explicit > parentCwd > projectFirstRoot`) and enforce workspaceId XOR cwd
    const parentCwd =
      typeof params.parentCwd === "string" && params.parentCwd.trim().length > 0
        ? params.parentCwd.trim()
        : null;
    const candidateCwd = explicitCwd ?? parentCwd ?? projectFirstRoot ?? null;

    let resolvedWorkspaceId: string | null = null;
    let resolvedCwdForCreate: string | null = null;
    if (candidateCwd) {
      const wsReg = this.getWorkspaceRegistry();
      let resolveByPathThrew = false;
      if (wsReg && typeof wsReg.resolveByPath === "function") {
        try {
          const ws = await this.runWithoutInitiator(async () => await wsReg.resolveByPath!(candidateCwd));
          if (ws && typeof ws === "object" && typeof ws.id === "string" && ws.id.trim().length > 0) {
            resolvedWorkspaceId = ws.id.trim();
          }
        } catch {
          resolveByPathThrew = true;
        }
      }
      if (!resolvedWorkspaceId && !resolveByPathThrew && existsSync(candidateCwd)) {
        resolvedCwdForCreate = candidateCwd;
      }
    }

    const fallbackTitleFromPrompt =
      typeof params.initialPrompt === "string" && params.initialPrompt.trim().length > 0
        ? params.initialPrompt.trim().split(/\r?\n/)[0] ?? ""
        : "";
    const safeTitle =
      truncateUtf8Bytes(
        params.title?.trim() || fallbackTitleFromPrompt || "SuperFish 独立会话",
        MAX_TITLE_UTF8_BYTES,
      ) || "SuperFish 独立会话";

    const requestedBotId =
      typeof params.botId === "string" && params.botId.trim().length > 0 ? params.botId.trim() : undefined;

    // 6. Pre-mint hostSessionId & pre-upsert BEFORE `create()` to preserve lineage & avoid race
    const preMintedHostSessionId = `session-${randomUUID()}`;
    const preUpsert = this.engine.upsertSession({
      host: "dsh",
      sessionId: preMintedHostSessionId,
      parentSessionUid: resolvedParentUid,
      botId: requestedBotId,
      projectId: canonicalProjectId ?? undefined,
      title: safeTitle,
      cwd: candidateCwd,
      status: "active",
      skipAutoMatch: canonicalProjectId !== null,
    });
    if (!preUpsert.ok) {
      return { ok: false, code: preUpsert.code, message: preUpsert.message };
    }

    const createReq: Record<string, unknown> = {
      sessionId: preMintedHostSessionId,
      agentPreset: presetId,
    };
    if (resolvedWorkspaceId) {
      createReq.workspaceId = resolvedWorkspaceId;
    } else if (resolvedCwdForCreate) {
      createReq.cwd = resolvedCwdForCreate;
    }

    const timed = this.createTimedController(this.promptTimeoutMs);
    let createdRaw: DshSessionCreateResultLike | string | void;
    try {
      createdRaw = await this.runWithoutInitiator(async () => {
        return await sessionController.create!(createReq, timed.controller.signal);
      });
    } catch (err) {
      this.engine.upsertSession({
        host: "dsh",
        sessionId: preMintedHostSessionId,
        botId: preUpsert.data.botId,
        projectId: null,
        streamId: null,
        status: "closed",
        closeReason: "spawn_create_failed",
        skipAutoMatch: true,
      });
      const message = err instanceof Error ? err.message : String(err);
      this.warn(`spawnGeneralSession create() failed: ${message}`);
      return { ok: false, code: "SESSION_CREATE_FAILED", message };
    } finally {
      timed.cleanup();
    }

    const hostSessionId = extractCreatedHostSessionId(createdRaw) ?? preMintedHostSessionId;
    let finalSession = preUpsert.data;
    if (hostSessionId !== preMintedHostSessionId) {
      this.engine.upsertSession({
        host: "dsh",
        sessionId: preMintedHostSessionId,
        botId: preUpsert.data.botId,
        projectId: null,
        streamId: null,
        status: "closed",
        closeReason: "spawn_id_remapped",
        skipAutoMatch: true,
      });
      const actualUpsert = this.engine.upsertSession({
        host: "dsh",
        sessionId: hostSessionId,
        parentSessionUid: resolvedParentUid,
        botId: requestedBotId,
        projectId: canonicalProjectId ?? undefined,
        title: safeTitle,
        cwd: candidateCwd,
        status: "active",
        skipAutoMatch: canonicalProjectId !== null,
      });
      if (!actualUpsert.ok) {
        return { ok: false, code: actualUpsert.code, message: actualUpsert.message };
      }
      finalSession = actualUpsert.data;
    }

    // 7. Pin safe title (UTF-8 <= 80 bytes)
    if (typeof sessionController.rename === "function") {
      try {
        await this.runWithoutInitiator(async () => {
          await sessionController.rename!({ sessionId: hostSessionId, title: safeTitle });
        });
      } catch (err) {
        this.warn(`spawnGeneralSession rename(${hostSessionId}) ignored error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 8. Deliver initial prompt via queue mode
    let initialPromptDelivery: PromptSessionResult | undefined;
    if (typeof params.initialPrompt === "string" && params.initialPrompt.trim().length > 0) {
      initialPromptDelivery = await this.promptSession({
        hostSessionId,
        text: params.initialPrompt.trim(),
        mode: "queue",
      });
    }

    return {
      ok: true,
      sessionUid: finalSession.sessionUid,
      hostSessionId,
      parentSessionUid: finalSession.parentSessionUid,
      botId: finalSession.botId,
      projectId: finalSession.projectId,
      presetId,
      title: safeTitle,
      workspaceId: resolvedWorkspaceId,
      cwd: resolvedCwdForCreate ?? candidateCwd,
      ...(initialPromptDelivery ? { initialPromptDelivery } : {}),
    };
  }

  private async resolveAvailablePreset(
    role: ProjectMemberRole,
    explicitPresetId?: string | null,
  ): Promise<{ readonly presetId: string; readonly presetFallbackFrom: string | null }> {
    const requested =
      typeof explicitPresetId === "string" && explicitPresetId.trim().length > 0
        ? explicitPresetId.trim()
        : defaultPresetForProjectRole(role);

    if (requested === "standard") {
      return { presetId: "standard", presetFallbackFrom: null };
    }

    const presets = this.getAgentPresets();
    if (!presets) {
      return { presetId: requested, presetFallbackFrom: null };
    }

    try {
      if (typeof presets.has === "function") {
        const exists = await presets.has(requested);
        if (exists) return { presetId: requested, presetFallbackFrom: null };
        return { presetId: "standard", presetFallbackFrom: requested };
      }
      if (typeof presets.get === "function") {
        const found = await presets.get(requested);
        if (found) return { presetId: requested, presetFallbackFrom: null };
        return { presetId: "standard", presetFallbackFrom: requested };
      }
      if (typeof presets.list === "function") {
        const items = await presets.list();
        const found = Array.isArray(items)
          && items.some((entry) => {
            if (typeof entry === "string") return entry.trim() === requested;
            if (entry && typeof entry === "object") {
              return entry.id === requested || entry.name === requested;
            }
            return false;
          });
        if (found) return { presetId: requested, presetFallbackFrom: null };
        return { presetId: "standard", presetFallbackFrom: requested };
      }
    } catch {
      return { presetId: "standard", presetFallbackFrom: requested };
    }

    return { presetId: requested, presetFallbackFrom: null };
  }

  async promptSession(params: PromptSessionParams): Promise<PromptSessionResult> {
    const hostSessionId = typeof params.hostSessionId === "string" ? params.hostSessionId.trim() : "";
    const text = typeof params.text === "string" ? params.text.trim() : "";
    if (!hostSessionId) {
      return {
        ok: false,
        status: "failed",
        code: "INVALID_SESSION_ID",
        reason: "缺少目标宿主会话 ID",
        hostSessionId: "",
      };
    }
    if (!text) {
      return {
        ok: false,
        status: "failed",
        code: "EMPTY_PROMPT",
        reason: "投递消息正文不能为空",
        hostSessionId,
      };
    }
    if (this.disposed) {
      return {
        ok: false,
        status: "skipped",
        code: "DISPATCHER_DISPOSED",
        reason: "调度器已释放，停止投递",
        hostSessionId,
      };
    }

    // Hard DSH 0.3.0-alpha.1 pre-check: archived sessions silently block after cold restore!
    if (this.isSessionArchived(hostSessionId)) {
      return {
        ok: false,
        status: "failed",
        code: "SESSION_ARCHIVED",
        reason: "目标会话已归档，无法投递消息",
        hostSessionId,
      };
    }

    const controller = this.getSessionController();
    if (!controller || typeof controller.prompt !== "function") {
      return {
        ok: false,
        status: "skipped",
        code: "SESSION_CONTROLLER_UNAVAILABLE",
        reason: "宿主未提供 sessionController.prompt，暂无法自动投递消息",
        hostSessionId,
      };
    }

    const timeoutMs =
      typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
        ? params.timeoutMs
        : this.promptTimeoutMs;
    const requestId = `sf-${randomUUID()}`;
    const timed = this.createTimedController(timeoutMs);

    try {
      await this.runWithoutInitiator(async () => {
        await controller.prompt!(
          {
            requestId,
            sessionId: hostSessionId,
            mode: params.mode ?? "queue",
            content: [{ type: "text", text }],
          },
          timed.controller.signal,
        );
      });
      return {
        ok: true,
        status: "delivered",
        requestId,
        hostSessionId,
      };
    } catch (err) {
      const aborted = timed.controller.signal.aborted;
      const reason = err instanceof Error ? err.message : String(err);
      this.warn(`promptSession(${hostSessionId}) failed: ${reason}`);
      return {
        ok: false,
        status: "failed",
        code: aborted ? "PROMPT_TIMEOUT" : "PROMPT_FAILED",
        reason,
        requestId,
        hostSessionId,
      };
    } finally {
      timed.cleanup();
    }
  }

  /**
   * DSH splits accepted input into two delivery modes: `steer` injects into the next
   * step of a RUNNING turn (no queue strip, no extra turn), while `queue` appends a
   * later turn and is what an IDLE session needs to start working. The official DSH
   * client chooses `current.running ? "steer" : "queue"`; mirror that here so live
   * SuperFish messages do not pile up in the shell's message queue while the target
   * session is already working.
   */
  private async isHostSessionRunning(hostSessionId: string): Promise<boolean> {
    const cleanId = typeof hostSessionId === "string" ? hostSessionId.trim() : "";
    if (!cleanId) return false;
    const controller = this.getSessionController();
    if (!controller) return false;
    const probeTimeoutMs = Math.min(this.promptTimeoutMs, 3_000);

    if (typeof controller.resolveAgent === "function") {
      const timed = this.createTimedController(probeTimeoutMs);
      try {
        const resolved = await this.runWithoutInitiator(async () => {
          return await controller.resolveAgent!(cleanId, timed.controller.signal);
        });
        const rec = resolved && typeof resolved === "object" ? (resolved as Record<string, unknown>) : null;
        const agent = rec && rec.agent && typeof rec.agent === "object" ? (rec.agent as Record<string, unknown>) : null;
        const status = agent?.status ?? rec?.status;
        if (typeof status === "string") return status === "running";
        if (rec && typeof rec.running === "boolean") return rec.running;
      } catch {
        /* fall through to list */
      } finally {
        timed.cleanup();
      }
    }

    if (typeof controller.list === "function") {
      const timed = this.createTimedController(probeTimeoutMs);
      try {
        const rawList = await this.runWithoutInitiator(async () => {
          return await controller.list!({}, timed.controller.signal);
        });
        const items: readonly Record<string, unknown>[] = Array.isArray(rawList)
          ? (rawList as readonly Record<string, unknown>[])
          : rawList && typeof rawList === "object" && Array.isArray((rawList as { readonly items?: unknown }).items)
            ? ((rawList as { readonly items: readonly Record<string, unknown>[] }).items)
            : [];
        for (const item of items) {
          if (!item || typeof item !== "object") continue;
          if (!hostRecordMatchesSessionId(item, cleanId)) continue;
          const status = item.status ?? (item.agent && typeof item.agent === "object" ? (item.agent as Record<string, unknown>).status : undefined);
          if (item.running === true || status === "running") return true;
          if (item.running === false || status === "idle") return false;
        }
      } catch {
        /* fall through: unknown state is treated as idle so queue can start a turn */
      } finally {
        timed.cleanup();
      }
    }
    return false;
  }

  async spawnRoleSession(params: SpawnRoleSessionParams): Promise<SpawnRoleSessionResult> {
    if (this.disposed) {
      return { ok: false, code: "DISPATCHER_DISPOSED", message: "调度器已释放，无法创建会话" };
    }
    const sessionController = this.getSessionController();
    if (!sessionController || typeof sessionController.create !== "function") {
      return {
        ok: false,
        code: "SESSION_CONTROLLER_UNAVAILABLE",
        message: "宿主未提供 sessionController.create，无法拉起原生 DSH 会话",
      };
    }

    const projectLookup = (params.projectKey ?? params.projectId ?? "").trim();
    if (!projectLookup) {
      return { ok: false, code: "INVALID_PROJECT_KEY", message: "缺少项目标识" };
    }
    const projRes = this.engine.getProjectDetail(projectLookup);
    if (!projRes.ok) {
      return { ok: false, code: projRes.code, message: projRes.message };
    }
    const detail = projRes.data;
    const canonicalProjectId = detail.project.projectId;
    const normalizedStreamId = params.role === "pm" ? null : (params.streamId?.trim() || null);
    const streamObj = normalizedStreamId
      ? detail.streams.find((s) => s.streamId === normalizedStreamId) ?? null
      : null;

    // Resolve preset with hard role rule (`pm`/`leader` -> `super-agent-pm`, `worker` -> `standard`)
    const { presetId, presetFallbackFrom } = await this.resolveAvailablePreset(params.role, params.presetId);

    // Choose safe title (UTF-8 <= 80 bytes)
    const defaultTitle = streamObj
      ? `${detail.project.name} · ${streamObj.name} ${roleLabelZh(params.role)}`
      : `${detail.project.name} · ${roleLabelZh(params.role)}`;
    const safeTitle = truncateUtf8Bytes(params.title?.trim() || defaultTitle, MAX_TITLE_UTF8_BYTES) || "SuperFish 会话";

    // Select candidate cwd (explicit -> stream root -> first project root -> legacy rootPath)
    const explicitCwd =
      typeof params.cwd === "string" && params.cwd.trim().length > 0 ? params.cwd.trim() : null;
    const streamRootPath = normalizedStreamId
      ? (detail.roots.find((r) => r.streamId === normalizedStreamId)?.path ?? null)
      : null;
    const firstRootPath = detail.roots.length > 0 ? detail.roots[0]!.path : null;
    const candidateCwd: string | null =
      explicitCwd ?? streamRootPath ?? firstRootPath ?? detail.project.rootPath ?? null;

    // Strictly mutually exclusive `workspaceId` vs `cwd`
    let resolvedWorkspaceId: string | null = null;
    let resolvedCwdForCreate: string | null = null;
    if (candidateCwd) {
      const wsReg = this.getWorkspaceRegistry();
      let resolveByPathThrew = false;
      if (wsReg && typeof wsReg.resolveByPath === "function") {
        try {
          const ws = await this.runWithoutInitiator(async () => await wsReg.resolveByPath!(candidateCwd));
          if (ws && typeof ws === "object" && typeof ws.id === "string" && ws.id.trim().length > 0) {
            resolvedWorkspaceId = ws.id.trim();
          }
        } catch {
          resolveByPathThrew = true;
        }
      }
      if (!resolvedWorkspaceId && !resolveByPathThrew && existsSync(candidateCwd)) {
        resolvedCwdForCreate = candidateCwd;
      }
    }

    // Pre-mint hostSessionId & pre-upsert BEFORE `create()` to eliminate SessionRuntime 150ms race!
    const preMintedHostSessionId = `session-${randomUUID()}`;
    const preUpsert = this.engine.upsertSession({
      host: "dsh",
      sessionId: preMintedHostSessionId,
      botId: params.botId,
      projectId: canonicalProjectId,
      streamId: normalizedStreamId,
      title: safeTitle,
      cwd: candidateCwd,
      status: "active",
      skipAutoMatch: true,
    });
    if (!preUpsert.ok) {
      return { ok: false, code: preUpsert.code, message: preUpsert.message };
    }

    const createReq: Record<string, unknown> = {
      sessionId: preMintedHostSessionId,
      agentPreset: presetId,
    };
    if (resolvedWorkspaceId) {
      createReq.workspaceId = resolvedWorkspaceId;
    } else if (resolvedCwdForCreate) {
      createReq.cwd = resolvedCwdForCreate;
    }

    const timed = this.createTimedController(this.promptTimeoutMs);
    let createdRaw: DshSessionCreateResultLike | string | void;
    try {
      createdRaw = await this.runWithoutInitiator(async () => {
        return await sessionController.create!(createReq, timed.controller.signal);
      });
    } catch (err) {
      // Roll back pre-reserved session row (never bind to membership!)
      this.engine.upsertSession({
        host: "dsh",
        sessionId: preMintedHostSessionId,
        botId: params.botId,
        projectId: null,
        streamId: null,
        status: "closed",
        closeReason: "spawn_create_failed",
        skipAutoMatch: true,
      });
      const message = err instanceof Error ? err.message : String(err);
      this.warn(`spawnRoleSession create() failed: ${message}`);
      return { ok: false, code: "SESSION_CREATE_FAILED", message };
    } finally {
      timed.cleanup();
    }

    const hostSessionId = extractCreatedHostSessionId(createdRaw) ?? preMintedHostSessionId;
    let finalSessionUid = preUpsert.data.sessionUid;
    if (hostSessionId !== preMintedHostSessionId) {
      // Remap if host assigned a different ID
      this.engine.upsertSession({
        host: "dsh",
        sessionId: preMintedHostSessionId,
        botId: params.botId,
        projectId: null,
        streamId: null,
        status: "closed",
        closeReason: "spawn_id_remapped",
        skipAutoMatch: true,
      });
      const actualUpsert = this.engine.upsertSession({
        host: "dsh",
        sessionId: hostSessionId,
        botId: params.botId,
        projectId: canonicalProjectId,
        streamId: normalizedStreamId,
        title: safeTitle,
        cwd: candidateCwd,
        status: "active",
        skipAutoMatch: true,
      });
      if (!actualUpsert.ok) {
        return { ok: false, code: actualUpsert.code, message: actualUpsert.message };
      }
      finalSessionUid = actualUpsert.data.sessionUid;
    }

    // Pin user title safely (UTF-8 <= 80 bytes)
    if (typeof sessionController.rename === "function") {
      try {
        await this.runWithoutInitiator(async () => {
          await sessionController.rename!({ sessionId: hostSessionId, title: safeTitle });
        });
      } catch (err) {
        this.warn(`rename(${hostSessionId}) ignored error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Bind session to membership
    let boundMembershipId: string | null = params.membershipId?.trim() || null;
    if (boundMembershipId) {
      const bindRes = this.engine.bindMembershipSession(
        boundMembershipId,
        finalSessionUid,
        params.actorId ?? "steering-dispatcher",
      );
      if (!bindRes.ok) {
        this.warn(`bindMembershipSession(${boundMembershipId}) failed: ${bindRes.code} ${bindRes.message}`);
        return {
          ok: false,
          code: bindRes.code,
          message: bindRes.message,
        };
      }
      if (this.outbox && bindRes.effects.length > 0) {
        await this.outbox.flush(bindRes.effects);
      }
    } else if (params.bindToRole !== false) {
      const assignRes = this.engine.assignProjectRole({
        projectKey: canonicalProjectId,
        botId: params.botId,
        role: params.role,
        streamId: normalizedStreamId,
        sessionUid: finalSessionUid,
        presetId,
        title: safeTitle,
        assignedBy: params.actorId ?? "steering-dispatcher",
      });
      if (assignRes.ok) {
        boundMembershipId = assignRes.data.membershipId;
        if (this.outbox && assignRes.effects.length > 0) {
          await this.outbox.flush(assignRes.effects);
        }
      }
    }

    // Deliver optional initial prompt
    let initialPromptDelivery: PromptSessionResult | undefined;
    if (typeof params.initialPrompt === "string" && params.initialPrompt.trim().length > 0) {
      initialPromptDelivery = await this.promptSession({
        hostSessionId,
        text: params.initialPrompt.trim(),
        mode: "queue",
      });
    }

    return {
      ok: true,
      sessionUid: finalSessionUid,
      hostSessionId,
      membershipId: boundMembershipId,
      presetId,
      presetFallbackFrom,
      title: safeTitle,
      workspaceId: resolvedWorkspaceId,
      cwd: resolvedCwdForCreate,
      ...(initialPromptDelivery ? { initialPromptDelivery } : {}),
    };
  }

  async dispatchSteeringMessage(params: {
    readonly roomId: string;
    readonly messageId: string;
    readonly projectId: string | null;
  }): Promise<DispatchSteeringResult> {
    if (this.disposed) {
      return {
        messageId: params.messageId,
        status: "skipped",
        blockedByHopLimit: false,
        nextHop: 0,
        targets: [],
        reason: "dispatcher_disposed",
      };
    }

    const msgRes = this.engine.getRoomMessage(params.messageId);
    if (!msgRes.ok || !msgRes.data) {
      return {
        messageId: params.messageId,
        status: "skipped",
        blockedByHopLimit: false,
        nextHop: 0,
        targets: [],
        reason: "message_not_found",
      };
    }
    const msg = msgRes.data;

    let projectId = params.projectId;
    if (!projectId) {
      const roomRes = this.engine.getRoomById(msg.roomId);
      projectId = roomRes.ok && roomRes.data ? roomRes.data.projectId : null;
    }
    if (!projectId) {
      return {
        messageId: msg.messageId,
        status: "recorded",
        blockedByHopLimit: false,
        nextHop: msg.hopCount,
        targets: [],
        reason: "room_not_bound_to_project",
      };
    }

    const projRes = this.engine.getProjectDetail(projectId);
    if (!projRes.ok) {
      return {
        messageId: msg.messageId,
        status: "failed",
        blockedByHopLimit: false,
        nextHop: msg.hopCount,
        targets: [],
        reason: projRes.message,
      };
    }
    const detail = projRes.data;
    const memRes = this.engine.listProjectMemberships(detail.project.projectId);
    const memberships = memRes.ok ? memRes.data : (detail.memberships ?? []);

    const rawSenderOrigin =
      msg.deliveryDetail && typeof msg.deliveryDetail.senderOrigin === "string"
        ? msg.deliveryDetail.senderOrigin.trim().toLowerCase()
        : undefined;
    const senderKind: "human" | "bot" | "system" =
      rawSenderOrigin === "system"
        ? "system"
        : rawSenderOrigin === "bot" || msg.botId || msg.sessionUid || msg.hopCount > 0
          ? "bot"
          : rawSenderOrigin === "human_owner"
            ? "human"
            : msg.actor.trim() === "owner" || /^human:/i.test(msg.actor.trim())
              ? "human"
              : "system";

    // Secondary defense-in-depth full-room SQL hop recomputation (ZERO LIMIT 50 window!)
    let effectiveHop = msg.hopCount;
    if (senderKind !== "human") {
      const statsRes = this.engine.getRoomSteeringHopStats(msg.roomId, msg.threadId, msg.messageId);
      if (statsRes.ok) {
        const hopCheck = computeHopFromStats(statsRes.data, msg.hopCount, MAX_STEERING_HOPS);
        effectiveHop = Math.max(msg.hopCount, hopCheck.effectiveHop);
      }
    }

    const resolution = resolveSteeringRecipients({
      senderKind,
      senderBotId: msg.botId,
      senderSessionUid: msg.sessionUid,
      explicitMentions: msg.mentions,
      body: msg.body,
      hopCount: effectiveHop,
      memberships,
      streams: detail.streams,
      maxHops: MAX_STEERING_HOPS,
    });

    const effectiveThreadId = msg.threadId || msg.messageId;

    // Hard hop circuit-breaker
    if (resolution.blockedByHopLimit) {
      this.engine.updateRoomMessageDelivery(msg.messageId, "skipped", {
        reason: resolution.reason,
        blockedByHopLimit: true,
        hopCount: effectiveHop,
        nextHop: resolution.nextHop,
        threadId: effectiveThreadId,
        targets: [],
        dispatchedAt: nowIso(),
      });
      return {
        messageId: msg.messageId,
        status: "skipped",
        blockedByHopLimit: true,
        nextHop: resolution.nextHop,
        targets: [],
        reason: resolution.reason,
      };
    }

    if (resolution.targets.length === 0) {
      const emptyStatus: RoomMessageDeliveryStatus =
        resolution.mentions.includes("none") || senderKind !== "human" ? "recorded" : "skipped";
      this.engine.updateRoomMessageDelivery(msg.messageId, emptyStatus, {
        reason: resolution.reason,
        blockedByHopLimit: false,
        hopCount: effectiveHop,
        nextHop: resolution.nextHop,
        threadId: effectiveThreadId,
        targets: [],
        dispatchedAt: nowIso(),
      });
      return {
        messageId: msg.messageId,
        status: emptyStatus,
        blockedByHopLimit: false,
        nextHop: resolution.nextHop,
        targets: [],
        reason: resolution.reason,
      };
    }

    const promptText = [
      `[SuperFish 项目推进小组消息]`,
      `项目：${detail.project.name}（${detail.project.key}）`,
      `推进小组房间：${msg.roomId}｜讨论串 threadId：${effectiveThreadId}｜当前跳数：${effectiveHop}/${MAX_STEERING_HOPS}`,
      `发送人：${msg.actor}（${msg.kind}）`,
      `正文：`,
      msg.body,
      ...(msg.attachments.length > 0
        ? [`〔附件：图片×${msg.attachments.length}，请在 SuperFish「项目推进小组」查看〕`]
        : []),
      ``,
      `操作指引：如需回复，请调用 superfish_post_steering 并携带相同的 threadId="${effectiveThreadId}"；仅在确需下游岗位介入时使用 @ 点名，切勿无故循环点名。`,
    ].join("\n");

    const sessionController = this.getSessionController();
    const receipts: TargetDispatchReceipt[] = [];

    for (const target of resolution.targets) {
      let hostSessionId = target.hostSessionId;
      let autoSpawned = false;

      if (!hostSessionId) {
        if (sessionController && typeof sessionController.create === "function") {
          const roleTitle =
            target.role === "pm"
              ? `${detail.project.name} · 项目经理 · ${target.botName}`
              : target.streamName
                ? `${detail.project.name} · ${target.streamName}负责人 · ${target.botName}`
                : `${detail.project.name} · ${roleLabelZh(target.role)} · ${target.botName}`;
          const spawned = await this.spawnRoleSession({
            projectId: detail.project.projectId,
            botId: target.botId,
            role: target.role,
            streamId: target.streamId,
            membershipId: target.membershipId,
            presetId: target.presetId,
            title: roleTitle,
            actorId: "steering-dispatcher",
          });
          if (!spawned.ok) {
            receipts.push({
              membershipId: target.membershipId,
              botId: target.botId,
              botName: target.botName,
              role: target.role,
              hostSessionId: null,
              autoSpawned: false,
              status: "failed",
              code: spawned.code,
              reason: spawned.message,
            });
            continue;
          }
          hostSessionId = spawned.hostSessionId;
          autoSpawned = true;
        } else {
          receipts.push({
            membershipId: target.membershipId,
            botId: target.botId,
            botName: target.botName,
            role: target.role,
            hostSessionId: null,
            autoSpawned: false,
            status: "skipped",
            code: "NO_HOST_SESSION",
            reason: "no_host_session_and_no_controller",
          });
          continue;
        }
      }

      const deliveryMode: "queue" | "steer" = (await this.isHostSessionRunning(hostSessionId)) ? "steer" : "queue";
      const delivered = await this.promptSession({
        hostSessionId,
        text: promptText,
        mode: deliveryMode,
      });
      receipts.push({
        membershipId: target.membershipId,
        botId: target.botId,
        botName: target.botName,
        role: target.role,
        hostSessionId,
        autoSpawned,
        status: delivered.status,
        ...(delivered.ok ? { requestId: delivered.requestId } : { code: delivered.code, reason: delivered.reason }),
      });
    }

    const deliveredCount = receipts.filter((r) => r.status === "delivered").length;
    const failedCount = receipts.filter((r) => r.status === "failed").length;
    let finalStatus: RoomMessageDeliveryStatus;
    if (deliveredCount === receipts.length) {
      finalStatus = "delivered";
    } else if (deliveredCount > 0) {
      finalStatus = "partial";
    } else if (failedCount > 0) {
      finalStatus = "failed";
    } else {
      finalStatus = "skipped";
    }

    this.engine.updateRoomMessageDelivery(msg.messageId, finalStatus, {
      targets: receipts,
      nextHop: resolution.nextHop,
      hopCount: effectiveHop,
      threadId: effectiveThreadId,
      blockedByHopLimit: false,
      dispatchedAt: nowIso(),
    });

    return {
      messageId: msg.messageId,
      status: finalStatus,
      blockedByHopLimit: false,
      nextHop: resolution.nextHop,
      targets: receipts,
      reason: finalStatus === "delivered" ? null : receipts.map((r) => r.reason).filter(Boolean).join("；") || null,
    };
  }

  async notifyEscalatedTicket(params: {
    readonly ticketId: string;
    readonly projectId: string | null;
    readonly target: "pm" | "human";
  }): Promise<NotifyEscalatedTicketResult> {
    if (this.disposed) {
      return { ok: false, status: "skipped", code: "DISPATCHER_DISPOSED", reason: "调度器已释放" };
    }
    if (params.target !== "pm") {
      return { ok: true, status: "skipped", reason: "target_is_human" };
    }
    if (!params.projectId) {
      return { ok: false, status: "skipped", code: "MISSING_PROJECT", reason: "工单未关联项目" };
    }

    const ticketRes = this.engine.getQuestionTicket(params.ticketId);
    if (!ticketRes.ok) {
      return { ok: false, status: "failed", code: ticketRes.code, reason: ticketRes.message };
    }
    const ticket = ticketRes.data;

    const projRes = this.engine.getProjectDetail(params.projectId);
    if (!projRes.ok) {
      return { ok: false, status: "failed", code: projRes.code, reason: projRes.message };
    }
    const detail = projRes.data;
    const memRes = this.engine.listProjectMemberships(detail.project.projectId);
    const memberships = memRes.ok ? memRes.data : (detail.memberships ?? []);
    const pmMember = memberships.find((m) => m.role === "pm" && m.status === "active") ?? null;

    if (!pmMember) {
      return { ok: false, status: "skipped", code: "NO_ACTIVE_PM", reason: "项目尚未指派活跃项目经理（PM）" };
    }

    const questionLines = ticket.questions.map((q) => `- [${q.id}] ${q.question}`).join("\n");
    const promptText = [
      `[SuperFish 升级工单 · 待项目经理（PM）处理]`,
      `项目：${detail.project.name}（${detail.project.key}）｜工单号：${ticket.ticketId}`,
      ...(ticket.streamName ? [`来源工作线：${ticket.streamName}`] : []),
      ...(ticket.sourceBotName ? [`提问成员：${ticket.sourceBotName}`] : []),
      `待决问题：`,
      questionLines,
      ...(ticket.leaderContext ? [`负责人背景说明：${ticket.leaderContext}`] : []),
      ...(ticket.recommendation ? [`负责人建议方案：${ticket.recommendation}`] : []),
      ``,
      `操作指引：若您可直接裁决，请调用 superfish_answer_question(ticketId="${ticket.ticketId}", ...)；若涉及项目总目标或需人类所有者最终拍板，请调用 superfish_escalate_question(ticketId="${ticket.ticketId}", target="human", ...)。`,
    ].join("\n");

    let hostSessionId = pmMember.hostSessionId;
    if (!hostSessionId) {
      const controller = this.getSessionController();
      if (controller && typeof controller.create === "function") {
        const spawned = await this.spawnRoleSession({
          projectId: detail.project.projectId,
          botId: pmMember.botId,
          role: "pm",
          membershipId: pmMember.membershipId,
          presetId: pmMember.presetId,
          title: `${detail.project.name} · 项目经理 · ${pmMember.botName}`,
          actorId: "steering-dispatcher",
        });
        if (!spawned.ok) {
          return { ok: false, status: "failed", code: spawned.code, reason: spawned.message, hostSessionId: null };
        }
        hostSessionId = spawned.hostSessionId;
      } else {
        return {
          ok: false,
          status: "skipped",
          code: "PM_NO_SESSION",
          reason: "PM 岗位尚未绑定会话且宿主无 sessionController",
          hostSessionId: null,
        };
      }
    }

    const deliveryMode: "queue" | "steer" = (await this.isHostSessionRunning(hostSessionId)) ? "steer" : "queue";
    const delivered = await this.promptSession({
      hostSessionId,
      text: promptText,
      mode: deliveryMode,
    });
    return {
      ok: delivered.ok,
      status: delivered.status,
      ...(delivered.ok ? {} : { code: delivered.code, reason: delivered.reason }),
      hostSessionId,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const ctrl of [...this.activeControllers]) {
      try {
        ctrl.abort(new Error("SteeringDispatcher disposed"));
      } catch {
        /* ignore */
      }
    }
    this.activeControllers.clear();
  }
}
