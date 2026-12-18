import type { LibraryItem } from "../domain/library.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";

export interface LibraryRecord {
  item: LibraryItem;
  sealed: string | null;
  stamp: string | null;
  identity: string;
}

function decode(row: Record<string, unknown>): LibraryRecord {
  return {
    item: JSON.parse(String(row.metadata)), sealed: row.sealed as string | null,
    stamp: row.stamp as string | null,
    identity: String(row.identity),
  };
}

/** Metadata-only revisions. Rotation replaces the sole current envelope. */
export class LibraryStore {
  private readonly db: SqlDatabase;
  private readonly memory: SqlDatabase;
  constructor(db: SqlDatabase, memory: SqlDatabase) {
    this.memory = memory;
    this.db = db;
    inImmediateTx(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS sf_library_items (
        id TEXT PRIMARY KEY, version INTEGER NOT NULL, kind TEXT NOT NULL, metadata TEXT NOT NULL,
        sealed TEXT, stamp TEXT, identity TEXT NOT NULL,
        CHECK ((kind='credential') = (sealed IS NOT NULL))
      );
      CREATE TABLE IF NOT EXISTS sf_library_projects (
        project_id TEXT NOT NULL, item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
        PRIMARY KEY(project_id, item_id)
      );
      CREATE INDEX IF NOT EXISTS sf_library_reverse ON sf_library_projects(item_id);
      CREATE TABLE IF NOT EXISTS sf_library_versions (
        item_id TEXT NOT NULL REFERENCES sf_library_items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, metadata TEXT NOT NULL, PRIMARY KEY(item_id, version)
      );
      CREATE TABLE IF NOT EXISTS sf_library_events (
        item_id TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sf_library_reads ON sf_library_events(item_id, action, at DESC);
    `));
  }
  /** Project summaries load timelines, rooms and progress. None are needed for authorization. */
  projects() {
    return this.db.prepare("SELECT project_id, key, status, name, root_path FROM sf_projects ORDER BY name")
      .all().map(row => ({
        projectId: String(row.project_id), key: String(row.key), status: String(row.status), name: String(row.name),
        rootPath: row.root_path as string | null,
      }));
  }

  // Dedicated projections avoid loading memory bodies, bumping access counters or
  // truncating existing references at the UI list limits.
  knowledge(projectId: string, projectKey: string) {
    const docs = this.memory.prepare(`SELECT doc_id, title, rel_path, current_version, ai_visible
      FROM vault_doc WHERE presence='present' ORDER BY updated_at DESC`).all();
    const memories = this.memory.prepare(`SELECT entry_id, title, content_hash, ai_visible, visibility
      FROM mem_entries WHERE status='active' AND scope_kind='project' AND scope_id IN (?,?)
      ORDER BY updated_at DESC`).all(projectId, projectKey);
    const projectDocs = this.db.prepare(`SELECT doc_id, title, path, version, kind FROM sf_docs
      WHERE status='active' AND project_id=? ORDER BY version DESC`).all(projectId);
    return [
      ...projectDocs.map(row => ({
        kind: "project" as const,
        // Goal revisions receive new doc IDs. The project is the stable identity of its goal.
        id: /^docs\/projects\/[^/]+\/goal\.v\d+\.md$/.test(String(row.path)) ? "goal:" + projectId : String(row.doc_id),
        title: String(row.title), location: String(row.path), revision: String(row.version), visible: true,
        docId: String(row.doc_id),
      })),
      ...docs.map(row => ({
        kind: "vault" as const, id: String(row.doc_id), title: String(row.title), location: String(row.rel_path),
        revision: String(row.current_version), visible: Boolean(row.ai_visible),
      })),
      ...memories.map(row => ({
        kind: "memory" as const, id: String(row.entry_id), title: String(row.title), location: "memory://" + row.entry_id,
        revision: String(row.content_hash), visible: Boolean(row.ai_visible) && (row.visibility === "scope" || row.visibility === "shared"),
      })),
    ];
  }
  get(id: string): LibraryRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sf_library_items WHERE id=?").get(id);
    return row && decode(row);
  }
  list(projectId?: string, mode: "credentials" | "resources" = "credentials"): LibraryRecord[] {
    if (projectId) return this.db.prepare(`SELECT i.metadata, i.stamp, i.identity, NULL AS sealed FROM sf_library_items i
      JOIN sf_library_projects p ON p.item_id=i.id WHERE p.project_id=?`).all(projectId).map(decode);
    return this.db.prepare("SELECT metadata, stamp, identity, NULL AS sealed FROM sf_library_items WHERE (kind='credential')=?")
      .all(mode === "credentials" ? 1 : 0).map(decode);
  }
  pending(projectId: string) {
    const row = this.db.prepare(`SELECT count(*) AS n FROM sf_library_items i
      JOIN sf_library_projects p ON p.item_id=i.id
      WHERE p.project_id=? AND json_extract(i.metadata,'$.state')='pending'`).get(projectId);
    return Number(row?.n ?? 0);
  }

  history(id: string): LibraryItem[] {
    return this.db.prepare("SELECT metadata FROM sf_library_versions WHERE item_id=? ORDER BY version DESC")
      .all(id).map(row => JSON.parse(String(row.metadata)) as LibraryItem);
  }
  recentReads(id: string) {
    return this.db.prepare(`SELECT actor, at FROM sf_library_events
      WHERE item_id=? AND action='reveal' ORDER BY at DESC LIMIT 30`).all(id)
      .map(row => ({ actor: String(row.actor), at: String(row.at) }));
  }
  audit(id: string, action: string, actor: string): void {
    this.db.prepare("INSERT INTO sf_library_events VALUES (?,?,?,?)")
      .run(id, action, actor, new Date().toISOString());
  }
  transaction<T>(run: () => T): T { return inImmediateTx(this.db, run); }

  /** Runs inside transaction, after checking the previous version and uniqueness. */
  save(record: LibraryRecord, action: string, actor: string): void {
    const { item, sealed, stamp, identity } = record;
    const metadata = JSON.stringify(item);
    const { id, version } = item;
    const result = this.db.prepare(`INSERT INTO sf_library_items
      (id, version, kind, metadata, sealed, stamp, identity) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET version=excluded.version, metadata=excluded.metadata,
        sealed=excluded.sealed, stamp=excluded.stamp, identity=excluded.identity
        WHERE sf_library_items.version=excluded.version-1`)
      .run(id, version, item.kind, metadata, sealed, stamp, identity);
    if (!result.changes) throw new Error("Library version conflict");
    this.db.prepare("DELETE FROM sf_library_projects WHERE item_id=?").run(id);
    for (const link of item.links) {
      this.db.prepare("INSERT INTO sf_library_projects VALUES (?,?)").run(link.projectId, id);
    }
    this.db.prepare("INSERT INTO sf_library_versions VALUES (?,?,?)").run(id, version, metadata);
    this.audit(id, action, actor);
  }
  /** Called inside project deletion's transaction. Keep global credentials, revoke the project link. */
  static detachProject(db: SqlDatabase, projectId: string): void {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sf_library_projects'").get()) return;
    const rows = db.prepare(`SELECT i.metadata FROM sf_library_items i
      JOIN sf_library_projects p ON p.item_id=i.id WHERE p.project_id=?`).all(projectId);
    for (const row of rows) {
      const item = JSON.parse(String(row.metadata)) as LibraryItem;
      const now = new Date().toISOString();
      db.prepare("DELETE FROM sf_library_projects WHERE project_id=? AND item_id=?").run(projectId, item.id);
      if (item.kind === "credential") {
        item.links = item.links.filter(link => link.projectId !== projectId);
        item.version++;
        item.updatedAt = now;
        const metadata = JSON.stringify(item);
        db.prepare("UPDATE sf_library_items SET metadata=?, version=? WHERE id=?").run(metadata, item.version, item.id);
        db.prepare("INSERT INTO sf_library_versions VALUES (?,?,?)").run(item.id, item.version, metadata);
      } else {
        db.prepare("DELETE FROM sf_library_versions WHERE item_id=?").run(item.id);
        db.prepare("DELETE FROM sf_library_items WHERE id=?").run(item.id);
      }
      db.prepare("INSERT INTO sf_library_events VALUES (?,?,?,?)").run(item.id, "project_removed", "owner", now);
    }
  }

  remove(id: string): void {
    this.db.prepare("DELETE FROM sf_library_projects WHERE item_id=?").run(id);
    this.db.prepare("DELETE FROM sf_library_versions WHERE item_id=?").run(id);
    this.db.prepare("DELETE FROM sf_library_items WHERE id=?").run(id);
    this.audit(id, "delete", "owner");
  }
}
