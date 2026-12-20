/**
 * Remote Avatar Phase1A service (`src/app/avatar-service.ts`).
 *
 * The single trusted orchestration layer for:
 *   - explicit owner-gated endpoint binding/switching (Human Gate via governance kernel);
 *   - exact session -> active membership -> own avatar resolution (no BOT/default-role fallback);
 *   - dispatch with server-side ContextBundle + input staging + idempotency;
 *   - job state machine with row_version CAS, endpoint fencing token validation and cancel/recovery;
 *   - sf_avatar_outbox transport states + durable "pending report" inbox (never auto-injected);
 *   - sf_events (single hash-chained semantic ledger) + four-slot sf_audit rows;
 *   - verified artifact staging that never overwrites existing files.
 *
 * Phase1B (bridge requests/resume/ACK) and Worker v2/Relay implement the exported ports and call
 * the public relay/worker callbacks below. No arbitrary engine/station method is exposed to a model.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { AttributionEnvelope } from "../domain/governance-kernel.ts";
import { assertHumanGate } from "../domain/governance-kernel.ts";
import {
  AVATAR_LIMITS,
  avatarErr,
  avatarEndpointSummary,
  avatarJobSummary,
  avatarOk,
  canTransitionAvatarEndpoint,
  canTransitionAvatarJob,
  canTransitionAvatarOutbox,
  computeAvatarDispatchHash,
  computeAvatarContextBundleHash,
  computeAvatarInputManifestHash,
  contextRefsForHash,
  deriveAvatarIdempotencyKey,
  isTerminalAvatarJobStatus,
  isValidAvatarRuntimeCapabilities,
  normalizeAvatarDispatchInput,
  previewText,
  sha256Canonical,
  sha256Tag,
  type AvatarArtifactRecord,
  type AvatarContextBundleV1,
  type AvatarEndpointRecord,
  type AvatarEndpointState,
  type AvatarEndpointSummary,
  type AvatarError,
  type AvatarErrorCode,
  type AvatarInboxItemView,
  type AvatarInputManifestV1,
  type AvatarJobEnvelopeV1,
  type AvatarJobRecord,
  type AvatarJobStatus,
  type AvatarJobSummary,
  type AvatarOutboxRecord,
  type AvatarRelayPort,
  type AvatarResult,
  type AvatarToolCaller,
  type NormalizedAvatarDispatchInput,
} from "../domain/avatar.ts";
import { redactCorpusText, redactMetaString } from "../domain/redact.ts";
import { matchActiveSessionMembership } from "../domain/session-membership.ts";
import type { ProjectMembershipView } from "../domain/project-governance.ts";
import type { ProjectDetailView, SessionView } from "../domain/projects.ts";
import { evaluateSixLayerPolicy } from "../domain/executors-policy.ts";
import type { SqliteStorage } from "../storage/sqlite-storage.ts";
import {
  AvatarStore,
  type AvatarEndpointPatch,
  type AvatarJobPatch,
} from "../storage/avatar-store.ts";
import {
  AvatarContextError,
  buildAvatarContext,
  cleanupAvatarJobStaging,
  isInsideRoot,
  validateAvatarArtifactPath,
  type BuiltAvatarContext,
} from "./avatar-context.ts";

export type { AvatarRelayPort } from "../domain/avatar.ts";

export interface AvatarServiceConfig {
  /** Master feature flag. DEFAULT OFF: old v1/local behavior is untouched when false. */
  readonly enabled?: boolean;
  /** Root for inputs/ and artifacts/ staging; defaults to `<storage.dataDir>/avatar`. */
  readonly avatarRoot?: string;
  readonly maxContextRefs?: number;
  readonly maxContextFiles?: number;
  readonly maxContextFileBytes?: number;
  readonly maxContextTotalBytes?: number;
  readonly maxContextDepth?: number;
  readonly maxResultPreviewChars?: number;
  readonly maxEventPreviewChars?: number;
  readonly maxTimeoutSec?: number;
  readonly defaultTimeoutSec?: number;
  /** Upper bound for `mode:"wait"` polling; never an unbounded block. */
  readonly maxWaitMs?: number;
  /** When false, skips the six-layer avatar.use policy probe (tests only; production default true). */
  readonly requirePolicy?: boolean;
}

export interface AvatarServiceDeps {
  readonly storage: SqliteStorage;
  readonly config?: AvatarServiceConfig;
  readonly now?: () => string;
  readonly relay?: AvatarRelayPort;
}

export interface AvatarOwnerAction {
  readonly actorId: string;
  readonly humanApprovalVerified?: boolean;
  readonly attribution?: Partial<AttributionEnvelope>;
}

export interface AvatarBindEndpointInput {
  readonly membershipId: string;
  readonly nodeId: string;
  readonly remoteDshHome?: string;
  readonly remoteProfile?: string;
  readonly workspaceDir?: string;
  readonly protocolVersion?: number;
  readonly capabilities?: Record<string, unknown>;
  readonly enabled?: boolean;
}

export interface AvatarResolvedCaller {
  readonly session: SessionView;
  readonly membership: ProjectMembershipView;
  readonly detail: ProjectDetailView;
}

class AvatarTxError extends Error {
  readonly code: AvatarErrorCode;
  constructor(code: AvatarErrorCode, message: string) {
    super(message);
    this.name = "AvatarTxError";
    this.code = code;
  }
}

