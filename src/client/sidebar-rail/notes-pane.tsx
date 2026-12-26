/** 便签 pane: note cards with local drafts, explicit save, conflict reload, deleted mode and send. */
import { useState } from "react";
import type { RailNoteColor, RailNoteDto } from "../../shared/sidebar-rail-contract.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { PaneProps } from "./tabs-inbox-materials.tsx";

export const NOTE_COLOR_LABEL: Record<RailNoteColor, string> = {
  yellow: "黄", orange: "橙", red: "红", pink: "粉", purple: "紫", blue: "蓝", green: "绿", gray: "灰",
};
export const NOTE_COLOR_HEX: Record<RailNoteColor, string> = {
  yellow: "#f2d680", orange: "#f4b26a", red: "#f1a3a3", pink: "#f1b6d0",
  purple: "#c7b6ef", blue: "#a9c8f5", green: "#a9d8b0", gray: "#c9ced3",
};
export const LIBRARY_SYNC_LABEL: Record<string, string> = {
  synced: "已进项目资料", unbound: "未绑项目，仅存在便签",
  unavailable: "资料库暂不可用", failed: "已保存到便签，但同步到项目资料未完成",
};

function formatTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function NewNoteForm({ store, onClose }: { store: SidebarRailStore; onClose: () => void }) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [color, setColor] = useState<RailNoteColor>("yellow");
  const [busy, setBusy] = useState(false);
  const save = async (): Promise<void> => {
    if (busy || !body.trim()) return;
    setBusy(true);
    try {
      const note = await store.createNote({ title: title.trim(), body, color });
      if (note) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="sfr-card" aria-label="新建便签表单">
      <input aria-label="新便签标题" placeholder="标题（可选）" value={title} onChange={event => setTitle(event.target.value)} />
      <textarea aria-label="新便签正文" placeholder="写点什么…" value={body} onChange={event => setBody(event.target.value)} />
      <select aria-label="新便签颜色" value={color} onChange={event => setColor(event.target.value as RailNoteColor)}>
        {(Object.keys(NOTE_COLOR_LABEL) as RailNoteColor[]).map(value => <option key={value} value={value}>{NOTE_COLOR_LABEL[value]}</option>)}
      </select>
      <div className="sfr-actions">
        <button type="button" disabled={!body.trim() || busy} onClick={() => void save()}>{busy ? "保存中…" : "保存新便签"}</button>
        <button type="button" disabled={busy} onClick={onClose}>取消</button>
      </div>
    </div>
  );
}

