import { Plate } from "../../atelier/Print.tsx";
import { useCallback, useEffect, useRef, useState } from "react";
import type { LibraryKind, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";
import { Glyph } from "../../components/Icons.tsx";
import { ErrorBanner } from "../../components/Primitives.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import { LibraryDetails } from "./LibraryDetails.tsx";
import { LibraryEditor, LibrarySearch, type LibraryEditorChrome, type LibraryEditorHandle, type LibraryEditorMode } from "./LibraryEditor.tsx";
import { libraryStyles } from "./libraryStyles.ts";
import { categories, isSessionNote, kindOptions, matchesLibraryItem, sourceLabels, stateLabels, type LibraryState } from "./libraryView.ts";

interface ProjectLibraryProps {
  projectId: string;
  projectName: string;
  itemId?: string;
  /** Optional width override for the dialog host (the classic ProjectLibrary defaults to 960). */
  width?: number;
  /** Alias of itemId used by LibraryManagerModal callers. */
  initialItemId?: string;
  /** Open the "new item" editor immediately when the browser mounts. */
  autoOpenNew?: boolean;
  /**
   * Legacy flag kept for existing callers (LibraryManagerModal). Feedback no longer switches to
   * inline banners: a dialog owns its own FeedbackLayer through SfDialog, so every result is
   * portaled to the local floating layer instead of pushing the list/editor layout around.
   */
  inModal?: boolean;
  onCredential?: (id: string) => void;
  openSession?: (sessionId: string) => void;
  onClose: () => void;
}

/** Chrome for the single dialog that hosts list ↔ editor (S02: no nested non-portal modal). */
export interface LibraryDialogChrome {
  readonly title?: string;
  readonly width?: number | string;
  readonly className?: string;
  readonly panelClassName?: string;
  readonly onClose: () => void;
}

interface LibrarySelection {
  id?: string;
  state: LibraryState;
  detail: boolean;
}

const messages = {
  save: "已保存", accept: "已收录", ignore: "已移至已忽略", restore: "已恢复",
  archive: "已归档", link: "已关联项目", unlink: "已解除引用", share: "已更新访问权限", grant: "已更新授权会话", rotate: "已更新原凭据", delete: "已删除凭据",
};

function dialogTitleFor(mode: LibraryEditorMode | null, fallback: string): string {
  if (!mode) return fallback;
  if (mode.type === "reference") return "引用已有资料";
  if (mode.type === "edit") return mode.item.kind === "credential" ? "编辑凭据" : "编辑资料";
  if (mode.draft?.ref) return "确认引用";
  return "新增项目资料";
}

export function ProjectLibrary(props: ProjectLibraryProps) {
  const { width, ...rest } = props;
  return <LibraryBrowser {...rest} dialog={{ title: "项目资料", width: width ?? 960, onClose: props.onClose }} />;
}

/** Mounted only while the credential tab is visible. Sensitive UI never enters KeepAlive. */
export function CredentialLibrary({ itemId }: { itemId?: string }) {
  return <LibraryBrowser itemId={itemId} />;
}

export function LibraryBrowser({ projectId, projectName, itemId, initialItemId, autoOpenNew, onCredential, openSession, onClose, dialog }: Partial<ProjectLibraryProps> & { dialog?: LibraryDialogChrome }) {
  const [data, setData] = useState<LibrarySnapshot>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const mutation = useRef(false);
  const request = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<LibraryKind | "">("");
  const [noteOnly, setNoteOnly] = useState(false);
  const [selection, select] = useState<LibrarySelection>({ state: "active", detail: false });
  const [editor, setEditor] = useState<LibraryEditorMode | null>(autoOpenNew ? { type: "new" } : null);
  const [editorChrome, setEditorChrome] = useState<LibraryEditorChrome | null>(null);
  const editorHandle = useRef<LibraryEditorHandle | null>(null);
  const { notice, setNotice, error, setError } = useFeedback();
  const list = useRef<HTMLDivElement>(null);
  const filterPop = useRef<HTMLDetailsElement>(null);
  const [popPos, setPopPos] = useState<{ top: number; right: number } | null>(null);
  const navigator = useSuperfishNavigator();
  const global = !projectId;
  const load = useCallback(async (target?: string, after?: LibraryMutation["action"]) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError(null);
    const result = await fetchSuperfish<LibrarySnapshot>("/library" +
      (projectId ? "?projectId=" + encodeURIComponent(projectId) : ""), { signal: controller.signal });
    if (controller.signal.aborted) return;
    setLoading(false);
    if (!result.ok) {
      if (after) setData(undefined); // Never present obsolete sharing state as current after a successful write.
      setError({ code: result.code, message: result.message });
      return;
    }
    setData(result.data);
    if (target) {
      const item = result.data.items.find(item => item.id === target);
      if (after === "accept") {
        // 收录后条目已离开「待确认」，保留当前状态页签并顺延到下一条待确认资料。
        select(prev => prev.state === "pending"
          ? { state: "pending", detail: prev.detail }
          : { state: item?.state ?? prev.state, id: item ? target : prev.id, detail: !!item });
      } else if (item && after !== "archive" && after !== "ignore") {
        setKind(""); setNoteOnly(false);
        setQuery("");
        select({ id: target, state: item.state, detail: true });
      } else {
        if (!item && !after) setError({ code: "NOT_FOUND", message: "当前项目中找不到这份资料。" });
        select(prev => ({ state: prev.state, detail: false }));
      }
    }
  }, [projectId, setError]);

  useEffect(() => {
    void load(initialItemId ?? itemId);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load, itemId, initialItemId]);

  const cancelEditor = useCallback(() => {
    setEditor(null);
    setEditorChrome(null);
    editorHandle.current = null;
    setError(null);
  }, [setError]);

  const submit = async (body: LibraryMutation) => {
    if (mutation.current) return;
    mutation.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await fetchSuperfish<{ saved: true; id: string }>("/library", { ...jsonRequestInit(body), timeoutMs: body.action === "rotate" ? 65000 : 35000 });
      if (!request.current) return;
      if (!result.ok) {
        setError({ code: result.code, message: result.message });
        return;
      }
      setEditor(null);
      setEditorChrome(null);
      editorHandle.current = null;
      setNotice(messages[body.action]);
      await load(result.data.id, body.action);
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  };

  const items = data?.items ?? [];
  const filtered = items.filter(item => item.state === selection.state
    && (noteOnly ? isSessionNote(item) : kind!=="note" || !isSessionNote(item)) && matchesLibraryItem(item, query, kind));
  const current = filtered.find(item => item.id === selection.id) ?? filtered[0];
  const states = (["active", "pending", "archived", "ignored"] as const)
    .map(state => ({ state, count: items.filter(item => item.state === state).length }));
  const filterActive = !!query.trim() || !!kind || noteOnly;
  const activeFilterCount = (selection.state !== "active" ? 1 : 0) + (kind || noteOnly ? 1 : 0);
  const reset = (state = selection.state) => {
    setQuery(""); setKind(""); setNoteOnly(false); select({ state, detail: false });
  };
  const newItem = () => {
    setEditorChrome(null);
    editorHandle.current = null;
    setEditor({ type: "new", draft: kind ? { kind, title: "" } : undefined });
  };
  // Operation failures stay in the floating layer until the user closes them (or retries the read).
  const alert = error && <ErrorBanner {...error} onDismiss={() => setError(null)} />;
  const locked = busy || loading;
  const selectedId = current?.id;

  useEffect(() => {
    const container = list.current;
    const row = container?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!container || !row) return;
    const box = row.getBoundingClientRect();
    const frame = container.getBoundingClientRect();
    if (box.top < frame.top || box.bottom > frame.bottom) container.scrollTop += box.top - frame.top - frame.height / 3;
  }, [selectedId, selection.detail]);

  function syncPopPos(): void {
    const summary = filterPop.current?.querySelector("summary");
    if (!summary || typeof window === "undefined") return;
    const rect = summary.getBoundingClientRect();
    setPopPos({ top: Math.max(8, Math.round(rect.bottom + 4)), right: Math.max(8, Math.round(window.innerWidth - rect.right)) });
  }

  useEffect(() => {
    if (!popPos) return;
    const update = () => syncPopPos();
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
    };
  }, [popPos]);

  function closeFilterPop(): void {
    if (filterPop.current) filterPop.current.open = false;
  }

  /** Esc / × / backdrop on the hosting dialog: close the filter popover first, then apply the editor dirty guard. */
  function requestDialogClose(): boolean {
    if (filterPop.current?.open) {
      filterPop.current.open = false;
      return false;
    }
    if (editor) {
      if (editorHandle.current?.dirty) {
        editorHandle.current.openDiscard("close");
        return false;
      }
      if (busy) return false;
    }
    return true;
  }

  const section = <>
    <style>{libraryStyles}</style>
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    {!editor && !!data && alert}
    <section className="sf-library" hidden={Boolean(dialog && editor && data)} data-global={global} aria-label={global ? "凭据库" : "项目资料目录"}>
      {!data ? <div className="sfl-empty">
        {error ? <ErrorBanner inline {...error} onRetry={() => void load(itemId)} /> : <SfLoading label="正在读取…" variant="block" />}
      </div> : <div className="sfl-body" data-detail={selection.detail && !!current}>
        <aside className="sfl-index" aria-label="目录">
          <div className="sfl-lock">
            <Plate subject={global?"vault":"trunk"} size={74}/>
            <div><strong>{"共 "+items.length+(global?" 项凭证":" 份资料")}</strong>
              <button className="sf-btn sf-btn-ghost sf-btn-sm" type="button" title="刷新资料" aria-label="刷新资料"
                disabled={locked} onClick={() => void load()}><Glyph name="refresh" /></button></div>
          </div>
          <div className="sfl-filters">
            <LibrarySearch value={query} onChange={setQuery} label={global ? "搜索名称、账号或项目" : "搜索名称、位置、环境或说明"} />
            <details ref={filterPop} className="sfl-filter-pop"
              onToggle={event => { if (event.currentTarget.open) syncPopPos(); else setPopPos(null); }}
              onBlur={event => {
                const next = event.relatedTarget as Node | null;
                if (next && !event.currentTarget.contains(next)) event.currentTarget.open = false;
              }}
              onKeyDown={event => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }}>
              <summary className="sf-btn sf-btn-sm" aria-label="筛选当前目录资料" title="筛选资料">
                筛选{activeFilterCount ? ` · ${activeFilterCount}` : ""}
              </summary>
              <div className="sfl-filter-panel" style={popPos ? { top: popPos.top, right: popPos.right } : undefined}>
                <div className="sfl-filter-group" role="group" aria-label="资料状态">
                  <strong>状态</strong>
                  <div className="sfl-chips">
                    {states.map(({ state, count }) => <button key={state} type="button" className="sf-btn sf-btn-sm" disabled={busy}
                      aria-pressed={selection.state === state}
                      onClick={() => select(prev => ({ ...prev, state, detail: false }))}>{stateLabels[state]} {count}</button>)}
                  </div>
                </div>
                {!global && <div className="sfl-filter-group" role="group" aria-label="筛选资料类型">
                  <strong>类型</strong>
                  <div className="sfl-chips">
                    <button type="button" className="sf-btn sf-btn-sm" disabled={busy} aria-pressed={!noteOnly && !kind}
                      onClick={() => { setNoteOnly(false); setKind(""); }}>全部类型</button>
                    <button type="button" className="sf-btn sf-btn-sm" disabled={busy} aria-pressed={noteOnly}
                      onClick={() => { setNoteOnly(true); setKind(""); }}>会话便签</button>
                    {kindOptions.map(option => <button key={option.value} type="button" className="sf-btn sf-btn-sm" disabled={busy}
                      aria-pressed={!noteOnly && kind === option.value}
                      onClick={() => { setNoteOnly(false); setKind(option.value); }}>{option.label}</button>)}
                  </div>
                </div>}
                <div className="sfl-row sfl-filter-actions">
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => reset()}>重置筛选</button>
                  <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" onClick={closeFilterPop}>完成（显示 {filtered.length} 条）</button>
                </div>
              </div>
            </details>
            {states.some(s=>s.state==="pending"&&s.count>0)&&selection.state!=="pending"&&<button disabled={busy} type="button" className="sfl-pending-quick sf-btn sf-btn-sm" onClick={()=>select(prev => ({ ...prev, state: "pending", detail: false }))}>待确认 {states.find(s=>s.state==="pending")?.count}</button>}
            {filterActive && <div className="sfl-row sfl-match-row">
              <small>匹配 {filtered.length} 条</small>
              <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={() => reset()}>清除筛选</button>
            </div>}
          </div>
          <div ref={list} className="sfl-items sf-pane-scroll">
            {filtered.map(item => {
              const category = categories[item.kind];
              const subtitle = global ? [item.account || item.location, item.links.length + " 个项目"].filter(Boolean).join(" · ") :
                [isSessionNote(item) ? "会话便签" : category.label, isSessionNote(item) ? "" : item.environment || (item.ref && sourceLabels[item.ref.kind]) || item.location || item.account].filter(Boolean).join(" · ");
              return <button className="sfl-entry" type="button" aria-current={item.id === selectedId} key={item.id}
                onClick={() => select({ state: selection.state, id: item.id, detail: true })}>
                <i><Glyph name={category.icon} size={17} /></i>
                <span><strong>{item.title}</strong><small>{subtitle}</small></span>
                {item.refState && item.refState !== "current" && <span className="sfl-warning">{item.refState === "changed" ? "有更新" : "缺失"}</span>}
              </button>;
            })}
            {!filtered.length && <div className="sfl-empty">
              <strong>{filterActive ? "没有匹配的记录" : "暂无" + stateLabels[selection.state] + (global ? "凭据" : "资料")}</strong>
              {filterActive && <button type="button" className="sf-btn sf-btn-sm" onClick={() => reset()}>清除筛选</button>}
            </div>}
          </div>
          {global && !data.supported && <small className="sfl-warning">此设备暂无法保存或查看凭据。</small>}
          <div className="sfl-row sfl-new">
            {!global && <button type="button" className="sf-btn sf-btn-sm" disabled={locked}
              onClick={() => { setEditorChrome(null); editorHandle.current = null; setEditor({ type: "reference" }); }}><Glyph name="link" size={14}/>引用已有</button>}
            <button data-sf-cap="proj.library.manage" type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={locked} onClick={newItem}>
              <Glyph name="plus" size={15}/>{global ? "新增凭据" : "新增资料"}
            </button>
          </div>
        </aside>
        {current ? <LibraryDetails key={current.id + ":" + current.version} item={current}
          onCredential={onCredential ? id => { onClose?.(); onCredential(id); } : undefined}
          members={data.members} projects={data.projects} supported={data.supported} projectId={projectId} busy={locked}
          openSession={openSession ? id => { onClose?.(); openSession(id); } : undefined}
          goProjectSessions={projectId ? pid => { onClose?.(); navigator.navigate({ type: "project", key: pid, view: "sessions" }); } : undefined}
          back={() => select(prev => ({ ...prev, detail: false }))}
          notice={setNotice} onError={setError} edit={() => { setEditorChrome(null); editorHandle.current = null; setEditor({ type: "edit", item: current }); }} submit={submit} /> :
          <div className="sfl-empty sfl-guide">
            <Glyph name={global ? "security" : "folder"} size={36} />
            <p>{global ? "选择左侧凭据查看详情，或新建凭据" : "选择左侧资料查看详情，或新建资料"}</p>
            <div className="sfl-row sfl-guide-actions">
              {filterActive && <button type="button" className="sf-btn sf-btn-sm" onClick={() => reset()}>清除筛选</button>}
              <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={locked} onClick={newItem}>{global ? "新建凭据" : "新建资料"}</button>
            </div>
          </div>}
      </div>}
    </section>
    {editor && data && dialog && <div className="sfl-editor-view">
      <LibraryEditor mode={editor} projectId={projectId} projectName={projectName} data={data}
        busy={busy} error={alert} cancel={cancelEditor} submit={submit}
        onChromeChange={setEditorChrome} handleRef={editorHandle}
        inlineFooter={false} showBackToList
        onDiscardClose={() => dialog.onClose()} />
    </div>}
    {editor && data && !dialog && <SfDialog layoutKind="compose" open
      title={editorChrome?.title ?? dialogTitleFor(editor, "凭据编辑")}
      width={640}
      dismissOnBackdrop={false}
      className="mem-cred-editor-dialog-host"
      panelClassName="mem-cred-editor-dialog"
      onRequestClose={requestDialogClose}
      onClose={cancelEditor}
      footer={editorChrome?.footer}
    >
      <div className="sfl-editor-view">
        <LibraryEditor mode={editor} projectId={projectId} projectName={projectName} data={data}
          busy={busy} error={alert} cancel={cancelEditor} submit={submit}
          onChromeChange={setEditorChrome} handleRef={editorHandle}
          inlineFooter={false} showBackToList={false}
          onDiscardClose={cancelEditor} />
      </div>
    </SfDialog>}
  </>;

  if (!dialog) return section;

  const dialogTitle = editor ? (editorChrome?.title ?? dialogTitleFor(editor, dialog.title ?? "项目资料")) : (dialog.title ?? "项目资料");
  const dialogClassName = ["sf-library-dialog", dialog.className ?? "", editor && data ? "sf-library-editing" : ""].filter(Boolean).join(" ");
  return <SfDialog layoutKind="workspace" open
    title={dialogTitle}
    subtitle={projectName}
    width={dialog.width ?? "min(900px, calc(100vw - 120px))"}
    panelStyle={{ height: "min(680px, calc(100dvh - 140px))", maxHeight: "min(680px, calc(100dvh - 140px))" }}
    dismissOnBackdrop={false}
    className={dialogClassName}
    panelClassName={dialog.panelClassName}
    onRequestClose={requestDialogClose}
    onClose={() => dialog.onClose()}
    footer={editor && data ? editorChrome?.footer : undefined}
  >
    {section}
  </SfDialog>;
}
