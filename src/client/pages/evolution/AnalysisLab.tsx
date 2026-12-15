import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useId, useState, type ReactNode } from "react";
import type { AnalysisBatchDto, AnalysisOverviewDto, AnalysisGroupKindDto, AiTaskDto } from "../../api.ts";
import { Badge, LinearProgressBar, StatusDot } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import {
  AI_TASK_STATUS_META, ANALYSIS_GROUP_ZH, ANALYSIS_PHASE_META, labelAiTaskKind, labelParkReason, labelScopeShort,
} from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Glyph, QuietWater } from "./Shared.tsx";

export const BATCH_SIZE: Readonly<Record<AnalysisGroupKindDto, number>> = {
  vault_analysis: 10,
  corpus_triage: 50,
  corpus_distill: 20,
  memory_consolidate: 10,
};

const CORPUS_ORDER_OPTIONS: readonly SfSelectOption<"newest" | "oldest">[] = [
  { value: "newest", label: "最新对话优先", hint: "从最近会话向前粗筛" },
  { value: "oldest", label: "历史存量续跑", hint: "从最早会话断点续跑" },
];

function batchPercent(b: AnalysisBatchDto): number {
  if (b.itemCount <= 0) return b.status === "done" ? 100 : 0;
  return Math.min(100, Math.round((b.processedCount / b.itemCount) * 100));
}

export function isBatchLive(b: AnalysisBatchDto): boolean {
  return b.status === "running" || b.status === "queued";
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
}

function Gauge(props: { name: string; current: number; total: number; unit: string; hint: string }): ReactNode {
  const id = useId();
  const fraction = props.total > 0 ? Math.min(1, Math.max(0, props.current / props.total)) : 0;
  const pct = Math.round(fraction * 100);
  return (
    <div className="ev-gauge">
      <svg width="84" height="84" viewBox="0 0 100 100" aria-hidden="true">
        <defs><clipPath id={id}><circle cx="50" cy="50" r="41" /></clipPath></defs>
        <circle cx="50" cy="50" r="46" fill="none" stroke="currentColor" opacity=".18" strokeWidth="5" strokeDasharray="1.7 3.12" />
        <circle cx="50" cy="50" r="46" fill="none" stroke="currentColor" strokeWidth="5"
          transform="rotate(-90 50 50)" strokeDasharray={`${289 * fraction} 290`} />
        <g clipPath={`url(#${id})`}>
          <circle cx="50" cy="50" r="41" fill="currentColor" opacity=".055" />
          <g transform={`translate(0 ${97 - 94 * fraction})`}>
            <path className="ev-wave" d="M0 0 Q25 -10 50 0 T100 0 T150 0 T200 0 V100H0Z" opacity=".18" fill="currentColor" />
            <path className="ev-wave" d="M0 2 Q25 12 50 2 T100 2 T150 2 T200 2 V100H0Z" opacity=".16" fill="currentColor" />
          </g>
        </g>
        <text x="50" y="56" fill="var(--sf-ink)" textAnchor="middle" fontSize="19" fontWeight="700">{pct}%</text>
      </svg>
      <div>
        <strong>{props.name}</strong>
        <p aria-label={`${props.current} / ${props.total} ${props.unit}，${pct}%`}>
          <b>{props.current.toLocaleString()}</b> / {props.total.toLocaleString()} {props.unit}
        </p>
        <span className="ev-muted">{props.hint}</span>
      </div>
    </div>
  );
}

function BatchRecord({ batch: b, busyId, onAbort, onPull }: Pick<LabProps,"busyId" | "onAbort" | "onPull"> & {
  batch: AnalysisBatchDto;
}): ReactNode {
  const pct = batchPercent(b);
  const live = isBatchLive(b);
  const failed = b.status === "failed" || b.phase === "failed";
  const meta = ANALYSIS_PHASE_META[b.phase] ?? { label: b.phase, tone: "neutral" as const };
  return (
    <article className="ev-batch" data-live={live}>
      <div className="ev-stack">
        <div className="ev-row">
          <strong>{ANALYSIS_GROUP_ZH[b.groupKind] ?? b.groupKind}</strong>
          <Badge tone={meta.tone}>{meta.label}</Badge>
          <time dateTime={b.updatedAt}>{formatIso(b.updatedAt, "short")}</time>
        </div>
        <details className="ev-expand">
          <summary>
            <Glyph name="caret" size={13} />
            <span className="ev-clip">{b.currentLabel || meta.label}</span>
          </summary>
          <p>{b.currentLabel}</p>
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
        failed && <button className="sf-btn sf-btn-sm" type="button" disabled={busyId !== null}
          onClick={() => onPull(b.groupKind, BATCH_SIZE[b.groupKind])}>重试一批</button>}
    </article>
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
      {task.parkReason && <p className="ev-warning">{labelParkReason(task.parkReason)}</p>}
    </article>
  );
}

