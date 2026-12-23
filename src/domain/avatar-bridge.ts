/**
 * Remote Avatar Phase1B — deferred-only bridge domain contract (pure helpers, no I/O).
 *
 * Final truth follows docs/ARCHITECTURE-REMOTE-AVATAR.md v0.9:
 *   §17.3 deferred-only, §18.2 two-domain idempotent ingestion/ACK, §19.3 ACK/answer
 *   separation, §20.1 explicit retry revalidation, §20.2 finalizing manifest/deadlines.
 *
 * Dynamic collection note: one manifestHash cannot commit to requests that the model has not
 * emitted yet. The MCP bridge therefore returns a *provisional* `bridgeManifestHash` over the
 * requests persisted at that moment (identical to the final hash for a single request). The
 * worker recomputes the complete manifest after DSH exits and the authoritative hash travels in
 * the immutable worker outbox + bridge/manifest.json; local finalization always verifies that
 * complete manifest. The request file's manifestHash is provisional metadata and is NOT part of
 * requestHash.
 */
import {
  createPublicKey,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import {
  canonicalJson,
  computeAvatarBridgeManifestHash,
  computeAvatarBridgeRequestHash,
  sha256Tag,
  type AvatarBridgeRequestKind,
} from "./avatar.ts";
import { redactCorpusText } from "./redact.ts";

export const AVATAR_BRIDGE_REQUEST_VERSION = "avatar-bridge-request-v1" as const;
export const AVATAR_BRIDGE_MANIFEST_VERSION = "avatar-bridge-manifest-v1" as const;
export const AVATAR_INGEST_ACK_VERSION = "avatar-ingest-ack-v1" as const;
export const AVATAR_ANSWER_SIGNATURE_VERSION = "avatar-answer-signature-v1" as const;
export const AVATAR_ANSWER_PAYLOAD_VERSION = "avatar-answer-v1" as const;
export const AVATAR_ACK_SIGNATURE_VERSION = "avatar-ingest-ack-signature-v1" as const;
export const AVATAR_BRIDGE_DEFAULT_EXPIRES_MS = 10 * 60 * 1000;
export const AVATAR_BRIDGE_MAX_EXPIRES_MS = 24 * 60 * 60 * 1000;
export const AVATAR_BRIDGE_MAX_ITEMS = 1000;
export const AVATAR_BRIDGE_MAX_QUESTION_CHARS = 4000;
export const AVATAR_BRIDGE_MAX_REFS = 8;
export const AVATAR_BRIDGE_ALLOWED_KINDS: readonly AvatarBridgeRequestKind[] = Object.freeze([
  "project_context.read", "role_memory.search", "file.read", "status.read", "clarify", "local_action",
]);
export const AVATAR_BRIDGE_READONLY_KINDS: readonly AvatarBridgeRequestKind[] = Object.freeze([
  "project_context.read", "role_memory.search", "file.read", "status.read",
]);
export const AVATAR_BRIDGE_ACK_FORBIDDEN_FIELDS: readonly string[] = Object.freeze([
  "answer", "answerText", "answerJson", "answerHash", "answerVersion", "resolutionKind",
  "result", "resultText", "business", "childJobId", "resumeJobId",
]);

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const NONCE_RE = /^[0-9a-f]{32,64}$/;
export const AVATAR_SHA256_TAG_RE = /^sha256:[0-9a-f]{64}$/;

export type AvatarBridgeRequestFileV1 = {
  readonly v: typeof AVATAR_BRIDGE_REQUEST_VERSION;
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly requestId: string;
  readonly nonce: string;
  readonly seq: number;
  readonly request_remote_seq?: number;
  readonly kind: AvatarBridgeRequestKind;
  readonly question: string;
  readonly refs: readonly string[];
  readonly expiresAt: string;
  readonly deferredJobId: string;
  readonly manifestHash?: string | null;
  readonly requestHash: string;
  readonly bridgeInstanceId?: string;
  readonly mcpJsonRpcId?: string | number | null;
  readonly declaredExpectedCount?: number;
};

export interface AvatarBridgeManifestItemV1 {
  readonly requestId: string;
  readonly requestHash: string;
  readonly expiresAt: string;
}

export interface AvatarBridgeManifestV1 {
  readonly v: typeof AVATAR_BRIDGE_MANIFEST_VERSION;
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly expectedCount: number;
  readonly items: readonly AvatarBridgeManifestItemV1[];
}

export interface AvatarIngestAckV1 {
  readonly v: typeof AVATAR_INGEST_ACK_VERSION;
  readonly bridgeRequestId: string;
  readonly nonce: string;
  readonly requestHash: string;
  readonly manifestHash: string;
  readonly ingestedAt: string;
  readonly ackVersion: 1;
  readonly endpointId: string;
  readonly jobId: string;
  readonly fingerprint: string;
  readonly signerKeyId?: string;
  readonly signature?: string;
}

export interface AvatarAnswerGrantScopeV1 {
  readonly grantId: string;
  readonly grantVersion: number;
  readonly sourceRefHash: string;
  readonly allowedKinds: readonly string[];
  readonly subject: {
    readonly endpointId: string;
    readonly jobId: string;
    readonly membershipId: string;
    readonly projectId: string;
  };
  readonly expiresAt: string;
}

export interface AvatarAnswerSignedPayloadV1 {
  readonly v: typeof AVATAR_ANSWER_PAYLOAD_VERSION;
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly bridgeRequestId: string;
  readonly nonce: string;
  readonly requestRemoteSeq: number;
  readonly requestHash: string;
  readonly answerVersion: number;
  readonly answerStatus: "answered" | "denied" | "expired" | "cancelled";
  readonly answerHash: string;
  readonly grantScope: AvatarAnswerGrantScopeV1;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly keyId: string;
}

export interface AvatarStoredAnswerSignatureV1 {
  readonly v: typeof AVATAR_ANSWER_SIGNATURE_VERSION;
  readonly alg: "ed25519";
  readonly keyId: string;
  readonly fingerprint: string;
  readonly signature: string;
  readonly payload: AvatarAnswerSignedPayloadV1;
}

export interface AvatarAnswerTrustPin {
  readonly keyId: string;
  readonly fingerprint: string;
  readonly publicKeyPem: string;
  readonly status?: string;
  readonly graceUntil?: string | null;
}

export interface AvatarAnswerTrustStore {
  readonly keys: readonly AvatarAnswerTrustPin[];
}

export class BridgeValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BridgeValidationError";
    this.code = code;
  }
}

