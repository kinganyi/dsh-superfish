/**
 * SuperFish v3.1 Pure Domain — Key Result (KR) Governance.
 *
 * Owner-only definition approval / editing / acceptance; AI can only propose a KR definition or
 * submit delivery evidence. Zero node:* / host / app / storage dependencies.
 *
 * Evidence contract (`requiredKinds`, `minValidDeliveries`):
 *  - `requiredKinds` is a NON-EMPTY subset of `["link", "path"]`. Every listed kind must have at
 *    least one accepted, still-valid delivery before the KR can reach `achieved`.
 *  - `minValidDeliveries` (default 1, 1..10) is the minimum number of accepted valid deliveries.
 *  - The SQL default `{"requiredKinds":["link","path"]}` only covers legacy rows between migration
 *    and Owner adoption; every new proposal / Owner-created KR must declare `requiredKinds`
 *    explicitly (at least one of link / path).
 */
import { hasPathTraversal } from "./path-utils.ts";

export type KrLifecycle =
  | "legacy_unreviewed"
  | "active"
  | "pending_acceptance"
  | "achieved"
  | "rework"
  | "retired";

export type KrLegacyStatus = "pending" | "in_progress" | "at_risk" | "achieved";
export type KrDeliveryKind = "link" | "path";

export interface KrDeliverableSpec {
  readonly requiredKinds: readonly KrDeliveryKind[];
  readonly minValidDeliveries: number;
}

export type KrProposalKind = "create" | "revise" | "adopt_legacy";
export type KrProposalStatus = "proposed" | "approved" | "rejected" | "superseded" | "withdrawn";
export type KrDeliveryLifecycle = "submitted" | "accepted" | "rejected" | "superseded" | "withdrawn";
export type KrValidationStatus = "valid" | "invalid";
export type KrProposedByKind = "bot" | "human" | "panel";
export type KrNudgeReason = "no_delivery" | "acceptance_waiting" | "rework";

export const KR_LIFECYCLES: readonly KrLifecycle[] = [
  "legacy_unreviewed",
  "active",
  "pending_acceptance",
  "achieved",
  "rework",
  "retired",
];
export const KR_PROPOSAL_KINDS: readonly KrProposalKind[] = ["create", "revise", "adopt_legacy"];
export const KR_PROPOSAL_STATUSES: readonly KrProposalStatus[] = [
  "proposed",
  "approved",
  "rejected",
  "superseded",
  "withdrawn",
];
export const KR_DELIVERY_KINDS: readonly KrDeliveryKind[] = ["link", "path"];
export const KR_DELIVERY_LIFECYCLES: readonly KrDeliveryLifecycle[] = [
  "submitted",
  "accepted",
  "rejected",
  "superseded",
  "withdrawn",
];
export const KR_LEGACY_STATUSES: readonly KrLegacyStatus[] = ["pending", "in_progress", "at_risk", "achieved"];

export const MAX_KR_LINK_LENGTH = 2048;
export const MAX_KR_ARTIFACT_PATH_LENGTH = 4096;
export const DEFAULT_KR_ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_KR_STALE_AFTER_HOURS = 72;
/**
 * Error code for definition edits / revise proposals against an `achieved` key result.
 * An achieved KR is frozen: the Owner must `reopenKeyResult` it first (which supersedes the
 * accepted deliveries and clears achieved_*), then edit / re-propose / re-accept.
 */
export const KR_ACHIEVED_REOPEN_REQUIRED = "KR_ACHIEVED_REOPEN_REQUIRED";

