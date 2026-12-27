/** Rail note ↔ project-library link: prevalidation, atomic .md commit/rollback, honest state and retries. */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { LibraryInput } from "../../domain/library.ts";
import { containsUnredactedCredential, redactMetaString } from "../../domain/redact.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RailLibrarySyncState } from "../../shared/sidebar-rail-contract.ts";
import type { LibraryService } from "../library-service.ts";
import { isActiveRailMember, type RailNoteRow } from "./rail-common.ts";

export interface RailNoteLinkOutcome { readonly state: RailLibrarySyncState; readonly error: string | null; }
export interface RailNoteLinkCtx { readonly db: SqlDatabase; readonly library?: LibraryService; }
export interface RailNoteFileChange { readonly path: string; readonly previous: Buffer | null; }

const CTRL = /[\x00-\x1f\x7f]/;
const MCTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const URL_CREDS = /[\w+.-]+:\/\/[^/\s]*@|[?&](?:token|key|secret|signature|password|auth|sig|api_key)=/i;
const MAX_NOTE_FILE_BYTES = 2 * 1024 * 1024;
const isWell = (s: string): boolean => (typeof s.isWellFormed === "function" ? s.isWellFormed() : true);

/** Mirrors library-service.ts clean()/fields() preconditions BEFORE touching any .md file. */
export function precheckRailLibraryInput(input: LibraryInput): string | null {
  const title = input.title ?? "";
  if (typeof title !== "string" || title.length === 0 || title.length > 120 || CTRL.test(title) || !isWell(title)) return "便签标题含换行或不可用字符，无法同步资料库。";
  if (redactMetaString(title, 0) !== title || URL_CREDS.test(title)) return "便签标题包含不能写入项目资料的内容。";
  const note = input.note ?? "";
  if (typeof note !== "string" || note.length > 2000 || MCTRL.test(note) || !isWell(note)) return "便签正文含不能写入项目资料的字符。";
  if (redactMetaString(note, 0) !== note || URL_CREDS.test(note)) return "便签正文包含不能写入项目资料的内容。";
  if ((input.location !== undefined && !isWell(input.location)) || (input.environment !== undefined && !isWell(input.environment))) return "便签资料字段包含无效字符。";
  return null;
}

export type RailNoteFileWrite =
  | { readonly ok: true; readonly path: string; readonly change: RailNoteFileChange }
  | { readonly ok: false; readonly reason: string };

export function writeRailNoteFile(db: SqlDatabase, row: RailNoteRow): RailNoteFileWrite {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(row.note_id)) return { ok: false, reason: "便签标识不合法，长便签未同步。" };
  const root = db.prepare("SELECT path FROM sf_project_roots WHERE project_id = ? ORDER BY created_at ASC LIMIT 1").get(row.project_id);
  const rootPath = root && typeof root.path === "string" ? root.path.trim() : "";
  if (!rootPath) return { ok: false, reason: "项目没有可用根目录，长便签未同步。" };
  try {
    const dir = resolve(rootPath, "会话便签");
    const file = resolve(dir, `${row.note_id}.md`);
    if (!file.startsWith(dir + sep)) return { ok: false, reason: "长便签文件路径越界，未同步。" };
    mkdirSync(dir, { recursive: true });
    const previous = existsSync(file) ? readFileSync(file) : null;
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      writeFileSync(tmp, `# ${row.title}\n\n${row.body}`, "utf8");
      renameSync(tmp, file);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
    return { ok: true, path: file, change: { path: file, previous } };
  } catch (err) { return { ok: false, reason: `长便签文件写入失败：${err instanceof Error ? err.message : String(err)}` }; }
}

export type RailNoteRollbackResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export function rollbackRailNoteFile(change: RailNoteFileChange): RailNoteRollbackResult {
  try {
    if (change.previous !== null) {
      const tmp = `${change.path}.rollback-${randomUUID().slice(0, 8)}`;
      writeFileSync(tmp, change.previous);
      renameSync(tmp, change.path);
    } else unlinkSync(change.path);
    return { ok: true };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `回滚失败：${message}（残留文件：${change.path}）` };
  }
}

