import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CompanionThreadSummaryStatus } from "../../domain/companion-thread-summary.ts";
import { SfGlassModal } from "../components/Primitives.tsx";
import { localTime } from "./client.ts";
import {
  fetchThreadSummarySnapshot,
  refreshThreadSummary,
  threadSummaryErrorMessage,
  threadSummaryStaleReasonText,
  THREAD_SUMMARY_EMPTY_TEXT,
  THREAD_SUMMARY_HISTORY_LIMIT,
  THREAD_SUMMARY_MODEL_NOTICE,
  type ThreadSummarySnapshotDto,
  type ThreadSummaryViewDto,
} from "./thread-summary-client.ts";
import { threadSummaryStyles } from "./thread-summary-styles.ts";

const STATUS_LABEL: Readonly<Record<CompanionThreadSummaryStatus, string>> = {
  active: "生效中",
  retired: "已退役",
  stale: "已过期",
};

function summaryTime(iso: string): string {
  return localTime(iso) || "时间未知";
}

/**
 * Reduce a POST-refresh summary to the owner-facing display fields only. Anything else that may
 * ride along on the raw domain row (for example internal identifiers) is dropped on purpose.
 */
function viewFromRaw(raw: unknown, threadId: string): ThreadSummaryViewDto | null {
  if (typeof raw !== "object" || raw === null) return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || typeof row.text !== "string") return null;
  const status: CompanionThreadSummaryStatus =
    row.status === "active" || row.status === "retired" || row.status === "stale" ? row.status : "active";
  const seq = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  return {
    id: row.id,
    threadId: typeof row.threadId === "string" ? row.threadId : threadId,
    version: seq(row.version),
    coveredStartSeq: seq(row.coveredStartSeq),
    coveredEndSeq: seq(row.coveredEndSeq),
    sourceMessageIds: Array.isArray(row.sourceMessageIds)
      ? row.sourceMessageIds.filter((id): id is string => typeof id === "string")
      : [],
    text: row.text,
    status,
    generationKind: "trusted_model_summary",
    modelRunId: typeof row.modelRunId === "string" ? row.modelRunId : null,
    createdAt: typeof row.createdAt === "string" ? row.createdAt : "",
    activatedAt: typeof row.activatedAt === "string" ? row.activatedAt : "",
    retiredAt: typeof row.retiredAt === "string" ? row.retiredAt : null,
    staleReason: typeof row.staleReason === "string" ? row.staleReason : null,
  };
}

function SummaryMeta({ item }: { readonly item: ThreadSummaryViewDto }): ReactNode {
  return <div className="sf-ts-meta">
    <span>版本 v{item.version}</span>
    <span>覆盖 seq {item.coveredStartSeq}–{item.coveredEndSeq}</span>
    <span>生成于 <time dateTime={item.createdAt || undefined}>{summaryTime(item.createdAt)}</time></span>
  </div>;
}

/**
 * Owner-only "对话摘要" sheet for the currently open Companion thread.
 *
 * Opening performs exactly one read-only GET. Model generation happens only after an explicit
 * click on 生成摘要 / 更新摘要, which POSTs `{threadId, force:false}`. Every in-flight request is
 * bound to the thread/epoch that started it: closing, retrying or switching threads aborts it and
 * drops any late response. No polling, no auto-retry, and all server text is rendered as text.
 */
