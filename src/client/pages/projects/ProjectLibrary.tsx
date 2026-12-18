import { useCallback, useEffect, useRef, useState } from "react";
import type { LibraryKind, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";
import { Glyph } from "../../components/Icons.tsx";
import { ErrorBanner, SfGlassModal } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { LibraryDetails } from "./LibraryDetails.tsx";
import { LibraryEditor, LibrarySearch, type LibraryEditorMode } from "./LibraryEditor.tsx";
import { libraryStyles } from "./libraryStyles.ts";
import { categories, kindOptions, matchesLibraryItem, sourceLabels, stateLabels, type LibraryState } from "./libraryView.ts";

interface ProjectLibraryProps {
  projectId: string;
  projectName: string;
  itemId?: string;
  onCredential?: (id: string) => void;
  openSession?: (sessionId: string) => void;
  onClose: () => void;
}

interface LibrarySelection {
  id?: string;
  state: LibraryState;
  detail: boolean;
}

const messages = {
  save: "已保存", accept: "已收录", ignore: "已移至已忽略", restore: "已恢复",
  archive: "已归档", link: "已关联项目", unlink: "已解除引用", share: "已更新访问权限", grant: "已更新授权会话", rotate: "已更新原凭据，保留现有项目引用", delete: "已删除凭据",
};

export function ProjectLibrary(props: ProjectLibraryProps) {
  return <SfGlassModal open title="项目资料" subtitle={props.projectName} width={960} onClose={props.onClose}>
    <LibraryBrowser {...props} />
  </SfGlassModal>;
}

/** Mounted only while the credential tab is visible. Sensitive UI never enters KeepAlive. */
export function CredentialLibrary({ itemId }: { itemId?: string }) {
  return <LibraryBrowser itemId={itemId} />;
}

function LibraryBrowser({ projectId, projectName, itemId, onCredential, openSession, onClose }: Partial<ProjectLibraryProps>) {
  const [data, setData] = useState<LibrarySnapshot>();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const mutation = useRef(false);
  const request = useRef<AbortController | null>(null);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<LibraryKind | "">("");
  const [selection, select] = useState<LibrarySelection>({ state: "active", detail: false });
  const [editor, setEditor] = useState<LibraryEditorMode | null>(null);
  const { notice, setNotice, error, setError } = useFeedback();
  const list = useRef<HTMLDivElement>(null);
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
      if (item && after !== "archive" && after !== "ignore") {
        setKind("");
        setQuery("");
        select({ id: target, state: item.state, detail: true });
      } else {
        if (!item && !after) setError({ code: "NOT_FOUND", message: "当前项目中找不到这份资料。" });
        select(prev => ({ state: prev.state, detail: false }));
      }
    }
  }, [projectId, setError]);

  useEffect(() => {
    void load(itemId);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load, itemId]);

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
      setNotice(messages[body.action]);
      await load(result.data.id, body.action);
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  };

  const items = data?.items ?? [];
  const filtered = items.filter(item => item.state === selection.state && matchesLibraryItem(item, query, kind));
  const current = filtered.find(item => item.id === selection.id) ?? filtered[0];
  const states = (["active", "pending", "archived", "ignored"] as const)
    .map(state => ({ state, count: items.filter(item => item.state === state).length }));
  const filterActive = !!query.trim() || !!kind;
  const reset = (state = selection.state) => {
    setQuery(""); setKind(""); select({ state, detail: false });
  };
  const newItem = () => setEditor({ type: "new", draft: kind ? { kind, title: "" } : undefined });
  const alert = error && <ErrorBanner {...error} onDismiss={() => setError(null)} />;
  const locked = busy || loading;
  const empty = !query && !kind && selection.state === "active" && !items.length;
  const selectedId = current?.id;

  useEffect(() => {
    const container = list.current;
    const row = container?.querySelector<HTMLElement>('[aria-current="true"]');
    if (!container || !row) return;
    const box = row.getBoundingClientRect();
    const frame = container.getBoundingClientRect();
    if (box.top < frame.top || box.bottom > frame.bottom) container.scrollTop += box.top - frame.top - frame.height / 3;
  }, [selectedId, selection.detail]);

  return <>
    <style>{libraryStyles}</style>
    {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
    {!editor && !!data && alert}
    <section className="sf-library" data-global={global} aria-label={global ? "系统凭据库" : "项目资料目录"}>
      {!data ? <div className="sfl-empty">
        {error ? <ErrorBanner inline {...error} onRetry={() => void load(itemId)} /> : <span role="status">正在读取…</span>}
      </div> : <div className="sfl-body" data-detail={selection.detail && !!current}>
        <div className="sfl-toolbar">
          <div className="sf-subtabs" role="group" aria-label="资料状态">
            {states.map(({ state, count }) => <button key={state} type="button" className="sf-subtab"
              aria-pressed={selection.state === state} data-active={selection.state === state}
              disabled={busy} onClick={() => reset(state)}>
              {stateLabels[state]}<b data-alert={state === "pending" && count > 0}>{count}</b>
            </button>)}
          </div>
          <div className="sfl-row">
            <button className="sf-btn sf-btn-ghost sf-btn-sm" type="button" title="刷新资料" aria-label="刷新资料"
              disabled={locked} onClick={() => void load()}><Glyph name="refresh" /></button>
            {!global && <button type="button" className="sf-btn sf-btn-sm" disabled={locked}
              onClick={() => setEditor({ type: "reference" })}><Glyph name="link" size={14}/>引用已有</button>}
            <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={locked} onClick={newItem}>
              <Glyph name="plus" size={15}/>{global ? "新增凭据" : "新增资料"}
            </button>
          </div>
        </div>
        <aside className="sfl-index" aria-label="目录">
          <div className="sfl-filters">
            <LibrarySearch value={query} onChange={setQuery} label={global ? "搜索名称、账号或项目" : "搜索名称、位置、环境或说明"} />
            {!global && <SfSelect<LibraryKind | ""> ariaLabel="筛选资料类型" value={kind} onChange={setKind}
              options={[{ value: "", label: "全部类型" }, ...kindOptions]} />}
            {filterActive && <div className="sfl-row">
              <small>匹配 {filtered.length} 条</small>
              <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={() => reset()}>清除筛选</button>
            </div>}
          </div>
          <div ref={list} className="sfl-items sf-pane-scroll">
            {filtered.map(item => {
              const category = categories[item.kind];
              const subtitle = global ? [item.account || item.location, item.links.length + " 个项目"].filter(Boolean).join(" · ") :
                [category.label, item.environment || (item.ref && sourceLabels[item.ref.kind]) || item.location || item.account].filter(Boolean).join(" · ");
              return <button className="sfl-entry" type="button" aria-current={item.id === selectedId} key={item.id}
                onClick={() => select({ state: selection.state, id: item.id, detail: true })}>
                <i><Glyph name={category.icon} size={17} /></i>
                <span><strong>{item.title}</strong><small>{subtitle}</small></span>
                {item.refState && item.refState !== "current" && <span className="sfl-warning">{item.refState === "changed" ? "有更新" : "缺失"}</span>}
              </button>;
            })}
            {!filtered.length && <div className="sfl-empty">
              <strong>{filterActive ? "没有匹配的记录" : "暂无" + stateLabels[selection.state] + (global ? "凭据" : "资料")}</strong>
              {empty && <small>{global ? "在这里保存密码和 API Key，再按需关联项目。" : "新增位置和账号，或引用已有文档、记忆与凭据。"}</small>}
            </div>}
          </div>
          {global && !data.supported && <small className="sfl-warning">此设备暂不支持凭据加解密。</small>}
        </aside>
        {current ? <LibraryDetails key={current.id + ":" + current.version} item={current}
          onCredential={onCredential ? id => { onClose?.(); onCredential(id); } : undefined}
          members={data.members} projects={data.projects} supported={data.supported} projectId={projectId} busy={locked}
          openSession={openSession ? id => { onClose?.(); openSession(id); } : undefined}
          back={() => select(prev => ({ ...prev, detail: false }))}
          notice={setNotice} edit={() => setEditor({ type: "edit", item: current })} submit={submit} /> :
          <div className="sfl-empty sfl-guide">
            <Glyph name={global ? "security" : "folder"} size={36} />
            <strong>{filterActive ? "换个关键词试试" : global ? "统一管理账号和密钥" : "把项目常用资料放在一起"}</strong>
            {filterActive ? <button type="button" className="sf-btn sf-btn-sm" onClick={() => reset()}>清除筛选</button> :
              <p>{global ? "一份凭据可以关联多个项目。可以授权整个项目，也可以只选几个会话。" :
                "从知识库、AI 记忆、工作区、产出和凭据库引用已有内容。会话提出的建议可在「待确认」中处理。"}</p>}
          </div>}
      </div>}
    </section>
    {editor && data && <LibraryEditor mode={editor} projectId={projectId} projectName={projectName} data={data}
      busy={busy} error={alert} cancel={() => { setEditor(null); setError(null); }} submit={submit} />}
  </>;
}
