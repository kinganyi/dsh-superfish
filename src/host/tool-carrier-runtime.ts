/**
 * SuperFish tool carrier runtime — durable, read-only host composition.
 *
 * This is the narrow seam between the real read-only `CarrierBroker` and the
 * existing control-DB ledgers (`SqliteStorage.toolCarrier`, migration 0022).
 * It is HOST-ONLY and intentionally not wired into `index.ts`, HTTP routes or
 * any model adapter:
 *  - `brokerBotId` comes from the trusted host configuration for the real
 *    carrier. This module never invents it, looks up a bot, or creates one.
 *  - Model-facing callers only receive the structured `ToolResult` from
 *    `invokeForCompanion`; one-time tokens are minted and consumed internally.
 *    Low-level `issueToken` / `invokeIssuedCall` mirror the bridge's host-only
 *    seam and must stay on the trusted side.
 *  - Only the frozen read-only manifest is granted (`project.summary` with
 *    `project:read`, `system.health` with `system:read`). Unknown/write tools
 *    and unknown/wildcard scopes are rejected before persistence.
 *  - The persisted grant schema has no companion column. A grant is scoped by
 *    owner + broker + tools + scopes; the companion is bound per call and
 *    recorded in the audit actor. `grantRead({ companionId })` merely selects
 *    a stable default `grantId` stream (so re-granting that companion bumps the
 *    version); it is not an authorization binding. Pass an explicit `grantId`
 *    to manage independent grants.
 */
import { createHash, randomUUID } from "node:crypto";
import type { SuperfishEngine } from "../domain/engine.ts";
import type { SqliteStorage } from "../storage/sqlite-storage.ts";
import type { ToolCarrierAuditQuery, ToolCarrierStore } from "../storage/tool-carrier-store.ts";
import {
  CARRIER_SCOPE_PROJECT_READ,
  CARRIER_SCOPE_SYSTEM_READ,
  CARRIER_TOOL_PROJECT_SUMMARY,
  CARRIER_TOOL_SYSTEM_HEALTH,
  createCarrierBroker,
  createEngineCarrierReadPort,
  type CarrierBroker,
  type CarrierBrokerBackend,
  type CarrierCallRequest,
} from "./tool-carrier-bridge.ts";
import {
  openPersistentToolCarrier,
  type PersistedToolAuditEvent,
  type PersistentToolCarrier,
} from "./tool-carrier-persistence.ts";
import {
  ToolCarrierError,
  type PreparedToolCall,
  type ToolAuditEvent,
  type ToolCall,
  type ToolGrant,
  type ToolResult,
} from "./tool-carrier.ts";

export const CARRIER_RUNTIME_DEFAULT_OWNER_ID = "local-owner" as const;

export const CARRIER_RUNTIME_LIMITS = Object.freeze({
  defaultGrantExpiresInMs: 30 * 60_000,
  maxGrantExpiresInMs: 7 * 24 * 60 * 60_000,
  maxIdChars: 128,
});

/** Fixed read-only grant surface; callers cannot pass arbitrary manifest entries. */
const READ_TOOL_SCOPES: readonly (readonly [string, string])[] = Object.freeze([
  Object.freeze([CARRIER_TOOL_PROJECT_SUMMARY, CARRIER_SCOPE_PROJECT_READ] as const),
  Object.freeze([CARRIER_TOOL_SYSTEM_HEALTH, CARRIER_SCOPE_SYSTEM_READ] as const),
]);
const ALLOWED_TOOLS: ReadonlySet<string> = new Set(READ_TOOL_SCOPES.map(([tool]) => tool));
const ALLOWED_SCOPES: ReadonlySet<string> = new Set(READ_TOOL_SCOPES.map(([, scope]) => scope));
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Minimal host storage seam: the existing SqliteStorage.toolCarrier on the control handle. */
export type CarrierRuntimeStorage = Pick<SqliteStorage, "toolCarrier">;
export type CarrierRuntimeEngine = Pick<SuperfishEngine, "listProjects" | "getHealth">;

