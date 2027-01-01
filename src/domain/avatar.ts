/**
 * Remote Avatar Phase1A — pure domain contract (`src/domain/avatar.ts`).
 *
 * Zero I/O. Everything here is shared by the SQLite store, `AvatarService`, the local
 * `superfish_remote_avatar` tool and the Phase1B bridge/Relay milestone. The final truth follows
 * `docs/ARCHITECTURE-REMOTE-AVATAR.md` v0.9 with §20 > §19 > §18 > §17 > §16 > §15 > §14 > §13.
 *
 * Superseded §15-era definitions are deliberately absent:
 *   - no `sf_avatar_events`, `waiting_local` / `waiting_user`, or single outbox state enum;
 *   - no `resume_from_bridge_id` / `consumed_answer_version` on jobs (only the immutable
 *     `sf_avatar_bridge_resumes` anchor; §16.1 / §17.2 / §18.1);
 *   - bridge resumes only hold (bridge_request_id, answer_version, child_job_id, key, created_at).
 */
import { createHash } from "node:crypto";
import { redactCorpusText } from "./redact.ts";
import { isRecord } from "../shared/guards.ts";
import type { ProjectRole } from "../shared/project-role.ts";

// ── Enumerations ──────────────────────────────────────────────────────────────────────────────

export const AVATAR_ENDPOINT_STATES = [
  "provisioning", "idle", "queued", "running", "paused", "offline", "error", "retired",
] as const;
export type AvatarEndpointState = (typeof AVATAR_ENDPOINT_STATES)[number];

export const AVATAR_JOB_STATUSES = [
  "queued", "dispatched", "running", "finalizing",
  "completed", "needs_local", "failed", "cancelled", "interrupted", "indeterminate",
] as const;
export type AvatarJobStatus = (typeof AVATAR_JOB_STATUSES)[number];

export const AVATAR_TERMINAL_JOB_STATUSES: readonly AvatarJobStatus[] = Object.freeze([
  "completed", "needs_local", "failed", "cancelled", "interrupted", "indeterminate",
]);
export const AVATAR_NON_TERMINAL_JOB_STATUSES: readonly AvatarJobStatus[] = Object.freeze([
  "queued", "dispatched", "running", "finalizing",
]);

export const AVATAR_JOB_TRIGGER_KINDS = [
  "direct_chat", "steering_room", "retry", "owner_manual", "resume_from_bridge",
] as const;
export type AvatarJobTriggerKind = (typeof AVATAR_JOB_TRIGGER_KINDS)[number];

export const AVATAR_BRIDGE_REQUEST_KINDS = [
  "project_context.read", "role_memory.search", "file.read", "status.read", "clarify", "local_action",
] as const;
export type AvatarBridgeRequestKind = (typeof AVATAR_BRIDGE_REQUEST_KINDS)[number];

export const AVATAR_BRIDGE_STATUSES = [
  "pending", "answered", "denied", "expired", "cancelled", "failed",
] as const;
export type AvatarBridgeRequestStatus = (typeof AVATAR_BRIDGE_STATUSES)[number];

export const AVATAR_BRIDGE_RESOLUTION_KINDS = ["broker_reply", "deferred_resume", "deny"] as const;
export type AvatarBridgeResolutionKind = (typeof AVATAR_BRIDGE_RESOLUTION_KINDS)[number];

export const AVATAR_BRIDGE_RESOLVED_BY = ["context_broker", "local_bot", "owner", "policy"] as const;

export const AVATAR_BRIDGE_RESUME_STATES = ["none", "pending", "enqueued", "consumed", "failed"] as const;
export type AvatarBridgeResumeState = (typeof AVATAR_BRIDGE_RESUME_STATES)[number];

export const AVATAR_OUTBOX_TOPICS = ["event_delivery", "job_dispatch", "bridge_answer"] as const;
export type AvatarOutboxTopic = (typeof AVATAR_OUTBOX_TOPICS)[number];

export const AVATAR_OUTBOX_TARGET_KINDS = ["local_session", "room_thread", "owner_panel", "station_inbox"] as const;
export type AvatarOutboxTargetKind = (typeof AVATAR_OUTBOX_TARGET_KINDS)[number];

export const AVATAR_EVENT_DELIVERY_STATES = [
  "recorded", "queued", "accepted", "consumed", "handled", "failed",
] as const;
export type AvatarEventDeliveryState = (typeof AVATAR_EVENT_DELIVERY_STATES)[number];

export const AVATAR_JOB_DISPATCH_STATES = [
  "queued", "sent", "claimed", "finalized", "failed", "cancelled", "cancelling",
] as const;
export type AvatarJobDispatchState = (typeof AVATAR_JOB_DISPATCH_STATES)[number];

export const AVATAR_BRIDGE_ANSWER_STATES = [
  "queued", "sent", "claimed_by_bridge", "failed", "cancelled",
] as const;
export type AvatarBridgeAnswerState = (typeof AVATAR_BRIDGE_ANSWER_STATES)[number];

export type AvatarOutboxState = AvatarEventDeliveryState | AvatarJobDispatchState | AvatarBridgeAnswerState;

// ── State machines (single source of truth; DB CHECKs are the backstop) ───────────────────────

const ENDPOINT_TRANSITIONS: Readonly<Record<AvatarEndpointState, readonly AvatarEndpointState[]>> = Object.freeze({
  provisioning: ["idle", "error", "retired"],
  idle: ["queued", "paused", "offline", "error", "retired"],
  queued: ["running", "idle", "paused", "offline", "error", "retired"],
  running: ["idle", "queued", "error", "offline"],
  paused: ["idle", "offline", "error", "retired"],
  offline: ["idle", "error", "retired"],
  error: ["idle", "retired"],
  retired: [],
});

