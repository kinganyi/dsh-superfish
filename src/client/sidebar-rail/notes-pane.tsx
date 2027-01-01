/** 提示词便签 pane: collapsible quick composer + continuous note list + focused inline editor. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Plate, Stamp } from "../atelier/Print.tsx";
import { ChevronDownIcon, ChevronRightIcon } from "../components/Icons.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { SfTextarea } from "../components/ui/SfTextarea.tsx";
import { Feedback, FeedbackLayer } from "../components/Feedback.tsx";
import type { RailNoteColor, RailNoteDto, RailNotePatch } from "../../shared/sidebar-rail-contract.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { PaneProps, SidebarRailState } from "./state.ts";
import { patchRailUiSession, readRailUiSession } from "./ui-memory.ts";
import { SessionForwardDialog } from "../forward/SessionForwardDialog.tsx";
import { getActiveHostDraftWriter } from "../forward/hostDraftWriter.ts";
import { formatLocalTime as formatTime } from "../utils/format.ts";
import { NoteSwatches } from "./NoteSwatches.tsx";
import {
  DEFAULT_NOTE_COLOR, NOTE_COLOR_HEX, NOTE_COLOR_KEYS, NOTE_COLOR_LABEL, NOTE_SWATCH_CSS, normalizeNoteColor,
} from "./noteSwatches.ts";
import {
  NOTE_AUTOSAVE_DELAY_MS, derivedNoteTitle, getComposerSnapshot, parseNoteTags, updateComposer,
  useComposerState, useNoteAutosave, waitForNoteSaveSettled,
} from "./note-autosave.ts";

export { NOTE_COLOR_HEX, NOTE_COLOR_LABEL, NOTE_COLOR_KEYS };
export { NOTE_SWATCHES, NOTE_SWATCH_CSS, DEFAULT_NOTE_COLOR, normalizeNoteColor } from "./noteSwatches.ts";

export const LIBRARY_SYNC_LABEL: Record<string, string> = {
  synced: "已进项目资料", unbound: "未绑项目，仅存在便签",
  unavailable: "资料库暂不可用", failed: "已保存到便签，但同步到项目资料未完成",
  paused: "已关闭同步（仅便签私有）",
};

/** 速记输入区、保存失败条与颜色字段的便签局部样式：字号/行高消费公共角色令牌并带回退，颜色只引用活令牌。 */
export const NOTES_COMPOSER_CSS = `
.sfr-root .sfr-note-composer-bar { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:nowrap; min-width:0; padding:12px 14px 4px; }
.sfr-root .sfr-note-composer-toggle { flex:1 1 auto; min-width:0; display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:6px 12px; border:1px dashed var(--sf-accent-border,var(--sf-border)); border-radius:10px; background:var(--sf-bg); color:var(--sf-accent); font-size:var(--sf-font-body,15px); font-weight:600; line-height:var(--sf-leading-body,22px); box-shadow:none; }
.sfr-root .sfr-note-composer-toggle:hover:enabled { border-color:var(--sf-accent); background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-root .sfr-note-composer-toggle[aria-expanded="true"] { border-style:solid; border-color:var(--sf-hairline,var(--sf-border)); background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-root .sfr-note-composer-toggle .folio-die { flex:none; }
.sfr-root .sfr-note-composer-plus { flex:none; display:inline-flex; align-items:center; justify-content:center; font-size:var(--sf-font-title,18px); font-weight:600; line-height:var(--sf-leading-title,24px); }
.sfr-root .sfr-note-composer-collapse { flex:none; display:inline-flex; align-items:center; justify-content:center; min-height:36px; padding:6px 12px; border:1px solid var(--sf-hairline,var(--sf-border)); border-radius:9px; background:var(--sf-surface); color:var(--sf-ink-2); font-size:var(--sf-font-body,15px); font-weight:500; line-height:var(--sf-leading-body,22px); box-shadow:none; }
.sfr-root .sfr-note-composer-collapse:hover:enabled { border-color:var(--sf-accent); background:var(--sf-bg); color:var(--sf-accent); }
.sfr-root .sfr-note-composer-icon { display:inline-flex; align-items:center; justify-content:center; flex:none; color:var(--sf-accent); }
.sfr-root .sfr-note-quick-title { flex:1 1 100%; display:grid; gap:4px; min-width:0; }
.sfr-root .sfr-note-quick-title > span, .sfr-root .sfr-note-quick-color > span { color:var(--sf-ink-2); font-size:var(--sf-font-meta,15px); font-weight:500; line-height:var(--sf-leading-meta,22px); }
.sfr-root .sfr-note-quick-title input { width:100%; min-width:0; min-height:38px; box-sizing:border-box; font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); }
.sfr-root .sfr-note-quick-color { flex:1 1 100%; display:grid; gap:5px; min-width:0; }
.sfr-root .sfr-note-quick-foot { flex:1 1 100%; display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
.sfr-root .sfr-note-quick-status { flex:1 1 200px; display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; }
.sfr-root .sfr-note-quick-hint, .sfr-root .sfr-note-quick-note { color:var(--sf-ink-3); font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); overflow-wrap:anywhere; }
.sfr-root .sfr-note-quick-status .sfr-note-save-state { font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); color:var(--sf-ink-2); font-weight:500; overflow-wrap:anywhere; }
.sfr-root .sfr-note-quick-status .sfr-note-save-state.is-error { color:var(--sf-danger); }
.sfr-root .sfr-note-composer-continue { flex:none; display:inline-flex; align-items:center; justify-content:center; min-height:34px; padding:4px 12px; border:1px solid var(--sf-accent-border,var(--sf-border)); border-radius:9px; background:var(--sf-bg); color:var(--sf-accent); font-size:var(--sf-font-body,15px); font-weight:600; line-height:var(--sf-leading-body,22px); box-shadow:none; cursor:pointer; }
.sfr-root .sfr-note-composer-continue:hover { background:var(--sfr-soft); }
.sfr-root .sfr-note-save-error { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:8px 10px; border:1px solid var(--sf-danger-border); border-radius:9px; background:var(--sf-danger-soft); color:var(--sf-danger); font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); overflow-wrap:anywhere; }
.sfr-root .sfr-note-save-error button.sf-btn { min-height:32px; font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); }
.sfr-root.sfr-jot .sfr-note-quick textarea,
.sfr-root.sfr-jot .sfr-note-quick .sfr-note-meta input:not([type="checkbox"]) { font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); min-width:0; max-width:100%; box-sizing:border-box; }
.sfr-root.sfr-jot .sfr-note-scope button,
.sfr-root.sfr-jot .sfr-note-filter > summary,
.sfr-root.sfr-jot .sfr-note-filter-panel,
.sfr-root.sfr-jot .sfr-note-filter-panel label,
.sfr-root.sfr-jot .sfr-note-filter-panel button,
.sfr-root.sfr-jot .sfr-note-summary-title,
.sfr-root.sfr-jot .sfr-note-summary-sub,
.sfr-root.sfr-jot .sfr-tag-group h4,
.sfr-root.sfr-jot .sfr-note-editor-title strong,
.sfr-root.sfr-jot .sfr-note-field,
.sfr-root.sfr-jot .sfr-note-check-inline,
.sfr-root.sfr-jot .sfr-conflict,
.sfr-root.sfr-jot button.sfr-note-collapse,
.sfr-root.sfr-jot button.sfr-note-delete,
.sfr-root.sfr-jot .sfr-note-actions button.sf-btn { font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); }
.sfr-root.sfr-jot .sfr-note-editor .sfr-note-field input,
.sfr-root.sfr-jot .sfr-note-editor .sfr-note-field .sfr-note-body { font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); min-width:0; max-width:100%; box-sizing:border-box; }
.sfr-root.sfr-jot .sfr-note-field > span,
.sfr-root.sfr-jot .sfr-note-summary-chips,
.sfr-root.sfr-jot .sfr-note .sfr-chip,
.sfr-root.sfr-jot .sfr-keywords,
.sfr-root.sfr-jot .sfr-unsaved,
.sfr-root.sfr-jot .sfr-note-hint,
.sfr-root.sfr-jot .sfr-note-sync-state,
.sfr-root.sfr-jot .sfr-note-editor-actions .sfr-muted,
.sfr-root.sfr-jot .sfr-muted,
.sfr-root.sfr-jot .sfr-state { font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); }
.sfr-root.sfr-jot .sfr-note-summary-title,
.sfr-root.sfr-jot .sfr-note-summary-sub,
.sfr-root.sfr-jot .sfr-note-editor-title,
.sfr-root.sfr-jot .sfr-note-hint,
.sfr-root.sfr-jot .sfr-conflict,
.sfr-root.sfr-jot .sfr-note-summary-chips { min-width:0; overflow-wrap:anywhere; }
.sfr-root.sfr-jot .sfr-note-actions button.sfr-note-insert { display:inline-flex; align-items:center; justify-content:center; flex:none; width:34px; min-width:34px; height:34px; min-height:34px; padding:0; border:1px solid var(--sf-hairline,var(--sf-border)); border-radius:8px; background:var(--sf-surface); color:var(--sf-accent); font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); box-shadow:none; cursor:pointer; }
.sfr-root.sfr-jot .sfr-note-actions button.sfr-note-insert:hover:not(:disabled) { border-color:var(--sf-accent); background:var(--sfr-soft,var(--sf-bg)); color:var(--sf-accent); }
.sfr-root.sfr-jot .sfr-note-actions button.sfr-note-insert:disabled { opacity:0.6; cursor:default; }
.sfr-root.sfr-jot .sfr-note-actions button.sfr-note-insert:focus-visible { outline:2px solid var(--sf-focus-ring,var(--sf-accent)); outline-offset:1px; }
/* Portal feedback layer; copy fallback button stays with its message. */
.sfr-root .sf-feedback .sfr-note-insert-copy { flex:none; display:inline-flex; align-items:center; justify-content:center; min-height:32px; padding:2px 10px; border:1px solid var(--sf-hairline,var(--sf-border)); border-radius:8px; background:var(--sf-surface); color:var(--sf-accent); font-size:var(--sf-font-meta,15px); line-height:var(--sf-leading-meta,22px); box-shadow:none; cursor:pointer; }
.sfr-root .sf-feedback .sfr-note-insert-copy:hover { border-color:var(--sf-accent); background:var(--sfr-soft,var(--sf-bg)); }
.sfr-root.sfr-jot .sfr-note-summary-row { display:flex; align-items:flex-start; gap:8px; min-width:0; }
.sfr-root.sfr-jot .sfr-note-summary-row .sfr-note-summary { flex:1 1 auto; width:auto; min-width:0; }
.sfr-root.sfr-jot .sfr-note-summary-row button.sfr-note-insert { display:inline-flex; align-items:center; justify-content:center; flex:none; width:34px; min-width:34px; height:34px; min-height:34px; padding:0; border:1px solid var(--sf-hairline,var(--sf-border)); border-radius:8px; background:var(--sf-surface); color:var(--sf-accent); font-size:var(--sf-font-body,15px); line-height:var(--sf-leading-body,22px); box-shadow:none; cursor:pointer; }
.sfr-root.sfr-jot .sfr-note-summary-row button.sfr-note-insert:hover:not(:disabled) { border-color:var(--sf-accent); background:var(--sfr-soft,var(--sf-bg)); color:var(--sf-accent); }
.sfr-root.sfr-jot .sfr-note-summary-row button.sfr-note-insert:disabled { opacity:0.6; cursor:default; }
.sfr-root.sfr-jot .sfr-note-summary-row button.sfr-note-insert:focus-visible { outline:2px solid var(--sf-focus-ring,var(--sf-accent)); outline-offset:1px; }
`;

