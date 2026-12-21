/**
 * Companion capability registry / owner-policy store (control database, migration 0030 / v45).
 *
 * TRUSTED HOST KERNEL ONLY. This store keeps an immutable catalog of capability manifests and an
 * append-only history of the bound owner's policy versions. It performs NO tool discovery, NO
 * invocation/execution, NO routing, NO HTTP/UI, NO grant-token issuance and NO call counting. A
 * future Host Gateway is expected to call `resolveCapabilityPolicy()` for the exact requested
 * scope before any invocation and treat `outcome` / `autoAllowed` / `approvalRequired` as the
 * pre-call gate.
 *
 * Trust boundary:
 *   - `options.ownerId` is the host-authenticated human owner; the first open binds the store's
 *     singleton binding table and a later mismatching owner is rejected.
 *   - `registerCapability` is the trusted host registry entrypoint (audit actor `host:registry`).
 *     Callers cannot supply id, stableKey, riskFloor or timestamps other than an explicit clock.
 *   - `configureCapabilityOwner` is the bound-owner entrypoint (audit actor `owner:<ownerId>`).
 *     It never accepts actor, ownerId, riskClass, riskFloor, configVersion or approvedBy fields.
 *   - `resolveCapabilityPolicy` is pure read-only and writes no audit / no state.
 */
import {
  COMPANION_CAPABILITY_LIMITS as LIMITS,
  CompanionCapabilityRegistryError,
  deriveCompanionCapabilityRiskFloor,
  isCompanionCapabilityEffectKind,
  isCompanionCapabilityRiskClass,
  isCompanionCapabilitySource,
  isCompanionCapabilityToolProvider,
  type CompanionCapabilityAuditEvent,
  type CompanionCapabilityBudget,
  type CompanionCapabilityEffectKind,
  type CompanionCapabilityJson,
  type CompanionCapabilityManifest,
  type CompanionCapabilityOwnerConfig,
  type CompanionCapabilityPolicyDecision,
  type CompanionCapabilityPolicyOutcome,
  type CompanionCapabilityReasonCode,
  type CompanionCapabilityRiskClass,
  type CompanionCapabilityRiskFloor,
  type CompanionCapabilitySource,
  type CompanionCapabilityToolProvider,
  type ConfigureCompanionCapabilityOwnerInput,
  type RegisterCompanionCapabilityInput,
} from "../domain/companion-capability-registry.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { generateUlid, nowIso } from "../domain/ids.ts";
import { sha256Hex } from "../domain/hashing.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { strOrNull } from "./store-helpers.ts";
import { registerStoreDatabase } from "./store-database.ts";

type Row = Record<string, unknown>;

export interface CompanionCapabilityRegistryStoreOptions {
  /** Host-authenticated human owner id; persisted once and required to match on later opens. */
  readonly ownerId: string;
  /** ISO timestamp source; injectable for deterministic tests. Canonicalised to UTC milliseconds. */
  readonly now?: () => string;
  /** Capability id factory; defaults to `cp_<ULID>`. Must return a `cp_`-prefixed id. */
  readonly newId?: () => string;
}

export interface ListCompanionCapabilityAuditOptions {
  readonly capabilityId?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface CompanionCapabilityHistoryOptions {
  readonly limit?: number;
  readonly offset?: number;
}

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
/** No raw controls except TAB/LF/CR; no bidi, zero-width/BOM, line/paragraph separators. */
const UNSAFE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const UNSAFE_ANY_CONTROL = /[\u0000-\u001F\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const SOURCE_ID_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TOOL_NAME_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_./-]{0,127}$/;
const SCOPE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:@/-]{0,127}$/;
const CAPABILITY_ID_TOKEN = /^cp_[A-Za-z0-9_-]{1,125}$/;

const REGISTER_KEYS = new Set([
  "sourceId", "toolName", "displayName", "description", "source", "sourceRef",
  "riskClass", "effectKind", "idempotent", "toolProvider", "inputSchema",
  "argsDigestRequired", "enabled", "productionReady", "now",
]);
const REGISTER_FORBIDDEN = new Set([
  "id", "stableKey", "stable_key", "riskFloor", "risk_floor", "ownerId", "owner_id",
  "actor", "role", "author", "registeredAt", "registered_at", "updatedAt", "updated_at",
  "createdAt", "created_at", "token", "secret", "grant", "approvedBy", "approved_by",
  "configVersion", "config_version", "version", "nativeDirect", "native_direct",
]);
const CONFIGURE_KEYS = new Set([
  "capabilityId", "enabled", "allowAuto", "allowedScopes", "budget", "expiresAt", "note",
  "now", "expectedConfigVersion",
]);
const CONFIGURE_FORBIDDEN = new Set([
  "actor", "ownerId", "owner_id", "riskFloor", "risk_floor", "riskClass", "risk_class",
  "effectKind", "effect_kind", "idempotent", "configVersion", "config_version", "version",
  "configuredAt", "configured_at", "configuredBy", "configured_by", "configuredById", "configured_by_id",
  "configuredByKind", "configured_by_kind", "approvedBy", "approved_by", "grant", "token", "secret", "policy",
  "enabledBy", "enabled_by", "id",
]);
const RESOLVE_KEYS = new Set(["scope", "now"]);
const BUDGET_KEYS = new Set(["maxCallsPerWindow", "windowSeconds"]);

function invalid(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_INVALID", message, detail);
}

function forbidden(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_FORBIDDEN", message, detail);
}

function notFound(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_NOT_FOUND", message, detail);
}

function conflict(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_CONFLICT", message, detail);
}

