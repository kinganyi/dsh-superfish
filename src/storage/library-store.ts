import type { LibraryItem } from "../domain/library.ts";
import { inImmediateTx, type SqlDatabase } from "./sqlite-engine.ts";
import { ensureMigrations } from "./migrator.ts";
import { parseJsonSafe } from "./store-helpers.ts";

export interface LibraryRecord {
  item: LibraryItem;
  sealed: string | null;
  stamp: string | null;
  identity: string;
}

function decode(row: Record<string, unknown>): LibraryRecord | null {
  // A single legacy row with malformed metadata must never take down a whole list/get page.
  const item = parseJsonSafe<LibraryItem | null>(String(row.metadata ?? ""), null);
  if (item === null || typeof item !== "object" || Array.isArray(item)) return null;
  if (typeof item.id !== "string" || !Array.isArray(item.links)) return null;
  return {
    item,
    sealed: (row.sealed as string | null | undefined) ?? null,
    stamp: (row.stamp as string | null | undefined) ?? null,
    identity: String(row.identity ?? ""),
  };
}

/** SQLite booleans come back as 0/1 (number) or 0n/1n; plain `Boolean("0")` would be wrong. */
function visibleFlag(value: unknown): boolean {
  return value === 1 || value === true || value === 1n;
}

/** Metadata-only revisions. Rotation replaces the sole current envelope. */
export class LibraryStore {
  private readonly db: SqlDatabase;
  private readonly memory: SqlDatabase;
  constructor(db: SqlDatabase, memory: SqlDatabase) {
    this.memory = memory;
    this.db = db;
    // Wave2 Y-02: the library schema is owned by control migration 0019 (no ad-hoc DDL here).
    // `SqliteStorage.open()` has already migrated the production handle; the idempotent call
    // below keeps standalone/test handles safe and also upgrades legacy constructor-created DBs.
    ensureMigrations(db, "control");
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
    const docs = this.memory.prepare(`SELECT doc_id, title, rel_path, current_version, ai_visible, observed_sha256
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
        revision: String(row.current_version), visible: visibleFlag(row.ai_visible),
        byteKey: String(row.observed_sha256 ?? ""),
      })),
      ...memories.map(row => ({
        kind: "memory" as const, id: String(row.entry_id), title: String(row.title), location: "memory://" + row.entry_id,
        revision: String(row.content_hash),
        visible: visibleFlag(row.ai_visible) && (row.visibility === "scope" || row.visibility === "shared"),
      })),
    ];
  }
  get(id: string): LibraryRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sf_library_items WHERE id=?").get(id);
    return row ? (decode(row) ?? undefined) : undefined;
  }
  list(projectId?: string, mode: "credentials" | "resources" = "credentials"): LibraryRecord[] {
    const rows = projectId
      ? this.db.prepare(`SELECT i.metadata, i.stamp, i.identity, NULL AS sealed FROM sf_library_items i
          JOIN sf_library_projects p ON p.item_id=i.id WHERE p.project_id=?`).all(projectId)
      : this.db.prepare("SELECT metadata, stamp, identity, NULL AS sealed FROM sf_library_items WHERE (kind='credential')=?")
          .all(mode === "credentials" ? 1 : 0);
    return rows.map(decode).filter((r): r is LibraryRecord => r !== null);
  }
  pending(projectId: string) {
    const row = this.db.prepare(`SELECT count(*) AS n FROM sf_library_items i
      JOIN sf_library_projects p ON p.item_id=i.id
      WHERE p.project_id=?
        AND CASE WHEN json_valid(i.metadata) THEN json_extract(i.metadata,'$.state') END='pending'`).get(projectId);
    return Number(row?.n ?? 0);
  }

  history(id: string): LibraryItem[] {
    return this.db.prepare("SELECT metadata FROM sf_library_versions WHERE item_id=? ORDER BY version DESC")
      .all(id).flatMap(row => {
        const item = parseJsonSafe<LibraryItem | null>(String(row.metadata ?? ""), null);
        return item !== null && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string"
          ? [item]
          : [];
      });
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
      const item = parseJsonSafe<LibraryItem | null>(String(row.metadata ?? ""), null);
      if (item === null || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string") continue;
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
