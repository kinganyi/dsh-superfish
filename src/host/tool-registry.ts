/**
 * Unified SuperFish Native Tool Registry (`src/host/tool-registry.ts`).
 *
 * Single acyclic aggregation point composing all domain tool modules,
 * including Phase C `src/host/memory-tools.ts` `superfish_remember` and v2.9
 * `src/host/function-tools.ts` `superfish_record_function_outcome`.
 */
import type { HostContextLike } from "./host-ctx.ts";
import type { LibraryService } from "../app/library-service.ts";
import type { AvatarService } from "../app/avatar-service.ts";
import { buildLibraryTool } from "./library-tool.ts";
import { buildRemoteAvatarTool } from "./avatar-tool.ts";
import { buildFunctionToolDefinitions } from "./function-tools.ts";
import { buildBaseToolDefinitions, type SteeringToolsDeps } from "./steering-tools.ts";
import {
  registerToolDefinitions,
  type DshToolDefinitionLike,
  type SteeringToolsDisposer,
} from "./tool-primitives.ts";

export { buildMemoryToolDefinitions } from "./memory-tools.ts";
export { buildFunctionToolDefinitions } from "./function-tools.ts";

export interface SuperfishToolsRegistryDeps extends SteeringToolsDeps {
  readonly library?: LibraryService;
  /** Remote Avatar Phase1A service (feature flag defaults off inside the service). */
  readonly avatarService?: AvatarService;
  /** Optional override for Phase C memory tools (defaults to `buildMemoryToolDefinitions`). */
  readonly memoryTools?: readonly DshToolDefinitionLike[];
}

export function buildAllSuperfishToolDefinitions(
  deps: SuperfishToolsRegistryDeps,
): readonly DshToolDefinitionLike[] {
  return [
    ...buildBaseToolDefinitions(deps, deps.memoryTools),
    ...buildFunctionToolDefinitions({ engine: deps.engine }),
    ...(deps.library ? [buildLibraryTool(deps.library)] : []),
    ...(deps.avatarService ? [buildRemoteAvatarTool(deps.avatarService)] : []),
  ];
}

export function installSuperfishTools(
  deps: SuperfishToolsRegistryDeps & { readonly ctx: HostContextLike },
): SteeringToolsDisposer {
  const definitions = buildAllSuperfishToolDefinitions(deps);
  return registerToolDefinitions(deps.ctx, definitions);
}
