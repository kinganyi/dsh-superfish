/**
 * Agent Link host runtime.
 *
 * Device-scoped discovery, explicit verification cache, binding guard, driver lifecycle
 * and the direct/command send gate. The module depends only on the frozen shared
 * contracts (`../shared/agent-link.ts`, types only) and `node:path`; every side effect
 * (database, host session lookup, disk validation, driver factories, AgentLinkService)
 * arrives through the strongly typed ports in `AgentLinkRuntimePorts`.
 *
 * Trust rules encoded here:
 * - A `LinkDiscovery` from `ports.discoverMetadata` is metadata only. It never creates a
 *   scope, never proves a capability and never marks `unknown`/`setup` as `available`.
 * - Only a successful explicit `ports.verifyApp` produces a cached scope/capabilities/
 *   fingerprint. A failed or malformed verification drops the app back to `scope=null`.
 * - A remote device never borrows the local scope, metadata or readiness.
 * - The front end's `profileId` is compared against the server-derived value; a forged
 *   or stale value is rejected with `INVALID_INPUT` before any driver or core call.
 * - `sendForMode` re-authorizes notes for every send and re-checks generation, mode,
 *   binding activity, driver registration and the pinned program/configuration-domain summary before `sendTurn`.
 * - Driver instances are cached per scope key and registered with the service exactly
 *   once; replacing a driver always unregisters the previous instance first.
 */

import { extname, isAbsolute } from "node:path";
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkDiscovery,
  LinkDriver,
  LinkEvidence,
  LinkMode,
  LinkResult,
  LinkScope,
  LinkTarget,
  LinkTier,
  LinkTurn,
} from "../shared/agent-link.ts";

/** The six chat/coding surfaces, in the shared-contract order (ChatGPT 与包内 Codex 分列). */
export const LINK_APPS: readonly LinkApp[] = ["dsh", "chatgpt", "codex", "antigravity", "workbuddy", "zcode"];
export const LINK_TIERS: readonly LinkTier[] = ["sidebar", "background", "task", "connector"];
export const LINK_MODES: readonly LinkMode[] = ["self", "command", "direct"];

const EVIDENCE_VALUES: readonly LinkEvidence[] = ["available", "unsupported", "unknown", "offline", "auth", "setup"];
const TIER_SET = new Set<string>(LINK_TIERS);
const APP_SET = new Set<string>(LINK_APPS);
const MODE_SET = new Set<string>(LINK_MODES);
const EVIDENCE_SET = new Set<string>(EVIDENCE_VALUES);

/**
 * Mirrors core `isInactiveBindingStatus` (store 0083): ONLY these three are inactive.
 * Every other status (`pending`, `ready`, `deleted`, `archived`, `busy`, `auth`,
 * `offline`, `mismatch`, `unknown`, `unsupported`, `setup`) remains a resumable binding;
 * whether a turn may be sent is decided by core `sendTurn`.
 */
const INACTIVE_BINDING_STATUSES: ReadonlySet<string> = new Set(["unbound", "cleared", "revoked"]);
const OK_OBSERVE_STATUSES: ReadonlySet<string> = new Set(["ok", "ready", "active", "completed"]);

const RUNTIME_CLOSED_MESSAGE = "Agent Link 运行时已关闭。";
const REMOTE_DRIVER_MISSING_DETAIL = "未接通跨设备驱动，暂时无法核验此设备上的应用。";
const REMOTE_BRIDGE_UNVERIFIED_DETAIL = "远端设备已配置桥接通道，点击探测后按真实核验结果展示；未核验能力不假报可用。";
/** Explicit verification evidence is short-lived; stale capability must be re-probed. */
const VERIFICATION_TTL_MS = 5 * 60_000;

export type LinkMaybePromise<T> = T | Promise<T>;
export type LinkRuntimeCleanup = () => void | Promise<void>;

/**
 * Audit attribution forwarded by the routes layer (CallAttributionOptions, e.g. `actor`).
 * Ownership is already enforced by the routes' requireOwner; the runtime never reads a
 * browser-supplied identity and treats this value as opaque/ignored.
 */
export type LinkRuntimeAttribution = Readonly<Record<string, unknown>>;

/** Persisted app location selection (settings KV shape). `installDir` is the directory. */
export interface LinkAppSelection {
  installDir?: string;
  dataDir?: string;
}
export type AgentLinkSelections = Partial<Record<LinkApp, LinkAppSelection>>;

/**
 * Optional, backward-compatible device evidence. `online` stays the legacy boolean:
 * only `online` is true; `unverified` (configured but not yet proven) and `offline`
 * (known disabled/lost) both keep `online:false` so older readers fail closed.
 */
export type LinkDeviceOnlineState = "unverified" | "online" | "offline";

export interface LinkRuntimeDevice {
  deviceId: string;
  label: string;
  online: boolean;
  onlineState?: LinkDeviceOnlineState;
}

export interface LinkHostSession {
  sessionUid?: string;
  cwd: string;
  ownerId?: string;
}

/** `executable` is the optional absolute path of the official launch file (e.g. `Codex.exe`). */
export interface LinkSelectionValidationInput {
  executable?: string;
  dataDir?: string;
}

export interface LinkVerifiedApp {
  scope: LinkScope;
  capabilities: LinkCapabilities;
  fingerprint: string;
}

/** Conservative evidence for an app whose trusted service is not verified (ACP baseline). */
export interface LinkOtherAppEvidence {
  capabilities: LinkCapabilities;
  reasons?: Partial<Record<LinkTier, string>>;
  detail?: string;
}

export interface LinkDriverHints {
  expectedFingerprint?: string;
  signal?: AbortSignal;
}

export interface LinkCreatedDriver {
  driver: LinkDriver;
  /** The program/configuration-domain summary the trusted factory verified/returned for this driver instance. */
  expectedFingerprint?: string;
}

/**
 * Cross-device bridge port injected by the host assembly. When absent (tests and hosts that
 * build ports by hand) every non-local device keeps the conservative UNSUPPORTED behaviour.
 */
export interface AgentLinkRemoteBridgePort {
  /** Synchronous: whether this non-local device has a configured bridge channel. */
  supportsDevice(deviceId: string): boolean;
  /** Base discovery entries for every remote app; unverified entries never claim availability. */
  catalogEntries(deviceId: string, sessionUid?: string): Promise<readonly unknown[]>;
  /** Remote-side verification returning `{ ok:true, scope, capabilities, fingerprint }` or `{ ok:false, reason }`. */
  verifyApp(deviceId: string, app: LinkApp, sessionUid?: string): Promise<unknown>;
  /** Validate and canonicalize a directory on the remote machine; reject with INVALID_INPUT when absent. */
  canonicalWorkspace(deviceId: string, workspace: string, app?: LinkApp): Promise<string>;
  /** Account-domain profile id on the remote machine; must equal the verified scope's profileId. */
  deriveProfileId(app: LinkApp, scopeInfo: { deviceId: string; workspace: string }): Promise<string>;
  /** Live remote program/configuration-domain summary for the exact remote scope; null when it cannot be read. */
  readFingerprint(scope: LinkScope): Promise<string | null>;
  /** Drop remembered remote verification evidence when the device/scope is no longer trusted. */
  invalidateVerification?(deviceId: string, app?: LinkApp, scope?: LinkScope): void;
}

export interface LinkDeriveProfileInput {
  app: LinkApp;
  deviceId: string;
  workspace: string;
  sessionCwd?: string;
}

/** Mirrors core `AgentLinkBindScopeInput`; `expectedGeneration: null` is converted to `0`. */
export interface AgentLinkBindScopeCoreInput {
  sessionUid: string;
  app: LinkApp;
  deviceId: string;
  profileId: string;
  workspace: string;
  tier: LinkTier;
  mode: LinkMode;
  model?: string | null;
  keepContext?: boolean;
  /** Internal trusted pin confirmed by the runtime at bind time; never derived from client input. */
  identityFingerprint?: string;
  expectedGeneration?: number;
}
/** Mirrors core `AgentLinkBindExistingInput` (nativeId is always non-null here). */
export interface AgentLinkBindExistingCoreInput extends AgentLinkBindScopeCoreInput {
  nativeId: string;
  signal?: AbortSignal;
  /** Accepted by core's parser; ignored for existing targets (title comes from inspect). */
  title?: string;
}
/** Mirrors core `AgentLinkBindPendingInput` (no nativeId; title is the future target title). */
export interface AgentLinkBindPendingCoreInput extends AgentLinkBindScopeCoreInput {
  title?: string;
}

/** Mirrors core `LinkTierRecommendation`; a plain LinkTier/null is also tolerated. */
export interface LinkTierRecommendationLike {
  tier: LinkTier | null;
  evidence?: LinkEvidence | null;
  blockedBy?: LinkTier | null;
  reason?: string;
}

export interface AgentLinkSendTurnInput {
  sessionUid: string;
  requestId: string;
  text: string;
  expectedGeneration: number;
  notes: string[];
  signal?: AbortSignal;
}

/** Tolerant description of what core `observe` may return; anything non-ok raises. */
export interface AgentLinkObserveObject {
  status?: string;
  ok?: boolean;
  code?: string;
  reason?: string;
  message?: string;
  turns?: readonly LinkTurn[];
}
export type AgentLinkObserveResult = readonly LinkTurn[] | AgentLinkObserveObject | null | undefined;

/** Internal pin view returned by the real service; never part of a public wire response. */
export interface LinkBindingIdentitySnapshot {
  fingerprint: string;
  generation: number;
  broken: boolean;
}

/**
 * Structural contract of the core `AgentLinkService` (announced for tree agent-link).
 * Methods may be synchronous or asynchronous; errors with a string `code` are propagated.
 */
export interface AgentLinkServiceLike {
  getBinding(sessionUid: string): LinkMaybePromise<LinkBinding | null>;
  bindExisting(input: AgentLinkBindExistingCoreInput): LinkMaybePromise<LinkBinding>;
  bindForNextTurn(input: AgentLinkBindPendingCoreInput): LinkMaybePromise<LinkBinding>;
  /** Core returns boolean; the runtime reads the fresh binding via getBinding instead. */
  unbind(sessionUid: string, expectedGeneration?: number | null): LinkMaybePromise<boolean | void>;
  clear(sessionUid: string, expectedGeneration?: number | null): LinkMaybePromise<boolean | void>;
  observe(sessionUid: string, expectedGeneration?: number | null): LinkMaybePromise<AgentLinkObserveResult>;
  sendTurn(input: AgentLinkSendTurnInput): LinkMaybePromise<LinkResult>;
  registerDriver(driver: LinkDriver): LinkMaybePromise<unknown>;
  unregisterDriver(scope: LinkScope): LinkMaybePromise<unknown>;
  recommendTier(capabilities: LinkCapabilities): LinkMaybePromise<LinkTier | null | LinkTierRecommendationLike>;
  /** Internal host-only program/configuration-domain pin lookup (never exposed by routes). */
  getBindingIdentity?(sessionUid: string): LinkMaybePromise<LinkBindingIdentitySnapshot | null>;
  /** Permanently retire a lifecycle after an observed program/configuration-domain change. */
  quarantineIdentity?(
    sessionUid: string,
    expectedGeneration: number,
    reason?: string,
    createUnknown?: boolean,
  ): LinkMaybePromise<unknown>;
  /** Installed by the runtime so the real service can check the pinned program/configuration-domain summary around its internal awaits. */
  setIdentityReader?(reader: ((scope: LinkScope) => string | null | Promise<string | null>) | null): void;
}

/**
 * Every dependency the host assembly must inject.
 */
export interface AgentLinkRuntimePorts {
  readonly service: AgentLinkServiceLike;
  /** Metadata-only discovery (GET catalog). Must not launch apps, create targets or send. */
  discoverMetadata(selections: AgentLinkSelections): LinkMaybePromise<readonly LinkDiscovery[]>;
  /**
   * Explicit, side-effect-free verification for a local app (POST probe). Must not send
   * a test message or create a session. Return null or throw to report failure.
   */
  verifyApp(app: LinkApp, selections: AgentLinkSelections, sessionUid?: string): LinkMaybePromise<LinkVerifiedApp | null>;
  loadSelections(): LinkMaybePromise<AgentLinkSelections>;
  saveSelections(next: AgentLinkSelections): LinkMaybePromise<void>;
  /**
   * Validate a location correction: `executable` must be an existing regular `.exe`
   * file whose fixed official name belongs to `app`; `dataDir` must be an existing
   * directory. Returns canonical `{ installDir?: dirname(executable), dataDir? }`.
   * Null/throw means the correction is rejected and nothing is saved.
   */
  validateSelection(app: LinkApp, input: LinkSelectionValidationInput): LinkMaybePromise<LinkAppSelection | null>;
  listRemoteDevices(): LinkMaybePromise<readonly LinkRuntimeDevice[]>;
  /** Live host capability reads; never cached by the runtime. */
  isDirectReady(): boolean;
  isCommandReady(): boolean;
  getHostSession(sessionUid: string): LinkMaybePromise<LinkHostSession | null>;
  /**
   * Synchronous host-session-id → sessionUid mapping. Throws when the mapping is unavailable
   * or malformed; synchronous consumers observe unexpected thenable rejections locally.
   */
  resolveSessionUid(hostSessionId: string): string | null;
  /** Canonicalize to a real existing local directory; null/throw means unusable. */
  canonicalWorkspace(workspace: string, sessionCwd?: string): LinkMaybePromise<string | null>;
  deriveProfileId(app: LinkApp, scopeParams: LinkDeriveProfileInput): LinkMaybePromise<string>;
  /**
   * Re-authorized notes for the current send. Called before every send; throw means
   * "not authorized" (the send is rejected), an empty array means "send without notes".
   */
  getAuthorizedNotes(sessionUid: string): LinkMaybePromise<readonly string[]>;
  /**
   * Trusted driver factory + program/configuration-domain verification. Returns null when a trusted driver
   * cannot be established. `expectedFingerprint` is a hint from a previous verification;
   * the returned `expectedFingerprint` becomes the baseline for later send checks.
   * A factory that positively confirmed an identity/configuration-domain mismatch against
   * the request/expected baseline rejects with COLD_IDENTITY_MISMATCH_CODE (never inferred
   * from message text); ordinary unavailability and generic MISMATCH represent no such evidence.
   */
  createDriver(scope: LinkScope, hints: LinkDriverHints): LinkMaybePromise<LinkCreatedDriver | null>;
  /**
   * Current trusted program/configuration-domain summary for the exact scope (null when it cannot be
   * verified right now). Checked before sends and when reusing/refreshing cached drivers.
   */
  readFingerprint(scope: LinkScope): LinkMaybePromise<string | null>;
  /**
   * Optional cross-device bridge port. Without it, non-local devices never leave the
   * conservative UNSUPPORTED path (no local metadata, no local verification, no driver).
   */
  readonly remoteBridge?: AgentLinkRemoteBridgePort;
  /**
   * Optional conservative baseline evidence for apps without a verified service.
   * Used only for unverified (scope=null) catalog entries; never marks a tier available.
   */
  otherAppEvidence?(app: LinkApp): LinkOtherAppEvidence | null | undefined;
  /**
   * Optional re-validation of a cached local verification before it is displayed or used.
   * Return false (or throw) when the proof no longer matches the current trusted
   * configuration (e.g. a cancelled or replaced local connector). Non-local apps are
   * validated by their own bridge evidence and are not affected by this port.
   */
  isVerifiedStillValid?(scope: LinkScope, fingerprint: string): LinkMaybePromise<boolean>;
}

export interface LinkDeviceCatalogInput {
  deviceId: string;
  sessionUid?: string;
}
export interface LinkProbeInput {
  deviceId: string;
  app?: LinkApp;
  executable?: string;
  dataDir?: string;
  sessionUid?: string;
}
export interface LinkEntry extends LinkDiscovery {
  capabilities: LinkCapabilities;
  scope: LinkScope | null;
  recommended: LinkTier | null;
}
export interface LinkCatalogResponse {
  devices: LinkRuntimeDevice[];
  entries: LinkEntry[];
  directReady: boolean;
  commandReady: boolean;
}
export interface LinkBindingResponse {
  binding: LinkBinding | null;
}
export interface LinkTargetsInput {
  sessionUid: string;
  deviceId: string;
  app: LinkApp;
  query: string;
}
export interface LinkTargetsResponse {
  targets: LinkTarget[];
  complete: boolean;
}
export interface LinkBindRequest {
  sessionUid: string;
  expectedGeneration: number | null;
  deviceId: string;
  app: LinkApp;
  profileId: string;
  workspace: string;
  nativeId: string | null;
  title: string;
  tier: LinkTier;
  mode: LinkMode;
  model?: string;
  keepContext: boolean;
}
export interface LinkGenerationInput {
  sessionUid: string;
  expectedGeneration?: number | null;
}
export interface LinkObserveResponse {
  turns: LinkTurn[];
}
export interface LinkSendInput {
  sessionUid: string;
  generation: number;
  requestId: string;
  text: string;
  signal?: AbortSignal;
}
export type LinkSendMode = "direct" | "command";
export interface LinkSendBindingSummary {
  sessionUid: string;
  generation: number;
  mode: LinkMode;
}
/** Internal-only command send metadata carried on a non-enumerable symbol; never serialized. */
export interface AgentLinkCommandSendMeta {
  readonly callHash: string;
  readonly turnStartSeq: number;
  readonly userMessageSeq: number;
}
const COMMAND_SEND_META = Symbol.for("superfish.agentLink.commandSendMeta.v1");
const COMMAND_BINDING_META = Symbol.for("superfish.agentLink.commandBindingMeta.v1");
const DELIVERY_BINDING_META = Symbol.for("superfish.agentLink.deliveryBindingMeta.v1");

/** Internal-only direct-relay deliverability, separate from route classification. Never serialized. */
export interface AgentLinkDeliveryBindingMeta {
  readonly state: "ok" | "changed" | "unverified";
  readonly verify?: () => "ok" | "changed" | "unverified";
}

interface CommandGateStoreLike {
  commandGenerationLock?(sessionUid: string, generation: number): "none" | "uncertain" | "locked";
  lockCommandGeneration?(sessionUid: string, generation: number, now: string): void;
  claimCommandCall?(input: {
    sessionUid: string;
    callHash: string;
    turnStartSeq: number;
    userMessageSeq: number;
    now: string;
  }): "ok" | "turn_changed" | "unavailable";
  getRequest?(requestId: string): { readonly status?: unknown } | null;
}
/** Explicit synchronous-unavailable result: never confused with "no active binding". */
export interface LinkSendBindingUnavailable {
  readonly unavailable: true;
}
export type LinkSendBindingResolution = LinkSendBindingSummary | LinkSendBindingUnavailable | null;
export interface LinkForwardSummary {
  app: LinkApp;
  mode: LinkMode;
  generation: number;
  title: string;
  deviceId: string;
}

