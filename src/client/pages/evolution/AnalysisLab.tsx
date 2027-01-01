import { Plate, Stamp } from "../../atelier/Print.tsx";
import { observatoryStyle } from "./observatoryStyle.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type AiTaskDto,
  type AnalysisAutoRunGroupKindDto,
  type AnalysisAutoRunStateDto,
  type AnalysisBatchDto,
  type AnalysisGroupKindDto,
  type AnalysisOverviewDto,
} from "../../api.ts";
import { Badge, LinearProgressBar, StatusDot } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import {
  AI_TASK_STATUS_META, ANALYSIS_PHASE_META, labelAiTaskKind, labelScopeShort,
} from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import {
  Glyph, QuietWater, analysisGroupLabel, analysisPhaseLabel, parkReasonLabel,
} from "./Shared.tsx";

export const BATCH_SIZE: Readonly<Record<AnalysisGroupKindDto, number>> = {
  vault_analysis: 10,
  corpus_triage: 50,
  corpus_distill: 20,
  memory_consolidate: 10,
};

const CORPUS_ORDER_OPTIONS: readonly SfSelectOption<"newest" | "oldest">[] = [
  { value: "newest", label: "最新优先", hint: "从最近的对话开始" },
  { value: "oldest", label: "最早优先", hint: "从最早的对话开始" },
];

function batchPercent(b: AnalysisBatchDto): number {
  if (b.itemCount <= 0) return b.status === "done" ? 100 : 0;
  return Math.min(100, Math.round((b.processedCount / b.itemCount) * 100));
}

export function isBatchLive(b: AnalysisBatchDto): boolean {
  return b.status === "running" || b.status === "queued";
}

function isAutoRunActive(state: AnalysisAutoRunStateDto | undefined): boolean {
  return state?.status === "running" || state?.status === "stopping";
}

function autoRunTone(state: AnalysisAutoRunStateDto): "accent" | "ok" | "warn" | "danger" | "neutral" {
  switch (state.status) {
    case "running": return "accent";
    case "stopping": return "warn";
    case "done": return "ok";
    case "failed": return "danger";
    default: return "neutral";
  }
}

function autoRunText(state: AnalysisAutoRunStateDto, liveProcessed: number): string {
  const processed = state.itemsProcessed + liveProcessed;
  switch (state.status) {
    case "running":
      return `自动运行中 · 第 ${Math.max(1, state.batchesStarted)} 批 · 已处理 ${processed}`;
    case "stopping":
      return `正在停止自动运行 · 已处理 ${processed}`;
    case "done":
      return `已完成 · 共 ${state.batchesStarted} 批 · 已处理 ${processed}`;
    case "stopped":
      return `已停止 · 已处理 ${processed}${state.lastError ? ` · ${state.lastError}` : ""}`;
    case "failed":
      return `失败：${state.lastError ?? "未知原因"} · 已处理 ${processed}`;
    default:
      return "";
  }
}

/**
 * Split pull button for the corpus group: the main half pulls 50 segments for triage, the
 * attached caret opens a real ARIA menu with the manual deep-distill entry. Keyboard:
 * Enter/Space opens, ArrowUp/Down moves, Esc closes (focus returns to the caret), outside click closes.
 */
