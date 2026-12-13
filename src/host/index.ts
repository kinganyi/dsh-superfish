/**
 * SuperFish v2.3 DSH 0.3.0-alpha.1 Host Plugin Entrypoint (`lib/index.js`).
 *
 * Hard Cordis 4.x lifecycle contracts:
 *  - `apply(ctx, config)` MUST return `undefined` (void).
 *  - Narrow top-level `inject` (`agents`, `sessions`, `tools`, `userQuestions`) so headless
 *    hosts without `webServer` / `skills` / `actionCards` / `llm` never block startup;
 *    optional services mount progressively via `ctx.inject([...], ...)`.
 *  - `createToolsEngineProxy(engine)` physically isolates `EngineForTools` at runtime.
 *  - ALL teardown (routes, SessionRuntime, agent scope guards, outbox, SQLite connections, DirLock)
 *    is registered via `ctx.effect()`.
 *  - `applyForTest()` is exported separately for deterministic in-process tests.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  AiTaskWorker,
  type DshAgentDefaultModelLike,
  type DshAgentsRuntimeLike,
  type DshLlmRuntimeLike,
} from "../app/ai-task-worker.ts";
import { AnalysisRunner } from "../app/analysis-runner.ts";
import { EffectsOutbox } from "../app/effects-outbox.ts";
import { SessionRuntime } from "../app/session-runtime.ts";
import {
  SteeringDispatcher,
  type DshAgentPresetsLike,
  type DshSessionControllerFullLike,
  type DshWorkspaceRegistryFullLike,
} from "../app/steering-dispatcher.ts";
import {
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  SuperfishEngine,
  type EngineForPanel,
  type EngineForRuntime,
  type EngineForWorker,
} from "../domain/engine.ts";
import { DirLockError } from "../storage/dir-lock.ts";
import { SqliteStorage } from "../storage/sqlite-storage.ts";
import { installAgentScopeGuards } from "./agent-scope-guard.ts";
import { ChannelNotifier } from "./channel-notifier.ts";
import { ExternalExecutorRunner } from "./external-executor-runner.ts";
import { installL1ActionCards } from "./l1-action-cards.ts";
import { installProjectRoleContext } from "./project-role-context.ts";
import { installQuestionWaterfall, type QuestionRouterController } from "./question-waterfall.ts";
import {
  installSharedMemoryContext,
  type SharedMemoryInjectionMode,
} from "./shared-memory-context.ts";
import { installSuperfishSkillsProvider } from "./skills-provider.ts";
import { installSteeringTools } from "./steering-tools.ts";
import { safeService, type CordisDisposerLike, type HostContextLike } from "./host-ctx.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  installPanelRoutes,
  type PanelRequestHandler,
} from "./panel-routes.ts";

export { runEtlFromFrozen, type EtlOptions, type EtlReceipt } from "../storage/etl-from-frozen.ts";
export {
  VersionedFileStore,
  OptimisticLockError,
  PathSecurityError,
} from "../storage/versioned-file-store.ts";
export { openSqlite, backupSqlite } from "../storage/sqlite-engine.ts";
export {
  SuperfishEngine,
  createToolsEngineProxy,
  ENGINE_FOR_TOOLS_METHODS,
  type EngineForTools,
  type EngineForPanel,
  type EngineForRuntime,
  type EngineForWorker,
} from "../domain/engine.ts";
export { measureAll, type TimelineTaskInput, type TimelineMeasure } from "../domain/timeline.ts";
export {
  evaluateWriteScope,
  detectScopeOverlaps,
  isWriteToolName,
  extractTargetPathsFromArgs,
} from "../domain/presence-scope.ts";
export { computeLineDiff, matchProjectByCwd, normalizePathString, computeHonestProgress } from "../domain/projects.ts";
export { SessionRuntime, SESSION_EVENT_WHITELIST } from "../app/session-runtime.ts";
export { installAgentScopeGuards } from "./agent-scope-guard.ts";
export {
  installSuperfishSkillsProvider,
  SUPERFISH_SKILL_PROVIDER_NAME,
  VALID_SKILL_NAME_RE,
} from "./skills-provider.ts";
export { parseFunctionPackage, serializeFunctionPackage, renderFunctionAsSkillMarkdown, planDynamicDelegation } from "../domain/bots-functions.ts";
export { tokenize, ftsTerms, tokensColumn, buildMatchPlan, passesCoverageFilter } from "../domain/search-provenance.ts";
export { parseVaultMarkdown, buildKvCacheSafePrompt } from "../domain/vault-push.ts";
export {
  resolveMemoryScope,
  type InjectContextMode,
  type MemoryScopeKind,
  type ResolveMemoryScopeInput,
  type ResolveMemoryScopeResult,
} from "../domain/memory-scope.ts";
export {
  installSharedMemoryContext,
  SHARED_MEMORY_CONTEXT_NAME,
  SHARED_MEMORY_CONTEXT_ORDER,
  type SharedMemoryInjectionMode,
  type InstallSharedMemoryContextOptions,
} from "./shared-memory-context.ts";
export {
  installProjectRoleContext,
  PROJECT_ROLE_CONTEXT_NAME,
  PROJECT_ROLE_CONTEXT_ORDER,
  type InstallProjectRoleContextOptions,
} from "./project-role-context.ts";
export {
  SteeringDispatcher,
  truncateUtf8Bytes,
  presetExistsOnDisk,
  resolveAgentPresetsDir,
  listPresetsOnDisk,
  AGENT_PRESET_ID_RE,
  type DshSessionControllerFullLike,
  type DshWorkspaceRegistryFullLike,
  type DshAgentPresetsLike,
  type DshAgentsInitiatorLike,
  type SteeringDispatcherOptions,
  type SpawnRoleSessionParams,
  type SpawnRoleSessionResult,
  type SpawnGeneralSessionParams,
  type SpawnGeneralSessionResult,
  type RenameSessionResult,
  type PromptSessionParams,
  type PromptSessionResult,
  type DispatchSteeringResult,
  type NotifyEscalatedTicketResult,
} from "../app/steering-dispatcher.ts";
export {
  MAX_STEERING_HOPS,
  defaultPresetForProjectRole,
  isHumanResetMessage,
  computeEffectiveBotHop,
  computeHopFromStats,
  resolveCallerProjectRole,
  parseSteeringMentions,
  resolveSteeringRecipients,
  resolveEscalationChain,
  assertRoleCanPerformGovernance,
} from "../domain/project-governance.ts";
export { buildGovernanceToolDefinitions, type GovernanceToolsDeps } from "./governance-tools.ts";
export { buildSessionToolDefinitions, type SessionToolsDeps } from "./session-tools.ts";
export {
  ChannelNotifier,
  formatNotificationBody,
  type ChannelAdapter,
  type ChannelDispatchRequest,
  type ChannelDispatchResult,
  type ChannelNotifierEngineLike,
  type ChannelNotifierOptions,
  type ChannelSendRequest,
  type ChannelSendResult,
  type FetchLike,
  type NotificationStyle,
} from "./channel-notifier.ts";
export { buildNotifyToolDefinitions, type NotifyToolsDeps } from "./notify-tools.ts";
export { runBackgroundPreflight, buildHumanStoryCard, distillEditPreference, parseJudgeVerdict } from "../domain/decision-evolution.ts";
export { AiTaskWorker } from "../app/ai-task-worker.ts";
export { AnalysisRunner } from "../app/analysis-runner.ts";
export { installL1ActionCards, SUPERFISH_DECISION_ACTION } from "./l1-action-cards.ts";
export { installQuestionWaterfall, QuestionRouterController } from "./question-waterfall.ts";
export { installSteeringTools, buildSteeringToolDefinitions, resolveTrustedToolActor } from "./steering-tools.ts";
export { ExternalExecutorRunner, buildSanitizedEnv } from "./external-executor-runner.ts";
export { evaluateSixLayerPolicy, validateExecutorCommand, HUMAN_GATED_CAPABILITIES } from "../domain/executors-policy.ts";
export { FLAGSHIP_PM_FUNCTION_PACKAGE, DEFAULT_EXECUTOR_SEEDS } from "../domain/flagship-preset.ts";
export { SqliteStorage } from "../storage/sqlite-storage.ts";
export { DirLock, DirLockError } from "../storage/dir-lock.ts";
export { verifyEventChain, computeEventHash, canonicalJson, GENESIS_HASH } from "../domain/events-hashchain.ts";
export { contentHash, bodyHash, normalizeText, verifyHashCaliber } from "../domain/hashing.ts";
export { parseSafeSubpath, createPanelRequestHandler, isVerifiedHumanOwner } from "./panel-routes.ts";
export { listToolsSafe, hasToolSafe } from "./tool-presence.ts";

export const name = "dsh-superfish";

/**
 * Narrow required host services; optional services (`webServer`, `skills`, `actionCards`, `llm`,
 * `agentDefaultModel`) attach progressively via `ctx.inject([...], ...)` when available.
 */
