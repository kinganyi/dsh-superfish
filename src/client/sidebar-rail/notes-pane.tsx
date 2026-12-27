/** 便签 pane: one-line quick add; cards are summaries until clicked; one compact editor per card. */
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
  paused: "已关闭同步（仅便签私有）",
};

function formatTime(value: string | null): string {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

export function NotesPane({ store, state, insertDraft }: PaneProps & { insertDraft?: (text: string) => void }) {
  const [quick, setQuick] = useState("");
  const [busy, setBusy] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const notes = state.notes;

  const quickSave = async (): Promise<void> => {
    if (busy || !quick.trim()) return;
    setBusy(true);
    try {
      const note = await store.createNote({ body: quick });
      if (note) setQuick("");
    } finally { setBusy(false); }
  };

  return (
    <div className="sfr-root" aria-label="便签分段">
      <div className="sfr-row sfr-note-quick">
        <input className="sfr-grow" aria-label="记一条便签" placeholder="记一条便签…" value={quick}
          onChange={event => setQuick(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void quickSave(); } }} />
        <button type="button" disabled={!quick.trim() || busy} onClick={() => void quickSave()}>保存便签</button>
      </div>
      <div className="sfr-row">
        <button type="button" aria-pressed={notes.scope === "session"} onClick={() => void store.setNotesScope("session")}>当前会话</button>
        <button type="button" aria-pressed={notes.scope === "project"} onClick={() => void store.setNotesScope("project")}>本项目全部</button>
        <label className="sfr-row"><input type="checkbox" checked={notes.showDeleted}
          onChange={event => void store.setNotesShowDeleted(event.target.checked)} />已删除</label>
      </div>
      {notes.loading && <p className="sfr-state">正在加载便签…</p>}
      {notes.error && <p className="sfr-error" role="alert">{notes.error}</p>}
      {notes.items.length === 0 && !notes.loading && !notes.error && <p className="sfr-state">{notes.showDeleted ? "没有已删除的便签。" : "还没有便签。"}</p>}
      {notes.items.map(note => notes.showDeleted ? (
        <article className="sfr-note" aria-label={`已删便签-${note.noteId}`} key={note.noteId}>
          <h4>{note.title || "（无标题）"}</h4>
          <p className="sfr-muted">删除时间：{formatTime(note.deletedAt)}</p>
          <button type="button" onClick={() => void store.restoreNote(note.noteId, note.baseRevision)}>恢复</button>
        </article>
      ) : (
        <NoteCard key={note.noteId} note={note} store={store} state={state} insertDraft={insertDraft}
          expanded={expandedId === note.noteId} onToggle={() => setExpandedId(expandedId === note.noteId ? null : note.noteId)} />
      ))}
    </div>
  );
}

