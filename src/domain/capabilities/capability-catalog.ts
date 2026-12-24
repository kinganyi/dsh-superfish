import { createHash } from "node:crypto";
import { canonicalJson } from "../events-hashchain.ts";
import { classifyRisk, SIDE_EFFECT_DEFAULT_POLICY, type PolicyEffect, type RiskLevel, type SideEffect } from "./risk-taxonomy.ts";

export const CAPABILITY_SOURCES = ["builtin_tool", "mcp", "superfish_action", "external_executor", "automation"] as const;
export type CapabilitySource = typeof CAPABILITY_SOURCES[number];

export interface CapabilityDescriptor {
  id: string;
  source: CapabilitySource;
  title: string;
  description: string;
  riskLevel: RiskLevel;
  sideEffect: SideEffect;
  inputSchema?: Record<string, unknown>;
  defaultPolicy: PolicyEffect;
  requiredScopes: string[];
  enabled: boolean;
}

export interface CatalogFilter {
  source?: CapabilitySource;
  riskLevel?: RiskLevel;
  enabled?: boolean;
  limit?: number;
}

export interface CatalogSyncResult { added: number; updated: number; unchanged: number; disabled: number }

export class CapabilityInputError extends Error {
  constructor() { super("能力或规则信息不完整，请检查后重试"); }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0");
}

export function isCapabilityId(value: unknown): value is string {
  return isText(value) && !/[\s*]/u.test(value) && value.split(".").every(Boolean);
}

export function isPolicyEffect(value: unknown): value is PolicyEffect {
  return value === "allow" || value === "deny" || value === "require_approval";
}

export function isScopeList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isText);
}

export function sha256Json(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Trust only declared fields; a lower claimed risk never overrides the side-effect floor. */
export function normalizeCapability(value: unknown): CapabilityDescriptor {
  if (!isRecord(value) || !isCapabilityId(value.id) || !CAPABILITY_SOURCES.some((v) => v === value.source)
    || !isText(value.title) || typeof value.description !== "string" || !isScopeList(value.requiredScopes)
    || typeof value.enabled !== "boolean" || typeof value.sideEffect !== "string"
    || !Object.hasOwn(SIDE_EFFECT_DEFAULT_POLICY, value.sideEffect)
    || (value.inputSchema !== undefined && !isRecord(value.inputSchema))
    || (value.defaultPolicy !== undefined && !isPolicyEffect(value.defaultPolicy))
    || (value.riskLevel !== undefined && value.riskLevel !== "L0" && value.riskLevel !== "L1" && value.riskLevel !== "L2")) {
    throw new CapabilityInputError();
  }
  const sideEffect = value.sideEffect as SideEffect;
  const floor = classifyRisk({ id: value.id, sideEffect }).riskLevel;
  const riskLevel = value.riskLevel && value.riskLevel > floor ? value.riskLevel : floor;
  return {
    id: value.id, source: value.source as CapabilitySource, title: value.title, description: value.description,
    riskLevel, sideEffect, requiredScopes: [...new Set(value.requiredScopes)].sort(), enabled: value.enabled,
    defaultPolicy: value.defaultPolicy ?? (riskLevel === "L2" ? "require_approval" : SIDE_EFFECT_DEFAULT_POLICY[sideEffect]),
    ...(value.inputSchema === undefined ? {} : { inputSchema: value.inputSchema }),
  };
}