export function canTransitionAvatarEndpoint(from: AvatarEndpointState, to: AvatarEndpointState): boolean {
  return ENDPOINT_TRANSITIONS[from]?.includes(to) ?? false;
}

const JOB_TRANSITIONS: Readonly<Record<AvatarJobStatus, readonly AvatarJobStatus[]>> = Object.freeze({
  queued: ["dispatched", "cancelled", "failed"],
  dispatched: ["running", "cancelled", "failed", "interrupted", "indeterminate"],
  running: ["finalizing", "completed", "needs_local", "failed", "cancelled", "interrupted", "indeterminate"],
  // §19.2: finalizing is non-terminal and does not hold the endpoint execution lock. A valid
  // completed/failed/cancelled worker final still wins over a pending manifest (§20.2 rule 2/1).
  finalizing: ["needs_local", "failed", "completed", "cancelled", "interrupted", "indeterminate"],
  completed: [],
  needs_local: [],
  failed: [],
  cancelled: [],
  interrupted: [],
  indeterminate: [],
});

export function canTransitionAvatarJob(from: AvatarJobStatus, to: AvatarJobStatus): boolean {
  return JOB_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalAvatarJobStatus(status: AvatarJobStatus): boolean {
  return AVATAR_TERMINAL_JOB_STATUSES.includes(status);
}

const EVENT_DELIVERY_TRANSITIONS: Readonly<Record<AvatarEventDeliveryState, readonly AvatarEventDeliveryState[]>> =
  Object.freeze({
    recorded: ["queued", "failed"],
    queued: ["accepted", "consumed", "handled", "failed"],
    accepted: ["consumed", "failed"],
    consumed: ["handled"],
    handled: [],
    failed: [],
  });

const JOB_DISPATCH_TRANSITIONS: Readonly<Record<AvatarJobDispatchState, readonly AvatarJobDispatchState[]>> =
  Object.freeze({
    queued: ["sent", "failed", "cancelled"],
    sent: ["claimed", "failed", "cancelled"],
    claimed: ["finalized", "failed", "cancelling"],
    cancelling: ["finalized", "failed"],
    finalized: [],
    failed: [],
    cancelled: [],
  });

const BRIDGE_ANSWER_TRANSITIONS: Readonly<Record<AvatarBridgeAnswerState, readonly AvatarBridgeAnswerState[]>> =
  Object.freeze({
    queued: ["sent", "failed", "cancelled"],
    sent: ["claimed_by_bridge", "failed", "cancelled"],
    claimed_by_bridge: [],
    failed: [],
    cancelled: [],
  });

export function canTransitionAvatarOutbox(
  topic: AvatarOutboxTopic,
  from: AvatarOutboxState,
  to: AvatarOutboxState,
): boolean {
  if (topic === "event_delivery") {
    return (EVENT_DELIVERY_TRANSITIONS as Record<string, readonly string[]>)[from]?.includes(to) ?? false;
  }
  if (topic === "job_dispatch") {
    return (JOB_DISPATCH_TRANSITIONS as Record<string, readonly string[]>)[from]?.includes(to) ?? false;
  }
  if (topic === "bridge_answer") {
    return (BRIDGE_ANSWER_TRANSITIONS as Record<string, readonly string[]>)[from]?.includes(to) ?? false;
  }
  return false;
}

export function isOutboxStateValidForTopic(topic: AvatarOutboxTopic, state: string): boolean {
  if (topic === "event_delivery") return (AVATAR_EVENT_DELIVERY_STATES as readonly string[]).includes(state);
  if (topic === "job_dispatch") return (AVATAR_JOB_DISPATCH_STATES as readonly string[]).includes(state);
  if (topic === "bridge_answer") return (AVATAR_BRIDGE_ANSWER_STATES as readonly string[]).includes(state);
  return false;
}

// ── Error codes ──────────────────────────────────────────────────────────────────────────────

export type AvatarErrorCode =
  | "AVATAR_UNAVAILABLE"
  | "LEGACY_REMOTE"
  | "MEMBERSHIP_NOT_REMOTE"
  | "NO_ACTIVE_MEMBERSHIP"
  | "MEMBERSHIP_NOT_ACTIVE"
  | "MEMBERSHIP_AMBIGUOUS"
  | "SESSION_UNKNOWN"
  | "SESSION_INACTIVE"
  | "SESSION_NOT_ROOT"
  | "SESSION_ARCHIVED"
  | "PROJECT_NOT_FOUND"
  | "PROJECT_NOT_ACTIVE"
  | "AVATAR_CALL_CONTEXT_REQUIRED"
  | "AVATAR_CALL_ID_REQUIRED"
  | "POLICY_DENIED"
  | "INVALID_ARGUMENT"
  | "OBJECTIVE_INVALID"
  | "SECRET_DETECTED"
  | "IDEMPOTENCY_CONFLICT"
  | "CONTEXT_REF_UNSUPPORTED"
  | "CONTEXT_REF_INVALID"
  | "CONTEXT_REF_DENIED"
  | "CONTEXT_PATH_UNSAFE"
  | "CONTEXT_FILE_TOO_LARGE"
  | "CONTEXT_FILE_TYPE_REJECTED"
  | "CONTEXT_LIMIT_EXCEEDED"
  | "CONTEXT_SECRET_REJECTED"
  | "CONTEXT_STAGE_CONFLICT"
  | "ENDPOINT_NOT_FOUND"
  | "ENDPOINT_ALREADY_BOUND"
  | "ENDPOINT_CONFLICT"
  | "ENDPOINT_NOT_ACTIVE"
  | "ENDPOINT_NOT_ENABLED"
  | "ENDPOINT_STATE_INVALID"
  | "PROTOCOL_UNSUPPORTED"
  | "NODE_NOT_FOUND"
  | "NODE_DISABLED"
  | "AVATAR_SWITCH_BUSY"
  | "HUMAN_GATE_REQUIRED"
  | "JOB_NOT_FOUND"
  | "AVATAR_FORBIDDEN"
  | "JOB_ALREADY_TERMINAL"
  | "INVALID_JOB_TRANSITION"
  | "STALE_FENCING_TOKEN"
  | "STALE_ROW_VERSION"
  | "REMOTE_SESSION_BUSY"
  | "LEASE_EXPIRED"
  | "STATION_ACL_UNSAFE"
  | "OUTBOX_INVALID_TRANSITION"
  | "INBOX_ITEM_NOT_FOUND"
  | "REPORT_REQUIRED"
  | "INBOX_NOT_CONSUMED"
  | "INBOX_INVALID_TRANSITION"
  | "ARTIFACT_NOT_FOUND"
  | "ARTIFACT_PATH_UNSAFE"
  | "ARTIFACT_HASH_MISMATCH"
  | "ARTIFACT_SIZE_MISMATCH"
  | "ARTIFACT_ALREADY_EXISTS"
  | "ARTIFACT_INVALID"
  | "REPLAY_MISMATCH"
  | "ANSWER_EXPIRED"
  | "ANSWER_NOT_REQUESTED"
  | "ANSWER_ALREADY_RESOLVED"
  | "ANSWER_SIGNATURE_INVALID"
  | "UNTRUSTED_KEY"
  | "ANSWER_GRANT_STALE"
  | "ANSWER_KEY_UNPROVISIONED"
  | "BRIDGE_REQUEST_INVALID"
  | "BRIDGE_IDENTITY_MISMATCH"
  | "BRIDGE_MANIFEST_MISMATCH"
  | "BRIDGE_INGEST_DEADLINE"
  | "BRIDGE_LATE_REQUEST"
  | "BRIDGE_ACK_WRITE_FAILED"
  | "RETRY_NOT_HUMAN_OWNER"
  | "RETRY_GRANT_STALE"
  | "RETRY_TARGET_CHANGED"
  | "RETRY_CONFIRMATION_REQUIRED"
  | "RETRY_CONFIRMATION_MISMATCH"
  | "RETRY_NOT_REQUESTED"
  | "RETRY_OLD_ANCHOR_INVALID"
  | "BRIDGE_ANSWER_NOT_PENDING"
  | "TRANSPORT_UNAVAILABLE"
  | "AVATAR_PROVISION_FAILED"
  | "ACL_SID_DISCOVERY_FAILED"
  | "AVATAR_INTERNAL_ERROR";

export type AvatarError = {
  readonly ok: false;
  readonly code: AvatarErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
};
export type AvatarOk<T> = { readonly ok: true; readonly data: T };
export type AvatarResult<T> = AvatarOk<T> | AvatarError;

export function avatarOk<T>(data: T): AvatarOk<T> {
  return { ok: true, data };
}
export function avatarErr(
  code: AvatarErrorCode,
  message: string,
  details?: Record<string, unknown>,
): AvatarError {
  return details === undefined ? { ok: false, code, message } : { ok: false, code, message, details };
}

// ── Canonical JSON / hashing (Phase0B hardened convention, project-wide) ──────────────────────

/**
 * Deterministic JCS-style canonical JSON: object keys sorted by UTF-16 code units, no whitespace,
 * strings via JSON.stringify, finite numbers via JSON.stringify. Identical to the Phase0B hardened
 * spike helper (`spike/avatar-phase0b/src/canonical.mjs`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "number") {
    if (!Number.isFinite(value)) throw new Error("canonicalJson: non-finite number");
    return JSON.stringify(value);
  }
  if (kind === "string" || kind === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalJson(v)).join(",") + "]";
  if (kind === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return "{" + keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
  }
  throw new Error(`canonicalJson: unsupported value type ${kind}`);
}

// Local name is deliberately distinct from domain/hashing.ts's `sha256Hex`: the host bundle
// flattens modules and would otherwise rename the storage symbol, breaking the O-03 mutation
// anchor in `verify-o03-self-proof`. Public export is preserved via the alias below.
function avatarSha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}
export { avatarSha256Hex as sha256Hex };

/** Project digest convention: every digest string is `sha256:<64 lowercase hex>`. */
export function sha256Tag(input: string | Uint8Array): string {
  return "sha256:" + avatarSha256Hex(input);
}

export function sha256Canonical(value: unknown): string {
  return sha256Tag(canonicalJson(value));
}

export const SHA256_TAGGED_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * §15.1 / §16.2 resume idempotency formula, byte-for-byte:
 *   sha256("avatar-resume-v1\0" + parent_job_id + "\0" + bridge_request_id + "\0" + answer_version + "\0" + answer_hash)
 * Returned as the 64-hex digest (the value stored in `resume_idempotency_key` / child
 * `idempotency_key` is prefixed with `avatar-resume-v1:` by the caller so it cannot collide with
 * direct-dispatch keys).
 */
export function computeAvatarResumeIdempotencyKey(
  parentJobId: string,
  bridgeRequestId: string,
  answerVersion: number,
  answerHash: string,
): string {
  if (!parentJobId || !bridgeRequestId || !answerHash) throw new Error("resume key inputs required");
  if (!Number.isInteger(answerVersion) || answerVersion < 1) throw new Error("answerVersion must be >= 1");
  return avatarSha256Hex(["avatar-resume-v1", parentJobId, bridgeRequestId, String(answerVersion), answerHash].join("\0"));
}

/** Phase1A stored resume key form: namespaced to avoid collisions with direct dispatch keys. */
export function avatarResumeIdempotencyKey(
  parentJobId: string,
  bridgeRequestId: string,
  answerVersion: number,
  answerHash: string,
): string {
  return "avatar-resume-v1:" + computeAvatarResumeIdempotencyKey(
    parentJobId, bridgeRequestId, answerVersion, answerHash,
  );
}

/**
 * Phase0B hardened bridge manifest hash (also used by Phase1B):
 *   canonicalItems = sorted by requestId UTF-16, each exactly {requestId, requestHash, expiresAt}
 *   canonicalManifest = {v:"avatar-bridge-manifest-v1", endpointId, jobId, remoteSessionId,
 *                        expectedCount, items}
 *   manifestHash = "sha256:" + hex(sha256(UTF8(canonicalJson(canonicalManifest))))
 * `expiresAt` is normalised to `new Date(ms).toISOString()`.
 */
export function computeAvatarBridgeManifestHash(input: {
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly items: readonly { readonly requestId: string; readonly requestHash: string; readonly expiresAt: string }[];
}): string {
  const items = input.items.map((it) => ({
    requestId: it.requestId,
    requestHash: it.requestHash,
    expiresAt: new Date(Date.parse(it.expiresAt)).toISOString(),
  })).sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  return sha256Canonical({
    v: "avatar-bridge-manifest-v1",
    endpointId: input.endpointId,
    jobId: input.jobId,
    remoteSessionId: input.remoteSessionId,
    expectedCount: items.length,
    items,
  });
}

/**
 * Phase0B hardened bridge request hash. `manifestHash` is deliberately NOT part of requestHash
 * (manifest items already carry every requestHash; including it would be circular). The manifest
 * envelope binds the request separately.
 */
export function computeAvatarBridgeRequestHash(input: {
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly requestId: string;
  readonly nonce: string;
  readonly seq: number;
  readonly kind: string;
  readonly question: string;
  readonly refs: readonly unknown[];
  readonly expiresAt: string;
  readonly deferredJobId: string;
}): string {
  return sha256Canonical({
    v: "avatar-bridge-request-v1",
    endpointId: input.endpointId,
    jobId: input.jobId,
    remoteSessionId: input.remoteSessionId,
    requestId: input.requestId,
    nonce: input.nonce,
    seq: input.seq,
    kind: input.kind,
    question: input.question,
    refs: input.refs,
    expiresAt: input.expiresAt,
    deferredJobId: input.deferredJobId,
  });
}

/** Phase1A input-file manifest hash (same canonicalJson/sha256Tag algorithm, own domain tag). */
export function computeAvatarInputManifestHash(input: {
  readonly jobId: string;
  readonly endpointId: string;
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mode?: string;
    readonly mime?: string;
  }[];
}): string {
  const files = input.files.map((f) => ({
    path: f.path,
    sha256: f.sha256,
    bytes: f.bytes,
    ...(f.mode !== undefined ? { mode: f.mode } : {}),
    ...(f.mime !== undefined ? { mime: f.mime } : {}),
  })).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha256Canonical({
    v: "avatar-input-manifest-v1",
    jobId: input.jobId,
    endpointId: input.endpointId,
    files,
  });
}

