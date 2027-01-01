import type { IngestMemoryPreview, IngestNotePreview } from "../../domain/onboarding/types.ts";
import { IngestBatchLedger, type CandidateInput } from "../../storage/ingest-batch-ledger.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import { IngestBatchService, type IngestBatchPorts } from "../ingest-batch/ingest-batch-service.ts";
import { OnboardingError } from "./scan-service.ts";
import type { IngestRunRow, OwnerAttribution4 } from "./ingest-runner.ts";

/** sf_ingest_runs is only a scanner cursor / old UI projection. K8 alone owns objects and receipts. */
export class DirectoryCommit {
  private readonly ledger: IngestBatchLedger;
  private readonly service: IngestBatchService;
  constructor(private readonly db: SqlDatabase, private readonly ports: IngestBatchPorts = {}) {
    this.ledger = new IngestBatchLedger(db);
    this.service = new IngestBatchService(this.ledger, { ...ports, requireVaultMeta: true });
  }

  /** Reconcile durable intents BEFORE releasing an orphaned committing reservation, then release it. */
  private async recoverInterrupted(runId: string): Promise<void> {
    let state: ReturnType<IngestBatchLedger["getReview"]>["run"];
    try { state = this.ledger.getReview(runId).run; } catch { return; }
    if (state.status === "committing" && !this.service.hasActiveCommit(runId)) {
      await this.service.recoverStaleCommit(runId);
      this.ledger.releaseStaleCommit(runId, state.commitBatchToken ?? undefined);
    }
  }

  private prepare(row: IngestRunRow, actor: OwnerAttribution4) {
    const runId = row.run_id;
    const notes: IngestNotePreview[] = JSON.parse(row.notes_json);
    const memories: (IngestMemoryPreview & { sourceFile: string })[] = JSON.parse(row.memory_json);
    const candidates: CandidateInput[] = [
      ...notes.map(n => ({ candidateId: n.id, kind: "material" as const, title: n.title, excerptText: n.content,
        tags: [...n.tags], sourceRef: n.sourceFile })),
      ...memories.map(m => ({ candidateId: m.id, kind: "memory" as const, title: m.text.slice(0, 80),
        excerptText: m.text, sourceRef: m.sourceFile })),
    ];
    const run = this.ledger.createPreviewRun({ ...actor, runId, idempotencyKey: `directory:${runId}`,
      rootDirs: [row.directory_name], previewFiles: notes.map(n => ({ sourceRef: n.sourceFile, status: "readable" })) });
    if (run.runId !== runId) throw new OnboardingError("INGEST_RUN_CONFLICT", "这次初建的目录范围已变化。", 409);
    if (run.status === "committing" && !this.service.hasActiveCommit(runId)) {
      // Orphaned reservation from a previous crashed process/failed attempt; preserve committed items and retry the rest.
      this.ledger.releaseStaleCommit(runId, run.commitBatchToken ?? undefined);
    }
    if (run.status === "preview_ready") {
      if (!this.ledger.confirmScope(runId).ok) throw new OnboardingError("INGEST_RUN_CONFLICT", "请刷新后重试。", 409);
      this.ledger.upsertCandidates(runId, candidates);
      this.ledger.updateRunProgress(runId, { deltaProcessed: notes.length, status: "ready_for_selection" });
    }
    const review = this.ledger.getReview(runId);
    if (review.run.status === "committing") throw new OnboardingError("COMMIT_IN_PROGRESS", "这批资料正在提交，请稍后核对回执。", 409);
    // The other entry point can update review rows. Never accept changed text under an old checkbox.
    const snapshot = new Map(candidates.map(c => [c.candidateId, c]));
    for (const c of [...review.material, ...review.memory]) {
      const expected = snapshot.get(c.candidateId);
      if (!expected || expected.sourceRef !== c.sourceRef || expected.kind !== c.kind || expected.title !== c.title ||
          expected.excerptText !== c.excerptText || JSON.stringify(expected.tags ?? []) !== JSON.stringify(c.tags)) {
        throw new OnboardingError("INGEST_PREVIEW_CHANGED", "预览内容已变化，请重新确认。", 409);
      }
    }
    return review;
  }

