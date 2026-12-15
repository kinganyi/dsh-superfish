import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useEffect, useRef, type ReactNode } from "react";
import type { DecisionProposalDto, PendingApprovalCardDto } from "../../api.ts";
import { Badge, SfConfirmAction, SfGlassModal } from "../../components/Primitives.tsx";
import { MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH, RISK_META, labelRequestedBy, labelScopeShort } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler } from "../../utils/keyboard.ts";
import { Glyph, Evidence } from "./Shared.tsx";

interface QueueApprovalItem {
  readonly kind: "approval";
  readonly key: string;
  readonly approval: PendingApprovalCardDto;
}

interface QueueProposalItem {
  readonly kind: "proposal";
  readonly key: string;
  readonly proposal: DecisionProposalDto;
}

export type QueueItem = QueueApprovalItem | QueueProposalItem;

/** Four one-tap rejection reasons; every rejection is distilled into a counter-example case. */
const REJECT_PRESETS = [
  "不符合当前工作偏好",
  "证据不足，结论下得太满",
  "规则太笼统，落地无法执行",
  "上下文已变化，暂无必要",
] as const;

/** Number of changed code points between the proposal and the human revision (prefix/suffix diff). */
function countChangedUnits(base: string, next: string): number {
  const a = Array.from(base);
  const b = Array.from(next);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix
    && suffix < b.length - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  return Math.max(a.length - prefix - suffix, b.length - prefix - suffix);
}


export type RiskFilter = "all" | "medium" | "low";

export function DecisionList(props: {
  items: readonly QueueItem[];
  selectedKey: string | null;
  riskFilter: RiskFilter;
  setRiskFilter: (filter: RiskFilter) => void;
  onSelect: (key: string) => void;
  disabled: boolean;
}): ReactNode {
  const list = useRef<HTMLDivElement>(null);
  const index = props.items.findIndex(item => item.key === props.selectedKey);

  // Follow J/K inside the queue without scrolling the shell out from under the user.
  useEffect(() => {
    const element = list.current;
    const row = element?.querySelector<HTMLButtonElement>('[aria-current="true"]');
    if (!element || !row) return;
    const edge = element.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.bottom > edge.bottom) element.scrollTop += rect.bottom - edge.bottom;
    if (rect.top < edge.top) element.scrollTop -= edge.top - rect.top;
    if (element.contains(document.activeElement)) row.focus({ preventScroll: true });
  }, [props.selectedKey]);

  return (
    <aside className="ev-panel ev-queue" aria-label="待处理队列">
      <div className="ev-row ev-queue-top">
        <div className="ev-filters" role="group" aria-label="风险过滤">
          {(["all", "medium", "low"] as const).map(filter => (
            <button type="button" key={filter} disabled={props.disabled}
              aria-pressed={props.riskFilter === filter} onClick={() => props.setRiskFilter(filter)}>
              {filter === "all" ? "全部" : filter === "medium" ? "中风险" : "低风险"}
            </button>
          ))}
        </div>
        <span className="ev-end ev-row">
          <button type="button" className="ev-step" aria-label="上一条" title="上一条（K）"
            disabled={props.disabled || index <= 0} onClick={() => props.onSelect(props.items[index - 1]!.key)}>
            <Glyph name="back" />
          </button>
          <button type="button" className="ev-step" aria-label="下一条" title="下一条（J）"
            disabled={props.disabled || index < 0 || index >= props.items.length - 1}
            onClick={() => props.onSelect(props.items[index + 1]!.key)}>
            <Glyph name="caret" />
          </button>
        </span>
      </div>
      <div className="ev-list sf-pane-scroll" ref={list}>
        {props.items.map(item => {
          const p = item.kind === "proposal" ? item.proposal : null;
          const a = item.kind === "approval" ? item.approval : null;
          const risk = p?.riskTier ?? "high";
          const title = p?.title ?? a?.headline;
          return (
            <button type="button" className="ev-row-item" key={item.key} title={title}
              aria-current={item.key === props.selectedKey}
              disabled={props.disabled} onClick={() => props.onSelect(item.key)}>
              <span className="ev-item-meta">
                <span className="ev-item-kind"><Glyph name={p?.kind ?? "approval"} size={14} />
                  {p ? MEMORY_KIND_ZH[p.kind] ?? p.kind : "独立审批"}
                </span>
                <span className="ev-clip">{p ? labelScopeShort(p.scopeId) : labelRequestedBy(a!.requestedBy)}</span>
                <span className="ev-risk" data-risk={risk}>{RISK_META[risk]?.label.split(" · ")[0] ?? risk}</span>
              </span>
              <strong>{title}</strong>
              {p?.aiDelegation?.status === "pending" && <span className="ev-judging">AI 判断中…</span>}
              {p?.aiDelegation?.status === "failed" && <span className="ev-error-text">AI 判断失败</span>}
              {(a || p?.coldStart || p?.supersedesEntryId) && (
                <span className="ev-item-note">
                  {a ? `${a.subjectKind} · ${formatIso(a.requestedAt, "minute")}` :
                    [p?.coldStart && "冷启动", p?.supersedesEntryId && "取代旧条目"].filter(Boolean).join(" · ")}
                </span>
              )}
            </button>
          );
        })}
        {!props.items.length && <p>没有符合条件的提案。</p>}
      </div>
      <div className="ev-queue-bottom ev-row">
        <span>{index < 0 ? 0 : index + 1} / {props.items.length}</span>
        <span className="ev-end"><kbd>J</kbd> 下一条　<kbd>K</kbd> 上一条</span>
      </div>
    </aside>
  );
}

