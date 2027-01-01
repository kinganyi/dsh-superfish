import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import type { DecisionProposalDto, PendingApprovalCardDto } from "../../api.ts";
import { Badge, SfConfirmAction } from "../../components/Primitives.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { MEMORY_KIND_LONG_ZH, MEMORY_KIND_ZH, labelRequestedBy, labelScopeShort } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler } from "../../utils/keyboard.ts";
import { Glyph, Evidence, riskTierLabel } from "./Shared.tsx";
import { EVOLUTION_SF_BRIDGE_VARS } from "./styles.ts";
import { LinkedFunctionToolkit, ProposalCompare, linkedFunctionIdOf } from "./ProposalExtras.tsx";

/** Panel-only surface alias: --ev-surface is defined on .sf-evolution panel itself (opaque). */
const DIALOG_SURFACE_VAR = { "--sf-surface": "var(--ev-surface)" } as CSSProperties;

const APPROVAL_SUBJECT_LABELS: Readonly<Record<string, string>> = {
  executor_outbound: "外发操作",
  function: "职能",
};

function approvalSubjectLabel(kind: string): string {
  return APPROVAL_SUBJECT_LABELS[kind] ?? "高风险操作";
}

function requesterLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "未知";
  if (trimmed === "owner" || trimmed === "human" || trimmed === "human:owner") return "我";
  return labelRequestedBy(raw);
}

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


