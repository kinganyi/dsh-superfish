import { BusyLabel } from "../../components/BusyLabel.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { fetchSuperfish, type DecisionProposalDto, type EvolutionInboxDto, type EvolutionSignalsPageDto, type HumanSignalDto } from "../../api.ts";
import { Badge, ErrorBanner } from "../../components/Primitives.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfTextarea } from "../../components/ui/index.ts";
import { MEMORY_KIND_LONG_ZH, RISK_META, SIGNAL_KIND_LABELS, labelScopeShort } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Evidence, Glyph, QuietWater, riskTierLabel, type GlyphName } from "./Shared.tsx";
import { EVOLUTION_SF_BRIDGE_VARS } from "./styles.ts";
import {
  SIGNALS_FILTER_DRAIN_MAX_PAGES,
  SIGNALS_PAGE_LIMIT,
  collectSignalFilterKinds,
  planSignalFilterDrain,
} from "./signalPaging.ts";

type ProposalKind = DecisionProposalDto["kind"];
const kinds: ProposalKind[] = ["rule", "lesson", "procedure", "preference"];

/** Panel-only surface alias; --ev-surface is defined on the .sf-evolution panel itself (opaque). */
const DIALOG_SURFACE_VAR = { "--sf-surface": "var(--ev-surface)" } as CSSProperties;

function signalKindLabel(kind: string): string {
  if (kind === "snooze") return "暂缓提醒";
  return SIGNAL_KIND_LABELS[kind] ?? "其他反馈";
}

function signalTargetLabel(kind: string): string {
  if (kind === "admission") return "进化提案";
  if (kind === "conversation") return "对话";
  return "反馈";
}

