import type {
  LinkApp,
  LinkCapabilities,
  LinkCheck,
  LinkDriver,
  LinkEvidence,
  LinkMode,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
  LinkBinding,
} from "../../shared/agent-link.ts";
import { linkAccountNeedsConfirmation } from "../../shared/agent-link.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { unwrapRawSqliteDb, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import {
  AgentLinkError,
  AgentLinkStore,
  assertBindPrecondition,
  isInactiveBindingStatus,
  parseBindingIdentityPin,
  type AgentLinkBindingStatus,
  type AgentLinkErrorCode,
  type AgentLinkRequestStatus,
  type AgentLinkTargetStatus,
  type BindingIdentityPin,
  type StoredBinding,
  type StoredRequest,
  type StoredTarget,
  type StoredTurn,
} from "../../storage/agent-link-store.ts";

export { AgentLinkError };
export type { AgentLinkErrorCode, AgentLinkBindingStatus, AgentLinkTargetStatus };

export const LINK_TIER_ORDER: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
export const LINK_APPS: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
export const LINK_EVIDENCE: readonly LinkEvidence[] = ["available", "unsupported", "unknown", "offline", "auth", "setup"];
export const CONTEXT_TRUNCATED_NOTICE = "上下文超出长度限制，已裁剪较早的对话，仅附带最近的内容。";

export const DEFAULT_AGENT_LINK_LIMITS = {
  maxInputChars: 32_000,
  maxContextChars: 12_000,
  maxContextTurns: 24,
  maxNotesChars: 8_000,
} as const;

// One in-flight set per physical database handle, shared by short-lived service instances in
// this process. A reopened handle / restarted process starts empty and recovers interrupted
// dispatches instead of treating them as live.
const inFlightByDb = new WeakMap<object, Set<string>>();

function inFlightSet(db: SqlDatabase): Set<string> {
  const key = unwrapRawSqliteDb(db) as unknown as object;
  let set = inFlightByDb.get(key);
  if (!set) {
    set = new Set<string>();
    inFlightByDb.set(key, set);
  }
  return set;
}

export interface LinkTierRecommendation {
  tier: LinkTier | null;
  evidence: LinkEvidence | null;
  blockedBy: LinkTier | null;
  reason: "available" | "blocked" | "none";
}

export type AgentLinkAction = "inspect" | "create" | "send" | "observe" | "notes";

export interface AgentLinkAuthorization {
  action: AgentLinkAction;
  sessionUid: string;
  scope: LinkScope;
  tier: LinkTier;
  mode: LinkMode;
  requestId?: string;
  generation?: number;
  nativeId?: string | null;
  /** Exact notes array for this send when action === "notes"; absent for other actions. */
  notes?: readonly string[];
}

export type AgentLinkAuthorizer = (
  context: AgentLinkAuthorization,
  notes?: readonly string[],
) => boolean | Promise<boolean>;

export interface AgentLinkServiceOptions {
  /** Re-checked immediately before every external driver call. Defaults to allowing registered drivers. */
  authorize?: AgentLinkAuthorizer;
  /** Notes are independently re-checked; without this hook notes are denied. */
  authorizeNotes?: AgentLinkAuthorizer;
  now?: () => string;
  maxInputChars?: number;
  maxContextChars?: number;
  maxContextTurns?: number;
  maxNotesChars?: number;
}

export interface AgentLinkBinding extends LinkBinding {
  verification: LinkCapabilities | null;
  createUnknown: boolean;
  lastVerifiedAt: string | null;
  lastCheckedAt: string | null;
  lastCheckStatus: string | null;
  revokedAt: string | null;
  clearedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentLinkTargetMapping {
  generation: number;
  target: LinkTarget;
  status: AgentLinkTargetStatus;
  createdAt: string;
  retiredAt: string | null;
}

export interface AgentLinkBindScopeInput {
  sessionUid: string;
  app: LinkApp;
  deviceId: string;
  profileId: string;
  workspace: string;
  tier: LinkTier;
  mode: LinkMode;
  model?: string | null;
  keepContext?: boolean;
  /** Trusted runtime-confirmed identity fingerprint. Internal; never read from public input. */
  identityFingerprint?: string;
  /**
   * Optimistic precondition using the public LinkBinding.generation. 0 means "no active binding".
   * Omit only for a fresh caller flow; stale pages are rejected atomically before external calls.
   */
  expectedGeneration?: number;
}

export interface AgentLinkBindExistingInput extends AgentLinkBindScopeInput {
  nativeId: string;
  signal?: AbortSignal;
}

export interface AgentLinkBindPendingInput extends AgentLinkBindScopeInput {
  /** Native title for a target that the first send will create. Never sent as a message. */
  title?: string;
}

export interface AgentLinkSendInput {
  sessionUid: string;
  requestId: string;
  /** Passed verbatim. Leading/trailing whitespace, newlines, Chinese and emoji are preserved. */
  text: string;
  notes?: readonly string[];
  /** Public LinkBinding.generation observed by the caller; stale pages get STALE_BINDING. */
  expectedGeneration?: number;
  /** Optional cancellation for async preparation; once create/send was submitted it is reconciled. */
  signal?: AbortSignal;
}

export interface AgentLinkTurnReceipt extends LinkResult {
  sessionUid: string;
  requestId: string;
  generation: number | null;
  target: LinkTarget | null;
  contextTruncated?: boolean;
  notice?: string;
}

export interface AgentLinkVerifyResult {
  status: AgentLinkBindingStatus | "missing" | "rejected";
  target?: LinkTarget;
  reason?: string;
}

export interface AgentLinkObserveResult {
  status: "ok" | "unsupported" | "rejected" | "unauthorized" | "unknown";
  turns?: LinkTurn[];
  reason?: string;
}

interface ParsedResult {
  status: LinkResult["status"];
  reply?: string;
  eventId?: string;
  reason?: string;
}

interface ReceiptFields extends ParsedResult {
  contextTruncated?: boolean;
  notice?: string;
}

interface HistoryPlan {
  history: LinkTurn[];
  truncated: boolean;
}

interface TurnToken {
  requestId: string;
  sessionUid: string;
  generation: number;
  keepContext: boolean;
  tier: LinkTier;
  mode: LinkMode;
  model: string | null;
  scope: LinkScope;
}

interface AuthSubject {
  sessionUid: string;
  scope: LinkScope;
  tier: LinkTier;
  mode: LinkMode;
}

interface BindingParams {
  sessionUid: string;
  scope: LinkScope;
  tier: LinkTier;
  mode: LinkMode;
  model: string | null;
  keepContext: boolean;
  identityFingerprint?: string;
  expectedGeneration?: number;
}

export type AgentLinkIdentityReader = (scope: LinkScope) => string | null | Promise<string | null>;

export interface AgentLinkBindingIdentity {
  fingerprint: string;
  generation: number;
  broken: boolean;
}

type IdentityVerdict = "ok" | "stale" | "missing" | "unverified" | "changed";

const MODES: readonly LinkMode[] = ["self", "command", "direct"];
const CHECK_STATUSES: readonly LinkCheck["status"][] = [
  "ready", "deleted", "archived", "busy", "auth", "offline", "mismatch", "unknown", "unsupported",
];

function requireId(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new AgentLinkError("INVALID_INPUT", field);
  }
  return value;
}

function optionalGeneration(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new AgentLinkError("INVALID_INPUT", field);
  }
  return value;
}

function parseScope(raw: unknown): LinkScope {
  if (!raw || typeof raw !== "object") throw new AgentLinkError("INVALID_INPUT", "scope");
  const r = raw as Record<string, unknown>;
  if (typeof r.app !== "string" || !(LINK_APPS as readonly string[]).includes(r.app)) {
    throw new AgentLinkError("INVALID_INPUT", "app");
  }
  return {
    app: r.app as LinkApp,
    deviceId: requireId(r.deviceId, "deviceId"),
    profileId: requireId(r.profileId, "profileId"),
    workspace: requireId(r.workspace, "workspace"),
  };
}

function sameScope(a: LinkScope, b: LinkScope): boolean {
  return a.app === b.app && a.deviceId === b.deviceId && a.profileId === b.profileId && a.workspace === b.workspace;
}

function scopeOf(row: Pick<StoredBinding, "app" | "deviceId" | "profileId" | "workspace">): LinkScope {
  return { app: row.app, deviceId: row.deviceId, profileId: row.profileId, workspace: row.workspace };
}

function scopeKey(scope: LinkScope): string {
  return JSON.stringify([scope.app, scope.deviceId, scope.profileId, scope.workspace]);
}

function cloneCapabilities(raw: unknown): LinkCapabilities {
  if (!raw || typeof raw !== "object") throw new AgentLinkError("DRIVER_INVALID", "capabilities");
  const r = raw as Record<string, unknown>;
  if (!r.tiers || typeof r.tiers !== "object") throw new AgentLinkError("DRIVER_INVALID", "tiers");
  const rawTiers = r.tiers as Record<string, unknown>;
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of LINK_TIER_ORDER) {
    const evidence = rawTiers[tier];
    if (typeof evidence !== "string" || !(LINK_EVIDENCE as readonly string[]).includes(evidence)) {
      throw new AgentLinkError("DRIVER_INVALID", `tier:${tier}`);
    }
    tiers[tier] = evidence as LinkEvidence;
  }
  for (const flag of ["create", "resume", "context", "observe"] as const) {
    if (typeof r[flag] !== "boolean") throw new AgentLinkError("DRIVER_INVALID", flag);
  }
  let models: string[] | undefined;
  if (r.models !== undefined) {
    if (!Array.isArray(r.models) || !r.models.every((model) => typeof model === "string" && model.length > 0)) {
      throw new AgentLinkError("DRIVER_INVALID", "models");
    }
    models = [...r.models];
  }
  const capabilities: LinkCapabilities = {
    tiers,
    create: r.create as boolean,
    resume: r.resume as boolean,
    context: r.context as boolean,
    observe: r.observe as boolean,
  };
  if (models !== undefined) capabilities.models = models;
  return capabilities;
}

function parseStoredCapabilities(raw: string | null): LinkCapabilities | null {
  if (raw === null || raw.length === 0) return null;
  try {
    return cloneCapabilities(JSON.parse(raw));
  } catch {
    return null;
  }
}

function safeTarget(raw: unknown, scope: LinkScope, expectedNativeId?: string): LinkTarget {
  if (!raw || typeof raw !== "object") throw new AgentLinkError("TARGET_MISMATCH");
  const r = raw as Record<string, unknown>;
  let targetScope: LinkScope;
  try {
    targetScope = parseScope(r);
  } catch {
    throw new AgentLinkError("TARGET_MISMATCH");
  }
  if (!sameScope(targetScope, scope)) throw new AgentLinkError("TARGET_MISMATCH");
  if (typeof r.nativeId !== "string" || r.nativeId.trim().length === 0) throw new AgentLinkError("TARGET_MISMATCH");
  if (expectedNativeId !== undefined && r.nativeId !== expectedNativeId) throw new AgentLinkError("TARGET_MISMATCH");
  if (typeof r.title !== "string") throw new AgentLinkError("TARGET_MISMATCH");
  return { ...targetScope, nativeId: r.nativeId, title: r.title };
}

function safeTurn(raw: unknown): LinkTurn | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.role !== "user" && r.role !== "assistant") return null;
  if (typeof r.text !== "string") return null;
  if (typeof r.eventId !== "string" || r.eventId.length === 0) return null;
  return { role: r.role, text: r.text, eventId: r.eventId };
}

function parseCheckStatus(raw: unknown): LinkCheck["status"] | null {
  if (!raw || typeof raw !== "object") return null;
  const status = (raw as Record<string, unknown>).status;
  if (typeof status !== "string" || !(CHECK_STATUSES as readonly string[]).includes(status)) return null;
  return status as LinkCheck["status"];
}

function parseDriverResult(raw: unknown): ParsedResult | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (r.status !== "completed" && r.status !== "accepted" && r.status !== "uncertain" && r.status !== "rejected") {
    return null;
  }
  for (const key of ["reply", "eventId", "reason"] as const) {
    if (r[key] !== undefined && typeof r[key] !== "string") return null;
  }
  const out: ParsedResult = { status: r.status };
  if (typeof r.reply === "string") out.reply = r.reply;
  if (typeof r.eventId === "string") out.eventId = r.eventId;
  if (typeof r.reason === "string") out.reason = r.reason;
  return out;
}