export const inject = [
  "agents",
  "sessions",
  "tools",
  "userQuestions",
] as const;

export interface SuperfishPluginConfig {
  readonly dataDir?: string;
  readonly mode?: "unified" | "readonly";
  readonly flagshipBotName?: string;
  readonly panelApiPrefix?: string;
  readonly aiWorkerEnabled?: boolean;
  readonly quietMode?: boolean;
  readonly sessionBatchDelayMs?: number;
  readonly pendingQuestionTimeoutMs?: number;
  readonly allowUnauthenticatedLocalOwner?: boolean;
  readonly sharedMemoryInjection?: SharedMemoryInjectionMode;
  readonly sharedMemoryMaxItems?: number;
}

export interface SuperfishRuntimeHandle {
  readonly dataDir: string;
  readonly engine: SuperfishEngine;
  readonly outbox: EffectsOutbox;
  readonly sessionRuntime: SessionRuntime;
  readonly steeringDispatcher: SteeringDispatcher;
  readonly aiWorker: AiTaskWorker;
  readonly analysisRunner: AnalysisRunner;
  readonly executorRunner: ExternalExecutorRunner;
  readonly channelNotifier: ChannelNotifier;
  readonly questionRouter: QuestionRouterController;
  readonly panelHandler: PanelRequestHandler;
  readonly toolRegistrationErrors: readonly string[];
  dispose(): void;
}