export interface KrProposalView {
  readonly proposalId: string;
  readonly projectId: string;
  readonly krId: string | null;
  readonly baseVersion: number;
  readonly kind: KrProposalKind;
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly requiredKinds: readonly KrDeliveryKind[];
  readonly deliverableSpec: KrDeliverableSpec;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly ownerBotId: string | null;
  readonly ownerBotName: string | null;
  readonly dueAt: string | null;
  readonly rationale: string;
  readonly openQuestions: readonly string[];
  readonly sourceMessageId: string | null;
  readonly proposedByKind: KrProposedByKind;
  readonly proposedById: string;
  readonly status: KrProposalStatus;
  readonly appliedKrId: string | null;
  readonly appliedVersion: number | null;
  readonly editedByOwner: boolean;
  readonly adoptedSnapshot: Record<string, unknown> | null;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KrDeliveryView {
  readonly deliveryId: string;
  readonly krId: string;
  readonly projectId: string;
  readonly kind: KrDeliveryKind;
  readonly targetText: string;
  readonly targetUrl: string | null;
  readonly rootId: string | null;
  readonly relPath: string | null;
  readonly absPath: string | null;
  readonly sha256: string | null;
  readonly sizeBytes: number | null;
  readonly mtimeMs: number | null;
  readonly validationStatus: KrValidationStatus;
  readonly validation: Record<string, unknown>;
  readonly lastCheckedAt: string | null;
  readonly lifecycle: KrDeliveryLifecycle;
  readonly supersedesDeliveryId: string | null;
  readonly submittedByKind: KrProposedByKind;
  readonly submittedById: string;
  readonly note: string;
  readonly decidedBy: string | null;
  readonly decidedAt: string | null;
  readonly decisionNote: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Derived from stored validation JSON: an accepted path delivery whose on-disk evidence changed. */
  readonly evidenceChanged: boolean;
  readonly shortSha: string | null;
}

export interface KrNudgeCandidateView {
  readonly krId: string;
  readonly projectId: string;
  readonly projectKey: string;
  readonly streamId: string | null;
  readonly streamName: string | null;
  readonly title: string;
  readonly lifecycle: KrLifecycle;
  readonly ownerBotId: string | null;
  readonly ownerBotName: string | null;
  readonly ownerIsActiveMember: boolean;
  readonly streamLeaderBotId: string | null;
  readonly streamLeaderBotName: string | null;
  readonly pmBotId: string | null;
  readonly pmBotName: string | null;
  readonly dueAt: string | null;
  readonly latestDeliveryAt: string | null;
  readonly validDeliveryCount: number;
  readonly pendingAcceptanceCount: number;
  readonly openProposalCount: number;
  readonly nudgeReason: KrNudgeReason;
  readonly suggestedTargetKind: "owner" | "bot";
  readonly suggestedBotId: string | null;
}

// ── Deliverable spec ─────────────────────────────────────────────────────────

export type DeliverableSpecParseResult =
  | { readonly ok: true; readonly spec: KrDeliverableSpec }
  | { readonly ok: false; readonly code: string; readonly message: string };

/**
 * Parses `requiredKinds` (array) or `{ requiredKinds, minValidDeliveries? }` into a normalized spec.
 * `requiredKinds` must be a non-empty subset of ["link","path"] — at least one kind is mandatory.
 */
export function parseDeliverableSpec(input: unknown): DeliverableSpecParseResult {
  let rawKinds: unknown;
  let rawMin: unknown = undefined;
  if (Array.isArray(input)) {
    rawKinds = input;
  } else if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    rawKinds = obj.requiredKinds;
    rawMin = obj.minValidDeliveries;
  } else {
    rawKinds = input;
  }
  if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
    return {
      ok: false,
      code: "INVALID_KR_DELIVERABLE_SPEC",
      message: "requiredKinds 必填且不能为空：至少要求一种交付证据类型（link 和/或 path）",
    };
  }
  const kinds: KrDeliveryKind[] = [];
  for (const item of rawKinds) {
    const kind = typeof item === "string" ? item.trim().toLowerCase() : "";
    if (kind !== "link" && kind !== "path") {
      return {
        ok: false,
        code: "INVALID_KR_DELIVERABLE_SPEC",
        message: `requiredKinds 仅支持 link / path，收到：${String(item)}`,
      };
    }
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  if (kinds.length === 0) {
    return {
      ok: false,
      code: "INVALID_KR_DELIVERABLE_SPEC",
      message: "requiredKinds 必填且不能为空：至少要求一种交付证据类型（link 和/或 path）",
    };
  }
  let minValidDeliveries = 1;
  if (rawMin !== undefined && rawMin !== null) {
    const num = typeof rawMin === "number" ? rawMin : Number(rawMin);
    if (!Number.isInteger(num) || num < 1 || num > 10) {
      return {
        ok: false,
        code: "INVALID_KR_DELIVERABLE_SPEC",
        message: "minValidDeliveries 必须是 1..10 的整数",
      };
    }
    minValidDeliveries = num;
  }
  if (minValidDeliveries > kinds.length) {
    return {
      ok: false,
      code: "INVALID_KR_DELIVERABLE_SPEC",
      message: `minValidDeliveries（${minValidDeliveries}）不能超过 requiredKinds 的种类数（${kinds.length}）：每类证据验收后只保留最近一条 accepted，旧 accepted 自动 superseded`,
    };
  }
  return { ok: true, spec: { requiredKinds: kinds, minValidDeliveries } };
}