function parseStoredResult(json: string): ReceiptFields {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { status: "uncertain", reason: "RESULT_UNKNOWN" };
  }
  const parsed = parseDriverResult(raw);
  if (!parsed) return { status: "uncertain", reason: "RESULT_UNKNOWN" };
  const r = raw as Record<string, unknown>;
  const fields: ReceiptFields = { ...parsed };
  if (r.contextTruncated === true) fields.contextTruncated = true;
  if (typeof r.notice === "string") fields.notice = r.notice;
  return fields;
}

function isTerminalRequest(status: AgentLinkRequestStatus): boolean {
  return status === "accepted" || status === "completed" || status === "uncertain" || status === "rejected";
}

function isThenableResult(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === "object" || typeof value === "function")
    && value !== null
    && typeof (value as { then?: unknown }).then === "function";
}

/**
 * A thenable that is intentionally not awaited at this call site (an async hook value the
 * synchronous fence cannot wait for) must still have its rejection observed so it can never
 * surface as an unhandled rejection. Attaching the handler never waits, retries or loops.
 */
function consumeThenableRejection(value: unknown): void {
  if (!isThenableResult(value)) return;
  try {
    Promise.resolve(value).catch(() => {});
  } catch {
    /* a hostile thenable that throws while being adopted is already contained */
  }
}

/**
 * Only the explicit pre-submit refusal shape lets the service settle a create as definitely
 * unsent. A plain Error, an authorization-looking error with sent=true, or anything else is
 * still treated as a possibly submitted create (CREATE_UNKNOWN / CREATE_INVALID).
 */
function isCreatePreSubmitRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; preSubmit?: unknown; sent?: unknown };
  return candidate.code === "AUTHORIZATION_UNVERIFIED"
    && candidate.preSubmit === true
    && candidate.sent === false;
}

function evidenceStatus(evidence: LinkEvidence): AgentLinkBindingStatus {
  switch (evidence) {
    case "offline": return "offline";
    case "auth": return "auth";
    case "setup": return "setup";
    case "unsupported": return "unsupported";
    case "unknown": return "unknown";
    default: return "ready";
  }
}

function checkErrorCode(status: Exclude<LinkCheck["status"], "ready">): AgentLinkErrorCode {
  switch (status) {
    case "deleted": return "TARGET_DELETED";
    case "archived": return "TARGET_ARCHIVED";
    case "busy": return "TARGET_BUSY";
    case "auth": return "TARGET_AUTH";
    case "offline": return "TARGET_OFFLINE";
    case "mismatch": return "TARGET_MISMATCH";
    case "unsupported": return "TARGET_UNSUPPORTED";
    default: return "TARGET_UNKNOWN";
  }
}

function rejectedSendBindingStatus(reason: string | undefined): AgentLinkBindingStatus {
  const normalized = (reason ?? "").trim().toLowerCase();
  if (normalized.includes("busy")) return "busy";
  if (normalized.includes("archived")) return "archived";
  if (normalized.includes("auth") || normalized.includes("permission")
      || normalized.includes("unauthori") || normalized.includes("denied")) return "auth";
  if (normalized.includes("offline") || normalized.includes("closed")
      || normalized.includes("unavailable") || normalized.includes("network")) return "offline";
  return "unknown";
}

function validateText(value: unknown, maxChars: number): string {
  if (typeof value !== "string" || value.length === 0) throw new AgentLinkError("INVALID_INPUT", "text");
  if (value.length > maxChars) throw new AgentLinkError("INVALID_INPUT", "text_too_long");
  return value;
}

function validateNotes(value: unknown, maxChars: number): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new AgentLinkError("INVALID_INPUT", "notes");
  let total = 0;
  const notes: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") throw new AgentLinkError("INVALID_INPUT", "notes");
    total += item.length;
    if (total > maxChars) throw new AgentLinkError("INVALID_INPUT", "notes_too_long");
    notes.push(item);
  }
  return notes;
}

function validatedSignal(value: unknown): AbortSignal | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || typeof (value as { aborted?: unknown }).aborted !== "boolean") {
    throw new AgentLinkError("INVALID_INPUT", "signal");
  }
  return value as AbortSignal;
}

function planHistory(rows: readonly StoredTurn[], maxChars: number, maxTurns: number): HistoryPlan {
  const selected: LinkTurn[] = [];
  let chars = 0;
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (selected.length >= maxTurns || chars + row.text.length > maxChars) break;
    selected.push({ role: row.role, text: row.text, eventId: row.eventId });
    chars += row.text.length;
  }
  selected.reverse();
  return { history: selected, truncated: selected.length < rows.length };
}

/** Recommend the first priority tier that is verified available. Lower tiers are never used to
 *  paper over an unknown, offline, auth-required or setup-required higher tier. */
export function recommendLinkTier(capabilities: LinkCapabilities): LinkTierRecommendation {
  const caps = cloneCapabilities(capabilities);
  for (const tier of LINK_TIER_ORDER) {
    const evidence = caps.tiers[tier];
    if (evidence === "available") {
      return { tier, evidence, blockedBy: null, reason: "available" };
    }
    if (evidence === "unsupported") continue;
    return { tier: null, evidence, blockedBy: tier, reason: "blocked" };
  }
  return { tier: null, evidence: "unsupported", blockedBy: null, reason: "none" };
}

function parseBindBase(input: unknown, withNativeId: boolean): BindingParams & { nativeId: string | null; title: string } {
  if (!input || typeof input !== "object") throw new AgentLinkError("INVALID_INPUT");
  const r = input as Record<string, unknown>;
  const sessionUid = requireId(r.sessionUid, "sessionUid");
  const scope = parseScope(r);
  if (typeof r.tier !== "string" || !(LINK_TIER_ORDER as readonly string[]).includes(r.tier)) {
    throw new AgentLinkError("INVALID_INPUT", "tier");
  }
  if (typeof r.mode !== "string" || !(MODES as readonly string[]).includes(r.mode)) {
    throw new AgentLinkError("INVALID_INPUT", "mode");
  }
  let model: string | null = null;
  if (r.model !== undefined && r.model !== null) {
    if (typeof r.model !== "string" || r.model.trim().length === 0) throw new AgentLinkError("INVALID_INPUT", "model");
    model = r.model;
  }
  let keepContext = true;
  if (r.keepContext !== undefined) {
    if (typeof r.keepContext !== "boolean") throw new AgentLinkError("INVALID_INPUT", "keepContext");
    keepContext = r.keepContext;
  }
  const nativeId = withNativeId ? requireId(r.nativeId, "nativeId") : null;
  let title = "";
  if (r.title !== undefined) {
    if (typeof r.title !== "string") throw new AgentLinkError("INVALID_INPUT", "title");
    title = r.title;
  }
  const expectedGeneration = optionalGeneration(r.expectedGeneration, "expectedGeneration");
  let identityFingerprint: string | undefined;
  if (r.identityFingerprint !== undefined) {
    if (typeof r.identityFingerprint !== "string" || r.identityFingerprint.length === 0) {
      throw new AgentLinkError("INVALID_INPUT", "identityFingerprint");
    }
    identityFingerprint = r.identityFingerprint;
  }
  return {
    sessionUid, scope, tier: r.tier as LinkTier, mode: r.mode as LinkMode, model, keepContext,
    ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
    ...(expectedGeneration !== undefined ? { expectedGeneration } : {}), nativeId, title,
  };
}

export class AgentLinkService {
  private readonly db: SqlDatabase;
  private readonly store: AgentLinkStore;
  private readonly drivers = new Map<string, LinkDriver>();
  private readonly inFlight: Set<string>;
  private readonly authorizeHook?: AgentLinkAuthorizer;
  private readonly authorizeNotesHook?: AgentLinkAuthorizer;
  private readonly nowFn: () => string;
  private readonly limits: { maxInputChars: number; maxContextChars: number; maxContextTurns: number; maxNotesChars: number };
  /** Installed by the host runtime. Direct core callers without a reader keep legacy behaviour. */
  private identityReader: AgentLinkIdentityReader | null = null;
  /**
   * Scopes whose identity reader answered asynchronously during the awaited pre-dispatch gate.
   * A synchronous dispatch fence must not poll such a reader again (it would start fresh async
   * reads / RPC side effects); the just-completed awaited gate remains their identity proof and
   * the synchronous fence still re-checks persisted pin evidence plus ownership.
   */
  private readonly asyncIdentityScopes = new Set<string>();

  constructor(db: SqlDatabase, options: AgentLinkServiceOptions = {}) {
    this.db = db;
    this.store = new AgentLinkStore(db);
    this.inFlight = inFlightSet(db);
    this.authorizeHook = options.authorize;
    this.authorizeNotesHook = options.authorizeNotes;
    this.nowFn = options.now ?? (() => new Date().toISOString());
    const limits: { maxInputChars: number; maxContextChars: number; maxContextTurns: number; maxNotesChars: number } = {
      ...DEFAULT_AGENT_LINK_LIMITS,
    };
    for (const key of ["maxInputChars", "maxContextChars", "maxContextTurns", "maxNotesChars"] as const) {
      const value = options[key];
      if (value !== undefined) {
        if (!Number.isSafeInteger(value) || value < 0) throw new AgentLinkError("INVALID_INPUT", key);
        limits[key] = value;
      }
    }
    if (limits.maxInputChars < 1) throw new AgentLinkError("INVALID_INPUT", "maxInputChars");
    this.limits = limits;
    // A fresh service instance owns no in-flight call. A persisted non-terminal request can
    // only be an interrupted dispatch: recover it as uncertain, advance the public generation
    // so stale pages are rejected, and never resend it.
    if (this.store.ready()) this.store.recoverInterrupted(this.nowStamp(), this.inFlight);
  }

  /** Written by the trusted host runtime only; never derived from request fields. */
  setIdentityReader(reader: AgentLinkIdentityReader | null): void {
    this.identityReader = typeof reader === "function" ? reader : null;
    this.asyncIdentityScopes.clear();
  }

  /** Internal host-only view of the pinned identity for one binding. Never part of a wire response. */
  getBindingIdentity(sessionUidInput: string): AgentLinkBindingIdentity | null {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const row = this.store.getBinding(sessionUid);
    if (!row || isInactiveBindingStatus(row.status) || row.clearedAt !== null || row.revokedAt !== null) return null;
    const pin = parseBindingIdentityPin(row.verificationJson);
    if (!pin) return null;
    return { fingerprint: pin.fingerprint, generation: pin.generation, broken: pin.broken === true };
  }

  /** Persist that a detected identity drift retires this binding lifecycle. */
  quarantineIdentity(
    sessionUidInput: string,
    expectedGeneration: number,
    reason = "IDENTITY_CHANGED",
    createUnknown = false,
  ): StoredBinding | null {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    return this.store.quarantineIdentity({
      sessionUid,
      expectedGeneration,
      reason,
      now: this.nowStamp(),
      createUnknown,
    });
  }

  private async readPinnedLiveIdentity(scope: LinkScope): Promise<string | null> {
    if (!this.identityReader) return null;
    try {
      const raw = this.identityReader(scope);
      if (isThenableResult(raw)) {
        this.asyncIdentityScopes.add(scopeKey(scope));
        const value = await raw;
        return typeof value === "string" && value.length > 0 ? value : null;
      }
      this.asyncIdentityScopes.delete(scopeKey(scope));
      return typeof raw === "string" && raw.length > 0 ? raw : null;
    } catch {
      return null;
    }
  }

  private readPinnedLiveIdentitySync(scope: LinkScope): string | null | undefined {
    if (!this.identityReader) return null;
    try {
      const raw = this.identityReader(scope);
      if (isThenableResult(raw)) {
        // An async reader cannot be resolved on this synchronous probe path; observe a
        // rejection so the discarded promise can never become an unhandled rejection.
        consumeThenableRejection(raw);
        return undefined;
      }
      return typeof raw === "string" && raw.length > 0 ? raw : null;
    } catch {
      return null;
    }
  }