export function isSafeAvatarBridgeId(raw: unknown): raw is string {
  return typeof raw === "string" && raw.length <= 128 && SAFE_ID_RE.test(raw) && !raw.includes("..");
}

export function isIsoTimestamp(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length < 20 || raw.length > 40) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && new Date(ms).toISOString() === raw;
}

export function normalizeBridgeExpiry(ms: number): string {
  return new Date(ms).toISOString();
}

export function validateBridgeExpiresAt(raw: unknown, nowMs: number, opts: { readonly allowPast?: boolean } = {}): string {
  if (typeof raw !== "string" || raw.length < 20 || raw.length > 40) {
    throw new BridgeValidationError("INVALID_EXPIRES_AT", "expiresAt must be an ISO-8601 timestamp");
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) throw new BridgeValidationError("INVALID_EXPIRES_AT", "expiresAt is invalid");
  const iso = new Date(ms).toISOString();
  if (iso !== raw) throw new BridgeValidationError("INVALID_EXPIRES_AT", "expiresAt must be canonical UTC ISO-8601");
  if (!opts.allowPast && ms <= nowMs) throw new BridgeValidationError("INVALID_EXPIRES_AT", "expiresAt must be in the future");
  return iso;
}

export function normalizeAskLocalArguments(
  raw: unknown,
  opts: { readonly nowMs?: number; readonly defaultExpiresMs?: number; readonly maxExpiresMs?: number } = {},
): {
  readonly kind: AvatarBridgeRequestKind;
  readonly question: string;
  readonly refs: readonly string[];
  readonly expiresAt: string;
  readonly declaredExpectedCount?: number;
} {
  const nowMs = opts.nowMs ?? Date.now();
  const defaultExpiresMs = opts.defaultExpiresMs ?? AVATAR_BRIDGE_DEFAULT_EXPIRES_MS;
  const maxExpiresMs = opts.maxExpiresMs ?? AVATAR_BRIDGE_MAX_EXPIRES_MS;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BridgeValidationError("INVALID_ARGUMENTS", "arguments must be a JSON object");
  }
  const args = raw as Record<string, unknown>;
  const allowed = new Set(["kind", "question", "refs", "expiresAt", "expectedCount"]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw new BridgeValidationError("INVALID_ARGUMENTS", `unexpected argument field: ${key}`);
  }
  const kind = args.kind;
  if (typeof kind !== "string" || !(AVATAR_BRIDGE_ALLOWED_KINDS as readonly string[]).includes(kind)) {
    throw new BridgeValidationError("INVALID_KIND", `kind must be one of: ${AVATAR_BRIDGE_ALLOWED_KINDS.join(", ")}`);
  }
  if (typeof args.question !== "string") throw new BridgeValidationError("INVALID_QUESTION", "question must be a string");
  const question = args.question.trim();
  if (question.length === 0 || question.length > AVATAR_BRIDGE_MAX_QUESTION_CHARS) {
    throw new BridgeValidationError("INVALID_QUESTION", "question must be 1..4000 characters");
  }
  if (redactCorpusText(question, 0).redactedCount > 0) {
    throw new BridgeValidationError("SECRET_DETECTED", "question appears to contain a credential or secret");
  }
  let refs: readonly string[] = [];
  if (args.refs !== undefined) {
    if (!Array.isArray(args.refs) || args.refs.length > AVATAR_BRIDGE_MAX_REFS) {
      throw new BridgeValidationError("INVALID_REFS", "refs must be an array of at most 8 strings");
    }
    for (const ref of args.refs) {
      if (typeof ref !== "string" || ref.length === 0 || ref.length > 256) {
        throw new BridgeValidationError("INVALID_REFS", "each ref must be a 1..256 character string");
      }
      if (redactCorpusText(ref, 0).redactedCount > 0) {
        throw new BridgeValidationError("SECRET_DETECTED", "ref appears to contain a credential or secret");
      }
    }
    if (new Set(args.refs).size !== args.refs.length) throw new BridgeValidationError("INVALID_REFS", "refs must be unique");
    refs = [...args.refs];
  }
  let expiresAt: string;
  if (args.expiresAt === undefined) {
    expiresAt = normalizeBridgeExpiry(nowMs + defaultExpiresMs);
  } else {
    expiresAt = validateBridgeExpiresAt(args.expiresAt, nowMs);
    if (Date.parse(expiresAt) > nowMs + maxExpiresMs) {
      throw new BridgeValidationError("INVALID_EXPIRES_AT", "expiresAt is too far in the future");
    }
  }
  let declaredExpectedCount: number | undefined;
  if (args.expectedCount !== undefined && args.expectedCount !== null) {
    if (typeof args.expectedCount !== "number" || !Number.isInteger(args.expectedCount) || args.expectedCount < 1 || args.expectedCount > AVATAR_BRIDGE_MAX_ITEMS) {
      throw new BridgeValidationError("INVALID_EXPECTED_COUNT", "expectedCount must be an integer 1..1000");
    }
    // Model-declared expectedCount is advisory metadata only; the authoritative manifest count is
    // always the number of actually persisted requests (never a model-controlled contract).
    declaredExpectedCount = args.expectedCount;
  }
  return { kind: kind as AvatarBridgeRequestKind, question, refs, expiresAt, ...(declaredExpectedCount !== undefined ? { declaredExpectedCount } : {}) };
}