export interface DshSessionListItemLike {
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly blank?: boolean;
  readonly origin?: string;
  readonly running?: boolean;
  readonly projections?: {
    readonly values?: {
      readonly title?: string | null;
    };
  };
}

export interface DshSessionControllerLike {
  list?(
    filter?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly items?: readonly DshSessionListItemLike[] } | readonly DshSessionListItemLike[]>;
}

export interface DshWorkspaceRegistryLike {
  readonly archivedSessionIds?: readonly string[];
}

export interface SyncHostSessionsResult {
  readonly synced: number;
  readonly skippedArchived: number;
  readonly skippedSubagentOrBlank: number;
}

/**
 * Synchronizes existing unarchived normal DSH primary sessions into SuperFish (read-only on DSH,
 * never wakes agents). Excludes blank, subagent, side, and archived sessions to match the DSH sidebar.
 */
export async function syncExistingHostSessions(
  ctx: HostContextLike,
  engine: Pick<EngineForRuntime, "upsertSession">,
  signal?: AbortSignal,
): Promise<SyncHostSessionsResult> {
  const sessionController = safeService<DshSessionControllerLike>(ctx, "sessionController");
  if (!sessionController || typeof sessionController.list !== "function") {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
  }
  const workspaceRegistry = safeService<DshWorkspaceRegistryLike>(ctx, "workspaceRegistry");
  const archivedSet = new Set(
    Array.isArray(workspaceRegistry?.archivedSessionIds)
      ? workspaceRegistry.archivedSessionIds.map((id) => String(id))
      : [],
  );

  let rawRes: { readonly items?: readonly DshSessionListItemLike[] } | readonly DshSessionListItemLike[];
  try {
    rawRes = await sessionController.list({}, signal);
  } catch {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
  }
  if (signal?.aborted) {
    return { synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 };
  }

  const items: readonly DshSessionListItemLike[] = Array.isArray(rawRes)
    ? rawRes
    : rawRes && typeof rawRes === "object" && "items" in rawRes && Array.isArray(rawRes.items)
      ? rawRes.items
      : [];

  let synced = 0;
  let skippedArchived = 0;
  let skippedSubagentOrBlank = 0;

  for (const item of items) {
    if (signal?.aborted) break;
    if (!item || typeof item !== "object") continue;
    const sid = typeof item.sessionId === "string" ? item.sessionId.trim() : "";
    if (!sid) continue;
    if (item.blank === true || item.origin === "subagent" || item.origin === "side") {
      skippedSubagentOrBlank += 1;
      continue;
    }
    if (archivedSet.has(sid)) {
      skippedArchived += 1;
      continue;
    }
    const rawTitle = item.projections?.values?.title;
    const title = typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle.trim() : undefined;
    const cwd = typeof item.cwd === "string" && item.cwd.trim().length > 0 ? item.cwd.trim() : undefined;
    const res = engine.upsertSession({
      host: "dsh",
      sessionId: sid,
      cwd,
      title,
      status: item.running ? "active" : "idle",
    });
    if (res.ok) synced += 1;
  }

  return { synced, skippedArchived, skippedSubagentOrBlank };
}

