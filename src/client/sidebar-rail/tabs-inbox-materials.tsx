/** 待办 (inbox questions & approvals) and 资料 (material search) panes. */
import { useState } from "react";
import type { RailInboxQuestionItem, RailMaterialItem, RailQuestionAnswer } from "../../shared/sidebar-rail-contract.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";

export interface PaneProps { store: SidebarRailStore; state: SidebarRailState }

export const MATERIAL_KIND_LABEL: Record<string, string> = {
  credential: "凭据", machine: "机器", workspace: "工作目录", dependency: "依赖",
  document: "文档", artifact: "成果附件", service: "服务", note: "笔记",
};

function QuestionCard({ item, store, state }: { item: RailInboxQuestionItem } & PaneProps) {
  const [draft, setDraft] = useState<Record<string, { selected: string[]; custom: string }>>({});
  const busy = state.busyActionId === `question:${item.ticketId}`;
  const pick = (qid: string, label: string, multi: boolean): void => {
    setDraft(prev => {
      const cur = prev[qid] ?? { selected: [], custom: "" };
      const selected = multi
        ? (cur.selected.includes(label) ? cur.selected.filter(v => v !== label) : [...cur.selected, label])
        : [label];
      return { ...prev, [qid]: { ...cur, selected } };
    });
  };
  const submit = (): void => {
    const answers: RailQuestionAnswer[] = item.questions.map(q => ({
      id: q.id, selected: draft[q.id]?.selected ?? [],
      ...(draft[q.id]?.custom.trim() ? { custom: draft[q.id].custom.trim() } : {}),
    }));
    void store.answerQuestion(item.ticketId, answers);
  };
  return (
    <article className="sfr-card" aria-label={`提问-${item.ticketId}`}>
      <h4>{item.title || item.sourceBotName || "伙伴提问"}</h4>
      {item.sourceBotName && <p className="sfr-muted">来自：{item.sourceBotName}</p>}
      {item.leaderContext && <p className="sfr-muted">背景：{item.leaderContext}</p>}
      {item.recommendation && <p className="sfr-muted">建议：{item.recommendation}</p>}
      {item.questions.map(q => (
        <div className="sfr-question" key={q.id}>
          {q.header && <p className="sfr-muted">{q.header}</p>}
          <p>{q.question}</p>
          {q.options && q.options.length > 0 && (
            <div className="sfr-options">
              {q.options.map(option => (
                <button key={option.label} type="button" className="sfr-option"
                  aria-pressed={(draft[q.id]?.selected ?? []).includes(option.label)}
                  onClick={() => pick(q.id, option.label, Boolean(q.multiSelect))}>
                  {option.label}{option.description ? `（${option.description}）` : ""}
                </button>
              ))}
            </div>
          )}
          <input aria-label={`补充回答-${q.id}`} placeholder="补充一句回答（可选）" value={draft[q.id]?.custom ?? ""}
            onChange={event => setDraft(prev => ({ ...prev, [q.id]: { ...(prev[q.id] ?? { selected: [], custom: "" }), custom: event.target.value } }))} />
        </div>
      ))}
      <div className="sfr-actions">
        <button type="button" disabled={busy} onClick={submit}>{busy ? "正在提交…" : "回答并发送"}</button>
      </div>
    </article>
  );
}

