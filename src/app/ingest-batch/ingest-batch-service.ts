import { randomUUID } from "node:crypto";
import { sha256Hex } from "../../domain/hashing.ts";
import {
  IngestBatchLedger, isId, isIds, validInput,
  type Candidate, type CandidateKind, type CommitIntent, type CommitReceipt, type CommitSelection, type CommittedItem,
} from "../../storage/ingest-batch-ledger.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";

/** Process-local refcount of active commits per runId on the bottom-most SQLite handle (clears on process restart). */
const activeCommitCountsByDb = new WeakMap<SqlDatabase, Map<string, number>>();

type Awaitable<T> = T | Promise<T>;
type WriteResult = Omit<CommittedItem, "kind">;
interface CurrentMeta { lastModifiedBy: string; contentSha256?: string }
interface RevokeGuard { runId: string; batchToken: string; actor: string; expected: CurrentMeta;
  candidateId?: string; sourceRef?: string }
/** Downstream adapters must compare the supplied version and ownership in their own write transaction. */
type RevokePort = (refId: string, guard: RevokeGuard) => Awaitable<void | boolean | { ok: boolean }>;
export interface IngestBatchPorts {
  /** Synchronous, version-checked indexing. Never invent a document id from a candidate id. */
  vaultMeta?: {
    prefill(item: CommittedItem, source: Candidate): boolean;
    clear(docId: string): void;
    invalidateChanged(): number;
  };
  requireVaultMeta?: boolean;
  commitMaterial?: (items: Array<{
    candidateId: string; title: string; bodyText: string; tags: string[]; sourceRef: string;
  }>) => Awaitable<WriteResult[]>;
  commitMemory?: (items: Array<{ candidateId: string; content: string; sourceRef: string }>) => Awaitable<WriteResult[]>;
  getCommittedCurrentMeta?: (ids: string[]) => Awaitable<Record<string, CurrentMeta>>;
  revokeMaterialRef?: RevokePort;
  revokeMemoryRef?: RevokePort;
  /** Verify an interrupted write intent against the formal store; returns the original receipt when it proves the same object. */
  verifyCommitIntent?: (intent: CommitIntent) => Awaitable<WriteResult | null>;
  /** Terminal-state lookup used when a stale revoke claim is reclaimed after a crash. */
  getCommittedRevokeState?: (id: string, kind: CandidateKind) => Awaitable<"revoked" | "present" | "unknown">;
}

function summarize(rows: Candidate[], visibleIds?: string[]) {
  validInput(visibleIds === undefined || isIds(visibleIds));
  const visible = visibleIds === undefined ? undefined : new Set(visibleIds);
  const selectedIds: string[] = [];
  let visibleCount = 0, visibleSelected = 0, committedCount = 0;
  for (const row of rows) {
    if (row.committed) committedCount++;
    if (row.userSelected) selectedIds.push(row.candidateId);
    if (visible && !visible.has(row.candidateId)) continue;
    visibleCount++;
    if (row.userSelected) visibleSelected++;
  }
  return { selectedIds, selectedCount: selectedIds.length, committedCount,
    hiddenSelectedCount: selectedIds.length - visibleSelected,
    indeterminate: visibleSelected > 0 && visibleSelected < visibleCount };
}

export class IngestBatchService {
  constructor(private readonly ledger: IngestBatchLedger, private readonly ports: IngestBatchPorts = {}) {}

  missingPorts(material: boolean, memory: boolean) {
    const names: string[] = [];
    if (material && !this.ports.commitMaterial) names.push("commitMaterial");
    if (material && this.ports.requireVaultMeta && !this.ports.vaultMeta) names.push("vaultMeta");
    if (memory && !this.ports.commitMemory) names.push("commitMemory");
    return names;
  }

  /** The direct/demo routers construct the service without any port; they must fail closed before reserving. */
  formalPortsConfigured(): boolean {
    return !!(this.ports.commitMaterial || this.ports.commitMemory || this.ports.revokeMaterialRef
      || this.ports.revokeMemoryRef || this.ports.vaultMeta);
  }