/** 收起一个原生 details 筛选面板并把焦点还给 summary。 */
function closeFilterDetails(event: { currentTarget: HTMLElement }): void {
  const menu = event.currentTarget.closest("details");
  if (!menu) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
}

interface ComposerLatest {
  title: string;
  body: string;
  tagText: string;
  across: boolean;
  color: RailNoteColor;
  boundNoteId: string | null;
}

function sameTags(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

function composerPatchFor(latest: ComposerLatest, projectId: string | null | undefined): RailNotePatch {
  const title = latest.title.trim() ? latest.title.trim() : derivedNoteTitle(latest.body);
  return {
    title,
    body: latest.body,
    tags: parseNoteTags(latest.tagText),
    color: latest.color,
    crossProject: latest.across && !!projectId,
  };
}

function patchEquals(a: RailNotePatch, b: RailNotePatch): boolean {
  return a.title === b.title && a.body === b.body && a.color === b.color &&
    !!a.crossProject === !!b.crossProject && sameTags(a.tags, b.tags);
}

function composerMatchesNote(note: RailNoteDto, latest: ComposerLatest, patch: RailNotePatch): boolean {
  return note.body === latest.body && note.title === patch.title &&
    sameTags(note.tags ?? [], patch.tags ?? []) &&
    normalizeNoteColor(note.color) === normalizeNoteColor(patch.color ?? null) &&
    !!note.crossProject === !!patch.crossProject;
}

/** 追加/转发的选中文本：标题非空且与正文不同时标题+换行+正文，否则正文原文；保留当前未保存草稿值。 */
function noteSelectedText(title: string, body: string): string {
  const trimmedTitle = title.trim();
  if (trimmedTitle && trimmedTitle !== body.trim()) return body.trim() ? `${trimmedTitle}\n${body}` : trimmedTitle;
  return body;
}

/** 追加反馈归 NotesPane 统一持有：同一时刻只渲染一条独立浮层，连续点击按 id 替换，旧定时随旧实例卸载清理。 */
interface InsertFeedbackState {
  readonly id: number;
  readonly noteId: string;
  readonly ok: boolean;
  readonly message: string;
  readonly copyText: string;
  readonly sessionUid: string;
}

type ShowInsertFeedback = (noteId: string, ok: boolean, message: string, copyText: string, forSessionUid: string) => void;

export function NotesPane({ store, state, quick, setQuick }: PaneProps & {
  quick: string;
  setQuick: (value: string) => void;
  busy?: boolean;
  setBusy?: (saving: boolean) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [composing, setComposing] = useState(false);
  const [reloadingBound, setReloadingBound] = useState(false);
  const reloadingBoundRef = useRef(false);
  const composingRef = useRef(false);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const sessionUidRef = useRef(state.sessionUid ?? "");
  sessionUidRef.current = state.sessionUid ?? "";
  const sessionUid = state.sessionUid ?? "";
  const meta = useComposerState(store, sessionUid);
  const boundId = meta.boundNoteId;
  const boundHook = useNoteAutosave({ noteId: boundId ?? "", store, enabled: !!boundId });
  const notes = state.notes;
  const [insertFeedback, setInsertFeedback] = useState<InsertFeedbackState | null>(null);
  const insertFeedbackSerial = useRef(0);
  const insertFeedbackRef = useRef<InsertFeedbackState | null>(null);
  insertFeedbackRef.current = insertFeedback;
  const showInsertFeedback = useCallback<ShowInsertFeedback>((noteId, ok, message, copyText, forSessionUid) => {
    // 迟到的异步结果只能写回发起它的同一会话；切会话后直接丢弃，避免旧反馈挂到新会话上。
    if (!forSessionUid || sessionUidRef.current !== forSessionUid) return;
    insertFeedbackSerial.current += 1;
    setInsertFeedback({ id: insertFeedbackSerial.current, noteId, ok, message, copyText, sessionUid: forSessionUid });
  }, []);
  const dismissInsertFeedback = useCallback((id: number): void => {
    // 旧提示的关闭回调只允许清除自己这条，绝不能误删随后出现的新消息。
    setInsertFeedback(current => current && current.id === id ? null : current);
  }, []);
  const activeInsertFeedback = insertFeedback && insertFeedback.sessionUid === sessionUid &&
    notes.items.some(item => item.noteId === insertFeedback.noteId) ? insertFeedback : null;
  useEffect(() => { setInsertFeedback(null); }, [sessionUid]);
  useEffect(() => {
    if (insertFeedback && !activeInsertFeedback) setInsertFeedback(null);
  }, [insertFeedback, activeInsertFeedback]);
  const copyInsertFeedback = async (target: InsertFeedbackState): Promise<void> => {
    const uid = sessionUidRef.current;
    if (!uid || uid !== target.sessionUid) return;
    try {
      if (typeof navigator === "undefined" || !navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(target.copyText);
      // 复制期间若出现更新的一条反馈，本次迟到的复制结果不得覆盖它。
      if (insertFeedbackRef.current?.id !== target.id || sessionUidRef.current !== uid) return;
      showInsertFeedback(target.noteId, true, "已复制便签内容到剪贴板，可手动粘贴", target.copyText, uid);
    } catch {
      if (insertFeedbackRef.current?.id !== target.id || sessionUidRef.current !== uid) return;
      showInsertFeedback(target.noteId, false, "复制未成功，请手动选中便签内容复制", target.copyText, uid);
    }
  };
  const [grouped, setGroupedState] = useState<boolean>(() => (sessionUid ? readRailUiSession(sessionUid)?.notes?.grouped ?? false : false));
  const [filter, setFilterState] = useState<string>(() => (sessionUid ? readRailUiSession(sessionUid)?.notes?.tag ?? "" : ""));
  const [search, setSearch] = useState("");
  const filterSessionRef = useRef(sessionUid);
  useEffect(() => {
    if (filterSessionRef.current === sessionUid) return;
    filterSessionRef.current = sessionUid;
    const saved = sessionUid ? readRailUiSession(sessionUid)?.notes : undefined;
    setFilterState(saved?.tag ?? "");
    setGroupedState(saved?.grouped ?? false);
  }, [sessionUid]);
  const setFilter = (next: string): void => {
    setFilterState(next);
    patchRailUiSession(sessionUid, { notes: { tag: next } }, { immediate: true });
  };
  const setGrouped = (next: boolean): void => {
    setGroupedState(next);
    patchRailUiSession(sessionUid, { notes: { grouped: next } }, { immediate: true });
  };
  const tags = Array.from(new Set(notes.items.flatMap(note => note.tags ?? []))).sort((a, b) => a.localeCompare(b, "zh"));
  const activeTag = tags.includes(filter) ? filter : "";
  const noteFilterCount = (notes.showDeleted ? 1 : 0) + (activeTag ? 1 : 0);
  const needle = search.trim().toLocaleLowerCase();
  const selected = notes.items.filter(note => (!activeTag || note.tags?.includes(activeTag)) &&
    [note.title, note.body, ...(note.tags ?? [])].some(value => value?.toLocaleLowerCase().includes(needle)));
  const groups = grouped && !activeTag ? [...tags, ""].map(tag => ({
    tag, items: selected.filter(note => tag ? note.tags?.includes(tag) : !note.tags?.length)
  })).filter(group => group.items.length) : [{ tag: activeTag, items: selected }];

  const latestRef = useRef<ComposerLatest>({
    title: meta.title, body: quick, tagText: meta.tagText, across: meta.across, color: meta.color, boundNoteId: meta.boundNoteId,
  });
  latestRef.current = {
    title: meta.title, body: quick, tagText: meta.tagText, across: meta.across, color: meta.color, boundNoteId: meta.boundNoteId,
  };

  useEffect(() => {
    if (composerOpen) textareaRef.current?.focus();
  }, [composerOpen]);

  const applyComposerChange = (partial: Partial<ComposerLatest>): void => {
    const uid = sessionUidRef.current;
    if (!uid) return;
    const next: ComposerLatest = { ...latestRef.current, ...partial };
    latestRef.current = next;
    if (partial.body !== undefined) setQuick(partial.body);
    const metaPatch: { title?: string; tagText?: string; across?: boolean; color?: RailNoteColor } = {};
    if (partial.title !== undefined) metaPatch.title = partial.title;
    if (partial.tagText !== undefined) metaPatch.tagText = partial.tagText;
    if (partial.across !== undefined) metaPatch.across = partial.across;
    if (partial.color !== undefined) metaPatch.color = partial.color;
    if (Object.keys(metaPatch).length > 0) updateComposer(store, uid, { ...metaPatch, createFailed: false });
    if (next.boundNoteId && next.body.trim()) {
      const live = store.getState().notes;
      // 冲突期间也把新输入记入草稿（store 保留 conflictIds）：随后到达的「加载最新版本」据此识别新编辑并让路，绝不覆盖新稿。
      const patch = composerPatchFor(next, store.getState().context?.projectId);
      const current = live.drafts[next.boundNoteId];
      if (!current || !patchEquals(current, patch)) store.editNoteLocal(next.boundNoteId, patch);
    }
  };

  const attemptCreate = useCallback(async (): Promise<void> => {
    const uid = sessionUidRef.current;
    if (!uid || store.getState().sessionUid !== uid) return;
    const currentMeta = getComposerSnapshot(store, uid);
    if (currentMeta.creating || currentMeta.boundNoteId) return;
    const sent: ComposerLatest = { ...latestRef.current };
    if (!sent.body.trim()) return;
    updateComposer(store, uid, { creating: true, createFailed: false });
    let note: RailNoteDto | null = null;
    try {
      note = await store.createNote({
        body: sent.body,
        tags: parseNoteTags(sent.tagText),
        crossProject: sent.across && !!store.getState().context?.projectId,
        color: sent.color,
        ...(sent.title.trim() ? { title: sent.title.trim() } : {}),
      });
    } catch {
      note = null;
    }
    const sameSession = store.getState().sessionUid === uid;
    if (!note) {
      // 失败时保留原会话的全部本地内容与草稿；迟到失败只记在原会话的状态仓，不污染当前会话。
      updateComposer(store, uid, { creating: false, createFailed: true });
      return;
    }
    const latest: ComposerLatest = { ...latestRef.current };
    const changedSinceSend = latest.body !== sent.body || latest.title !== sent.title || latest.tagText !== sent.tagText ||
      latest.across !== sent.across || latest.color !== sent.color;
    // 只创建一次：响应回来即绑定新建出的同一条便签，后续输入自动更新它而不是再新建。
    updateComposer(store, uid, { creating: false, createFailed: false, boundNoteId: note.noteId });
    if (sameSession && changedSinceSend && latest.body.trim()) {
      store.editNoteLocal(note.noteId, composerPatchFor(latest, store.getState().context?.projectId));
    }
  }, [store]);

  // 未绑定的新便签：正文非空后停输 700ms 自动创建；输入法组合、创建在途、上次失败等待手动重试时都停排。
  useEffect(() => {
    if (boundId || !composerOpen || composing || meta.creating || meta.createFailed) return;
    if (!quick.trim()) return;
    const timer = setTimeout(() => { void attemptCreate(); }, NOTE_AUTOSAVE_DELAY_MS);
    return () => clearTimeout(timer);
    // meta.title/tagText/color/across 仅用于让任何字段改动重置停顿计时。
  }, [boundId, composerOpen, composing, meta.creating, meta.createFailed, meta.title, meta.tagText, meta.across, meta.color, quick, attemptCreate]);

  // 已绑定便签：把本地内容（含切页/切会话后回来的正文与标题颜色）对账进同一条便签草稿，再交给自动保存泵。
  useEffect(() => {
    const id = boundId;
    // 已点「加载最新版本」明确放弃旧稿：请求/采用服务端版本期间暂停把旧本地值回写草稿，避免与成功重载互相撤销。
    if (!id || composing || reloadingBoundRef.current) return;
    const live = store.getState().notes;
    const note = live.items.find(item => item.noteId === id);
    if (!note || live.conflictIds.includes(id)) return;
    const latest = latestRef.current;
    if (!latest.body.trim()) return;
    const patch = composerPatchFor(latest, store.getState().context?.projectId);
    if (composerMatchesNote(note, latest, patch)) return;
    const current = live.drafts[id];
    if (current && patchEquals(current, patch)) return;
    store.editNoteLocal(id, patch);
  }, [boundId, meta.title, meta.tagText, meta.across, meta.color, quick, composing, store, notes.items, notes.drafts, notes.conflictIds]);

  const flushComposer = useCallback((manual = false): Promise<void> => {
    const uid = sessionUidRef.current;
    if (!uid || store.getState().sessionUid !== uid) return Promise.resolve();
    const currentBound = getComposerSnapshot(store, uid).boundNoteId;
    if (currentBound) return boundHook.flush(manual);
    if (composingRef.current && !manual) return Promise.resolve();
    if (getComposerSnapshot(store, uid).createFailed && !manual) return Promise.resolve();
    if (!latestRef.current.body.trim()) return Promise.resolve();
    return attemptCreate();
  }, [store, boundHook.flush, attemptCreate]);

  const flushRef = useRef(flushComposer);
  flushRef.current = flushComposer;
  useEffect(() => () => { void flushRef.current(); }, []);

  const beginComposition = (): void => {
    composingRef.current = true;
    setComposing(true);
    boundHook.beginComposition();
  };
  const endComposition = (): void => {
    composingRef.current = false;
    setComposing(false);
    boundHook.endComposition();
  };

  const collapseComposer = (): void => {
    void flushComposer();
    setComposerOpen(false);
    toggleRef.current?.focus();
  };

  const startAnother = async (): Promise<void> => {
    const uid = sessionUidRef.current;
    const current = uid ? getComposerSnapshot(store, uid).boundNoteId : null;
    if (!uid || !current || composingRef.current) return;
    // 已绑定便签的正文被清空时没有可落库内容，保留当前编辑态而不是清空/开新条。
    if (!latestRef.current.body.trim()) return;
    let live = store.getState().notes;
    if (live.conflictIds.includes(current)) return;
    if (live.drafts[current] !== undefined || live.dirtyIds.includes(current) || live.savingIds.includes(current)) {
      // 未落库不得静默丢弃：先让保存泵提交并等待在途 PATCH 落定；确认已落库才清空并开始下一条。
      await boundHook.flush(false);
      if (store.getState().notes.savingIds.includes(current)) await waitForNoteSaveSettled(store, current);
      if (store.getState().sessionUid !== uid) return;
      live = store.getState().notes;
      if (live.conflictIds.includes(current) || live.drafts[current] !== undefined || live.dirtyIds.includes(current) || live.savingIds.includes(current)) return;
      if (getComposerSnapshot(store, uid).boundNoteId !== current) return;
    }
    updateComposer(store, uid, {
      title: "", tagText: "", across: false, color: DEFAULT_NOTE_COLOR, boundNoteId: null, creating: false, createFailed: false,
    });
    latestRef.current = { title: "", body: "", tagText: "", across: false, color: DEFAULT_NOTE_COLOR, boundNoteId: null };
    setQuick("");
    composingRef.current = false;
    setComposing(false);
    textareaRef.current?.focus();
  };

  const reloadBoundConflict = async (): Promise<void> => {
    const uid = sessionUidRef.current;
    const id = boundId;
    if (!uid || !id || reloadingBoundRef.current || composingRef.current) return;
    const before: ComposerLatest = { ...latestRef.current };
    reloadingBoundRef.current = true;
    setReloadingBound(true);
    try {
      await store.reloadNotes(id);
      if (store.getState().sessionUid !== uid) return;
      const live = store.getState().notes;
      const note = live.items.find(item => item.noteId === id);
      // 只在本次加载有效成功、目标行取到、无错误/仍冲突/无草稿（含请求期间新输入）且本地字段未变时，才用服务端版本替换。
      if (!note || live.error || live.conflictIds.includes(id) || live.drafts[id] !== undefined) return;
      if (getComposerSnapshot(store, uid).boundNoteId !== id) return;
      const latest: ComposerLatest = { ...latestRef.current };
      if (latest.title !== before.title || latest.body !== before.body || latest.tagText !== before.tagText ||
        latest.across !== before.across || latest.color !== before.color || latest.boundNoteId !== id) return;
      const next: ComposerLatest = {
        title: note.title, body: note.body, tagText: (note.tags ?? []).join("，"), across: !!note.crossProject,
        color: normalizeNoteColor(note.color), boundNoteId: id,
      };
      latestRef.current = next;
      updateComposer(store, uid, {
        title: next.title, tagText: next.tagText, across: next.across, color: next.color, boundNoteId: id, createFailed: false,
      });
      setQuick(next.body);
    } finally {
      reloadingBoundRef.current = false;
      setReloadingBound(false);
    }
  };

  const boundConflict = !!boundId && notes.conflictIds.includes(boundId);
  const boundDirty = !!boundId && notes.dirtyIds.includes(boundId);
  const boundSaving = !!boundId && notes.savingIds.includes(boundId);
  const boundFailed = boundHook.failed;
  const composerStatus = meta.creating || boundSaving
    ? "保存中…"
    : boundConflict
      ? "版本冲突，请先加载最新版本"
      : (meta.createFailed || boundFailed)
        ? "保存失败，草稿已保留。"
        : boundDirty
          ? "未保存"
          : boundId
            ? "已保存到便签"
            : null;

  return (
    <FeedbackLayer>
    <div className="sfr-root sfr-jot" aria-label="便签分段">
      <style>{NOTES_COMPOSER_CSS}</style>
      <style>{NOTE_SWATCH_CSS}</style>
      <div className="sfr-note-composer-bar">
        <button type="button" ref={toggleRef} className="sfr-note-composer-toggle" data-testid="notes-composer-toggle"
          aria-expanded={composerOpen} aria-controls="sfr-note-composer" aria-label="写便签"
          title={composerOpen ? "收起便签输入" : "展开输入，继续写便签"}
          onClick={() => {
            if (composerOpen) { void flushComposer(); setComposerOpen(false); return; }
            setComposerOpen(true);
          }}>
          {composerOpen ? (
            <span className="sfr-note-composer-icon" aria-hidden="true">
              <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"><path d="M20 4c-6 0-12 5-13 12l-3 4 4-3c7-1 12-7 12-13z" /><path d="M4 20L16 8" /></svg>
            </span>
          ) : <span className="sfr-note-composer-plus" aria-hidden="true">＋</span>}
          <span>写便签</span>
        </button>
        {composerOpen && <button type="button" className="sfr-note-composer-collapse" data-testid="notes-composer-collapse"
          aria-label="收起便签输入" onClick={collapseComposer}>收起</button>}
      </div>
      {composerOpen && (
        <div id="sfr-note-composer" className="sfr-row sfr-note-quick" onBlur={event => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next)) void flushComposer();
        }}>
          <label className="sfr-note-quick-title">
            <span>标题（可选）</span>
            <input ref={titleInputRef} aria-label="新便签标题（可选）" placeholder="不填沿用正文首行" value={meta.title}
              onChange={event => applyComposerChange({ title: event.target.value })}
              onCompositionStart={beginComposition} onCompositionEnd={endComposition}
              onKeyDown={event => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.preventDefault();
                  textareaRef.current?.focus();
                }
              }} />
          </label>
          <SfTextarea ref={textareaRef} rows={2} maxAutoHeight={300} className="sfr-grow sfr-note-quick-input" aria-label="记一条便签" placeholder="写下便签内容…"
            value={quick}
            title="停止输入后自动保存，Enter 换行"
            onChange={event => applyComposerChange({ body: event.target.value })}
            onCompositionStart={beginComposition} onCompositionEnd={endComposition} />
          <div className="sfr-note-quick-color">
            <span>颜色</span>
            <NoteSwatches label="新便签颜色" value={meta.color} onChange={color => applyComposerChange({ color })} />
          </div>
          <div className="sfr-note-quick-tools">
            <details className="sfr-note-meta"><summary>标签与可见范围{meta.across ? " · 跨项目可见" : ""}</summary>
              <input aria-label="新便签标签" placeholder="多个标签用逗号分隔" value={meta.tagText}
                onChange={e => applyComposerChange({ tagText: e.target.value })}
                onCompositionStart={beginComposition} onCompositionEnd={endComposition} />
              {state.context?.projectId && <div className="sfr-note-check">
                <label className="sfr-row" title="只影响你自己看到的列表，不授权其他项目的伙伴。">
                  <input type="checkbox" checked={meta.across} onChange={e => applyComposerChange({ across: e.target.checked })} />在其他项目的便签列表中也显示这条
                </label>
                <p className="sfr-muted">只影响你自己看到的列表，不授权其他项目的伙伴。</p>
              </div>}
            </details>
          </div>
          <div className="sfr-note-quick-foot">
            <div className="sfr-note-quick-status" role="status" aria-live="polite" data-testid="notes-composer-status">
              {boundId ? (
                <>
                  {composerStatus && <span className={`sfr-note-save-state${(meta.createFailed || boundFailed || boundConflict) ? " is-error" : ""}`}>{composerStatus}</span>}
                  {boundConflict && <SfButton variant="secondary" size="sm" className="sf-btn" disabled={reloadingBound} onClick={() => void reloadBoundConflict()}>加载最新版本</SfButton>}
                  {boundFailed && !boundConflict && <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void boundHook.retry()}>重试保存</SfButton>}
                  <span className="sfr-note-quick-note">后续输入保存到同一条便签。</span>
                </>
              ) : (
                <>
                  {meta.createFailed
                    ? <span className="sfr-note-save-state is-error">保存失败，草稿已保留。</span>
                    : <span className="sfr-note-quick-hint">{meta.creating ? "正在保存…" : `停止输入后自动保存 · 正文必填，标题可选`}</span>}
                  {meta.createFailed && <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void attemptCreate()}>重试保存</SfButton>}
                </>
              )}
            </div>
            {boundId && <button type="button" className="sfr-note-composer-continue" onClick={() => void startAnother()}>继续新建</button>}
          </div>
        </div>
      )}
      <div className="sfr-note-filter-scope-wrap">
        <div className="sfr-row sfr-leaves sfr-note-scope">
          <button type="button" aria-pressed={notes.scope === "session"} onClick={() => void store.setNotesScope("session")}>当前会话</button>
          <button type="button" aria-pressed={notes.scope === "project"} onClick={() => void store.setNotesScope("project")}>项目与通用</button>
        </div>
      </div>
      <div className="sfr-row sfr-note-search">
        <div className="sfr-search-field sfr-note-search-field">
          <svg className="sfr-search-icon" width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />
          </svg>
          <input type="search" className="sfr-grow" value={search} onChange={e => setSearch(e.target.value)} aria-label="搜索提示词" placeholder="搜索提示词或标签" />
        </div>
        <details className="sfr-note-filter" onBlur={event => {
          const next = event.relatedTarget as Node | null;
          if (!next || !event.currentTarget.contains(next)) event.currentTarget.open = false;
        }} onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") { event.stopPropagation(); event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); }
        }}>
          <summary aria-label="筛选便签"><span>筛选{noteFilterCount > 0 ? ` · ${noteFilterCount}` : ""}</span><ChevronDownIcon size={14} /></summary>
          <div className="sfr-filter-options sfr-note-filter-panel">
            <label className="sfr-row sfr-note-filter-deleted"><input type="checkbox" checked={notes.showDeleted}
              onChange={event => void store.setNotesShowDeleted(event.target.checked)} />已删除</label>
            <label className="sfr-note-filter-tag">
              <span>标签</span>
              <select aria-label="筛选标签" value={activeTag} onChange={e => setFilter(e.target.value)}>
                <option value="">全部标签</option>{tags.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <button type="button" aria-pressed={grouped} onClick={() => setGrouped(!grouped)}>按标签分组</button>
            <div className="sfr-row sfr-note-filter-actions">
              <button type="button" onClick={() => { setFilter(""); setGrouped(false); if (notes.showDeleted) void store.setNotesShowDeleted(false); }}>清除筛选</button>
              <button type="button" className="sf-btn sf-btn-primary" onClick={closeFilterDetails}>完成</button>
            </div>
          </div>
        </details>
      </div>
      {notes.loading && <p className="sfr-state"><SfLoading label="正在加载便签…" variant="inline" /></p>}
      {notes.error && <p className="sfr-error" role="alert">{notes.error}</p>}
      {notes.items.length === 0 && !notes.loading && !notes.error && <div className="sfr-state sfr-blank"><Plate subject="sail" size={132} /><p>{notes.showDeleted ? "没有已删除的便签。" : "还没有便签。"}</p></div>}
      {!selected.length && notes.items.length > 0 && <div className="sfr-note-empty-action"><SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => { setFilter(""); setSearch(""); }}>没有匹配项，清除筛选</SfButton></div>}
      {groups.map(({ tag, items }) => <section className="sfr-tag-group" key={tag}>
        {grouped && <h4>{tag || "未标记"} · {items.length}</h4>}
        {items.map(note => notes.showDeleted ? (
          <article className="sfr-note" aria-label={`已删便签-${note.noteId}`} key={note.noteId}>
            <h4>{note.title || "（无标题）"}</h4>
            <p className="sfr-muted">删除时间：{formatTime(note.deletedAt)}</p>
            <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void store.restoreNote(note.noteId, note.baseRevision)}>恢复</SfButton>
          </article>
        ) : (
          <NoteCard key={note.noteId} note={note} store={store} state={state} onInsertFeedback={showInsertFeedback}
            expanded={expandedId === JSON.stringify([tag, note.noteId])} onToggle={() => setExpandedId(expandedId === JSON.stringify([tag, note.noteId]) ? null : JSON.stringify([tag, note.noteId]))} />
        ))}
      </section>)}
    </div>
    {activeInsertFeedback && (
      <Feedback
        key={activeInsertFeedback.id}
        tone={activeInsertFeedback.ok ? "ok" : "danger"}
        message={activeInsertFeedback.message}
        persistent={!activeInsertFeedback.ok}
        dismissLabel="关闭提示"
        onDismiss={() => dismissInsertFeedback(activeInsertFeedback.id)}
      >
        {!activeInsertFeedback.ok ? (
          <button type="button" className="sfr-note-insert-copy" aria-label="复制内容" title="复制便签内容到剪贴板"
            onClick={() => { void copyInsertFeedback(activeInsertFeedback); }}>
            复制内容
          </button>
        ) : undefined}
      </Feedback>
    )}
    </FeedbackLayer>
  );
}

