/**
 * `<CorpusTriageDialog>` — one-click corpus triage for the onboarding 2.3 task.
 *
 * Safety contract:
 * - Opening/reading the dialog only performs read-only status GETs. Backfill + model work
 *   starts strictly after the user clicks「开启一轮语料粗筛」.
 * - Start flow reuses `POST /corpus/backfill/trigger` first (the route itself answers
 *   `already_running` without starting a duplicate), then `POST /analysis/auto-run` with
 *   `groupKind:'corpus_triage'`. Other-source failures never block triage of existing DSH corpus.
 * - Stop calls `POST /analysis/auto-run {action:'stop',groupKind:'corpus_triage'}`. Closing the
 *   dialog only stops local polling; it never cancels background work.
 * - All visible text is >= 15px and uses R4 `var(--sf-*)` tokens; errors render inline `role=alert`.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import type { AnalysisAutoRunStateDto } from "../../api.ts";
import { createCorpusTriageApi } from "./api.ts";
import {
  deriveCorpusTriageView,
  EMPTY_CORPUS_TRIAGE_SNAPSHOT,
  selectCorpusTriageRun,
  type CorpusTriageSnapshot,
} from "./model.ts";
import { CORPUS_TRIAGE_CSS } from "./styles.ts";

/** Local shape for the UI-frozen `analysis` target until the shell lands it in `SfNavTarget`. */
export type CorpusTriageNavTarget = {
  readonly type: "analysis";
  readonly groupKind: "corpus_triage";
};

export interface CorpusTriageDialogProps {
  /** Required by the frozen guide contract; the runtime `?? true` fallback remains for legacy JS callers. */
  readonly open: boolean;
  /** Accepts `/superfish/api` or `/superfish/api/v3`; the `/v3` suffix is normalized away. */
  readonly apiBase?: string;
  readonly onClose: () => void;
  /** Frozen onboarding dialog contract field; optional because corpus triage navigates itself. */
  readonly onOpenProject?: (key: string) => void;
  /** Frozen onboarding dialog contract field; optional because corpus triage navigates itself. */
  readonly onOpenSession?: (sessionId: string) => void;
  /** Poll cadence while work is active; defaults to 1500 ms. */
  readonly pollIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 1500;

function mergeRunState(
  runs: readonly AnalysisAutoRunStateDto[] | null,
  next: AnalysisAutoRunStateDto,
): readonly AnalysisAutoRunStateDto[] {
  const list = runs ?? [];
  return list.some((run) => run.groupKind === next.groupKind)
    ? list.map((run) => (run.groupKind === next.groupKind ? next : run))
    : [...list, next];
}

export function CorpusTriageDialog(props: CorpusTriageDialogProps): ReactElement | null {
  const open = props.open ?? true;
  const { apiBase, onClose } = props;
  const api = useMemo(() => createCorpusTriageApi(apiBase), [apiBase]);
  const navigator = useSuperfishNavigator();
  const noteId = useId();

  const [snapshot, setSnapshot] = useState<CorpusTriageSnapshot>(EMPTY_CORPUS_TRIAGE_SNAPSHOT);
  const snapshotRef = useRef<CorpusTriageSnapshot>(EMPTY_CORPUS_TRIAGE_SNAPSHOT);
  const [loaded, setLoaded] = useState(false);
  const [busy, setBusy] = useState<"starting" | "stopping" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sourceWarning, setSourceWarning] = useState<string | null>(null);
  const [sourceNote, setSourceNote] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [statusErrors, setStatusErrors] = useState<readonly string[]>([]);

  const mountedRef = useRef(true);
  const openRef = useRef(open);
  openRef.current = open;
  const seqRef = useRef(0);
  const startingRef = useRef(false);
  const stoppingRef = useRef(false);

  const commitSnapshot = useCallback((next: CorpusTriageSnapshot): void => {
    snapshotRef.current = next;
    setSnapshot(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!mountedRef.current || !openRef.current) return;
    const seq = ++seqRef.current;
    const [corpusRes, runsRes, analysisRes] = await Promise.all([
      api.getCorpusOverview(),
      api.getAutoRun(),
      api.getAnalysisOverview(),
    ]);
    if (!mountedRef.current || !openRef.current || seq !== seqRef.current) return;
    const current = snapshotRef.current;
    const next: CorpusTriageSnapshot = {
      corpus: corpusRes.ok ? corpusRes.data : current.corpus,
      runs: runsRes.ok ? runsRes.data.runs : current.runs,
      analysis: analysisRes.ok ? analysisRes.data : current.analysis,
    };
    commitSnapshot(next);
    const nextErrors: string[] = [];
    if (!corpusRes.ok) nextErrors.push(`无法读取语料进度（${corpusRes.code}）：${corpusRes.message}`);
    if (!runsRes.ok) nextErrors.push(`无法读取自动运行状态（${runsRes.code}）：${runsRes.message}`);
    if (!analysisRes.ok) nextErrors.push(`无法读取分析结果（${analysisRes.code}）：${analysisRes.message}`);
    setStatusErrors(nextErrors);
    setLoaded(true);
  }, [api, commitSnapshot]);