export function ThreadSummarySheet({ threadId, onClose }: {
  readonly threadId: string;
  readonly onClose: () => void;
}): ReactNode {
  const mounted = useRef(true);
  const epoch = useRef(0);
  const loadAbort = useRef<AbortController | null>(null);
  const refreshAbort = useRef<AbortController | null>(null);
  const moreAbort = useRef<AbortController | null>(null);
  const refreshing = useRef(false);
  const moreBusy = useRef(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [snap, setSnap] = useState<ThreadSummarySnapshotDto | null>(null);
  const [items, setItems] = useState<readonly ThreadSummaryViewDto[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextOffset, setNextOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState("");

  useEffect(() => {
    mounted.current = true;
    const myEpoch = ++epoch.current;
    loadAbort.current?.abort();
    refreshAbort.current?.abort();
    moreAbort.current?.abort();
    refreshAbort.current = null;
    moreAbort.current = null;
    refreshing.current = false;
    moreBusy.current = false;
    const controller = new AbortController();
    loadAbort.current = controller;
    setSnap(null);
    setItems([]);
    setHasMore(false);
    setNextOffset(0);
    setLoading(true);
    setLoadError("");
    setActionError("");
    setNotice("");
    setBusy(false);
    setLoadingMore(false);
    setMoreError("");

    void (async () => {
      let result: Awaited<ReturnType<typeof fetchThreadSummarySnapshot>> | null = null;
      try {
        result = await fetchThreadSummarySnapshot(threadId, { limit: THREAD_SUMMARY_HISTORY_LIMIT }, controller.signal);
      } catch {
        result = null;
      }
      if (!mounted.current || myEpoch !== epoch.current) return;
      if (!result || !result.ok) {
        setLoading(false);
        if (!result || result.code !== "ABORTED") setLoadError(threadSummaryErrorMessage(result?.code));
        return;
      }
      const data = result.data;
      const historyItems = Array.isArray(data?.history?.items) ? data.history.items : [];
      setSnap(data);
      setItems(historyItems);
      setHasMore(data?.history?.hasMore === true);
      setNextOffset((typeof data?.history?.offset === "number" ? data.history.offset : 0) + historyItems.length);
      setLoading(false);
    })().catch(() => {
      if (!mounted.current || myEpoch !== epoch.current) return;
      setLoading(false);
      setLoadError(threadSummaryErrorMessage(""));
    });

    return () => {
      mounted.current = false;
      epoch.current += 1;
      controller.abort();
      refreshAbort.current?.abort();
      moreAbort.current?.abort();
      refreshAbort.current = null;
      moreAbort.current = null;
      refreshing.current = false;
      moreBusy.current = false;
    };
  }, [threadId, reloadKey]);

  const loadMore = async (): Promise<void> => {
    if (moreBusy.current || refreshing.current || loading || !snap || !hasMore) return;
    const myEpoch = epoch.current;
    moreBusy.current = true;
    setLoadingMore(true);
    setMoreError("");
    const controller = new AbortController();
    moreAbort.current = controller;
    try {
      const result = await fetchThreadSummarySnapshot(
        threadId,
        { limit: THREAD_SUMMARY_HISTORY_LIMIT, offset: nextOffset },
        controller.signal,
      );
      if (!mounted.current || myEpoch !== epoch.current) return;
      if (!result.ok) {
        if (result.code !== "ABORTED") setMoreError(threadSummaryErrorMessage(result.code));
        return;
      }
      const page = result.data?.history;
      const incoming = Array.isArray(page?.items) ? page.items : [];
      setItems((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        return [...previous, ...incoming.filter((item) => !seen.has(item.id))];
      });
      setNextOffset((typeof page?.offset === "number" ? page.offset : nextOffset) + incoming.length);
      setHasMore(page?.hasMore === true);
    } catch {
      if (mounted.current && myEpoch === epoch.current) setMoreError(threadSummaryErrorMessage(""));
    } finally {
      if (mounted.current && myEpoch === epoch.current) {
        moreBusy.current = false;
        setLoadingMore(false);
        if (moreAbort.current === controller) moreAbort.current = null;
      }
    }
  };

  const generate = async (): Promise<void> => {
    if (refreshing.current || loading || !snap) return;
    const myEpoch = epoch.current;
    const targetThreadId = threadId;
    refreshing.current = true;
    setBusy(true);
    setActionError("");
    setNotice("");
    setMoreError("");
    moreAbort.current?.abort();
    const controller = new AbortController();
    refreshAbort.current = controller;
    try {
      const result = await refreshThreadSummary(targetThreadId, controller.signal);
      if (!mounted.current || myEpoch !== epoch.current) return;
      if (!result.ok) {
        if (result.code !== "ABORTED") setActionError(threadSummaryErrorMessage(result.code));
        return;
      }
      const generated = result.data.generated === true;
      const fresh = viewFromRaw(result.data.summary, targetThreadId);
      if (fresh) {
        setSnap((previous) => {
          if (!previous) return previous;
          const prior = Array.isArray(previous.history?.items) ? previous.history.items : [];
          return {
            ...previous,
            active: fresh,
            current: fresh,
            staleReason: null,
            history: { ...previous.history, items: [fresh, ...prior.filter((item) => item.id !== fresh.id)] },
          };
        });
        setItems((previous) => previous.some((item) => item.id === fresh.id) ? previous : [fresh, ...previous]);
      }
      setNotice(generated
        ? (fresh ? `已生成新的对话摘要（版本 v${fresh.version}）。` : "已生成新的对话摘要。")
        : "当前摘要已是最新，无需重新生成。");
      // Authoritative display refresh after a successful POST. If this read fails the freshly
      // generated summary above stays visible; the POST error path never reaches here.
      try {
        const reloaded = await fetchThreadSummarySnapshot(
          targetThreadId,
          { limit: THREAD_SUMMARY_HISTORY_LIMIT },
          controller.signal,
        );
        if (!mounted.current || myEpoch !== epoch.current) return;
        if (reloaded.ok) {
          const data = reloaded.data;
          const historyItems = Array.isArray(data?.history?.items) ? data.history.items : [];
          setSnap(data);
          setItems(historyItems);
          setHasMore(data?.history?.hasMore === true);
          setNextOffset((typeof data?.history?.offset === "number" ? data.history.offset : 0) + historyItems.length);
          setMoreError("");
          setLoadingMore(false);
          moreBusy.current = false;
        }
      } catch {
        /* keep the summary returned by the successful refresh */
      }
    } catch {
      if (mounted.current && myEpoch === epoch.current) setActionError(threadSummaryErrorMessage(""));
    } finally {
      if (mounted.current && myEpoch === epoch.current) {
        refreshing.current = false;
        if (refreshAbort.current === controller) refreshAbort.current = null;
        setBusy(false);
      }
    }
  };

  const active = snap?.active ?? null;
  const stale = !active && snap?.staleReason ? snap.staleReason : null;
  const latestStale = stale ? (items[0] ?? snap?.current ?? null) : null;
  const shownIds = new Set<string>();
  if (active) shownIds.add(active.id);
  if (latestStale) shownIds.add(latestStale.id);
  const olderItems = items.filter((item) => !shownIds.has(item.id));
  const primaryLabel = active || stale ? "更新摘要" : "生成摘要";
  const showHistory = olderItems.length > 0 || hasMore || loadingMore || moreError !== "";

  return <SfGlassModal
    open
    title="对话摘要"
    subtitle="只用于工作上下文，不是事实记录"
    width={720}
    onClose={onClose}
    headerActions={<span className="sf-self-pill">仅主人可见</span>}
  >
    <style>{threadSummaryStyles}</style>
    <div className="sf-self sf-ts" data-testid="thread-summary-panel" aria-busy={loading || busy}>
      {notice && <div className="sf-self-notice" role="status">{notice}</div>}
      {actionError && <div className="sf-ts-error" role="alert"><span>{actionError}</span></div>}
      {loading && !snap && <div className="sf-self-loading" role="status">正在读取对话摘要…</div>}
      {!loading && !snap && <div className="sf-ts-error" role="alert">
        <span>{loadError || "暂时无法读取对话摘要，请稍后重试。"}</span>
        <button type="button" className="sf-btn sf-btn-sm" onClick={() => setReloadKey((value) => value + 1)}>重试</button>
      </div>}

      {snap && <>
        {active && <section className="sf-self-section" aria-label="当前生效的摘要">
          <div className="sf-self-section-head">
            <h3>当前生效的摘要<span className="sf-ts-pill" data-status={active.status}>{STATUS_LABEL[active.status] ?? "生效中"}</span></h3>
            <span className="sf-self-muted">仅用于工作上下文</span>
          </div>
          <SummaryMeta item={active} />
          <p className="sf-ts-text" data-summary-version={active.version}>{active.text}</p>
        </section>}

        {!active && stale && <section className="sf-ts-stale" aria-label="旧摘要状态" data-stale-reason={snap?.staleReason ?? undefined}>
          <strong>旧摘要暂未生效</strong>
          <p>{threadSummaryStaleReasonText(stale)}</p>
          <span className="sf-self-muted">可点击下方“更新摘要”手动生成新版本。</span>
        </section>}

        {!active && stale && latestStale && <details className="sf-ts-old" data-summary-version={latestStale.version}>
          <summary>查看旧摘要（只读） · 版本 v{latestStale.version} · 覆盖 seq {latestStale.coveredStartSeq}–{latestStale.coveredEndSeq}</summary>
          <SummaryMeta item={latestStale} />
          <p className="sf-ts-text sf-ts-text-history">{latestStale.text}</p>
        </details>}

        {!active && !stale && <div className="sf-self-empty" role="note">{THREAD_SUMMARY_EMPTY_TEXT}</div>}

        {showHistory && <section className="sf-self-section" aria-label="历史版本（只读）">
          <div className="sf-self-section-head">
            <h3>历史版本（只读）</h3>
            <span className="sf-self-muted">仅用于回看，不会参与下一轮回答</span>
          </div>
          {olderItems.map((item) => <div className="sf-ts-history-item" key={item.id} data-summary-version={item.version}>
            <details className="sf-ts-details">
              <summary>版本 v{item.version}<span className="sf-ts-pill" data-status={item.status}>{STATUS_LABEL[item.status] ?? "历史版本"}</span> · 覆盖 seq {item.coveredStartSeq}–{item.coveredEndSeq}</summary>
              <SummaryMeta item={item} />
              <p className="sf-ts-text sf-ts-text-history">{item.text}</p>
            </details>
          </div>)}
          {moreError && <div className="sf-ts-error" role="alert"><span>{moreError}</span></div>}
          {hasMore && <div className="sf-ts-more">
            <button type="button" className="sf-btn sf-btn-sm" disabled={loadingMore || busy || loading}
              aria-busy={loadingMore || undefined} onClick={() => void loadMore()}>
              {loadingMore ? "正在加载…" : moreError ? "重试加载更早版本" : "加载更早版本"}
            </button>
            <span className="sf-self-muted">按版本从新到旧</span>
          </div>}
        </section>}

        <section className="sf-self-section sf-ts-action" aria-label="手动摘要">
          <div className="sf-self-section-head">
            <h3>{primaryLabel}</h3>
            <span className="sf-self-muted">不会自动生成</span>
          </div>
          <p className="sf-ts-disclaimer">{THREAD_SUMMARY_MODEL_NOTICE}</p>
          <div className="sf-self-actions sf-ts-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy || loadingMore}
              aria-busy={busy || undefined} onClick={() => void generate()}>
              {busy ? "正在生成…" : primaryLabel}
            </button>
          </div>
        </section>
      </>}
    </div>
  </SfGlassModal>;
}