export function serializeDeliverableSpec(spec: KrDeliverableSpec): string {
  return JSON.stringify({ requiredKinds: [...spec.requiredKinds], minValidDeliveries: spec.minValidDeliveries });
}

export function parseStoredDeliverableSpec(json: unknown): KrDeliverableSpec {
  let parsed: unknown = json;
  if (typeof json === "string") {
    try {
      parsed = JSON.parse(json);
    } catch {
      parsed = null;
    }
  }
  const res = parseDeliverableSpec(parsed);
  return res.ok ? res.spec : { requiredKinds: ["link", "path"], minValidDeliveries: 1 };
}

// ── Definition / due date validation ────────────────────────────────────────

export interface KrDefinitionFields {
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
}

export type KrDefinitionValidation =
  | { readonly ok: true; readonly value: KrDefinitionFields }
  | { readonly ok: false; readonly code: "INVALID_KR_PROPOSAL"; readonly message: string };

export function validateKrDefinitionFields(input: {
  readonly title?: unknown;
  readonly deliverable?: unknown;
  readonly visibleOutcome?: unknown;
  readonly acceptance?: unknown;
}): KrDefinitionValidation {
  const title = typeof input.title === "string" ? input.title.trim() : "";
  const deliverable = typeof input.deliverable === "string" ? input.deliverable.trim() : "";
  const visibleOutcome = typeof input.visibleOutcome === "string" ? input.visibleOutcome.trim() : "";
  const acceptance = typeof input.acceptance === "string" ? input.acceptance.trim() : "";
  const missing: string[] = [];
  if (!title) missing.push("title（要达成什么）");
  if (!deliverable) missing.push("deliverable（要交付什么）");
  if (!visibleOutcome) missing.push("visibleOutcome（最终看到什么：页面/文件/视频/链接）");
  if (!acceptance) missing.push("acceptance（怎样算完成 / 验收标准）");
  if (missing.length > 0) {
    return {
      ok: false,
      code: "INVALID_KR_PROPOSAL",
      message: `KR 定义四要素必填：${missing.join("、")}`,
    };
  }
  if (title.length > 300) {
    return { ok: false, code: "INVALID_KR_PROPOSAL", message: "title 最长 300 字符" };
  }
  for (const [label, value] of [
    ["deliverable", deliverable],
    ["visibleOutcome", visibleOutcome],
    ["acceptance", acceptance],
  ] as const) {
    if (value.length > 8000) {
      return { ok: false, code: "INVALID_KR_PROPOSAL", message: `${label} 最长 8000 字符` };
    }
  }
  return {
    ok: true,
    value: { title, deliverable, visibleOutcome, acceptance },
  };
}

export type DueAtNormalization =
  | { readonly ok: true; readonly value: string | null }
  | { readonly ok: false; readonly code: "INVALID_DUE_AT"; readonly message: string };

export function normalizeDueAt(raw: unknown): DueAtNormalization {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_DUE_AT", message: "dueAt 必须是 ISO 日期时间字符串或 null" };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    return { ok: false, code: "INVALID_DUE_AT", message: `dueAt 不是合法日期时间：${trimmed}` };
  }
  return { ok: true, value: new Date(ms).toISOString() };
}

export function normalizeOpenQuestions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.trim();
    if (clean.length === 0) continue;
    out.push(clean.slice(0, 1000));
    if (out.length >= 30) break;
  }
  return out;
}

// ── Link / artifact path syntax (pure) ──────────────────────────────────────

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