export interface AgentLinkRouteHandle {
  catalog(input: LinkDeviceCatalogInput): Promise<LinkCatalogResponse>;
  probe(input: LinkProbeInput): Promise<LinkCatalogResponse>;
  binding(input: { sessionUid: string }): Promise<LinkBindingResponse>;
  targets(input: LinkTargetsInput): Promise<LinkTargetsResponse>;
  bind(input: LinkBindRequest, attribution?: LinkRuntimeAttribution): Promise<LinkBindingResponse>;
  unbind(input: LinkGenerationInput): Promise<LinkBindingResponse>;
  clear(input: LinkGenerationInput): Promise<LinkBindingResponse>;
  observe(input: LinkGenerationInput): Promise<LinkObserveResponse>;
}

export interface AgentLinkRuntime {
  readonly handle: AgentLinkRouteHandle;
  /**
   * Host session id → sessionUid → active binding summary. Synchronous for relay/command
   * `resolve`: returns null only for confirmed no mapping/no route, and `{unavailable:true}`
   * for mapping/binding errors, malformed or empty-generation records, and unusable async results.
   */
  resolveSendBinding(hostSessionId: string): LinkSendBindingResolution;
  /**
   * Gated send for direct relay/command. Preconditions return a `rejected` LinkResult
   * (never throws); `sendTurn` exceptions return `uncertain` and are never retried.
   */
  sendForMode(mode: LinkSendMode, input: LinkSendInput): Promise<LinkResult>;
  /** Summary for selection forwarding; null when there is no external binding. */
  forwardSummary(sessionUid: string): Promise<LinkForwardSummary | null>;
  close(): Promise<void>;
  dispose(): Promise<void>;
  /** Register an assembly cleanup to run during close/dispose (LIFO). Returns unregister. */
  addCleanup(cleanup: LinkRuntimeCleanup): () => void;
  readonly closed: boolean;
}

/** Error carrying a stable machine code for route/relay mapping. */
export class AgentLinkRuntimeError extends Error {
  readonly code: string;
  readonly status?: string;
  constructor(code: string, message: string, options: { cause?: unknown; status?: string } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AgentLinkRuntimeError";
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

/**
 * Internal-only code emitted by trusted host factories after positively confirming a
 * cold-start Codex/ACP identity or configuration-domain mismatch against the expected
 * baseline. Never mapped to public shared/wire types or inferred from error message text.
 */
export const COLD_IDENTITY_MISMATCH_CODE = "AGENT_LINK_COLD_IDENTITY_MISMATCH";

/** Base marker: trusted cold mismatch signal; only sendForMode acts on it. */
class TrustedColdMismatchError extends AgentLinkRuntimeError {}

/** Host-confirmed factory mismatch; other callers keep the prior generic UNAVAILABLE. */
class ColdIdentityMismatchError extends TrustedColdMismatchError {
  constructor() {
    super("UNAVAILABLE", "驱动身份或配置域与绑定基线不符，已拒绝。");
    this.name = "ColdIdentityMismatchError";
  }
}

/**
 * Trusted factory returned a structurally valid same-scope driver with a non-empty
 * different digest. Send path isolates the request-owned generation; other callers keep
 * the established MISMATCH error contract and never quarantine on this path.
 */
class ColdIdentityDigestMismatchError extends TrustedColdMismatchError {
  constructor() {
    super("MISMATCH", "驱动的程序/配置域摘要与已核验基线不一致，已拒绝。");
    this.name = "ColdIdentityDigestMismatchError";
  }
}

function isTrustedColdIdentityMismatchSignal(error: unknown): boolean {
  return isRecord(error)
    && typeof error.code === "string"
    && normalizeServiceCode(error.code) === COLD_IDENTITY_MISMATCH_CODE;
}

/**
 * A trusted program/configuration-domain digest is a single printable-ASCII token with
 * at least one alphanumeric character. Validate the raw value only: never trim or
 * otherwise normalize a malformed value into trusted evidence.
 */
export function isTrustedLinkFingerprint(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 512
    && /^[\x21-\x7e]+$/.test(value)
    && /[A-Za-z0-9]/.test(value);
}

/* ----------------------------------------------------------------------------------------- */
/* Small pure helpers                                                                        */
/* ----------------------------------------------------------------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Synchronous readers cannot await an unexpected thenable result. Observe its rejection
 * in place (no wait/retry/reuse) and report it as unusable. Hostile thenables that throw
 * while their `then` is inspected are also treated as unusable and contained.
 */
function consumeUnusableThenable(value: unknown): boolean {
  let then: unknown;
  try {
    if ((typeof value !== "object" && typeof value !== "function") || value === null) return false;
    then = (value as { then?: unknown }).then;
  } catch {
    return true;
  }
  if (typeof then !== "function") return false;
  try {
    void Promise.resolve(value).catch(() => {});
  } catch {
    /* a hostile thenable that throws during adoption is already contained */
  }
  return true;
}

function readHiddenSymbolValue(value: unknown, symbol: symbol): unknown {
  if (value === null || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, symbol);
    if (!descriptor || descriptor.enumerable !== false) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function readCommandSendMeta(input: unknown): AgentLinkCommandSendMeta | null {
  const raw = readHiddenSymbolValue(input, COMMAND_SEND_META);
  if (!isRecord(raw)) return null;
  const callHash = raw.callHash;
  const turnStartSeq = raw.turnStartSeq;
  const userMessageSeq = raw.userMessageSeq;
  if (typeof callHash !== "string" || !/^[0-9a-f]{64}$/.test(callHash)) return null;
  if (typeof turnStartSeq !== "number" || !Number.isSafeInteger(turnStartSeq) || turnStartSeq < 0) return null;
  if (typeof userMessageSeq !== "number" || !Number.isSafeInteger(userMessageSeq) || userMessageSeq < 0) return null;
  return { callHash, turnStartSeq, userMessageSeq };
}

function isLinkApp(value: unknown): value is LinkApp {
  return typeof value === "string" && APP_SET.has(value);
}
function isLinkTier(value: unknown): value is LinkTier {
  return typeof value === "string" && TIER_SET.has(value);
}
function isLinkMode(value: unknown): value is LinkMode {
  return typeof value === "string" && MODE_SET.has(value);
}
function isSafeGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted === true;
}
function isDeviceOnlineState(value: unknown): value is LinkDeviceOnlineState {
  return value === "unverified" || value === "online" || value === "offline";
}

function requireInputObject(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AgentLinkRuntimeError("INVALID_INPUT", `${label}格式无效。`);
  return value;
}
function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AgentLinkRuntimeError("INVALID_INPUT", `${field} 必须是非空字符串。`);
  }
  return value;
}
function requireStringValue(value: unknown, field: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.length === 0)) {
    throw new AgentLinkRuntimeError("INVALID_INPUT", `${field} 必须是${allowEmpty ? "" : "非空"}字符串。`);
  }
  return value;
}
function parseOptionalGeneration(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return value;
  if (!isSafeGeneration(value)) {
    throw new AgentLinkRuntimeError("INVALID_INPUT", "expectedGeneration 必须是非负整数、null 或省略。");
  }
  return value;
}