function CorpusPullMenu(props: {
  readonly busyId: string | null;
  readonly disabled: boolean;
  readonly onPull: (kind: AnalysisGroupKindDto, count: number) => void;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const toggleRef = useRef<HTMLButtonElement | null>(null);
  const itemRef = useRef<HTMLButtonElement | null>(null);
  const focusOnOpenRef = useRef(false);
  const menuId = useId();
  const busy = props.busyId !== null;

  const close = useCallback((restoreFocus: boolean): void => {
    setOpen(false);
    if (restoreFocus) toggleRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    if (focusOnOpenRef.current) {
      focusOnOpenRef.current = false;
      itemRef.current?.focus();
    }
    const onMouseDown = (event: MouseEvent): void => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && root.contains(event.target)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    return () => document.removeEventListener("mousedown", onMouseDown);
  }, [open]);

  useEffect(() => {
    if (busy || props.disabled) setOpen(false);
  }, [busy, props.disabled]);

  const openMenu = (): void => {
    if (busy || props.disabled) return;
    focusOnOpenRef.current = true;
    setOpen(true);
  };

  return (
    <div className="ev-split" ref={rootRef}>
      <button type="button" className="sf-btn sf-btn-sm ev-split-main"
        disabled={busy || props.disabled}
        onClick={() => props.onPull("corpus_triage", BATCH_SIZE.corpus_triage)}>
        <Glyph name="play" size={14} />
        <BusyLabel busy={props.busyId === "pull:corpus_triage"} pending="启动中…">
          {`对话初筛 ${BATCH_SIZE.corpus_triage} 段`}
        </BusyLabel>
      </button>
      <button ref={toggleRef} type="button" className="sf-btn sf-btn-sm ev-split-toggle"
        disabled={busy || props.disabled}
        aria-haspopup="menu" aria-expanded={open} aria-controls={menuId}
        aria-label="更多分析任务"
        onClick={() => { if (open) close(false); else openMenu(); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (open) itemRef.current?.focus();
            else openMenu();
          } else if (event.key === "Escape" && open) {
            event.preventDefault();
            close(true);
          }
        }}>
        <span className="ev-caret" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="ev-menu" id={menuId} role="menu" aria-label="对话深度提炼">
          <button ref={itemRef} type="button" role="menuitem" className="ev-menu-item"
            tabIndex={-1} disabled={busy || props.disabled}
            onClick={() => {
              close(true);
              props.onPull("corpus_distill", BATCH_SIZE.corpus_distill);
            }}
            onKeyDown={event => {
              if (event.key === "Escape") {
                event.preventDefault();
                close(true);
              } else if (event.key === "Tab") {
                close(false);
              } else if (
                event.key === "ArrowDown" || event.key === "ArrowUp"
                || event.key === "Home" || event.key === "End"
              ) {
                event.preventDefault();
                itemRef.current?.focus();
              }
            }}>
            <span>对话深度提炼 {BATCH_SIZE.corpus_distill} 段</span>
            <span className="ev-menu-hint">从高价值对话中提炼候选经验</span>
          </button>
        </div>
      )}
    </div>
  );
}


interface LabProps {
  analysis: AnalysisOverviewDto | null;
  memoryCount?: number;
  backfill: ReactNode;
  isPolling: boolean;
  tasks: readonly AiTaskDto[] | null;
  taskError: ReactNode;
  busyId: string | null;
  ticking: boolean;
  onTick: () => void;
  onPull: (kind: AnalysisGroupKindDto, count: number) => void;
  onAbort: (id: string) => void;
  corpusOrder: "newest" | "oldest";
  onCorpusOrder: (order: "newest" | "oldest") => void;
  includeSubagents: boolean;
  onIncludeSubagents: (value: boolean) => void;
  autoRuns: readonly AnalysisAutoRunStateDto[];
  startingAuto: AnalysisAutoRunGroupKindDto | null;
  onAutoStart: (kind: AnalysisAutoRunGroupKindDto) => void;
  onAutoStop: (kind: AnalysisAutoRunGroupKindDto) => void;
  /** Optional initial source group (used by the analysis deep link `groupKind`). */
  readonly initialGroupKind?: string;
  /** Monotonic deep-link seq: only a new seq with a valid group kind moves the selection. */
  readonly groupKindSeq?: number;
}

function Reading(props: { name: string; current: number; total: number; unit: string; hint: string }): ReactNode {
  return <header className="ev-reading">
    <h2>{props.name}</h2><p>{props.hint}</p>
    <p><b>{props.current.toLocaleString()}</b> / {props.total.toLocaleString()} {props.unit}</p>
  </header>;
}

// Corpus triage ("历史对话初筛") is the first primary group on screen (契约 17 / 16.1).
const sources = [
  { kind: "corpus_triage", title: "历史对话", icon: "gramophone", plate: "gramophone" },
  { kind: "vault_analysis", title: "知识库", icon: "knowledge", plate: "trunk" },
  { kind: "memory_consolidate", title: "记忆与职能", icon: "evolution", plate: "shell" },
] as const;