export type LinkValidation =
  | { readonly ok: true; readonly targetUrl: string }
  | { readonly ok: false; readonly code: "INVALID_LINK_TARGET"; readonly message: string };

/**
 * Strict http/https-only link validation. The server NEVER fetches links (no SSRF): Owner reviews
 * the URL manually. Rejects credentials in URL, javascript/file/data/ftp, UNC/backslash tricks,
 * control characters and anything longer than 2048 characters.
 */
export function validateLinkTarget(raw: unknown): LinkValidation {
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接交付必须是字符串 URL" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接不能为空" };
  }
  if (trimmed.length > MAX_KR_LINK_LENGTH) {
    return {
      ok: false,
      code: "INVALID_LINK_TARGET",
      message: `链接长度超过上限 ${MAX_KR_LINK_LENGTH} 字符`,
    };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接包含控制字符" };
  }
  if (trimmed.includes("\\") || trimmed.startsWith("//")) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "不接受 UNC/反斜杠链接，仅支持标准 http/https URL" };
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接不是合法的 URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return {
      ok: false,
      code: "INVALID_LINK_TARGET",
      message: `链接协议仅允许 http/https，拒绝 ${url.protocol.replace(/:$/, "")}`,
    };
  }
  if (!url.hostname) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接缺少主机名" };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: "链接内嵌凭据（username/password）被拒绝" };
  }
  const href = url.toString();
  if (href.length > MAX_KR_LINK_LENGTH) {
    return { ok: false, code: "INVALID_LINK_TARGET", message: `链接长度超过上限 ${MAX_KR_LINK_LENGTH} 字符` };
  }
  return { ok: true, targetUrl: href };
}

export type ArtifactTargetSyntax =
  | { readonly ok: true; readonly target: string; readonly absolute: boolean }
  | { readonly ok: false; readonly code: "INVALID_ARTIFACT_PATH"; readonly message: string };

/**
 * Pure syntax gate for an artifacts-area target: accepts a root-relative path or an absolute path
 * (still verified against realpath containment by the fs verifier). Rejects NUL / control chars,
 * `..` traversal segments, backslash-UNC and drive-relative forms.
 */
export function validateArtifactTargetSyntax(raw: unknown): ArtifactTargetSyntax {
  if (typeof raw !== "string") {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "文件交付路径必须是字符串" };
  }
  const target = raw.trim();
  if (target.length === 0) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "文件路径不能为空" };
  }
  if (target.length > MAX_KR_ARTIFACT_PATH_LENGTH) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "文件路径过长" };
  }
  if (CONTROL_CHARS_RE.test(target)) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "文件路径包含 NUL 或控制字符" };
  }
  if (target.startsWith("\\\\") || target.startsWith("//")) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "不接受 UNC 网络路径作为成果文件" };
  }
  if (hasPathTraversal(target)) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "文件路径包含非法穿越段 .. 或 NUL" };
  }
  if (/^[A-Za-z]:(?![\\/])/.test(target)) {
    return { ok: false, code: "INVALID_ARTIFACT_PATH", message: "不接受盘符相对路径（如 C:foo）" };
  }
  const absolute = /^[A-Za-z]:[\\/]/.test(target) || target.startsWith("/");
  return { ok: true, target, absolute };
}

// ── Lifecycle / permission matrix ───────────────────────────────────────────

const LIFECYCLE_TRANSITIONS: Readonly<Record<KrLifecycle, readonly KrLifecycle[]>> = {
  legacy_unreviewed: ["active", "retired"],
  active: ["pending_acceptance", "retired"],
  pending_acceptance: ["achieved", "rework", "active", "retired"],
  rework: ["pending_acceptance", "retired"],
  achieved: ["active", "retired"],
  retired: ["active"],
};

export function isValidKrLifecycleTransition(from: KrLifecycle, to: KrLifecycle): boolean {
  if (from === to) return false;
  return LIFECYCLE_TRANSITIONS[from]?.includes(to) === true;
}

export function krLifecycleAllowsSubmission(lifecycle: KrLifecycle): boolean {
  return lifecycle === "active" || lifecycle === "rework" || lifecycle === "pending_acceptance";
}