  /**
   * Final synchronous identity proof used after the last asynchronous authorization step.
   * Only a pinned fingerprint that can be read synchronously right now may pass. A live
   * identity that answers only asynchronously cannot be re-proven after that last wait, so
   * the send is refused without retry (no extra await, loop or old-value trust). This probe
   * is synchronous so a passing check never yields a microtask before the driver call.
   */
  private syncFenceIdentityCheck(
    token: TurnToken,
    allowProvenAsyncScope = false,
  ): "stale" | "identity_unverified" | "authorization_unverified" | "identity_changed" | null {
    if (this.identityReader === null) return null;
    const binding = this.store.getBinding(token.sessionUid);
    if (
      !binding
      || isInactiveBindingStatus(binding.status)
      || binding.clearedAt !== null
      || binding.revokedAt !== null
      || binding.generation !== token.generation
    ) return "stale";
    const pin = parseBindingIdentityPin(binding.verificationJson);
    if (!pin) return "identity_unverified";
    if (pin.broken === true) return "identity_changed";
    // A driver-bound repeatable callback opts in here: a scope whose awaited gate already
    // proved its reader async-only keeps the persisted pin/ownership proof, exactly like the
    // send callback. Synchronous commit-fence refusal paths leave this false and fail closed.
    if (allowProvenAsyncScope && this.asyncIdentityScopes.has(scopeKey(scopeOf(binding)))) return null;
    const live = this.readPinnedLiveIdentitySync(scopeOf(binding));
    if (live === undefined) return "authorization_unverified";
    if (live === null) return "identity_unverified";
    if (live !== pin.fingerprint) return "identity_changed";
    return null;
  }

  /** Turn a failed synchronous fence identity check into the matching terminal receipt. */
  private async settleFenceIdentityRefusal(
    token: TurnToken,
    refusal: "stale" | "identity_unverified" | "authorization_unverified" | "identity_changed",
  ): Promise<AgentLinkTurnReceipt> {
    if (refusal === "stale") return this.staleOutcome(token);
    if (refusal === "identity_changed") {
      const receipt = await this.finishRejected(token, "IDENTITY_CHANGED");
      try {
        this.store.quarantineIdentity({
          sessionUid: token.sessionUid, expectedGeneration: token.generation,
          reason: "IDENTITY_CHANGED", now: this.nowStamp(),
        });
      } catch {
        /* a concurrent lifecycle already advanced; the rejected receipt still stands */
      }
      return receipt;
    }
    return this.finishRejected(
      token,
      refusal === "authorization_unverified" ? "AUTHORIZATION_UNVERIFIED" : "IDENTITY_UNVERIFIED",
    );
  }

  private async bindingIdentityVerdict(row: StoredBinding): Promise<IdentityVerdict> {
    if (!this.identityReader) return "ok";
    const pin = parseBindingIdentityPin(row.verificationJson);
    if (!pin) return "missing";
    if (pin.broken === true) return "changed";
    const live = await this.readPinnedLiveIdentity(scopeOf(row));
    if (live === null) return "unverified";
    return live === pin.fingerprint ? "ok" : "changed";
  }

  private async identityVerdictFor(
    sessionUid: string,
    expectedGeneration: number,
    requestId?: string,
  ): Promise<{ verdict: IdentityVerdict; binding: StoredBinding | null }> {
    if (!this.identityReader) return { verdict: "ok", binding: null };
    const binding = this.store.getBinding(sessionUid);
    if (
      !binding
      || isInactiveBindingStatus(binding.status)
      || binding.clearedAt !== null
      || binding.revokedAt !== null
      || binding.generation !== expectedGeneration
      || (requestId !== undefined && binding.activeRequestId !== requestId)
    ) {
      return { verdict: "stale", binding };
    }
    return { verdict: await this.bindingIdentityVerdict(binding), binding };
  }

  private assertMigrated(): void {
    if (!this.store.ready()) throw new AgentLinkError("NOT_MIGRATED");
  }