function groupIndexFor(kind: string | undefined): number {
  if (!kind) return -1;
  return sources.findIndex((source) => source.kind === kind);
}

function BatchRecord({ batch: b, busyId, onAbort, onPull, pullBlocked }: Pick<LabProps,"busyId" | "onAbort" | "onPull"> & {
  batch: AnalysisBatchDto;
  readonly pullBlocked?: boolean;
}): ReactNode {
  const pct = batchPercent(b);
  const live = isBatchLive(b);
  const failed = b.status === "failed" || b.phase === "failed";
  const meta = ANALYSIS_PHASE_META[b.phase] ?? { label: b.phase, tone: "neutral" as const };
  const phaseLabel = analysisPhaseLabel(b.phase);
  return (
    <article className="ev-batch" data-live={live}>
      <div className="ev-stack">
        <div className="ev-row">
          <strong>{analysisGroupLabel(b.groupKind)}</strong>
          <Badge tone={meta.tone}>{phaseLabel}</Badge>
          <time dateTime={b.updatedAt}>{formatIso(b.updatedAt, "short")}</time>
        </div>
        <details className="ev-expand">
          <summary>
            <Glyph name="caret" size={13} />
            <span className="ev-clip">{b.currentLabel || phaseLabel}</span>
          </summary>
          <p>{b.currentLabel || phaseLabel}</p>
          <p>批次 <code>{b.batchId}</code>{b.modelUsed && ` · ${b.modelUsed}`}</p>
          <p>保留 {b.keptCount} · 丢弃 {b.junkCount} · 产出提案 {b.proposalsCreated}</p>
          <p>开始 {formatIso(b.startedAt)}　结束 {formatIso(b.finishedAt)}</p>
        </details>
        {b.errorMessage && <p className="ev-error-text">{b.errorMessage}</p>}
      </div>
      <div className="ev-batch-progress">
        <div className="ev-row">{b.processedCount} / {b.itemCount}<b className="ev-end">{pct}%</b></div>
        <LinearProgressBar percent={pct} height={5} tone={b.status === "done" ? "ok" : failed ? "danger" : "accent"} />
      </div>
      {live ? <button className="sf-btn sf-btn-danger sf-btn-sm" type="button" disabled={busyId !== null}
        onClick={() => onAbort(b.batchId)}><BusyLabel busy={busyId === `abort:${b.batchId}`} pending="中止中…">中止</BusyLabel></button> :
        failed && <button className="sf-btn sf-btn-sm" type="button" disabled={busyId !== null || pullBlocked}
          title={pullBlocked ? "请先停止自动运行" : undefined}
          onClick={() => onPull(b.groupKind, BATCH_SIZE[b.groupKind])}>重试一批</button>}
    </article>
  );
}

/**
 * parked 后台任务的人门操作：重新排队（requeue）或处置关闭（dismiss）。
 * 只对 task.status === "parked" 的任务渲染；成功判据是 HTTP 2xx 且响应 ok === true。
 * 写后失效由 fetchSuperfish 的 /evolution 域规则通知 useSwrSuperfish 的
 * `/evolution/tasks` 订阅者自动重新拉取（页面现有 reload 通道）。
 */
