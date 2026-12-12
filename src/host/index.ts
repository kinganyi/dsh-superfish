/**
 * SuperFish v2.1 DSH 0.3.0-alpha.1 Host Plugin Entrypoint (`lib/index.js`).
 *
 * Hard Cordis 4.x lifecycle contracts:
 *  - `apply(ctx, config)` MUST return `undefined` (void).
 *  - ALL teardown (routes, SessionRuntime, agent scope guards, outbox, SQLite connections, DirLock)
 *    is registered via `ctx.effect()`.
 *  - `applyForTest()` is exported separately for deterministic in-process tests.
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { EffectsOutbox } from "../app/effects-outbox.ts";
import { SessionRuntime } from "../app/session-runtime.ts";
import {
  SuperfishEngine,
  type EngineForPanel,
  type EngineForRuntime,
} from "../domain/engine.ts";
import { SqliteStorage } from "../storage/sqlite-storage.ts";
import { installAgentScopeGuards } from "./agent-scope-guard.ts";
import { installSuperfishSkillsProvider } from "./skills-provider.ts";
import { type HostContextLike } from "./host-ctx.ts";
import {
  createPanelRequestHandler,
  DEFAULT_PANEL_API_PREFIX,
  installPanelRoutes,
} from "./panel-routes.ts";

export { runEtlFromFrozen, type EtlOptions, type EtlReceipt } from "../storage/etl-from-frozen.ts";
export { VersionedFileStore } from "../storage/versioned-file-store.ts";
export { openSqlite, backupSqlite } from "../storage/sqlite-engine.ts";
export {
  SuperfishEngine,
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
export { installSuperfishSkillsProvider, SUPERFISH_SKILL_PROVIDER_NAME } from "./skills-provider.ts";
export { parseFunctionPackage, serializeFunctionPackage, renderFunctionAsSkillMarkdown, planDynamicDelegation } from "../domain/bots-functions.ts";
export { tokenize, ftsTerms, tokensColumn, buildMatchPlan, passesCoverageFilter } from "../domain/search-provenance.ts";
export { parseVaultMarkdown, buildKvCacheSafePrompt } from "../domain/vault-push.ts";
export { SqliteStorage } from "../storage/sqlite-storage.ts";
export { DirLock, DirLockError } from "../storage/dir-lock.ts";
export { verifyEventChain, computeEventHash, canonicalJson, GENESIS_HASH } from "../domain/events-hashchain.ts";
export { contentHash, bodyHash, normalizeText, verifyHashCaliber } from "../domain/hashing.ts";
export { parseSafeSubpath, createPanelRequestHandler } from "./panel-routes.ts";
export { listToolsSafe, hasToolSafe } from "./tool-presence.ts";

export const name = "dsh-superfish";

export const inject = [
  "agents",
  "sessions",
  "sessionController",
  "tools",
  "systemPrompt",
  "userQuestions",
  "webServer",
  "settings",
  "llm",
] as const;

export interface SuperfishPluginConfig {
  readonly dataDir?: string;
  readonly mode?: "unified" | "readonly";
  readonly flagshipBotName?: string;
  readonly panelApiPrefix?: string;
  readonly aiWorkerEnabled?: boolean;
  readonly quietMode?: boolean;
  readonly sessionBatchDelayMs?: number;
}

export interface SuperfishRuntimeHandle {
  readonly dataDir: string;
  readonly engine: SuperfishEngine;
  readonly outbox: EffectsOutbox;
  readonly sessionRuntime: SessionRuntime;
  readonly panelHandler: ReturnType<typeof createPanelRequestHandler>;
  dispose(): void;
}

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
  return join(homedir(), ".dsh-data", "superfish");
}

function bootRuntime(
  ctx: HostContextLike,
  config: SuperfishPluginConfig = {},
): SuperfishRuntimeHandle {
  const dataDir = resolveDefaultDataDir(config.dataDir);
  const prefix = config.panelApiPrefix ?? DEFAULT_PANEL_API_PREFIX;

  const storage = SqliteStorage.open({ dataDir });
  const engine = new SuperfishEngine(storage);
  const outbox = new EffectsOutbox();
  const panelEngine: EngineForPanel = engine;
  const runtimeEngine: EngineForRuntime = engine;

  const sessionRuntime = new SessionRuntime({
    engine: runtimeEngine,
    outbox,
    batchDelayMs: config.sessionBatchDelayMs,
  });
  const disposeSessionRuntime = sessionRuntime.attach(ctx);
  const disposeAgentGuards = installAgentScopeGuards({ ctx, engine: runtimeEngine });
  const disposeSkills = installSuperfishSkillsProvider({ ctx, engine: runtimeEngine, outbox });

  const disposeRoutes = installPanelRoutes({
    prefix,
    engine: panelEngine,
    ctx,
    outbox,
  });
  const panelHandler = createPanelRequestHandler({
    prefix,
    engine: panelEngine,
    ctx,
    outbox,
  });

  let disposed = false;
  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    try { disposeRoutes(); } catch { /* ignore */ }
    try { disposeSkills(); } catch { /* ignore */ }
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

  return { dataDir, engine, outbox, sessionRuntime, panelHandler, dispose };
}

/**
 * Cordis 4.x plugin entrypoint. MUST return `undefined` (void).
 */
export function apply(ctx: HostContextLike, config?: SuperfishPluginConfig): void {
  bootRuntime(ctx, config);
}

/**
 * Test-only entrypoint returning the full runtime handle for deterministic verification.
 */
export function applyForTest(
  ctx: HostContextLike,
  config?: SuperfishPluginConfig,
): SuperfishRuntimeHandle {
  return bootRuntime(ctx, config);
}
