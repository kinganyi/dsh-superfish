/**
 * Tool carrier durable authority store (control DB, migration 0022).
 *
 * Three dedicated, append-oriented ledgers — never the generic `sf_audit` table:
 *  - `sf_tool_carrier_grants`: write-once grant revisions. Only a one-way revocation may
 *    set `revoked_at`/`updated_at`; rows are never deleted or edited in place.
 *  - `sf_tool_carrier_audit`: append-only permission decisions. No column exists for a
 *    token, raw arguments, raw output, raw error or stack. Input keys are whitelisted.
 *  - `sf_tool_carrier_spent`: append-only SHA-256 digests of consumed requests/tokens,
 *    used by `tool-carrier-persistence.ts` for replay denial across restarts.
 *
 * This module only wraps the existing control `SqlDatabase` handle; it never opens a
 * second connection. There is deliberately no update/delete API for audit or spent rows.
 */
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export type ToolCarrierToolKind = "read" | "write" | "approval" | "publish" | "control";
export type ToolCarrierDecision = "success" | "denied" | "confirmation_required" | "error";

export type ToolCarrierStoreErrorCode =
  | "INVALID_GRANT"
  | "INVALID_AUDIT"
  | "INVALID_SPENT"
  | "INVALID_QUERY"
  | "GRANT_VERSION_CONFLICT";

export class ToolCarrierStoreError extends Error {
  readonly code: ToolCarrierStoreErrorCode;

  constructor(code: ToolCarrierStoreErrorCode, message: string) {
    super(message);
    this.name = "ToolCarrierStoreError";
    this.code = code;
  }
}

export interface ToolCarrierGrantInput {
  readonly grantId: string;
  readonly ownerId: string;
  readonly brokerBotId: string;
  readonly tools: readonly string[];
  readonly scopes: readonly string[];
  readonly version: number;
  readonly expiresAt: number;
  readonly oneTime: boolean;
  readonly createdAt: string;
}