export interface CarrierRuntimeOptions {
  readonly engine: CarrierRuntimeEngine;
  /** Same SqliteStorage instance backing `engine`; its existing control handle is reused. */
  readonly storage: CarrierRuntimeStorage;
  /** Real channel-authenticated carrier BOT id from host configuration. Never defaulted. */
  readonly brokerBotId: string;
  /** Owner bound into grants; defaults to the stable local owner key. */
  readonly ownerId?: string;
  readonly now?: () => number;
  /** Optional host-only token factory; default is the bridge's CSPRNG handle. */
  readonly tokenFactory?: () => string;
  readonly tokenTtlMs?: number;
}

export interface GrantReadInput {
  /** Existing grant id: grants a strictly newer revision of the latest stored row. */
  readonly grantId?: string;
  /** Optional default-id selector only (not persisted as a grant binding; see module docs). */
  readonly companionId?: string;
  readonly tools: readonly string[];
  /** Defaults to the exact minimal scope set for `tools`; never widened implicitly. */
  readonly scopes?: readonly string[];
  readonly expiresInMs?: number;
}

/**
 * Persisted permission audit event (`seq` + durable code) as returned by the
 * store/persistence layer. Query defaults follow the store (limit 100, ascending).
 */
export type CarrierRuntimeAuditEvent = PersistedToolAuditEvent;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isBoundedText(value: unknown, max = CARRIER_RUNTIME_LIMITS.maxIdChars): value is string {
  return (
    typeof value === "string"
    && value.length >= 1
    && value.length <= max
    && value.trim().length > 0
    && !CONTROL_CHARS.test(value)
  );
}

function invalidGrant(message: string): ToolCarrierError {
  return new ToolCarrierError("INVALID_GRANT", message);
}

function readStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw invalidGrant(`${label} must be an array of strings.`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || item.length > CARRIER_RUNTIME_LIMITS.maxIdChars || CONTROL_CHARS.test(item)) {
      throw invalidGrant(`${label} contains an invalid item.`);
    }
    out.push(item);
  }
  return out;
}

function normalizeReadTools(value: unknown): string[] {
  const items = readStringList(value, "tools");
  if (items.length === 0) throw invalidGrant("tools must contain at least one read-only tool.");
  const seen = new Set<string>();
  for (const tool of items) {
    if (!ALLOWED_TOOLS.has(tool)) {
      throw invalidGrant("Only project.summary and system.health are grantable read-only tools.");
    }
    if (seen.has(tool)) throw invalidGrant("tools must not contain duplicates.");
    seen.add(tool);
  }
  return READ_TOOL_SCOPES.map(([tool]) => tool).filter((tool) => seen.has(tool));
}

function defaultScopesForTools(tools: readonly string[]): string[] {
  return READ_TOOL_SCOPES
    .filter(([tool]) => tools.includes(tool))
    .map(([, scope]) => scope);
}

function normalizeReadScopes(value: unknown, tools: readonly string[]): string[] {
  const required = defaultScopesForTools(tools);
  if (value === undefined) return required;
  const items = readStringList(value, "scopes");
  if (items.length === 0) throw invalidGrant("scopes must contain at least one read-only scope.");
  const seen = new Set<string>();
  for (const scope of items) {
    if (!ALLOWED_SCOPES.has(scope)) {
      throw invalidGrant("Only project:read and system:read are grantable read-only scopes.");
    }
    if (seen.has(scope)) throw invalidGrant("scopes must not contain duplicates.");
    seen.add(scope);
  }
  for (const scope of required) {
    if (!seen.has(scope)) {
      throw invalidGrant("scopes must cover every scope required by the granted read-only tools.");
    }
  }
  return READ_TOOL_SCOPES.map(([, scope]) => scope).filter((scope) => seen.has(scope));
}

function defaultGrantIdForCompanion(companionId: string): string {
  const digest = createHash("sha256").update(companionId, "utf8").digest("hex").slice(0, 32);
  return `carrier-read-${digest}`;
}

/** Adapt the persistent carrier to the bridge's small core-facing backend contract. */
function adaptPersistentBackend(persistent: PersistentToolCarrier): CarrierBrokerBackend {
  return {
    registerGrant: (grant) => persistent.registerGrant(grant),
    revokeGrant: (grantId, version) => persistent.revokeGrant(grantId, version),
    issueOneTimeToken: (prepared) => persistent.issueOneTimeToken(prepared),
    invoke: (call) => persistent.invoke(call),
    listAudit: (): readonly ToolAuditEvent[] => Object.freeze(
      persistent.listAudit().map((event) => Object.freeze({
        auditId: event.auditId,
        at: event.at,
        actor: event.actor,
        grantId: event.grantId,
        grantVersion: event.grantVersion,
        tool: event.tool,
        toolKind: event.toolKind,
        scope: event.scope,
        decision: event.decision,
        code: event.code as ToolAuditEvent["code"],
        argumentsDigest: event.argumentsDigest,
      })),
    ),
  };
}