function riskCeiling(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_RISK_CEILING", message, detail);
}

function storageFailed(message: string, detail?: Readonly<Record<string, unknown>>): never {
  throw new CompanionCapabilityRegistryError("CAPABILITY_STORAGE_FAILED", message, detail);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  forbiddenKeys: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (forbiddenKeys.has(key)) {
      forbidden(`${label} 不接受调用方指定 ${key}；归属、风险、版本与审计只能由存储派生`, {
        field: key, key,
      });
    }
    if (!allowed.has(key)) invalid(`${label} 含未知字段：${String(key).slice(0, 64)}`, { field: "key" });
  }
}

function canonicalId(value: unknown, field: string, max: number = LIMITS.idMaxChars): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (value.length === 0 || value.length > max) invalid(`${field} 长度必须为 1..${max}`, { field });
  if (value !== value.trim() || /\s/u.test(value) || UNSAFE_ANY_CONTROL.test(value)) {
    invalid(`${field} 不能包含空白、首尾空格、控制字符或方向覆盖字符`, { field });
  }
  return value;
}

/** Bounded single-line Unicode prose; trimmed; controls/bidi/zero-width rejected. */
function lineText(value: unknown, field: string, max: number, options: { readonly allowEmpty?: boolean } = {}): string {
  if (typeof value !== "string") invalid(`${field} 必须为字符串`, { field });
  if (!value.isWellFormed()) invalid(`${field} 包含非法 UTF-16`, { field });
  if (UNSAFE_TEXT.test(value) || UNSAFE_ANY_CONTROL.test(value)) {
    invalid(`${field} 不能包含控制字符、零宽字符或方向覆盖字符`, { field });
  }
  const text = value.trim();
  if (text.length === 0 && options.allowEmpty !== true) invalid(`${field} 不能为空`, { field });
  if (codePointLength(text) > max) invalid(`${field} 长度不能超过 ${max} 字符`, { field, max });
  return text;
}

function booleanField(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") invalid(`${field} 必须为布尔值`, { field });
  return value;
}

function parseIso(value: unknown, field: string): { readonly iso: string; readonly ms: number } {
  if (typeof value !== "string") invalid(`${field} 必须为 ISO 时间字符串`, { field });
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 64 || !trimmed.isWellFormed() || UNSAFE_ANY_CONTROL.test(trimmed)
    || !ISO_TIMESTAMP.test(trimmed)) {
    invalid(`${field} 必须为合法 ISO 时间字符串`, { field });
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) invalid(`${field} 必须为合法 ISO 时间字符串`, { field });
  let iso: string;
  try {
    iso = new Date(ms).toISOString();
  } catch {
    invalid(`${field} 超出可表示时间范围`, { field });
  }
  return { iso, ms };
}

function resolveClock(rawNow: unknown, clockNow: () => string, field = "now"): { readonly iso: string; readonly ms: number } {
  return parseIso(rawNow === undefined ? clockNow() : rawNow, field);
}

/** Canonical deterministic JSON (object keys sorted) used for the input-schema digest. */
function canonicalJson(value: unknown, depth: number, seen: Set<object>, field: string): string {
  if (depth > LIMITS.inputSchemaMaxDepth) invalid(`${field} 嵌套过深`, { field });
  if (value === null) return "null";
  if (typeof value === "string") {
    if (!value.isWellFormed()) invalid(`${field} 含非法 UTF-16`, { field });
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) invalid(`${field} 含非有限数字`, { field });
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) invalid(`${field} 不得为循环引用`, { field });
    seen.add(value);
    let out = "[";
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) out += ",";
      out += canonicalJson(value[i], depth + 1, seen, field);
    }
    seen.delete(value);
    return `${out}]`;
  }
  if (isPlainRecord(value)) {
    if (seen.has(value)) invalid(`${field} 不得为循环引用`, { field });
    seen.add(value);
    const keys = Object.keys(value).sort();
    let out = "{";
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (!key.isWellFormed()) invalid(`${field} 的键含非法 UTF-16`, { field });
      if (i > 0) out += ",";
      out += `${JSON.stringify(key)}:${canonicalJson(value[key], depth + 1, seen, field)}`;
    }
    seen.delete(value);
    return `${out}}`;
  }
  invalid(`${field} 只能包含 JSON 值`, { field });
}

function parseInputSchema(value: unknown): { readonly canonical: string; readonly digest: string } {
  if (!isPlainRecord(value)) invalid("inputSchema 必须为普通对象", { field: "inputSchema" });
  const canonical = canonicalJson(value, 1, new Set<object>(), "inputSchema");
  if (canonical.length > LIMITS.inputSchemaMaxChars) {
    invalid(`inputSchema 序列化后长度不能超过 ${LIMITS.inputSchemaMaxChars} 字符`, {
      field: "inputSchema", max: LIMITS.inputSchemaMaxChars,
    });
  }
  return { canonical, digest: sha256Hex(canonical) };
}

function parseScopes(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) invalid("allowedScopes 必须为字符串数组", { field: "allowedScopes" });
  if (value.length > LIMITS.maxScopes) invalid(`allowedScopes 最多 ${LIMITS.maxScopes} 项`, { field: "allowedScopes" });
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string") invalid(`allowedScopes[${i}] 必须为字符串`, { field: `allowedScopes[${i}]` });
    if (!item.isWellFormed() || UNSAFE_ANY_CONTROL.test(item) || !SCOPE_TOKEN.test(item)) {
      invalid(`allowedScopes[${i}] 不是合法 scope（禁止通配符 * / ?、空白及控制字符）`, {
        field: `allowedScopes[${i}]`,
      });
    }
    if (seen.has(item)) invalid(`allowedScopes 不得重复：${item}`, { field: "allowedScopes" });
    seen.add(item);
    out.push(item);
  }
  return out;
}

