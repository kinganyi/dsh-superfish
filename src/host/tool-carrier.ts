/**
 * SuperFish "tool carrier BOT" — phase-0 offline pure contract core.
 *
 * This module is a self-contained, in-memory state machine for the design in
 * `docs/superfish/TOOL-CARRIER-BOT.md`. It deliberately has NO production
 * integration: no BOT registry, no bot/session tables, no model/network/GUI,
 * no credential store, no memory store and no real tool implementations.
 *
 * Trust boundary (important when wiring this later):
 *  - `registerGrant`, `revokeGrant` and `issueOneTimeToken` model trusted-host
 *    fixture operations. A production host bridge must keep them on its side:
 *    the Companion must never be able to mint its own grant/token. `invoke`
 *    accepts only a call envelope that the host has already bound a token to.
 *  - `brokerBotId` in a call is the channel-authenticated carrier identity;
 *    this pure core cannot authenticate a transport. The host bridge must fill
 *    it from the trusted channel and never from Companion- or tool-provided text.
 *  - The carrier executes exactly one read-only tool per consumed token. It
 *    keeps no conversation/memory state: only grants, one-time-token receipts,
 *    used request ids and the append-only permission audit live in this object.
 *  - The core exposes no interface that writes Companion memory, confirmed
 *    memory, transcripts, growth records or any long-term agent memory.
 */
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Self-contained public types
// ---------------------------------------------------------------------------

/** Opaque caller identity of the Companion for one request. */
export interface CallerCompanionRef {
  readonly ownerId: string;
  readonly companionId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly requestId: string;
}

/**
 * Host-issued authority. The host fixture decides who gets a grant; this core
 * only snapshots it and enforces its tool list, scopes, revision and expiry.
 *
 * `oneTime: true` means the grant admits at most one consumed call in total
 * (tokens minted for it do not add extra uses). Time values are fixture-clock
 * milliseconds since the epoch, the same unit returned by the injected clock.
 */
export interface ToolGrant {
  readonly grantId: string;
  readonly ownerId: string;
  readonly brokerBotId: string;
  readonly tools: readonly string[];
  readonly scopes: readonly string[];
  readonly version: number;
  readonly expiresAt: number;
  readonly oneTime?: boolean;
}

export type ToolKind = "read" | "write" | "approval" | "publish" | "control";
export type ToolResultStatus = "success" | "denied" | "confirmation_required" | "error";

/** Manifest entry supplied by the host (or by an offline fixture). */
export interface ToolManifestEntry {
  readonly name: string;
  /** Authoritative risk class. Only `read` + `readOnly: true` is executable. */
  readonly kind: ToolKind;
  readonly readOnly: boolean;
  /** Exact scope tokens this tool accepts; wildcards are never interpreted. */
  readonly allowedScopes: readonly string[];
  /** Field-name allowlist applied to every object inside tool `data`. */
  readonly resultFields: readonly string[];
  /** Max JSON characters of evidence.data (default 2048, 128..16384). */
  readonly maxResultChars?: number;
  /** Max characters of evidence.summary (default 512, 32..16384). */
  readonly maxSummaryChars?: number;
  /** Max array items kept in evidence.data (default 32, 1..128). */
  readonly maxResultItems?: number;
}

/**
 * Calling envelope accepted by `invoke`. Extra top-level fields are rejected so
 * callers cannot smuggle transcript/history/memory fields into the carrier.
 */
export interface ToolCall {
  readonly schemaVersion?: 1;
  readonly caller: CallerCompanionRef;
  readonly brokerBotId: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly tool: string;
  readonly scope: readonly string[];
  readonly arguments?: Readonly<Record<string, unknown>>;
  readonly purpose: string;
  readonly oneTimeToken: string;
  readonly expiresAt: number;
}

/** What the trusted host prepares before `issueOneTimeToken` attaches a token. */
export type PreparedToolCall = Omit<ToolCall, "oneTimeToken" | "expiresAt">;

/** Success evidence is always marked as untrusted tool data. */
export interface ToolEvidence {
  readonly trust: "untrusted";
  readonly untrusted: true;
  readonly sourceTool: string;
  readonly sourceRef: string;
  readonly summary: string;
  readonly data?: unknown;
  readonly truncated: boolean;
  readonly retrievedAt: number;
}

export interface SanitizedToolError {
  readonly code: ToolResultCode;
  readonly message: string;
}

/** Describes the write gate only; phase 0 has no confirmation channel/token. */
export interface ToolConfirmationRequest {
  readonly required: true;
  readonly channelAvailable: false;
  readonly tool: string;
  readonly toolKind: ToolKind;
  readonly scope: readonly string[];
  readonly argumentsDigest: string;
  readonly message: string;
}

/** Envelope returned for every `invoke`, including malformed input. */
export interface ToolResult {
  readonly schemaVersion: typeof TOOL_CARRIER_SCHEMA_VERSION;
  readonly requestId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly status: ToolResultStatus;
  readonly code: ToolResultCode;
  readonly message: string;
  /** Id of the append-only permission audit event for this call. */
  readonly permissionAuditId: string;
  /** Present only on `success`; bounded, allowlisted, marked untrusted. */
  readonly evidence?: ToolEvidence;
  /** Present only on `error`; fixed/redacted message, never a stack trace. */
  readonly error?: SanitizedToolError;
  /** Present only on write-class gates; there is no way to execute from it. */
  readonly confirmation?: ToolConfirmationRequest;
}

/** The only view of a call handed to the fake/real executor (no token). */
export interface SanitizedToolCall {
  readonly tool: string;
  readonly scope: readonly string[];
  readonly grantId: string;
  readonly grantVersion: number;
  readonly caller: CallerCompanionRef;
  readonly purpose: string;
}

/**
 * Minimal execution context. It contains only the validated, frozen arguments
 * and the caller ids/purpose — no history, transcript, persona, memory object,
 * token, grant internals or confirmation material.
 */
export interface SanitizedToolContext {
  readonly args: Readonly<Record<string, unknown>>;
  readonly caller: CallerCompanionRef;
  readonly purpose: string;
}

/** Raw output contract for an injected fake/real read-only executor. */
export interface ToolRawOutput {
  /** Real provenance reference supplied by the tool adapter (never invented here). */
  readonly sourceRef: string;
  readonly summary?: string;
  readonly data?: unknown;
}

export interface ToolExecutor {
  execute(
    call: SanitizedToolCall,
    context: SanitizedToolContext,
  ): Promise<ToolRawOutput> | ToolRawOutput;
}

/**
 * Append-only permission audit event. It records the real calling carrier
 * actor (`brokerBotId`), on behalf of the Companion/owner, plus grant revision,
 * tool, normalized scope, decision and fixture-clock time. It never stores the
 * one-time token, raw arguments, raw tool output or raw executor errors.
 */
export interface ToolAuditEvent {
  readonly auditId: string;
  readonly at: number;
  readonly actor: {
    readonly brokerBotId: string;
    readonly onBehalfOf: CallerCompanionRef;
  };
  readonly grantId: string;
  readonly grantVersion: number | null;
  readonly tool: string;
  readonly toolKind: ToolKind | null;
  readonly scope: readonly string[];
  readonly decision: ToolResultStatus;
  readonly code: ToolResultCode;
  readonly argumentsDigest: string | null;
}

// ---------------------------------------------------------------------------
// Stable result codes / limits
// ---------------------------------------------------------------------------

export const TOOL_CARRIER_SCHEMA_VERSION = 1 as const;

export const TOOL_RESULT_CODES = {
  OK: "OK",
  NEEDS_OWNER_CONFIRMATION: "NEEDS_OWNER_CONFIRMATION",
  INVALID_CALL: "INVALID_CALL",
  INVALID_CALLER: "INVALID_CALLER",
  INVALID_REQUEST: "INVALID_REQUEST",
  INVALID_SCOPE: "INVALID_SCOPE",
  INVALID_ARGUMENTS: "INVALID_ARGUMENTS",
  UNSUPPORTED_SCHEMA: "UNSUPPORTED_SCHEMA",
  UNKNOWN_TOOL: "UNKNOWN_TOOL",
  TOOL_NOT_READ_ONLY: "TOOL_NOT_READ_ONLY",
  GRANT_NOT_FOUND: "GRANT_NOT_FOUND",
  GRANT_REVOKED: "GRANT_REVOKED",
  GRANT_EXPIRED: "GRANT_EXPIRED",
  GRANT_VERSION_MISMATCH: "GRANT_VERSION_MISMATCH",
  GRANT_ONE_TIME_EXHAUSTED: "GRANT_ONE_TIME_EXHAUSTED",
  OWNER_MISMATCH: "OWNER_MISMATCH",
  BROKER_MISMATCH: "BROKER_MISMATCH",
  TOOL_NOT_GRANTED: "TOOL_NOT_GRANTED",
  SCOPE_NOT_GRANTED: "SCOPE_NOT_GRANTED",
  SCOPE_NOT_ALLOWED: "SCOPE_NOT_ALLOWED",
  TOKEN_UNKNOWN: "TOKEN_UNKNOWN",
  TOKEN_REPLAY: "TOKEN_REPLAY",
  TOKEN_EXPIRED: "TOKEN_EXPIRED",
  TOKEN_MISMATCH: "TOKEN_MISMATCH",
  REQUEST_REPLAY: "REQUEST_REPLAY",
  EXECUTION_FAILED: "EXECUTION_FAILED",
  INVALID_TOOL_RESULT: "INVALID_TOOL_RESULT",
  MISSING_SOURCE_REF: "MISSING_SOURCE_REF",
  INVALID_MANIFEST: "INVALID_MANIFEST",
  INVALID_GRANT: "INVALID_GRANT",
  GRANT_VERSION_CONFLICT: "GRANT_VERSION_CONFLICT",
  INVALID_EXECUTOR: "INVALID_EXECUTOR",
  INVALID_OPTIONS: "INVALID_OPTIONS",
  INVALID_HOST_TOKEN: "INVALID_HOST_TOKEN",
  INVALID_CLOCK: "INVALID_CLOCK",
} as const;