function messageOf(error: unknown): string {
  let text: string;
  if (error instanceof Error) text = error.message;
  else if (typeof error === "string") text = error;
  else text = "";
  if (!text) return "操作失败。";
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

function normalizeServiceCode(code: string): string {
  return code.trim().toUpperCase();
}

function runtimeErrorFrom(error: unknown, fallbackCode: string): AgentLinkRuntimeError {
  if (error instanceof AgentLinkRuntimeError) return error;
  if (isRecord(error) && typeof error.code === "string" && error.code.trim().length > 0) {
    return new AgentLinkRuntimeError(normalizeServiceCode(error.code), messageOf(error), { cause: error });
  }
  return new AgentLinkRuntimeError(fallbackCode, messageOf(error), { cause: error });
}

function reasonOfFailure(error: unknown): string {
  if (isRecord(error) && typeof error.code === "string" && error.code.trim().length > 0) {
    return normalizeServiceCode(error.code);
  }
  if (error instanceof Error && error.message) {
    return error.message.length > 200 ? `${error.message.slice(0, 197)}...` : error.message;
  }
  return "send_failed";
}

function scopeKey(scope: LinkScope): string {
  return JSON.stringify([scope.deviceId, scope.app, scope.profileId, scope.workspace]);
}
function appDeviceKey(deviceId: string, app: LinkApp): string {
  return JSON.stringify([deviceId, app]);
}
function probeWorkspaceKey(deviceId: string, app: LinkApp, workspace: string | null): string {
  return JSON.stringify([deviceId, app, workspace]);
}

function sanitizeScope(raw: unknown): LinkScope | null {
  if (!isRecord(raw)) return null;
  if (!isLinkApp(raw.app)) return null;
  if (typeof raw.deviceId !== "string" || raw.deviceId.length === 0) return null;
  if (typeof raw.profileId !== "string" || raw.profileId.length === 0) return null;
  if (typeof raw.workspace !== "string") return null;
  return { app: raw.app, deviceId: raw.deviceId, profileId: raw.profileId, workspace: raw.workspace };
}
function projectScope(scope: LinkScope): LinkScope {
  return { app: scope.app, deviceId: scope.deviceId, profileId: scope.profileId, workspace: scope.workspace };
}
function scopeEquals(a: LinkScope | null | undefined, b: LinkScope | null | undefined): boolean {
  if (!a || !b) return false;
  return a.app === b.app && a.deviceId === b.deviceId && a.profileId === b.profileId && a.workspace === b.workspace;
}
function scopeOfBinding(binding: Pick<LinkBinding, "app" | "deviceId" | "profileId" | "workspace">): LinkScope {
  return { app: binding.app, deviceId: binding.deviceId, profileId: binding.profileId, workspace: binding.workspace };
}

function unknownCapabilities(): LinkCapabilities {
  return {
    tiers: { sidebar: "unknown", background: "unknown", task: "unknown", connector: "unknown" },
    create: false,
    resume: false,
    context: false,
    observe: false,
  };
}

/** Strict normalization: malformed capability objects are rejected, never upgraded. */
function normalizeCapabilities(raw: unknown): LinkCapabilities | null {
  if (!isRecord(raw)) return null;
  if (!isRecord(raw.tiers)) return null;
  const tiers = {} as Record<LinkTier, LinkEvidence>;
  for (const tier of LINK_TIERS) {
    const value = raw.tiers[tier];
    tiers[tier] = typeof value === "string" && EVIDENCE_SET.has(value) ? (value as LinkEvidence) : "unknown";
  }
  for (const key of ["create", "resume", "context", "observe"] as const) {
    if (typeof raw[key] !== "boolean") return null;
  }
  const result: LinkCapabilities = {
    tiers,
    create: raw.create as boolean,
    resume: raw.resume as boolean,
    context: raw.context as boolean,
    observe: raw.observe as boolean,
  };
  if (raw.models !== undefined) {
    if (!Array.isArray(raw.models) || !raw.models.every((entry) => typeof entry === "string")) return null;
    result.models = [...(raw.models as string[])];
  }
  return result;
}

function sanitizeDiscovery(raw: unknown): LinkDiscovery | null {
  if (!isRecord(raw) || !isLinkApp(raw.app)) return null;
  const out: LinkDiscovery = {
    app: raw.app,
    installed: typeof raw.installed === "boolean" ? raw.installed : null,
    executable: typeof raw.executable === "string" && raw.executable.length > 0 ? raw.executable : null,
    dataDir: typeof raw.dataDir === "string" && raw.dataDir.length > 0 ? raw.dataDir : null,
    detail:
      typeof raw.detail === "string" && raw.detail.trim().length > 0
        ? raw.detail
        : "尚未获取到该应用的详细信息。",
  };
  if (typeof raw.version === "string" && raw.version.length > 0) out.version = raw.version;
  if (typeof raw.indexPath === "string" && raw.indexPath.length > 0) out.indexPath = raw.indexPath;
  if (typeof raw.databasePath === "string" && raw.databasePath.length > 0) out.databasePath = raw.databasePath;
  return out;
}

function defaultDiscovery(app: LinkApp, deviceId: string): LinkDiscovery {
  if (deviceId !== "local") {
    return { app, installed: null, executable: null, dataDir: null, detail: REMOTE_DRIVER_MISSING_DETAIL };
  }
  return { app, installed: null, executable: null, dataDir: null, detail: "尚未获取到该应用的发现信息。" };
}

/** Internal binding view: shared LinkBinding fields + core's createUnknown delivery blocker. */
interface RuntimeBinding extends LinkBinding {
  createUnknown: boolean;
}

function sanitizeBinding(raw: unknown): RuntimeBinding | null {
  if (raw === null) return null;
  if (!isRecord(raw)) throw new AgentLinkRuntimeError("UNKNOWN", "绑定数据格式无效。");
  const scope = sanitizeScope(raw);
  if (!scope) throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少有效的应用范围。");
  if (typeof raw.sessionUid !== "string" || raw.sessionUid.length === 0) {
    throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少会话标识。");
  }
  if (!isSafeGeneration(raw.generation)) throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少有效代次。");
  if (typeof raw.title !== "string") throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少标题。");
  if (!(raw.nativeId === null || (typeof raw.nativeId === "string" && raw.nativeId.length > 0))) {
    throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少有效目标标识。");
  }
  if (!isLinkTier(raw.tier)) throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少有效档位。");
  if (!isLinkMode(raw.mode)) throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少有效模式。");
  if (typeof raw.keepContext !== "boolean") throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少上下文保留标记。");
  if (typeof raw.status !== "string" || raw.status.length === 0) {
    throw new AgentLinkRuntimeError("UNKNOWN", "绑定记录缺少状态。");
  }
  const binding: RuntimeBinding = {
    app: scope.app,
    deviceId: scope.deviceId,
    profileId: scope.profileId,
    workspace: scope.workspace,
    sessionUid: raw.sessionUid,
    generation: raw.generation,
    title: raw.title,
    nativeId: raw.nativeId,
    tier: raw.tier,
    mode: raw.mode,
    keepContext: raw.keepContext,
    status: raw.status,
    // Core sets createUnknown when a previous target creation may have happened but its
    // outcome is unknown. Such a binding must not be sent to until reconciled.
    createUnknown: raw.createUnknown === true,
  };
  if (typeof raw.model === "string" && raw.model.length > 0) binding.model = raw.model;
  return binding;
}

/** Exposes only the shared LinkBinding fields; internal core flags never leak to callers. */
function publicBinding(binding: RuntimeBinding): LinkBinding {
  const out: LinkBinding = {
    app: binding.app,
    deviceId: binding.deviceId,
    profileId: binding.profileId,
    workspace: binding.workspace,
    sessionUid: binding.sessionUid,
    generation: binding.generation,
    title: binding.title,
    nativeId: binding.nativeId,
    tier: binding.tier,
    mode: binding.mode,
    keepContext: binding.keepContext,
    status: binding.status,
  };
  if (binding.model !== undefined) out.model = binding.model;
  return out;
}
function isInactiveBinding(binding: LinkBinding): boolean {
  return INACTIVE_BINDING_STATUSES.has(binding.status);
}
function isActiveBinding(binding: LinkBinding): boolean {
  return (
    binding.generation >= 1 &&
    (binding.mode === "direct" || binding.mode === "command") &&
    !isInactiveBinding(binding)
  );
}

function sanitizeTurn(raw: unknown): LinkTurn | null {
  if (!isRecord(raw)) return null;
  if (raw.role !== "user" && raw.role !== "assistant") return null;
  if (typeof raw.text !== "string" || typeof raw.eventId !== "string" || raw.eventId.length === 0) return null;
  return { role: raw.role, text: raw.text, eventId: raw.eventId };
}

function sanitizeTarget(raw: unknown): LinkTarget | null {
  const scope = sanitizeScope(raw);
  if (!scope) return null;
  if (!isRecord(raw)) return null;
  if (typeof raw.nativeId !== "string" || raw.nativeId.length === 0) return null;
  if (typeof raw.title !== "string") return null;
  return { ...scope, nativeId: raw.nativeId, title: raw.title };
}

function sanitizeLinkResult(raw: unknown): LinkResult {
  if (!isRecord(raw)) return { status: "uncertain", reason: "send_result_unrecognized" };
  const status = raw.status;
  if (status !== "completed" && status !== "accepted" && status !== "uncertain" && status !== "rejected") {
    return { status: "uncertain", reason: "send_result_unrecognized" };
  }
  const out: LinkResult = { status };
  if (typeof raw.reply === "string") out.reply = raw.reply;
  if (typeof raw.eventId === "string") out.eventId = raw.eventId;
  if (typeof raw.reason === "string") out.reason = raw.reason;
  return out;
}

function sanitizeSelection(raw: unknown): LinkAppSelection | null {
  if (!isRecord(raw)) return null;
  const out: LinkAppSelection = {};
  if (raw.installDir !== undefined) {
    if (typeof raw.installDir !== "string" || raw.installDir.length === 0 || !isAbsolute(raw.installDir)) return null;
    out.installDir = raw.installDir;
  }
  if (raw.dataDir !== undefined) {
    if (typeof raw.dataDir !== "string" || raw.dataDir.length === 0 || !isAbsolute(raw.dataDir)) return null;
    out.dataDir = raw.dataDir;
  }
  if (out.installDir === undefined && out.dataDir === undefined) return null;
  return out;
}

function codeForObserveStatus(status: string | undefined): string {
  const value = (status ?? "").trim().toLowerCase();
  switch (value) {
    case "unsupported":
      return "UNSUPPORTED";
    case "unauthorized":
    case "auth":
    case "auth_required":
    case "forbidden":
      return "UNAUTHORIZED";
    case "unavailable":
    case "offline":
    case "not_ready":
      return "UNAVAILABLE";
    default:
      return "UNKNOWN";
  }
}

type ParsedObserve = { ok: true; turns: LinkTurn[] } | { ok: false; code: string; message: string };

function parseTurns(raw: readonly unknown[]): ParsedObserve {
  const turns: LinkTurn[] = [];
  for (const item of raw) {
    const turn = sanitizeTurn(item);
    if (!turn) return { ok: false, code: "UNKNOWN", message: "观察回流记录格式无效。" };
    turns.push(turn);
  }
  return { ok: true, turns };
}

function parseObserveResult(raw: AgentLinkObserveResult): ParsedObserve {
  if (Array.isArray(raw)) return parseTurns(raw);
  if (!isRecord(raw)) return { ok: false, code: "UNKNOWN", message: "观察回流未返回可用结果。" };
  const status = typeof raw.status === "string" ? raw.status.trim().toLowerCase() : undefined;
  const rawReason = typeof raw.reason === "string" && raw.reason.length > 0 ? raw.reason : undefined;
  const rawMessage = typeof raw.message === "string" && raw.message.length > 0 ? raw.message : undefined;
  const rawCode = typeof raw.code === "string" && raw.code.trim().length > 0 ? normalizeServiceCode(raw.code) : undefined;
  const fail = (code: string): ParsedObserve => ({
    ok: false,
    code,
    message: rawMessage ?? rawReason ?? `观察回流未通过（${status ?? code}）。`,
  });

  // Core statuses: ok|unsupported|rejected|unauthorized|unknown. A raw LinkTurn[] (or an
  // object with turns and no status) is tolerated for lightweight adapters/tests.
  if (status !== undefined) {
    if (OK_OBSERVE_STATUSES.has(status)) {
      if (raw.turns === undefined) return { ok: true, turns: [] };
      if (!Array.isArray(raw.turns)) return { ok: false, code: "UNKNOWN", message: "观察回流记录格式无效。" };
      return parseTurns(raw.turns);
    }
    if (status === "unsupported") return fail("UNSUPPORTED");
    if (status === "unauthorized") return fail("UNAUTHORIZED");
    if (status === "rejected" || status === "unknown") {
      return fail(rawCode === "UNSUPPORTED" || rawCode === "UNAUTHORIZED" || rawCode === "UNAVAILABLE" ? rawCode : "UNKNOWN");
    }
    return fail(codeForObserveStatus(status));
  }
  if (raw.ok === true) {
    if (raw.turns === undefined) return { ok: true, turns: [] };
    if (!Array.isArray(raw.turns)) return { ok: false, code: "UNKNOWN", message: "观察回流记录格式无效。" };
    return parseTurns(raw.turns);
  }
  if (raw.ok === false || rawCode !== undefined) return fail(rawCode ?? "UNKNOWN");
  if (Array.isArray(raw.turns)) return parseTurns(raw.turns);
  return { ok: false, code: "UNKNOWN", message: "观察回流未返回可用记录。" };
}

interface VerifiedScopeState {
  scope: LinkScope;
  capabilities: LinkCapabilities;
  fingerprint: string;
  verifiedAt: number;
}

interface DriverEntry {
  scope: LinkScope;
  driver: LinkDriver;
  capabilities: LinkCapabilities;
  fingerprint: string | null;
  registered: boolean;
  /** Number of in-flight operations using this exact driver instance. */
  activeLeases: number;
  /** Retired drivers are unregistered and removed from the cache; close waits for leases. */
  retired: boolean;
  /** Ensures a driver instance is closed at most once, sharing the result with every waiter. */
  closeStarted: boolean;
  closePromise: Promise<void> | null;
  /** Resolvers woken when activeLeases reaches zero while a close/retire is waiting. */
  drainWaiters: Array<() => void>;
}

interface DriverLease {
  entry: DriverEntry;
  release: () => Promise<void>;
}

/* ----------------------------------------------------------------------------------------- */
/* Runtime factory                                                                           */
/* ----------------------------------------------------------------------------------------- */

export function createAgentLinkRuntime(ports: AgentLinkRuntimePorts): AgentLinkRuntime {
  if (!isRecord(ports) || !isRecord(ports.service)) {
    throw new TypeError("createAgentLinkRuntime 需要包含 service 的 ports。");
  }
  const service = ports.service;
  const runtimePorts = ports;
  const setIdentityReader = (service as Partial<AgentLinkServiceLike>).setIdentityReader;
  if (typeof setIdentityReader === "function") {
    setIdentityReader.call(service, (scope) => runtimePorts.readFingerprint(scope));
  }

  type PinRead = { ok: true; pin: LinkBindingIdentitySnapshot | null } | { ok: false };
  type PinState = "ok" | "missing" | "broken";

  function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (typeof value === "object" || typeof value === "function")
      && value !== null && typeof (value as PromiseLike<unknown>).then === "function";
  }

  function normalizePin(raw: unknown): LinkBindingIdentitySnapshot | null {
    if (raw === null) return null;
    if (!isRecord(raw)) throw new TypeError("invalid configuration-domain pin");
    if (!isTrustedLinkFingerprint(raw.fingerprint)) throw new TypeError("invalid configuration-domain pin");
    if (!isSafeGeneration(raw.generation) || raw.generation < 1) throw new TypeError("invalid configuration-domain pin");
    return { fingerprint: raw.fingerprint, generation: raw.generation, broken: raw.broken === true };
  }

  async function readBindingPin(sessionUid: string): Promise<PinRead> {
    const getter = (service as Partial<AgentLinkServiceLike>).getBindingIdentity;
    if (typeof getter !== "function") return { ok: false };
    try {
      const raw = await getter.call(service, sessionUid);
      return { ok: true, pin: normalizePin(raw) };
    } catch {
      return { ok: false };
    }
  }

  function readBindingPinSync(sessionUid: string): PinRead | undefined {
    const getter = (service as Partial<AgentLinkServiceLike>).getBindingIdentity;
    if (typeof getter !== "function") return undefined;
    try {
      const raw = getter.call(service, sessionUid);
      if (consumeUnusableThenable(raw)) return undefined;
      return { ok: true, pin: normalizePin(raw) };
    } catch {
      return { ok: false };
    }
  }

  function pinState(pin: LinkBindingIdentitySnapshot | null): PinState {
    if (pin === null) return "missing";
    if (pin.broken) return "broken";
    return "ok";
  }

  type DeliveryEligibility = "ok" | "changed" | "unverified";

  /**
   * Re-check whether the direct relay may still deliver output for this exact lifecycle.
   * This is deliberately separate from `resolveSendBinding`: the persisted direct binding
   * remains a direct route even when its identity pin is broken/missing, so the relay must
   * fail closed and never fall back to native inference. Only an explicitly confirmed healthy
   * pin for the same direct generation is deliverable; an unreadable pin fails closed.
   */
  function directDeliveryEligibility(
    sessionUid: string,
    expectedGeneration: number,
    baselineFingerprint: string | null,
  ): DeliveryEligibility {
    let rawBinding: unknown;
    try {
      rawBinding = service.getBinding(sessionUid);
    } catch {
      return "unverified";
    }
    if (consumeUnusableThenable(rawBinding)) return "unverified";
    let binding: RuntimeBinding | null;
    try {
      binding = sanitizeBinding(rawBinding);
    } catch {
      return "unverified";
    }
    if (binding === null) return "changed";
    if (
      binding.sessionUid !== sessionUid
      || binding.generation !== expectedGeneration
      || binding.mode !== "direct"
    ) return "changed";
    if (isInactiveBinding(binding)) return "changed";
    if (binding.status === "mismatch" || binding.createUnknown) return "changed";
    const pinLookup = readBindingPinSync(sessionUid);
    if (pinLookup === undefined || !pinLookup.ok) return "unverified";
    if (pinLookup.pin === null) return "unverified";
    if (pinLookup.pin.broken) return "changed";
    if (baselineFingerprint !== null && pinLookup.pin.fingerprint !== baselineFingerprint) return "changed";
    return "ok";
  }

  /* --------------------------------- durable command gate ------------------------------ */

  const commandHardLocks = new Set<string>();
  const commandSoftLocks = new Set<string>();
  const commandLockKey = (sessionUid: string, generation: number): string =>
    `${sessionUid}\u0000${String(generation)}`;

  function commandGateStore(): CommandGateStoreLike | null {
    try {
      const candidate = (service as unknown as { store?: unknown }).store;
      if (candidate === null || typeof candidate !== "object") return null;
      return candidate as CommandGateStoreLike;
    } catch {
      return null;
    }
  }

  function commandGenerationLockedState(sessionUid: string, generation: number): "none" | "uncertain" | "locked" {
    const key = commandLockKey(sessionUid, generation);
    if (commandHardLocks.has(key)) return "locked";
    const store = commandGateStore();
    let stored: "none" | "uncertain" | "locked" = "none";
    if (store && typeof store.commandGenerationLock === "function") {
      try {
        const value = store.commandGenerationLock.call(store, sessionUid, generation);
        stored = value === "locked" || value === "uncertain" ? value : "none";
      } catch {
        stored = "locked";
      }
    }
    if (stored === "locked") return "locked";
    if (stored === "uncertain" || commandSoftLocks.has(key)) return "uncertain";
    return "none";
  }

  function noteCommandSoftLock(sessionUid: string, generation: number): void {
    commandSoftLocks.add(commandLockKey(sessionUid, generation));
  }

  function hardLockCommandGeneration(sessionUid: string, generation: number): void {
    commandHardLocks.add(commandLockKey(sessionUid, generation));
    const store = commandGateStore();
    if (store && typeof store.lockCommandGeneration === "function") {
      try {
        store.lockCommandGeneration.call(store, sessionUid, generation, new Date().toISOString());
      } catch {
        /* in-process hard lock still applies */
      }
    }
  }

  function claimCommandCall(
    sessionUid: string,
    meta: AgentLinkCommandSendMeta,
  ): "ok" | "turn_changed" | "unavailable" | "unchecked" {
    const store = commandGateStore();
    if (!store || typeof store.claimCommandCall !== "function") return "unchecked";
    try {
      return store.claimCommandCall.call(store, {
        sessionUid,
        callHash: meta.callHash,
        turnStartSeq: meta.turnStartSeq,
        userMessageSeq: meta.userMessageSeq,
        now: new Date().toISOString(),
      });
    } catch {
      return "unavailable";
    }
  }

  function commandStoreRequestStatus(requestId: string): string | null | undefined {
    const store = commandGateStore();
    if (!store || typeof store.getRequest !== "function") return undefined;
    try {
      const request = store.getRequest.call(store, requestId);
      if (request === null) return null;
      if (isRecord(request) && typeof request.status === "string") return request.status;
      return undefined;
    } catch {
      return undefined;
    }
  }

  function commandBindingIdentityState(
    sessionUid: string,
    binding: RuntimeBinding,
  ): "ok" | "changed" | "unverified" {
    if (binding.status === "mismatch") return "changed";
    const pinLookup = readBindingPinSync(sessionUid);
    if (pinLookup === undefined || !pinLookup.ok) return "unverified";
    if (pinLookup.pin === null) return "unverified";
    if (pinLookup.pin.broken) return "changed";
    return "ok";
  }

  async function verifyCommandBindingIdentity(
    sessionUid: string,
    expected: RuntimeBinding,
  ): Promise<"ok" | "changed" | "unverified"> {
    const lookup = await tryGetBinding(sessionUid);
    if (!lookup.ok) return "unverified";
    const current = lookup.binding;
    if (current === null || isInactiveBinding(current) || current.mode !== "command") return "changed";
    if (current.sessionUid !== expected.sessionUid || current.generation !== expected.generation) return "changed";
    if (current.status === "mismatch") return "changed";
    if (scopeKey(scopeOfBinding(current)) !== scopeKey(scopeOfBinding(expected))) return "changed";
    const pinLookup = await readBindingPin(sessionUid);
    if (!pinLookup.ok || pinLookup.pin === null) return "unverified";
    if (pinLookup.pin.broken) return "changed";
    const live = await readCurrentFingerprint(scopeOfBinding(expected));
    if (live === null) return "unverified";
    if (live !== pinLookup.pin.fingerprint) return "changed";
    return "ok";
  }

  async function quarantineBinding(
    sessionUid: string,
    expectedGeneration: number,
    reason: string,
    createUnknown = false,
  ): Promise<void> {
    const quarantine = (service as Partial<AgentLinkServiceLike>).quarantineIdentity;
    if (typeof quarantine !== "function") return;
    try {
      await quarantine.call(service, sessionUid, expectedGeneration, reason, createUnknown);
    } catch {
      /* detection still refuses the operation; persistence is best effort on a damaged store */
    }
  }

  /**
   * Cold-start trusted mismatch: retire only the binding lifecycle this exact send request
   * owns. A late factory mismatch must never quarantine a newer generation or rewrite a
   * newer pin; absent that ownership evidence the request is rejected as changed instead.
   */
  async function quarantineOwnedColdMismatch(
    sessionUid: string,
    ownedGeneration: number,
    mode: LinkSendMode,
    key: string,
    pinnedFingerprint: string,
  ): Promise<LinkResult> {
    const rejected = (reason: string): LinkResult => ({ status: "rejected", reason });
    // 1. Re-read after the awaited factory failure; the first lookup may be stale.
    const looked = await tryGetBinding(sessionUid);
    if (!looked.ok) return rejected("binding_lookup_failed");
    const loss = checkBindingForSend(looked.binding, mode, ownedGeneration);
    if (loss !== null) return rejected(loss);
    const current = looked.binding as RuntimeBinding;
    if (scopeKey(scopeOfBinding(current)) !== key) return rejected("generation_mismatch");
    const pinLookup = await readBindingPin(sessionUid);
    if (!pinLookup.ok) return rejected("identity_unverified");
    const pin = pinLookup.pin;
    if (pin === null) return rejected("identity_unverified");
    if (pin.broken) return rejected("identity_changed");
    if (pin.fingerprint !== pinnedFingerprint) return { status: "uncertain", reason: "binding_changed" };

    // 2. Synchronous final ownership + pin check immediately before the CAS where the core
    // service is synchronous, so no microtask can rebind between the check and the write.
    const syncLooked = readBindingSync(sessionUid);
    const syncPinLookup = readBindingPinSync(sessionUid);
    if (syncLooked !== undefined && syncPinLookup !== undefined) {
      if (!syncLooked.ok) return rejected("binding_lookup_failed");
      const syncLoss = checkBindingForSend(syncLooked.binding, mode, ownedGeneration);
      if (syncLoss !== null) return rejected(syncLoss);
      const syncBinding = syncLooked.binding as RuntimeBinding;
      if (scopeKey(scopeOfBinding(syncBinding)) !== key) return rejected("generation_mismatch");
      if (!syncPinLookup.ok) return rejected("identity_unverified");
      const syncPin = syncPinLookup.pin;
      if (syncPin === null) return rejected("identity_unverified");
      if (syncPin.broken) return rejected("identity_changed");
      if (syncPin.fingerprint !== pinnedFingerprint) return { status: "uncertain", reason: "binding_changed" };
    }

    // 3. Store CAS is keyed by the generation this request owns, never by a freshly read one.
    const quarantine = (service as Partial<AgentLinkServiceLike>).quarantineIdentity;
    if (typeof quarantine !== "function") return rejected("identity_changed");
    let applied: unknown;
    try {
      applied = quarantine.call(service, sessionUid, ownedGeneration, "IDENTITY_CHANGED", false);
      if (isThenable(applied)) applied = await applied;
    } catch {
      // Detection is still authoritative: refuse without sending or touching another lifecycle.
      return rejected("identity_changed");
    }
    if (applied === null) {
      // CAS lost because the lifecycle moved before the write. Report the changed state and
      // never rewrite the newer generation or pin.
      const after = await tryGetBinding(sessionUid);
      if (!after.ok) return rejected("binding_lookup_failed");
      const afterLoss = checkBindingForSend(after.binding, mode, ownedGeneration);
      if (afterLoss !== null) return rejected(afterLoss);
      const afterBinding = after.binding as RuntimeBinding;
      if (scopeKey(scopeOfBinding(afterBinding)) !== key) return rejected("generation_mismatch");
      const afterPin = await readBindingPin(sessionUid);
      if (afterPin.ok && afterPin.pin?.broken === true) return rejected("identity_changed");
      return { status: "uncertain", reason: "binding_changed" };
    }
    return rejected("identity_changed");
  }

  async function evictIfOwned(key: string, entry: DriverEntry): Promise<void> {
    if (drivers.get(key) !== entry) return;
    try {
      await evictDriverLocked(key);
    } catch {
      // The operation is already refused; a later ensure retries the eviction.
    }
  }

  /** Bridge port that positively declares support for this device; null otherwise. */
  function remoteBridgeFor(deviceId: string): AgentLinkRemoteBridgePort | null {
    if (deviceId === "local") return null;
    const bridge = runtimePorts.remoteBridge;
    if (!bridge || typeof bridge.supportsDevice !== "function") return null;
    try {
      return bridge.supportsDevice(deviceId) === true ? bridge : null;
    } catch {
      return null;
    }
  }

  function notifyBridgeInvalidation(deviceId: string, app?: LinkApp, scope?: LinkScope): void {
    const bridge = remoteBridgeFor(deviceId);
    if (!bridge || typeof bridge.invalidateVerification !== "function") return;
    try {
      bridge.invalidateVerification(deviceId, app, scope);
    } catch {
      /* cache invalidation is best-effort; local runtime state is still dropped */
    }
  }

  const verifiedScopes = new Map<string, VerifiedScopeState>();
  const latestVerified = new Map<string, string>();
  const probeFailures = new Map<string, string>();
  /** Probe failure reasons scoped to one local workspace (never shared across projects). */
  const workspaceProbeFailures = new Map<string, string>();
  const drivers = new Map<string, DriverEntry>();
  /** Every entry that owns a driver instance (registered or retired-pending-close). */
  const liveEntries = new Set<DriverEntry>();
  /**
    * Last trusted program/configuration-domain summary observed for a scope in this process. Used only as a
   * `createDriver` hint (never as proof) so a lazy (re)mount after restart or eviction can be
   * verified again by the trusted factory. A changed fingerprint is never silently accepted:
   * the factory receives the previous baseline and must refuse the mismatch.
   */
  const knownFingerprints = new Map<string, string>();
  const cleanups: LinkRuntimeCleanup[] = [];
  const lockTails = new Map<string, Promise<void>>();
  let closed = false;
  let closing: Promise<void> | null = null;

  function ensureOpen(): void {
    if (closed) throw new AgentLinkRuntimeError("UNAVAILABLE", RUNTIME_CLOSED_MESSAGE);
  }

  /** Serialize operations sharing a key (driver lifecycle, per-session sends). */
  function serialize<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = lockTails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    lockTails.set(key, tail);
    return result.finally(() => {
      if (lockTails.get(key) === tail) lockTails.delete(key);
    });
  }

  async function readCurrentFingerprint(scope: LinkScope): Promise<string | null> {
    try {
      const value = await runtimePorts.readFingerprint(scope);
      return isTrustedLinkFingerprint(value) ? value : null;
    } catch {
      return null;
    }
  }

  async function closeDriverQuietly(driver: LinkDriver): Promise<void> {
    try {
      if (typeof driver.close === "function") await driver.close();
    } catch {
      // Failure cleanup after a rejected creation; the original error is what callers need.
    }
  }

  /* --------------------------------- searches & cache --------------------------------- */

  async function tryGetBinding(sessionUid: string): Promise<{ ok: true; binding: RuntimeBinding | null } | { ok: false }> {
    try {
      return { ok: true, binding: sanitizeBinding(await service.getBinding(sessionUid)) };
    } catch {
      return { ok: false };
    }
  }

  /** Synchronous snapshot for the final pre-dispatch fence; undefined when the adapter is async. */
  function readBindingSync(
    sessionUid: string,
  ): { ok: true; binding: RuntimeBinding | null } | { ok: false } | undefined {
    try {
      const raw = service.getBinding(sessionUid);
      if (consumeUnusableThenable(raw)) return undefined;
      return { ok: true, binding: sanitizeBinding(raw) };
    } catch {
      return { ok: false };
    }
  }

  async function getBindingStrict(sessionUid: string): Promise<RuntimeBinding | null> {
    try {
      return sanitizeBinding(await service.getBinding(sessionUid));
    } catch (error) {
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
  }

  async function getHostSessionStrict(sessionUid: string): Promise<LinkHostSession | null> {
    let raw: unknown;
    try {
      raw = await runtimePorts.getHostSession(sessionUid);
    } catch (error) {
      throw runtimeErrorFrom(error, "UNAVAILABLE");
    }
    if (raw == null) return null;
    if (!isRecord(raw)) throw new AgentLinkRuntimeError("UNKNOWN", "宿主会话信息格式无效。");
    const host: LinkHostSession = { cwd: typeof raw.cwd === "string" ? raw.cwd : "" };
    if (typeof raw.sessionUid === "string") host.sessionUid = raw.sessionUid;
    if (typeof raw.ownerId === "string") host.ownerId = raw.ownerId;
    return host;
  }

  async function loadSelectionsSafe(): Promise<AgentLinkSelections> {
    let raw: unknown;
    try {
      raw = await runtimePorts.loadSelections();
    } catch (error) {
      throw runtimeErrorFrom(error, "UNAVAILABLE");
    }
    if (raw == null) return {};
    if (!isRecord(raw)) throw new AgentLinkRuntimeError("UNKNOWN", "已保存的应用位置配置格式无效。");
    const out: AgentLinkSelections = {};
    for (const app of LINK_APPS) {
      const entry = raw[app];
      if (!isRecord(entry)) continue;
      const selection: LinkAppSelection = {};
      if (typeof entry.installDir === "string" && entry.installDir.length > 0) selection.installDir = entry.installDir;
      if (typeof entry.dataDir === "string" && entry.dataDir.length > 0) selection.dataDir = entry.dataDir;
      if (selection.installDir !== undefined || selection.dataDir !== undefined) out[app] = selection;
    }
    return out;
  }

  async function loadDevices(): Promise<LinkRuntimeDevice[]> {
    let raw: unknown;
    try {
      raw = await runtimePorts.listRemoteDevices();
    } catch (error) {
      throw runtimeErrorFrom(error, "UNAVAILABLE");
    }
    if (!Array.isArray(raw)) throw new AgentLinkRuntimeError("UNKNOWN", "远端设备列表格式无效。");
    const devices: LinkRuntimeDevice[] = [{ deviceId: "local", label: "本机", online: true }];
    const seen = new Set<string>(["local"]);
    const remoteDevices: LinkRuntimeDevice[] = [];
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (typeof item.deviceId !== "string" || item.deviceId.length === 0 || seen.has(item.deviceId)) continue;
      seen.add(item.deviceId);
      const declaredState = isDeviceOnlineState(item.onlineState) ? item.onlineState : undefined;
      const evidencedState = declaredState ?? (item.online === true ? "online" : "offline");
      const device: LinkRuntimeDevice = {
        deviceId: item.deviceId,
        label: typeof item.label === "string" && item.label.length > 0 ? item.label : item.deviceId,
        online: evidencedState === "online",
        ...(declaredState !== undefined ? { onlineState: declaredState } : {}),
      };
      if (evidencedState === "offline") {
        // A known disabled/lost device can never inherit verified capability from config.
        invalidateDeviceVerified(device.deviceId);
        device.online = false;
      }
      remoteDevices.push(device);
    }
    pruneExpiredVerified();
    for (const device of remoteDevices) {
      if (device.onlineState === "unverified") {
        if (hasVerifiedForDevice(device.deviceId)) {
          // Explicit successful verification is its own evidence for a configured-only device.
          device.online = true;
          device.onlineState = "online";
        } else {
          device.online = false;
          invalidateDeviceVerified(device.deviceId);
        }
      }
      devices.push(device);
    }
    return devices;
  }

  function deleteVerifiedState(key: string, notify: boolean): void {
    const state = verifiedScopes.get(key);
    if (!state) return;
    verifiedScopes.delete(key);
    const appKey = appDeviceKey(state.scope.deviceId, state.scope.app);
    if (latestVerified.get(appKey) === key) latestVerified.delete(appKey);
    if (notify) notifyBridgeInvalidation(state.scope.deviceId, state.scope.app, state.scope);
  }

  function pruneExpiredVerified(now = Date.now()): void {
    for (const [key, state] of Array.from(verifiedScopes.entries())) {
      if (now - state.verifiedAt > VERIFICATION_TTL_MS) deleteVerifiedState(key, true);
    }
  }

  function hasVerifiedForDevice(deviceId: string): boolean {
    for (const state of verifiedScopes.values()) {
      if (state.scope.deviceId === deviceId) return true;
    }
    return false;
  }

  function invalidateDeviceVerified(deviceId: string): void {
    let changed = false;
    for (const key of Array.from(verifiedScopes.keys())) {
      const state = verifiedScopes.get(key);
      if (state?.scope.deviceId === deviceId) {
        deleteVerifiedState(key, false);
        changed = true;
      }
    }
    if (changed) notifyBridgeInvalidation(deviceId);
  }

  function recordVerified(state: VerifiedScopeState): void {
    state.verifiedAt = Date.now();
    const key = scopeKey(state.scope);
    verifiedScopes.set(key, state);
    knownFingerprints.set(key, state.fingerprint);
    latestVerified.set(appDeviceKey(state.scope.deviceId, state.scope.app), key);
    probeFailures.delete(appDeviceKey(state.scope.deviceId, state.scope.app));
    workspaceProbeFailures.delete(
      probeWorkspaceKey(state.scope.deviceId, state.scope.app, state.scope.workspace),
    );
  }

  /**
   * Drop the verification evidence a probe attempt invalidated.
   * - Settings-page / remote probes (no scoped options) keep the historical app-level invalidation.
   * - Local probes bound to a source session are workspace-scoped: a failure in one workspace
   *   must never wipe another workspace's still-valid evidence or leak its reason there.
   */
  function recordProbeFailure(
    deviceId: string,
    app: LinkApp,
    reason: string,
    scoped?: { workspace: string | null },
  ): void {
    if (scoped !== undefined) {
      if (scoped.workspace !== null) {
        for (const [key, state] of Array.from(verifiedScopes.entries())) {
          if (
            state.scope.deviceId === deviceId
            && state.scope.app === app
            && state.scope.workspace === scoped.workspace
          ) {
            deleteVerifiedState(key, false);
          }
        }
      }
      workspaceProbeFailures.set(probeWorkspaceKey(deviceId, app, scoped.workspace), reason);
      return;
    }
    for (const [key, state] of Array.from(verifiedScopes.entries())) {
      if (state.scope.deviceId === deviceId && state.scope.app === app) deleteVerifiedState(key, false);
    }
    latestVerified.delete(appDeviceKey(deviceId, app));
    probeFailures.set(appDeviceKey(deviceId, app), reason);
    if (deviceId !== "local") notifyBridgeInvalidation(deviceId, app);
  }

  function verifiedFor(deviceId: string, app: LinkApp): VerifiedScopeState | null {
    const latestKey = latestVerified.get(appDeviceKey(deviceId, app));
    if (!latestKey) return null;
    const state = verifiedScopes.get(latestKey);
    if (!state) return null;
    if (Date.now() - state.verifiedAt > VERIFICATION_TTL_MS) {
      deleteVerifiedState(latestKey, true);
      return null;
    }
    return state;
  }

  /** Fresh verified evidence for one exact local workspace (never another project's latest evidence). */
  function verifiedForWorkspace(deviceId: string, app: LinkApp, workspace: string): VerifiedScopeState | null {
    let hit: VerifiedScopeState | null = null;
    for (const state of verifiedScopes.values()) {
      if (state.scope.deviceId !== deviceId || state.scope.app !== app || state.scope.workspace !== workspace) {
        continue;
      }
      if (hit === null || state.verifiedAt > hit.verifiedAt) hit = state;
    }
    if (hit === null) return null;
    if (Date.now() - hit.verifiedAt > VERIFICATION_TTL_MS) {
      deleteVerifiedState(scopeKey(hit.scope), true);
      return null;
    }
    return hit;
  }

  /**
   * Canonical workspace of the actual source host session. Unknown/unavailable/malformed cwd
   * fails closed as null so no verified evidence is matched by guesswork.
   */
  async function canonicalSessionWorkspace(sessionUid: string): Promise<string | null> {
    let host: LinkHostSession | null;
    try {
      host = await getHostSessionStrict(sessionUid);
    } catch {
      return null;
    }
    if (!host || typeof host.cwd !== "string" || host.cwd.trim().length === 0) return null;
    try {
      const raw: unknown = await runtimePorts.canonicalWorkspace(host.cwd);
      if (typeof raw !== "string" || raw.length === 0 || !isAbsolute(raw)) return null;
      return raw;
    } catch {
      return null;
    }
  }

  async function findVerifiedFor(deviceId: string, app: LinkApp, sessionUid?: string): Promise<VerifiedScopeState | null> {
    pruneExpiredVerified();
    let hit: VerifiedScopeState | null = null;
    if (sessionUid) {
      const looked = await tryGetBinding(sessionUid);
      if (!looked.ok) {
        // A failed binding read cannot prove the session is unbound; for local catalogs fail closed
        // instead of falling back to some other workspace's evidence.
        if (deviceId === "local") return null;
      } else if (looked.binding && !isInactiveBinding(looked.binding)) {
        const binding = looked.binding;
        if (binding.deviceId === deviceId && binding.app === app) {
          const candidate = verifiedScopes.get(scopeKey(scopeOfBinding(binding)));
          hit = candidate ?? null;
          if (hit === null && deviceId === "local") {
            // The binding's own scope may have been re-verified under a new configuration domain
            // (new profileId) in the same workspace. Only fresh evidence for the SAME canonical
            // workspace may stand in; an explicit cross-workspace binding (or an unknown session
            // workspace) must still show no catalog scope instead of borrowing source-cwd evidence.
            const sessionWorkspace = await canonicalSessionWorkspace(sessionUid);
            ensureOpen();
            if (sessionWorkspace === null) return null;
            if (binding.workspace !== sessionWorkspace) {
              let canonicalBinding: unknown;
              try {
                canonicalBinding = await runtimePorts.canonicalWorkspace(binding.workspace);
              } catch {
                return null;
              }
              ensureOpen();
              if (typeof canonicalBinding !== "string" || canonicalBinding !== sessionWorkspace) return null;
            }
            hit = verifiedForWorkspace(deviceId, app, sessionWorkspace);
            if (hit === null) return null;
          }
        }
      }
      if (hit === null && deviceId === "local") {
        const workspace = await canonicalSessionWorkspace(sessionUid);
        ensureOpen();
        if (workspace === null) return null;
        hit = verifiedForWorkspace(deviceId, app, workspace);
        if (hit === null) return null;
      }
    }
    if (hit === null) hit = verifiedFor(deviceId, app);
    if (!hit) return null;
    if (typeof runtimePorts.isVerifiedStillValid === "function") {
      let stillValid = false;
      try {
        stillValid = (await runtimePorts.isVerifiedStillValid(hit.scope, hit.fingerprint)) === true;
      } catch {
        stillValid = false;
      }
      ensureOpen();
      if (!stillValid) {
        deleteVerifiedState(scopeKey(hit.scope), true);
        return null;
      }
    }
    if (hit.scope.deviceId !== "local") {
      // Remote program/configuration-domain summary is re-read for every catalog use; a lost channel or changed
      // fingerprint drops the old verified scope instead of displaying stale capability.
      const current = await readCurrentFingerprint(hit.scope);
      if (current === null || current !== hit.fingerprint) {
        deleteVerifiedState(scopeKey(hit.scope), true);
        return null;
      }
    }
    return hit;
  }

  /* --------------------------------- driver lifecycle --------------------------------- */

  async function evictDriverLocked(key: string): Promise<void> {
    const entry = drivers.get(key);
    if (!entry) return;
    try {
      await service.unregisterDriver(entry.scope);
    } catch (error) {
      // Keep the cache entry: the service may still hold this driver and must be retried.
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
    drivers.delete(key);
    entry.registered = false;
    entry.retired = true;
    // An in-flight operation may still be using this exact instance: its last lease
    // closes the driver. Only an idle driver is closed synchronously here.
    if (entry.activeLeases > 0) return;
    await closeRetiredDriver(entry, false);
  }

  function wakeDrainWaiters(entry: DriverEntry): void {
    const waiters = entry.drainWaiters.splice(0);
    for (const wake of waiters) wake();
  }

  /** Close one exact driver instance at most once; every caller awaits the same outcome. */
  function closeDriverEntryOnce(entry: DriverEntry): Promise<void> {
    if (entry.closePromise !== null) return entry.closePromise;
    entry.closeStarted = true;
    const closing = (async () => {
      try {
        if (typeof entry.driver.close === "function") await entry.driver.close();
      } finally {
        liveEntries.delete(entry);
      }
    })();
    entry.closePromise = closing;
    return closing;
  }

  async function closeRetiredDriver(entry: DriverEntry, quiet: boolean): Promise<void> {
    try {
      await closeDriverEntryOnce(entry);
    } catch (error) {
      if (!quiet) throw runtimeErrorFrom(error, "UNKNOWN");
    }
  }

  async function recheckCachedDriver(entry: DriverEntry, expectedFingerprint: string | undefined): Promise<boolean> {
    if (!entry.registered) return false;
    if (!scopeEquals(sanitizeScope((entry.driver as unknown as { scope?: unknown }).scope), entry.scope)) return false;
    if (expectedFingerprint !== undefined) {
      if (entry.fingerprint === null) return false;
      if (entry.fingerprint !== expectedFingerprint) return false;
    }
    const current = await readCurrentFingerprint(entry.scope);
    // A remote scope whose live program/configuration-domain summary cannot be read has lost contact or verifiability;
    // its cached driver must not be reused as if the old proof still held.
    if (entry.scope.deviceId !== "local" && current === null) return false;
    if (current !== null) {
      if (entry.fingerprint !== null && entry.fingerprint !== current) return false;
      if (expectedFingerprint !== undefined && current !== expectedFingerprint) return false;
      if (entry.fingerprint === null) entry.fingerprint = current;
    }
    return true;
  }

  /**
   * Short critical section around driver lookup/creation/replacement. The returned lease
   * holds one reference to the exact driver instance across async work (sendTurn, list,
   * observe, inspect); the `driver:<scope>` lock itself is not held while that work runs.
   */
  async function acquireDriverLease(
    scope: LinkScope,
    options: { expectedFingerprint?: string; signal?: AbortSignal } = {},
    preferCached = false,
  ): Promise<DriverLease | null> {
    const key = scopeKey(scope);
    const entry = await serialize(`driver:${key}`, async () => {
      ensureOpen();
      let found = drivers.get(key) ?? null;
      if (!preferCached || !found || !found.registered) {
        found = await ensureDriverLocked(key, scope, options);
      }
      if (closed) return null;
      if (!found) return null;
      found.activeLeases += 1;
      return found;
    });
    if (!entry) return null;
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      entry.activeLeases = Math.max(0, entry.activeLeases - 1);
      if (entry.activeLeases !== 0) return;
      try {
        if (entry.retired) await closeRetiredDriver(entry, true);
      } finally {
        // A runtime close may be waiting for this exact in-flight lease to finish. Wake it
        // only after the deferred close (when any) has settled, so close() never returns early.
        wakeDrainWaiters(entry);
      }
    };
    return { entry, release };
  }

  /**
   * Body of acquireDriverLease with the `driver:<scope>` lock already held. serialize()
   * is not re-entrant, so callers inside that lock must use this function.
   */
  async function ensureDriverLocked(
    key: string,
    scope: LinkScope,
    options: { expectedFingerprint?: string; signal?: AbortSignal } = {},
  ): Promise<DriverEntry | null> {
      ensureOpen();
      let entry = drivers.get(key) ?? null;
      if (entry) {
        const usable = await recheckCachedDriver(entry, options.expectedFingerprint);
        ensureOpen();
        if (usable) {
          if (entry.fingerprint !== null) knownFingerprints.set(key, entry.fingerprint);
          return entry;
        }
        await evictDriverLocked(key);
        ensureOpen();
        entry = null;
      }

      const expected = options.expectedFingerprint;
      if (expected !== undefined && !isTrustedLinkFingerprint(expected)) return null;
      // A hint is a baseline, never proof: if the live program/configuration-domain summary is readable and already differs
      // from the previous baseline, refuse without creating a fresh driver around a different summary.
      if (expected !== undefined) {
        const live = await readCurrentFingerprint(scope);
        ensureOpen();
        if (live !== null && live !== expected) return null;
      }
      let createdRaw: unknown;
      try {
        createdRaw = await runtimePorts.createDriver(scope, {
          ...(expected !== undefined ? { expectedFingerprint: expected } : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
      } catch (error) {
        if (isTrustedColdIdentityMismatchSignal(error)) throw new ColdIdentityMismatchError();
        throw runtimeErrorFrom(error, "UNAVAILABLE");
      }
      if (createdRaw == null) return null;
      const createdRecord = requireInputObject(createdRaw, "驱动创建结果");
      const driver = createdRecord.driver as LinkDriver | undefined;
      if (
        !driver ||
        typeof driver !== "object" ||
        typeof driver.list !== "function" ||
        typeof driver.inspect !== "function" ||
        typeof driver.create !== "function" ||
        typeof driver.send !== "function"
      ) {
        throw new AgentLinkRuntimeError("UNKNOWN", "驱动创建结果缺少必要的驱动方法。");
      }
      const driverScope = sanitizeScope((driver as unknown as { scope?: unknown }).scope);
      if (!driverScope || !scopeEquals(driverScope, scope)) {
        await closeDriverQuietly(driver);
        throw new AgentLinkRuntimeError("MISMATCH", "驱动声明的范围与请求范围不一致，已拒绝。");
      }
      if (closed) {
        await closeDriverQuietly(driver);
        return null;
      }
      const capabilities = normalizeCapabilities((driver as unknown as { capabilities?: unknown }).capabilities);
      if (!capabilities) {
        await closeDriverQuietly(driver);
        throw new AgentLinkRuntimeError("UNKNOWN", "驱动未声明可信的能力描述。");
      }
      const producedRaw = createdRecord.expectedFingerprint;
      let fingerprint: string;
      if (producedRaw === undefined) {
        // Optional for existing ports: never trust the old hint alone. Require a trusted
        // live digest, and when a hint exists it must equal that live digest.
        const live = await readCurrentFingerprint(scope);
        if (live === null || (expected !== undefined && live !== expected)) {
          await closeDriverQuietly(driver);
          return null;
        }
        fingerprint = live;
      } else {
        if (!isTrustedLinkFingerprint(producedRaw)) {
          await closeDriverQuietly(driver);
          throw new AgentLinkRuntimeError("UNKNOWN", "驱动返回的程序/配置域摘要格式无效。");
        }
        if (expected !== undefined && producedRaw !== expected) {
          await closeDriverQuietly(driver);
          throw new ColdIdentityDigestMismatchError();
        }
        fingerprint = producedRaw;
      }
      if (closed) {
        await closeDriverQuietly(driver);
        return null;
      }

      try {
        await service.registerDriver(driver);
      } catch (error) {
        await closeDriverQuietly(driver);
        throw runtimeErrorFrom(error, "UNKNOWN");
      }
      if (closed) {
        try {
          await service.unregisterDriver(scope);
        } catch {
          /* closing anyway; the driver below is still closed exactly once here */
        }
        await closeDriverQuietly(driver);
        return null;
      }
      entry = {
        scope: projectScope(scope),
        driver,
        capabilities,
        fingerprint,
        registered: true,
        activeLeases: 0,
        retired: false,
        closeStarted: false,
        closePromise: null,
        drainWaiters: [],
      };
      drivers.set(key, entry);
      liveEntries.add(entry);
      if (fingerprint !== null) knownFingerprints.set(key, fingerprint);
      return entry;
  }

  async function reconcileDriverAfterVerify(state: VerifiedScopeState): Promise<void> {
    const key = scopeKey(state.scope);
    try {
      await serialize(`driver:${key}`, async () => {
        const entry = drivers.get(key);
        if (!entry) return;
        if (entry.fingerprint !== null && entry.fingerprint !== state.fingerprint) {
          await evictDriverLocked(key);
        }
      });
    } catch {
      // Keep the old cache; the next ensureDriver/sendForMode re-checks the fingerprint and
      // rejects or evicts. A probe failure must not hide the verified result.
    }
  }

  /* --------------------------------- catalog / probe --------------------------------- */

  async function recommendFor(capabilities: LinkCapabilities): Promise<LinkTier | null> {
    try {
      const recommendation: unknown = await service.recommendTier(capabilities);
      // Core returns LinkTierRecommendation { tier, evidence, blockedBy, reason }; tolerate a bare tier.
      const tier = isRecord(recommendation) ? recommendation.tier : recommendation;
      if (isLinkTier(tier) && capabilities.tiers[tier] === "available") return tier;
    } catch {
      // Recommendation is advisory; fall through to "no recommendation".
    }
    return null;
  }

  function appendDetail(base: string, failure: string): string {
    const trimmed = base.trim();
    if (!trimmed) return failure;
    return `${trimmed}（${failure}）`;
  }

  const EVIDENCE_STATUS_LABEL: Readonly<Record<LinkEvidence, string>> = {
    available: "可用",
    unsupported: "不支持",
    unknown: "未确认",
    offline: "离线",
    auth: "需认证",
    setup: "需安装配置",
  };

  /**
   * Normalize conservative evidence from the ACP adapter. While an app has no verified
   * scope, no tier may claim availability and no action flag may become true.
   */
  function sanitizeOtherAppEvidence(raw: unknown): LinkOtherAppEvidence | null {
    if (!isRecord(raw)) return null;
    const capabilities = normalizeCapabilities(raw.capabilities);
    if (!capabilities) return null;
    for (const tier of LINK_TIERS) {
      if (capabilities.tiers[tier] === "available") capabilities.tiers[tier] = "unknown";
    }
    capabilities.create = false;
    capabilities.resume = false;
    capabilities.context = false;
    capabilities.observe = false;
    delete capabilities.models;
    const reasons: Partial<Record<LinkTier, string>> = {};
    if (isRecord(raw.reasons)) {
      for (const tier of LINK_TIERS) {
        const value = raw.reasons[tier];
        if (typeof value === "string" && value.trim().length > 0) reasons[tier] = value.trim();
      }
    }
    const detail = typeof raw.detail === "string" && raw.detail.trim().length > 0 ? raw.detail.trim() : undefined;
    return {
      capabilities,
      ...(Object.keys(reasons).length > 0 ? { reasons } : {}),
      ...(detail !== undefined ? { detail } : {}),
    };
  }

  /**
   * A failed explicit verification can make the conservative baseline more specific:
   * an authentication challenge is reported as auth, a missing ACP entry as setup, and
   * a server that lacks session listing/loading as unsupported. It never upgrades a tier.
   */
  function applyFailureEvidence(tiers: Record<LinkTier, LinkEvidence>, failure: string | undefined): void {
    if (failure === undefined || tiers.background === "available") return;
    if (/authentication|-32000|认证|\bauth\b/i.test(failure)) {
      tiers.background = "auth";
      return;
    }
    if (/(?:session\/list|session\/load)/i.test(failure) && /(?:未提供|不支持|能力不足|unsupported)/i.test(failure)) {
      tiers.background = "unsupported";
      return;
    }
    if (/ACP/.test(failure) && /(?:未找到|未安装|启动入口)/.test(failure)) tiers.background = "setup";
  }

  function mergeOtherAppDetail(
    discoveryDetail: string,
    evidence: LinkOtherAppEvidence,
    background: LinkEvidence,
    failure: string | undefined,
  ): string {
    const parts: string[] = [];
    const add = (value: string | undefined): void => {
      const text = typeof value === "string" ? value.trim() : "";
      if (!text) return;
      if (parts.some((part) => part.includes(text) || text.includes(part))) return;
      parts.push(text);
    };
    add(discoveryDetail);
    add(evidence.reasons?.background ?? evidence.detail);
    if (background !== "unknown") add(`后台能力：${EVIDENCE_STATUS_LABEL[background]}`);
    add(failure);
    return parts.length > 0 ? parts.join("；") : "尚未获取到该应用的详细信息。";
  }

  async function buildCatalog(deviceId: string, sessionUid?: string): Promise<LinkCatalogResponse> {
    const devices = await loadDevices();
    ensureOpen();
    if (deviceId !== "local" && !devices.some((device) => device.deviceId === deviceId)) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "未知设备，无法读取应用目录。");
    }

    const remoteDevice = devices.find((device) => device.deviceId === deviceId);
    const remoteState = remoteDevice?.onlineState ?? (remoteDevice?.online ? "online" : "offline");
    const remoteBridge = deviceId !== "local" && remoteState !== "offline" ? remoteBridgeFor(deviceId) : null;
    let localSessionWorkspace: string | null = null;
    if (deviceId === "local" && sessionUid !== undefined) {
      localSessionWorkspace = await canonicalSessionWorkspace(sessionUid);
      ensureOpen();
    }
    const discoveryByApp = new Map<LinkApp, LinkDiscovery>();
    let remoteDiscoveryFailure: string | null = null;
    if (deviceId === "local") {
      const selections = await loadSelectionsSafe();
      ensureOpen();
      let rawList: unknown;
      try {
        rawList = await runtimePorts.discoverMetadata(selections);
      } catch (error) {
        ensureOpen();
        throw runtimeErrorFrom(error, "UNAVAILABLE");
      }
      ensureOpen();
      if (!Array.isArray(rawList)) throw new AgentLinkRuntimeError("UNKNOWN", "应用发现元数据格式无效。");
      for (const item of rawList) {
        const discovery = sanitizeDiscovery(item);
        if (discovery && !discoveryByApp.has(discovery.app)) discoveryByApp.set(discovery.app, discovery);
      }
    } else if (remoteBridge) {
      let rawList: unknown;
      try {
        rawList = await remoteBridge.catalogEntries(deviceId, sessionUid);
      } catch (error) {
        ensureOpen();
        rawList = [];
        remoteDiscoveryFailure = messageOf(error) || "远端应用目录暂时无法读取。";
      }
      ensureOpen();
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          const discovery = sanitizeDiscovery(item);
          if (discovery && !discoveryByApp.has(discovery.app)) discoveryByApp.set(discovery.app, discovery);
        }
      }
    }

    const entries: LinkEntry[] = [];
    for (const app of LINK_APPS) {
      if (deviceId !== "local") {
        if (!remoteBridge) {
          // Remote devices without a configured bridge never leak local metadata, local
          // scope or local capabilities into a remote device entry.
          const detail = remoteState === "offline" ? `设备离线。${REMOTE_DRIVER_MISSING_DETAIL}` : REMOTE_DRIVER_MISSING_DETAIL;
          entries.push({
            app,
            installed: null,
            executable: null,
            dataDir: null,
            detail,
            capabilities: unknownCapabilities(),
            scope: null,
            recommended: null,
          });
          continue;
        }
        const discovery = discoveryByApp.get(app) ?? {
          app,
          installed: null,
          executable: null,
          dataDir: null,
          detail: REMOTE_BRIDGE_UNVERIFIED_DETAIL,
        };
        const verified = await findVerifiedFor(deviceId, app, sessionUid);
        ensureOpen();
        if (verified) {
          const recommended = await recommendFor(verified.capabilities);
          ensureOpen();
          entries.push({
            app: discovery.app,
            installed: discovery.installed,
            executable: discovery.executable,
            dataDir: discovery.dataDir,
            detail: discovery.detail,
            ...(discovery.version !== undefined ? { version: discovery.version } : {}),
            ...(discovery.indexPath !== undefined ? { indexPath: discovery.indexPath } : {}),
            ...(discovery.databasePath !== undefined ? { databasePath: discovery.databasePath } : {}),
            capabilities: verified.capabilities,
            scope: projectScope(verified.scope),
            recommended,
          });
          continue;
        }
        const failure = probeFailures.get(appDeviceKey(deviceId, app)) ?? remoteDiscoveryFailure ?? undefined;
        entries.push({
          app: discovery.app,
          installed: discovery.installed,
          executable: discovery.executable,
          dataDir: discovery.dataDir,
          detail: failure !== undefined ? appendDetail(discovery.detail, failure) : discovery.detail,
          ...(discovery.version !== undefined ? { version: discovery.version } : {}),
          ...(discovery.indexPath !== undefined ? { indexPath: discovery.indexPath } : {}),
          ...(discovery.databasePath !== undefined ? { databasePath: discovery.databasePath } : {}),
          capabilities: unknownCapabilities(),
          scope: null,
          recommended: null,
        });
        continue;
      }
      const discovery = discoveryByApp.get(app) ?? defaultDiscovery(app, deviceId);
      const verified = await findVerifiedFor(deviceId, app, sessionUid);
      ensureOpen();
      if (verified) {
        const recommended = await recommendFor(verified.capabilities);
        ensureOpen();
        entries.push({
          app: discovery.app,
          installed: discovery.installed,
          executable: discovery.executable,
          dataDir: discovery.dataDir,
          detail: discovery.detail,
          ...(discovery.version !== undefined ? { version: discovery.version } : {}),
          ...(discovery.indexPath !== undefined ? { indexPath: discovery.indexPath } : {}),
          ...(discovery.databasePath !== undefined ? { databasePath: discovery.databasePath } : {}),
          capabilities: verified.capabilities,
          scope: projectScope(verified.scope),
          recommended,
        });
        continue;
      }
      const failure = sessionUid !== undefined
        ? workspaceProbeFailures.get(probeWorkspaceKey(deviceId, app, localSessionWorkspace))
        : probeFailures.get(appDeviceKey(deviceId, app));
      let evidence: LinkOtherAppEvidence | null = null;
      if (typeof runtimePorts.otherAppEvidence === "function") {
        try {
          evidence = sanitizeOtherAppEvidence(runtimePorts.otherAppEvidence(app));
        } catch {
          evidence = null;
        }
      }
      const capabilities = evidence ? evidence.capabilities : unknownCapabilities();
      if (evidence && failure !== undefined) applyFailureEvidence(capabilities.tiers, failure);
      entries.push({
        app: discovery.app,
        installed: discovery.installed,
        executable: discovery.executable,
        dataDir: discovery.dataDir,
        detail: evidence
          ? mergeOtherAppDetail(discovery.detail, evidence, capabilities.tiers.background, failure)
          : failure !== undefined
            ? appendDetail(discovery.detail, failure)
            : discovery.detail,
        ...(discovery.version !== undefined ? { version: discovery.version } : {}),
        ...(discovery.indexPath !== undefined ? { indexPath: discovery.indexPath } : {}),
        ...(discovery.databasePath !== undefined ? { databasePath: discovery.databasePath } : {}),
        capabilities,
        scope: null,
        recommended: null,
      });
    }

    const localHost = deviceId === "local";
    // A configured remote bridge shares the local host relay/command readiness (the source
    // session runs here), while an unwired remote device stays conservatively false.
    const bridgedRemote = !localHost && remoteBridge !== null;
    const finalDevices = deviceId === "local" ? devices : await loadDevices();
    ensureOpen();
    return {
      devices: finalDevices,
      entries,
      directReady: localHost || bridgedRemote ? runtimePorts.isDirectReady() === true : false,
      commandReady: localHost || bridgedRemote ? runtimePorts.isCommandReady() === true : false,
    };
  }

  function interpretVerification(
    app: LinkApp,
    raw: unknown,
    expectedDeviceId: string = "local",
  ): { ok: true; state: VerifiedScopeState } | { ok: false; reason: string } {
    if (raw == null) return { ok: false, reason: "核验未通过（应用未安装、需要认证或无法无副作用访问）。" };
    if (!isRecord(raw)) return { ok: false, reason: "核验结果格式无效。" };
    if (raw.ok === false) {
      const reason = typeof raw.reason === "string" && raw.reason.trim().length > 0
        ? raw.reason.trim()
        : "核验未通过。";
      return { ok: false, reason };
    }
    const scope = sanitizeScope(raw.scope);
    if (!scope || scope.app !== app) return { ok: false, reason: "核验结果与请求的应用不一致。" };
    if (scope.deviceId !== expectedDeviceId) {
      return { ok: false, reason: expectedDeviceId === "local" ? "核验结果不属于本机设备，已拒绝。" : "核验结果不属于目标设备，已拒绝。" };
    }
    const capabilities = normalizeCapabilities(raw.capabilities);
    if (!capabilities) return { ok: false, reason: "核验结果未给出可信的能力描述。" };
    if (!isTrustedLinkFingerprint(raw.fingerprint)) {
      return { ok: false, reason: "核验结果缺少程序/配置域摘要。" };
    }
    return { ok: true, state: { scope: projectScope(scope), capabilities, fingerprint: raw.fingerprint, verifiedAt: Date.now() } };
  }

  async function runProbe(input: LinkProbeInput): Promise<LinkCatalogResponse> {
    ensureOpen();
    const raw = requireInputObject(input, "probe 请求");
    const deviceId = requireNonEmptyString(raw.deviceId, "deviceId");
    let app: LinkApp | undefined;
    if (raw.app !== undefined) {
      if (!isLinkApp(raw.app)) throw new AgentLinkRuntimeError("INVALID_INPUT", "app 不在受支持的应用列表内。");
      app = raw.app;
    }
    let sessionUid: string | undefined;
    if (raw.sessionUid !== undefined) sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
    let executable: string | undefined;
    let dataDir: string | undefined;
    if (raw.executable !== undefined) {
      if (typeof raw.executable !== "string" || raw.executable.length === 0) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "executable 必须是非空字符串。");
      }
      if (!isAbsolute(raw.executable) || extname(raw.executable).toLowerCase() !== ".exe") {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "executable 必须是 .exe 文件的绝对路径。");
      }
      executable = raw.executable;
    }
    if (raw.dataDir !== undefined) {
      if (typeof raw.dataDir !== "string" || raw.dataDir.length === 0 || !isAbsolute(raw.dataDir)) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "dataDir 必须是绝对路径字符串。");
      }
      dataDir = raw.dataDir;
    }
    const correction = executable !== undefined || dataDir !== undefined;

    // Remote devices never verify locally and never borrow local selections.
    if (deviceId !== "local") {
      const devices = await loadDevices();
      ensureOpen();
      const targetDevice = devices.find((device) => device.deviceId === deviceId);
      if (!targetDevice) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "未知设备，无法探测。");
      }
      if (correction) {
        throw new AgentLinkRuntimeError("UNSUPPORTED", "仅本机设备支持校正安装位置或数据目录。");
      }
      const targetState = targetDevice.onlineState ?? (targetDevice.online ? "online" : "offline");
      if (targetState === "offline") {
        throw new AgentLinkRuntimeError("OFFLINE", "设备当前离线，无法探测。");
      }
      const bridge = remoteBridgeFor(deviceId);
      if (bridge) {
        const targetApps: LinkApp[] = app !== undefined ? [app] : [...LINK_APPS];
        for (const targetApp of targetApps) {
          let verifiedRaw: unknown;
          try {
            verifiedRaw = await bridge.verifyApp(deviceId, targetApp, sessionUid);
          } catch (error) {
            ensureOpen();
            recordProbeFailure(deviceId, targetApp, `核验失败：${messageOf(error)}`);
            continue;
          }
          ensureOpen();
          const outcome = interpretVerification(targetApp, verifiedRaw, deviceId);
          if (!outcome.ok) {
            recordProbeFailure(deviceId, targetApp, outcome.reason);
            continue;
          }
          recordVerified(outcome.state);
          await reconcileDriverAfterVerify(outcome.state);
        }
      }
      return buildCatalog(deviceId, sessionUid);
    }

    let selections = await loadSelectionsSafe();
    ensureOpen();
    let pendingCorrection: { app: LinkApp; selections: AgentLinkSelections } | null = null;
    if (correction) {
      if (app === undefined) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "校正安装位置或数据目录时必须明确指定 app。");
      }
      const patch: LinkSelectionValidationInput = {};
      if (executable !== undefined) patch.executable = executable;
      if (dataDir !== undefined) patch.dataDir = dataDir;
      let validatedRaw: unknown;
      try {
        validatedRaw = await runtimePorts.validateSelection(app, patch);
      } catch (error) {
        ensureOpen();
        throw new AgentLinkRuntimeError("INVALID_INPUT", `安装位置或数据目录校验未通过：${messageOf(error)}`, { cause: error });
      }
      ensureOpen();
      const validated = sanitizeSelection(validatedRaw);
      if (!validated) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "安装位置或数据目录校验未通过，未保存任何配置。");
      }
      const previous = selections[app];
      const merged: LinkAppSelection = { ...(previous ?? {}), ...validated };
      selections = { ...selections, [app]: merged };
      // Never persist a location correction before the trusted verification succeeds.
      pendingCorrection = { app, selections };
    }

    // Local session probes attribute failures to that source session's canonical workspace; a probe
    // without a session (settings page) keeps the app-level settings semantics.
    const probeWorkspace = sessionUid !== undefined ? await canonicalSessionWorkspace(sessionUid) : null;
    ensureOpen();
    const scopedProbeFailure = sessionUid !== undefined ? { workspace: probeWorkspace } : undefined;
    const appList: LinkApp[] = app !== undefined ? [app] : [...LINK_APPS];
    for (const targetApp of appList) {
      let verifiedRaw: unknown;
      try {
        verifiedRaw = await runtimePorts.verifyApp(targetApp, selections, sessionUid);
      } catch (error) {
        ensureOpen();
        recordProbeFailure("local", targetApp, `核验失败：${messageOf(error)}`, scopedProbeFailure);
        continue;
      }
      ensureOpen();
      const outcome = interpretVerification(targetApp, verifiedRaw);
      if (!outcome.ok) {
        recordProbeFailure("local", targetApp, outcome.reason, scopedProbeFailure);
        continue;
      }
      if (pendingCorrection !== null && targetApp === pendingCorrection.app) {
        // Verify first, persist second: a rejected or failed correction never reaches
        // settings KV, so later catalogs cannot pick up an unverified location.
        ensureOpen();
        try {
          await runtimePorts.saveSelections(pendingCorrection.selections);
        } catch (error) {
          throw runtimeErrorFrom(error, "UNAVAILABLE");
        }
        ensureOpen();
        pendingCorrection = null;
      }
      // Re-probe refreshes app-level catalog evidence and future explicit binds only.
      // Existing bindings authorize against their own persisted pin; treating this cache
      // as the binding baseline (the old probe-and-resume semantic) let an unchanged
      // generation keep its authorization after the probed program/configuration-domain summary changed.
      recordVerified(outcome.state);
      await reconcileDriverAfterVerify(outcome.state);
    }
    return buildCatalog("local", sessionUid);
  }

  /* --------------------------------- binding operations -------------------------------- */

  async function canonicalizeWorkspace(workspace: string, sessionCwd: string): Promise<string> {
    let raw: unknown;
    try {
      raw = await runtimePorts.canonicalWorkspace(workspace, sessionCwd.length > 0 ? sessionCwd : undefined);
    } catch (error) {
      const native = runtimeErrorFrom(error, "INVALID_INPUT");
      throw new AgentLinkRuntimeError("INVALID_INPUT", `工作区目录不可用：${native.message}`, { cause: error });
    }
    if (typeof raw !== "string" || raw.length === 0 || !isAbsolute(raw)) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "工作区必须是真实存在的本地绝对目录。");
    }
    return raw;
  }

  async function deriveTrustedProfile(
    app: LinkApp,
    deviceId: string,
    workspace: string,
    sessionCwd: string,
  ): Promise<string> {
    let raw: unknown;
    try {
      raw = await runtimePorts.deriveProfileId(app, {
        app,
        deviceId,
        workspace,
        ...(sessionCwd.length > 0 ? { sessionCwd } : {}),
      });
    } catch (error) {
      throw runtimeErrorFrom(error, "UNAVAILABLE");
    }
    if (typeof raw !== "string" || raw.length === 0) {
      throw new AgentLinkRuntimeError("UNKNOWN", "服务器未能派生配置域标识。");
    }
    return raw;
  }

  /**
   * Core `unbind` returns a boolean and leaves an `unbound` tombstone (with a bumped
   * generation) for version tracking. To callers the session is back to "self": always
   * answer `{binding:null}` after the core accepted the call (errors such as STALE_BINDING
   * still propagate).
   */
  async function unbindAndReturn(sessionUid: string, expectedGeneration: number | null | undefined): Promise<LinkBindingResponse> {
    try {
      await service.unbind(sessionUid, expectedGeneration);
    } catch (error) {
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
    return { binding: null };
  }

  /**
   * Core `clear` returns a boolean. It only clears retained content / receipt text and
   * sets keepContext=false while keeping the target and bumping the generation. Callers
   * get the fresh non-null binding from core.getBinding (never a boolean).
   */
  async function clearAndRead(sessionUid: string, expectedGeneration: number | null | undefined): Promise<LinkBindingResponse> {
    try {
      await service.clear(sessionUid, expectedGeneration);
    } catch (error) {
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
    let current: RuntimeBinding | null;
    try {
      current = sanitizeBinding(await service.getBinding(sessionUid));
    } catch (error) {
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
    if (!current || isInactiveBinding(current)) {
      throw new AgentLinkRuntimeError("UNKNOWN", "清除留存内容后未能读取到仍然有效的绑定。");
    }
    return { binding: publicBinding(current) };
  }

  async function bindRequest(
    input: LinkBindRequest,
    attribution?: LinkRuntimeAttribution,
  ): Promise<LinkBindingResponse> {
    ensureOpen();
    const raw = requireInputObject(input, "bind 请求");
    const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
    const requestedGeneration = raw.expectedGeneration;
    if (!(requestedGeneration === null || isSafeGeneration(requestedGeneration))) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "expectedGeneration 必须是非负整数或 null。");
    }
    const modeRaw = raw.mode;
    if (!isLinkMode(modeRaw)) throw new AgentLinkRuntimeError("INVALID_INPUT", "mode 不受支持。");

    // 1) Source host session must exist; read cwd/ownership from the trusted host side.
    //    `attribution` is routes' CallAttributionOptions (actor, ...). The routes already
    //    enforced requireOwner; it is opaque audit context here and is deliberately ignored.
    void attribution;
    const host = await getHostSessionStrict(sessionUid);
    ensureOpen();
    if (!host) throw new AgentLinkRuntimeError("INVALID_INPUT", "源会话不存在，无法建立绑定。");

    // 2) mode=self means "back to self": equivalent to unbind. The bind contract's
    //    expectedGeneration:null means "no active binding" (0), exactly as for the other
    //    modes. Passing null straight through would skip core CAS and detach any live
    //    generation, so convert null→0. Core optionalGeneration accepts 0 and the store
    //    rejects an active binding (generation !== 0) with STALE_BINDING before writing.
    if (modeRaw === "self") {
      return unbindAndReturn(sessionUid, requestedGeneration === null ? 0 : requestedGeneration);
    }

    // 3) Validate target fields.
    const deviceId = requireNonEmptyString(raw.deviceId, "deviceId");
    const app = raw.app;
    if (!isLinkApp(app)) throw new AgentLinkRuntimeError("INVALID_INPUT", "app 不在受支持的应用列表内。");
    const submittedProfileId = requireNonEmptyString(raw.profileId, "profileId");
    const submittedWorkspace = requireNonEmptyString(raw.workspace, "workspace");
    const nativeId = raw.nativeId;
    if (!(nativeId === null || (typeof nativeId === "string" && nativeId.length > 0))) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "nativeId 必须是非空字符串或 null。");
    }
    const title = requireStringValue(raw.title, "title", true);
    const tier = raw.tier;
    if (!isLinkTier(tier)) throw new AgentLinkRuntimeError("INVALID_INPUT", "tier 不受支持。");
    const keepContext = raw.keepContext;
    if (typeof keepContext !== "boolean") throw new AgentLinkRuntimeError("INVALID_INPUT", "keepContext 必须是布尔值。");
    let model: string | undefined;
    if (raw.model !== undefined && raw.model !== null) {
      if (typeof raw.model !== "string") throw new AgentLinkRuntimeError("INVALID_INPUT", "model 必须是字符串。");
      model = raw.model;
    }

    // 4) Mode readiness (live reads, never cached).
    if (modeRaw === "direct" && runtimePorts.isDirectReady() !== true) {
      throw new AgentLinkRuntimeError("UNAVAILABLE", "宿主程序直传尚未就绪，无法使用 direct 模式。");
    }
    if (modeRaw === "command" && runtimePorts.isCommandReady() !== true) {
      throw new AgentLinkRuntimeError("UNAVAILABLE", "宿主指挥转交尚未就绪，无法使用 command 模式。");
    }

    // 5) Canonical workspace + server-derived profile domain (never trust front-end profileId).
    let workspace: string;
    const bindBridge = remoteBridgeFor(deviceId);
    if (deviceId !== "local" && bindBridge) {
      const devices = await loadDevices();
      const targetDevice = devices.find((device) => device.deviceId === deviceId);
      if (!targetDevice) throw new AgentLinkRuntimeError("INVALID_INPUT", "未知设备，无法绑定。");
      const targetState = targetDevice.onlineState ?? (targetDevice.online ? "online" : "offline");
      if (targetState === "offline") throw new AgentLinkRuntimeError("OFFLINE", "设备当前离线，无法绑定。");
    }
    if (deviceId !== "local" && bindBridge) {
      // Remote workspaces are validated on the remote machine only; the local disk is never read.
      let remoteRaw: unknown;
      try {
        remoteRaw = await bindBridge.canonicalWorkspace(deviceId, submittedWorkspace, app);
      } catch (error) {
        const native = runtimeErrorFrom(error, "INVALID_INPUT");
        throw new AgentLinkRuntimeError("INVALID_INPUT", `工作区目录不可用：${native.message}`, { cause: error });
      }
      if (typeof remoteRaw !== "string" || remoteRaw.length === 0 || !isAbsolute(remoteRaw)) {
        throw new AgentLinkRuntimeError("INVALID_INPUT", "工作区必须是远端真实存在的绝对目录。");
      }
      workspace = remoteRaw;
    } else {
      workspace = await canonicalizeWorkspace(submittedWorkspace, host.cwd);
    }
    const derivedProfileId = await deriveTrustedProfile(app, deviceId, workspace, host.cwd);
    if (submittedProfileId !== derivedProfileId) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "配置域标识校验失败：profileId 必须使用服务端派生值。");
    }
    const scope: LinkScope = { app, deviceId, profileId: derivedProfileId, workspace };

    // 6) Trusted driver for this exact scope (created/registered lazily, cached by scope).
    //    A short lease keeps this exact instance alive through core inspect/create/bind;
    //    the scope driver lock is released as soon as the lease is taken.
    const verified = verifiedScopes.get(scopeKey(scope));
    if (deviceId !== "local" && bindBridge && verified === undefined) {
      throw new AgentLinkRuntimeError("UNAVAILABLE", "尚未核验该远端应用，请先探测。");
    }
    const lease = await acquireDriverLease(scope, verified !== undefined ? { expectedFingerprint: verified.fingerprint } : {});
    if (!lease) {
      if (deviceId !== "local" && bindBridge) {
        throw new AgentLinkRuntimeError("UNAVAILABLE", "无法为已核验的远端应用建立可信驱动，请先探测。");
      }
      throw new AgentLinkRuntimeError(
        deviceId === "local" ? "UNAVAILABLE" : "UNSUPPORTED",
        deviceId === "local" ? "无法为该应用建立可信驱动，请先探测应用位置。" : "未接通跨设备驱动，无法绑定远端目标。",
      );
    }
    const driverEntry = lease.entry;
    try {

    // 7) Driver capability, tier and model checks (front-end claims are never trusted).
    if (driverEntry.capabilities.tiers[tier] !== "available") {
      throw new AgentLinkRuntimeError("UNSUPPORTED", `驱动未验证 ${tier} 能力可用，已拒绝绑定。`);
    }
    if (model !== undefined && Array.isArray(driverEntry.capabilities.models) && !driverEntry.capabilities.models.includes(model)) {
      throw new AgentLinkRuntimeError("INVALID_INPUT", "所选模型不在驱动声明的模型列表内。");
    }
    if (driverEntry.fingerprint === null) {
      throw new AgentLinkRuntimeError("UNKNOWN", "无法核实驱动程序/配置域摘要，已拒绝绑定。");
    }
    const liveIdentity = await readCurrentFingerprint(scope);
    if (liveIdentity === null) {
      throw new AgentLinkRuntimeError("UNAVAILABLE", "暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停并拒绝绑定；不会自动重绑/重建。");
    }
    if (liveIdentity !== driverEntry.fingerprint) {
      throw new AgentLinkRuntimeError("MISMATCH", "程序/配置域摘要或版本在核验后发生变化，不等于换号；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，已拒绝本次绑定。");
    }
    if (drivers.get(scopeKey(scope)) !== driverEntry || !driverEntry.registered || driverEntry.retired) {
      throw new AgentLinkRuntimeError("UNAVAILABLE", "可信驱动已被替换，请重新探测后再绑定。");
    }

    // 8) Core binding: null→0 for "no active binding"; nativeId null → bindForNextTurn.
    const coreBase: AgentLinkBindScopeCoreInput = {
      sessionUid,
      deviceId,
      app,
      profileId: derivedProfileId,
      workspace,
      tier,
      mode: modeRaw,
      expectedGeneration: requestedGeneration === null ? 0 : requestedGeneration,
      identityFingerprint: driverEntry.fingerprint,
      ...(model !== undefined ? { model } : {}),
      keepContext,
    };
    let rawBinding: unknown;
    try {
      rawBinding =
        nativeId === null
          ? await service.bindForNextTurn({ ...coreBase, title })
          : await service.bindExisting({ ...coreBase, nativeId });
    } catch (error) {
      throw runtimeErrorFrom(error, "UNKNOWN");
    }
    let binding = sanitizeBinding(rawBinding);
    if (!binding) {
      try {
        binding = sanitizeBinding(await service.getBinding(sessionUid));
      } catch (error) {
        throw runtimeErrorFrom(error, "UNKNOWN");
      }
    }
    if (!binding) throw new AgentLinkRuntimeError("UNKNOWN", "绑定后未能读取有效绑定记录。");
    if (
      binding.sessionUid !== sessionUid ||
      binding.mode !== modeRaw ||
      !scopeEquals(scopeOfBinding(binding), scope)
    ) {
      throw new AgentLinkRuntimeError("MISMATCH", "绑定结果与已核验的会话或范围不一致。");
    }
      const confirmedPin = await readBindingPin(sessionUid);
      if (
        !confirmedPin.ok
        || confirmedPin.pin === null
        || confirmedPin.pin.broken
        || confirmedPin.pin.fingerprint !== driverEntry.fingerprint
      ) {
        await quarantineBinding(sessionUid, binding.generation, "IDENTITY_CHANGED");
        throw new AgentLinkRuntimeError("MISMATCH", "绑定未保存匹配的程序/配置域摘要（不等于换号；不会自动重绑/重建），已拒绝；请重新探测并人工确认账号后重新绑定。");
      }
      const confirmedLive = await readCurrentFingerprint(scope);
      if (confirmedLive === null || confirmedLive !== driverEntry.fingerprint) {
        await quarantineBinding(sessionUid, binding.generation, "IDENTITY_CHANGED");
        throw new AgentLinkRuntimeError("MISMATCH", "程序/配置域摘要或版本在绑定确认时发生变化，不等于换号；不会自动重绑/重建，已拒绝；请重新探测并人工确认账号后重新绑定。");
      }
      // Core's AgentLinkBinding carries extra internal fields; only shared LinkBinding
      // fields leave the runtime.
      return { binding: publicBinding(binding) };
    } finally {
      await lease.release();
    }
  }

  async function sendForModeInternal(mode: LinkSendMode, input: LinkSendInput): Promise<LinkResult> {
    const rejected = (reason: string): LinkResult => ({ status: "rejected", reason });
    const raw = input as unknown;
    if (!isRecord(raw)) return rejected("invalid_input");
    if (!isRecord(input)) return rejected("invalid_input");
    const sessionUid = input.sessionUid;
    const generation = input.generation;
    const requestId = input.requestId;
    const text = input.text;
    const signal = input.signal;
    if (typeof sessionUid !== "string" || sessionUid.length === 0) return rejected("invalid_input");
    if (!isSafeGeneration(generation)) return rejected("invalid_input");
    if (typeof requestId !== "string" || requestId.length === 0) return rejected("invalid_input");
    if (typeof text !== "string") return rejected("invalid_input");
    if (signal !== undefined && (typeof signal !== "object" || signal === null || typeof signal.aborted !== "boolean")) {
      return rejected("invalid_input");
    }
    if (isAborted(signal)) return rejected("aborted");
    const commandSendMeta = readCommandSendMeta(input);

    return serialize(`send:${sessionUid}`, async () => {
      const firstLookup = await tryGetBinding(sessionUid);
      if (!firstLookup.ok) return rejected("binding_lookup_failed");
      const firstReason = checkBindingForSend(firstLookup.binding, mode, generation);
      if (firstReason !== null) return rejected(firstReason);
      const binding = firstLookup.binding as RuntimeBinding;
      const scope = scopeOfBinding(binding);
      const key = scopeKey(scope);
      const firstPinLookup = await readBindingPin(sessionUid);
      if (!firstPinLookup.ok) return rejected("identity_unverified");
      const firstPinState = pinState(firstPinLookup.pin);
      if (firstPinState === "broken") return rejected("identity_changed");
      if (firstPinState !== "ok") return rejected("identity_unverified");
      const pinned = firstPinLookup.pin as LinkBindingIdentitySnapshot;
      if (commandSendMeta !== null) {
        // A hard lock (recovery / abort-after-dispatch) blocks every command call in this
        // generation, including a same-request replay that could hold an old reply. A soft
        // lock (an uncertain receipt row) blocks only new request identities; the exact same
        // requestId is allowed through so the service can idempotently replay its uncertain
        // (content-free) receipt without sending.
        const lockState = commandGenerationLockedState(sessionUid, generation);
        if (lockState === "locked") return rejected("uncertain_locked");
        const callClaim = claimCommandCall(sessionUid, commandSendMeta);
        if (callClaim === "turn_changed") return rejected("turn_changed");
        if (callClaim === "unavailable") return rejected("command_state_unavailable");
        const storedStatus = commandStoreRequestStatus(requestId);
        if (lockState === "uncertain" && typeof storedStatus !== "string") return rejected("uncertain_locked");
      }
      if (scope.deviceId !== "local") {
        try {
          const devices = await loadDevices();
          const device = devices.find((item) => item.deviceId === scope.deviceId);
          const state = device?.onlineState ?? (device?.online ? "online" : "offline");
          if (!device || state === "offline") return rejected("driver_unavailable");
          const current = await readCurrentFingerprint(scope);
          if (current === null) return rejected("identity_unverified");
          if (current !== pinned.fingerprint) {
            await quarantineBinding(sessionUid, binding.generation, "IDENTITY_CHANGED");
            return rejected("identity_changed");
          }
        } catch {
          return rejected("driver_unavailable");
        }
      }

      // Acquire one lease in the short driver-lock critical section, then let the scope
      // lock go. The lease keeps this exact instance alive across fingerprint checks,
      // notes authorization and service.sendTurn; retirement defers close until release,
      // so unrelated sessions are never queued behind one long turn.
      let lease: DriverLease | null = null;
      let trustedColdMismatch = false;
      try {
        lease = await acquireDriverLease(
          scope,
          {
            expectedFingerprint: pinned.fingerprint,
            ...(signal !== undefined ? { signal } : {}),
          },
          true,
        );
      } catch (error) {
        lease = null;
        // Only trusted cold-mismatch signals count as confirmed evidence.
        // Generic MISMATCH from driver.scope/registry/other failures must not clear retention.
        trustedColdMismatch = error instanceof TrustedColdMismatchError;
      }
      if (!lease) {
        const current = await readCurrentFingerprint(scope);
        const trustedMismatch = trustedColdMismatch
          || (current !== null && current !== pinned.fingerprint);
        if (trustedMismatch) {
          // Only the generation this request owns may be retired; a late factory mismatch
          // after a rebind/clear/unbind must not touch the newer binding or pin.
          return await quarantineOwnedColdMismatch(
            sessionUid,
            generation,
            mode,
            key,
            pinned.fingerprint,
          );
        }
        return rejected("driver_unavailable");
      }
      const entry = lease.entry;
      let finalResult: SettledLinkResult | null = null;
      try {
        // Re-check after possibly waiting for the driver lock (binding may have changed).
        const secondLookup = await tryGetBinding(sessionUid);
        if (!secondLookup.ok) return rejected("binding_lookup_failed");
        const secondReason = checkBindingForSend(secondLookup.binding, mode, generation);
        if (secondReason !== null) return rejected(secondReason);
        const secondBinding = secondLookup.binding as RuntimeBinding;
        if (scopeKey(scopeOfBinding(secondBinding)) !== key) return rejected("generation_mismatch");
        const secondPinLookup = await readBindingPin(sessionUid);
        if (!secondPinLookup.ok) return rejected("identity_unverified");
        const secondPinState = pinState(secondPinLookup.pin);
        if (secondPinState === "broken") return rejected("identity_changed");
        if (secondPinState !== "ok") return rejected("identity_unverified");
        const secondPin = secondPinLookup.pin as LinkBindingIdentitySnapshot;
        if (secondPin.fingerprint !== pinned.fingerprint) {
          await quarantineBinding(sessionUid, secondBinding.generation, "IDENTITY_CHANGED");
          return rejected("identity_changed");
        }
        if (drivers.get(key) !== entry || !entry.registered || entry.retired) {
          const currentAfterSwap = await readCurrentFingerprint(scope);
          if (currentAfterSwap !== null && currentAfterSwap !== secondPin.fingerprint) {
            await quarantineBinding(sessionUid, secondBinding.generation, "IDENTITY_CHANGED");
            return rejected("identity_changed");
          }
          return rejected("driver_unavailable");
        }
        if (!scopeEquals(sanitizeScope((entry.driver as unknown as { scope?: unknown }).scope), scope)) {
          return rejected("driver_mismatch");
        }
        if (entry.fingerprint === null) return rejected("identity_unverified");
        let current = await readCurrentFingerprint(scope);
        if (current === null) return rejected("identity_unverified");
        if (current !== secondPin.fingerprint) {
          // Only retire the driver built for the old program/configuration-domain summary; a replacement already built
          // for another session's newly pinned summary must not be touched by this binding.
          if (entry.fingerprint === secondPin.fingerprint) await evictIfOwned(key, entry);
          await quarantineBinding(sessionUid, secondBinding.generation, "IDENTITY_CHANGED");
          return rejected("identity_changed");
        }
        if (entry.fingerprint !== secondPin.fingerprint) {
          await evictIfOwned(key, entry);
          return rejected("driver_unavailable");
        }

        // Notes are re-authorized before EVERY send; no authorization is ever cached.
        let notes: string[];
        try {
          const rawNotes = await runtimePorts.getAuthorizedNotes(sessionUid);
          if (!Array.isArray(rawNotes) || !rawNotes.every((note) => typeof note === "string")) {
            return rejected("notes_unauthorized");
          }
          notes = [...(rawNotes as string[])];
        } catch {
          return rejected("notes_unauthorized");
        }
        if (isAborted(signal)) return rejected("aborted");

        // Final binding re-check after the asynchronous authorization step.
        const thirdLookup = await tryGetBinding(sessionUid);
        if (!thirdLookup.ok) return rejected("binding_lookup_failed");
        const thirdReason = checkBindingForSend(thirdLookup.binding, mode, generation);
        if (thirdReason !== null) return rejected(thirdReason);
        const thirdBinding = thirdLookup.binding as RuntimeBinding;
        if (scopeKey(scopeOfBinding(thirdBinding)) !== key) return rejected("generation_mismatch");
        const thirdPinLookup = await readBindingPin(sessionUid);
        if (!thirdPinLookup.ok) return rejected("identity_unverified");
        const thirdPinState = pinState(thirdPinLookup.pin);
        if (thirdPinState === "broken") return rejected("identity_changed");
        if (thirdPinState !== "ok") return rejected("identity_unverified");
        const thirdPin = thirdPinLookup.pin as LinkBindingIdentitySnapshot;
        if (thirdPin.fingerprint !== pinned.fingerprint) {
          await quarantineBinding(sessionUid, thirdBinding.generation, "IDENTITY_CHANGED");
          return rejected("identity_changed");
        }
        if (drivers.get(key) !== entry || !entry.registered || entry.retired) {
          const currentAfterSwap = await readCurrentFingerprint(scope);
          if (currentAfterSwap !== null && currentAfterSwap !== thirdPin.fingerprint) {
            await quarantineBinding(sessionUid, thirdBinding.generation, "IDENTITY_CHANGED");
            return rejected("identity_changed");
          }
          return rejected("driver_unavailable");
        }
        if (isAborted(signal)) return rejected("aborted");

        // Identity is read once more, then the final binding/pin/driver checks are synchronous
        // immediately before dispatch so a replaced registered driver or a newer generation
        // cannot be entered between the check and service.sendTurn.
        const latestFingerprint = await readCurrentFingerprint(scope);
        const finalBindingLookup = readBindingSync(sessionUid);
        if (finalBindingLookup === undefined || !finalBindingLookup.ok) return rejected("binding_lookup_failed");
        const finalReason = checkBindingForSend(finalBindingLookup.binding, mode, generation);
        if (finalReason !== null) return rejected(finalReason);
        const finalBinding = finalBindingLookup.binding as RuntimeBinding;
        if (scopeKey(scopeOfBinding(finalBinding)) !== key) return rejected("generation_mismatch");
        const finalPinLookup = readBindingPinSync(sessionUid);
        if (finalPinLookup === undefined || !finalPinLookup.ok) return rejected("identity_unverified");
        const finalPinState = pinState(finalPinLookup.pin);
        if (finalPinState === "broken") return rejected("identity_changed");
        if (finalPinState !== "ok") return rejected("identity_unverified");
        const finalPin = finalPinLookup.pin as LinkBindingIdentitySnapshot;
        if (finalPin.fingerprint !== pinned.fingerprint) {
          await quarantineBinding(sessionUid, finalBinding.generation, "IDENTITY_CHANGED");
          return rejected("identity_changed");
        }
        if (latestFingerprint === null) return rejected("identity_unverified");
        if (latestFingerprint !== finalPin.fingerprint) {
          if (entry.fingerprint === finalPin.fingerprint) await evictIfOwned(key, entry);
          await quarantineBinding(sessionUid, finalBinding.generation, "IDENTITY_CHANGED");
          return rejected("identity_changed");
        }
        if (entry.fingerprint !== finalPin.fingerprint) {
          await evictIfOwned(key, entry);
          return rejected("driver_unavailable");
        }
        if (drivers.get(key) !== entry || !entry.registered || entry.retired) {
          return rejected("driver_unavailable");
        }
        if (isAborted(signal)) return rejected("aborted");

        let rawResult: unknown;
        try {
          rawResult = await service.sendTurn({
            sessionUid,
            requestId,
            text,
            expectedGeneration: generation,
            notes,
            signal,
          });
        } catch (error) {
          const code = reasonOfFailure(error);
          // Core throws INVALID_INPUT for bad/oversized input before any claim/dispatch.
          if (code === "INVALID_INPUT" || code === "INVALID") return rejected(code);
          // A thrown call may still have been in flight. If the program/configuration-domain summary changed around it,
          // retire only the exact generation this request actually owns (the input generation;
          // no receipt is available to prove any later generation belongs to this request).
          try {
            const thrownLookup = await tryGetBinding(sessionUid);
            if (thrownLookup.ok && thrownLookup.binding !== null && !isInactiveBinding(thrownLookup.binding)) {
              const thrownBinding = thrownLookup.binding;
              const inputOwned = thrownBinding.sessionUid === sessionUid
                && thrownBinding.mode === mode
                && thrownBinding.generation === generation
                && scopeKey(scopeOfBinding(thrownBinding)) === key;
              if (inputOwned) {
                const thrownPin = await readBindingPin(sessionUid);
                const live = await readCurrentFingerprint(scope);
                // An async wait may have moved the binding; only CAS the still-owned input generation.
                const stillOwned = postOwnershipSync(sessionUid, mode, scope, generation);
                if (stillOwned.kind === "owned") {
                  const state: PinState = thrownPin.ok ? pinState(thrownPin.pin) : "missing";
                  const pinChanged = thrownPin.ok && thrownPin.pin !== null
                    && thrownPin.pin.fingerprint !== finalPin.fingerprint;
                  if (
                    state === "broken"
                    || pinChanged
                    || (live !== null && live !== finalPin.fingerprint)
                  ) {
                    await quarantineBinding(sessionUid, generation, "IDENTITY_CHANGED");
                  }
                }
              }
            }
          } catch {
            /* the caller still receives conservative uncertainty */
          }
          // Any other exception leaves delivery unknown; never claim completion and never retry.
          if (commandSendMeta !== null) hardLockCommandGeneration(sessionUid, generation);
          return { status: "uncertain", reason: code };
        }
        const receipt = sanitizeLinkResult(rawResult);
        let receiptGeneration = generation;
        if (isRecord(rawResult) && isSafeGeneration(rawResult.generation) && rawResult.generation >= 1) {
          receiptGeneration = rawResult.generation;
        }
        const postLookup = await tryGetBinding(sessionUid);
        let postFailure: string | null = null;
        let postChanged = false;
        if (!postLookup.ok) {
          postFailure = "identity_unverified";
        } else if (postLookup.binding === null || isInactiveBinding(postLookup.binding)) {
          postFailure = "binding_changed";
        } else {
          const postBinding = postLookup.binding;
          const firstOwnership = postOwnershipSync(sessionUid, mode, scope, receiptGeneration);
          if (firstOwnership.kind === "lost") {
            postFailure = firstOwnership.reason;
          } else if (
            postBinding.sessionUid !== sessionUid
            || postBinding.mode !== mode
            || scopeKey(scopeOfBinding(postBinding)) !== key
          ) {
            postFailure = "binding_changed";
          } else {
            const postPinLookup = await readBindingPin(sessionUid);
            const ownershipAfterPin = postOwnershipSync(sessionUid, mode, scope, receiptGeneration);
            if (ownershipAfterPin.kind === "lost") {
              postFailure = ownershipAfterPin.reason;
            } else if (!postPinLookup.ok) {
              postFailure = "identity_unverified";
            } else {
              const state = pinState(postPinLookup.pin);
              if (state === "broken") {
                postFailure = "identity_changed";
                postChanged = true;
              } else if (state !== "ok") {
                postFailure = "identity_unverified";
              } else if (postPinLookup.pin!.fingerprint !== finalPin.fingerprint) {
                postFailure = "identity_changed";
                postChanged = true;
              } else {
                const live = await readCurrentFingerprint(scope);
                const ownershipAfterLive = postOwnershipSync(sessionUid, mode, scope, receiptGeneration);
                if (ownershipAfterLive.kind === "lost") {
                  postFailure = ownershipAfterLive.reason;
                } else if (live === null) {
                  postFailure = "identity_unverified";
                } else if (live !== finalPin.fingerprint) {
                  postFailure = "identity_changed";
                  postChanged = true;
                }
              }
            }
          }
        }
        if (postFailure !== null) {
          if (postChanged) {
            // Quarantine CAS uses only the request's own settlement generation, never a late-read one.
            await quarantineBinding(sessionUid, receiptGeneration, "IDENTITY_CHANGED");
          }
          if (receipt.status === "rejected") {
            finalResult = attachSettlementGeneration(
              { status: "rejected", ...(receipt.reason !== undefined ? { reason: receipt.reason } : {}) },
              receiptGeneration,
            );
          } else if (receipt.status === "uncertain") {
            finalResult = attachSettlementGeneration(
              { status: "uncertain", reason: receipt.reason ?? postFailure },
              receiptGeneration,
            );
          } else {
            finalResult = attachSettlementGeneration({ status: "uncertain", reason: postFailure }, receiptGeneration);
          }
        } else {
          finalResult = attachSettlementGeneration(receipt, receiptGeneration);
        }
      } finally {
        await lease.release();
      }
      if (finalResult !== null) {
        // Last synchronous ownership check after every async post-check and the lease wait.
        const settledGeneration = finalResult.generation ?? generation;
        const finalFailure = finalOwnershipFailureSync(sessionUid, mode, scope, settledGeneration, pinned.fingerprint);
        if (finalFailure !== null) {
          if (finalResult.status === "completed" || finalResult.status === "accepted") {
            finalResult = attachSettlementGeneration({ status: "uncertain", reason: finalFailure }, settledGeneration);
          } else if (finalResult.status === "uncertain") {
            finalResult = attachSettlementGeneration(
              { status: "uncertain", reason: finalResult.reason ?? finalFailure },
              settledGeneration,
            );
          } else {
            finalResult = attachSettlementGeneration(
              { status: "rejected", reason: finalResult.reason ?? finalFailure },
              settledGeneration,
            );
          }
        }
        if (commandSendMeta !== null) {
          const settled = finalResult.generation ?? generation;
          if (finalResult.status === "uncertain") {
            const stored = commandStoreRequestStatus(requestId);
            if (stored === "uncertain") noteCommandSoftLock(sessionUid, settled);
            else hardLockCommandGeneration(sessionUid, settled);
          } else if (
            isAborted(signal)
            && (finalResult.status === "completed" || finalResult.status === "accepted")
          ) {
            hardLockCommandGeneration(sessionUid, settled);
          }
        }
        return finalResult;
      }
      return rejected("binding_lookup_failed");
    });
  }

  function checkBindingForSend(binding: RuntimeBinding | null, mode: LinkSendMode, generation: number): string | null {
    if (!binding) return "not_bound";
    if (binding.generation !== generation) return "generation_mismatch";
    if (binding.mode === "self" || binding.mode !== mode) return "mode_mismatch";
    if (!isActiveBinding(binding)) return "binding_inactive";
    if (binding.createUnknown) return "create_unknown";
    return null;
  }

  type SettledLinkResult = LinkResult & { readonly generation?: number };

  /** Attach the trusted settlement generation without adding a public-wire enumerable field. */
  function attachSettlementGeneration(result: LinkResult, generation: number): SettledLinkResult {
    Object.defineProperty(result, "generation", {
      value: generation,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    return result as SettledLinkResult;
  }

  /** Synchronous ownership check against the exact receipt/settlement generation.
   *  Returns a stale/binding-changed reason without touching any newer pin or binding row. */
  function postOwnershipSync(
    sessionUid: string,
    mode: LinkSendMode,
    scope: LinkScope,
    generation: number,
  ): { kind: "owned" } | { kind: "lost"; reason: "stale_result" | "binding_changed" } {
    const looked = readBindingSync(sessionUid);
    if (looked === undefined || !looked.ok) return { kind: "lost", reason: "binding_changed" };
    const binding = looked.binding;
    if (binding === null || isInactiveBinding(binding)) return { kind: "lost", reason: "binding_changed" };
    if (
      binding.sessionUid !== sessionUid
      || binding.mode !== mode
      || scopeKey(scopeOfBinding(binding)) !== scopeKey(scope)
    ) return { kind: "lost", reason: "binding_changed" };
    if (binding.generation !== generation) return { kind: "lost", reason: "stale_result" };
    return { kind: "owned" };
  }

  /** Final synchronous ownership/pin re-check performed after the last async post check and
   *  after the driver lease wait; any mismatch discards the reply before it can be relayed. */
  function finalOwnershipFailureSync(
    sessionUid: string,
    mode: LinkSendMode,
    scope: LinkScope,
    generation: number,
    expectedFingerprint: string,
  ): "stale_result" | "binding_changed" | null {
    const owned = postOwnershipSync(sessionUid, mode, scope, generation);
    if (owned.kind === "lost") return owned.reason;
    const pinLookup = readBindingPinSync(sessionUid);
    if (
      pinLookup === undefined
      || !pinLookup.ok
      || pinLookup.pin === null
      || pinLookup.pin.broken
      || pinLookup.pin.fingerprint !== expectedFingerprint
    ) return "binding_changed";
    return null;
  }

  async function resolveAppScope(
    deviceId: string,
    app: LinkApp,
    sessionUid: string,
  ): Promise<{
    scope: LinkScope;
    fingerprint?: string;
    bound?: { generation: number; pin: LinkBindingIdentitySnapshot };
  } | null> {
    const binding = await getBindingStrict(sessionUid);
    if (binding && !isInactiveBinding(binding) && binding.deviceId === deviceId && binding.app === app) {
      const scope = scopeOfBinding(binding);
      const pinLookup = await readBindingPin(sessionUid);
      if (!pinLookup.ok || pinLookup.pin === null) {
        throw new AgentLinkRuntimeError("UNAVAILABLE", "原绑定缺少程序/配置域摘要；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定后再读取。");
      }
      if (pinLookup.pin.broken) {
        throw new AgentLinkRuntimeError("MISMATCH", "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。");
      }
      const current = await readCurrentFingerprint(scope);
      if (current === null) {
        throw new AgentLinkRuntimeError("UNAVAILABLE", "暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停读取。");
      }
      if (current !== pinLookup.pin.fingerprint) {
        await quarantineBinding(sessionUid, binding.generation, "IDENTITY_CHANGED");
        throw new AgentLinkRuntimeError("MISMATCH", "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。");
      }
      return {
        scope,
        fingerprint: pinLookup.pin.fingerprint,
        bound: { generation: binding.generation, pin: pinLookup.pin },
      };
    }
    let verified: VerifiedScopeState | null;
    if (deviceId === "local") {
      const workspace = await canonicalSessionWorkspace(sessionUid);
      ensureOpen();
      verified = workspace === null ? null : verifiedForWorkspace(deviceId, app, workspace);
    } else {
      verified = verifiedFor(deviceId, app);
    }
    if (verified) {
      if (typeof runtimePorts.isVerifiedStillValid === "function") {
        let stillValid = false;
        try {
          stillValid = (await runtimePorts.isVerifiedStillValid(verified.scope, verified.fingerprint)) === true;
        } catch {
          stillValid = false;
        }
        if (!stillValid) {
          deleteVerifiedState(scopeKey(verified.scope), true);
          return null;
        }
      }
      return { scope: verified.scope, fingerprint: verified.fingerprint };
    }
    return null;
  }

  /** Read-path fence for a pinned binding: generation, persisted pin, live program/configuration-domain summary and the
   *  exact driver entry must all still match before results are handed on. */
  async function boundIdentityGuard(
    sessionUid: string,
    expectedGeneration: number,
    expectedPin: LinkBindingIdentitySnapshot,
    scope: LinkScope,
    key: string,
    entry: DriverEntry,
  ): Promise<{ code: string; message: string } | null> {
    const binding = await getBindingStrict(sessionUid);
    if (!binding || isInactiveBinding(binding) || binding.generation !== expectedGeneration) {
      return { code: "STALE_BINDING", message: "读取代次已变化，已丢弃结果。" };
    }
    if (scopeKey(scopeOfBinding(binding)) !== key) {
      return { code: "STALE_BINDING", message: "读取范围已变化，已丢弃结果。" };
    }
    const pinLookup = await readBindingPin(sessionUid);
    if (!pinLookup.ok || pinLookup.pin === null) {
      return { code: "UNAVAILABLE", message: "无法核实原绑定的程序/配置域摘要，已丢弃结果；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定。" };
    }
    if (
      pinLookup.pin.broken
      || pinLookup.pin.fingerprint !== expectedPin.fingerprint
    ) {
      return { code: "MISMATCH", message: "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。" };
    }
    const live = await readCurrentFingerprint(scope);
    if (live === null) return { code: "UNAVAILABLE", message: "暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停读取。" };
    if (live !== expectedPin.fingerprint) {
      await quarantineBinding(sessionUid, expectedGeneration, "IDENTITY_CHANGED");
      return { code: "MISMATCH", message: "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。" };
    }
    if (drivers.get(key) !== entry || !entry.registered || entry.retired || entry.fingerprint !== expectedPin.fingerprint) {
      return { code: "UNAVAILABLE", message: "可信驱动已被替换，已丢弃结果。" };
    }
    return null;
  }

  /* --------------------------------- public handle ------------------------------------- */

  const handle: AgentLinkRouteHandle = {
    async catalog(input: LinkDeviceCatalogInput): Promise<LinkCatalogResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "catalog 请求");
      const deviceId = requireNonEmptyString(raw.deviceId, "deviceId");
      let sessionUid: string | undefined;
      if (raw.sessionUid !== undefined) sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      return buildCatalog(deviceId, sessionUid);
    },

    probe: runProbe,

    async binding(input: { sessionUid: string }): Promise<LinkBindingResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "binding 请求");
      const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      const binding = await getBindingStrict(sessionUid);
      ensureOpen();
      // `unbound` is the version-increment tombstone: to callers it means "no external binding".
      return { binding: binding === null || binding.status === "unbound" ? null : publicBinding(binding) };
    },

    async targets(input: LinkTargetsInput): Promise<LinkTargetsResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "targets 请求");
      const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      const deviceId = requireNonEmptyString(raw.deviceId, "deviceId");
      const app = raw.app;
      if (!isLinkApp(app)) throw new AgentLinkRuntimeError("INVALID_INPUT", "app 不在受支持的应用列表内。");
      if (typeof raw.query !== "string") throw new AgentLinkRuntimeError("INVALID_INPUT", "query 必须是字符串。");
      const host = await getHostSessionStrict(sessionUid);
      if (!host) throw new AgentLinkRuntimeError("INVALID_INPUT", "源会话不存在，无法列出目标。");

      if (deviceId !== "local" && remoteBridgeFor(deviceId) !== null) {
        const devices = await loadDevices();
        const device = devices.find((item) => item.deviceId === deviceId);
        if (!device) throw new AgentLinkRuntimeError("INVALID_INPUT", "未知设备，无法列出目标。");
        const state = device.onlineState ?? (device.online ? "online" : "offline");
        if (state === "offline") throw new AgentLinkRuntimeError("OFFLINE", "设备当前离线，无法列出目标。");
      }

      const resolved = await resolveAppScope(deviceId, app, sessionUid);
      if (!resolved) {
        const targetBridge = remoteBridgeFor(deviceId);
        if (deviceId !== "local" && !targetBridge) {
          throw new AgentLinkRuntimeError("UNSUPPORTED", "未接通跨设备驱动，暂时无法列出该设备上的目标。");
        }
        if (deviceId !== "local") {
          throw new AgentLinkRuntimeError("UNAVAILABLE", "尚未核验该远端应用，请先探测。");
        }
        throw new AgentLinkRuntimeError("UNAVAILABLE", "尚未核验该应用，请先探测应用位置。");
      }
      const scope = resolved.scope;
      const key = scopeKey(scope);
      const lease = await acquireDriverLease(scope, resolved.fingerprint !== undefined ? { expectedFingerprint: resolved.fingerprint } : {});
      if (!lease) {
        const targetBridge = remoteBridgeFor(deviceId);
        if (deviceId !== "local" && targetBridge) {
          throw new AgentLinkRuntimeError("UNAVAILABLE", "无法为已核验的远端应用建立可信驱动。");
        }
        throw new AgentLinkRuntimeError(
          deviceId === "local" ? "UNAVAILABLE" : "UNSUPPORTED",
          deviceId === "local" ? "无法为已核验的应用建立可信驱动。" : "未接通跨设备驱动，暂时无法列出该设备上的目标。",
        );
      }
      const entry = lease.entry;
      let rawList: unknown;
      try {
        if (resolved.bound !== undefined) {
          const guard = await boundIdentityGuard(sessionUid, resolved.bound.generation, resolved.bound.pin, scope, key, entry);
          if (guard !== null) throw new AgentLinkRuntimeError(guard.code, guard.message);
        }
        rawList = await entry.driver.list(raw.query);
        if (resolved.bound !== undefined) {
          const guard = await boundIdentityGuard(sessionUid, resolved.bound.generation, resolved.bound.pin, scope, key, entry);
          if (guard !== null) throw new AgentLinkRuntimeError(guard.code, guard.message);
        }
      } catch (error) {
        // A throwing driver yields an error, never a fabricated complete list.
        throw runtimeErrorFrom(error, "UNAVAILABLE");
      } finally {
        await lease.release();
      }
      if (!isRecord(rawList) || !Array.isArray(rawList.targets)) {
        throw new AgentLinkRuntimeError("UNKNOWN", "驱动返回的目标列表格式无效。");
      }
      let complete = rawList.complete === true;
      const targets: LinkTarget[] = [];
      for (const item of rawList.targets) {
        const target = sanitizeTarget(item);
        // Only results whose scope is exactly the verified scope may be handed on.
        if (!target || !scopeEquals(target, scope)) {
          complete = false;
          continue;
        }
        targets.push(target);
      }
      return { targets, complete };
    },

    bind: bindRequest,

    async unbind(input: LinkGenerationInput): Promise<LinkBindingResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "unbind 请求");
      const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      const expectedGeneration = parseOptionalGeneration(raw.expectedGeneration);
      return unbindAndReturn(sessionUid, expectedGeneration);
    },

    async clear(input: LinkGenerationInput): Promise<LinkBindingResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "clear 请求");
      const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      const expectedGeneration = parseOptionalGeneration(raw.expectedGeneration);
      return clearAndRead(sessionUid, expectedGeneration);
    },

    async observe(input: LinkGenerationInput): Promise<LinkObserveResponse> {
      ensureOpen();
      const raw = requireInputObject(input, "observe 请求");
      const sessionUid = requireNonEmptyString(raw.sessionUid, "sessionUid");
      const expectedGeneration = parseOptionalGeneration(raw.expectedGeneration);
      const binding = await getBindingStrict(sessionUid);
      let lease: DriverLease | null = null;
      let observed: AgentLinkObserveResult;
      let observedGeneration: number | null = null;
      let pinned: LinkBindingIdentitySnapshot | null = null;
      let scope: LinkScope | null = null;
      let key: string | null = null;
      try {
        if (binding && !isInactiveBinding(binding) && binding.mode !== "self") {
          if (binding.nativeId === null) {
            throw new AgentLinkRuntimeError("NO_TARGET", "尚未创建原端会话，暂不能读取原会话近况。");
          }
          if (binding.deviceId !== "local" && !remoteBridgeFor(binding.deviceId)) {
            throw new AgentLinkRuntimeError("UNSUPPORTED", "未接通跨设备驱动，暂时无法读取该设备上的目标。");
          }
          const pinLookup = await readBindingPin(sessionUid);
          if (!pinLookup.ok || pinLookup.pin === null) {
            throw new AgentLinkRuntimeError("UNAVAILABLE", "原绑定缺少程序/配置域摘要；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定后再读取。");
          }
          if (pinLookup.pin.broken) {
            throw new AgentLinkRuntimeError("MISMATCH", "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。");
          }
          pinned = pinLookup.pin;
          observedGeneration = binding.generation;
          scope = scopeOfBinding(binding);
          key = scopeKey(scope);
          if (binding.deviceId !== "local") {
            const devices = await loadDevices();
            const device = devices.find((item) => item.deviceId === binding.deviceId);
            const state = device?.onlineState ?? (device?.online ? "online" : "offline");
            if (!device || state === "offline") {
              throw new AgentLinkRuntimeError("OFFLINE", "目标设备当前离线，无法读取原会话近况。");
            }
            if (!verifiedScopes.has(key)) {
              throw new AgentLinkRuntimeError("UNAVAILABLE", "尚未核验该远端应用，请先探测。");
            }
          }
          const before = await readCurrentFingerprint(scope);
          if (before === null) {
            throw new AgentLinkRuntimeError("UNAVAILABLE", "暂时无法复核程序/配置域摘要，无法判断官方账号是否变化，已暂停读取。");
          }
          if (before !== pinned.fingerprint) {
            await quarantineBinding(sessionUid, observedGeneration, "IDENTITY_CHANGED");
            throw new AgentLinkRuntimeError("MISMATCH", "原绑定的程序/配置域摘要已变化（不等于换号；官方账号是否变化可能无法自动判断）；不会自动重绑/重建，请重新探测并人工确认账号后重新绑定，再继续。");
          }
          lease = await acquireDriverLease(scope, { expectedFingerprint: pinned.fingerprint });
          if (!lease) {
            throw new AgentLinkRuntimeError(
              "UNAVAILABLE",
              binding.deviceId === "local" ? "无法为已核验的应用建立可信驱动。" : "无法为已核验的远端应用建立可信驱动。",
            );
          }
          const entry = lease.entry;
          const beforeGuard = await boundIdentityGuard(sessionUid, observedGeneration, pinned, scope, key, entry);
          if (beforeGuard !== null) throw new AgentLinkRuntimeError(beforeGuard.code, beforeGuard.message);
          observed = await service.observe(
            sessionUid,
            expectedGeneration !== undefined ? expectedGeneration : observedGeneration,
          );
          const afterGuard = await boundIdentityGuard(sessionUid, observedGeneration, pinned, scope, key, entry);
          if (afterGuard !== null) throw new AgentLinkRuntimeError(afterGuard.code, afterGuard.message);
        } else {
          observed = await service.observe(sessionUid, expectedGeneration);
        }
      } catch (error) {
        throw runtimeErrorFrom(error, "UNKNOWN");
      } finally {
        if (lease) await lease.release();
      }
      const parsed = parseObserveResult(observed);
      if (!parsed.ok) throw new AgentLinkRuntimeError(parsed.code, parsed.message);
      return { turns: parsed.turns };
    },
  };

  /* --------------------------------- send & resolve ------------------------------------ */

  function resolveSendBinding(hostSessionId: string): LinkSendBindingResolution {
    if (closed || typeof hostSessionId !== "string" || hostSessionId.length === 0) return null;
    const unavailable: LinkSendBindingUnavailable = { unavailable: true };
    let sessionUidRaw: unknown;
    try {
      sessionUidRaw = runtimePorts.resolveSessionUid(hostSessionId);
    } catch {
      return unavailable;
    }
    if (consumeUnusableThenable(sessionUidRaw)) return unavailable;
    if (sessionUidRaw === null) return null;
    if (typeof sessionUidRaw !== "string" || sessionUidRaw.length === 0) return unavailable;
    const sessionUid = sessionUidRaw;
    let rawBinding: unknown;
    try {
      rawBinding = service.getBinding(sessionUid);
    } catch {
      return unavailable;
    }
    // Core getBinding is synchronous; an async adapter cannot be resolved on the sync
    // relay/command resolve path. Observe its rejection and report unavailable, never
    // "no binding", while waitable async paths keep awaiting normally.
    if (consumeUnusableThenable(rawBinding)) return unavailable;
    if (rawBinding === null) return null;
    let binding: RuntimeBinding | null;
    try {
      binding = sanitizeBinding(rawBinding);
    } catch {
      return unavailable;
    }
    if (!binding) return unavailable;
    if (binding.sessionUid !== sessionUid) return unavailable;
    if (binding.generation < 1) {
      // A stored zero-generation binding is an empty/invalid placeholder, never a confirmed
      // "no route". This does not change expectedGeneration=0 for legitimate first binds.
      return unavailable;
    }
    if (isInactiveBinding(binding) || binding.mode === "self") {
      // Deterministic non-direct/self/inactive tombstones are genuinely "no route".
      return null;
    }
    if (binding.mode !== "direct" && binding.mode !== "command") return unavailable;
    // Route classification only: a persisted active direct/command binding must not fall back
    // to native inference because a cold-start driver or live identity read is temporarily
    // unavailable. sendForMode performs the full identity gate and fails closed (or mounts
    // the driver from the persisted pin); resolve itself never creates a driver or calls out.
    const summary: LinkSendBindingSummary = { sessionUid, generation: binding.generation, mode: binding.mode };
    const meta: Record<string, unknown> = { identity: commandBindingIdentityState(sessionUid, binding) };
    if (binding.mode === "command") {
      meta.verifyIdentity = () => verifyCommandBindingIdentity(sessionUid, binding);
    }
    Object.defineProperty(summary, COMMAND_BINDING_META, {
      value: Object.freeze(meta),
      enumerable: false,
      configurable: false,
      writable: false,
    });
    if (binding.mode === "direct") {
      const boundGeneration = binding.generation;
      let baseline: string | null = null;
      let state: DeliveryEligibility;
      if (binding.status === "mismatch" || binding.createUnknown) {
        state = "changed";
      } else {
        const pinLookup = readBindingPinSync(sessionUid);
        if (pinLookup === undefined || !pinLookup.ok || pinLookup.pin === null) {
          state = "unverified";
        } else if (pinLookup.pin.broken) {
          state = "changed";
        } else {
          baseline = pinLookup.pin.fingerprint;
          state = "ok";
        }
      }
      const deliveryMeta: AgentLinkDeliveryBindingMeta = Object.freeze({
        state,
        verify: () => directDeliveryEligibility(sessionUid, boundGeneration, baseline),
      });
      Object.defineProperty(summary, DELIVERY_BINDING_META, {
        value: deliveryMeta,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    }
    return summary;
  }

  async function sendForMode(mode: LinkSendMode, input: LinkSendInput): Promise<LinkResult> {
    try {
      if (closed) return { status: "rejected", reason: "closed" };
      if (mode !== "direct" && mode !== "command") return { status: "rejected", reason: "invalid_input" };
      return await sendForModeInternal(mode, input);
    } catch (error) {
      const inputRecord = isRecord(input) ? input : null;
      if (mode === "command" && inputRecord !== null && readCommandSendMeta(inputRecord) !== null) {
        const uid = inputRecord.sessionUid;
        const generation = inputRecord.generation;
        if (typeof uid === "string" && uid.length > 0 && isSafeGeneration(generation) && generation >= 1) {
          hardLockCommandGeneration(uid, generation);
        }
      }
      // Unexpected runtime failure during gated send: delivery state is unknown, never "completed".
      return { status: "uncertain", reason: reasonOfFailure(error) };
    }
  }

  async function forwardSummary(sessionUid: string): Promise<LinkForwardSummary | null> {
    ensureOpen();
    const raw = requireInputObject({ sessionUid }, "forwardSummary 请求");
    const uid = requireNonEmptyString(raw.sessionUid, "sessionUid");
    const binding = await getBindingStrict(uid);
    if (!binding || binding.mode === "self" || isInactiveBinding(binding)) return null;
    const pinLookup = await readBindingPin(uid);
    if (!pinLookup.ok || pinLookup.pin === null || pinLookup.pin.broken) return null;
    const live = await readCurrentFingerprint(scopeOfBinding(binding));
    if (live === null) return null;
    if (live !== pinLookup.pin.fingerprint) {
      await quarantineBinding(uid, binding.generation, "IDENTITY_CHANGED");
      return null;
    }
    return {
      app: binding.app,
      mode: binding.mode,
      generation: binding.generation,
      title: binding.title,
      deviceId: binding.deviceId,
    };
  }

  /* --------------------------------- close / dispose ----------------------------------- */

  function closeRuntime(): Promise<void> {
    if (closing !== null) return closing;
    closed = true;
    closing = (async () => {
      // Let short driver/send lock critical sections settle first. New operations and leases
      // are rejected by `closed`; operations already holding a lease are drained below.
      await Promise.allSettled([...lockTails.values()]);
      const errors: unknown[] = [];
      const entries = [...liveEntries];
      // Wait for every in-flight lease before retiring/closing its driver. Live entries stay
      // registered and unretired while their lease runs, so an in-flight observe/list/bind can
      // finish safely and is never interrupted by an early driver.close().
      const drains: Promise<void>[] = [];
      for (const entry of entries) {
        if (entry.activeLeases > 0) {
          drains.push(new Promise<void>((resolve) => entry.drainWaiters.push(resolve)));
        }
      }
      await Promise.all(drains);
      // No new lease/entry can be created after closed=true. Retire and close each exact
      // driver instance once; failures are collected instead of being swallowed.
      for (const entry of entries) {
        if (entry.registered) {
          try {
            await service.unregisterDriver(entry.scope);
          } catch (error) {
            errors.push(error);
          }
          entry.registered = false;
        }
        entry.retired = true;
        const key = scopeKey(entry.scope);
        if (drivers.get(key) === entry) drivers.delete(key);
        try {
          await closeRetiredDriver(entry, false);
        } catch (error) {
          errors.push(error);
        }
      }
      // Defensive sweep for any entry created while the lock tails were draining: it must also
      // be closed exactly once (closeDriverEntryOnce shares the same promise).
      for (const entry of [...liveEntries]) {
        entry.retired = true;
        const key = scopeKey(entry.scope);
        if (drivers.get(key) === entry) drivers.delete(key);
        try {
          await closeRetiredDriver(entry, false);
        } catch (error) {
          errors.push(error);
        }
      }
      const pending = cleanups.splice(0).reverse();
      for (const cleanup of pending) {
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      verifiedScopes.clear();
      latestVerified.clear();
      probeFailures.clear();
      workspaceProbeFailures.clear();
      knownFingerprints.clear();
      const clearReader = (service as Partial<AgentLinkServiceLike>).setIdentityReader;
      if (typeof clearReader === "function") {
        try {
          clearReader.call(service, null);
        } catch {
          /* best-effort teardown */
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(errors, "Agent Link 运行时清理未全部完成。");
      }
    })();
    return closing;
  }

  function addCleanup(cleanup: LinkRuntimeCleanup): () => void {
    ensureOpen();
    if (typeof cleanup !== "function") throw new AgentLinkRuntimeError("INVALID_INPUT", "cleanup 必须是函数。");
    cleanups.push(cleanup);
    return () => {
      const index = cleanups.indexOf(cleanup);
      if (index >= 0) cleanups.splice(index, 1);
    };
  }

  return {
    handle,
    resolveSendBinding,
    sendForMode,
    forwardSummary,
    close: closeRuntime,
    dispose: closeRuntime,
    addCleanup,
    get closed(): boolean {
      return closed;
    },
  };
}