function rollbackFailure(base: string, change: RailNoteFileChange | null): RailNoteLinkOutcome {
  if (!change) return { state: "failed", error: base };
  const rollback = rollbackRailNoteFile(change);
  if (rollback.ok) return { state: "failed", error: base };
  return { state: "failed", error: `${base}；且旧文件回滚未完成（${rollback.error}）。请核对文件：${change.path}` };
}

export function readRailNoteFile(db: SqlDatabase, projectId: string, location: string): { ok: true; text: string } | { ok: false; reason: string } {
  const root = db.prepare("SELECT path FROM sf_project_roots WHERE project_id = ? ORDER BY created_at ASC LIMIT 1").get(projectId);
  const rootPath = root && typeof root.path === "string" ? root.path.trim() : "";
  if (!rootPath) return { ok: false, reason: "项目没有可用根目录。" };
  const dir = resolve(rootPath, "会话便签");
  const path = resolve(location);
  if (!path.startsWith(dir + sep) || !path.endsWith(".md")) return { ok: false, reason: "便签文件路径不在项目便签目录内。" };
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_NOTE_FILE_BYTES) return { ok: false, reason: "便签文件不可读或超过 2MB 安全上限。" };
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (err) { return { ok: false, reason: err instanceof Error ? err.message : String(err) }; }
}

export function linkedRailNoteState(ctx: RailNoteLinkCtx, row: RailNoteRow): RailNoteLinkOutcome {
  if (!row.project_id) return { state: "unbound", error: null };
  if (!ctx.library) return { state: "unavailable", error: null };
  if (!row.library_item_id) return { state: "unbound", error: null };
  try {
    const item = ctx.library.snapshot(row.project_id).items.find((i) => i.id === row.library_item_id);
    if (!item) return { state: "failed", error: "关联资料条目不存在。" };
    const good = row.deleted_at ? item.state === "archived" : item.state === "active";
    return good ? { state: "synced", error: null } : { state: "failed", error: `关联资料当前状态为 ${item.state}。` };
  } catch (err) { return { state: "failed", error: err instanceof Error ? err.message : String(err) }; }
}

function buildLibraryInput(db: SqlDatabase, row: RailNoteRow): { input: LibraryInput; change: RailNoteFileChange | null } {
  if (row.body.length <= 2000) {
    const input: LibraryInput = { kind: "note", title: row.title, location: `会话便签/${row.note_id}`, note: row.body, environment: "会话便签" };
    const reason = precheckRailLibraryInput(input);
    if (reason) throw new Error(reason);
    return { input, change: null };
  }
  if (!isWell(row.body) || MCTRL.test(row.body)) throw new Error("便签正文含不能写入项目资料或长便签文件的字符。");
  // The full body is what gets written to the .md file; the short-note precheck only saw the
  // first 2000 chars, so check the whole text for credential patterns before touching disk.
  if (containsUnredactedCredential(row.body) || redactMetaString(row.body, 0) !== row.body || URL_CREDS.test(row.body)) {
    throw new Error("便签正文包含不能写入项目资料的内容。");
  }
  let preview = row.body.slice(0, 2000);
  if (preview.length > 0) {
    const lastUnit = preview.charCodeAt(preview.length - 1);
    if (lastUnit >= 0xD800 && lastUnit <= 0xDBFF) preview = preview.slice(0, -1);
  }
  const draft: LibraryInput = { kind: "note", title: row.title, location: "会话便签", note: preview, environment: "会话便签" };
  const reason = precheckRailLibraryInput(draft);
  if (reason) throw new Error(reason);
  const written = writeRailNoteFile(db, row);
  if (!written.ok) throw new Error(written.reason);
  return { input: { ...draft, location: written.path }, change: written.change };
}

/**
 * 同步：先按 library-service clean()/fields() 规则 precheck 全部入参 → 长文写临时文件并 rename →
 * mutate 失败/抛错则 rollbackRailNoteFile 恢复旧字节并返回 failed（不出现「文件已改、资料库没改」）。
 */
