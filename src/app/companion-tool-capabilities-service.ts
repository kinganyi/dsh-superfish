/**
 * Owner-facing application service for Companion tool capabilities (Phase II P3).
 *
 * This is a thin, read-mostly projection over `CompanionCapabilityRegistryStore`: it validates the
 * strict configure body, binds the owner through the store (never through the body), and maps store
 * records to safe owner DTOs (no raw `inputSchema`, no `ownerId` / `configuredById`, no actor
 * fields on catalog items, no tokens).
 *
 * It performs NO manifest registration (the registry stays empty until trusted host code registers
 * a capability), NO tool discovery, NO grant issuance, NO call counting and NO invocation/execution.
 * `auto_allowed_candidate` is a derived risk floor and policy candidate only: a future Host Gateway
 * must still resolve the policy for the exact scope before any call.
 */
import {
  COMPANION_CAPABILITY_LIMITS as LIMITS,
  CompanionCapabilityRegistryError,
  type CompanionCapabilityAuditEvent,
  type CompanionCapabilityBudget,
  type CompanionCapabilityEffectKind,
  type CompanionCapabilityManifest,
  type CompanionCapabilityOwnerConfig,
  type CompanionCapabilityRiskClass,
  type CompanionCapabilityRiskFloor,
  type CompanionCapabilitySource,
  type ConfigureCompanionCapabilityOwnerInput,
} from "../domain/companion-capability-registry.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import type { CompanionCapabilityRegistryStore } from "../storage/companion-capability-registry-store.ts";

export const COMPANION_TOOL_CAPABILITIES_PAGE = Object.freeze({
  defaultLimit: 20,
  maxLimit: 50,
} as const);

const ROUTE_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  CAPABILITY_INVALID: "工具能力配置无效，请检查填写内容。",
  CAPABILITY_FORBIDDEN: "工具能力配置不接受调用方指定归属、风险或版本字段。",
  CAPABILITY_NOT_FOUND: "没有找到这个工具能力。",
  CAPABILITY_CONFLICT: "配置版本已变化，请刷新后重试。",
  CAPABILITY_RISK_CEILING: "该能力的风险下限不允许自动放行，每次都需要主人确认。",
  CAPABILITY_STORAGE_FAILED: "工具能力配置保存失败，未写入。",
  COMPANION_CAPABILITY_DISABLED: "工具能力配置未启用。",
  COMPANION_CAPABILITY_ERROR: "工具能力操作未完成，请稍后重试。",
  // Fixed, content-free host-Gateway execution errors (owner-confirmed read-only channel).
  CAPABILITY_DENIED: "能力访问策略拒绝执行。",
  CAPABILITY_UNSUPPORTED: "该能力不支持在当前宿主只读通道中执行。",
  CAPABILITY_BUDGET_EXCEEDED: "该能力的调用预算已用尽，请稍后再试。",
  CAPABILITY_EXECUTION_FAILED: "能力执行失败，未返回结果。",
  CAPABILITY_OUTPUT_REJECTED: "能力输出不符合安全约束，已丢弃。",
  CAPABILITY_AUDIT_FAILED: "能力调用审计写入失败，未执行或未返回结果。",
});

/** Fixed, content-free owner-facing message for a capability service/route error code. */
export function companionCapabilityErrorMessage(code: string): string {
  return ROUTE_MESSAGES[code] ?? ROUTE_MESSAGES.COMPANION_CAPABILITY_ERROR!;
}

/** Safe HTTP status mapping for tool-capability owner routes. */
export function companionCapabilityErrorStatus(code: string): number {
  switch (code) {
    case "CAPABILITY_INVALID":
    case "CAPABILITY_FORBIDDEN":
      return 400;
    case "CAPABILITY_NOT_FOUND":
    case "COMPANION_CAPABILITY_DISABLED":
      return 404;
    case "CAPABILITY_CONFLICT":
      return 409;
    case "CAPABILITY_RISK_CEILING":
      return 403;
    case "CAPABILITY_DENIED":
      return 403;
    case "CAPABILITY_UNSUPPORTED":
      return 400;
    case "CAPABILITY_BUDGET_EXCEEDED":
      return 429;
    default:
      return 500;
  }
}

