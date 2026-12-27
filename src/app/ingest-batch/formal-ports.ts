import { randomUUID } from "node:crypto";
import type { SuperfishEngine } from "../../domain/engine.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { containsUnredactedCredential } from "../../domain/redact.ts";
import { inImmediateTx, type SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { CommitIntent } from "../../storage/ingest-batch-ledger.ts";
import type { IngestBatchPorts } from "./ingest-batch-service.ts";

type Engine = Pick<SuperfishEngine, "createVaultDoc" | "getVaultDocDetail" | "trashVaultDoc" |
  "proposeEvolutionItem" | "getEvolutionProposal" | "rejectEvolutionProposal" | "listVaultTrash" | "listVaultDocs">;
const writer = "worker:directory-ingest";
const prefix = "k8:sha256:";
const revokeReason = "撤回目录导入";

function materialDraft(candidateId: string, title: string, bodyText: string, sourceRef: string) {
  const name = title.replace(/[\\/:*?"<>|\p{C}]/gu, "_").slice(0, 48);
  const relPath = `导入资料/笔记-${name}-${sha256Hex(candidateId).slice(0, 20)}.md`;
  const content = `# ${title}\n\n来源：${sourceRef}\n\n${bodyText}`;
  return { relPath, content };
}

/** Existing five-column control schema: versioned marker, not a fabricated analysis batch.
 * The normal edit + external sync paths already remove obsolete rows. For bulk replacement
 * paths call invalidateChanged before pulling the next analysis batch. */
export function createVaultMetaPort(db: SqlDatabase, engine: Pick<Engine, "getVaultDocDetail">): NonNullable<IngestBatchPorts["vaultMeta"]> {
  return {
    prefill(item, source) {
      const doc = engine.getVaultDocDetail(item.committedRefId);
      if (!doc.ok || doc.data.diskChanged || !doc.data.body.trim() || doc.data.currentVersion !== 1 ||
          doc.data.contentSha256 !== item.contentSha256) return false;
      const summary = (source.excerptText || doc.data.body).replace(/^#+\s*/u, "").replace(/\s+/gu, " ").trim().slice(0, 240);
      const category = source.tags[0]?.trim() || source.sourceRef.split("/").at(-2) || "本地文档";
      if (!summary || containsUnredactedCredential(summary + "\n" + category)) return false;
      const marker = prefix + sha256Hex(doc.data.body);
      db.prepare(`INSERT INTO sf_vault_doc_meta(doc_id,category,summary,analyzed_batch_id,updated_at)
        VALUES(?,?,?,?,?) ON CONFLICT(doc_id) DO NOTHING`).run(doc.data.docId, category.slice(0, 80), summary, marker, new Date().toISOString());
      const existing = db.prepare("SELECT analyzed_batch_id FROM sf_vault_doc_meta WHERE doc_id=?").get(doc.data.docId);
      return existing?.analyzed_batch_id === marker;
    },
    clear(docId) { db.prepare("DELETE FROM sf_vault_doc_meta WHERE doc_id=?").run(docId); },
    invalidateChanged() {
      let changed = 0;
      const rows = db.prepare("SELECT doc_id,analyzed_batch_id FROM sf_vault_doc_meta WHERE analyzed_batch_id LIKE ?").all(prefix + "%");
      for (const row of rows) {
        const doc = engine.getVaultDocDetail(String(row.doc_id));
        if (doc.ok && !doc.data.diskChanged && prefix + sha256Hex(doc.data.body) === row.analyzed_batch_id) continue;
        db.prepare("DELETE FROM sf_vault_doc_meta WHERE doc_id=? AND analyzed_batch_id=?").run(row.doc_id, row.analyzed_batch_id);
        changed++;
      }
      return changed;
    },
  };
}

/** One formal object per candidate: create-only in the vault, proposed-only in admissions.
 * No second import/rollback batch; K8 owns all reference and version guards. */
export function createFormalIngestPorts(db: SqlDatabase, engine: Engine, scopeId = "bot:superfish",
  memoryDb?: SqlDatabase): IngestBatchPorts {
  const vaultMeta = createVaultMetaPort(db, engine);
  const options = { actorKind: "worker" as const, attribution: { recordedBy: "k8:ingest", onBehalfOf: "human:owner", delegationRef: "owner_panel:ingest_confirm" } };
  const safe = (...strings: string[]) => strings.every(s => !!s.trim() && !containsUnredactedCredential(s));

  /** Idempotent material return: verify source, writer, version and content hash before reusing an id. */
  const findMaterialReceipt = (candidateId: string, title: string, bodyText: string, sourceRef: string):
    { candidateId: string; committedRefId: string; contentSha256?: string } | null => {
    const { relPath, content } = materialDraft(candidateId, title, bodyText, sourceRef);
    const contentSha256 = sha256Hex(content);
    let docId: string | null = null;
    if (memoryDb) {
      const byPath = memoryDb.prepare("SELECT doc_id FROM vault_doc WHERE lower(rel_path)=lower(?) ORDER BY doc_id LIMIT 1").get(relPath);
      if (byPath) docId = String(byPath.doc_id);
      if (!docId) {
        // Cross-run stable key: same source line + writer + version + content hash, never title alone.
        const hits = memoryDb.prepare(`SELECT d.doc_id FROM vault_doc d JOIN vault_version v
          ON v.doc_id=d.doc_id AND v.version=d.current_version
          WHERE d.current_version=1 AND v.captured_by=? AND v.body=? ORDER BY d.doc_id`).all(writer, content);
        if (hits.length === 1) docId = String(hits[0].doc_id);
      }
      if (docId) {
        const captured = memoryDb.prepare("SELECT captured_by FROM vault_version WHERE doc_id=? AND version=1").get(docId);
        if (!captured || String(captured.captured_by) !== writer) return null;
      }
    } else {
      const list = engine.listVaultDocs({ query: sha256Hex(candidateId).slice(0, 20) });
      if (list.ok) {
        const hit = list.data.find((d) => d.relPath === relPath);
        if (hit) docId = hit.docId;
      }
    }
    if (!docId) return null;
    const detail = engine.getVaultDocDetail(docId);
    if (!detail.ok) return null;
    const d = detail.data;
    if (d.currentVersion !== 1 || d.aiVisible || d.diskChanged || d.contentSha256 !== contentSha256 || d.body !== content) return null;
    return { candidateId, committedRefId: d.docId, contentSha256: d.contentSha256 };
  };

  /** Idempotent memory return by the same source reference, scope, writer, original text and content hash. */
  const findMemoryReceipt = (candidateId: string, content: string, sourceRef: string):
    { candidateId: string; committedRefId: string; contentSha256?: string } | null => {
    if (!memoryDb) return null;
    const rows = memoryDb.prepare(`SELECT proposal_id, scope_id, body, proposed_by, status, source_refs_json,
      adopted_edit_id, published_entry_id FROM mem_admissions
      WHERE scope_id=? AND proposed_by=? AND body=? ORDER BY proposed_at ASC, proposal_id ASC`).all(scopeId, writer, content);
    for (const row of rows) {
      if (row.adopted_edit_id !== null || row.published_entry_id !== null) continue;
      let refs: unknown = null;
      try { refs = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { continue; }
      if (!Array.isArray(refs)) continue;
      const matches = refs.some((r) => r && typeof r === "object" && (r as Record<string, unknown>).kind === "ingest"
        && (r as Record<string, unknown>).sourceRef === sourceRef
        && ((r as Record<string, unknown>).candidateId === candidateId || (r as Record<string, unknown>).candidateId === undefined));
      if (!matches) continue;
      const view = engine.getEvolutionProposal(String(row.proposal_id));
      if (!view.ok || view.data.proposedBy !== writer || view.data.body !== content || view.data.editCount !== 0) continue;
      return { candidateId, committedRefId: String(row.proposal_id), contentSha256: sha256Hex(content) };
    }
    return null;
  };

  const withdrawMemory = (id: string, guard: { runId: string; batchToken: string; actor: string;
    expected: { contentSha256?: string }; candidateId?: string; sourceRef?: string }): boolean => {
    if (!memoryDb || !guard.expected.contentSha256) return false;
    const row = memoryDb.prepare(`SELECT proposal_id, scope_id, status, proposed_by, body, adopted_edit_id,
      published_entry_id, source_refs_json FROM mem_admissions WHERE proposal_id=?`).get(id);
    if (!row) return false;
    if (String(row.scope_id) !== scopeId || String(row.proposed_by) !== writer) return false;
    if (String(row.status) !== "proposed" || row.adopted_edit_id !== null || row.published_entry_id !== null) return false;
    if (sha256Hex(String(row.body)) !== guard.expected.contentSha256) return false;
    let refs: unknown = null;
    try { refs = JSON.parse(String(row.source_refs_json ?? "[]")); } catch { return false; }
    if (!Array.isArray(refs) || !refs.some((r) => r && typeof r === "object" && (r as Record<string, unknown>).kind === "ingest"
      && (r as Record<string, unknown>).candidateId === guard.candidateId
      && (guard.sourceRef === undefined || (r as Record<string, unknown>).sourceRef === guard.sourceRef))) return false;
    const edits = Number(memoryDb.prepare("SELECT count(*) AS n FROM mem_admission_edits WHERE proposal_id=? AND revision > 0").get(id)?.n ?? 0);
    if (edits !== 0) return false;
    const ts = new Date().toISOString();
    const changed = inImmediateTx(memoryDb, () => memoryDb.prepare(`UPDATE mem_admissions SET status='withdrawn',
      ready_state='decided', decided_by=?, decided_at=? WHERE proposal_id=? AND status='proposed'
        AND adopted_edit_id IS NULL AND published_entry_id IS NULL`).run(guard.actor, ts, id));
    if (!Number(changed.changes)) return false;
    try {
      db.prepare(`INSERT OR IGNORE INTO sf_os_audit_log(audit_id,ts,category,action,target_id,actor,on_behalf_of,recorded_by,delegation_ref,detail_json)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(`withdraw_${id}`, ts, "home_growth_withdraw", "withdraw", id, guard.actor,
        "human:owner", writer, `ingest_revoke:${guard.runId}:${guard.batchToken}`,
        JSON.stringify({ proposalId: id, runId: guard.runId, batchToken: guard.batchToken, candidateId: guard.candidateId ?? null,
          reason: "撤回资料初建候选（批次撤回）" }));
    } catch { /* the withdrawal already happened; audit failure must not re-open a terminal state */ }
    return true;
  };

  return {
    requireVaultMeta: true, vaultMeta,
    commitMaterial(items) {
      return items.flatMap(({ candidateId, title, bodyText, sourceRef }) => {
        if (!safe(title, bodyText, sourceRef)) return [];
        const { relPath, content } = materialDraft(candidateId, title, bodyText, sourceRef);
        const existing = findMaterialReceipt(candidateId, title, bodyText, sourceRef);
        if (existing) return [existing];
        const r = engine.createVaultDoc({ relPath, content, actorId: writer, aiVisible: false }, options);
        return r.ok ? [{ candidateId, committedRefId: r.data.docId, contentSha256: r.data.contentSha256 }] : [];
      });
    },
    commitMemory(items) {
      return items.flatMap(({ candidateId, content, sourceRef }) => {
        if (!safe(content, sourceRef) || content.length > 1000) return [];
        const existing = findMemoryReceipt(candidateId, content, sourceRef);
        if (existing) return [existing];
        const r = engine.proposeEvolutionItem({ scopeId, kind: "lesson", title: `资料摘录：${sourceRef}`.slice(0, 80),
          body: content, sourceRefs: [{ kind: "ingest", candidateId, sourceRef }], proposedBy: writer, proposerKind: "worker" });
        return r.ok && r.data.status === "proposed" ? [{ candidateId, committedRefId: r.data.proposalId,
          contentSha256: sha256Hex(r.data.body) }] : [];
      });
    },
    verifyCommitIntent(intent: CommitIntent) {
      if (intent.kind === "material") {
        if (intent.title === undefined || intent.text === undefined) return null;
        return findMaterialReceipt(intent.candidateId, intent.title, intent.text, intent.sourceRef);
      }
      if (intent.text === undefined) return null;
      return findMemoryReceipt(intent.candidateId, intent.text, intent.sourceRef);
    },
    getCommittedRevokeState(id, kind) {
      if (kind === "memory") {
        const p = engine.getEvolutionProposal(id);
        if (!p.ok) return "unknown";
        return p.data.status === "withdrawn" ? "revoked" : "present";
      }
      try {
        const trash = engine.listVaultTrash();
        if (trash.ok && trash.data.some((e) => e.docId === id && e.reason === revokeReason)) return "revoked";
      } catch { /* fall through to detail check */ }
      return engine.getVaultDocDetail(id).ok ? "present" : "unknown";
    },
    getCommittedCurrentMeta(ids) {
      const out: Record<string, { lastModifiedBy: string; contentSha256: string }> = Object.create(null);
      for (const id of ids) {
        const d = engine.getVaultDocDetail(id);
        if (d.ok) {
          if (!d.data.diskChanged) out[id] = { lastModifiedBy: d.data.currentVersion === 1 && !d.data.aiVisible ? writer : "owner",
            contentSha256: d.data.contentSha256 };
          continue;
        }
        const p = engine.getEvolutionProposal(id);
        if (p.ok) out[id] = { lastModifiedBy: p.data.status === "proposed" && !p.data.editCount && p.data.proposedBy === writer
          ? writer : "owner", contentSha256: sha256Hex(p.data.body) };
      }
      return out;
    },
    revokeMaterialRef(id, guard) {
      const d = engine.getVaultDocDetail(id);
      if (!d.ok || d.data.currentVersion !== 1 || d.data.aiVisible || d.data.diskChanged || !guard.expected.contentSha256 ||
          d.data.contentSha256 !== guard.expected.contentSha256) return false;
      return engine.trashVaultDoc(id, { baseSha256: guard.expected.contentSha256, reason: revokeReason }, guard.actor).ok;
    },
    revokeMemoryRef(id, guard) {
      return withdrawMemory(id, guard);
    },
  };
}