export class CarrierRuntime {
  readonly #broker: CarrierBroker;
  readonly #persistent: PersistentToolCarrier;
  readonly #store: ToolCarrierStore;
  readonly #brokerBotId: string;
  readonly #ownerId: string;
  readonly #now: () => number;
  #closed = false;

  constructor(options: CarrierRuntimeOptions) {
    if (!isPlainRecord(options)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "Carrier runtime options must be a plain object.");
    }
    const storage = options.storage;
    const store = storage !== null && typeof storage === "object" ? storage.toolCarrier : undefined;
    if (
      store === null
      || typeof store !== "object"
      || typeof (store as ToolCarrierStore).readGrant !== "function"
    ) {
      throw new ToolCarrierError(
        "INVALID_OPTIONS",
        "Carrier runtime requires the existing SqliteStorage.toolCarrier control store.",
      );
    }
    const brokerBotId = options.brokerBotId;
    if (!isBoundedText(brokerBotId)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "brokerBotId must be the configured real carrier id.");
    }
    const ownerId = options.ownerId ?? CARRIER_RUNTIME_DEFAULT_OWNER_ID;
    if (!isBoundedText(ownerId)) {
      throw new ToolCarrierError("INVALID_OPTIONS", "ownerId must be a bounded non-empty string.");
    }
    if (options.now !== undefined && typeof options.now !== "function") {
      throw new ToolCarrierError("INVALID_OPTIONS", "now must be a function when provided.");
    }
    if (options.tokenFactory !== undefined && typeof options.tokenFactory !== "function") {
      throw new ToolCarrierError("INVALID_OPTIONS", "tokenFactory must be a function when provided.");
    }
    const now = options.now ?? (() => Date.now());
    const port = createEngineCarrierReadPort(options.engine);

    this.#store = store as ToolCarrierStore;
    this.#brokerBotId = brokerBotId;
    this.#ownerId = ownerId;
    this.#now = now;

    let persistent: PersistentToolCarrier | undefined;
    this.#broker = createCarrierBroker({
      port,
      brokerBotId,
      now,
      ...(options.tokenFactory !== undefined ? { tokenFactory: options.tokenFactory } : {}),
      ...(options.tokenTtlMs !== undefined ? { tokenTtlMs: options.tokenTtlMs } : {}),
      createBackend: (coreOptions) => {
        const opened = openPersistentToolCarrier({
          store: this.#store,
          manifest: coreOptions.manifest,
          executor: coreOptions.executor,
          now: coreOptions.now ?? now,
          ...(coreOptions.tokenFactory !== undefined ? { tokenFactory: coreOptions.tokenFactory } : {}),
          ...(coreOptions.tokenTtlMs !== undefined ? { tokenTtlMs: coreOptions.tokenTtlMs } : {}),
        });
        persistent = opened;
        return adaptPersistentBackend(opened);
      },
    });
    if (persistent === undefined) {
      throw new ToolCarrierError("INVALID_OPTIONS", "Persistent carrier backend was not constructed.");
    }
    this.#persistent = persistent;
  }

  /** Configured real carrier id this runtime acts as. */
  get brokerBotId(): string {
    return this.#brokerBotId;
  }

  /** Owner key bound into grants created by this runtime. */
  get ownerId(): string {
    return this.#ownerId;
  }

  /**
   * HOST-ONLY: persist a read-only grant revision. `brokerBotId` is always this
   * runtime's configured id. Reusing `grantId` (or companionId's default id)
   * stores a strictly greater version; previously-issued old-version tokens or
   * requests then fail GRANT_VERSION_MISMATCH.
   */
  grantRead(input: GrantReadInput): ToolGrant {
    this.#assertOpen();
    if (!isPlainRecord(input)) throw invalidGrant("grantRead input must be a plain object.");
    for (const key of Object.keys(input)) {
      if (!["grantId", "companionId", "tools", "scopes", "expiresInMs"].includes(key)) {
        throw invalidGrant(`grantRead does not accept field "${key}" (brokerBotId is fixed by the runtime).`);
      }
    }
    let explicitGrantId: string | undefined;
    if (input.grantId !== undefined) {
      if (!isBoundedText(input.grantId)) throw invalidGrant("grantId must be a bounded non-empty string.");
      explicitGrantId = input.grantId;
    }
    let companionId: string | undefined;
    if (input.companionId !== undefined) {
      if (!isBoundedText(input.companionId)) throw invalidGrant("companionId must be a bounded non-empty string.");
      companionId = input.companionId;
    }
    const tools = normalizeReadTools(input.tools);
    const scopes = normalizeReadScopes(input.scopes, tools);
    const expiresInMs = input.expiresInMs ?? CARRIER_RUNTIME_LIMITS.defaultGrantExpiresInMs;
    if (
      typeof expiresInMs !== "number"
      || !Number.isSafeInteger(expiresInMs)
      || expiresInMs < 1
      || expiresInMs > CARRIER_RUNTIME_LIMITS.maxGrantExpiresInMs
    ) {
      throw invalidGrant("expiresInMs must be a positive safe integer within the runtime limit.");
    }
    const nowValue = this.#now();
    if (typeof nowValue !== "number" || !Number.isFinite(nowValue)) {
      throw new ToolCarrierError("INVALID_CLOCK", "Clock returned a non-finite time.");
    }
    const expiresAt = Math.floor(nowValue) + expiresInMs;
    if (!Number.isSafeInteger(expiresAt)) throw invalidGrant("Grant expiry is outside the safe time range.");

    const grantId = explicitGrantId
      ?? (companionId !== undefined ? defaultGrantIdForCompanion(companionId) : `grant-${randomUUID()}`);
    const latest = this.#store.readGrant(grantId);
    const version = (latest?.version ?? 0) + 1;
    if (!Number.isSafeInteger(version)) throw invalidGrant("Grant version is outside the safe integer range.");
    const grant: ToolGrant = Object.freeze({
      grantId,
      ownerId: this.#ownerId,
      brokerBotId: this.#brokerBotId,
      tools: Object.freeze(tools),
      scopes: Object.freeze(scopes),
      version,
      expiresAt,
    });
    return this.#broker.registerGrant(grant);
  }

  /** HOST-ONLY: durable, one-way revocation of the current revision (or matching version). */
  revoke(grantId: string, version?: number): boolean {
    this.#assertOpen();
    return this.#broker.revokeGrant(grantId, version);
  }

  /**
   * HOST-ONLY low-level token issuance. The token-bearing envelope must never
   * be passed to the Companion/model; use `invokeForCompanion` for that path.
   */
  issueToken(request: CarrierCallRequest): ToolCall {
    this.#assertOpen();
    return this.#broker.issueToken(request);
  }

  /** HOST-ONLY: consume a call returned by `issueToken` (kept for transport binding/tests). */
  invokeIssuedCall(call: ToolCall): Promise<ToolResult> {
    this.#assertOpen();
    return this.#broker.invokeIssuedCall(call);
  }

  /**
   * Primary host entry point. Mints the one-time token internally, invokes the
   * real read-only engine port, persists spent digests and permission audit,
   * and returns only the structured `ToolResult` (never the token).
   */
  invokeForCompanion(request: CarrierCallRequest): Promise<ToolResult> {
    this.#assertOpen();
    return this.#broker.invokeForCompanion(request);
  }

  /** Durable append-only permission audit, ascending seq (`limit` max 1000, default 100). */
  listAudit(query: ToolCarrierAuditQuery = {}): readonly CarrierRuntimeAuditEvent[] {
    this.#assertOpen();
    return this.#persistent.listAudit(query);
  }

  /**
   * Seal this runtime so further calls fail closed. The caller still owns the
   * SqliteStorage handle: close it separately to simulate a process restart.
   */
  close(): void {
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) {
      throw new ToolCarrierError("INVALID_OPTIONS", "Carrier runtime is closed.");
    }
  }
}

/** Open the host-only durable read carrier over an existing engine + SqliteStorage. */
export function openCarrierRuntime(options: CarrierRuntimeOptions): CarrierRuntime {
  return new CarrierRuntime(options);
}
