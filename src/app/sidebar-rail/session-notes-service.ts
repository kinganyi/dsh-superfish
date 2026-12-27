/** 项目便签：跟随会话的便签 CRUD + 项目资料 note 类型的一对一同步 + 显式「发到本会话」。 */
import { randomUUID } from "node:crypto";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RailLibrarySyncState, RailNoteColor, RailNoteCreateInput, RailNoteDto, RailNoteListQuery, RailNoteListResult, RailNotePatch, RailNoteSendResult, RailNoteSyncItemResult, RailNoteSyncSummary, RailNoteUpdateInput, RailSharedNote } from "../../shared/sidebar-rail-contract.ts";
import { RAIL_NOTE_COLORS } from "../../shared/sidebar-rail-contract.ts";
import type { LibraryService } from "../library-service.ts";
import { archiveRailNoteItem, linkedRailNoteState, restoreRailNoteItem, syncRailNoteRow } from "./rail-note-library.ts";
import { RailServiceError, hasOwn, isActiveRailMember, mapRailNoteRow, nowIso, railNoteToDto, requireRailSession, type RailNoteRow, type RailPromptPort } from "./rail-common.ts";

export interface SessionNotesServiceDeps {
  readonly db: SqlDatabase;
  readonly library?: LibraryService;
  readonly steeringDispatcher?: RailPromptPort;
}

export class SessionNotesService {
  private readonly db: SqlDatabase;
  private readonly library?: LibraryService;
  private readonly steeringDispatcher?: RailPromptPort;

  constructor(deps: SessionNotesServiceDeps) {
    this.db = deps.db;
    this.library = deps.library;
    this.steeringDispatcher = deps.steeringDispatcher;
  }

  private get linkCtx() { return { db: this.db, library: this.library }; }

  private readRow(noteId: string): RailNoteRow | null {
    const r = this.db.prepare("SELECT * FROM sf_rail_session_notes WHERE note_id = ?").get(noteId);
    return r ? mapRailNoteRow(r) : null;
  }

  private requireRow(noteId: string): RailNoteRow {
    const row = this.readRow(noteId);
    if (!row) throw new RailServiceError("RAIL_NOTE_NOT_FOUND", "找不到该便签，可能已被删除。", 404);
    return row;
  }