export function computeAvatarContextBundleHash(bundle: unknown): string {
  return sha256Canonical(bundle);
}

// ── Idempotency ──────────────────────────────────────────────────────────────────────────────

/**
 * Stable dispatch idempotency key derived from the real host-injected `exec.agent.id` (host
 * session id) and `exec.callId`. A replayed tool call (same host call) maps to the same job; a
 * different payload under the same call id is rejected as IDEMPOTENCY_CONFLICT.
 */
export function deriveAvatarIdempotencyKey(hostSessionId: string, callId: string): string {
  const hs = hostSessionId.trim();
  const cid = callId.trim();
  if (!hs || !cid) throw new Error("hostSessionId and callId are required");
  return "avatar-dispatch-v1:" + avatarSha256Hex(canonicalJson({
    v: "avatar-dispatch-idem-v1",
    hostSessionId: hs,
    callId: cid,
  }));
}

export interface AvatarContextRefInput {
  readonly kind?: unknown;
  readonly id?: unknown;
  readonly path?: unknown;
}

export interface NormalizedAvatarContextRef {
  readonly kind: "project_goal" | "memory" | "library_item" | "workspace_file";
  readonly id?: string;
  readonly path?: string;
}

export interface NormalizedAvatarDispatchInput {
  readonly objective: string;
  readonly contextRefs: readonly NormalizedAvatarContextRef[];
  readonly mode: "async" | "wait";
  readonly timeoutSec: number;
}

