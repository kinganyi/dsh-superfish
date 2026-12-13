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
import {
  createDefaultHostAdapters,
  extractDshLiveEvent,
  type DshEventLike,
  type DshSessionMetaLike,
  type DshSessionPersistenceLike,
  type DshSessionQueryLike,
  type DshToolCallMemo,
} from "../app/adapters/index.ts";
import { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
import { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import { EffectsOutbox } from "../app/effects-outbox.ts";
import { SessionRuntime } from "../app/session-runtime.ts";
import {
  SteeringDispatcher,
  type DshAgentPresetsLike,
  type DshSessionControllerFullLike,
  type DshWorkspaceRegistryFullLike,
} from "../app/steering-dispatcher.ts";
import {
  formatToolSummaryText,
  type CorpusAdapterId,
  type CorpusSegmentInput,
} from "../domain/corpus-v3.ts";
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
import {
  ExternalExecutorRunner,
  type ExecutorCaptureRecord,
} from "./external-executor-runner.ts";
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
export {
  DEFAULT_CORPUS_TIERING_CONFIG,
  formatToolSummaryText,
  formatCorpusPointer,
} from "../domain/corpus-v3.ts";
export { redactCorpusText, redactMetaString, REDACT_RULES } from "../domain/redact.ts";
export { validateRelocationPathPair } from "../domain/storage-location.ts";
export { CorpusV3Store } from "../storage/corpus-v3-store.ts";
export {
  StorageLocationManager,
  loadStorageLocations,
  saveStorageLocationsAtomic,
} from "../storage/storage-location-manager.ts";
export { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
export { CorpusBackfillScheduler } from "../app/corpus-backfill-scheduler.ts";
export { createDefaultHostAdapters, extractDshLiveEvent } from "../app/adapters/index.ts";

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
  /** Whether to schedule startup gap backfill + periodic watch (default true in production, false in `applyForTest`). */
  readonly corpusBackfillOnBoot?: boolean;
  /** Delay in ms before startup backfill begins (default 3000). */
  readonly corpusBackfillDelayMs?: number;
  /** Use in-process single-writer fallback instead of spawning worker_threads (default false in production, true in `applyForTest`). */
  readonly corpusPreferDirect?: boolean;
  /** Strictly require >= 1 registered project root for `cwd_policy=project_root` executors (default true in production, false in `applyForTest`). */
  readonly strictExecutorProjectRoots?: boolean;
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
  readonly corpusIngestClient: CorpusIngestClient;
  readonly backfillScheduler: CorpusBackfillScheduler;
  readonly toolRegistrationErrors: readonly string[];
  dispose(): void;
  disposeAsync(): Promise<void>;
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

interface DshConnectorServiceLike {
  on?(event: string, listener: (...args: unknown[]) => unknown): (() => void) | void;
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

  // ── Corpus v3 Single-Writer Client & Multi-Host Backfill Scheduler ────────
  const initialLocations = storage.getStorageLocations();
  const corpusIngestClient = new CorpusIngestClient({
    corpusRoot: initialLocations.corpusRoot,
    preferDirect: config.corpusPreferDirect === true,
  });

  let liveSessionPersistence: DshSessionPersistenceLike | null =
    safeService<DshSessionPersistenceLike>(ctx, "sessionPersistence");
  let liveSessionQuery: DshSessionQueryLike | null =
    safeService<DshSessionQueryLike>(ctx, "sessionQuery");

  const dynamicSessionPersistence: DshSessionPersistenceLike = {
    list() {
      if (liveSessionPersistence && typeof liveSessionPersistence.list === "function") {
        return liveSessionPersistence.list();
      }
      return [];
    },
    open(sessionId: string, mode?: "read" | "write" | string) {
      if (liveSessionPersistence && typeof liveSessionPersistence.open === "function") {
        return liveSessionPersistence.open(sessionId, mode);
      }
      return null;
    },
  };

  const dynamicSessionQuery: DshSessionQueryLike = {
    listSessions() {
      if (liveSessionQuery && typeof liveSessionQuery.listSessions === "function") {
        return liveSessionQuery.listSessions();
      }
      return [];
    },
    observeSession(sessionId: string, options?: { readonly projectionMode?: string }) {
      if (liveSessionQuery && typeof liveSessionQuery.observeSession === "function") {
        return liveSessionQuery.observeSession(sessionId, options);
      }
      return null;
    },
  };

  const savedTieringRes = panelEngine.getCorpusTieringConfig();
  const initialTiering = savedTieringRes.ok ? savedTieringRes.data : undefined;
  const savedAdaptersRes = panelEngine.listAdapterStates();
  const persistedAdapterStates = savedAdaptersRes.ok ? savedAdaptersRes.data : [];
  const persistedCustomPaths: Partial<Record<CorpusAdapterId, readonly string[]>> = {};
  const disabledAdapterIds = new Set<string>();
  for (const row of persistedAdapterStates) {
    if (!row.enabled) disabledAdapterIds.add(row.adapterId);
    const rawPaths = row.config?.customPaths;
    if (Array.isArray(rawPaths) && rawPaths.length > 0) {
      persistedCustomPaths[row.adapterId as CorpusAdapterId] = rawPaths.map(String).filter(Boolean);
    }
  }

  const defaultHostAdapters = createDefaultHostAdapters({
    dsh: {
      sessionPersistence: dynamicSessionPersistence,
      sessionQuery: dynamicSessionQuery,
    },
  });
  const initialEnabledAdapters = defaultHostAdapters
    .map((a) => a.id)
    .filter((id) => !disabledAdapterIds.has(id));

  const backfillScheduler = new CorpusBackfillScheduler(
    {
      adapters: defaultHostAdapters,
      resolveProjectIdByCwd: (cwd) => storage.resolveProjectIdByCwd(cwd),
      isAnalystSession: (_host, sessionId, parentSessionId) =>
        storage.isAnalystSessionId(sessionId)
        || (parentSessionId ? storage.isAnalystSessionId(parentSessionId) : false),
      isTombstoned: (host, sessionId) => storage.isCorpusSessionTombstoned(host, sessionId),
      listWatermarks: (host) => storage.listCorpusSourceWatermarks(host),
      emitBatch: (batch, priority) =>
        priority === "live"
          ? corpusIngestClient.enqueueLive(batch)
          : corpusIngestClient.enqueueBackfill(batch),
      markSessionShadowed: (host, sessionId, locs) =>
        corpusIngestClient.markSessionShadowed(host, sessionId, locs),
    },
    {
      config: {
        includeReasoning: initialTiering?.includeReasoning ?? false,
        includeToolSummaries: true,
        customPaths: persistedCustomPaths,
      },
      enabledAdapters: initialEnabledAdapters,
    },
  );

  // Wire managed storage relocation hooks so moving `corpusRoot` cleanly quiesces
  // both backfill scheduler and single-writer worker with zero file lock contention.
  storage.setCorpusRelocationHooks({
    onQuiesce: async () => {
      await backfillScheduler.pauseForRelocation();
      await corpusIngestClient.pauseAndCloseForRelocation();
    },
    onResume: async (newCorpusRoot: string) => {
      await corpusIngestClient.resumeAtNewRoot(newCorpusRoot);
      backfillScheduler.resumeAfterRelocation();
    },
  });

  // Per-session ephemeral live extraction state (capped to prevent unbounded memory growth)
  const liveToolCallCaches = new Map<string, Map<string, DshToolCallMemo>>();
  const liveToolResultSeqs = new Map<string, Set<number>>();
  const liveDialogueSeqs = new Map<string, Set<number>>();
  const getLiveSessionState = (sessionId: string): {
    readonly toolCallCache: Map<string, DshToolCallMemo>;
    readonly toolResultSeqs: Set<number>;
    readonly dialogueSeqs: Set<number>;
  } => {
    let toolCallCache = liveToolCallCaches.get(sessionId);
    if (!toolCallCache) {
      if (liveToolCallCaches.size >= 500) {
        const oldest = liveToolCallCaches.keys().next().value;
        if (oldest !== undefined) {
          liveToolCallCaches.delete(oldest);
          liveToolResultSeqs.delete(oldest);
          liveDialogueSeqs.delete(oldest);
        }
      }
      toolCallCache = new Map();
      liveToolCallCaches.set(sessionId, toolCallCache);
      liveToolResultSeqs.set(sessionId, new Set());
      liveDialogueSeqs.set(sessionId, new Set());
    }
    return {
      toolCallCache,
      toolResultSeqs: liveToolResultSeqs.get(sessionId)!,
      dialogueSeqs: liveDialogueSeqs.get(sessionId)!,
    };
  };

  const sessionRuntime = new SessionRuntime({
    engine: runtimeEngine,
    outbox,
    batchDelayMs: config.sessionBatchDelayMs,
    logger: ctx.logger,
    isAnalystSession: (hostSid, parentHostSid) =>
      storage.isAnalystSessionId(hostSid)
      || (parentHostSid ? storage.isAnalystSessionId(parentHostSid) : false),
    onCorpusLiveEvent: (sessionMeta: DshSessionMetaLike, event: DshEventLike) => {
      if (disposed) return;
      const sid = sessionMeta.sessionId.trim();
      if (!sid || storage.isCorpusSessionTombstoned("dsh", sid)) return;
      const { toolCallCache, toolResultSeqs, dialogueSeqs } = getLiveSessionState(sid);
      const tierCfg = panelEngine.getCorpusTieringConfig();
      const includeReasoning = tierCfg.ok ? tierCfg.data.includeReasoning : false;
      const extracted = extractDshLiveEvent(sessionMeta, event, {
        includeReasoning,
        includeToolSummaries: true,
        ingestMode: "live",
        toolCallCache,
        toolResultSeqs,
        dialogueSeqs,
      });
      if (extracted.shadowLocs.length > 0) {
        void corpusIngestClient.markSessionShadowed("dsh", sid, extracted.shadowLocs).catch((err) => {
          ctx.logger?.warn?.(
            `[dsh-superfish] markSessionShadowed failed (${sid}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      if (extracted.segments.length === 0) return;
      const sessView = runtimeEngine.getSessionByHostId("dsh", sid);
      const liveSess = sessView.ok ? sessView.data : null;
      const resolvedCwd = extracted.cwdUpdate ?? sessionMeta.cwd ?? liveSess?.cwd ?? null;
      const resolvedProjectId = liveSess?.projectId ?? storage.resolveProjectIdByCwd(resolvedCwd);
      void corpusIngestClient
        .enqueueLive({
          session: {
            host: "dsh",
            sessionId: sid,
            title: extracted.titleUpdate ?? sessionMeta.title ?? liveSess?.title ?? null,
            cwd: resolvedCwd,
            projectId: resolvedProjectId,
            botId: liveSess?.botId ?? null,
            sessionUid: liveSess?.sessionUid ?? null,
            origin: sessionMeta.origin ?? (sessionMeta.parentSession ? "subagent" : "main"),
            parentSession: sessionMeta.parentSession ?? null,
            delegationDepth: sessionMeta.delegationDepth ?? (sessionMeta.parentSession ? 1 : 0),
            channelKind: "host_native",
            privacyTier: "owner_private",
            isAnalyst: false,
            startedAt: sessionMeta.createdAt ?? extracted.segments[0]!.occurredAt,
            lastEventAt: extracted.segments[extracted.segments.length - 1]!.occurredAt,
          },
          segments: extracted.segments,
          ingestMode: "live",
        })
        .catch((err) => {
          ctx.logger?.warn?.(
            `[dsh-superfish] live corpus enqueue failed (${sid}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    },
  });

  const onAnalystSessionMarked = (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }): void => {
    sessionRuntime.markAnalystSessionInMemory(info.sessionId);
    if (info.sessionUid) sessionRuntime.markAnalystSessionInMemory(info.sessionUid);
    void corpusIngestClient
      .markSessionAnalystMirror(info.host || "dsh", info.sessionId, true)
      .catch(() => {});
  };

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

  const collectAllowedProjectRoots = (): readonly string[] => {
    const out: string[] = [];
    const seen = new Set<string>();
    const pushRoot = (p: string | null | undefined): void => {
      const clean = typeof p === "string" ? p.trim() : "";
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      out.push(clean);
    };
    const projsRes = panelEngine.listProjects();
    if (projsRes.ok) {
      for (const proj of projsRes.data) {
        pushRoot(proj.rootPath);
        const detail = panelEngine.getProjectDetail(proj.key);
        if (detail.ok) {
          for (const root of detail.data.roots ?? []) {
            pushRoot(root.path);
          }
        }
      }
    }
    return out;
  };

  const captureExecutorTurnToCorpus = (record: ExecutorCaptureRecord): void => {
    if (disposed) return;
    const host = `cli:${record.kind}`;
    const sessionId = `exec_${record.executorId}_${record.traceId}`;
    const projectId = storage.resolveProjectIdByCwd(record.cwd);
    const segments: CorpusSegmentInput[] = [];

    const cmdText = [record.command, ...record.args].join(" ").trim();
    if (cmdText) {
      segments.push({
        host,
        sessionId,
        loc: "cmd=1",
        part: 0,
        role: "user",
        occurredAt: record.startedAt,
        text: `CLI 执行器派发指令：${cmdText}`,
        recordKind: "dialogue",
        sourceKind: "cli_dispatch",
        speakerId: record.actorId,
        ingestMode: "live",
      });
    }
    const outputParts: string[] = [];
    if (record.stdout.trim()) outputParts.push(record.stdout.trim());
    if (record.stderr.trim()) outputParts.push(`[stderr]\n${record.stderr.trim()}`);
    const combinedOutput = outputParts.join("\n\n").trim();
    if (combinedOutput) {
      segments.push({
        host,
        sessionId,
        loc: "out=1",
        part: 0,
        role: "assistant",
        occurredAt: record.finishedAt,
        text: combinedOutput,
        recordKind: "dialogue",
        sourceKind: "cli_output",
        speakerId: record.executorId,
        ingestMode: "live",
      });
    }
    segments.push({
      host,
      sessionId,
      loc: "tool=1",
      part: 0,
      role: "tool",
      occurredAt: record.finishedAt,
      text: formatToolSummaryText({
        toolName: record.kind,
        status: record.exitCode === 0 ? "ok" : "error",
        target: record.cwd ?? record.command,
        argsSummary: record.args.join(" "),
        resultSummary: combinedOutput.slice(0, 100) || null,
        durationMs: record.durationMs,
        errorCode: record.exitCode !== null && record.exitCode !== 0 ? `exit_${String(record.exitCode)}` : null,
      }),
      recordKind: "tool_summary",
      sourceKind: "cli_executor",
      toolName: record.kind,
      toolStatus: record.exitCode === 0 ? "ok" : "error",
      ingestMode: "live",
    });

    void corpusIngestClient
      .enqueueLive({
        session: {
          host,
          sessionId,
          title: `外部执行器 ${record.executorId}`,
          cwd: record.cwd,
          projectId,
          botId: record.actorId,
          channelKind: "cli_executor",
          privacyTier: "project_shared",
          isAnalyst: false,
          startedAt: record.startedAt,
          lastEventAt: record.finishedAt,
        },
        segments,
        ingestMode: "live",
      })
      .catch((err) => {
        ctx.logger?.warn?.(
          `[dsh-superfish] CLI executor corpus capture failed (${record.executorId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  };

  const executorRunner = new ExternalExecutorRunner(panelEngine, {
    ...(config.strictExecutorProjectRoots !== false
      ? { allowedProjectRoots: collectAllowedProjectRoots }
      : {}),
    onExecutionComplete: captureExecutorTurnToCorpus,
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
    corpusIngestClient,
    onAnalystSessionMarked,
    canReadOwnerPrivateCorpus: (actorId: string) => {
      const check = panelEngine.evaluatePolicy({
        actorKind: "bot",
        actorId,
        capability: "corpus.read.owner_private",
        scopeKind: "global",
        scopeId: "*",
        writeAudit: false,
      });
      return check.ok && check.data.allowed;
    },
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
    corpusIngestClient,
    backfillScheduler,
    onAnalystSessionMarked,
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
      // Fix startup sync race: if sessionController arrived before workspaceRegistry, re-sync now
      // with complete `archivedSessionIds` filtering.
      if (liveSessionController && !disposed) {
        void syncHostSessions().catch(() => {});
      }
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

  const disposeSessionPersistenceMount = mountOptionalService(
    ctx,
    "sessionPersistence",
    (subCtx) => {
      liveSessionPersistence = safeService<DshSessionPersistenceLike>(subCtx, "sessionPersistence");
      return () => {
        liveSessionPersistence = null;
      };
    },
    isDisposed,
  );
  const disposeSessionQueryMount = mountOptionalService(
    ctx,
    "sessionQuery",
    (subCtx) => {
      liveSessionQuery = safeService<DshSessionQueryLike>(subCtx, "sessionQuery");
      return () => {
        liveSessionQuery = null;
      };
    },
    isDisposed,
  );
  const disposeConnectorMount = mountOptionalService(
    ctx,
    "connector",
    (subCtx) => {
      const connector = safeService<DshConnectorServiceLike>(subCtx, "connector");
      if (!connector || typeof connector.on !== "function") {
        return () => {};
      }
      const off = connector.on("message", (rawMsg: unknown) => {
        if (disposed || !rawMsg || typeof rawMsg !== "object") return;
        const m = rawMsg as Record<string, unknown>;
        const channel = typeof m.channel === "string" ? m.channel.trim().toLowerCase() : "";
        const threadId =
          (typeof m.threadId === "string" && m.threadId.trim())
          || (typeof m.chatId === "string" && m.chatId.trim())
          || "";
        const text = typeof m.text === "string" ? m.text.trim() : "";
        if (!channel || !threadId || !text) return;
        const occurredAt =
          typeof m.occurredAt === "string" && m.occurredAt.trim() ? m.occurredAt.trim() : new Date().toISOString();
        const msgId = typeof m.messageId === "string" && m.messageId.trim() ? m.messageId.trim() : `c_${String(Date.now())}`;
        void corpusIngestClient
          .enqueueLive({
            session: {
              host: `im:${channel}`,
              sessionId: threadId,
              title: typeof m.title === "string" ? m.title : `${channel} ${threadId.slice(0, 12)}`,
              channelKind: "im_channel",
              externalThreadId: threadId,
              privacyTier: "external_shared",
              isAnalyst: false,
              startedAt: occurredAt,
              lastEventAt: occurredAt,
            },
            segments: [
              {
                host: `im:${channel}`,
                sessionId: threadId,
                loc: `msg=${msgId}`,
                part: 0,
                role: m.role === "assistant" ? "assistant" : "user",
                msgId,
                occurredAt,
                text,
                recordKind: "dialogue",
                sourceKind: `connector_${channel}`,
                speakerId: typeof m.senderId === "string" ? m.senderId : null,
                speakerName: typeof m.senderName === "string" ? m.senderName : null,
                ingestMode: "live",
              },
            ],
            ingestMode: "live",
          })
          .catch(() => {});
      });
      return () => {
        if (typeof off === "function") {
          try { off(); } catch { /* ignore */ }
        }
      };
    },
    isDisposed,
  );

  // Schedule non-blocking startup gap backfill + low-frequency periodic watch in production mode
  if (config.corpusBackfillOnBoot !== false) {
    const delayMs =
      typeof config.corpusBackfillDelayMs === "number" && Number.isFinite(config.corpusBackfillDelayMs)
        ? Math.max(0, Math.trunc(config.corpusBackfillDelayMs))
        : 3_000;
    backfillScheduler.scheduleStartupBackfill(delayMs);
    backfillScheduler.startPeriodicWatch(60_000);
  }

  let disposePromise: Promise<void> | null = null;

  const teardownServicesSync = (): void => {
    try { sessionSyncAbort.abort(); } catch { /* ignore */ }
    try { disposeRoutes(); } catch { /* ignore */ }
    try { disposeScheduleAiTask(); } catch { /* ignore */ }
    try { disposeDispatchSteering(); } catch { /* ignore */ }
    try { disposeNotifyEscalated(); } catch { /* ignore */ }
    try { steeringDispatcher.dispose(); } catch { /* ignore */ }
    try { disposeConnectorMount(); } catch { /* ignore */ }
    try { disposeSessionQueryMount(); } catch { /* ignore */ }
    try { disposeSessionPersistenceMount(); } catch { /* ignore */ }
    try { disposeSessionControllerMount(); } catch { /* ignore */ }
    try { disposeWorkspaceRegistryMount(); } catch { /* ignore */ }
    try { disposeAgentPresetsMount(); } catch { /* ignore */ }
    try { disposeLlmMount(); } catch { /* ignore */ }
    try { disposeDefaultModel(); } catch { /* ignore */ }
    try { aiWorker.dispose(); } catch { /* ignore */ }
    try { disposeSteeringTools(); } catch { /* ignore */ }
    try { questionRouter.dispose(); } catch { /* ignore */ }
    try { disposeActionCards(); } catch { /* ignore */ }
    try { disposeSkills(); } catch { /* ignore */ }
    try { disposeProjectRoleContext(); } catch { /* ignore */ }
    try { disposeSharedMemoryContext(); } catch { /* ignore */ }
    try { disposeAgentGuards(); } catch { /* ignore */ }
    try { outbox.clear(); } catch { /* ignore */ }
  };

  const disposeAsync = async (): Promise<void> => {
    if (disposePromise) return disposePromise;
    disposed = true;
    teardownServicesSync();
    // Strict LIFO shutdown order:
    // backfillScheduler -> analysisRunner -> sessionRuntime.flushNow -> corpusIngestClient -> storage.close
    // Synchronous phase stops all timers/listeners, persists analysis & session state, and releases DirLock
    // immediately; returned Promise finishes draining/terminating background backfill & corpus worker.
    const backfillDone = backfillScheduler.dispose().catch(() => {});
    try { analysisRunner.dispose(); } catch { /* ignore */ }
    try { sessionRuntime.flushNow(); } catch { /* ignore */ }
    try { disposeSessionRuntime(); } catch { /* ignore */ }
    const ingestDone = corpusIngestClient.dispose().catch(() => {});
    try { storage.setCorpusRelocationHooks(null); } catch { /* ignore */ }
    try { engine.close(); } catch { /* ignore */ }
    disposePromise = Promise.all([backfillDone, ingestDone]).then(() => undefined);
    return disposePromise;
  };

  const dispose = (): void => {
    void disposeAsync().catch(() => {});
  };

  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      return disposeAsync();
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
    corpusIngestClient,
    backfillScheduler,
    toolRegistrationErrors: disposeSteeringTools.registrationErrors,
    dispose,
    disposeAsync,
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
  return bootRuntime(
    ctx,
    {
      corpusBackfillOnBoot: false,
      corpusPreferDirect: true,
      strictExecutorProjectRoots: false,
      ...config,
    },
    true,
  );
}