export function Approval(props: {
  approval: PendingApprovalCardDto;
  onDecision: (id: string, decision: "approved" | "rejected") => Promise<void>;
  busy: boolean;
}): ReactNode {
  const a = props.approval;
  return (
    <article className="ev-panel ev-paper">
      <div className="ev-sheet">
        <div className="ev-row">
          <Badge tone="danger"><Glyph name="approval" />高风险 · 独立确认</Badge>
          <code className="ev-end">{a.approvalId}</code>
        </div>
        <h2>{a.headline}</h2>
        <p className="ev-body">{a.note}</p>
        <dl className="ev-facts">
          <div><dt>请求方</dt><dd>{labelRequestedBy(a.requestedBy)}</dd></div>
          <div><dt>请求时间</dt><dd>{formatIso(a.requestedAt, "datetime")}</dd></div>
          <div><dt>对象类型</dt><dd>{a.subjectKind}</dd></div>
          <div><dt>对象标识</dt><dd>{a.subjectId}</dd></div>
        </dl>
        <div className="ev-warning" data-risk="high" role="alert">
          <Glyph name="approval" />
          <span>该操作只能由你逐条确认，BOT 无权代签。每次放行都会写入不可变审计记录。</span>
        </div>
      </div>
      <div className="ev-verdict">
        <button className="sf-btn sf-btn-danger" type="button" disabled={props.busy}
          onClick={() => void props.onDecision(a.approvalId, "rejected")}>驳回</button>
        <SfConfirmAction key={a.approvalId} label="逐条确认放行" confirmLabel="确认独立放行" busyLabel="放行中…"
          busy={props.busy} disabled={props.busy} onConfirm={() => props.onDecision(a.approvalId, "approved")} />
      </div>
    </article>
  );
}