export const AVATAR_LIMITS = Object.freeze({
  maxObjectiveChars: 8000,
  maxContextRefs: 16,
  maxContextFiles: 8,
  maxContextFileBytes: 2 * 1024 * 1024,
  maxContextTotalBytes: 8 * 1024 * 1024,
  maxContextDepth: 8,
  maxPathChars: 260,
  maxResultPreviewChars: 4000,
  maxEventPreviewChars: 512,
  defaultTimeoutSec: 900,
  maxTimeoutSec: 3600,
  defaultWaitMs: 2000,
  maxStagingPathChars: 1024,
});

export interface AvatarNormalizeDispatchOptions {
  readonly maxContextRefs?: number;
  readonly maxObjectiveChars?: number;
  readonly maxTimeoutSec?: number;
  readonly defaultTimeoutSec?: number;
}

/**
 * Validates and normalises the scalar dispatch fields. Returns a plain error string (mapped to
 * OBJECTIVE_INVALID / CONTEXT_REF_INVALID / SECRET_DETECTED by the service).
 */
export function normalizeAvatarDispatchInput(
  raw: {
    readonly objective?: unknown;
    readonly contextRefs?: unknown;
    readonly mode?: unknown;
    readonly timeoutSec?: unknown;
  },
  options: AvatarNormalizeDispatchOptions = {},
): { readonly ok: true; readonly value: NormalizedAvatarDispatchInput }
  | { readonly ok: false; readonly code: AvatarErrorCode; readonly message: string } {
  const maxObjectiveChars = options.maxObjectiveChars ?? AVATAR_LIMITS.maxObjectiveChars;
  const maxContextRefs = options.maxContextRefs ?? AVATAR_LIMITS.maxContextRefs;
  const maxTimeoutSec = options.maxTimeoutSec ?? AVATAR_LIMITS.maxTimeoutSec;
  const defaultTimeoutSec = options.defaultTimeoutSec ?? AVATAR_LIMITS.defaultTimeoutSec;

  if (typeof raw.objective !== "string") {
    return { ok: false, code: "OBJECTIVE_INVALID", message: "objective 必须是字符串" };
  }
  const objective = raw.objective.trim();
  if (objective.length === 0 || objective.length > maxObjectiveChars) {
    return { ok: false, code: "OBJECTIVE_INVALID", message: `objective 长度必须在 1..${maxObjectiveChars} 之间` };
  }
  if (/[\u0000\u0008\u000b\u000c\u001a]/.test(objective)) {
    return { ok: false, code: "OBJECTIVE_INVALID", message: "objective 含非法控制字符" };
  }
  if (redactCorpusText(objective, 0).redactedCount > 0) {
    return { ok: false, code: "SECRET_DETECTED", message: "objective 疑似包含凭据/密钥，已拒绝派发（凭据不得进入远端上下文）" };
  }

  let mode: "async" | "wait" = "async";
  if (raw.mode !== undefined && raw.mode !== null && raw.mode !== "") {
    if (raw.mode !== "async" && raw.mode !== "wait") {
      return { ok: false, code: "INVALID_ARGUMENT", message: "mode 只能是 async 或 wait" };
    }
    mode = raw.mode;
  }

  let timeoutSec = defaultTimeoutSec;
  if (raw.timeoutSec !== undefined && raw.timeoutSec !== null) {
    if (typeof raw.timeoutSec !== "number" || !Number.isFinite(raw.timeoutSec) || raw.timeoutSec <= 0) {
      return { ok: false, code: "INVALID_ARGUMENT", message: "timeoutSec 必须是正数" };
    }
    timeoutSec = Math.min(Math.ceil(raw.timeoutSec), maxTimeoutSec);
  }

  const refsRaw = raw.contextRefs === undefined || raw.contextRefs === null ? [] : raw.contextRefs;
  if (!Array.isArray(refsRaw)) {
    return { ok: false, code: "CONTEXT_REF_INVALID", message: "contextRefs 必须是数组" };
  }
  if (refsRaw.length > maxContextRefs) {
    return { ok: false, code: "CONTEXT_LIMIT_EXCEEDED", message: `contextRefs 最多 ${maxContextRefs} 项` };
  }
  const normalizedRefs: NormalizedAvatarContextRef[] = [];
  for (const item of refsRaw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false, code: "CONTEXT_REF_INVALID", message: "contextRefs 每项必须是对象" };
    }
    const obj = item as Record<string, unknown>;
    const allowedKeys = new Set(["kind", "id", "path"]);
    for (const key of Object.keys(obj)) {
      if (!allowedKeys.has(key)) {
        return { ok: false, code: "CONTEXT_REF_INVALID", message: `contextRefs.${key} 不是允许的字段（不接受任意 root/绝对路径）` };
      }
    }
    const kind = obj.kind;
    if (kind !== "project_goal" && kind !== "memory" && kind !== "library_item" && kind !== "workspace_file") {
      return { ok: false, code: "CONTEXT_REF_UNSUPPORTED", message: "仅支持 project_goal / memory / library_item / workspace_file 四种 contextRefs" };
    }
    if (kind === "workspace_file") {
      if (typeof obj.path !== "string" || obj.path.trim().length === 0) {
        return { ok: false, code: "CONTEXT_REF_INVALID", message: "workspace_file 需要相对 path" };
      }
      if (obj.id !== undefined && obj.id !== null) {
        return { ok: false, code: "CONTEXT_REF_INVALID", message: "workspace_file 只接受 path，不接受 id" };
      }
      normalizedRefs.push({ kind, path: obj.path.trim() });
      continue;
    }
    if (obj.path !== undefined && obj.path !== null) {
      return { ok: false, code: "CONTEXT_REF_INVALID", message: `${kind} 不接受 path（只由服务端解析 id）` };
    }
    if (kind === "project_goal") {
      if (obj.id !== undefined && obj.id !== null && obj.id !== "" && obj.id !== "current") {
        return { ok: false, code: "CONTEXT_REF_INVALID", message: "project_goal 只引用当前项目目标，不接受自由 id" };
      }
      normalizedRefs.push({ kind });
      continue;
    }
    if (typeof obj.id !== "string" || !/^[A-Za-z0-9_.:-]{1,160}$/.test(obj.id.trim())) {
      return { ok: false, code: "CONTEXT_REF_INVALID", message: `${kind} 需要合法的 id` };
    }
    normalizedRefs.push({ kind, id: obj.id.trim() });
  }
  // Deduplicate exact references (order-insensitive for idempotency hashing).
  const deduped = [...new Map(normalizedRefs.map((r) => [canonicalJson(r), r])).values()];
  return { ok: true, value: { objective, contextRefs: deduped, mode, timeoutSec } };
}

