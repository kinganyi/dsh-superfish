import { fetchSuperfish, jsonRequestInit, type FetchResult } from "../api.ts";

/**
 * Safe owner DTOs for GET /companion/tool-capabilities and friends. These mirror the host's
 * projection only: no raw inputSchema, no ownerId/configuredById, no actor fields on capabilities
 * and never any token/credential.
 */
export type ToolCapabilitySourceDto = "native" | "plugin" | "superfish" | "mcp" | "carrier";
export type ToolCapabilityRiskClassDto = "read" | "write" | "egress" | "execute" | "destructive";
export type ToolCapabilityEffectKindDto = "none_read" | "local_write" | "external_write" | "network" | "local_exec";
export type ToolCapabilityRiskFloorDto = "owner_confirm" | "auto_allowed_candidate";

export interface ToolCapabilityBudgetDto {
  readonly maxCallsPerWindow: number;
  readonly windowSeconds: number;
}

export interface ToolCapabilityOwnerConfigDto {
  readonly capabilityId: string;
  readonly configVersion: number;
  readonly enabled: boolean;
  readonly allowAuto: boolean;
  readonly allowedScopes: readonly string[];
  readonly budget: ToolCapabilityBudgetDto | null;
  readonly expiresAt: string | null;
  readonly note: string | null;
  readonly configuredAt: string;
  readonly updatedAt: string;
  readonly configuredBy: "owner";
}

export interface ToolCapabilityDto {
  readonly id: string;
  readonly stableKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly source: ToolCapabilitySourceDto;
  readonly sourceRef: string;
  readonly riskClass: ToolCapabilityRiskClassDto;
  readonly effectKind: ToolCapabilityEffectKindDto;
  readonly idempotent: boolean;
  readonly productionReady: boolean;
  readonly manifestEnabled: boolean;
  readonly riskFloor: ToolCapabilityRiskFloorDto;
  readonly registeredAt: string;
  readonly updatedAt: string;
  readonly ownerConfig: ToolCapabilityOwnerConfigDto | null;
}

export interface ToolCapabilitiesLimitsDto {
  readonly maxScopes: number;
  readonly scopeMaxChars: number;
  readonly maxCallsPerWindow: number;
  readonly windowSecondsMax: number;
  readonly noteMaxChars: number;
  readonly pageDefaultLimit: number;
  readonly pageMaxLimit: number;
}

export interface ToolCapabilitiesSnapshotDto {
  readonly capabilities: readonly ToolCapabilityDto[];
  readonly limits: ToolCapabilitiesLimitsDto;
}

export type CompanionToolLoopConfigBaseStateDto = "enabled" | "disabled" | "missing" | "invalid";

/** Safe owner projection of the default-off companion-v2.json `toolLoop.enabled` switch. */
export interface CompanionToolLoopConfigSnapshotDto {
  readonly enabled: boolean;
  readonly editable: boolean;
  readonly companionV2: CompanionToolLoopConfigBaseStateDto;
  readonly code: string | null;
  readonly reloadRequired: boolean;
}