export function InboxPane({ store, state }: PaneProps) {
  const inbox = state.inbox;
  return (
    <div className="sfr-root" aria-label="待办分段">
      <div className="sfr-row">
        <button type="button" aria-pressed={state.inboxScope === "session"} onClick={() => void store.setInboxScope("session")}>本会话</button>
        <button type="button" aria-pressed={state.inboxScope === "project"} onClick={() => void store.setInboxScope("project")}>本项目</button>
        <button type="button" onClick={() => void store.loadInbox()}>刷新待办</button>
      </div>
      {state.inboxLoading && <p className="sfr-state">正在加载待办…</p>}
      {state.inboxError && <p className="sfr-error">{state.inboxError}</p>}
      {inbox?.notes.map((line, index) => <p className="sfr-muted" key={`${index}-${line}`}>{line}</p>)}
      {inbox !== null && inbox.items.length === 0 && !state.inboxLoading && <p className="sfr-state">现在没有等你处理的待办。</p>}
      {inbox?.items.map(item => item.kind === "question"
        ? <QuestionCard key={item.id} item={item} store={store} state={state} />
        : (
          <article className="sfr-card" aria-label={`审批-${item.approvalId}`} key={item.id}>
            <h4>{item.title}</h4>
            <p className="sfr-muted">事项：{item.subjectKind} / {item.subjectId}</p>
            {item.note && <p>{item.note}</p>}
            <p className="sfr-muted">请求方：{item.requestedBy}</p>
            <div className="sfr-actions">
              <button type="button" disabled={state.busyActionId === `approval:${item.approvalId}`}
                onClick={() => void store.decideApproval(item.approvalId, "approved", "once")}>仅本次批准</button>
              <button type="button" disabled={state.busyActionId === `approval:${item.approvalId}`}
                onClick={() => void store.decideApproval(item.approvalId, "approved", "session")}>本会话内批准</button>
              <button type="button" disabled={state.busyActionId === `approval:${item.approvalId}`}
                onClick={() => void store.decideApproval(item.approvalId, "rejected")}>拒绝</button>
            </div>
          </article>
        ))}
    </div>
  );
}

function MaterialCard({ item, store, state }: { item: RailMaterialItem } & PaneProps) {
  const detail = state.materials.selectedDetail?.id === item.id ? state.materials.selectedDetail : null;
  return (
    <article className="sfr-material" aria-label={`资料-${item.id}`}>
      <div className="sfr-row">
        <h4 className="sfr-grow">{item.title}</h4>
        <span className="sfr-chip">{MATERIAL_KIND_LABEL[item.kind] ?? item.kind}</span>
      </div>
      <p className="sfr-muted">位置：{item.location || "—"}</p>
      <p>{item.notePreview}</p>
      {item.environment && <p className="sfr-muted">环境：{item.environment}</p>}
      {item.isCredential ? (
        <div className="sfr-card">
          <p className="sfr-warn">凭据不直接引用，授权后可在本会话内使用，不展示凭据明文。</p>
          <button type="button" onClick={() => void store.authorizeMaterial(item.id)}>授权本会话使用</button>
        </div>
      ) : (
        <div className="sfr-actions">
          <button type="button" onClick={() => void store.loadMaterialDetail(item.id)}>预览</button>
          <button type="button" onClick={() => store.addToBasket({ kind: "material", refId: item.id, label: item.title })}>加入引用篮</button>
        </div>
      )}
      {state.materials.detailLoading && detail === null && <p className="sfr-state">正在读取详情…</p>}
      {detail && (
        <div className="sfr-card">
          <p>{detail.preview ? detail.preview.text : detail.note}</p>
          {detail.preview?.truncated && <p className="sfr-muted">内容已截断，仅展示预览。</p>}
        </div>
      )}
    </article>
  );
}

export function MaterialsPane({ store, state }: PaneProps) {
  const [query, setQuery] = useState(state.materials.query);
  const [kind, setKind] = useState<string>(state.materials.kind);
  const submit = (): void => { void store.searchMaterials(query, kind as SidebarRailState["materials"]["kind"]); };
  return (
    <div className="sfr-root" aria-label="资料分段">
      <div className="sfr-row">
        <input aria-label="检索资料" placeholder="搜索项目资料" value={query} className="sfr-grow"
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); submit(); } }} />
        <select aria-label="资料分类" value={kind} onChange={event => setKind(event.target.value)}>
          <option value="all">全部</option>
          {Object.keys(MATERIAL_KIND_LABEL).map(value => (
            <option key={value} value={value}>{MATERIAL_KIND_LABEL[value]}</option>
          ))}
        </select>
        <button type="button" onClick={submit}>检索</button>
      </div>
      {state.materials.loading && <p className="sfr-state">正在检索资料…</p>}
      {state.materials.error && <p className="sfr-error">{state.materials.error}</p>}
      {state.materials.detailError && <p className="sfr-error">{state.materials.detailError}</p>}
      {state.materials.authorizeMessage && <p className="sfr-notice">{state.materials.authorizeMessage}</p>}
      {state.materials.items.length === 0 && !state.materials.loading && <p className="sfr-state">没有找到资料。</p>}
      {state.materials.items.map(item => <MaterialCard key={item.id} item={item} store={store} state={state} />)}
    </div>
  );
}