export type ToolResultCode = (typeof TOOL_RESULT_CODES)[keyof typeof TOOL_RESULT_CODES];

/** Fixed, non-secret messages. Invoke never echoes caller/executor message text. */
const RESULT_MESSAGES: Record<ToolResultCode, string> = {
  OK: "OK",
  NEEDS_OWNER_CONFIRMATION:
    "Write-class tools need owner confirmation; no confirmation channel exists in phase 0, so nothing was executed.",
  INVALID_CALL: "The tool call envelope is malformed.",
  INVALID_CALLER: "Caller identity fields must be bounded non-empty strings.",
  INVALID_REQUEST: "The tool request is malformed.",
  INVALID_SCOPE: "Scope must be a bounded array of exact non-wildcard scope tokens.",
  INVALID_ARGUMENTS: "Arguments must be bounded plain JSON data.",
  UNSUPPORTED_SCHEMA: "The call schema version is not supported.",
  UNKNOWN_TOOL: "The tool is not registered in the authoritative manifest.",
  TOOL_NOT_READ_ONLY: "The tool is not marked readOnly; refusing to execute it.",
  GRANT_NOT_FOUND: "No grant matches this authorization reference.",
  GRANT_REVOKED: "The grant has been revoked.",
  GRANT_EXPIRED: "The grant has expired.",
  GRANT_VERSION_MISMATCH: "The grant revision does not match the current revision.",
  GRANT_ONE_TIME_EXHAUSTED: "The one-time grant has already been used.",
  OWNER_MISMATCH: "The caller is not the owner bound to this grant.",
  BROKER_MISMATCH: "This carrier BOT is not the broker bound to the grant.",
  TOOL_NOT_GRANTED: "The tool is not included in the grant's tool allowlist.",
  SCOPE_NOT_GRANTED: "The requested scope exceeds the grant's scopes.",
  SCOPE_NOT_ALLOWED: "The requested scope is not allowed for this tool.",
  TOKEN_UNKNOWN: "The one-time token is not recognized.",
  TOKEN_REPLAY: "The one-time token has already been consumed.",
  TOKEN_EXPIRED: "The one-time token has expired.",
  TOKEN_MISMATCH: "The one-time token is bound to a different call.",
  REQUEST_REPLAY: "This requestId has already been used.",
  EXECUTION_FAILED: "Tool execution failed; details were redacted.",
  INVALID_TOOL_RESULT: "The tool returned a malformed or unsafe result.",
  MISSING_SOURCE_REF: "The tool result does not provide a valid sourceRef.",
  INVALID_MANIFEST: "The tool manifest is invalid.",
  INVALID_GRANT: "The grant registration is invalid.",
  GRANT_VERSION_CONFLICT: "A grant revision must use a strictly greater version.",
  INVALID_EXECUTOR: "The injected executor is invalid.",
  INVALID_OPTIONS: "Tool carrier options are invalid.",
  INVALID_HOST_TOKEN: "The host token factory returned an invalid or colliding token.",
  INVALID_CLOCK: "The fixture clock returned a non-finite time.",
};

/** Hard limits used by validation/sanitization (exported for fixtures/tests). */
export const TOOL_CARRIER_LIMITS = Object.freeze({
  maxCallerIdChars: 128,
  maxPurposeChars: 500,
  maxScopeItems: 32,
  maxScopeTokenChars: 128,
  maxGrantTools: 64,
  maxGrantScopes: 64,
  maxArgumentDepth: 6,
  maxArgumentNodes: 256,
  maxArgumentKeysPerObject: 64,
  maxArgumentStringChars: 4096,
  maxArgumentKeyChars: 64,
  maxArgumentChars: 16_384,
  maxResultStringCharsCap: 16_384,
  maxResultDepth: 8,
  maxResultNodes: 512,
  maxResultItemsCap: 128,
  maxResultKeysPerObject: 64,
  maxResultKeyChars: 64,
  maxSourceRefChars: 256,
});

const MAX_ID_CHARS = TOOL_CARRIER_LIMITS.maxCallerIdChars;
const MAX_TOKEN_CHARS = 256;
const MIN_RESULT_MAX_CHARS = 128;
const MAX_RESULT_MAX_CHARS = TOOL_CARRIER_LIMITS.maxResultStringCharsCap;
const DEFAULT_RESULT_MAX_CHARS = 2048;
const MIN_SUMMARY_MAX_CHARS = 32;
const DEFAULT_SUMMARY_MAX_CHARS = 512;
const DEFAULT_RESULT_MAX_ITEMS = 32;
const MAX_RESULT_MAX_ITEMS = TOOL_CARRIER_LIMITS.maxResultItemsCap;
const DEFAULT_TOKEN_TTL_MS = 60_000;
const MAX_TOKEN_TTL_MS = 3_600_000;

const TOOL_KINDS: readonly ToolKind[] = Object.freeze([
  "read",
  "write",
  "approval",
  "publish",
  "control",
]);
const BANNED_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s/;
const INVALID_AUDIT_VALUE = "(invalid)";
const CALL_KEYS = [
  "schemaVersion",
  "caller",
  "brokerBotId",
  "grantId",
  "grantVersion",
  "tool",
  "scope",
  "arguments",
  "purpose",
  "oneTimeToken",
  "expiresAt",
] as const;
const PREPARED_CALL_KEYS = [
  "schemaVersion",
  "caller",
  "brokerBotId",
  "grantId",
  "grantVersion",
  "tool",
  "scope",
  "arguments",
  "purpose",
] as const;
const CALLER_KEYS = ["ownerId", "companionId", "conversationId", "turnId", "requestId"] as const;
const GRANT_KEYS = [
  "grantId",
  "ownerId",
  "brokerBotId",
  "tools",
  "scopes",
  "version",
  "expiresAt",
  "oneTime",
] as const;
const MANIFEST_KEYS = [
  "name",
  "kind",
  "readOnly",
  "allowedScopes",
  "resultFields",
  "maxResultChars",
  "maxSummaryChars",
  "maxResultItems",
] as const;

type KeySet = ReadonlySet<string>;
const keySet = (keys: readonly string[]): KeySet => new Set(keys);
const CALL_KEY_SET = keySet(CALL_KEYS);
const PREPARED_CALL_KEY_SET = keySet(PREPARED_CALL_KEYS);
const CALLER_KEY_SET = keySet(CALLER_KEYS);
const GRANT_KEY_SET = keySet(GRANT_KEYS);
const MANIFEST_KEY_SET = keySet(MANIFEST_KEYS);

// ---------------------------------------------------------------------------
// Host-facing error (registration / token issuance misuse)
// ---------------------------------------------------------------------------

export class ToolCarrierError extends Error {
  readonly code: ToolResultCode;

  constructor(code: ToolResultCode, message: string) {
    super(message);
    this.name = "ToolCarrierError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Safe plain-data helpers (never invoke getters; reject polluted structures)
// ---------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isBoundedText(value: unknown, max: number): value is string {
  return (
    typeof value === "string"
    && value.length >= 1
    && value.length <= max
    && value.trim().length > 0
    && !CONTROL_CHARS.test(value)
  );
}

function isBoundedIdentifier(value: unknown, max: number): value is string {
  return isBoundedText(value, max) && !WHITESPACE.test(value);
}

function isScopeToken(value: unknown, max = TOOL_CARRIER_LIMITS.maxScopeTokenChars): value is string {
  return isBoundedIdentifier(value, max) && !/[*?]/.test(value);
}

function isResultFieldName(value: unknown): value is string {
  return (
    isBoundedIdentifier(value, TOOL_CARRIER_LIMITS.maxResultKeyChars)
    && !BANNED_KEYS.has(value)
  );
}

/**
 * Reads only own enumerable data properties from a plain object. Any symbol
 * key, accessor, non-enumerable field, non-plain prototype or unknown field is
 * rejected BEFORE any value is touched. Returns a shallow snapshot.
 */
function readStrictRecord(
  value: unknown,
  allowedKeys: KeySet,
  code: ToolResultCode,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new ToolCarrierError(code, `${label} must be a plain object.`);
  }
  let keys: Array<string | symbol>;
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    throw new ToolCarrierError(code, `${label} cannot be inspected.`);
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new ToolCarrierError(code, `${label} must not have symbol keys.`);
    }
    if (!allowedKeys.has(key)) {
      throw new ToolCarrierError(code, `${label} has an unknown field.`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new ToolCarrierError(code, `${label} cannot be inspected.`);
    }
    if (!desc || !("value" in desc) || !desc.enumerable) {
      throw new ToolCarrierError(code, `${label} must contain only enumerable data fields.`);
    }
    out[key] = desc.value;
  }
  return out;
}