function parseBudget(value: unknown): CompanionCapabilityBudget | null {
  if (value === undefined || value === null) return null;
  if (!isPlainRecord(value)) invalid("budget 必须为普通对象或 null", { field: "budget" });
  for (const key of Object.keys(value)) {
    if (!BUDGET_KEYS.has(key)) invalid(`budget 含未知字段：${String(key).slice(0, 64)}`, { field: "budget" });
  }
  const maxCallsPerWindow = value.maxCallsPerWindow;
  const windowSeconds = value.windowSeconds;
  if (typeof maxCallsPerWindow !== "number" || !Number.isSafeInteger(maxCallsPerWindow)
    || maxCallsPerWindow < 1 || maxCallsPerWindow > LIMITS.maxCallsPerWindowMax) {
    invalid(`budget.maxCallsPerWindow 必须为 1..${LIMITS.maxCallsPerWindowMax} 的整数`, {
      field: "budget.maxCallsPerWindow",
    });
  }
  if (typeof windowSeconds !== "number" || !Number.isSafeInteger(windowSeconds)
    || windowSeconds < 1 || windowSeconds > LIMITS.windowSecondsMax) {
    invalid(`budget.windowSeconds 必须为 1..${LIMITS.windowSecondsMax} 的整数`, {
      field: "budget.windowSeconds",
    });
  }
  return Object.freeze({ maxCallsPerWindow, windowSeconds });
}

function parseManifestEnums(row: Row): {
  readonly source: CompanionCapabilitySource;
  readonly riskClass: CompanionCapabilityRiskClass;
  readonly effectKind: CompanionCapabilityEffectKind;
  readonly riskFloor: CompanionCapabilityRiskFloor;
  readonly toolProvider: CompanionCapabilityToolProvider;
} {
  if (!isCompanionCapabilitySource(row.source) || !isCompanionCapabilityRiskClass(row.risk_class)
    || !isCompanionCapabilityEffectKind(row.effect_kind)
    || (row.risk_floor !== "owner_confirm" && row.risk_floor !== "auto_allowed_candidate")
    || !isCompanionCapabilityToolProvider(row.tool_provider)) {
    storageFailed("capability manifest 数据损坏");
  }
  return {
    source: row.source,
    riskClass: row.risk_class,
    effectKind: row.effect_kind,
    riskFloor: row.risk_floor,
    toolProvider: row.tool_provider,
  };
}

function asManifest(row: Row): CompanionCapabilityManifest {
  const enums = parseManifestEnums(row);
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(row.input_schema_json));
  } catch {
    storageFailed("capability manifest inputSchema 数据损坏");
  }
  if (!isPlainRecord(parsed)) storageFailed("capability manifest inputSchema 数据损坏");
  const canonical = canonicalJson(parsed, 1, new Set<object>(), "inputSchema");
  if (canonical !== String(row.input_schema_json)) storageFailed("capability manifest inputSchema 非规范 JSON");
  return Object.freeze({
    id: String(row.id),
    stableKey: String(row.stable_key),
    sourceId: String(row.source_id),
    toolName: String(row.tool_name),
    displayName: String(row.display_name),
    description: String(row.description),
    source: enums.source,
    sourceRef: String(row.source_ref),
    riskClass: enums.riskClass,
    effectKind: enums.effectKind,
    idempotent: Number(row.idempotent) === 1,
    riskFloor: enums.riskFloor,
    toolProvider: enums.toolProvider,
    inputSchema: Object.freeze(parsed as Record<string, CompanionCapabilityJson>),
    inputSchemaDigest: String(row.input_schema_digest),
    argsDigestRequired: Number(row.args_digest_required) === 1,
    enabled: Number(row.enabled) === 1,
    productionReady: Number(row.production_ready) === 1,
    registeredAt: String(row.registered_at),
    updatedAt: String(row.updated_at),
  });
}

function parseStoredScopes(raw: unknown): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    storageFailed("capability owner config allowedScopes 数据损坏");
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    storageFailed("capability owner config allowedScopes 数据损坏");
  }
  return parsed as string[];
}

function parseStoredBudget(raw: unknown): CompanionCapabilityBudget | null {
  if (raw === null || raw === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    storageFailed("capability owner config budget 数据损坏");
  }
  if (!isPlainRecord(parsed) || typeof parsed.maxCallsPerWindow !== "number"
    || typeof parsed.windowSeconds !== "number") {
    storageFailed("capability owner config budget 数据损坏");
  }
  return Object.freeze({ maxCallsPerWindow: parsed.maxCallsPerWindow, windowSeconds: parsed.windowSeconds });
}

function asOwnerConfig(row: Row): CompanionCapabilityOwnerConfig {
  const scopes = parseStoredScopes(row.allowed_scopes_json);
  const budget = parseStoredBudget(row.budget_json);
  return {
    capabilityId: String(row.capability_id),
    ownerId: String(row.owner_id),
    configVersion: Number(row.config_version),
    enabled: Number(row.enabled) === 1,
    allowAuto: Number(row.allow_auto) === 1,
    allowedScopes: Object.freeze(scopes),
    budget,
    expiresAt: strOrNull(row.expires_at),
    note: strOrNull(row.note),
    configuredAt: String(row.configured_at),
    configuredBy: "owner",
    configuredById: String(row.configured_by_id),
  };
}

