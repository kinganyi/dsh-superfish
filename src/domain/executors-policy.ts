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
}

export interface AiBudgetView {
  readonly scope: string;
  readonly limitUnits: number;
  readonly updatedAt: string;
}

export const DECIDER_KINDS = [
  "distill",
  "extract",
  "review",
  "assign",
  "function_candidate",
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

export const HUMAN_GATED_CAPABILITIES = new Set<string>([
  "executor.outbound",
  "channel.send",
  "publish.external",
  "memory.forget",
]);

const MUTATING_OR_EXEC_RE = /\.(write|exec|dispatch|outbound|send|delete|forget|publish|admin)$/i;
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
  readonly actorKind: "human" | "principal" | "citizen" | "bot" | "worker" | "plugin" | "panel";
  readonly actorId: string;
  readonly capability: string;
  readonly scopeKind: PolicyView["scopeKind"];
  readonly scopeId: string;
  readonly capabilityTier?: ExecutorCapabilityTier;
  /** True ONLY when backed by an approved human gate record or direct verified owner confirmation. */
  readonly humanApprovalVerified?: boolean;
  readonly nowIso?: string;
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
  if (p.revokedAt !== null) return false;
  if (p.expiresAt !== null && p.expiresAt <= nowIso) return false;
  return true;
}

function matchesPolicy(p: PolicyView, input: SixLayerPolicyInput): boolean {
  const subjectKindMatch =
    p.subjectKind === input.actorKind || (input.actorKind === "human" && p.subjectKind === "principal");
  if (!subjectKindMatch) return false;
  if (p.subjectId !== "*" && p.subjectId !== input.actorId) return false;
  if (p.capability !== "*" && p.capability !== input.capability) return false;
  const scopeKindMatch = p.scopeKind === "global" || p.scopeKind === input.scopeKind;
  if (!scopeKindMatch) return false;
  if (p.scopeId !== "*" && p.scopeId !== "global" && p.scopeId !== input.scopeId) return false;
  return true;
}

/**
 * Deterministic 6-layer fail-closed policy evaluation.
 */
export function evaluateSixLayerPolicy(
  policies: readonly PolicyView[],
  input: SixLayerPolicyInput,
): SixLayerPolicyVerdict {
  const now = input.nowIso ?? new Date().toISOString();
  const actorId = input.actorId.trim();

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
  if (input.actorKind !== "human" && /^human:/i.test(actorId)) {
    return {
      allowed: false,
      layer: "L1_identity",
      reason: "检测到非人类主体伪造 human: 前缀身份，按安全策略立即拒绝",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  const active = policies.filter((p) => isPolicyActive(p, now));

  // Layer 2: Explicit DENY overrides every allow (including human owner)
  const denyMatch = active.find((p) => p.effect === "deny" && matchesPolicy(p, input));
  if (denyMatch) {
    return {
      allowed: false,
      layer: "L2_explicit_deny",
      reason: denyMatch.reason || `被显式拒绝策略 ${denyMatch.policyId} 拦截`,
      matchedPolicyId: denyMatch.policyId,
      requiresHumanGate: false,
    };
  }

  // Layer 4 pre-check: capability tier restriction
  if (input.capabilityTier === "restricted" && MUTATING_OR_EXEC_RE.test(input.capability)) {
    return {
      allowed: false,
      layer: "L4_capability_tier",
      reason: `执行器处于受限档位（restricted），禁止执行能力 ${input.capability}`,
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  // Layer 5: Outbound & destructive Human Gate — NEVER auto-approved by bot/worker/plugin policies!
  const isHumanGated = HUMAN_GATED_CAPABILITIES.has(input.capability);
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
  if (input.actorKind === "human") {
    return {
      allowed: true,
      layer: "L6_allowed_audited",
      reason: isHumanGated ? "人类所有者显式确认通过 Layer 5/6 人门" : "人类所有者显式身份校验通过",
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  const allowMatch = active.find((p) => p.effect === "allow" && matchesPolicy(p, input));
  if (!allowMatch) {
    return {
      allowed: false,
      layer: "L3_grant_match",
      reason: `未找到匹配 ${input.actorKind}:${actorId} 对 ${input.capability} (${input.scopeKind}/${input.scopeId}) 的有效授权`,
      matchedPolicyId: null,
      requiresHumanGate: false,
    };
  }

  return {
    allowed: true,
    layer: "L6_allowed_audited",
    reason: allowMatch.reason || `已命中策略授权 ${allowMatch.policyId}`,
    matchedPolicyId: allowMatch.policyId,
    requiresHumanGate: false,
  };
}
