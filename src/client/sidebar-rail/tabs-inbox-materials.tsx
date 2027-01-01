/** 待办 (inbox questions & approvals) pane. Materials live in materials-workbench.tsx. */
import { useState } from "react";
import type { RailInboxQuestionItem, RailQuestionAnswer } from "../../shared/sidebar-rail-contract.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";

export interface PaneProps { store: SidebarRailStore; state: SidebarRailState }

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
      <p className="sfr-muted">提问者：{item.sourceBotName ?? "未署名伙伴"}</p>
      {item.leaderContext && <p className="sfr-muted">影响说明：{item.leaderContext}</p>}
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
        <button type="button" data-sf-cap="ticket.answer" disabled={busy} onClick={submit}>{busy ? "正在提交…" : "回答并发送"}</button>
      </div>
    </article>
  );
}

export function InboxPane({ store, state }: PaneProps) {
  const inbox = state.inbox;
  const questions = (inbox?.items ?? []).filter((item): item is RailInboxQuestionItem => item.kind === "question");
  const approvals = (inbox?.items ?? []).filter(item => item.kind === "approval");
  const failed = !!state.inboxError;
  return (
    <div className="sfr-root" aria-label="待办分段">
      <div className="sfr-row">
        <button type="button" aria-pressed={state.inboxScope === "session"} onClick={() => void store.setInboxScope("session")}>本会话</button>
        <button type="button" aria-pressed={state.inboxScope === "project"} onClick={() => void store.setInboxScope("project")}>本项目</button>
        <button type="button" onClick={() => void store.loadInbox()}>刷新待办</button>
      </div>
      {state.inboxLoading && <p className="sfr-state"><SfLoading label="正在加载待办…" variant="inline" /></p>}
      {state.inboxError && <p className="sfr-error" role="alert">待办读取失败：{state.inboxError}
        <button type="button" onClick={() => void store.loadInbox()}>重试</button></p>}
      {!failed && inbox?.notes.map((line, index) => <p className="sfr-muted" key={`${index}-${line}`}>{line}</p>)}
      {!failed && inbox !== null && inbox.items.length === 0 && !state.inboxLoading && <p className="sfr-state">现在没有等你处理的待办。</p>}
      {!failed && <section className="sfr-inbox-group" aria-label="等我回答">
        <h3>等我回答（{questions.length}）</h3>
        {questions.length === 0 && inbox !== null && <p className="sfr-muted">没有等你回答的提问。</p>}
        {questions.map(item => <QuestionCard key={item.id} item={item} store={store} state={state} />)}
      </section>}
      {!failed && <section className="sfr-inbox-group" aria-label="等我批准">
        <h3>等我批准（{approvals.length}）</h3>
        {approvals.length === 0 && inbox !== null && <p className="sfr-muted">没有等你批准的审批。</p>}
        {approvals.map(item => item.kind === "approval" && (
          <article className="sfr-card" aria-label={`审批-${item.approvalId}`} key={item.id}>
            <h4>{item.title}</h4>
            <p className="sfr-muted">申请者：{item.requestedBy}</p>
            <p className="sfr-muted">影响说明：{item.note || `${item.subjectKind} / ${item.subjectId}`}</p>
            <div className="sfr-actions">
              <button type="button" disabled={state.busyActionId === `approval:${item.approvalId}`}
                onClick={() => void store.decideApproval(item.approvalId, "approved")}>批准此单</button>
              <button type="button" disabled={state.busyActionId === `approval:${item.approvalId}`}
                onClick={() => void store.decideApproval(item.approvalId, "rejected")}>拒绝</button>
            </div>
          </article>
        ))}
      </section>}
    </div>
  );
}