export interface ToolCapabilityHistoryPageDto {
  readonly capabilityId: string;
  readonly items: readonly ToolCapabilityOwnerConfigDto[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface ToolCapabilityAuditDto {
  readonly id: string;
  readonly actor: { readonly kind: "owner" | "host"; readonly id: string };
  readonly action: "register" | "configure";
  readonly targetId: string;
  readonly configVersion: number;
  readonly reason: string | null;
  readonly created_at: string;
}

export interface ToolCapabilityAuditPageDto {
  readonly capabilityId: string | null;
  readonly items: readonly ToolCapabilityAuditDto[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface ToolCapabilityConfigureRequest {
  readonly capabilityId: string;
  readonly enabled: boolean;
  readonly allowAuto?: boolean;
  readonly allowedScopes?: readonly string[];
  readonly budget?: ToolCapabilityBudgetDto | null;
  readonly expiresAt?: string | null;
  readonly note?: string | null;
  readonly expectedConfigVersion?: number;
}

export interface ToolCapabilityConfigureResultDto {
  readonly capability: ToolCapabilityDto;
  readonly ownerConfig: ToolCapabilityOwnerConfigDto;
}

/**
 * Safe owner-confirmed read-only Gateway DTOs. `output` is the fixed whitelist projection only;
 * the UI must never render unknown server fields or raw HTML.
 */
export type ToolCapabilityExecutedViaDto = "owner_confirmed" | "auto_allowed";

export interface ToolCapabilityReadonlyOutputDto {
  readonly service: "superfish";
  readonly companion?: string;
  readonly status?: string;
  readonly readOnly: true;
  readonly version?: string;
}

export interface ToolCapabilityReadonlyInvokeRequest {
  readonly capabilityId: string;
  readonly scope: string;
  readonly confirm: true;
}

export interface ToolCapabilityReadonlyInvokeResultDto {
  readonly outcome: "executed";
  readonly output: ToolCapabilityReadonlyOutputDto;
  readonly auditId: string;
  readonly durationMs: number;
  readonly executedVia: ToolCapabilityExecutedViaDto;
}

const BASE = "/companion/tool-capabilities";
const TOOL_LOOP_CONFIG_PATH = `${BASE}/tool-loop-config`;

export function fetchToolCapabilities(): Promise<FetchResult<ToolCapabilitiesSnapshotDto>> {
  return fetchSuperfish<ToolCapabilitiesSnapshotDto>(BASE, { timeoutMs: 15_000 });
}

export function fetchCompanionToolLoopConfig(): Promise<FetchResult<CompanionToolLoopConfigSnapshotDto>> {
  return fetchSuperfish<CompanionToolLoopConfigSnapshotDto>(TOOL_LOOP_CONFIG_PATH, { timeoutMs: 15_000 });
}

/** POST the single supported switch; `confirm:true` accompanies only the explicit second confirmation. */
export function setCompanionToolLoopEnabled(
  enabled: boolean,
): Promise<FetchResult<CompanionToolLoopConfigSnapshotDto>> {
  return fetchSuperfish<CompanionToolLoopConfigSnapshotDto>(TOOL_LOOP_CONFIG_PATH, {
    ...jsonRequestInit(enabled ? { enabled, confirm: true } : { enabled }),
    timeoutMs: 15_000,
  });
}

export function fetchToolCapabilityHistory(
  capabilityId: string,
  options: { readonly limit?: number; readonly offset?: number } = {},
): Promise<FetchResult<ToolCapabilityHistoryPageDto>> {
  const query = new URLSearchParams();
  query.set("capabilityId", capabilityId);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.offset !== undefined) query.set("offset", String(options.offset));
  return fetchSuperfish<ToolCapabilityHistoryPageDto>(`${BASE}/history?${query.toString()}`, { timeoutMs: 15_000 });
}

export function fetchToolCapabilityAudit(
  options: { readonly capabilityId?: string; readonly limit?: number; readonly offset?: number } = {},
): Promise<FetchResult<ToolCapabilityAuditPageDto>> {
  const query = new URLSearchParams();
  if (options.capabilityId !== undefined) query.set("capabilityId", options.capabilityId);
  if (options.limit !== undefined) query.set("limit", String(options.limit));
  if (options.offset !== undefined) query.set("offset", String(options.offset));
  const qs = query.toString();
  return fetchSuperfish<ToolCapabilityAuditPageDto>(`${BASE}/audit${qs.length > 0 ? `?${qs}` : ""}`, { timeoutMs: 15_000 });
}

export function configureToolCapability(
  body: ToolCapabilityConfigureRequest,
): Promise<FetchResult<ToolCapabilityConfigureResultDto>> {
  return fetchSuperfish<ToolCapabilityConfigureResultDto>(`${BASE}/owner/configure`, {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

/** Explicit owner-confirmed single read-only execution; never called automatically or polled. */
export function invokeToolCapabilityReadonly(
  body: ToolCapabilityReadonlyInvokeRequest,
): Promise<FetchResult<ToolCapabilityReadonlyInvokeResultDto>> {
  return fetchSuperfish<ToolCapabilityReadonlyInvokeResultDto>(`${BASE}/owner/invoke-readonly`, {
    ...jsonRequestInit(body),
    timeoutMs: 15_000,
  });
}

/**
 * Owner-only pending capability-grant request DTOs (control v58). The host view is a strict
 * 12-key whitelist (ids / state / times only): no ownerId, no grantRef, no token.
 */
export type ToolCapabilityGrantRequestStateDto =
  | "pending"
  | "allowed"
  | "denied"
  | "cancelled"
  | "expired"
  | "consumed";

export interface ToolCapabilityGrantRequestDto {
  readonly requestId: string;
  readonly capabilityId: string;
  readonly scope: string;
  readonly callId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly requestedAt: string;
  readonly expiresAt: string;
  readonly state: ToolCapabilityGrantRequestStateDto;
  readonly decidedAt: string | null;
  readonly grantExpiresAt: string | null;
  readonly consumedAt: string | null;
}

export interface ToolCapabilityGrantRequestListDto {
  readonly pendingCount: number;
  readonly items: readonly ToolCapabilityGrantRequestDto[];
}

export type ToolCapabilityGrantRequestDecision = "allow" | "deny" | "cancel";

/** GET owner/requests (default state=pending, newest due first). Only ever called on load. */
export function fetchToolCapabilityGrantRequests(): Promise<FetchResult<ToolCapabilityGrantRequestListDto>> {
  return fetchSuperfish<ToolCapabilityGrantRequestListDto>(`${BASE}/owner/requests?state=pending&limit=50`, {
    timeoutMs: 15_000,
  });
}

/** POST owner/requests/:requestId/{allow,deny,cancel} — the body is exactly {confirm:true}. */
export function decideToolCapabilityGrantRequest(
  requestId: string,
  decision: ToolCapabilityGrantRequestDecision,
): Promise<FetchResult<ToolCapabilityGrantRequestDto>> {
  return fetchSuperfish<ToolCapabilityGrantRequestDto>(
    `${BASE}/owner/requests/${encodeURIComponent(requestId)}/${decision}`,
    { ...jsonRequestInit({ confirm: true }), timeoutMs: 15_000 },
  );
}