/** Normalised, order-independent context refs used in the idempotency request hash. */
export function contextRefsForHash(refs: readonly NormalizedAvatarContextRef[]): readonly NormalizedAvatarContextRef[] {
  return [...refs].map((r) => {
    if (r.kind === "workspace_file") {
      return { kind: r.kind, path: (r.path ?? "").replace(/\\/g, "/").replace(/^\.\//, "") };
    }
    return r.id === undefined ? { kind: r.kind } : { kind: r.kind, id: r.id };
  }).sort((a, b) => {
    const ka = canonicalJson(a);
    const kb = canonicalJson(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

export function computeAvatarDispatchHash(
  membershipId: string,
  input: NormalizedAvatarDispatchInput,
): string {
  return sha256Canonical({
    v: "avatar-dispatch-v1",
    membershipId,
    objective: input.objective,
    contextRefs: contextRefsForHash(input.contextRefs),
    mode: input.mode,
    timeoutSec: input.timeoutSec,
  });
}

// ── ContextBundle v1 (Phase1A: metadata/summary; no credentials; staged text files only) ─────

export interface AvatarContextBundleV1 {
  readonly schemaVersion: 1;
  readonly jobId: string;
  readonly endpointId: string;
  readonly identity: {
    readonly botId: string;
    readonly membershipId: string;
    readonly projectId: string;
    readonly streamId: string | null;
    readonly role: ProjectRole;
    readonly localSessionUid: string;
    readonly botDisplayName: string;
  };
  readonly roleBrief: string;
  readonly remoteInstructions: {
    readonly userFacing: false;
    readonly workspace: string;
    readonly askLocalTool: string | null;
    readonly missingInfoRule: string;
    readonly securityBoundary: string;
  };
  readonly task: {
    readonly objective: string;
    readonly acceptance: readonly string[];
    readonly constraints: readonly string[];
    readonly deadlineMs?: number;
  };
  readonly projectContext: {
    readonly goalRef?: string;
    readonly goalTitle?: string;
    readonly goalVersion?: string;
    readonly goalExcerpt?: string;
  } | null;
  readonly memoryRefs: ReadonlyArray<{
    readonly scope: "project" | "role" | "bot";
    readonly id: string;
    readonly title: string;
    readonly excerpt?: string;
    readonly version?: string;
  }>;
  readonly libraryRefs: ReadonlyArray<{
    readonly itemId: string;
    readonly kind: string;
    readonly title: string;
    readonly contentMode: "metadata" | "inline" | "staged_path";
  }>;
  readonly inputFiles: ReadonlyArray<{
    readonly path: string;
    readonly stagedPath: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mode: string;
    readonly mime: string;
  }>;
  readonly allowedLocalReads: {
    readonly kinds: readonly string[];
    readonly roots: readonly string[];
    readonly scopes: readonly string[];
    readonly maxResponseBytes: number;
  };
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly nonce?: string;
}

export interface AvatarInputManifestV1 {
  readonly v: "avatar-input-manifest-v1";
  readonly jobId: string;
  readonly endpointId: string;
  readonly createdAt: string;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly stagedPath: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly mode: string;
    readonly mime: string;
  }>;
  readonly manifestSha256: string;
}

export interface AvatarJobEnvelopeV1 {
  readonly protocolVersion: 2;
  readonly kind: "avatar_run";
  readonly jobId: string;
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly taskOrdinal: number;
  readonly objective: string;
  readonly contextBundle: AvatarContextBundleV1;
  readonly contextBundleSha256: string;
  readonly inputManifest: AvatarInputManifestV1;
  readonly timeoutMs: number;
  readonly createdAt: string;
  readonly idempotencyKey: string;
  /** Runtime revision: server-authoritative resume intent from endpoint.remoteSessionId. */
  readonly requestedSessionId?: string | null;
  /** Runtime revision: empty array means collect all ordinary workspace artifacts. */
  readonly artifactPaths?: readonly string[];
  /** Runtime revision: worker-enforced artifact collection ceilings. */
  readonly limits?: {
    readonly maxArtifacts: number;
    readonly maxArtifactBytes: number;
    readonly maxTotalArtifactBytes: number;
  };
  /** Runtime revision: sha256Tag(canonicalJson(envelope without envelopeSha256)). */
  readonly envelopeSha256?: string;
}

const RUNTIME_BROAD_SIDS: ReadonlySet<string> = new Set([
  "S-1-1-0", "S-1-5-4", "S-1-5-11", "S-1-5-32-545", "S-1-5-32-546",
]);

/**
 * Runtime revision capability matrix gate. A protocol-2 endpoint is dispatchable only when the
 * owner-probed capability record proves a v2 persistent worker plus a safe ACL probe over an
 * exact SID allowlist. Missing/mismatched capabilities are explicit legacy/unavailable states,
 * never a silent fallback to v1.
 */
export function isValidAvatarRuntimeCapabilities(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  const workerVersion = typeof raw.workerVersion === "string" ? raw.workerVersion : "";
  const major = /^(\d+)\./.exec(workerVersion);
  if (!major || Number(major[1]) < 2) return false;
  if (raw.protocolVersion !== 2) return false;
  if (!Array.isArray(raw.capabilities)) return false;
  const caps = raw.capabilities.map((x) => String(x));
  if (!caps.includes("avatarJobs") || !caps.includes("persistentSession")) return false;
  // Phase1B is deferred-only: a v2 runtime must prove the real MCP bridge asset/profile was
  // installed and preflighted. Missing bridge capability is an explicit legacy/unavailable gate,
  // never a silent downgrade to a bridge-less worker.
  if (raw.mcpClientAvailable !== true || raw.bridgeTool !== true) return false;
  if (!caps.includes("mcpBridge") || !caps.includes("deferredOnly")) return false;
  if (raw.inlineBrokerEnabled === true) return false;
  if (raw.aclSafe !== true) return false;
  const sids = Array.isArray(raw.allowedSids)
    ? raw.allowedSids
    : (isRecord(raw.acl) && Array.isArray(raw.acl.allowedSids) ? raw.acl.allowedSids : []);
  if (sids.length === 0 || sids.length > 8) return false;
  for (const rawSid of sids) {
    const sid = String(rawSid).trim().toUpperCase();
    if (!/^S-\d+(-\d+)+$/.test(sid) || RUNTIME_BROAD_SIDS.has(sid)) return false;
  }
  return true;
}

/** Minimal membership shape needed to decide whether a v2 endpoint may serve it right now. */
export interface AvatarEndpointUsabilitySubject {
  readonly runtimeNodeId?: string | null;
}

export type AvatarEndpointUsabilityDecision =
  | { readonly ok: true; readonly endpoint: AvatarEndpointRecord }
  | { readonly ok: false; readonly error: AvatarError };

/**
 * Single source of truth for endpoint usability (enabled, protocol >= 2, valid runtime
 * capabilities, non-blocking state, and runtime_node_id === endpoint.nodeId). Shared by
 * AvatarService dispatch and the SteeringDispatcher v2 routing hint so the two never drift.
 */
export function decideAvatarEndpointUsability(
  member: AvatarEndpointUsabilitySubject,
  endpoint: AvatarEndpointRecord | null,
): AvatarEndpointUsabilityDecision {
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

/** Read-only routing snapshot consumed by SteeringDispatcher (current endpoint + any history). */
export interface AvatarEndpointRouteSnapshot {
  readonly endpoint: AvatarEndpointRecord | null;
  readonly hasAnyEndpoint: boolean;
}

/** Relay/Worker v2 injection port. Phase1B/Worker v2 implements it; Phase1A tests use a fake. */
export interface AvatarRelayDeliveryResult {
  readonly ok: boolean;
  readonly errorCode?: string;
  readonly errorMessage?: string;
  readonly retryable?: boolean;
}

export interface AvatarRelayPort {
  /** Deliver the job envelope to the station inbox (fake in tests; real SSH/scp in Relay). */
  deliverJob(input: {
    readonly job: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord;
    readonly outbox: AvatarOutboxRecord;
    readonly envelope: AvatarJobEnvelopeV1;
  }): Promise<AvatarRelayDeliveryResult> | AvatarRelayDeliveryResult;
  /** Optional cancel signal; the authoritative terminal confirmation still arrives via recordWorkerFinal. */
  requestCancel?(input: {
    readonly job: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord;
  }):
    | Promise<{ readonly ok: boolean; readonly errorCode?: string; readonly errorMessage?: string }>
    | { readonly ok: boolean; readonly errorCode?: string; readonly errorMessage?: string };
}

// ── Stored record shapes (camelCase; the store maps SQLite rows to these) ─────────────────────

export interface AvatarEndpointRecord {
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly localSessionUid: string;
  readonly nodeId: string;
  readonly nodeNameSnapshot: string;
  readonly remoteDshHome: string;
  readonly remoteProfile: string;
  readonly workspaceDir: string;
  readonly remoteSessionId: string | null;
  readonly avatarState: AvatarEndpointState;
  readonly enabled: boolean;
  readonly protocolVersion: number;
  readonly capabilities: Record<string, unknown>;
  readonly lastError: string;
  readonly supersedesEndpointId: string | null;
  readonly fencingToken: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly bridgeCursor: number;
  readonly nextTaskOrdinal: number;
  readonly answerKeyId: string | null;
  readonly answerPublicKeyPem: string | null;
  readonly answerKeyFingerprint: string | null;
  readonly answerKeyProvisionedAt: string | null;
  readonly answerKeyProvisionEventId: string | null;
  readonly rowVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AvatarJobRecord {
  readonly jobId: string;
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly botId: string;
  readonly localSessionUid: string;
  readonly triggerKind: AvatarJobTriggerKind;
  readonly sourceMessageId: string | null;
  readonly threadId: string | null;
  readonly parentJobId: string | null;
  readonly delegationId: string | null;
  readonly taskOrdinal: number;
  readonly objective: string;
  readonly contextBundle: Record<string, unknown>;
  readonly contextBundleSha256: string;
  readonly inputManifest: Record<string, unknown>;
  readonly inputManifestSha256: string | null;
  readonly idempotencyKey: string;
  readonly idempotencyHash: string;
  readonly status: AvatarJobStatus;
  readonly attempts: number;
  readonly remoteSessionId: string | null;
  readonly workspaceSnapshotSha256: string | null;
  readonly resultRef: string | null;
  readonly resultPreview: string;
  readonly resultJson: Record<string, unknown>;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly cancelRequested: boolean;
  readonly cancelRequestedAt: string | null;
  readonly cancelledBy: string | null;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly fencingToken: number | null;
  readonly remoteExecutionId: string | null;
  readonly outboxSeq: number | null;
  readonly outboxAckAt: string | null;
  readonly partialResultRef: string | null;
  readonly resumeContext: Record<string, unknown> | null;
  readonly bridgeManifestHash: string | null;
  readonly deferredRequestIds: readonly string[] | null;
  readonly expectedCount: number | null;
  readonly finalizingDeadlineAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly lastEventId: string | null;
  readonly rowVersion: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AvatarBridgeRequestRecord {
  readonly bridgeRequestId: string;
  readonly requestNonce: string;
  readonly requestRemoteSeq: number;
  readonly jobId: string;
  readonly endpointId: string;
  readonly remoteSessionId: string | null;
  readonly membershipId: string;
  readonly requestKind: AvatarBridgeRequestKind;
  readonly requestJson: Record<string, unknown>;
  readonly requestHash: string;
  readonly manifestHash: string | null;
  readonly status: AvatarBridgeRequestStatus;
  readonly answerJson: Record<string, unknown> | null;
  readonly answerHash: string | null;
  readonly answerVersion: number;
  readonly resolutionKind: AvatarBridgeResolutionKind | null;
  readonly resolvedBy: string | null;
  readonly deferredJobId: string | null;
  readonly resumeJobId: string | null;
  readonly resumeState: AvatarBridgeResumeState;
  readonly retrySeq: number;
  readonly parentBridgeRequestId: string | null;
  readonly retryOfRequestId: string | null;
  readonly confirmationRef: string | null;
  readonly grantId: string | null;
  readonly grantVersion: number | null;
  readonly targetVersion: string | null;
  readonly targetHash: string | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
  readonly attempts: number;
  readonly answerSignature: Record<string, unknown> | null;
  readonly ackJson: Record<string, unknown> | null;
  readonly ackSha256: string | null;
  readonly ackWrittenAt: string | null;
  readonly ackAttempts: number;
  readonly orphanReason: string;
  readonly rowVersion: number;
}

export interface AvatarBridgeResumeRecord {
  readonly bridgeRequestId: string;
  readonly answerVersion: number;
  readonly childJobId: string;
  readonly resumeIdempotencyKey: string;
  readonly createdAt: string;
}

export interface AvatarOutboxRecord {
  readonly deliveryId: string;
  readonly topic: AvatarOutboxTopic;
  readonly refId: string;
  readonly targetKind: AvatarOutboxTargetKind;
  readonly targetId: string;
  readonly state: AvatarOutboxState;
  readonly attempt: number;
  readonly leaseOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly lastError: string;
  readonly lastSentAt: string | null;
  readonly claimedAt: string | null;
  readonly finalizedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AvatarArtifactRecord {
  readonly artifactId: string;
  readonly jobId: string;
  readonly endpointId: string;
  readonly relPath: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly source: "remote_change" | "delivered" | "staged";
  readonly localStagingPath: string;
  readonly mime: string;
  readonly state: "staged" | "applied" | "rejected";
  readonly verifiedAt: string;
  readonly appliedAt: string | null;
  readonly createdAt: string;
}

// ── Service/tool DTOs ────────────────────────────────────────────────────────────────────────

export interface AvatarToolCaller {
  /** Trusted host-injected DSH session id (`exec.agent.id`). */
  readonly hostSessionId?: string | null;
  /** Trusted host-injected tool call id (`exec.callId`). */
  readonly callId?: string | null;
}

export interface AvatarJobSummary {
  readonly jobId: string;
  readonly endpointId: string;
  readonly status: AvatarJobStatus;
  readonly triggerKind: AvatarJobTriggerKind;
  readonly taskOrdinal: number;
  readonly objectivePreview: string;
  readonly parentJobId: string | null;
  readonly resultRef: string | null;
  readonly resultPreview: string;
  readonly resultJson: Record<string, unknown>;
  readonly errorCode: string;
  readonly errorDetail: string;
  readonly cancelRequested: boolean;
  readonly remoteSessionId: string | null;
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly updatedAt: string;
}

export interface AvatarInboxItemView {
  readonly deliveryId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly jobId: string;
  readonly jobStatus: AvatarJobStatus | null;
  readonly state: AvatarEventDeliveryState;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly delivered: boolean;
  readonly resultPreview: string;
  readonly errorCode: string | null;
}

export interface AvatarDispatchResult {
  readonly jobId: string;
  readonly status: AvatarJobStatus;
  readonly endpointId: string;
  readonly queuePosition: number;
  readonly idempotentReplay: boolean;
  readonly mode: "async" | "wait";
  readonly waitTimedOut?: boolean;
  readonly waitedMs?: number;
}

export interface AvatarEndpointSummary {
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly nodeId: string;
  readonly avatarState: AvatarEndpointState;
  readonly enabled: boolean;
  readonly protocolVersion: number;
  readonly remoteSessionId: string | null;
  readonly fencingToken: number;
  readonly rowVersion: number;
}

export function previewText(raw: unknown, maxChars: number): string {
  const s = typeof raw === "string" ? raw : "";
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 1)) + "…";
}

export function avatarJobSummary(job: AvatarJobRecord, maxPreview = 600): AvatarJobSummary {
  return {
    jobId: job.jobId,
    endpointId: job.endpointId,
    status: job.status,
    triggerKind: job.triggerKind,
    taskOrdinal: job.taskOrdinal,
    objectivePreview: previewText(job.objective, 240),
    parentJobId: job.parentJobId,
    resultRef: job.resultRef,
    resultPreview: previewText(job.resultPreview, maxPreview),
    resultJson: job.resultJson,
    errorCode: job.errorCode,
    errorDetail: previewText(job.errorDetail, 600),
    cancelRequested: job.cancelRequested,
    remoteSessionId: job.remoteSessionId,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    updatedAt: job.updatedAt,
  };
}

export function avatarEndpointSummary(ep: AvatarEndpointRecord): AvatarEndpointSummary {
  return {
    endpointId: ep.endpointId,
    membershipId: ep.membershipId,
    projectId: ep.projectId,
    nodeId: ep.nodeId,
    avatarState: ep.avatarState,
    enabled: ep.enabled,
    protocolVersion: ep.protocolVersion,
    remoteSessionId: ep.remoteSessionId,
    fencingToken: ep.fencingToken,
    rowVersion: ep.rowVersion,
  };
}

/**
 * Historical export name. The old local implementation only checked "non-null, non-array object",
 * i.e. `isRecord` semantics (not the strict plain-object check). Kept as an alias for compatibility.
 */
export { isRecord as isPlainRecord };
