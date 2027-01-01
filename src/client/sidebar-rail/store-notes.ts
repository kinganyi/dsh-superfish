/** Notes slice: local drafts, optimistic save, 409 conflict, soft delete / restore / send. */
import type { RailNoteColor, RailNoteDto, RailNotePatch, RailNoteScope } from "../../shared/sidebar-rail-contract.ts";
import type { RailClient } from "./client.ts";
import type { SidebarRailState } from "./state.ts";
import type { SidebarRailStore } from "./store-types.ts";
import { messageOf, statusOf, without, type EpochKeeper } from "./store-utils.ts";
import { patchRailUiSession } from "./ui-memory.ts";

export interface NotesActionDeps {
  client: RailClient;
  getState: () => SidebarRailState;
  set: (partial: Partial<SidebarRailState>) => void;
  uuid: () => string;
  epochs: EpochKeeper;
}

export type SidebarRailNotesActions = Pick<SidebarRailStore,
  "loadNotes" | "reloadNotes" | "setNotesScope" | "setNotesShowDeleted" | "createNote" | "editNoteLocal" |
  "saveNote" | "deleteNote" | "restoreNote" | "sendNote">;

/** 单个会话的未保存草稿（仅内存，不写 localStorage/sessionStorage），随 store 存活跨 setSessionUid 重挂。 */
interface SessionDrafts {
  drafts: Record<string, RailNotePatch>;
  dirtyIds: string[];
  conflictIds: string[];
  /** 每个草稿最初编辑时的服务端 baseRevision；返回会话后据此拒绝用旧版本覆盖他人新稿。 */
  baseRevisions: Record<string, number>;
}

