/**
 * Durable adapter for the pure `ToolCarrierCore` (control DB, migration 0022).
 *
 * `openPersistentToolCarrier` restores the versioned grants, the append-only permission audit
 * stream and the digest-only spent ledger, then wraps a fresh core:
 *  - `registerGrant` persists a new revision before it can become effective in memory.
 *  - `revokeGrant` persists the one-way revocation before mutating the in-memory core.
 *  - `invoke` records consumed requests/tokens synchronously at the core's atomic consumption
 *    point (before the executor runs) and mirrors every new audit event after the call.
 *  - `listAudit` flushes pending audit events first and then reads the durable ledger.
 *
 * Raw one-time tokens are never persisted or returned by the store. After a restart a consumed
 * old token is denied as TOKEN_REPLAY (digest ledger) and an unconsumed old token as TOKEN_UNKNOWN
 * (it was never restored); neither can reach the executor or mint a new call.
 */
import {
  ToolCarrierCore,
  ToolCarrierError,
  snapshotToolGrantForStorage,
  type PreparedToolCall,
  type ToolAuditEvent,
  type ToolCall,
  type ToolCarrierCoreOptions,
  type ToolCarrierSpentEvent,
  type ToolExecutor,
  type ToolGrant,
  type ToolManifestEntry,
  type ToolResult,
} from "./tool-carrier.ts";
import type {
  ToolCarrierAuditInput,
  ToolCarrierAuditQuery,
  ToolCarrierAuditRecord,
  ToolCarrierGrantQuery,
  ToolCarrierGrantRecord,
  ToolCarrierSpentInput,
  ToolCarrierStore,
} from "../storage/tool-carrier-store.ts";

export interface PersistentToolCarrierOptions {
  readonly store: ToolCarrierStore;
  readonly manifest: readonly ToolManifestEntry[];
  readonly executor: ToolExecutor;
  readonly now?: () => number;
  readonly tokenFactory?: () => string;
  readonly tokenTtlMs?: number;
}

/** A persisted permission audit event: the core's view plus its durable append sequence. */
export interface PersistedToolAuditEvent extends Omit<ToolAuditEvent, "code"> {
  readonly seq: number;
  readonly code: string;
}

function isoFromMs(at: number): string {
  if (typeof at !== "number" || !Number.isFinite(at)) {
    throw new ToolCarrierError("INVALID_CLOCK", "Clock returned a non-finite time.");
  }
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) {
    throw new ToolCarrierError("INVALID_CLOCK", "Clock returned a time outside the ISO-8601 range.");
  }
  try {
    return date.toISOString();
  } catch {
    throw new ToolCarrierError("INVALID_CLOCK", "Clock returned a time outside the ISO-8601 range.");
  }
}

function grantFromRecord(row: ToolCarrierGrantRecord): ToolGrant {
  return {
    grantId: row.grantId,
    ownerId: row.ownerId,
    brokerBotId: row.brokerBotId,
    tools: row.tools,
    scopes: row.scopes,
    version: row.version,
    expiresAt: row.expiresAt,
    oneTime: row.oneTime,
  };
}

function auditInputFromEvent(event: ToolAuditEvent): ToolCarrierAuditInput {
  return {
    auditId: event.auditId,
    grantId: event.grantId,
    grantVersion: event.grantVersion,
    brokerBotId: event.actor.brokerBotId,
    ownerId: event.actor.onBehalfOf.ownerId,
    companionId: event.actor.onBehalfOf.companionId,
    conversationId: event.actor.onBehalfOf.conversationId,
    turnId: event.actor.onBehalfOf.turnId,
    requestId: event.actor.onBehalfOf.requestId,
    tool: event.tool,
    toolKind: event.toolKind,
    scope: event.scope,
    decision: event.decision,
    code: event.code,
    argumentsDigest: event.argumentsDigest,
    occurredAt: isoFromMs(event.at),
  };
}