export function computeBridgeRequestHashFromFile(input: {
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly requestId: string;
  readonly nonce: string;
  readonly seq: number;
  readonly kind: string;
  readonly question: string;
  readonly refs: readonly string[];
  readonly expiresAt: string;
  readonly deferredJobId: string;
}): string {
  return computeAvatarBridgeRequestHash(input);
}

export function buildAvatarBridgeManifest(input: {
  readonly endpointId: string;
  readonly jobId: string;
  readonly remoteSessionId: string;
  readonly requests: readonly Pick<AvatarBridgeRequestFileV1, "requestId" | "requestHash" | "expiresAt">[];
}): { readonly manifest: AvatarBridgeManifestV1; readonly manifestHash: string } {
  if (!isSafeAvatarBridgeId(input.endpointId) || !isSafeAvatarBridgeId(input.jobId) || !isSafeAvatarBridgeId(input.remoteSessionId)) {
    throw new BridgeValidationError("INVALID_MANIFEST", "endpointId, jobId and remoteSessionId must be safe segments");
  }
  if (input.requests.length === 0 || input.requests.length > AVATAR_BRIDGE_MAX_ITEMS) {
    throw new BridgeValidationError("INVALID_MANIFEST", "manifest must contain 1..1000 requests");
  }
  const seen = new Set<string>();
  const items = input.requests.map((r) => {
    if (!isSafeAvatarBridgeId(r.requestId)) throw new BridgeValidationError("INVALID_MANIFEST", "invalid manifest requestId");
    if (seen.has(r.requestId)) throw new BridgeValidationError("INVALID_MANIFEST", `duplicate manifest requestId: ${r.requestId}`);
    seen.add(r.requestId);
    if (!AVATAR_SHA256_TAG_RE.test(r.requestHash)) throw new BridgeValidationError("INVALID_MANIFEST", "invalid manifest requestHash");
    if (!isIsoTimestamp(r.expiresAt)) throw new BridgeValidationError("INVALID_MANIFEST", "invalid manifest expiresAt");
    return { requestId: r.requestId, requestHash: r.requestHash, expiresAt: r.expiresAt };
  }).sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  const manifest: AvatarBridgeManifestV1 = {
    v: AVATAR_BRIDGE_MANIFEST_VERSION,
    endpointId: input.endpointId,
    jobId: input.jobId,
    remoteSessionId: input.remoteSessionId,
    expectedCount: items.length,
    items,
  };
  const manifestHash = computeAvatarBridgeManifestHash({
    endpointId: input.endpointId,
    jobId: input.jobId,
    remoteSessionId: input.remoteSessionId,
    items,
  });
  return { manifest, manifestHash };
}