function NoteCard({ note, store, state, expanded, onToggle, onInsertFeedback }: { note: RailNoteDto; onInsertFeedback: ShowInsertFeedback } & PaneProps & {
  expanded: boolean; onToggle: () => void;
}) {
  const draft = state.notes.drafts[note.noteId] ?? {};
  const title = draft.title ?? note.title;
  const body = draft.body ?? note.body;
  const color = normalizeNoteColor(draft.color !== undefined ? draft.color : note.color);
  const pinned = draft.pinned ?? note.pinned;
  const done = draft.done ?? note.done;
  const foreign = !!note.crossProject && note.projectId !== state.context?.projectId;
  const sameSession = note.sessionUid === state.sessionUid;
  const share = draft.shareWithBot ?? note.shareWithBot;
  const dirty = state.notes.dirtyIds.includes(note.noteId);
  const summary = (draft.body ?? note.body).replace(/\s+/g, " ").trim().slice(0, 60) || "（空便签）";
  const sourceLabel = note.sourceSessionTitle ?? (note.sessionUid === state.sessionUid ? null : note.sessionUid.slice(-6));
  const selectedText = noteSelectedText(title, body);
  // 追加 busy 归卡片；反馈统一交给 NotesPane 的独立 Feedback portal，折叠/展开不重挂反馈节点与计时器。
  const [insertBusy, setInsertBusy] = useState(false);
  const insertBusyRef = useRef(false);
  const appendToCurrentInput = async (): Promise<void> => {
    if (insertBusyRef.current) return;
    const text = selectedText;
    const requestSessionUid = state.sessionUid ?? "";
    const writer = getActiveHostDraftWriter();
    const rawHostSessionId = state.context?.hostSessionId;
    const hostSessionId = typeof rawHostSessionId === "string" ? rawHostSessionId.trim() : "";
    if (!writer) {
      onInsertFeedback(note.noteId, false, "未能追加：当前环境暂不支持写入会话输入区草稿，未发送。可点「复制内容」手动粘贴", text, requestSessionUid);
      return;
    }
    if (!hostSessionId) {
      onInsertFeedback(note.noteId, false, "未能追加：未找到当前会话的宿主标识，未发送。可点「复制内容」手动粘贴", text, requestSessionUid);
      return;
    }
    insertBusyRef.current = true;
    setInsertBusy(true);
    try {
      const outcome = await Promise.resolve(writer(hostSessionId, text));
      if (outcome && outcome.ok === true) {
        onInsertFeedback(note.noteId, true, "已追加到当前会话输入区，未发送", text, requestSessionUid);
      } else {
        const reason = outcome && typeof outcome.message === "string" && outcome.message.trim()
          ? outcome.message
          : "写入当前会话输入区草稿未成功";
        onInsertFeedback(note.noteId, false, `追加未成功（未发送）：${reason}。可点「复制内容」手动粘贴`, text, requestSessionUid);
      }
    } catch {
      onInsertFeedback(note.noteId, false, "追加未成功（写入草稿时出错，未发送）。可点「复制内容」手动粘贴", text, requestSessionUid);
    } finally {
      insertBusyRef.current = false;
      setInsertBusy(false);
    }
  };

  return (
    <article className="sfr-note" aria-label={`便签-${note.noteId}`} data-done={done} data-expanded={expanded ? "true" : "false"}
      data-note-color={color} style={{ borderLeftColor: NOTE_COLOR_HEX[color] }}>
      {!expanded && (
        <>
          <div className="sfr-note-summary-row">
            <button type="button" className="sfr-note-summary" aria-expanded={false} onClick={onToggle}>
              <span className="sfr-note-summary-main">
                <strong className="sfr-note-summary-title">{pinned && <Stamp name="star" size={15} />}{title || summary}</strong>
                {title && title.trim() !== summary && <span className="sfr-muted sfr-note-summary-sub">{summary}</span>}
              </span>
              <ChevronRightIcon size={16} style={{ color: "var(--sf-ink-3)", flex: "none" }} />
              <span className="sfr-note-summary-chips">
                {state.notes.scope === "project" && sourceLabel && <span className="sfr-chip">来源：{sourceLabel}</span>}
                {!!note.tags?.length && <span className="sfr-keywords">{note.tags.map(t => <span key={t}>#{t}</span>)}</span>}
                {note.crossProject && <span className="sfr-chip">{foreign ? "来自其他项目的便签" : "其他项目也可见"}</span>}
                {share && <span className="sfr-chip">允许伙伴参考</span>}
                {dirty && <span className="sfr-unsaved">未保存</span>}
                {state.notes.savedIds.includes(note.noteId) && <span className="sfr-muted">已保存</span>}
              </span>
            </button>
            <button type="button" className="sfr-note-insert sfr-note-insert-card" data-testid={`note-insert-input-${note.noteId}`}
              aria-label="追加到当前会话输入区" title="追加到当前会话输入区" disabled={insertBusy}
              onClick={() => { void appendToCurrentInput(); }}>
              <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M4 5h16M4 12h10M4 19h7" /><path d="M18 14l3 3-3 3" />
              </svg>
            </button>
          </div>
        </>
      )}
      {expanded && (
        <NoteEditor note={note} store={store} state={state} sameSession={sameSession} foreign={foreign} onToggle={onToggle}
          selectedText={selectedText} insertBusy={insertBusy} onAppend={appendToCurrentInput} />
      )}
    </article>
  );
}

function NoteEditor({ note, store, state, sameSession, foreign, onToggle, selectedText, insertBusy, onAppend }: {
  note: RailNoteDto; store: SidebarRailStore; state: SidebarRailState; sameSession: boolean; foreign: boolean; onToggle: () => void;
  selectedText: string; insertBusy: boolean; onAppend: () => Promise<void>;
}) {
  const [forwardOpen, setForwardOpen] = useState(false);
  const [reloadingLatest, setReloadingLatest] = useState(false);
  const reloadingLatestRef = useRef(false);
  const composingRef = useRef(false);
  const bodyRef = useRef<HTMLTextAreaElement | null>(null);
  const draft = state.notes.drafts[note.noteId] ?? {};
  const title = draft.title ?? note.title;
  const body = draft.body ?? note.body;
  const color = normalizeNoteColor(draft.color !== undefined ? draft.color : note.color);
  const pinned = draft.pinned ?? note.pinned;
  const done = draft.done ?? note.done;
  const share = draft.shareWithBot ?? note.shareWithBot;
  const crossProject = draft.crossProject ?? note.crossProject ?? false;
  const syncToLibrary = draft.syncToLibrary ?? note.syncToLibrary ?? true;
  const dirty = state.notes.dirtyIds.includes(note.noteId);
  const conflict = state.notes.conflictIds.includes(note.noteId);
  const saving = state.notes.savingIds.includes(note.noteId);
  const receipt = state.notes.sendReceipts[note.noteId];
  const controller = useNoteAutosave({
    noteId: note.noteId,
    store,
    resolvePatch: (current, latestNote) => {
      const latestBody = current.body !== undefined ? current.body : (latestNote?.body ?? note.body);
      if (current.body !== undefined && current.body.trim().length === 0) return null;
      if (current.title !== undefined && current.title.trim().length === 0) {
        if (!latestBody.trim()) return null;
        // 标题清空 = 沿用正文首行默认标题，保留服务端「标题不能为空」约束。
        return { ...current, title: derivedNoteTitle(latestBody) };
      }
      return current;
    },
  });
  const edit = (patch: RailNotePatch, immediate = false): void => {
    store.editNoteLocal(note.noteId, patch);
    if (immediate) void controller.flush();
  };
  const beginComposition = (): void => { composingRef.current = true; controller.beginComposition(); };
  const endComposition = (): void => { composingRef.current = false; controller.endComposition(); };
  const reloadLatest = async (): Promise<void> => {
    if (reloadingLatestRef.current || composingRef.current) return;
    reloadingLatestRef.current = true;
    setReloadingLatest(true);
    try { await store.reloadNotes(note.noteId); } finally {
      reloadingLatestRef.current = false;
      setReloadingLatest(false);
    }
  };
  const toggle = (patch: Partial<RailNotePatch>): void => { if (conflict) return; edit(patch, true); };
  const colorLabel = LIBRARY_SYNC_LABEL[note.librarySync ?? ""];
  const sourceLabel = note.sourceSessionTitle ?? (note.sessionUid === state.sessionUid ? null : note.sessionUid.slice(-6));
  const targetName = (uid: string): string => {
    if (uid === state.sessionUid) return state.context?.sessionTitle ?? "当前查看会话";
    if (uid === note.sessionUid) return note.sourceSessionTitle ?? "来源会话";
    return uid;
  };
  const forwardSourceLabel = title.trim() || "便签";

  return (
    <div className="sfr-note-editor"
      onBlur={event => {
        const next = event.relatedTarget as Node | null;
        if (!next || !event.currentTarget.contains(next)) void controller.flush();
      }}>
      <div className="sfr-note-editor-head">
        <div className="sfr-note-editor-title">
          <strong>编辑便签</strong>
          {pinned && <Stamp name="star" size={16} />}
          {state.notes.scope === "project" && sourceLabel && <span className="sfr-chip">来源：{sourceLabel}</span>}
          {foreign && <span className="sfr-chip">来自其他项目</span>}
        </div>
        <div className="sfr-note-editor-actions">
          {saving && <span className="sfr-muted" role="status">保存中…</span>}
          {!saving && dirty && !conflict && <span className="sfr-unsaved" role="status">未保存</span>}
          {state.notes.savedIds.includes(note.noteId) && !dirty && !conflict && <span className="sfr-muted">已保存</span>}
          <button type="button" className="sfr-note-collapse" aria-label="收起便签" onClick={() => { void controller.flush(); onToggle(); }}>收起</button>
        </div>
      </div>
      {conflict && (
        <div className="sfr-conflict">
          <p>这张便签已在别处修改，点击加载最新版本后再改</p>
          <SfButton variant="secondary" size="sm" className="sf-btn" disabled={reloadingLatest} onClick={() => void reloadLatest()}>加载最新版本</SfButton>
        </div>
      )}
      {controller.failed && !conflict && (
        <div className="sfr-note-save-error" role="alert">
          <span>保存失败，草稿已保留。</span>
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => { void controller.retry(); bodyRef.current?.focus(); }}>重试保存</SfButton>
        </div>
      )}
      <label className="sfr-note-field">
        <span>标题</span>
        <input className="sfr-grow" aria-label={`便签标题-${note.noteId}`} placeholder="标题（可选）" value={title}
          onChange={event => edit({ title: event.target.value })}
          onCompositionStart={beginComposition} onCompositionEnd={endComposition} />
      </label>
      <label className="sfr-note-field">
        <span>内容</span>
        <SfTextarea ref={bodyRef} className="sfr-note-body" aria-label={`便签正文-${note.noteId}`} placeholder="写下便签内容" value={body} rows={4} maxAutoHeight={360}
          onChange={event => edit({ body: event.target.value })}
          onCompositionStart={beginComposition} onCompositionEnd={endComposition} />
      </label>
      <label className="sfr-note-field">
        <span>标签</span>
        <input aria-label="便签标签" placeholder="用逗号分开，如：灵感，待办" value={(draft.tags ?? note.tags ?? []).join("，")}
          onChange={e => edit({ tags: e.target.value.split(/[,，]/) })}
          onCompositionStart={beginComposition} onCompositionEnd={endComposition} />
      </label>
      <div className="sfr-note-color-field">
        <span className="sfr-note-color-label">颜色</span>
        <NoteSwatches label={`便签颜色-${note.noteId}`} value={color} onChange={next => edit({ color: next }, true)} disabled={conflict} />
      </div>
      <div className="sfr-note-settings" role="group" aria-label="便签设置">
        <label className="sfr-note-check-inline">
          <input type="checkbox" checked={pinned} disabled={conflict} onChange={() => toggle({ pinned: !pinned })} />
          <span>置顶</span>
        </label>
        <label className="sfr-note-check-inline">
          <input type="checkbox" checked={done} disabled={conflict} onChange={() => toggle({ done: !done })} />
          <span>已完成</span>
        </label>
        {note.projectId && (
          <label className="sfr-note-check-inline" title="只影响你自己看到的列表，不授权其他项目的伙伴。">
            <input type="checkbox" checked={crossProject} disabled={conflict}
              onChange={e => toggle({ crossProject: e.target.checked })} />
            <span>其他项目也可见</span>
          </label>
        )}
        <label className="sfr-note-check-inline" title={sameSession ? "允许本会话伙伴参考：自动带入本会话伙伴的上下文，标记完成后不再带入。" : "允许来源会话伙伴参考：只带入该便签来源会话伙伴的上下文，" + "不带入当前查看会话；标记完成后不再带入。"}>
          <input type="checkbox" checked={share} disabled={conflict}
            onChange={() => toggle({ shareWithBot: !share })} />
          <span>{sameSession ? "允许伙伴参考" : "允许来源会话伙伴参考"}</span>
        </label>
        <label className="sfr-note-check-inline sfr-note-sync-check" title="关闭后原项目资料中的同步副本会归档，便签本身保留">
          <input type="checkbox" checked={syncToLibrary} disabled={conflict}
            onChange={() => toggle({ syncToLibrary: !syncToLibrary })} />
          <span>{foreign ? "同步到原项目资料库" : "同步到项目资料库"}</span>
        </label>
      </div>
      <p className="sfr-muted sfr-note-hint">关闭「允许伙伴参考」后，伙伴不会自动读到这条便签。</p>
      <div className="sfr-note-footer">
        <button type="button" className="sfr-note-delete" onClick={() => void store.deleteNote(note.noteId)}>删除便签</button>
        <div className="sfr-note-actions">
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => setForwardOpen(true)}>转发</SfButton>
          <button type="button" className="sfr-note-insert" data-testid={`note-insert-input-${note.noteId}`}
            aria-label="追加到当前会话输入区" title="追加到当前会话输入区" disabled={insertBusy}
            onClick={() => { void onAppend(); }}>
            <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 5h16M4 12h10M4 19h7" /><path d="M18 14l3 3-3 3" />
            </svg>
          </button>
        </div>
      </div>
      {note.lastSentStatus === "failed" && <p className="sfr-warn">发送失败（可重试）{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
      {note.lastSentStatus === "queued" && <p className="sfr-muted">已提交排队中{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
      {note.lastSentStatus === null && note.lastSentAt && <p className="sfr-muted">已发送 · {formatTime(note.lastSentAt)}</p>}
      {receipt && <p className="sfr-notice">{receipt.message}（目标：{targetName(receipt.targetSessionUid)}）</p>}
      {(colorLabel || note.librarySync) && <p className="sfr-muted sfr-note-sync-state">{colorLabel}</p>}
      <SessionForwardDialog
        open={forwardOpen}
        selectedText={selectedText}
        sourceLabel={forwardSourceLabel}
        currentHostSessionId={state.context?.hostSessionId ?? null}
        onClose={() => setForwardOpen(false)}
      />
    </div>
  );
}