function requireBoundedText(
  value: unknown,
  max: number,
  code: ToolResultCode,
  message: string,
): string {
  if (!isBoundedText(value, max)) throw new ToolCarrierError(code, message);
  return value;
}

function requireIdentifier(
  value: unknown,
  max: number,
  code: ToolResultCode,
  message: string,
): string {
  if (!isBoundedIdentifier(value, max)) throw new ToolCarrierError(code, message);
  return value;
}

/**
 * Descriptor-safe dense string-array snapshot for caller/manifest/grant data.
 * Rejects accessors, sparse arrays, extra own properties and subclass arrays.
 */
function readStringArray(
  value: unknown,
  options: {
    readonly maxItems: number;
    readonly minItems?: number;
    readonly code: ToolResultCode;
    readonly label: string;
    readonly validate: (item: unknown) => item is string;
    readonly rejectDuplicates?: boolean;
  },
): string[] {
  if (!Array.isArray(value)) {
    throw new ToolCarrierError(options.code, `${options.label} must be an array.`);
  }
  let proto: unknown;
  let keys: Array<string | symbol>;
  let lengthDesc: PropertyDescriptor | undefined;
  try {
    proto = Object.getPrototypeOf(value as object);
    keys = Reflect.ownKeys(value as object);
    lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
  } catch {
    throw new ToolCarrierError(options.code, `${options.label} cannot be inspected.`);
  }
  if (proto !== Array.prototype) {
    throw new ToolCarrierError(options.code, `${options.label} must be a plain array.`);
  }
  const length = lengthDesc && "value" in lengthDesc ? lengthDesc.value : undefined;
  if (
    typeof length !== "number"
    || !Number.isSafeInteger(length)
    || length < (options.minItems ?? 0)
    || length > options.maxItems
  ) {
    throw new ToolCarrierError(options.code, `${options.label} has an invalid length.`);
  }
  for (const key of keys) {
    if (key === "length") continue;
    if (typeof key !== "string") {
      throw new ToolCarrierError(options.code, `${options.label} must not have symbol keys.`);
    }
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) {
      throw new ToolCarrierError(options.code, `${options.label} must be a dense plain array.`);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < length; i += 1) {
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, String(i));
    } catch {
      throw new ToolCarrierError(options.code, `${options.label} cannot be inspected.`);
    }
    if (!desc || !("value" in desc) || !desc.enumerable) {
      throw new ToolCarrierError(options.code, `${options.label} must be a dense array of data fields.`);
    }
    const item = desc.value;
    if (!options.validate(item)) {
      throw new ToolCarrierError(options.code, `${options.label} contains an invalid item.`);
    }
    if (options.rejectDuplicates && seen.has(item)) {
      throw new ToolCarrierError(options.code, `${options.label} contains duplicate items.`);
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value as object)) {
      const desc = Object.getOwnPropertyDescriptor(value as object, key);
      if (desc && "value" in desc) deepFreeze(desc.value);
    }
    Object.freeze(value);
  }
  return value;
}

function sha256Digest(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

/** Deterministic JSON for owned, already-validated plain data (sorted keys). */
function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "boolean" || type === "number" || type === "string") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…".slice(0, Math.max(0, maxChars));
  return `${text.slice(0, maxChars - 1)}…`;
}

// ---------------------------------------------------------------------------
// Bounded, prototype-safe data cloning
// ---------------------------------------------------------------------------

interface CloneLimits {
  readonly code: ToolResultCode;
  readonly label: string;
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxKeys: number;
  readonly maxArrayItems: number;
  readonly maxStringChars: number;
  readonly maxKeyChars: number;
  readonly clipStrings: boolean;
  readonly truncateArrays: boolean;
  readonly allowedFields: KeySet | null;
}

interface CloneState {
  nodes: number;
  truncated: boolean;
}

const ARGUMENT_LIMITS: CloneLimits = Object.freeze({
  code: "INVALID_ARGUMENTS",
  label: "Arguments",
  maxDepth: TOOL_CARRIER_LIMITS.maxArgumentDepth,
  maxNodes: TOOL_CARRIER_LIMITS.maxArgumentNodes,
  maxKeys: TOOL_CARRIER_LIMITS.maxArgumentKeysPerObject,
  maxArrayItems: TOOL_CARRIER_LIMITS.maxArgumentNodes,
  maxStringChars: TOOL_CARRIER_LIMITS.maxArgumentStringChars,
  maxKeyChars: TOOL_CARRIER_LIMITS.maxArgumentKeyChars,
  clipStrings: false,
  truncateArrays: false,
  allowedFields: null,
});

/**
 * Deep-clones a value into frozen plain data. Own property descriptors are
 * inspected WITHOUT reading accessors, so a getter is never invoked. Custom
 * prototypes, symbols, sparse arrays, extra array props, cycles/depth bombs,
 * non-finite numbers, bigint/function/symbol values and prototype-polluting
 * keys are rejected. For results, strings/arrays are clipped and non-allowlisted
 * object fields are dropped without reading their values.
 */
