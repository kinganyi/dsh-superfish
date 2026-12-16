import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchSuperfish, type DecisionProposalDto, type EvolutionInboxDto, type EvolutionSignalsPageDto, type HumanSignalDto } from "../../api.ts";
import { Badge, ErrorBanner, SfGlassModal } from "../../components/Primitives.tsx";
import { MEMORY_KIND_LONG_ZH, RISK_META, SIGNAL_KIND_LABELS, labelScopeShort } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Evidence, Glyph, QuietWater, type GlyphName } from "./Shared.tsx";
import {
  SIGNALS_FILTER_DRAIN_MAX_PAGES,
  SIGNALS_PAGE_LIMIT,
  collectSignalFilterKinds,
  planSignalFilterDrain,
} from "./signalPaging.ts";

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

/**
 * Owner口径 (2026-12-16): the evolution tab and 「查看全部」 counter is the cumulative number
 * of DISTILLED signals. `signalsTotalDistilled` / `signalsTotal` come from the inbox; older hosts
 * only have `metrics.signalsDistilled`, which is the same distilled predicate.
 */
export function distilledSignalsTotal(inbox: EvolutionInboxDto | null | undefined): number {
  if (!inbox) return 0;
  const loose = inbox as { readonly signalsTotalDistilled?: unknown; readonly signalsTotal?: unknown };
  if (typeof loose.signalsTotalDistilled === "number" && Number.isFinite(loose.signalsTotalDistilled)) {
    return loose.signalsTotalDistilled;
  }
  if (typeof loose.signalsTotal === "number" && Number.isFinite(loose.signalsTotal)) {
    return loose.signalsTotal;
  }
  return inbox.metrics?.signalsDistilled ?? 0;
}

function mergeSignals(
  current: readonly HumanSignalDto[],
  incoming: readonly HumanSignalDto[],
): HumanSignalDto[] {
  const seen = new Set(current.map(signal => signal.signalId));
  const out = [...current];
  for (const signal of incoming) {
    if (!signal || typeof signal.signalId !== "string" || seen.has(signal.signalId)) continue;
    seen.add(signal.signalId);
    out.push(signal);
  }
  return out;
}

