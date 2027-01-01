import {
  PLACEMENT_RUNTIMES, type PlacementTier, type RuntimeKind, type SessionLedgerStore,
} from "../../storage/session-ledger-store.ts";

export type PrivacyLevel = "public" | "internal" | "private" | "strict_local";
export interface PlacementRequirements {
  privacyLevel: PrivacyLevel;
  requiredCapabilities?: readonly string[];
  maxCost?: number;
  maxLatencyMs?: number;
}
export interface PlacementCandidate {
  tier: PlacementTier; runtimeKind?: RuntimeKind; capabilities: readonly string[];
  costPerHour: number; qualityScore: number; privacyLevel?: PrivacyLevel; latencyMs: number;
}
export interface PlacementChoice {
  tier: PlacementTier; runtimeKind?: RuntimeKind; reason?: string;
}
export interface RankedPlacement extends PlacementCandidate {
  runtimeKind: RuntimeKind; score: number; reasons: string[];
}
export interface PlacementPreview {
  ranked: RankedPlacement[];
  excluded: Array<{ tier: PlacementTier; reason: string }>;
}
export class PlacementError extends Error {
  readonly code = "INVALID_PLACEMENT";
  constructor() { super("INVALID_PLACEMENT"); }
}
const PRIVACY = { public: 0, internal: 1, private: 2, strict_local: 3 } as const;
const LOCAL = new Set<PlacementTier>(["L0_local_root", "L1_local_headless", "L2_local_cli"]);
const nonNegative = (n: number): boolean => Number.isFinite(n) && n >= 0;
function capabilities(values: readonly string[]): boolean {
  return Array.isArray(values) && values.every(v => typeof v === "string" && v.trim().length > 0);
}
function validChoice(choice: PlacementChoice): boolean {
  return !!choice && typeof choice.tier === "string" && Object.hasOwn(PLACEMENT_RUNTIMES, choice.tier) &&
    (choice.runtimeKind === undefined || choice.runtimeKind === PLACEMENT_RUNTIMES[choice.tier]);
}
function exclusion(req: PlacementRequirements, c: PlacementCandidate, level: PrivacyLevel): string | null {
  if (req.privacyLevel === "strict_local" && !LOCAL.has(c.tier)) return "这项工作只能在本机运行";
  if (req.privacyLevel === "private" && c.tier === "L5_cloud") return "私密内容不能交给云端处理";
  if (PRIVACY[level] < PRIVACY[req.privacyLevel]) return "此位置的隐私保护不足";
  if (!(req.requiredCapabilities ?? []).every(cap => c.capabilities.includes(cap))) return "缺少这项工作需要的能力";
  if (req.maxCost !== undefined && c.costPerHour > req.maxCost) return "每小时费用超过上限";
  if (req.maxLatencyMs !== undefined && c.latencyMs > req.maxLatencyMs) return "响应时间超过上限";
  return null;
}

/** Fixed scales keep scores stable when a new candidate is added. Lower cost and latency score higher. */
export function scorePlacements(requirements: PlacementRequirements, candidates: readonly PlacementCandidate[]): PlacementPreview {
  const req = requirements;
  if (!req || typeof req.privacyLevel !== "string" || !Object.hasOwn(PRIVACY, req.privacyLevel) ||
      !Array.isArray(candidates) || (req.requiredCapabilities !== undefined && !capabilities(req.requiredCapabilities)) ||
      (req.maxCost !== undefined && !nonNegative(req.maxCost)) ||
      (req.maxLatencyMs !== undefined && !nonNegative(req.maxLatencyMs))) throw new PlacementError();
  const ranked: RankedPlacement[] = [], excluded: PlacementPreview["excluded"] = [];
  const list: readonly PlacementCandidate[] = candidates;
  for (const c of list) {
    if (!validChoice(c) || !capabilities(c.capabilities) || !nonNegative(c.costPerHour) ||
        !nonNegative(c.qualityScore) || c.qualityScore > 100 || !nonNegative(c.latencyMs) ||
        (c.privacyLevel !== undefined && (typeof c.privacyLevel !== "string" || !Object.hasOwn(PRIVACY, c.privacyLevel)))) {
      throw new PlacementError();
    }
    // A remote label cannot promote a remote tier to local, even if the provider claims it can.
    const maxLevel = LOCAL.has(c.tier) ? "strict_local" : c.tier === "L5_cloud" ? "internal" : "private";
    const level = c.privacyLevel !== undefined && PRIVACY[c.privacyLevel] < PRIVACY[maxLevel] ? c.privacyLevel : maxLevel;
    const reason = exclusion(req, c, level);
    if (reason) { excluded.push({ tier: c.tier, reason }); continue; }
    const score = 35 * (c.qualityScore / 100) + 25 / (1 + c.costPerHour) +
      20 * (PRIVACY[level] / 3) + 20 / (1 + c.latencyMs / 1000);
    const reasons = [
      c.qualityScore >= 80 ? "质量评分较高" : "质量评分偏低，已扣分",
      c.costPerHour === 0 ? "无需额外费用" : `每小时费用 ${c.costPerHour}，按费用扣分`,
      level === "strict_local" ? "内容留在本机" : "满足隐私要求，保护程度影响评分",
      c.latencyMs <= 200 ? "响应较快" : `响应约 ${c.latencyMs} 毫秒，已按等待时间扣分`,
    ];
    // Project only the known fields: do not echo arbitrary provider metadata to the route.
    ranked.push({ tier: c.tier, runtimeKind: PLACEMENT_RUNTIMES[c.tier], capabilities: [...c.capabilities],
      costPerHour: c.costPerHour, qualityScore: c.qualityScore, privacyLevel: level, latencyMs: c.latencyMs,
      score: Math.round(score * 10000) / 10000, reasons });
  }
  ranked.sort((a, b) => b.score - a.score || a.tier.localeCompare(b.tier));
  return { ranked, excluded };
}
export function previewPlacement(requirements: PlacementRequirements, candidates: readonly PlacementCandidate[]): PlacementPreview {
  return scorePlacements(requirements, candidates);
}
export function applyPlacement(ledger: Pick<SessionLedgerStore, "assignPlacement">, sessionUid: string,
  choice: PlacementChoice, actor: string) {
  if (!validChoice(choice) || (choice.reason !== undefined && typeof choice.reason !== "string")) throw new PlacementError();
  return ledger.assignPlacement(sessionUid, choice.tier, PLACEMENT_RUNTIMES[choice.tier], choice.reason ?? "已确认运行位置", actor);
}
