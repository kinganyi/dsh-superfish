/**
 * Owner summary-auto-policy store (control database, migration 0035 / v35).
 *
 * Trust boundary: the host authenticates the surface and constructs this store with the fixed
 * owner id. There is no owner/actor/model/message parameter on any method and no API that stores
 * conversation text or provider output. `get()` is a pure read returning disabled defaults
 * (version 0, minNewMessages 8, cooldownSeconds 300) when the owner has never configured a row.
 * `configure()` is the only writer: strict input whitelist, integer range checks, optimistic CAS
 * on `version`, monotonic version increment and canonical UTC `updated_at`. A row is created
 * (version 1) only by an explicit owner configure call; disabling updates `enabled=0` and never
 * deletes the row. No migration seed, no implicit enable and no model call happens here.
 */
import {
  COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS,
  COMPANION_SUMMARY_AUTO_POLICY_LIMITS,
  CompanionSummaryAutoPolicyError,
  companionSummaryAutoPolicyErrorMessage,
  type CompanionSummaryAutoPolicy,
} from "../domain/companion-summary-auto-policy.ts";
import { errResult, okResult, type DomainResult } from "../domain/types.ts";
import { nowIso } from "../domain/ids.ts";
import { ensureMigrations } from "./migrator.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { registerStoreDatabase } from "./store-database.ts";

type Row = Record<string, unknown>;

export interface CompanionSummaryAutoPolicyStoreOptions {
  /** Host-authenticated owner id; fixed for the lifetime of the store. */
  readonly ownerId: string;
  /** ISO UTC timestamp source; injectable for deterministic tests. Must return canonical UTC. */
  readonly now?: () => string;
}

