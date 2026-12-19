/**
 * Layer 0 Pure Domain — External Command & Executors + Strict 6-Layer Policy Engine.
 *
 * Security Invariants:
 *  - ZERO weak string-prefix privilege escalation (e.g., `actorId.startsWith("human:")` is NEVER trusted!).
 *  - Explicit `deny` overrides every `allow` (including human owner).
 *  - Layer 5/6 Outbound & Destructive capabilities (`executor.outbound`, `channel.send`,
 *    `publish.external`, `memory.forget`) ALWAYS require explicit verified human gate approval.
 *  - Executor command validation blocks shell metacharacters before `execFile` is ever called.
 */
import { nowIso } from "./ids.ts";
import { hasPathTraversal, isSameOrSubPathKey, normalizeConstraintPathKey } from "./path-utils.ts";

export type ExecutorKind = "cli_codex" | "cli_kimi" | "cli_claude" | "cli_custom" | "channel_webhook";
export type ExecutorCwdPolicy = "project_root" | "explicit" | "readonly";
export type ExecutorCapabilityTier = "local" | "remote" | "restricted";
export type ExecutorProbeStatus = "unknown" | "ready" | "unavailable";

export interface ExecutorView {
  readonly executorId: string;
  readonly kind: ExecutorKind;
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly cwdPolicy: ExecutorCwdPolicy;
  readonly capabilityTier: ExecutorCapabilityTier;
  readonly enabled: boolean;
  readonly lastProbeStatus: ExecutorProbeStatus;
  readonly lastProbeAt: string | null;
  readonly lastProbeDetail: string;
  readonly config: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PolicyView {
  readonly policyId: string;
  readonly subjectKind: "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly subjectId: string;
  readonly capability: string;
  readonly scopeKind: "project" | "stream" | "repo" | "worktree" | "doc" | "session" | "memory_scope" | "channel" | "host" | "global";
  readonly scopeId: string;
  readonly effect: "allow" | "deny";
  readonly constraints: Record<string, unknown>;
  readonly grantedBy: string | null;
  readonly grantedAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly reason: string | null;
}

export type ActorKind = "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";

export interface AttributionEnvelope {
  readonly actorKind: ActorKind;
  readonly actorId: string;
  readonly onBehalfOf: string | null;
  readonly recordedBy: string;
  readonly delegationRef: string | null;
}

export interface AttributionValidationResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly missingSlots?: readonly string[];
}

/**
 * Validates the 4-slot attribution contract (`actor`, `onBehalfOf`, `recordedBy`, `delegationRef`).
 * When `requireAllFourSlots` is true (e.g., high-risk/human-gated approvals or delegated overrides),
 * every slot must be non-empty.
 */
export function validateAttributionEnvelope(
  envelope: Partial<AttributionEnvelope> | null | undefined,
  options: { readonly requireAllFourSlots?: boolean } = {},
): AttributionValidationResult {
  if (!envelope) {
    return {
      ok: false,
      reason: "缺少四格归属留痕信封（actor / onBehalfOf / recordedBy / delegationRef）",
      missingSlots: ["actorId", "onBehalfOf", "recordedBy", "delegationRef"],
    };
  }
  const missing: string[] = [];
  const actorId = typeof envelope.actorId === "string" ? envelope.actorId.trim() : "";
  const recordedBy = typeof envelope.recordedBy === "string" ? envelope.recordedBy.trim() : "";
  const onBehalfOf = typeof envelope.onBehalfOf === "string" ? envelope.onBehalfOf.trim() : "";
  const delegationRef = typeof envelope.delegationRef === "string" ? envelope.delegationRef.trim() : "";

  if (!actorId) missing.push("actorId");
  if (!recordedBy) missing.push("recordedBy");
  if (options.requireAllFourSlots) {
    if (!onBehalfOf) missing.push("onBehalfOf");
    if (!delegationRef) missing.push("delegationRef");
  }
  if (envelope.actorKind && envelope.actorKind !== "human" && /^human:/i.test(actorId)) {
    return {
      ok: false,
      reason: "检测到非人类主体伪造 human: 前缀身份，按安全策略拒绝",
    };
  }
  if (missing.length > 0) {
    return {
      ok: false,
      reason: `四格归属留痕缺失必填字段：${missing.join(", ")}`,
      missingSlots: missing,
    };
  }
  return { ok: true };
}

export interface AuditRowView {
  readonly auditId: string;
  readonly ts: string;
  readonly actorKind: string;
  readonly actorId: string;
  readonly action: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly decision: "allow" | "deny";
  readonly reason: string;
  readonly traceId: string;
  readonly eventId: string | null;
  readonly onBehalfOf?: string | null;
  readonly recordedBy?: string;
  readonly delegationRef?: string | null;
}