  private result(runId: string, batchToken: string, { committedRefs, failedCandidateIds }: CommitReceipt) {
    const { material, memory } = this.ledger.getReview(runId);
    const byId = new Map([...material, ...memory].map(c => [c.candidateId, c]));
    const metaFailedRefIds: string[] = [];
    // Verify every still-live document of this run, not only this token's receipt: a retry after
    // a partial commit can carry a new token while an older receipt has never been indexed.
    for (const item of this.ledger.listActiveCommittedItems(runId)) {
      if (item.kind !== "material") continue;
      if (!this.ports.vaultMeta) {
        if (this.ports.requireVaultMeta || item.contentSha256) metaFailedRefIds.push(item.committedRefId);
        continue;
      }
      try {
        if (this.ports.vaultMeta.prefill(item, byId.get(item.candidateId)!) === true) continue;
      } catch { /* document is durable; never resubmit it on a metadata failure */ }
      metaFailedRefIds.push(item.committedRefId);
    }
    const failures = failedCandidateIds.map(candidateId => ({ candidateId,
      port: byId.get(candidateId)?.kind === "memory" ? "commitMemory" : "commitMaterial",
      reason: "MISSING_PORT_OR_RECEIPT" }));
    const counts = { batchToken, committedRefs, failedCandidateIds, failures, metaFailedRefIds,
      materialCommittedCount: committedRefs.filter(r => r.kind === "material").length,
      memoryCommittedCount: committedRefs.filter(r => r.kind === "memory").length };
    return failures.length || metaFailedRefIds.length || !committedRefs.length
      ? { ...counts, ok: false, code: failures.length ? "COMMIT_INCOMPLETE" : "VAULT_META_INCOMPLETE" } as const
      : { ...counts, ok: true } as const;
  }

  requestPause(runId: string) {
    const run = this.ledger.getRun(runId);
    if (run.status === "pausing") return { ok: true, run } as const;
    if (run.status !== "running") return { ok: false, code: "RUN_STATE_CONFLICT" } as const;
    return this.ledger.updateRunProgress(runId, { status: "pausing", expectedRevision: run.revision });
  }

  acknowledgeChunkSettled(runId: string) {
    const run = this.ledger.getRun(runId);
    if (run.status === "pausing") {
      return this.ledger.updateRunProgress(runId, { status: "paused", expectedRevision: run.revision });
    }
    if (run.status === "running" && run.processedCount >= run.totalFiles - run.skippedFiles) {
      return this.ledger.updateRunProgress(runId, { status: "ready_for_selection", expectedRevision: run.revision });
    }
    return { ok: true, run } as const;
  }

  stopForBudget(runId: string) {
    return this.ledger.updateRunProgress(runId, { status: "stopped_by_budget" });
  }

  resumeRun(runId: string, opts: { newBudgetCapTokens?: number } = {}) {
    return this.ledger.resumeRun(runId, opts.newBudgetCapTokens);
  }

  getReviewSummary(runId: string, opts: { visibleMaterialIds?: string[]; visibleMemoryIds?: string[] } = {}) {
    const { run, material, memory } = this.ledger.getReview(runId);
    return { run, material: summarize(material, opts.visibleMaterialIds), memory: summarize(memory, opts.visibleMemoryIds),
      materialCandidates: material, memoryCandidates: memory };
  }

  private async submitKind(runId: string, token: string, kind: CandidateKind, rows: Candidate[]) {
    if (!rows.length) return;
    if (kind === "material" && this.ports.requireVaultMeta && !this.ports.vaultMeta) return;
    // Durable per-item write intent FIRST: the stable source key survives a crash between the
    // formal write and the receipt insert below, so a restarted process can prove what it wrote.
    this.ledger.recordCommitIntents(runId, token, rows.map((row) => {
      const text = row.excerptText ?? row.title;
      return { intentKey: sha256Hex(JSON.stringify([kind, row.sourceRef, row.title, text])),
        candidateId: row.candidateId, kind, sourceRef: row.sourceRef, contentSha256: sha256Hex(text),
        title: row.title, text };
    }));
    let written: WriteResult[] | undefined;
    try {
      written = kind === "material"
        ? await this.ports.commitMaterial?.(rows.map(({ candidateId, title, excerptText, tags, sourceRef }) =>
          ({ candidateId, title, bodyText: excerptText ?? title, tags, sourceRef })))
        : await this.ports.commitMemory?.(rows.map(({ candidateId, title, excerptText, sourceRef }) =>
          ({ candidateId, content: excerptText ?? title, sourceRef })));
    } catch {
      // Only an explicit receipt counts as success; the other kind is independent.
      return;
    }
    if (!Array.isArray(written)) return;
    const allowed = new Set(rows.map((r) => r.candidateId));
    const refs: CommittedItem[] = [];
    for (const entry of written) {
      if (!allowed.has(entry?.candidateId) || !isId(entry.committedRefId)) continue;
      refs.push({ kind, candidateId: entry.candidateId, committedRefId: entry.committedRefId,
        contentSha256: isId(entry.contentSha256) ? entry.contentSha256 : undefined });
    }
    // Persist each kind before starting the next port; never hide a storage failure as a port failure.
    this.ledger.recordCommittedItems(runId, refs, token);
  }

