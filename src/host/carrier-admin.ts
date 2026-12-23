/**
 * Trusted in-process tool-carrier administration service.
 *
 * Gate0 removed the former DesktopPresence loopback admin channel: this module is NOT attached
 * to `DesktopPresenceExporter`, has no HTTP route, and must not be wired back to any network
 * listener. It is retained only for a future trusted owner-side process/UI to call in-process
 * after the owner has explicitly approved that surface. Its methods assume a trusted caller and
 * re-validate every input as defense in depth.
 *
 * Security invariants:
 *  - No runtime, grant, token or audit state is touched until a grant/revoke/invoke operation
 *    actually needs the carrier runtime. `openCarrierRuntime` is opened lazily over the SAME
 *    engine/storage control handle (no second DB connection, no dir lock).
 *  - There is exactly one non-retired `kind='tool_carrier'` BOT. `provision` uses the official
 *    `engine.createBot` path; it never writes raw SQL for bots, never creates a second carrier,
 *    and reports conflicts instead of overwriting/renaming anything.
 *  - The carrier owner is the CURRENT Companion profile id read through the authoritative
 *    CompanionStore (`profile().id`), never a hard-coded owner string.
 *  - Grants always use the carrier's own botId and that owner id; callers cannot supply either.
 *  - Invoke takes only model-facing ids/tool/args/purpose. The service chooses an active grant,
 *    mints the one-time issuer token inside the runtime, consumes it synchronously and returns
 *    only the structured ToolResult (evidence or denied). No token is ever serialized.
 *  - No arbitrary SQL / command / proxy surface and no raw runtime token API is exposed.
 */
import { randomUUID } from "node:crypto";
import type { BotDetailView } from "../domain/bots-functions.ts";
import type { SuperfishEngine } from "../domain/engine.ts";
import type { SqliteStorage } from "../storage/sqlite-storage.ts";
import type {
  ToolCarrierAuditRecord,
  ToolCarrierGrantRecord,
} from "../storage/tool-carrier-store.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
  type CarrierCallRequest,
} from "./tool-carrier-bridge.ts";
import {
  CARRIER_RUNTIME_LIMITS,
  openCarrierRuntime,
  type CarrierRuntime,
} from "./tool-carrier-runtime.ts";
import { ToolCarrierError, type ToolGrant, type ToolResult } from "./tool-carrier.ts";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

export const CARRIER_ADMIN_BOT_NAME = "工具载体";
export const CARRIER_ADMIN_SCOPE_KIND = "org";
export const CARRIER_ADMIN_SCOPE_ID = "org:default";
/**
 * Truthful non-human principal for the official createBot path (never claims human). The
 * `desktop-presence:*` strings are retained only so audit rows written before Gate0 stay
 * attributable; they do not imply a live desktop-presence channel.
 */
export const CARRIER_ADMIN_ACTOR_ID = "desktop-presence:carrier-admin";
export const CARRIER_ADMIN_RECORDED_BY = "desktop-presence:carrier-admin";
export const CARRIER_ADMIN_DELEGATION_REF = "desktop-presence:paired-owner";
export const CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS = 24 * 60 * 60 * 1000;
export const CARRIER_ADMIN_MAX_EXPIRES_IN_MS = CARRIER_RUNTIME_LIMITS.maxGrantExpiresInMs;
export const CARRIER_ADMIN_AUDIT_LIMIT = 50;
/** Store hard cap for a single listAudit call; we take the last CARRIER_ADMIN_AUDIT_LIMIT rows. */
const AUDIT_SCAN_LIMIT = 1000;
/** Suggested request budgets for a future owner UI adapter (not an HTTP transport limit). */
export const CARRIER_ADMIN_BODY_LIMITS = Object.freeze({
  provision: 1024,
  grant: 16 * 1024,
  revoke: 4 * 1024,
  invoke: 32 * 1024,
});