/** Safe owner-policy projection: no ownerId, no configuredById. */
export interface CompanionCapabilityOwnerConfigView {
  readonly capabilityId: string;
  readonly configVersion: number;
  readonly enabled: boolean;
  readonly allowAuto: boolean;
  readonly allowedScopes: readonly string[];
  readonly budget: CompanionCapabilityBudget | null;
  readonly expiresAt: string | null;
  readonly note: string | null;
  readonly configuredAt: string;
  /** Alias of `configuredAt` (both come from the store's single `configured_at` column). */
  readonly updatedAt: string;
  readonly configuredBy: "owner";
}

/** Safe catalog item: raw inputSchema / digests / internal owner binding are never projected. */
export interface CompanionToolCapabilityView {
  readonly id: string;
  readonly stableKey: string;
  readonly displayName: string;
  readonly description: string;
  readonly source: CompanionCapabilitySource;
  readonly sourceRef: string;
  readonly riskClass: CompanionCapabilityRiskClass;
  readonly effectKind: CompanionCapabilityEffectKind;
  readonly idempotent: boolean;
  readonly productionReady: boolean;
  /** Host manifest flag (immutable; the owner switch above this is `ownerConfig.enabled`). */
  readonly manifestEnabled: boolean;
  readonly riskFloor: CompanionCapabilityRiskFloor;
  readonly registeredAt: string;
  readonly updatedAt: string;
  readonly ownerConfig: CompanionCapabilityOwnerConfigView | null;
}

export interface CompanionToolCapabilityLimitsView {
  readonly maxScopes: number;
  readonly scopeMaxChars: number;
  readonly maxCallsPerWindow: number;
  readonly windowSecondsMax: number;
  readonly noteMaxChars: number;
  readonly pageDefaultLimit: number;
  readonly pageMaxLimit: number;
}

export interface CompanionToolCapabilitiesSnapshot {
  readonly capabilities: readonly CompanionToolCapabilityView[];
  readonly limits: CompanionToolCapabilityLimitsView;
}