export async function syncRailNoteRow(ctx: RailNoteLinkCtx, row: RailNoteRow): Promise<RailNoteLinkOutcome> {
  if (!row.project_id) return { state: "unbound", error: null };
  if (!ctx.library) return { state: "unavailable", error: null };
  if (!isActiveRailMember(ctx.db, row.session_uid, row.project_id)) return { state: "unbound", error: null };
  let change: RailNoteFileChange | null = null;
  try {
    const prepared = buildLibraryInput(ctx.db, row);
    change = prepared.change;
    if (row.library_item_id) {
      const item = ctx.library.snapshot(row.project_id).items.find((i) => i.id === row.library_item_id);
      if (item && item.state === "active") {
        await ctx.library.mutate({ action: "save", projectId: row.project_id!, id: item.id, version: item.version, input: prepared.input });
        return { state: "synced", error: null };
      }
      if (item) return rollbackFailure(`关联资料当前状态为 ${item.state}，未写入。`, change);
    }
    const out = await ctx.library.mutate({ action: "save", projectId: row.project_id, input: prepared.input });
    const id = (out as { id?: unknown } | undefined)?.id;
    if (typeof id === "string" && id) {
      try {
        ctx.db.prepare("UPDATE sf_rail_session_notes SET library_item_id = ? WHERE note_id = ?").run(id, row.note_id);
      } catch (backfillErr) {
        let compensation = "";
        try {
          const createdItem = ctx.library!.snapshot(row.project_id!).items.find((i) => i.id === id);
          if (createdItem && createdItem.state === "active") {
            await ctx.library!.mutate({ action: "archive", projectId: row.project_id!, id: createdItem.id, version: createdItem.version });
          }
          compensation = "（刚新建但未关联上的资料已归档清理）";
        } catch (compErr) {
          compensation = `（刚新建未关联资料的归档清理也失败，请人工核对资料库：${compErr instanceof Error ? compErr.message : String(compErr)}）`;
        }
        const reasonText = backfillErr instanceof Error ? backfillErr.message : String(backfillErr);
        return rollbackFailure(`${reasonText}${compensation}`, change);
      }
      row.library_item_id = id;
      return { state: "synced", error: null };
    }
    return rollbackFailure("资料库未返回资料条目。", change);
  } catch (err) {
    return rollbackFailure(err instanceof Error ? err.message : String(err), change);
  }
}

export async function archiveRailNoteItem(ctx: RailNoteLinkCtx, row: RailNoteRow): Promise<RailNoteLinkOutcome> {
  if (!row.library_item_id) return { state: "unbound", error: null };
  if (!row.project_id) return { state: "unbound", error: null };
  if (!ctx.library) return { state: "unavailable", error: null };
  try {
    const item = ctx.library.snapshot(row.project_id!).items.find((i) => i.id === row.library_item_id);
    if (!item) return { state: "failed", error: "关联资料条目不存在。" };
    if (item.state === "archived") return { state: "synced", error: null };
    if (item.state !== "active") return { state: "failed", error: `关联资料当前状态为 ${item.state}，无法归档。` };
    await ctx.library.mutate({ action: "archive", projectId: row.project_id!, id: item.id, version: item.version });
    const after = ctx.library.snapshot(row.project_id!).items.find((i) => i.id === row.library_item_id);
    return after?.state === "archived" ? { state: "synced", error: null } : { state: "failed", error: "归档后状态未确认。" };
  } catch (err) { return { state: "failed", error: err instanceof Error ? err.message : String(err) }; }
}

export async function restoreRailNoteItem(ctx: RailNoteLinkCtx, row: RailNoteRow): Promise<RailNoteLinkOutcome> {
  if (!row.library_item_id) return { state: "unbound", error: null };
  if (!row.project_id) return { state: "unbound", error: null };
  if (!ctx.library) return { state: "unavailable", error: null };
  try {
    const item = ctx.library.snapshot(row.project_id!).items.find((i) => i.id === row.library_item_id);
    if (!item) return { state: "failed", error: "关联资料条目不存在。" };
    if (item.state === "active") return { state: "synced", error: null };
    if (item.state !== "archived") return { state: "failed", error: `关联资料当前状态为 ${item.state}，无法恢复。` };
    await ctx.library.mutate({ action: "restore", projectId: row.project_id!, id: item.id, version: item.version });
    const after = ctx.library.snapshot(row.project_id!).items.find((i) => i.id === row.library_item_id);
    return after?.state === "active" ? { state: "synced", error: null } : { state: "failed", error: "恢复后状态未确认。" };
  } catch (err) { return { state: "failed", error: err instanceof Error ? err.message : String(err) }; }
}
