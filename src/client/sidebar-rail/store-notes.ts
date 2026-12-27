/** Notes slice: local drafts, optimistic save, 409 conflict, soft delete / restore / send. */
import type { RailNoteColor, RailNoteDto, RailNotePatch, RailNoteScope } from "../../shared/sidebar-rail-contract.ts";
import type { RailClient } from "./client.ts";
import type { SidebarRailState } from "./state.ts";
import type { SidebarRailStore } from "./store-types.ts";
import { messageOf, statusOf, without, type EpochKeeper } from "./store-utils.ts";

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

export function createNotesActions(deps: NotesActionDeps): SidebarRailNotesActions {
  const { client, getState, set, uuid, epochs } = deps;
  const state = (): SidebarRailState => getState();
  // Synchronous re-entry guards so rapid double-clicks never create duplicate rows or duplicate sends.
  let createInFlight = false;
  const sendInFlight = new Set<string>();

  /** Background/filter loads never wipe local unsaved drafts, dirty flags or conflict state. */
  async function loadNotes(): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return;
    const query = state().notes.showDeleted
      ? { scope: state().notes.scope, onlyDeleted: true }
      : { scope: state().notes.scope };
    const t = epochs.begin("notesLoad");
    set({ notes: { ...state().notes, loading: true, error: null } });
    try {
      const result = await client.listNotes(uid, query);
      if (!epochs.alive("notesLoad", t) || state().sessionUid !== uid) return;
      set({ notes: { ...state().notes, items: result.items, loading: false, error: null } });
    } catch (error) {
      if (epochs.alive("notesLoad", t) && state().sessionUid === uid) {
        set({ notes: { ...state().notes, loading: false, error: messageOf(error) } });
      }
    }
  }

  /**
   * Conflict reload: with a noteId only that one conflicted note gets the server copy;
   * every other note's unsaved local draft survives the reload (and a failed reload keeps all drafts).
   */
  async function reloadNotes(noteId?: string): Promise<void> {
    if (!noteId) {
      set({ notes: { ...state().notes, drafts: {}, dirtyIds: [], conflictIds: [], savedIds: [] } });
      await loadNotes();
      return;
    }
    await loadNotes();
    const after = state().notes;
    if (after.error) return;
    const drafts = { ...after.drafts };
    delete drafts[noteId];
    set({ notes: {
      ...after, drafts,
      dirtyIds: after.dirtyIds.filter(id => id !== noteId),
      conflictIds: after.conflictIds.filter(id => id !== noteId),
      savedIds: after.savedIds.filter(id => id !== noteId),
    } });
  }

  async function setNotesScope(scope: RailNoteScope): Promise<void> {
    set({ notes: { ...state().notes, scope } });
    await loadNotes();
  }
  async function setNotesShowDeleted(show: boolean): Promise<void> {
    set({ notes: { ...state().notes, showDeleted: show } });
    await loadNotes();
  }

  async function createNote(input: { title?: string; body: string; color?: RailNoteColor | null }): Promise<RailNoteDto | null> {
    const uid = state().sessionUid;
    if (!uid || createInFlight) return null;
    createInFlight = true;
    try {
      const note = await client.createNote({ sessionUid: uid, ...input });
      if (state().sessionUid !== uid) return null;
      set({ notes: { ...state().notes, items: [note, ...state().notes.items.filter(item => item.noteId !== note.noteId)], error: null }, actionMessage: "已新建便签" });
      return note;
    } catch (error) {
      if (state().sessionUid === uid) set({ notes: { ...state().notes, error: messageOf(error) } });
      return null;
    } finally {
      createInFlight = false;
    }
  }

  function editNoteLocal(noteId: string, patch: RailNotePatch): void {
    const notes = state().notes;
    const draft = { ...(notes.drafts[noteId] ?? {}), ...patch };
    const dirtyIds = notes.dirtyIds.includes(noteId) ? notes.dirtyIds : [...notes.dirtyIds, noteId];
    set({ notes: { ...notes, drafts: { ...notes.drafts, [noteId]: draft }, dirtyIds, savedIds: notes.savedIds.filter(id => id !== noteId) } });
  }

  async function saveNote(noteId: string): Promise<void> {
    const uid = state().sessionUid;
    const notes0 = state().notes;
    const note = notes0.items.find(item => item.noteId === noteId);
    const patch = notes0.drafts[noteId];
    if (!uid || !note || !patch || Object.keys(patch).length === 0) return;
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
    const sentPatch = patch;
    const baseRevision = note.baseRevision;
    const key = `notesSave:${noteId}`;
    const t = epochs.begin(key);
    set({ notes: { ...state().notes, savingIds: [...new Set([...state().notes.savingIds, noteId])] } });
    try {
      const saved = await client.updateNote(noteId, { baseRevision, patch: sentPatch });
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const notes = state().notes;
      // Keep new keystrokes typed after this request started; only refresh baseRevision for the next save.
      const draftUnchanged = notes.drafts[noteId] === sentPatch;
      const currentItem = notes.items.find(item => item.noteId === noteId);
      const mergedItem = draftUnchanged ? saved : {
        ...saved,
        lastSentAt: currentItem?.lastSentAt ?? saved.lastSentAt,
        lastSentStatus: currentItem?.lastSentStatus ?? saved.lastSentStatus,
      };
      set({ notes: {
        ...notes,
        items: notes.items.map(item => item.noteId === noteId ? mergedItem : item),
        drafts: draftUnchanged ? without(notes.drafts, noteId) : notes.drafts,
        dirtyIds: draftUnchanged ? notes.dirtyIds.filter(id => id !== noteId) : notes.dirtyIds,
        conflictIds: notes.conflictIds.filter(id => id !== noteId),
        savingIds: notes.savingIds.filter(id => id !== noteId),
        savedIds: draftUnchanged ? [...new Set([...notes.savedIds, noteId])] : notes.savedIds.filter(id => id !== noteId),
        error: null,
      } });
    } catch (error) {
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const conflict = statusOf(error) === 409;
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
    const note = state().notes.items.find(item => item.noteId === noteId);
    if (!uid || !note) return;
    const key = `notesDelete:${noteId}`;
    const t = epochs.begin(key);
    try {
      await client.deleteNote(noteId, note.baseRevision);
      if (!epochs.alive(key, t) || state().sessionUid !== uid) return;
      const notes = state().notes;
      set({ notes: {
        ...notes,
        items: notes.items.filter(item => item.noteId !== noteId),
        drafts: without(notes.drafts, noteId),
        dirtyIds: notes.dirtyIds.filter(id => id !== noteId),
        conflictIds: notes.conflictIds.filter(id => id !== noteId),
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