export interface CompanionCapabilityHistoryPage {
  readonly capabilityId: string;
  readonly items: readonly CompanionCapabilityOwnerConfigView[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

/** Read-only audit projection. Never includes tokens/secrets (none are stored). */
export interface CompanionCapabilityAuditView {
  readonly id: string;
  readonly actor: { readonly kind: "owner" | "host"; readonly id: string };
  readonly action: "register" | "configure";
  readonly targetId: string;
  readonly configVersion: number;
  readonly reason: string | null;
  readonly created_at: string;
}

export interface CompanionCapabilityAuditPage {
  readonly capabilityId: string | null;
  readonly items: readonly CompanionCapabilityAuditView[];
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
}

export interface CompanionCapabilityConfigureResult {
  readonly capability: CompanionToolCapabilityView;
  readonly ownerConfig: CompanionCapabilityOwnerConfigView;
}

export interface CompanionCapabilityPageOptions {
  readonly limit?: number;
  readonly offset?: number;
}

const CONFIGURE_ALLOWED = new Set([
  "capabilityId", "enabled", "allowAuto", "allowedScopes", "budget", "expiresAt", "note",
  "expectedConfigVersion",
]);
const CONFIGURE_FORBIDDEN = new Set([
  "actor", "ownerId", "owner_id", "riskFloor", "risk_floor", "riskClass", "risk_class",
  "effectKind", "effect_kind", "idempotent", "configVersion", "config_version", "version",
  "configuredAt", "configured_at", "configuredBy", "configured_by", "configuredById", "configured_by_id",
  "approvedBy", "approved_by", "grant", "token", "secret", "policy", "enabledBy", "enabled_by",
  "id", "now",
]);

const CAPABILITY_ID_RE = /^cp_[A-Za-z0-9_-]{1,125}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function fail<T = never>(code: string): DomainResult<T> {
  return errResult<T>(code, companionCapabilityErrorMessage(code));
}

function mapOwnerConfig(config: CompanionCapabilityOwnerConfig): CompanionCapabilityOwnerConfigView {
  return {
    capabilityId: config.capabilityId,
    configVersion: config.configVersion,
    enabled: config.enabled,
    allowAuto: config.allowAuto,
    allowedScopes: Object.freeze([...config.allowedScopes]),
    budget: config.budget
      ? Object.freeze({ maxCallsPerWindow: config.budget.maxCallsPerWindow, windowSeconds: config.budget.windowSeconds })
      : null,
    expiresAt: config.expiresAt,
    note: config.note,
    configuredAt: config.configuredAt,
    updatedAt: config.configuredAt,
    configuredBy: "owner",
  };
}

function mapCapability(
  manifest: CompanionCapabilityManifest,
  config: CompanionCapabilityOwnerConfig | null,
): CompanionToolCapabilityView {
  return {
    id: manifest.id,
    stableKey: manifest.stableKey,
    displayName: manifest.displayName,
    description: manifest.description,
    source: manifest.source,
    sourceRef: manifest.sourceRef,
    riskClass: manifest.riskClass,
    effectKind: manifest.effectKind,
    idempotent: manifest.idempotent,
    productionReady: manifest.productionReady,
    manifestEnabled: manifest.enabled,
    riskFloor: manifest.riskFloor,
    registeredAt: manifest.registeredAt,
    updatedAt: manifest.updatedAt,
    ownerConfig: config ? mapOwnerConfig(config) : null,
  };
}

function mapAudit(event: CompanionCapabilityAuditEvent): CompanionCapabilityAuditView {
  return {
    id: String(event.seq),
    actor: Object.freeze({ kind: event.actor.kind, id: event.actor.id }),
    action: event.action,
    targetId: event.capabilityId,
    configVersion: event.targetVersion,
    reason: event.reason,
    created_at: event.at,
  };
}

export class CompanionToolCapabilitiesService {
  private readonly store: CompanionCapabilityRegistryStore;

  constructor(store: CompanionCapabilityRegistryStore) {
    this.store = store;
  }

  private failure(error: unknown): DomainResult<never> {
    if (error instanceof CompanionCapabilityRegistryError) return fail(error.code);
    return fail("CAPABILITY_STORAGE_FAILED");
  }

  /** Full safe snapshot for the owner UI. No inputSchema, ownerId, actor or token fields. */
  snapshot(): DomainResult<CompanionToolCapabilitiesSnapshot> {
    try {
      const configs = new Map(this.store.listOwnerConfigs().map((config) => [config.capabilityId, config]));
      const capabilities = this.store.listCapabilities()
        .map((manifest) => mapCapability(manifest, configs.get(manifest.id) ?? null));
      return okResult({
        capabilities: Object.freeze(capabilities),
        limits: Object.freeze({
          maxScopes: LIMITS.maxScopes,
          scopeMaxChars: LIMITS.scopeMaxChars,
          maxCallsPerWindow: LIMITS.maxCallsPerWindowMax,
          windowSecondsMax: LIMITS.windowSecondsMax,
          noteMaxChars: LIMITS.noteMaxChars,
          pageDefaultLimit: COMPANION_TOOL_CAPABILITIES_PAGE.defaultLimit,
          pageMaxLimit: COMPANION_TOOL_CAPABILITIES_PAGE.maxLimit,
        }),
      });
    } catch (error) {
      return this.failure(error);
    }
  }

  /** Immutable owner-policy history for one capability, newest first, strictly bounded. */
  history(
    capabilityId: string,
    options: CompanionCapabilityPageOptions = {},
  ): DomainResult<CompanionCapabilityHistoryPage> {
    const page = normalizePage(options);
    if (!page) return fail("CAPABILITY_INVALID");
    if (typeof capabilityId !== "string" || !CAPABILITY_ID_RE.test(capabilityId)) return fail("CAPABILITY_INVALID");
    try {
      const rows = this.store.listConfigHistory(capabilityId, { limit: page.limit + 1, offset: page.offset });
      const items = rows.slice(0, page.limit).map(mapOwnerConfig);
      return okResult({
        capabilityId,
        items: Object.freeze(items),
        limit: page.limit,
        offset: page.offset,
        hasMore: rows.length > page.limit,
      });
    } catch (error) {
      return this.failure(error);
    }
  }

  /** Append-only audit page, newest first. Optional capability filter; no token fields exist. */
  audit(options: CompanionCapabilityPageOptions & { readonly capabilityId?: string } = {}): DomainResult<CompanionCapabilityAuditPage> {
    const page = normalizePage(options);
    if (!page) return fail("CAPABILITY_INVALID");
    const rawCapabilityId = (options as Record<string, unknown>).capabilityId;
    let capabilityId: string | undefined;
    if (rawCapabilityId !== undefined) {
      if (typeof rawCapabilityId !== "string" || !CAPABILITY_ID_RE.test(rawCapabilityId)) return fail("CAPABILITY_INVALID");
      capabilityId = rawCapabilityId;
    }
    try {
      const rows = this.store.listAudit({
        ...(capabilityId !== undefined ? { capabilityId } : {}),
        limit: page.limit + 1,
        offset: page.offset,
      });
      const items = rows.slice(0, page.limit).map(mapAudit);
      return okResult({
        capabilityId: capabilityId ?? null,
        items: Object.freeze(items),
        limit: page.limit,
        offset: page.offset,
        hasMore: rows.length > page.limit,
      });
    } catch (error) {
      return this.failure(error);
    }
  }

  /**
   * Strict owner configuration: only the whitelisted body fields are read; the owner identity,
   * manifest risk, version and approval live only in the host-bound store. Unknown or forged
   * fields are rejected before any store call (zero write).
   */
  configure(raw: unknown): DomainResult<CompanionCapabilityConfigureResult> {
    if (!isPlainRecord(raw)) return fail("CAPABILITY_INVALID");
    for (const key of Object.keys(raw)) {
      if (CONFIGURE_ALLOWED.has(key)) continue;
      if (CONFIGURE_FORBIDDEN.has(key)) return fail("CAPABILITY_FORBIDDEN");
      return fail("CAPABILITY_INVALID");
    }
    const input: Record<string, unknown> = { capabilityId: raw.capabilityId, enabled: raw.enabled };
    for (const key of ["allowAuto", "allowedScopes", "budget", "expiresAt", "note", "expectedConfigVersion"]) {
      if (raw[key] !== undefined) input[key] = raw[key];
    }
    let result: DomainResult<CompanionCapabilityOwnerConfig>;
    try {
      result = this.store.configureCapabilityOwner(input as unknown as ConfigureCompanionCapabilityOwnerInput);
    } catch (error) {
      return this.failure(error);
    }
    if (!result.ok) return fail(result.code);
    const capabilityId = result.data.capabilityId;
    try {
      const manifest = this.store.getCapability(capabilityId);
      const config = this.store.getOwnerConfig(capabilityId);
      if (!manifest || !config) return fail("CAPABILITY_STORAGE_FAILED");
      return okResult({ capability: mapCapability(manifest, config), ownerConfig: mapOwnerConfig(config) });
    } catch (error) {
      return this.failure(error);
    }
  }
}

function normalizePage(options: CompanionCapabilityPageOptions): { readonly limit: number; readonly offset: number } | null {
  if (!isPlainRecord(options)) return null;
  for (const key of Object.keys(options)) {
    if (key !== "limit" && key !== "offset" && key !== "capabilityId") return null;
  }
  const limit = options.limit === undefined ? COMPANION_TOOL_CAPABILITIES_PAGE.defaultLimit : options.limit;
  const offset = options.offset === undefined ? 0 : options.offset;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
    || limit > COMPANION_TOOL_CAPABILITIES_PAGE.maxLimit) return null;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return null;
  return { limit, offset };
}
