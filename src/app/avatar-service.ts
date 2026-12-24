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
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { AttributionEnvelope } from "../domain/governance-kernel.ts";
import { assertHumanGate } from "../domain/governance-kernel.ts";
import {
  AVATAR_LIMITS,
  avatarErr,
  avatarEndpointSummary,
  avatarJobSummary,
  avatarOk,
  avatarResumeIdempotencyKey,
  canonicalJson,
  canTransitionAvatarEndpoint,
  canTransitionAvatarJob,
  canTransitionAvatarOutbox,
  computeAvatarDispatchHash,
  computeAvatarBridgeRequestHash,
  computeAvatarContextBundleHash,
  computeAvatarInputManifestHash,
  contextRefsForHash,
  decideAvatarEndpointUsability,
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
  type AvatarEndpointRouteSnapshot,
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
  type AvatarBridgeRequestRecord,
  type AvatarOutboxRecord,
  type AvatarRelayPort,
  type AvatarResult,
  type AvatarToolCaller,
  type NormalizedAvatarDispatchInput,
} from "../domain/avatar.ts";
import {
  AVATAR_BRIDGE_ALLOWED_KINDS,
  AVATAR_BRIDGE_DEFAULT_EXPIRES_MS,
  AVATAR_BRIDGE_READONLY_KINDS,
  AVATAR_ANSWER_PAYLOAD_VERSION,
  AVATAR_ANSWER_SIGNATURE_VERSION,
  AVATAR_SHA256_TAG_RE,
  BridgeValidationError,
  buildAvatarBridgeManifest,
  buildAvatarIngestAck,
  computeBridgeAnswerHash,
  computeGrantFingerprint,
  computePublicKeyFingerprint,
  computeRetryConfirmationHash,
  isSafeAvatarBridgeId,
  signAvatarAnswerPayload,
  signAvatarIngestAck,
  validateAvatarBridgeManifest,
  validateAvatarBridgeRequestFile,
  validateAvatarIngestAck,
  verifyStoredAvatarAnswerSignature,
  type AvatarAnswerGrantScopeV1,
  type AvatarAnswerSignedPayloadV1,
  type AvatarBridgeManifestV1,
  type AvatarBridgeRequestFileV1,
  type AvatarIngestAckV1,
  type AvatarStoredAnswerSignatureV1,
} from "../domain/avatar-bridge.ts";
import { AvatarAnswerKeyManager, type AvatarAnswerKeyPublicInfo } from "./avatar-bridge-keys.ts";
import { redactCorpusText, redactMetaString } from "../domain/redact.ts";
import { matchActiveSessionMembership } from "../domain/session-membership.ts";
import type { ProjectMembershipView } from "../domain/project-governance.ts";
import type { ProjectDetailView, SessionView } from "../domain/projects.ts";
import { evaluateSixLayerPolicy, type PolicyView } from "../domain/executors-policy.ts";
import type { SqliteStorage } from "../storage/sqlite-storage.ts";
import {
  AvatarStore,
  type AvatarAnswerKeyRow,
  type AvatarBridgeGrantRow,
  type AvatarBridgeLaneStateRow,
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
  /** Wall-clock cap for collecting a needs_local manifest before failing (default 120000 ms). */
  readonly bridgeFinalizingDeadlineMs?: number;
  /** Authoritative grant snapshot lifetime (default 24h). */
  readonly bridgeGrantTtlMs?: number;
  /** Default pending bridge request lifetime when callers omit expiresAt (default 10min). */
  readonly bridgeRequestTtlMs?: number;
  /** Maximum requests accepted per job (1..1000). */
  readonly bridgeMaxRequestsPerJob?: number;
  /** Quarantine window for jobs in the recoverable review state before they are abandoned (default 72h). */
  readonly indeterminateReviewQuarantineMs?: number;
  /** Per-job timeout for one remote evidence query during startup recovery (default 10s). */
  readonly recoveryEvidenceTimeoutMs?: number;
}

/**
 * Read-only remote evidence returned by a `RemoteEvidenceReader` during startup reconciliation.
 *   - `terminal_result`: a validated terminal outbox exists (optionally with raw text + sha256 and claim receipt)
 *   - `still_running`: the remote durable claim/heartbeat proves the job is still being worked on
 *   - `absent`: the remote was reachable but holds no evidence for this job
 *   - `unknown`: the remote could not be queried (timeout / transport error / ambiguous answer)
 */
export interface AvatarRemoteJobEvidence {
  readonly state: "terminal_result" | "still_running" | "absent" | "unknown";
  readonly reason?: string;
  readonly claim?: { readonly fencingToken: number; readonly workerId?: string } | null;
  readonly outbox?: Record<string, unknown> | null;
  readonly outboxSha256?: string | null;
  readonly outboxRaw?: string | null;
}

/** Injectable read-only evidence reader used by `recoverOnStartup` (tests inject a fake). */
export interface AvatarRemoteEvidenceReader {
  readJobEvidence(input: {
    readonly job: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord;
  }): AvatarRemoteJobEvidence | Promise<AvatarRemoteJobEvidence>;
}

export interface AvatarStartupRecoverySummary {
  readonly scanned: number;
  /** Jobs that ended in `indeterminate` review state during this pass (kept for compatibility). */
  readonly markedIndeterminate: number;
  /** Dispatched jobs whose outbox was never claimed: still deliverable by the relay. */
  readonly retryable: number;
  /** Jobs whose terminal result was recovered from remote evidence via the normal final path. */
  readonly completed: number;
  /** Jobs confirmed still running remotely and left attached to the runtime poller. */
  readonly reattached: number;
  /** Jobs quarantined as `indeterminate_review` during this pass (released from write slots). */
  readonly indeterminateReview: number;
  /** Review jobs older than the quarantine window moved to `abandoned_quarantined`. */
  readonly abandonedQuarantined: number;
  /** Evidence queries that failed/timed out and therefore fell back to review state. */
  readonly evidenceErrors: number;
}

export interface AvatarIndeterminateReviewJobView {
  readonly job: AvatarJobRecord;
  readonly endpoint: AvatarEndpointRecord | null;
  readonly reviewState: "indeterminate_review" | "abandoned_quarantined";
  readonly reviewEnteredAt: string | null;
}