function cloneData(
  value: unknown,
  limits: CloneLimits,
  state: CloneState,
  depth: number,
): unknown {
  state.nodes += 1;
  if (state.nodes > limits.maxNodes) {
    throw new ToolCarrierError(limits.code, `${limits.label} exceed the node limit.`);
  }
  if (depth > limits.maxDepth) {
    throw new ToolCarrierError(limits.code, `${limits.label} exceed the depth limit.`);
  }
  if (value === null) return null;
  const type = typeof value;
  if (type === "boolean") return value;
  if (type === "number") {
    if (!Number.isFinite(value as number)) {
      throw new ToolCarrierError(limits.code, `${limits.label} must contain finite numbers only.`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (type === "string") {
    const text = value as string;
    if (text.length > limits.maxStringChars) {
      if (!limits.clipStrings) {
        throw new ToolCarrierError(limits.code, `${limits.label} contain an overlong string.`);
      }
      state.truncated = true;
      return `${text.slice(0, Math.max(0, limits.maxStringChars - 1))}…`;
    }
    return text;
  }
  if (type !== "object") {
    throw new ToolCarrierError(limits.code, `${limits.label} must contain plain JSON data only.`);
  }

  if (Array.isArray(value)) {
    let proto: unknown;
    let keys: Array<string | symbol>;
    let lengthDesc: PropertyDescriptor | undefined;
    try {
      proto = Object.getPrototypeOf(value);
      keys = Reflect.ownKeys(value);
      lengthDesc = Object.getOwnPropertyDescriptor(value, "length");
    } catch {
      throw new ToolCarrierError(limits.code, `${limits.label} contain an uninspectable array.`);
    }
    if (proto !== Array.prototype) {
      throw new ToolCarrierError(limits.code, `${limits.label} contain a non-plain array.`);
    }
    const length = lengthDesc && "value" in lengthDesc ? lengthDesc.value : undefined;
    if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0) {
      throw new ToolCarrierError(limits.code, `${limits.label} contain an invalid array length.`);
    }
    let kept = length;
    if (length > limits.maxArrayItems) {
      if (!limits.truncateArrays) {
        throw new ToolCarrierError(limits.code, `${limits.label} contain an overlong array.`);
      }
      kept = limits.maxArrayItems;
      state.truncated = true;
    }
    for (const key of keys) {
      if (key === "length") continue;
      if (typeof key !== "string") {
        throw new ToolCarrierError(limits.code, `${limits.label} contain a symbol array key.`);
      }
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) {
        throw new ToolCarrierError(limits.code, `${limits.label} contain an array with extra properties.`);
      }
    }
    const out: unknown[] = [];
    for (let i = 0; i < kept; i += 1) {
      let desc: PropertyDescriptor | undefined;
      try {
        desc = Object.getOwnPropertyDescriptor(value, String(i));
      } catch {
        throw new ToolCarrierError(limits.code, `${limits.label} contain an uninspectable array.`);
      }
      if (!desc || !("value" in desc) || !desc.enumerable) {
        throw new ToolCarrierError(limits.code, `${limits.label} contain a sparse or accessor array.`);
      }
      out.push(cloneData(desc.value, limits, state, depth + 1));
    }
    return Object.freeze(out);
  }

  let proto: unknown;
  let keys: Array<string | symbol>;
  try {
    proto = Object.getPrototypeOf(value as object);
    keys = Reflect.ownKeys(value as object);
  } catch {
    throw new ToolCarrierError(limits.code, `${limits.label} contain an uninspectable object.`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new ToolCarrierError(limits.code, `${limits.label} contain an object with a custom prototype.`);
  }
  if (keys.length > limits.maxKeys) {
    throw new ToolCarrierError(limits.code, `${limits.label} contain an object with too many fields.`);
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (typeof key !== "string") {
      throw new ToolCarrierError(limits.code, `${limits.label} contain a symbol key.`);
    }
    if (limits.allowedFields !== null && !limits.allowedFields.has(key)) {
      continue; // Drop non-allowlisted fields without ever reading their value.
    }
    if (key.length < 1 || key.length > limits.maxKeyChars || BANNED_KEYS.has(key)) {
      throw new ToolCarrierError(limits.code, `${limits.label} contain a forbidden field name.`);
    }
    let desc: PropertyDescriptor | undefined;
    try {
      desc = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      throw new ToolCarrierError(limits.code, `${limits.label} contain an uninspectable object.`);
    }
    if (!desc || !("value" in desc) || !desc.enumerable) {
      throw new ToolCarrierError(limits.code, `${limits.label} contain a getter or non-enumerable field.`);
    }
    Object.defineProperty(out, key, {
      value: cloneData(desc.value, limits, state, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return Object.freeze(out);
}

/** Rebuilds an already-sanitized result tree with a smaller string clip. */
function shrinkStrings(value: unknown, cap: number): unknown {
  if (typeof value === "string") {
    return value.length > cap ? `${value.slice(0, Math.max(0, cap - 1))}…` : value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => shrinkStrings(item, cap)));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>)) {
      Object.defineProperty(out, key, {
        value: shrinkStrings((value as Record<string, unknown>)[key], cap),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return Object.freeze(out);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Normalized call / grant / manifest validation
// ---------------------------------------------------------------------------

interface NormalizedBase {
  readonly caller: CallerCompanionRef;
  readonly brokerBotId: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly tool: string;
  readonly scope: readonly string[];
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
  readonly purpose: string;
}

interface NormalizedCall extends NormalizedBase {
  readonly oneTimeToken: string;
  readonly expiresAt: number;
  readonly bindingDigest: string;
  readonly requestDigest: string;
}

function snapshotCaller(value: unknown): CallerCompanionRef {
  const rec = readStrictRecord(value, CALLER_KEY_SET, "INVALID_CALLER", "Caller");
  const id = (key: (typeof CALLER_KEYS)[number]): string => {
    const item = rec[key];
    if (!isBoundedText(item, MAX_ID_CHARS)) {
      throw new ToolCarrierError("INVALID_CALLER", `${key} must be a bounded non-empty string.`);
    }
    return item;
  };
  return Object.freeze({
    ownerId: id("ownerId"),
    companionId: id("companionId"),
    conversationId: id("conversationId"),
    turnId: id("turnId"),
    requestId: id("requestId"),
  });
}

function snapshotArguments(value: unknown): {
  readonly args: Readonly<Record<string, unknown>>;
  readonly argsDigest: string;
} {
  if (!isPlainObject(value)) {
    throw new ToolCarrierError("INVALID_ARGUMENTS", "Arguments must be a plain object.");
  }
  const state: CloneState = { nodes: 0, truncated: false };
  const cloned = cloneData(value, ARGUMENT_LIMITS, state, 0);
  // cloneData returns a frozen plain object for a plain-object root.
  const args = cloned as Readonly<Record<string, unknown>>;
  const canonical = canonicalJson(args);
  if (canonical.length > TOOL_CARRIER_LIMITS.maxArgumentChars) {
    throw new ToolCarrierError("INVALID_ARGUMENTS", "Arguments exceed the total size limit.");
  }
  return { args, argsDigest: sha256Digest(canonical) };
}

function snapshotRequestScope(value: unknown): readonly string[] {
  const items = readStringArray(value, {
    maxItems: TOOL_CARRIER_LIMITS.maxScopeItems,
    minItems: 1,
    code: "INVALID_SCOPE",
    label: "Scope",
    validate: (item): item is string => isScopeToken(item),
  });
  return Object.freeze(Array.from(new Set(items)).sort());
}

function snapshotBase(rec: Record<string, unknown>, options: { readonly requireTokenFields: boolean }): NormalizedBase {
  if ("schemaVersion" in rec && rec.schemaVersion !== TOOL_CARRIER_SCHEMA_VERSION) {
    throw new ToolCarrierError("UNSUPPORTED_SCHEMA", "Unsupported call schema version.");
  }
  const caller = snapshotCaller(rec.caller);
  const brokerBotId = requireBoundedText(rec.brokerBotId, MAX_ID_CHARS, "INVALID_REQUEST", "brokerBotId is invalid.");
  const grantId = requireBoundedText(rec.grantId, MAX_ID_CHARS, "INVALID_REQUEST", "grantId is invalid.");
  const grantVersion = rec.grantVersion;
  if (typeof grantVersion !== "number" || !Number.isSafeInteger(grantVersion) || grantVersion < 1) {
    throw new ToolCarrierError("INVALID_REQUEST", "grantVersion must be a positive safe integer.");
  }
  const tool = requireIdentifier(rec.tool, MAX_ID_CHARS, "INVALID_REQUEST", "tool must be a bounded identifier.");
  const scope = snapshotRequestScope(rec.scope);
  const rawArgs = rec.arguments === undefined ? {} : rec.arguments;
  const { args, argsDigest } = snapshotArguments(rawArgs);
  const purpose = rec.purpose;
  if (!isBoundedText(purpose, TOOL_CARRIER_LIMITS.maxPurposeChars)) {
    throw new ToolCarrierError("INVALID_REQUEST", "purpose must be a bounded non-empty string.");
  }
  void options;
  return Object.freeze({
    caller,
    brokerBotId,
    grantId,
    grantVersion,
    tool,
    scope,
    arguments: args,
    argsDigest,
    purpose,
  });
}

function snapshotPrepared(raw: unknown): NormalizedBase {
  const rec = readStrictRecord(raw, PREPARED_CALL_KEY_SET, "INVALID_CALL", "Prepared call");
  return snapshotBase(rec, { requireTokenFields: false });
}

function computeBindingDigest(base: NormalizedBase, expiresAt: number): string {
  return sha256Digest(
    canonicalJson({
      schemaVersion: TOOL_CARRIER_SCHEMA_VERSION,
      caller: base.caller,
      brokerBotId: base.brokerBotId,
      grantId: base.grantId,
      grantVersion: base.grantVersion,
      tool: base.tool,
      scope: base.scope,
      arguments: base.arguments,
      purpose: base.purpose,
      expiresAt,
    }),
  );
}

function snapshotCall(raw: unknown): NormalizedCall {
  const rec = readStrictRecord(raw, CALL_KEY_SET, "INVALID_CALL", "Tool call");
  const base = snapshotBase(rec, { requireTokenFields: true });
  const oneTimeToken = rec.oneTimeToken;
  if (!isBoundedIdentifier(oneTimeToken, MAX_TOKEN_CHARS)) {
    throw new ToolCarrierError("INVALID_REQUEST", "oneTimeToken must be a bounded opaque string.");
  }
  const expiresAt = rec.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new ToolCarrierError("INVALID_REQUEST", "expiresAt must be a non-negative safe integer.");
  }
  const requestKey = [
    base.caller.ownerId,
    base.caller.companionId,
    base.caller.conversationId,
    base.caller.turnId,
    base.caller.requestId,
  ].join("\u0000");
  return Object.freeze({
    ...base,
    oneTimeToken,
    expiresAt,
    bindingDigest: computeBindingDigest(base, expiresAt),
    requestDigest: sha256Digest(requestKey),
  });
}

interface NormalizedManifestEntry {
  readonly name: string;
  readonly kind: ToolKind;
  readonly readOnly: boolean;
  readonly allowedScopes: readonly string[];
  readonly allowedScopeSet: ReadonlySet<string>;
  readonly resultFields: readonly string[];
  readonly resultFieldSet: ReadonlySet<string>;
  readonly maxResultChars: number;
  readonly maxSummaryChars: number;
  readonly maxResultItems: number;
}

function optionalBoundedInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  code: ToolResultCode,
  label: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ToolCarrierError(code, `${label} must be an integer within [${min}, ${max}].`);
  }
  return value;
}

function normalizeManifest(manifest: readonly ToolManifestEntry[]): ReadonlyMap<string, NormalizedManifestEntry> {
  if (!Array.isArray(manifest) || manifest.length === 0) {
    throw new ToolCarrierError("INVALID_MANIFEST", "Manifest must be a non-empty array.");
  }
  const map = new Map<string, NormalizedManifestEntry>();
  for (const item of manifest) {
    const rec = readStrictRecord(item, MANIFEST_KEY_SET, "INVALID_MANIFEST", "Manifest entry");
    const name = requireIdentifier(rec.name, MAX_ID_CHARS, "INVALID_MANIFEST", "Manifest tool name is invalid.");
    if (map.has(name)) throw new ToolCarrierError("INVALID_MANIFEST", "Duplicate tool name in manifest.");
    if (typeof rec.kind !== "string" || !TOOL_KINDS.includes(rec.kind as ToolKind)) {
      throw new ToolCarrierError("INVALID_MANIFEST", "Manifest entry has an unknown kind.");
    }
    if (typeof rec.readOnly !== "boolean") {
      throw new ToolCarrierError("INVALID_MANIFEST", "Manifest entry readOnly must be boolean.");
    }
    const allowedScopes = Object.freeze(
      readStringArray(rec.allowedScopes, {
        maxItems: TOOL_CARRIER_LIMITS.maxGrantScopes,
        minItems: 1,
        code: "INVALID_MANIFEST",
        label: "allowedScopes",
        validate: (v): v is string => isScopeToken(v),
        rejectDuplicates: true,
      }),
    );
    const resultFields = Object.freeze(
      readStringArray(rec.resultFields, {
        maxItems: TOOL_CARRIER_LIMITS.maxResultKeysPerObject,
        code: "INVALID_MANIFEST",
        label: "resultFields",
        validate: (v): v is string => isResultFieldName(v),
        rejectDuplicates: true,
      }),
    );
    const maxResultChars = optionalBoundedInteger(
      rec.maxResultChars,
      DEFAULT_RESULT_MAX_CHARS,
      MIN_RESULT_MAX_CHARS,
      MAX_RESULT_MAX_CHARS,
      "INVALID_MANIFEST",
      "maxResultChars",
    );
    const maxSummaryChars = Math.min(
      optionalBoundedInteger(
        rec.maxSummaryChars,
        DEFAULT_SUMMARY_MAX_CHARS,
        MIN_SUMMARY_MAX_CHARS,
        MAX_RESULT_MAX_CHARS,
        "INVALID_MANIFEST",
        "maxSummaryChars",
      ),
      maxResultChars,
    );
    const maxResultItems = optionalBoundedInteger(
      rec.maxResultItems,
      DEFAULT_RESULT_MAX_ITEMS,
      1,
      MAX_RESULT_MAX_ITEMS,
      "INVALID_MANIFEST",
      "maxResultItems",
    );
    map.set(
      name,
      Object.freeze({
        name,
        kind: rec.kind as ToolKind,
        readOnly: rec.readOnly,
        allowedScopes,
        allowedScopeSet: new Set(allowedScopes),
        resultFields,
        resultFieldSet: new Set(resultFields),
        maxResultChars,
        maxSummaryChars,
        maxResultItems,
      }),
    );
  }
  return map;
}

function snapshotGrant(raw: unknown): ToolGrant {
  const rec = readStrictRecord(raw, GRANT_KEY_SET, "INVALID_GRANT", "Grant");
  const grantId = requireBoundedText(rec.grantId, MAX_ID_CHARS, "INVALID_GRANT", "grantId is invalid.");
  const ownerId = requireBoundedText(rec.ownerId, MAX_ID_CHARS, "INVALID_GRANT", "ownerId is invalid.");
  const brokerBotId = requireBoundedText(rec.brokerBotId, MAX_ID_CHARS, "INVALID_GRANT", "brokerBotId is invalid.");
  const tools = Object.freeze(
    readStringArray(rec.tools, {
      maxItems: TOOL_CARRIER_LIMITS.maxGrantTools,
      minItems: 1,
      code: "INVALID_GRANT",
      label: "tools",
      validate: (v): v is string => isBoundedIdentifier(v, MAX_ID_CHARS),
      rejectDuplicates: true,
    }),
  );
  const scopes = Object.freeze(
    readStringArray(rec.scopes, {
      maxItems: TOOL_CARRIER_LIMITS.maxGrantScopes,
      code: "INVALID_GRANT",
      label: "scopes",
      validate: (v): v is string => isScopeToken(v),
      rejectDuplicates: true,
    }),
  );
  const version = rec.version;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new ToolCarrierError("INVALID_GRANT", "version must be a positive safe integer.");
  }
  const expiresAt = rec.expiresAt;
  if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt < 0) {
    throw new ToolCarrierError("INVALID_GRANT", "expiresAt must be a non-negative safe integer.");
  }
  const oneTime = rec.oneTime;
  if (oneTime !== undefined && typeof oneTime !== "boolean") {
    throw new ToolCarrierError("INVALID_GRANT", "oneTime must be boolean when present.");
  }
  return Object.freeze({
    grantId,
    ownerId,
    brokerBotId,
    tools,
    scopes,
    version,
    expiresAt,
    ...(oneTime === undefined ? {} : { oneTime }),
  });
}

// ---------------------------------------------------------------------------
// Audit/executor fallbacks (descriptor-safe, never read accessors)
// ---------------------------------------------------------------------------

interface CallMeta {
  readonly caller: CallerCompanionRef;
  readonly brokerBotId: string;
  readonly grantId: string;
  readonly grantVersion: number | null;
  readonly tool: string;
  readonly scope: readonly string[];
}

function safeOwnData(obj: unknown, key: string): unknown {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return undefined;
  try {
    const desc = Object.getOwnPropertyDescriptor(obj as object, key);
    if (!desc || !("value" in desc)) return undefined;
    return desc.value;
  } catch {
    return undefined;
  }
}

function safeBoundedText(value: unknown, max: number): string {
  return isBoundedText(value, max) ? value : "";
}

function safeIdentifier(value: unknown, max: number, fallback: string): string {
  return isBoundedIdentifier(value, max) ? value : fallback;
}

function safeScopeList(value: unknown): readonly string[] {
  try {
    if (!Array.isArray(value)) return Object.freeze([]);
    const items = readStringArray(value, {
      maxItems: TOOL_CARRIER_LIMITS.maxScopeItems,
      code: "INVALID_SCOPE",
      label: "Scope",
      validate: (v): v is string => isScopeToken(v),
    });
    return Object.freeze(Array.from(new Set(items)).sort());
  } catch {
    return Object.freeze([]);
  }
}

function extractCallMeta(raw: unknown): CallMeta {
  const callerRaw = safeOwnData(raw, "caller");
  const caller: CallerCompanionRef = Object.freeze({
    ownerId: safeBoundedText(safeOwnData(callerRaw, "ownerId"), MAX_ID_CHARS),
    companionId: safeBoundedText(safeOwnData(callerRaw, "companionId"), MAX_ID_CHARS),
    conversationId: safeBoundedText(safeOwnData(callerRaw, "conversationId"), MAX_ID_CHARS),
    turnId: safeBoundedText(safeOwnData(callerRaw, "turnId"), MAX_ID_CHARS),
    requestId: safeBoundedText(safeOwnData(callerRaw, "requestId"), MAX_ID_CHARS),
  });
  const grantVersionRaw = safeOwnData(raw, "grantVersion");
  const grantVersion =
    typeof grantVersionRaw === "number"
    && Number.isSafeInteger(grantVersionRaw)
    && grantVersionRaw >= 1
      ? grantVersionRaw
      : null;
  return Object.freeze({
    caller,
    brokerBotId: safeBoundedText(safeOwnData(raw, "brokerBotId"), MAX_ID_CHARS) || INVALID_AUDIT_VALUE,
    grantId: safeBoundedText(safeOwnData(raw, "grantId"), MAX_ID_CHARS) || INVALID_AUDIT_VALUE,
    grantVersion,
    tool: safeIdentifier(safeOwnData(raw, "tool"), MAX_ID_CHARS, INVALID_AUDIT_VALUE),
    scope: safeScopeList(safeOwnData(raw, "scope")),
  });
}

// ---------------------------------------------------------------------------
// Evidence construction (bounded, allowlisted, untrusted)
// ---------------------------------------------------------------------------

function readOutputField(
  wrapper: Record<string, unknown>,
  key: string,
): { readonly state: "missing" } | { readonly state: "unsafe" } | { readonly state: "value"; readonly value: unknown } {
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(wrapper, key);
  } catch {
    return { state: "unsafe" };
  }
  if (!desc) return { state: "missing" };
  if (!("value" in desc)) return { state: "unsafe" };
  if (!desc.enumerable) return { state: "unsafe" };
  return { state: "value", value: desc.value };
}

function buildToolEvidence(
  rawOutput: unknown,
  entry: NormalizedManifestEntry,
  retrievedAt: number,
): ToolEvidence {
  if (!isPlainObject(rawOutput)) {
    throw new ToolCarrierError("INVALID_TOOL_RESULT", "Tool output must be a plain record.");
  }

  const sourceField = readOutputField(rawOutput, "sourceRef");
  if (sourceField.state === "unsafe") {
    throw new ToolCarrierError("INVALID_TOOL_RESULT", "Tool output sourceRef is not a data field.");
  }
  if (
    sourceField.state !== "value"
    || typeof sourceField.value !== "string"
    || !isBoundedText(sourceField.value, TOOL_CARRIER_LIMITS.maxSourceRefChars)
  ) {
    throw new ToolCarrierError("MISSING_SOURCE_REF", "Tool output must carry a bounded non-empty sourceRef.");
  }
  const sourceRef = sourceField.value;

  const summaryField = readOutputField(rawOutput, "summary");
  if (summaryField.state === "unsafe") {
    throw new ToolCarrierError("INVALID_TOOL_RESULT", "Tool output summary is not a data field.");
  }
  let rawSummary: string | undefined;
  if (summaryField.state === "value" && summaryField.value !== undefined) {
    if (typeof summaryField.value !== "string") {
      throw new ToolCarrierError("INVALID_TOOL_RESULT", "Tool output summary must be a string.");
    }
    rawSummary = summaryField.value;
  }

  const dataField = readOutputField(rawOutput, "data");
  if (dataField.state === "unsafe") {
    throw new ToolCarrierError("INVALID_TOOL_RESULT", "Tool output data is not a data field.");
  }
  let hasRawData = dataField.state === "value" && dataField.value !== undefined;
  let sanitizedData: unknown;
  let truncated = false;

  if (hasRawData) {
    const resultLimits: CloneLimits = Object.freeze({
      code: "INVALID_TOOL_RESULT",
      label: "Tool result data",
      maxDepth: TOOL_CARRIER_LIMITS.maxResultDepth,
      maxNodes: TOOL_CARRIER_LIMITS.maxResultNodes,
      maxKeys: TOOL_CARRIER_LIMITS.maxResultKeysPerObject,
      maxArrayItems: entry.maxResultItems,
      maxStringChars: entry.maxResultChars,
      maxKeyChars: TOOL_CARRIER_LIMITS.maxResultKeyChars,
      clipStrings: true,
      truncateArrays: true,
      allowedFields: entry.resultFieldSet,
    });
    const state: CloneState = { nodes: 0, truncated: false };
    sanitizedData = cloneData(dataField.state === "value" ? dataField.value : undefined, resultLimits, state, 0);
    truncated = state.truncated;
  }

  let serialized = hasRawData ? (JSON.stringify(sanitizedData) ?? "null") : "";
  let includeData = hasRawData;
  if (hasRawData && serialized.length > entry.maxResultChars) {
    truncated = true;
    includeData = false;
    let cap = Math.floor(entry.maxResultChars / 2);
    while (cap >= 16) {
      const trial = shrinkStrings(sanitizedData, cap);
      const trialText = JSON.stringify(trial) ?? "null";
      if (trialText.length <= entry.maxResultChars) {
        sanitizedData = trial;
        serialized = trialText;
        includeData = true;
        break;
      }
      cap = Math.floor(cap / 2);
    }
  }

  const fallbackSummary = hasRawData
    ? serialized
    : "The tool returned no summary and no data.";
  const baseSummary = rawSummary !== undefined && rawSummary.trim().length > 0 ? rawSummary : fallbackSummary;
  const summary = truncateText(baseSummary, entry.maxSummaryChars);
  if (summary.length !== baseSummary.length) truncated = true;

  const evidence: {
    trust: "untrusted";
    untrusted: true;
    sourceTool: string;
    sourceRef: string;
    summary: string;
    data?: unknown;
    truncated: boolean;
    retrievedAt: number;
  } = {
    trust: "untrusted",
    untrusted: true,
    sourceTool: entry.name,
    sourceRef,
    summary,
    truncated,
    retrievedAt,
  };
  if (includeData) evidence.data = sanitizedData;
  return Object.freeze(evidence);
}

// ---------------------------------------------------------------------------
// Grant/token storage
// ---------------------------------------------------------------------------

interface StoredGrant {
  readonly grantId: string;
  readonly ownerId: string;
  readonly brokerBotId: string;
  readonly tools: readonly string[];
  readonly toolSet: ReadonlySet<string>;
  readonly scopes: readonly string[];
  readonly scopeSet: ReadonlySet<string>;
  readonly version: number;
  readonly expiresAt: number;
  readonly oneTime: boolean;
  revoked: boolean;
  oneTimeUsed: boolean;
}

interface StoredToken {
  readonly bindingDigest: string;
  readonly expiresAt: number;
  consumed: boolean;
}

interface AuditSubject {
  readonly caller: CallerCompanionRef;
  readonly brokerBotId: string;
  readonly grantId: string;
  readonly grantVersion: number | null;
  readonly tool: string;
  readonly toolKind: ToolKind | null;
  readonly scope: readonly string[];
  readonly argumentsDigest: string | null;
}

interface CompletionExtras {
  readonly evidence?: ToolEvidence;
  readonly error?: SanitizedToolError;
  readonly confirmation?: ToolConfirmationRequest;
  readonly message?: string;
}

/**
 * Durable-consumption hook payload. It contains only SHA-256 digests of the request key and
 * the one-time token — never the raw token or raw caller identifiers.
 */
export interface ToolCarrierSpentEvent {
  readonly requestDigest: string;
  readonly tokenDigest: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly oneTime: boolean;
  readonly at: number;
}

export interface ToolCarrierSpentGrantRef {
  readonly grantId: string;
  readonly version: number;
}

export interface ToolCarrierCoreOptions {
  readonly manifest: readonly ToolManifestEntry[];
  readonly executor: ToolExecutor;
  /** Fixture clock in ms; defaults to Date.now. Inject a fixed clock in tests. */
  readonly now?: () => number;
  /** Optional host token factory. Default emits deterministic fixture handles. */
  readonly tokenFactory?: () => string;
  /** One-time token lifetime in ms (default 60000, 1..3600000); also capped by grant.expiresAt. */
  readonly tokenTtlMs?: number;
  /**
   * First numeric suffix used for `audit-<n>` ids (default 1). Durable adapters continue the
   * persisted sequence so permissionAuditId stays unique across restarts.
   */
  readonly auditIdStart?: number;
  /**
   * Replay-denial state restored from durable storage. Digests use the `sha256:<hex>` form;
   * raw tokens and request ids are never accepted or retained here.
   */
  readonly initialSpentRequestDigests?: readonly string[];
  readonly initialSpentTokenDigests?: readonly string[];
  /** One-time grant revisions already consumed before this process started. */
  readonly initialConsumedOneTimeGrants?: readonly ToolCarrierSpentGrantRef[];
  /**
   * Optional synchronous durability hook called at the atomic consumption point, before the
   * executor runs. If it throws, the call is not executed and the invoke promise rejects.
   */
  readonly onSpent?: (spent: ToolCarrierSpentEvent) => void;
}

/**
 * Phase-0 illustrative read-only manifest. These are contract examples for
 * offline fixtures, NOT adapters or a claim of an existing real tool registry.
 * Every v1 entry is explicitly marked `readOnly: true`.
 */
const V1_READ_ONLY_MANIFEST: readonly ToolManifestEntry[] = [
  {
    name: "project.summary",
    kind: "read",
    readOnly: true,
    allowedScopes: ["project:read"],
    resultFields: ["id", "name", "status", "summary"],
    maxResultChars: 2048,
  },
  {
    name: "workline.status",
    kind: "read",
    readOnly: true,
    allowedScopes: ["workline:read"],
    resultFields: ["id", "title", "status", "summary"],
    maxResultChars: 2048,
  },
  {
    name: "bot.profile",
    kind: "read",
    readOnly: true,
    allowedScopes: ["bot:read"],
    resultFields: ["botId", "name", "role", "status"],
    maxResultChars: 2048,
  },
  {
    name: "memory.summary",
    kind: "read",
    readOnly: true,
    allowedScopes: ["memory:read"],
    resultFields: ["id", "summary", "updatedAt"],
    maxResultChars: 2048,
  },
  {
    name: "document.excerpt",
    kind: "read",
    readOnly: true,
    allowedScopes: ["document:read"],
    resultFields: ["id", "title", "excerpt"],
    maxResultChars: 2048,
  },
  {
    name: "system.health",
    kind: "read",
    readOnly: true,
    allowedScopes: ["system:read"],
    resultFields: ["status", "version", "queueDepth"],
    maxResultChars: 2048,
  },
];

export const TOOL_CARRIER_MANIFEST_V1: readonly ToolManifestEntry[] = deepFreeze(V1_READ_ONLY_MANIFEST);

const SPENT_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

function restoreDigestSet(value: unknown, label: string): Set<string> {
  const set = new Set<string>();
  if (value === undefined) return set;
  if (!Array.isArray(value)) {
    throw new ToolCarrierError("INVALID_OPTIONS", `${label} must be an array of sha256 digests.`);
  }
  for (const item of value) {
    if (typeof item !== "string" || !SPENT_DIGEST_PATTERN.test(item)) {
      throw new ToolCarrierError("INVALID_OPTIONS", `${label} must contain only sha256:<hex> digests.`);
    }
    set.add(item);
  }
  return set;
}

function restoreConsumedGrantSet(value: unknown): Set<string> {
  const set = new Set<string>();
  if (value === undefined) return set;
  if (!Array.isArray(value)) {
    throw new ToolCarrierError("INVALID_OPTIONS", "initialConsumedOneTimeGrants must be an array.");
  }
  for (const item of value) {
    if (!isPlainObject(item)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "initialConsumedOneTimeGrants entries must be objects.");
    }
    const keys = Object.keys(item);
    if (keys.length !== 2 || !Object.hasOwn(item, "grantId") || !Object.hasOwn(item, "version")) {
      throw new ToolCarrierError("INVALID_OPTIONS", "initialConsumedOneTimeGrants entries have an invalid shape.");
    }
    const grantId = item.grantId;
    const version = item.version;
    if (!isBoundedText(grantId, MAX_ID_CHARS) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
      throw new ToolCarrierError("INVALID_OPTIONS", "initialConsumedOneTimeGrants entry is invalid.");
    }
    set.add(`${grantId}\u0000${String(version)}`);
  }
  return set;
}