  // Opening fetches read-only status; closing resets local UI only (never cancels background work).
  useEffect(() => {
    seqRef.current += 1;
    setLoaded(false);
    setActionError(null);
    setSourceWarning(null);
    setSourceNote(null);
    setNotice(null);
    setStatusErrors([]);
    setBusy(null);
    startingRef.current = false;
    stoppingRef.current = false;
    if (!open) {
      commitSnapshot(EMPTY_CORPUS_TRIAGE_SNAPSHOT);
      return;
    }
    void refreshStatus();
  }, [open, api, refreshStatus, commitSnapshot]);

  const view = useMemo(() => deriveCorpusTriageView(snapshot), [snapshot]);

  useEffect(() => {
    if (!open || !view.isActive) return;
    const interval =
      typeof props.pollIntervalMs === "number" && props.pollIntervalMs >= 20
        ? props.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS;
    const timer = window.setInterval(() => {
      void refreshStatus();
    }, interval);
    return () => window.clearInterval(timer);
  }, [open, view.isActive, props.pollIntervalMs, refreshStatus]);

  const handleStart = useCallback(async (): Promise<void> => {
    if (startingRef.current || stoppingRef.current || !mountedRef.current) return;
    startingRef.current = true;
    setBusy("starting");
    setActionError(null);
    setSourceWarning(null);
    setSourceNote(null);
    setNotice(null);
    try {
      let warning: string | null = null;
      let note: string | null = null;
      try {
        const backfill = await api.triggerBackfill();
        if (!mountedRef.current) return;
        if (!backfill.ok) {
          warning = `历史来源暂时无法同步（${backfill.code}：${backfill.message}），已用现有语料继续粗筛。`;
        } else if (backfill.data.triggered) {
          note = "已开始同步允许来源的历史对话，随后用系统默认模型按批粗筛。";
        } else if (backfill.data.skippedReason === "already_running") {
          note = "已有补采正在运行，已复用当前进度，不重复采集。";
        } else {
          warning = `历史来源未开始补采（${backfill.data.skippedReason ?? "未说明原因"}），已用现有语料继续粗筛。`;
        }
      } catch {
        if (!mountedRef.current) return;
        warning = "历史来源暂时无法同步，已用现有语料继续粗筛。";
      }
      if (!mountedRef.current) return;
      if (warning) setSourceWarning(warning);
      if (note) setSourceNote(note);

      const started = await api.startAutoRun();
      if (!mountedRef.current) return;
      if (!started.ok) {
        setActionError(`未能开启本轮粗筛（${started.code}）：${started.message}`);
        await refreshStatus();
        return;
      }
      const state = started.data;
      seqRef.current += 1;
      const current = snapshotRef.current;
      commitSnapshot({ ...current, runs: mergeRunState(current.runs, state) });
      if (state.status === "done") {
        setNotice("本轮没有需要处理的对话。");
      } else if (state.status === "running" || state.status === "stopping") {
        setNotice("粗筛正在运行，已接入当前进度。");
      } else {
        setNotice("已收到启动结果，正在读取当前进度。");
      }
      await refreshStatus();
      const latest = selectCorpusTriageRun(snapshotRef.current.runs).corpusTriage ?? state;
      if (latest.status === "failed") {
        setNotice(null);
        setActionError(latest.lastError ?? "粗筛启动后失败，请检查模型设置后重试。");
      } else if (latest.status === "done") {
        setNotice(
          (latest.itemsProcessed ?? 0) > 0
            ? "本轮已完成，已完成结果保留。"
            : "本轮没有需要处理的对话。",
        );
      } else if (latest.status === "running" || latest.status === "stopping") {
        setNotice("粗筛正在运行，已接入当前进度。");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "未能开启本轮粗筛，请稍后重试。",
      );
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }, [api, commitSnapshot, refreshStatus]);

  const handleStop = useCallback(async (): Promise<void> => {
    if (startingRef.current || stoppingRef.current || !mountedRef.current) return;
    stoppingRef.current = true;
    setBusy("stopping");
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.stopAutoRun();
      if (!mountedRef.current) return;
      if (!res.ok) {
        setActionError(`未能停止后续批次（${res.code}）：${res.message}`);
        await refreshStatus();
        return;
      }
      const state = res.data;
      seqRef.current += 1;
      const current = snapshotRef.current;
      commitSnapshot({ ...current, runs: mergeRunState(current.runs, state) });
      if (state.status === "stopping") {
        setNotice("正在停止后续批次，已完成结果保留。");
      } else if (state.status === "stopped") {
        setNotice("已停止后续批次，已完成结果保留。");
      } else if (state.status === "failed") {
        setActionError(state.lastError ?? "本轮已失败结束，已完成结果保留。");
      } else if (state.status === "done") {
        setNotice("本轮已完成，已完成结果保留。");
      } else {
        setNotice("当前没有正在运行的粗筛任务。");
      }
      await refreshStatus();
      const latest = selectCorpusTriageRun(snapshotRef.current.runs).corpusTriage ?? state;
      if (latest.status === "failed") {
        setNotice(null);
        setActionError(latest.lastError ?? "本轮已失败结束，已完成结果保留。");
      } else if (latest.status === "stopped") {
        setNotice("已停止后续批次，已完成结果保留。");
      } else if (latest.status === "stopping") {
        setNotice("正在停止后续批次，已完成结果保留。");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : "未能停止后续批次，请稍后重试。",
      );
    } finally {
      stoppingRef.current = false;
      if (mountedRef.current) setBusy(null);
    }
  }, [api, commitSnapshot, refreshStatus]);