export interface AiBudgetView {
  readonly scope: string;
  readonly limitUnits: number;
  readonly updatedAt: string;
}

/**
 * v2.7 C2 (#7) — destructive system intent (`sf_destructive_intents`).
 *
 * A BOT may only *propose* one of these (`phase: "pending"`); executing it is a human-gated,
 * irreversible boundary and is NEVER allowed through `EngineForTools`. The `token` is a
 * 32-character deterministic confirmation token; `contentHash` pins the exact subject payload so a
 * stale approval cannot silently destroy a memory that changed after the request was filed.
 */
export interface DestructiveIntentView {
  readonly intentId: string;
  readonly action: "memory.forget";
  readonly subjectKind: "memory";
  readonly subjectId: string;
  readonly scopeKind: string;
  readonly scopeId: string;
  readonly contentHash: string;
  readonly token: string;
  readonly phase: "pending" | "deleted" | "failed";
  readonly reason: string;
  readonly requestedBy: string;
  readonly approvedBy: string;
  readonly errorCode: string;
  readonly recordedAt: string;
  readonly settledAt: string | null;
}

export const DECIDER_KINDS = [
  "distill",
  "extract",
  "review",
  "assign",
  "function_candidate",
  "taste_distill",
  "function_draft",
  "memory_consolidate",
] as const;

export type DeciderKind = (typeof DECIDER_KINDS)[number];

export function isValidDeciderKind(kind: string): kind is DeciderKind {
  return (DECIDER_KINDS as readonly string[]).includes(kind);
}