function asAudit(row: Row): CompanionCapabilityAuditEvent {
  return Object.freeze({
    seq: Number(row.seq),
    actor: Object.freeze({
      kind: String(row.actor_kind) as "owner" | "host",
      id: String(row.actor_id),
    }),
    action: String(row.action) as "register" | "configure",
    capabilityId: String(row.capability_id),
    targetVersion: Number(row.target_version),
    reason: strOrNull(row.reason),
    at: String(row.at),
  });
}

function canonicalSchema(value: Readonly<Record<string, CompanionCapabilityJson>>): string {
  return canonicalJson(value, 1, new Set<object>(), "inputSchema");
}

interface ValidatedRegister {
  readonly id: string;
  readonly stableKey: string;
  readonly sourceId: string;
  readonly toolName: string;
  readonly displayName: string;
  readonly description: string;
  readonly source: CompanionCapabilitySource;
  readonly sourceRef: string;
  readonly riskClass: CompanionCapabilityRiskClass;
  readonly effectKind: CompanionCapabilityEffectKind;
  readonly idempotent: boolean;
  readonly riskFloor: CompanionCapabilityRiskFloor;
  readonly toolProvider: CompanionCapabilityToolProvider;
  readonly inputSchemaJson: string;
  readonly inputSchemaDigest: string;
  readonly argsDigestRequired: boolean;
  readonly enabled: boolean;
  readonly productionReady: boolean;
  readonly now: string;
}

interface ValidatedConfigure {
  readonly capabilityId: string;
  readonly enabled: boolean;
  readonly allowAuto: boolean;
  readonly allowedScopes: readonly string[];
  readonly scopesJson: string;
  readonly budget: CompanionCapabilityBudget | null;
  readonly budgetJson: string | null;
  readonly expiresAt: string | null;
  readonly expiresMs: number | null;
  readonly note: string | null;
  readonly nowIso: string;
  readonly nowMs: number;
  readonly expectedConfigVersion: number | undefined;
}

/**
 * Append-only capability registry + owner policy resolver. Callers get immutable views and pure
 * decisions; all writes are transactional and validation failures return DomainResult errors with
 * zero persisted state.
 */
export class CompanionCapabilityRegistryStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;
  private readonly newId: () => string;
  private readonly boundAt: string;

  constructor(db: SqlDatabase, options: CompanionCapabilityRegistryStoreOptions) {
    if (!isPlainRecord(options)) invalid("CompanionCapabilityRegistryStore options 缺失或不是普通对象");
    if (options.now !== undefined && typeof options.now !== "function") invalid("now 必须为函数");
    if (options.newId !== undefined && typeof options.newId !== "function") invalid("newId 必须为函数");
    this.db = db;
    this.ownerId = canonicalId(options.ownerId, "ownerId", LIMITS.ownerIdMaxChars);
    this.now = options.now ?? (() => nowIso());
    this.newId = options.newId ?? (() => `cp_${generateUlid()}`);
    this.boundAt = this.initialize();
    registerStoreDatabase(this, db);
  }

  /** Persist/verify the single owner binding; existing binding rows are never rewritten. */
  private initialize(): string {
    ensureMigrations(this.db, "control");
    return inImmediateTx(this.db, () => {
      const identity = this.db.prepare("SELECT owner_id FROM sf_companion_identity WHERE singleton=1").get();
      if (identity && String(identity.owner_id) !== this.ownerId) {
        conflict("能力注册表的 ownerId 与已绑定的 Companion 主人身份不一致", {
          suppliedOwnerId: this.ownerId,
        });
      }
      const existing = this.db.prepare(
        "SELECT owner_id, bound_at FROM sf_companion_capability_owner_binding WHERE singleton=1",
      ).get();
      if (existing) {
        if (String(existing.owner_id) !== this.ownerId) {
          conflict("能力注册表已绑定到其他主人，不能以该 ownerId 打开", {
            suppliedOwnerId: this.ownerId,
          });
        }
        return String(existing.bound_at);
      }
      const boundAt = parseIso(this.now(), "clock.now").iso;
      this.db.prepare(
        "INSERT INTO sf_companion_capability_owner_binding(singleton, owner_id, bound_at) VALUES (1, ?, ?)",
      ).run(this.ownerId, boundAt);
      const seeded = this.db.prepare(
        "SELECT bound_at FROM sf_companion_capability_owner_binding WHERE singleton=1",
      ).get();
      if (!seeded) storageFailed("能力注册表 owner 绑定写入失败");
      return String(seeded.bound_at);
    });
  }

  getBinding(): { readonly ownerId: string; readonly boundAt: string } {
    return { ownerId: this.ownerId, boundAt: this.boundAt };
  }

  private wrapWrite<T>(work: () => T): DomainResult<T> {
    try {
      return okResult(work());
    } catch (error) {
      if (error instanceof CompanionCapabilityRegistryError) {
        return errResult(error.code, error.message, error.detail);
      }
      const message = error instanceof Error ? error.message : "Companion capability registry storage failed";
      if (/UNIQUE constraint failed/i.test(message)) {
        return errResult("CAPABILITY_CONFLICT", "能力注册表写入发生唯一性冲突", { cause: message.slice(0, 300) });
      }
      if (/FOREIGN KEY constraint failed|CHECK constraint failed|invalid companion capability|immutable|cannot be deleted|append-only/i.test(message)) {
        return errResult("CAPABILITY_INVALID", "能力注册表写入被数据库守卫拒绝。", { cause: message.slice(0, 300) });
      }
      return errResult("CAPABILITY_STORAGE_FAILED", "能力注册表存储失败，未写入。", { cause: message.slice(0, 300) });
    }
  }

  private insertAudit(
    actorKind: "owner" | "host",
    actorId: string,
    action: "register" | "configure",
    capabilityId: string,
    targetVersion: number,
    reason: string | null,
    at: string,
  ): void {
    this.db.prepare(
      "INSERT INTO sf_companion_capability_audit(actor_kind, actor_id, action, capability_id, target_version, reason, at) VALUES (?,?,?,?,?,?,?)",
    ).run(actorKind, actorId, action, capabilityId, targetVersion, reason, at);
  }

  private validateRegister(raw: unknown): ValidatedRegister {
    if (!isPlainRecord(raw)) invalid("registerCapability 输入必须为普通对象");
    exactKeys(raw, REGISTER_KEYS, REGISTER_FORBIDDEN, "registerCapability");

    const sourceId = raw.sourceId;
    if (typeof sourceId !== "string" || !SOURCE_ID_TOKEN.test(sourceId)) {
      invalid(`sourceId 必须匹配 ${String(SOURCE_ID_TOKEN)}`, { field: "sourceId" });
    }
    const toolName = raw.toolName;
    if (typeof toolName !== "string" || !TOOL_NAME_TOKEN.test(toolName)) {
      invalid(`toolName 必须匹配 ${String(TOOL_NAME_TOKEN)}`, { field: "toolName" });
    }
    const stableKey = `${sourceId}:${toolName}`;
    if (stableKey.length > LIMITS.stableKeyMaxChars) invalid("stableKey 过长", { field: "stableKey" });

    const displayName = lineText(raw.displayName, "displayName", LIMITS.displayNameMaxChars);
    const description = raw.description === undefined
      ? ""
      : lineText(raw.description, "description", LIMITS.descriptionMaxChars, { allowEmpty: true });
    const sourceRef = lineText(raw.sourceRef, "sourceRef", LIMITS.sourceRefMaxChars);
    if (!isCompanionCapabilitySource(raw.source)) {
      invalid("source 不在 capability source 白名单内", { field: "source" });
    }
    if (!isCompanionCapabilityRiskClass(raw.riskClass)) {
      invalid("riskClass 不在 capability risk 白名单内", { field: "riskClass" });
    }
    if (!isCompanionCapabilityEffectKind(raw.effectKind)) {
      invalid("effectKind 不在 capability effect 白名单内", { field: "effectKind" });
    }
    if (!isCompanionCapabilityToolProvider(raw.toolProvider)) {
      invalid("toolProvider 只接受 host_gateway；不接受 native_direct 或其它直连执行标记", {
        field: "toolProvider",
      });
    }
    if (typeof raw.idempotent !== "boolean") invalid("idempotent 必须为布尔值", { field: "idempotent" });
    const idempotent = raw.idempotent;
    const inputSchema = parseInputSchema(raw.inputSchema);
    const argsDigestRequired = booleanField(raw.argsDigestRequired, "argsDigestRequired", true);
    const enabled = booleanField(raw.enabled, "enabled", true);
    const productionReady = booleanField(raw.productionReady, "productionReady", false);
    const now = parseIso(raw.now === undefined ? this.now() : raw.now, "now").iso;

    const rawId = this.newId();
    if (typeof rawId !== "string" || rawId.length > LIMITS.idMaxChars || !CAPABILITY_ID_TOKEN.test(rawId)) {
      invalid("生成的 capability id 必须匹配 cp_[A-Za-z0-9_-]{1,125}", { field: "id" });
    }
    if (rawId.length < 4) invalid("生成的 capability id 过短", { field: "id" });

    return {
      id: rawId,
      stableKey,
      sourceId,
      toolName,
      displayName,
      description,
      source: raw.source,
      sourceRef,
      riskClass: raw.riskClass,
      effectKind: raw.effectKind,
      idempotent,
      riskFloor: deriveCompanionCapabilityRiskFloor(raw.riskClass, idempotent, raw.effectKind),
      toolProvider: raw.toolProvider,
      inputSchemaJson: inputSchema.canonical,
      inputSchemaDigest: inputSchema.digest,
      argsDigestRequired,
      enabled,
      productionReady,
      now,
    };
  }

  private sameManifest(existing: CompanionCapabilityManifest, candidate: ValidatedRegister): boolean {
    return existing.stableKey === candidate.stableKey
      && existing.sourceId === candidate.sourceId
      && existing.toolName === candidate.toolName
      && existing.displayName === candidate.displayName
      && existing.description === candidate.description
      && existing.source === candidate.source
      && existing.sourceRef === candidate.sourceRef
      && existing.riskClass === candidate.riskClass
      && existing.effectKind === candidate.effectKind
      && existing.idempotent === candidate.idempotent
      && existing.riskFloor === candidate.riskFloor
      && existing.toolProvider === candidate.toolProvider
      && canonicalSchema(existing.inputSchema) === candidate.inputSchemaJson
      && existing.inputSchemaDigest === candidate.inputSchemaDigest
      && existing.argsDigestRequired === candidate.argsDigestRequired
      && existing.enabled === candidate.enabled
      && existing.productionReady === candidate.productionReady;
  }

  /**
   * TRUSTED HOST REGISTRY ENTRYPOINT ONLY. Register one capability manifest. Re-registering the
   * same stableKey with byte-identical semantic content (inputSchema canonical JSON) is idempotent:
   * it returns the existing row and writes nothing. Different content under the same stableKey (for
   * example a lowered risk class) is CAPABILITY_CONFLICT with zero writes. There is no update or
   * delete path for manifests.
   */
  registerCapability(input: RegisterCompanionCapabilityInput): DomainResult<CompanionCapabilityManifest> {
    let v: ValidatedRegister;
    try {
      v = this.validateRegister(input);
    } catch (error) {
      if (error instanceof CompanionCapabilityRegistryError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult("CAPABILITY_INVALID", "capability manifest 输入无效。");
    }
    return this.wrapWrite(() => inImmediateTx(this.db, () => {
      const existingRow = this.db.prepare(
        "SELECT * FROM sf_companion_capability_registry WHERE stable_key=?",
      ).get(v.stableKey);
      if (existingRow) {
        const existing = asManifest(existingRow);
        if (this.sameManifest(existing, v)) return existing;
        conflict("stableKey 已注册且内容不同；风险声明与 manifest 不可篡改，不能覆盖", {
          capabilityId: existing.id,
        });
      }
      if (this.db.prepare("SELECT 1 AS x FROM sf_companion_capability_registry WHERE id=?").get(v.id)) {
        conflict("生成的 capability id 已存在，请重试", { field: "id" });
      }
      this.db.prepare(`
        INSERT INTO sf_companion_capability_registry(
          id, stable_key, source_id, tool_name, display_name, description, source, source_ref,
          risk_class, effect_kind, idempotent, risk_floor, tool_provider, input_schema_json,
          input_schema_digest, args_digest_required, enabled, production_ready,
          registered_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        v.id, v.stableKey, v.sourceId, v.toolName, v.displayName, v.description, v.source, v.sourceRef,
        v.riskClass, v.effectKind, v.idempotent ? 1 : 0, v.riskFloor, v.toolProvider,
        v.inputSchemaJson, v.inputSchemaDigest, v.argsDigestRequired ? 1 : 0, v.enabled ? 1 : 0,
        v.productionReady ? 1 : 0, v.now, v.now,
      );
      this.insertAudit("host", "registry", "register", v.id, 1, null, v.now);
      const row = this.db.prepare("SELECT * FROM sf_companion_capability_registry WHERE id=?").get(v.id);
      if (!row) storageFailed("capability manifest 写入后无法读取");
      return asManifest(row);
    }));
  }

  private validateConfigure(raw: unknown): ValidatedConfigure {
    if (!isPlainRecord(raw)) invalid("configureCapabilityOwner 输入必须为普通对象");
    exactKeys(raw, CONFIGURE_KEYS, CONFIGURE_FORBIDDEN, "configureCapabilityOwner");
    const capabilityId = canonicalId(raw.capabilityId, "capabilityId", 128);
    if (typeof raw.enabled !== "boolean") invalid("enabled 必须为布尔值", { field: "enabled" });
    const allowAuto = booleanField(raw.allowAuto, "allowAuto", false);
    const allowedScopes = parseScopes(raw.allowedScopes);
    const budget = parseBudget(raw.budget);
    const now = resolveClock(raw.now, this.now);
    let expiresAt: string | null = null;
    let expiresMs: number | null = null;
    if (raw.expiresAt !== undefined && raw.expiresAt !== null) {
      const parsed = parseIso(raw.expiresAt, "expiresAt");
      if (parsed.ms <= now.ms) {
        invalid("expiresAt 必须是未来的 ISO 时间", { field: "expiresAt" });
      }
      expiresAt = parsed.iso;
      expiresMs = parsed.ms;
    }
    let note: string | null = null;
    if (raw.note !== undefined && raw.note !== null) {
      note = lineText(raw.note, "note", LIMITS.noteMaxChars);
    }
    let expectedConfigVersion: number | undefined;
    if (raw.expectedConfigVersion !== undefined) {
      if (typeof raw.expectedConfigVersion !== "number" || !Number.isSafeInteger(raw.expectedConfigVersion)
        || raw.expectedConfigVersion < 0) {
        invalid("expectedConfigVersion 必须为不小于 0 的整数", { field: "expectedConfigVersion" });
      }
      expectedConfigVersion = raw.expectedConfigVersion;
    }
    return {
      capabilityId,
      enabled: raw.enabled,
      allowAuto,
      allowedScopes,
      scopesJson: JSON.stringify(allowedScopes),
      budget,
      budgetJson: budget ? JSON.stringify({ maxCallsPerWindow: budget.maxCallsPerWindow, windowSeconds: budget.windowSeconds }) : null,
      expiresAt,
      expiresMs,
      note,
      nowIso: now.iso,
      nowMs: now.ms,
      expectedConfigVersion,
    };
  }

  /**
   * OWNER-ONLY CONFIGURATION ENTRYPOINT. Appends one complete policy snapshot as the next version.
   * `allowAuto: true` on any manifest whose derived risk floor is not `auto_allowed_candidate` fails
   * with CAPABILITY_RISK_CEILING without writing (and the DB trigger repeats the guard). Omitted
   * fields take safe defaults: allowAuto=false, allowedScopes=[], budget=null, expiresAt=null.
   */
  configureCapabilityOwner(
    input: ConfigureCompanionCapabilityOwnerInput,
  ): DomainResult<CompanionCapabilityOwnerConfig> {
    let v: ValidatedConfigure;
    try {
      v = this.validateConfigure(input);
    } catch (error) {
      if (error instanceof CompanionCapabilityRegistryError) {
        return errResult(error.code, error.message, error.detail);
      }
      return errResult("CAPABILITY_INVALID", "capability owner 配置输入无效。");
    }
    return this.wrapWrite(() => inImmediateTx(this.db, () => {
      const regRow = this.db.prepare(
        "SELECT * FROM sf_companion_capability_registry WHERE id=?",
      ).get(v.capabilityId);
      if (!regRow) notFound("capability 未注册，不能配置。", { field: "capabilityId" });
      const manifest = asManifest(regRow);

      const latestRow = this.db.prepare(
        "SELECT * FROM sf_companion_capability_owner_configs WHERE capability_id=? ORDER BY config_version DESC LIMIT 1",
      ).get(v.capabilityId);
      const currentVersion = latestRow ? Number(latestRow.config_version) : 0;
      if (v.expectedConfigVersion !== undefined && v.expectedConfigVersion !== currentVersion) {
        conflict("能力配置版本冲突，请刷新后重试。", {
          expectedConfigVersion: v.expectedConfigVersion,
          currentConfigVersion: currentVersion,
        });
      }

      const autoEligible = manifest.riskFloor === "auto_allowed_candidate"
        && manifest.riskClass === "read"
        && manifest.idempotent
        && manifest.effectKind === "none_read";
      if (v.allowAuto && !autoEligible) {
        riskCeiling("风险下限不允许自动放行：只有 read + idempotent + effect none_read 才可配置 allowAuto", {
          capabilityId: manifest.id,
          riskClass: manifest.riskClass,
          effectKind: manifest.effectKind,
          riskFloor: manifest.riskFloor,
        });
      }

      if (latestRow) {
        const previousAt = String(latestRow.configured_at);
        if (v.nowMs < Date.parse(previousAt)) {
          invalid("now 不能早于上一次配置的时间。", { field: "now" });
        }
      }

      const nextVersion = currentVersion + 1;
      this.db.prepare(`
        INSERT INTO sf_companion_capability_owner_configs(
          capability_id, config_version, owner_id, enabled, allow_auto, allowed_scopes_json,
          budget_json, expires_at, note, configured_at, configured_by_kind, configured_by_id
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        v.capabilityId, nextVersion, this.ownerId, v.enabled ? 1 : 0, v.allowAuto ? 1 : 0,
        v.scopesJson, v.budgetJson, v.expiresAt, v.note, v.nowIso, "owner", this.ownerId,
      );
      this.insertAudit("owner", this.ownerId, "configure", v.capabilityId, nextVersion, v.note, v.nowIso);
      const saved = this.db.prepare(
        "SELECT * FROM sf_companion_capability_owner_configs WHERE capability_id=? AND config_version=?",
      ).get(v.capabilityId, nextVersion);
      if (!saved) storageFailed("capability owner 配置写入后无法读取");
      return asOwnerConfig(saved);
    }));
  }

  private decision(
    fields: Omit<CompanionCapabilityPolicyDecision, "allowedScopes" | "budget"> & {
      readonly allowedScopes: readonly string[];
      readonly budget: CompanionCapabilityBudget | null;
    },
  ): CompanionCapabilityPolicyDecision {
    return Object.freeze({
      capabilityId: fields.capabilityId,
      configVersion: fields.configVersion,
      enabled: fields.enabled,
      riskClass: fields.riskClass,
      effectKind: fields.effectKind,
      riskFloor: fields.riskFloor,
      approvalRequired: fields.approvalRequired,
      autoAllowed: fields.autoAllowed,
      outcome: fields.outcome,
      reasonCode: fields.reasonCode,
      allowedScopes: Object.freeze([...fields.allowedScopes]),
      budget: fields.budget ? Object.freeze({ ...fields.budget }) : null,
      stableKey: fields.stableKey,
    });
  }

  /**
   * Pure read-only pre-invocation decision. No state, audit row, grant or execution side effect.
   * Scope matching is exact string membership: an omitted/empty scope never matches, wildcards are
   * never expanded, and an empty allowedScopes list denies every scope (SCOPE_DENIED).
   */
  resolveCapabilityPolicy(
    capabilityId: string,
    options: { readonly scope?: string | null; readonly now?: string } = {},
  ): CompanionCapabilityPolicyDecision {
    const id = canonicalId(capabilityId, "capabilityId", 128);
    if (!isPlainRecord(options)) invalid("resolveCapabilityPolicy options 必须为普通对象", { field: "options" });
    for (const key of Object.keys(options)) {
      if (!RESOLVE_KEYS.has(key)) invalid(`resolveCapabilityPolicy options 含未知字段：${key}`, { field: "options" });
    }
    let requestedScope: string | null = null;
    if (options.scope !== undefined && options.scope !== null) {
      if (typeof options.scope !== "string") invalid("scope 必须为字符串", { field: "scope" });
      requestedScope = options.scope;
    }
    const now = resolveClock(options.now, this.now);

    const regRow = this.db.prepare("SELECT * FROM sf_companion_capability_registry WHERE id=?").get(id);
    if (!regRow) {
      return this.decision({
        capabilityId: id, configVersion: 0, enabled: false, riskClass: null, effectKind: null,
        riskFloor: null, approvalRequired: true, autoAllowed: false, outcome: "deny",
        reasonCode: "CAPABILITY_NOT_ENABLED", allowedScopes: [], budget: null, stableKey: null,
      });
    }
    const manifest = asManifest(regRow);
    const configRow = this.db.prepare(
      "SELECT * FROM sf_companion_capability_owner_configs WHERE capability_id=? ORDER BY config_version DESC LIMIT 1",
    ).get(id);
    const config = configRow ? asOwnerConfig(configRow) : null;
    const configVersion = config ? config.configVersion : 0;
    const allowedScopes = config ? config.allowedScopes : [];
    const budget = config ? config.budget : null;
    const base = {
      capabilityId: id,
      configVersion,
      riskClass: manifest.riskClass,
      effectKind: manifest.effectKind,
      riskFloor: manifest.riskFloor,
      allowedScopes,
      budget,
      stableKey: manifest.stableKey,
    } as const;
    const deny = (reasonCode: CompanionCapabilityReasonCode, enabled: boolean): CompanionCapabilityPolicyDecision =>
      this.decision({
        ...base, enabled, approvalRequired: true, autoAllowed: false, outcome: "deny", reasonCode,
      });

    if (!manifest.enabled) return deny("DISABLED", false);
    if (!manifest.productionReady) return deny("CAPABILITY_NOT_ENABLED", false);
    if (!config || !config.enabled) return deny("DISABLED", false);
    if (config.expiresAt !== null) {
      const expiresMs = Date.parse(config.expiresAt);
      if (now.ms >= expiresMs) return deny("EXPIRED", false);
    }
    if (requestedScope === null || requestedScope.length === 0 || !config.allowedScopes.includes(requestedScope)) {
      return deny("SCOPE_DENIED", true);
    }
    if (manifest.riskFloor === "auto_allowed_candidate" && manifest.riskClass === "read"
      && manifest.idempotent && manifest.effectKind === "none_read" && config.allowAuto) {
      return this.decision({
        ...base, enabled: true, approvalRequired: false, autoAllowed: true, outcome: "auto_allowed",
        reasonCode: "AUTO_ALLOWED",
      });
    }
    const outcome: CompanionCapabilityPolicyOutcome = "owner_confirm";
    return this.decision({
      ...base, enabled: true, approvalRequired: true, autoAllowed: false, outcome,
      reasonCode: "OWNER_CONFIRM_REQUIRED",
    });
  }

  /** Catalog lookup. Pure read; returns a fresh immutable view or null. */
  getCapability(capabilityId: string): CompanionCapabilityManifest | null {
    const id = canonicalId(capabilityId, "capabilityId", 128);
    const row = this.db.prepare("SELECT * FROM sf_companion_capability_registry WHERE id=?").get(id);
    return row ? asManifest(row) : null;
  }

  /** Full catalog ordered by stableKey. Pure read. */
  listCapabilities(): CompanionCapabilityManifest[] {
    return this.db.prepare("SELECT * FROM sf_companion_capability_registry ORDER BY stable_key ASC, id ASC")
      .all().map(asManifest);
  }

  /** Latest (effective) owner config for one capability, or null when never configured. */
  getOwnerConfig(capabilityId: string): CompanionCapabilityOwnerConfig | null {
    const id = canonicalId(capabilityId, "capabilityId", 128);
    const row = this.db.prepare(
      "SELECT * FROM sf_companion_capability_owner_configs WHERE capability_id=? AND owner_id=? ORDER BY config_version DESC LIMIT 1",
    ).get(id, this.ownerId);
    return row ? asOwnerConfig(row) : null;
  }

  /** Latest owner config per capability (owner view), ordered by capability id. Pure read. */
  listOwnerConfigs(): CompanionCapabilityOwnerConfig[] {
    return this.db.prepare(`
      SELECT c.* FROM sf_companion_capability_owner_configs c
      JOIN (SELECT capability_id, MAX(config_version) AS max_version
              FROM sf_companion_capability_owner_configs
             WHERE owner_id = ?
             GROUP BY capability_id) m
        ON m.capability_id = c.capability_id AND m.max_version = c.config_version
       WHERE c.owner_id = ?
       ORDER BY c.capability_id ASC
    `).all(this.ownerId, this.ownerId).map(asOwnerConfig);
  }

  /** Immutable config history for one capability, newest first. */
  listConfigHistory(
    capabilityId: string,
    options: CompanionCapabilityHistoryOptions = {},
  ): CompanionCapabilityOwnerConfig[] {
    const id = canonicalId(capabilityId, "capabilityId", 128);
    if (!isPlainRecord(options)) invalid("options 必须为普通对象", { field: "options" });
    for (const key of Object.keys(options)) {
      if (key !== "limit" && key !== "offset") invalid("options 含未知字段", { field: "options" });
    }
    const { limit = 100, offset = 0 } = options;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("分页参数不正确。", { field: "options" });
    }
    return this.db.prepare(
      "SELECT * FROM sf_companion_capability_owner_configs WHERE capability_id=? AND owner_id=? ORDER BY config_version DESC LIMIT ? OFFSET ?",
    ).all(id, this.ownerId, Math.min(limit, LIMITS.maxPageSize), offset).map(asOwnerConfig);
  }

  /** Append-only audit view, newest first. Never exposes tokens/credentials (none are stored). */
  listAudit(options: ListCompanionCapabilityAuditOptions = {}): CompanionCapabilityAuditEvent[] {
    if (!isPlainRecord(options)) invalid("options 必须为普通对象", { field: "options" });
    for (const key of Object.keys(options)) {
      if (key !== "capabilityId" && key !== "limit" && key !== "offset") {
        invalid("options 含未知字段", { field: "options" });
      }
    }
    const { capabilityId, limit = 100, offset = 0 } = options;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
      || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
      invalid("分页参数不正确。", { field: "options" });
    }
    const capped = Math.min(limit, LIMITS.maxPageSize);
    if (capabilityId !== undefined) {
      const id = canonicalId(capabilityId, "capabilityId", 128);
      return this.db.prepare(
        "SELECT * FROM sf_companion_capability_audit WHERE capability_id=? ORDER BY seq DESC LIMIT ? OFFSET ?",
      ).all(id, capped, offset).map(asAudit);
    }
    return this.db.prepare(
      "SELECT * FROM sf_companion_capability_audit ORDER BY seq DESC LIMIT ? OFFSET ?",
    ).all(capped, offset).map(asAudit);
  }
}