export function validateAvatarBridgeManifest(
  raw: unknown,
  expected: { readonly endpointId?: string; readonly jobId?: string; readonly remoteSessionId?: string; readonly manifestHash?: string } = {},
): { readonly manifest: AvatarBridgeManifestV1; readonly manifestHash: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest must be an object");
  }
  const m = raw as Record<string, unknown>;
  const allowed = new Set(["v", "endpointId", "jobId", "remoteSessionId", "expectedCount", "items"]);
  for (const key of Object.keys(m)) {
    if (!allowed.has(key)) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `unexpected manifest field: ${key}`);
  }
  if (m.v !== AVATAR_BRIDGE_MANIFEST_VERSION) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest version mismatch");
  if (!isSafeAvatarBridgeId(m.endpointId) || !isSafeAvatarBridgeId(m.jobId) || !isSafeAvatarBridgeId(m.remoteSessionId)) {
    throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest identity unsafe");
  }
  if (expected.endpointId !== undefined && m.endpointId !== expected.endpointId) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest endpoint mismatch");
  if (expected.jobId !== undefined && m.jobId !== expected.jobId) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest job mismatch");
  if (expected.remoteSessionId !== undefined && m.remoteSessionId !== expected.remoteSessionId) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest session mismatch");
  if (!Array.isArray(m.items) || m.items.length < 1 || m.items.length > AVATAR_BRIDGE_MAX_ITEMS) {
    throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifest items must be 1..1000");
  }
  if (m.expectedCount !== m.items.length) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "expectedCount must equal items.length");
  const seen = new Set<string>();
  const items: AvatarBridgeManifestItemV1[] = m.items.map((rawItem, idx) => {
    if (rawItem === null || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `item ${idx} invalid`);
    }
    const item = rawItem as Record<string, unknown>;
    const keys = Object.keys(item);
    if (keys.length !== 3 || !keys.includes("requestId") || !keys.includes("requestHash") || !keys.includes("expiresAt")) {
      throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `item ${idx} must contain exactly requestId/requestHash/expiresAt`);
    }
    if (!isSafeAvatarBridgeId(item.requestId)) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `item ${idx} requestId invalid`);
    if (seen.has(item.requestId)) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `duplicate manifest item ${item.requestId}`);
    seen.add(item.requestId);
    if (typeof item.requestHash !== "string" || !AVATAR_SHA256_TAG_RE.test(item.requestHash)) {
      throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `item ${item.requestId} requestHash invalid`);
    }
    if (!isIsoTimestamp(item.expiresAt)) throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", `item ${item.requestId} expiresAt invalid`);
    return { requestId: item.requestId, requestHash: item.requestHash, expiresAt: item.expiresAt };
  });
  const sorted = [...items].sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0));
  const manifest: AvatarBridgeManifestV1 = {
    v: AVATAR_BRIDGE_MANIFEST_VERSION,
    endpointId: m.endpointId,
    jobId: m.jobId,
    remoteSessionId: m.remoteSessionId,
    expectedCount: items.length,
    items: sorted,
  };
  const manifestHash = computeAvatarBridgeManifestHash({
    endpointId: manifest.endpointId,
    jobId: manifest.jobId,
    remoteSessionId: manifest.remoteSessionId,
    items: sorted,
  });
  if (expected.manifestHash !== undefined && manifestHash !== expected.manifestHash) {
    throw new BridgeValidationError("BRIDGE_MANIFEST_MISMATCH", "manifestHash mismatch");
  }
  return { manifest, manifestHash };
}

/**
 * Validates the untrusted remote request file. The expected binding is checked when supplied;
 * the caller must also enforce job status/identity and final manifest inclusion.
 */