export interface ToolCarrierGrantRecord {
  readonly id: number;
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

export interface ToolCarrierGrantQuery {
  readonly grantId?: string;
  readonly ownerId?: string;
  readonly brokerBotId?: string;
  /** Default true: revoked revisions stay visible as history. */
  readonly includeRevoked?: boolean;
}

export interface ToolCarrierAuditInput {
  readonly auditId: string;
  readonly grantId: string;
  readonly grantVersion: number | null;
  readonly brokerBotId: string;
  readonly ownerId: string;
  readonly companionId: string;
  readonly conversationId: string;
  readonly turnId: string;
  readonly requestId: string;
  readonly tool: string;
  readonly toolKind: ToolCarrierToolKind | null;
  readonly scope: readonly string[];
  readonly decision: ToolCarrierDecision;
  readonly code: string;
  readonly argumentsDigest: string | null;
  readonly occurredAt: string;
}

export interface ToolCarrierAuditRecord extends ToolCarrierAuditInput {
  readonly seq: number;
}

export interface ToolCarrierAuditQuery {
  /** 1..1000, default 100. Rows are returned in ascending `seq` (append) order. */
  readonly limit?: number;
  /** Only rows with `seq > sinceSeq`. */
  readonly sinceSeq?: number;
  readonly grantId?: string;
  readonly grantVersion?: number;
  readonly brokerBotId?: string;
  readonly ownerId?: string;
  readonly companionId?: string;
  readonly conversationId?: string;
  readonly requestId?: string;
  readonly tool?: string;
  readonly decision?: ToolCarrierDecision;
}

export interface ToolCarrierSpentInput {
  readonly requestDigest: string;
  readonly tokenDigest: string;
  readonly grantId: string;
  readonly grantVersion: number;
  readonly oneTime: boolean;
  readonly spentAt: string;
}

export interface ToolCarrierSpentRecord extends ToolCarrierSpentInput {
  readonly id: number;
}

const MAX_ID_CHARS = 128;
const MAX_SCOPE_ITEMS = 32;
const MAX_GRANT_TOOLS = 64;
const MAX_GRANT_SCOPES = 64;
const DEFAULT_AUDIT_LIMIT = 100;
const MAX_AUDIT_LIMIT = 1000;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const WHITESPACE = /\s/;
const SHA256_DIGEST = /^sha256:[0-9a-f]{64}$/;
const RESULT_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

const TOOL_KINDS: readonly ToolCarrierToolKind[] = Object.freeze([
  "read", "write", "approval", "publish", "control",
]);
const DECISIONS: readonly ToolCarrierDecision[] = Object.freeze([
  "success", "denied", "confirmation_required", "error",
]);

const GRANT_INPUT_KEYS = [
  "grantId", "ownerId", "brokerBotId", "tools", "scopes", "version", "expiresAt", "oneTime", "createdAt",
] as const;
const GRANT_QUERY_KEYS = ["grantId", "ownerId", "brokerBotId", "includeRevoked"] as const;
const AUDIT_INPUT_KEYS = [
  "auditId", "grantId", "grantVersion", "brokerBotId", "ownerId", "companionId",
  "conversationId", "turnId", "requestId", "tool", "toolKind", "scope",
  "decision", "code", "argumentsDigest", "occurredAt",
] as const;
const AUDIT_QUERY_KEYS = [
  "limit", "sinceSeq", "grantId", "grantVersion", "brokerBotId", "ownerId", "companionId",
  "conversationId", "requestId", "tool", "decision",
] as const;
const SPENT_INPUT_KEYS = [
  "requestDigest", "tokenDigest", "grantId", "grantVersion", "oneTime", "spentAt",
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

function assertExactKeys(
  rec: Record<string, unknown>,
  allowed: readonly string[],
  code: ToolCarrierStoreErrorCode,
  label: string,
): void {
  for (const key of Object.keys(rec)) {
    if (!allowed.includes(key)) {
      throw new ToolCarrierStoreError(code, `${label} contains unsupported field "${key}".`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(rec, key)) {
      throw new ToolCarrierStoreError(code, `${label} is missing required field "${key}".`);
    }
  }
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === "string"
    && value.length >= 1
    && value.length <= max
    && value.trim().length > 0
    && !CONTROL_CHARS.test(value);
}

function isBoundedIdentifier(value: unknown, max: number): value is string {
  return isBoundedText(value, max) && !WHITESPACE.test(value);
}

function isOptionalText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !CONTROL_CHARS.test(value);
}

function isScopeToken(value: unknown): value is string {
  return isBoundedIdentifier(value, MAX_ID_CHARS) && !/[*?]/.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 24) return false;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString() === value;
}

function assertIso(value: unknown, code: ToolCarrierStoreErrorCode, label: string): string {
  if (!isIsoTimestamp(value)) {
    throw new ToolCarrierStoreError(code, `${label} must be a canonical UTC ISO-8601 timestamp.`);
  }
  return value;
}

function assertDigest(value: unknown, code: ToolCarrierStoreErrorCode, label: string): string {
  if (typeof value !== "string" || !SHA256_DIGEST.test(value)) {
    throw new ToolCarrierStoreError(code, `${label} must be a sha256:<64 hex> digest.`);
  }
  return value;
}

function requireIdentifier(
  value: unknown,
  code: ToolCarrierStoreErrorCode,
  label: string,
): string {
  if (!isBoundedIdentifier(value, MAX_ID_CHARS)) {
    throw new ToolCarrierStoreError(code, `${label} must be a bounded non-empty identifier.`);
  }
  return value;
}

function requireText(
  value: unknown,
  code: ToolCarrierStoreErrorCode,
  label: string,
): string {
  if (!isBoundedText(value, MAX_ID_CHARS)) {
    throw new ToolCarrierStoreError(code, `${label} must be a bounded non-empty string.`);
  }
  return value;
}

function requirePositiveInt(
  value: unknown,
  code: ToolCarrierStoreErrorCode,
  label: string,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new ToolCarrierStoreError(code, `${label} must be a positive safe integer.`);
  }
  return value;
}