export const CARRIER_ADMIN_ERROR_CODES = Object.freeze({
  INVALID_JSON: "INVALID_JSON",
  INVALID_REQUEST: "INVALID_REQUEST",
  INVALID_GRANT: "INVALID_GRANT",
  BODY_TOO_LARGE: "BODY_TOO_LARGE",
  CARRIER_NOT_PROVISIONED: "CARRIER_NOT_PROVISIONED",
  CARRIER_CONFLICT: "CARRIER_CONFLICT",
  CARRIER_RETIRED: "CARRIER_RETIRED",
  CARRIER_CREATE_FAILED: "CARRIER_CREATE_FAILED",
  GRANT_NOT_FOUND: "GRANT_NOT_FOUND",
  GRANT_VERSION_MISMATCH: "GRANT_VERSION_MISMATCH",
  GRANT_REVOKE_FAILED: "GRANT_REVOKE_FAILED",
  OWNER_UNAVAILABLE: "OWNER_UNAVAILABLE",
  CARRIER_ADMIN_FAILED: "CARRIER_ADMIN_FAILED",
});

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/** Safe, body-free error for trusted in-process callers; no transport maps it automatically. */
export class CarrierAdminError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "CarrierAdminError";
    this.status = status;
    this.code = code;
  }
}

export interface CarrierAdminGrantInput {
  readonly tools: readonly string[];
  readonly scopes?: readonly string[];
  readonly expiresInMs?: number;
  readonly grantId?: string;
}

export interface CarrierAdminRevokeInput {
  readonly grantId: string;
  readonly version?: number;
}

export interface CarrierAdminInvokeInput {
  readonly conversationId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly tool: string;
  readonly args?: Readonly<Record<string, unknown>>;
  readonly purpose?: string;
}

/** Structural contract for a future trusted in-process owner UI; never exposed over HTTP. */
export interface CarrierAdminBridge {
  status(): unknown | Promise<unknown>;
  provision(): unknown | Promise<unknown>;
  grant(input: CarrierAdminGrantInput): unknown | Promise<unknown>;
  revoke(input: CarrierAdminRevokeInput): unknown | Promise<unknown>;
  invoke(input: CarrierAdminInvokeInput): unknown | Promise<unknown>;
}

export interface CarrierSummary {
  readonly botId: string;
  readonly name: string;
  readonly kind: "tool_carrier";
  readonly status: string;
}

export interface CarrierGrantView {
  readonly grantId: string;
  readonly ownerId: string;
  readonly brokerBotId: string;
  readonly tools: readonly string[];
  readonly scopes: readonly string[];
  readonly version: number;
  readonly expiresAt: number;
  readonly oneTime: boolean;
  readonly revokedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CarrierAdminStatusResult {
  readonly ok: true;
  readonly carrier: CarrierSummary | null;
  readonly ownerId: string;
  readonly grants: readonly CarrierGrantView[];
  readonly audit: readonly ToolCarrierAuditRecord[];
}

export interface CarrierAdminProvisionResult {
  readonly ok: true;
  readonly created: boolean;
  readonly carrier: CarrierSummary;
  readonly ownerId: string;
}

export interface CarrierAdminGrantResult {
  readonly ok: true;
  readonly grant: ToolGrant;
}

export interface CarrierAdminRevokeResult {
  readonly ok: true;
  readonly revoked: true;
  readonly grantId: string;
  readonly version: number;
}

export interface CarrierAdminInvokeResult {
  readonly ok: true;
  readonly result: ToolResult;
}

export type CarrierAdminEngine = Pick<SuperfishEngine, "createBot" | "listProjects" | "getHealth">;
export type CarrierAdminStorage = Pick<SqliteStorage, "toolCarrier" | "listBots">;

export interface CarrierAdminOptions {
  readonly engine: CarrierAdminEngine;
  /** Existing SqliteStorage (same control handle as engine); never reopened here. */
  readonly storage: CarrierAdminStorage;
  /**
   * Reads the authoritative Companion profile id, e.g. `() => companionStore.profile().id`.
   * Invoked lazily on each operation that needs the owner (never cached across calls).
   */
  readonly resolveOwnerId: () => string;
  readonly now?: () => number;
  readonly tokenFactory?: () => string;
}

// ---------------------------------------------------------------------------
// Request validation (strict: exact fields, bounded plain data)
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const GRANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const TOOL_ID_CHARS = 128;
const PURPOSE_MAX_CHARS = 500;
const MAX_GRANT_ITEMS = 16;
const MAX_ARG_DEPTH = 6;
const MAX_ARG_NODES = 256;
const MAX_ARG_KEYS = 64;
const MAX_ARG_STRING_CHARS = 4096;
const MAX_ARG_KEY_CHARS = 64;
const MAX_ARG_ARRAY_ITEMS = 256;
const MAX_ARG_CHARS = 16_384;
const BANNED_ARG_KEYS: ReadonlySet<string> = new Set(["__proto__", "prototype", "constructor"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function invalidRequest(message: string): CarrierAdminError {
  return new CarrierAdminError(400, CARRIER_ADMIN_ERROR_CODES.INVALID_REQUEST, message);
}

function invalidGrant(message: string): CarrierAdminError {
  return new CarrierAdminError(400, CARRIER_ADMIN_ERROR_CODES.INVALID_GRANT, message);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(value)) throw invalidRequest(`${label} must be a JSON object`);
  return value;
}

function assertAllowedFields(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) throw invalidRequest(`${label} does not accept field "${key}"`);
  }
}