function auditEventFromRecord(record: ToolCarrierAuditRecord): PersistedToolAuditEvent {
  const onBehalfOf = Object.freeze({
    ownerId: record.ownerId,
    companionId: record.companionId,
    conversationId: record.conversationId,
    turnId: record.turnId,
    requestId: record.requestId,
  });
  const actor = Object.freeze({ brokerBotId: record.brokerBotId, onBehalfOf });
  return Object.freeze({
    seq: record.seq,
    auditId: record.auditId,
    at: Date.parse(record.occurredAt),
    actor,
    grantId: record.grantId,
    grantVersion: record.grantVersion,
    tool: record.tool,
    toolKind: record.toolKind,
    scope: record.scope,
    decision: record.decision,
    code: record.code,
    argumentsDigest: record.argumentsDigest,
  });
}

export class PersistentToolCarrier {
  readonly #core: ToolCarrierCore;
  readonly #store: ToolCarrierStore;
  readonly #now: () => number;
  readonly #latestVersions = new Map<string, number>();
  #auditIndex = 0;

  constructor(options: PersistentToolCarrierOptions) {
    if (options === null || typeof options !== "object") {
      throw new ToolCarrierError("INVALID_OPTIONS", "Persistent tool carrier options must be an object.");
    }
    const store = options.store;
    if (
      store === null
      || typeof store !== "object"
      || typeof store.listGrants !== "function"
      || typeof store.listSpent !== "function"
      || typeof store.appendSpent !== "function"
      || typeof store.appendAudit !== "function"
      || typeof store.lastAuditSeq !== "function"
      || typeof store.insertGrant !== "function"
      || typeof store.revokeGrant !== "function"
      || typeof store.listAudit !== "function"
    ) {
      throw new ToolCarrierError("INVALID_OPTIONS", "A tool carrier store is required.");
    }
    const now = options.now ?? (() => Date.now());
    this.#store = store;
    this.#now = now;

    const spent = store.listSpent();
    const grants = [...store.listGrants()].sort((left, right) => {
      if (left.grantId < right.grantId) return -1;
      if (left.grantId > right.grantId) return 1;
      return left.version - right.version;
    });
    const initialConsumedOneTimeGrants = spent
      .filter((entry) => entry.oneTime)
      .map((entry) => ({ grantId: entry.grantId, version: entry.grantVersion }));
    const coreOptions: ToolCarrierCoreOptions = {
      manifest: options.manifest,
      executor: options.executor,
      now,
      ...(options.tokenFactory !== undefined ? { tokenFactory: options.tokenFactory } : {}),
      ...(options.tokenTtlMs !== undefined ? { tokenTtlMs: options.tokenTtlMs } : {}),
      initialSpentRequestDigests: spent.map((entry) => entry.requestDigest),
      initialSpentTokenDigests: spent.map((entry) => entry.tokenDigest),
      initialConsumedOneTimeGrants,
      auditIdStart: store.lastAuditSeq() + 1,
      onSpent: (event) => {
        this.#persistSpent(event);
      },
    };
    this.#core = new ToolCarrierCore(coreOptions);
    for (const row of grants) {
      this.#core.registerGrant(grantFromRecord(row));
      this.#latestVersions.set(row.grantId, row.version);
      if (row.revokedAt !== null) {
        this.#core.revokeGrant(row.grantId, row.version);
      }
    }
  }