export function createNotesActions(deps: NotesActionDeps): SidebarRailNotesActions {
  const { client, getState, set, uuid, epochs } = deps;
  const state = (): SidebarRailState => getState();
  // Synchronous re-entry guards so rapid double-clicks never create duplicate rows or duplicate sends.
  // Create is guarded per session so a late create from a previous session can neither duplicate
  // a row nor block creating in the session the user switched to.
  const createInFlight = new Set<string>();
  const saveInFlight = new Map<string, Promise<void>>();
  const sendInFlight = new Set<string>();
  const sessionDrafts = new Map<string, SessionDrafts>();
  const reloadInFlight = new Map<string, { promise: Promise<void>; startDrafts: Record<string, RailNotePatch | undefined>; seq: number }>();
  const reloadSeq = new Map<string, number>();

  function cacheFor(uid: string): SessionDrafts {
    let cache = sessionDrafts.get(uid);
    if (!cache) {
      cache = { drafts: {}, dirtyIds: [], conflictIds: [], baseRevisions: {} };
      sessionDrafts.set(uid, cache);
    }
    return cache;
  }
  function cacheOf(uid: string): SessionDrafts | undefined {
    return sessionDrafts.get(uid);
  }
  function removeDraftFromCache(uid: string, noteId: string): void {
    const cache = cacheOf(uid);
    if (!cache) return;
    delete cache.drafts[noteId];
    delete cache.baseRevisions[noteId];
    cache.dirtyIds = cache.dirtyIds.filter(id => id !== noteId);
    cache.conflictIds = cache.conflictIds.filter(id => id !== noteId);
  }
  function inFlightNoteIds(uid: string): string[] {
    const prefix = `${uid}\u0000`;
    return [...saveInFlight.keys()].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
  }

  interface NotesLoadResult {
    ok: boolean;
    applied: boolean;
    items: readonly RailNoteDto[] | null;
  }

  /**
   * Background/filter loads never wipe local unsaved drafts, dirty flags or conflict state (including cached per-session drafts).
   * `accept` lets an explicit reload refuse to project a filtered list that does not contain its target row.
   */
  async function loadNotesInternal(accept?: (items: readonly RailNoteDto[]) => boolean): Promise<NotesLoadResult> {
    const uid = state().sessionUid;
    if (!uid) return { ok: false, applied: false, items: null };
    const query = state().notes.showDeleted
      ? { scope: state().notes.scope, onlyDeleted: true }
      : { scope: state().notes.scope };
    const t = epochs.begin("notesLoad");
    const initialCache = cacheOf(uid);
    set({ notes: {
      ...state().notes, loading: true, error: null,
      drafts: initialCache ? { ...initialCache.drafts } : {},
      dirtyIds: initialCache ? [...initialCache.dirtyIds] : [],
      conflictIds: initialCache ? [...initialCache.conflictIds] : [],
    } });
    try {
      const result = await client.listNotes(uid, query);
      if (!epochs.alive("notesLoad", t) || state().sessionUid !== uid) return { ok: true, applied: false, items: result.items };
      if (accept && !accept(result.items)) {
        set({ notes: { ...state().notes, loading: false, error: null } });
        return { ok: true, applied: false, items: result.items };
      }
      const cache = cacheOf(uid);
      const drafts = cache ? { ...cache.drafts } : {};
      const dirtyIds = cache ? [...cache.dirtyIds] : [];
      const conflictIds = cache ? [...cache.conflictIds] : [];
      const inFlight = inFlightNoteIds(uid);
      set({ notes: {
        ...state().notes, items: result.items, loading: false, error: null, drafts, dirtyIds, conflictIds,
        savedIds: state().notes.savedIds.filter(id => !dirtyIds.includes(id)),
        savingIds: [...new Set([...state().notes.savingIds, ...inFlight])],
      } });
      return { ok: true, applied: true, items: result.items };
    } catch (error) {
      if (epochs.alive("notesLoad", t) && state().sessionUid === uid) {
        set({ notes: { ...state().notes, loading: false, error: messageOf(error) } });
      }
      return { ok: false, applied: false, items: null };
    }
  }

  async function loadNotes(): Promise<void> {
    await loadNotesInternal();
  }

  function reloadSnapshot(uid: string, noteId?: string): Record<string, RailNotePatch | undefined> {
    const drafts = cacheOf(uid)?.drafts ?? {};
    if (noteId) return { [noteId]: drafts[noteId] };
    return { ...drafts };
  }

  function snapshotUnchanged(uid: string, snapshot: Record<string, RailNotePatch | undefined>): boolean {
    const drafts = cacheOf(uid)?.drafts ?? {};
    const keys = new Set([...Object.keys(snapshot), ...Object.keys(drafts)]);
    for (const key of keys) if (snapshot[key] !== drafts[key]) return false;
    return true;
  }

  async function runReload(
    uid: string,
    noteId: string | undefined,
    seq: number,
    key: string,
    startDrafts: Record<string, RailNotePatch | undefined>,
  ): Promise<void> {
    const fetched = await loadNotesInternal(noteId ? items => items.some(item => item.noteId === noteId) : undefined);
    if (reloadSeq.get(key) !== seq || state().sessionUid !== uid) return;
    if (!fetched.ok) return; // error already surfaced; keep drafts/conflicts for retry
    if (!fetched.applied) {
      if (noteId && fetched.items && !fetched.items.some(item => item.noteId === noteId)) {
        // 目标被过滤/删除/缺行：不替换列表也不清草稿，保留冲突与重试入口。
        set({ notes: { ...state().notes, error: "未能读取该便签的最新版本，请重试" } });
      }
      return; // superseded by another load or session switched away/back: never clear
    }
    const currentDrafts = cacheOf(uid)?.drafts ?? {};
    if (noteId) {
      // 仅当目标草稿自点击以来没有新编辑（同一对象）时才视为用户明确放弃旧稿。
      if (currentDrafts[noteId] !== startDrafts[noteId]) return;
      removeDraftFromCache(uid, noteId);
      const after = state().notes;
      const drafts = { ...after.drafts };
      delete drafts[noteId];
      set({ notes: {
        ...after, drafts,
        dirtyIds: after.dirtyIds.filter(id => id !== noteId),
        conflictIds: after.conflictIds.filter(id => id !== noteId),
        savedIds: after.savedIds.filter(id => id !== noteId),
        error: null,
      } });
      return;
    }
    // 无参显式全量刷新：只在请求成功后清理“请求开始时存在、期间未被新编辑、且服务端结果确有该行”的旧稿。
    const cleared = new Set<string>();
    const items = fetched.items ?? [];
    for (const [id, startDraft] of Object.entries(startDrafts)) {
      if (startDraft === undefined || currentDrafts[id] !== startDraft) continue;
      if (!items.some(item => item.noteId === id)) continue;
      removeDraftFromCache(uid, id);
      cleared.add(id);
    }
    const cache = cacheOf(uid);
    const drafts = cache ? { ...cache.drafts } : {};
    const dirtyIds = cache ? [...cache.dirtyIds] : [];
    const conflictIds = cache ? [...cache.conflictIds] : [];
    const after = state().notes;
    set({ notes: {
      ...after, drafts, dirtyIds, conflictIds,
      savedIds: after.savedIds.filter(id => !cleared.has(id)),
      error: null,
    } });
  }

  /**
   * Conflict reload: with a noteId only that one conflicted note gets the server copy;
   * every other note's unsaved local draft survives the reload (and a failed reload keeps all drafts).
   * An in-flight reload from session A must NEVER clear drafts in the session the user switched to.
   */
  function reloadNotes(noteId?: string): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return Promise.resolve();
    const key = `${uid}\u0000${noteId ?? "*"}`;
    const existing = reloadInFlight.get(key);
    // 双点（期间没有新编辑）共享同一在途请求，不重复发 listNotes，也不会二次清稿。
    if (existing && snapshotUnchanged(uid, existing.startDrafts)) return existing.promise;
    const seq = (reloadSeq.get(key) ?? 0) + 1;
    reloadSeq.set(key, seq);
    const startDrafts = reloadSnapshot(uid, noteId);
    const promise = runReload(uid, noteId, seq, key, startDrafts).finally(() => {
      if (reloadInFlight.get(key)?.seq === seq) reloadInFlight.delete(key);
    });
    reloadInFlight.set(key, { promise, startDrafts, seq });
    return promise;
  }

  async function setNotesScope(scope: RailNoteScope): Promise<void> {
    set({ notes: { ...state().notes, scope } });
    patchRailUiSession(state().sessionUid, { notes: { scope } });
    await loadNotes();
  }
  async function setNotesShowDeleted(show: boolean): Promise<void> {
    set({ notes: { ...state().notes, showDeleted: show } });
    patchRailUiSession(state().sessionUid, { notes: { showDeleted: show } });
    await loadNotes();
  }

  async function createNote(input: { tags?:readonly string[]; crossProject?:boolean; title?: string; body: string; color?: RailNoteColor | null }): Promise<RailNoteDto | null> {
    const uid = state().sessionUid;
    if (!uid || createInFlight.has(uid)) return null;
    createInFlight.add(uid);
    try {
      const note = await client.createNote({ sessionUid: uid, ...input });
      // A late response for another session is returned to the caller (so the composer can bind
      // its per-session draft to the created row) but NEVER projected into the current session.
      if (state().sessionUid === uid) {
        set({ notes: { ...state().notes, items: [note, ...state().notes.items.filter(item => item.noteId !== note.noteId)], error: null }, actionMessage: "已新建便签" });
      }
      return note;
    } catch (error) {
      if (state().sessionUid === uid) set({ notes: { ...state().notes, error: messageOf(error) } });
      return null;
    } finally {
      createInFlight.delete(uid);
    }
  }

  function editNoteLocal(noteId: string, patch: RailNotePatch): void {
    const uid = state().sessionUid;
    const notes = state().notes;
    const draft = { ...(notes.drafts[noteId] ?? {}), ...patch };
    const dirtyIds = notes.dirtyIds.includes(noteId) ? notes.dirtyIds : [...notes.dirtyIds, noteId];
    if (uid) {
      const cache = cacheFor(uid);
      const hadDraft = cache.drafts[noteId] !== undefined;
      cache.drafts[noteId] = draft;
      if (!cache.dirtyIds.includes(noteId)) cache.dirtyIds = [...cache.dirtyIds, noteId];
      if (!hadDraft || cache.baseRevisions[noteId] === undefined) {
        const note = notes.items.find(item => item.noteId === noteId);
        if (note && Number.isInteger(note.baseRevision) && note.baseRevision > 0) cache.baseRevisions[noteId] = note.baseRevision;
      }
    }
    set({ notes: { ...notes, drafts: { ...notes.drafts, [noteId]: draft }, dirtyIds, savedIds: notes.savedIds.filter(id => id !== noteId) } });
  }

  /**
   * Per-note serial save: concurrent callers never start a second PATCH with the same baseRevision.
   * The response updates baseRevision while newer keystrokes stay as the dirty draft for the next save.
   */
  function saveNote(noteId: string): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return Promise.resolve();
    const flightKey = `${uid}\u0000${noteId}`;
    // 并发二次调用保持旧契约：立即返回（不发起第二个 PATCH、不等待在途请求）；
    // 需要等待在途保存的内部流程走 saveAndWait / 订阅 savingIds。
    if (saveInFlight.has(flightKey)) return Promise.resolve();
    const flight = runSaveNote(uid, noteId).finally(() => {
      if (saveInFlight.get(flightKey) === flight) saveInFlight.delete(flightKey);
    });
    saveInFlight.set(flightKey, flight);
    return flight;
  }

  async function saveAndWait(noteId: string): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return;
    const flightKey = `${uid}\u0000${noteId}`;
    await saveNote(noteId);
    const flight = saveInFlight.get(flightKey);
    if (flight) await flight;
  }

  async function runSaveNote(uid: string, noteId: string): Promise<void> {
    const notes0 = state().notes;
    const note = notes0.items.find(item => item.noteId === noteId);
    const patch = notes0.drafts[noteId];
    if (!note || !patch || Object.keys(patch).length === 0) return;
    // Never double-save with the same baseRevision, never save over an unresolved conflict.
    if (notes0.savingIds.includes(noteId)) return;
    if (notes0.conflictIds.includes(noteId)) {
      set({ notes: { ...state().notes, error: "这张便签存在版本冲突，请先点击「加载最新版本」，或先复制保存本地内容" } });
      return;
    }
    if (!Number.isInteger(note.baseRevision) || note.baseRevision <= 0) {
      set({ notes: { ...state().notes, error: "便签版本号无效，请刷新后重试" } });
      return;
    }
    const cache = cacheFor(uid);
    if (cache.baseRevisions[noteId] === undefined) cache.baseRevisions[noteId] = note.baseRevision;
    const baseRevision = cache.baseRevisions[noteId]!;
    if (baseRevision !== note.baseRevision) {
      // 本地草稿基于旧版本（例如切走期间别处已保存新稿）：绝不能用新 item 的 revision 覆盖，显式冲突。
      if (!cache.conflictIds.includes(noteId)) cache.conflictIds = [...cache.conflictIds, noteId];
      if (state().sessionUid === uid) {
        set({ notes: {
          ...state().notes,
          conflictIds: [...new Set([...state().notes.conflictIds, noteId])],
          error: null,
        } });
      }
      return;
    }
    const sentPatch = patch;
    set({ notes: { ...state().notes, savingIds: [...new Set([...state().notes.savingIds, noteId])] } });
    try {
      const saved = await client.updateNote(noteId, { baseRevision, patch: sentPatch });
      // Late responses are applied to the cache of the session that issued them (even when the user
      // is currently viewing another session); they are never projected into another session.
      const latestCache = cacheFor(uid);
      const cachedDraft = latestCache.drafts[noteId];
      const draftUnchanged = cachedDraft === sentPatch;
      if (cachedDraft !== undefined) {
        if (draftUnchanged) {
          delete latestCache.drafts[noteId];
          delete latestCache.baseRevisions[noteId];
          latestCache.dirtyIds = latestCache.dirtyIds.filter(id => id !== noteId);
          latestCache.conflictIds = latestCache.conflictIds.filter(id => id !== noteId);
        } else {
          latestCache.baseRevisions[noteId] = saved.baseRevision;
          latestCache.conflictIds = latestCache.conflictIds.filter(id => id !== noteId);
        }
      }
      const remainingDraft = latestCache.drafts[noteId];
      if (state().sessionUid !== uid) return;
      const notes = state().notes;
      const currentItem = notes.items.find(item => item.noteId === noteId);
      const keepNewerItem = !!currentItem && currentItem.baseRevision > saved.baseRevision;
      // Keep new keystrokes typed after this request started; only refresh baseRevision for the next save.
      const mergedItem = draftUnchanged ? saved : {
        ...saved,
        lastSentAt: currentItem?.lastSentAt ?? saved.lastSentAt,
        lastSentStatus: currentItem?.lastSentStatus ?? saved.lastSentStatus,
      };
      const removeForeign = draftUnchanged && note.crossProject && !saved.crossProject && notes.scope === "project" &&
        state().context && note.projectId !== state().context?.projectId;
      const items = currentItem && !keepNewerItem
        ? (removeForeign ? notes.items.filter(item => item.noteId !== noteId) : notes.items.map(item => item.noteId === noteId ? mergedItem : item))
        : notes.items;
      const drafts = { ...notes.drafts };
      if (remainingDraft === undefined) delete drafts[noteId];
      else drafts[noteId] = remainingDraft;
      const dirtyIds = remainingDraft === undefined
        ? notes.dirtyIds.filter(id => id !== noteId)
        : (notes.dirtyIds.includes(noteId) ? notes.dirtyIds : [...notes.dirtyIds, noteId]);
      set({ notes: {
        ...notes,
        items,
        drafts,
        dirtyIds,
        conflictIds: notes.conflictIds.filter(id => id !== noteId),
        savingIds: notes.savingIds.filter(id => id !== noteId),
        savedIds: remainingDraft === undefined ? [...new Set([...notes.savedIds, noteId])] : notes.savedIds.filter(id => id !== noteId),
        error: null,
      } });
    } catch (error) {
      const conflict = statusOf(error) === 409;
      const latestCache = cacheFor(uid);
      if (conflict && latestCache.drafts[noteId] !== undefined && !latestCache.conflictIds.includes(noteId)) {
        latestCache.conflictIds = [...latestCache.conflictIds, noteId];
      }
      if (state().sessionUid !== uid) return;
      const notes = state().notes;
      set({ notes: {
        ...notes, savingIds: notes.savingIds.filter(id => id !== noteId),
        conflictIds: conflict ? [...new Set([...notes.conflictIds, noteId])] : notes.conflictIds,
        error: conflict ? null : messageOf(error),
      } });
    }
  }

  async function deleteNote(noteId: string): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return;
    let notesBefore = state().notes;
    if (!notesBefore.items.some(item => item.noteId === noteId)) return;
    if (notesBefore.conflictIds.includes(noteId)) {
      set({ notes: { ...notesBefore, error: "便签存在版本冲突，未删除；请先加载最新版本或复制本地内容" } });
      return;
    }
    // Unsaved edits (pending debounce or in-flight save, including keystrokes made during the
    // flight) are drained serially first so delete never races with a stale baseRevision and
    // never silently discards a failed draft.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      notesBefore = state().notes;
      if (notesBefore.conflictIds.includes(noteId)) {
        set({ notes: { ...notesBefore, error: "便签存在版本冲突，未删除；请先加载最新版本或复制本地内容" } });
        return;
      }
      const hasDraft = notesBefore.drafts[noteId] !== undefined;
      if (!hasDraft) break;
      await saveAndWait(noteId);
      if (state().sessionUid !== uid) return;
      const after = state().notes;
      if (after.conflictIds.includes(noteId) || after.dirtyIds.includes(noteId) || after.drafts[noteId] !== undefined) {
        if (after.error || after.conflictIds.includes(noteId)) {
          set({ notes: { ...after, error: "便签保存失败，未删除；草稿已保留，请重试" } });
          return;
        }
        // New keystrokes arrived during the save: loop to commit the newest coalesced draft.
        continue;
      }
      notesBefore = after;
      break;
    }
    notesBefore = state().notes;
    if (notesBefore.conflictIds.includes(noteId) || notesBefore.drafts[noteId] !== undefined || notesBefore.dirtyIds.includes(noteId)) {
      set({ notes: { ...notesBefore, error: "便签保存失败，未删除；草稿已保留，请重试" } });
      return;
    }
    const note = notesBefore.items.find(item => item.noteId === noteId);
    if (!note) return;
    const key = `notesDelete:${noteId}`;
    const t = epochs.begin(key);
    try {
      await client.deleteNote(noteId, note.baseRevision);
      removeDraftFromCache(uid, noteId);
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const notes = state().notes;
      set({ notes: {
        ...notes,
        items: notes.items.filter(item => item.noteId !== noteId),
        drafts: without(notes.drafts, noteId),
        dirtyIds: notes.dirtyIds.filter(id => id !== noteId),
        conflictIds: notes.conflictIds.filter(id => id !== noteId),
        savingIds: notes.savingIds.filter(id => id !== noteId),
        savedIds: notes.savedIds.filter(id => id !== noteId),
      }, actionMessage: "已删除便签" });
    } catch (error) {
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const notes = state().notes;
      if (statusOf(error) === 409) {
        // Conflict is not a silent overwrite: reload the latest server state and tell the user.
        await loadNotes();
        if (epochs.alive(key, t) && state().sessionUid === uid) {
          set({ notes: { ...state().notes, error: "便签已被其他窗口修改，已加载最新状态，请确认后再操作" } });
        }
      } else { set({ notes: { ...notes, error: messageOf(error) } }); }
    }
  }

  async function restoreNote(noteId: string, baseRevision?: number): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return;
    const note = state().notes.items.find(item => item.noteId === noteId);
    const rev = baseRevision ?? note?.baseRevision;
    if (!rev || !Number.isInteger(rev) || rev < 1) {
      set({ notes: { ...state().notes, error: "便签版本号无效，请刷新后重试" } });
      return;
    }
    const key = `notesRestore:${noteId}`;
    const t = epochs.begin(key);
    try {
      await client.restoreNote(noteId, rev);
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      await loadNotes();
      if (state().sessionUid === uid) set({ actionMessage: "已恢复便签" });
    } catch (error) {
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      if (statusOf(error) === 409) {
        await loadNotes();
        if (epochs.alive(key, t) && state().sessionUid === uid) {
          set({ notes: { ...state().notes, error: "便签已被其他窗口修改，已加载最新状态，请确认后再操作" } });
        }
      } else {
        set({ notes: { ...state().notes, error: messageOf(error) } });
      }
    }
  }

  async function sendNote(noteId: string, targetSessionUid?: string): Promise<void> {
    const uid = state().sessionUid;
    if (!uid || sendInFlight.has(noteId)) return;
    // Unsaved edits must be saved first; a failed save stops the send and says so.
    if (state().notes.dirtyIds.includes(noteId) || state().notes.drafts[noteId]) {
      await saveNote(noteId);
      const after = state().notes;
      if (after.dirtyIds.includes(noteId) || after.conflictIds.includes(noteId)) {
        set({ notes: { ...after, error: `便签保存失败，未发送${after.error ? `（${after.error}）` : ""}；请先解决后再发` } });
        return;
      }
    }
    sendInFlight.add(noteId);
    const key = `notesSend:${noteId}`;
    const t = epochs.begin(key);
    try {
      const result = await client.sendNote(noteId, { requestId: uuid(), ...(targetSessionUid ? { targetSessionUid } : {}) });
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const notes = state().notes;
      // Only update send receipt fields; never replace baseRevision/body of a dirty or conflicted local note.
      set({ notes: {
        ...notes,
        items: notes.items.map(item => item.noteId === noteId
          ? { ...item, lastSentAt: result.note.lastSentAt, lastSentStatus: result.note.lastSentStatus } : item),
        sendReceipts: { ...notes.sendReceipts, [noteId]: result.receipt }, error: null,
      }, actionMessage: result.receipt.message });
    } catch (error) {
      if (state().sessionUid === uid) set({ notes: { ...state().notes, error: messageOf(error) } });
    } finally {
      sendInFlight.delete(noteId);
    }
  }

  return { loadNotes, reloadNotes, setNotesScope, setNotesShowDeleted, createNote, editNoteLocal, saveNote, deleteNote, restoreNote, sendNote };
}
