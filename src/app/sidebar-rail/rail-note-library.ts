/** Rail note ↔ project-library link: prevalidation, atomic .md commit/rollback, honest state and retries. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { LibraryInput } from "../../domain/library.ts";
import { containsUnredactedCredential, redactMetaString } from "../../domain/redact.ts";
import type { SqlDatabase } from "../../storage/sqlite-engine.ts";
import type { RailLibrarySyncState } from "../../shared/sidebar-rail-contract.ts";
import type { LibraryService } from "../library-service.ts";
import { isActiveRailMember, sanitizeRailErrorText, type RailNoteRow } from "./rail-common.ts";

export interface RailNoteLinkOutcome { readonly state: RailLibrarySyncState; readonly error: string | null; readonly notice?: string | null; }
export interface RailNoteLinkCtx { readonly db: SqlDatabase; readonly library?: LibraryService; }
export interface RailNoteFileChange { readonly path: string; readonly previous: Buffer | null; }
export interface RailNoteFileCleanupResult { readonly removed: boolean; readonly notice: string | null; }

const CTRL = /[\x00-\x1f\x7f]/;
const MCTRL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const URL_CREDS = /[\w+.-]+:\/\/[^/\s]*@|[?&](?:token|key|secret|signature|password|auth|sig|api_key)=/i;
const MAX_NOTE_FILE_BYTES = 2 * 1024 * 1024;
const isWell = (s: string): boolean => (typeof s.isWellFormed === "function" ? s.isWellFormed() : true);
const NOTE_DIR_NAME = "会话便签";
const NOTE_FILE_MARKER_RE = /^<!-- superfish-rail-note:([A-Za-z0-9_-]{1,64}):([0-9a-f]{64}) -->\n/;
const SYNC_OFF_PREFIX = "rail_note_sync_off:";

/** Per-note opt-out is stored in the existing generic settings KV (no schema change). */
export function isRailNoteSyncDisabled(db: SqlDatabase, noteId: string): boolean {
  try { return Boolean(db.prepare("SELECT 1 AS ok FROM sf_settings_kv WHERE key = ?").get(SYNC_OFF_PREFIX + noteId)); }
  catch { return false; }
}

export function railNoteSyncOffSet(db: SqlDatabase): Set<string> {
  try {
    const rows = db.prepare("SELECT key FROM sf_settings_kv WHERE substr(key, 1, length(?)) = ?").all(SYNC_OFF_PREFIX, SYNC_OFF_PREFIX);
    return new Set(rows.map((r) => String(r.key).slice(SYNC_OFF_PREFIX.length)));
  } catch { return new Set(); }
}