  // Coalesce double clicks while the original request awaits a downstream adapter. The SQL
  // reservation still excludes a competing service instance; receipts survive reconstruction.
  private readonly pending = new Map<string, ReturnType<IngestBatchService["submitBatch"]>>();

  async commitSelected(runId: string, opts: { batchToken?: string; expectedSelection?: CommitSelection } = {}) {
    const token = opts.batchToken ?? randomUUID();
    const key = JSON.stringify([runId, token]);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const scope = this.ledger.activeCommitScope();
    let counts = activeCommitCountsByDb.get(scope);
    if (!counts) { counts = new Map<string, number>(); activeCommitCountsByDb.set(scope, counts); }
    counts.set(runId, (counts.get(runId) ?? 0) + 1);
    const submission = this.submitBatch(runId, token, opts.expectedSelection);
    this.pending.set(key, submission);
    try { return await submission; } finally {
      this.pending.delete(key);
      const remaining = (counts.get(runId) ?? 1) - 1;
      if (remaining <= 0) counts.delete(runId); else counts.set(runId, remaining);
      if (counts.size === 0) activeCommitCountsByDb.delete(scope);
    }
  }

  /** True only when an in-process commit promise for this run is still executing right now. */
  hasActiveCommit(runId: string): boolean {
    return (activeCommitCountsByDb.get(this.ledger.activeCommitScope())?.get(runId) ?? 0) > 0;
  }

  /**
   * Reconcile an orphaned 'committing' reservation before it is released: for every durable
   * write intent of this run, verify the formal store by the same source/scope/writer/version/
   * content hash and fill the missing receipt. Never claims a same-title object by title only.
   */
  async recoverStaleCommit(runId: string): Promise<number> {
    const run = this.ledger.getRun(runId);
    if (run.status !== "committing" || !run.commitBatchToken || !this.ports.verifyCommitIntent) return 0;
    const review = this.ledger.getReview(runId);
    const committed = new Set([...review.material, ...review.memory].filter(c => c.committed).map(c => c.candidateId));
    let recovered = 0;
    for (const intent of this.ledger.listCommitIntents(runId)) {
      if (committed.has(intent.candidateId)) continue;
      try {
        const found = await this.ports.verifyCommitIntent(intent);
        if (found && isId(found.committedRefId)) {
          recovered += this.ledger.recordCommittedItems(runId, [{ kind: intent.kind, candidateId: intent.candidateId,
            committedRefId: found.committedRefId, contentSha256: isId(found.contentSha256) ? found.contentSha256 : undefined }],
            run.commitBatchToken);
          committed.add(intent.candidateId);
        }
      } catch { /* leave this item for the ordinary retry path */ }
    }
    return recovered;
  }

  private async submitBatch(runId: string, batchToken: string, expected?: CommitSelection) {
    const start = this.ledger.beginCommit(runId, batchToken, expected);
    if (!start.ok) return start;
    if (start.replay) return this.result(runId, batchToken, start.receipt);
    try {
      await this.submitKind(runId, batchToken, "material", start.material);
      await this.submitKind(runId, batchToken, "memory", start.memory);
      return this.result(runId, batchToken, this.ledger.finishCommit(runId, batchToken));
    } catch (error) {
      // Never leave a stale 'committing' reservation behind after an unexpected local failure.
      try { await this.recoverStaleCommit(runId); } catch { /* preserve the original error */ }
      try { this.ledger.releaseStaleCommit(runId, batchToken); } catch { /* preserve the original error */ }
      throw error;
    }
  }