function signalActorLabel(actor: string): string {
  if (!actor || actor === "owner" || actor === "human:owner") return "我";
  return actor;
}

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
    <SfDialog layoutKind="editor" open={props.open} title="新建经验" width={660}
      panelClassName="sf-evolution sf-exp-compose-panel"
      panelStyle={DIALOG_SURFACE_VAR}
      onClose={() => { if (!props.busy) props.onClose(); }}
      footer={
        <div className="sf-exp-compose-foot">
          <button type="button" className="sf-btn sf-btn-ghost" disabled={props.busy}
            onClick={props.onClose}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary"
            disabled={!props.title.trim() || !props.body.trim() || props.busy} onClick={props.onSubmit}>
            <BusyLabel busy={props.busy} pending="提交中…">提交</BusyLabel>
          </button>
        </div>
      }>
      <div className="sf-evolution">
        <div className="sf-exp-compose ev-form" style={EVOLUTION_SF_BRIDGE_VARS}>
          <div className="sf-exp-compose-group">
            <span className="sf-exp-compose-label">经验类型</span>
            <div className="ev-kinds sf-exp-compose-kinds" role="group" aria-label="经验类型">
              {kinds.map(kind => (
                <button type="button" key={kind} className="sf-exp-compose-kind"
                  aria-pressed={props.kind === kind} disabled={props.busy}
                  onClick={() => props.setKind(kind)}>
                  <Glyph name={kind} size={18} />{MEMORY_KIND_LONG_ZH[kind]}
                </button>
              ))}
            </div>
          </div>
          <div className="sf-exp-compose-group">
            <label className="sf-exp-compose-label" htmlFor="evo-new-scope">适用领域（选填）</label>
            <input id="evo-new-scope" className="sf-input" disabled={props.busy}
              value={props.scope} onChange={event => props.setScope(event.target.value)}
              placeholder="不填则归入通用经验" />
          </div>
          <div className="sf-exp-compose-group">
            <label className="sf-exp-compose-label" htmlFor="evo-new-title">标题</label>
            <input id="evo-new-title" className="sf-input" required data-dialog-focus disabled={props.busy}
              value={props.title} onChange={event => props.setTitle(event.target.value)}
              placeholder="用一句话概括这条经验" />
          </div>
          <div className="sf-exp-compose-group">
            <label className="sf-exp-compose-label" htmlFor="evo-new-body">正文</label>
            <SfTextarea id="evo-new-body" className="sf-textarea" rows={8} maxAutoHeight={360} required disabled={props.busy}
              value={props.body} onChange={event => props.setBody(event.target.value)}
              placeholder="写清适用场景、判断依据与边界。" />
          </div>
          {props.error}
        </div>
      </div>
    </SfDialog>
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
      <QuietWater title="暂无待处理提案" actions={
        <button type="button" className="sf-btn" onClick={props.onAnalyze}>前往分析引擎</button>
      } />
    </section>
  );
  return (
    <section className="ev-panel">
      <div className="ev-toolbar ev-row">
        <strong>酝酿与暂缓</strong>
        <span className="ev-muted">每个领域最多展示 {props.inbox.maxReadyPerScope} 条待拍板提案</span>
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
                    <Badge tone={risk?.tone}>{riskTierLabel(p.riskTier)}</Badge>
                    {p.preflight?.snoozed && <Badge tone="warn">已暂缓</Badge>}
                    {p.preflight?.rateLimited && <Badge tone="warn">排队中</Badge>}
                    <time dateTime={p.proposedAt}>{formatIso(p.proposedAt, "minute")}</time>
                  </span>
                  <strong>{p.title}</strong>
                  <span>{p.preflight?.blockingReason ?? "等待后台整理"}</span>
                </span>
              </summary>
              <p className="ev-body">{p.storyCard.proposedBody}</p>
              <Evidence proposal={p} />
              <button type="button" className="sf-btn sf-btn-sm" onClick={() => props.onInspect(p)}>
                <Glyph name="source" />查看来源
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
  bookmark?: string;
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
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取反馈记录失败" });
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
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取反馈记录失败" });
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
        setError({ code: "SIGNALS_LOAD_FAILED", message: err instanceof Error ? err.message : "读取反馈记录失败" });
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

  const bookmarkRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!props.bookmark || !active) return;
    const entry = bookmarkRef.current;
    if (!entry) return;
    const details = entry.querySelector("details");
    if (details) details.open = true;
    // Let the host place initial focus inside the dialog before positioning the log.
    const frame = requestAnimationFrame(() => entry.scrollIntoView?.({block: "center"}));
    return () => cancelAnimationFrame(frame);
  }, [props.bookmark, active]);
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
        <strong>反馈记录</strong>
        <span className="ev-muted">
          共 {displayTotal} 条 · 有效案例 {inbox.metrics.activeCases} 条
          {mode === "all" && items.length > 0 ? ` · 已加载 ${items.length} 条` : ""}
          {mode === "all" && current !== "all" && drainingAll ? <>{" · "}<SfLoading variant="compact" label="正在加载其余记录…"/></> : ""}
          {mode === "all" && current !== "all" && !drainingAll && hasMore && drainStopped
            ? " · 还有未加载的记录"
            : ""}
        </span>
        {mode === "recent" ? (
          <button type="button" className="sf-btn sf-btn-sm ev-end" onClick={openAll}>
            <Glyph name="signals" size={14} />查看全部 {signalsTotal} 条
          </button>
        ) : (
          <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost ev-end" onClick={backToRecent}>
            返回近期
          </button>
        )}
        {filterKinds.length > 1 && (
          <div role="group" aria-label="按反馈类型筛选" className="ev-row ev-end">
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
          <ErrorBanner code={error.code} message={`读取反馈记录失败：${error.message}`}
            onRetry={() => void (failedAction === "more" ? loadMore() : loadFirst())} />
        </div>
      )}
      {mode === "all" && loading ? (
        <div className="ev-loading" role="status">
          <SfLoading variant="block" label="正在读取反馈记录…"/>
        </div>
      ) : mode === "all" && drainingAll && signals.length === 0 ? (
        <div className="ev-loading" role="status">
          <SfLoading variant="block" label={`正在加载全部 ${displayTotal} 条记录（已加载 ${items.length} 条）…`}/>
        </div>
      ) : signals.length ? (
        <>
        {mode === "all" && drainingAll && (
          <div className="ev-loading" role="status">
            <SfLoading variant="inline" label={`正在加载其余记录（已加载 ${items.length} / 共 ${displayTotal} 条）…`}/>
          </div>
        )}
        <ol className="ev-log">
          {signals.map(signal => (
            <li key={signal.signalId} ref={props.bookmark === signal.signalId ? bookmarkRef : undefined}
              aria-current={props.bookmark === signal.signalId ? "true" : undefined}>
              <time dateTime={signal.createdAt} title={formatIso(signal.createdAt, "datetime")}>
                {formatIso(signal.createdAt, "short")}
              </time>
              <span className="ev-seal" data-kind={signal.kind}><Glyph name={signalIcons[signal.kind] ?? "signals"} /></span>
              <div className="ev-stack">
                <div className="ev-row">
                  <strong>{signalKindLabel(signal.kind)}</strong>
                  {signal.distilledStatus === "distilled" ? <Badge tone="ok">已整理</Badge> :
                    signal.distilledStatus === "pending" ? <Badge tone="warn">整理中</Badge> : <Badge>已跳过</Badge>}
                </div>
                <p>{signal.summary}</p>
                <details className="ev-expand">
                  <summary><Glyph name="caret" size={13} />{signalTargetLabel(signal.targetKind)}</summary>
                  <p>记录人 {signalActorLabel(signal.actor)} · {formatIso(signal.createdAt, "datetime")}</p>
                  <p>编号 {signal.signalId}</p>
                  {signal.distilledCaseId && <p>关联案例 {signal.distilledCaseId}</p>}
                </details>
              </div>
            </li>
          ))}
        </ol>
        </>
      ) : mode === "all" && items.length === 0 ? (
        <QuietWater title="暂无反馈记录" />
      ) : mode === "all" ? (
        <QuietWater title="当前筛选暂无记录">
          {hasMore
            ? "还有记录未加载，请点击「加载更多」。"
            : `已加载的 ${items.length} 条记录中没有该类型。`}
        </QuietWater>
      ) : current !== "all" ? (
        <QuietWater title="近期暂无该类型记录">可切换其他类型，或查看全部记录。</QuietWater>
      ) : (
        <QuietWater title="暂无反馈记录" />
      )}
      {mode === "all" && items.length > 0 && !loading && (
        <div className="ev-signal-pager">
          {hasMore ? (
            <button type="button" className="sf-btn" disabled={loadingMore || drainingAll} onClick={() => void loadMore()}>
              <BusyLabel busy={loadingMore || drainingAll} pending={drainingAll ? "加载全部中…" : "加载中…"}>加载更多</BusyLabel>
            </button>
          ) : (
            <span className="ev-muted">已显示全部 {displayTotal} 条记录</span>
          )}
        </div>
      )}
    </section>
  );
}
