/**
 * Remote Avatar Phase1A SQLite store (`src/storage/avatar-store.ts`, control migration 0023).
 *
 * This module owns SQL only: row mapping, unique/CAS guarded writes and the read helpers used by
 * AvatarService. It never opens another connection and never performs filesystem/network IO.
 * State-machine validation is done by AvatarService first and backstopped by conditional UPDATEs
 * (`WHERE row_version = ?` / `WHERE state = ?`) plus the migration CHECK constraints.
 */
import type {
  AvatarArtifactRecord,
  AvatarBridgeRequestRecord,
  AvatarBridgeResumeRecord,
  AvatarEndpointRecord,
  AvatarJobRecord,
  AvatarOutboxRecord,
  AvatarOutboxState,
  AvatarOutboxTargetKind,
  AvatarOutboxTopic,
} from "../domain/avatar.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

function str(v: unknown): string {
  return v === null || v === undefined ? "" : String(v);
}
function nstr(v: unknown): string | null {
  return v === null || v === undefined ? null : String(v);
}
function num(v: unknown, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function nnum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function bool(v: unknown): boolean {
  return Number(v) === 1;
}
function jsonObject(v: unknown): Record<string, unknown> {
  if (typeof v !== "string" || v.length === 0) return {};
  try {
    const parsed = JSON.parse(v) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}
function jsonObjectOrNull(v: unknown): Record<string, unknown> | null {
  if (typeof v !== "string" || v.length === 0) return null;
  try {
    const parsed = JSON.parse(v) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}
function jsonStringArrayOrNull(v: unknown): readonly string[] | null {
  if (typeof v !== "string" || v.length === 0) return null;
  try {
    const parsed = JSON.parse(v) as unknown;
    return Array.isArray(parsed) ? parsed.map((x) => String(x)) : null;
  } catch {
    return null;
  }
}
function jsonOrObject(v: unknown): string {
  if (typeof v === "string") return v;
  return JSON.stringify(v ?? {});
}
function jsonOrEmptyArray(v: unknown): string {
  if (typeof v === "string") return v;
  return JSON.stringify(v ?? []);
}

// ── Row mappers ──────────────────────────────────────────────────────────────────────────────

function mapEndpoint(row: Record<string, unknown>): AvatarEndpointRecord {
  return {
    endpointId: str(row.endpoint_id),
    membershipId: str(row.membership_id),
    projectId: str(row.project_id),
    botId: str(row.bot_id),
    localSessionUid: str(row.local_session_uid),
    nodeId: str(row.node_id),
    nodeNameSnapshot: str(row.node_name_snapshot),
    remoteDshHome: str(row.remote_dsh_home),
    remoteProfile: str(row.remote_profile),
    workspaceDir: str(row.workspace_dir),
    remoteSessionId: nstr(row.remote_session_id),
    avatarState: str(row.avatar_state) as AvatarEndpointRecord["avatarState"],
    enabled: bool(row.enabled),
    protocolVersion: num(row.protocol_version),
    capabilities: jsonObject(row.capabilities_json),
    lastError: str(row.last_error),
    supersedesEndpointId: nstr(row.supersedes_endpoint_id),
    fencingToken: num(row.fencing_token),
    leaseOwner: nstr(row.lease_owner),
    leaseExpiresAt: nstr(row.lease_expires_at),
    bridgeCursor: num(row.bridge_cursor),
    nextTaskOrdinal: num(row.next_task_ordinal),
    answerKeyId: nstr(row.answer_key_id),
    answerPublicKeyPem: nstr(row.answer_public_key_pem),
    answerKeyFingerprint: nstr(row.answer_key_fingerprint),
    answerKeyProvisionedAt: nstr(row.answer_key_provisioned_at),
    answerKeyProvisionEventId: nstr(row.answer_key_provision_event_id),
    rowVersion: num(row.row_version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapJob(row: Record<string, unknown>): AvatarJobRecord {
  return {
    jobId: str(row.job_id),
    endpointId: str(row.endpoint_id),
    membershipId: str(row.membership_id),
    projectId: str(row.project_id),
    botId: str(row.bot_id),
    localSessionUid: str(row.local_session_uid),
    triggerKind: str(row.trigger_kind) as AvatarJobRecord["triggerKind"],
    sourceMessageId: nstr(row.source_message_id),
    threadId: nstr(row.thread_id),
    parentJobId: nstr(row.parent_job_id),
    delegationId: nstr(row.delegation_id),
    taskOrdinal: num(row.task_ordinal),
    objective: str(row.objective),
    contextBundle: jsonObject(row.context_bundle_json),
    contextBundleSha256: str(row.context_bundle_sha256),
    inputManifest: jsonObject(row.input_manifest_json),
    inputManifestSha256: nstr(row.input_manifest_sha256),
    idempotencyKey: str(row.idempotency_key),
    idempotencyHash: str(row.idempotency_hash),
    status: str(row.status) as AvatarJobRecord["status"],
    attempts: num(row.attempts),
    remoteSessionId: nstr(row.remote_session_id),
    workspaceSnapshotSha256: nstr(row.workspace_snapshot_sha256),
    resultRef: nstr(row.result_ref),
    resultPreview: str(row.result_preview),
    resultJson: jsonObject(row.result_json),
    errorCode: str(row.error_code),
    errorDetail: str(row.error_detail),
    cancelRequested: bool(row.cancel_requested),
    cancelRequestedAt: nstr(row.cancel_requested_at),
    cancelledBy: nstr(row.cancelled_by),
    leaseOwner: nstr(row.lease_owner),
    leaseExpiresAt: nstr(row.lease_expires_at),
    fencingToken: nnum(row.fencing_token),
    remoteExecutionId: nstr(row.remote_execution_id),
    outboxSeq: nnum(row.outbox_seq),
    outboxAckAt: nstr(row.outbox_ack_at),
    partialResultRef: nstr(row.partial_result_ref),
    resumeContext: jsonObjectOrNull(row.resume_context_json),
    bridgeManifestHash: nstr(row.bridge_manifest_hash),
    deferredRequestIds: jsonStringArrayOrNull(row.deferred_request_ids_json),
    expectedCount: nnum(row.expected_count),
    finalizingDeadlineAt: nstr(row.finalizing_deadline_at),
    startedAt: nstr(row.started_at),
    finishedAt: nstr(row.finished_at),
    lastEventId: nstr(row.last_event_id),
    rowVersion: num(row.row_version, 1),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapBridgeRequest(row: Record<string, unknown>): AvatarBridgeRequestRecord {
  return {
    bridgeRequestId: str(row.bridge_request_id),
    requestNonce: str(row.request_nonce),
    requestRemoteSeq: num(row.request_remote_seq),
    jobId: str(row.job_id),
    endpointId: str(row.endpoint_id),
    remoteSessionId: nstr(row.remote_session_id),
    membershipId: str(row.membership_id),
    requestKind: str(row.request_kind) as AvatarBridgeRequestRecord["requestKind"],
    requestJson: jsonObject(row.request_json),
    requestHash: str(row.request_hash),
    manifestHash: nstr(row.manifest_hash),
    status: str(row.status) as AvatarBridgeRequestRecord["status"],
    answerJson: jsonObjectOrNull(row.answer_json),
    answerHash: nstr(row.answer_hash),
    answerVersion: num(row.answer_version),
    resolutionKind: (nstr(row.resolution_kind) ?? null) as AvatarBridgeRequestRecord["resolutionKind"],
    resolvedBy: nstr(row.resolved_by),
    deferredJobId: nstr(row.deferred_job_id),
    resumeJobId: nstr(row.resume_job_id),
    resumeState: str(row.resume_state) as AvatarBridgeRequestRecord["resumeState"],
    retrySeq: num(row.retry_seq),
    parentBridgeRequestId: nstr(row.parent_bridge_request_id),
    retryOfRequestId: nstr(row.retry_of_request_id),
    confirmationRef: nstr(row.confirmation_ref),
    grantId: nstr(row.grant_id),
    grantVersion: nnum(row.grant_version),
    targetVersion: nstr(row.target_version),
    targetHash: nstr(row.target_hash),
    createdAt: str(row.created_at),
    answeredAt: nstr(row.answered_at),
    expiresAt: str(row.expires_at),
    consumedAt: nstr(row.consumed_at),
    attempts: num(row.attempts),
    answerSignature: jsonObjectOrNull(row.answer_signature_json),
    ackJson: jsonObjectOrNull(row.ack_json),
    ackSha256: nstr(row.ack_sha256),
    ackWrittenAt: nstr(row.ack_written_at),
    ackAttempts: num(row.ack_attempts),
    orphanReason: str(row.orphan_reason),
    rowVersion: num(row.row_version, 1),
  };
}

function mapBridgeResume(row: Record<string, unknown>): AvatarBridgeResumeRecord {
  return {
    bridgeRequestId: str(row.bridge_request_id),
    answerVersion: num(row.answer_version),
    childJobId: str(row.child_job_id),
    resumeIdempotencyKey: str(row.resume_idempotency_key),
    createdAt: str(row.created_at),
  };
}

function mapOutbox(row: Record<string, unknown>): AvatarOutboxRecord {
  return {
    deliveryId: str(row.delivery_id),
    topic: str(row.topic) as AvatarOutboxTopic,
    refId: str(row.ref_id),
    targetKind: str(row.target_kind) as AvatarOutboxTargetKind,
    targetId: str(row.target_id),
    state: str(row.state) as AvatarOutboxState,
    attempt: num(row.attempt),
    leaseOwner: nstr(row.lease_owner),
    leaseExpiresAt: nstr(row.lease_expires_at),
    lastError: str(row.last_error),
    lastSentAt: nstr(row.last_sent_at),
    claimedAt: nstr(row.claimed_at),
    finalizedAt: nstr(row.finalized_at),
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapArtifact(row: Record<string, unknown>): AvatarArtifactRecord {
  return {
    artifactId: str(row.artifact_id),
    jobId: str(row.job_id),
    endpointId: str(row.endpoint_id),
    relPath: str(row.rel_path),
    sha256: str(row.sha256),
    bytes: num(row.bytes),
    source: str(row.source) as AvatarArtifactRecord["source"],
    localStagingPath: str(row.local_staging_path),
    mime: str(row.mime),
    state: str(row.state) as AvatarArtifactRecord["state"],
    verifiedAt: str(row.verified_at),
    appliedAt: nstr(row.applied_at),
    createdAt: str(row.created_at),
  };
}

// ── Patch types (camelCase -> column whitelist) ──────────────────────────────────────────────

export interface AvatarEndpointPatch {
  readonly avatarState?: AvatarEndpointRecord["avatarState"];
  readonly enabled?: boolean;
  readonly protocolVersion?: number;
  readonly capabilities?: Record<string, unknown>;
  readonly lastError?: string;
  readonly remoteSessionId?: string | null;
  readonly fencingToken?: number;
  readonly leaseOwner?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly bridgeCursor?: number;
  readonly nextTaskOrdinal?: number;
  readonly answerKeyId?: string | null;
  readonly answerPublicKeyPem?: string | null;
  readonly answerKeyFingerprint?: string | null;
  readonly answerKeyProvisionedAt?: string | null;
  readonly answerKeyProvisionEventId?: string | null;
  readonly updatedAt: string;
}

const ENDPOINT_PATCH_COLUMNS: Readonly<Record<string, string>> = {
  avatarState: "avatar_state",
  enabled: "enabled",
  protocolVersion: "protocol_version",
  capabilities: "capabilities_json",
  lastError: "last_error",
  remoteSessionId: "remote_session_id",
  fencingToken: "fencing_token",
  leaseOwner: "lease_owner",
  leaseExpiresAt: "lease_expires_at",
  bridgeCursor: "bridge_cursor",
  nextTaskOrdinal: "next_task_ordinal",
  answerKeyId: "answer_key_id",
  answerPublicKeyPem: "answer_public_key_pem",
  answerKeyFingerprint: "answer_key_fingerprint",
  answerKeyProvisionedAt: "answer_key_provisioned_at",
  answerKeyProvisionEventId: "answer_key_provision_event_id",
  updatedAt: "updated_at",
};

export interface AvatarJobPatch {
  readonly status?: AvatarJobRecord["status"];
  readonly attempts?: number;
  readonly remoteSessionId?: string | null;
  readonly workspaceSnapshotSha256?: string | null;
  readonly resultRef?: string | null;
  readonly resultPreview?: string;
  readonly resultJson?: Record<string, unknown>;
  readonly errorCode?: string;
  readonly errorDetail?: string;
  readonly cancelRequested?: boolean;
  readonly cancelRequestedAt?: string | null;
  readonly cancelledBy?: string | null;
  readonly leaseOwner?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly fencingToken?: number | null;
  readonly remoteExecutionId?: string | null;
  readonly outboxSeq?: number | null;
  readonly outboxAckAt?: string | null;
  readonly partialResultRef?: string | null;
  readonly resumeContext?: Record<string, unknown> | null;
  readonly bridgeManifestHash?: string | null;
  readonly deferredRequestIds?: readonly string[] | null;
  readonly expectedCount?: number | null;
  readonly finalizingDeadlineAt?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly lastEventId?: string | null;
  readonly updatedAt: string;
}

const JOB_PATCH_COLUMNS: Readonly<Record<string, string>> = {
  status: "status",
  attempts: "attempts",
  remoteSessionId: "remote_session_id",
  workspaceSnapshotSha256: "workspace_snapshot_sha256",
  resultRef: "result_ref",
  resultPreview: "result_preview",
  resultJson: "result_json",
  errorCode: "error_code",
  errorDetail: "error_detail",
  cancelRequested: "cancel_requested",
  cancelRequestedAt: "cancel_requested_at",
  cancelledBy: "cancelled_by",
  leaseOwner: "lease_owner",
  leaseExpiresAt: "lease_expires_at",
  fencingToken: "fencing_token",
  remoteExecutionId: "remote_execution_id",
  outboxSeq: "outbox_seq",
  outboxAckAt: "outbox_ack_at",
  partialResultRef: "partial_result_ref",
  resumeContext: "resume_context_json",
  bridgeManifestHash: "bridge_manifest_hash",
  deferredRequestIds: "deferred_request_ids_json",
  expectedCount: "expected_count",
  finalizingDeadlineAt: "finalizing_deadline_at",
  startedAt: "started_at",
  finishedAt: "finished_at",
  lastEventId: "last_event_id",
  updatedAt: "updated_at",
};

function patchValue(key: string, value: unknown): unknown {
  if (key === "capabilities") return jsonOrObject(value);
  if (key === "resultJson") return jsonOrObject(value);
  if (key === "resumeContext") return value === null || value === undefined ? null : jsonOrObject(value);
  if (key === "deferredRequestIds") return value === null || value === undefined ? null : jsonOrEmptyArray(value);
  if (key === "enabled" || key === "cancelRequested") return value ? 1 : 0;
  return value === undefined ? null : value;
}

export interface AvatarOutboxPatch {
  readonly state?: AvatarOutboxState;
  readonly attempt?: number;
  readonly leaseOwner?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly lastError?: string;
  readonly lastSentAt?: string | null;
  readonly claimedAt?: string | null;
  readonly finalizedAt?: string | null;
  readonly updatedAt: string;
}

const OUTBOX_PATCH_COLUMNS: Readonly<Record<string, string>> = {
  state: "state",
  attempt: "attempt",
  leaseOwner: "lease_owner",
  leaseExpiresAt: "lease_expires_at",
  lastError: "last_error",
  lastSentAt: "last_sent_at",
  claimedAt: "claimed_at",
  finalizedAt: "finalized_at",
  updatedAt: "updated_at",
};

export interface AvatarInboxRow {
  readonly deliveryId: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly eventTs: string;
  readonly eventPayload: Record<string, unknown>;
  readonly state: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly targetId: string;
}

export interface AvatarOutboxFilter {
  readonly topic?: AvatarOutboxTopic;
  readonly states?: readonly string[];
  readonly targetKind?: AvatarOutboxTargetKind;
  readonly targetId?: string;
  readonly refId?: string;
  readonly limit?: number;
}

const OUTBOX_SELECT = `SELECT * FROM sf_avatar_outbox`;

export interface AvatarBridgeRequestPatch {
  readonly status?: AvatarBridgeRequestRecord["status"];
  readonly answerJson?: Record<string, unknown> | null;
  readonly answerHash?: string | null;
  readonly answerVersion?: number;
  readonly resolutionKind?: AvatarBridgeRequestRecord["resolutionKind"];
  readonly resolvedBy?: string | null;
  readonly resumeJobId?: string | null;
  readonly resumeState?: AvatarBridgeRequestRecord["resumeState"];
  readonly confirmationRef?: string | null;
  readonly grantId?: string | null;
  readonly grantVersion?: number | null;
  readonly targetVersion?: string | null;
  readonly targetHash?: string | null;
  readonly answeredAt?: string | null;
  readonly expiresAt?: string;
  readonly consumedAt?: string | null;
  readonly attempts?: number;
  readonly answerSignature?: Record<string, unknown> | null;
  readonly ackJson?: Record<string, unknown> | null;
  readonly ackSha256?: string | null;
  readonly ackWrittenAt?: string | null;
  readonly ackAttempts?: number;
  readonly orphanReason?: string;
}

const BRIDGE_REQUEST_PATCH_COLUMNS: Readonly<Record<string, string>> = {
  status: "status",
  answerJson: "answer_json",
  answerHash: "answer_hash",
  answerVersion: "answer_version",
  resolutionKind: "resolution_kind",
  resolvedBy: "resolved_by",
  resumeJobId: "resume_job_id",
  resumeState: "resume_state",
  confirmationRef: "confirmation_ref",
  grantId: "grant_id",
  grantVersion: "grant_version",
  targetVersion: "target_version",
  targetHash: "target_hash",
  answeredAt: "answered_at",
  expiresAt: "expires_at",
  consumedAt: "consumed_at",
  attempts: "attempts",
  answerSignature: "answer_signature_json",
  ackJson: "ack_json",
  ackSha256: "ack_sha256",
  ackWrittenAt: "ack_written_at",
  ackAttempts: "ack_attempts",
  orphanReason: "orphan_reason",
};

function bridgePatchValue(key: string, value: unknown): unknown {
  if (key === "answerJson" || key === "answerSignature" || key === "ackJson") {
    return value === null || value === undefined ? null : JSON.stringify(value);
  }
  return value === undefined ? null : value;
}

export interface AvatarFinalEvidenceRow {
  readonly evidenceId: string;
  readonly jobId: string;
  readonly claimHash: string;
  readonly status: string;
  readonly fencingToken: number | null;
  readonly manifestHash: string | null;
  readonly deferredIdsJson: string;
  readonly remoteSessionId: string | null;
  readonly evidenceJson: string;
  readonly conflict: boolean;
  readonly observedAt: string;
}

export interface AvatarBridgeGrantRow {
  readonly grantId: string;
  readonly endpointId: string;
  readonly membershipId: string;
  readonly projectId: string;
  readonly grantVersion: number;
  readonly allowedKindsJson: string;
  readonly sourceRefHash: string;
  readonly expiresAt: string;
  readonly status: "active" | "revoked" | "expired";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface AvatarAnswerKeyRow {
  readonly keyId: string;
  readonly algorithm: "ed25519";
  readonly publicKeyPem: string;
  readonly fingerprint: string;
  readonly privateKeyFile: string;
  readonly status: "active" | "grace" | "revoked";
  readonly createdAt: string;
  readonly activatedAt: string;
  readonly graceUntil: string | null;
  readonly revokedAt: string | null;
  readonly provisionedAt: string | null;
  readonly provisionEventId: string | null;
}

export interface AvatarBridgeLaneStateRow {
  readonly endpointId: string;
  readonly lastPollAt: string | null;
  readonly nextEligibleAt: string | null;
  readonly consecutiveFailures: number;
  readonly totalPolls: number;
  readonly totalIngested: number;
  readonly totalAcks: number;
  readonly lastError: string;
  readonly updatedAt: string;
}

function mapBridgeGrant(row: Record<string, unknown>): AvatarBridgeGrantRow {
  return {
    grantId: str(row.grant_id),
    endpointId: str(row.endpoint_id),
    membershipId: str(row.membership_id),
    projectId: str(row.project_id),
    grantVersion: num(row.grant_version),
    allowedKindsJson: str(row.allowed_kinds_json),
    sourceRefHash: str(row.source_ref_hash),
    expiresAt: str(row.expires_at),
    status: str(row.status) as AvatarBridgeGrantRow["status"],
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function mapAnswerKey(row: Record<string, unknown>): AvatarAnswerKeyRow {
  return {
    keyId: str(row.key_id),
    algorithm: "ed25519",
    publicKeyPem: str(row.public_key_pem),
    fingerprint: str(row.fingerprint),
    privateKeyFile: str(row.private_key_file),
    status: str(row.status) as AvatarAnswerKeyRow["status"],
    createdAt: str(row.created_at),
    activatedAt: str(row.activated_at),
    graceUntil: nstr(row.grace_until),
    revokedAt: nstr(row.revoked_at),
    provisionedAt: nstr(row.provisioned_at),
    provisionEventId: nstr(row.provision_event_id),
  };
}

function mapLaneState(row: Record<string, unknown>): AvatarBridgeLaneStateRow {
  return {
    endpointId: str(row.endpoint_id),
    lastPollAt: nstr(row.last_poll_at),
    nextEligibleAt: nstr(row.next_eligible_at),
    consecutiveFailures: num(row.consecutive_failures),
    totalPolls: num(row.total_polls),
    totalIngested: num(row.total_ingested),
    totalAcks: num(row.total_acks),
    lastError: str(row.last_error),
    updatedAt: str(row.updated_at),
  };
}

export class AvatarStore {
  private readonly db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.db = db;
  }

  runInTx<T>(fn: () => T): T {
    return inImmediateTx(this.db, fn);
  }

  // ── Endpoints ─────────────────────────────────────────────────────────────────────────────

  insertEndpoint(row: AvatarEndpointRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_endpoints (
         endpoint_id, membership_id, project_id, bot_id, local_session_uid, node_id, node_name_snapshot,
         remote_dsh_home, remote_profile, workspace_dir, remote_session_id, avatar_state, enabled,
         protocol_version, capabilities_json, last_error, supersedes_endpoint_id, fencing_token,
         lease_owner, lease_expires_at, bridge_cursor, next_task_ordinal, answer_key_id,
         answer_public_key_pem, answer_key_fingerprint, answer_key_provisioned_at,
         answer_key_provision_event_id, row_version, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.endpointId, row.membershipId, row.projectId, row.botId, row.localSessionUid, row.nodeId,
      row.nodeNameSnapshot, row.remoteDshHome, row.remoteProfile, row.workspaceDir, row.remoteSessionId,
      row.avatarState, row.enabled ? 1 : 0, row.protocolVersion, JSON.stringify(row.capabilities ?? {}),
      row.lastError, row.supersedesEndpointId, row.fencingToken, row.leaseOwner, row.leaseExpiresAt,
      row.bridgeCursor, row.nextTaskOrdinal, row.answerKeyId, row.answerPublicKeyPem,
      row.answerKeyFingerprint, row.answerKeyProvisionedAt, row.answerKeyProvisionEventId,
      row.rowVersion, row.createdAt, row.updatedAt,
    );
  }

  getEndpoint(endpointId: string): AvatarEndpointRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(endpointId);
    return row ? mapEndpoint(row) : null;
  }

  getActiveEndpointForMembership(membershipId: string): AvatarEndpointRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_endpoints WHERE membership_id = ? AND avatar_state <> 'retired' ORDER BY created_at DESC LIMIT 1")
      .get(membershipId);
    return row ? mapEndpoint(row) : null;
  }

  listEndpointsForMembership(membershipId: string): AvatarEndpointRecord[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_endpoints WHERE membership_id = ? ORDER BY created_at ASC")
      .all(membershipId)
      .map(mapEndpoint);
  }

  listEndpoints(): AvatarEndpointRecord[] {
    return this.db.prepare("SELECT * FROM sf_avatar_endpoints ORDER BY created_at ASC").all().map(mapEndpoint);
  }

  updateEndpointCas(
    endpointId: string,
    expectedRowVersion: number,
    patch: AvatarEndpointPatch,
  ): AvatarEndpointRecord | null {
    const sets: string[] = ["row_version = row_version + 1"];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = ENDPOINT_PATCH_COLUMNS[key];
      if (!col) throw new Error(`updateEndpointCas: unknown field ${key}`);
      if (value === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(patchValue(key, value));
    }
    params.push(endpointId, expectedRowVersion);
    const res = this.db
      .prepare(`UPDATE sf_avatar_endpoints SET ${sets.join(", ")} WHERE endpoint_id = ? AND row_version = ?`)
      .run(...params);
    if (Number(res.changes) !== 1) return null;
    return this.getEndpoint(endpointId);
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────────────────────

  insertJob(row: AvatarJobRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_jobs (
         job_id, endpoint_id, membership_id, project_id, bot_id, local_session_uid, trigger_kind,
         source_message_id, thread_id, parent_job_id, delegation_id, task_ordinal, objective,
         context_bundle_json, context_bundle_sha256, input_manifest_json, input_manifest_sha256,
         idempotency_key, idempotency_hash, status, attempts, remote_session_id,
         workspace_snapshot_sha256, result_ref, result_preview, result_json, error_code, error_detail,
         cancel_requested, cancel_requested_at, cancelled_by, lease_owner, lease_expires_at,
         fencing_token, remote_execution_id, outbox_seq, outbox_ack_at, partial_result_ref,
         resume_context_json, bridge_manifest_hash, deferred_request_ids_json, expected_count,
         finalizing_deadline_at, started_at, finished_at, last_event_id, row_version, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       )`,
    ).run(
      row.jobId, row.endpointId, row.membershipId, row.projectId, row.botId, row.localSessionUid,
      row.triggerKind, row.sourceMessageId, row.threadId, row.parentJobId, row.delegationId,
      row.taskOrdinal, row.objective, JSON.stringify(row.contextBundle ?? {}), row.contextBundleSha256,
      JSON.stringify(row.inputManifest ?? {}), row.inputManifestSha256, row.idempotencyKey,
      row.idempotencyHash, row.status, row.attempts, row.remoteSessionId, row.workspaceSnapshotSha256,
      row.resultRef, row.resultPreview, JSON.stringify(row.resultJson ?? {}), row.errorCode,
      row.errorDetail, row.cancelRequested ? 1 : 0, row.cancelRequestedAt, row.cancelledBy,
      row.leaseOwner, row.leaseExpiresAt, row.fencingToken, row.remoteExecutionId, row.outboxSeq,
      row.outboxAckAt, row.partialResultRef, row.resumeContext === null ? null : JSON.stringify(row.resumeContext),
      row.bridgeManifestHash, row.deferredRequestIds === null ? null : JSON.stringify(row.deferredRequestIds),
      row.expectedCount, row.finalizingDeadlineAt, row.startedAt, row.finishedAt, row.lastEventId,
      row.rowVersion, row.createdAt, row.updatedAt,
    );
  }

  getJob(jobId: string): AvatarJobRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_jobs WHERE job_id = ?").get(jobId);
    return row ? mapJob(row) : null;
  }

  getJobByIdempotencyKey(key: string): AvatarJobRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_jobs WHERE idempotency_key = ?").get(key);
    return row ? mapJob(row) : null;
  }

  listJobsByMembership(membershipId: string, limit = 20): AvatarJobRecord[] {
    const cap = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.db
      .prepare("SELECT * FROM sf_avatar_jobs WHERE membership_id = ? ORDER BY created_at DESC, job_id DESC LIMIT ?")
      .all(membershipId, cap)
      .map(mapJob);
  }

  listJobsByEndpoint(endpointId: string): AvatarJobRecord[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_jobs WHERE endpoint_id = ? ORDER BY created_at ASC, task_ordinal ASC")
      .all(endpointId)
      .map(mapJob);
  }

  listJobsByStatuses(statuses: readonly string[]): AvatarJobRecord[] {
    if (statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    return this.db
      .prepare(`SELECT * FROM sf_avatar_jobs WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses)
      .map(mapJob);
  }

  /** Non-terminal jobs (any of queued/dispatched/running/finalizing) for an endpoint/membership. */
  countNonTerminalJobs(filter: { endpointId?: string; membershipId?: string }): number {
    const clauses: string[] = ["status IN ('queued','dispatched','running','finalizing')"];
    const params: unknown[] = [];
    if (filter.endpointId !== undefined) { clauses.push("endpoint_id = ?"); params.push(filter.endpointId); }
    if (filter.membershipId !== undefined) { clauses.push("membership_id = ?"); params.push(filter.membershipId); }
    const row = this.db
      .prepare(`SELECT count(*) AS n FROM sf_avatar_jobs WHERE ${clauses.join(" AND ")}`)
      .get(...params);
    return num(row?.n);
  }

  countQueuedJobs(endpointId: string): number {
    const row = this.db
      .prepare("SELECT count(*) AS n FROM sf_avatar_jobs WHERE endpoint_id = ? AND status IN ('queued','dispatched','running')")
      .get(endpointId);
    return num(row?.n);
  }

  listQueuedJobsByEndpoint(endpointId: string): AvatarJobRecord[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_jobs WHERE endpoint_id = ? AND status = 'queued' ORDER BY task_ordinal ASC")
      .all(endpointId)
      .map(mapJob);
  }

  updateJobCas(jobId: string, expectedRowVersion: number, patch: AvatarJobPatch): AvatarJobRecord | null {
    const sets: string[] = ["row_version = row_version + 1"];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = JOB_PATCH_COLUMNS[key];
      if (!col) throw new Error(`updateJobCas: unknown field ${key}`);
      if (value === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(patchValue(key, value));
    }
    params.push(jobId, expectedRowVersion);
    const res = this.db
      .prepare(`UPDATE sf_avatar_jobs SET ${sets.join(", ")} WHERE job_id = ? AND row_version = ?`)
      .run(...params);
    if (Number(res.changes) !== 1) return null;
    return this.getJob(jobId);
  }

  // ── Bridge requests / resumes (Phase1A schema + store ready; bridge runtime is Phase1B) ─────

  insertBridgeRequest(row: AvatarBridgeRequestRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_bridge_requests (
         bridge_request_id, request_nonce, request_remote_seq, job_id, endpoint_id, remote_session_id,
         membership_id, request_kind, request_json, request_hash, manifest_hash, status, answer_json,
         answer_hash, answer_version, resolution_kind, resolved_by, deferred_job_id, resume_job_id,
         resume_state, retry_seq, parent_bridge_request_id, retry_of_request_id, confirmation_ref,
         grant_id, grant_version, target_version, target_hash, created_at, answered_at, expires_at,
         consumed_at, attempts, answer_signature_json, ack_json, ack_sha256, ack_written_at,
         ack_attempts, orphan_reason, row_version
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.bridgeRequestId, row.requestNonce, row.requestRemoteSeq, row.jobId, row.endpointId,
      row.remoteSessionId, row.membershipId, row.requestKind, JSON.stringify(row.requestJson ?? {}),
      row.requestHash, row.manifestHash, row.status,
      row.answerJson === null ? null : JSON.stringify(row.answerJson), row.answerHash, row.answerVersion,
      row.resolutionKind, row.resolvedBy, row.deferredJobId, row.resumeJobId, row.resumeState,
      row.retrySeq, row.parentBridgeRequestId, row.retryOfRequestId, row.confirmationRef, row.grantId,
      row.grantVersion, row.targetVersion, row.targetHash, row.createdAt, row.answeredAt, row.expiresAt,
      row.consumedAt, row.attempts,
      row.answerSignature === null ? null : JSON.stringify(row.answerSignature),
      row.ackJson === null ? null : JSON.stringify(row.ackJson),
      row.ackSha256, row.ackWrittenAt, row.ackAttempts, row.orphanReason, row.rowVersion,
    );
  }

  getBridgeRequest(bridgeRequestId: string): AvatarBridgeRequestRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE bridge_request_id = ?")
      .get(bridgeRequestId);
    return row ? mapBridgeRequest(row) : null;
  }

  getBridgeRequestByNonce(endpointId: string, nonce: string): AvatarBridgeRequestRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE endpoint_id = ? AND request_nonce = ?")
      .get(endpointId, nonce);
    return row ? mapBridgeRequest(row) : null;
  }

  getBridgeRequestBySeq(jobId: string, seq: number): AvatarBridgeRequestRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE job_id = ? AND request_remote_seq = ?")
      .get(jobId, seq);
    return row ? mapBridgeRequest(row) : null;
  }

  listBridgeRequestsByJob(jobId: string): AvatarBridgeRequestRecord[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE job_id = ? ORDER BY request_remote_seq ASC")
      .all(jobId)
      .map(mapBridgeRequest);
  }

  listBridgeRequestsByEndpoint(endpointId: string, limit = 500): AvatarBridgeRequestRecord[] {
    const cap = Math.max(1, Math.min(2000, Math.trunc(limit)));
    return this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE endpoint_id = ? ORDER BY created_at ASC, bridge_request_id ASC LIMIT ?")
      .all(endpointId, cap)
      .map(mapBridgeRequest);
  }

  listBridgeRequestsByMembership(membershipId: string, limit = 200): AvatarBridgeRequestRecord[] {
    const cap = Math.max(1, Math.min(1000, Math.trunc(limit)));
    return this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE membership_id = ? ORDER BY created_at DESC, bridge_request_id DESC LIMIT ?")
      .all(membershipId, cap)
      .map(mapBridgeRequest);
  }

  listBridgeRequests(filter: {
    readonly statuses?: readonly string[];
    readonly jobId?: string;
    readonly endpointId?: string;
    readonly limit?: number;
  } = {}): AvatarBridgeRequestRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.statuses && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    if (filter.jobId !== undefined) { clauses.push("job_id = ?"); params.push(filter.jobId); }
    if (filter.endpointId !== undefined) { clauses.push("endpoint_id = ?"); params.push(filter.endpointId); }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(2000, Math.trunc(filter.limit ?? 500)));
    return this.db
      .prepare(`SELECT * FROM sf_avatar_bridge_requests${where} ORDER BY created_at ASC, bridge_request_id ASC LIMIT ?`)
      .all(...params, cap)
      .map(mapBridgeRequest);
  }

  getBridgeRequestByConfirmationRef(confirmationRef: string): AvatarBridgeRequestRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_requests WHERE confirmation_ref = ? LIMIT 1")
      .get(confirmationRef);
    return row ? mapBridgeRequest(row) : null;
  }

  getMaxBridgeSeq(jobId: string): number {
    const row = this.db
      .prepare("SELECT max(request_remote_seq) AS n FROM sf_avatar_bridge_requests WHERE job_id = ?")
      .get(jobId);
    return num(row?.n, 0);
  }

  updateBridgeRequestCas(
    bridgeRequestId: string,
    expectedRowVersion: number,
    patch: AvatarBridgeRequestPatch,
  ): AvatarBridgeRequestRecord | null {
    const sets: string[] = ["row_version = row_version + 1"];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = BRIDGE_REQUEST_PATCH_COLUMNS[key];
      if (!col) throw new Error(`updateBridgeRequestCas: unknown field ${key}`);
      if (value === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(bridgePatchValue(key, value));
    }
    if (sets.length === 1) return this.getBridgeRequest(bridgeRequestId);
    params.push(bridgeRequestId, expectedRowVersion);
    const res = this.db
      .prepare(`UPDATE sf_avatar_bridge_requests SET ${sets.join(", ")} WHERE bridge_request_id = ? AND row_version = ?`)
      .run(...params);
    if (Number(res.changes) !== 1) return null;
    return this.getBridgeRequest(bridgeRequestId);
  }

  insertBridgeResume(row: AvatarBridgeResumeRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_bridge_resumes (
         bridge_request_id, answer_version, child_job_id, resume_idempotency_key, created_at
       ) VALUES (?, ?, ?, ?, ?)`,
    ).run(row.bridgeRequestId, row.answerVersion, row.childJobId, row.resumeIdempotencyKey, row.createdAt);
  }

  getBridgeResume(bridgeRequestId: string, answerVersion: number): AvatarBridgeResumeRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_resumes WHERE bridge_request_id = ? AND answer_version = ?")
      .get(bridgeRequestId, answerVersion);
    return row ? mapBridgeResume(row) : null;
  }

  getBridgeResumeByChildJob(childJobId: string): AvatarBridgeResumeRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_resumes WHERE child_job_id = ?")
      .get(childJobId);
    return row ? mapBridgeResume(row) : null;
  }

  // ── Phase1B manifest / final evidence / grants / keys / lane telemetry ──────────────────────

  insertBridgeManifestItems(jobId: string, items: readonly { readonly requestId: string; readonly requestHash: string; readonly expiresAt: string }[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO sf_avatar_bridge_manifest_items (job_id, request_id, request_hash, expires_at)
       VALUES (?, ?, ?, ?)`,
    );
    for (const item of items) stmt.run(jobId, item.requestId, item.requestHash, item.expiresAt);
  }

  listBridgeManifestItems(jobId: string): { readonly requestId: string; readonly requestHash: string; readonly expiresAt: string }[] {
    return this.db
      .prepare("SELECT request_id, request_hash, expires_at FROM sf_avatar_bridge_manifest_items WHERE job_id = ? ORDER BY request_id ASC")
      .all(jobId)
      .map((row) => ({ requestId: str(row.request_id), requestHash: str(row.request_hash), expiresAt: str(row.expires_at) }));
  }

  insertFinalEvidence(row: AvatarFinalEvidenceRow): boolean {
    const res = this.db.prepare(
      `INSERT OR IGNORE INTO sf_avatar_bridge_final_evidence (
         evidence_id, job_id, claim_hash, status, fencing_token, manifest_hash, deferred_ids_json,
         remote_session_id, evidence_json, conflict, observed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.evidenceId, row.jobId, row.claimHash, row.status, row.fencingToken, row.manifestHash,
      row.deferredIdsJson, row.remoteSessionId, row.evidenceJson, row.conflict ? 1 : 0, row.observedAt,
    );
    return Number(res.changes) === 1;
  }

  listFinalEvidenceByJob(jobId: string): AvatarFinalEvidenceRow[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_bridge_final_evidence WHERE job_id = ? ORDER BY observed_at ASC, evidence_id ASC")
      .all(jobId)
      .map((row) => ({
        evidenceId: str(row.evidence_id),
        jobId: str(row.job_id),
        claimHash: str(row.claim_hash),
        status: str(row.status),
        fencingToken: nnum(row.fencing_token),
        manifestHash: nstr(row.manifest_hash),
        deferredIdsJson: str(row.deferred_ids_json),
        remoteSessionId: nstr(row.remote_session_id),
        evidenceJson: str(row.evidence_json),
        conflict: bool(row.conflict),
        observedAt: str(row.observed_at),
      }));
  }

  insertBridgeGrant(row: AvatarBridgeGrantRow): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_bridge_grants (
         grant_id, endpoint_id, membership_id, project_id, grant_version, allowed_kinds_json,
         source_ref_hash, expires_at, status, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.grantId, row.endpointId, row.membershipId, row.projectId, row.grantVersion,
      row.allowedKindsJson, row.sourceRefHash, row.expiresAt, row.status, row.createdAt, row.updatedAt,
    );
  }

  getBridgeGrant(grantId: string): AvatarBridgeGrantRow | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_bridge_grants WHERE grant_id = ?").get(grantId);
    return row ? mapBridgeGrant(row) : null;
  }

  getLatestBridgeGrant(endpointId: string): AvatarBridgeGrantRow | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_bridge_grants WHERE endpoint_id = ? ORDER BY grant_version DESC LIMIT 1")
      .get(endpointId);
    return row ? mapBridgeGrant(row) : null;
  }

  listBridgeGrantsByEndpoint(endpointId: string): AvatarBridgeGrantRow[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_bridge_grants WHERE endpoint_id = ? ORDER BY grant_version ASC")
      .all(endpointId)
      .map(mapBridgeGrant);
  }

  insertAnswerKey(row: AvatarAnswerKeyRow): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_answer_keys (
         key_id, algorithm, public_key_pem, fingerprint, private_key_file, status,
         created_at, activated_at, grace_until, revoked_at, provisioned_at, provision_event_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.keyId, row.algorithm, row.publicKeyPem, row.fingerprint, row.privateKeyFile, row.status,
      row.createdAt, row.activatedAt, row.graceUntil, row.revokedAt, row.provisionedAt, row.provisionEventId,
    );
  }

  getAnswerKey(keyId: string): AvatarAnswerKeyRow | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_answer_keys WHERE key_id = ?").get(keyId);
    return row ? mapAnswerKey(row) : null;
  }

  listAnswerKeys(): AvatarAnswerKeyRow[] {
    return this.db.prepare("SELECT * FROM sf_avatar_answer_keys ORDER BY created_at ASC").all().map(mapAnswerKey);
  }

  getActiveAnswerKey(): AvatarAnswerKeyRow | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_answer_keys WHERE status = 'active' ORDER BY activated_at DESC, key_id DESC LIMIT 1")
      .get();
    return row ? mapAnswerKey(row) : null;
  }

  /** Update only lifecycle metadata (never public key/fingerprint/private ref). */
  updateAnswerKeyLifecycle(
    keyId: string,
    patch: {
      readonly status?: "active" | "grace" | "revoked";
      readonly graceUntil?: string | null;
      readonly revokedAt?: string | null;
      readonly provisionedAt?: string | null;
      readonly provisionEventId?: string | null;
    },
  ): AvatarAnswerKeyRow | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) { sets.push("status = ?"); params.push(patch.status); }
    if (patch.graceUntil !== undefined) { sets.push("grace_until = ?"); params.push(patch.graceUntil); }
    if (patch.revokedAt !== undefined) { sets.push("revoked_at = ?"); params.push(patch.revokedAt); }
    if (patch.provisionedAt !== undefined) { sets.push("provisioned_at = ?"); params.push(patch.provisionedAt); }
    if (patch.provisionEventId !== undefined) { sets.push("provision_event_id = ?"); params.push(patch.provisionEventId); }
    if (sets.length === 0) return this.getAnswerKey(keyId);
    params.push(keyId);
    const res = this.db.prepare(`UPDATE sf_avatar_answer_keys SET ${sets.join(", ")} WHERE key_id = ?`).run(...params);
    return Number(res.changes) === 1 ? this.getAnswerKey(keyId) : null;
  }

  getBridgeLaneState(endpointId: string): AvatarBridgeLaneStateRow | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_bridge_lane_state WHERE endpoint_id = ?").get(endpointId);
    return row ? mapLaneState(row) : null;
  }

  listBridgeLaneStates(): AvatarBridgeLaneStateRow[] {
    return this.db.prepare("SELECT * FROM sf_avatar_bridge_lane_state ORDER BY endpoint_id ASC").all().map(mapLaneState);
  }

  upsertBridgeLaneState(row: AvatarBridgeLaneStateRow): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_bridge_lane_state (
         endpoint_id, last_poll_at, next_eligible_at, consecutive_failures, total_polls,
         total_ingested, total_acks, last_error, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint_id) DO UPDATE SET
         last_poll_at = excluded.last_poll_at,
         next_eligible_at = excluded.next_eligible_at,
         consecutive_failures = excluded.consecutive_failures,
         total_polls = excluded.total_polls,
         total_ingested = excluded.total_ingested,
         total_acks = excluded.total_acks,
         last_error = excluded.last_error,
         updated_at = excluded.updated_at`,
    ).run(
      row.endpointId, row.lastPollAt, row.nextEligibleAt, row.consecutiveFailures, row.totalPolls,
      row.totalIngested, row.totalAcks, row.lastError, row.updatedAt,
    );
  }

  // ── Outbox ────────────────────────────────────────────────────────────────────────────────

  insertOutbox(row: AvatarOutboxRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_outbox (
         delivery_id, topic, ref_id, target_kind, target_id, state, attempt, lease_owner, lease_expires_at,
         last_error, last_sent_at, claimed_at, finalized_at, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.deliveryId, row.topic, row.refId, row.targetKind, row.targetId, row.state, row.attempt,
      row.leaseOwner, row.leaseExpiresAt, row.lastError, row.lastSentAt, row.claimedAt, row.finalizedAt,
      row.createdAt, row.updatedAt,
    );
  }

  getOutbox(deliveryId: string): AvatarOutboxRecord | null {
    const row = this.db.prepare("SELECT * FROM sf_avatar_outbox WHERE delivery_id = ?").get(deliveryId);
    return row ? mapOutbox(row) : null;
  }

  getOutboxByKey(
    topic: AvatarOutboxTopic,
    refId: string,
    targetKind: AvatarOutboxTargetKind,
    targetId: string,
  ): AvatarOutboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_outbox WHERE topic = ? AND ref_id = ? AND target_kind = ? AND target_id = ?")
      .get(topic, refId, targetKind, targetId);
    return row ? mapOutbox(row) : null;
  }

  getJobDispatchOutbox(jobId: string): AvatarOutboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_outbox WHERE topic = 'job_dispatch' AND ref_id = ? ORDER BY created_at ASC LIMIT 1")
      .get(jobId);
    return row ? mapOutbox(row) : null;
  }

  listOutbox(filter: AvatarOutboxFilter = {}): AvatarOutboxRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.topic !== undefined) { clauses.push("topic = ?"); params.push(filter.topic); }
    if (filter.states !== undefined && filter.states.length > 0) {
      clauses.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      params.push(...filter.states);
    }
    if (filter.targetKind !== undefined) { clauses.push("target_kind = ?"); params.push(filter.targetKind); }
    if (filter.targetId !== undefined) { clauses.push("target_id = ?"); params.push(filter.targetId); }
    if (filter.refId !== undefined) { clauses.push("ref_id = ?"); params.push(filter.refId); }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.max(1, Math.min(500, Math.trunc(filter.limit ?? 100)));
    return this.db
      .prepare(`${OUTBOX_SELECT}${where} ORDER BY created_at ASC, delivery_id ASC LIMIT ?`)
      .all(...params, limit)
      .map(mapOutbox);
  }

  /**
   * CAS on the current outbox state: returns the updated record or null when the row moved on.
   * The caller validates the topic-specific transition table first.
   */
  updateOutboxCas(
    deliveryId: string,
    expectedState: string,
    patch: AvatarOutboxPatch,
  ): AvatarOutboxRecord | null {
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const col = OUTBOX_PATCH_COLUMNS[key];
      if (!col) throw new Error(`updateOutboxCas: unknown field ${key}`);
      if (value === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(value);
    }
    if (sets.length === 0) return null;
    params.push(deliveryId, expectedState);
    const res = this.db
      .prepare(`UPDATE sf_avatar_outbox SET ${sets.join(", ")} WHERE delivery_id = ? AND state = ?`)
      .run(...params);
    if (Number(res.changes) !== 1) return null;
    return this.getOutbox(deliveryId);
  }

  // ── Artifacts ────────────────────────────────────────────────────────────────────────────

  insertArtifact(row: AvatarArtifactRecord): void {
    this.db.prepare(
      `INSERT INTO sf_avatar_artifacts (
         artifact_id, job_id, endpoint_id, rel_path, sha256, bytes, source, local_staging_path, mime,
         state, verified_at, applied_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.artifactId, row.jobId, row.endpointId, row.relPath, row.sha256, row.bytes, row.source,
      row.localStagingPath, row.mime, row.state, row.verifiedAt, row.appliedAt, row.createdAt,
    );
  }

  getArtifact(jobId: string, relPath: string): AvatarArtifactRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sf_avatar_artifacts WHERE job_id = ? AND rel_path = ?")
      .get(jobId, relPath);
    return row ? mapArtifact(row) : null;
  }

  listArtifactsByJob(jobId: string): AvatarArtifactRecord[] {
    return this.db
      .prepare("SELECT * FROM sf_avatar_artifacts WHERE job_id = ? ORDER BY created_at ASC, artifact_id ASC")
      .all(jobId)
      .map(mapArtifact);
  }

  // ── Inbox (event_delivery outbox joined to the single semantic event ledger) ──────────────

  listInboxForSession(
    sessionUid: string,
    states: readonly string[],
    limit = 50,
  ): AvatarInboxRow[] {
    if (states.length === 0) return [];
    const placeholders = states.map(() => "?").join(", ");
    const cap = Math.max(1, Math.min(200, Math.trunc(limit)));
    const rows = this.db.prepare(
      `SELECT o.delivery_id AS delivery_id, o.ref_id AS event_id, o.state AS state,
              o.created_at AS created_at, o.updated_at AS updated_at, o.target_id AS target_id,
              e.type AS event_type, e.ts AS event_ts, e.payload AS event_payload
         FROM sf_avatar_outbox o
         JOIN sf_events e ON e.event_id = o.ref_id
        WHERE o.topic = 'event_delivery' AND o.target_kind = 'local_session' AND o.target_id = ?
          AND o.state IN (${placeholders})
        ORDER BY o.created_at ASC, o.delivery_id ASC
        LIMIT ?`,
    ).all(sessionUid, ...states, cap);
    return rows.map((row) => ({
      deliveryId: str(row.delivery_id),
      eventId: str(row.event_id),
      eventType: str(row.event_type),
      eventTs: str(row.event_ts),
      eventPayload: jsonObject(row.event_payload),
      state: str(row.state),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
      targetId: str(row.target_id),
    }));
  }

  getInboxByEventId(eventId: string): AvatarInboxRow | null {
    const row = this.db.prepare(
      `SELECT o.delivery_id AS delivery_id, o.ref_id AS event_id, o.state AS state,
              o.created_at AS created_at, o.updated_at AS updated_at, o.target_id AS target_id,
              e.type AS event_type, e.ts AS event_ts, e.payload AS event_payload
         FROM sf_avatar_outbox o
         JOIN sf_events e ON e.event_id = o.ref_id
        WHERE o.topic = 'event_delivery' AND o.ref_id = ? LIMIT 1`,
    ).get(eventId);
    if (!row) return null;
    return {
      deliveryId: str(row.delivery_id),
      eventId: str(row.event_id),
      eventType: str(row.event_type),
      eventTs: str(row.event_ts),
      eventPayload: jsonObject(row.event_payload),
      state: str(row.state),
      createdAt: str(row.created_at),
      updatedAt: str(row.updated_at),
      targetId: str(row.target_id),
    };
  }
}