/** Export the pure grant validator for durable adapters (no mutation, no host authority). */
export function snapshotToolGrantForStorage(raw: unknown): ToolGrant {
  return snapshotGrant(raw);
}

// ---------------------------------------------------------------------------
// Core state machine
// ---------------------------------------------------------------------------

/**
 * Stateless-per-call carrier broker plus the minimum pure state needed for
 * one-time tokens, grant revisions and append-only audit. Construct one with
 * the authoritative manifest and an injected executor; there is no global
 * registry and no persistence.
 */
export class ToolCarrierCore {
  readonly #manifest: ReadonlyMap<string, NormalizedManifestEntry>;
  readonly #executor: ToolExecutor;
  readonly #now: () => number;
  readonly #tokenFactory: () => string;
  readonly #tokenTtlMs: number;
  readonly #grants = new Map<string, StoredGrant>();
  readonly #tokens = new Map<string, StoredToken>();
  readonly #usedRequests: Set<string>;
  readonly #spentTokenDigests: Set<string>;
  readonly #consumedOneTimeGrants: Set<string>;
  readonly #onSpent: ((spent: ToolCarrierSpentEvent) => void) | undefined;
  readonly #audit: ToolAuditEvent[] = [];
  #auditSeq = 0;
  #tokenSeq = 0;