export function validateAvatarBridgeRequestFile(
  raw: unknown,
  expected: {
    readonly endpointId?: string;
    readonly jobId?: string;
    readonly remoteSessionId?: string | null;
    readonly requestId?: string;
    /** Accept past expiresAt when classifying a late/expired request; default true (caller decides). */
    readonly allowPastExpiry?: boolean;
  } = {},
): AvatarBridgeRequestFileV1 {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "request must be an object");
  }
  const r = raw as Record<string, unknown>;
  const allowed = new Set([
    "v", "endpointId", "jobId", "remoteSessionId", "requestId", "nonce", "seq",
    "request_remote_seq", "kind", "question", "refs", "expiresAt", "deferredJobId",
    "manifestHash", "requestHash", "bridgeInstanceId", "mcpJsonRpcId", "declaredExpectedCount",
  ]);
  for (const key of Object.keys(r)) {
    if (!allowed.has(key)) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", `unexpected field: ${key}`);
  }
  if (r.v !== AVATAR_BRIDGE_REQUEST_VERSION) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "request version mismatch");
  for (const key of ["endpointId", "jobId", "remoteSessionId", "requestId"]) {
    if (!isSafeAvatarBridgeId(r[key])) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", `${key} must be a safe segment`);
  }
  if (typeof r.nonce !== "string" || !NONCE_RE.test(r.nonce)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "nonce must be 32..64 lowercase hex characters");
  }
  if (!Number.isInteger(r.seq) || Number(r.seq) < 1 || Number(r.seq) > 1_000_000_000) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "seq must be an integer >= 1");
  }
  if (r.request_remote_seq !== undefined && r.request_remote_seq !== r.seq) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "request_remote_seq must equal seq");
  }
  if (typeof r.kind !== "string" || !(AVATAR_BRIDGE_ALLOWED_KINDS as readonly string[]).includes(r.kind)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "kind is not allowed");
  }
  if (typeof r.question !== "string" || r.question.trim().length < 1 || r.question.length > AVATAR_BRIDGE_MAX_QUESTION_CHARS) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "question must be 1..4000 characters");
  }
  if (redactCorpusText(r.question, 0).redactedCount > 0) {
    throw new BridgeValidationError("SECRET_DETECTED", "request question contains credential material");
  }
  if (!Array.isArray(r.refs) || r.refs.length > AVATAR_BRIDGE_MAX_REFS) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "refs must be an array (<=8)");
  }
  for (const ref of r.refs) {
    if (typeof ref !== "string" || ref.length === 0 || ref.length > 256) {
      throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "refs items must be 1..256 character strings");
    }
    if (redactCorpusText(ref, 0).redactedCount > 0) {
      throw new BridgeValidationError("SECRET_DETECTED", "request ref contains credential material");
    }
  }
  if (new Set(r.refs as readonly string[]).size !== r.refs.length) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "refs must be unique");
  }
  if (!isIsoTimestamp(r.expiresAt)) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "expiresAt must be canonical ISO-8601");
  if (r.deferredJobId !== r.jobId) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "deferredJobId must equal jobId");
  if (r.manifestHash !== undefined && r.manifestHash !== null
    && (typeof r.manifestHash !== "string" || !AVATAR_SHA256_TAG_RE.test(r.manifestHash))) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "manifestHash must be sha256:<64 hex> when present");
  }
  if (r.bridgeInstanceId !== undefined && !isSafeAvatarBridgeId(r.bridgeInstanceId)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "bridgeInstanceId invalid");
  }
  if (r.mcpJsonRpcId !== undefined && r.mcpJsonRpcId !== null
    && !(typeof r.mcpJsonRpcId === "string" || (typeof r.mcpJsonRpcId === "number" && Number.isFinite(r.mcpJsonRpcId)))) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "mcpJsonRpcId invalid");
  }
  if (r.declaredExpectedCount !== undefined
    && (typeof r.declaredExpectedCount !== "number" || !Number.isInteger(r.declaredExpectedCount)
      || r.declaredExpectedCount < 1 || r.declaredExpectedCount > AVATAR_BRIDGE_MAX_ITEMS)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "declaredExpectedCount invalid");
  }
  if (typeof r.requestHash !== "string" || !AVATAR_SHA256_TAG_RE.test(r.requestHash)) {
    throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "requestHash missing or malformed");
  }
  const computed = computeAvatarBridgeRequestHash({
    endpointId: r.endpointId as string,
    jobId: r.jobId as string,
    remoteSessionId: r.remoteSessionId as string,
    requestId: r.requestId as string,
    nonce: r.nonce as string,
    seq: Number(r.seq),
    kind: r.kind as string,
    question: r.question as string,
    refs: r.refs as readonly string[],
    expiresAt: r.expiresAt as string,
    deferredJobId: r.deferredJobId as string,
  });
  if (computed !== r.requestHash) throw new BridgeValidationError("BRIDGE_REQUEST_INVALID", "requestHash does not match canonical request");
  if (expected.endpointId !== undefined && r.endpointId !== expected.endpointId) throw new BridgeValidationError("BRIDGE_IDENTITY_MISMATCH", "endpointId mismatch");
  if (expected.jobId !== undefined && r.jobId !== expected.jobId) throw new BridgeValidationError("BRIDGE_IDENTITY_MISMATCH", "jobId mismatch");
  if (expected.remoteSessionId !== undefined && expected.remoteSessionId !== null && r.remoteSessionId !== expected.remoteSessionId) {
    throw new BridgeValidationError("BRIDGE_IDENTITY_MISMATCH", "remoteSessionId mismatch");
  }
  if (expected.requestId !== undefined && r.requestId !== expected.requestId) throw new BridgeValidationError("BRIDGE_IDENTITY_MISMATCH", "requestId filename mismatch");
  return {
    v: AVATAR_BRIDGE_REQUEST_VERSION,
    endpointId: r.endpointId as string,
    jobId: r.jobId as string,
    remoteSessionId: r.remoteSessionId as string,
    requestId: r.requestId as string,
    nonce: r.nonce as string,
    seq: Number(r.seq),
    ...(r.request_remote_seq !== undefined ? { request_remote_seq: Number(r.seq) } : {}),
    kind: r.kind as AvatarBridgeRequestKind,
    question: r.question as string,
    refs: r.refs as readonly string[],
    expiresAt: r.expiresAt as string,
    deferredJobId: r.deferredJobId as string,
    ...(r.manifestHash !== undefined ? { manifestHash: r.manifestHash as string | null } : {}),
    requestHash: r.requestHash,
    ...(r.bridgeInstanceId !== undefined ? { bridgeInstanceId: r.bridgeInstanceId as string } : {}),
    ...(r.mcpJsonRpcId !== undefined ? { mcpJsonRpcId: r.mcpJsonRpcId as string | number | null } : {}),
    ...(r.declaredExpectedCount !== undefined ? { declaredExpectedCount: r.declaredExpectedCount as number } : {}),
  };
}