/**
 * Resolves the canonical SuperFish data directory without splitting across junctioned home paths:
 *  1. explicit `config.dataDir`
 *  2. `process.env.SUPERFISH_DATA_DIR`
 *  3. `process.env.DSH_HOME` -> `join(dirname(resolve(DSH_HOME)), ".dsh-data", "superfish")`
 *  4. `realpathSync(join(homedir(), ".dsh"))` -> `join(dirname(realDshDir), ".dsh-data", "superfish")`
 *     (automatically follows `~/.dsh` NTFS junction to the real DSH root parent)
 *  5. fallback `join(homedir(), ".dsh-data", "superfish")`
 */
export function resolveDefaultDataDir(explicit?: string): string {
  if (typeof explicit === "string" && explicit.trim().length > 0) {
    return resolve(explicit);
  }
  const envDir = process.env.SUPERFISH_DATA_DIR;
  if (typeof envDir === "string" && envDir.trim().length > 0) {
    return resolve(envDir);
  }
  const dshHome = process.env.DSH_HOME;
  if (typeof dshHome === "string" && dshHome.trim().length > 0) {
    const parent = dirname(resolve(dshHome));
    return join(parent, ".dsh-data", "superfish");
  }
  try {
    const realDshDir = realpathSync(join(homedir(), ".dsh"));
    if (realDshDir) {
      return join(dirname(realDshDir), ".dsh-data", "superfish");
    }
  } catch {
    // `~/.dsh` absent or unreadable; fall back to homedir
  }
  return join(homedir(), ".dsh-data", "superfish");
}

function disposeCordisHandle(handle: CordisDisposerLike): void {
  if (typeof handle === "function") {
    handle();
  } else if (handle && typeof handle === "object" && typeof handle.dispose === "function") {
    handle.dispose();
  }
}

function mountOptionalService(
  ctx: HostContextLike,
  serviceName: string,
  mount: (targetCtx: HostContextLike) => () => void,
  isDisposed: () => boolean,
): () => void {
  let activeCleanup: (() => void) | null = null;
  let injectHandle: CordisDisposerLike = undefined;

  const runCleanup = (): void => {
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      try {
        fn();
      } catch {
        /* ignore */
      }
    }
  };

  if (typeof ctx.inject === "function") {
    injectHandle = ctx.inject([serviceName], (subCtx: HostContextLike) => {
      if (isDisposed()) return;
      runCleanup();
      activeCleanup = mount(subCtx);
      if (typeof subCtx.effect === "function") {
        subCtx.effect(() => () => {
          runCleanup();
        });
      }
      return () => {
        runCleanup();
      };
    });
  } else if (safeService(ctx, serviceName) !== null) {
    activeCleanup = mount(ctx);
  }

  return () => {
    runCleanup();
    if (injectHandle) {
      const h = injectHandle;
      injectHandle = undefined;
      try {
        disposeCordisHandle(h);
      } catch {
        /* ignore */
      }
    }
  };
}