export function setRailNoteSyncDisabled(db: SqlDatabase, noteId: string, off: boolean): void {
  if (off) {
    db.prepare(
      `INSERT INTO sf_settings_kv (key, value_json, updated_at, updated_by) VALUES (?, ?, ?, 'sidebar-rail')
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    ).run(SYNC_OFF_PREFIX + noteId, JSON.stringify({ syncToLibrary: false }), new Date().toISOString());
  } else {
    db.prepare("DELETE FROM sf_settings_kv WHERE key = ?").run(SYNC_OFF_PREFIX + noteId);
  }
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Canonical system-generated .md body: fixed marker + sha256 of the content (detects manual edits). */
export function railNoteFileText(row: RailNoteRow): string {
  const body = `# ${row.title}\n\n${row.body}`;
  return `<!-- superfish-rail-note:${row.note_id}:${sha256Hex(body)} -->\n${body}`;
}

/** True only when the text is an untouched system-generated note file for this note. */
export function isSystemRailNoteFile(text: string, noteId?: string): boolean {
  const m = NOTE_FILE_MARKER_RE.exec(text);
  if (!m) return false;
  if (noteId !== undefined && m[1] !== noteId) return false;
  return sha256Hex(text.slice(m[0].length)) === m[2];
}

function isPathInside(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

interface RailRootRow { rootId: string; streamId: string | null; path: string; purpose: string; createdAt: string }

function listRailRootRows(db: SqlDatabase, projectId: string): RailRootRow[] {
  try {
    const rows = db.prepare(
      "SELECT root_id, stream_id, path, purpose, created_at FROM sf_project_roots WHERE project_id = ? ORDER BY created_at ASC, root_id ASC",
    ).all(projectId);
    return rows.map((r) => ({
      rootId: String(r.root_id ?? ""), streamId: r.stream_id === null || r.stream_id === undefined ? null : String(r.stream_id),
      path: typeof r.path === "string" ? r.path.trim() : "", purpose: String(r.purpose ?? "workspace"), createdAt: String(r.created_at ?? ""),
    }));
  } catch { return []; }
}

/**
 * Pick an authorized WORKSPACE root for a note: only purpose='workspace' (never the artifacts
 * evidence area), preferring a root bound to the note's own stream, then the project-wide default
 * root (stream_id IS NULL). Returns null when no suitable root exists (caller reports honestly).
 */
function pickRailNoteRoot(db: SqlDatabase, row: RailNoteRow): string | null {
  if (!row.project_id) return null;
  const roots = listRailRootRows(db, row.project_id).filter((r) => r.path && r.purpose !== "artifacts");
  let streamId: string | null = null;
  try {
    const s = db.prepare("SELECT stream_id FROM sf_sessions WHERE session_uid = ?").get(row.session_uid);
    streamId = s && s.stream_id !== null && s.stream_id !== undefined ? String(s.stream_id) : null;
  } catch { streamId = null; }
  const streamMatched = streamId ? roots.filter((r) => r.streamId === streamId) : [];
  const projectDefault = roots.filter((r) => r.streamId === null);
  return (streamMatched[0] ?? projectDefault[0])?.path ?? null;
}

function railNoteDirs(db: SqlDatabase, projectId: string): string[] {
  const out: string[] = [];
  for (const root of listRailRootRows(db, projectId)) {
    if (!root.path || root.purpose === "artifacts") continue;
    try {
      const rootReal = realpathSync(root.path);
      if (!statSync(rootReal).isDirectory()) continue;
      const dirReal = realpathSync(join(rootReal, NOTE_DIR_NAME));
      if (statSync(dirReal).isDirectory() && isPathInside(rootReal, dirReal)) out.push(dirReal);
    } catch { /* missing root or note dir: skip */ }
  }
  return out;
}

function isAllowedRailNotePath(db: SqlDatabase, projectId: string, candidateReal: string): boolean {
  return railNoteDirs(db, projectId).some((dirReal) => isPathInside(dirReal, candidateReal));
}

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
  if (!row.project_id) return { ok: false, reason: "便签未绑定项目，长便签未同步。" };
  const rootPath = pickRailNoteRoot(db, row);
  if (!rootPath) return { ok: false, reason: "项目没有可用于长便签的工作目录根目录（成果目录不能写入），长便签未同步。" };
  try {
    let rootReal: string;
    try { rootReal = realpathSync(rootPath); }
    catch { mkdirSync(rootPath, { recursive: true }); rootReal = realpathSync(rootPath); }
    if (!statSync(rootReal).isDirectory()) return { ok: false, reason: "工作目录根不是目录，长便签未同步。" };
    const dir = join(rootReal, NOTE_DIR_NAME);
    mkdirSync(dir, { recursive: true });
    const dirReal = realpathSync(dir);
    if (!isPathInside(rootReal, dirReal)) return { ok: false, reason: "长便签目录越出授权工作目录（疑似被链接重定向），未同步。" };
    const file = resolve(dirReal, `${row.note_id}.md`);
    if (!isPathInside(dirReal, file)) return { ok: false, reason: "长便签文件路径越界，未同步。" };
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) return { ok: false, reason: "长便签目标文件是链接，未同步。" };
    const previous = existsSync(file) ? readFileSync(file) : null;
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    try {
      writeFileSync(tmp, railNoteFileText(row), "utf8");
      renameSync(tmp, file);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* ignore */ }
      throw err;
    }
    return { ok: true, path: file, change: { path: file, previous } };
  } catch (err) { return { ok: false, reason: `长便签文件写入失败：${sanitizeRailErrorText(err)}` }; }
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
    const message = sanitizeRailErrorText(err);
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
  if (!location || !isAbsolute(location)) return { ok: false, reason: "便签文件路径不在项目便签目录内。" };
  let path: string;
  try { path = realpathSync(location); } catch { return { ok: false, reason: "便签文件不可读或不存在。" }; }
  if (!path.toLowerCase().endsWith(".md") || !isAllowedRailNotePath(db, projectId, path)) {
    return { ok: false, reason: "便签文件路径不在项目便签目录内。" };
  }
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > MAX_NOTE_FILE_BYTES) return { ok: false, reason: "便签文件不可读或超过 2MB 安全上限。" };
    return { ok: true, text: readFileSync(path, "utf8") };
  } catch (err) { return { ok: false, reason: sanitizeRailErrorText(err) }; }
}