  private checkColor(value: unknown): RailNoteColor | null {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value !== "string" || !(RAIL_NOTE_COLORS as readonly string[]).includes(value)) {
      throw new RailServiceError("RAIL_INVALID_COLOR", "便签颜色不在预设色内。", 400);
    }
    return value as RailNoteColor;
  }

  private checkBody(value: unknown): string {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new RailServiceError("RAIL_NOTE_BODY_REQUIRED", "便签正文不能为空。", 400);
    }
    if (value.length > 20000) throw new RailServiceError("RAIL_NOTE_BODY_TOO_LONG", "便签正文过长（最多 20000 字）。", 400);
    return value;
  }

  private titleFor(title: unknown, body: string): string {
    if (title !== undefined && title !== null && String(title).trim()) {
      const t = String(title).trim();
      if (t.length > 120) throw new RailServiceError("RAIL_NOTE_TITLE_TOO_LONG", "便签标题过长（最多 120 字）。", 400);
      return t;
    }
    const first = (body.split(/\r?\n/)[0] ?? "").trim();
    const cut = Array.from(first).slice(0, 24).join("");
    return cut || "未命名便签";
  }

  private checkBool(value: unknown, field: string): boolean {
    if (typeof value !== "boolean") throw new RailServiceError("RAIL_NOTE_INVALID_FIELD", `字段 ${field} 需要是布尔值。`, 400);
    return value;
  }

  listNotes(q: RailNoteListQuery): RailNoteListResult {
    const session = requireRailSession(this.db, q.sessionUid);
    const scope = q.scope ?? "session";
    const deletedPred = q.onlyDeleted ? "n.deleted_at IS NOT NULL" : q.includeDeleted ? "1=1" : "n.deleted_at IS NULL";
    if (scope === "project") {
      if (!session.projectId) return { items: [], total: 0 };
      const conds = ["n.project_id = ?", deletedPred];
      const rows = this.db.prepare(
        `SELECT n.*, s.title AS source_session_title FROM sf_rail_session_notes n
           LEFT JOIN sf_sessions s ON s.session_uid = n.session_uid
          WHERE ${conds.join(" AND ")}
          ORDER BY n.pinned DESC, n.updated_at DESC, n.note_id ASC`,
      ).all(session.projectId);
      const items = rows.map((r) => railNoteToDto(mapRailNoteRow(r), null, r.source_session_title === null ? null : String(r.source_session_title)));
      return { items, total: items.length };
    }
    const conds = ["n.session_uid = ?", deletedPred];
    const rows = this.db.prepare(
      `SELECT n.* FROM sf_rail_session_notes n WHERE ${conds.join(" AND ")}
        ORDER BY n.pinned DESC, n.updated_at DESC, n.note_id ASC`,
    ).all(session.sessionUid);
    const items = rows.map((r) => railNoteToDto(mapRailNoteRow(r), null, null));
    return { items, total: items.length };
  }

  getNote(noteId: string): RailNoteDto {
    const row = this.requireRow(noteId);
    const link = linkedRailNoteState(this.linkCtx, row);
    return railNoteToDto(row, link.state, null, link.error);
  }

  async createNote(input: RailNoteCreateInput): Promise<RailNoteDto> {
    const session = requireRailSession(this.db, input.sessionUid);
    const body = this.checkBody(input.body);
    const color = this.checkColor(input.color);
    const pinned = input.pinned === undefined ? false : this.checkBool(input.pinned, "pinned");
    const done = input.done === undefined ? false : this.checkBool(input.done, "done");
    const share = input.shareWithBot === undefined ? false : this.checkBool(input.shareWithBot, "shareWithBot");
    const noteId = randomUUID();
    const ts = nowIso();
    this.db.prepare(
      `INSERT INTO sf_rail_session_notes
        (note_id, session_uid, project_id, title, body, color, pinned, done, share_with_bot, library_item_id,
         base_revision, deleted_at, last_sent_at, last_sent_status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1, NULL, NULL, NULL, ?, ?)`,
    ).run(noteId, session.sessionUid, session.projectId, this.titleFor(input.title, body), body, color,
      pinned ? 1 : 0, done ? 1 : 0, share ? 1 : 0, ts, ts);
    const row = this.requireRow(noteId);
    const sync = await syncRailNoteRow(this.linkCtx, row);
    return railNoteToDto(row, sync.state, null, sync.error);
  }

  async updateNote(input: RailNoteUpdateInput): Promise<RailNoteDto> {
    const row = this.requireRow(input.noteId);
    if (row.deleted_at) throw new RailServiceError("RAIL_NOTE_DELETED", "便签已在回收状态，请先恢复。", 409);
    if (input.baseRevision !== row.base_revision) {
      throw new RailServiceError("RAIL_NOTE_CONFLICT", "便签已被其他窗口修改，请刷新后重试。", 409);
    }
    const p: RailNotePatch = input.patch ?? {};
    const sets: string[] = [];
    const args: unknown[] = [];
    if (hasOwn(p, "title") && p.title !== undefined) {
      const title = String(p.title).trim();
      if (!title) throw new RailServiceError("RAIL_NOTE_TITLE_REQUIRED", "便签标题不能为空。", 400);
      if (title.length > 120) throw new RailServiceError("RAIL_NOTE_TITLE_TOO_LONG", "便签标题过长（最多 120 字）。", 400);
      sets.push("title = ?"); args.push(title);
    }
    if (hasOwn(p, "body") && p.body !== undefined) { sets.push("body = ?"); args.push(this.checkBody(p.body)); }
    if (hasOwn(p, "color")) { sets.push("color = ?"); args.push(this.checkColor(p.color)); }
    if (hasOwn(p, "pinned") && p.pinned !== undefined) { sets.push("pinned = ?"); args.push(this.checkBool(p.pinned, "pinned") ? 1 : 0); }
    if (hasOwn(p, "done") && p.done !== undefined) { sets.push("done = ?"); args.push(this.checkBool(p.done, "done") ? 1 : 0); }
    if (hasOwn(p, "shareWithBot") && p.shareWithBot !== undefined) { sets.push("share_with_bot = ?"); args.push(this.checkBool(p.shareWithBot, "shareWithBot") ? 1 : 0); }
    sets.push("base_revision = base_revision + 1", "updated_at = ?"); args.push(nowIso());
    const res = this.db.prepare(
      `UPDATE sf_rail_session_notes SET ${sets.join(", ")} WHERE note_id = ? AND base_revision = ?`,
    ).run(...args, input.noteId, input.baseRevision);
    if (Number(res.changes) === 0) throw new RailServiceError("RAIL_NOTE_CONFLICT", "便签已被其他窗口修改，请刷新后重试。", 409);
    const updated = this.requireRow(input.noteId);
    const sync = await syncRailNoteRow(this.linkCtx, updated);
    return railNoteToDto(updated, sync.state, null, sync.error);
  }

  async deleteNote(noteId: string, baseRevision?: number): Promise<RailNoteDto> {
    const row = this.requireRow(noteId);
    if (row.deleted_at) {
      const retry = await archiveRailNoteItem(this.linkCtx, row);
      return railNoteToDto(row, retry.state, null, retry.error);
    }
    if (baseRevision === undefined || !Number.isInteger(baseRevision) || baseRevision < 1) {
      throw new RailServiceError("BASE_REVISION_REQUIRED", "删除便签必须提供正整数 baseRevision。", 400);
    }
    if (baseRevision !== row.base_revision) {
      throw new RailServiceError("RAIL_NOTE_CONFLICT", "便签已被其他窗口修改，请刷新后重试。", 409);
    }
    const ts = nowIso();
    this.db.prepare(
      `UPDATE sf_rail_session_notes SET deleted_at = ?, updated_at = ?, base_revision = base_revision + 1
        WHERE note_id = ? AND deleted_at IS NULL`,
    ).run(ts, ts, noteId);
    const after = this.requireRow(noteId);
    const link = await archiveRailNoteItem(this.linkCtx, row);
    return railNoteToDto(after, link.state, null, link.error);
  }

  async restoreNote(noteId: string): Promise<RailNoteDto> {
    const row = this.requireRow(noteId);
    if (row.deleted_at) {
      const ts = nowIso();
      this.db.prepare(
        `UPDATE sf_rail_session_notes SET deleted_at = NULL, updated_at = ?, base_revision = base_revision + 1 WHERE note_id = ?`,
      ).run(ts, noteId);
    }
    const current = this.requireRow(noteId);
    const link = await restoreRailNoteItem(this.linkCtx, current);
    if (link.state === "failed" || link.state === "unavailable") return railNoteToDto(current, link.state, null, link.error);
    const sync = await syncRailNoteRow(this.linkCtx, current);
    return railNoteToDto(current, sync.state, null, sync.error);
  }

  /** 只读共享来源集；逐轮自动拼进系统提示词的钩子不在 R1 范围，由 PM 集成窗口（InjectAssembler）接线。 */
  listSharedNotesForBot(sessionUid: string): RailSharedNote[] {
    const rows = this.db.prepare(
      `SELECT note_id, title, body FROM sf_rail_session_notes
        WHERE session_uid = ? AND share_with_bot = 1 AND deleted_at IS NULL AND done = 0 ORDER BY updated_at DESC`,
    ).all(sessionUid);
    return rows.map((r) => ({ noteId: String(r.note_id), title: String(r.title), body: String(r.body) }));
  }

  async sendNoteToSession(input: { noteId: string; extraText?: string; requestId?: string; targetSessionUid?: string }): Promise<RailNoteSendResult> {
    const row = this.requireRow(input.noteId);
    if (row.deleted_at) throw new RailServiceError("RAIL_NOTE_DELETED", "便签已在回收状态，请先恢复。", 409);
    let session = requireRailSession(this.db, row.session_uid);
    const requested = typeof input.targetSessionUid === "string" ? input.targetSessionUid.trim() : "";
    let targetSessionUid = row.session_uid;
    if (requested && requested !== row.session_uid) {
      if (!row.project_id) throw new RailServiceError("RAIL_TARGET_SESSION_INVALID", "该便签不属于项目，不能发到其他会话。", 400);
      if (!isActiveRailMember(this.db, requested, String(row.project_id))) {
        throw new RailServiceError("RAIL_TARGET_NOT_MEMBER", "目标会话不是该项目的有效成员。", 403);
      }
      const target = requireRailSession(this.db, requested);
      if (target.projectId !== row.project_id) throw new RailServiceError("RAIL_TARGET_NOT_MEMBER", "目标会话不是该项目的有效成员。", 403);
      session = target;
      targetSessionUid = requested;
    }
    const text = `${row.title}\n\n${row.body}${input.extraText ? `\n\n${input.extraText}` : ""}`;
    let state: "queued" | "failed" = "failed";
    let message = "会话投递通道暂不可用，请稍后重试。";
    if (this.steeringDispatcher) {
      try {
        const result = await this.steeringDispatcher.promptSession({
          hostSessionId: session.hostSessionId, text, requestId: typeof input.requestId === "string" && input.requestId.trim() !== "" ? input.requestId.trim().slice(0, 200) : `rail-note-${randomUUID()}`, mode: "queue",
        });
        if (result.ok) { state = "queued"; message = "已投递到会话队列"; }
        else { message = result.reason || "会话未能接收消息"; }
      } catch { message = "会话投递失败，请稍后重试。"; }
    }
    const ts = nowIso();
    if (state === "queued") {
      this.db.prepare("UPDATE sf_rail_session_notes SET last_sent_at = ?, last_sent_status = 'queued' WHERE note_id = ?").run(ts, row.note_id);
    } else {
      this.db.prepare("UPDATE sf_rail_session_notes SET last_sent_status = 'failed' WHERE note_id = ?").run(row.note_id);
    }
    return { note: railNoteToDto(this.requireRow(row.note_id), null), receipt: { state, message, targetSessionUid } };
  }

  async syncSessionNotes(sessionUid: string): Promise<RailNoteSyncSummary> {
    const session = requireRailSession(this.db, sessionUid);
    const rows = this.db.prepare(
      "SELECT * FROM sf_rail_session_notes WHERE session_uid = ? AND deleted_at IS NULL ORDER BY created_at ASC",
    ).all(sessionUid).map(mapRailNoteRow);
    const results: RailNoteSyncItemResult[] = [];
    if (session.projectId) {
      this.db.prepare("UPDATE sf_rail_session_notes SET project_id = ? WHERE session_uid = ? AND project_id IS NULL")
        .run(session.projectId, sessionUid);
    }
    for (const row of rows) {
      if (session.projectId && row.project_id === null) row.project_id = session.projectId;
      const sync = await syncRailNoteRow(this.linkCtx, row);
      results.push({ noteId: row.note_id, libraryItemId: row.library_item_id, librarySync: sync.state, ...(sync.error ? { librarySyncError: sync.error } : {}) });
    }
    return { sessionUid, total: rows.length, synced: results.filter((r) => r.librarySync === "synced").length, results };
  }

}