function NoteCard({ note, store, state, insertDraft, expanded, onToggle }: { note: RailNoteDto } & PaneProps & {
  insertDraft?: (text: string) => void; expanded: boolean; onToggle: () => void;
}) {
  const draft = state.notes.drafts[note.noteId] ?? {};
  const title = draft.title ?? note.title;
  const body = draft.body ?? note.body;
  const color = (draft.color !== undefined ? draft.color : note.color) ?? "gray";
  const pinned = draft.pinned ?? note.pinned;
  const done = draft.done ?? note.done;
  const share = draft.shareWithBot ?? note.shareWithBot;
  const syncToLibrary = draft.syncToLibrary ?? note.syncToLibrary ?? true;
  const dirty = state.notes.dirtyIds.includes(note.noteId);
  const conflict = state.notes.conflictIds.includes(note.noteId);
  const saving = state.notes.savingIds.includes(note.noteId);
  const receipt = state.notes.sendReceipts[note.noteId];
  const toggle = (patch: Partial<typeof draft>): void => { if (conflict) return; store.editNoteLocal(note.noteId, patch); void store.saveNote(note.noteId); };
  const colorLabel = LIBRARY_SYNC_LABEL[note.librarySync ?? ""];
  const sourceLabel = note.sourceSessionTitle ?? (note.sessionUid === state.sessionUid ? null : note.sessionUid.slice(-6));
  const targetName = (uid: string): string => {
    if (uid === state.sessionUid) return state.context?.sessionTitle ?? "当前查看会话";
    if (uid === note.sessionUid) return note.sourceSessionTitle ?? "来源会话";
    return uid;
  };
  const summary = (draft.body ?? note.body).replace(/\s+/g, " ").trim().slice(0, 60) || "（空便签）";

  return (
    <article className="sfr-note" aria-label={`便签-${note.noteId}`} data-done={done} style={{ borderLeftColor: NOTE_COLOR_HEX[color] }}>
      <button type="button" className="sfr-note-summary" aria-expanded={expanded} onClick={onToggle}>
        <strong>{title || "（无标题）"}</strong>
        <span className="sfr-muted">{summary}</span>
        {state.notes.scope === "project" && sourceLabel && <span className="sfr-chip">来源：{sourceLabel}</span>}
        {share && <span className="sfr-chip">允许伙伴参考</span>}
        {dirty && <span className="sfr-unsaved">未保存</span>}
        {state.notes.savedIds.includes(note.noteId) && <span className="sfr-muted">已保存</span>}
      </button>
      {expanded && (
        <>
          {conflict && (
            <div className="sfr-conflict">
              <p>这张便签已在别处修改，点击加载最新版本后再改</p>
              <button type="button" onClick={() => void store.reloadNotes(note.noteId)}>加载最新版本</button>
            </div>
          )}
          <div className="sfr-note-head">
            <input className="sfr-grow" aria-label={`便签标题-${note.noteId}`} value={title}
              onChange={event => store.editNoteLocal(note.noteId, { title: event.target.value })} />
          </div>
          <textarea className="sfr-note-body" aria-label={`便签正文-${note.noteId}`} value={body} rows={4}
            onChange={event => store.editNoteLocal(note.noteId, { body: event.target.value })} />
          <div className="sfr-note-tools">
            <button type="button" onClick={() => toggle({ pinned: !pinned })}>{pinned ? "取消置顶" : "置顶"}</button>
            <button type="button" onClick={() => toggle({ done: !done })}>{done ? "取消完成" : "完成"}</button>
            <select aria-label={`便签颜色-${note.noteId}`} value={color}
              onChange={event => toggle({ color: event.target.value as RailNoteColor })}>
              {(Object.keys(NOTE_COLOR_LABEL) as RailNoteColor[]).map(value => <option key={value} value={value}>{NOTE_COLOR_LABEL[value]}</option>)}
            </select>
            <label className="sfr-row"><input type="checkbox" checked={share}
              onChange={() => toggle({ shareWithBot: !share })} />允许本会话伙伴参考</label>
            <label className="sfr-row"><input type="checkbox" checked={syncToLibrary}
              onChange={() => toggle({ syncToLibrary: !syncToLibrary })} />同步到项目资料库</label>
            <button type="button" onClick={() => void store.deleteNote(note.noteId)}>删除</button>
            <button type="button" disabled={!dirty || conflict || saving} onClick={() => void store.saveNote(note.noteId)}>{saving ? "保存中…" : "保存"}</button>
          </div>
          <div className="sfr-actions">
            <button type="button" onClick={() => void store.sendNote(note.noteId)}>发回来源会话</button>
            <button type="button" onClick={() => { if (state.sessionUid) void store.sendNote(note.noteId, state.sessionUid); }}>发到当前查看会话</button>
            <button type="button" onClick={() => store.addToBasket({ kind: "note", refId: note.noteId, label: title || body.slice(0, 20) || "便签", text: body.slice(0, 4000) })}>加入引用篮</button>
            {insertDraft && <button type="button" onClick={() => insertDraft(body)}>放进输入框</button>}
          </div>
          <p className="sfr-muted">「允许本会话伙伴参考」只控制是否自动带入本会话上下文；「同步到项目资料库」是另一个独立开关，关闭后便签仅存于便签（仅便签私有），项目资料检索不到，已同步的副本会归档。</p>
          {note.lastSentStatus === "failed" && <p className="sfr-warn">发送失败（可重试）{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
          {note.lastSentStatus === "queued" && <p className="sfr-muted">已提交排队中{note.lastSentAt ? ` · ${formatTime(note.lastSentAt)}` : ""}</p>}
          {note.lastSentStatus === null && note.lastSentAt && <p className="sfr-muted">已发送 · {formatTime(note.lastSentAt)}</p>}
          {receipt && <p className="sfr-notice">{receipt.message}（目标：{targetName(receipt.targetSessionUid)}）</p>}
          {(colorLabel || note.librarySync) && <p className="sfr-muted">{colorLabel}</p>}
        </>
      )}
    </article>
  );
}