  const handleViewResults = useCallback((): void => {
    const target: CorpusTriageNavTarget = { type: "analysis", groupKind: "corpus_triage" };
    // The shell's `SfNavTarget` union does not include `analysis` on this base yet; the runtime
    // object stays exact and the shell's frozen handler consumes `{type, groupKind}`.
    navigator.navigate(target);
    onClose?.();
  }, [navigator, onClose]);

  const handleClose = useCallback((): void => {
    onClose?.();
  }, [onClose]);

  if (!open) return null;

  const errors: string[] = [];
  for (const raw of [actionError, sourceWarning, ...statusErrors, ...view.errors]) {
    const message = typeof raw === "string" ? raw.trim() : "";
    if (message && !errors.includes(message)) errors.push(message);
  }

  const showStop = view.isRunning || view.isStopping;
  const initialLoading = !loaded;
  let displayedNotice = notice;
  if (displayedNotice) {
    if (view.statusKey === "failed") {
      displayedNotice = null;
    } else if (
      displayedNotice === "粗筛正在运行，已接入当前进度。"
      && view.statusKey !== "running"
      && view.statusKey !== "stopping"
    ) {
      displayedNotice = null;
    } else if (
      displayedNotice === "正在停止后续批次，已完成结果保留。"
      && view.statusKey !== "stopping"
      && view.statusKey !== "running"
    ) {
      displayedNotice = null;
    } else if (
      displayedNotice === "已收到启动结果，正在读取当前进度。"
      && view.statusKey !== "unknown"
    ) {
      displayedNotice = null;
    }
  }

  const footer = (
    <div className="sft-foot">
      {showStop ? (
        <p className="sft-foot-note">停止后续批次，已完成结果保留。</p>
      ) : (
        <p className="sft-foot-note" id={noteId}>
          会用系统默认模型，可能产生算力消耗；只处理允许来源的语料。
        </p>
      )}
      <div className="sft-foot-actions">
        {showStop ? (
          <SfButton
            variant="danger"
            data-testid="corpus-triage-stop"
            loading={busy !== null || view.isStopping}
            disabled={busy !== null || view.isStopping}
            onClick={() => void handleStop()}
          >
            停止后续批次
          </SfButton>
        ) : (
          <SfButton
            variant="primary"
            data-testid="corpus-triage-start"
            loading={busy === "starting"}
            disabled={busy !== null || initialLoading}
            aria-describedby={noteId}
            onClick={() => void handleStart()}
          >
            开启一轮语料粗筛
          </SfButton>
        )}
        {view.showResultButton ? (
          <SfButton
            variant="secondary"
            data-testid="corpus-triage-results"
            disabled={initialLoading}
            onClick={handleViewResults}
          >
            查看粗筛结果
          </SfButton>
        ) : null}
        <SfButton
          variant="ghost"
          data-testid="corpus-triage-close"
          onClick={handleClose}
        >
          关闭
        </SfButton>
      </div>
    </div>
  );

  const metricRows: ReadonlyArray<{ readonly key: string; readonly label: string; readonly value: number | undefined }> = [
    { key: "high-value", label: "高价值", value: view.metrics?.highValue },
    { key: "junk", label: "垃圾", value: view.metrics?.junk },
    { key: "skip", label: "跳过", value: view.metrics?.skip },
    { key: "failed", label: "失败", value: view.metrics?.failed },
  ];

