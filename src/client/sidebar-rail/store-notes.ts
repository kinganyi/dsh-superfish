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
  "loadNotes" | "setNotesScope" | "setNotesShowDeleted" | "createNote" | "editNoteLocal" |
  "saveNote" | "deleteNote" | "restoreNote" | "sendNote">;

export function createNotesActions(deps: NotesActionDeps): SidebarRailNotesActions {
  const { client, getState, set, uuid, epochs } = deps;
  const state = (): SidebarRailState => getState();

  async function loadNotes(): Promise<void> {
    const uid = state().sessionUid;
    if (!uid) return;
    const notes = state().notes;
    const t = epochs.begin("notes");
    set({ notes: { ...notes, loading: true, error: null } });
    try {
      const query = notes.showDeleted ? { scope: notes.scope, onlyDeleted: true } : { scope: notes.scope };
      const result = await client.listNotes(uid, query);
      if (!epochs.alive("notes", t)) return;
      set({ notes: {
        ...state().notes, items: result.items, loading: false, error: null,
        dirtyIds: [], conflictIds: [], drafts: {}, savedIds: [], savingIds: [],
      } });
    } catch (error) { if (epochs.alive("notes", t)) set({ notes: { ...state().notes, loading: false, error: messageOf(error) } }); }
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
    if (!uid) return null;
    const t = epochs.begin("notesMutation:create");
    try {
      const note = await client.createNote({ sessionUid: uid, ...input });
      if (!epochs.alive("notesMutation:create", t)) return null;
      set({ notes: { ...state().notes, items: [note, ...state().notes.items], error: null }, actionMessage: "已新建便签" });
      return note;
    } catch (error) { if (epochs.alive("notesMutation:create", t)) set({ notes: { ...state().notes, error: messageOf(error) } }); return null; }
  }

  function editNoteLocal(noteId: string, patch: RailNotePatch): void {
    const notes = state().notes;
    const draft = { ...(notes.drafts[noteId] ?? {}), ...patch };
    const dirtyIds = notes.dirtyIds.includes(noteId) ? notes.dirtyIds : [...notes.dirtyIds, noteId];
    set({ notes: { ...notes, drafts: { ...notes.drafts, [noteId]: draft }, dirtyIds, savedIds: notes.savedIds.filter(id => id !== noteId) } });
  }

  async function saveNote(noteId: string): Promise<void> {
    const note = state().notes.items.find(item => item.noteId === noteId);
    const patch = state().notes.drafts[noteId];
    if (!note || !patch || Object.keys(patch).length === 0) return;
    const key = `notesMutation:${noteId}`;
    const t = epochs.begin(key);
    set({ notes: { ...state().notes, savingIds: [...new Set([...state().notes.savingIds, noteId])] } });
    try {
      const saved = await client.updateNote(noteId, { baseRevision: note.baseRevision, patch });
      if (!epochs.alive(key, t)) return;
      const notes = state().notes;
      set({ notes: {
        ...notes, items: notes.items.map(item => item.noteId === noteId ? saved : item),
        drafts: without(notes.drafts, noteId), dirtyIds: notes.dirtyIds.filter(id => id !== noteId),
        conflictIds: notes.conflictIds.filter(id => id !== noteId), savingIds: notes.savingIds.filter(id => id !== noteId),
        savedIds: [...new Set([...notes.savedIds, noteId])], error: null,
      } });
    } catch (error) {
      if (!epochs.alive(key, t)) return;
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
    const note = state().notes.items.find(item => item.noteId === noteId);
    if (!note) return;
    const key = `notesMutation:${noteId}`;
    const t = epochs.begin(key);
    try {
      await client.deleteNote(noteId, note.baseRevision);
      if (!epochs.alive(key, t)) return;
      set({ notes: { ...state().notes, items: state().notes.items.filter(item => item.noteId !== noteId) }, actionMessage: "已删除便签" });
    } catch (error) {
      if (!epochs.alive(key, t)) return;
      const notes = state().notes;
      if (statusOf(error) === 409) {
        set({ notes: { ...notes, conflictIds: [...new Set([...notes.conflictIds, noteId])], error: "便签已被更新，请刷新后重试" } });
      } else { set({ notes: { ...notes, error: messageOf(error) } }); }
    }
  }

  async function restoreNote(noteId: string): Promise<void> {
    const key = `notesMutation:${noteId}`;
    const t = epochs.begin(key);
    try {
      await client.restoreNote(noteId);
      if (!epochs.alive(key, t)) return;
      await loadNotes();
      if (!epochs.alive(key, t)) return;
      set({ actionMessage: "已恢复便签" });
    } catch (error) { if (epochs.alive(key, t)) set({ notes: { ...state().notes, error: messageOf(error) } }); }
  }

  async function sendNote(noteId: string): Promise<void> {
    const key = `notesMutation:${noteId}`;
    const t = epochs.begin(key);
    try {
      const result = await client.sendNote(noteId, { requestId: uuid() });
      if (!epochs.alive(key, t)) return;
      const notes = state().notes;
      set({ notes: {
        ...notes, items: notes.items.map(item => item.noteId === noteId ? result.note : item),
        sendReceipts: { ...notes.sendReceipts, [noteId]: result.receipt }, error: null,
      }, actionMessage: result.receipt.message });
    } catch (error) { if (epochs.alive(key, t)) set({ notes: { ...state().notes, error: messageOf(error) } }); }
  }

  return { loadNotes, setNotesScope, setNotesShowDeleted, createNote, editNoteLocal, saveNote, deleteNote, restoreNote, sendNote };
}