export function Proposal(props: {
  proposal: DecisionProposalDto;
  locked: boolean;
  onInspect: () => void;
  onAdopt: () => void;
  onDelegate: () => void;
  admissionNote: string;
  setAdmissionNote: (text: string) => void;
  onSnooze: () => void;
  onReject: () => void;
  onEdit: () => void;
  onDiscard: () => void;
  editing: boolean;
  editTitle: string;
  editBody: string;
  setEditTitle: (text: string) => void;
  setEditBody: (text: string) => void;
}): ReactNode {
  const { proposal: p, editing, locked, editTitle, editBody } = props;
  const { proposedTitle, proposedBody } = p.storyCard;
  const delegation = p.aiDelegation;
  const pending = delegation?.status === "pending";
  const failed = delegation?.status === "failed";
  const changed = editing
    ? countChangedUnits(proposedTitle, editTitle) + countChangedUnits(proposedBody, editBody)
    : 0;
  return (
    <article className="ev-panel ev-paper">
      <div className="ev-sheet">
        <div className="ev-row ev-byline">
          <span className="ev-item-kind"><Glyph name={p.kind} />{MEMORY_KIND_LONG_ZH[p.kind] ?? p.kind}</span>
          <span>{labelScopeShort(p.scopeId)}</span>
          <time dateTime={p.proposedAt}>{formatIso(p.proposedAt, "minute")}</time>
          {p.editCount > 0 && <Badge>已修订 {p.editCount} 次</Badge>}
          <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm ev-end" onClick={props.onInspect}>
            <Glyph name="source" />查看出处 <kbd>O</kbd>
          </button>
        </div>
        {failed && (
          <div className="ev-warning" role="alert">
            <Glyph name="approval" />
            <span>AI 判断失败{delegation.error ? `（${delegation.error}）` : ""}。你可以重新授权，或自行采纳、拒绝。</span>
          </div>
        )}
        {pending && (
          <div className="ev-judging ev-row" role="status">
            <Glyph name="signals" />AI 判断中… 完成后会自动采纳或拒绝。
            <code>授权号 {delegation.authorizationId}</code>
          </div>
        )}
        {editing ? (
          <div className="ev-stack ev-edit">
            <label htmlFor="evo-edit-title">修订标题</label>
            <input id="evo-edit-title" className="sf-input" value={editTitle} disabled={locked} autoFocus
              onChange={event => props.setEditTitle(event.target.value)} />
            <label className="ev-row" htmlFor="evo-edit-body">修订正文
              <span className="ev-end ev-muted">共改动 {changed} 个字符</span>
            </label>
            <textarea id="evo-edit-body" className="sf-textarea" rows={7} value={editBody} disabled={locked}
              onChange={event => props.setEditBody(event.target.value)} />
            <details className="ev-expand">
              <summary><Glyph name="caret" size={14} />对照原稿</summary>
              <strong>{proposedTitle}</strong>
              <p className="ev-body">{proposedBody}</p>
            </details>
            <p className="ev-muted">采纳后会保留原稿与修订稿，供后续分析。</p>
          </div>
        ) : (
          <>
            <h2>{proposedTitle}</h2>
            <p className="ev-body">{proposedBody}</p>
          </>
        )}
        {!pending && (
          <details className="ev-expand ev-admission" open>
            <summary>
              <Glyph name="caret" size={14} />
              <strong>录入说明</strong>
              <span>{props.admissionNote.trim() ? "已填写，采纳时一并保存" : "选填，采纳时追加到记忆正文末尾"}</span>
            </summary>
            <label className="ev-stack" htmlFor="evo-admission-note">
              <textarea id="evo-admission-note" className="sf-textarea" aria-label="录入说明（选填）"
                rows={2} disabled={locked} value={props.admissionNote}
                placeholder="可补充适用背景、边界或用途" onChange={event => props.setAdmissionNote(event.target.value)} />
              <span className="ev-muted">直接采纳或修订后采纳时，说明会附在定稿末尾。原提案完整留档。</span>
            </label>
          </details>
        )}
        <Evidence proposal={p} />
      </div>
      <div className="ev-verdict ev-proposal-actions">
        {!editing && (
          <>
            <button className="sf-btn sf-btn-ghost ev-reject" type="button" disabled={locked} onClick={props.onReject}>
              <Glyph name="cross" />拒绝 <kbd>R</kbd>
            </button>
            <button className="sf-btn sf-btn-ghost" type="button" disabled={locked} onClick={props.onSnooze}>
              <Glyph name="snooze" />暂缓 <kbd>S</kbd>
            </button>
          </>
        )}
        <button type="button" className="sf-btn ev-end" disabled={locked}
          onClick={editing ? props.onDiscard : props.onEdit}>
          {editing ? <>放弃修改 <kbd>Esc</kbd></> : <><Glyph name="edit" />修订 <kbd>E</kbd></>}
        </button>
        {!editing && (
          <button type="button" className="sf-btn sf-btn-soft" disabled={locked} aria-haspopup="dialog"
            title="授权评审模型判断这一条提案，并自动执行采纳或拒绝" onClick={props.onDelegate}>
            <Glyph name="signals" />{pending ? "AI 判断中…" : failed ? "重新授权 AI 判断" : "授权 AI 判断"}
          </button>
        )}
        <button type="button" className="sf-btn sf-btn-primary" title="采纳（Ctrl 或 ⌘ + Enter）"
          disabled={locked || (editing && (!editBody.trim() || !editTitle.trim()))} onClick={props.onAdopt}>
          <Glyph name="check" />{editing ? "保存并采纳" : "采纳上线"} <kbd>Ctrl ↵</kbd>
        </button>
      </div>
    </article>
  );
}