export function AnalysisLab(props: LabProps): ReactNode {
  const { analysis: a, busyId, tasks } = props;
  const [showTasks, setShowTasks] = useState(false);
  const batches = a?.recentBatches ?? [];
  const memory = batches.find(batch => batch.groupKind === "memory_consolidate");
  const launch = (kind: AnalysisGroupKindDto, label: string): ReactNode => (
    <button type="button" className="sf-btn sf-btn-sm" disabled={busyId !== null}
      onClick={() => { setShowTasks(false); props.onPull(kind, BATCH_SIZE[kind]); }}>
      <Glyph name="play" size={14} /><BusyLabel busy={busyId === `pull:${kind}`} pending="启动中…">{label}</BusyLabel>
    </button>
  );
  return (
    <>
      {a && (
        <section className="ev-panel ev-instruments" aria-label="发起分析">
          <div>
            <Gauge name="知识库分析" current={a.vaultAnalyzedDocs} total={a.vaultTotalDocs} unit="篇"
              hint="从文档只读样本中提取候选经验" />
            <div className="ev-row ev-muted">待分析 {Math.max(0, a.vaultTotalDocs - a.vaultAnalyzedDocs).toLocaleString()} 篇</div>
            <div className="ev-launch">{launch("vault_analysis", `拉取 ${BATCH_SIZE.vault_analysis} 篇`)}</div>
          </div>
          <div>
            <Gauge name="全域语料" current={a.corpusTriagedSegments} total={a.corpusTotalSegments} unit="段"
              hint={`已粗筛 · 高价值 ${a.corpusHighValueSegments} 段`} />
            <div className="ev-row">
              <SfSelect<"newest" | "oldest"> value={props.corpusOrder} options={CORPUS_ORDER_OPTIONS}
                onChange={props.onCorpusOrder} ariaLabel="语料拉取排序" />
              <label className="ev-row"><input type="checkbox" checked={props.includeSubagents}
                onChange={event => props.onIncludeSubagents(event.target.checked)} />含子代理</label>
            </div>
            <div className="ev-launch">
              {launch("corpus_triage", `粗筛 ${BATCH_SIZE.corpus_triage} 段`)}
              {launch("corpus_distill", `深炼 ${BATCH_SIZE.corpus_distill} 段`)}
            </div>
          </div>
          <div>
            <Gauge name="记忆整理与职能打磨" current={memory?.processedCount ?? 0}
              total={memory?.itemCount ?? 0} unit="条"
              hint={memory ? `最近批次 · ${ANALYSIS_PHASE_META[memory.phase]?.label ?? memory.phase}` : "暂无整理批次"} />
            <div className="ev-row">{props.memoryCount != null && <span className="ev-muted">系统记忆 {props.memoryCount} 条</span>}</div>
            <div className="ev-launch">
              {launch("memory_consolidate", `整理 ${BATCH_SIZE.memory_consolidate} 条`)}
            </div>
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
            <Glyph name="play" /><BusyLabel busy={props.ticking} pending="执行中…">触发一次后台复盘</BusyLabel>
          </button>
        </div>
        {!showTasks ? (
          batches.length > 0 ? batches.map(batch => (
            <BatchRecord key={batch.batchId} batch={batch} busyId={busyId} onAbort={props.onAbort} onPull={props.onPull} />
          )) : a && <QuietWater title="还没有分析批次">从上方选择样本来源，运行后可在这里查看进度或中止。</QuietWater>
        ) : (
          <>
            {props.taskError}
            {tasks === null ? !props.taskError && <p className="ev-toolbar">正在读取后台任务…</p> :
              tasks.length === 0 ? <QuietWater title="暂无后台任务">任务执行超时或配额不足时，任务会暂存待命。</QuietWater> :
              tasks.map(task => <TaskRecord key={task.taskId} task={task} />)}
          </>
        )}
      </section>
    </>
  );
}