function requireBoundedText(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || value.length < 1 || value.length > max || value.trim().length === 0 || CONTROL_CHARS.test(value)) {
    throw invalidRequest(`${label} must be a non-empty bounded string`);
  }
  return value;
}

function requireSafeId(value: unknown, label: string): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
    throw invalidRequest(`${label} must be a bounded safe id`);
  }
  return value;
}

function readStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_GRANT_ITEMS) {
    throw invalidGrant(`${label} must be a non-empty bounded array of strings`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > TOOL_ID_CHARS || item.trim().length === 0 || CONTROL_CHARS.test(item)) {
      throw invalidGrant(`${label} contains an invalid item`);
    }
    out.push(item);
  }
  return out;
}

/** Parse and strictly validate an in-process grant request. */
export function parseCarrierAdminGrantRequest(value: unknown): CarrierAdminGrantInput {
  const rec = requireRecord(value, "grant request");
  assertAllowedFields(rec, ["tools", "scopes", "expiresInMs", "grantId"], "grant request");
  if (!Object.hasOwn(rec, "tools")) throw invalidGrant("tools is required");
  const tools = readStringList(rec.tools, "tools");
  for (const tool of tools) {
    if (!TOOL_NAME_RE.test(tool)) throw invalidGrant("tools contains an invalid tool name");
  }
  let scopes: string[] | undefined;
  if (rec.scopes !== undefined) scopes = readStringList(rec.scopes, "scopes");
  let expiresInMs: number | undefined;
  if (rec.expiresInMs !== undefined) {
    const raw = rec.expiresInMs;
    if (
      typeof raw !== "number"
      || !Number.isSafeInteger(raw)
      || raw < 1
      || raw > CARRIER_ADMIN_MAX_EXPIRES_IN_MS
    ) {
      throw invalidGrant(
        `expiresInMs must be a positive safe integer no greater than ${String(CARRIER_ADMIN_MAX_EXPIRES_IN_MS)}`,
      );
    }
    expiresInMs = raw;
  }
  let grantId: string | undefined;
  if (rec.grantId !== undefined) {
    if (typeof rec.grantId !== "string" || !GRANT_ID_RE.test(rec.grantId)) {
      throw invalidGrant("grantId must be 1-128 safe characters ([A-Za-z0-9._:-])");
    }
    grantId = rec.grantId;
  }
  return Object.freeze({
    tools: Object.freeze(tools),
    ...(scopes !== undefined ? { scopes: Object.freeze(scopes) } : {}),
    ...(expiresInMs !== undefined ? { expiresInMs } : {}),
    ...(grantId !== undefined ? { grantId } : {}),
  });
}

/** Parse and strictly validate an in-process revoke request. */
export function parseCarrierAdminRevokeRequest(value: unknown): CarrierAdminRevokeInput {
  const rec = requireRecord(value, "revoke request");
  assertAllowedFields(rec, ["grantId", "version"], "revoke request");
  if (!Object.hasOwn(rec, "grantId")) throw invalidRequest("grantId is required");
  if (typeof rec.grantId !== "string" || !GRANT_ID_RE.test(rec.grantId)) {
    throw invalidRequest("grantId must be 1-128 safe characters ([A-Za-z0-9._:-])");
  }
  let version: number | undefined;
  if (rec.version !== undefined) {
    if (typeof rec.version !== "number" || !Number.isSafeInteger(rec.version) || rec.version < 1) {
      throw invalidRequest("version must be a positive safe integer");
    }
    version = rec.version;
  }
  return Object.freeze({
    grantId: rec.grantId,
    ...(version !== undefined ? { version } : {}),
  });
}