  async confirm(row: IngestRunRow, docs: readonly string[], memories: readonly string[], actor: OwnerAttribution4) {
    const runId = row.run_id;
    if (!["ready_for_confirm", "completed"].includes(row.status)) throw new OnboardingError("INGEST_RUN_NOT_READY", "暂时不能确认入库。", 409);
    await this.recoverInterrupted(runId);
    const { pending, stale, ids, token } = inImmediateTx(this.db, () => {
      const review = this.prepare(row, actor);
      const stale = new Set<string>();
      let pending = 0;
      const choose = (kind: "memory" | "material", requested: readonly string[]) => {
        const set = new Set(requested);
        const selectIds: string[] = [], deselectIds: string[] = [];
        for (const c of review[kind]) {
          if (set.delete(c.candidateId)) {
            selectIds.push(c.candidateId);
            if (!c.committed) pending++;
          } else if (!c.committed) deselectIds.push(c.candidateId);
        }
        for (const id of set) stale.add(id);
        if (row.status !== "completed") this.ledger.setSelection(runId, { kind, selectIds, deselectIds });
        return selectIds;
      };
      const ids = { selectedMaterialIds: choose("material", docs), selectedMemoryIds: choose("memory", memories) };
      if (row.status === "completed" && pending) throw new OnboardingError("INGEST_ALREADY_CONFIRMED", "这次初建已确认。", 409);
      const token = `ib_${runId}_${review.run.revision}`;
      if (!pending && review.run.status === "ready_for_selection") {
        // No reservation and no writes for intentional skip. Seal the review against later commits.
        this.db.prepare("UPDATE sf_ingest_batch_runs SET status='cancelled',stop_reason='EMPTY_SELECTION',revision=revision+1 WHERE run_id=?").run(runId);
      }
      return { pending, stale, ids, token };
    });
    const result = pending ? await this.service.commitSelected(runId, { batchToken: token, expectedSelection: ids }) : null;
    const missingPorts = this.service.missingPorts(!!ids.selectedMaterialIds.length, !!ids.selectedMemoryIds.length);
    const failedCandidateIds = result && "failedCandidateIds" in result ? result.failedCandidateIds : [];
    const live = this.references(runId);
    const importedDocsCount = live.filter(r => r.kind === "material").length;
    const importedMemoryCount = live.length - importedDocsCount;
    const importBatchId = String(live[0]?.batch_token ?? row.import_batch_id ?? token);
    const skippedStaleIds = [...stale].sort();
    const metaFailedRefIds = result && "metaFailedRefIds" in result ? result.metaFailedRefIds : [];
    if (row.status !== "completed") {
      const material = this.ledger.getReview(runId).material;
      for (const ref of live.filter(r => r.kind === "material")) {
        const source = material.find(c => c.candidateId === ref.candidate_id)!;
        const id = String(ref.committed_ref_id);
        try {
          if (this.ports.vaultMeta?.prefill({ kind: "material", committedRefId: id, candidateId: source.candidateId,
            contentSha256: String(ref.content_sha256) }, source)) continue;
        } catch { /* retry metadata only */ }
        if (!metaFailedRefIds.includes(id)) metaFailedRefIds.push(id);
      }
    }
    const ok = (!result || result.ok) && !metaFailedRefIds.length;
    const status = ok ? "completed" : "ready_for_confirm";
    const label = !ok ? "部分资料未处理，请核对后重试" : live.length ? `已导入 ${importedDocsCount} 篇知识，${importedMemoryCount} 条记忆待审` : "已跳过，本次未导入";
    this.db.prepare(`UPDATE sf_ingest_runs SET status=?,import_batch_id=?,imported_docs_count=?,imported_memory_count=?,stage_label=?,updated_at=? WHERE run_id=?`)
      .run(status, importBatchId, importedDocsCount, importedMemoryCount, label + (stale.size ? `，另有 ${stale.size} 项已失效，已跳过。` : ""), new Date().toISOString(), runId);
    return { ok, runId, importBatchId, importedDocsCount, importedMemoryCount, status, skippedStaleIds,
      ...(ok ? {} : { code: result && !result.ok ? result.code : "VAULT_META_INCOMPLETE", missingPorts }),
      failedCandidateIds, metaFailedRefIds, rejected: failedCandidateIds.map(id => ({ id, reason: "未取得正式写入回执" })),
      goVaultUrl: `/superfish/v3/vault?batch=${encodeURIComponent(importBatchId)}` };
  }

  private references(runId: string) {
    return this.db.prepare("SELECT * FROM sf_ingest_commit_ledger WHERE run_id=? AND revoked_at IS NULL ORDER BY id").all(runId);
  }
  async rollback(runId: string, actor: OwnerAttribution4) {
    await this.recoverInterrupted(runId);
    const runState = this.ledger.getReview(runId).run;
    if (runState.status === "committing" && !this.service.hasActiveCommit(runId)) {
      this.ledger.releaseStaleCommit(runId, runState.commitBatchToken ?? undefined);
    }
    const tokens = new Set(this.references(runId).map(r => String(r.batch_token)));
    if (!tokens.size) throw new OnboardingError("INGEST_RUN_NOT_ROLLBACKABLE", "没有可撤回的实际入库记录。", 409);
    const outcomes = [];
    for (const batchToken of tokens) outcomes.push(await this.service.revokeBatch(runId, { batchToken, actor: actor.actor }));
    const ok = outcomes.every(o => o.ok);
    const status = ok ? "rolled_back" : "rollback_incomplete";
    this.db.prepare("UPDATE sf_ingest_runs SET status=?,stage_label=?,updated_at=? WHERE run_id=?")
      .run(status, ok ? "已撤回未改动的项目" : "部分资料未能撤回", new Date().toISOString(), runId);
    return { ok, rolledBack: ok, status, outcomes, ...(!ok ? { code: "REVOKE_INCOMPLETE" } : {}),
      revokedDocsCount: outcomes.reduce((n, o) => n + o.revokedMaterialCount, 0),
      revokedMemoryCount: outcomes.reduce((n, o) => n + o.revokedMemoryCount, 0) };
  }
}