  private nowStamp(): string {
    const value = this.nowFn();
    if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
      throw new AgentLinkError("INVALID_INPUT", "clock");
    }
    return new Date(value).toISOString();
  }

  private subjectOfRow(row: StoredBinding): AuthSubject {
    return { sessionUid: row.sessionUid, scope: scopeOf(row), tier: row.tier, mode: row.mode };
  }

  private subjectOfToken(token: TurnToken): AuthSubject {
    return { sessionUid: token.sessionUid, scope: token.scope, tier: token.tier, mode: token.mode };
  }

  private async authorized(action: AgentLinkAction, subject: AuthSubject, extra: {
    requestId?: string; generation?: number; nativeId?: string | null;
  } = {}): Promise<boolean> {
    return (await this.authorizedOutcome(action, subject, extra)).allowed;
  }

  /**
   * Like authorized(), but also reports whether the hook answered synchronously, so the final
   * commit fence knows whether that authorization can be re-verified synchronously at all.
   */
  private async authorizedOutcome(action: AgentLinkAction, subject: AuthSubject, extra: {
    requestId?: string; generation?: number; nativeId?: string | null;
  } = {}): Promise<{ allowed: boolean; synchronous: boolean }> {
    const hook = this.authorizeHook;
    if (!hook) return { allowed: true, synchronous: true };
    try {
      const context: AgentLinkAuthorization = {
        action,
        sessionUid: subject.sessionUid,
        scope: { ...subject.scope },
        tier: subject.tier,
        mode: subject.mode,
        ...(extra.requestId !== undefined ? { requestId: extra.requestId } : {}),
        ...(extra.generation !== undefined ? { generation: extra.generation } : {}),
        ...(extra.nativeId !== undefined ? { nativeId: extra.nativeId } : {}),
      };
      const value = hook(context);
      if (isThenableResult(value)) {
        return { allowed: (await value) === true, synchronous: false };
      }
      return { allowed: value === true, synchronous: true };
    } catch {
      return { allowed: false, synchronous: false };
    }
  }

  private async authorizedNotes(
    token: TurnToken,
    nativeId: string | null,
    notes: readonly string[],
  ): Promise<boolean> {
    const hook = this.authorizeNotesHook;
    if (!hook) return false;
    try {
      const pending = [...notes];
      const context: AgentLinkAuthorization = {
        action: "notes",
        sessionUid: token.sessionUid,
        scope: { ...token.scope },
        tier: token.tier,
        mode: token.mode,
        requestId: token.requestId,
        generation: token.generation,
        nativeId,
        notes: pending,
      };
      return (await hook(context, pending)) === true;
    } catch {
      return false;
    }
  }

  private view(row: StoredBinding): AgentLinkBinding {
    return {
      sessionUid: row.sessionUid,
      app: row.app,
      deviceId: row.deviceId,
      profileId: row.profileId,
      workspace: row.workspace,
      nativeId: row.nativeId,
      title: row.title,
      generation: row.generation,
      tier: row.tier,
      mode: row.mode,
      ...(row.model !== null ? { model: row.model } : {}),
      keepContext: row.keepContext,
      status: row.status,
      verification: parseStoredCapabilities(row.verificationJson),
      createUnknown: row.createUnknown,
      lastVerifiedAt: row.lastVerifiedAt,
      lastCheckedAt: row.lastCheckedAt,
      lastCheckStatus: row.lastCheckStatus,
      revokedAt: row.revokedAt,
      clearedAt: row.clearedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private safeTargetFromRow(row: StoredTarget): LinkTarget {
    return {
      app: row.app,
      deviceId: row.deviceId,
      profileId: row.profileId,
      workspace: row.workspace,
      nativeId: row.nativeId,
      title: row.title,
    };
  }

  private receipt(
    sessionUid: string,
    requestId: string,
    generation: number | null,
    target: LinkTarget | null,
    fields: ReceiptFields,
  ): AgentLinkTurnReceipt {
    const receipt: AgentLinkTurnReceipt = { sessionUid, requestId, generation, target, status: fields.status };
    if (fields.reply !== undefined) receipt.reply = fields.reply;
    if (fields.eventId !== undefined) receipt.eventId = fields.eventId;
    if (fields.reason !== undefined) receipt.reason = fields.reason;
    if (fields.contextTruncated === true) receipt.contextTruncated = true;
    if (fields.notice !== undefined) receipt.notice = fields.notice;
    return receipt;
  }

  private earlyReceipt(
    sessionUid: string,
    requestId: string,
    fields: ReceiptFields,
    generation: number | null = null,
  ): AgentLinkTurnReceipt {
    return this.receipt(sessionUid, requestId, generation, null, fields);
  }

  private earlyRejected(
    sessionUid: string,
    requestId: string,
    reason: string,
    status: "rejected" | "uncertain" = "rejected",
    generation: number | null = null,
  ): AgentLinkTurnReceipt {
    return this.earlyReceipt(sessionUid, requestId, { status, reason }, generation);
  }

  private storedReceipt(request: StoredRequest): AgentLinkTurnReceipt {
    const fields = isTerminalRequest(request.status)
      ? parseStoredResult(request.resultJson)
      : { status: "uncertain" as const, reason: "RESULT_UNKNOWN" };
    const targetRow = this.store.getTarget(request.sessionUid, request.generation);
    const target = targetRow ? this.safeTargetFromRow(targetRow) : null;
    return this.receipt(request.sessionUid, request.requestId, request.generation, target, fields);
  }

  private staleOutcome(token: TurnToken, request?: StoredRequest | null): AgentLinkTurnReceipt {
    const stored = request ?? this.store.getRequest(token.requestId);
    if (stored) {
      if (!isTerminalRequest(stored.status)) {
        return this.earlyReceipt(stored.sessionUid, stored.requestId, { status: "uncertain", reason: "STALE_RESULT" }, stored.generation);
      }
      return this.storedReceipt(stored);
    }
    return this.earlyReceipt(token.sessionUid, token.requestId, { status: "uncertain", reason: "STALE_RESULT" }, token.generation);
  }

  private replayRequest(
    existing: StoredRequest,
    sessionUid: string,
    payloadHash: string,
    now: string,
  ): AgentLinkTurnReceipt {
    if (existing.sessionUid !== sessionUid || existing.payloadHash !== payloadHash) {
      return this.earlyRejected(sessionUid, existing.requestId, "REQUEST_CONFLICT");
    }
    if (isTerminalRequest(existing.status)) return this.storedReceipt(existing);
    if (this.inFlight.has(existing.requestId)) {
      return this.earlyReceipt(existing.sessionUid, existing.requestId, { status: "uncertain", reason: "IN_FLIGHT" }, existing.generation);
    }
    const recovered = this.store.recoverRequest(existing.requestId, now, "RESULT_UNKNOWN");
    return recovered
      ? this.storedReceipt(recovered)
      : this.earlyRejected(existing.sessionUid, existing.requestId, "RESULT_UNKNOWN", "uncertain");
  }

  private async finishFromStore(
    token: TurnToken,
    fields: ReceiptFields,
    bindingUpdate?: {
      status?: AgentLinkBindingStatus;
      title?: string;
      verification?: LinkCapabilities;
      lastCheckStatus?: string;
      verified?: boolean;
    },
    turns?: readonly { role: "user" | "assistant"; text: string; eventId: string }[],
    persistFields?: ReceiptFields,
  ): Promise<AgentLinkTurnReceipt> {
    const result = this.store.finalizeRequest({
      requestId: token.requestId,
      sessionUid: token.sessionUid,
      expectedGeneration: token.generation,
      status: fields.status,
      resultJson: JSON.stringify(persistFields ?? fields),
      now: this.nowStamp(),
      ...(bindingUpdate !== undefined ? { binding: bindingUpdate } : {}),
      ...(turns !== undefined ? { turns } : {}),
    });
    if (!result.ok) return this.staleOutcome(token, result.request);
    const targetRow = this.store.getTarget(token.sessionUid, result.request.generation);
    const target = targetRow ? this.safeTargetFromRow(targetRow) : null;
    return this.receipt(result.request.sessionUid, result.request.requestId, result.request.generation, target, fields);
  }

  private finishRejected(
    token: TurnToken,
    reason: string,
    bindingUpdate?: {
      status?: AgentLinkBindingStatus;
      verification?: LinkCapabilities;
      lastCheckStatus?: string;
    },
  ): Promise<AgentLinkTurnReceipt> {
    return this.finishFromStore(token, { status: "rejected", reason }, bindingUpdate);
  }

  private finishUncertain(
    token: TurnToken,
    reason: string,
    bindingUpdate?: {
      status?: AgentLinkBindingStatus;
      verification?: LinkCapabilities;
      lastCheckStatus?: string;
    },
  ): Promise<AgentLinkTurnReceipt> {
    return this.finishFromStore(token, { status: "uncertain", reason }, bindingUpdate);
  }

  private revokeAtGeneration(sessionUid: string, expectedGeneration: number): void {
    this.store.terminateSession({
      sessionUid,
      kind: "revoke",
      reason: "REVOKED",
      now: this.nowStamp(),
      expectedGeneration,
    });
  }

  private async revokeAndReject(token: TurnToken): Promise<AgentLinkTurnReceipt> {
    const current = this.store.getBinding(token.sessionUid);
    if (current && current.generation === token.generation) {
      this.store.finalizeRequest({
        requestId: token.requestId,
        sessionUid: token.sessionUid,
        expectedGeneration: token.generation,
        status: "rejected",
        resultJson: JSON.stringify({ status: "rejected", reason: "UNAUTHORIZED" }),
        now: this.nowStamp(),
      });
      this.revokeAtGeneration(token.sessionUid, token.generation);
    }
    const stored = this.store.getRequest(token.requestId);
    if (stored) return this.storedReceipt(stored);
    return this.earlyRejected(token.sessionUid, token.requestId, "UNAUTHORIZED");
  }

  /** A request already handed to the driver is reconciled as uncertain when authorization
   *  expires in flight. Revoke only the matching generation and never overwrite a concurrent
   *  lifecycle's terminal outcome or touch a newer generation's binding. */
  private async revokeSubmittedAsUncertain(token: TurnToken): Promise<AgentLinkTurnReceipt> {
    const conservative = (): AgentLinkTurnReceipt => this.earlyReceipt(
      token.sessionUid,
      token.requestId,
      { status: "uncertain", reason: "REVOKED" },
      token.generation,
    );
    try {
      this.revokeAtGeneration(token.sessionUid, token.generation);
    } catch {
      // A concurrent unbind/rebind already advanced the generation. Leave the newer one untouched.
    }
    let stored = this.store.getRequest(token.requestId);
    if (stored && isTerminalRequest(stored.status)) {
      if (stored.status === "uncertain" && stored.sessionUid === token.sessionUid
          && stored.generation === token.generation) {
        return this.storedReceipt(stored);
      }
      return conservative();
    }
    if (stored) {
      try {
        this.store.finalizeRequest({
          requestId: token.requestId,
          sessionUid: token.sessionUid,
          expectedGeneration: token.generation,
          status: "uncertain",
          resultJson: JSON.stringify({ status: "uncertain", reason: "REVOKED" }),
          now: this.nowStamp(),
        });
      } catch {
        // The binding may have advanced or been terminated concurrently; re-read below.
      }
      stored = this.store.getRequest(token.requestId);
      if (stored && stored.sessionUid === token.sessionUid && stored.generation === token.generation
          && stored.status === "uncertain" && isTerminalRequest(stored.status)) {
        return this.storedReceipt(stored);
      }
      if (stored && isTerminalRequest(stored.status)) return conservative();
    }
    return conservative();
  }

  private async finishCheckFailure(
    token: TurnToken,
    _binding: StoredBinding,
    caps: LinkCapabilities,
    status: AgentLinkBindingStatus,
    reason: string,
  ): Promise<AgentLinkTurnReceipt> {
    const updated = this.store.recordCheck({
      sessionUid: token.sessionUid,
      expectedGeneration: token.generation,
      status,
      lastCheckStatus: status,
      verification: caps,
      verified: false,
      checkedAt: this.nowStamp(),
    });
    if (!updated) return this.staleOutcome(token);
    return this.finishRejected(token, reason, { status, verification: caps, lastCheckStatus: status });
  }

  /** Returns the binding row including cleared/revoked/unbound tombstones so UI can observe
   *  the advanced generation. Only active statuses are usable for delivery. */
  getBinding(sessionUidInput: string): AgentLinkBinding | null {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const row = this.store.getBinding(sessionUid);
    return row ? this.view(row) : null;
  }

  listTargets(sessionUidInput: string): AgentLinkTargetMapping[] {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    return this.store.listTargets(sessionUid).map((row) => ({
      generation: row.generation,
      target: this.safeTargetFromRow(row),
      status: row.status,
      createdAt: row.createdAt,
      retiredAt: row.retiredAt,
    }));
  }

  recommendTier(capabilities: LinkCapabilities): LinkTierRecommendation {
    return recommendLinkTier(capabilities);
  }

  registerDriver(driver: LinkDriver): void {
    if (!driver || typeof driver !== "object") throw new AgentLinkError("DRIVER_INVALID");
    const scope = parseScope((driver as { scope?: unknown }).scope);
    cloneCapabilities((driver as { capabilities?: unknown }).capabilities);
    for (const method of ["list", "inspect", "create", "send"] as const) {
      if (typeof (driver as unknown as Record<string, unknown>)[method] !== "function") {
        throw new AgentLinkError("DRIVER_INVALID", method);
      }
    }
    for (const method of ["observe", "close"] as const) {
      const value = (driver as unknown as Record<string, unknown>)[method];
      if (value !== undefined && typeof value !== "function") throw new AgentLinkError("DRIVER_INVALID", method);
    }
    const key = scopeKey(scope);
    const existing = this.drivers.get(key);
    if (existing !== undefined) {
      if (existing === driver) return;
      throw new AgentLinkError("DRIVER_CONFLICT");
    }
    this.drivers.set(key, driver);
  }

  unregisterDriver(scopeInput: LinkScope): boolean {
    const scope = parseScope(scopeInput);
    return this.drivers.delete(scopeKey(scope));
  }

  private driverAndCaps(scope: LinkScope): { driver: LinkDriver; caps: LinkCapabilities } | {
    error: "DRIVER_UNAVAILABLE" | "DRIVER_INVALID" | "DRIVER_SCOPE_MISMATCH";
  } {
    const driver = this.drivers.get(scopeKey(scope));
    if (!driver) return { error: "DRIVER_UNAVAILABLE" };
    let caps: LinkCapabilities;
    try {
      caps = cloneCapabilities(driver.capabilities);
    } catch {
      return { error: "DRIVER_INVALID" };
    }
    let driverScope: LinkScope;
    try {
      driverScope = parseScope(driver.scope);
    } catch {
      return { error: "DRIVER_INVALID" };
    }
    if (!sameScope(driverScope, scope)) return { error: "DRIVER_SCOPE_MISMATCH" };
    return { driver, caps };
  }

  async bindExisting(input: AgentLinkBindExistingInput): Promise<AgentLinkBinding> {
    this.assertMigrated();
    const params = parseBindBase(input, true);
    const signal = validatedSignal((input as { signal?: unknown }).signal);
    if (signal?.aborted) throw new AgentLinkError("ABORTED");
    const nativeId = params.nativeId!;
    const scope = params.scope;
    const resolved = this.driverAndCaps(scope);
    if ("error" in resolved) throw new AgentLinkError(resolved.error);
    const { driver, caps } = resolved;
    if (caps.tiers[params.tier] !== "available") throw new AgentLinkError("TIER_NOT_AVAILABLE");
    if (params.model !== null && caps.models !== undefined && !caps.models.includes(params.model)) {
      throw new AgentLinkError("MODEL_UNAVAILABLE");
    }
    if (this.store.wouldLoop(params.sessionUid, { app: scope.app, nativeId })) throw new AgentLinkError("LOOPBACK");
    assertBindPrecondition(this.store.getBinding(params.sessionUid), params.expectedGeneration);
    const allowed = await this.authorized("inspect", {
      sessionUid: params.sessionUid, scope, tier: params.tier, mode: params.mode,
    }, { nativeId });
    if (signal?.aborted) throw new AgentLinkError("ABORTED");
    if (!allowed) throw new AgentLinkError("UNAUTHORIZED");
    let check: unknown;
    try {
      check = await driver.inspect(nativeId);
    } catch {
      if (signal?.aborted) throw new AgentLinkError("ABORTED");
      throw new AgentLinkError("TARGET_UNKNOWN");
    }
    if (signal?.aborted) throw new AgentLinkError("ABORTED");
    const status = parseCheckStatus(check);
    if (status === null) throw new AgentLinkError("TARGET_UNKNOWN");
    if (status !== "ready") throw new AgentLinkError(checkErrorCode(status));
    let target: LinkTarget;
    try {
      target = safeTarget((check as { target?: unknown }).target, scope, nativeId);
    } catch {
      throw new AgentLinkError("TARGET_MISMATCH");
    }
    let identityFingerprint = params.identityFingerprint;
    if (this.identityReader !== null) {
      // Confirm the live account identity after the asynchronous inspect and immediately before
      // the binding row is committed; a changed or unreadable identity never gets pinned.
      const live = await this.readPinnedLiveIdentity(scope);
      if (live === null) throw new AgentLinkError("TARGET_UNKNOWN", "identity_unverified");
      if (identityFingerprint !== undefined && live !== identityFingerprint) {
        throw new AgentLinkError("TARGET_MISMATCH", "identity_changed");
      }
      identityFingerprint = identityFingerprint ?? live;
    }
    const saved = this.store.saveBinding({
      sessionUid: params.sessionUid,
      scope,
      nativeId: target.nativeId,
      title: target.title,
      tier: params.tier,
      mode: params.mode,
      model: params.model,
      keepContext: params.keepContext,
      verification: caps,
      ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
      now: this.nowStamp(),
      ...(params.expectedGeneration !== undefined ? { expectedGeneration: params.expectedGeneration } : {}),
    });
    return this.view(saved);
  }

  bindForNextTurn(input: AgentLinkBindPendingInput): AgentLinkBinding {
    this.assertMigrated();
    const params = parseBindBase(input, false);
    const scope = params.scope;
    const resolved = this.driverAndCaps(scope);
    if ("error" in resolved) throw new AgentLinkError(resolved.error);
    const { caps } = resolved;
    if (caps.tiers[params.tier] !== "available") throw new AgentLinkError("TIER_NOT_AVAILABLE");
    if (params.model !== null && caps.models !== undefined && !caps.models.includes(params.model)) {
      throw new AgentLinkError("MODEL_UNAVAILABLE");
    }
    if (!caps.create) throw new AgentLinkError("CREATE_UNSUPPORTED");
    assertBindPrecondition(this.store.getBinding(params.sessionUid), params.expectedGeneration);
    let identityFingerprint = params.identityFingerprint;
    if (this.identityReader !== null) {
      const live = this.readPinnedLiveIdentitySync(scope);
      if (live === null) throw new AgentLinkError("TARGET_UNKNOWN", "identity_unverified");
      if (live !== undefined) {
        if (identityFingerprint !== undefined && live !== identityFingerprint) {
          throw new AgentLinkError("TARGET_MISMATCH", "identity_changed");
        }
        identityFingerprint = identityFingerprint ?? live;
      }
    }
    const saved = this.store.savePendingBinding({
      sessionUid: params.sessionUid,
      scope,
      title: params.title,
      tier: params.tier,
      mode: params.mode,
      model: params.model,
      keepContext: params.keepContext,
      verification: caps,
      ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
      now: this.nowStamp(),
      ...(params.expectedGeneration !== undefined ? { expectedGeneration: params.expectedGeneration } : {}),
    });
    return this.view(saved);
  }

  unbind(sessionUidInput: string, expectedGeneration?: number): boolean {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const expected = optionalGeneration(expectedGeneration, "expectedGeneration");
    return this.store.terminateSession({
      sessionUid, kind: "unbind", reason: "UNBOUND", now: this.nowStamp(),
      ...(expected !== undefined ? { expectedGeneration: expected } : {}),
    });
  }

  clear(sessionUidInput: string, expectedGeneration?: number): boolean {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const expected = optionalGeneration(expectedGeneration, "expectedGeneration");
    return this.store.clearContext({
      sessionUid, now: this.nowStamp(),
      ...(expected !== undefined ? { expectedGeneration: expected } : {}),
    });
  }

  revoke(sessionUidInput: string, expectedGeneration?: number): boolean {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const expected = optionalGeneration(expectedGeneration, "expectedGeneration");
    return this.store.terminateSession({
      sessionUid, kind: "revoke", reason: "REVOKED", now: this.nowStamp(),
      ...(expected !== undefined ? { expectedGeneration: expected } : {}),
    });
  }

  async sendTurn(input: AgentLinkSendInput): Promise<AgentLinkTurnReceipt> {
    this.assertMigrated();
    if (!input || typeof input !== "object") throw new AgentLinkError("INVALID_INPUT");
    const r = input as unknown as Record<string, unknown>;
    const sessionUid = requireId(r.sessionUid, "sessionUid");
    const requestId = requireId(r.requestId, "requestId");
    const text = validateText(r.text, this.limits.maxInputChars);
    const notes = validateNotes(r.notes, this.limits.maxNotesChars);
    const expectedGeneration = optionalGeneration(r.expectedGeneration, "expectedGeneration");
    const signal = validatedSignal(r.signal);
    const payloadHash = sha256Hex(JSON.stringify([sessionUid, text, notes]));
    const now = this.nowStamp();

    const existing = this.store.getRequest(requestId);
    if (existing) {
      if (this.identityReader) {
        const guarded = this.store.getBinding(sessionUid);
        if (guarded && !isInactiveBindingStatus(guarded.status)
            && guarded.clearedAt === null && guarded.revokedAt === null) {
          const verdict = await this.bindingIdentityVerdict(guarded);
          if (verdict === "changed") {
            this.store.quarantineIdentity({
              sessionUid, expectedGeneration: guarded.generation, reason: "IDENTITY_CHANGED", now,
            });
            return this.earlyRejected(sessionUid, requestId, "IDENTITY_CHANGED", "rejected", guarded.generation);
          }
          if (verdict !== "ok") {
            // A terminal uncertain/rejected receipt has no success content; replaying its stored
            // status/reason preserves the real failure instead of overwriting it with an identity
            // check reason. Completed/accepted receipts still fail closed while unverified.
            if (
              (existing.status === "uncertain" || existing.status === "rejected")
              && existing.sessionUid === sessionUid
              && existing.payloadHash === payloadHash
            ) {
              return this.storedReceipt(existing);
            }
            return this.earlyRejected(sessionUid, requestId, "IDENTITY_UNVERIFIED", "rejected", guarded.generation);
          }
        }
      }
      return this.replayRequest(existing, sessionUid, payloadHash, now);
    }
    if (signal?.aborted) return this.earlyRejected(sessionUid, requestId, "ABORTED");

    let binding = this.store.getBinding(sessionUid);
    if (!binding) return this.earlyRejected(sessionUid, requestId, "NOT_BOUND");
    if (isInactiveBindingStatus(binding.status)) {
      return this.earlyRejected(sessionUid, requestId,
        binding.status === "cleared" ? "CLEARED" : binding.status === "revoked" ? "REVOKED" : "UNBOUND",
        "rejected", binding.generation);
    }
    if (binding.clearedAt !== null || binding.revokedAt !== null) {
      return this.earlyRejected(sessionUid, requestId, "REVOKED", "rejected", binding.generation);
    }
    if (expectedGeneration !== undefined && binding.generation !== expectedGeneration) {
      return this.earlyRejected(sessionUid, requestId, "STALE_BINDING", "rejected", binding.generation);
    }
    if (binding.createUnknown) {
      return this.earlyRejected(sessionUid, requestId, "CREATE_UNKNOWN_PENDING", "rejected", binding.generation);
    }
    if (this.identityReader) {
      const verdict = await this.bindingIdentityVerdict(binding);
      if (verdict !== "ok") {
        if (verdict === "changed") {
          this.store.quarantineIdentity({
            sessionUid, expectedGeneration: binding.generation, reason: "IDENTITY_CHANGED", now,
          });
        }
        return this.earlyRejected(
          sessionUid, requestId,
          verdict === "changed" ? "IDENTITY_CHANGED" : "IDENTITY_UNVERIFIED",
          "rejected", binding.generation,
        );
      }
    }

    const scope = scopeOf(binding);
    const resolved = this.driverAndCaps(scope);
    if ("error" in resolved) {
      const status: AgentLinkBindingStatus = resolved.error === "DRIVER_UNAVAILABLE" ? "offline" : "unknown";
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status, lastCheckStatus: status, verified: false, checkedAt: now,
      });
      return this.earlyRejected(sessionUid, requestId, resolved.error, "rejected", binding.generation);
    }
    const { driver, caps } = resolved;

    const evidence = caps.tiers[binding.tier];
    if (evidence !== "available") {
      const status = evidenceStatus(evidence);
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status, lastCheckStatus: evidence, verification: caps, verified: false, checkedAt: now,
      });
      return this.earlyRejected(sessionUid, requestId, `TIER_${evidence.toUpperCase()}`, "rejected", binding.generation);
    }
    if (binding.model !== null && caps.models !== undefined && !caps.models.includes(binding.model)) {
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: binding.status, lastCheckStatus: binding.lastCheckStatus ?? binding.status,
        verification: caps, verified: false, checkedAt: now,
      });
      return this.earlyRejected(sessionUid, requestId, "MODEL_UNAVAILABLE", "rejected", binding.generation);
    }
    if (binding.nativeId !== null && this.store.wouldLoop(sessionUid, { app: binding.app, nativeId: binding.nativeId })) {
      return this.earlyRejected(sessionUid, requestId, "LOOPBACK", "rejected", binding.generation);
    }
    if (binding.nativeId === null && !caps.create) {
      return this.earlyRejected(sessionUid, requestId, "CREATE_UNSUPPORTED", "rejected", binding.generation);
    }
    if (caps.context !== true && notes.length > 0) {
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: binding.status, lastCheckStatus: binding.lastCheckStatus ?? binding.status,
        verification: caps, verified: false, checkedAt: now,
      });
      return this.earlyRejected(sessionUid, requestId, "CONTEXT_UNSUPPORTED", "rejected", binding.generation);
    }
    if (signal?.aborted) return this.earlyRejected(sessionUid, requestId, "ABORTED");

    const claim = this.store.claimRequest({
      requestId, sessionUid, generation: binding.generation, payloadHash, now,
    });
    if (claim.kind === "existing") return this.replayRequest(claim.request, sessionUid, payloadHash, now);
    if (claim.kind === "unavailable") return this.earlyRejected(sessionUid, requestId, "STATE_CHANGED");
    if (claim.kind === "busy") return this.storedReceipt(claim.request);
    binding = claim.binding;
    const token: TurnToken = {
      requestId, sessionUid, generation: binding.generation,
      keepContext: binding.keepContext, tier: binding.tier, mode: binding.mode, model: binding.model, scope,
    };
    this.inFlight.add(requestId);
    try {
      return await this.executeTurn(driver, caps, binding, token, text, notes, signal);
    } catch {
      try {
        return await this.finishUncertain(token, "INTERNAL_ERROR", {
          status: "unknown", verification: caps, lastCheckStatus: "unknown",
        });
      } catch {
        return this.earlyRejected(sessionUid, requestId, "INTERNAL_ERROR", "uncertain");
      }
    } finally {
      this.inFlight.delete(requestId);
    }
  }

  private async executeTurn(
    driver: LinkDriver,
    caps: LinkCapabilities,
    initial: StoredBinding,
    token: TurnToken,
    text: string,
    notes: string[],
    signal: AbortSignal | undefined,
  ): Promise<AgentLinkTurnReceipt> {
    const scope = token.scope;
    let current = initial;
    let target: LinkTarget | null = null;
    let replacedDeleted = false;
    const aborted = (): boolean => signal?.aborted === true;

    /** Before any external call: a changed/missing/unreadable pin refuses and never leaks text. */
    const preDispatchIdentityGate = async (): Promise<AgentLinkTurnReceipt | null> => {
      if (!this.identityReader) return null;
      const { verdict } = await this.identityVerdictFor(token.sessionUid, token.generation, token.requestId);
      if (verdict === "ok") return null;
      if (verdict === "stale") return this.staleOutcome(token);
      if (verdict === "changed") {
        const receipt = await this.finishRejected(token, "IDENTITY_CHANGED");
        this.store.quarantineIdentity({
          sessionUid: token.sessionUid, expectedGeneration: token.generation,
          reason: "IDENTITY_CHANGED", now: this.nowStamp(),
        });
        return receipt;
      }
      return this.finishRejected(token, "IDENTITY_UNVERIFIED");
    };

    /** Once create/send was submitted: unknown outcome stays uncertain; changed identity scrubs content.
     *  When the live identity is unreadable after submission, keep a discloseable failure reason
     *  already produced by the driver instead of overwriting it with IDENTITY_UNVERIFIED. */
    const inFlightIdentityGate = async (
      createUnknown = false,
      preserveReason?: string,
    ): Promise<AgentLinkTurnReceipt | null> => {
      if (!this.identityReader) return null;
      const { verdict } = await this.identityVerdictFor(token.sessionUid, token.generation, token.requestId);
      if (verdict === "ok") return null;
      if (verdict === "stale") return this.staleOutcome(token);
      if (verdict === "changed") {
        this.store.quarantineIdentity({
          sessionUid: token.sessionUid, expectedGeneration: token.generation,
          reason: "IDENTITY_CHANGED", now: this.nowStamp(), createUnknown,
        });
        return this.staleOutcome(token);
      }
      if (createUnknown) {
        this.store.markCreateUnknown({
          sessionUid: token.sessionUid, requestId: token.requestId, expectedGeneration: token.generation,
          verification: caps, now: this.nowStamp(),
        });
      }
      return this.finishUncertain(token, preserveReason ?? "IDENTITY_UNVERIFIED", {
        status: "unknown", verification: caps, lastCheckStatus: "unknown",
      });
    };

    /** Synchronously re-check that this exact request still owns the live dispatch state. */
    const dispatchOwnershipOk = (
      requestStatus: "creating" | "dispatching" = "dispatching",
      expectedNativeId?: string | null,
    ): boolean => {
      const binding = this.store.getBinding(token.sessionUid);
      if (
        !binding
        || isInactiveBindingStatus(binding.status)
        || binding.clearedAt !== null
        || binding.revokedAt !== null
        || binding.generation !== token.generation
        || binding.activeRequestId !== token.requestId
        || binding.sessionUid !== token.sessionUid
        || binding.mode !== token.mode
        || binding.tier !== token.tier
        || binding.model !== token.model
        || !sameScope(scopeOf(binding), token.scope)
      ) return false;
      if (expectedNativeId !== undefined && binding.nativeId !== expectedNativeId) return false;
      if (this.identityReader !== null) {
        // The persisted pin must still exist and be unbroken. Its audit-mirror generation may
        // lag behind a directly advanced public generation, so existence + not-broken is the
        // synchronous check here; the live fingerprint comparison remains the authoritative
        // identity proof and the generation ownership is checked above.
        const pin = parseBindingIdentityPin(binding.verificationJson);
        if (!pin || pin.broken === true) return false;
      }
      const request = this.store.getRequest(token.requestId);
      return request !== null
        && request.sessionUid === token.sessionUid
        && request.generation === token.generation
        && request.status === requestStatus;
    };

    /** Call the notes hook without awaiting: a plain boolean is authoritative synchronously;
     *  only a genuine PromiseLike value is handed back for explicit async handling. */
    const tryAuthorizeNotesSync = (
      nativeId: string | null,
    ): { kind: "sync"; allowed: boolean } | { kind: "async"; promise: PromiseLike<unknown> } => {
      const hook = this.authorizeNotesHook;
      if (!hook) return { kind: "sync", allowed: false };
      const pending = [...notes];
      const context: AgentLinkAuthorization = {
        action: "notes",
        sessionUid: token.sessionUid,
        scope: { ...token.scope },
        tier: token.tier,
        mode: token.mode,
        requestId: token.requestId,
        generation: token.generation,
        nativeId,
        notes: pending,
      };
      try {
        const result = hook(context, pending);
        if (isThenableResult(result)) {
          // If the fence cannot use this asynchronous answer synchronously, its rejection must
          // still be observed here (the caller either awaits it or refuses the send).
          consumeThenableRejection(result);
          return { kind: "async", promise: result };
        }
        return { kind: "sync", allowed: result === true };
      } catch {
        return { kind: "sync", allowed: false };
      }
    };

    /** Synchronous send-authorization re-check for the commit fence. Production host hooks
     *  answer synchronously. A thenable is returned (with its rejection already observed) so
     *  the one async-only caller can await it as the last async step; a synchronous caller
     *  treats a thenable as unconfirmed and fails closed without waiting. */
    const tryAuthorizeSendSync = (
      nativeId: string | null,
    ): { kind: "sync"; allowed: boolean } | { kind: "async"; promise: PromiseLike<unknown> } => {
      const hook = this.authorizeHook;
      if (!hook) return { kind: "sync", allowed: true };
      const context: AgentLinkAuthorization = {
        action: "send",
        sessionUid: token.sessionUid,
        scope: { ...token.scope },
        tier: token.tier,
        mode: token.mode,
        requestId: token.requestId,
        generation: token.generation,
        nativeId,
      };
      try {
        const result = hook(context);
        if (isThenableResult(result)) {
          consumeThenableRejection(result);
          return { kind: "async", promise: result };
        }
        return { kind: "sync", allowed: result === true };
      } catch {
        return { kind: "sync", allowed: false };
      }
    };

    /** Synchronous create-authorization re-check for the create commit fence and the local
     *  driver callback. Production host hooks answer synchronously; a thenable is returned
     *  with its rejection observed so the single async-only fence step can await it, while
     *  every synchronous caller treats it as unconfirmed and fails closed. */
    const tryAuthorizeCreateSync = (
      nativeId: string | null,
    ): { kind: "sync"; allowed: boolean } | { kind: "async"; promise: PromiseLike<unknown> } => {
      const hook = this.authorizeHook;
      if (!hook) return { kind: "sync", allowed: true };
      const context: AgentLinkAuthorization = {
        action: "create",
        sessionUid: token.sessionUid,
        scope: { ...token.scope },
        tier: token.tier,
        mode: token.mode,
        requestId: token.requestId,
        generation: token.generation,
        nativeId,
      };
      try {
        const result = hook(context);
        if (isThenableResult(result)) {
          consumeThenableRejection(result);
          return { kind: "async", promise: result };
        }
        return { kind: "sync", allowed: result === true };
      } catch {
        return { kind: "sync", allowed: false };
      }
    };

    if (aborted()) return this.finishRejected(token, "ABORTED");
    let identityGate = await preDispatchIdentityGate();
    if (identityGate !== null) return identityGate;
    // Notes are separately re-authorized for every send, before any external call.
    if (notes.length > 0) {
      const notesAllowed = await this.authorizedNotes(token, initial.nativeId, notes);
      if (aborted()) return this.finishRejected(token, "ABORTED");
      if (!notesAllowed) return this.finishRejected(token, "NOTES_NOT_AUTHORIZED", { verification: caps });
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
    }

    if (current.nativeId !== null) {
      const nativeId = current.nativeId;
      if (aborted()) return this.finishRejected(token, "ABORTED");
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      const inspectAllowed = await this.authorized("inspect", this.subjectOfToken(token), {
        requestId: token.requestId, generation: token.generation, nativeId,
      });
      if (aborted()) return this.finishRejected(token, "ABORTED");
      if (!inspectAllowed) return this.revokeAndReject(token);
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      let check: unknown;
      try {
        check = await driver.inspect(nativeId);
      } catch {
        if (aborted()) return this.finishRejected(token, "ABORTED");
        identityGate = await preDispatchIdentityGate();
        if (identityGate !== null) return identityGate;
        return this.finishCheckFailure(token, current, caps, "unknown", "TARGET_UNKNOWN");
      }
      if (aborted()) return this.finishRejected(token, "ABORTED");
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      const status = parseCheckStatus(check);
      if (status === null) return this.finishCheckFailure(token, current, caps, "unknown", "TARGET_UNKNOWN");
      if (status === "ready") {
        let verified: LinkTarget;
        try {
          verified = safeTarget((check as { target?: unknown }).target, scope, nativeId);
        } catch {
          return this.finishCheckFailure(token, current, caps, "mismatch", "TARGET_MISMATCH");
        }
        identityGate = await preDispatchIdentityGate();
        if (identityGate !== null) return identityGate;
        const updated = this.store.recordCheck({
          sessionUid: token.sessionUid, expectedGeneration: token.generation,
          status: "ready", lastCheckStatus: "ready", title: verified.title, verification: caps,
          verified: true, checkedAt: this.nowStamp(),
        });
        if (!updated) return this.staleOutcome(token);
        current = updated;
        target = verified;
      } else if (status === "deleted") {
        identityGate = await preDispatchIdentityGate();
        if (identityGate !== null) return identityGate;
        const updated = this.store.recordCheck({
          sessionUid: token.sessionUid, expectedGeneration: token.generation,
          status: "deleted", lastCheckStatus: "deleted", verification: caps,
          verified: false, checkedAt: this.nowStamp(), markTargetDeleted: true,
        });
        if (!updated) return this.staleOutcome(token);
        current = updated;
        if (linkAccountNeedsConfirmation(scope.app)) {
          // Official accounts of these apps have no public read-only identity proof. A trusted
          // deletion report is not permission to create a replacement under a possibly changed
          // account: keep the old target mapping deleted until the user confirms and rebinds.
          return this.finishRejected(token, "TARGET_DELETED", {
            status: "deleted", verification: caps, lastCheckStatus: "deleted",
          });
        }
        target = null;
        replacedDeleted = true;
      } else {
        const reason = checkErrorCode(status);
        identityGate = await preDispatchIdentityGate();
        if (identityGate !== null) return identityGate;
        return this.finishCheckFailure(token, current, caps, status, reason);
      }
    }

    if (target === null) {
      // Restoring context is only for the first continuation after a confirmed deletion replacement.
      // If retained text cannot be carried, refuse before creating and keep the binding on the old target.
      if (replacedDeleted && token.keepContext) {
        const restoreTurns = this.store.listTurns(token.sessionUid);
        if (restoreTurns.length > 0) {
          const restorePlan = caps.context === true
            ? planHistory(restoreTurns, this.limits.maxContextChars, this.limits.maxContextTurns)
            : { history: [], truncated: false };
          if (restorePlan.history.length === 0) {
            return this.finishRejected(token, "CONTEXT_UNSUPPORTED", { status: current.status, verification: caps });
          }
        }
      }
      if (!caps.create) {
        return this.finishRejected(token, "CREATE_UNSUPPORTED", { status: current.status, verification: caps });
      }
      if (aborted()) return this.finishRejected(token, "ABORTED");
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      const createAuth = await this.authorizedOutcome("create", this.subjectOfToken(token), {
        requestId: token.requestId, generation: token.generation, nativeId: current.nativeId,
      });
      if (aborted()) return this.finishRejected(token, "ABORTED");
      if (!createAuth.allowed) return this.revokeAndReject(token);
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      if (aborted()) return this.finishRejected(token, "ABORTED");
      if (!this.store.markRequestProgress(token.requestId, token.sessionUid, token.generation, "creating", this.nowStamp())) {
        return this.staleOutcome(token);
      }
      if (aborted()) return this.finishRejected(token, "ABORTED");
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
      if (aborted()) return this.finishRejected(token, "ABORTED");

      /**
       * Synchronous, repeatable create-boundary re-authorization. Every call re-reads current
       * state: active request/source ownership, binding generation/target/scope, revoke/clear/
       * unbind/cancel, persisted pin evidence, synchronous live identity where readable, the
       * exact pending notes array, and the synchronous create hook. It never awaits or writes.
       */
      const createFenceVerdict = (includeCreateHook: boolean):
        | "ok"
        | "aborted"
        | "stale"
        | "revoked"
        | "authorization_unverified"
        | "identity_unverified"
        | "identity_changed" => {
        if (aborted()) return "aborted";
        if (!dispatchOwnershipOk("creating", current.nativeId)) return "stale";
        const identityRefusal = this.syncFenceIdentityCheck(token, true);
        if (identityRefusal !== null) return identityRefusal;
        if (!dispatchOwnershipOk("creating", current.nativeId)) return "stale";
        if (notes.length > 0) {
          const notesAttempt = tryAuthorizeNotesSync(current.nativeId);
          if (notesAttempt.kind !== "sync" || !notesAttempt.allowed) return "revoked";
          if (!dispatchOwnershipOk("creating", current.nativeId)) return "stale";
          const identityAfterNotes = this.syncFenceIdentityCheck(token, true);
          if (identityAfterNotes !== null) return identityAfterNotes;
        }
        if (includeCreateHook) {
          const createAttempt = tryAuthorizeCreateSync(current.nativeId);
          if (createAttempt.kind !== "sync") return "authorization_unverified";
          if (!createAttempt.allowed) return "revoked";
        }
        return dispatchOwnershipOk("creating", current.nativeId) ? "ok" : "stale";
      };

      // Final synchronous commit fence after the last async identity/authorization wait.
      // A sync hook is re-verified right here with no further await; an async-only hook gets
      // exactly one awaited fence check as the last async step, then every synchronously
      // readable state is re-verified again before any driver is invoked.
      if (createAuth.synchronous) {
        const verdict = createFenceVerdict(true);
        if (verdict === "aborted") return this.finishRejected(token, "ABORTED");
        if (verdict === "stale") return this.staleOutcome(token);
        if (verdict === "revoked") return this.revokeAndReject(token);
        if (verdict !== "ok") return this.settleFenceIdentityRefusal(token, verdict);
      } else {
        const fenceAuth = tryAuthorizeCreateSync(current.nativeId);
        if (fenceAuth.kind === "sync") {
          if (!fenceAuth.allowed) return this.revokeAndReject(token);
          if (!dispatchOwnershipOk("creating", current.nativeId)) return this.staleOutcome(token);
        } else {
          let resolved: unknown;
          try {
            resolved = await fenceAuth.promise;
          } catch {
            if (aborted()) return this.finishRejected(token, "ABORTED");
            return this.revokeAndReject(token);
          }
          if (aborted()) return this.finishRejected(token, "ABORTED");
          if (resolved !== true) return this.revokeAndReject(token);
          if (!dispatchOwnershipOk("creating", current.nativeId)) return this.staleOutcome(token);
          // We just awaited an async authorization answer: an async-only identity reader can
          // no longer be proven synchronously after that wait, so it must fail closed here
          // (same rule as the send path's post-await fence).
          const identityRefusal = this.syncFenceIdentityCheck(token, false);
          if (identityRefusal !== null) return this.settleFenceIdentityRefusal(token, identityRefusal);
          if (notes.length > 0) {
            const notesRecheck = tryAuthorizeNotesSync(current.nativeId);
            if (notesRecheck.kind !== "sync" || !notesRecheck.allowed) return this.revokeAndReject(token);
            if (!dispatchOwnershipOk("creating", current.nativeId)) return this.staleOutcome(token);
          }
          if (aborted()) return this.finishRejected(token, "ABORTED");
        }
        const verdict = createFenceVerdict(false);
        if (verdict === "aborted") return this.finishRejected(token, "ABORTED");
        if (verdict === "stale") return this.staleOutcome(token);
        if (verdict === "revoked") return this.revokeAndReject(token);
        if (verdict !== "ok") return this.settleFenceIdentityRefusal(token, verdict);
      }

      // Local-only callback handed to the driver: never part of the create input or any wire.
      // Any unconfirmed/async/throwing answer fails closed; the driver calls it after all its
      // own async waits and immediately before submitting the native create.
      const authorizeCreate = (): boolean => {
        try {
          return createFenceVerdict(true) === "ok";
        } catch {
          return false;
        }
      };
      const createRequestId = `agent-link-create:${token.sessionUid}:${token.generation}:${token.generation + 1}`;
      let createdRaw: unknown;
      try {
        createdRaw = await driver.create({
          title: current.title.length > 0 ? current.title : "新对话",
          requestId: createRequestId,
          ...(token.model !== null ? { model: token.model } : {}),
        }, authorizeCreate);
      } catch (error) {
        if (isCreatePreSubmitRefusal(error)) {
          // The driver refused before submitting anything: never mark CREATE_UNKNOWN and
          // never revoke a healthy binding. Re-read the live state once to pick the right
          // terminal receipt (revoked source/notes still revoke and report REVOKED).
          if (aborted()) return this.finishRejected(token, "ABORTED");
          const verdict = createFenceVerdict(true);
          if (verdict === "aborted") return this.finishRejected(token, "ABORTED");
          if (verdict === "stale") return this.staleOutcome(token);
          if (verdict === "revoked") return this.revokeAndReject(token);
          if (verdict === "ok") return this.finishRejected(token, "AUTHORIZATION_UNVERIFIED");
          return this.settleFenceIdentityRefusal(token, verdict);
        }
        const flight = await inFlightIdentityGate(true, "CREATE_UNKNOWN");
        if (flight !== null) return flight;
        // The create call was already submitted; another requestId must not blindly create again.
        this.store.markCreateUnknown({
          sessionUid: token.sessionUid, requestId: token.requestId, expectedGeneration: token.generation,
          verification: caps, now: this.nowStamp(),
        });
        return this.finishUncertain(token, "CREATE_UNKNOWN", { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
      }
      identityGate = await inFlightIdentityGate(true);
      if (identityGate !== null) return identityGate;
      let created: LinkTarget;
      try {
        created = safeTarget(createdRaw, scope);
      } catch {
        const flight = await inFlightIdentityGate(true, "CREATE_INVALID");
        if (flight !== null) return flight;
        this.store.markCreateUnknown({
          sessionUid: token.sessionUid, requestId: token.requestId, expectedGeneration: token.generation,
          verification: caps, now: this.nowStamp(),
        });
        return this.finishUncertain(token, "CREATE_INVALID", { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
      }
      let updated: StoredBinding | null;
      try {
        updated = this.store.saveCreatedTarget({
          sessionUid: token.sessionUid, requestId: token.requestId, expectedGeneration: token.generation,
          target: created, verification: caps, now: this.nowStamp(),
        });
      } catch (error) {
        if (error instanceof AgentLinkError && (error.code === "LOOPBACK" || error.code === "TARGET_CLAIMED" || error.code === "TARGET_MISMATCH")) {
          return this.finishRejected(token, error.code, { status: current.status, verification: caps });
        }
        this.store.markCreateUnknown({
          sessionUid: token.sessionUid, requestId: token.requestId, expectedGeneration: token.generation,
          verification: caps, now: this.nowStamp(),
        });
        return this.finishUncertain(token, "CREATE_UNKNOWN", { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
      }
      if (!updated) return this.staleOutcome(token);
      current = updated;
      target = created;
      token.generation = updated.generation;
      identityGate = await preDispatchIdentityGate();
      if (identityGate !== null) return identityGate;
    }

    const verifiedTarget = target;
    const fresh = this.store.isClaimActive(token.sessionUid, token.requestId, token.generation);
    if (!fresh) return this.staleOutcome(token);
    // Persistent sessions already own their history. Only a first continuation after a confirmed
    // deletion replacement, or a genuinely stateless task tier, receives the retained conversation.
    const needsHistory = token.tier === "task" || replacedDeleted;
    const retained = needsHistory && token.keepContext ? this.store.listTurns(token.sessionUid) : [];
    const historyPlan = planHistory(retained, this.limits.maxContextChars, this.limits.maxContextTurns);
    if (historyPlan.history.length > 0 && caps.context !== true) {
      return this.finishRejected(token, "CONTEXT_UNSUPPORTED", { status: fresh.status, verification: caps });
    }
    if (aborted()) return this.finishRejected(token, "ABORTED");
    identityGate = await preDispatchIdentityGate();
    if (identityGate !== null) return identityGate;
    const sendAuth = await this.authorizedOutcome("send", this.subjectOfToken(token), {
      requestId: token.requestId, generation: token.generation, nativeId: fresh.nativeId,
    });
    if (aborted()) return this.finishRejected(token, "ABORTED");
    if (!sendAuth.allowed) return this.revokeAndReject(token);
    identityGate = await preDispatchIdentityGate();
    if (identityGate !== null) return identityGate;
    if (aborted()) return this.finishRejected(token, "ABORTED");
    if (!this.store.markRequestProgress(token.requestId, token.sessionUid, token.generation, "dispatching", this.nowStamp())) {
      return this.staleOutcome(token);
    }
    if (aborted()) return this.finishRejected(token, "ABORTED");
    identityGate = await preDispatchIdentityGate();
    if (identityGate !== null) return identityGate;
    // Synchronous commit fence: all async identity/authorization work is complete. Re-read
    // ownership first, then authorize the exact pending notes without awaiting a plain boolean.
    if (!dispatchOwnershipOk()) return this.staleOutcome(token);
    if (notes.length > 0) {
      let notesAttempt = tryAuthorizeNotesSync(fresh.nativeId);
      if (notesAttempt.kind === "async") {
        let resolved: unknown;
        try {
          resolved = await notesAttempt.promise;
        } catch {
          return this.revokeAndReject(token);
        }
        if (aborted()) return this.finishRejected(token, "ABORTED");
        if (resolved !== true) return this.revokeAndReject(token);
        // After an async hook the state may have moved: require both ownership and a
        // synchronous exact-notes re-check; an async-only verifier cannot pass the fence.
        if (!dispatchOwnershipOk()) return this.staleOutcome(token);
        notesAttempt = tryAuthorizeNotesSync(fresh.nativeId);
        if (notesAttempt.kind !== "sync") return this.revokeAndReject(token);
        if (notesAttempt.allowed) {
          // That await was the last asynchronous authorization step: the live identity can
          // only be admitted if it is still synchronously provable right now.
          const identityRefusal = this.syncFenceIdentityCheck(token);
          if (identityRefusal !== null) return this.settleFenceIdentityRefusal(token, identityRefusal);
        }
      }
      if (notesAttempt.kind !== "sync" || !notesAttempt.allowed) return this.revokeAndReject(token);
      if (!dispatchOwnershipOk()) return this.staleOutcome(token);
    }
    if (aborted()) return this.finishRejected(token, "ABORTED");
    if (!dispatchOwnershipOk()) return this.staleOutcome(token);
    // Send authorization at the commit fence. The production host hook is synchronous and is
    // re-verified right here with no further await: a state change while the final identity /
    // notes reads were awaiting must stop the call before the driver is invoked. An async-only
    // hook is performed exactly once here as the last async step, then every state that can be
    // read reliably is re-verified synchronously. If live identity is also async-only, current
    // validity cannot be proven synchronously, so the send is refused without retry.
    if (sendAuth.synchronous) {
      const fenceAuth = tryAuthorizeSendSync(fresh.nativeId);
      if (fenceAuth.kind !== "sync") return this.finishRejected(token, "AUTHORIZATION_UNVERIFIED");
      if (!fenceAuth.allowed) return this.revokeAndReject(token);
      if (!dispatchOwnershipOk()) return this.staleOutcome(token);
    } else {
      const fenceAuth = tryAuthorizeSendSync(fresh.nativeId);
      if (fenceAuth.kind === "sync") {
        if (!fenceAuth.allowed) return this.revokeAndReject(token);
        if (!dispatchOwnershipOk()) return this.staleOutcome(token);
      } else {
        let resolved: unknown;
        try {
          resolved = await fenceAuth.promise;
        } catch {
          if (aborted()) return this.finishRejected(token, "ABORTED");
          return this.revokeAndReject(token);
        }
        if (aborted()) return this.finishRejected(token, "ABORTED");
        if (resolved !== true) return this.revokeAndReject(token);
        if (!dispatchOwnershipOk()) return this.staleOutcome(token);
        const identityRefusal = this.syncFenceIdentityCheck(token);
        if (identityRefusal !== null) return this.settleFenceIdentityRefusal(token, identityRefusal);
        if (notes.length > 0) {
          const notesRecheck = tryAuthorizeNotesSync(fresh.nativeId);
          if (notesRecheck.kind !== "sync" || !notesRecheck.allowed) return this.revokeAndReject(token);
          if (!dispatchOwnershipOk()) return this.staleOutcome(token);
        }
        if (aborted()) return this.finishRejected(token, "ABORTED");
      }
    }
    if (aborted()) return this.finishRejected(token, "ABORTED");
    if (!dispatchOwnershipOk()) return this.staleOutcome(token);

    /**
     * Synchronous, repeatable, read-only delivery-boundary re-authorization handed to the
     * driver as its optional second `send` argument. It is created per request and never put
     * into `input`, persisted records, logs or wire payloads. Every check below re-reads
     * current state: active request/source ownership, binding generation/target/scope,
     * revoke/clear/unbind/cancel, persisted pin evidence, synchronous live identity where
     * the reader is synchronously usable, the exact pending notes array, and the send hook.
     * An async-only identity reader (verified remote scope) is not polled here; its awaited
     * pre-dispatch gate and the persisted unbroken pin remain the identity proof.
     */
    const authorizeDispatch = (): boolean => {
      try {
        if (aborted()) return false;
        const ownedNow = (): boolean => {
          if (aborted() || !dispatchOwnershipOk()) return false;
          const binding = this.store.getBinding(token.sessionUid);
          return binding !== null && binding.nativeId === verifiedTarget.nativeId;
        };
        if (!ownedNow()) return false;
        if (this.identityReader !== null) {
          const binding = this.store.getBinding(token.sessionUid);
          if (!binding) return false;
          const pin = parseBindingIdentityPin(binding.verificationJson);
          if (!pin || pin.broken === true) return false;
          if (!this.asyncIdentityScopes.has(scopeKey(token.scope))) {
            const live = this.readPinnedLiveIdentitySync(scopeOf(binding));
            // A synchronously-readable scope must answer now: unreadable, changed or an
            // unexpected thenable (unconfirmed evidence) fails closed. Only scopes already
            // proven async-only by the awaited pre-dispatch gate skip this synchronous read.
            if (live === null || live === undefined || live !== pin.fingerprint) return false;
          }
        }
        if (!ownedNow()) return false;
        if (notes.length > 0) {
          const notesAttempt = tryAuthorizeNotesSync(verifiedTarget.nativeId);
          if (notesAttempt.kind !== "sync" || !notesAttempt.allowed) return false;
          if (!ownedNow()) return false;
        }
        const sendAttempt = tryAuthorizeSendSync(verifiedTarget.nativeId);
        if (sendAttempt.kind !== "sync" || !sendAttempt.allowed) return false;
        return ownedNow();
      } catch {
        return false;
      }
    };

    let rawResult: unknown;
    try {
      const sendPromise = driver.send({
        target: verifiedTarget,
        requestId: token.requestId,
        text,
        history: historyPlan.history.map((turn) => ({ role: turn.role, text: turn.text, eventId: turn.eventId })),
        notes: [...notes],
        ...(token.model !== null ? { model: token.model } : {}),
      }, authorizeDispatch);
      rawResult = await sendPromise;
    } catch {
      let flight = await inFlightIdentityGate(false, "RESULT_UNKNOWN");
      if (flight !== null) return flight;
      if (!(await this.authorized("send", this.subjectOfToken(token), {
        requestId: token.requestId, generation: token.generation, nativeId: fresh.nativeId,
      }))) {
        return this.revokeSubmittedAsUncertain(token);
      }
      flight = await inFlightIdentityGate(false, "RESULT_UNKNOWN");
      if (flight !== null) return flight;
      return this.finishUncertain(token, "RESULT_UNKNOWN", { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
    }
    const parsed = parseDriverResult(rawResult);
    // The driver only returns this exact pair when it refused BEFORE handing the request to
    // the target (the submission fence failed). Post-submit failures are `uncertain`, never
    // `rejected`, so this branch settles a definitively unsent request without revoking the
    // binding or discarding its persisted evidence.
    const refusedBeforeSubmit = parsed?.status === "rejected" && parsed.reason === "AUTHORIZATION_UNVERIFIED";
    let preserveReason: string | undefined;
    if (parsed === null) preserveReason = "RESULT_INVALID";
    else if (parsed.status === "uncertain") preserveReason = parsed.reason ?? "RESULT_UNKNOWN";
    else if (parsed.status === "rejected") preserveReason = parsed.reason;
    let flight = await inFlightIdentityGate(false, preserveReason);
    if (flight !== null) return flight;
    // A submitted send must be reconciled even if the caller's signal aborted meanwhile. However,
    // authorization revoked while the send was in flight must discard the late result.
    if (!refusedBeforeSubmit) {
      if (!(await this.authorized("send", this.subjectOfToken(token), {
        requestId: token.requestId, generation: token.generation, nativeId: fresh.nativeId,
      }))) {
        return this.revokeSubmittedAsUncertain(token);
      }
      flight = await inFlightIdentityGate(false, preserveReason);
      if (flight !== null) return flight;
    }
    if (!parsed) {
      return this.finishUncertain(token, "RESULT_INVALID", { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
    }

    if (parsed.status === "completed" || parsed.status === "accepted") {
      const safe: ReceiptFields = { status: parsed.status };
      if (parsed.status === "completed" && parsed.reply !== undefined) safe.reply = parsed.reply;
      if (parsed.eventId !== undefined) safe.eventId = parsed.eventId;
      if (parsed.reason !== undefined) safe.reason = parsed.reason;
      if (needsHistory && historyPlan.truncated) {
        safe.contextTruncated = true;
        safe.notice = CONTEXT_TRUNCATED_NOTICE;
      }
      const retain = token.keepContext && caps.context === true;
      const persist: ReceiptFields = { ...safe };
      if (!retain) delete persist.reply;
      const turns: Array<{ role: "user" | "assistant"; text: string; eventId: string }> = [];
      if (retain) {
        turns.push({ role: "user", text, eventId: `${token.requestId}#user` });
        if (parsed.status === "completed" && typeof parsed.reply === "string" && parsed.reply.length > 0) {
          turns.push({
            role: "assistant",
            text: parsed.reply,
            eventId: parsed.eventId !== undefined && parsed.eventId.length > 0 ? parsed.eventId : `${token.requestId}#assistant`,
          });
        }
      }
      return this.finishFromStore(
        token,
        safe,
        { status: "ready", title: verifiedTarget.title, verification: caps, lastCheckStatus: "ready", verified: true },
        turns,
        persist,
      );
    }

    if (parsed.status === "uncertain") {
      const safe: ReceiptFields = { status: "uncertain" };
      if (parsed.reason !== undefined) safe.reason = parsed.reason;
      return this.finishFromStore(token, safe, { status: "unknown", verification: caps, lastCheckStatus: "unknown" });
    }

    const safe: ReceiptFields = { status: "rejected" };
    if (parsed.reason !== undefined) safe.reason = parsed.reason;
    if (refusedBeforeSubmit) return this.finishFromStore(token, safe);
    const rejectedStatus = rejectedSendBindingStatus(parsed.reason);
    return this.finishFromStore(token, safe, {
      status: rejectedStatus, verification: caps, lastCheckStatus: rejectedStatus,
    });
  }

  async verifyBinding(sessionUidInput: string, expectedGeneration?: number): Promise<AgentLinkVerifyResult> {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const expected = optionalGeneration(expectedGeneration, "expectedGeneration");
    const binding = this.store.getBinding(sessionUid);
    if (!binding) return { status: "missing", reason: "NOT_BOUND" };
    if (isInactiveBindingStatus(binding.status)) {
      return {
        status: "rejected",
        reason: binding.status === "cleared" ? "CLEARED" : binding.status === "revoked" ? "REVOKED" : "UNBOUND",
      };
    }
    if (expected !== undefined && binding.generation !== expected) {
      return { status: "rejected", reason: "STALE_BINDING" };
    }
    if (binding.createUnknown) {
      return { status: "unknown", reason: "CREATE_UNKNOWN_PENDING" };
    }
    const identityGuard = async (): Promise<AgentLinkVerifyResult | null> => {
      if (!this.identityReader) return null;
      const { verdict } = await this.identityVerdictFor(sessionUid, binding.generation);
      if (verdict === "ok") return null;
      if (verdict === "stale") return { status: "unknown", reason: "STALE" };
      if (verdict === "changed") {
        this.store.quarantineIdentity({
          sessionUid, expectedGeneration: binding.generation, reason: "IDENTITY_CHANGED", now: this.nowStamp(),
        });
        return { status: "rejected", reason: "IDENTITY_CHANGED" };
      }
      return { status: "rejected", reason: "IDENTITY_UNVERIFIED" };
    };
    let identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const scope = scopeOf(binding);
    const resolved = this.driverAndCaps(scope);
    if ("error" in resolved) {
      const status: AgentLinkBindingStatus = resolved.error === "DRIVER_UNAVAILABLE" ? "offline" : "unknown";
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status, lastCheckStatus: status, verified: false, checkedAt: this.nowStamp(),
      });
      return { status, reason: resolved.error };
    }
    const { driver, caps } = resolved;
    const evidence = caps.tiers[binding.tier];
    if (evidence !== "available") {
      const status = evidenceStatus(evidence);
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status, lastCheckStatus: evidence, verification: caps, verified: false, checkedAt: this.nowStamp(),
      });
      return { status, reason: "TIER_NOT_AVAILABLE" };
    }
    if (binding.nativeId === null) {
      this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: binding.status, lastCheckStatus: binding.status, verification: caps,
        verified: false, checkedAt: this.nowStamp(),
      });
      return { status: binding.status, reason: "NO_TARGET" };
    }
    const nativeId = binding.nativeId;
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    if (!(await this.authorized("inspect", this.subjectOfRow(binding), {
      generation: binding.generation, nativeId,
    }))) {
      this.revokeAtGeneration(sessionUid, binding.generation);
      return { status: "rejected", reason: "UNAUTHORIZED" };
    }
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    let check: unknown;
    try {
      check = await driver.inspect(nativeId);
    } catch {
      identityDenied = await identityGuard();
      if (identityDenied !== null) return identityDenied;
      const updated = this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: "unknown", lastCheckStatus: "unknown", verification: caps, verified: false, checkedAt: this.nowStamp(),
      });
      return updated ? { status: "unknown", reason: "TARGET_UNKNOWN" } : { status: "unknown", reason: "STALE" };
    }
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const status = parseCheckStatus(check);
    if (status === null) {
      const updated = this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: "unknown", lastCheckStatus: "unknown", verification: caps, verified: false, checkedAt: this.nowStamp(),
      });
      return updated ? { status: "unknown", reason: "TARGET_UNKNOWN" } : { status: "unknown", reason: "STALE" };
    }
    if (status === "ready") {
      let target: LinkTarget;
      try {
        target = safeTarget((check as { target?: unknown }).target, scope, nativeId);
      } catch {
        this.store.recordCheck({
          sessionUid, expectedGeneration: binding.generation,
          status: "mismatch", lastCheckStatus: "mismatch", verification: caps, verified: false, checkedAt: this.nowStamp(),
        });
        return { status: "mismatch", reason: "TARGET_MISMATCH" };
      }
      identityDenied = await identityGuard();
      if (identityDenied !== null) return identityDenied;
      const updated = this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: "ready", lastCheckStatus: "ready", title: target.title, verification: caps,
        verified: true, checkedAt: this.nowStamp(),
      });
      return updated ? { status: "ready", target } : { status: "unknown", reason: "STALE" };
    }
    if (status === "deleted") {
      identityDenied = await identityGuard();
      if (identityDenied !== null) return identityDenied;
      const updated = this.store.recordCheck({
        sessionUid, expectedGeneration: binding.generation,
        status: "deleted", lastCheckStatus: "deleted", verification: caps, verified: false,
        checkedAt: this.nowStamp(), markTargetDeleted: true,
      });
      return updated ? { status: "deleted" } : { status: "unknown", reason: "STALE" };
    }
    const mapped = status as AgentLinkBindingStatus;
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const updated = this.store.recordCheck({
      sessionUid, expectedGeneration: binding.generation,
      status: mapped, lastCheckStatus: status, verification: caps, verified: false, checkedAt: this.nowStamp(),
    });
    return updated ? { status: mapped, reason: checkErrorCode(status) } : { status: "unknown", reason: "STALE" };
  }

  async observe(sessionUidInput: string, expectedGeneration?: number): Promise<AgentLinkObserveResult> {
    this.assertMigrated();
    const sessionUid = requireId(sessionUidInput, "sessionUid");
    const expected = optionalGeneration(expectedGeneration, "expectedGeneration");
    const binding = this.store.getBinding(sessionUid);
    if (!binding) return { status: "rejected", reason: "NOT_BOUND" };
    if (isInactiveBindingStatus(binding.status)) {
      return {
        status: "rejected",
        reason: binding.status === "cleared" ? "CLEARED" : binding.status === "revoked" ? "REVOKED" : "UNBOUND",
      };
    }
    if (expected !== undefined && binding.generation !== expected) {
      return { status: "rejected", reason: "STALE_BINDING" };
    }
    if (binding.createUnknown) return { status: "unknown", reason: "CREATE_UNKNOWN_PENDING" };
    const observedGeneration = binding.generation;
    const identityGuard = async (): Promise<AgentLinkObserveResult | null> => {
      if (!this.identityReader) return null;
      const { verdict } = await this.identityVerdictFor(sessionUid, observedGeneration);
      if (verdict === "ok") return null;
      if (verdict === "stale") return { status: "rejected", reason: "STALE_BINDING" };
      if (verdict === "changed") {
        this.store.quarantineIdentity({
          sessionUid, expectedGeneration: observedGeneration, reason: "IDENTITY_CHANGED", now: this.nowStamp(),
        });
        return { status: "rejected", reason: "IDENTITY_CHANGED" };
      }
      return { status: "rejected", reason: "IDENTITY_UNVERIFIED" };
    };
    let identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const scope = scopeOf(binding);
    const resolved = this.driverAndCaps(scope);
    if ("error" in resolved) {
      return { status: resolved.error === "DRIVER_UNAVAILABLE" ? "unknown" : "rejected", reason: resolved.error };
    }
    const { driver, caps } = resolved;
    if (caps.observe !== true || typeof driver.observe !== "function") {
      return { status: "unsupported", reason: "OBSERVE_UNSUPPORTED" };
    }
    if (binding.nativeId === null) return { status: "rejected", reason: "NO_TARGET" };
    const nativeId = binding.nativeId;
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    if (!(await this.authorized("observe", this.subjectOfRow(binding), {
      generation: observedGeneration, nativeId,
    }))) {
      return { status: "unauthorized", reason: "UNAUTHORIZED" };
    }
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    let raw: unknown;
    try {
      raw = await driver.observe(nativeId);
    } catch {
      identityDenied = await identityGuard();
      if (identityDenied !== null) return identityDenied;
      return { status: "unknown", reason: "OBSERVE_UNKNOWN" };
    }
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const current = this.store.getBinding(sessionUid);
    if (!current || isInactiveBindingStatus(current.status) || current.generation !== observedGeneration) {
      return { status: "rejected", reason: "STALE_BINDING" };
    }
    const stillAuthorized = await this.authorized("observe", this.subjectOfRow(binding), {
      generation: observedGeneration, nativeId,
    });
    identityDenied = await identityGuard();
    if (identityDenied !== null) return identityDenied;
    const latest = this.store.getBinding(sessionUid);
    if (!latest || isInactiveBindingStatus(latest.status) || latest.generation !== observedGeneration) {
      return { status: "rejected", reason: "STALE_BINDING" };
    }
    if (!stillAuthorized) return { status: "unauthorized", reason: "UNAUTHORIZED" };
    if (!Array.isArray(raw)) return { status: "rejected", reason: "INVALID_OBSERVATION" };
    const turns: LinkTurn[] = [];
    for (const item of raw) {
      const turn = safeTurn(item);
      if (!turn) return { status: "rejected", reason: "INVALID_OBSERVATION" };
      turns.push(turn);
    }
    return { status: "ok", turns };
  }

}