export function Signals(props: {
  inbox: EvolutionInboxDto;
  /** Bumped by EvolutionPage after every mutation/manual refresh; reloads the paged view. */
  refreshSeq?: number;
  isActive?: boolean;
}): ReactNode {
  const { inbox } = props;
  const active = props.isActive !== false;
  const signalsTotal = distilledSignalsTotal(inbox);
  const [mode, setMode] = useState<"recent" | "all">("recent");
  const [filter, setFilter] = useState<"all" | HumanSignalDto["kind"]>("all");
  const [items, setItems] = useState<readonly HumanSignalDto[]>([]);
  const [total, setTotal] = useState<number | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [drainingAll, setDrainingAll] = useState(false);
  const [drainStopped, setDrainStopped] = useState(false);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [failedAction, setFailedAction] = useState<"first" | "more">("first");
  const seqRef = useRef(0);
  const offsetRef = useRef(0);
  const busyRef = useRef(false);
  const hasMoreRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
    };
  }, []);

  const loadFirst = useCallback(async (): Promise<void> => {
    const seq = ++seqRef.current;
    busyRef.current = true;
    setLoading(true);
    setLoadingMore(false);
    setDrainingAll(false);
    setDrainStopped(false);
    hasMoreRef.current = false;
    setError(null);
    setFailedAction("first");
    try {
      const res = await fetchSuperfish<EvolutionSignalsPageDto>(
        `/evolution/signals?limit=${SIGNALS_PAGE_LIMIT}&offset=0`,
      );
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      const page = res.data;
      const pageItems = Array.isArray(page.items) ? page.items : [];
      offsetRef.current = pageItems.length;
      setItems(mergeSignals([], pageItems));
      setTotal(typeof page.total === "number" ? page.total : pageItems.length);
      hasMoreRef.current = page.hasMore === true;
      setHasMore(page.hasMore === true);
    } catch (err) {
      if (mountedRef.current && seq === seqRef.current) {
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取沉淀信号失败" });
      }
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setLoading(false);
        busyRef.current = false;
      }
    }
  }, []);

  // Entering "all" loads page 1; every parent refresh (manual refresh or post-decision reload)
  // reloads the paged view from offset 0 as long as it is on screen.
  useEffect(() => {
    if (mode !== "all" || !active) return;
    void loadFirst();
  }, [mode, active, props.refreshSeq, loadFirst]);

  const loadMore = async (): Promise<void> => {
    if (busyRef.current || loading || !hasMore) return;
    const seq = seqRef.current;
    busyRef.current = true;
    setLoadingMore(true);
    setDrainStopped(false);
    setError(null);
    setFailedAction("more");
    try {
      const offset = offsetRef.current;
      const res = await fetchSuperfish<EvolutionSignalsPageDto>(
        `/evolution/signals?limit=${SIGNALS_PAGE_LIMIT}&offset=${offset}`,
      );
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      const page = res.data;
      const pageItems = Array.isArray(page.items) ? page.items : [];
      offsetRef.current = offset + pageItems.length;
      setItems(current => mergeSignals(current, pageItems));
      if (typeof page.total === "number") setTotal(page.total);
      const more = page.hasMore === true && pageItems.length > 0;
      hasMoreRef.current = more;
      setHasMore(more);
    } catch (err) {
      if (mountedRef.current && seq === seqRef.current) {
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取沉淀信号失败" });
      }
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setLoadingMore(false);
        busyRef.current = false;
      }
    }
  };

  /**
   * Drain every remaining page (limit 100 each) so a kind filter covers ALL cumulative
   * signals rather than only the first page. Runs only in 「全部」 mode with a kind filter.
   */
  const drainAllForFilter = useCallback(async (): Promise<void> => {
    if (busyRef.current) return;
    const seq = seqRef.current;
    busyRef.current = true;
    setDrainingAll(true);
    setError(null);
    setFailedAction("more");
    try {
      let pages = 0;
      while (hasMoreRef.current && pages < SIGNALS_FILTER_DRAIN_MAX_PAGES) {
        const offset = offsetRef.current;
        const res = await fetchSuperfish<EvolutionSignalsPageDto>(
          `/evolution/signals?limit=${SIGNALS_PAGE_LIMIT}&offset=${offset}`,
        );
        if (!mountedRef.current || seq !== seqRef.current) return;
        if (!res.ok) {
          setError({ code: res.code, message: res.message });
          return;
        }
        const page = res.data;
        const pageItems = Array.isArray(page.items) ? page.items : [];
        offsetRef.current = offset + pageItems.length;
        if (pageItems.length > 0) setItems(current => mergeSignals(current, pageItems));
        if (typeof page.total === "number") setTotal(page.total);
        const more = page.hasMore === true && pageItems.length > 0;
        hasMoreRef.current = more;
        setHasMore(more);
        pages += 1;
      }
      if (hasMoreRef.current) setDrainStopped(true);
    } catch (err) {
      if (mountedRef.current && seq === seqRef.current) {
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取沉淀信号失败" });
      }
    } finally {
      if (mountedRef.current && seq === seqRef.current) {
        setDrainingAll(false);
        busyRef.current = false;
      }
    }
  }, []);

  // Selecting a kind filter while more pages exist drains the remaining pages first; a
  // failure pauses the loop (error banner retry resumes it) and the cap stops runaway drains.
  useEffect(() => {
    if (!active || mode !== "all") return;
    const plan = planSignalFilterDrain({
      mode,
      filter,
      hasMore,
      loading,
      draining: drainingAll || loadingMore,
      failed: error !== null,
      stopped: drainStopped,
    });
    if (plan.drain) void drainAllForFilter();
  }, [active, mode, filter, hasMore, loading, loadingMore, drainingAll, error, drainStopped, drainAllForFilter]);

  const chooseFilter = (kind: string): void => {
    setDrainStopped(false);
    setError(null);
    setFilter(kind === "all" ? "all" : (kind as HumanSignalDto["kind"]));
  };

  const openAll = (): void => {
    setFilter("all");
    setError(null);
    setDrainStopped(false);
    offsetRef.current = 0;
    setMode("all");
  };
  const backToRecent = (): void => {
    seqRef.current += 1;
    busyRef.current = false;
    setLoading(false);
    setLoadingMore(false);
    setDrainingAll(false);
    setDrainStopped(false);
    setError(null);
    setMode("recent");
  };

  const recent = inbox.recentSignals ?? [];
  const baseList = mode === "all" ? items : recent;
  const sources = collectSignalFilterKinds(baseList);
  const filterKinds = mode === "all" ? sources : [...new Set(baseList.map(signal => signal.kind))];
  const current = filter !== "all" && filterKinds.includes(filter) ? filter : "all";
  const signals = baseList.filter(signal => current === "all" || signal.kind === current);
  const displayTotal = mode === "all" && total !== null ? total : signalsTotal;
  return (
    <section className="ev-panel">
      <div className="ev-toolbar ev-row">
        <strong>{mode === "all" ? "全部沉淀信号" : "近期反馈"}</strong>
        <span className="ev-muted">
          累计沉淀 {displayTotal} 条信号 · 有效案例 {inbox.metrics.activeCases} 条
          {mode === "all" && items.length > 0 ? ` · 已加载 ${items.length} 条` : ""}
          {mode === "all" && current !== "all" && drainingAll ? " · 正在加载其余信号以完成筛选…" : ""}
          {mode === "all" && current !== "all" && !drainingAll && hasMore && drainStopped
            ? ` · 已自动加载 ${items.length} 条，仍有余页（可点「加载更多」继续）`
            : ""}
        </span>
        {mode === "recent" ? (
          <button type="button" className="sf-btn sf-btn-sm ev-end" onClick={openAll}>
            <Glyph name="signals" size={14} />查看全部累计沉淀 {signalsTotal} 条
          </button>
        ) : (
          <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost ev-end" onClick={backToRecent}>
            返回近期反馈
          </button>
        )}
        {filterKinds.length > 1 && (
          <div role="group" aria-label="按信号类型过滤" className="ev-row ev-end">
            {(["all", ...filterKinds] as const).map(kind => (
              <button type="button" key={kind} className="sf-chip" data-active={kind === current}
                aria-pressed={kind === current} onClick={() => chooseFilter(kind)}>
                {kind === "all" ? "全部" : SIGNAL_KIND_LABELS[kind] ?? kind}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && mode === "all" && (
        <div className="ev-signal-error">
          <ErrorBanner code={error.code} message={`读取全部沉淀信号失败：${error.message}`}
            onRetry={() => void (failedAction === "more" ? loadMore() : loadFirst())} />
        </div>
      )}
      {mode === "all" && loading ? (
        <div className="ev-loading" role="status">
          <Glyph name="signals" size={22} />正在读取全部沉淀信号…
        </div>
      ) : mode === "all" && drainingAll && signals.length === 0 ? (
        <div className="ev-loading" role="status">
          <Glyph name="signals" size={22} />正在加载全部 {displayTotal} 条信号以完成筛选（已加载 {items.length} 条）…
        </div>
      ) : signals.length ? (
        <>
        {mode === "all" && drainingAll && (
          <div className="ev-loading" role="status">
            <Glyph name="signals" size={22} />正在加载其余信号以完成筛选（已加载 {items.length} / 共 {displayTotal} 条）…
          </div>
        )}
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
        </>
      ) : mode === "all" && items.length === 0 ? (
        <QuietWater title="尚无已沉淀信号">采纳、修订、拒绝或暂缓提案后，被有效沉淀的信号会累计在这里。</QuietWater>
      ) : mode === "all" ? (
        <QuietWater title="当前筛选暂无信号">
          {hasMore
            ? "筛选尚未覆盖全部信号（加载中断或达到单次上限），请重试「加载更多」后再查看。"
            : `已加载的全部 ${items.length} 条信号中没有该类型，可切换其他类型查看。`}
        </QuietWater>
      ) : current !== "all" ? (
        <QuietWater title="近期反馈中暂无该类型信号">可切换其他类型，或点击「查看全部累计沉淀」查看历史信号。</QuietWater>
      ) : (
        <QuietWater title="尚无进化信号">采纳、修订、拒绝或暂缓提案后，这里会记录相应的反馈。</QuietWater>
      )}
      {mode === "all" && items.length > 0 && !loading && (
        <div className="ev-signal-pager">
          {hasMore ? (
            <button type="button" className="sf-btn" disabled={loadingMore || drainingAll} onClick={() => void loadMore()}>
              <BusyLabel busy={loadingMore || drainingAll} pending={drainingAll ? "加载全部中…" : "加载中…"}>{`加载更多（已加载 ${items.length} / 共 ${displayTotal} 条）`}</BusyLabel>
            </button>
          ) : (
            <span className="ev-muted">已显示全部 {displayTotal} 条已沉淀信号</span>
          )}
        </div>
      )}
    </section>
  );
}