function TaskUnparkActions({ task }: { task: AiTaskDto }): ReactNode {
  const [busy, setBusy] = useState<"requeue" | "dismiss" | null>(null);
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (action: "requeue" | "dismiss"): Promise<void> => {
    if (busy !== null) return;
    setBusy(action);
    setError(null);
    setNotice(null);
    try {
      const res = await fetchSuperfish<{ readonly taskId: string; readonly status: string }>(
        `/evolution/tasks/${encodeURIComponent(task.taskId)}/unpark`,
        jsonRequestInit({ action }),
      );
      if (!res.ok) {
        setError(res.message);
        return;
      }
      setConfirmDismiss(false);
      setNotice(action === "requeue" ? "已重新排队，等待执行" : "已处置关闭");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <button
          type="button"
          className="sf-btn sf-btn-primary sf-btn-sm"
          style={{ fontSize: 15 }}
          data-sf-cap="ai.task.unpark"
          disabled={busy !== null}
          onClick={() => void run("requeue")}
        >
          {busy === "requeue" ? <SfLoading variant="compact" label="处理中…"/> : "重新排队"}
        </button>
        {confirmDismiss ? (
          <>
            <span style={{ fontSize: 15 }}>确认处置关闭该任务？</span>
            <button
              type="button"
              className="sf-btn sf-btn-danger sf-btn-sm"
              style={{ fontSize: 15 }}
              disabled={busy !== null}
              onClick={() => void run("dismiss")}
            >
              {busy === "dismiss" ? <SfLoading variant="compact" label="处理中…"/> : "确认关闭"}
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              style={{ fontSize: 15 }}
              disabled={busy !== null}
              onClick={() => setConfirmDismiss(false)}
            >
              取消
            </button>
          </>
        ) : (
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            style={{ fontSize: 15 }}
            disabled={busy !== null}
            onClick={() => setConfirmDismiss(true)}
          >
            处置关闭
          </button>
        )}
      </div>
      {error && <span role="alert" style={{ fontSize: 15, color: "var(--sf-danger)" }}>{error}</span>}
      {notice && <span role="status" style={{ fontSize: 15, color: "var(--sf-ok)" }}>{notice}</span>}
    </div>
  );
}

function TaskRecord({ task }: { task: AiTaskDto }): ReactNode {
  const meta = AI_TASK_STATUS_META[task.status] ?? { label: task.status, tone: "neutral" as const };
  return (
    <article className="ev-task">
      <div className="ev-row">
        <StatusDot tone={meta.tone} />
        <strong>{labelAiTaskKind(task.kind)}</strong>
        <Badge tone={meta.tone}>{meta.label}</Badge>
        <span>{labelScopeShort(task.scope)}</span>
        <span className="ev-muted ev-end">预算 {task.estimateUnits}
          {task.actualUnits !== null ? ` · 实际 ${task.actualUnits}` : ""} 单位</span>
        <time dateTime={task.updatedAt}>{formatIso(task.updatedAt, "minute")}</time>
      </div>
      {task.parkReason && <p className="ev-warning">{parkReasonLabel(task.parkReason)}</p>}
      {task.status === "parked" && <TaskUnparkActions task={task} />}
    </article>
  );
}

export function AnalysisLab(props: LabProps): ReactNode {
  const { analysis: a, busyId, tasks } = props;
  const [showTasks, setShowTasks] = useState(false);
  const batches = a?.recentBatches ?? [];
  const memory = batches.find(batch => batch.groupKind === "memory_consolidate");
  const initialGroupIndex = groupIndexFor(props.initialGroupKind);
  const [selected, setSelected] = useState<number | null>(initialGroupIndex >= 0 ? initialGroupIndex : null);
  const groupSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (props.groupKindSeq === undefined) return;
    if (groupSeqRef.current === props.groupKindSeq) return;
    groupSeqRef.current = props.groupKindSeq;
    const next = groupIndexFor(props.initialGroupKind);
    if (next >= 0) setSelected(next);
  }, [props.groupKindSeq, props.initialGroupKind]);
  const running = (kind: string) => props.autoRuns.some(r=>r.groupKind===kind && isAutoRunActive(r)) ||
    batches.some(b=>b.groupKind===kind && isBatchLive(b));
  const index = selected ?? Math.max(0, sources.findIndex(s=>running(s.kind)));
  const source = sources[index] ?? sources[0];
  const anyAutoActive = props.autoRuns.some(isAutoRunActive);
  const anyBatchLive = batches.some(isBatchLive);
  const manualLocked = anyAutoActive || props.startingAuto !== null;
  const launch = (kind: AnalysisGroupKindDto, label: string): ReactNode => (
    <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null || manualLocked}
      title={manualLocked ? "请先停止自动运行" : undefined}
      onClick={() => { setShowTasks(false); props.onPull(kind, BATCH_SIZE[kind]); }}>
      <Glyph name="play" size={14} /><BusyLabel busy={busyId === `pull:${kind}`} pending="启动中…">{label}</BusyLabel>
    </button>
  );
  const auto = (kind: AnalysisAutoRunGroupKindDto, title: string): ReactNode => {
    const state = props.autoRuns.find(run => run.groupKind === kind);
    const active = isAutoRunActive(state);
    const stopping = state?.status === "stopping";
    const pending = props.startingAuto === kind;
    const otherAutoActive = props.autoRuns.some(run => run.groupKind !== kind && isAutoRunActive(run));
    const startBlocked = !active
      && (otherAutoActive || props.startingAuto !== null || anyBatchLive);
    const busy = pending || stopping;
    const blockedTitle = otherAutoActive || (props.startingAuto !== null && !active)
      ? "请先停止当前自动运行"
      : anyBatchLive && !active
        ? "当前有分析批次正在运行"
        : title;
    return (
      <button type="button"
        className={`sf-btn sf-btn-sm ev-auto-btn${active ? " sf-btn-danger" : ""}`}
        data-active={active ? "true" : "false"}
        disabled={busyId !== null || busy || startBlocked}
        title={blockedTitle}
        onClick={() => {
          setShowTasks(false);
          if (active) props.onAutoStop(kind);
          else props.onAutoStart(kind);
        }}>
        {active ? <span className="ev-stop-mark" aria-hidden="true" /> : <Glyph name="play" size={14} />}
        <BusyLabel busy={busy} pending={active ? "停止中…" : "启动中…"}>
          {active ? `停止${title}` : title}
        </BusyLabel>
      </button>
    );
  };
  const autoStatus = (kind: AnalysisAutoRunGroupKindDto): ReactNode => {
    const state = props.autoRuns.find(run => run.groupKind === kind);
    if (!state || state.status === "idle") return null;
    const liveBatch = state.currentBatchId
      ? batches.find(batch => batch.batchId === state.currentBatchId)
      : undefined;
    const liveProcessed = liveBatch ? Math.max(0, liveBatch.processedCount) : 0;
    return (
      <p className="ev-auto-status" data-tone={autoRunTone(state)} role="status"
        title={`更新于 ${formatIso(state.updatedAt)}`}>
        {autoRunText(state, liveProcessed)}
      </p>
    );
  };
  return (
    <div className="ev-engine">
      {a && (
        <section className="ev-workbench" aria-label="发起分析">
          <style>{observatoryStyle}</style>
          <nav aria-label="分析对象">
            {sources.map(({kind,title,icon},i)=><button key={kind} type="button" onClick={()=>setSelected(i)}
              aria-pressed={index===i}><Stamp name={icon} size={28}/><span>{title}
              {running(kind) && <span style={{ display: "block", fontSize: 15 }}>运行中</span>}</span></button>)}
          </nav>
          <figure key={source.kind} className="ev-specimen" data-live={running(source.kind)} aria-hidden="true">
            <svg viewBox="-125 -125 250 250">
              <g fill="none" stroke="currentColor">
                <circle r="116" strokeWidth=".6"/><circle r="110" strokeDasharray=".6 5.16" strokeWidth="7"/>
                <circle r="108" strokeDasharray="1 55.55" strokeWidth="15"/>
                <path d="M-123 0H123M0-123V123" opacity=".5" strokeWidth=".7"/>
                <circle r="95" strokeWidth=".7"/><circle r="91" strokeWidth=".4"/>
              </g>
              <g className="ev-reading-arm" fill="currentColor"><path d="M-4-115L0-124L4-115L0-102Z"/><circle cy="116" r="3"/></g>
            </svg>
            <Plate subject={source.plate}/>
          </figure>
          {/* Sample panels follow the `sources` order: corpus triage first (契约 16.1 / 17). */}
          <div className="ev-sample" hidden={index!==0}>
            <Reading name="历史对话初筛" current={a.corpusTriagedSegments} total={a.corpusTotalSegments} unit="段"
              hint={`从对话中筛出值得精读的片段 · 已选出 ${a.corpusHighValueSegments} 段`} />
            <div className="ev-row">
              <SfSelect<"newest" | "oldest"> value={props.corpusOrder} options={CORPUS_ORDER_OPTIONS}
                onChange={props.onCorpusOrder} ariaLabel="排序方式" />
              <label className="ev-row"><input type="checkbox" checked={props.includeSubagents}
                onChange={event => props.onIncludeSubagents(event.target.checked)} />含子代理</label>
            </div>
            <div className="ev-launch">
              <CorpusPullMenu busyId={busyId} disabled={manualLocked}
                onPull={(kind, count) => { setShowTasks(false); props.onPull(kind, count); }} />
              {auto("corpus_triage", "自动初筛历史对话")}
            </div>
            {autoStatus("corpus_triage")}
          </div>
          <div className="ev-sample" hidden={index!==1}>
            <Reading name="知识库分析" current={a.vaultAnalyzedDocs} total={a.vaultTotalDocs} unit="篇"
              hint="从知识库文档中提取候选经验" />
            <div className="ev-row ev-muted">待分析 {Math.max(0, a.vaultTotalDocs - a.vaultAnalyzedDocs).toLocaleString()} 篇</div>
            <div className="ev-launch">
              {launch("vault_analysis", `分析 ${BATCH_SIZE.vault_analysis} 篇`)}
              {auto("vault_analysis", "自动分析知识库文档")}
            </div>
            {autoStatus("vault_analysis")}
          </div>
          <div className="ev-sample" hidden={index!==2}>
            <Reading name="记忆与职能整理" current={memory?.processedCount ?? 0}
              total={memory?.itemCount ?? 0} unit="条"
              hint={memory ? `最近批次 · ${analysisPhaseLabel(memory.phase)}` : "从已有记忆中提炼可复用的做法"} />
            <div className="ev-row">{props.memoryCount != null && <span className="ev-muted">系统记忆 {props.memoryCount} 条</span>}</div>
            <div className="ev-launch">
              {launch("memory_consolidate", `整理 ${BATCH_SIZE.memory_consolidate} 条`)}
              {auto("memory_consolidate", "自动整理记忆与职能")}
            </div>
            {autoStatus("memory_consolidate")}
          </div>
        </section>
      )}
      {props.backfill}
      <section className="ev-panel">
        <div className="ev-toolbar ev-row">
          <div className="ev-filters" role="group" aria-label="后台状态">
            <button type="button" aria-pressed={!showTasks} onClick={() => setShowTasks(false)}>
              实时批次 {a ? batches.length : "—"}
            </button>
            <button type="button" aria-pressed={showTasks} onClick={() => setShowTasks(true)}>
              后台任务 {tasks?.length ?? "—"}
            </button>
          </div>
          <span className="ev-row ev-muted">
            {a && <>活跃批次 {batches.filter(isBatchLive).length}</>}
            {props.isPolling && <><StatusDot tone="accent" />每 1.5 秒刷新</>}
          </span>
          <button type="button" className="sf-btn sf-btn-primary sf-btn-sm ev-end" disabled={props.ticking}
            onClick={() => { setShowTasks(true); props.onTick(); }}>
            <Glyph name="play" /><BusyLabel busy={props.ticking} pending="执行中…">立即复盘</BusyLabel>
          </button>
        </div>
        {!showTasks ? (
          batches.length > 0 ? batches.map(batch => (
            <BatchRecord key={batch.batchId} batch={batch} busyId={busyId} onAbort={props.onAbort} onPull={props.onPull}
              pullBlocked={manualLocked} />
          )) : a && <QuietWater title="暂无分析记录">运行后可在这里查看进度。</QuietWater>
        ) : (
          <>
            {props.taskError}
            {tasks === null ? !props.taskError && <p className="ev-toolbar"><SfLoading variant="inline" label="正在读取后台任务…"/></p> :
              tasks.length === 0 ? <QuietWater title="暂无后台任务" /> :
              tasks.map(task => <TaskRecord key={task.taskId} task={task} />)}
          </>
        )}
      </section>
    </div>
  );
}
