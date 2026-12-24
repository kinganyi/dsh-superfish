import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "./sqlite-engine.ts";
import { checkChange, nonblank, requireStudy, studyWrite, validConfidence } from "./truth-provenance-store.ts";

type NoteContent = { title: string; bodyMd: string; tags?: readonly string[] };
type NewNote = NoteContent & { noteId: string; folder?: string; sourceTruthNodeId?: string; actor: string };
type EditNote = Partial<NoteContent> & { expectedVersion: number; editSummary?: string; actor: string };
type NoteSearch = { query: string; folder?: string; tag?: string; includeArchived?: boolean; limit?: number; offset?: number };
const TARGET_KINDS = ["truth_node", "artifact", "corpus_log", "file_path", "note"] as const;
type SourceLink = { noteId: string; targetKind: typeof TARGET_KINDS[number]; targetRef: string; anchorText?: string };
type EntityInput = { entityId?: string; name: string; entityType: string; attrs?: Record<string, unknown> };
type RelationInput = {
  subjectId: string; predicate: string; objectId: string; evidenceNoteId?: string; truthNodeId?: string; confidence?: number;
};
type NoteRow = {
  noteId: string; title: string; bodyMd: string; tagsJson: string; archived: number; folder: string; currentVersion: number;
  version: number; actor: string; editSummary: string | null; createdBy: string; createdAt: string; updatedAt: string;
};
const NOTE_SELECT = `SELECT n.note_id AS noteId, n.folder, n.archived, n.current_version AS currentVersion,
  n.created_by AS createdBy, n.created_at AS createdAt, v.version, v.title, v.body_md AS bodyMd, v.tags_json AS tagsJson,
  v.actor, v.edit_summary AS editSummary, v.created_at AS updatedAt FROM sf_vault_notes n
  JOIN sf_vault_note_versions v ON v.note_id=n.note_id`;
function toNote({ tagsJson, archived, ...row }: NoteRow) {
  return { ...row, tags: JSON.parse(tagsJson) as string[], archived: archived === 1 };
}
function tagsJson(tags: readonly string[] = []) {
  requireStudy(Array.isArray(tags) && tags.every(nonblank));
  return JSON.stringify([...new Set(tags.map(tag => tag.trim()))]);
}
function validVersion(v: number) { return Number.isSafeInteger(v) && v > 0; }
function optionalText(v: unknown) { return v === undefined || (typeof v === "string" && !v.includes("\0")); }

export class VaultStudyStore {
  constructor(private readonly db: SqlDatabase) {}

  private hasNote(id: string) {
    return nonblank(id) && !!this.db.prepare("SELECT 1 FROM sf_vault_notes WHERE note_id=?").get(id);
  }
  private hasTruth(id: string) {
    return nonblank(id) && !!this.db.prepare("SELECT 1 FROM sf_truth_nodes WHERE node_id=?").get(id);
  }
  private snapshot(id: string, actor: string, summary: string | null) {
    checkChange(this.db.prepare(`INSERT INTO sf_vault_note_versions
      (note_id,version,title,body_md,tags_json,edit_summary,actor,created_at)
      SELECT note_id,current_version,title,body_md,tags_json,?,?,updated_at FROM sf_vault_notes WHERE note_id=?`)
      .run(summary, actor, id));
  }
  createNote(input: NewNote) {
    return studyWrite(this.db, () => {
      const { noteId, title, bodyMd, folder = "", actor, sourceTruthNodeId } = input;
      requireStudy(nonblank(noteId) && nonblank(title) && typeof bodyMd === "string" && optionalText(bodyMd)
        && optionalText(folder) && nonblank(actor));
      requireStudy(!this.hasNote(noteId), "NOTE_ALREADY_EXISTS");
      const now = new Date().toISOString();
      checkChange(this.db.prepare(`INSERT INTO sf_vault_notes
        (note_id,title,body_md,folder,tags_json,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)`)
        .run(noteId, title, bodyMd, folder, tagsJson(input.tags), actor, now, now));
      this.snapshot(noteId, actor, null);
      if (sourceTruthNodeId !== undefined) {
        this.link({ noteId, targetKind: "truth_node", targetRef: sourceTruthNodeId });
      }
      return { noteId, currentVersion: 1, version: 1 };
    });
  }