  /** HOST-ONLY: persist a new grant revision and make it effective in the restored core. */
  registerGrant(grant: ToolGrant): ToolGrant {
    const snapshot = snapshotToolGrantForStorage(grant);
    const current = this.#latestVersions.get(snapshot.grantId) ?? 0;
    if (snapshot.version <= current) {
      throw new ToolCarrierError(
        "GRANT_VERSION_CONFLICT",
        "Grant revision must increase version for the same grantId.",
      );
    }
    const createdAt = isoFromMs(this.#now());
    this.#store.insertGrant({
      grantId: snapshot.grantId,
      ownerId: snapshot.ownerId,
      brokerBotId: snapshot.brokerBotId,
      tools: snapshot.tools,
      scopes: snapshot.scopes,
      version: snapshot.version,
      expiresAt: snapshot.expiresAt,
      oneTime: snapshot.oneTime === true,
      createdAt,
    });
    const registered = this.#core.registerGrant(snapshot);
    this.#latestVersions.set(snapshot.grantId, snapshot.version);
    return registered;
  }

  /** HOST-ONLY: durable one-way revocation of the current revision (or `version` if current). */
  revokeGrant(grantId: string, version?: number): boolean {
    const revokedAt = isoFromMs(this.#now());
    let durable: boolean;
    try {
      durable = this.#store.revokeGrant(grantId, revokedAt, version);
    } catch (error) {
      // Durable revocation failed. Fail closed for this process; the host still sees the error.
      try {
        this.#core.revokeGrant(grantId, version);
      } catch {
        /* best effort only; the original persistence error is rethrown */
      }
      throw error;
    }
    if (!durable) return false;
    return this.#core.revokeGrant(grantId, version);
  }

  /** HOST-ONLY: attach a one-time token. Tokens are intentionally never written to storage. */
  issueOneTimeToken(prepared: PreparedToolCall): ToolCall {
    return this.#core.issueOneTimeToken(prepared);
  }

  /**
   * Invoke through the core, then synchronously mirror all new permission audit events to the
   * durable append-only ledger. A persistence failure is surfaced (never silently dropped);
   * already-appended events keep their cursor and remaining events are retried on next flush.
   */
  async invoke(rawCall: ToolCall): Promise<ToolResult> {
    let result: ToolResult | undefined;
    let failed = false;
    let invocationError: unknown;
    try {
      result = await this.#core.invoke(rawCall);
    } catch (error) {
      failed = true;
      invocationError = error;
    }
    let flushError: unknown;
    let flushFailed = false;
    try {
      this.flushAudit();
    } catch (error) {
      flushFailed = true;
      flushError = error;
    }
    if (failed) {
      if (flushFailed) throw flushError;
      throw invocationError;
    }
    if (flushFailed) throw flushError;
    return result as ToolResult;
  }

  /** Mirror pending core audit events to storage (incremental; safe to call after failures). */
  flushAudit(): void {
    const all = this.#core.listAudit();
    for (let index = this.#auditIndex; index < all.length; index += 1) {
      const input = auditInputFromEvent(all[index]!);
      this.#store.appendAudit(input);
      this.#auditIndex += 1;
    }
  }

  /** Flush, then return a frozen, redacted view of the durable audit ledger (ascending seq). */
  listAudit(query: ToolCarrierAuditQuery = {}): readonly PersistedToolAuditEvent[] {
    this.flushAudit();
    const records = this.#store.listAudit(query);
    return Object.freeze(records.map(auditEventFromRecord));
  }

  /** Persisted grant revisions with revocation metadata (read-only). */
  listGrants(query: ToolCarrierGrantQuery = {}): readonly ToolCarrierGrantRecord[] {
    return this.#store.listGrants(query);
  }

  readGrant(grantId: string, version?: number): ToolCarrierGrantRecord | null {
    return this.#store.readGrant(grantId, version);
  }

  #persistSpent(event: ToolCarrierSpentEvent): void {
    const input: ToolCarrierSpentInput = {
      requestDigest: event.requestDigest,
      tokenDigest: event.tokenDigest,
      grantId: event.grantId,
      grantVersion: event.grantVersion,
      oneTime: event.oneTime,
      spentAt: isoFromMs(event.at),
    };
    this.#store.appendSpent(input);
  }
}

/** Restore grants/spent state from the store and return a durable core adapter. */
export function openPersistentToolCarrier(options: PersistentToolCarrierOptions): PersistentToolCarrier {
  return new PersistentToolCarrier(options);
}
