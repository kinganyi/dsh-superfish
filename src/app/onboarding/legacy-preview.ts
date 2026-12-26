/** Read/write compatibility only for existing pathless synthetic previews; no real run uses these tables. */
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import { inImmediateTx } from "../../storage/sqlite-engine.ts";
import { containsUnredactedCredential, redactCorpusText } from "../../domain/redact.ts";
import type { IngestMemoryPreview, IngestNotePreview, IngestPrivacyReport } from "../../domain/onboarding/types.ts";
import { OnboardingError } from "./scan-service.ts";
import type { IngestRunRow, OwnerAttribution4 } from "./ingest-runner.ts";
function parseJson<T>(text: unknown, fallback: T): T {
  try { return JSON.parse(String(text ?? "")) as T; } catch { return fallback; }
}
export class LegacyPreview {
  constructor(private readonly db: SqlDatabase, private readonly clock: () => string) {}
  confirm(runId: string, selectedNoteIds: readonly string[], selectedMemoryIds: readonly string[], attribution: OwnerAttribution4): {
    runId: string; status: string; importBatchId: string; importedDocsCount: number; importedMemoryCount: number;
    rejected: Array<{ id: string; reason: string }>; goVaultUrl: string; skippedStaleIds?: string[];
  } {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (row.status !== "ready_for_confirm") throw new OnboardingError("INGEST_RUN_NOT_READY", "这次初建还没有整理完，暂时不能确认入库。", 409);
    const notes = parseJson<IngestNotePreview[]>(row.notes_json, []);
    const memories = parseJson<IngestMemoryPreview[]>(row.memory_json, []);
    const noteSet = new Set(selectedNoteIds);
    const memSet = new Set(selectedMemoryIds);
    const chosenNotes = notes.filter((n) => noteSet.has(n.id));
    const chosenMems = memories.filter((m) => memSet.has(m.id));
    // Match within each preview first: a rejected item still existed, and is not stale.
    for (const n of chosenNotes) noteSet.delete(n.id);
    for (const m of chosenMems) memSet.delete(m.id);
    const skippedStaleIds = [...new Set([...noteSet, ...memSet])].sort();
    const rejected: Array<{ id: string; reason: string }> = [];
    const importBatchId = `ib_${runId}`;
    const ts = this.clock();
    let docs = 0; let mems = 0;
    inImmediateTx(this.db, () => {
      for (const n of chosenNotes) {
        const content = String(n.content ?? n.sourceExcerpt ?? "");
        if (content.length > 5000) { rejected.push({ id: n.id, reason: "内容过长，超过单篇硬门" }); continue; }
        if (containsUnredactedCredential(content)) { rejected.push({ id: n.id, reason: "仍含未脱敏的凭证，已拦下" }); continue; }
        this.db.prepare(
          "INSERT OR REPLACE INTO sf_ob3_ingested_docs (doc_id, run_id, import_batch, title, content, source_file, source_excerpt, tags_json, folder, status, created_at, removed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)",
        ).run(n.id, runId, importBatchId, n.title, content, n.sourceFile, n.sourceExcerpt, JSON.stringify(n.tags), n.folder, ts);
        docs += 1;
      }
      for (const m of chosenMems) {
        if (m.text.length > 1000) { rejected.push({ id: m.id, reason: "内容过长，超过记忆硬门" }); continue; }
        if (containsUnredactedCredential(m.text)) { rejected.push({ id: m.id, reason: "仍含未脱敏的凭证，已拦下" }); continue; }
        this.db.prepare(
          "INSERT OR REPLACE INTO sf_ob3_ingested_memories (memory_id, run_id, import_batch, text, scope_label, status, created_at, removed_at) VALUES (?, ?, ?, ?, ?, 'active', ?, NULL)",
        ).run(m.id, runId, importBatchId, m.text, m.scopeLabel, ts);
        mems += 1;
      }
      let stageLabel = "已入书房";
      if (skippedStaleIds.length > 0) {
        stageLabel = chosenNotes.length === 0 && chosenMems.length === 0
          ? `所选 ${skippedStaleIds.length} 项均已失效，已全部跳过，本次未导入。`
          : `已导入 ${docs} 篇知识与 ${mems} 条记忆，另有 ${skippedStaleIds.length} 项已失效，已跳过。`;
      }
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'completed', import_batch_id = ?, imported_docs_count = ?, imported_memory_count = ?, stage_label = ?, updated_at = ? WHERE run_id = ?")
        .run(importBatchId, docs, mems, stageLabel, ts, runId);
      this.db.prepare("INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'ingest_confirm', ?, ?, ?, ?, ?, ?)")
        .run(`oba_${randomUUID()}`, ts, runId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ importBatchId, docs, mems, rejected: rejected.length }));
    });
    return { runId, status: "completed", importBatchId, importedDocsCount: docs, importedMemoryCount: mems, rejected, skippedStaleIds, goVaultUrl: `/superfish/v3/vault?batch=${encodeURIComponent(importBatchId)}` };
  }

  rollback(runId: string, attribution: OwnerAttribution4): { rolledBack: true; revokedDocsCount: number; revokedMemoryCount: number; status: string } {
    const row = this.db.prepare("SELECT * FROM sf_ingest_runs WHERE run_id = ?").get(runId) as unknown as IngestRunRow | undefined;
    if (!row) throw new OnboardingError("INGEST_RUN_NOT_FOUND", "这次初建记录不存在。", 404);
    if (row.status !== "completed" || !row.import_batch_id) throw new OnboardingError("INGEST_RUN_NOT_ROLLBACKABLE", "这次初建还没有可撤回的入库记录。", 409);
    const ts = this.clock();
    let docs = 0; let mems = 0;
    inImmediateTx(this.db, () => {
      const d = this.db.prepare("UPDATE sf_ob3_ingested_docs SET status = 'rolled_back', removed_at = ? WHERE import_batch = ? AND status = 'pending'").run(ts, row.import_batch_id!);
      docs = Number(d.changes);
      const m = this.db.prepare("UPDATE sf_ob3_ingested_memories SET status = 'rolled_back', removed_at = ? WHERE import_batch = ? AND status = 'active'").run(ts, row.import_batch_id!);
      mems = Number(m.changes);
      this.db.prepare("UPDATE sf_ingest_runs SET status = 'rolled_back', updated_at = ? WHERE run_id = ?").run(ts, runId);
      this.db.prepare("INSERT INTO sf_ob3_audit_log (audit_id, ts, action, target_id, actor, on_behalf_of, recorded_by, delegation_ref, detail_json) VALUES (?, ?, 'ingest_rollback', ?, ?, ?, ?, ?, ?)")
        .run(`oba_${randomUUID()}`, ts, runId, attribution.actor, attribution.onBehalfOf, attribution.recordedBy, attribution.delegationRef, JSON.stringify({ docs, mems }));
    });
    return { rolledBack: true, revokedDocsCount: docs, revokedMemoryCount: mems, status: "rolled_back" };
  }
}