  getNote(noteId: string, version?: number) {
    requireStudy(nonblank(noteId) && (version === undefined || validVersion(version)));
    const row = this.db.prepare(`${NOTE_SELECT} WHERE n.note_id=? AND v.version=coalesce(?,n.current_version)`)
      .get(noteId, version ?? null) as NoteRow | undefined;
    return row ? toNote(row) : null;
  }
  private append(noteId: string, edit: EditNote) {
    const { expectedVersion, title, bodyMd, tags, editSummary, actor } = edit;
    requireStudy(validVersion(expectedVersion) && nonblank(actor) && (title === undefined || nonblank(title))
      && optionalText(bodyMd) && optionalText(editSummary) && (title !== undefined || bodyMd !== undefined || tags !== undefined));
    const current = this.getNote(noteId);
    requireStudy(current, "NOTE_NOT_FOUND");
    requireStudy(current.currentVersion === expectedVersion, "VERSION_CONFLICT");
    checkChange(this.db.prepare(`UPDATE sf_vault_notes SET title=?,body_md=?,tags_json=?,updated_at=?,current_version=current_version+1
      WHERE note_id=? AND current_version=?`).run(title ?? current.title, bodyMd ?? current.bodyMd,
        tagsJson(tags === undefined ? current.tags : tags), new Date().toISOString(), noteId, expectedVersion));
    this.snapshot(noteId, actor, editSummary ?? null);
    return { noteId, version: expectedVersion + 1, currentVersion: expectedVersion + 1 };
  }
  updateNote(noteId: string, edit: EditNote) {
    return studyWrite(this.db, () => this.append(noteId, edit));
  }
  restoreVersion(noteId: string, targetVersion: number, actor: string) {
    return studyWrite(this.db, () => {
      requireStudy(validVersion(targetVersion) && nonblank(actor) && nonblank(noteId));
      requireStudy(this.hasNote(noteId), "NOTE_NOT_FOUND");
      const old = this.getNote(noteId, targetVersion);
      requireStudy(old, "VERSION_NOT_FOUND");
      // currentVersion is the head observed under BEGIN IMMEDIATE; version identifies the historical snapshot.
      return this.append(noteId, { expectedVersion: old.currentVersion, title: old.title, bodyMd: old.bodyMd,
        tags: old.tags, actor, editSummary: `RESTORED_FROM:${targetVersion}` });
    });
  }
  archiveNote(noteId: string) {
    return studyWrite(this.db, () => {
      const current = this.getNote(noteId);
      requireStudy(current, "NOTE_NOT_FOUND");
      if (!current.archived) checkChange(this.db.prepare(`UPDATE sf_vault_notes SET archived=1,updated_at=?
        WHERE note_id=? AND archived=0 AND current_version=?`).run(new Date().toISOString(), noteId, current.currentVersion));
      return { noteId, archived: true };
    });
  }