function cloneArgValue(value: unknown, depth: number, state: { nodes: number }): unknown {
  state.nodes += 1;
  if (state.nodes > MAX_ARG_NODES) throw invalidRequest("args exceed the node limit");
  if (depth > MAX_ARG_DEPTH) throw invalidRequest("args exceed the depth limit");
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw invalidRequest("args must contain finite numbers only");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_ARG_STRING_CHARS) throw invalidRequest("args contain an overlong string");
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARG_ARRAY_ITEMS) throw invalidRequest("args contain an overlong array");
    const out: unknown[] = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!(index in value)) throw invalidRequest("args must not contain sparse arrays");
      out.push(cloneArgValue(value[index], depth + 1, state));
    }
    return out;
  }
  if (isPlainRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length > MAX_ARG_KEYS) throw invalidRequest("args contain an object with too many keys");
    const out: Record<string, unknown> = {};
    for (const key of keys) {
      if (key.length < 1 || key.length > MAX_ARG_KEY_CHARS || BANNED_ARG_KEYS.has(key)) {
        throw invalidRequest("args contain an invalid key");
      }
      out[key] = cloneArgValue(value[key], depth + 1, state);
    }
    return out;
  }
  throw invalidRequest("args must contain plain JSON data only");
}

/** Parse and strictly validate an in-process invoke request (model-facing whitelist). */
export function parseCarrierAdminInvokeRequest(value: unknown): CarrierAdminInvokeInput {
  const rec = requireRecord(value, "invoke request");
  assertAllowedFields(
    rec,
    ["conversationId", "turnId", "requestId", "tool", "args", "purpose"],
    "invoke request",
  );
  for (const key of ["conversationId", "turnId", "requestId", "tool"] as const) {
    if (!Object.hasOwn(rec, key)) throw invalidRequest(`${key} is required`);
  }
  const conversationId = requireSafeId(rec.conversationId, "conversationId");
  const turnId = requireSafeId(rec.turnId, "turnId");
  const requestId = requireSafeId(rec.requestId, "requestId");
  if (typeof rec.tool !== "string" || !TOOL_NAME_RE.test(rec.tool)) {
    throw invalidRequest("tool must be a bounded tool identifier");
  }
  let args: Record<string, unknown> | undefined;
  if (rec.args !== undefined) {
    if (!isPlainRecord(rec.args)) throw invalidRequest("args must be a JSON object");
    const cloned = cloneArgValue(rec.args, 0, { nodes: 0 });
    if (!isPlainRecord(cloned)) throw invalidRequest("args must be a JSON object");
    if (JSON.stringify(cloned).length > MAX_ARG_CHARS) throw invalidRequest("args exceed the total size limit");
    args = cloned;
  }
  let purpose: string | undefined;
  if (rec.purpose !== undefined) {
    if (
      typeof rec.purpose !== "string"
      || rec.purpose.length < 1
      || rec.purpose.length > PURPOSE_MAX_CHARS
      || rec.purpose.trim().length === 0
      || CONTROL_CHARS.test(rec.purpose)
    ) {
      throw invalidRequest("purpose must be a non-empty bounded string");
    }
    purpose = rec.purpose;
  }
  return Object.freeze({
    conversationId,
    turnId,
    requestId,
    tool: rec.tool,
    ...(args !== undefined ? { args: Object.freeze(args) } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function requiredScopeFor(tool: string): string | null {
  if (tool === CARRIER_TOOL_PROJECT_SUMMARY) return CARRIER_SCOPE_PROJECT_READ;
  if (tool === CARRIER_TOOL_SYSTEM_HEALTH) return CARRIER_SCOPE_SYSTEM_READ;
  return null;
}

function scopeFor(tool: string): readonly string[] {
  return [requiredScopeFor(tool) ?? CARRIER_SCOPE_PROJECT_READ];
}

function summarizeCarrier(bot: BotDetailView): CarrierSummary {
  return Object.freeze({
    botId: bot.botId,
    name: bot.name,
    kind: "tool_carrier" as const,
    status: bot.status,
  });
}

function grantView(row: ToolCarrierGrantRecord): CarrierGrantView {
  return Object.freeze({
    grantId: row.grantId,
    ownerId: row.ownerId,
    brokerBotId: row.brokerBotId,
    tools: Object.freeze([...row.tools]),
    scopes: Object.freeze([...row.scopes]),
    version: row.version,
    expiresAt: row.expiresAt,
    oneTime: row.oneTime,
    revokedAt: row.revokedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

function newerFirst(left: ToolCarrierGrantRecord, right: ToolCarrierGrantRecord): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? 1 : -1;
  if (left.version !== right.version) return right.version - left.version;
  return left.grantId < right.grantId ? -1 : left.grantId > right.grantId ? 1 : 0;
}

function fromRuntimeError(error: unknown): CarrierAdminError {
  if (error instanceof CarrierAdminError) return error;
  if (error instanceof ToolCarrierError) {
    const status = error.code === "GRANT_VERSION_CONFLICT"
      ? 409
      : error.code === "INVALID_CLOCK" || error.code === "INVALID_OPTIONS" || error.code === "INVALID_HOST_TOKEN"
        ? 500
        : 400;
    return new CarrierAdminError(status, error.code, error.message);
  }
  return new CarrierAdminError(
    500,
    CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED,
    "carrier admin operation failed",
  );
}

// ---------------------------------------------------------------------------
// CarrierAdminService
// ---------------------------------------------------------------------------

export class CarrierAdminService implements CarrierAdminBridge {
  readonly #engine: CarrierAdminEngine;
  readonly #storage: CarrierAdminStorage;
  readonly #resolveOwnerId: () => string;
  readonly #now: () => number;
  readonly #tokenFactory: (() => string) | undefined;
  readonly #runtimes = new Set<CarrierRuntime>();

  constructor(options: CarrierAdminOptions) {
    if (!isPlainRecord(options)) throw new TypeError("carrier admin options must be a plain object");
    const engine = options.engine as unknown;
    const storage = options.storage as unknown;
    if (
      engine === null || typeof engine !== "object"
      || typeof (engine as CarrierAdminEngine).createBot !== "function"
      || typeof (engine as CarrierAdminEngine).listProjects !== "function"
      || typeof (engine as CarrierAdminEngine).getHealth !== "function"
    ) {
      throw new TypeError("carrier admin requires the existing engine (createBot/listProjects/getHealth)");
    }
    if (
      storage === null || typeof storage !== "object"
      || typeof (storage as CarrierAdminStorage).listBots !== "function"
      || (storage as CarrierAdminStorage).toolCarrier === null
      || typeof (storage as CarrierAdminStorage).toolCarrier !== "object"
      || typeof (storage as CarrierAdminStorage).toolCarrier.listGrants !== "function"
      || typeof (storage as CarrierAdminStorage).toolCarrier.listAudit !== "function"
    ) {
      throw new TypeError("carrier admin requires the existing storage control handle and toolCarrier store");
    }
    if (typeof options.resolveOwnerId !== "function") {
      throw new TypeError("carrier admin requires a Companion profile id resolver");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new TypeError("carrier admin now must be a function when provided");
    }
    if (options.tokenFactory !== undefined && typeof options.tokenFactory !== "function") {
      throw new TypeError("carrier admin tokenFactory must be a function when provided");
    }
    this.#engine = options.engine;
    this.#storage = options.storage;
    this.#resolveOwnerId = options.resolveOwnerId;
    this.#now = options.now ?? Date.now;
    this.#tokenFactory = options.tokenFactory;
  }

  /** Current Companion profile id (authoritative store read; never cached). */
  get ownerId(): string {
    return this.#owner();
  }

  #owner(): string {
    let raw: unknown;
    try {
      raw = this.#resolveOwnerId();
    } catch {
      throw new CarrierAdminError(503, CARRIER_ADMIN_ERROR_CODES.OWNER_UNAVAILABLE, "Companion 身份暂不可用");
    }
    if (
      typeof raw !== "string"
      || raw.length < 1
      || raw.length > 128
      || raw.trim().length === 0
      || raw.trim() !== raw
      || CONTROL_CHARS.test(raw)
    ) {
      throw new CarrierAdminError(503, CARRIER_ADMIN_ERROR_CODES.OWNER_UNAVAILABLE, "Companion 身份暂不可用");
    }
    return raw;
  }

  #bots(): readonly BotDetailView[] {
    try {
      return this.#storage.listBots();
    } catch {
      throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "cannot read carrier state");
    }
  }

  #carriers(includeRetired: boolean): BotDetailView[] {
    return this.#bots().filter((bot) => bot.kind === "tool_carrier" && (includeRetired || bot.status !== "retired"));
  }

  #requireCarrier(): BotDetailView {
    const active = this.#carriers(false);
    if (active.length > 1) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_CONFLICT, "检测到多个工具载体，已拒绝操作，请人工处理。");
    }
    if (active.length === 1) return active[0]!;
    const all = this.#carriers(true);
    if (all.length > 0) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_RETIRED, "工具载体已退役，不会自动新建，请人工处理。");
    }
    throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_NOT_PROVISIONED, "尚未配置工具载体；请先执行 provision。");
  }

  /**
   * Lazily open a fresh durable runtime over the existing control handle for exactly one
   * grant/revoke/invoke operation. Restoring from the persistent ledgers per operation keeps
   * the in-memory audit sequence, grant revisions and revocations authoritative even if another
   * trusted runtime (or a previous call) appended rows in between. Sealed in `finally`.
   */
  #createRuntime(carrier: BotDetailView, ownerId: string): CarrierRuntime {
    let runtime: CarrierRuntime;
    try {
      runtime = openCarrierRuntime({
        engine: this.#engine,
        storage: this.#storage,
        brokerBotId: carrier.botId,
        ownerId,
        now: this.#now,
        ...(this.#tokenFactory !== undefined ? { tokenFactory: this.#tokenFactory } : {}),
      });
    } catch (error) {
      throw fromRuntimeError(error);
    }
    this.#runtimes.add(runtime);
    return runtime;
  }

  #releaseRuntime(runtime: CarrierRuntime): void {
    this.#runtimes.delete(runtime);
    try { runtime.close(); } catch { /* best effort */ }
  }

  /** Seal any lazily opened runtimes (the caller still owns the storage handle). */
  close(): void {
    for (const runtime of [...this.#runtimes]) this.#releaseRuntime(runtime);
  }

  // ── status ────────────────────────────────────────────────────────────

  status(): CarrierAdminStatusResult {
    const ownerId = this.#owner();
    const active = this.#carriers(false);
    const carrierBot = active.length === 1 ? active[0]! : null;
    if (carrierBot === null) {
      return Object.freeze({ ok: true as const, carrier: null, ownerId, grants: [], audit: [] });
    }
    let grantRows: readonly ToolCarrierGrantRecord[];
    try {
      grantRows = this.#storage.toolCarrier.listGrants({
        ownerId,
        brokerBotId: carrierBot.botId,
        includeRevoked: true,
      });
    } catch {
      throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "cannot read carrier ledger");
    }
    const auditRows = this.#recentAudit(ownerId, carrierBot.botId);
    return Object.freeze({
      ok: true as const,
      carrier: summarizeCarrier(carrierBot),
      ownerId,
      grants: Object.freeze(grantRows.map(grantView)),
      audit: Object.freeze(auditRows.map((row) => Object.freeze({ ...row, scope: Object.freeze([...row.scope]) }))),
    });
  }

  /** Last <=50 matching audit rows, ascending seq — correct even past the store's 1000-row page cap. */
  #recentAudit(ownerId: string, brokerBotId: string): ToolCarrierAuditRecord[] {
    let sinceSeq = 0;
    let tail: ToolCarrierAuditRecord[] = [];
    for (;;) {
      let batch: readonly ToolCarrierAuditRecord[];
      try {
        batch = this.#storage.toolCarrier.listAudit({
          limit: AUDIT_SCAN_LIMIT,
          sinceSeq,
          ownerId,
          brokerBotId,
        });
      } catch {
        throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "cannot read carrier audit ledger");
      }
      if (batch.length === 0) break;
      tail.push(...batch);
      if (tail.length > CARRIER_ADMIN_AUDIT_LIMIT) tail = tail.slice(-CARRIER_ADMIN_AUDIT_LIMIT);
      const lastSeq = batch[batch.length - 1]!.seq;
      if (batch.length < AUDIT_SCAN_LIMIT || lastSeq <= sinceSeq) break;
      sinceSeq = lastSeq;
    }
    return tail;
  }

  // ── provision ─────────────────────────────────────────────────────────

  provision(): CarrierAdminProvisionResult {
    const ownerId = this.#owner();
    const active = this.#carriers(false);
    if (active.length > 1) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_CONFLICT, "检测到多个工具载体，已拒绝新建，请人工处理。");
    }
    if (active.length === 1) {
      return Object.freeze({ ok: true as const, created: false, carrier: summarizeCarrier(active[0]!), ownerId });
    }
    const allCarriers = this.#carriers(true);
    if (allCarriers.length > 0) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_RETIRED, "存在已退役的工具载体，不会自动新建，请人工处理。");
    }
    const bots = this.#bots();
    if (bots.some((bot) => bot.name === CARRIER_ADMIN_BOT_NAME)) {
      throw new CarrierAdminError(
        409,
        CARRIER_ADMIN_ERROR_CODES.CARRIER_CONFLICT,
        `已存在同名 BOT「${CARRIER_ADMIN_BOT_NAME}」但不是工具载体，已拒绝新建。`,
      );
    }
    // Official single-writer engine path. Only the minimal creation fields are passed:
    // no persona/when/expected/avoid/prompt content, no raw SQL, no direct sf_bot_versions write.
    let created: ReturnType<CarrierAdminEngine["createBot"]>;
    try {
      created = this.#engine.createBot(
        {
          name: CARRIER_ADMIN_BOT_NAME,
          kind: "tool_carrier",
          scopeKind: CARRIER_ADMIN_SCOPE_KIND,
          scopeId: CARRIER_ADMIN_SCOPE_ID,
        },
        CARRIER_ADMIN_ACTOR_ID,
        {
          actorKind: "plugin",
          attribution: {
            actorKind: "plugin",
            actorId: CARRIER_ADMIN_ACTOR_ID,
            recordedBy: CARRIER_ADMIN_RECORDED_BY,
            onBehalfOf: `companion:${ownerId}`,
            delegationRef: CARRIER_ADMIN_DELEGATION_REF,
          },
        },
      );
    } catch {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_CREATE_FAILED, "创建工具载体失败，请人工检查 BOT 列表。");
    }
    if (!created.ok) {
      throw new CarrierAdminError(
        409,
        CARRIER_ADMIN_ERROR_CODES.CARRIER_CREATE_FAILED,
        "创建工具载体失败，请人工检查是否已存在同名 BOT。",
      );
    }
    const after = this.#carriers(false);
    if (after.length !== 1 || after[0]!.botId !== created.data.botId) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.CARRIER_CONFLICT, "工具载体创建后状态不一致，请人工检查。");
    }
    return Object.freeze({ ok: true as const, created: true, carrier: summarizeCarrier(after[0]!), ownerId });
  }

  // ── grant ─────────────────────────────────────────────────────────────

  grant(input: CarrierAdminGrantInput): CarrierAdminGrantResult {
    const parsed = parseCarrierAdminGrantRequest(input);
    const ownerId = this.#owner();
    const carrier = this.#requireCarrier();
    const runtime = this.#createRuntime(carrier, ownerId);
    try {
      const grant = runtime.grantRead({
        tools: [...parsed.tools],
        ...(parsed.scopes !== undefined ? { scopes: [...parsed.scopes] } : {}),
        expiresInMs: parsed.expiresInMs ?? CARRIER_ADMIN_DEFAULT_EXPIRES_IN_MS,
        ...(parsed.grantId !== undefined ? { grantId: parsed.grantId } : {}),
      });
      return Object.freeze({ ok: true as const, grant });
    } catch (error) {
      throw fromRuntimeError(error);
    } finally {
      this.#releaseRuntime(runtime);
    }
  }

  // ── revoke ────────────────────────────────────────────────────────────

  revoke(input: CarrierAdminRevokeInput): CarrierAdminRevokeResult {
    const parsed = parseCarrierAdminRevokeRequest(input);
    const ownerId = this.#owner();
    const carrier = this.#requireCarrier();
    let latest: ToolCarrierGrantRecord | null;
    try {
      latest = this.#storage.toolCarrier.readGrant(parsed.grantId);
    } catch {
      throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "cannot read grant state");
    }
    if (
      latest === null
      || latest.ownerId !== ownerId
      || latest.brokerBotId !== carrier.botId
    ) {
      throw new CarrierAdminError(404, CARRIER_ADMIN_ERROR_CODES.GRANT_NOT_FOUND, "未找到该授权。");
    }
    if (parsed.version !== undefined && parsed.version !== latest.version) {
      throw new CarrierAdminError(409, CARRIER_ADMIN_ERROR_CODES.GRANT_VERSION_MISMATCH, "授权版本不匹配，请先查看当前授权。");
    }
    const runtime = this.#createRuntime(carrier, ownerId);
    let revoked: boolean;
    try {
      revoked = runtime.revoke(parsed.grantId, parsed.version);
    } catch (error) {
      throw fromRuntimeError(error);
    } finally {
      this.#releaseRuntime(runtime);
    }
    if (!revoked) {
      throw new CarrierAdminError(
        409,
        parsed.version !== undefined
          ? CARRIER_ADMIN_ERROR_CODES.GRANT_VERSION_MISMATCH
          : CARRIER_ADMIN_ERROR_CODES.GRANT_REVOKE_FAILED,
        "撤销授权失败，请刷新后重试。",
      );
    }
    return Object.freeze({
      ok: true as const,
      revoked: true as const,
      grantId: latest.grantId,
      version: latest.version,
    });
  }

  // ── invoke ────────────────────────────────────────────────────────────

  #latestGrants(ownerId: string, brokerBotId: string): ToolCarrierGrantRecord[] {
    let rows: readonly ToolCarrierGrantRecord[];
    try {
      rows = this.#storage.toolCarrier.listGrants({ ownerId, brokerBotId, includeRevoked: true });
    } catch {
      throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "cannot read grant state");
    }
    const latestByGrantId = new Map<string, ToolCarrierGrantRecord>();
    for (const row of rows) {
      const current = latestByGrantId.get(row.grantId);
      if (current === undefined || row.version > current.version) latestByGrantId.set(row.grantId, row);
    }
    return [...latestByGrantId.values()].sort(newerFirst);
  }

  async invoke(input: CarrierAdminInvokeInput): Promise<CarrierAdminInvokeResult> {
    const parsed = parseCarrierAdminInvokeRequest(input);
    const ownerId = this.#owner();
    const carrier = this.#requireCarrier();
    const runtime = this.#createRuntime(carrier, ownerId);
    const now = this.#now();
    if (typeof now !== "number" || !Number.isFinite(now)) {
      this.#releaseRuntime(runtime);
      throw new CarrierAdminError(500, CARRIER_ADMIN_ERROR_CODES.CARRIER_ADMIN_FAILED, "carrier clock unavailable");
    }
    try {
      const requiredScope = requiredScopeFor(parsed.tool);
      const latest = this.#latestGrants(ownerId, carrier.botId);
      const active = latest.filter((row) => row.revokedAt === null && row.expiresAt > now);
      const covering = active.find((row) =>
        row.tools.includes(parsed.tool)
        && (requiredScope === null || row.scopes.includes(requiredScope))
      );
      // Prefer the newest active grant covering the tool; otherwise let the core produce the
      // authoritative audited denial (TOOL_NOT_GRANTED / GRANT_REVOKED / GRANT_EXPIRED / ...).
      const selected = covering ?? active[0] ?? latest[0] ?? null;
      const grantId = selected?.grantId ?? `carrier-no-grant-${randomUUID()}`;
      const grantVersion = selected?.version ?? 1;

      // Fixed server-side caller identity: owner = Companion profile id, companion = same profile.
      // No caller-supplied owner/companion/broker/grant ids are accepted from the request body.
      const request: CarrierCallRequest = {
        schemaVersion: 1,
        caller: {
          ownerId,
          companionId: ownerId,
          conversationId: parsed.conversationId,
          turnId: parsed.turnId,
          requestId: parsed.requestId,
        },
        grantId,
        grantVersion,
        tool: parsed.tool,
        scope: scopeFor(parsed.tool),
        arguments: parsed.args ?? {},
        purpose: parsed.purpose ?? "desktop companion read-only tool request",
      };
      const result = await runtime.invokeForCompanion(request);
      return Object.freeze({ ok: true as const, result });
    } catch (error) {
      throw fromRuntimeError(error);
    } finally {
      this.#releaseRuntime(runtime);
    }
  }
}

/** Build the trusted host admin service (no DB/runtime access happens in the constructor). */
export function createCarrierAdminService(options: CarrierAdminOptions): CarrierAdminService {
  return new CarrierAdminService(options);
}