export interface DeciderView {
  readonly deciderId: string;
  readonly kind: string;
  readonly tierTag: string;
  readonly targetKind: "model" | "impl";
  readonly targetRef: string;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Outcome of `DELETE /settings/deciders/:deciderId`.
 *  - `DECIDER_NOT_FOUND`: no such decider row.
 *  - `DECIDER_IN_USE`: a `status = 'running'` AI task still references it. Detaching that FK would
 *    violate `sf_ai_tasks`' CHECK (`status <> 'running' OR decider_id IS NOT NULL`) AND would break
 *    an in-flight task, so deletion is refused instead of silently corrupting the row.
 */
export type DeciderDeleteResult =
  | {
      readonly ok: true;
      readonly deleted: DeciderView;
      readonly detachedTasks: number;
    }
  | { readonly ok: false; readonly code: "DECIDER_NOT_FOUND" }
  | { readonly ok: false; readonly code: "DECIDER_IN_USE"; readonly runningTasks: number };

export interface BackupEntryView {
  readonly name: "control.sqlite" | "memory.sqlite" | "corpus.sqlite";
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface BackupManifestView {
  readonly backupId: string;
  readonly backupDir: string;
  readonly createdAt: string;
  readonly files: readonly BackupEntryView[];
}

export interface BackupCorpusVolumeSummary {
  readonly volumeId: string;
  readonly fileName: string;
  readonly sha256: string;
  readonly status: string;
}

export interface RunOnlineBackupOptions {
  readonly includeCorpus?: boolean;
  readonly corpusDbPath?: string;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummary[];
}

export interface TieredBackupManifestView extends BackupManifestView {
  readonly mode?: "fast" | "full";
  readonly includeCorpus?: boolean;
  readonly skippedDatabases?: readonly string[];
  readonly corpusDbPath?: string | null;
  readonly corpusVolumesSummary?: readonly BackupCorpusVolumeSummary[];
}

export const HUMAN_GATED_CAPABILITIES = new Set<string>([
  "function.publish",
  "function.criteria.approve",
  "bot.avoid.freeze",
  "bot.writer.takeover",
  "policy.manage",
  "executor.outbound",
  "channel.send",
  "publish.external",
  "memory.forget",
  "destructive.intent.execute",
  // v2.7 C2 (#2): cross-session memory admission — a proposal may be prepared by a BOT/worker, but
  // publishing it into a shared scope is the owner's signature. BOTs can never pass Layer 5 here.
  "mem_admission.admit",
]);

const MUTATING_OR_EXEC_RE = /\.(write|exec|dispatch|outbound|send|delete|forget|publish|admin|freeze|takeover|manage)$/i;
const SHELL_META_RE = /[;&|`$><\r\n]/;

export function validateExecutorCommand(kind: ExecutorKind, command: string): {
  readonly ok: boolean;
  readonly reason?: string;
} {
  const trimmed = command.trim();
  if (kind === "channel_webhook") {
    if (!trimmed) return { ok: true }; // Allowed empty while disabled/reserved
    if (!/^https:\/\/[^\s]+$/i.test(trimmed)) {
      return { ok: false, reason: "外发通道地址必须使用 HTTPS URL（禁止 http 或非法字符）" };
    }
    return { ok: true };
  }
  if (!trimmed) {
    return { ok: false, reason: "CLI 执行器命令名不能为空" };
  }
  if (SHELL_META_RE.test(trimmed)) {
    return { ok: false, reason: "命令名包含危险 Shell 元字符，已拒绝" };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, reason: "命令名应为可执行文件名或路径，参数请填在参数数组中" };
  }
  return { ok: true };
}

export interface SixLayerPolicyInput {
  /** Verified actor category from transport/host layer (NEVER parsed from actorId prefix!). */
  readonly actorKind: ActorKind;
  readonly actorId: string;
  readonly capability: string;
  readonly scopeKind: PolicyView["scopeKind"];
  readonly scopeId: string;
  readonly capabilityTier?: ExecutorCapabilityTier;
  /** True ONLY when backed by an approved human gate record or direct verified owner confirmation. */
  readonly humanApprovalVerified?: boolean;
  readonly nowIso?: string;
  /** Optional evaluation context checked against `PolicyView.constraints` when present. */
  readonly targetPath?: string | null;
  readonly scopeDepth?: number;
  readonly reason?: string;
}

export interface SixLayerPolicyVerdict {
  readonly allowed: boolean;
  readonly layer:
    | "L1_identity"
    | "L2_explicit_deny"
    | "L3_grant_match"
    | "L4_capability_tier"
    | "L5_outbound_human_gate"
    | "L6_allowed_audited";
  readonly reason: string;
  readonly matchedPolicyId: string | null;
  readonly requiresHumanGate: boolean;
}

function isPolicyActive(p: PolicyView, nowIso: string): boolean {
  if (typeof p.revokedAt === "string" && p.revokedAt.trim().length > 0) return false;
  if (p.revokedAt !== null && p.revokedAt !== undefined) return false;
  if (p.expiresAt === null || p.expiresAt === undefined) return true;
  const expiresMs = Date.parse(p.expiresAt);
  const nowMs = Date.parse(nowIso);
  // Fail-closed on an unparseable expiry timestamp: an ambiguous grant is not active.
  if (!Number.isFinite(expiresMs)) return false;
  return expiresMs > (Number.isFinite(nowMs) ? nowMs : Date.now());
}

// ── Policy identity canonicalization (R-07) ────────────────────────────────────────────────────
// All policy matching goes through these pure helpers. Both the policy record and the evaluation
// input are normalized the same way, so whitespace / casing / legacy aliases can never cause an
// explicit DENY, restricted-tier block or L5 human gate to be skipped.
function canonicalActorKind(value: unknown): string {
  const kind = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (kind === "owner" || kind === "user") return "human";
  return kind;
}

function canonicalCapability(value: unknown): string {
  // Capability names are dot-delimited identifiers. Drop all whitespace so " executor . dispatch "
  // cannot evade the mutating/exec regex or the human-gated capability set.
  return typeof value === "string"
    ? value.replace(/[\s\u0000-\u001f\u007f]+/g, "").toLowerCase()
    : "";
}

function canonicalScopeKind(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function canonicalScopeId(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function canonicalActorId(value: unknown, actorKind: string): string {
  let id = typeof value === "string" ? value.trim().toLowerCase() : "";
  // `human:owner` and `owner` are the same verified human identity for policy matching.
  if (actorKind === "human" || actorKind === "principal") {
    id = id.replace(/^human:/, "");
  }
  return id;
}

/**
 * Evaluates structured `PolicyView.constraints` on an allow policy:
 *  - `requireReason: true` -> `input.reason` must be non-empty.
 *  - `maxScopeDepth: number` -> `input.scopeDepth` (or slash-depth of `targetPath`) must be `<= maxScopeDepth`.
 *  - `allowedPaths: string[]` -> `input.targetPath` must be provided and match at least one prefix.
 */
function evaluatePolicyConstraints(
  constraints: Record<string, unknown> | null | undefined,
  input: SixLayerPolicyInput,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!constraints || typeof constraints !== "object") return { ok: true };

  if (constraints.requireReason === true) {
    if (typeof input.reason !== "string" || input.reason.trim().length === 0) {
      return { ok: false, reason: "策略约束 requireReason=true，必须提供非空操作原因" };
    }
  }

  if (typeof constraints.maxScopeDepth === "number" && Number.isFinite(constraints.maxScopeDepth)) {
    const maxDepth = Math.max(0, Math.floor(constraints.maxScopeDepth));
    const observedDepth =
      typeof input.scopeDepth === "number" && Number.isFinite(input.scopeDepth)
        ? Math.max(0, Math.floor(input.scopeDepth))
        : typeof input.targetPath === "string" && input.targetPath.trim().length > 0
          ? normalizeConstraintPathKey(input.targetPath).split("/").filter(Boolean).length
          : 0;
    if (observedDepth > maxDepth) {
      return {
        ok: false,
        reason: `路径/作用域深度 ${observedDepth} 超过策略约束上限 maxScopeDepth=${maxDepth}`,
      };
    }
  }

  // `allowedPaths` is fail-closed whenever the constraint key is present: an empty list, a list of
  // blanks/placeholders or an invalid target must never silently turn into "unrestricted".
  if (Object.prototype.hasOwnProperty.call(constraints, "allowedPaths")) {
    const rawAllowed = constraints.allowedPaths;
    if (!Array.isArray(rawAllowed) || rawAllowed.length === 0) {
      return { ok: false, reason: "策略约束 allowedPaths 为空或格式非法，按 fail-closed 原则拒绝" };
    }
    const wildcardAllowed = rawAllowed.some((v) => typeof v === "string" && v.trim() === "*");
    const allowedPrefixes = rawAllowed
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0 && v.trim() !== "*")
      .map((v) => normalizeConstraintPathKey(v.trim()))
      .filter((key) => key.length > 0 && !hasPathTraversal(key));
    if (!wildcardAllowed && allowedPrefixes.length === 0) {
      return { ok: false, reason: "策略约束 allowedPaths 没有任何有效路径前缀，按 fail-closed 原则拒绝" };
    }
    const rawTarget = typeof input.targetPath === "string" ? input.targetPath.trim() : "";
    if (!rawTarget) {
      return { ok: false, reason: "策略约束 allowedPaths 要求提供目标路径" };
    }
    if (hasPathTraversal(rawTarget)) {
      return {
        ok: false,
        reason: `目标路径「${input.targetPath}」包含非法父目录穿越段（..）或 NUL 字节，已拒绝`,
      };
    }
    const target = normalizeConstraintPathKey(rawTarget);
    if (!target) {
      return { ok: false, reason: "策略约束 allowedPaths 要求提供有效目标路径" };
    }
    const matched = wildcardAllowed || allowedPrefixes.some((prefix) => isSameOrSubPathKey(target, prefix));
    if (!matched) {
      return {
        ok: false,
        reason: `目标路径「${input.targetPath}」不在策略约束 allowedPaths 允许范围内`,
      };
    }
  }

  return { ok: true };
}

function matchesPolicy(p: PolicyView, input: SixLayerPolicyInput): boolean {
  const policySubjectKind = canonicalActorKind(p.subjectKind);
  const inputActorKind = canonicalActorKind(input.actorKind);
  const subjectKindMatch =
    policySubjectKind === "*"
    || policySubjectKind === inputActorKind
    || (inputActorKind === "human" && policySubjectKind === "principal")
    || (inputActorKind === "principal" && policySubjectKind === "human");
  if (!subjectKindMatch) return false;
  const policySubjectId = canonicalActorId(p.subjectId, policySubjectKind);
  const inputActorId = canonicalActorId(input.actorId, inputActorKind);
  if (policySubjectId !== "*" && policySubjectId !== inputActorId) return false;
  const policyCapability = canonicalCapability(p.capability);
  const inputCapability = canonicalCapability(input.capability);
  if (policyCapability !== "*" && policyCapability !== inputCapability) return false;
  const policyScopeKind = canonicalScopeKind(p.scopeKind);
  const inputScopeKind = canonicalScopeKind(input.scopeKind);
  const scopeKindMatch =
    policyScopeKind === "global" || policyScopeKind === "*" || policyScopeKind === inputScopeKind;
  if (!scopeKindMatch) return false;
  const policyScopeId = canonicalScopeId(p.scopeId);
  const inputScopeId = canonicalScopeId(input.scopeId);
  if (policyScopeId !== "*" && policyScopeId !== "global" && policyScopeId !== inputScopeId) return false;
  return true;
}

/** Shared identity and explicit-deny checks. A null result NEVER constitutes a grant.
 * Callers must still prove authorization, e.g. a live, scoped project membership and link. */
export function policyVeto(
  policies: readonly PolicyView[],
  input: SixLayerPolicyInput,
): SixLayerPolicyVerdict | null {
  const now = input.nowIso ?? nowIso();
  const actorId = typeof input.actorId === "string" ? input.actorId.trim() : "";

  // Layer 1: Identity sanity — reject empty identity or spoofed `human:` prefix from non-human actors
  if (!actorId) {
    return {
      allowed: false,
      layer: "L1_identity",
      reason: "缺少有效的调用方身份标识",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }
  if (canonicalCapability(input.capability).length === 0) {
    return {
      allowed: false,
      layer: "L1_identity",
      reason: "缺少有效的策略能力标识",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }
  if (canonicalActorKind(input.actorKind) !== "human" && /^human:/i.test(actorId)) {
    return {
      allowed: false,
      layer: "L1_identity",
      reason: "检测到非人类主体伪造 human: 前缀身份，按安全策略立即拒绝",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  // Layer 2: Explicit DENY overrides every allow (including human owner)
  const denyMatch = policies.find((p) => p.effect === "deny" && isPolicyActive(p, now) && matchesPolicy(p, input));
  if (denyMatch) {
    return {
      allowed: false,
      layer: "L2_explicit_deny",
      reason: denyMatch.reason || `被显式拒绝策略 ${denyMatch.policyId} 拦截`,
      matchedPolicyId: denyMatch.policyId,
      requiresHumanGate: false,
    };
  }

  return null;
}

/** Deterministic 6-layer fail-closed policy evaluation. */
export function evaluateSixLayerPolicy(
  policies: readonly PolicyView[],
  input: SixLayerPolicyInput,
): SixLayerPolicyVerdict {
  const now = input.nowIso ?? nowIso();
  const veto = policyVeto(policies, { ...input, nowIso: now });
  if (veto) return veto;
  const actorId = typeof input.actorId === "string" ? input.actorId.trim() : "";
  const capability = canonicalCapability(input.capability);
  const actorKind = canonicalActorKind(input.actorKind);
  const active = policies.filter((p) => isPolicyActive(p, now));

  // Layer 4 pre-check: capability tier restriction
  const capabilityTier = typeof input.capabilityTier === "string" ? input.capabilityTier.trim().toLowerCase() : "";
  if (capabilityTier === "restricted" && MUTATING_OR_EXEC_RE.test(capability)) {
    return {
      allowed: false,
      layer: "L4_capability_tier",
      reason: `执行器处于受限档位（restricted），禁止执行能力 ${input.capability}`,
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  // Layer 5: Outbound & destructive Human Gate — NEVER auto-approved by bot/worker/plugin policies!
  const isHumanGated = HUMAN_GATED_CAPABILITIES.has(capability);
  if (isHumanGated && input.humanApprovalVerified !== true) {
    return {
      allowed: false,
      layer: "L5_outbound_human_gate",
      reason: `能力「${input.capability}」属于外发/不可逆边界（Layer 5/6 人门），必须先经过人类显式批准`,
      matchedPolicyId: null,
      requiresHumanGate: true,
    };
  }

  // Layer 3: Explicit grant match (human owner has implicit local grant when not denied & L5 passed)
  if (actorKind === "human") {
    return {
      allowed: true,
      layer: "L6_allowed_audited",
      reason: isHumanGated ? "人类所有者显式确认通过 Layer 5/6 人门" : "人类所有者显式身份校验通过",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  const allowCandidates = active.filter((p) => p.effect === "allow" && matchesPolicy(p, input));
  if (allowCandidates.length === 0) {
    return {
      allowed: false,
      layer: "L3_grant_match",
      reason: `未找到匹配 ${input.actorKind}:${actorId} 对 ${input.capability} (${input.scopeKind}/${input.scopeId}) 的有效授权`,
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  let firstConstraintFailure: { readonly policyId: string; readonly reason: string } | null = null;
  for (const candidate of allowCandidates) {
    const check = evaluatePolicyConstraints(candidate.constraints, input);
    if (check.ok) {
      return {
        allowed: true,
        layer: "L6_allowed_audited",
        reason: candidate.reason || `已命中策略授权 ${candidate.policyId}`,
        matchedPolicyId: candidate.policyId,
        requiresHumanGate: false,
      };
    }
    if (!firstConstraintFailure) {
      firstConstraintFailure = { policyId: candidate.policyId, reason: check.reason };
    }
  }

  return {
    allowed: false,
    layer: "L3_grant_match",
    reason: `授权策略 ${firstConstraintFailure!.policyId} 约束未满足：${firstConstraintFailure!.reason}`,
    matchedPolicyId: firstConstraintFailure!.policyId,
    requiresHumanGate: false,
  };
}