  searchNotes(input: NoteSearch) {
    const { query, folder, tag, includeArchived = false, limit: requested = 50, offset = 0 } = input;
    requireStudy(typeof query === "string" && optionalText(query) && optionalText(folder) && (tag === undefined || nonblank(tag))
      && typeof includeArchived === "boolean" && validVersion(requested) && Number.isSafeInteger(offset) && offset >= 0);
    const limit = Math.min(requested, 200);
    // Quantify over bound patterns rather than building a deep AND tree. %, _ and ! are literal query text.
    const terms = [...new Set(query.split(/\s+/u).filter(Boolean))];
    requireStudy(terms.every(term => Buffer.byteLength(term) <= 16000));
    const patterns = terms.map(term => `%${term.replace(/[!%_]/g, "!$&")}%`);
    const where = `WHERE (?=1 OR n.archived=0) AND (? IS NULL OR n.folder=?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(n.tags_json) t WHERE t.value=?))
      AND NOT EXISTS (SELECT 1 FROM json_each(?) k WHERE NOT
        (n.title LIKE k.value ESCAPE '!' OR n.body_md LIKE k.value ESCAPE '!'))`;
    const args = [Number(includeArchived), folder ?? null, folder ?? null, tag ?? null, tag ?? null, JSON.stringify(patterns)];
    const total = Number(this.db.prepare(`SELECT count(*) AS total FROM sf_vault_notes n ${where}`).get(...args)?.total);
    const rows = this.db.prepare(`${NOTE_SELECT} ${where} AND v.version=n.current_version
      ORDER BY n.updated_at DESC,n.note_id LIMIT ? OFFSET ?`).all(...args, limit, offset) as NoteRow[];
    return { items: rows.map(toNote), total, limit, offset };
  }

  private link(input: SourceLink) {
    const { noteId, targetKind, targetRef, anchorText } = input;
    requireStudy(nonblank(noteId) && TARGET_KINDS.includes(targetKind) && nonblank(targetRef) && optionalText(anchorText));
    requireStudy(this.hasNote(noteId), "NOTE_NOT_FOUND");
    if (targetKind === "truth_node") requireStudy(this.hasTruth(targetRef), "NODE_NOT_FOUND");
    if (targetKind === "note") requireStudy(this.hasNote(targetRef), "NOTE_NOT_FOUND");
    const prior = this.db.prepare(`SELECT link_id FROM sf_vault_note_links WHERE note_id=? AND target_kind=? AND target_ref=?`)
      .get(noteId, targetKind, targetRef);
    if (prior) return { linkId: String(prior.link_id) };
    const linkId = randomUUID();
    checkChange(this.db.prepare(`INSERT INTO sf_vault_note_links(link_id,note_id,target_kind,target_ref,anchor_text,created_at)
      VALUES (?,?,?,?,?,?)`).run(linkId, noteId, targetKind, targetRef, anchorText ?? null, new Date().toISOString()));
    return { linkId };
  }
  attachSourceLink(input: SourceLink) { return studyWrite(this.db, () => this.link(input)); }
  listSourceLinks(noteId: string) {
    requireStudy(nonblank(noteId));
    requireStudy(this.hasNote(noteId), "NOTE_NOT_FOUND");
    return this.db.prepare(`SELECT link_id AS linkId,note_id AS noteId,target_kind AS targetKind,target_ref AS targetRef,
      anchor_text AS anchorText,created_at AS createdAt FROM sf_vault_note_links WHERE note_id=? ORDER BY created_at,link_id`).all(noteId);
  }