function ackBase(ack: Omit<AvatarIngestAckV1, "fingerprint" | "signature" | "signerKeyId">): Record<string, unknown> {
  return {
    v: ack.v,
    bridgeRequestId: ack.bridgeRequestId,
    nonce: ack.nonce,
    requestHash: ack.requestHash,
    manifestHash: ack.manifestHash,
    ingestedAt: ack.ingestedAt,
    ackVersion: ack.ackVersion,
    endpointId: ack.endpointId,
    jobId: ack.jobId,
  };
}

export function buildAvatarIngestAck(request: Pick<AvatarBridgeRequestFileV1, "requestId" | "nonce" | "requestHash" | "manifestHash" | "endpointId" | "jobId" | "expiresAt">, ingestedAt: string): AvatarIngestAckV1 {
  if (!isIsoTimestamp(ingestedAt)) throw new BridgeValidationError("ACK_INVALID", "ingestedAt must be canonical ISO-8601");
  const manifestHash = typeof request.manifestHash === "string" && AVATAR_SHA256_TAG_RE.test(request.manifestHash)
    ? request.manifestHash
    : `sha256:${"0".repeat(64)}`;
  const base = {
    v: AVATAR_INGEST_ACK_VERSION,
    bridgeRequestId: request.requestId,
    nonce: request.nonce,
    requestHash: request.requestHash,
    manifestHash,
    ingestedAt,
    ackVersion: 1 as const,
    endpointId: request.endpointId,
    jobId: request.jobId,
  };
  const fingerprint = sha256Tag(canonicalJson(base));
  return { ...base, fingerprint };
}

export function computeAckSignaturePayload(ack: AvatarIngestAckV1): Record<string, unknown> {
  return {
    v: AVATAR_ACK_SIGNATURE_VERSION,
    ack: {
      v: ack.v, bridgeRequestId: ack.bridgeRequestId, nonce: ack.nonce, requestHash: ack.requestHash,
      manifestHash: ack.manifestHash, ingestedAt: ack.ingestedAt, ackVersion: ack.ackVersion,
      endpointId: ack.endpointId, jobId: ack.jobId, fingerprint: ack.fingerprint,
    },
  };
}

export function signAvatarIngestAck(ack: AvatarIngestAckV1, keyId: string, privateKeyPem: string): AvatarIngestAckV1 {
  const sig = cryptoSign(null, Buffer.from(canonicalJson(computeAckSignaturePayload(ack)), "utf8"), privateKeyPem).toString("base64");
  return { ...ack, signerKeyId: keyId, signature: sig };
}

export function verifyAvatarIngestAckSignature(ack: AvatarIngestAckV1, pin: AvatarAnswerTrustPin, nowMs: number = Date.now()): boolean {
  if (!ack.signerKeyId || !ack.signature || ack.signerKeyId !== pin.keyId) return false;
  if (pin.status && !["active", "grace"].includes(pin.status)) return false;
  if (pin.status === "grace" && pin.graceUntil && Date.parse(pin.graceUntil) <= nowMs) return false;
  try {
    if (pin.fingerprint && computePublicKeyFingerprint(pin.publicKeyPem) !== pin.fingerprint) return false;
    return cryptoVerify(null, Buffer.from(canonicalJson(computeAckSignaturePayload(ack)), "utf8"), pin.publicKeyPem, Buffer.from(ack.signature, "base64"));
  } catch {
    return false;
  }
}