function NoteCard({ note, store, state, insertDraft }: { note: RailNoteDto } & PaneProps & { insertDraft?: (text: string) => void }) {
  const draft = state.notes.drafts[note.noteId] ?? {};
  const title = draft.title ?? note.title;
  const body = draft.body ?? note.body;
  const color = (draft.color !== undefined ? draft.color : note.color) ?? "gray";
  const pinned = draft.pinned ?? note.pinned;
  const done = draft.done ?? note.done;
  const share = draft.shareWithBot ?? note.shareWithBot;
  const dirty = state.notes.dirtyIds.includes(note.noteId);
  const conflict = state.notes.conflictIds.includes(note.noteId);
  const saving = state.notes.savingIds.includes(note.noteId);
  const receipt = state.notes.sendReceipts[note.noteId];
  const toggle = (patch: Partial<typeof draft>): void => { if (conflict) return; store.editNoteLocal(note.noteId, patch); void store.saveNote(note.noteId); };
  const colorLabel = LIBRARY_SYNC_LABEL[note.librarySync ?? ""];
  return (
    <article className="sfr-note" aria-label={`便签-${note.noteId}`} data-done={done} style={{ borderLeftColor: NOTE_COLOR_HEX[color] }}>
      {conflict && (
        <div className="sfr-conflict">
          <p>这张便签已在别处修改，点击刷新后再改</p>
          <button type="button" onClick={() => void store.reloadNotes()}>加载最新版本</button>
        </div>
      )}
      <div className="sfr-note-head">
        <input className="sfr-grow" aria-label={`便签标题-${note.noteId}`} value={title}
          onChange={event => store.editNoteLocal(note.noteId, { title: event.target.value })} />
        {state.notes.scope === "project" && (
          <span className="sfr-chip">来源会话 {note.sourceSessionTitle ?? note.sessionUid.slice(-6)}</span>
        )}
        {dirty && <span className="sfr-unsaved">未保存</span>}
        {state.notes.savedIds.includes(note.noteId) && <span className="sfr-muted">已保存</span>}
      </div>
      <textarea className="sfr-note-body" aria-label={`便签正文-${note.noteId}`} value={body} rows={3}
        onChange={event => store.editNoteLocal(note.noteId, { body: event.target.value })} />
      <div className="sfr-note-tools">
        <button type="button" onClick={() => toggle({ pinned: !pinned })}>{pinned ? "取消置顶" : "置顶"}</button>
        <button type="button" onClick={() => toggle({ done: !done })}>{done ? "取消完成" : "完成"}</button>
        <button type="button" aria-pressed={share} onClick={() => toggle({ shareWithBot: !share })}>允许伙伴参考</button>
        <span className="sfr-muted">开启后伙伴可读取（已完成的便签不再共享）</span>
        <select aria-label={`便签颜色-${note.noteId}`} value={color}
          onChange={event => toggle({ color: event.target.value as RailNoteColor })}>
          {(Object.keys(NOTE_COLOR_LABEL) as RailNoteColor[]).map(value => <option key={value} value={value}>{NOTE_COLOR_LABEL[value]}</option>)}
        </select>
        <button type="button" onClick={() => void store.sendNote(note.noteId)}>发到本会话</button>
        <button type="button" onClick={() => store.addToBasket({ kind: "note", refId: note.noteId, label: title || body.slice(0, 20) || "便签", text: body.slice(0, 4000) })}>加入引用篮</button>
        {insertDraft && <button type="button" onClick={() => insertDraft(body)}>放进输入框</button>}
        <button type="button" onClick={() => void store.deleteNote(note.noteId)}>删除</button>
      </div>
      {note.lastSentStatus === "failed" && <p className="sfr-warn">发送失败（可重试）{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
      {note.lastSentStatus === "queued" && <p className="sfr-muted">已提交排队中{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
      {note.lastSentStatus === null && note.lastSentAt && <p className="sfr-muted">已发送 · {formatTime(note.lastSentAt)}</p>}
      {receipt && <p className="sfr-notice">{receipt.message}</p>}
      {(colorLabel || note.librarySync) && <p className="sfr-muted">{colorLabel}</p>}
      <div className="sfr-actions">
        <button type="button" disabled={!dirty || conflict || saving} onClick={() => void store.saveNote(note.noteId)}>{saving ? "保存中…" : "保存"}</button>
      </div>
    </article>
  );
}

export function NotesPane({ store, state, insertDraft }: PaneProps & { insertDraft?: (text: string) => void }) {
  const [showNew, setShowNew] = useState(false);
  const notes = state.notes;
  return (
    <div className="sfr-root" aria-label="便签分段">
      <div className="sfr-row">
        <button type="button" aria-pressed={notes.scope === "session"} onClick={() => void store.setNotesScope("session")}>当前会话</button>
        <button type="button" aria-pressed={notes.scope === "project"} onClick={() => void store.setNotesScope("project")}>本项目全部</button>
        <button type="button" onClick={() => setShowNew(v => !v)}>+ 新建便签</button>
        <label className="sfr-row">
          <input type="checkbox" checked={notes.showDeleted} onChange={event => void store.setNotesShowDeleted(event.target.checked)} />
          已删除
        </label>
      </div>
      {showNew && <NewNoteForm store={store} onClose={() => setShowNew(false)} />}
      {notes.loading && <p className="sfr-state">正在加载便签…</p>}
      {notes.error && <p className="sfr-error">{notes.error}</p>}
      {notes.items.length === 0 && !notes.loading && <p className="sfr-state">{notes.showDeleted ? "没有已删除的便签。" : "还没有便签。"}</p>}
      {notes.items.map(note => notes.showDeleted ? (
        <article className="sfr-note" aria-label={`已删便签-${note.noteId}`} key={note.noteId}>
          <h4>{note.title || "（无标题）"}</h4>
          <p className="sfr-muted">删除时间：{formatTime(note.deletedAt)}</p>
          <button type="button" onClick={() => void store.restoreNote(note.noteId)}>恢复</button>
        </article>
      ) : <NoteCard key={note.noteId} note={note} store={store} state={state} insertDraft={insertDraft} />)}
    </div>
  );
}