  upsertEntity(input: EntityInput) {
    return studyWrite(this.db, () => {
      const { name, entityType, attrs } = input;
      requireStudy(nonblank(name) && nonblank(entityType) && (input.entityId === undefined || nonblank(input.entityId)));
      requireStudy(attrs === undefined || (attrs !== null && typeof attrs === "object" && !Array.isArray(attrs)));
      const key = name.toLowerCase().replace(/\s+/gu, "");
      const prior = this.db.prepare("SELECT entity_id FROM sf_kg_entities WHERE canonical_key=?").get(key);
      const entityId = prior ? String(prior.entity_id) : input.entityId ?? randomUUID();
      if (!prior) requireStudy(!this.hasEntity(entityId), "ENTITY_ALREADY_EXISTS");
      checkChange(this.db.prepare(`INSERT INTO sf_kg_entities(entity_id,name,entity_type,canonical_key,attrs_json,updated_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(canonical_key) DO UPDATE SET entity_type=excluded.entity_type,
        attrs_json=coalesce(excluded.attrs_json,sf_kg_entities.attrs_json),updated_at=excluded.updated_at`)
        .run(entityId, name.trim(), entityType, key, attrs === undefined ? null : JSON.stringify(attrs), new Date().toISOString()));
      return { entityId };
    });
  }
  private hasEntity(id: string) {
    return !!this.db.prepare("SELECT 1 FROM sf_kg_entities WHERE entity_id=?").get(id);
  }
  upsertRelation(input: RelationInput) {
    return studyWrite(this.db, () => {
      const { subjectId, objectId, predicate, evidenceNoteId, truthNodeId, confidence = 1 } = input;
      requireStudy(nonblank(subjectId) && nonblank(objectId) && nonblank(predicate) && validConfidence(confidence));
      // Validate even on an idempotent call. A second, invalid pointer is not silently discarded.
      requireStudy((evidenceNoteId !== undefined || truthNodeId !== undefined)
        && (evidenceNoteId === undefined || this.hasNote(evidenceNoteId))
        && (truthNodeId === undefined || this.hasTruth(truthNodeId)), "EVIDENCE_REQUIRED");
      requireStudy(this.hasEntity(subjectId) && this.hasEntity(objectId), "ENTITY_NOT_FOUND");
      const prior = this.db.prepare(`SELECT rel_id,status FROM sf_kg_relations WHERE subject_id=? AND predicate=? AND object_id=?`)
        .get(subjectId, predicate, objectId);
      const relId = prior ? String(prior.rel_id) : randomUUID();
      if (!prior) {
        checkChange(this.db.prepare(`INSERT INTO sf_kg_relations
          (rel_id,subject_id,predicate,object_id,evidence_note_id,truth_node_id,confidence,created_at) VALUES (?,?,?,?,?,?,?,?)`)
          .run(relId, subjectId, predicate, objectId, evidenceNoteId ?? null, truthNodeId ?? null, confidence, new Date().toISOString()));
      } else if (prior.status === "retracted") {
        checkChange(this.db.prepare(`UPDATE sf_kg_relations SET status='active',evidence_note_id=?,truth_node_id=?,confidence=?
          WHERE rel_id=? AND status='retracted'`).run(evidenceNoteId ?? null, truthNodeId ?? null, confidence, relId));
      }
      return { relId, status: "active" as const };
    });
  }
  retractRelation(relId: string) {
    return studyWrite(this.db, () => {
      requireStudy(nonblank(relId));
      const row = this.db.prepare("SELECT status FROM sf_kg_relations WHERE rel_id=?").get(relId);
      requireStudy(row, "RELATION_NOT_FOUND");
      if (row.status === "active") checkChange(this.db.prepare(`UPDATE sf_kg_relations SET status='retracted'
        WHERE rel_id=? AND status='active'`).run(relId));
      return { relId, status: "retracted" as const };
    });
  }
  getNeighbors(entityId: string) {
    requireStudy(nonblank(entityId));
    requireStudy(this.hasEntity(entityId), "ENTITY_NOT_FOUND");
    return this.db.prepare(`SELECT e.entity_id AS entityId,e.name,e.entity_type AS entityType,e.attrs_json AS attrsJson,
      r.rel_id AS relId,r.subject_id AS subjectId,r.predicate,r.object_id AS objectId,r.confidence,
      r.evidence_note_id AS evidenceNoteId,r.truth_node_id AS truthNodeId,t.status AS truthStatus
      FROM sf_kg_relations r JOIN sf_kg_entities e ON e.entity_id=CASE WHEN r.subject_id=? THEN r.object_id ELSE r.subject_id END
      LEFT JOIN sf_truth_nodes t ON t.node_id=r.truth_node_id
      WHERE r.status='active' AND (r.subject_id=? OR r.object_id=?) ORDER BY r.predicate,e.name,r.rel_id`)
      .all(entityId, entityId, entityId).map(({ attrsJson, ...row }) => ({ ...row, attrs: attrsJson ? JSON.parse(String(attrsJson)) : null }));
  }
}
