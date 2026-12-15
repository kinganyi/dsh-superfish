import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useState, type ReactNode } from "react";
import type { DecisionProposalDto, EvolutionInboxDto, HumanSignalDto } from "../../api.ts";
import { Badge, SfGlassModal } from "../../components/Primitives.tsx";
import { MEMORY_KIND_LONG_ZH, RISK_META, SIGNAL_KIND_LABELS, labelScopeShort } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Evidence, Glyph, QuietWater, type GlyphName } from "./Shared.tsx";

type ProposalKind = DecisionProposalDto["kind"];
const kinds: ProposalKind[] = ["rule", "lesson", "procedure", "preference"];

export function Composer(props: {
  open: boolean;
  busy: boolean;
  error: ReactNode;
  kind: ProposalKind;
  scope: string;
  title: string;
  body: string;
  setKind: (value: ProposalKind) => void;
  setScope: (text: string) => void;
  setTitle: (text: string) => void;
  setBody: (text: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}): ReactNode {
  return (
    <SfGlassModal open={props.open} title="手动沉淀经验" width={600}
      subtitle="后台会先检查冲突并回放历史案例。通过后，仍需你采纳才会生效。"
      onClose={() => { if (!props.busy) props.onClose(); }}
      footer={
        <div className="ev-row">
          <button type="button" className="sf-btn sf-btn-ghost ev-end" disabled={props.busy}
            onClick={props.onClose}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary"
            disabled={!props.title.trim() || !props.body.trim() || props.busy} onClick={props.onSubmit}>
            <BusyLabel busy={props.busy} pending="提交中…">提交并自动预检</BusyLabel>
          </button>
        </div>
      }>
      <div className="ev-stack ev-form">
        <strong>经验类型</strong>
        <div className="ev-kinds" role="group" aria-label="经验类型">
          {kinds.map(kind => (
            <button type="button" key={kind} aria-pressed={props.kind === kind} disabled={props.busy}
              onClick={() => props.setKind(kind)}>
              <Glyph name={kind} size={18} />{MEMORY_KIND_LONG_ZH[kind]}
            </button>
          ))}
        </div>
        <label htmlFor="evo-new-scope">适用领域 <span className="ev-muted">选填</span></label>
        <input id="evo-new-scope" className="sf-input" disabled={props.busy}
          value={props.scope} onChange={event => props.setScope(event.target.value)}
          placeholder="留空归入通用经验，或填写前端交付等领域" />
        <label htmlFor="evo-new-title">标题</label>
        <input id="evo-new-title" className="sf-input" required data-dialog-focus disabled={props.busy}
          value={props.title} onChange={event => props.setTitle(event.target.value)}
          placeholder="用一句话概括经验" />
        <label htmlFor="evo-new-body">正文</label>
        <textarea id="evo-new-body" className="sf-textarea" rows={6} required disabled={props.busy}
          value={props.body} onChange={event => props.setBody(event.target.value)}
          placeholder="写清适用场景、判断依据与边界。" />
        {props.error}
      </div>
    </SfGlassModal>
  );
}

export function Brewing(props: {
  inbox: EvolutionInboxDto;
  busyId: string | null;
  onInspect: (p: DecisionProposalDto) => void;
  onPreflight: (p: DecisionProposalDto) => void;
  onAnalyze: () => void;
}): ReactNode {
  const [snoozedOnly, setSnoozedOnly] = useState(false);
  const list = props.inbox.brewing;
  const pending = list.filter(item => item.preflight?.snoozed);
  const rows = snoozedOnly && pending.length ? pending : list;
  if (!list.length) return (
    <section className="ev-panel">
      <QuietWater title="暂时没有酝酿中的提案" actions={
        <button type="button" className="sf-btn" onClick={props.onAnalyze}>前往分析引擎</button>
      }>暂缓的经验、待检查的提案和排队中的提案都能在这里找到。</QuietWater>
    </section>
  );
  return (
    <section className="ev-panel">
      <div className="ev-toolbar ev-row">
        <strong>预检队列</strong>
        <span className="ev-muted">每个领域最多同时呈批 {props.inbox.maxReadyPerScope} 条。重新预检可将符合条件的提案送回「待我拍板」。</span>
        {pending.length > 0 && (
          <button type="button" className="sf-chip ev-end" aria-pressed={snoozedOnly}
            data-active={snoozedOnly} onClick={() => setSnoozedOnly(!snoozedOnly)}>只看暂缓 · {pending.length}</button>
        )}
      </div>
      {rows.map(p => {
        const risk = RISK_META[p.riskTier];
        return (
          <article className="ev-brewing" key={p.proposalId}>
            <details className="ev-expand">
              <summary>
                <Glyph name="caret" />
                <span className="ev-stack">
                  <span className="ev-row">
                    <span className="ev-item-kind"><Glyph name={p.kind} />{MEMORY_KIND_LONG_ZH[p.kind]}</span>
                    <span>{labelScopeShort(p.scopeId)}</span>
                    <Badge tone={risk?.tone}>{risk?.label ?? p.riskTier}</Badge>
                    {p.preflight?.snoozed && <Badge tone="warn">已暂缓</Badge>}
                    {p.preflight?.rateLimited && <Badge tone="warn">限流排队</Badge>}
                    <time dateTime={p.proposedAt}>{formatIso(p.proposedAt, "minute")}</time>
                  </span>
                  <strong>{p.title}</strong>
                  <span>{p.preflight?.blockingReason ?? "等待后台整理"}</span>
                </span>
              </summary>
              <p className="ev-body">{p.storyCard.proposedBody}</p>
              <Evidence proposal={p} />
              <button type="button" className="sf-btn sf-btn-sm" onClick={() => props.onInspect(p)}>
                <Glyph name="source" />查看出处
              </button>
            </details>
            <button type="button" className="sf-btn ev-end" disabled={props.busyId !== null}
              onClick={() => props.onPreflight(p)}>
              <BusyLabel busy={props.busyId === p.proposalId} pending="预检中…">重新预检</BusyLabel>
            </button>
          </article>
        );
      })}
    </section>
  );
}

const signalIcons: Record<HumanSignalDto["kind"], GlyphName> = {
  edit_diff: "edit",
  reject_reason: "cross",
  snooze: "snooze",
  case_tag: "tag",
  outcome_ack: "check",
};

export function Signals({ inbox }: { inbox: EvolutionInboxDto }): ReactNode {
  const [filter, setFilter] = useState<"all" | HumanSignalDto["kind"]>("all");
  const sources = [...new Set(inbox.recentSignals.map(signal => signal.kind))];
  const current = filter !== "all" && sources.includes(filter) ? filter : "all";
  const signals = inbox.recentSignals.filter(signal => current === "all" || signal.kind === current);
  return (
    <section className="ev-panel">
      <div className="ev-toolbar ev-row">
        <strong>近期反馈</strong>
        <span className="ev-muted">累计沉淀 {inbox.metrics.signalsDistilled} 条信号 · 有效案例 {inbox.metrics.activeCases} 条</span>
        {sources.length > 1 && (
          <div role="group" aria-label="按信号类型过滤" className="ev-row ev-end">
            {(["all", ...sources] as const).map(kind => (
              <button type="button" key={kind} className="sf-chip" data-active={kind === current}
                aria-pressed={kind === current} onClick={() => setFilter(kind)}>
                {kind === "all" ? "全部" : SIGNAL_KIND_LABELS[kind] ?? kind}
              </button>
            ))}
          </div>
        )}
      </div>
      {signals.length ? (
        <ol className="ev-log">
          {signals.map(signal => (
            <li key={signal.signalId}>
              <time dateTime={signal.createdAt} title={formatIso(signal.createdAt, "datetime")}>
                {formatIso(signal.createdAt, "short")}
              </time>
              <span className="ev-seal" data-kind={signal.kind}><Glyph name={signalIcons[signal.kind] ?? "signals"} /></span>
              <div className="ev-stack">
                <div className="ev-row">
                  <strong>{SIGNAL_KIND_LABELS[signal.kind] ?? signal.kind}</strong>
                  {signal.distilledStatus === "distilled" ? <Badge tone="ok">已沉淀</Badge> :
                    signal.distilledStatus === "pending" ? <Badge tone="warn">沉淀中</Badge> : <Badge>已跳过</Badge>}
                </div>
                <p>{signal.summary}</p>
                <details className="ev-expand">
                  <summary><Glyph name="caret" size={13} />{signal.targetKind} · {signal.targetId}</summary>
                  <p>记录人 {signal.actor} · {formatIso(signal.createdAt, "datetime")}</p>
                  <p>信号 <code>{signal.signalId}</code></p>
                  {signal.distilledCaseId && <p>关联案例 <code>{signal.distilledCaseId}</code></p>}
                </details>
              </div>
            </li>
          ))}
        </ol>
      ) : <QuietWater title="尚无进化信号">采纳、修订、拒绝或暂缓提案后，这里会记录相应的反馈。</QuietWater>}
    </section>
  );
}