/**
 * Safely clean an old system-generated note file after the note went inline (long → short), moved
 * to another location, or was deleted. Only a file whose marker digest still matches (i.e. it was
 * written by this system and has NOT been edited by a person) is removed; anything else is kept
 * and the returned notice names the kept path.
 */
export function cleanupRailNoteFile(db: SqlDatabase, projectId: string, noteId: string, oldLocation: string | null | undefined): RailNoteFileCleanupResult {
  if (!oldLocation || !isAbsolute(oldLocation) || !oldLocation.toLowerCase().endsWith(".md")) return { removed: false, notice: null };
  let real: string;
  try { real = realpathSync(oldLocation); } catch { return { removed: false, notice: null }; }
  if (!isAllowedRailNotePath(db, projectId, real)) return { removed: false, notice: null };
  try {
    const text = readFileSync(real, "utf8");
    if (!isSystemRailNoteFile(text, noteId)) {
      return { removed: false, notice: `旧便签文件疑似被手工修改，未清理，已保留：${oldLocation}` };
    }
    unlinkSync(real);
    return { removed: true, notice: null };
  } catch (err) {
    return { removed: false, notice: `旧便签文件清理失败，已保留：${oldLocation}（${sanitizeRailErrorText(err)}）` };
  }
}

export function linkedRailNoteState(ctx: RailNoteLinkCtx, row: RailNoteRow): RailNoteLinkOutcome {
  if (!row.project_id) return { state: "unbound", error: null };
  if (!ctx.library) return { state: "unavailable", error: null };
  if (!row.library_item_id) return { state: "unbound", error: null };
  if (isRailNoteSyncDisabled(ctx.db, row.note_id)) return { state: "paused", error: null };
  try {
    const item = ctx.library.snapshot(row.project_id).items.find((i) => i.id === row.library_item_id);
    if (!item) return { state: "failed", error: "关联资料条目不存在。" };
    const good = row.deleted_at ? item.state === "archived" : item.state === "active";
    return good ? { state: "synced", error: null } : { state: "failed", error: `关联资料当前状态为 ${item.state}。` };
  } catch (err) { return { state: "failed", error: sanitizeRailErrorText(err) }; }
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
  if (isRailNoteSyncDisabled(ctx.db, row.note_id)) return { state: "paused", error: null };
  let change: RailNoteFileChange | null = null;
  try {
    const beforeItem = row.library_item_id
      ? ctx.library.snapshot(row.project_id).items.find((i) => i.id === row.library_item_id)
      : undefined;
    const beforeLocation = beforeItem?.location ?? null;
    const prepared = buildLibraryInput(ctx.db, row);
    change = prepared.change;
    if (row.library_item_id) {
      const item = ctx.library.snapshot(row.project_id).items.find((i) => i.id === row.library_item_id);
      if (item && item.state === "active") {
        await ctx.library.mutate({ action: "save", projectId: row.project_id!, id: item.id, version: item.version, input: prepared.input });
        const after = ctx.library.snapshot(row.project_id).items.find((i) => i.id === item.id);
        const cleanup = beforeLocation && after?.location !== beforeLocation
          ? cleanupRailNoteFile(ctx.db, row.project_id, row.note_id, beforeLocation) : null;
        return { state: "synced", error: null, ...(cleanup?.notice ? { notice: cleanup.notice } : {}) };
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
          compensation = `（刚新建未关联资料的归档清理也失败，请人工核对资料库：${sanitizeRailErrorText(compErr)}）`;
        }
        const reasonText = sanitizeRailErrorText(backfillErr);
        return rollbackFailure(`${reasonText}${compensation}`, change);
      }
      row.library_item_id = id;
      return { state: "synced", error: null };
    }
    return rollbackFailure("资料库未返回资料条目。", change);
  } catch (err) {
    return rollbackFailure(sanitizeRailErrorText(err), change);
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
  } catch (err) { return { state: "failed", error: sanitizeRailErrorText(err) }; }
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
  } catch (err) { return { state: "failed", error: sanitizeRailErrorText(err) }; }
}
