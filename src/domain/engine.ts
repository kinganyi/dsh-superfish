/**
 * SuperfishEngine — synchronous Layer 2 domain core.
 *
 * Architectural disciplines:
 *  - ZERO imports from `@deepseek-ai/*`, `node:sqlite`, `node:http`, or `react`.
 *  - All writes are synchronous against `StoragePort` and return `DomainResult<T>`
 *    with declarative `effects: Effect[]` processed by Layer 3 (`EffectsOutbox`)
 *    AFTER SQLite transaction commit.
 *  - Four compile-time narrowed `Pick` ports prevent privilege leaks:
 *      - `EngineForTools`: read + proposal/recording ONLY (no Human Gates, no Admin/Policy/Backup).
 *      - `EngineForPanel`: full read + Human Gate + Settings + Backup.
 *      - `EngineForRuntime`: session lifecycle, presence, tool-result projection, skills.
 *      - `EngineForWorker`: AI task lease/complete/park + preflight & signal distillation.
 */
import { verifyEventChain } from "./events-hashchain.ts";
import { verifyHashCaliber } from "./hashing.ts";
import { nextId, nowIso } from "./ids.ts";
import type { StoragePort } from "./storage-port.ts";
import {
  errResult,
  okResult,
  type DoctorReport,
  type DomainResult,
  type OverviewSummary,
} from "./types.ts";

export class SuperfishEngine {
  private readonly storage: StoragePort;

  constructor(storage: StoragePort) {
    this.storage = storage;
  }

  getOverview(): DomainResult<OverviewSummary> {
    try {
      return okResult(this.storage.getOverviewCounts());
    } catch (err) {
      return errResult("OVERVIEW_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getHealth(): DomainResult<{
    readonly ok: boolean;
    readonly edition: string;
    readonly dataDir: string;
    readonly checkedAt: string;
    readonly databases: ReturnType<StoragePort["getMigrationHealth"]>;
  }> {
    try {
      const databases = this.storage.getMigrationHealth();
      const ok = databases.control.ok && databases.memory.ok && databases.corpus.ok;
      return okResult({
        ok,
        edition: "v2.1-unified",
        dataDir: this.storage.dataDir,
        checkedAt: nowIso(),
        databases,
      });
    } catch (err) {
      return errResult("HEALTH_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  runDoctor(options: { readonly verifyEventChain?: boolean } = {}): DomainResult<DoctorReport> {
    try {
      const databases = this.storage.getMigrationHealth();
      const vectors = this.storage.getMemoryHashVectors();
      const caliber = verifyHashCaliber(vectors.contentVector, vectors.bodyVector);
      const shouldVerifyChain = options.verifyEventChain ?? true;
      const chain = shouldVerifyChain
        ? verifyEventChain(this.storage.iterateAllEvents())
        : {
            ok: true,
            total: this.storage.getOverviewCounts().counts.events,
            verified: 0,
            headSeq: 0,
            headHash: "",
            firstBrokenSeq: null,
            reason: "skipped_by_option",
          };
      const notes: string[] = [];
      if (!caliber.ok) notes.push("mem_meta hash caliber self-verification failed");
      if (!chain.ok) notes.push(`sf_events hash chain broken at seq=${String(chain.firstBrokenSeq)}`);

      const ok =
        databases.control.ok
        && databases.memory.ok
        && databases.corpus.ok
        && caliber.ok
        && chain.ok;

      return okResult({
        ok,
        checkedAt: nowIso(),
        databases,
        hashCaliber: {
          ok: caliber.ok,
          contentVectorOk: caliber.computedContentVector === caliber.expectedContentVector,
          bodyVectorOk: caliber.computedBodyVector === caliber.expectedBodyVector,
        },
        eventChain: {
          ok: chain.ok,
          total: chain.total,
          verified: chain.verified,
          headSeq: chain.headSeq,
          firstBrokenSeq: chain.firstBrokenSeq,
          reason: chain.reason,
        },
        etlReceiptPresent: this.storage.hasEtlReceipt(),
        notes,
      });
    } catch (err) {
      return errResult("DOCTOR_FAILED", err instanceof Error ? err.message : String(err));
    }
  }

  getSetting(key: string): DomainResult<Record<string, unknown> | null> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    return okResult(this.storage.getSetting(key));
  }

  /**
   * Panel / Owner-only setting update (NOT exposed on `EngineForTools`).
   */
  updateSettings(
    key: string,
    value: Record<string, unknown>,
    actorId: string,
  ): DomainResult<{ readonly key: string; readonly updatedAt: string }> {
    if (!key || !/^[a-zA-Z0-9._-]{1,64}$/.test(key)) {
      return errResult("INVALID_SETTING_KEY", "Setting key must match /^[a-zA-Z0-9._-]{1,64}$/");
    }
    if (!actorId || actorId.trim().length === 0) {
      return errResult("ACTOR_REQUIRED", "Explicit actor identity is required");
    }
    const traceId = nextId("trace");
    this.storage.setSetting(key, value, actorId);
    const evt = this.storage.appendEvent({
      type: "settings.updated",
      actor: { kind: "human", id: actorId },
      subject: { kind: "setting", id: key },
      payload: { key },
      refs: [{ kind: "setting", id: key }],
      traceId,
    });
    this.storage.appendAudit({
      actorKind: "human",
      actorId,
      action: "settings.update",
      targetKind: "setting",
      targetId: key,
      decision: "allow",
      reason: "panel_owner_update",
      traceId,
      eventId: evt.eventId,
    });
    return okResult(
      { key, updatedAt: nowIso() },
      [{ kind: "refresh_panel", scope: "settings" }],
    );
  }

  close(): void {
    this.storage.close();
  }
}

/**
 * Compile-time narrowed engine ports (`Pick<SuperfishEngine, ...>`).
 * `EngineForTools` physically CANNOT access Human Gates (`approve*`, `reject*`,
 * `freezeAvoid*`, `transferWriter*`, `takeoverWriter*`) or Admin/Settings ops.
 */
export type EngineForTools = Pick<
  SuperfishEngine,
  "getOverview" | "getHealth" | "getSetting"
>;

export type EngineForPanel = Pick<
  SuperfishEngine,
  "getOverview" | "getHealth" | "runDoctor" | "getSetting" | "updateSettings"
>;

export type EngineForRuntime = Pick<
  SuperfishEngine,
  "getOverview" | "getHealth" | "getSetting"
>;

export type EngineForWorker = Pick<
  SuperfishEngine,
  "getOverview" | "getHealth" | "getSetting"
>;