  return (
    <SfDialog
      layoutKind="review"
      open={open}
      title="一键粗筛历史对话"
      width={760}
      onClose={handleClose}
      footer={footer}
      data-testid="corpus-triage-dialog"
    >
      <div className="sft-root">
        <style>{CORPUS_TRIAGE_CSS}</style>
        <p className="sft-intro">
          按批初筛允许来源里的历史对话，挑出值得深读的内容。开始前不调用模型、不补采。
        </p>
        {!loaded ? (
          <div className="sft-loading" role="status">
            正在读取当前进度…
          </div>
        ) : (
          <>
            <section className="sft-status" aria-label="粗筛进度" data-testid="corpus-triage-progress">
              <div className="sft-status-head">
                <span className="sft-status-title">
                  <span className={`sft-dot sft-dot-${view.tone}`} aria-hidden="true" />
                  <strong data-testid="corpus-triage-status">{view.statusLabel}</strong>
                </span>
                <SfButton
                  variant="ghost"
                  size="sm"
                  data-testid="corpus-triage-refresh"
                  disabled={busy !== null}
                  onClick={() => void refreshStatus()}
                >
                  刷新进度
                </SfButton>
              </div>
              {view.isActive ? (
                <div
                  className="sft-indeterminate"
                  role="progressbar"
                  aria-label="粗筛正在进行"
                  aria-valuetext="进度不确定，按批处理中"
                >
                  <span />
                </div>
              ) : null}
              <dl className="sft-grid">
                <div>
                  <dt>阶段</dt>
                  <dd data-testid="corpus-triage-stage">{view.stageLabel}</dd>
                </div>
                <div>
                  <dt>批次</dt>
                  <dd data-testid="corpus-triage-batches">{view.batchLabel}</dd>
                </div>
                <div>
                  <dt>处理条数</dt>
                  <dd data-testid="corpus-triage-processed">
                    {view.processedCount === null ? "—" : `${view.processedCount} 条`}
                  </dd>
                </div>
                <div>
                  <dt>历史来源同步</dt>
                  <dd data-testid="corpus-triage-backfill">{view.backfillLabel}</dd>
                </div>
              </dl>
              {view.currentLabel ? (
                <p className="sft-current-label">当前批次：{view.currentLabel}</p>
              ) : null}
              {view.otherActiveLabel ? (
                <p className="sft-other-active" data-testid="corpus-triage-other-active">
                  其它分析任务「{view.otherActiveLabel}」正在运行，本轮暂不能启动。
                </p>
              ) : null}
            </section>

            <section className="sft-results" aria-label="累计粗筛结果">
              <div className="sft-section-head">
                <h3>累计粗筛结果</h3>
                <span className="sft-muted">来自已保存的粗筛判定</span>
              </div>
              <div className="sft-metrics">
                {metricRows.map((row) => (
                  <div className="sft-metric" key={row.key}>
                    <span>{row.label}</span>
                    <strong data-testid={`corpus-triage-${row.key}`}>
                      {row.value === undefined ? "—" : `${row.value} 条`}
                    </strong>
                  </div>
                ))}
              </div>
              {(view.metrics?.failed ?? 0) > 0 ? (
                <p className="sft-muted">失败为最近失败批次中尚未处理的条数。</p>
              ) : null}
              {view.hasHighValueHint ? (
                <p className="sft-muted">
                  想逐条看高价值会话，可到「记忆 → 语料」把内容筛选设为「高价值」。
                </p>
              ) : null}
            </section>

            {view.isEmpty ? (
              <div className="sft-empty" data-testid="corpus-triage-empty">
                <strong>还没有粗筛记录</strong>
                <p>
                  点击下方按钮开始：先同步允许来源，再用系统默认模型按批初筛；开始前不会调用模型。
                </p>
              </div>
            ) : null}

            <div className="sft-messages">
              {errors.length > 0 ? (
                <div className="sft-messages" data-testid="corpus-triage-errors">
                  {errors.map((message) => (
                    <div className="sft-error" role="alert" key={message}>
                      {message}
                    </div>
                  ))}
                </div>
              ) : null}
              {sourceNote ? (
                <p className="sft-note" role="status" data-testid="corpus-triage-source-note">
                  {sourceNote}
                </p>
              ) : null}
              {displayedNotice ? (
                <p className="sft-note" role="status" data-testid="corpus-triage-notice">
                  {displayedNotice}
                </p>
              ) : null}
              <p className="sft-hint" role="status" data-testid="corpus-triage-hint">
                {view.hint}
              </p>
            </div>
          </>
        )}
      </div>
    </SfDialog>
  );
}

export default CorpusTriageDialog;
