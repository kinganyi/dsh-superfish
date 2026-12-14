/**
 * Unified SuperFish Native Tool Registry (`src/host/tool-registry.ts`).
 *
 * Single acyclic aggregation point composing all domain tool modules (22 built-in tools,
 * including Phase C `src/host/memory-tools.ts` `superfish_remember` and v2.9
 * `src/host/function-tools.ts` `superfish_record_function_outcome`).
 */
import type { CorpusIngestClient } from "../app/corpus-ingest-client.ts";
import type { EffectsOutbox } from "../app/effects-outbox.ts";
import type {
  DshWorkspaceRegistryFullLike,
  SteeringDispatcher,
} from "../app/steering-dispatcher.ts";
import type { EngineForTools } from "../domain/engine.ts";
import { buildAnalysisToolDefinitions } from "./analysis-tools.ts";
import type { ChannelNotifier } from "./channel-notifier.ts";
import { buildCorpusToolDefinitions } from "./corpus-tools.ts";
import { buildGovernanceToolDefinitions } from "./governance-tools.ts";
import { buildFunctionToolDefinitions } from "./function-tools.ts";
import type { HostContextLike } from "./host-ctx.ts";
import { buildMemoryToolDefinitions } from "./memory-tools.ts";
import { buildNotifyToolDefinitions } from "./notify-tools.ts";
import type { QuestionRouterController } from "./question-waterfall.ts";
import { buildSessionToolDefinitions } from "./session-tools.ts";
import { buildSteeringCoreToolDefinitions } from "./steering-tools.ts";
import {
  registerToolDefinitions,
  type DshToolDefinitionLike,
  type SteeringToolsDisposer,
} from "./tool-primitives.ts";

export { buildMemoryToolDefinitions } from "./memory-tools.ts";
export { buildFunctionToolDefinitions } from "./function-tools.ts";

export interface SuperfishToolsRegistryDeps {
  readonly engine: EngineForTools;
  readonly questionRouter: QuestionRouterController;
  readonly steeringDispatcher?: SteeringDispatcher;
  readonly channelNotifier?: ChannelNotifier;
  readonly getWorkspaceRegistry?: () => DshWorkspaceRegistryFullLike | null;
  readonly outbox?: EffectsOutbox;
  readonly corpusIngestClient?: CorpusIngestClient;
  readonly onAnalystSessionMarked?: (info: {
    readonly host: string;
    readonly sessionId: string;
    readonly sessionUid: string | null;
  }) => void;
  readonly canReadOwnerPrivateCorpus?: (actorId: string) => boolean;
  /** Optional override for Phase C memory tools (defaults to `buildMemoryToolDefinitions`). */
  readonly memoryTools?: readonly DshToolDefinitionLike[];
}

export function buildAllSuperfishToolDefinitions(
  deps: SuperfishToolsRegistryDeps,
): readonly DshToolDefinitionLike[] {
  return [
    ...buildSteeringCoreToolDefinitions({
      engine: deps.engine,
      questionRouter: deps.questionRouter,
      outbox: deps.outbox,
    }),
    ...buildAnalysisToolDefinitions({
      engine: deps.engine,
      onAnalystSessionMarked: deps.onAnalystSessionMarked,
    }),
    ...buildGovernanceToolDefinitions({
      engine: deps.engine,
      steeringDispatcher: deps.steeringDispatcher,
      outbox: deps.outbox,
    }),
    ...buildSessionToolDefinitions({
      engine: deps.engine,
      steeringDispatcher: deps.steeringDispatcher,
      getWorkspaceRegistry: deps.getWorkspaceRegistry,
    }),
    ...buildNotifyToolDefinitions({
      engine: deps.engine,
      channelNotifier: deps.channelNotifier,
    }),
    ...buildCorpusToolDefinitions({
      engine: deps.engine,
      corpusIngestClient: deps.corpusIngestClient,
      canReadOwnerPrivateCorpus: deps.canReadOwnerPrivateCorpus,
    }),
    ...(deps.memoryTools
      ?? buildMemoryToolDefinitions({
        engine: deps.engine,
        outbox: deps.outbox,
      })),
    ...buildFunctionToolDefinitions({ engine: deps.engine }),
  ];
}

export function installSuperfishTools(
  deps: SuperfishToolsRegistryDeps & { readonly ctx: HostContextLike },
): SteeringToolsDisposer {
  const definitions = buildAllSuperfishToolDefinitions(deps);
  return registerToolDefinitions(deps.ctx, definitions);
}