  constructor(options: ToolCarrierCoreOptions) {
    if (options === null || typeof options !== "object") {
      throw new ToolCarrierError("INVALID_OPTIONS", "Options must be an object.");
    }
    if (!options.executor || typeof options.executor.execute !== "function") {
      throw new ToolCarrierError("INVALID_EXECUTOR", "An executor with execute(call, context) is required.");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new ToolCarrierError("INVALID_OPTIONS", "now must be a function when provided.");
    }
    if (options.tokenFactory !== undefined && typeof options.tokenFactory !== "function") {
      throw new ToolCarrierError("INVALID_OPTIONS", "tokenFactory must be a function when provided.");
    }
    if (options.onSpent !== undefined && typeof options.onSpent !== "function") {
      throw new ToolCarrierError("INVALID_OPTIONS", "onSpent must be a function when provided.");
    }
    const ttl = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
    if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > MAX_TOKEN_TTL_MS) {
      throw new ToolCarrierError("INVALID_OPTIONS", "tokenTtlMs must be an integer within [1, 3600000].");
    }
    const auditIdStart = options.auditIdStart ?? 1;
    if (!Number.isSafeInteger(auditIdStart) || auditIdStart < 1) {
      throw new ToolCarrierError("INVALID_OPTIONS", "auditIdStart must be a positive safe integer.");
    }
    this.#manifest = normalizeManifest(options.manifest);
    this.#executor = options.executor;
    this.#now = options.now ?? (() => Date.now());
    this.#tokenFactory = options.tokenFactory ?? (() => `tc-fixture-token-${++this.#tokenSeq}`);
    this.#tokenTtlMs = ttl;
    this.#auditSeq = auditIdStart - 1;
    this.#usedRequests = restoreDigestSet(options.initialSpentRequestDigests, "initialSpentRequestDigests");
    this.#spentTokenDigests = restoreDigestSet(options.initialSpentTokenDigests, "initialSpentTokenDigests");
    this.#consumedOneTimeGrants = restoreConsumedGrantSet(options.initialConsumedOneTimeGrants);
    this.#onSpent = options.onSpent;
  }

  /**
   * HOST-ONLY fixture operation: register a new grant or a strictly newer
   * revision of the same grantId. Old revisions are replaced immediately and
   * tokens bound to the old version become unusable.
   */
  registerGrant(grant: ToolGrant): ToolGrant {
    const snapshot = snapshotGrant(grant);
    const existing = this.#grants.get(snapshot.grantId);
    if (existing && snapshot.version <= existing.version) {
      throw new ToolCarrierError(
        "GRANT_VERSION_CONFLICT",
        "Grant revision must increase version for the same grantId.",
      );
    }
    const stored: StoredGrant = {
      grantId: snapshot.grantId,
      ownerId: snapshot.ownerId,
      brokerBotId: snapshot.brokerBotId,
      tools: snapshot.tools,
      toolSet: new Set(snapshot.tools),
      scopes: snapshot.scopes,
      scopeSet: new Set(snapshot.scopes),
      version: snapshot.version,
      expiresAt: snapshot.expiresAt,
      oneTime: snapshot.oneTime === true,
      revoked: false,
      oneTimeUsed: this.#consumedOneTimeGrants.has(`${snapshot.grantId}\u0000${String(snapshot.version)}`),
    };
    this.#grants.set(snapshot.grantId, stored);
    return snapshot;
  }

  /**
   * HOST-ONLY fixture operation: revoke the current revision, or only the
   * specified version (a stale version cannot revoke a newer revision).
   */
  revokeGrant(grantId: string, version?: number): boolean {
    if (!isBoundedText(grantId, MAX_ID_CHARS)) return false;
    const grant = this.#grants.get(grantId);
    if (!grant) return false;
    if (version !== undefined && version !== grant.version) return false;
    grant.revoked = true;
    return true;
  }

  /**
   * HOST-ONLY fixture operation: attach a fresh opaque one-time token bound to
   * the exact owner/companion/conversation/turn/request, broker, grant revision,
   * tool, normalized scope, canonical argument digest, purpose and expiresAt.
   * The Companion must never be given this capability in production.
   */
  issueOneTimeToken(prepared: PreparedToolCall): ToolCall {
    const base = snapshotPrepared(prepared);
    const entry = this.#manifest.get(base.tool);
    if (!entry) throw new ToolCarrierError("UNKNOWN_TOOL", RESULT_MESSAGES.UNKNOWN_TOOL);
    if (entry.kind !== "read") {
      throw new ToolCarrierError("NEEDS_OWNER_CONFIRMATION", RESULT_MESSAGES.NEEDS_OWNER_CONFIRMATION);
    }
    if (entry.readOnly !== true) {
      throw new ToolCarrierError("TOOL_NOT_READ_ONLY", RESULT_MESSAGES.TOOL_NOT_READ_ONLY);
    }
    const now = this.#clock();
    const grant = this.#grants.get(base.grantId);
    const authError = this.#authorizationError(grant, base, entry, now);
    if (authError !== null) throw new ToolCarrierError(authError, RESULT_MESSAGES[authError]);
    if (grant === undefined) throw new ToolCarrierError("GRANT_NOT_FOUND", RESULT_MESSAGES.GRANT_NOT_FOUND);
    if (grant.oneTime && grant.oneTimeUsed) {
      throw new ToolCarrierError("GRANT_ONE_TIME_EXHAUSTED", RESULT_MESSAGES.GRANT_ONE_TIME_EXHAUSTED);
    }
    const expiresAt = Math.min(grant.expiresAt, now + this.#tokenTtlMs);
    if (expiresAt <= now) {
      throw new ToolCarrierError("GRANT_EXPIRED", RESULT_MESSAGES.GRANT_EXPIRED);
    }
    const token = this.#mintToken();
    this.#tokens.set(token, {
      bindingDigest: computeBindingDigest(base, expiresAt),
      expiresAt,
      consumed: false,
    });
    return Object.freeze({
      schemaVersion: TOOL_CARRIER_SCHEMA_VERSION,
      caller: base.caller,
      brokerBotId: base.brokerBotId,
      grantId: base.grantId,
      grantVersion: base.grantVersion,
      tool: base.tool,
      scope: base.scope,
      arguments: base.arguments,
      purpose: base.purpose,
      oneTimeToken: token,
      expiresAt,
    });
  }

  /**
   * Execute at most one read-only tool for a call. All validation, token
   * consumption and request-id reservation happen synchronously before the
   * first `await`; therefore concurrent or re-entrant presentations of the same
   * token/request can never reach the executor twice.
   */
  async invoke(rawCall: ToolCall): Promise<ToolResult> {
    const meta = extractCallMeta(rawCall);
    const at = this.#clock();
    let snap: NormalizedCall;
    try {
      snap = snapshotCall(rawCall);
    } catch (error) {
      const code = error instanceof ToolCarrierError && isInvokeDenialCode(error.code)
        ? error.code
        : TOOL_RESULT_CODES.INVALID_CALL;
      return this.#complete(
        {
          caller: meta.caller,
          brokerBotId: meta.brokerBotId,
          grantId: meta.grantId,
          grantVersion: meta.grantVersion,
          tool: meta.tool,
          toolKind: null,
          scope: meta.scope,
          argumentsDigest: null,
        },
        at,
        "denied",
        code,
      );
    }

    const entry = this.#manifest.get(snap.tool);
    const baseSubject = (manifestEntry: NormalizedManifestEntry | undefined): AuditSubject => ({
      caller: snap.caller,
      brokerBotId: snap.brokerBotId,
      grantId: snap.grantId,
      grantVersion: snap.grantVersion,
      tool: snap.tool,
      toolKind: manifestEntry?.kind ?? null,
      scope: snap.scope,
      argumentsDigest: snap.argsDigest,
    });

    if (!entry) {
      return this.#complete(baseSubject(undefined), at, "denied", "UNKNOWN_TOOL");
    }

    // Authoritative write gate: readOnly must be true and the kind must be read.
    // Write/approval/publish/control never reach grants, tokens or the executor.
    if (entry.kind !== "read") {
      const confirmation: ToolConfirmationRequest = deepFreeze({
        required: true,
        channelAvailable: false,
        tool: entry.name,
        toolKind: entry.kind,
        scope: snap.scope,
        argumentsDigest: snap.argsDigest,
        message: "Owner confirmation is unavailable in phase 0; the tool was not executed.",
      });
      return this.#complete(baseSubject(entry), at, "confirmation_required", "NEEDS_OWNER_CONFIRMATION", {
        confirmation,
      });
    }
    if (entry.readOnly !== true) {
      return this.#complete(baseSubject(entry), at, "denied", "TOOL_NOT_READ_ONLY");
    }

    const subject = baseSubject(entry);
    const grant = this.#grants.get(snap.grantId);
    const authError = this.#authorizationError(grant, snap, entry, at);
    if (authError !== null || grant === undefined) {
      return this.#complete(subject, at, "denied", authError ?? "GRANT_NOT_FOUND");
    }

    const token = this.#tokens.get(snap.oneTimeToken);
    if (!token) {
      if (this.#spentTokenDigests.has(sha256Digest(snap.oneTimeToken))) {
        return this.#complete(subject, at, "denied", "TOKEN_REPLAY");
      }
      return this.#complete(subject, at, "denied", "TOKEN_UNKNOWN");
    }
    if (token.consumed) return this.#complete(subject, at, "denied", "TOKEN_REPLAY");
    if (at >= token.expiresAt) return this.#complete(subject, at, "denied", "TOKEN_EXPIRED");

    // From here on a presented token is spent even if the attempt is refused.
    if (snap.bindingDigest !== token.bindingDigest) {
      token.consumed = true;
      return this.#complete(subject, at, "denied", "TOKEN_MISMATCH");
    }
    if (this.#usedRequests.has(snap.requestDigest)) {
      token.consumed = true;
      return this.#complete(subject, at, "denied", "REQUEST_REPLAY");
    }
    if (grant.oneTime && grant.oneTimeUsed) {
      token.consumed = true;
      return this.#complete(subject, at, "denied", "GRANT_ONE_TIME_EXHAUSTED");
    }

    // Atomic consumption point. No await has occurred before these mutations.
    token.consumed = true;
    this.#usedRequests.add(snap.requestDigest);
    const tokenDigest = sha256Digest(snap.oneTimeToken);
    this.#spentTokenDigests.add(tokenDigest);
    if (grant.oneTime) grant.oneTimeUsed = true;
    if (this.#onSpent !== undefined) {
      // Synchronous durability hook: a throw aborts before the executor runs, and the
      // in-process token/request/grant state is already spent (fail closed).
      this.#onSpent(Object.freeze({
        requestDigest: snap.requestDigest,
        tokenDigest,
        grantId: grant.grantId,
        grantVersion: grant.version,
        oneTime: grant.oneTime,
        at,
      }));
    }

    const execCaller = Object.freeze({
      ownerId: snap.caller.ownerId,
      companionId: snap.caller.companionId,
      conversationId: snap.caller.conversationId,
      turnId: snap.caller.turnId,
      requestId: snap.caller.requestId,
    });
    const sanitizedCall: SanitizedToolCall = Object.freeze({
      tool: entry.name,
      scope: snap.scope,
      grantId: snap.grantId,
      grantVersion: snap.grantVersion,
      caller: execCaller,
      purpose: snap.purpose,
    });
    const sanitizedContext: SanitizedToolContext = Object.freeze({
      args: snap.arguments,
      caller: execCaller,
      purpose: snap.purpose,
    });

    let rawOutput: unknown;
    try {
      rawOutput = await this.#executor.execute(sanitizedCall, sanitizedContext);
    } catch {
      // Never inspect/log the thrown value: it may contain secrets or a stack.
      return this.#complete(subject, at, "error", "EXECUTION_FAILED", {
        error: Object.freeze({ code: "EXECUTION_FAILED", message: RESULT_MESSAGES.EXECUTION_FAILED }),
      });
    }

    let evidence: ToolEvidence;
    try {
      evidence = buildToolEvidence(rawOutput, entry, this.#clock());
    } catch (error) {
      const code = error instanceof ToolCarrierError && error.code === "MISSING_SOURCE_REF"
        ? "MISSING_SOURCE_REF"
        : "INVALID_TOOL_RESULT";
      return this.#complete(subject, at, "error", code, {
        error: Object.freeze({ code, message: RESULT_MESSAGES[code] }),
      });
    }
    return this.#complete(subject, at, "success", "OK", { evidence });
  }

  /**
   * Frozen snapshot of the append-only permission audit. Mutating the returned
   * array/events is impossible; there is no update/delete API.
   */
  listAudit(): readonly ToolAuditEvent[] {
    return Object.freeze(this.#audit.slice());
  }

  #clock(): number {
    const now = this.#now();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      throw new ToolCarrierError("INVALID_CLOCK", RESULT_MESSAGES.INVALID_CLOCK);
    }
    return now;
  }

  #mintToken(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      let token: unknown;
      try {
        token = this.#tokenFactory();
      } catch {
        throw new ToolCarrierError("INVALID_HOST_TOKEN", RESULT_MESSAGES.INVALID_HOST_TOKEN);
      }
      if (!isBoundedIdentifier(token, MAX_TOKEN_CHARS)) {
        throw new ToolCarrierError("INVALID_HOST_TOKEN", RESULT_MESSAGES.INVALID_HOST_TOKEN);
      }
      if (!this.#tokens.has(token)) return token;
    }
    throw new ToolCarrierError("INVALID_HOST_TOKEN", RESULT_MESSAGES.INVALID_HOST_TOKEN);
  }

  #authorizationError(
    grant: StoredGrant | undefined,
    base: NormalizedBase,
    entry: NormalizedManifestEntry,
    now: number,
  ): ToolResultCode | null {
    if (!grant) return "GRANT_NOT_FOUND";
    if (grant.revoked) return "GRANT_REVOKED";
    if (base.caller.ownerId !== grant.ownerId) return "OWNER_MISMATCH";
    if (base.brokerBotId !== grant.brokerBotId) return "BROKER_MISMATCH";
    if (base.grantVersion !== grant.version) return "GRANT_VERSION_MISMATCH";
    if (now >= grant.expiresAt) return "GRANT_EXPIRED";
    if (!grant.toolSet.has(base.tool)) return "TOOL_NOT_GRANTED";
    for (const scope of base.scope) {
      if (!grant.scopeSet.has(scope)) return "SCOPE_NOT_GRANTED";
    }
    for (const scope of base.scope) {
      if (!entry.allowedScopeSet.has(scope)) return "SCOPE_NOT_ALLOWED";
    }
    return null;
  }

  #complete(
    subject: AuditSubject,
    at: number,
    status: ToolResultStatus,
    code: ToolResultCode,
    extras: CompletionExtras = {},
  ): ToolResult {
    const auditId = `audit-${String(++this.#auditSeq).padStart(6, "0")}`;
    const caller = subject.caller;
    const scope = Object.freeze([...subject.scope]);
    const event: ToolAuditEvent = deepFreeze({
      auditId,
      at,
      actor: {
        brokerBotId: subject.brokerBotId,
        onBehalfOf: {
          ownerId: caller.ownerId,
          companionId: caller.companionId,
          conversationId: caller.conversationId,
          turnId: caller.turnId,
          requestId: caller.requestId,
        },
      },
      grantId: subject.grantId,
      grantVersion: subject.grantVersion,
      tool: subject.tool,
      toolKind: subject.toolKind,
      scope,
      decision: status,
      code,
      argumentsDigest: subject.argumentsDigest,
    });
    this.#audit.push(event);

    const result: Record<string, unknown> = {
      schemaVersion: TOOL_CARRIER_SCHEMA_VERSION,
      requestId: caller.requestId,
      conversationId: caller.conversationId,
      turnId: caller.turnId,
      status,
      code,
      message: extras.message ?? RESULT_MESSAGES[code],
      permissionAuditId: auditId,
    };
    if (extras.evidence !== undefined) result.evidence = extras.evidence;
    if (extras.error !== undefined) result.error = extras.error;
    if (extras.confirmation !== undefined) result.confirmation = extras.confirmation;
    return Object.freeze(result) as unknown as ToolResult;
  }
}

function isInvokeDenialCode(code: ToolResultCode): boolean {
  return (
    code === "INVALID_CALL"
    || code === "INVALID_CALLER"
    || code === "INVALID_REQUEST"
    || code === "INVALID_SCOPE"
    || code === "INVALID_ARGUMENTS"
    || code === "UNSUPPORTED_SCHEMA"
  );
}