export type RiskFilter = "all" | "high" | "medium" | "low";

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
          {(["all", "high", "medium", "low"] as const).map(filter => (
            <button type="button" key={filter} disabled={props.disabled}
              aria-pressed={props.riskFilter === filter} onClick={() => props.setRiskFilter(filter)}>
              {filter === "all" ? "全部" : filter === "high" ? "高风险" : filter === "medium" ? "中风险" : "低风险"}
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
                  {p ? MEMORY_KIND_ZH[p.kind] ?? p.kind : "高风险审批"}
                </span>
                <span className="ev-clip">{p ? labelScopeShort(p.scopeId) : requesterLabel(a!.requestedBy)}</span>
                <span className="ev-risk" data-risk={risk}>{riskTierLabel(risk)}</span>
              </span>
              <strong>{title}</strong>
              {p?.aiDelegation?.status === "pending" && <span className="ev-judging">AI 判断中…</span>}
              {p?.aiDelegation?.status === "failed" && <span className="ev-error-text">AI 判断失败</span>}
              {(a || p?.coldStart || p?.supersedesEntryId) && (
                <span className="ev-item-note">
                  {a ? `${approvalSubjectLabel(a.subjectKind)} · ${formatIso(a.requestedAt, "minute")}` :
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
        <div className="ev-sheet-body">
          <div className="ev-row">
            <Badge tone="danger"><Glyph name="approval" />高风险 · 需人工确认</Badge>
          </div>
          <h2>{a.headline}</h2>
          <p className="ev-body">{a.note}</p>
          <dl className="ev-facts">
            <div><dt>请求方</dt><dd>{requesterLabel(a.requestedBy)}</dd></div>
            <div><dt>请求时间</dt><dd>{formatIso(a.requestedAt, "datetime")}</dd></div>
            <div><dt>操作类型</dt><dd>{approvalSubjectLabel(a.subjectKind)}</dd></div>
          </dl>
          <div className="ev-warning" data-risk="high" role="alert">
            <Glyph name="approval" />
            <span>高风险操作需本人确认</span>
          </div>
          <details className="ev-expand">
            <summary><Glyph name="caret" size={13} />技术详情</summary>
            <p>审批编号 {a.approvalId}</p>
            <p>对象编号 {a.subjectId}</p>
          </details>
        </div>
      </div>
      <div className="ev-verdict">
        <button className="sf-btn sf-btn-danger" type="button" disabled={props.busy}
          onClick={() => void props.onDecision(a.approvalId, "rejected")}>驳回</button>
        <SfConfirmAction key={a.approvalId} label="批准放行" confirmLabel="确认批准" busyLabel="放行中…"
          busy={props.busy} disabled={props.busy} onConfirm={() => props.onDecision(a.approvalId, "approved")} />
      </div>
    </article>
  );
}

export function Proposal(props: {
  proposal: DecisionProposalDto;
  locked: boolean;
  /** 「暂缓与核对中」桶里的提案：只提供真实恢复预检，不显示采纳/拒绝。 */
  readonly brewing?: boolean;
  readonly onPreflight?: () => void;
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
  const { proposal: p, editing, locked, editTitle, editBody, brewing = false } = props;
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
        <div className="ev-sheet-body">
          <div className="ev-row ev-byline">
            <span className="ev-item-kind"><Glyph name={p.kind} />{MEMORY_KIND_LONG_ZH[p.kind] ?? p.kind}</span>
            <span>{labelScopeShort(p.scopeId)}</span>
            <time dateTime={p.proposedAt}>{formatIso(p.proposedAt, "minute")}</time>
            {p.editCount > 0 && <Badge>已修订 {p.editCount} 次</Badge>}
            <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm ev-end" onClick={props.onInspect}>
              <Glyph name="source" />查看来源 <kbd>O</kbd>
            </button>
          </div>
          {failed && (
            <div className="ev-warning" role="alert">
              <Glyph name="approval" />
              <span>AI 判断失败{delegation.error ? `：${delegation.error}` : ""}，可重新授权或自行处理</span>
            </div>
          )}
          {pending && (
            <div className="ev-judging ev-row" role="status">
              <Glyph name="signals" />AI 判断中，完成后自动处理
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
            </div>
          ) : (
            <>
              <h2 data-testid="sf-growth-title">{proposedTitle}</h2>
              <p className="ev-body">{proposedBody}</p>
            </>
          )}
          <ProposalCompare proposal={p} />
          {!pending && !brewing && (
            <details className="ev-expand ev-admission" open>
              <summary>
                <Glyph name="caret" size={14} />
                <strong>录入说明</strong>
                <span>{props.admissionNote.trim() ? "已填写" : "选填"}</span>
              </summary>
              <label className="ev-stack" htmlFor="evo-admission-note">
                <textarea id="evo-admission-note" className="sf-textarea" aria-label="录入说明（选填）"
                  rows={2} disabled={locked} value={props.admissionNote}
                  placeholder="补充适用背景、边界或用途" onChange={event => props.setAdmissionNote(event.target.value)} />
              </label>
            </details>
          )}
          <Evidence proposal={p} />
          {!brewing && (
            <LinkedFunctionToolkit
              functionId={linkedFunctionIdOf(p)}
              isActive={!locked && !pending}
            />
          )}
        </div>
      </div>
      <div className="ev-verdict ev-proposal-actions">
        {brewing ? (
          <button
            data-testid="sf-growth-restore-preflight"
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={locked}
            onClick={props.onPreflight}
          >
            <Glyph name="refresh" />恢复预检
          </button>
        ) : (
          <>
        {!editing && (
          <>
            <button data-sf-cap="evo.reject" data-testid="sf-growth-reject" className="sf-btn sf-btn-ghost ev-reject" type="button" disabled={locked} onClick={props.onReject}>
              <Glyph name="cross" />拒绝 <kbd>R</kbd>
            </button>
            <button data-sf-cap="evo.snooze" data-testid="sf-growth-snooze" className="sf-btn sf-btn-ghost" type="button" disabled={locked} onClick={props.onSnooze}>
              <Glyph name="snooze" />暂缓 <kbd>S</kbd>
            </button>
          </>
        )}
        <button data-sf-cap="evo.edit_adopt" type="button" className="sf-btn ev-end" disabled={locked}
          onClick={editing ? props.onDiscard : props.onEdit}>
          {editing ? <>放弃修改 <kbd>Esc</kbd></> : <><Glyph name="edit" />修订 <kbd>E</kbd></>}
        </button>
        {!editing && (
          <button data-sf-cap="evo.delegate" type="button" className="sf-btn sf-btn-soft" disabled={locked} aria-haspopup="dialog"
            onClick={props.onDelegate}>
            <Glyph name="signals" />{pending ? "AI 判断中…" : failed ? "重新授权 AI 判断" : "授权 AI 判断"}
          </button>
        )}
        <button data-sf-cap="evo.adopt" data-testid="sf-growth-adopt" type="button" className="sf-btn sf-btn-primary" title="采纳（Ctrl 或 ⌘ + Enter）"
          disabled={locked || (editing && (!editBody.trim() || !editTitle.trim()))} onClick={props.onAdopt}>
          <Glyph name="check" />{editing ? "保存并采纳" : "采纳"} <kbd>Ctrl ↵</kbd>
        </button>
          </>
        )}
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
    <SfDialog layoutKind="confirm" open title="授权 AI 判断" width={520}
      panelClassName="sf-evolution"
      panelStyle={DIALOG_SURFACE_VAR}
      onClose={() => { if (!props.busy) props.onCancel(); }}
      footer={
        <div className="ev-row" style={{ width: "100%", justifyContent: "flex-end" }}>
          <button type="button" className="sf-btn" data-dialog-focus disabled={props.busy}
            onClick={props.onCancel}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary" disabled={props.busy}
            onClick={props.onConfirm}><BusyLabel busy={props.busy} pending="授权中…">确认授权</BusyLabel></button>
        </div>
      }>
      <div className="sf-evolution">
        <div className="ev-stack ev-form ev-delegation" style={EVOLUTION_SF_BRIDGE_VARS}>
          <div className="ev-item-kind"><Glyph name={props.proposal.kind} />
            {MEMORY_KIND_LONG_ZH[props.proposal.kind]} · {labelScopeShort(props.proposal.scopeId)}
          </div>
          <h3>{props.proposal.storyCard.proposedTitle}</h3>
          <div className="ev-warning" title="授权后由 AI 自动判断并执行采纳或拒绝，结果不可撤回">
            <Glyph name="approval" />
            <span>AI 将自动采纳或拒绝，结果不可撤回</span>
          </div>
          {props.hasNote && <p className="ev-muted">补充说明不传给 AI</p>}
          {props.error}
        </div>
      </div>
    </SfDialog>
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
    <SfDialog layoutKind="confirm" open title="拒绝提案" width={520}
      panelClassName="sf-evolution"
      panelStyle={DIALOG_SURFACE_VAR}
      onClose={() => { if (!props.busy) props.onCancel(); }}
      footer={
        <div className="ev-row" style={{ width: "100%", justifyContent: "flex-end" }}>
          <button className="sf-btn ev-end" type="button" disabled={props.busy} onClick={props.onCancel}>取消</button>
          <button className="sf-btn sf-btn-danger" type="button" onClick={props.onSubmit}
            disabled={props.busy || !props.reason.trim()}><BusyLabel busy={props.busy} pending="提交中…">确认拒绝</BusyLabel></button>
        </div>
      }>
      <div className="sf-evolution">
        <div className="ev-stack ev-form" style={EVOLUTION_SF_BRIDGE_VARS}>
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
            onChange={event => props.setReason(event.target.value)} placeholder="选择上方理由，或填写拒绝原因"
            onKeyDown={createEnterHandler(event => {
              if (event.metaKey || event.ctrlKey || !props.reason.trim()) return;
              props.onSubmit();
            })} />
          {props.error}
        </div>
      </div>
    </SfDialog>
  );
}
