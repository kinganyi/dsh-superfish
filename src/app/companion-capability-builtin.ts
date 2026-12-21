/**
 * First built-in Companion capability (Phase II P3): a host-internal, zero-egress read-only
 * SuperFish status summary. It is deliberately NOT a model tool: the manifest is registered only
 * by trusted host code when Companion V2 is explicitly enabled, and the handler is invoked only by
 * the trusted in-process Gateway. No network, filesystem, project, chat, database or environment
 * data is read by the handler; it returns a fixed, small, safe summary.
 */
import type { CompanionCapabilityManifest, RegisterCompanionCapabilityInput } from "../domain/companion-capability-registry.ts";
import type { DomainResult } from "../domain/types.ts";
import type { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";

export const COMPANION_BUILTIN_SYSTEM_STATUS_STABLE_KEY = "superfish:builtin.system_status.v1" as const;
export const COMPANION_BUILTIN_SYSTEM_STATUS_TOOL_NAME = "builtin.system_status.v1" as const;
export const COMPANION_BUILTIN_SYSTEM_STATUS_DISPLAY_NAME = "SuperFish 运行状态（只读）" as const;
export const COMPANION_BUILTIN_SYSTEM_STATUS_DESCRIPTION =
  "读取SuperFish本机安全状态摘要，不查询项目/聊天正文、不访问网络" as const;

/** Empty object schema: the first capability accepts no arguments. */
export const COMPANION_BUILTIN_SYSTEM_STATUS_INPUT_SCHEMA = Object.freeze({
  type: "object",
  properties: Object.freeze({}),
  additionalProperties: false,
});

export const COMPANION_BUILTIN_SYSTEM_STATUS_MANIFEST = Object.freeze({
  sourceId: "superfish",
  toolName: COMPANION_BUILTIN_SYSTEM_STATUS_TOOL_NAME,
  displayName: COMPANION_BUILTIN_SYSTEM_STATUS_DISPLAY_NAME,
  description: COMPANION_BUILTIN_SYSTEM_STATUS_DESCRIPTION,
  source: "superfish",
  sourceRef: "builtin://system-status",
  riskClass: "read",
  effectKind: "none_read",
  idempotent: true,
  toolProvider: "host_gateway",
  inputSchema: COMPANION_BUILTIN_SYSTEM_STATUS_INPUT_SCHEMA,
  argsDigestRequired: true,
  enabled: true,
  productionReady: true,
} as const satisfies Omit<RegisterCompanionCapabilityInput, "now">);

/** Fixed safe output: no environment, file, DB, project, chat or owner data is consulted. */
export const COMPANION_BUILTIN_SYSTEM_STATUS_OUTPUT = Object.freeze({
  service: "superfish",
  companion: "online",
  readOnly: true,
});

/**
 * Idempotently register the built-in manifest through the trusted host store entrypoint.
 * A second call with identical content returns the existing manifest and writes nothing.
 */
export function registerCompanionBuiltinCapabilities(
  registryStore: CompanionCapabilityRegistryStore,
): DomainResult<CompanionCapabilityManifest> {
  return registryStore.registerCapability(COMPANION_BUILTIN_SYSTEM_STATUS_MANIFEST);
}

/** Safe built-in reader injected into the host Gateway. Pure, fixed, synchronous, zero I/O. */
export function readCompanionBuiltinSystemStatus(): Readonly<{
  service: "superfish";
  companion: "online";
  readOnly: true;
}> {
  return COMPANION_BUILTIN_SYSTEM_STATUS_OUTPUT;
}