const INBOX_PENDING_STATES = ["recorded", "queued", "accepted"] as const;
const INBOX_AWAITING_ACCEPT_STATES = ["consumed"] as const;
const INBOX_ALL_STATES = ["recorded", "queued", "accepted", "consumed", "handled"] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID()}`;
}

function isoAfter(nowIso: string, addMs: number): string {
  return new Date(Date.parse(nowIso) + addMs).toISOString();
}

function emptyThroughput(): number {
  return 0;
}

export class AvatarService {
  private readonly storage: SqliteStorage;
  private readonly store: AvatarStore;
  private readonly config: Required<Omit<AvatarServiceConfig, "avatarRoot">> & { readonly avatarRoot: string };
  private readonly now: () => string;
  private relay: AvatarRelayPort | undefined;

  constructor(deps: AvatarServiceDeps) {
    this.storage = deps.storage;
    this.store = new AvatarStore(deps.storage.controlDb);
    const c = deps.config ?? {};
    this.config = {
      enabled: c.enabled === true,
      avatarRoot: c.avatarRoot ?? join(deps.storage.dataDir, "avatar"),
      maxContextRefs: c.maxContextRefs ?? AVATAR_LIMITS.maxContextRefs,
      maxContextFiles: c.maxContextFiles ?? AVATAR_LIMITS.maxContextFiles,
      maxContextFileBytes: c.maxContextFileBytes ?? AVATAR_LIMITS.maxContextFileBytes,
      maxContextTotalBytes: c.maxContextTotalBytes ?? AVATAR_LIMITS.maxContextTotalBytes,
      maxContextDepth: c.maxContextDepth ?? AVATAR_LIMITS.maxContextDepth,
      maxResultPreviewChars: c.maxResultPreviewChars ?? AVATAR_LIMITS.maxResultPreviewChars,
      maxEventPreviewChars: c.maxEventPreviewChars ?? AVATAR_LIMITS.maxEventPreviewChars,
      maxTimeoutSec: c.maxTimeoutSec ?? AVATAR_LIMITS.maxTimeoutSec,
      defaultTimeoutSec: c.defaultTimeoutSec ?? AVATAR_LIMITS.defaultTimeoutSec,
      maxWaitMs: c.maxWaitMs ?? AVATAR_LIMITS.defaultWaitMs,
      requirePolicy: c.requirePolicy !== false,
    };
    this.now = deps.now ?? (() => new Date().toISOString());
    this.relay = deps.relay;
  }

  /** Inject/swap the Relay transport port (Worker v2 / Relay milestone). */
  setRelay(relay: AvatarRelayPort | undefined): void {
    this.relay = relay;
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  get avatarRoot(): string {
    return this.config.avatarRoot;
  }

  // ── Internal helpers ─────────────────────────────────────────────────────────────────────

  private trace(prefix = "avatar"): string {
    return `${prefix}:${randomUUID()}`;
  }

  private audit(entry: {
    actorKind: string;
    actorId: string;
    action: string;
    targetKind: string;
    targetId: string;
    decision: "allow" | "deny";
    reason: string;
    traceId: string;
    eventId?: string | null;
    onBehalfOf?: string | null;
    recordedBy?: string;
    delegationRef?: string | null;
  }): void {
    try {
      this.storage.appendAudit({
        actorKind: entry.actorKind,
        actorId: entry.actorId,
        action: entry.action,
        targetKind: entry.targetKind,
        targetId: entry.targetId,
        decision: entry.decision,
        reason: entry.reason.slice(0, 500),
        traceId: entry.traceId,
        eventId: entry.eventId ?? null,
        onBehalfOf: entry.onBehalfOf ?? null,
        recordedBy: entry.recordedBy ?? "tool:superfish_remote_avatar",
        delegationRef: entry.delegationRef ?? null,
      });
    } catch {
      /* audit must never mask the service outcome */
    }
  }

  private mapError(err: unknown): AvatarError {
    if (err instanceof AvatarContextError) {
      return avatarErr(err.code as AvatarErrorCode, err.message, err.details);
    }
    if (err instanceof AvatarTxError) {
      return avatarErr(err.code, err.message);
    }
    return avatarErr("AVATAR_INTERNAL_ERROR", err instanceof Error ? err.message : String(err));
  }

  private evaluateUse(member: ProjectMembershipView, action: string): { readonly allowed: boolean; readonly reason: string } {
    if (!this.config.requirePolicy) return { allowed: true, reason: "policy check disabled by test config" };
    try {
      const policies = this.storage.listPolicies();
      const verdict = evaluateSixLayerPolicy(policies, {
        actorKind: "bot",
        actorId: member.botId,
        capability: "avatar.use",
        scopeKind: "project",
        scopeId: member.projectId,
        reason: action,
      });
      return { allowed: verdict.allowed, reason: verdict.reason };
    } catch (err) {
      return { allowed: false, reason: `policy evaluation failed: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private ownerGate(
    actor: AvatarOwnerAction,
    action: string,
    targetKind: string,
    targetId: string,
  ): { readonly ok: true; readonly attr: AttributionEnvelope } | { readonly ok: false; readonly error: AvatarError } {
    const rawActorId = typeof actor?.actorId === "string" ? actor.actorId.trim() : "";
    // The generic kernel rejects `bot_` / `worker:` / `tool:` prefixes; for an owner-only admin
    // gate we also fail closed on common non-human colon forms (bot:evil, session:..., relay:...).
    if (!rawActorId || /^(?:bot|worker|session|relay|avatar|service|plugin|system|tool)[:_]/i.test(rawActorId)) {
      try {
        this.storage.appendAudit({
          actorKind: "bot", actorId: rawActorId || "anonymous", action, targetKind, targetId,
          decision: "deny", reason: "HUMAN_GATE_REQUIRED: non-human actor id is not allowed for owner avatar admin",
          traceId: this.trace("avatar-admin"), eventId: null, onBehalfOf: null,
          recordedBy: "panel:avatar", delegationRef: `human_gate:${action}`,
        });
      } catch { /* ignore */ }
      return { ok: false, error: avatarErr("HUMAN_GATE_REQUIRED", "仅所有者本人可管理远端分身 endpoint 绑定（Human Gate，禁止 AI 自批）") };
    }
    const decision = assertHumanGate(
      this.storage,
      {
        actorId: rawActorId,
        actorKind: "human",
        humanApprovalVerified: actor?.humanApprovalVerified === true,
        attribution: actor?.attribution,
      },
      {
        action,
        targetKind,
        targetId,
        denyMessage: "仅所有者本人可管理远端分身 endpoint 绑定（Human Gate，禁止 AI 自批）",
        denyCode: "HUMAN_GATE_REQUIRED",
        recordedBy: "panel:avatar",
        delegationRef: `human_gate:${action}`,
      },
    );
    if (!decision.ok) {
      const r = decision.result;
      const code: AvatarErrorCode = !r.ok && r.code === "HUMAN_GATE_REQUIRED" ? "HUMAN_GATE_REQUIRED" : "POLICY_DENIED";
      return { ok: false, error: avatarErr(code, r.ok ? "Human Gate 拒绝了该操作" : r.message) };
    }
    return { ok: true, attr: decision.attr };
  }

  private resolveCallerMembership(caller: AvatarToolCaller): AvatarResult<AvatarResolvedCaller> {
    const hostSessionId = typeof caller?.hostSessionId === "string" ? caller.hostSessionId.trim() : "";
    if (!hostSessionId) {
      return avatarErr("AVATAR_CALL_CONTEXT_REQUIRED", "工具调用缺少宿主 exec.agent.id，拒绝以匿名身份操作远端分身");
    }
    const session = this.storage.getSessionByHostId("dsh", hostSessionId);
    if (!session || session.host !== "dsh" || session.sessionId !== hostSessionId) {
      return avatarErr("SESSION_UNKNOWN", "当前宿主会话未在 SuperFish 登记，不能操作远端分身");
    }
    if (session.parentSessionUid !== null) {
      return avatarErr("SESSION_NOT_ROOT", "只有根会话（绑定了成员席位的本地前台 BOT）可派发远端分身任务");
    }
    if (session.hostArchived === true) return avatarErr("SESSION_ARCHIVED", "当前宿主会话已归档");
    if (session.status !== "active" && session.status !== "idle") {
      return avatarErr("SESSION_INACTIVE", "当前宿主会话不在 active/idle 状态");
    }
    if (!session.botId || !session.projectId) {
      return avatarErr("NO_ACTIVE_MEMBERSHIP", "当前会话未绑定任何项目的有效成员席位");
    }
    const detail = this.storage.getProjectDetail(session.projectId);
    if (!detail || !detail.project) return avatarErr("PROJECT_NOT_FOUND", "当前会话所属项目不存在");
    if (detail.project.status !== "active") {
      return avatarErr("PROJECT_NOT_ACTIVE", "当前会话所属项目未处于 active 状态");
    }
    const memberships = this.storage.findMembershipsBySessionUid(session.sessionUid);
    const member = matchActiveSessionMembership(memberships, {
      sessionUid: session.sessionUid,
      hostSessionId,
      projectId: session.projectId,
      botId: session.botId,
    });
    if (!member) {
      return avatarErr("NO_ACTIVE_MEMBERSHIP", "当前宿主会话未精确绑定该项目的有效成员席位（不回退到同 BOT 其他席位）");
    }
    return avatarOk({ session, membership: member, detail });
  }

  private decideEndpointUsability(
    member: ProjectMembershipView,
    endpoint: AvatarEndpointRecord | null,
  ): { readonly ok: true; readonly endpoint: AvatarEndpointRecord } | { readonly ok: false; readonly error: AvatarError } {
    if (!endpoint) {
      if (member.runtimeNodeId !== null && member.runtimeNodeId !== undefined && String(member.runtimeNodeId).trim() !== "") {
        return { ok: false, error: avatarErr("LEGACY_REMOTE", "该成员运行位置为旧驻点，但没有已启用的 v2 avatar endpoint；旧 v1 路径保持不变，不静默降级为 v2") };
      }
      return { ok: false, error: avatarErr("MEMBERSHIP_NOT_REMOTE", "当前成员是本机运行位置，没有远端分身 endpoint") };
    }
    if (member.runtimeNodeId !== endpoint.nodeId) {
      return { ok: false, error: avatarErr("ENDPOINT_CONFLICT", "成员 runtime_node_id 与当前 endpoint 的驻点不一致，需由 owner 重新原子切换") };
    }
    if (!endpoint.enabled) {
      return { ok: false, error: avatarErr("AVATAR_UNAVAILABLE", "远端分身 endpoint 尚未启用（enabled=0）") };
    }
    if (endpoint.protocolVersion < 2) {
      return { ok: false, error: avatarErr("LEGACY_REMOTE", "远端驻点协议版本低于 v2，不支持持久分身；不静默降级为旧 v1") };
    }
    if (!isValidAvatarRuntimeCapabilities(endpoint.capabilities)) {
      const hasVersion = typeof endpoint.capabilities?.workerVersion === "string";
      return {
        ok: false,
        error: hasVersion
          ? avatarErr("AVATAR_UNAVAILABLE", "endpoint 的 worker v2/ACL 能力探测未通过或不完整，禁止派发（不回落 v1）")
          : avatarErr("LEGACY_REMOTE", "endpoint 尚未通过 worker v2 + ACL 能力探测，不能按 v2 持久分身派发；不静默降级 v1"),
      };
    }
    if (endpoint.avatarState === "retired" || endpoint.avatarState === "paused" || endpoint.avatarState === "offline"
      || endpoint.avatarState === "error" || endpoint.avatarState === "provisioning") {
      return { ok: false, error: avatarErr("AVATAR_UNAVAILABLE", `远端分身 endpoint 当前状态为 ${endpoint.avatarState}，不可派发`) };
    }
    return { ok: true, endpoint };
  }

  // ── Owner-gated endpoint administration ──────────────────────────────────────────────────

  bindEndpoint(actor: AvatarOwnerAction, input: AvatarBindEndpointInput): AvatarResult<{ readonly endpoint: AvatarEndpointRecord }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.bind", "avatar_endpoint", `membership:${String(input?.membershipId ?? "")}`);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const membershipId = typeof input?.membershipId === "string" ? input.membershipId.trim() : "";
        const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
        if (!membershipId || !nodeId) return avatarErr("INVALID_ARGUMENT", "membershipId 与 nodeId 必填");
        const member = this.storage.getProjectMembership(membershipId);
        if (!member) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位不存在");
        if (member.status !== "active") return avatarErr("MEMBERSHIP_NOT_ACTIVE", "只能为 active 成员席位绑定远端分身");
        const detail = this.storage.getProjectDetail(member.projectId);
        if (!detail || detail.project.status !== "active") return avatarErr("PROJECT_NOT_ACTIVE", "项目未处于 active 状态");
        const node = this.storage.getRuntimeNode(nodeId);
        if (!node) return avatarErr("NODE_NOT_FOUND", "目标驻点不存在");
        if (!node.enabled) return avatarErr("NODE_DISABLED", "目标驻点已停用");
        const existing = this.store.getActiveEndpointForMembership(membershipId);
        if (existing) {
          return avatarErr("ENDPOINT_ALREADY_BOUND", "该成员已有非 retired endpoint；切换驻点请用 switchEndpoint（原子事务）");
        }
        const currentRuntime = member.runtimeNodeId ?? null;
        if (currentRuntime !== null && currentRuntime !== node.nodeId) {
          return avatarErr("ENDPOINT_CONFLICT", "成员当前运行位置是另一驻点；请由 owner 用 switchEndpoint 原子切换");
        }
        const protocolVersion = input.protocolVersion ?? 0;
        if (!Number.isInteger(protocolVersion) || protocolVersion < 0) {
          return avatarErr("INVALID_ARGUMENT", "protocolVersion 必须是非负整数");
        }
        const wantsEnabled = input.enabled === true;
        if (wantsEnabled && protocolVersion < 2) {
          return avatarErr("PROTOCOL_UNSUPPORTED", "只有 protocolVersion >= 2 的驻点才能启用 avatar endpoint");
        }
        if (wantsEnabled && !isValidAvatarRuntimeCapabilities(input.capabilities)) {
          return avatarErr("AVATAR_UNAVAILABLE", "启用 v2 endpoint 前须通过真实 worker v2 能力与 ACL safe 探针（精确 SID allowlist）");
        }
        const endpointId = newId("ave");
        const remoteDshHome = (input.remoteDshHome ?? (node.dshHome?.trim() || join(node.workDir, "home"))).trim();
        const remoteProfile = (input.remoteProfile ?? (node.profile || "superfish-station")).trim();
        const workspaceDir = (input.workspaceDir ?? join(node.workDir, "workspace")).trim();
        if (!remoteDshHome || !remoteProfile || !workspaceDir) {
          return avatarErr("INVALID_ARGUMENT", "remoteDshHome / remoteProfile / workspaceDir 不能为空");
        }
        const endpoint: AvatarEndpointRecord = {
          endpointId,
          membershipId,
          projectId: member.projectId,
          botId: member.botId,
          localSessionUid: member.sessionUid ?? "",
          nodeId: node.nodeId,
          nodeNameSnapshot: node.name,
          remoteDshHome,
          remoteProfile,
          workspaceDir,
          remoteSessionId: null,
          avatarState: wantsEnabled ? "idle" : "provisioning",
          enabled: wantsEnabled,
          protocolVersion,
          capabilities: input.capabilities && typeof input.capabilities === "object" ? { ...input.capabilities } : {},
          lastError: "",
          supersedesEndpointId: null,
          fencingToken: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
          bridgeCursor: 0,
          nextTaskOrdinal: 0,
          answerKeyId: null,
          answerPublicKeyPem: null,
          answerKeyFingerprint: null,
          answerKeyProvisionedAt: null,
          answerKeyProvisionEventId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        };
        if (!endpoint.localSessionUid) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位尚未精确绑定本地会话");
        if (currentRuntime === null) {
          const res = this.storage.controlDb.prepare(
            `UPDATE sf_project_memberships SET runtime_node_id = ?, updated_at = ?
              WHERE membership_id = ? AND status = 'active' AND runtime_node_id IS NULL`,
          ).run(node.nodeId, now, membershipId);
          if (Number(res.changes) !== 1) {
            return avatarErr("ENDPOINT_CONFLICT", "成员 runtime_node_id 在绑定中被并发修改，事务回滚");
          }
        }
        this.store.insertEndpoint(endpoint);
        const traceId = this.trace("avatar-endpoint");
        const ev = this.storage.appendEvent({
          type: "avatar.endpoint.bound",
          actor: { kind: gate.attr.actorKind, id: gate.attr.actorId },
          subject: { kind: "avatar_endpoint", id: endpointId },
          payload: {
            endpointId,
            membershipId,
            nodeId: node.nodeId,
            enabled: wantsEnabled,
            protocolVersion,
            avatarState: endpoint.avatarState,
          },
          refs: [{ kind: "avatar_endpoint", id: endpointId }, { kind: "avatar_membership", id: membershipId }, { kind: "runtime_node", id: node.nodeId }],
          traceId,
        });
        this.audit({
          actorKind: gate.attr.actorKind,
          actorId: gate.attr.actorId,
          action: "avatar.endpoint.bind",
          targetKind: "avatar_endpoint",
          targetId: endpointId,
          decision: "allow",
          reason: `membership=${membershipId} node=${node.nodeId}`,
          traceId,
          eventId: ev.eventId,
          onBehalfOf: gate.attr.onBehalfOf,
          recordedBy: gate.attr.recordedBy,
          delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({ endpoint });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Atomically switches a membership's endpoint/node (§13.1). Refuses when any non-terminal job
   * exists (`AVATAR_SWITCH_BUSY`). Old endpoint is retired and kept for audit; its remote session
   * is never re-pointed to the new node. membership.runtime_node_id is CAS-updated in-tx.
   */
  switchEndpoint(actor: AvatarOwnerAction, input: AvatarBindEndpointInput): AvatarResult<{ readonly endpoint: AvatarEndpointRecord; readonly supersededEndpointId: string }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.switch", "avatar_endpoint", `membership:${String(input?.membershipId ?? "")}`);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const membershipId = typeof input?.membershipId === "string" ? input.membershipId.trim() : "";
        const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
        if (!membershipId || !nodeId) return avatarErr("INVALID_ARGUMENT", "membershipId 与 nodeId 必填");
        const member = this.storage.getProjectMembership(membershipId);
        if (!member) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位不存在");
        if (member.status !== "active") return avatarErr("MEMBERSHIP_NOT_ACTIVE", "只能为 active 成员席位切换远端分身");
        const detail = this.storage.getProjectDetail(member.projectId);
        if (!detail || detail.project.status !== "active") return avatarErr("PROJECT_NOT_ACTIVE", "项目未处于 active 状态");
        const node = this.storage.getRuntimeNode(nodeId);
        if (!node) return avatarErr("NODE_NOT_FOUND", "目标驻点不存在");
        if (!node.enabled) return avatarErr("NODE_DISABLED", "目标驻点已停用");
        const old = this.store.getActiveEndpointForMembership(membershipId);
        if (!old) return avatarErr("ENDPOINT_NOT_FOUND", "该成员没有可切换的 active endpoint，请先 bindEndpoint");
        if (this.store.countNonTerminalJobs({ membershipId }) > 0 || this.store.countNonTerminalJobs({ endpointId: old.endpointId }) > 0) {
          return avatarErr("AVATAR_SWITCH_BUSY", "存在 queued/dispatched/running/finalizing 任务，拒绝切换驻点；请等待终态或显式取消");
        }
        const protocolVersion = input.protocolVersion ?? 0;
        if (!Number.isInteger(protocolVersion) || protocolVersion < 0) {
          return avatarErr("INVALID_ARGUMENT", "protocolVersion 必须是非负整数");
        }
        const wantsEnabled = input.enabled === true;
        if (wantsEnabled && protocolVersion < 2) {
          return avatarErr("PROTOCOL_UNSUPPORTED", "只有 protocolVersion >= 2 的驻点才能启用 avatar endpoint");
        }
        if (wantsEnabled && !isValidAvatarRuntimeCapabilities(input.capabilities)) {
          return avatarErr("AVATAR_UNAVAILABLE", "切换并启用 v2 endpoint 前须通过真实 worker v2 能力与 ACL safe 探针（精确 SID allowlist）");
        }
        const oldUpdated = this.store.updateEndpointCas(old.endpointId, old.rowVersion, {
          avatarState: "retired",
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: now,
        });
        if (!oldUpdated) throw new AvatarTxError("STALE_ROW_VERSION", "旧 endpoint 并发修改，切换已回滚");
        const endpointId = newId("ave");
        const remoteDshHome = (input.remoteDshHome ?? (node.dshHome?.trim() || join(node.workDir, "home"))).trim();
        const remoteProfile = (input.remoteProfile ?? (node.profile || "superfish-station")).trim();
        const workspaceDir = (input.workspaceDir ?? join(node.workDir, "workspace")).trim();
        const endpoint: AvatarEndpointRecord = {
          endpointId,
          membershipId,
          projectId: member.projectId,
          botId: member.botId,
          localSessionUid: member.sessionUid ?? "",
          nodeId: node.nodeId,
          nodeNameSnapshot: node.name,
          remoteDshHome,
          remoteProfile,
          workspaceDir,
          remoteSessionId: null,
          avatarState: wantsEnabled ? "idle" : "provisioning",
          enabled: wantsEnabled,
          protocolVersion,
          capabilities: input.capabilities && typeof input.capabilities === "object" ? { ...input.capabilities } : {},
          lastError: "",
          supersedesEndpointId: old.endpointId,
          fencingToken: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
          bridgeCursor: 0,
          nextTaskOrdinal: 0,
          answerKeyId: null,
          answerPublicKeyPem: null,
          answerKeyFingerprint: null,
          answerKeyProvisionedAt: null,
          answerKeyProvisionEventId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        };
        if (!endpoint.localSessionUid) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位尚未精确绑定本地会话");
        // membership has no row_version (§14.7 Y1): CAS on the old runtime_node_id value.
        const oldRuntimeNodeId = member.runtimeNodeId ?? null;
        const res = this.storage.controlDb.prepare(
          `UPDATE sf_project_memberships SET runtime_node_id = ?, updated_at = ?
            WHERE membership_id = ? AND status = 'active' AND runtime_node_id IS ?`,
        ).run(node.nodeId, now, membershipId, oldRuntimeNodeId);
        if (Number(res.changes) !== 1) {
          throw new AvatarTxError("ENDPOINT_CONFLICT", "成员 runtime_node_id 在切换中被并发修改，整体回滚");
        }
        this.store.insertEndpoint(endpoint);
        const traceId = this.trace("avatar-switch");
        const ev = this.storage.appendEvent({
          type: "avatar.endpoint.switched",
          actor: { kind: gate.attr.actorKind, id: gate.attr.actorId },
          subject: { kind: "avatar_endpoint", id: endpointId },
          payload: {
            endpointId,
            supersededEndpointId: old.endpointId,
            membershipId,
            oldNodeId: old.nodeId,
            nodeId: node.nodeId,
            enabled: wantsEnabled,
            protocolVersion,
          },
          refs: [
            { kind: "avatar_endpoint", id: endpointId },
            { kind: "avatar_endpoint", id: old.endpointId },
            { kind: "avatar_membership", id: membershipId },
            { kind: "runtime_node", id: node.nodeId },
          ],
          traceId,
        });
        this.audit({
          actorKind: gate.attr.actorKind,
          actorId: gate.attr.actorId,
          action: "avatar.endpoint.switch",
          targetKind: "avatar_endpoint",
          targetId: endpointId,
          decision: "allow",
          reason: `membership=${membershipId} supersedes=${old.endpointId} node=${node.nodeId}`,
          traceId,
          eventId: ev.eventId,
          onBehalfOf: gate.attr.onBehalfOf,
          recordedBy: gate.attr.recordedBy,
          delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({ endpoint, supersededEndpointId: old.endpointId });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /** Owner-gated: enable a bound endpoint after probe/capability validation (protocol >= 2). */
  enableEndpoint(actor: AvatarOwnerAction, endpointId: string, options?: { readonly protocolVersion?: number; readonly capabilities?: Record<string, unknown> }): AvatarResult<{ readonly endpoint: AvatarEndpointRecord }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.enable", "avatar_endpoint", endpointId);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const ep = this.store.getEndpoint(endpointId);
        if (!ep) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        if (ep.avatarState === "retired") return avatarErr("ENDPOINT_STATE_INVALID", "已 retired 的 endpoint 不可再启用");
        const protocolVersion = options?.protocolVersion ?? ep.protocolVersion;
        if (!Number.isInteger(protocolVersion) || protocolVersion < 2) {
          return avatarErr("PROTOCOL_UNSUPPORTED", "protocolVersion 必须 >= 2 才能启用 avatar endpoint");
        }
        const effectiveCapabilities = options?.capabilities ?? ep.capabilities;
        if (!isValidAvatarRuntimeCapabilities(effectiveCapabilities)) {
          return avatarErr("AVATAR_UNAVAILABLE", "启用 v2 endpoint 前须通过真实 worker v2 能力与 ACL safe 探针（精确 SID allowlist）");
        }
        if (ep.enabled && ep.avatarState === "idle" && ep.protocolVersion === protocolVersion) {
          return avatarOk({ endpoint: ep });
        }
        let nextState: AvatarEndpointState = ep.avatarState;
        if (ep.avatarState !== "idle" && ep.avatarState !== "queued" && ep.avatarState !== "running") {
          if (!canTransitionAvatarEndpoint(ep.avatarState, "idle")) {
            return avatarErr("ENDPOINT_STATE_INVALID", `endpoint 状态 ${ep.avatarState} 不能迁移为 idle`);
          }
          nextState = "idle";
        }
        const patch: AvatarEndpointPatch = {
          enabled: true,
          protocolVersion,
          avatarState: nextState,
          lastError: "",
          ...(options?.capabilities ? { capabilities: { ...options.capabilities } } : {}),
          updatedAt: now,
        };
        const updated = this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, patch);
        if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，启用失败");
        const traceId = this.trace("avatar-endpoint");
        const ev = this.storage.appendEvent({
          type: "avatar.endpoint.enabled",
          actor: { kind: gate.attr.actorKind, id: gate.attr.actorId },
          subject: { kind: "avatar_endpoint", id: endpointId },
          payload: { endpointId, protocolVersion, avatarState: updated.avatarState, enabled: true },
          refs: [{ kind: "avatar_endpoint", id: endpointId }],
          traceId,
        });
        this.audit({
          actorKind: gate.attr.actorKind, actorId: gate.attr.actorId, action: "avatar.endpoint.enable",
          targetKind: "avatar_endpoint", targetId: endpointId, decision: "allow",
          reason: `protocolVersion=${protocolVersion}`, traceId, eventId: ev.eventId,
          onBehalfOf: gate.attr.onBehalfOf, recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({ endpoint: updated });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  pauseEndpoint(actor: AvatarOwnerAction, endpointId: string): AvatarResult<{ readonly endpoint: AvatarEndpointRecord }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.pause", "avatar_endpoint", endpointId);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const ep = this.store.getEndpoint(endpointId);
        if (!ep) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        if (ep.avatarState === "retired") return avatarErr("ENDPOINT_STATE_INVALID", "已 retired 的 endpoint 不可暂停");
        if (ep.avatarState === "paused") return avatarOk({ endpoint: ep });
        if (ep.avatarState === "running") return avatarErr("AVATAR_SWITCH_BUSY", "endpoint 有执行中任务，不能暂停");
        if (this.store.countNonTerminalJobs({ endpointId }) > 0) return avatarErr("AVATAR_SWITCH_BUSY", "endpoint 有未终态任务，不能暂停");
        if (!canTransitionAvatarEndpoint(ep.avatarState, "paused")) {
          return avatarErr("ENDPOINT_STATE_INVALID", `endpoint 状态 ${ep.avatarState} 不能迁移为 paused`);
        }
        const updated = this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, {
          avatarState: "paused", enabled: false, updatedAt: now,
        });
        if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，暂停失败");
        const traceId = this.trace("avatar-endpoint");
        const ev = this.storage.appendEvent({
          type: "avatar.endpoint.paused",
          actor: { kind: gate.attr.actorKind, id: gate.attr.actorId },
          subject: { kind: "avatar_endpoint", id: endpointId },
          payload: { endpointId, avatarState: "paused" },
          refs: [{ kind: "avatar_endpoint", id: endpointId }],
          traceId,
        });
        this.audit({
          actorKind: gate.attr.actorKind, actorId: gate.attr.actorId, action: "avatar.endpoint.pause",
          targetKind: "avatar_endpoint", targetId: endpointId, decision: "allow", reason: "owner_paused",
          traceId, eventId: ev.eventId, onBehalfOf: gate.attr.onBehalfOf,
          recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({ endpoint: updated });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /** Owner-gated: retire one endpoint; releases the membership slot but keeps all history. */
  retireEndpoint(actor: AvatarOwnerAction, endpointId: string): AvatarResult<{ readonly endpoint: AvatarEndpointRecord }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.retire", "avatar_endpoint", endpointId);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const ep = this.store.getEndpoint(endpointId);
        if (!ep) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        if (ep.avatarState === "retired") return avatarOk({ endpoint: ep });
        if (this.store.countNonTerminalJobs({ endpointId }) > 0) {
          return avatarErr("AVATAR_SWITCH_BUSY", "endpoint 有未终态任务，拒绝退役");
        }
        if (!canTransitionAvatarEndpoint(ep.avatarState, "retired")) {
          return avatarErr("ENDPOINT_STATE_INVALID", `endpoint 状态 ${ep.avatarState} 不能迁移为 retired`);
        }
        const updated = this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, {
          avatarState: "retired", enabled: false, leaseOwner: null, leaseExpiresAt: null, updatedAt: now,
        });
        if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，退役失败");
        const traceId = this.trace("avatar-endpoint");
        const ev = this.storage.appendEvent({
          type: "avatar.endpoint.retired",
          actor: { kind: gate.attr.actorKind, id: gate.attr.actorId },
          subject: { kind: "avatar_endpoint", id: endpointId },
          payload: { endpointId, avatarState: "retired" },
          refs: [{ kind: "avatar_endpoint", id: endpointId }],
          traceId,
        });
        this.audit({
          actorKind: gate.attr.actorKind, actorId: gate.attr.actorId, action: "avatar.endpoint.retire",
          targetKind: "avatar_endpoint", targetId: endpointId, decision: "allow", reason: "owner_retired",
          traceId, eventId: ev.eventId, onBehalfOf: gate.attr.onBehalfOf,
          recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({ endpoint: updated });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  // ── Dispatch ─────────────────────────────────────────────────────────────────────────────

  /**
   * Dispatch a new avatar job (async by default). `mode:"wait"` polls at most `maxWaitMs` and
   * honestly reports `waitTimedOut` when the job is not terminal yet. Idempotency is derived from
   * the trusted host session id + call id; replaying the same call returns the same job.
   */
  async dispatch(
    caller: AvatarToolCaller,
    rawInput: {
      readonly objective?: unknown;
      readonly contextRefs?: unknown;
      readonly mode?: unknown;
      readonly timeoutSec?: unknown;
    },
  ): Promise<AvatarResult<{
    readonly jobId: string;
    readonly status: AvatarJobStatus;
    readonly endpointId: string;
    readonly queuePosition: number;
    readonly idempotentReplay: boolean;
    readonly mode: "async" | "wait";
    readonly waitTimedOut?: boolean;
    readonly waitedMs?: number;
  }>> {
    if (!this.config.enabled) {
      return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false，默认关闭）；旧本地/v1 行为保持不变");
    }
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership, detail } = resolved.data;
    const callId = typeof caller?.callId === "string" ? caller.callId.trim() : "";
    if (!callId) {
      return avatarErr("AVATAR_CALL_ID_REQUIRED", "工具调用缺少宿主 exec.callId，无法派生稳定幂等键；拒绝派发");
    }
    const normalized = normalizeAvatarDispatchInput(rawInput ?? {}, {
      maxContextRefs: this.config.maxContextRefs,
      maxObjectiveChars: AVATAR_LIMITS.maxObjectiveChars,
      maxTimeoutSec: this.config.maxTimeoutSec,
      defaultTimeoutSec: this.config.defaultTimeoutSec,
    });
    const traceId = this.trace("avatar-dispatch");
    if (!normalized.ok) {
      this.audit({
        actorKind: "bot", actorId: membership.botId, action: "avatar.job.dispatch",
        targetKind: "project", targetId: membership.projectId, decision: "deny", reason: normalized.code,
        traceId, recordedBy: "tool:superfish_remote_avatar", delegationRef: callId,
      });
      return avatarErr(normalized.code, normalized.message);
    }
    const input: NormalizedAvatarDispatchInput = normalized.value;
    const policy = this.evaluateUse(membership, "avatar.dispatch");
    if (!policy.allowed) {
      this.audit({
        actorKind: "bot", actorId: membership.botId, action: "avatar.job.dispatch",
        targetKind: "project", targetId: membership.projectId, decision: "deny",
        reason: `POLICY_DENIED: ${policy.reason}`, traceId, recordedBy: "tool:superfish_remote_avatar",
        delegationRef: callId,
      });
      return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use (project/${membership.projectId})：${policy.reason}`);
    }
    const idemKey = deriveAvatarIdempotencyKey(session.sessionId, callId);
    const idemHash = computeAvatarDispatchHash(membership.membershipId, input);
    const existing = this.store.getJobByIdempotencyKey(idemKey);
    if (existing) {
      if (existing.idempotencyHash !== idemHash || existing.membershipId !== membership.membershipId
        || existing.botId !== membership.botId || existing.localSessionUid !== session.sessionUid) {
        this.audit({
          actorKind: "bot", actorId: membership.botId, action: "avatar.job.dispatch",
          targetKind: "avatar_job", targetId: existing.jobId, decision: "deny",
          reason: "IDEMPOTENCY_CONFLICT: same call id with different dispatch payload/owner",
          traceId, recordedBy: "tool:superfish_remote_avatar", delegationRef: callId,
        });
        return avatarErr("IDEMPOTENCY_CONFLICT", "同一宿主调用幂等键对应了不同的派发参数，拒绝重放");
      }
      return avatarOk({
        jobId: existing.jobId,
        status: existing.status,
        endpointId: existing.endpointId,
        queuePosition: 0,
        idempotentReplay: true,
        mode: input.mode,
      });
    }
    // New dispatch only: the endpoint must exist/enabled/v2 and in a dispatchable state. A replay
    // of an already-created job is answered above even if the endpoint has since errored.
    const endpointCheck = this.decideEndpointUsability(membership, this.store.getActiveEndpointForMembership(membership.membershipId));
    if (!endpointCheck.ok) return endpointCheck.error;
    const endpoint = endpointCheck.endpoint;

    const now = this.now();
    const jobId = newId("avj");
    const timeoutMs = input.timeoutSec * 1000;
    const expiresAt = isoAfter(now, timeoutMs);
    let built: BuiltAvatarContext;
    try {
      built = buildAvatarContext(this.storage, {
        jobId,
        endpointId: endpoint.endpointId,
        membership,
        projectDetail: detail,
        objective: input.objective,
        contextRefs: input.contextRefs,
        now,
        expiresAt,
        avatarRoot: this.config.avatarRoot,
        limits: {
          maxContextFiles: this.config.maxContextFiles,
          maxContextFileBytes: this.config.maxContextFileBytes,
          maxContextTotalBytes: this.config.maxContextTotalBytes,
          maxContextDepth: this.config.maxContextDepth,
          maxPathChars: AVATAR_LIMITS.maxPathChars,
          maxObjectiveChars: AVATAR_LIMITS.maxObjectiveChars,
        },
      });
    } catch (err) {
      const error = this.mapError(err);
      this.audit({
        actorKind: "bot", actorId: membership.botId, action: "avatar.job.dispatch",
        targetKind: "project", targetId: membership.projectId, decision: "deny",
        reason: `context rejected: ${error.code}`, traceId,
        recordedBy: "tool:superfish_remote_avatar", delegationRef: callId,
      });
      return error;
    }

    let outcome: AvatarResult<{
      readonly jobId: string;
      readonly status: AvatarJobStatus;
      readonly endpointId: string;
      readonly queuePosition: number;
      readonly idempotentReplay: boolean;
      readonly mode: "async" | "wait";
      readonly waitTimedOut?: boolean;
      readonly waitedMs?: number;
    }>;
    try {
      outcome = this.store.runInTx(() => {
        const again = this.store.getJobByIdempotencyKey(idemKey);
        if (again) {
          if (again.idempotencyHash !== idemHash || again.membershipId !== membership.membershipId
            || again.localSessionUid !== session.sessionUid) {
            return avatarErr("IDEMPOTENCY_CONFLICT", "并发重复派发命中不同参数，拒绝重放");
          }
          return avatarOk({
            jobId: again.jobId, status: again.status, endpointId: again.endpointId,
            queuePosition: 0, idempotentReplay: true, mode: input.mode,
          });
        }
        const ep = this.store.getEndpoint(endpoint.endpointId);
        if (!ep) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 在派发事务中消失");
        const usable = this.decideEndpointUsability(membership, ep);
        if (!usable.ok) return usable.error;
        const ordinal = ep.nextTaskOrdinal + 1;
        const queuePosition = this.store.countQueuedJobs(ep.endpointId) + 1;
        const epPatch: AvatarEndpointPatch = {
          nextTaskOrdinal: ordinal,
          updatedAt: now,
          ...(ep.avatarState === "idle" ? { avatarState: "queued" as const } : {}),
        };
        const ep2 = this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, epPatch);
        if (!ep2) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，派发回滚");
        const bundle = built.bundle;
        const bundleSha = computeAvatarContextBundleHash(bundle);
        const job: AvatarJobRecord = {
          jobId,
          endpointId: ep.endpointId,
          membershipId: membership.membershipId,
          projectId: membership.projectId,
          botId: membership.botId,
          localSessionUid: session.sessionUid,
          triggerKind: "direct_chat",
          sourceMessageId: null,
          threadId: null,
          parentJobId: null,
          delegationId: null,
          taskOrdinal: ordinal,
          objective: input.objective,
          contextBundle: bundle as unknown as Record<string, unknown>,
          contextBundleSha256: bundleSha,
          inputManifest: built.manifest as unknown as Record<string, unknown>,
          inputManifestSha256: built.manifestSha256,
          idempotencyKey: idemKey,
          idempotencyHash: idemHash,
          status: "queued",
          attempts: 0,
          remoteSessionId: null,
          workspaceSnapshotSha256: null,
          resultRef: null,
          resultPreview: "",
          resultJson: {},
          errorCode: "",
          errorDetail: "",
          cancelRequested: false,
          cancelRequestedAt: null,
          cancelledBy: null,
          leaseOwner: null,
          leaseExpiresAt: null,
          fencingToken: null,
          remoteExecutionId: null,
          outboxSeq: null,
          outboxAckAt: null,
          partialResultRef: null,
          resumeContext: null,
          bridgeManifestHash: null,
          deferredRequestIds: null,
          expectedCount: null,
          finalizingDeadlineAt: null,
          startedAt: null,
          finishedAt: null,
          lastEventId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        };
        this.store.insertJob(job);
        const deliveryId = newId("avo");
        this.store.insertOutbox({
          deliveryId,
          topic: "job_dispatch",
          refId: jobId,
          targetKind: "station_inbox",
          targetId: ep.endpointId,
          state: "queued",
          attempt: 0,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: "",
          lastSentAt: null,
          claimedAt: null,
          finalizedAt: null,
          createdAt: now,
          updatedAt: now,
        });
        const ev = this.storage.appendEvent({
          type: "avatar.job.created",
          actor: { kind: "bot", id: membership.botId },
          subject: { kind: "avatar_job", id: jobId },
          payload: {
            jobId,
            endpointId: ep.endpointId,
            membershipId: membership.membershipId,
            projectId: membership.projectId,
            status: "queued",
            taskOrdinal: ordinal,
            contextBundleSha256: bundleSha,
            inputManifestSha256: built.manifestSha256,
            fileCount: built.fileCount,
            totalBytes: built.totalBytes,
          },
          refs: [
            { kind: "avatar_job", id: jobId },
            { kind: "avatar_endpoint", id: ep.endpointId },
            { kind: "project", id: membership.projectId },
          ],
          traceId,
        });
        const job2 = this.store.updateJobCas(jobId, 1, { lastEventId: ev.eventId, updatedAt: now });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 创建后 CAS 失败");
        this.audit({
          actorKind: "bot", actorId: membership.botId, action: "avatar.job.dispatch",
          targetKind: "avatar_job", targetId: jobId, decision: "allow",
          reason: `endpoint=${ep.endpointId} taskOrdinal=${ordinal} files=${built.fileCount} bytes=${built.totalBytes}`,
          traceId, eventId: ev.eventId, onBehalfOf: null,
          recordedBy: "tool:superfish_remote_avatar", delegationRef: callId,
        });
        return avatarOk({
          jobId, status: "queued", endpointId: ep.endpointId, queuePosition,
          idempotentReplay: false, mode: input.mode,
        });
      });
    } catch (err) {
      cleanupAvatarJobStaging(this.config.avatarRoot, endpoint.endpointId, jobId);
      return this.mapError(err);
    }
    if (!outcome.ok) {
      cleanupAvatarJobStaging(this.config.avatarRoot, endpoint.endpointId, jobId);
      return outcome;
    }
    if (outcome.data.idempotentReplay) {
      cleanupAvatarJobStaging(this.config.avatarRoot, endpoint.endpointId, jobId);
      return outcome;
    }
    if (input.mode !== "wait") return outcome;
    const started = Date.now();
    const budgetMs = Math.min(this.config.maxWaitMs, timeoutMs);
    let current = this.store.getJob(jobId);
    while (current && !isTerminalAvatarJobStatus(current.status) && Date.now() - started < budgetMs) {
      await sleep(20);
      current = this.store.getJob(jobId);
    }
    const status = current?.status ?? "queued";
    return avatarOk({
      jobId,
      status,
      endpointId: outcome.data.endpointId,
      queuePosition: outcome.data.queuePosition,
      idempotentReplay: false,
      mode: "wait",
      waitTimedOut: !isTerminalAvatarJobStatus(status),
      waitedMs: Date.now() - started,
    });
  }

  // ── Relay-facing dispatch outbox callbacks ───────────────────────────────────────────────

  /** Relay confirms the envelope was written to the station inbox: job queued -> dispatched. */
  markJobSent(jobId: string): AvatarResult<{ readonly job: AvatarJobRecord; readonly outbox: AvatarOutboxRecord }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const outbox = this.store.getJobDispatchOutbox(jobId);
        if (!outbox) return avatarErr("OUTBOX_INVALID_TRANSITION", "job_dispatch outbox 行不存在");
        if (job.status === "dispatched" && outbox.state === "sent") return avatarOk({ job, outbox });
        if (job.status !== "queued") return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能标记为 dispatched`);
        if (!canTransitionAvatarOutbox("job_dispatch", outbox.state, "sent")) {
          return avatarErr("OUTBOX_INVALID_TRANSITION", `job_dispatch ${outbox.state} -> sent 非法`);
        }
        const traceId = this.trace("avatar-relay");
        const ev = this.storage.appendEvent({
          type: "avatar.job.dispatched",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_job", id: jobId },
          payload: { jobId, endpointId: job.endpointId, status: "dispatched", outboxState: "sent" },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          status: "dispatched", lastEventId: ev.eventId, updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，标记 sent 回滚");
        const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
          state: "sent", lastSentAt: now, lastError: "", attempt: Math.max(1, outbox.attempt), updatedAt: now,
        });
        if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，标记 sent 回滚");
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.job.dispatched",
          targetKind: "avatar_job", targetId: jobId, decision: "allow", reason: "station_inbox_write_confirmed",
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, outbox: out2 });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /** Relay delivery failure. Retryable keeps the same outbox row queued; permanent fails the job. */
  recordDispatchFailure(
    jobId: string,
    input: { readonly errorCode?: string; readonly errorDetail?: string; readonly retryable?: boolean },
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly outbox: AvatarOutboxRecord }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const outbox = this.store.getJobDispatchOutbox(jobId);
        if (!outbox) return avatarErr("OUTBOX_INVALID_TRANSITION", "job_dispatch outbox 行不存在");
        if (outbox.state !== "queued" && outbox.state !== "sent") {
          return avatarErr("OUTBOX_INVALID_TRANSITION", `job_dispatch 状态 ${outbox.state} 不可重试/失败`);
        }
        if (job.status !== "queued" && job.status !== "dispatched") {
          return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不支持派送失败`);
        }
        const code = redactMetaString((input.errorCode ?? "TRANSPORT_UNAVAILABLE").slice(0, 64), 64) || "TRANSPORT_UNAVAILABLE";
        const detail = redactMetaString((input.errorDetail ?? "").slice(0, 500), 500);
        if (input.retryable === true) {
          const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            attempt: outbox.attempt + 1,
            leaseOwner: null,
            leaseExpiresAt: null,
            lastError: `${code}: ${detail}`.slice(0, 500),
            updatedAt: now,
          });
          if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，记录重试失败");
          const traceId = this.trace("avatar-relay");
          this.audit({
            actorKind: "plugin", actorId: "avatar-relay", action: "avatar.job.dispatch_retry",
            targetKind: "avatar_job", targetId: jobId, decision: "deny", reason: `${code}: ${detail}`.slice(0, 500),
            traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          return avatarOk({ job, outbox: out2 });
        }
        // Permanent dispatch failure: job queued/dispatched -> failed (a real terminal state), outbox failed.
        const traceId = this.trace("avatar-relay");
        const ev = this.storage.appendEvent({
          type: "avatar.job.failed",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_job", id: jobId },
          payload: { jobId, endpointId: job.endpointId, status: "failed", errorCode: code, errorDetail: previewText(detail, this.config.maxEventPreviewChars) },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          status: "failed", errorCode: code, errorDetail: detail, finishedAt: now,
          lastEventId: ev.eventId, updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，派送失败回滚");
        const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
          state: "failed", attempt: outbox.attempt + 1, lastError: `${code}: ${detail}`.slice(0, 500),
          finalizedAt: now, updatedAt: now,
        });
        if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，派送失败回滚");
        this.appendInboxDeliveryTx(job2, ev.eventId, "failed", code, detail, now);
        const ep = this.store.getEndpoint(job.endpointId);
        if (ep && ep.avatarState !== "retired" && ep.avatarState !== "paused" && ep.avatarState !== "error") {
          const next = this.store.countQueuedJobs(ep.endpointId) > 0 ? "queued" : "idle";
          if (next !== ep.avatarState && canTransitionAvatarEndpoint(ep.avatarState, next)) {
            this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, { avatarState: next, updatedAt: now });
          }
        }
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.job.dispatch_failed",
          targetKind: "avatar_job", targetId: jobId, decision: "allow", reason: `${code}: ${detail}`.slice(0, 500),
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, outbox: out2 });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Relay port pump: picks queued job_dispatch outbox rows, asks the injected Relay to deliver,
   * then applies markJobSent/recordDispatchFailure. Deterministic in tests (no timers).
   */
  async pumpDispatchOnce(limit = 1): Promise<AvatarResult<{ readonly processed: number; readonly sent: number; readonly failed: number }>> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用");
    if (!this.relay) return avatarErr("TRANSPORT_UNAVAILABLE", "未注入 AvatarRelayPort，无法派送 outbox");
    // Retry the SAME outbox row for queued deliveries and for `sent` rows whose dispatch was
    // confirmed before a crash but whose worker claim never arrived. Claimed/running jobs are
    // deliberately excluded: after claim only reconciliation is allowed, never re-delivery.
    const rows = this.store.listOutbox({ topic: "job_dispatch", states: ["queued", "sent"], limit });
    let processed = 0;
    let sent = 0;
    let failed = 0;
    for (const outbox of rows) {
      const job = this.store.getJob(outbox.refId);
      if (!job) {
        this.store.updateOutboxCas(outbox.deliveryId, outbox.state, { state: "failed", lastError: "JOB_NOT_FOUND", updatedAt: this.now() });
        failed += 1;
        continue;
      }
      if (job.status !== "queued" && !(job.status === "dispatched" && outbox.state === "sent")) continue;
      const endpoint = this.store.getEndpoint(job.endpointId);
      if (!endpoint) {
        this.store.updateOutboxCas(outbox.deliveryId, outbox.state, { state: "failed", lastError: "ENDPOINT_NOT_FOUND", updatedAt: this.now() });
        failed += 1;
        continue;
      }
      // Single-writer queue: never send a second job to the same endpoint while another job is
      // already dispatched/running (the partial unique index is the DB backstop). It stays queued.
      if (this.store.listJobsByEndpoint(endpoint.endpointId)
        .some((j) => j.jobId !== job.jobId && (j.status === "dispatched" || j.status === "running"))) {
        continue;
      }
      let res;
      try {
        const envelope = this.buildEnvelope(job, endpoint);
        res = await this.relay.deliverJob({ job, endpoint, outbox, envelope });
      } catch (err) {
        res = { ok: false, errorCode: "TRANSPORT_ERROR", errorMessage: err instanceof Error ? err.message : String(err), retryable: true };
      }
      processed += 1;
      if (res.ok) {
        const applied = this.markJobSent(job.jobId);
        if (applied.ok) sent += 1; else failed += 1;
      } else {
        const applied = this.recordDispatchFailure(job.jobId, {
          errorCode: res.errorCode ?? "TRANSPORT_UNAVAILABLE",
          errorDetail: res.errorMessage ?? "",
          retryable: res.retryable === true,
        });
        // Count both retryable delivery failures and permanent dispatch failures. (`applied.ok`
        // false is still a failed delivery attempt and was already logged by recordDispatchFailure.)
        void applied;
        failed += 1;
      }
    }
    return avatarOk({ processed, sent, failed });
  }

  private buildEnvelope(job: AvatarJobRecord, endpoint: AvatarEndpointRecord): AvatarJobEnvelopeV1 {
    const bundle = job.contextBundle as unknown as AvatarContextBundleV1;
      const inputManifest = job.inputManifest as unknown as AvatarInputManifestV1;
    const base: Omit<AvatarJobEnvelopeV1, "envelopeSha256"> = {
      protocolVersion: 2,
      kind: "avatar_run",
      jobId: job.jobId,
      endpointId: job.endpointId,
      membershipId: job.membershipId,
      projectId: job.projectId,
      botId: job.botId,
      taskOrdinal: job.taskOrdinal,
      objective: job.objective,
      contextBundle: bundle,
      contextBundleSha256: job.contextBundleSha256,
      inputManifest,
      timeoutMs: Math.max(1, Number(bundle?.task?.deadlineMs ?? AVATAR_LIMITS.defaultTimeoutSec * 1000)),
      createdAt: job.createdAt,
      idempotencyKey: job.idempotencyKey,
      requestedSessionId: endpoint.remoteSessionId ?? null,
      artifactPaths: [],
      limits: {
        maxArtifacts: 64,
        maxArtifactBytes: 8 * 1024 * 1024,
        maxTotalArtifactBytes: 32 * 1024 * 1024,
      },
    };
    return { ...base, envelopeSha256: sha256Canonical(base) };
  }

  /** Read-only runtime view (Relay runner): active jobs with their endpoints, no lease/state mutation. */
  listActiveJobsForRuntime(): AvatarResult<{
    readonly items: readonly { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }[];
  }> {
    if (!this.config.enabled) return avatarOk({ items: [] });
    try {
      const items: { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }[] = [];
      for (const job of this.store.listJobsByStatuses(["dispatched", "running"])) {
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (endpoint) items.push({ job, endpoint });
      }
      return avatarOk({ items });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /** Read-only endpoint lookup for owner routes; route enforces owner authentication. */
  listAllEndpoints(): readonly AvatarEndpointRecord[] {
    return this.store.listEndpoints();
  }

  getEndpointById(endpointId: string): AvatarEndpointRecord | null {
    return this.store.getEndpoint(endpointId);
  }

  /** Read-only artifact metadata lookup for idempotent Relay result reconciliation. */
  getStagedArtifactForRuntime(jobId: string, relPath: string): AvatarArtifactRecord | null {
    return this.store.getArtifact(jobId, relPath);
  }

  // ── Worker v2 / Relay callbacks: fencing, claim, final, indeterminate ──────────────────────

  /**
   * Worker control-plane claim (§15.3). Requires the next monotonic fencing token
   * (`endpoint.fencing_token + 1`), transitions job dispatched -> running and records the token
   * on both endpoint and job. A stale token is rejected and audited; job state is untouched.
   */
  claimJob(
    jobId: string,
    input: {
      readonly fencingToken: number;
      readonly leaseOwner: string;
      readonly leaseExpiresAt?: string;
      readonly remoteExecutionId?: string;
    },
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        const traceId = this.trace("avatar-claim");
        const token = Number(input?.fencingToken);
        const leaseOwner = typeof input?.leaseOwner === "string" ? input.leaseOwner.trim() : "";
        const reject = (code: AvatarErrorCode, message: string, reason: string): AvatarError => {
          this.audit({
            actorKind: "worker", actorId: leaseOwner || "unknown", action: "avatar.worker.claim",
            targetKind: "avatar_job", targetId: jobId, decision: "deny", reason: `${code}: ${reason}`,
            traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          this.storage.appendEvent({
            type: "avatar.worker.claim_rejected",
            actor: { kind: "worker", id: leaseOwner || "unknown" },
            subject: { kind: "avatar_job", id: jobId },
            payload: { jobId, code, suppliedToken: Number.isFinite(token) ? token : null, currentToken: endpoint.fencingToken },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
            traceId,
          });
          return avatarErr(code, message);
        };
        if (isTerminalAvatarJobStatus(job.status)) return reject("JOB_ALREADY_TERMINAL", "job 已终态，拒绝 claim", job.status);
        if (job.status !== "dispatched") {
          return reject(job.status === "running" ? "REMOTE_SESSION_BUSY" : "INVALID_JOB_TRANSITION",
            `job 状态 ${job.status} 不能 claim（需先 markJobSent → dispatched）`, job.status);
        }
        if (!Number.isInteger(token) || token !== endpoint.fencingToken + 1) {
          return reject("STALE_FENCING_TOKEN", `fencingToken 必须等于当前 endpoint 代际+1 (${endpoint.fencingToken + 1})`, "token mismatch");
        }
        if (!leaseOwner || leaseOwner.length > 128) return reject("INVALID_ARGUMENT", "leaseOwner 必填（<=128 字符）", "leaseOwner");
        if (endpoint.avatarState === "retired" || endpoint.avatarState === "paused" || endpoint.avatarState === "offline" || endpoint.avatarState === "error") {
          return reject("AVATAR_UNAVAILABLE", `endpoint 状态 ${endpoint.avatarState} 不可 claim`, "endpoint_state");
        }
        const busy = this.store.listJobsByEndpoint(endpoint.endpointId)
          .filter((j) => j.jobId !== jobId && (j.status === "running" || j.status === "dispatched"));
        if (busy.length > 0) return reject("REMOTE_SESSION_BUSY", "同一 endpoint 已有执行中的 job", "endpoint_busy");
        const leaseExpiresAt = typeof input?.leaseExpiresAt === "string" && input.leaseExpiresAt.trim().length > 0
          ? input.leaseExpiresAt
          : isoAfter(now, 5 * 60 * 1000);
        const outbox = this.store.getJobDispatchOutbox(jobId);
        if (!outbox || (outbox.state !== "sent" && outbox.state !== "claimed")) {
          return reject("OUTBOX_INVALID_TRANSITION", `job_dispatch 状态 ${outbox?.state ?? "missing"} 不能 claim`, "outbox_state");
        }
        const ep2 = this.store.updateEndpointCas(endpoint.endpointId, endpoint.rowVersion, {
          fencingToken: token,
          leaseOwner,
          leaseExpiresAt,
          avatarState: "running",
          lastError: "",
          updatedAt: now,
        });
        if (!ep2) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，claim 回滚");
        const ev = this.storage.appendEvent({
          type: "avatar.job.claimed",
          actor: { kind: "worker", id: leaseOwner },
          subject: { kind: "avatar_job", id: jobId },
          payload: { jobId, endpointId: endpoint.endpointId, fencingToken: token, leaseOwner, taskOrdinal: job.taskOrdinal },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          status: "running",
          attempts: job.attempts + 1,
          fencingToken: token,
          leaseOwner,
          leaseExpiresAt,
          remoteExecutionId: typeof input?.remoteExecutionId === "string" && input.remoteExecutionId.trim().length > 0
            ? input.remoteExecutionId.trim().slice(0, 128)
            : `exec:${token}:${jobId}`,
          startedAt: now,
          lastEventId: ev.eventId,
          updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，claim 回滚");
        if (outbox.state === "sent") {
          const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "claimed", claimedAt: now, leaseOwner, leaseExpiresAt, attempt: outbox.attempt + 1, updatedAt: now,
          });
          if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，claim 回滚");
        }
        this.audit({
          actorKind: "worker", actorId: leaseOwner, action: "avatar.worker.claim",
          targetKind: "avatar_job", targetId: jobId, decision: "allow",
          reason: `fencingToken=${token}`, traceId, eventId: ev.eventId, onBehalfOf: null,
          recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, endpoint: ep2 });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Worker terminal receipt. Fencing token must equal the endpoint's current generation and the
   * job's recorded token; stale/older tokens are rejected and audited without touching state.
   * Terminal job states are immutable; late finals only append evidence events.
   */
  recordWorkerFinal(
    jobId: string,
    input: {
      readonly fencingToken: number;
      readonly status: "completed" | "needs_local" | "failed" | "cancelled" | "interrupted";
      readonly resultPreview?: string;
      readonly resultRef?: string;
      readonly resultJson?: Record<string, unknown>;
      readonly errorCode?: string;
      readonly errorDetail?: string;
      readonly remoteSessionId?: string;
      readonly partialResultRef?: string;
      readonly resumeContext?: Record<string, unknown>;
    },
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord; readonly eventId: string; readonly duplicate: boolean }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        const traceId = this.trace("avatar-final");
        const suppliedToken = Number(input?.fencingToken);
        const tokenOk = Number.isInteger(suppliedToken)
          && job.fencingToken !== null && suppliedToken === job.fencingToken
          && suppliedToken === endpoint.fencingToken;
        if (isTerminalAvatarJobStatus(job.status)) {
          this.audit({
            actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.late_final",
            targetKind: "avatar_job", targetId: jobId, decision: "deny",
            reason: `late final status=${String(input?.status)} while terminal=${job.status}`,
            traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          this.storage.appendEvent({
            type: "avatar.job.late_final_evidence",
            actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
            subject: { kind: "avatar_job", id: jobId },
            payload: { jobId, currentStatus: job.status, lateStatus: String(input?.status ?? ""), fencingToken: Number.isFinite(suppliedToken) ? suppliedToken : null },
            refs: [{ kind: "avatar_job", id: jobId }],
            traceId,
          });
          return avatarErr("JOB_ALREADY_TERMINAL", `job 已是终态 ${job.status}；迟到 final 仅留证据不改状态`);
        }
        if (!tokenOk) {
          this.audit({
            actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
            targetKind: "avatar_job", targetId: jobId, decision: "deny",
            reason: `STALE_FENCING_TOKEN supplied=${Number.isFinite(suppliedToken) ? suppliedToken : "NaN"} current=${endpoint.fencingToken} jobToken=${job.fencingToken ?? "null"}`,
            traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          this.storage.appendEvent({
            type: "avatar.worker.stale_receipt_rejected",
            actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
            subject: { kind: "avatar_job", id: jobId },
            payload: { jobId, code: "STALE_FENCING_TOKEN", suppliedToken: Number.isFinite(suppliedToken) ? suppliedToken : null, currentToken: endpoint.fencingToken, jobToken: job.fencingToken },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
            traceId,
          });
          return avatarErr("STALE_FENCING_TOKEN", "worker 回执的 fencingToken 不是当前 endpoint/job 代际，已丢弃旧 token 的迟到结果");
        }
        const finalStatus = input?.status;
        const allowed: readonly AvatarJobStatus[] = ["completed", "needs_local", "failed", "cancelled", "interrupted"];
        if (!allowed.includes(finalStatus as AvatarJobStatus)) {
          return avatarErr("INVALID_ARGUMENT", "worker final status 必须是 completed/needs_local/failed/cancelled/interrupted");
        }
        if (job.status !== "running" && job.status !== "finalizing") {
          return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能接受 worker final`);
        }
        if (!canTransitionAvatarJob(job.status, finalStatus)) {
          return avatarErr("INVALID_JOB_TRANSITION", `job ${job.status} -> ${finalStatus} 非法`);
        }
        const maxPrev = this.config.maxResultPreviewChars;
        const resultPreview = redactMetaString(typeof input.resultPreview === "string" ? input.resultPreview.slice(0, maxPrev) : "", maxPrev);
        const resultRef = typeof input.resultRef === "string" ? redactMetaString(input.resultRef.slice(0, 500), 500) : null;
        const resultJson = input.resultJson && typeof input.resultJson === "object" && !Array.isArray(input.resultJson)
          ? input.resultJson
          : {};
        let resultJsonText = "{}";
        try { resultJsonText = JSON.stringify(resultJson); } catch { /* ignore */ }
        if (resultJsonText.length > 64_000) {
          return avatarErr("INVALID_ARGUMENT", "resultJson 过大（>64KB），请把正文放结果文件并把引用写入 resultRef");
        }
        const errorCode = redactMetaString((typeof input.errorCode === "string" ? input.errorCode : "").slice(0, 64), 64);
        const errorDetail = redactMetaString((typeof input.errorDetail === "string" ? input.errorDetail : "").slice(0, 2000), 2000);
        const remoteSessionId = typeof input.remoteSessionId === "string" && input.remoteSessionId.trim().length > 0
          ? input.remoteSessionId.trim().slice(0, 128)
          : job.remoteSessionId;
        const ev = this.storage.appendEvent({
          type: `avatar.job.${finalStatus}`,
          actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
          subject: { kind: "avatar_job", id: jobId },
          payload: {
            jobId,
            endpointId: job.endpointId,
            status: finalStatus,
            errorCode,
            resultPreview: previewText(resultPreview, this.config.maxEventPreviewChars),
            resultRef,
            fencingToken: suppliedToken,
            taskOrdinal: job.taskOrdinal,
          },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const patch: AvatarJobPatch = {
          status: finalStatus,
          resultPreview,
          resultRef,
          resultJson,
          errorCode,
          errorDetail,
          remoteSessionId,
          finishedAt: now,
          lastEventId: ev.eventId,
          updatedAt: now,
          ...(typeof input.partialResultRef === "string" ? { partialResultRef: redactMetaString(input.partialResultRef.slice(0, 500), 500) } : {}),
          ...(input.resumeContext && typeof input.resumeContext === "object" ? { resumeContext: input.resumeContext } : {}),
        };
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, patch);
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，worker final 回滚");
        // Outbox: sent (claim receipt missing) -> claimed -> finalized; claimed/cancelling -> finalized.
        let outbox = this.store.getJobDispatchOutbox(jobId);
        if (outbox && outbox.state === "sent") {
          outbox = this.store.updateOutboxCas(outbox.deliveryId, "sent", { state: "claimed", claimedAt: now, updatedAt: now }) ?? outbox;
        }
        if (outbox && (outbox.state === "claimed" || outbox.state === "cancelling")) {
          const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "finalized", finalizedAt: now, lastError: finalStatus === "failed" ? `${errorCode}: ${errorDetail}`.slice(0, 500) : "", updatedAt: now,
          });
          if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，worker final 回滚");
        }
        const epAfter = this.store.getEndpoint(endpoint.endpointId);
        let ep2 = endpoint;
        if (epAfter && epAfter.avatarState === "running" && epAfter.rowVersion === endpoint.rowVersion) {
          const next = this.store.countQueuedJobs(epAfter.endpointId) > 0 ? "queued" : "idle";
          const updated = this.store.updateEndpointCas(epAfter.endpointId, epAfter.rowVersion, {
            avatarState: next, leaseOwner: null, leaseExpiresAt: null, updatedAt: now,
            ...(remoteSessionId && remoteSessionId !== epAfter.remoteSessionId ? { remoteSessionId } : {}),
            ...(finalStatus === "needs_local" || finalStatus === "failed" ? { lastError: errorCode || finalStatus } : { lastError: "" }),
          });
          if (updated) ep2 = updated;
        } else if (epAfter) {
          // Even if the state CAS lost (e.g. an operator reconciliation happened concurrently),
          // persist the authoritative remote session binding when it is new.
          if (remoteSessionId && remoteSessionId !== epAfter.remoteSessionId) {
            const updated = this.store.updateEndpointCas(epAfter.endpointId, epAfter.rowVersion, {
              remoteSessionId, updatedAt: now,
            });
            ep2 = updated ?? epAfter;
          } else {
            ep2 = epAfter;
          }
        }
        this.appendInboxDeliveryTx(job2, ev.eventId, finalStatus, errorCode, errorDetail, now);
        this.audit({
          actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
          targetKind: "avatar_job", targetId: jobId, decision: "allow",
          reason: `status=${finalStatus} token=${suppliedToken}`, traceId, eventId: ev.eventId,
          onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, endpoint: ep2, eventId: ev.eventId, duplicate: false });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Marks a job indeterminate (result unknown / lost). NEVER auto-retries. Outbox job_dispatch
   * becomes failed (ref preserved), endpoint enters error state until owner reconciliation.
   */
  markJobIndeterminate(
    jobId: string,
    input: { readonly reason?: string; readonly fencingToken?: number } = {},
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord | null }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        if (isTerminalAvatarJobStatus(job.status)) {
          return avatarErr("JOB_ALREADY_TERMINAL", `job 已是终态 ${job.status}，不自动改判 indeterminate`);
        }
        if (!["dispatched", "running", "finalizing"].includes(job.status)) {
          return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能标为 indeterminate`);
        }
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        if (input.fencingToken !== undefined) {
          const supplied = Number(input.fencingToken);
          if (!Number.isInteger(supplied) || supplied !== endpoint.fencingToken
            || (job.fencingToken !== null && supplied !== job.fencingToken)) {
            const traceId = this.trace("avatar-indeterminate");
            this.audit({
              actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.indeterminate",
              targetKind: "avatar_job", targetId: jobId, decision: "deny", reason: "STALE_FENCING_TOKEN",
              traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
            });
            this.storage.appendEvent({
              type: "avatar.worker.stale_receipt_rejected",
              actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
              subject: { kind: "avatar_job", id: jobId },
              payload: { jobId, code: "STALE_FENCING_TOKEN", suppliedToken: Number.isFinite(supplied) ? supplied : null, currentToken: endpoint.fencingToken },
              refs: [{ kind: "avatar_job", id: jobId }],
              traceId,
            });
            return avatarErr("STALE_FENCING_TOKEN", "indeterminate 回执 token 过期，已拒绝");
          }
        }
        const reasonRaw = typeof input.reason === "string" && input.reason.trim().length > 0
          ? input.reason.trim()
          : "result_unknown";
        const reason = redactMetaString(reasonRaw.slice(0, 500), 500);
        const traceId = this.trace("avatar-indeterminate");
        const ev = this.storage.appendEvent({
          type: "avatar.job.indeterminate",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_job", id: jobId },
          payload: { jobId, endpointId: job.endpointId, status: "indeterminate", errorCode: "INDETERMINATE", errorDetail: previewText(reason, this.config.maxEventPreviewChars) },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          status: "indeterminate",
          errorCode: "INDETERMINATE",
          errorDetail: reason,
          finishedAt: now,
          lastEventId: ev.eventId,
          updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，indeterminate 回滚");
        const outbox = this.store.getJobDispatchOutbox(jobId);
        if (outbox && ["queued", "sent", "claimed", "cancelling"].includes(outbox.state)) {
          this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "failed", attempt: outbox.attempt + 1, lastError: `INDETERMINATE: ${reason}`.slice(0, 500),
            finalizedAt: now, updatedAt: now,
          });
        }
        let ep2: AvatarEndpointRecord | null = endpoint;
        if (endpoint.avatarState !== "retired") {
          const updated = this.store.updateEndpointCas(endpoint.endpointId, endpoint.rowVersion, {
            avatarState: "error",
            leaseOwner: null,
            leaseExpiresAt: null,
            lastError: "INDETERMINATE_RECONCILE_REQUIRED",
            updatedAt: now,
          });
          ep2 = updated ?? endpoint;
        }
        this.appendInboxDeliveryTx(job2, ev.eventId, "indeterminate", "INDETERMINATE", reason, now);
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.worker.indeterminate",
          targetKind: "avatar_job", targetId: jobId, decision: "allow", reason,
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, endpoint: ep2 });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Startup reconciliation (no auto-replay): running/finalizing jobs, or dispatched jobs whose
   * outbox is already claimed, become `indeterminate` (owner must reconcile). Jobs whose outbox is
   * still queued/sent (never claimed) stay deliverable — relay may retry the same outbox row.
   */
  recoverOnStartup(): AvatarResult<{ readonly scanned: number; readonly markedIndeterminate: number; readonly retryable: number }> {
    if (!this.config.enabled) return avatarOk({ scanned: 0, markedIndeterminate: 0, retryable: 0 });
    let scanned = 0;
    let marked = 0;
    let retryable = 0;
    try {
      const jobs = this.store.listJobsByStatuses(["dispatched", "running", "finalizing"]);
      for (const job of jobs) {
        scanned += 1;
        const outbox = this.store.getJobDispatchOutbox(job.jobId);
        if (job.status === "dispatched" && outbox && (outbox.state === "queued" || outbox.state === "sent")) {
          retryable += 1;
          continue;
        }
        const res = this.markJobIndeterminate(job.jobId, { reason: "LOCAL_RESTART_RESULT_UNKNOWN" });
        if (res.ok) marked += 1;
      }
      return avatarOk({ scanned, markedIndeterminate: marked, retryable });
    } catch (err) {
      return this.mapError(err);
    }
  }

  // ── Cancel ───────────────────────────────────────────────────────────────────────────────

  /**
   * Cancel state machine:
   *  - queued / dispatched-before-claim -> terminal cancelled immediately (+ outbox cancelled);
   *  - running/finalizing -> persists cancel_requested + outbox cancelling, waits for worker final;
   *  - terminal -> never overwritten (cancelled is idempotent; other terminal returns error).
   */
  cancelJob(caller: AvatarToolCaller, jobIdRaw: unknown): AvatarResult<{
    readonly job: AvatarJobSummary;
    readonly cancelRequested: boolean;
    readonly pendingCancellation: boolean;
    readonly alreadyTerminal: boolean;
  }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership } = resolved.data;
    const jobId = typeof jobIdRaw === "string" ? jobIdRaw.trim() : "";
    if (!jobId) return avatarErr("INVALID_ARGUMENT", "jobId 必填");
    const policy = this.evaluateUse(membership, "avatar.cancel");
    if (!policy.allowed) return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`);
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        if (job.membershipId !== membership.membershipId || job.localSessionUid !== session.sessionUid || job.projectId !== membership.projectId) {
          const traceId = this.trace("avatar-cancel");
          this.audit({
            actorKind: "bot", actorId: membership.botId, action: "avatar.job.cancel",
            targetKind: "avatar_job", targetId: jobId, decision: "deny", reason: "AVATAR_FORBIDDEN: job belongs to another membership/session",
            traceId, onBehalfOf: null, recordedBy: "tool:superfish_remote_avatar", delegationRef: caller.callId ?? null,
          });
          return avatarErr("AVATAR_FORBIDDEN", "不能取消其他成员/会话/项目的远端分身任务");
        }
        const cancelledBy = `session:${session.sessionUid}`;
        if (isTerminalAvatarJobStatus(job.status)) {
          if (job.status === "cancelled") {
            return avatarOk({ job: avatarJobSummary(job), cancelRequested: true, pendingCancellation: false, alreadyTerminal: true });
          }
          return avatarErr("JOB_ALREADY_TERMINAL", `job 已是终态 ${job.status}，取消不会覆盖已完成/已终结结果`);
        }
        const traceId = this.trace("avatar-cancel");
        const outbox = this.store.getJobDispatchOutbox(jobId);
        const canCancelBeforeClaim = (job.status === "queued" || job.status === "dispatched")
          && (!outbox || outbox.state === "queued" || outbox.state === "sent");
        if (canCancelBeforeClaim) {
          const ev = this.storage.appendEvent({
            type: "avatar.job.cancelled",
            actor: { kind: "bot", id: membership.botId },
            subject: { kind: "avatar_job", id: jobId },
            payload: { jobId, endpointId: job.endpointId, status: "cancelled", cancelRequested: true, taskOrdinal: job.taskOrdinal },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
            traceId,
            causeEventId: job.lastEventId,
          });
          const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
            status: "cancelled",
            cancelRequested: true,
            cancelRequestedAt: now,
            cancelledBy,
            errorCode: "CANCELLED",
            errorDetail: "cancelled_by_local_caller_before_claim",
            finishedAt: now,
            lastEventId: ev.eventId,
            updatedAt: now,
          });
          if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，取消回滚");
          if (outbox && (outbox.state === "queued" || outbox.state === "sent")) {
            const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
              state: "cancelled", lastError: "CANCELLED", updatedAt: now,
            });
            if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，取消回滚");
          }
          this.appendInboxDeliveryTx(job2, ev.eventId, "cancelled", "CANCELLED", "cancelled before claim", now);
          const ep = this.store.getEndpoint(job.endpointId);
          if (ep && ep.avatarState !== "retired" && ep.avatarState !== "error") {
            const next = this.store.countQueuedJobs(ep.endpointId) > 0 ? "queued" : "idle";
            if (next !== ep.avatarState && canTransitionAvatarEndpoint(ep.avatarState, next)) {
              this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, { avatarState: next, updatedAt: now });
            }
          }
          this.audit({
            actorKind: "bot", actorId: membership.botId, action: "avatar.job.cancel",
            targetKind: "avatar_job", targetId: jobId, decision: "allow", reason: "cancelled_before_claim",
            traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "tool:superfish_remote_avatar",
            delegationRef: caller.callId ?? null,
          });
          return avatarOk({ job: avatarJobSummary(job2), cancelRequested: true, pendingCancellation: false, alreadyTerminal: false });
        }
        // Running/finalizing (or claimed): persist the request; worker confirmation finalizes.
        if (job.cancelRequested) {
          return avatarOk({ job: avatarJobSummary(job), cancelRequested: true, pendingCancellation: true, alreadyTerminal: false });
        }
        const ev = this.storage.appendEvent({
          type: "avatar.job.cancel_requested",
          actor: { kind: "bot", id: membership.botId },
          subject: { kind: "avatar_job", id: jobId },
          payload: { jobId, endpointId: job.endpointId, status: job.status, cancelRequested: true, taskOrdinal: job.taskOrdinal },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId,
          causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          cancelRequested: true, cancelRequestedAt: now, cancelledBy, lastEventId: ev.eventId, updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，取消请求回滚");
        if (outbox && outbox.state === "claimed") {
          this.store.updateOutboxCas(outbox.deliveryId, outbox.state, { state: "cancelling", updatedAt: now });
        }
        this.audit({
          actorKind: "bot", actorId: membership.botId, action: "avatar.job.cancel",
          targetKind: "avatar_job", targetId: jobId, decision: "allow", reason: "cancel_requested_waiting_worker_confirmation",
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "tool:superfish_remote_avatar",
          delegationRef: caller.callId ?? null,
        });
        return avatarOk({ job: avatarJobSummary(job2), cancelRequested: true, pendingCancellation: true, alreadyTerminal: false });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  // ── Status / durable pending-report inbox ─────────────────────────────────────────────────

  status(caller: AvatarToolCaller, query?: { readonly jobId?: unknown; readonly limit?: unknown }): AvatarResult<{
    readonly membershipId: string;
    readonly endpoint: AvatarEndpointSummary | null;
    readonly jobs: readonly AvatarJobSummary[];
    readonly inbox: readonly AvatarInboxItemView[];
    readonly awaitingAcceptance: readonly AvatarInboxItemView[];
    readonly pendingInboxCount: number;
    readonly artifacts?: readonly {
      readonly relPath: string;
      readonly sha256: string;
      readonly bytes: number;
      readonly state: string;
      readonly mime: string;
    }[];
  }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership } = resolved.data;
    const policy = this.evaluateUse(membership, "avatar.status");
    if (!policy.allowed) return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`);
    const jobId = typeof query?.jobId === "string" && query.jobId.trim().length > 0 ? query.jobId.trim() : null;
    let jobs: AvatarJobRecord[];
    let targetJobId: string | null = null;
    if (jobId) {
      const job = this.store.getJob(jobId);
      if (!job || job.membershipId !== membership.membershipId || job.localSessionUid !== session.sessionUid
        || job.projectId !== membership.projectId || job.botId !== membership.botId) {
        return avatarErr("AVATAR_FORBIDDEN", "该任务不属于当前成员/会话/项目，拒绝跨成员读取");
      }
      jobs = [job];
      targetJobId = job.jobId;
    } else {
      const limit = typeof query?.limit === "number" && Number.isFinite(query.limit)
        ? Math.max(1, Math.min(100, Math.trunc(query.limit)))
        : 20;
      jobs = this.store.listJobsByMembership(membership.membershipId, limit).filter((j) => j.localSessionUid === session.sessionUid);
    }
    const inboxRows = this.store.listInboxForSession(session.sessionUid, [...INBOX_ALL_STATES], 200);
    const inbox: AvatarInboxItemView[] = [];
    const awaiting: AvatarInboxItemView[] = [];
    for (const row of inboxRows) {
      const jobIdInEvent = typeof row.eventPayload.jobId === "string" ? row.eventPayload.jobId : "";
      if (!jobIdInEvent) continue;
      const job = this.store.getJob(jobIdInEvent);
      if (!job || job.membershipId !== membership.membershipId || job.localSessionUid !== session.sessionUid) continue;
      if (targetJobId && jobIdInEvent !== targetJobId) continue;
      const view = this.inboxItemView(row, job);
      if (view.state === "consumed") awaiting.push(view);
      else if (view.state === "recorded" || view.state === "queued" || view.state === "accepted") inbox.push(view);
    }
    const endpoint = this.store.getActiveEndpointForMembership(membership.membershipId);
    const artifacts = targetJobId
      ? this.store.listArtifactsByJob(targetJobId).map((a) => ({
          relPath: a.relPath, sha256: a.sha256, bytes: a.bytes, state: a.state, mime: a.mime,
        }))
      : undefined;
    return avatarOk({
      membershipId: membership.membershipId,
      endpoint: endpoint ? avatarEndpointSummary(endpoint) : null,
      jobs: jobs.map((j) => avatarJobSummary(j, 800)),
      inbox,
      awaitingAcceptance: awaiting,
      pendingInboxCount: inbox.length,
      ...(artifacts !== undefined ? { artifacts } : {}),
    });
  }

  private inboxItemView(row: Awaited<ReturnType<AvatarStore["listInboxForSession"]>>[number], job: AvatarJobRecord | null): AvatarInboxItemView {
    const payload = row.eventPayload;
    return {
      deliveryId: row.deliveryId,
      eventId: row.eventId,
      eventType: row.eventType,
      jobId: typeof payload.jobId === "string" ? payload.jobId : "",
      jobStatus: job ? job.status : null,
      state: row.state as AvatarInboxItemView["state"],
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      delivered: false,
      resultPreview: typeof payload.resultPreview === "string"
        ? payload.resultPreview
        : job ? previewText(job.resultPreview, 600) : "",
      errorCode: typeof payload.errorCode === "string" && payload.errorCode.length > 0 ? payload.errorCode : null,
    };
  }

  private appendInboxDeliveryTx(
    job: AvatarJobRecord,
    eventId: string,
    finalStatus: string,
    errorCode: string,
    errorDetail: string,
    now: string,
  ): void {
    const deliveryId = newId("avo");
    this.store.insertOutbox({
      deliveryId,
      topic: "event_delivery",
      refId: eventId,
      targetKind: "local_session",
      targetId: job.localSessionUid,
      state: "recorded",
      attempt: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: "",
      lastSentAt: null,
      claimedAt: null,
      finalizedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    // recorded -> queued: landed in the durable pending-report inbox. It is NOT delivered to any
    // model session (rc.4 has no non-user prompt source); only status/report can advance it.
    const moved = this.store.updateOutboxCas(deliveryId, "recorded", { state: "queued", updatedAt: now });
    if (!moved) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "inbox outbox recorded->queued 失败");
    void finalStatus; void errorCode; void errorDetail;
  }

  private findOwnInboxRow(member: ProjectMembershipView, session: SessionView, input: { eventId?: unknown; jobId?: unknown }):
    | { readonly ok: true; readonly row: Awaited<ReturnType<AvatarStore["listInboxForSession"]>>[number]; readonly job: AvatarJobRecord }
    | { readonly ok: false; readonly error: AvatarError } {
    let row: Awaited<ReturnType<AvatarStore["listInboxForSession"]>>[number] | null = null;
    let job: AvatarJobRecord | null = null;
    const eventId = typeof input?.eventId === "string" ? input.eventId.trim() : "";
    const jobId = typeof input?.jobId === "string" ? input.jobId.trim() : "";
    if (eventId) {
      row = this.store.getInboxByEventId(eventId);
      if (!row || row.targetId !== session.sessionUid) {
        return { ok: false, error: avatarErr("INBOX_ITEM_NOT_FOUND", "待汇报事件不存在或不属于当前会话") };
      }
      const jid = typeof row.eventPayload.jobId === "string" ? row.eventPayload.jobId : "";
      job = jid ? this.store.getJob(jid) : null;
    } else if (jobId) {
      job = this.store.getJob(jobId);
      if (!job || job.membershipId !== member.membershipId || job.localSessionUid !== session.sessionUid) {
        return { ok: false, error: avatarErr("AVATAR_FORBIDDEN", "该任务不属于当前成员/会话") };
      }
      if (job.lastEventId) row = this.store.getInboxByEventId(job.lastEventId);
      if (!row || row.targetId !== session.sessionUid) {
        // fall back to the latest inbox row whose payload references this job
        const candidates = this.store.listInboxForSession(session.sessionUid, [...INBOX_ALL_STATES], 200)
          .filter((r) => r.eventPayload.jobId === jobId);
        row = candidates.length > 0 ? candidates[candidates.length - 1]! : null;
      }
    } else {
      return { ok: false, error: avatarErr("INVALID_ARGUMENT", "需要 eventId 或 jobId") };
    }
    if (!row || !job) return { ok: false, error: avatarErr("INBOX_ITEM_NOT_FOUND", "待汇报事件不存在") };
    if (job.membershipId !== member.membershipId || job.localSessionUid !== session.sessionUid || job.projectId !== member.projectId) {
      return { ok: false, error: avatarErr("AVATAR_FORBIDDEN", "事件关联任务不属于当前成员/会话/项目") };
    }
    return { ok: true, row, job };
  }

  /**
   * Explicitly records that the local BOT has surfaced the result to the user (report). This is
   * the ONLY way an inbox item moves to `consumed`; merely calling status never marks it read.
   * Accepting (consumed -> handled) requires a prior report.
   */
  reportInbox(
    caller: AvatarToolCaller,
    input: { readonly eventId?: unknown; readonly jobId?: unknown; readonly summary?: unknown },
  ): AvatarResult<{ readonly item: AvatarInboxItemView; readonly state: "consumed" }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership } = resolved.data;
    const policy = this.evaluateUse(membership, "avatar.report");
    if (!policy.allowed) return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`);
    const summary = typeof input?.summary === "string" ? input.summary.trim() : "";
    if (summary.length === 0 || summary.length > 2000) {
      return avatarErr("REPORT_REQUIRED", "report 必须带非空 summary（<=2000 字符），说明已向用户汇报了什么；不自动已读");
    }
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const found = this.findOwnInboxRow(membership, session, input ?? {});
        if (!found.ok) return found.error;
        const { row, job } = found;
        if (row.state === "consumed" || row.state === "handled") {
          return avatarOk({ item: this.inboxItemView(row, job), state: "consumed" as const });
        }
        if (!canTransitionAvatarOutbox("event_delivery", row.state as never, "consumed")) {
          return avatarErr("INBOX_INVALID_TRANSITION", `待汇报事件状态 ${row.state} 不能标记为已汇报`);
        }
        const updated = this.store.updateOutboxCas(row.deliveryId, row.state, {
          state: "consumed", lastError: "", updatedAt: now,
        });
        if (!updated) throw new AvatarTxError("INBOX_INVALID_TRANSITION", "inbox 并发修改，report 回滚");
        const traceId = this.trace("avatar-inbox");
        const safeSummary = redactMetaString(summary.slice(0, 500), 500);
        const ev = this.storage.appendEvent({
          type: "avatar.inbox.reported",
          actor: { kind: "bot", id: membership.botId },
          subject: { kind: "avatar_event_delivery", id: row.deliveryId },
          payload: { eventId: row.eventId, jobId: job.jobId, summary: safeSummary, state: "consumed" },
          refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_event", id: row.eventId }],
          traceId,
          causeEventId: row.eventId,
        });
        this.audit({
          actorKind: "bot", actorId: membership.botId, action: "avatar.inbox.report",
          targetKind: "avatar_event", targetId: row.eventId, decision: "allow",
          reason: `reported: ${safeSummary}`.slice(0, 500), traceId, eventId: ev.eventId,
          onBehalfOf: null, recordedBy: "tool:superfish_remote_avatar", delegationRef: caller.callId ?? null,
        });
        const rowAfter = this.store.getInboxByEventId(row.eventId) ?? row;
        return avatarOk({ item: this.inboxItemView({ ...rowAfter, state: "consumed", updatedAt: now }, job), state: "consumed" as const });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Records explicit user acceptance of an already-reported result (consumed -> handled).
   * Rejects with INBOX_NOT_CONSUMED when the local BOT has not reported it first.
   */
  acceptInbox(
    caller: AvatarToolCaller,
    input: { readonly eventId?: unknown; readonly jobId?: unknown; readonly note?: unknown },
  ): AvatarResult<{ readonly item: AvatarInboxItemView; readonly state: "handled" }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership } = resolved.data;
    const policy = this.evaluateUse(membership, "avatar.accept");
    if (!policy.allowed) return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`);
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const found = this.findOwnInboxRow(membership, session, input ?? {});
        if (!found.ok) return found.error;
        const { row, job } = found;
        if (row.state === "handled") {
          return avatarOk({ item: this.inboxItemView(row, job), state: "handled" as const });
        }
        if (row.state !== "consumed") {
          return avatarErr("INBOX_NOT_CONSUMED", `事件状态为 ${row.state}：必须先 report（已汇报）后才能 accept，未汇报不可验收`);
        }
        const updated = this.store.updateOutboxCas(row.deliveryId, "consumed", {
          state: "handled", lastError: "", updatedAt: now,
        });
        if (!updated) throw new AvatarTxError("INBOX_INVALID_TRANSITION", "inbox 并发修改，accept 回滚");
        const traceId = this.trace("avatar-inbox");
        const note = redactMetaString((typeof input?.note === "string" ? input.note : "").slice(0, 500), 500);
        const ev = this.storage.appendEvent({
          type: "avatar.inbox.accepted",
          actor: { kind: "bot", id: membership.botId },
          subject: { kind: "avatar_event_delivery", id: row.deliveryId },
          payload: { eventId: row.eventId, jobId: job.jobId, note, state: "handled" },
          refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_event", id: row.eventId }],
          traceId,
          causeEventId: row.eventId,
        });
        this.audit({
          actorKind: "bot", actorId: membership.botId, action: "avatar.inbox.accept",
          targetKind: "avatar_event", targetId: row.eventId, decision: "allow",
          reason: `accepted${note ? ": " + note : ""}`.slice(0, 500), traceId, eventId: ev.eventId,
          onBehalfOf: null, recordedBy: "tool:superfish_remote_avatar", delegationRef: caller.callId ?? null,
        });
        const rowAfter = this.store.getInboxByEventId(row.eventId) ?? row;
        return avatarOk({ item: this.inboxItemView({ ...rowAfter, state: "handled", updatedAt: now }, job), state: "handled" as const });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  // ── Artifact staging (Relay-facing internal API) ───────────────────────────────────────────

  /**
   * Verifies and stages one artifact under `<avatarRoot>/artifacts/<endpointId>/<jobId>/`.
   * Never overwrites an existing file or DB row; expected sha256/bytes are checked BEFORE write.
   */
  stageArtifact(
    jobId: string,
    input: {
      readonly relPath: string;
      readonly content: Buffer | Uint8Array | string;
      readonly expectedSha256?: string;
      readonly expectedBytes?: number;
      readonly mime?: string;
      readonly source?: "remote_change" | "delivered" | "staged";
    },
  ): AvatarResult<{ readonly artifact: AvatarArtifactRecord }> {
    const job = this.store.getJob(jobId);
    if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
    const endpoint = this.store.getEndpoint(job.endpointId);
    if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
    let segments: string[];
    try {
      segments = validateAvatarArtifactPath(input?.relPath ?? "");
    } catch (err) {
      return this.mapError(err);
    }
    const relPath = segments.join("/");
    const buf = typeof input.content === "string"
      ? Buffer.from(input.content, "utf8")
      : Buffer.isBuffer(input.content)
        ? input.content
        : Buffer.from(input.content ?? new Uint8Array());
    const actualSha = sha256Tag(buf);
    let expectedSha = typeof input.expectedSha256 === "string" ? input.expectedSha256.trim().toLowerCase() : "";
    if (expectedSha && /^[0-9a-f]{64}$/.test(expectedSha)) expectedSha = "sha256:" + expectedSha;
    const now = this.now();
    const traceId = this.trace("avatar-artifact");
    if (expectedSha && expectedSha !== actualSha) {
      this.audit({
        actorKind: "plugin", actorId: "avatar-relay", action: "avatar.artifact.stage",
        targetKind: "avatar_job", targetId: jobId, decision: "deny",
        reason: `ARTIFACT_HASH_MISMATCH rel=${relPath}`, traceId, onBehalfOf: null,
        recordedBy: "relay:avatar", delegationRef: jobId,
      });
      return avatarErr("ARTIFACT_HASH_MISMATCH", "artifact 实际 sha256 与声明不一致，拒绝落盘（不覆盖任何文件）");
    }
    if (input.expectedBytes !== undefined && Number(input.expectedBytes) !== buf.length) {
      return avatarErr("ARTIFACT_SIZE_MISMATCH", `artifact 实际字节数 ${buf.length} 与声明 ${String(input.expectedBytes)} 不一致，拒绝落盘`);
    }
    if (this.store.getArtifact(jobId, relPath)) {
      return avatarErr("ARTIFACT_ALREADY_EXISTS", "该 artifact 已登记，拒绝覆盖");
    }
    const dir = join(this.config.avatarRoot, "artifacts", job.endpointId, job.jobId);
    const dest = resolve(dir, ...segments);
    if (!isInsideRoot(dir, dest)) return avatarErr("ARTIFACT_PATH_UNSAFE", "artifact staging 路径逃逸");
    try {
      mkdirSync(dirname(dest), { recursive: true });
      if (existsSync(dest)) return avatarErr("ARTIFACT_ALREADY_EXISTS", "artifact staging 目标已存在，拒绝覆盖");
      let fd: number | null = null;
      try {
        fd = openSync(dest, "wx", 0o444);
        writeFileSync(fd, buf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
          return avatarErr("ARTIFACT_ALREADY_EXISTS", "artifact staging 目标已存在，拒绝覆盖");
        }
        throw err;
      } finally {
        if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
      }
    } catch (err) {
      return this.mapError(err);
    }
    const artifact: AvatarArtifactRecord = {
      artifactId: newId("ava"),
      jobId: job.jobId,
      endpointId: job.endpointId,
      relPath,
      sha256: actualSha,
      bytes: buf.length,
      source: input.source ?? "delivered",
      localStagingPath: dest,
      mime: typeof input.mime === "string" && input.mime.trim().length > 0 ? input.mime.trim().slice(0, 128) : "application/octet-stream",
      state: "staged",
      verifiedAt: now,
      appliedAt: null,
      createdAt: now,
    };
    try {
      this.store.insertArtifact(artifact);
      const ev = this.storage.appendEvent({
        type: "avatar.artifact.staged",
        actor: { kind: "plugin", id: "avatar-relay" },
        subject: { kind: "avatar_artifact", id: artifact.artifactId },
        payload: { artifactId: artifact.artifactId, jobId: job.jobId, endpointId: job.endpointId, relPath, sha256: actualSha, bytes: buf.length, source: artifact.source },
        refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
        traceId,
        causeEventId: job.lastEventId,
      });
      this.audit({
        actorKind: "plugin", actorId: "avatar-relay", action: "avatar.artifact.stage",
        targetKind: "avatar_job", targetId: jobId, decision: "allow",
        reason: `rel=${relPath} sha256=${actualSha} bytes=${buf.length}`, traceId, eventId: ev.eventId,
        onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
      });
      return avatarOk({ artifact });
    } catch (err) {
      try { rmSync(dest, { force: true }); } catch { /* best effort */ }
      return this.mapError(err);
    }
  }
}