  async revokeBatch(runId: string, opts: { batchToken: string; actor: string; reason?: string }) {
    const { batchToken, actor, reason } = opts;
    validInput(isId(actor) && (reason === undefined || typeof reason === "string"));
    const claim = randomUUID();
    const claimed = this.ledger.claimRevoke(runId, batchToken, claim, { actor });
    const items = claimed.items;
    const retainedByManualEdit: string[] = [], retainedByContentChange: string[] = [], unverifiedRefIds: string[] = [];
    const revokedRefIds: string[] = [], failedRefIds: string[] = [], ledgerOnlyRefIds: string[] = [];
    for (const t of claimed.terminal) {
      if (t.disposition === "manual_edit") retainedByManualEdit.push(t.committedRefId);
      else retainedByContentChange.push(t.committedRefId);
    }
    const reclaimedTerminal = new Set<string>();
    for (const id of claimed.reclaimedRefIds) {
      const item = items.find((i) => i.committedRefId === id);
      if (!item) continue;
      try {
        if (await this.ports.getCommittedRevokeState?.(id, item.kind) === "revoked") reclaimedTerminal.add(id);
      } catch { /* unknown: continue with the normal verified path */ }
    }
    let revokedMaterialCount = 0, revokedMemoryCount = 0;
    const candidateSourceRefs = new Map([...this.ledger.getReview(runId).material,
      ...this.ledger.getReview(runId).memory].map((c) => [c.candidateId, c.sourceRef]));
    let metadata: Record<string, CurrentMeta> | undefined;
    if (items.length && this.ports.getCommittedCurrentMeta) {
      try {
        metadata = await this.ports.getCommittedCurrentMeta(items.map((r) => r.committedRefId));
      } catch {
        // No safe basis for removal. Settle as unverified so a later request can retry.
      }
    }
    for (const item of items) {
      const id = item.committedRefId;
      const meta = metadata && Object.hasOwn(metadata, id) ? metadata[id] : undefined;
      const port = item.kind === "material" ? this.ports.revokeMaterialRef : this.ports.revokeMemoryRef;
      let disposition: "manual_edit" | "content_changed" | "unverified" | "failed" | "ledger_only" | "revoked";
      if (reclaimedTerminal.has(id)) {
        disposition = "revoked";
      } else if (meta && isId(meta.lastModifiedBy) && (meta.lastModifiedBy.trim() === "owner" || meta.lastModifiedBy.trim().startsWith("human:"))) {
        retainedByManualEdit.push(id);
        disposition = "manual_edit";
      } else if ((port || this.ports.getCommittedCurrentMeta) && (!meta || !isId(meta.lastModifiedBy)
        || (item.contentSha256 && !isId(meta.contentSha256)))) {
        unverifiedRefIds.push(id);
        disposition = "unverified";
      } else if (item.contentSha256 && meta && meta.contentSha256 !== item.contentSha256) {
        retainedByContentChange.push(id);
        disposition = "content_changed";
      } else if (!port && (item.contentSha256 || this.ports.getCommittedCurrentMeta || !this.ports.commitMaterial && !this.ports.commitMemory)) {
        failedRefIds.push(id);
        disposition = "failed";
      } else if (!port) {
        // Legacy hashless demo references only. Never indicate successful downstream removal.
        ledgerOnlyRefIds.push(id);
        disposition = "ledger_only";
      } else {
        try {
          this.ledger.markRevokeStage(runId, batchToken, claimed.claimValue, id, "acting");
          const out = await port(id, { runId, batchToken, actor, expected: meta!, candidateId: item.candidateId,
            sourceRef: candidateSourceRefs.get(item.candidateId) });
          disposition = out === undefined || out === true || (typeof out === "object" && out?.ok === true) ? "revoked" : "failed";
        } catch {
          disposition = "failed";
        }
        if (disposition === "revoked" && item.kind === "material") {
          // Only clear index metadata AFTER the downstream document is confirmed revoked; failed port calls leave it intact.
          try { this.ports.vaultMeta?.clear(id); } catch { /* downstream is already revoked; never re-revoke on metadata cleanup */ }
        }
        if (disposition === "failed") failedRefIds.push(id);
      }
      const revoked = disposition === "revoked" || disposition === "ledger_only";
      this.ledger.settleRevoke(runId, batchToken, claim, id, revoked, JSON.stringify({ actor, reason, disposition }));
      if (revoked) {
        revokedRefIds.push(id);
        if (item.kind === "material") revokedMaterialCount++;
        else revokedMemoryCount++;
      }
    }
    const mode = !this.ports.revokeMaterialRef && !this.ports.revokeMemoryRef ? "ledger_only"
      : !ledgerOnlyRefIds.length ? "port" : ledgerOnlyRefIds.length === revokedRefIds.length ? "ledger_only" : "mixed";
    const detail = { mode, revokedMaterialCount, revokedMemoryCount, revokedRefIds, retainedByManualEdit,
      retainedByContentChange, unverifiedRefIds, failedRefIds, ledgerOnlyRefIds };
    return failedRefIds.length || unverifiedRefIds.length || ledgerOnlyRefIds.length
      ? { ...detail, ok: false, code: "REVOKE_INCOMPLETE" } as const : { ...detail, ok: true } as const;
  }
}