export function validateAvatarIngestAck(
  raw: unknown,
  expectedRequest: Pick<AvatarBridgeRequestFileV1, "requestId" | "nonce" | "requestHash" | "manifestHash" | "endpointId" | "jobId">,
  trust?: readonly AvatarAnswerTrustPin[],
  nowMs: number = Date.now(),
): AvatarIngestAckV1 {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new BridgeValidationError("ACK_INVALID", "ack must be an object");
  const a = raw as Record<string, unknown>;
  for (const field of AVATAR_BRIDGE_ACK_FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(a, field)) throw new BridgeValidationError("ACK_INVALID", `ACK must not contain business field: ${field}`);
  }
  const allowed = new Set([
    "v", "bridgeRequestId", "nonce", "requestHash", "manifestHash", "ingestedAt",
    "ackVersion", "endpointId", "jobId", "fingerprint", "signerKeyId", "signature",
  ]);
  for (const key of Object.keys(a)) {
    if (!allowed.has(key)) throw new BridgeValidationError("ACK_INVALID", `ACK contains unexpected field: ${key}`);
  }
  if (a.v !== AVATAR_INGEST_ACK_VERSION) throw new BridgeValidationError("ACK_INVALID", "ack version mismatch");
  if (a.ackVersion !== 1) throw new BridgeValidationError("ACK_INVALID", "ackVersion must be 1");
  if (!isIsoTimestamp(a.ingestedAt)) throw new BridgeValidationError("ACK_INVALID", "ingestedAt invalid");
  if (a.bridgeRequestId !== expectedRequest.requestId || a.nonce !== expectedRequest.nonce
    || a.requestHash !== expectedRequest.requestHash || a.endpointId !== expectedRequest.endpointId || a.jobId !== expectedRequest.jobId) {
    throw new BridgeValidationError("ACK_INVALID", "ACK does not match the expected request identity");
  }
  const manifestHash = typeof expectedRequest.manifestHash === "string" && AVATAR_SHA256_TAG_RE.test(expectedRequest.manifestHash)
    ? expectedRequest.manifestHash
    : `sha256:${"0".repeat(64)}`;
  if (a.manifestHash !== manifestHash) throw new BridgeValidationError("ACK_INVALID", "ACK manifestHash mismatch");
  const expectedFingerprint = sha256Tag(canonicalJson({
    v: a.v, bridgeRequestId: a.bridgeRequestId, nonce: a.nonce, requestHash: a.requestHash,
    manifestHash: a.manifestHash, ingestedAt: a.ingestedAt, ackVersion: a.ackVersion,
    endpointId: a.endpointId, jobId: a.jobId,
  }));
  if (a.fingerprint !== expectedFingerprint) throw new BridgeValidationError("ACK_INVALID", "ACK fingerprint mismatch");
  const ack = a as unknown as AvatarIngestAckV1;
  if (trust !== undefined) {
    if (!ack.signerKeyId) throw new BridgeValidationError("UNTRUSTED_KEY", "ACK missing signerKeyId");
    const pins = trust.filter((p) => p.keyId === ack.signerKeyId);
    if (pins.length !== 1) throw new BridgeValidationError("UNTRUSTED_KEY", "ACK signer key is not pinned exactly once");
    const pin = pins[0]!;
    if (pin.status && !["active", "grace"].includes(pin.status)) throw new BridgeValidationError("UNTRUSTED_KEY", "ACK signer key is revoked/retired");
    if (pin.status === "grace" && pin.graceUntil && Date.parse(pin.graceUntil) <= nowMs) throw new BridgeValidationError("UNTRUSTED_KEY", "ACK signer key grace window expired");
    if (!verifyAvatarIngestAckSignature(ack, pin, nowMs)) throw new BridgeValidationError("ANSWER_SIGNATURE_INVALID", "ACK signature invalid");
  }
  return ack;
}

export function computeBridgeAnswerHash(
  bridgeRequestId: string,
  answerVersion: number,
  answerJson: Record<string, unknown>,
): string {
  if (!Number.isInteger(answerVersion) || answerVersion < 1) throw new Error("answerVersion must be >= 1");
  return sha256Tag(canonicalJson({
    v: "avatar-bridge-answer-v1",
    bridgeRequestId,
    answerVersion,
    answer: answerJson,
  }));
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  const key = createPublicKey(publicKeyPem);
  const der = key.export({ type: "spki", format: "der" });
  return sha256Tag(der);
}

export function signAvatarAnswerPayload(payload: AvatarAnswerSignedPayloadV1, privateKeyPem: string): string {
  return cryptoSign(null, Buffer.from(canonicalJson(payload), "utf8"), privateKeyPem).toString("base64");
}

export function verifyAvatarAnswerSignedPayload(payload: AvatarAnswerSignedPayloadV1, signatureBase64: string, publicKeyPem: string): boolean {
  try {
    return cryptoVerify(null, Buffer.from(canonicalJson(payload), "utf8"), publicKeyPem, Buffer.from(signatureBase64, "base64"));
  } catch {
    return false;
  }
}