/** Deliveries that count toward acceptance: lifecycle accepted AND validation_status valid. */
export function deliveryCountsAsAcceptedEvidence(d: Pick<KrDeliveryView, "lifecycle" | "validationStatus">): boolean {
  return d.lifecycle === "accepted" && d.validationStatus === "valid";
}

/**
 * Evaluates whether the accepted valid deliveries satisfy the KR's deliverable spec.
 * Pure: used both by the store transaction and tests.
 */
export function evaluateKrEvidenceAcceptance(
  spec: KrDeliverableSpec,
  deliveries: readonly Pick<KrDeliveryView, "kind" | "lifecycle" | "validationStatus">[],
): { readonly satisfied: boolean; readonly missingKinds: readonly KrDeliveryKind[]; readonly acceptedCount: number } {
  const accepted = deliveries.filter((d) => deliveryCountsAsAcceptedEvidence(d));
  const presentKinds = new Set(accepted.map((d) => d.kind));
  const missingKinds = spec.requiredKinds.filter((k) => !presentKinds.has(k));
  const satisfied = missingKinds.length === 0 && accepted.length >= spec.minValidDeliveries;
  return { satisfied, missingKinds, acceptedCount: accepted.length };
}

/**
 * Submission permission matrix (pure). Owner is always allowed (HTTP route only). Bots:
 *  - PM: any KR in the project.
 *  - Leader: only a KR bound to their own stream.
 *  - KR owner BOT: only when it is an ACTIVE project member and `owner_bot_id === actorId`.
 *  - Worker (not the KR owner BOT): denied.
 */
export function canSubmitKrDelivery(params: {
  readonly ownerAuthorized: boolean;
  readonly callerRole: "pm" | "leader" | "worker" | null;
  readonly callerStreamId: string | null;
  readonly actorId: string;
  readonly krStreamId: string | null;
  readonly krOwnerBotId: string | null;
  readonly callerIsActiveMember: boolean;
}): { readonly allowed: boolean; readonly reason: string } {
  if (params.ownerAuthorized) return { allowed: true, reason: "owner" };
  if (params.callerRole === "pm") return { allowed: true, reason: "pm" };
  if (
    params.callerRole === "leader"
    && params.callerStreamId !== null
    && params.krStreamId !== null
    && params.callerStreamId === params.krStreamId
  ) {
    return { allowed: true, reason: "stream_leader" };
  }
  if (
    params.callerIsActiveMember
    && params.krOwnerBotId !== null
    && params.actorId === params.krOwnerBotId
  ) {
    return { allowed: true, reason: "kr_owner_bot" };
  }
  return {
    allowed: false,
    reason: "仅 Owner、项目 PM、本工作线 Leader（仅本线 KR）或该 KR 的负责 BOT（须为活跃项目成员）可提交交付证据",
  };
}

/** Submission / acceptance fact calculator for nudge candidates (pure). */
export function deriveKrNudgeReason(params: {
  readonly lifecycle: KrLifecycle;
  readonly dueAt: string | null;
  readonly createdAt: string;
  readonly validDeliveryCount: number;
  readonly nowMs: number;
  readonly staleAfterHours?: number;
}): KrNudgeReason | null {
  if (params.lifecycle === "pending_acceptance") return "acceptance_waiting";
  if (params.lifecycle === "rework") return "rework";
  if (params.lifecycle !== "active") return null;
  if (params.dueAt) {
    const dueMs = Date.parse(params.dueAt);
    if (Number.isFinite(dueMs) && dueMs <= params.nowMs) return "no_delivery";
  }
  if (params.validDeliveryCount === 0) {
    const createdMs = Date.parse(params.createdAt);
    const thresholdMs = (params.staleAfterHours ?? DEFAULT_KR_STALE_AFTER_HOURS) * 3600 * 1000;
    if (Number.isFinite(createdMs) && params.nowMs - createdMs >= thresholdMs) return "no_delivery";
  }
  return null;
}

// ── Delivery verifier port (implemented in src/app/kr-delivery-verifier.ts) ──

export interface KrVerificationRoot {
  readonly rootId: string;
  readonly projectId: string;
  readonly path: string;
  readonly purpose: string;
}

