import { randomUUID } from "node:crypto";
import {
  IngestBatchLedger, isId, isIds, validInput,
  type Candidate, type CandidateKind, type CommitReceipt, type CommitSelection, type CommittedItem,
} from "../../storage/ingest-batch-ledger.ts";

type Awaitable<T> = T | Promise<T>;
type WriteResult = Omit<CommittedItem, "kind">;
interface CurrentMeta { lastModifiedBy: string; contentSha256?: string }
interface RevokeGuard { runId: string; batchToken: string; actor: string; expected: CurrentMeta }
/** Downstream adapters must compare the supplied version and ownership in their own write transaction. */
type RevokePort = (refId: string, guard: RevokeGuard) => Awaitable<void | boolean | { ok: boolean }>;
export interface IngestBatchPorts {
  commitMaterial?: (items: Array<{
    candidateId: string; title: string; bodyText: string; tags: string[]; sourceRef: string;
  }>) => Awaitable<WriteResult[]>;
  commitMemory?: (items: Array<{ candidateId: string; content: string; sourceRef: string }>) => Awaitable<WriteResult[]>;
  getCommittedCurrentMeta?: (ids: string[]) => Awaitable<Record<string, CurrentMeta>>;
  revokeMaterialRef?: RevokePort;
  revokeMemoryRef?: RevokePort;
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

function result(batchToken: string, { committedRefs, failedCandidateIds }: CommitReceipt) {
  return { ok: true, batchToken, committedRefs, failedCandidateIds,
    materialCommittedCount: committedRefs.filter((r) => r.kind === "material").length,
    memoryCommittedCount: committedRefs.filter((r) => r.kind === "memory").length } as const;
}

export class IngestBatchService {
  constructor(private readonly ledger: IngestBatchLedger, private readonly ports: IngestBatchPorts = {}) {}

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
    const submission = this.submitBatch(runId, token, opts.expectedSelection);
    this.pending.set(key, submission);
    try { return await submission; } finally { this.pending.delete(key); }
  }

  private async submitBatch(runId: string, batchToken: string, expected?: CommitSelection) {
    const start = this.ledger.beginCommit(runId, batchToken, expected);
    if (!start.ok) return start;
    if (start.replay) return result(batchToken, start.receipt);
    await this.submitKind(runId, batchToken, "material", start.material);
    await this.submitKind(runId, batchToken, "memory", start.memory);
    return result(batchToken, this.ledger.finishCommit(runId, batchToken));
  }

  async revokeBatch(runId: string, opts: { batchToken: string; actor: string; reason?: string }) {
    const { batchToken, actor, reason } = opts;
    validInput(isId(actor) && (reason === undefined || typeof reason === "string"));
    const claim = randomUUID();
    const items = this.ledger.claimRevoke(runId, batchToken, claim);
    const retainedByManualEdit: string[] = [], retainedByContentChange: string[] = [], unverifiedRefIds: string[] = [];
    const revokedRefIds: string[] = [], failedRefIds: string[] = [], ledgerOnlyRefIds: string[] = [];
    let revokedMaterialCount = 0, revokedMemoryCount = 0;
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
      if (meta && isId(meta.lastModifiedBy) && (meta.lastModifiedBy.trim() === "owner" || meta.lastModifiedBy.trim().startsWith("human:"))) {
        retainedByManualEdit.push(id);
        disposition = "manual_edit";
      } else if ((port || this.ports.getCommittedCurrentMeta) && (!meta || !isId(meta.lastModifiedBy)
        || (item.contentSha256 && !isId(meta.contentSha256)))) {
        unverifiedRefIds.push(id);
        disposition = "unverified";
      } else if (item.contentSha256 && meta && meta.contentSha256 !== item.contentSha256) {
        retainedByContentChange.push(id);
        disposition = "content_changed";
      } else if (!port) {
        ledgerOnlyRefIds.push(id);
        disposition = "ledger_only";
      } else {
        try {
          const out = await port(id, { runId, batchToken, actor, expected: meta! });
          disposition = out === undefined || out === true || (typeof out === "object" && out?.ok === true) ? "revoked" : "failed";
        } catch {
          disposition = "failed";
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
    return { ok: true, mode, revokedMaterialCount, revokedMemoryCount, revokedRefIds, retainedByManualEdit,
      retainedByContentChange, unverifiedRefIds, failedRefIds, ledgerOnlyRefIds } as const;
  }
}