export function verifyStoredAvatarAnswerSignature(
  stored: unknown,
  trust: readonly AvatarAnswerTrustPin[],
  nowMs: number,
  expected?: {
    readonly endpointId?: string;
    readonly jobId?: string;
    readonly remoteSessionId?: string | null;
    readonly bridgeRequestId?: string;
    readonly nonce?: string;
    readonly requestRemoteSeq?: number;
    readonly requestHash?: string;
    readonly answerVersion?: number;
    readonly answerHash?: string;
    readonly answerStatus?: string;
  },
): { readonly ok: true; readonly signature: AvatarStoredAnswerSignatureV1; readonly pin: AvatarAnswerTrustPin }
  | { readonly ok: false; readonly code: "UNTRUSTED_KEY" | "ANSWER_SIGNATURE_INVALID" | "ANSWER_EXPIRED"; readonly message: string } {
  if (stored === null || typeof stored !== "object" || Array.isArray(stored)) {
    return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signature envelope missing" };
  }
  const s = stored as Partial<AvatarStoredAnswerSignatureV1>;
  const p = s.payload as Partial<AvatarAnswerSignedPayloadV1> | undefined;
  if (s.v !== AVATAR_ANSWER_SIGNATURE_VERSION || s.alg !== "ed25519" || !p || typeof s.signature !== "string" || typeof s.keyId !== "string") {
    return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signature envelope malformed" };
  }
  if (p.keyId !== s.keyId) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "payload keyId differs from signature keyId" };
  const matching = trust.filter((x) => x.keyId === s.keyId);
  if (matching.length !== 1) return { ok: false, code: "UNTRUSTED_KEY", message: "signature keyId is not pinned exactly once" };
  const pin = matching[0]!;
  if (pin.status && !["active", "grace"].includes(pin.status)) return { ok: false, code: "UNTRUSTED_KEY", message: "pinned key is revoked/retired" };
  if (pin.status === "grace" && pin.graceUntil && Date.parse(pin.graceUntil) <= nowMs) {
    return { ok: false, code: "UNTRUSTED_KEY", message: "grace window for key expired" };
  }
  if (s.fingerprint !== pin.fingerprint) return { ok: false, code: "UNTRUSTED_KEY", message: "key fingerprint is not the pinned fingerprint" };
  let actualFp: string;
  try { actualFp = computePublicKeyFingerprint(pin.publicKeyPem); } catch { return { ok: false, code: "UNTRUSTED_KEY", message: "pinned public key is malformed" }; }
  if (actualFp !== pin.fingerprint) return { ok: false, code: "UNTRUSTED_KEY", message: "pinned public key fingerprint mismatch" };
  const expiryMs = Date.parse(p.expiresAt ?? "");
  if (!Number.isFinite(expiryMs) || expiryMs <= nowMs) return { ok: false, code: "ANSWER_EXPIRED", message: "signed answer payload has expired" };
  if (expected?.endpointId !== undefined && p.endpointId !== expected.endpointId) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed endpoint mismatch" };
  if (expected?.jobId !== undefined && p.jobId !== expected.jobId) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed job mismatch" };
  if (expected?.remoteSessionId !== undefined && expected.remoteSessionId !== null && p.remoteSessionId !== expected.remoteSessionId) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed session mismatch" };
  if (expected?.bridgeRequestId !== undefined && p.bridgeRequestId !== expected.bridgeRequestId) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed bridgeRequestId mismatch" };
  if (expected?.nonce !== undefined && p.nonce !== expected.nonce) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed nonce mismatch" };
  if (expected?.requestRemoteSeq !== undefined && p.requestRemoteSeq !== expected.requestRemoteSeq) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed seq mismatch" };
  if (expected?.requestHash !== undefined && p.requestHash !== expected.requestHash) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed requestHash mismatch" };
  if (expected?.answerVersion !== undefined && p.answerVersion !== expected.answerVersion) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed answerVersion mismatch" };
  if (expected?.answerHash !== undefined && p.answerHash !== expected.answerHash) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed answerHash mismatch" };
  if (expected?.answerStatus !== undefined && p.answerStatus !== expected.answerStatus) return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "signed answerStatus mismatch" };
  if (!verifyAvatarAnswerSignedPayload(p as AvatarAnswerSignedPayloadV1, s.signature, pin.publicKeyPem)) {
    return { ok: false, code: "ANSWER_SIGNATURE_INVALID", message: "Ed25519 answer signature verification failed" };
  }
  return { ok: true, signature: s as AvatarStoredAnswerSignatureV1, pin };
}

export function computeRetryConfirmationHash(input: {
  readonly oldRequestId: string;
  readonly oldAnswerVersion: number;
  readonly answerHash: string;
  readonly targetId: string;
  readonly targetVersion: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly confirmedBy: string;
  readonly action?: "retry_from_bridge";
}): string {
  return sha256Tag(canonicalJson({
    action: input.action ?? "retry_from_bridge",
    oldRequestId: input.oldRequestId,
    oldAnswerVersion: input.oldAnswerVersion,
    answerHash: input.answerHash,
    targetId: input.targetId,
    targetVersion: input.targetVersion,
    grantId: input.grantId,
    grantVersion: input.grantVersion,
    confirmedBy: input.confirmedBy,
  }));
}

export function computeGrantFingerprint(input: {
  readonly allowedKinds: readonly string[];
  readonly subject: { readonly endpointId: string; readonly membershipId: string; readonly projectId: string; readonly botId: string };
  readonly policies: readonly unknown[];
  readonly expiresAt: string;
}): string {
  const policies = [...input.policies].map((p) => {
    if (p !== null && typeof p === "object" && !Array.isArray(p)) {
      const o = p as Record<string, unknown>;
      return {
        policyId: o.policyId ?? null,
        subjectKind: o.subjectKind ?? null,
        subjectId: o.subjectId ?? null,
        capability: o.capability ?? null,
        scopeKind: o.scopeKind ?? null,
        scopeId: o.scopeId ?? null,
        effect: o.effect ?? null,
        constraints: o.constraints ?? {},
        expiresAt: o.expiresAt ?? null,
        revokedAt: o.revokedAt ?? null,
      };
    }
    return p;
  }).sort((a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0));
  return sha256Tag(canonicalJson({
    v: "avatar-bridge-grant-v1",
    allowedKinds: [...input.allowedKinds].sort(),
    subject: input.subject,
    policies,
    expiresAt: input.expiresAt,
  }));
}