function requireStringArray(
  value: unknown,
  options: {
    readonly min: number;
    readonly max: number;
    readonly code: ToolCarrierStoreErrorCode;
    readonly label: string;
    readonly validate: (item: unknown) => item is string;
  },
): readonly string[] {
  if (!Array.isArray(value) || value.length < options.min || value.length > options.max) {
    throw new ToolCarrierStoreError(options.code, `${options.label} must be an array of valid length.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (!options.validate(item)) {
      throw new ToolCarrierStoreError(options.code, `${options.label} contains an invalid item.`);
    }
    if (seen.has(item)) {
      throw new ToolCarrierStoreError(options.code, `${options.label} must not contain duplicates.`);
    }
    seen.add(item);
    out.push(item);
  }
  return Object.freeze(out);
}

function parseJsonStringArray(text: unknown): readonly string[] {
  const parsed = JSON.parse(String(text)) as unknown;
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new ToolCarrierStoreError("INVALID_GRANT", "Stored grant JSON array is malformed.");
  }
  return Object.freeze([...parsed] as string[]);
}

function mapGrantRow(row: Record<string, unknown>): ToolCarrierGrantRecord {
  return Object.freeze({
    id: Number(row.id),
    grantId: String(row.grant_id),
    ownerId: String(row.owner_id),
    brokerBotId: String(row.broker_bot_id),
    tools: parseJsonStringArray(row.tools_json),
    scopes: parseJsonStringArray(row.scopes_json),
    version: Number(row.version),
    expiresAt: Number(row.expires_at),
    oneTime: Number(row.one_time) === 1,
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : String(row.revoked_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  });
}

function mapAuditRow(row: Record<string, unknown>): ToolCarrierAuditRecord {
  return Object.freeze({
    seq: Number(row.seq),
    auditId: String(row.audit_id),
    grantId: String(row.grant_id),
    grantVersion: row.grant_version === null || row.grant_version === undefined ? null : Number(row.grant_version),
    brokerBotId: String(row.broker_bot_id),
    ownerId: String(row.owner_id),
    companionId: String(row.companion_id),
    conversationId: String(row.conversation_id),
    turnId: String(row.turn_id),
    requestId: String(row.request_id),
    tool: String(row.tool),
    toolKind: row.tool_kind === null || row.tool_kind === undefined
      ? null
      : String(row.tool_kind) as ToolCarrierToolKind,
    scope: parseJsonStringArray(row.scopes_json),
    decision: String(row.decision) as ToolCarrierDecision,
    code: String(row.code),
    argumentsDigest: row.args_digest === null || row.args_digest === undefined
      ? null
      : String(row.args_digest),
    occurredAt: String(row.occurred_at),
  });
}

function mapSpentRow(row: Record<string, unknown>): ToolCarrierSpentRecord {
  return Object.freeze({
    id: Number(row.id),
    requestDigest: String(row.request_digest),
    tokenDigest: String(row.token_digest),
    grantId: String(row.grant_id),
    grantVersion: Number(row.grant_version),
    oneTime: Number(row.one_time) === 1,
    spentAt: String(row.spent_at),
  });
}

export class ToolCarrierStore {
  readonly #db: SqlDatabase;

  constructor(db: SqlDatabase) {
    this.#db = db;
  }

  // ── Grants ───────────────────────────────────────────────────────────────

  /**
   * Insert a new immutable grant revision. The version must be strictly greater than every
   * existing revision for the same grantId; duplicates/older versions are rejected.
   */
  insertGrant(input: ToolCarrierGrantInput): ToolCarrierGrantRecord {
    if (!isPlainRecord(input)) {
      throw new ToolCarrierStoreError("INVALID_GRANT", "Grant input must be a plain object.");
    }
    assertExactKeys(input, GRANT_INPUT_KEYS, "INVALID_GRANT", "Grant");
    const grantId = requireText(input.grantId, "INVALID_GRANT", "grantId");
    const ownerId = requireText(input.ownerId, "INVALID_GRANT", "ownerId");
    const brokerBotId = requireText(input.brokerBotId, "INVALID_GRANT", "brokerBotId");
    const tools = requireStringArray(input.tools, {
      min: 1,
      max: MAX_GRANT_TOOLS,
      code: "INVALID_GRANT",
      label: "tools",
      validate: (item): item is string => isBoundedIdentifier(item, MAX_ID_CHARS),
    });
    const scopes = requireStringArray(input.scopes, {
      min: 0,
      max: MAX_GRANT_SCOPES,
      code: "INVALID_GRANT",
      label: "scopes",
      validate: isScopeToken,
    });
    const version = requirePositiveInt(input.version, "INVALID_GRANT", "version");
    if (typeof input.expiresAt !== "number" || !Number.isSafeInteger(input.expiresAt) || input.expiresAt < 0) {
      throw new ToolCarrierStoreError("INVALID_GRANT", "expiresAt must be a non-negative safe integer.");
    }
    if (typeof input.oneTime !== "boolean") {
      throw new ToolCarrierStoreError("INVALID_GRANT", "oneTime must be a boolean.");
    }
    const createdAt = assertIso(input.createdAt, "INVALID_GRANT", "createdAt");
    const expiresAt = input.expiresAt;
    const oneTime = input.oneTime ? 1 : 0;
    const toolsJson = JSON.stringify(tools);
    const scopesJson = JSON.stringify(scopes);
    return inImmediateTx(this.#db, () => {
      const latest = this.#db.prepare(
        "SELECT COALESCE(MAX(version), 0) AS v FROM sf_tool_carrier_grants WHERE grant_id = ?",
      ).get(grantId);
      const latestVersion = Number(latest?.v ?? 0);
      if (version <= latestVersion) {
        throw new ToolCarrierStoreError(
          "GRANT_VERSION_CONFLICT",
          "Grant revision must strictly increase version for the same grantId.",
        );
      }
      const result = this.#db.prepare(
        "INSERT INTO sf_tool_carrier_grants "
        + "(grant_id, version, broker_bot_id, owner_id, tools_json, scopes_json, expires_at, one_time, revoked_at, created_at, updated_at) "
        + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)",
      ).run(grantId, version, brokerBotId, ownerId, toolsJson, scopesJson, expiresAt, oneTime, createdAt, createdAt);
      const row = this.#db.prepare("SELECT * FROM sf_tool_carrier_grants WHERE id = ?")
        .get(Number(result.lastInsertRowid)) as Record<string, unknown> | undefined;
      if (!row) throw new ToolCarrierStoreError("INVALID_GRANT", "Inserted grant row could not be read back.");
      return mapGrantRow(row);
    });
  }

  /**
   * One-way revocation of the current (highest) revision, or of `version` only when it is the
   * current one (mirrors `ToolCarrierCore.revokeGrant`). Already-revoked rows keep their first
   * revocation timestamp untouched. Returns false when no matching current revision exists.
   */
  revokeGrant(grantId: string, revokedAt: string, version?: number): boolean {
    if (!isBoundedText(grantId, MAX_ID_CHARS)) return false;
    const at = assertIso(revokedAt, "INVALID_GRANT", "revokedAt");
    if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1)) {
      throw new ToolCarrierStoreError("INVALID_GRANT", "version must be a positive safe integer when provided.");
    }
    return inImmediateTx(this.#db, () => {
      const latest = this.#db.prepare(
        "SELECT * FROM sf_tool_carrier_grants WHERE grant_id = ? ORDER BY version DESC LIMIT 1",
      ).get(grantId) as Record<string, unknown> | undefined;
      if (!latest) return false;
      if (version !== undefined && Number(latest.version) !== version) return false;
      if (latest.revoked_at !== null && latest.revoked_at !== undefined) return true;
      this.#db.prepare(
        "UPDATE sf_tool_carrier_grants SET revoked_at = ?, updated_at = ? WHERE id = ? AND revoked_at IS NULL",
      ).run(at, at, Number(latest.id));
      return true;
    });
  }

  /** Latest revision when `version` is omitted; a specific historical revision otherwise. */
  readGrant(grantId: string, version?: number): ToolCarrierGrantRecord | null {
    if (!isBoundedText(grantId, MAX_ID_CHARS)) return null;
    if (version !== undefined) {
      if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
        throw new ToolCarrierStoreError("INVALID_QUERY", "version must be a positive safe integer.");
      }
      const row = this.#db.prepare(
        "SELECT * FROM sf_tool_carrier_grants WHERE grant_id = ? AND version = ?",
      ).get(grantId, version) as Record<string, unknown> | undefined;
      return row ? mapGrantRow(row) : null;
    }
    const row = this.#db.prepare(
      "SELECT * FROM sf_tool_carrier_grants WHERE grant_id = ? ORDER BY version DESC LIMIT 1",
    ).get(grantId) as Record<string, unknown> | undefined;
    return row ? mapGrantRow(row) : null;
  }

  /** Full revision history in ascending (grantId, version) order; frozen snapshot. */
  listGrants(query: ToolCarrierGrantQuery = {}): readonly ToolCarrierGrantRecord[] {
    if (!isPlainRecord(query)) {
      throw new ToolCarrierStoreError("INVALID_QUERY", "Grant query must be a plain object.");
    }
    for (const key of Object.keys(query)) {
      if (!GRANT_QUERY_KEYS.includes(key as (typeof GRANT_QUERY_KEYS)[number])) {
        throw new ToolCarrierStoreError("INVALID_QUERY", `Grant query contains unsupported field "${key}".`);
      }
    }
    const where: string[] = [];
    const params: unknown[] = [];
    for (const key of ["grantId", "ownerId", "brokerBotId"] as const) {
      const value = query[key];
      if (value === undefined) continue;
      if (!isBoundedText(value, MAX_ID_CHARS)) {
        throw new ToolCarrierStoreError("INVALID_QUERY", `${key} filter is invalid.`);
      }
      where.push(`${key === "grantId" ? "grant_id" : key === "ownerId" ? "owner_id" : "broker_bot_id"} = ?`);
      params.push(value);
    }
    if (query.includeRevoked !== undefined) {
      if (typeof query.includeRevoked !== "boolean") {
        throw new ToolCarrierStoreError("INVALID_QUERY", "includeRevoked must be a boolean.");
      }
      if (!query.includeRevoked) where.push("revoked_at IS NULL");
    }
    const sql = "SELECT * FROM sf_tool_carrier_grants"
      + (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "")
      + " ORDER BY grant_id ASC, version ASC";
    const rows = this.#db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return Object.freeze(rows.map(mapGrantRow));
  }

  // ── Audit (append-only) ──────────────────────────────────────────────────

  appendAudit(input: ToolCarrierAuditInput): ToolCarrierAuditRecord {
    if (!isPlainRecord(input)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "Audit input must be a plain object.");
    }
    for (const key of Object.keys(input)) {
      if (!AUDIT_INPUT_KEYS.includes(key as (typeof AUDIT_INPUT_KEYS)[number])) {
        throw new ToolCarrierStoreError(
          "INVALID_AUDIT",
          `Audit input contains unsupported field "${key}" (tokens, raw arguments, raw results and stacks are never persisted).`,
        );
      }
    }
    for (const key of AUDIT_INPUT_KEYS) {
      if (!Object.hasOwn(input, key)) {
        throw new ToolCarrierStoreError("INVALID_AUDIT", `Audit input is missing required field "${key}".`);
      }
    }
    const auditId = requireIdentifier(input.auditId, "INVALID_AUDIT", "auditId");
    const grantId = requireText(input.grantId, "INVALID_AUDIT", "grantId");
    let grantVersion: number | null = null;
    if (input.grantVersion !== null) {
      grantVersion = requirePositiveInt(input.grantVersion, "INVALID_AUDIT", "grantVersion");
    }
    const brokerBotId = requireText(input.brokerBotId, "INVALID_AUDIT", "brokerBotId");
    if (!isOptionalText(input.ownerId, MAX_ID_CHARS)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "ownerId must be a bounded string (empty allowed for rejected calls).");
    }
    if (!isOptionalText(input.companionId, MAX_ID_CHARS)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "companionId must be a bounded string (empty allowed for rejected calls).");
    }
    if (!isOptionalText(input.conversationId, MAX_ID_CHARS)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "conversationId must be a bounded string (empty allowed for rejected calls).");
    }
    if (!isOptionalText(input.turnId, MAX_ID_CHARS)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "turnId must be a bounded string (empty allowed for rejected calls).");
    }
    if (!isOptionalText(input.requestId, MAX_ID_CHARS)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "requestId must be a bounded string (empty allowed for rejected calls).");
    }
    const tool = requireIdentifier(input.tool, "INVALID_AUDIT", "tool");
    let toolKind: ToolCarrierToolKind | null = null;
    if (input.toolKind !== null) {
      if (typeof input.toolKind !== "string" || !TOOL_KINDS.includes(input.toolKind)) {
        throw new ToolCarrierStoreError("INVALID_AUDIT", "toolKind is invalid.");
      }
      toolKind = input.toolKind;
    }
    const scope = requireStringArray(input.scope, {
      min: 0,
      max: MAX_SCOPE_ITEMS,
      code: "INVALID_AUDIT",
      label: "scope",
      validate: isScopeToken,
    });
    if (typeof input.decision !== "string" || !DECISIONS.includes(input.decision)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "decision is invalid.");
    }
    if (typeof input.code !== "string" || !RESULT_CODE.test(input.code)) {
      throw new ToolCarrierStoreError("INVALID_AUDIT", "code must be an uppercase result code.");
    }
    let argumentsDigest: string | null = null;
    if (input.argumentsDigest !== null) {
      argumentsDigest = assertDigest(input.argumentsDigest, "INVALID_AUDIT", "argumentsDigest");
    }
    const occurredAt = assertIso(input.occurredAt, "INVALID_AUDIT", "occurredAt");
    const scopeJson = JSON.stringify(scope);
    const result = this.#db.prepare(
      "INSERT INTO sf_tool_carrier_audit "
      + "(audit_id, grant_id, grant_version, broker_bot_id, owner_id, companion_id, conversation_id, turn_id, request_id, "
      + "tool, tool_kind, scopes_json, decision, code, args_digest, occurred_at) "
      + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      auditId, grantId, grantVersion, brokerBotId, input.ownerId, input.companionId,
      input.conversationId, input.turnId, input.requestId, tool, toolKind, scopeJson,
      input.decision, input.code, argumentsDigest, occurredAt,
    );
    return Object.freeze({
      seq: Number(result.lastInsertRowid),
      auditId,
      grantId,
      grantVersion,
      brokerBotId,
      ownerId: input.ownerId,
      companionId: input.companionId,
      conversationId: input.conversationId,
      turnId: input.turnId,
      requestId: input.requestId,
      tool,
      toolKind,
      scope,
      decision: input.decision,
      code: input.code,
      argumentsDigest,
      occurredAt,
    });
  }

  /** Highest persisted audit sequence (0 when empty); lets a restarted core continue audit ids. */
  lastAuditSeq(): number {
    const row = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM sf_tool_carrier_audit").get();
    const value = Number(row?.m ?? 0);
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  }

  listAudit(query: ToolCarrierAuditQuery = {}): readonly ToolCarrierAuditRecord[] {
    if (!isPlainRecord(query)) {
      throw new ToolCarrierStoreError("INVALID_QUERY", "Audit query must be a plain object.");
    }
    for (const key of Object.keys(query)) {
      if (!AUDIT_QUERY_KEYS.includes(key as (typeof AUDIT_QUERY_KEYS)[number])) {
        throw new ToolCarrierStoreError("INVALID_QUERY", `Audit query contains unsupported field "${key}".`);
      }
    }
    const where: string[] = [];
    const params: unknown[] = [];
    const addEq = (column: string, value: unknown): void => {
      if (value !== undefined) {
        where.push(`${column} = ?`);
        params.push(value);
      }
    };
    const limitRaw = query.limit ?? DEFAULT_AUDIT_LIMIT;
    if (typeof limitRaw !== "number" || !Number.isSafeInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_AUDIT_LIMIT) {
      throw new ToolCarrierStoreError("INVALID_QUERY", `limit must be an integer within [1, ${MAX_AUDIT_LIMIT}].`);
    }
    if (query.sinceSeq !== undefined) {
      if (typeof query.sinceSeq !== "number" || !Number.isSafeInteger(query.sinceSeq) || query.sinceSeq < 0) {
        throw new ToolCarrierStoreError("INVALID_QUERY", "sinceSeq must be a non-negative safe integer.");
      }
      where.push("seq > ?");
      params.push(query.sinceSeq);
    }
    const textFilters: Array<[keyof ToolCarrierAuditQuery, string, boolean]> = [
      ["grantId", "grant_id", false],
      ["brokerBotId", "broker_bot_id", false],
      ["ownerId", "owner_id", true],
      ["companionId", "companion_id", true],
      ["conversationId", "conversation_id", true],
      ["requestId", "request_id", true],
      ["tool", "tool", false],
    ];
    for (const [key, column, allowEmpty] of textFilters) {
      const value = query[key];
      if (value === undefined) continue;
      const valid = allowEmpty ? isOptionalText(value, MAX_ID_CHARS) : isBoundedText(value, MAX_ID_CHARS);
      if (!valid) throw new ToolCarrierStoreError("INVALID_QUERY", `${key} filter is invalid.`);
      addEq(column, value);
    }
    if (query.grantVersion !== undefined) {
      addEq("grant_version", requirePositiveInt(query.grantVersion, "INVALID_QUERY", "grantVersion"));
    }
    if (query.decision !== undefined) {
      const decision = query.decision as string;
      if (!DECISIONS.includes(decision as ToolCarrierDecision)) {
        throw new ToolCarrierStoreError("INVALID_QUERY", "decision filter is invalid.");
      }
      addEq("decision", decision);
    }
    const sql = "SELECT * FROM sf_tool_carrier_audit"
      + (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "")
      + " ORDER BY seq ASC LIMIT ?";
    params.push(limitRaw);
    const rows = this.#db.prepare(sql).all(...params) as Array<Record<string, unknown>>;
    return Object.freeze(rows.map(mapAuditRow));
  }

  // ── Spent ledger (append-only) ───────────────────────────────────────────

  appendSpent(input: ToolCarrierSpentInput): ToolCarrierSpentRecord {
    if (!isPlainRecord(input)) {
      throw new ToolCarrierStoreError("INVALID_SPENT", "Spent input must be a plain object.");
    }
    assertExactKeys(input, SPENT_INPUT_KEYS, "INVALID_SPENT", "Spent");
    const requestDigest = assertDigest(input.requestDigest, "INVALID_SPENT", "requestDigest");
    const tokenDigest = assertDigest(input.tokenDigest, "INVALID_SPENT", "tokenDigest");
    const grantId = requireText(input.grantId, "INVALID_SPENT", "grantId");
    const grantVersion = requirePositiveInt(input.grantVersion, "INVALID_SPENT", "grantVersion");
    if (typeof input.oneTime !== "boolean") {
      throw new ToolCarrierStoreError("INVALID_SPENT", "oneTime must be a boolean.");
    }
    const spentAt = assertIso(input.spentAt, "INVALID_SPENT", "spentAt");
    const oneTime = input.oneTime ? 1 : 0;
    const result = this.#db.prepare(
      "INSERT INTO sf_tool_carrier_spent (request_digest, token_digest, grant_id, grant_version, one_time, spent_at) "
      + "VALUES (?, ?, ?, ?, ?, ?)",
    ).run(requestDigest, tokenDigest, grantId, grantVersion, oneTime, spentAt);
    return Object.freeze({
      id: Number(result.lastInsertRowid),
      requestDigest,
      tokenDigest,
      grantId,
      grantVersion,
      oneTime: input.oneTime,
      spentAt,
    });
  }

  listSpent(): readonly ToolCarrierSpentRecord[] {
    const rows = this.#db.prepare("SELECT * FROM sf_tool_carrier_spent ORDER BY id ASC")
      .all() as Array<Record<string, unknown>>;
    return Object.freeze(rows.map(mapSpentRow));
  }
}