/** Only the explicit confirm button may submit an owner delegation. */
export function DelegateForm(props: {
  proposal: DecisionProposalDto;
  hasNote: boolean;
  busy: boolean;
  error: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}): ReactNode {
  return (
    <SfGlassModal open title="授权 AI 判断" width={520} subtitle="本次授权仅适用于以下提案。"
      onClose={() => { if (!props.busy) props.onCancel(); }}
      footer={
        <div className="ev-row">
          <button type="button" className="sf-btn ev-end" data-dialog-focus disabled={props.busy}
            onClick={props.onCancel}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary" disabled={props.busy}
            onClick={props.onConfirm}><BusyLabel busy={props.busy} pending="授权中…">确认授权并自动执行</BusyLabel></button>
        </div>
      }>
      <div className="ev-stack ev-form ev-delegation">
        <div className="ev-item-kind"><Glyph name={props.proposal.kind} />
          {MEMORY_KIND_LONG_ZH[props.proposal.kind]} · {labelScopeShort(props.proposal.scopeId)}
        </div>
        <h3>{props.proposal.storyCard.proposedTitle}</h3>
        <div className="ev-warning">
          <Glyph name="approval" />
          <span>你在设置中指定的评审模型将决定采纳或拒绝。系统会自动执行，无需再次确认，已生效的裁决无法撤回。</span>
        </div>
        {props.hasNote && <p>AI 只评审当前提案。你填写的录入说明不会提交给 AI，也不会随此次授权保存。</p>}
        <p>确认后，系统会将本次点击记为你的授权凭据。你可在溯源中查看授权号、评审模型、结论及理由。</p>
        {props.error}
      </div>
    </SfGlassModal>
  );
}

export function RejectForm(props: {
  proposal: DecisionProposalDto;
  reason: string;
  setReason: (text: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
  busy: boolean;
  error: ReactNode;
}): ReactNode {
  return (
    <SfGlassModal open title="拒绝提案" width={520} subtitle="原因会作为反例保存，用于调整同类提醒。"
      onClose={() => { if (!props.busy) props.onCancel(); }}
      footer={
        <div className="ev-row">
          <button className="sf-btn ev-end" type="button" disabled={props.busy} onClick={props.onCancel}>取消</button>
          <button className="sf-btn sf-btn-danger" type="button" onClick={props.onSubmit}
            disabled={props.busy || !props.reason.trim()}><BusyLabel busy={props.busy} pending="提交中…">确认拒绝并记为反例</BusyLabel></button>
        </div>
      }>
      <div className="ev-stack ev-form">
        <strong>{props.proposal.title}</strong>
        <div className="ev-row" role="group" aria-label="常用理由">
          {REJECT_PRESETS.map(reason => (
            <button key={reason} className="sf-chip" type="button" data-active={reason === props.reason}
              aria-pressed={reason === props.reason} disabled={props.busy} onClick={() => props.setReason(reason)}>
              {reason}
            </button>
          ))}
        </div>
        <label htmlFor="evo-reject">拒绝理由</label>
        <input className="sf-input" id="evo-reject" data-dialog-focus value={props.reason} disabled={props.busy}
          onChange={event => props.setReason(event.target.value)} placeholder="选择上方理由，或写下自己的判断"
          onKeyDown={createEnterHandler(event => {
            if (event.metaKey || event.ctrlKey || !props.reason.trim()) return;
            props.onSubmit();
          })} />
        {props.error}
      </div>
    </SfGlassModal>
  );
}