export interface CompanionSummaryAutoPolicyConfigureInput {
  readonly enabled: boolean;
  readonly minNewMessages?: number;
  readonly cooldownSeconds?: number;
  /** Required when a row already exists; 0 (or omitted) when creating the first row. */
  readonly expectedVersion?: number;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UNSAFE_OWNER = /[\u0000-\u0020\u007F-\u009F\u061C\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const INPUT_KEYS = new Set(["enabled", "minNewMessages", "cooldownSeconds", "expectedVersion"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function canonicalOwnerId(value: unknown): string {
  if (typeof value !== "string" || !value.isWellFormed() || UNSAFE_OWNER.test(value)) {
    throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
  }
  if (value.length < 1 || value.length > 128 || value !== value.trim()) {
    throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
  }
  return value;
}

function canonicalIso(value: unknown): string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) {
    throw new CompanionSummaryAutoPolicyError("POLICY_STORAGE_FAILED");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) {
    throw new CompanionSummaryAutoPolicyError("POLICY_STORAGE_FAILED");
  }
  return value;
}

function asPolicy(row: Row): CompanionSummaryAutoPolicy {
  return {
    enabled: Number(row.enabled) === 1,
    minNewMessages: Number(row.min_new_messages),
    cooldownSeconds: Number(row.cooldown_seconds),
    version: Number(row.version),
    updatedAt: String(row.updated_at),
  };
}

interface ValidatedConfigure {
  readonly enabled: boolean;
  readonly minNewMessages?: number;
  readonly cooldownSeconds?: number;
  readonly expectedVersion?: number;
}

function validateConfigureInput(raw: unknown): ValidatedConfigure {
  if (!isPlainRecord(raw)) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
  for (const key of Object.keys(raw)) {
    if (!INPUT_KEYS.has(key)) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
  }
  if (!Object.prototype.hasOwnProperty.call(raw, "enabled") || typeof raw.enabled !== "boolean") {
    throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
  }
  const out: { enabled: boolean; minNewMessages?: number; cooldownSeconds?: number; expectedVersion?: number } = {
    enabled: raw.enabled,
  };
  if (raw.minNewMessages !== undefined) {
    if (
      typeof raw.minNewMessages !== "number"
      || !Number.isSafeInteger(raw.minNewMessages)
      || raw.minNewMessages < COMPANION_SUMMARY_AUTO_POLICY_LIMITS.minNewMessages.min
      || raw.minNewMessages > COMPANION_SUMMARY_AUTO_POLICY_LIMITS.minNewMessages.max
    ) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
    out.minNewMessages = raw.minNewMessages;
  }
  if (raw.cooldownSeconds !== undefined) {
    if (
      typeof raw.cooldownSeconds !== "number"
      || !Number.isSafeInteger(raw.cooldownSeconds)
      || raw.cooldownSeconds < COMPANION_SUMMARY_AUTO_POLICY_LIMITS.cooldownSeconds.min
      || raw.cooldownSeconds > COMPANION_SUMMARY_AUTO_POLICY_LIMITS.cooldownSeconds.max
    ) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
    out.cooldownSeconds = raw.cooldownSeconds;
  }
  if (raw.expectedVersion !== undefined) {
    if (
      typeof raw.expectedVersion !== "number"
      || !Number.isSafeInteger(raw.expectedVersion)
      || raw.expectedVersion < 0
    ) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
    out.expectedVersion = raw.expectedVersion;
  }
  return out;
}

export class CompanionSummaryAutoPolicyStore {
  private readonly db: SqlDatabase;
  private readonly ownerId: string;
  private readonly now: () => string;

  constructor(db: SqlDatabase, options: CompanionSummaryAutoPolicyStoreOptions) {
    if (!isPlainRecord(options)) throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new CompanionSummaryAutoPolicyError("POLICY_INVALID");
    }
    this.ownerId = canonicalOwnerId(options.ownerId);
    this.db = db;
    this.now = options.now ?? (() => nowIso());
    ensureMigrations(this.db, "control");
    // Verify against every existing owner binding this control DB already holds. This store
    // never creates or rewrites an identity/binding; a mismatch fails closed without writes.
    inImmediateTx(this.db, () => {
      const identity = this.db.prepare(
        "SELECT owner_id FROM sf_companion_identity WHERE singleton=1",
      ).get();
      if (identity && String(identity.owner_id) !== this.ownerId) {
        throw new CompanionSummaryAutoPolicyError("POLICY_CONFLICT");
      }
      const binding = this.db.prepare(
        "SELECT owner_id FROM sf_companion_thread_summary_binding WHERE singleton=1",
      ).get();
      if (binding && String(binding.owner_id) !== this.ownerId) {
        throw new CompanionSummaryAutoPolicyError("POLICY_CONFLICT");
      }
    });
    registerStoreDatabase(this, db);
  }

  /** Pure read; absent row means disabled defaults (version 0) and never creates a row. */
  get(): CompanionSummaryAutoPolicy {
    let row: Row | undefined;
    try {
      row = this.db.prepare(
        "SELECT enabled, min_new_messages, cooldown_seconds, version, updated_at FROM sf_companion_summary_auto_policy WHERE owner_id=?",
      ).get(this.ownerId);
    } catch {
      throw new CompanionSummaryAutoPolicyError("POLICY_STORAGE_FAILED");
    }
    if (!row) {
      return {
        enabled: COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS.enabled,
        minNewMessages: COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS.minNewMessages,
        cooldownSeconds: COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS.cooldownSeconds,
        version: COMPANION_SUMMARY_AUTO_POLICY_DEFAULTS.version,
      };
    }
    return asPolicy(row);
  }

  /**
   * Owner configure/disable with strict validation and optimistic CAS. Never called by a timer
   * or model; callers are limited to the owner-authenticated route. Returns a fixed safe error
   * on invalid input, CAS conflict or storage failure; never includes raw SQL/input values.
   */
  configure(input: CompanionSummaryAutoPolicyConfigureInput | unknown): DomainResult<CompanionSummaryAutoPolicy> {
    let validated: ValidatedConfigure;
    try {
      validated = validateConfigureInput(input);
    } catch (error) {
      const code = error instanceof CompanionSummaryAutoPolicyError ? error.code : "POLICY_INVALID";
      return errResult(code, companionSummaryAutoPolicyErrorMessage(code));
    }
    try {
      const result = inImmediateTx(this.db, () => {
        const existing = this.db.prepare(
          "SELECT enabled, min_new_messages, cooldown_seconds, version, updated_at FROM sf_companion_summary_auto_policy WHERE owner_id=?",
        ).get(this.ownerId);
        const currentVersion = existing ? Number(existing.version) : 0;
        if (existing) {
          if (validated.expectedVersion === undefined || validated.expectedVersion !== currentVersion) {
            throw new CompanionSummaryAutoPolicyError("POLICY_CONFLICT");
          }
        } else if (validated.expectedVersion !== undefined && validated.expectedVersion !== 0) {
          throw new CompanionSummaryAutoPolicyError("POLICY_CONFLICT");
        }
        const updatedAt = canonicalIso(this.now());
        if (!existing) {
          const minNewMessages = validated.minNewMessages
            ?? COMPANION_SUMMARY_AUTO_POLICY_LIMITS.minNewMessages.default;
          const cooldownSeconds = validated.cooldownSeconds
            ?? COMPANION_SUMMARY_AUTO_POLICY_LIMITS.cooldownSeconds.default;
          this.db.prepare(`
            INSERT INTO sf_companion_summary_auto_policy(
              owner_id, enabled, min_new_messages, cooldown_seconds, version, updated_at, updated_by
            ) VALUES (?, ?, ?, ?, 1, ?, 'owner')
          `).run(this.ownerId, validated.enabled ? 1 : 0, minNewMessages, cooldownSeconds, updatedAt);
        } else {
          const previousUpdatedAt = String(existing.updated_at);
          // ISO-8601 UTC lexical order equals chronological order for canonical millisecond stamps.
          const storedUpdatedAt = updatedAt < previousUpdatedAt ? previousUpdatedAt : updatedAt;
          const minNewMessages = validated.minNewMessages ?? Number(existing.min_new_messages);
          const cooldownSeconds = validated.cooldownSeconds ?? Number(existing.cooldown_seconds);
          const updated = this.db.prepare(`
            UPDATE sf_companion_summary_auto_policy
               SET enabled=?, min_new_messages=?, cooldown_seconds=?, version=?, updated_at=?, updated_by='owner'
             WHERE owner_id=? AND version=?
          `).run(
            validated.enabled ? 1 : 0,
            minNewMessages,
            cooldownSeconds,
            currentVersion + 1,
            storedUpdatedAt,
            this.ownerId,
            currentVersion,
          );
          if (Number(updated.changes) !== 1) throw new CompanionSummaryAutoPolicyError("POLICY_CONFLICT");
        }
        const row = this.db.prepare(
          "SELECT enabled, min_new_messages, cooldown_seconds, version, updated_at FROM sf_companion_summary_auto_policy WHERE owner_id=?",
        ).get(this.ownerId);
        if (!row) throw new CompanionSummaryAutoPolicyError("POLICY_STORAGE_FAILED");
        return asPolicy(row);
      });
      return okResult(result);
    } catch (error) {
      const code = error instanceof CompanionSummaryAutoPolicyError ? error.code : "POLICY_STORAGE_FAILED";
      return errResult(code, companionSummaryAutoPolicyErrorMessage(code));
    }
  }
}