function bootRuntime(
  ctx: HostContextLike,
  config: SuperfishPluginConfig = {},
  defaultAllowLocalOwner: boolean = false,
): SuperfishRuntimeHandle {
  const dataDir = resolveDefaultDataDir(config.dataDir);
  const prefix = config.panelApiPrefix ?? DEFAULT_PANEL_API_PREFIX;
  const allowUnauthenticatedLocalOwner =
    config.allowUnauthenticatedLocalOwner ?? defaultAllowLocalOwner;

  let storage: SqliteStorage;
  try {
    storage = SqliteStorage.open({ dataDir });
  } catch (err) {
    if (err instanceof DirLockError) {
      const holderPid = err.holder?.pid ?? "未知";
      const holderHost = err.holder?.host ?? "未知";
      const holderAt = err.holder?.acquiredAt ?? "未知";
      const hint =
        `[dsh-superfish] 数据目录锁冲突（${dataDir}）：当前被另一进程占用（PID=${String(holderPid)}，主机=${holderHost}，加锁时间=${holderAt}）。`
        + `请先关闭占用该目录的其他 DSH / 预览进程，避免双进程并发写库损坏数据。`;
      if (typeof ctx.logger?.error === "function") {
        ctx.logger.error(hint);
      } else {
        console.error(hint);
      }
    }
    throw err;
  }

  let disposed = false;
  const isDisposed = (): boolean => disposed;

  const engine = new SuperfishEngine(storage);
  const outbox = new EffectsOutbox();
  const panelEngine: EngineForPanel = engine;
  const runtimeEngine: EngineForRuntime = engine;
  const workerEngine: EngineForWorker = engine;
  const toolsEngineProxy = createToolsEngineProxy(engine);

  const sessionRuntime = new SessionRuntime({
    engine: runtimeEngine,
    outbox,
    batchDelayMs: config.sessionBatchDelayMs,
  });

  // Dynamic service holders so `AiTaskWorker` works seamlessly whether `llm` / `agentDefaultModel`
  // are present synchronously at boot or injected lazily via `ctx.inject(...)`.
  let liveLlm: DshLlmRuntimeLike | null = safeService<DshLlmRuntimeLike>(ctx, "llm");
  let liveDefaultModel: DshAgentDefaultModelLike | null = safeService<DshAgentDefaultModelLike>(ctx, "agentDefaultModel");
  const agentsSvc = safeService<DshAgentsRuntimeLike>(ctx, "agents");

  const dynamicLlm: DshLlmRuntimeLike = {
    get stream() {
      return typeof liveLlm?.stream === "function" ? liveLlm.stream.bind(liveLlm) : undefined;
    },
    get listProviders() {
      return typeof liveLlm?.listProviders === "function" ? liveLlm.listProviders.bind(liveLlm) : undefined;
    },
    get listModels() {
      return typeof liveLlm?.listModels === "function" ? liveLlm.listModels.bind(liveLlm) : undefined;
    },
    get withoutInitiator() {
      return typeof liveLlm?.withoutInitiator === "function" ? liveLlm.withoutInitiator.bind(liveLlm) : undefined;
    },
  };

  const dynamicDefaultModel: DshAgentDefaultModelLike = {
    get currentSelection() {
      return typeof liveDefaultModel?.currentSelection === "function"
        ? liveDefaultModel.currentSelection.bind(liveDefaultModel)
        : undefined;
    },
  };

  const aiWorker = new AiTaskWorker({
    engine: workerEngine,
    llm: dynamicLlm,
    agents: agentsSvc,
    agentDefaultModel: dynamicDefaultModel,
    outbox,
  });

  const analysisRunner = new AnalysisRunner({
    engine: workerEngine,
    llm: dynamicLlm,
    agents: agentsSvc,
    agentDefaultModel: dynamicDefaultModel,
    outbox,
  });
  // Reap any orphaned `running` batches left behind by a prior host exit
  analysisRunner.reapStaleRunningBatches();

  const executorRunner = new ExternalExecutorRunner(panelEngine);
  const channelNotifier = new ChannelNotifier({ engine: panelEngine });
  let liveSessionController: DshSessionControllerFullLike | null = safeService<DshSessionControllerFullLike>(
    ctx,
    "sessionController",
  );
  let liveWorkspaceRegistry: DshWorkspaceRegistryFullLike | null = safeService<DshWorkspaceRegistryFullLike>(
    ctx,
    "workspaceRegistry",
  );
  let liveAgentPresets: DshAgentPresetsLike | null = safeService<DshAgentPresetsLike>(ctx, "agentPresets");

  const getSessionController = (): DshSessionControllerFullLike | null =>
    liveSessionController ?? safeService<DshSessionControllerFullLike>(ctx, "sessionController");
  const getWorkspaceRegistry = (): DshWorkspaceRegistryFullLike | null =>
    liveWorkspaceRegistry ?? safeService<DshWorkspaceRegistryFullLike>(ctx, "workspaceRegistry");
  const getAgentPresets = (): DshAgentPresetsLike | null =>
    liveAgentPresets ?? safeService<DshAgentPresetsLike>(ctx, "agentPresets");
  const getAgents = (): DshAgentsRuntimeLike | null =>
    agentsSvc ?? safeService<DshAgentsRuntimeLike>(ctx, "agents");

  const steeringDispatcher = new SteeringDispatcher({
    getSessionController,
    getWorkspaceRegistry,
    getAgentPresets,
    getAgents,
    engine: runtimeEngine,
    outbox,
    logger: ctx.logger,
  });

  const sessionSyncAbort = new AbortController();
  const syncCtxProxy: HostContextLike = {
    get(name: string): unknown {
      if (name === "sessionController") return getSessionController();
      if (name === "workspaceRegistry") return getWorkspaceRegistry();
      return safeService(ctx, name);
    },
  };
  const syncHostSessions = (): Promise<SyncHostSessionsResult> =>
    disposed
      ? Promise.resolve({ synced: 0, skippedArchived: 0, skippedSubagentOrBlank: 0 })
      : syncExistingHostSessions(syncCtxProxy, runtimeEngine, sessionSyncAbort.signal);

  const disposeSessionRuntime = sessionRuntime.attach(ctx);
  const disposeAgentGuards = installAgentScopeGuards({ ctx, engine: runtimeEngine });
  const questionRouter = installQuestionWaterfall({
    ctx,
    engine: runtimeEngine,
    outbox,
    steeringDispatcher,
    pendingTimeoutMs: config.pendingQuestionTimeoutMs,
  });
  const disposeSteeringTools = installSteeringTools({
    ctx,
    engine: toolsEngineProxy,
    questionRouter,
    steeringDispatcher,
    channelNotifier,
    getWorkspaceRegistry,
    outbox,
  });
  const disposeSharedMemoryContext = installSharedMemoryContext({
    ctx,
    engine: runtimeEngine,
    mode: config.sharedMemoryInjection ?? "off",
    maxMemories: config.sharedMemoryMaxItems,
    logger: ctx.logger,
  });
  const disposeProjectRoleContext = installProjectRoleContext({
    ctx,
    engine: runtimeEngine,
    logger: ctx.logger,
  });

  // Immediate wake-up on `schedule_ai_task` (e.g. `taste_distill` queued by edit-adopt)
  const disposeScheduleAiTask = outbox.on("schedule_ai_task", () => {
    if (disposed || config.aiWorkerEnabled === false) return;
    void aiWorker.tick().catch(() => {});
  });
  const disposeDispatchSteering = outbox.on("dispatch_steering_message", async (eff) => {
    if (disposed) return;
    await steeringDispatcher.dispatchSteeringMessage(eff);
  });
  const disposeNotifyEscalated = outbox.on("notify_ticket_escalated", async (eff) => {
    if (disposed) return;
    await steeringDispatcher.notifyEscalatedTicket(eff);
  });

  // Build single shared `panelHandler` instance (zero duplicate construction)
  const routeDeps = {
    prefix,
    engine: panelEngine,
    ctx,
    outbox,
    triggerWorkerTick: () => aiWorker.tick(),
    analysisRunner,
    llm: dynamicLlm,
    agentDefaultModel: dynamicDefaultModel,
    syncHostSessions,
    executorRunner,
    channelNotifier,
    questionRouter,
    steeringDispatcher,
    getWorkspaceRegistry,
    allowUnauthenticatedLocalOwner,
  };
  const panelHandler = createPanelRequestHandler(routeDeps);

  // Progressive optional service mounting (eliminates startup ordering races & headless blocks)
  const disposeRoutes = mountOptionalService(
    ctx,
    "webServer",
    (subCtx) => installPanelRoutes({ ...routeDeps, ctx: subCtx, handler: panelHandler }),
    isDisposed,
  );
  const disposeSkills = mountOptionalService(
    ctx,
    "skills",
    (subCtx) => installSuperfishSkillsProvider({ ctx: subCtx, engine: runtimeEngine, outbox }),
    isDisposed,
  );
  const disposeActionCards = mountOptionalService(
    ctx,
    "actionCards",
    (subCtx) => installL1ActionCards({ ctx: subCtx, engine: panelEngine, outbox }),
    isDisposed,
  );
  const disposeDefaultModel = mountOptionalService(
    ctx,
    "agentDefaultModel",
    (subCtx) => {
      liveDefaultModel = safeService<DshAgentDefaultModelLike>(subCtx, "agentDefaultModel");
      return () => {
        liveDefaultModel = null;
      };
    },
    isDisposed,
  );
  const disposeLlmMount = mountOptionalService(
    ctx,
    "llm",
    (subCtx) => {
      liveLlm = safeService<DshLlmRuntimeLike>(subCtx, "llm");
      const stopPoll =
        config.aiWorkerEnabled === true && liveLlm
          ? aiWorker.startPolling(15_000)
          : () => {};
      return () => {
        liveLlm = null;
        try {
          stopPoll();
        } catch {
          /* ignore */
        }
      };
    },
    isDisposed,
  );
  const disposeAgentPresetsMount = mountOptionalService(
    ctx,
    "agentPresets",
    (subCtx) => {
      liveAgentPresets = safeService<DshAgentPresetsLike>(subCtx, "agentPresets");
      return () => {
        liveAgentPresets = null;
      };
    },
    isDisposed,
  );
  const disposeWorkspaceRegistryMount = mountOptionalService(
    ctx,
    "workspaceRegistry",
    (subCtx) => {
      liveWorkspaceRegistry = safeService<DshWorkspaceRegistryFullLike>(subCtx, "workspaceRegistry");
      return () => {
        liveWorkspaceRegistry = null;
      };
    },
    isDisposed,
  );
  const disposeSessionControllerMount = mountOptionalService(
    ctx,
    "sessionController",
    (subCtx) => {
      liveSessionController = safeService<DshSessionControllerFullLike>(subCtx, "sessionController");
      const mountCtrl = new AbortController();
      void syncExistingHostSessions(
        {
          get(name: string): unknown {
            if (name === "sessionController") return liveSessionController ?? safeService(subCtx, "sessionController");
            if (name === "workspaceRegistry") return liveWorkspaceRegistry ?? safeService(ctx, "workspaceRegistry");
            return safeService(subCtx, name);
          },
        },
        runtimeEngine,
        mountCtrl.signal,
      ).catch(() => {});
      return () => {
        mountCtrl.abort();
        liveSessionController = null;
      };
    },
    isDisposed,
  );

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try { sessionSyncAbort.abort(); } catch { /* ignore */ }
    try { disposeRoutes(); } catch { /* ignore */ }
    try { disposeScheduleAiTask(); } catch { /* ignore */ }
    try { disposeDispatchSteering(); } catch { /* ignore */ }
    try { disposeNotifyEscalated(); } catch { /* ignore */ }
    try { steeringDispatcher.dispose(); } catch { /* ignore */ }
    try { disposeSessionControllerMount(); } catch { /* ignore */ }
    try { disposeWorkspaceRegistryMount(); } catch { /* ignore */ }
    try { disposeAgentPresetsMount(); } catch { /* ignore */ }
    try { disposeLlmMount(); } catch { /* ignore */ }
    try { disposeDefaultModel(); } catch { /* ignore */ }
    try { analysisRunner.dispose(); } catch { /* ignore */ }
    try { aiWorker.dispose(); } catch { /* ignore */ }
    try { disposeSteeringTools(); } catch { /* ignore */ }
    try { questionRouter.dispose(); } catch { /* ignore */ }
    try { disposeActionCards(); } catch { /* ignore */ }
    try { disposeSkills(); } catch { /* ignore */ }
    try { disposeProjectRoleContext(); } catch { /* ignore */ }
    try { disposeSharedMemoryContext(); } catch { /* ignore */ }
    try { disposeAgentGuards(); } catch { /* ignore */ }
    try { disposeSessionRuntime(); } catch { /* ignore */ }
    try { outbox.clear(); } catch { /* ignore */ }
    try { engine.close(); } catch { /* ignore */ }
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      dispose();
    }, "dsh-superfish:runtime");
  }

  return {
    dataDir,
    engine,
    outbox,
    sessionRuntime,
    steeringDispatcher,
    aiWorker,
    analysisRunner,
    executorRunner,
    channelNotifier,
    questionRouter,
    panelHandler,
    toolRegistrationErrors: disposeSteeringTools.registrationErrors,
    dispose,
  };
}

/**
 * Cordis 4.x plugin entrypoint. MUST return `undefined` (void).
 */
export function apply(ctx: HostContextLike, config?: SuperfishPluginConfig): void {
  bootRuntime(ctx, config, false);
}

/**
 * Test & offline-preview entrypoint returning the full runtime handle for deterministic verification.
 */
export function applyForTest(
  ctx: HostContextLike,
  config?: SuperfishPluginConfig,
): SuperfishRuntimeHandle {
  return bootRuntime(ctx, config, true);
}