export interface KrDeliveryVerifyInput {
  readonly kind: KrDeliveryKind;
  readonly target: string;
  readonly roots: readonly KrVerificationRoot[];
}

export type KrDeliveryVerifyResult =
  | { readonly ok: true; readonly kind: "link"; readonly targetUrl: string }
  | {
      readonly ok: true;
      readonly kind: "path";
      readonly rootId: string;
      readonly relPath: string;
      readonly absPath: string;
      readonly sha256: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }
  | { readonly ok: false; readonly code: string; readonly message: string };

export interface KrDeliveryVerifierPort {
  readonly maxFileSizeBytes: number;
  verifyDelivery(input: KrDeliveryVerifyInput): KrDeliveryVerifyResult;
  verifyArtifactRoot(path: string): { readonly ok: true; readonly realPath: string } | { readonly ok: false; readonly code: string; readonly message: string };
}

export const KR_VERIFICATION_ERROR_CODES: readonly string[] = [
  "ARTIFACT_AREA_NOT_BOUND",
  "OUTSIDE_ARTIFACT_AREA",
  "NOT_A_FILE",
  "EMPTY_FILE",
  "TOO_LARGE",
  "HASH_FAILED",
  "INVALID_LINK_TARGET",
  "INVALID_ARTIFACT_PATH",
  "KR_EVIDENCE_CHANGED",
  "ARTIFACT_ROOT_NOT_FOUND",
  "ARTIFACT_ROOT_NOT_DIRECTORY",
];

// ── Storage-port input/result shapes (structural, shared by storage-port & store) ──

export interface KrProposalEdits {
  readonly title?: string;
  readonly deliverable?: string;
  readonly visibleOutcome?: string;
  readonly acceptance?: string;
  readonly requiredKinds?: unknown;
  readonly deliverableSpec?: unknown;
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
}

export interface KrProposalCreateInput {
  readonly projectKey: string;
  readonly krId?: string | null;
  readonly baseVersion?: number;
  readonly title: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly spec: KrDeliverableSpec;
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
  readonly rationale: string;
  readonly openQuestions: readonly string[];
  readonly sourceMessageId?: string | null;
  readonly proposedByKind: KrProposedByKind;
  readonly proposedById: string;
}

export interface KrDeliverySubmitStoreInput {
  readonly krId: string;
  readonly projectId?: string;
  readonly kind: KrDeliveryKind;
  readonly targetText: string;
  readonly verified: Extract<KrDeliveryVerifyResult, { readonly ok: true }>;
  readonly note: string;
  readonly supersedesDeliveryId?: string | null;
  readonly submittedByKind: KrProposedByKind;
  readonly submittedById: string;
}

export interface KrSettleProposalStoreResult {
  readonly proposal: KrProposalView;
  readonly keyResult: import("./projects.ts").ProjectKeyResultView;
  readonly supersededProposalIds: readonly string[];
}

export interface KrAcceptDeliveryStoreResult {
  readonly delivery: KrDeliveryView;
  readonly keyResult: import("./projects.ts").ProjectKeyResultView;
  readonly achieved: boolean;
  readonly missingKinds: readonly KrDeliveryKind[];
  readonly acceptedCount: number;
}

export interface KrAdoptLegacyStoreInput {
  readonly krId: string;
  readonly title?: string;
  readonly deliverable: string;
  readonly visibleOutcome: string;
  readonly acceptance: string;
  readonly spec: KrDeliverableSpec;
  readonly streamId?: string | null;
  readonly ownerBotId?: string | null;
  readonly dueAt?: string | null;
  readonly note: string;
  readonly actorId: string;
}

export interface KrCreateStoreInput {
  readonly projectKey: string;
  readonly fields: KrDefinitionFields;
  readonly spec: KrDeliverableSpec;
  readonly streamId: string | null;
  readonly ownerBotId: string | null;
  readonly dueAt: string | null;
  readonly actorId: string;
}

export interface KrUpdateDefinitionStoreInput {
  readonly krId: string;
  readonly expectedVersion: number;
  readonly fields: KrDefinitionFields;
  readonly spec: KrDeliverableSpec;
  readonly streamId: string | null;
  readonly ownerBotId: string | null;
  readonly dueAt: string | null;
  readonly actorId: string;
}