export interface AvatarServiceDeps {
  readonly storage: SqliteStorage;
  readonly config?: AvatarServiceConfig;
  readonly now?: () => string;
  readonly relay?: AvatarRelayPort;
  readonly evidenceReader?: AvatarRemoteEvidenceReader;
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

export interface AvatarBridgeRequestView {
  readonly bridgeRequestId: string;
  readonly jobId: string;
  readonly endpointId: string;
  readonly membershipId: string;
  readonly remoteSessionId: string | null;
  readonly requestKind: string;
  readonly questionPreview: string;
  readonly refs: readonly string[];
  readonly requestHash: string;
  readonly manifestHash: string | null;
  readonly status: string;
  readonly answerPreview: string;
  readonly answerHash: string | null;
  readonly answerVersion: number;
  readonly resolutionKind: string | null;
  readonly resolvedBy: string | null;
  readonly resumeJobId: string | null;
  readonly resumeState: string;
  readonly retrySeq: number;
  readonly retryOfRequestId: string | null;
  readonly confirmationRef: string | null;
  readonly createdAt: string;
  readonly answeredAt: string | null;
  readonly expiresAt: string;
  readonly orphanReason: string;
  readonly ackWrittenAt: string | null;
  readonly rowVersion: number;
}

export interface AvatarBridgeAnswerResult {
  readonly request: AvatarBridgeRequestView;
  readonly childJobId: string;
  readonly childJob: AvatarJobRecord;
  readonly answerVersion: number;
  readonly answerHash: string;
  readonly resumeIdempotencyKey: string;
  readonly idempotent: boolean;
  readonly signatureKeyId: string;
  readonly signatureFingerprint: string;
}

export interface AvatarBridgeRetryPreview {
  readonly oldRequestId: string;
  readonly oldAnswerVersion: number;
  readonly answerHash: string;
  readonly targetId: string;
  readonly targetVersion: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly confirmedBy: string;
  readonly confirmationHash: string;
  readonly oldChildJobId: string;
  readonly canRetry: true;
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
  private readonly answerKeys: AvatarAnswerKeyManager;
  private relay: AvatarRelayPort | undefined;
  private evidenceReader: AvatarRemoteEvidenceReader | undefined;
  private leaseFenceSchemaReady = false;
  /**
   * P0-07 policy-epoch snapshot: the cache CARRIES the epoch it was read at. Any mismatch with
   * the persistent sf_meta.policy_epoch forces a fresh listPolicies() read immediately.
   */
  private policyEpochCache: { readonly epoch: number; readonly policies: readonly PolicyView[] } | null = null;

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
      bridgeFinalizingDeadlineMs: Math.max(1, Math.trunc(c.bridgeFinalizingDeadlineMs ?? 120_000)),
      bridgeGrantTtlMs: Math.max(1, Math.trunc(c.bridgeGrantTtlMs ?? 24 * 60 * 60 * 1000)),
      bridgeRequestTtlMs: Math.max(1, Math.trunc(c.bridgeRequestTtlMs ?? AVATAR_BRIDGE_DEFAULT_EXPIRES_MS)),
      bridgeMaxRequestsPerJob: Math.max(1, Math.min(1000, Math.trunc(c.bridgeMaxRequestsPerJob ?? 1000))),
      indeterminateReviewQuarantineMs: Math.max(1, Math.trunc(c.indeterminateReviewQuarantineMs ?? 72 * 60 * 60 * 1000)),
      recoveryEvidenceTimeoutMs: Math.max(1, Math.trunc(c.recoveryEvidenceTimeoutMs ?? 10_000)),
    };
    this.now = deps.now ?? (() => new Date().toISOString());
    this.answerKeys = new AvatarAnswerKeyManager(deps.storage.controlDb, this.config.avatarRoot);
    this.relay = deps.relay;
    this.evidenceReader = deps.evidenceReader;
  }

  /** Inject/swap the Relay transport port (Worker v2 / Relay milestone). */
  setRelay(relay: AvatarRelayPort | undefined): void {
    this.relay = relay;
  }

  /** Inject/swap the read-only remote evidence reader used by `recoverOnStartup`. */
  setEvidenceReader(reader: AvatarRemoteEvidenceReader | undefined): void {
    this.evidenceReader = reader;
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  get avatarRoot(): string {
    return this.config.avatarRoot;
  }

  // ── Lease fence schema & global monotonic fencing epoch ────────────────────────────────────

  /**
   * Idempotently applies the additive `migration-handoff/wp4/lease-fencing-epoch.sql.draft`
   * columns/table when a control DB was migrated only by the shipped migrations (test sandboxes and
   * deployments before WP4 applies the draft officially). Safe to call repeatedly.
   */
  private ensureLeaseFenceSchema(): void {
    if (this.leaseFenceSchemaReady) return;
    const db = this.storage.controlDb;
    const columnsOf = (table: string): Set<string> => new Set(
      db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)),
    );
    this.store.runInTx(() => {
      const endpointColumns = columnsOf("sf_avatar_endpoints");
      if (!endpointColumns.has("fencing_epoch")) {
        db.exec("ALTER TABLE sf_avatar_endpoints ADD COLUMN fencing_epoch INTEGER NOT NULL DEFAULT 0 CHECK (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0)");
        db.exec("UPDATE sf_avatar_endpoints SET fencing_epoch = fencing_token WHERE fencing_token > fencing_epoch");
      }
      db.exec(
        "CREATE TABLE IF NOT EXISTS sf_avatar_fence_sequence (name TEXT PRIMARY KEY CHECK (length(name) > 0), value INTEGER NOT NULL CHECK (typeof(value) = 'integer' AND value >= 0), updated_at TEXT NOT NULL DEFAULT '')",
      );
      db.prepare(
        "INSERT OR IGNORE INTO sf_avatar_fence_sequence (name, value, updated_at) VALUES ('global', COALESCE((SELECT MAX(fencing_epoch) FROM sf_avatar_endpoints), 0), ?)",
      ).run(this.now());
      db.prepare(
        "UPDATE sf_avatar_fence_sequence SET value = (SELECT COALESCE(MAX(fencing_epoch), 0) FROM sf_avatar_endpoints) WHERE name = 'global' AND value < (SELECT COALESCE(MAX(fencing_epoch), 0) FROM sf_avatar_endpoints)",
      ).run();
      const jobColumns = columnsOf("sf_avatar_jobs");
      if (!jobColumns.has("fencing_epoch")) {
        db.exec("ALTER TABLE sf_avatar_jobs ADD COLUMN fencing_epoch INTEGER CHECK (fencing_epoch IS NULL OR (typeof(fencing_epoch) = 'integer' AND fencing_epoch >= 0))");
        db.exec("UPDATE sf_avatar_jobs SET fencing_epoch = (SELECT e.fencing_epoch FROM sf_avatar_endpoints e WHERE e.endpoint_id = sf_avatar_jobs.endpoint_id) WHERE fencing_epoch IS NULL");
      }
      if (!jobColumns.has("review_state")) {
        db.exec("ALTER TABLE sf_avatar_jobs ADD COLUMN review_state TEXT CHECK (review_state IS NULL OR review_state IN ('indeterminate_review', 'abandoned_quarantined'))");
      }
      if (!jobColumns.has("review_entered_at")) {
        db.exec("ALTER TABLE sf_avatar_jobs ADD COLUMN review_entered_at TEXT");
      }
      // P0-09 O6: membership binding_epoch (SQL draft migration-handoff/p0-redact-r2/).
      const membershipColumns = columnsOf("sf_project_memberships");
      if (!membershipColumns.has("binding_epoch")) {
        db.exec("ALTER TABLE sf_project_memberships ADD COLUMN binding_epoch INTEGER NOT NULL DEFAULT 0 CHECK (typeof(binding_epoch) = 'integer' AND binding_epoch >= 0)");
      }
    });
    this.leaseFenceSchemaReady = true;
  }

  /** Atomically allocates the next strictly increasing global fencing epoch (inside the caller's tx). */
  private allocateFencingEpochTx(now: string): number {
    const db = this.storage.controlDb;
    const res = db.prepare("UPDATE sf_avatar_fence_sequence SET value = value + 1, updated_at = ? WHERE name = 'global'").run(now);
    if (Number(res.changes) !== 1) throw new AvatarTxError("AVATAR_INTERNAL_ERROR", "fencing epoch sequence row is missing");
    const row = db.prepare("SELECT value FROM sf_avatar_fence_sequence WHERE name = 'global'").get();
    const value = Number(row?.value);
    if (!Number.isSafeInteger(value) || value < 1) throw new AvatarTxError("AVATAR_INTERNAL_ERROR", "fencing epoch sequence value is invalid");
    return value;
  }

  private getEndpointFencingEpochTx(endpointId: string): number {
    const row = this.storage.controlDb.prepare("SELECT fencing_epoch FROM sf_avatar_endpoints WHERE endpoint_id = ?").get(endpointId);
    const value = Number(row?.fencing_epoch ?? 0);
    return Number.isInteger(value) && value >= 0 ? value : 0;
  }

  private setEndpointFencingEpochTx(endpointId: string, epoch: number): void {
    this.storage.controlDb.prepare("UPDATE sf_avatar_endpoints SET fencing_epoch = ? WHERE endpoint_id = ?").run(epoch, endpointId);
  }

  private setJobFencingEpochTx(jobId: string, epoch: number): void {
    this.storage.controlDb.prepare("UPDATE sf_avatar_jobs SET fencing_epoch = ? WHERE job_id = ?").run(epoch, jobId);
  }

  private getJobFencingEpochTx(jobId: string): number | null {
    const row = this.storage.controlDb.prepare("SELECT fencing_epoch FROM sf_avatar_jobs WHERE job_id = ?").get(jobId);
    if (!row || row.fencing_epoch === null || row.fencing_epoch === undefined) return null;
    const value = Number(row.fencing_epoch);
    return Number.isInteger(value) && value >= 0 ? value : null;
  }

  private getJobReviewTx(jobId: string): { readonly reviewState: string | null; readonly reviewEnteredAt: string | null } {
    const row = this.storage.controlDb.prepare("SELECT review_state, review_entered_at FROM sf_avatar_jobs WHERE job_id = ?").get(jobId);
    return {
      reviewState: row && row.review_state !== null && row.review_state !== undefined ? String(row.review_state) : null,
      reviewEnteredAt: row && row.review_entered_at !== null && row.review_entered_at !== undefined ? String(row.review_entered_at) : null,
    };
  }

  // ── P0-07 policy epoch snapshot ───────────────────────────────────────────────────────────

  private readPolicyEpoch(): number {
    try {
      const row = this.storage.controlDb.prepare("SELECT value FROM sf_meta WHERE key = 'policy_epoch'").get();
      const value = Number(row?.value ?? 0);
      return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
    } catch {
      return 0;
    }
  }

  private getPolicySnapshot(): { readonly epoch: number; readonly policies: readonly PolicyView[] } {
    const epoch = this.readPolicyEpoch();
    if (this.policyEpochCache !== null && this.policyEpochCache.epoch === epoch) return this.policyEpochCache;
    const policies = this.storage.listPolicies();
    this.policyEpochCache = { epoch, policies };
    return this.policyEpochCache;
  }

  /** Read-only diagnostics for P0-07 tests: what the in-memory snapshot is pinned to. */
  peekPolicyEpochCache(): { readonly epoch: number; readonly policyCount: number } | null {
    return this.policyEpochCache === null
      ? null
      : { epoch: this.policyEpochCache.epoch, policyCount: this.policyEpochCache.policies.length };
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
      // P0-07: policy snapshot carries the global policy_epoch; a stale epoch re-reads the DB.
      const policies = this.getPolicySnapshot().policies;
      const verdict = evaluateSixLayerPolicy(policies, {
        actorKind: "bot",
        actorId: member.botId,
        capability: "avatar.use",
        scopeKind: "project",
        scopeId: member.projectId,
        reason: action,
      });
      if (verdict.allowed) return { allowed: verdict.allowed, reason: verdict.reason };
      // Owner product correction: placing a member's runtime location on a remote station is
      // itself the owner's authorization for that member to act there (including persistent
      // remote conversations). Do not demand a second "use the avatar" grant for the same seat.
      // Explicit policy records remain authoritative: an active deny, expired allow or revoked
      // allow for this capability/target still blocks and never silently falls back to placement.
      const hasRelevantPolicyRecord = policies.some((p) => {
        if (String(p.capability ?? "").trim().toLowerCase() !== "avatar.use") return false;
        const subjectMatches = p.subjectId === "*" || p.subjectId === member.botId;
        const scopeMatches = p.scopeKind === "global" || p.scopeId === "*"
          || (p.scopeKind === "project" && p.scopeId === member.projectId);
        return subjectMatches && scopeMatches;
      });
      const runtimeNodeId = typeof member.runtimeNodeId === "string" ? member.runtimeNodeId.trim() : "";
      if (!hasRelevantPolicyRecord && runtimeNodeId.length > 0) {
        // P0-07 convergence of the old "runtime_node_id non-empty => implicitly allowed" inference:
        // the shipped schema has no Placement table/field (grep 0). The explicit record that the
        // owner really bound this seat to this station is an enabled, non-retired
        // sf_avatar_endpoints row created only by the ownerGate-protected bindEndpoint / switchEndpoint.
        // No endpoint row => no implicit allow.
        const ownerBoundPlacement = this.store.listEndpoints().some((ep) =>
          ep.membershipId === member.membershipId
          && ep.nodeId === runtimeNodeId
          && ep.enabled === true
          && ep.avatarState !== "retired");
        if (ownerBoundPlacement) {
          return { allowed: true, reason: "owner_bound_endpoint: explicit owner-bound placement endpoint is active" };
        }
      }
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
    return decideAvatarEndpointUsability(member, endpoint);
  }

  // ── Owner-gated endpoint administration ──────────────────────────────────────────────────

  bindEndpoint(actor: AvatarOwnerAction, input: AvatarBindEndpointInput): AvatarResult<{ readonly endpoint: AvatarEndpointRecord }> {
    const gate = this.ownerGate(actor, "avatar.endpoint.bind", "avatar_endpoint", `membership:${String(input?.membershipId ?? "")}`);
    if (!gate.ok) return gate.error;
    const now = this.now();
    try {
      this.ensureLeaseFenceSchema();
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
        const answerKey = this.ensureAnswerKeyRow(now);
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
          answerKeyId: answerKey.keyId,
          answerPublicKeyPem: answerKey.publicKeyPem,
          answerKeyFingerprint: answerKey.fingerprint,
          answerKeyProvisionedAt: now,
          answerKeyProvisionEventId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        };
        if (!endpoint.localSessionUid) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位尚未精确绑定本地会话");
        if (currentRuntime === null) {
          const res = this.storage.controlDb.prepare(
            `UPDATE sf_project_memberships SET runtime_node_id = ?, binding_epoch = COALESCE(binding_epoch, 0) + 1, updated_at = ?
              WHERE membership_id = ? AND status = 'active' AND runtime_node_id IS NULL`,
          ).run(node.nodeId, now, membershipId);
          if (Number(res.changes) !== 1) {
            return avatarErr("ENDPOINT_CONFLICT", "成员 runtime_node_id 在绑定中被并发修改，事务回滚");
          }
        }
        this.store.insertEndpoint(endpoint);
        // Global monotonic fencing epoch: every bind consumes the next station-wide value (never per-endpoint 0).
        const fencingEpoch = this.allocateFencingEpochTx(now);
        this.setEndpointFencingEpochTx(endpointId, fencingEpoch);
        const endpointWithEpoch = { ...endpoint, fencingEpoch } as AvatarEndpointRecord & { readonly fencingEpoch: number };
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
            fencingEpoch,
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
        return avatarOk({ endpoint: endpointWithEpoch });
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
      this.ensureLeaseFenceSchema();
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
        const answerKey = this.ensureAnswerKeyRow(now);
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
          answerKeyId: answerKey.keyId,
          answerPublicKeyPem: answerKey.publicKeyPem,
          answerKeyFingerprint: answerKey.fingerprint,
          answerKeyProvisionedAt: now,
          answerKeyProvisionEventId: null,
          rowVersion: 1,
          createdAt: now,
          updatedAt: now,
        };
        if (!endpoint.localSessionUid) return avatarErr("NO_ACTIVE_MEMBERSHIP", "成员席位尚未精确绑定本地会话");
        // P0-09 O6: CAS on the old runtime_node_id value + monotonic binding_epoch (the old
        // "membership has no row_version" comment is superseded by binding_epoch).
        const oldRuntimeNodeId = member.runtimeNodeId ?? null;
        const oldEpochRow = this.storage.controlDb.prepare(
          "SELECT COALESCE(binding_epoch, 0) AS binding_epoch FROM sf_project_memberships WHERE membership_id = ?",
        ).get(membershipId);
        const oldBindingEpoch = Number(oldEpochRow?.binding_epoch ?? 0);
        const res = this.storage.controlDb.prepare(
          `UPDATE sf_project_memberships SET runtime_node_id = ?, binding_epoch = COALESCE(binding_epoch, 0) + 1, updated_at = ?
            WHERE membership_id = ? AND status = 'active' AND runtime_node_id IS ? AND COALESCE(binding_epoch, 0) = ?`,
        ).run(node.nodeId, now, membershipId, oldRuntimeNodeId, oldBindingEpoch);
        if (Number(res.changes) !== 1) {
          throw new AvatarTxError("ENDPOINT_CONFLICT", "成员 runtime_node_id 在切换中被并发修改，整体回滚");
        }
        this.store.insertEndpoint(endpoint);
        // The replacement endpoint consumes the next station-wide fencing epoch; the retired old
        // endpoint keeps its historical epoch and can never finalize again (retired check at final).
        const fencingEpoch = this.allocateFencingEpochTx(now);
        this.setEndpointFencingEpochTx(endpointId, fencingEpoch);
        const endpointWithEpoch = { ...endpoint, fencingEpoch } as AvatarEndpointRecord & { readonly fencingEpoch: number };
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
            fencingEpoch,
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
        return avatarOk({ endpoint: endpointWithEpoch, supersededEndpointId: old.endpointId });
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
          ...(!ep.answerKeyId ? (() => {
            const key = this.ensureAnswerKeyRow(now);
            return {
              answerKeyId: key.keyId, answerPublicKeyPem: key.publicKeyPem,
              answerKeyFingerprint: key.fingerprint, answerKeyProvisionedAt: now,
            };
          })() : {}),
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
    this.ensureLeaseFenceSchema();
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
        // Bind the queued job to the endpoint's current global fencing epoch (claim advances it).
        this.setJobFencingEpochTx(jobId, this.getEndpointFencingEpochTx(ep.endpointId));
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
      // `finalizing` jobs are still owned by the runtime poller (bridge manifest convergence) and
      // must remain visible; `indeterminate_review` jobs are terminal `indeterminate` rows excluded here.
      for (const job of this.store.listJobsByStatuses(["dispatched", "running", "finalizing"])) {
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

  /**
   * Read-only routing snapshot for SteeringDispatcher: whether this membership has ever had a v2
   * endpoint (including retired history) and its current non-retired endpoint, if any. Store
   * errors propagate so the dispatcher fails closed instead of falling back to the legacy station.
   */
  getEndpointRoutingSnapshot(membershipId: string): AvatarEndpointRouteSnapshot {
    const endpoints = this.store.listEndpointsForMembership(membershipId);
    const endpoint = this.store.getActiveEndpointForMembership(membershipId);
    return { endpoint, hasAnyEndpoint: endpoints.length > 0 || endpoint !== null };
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
      /** Optional global fencing epoch the worker observed; when present it must match the endpoint's current epoch. */
      readonly fencingEpoch?: number;
    },
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord }> {
    const now = this.now();
    try {
      this.ensureLeaseFenceSchema();
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        const traceId = this.trace("avatar-claim");
        const token = Number(input?.fencingToken);
        const leaseOwner = typeof input?.leaseOwner === "string" ? input.leaseOwner.trim() : "";
        const currentEpoch = this.getEndpointFencingEpochTx(endpoint.endpointId);
        const suppliedEpochRaw = input?.fencingEpoch;
        const suppliedEpoch = suppliedEpochRaw === undefined || suppliedEpochRaw === null ? null : Number(suppliedEpochRaw);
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
            payload: {
              jobId, code, suppliedToken: Number.isFinite(token) ? token : null, currentToken: endpoint.fencingToken,
              suppliedEpoch, currentEpoch,
            },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
            traceId,
          });
          return avatarErr(code, message);
        };
        if (isTerminalAvatarJobStatus(job.status)) return reject("JOB_ALREADY_TERMINAL", "job 已终态，拒绝 claim", job.status);
        // P0-07 / SEC-T07: every claim re-evaluates the CURRENT avatar.use policy against the
        // policy-epoch snapshot (a stale cached epoch re-reads the DB immediately in evaluateUse).
        // After a policy revocation the queued/dispatched job is denied and marked cancelled.
        {
          const claimMember = this.storage.getProjectMembership(job.membershipId);
          const claimPolicy = claimMember
            ? this.evaluateUse(claimMember, "avatar.claim")
            : { allowed: false, reason: "membership missing" };
          if (!claimPolicy.allowed) {
            this.storage.appendEvent({
              type: "avatar.worker.claim_rejected",
              actor: { kind: "worker", id: leaseOwner || "unknown" },
              subject: { kind: "avatar_job", id: jobId },
              payload: {
                jobId, code: "GRANT_REVOKED", reason: claimPolicy.reason,
                suppliedToken: Number.isFinite(token) ? token : null, currentToken: endpoint.fencingToken,
                suppliedEpoch, currentEpoch,
              },
              refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
              traceId,
            });
            if (job.status === "queued" || job.status === "dispatched") {
              const ev2 = this.storage.appendEvent({
                type: "avatar.job.cancelled",
                actor: { kind: "worker", id: leaseOwner || "unknown" },
                subject: { kind: "avatar_job", id: jobId },
                payload: {
                  jobId, endpointId: endpoint.endpointId, status: "cancelled", errorCode: "GRANT_REVOKED",
                  reason: "policy_revoked_before_claim", taskOrdinal: job.taskOrdinal,
                },
                refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
                traceId, causeEventId: job.lastEventId,
              });
              const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
                status: "cancelled", cancelRequested: true, cancelRequestedAt: now, cancelledBy: "policy_revoked",
                errorCode: "GRANT_REVOKED", errorDetail: "avatar.use policy revoked before claim",
                finishedAt: now, lastEventId: ev2.eventId, updatedAt: now,
              });
              if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，撤权取消回滚");
              const cancelOutbox = this.store.getJobDispatchOutbox(jobId);
              if (cancelOutbox && (cancelOutbox.state === "queued" || cancelOutbox.state === "sent")) {
                this.store.updateOutboxCas(cancelOutbox.deliveryId, cancelOutbox.state, {
                  state: "cancelled", lastError: "GRANT_REVOKED", updatedAt: now,
                });
              } else if (cancelOutbox && cancelOutbox.state === "claimed") {
                this.store.updateOutboxCas(cancelOutbox.deliveryId, cancelOutbox.state, {
                  state: "cancelling", updatedAt: now,
                });
              }
            }
            this.audit({
              actorKind: "worker", actorId: leaseOwner || "unknown", action: "avatar.worker.claim",
              targetKind: "avatar_job", targetId: jobId, decision: "deny",
              reason: `GRANT_REVOKED: ${claimPolicy.reason}`.slice(0, 500),
              traceId, onBehalfOf: "human:owner", recordedBy: "host:avatar-policy-guard",
              delegationRef: `policy_epoch:${this.readPolicyEpoch()}`,
            });
            return avatarErr("GRANT_REVOKED" as AvatarErrorCode, "avatar.use 策略已撤销，拒绝领取并已把该 job 标记 cancelled（GRANT_REVOKED）");
          }
        }
        if (job.status !== "dispatched") {
          return reject(job.status === "running" ? "REMOTE_SESSION_BUSY" : "INVALID_JOB_TRANSITION",
            `job 状态 ${job.status} 不能 claim（需先 markJobSent → dispatched）`, job.status);
        }
        if (!Number.isInteger(token) || token !== endpoint.fencingToken + 1) {
          return reject("STALE_FENCING_TOKEN", `fencingToken 必须等于当前 endpoint 代际+1 (${endpoint.fencingToken + 1})`, "token mismatch");
        }
        if (suppliedEpoch !== null && (!Number.isInteger(suppliedEpoch) || suppliedEpoch !== currentEpoch)) {
          return reject("STALE_FENCING_TOKEN", `fencingEpoch 必须等于当前 endpoint 的生效代次 (${currentEpoch})`, "epoch mismatch");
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
        // A new claim generation consumes the next global fence epoch; the previous generation's
        // jobs become permanently stale for final acceptance.
        const nextEpoch = this.allocateFencingEpochTx(now);
        this.setEndpointFencingEpochTx(endpoint.endpointId, nextEpoch);
        const ev = this.storage.appendEvent({
          type: "avatar.job.claimed",
          actor: { kind: "worker", id: leaseOwner },
          subject: { kind: "avatar_job", id: jobId },
          payload: {
            jobId, endpointId: endpoint.endpointId, fencingToken: token, fencingEpoch: nextEpoch,
            leaseOwner, taskOrdinal: job.taskOrdinal,
          },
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
        this.setJobFencingEpochTx(jobId, nextEpoch);
        if (outbox.state === "sent") {
          const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "claimed", claimedAt: now, leaseOwner, leaseExpiresAt, attempt: outbox.attempt + 1, updatedAt: now,
          });
          if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，claim 回滚");
        }
        this.audit({
          actorKind: "worker", actorId: leaseOwner, action: "avatar.worker.claim",
          targetKind: "avatar_job", targetId: jobId, decision: "allow",
          reason: `fencingToken=${token} fencingEpoch=${nextEpoch}`, traceId, eventId: ev.eventId, onBehalfOf: null,
          recordedBy: "relay:avatar", delegationRef: jobId,
        });
        const jobWithEpoch = { ...job2, fencingEpoch: nextEpoch } as AvatarJobRecord & { readonly fencingEpoch: number };
        const endpointWithEpoch = { ...ep2, fencingEpoch: nextEpoch } as AvatarEndpointRecord & { readonly fencingEpoch: number };
        return avatarOk({ job: jobWithEpoch, endpoint: endpointWithEpoch });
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
      readonly deferredRequestIds?: readonly string[];
      readonly expectedCount?: number;
      readonly manifestHash?: string;
      readonly bridgeManifest?: unknown;
      /** Optional global fencing epoch the worker observed; when present it must equal job and endpoint epoch. */
      readonly fencingEpoch?: number;
    },
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord; readonly eventId: string; readonly duplicate: boolean }> {
    const now = this.now();
    try {
      this.ensureLeaseFenceSchema();
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        const traceId = this.trace("avatar-final");
        const suppliedToken = Number(input?.fencingToken);
        const suppliedEpochRaw = input?.fencingEpoch;
        const suppliedEpoch = suppliedEpochRaw === undefined || suppliedEpochRaw === null ? null : Number(suppliedEpochRaw);
        const jobEpoch = this.getJobFencingEpochTx(jobId);
        const endpointEpoch = this.getEndpointFencingEpochTx(endpoint.endpointId);
        const endpointRetired = endpoint.avatarState === "retired";
        // Final acceptance requires the job's claim-time epoch to still be the endpoint's current
        // effective epoch, the endpoint not retired, and (when supplied) the worker's epoch to match.
        const epochOk = !endpointRetired && jobEpoch !== null && jobEpoch === endpointEpoch
          && (suppliedEpoch === null || (Number.isInteger(suppliedEpoch) && suppliedEpoch === jobEpoch));
        const tokenOk = Number.isInteger(suppliedToken)
          && job.fencingToken !== null && suppliedToken === job.fencingToken
          && suppliedToken === endpoint.fencingToken
          && epochOk;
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
            payload: {
              jobId, currentStatus: job.status, lateStatus: String(input?.status ?? ""),
              fencingToken: Number.isFinite(suppliedToken) ? suppliedToken : null,
              fencingEpoch: suppliedEpoch, currentEpoch: endpointEpoch, jobEpoch, endpointRetired,
            },
            refs: [{ kind: "avatar_job", id: jobId }],
            traceId,
          });
          return avatarErr("JOB_ALREADY_TERMINAL", `job 已是终态 ${job.status}；迟到 final 仅留证据不改状态`);
        }
        if (!tokenOk) {
          this.audit({
            actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
            targetKind: "avatar_job", targetId: jobId, decision: "deny",
            reason: `STALE_FENCING_TOKEN supplied=${Number.isFinite(suppliedToken) ? suppliedToken : "NaN"} current=${endpoint.fencingToken} jobToken=${job.fencingToken ?? "null"} jobEpoch=${jobEpoch ?? "null"} currentEpoch=${endpointEpoch} retired=${endpointRetired}`,
            traceId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          this.storage.appendEvent({
            type: "avatar.worker.stale_receipt_rejected",
            actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
            subject: { kind: "avatar_job", id: jobId },
            payload: {
              jobId, code: "STALE_FENCING_TOKEN",
              suppliedToken: Number.isFinite(suppliedToken) ? suppliedToken : null, currentToken: endpoint.fencingToken, jobToken: job.fencingToken,
              suppliedEpoch, jobEpoch, currentEpoch: endpointEpoch, endpointRetired,
              lateStatus: String(input?.status ?? ""),
            },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: endpoint.endpointId }],
            traceId,
          });
          return avatarErr("STALE_FENCING_TOKEN", "worker 回执的 fencingToken/fencingEpoch 不是当前 endpoint/job 代际或 endpoint 已 retired，已拒收并留档");
        }
        const finalStatus = input?.status;
        const allowed: readonly AvatarJobStatus[] = ["completed", "needs_local", "failed", "cancelled", "interrupted"];
        if (!allowed.includes(finalStatus as AvatarJobStatus)) {
          return avatarErr("INVALID_ARGUMENT", "worker final status 必须是 completed/needs_local/failed/cancelled/interrupted");
        }
        if (finalStatus === "needs_local") {
          const claimHash = this.computeWorkerFinalClaimHash(jobId, input as unknown as Parameters<AvatarService["computeWorkerFinalClaimHash"]>[1]);
          return this.recordWorkerNeedsLocalFinalTx(job, endpoint, { ...input, status: "needs_local" }, now, traceId, suppliedToken, claimHash);
        }
        if (job.status !== "running" && job.status !== "finalizing") {
          return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能接受 worker final`);
        }
        if (!canTransitionAvatarJob(job.status, finalStatus)) {
          return avatarErr("INVALID_JOB_TRANSITION", `job ${job.status} -> ${finalStatus} 非法`);
        }
        const claimHash = this.computeWorkerFinalClaimHash(jobId, input as unknown as Parameters<AvatarService["computeWorkerFinalClaimHash"]>[1]);
        const priorEvidence = this.store.listFinalEvidenceByJob(jobId);
        const conflicting = priorEvidence.find((e) => e.claimHash !== claimHash);
        if (conflicting && job.status === "finalizing") {
          const traceConflict = this.trace("avatar-final-conflict");
          const evC = this.storage.appendEvent({
            type: "avatar.job.indeterminate",
            actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
            subject: { kind: "avatar_job", id: jobId },
            payload: {
              jobId, endpointId: job.endpointId, status: "indeterminate", errorCode: "FINAL_CONFLICT",
              errorDetail: "conflicting valid worker finals; owner reconciliation required",
              conflictingClaimHash: conflicting.claimHash, incomingClaimHash: claimHash,
              incomingStatus: finalStatus,
            },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
            traceId: traceConflict, causeEventId: job.lastEventId,
          });
          const jobC = this.store.updateJobCas(jobId, job.rowVersion, {
            status: "indeterminate", errorCode: "FINAL_CONFLICT",
            errorDetail: "conflicting valid worker finals; owner reconciliation required",
            finishedAt: now, lastEventId: evC.eventId, updatedAt: now,
          });
          if (!jobC) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，final conflict 回滚");
          const outboxC = this.store.getJobDispatchOutbox(jobId);
          if (outboxC && ["claimed", "cancelling", "sent"].includes(outboxC.state)) {
            this.store.updateOutboxCas(outboxC.deliveryId, outboxC.state, {
              state: "failed", attempt: outboxC.attempt + 1, lastError: "FINAL_CONFLICT",
              finalizedAt: now, updatedAt: now,
            });
          }
          const epFreshC = this.store.getEndpoint(endpoint.endpointId);
          const epC = epFreshC && epFreshC.avatarState !== "retired"
            ? (this.store.updateEndpointCas(epFreshC.endpointId, epFreshC.rowVersion, {
                avatarState: "error", leaseOwner: null, leaseExpiresAt: null,
                lastError: "INDETERMINATE_RECONCILE_REQUIRED", updatedAt: now,
              }) ?? epFreshC)
            : endpoint;
          this.appendInboxDeliveryTx(jobC, evC.eventId, "indeterminate", "FINAL_CONFLICT", "conflicting valid worker finals", now);
          this.audit({
            actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final_conflict",
            targetKind: "avatar_job", targetId: jobId, decision: "deny",
            reason: `conflicting claim ${claimHash} vs ${conflicting.claimHash}`, traceId: traceConflict,
            eventId: evC.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          return avatarOk({ job: jobC, endpoint: epC, eventId: evC.eventId, duplicate: false });
        }
        if (!priorEvidence.some((e) => e.claimHash === claimHash)) {
          this.store.insertFinalEvidence({
            evidenceId: newId("avfev"), jobId, claimHash, status: finalStatus,
            fencingToken: suppliedToken, manifestHash: null, deferredIdsJson: "[]",
            remoteSessionId: typeof input.remoteSessionId === "string" ? input.remoteSessionId : null,
            evidenceJson: JSON.stringify({ resultPreview: previewText(input.resultPreview ?? "", 512), errorCode: input.errorCode ?? "" }),
            conflict: false, observedAt: now,
          });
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
        // B3: only an authoritative completed turn (or needs_local, which is the same completed
        // DSH exit persisted before the turn ended) may bind a new uncommitted session id to the
        // endpoint. Cancelled/failed/timeout/indeterminate receipts never poison the next job.
        const adoptSession = finalStatus === "completed";
        const remoteSessionId = adoptSession && typeof input.remoteSessionId === "string" && input.remoteSessionId.trim().length > 0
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
            ...(finalStatus === "failed" ? { lastError: errorCode || finalStatus } : { lastError: "" }),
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
   * Moves an active job into the recoverable review state `indeterminate_review` (recorded in the
   * additive `review_state` column; `status` stays the terminal `indeterminate` value allowed by
   * the original CHECK constraint). The endpoint/seat write slots are released immediately: the
   * endpoint returns to idle/queued (NOT error) and the job is excluded from active polling and
   * non-terminal counts. The job is never auto-retried.
   */
  markJobIndeterminateReview(
    jobId: string,
    input: { readonly reason?: string; readonly nowMs?: number } = {},
  ): AvatarResult<{
    readonly job: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord | null;
    readonly reviewState: "indeterminate_review";
    readonly reviewEnteredAt: string;
  }> {
    const nowMs = Number.isFinite(Number(input?.nowMs)) ? Number(input.nowMs) : Date.parse(this.now());
    const now = new Date(nowMs).toISOString();
    try {
      this.ensureLeaseFenceSchema();
      return this.store.runInTx(() => {
        const job = this.store.getJob(jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "job 不存在");
        const review = this.getJobReviewTx(jobId);
        if (review.reviewState === "indeterminate_review") {
          return avatarOk({
            job, endpoint: this.store.getEndpoint(job.endpointId),
            reviewState: "indeterminate_review" as const, reviewEnteredAt: review.reviewEnteredAt ?? now,
          });
        }
        if (review.reviewState === "abandoned_quarantined" || isTerminalAvatarJobStatus(job.status)) {
          return avatarErr("JOB_ALREADY_TERMINAL", `job 已是终态 ${job.status}${review.reviewState ? ` (${review.reviewState})` : ""}，不自动改判审查态`);
        }
        if (!["dispatched", "running", "finalizing"].includes(job.status)) {
          return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能标为 indeterminate_review`);
        }
        const endpoint = this.store.getEndpoint(job.endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        const reasonRaw = typeof input?.reason === "string" && input.reason.trim().length > 0 ? input.reason.trim() : "indeterminate_review";
        const reason = redactMetaString(reasonRaw.slice(0, 500), 500);
        const traceId = this.trace("avatar-review");
        const ev = this.storage.appendEvent({
          type: "avatar.job.indeterminate_review",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_job", id: jobId },
          payload: {
            jobId, endpointId: job.endpointId, status: "indeterminate_review", errorCode: "INDETERMINATE_REVIEW",
            errorDetail: previewText(reason, this.config.maxEventPreviewChars),
            quarantineMs: this.config.indeterminateReviewQuarantineMs, priorStatus: job.status,
          },
          refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId, causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(jobId, job.rowVersion, {
          status: "indeterminate",
          errorCode: "INDETERMINATE_REVIEW",
          errorDetail: reason,
          finishedAt: now,
          lastEventId: ev.eventId,
          updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，review 回滚");
        this.storage.controlDb.prepare(
          "UPDATE sf_avatar_jobs SET review_state = 'indeterminate_review', review_entered_at = ? WHERE job_id = ?",
        ).run(now, jobId);
        const outbox = this.store.getJobDispatchOutbox(jobId);
        if (outbox && ["queued", "sent", "claimed", "cancelling"].includes(outbox.state)) {
          this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "failed", attempt: outbox.attempt + 1,
            lastError: `INDETERMINATE_REVIEW: ${reason}`.slice(0, 500), finalizedAt: now, updatedAt: now,
          });
        }
        let ep2: AvatarEndpointRecord | null = endpoint;
        if (endpoint.avatarState !== "retired") {
          // Release the endpoint write slot right away: idle (or queued when other jobs wait), never error.
          const hasWaiting = this.store.countNonTerminalJobs({ endpointId: endpoint.endpointId }) > 0;
          const nextState: AvatarEndpointState = hasWaiting ? "queued" : "idle";
          const updated = this.store.updateEndpointCas(endpoint.endpointId, endpoint.rowVersion, {
            avatarState: nextState, leaseOwner: null, leaseExpiresAt: null, lastError: "", updatedAt: now,
          });
          ep2 = updated ?? endpoint;
        }
        this.appendInboxDeliveryTx(job2, ev.eventId, "indeterminate_review", "INDETERMINATE_REVIEW", reason, now);
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.worker.indeterminate_review",
          targetKind: "avatar_job", targetId: jobId, decision: "allow", reason,
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
        });
        return avatarOk({ job: job2, endpoint: ep2, reviewState: "indeterminate_review" as const, reviewEnteredAt: now });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /**
   * Quarantine sweep: `indeterminate_review` jobs older than the quarantine window (default 72h,
   * injectable clock) become `abandoned_quarantined` (still terminal indeterminate; never rerun).
   */
  sweepIndeterminateReview(nowMs?: number): AvatarResult<{ readonly abandoned: number; readonly remaining: number }> {
    if (!this.config.enabled) return avatarOk({ abandoned: 0, remaining: 0 });
    const clockMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.parse(this.now());
    try {
      this.ensureLeaseFenceSchema();
      const rows = this.storage.controlDb.prepare(
        "SELECT job_id, review_entered_at FROM sf_avatar_jobs WHERE review_state = 'indeterminate_review' ORDER BY created_at ASC",
      ).all();
      let abandoned = 0;
      let remaining = 0;
      const quarantineMs = this.config.indeterminateReviewQuarantineMs;
      for (const row of rows) {
        const jobId = String(row.job_id);
        const enteredRaw = row.review_entered_at === null || row.review_entered_at === undefined ? "" : String(row.review_entered_at);
        const enteredMs = Date.parse(enteredRaw);
        if (!Number.isFinite(enteredMs) || clockMs - enteredMs < quarantineMs) {
          remaining += 1;
          continue;
        }
        const now = new Date(clockMs).toISOString();
        const did = this.store.runInTx(() => {
          const job = this.store.getJob(jobId);
          if (!job) return false;
          const review = this.getJobReviewTx(jobId);
          if (review.reviewState !== "indeterminate_review") return false;
          const traceId = this.trace("avatar-quarantine");
          const ev = this.storage.appendEvent({
            type: "avatar.job.abandoned_quarantined",
            actor: { kind: "plugin", id: "avatar-relay" },
            subject: { kind: "avatar_job", id: jobId },
            payload: {
              jobId, endpointId: job.endpointId, status: "abandoned_quarantined", errorCode: "ABANDONED_QUARANTINED",
              reviewEnteredAt: enteredRaw, quarantineMs, neverAutoRetry: true,
            },
            refs: [{ kind: "avatar_job", id: jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
            traceId, causeEventId: job.lastEventId,
          });
          this.storage.controlDb.prepare(
            "UPDATE sf_avatar_jobs SET review_state = 'abandoned_quarantined', error_code = 'ABANDONED_QUARANTINED', error_detail = ?, last_event_id = ?, updated_at = ?, row_version = row_version + 1 WHERE job_id = ? AND review_state = 'indeterminate_review'",
          ).run(`quarantined review abandoned after ${quarantineMs}ms without resolution; never auto-rerun`, ev.eventId, now, jobId);
          this.audit({
            actorKind: "plugin", actorId: "avatar-relay", action: "avatar.worker.abandoned_quarantined",
            targetKind: "avatar_job", targetId: jobId, decision: "allow",
            reason: `quarantineMs=${quarantineMs} reviewEnteredAt=${enteredRaw}`,
            traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: jobId,
          });
          return true;
        });
        if (did) abandoned += 1;
        else remaining += 1;
      }
      return avatarOk({ abandoned, remaining });
    } catch (err) {
      return this.mapError(err);
    }
  }

  /** Read-only queue of review jobs ("执行异常待核对") for the owner inbox / diagnostics. */
  listIndeterminateReviewJobs(): AvatarResult<{ readonly items: readonly AvatarIndeterminateReviewJobView[] }> {
    try {
      this.ensureLeaseFenceSchema();
      const rows = this.storage.controlDb.prepare(
        "SELECT job_id, review_state, review_entered_at FROM sf_avatar_jobs WHERE review_state IN ('indeterminate_review', 'abandoned_quarantined') ORDER BY COALESCE(review_entered_at, created_at) ASC",
      ).all();
      const items: AvatarIndeterminateReviewJobView[] = [];
      for (const row of rows) {
        const job = this.store.getJob(String(row.job_id));
        if (!job) continue;
        const reviewState = String(row.review_state) === "abandoned_quarantined" ? "abandoned_quarantined" : "indeterminate_review";
        items.push({
          job,
          endpoint: this.store.getEndpoint(job.endpointId),
          reviewState,
          reviewEnteredAt: row.review_entered_at === null || row.review_entered_at === undefined ? null : String(row.review_entered_at),
        });
      }
      return avatarOk({ items });
    } catch (err) {
      return this.mapError(err);
    }
  }

  private async withEvidenceTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error("EVIDENCE_QUERY_TIMEOUT"), { code: "EVIDENCE_QUERY_TIMEOUT" })), timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Applies a validated terminal outbox supplied by an evidence reader through the normal
   * `recordWorkerFinal` path (so epoch/token/retired checks and audit remain authoritative).
   */
  private applyRecoveredTerminalEvidence(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    evidence: AvatarRemoteJobEvidence,
  ): boolean {
    const outbox = evidence.outbox;
    if (!outbox || typeof outbox !== "object" || Array.isArray(outbox)) return false;
    if (typeof evidence.outboxRaw === "string" && typeof evidence.outboxSha256 === "string" && evidence.outboxSha256.length > 0) {
      const actual = "sha256:" + createHash("sha256").update(Buffer.from(evidence.outboxRaw, "utf8")).digest("hex");
      const expected = evidence.outboxSha256.startsWith("sha256:") ? evidence.outboxSha256 : `sha256:${evidence.outboxSha256}`;
      if (actual !== expected) return false;
    }
    if (outbox.protocolVersion !== 2 || outbox.jobId !== job.jobId || outbox.endpointId !== endpoint.endpointId) return false;
    if (outbox.idempotencyKey !== job.idempotencyKey) return false;
    const outboxToken = Number(outbox.fencingToken);
    if (!Number.isInteger(outboxToken)) return false;
    const status = String(outbox.status ?? "");
    if (!["completed", "needs_local", "failed", "cancelled", "interrupted"].includes(status)) return false;
    let fresh = this.store.getJob(job.jobId);
    if (!fresh) return false;
    if (fresh.status === "dispatched") {
      const claimToken = Number(evidence.claim?.fencingToken);
      if (!Number.isInteger(claimToken) || claimToken !== outboxToken) return false;
      const claimed = this.claimJob(fresh.jobId, {
        fencingToken: claimToken,
        leaseOwner: String(evidence.claim?.workerId ?? "recovered-worker").slice(0, 128),
      });
      if (!claimed.ok) return false;
      fresh = this.store.getJob(fresh.jobId);
      if (!fresh) return false;
    }
    const remoteSessionId = typeof outbox.remoteSessionId === "string" && outbox.remoteSessionId.trim().length > 0
      && (status === "completed" || status === "needs_local")
      ? outbox.remoteSessionId.trim().slice(0, 128) : undefined;
    const resultJson: Record<string, unknown> = {
      recoveredFromRemoteOutbox: true,
      outboxSha256: evidence.outboxSha256 ?? null,
      exitCode: outbox.exitCode ?? null,
      durationMs: outbox.durationMs ?? null,
      finalizedAt: outbox.finalizedAt ?? null,
    };
    const manifestHash = typeof outbox.bridgeManifestHash === "string" && outbox.bridgeManifestHash.length > 0
      ? outbox.bridgeManifestHash
      : (typeof outbox.manifestHash === "string" ? outbox.manifestHash : "");
    const res = this.recordWorkerFinal(fresh.jobId, {
      fencingToken: outboxToken,
      status: status as "completed" | "needs_local" | "failed" | "cancelled" | "interrupted",
      resultPreview: typeof outbox.finalText === "string" ? outbox.finalText : "",
      resultJson,
      ...(typeof outbox.errorCode === "string" && outbox.errorCode ? { errorCode: outbox.errorCode } : {}),
      ...(typeof outbox.errorDetail === "string" && outbox.errorDetail ? { errorDetail: outbox.errorDetail } : {}),
      ...(remoteSessionId ? { remoteSessionId } : {}),
      ...(status === "needs_local" ? {
        deferredRequestIds: Array.isArray(outbox.deferredRequestIds) ? outbox.deferredRequestIds as readonly string[] : [],
        expectedCount: Number(outbox.expectedCount),
        manifestHash,
        bridgeManifest: outbox.bridgeManifest,
      } : {}),
    });
    return res.ok;
  }

  private recoverJobsWithoutEvidenceSync(
    jobs: readonly AvatarJobRecord[],
    nowMs: number,
    abandonedQuarantined: number,
  ): AvatarStartupRecoverySummary {
    let scanned = 0;
    let marked = 0;
    let retryable = 0;
    for (const job of jobs) {
      scanned += 1;
      const outbox = this.store.getJobDispatchOutbox(job.jobId);
      if (job.status === "dispatched" && outbox && (outbox.state === "queued" || outbox.state === "sent")) {
        retryable += 1;
        continue;
      }
      const res = this.markJobIndeterminateReview(job.jobId, { reason: "LOCAL_RESTART_EVIDENCE_UNAVAILABLE", nowMs });
      if (res.ok) marked += 1;
    }
    return {
      scanned, markedIndeterminate: marked, retryable, completed: 0, reattached: 0,
      indeterminateReview: marked, abandonedQuarantined, evidenceErrors: 0,
    };
  }

  private async recoverJobsWithEvidenceAsync(
    jobs: readonly AvatarJobRecord[],
    nowMs: number,
    abandonedQuarantined: number,
    reader: AvatarRemoteEvidenceReader | undefined,
    relayPoller: ((input: { job: AvatarJobRecord; endpoint: AvatarEndpointRecord }) => Promise<{ ok?: boolean; action?: string; status?: string; code?: string; message?: string }>) | null,
  ): Promise<AvatarStartupRecoverySummary> {
    let scanned = 0;
    let marked = 0;
    let retryable = 0;
    let completed = 0;
    let reattached = 0;
    let evidenceErrors = 0;
    const timeoutMs = this.config.recoveryEvidenceTimeoutMs;
    for (const job of jobs) {
      scanned += 1;
      const outbox = this.store.getJobDispatchOutbox(job.jobId);
      if (job.status === "dispatched" && outbox && (outbox.state === "queued" || outbox.state === "sent")) {
        retryable += 1;
        continue;
      }
      const freshJob = this.store.getJob(job.jobId) ?? job;
      const endpoint = this.store.getEndpoint(freshJob.endpointId);
      let outcome: "completed" | "reattached" | "review" = "review";
      let reason = "LOCAL_RESTART_EVIDENCE_UNAVAILABLE";
      if (endpoint) {
        try {
          if (reader) {
            const evidence = await this.withEvidenceTimeout(
              Promise.resolve().then(() => reader.readJobEvidence({ job: freshJob, endpoint })), timeoutMs,
            );
            const state = evidence && typeof evidence === "object" ? evidence.state : "unknown";
            if (state === "still_running") {
              let attached = true;
              if (freshJob.status === "dispatched" && evidence && evidence.claim && Number.isInteger(Number(evidence.claim.fencingToken))) {
                const claimed = this.claimJob(freshJob.jobId, {
                  fencingToken: Number(evidence.claim.fencingToken),
                  leaseOwner: String(evidence.claim.workerId ?? "recovered-worker").slice(0, 128),
                });
                attached = claimed.ok;
              }
              if (attached) outcome = "reattached";
              else reason = "RECOVERY_CLAIM_REJECTED";
            } else if (state === "terminal_result" && evidence && evidence.outbox) {
              const applied = this.applyRecoveredTerminalEvidence(freshJob, endpoint, evidence);
              if (applied) outcome = "completed";
              else reason = "RECOVERY_TERMINAL_EVIDENCE_INVALID";
            } else {
              reason = evidence && typeof evidence.reason === "string" && evidence.reason.length > 0
                ? evidence.reason.slice(0, 200) : `RECOVERY_EVIDENCE_${String(state).toUpperCase()}`;
            }
          } else if (relayPoller) {
            const poll = await this.withEvidenceTimeout(
              Promise.resolve().then(() => relayPoller({ job: freshJob, endpoint })), timeoutMs,
            );
            const after = this.store.getJob(freshJob.jobId) ?? freshJob;
            if (poll && poll.ok === true && poll.action === "finalized") {
              outcome = "completed";
            } else if (poll && poll.ok === true && (poll.action === "claimed" || poll.action === "finalizing")) {
              outcome = "reattached";
            } else if (poll && poll.ok === true && poll.action === "indeterminate") {
              reason = `RECOVERY_RELAY_INDETERMINATE:${poll.code ?? "result_unknown"}`.slice(0, 200);
            } else if (poll && poll.ok === true && after.status === "finalizing") {
              outcome = "reattached";
            } else {
              reason = `RECOVERY_RELAY_${String(poll?.code ?? poll?.action ?? "WAITING").toUpperCase()}`.slice(0, 200);
              evidenceErrors += 1;
            }
          }
        } catch (err) {
          evidenceErrors += 1;
          const code = (err as { code?: unknown } | null)?.code;
          reason = code === "EVIDENCE_QUERY_TIMEOUT" ? "RECOVERY_EVIDENCE_TIMEOUT" : "RECOVERY_EVIDENCE_QUERY_FAILED";
        }
      }
      if (outcome === "completed") {
        completed += 1;
        continue;
      }
      if (outcome === "reattached") {
        reattached += 1;
        continue;
      }
      const res = this.markJobIndeterminateReview(freshJob.jobId, { reason, nowMs });
      if (res.ok) marked += 1;
    }
    return {
      scanned, markedIndeterminate: marked, retryable, completed, reattached,
      indeterminateReview: marked, abandonedQuarantined, evidenceErrors,
    };
  }

  /**
   * Startup reconciliation (no auto-replay).
   *  - Jobs in indeterminate_review past the quarantine window become abandoned_quarantined.
   *  - Never-claimed dispatched jobs whose outbox is still queued/sent stay deliverable.
   *  - For claimed/running/finalizing jobs remote evidence is checked FIRST when a relay poller or
   *    an injected evidence reader exists: a terminal outbox is recovered through the normal final
   *    path (completed etc.); evidence of a live claim reattaches the job to the runtime poller;
   *    absent/unknown/contradictory evidence parks the job in indeterminate_review, releasing its
   *    write slots immediately. With no evidence source at all the review state is applied directly.
   * Returns a Promise only when asynchronous remote evidence has to be queried.
   */
  recoverOnStartup(options: { readonly nowMs?: number; readonly evidenceReader?: AvatarRemoteEvidenceReader } = {}):
    AvatarResult<AvatarStartupRecoverySummary> | Promise<AvatarResult<AvatarStartupRecoverySummary>> {
    const empty: AvatarStartupRecoverySummary = {
      scanned: 0, markedIndeterminate: 0, retryable: 0, completed: 0, reattached: 0,
      indeterminateReview: 0, abandonedQuarantined: 0, evidenceErrors: 0,
    };
    if (!this.config.enabled) return avatarOk(empty);
    const nowMs = Number.isFinite(Number(options?.nowMs)) ? Number(options.nowMs) : Date.parse(this.now());
    let abandonedQuarantined = 0;
    try {
      this.ensureLeaseFenceSchema();
      const swept = this.sweepIndeterminateReview(nowMs);
      if (swept.ok) abandonedQuarantined = swept.data.abandoned;
    } catch { /* sweep is retried on the next runner tick */ }
    let jobs: AvatarJobRecord[];
    try {
      jobs = this.store.listJobsByStatuses(["dispatched", "running", "finalizing"]);
    } catch (err) {
      return this.mapError(err);
    }
    const reader = options?.evidenceReader ?? this.evidenceReader;
    const relayPoller = this.relay && typeof (this.relay as unknown as { pollJob?: unknown }).pollJob === "function"
      ? (this.relay as unknown as { pollJob(input: { job: AvatarJobRecord; endpoint: AvatarEndpointRecord }): Promise<{ ok?: boolean; action?: string; status?: string; code?: string; message?: string }> }).pollJob.bind(this.relay)
      : null;
    if (reader || relayPoller) {
      return this.recoverJobsWithEvidenceAsync(jobs, nowMs, abandonedQuarantined, reader, relayPoller).then(
        (summary) => avatarOk(summary),
        (err) => this.mapError(err),
      );
    }
    try {
      return avatarOk(this.recoverJobsWithoutEvidenceSync(jobs, nowMs, abandonedQuarantined));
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
        // N3: finalizing means the worker's authoritative needs_local final was already received
        // and the host released the endpoint execution lease in that same transaction. Cancelling
        // before any terminal state therefore converges to cancelled ONLY when that worker-exit
        // evidence is present and the endpoint has no active lease/execution left; otherwise the
        // request is persisted and stays pendingCancellation (never a fake cancelled).
        if (job.status === "finalizing") {
          const endpoint = this.store.getEndpoint(job.endpointId);
          if (endpoint) {
            const confirmation = this.finalizingCancelConfirmationTx(job, endpoint, now);
            if (confirmation.ok) {
              const cancelled = this.cancelFinalizingJobTx(job, endpoint, now, traceId, confirmation.evidence, {
                actorKind: "bot", actorId: membership.botId, onBehalfOf: null,
                recordedBy: "tool:superfish_remote_avatar", delegationRef: caller.callId ?? null,
              });
              return avatarOk({
                job: avatarJobSummary(cancelled.job), cancelRequested: true,
                pendingCancellation: false, alreadyTerminal: false,
              });
            }
          }
        }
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
        // Running (or finalizing whose worker exit cannot yet be confirmed): persist the request;
        // worker confirmation finalizes running jobs, finalizing jobs converge in tryFinalize only
        // once the confirmed no-active-lease/execution condition holds.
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
    readonly bridgeRequests: readonly AvatarBridgeRequestView[];
    readonly pendingBridgeRequests: readonly AvatarBridgeRequestView[];
    readonly awaitingLocalBridgeRequests: readonly AvatarBridgeRequestView[];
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
    const ownJobIds = new Set(this.store.listJobsByMembership(membership.membershipId, 200)
      .filter((j) => j.localSessionUid === session.sessionUid).map((j) => j.jobId));
    const bridgeViews = this.store.listBridgeRequestsByMembership(membership.membershipId, 500)
      .filter((r) => ownJobIds.has(r.jobId) && (!targetJobId || r.jobId === targetJobId))
      .map((r) => this.bridgeRequestView(r));
    const pendingBridgeViews = bridgeViews.filter((r) => r.status === "pending");
    const awaitingLocalBridgeViews = pendingBridgeViews.filter((r) => r.requestKind !== "local_action");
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
      bridgeRequests: bridgeViews,
      pendingBridgeRequests: pendingBridgeViews,
      awaitingLocalBridgeRequests: awaitingLocalBridgeViews,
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

  // ── Phase1B deferred-only bridge: keys, grants, ingestion, finalization, Broker, resume ─────

  private ensureAnswerKeyRow(now: string): AvatarAnswerKeyRow {
    return this.answerKeys.ensureActiveKey(now);
  }

  /** Host-local key generation; returns only public material. Private key stays in avatarRoot/keys. */
  ensureAnswerKey(): AvatarResult<AvatarAnswerKeyPublicInfo> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    try {
      const now = this.now();
      const before = this.answerKeys.listRows().length;
      const row = this.answerKeys.ensureActiveKey(now);
      if (this.answerKeys.listRows().length > before) {
        const ev = this.storage.appendEvent({
          type: "avatar.answer_key.created",
          actor: { kind: "plugin", id: "avatar-service" },
          subject: { kind: "avatar_answer_key", id: row.keyId },
          payload: { keyId: row.keyId, algorithm: "ed25519", fingerprint: row.fingerprint },
          refs: [{ kind: "avatar_answer_key", id: row.keyId }],
          traceId: this.trace("avatar-answer-key"),
        });
        this.audit({
          actorKind: "plugin", actorId: "avatar-service", action: "avatar.answer_key.create",
          targetKind: "avatar_answer_key", targetId: row.keyId, decision: "allow",
          reason: `ed25519 fingerprint=${row.fingerprint}`, traceId: this.trace("avatar-answer-key"),
          eventId: ev.eventId, onBehalfOf: null, recordedBy: "service:avatar", delegationRef: null,
        });
      }
      return avatarOk(this.answerKeys.toPublic(row));
    } catch (err) {
      return this.mapError(err);
    }
  }

  getAnswerKeyTrustPins(): readonly { readonly keyId: string; readonly fingerprint: string; readonly status: string }[] {
    return this.answerKeys.listRows().map((k) => ({ keyId: k.keyId, fingerprint: k.fingerprint, status: k.status }));
  }

  getAnswerTrustStore(): { readonly keys: readonly { readonly keyId: string; readonly fingerprint: string; readonly publicKeyPem: string; readonly status: string; readonly graceUntil: string | null }[] } {
    // Trust-set semantics: only active keys and grace keys still inside their window are usable
    // pins. Revoked/expired-grace keys must never be provisioned to a station (a revoked pin
    // would otherwise poison the whole R2 preflight) and must never verify an answer/ACK.
    const nowMs = Date.parse(this.now());
    return {
      keys: this.answerKeys.listRows()
        .filter((k) => k.status === "active"
          || (k.status === "grace" && (!k.graceUntil || Date.parse(k.graceUntil) > nowMs)))
        .map((k) => ({
          keyId: k.keyId, fingerprint: k.fingerprint, publicKeyPem: k.publicKeyPem,
          status: k.status, graceUntil: k.graceUntil,
        })),
    };
  }

  /**
   * Owner-gated four-slot audit for the pre-bind station provisioning step. Bind/enable/pause
   * audits remain the state-change evidence; this records the privileged provisioning attempt or
   * outcome without mutating any endpoint row.
   */
  recordOwnerProvisionAudit(
    actor: AvatarOwnerAction,
    input: { readonly membershipId?: unknown; readonly nodeId?: unknown; readonly outcome?: unknown; readonly reason?: unknown },
  ): AvatarResult<{ readonly recorded: true }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const membershipId = typeof input?.membershipId === "string" ? input.membershipId.trim() : "";
    const nodeId = typeof input?.nodeId === "string" ? input.nodeId.trim() : "";
    if (!membershipId || !nodeId) return avatarErr("INVALID_ARGUMENT", "membershipId 与 nodeId 必填");
    const gate = this.ownerGate(actor, "avatar.endpoint.provision", "runtime_node", nodeId);
    if (!gate.ok) return gate.error;
    const decision: "allow" | "deny" = input?.outcome === "deny" ? "deny" : "allow";
    const detail = typeof input?.reason === "string" ? input.reason.trim().slice(0, 300) : "";
    this.audit({
      actorKind: gate.attr.actorKind, actorId: gate.attr.actorId,
      action: "avatar.endpoint.provision", targetKind: "runtime_node", targetId: nodeId,
      decision,
      reason: `membership=${membershipId} node=${nodeId}${detail ? ` ${detail}` : ""}`.slice(0, 500),
      traceId: this.trace("avatar-provision"), eventId: null,
      onBehalfOf: gate.attr.onBehalfOf, recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
    });
    return avatarOk({ recorded: true });
  }

  private mapBridgeError(err: unknown): AvatarError {
    if (err instanceof BridgeValidationError) return avatarErr(err.code as AvatarErrorCode, err.message);
    return this.mapError(err);
  }

  private ensureEndpointKeyTx(ep: AvatarEndpointRecord, now: string): { readonly endpoint: AvatarEndpointRecord; readonly key: AvatarAnswerKeyRow } {
    if (ep.answerKeyId) {
      const key = this.answerKeys.getRow(ep.answerKeyId);
      // Trust-set semantics: revoked keys and grace keys whose window has elapsed are unusable;
      // rotate to the current active key instead of signing with a key receivers must reject.
      const graceValid = key?.status === "grace" && (!key.graceUntil || Date.parse(key.graceUntil) > Date.parse(now));
      if (key && (key.status === "active" || graceValid) && existsSync(key.privateKeyFile)) return { endpoint: ep, key };
    }
    const key = this.answerKeys.ensureActiveKey(now);
    const updated = this.store.updateEndpointCas(ep.endpointId, ep.rowVersion, {
      answerKeyId: key.keyId,
      answerPublicKeyPem: key.publicKeyPem,
      answerKeyFingerprint: key.fingerprint,
      answerKeyProvisionedAt: ep.answerKeyProvisionedAt ?? now,
      updatedAt: now,
    });
    if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，answer key pin 失败");
    return { endpoint: updated, key };
  }

  private bridgeRequestView(req: AvatarBridgeRequestRecord): AvatarBridgeRequestView {
    const q = typeof req.requestJson.question === "string" ? req.requestJson.question : "";
    const refs = Array.isArray(req.requestJson.refs) ? req.requestJson.refs.map((x) => String(x)) : [];
    const ansText = req.answerJson && typeof req.answerJson.text === "string" ? req.answerJson.text : "";
    return {
      bridgeRequestId: req.bridgeRequestId,
      jobId: req.jobId,
      endpointId: req.endpointId,
      membershipId: req.membershipId,
      remoteSessionId: req.remoteSessionId,
      requestKind: req.requestKind,
      questionPreview: previewText(q, 600),
      refs,
      requestHash: req.requestHash,
      manifestHash: req.manifestHash,
      status: req.status,
      answerPreview: previewText(ansText, 800),
      answerHash: req.answerHash,
      answerVersion: req.answerVersion,
      resolutionKind: req.resolutionKind,
      resolvedBy: req.resolvedBy,
      resumeJobId: req.resumeJobId,
      resumeState: req.resumeState,
      retrySeq: req.retrySeq,
      retryOfRequestId: req.retryOfRequestId,
      confirmationRef: req.confirmationRef,
      createdAt: req.createdAt,
      answeredAt: req.answeredAt,
      expiresAt: req.expiresAt,
      orphanReason: req.orphanReason,
      ackWrittenAt: req.ackWrittenAt,
      rowVersion: req.rowVersion,
    };
  }

  private currentBridgeGrantTx(
    endpoint: AvatarEndpointRecord,
    job: AvatarJobRecord,
    now: string,
  ): { readonly ok: true; readonly grant: AvatarBridgeGrantRow; readonly member: ProjectMembershipView; readonly detail: ProjectDetailView }
    | { readonly ok: false; readonly error: AvatarError } {
    const member = this.storage.getProjectMembership(job.membershipId);
    if (!member || member.status !== "active") return { ok: false, error: avatarErr("ANSWER_GRANT_STALE", "成员席位已失效") };
    if (member.projectId !== job.projectId || member.botId !== job.botId) return { ok: false, error: avatarErr("ANSWER_GRANT_STALE", "成员席位身份已变化") };
    const detail = this.storage.getProjectDetail(member.projectId);
    if (!detail || detail.project.status !== "active") return { ok: false, error: avatarErr("ANSWER_GRANT_STALE", "项目未处于 active 状态") };
    const liveEndpoint = this.store.getEndpoint(endpoint.endpointId);
    if (!liveEndpoint || !liveEndpoint.enabled || liveEndpoint.avatarState === "retired" || liveEndpoint.avatarState === "paused"
      || liveEndpoint.avatarState === "offline" || liveEndpoint.avatarState === "error" || liveEndpoint.avatarState === "provisioning") {
      return { ok: false, error: avatarErr("ANSWER_GRANT_STALE", "endpoint 已暂停/退役/离线，授权失效") };
    }
    const policy = this.evaluateUse(member, "avatar.respond_bridge");
    if (!policy.allowed) return { ok: false, error: avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`) };
    const allowedKinds = [...AVATAR_BRIDGE_READONLY_KINDS].sort();
    const allowedJson = JSON.stringify(allowedKinds);
    const policies = this.storage.listPolicies().filter((p) =>
      p.capability === "avatar.use"
      && ((p.subjectKind === "bot" && p.subjectId === member.botId && p.scopeKind === "project" && p.scopeId === member.projectId)
        || (p.scopeKind === "project" && p.scopeId === member.projectId && p.subjectKind !== "bot")
        || (p.subjectId === member.botId && p.scopeKind === "global")));
    // Fingerprint excludes the moving expiry; expiry is enforced separately when reusing a grant.
    const sourceRefHash = computeGrantFingerprint({
      allowedKinds,
      subject: {
        endpointId: endpoint.endpointId, membershipId: member.membershipId,
        projectId: member.projectId, botId: member.botId,
      },
      policies,
      expiresAt: "",
    });
    const latest = this.store.getLatestBridgeGrant(endpoint.endpointId);
    const nowMs = Date.parse(now);
    if (latest && latest.status === "active" && latest.sourceRefHash === sourceRefHash
      && latest.allowedKindsJson === allowedJson && latest.membershipId === member.membershipId
      && latest.projectId === member.projectId && Date.parse(latest.expiresAt) > nowMs) {
      return { ok: true, grant: latest, member, detail };
    }
    const grantVersion = (latest?.grantVersion ?? 0) + 1;
    const row: AvatarBridgeGrantRow = {
      grantId: `avg_${createHash("sha256").update(`${endpoint.endpointId}:${grantVersion}`).digest("hex").slice(0, 48)}`,
      endpointId: endpoint.endpointId,
      membershipId: member.membershipId,
      projectId: member.projectId,
      grantVersion,
      allowedKindsJson: allowedJson,
      sourceRefHash,
      expiresAt: isoAfter(now, this.config.bridgeGrantTtlMs),
      status: "active",
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertBridgeGrant(row);
    return { ok: true, grant: row, member, detail };
  }

  private currentBridgeTarget(job: AvatarJobRecord, endpoint: AvatarEndpointRecord, detail: ProjectDetailView): {
    readonly targetId: string;
    readonly targetVersion: string;
    readonly targetHash: string;
  } {
    const goal = detail.goalDoc;
    const goalSnapshot = goal
      ? { docId: goal.docId, version: goal.version, contentHash: sha256Tag(typeof goal.content === "string" ? goal.content : "") }
      : null;
    const targetVersion = sha256Canonical({
      v: "avatar-bridge-target-v1",
      jobId: job.jobId,
      membershipId: job.membershipId,
      endpointId: endpoint.endpointId,
      idempotencyHash: job.idempotencyHash,
      parentJobId: job.parentJobId,
    });
    const targetHash = sha256Canonical({
      v: "avatar-bridge-target-state-v1",
      targetVersion,
      projectId: job.projectId,
      projectStatus: detail.project.status,
      goal: goalSnapshot,
      nodeId: endpoint.nodeId,
      workspaceDir: endpoint.workspaceDir,
      // Stable across ingest (job.remoteSessionId may still be null) -> needs_local (bound):
      // the endpoint session is already fixed before a bridged job can ask_local.
      remoteSessionId: job.remoteSessionId ?? endpoint.remoteSessionId,
      bindingIdempotencyKey: job.idempotencyKey,
    });
    return { targetId: job.jobId, targetVersion, targetHash };
  }

  private expirePendingRequestTx(req: AvatarBridgeRequestRecord, reason: string, now: string): boolean {
    if (req.status !== "pending") return false;
    const updated = this.store.updateBridgeRequestCas(req.bridgeRequestId, req.rowVersion, {
      status: "expired", orphanReason: reason.slice(0, 200),
    });
    if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge request 并发修改，expire 回滚");
    const traceId = this.trace("avatar-bridge-expire");
    this.storage.appendEvent({
      type: "avatar.bridge.request_expired",
      actor: { kind: "plugin", id: "avatar-relay" },
      subject: { kind: "avatar_bridge_request", id: req.bridgeRequestId },
      payload: { bridgeRequestId: req.bridgeRequestId, jobId: req.jobId, endpointId: req.endpointId, reason: reason.slice(0, 200) },
      refs: [
        { kind: "avatar_bridge_request", id: req.bridgeRequestId },
        { kind: "avatar_job", id: req.jobId },
        { kind: "avatar_endpoint", id: req.endpointId },
      ],
      traceId,
    });
    this.audit({
      actorKind: "plugin", actorId: "avatar-relay", action: "avatar.bridge.request_expired",
      targetKind: "avatar_bridge_request", targetId: req.bridgeRequestId, decision: "deny",
      reason: reason.slice(0, 500), traceId, onBehalfOf: null,
      recordedBy: "relay:avatar", delegationRef: req.jobId,
    });
    return true;
  }

  /** Called before Broker answers and during lifecycle sweeps. Does not create a child or outbox. */
  private applyBridgeBrokerTx(job: AvatarJobRecord, endpoint: AvatarEndpointRecord, now: string): void {
    const ids = new Set(job.deferredRequestIds ?? []);
    for (const req of this.store.listBridgeRequestsByJob(job.jobId)) {
      if (!ids.has(req.bridgeRequestId) || req.status !== "pending") continue;
      this.tryBrokerReplyTx(req, job, endpoint, now);
    }
  }

  private brokerDenyTx(req: AvatarBridgeRequestRecord, job: AvatarJobRecord, reason: string, answerJson: Record<string, unknown>, now: string, traceId: string): void {
    const updated = this.store.updateBridgeRequestCas(req.bridgeRequestId, req.rowVersion, {
      status: "denied", resolutionKind: "deny", resolvedBy: "policy", answeredAt: now,
      answerJson, answerHash: sha256Canonical(answerJson), orphanReason: reason.slice(0, 200),
    });
    if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge request 并发修改，broker deny 回滚");
    this.storage.appendEvent({
      type: "avatar.bridge.denied",
      actor: { kind: "plugin", id: "context-broker" },
      subject: { kind: "avatar_bridge_request", id: req.bridgeRequestId },
      payload: { bridgeRequestId: req.bridgeRequestId, jobId: req.jobId, endpointId: req.endpointId, reason: reason.slice(0, 200), resolutionKind: "deny" },
      refs: [
        { kind: "avatar_bridge_request", id: req.bridgeRequestId },
        { kind: "avatar_job", id: req.jobId },
        { kind: "avatar_endpoint", id: req.endpointId },
      ],
      traceId,
      causeEventId: job.lastEventId,
    });
    this.audit({
      actorKind: "plugin", actorId: "context-broker", action: "avatar.bridge.deny",
      targetKind: "avatar_bridge_request", targetId: req.bridgeRequestId, decision: "deny",
      reason: reason.slice(0, 500), traceId, onBehalfOf: null,
      recordedBy: "relay:avatar", delegationRef: req.jobId,
    });
  }

  private brokerReplyTx(req: AvatarBridgeRequestRecord, job: AvatarJobRecord, answerJson: Record<string, unknown>, now: string, traceId: string): void {
    const hash = sha256Canonical({ v: "avatar-bridge-broker-reply-v1", bridgeRequestId: req.bridgeRequestId, answer: answerJson });
    const updated = this.store.updateBridgeRequestCas(req.bridgeRequestId, req.rowVersion, {
      status: "answered", resolutionKind: "broker_reply", resolvedBy: "context_broker", answeredAt: now,
      answerJson, answerHash: hash,
    });
    if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge request 并发修改，broker reply 回滚");
    const ev = this.storage.appendEvent({
      type: "avatar.bridge.broker_replied",
      actor: { kind: "plugin", id: "context-broker" },
      subject: { kind: "avatar_bridge_request", id: req.bridgeRequestId },
      payload: { bridgeRequestId: req.bridgeRequestId, jobId: req.jobId, endpointId: req.endpointId, kind: req.requestKind, answerHash: hash, resolutionKind: "broker_reply" },
      refs: [
        { kind: "avatar_bridge_request", id: req.bridgeRequestId },
        { kind: "avatar_job", id: req.jobId },
        { kind: "avatar_endpoint", id: req.endpointId },
      ],
      traceId,
      causeEventId: job.lastEventId,
    });
    this.audit({
      actorKind: "plugin", actorId: "context-broker", action: "avatar.bridge.broker_reply",
      targetKind: "avatar_bridge_request", targetId: req.bridgeRequestId, decision: "allow",
      reason: `kind=${req.requestKind} answerHash=${hash}`, traceId, eventId: ev.eventId,
      onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: req.jobId,
    });
  }

  private tryBrokerReplyTx(req: AvatarBridgeRequestRecord, job: AvatarJobRecord, endpoint: AvatarEndpointRecord, now: string): void {
    const traceId = this.trace("avatar-broker");
    if (req.requestKind === "local_action") {
      this.brokerDenyTx(req, job, "local_action is not allowed in Phase1B", {
        text: "本地动作不在只读 Broker 授权范围；未执行任何本地写操作。",
        decision: "deny",
      }, now, traceId);
      return;
    }
    if (req.requestKind === "clarify") return;

    // Current grant/membership/project/endpoint revalidation happens on every Broker turn.
    const grantNow = this.currentBridgeGrantTx(endpoint, job, now);
    if (!grantNow.ok) { this.expirePendingRequestTx(req, `GRANT_REVOKED:${grantNow.error.code}`, now); return; }
    const grant = this.store.getBridgeRequest(req.bridgeRequestId);
    if (!grant) return;
    if (!req.grantId || req.grantVersion === null || grantNow.grant.grantId !== req.grantId || grantNow.grant.grantVersion !== req.grantVersion) {
      this.expirePendingRequestTx(req, "GRANT_VERSION_CHANGED", now);
      return;
    }
    const member = grantNow.member;
    const detail = grantNow.detail;
    const question = typeof req.requestJson.question === "string" ? req.requestJson.question : "";
    const refs = Array.isArray(req.requestJson.refs) ? req.requestJson.refs.map(String) : [];
    const maxBytes = 16 * 1024;
    const base = {
      kind: req.requestKind,
      answeredBy: "context_broker",
      answerId: `abr_${req.bridgeRequestId}`,
      refs,
      expiresAt: req.expiresAt,
      redactions: 0,
    };
    const finish = (payload: Record<string, unknown>) => {
      const text = JSON.stringify(payload);
      if (Buffer.byteLength(text, "utf8") > maxBytes) return; // too large for a short auto reply; stays pending
      this.brokerReplyTx(req, job, { ...base, ...payload, contentHash: sha256Canonical(payload) }, now, traceId);
    };

    if (req.requestKind === "project_context.read") {
      const allowedRefs = new Set(["project_goal", "current", "project", member.projectId, detail.project.key]);
      if (refs.some((r) => !allowedRefs.has(r))) return;
      const goal = detail.goalDoc;
      const rawGoal = goal && typeof goal.content === "string" ? goal.content : "";
      const redacted = redactCorpusText(rawGoal.slice(0, 1200), 0);
      finish({
        project: { id: detail.project.projectId, key: detail.project.key, name: detail.project.name, status: detail.project.status },
        goal: goal ? {
          docId: goal.docId, title: redactMetaString(goal.title ?? "", 160), version: goal.version,
          excerpt: redacted.storedText, contentHash: sha256Tag(rawGoal),
        } : null,
        redactions: redacted.redactedCount,
        note: "只读项目目标摘要；未包含会话历史、凭据或其他项目资料。",
      });
      return;
    }

    if (req.requestKind === "status.read") {
      const jobs = this.store.listJobsByEndpoint(endpoint.endpointId).slice(-12).map((j) => ({
        jobId: j.jobId, status: j.status, triggerKind: j.triggerKind, taskOrdinal: j.taskOrdinal,
        parentJobId: j.parentJobId, errorCode: j.errorCode || null,
        resultPreview: previewText(j.resultPreview, 280), startedAt: j.startedAt, finishedAt: j.finishedAt,
        updatedAt: j.updatedAt,
      }));
      finish({
        endpoint: { endpointId: endpoint.endpointId, state: endpoint.avatarState, enabled: endpoint.enabled, sessionBound: Boolean(endpoint.remoteSessionId) },
        currentJob: { jobId: job.jobId, status: job.status, progress: job.status === "running" ? "running" : job.status },
        jobs,
      });
      return;
    }

    if (req.requestKind === "role_memory.search") {
      const allowedProjectIds = new Set([member.projectId, detail.project.key, `project:${member.projectId}`]);
      const allowedBotIds = new Set([member.botId, `bot:${member.botId}`]);
      const allowedRoleIds = new Set<string>([member.role, `role:${member.role}`, `role:${member.botId}`, member.botId]);
      if (member.streamId) { allowedRoleIds.add(member.streamId); allowedRoleIds.add(`stream:${member.streamId}`); }
      const requestedIds: string[] = [];
      let unknownRef = false;
      for (const ref of refs) {
        if (ref.startsWith("memory:")) requestedIds.push(ref.slice("memory:".length));
        else if (ref === "scope:project" || ref === "scope:bot" || ref === "scope:role") { /* scope filter hint */ }
        else if (ref.startsWith("scope:")) unknownRef = true;
      }
      if (unknownRef) return;
      const tokens = question.toLowerCase().split(/[\s,，。.;；:：/\\()（）\[\]【】]+/).filter((t) => t.length >= 2).slice(0, 12);
      const rows: Record<string, unknown>[] = [];
      const seen = new Set<string>();
      const collect = (scopeKind: "project" | "role" | "bot") => {
        const list = this.storage.listMemories({ scopeKind, aiVisibleOnly: true, limit: 200 });
        for (const mem of list) {
          if (seen.has(mem.entryId)) continue;
          if (mem.status !== "active" || !mem.aiVisible) continue;
          if (mem.visibility !== "scope" && mem.visibility !== "shared") continue;
          const allowed = scopeKind === "project" ? allowedProjectIds.has(mem.scopeId)
            : scopeKind === "bot" ? allowedBotIds.has(mem.scopeId) : allowedRoleIds.has(mem.scopeId);
          if (!allowed) continue;
          if (requestedIds.length > 0 && !requestedIds.includes(mem.entryId)) continue;
          const hay = `${mem.title}\n${mem.body}`.toLowerCase();
          if (tokens.length > 0 && !tokens.some((t) => hay.includes(t))) continue;
          const red = redactCorpusText(mem.body.slice(0, 400), 0);
          seen.add(mem.entryId);
          rows.push({
            entryId: mem.entryId, scopeKind: mem.scopeKind, scopeId: mem.scopeId,
            title: redactMetaString(mem.title, 160), excerpt: red.storedText,
            redactions: red.redactedCount, contentHash: mem.contentHash, updatedAt: mem.updatedAt,
          });
          if (rows.length >= 5) break;
        }
      };
      collect("project"); if (rows.length < 5) collect("role"); if (rows.length < 5) collect("bot");
      if (requestedIds.length > 0 && rows.length === 0) {
        // Explicit memory id outside the current authorized scope/visibility is denied, not silently empty.
        const foundAnywhere = requestedIds.some((id) => {
          const m = this.storage.getMemoryDetail(id);
          return Boolean(m);
        });
        if (foundAnywhere) { this.brokerDenyTx(req, job, "memory id is not in this member's authorized scopes", { text: "所请求的记忆不在当前成员可读的项目/角色/BOT 范围内。", decision: "deny" }, now, traceId); return; }
      }
      finish({ matches: rows, total: rows.length, note: "确定性只读子串匹配；未生成新结论、未跨项目/角色。" });
      return;
    }

    if (req.requestKind === "file.read") {
      let rawPath = "";
      for (const ref of refs) {
        if (ref.startsWith("file:")) rawPath = ref.slice(5);
        else if (ref.startsWith("path:")) rawPath = ref.slice(5);
      }
      if (!rawPath && refs.length === 0 && question.trim().length > 0 && !/\s/.test(question.trim())) rawPath = question.trim();
      if (!rawPath) return; // natural-language question needs local judgement
      const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
      let segments: string[];
      try { segments = validateAvatarArtifactPath(normalized); } catch {
        this.brokerDenyTx(req, job, "unsafe or credential-like file path", { text: "文件路径不在任务已授权白名单内。", decision: "deny" }, now, traceId);
        return;
      }
      const path = segments.join("/");
      const bundle = job.contextBundle as unknown as AvatarContextBundleV1;
      const input = Array.isArray(bundle.inputFiles) ? bundle.inputFiles.find((f) => f.path === path) : undefined;
      if (!input) {
        this.brokerDenyTx(req, job, "file is not in this job's authorized input manifest", { text: "该文件未包含在本任务 ContextBundle 已授权输入中。", decision: "deny" }, now, traceId);
        return;
      }
      const localFile = join(this.config.avatarRoot, "inputs", endpoint.endpointId, job.jobId, "files", ...path.split("/"));
      let buf: Buffer;
      try {
        const rootDir = join(this.config.avatarRoot, "inputs", endpoint.endpointId, job.jobId, "files");
        if (!isInsideRoot(rootDir, localFile) || !existsSync(localFile)) return;
        buf = readFileSync(localFile);
      } catch { return; }
      if (buf.length !== input.bytes || sha256Tag(buf) !== input.sha256) return;
      const red = redactCorpusText(buf.toString("utf8").slice(0, 8192), 0);
      finish({
        path, sha256: input.sha256, bytes: input.bytes, contentMode: "authorized_text",
        text: red.storedText, redactions: red.redactedCount, fullTextTruncated: buf.length > 8192,
      });
      return;
    }
    // Unknown/unsupported request kinds stay pending for explicit local handling.
  }

  // helper imports readFileSync lazily (fs is already imported in this module via avatars).
  private applyBridgeDeadlineTick(nowMs: number): { readonly expired: number; readonly needsLocal: number; readonly failed: number } {
    let expired = 0; let needsLocal = 0; let failed = 0;
    const now = new Date(nowMs).toISOString();
    for (const job of this.store.listJobsByStatuses(["finalizing"])) {
      try {
        const res = this.store.runInTx(() => {
          const fresh = this.store.getJob(job.jobId);
          if (!fresh || fresh.status !== "finalizing") return { status: fresh?.status ?? "missing" };
          const ep = this.store.getEndpoint(fresh.endpointId);
          if (!ep) return { status: "failed" };
          const out = this.tryFinalizeBridgeJobTx(fresh, ep, now, this.trace("avatar-bridge-finalize"));
          return out;
        });
        if (res.status === "needs_local") needsLocal += 1;
        else if (res.status === "failed") failed += 1;
        else if (res.status === "expired") expired += 1;
      } catch { /* next tick retries deterministically */ }
    }
    return { expired, needsLocal, failed };
  }

  /**
   * Wall-clock lifecycle sweep: finalizing deadlines + orphan/revoked pending requests. Called by
   * the runtime runner on every tick, independently of any client connection.
   */
  applyBridgeLifecycle(nowMs?: number): AvatarResult<{ readonly expired: number; readonly needsLocal: number; readonly failed: number }> {
    if (!this.config.enabled) return avatarOk({ expired: 0, needsLocal: 0, failed: 0 });
    const nowClock = nowMs ?? Date.parse(this.now());
    try { this.sweepIndeterminateReview(nowClock); } catch { /* retried next tick */ }
    const now = new Date(nowClock).toISOString();
    let expired = 0;
    const deadline = this.applyBridgeDeadlineTick(nowClock);
    try {
      for (const req of this.store.listBridgeRequests({ statuses: ["pending"], limit: 2000 })) {
        const job = this.store.getJob(req.jobId);
        const ep = this.store.getEndpoint(req.endpointId);
        const member = this.storage.getProjectMembership(req.membershipId);
        const detail = member ? this.storage.getProjectDetail(member.projectId) : null;
        let reason = "";
        if (!job || !ep || !member || !detail) reason = "BINDING_MISSING";
        else if (Date.parse(req.expiresAt) <= nowClock) reason = "EXPIRES_AT";
        else if (job.status === "finalizing" || job.status === "needs_local") {
          if (!(job.deferredRequestIds ?? []).includes(req.bridgeRequestId)) reason = "NOT_IN_FINAL_MANIFEST";
        } else if (["completed", "failed", "cancelled", "interrupted", "indeterminate"].includes(job.status)) reason = `JOB_${job.status.toUpperCase()}_ORPHAN`;
        else if (job.status === "queued" || job.status === "dispatched") reason = "JOB_NOT_RUNNING_ORPHAN";
        if (!reason && job && ep && member && detail) {
          if (!ep.enabled || ["retired", "paused", "offline", "error", "provisioning"].includes(ep.avatarState)) reason = "ENDPOINT_INACTIVE";
          else if (member.status !== "active") reason = "MEMBERSHIP_INACTIVE";
          else if (detail.project.status !== "active") reason = "PROJECT_INACTIVE";
          else {
            const grantNow = this.currentBridgeGrantTx(ep, job, now);
            if (!grantNow.ok) reason = `GRANT_REVOKED:${grantNow.error.code}`;
            else if (req.grantId && (req.grantId !== grantNow.grant.grantId || req.grantVersion !== grantNow.grant.grantVersion)) {
              reason = "GRANT_VERSION_CHANGED";
            }
          }
        }
        if (reason) {
          const did = this.store.runInTx(() => {
            const fresh = this.store.getBridgeRequest(req.bridgeRequestId);
            return fresh ? this.expirePendingRequestTx(fresh, reason, now) : false;
          });
          if (did) expired += 1;
        }
      }
    } catch { /* next tick retries */ }
    return avatarOk({ expired: expired + deadline.expired, needsLocal: deadline.needsLocal, failed: deadline.failed });
  }

  /**
   * Idempotently ingests one untrusted remote bridge request. Request content is never trusted for
   * authorization: endpoint/job/membership/session binding and active grant are resolved locally.
   * The returned ACK is an ingest receipt only and is signed with the endpoint's pinned answer key.
   */
  ingestBridgeRequest(
    endpointId: string,
    rawRequest: unknown,
    meta: { readonly requestId?: string } = {},
  ): AvatarResult<{
    readonly request: AvatarBridgeRequestRecord;
    readonly duplicate: boolean;
    readonly created: boolean;
    readonly ack: AvatarIngestAckV1;
    readonly ackJson: Record<string, unknown>;
  }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用");
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const endpoint = this.store.getEndpoint(endpointId);
        if (!endpoint) return avatarErr("ENDPOINT_NOT_FOUND", "endpoint 不存在");
        let req: AvatarBridgeRequestFileV1;
        try {
          req = validateAvatarBridgeRequestFile(rawRequest, {
            endpointId, ...(meta.requestId ? { requestId: meta.requestId } : {}),
          });
        } catch (err) {
          return this.mapBridgeError(err);
        }
        const job = this.store.getJob(req.jobId);
        if (!job) return avatarErr("JOB_NOT_FOUND", "bridge request 绑定的 job 不存在");
        const mismatch = (code: AvatarErrorCode, message: string) => {
          const traceId = this.trace("avatar-bridge-ingest");
          this.audit({
            actorKind: "plugin", actorId: "avatar-relay", action: "avatar.bridge.ingest",
            targetKind: "avatar_bridge_request", targetId: req.requestId, decision: "deny",
            reason: `${code}: ${message}`, traceId, onBehalfOf: null,
            recordedBy: "relay:avatar", delegationRef: req.jobId,
          });
          return avatarErr(code, message);
        };
        if (job.endpointId !== endpoint.endpointId || job.membershipId !== endpoint.membershipId
          || job.projectId !== endpoint.projectId || job.botId !== endpoint.botId) {
          return mismatch("BRIDGE_IDENTITY_MISMATCH", "request 的 job 与 endpoint 归属不一致");
        }
        const expectedSession = job.remoteSessionId ?? endpoint.remoteSessionId;
        if (expectedSession && req.remoteSessionId !== expectedSession) {
          return mismatch("BRIDGE_IDENTITY_MISMATCH", "request.remoteSessionId 与 endpoint/job 已绑定会话不一致");
        }
        const byId = this.store.getBridgeRequest(req.requestId);
        const byNonce = this.store.getBridgeRequestByNonce(endpoint.endpointId, req.nonce);
        const bySeq = this.store.getBridgeRequestBySeq(req.jobId, req.seq);
        const sameRequest = (r: AvatarBridgeRequestRecord) => r.bridgeRequestId === req.requestId
          && r.requestHash === req.requestHash && r.jobId === req.jobId && r.endpointId === endpoint.endpointId
          && r.requestNonce === req.nonce && r.requestRemoteSeq === req.seq;
        const existing = byId ?? byNonce ?? bySeq;
        if (existing) {
          if (sameRequest(existing)) {
            const ack = existing.ackJson as unknown as AvatarIngestAckV1 | null;
            if (!ack || typeof ack.signature !== "string") return mismatch("REPLAY_MISMATCH", "既有 request 缺少持久 ACK，无法安全重放");
            return avatarOk({
              request: existing, duplicate: true, created: false, ack,
              ackJson: existing.ackJson ?? {},
            });
          }
          return mismatch("REPLAY_MISMATCH", "requestId/nonce/seq 已被不同请求占用；异 hash 不摄入、不写 ACK");
        }
        const jobRequests = this.store.listBridgeRequestsByJob(job.jobId);
        if (jobRequests.length >= this.config.bridgeMaxRequestsPerJob) {
          return avatarErr("BRIDGE_REQUEST_INVALID", `单 job bridge 请求数已达上限 ${this.config.bridgeMaxRequestsPerJob}`);
        }
        const nowMs = Date.parse(now);
        const expMs = Date.parse(req.expiresAt);
        const listed = (job.deferredRequestIds ?? []).includes(req.requestId);
        let status: AvatarBridgeRequestRecord["status"] = "pending";
        let orphanReason = "";
        if (job.status === "queued") { status = "expired"; orphanReason = "JOB_NOT_CLAIMED"; }
        else if (job.status === "finalizing") {
          if (!listed) { status = "expired"; orphanReason = "NOT_IN_FINAL_MANIFEST"; }
          else if (job.finalizingDeadlineAt && nowMs >= Date.parse(job.finalizingDeadlineAt)) {
            // N2: a post-deadline last item is a late receipt only; it can never be pending or
            // turn the finalizing job into needs_local. The next lifecycle/CAS fails the job.
            status = "expired"; orphanReason = "BRIDGE_INGEST_DEADLINE";
          }
          else if (expMs <= nowMs) { status = "expired"; orphanReason = "EXPIRES_AT"; }
        } else if (job.status === "needs_local") {
          status = "expired"; orphanReason = listed ? "LATE_AFTER_NEEDS_LOCAL" : "NOT_IN_FINAL_MANIFEST";
        } else if (["completed", "failed", "cancelled", "interrupted", "indeterminate"].includes(job.status)) {
          status = "expired"; orphanReason = `JOB_${job.status.toUpperCase()}`;
        } else if (expMs <= nowMs) { status = "expired"; orphanReason = "EXPIRES_AT"; }

        let grantFields: {
          readonly grantId: string; readonly grantVersion: number; readonly targetVersion: string; readonly targetHash: string;
        } | null = null;
        const grantNow = this.currentBridgeGrantTx(endpoint, job, now);
        if (grantNow.ok) {
          const target = this.currentBridgeTarget(job, endpoint, grantNow.detail);
          grantFields = {
            grantId: grantNow.grant.grantId, grantVersion: grantNow.grant.grantVersion,
            targetVersion: target.targetVersion, targetHash: target.targetHash,
          };
        } else if (status === "pending") {
          status = "expired";
          orphanReason = `GRANT_UNAVAILABLE:${grantNow.error.code}`;
        }

        const keyed = this.ensureEndpointKeyTx(this.store.getEndpoint(endpoint.endpointId) ?? endpoint, now);
        const key = keyed.key;
        const ackBase = buildAvatarIngestAck(req, now);
        let signedAck: AvatarIngestAckV1;
        try {
          signedAck = signAvatarIngestAck(ackBase, key.keyId, this.answerKeys.loadPrivateKey(key.keyId));
          validateAvatarIngestAck(signedAck, req, [{
            keyId: key.keyId, fingerprint: key.fingerprint, publicKeyPem: key.publicKeyPem, status: key.status, graceUntil: key.graceUntil,
          }]);
        } catch (err) {
          return this.mapBridgeError(err);
        }
        const ackSha = sha256Tag(canonicalJson(signedAck));
        const row: AvatarBridgeRequestRecord = {
          bridgeRequestId: req.requestId,
          requestNonce: req.nonce,
          requestRemoteSeq: req.seq,
          jobId: job.jobId,
          endpointId: endpoint.endpointId,
          remoteSessionId: req.remoteSessionId,
          membershipId: job.membershipId,
          requestKind: req.kind,
          requestJson: { ...req } as unknown as Record<string, unknown>,
          requestHash: req.requestHash,
          manifestHash: typeof req.manifestHash === "string" ? req.manifestHash : null,
          status,
          answerJson: null,
          answerHash: null,
          answerVersion: 0,
          resolutionKind: null,
          resolvedBy: null,
          deferredJobId: job.jobId,
          resumeJobId: null,
          resumeState: "none",
          retrySeq: 0,
          parentBridgeRequestId: null,
          retryOfRequestId: null,
          confirmationRef: null,
          grantId: grantFields?.grantId ?? null,
          grantVersion: grantFields?.grantVersion ?? null,
          targetVersion: grantFields?.targetVersion ?? null,
          targetHash: grantFields?.targetHash ?? null,
          createdAt: now,
          answeredAt: null,
          expiresAt: req.expiresAt,
          consumedAt: null,
          attempts: 0,
          answerSignature: null,
          ackJson: signedAck as unknown as Record<string, unknown>,
          ackSha256: ackSha,
          ackWrittenAt: null,
          ackAttempts: 0,
          orphanReason,
          rowVersion: 1,
        };
        this.store.insertBridgeRequest(row);
        const epFresh = this.store.getEndpoint(endpoint.endpointId);
        if (epFresh) {
          const ep2 = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
            bridgeCursor: epFresh.bridgeCursor + 1, updatedAt: now,
          });
          if (!ep2) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint bridge_cursor 并发修改，摄入回滚");
        }
        const traceId = this.trace("avatar-bridge-ingest");
        const ev = this.storage.appendEvent({
          type: status === "pending" ? "avatar.bridge.request.ingested" : "avatar.bridge.request_ingested_expired",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_bridge_request", id: req.requestId },
          payload: {
            bridgeRequestId: req.requestId, jobId: job.jobId, endpointId: endpoint.endpointId,
            seq: req.seq, kind: req.kind, requestHash: req.requestHash, status,
            orphanReason, ackSha256: ackSha, ackKeyId: key.keyId,
          },
          refs: [
            { kind: "avatar_bridge_request", id: req.requestId },
            { kind: "avatar_job", id: job.jobId },
            { kind: "avatar_endpoint", id: endpoint.endpointId },
          ],
          traceId,
          causeEventId: job.lastEventId,
        });
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.bridge.ingest",
          targetKind: "avatar_bridge_request", targetId: req.requestId, decision: "allow",
          reason: `job=${job.jobId} seq=${req.seq} kind=${req.kind} hash=${req.requestHash} status=${status}`,
          traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: job.jobId,
        });
        return avatarOk({
          request: this.store.getBridgeRequest(req.requestId) ?? row, duplicate: false, created: true,
          ack: signedAck, ackJson: signedAck as unknown as Record<string, unknown>,
        });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  markBridgeAckWritten(bridgeRequestId: string, ackSha256: string): AvatarResult<{ readonly request: AvatarBridgeRequestRecord; readonly idempotent: boolean }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const req = this.store.getBridgeRequest(bridgeRequestId);
        if (!req) return avatarErr("ANSWER_NOT_REQUESTED", "bridge request 不存在");
        if (!req.ackJson) return avatarErr("BRIDGE_ACK_WRITE_FAILED", "request 没有持久 ACK");
        const actual = sha256Tag(canonicalJson(req.ackJson));
        if (actual !== ackSha256) return avatarErr("REPLAY_MISMATCH", "ACK 内容 SHA256 不一致");
        if (req.ackWrittenAt) return avatarOk({ request: req, idempotent: true });
        const updated = this.store.updateBridgeRequestCas(req.bridgeRequestId, req.rowVersion, {
          ackWrittenAt: now, ackAttempts: req.ackAttempts + 1,
        });
        if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge request 并发修改，ACK 状态回滚");
        const traceId = this.trace("avatar-bridge-ack");
        this.storage.appendEvent({
          type: "avatar.bridge.ack_written",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_bridge_request", id: req.bridgeRequestId },
          payload: { bridgeRequestId: req.bridgeRequestId, jobId: req.jobId, endpointId: req.endpointId, ackSha256 },
          refs: [
            { kind: "avatar_bridge_request", id: req.bridgeRequestId },
            { kind: "avatar_job", id: req.jobId },
            { kind: "avatar_endpoint", id: req.endpointId },
          ],
          traceId,
        });
        this.audit({
          actorKind: "plugin", actorId: "avatar-relay", action: "avatar.bridge.ack_write",
          targetKind: "avatar_bridge_request", targetId: req.bridgeRequestId, decision: "allow",
          reason: `ackSha256=${ackSha256}`, traceId, onBehalfOf: null,
          recordedBy: "relay:avatar", delegationRef: req.jobId,
        });
        return avatarOk({ request: updated, idempotent: false });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  recordBridgeAckFailure(bridgeRequestId: string, errorText: string): AvatarResult<{ readonly request: AvatarBridgeRequestRecord }> {
    const now = this.now();
    try {
      return this.store.runInTx(() => {
        const req = this.store.getBridgeRequest(bridgeRequestId);
        if (!req) return avatarErr("ANSWER_NOT_REQUESTED", "bridge request 不存在");
        const updated = this.store.updateBridgeRequestCas(req.bridgeRequestId, req.rowVersion, {
          ackAttempts: req.ackAttempts + 1, orphanReason: req.orphanReason || `ACK_PENDING:${errorText.slice(0, 80)}`,
        });
        if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge ACK 状态并发修改");
        return avatarOk({ request: updated });
      });
    } catch (err) {
      return this.mapError(err);
    }
  }

  getJobForRuntime(jobId: string): AvatarJobRecord | null {
    return this.store.getJob(jobId);
  }

  getBridgeRequestForRuntime(bridgeRequestId: string): AvatarBridgeRequestRecord | null {
    return this.store.getBridgeRequest(bridgeRequestId);
  }

  getBridgeLaneStateForRuntime(endpointId: string): AvatarBridgeLaneStateRow | null {
    return this.store.getBridgeLaneState(endpointId);
  }

  /** Read-only snapshot used by Relay's weighted round-robin bridge lane. */
  listBridgeLaneWork(): {
    readonly items: readonly {
      readonly endpoint: AvatarEndpointRecord;
      readonly finalizingJobIds: readonly string[];
      readonly activeJobIds: readonly string[];
      readonly pendingAckRequestIds: readonly string[];
    }[];
  } {
    const items = [];
    for (const endpoint of this.store.listEndpoints()) {
      if (endpoint.avatarState === "retired") continue;
      const jobs = this.store.listJobsByEndpoint(endpoint.endpointId);
      const finalizingJobIds = jobs.filter((j) => j.status === "finalizing")
        .sort((a, b) => (a.finalizingDeadlineAt ?? "").localeCompare(b.finalizingDeadlineAt ?? "") || a.jobId.localeCompare(b.jobId))
        .map((j) => j.jobId);
      const activeJobIds = jobs.filter((j) => j.status === "dispatched" || j.status === "running").map((j) => j.jobId);
      const pendingAckRequestIds = this.store.listBridgeRequestsByEndpoint(endpoint.endpointId, 1000)
        .filter((r) => r.ackJson !== null && r.ackWrittenAt === null)
        .slice(0, 64).map((r) => r.bridgeRequestId);
      if (finalizingJobIds.length > 0 || activeJobIds.length > 0 || pendingAckRequestIds.length > 0) {
        items.push({ endpoint, finalizingJobIds, activeJobIds, pendingAckRequestIds });
      }
    }
    return { items };
  }

  recordBridgeLaneOutcome(
    endpointId: string,
    input: { readonly ok: boolean; readonly error?: string; readonly ingested?: number; readonly acked?: number; readonly nowMs?: number },
  ): AvatarResult<{ readonly state: AvatarBridgeLaneStateRow }> {
    if (!this.config.enabled) return avatarOk({ state: {
      endpointId, lastPollAt: null, nextEligibleAt: null, consecutiveFailures: 0, totalPolls: 0,
      totalIngested: 0, totalAcks: 0, lastError: "", updatedAt: this.now(),
    } });
    const nowMs = input.nowMs ?? Date.parse(this.now());
    const now = new Date(nowMs).toISOString();
    try {
      const prev = this.store.getBridgeLaneState(endpointId);
      const failures = input.ok ? 0 : Math.min(20, (prev?.consecutiveFailures ?? 0) + 1);
      const backoffMs = input.ok ? 0 : Math.min(30_000, 250 * (2 ** Math.min(7, Math.max(0, failures - 1))));
      const next: AvatarBridgeLaneStateRow = {
        endpointId,
        lastPollAt: now,
        nextEligibleAt: backoffMs > 0 ? new Date(nowMs + backoffMs).toISOString() : null,
        consecutiveFailures: failures,
        totalPolls: (prev?.totalPolls ?? 0) + 1,
        totalIngested: (prev?.totalIngested ?? 0) + Math.max(0, input.ingested ?? 0),
        totalAcks: (prev?.totalAcks ?? 0) + Math.max(0, input.acked ?? 0),
        lastError: input.ok ? "" : (input.error ?? "LANE_ERROR").slice(0, 300),
        updatedAt: now,
      };
      this.store.upsertBridgeLaneState(next);
      return avatarOk({ state: next });
    } catch (err) {
      return this.mapError(err);
    }
  }

  private computeWorkerFinalClaimHash(jobId: string, input: {
    readonly status: string;
    readonly manifestHash?: string;
    readonly deferredRequestIds?: readonly string[];
    readonly remoteSessionId?: string;
    readonly resultPreview?: string;
    readonly errorCode?: string;
  }): string {
    return sha256Canonical({
      v: "avatar-worker-final-claim-v1",
      jobId,
      status: input.status,
      manifestHash: input.manifestHash ?? null,
      deferredRequestIds: input.deferredRequestIds ?? null,
      remoteSessionId: input.remoteSessionId ?? null,
      resultPreviewHash: sha256Tag(input.resultPreview ?? ""),
      errorCode: input.errorCode ?? "",
    });
  }

  private failBridgeJobTx(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    code: string,
    detail: string,
    now: string,
    traceId: string,
  ): { readonly status: "failed"; readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord } {
    const errorCode = redactMetaString(code.slice(0, 64), 64) || "BRIDGE_MANIFEST_MISMATCH";
    const errorDetail = redactMetaString(detail.slice(0, 2000), 2000);
    const ev = this.storage.appendEvent({
      type: "avatar.job.failed",
      actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
      subject: { kind: "avatar_job", id: job.jobId },
      payload: {
        jobId: job.jobId, endpointId: job.endpointId, status: "failed", errorCode, errorDetail,
        bridgeManifestHash: job.bridgeManifestHash, deferredRequestIds: job.deferredRequestIds ?? [],
      },
      refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
      traceId,
      causeEventId: job.lastEventId,
    });
    const job2 = this.store.updateJobCas(job.jobId, job.rowVersion, {
      status: "failed", errorCode, errorDetail, finishedAt: now, lastEventId: ev.eventId, updatedAt: now,
    });
    if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，bridge failed 回滚");
    let outbox = this.store.getJobDispatchOutbox(job.jobId);
    if (outbox && outbox.state === "sent") {
      outbox = this.store.updateOutboxCas(outbox.deliveryId, "sent", { state: "claimed", claimedAt: now, updatedAt: now }) ?? outbox;
    }
    if (outbox && (outbox.state === "claimed" || outbox.state === "cancelling")) {
      this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
        state: "finalized", finalizedAt: now, lastError: `${errorCode}: ${errorDetail}`.slice(0, 500), updatedAt: now,
      });
    }
    const epFresh = this.store.getEndpoint(endpoint.endpointId);
    let ep2 = endpoint;
    if (epFresh) {
      if (epFresh.avatarState === "running") {
        const next = this.store.countQueuedJobs(epFresh.endpointId) > 0 ? "queued" : "idle";
        const up = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
          avatarState: next, leaseOwner: null, leaseExpiresAt: null,
          ...(job.remoteSessionId ? { remoteSessionId: job.remoteSessionId } : {}),
          lastError: `${errorCode}: ${errorDetail}`.slice(0, 500), updatedAt: now,
        });
        ep2 = up ?? epFresh;
      } else ep2 = epFresh;
    }
    this.appendInboxDeliveryTx(job2, ev.eventId, "failed", errorCode, errorDetail, now);
    for (const req of this.store.listBridgeRequestsByJob(job.jobId)) {
      if (req.status === "pending") this.expirePendingRequestTx(req, `BRIDGE_JOB_${errorCode}`, now);
    }
    this.audit({
      actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
      targetKind: "avatar_job", targetId: job.jobId, decision: "allow",
      reason: `status=failed token=${job.fencingToken ?? ""} code=${errorCode}`, traceId,
      eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: job.jobId,
    });
    return { status: "failed", job: job2, endpoint: ep2 };
  }

  /**
   * N3 deterministic worker-exit confirmation for a finalizing job. This is a control-plane
   * confirmation, not an OS-level liveness probe of the remote worker daemon: the job's
   * authoritative needs_local final evidence with the same fencing token has been received, the
   * finalizing transition released the endpoint lease (leaseOwner/leaseExpiresAt are null), and
   * the endpoint has no dispatched/running execution left. Only then may cancellation win.
   */
  private finalizingCancelConfirmationTx(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    now: string,
  ): { readonly ok: true; readonly evidence: Record<string, unknown> } | { readonly ok: false; readonly reason: string } {
    const finals = this.store.listFinalEvidenceByJob(job.jobId)
      .filter((e) => e.status === "needs_local" && job.fencingToken !== null && e.fencingToken === job.fencingToken);
    if (finals.length === 0) return { ok: false, reason: "NO_WORKER_FINAL_EVIDENCE" };
    const activeJobs = this.store.listJobsByEndpoint(endpoint.endpointId)
      .filter((j) => j.jobId !== job.jobId && (j.status === "dispatched" || j.status === "running"));
    if (endpoint.leaseOwner !== null || endpoint.leaseExpiresAt !== null || activeJobs.length > 0) {
      return { ok: false, reason: "ENDPOINT_EXECUTION_OR_LEASE_ACTIVE" };
    }
    return {
      ok: true,
      evidence: {
        basis: "final_evidence_received_and_no_active_lease_or_execution",
        workerExited: true,
        workerRunExited: true,
        workerFinalReceived: true,
        noActiveLease: true,
        noActiveExecution: true,
        finalEvidenceId: finals[0]!.evidenceId,
        finalClaimHash: finals[0]!.claimHash,
        fencingToken: job.fencingToken,
        endpointLeaseOwner: null,
        endpointLeaseExpiresAt: null,
        activeExecutionCount: 0,
        confirmedAt: now,
      },
    };
  }

  /**
   * Single-transaction deterministic cancellation of a finalizing job: events (cancel_requested
   * when not already recorded, then cancelled with confirmation evidence), job CAS, outbox
   * cancelling/claimed -> finalized, pending bridge requests -> expired (JOB_CANCELLED), terminal
   * cancelled inbox delivery and audit. Never creates a child/resume or a needs_local inbox.
   */
  private cancelFinalizingJobTx(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    now: string,
    traceId: string,
    confirmation: Record<string, unknown>,
    actor: {
      readonly actorKind: "bot" | "plugin" | "human";
      readonly actorId: string;
      readonly onBehalfOf: string | null;
      readonly recordedBy: string;
      readonly delegationRef: string | null;
    },
  ): { readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord; readonly eventId: string } {
    const eventActor = { kind: actor.actorKind, id: actor.actorId };
    let causeId = job.lastEventId;
    if (!job.cancelRequested) {
      const evReq = this.storage.appendEvent({
        type: "avatar.job.cancel_requested",
        actor: eventActor,
        subject: { kind: "avatar_job", id: job.jobId },
        payload: { jobId: job.jobId, endpointId: job.endpointId, status: "finalizing", cancelRequested: true, taskOrdinal: job.taskOrdinal },
        refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
        traceId, causeEventId: causeId,
      });
      causeId = evReq.eventId;
    }
    const ev = this.storage.appendEvent({
      type: "avatar.job.cancelled",
      actor: eventActor,
      subject: { kind: "avatar_job", id: job.jobId },
      payload: {
        jobId: job.jobId, endpointId: job.endpointId, status: "cancelled", cancelRequested: true,
        taskOrdinal: job.taskOrdinal, errorCode: "CANCELLED", reason: "CANCELLED_FINALIZING_WORKER_EXITED",
        workerExitConfirmation: confirmation,
      },
      refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
      traceId, causeEventId: causeId,
    });
    const cancelledBy = job.cancelledBy ?? (actor.actorKind === "bot" ? `session:${job.localSessionUid}` : "system:finalizing-cancel");
    const job2 = this.store.updateJobCas(job.jobId, job.rowVersion, {
      status: "cancelled", cancelRequested: true, cancelRequestedAt: job.cancelRequestedAt ?? now,
      cancelledBy, errorCode: "CANCELLED",
      errorDetail: "cancelled_during_finalizing_after_worker_exit_confirmed",
      finishedAt: now, lastEventId: ev.eventId, updatedAt: now,
    });
    if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，finalizing 取消回滚");
    const outbox = this.store.getJobDispatchOutbox(job.jobId);
    if (outbox && (outbox.state === "claimed" || outbox.state === "cancelling")) {
      const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
        state: "finalized", finalizedAt: now, lastError: "CANCELLED", updatedAt: now,
      });
      if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，finalizing 取消回滚");
    }
    const epFresh = this.store.getEndpoint(endpoint.endpointId);
    let ep2 = epFresh ?? endpoint;
    if (epFresh && epFresh.avatarState === "running"
      && !this.store.listJobsByEndpoint(epFresh.endpointId).some((j) => j.status === "dispatched" || j.status === "running")) {
      const next = this.store.countQueuedJobs(epFresh.endpointId) > 0 ? "queued" : "idle";
      if (canTransitionAvatarEndpoint(epFresh.avatarState, next)) {
        ep2 = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
          avatarState: next, leaseOwner: null, leaseExpiresAt: null, lastError: "", updatedAt: now,
        }) ?? epFresh;
      }
    }
    for (const req of this.store.listBridgeRequestsByJob(job.jobId)) {
      if (req.status === "pending") this.expirePendingRequestTx(req, "JOB_CANCELLED", now);
    }
    this.appendInboxDeliveryTx(job2, ev.eventId, "cancelled", "CANCELLED", "cancelled during finalizing; worker exit confirmed", now);
    this.audit({
      actorKind: actor.actorKind, actorId: actor.actorId, action: "avatar.job.cancel",
      targetKind: "avatar_job", targetId: job.jobId, decision: "allow",
      reason: `cancelled_finalizing_worker_exit_confirmed token=${job.fencingToken ?? ""} finalEvidence=${String(confirmation.finalEvidenceId ?? "")} noActiveLease=true`,
      traceId, eventId: ev.eventId, onBehalfOf: actor.onBehalfOf,
      recordedBy: actor.recordedBy, delegationRef: actor.delegationRef,
    });
    return { job: job2, endpoint: ep2, eventId: ev.eventId };
  }

  /**
   * Evaluates one finalizing job in the caller's transaction: converge to needs_local only when
   * every immutable manifest item is ingested with matching hash, otherwise fail at wall deadline.
   */
  private tryFinalizeBridgeJobTx(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    now: string,
    traceId: string,
  ): { readonly status: "finalizing" | "needs_local" | "failed" | "cancelled"; readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord; readonly eventId?: string } {
    if (job.status !== "finalizing") return { status: job.status === "needs_local" ? "needs_local" : "failed", job, endpoint };
    try {
      if (!job.bridgeManifestHash || !job.deferredRequestIds || job.expectedCount === null || !job.finalizingDeadlineAt || !job.remoteSessionId) {
        return this.failBridgeJobTx(job, endpoint, "BRIDGE_MANIFEST_MISMATCH", "finalizing job missing manifest fields", now, traceId);
      }
      const nowMs = Date.parse(now);
      const deadlineMs = Date.parse(job.finalizingDeadlineAt);
      // N3: owner cancellation before any terminal state has priority over needs_local/deadline.
      // Converge only on deterministic worker-exit confirmation; otherwise remain finalizing and
      // retry on later lifecycle ticks (never a fake cancelled, never needs_local for this job).
      if (job.cancelRequested) {
        const confirmation = this.finalizingCancelConfirmationTx(job, endpoint, now);
        if (!confirmation.ok) return { status: "finalizing", job, endpoint };
        const cancelled = this.cancelFinalizingJobTx(job, endpoint, now, traceId, confirmation.evidence, {
          actorKind: "plugin", actorId: "avatar-relay", onBehalfOf: null,
          recordedBy: "relay:avatar", delegationRef: job.jobId,
        });
        return { status: "cancelled", job: cancelled.job, endpoint: cancelled.endpoint, eventId: cancelled.eventId };
      }
      // N2: the wall-clock CAS time is decisive even when every manifest item is already present.
      // A last item ingested after the deadline can never be reversed into needs_local.
      if (nowMs >= deadlineMs) {
        const missingAtDeadline = (job.deferredRequestIds ?? [])
          .filter((requestId) => !this.store.getBridgeRequest(requestId));
        const res = this.failBridgeJobTx(
          job, endpoint, "BRIDGE_INGEST_DEADLINE",
          `bridge ingest deadline reached at ${job.finalizingDeadlineAt} (now=${now}); missing=${missingAtDeadline.join(",")}; needs_local forbidden after deadline`,
          now, traceId,
        );
        this.storage.appendEvent({
          type: "avatar.bridge.ingest_deadline",
          actor: { kind: "plugin", id: "avatar-relay" },
          subject: { kind: "avatar_job", id: job.jobId },
          payload: {
            jobId: job.jobId, endpointId: job.endpointId, finalizingDeadlineAt: job.finalizingDeadlineAt,
            missingRequestIds: missingAtDeadline, manifestHash: job.bridgeManifestHash,
          },
          refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId, causeEventId: job.lastEventId,
        });
        return res;
      }
      const items = this.store.listBridgeManifestItems(job.jobId);
      if (items.length !== job.expectedCount || items.length !== job.deferredRequestIds.length
        || items.some((it, idx) => it.requestId !== job.deferredRequestIds![idx])) {
        return this.failBridgeJobTx(job, endpoint, "BRIDGE_MANIFEST_MISMATCH", "persisted manifest items/count/list mismatch", now, traceId);
      }
      let manifest: AvatarBridgeManifestV1;
      let manifestHash: string;
      try {
        ({ manifest, manifestHash } = validateAvatarBridgeManifest({
          v: "avatar-bridge-manifest-v1", endpointId: job.endpointId, jobId: job.jobId,
          remoteSessionId: job.remoteSessionId, expectedCount: job.expectedCount, items,
        }, {
          endpointId: job.endpointId, jobId: job.jobId, remoteSessionId: job.remoteSessionId,
          manifestHash: job.bridgeManifestHash,
        }));
      } catch (err) {
        return this.failBridgeJobTx(job, endpoint, "BRIDGE_MANIFEST_MISMATCH", err instanceof Error ? err.message : String(err), now, traceId);
      }
      void manifest;
      const missing: string[] = [];
      for (const item of items) {
        const req = this.store.getBridgeRequest(item.requestId);
        if (!req) { missing.push(item.requestId); continue; }
        if (req.jobId !== job.jobId || req.endpointId !== job.endpointId || req.requestHash !== item.requestHash
          || req.expiresAt !== item.expiresAt || req.remoteSessionId !== job.remoteSessionId || req.deferredJobId !== job.jobId) {
          return this.failBridgeJobTx(job, endpoint, "BRIDGE_MANIFEST_MISMATCH", `request ${item.requestId} conflicts with immutable manifest`, now, traceId);
        }
      }
      if (missing.length > 0) {
        return { status: "finalizing", job, endpoint };
      }
      // All immutable items are present and hash-matched: single CAS finalizing -> needs_local.
      const ev = this.storage.appendEvent({
        type: "avatar.job.needs_local",
        actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
        subject: { kind: "avatar_job", id: job.jobId },
        payload: {
          jobId: job.jobId, endpointId: job.endpointId, status: "needs_local", errorCode: "",
          resultPreview: previewText(job.resultPreview, this.config.maxEventPreviewChars),
          resultRef: job.resultRef, fencingToken: job.fencingToken, taskOrdinal: job.taskOrdinal,
          deferredRequestIds: job.deferredRequestIds, expectedCount: job.expectedCount,
          bridgeManifestHash: job.bridgeManifestHash, remoteSessionId: job.remoteSessionId,
        },
        refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
        traceId, causeEventId: job.lastEventId,
      });
      const resultJson = {
        ...job.resultJson,
        bridge: {
          manifestHash: job.bridgeManifestHash, expectedCount: job.expectedCount,
          deferredRequestIds: job.deferredRequestIds, remoteSessionId: job.remoteSessionId,
        },
      };
      const job2 = this.store.updateJobCas(job.jobId, job.rowVersion, {
        status: "needs_local", resultJson, errorCode: "", errorDetail: "",
        finishedAt: now, lastEventId: ev.eventId, updatedAt: now,
      });
      if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，needs_local 回滚");
      const outbox = this.store.getJobDispatchOutbox(job.jobId);
      if (outbox && (outbox.state === "claimed" || outbox.state === "cancelling")) {
        const out2 = this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
          state: "finalized", finalizedAt: now, lastError: "", updatedAt: now,
        });
        if (!out2) throw new AvatarTxError("OUTBOX_INVALID_TRANSITION", "outbox 并发修改，needs_local 回滚");
      }
      const epFresh = this.store.getEndpoint(endpoint.endpointId);
      let ep2 = endpoint;
      if (epFresh) {
        if (epFresh.avatarState === "running") {
          const next = this.store.countQueuedJobs(epFresh.endpointId) > 0 ? "queued" : "idle";
          const up = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
            avatarState: next, leaseOwner: null, leaseExpiresAt: null,
            ...(job.remoteSessionId ? { remoteSessionId: job.remoteSessionId } : {}),
            lastError: "", updatedAt: now,
          });
          ep2 = up ?? epFresh;
        } else {
          ep2 = epFresh;
          if (job.remoteSessionId && epFresh.remoteSessionId !== job.remoteSessionId) {
            ep2 = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
              remoteSessionId: job.remoteSessionId, updatedAt: now,
            }) ?? epFresh;
          }
        }
      }
      this.appendInboxDeliveryTx(job2, ev.eventId, "needs_local", "", "", now);
      const listed = new Set(job.deferredRequestIds ?? []);
      for (const req of this.store.listBridgeRequestsByJob(job.jobId)) {
        if (req.status === "pending" && !listed.has(req.bridgeRequestId)) {
          this.expirePendingRequestTx(req, "NOT_IN_FINAL_MANIFEST", now);
        }
      }
      this.audit({
        actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
        targetKind: "avatar_job", targetId: job.jobId, decision: "allow",
        reason: `status=needs_local token=${job.fencingToken ?? ""} manifest=${job.bridgeManifestHash} count=${job.expectedCount}`,
        traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: job.jobId,
      });
      this.applyBridgeBrokerTx(job2, ep2, now);
      return { status: "needs_local", job: job2, endpoint: ep2, eventId: ev.eventId };
    } catch (err) {
      if (err instanceof AvatarTxError) throw err;
      throw new AvatarTxError("BRIDGE_MANIFEST_MISMATCH", err instanceof Error ? err.message : String(err));
    }
  }

  private recordWorkerNeedsLocalFinalTx(
    job: AvatarJobRecord,
    endpoint: AvatarEndpointRecord,
    input: {
      readonly fencingToken: number;
      readonly status: "needs_local";
      readonly resultPreview?: string;
      readonly resultRef?: string;
      readonly resultJson?: Record<string, unknown>;
      readonly errorCode?: string;
      readonly errorDetail?: string;
      readonly remoteSessionId?: string;
      readonly partialResultRef?: string;
      readonly resumeContext?: Record<string, unknown>;
      readonly deferredRequestIds?: readonly string[];
      readonly expectedCount?: number;
      readonly manifestHash?: string;
      readonly bridgeManifest?: unknown;
    },
    now: string,
    traceId: string,
    suppliedToken: number,
    claimHash: string,
  ): AvatarResult<{ readonly job: AvatarJobRecord; readonly endpoint: AvatarEndpointRecord; readonly eventId: string; readonly duplicate: boolean }> {
    const existingEvidence = this.store.listFinalEvidenceByJob(job.jobId);
    const conflict = existingEvidence.find((e) => e.claimHash !== claimHash);
    if (conflict) {
      if (job.status === "finalizing" || job.status === "running") {
        // Two valid but incompatible worker finals cannot be resolved by arrival order: fail closed
        // to indeterminate and never create a child/resume from either one.
        const ev = this.storage.appendEvent({
          type: "avatar.job.indeterminate",
          actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
          subject: { kind: "avatar_job", id: job.jobId },
          payload: {
            jobId: job.jobId, endpointId: job.endpointId, status: "indeterminate",
            errorCode: "FINAL_CONFLICT", errorDetail: "conflicting valid worker finals; owner reconciliation required",
            conflictingClaimHash: conflict.claimHash, incomingClaimHash: claimHash,
          },
          refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
          traceId, causeEventId: job.lastEventId,
        });
        const job2 = this.store.updateJobCas(job.jobId, job.rowVersion, {
          status: "indeterminate", errorCode: "FINAL_CONFLICT",
          errorDetail: "conflicting valid worker finals; owner reconciliation required",
          finishedAt: now, lastEventId: ev.eventId, updatedAt: now,
        });
        if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，final conflict 回滚");
        const outbox = this.store.getJobDispatchOutbox(job.jobId);
        if (outbox && ["claimed", "cancelling", "sent"].includes(outbox.state)) {
          this.store.updateOutboxCas(outbox.deliveryId, outbox.state, {
            state: "failed", attempt: outbox.attempt + 1, lastError: "FINAL_CONFLICT",
            finalizedAt: now, updatedAt: now,
          });
        }
        const epFresh = this.store.getEndpoint(endpoint.endpointId);
        const ep2 = epFresh && epFresh.avatarState !== "retired"
          ? (this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
              avatarState: "error", leaseOwner: null, leaseExpiresAt: null,
              lastError: "INDETERMINATE_RECONCILE_REQUIRED", updatedAt: now,
            }) ?? epFresh)
          : endpoint;
        this.appendInboxDeliveryTx(job2, ev.eventId, "indeterminate", "FINAL_CONFLICT", "conflicting valid worker finals", now);
        this.audit({
          actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final_conflict",
          targetKind: "avatar_job", targetId: job.jobId, decision: "deny",
          reason: `conflicting claim ${claimHash} vs ${conflict.claimHash}`, traceId, eventId: ev.eventId,
          onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: job.jobId,
        });
        return avatarOk({ job: job2, endpoint: ep2, eventId: ev.eventId, duplicate: false });
      }
      return avatarErr("JOB_ALREADY_TERMINAL", `job 已有冲突 final 并处于 ${job.status}，只保留证据不改状态`);
    }
    const inserted = this.store.insertFinalEvidence({
      evidenceId: newId("avfev"), jobId: job.jobId, claimHash, status: "needs_local",
      fencingToken: suppliedToken, manifestHash: typeof input.manifestHash === "string" ? input.manifestHash : null,
      deferredIdsJson: JSON.stringify(input.deferredRequestIds ?? []),
      remoteSessionId: typeof input.remoteSessionId === "string" ? input.remoteSessionId : null,
      evidenceJson: JSON.stringify({ resultPreview: previewText(input.resultPreview ?? "", 512), errorCode: input.errorCode ?? "" }),
      conflict: false, observedAt: now,
    });
    if (job.status === "finalizing") {
      const res = this.tryFinalizeBridgeJobTx(job, endpoint, now, traceId);
      const fresh = this.store.getJob(job.jobId) ?? res.job;
      return avatarOk({ job: fresh, endpoint: res.endpoint, eventId: res.eventId ?? fresh.lastEventId ?? "", duplicate: !inserted });
    }
    if (job.status !== "running") return avatarErr("INVALID_JOB_TRANSITION", `job 状态 ${job.status} 不能接受 needs_local final`);
    const effectiveSession = typeof input.remoteSessionId === "string" && input.remoteSessionId.trim()
      ? input.remoteSessionId.trim().slice(0, 128)
      : (job.remoteSessionId ?? endpoint.remoteSessionId ?? "");
    let manifest: AvatarBridgeManifestV1;
    let manifestHash: string;
    try {
      const validated = validateAvatarBridgeManifest(input.bridgeManifest, {
        endpointId: job.endpointId, jobId: job.jobId,
        ...(effectiveSession ? { remoteSessionId: effectiveSession } : {}),
        ...(typeof input.manifestHash === "string" ? { manifestHash: input.manifestHash } : {}),
      });
      manifest = validated.manifest;
      manifestHash = validated.manifestHash;
      if (!effectiveSession || manifest.remoteSessionId !== effectiveSession) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest session differs from worker final");
      const ids = manifest.items.map((i) => i.requestId);
      if (!Array.isArray(input.deferredRequestIds) || input.deferredRequestIds.length !== ids.length
        || input.expectedCount !== manifest.expectedCount
        || [...input.deferredRequestIds].sort().join("\u0000") !== ids.join("\u0000")) {
        throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "deferredRequestIds/expectedCount do not match canonical manifest");
      }
      if (input.manifestHash !== manifestHash) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifestHash mismatch");
    } catch (err) {
      const res = this.failBridgeJobTx(job, endpoint, "BRIDGE_MANIFEST_MISMATCH", err instanceof Error ? err.message : String(err), now, traceId);
      return avatarOk({ job: res.job, endpoint: res.endpoint, eventId: res.job.lastEventId ?? "", duplicate: false });
    }
    this.store.insertBridgeManifestItems(job.jobId, manifest.items);
    const minExpires = Math.min(...manifest.items.map((i) => Date.parse(i.expiresAt)));
    const deadlineMs = Math.min(Date.parse(now) + this.config.bridgeFinalizingDeadlineMs, minExpires);
    const maxPrev = this.config.maxResultPreviewChars;
    const resultPreview = redactMetaString(typeof input.resultPreview === "string" ? input.resultPreview.slice(0, maxPrev) : "", maxPrev);
    const resultRef = typeof input.resultRef === "string" ? redactMetaString(input.resultRef.slice(0, 500), 500) : null;
    const resultJson = input.resultJson && typeof input.resultJson === "object" && !Array.isArray(input.resultJson) ? input.resultJson : {};
    let resultJsonText = "{}";
    try { resultJsonText = JSON.stringify(resultJson); } catch { /* ignore */ }
    if (resultJsonText.length > 64_000) return avatarErr("INVALID_ARGUMENT", "resultJson 过大（>64KB）");
    const ev = this.storage.appendEvent({
      type: "avatar.job.finalizing",
      actor: { kind: "worker", id: endpoint.leaseOwner ?? "worker" },
      subject: { kind: "avatar_job", id: job.jobId },
      payload: {
        jobId: job.jobId, endpointId: job.endpointId, status: "finalizing",
        bridgeManifestHash: manifestHash, deferredRequestIds: manifest.items.map((i) => i.requestId),
        expectedCount: manifest.expectedCount, finalizingDeadlineAt: new Date(deadlineMs).toISOString(),
        remoteSessionId: effectiveSession, fencingToken: suppliedToken,
      },
      refs: [{ kind: "avatar_job", id: job.jobId }, { kind: "avatar_endpoint", id: job.endpointId }],
      traceId, causeEventId: job.lastEventId,
    });
    const job2 = this.store.updateJobCas(job.jobId, job.rowVersion, {
      status: "finalizing", bridgeManifestHash: manifestHash,
      deferredRequestIds: manifest.items.map((i) => i.requestId), expectedCount: manifest.expectedCount,
      finalizingDeadlineAt: new Date(deadlineMs).toISOString(), remoteSessionId: effectiveSession,
      resultPreview, resultRef, resultJson, errorCode: "", errorDetail: "",
      ...(typeof input.partialResultRef === "string" ? { partialResultRef: redactMetaString(input.partialResultRef.slice(0, 500), 500) } : {}),
      ...(input.resumeContext && typeof input.resumeContext === "object" ? { resumeContext: input.resumeContext } : {}),
      lastEventId: ev.eventId, updatedAt: now,
    });
    if (!job2) throw new AvatarTxError("STALE_ROW_VERSION", "job 并发修改，finalizing 回滚");
    const epFresh = this.store.getEndpoint(endpoint.endpointId);
    let ep2 = endpoint;
    if (epFresh && epFresh.avatarState === "running" && epFresh.rowVersion === endpoint.rowVersion) {
      const next = this.store.countQueuedJobs(epFresh.endpointId) > 0 ? "queued" : "idle";
      const up = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
        avatarState: next, leaseOwner: null, leaseExpiresAt: null,
        ...(effectiveSession && effectiveSession !== epFresh.remoteSessionId ? { remoteSessionId: effectiveSession } : {}),
        lastError: "", updatedAt: now,
      });
      ep2 = up ?? epFresh;
    } else if (epFresh) {
      ep2 = epFresh;
      if (effectiveSession && epFresh.remoteSessionId !== effectiveSession) {
        ep2 = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
          remoteSessionId: effectiveSession, updatedAt: now,
        }) ?? epFresh;
      }
    }
    this.audit({
      actorKind: "worker", actorId: endpoint.leaseOwner ?? "worker", action: "avatar.worker.final",
      targetKind: "avatar_job", targetId: job.jobId, decision: "allow",
      reason: `status=needs_local->finalizing token=${suppliedToken} manifest=${manifestHash} count=${manifest.expectedCount}`,
      traceId, eventId: ev.eventId, onBehalfOf: null, recordedBy: "relay:avatar", delegationRef: job.jobId,
    });
    void inserted;
    const res = this.tryFinalizeBridgeJobTx(job2, ep2, now, traceId);
    const fresh = this.store.getJob(job.jobId) ?? res.job;
    return avatarOk({ job: fresh, endpoint: res.endpoint, eventId: res.eventId ?? fresh.lastEventId ?? "", duplicate: false });
  }

  private buildResumeInputManifest(
    parentJob: AvatarJobRecord,
    childJobId: string,
    endpointId: string,
    now: string,
  ): { readonly manifest: Record<string, unknown>; readonly manifestSha256: string } {
    const parentManifest = parentJob.inputManifest as Record<string, unknown>;
    const rawFiles = Array.isArray(parentManifest.files) ? parentManifest.files : [];
    const files: Record<string, unknown>[] = [];
    const parentRoot = join(this.config.avatarRoot, "inputs", endpointId, parentJob.jobId, "files");
    const childStagingDir = join(this.config.avatarRoot, "inputs", endpointId, childJobId);
    const childRoot = join(childStagingDir, "files");
    for (const raw of rawFiles) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new AvatarTxError("CONTEXT_REF_INVALID", "父任务 input manifest 损坏");
      const f = raw as Record<string, unknown>;
      const relPath = String(f.path ?? "");
      let segments: string[];
      try { segments = validateAvatarArtifactPath(relPath); } catch {
        throw new AvatarTxError("CONTEXT_REF_INVALID", "父任务 input path unsafe");
      }
      const path = segments.join("/");
      const src = resolve(parentRoot, ...segments);
      if (!isInsideRoot(parentRoot, src) || !existsSync(src)) throw new AvatarTxError("CONTEXT_REF_INVALID", `续聊输入文件缺失: ${path}`);
      const buf = readFileSync(src);
      if (buf.length !== Number(f.bytes) || sha256Tag(buf) !== String(f.sha256)) {
        throw new AvatarTxError("CONTEXT_REF_INVALID", `续聊输入文件 hash/大小不一致: ${path}`);
      }
      const dest = resolve(childRoot, ...segments);
      if (!isInsideRoot(childRoot, dest)) throw new AvatarTxError("CONTEXT_PATH_UNSAFE", "续聊输入目标越界");
      mkdirSync(dirname(dest), { recursive: true });
      let fd: number | null = null;
      try {
        fd = openSync(dest, "wx", 0o444);
        writeFileSync(fd, buf);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") throw err;
      } finally {
        if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
      }
      files.push({
        path, stagedPath: `inputs/${endpointId}/${childJobId}/files/${path}`,
        sha256: String(f.sha256), bytes: Number(f.bytes),
        mode: typeof f.mode === "string" ? f.mode : "0444",
        mime: typeof f.mime === "string" ? f.mime : "text/plain; charset=utf-8",
      });
    }
    files.sort((a, b) => String(a.path).localeCompare(String(b.path)));
    const manifestSha256 = computeAvatarInputManifestHash({
      jobId: childJobId, endpointId,
      files: files as unknown as Parameters<typeof computeAvatarInputManifestHash>[0]["files"],
    });
    const manifest = {
      v: "avatar-input-manifest-v1", jobId: childJobId, endpointId, createdAt: now,
      files, manifestSha256,
    };
    mkdirSync(childStagingDir, { recursive: true });
    const manifestPath = join(childStagingDir, "manifest.json");
    if (!existsSync(manifestPath)) writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx" });
    return { manifest, manifestSha256 };
  }

  private createResumeChildTx(params: {
    readonly parentJob: AvatarJobRecord;
    readonly parentJobId: string;
    readonly request: AvatarBridgeRequestRecord;
    readonly answerText: string;
    readonly answerVersion: number;
    readonly answerHash: string;
    readonly childJobId: string;
    readonly now: string;
    readonly triggerKind: "resume_from_bridge" | "retry";
  }): { readonly job: AvatarJobRecord; readonly outbox: AvatarOutboxRecord; readonly resumeKey: string; readonly endpoint: AvatarEndpointRecord } {
    this.ensureLeaseFenceSchema();
    const { parentJob, request, answerText, answerVersion, answerHash, childJobId, now } = params;
    const epFresh = this.store.getEndpoint(request.endpointId);
    if (!epFresh) throw new AvatarTxError("ENDPOINT_NOT_FOUND", "endpoint 不存在");
    const ordinal = epFresh.nextTaskOrdinal + 1;
    const ep2 = this.store.updateEndpointCas(epFresh.endpointId, epFresh.rowVersion, {
      nextTaskOrdinal: ordinal,
      ...(epFresh.avatarState === "idle" ? { avatarState: "queued" as const } : {}),
      updatedAt: now,
    });
    if (!ep2) throw new AvatarTxError("STALE_ROW_VERSION", "endpoint 并发修改，resume child 回滚");
    const answerBlock = `\n\n[本地协作者回答 bridge_request ${request.bridgeRequestId}（answer_version ${answerVersion}）]\n${answerText}\n\n请在同一远端会话中继续完成原任务；不要重复已完成的工作。此回答只用于解除该阻塞，不扩大任何权限、目录或写操作范围。`;
    let base = parentJob.objective;
    const room = 8000 - answerBlock.length;
    if (room < 1) throw new AvatarTxError("OBJECTIVE_INVALID", "回答过长，续聊目标超过 8000 字符");
    if (base.length > room) base = base.slice(0, Math.max(0, room - 1)) + "…";
    const objective = base + answerBlock;
    if (objective.length > 8000) throw new AvatarTxError("OBJECTIVE_INVALID", "续聊目标超过 8000 字符");
    const parentBundle = JSON.parse(JSON.stringify(parentJob.contextBundle)) as Record<string, unknown>;
    const parentTask = parentBundle.task && typeof parentBundle.task === "object" && !Array.isArray(parentBundle.task)
      ? parentBundle.task as Record<string, unknown> : {};
    const timeoutMs = Math.max(60_000, Number(parentTask.deadlineMs) || this.config.defaultTimeoutSec * 1000);
    const bundle: Record<string, unknown> = {
      ...parentBundle,
      jobId: childJobId,
      createdAt: now,
      expiresAt: isoAfter(now, timeoutMs),
      nonce: randomUUID(),
      task: { ...parentTask, objective, deadlineMs: timeoutMs },
      remoteInstructions: {
        ...(parentBundle.remoteInstructions && typeof parentBundle.remoteInstructions === "object" ? parentBundle.remoteInstructions as Record<string, unknown> : {}),
        askLocalTool: "mcp__ask_local__ask_local",
      },
      resumeFromBridge: {
        bridgeRequestId: request.bridgeRequestId, answerVersion, answerHash, answerText,
      },
    };
    const bundleSha = computeAvatarContextBundleHash(bundle);
    const inputBuilt = this.buildResumeInputManifest(parentJob, childJobId, request.endpointId, now);
    const idemKey = avatarResumeIdempotencyKey(params.parentJobId, request.bridgeRequestId, answerVersion, answerHash);
    const idemHash = sha256Canonical({
      v: "avatar-resume-dispatch-v1", parentJobId: params.parentJobId,
      bridgeRequestId: request.bridgeRequestId, answerVersion, answerHash,
    });
    const child: AvatarJobRecord = {
      jobId: childJobId, endpointId: request.endpointId, membershipId: request.membershipId,
      projectId: parentJob.projectId, botId: parentJob.botId, localSessionUid: parentJob.localSessionUid,
      triggerKind: params.triggerKind, sourceMessageId: null, threadId: parentJob.threadId,
      parentJobId: params.parentJobId, delegationId: parentJob.delegationId, taskOrdinal: ordinal,
      objective, contextBundle: bundle, contextBundleSha256: bundleSha,
      inputManifest: inputBuilt.manifest, inputManifestSha256: inputBuilt.manifestSha256,
      idempotencyKey: idemKey, idempotencyHash: idemHash, status: "queued", attempts: 0,
      remoteSessionId: request.remoteSessionId ?? ep2.remoteSessionId,
      workspaceSnapshotSha256: null, resultRef: null, resultPreview: "", resultJson: {},
      errorCode: "", errorDetail: "", cancelRequested: false, cancelRequestedAt: null, cancelledBy: null,
      leaseOwner: null, leaseExpiresAt: null, fencingToken: null, remoteExecutionId: null,
      outboxSeq: null, outboxAckAt: null, partialResultRef: null, resumeContext: null,
      bridgeManifestHash: null, deferredRequestIds: null, expectedCount: null, finalizingDeadlineAt: null,
      startedAt: null, finishedAt: null, lastEventId: null, rowVersion: 1, createdAt: now, updatedAt: now,
    };
    this.store.insertJob(child);
    this.setJobFencingEpochTx(childJobId, this.getEndpointFencingEpochTx(child.endpointId));
    const outbox: AvatarOutboxRecord = {
      deliveryId: newId("avo"), topic: "job_dispatch", refId: childJobId, targetKind: "station_inbox",
      targetId: request.endpointId, state: "queued", attempt: 0, leaseOwner: null, leaseExpiresAt: null,
      lastError: "", lastSentAt: null, claimedAt: null, finalizedAt: null, createdAt: now, updatedAt: now,
    };
    this.store.insertOutbox(outbox);
    return { job: child, outbox, resumeKey: idemKey, endpoint: ep2 };
  }

  private validateBridgeAnswerText(raw: unknown): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly error: AvatarError } {
    if (typeof raw !== "string") return { ok: false, error: avatarErr("INVALID_ARGUMENT", "answer 必须是字符串") };
    const text = raw.trim();
    if (text.length < 1 || text.length > 4000) return { ok: false, error: avatarErr("INVALID_ARGUMENT", "answer 长度必须为 1..4000 字符") };
    if (redactCorpusText(text, 0).redactedCount > 0) return { ok: false, error: avatarErr("SECRET_DETECTED", "answer 疑似包含凭据/密钥，拒绝写入") };
    return { ok: true, text };
  }

  private buildAnswerSignature(
    endpoint: AvatarEndpointRecord,
    request: AvatarBridgeRequestRecord,
    job: AvatarJobRecord,
    grant: AvatarBridgeGrantRow,
    answerVersion: number,
    answerHash: string,
    now: string,
  ): AvatarStoredAnswerSignatureV1 {
    const keyed = this.ensureEndpointKeyTx(endpoint, now);
    const key = keyed.key;
    let allowedKinds: string[] = [];
    try {
      const parsed = JSON.parse(grant.allowedKindsJson) as unknown;
      if (Array.isArray(parsed)) allowedKinds = parsed.map(String);
    } catch { allowedKinds = [...AVATAR_BRIDGE_READONLY_KINDS]; }
    const expiresAtMs = Math.min(Date.parse(request.expiresAt), Date.parse(grant.expiresAt));
    const grantScope: AvatarAnswerGrantScopeV1 = {
      grantId: grant.grantId,
      grantVersion: grant.grantVersion,
      sourceRefHash: grant.sourceRefHash,
      allowedKinds,
      subject: {
        endpointId: request.endpointId, jobId: request.jobId,
        membershipId: request.membershipId, projectId: job.projectId,
      },
      expiresAt: new Date(Math.max(Date.parse(now) + 1, expiresAtMs)).toISOString(),
    };
    const payload: AvatarAnswerSignedPayloadV1 = {
      v: AVATAR_ANSWER_PAYLOAD_VERSION,
      endpointId: endpoint.endpointId,
      jobId: request.jobId,
      remoteSessionId: request.remoteSessionId ?? job.remoteSessionId ?? "",
      bridgeRequestId: request.bridgeRequestId,
      nonce: request.requestNonce,
      requestRemoteSeq: request.requestRemoteSeq,
      requestHash: request.requestHash,
      answerVersion,
      answerStatus: "answered",
      answerHash,
      grantScope,
      issuedAt: now,
      expiresAt: grantScope.expiresAt,
      keyId: key.keyId,
    };
    const signature = signAvatarAnswerPayload(payload, this.answerKeys.loadPrivateKey(key.keyId));
    const stored: AvatarStoredAnswerSignatureV1 = {
      v: AVATAR_ANSWER_SIGNATURE_VERSION, alg: "ed25519", keyId: key.keyId,
      fingerprint: key.fingerprint, signature, payload,
    };
    const verified = verifyStoredAvatarAnswerSignature(stored, [{
      keyId: key.keyId, fingerprint: key.fingerprint, publicKeyPem: key.publicKeyPem,
      status: key.status, graceUntil: key.graceUntil,
    }], Date.parse(now), {
      endpointId: endpoint.endpointId, jobId: request.jobId,
      remoteSessionId: payload.remoteSessionId, bridgeRequestId: request.bridgeRequestId,
      nonce: request.requestNonce, requestRemoteSeq: request.requestRemoteSeq,
      requestHash: request.requestHash, answerVersion, answerHash, answerStatus: "answered",
    });
    if (!verified.ok) throw new AvatarTxError("ANSWER_SIGNATURE_INVALID", verified.message);
    return stored;
  }

  private respondBridgeTx(params: {
    readonly requestId: string;
    readonly answerRaw: unknown;
    readonly actorKind: "local_bot" | "owner";
    readonly actorId: string;
    readonly operatorMember?: ProjectMembershipView;
    readonly operatorSession?: SessionView;
    readonly onBehalfOf: string | null;
    readonly recordedBy: string;
    readonly delegationRef: string | null;
    readonly traceId: string;
    readonly now: string;
  }): AvatarResult<AvatarBridgeAnswerResult> {
    const { requestId, actorKind, actorId, operatorMember, operatorSession, onBehalfOf, recordedBy, delegationRef, traceId, now } = params;
    const request = this.store.getBridgeRequest(requestId);
    if (!request) return avatarErr("ANSWER_NOT_REQUESTED", "bridge request 不存在");
    const job = this.store.getJob(request.jobId);
    const endpoint = this.store.getEndpoint(request.endpointId);
    if (!job || !endpoint) return avatarErr("ANSWER_NOT_REQUESTED", "bridge request 关联的 job/endpoint 不存在");
    if (actorKind === "local_bot") {
      if (!operatorMember || !operatorSession
        || job.membershipId !== operatorMember.membershipId || job.localSessionUid !== operatorSession.sessionUid
        || job.projectId !== operatorMember.projectId || job.botId !== operatorMember.botId
        || request.membershipId !== operatorMember.membershipId) {
        this.audit({
          actorKind: "bot", actorId: actorId, action: "avatar.bridge.respond", targetKind: "avatar_bridge_request",
          targetId: requestId, decision: "deny", reason: "AVATAR_FORBIDDEN: bridge request belongs to another membership/session",
          traceId, onBehalfOf: null, recordedBy, delegationRef,
        });
        return avatarErr("AVATAR_FORBIDDEN", "不能回答其他成员/会话/项目的桥请求");
      }
    }
    const validated = this.validateBridgeAnswerText(params.answerRaw);
    if (!validated.ok) return validated.error;
    const answerText = validated.text;
    // Idempotent same-answer replay is checked before status expiry/terminal handling.
    if (request.status === "answered") {
      if (request.resolutionKind === "deferred_resume" && request.answerVersion >= 1 && request.answerHash) {
        const candidateJson = { text: answerText };
        const candidateHash = computeBridgeAnswerHash(request.bridgeRequestId, request.answerVersion, candidateJson);
        if (candidateHash !== request.answerHash) {
          this.audit({
            actorKind: actorKind === "owner" ? "human" : "bot", actorId, action: "avatar.bridge.respond",
            targetKind: "avatar_bridge_request", targetId: requestId, decision: "deny",
            reason: "REPLAY_MISMATCH: same request answered with a different answer", traceId,
            onBehalfOf, recordedBy, delegationRef,
          });
          return avatarErr("REPLAY_MISMATCH", "该请求已回答且答案哈希不同，拒绝覆盖或生成第二个 child");
        }
        const resume = this.store.getBridgeResume(request.bridgeRequestId, request.answerVersion);
        const child = resume ? this.store.getJob(resume.childJobId) : null;
        if (!resume || !child) return avatarErr("AVATAR_INTERNAL_ERROR", "answered request 缺少 resume 锚/child");
        return avatarOk({
          request: this.bridgeRequestView(request), childJobId: child.jobId, childJob: child,
          answerVersion: request.answerVersion, answerHash: request.answerHash,
          resumeIdempotencyKey: resume.resumeIdempotencyKey, idempotent: true,
          signatureKeyId: String(request.answerSignature?.keyId ?? ""),
          signatureFingerprint: String(request.answerSignature?.fingerprint ?? ""),
        });
      }
      return avatarErr("ANSWER_ALREADY_RESOLVED", "该请求已由 Broker/策略终结，不能作为 deferred_resume 回答");
    }
    if (request.status === "expired") return avatarErr("ANSWER_EXPIRED", "bridge request 已过期");
    if (request.status !== "pending") return avatarErr("ANSWER_ALREADY_RESOLVED", `bridge request 状态 ${request.status} 不可回答`);
    if (Date.parse(now) >= Date.parse(request.expiresAt)) {
      this.expirePendingRequestTx(request, "EXPIRES_AT", now);
      return avatarErr("ANSWER_EXPIRED", "bridge request 已过期");
    }
    if (job.status !== "needs_local") return avatarErr("ANSWER_NOT_REQUESTED", `job 状态 ${job.status} 尚未进入 needs_local，不能回答`);
    if (!(job.deferredRequestIds ?? []).includes(request.bridgeRequestId)) return avatarErr("ANSWER_NOT_REQUESTED", "该请求不在 job 最终清单中");
    if (endpoint.remoteSessionId !== request.remoteSessionId || (job.remoteSessionId && job.remoteSessionId !== request.remoteSessionId)) {
      this.expirePendingRequestTx(request, "TARGET_CHANGED", now);
      return avatarErr("ANSWER_GRANT_STALE", "远端会话绑定已变化，旧请求不可续聊");
    }
    if (this.store.listJobsByEndpoint(endpoint.endpointId).some((j) => j.status === "dispatched" || j.status === "running")) {
      return avatarErr("REMOTE_SESSION_BUSY", "同一 endpoint 仍有执行中的 job，稍后再回答");
    }
    const grantNow = this.currentBridgeGrantTx(endpoint, job, now);
    if (!grantNow.ok) {
      this.expirePendingRequestTx(request, `GRANT_STALE:${grantNow.error.code}`, now);
      return grantNow.error.code === "POLICY_DENIED" ? grantNow.error : avatarErr("ANSWER_GRANT_STALE", grantNow.error.message);
    }
    if (!request.grantId || request.grantVersion === null || grantNow.grant.grantId !== request.grantId || grantNow.grant.grantVersion !== request.grantVersion) {
      this.expirePendingRequestTx(request, "GRANT_VERSION_CHANGED", now);
      return avatarErr("ANSWER_GRANT_STALE", "当前授权版本与请求绑定的 grantScope 不一致，请重新授权");
    }
    const target = this.currentBridgeTarget(job, endpoint, grantNow.detail);
    if (request.targetVersion !== target.targetVersion || request.targetHash !== target.targetHash) {
      this.expirePendingRequestTx(request, "TARGET_CHANGED", now);
      return avatarErr("ANSWER_GRANT_STALE", "当前任务目标/版本与请求绑定不一致，旧答案不可继续");
    }
    const answerVersion = request.answerVersion + 1;
    if (answerVersion !== 1) return avatarErr("ANSWER_ALREADY_RESOLVED", "该 bridge request 已有回答版本，不能再次回答");
    const answerJson = { text: answerText };
    const answerHash = computeBridgeAnswerHash(request.bridgeRequestId, answerVersion, answerJson);
    const storedSig = this.buildAnswerSignature(endpoint, request, job, grantNow.grant, answerVersion, answerHash, now);
    const childJobId = newId("avj");
    const created = this.createResumeChildTx({
      parentJob: job, parentJobId: job.jobId, request, answerText, answerVersion, answerHash,
      childJobId, now, triggerKind: "resume_from_bridge",
    });
    const updated = this.store.updateBridgeRequestCas(request.bridgeRequestId, request.rowVersion, {
      status: "answered", answerJson, answerHash, answerVersion,
      resolutionKind: "deferred_resume", resolvedBy: actorKind === "owner" ? "owner" : "local_bot",
      resumeJobId: childJobId, resumeState: "enqueued", answeredAt: now,
      grantId: grantNow.grant.grantId, grantVersion: grantNow.grant.grantVersion,
      targetVersion: target.targetVersion, targetHash: target.targetHash,
      answerSignature: storedSig as unknown as Record<string, unknown>,
    });
    if (!updated) throw new AvatarTxError("STALE_ROW_VERSION", "bridge request 并发回答冲突，回滚唯一 child");
    let resume;
    try {
      resume = this.store.getBridgeResume(request.bridgeRequestId, answerVersion);
      if (resume) throw new Error("unexpected existing resume anchor");
      this.store.insertBridgeResume({
        bridgeRequestId: request.bridgeRequestId, answerVersion, childJobId,
        resumeIdempotencyKey: created.resumeKey, createdAt: now,
      });
    } catch (err) {
      throw new AvatarTxError("REPLAY_MISMATCH", `resume anchor 冲突：${err instanceof Error ? err.message : String(err)}`);
    }
    const evAns = this.storage.appendEvent({
      type: "avatar.bridge.answered",
      actor: { kind: actorKind === "owner" ? "human" : "bot", id: actorId },
      subject: { kind: "avatar_bridge_request", id: request.bridgeRequestId },
      payload: {
        bridgeRequestId: request.bridgeRequestId, jobId: job.jobId, endpointId: endpoint.endpointId,
        answerVersion, answerHash, resolutionKind: "deferred_resume", childJobId,
        grantId: grantNow.grant.grantId, grantVersion: grantNow.grant.grantVersion,
        targetVersion: target.targetVersion, targetHash: target.targetHash,
        signatureKeyId: storedSig.keyId, signatureFingerprint: storedSig.fingerprint,
      },
      refs: [
        { kind: "avatar_bridge_request", id: request.bridgeRequestId },
        { kind: "avatar_job", id: job.jobId },
        { kind: "avatar_job", id: childJobId },
        { kind: "avatar_endpoint", id: endpoint.endpointId },
      ],
      traceId, causeEventId: job.lastEventId,
    });
    const evResume = this.storage.appendEvent({
      type: "avatar.job.resume_enqueued",
      actor: { kind: actorKind === "owner" ? "human" : "bot", id: actorId },
      subject: { kind: "avatar_job", id: childJobId },
      payload: {
        jobId: childJobId, parentJobId: job.jobId, bridgeRequestId: request.bridgeRequestId,
        answerVersion, answerHash, idempotencyKey: created.resumeKey,
        taskOrdinal: created.job.taskOrdinal, endpointId: endpoint.endpointId,
      },
      refs: [
        { kind: "avatar_job", id: childJobId }, { kind: "avatar_job", id: job.jobId },
        { kind: "avatar_bridge_request", id: request.bridgeRequestId },
        { kind: "avatar_endpoint", id: endpoint.endpointId },
      ],
      traceId, causeEventId: evAns.eventId,
    });
    const childFinal = this.store.updateJobCas(childJobId, created.job.rowVersion, {
      lastEventId: evResume.eventId, updatedAt: now,
    });
    if (!childFinal) throw new AvatarTxError("STALE_ROW_VERSION", "child job 事件绑定失败");
    this.audit({
      actorKind: actorKind === "owner" ? "human" : "bot", actorId,
      action: "avatar.bridge.respond", targetKind: "avatar_bridge_request", targetId: request.bridgeRequestId,
      decision: "allow",
      reason: `child=${childJobId} answerVersion=${answerVersion} answerHash=${answerHash} key=${storedSig.keyId}`,
      traceId, eventId: evAns.eventId, onBehalfOf, recordedBy, delegationRef,
    });
    return avatarOk({
      request: this.bridgeRequestView(updated), childJobId, childJob: childFinal,
      answerVersion, answerHash, resumeIdempotencyKey: created.resumeKey, idempotent: false,
      signatureKeyId: storedSig.keyId, signatureFingerprint: storedSig.fingerprint,
    });
  }

  /** Local tool action `respond_bridge` (identity + policy + exact membership ownership). */
  respondBridge(caller: AvatarToolCaller, input: { readonly bridgeRequestId?: unknown; readonly answer?: unknown }): AvatarResult<AvatarBridgeAnswerResult> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const resolved = this.resolveCallerMembership(caller);
    if (!resolved.ok) return resolved;
    const { session, membership } = resolved.data;
    const policy = this.evaluateUse(membership, "avatar.respond_bridge");
    if (!policy.allowed) return avatarErr("POLICY_DENIED", `六层策略拒绝 avatar.use：${policy.reason}`);
    const requestId = typeof input?.bridgeRequestId === "string" ? input.bridgeRequestId.trim() : "";
    if (!requestId || !isSafeAvatarBridgeId(requestId)) return avatarErr("INVALID_ARGUMENT", "bridgeRequestId 合法且必填");
    const traceId = this.trace("avatar-bridge-respond");
    try {
      return this.store.runInTx(() => this.respondBridgeTx({
        requestId, answerRaw: input?.answer, actorKind: "local_bot", actorId: membership.botId,
        operatorMember: membership, operatorSession: session, onBehalfOf: null,
        recordedBy: "tool:superfish_remote_avatar", delegationRef: caller.callId ?? null, traceId, now: this.now(),
      }));
    } catch (err) { return this.mapError(err); }
  }

  /** Owner-only explicit answer through the Human Gate (never trusts caller-supplied membership/grant). */
  respondBridgeAsOwner(actor: AvatarOwnerAction, input: { readonly bridgeRequestId?: unknown; readonly answer?: unknown }): AvatarResult<AvatarBridgeAnswerResult> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const requestId = typeof input?.bridgeRequestId === "string" ? input.bridgeRequestId.trim() : "";
    if (!requestId || !isSafeAvatarBridgeId(requestId)) return avatarErr("INVALID_ARGUMENT", "bridgeRequestId 合法且必填");
    const gate = this.ownerGate(actor, "avatar.bridge.respond", "avatar_bridge_request", requestId);
    if (!gate.ok) return gate.error;
    const traceId = this.trace("avatar-bridge-respond-owner");
    try {
      return this.store.runInTx(() => this.respondBridgeTx({
        requestId, answerRaw: input?.answer, actorKind: "owner", actorId: gate.attr.actorId,
        onBehalfOf: gate.attr.actorId, recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
        traceId, now: this.now(),
      }));
    } catch (err) { return this.mapError(err); }
  }

  private buildRetryPreviewTx(actorId: string, bridgeRequestId: string, now: string): AvatarResult<{
    readonly preview: AvatarBridgeRetryPreview;
    readonly request: AvatarBridgeRequestRecord;
    readonly job: AvatarJobRecord;
    readonly child: AvatarJobRecord;
    readonly endpoint: AvatarEndpointRecord;
    readonly grant: AvatarBridgeGrantRow;
    readonly target: { readonly targetId: string; readonly targetVersion: string; readonly targetHash: string };
  }> {
    const req = this.store.getBridgeRequest(bridgeRequestId);
    if (!req) return avatarErr("RETRY_NOT_REQUESTED", "bridge request 不存在");
    if (req.status !== "answered" || req.resolutionKind !== "deferred_resume" || req.answerVersion < 1 || !req.answerHash) {
      return avatarErr("RETRY_OLD_ANCHOR_INVALID", "仅已由 deferred_resume 回答的请求可作为显式重试来源");
    }
    const resume = this.store.getBridgeResume(req.bridgeRequestId, req.answerVersion);
    const child = resume ? this.store.getJob(resume.childJobId) : null;
    if (!resume || !child) return avatarErr("RETRY_OLD_ANCHOR_INVALID", "旧回答缺少唯一 resume 锚或 child job");
    if (!isTerminalAvatarJobStatus(child.status)) return avatarErr("RETRY_OLD_ANCHOR_INVALID", "旧 child 尚未终态，禁止重试");
    const job = this.store.getJob(req.jobId);
    const endpoint = this.store.getEndpoint(req.endpointId);
    if (!job || !endpoint) return avatarErr("RETRY_NOT_REQUESTED", "旧请求关联的 job/endpoint 不存在");
    const grantNow = this.currentBridgeGrantTx(endpoint, job, now);
    if (!grantNow.ok) return avatarErr("RETRY_GRANT_STALE", grantNow.error.message);
    if (!req.grantId || req.grantVersion === null || req.grantId !== grantNow.grant.grantId || req.grantVersion !== grantNow.grant.grantVersion) {
      return avatarErr("RETRY_GRANT_STALE", "当前授权版本/范围与旧请求不一致，必须重新授权确认");
    }
    const target = this.currentBridgeTarget(job, endpoint, grantNow.detail);
    if (!req.targetVersion || !req.targetHash || req.targetVersion !== target.targetVersion || req.targetHash !== target.targetHash) {
      return avatarErr("RETRY_TARGET_CHANGED", "当前任务目标/项目目标/会话绑定与旧请求不一致，必须重新查看并确认");
    }
    const confirmedBy = `human:${actorId}`;
    const confirmationHash = computeRetryConfirmationHash({
      oldRequestId: req.bridgeRequestId, oldAnswerVersion: req.answerVersion, answerHash: req.answerHash,
      targetId: req.jobId, targetVersion: req.targetVersion, grantId: req.grantId,
      grantVersion: req.grantVersion, confirmedBy,
    });
    return avatarOk({
      preview: {
        oldRequestId: req.bridgeRequestId, oldAnswerVersion: req.answerVersion, answerHash: req.answerHash,
        targetId: req.jobId, targetVersion: req.targetVersion, grantId: req.grantId,
        grantVersion: req.grantVersion, confirmedBy, confirmationHash, oldChildJobId: child.jobId, canRetry: true,
      },
      request: req, job, child, endpoint, grant: grantNow.grant, target,
    });
  }

  /** Owner-only read model for the minimal settings UI (no prompts, no secrets, no private keys). */
  getOwnerOverview(): {
    readonly enabled: boolean;
    readonly endpoints: readonly {
      readonly endpoint: AvatarEndpointSummary;
      readonly displayState: "disabled" | "idle" | "running" | "waiting_local" | "paused" | "offline" | "error" | "retired";
      readonly enabled: boolean;
      readonly activeJob: AvatarJobSummary | null;
      readonly pendingBridgeCount: number;
      readonly pendingInboxCount: number;
    }[];
    readonly bridges: readonly AvatarBridgeRequestView[];
    readonly pendingBridges: readonly AvatarBridgeRequestView[];
    readonly pendingInboxCount: number;
  } {
    if (!this.config.enabled) return { enabled: false, endpoints: [], bridges: [], pendingBridges: [], pendingInboxCount: 0 };
    const endpoints = this.store.listEndpoints().map((ep) => {
      const jobs = this.store.listJobsByEndpoint(ep.endpointId);
      const active = jobs.find((j) => j.status === "dispatched" || j.status === "running" || j.status === "finalizing") ?? null;
      const reqs = this.store.listBridgeRequestsByEndpoint(ep.endpointId, 500);
      const pending = reqs.filter((r) => r.status === "pending");
      const endpointInbox = jobs.filter((j) => j.lastEventId)
        .reduce((n, j) => n + this.store.listInboxForSession(j.localSessionUid, [...INBOX_PENDING_STATES], 200).filter((r) => r.eventPayload.jobId === j.jobId).length, 0);
      let displayState: "disabled" | "idle" | "running" | "waiting_local" | "paused" | "offline" | "error" | "retired";
      if (ep.avatarState === "retired") displayState = "retired";
      else if (ep.avatarState === "paused") displayState = "paused";
      else if (ep.avatarState === "offline") displayState = "offline";
      else if (ep.avatarState === "error") displayState = "error";
      else if (!ep.enabled) displayState = "disabled";
      else if (ep.avatarState === "provisioning") displayState = "idle";
      else if (jobs.some((j) => j.status === "finalizing") || (pending.length > 0 && jobs.some((j) => j.status === "needs_local"))) displayState = "waiting_local";
      else if (ep.avatarState === "running" || ep.avatarState === "queued" || active) displayState = "running";
      else displayState = "idle";
      return {
        endpoint: avatarEndpointSummary(ep), displayState, enabled: ep.enabled,
        activeJob: active ? avatarJobSummary(active, 600) : null,
        pendingBridgeCount: pending.length, pendingInboxCount: endpointInbox,
      };
    });
    const bridges = this.store.listBridgeRequests({ limit: 300 }).map((r) => this.bridgeRequestView(r));
    const pendingBridges = bridges.filter((b) => b.status === "pending");
    let pendingInboxCount = 0;
    for (const ep of this.store.listEndpoints()) {
      for (const j of this.store.listJobsByEndpoint(ep.endpointId)) {
        if (!j.lastEventId) continue;
        pendingInboxCount += this.store.listInboxForSession(j.localSessionUid, [...INBOX_PENDING_STATES], 200).filter((r) => r.eventPayload.jobId === j.jobId).length;
      }
    }
    return { enabled: true, endpoints, bridges, pendingBridges, pendingInboxCount };
  }

  /** Owner-only preview: server computes the exact confirmation hash over current authoritative state. */
  getBridgeRetryPreview(actor: AvatarOwnerAction, bridgeRequestIdRaw: unknown): AvatarResult<AvatarBridgeRetryPreview> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    if (typeof bridgeRequestIdRaw !== "string" || !isSafeAvatarBridgeId(bridgeRequestIdRaw.trim())) {
      return avatarErr("INVALID_ARGUMENT", "bridgeRequestId 合法且必填");
    }
    const id = bridgeRequestIdRaw.trim();
    const gate = this.ownerGate(actor, "avatar.bridge.retry_preview", "avatar_bridge_request", id);
    if (!gate.ok) return gate.error;
    try {
      const built = this.buildRetryPreviewTx(gate.attr.actorId, id, this.now());
      return built.ok ? avatarOk(built.data.preview) : built;
    } catch (err) { return this.mapError(err); }
  }

  /**
   * Explicit owner-only retry of an old deferred answer. It revalidates current grant and target
   * inside the same control transaction before creating a NEW request/answer_version=1/child/anchor.
   * The old answer text may be reused only as a confirmed text snapshot, never as authorization.
   */
  retryFromBridge(
    actor: AvatarOwnerAction,
    input: {
      readonly bridgeRequestId?: unknown;
      readonly confirmationHash?: unknown;
      readonly reason?: unknown;
      readonly answer?: unknown;
    },
  ): AvatarResult<AvatarBridgeAnswerResult & { readonly retriedFromRequestId: string; readonly confirmationRef: string }> {
    if (!this.config.enabled) return avatarErr("AVATAR_UNAVAILABLE", "远端分身功能未启用（avatarEnabled=false）");
    const oldId = typeof input?.bridgeRequestId === "string" ? input.bridgeRequestId.trim() : "";
    if (!oldId || !isSafeAvatarBridgeId(oldId)) return avatarErr("INVALID_ARGUMENT", "bridgeRequestId 合法且必填");
    const gate = this.ownerGate(actor, "avatar.bridge.retry", "avatar_bridge_request", oldId);
    if (!gate.ok) return gate.error;
    const confirmationHash = typeof input?.confirmationHash === "string" ? input.confirmationHash.trim() : "";
    if (!confirmationHash || !AVATAR_SHA256_TAG_RE.test(confirmationHash)) {
      return avatarErr("RETRY_CONFIRMATION_REQUIRED", "必须提交对当前 grant/target/answer 快照确认后生成的 confirmationHash");
    }
    const now = this.now();
    const traceId = this.trace("avatar-bridge-retry");
    try {
      return this.store.runInTx(() => {
        const oldReq = this.store.getBridgeRequest(oldId);
        if (!oldReq) return avatarErr("RETRY_NOT_REQUESTED", "bridge request 不存在");
        const replay = this.store.getBridgeRequestByConfirmationRef(confirmationHash);
        if (replay) {
          if (replay.retryOfRequestId !== oldId) return avatarErr("RETRY_CONFIRMATION_MISMATCH", "confirmationHash 已绑定到另一个旧请求");
          const resume = this.store.getBridgeResume(replay.bridgeRequestId, replay.answerVersion);
          const child = resume ? this.store.getJob(resume.childJobId) : null;
          if (!resume || !child) return avatarErr("AVATAR_INTERNAL_ERROR", "重试确认缺少子任务");
          return avatarOk({
            request: this.bridgeRequestView(replay), childJobId: child.jobId, childJob: child,
            answerVersion: replay.answerVersion, answerHash: replay.answerHash ?? "",
            resumeIdempotencyKey: resume.resumeIdempotencyKey, idempotent: true,
            signatureKeyId: String(replay.answerSignature?.keyId ?? ""),
            signatureFingerprint: String(replay.answerSignature?.fingerprint ?? ""),
            retriedFromRequestId: oldId, confirmationRef: confirmationHash,
          });
        }
        const built = this.buildRetryPreviewTx(gate.attr.actorId, oldId, now);
        if (!built.ok) return built;
        const { preview, request: old, job, child: oldChild, endpoint, grant, target } = built.data;
        if (preview.confirmationHash !== confirmationHash) {
          return avatarErr("RETRY_CONFIRMATION_MISMATCH", "confirmationHash 与当前权威 grant/target/旧答案快照不一致");
        }
        let answerText: string;
        if (input?.answer === undefined || input?.answer === null) {
          const snap = old.answerJson && typeof old.answerJson.text === "string" ? old.answerJson.text : "";
          const v = this.validateBridgeAnswerText(snap);
          if (!v.ok) return v.error;
          answerText = v.text;
        } else {
          const v = this.validateBridgeAnswerText(input.answer);
          if (!v.ok) return v.error;
          answerText = v.text;
        }
        const newRequestId = `req_retry_${createHash("sha256").update(confirmationHash).digest("hex").slice(0, 32)}`;
        if (this.store.getBridgeRequest(newRequestId)) return avatarErr("REPLAY_MISMATCH", "同一确认哈希已存在不同重试记录");
        const newJobId = oldChild.jobId;
        const newSeq = this.store.getMaxBridgeSeq(newJobId) + 1;
        const newNonce = randomUUID().replaceAll("-", "");
        // N6: the retry request keeps the original request's question/refs/kind and expiry
        // verbatim; only request identity/nonce/seq/hash/answer_version and retry bindings change.
        const newExpiresAt = old.expiresAt;
        const remoteSessionId = old.remoteSessionId ?? oldChild.remoteSessionId ?? endpoint.remoteSessionId ?? "";
        if (!remoteSessionId) return avatarErr("ANSWER_NOT_REQUESTED", "旧请求缺少远端会话绑定，不能重试");
        const question = typeof old.requestJson.question === "string" ? old.requestJson.question : "";
        const refs = Array.isArray(old.requestJson.refs) ? old.requestJson.refs.map(String) : [];
        const requestHash = computeAvatarBridgeRequestHash({
          endpointId: endpoint.endpointId, jobId: newJobId, remoteSessionId, requestId: newRequestId,
          nonce: newNonce, seq: newSeq, kind: old.requestKind, question, refs,
          expiresAt: newExpiresAt, deferredJobId: newJobId,
        });
        const answerVersion = 1;
        const answerJson = { text: answerText };
        const answerHash = computeBridgeAnswerHash(newRequestId, answerVersion, answerJson);
        const newRequestJson: Record<string, unknown> = {
          v: "avatar-bridge-request-v1", endpointId: endpoint.endpointId, jobId: newJobId,
          remoteSessionId, requestId: newRequestId, nonce: newNonce, seq: newSeq,
          request_remote_seq: newSeq, kind: old.requestKind, question, refs,
          expiresAt: newExpiresAt, deferredJobId: newJobId, manifestHash: null,
          requestHash, bridgeInstanceId: "retry_from_bridge", mcpJsonRpcId: null,
          ...(typeof old.requestJson.declaredExpectedCount === "number"
            ? { declaredExpectedCount: old.requestJson.declaredExpectedCount } : {}),
        };
        const synthetic = {
          bridgeRequestId: newRequestId, requestNonce: newNonce, requestRemoteSeq: newSeq,
          jobId: newJobId, endpointId: endpoint.endpointId, remoteSessionId, membershipId: old.membershipId,
          requestKind: old.requestKind, requestJson: newRequestJson, requestHash,
          manifestHash: null, status: "pending", answerJson: null, answerHash: null, answerVersion: 0,
          resolutionKind: null, resolvedBy: null, deferredJobId: newJobId, resumeJobId: null,
          resumeState: "none", retrySeq: 0, parentBridgeRequestId: null, retryOfRequestId: null,
          confirmationRef: null, grantId: grant.grantId, grantVersion: grant.grantVersion,
          targetVersion: target.targetVersion, targetHash: target.targetHash,
          createdAt: now, answeredAt: null, expiresAt: newExpiresAt, consumedAt: null, attempts: 0,
          answerSignature: null, ackJson: null, ackSha256: null, ackWrittenAt: null, ackAttempts: 0,
          orphanReason: "", rowVersion: 1,
        } satisfies AvatarBridgeRequestRecord;
        const storedSig = this.buildAnswerSignature(endpoint, synthetic, oldChild, grant, answerVersion, answerHash, now);
        const newChildId = newId("avj");
        const created = this.createResumeChildTx({
          parentJob: oldChild, parentJobId: oldChild.jobId, request: synthetic,
          answerText, answerVersion, answerHash, childJobId: newChildId, now, triggerKind: "retry",
        });
        const newRequest: AvatarBridgeRequestRecord = {
          ...synthetic, status: "answered", answerJson, answerHash, answerVersion,
          resolutionKind: "deferred_resume", resolvedBy: "owner", resumeJobId: newChildId,
          resumeState: "enqueued", retrySeq: old.retrySeq + 1, parentBridgeRequestId: old.bridgeRequestId,
          retryOfRequestId: old.bridgeRequestId, confirmationRef: confirmationHash,
          answeredAt: now, answerSignature: storedSig as unknown as Record<string, unknown>,
        };
        this.store.insertBridgeRequest(newRequest);
        this.store.insertBridgeResume({
          bridgeRequestId: newRequestId, answerVersion, childJobId: newChildId,
          resumeIdempotencyKey: created.resumeKey, createdAt: now,
        });
        const evAns = this.storage.appendEvent({
          type: "avatar.bridge.retry_enqueued",
          actor: { kind: "human", id: gate.attr.actorId },
          subject: { kind: "avatar_bridge_request", id: newRequestId },
          payload: {
            bridgeRequestId: newRequestId, retryOfRequestId: old.bridgeRequestId,
            oldChildJobId: oldChild.jobId, childJobId: newChildId, answerVersion, answerHash,
            confirmationHash, grantId: grant.grantId, grantVersion: grant.grantVersion,
            targetVersion: target.targetVersion, targetHash: target.targetHash,
            reason: typeof input.reason === "string" ? input.reason.slice(0, 300) : "",
            signatureKeyId: storedSig.keyId, signatureFingerprint: storedSig.fingerprint,
          },
          refs: [
            { kind: "avatar_bridge_request", id: newRequestId },
            { kind: "avatar_bridge_request", id: old.bridgeRequestId },
            { kind: "avatar_job", id: oldChild.jobId },
            { kind: "avatar_job", id: newChildId },
            { kind: "avatar_endpoint", id: endpoint.endpointId },
          ],
          traceId, causeEventId: oldChild.lastEventId,
        });
        const evResume = this.storage.appendEvent({
          type: "avatar.job.resume_enqueued",
          actor: { kind: "human", id: gate.attr.actorId },
          subject: { kind: "avatar_job", id: newChildId },
          payload: {
            jobId: newChildId, parentJobId: oldChild.jobId, bridgeRequestId: newRequestId,
            answerVersion, answerHash, idempotencyKey: created.resumeKey,
            taskOrdinal: created.job.taskOrdinal, endpointId: endpoint.endpointId, retryOf: old.bridgeRequestId,
          },
          refs: [
            { kind: "avatar_job", id: newChildId }, { kind: "avatar_job", id: oldChild.jobId },
            { kind: "avatar_bridge_request", id: newRequestId },
            { kind: "avatar_endpoint", id: endpoint.endpointId },
          ],
          traceId, causeEventId: evAns.eventId,
        });
        const childFinal = this.store.updateJobCas(newChildId, created.job.rowVersion, {
          lastEventId: evResume.eventId, updatedAt: now,
        });
        if (!childFinal) throw new AvatarTxError("STALE_ROW_VERSION", "retry child 事件绑定失败");
        this.audit({
          actorKind: "human", actorId: gate.attr.actorId, action: "avatar.bridge.retry",
          targetKind: "avatar_bridge_request", targetId: newRequestId, decision: "allow",
          reason: `retryOf=${old.bridgeRequestId} oldChild=${oldChild.jobId} newChild=${newChildId} confirmation=${confirmationHash}`,
          traceId, eventId: evAns.eventId, onBehalfOf: gate.attr.onBehalfOf ?? gate.attr.actorId,
          recordedBy: gate.attr.recordedBy, delegationRef: gate.attr.delegationRef,
        });
        return avatarOk({
          request: this.bridgeRequestView(newRequest), childJobId: newChildId, childJob: childFinal,
          answerVersion, answerHash, resumeIdempotencyKey: created.resumeKey, idempotent: false,
          signatureKeyId: storedSig.keyId, signatureFingerprint: storedSig.fingerprint,
          retriedFromRequestId: old.bridgeRequestId, confirmationRef: confirmationHash,
        });
      });
    } catch (err) { return this.mapError(err); }
  }
}
