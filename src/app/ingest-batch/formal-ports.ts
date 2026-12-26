import type { SuperfishEngine } from "../../domain/engine.ts";
import { sha256Hex } from "../../domain/hashing.ts";
import { containsUnredactedCredential } from "../../domain/redact.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { IngestBatchPorts } from "./ingest-batch-service.ts";

type Engine = Pick<SuperfishEngine, "createVaultDoc" | "getVaultDocDetail" | "trashVaultDoc" |
  "proposeEvolutionItem" | "getEvolutionProposal" | "rejectEvolutionProposal">;
const writer = "worker:directory-ingest";
const prefix = "k8:sha256:";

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
export function createFormalIngestPorts(db: SqlDatabase, engine: Engine, scopeId = "bot:superfish"): IngestBatchPorts {
  const vaultMeta = createVaultMetaPort(db, engine);
  const options = { actorKind: "worker" as const, attribution: { recordedBy: "k8:ingest", onBehalfOf: "human:owner", delegationRef: "owner_panel:ingest_confirm" } };
  const safe = (...strings: string[]) => strings.every(s => !!s.trim() && !containsUnredactedCredential(s));
  return {
    requireVaultMeta: true, vaultMeta,
    commitMaterial(items) {
      return items.flatMap(({ candidateId, title, bodyText, sourceRef }) => {
        if (!safe(title, bodyText, sourceRef)) return [];
        const name = title.replace(/[\\/:*?"<>|\p{C}]/gu, "_").slice(0, 48);
        const relPath = `导入资料/笔记-${name}-${sha256Hex(candidateId).slice(0, 20)}.md`;
        const content = `# ${title}\n\n来源：${sourceRef}\n\n${bodyText}`;
        const r = engine.createVaultDoc({ relPath, content, actorId: writer, aiVisible: false }, options);
        return r.ok ? [{ candidateId, committedRefId: r.data.docId, contentSha256: r.data.contentSha256 }] : [];
      });
    },
    commitMemory(items) {
      return items.flatMap(({ candidateId, content, sourceRef }) => {
        if (!safe(content, sourceRef) || content.length > 1000) return [];
        const r = engine.proposeEvolutionItem({ scopeId, kind: "lesson", title: `资料摘录：${sourceRef}`.slice(0, 80),
          body: content, sourceRefs: [{ kind: "ingest", candidateId, sourceRef }], proposedBy: writer, proposerKind: "worker" });
        return r.ok && r.data.status === "proposed" ? [{ candidateId, committedRefId: r.data.proposalId,
          contentSha256: sha256Hex(r.data.body) }] : [];
      });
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
      return engine.trashVaultDoc(id, { baseSha256: guard.expected.contentSha256, reason: "撤回目录导入" }, guard.actor).ok;
    },
    revokeMemoryRef(id, guard) {
      const p = engine.getEvolutionProposal(id);
      if (!p.ok || p.data.proposedBy !== writer || p.data.status !== "proposed" || p.data.editCount ||
          sha256Hex(p.data.body) !== guard.expected.contentSha256) return false;
      return engine.rejectEvolutionProposal({ proposalId: id, reason: "撤回资料初建候选", actorId: guard.actor, actorKind: "human" }).ok;
    },
  };
}
