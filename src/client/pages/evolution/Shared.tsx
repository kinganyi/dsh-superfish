import type { ReactNode } from "react";
import type { DecisionProposalDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { ChevronRightIcon } from "../../components/Icons.tsx";

const ANALYSIS_GROUP_LABELS: Readonly<Record<string, string>> = {
  vault_analysis: "知识库分析",
  corpus_triage: "对话初筛",
  corpus_distill: "对话深度提炼",
  memory_consolidate: "记忆与职能整理",
};

export function analysisGroupLabel(kind: string): string {
  return ANALYSIS_GROUP_LABELS[kind] ?? "分析任务";
}

export function riskTierLabel(tier: string): string {
  if (tier === "low") return "低风险";
  if (tier === "medium") return "中风险";
  if (tier === "high") return "高风险";
  return "待评估";
}

const ANALYSIS_PHASE_LABELS: Readonly<Record<string, string>> = {
  queued: "已排队",
  running_llm: "模型分析中",
  reporting: "汇总中",
  done: "已完成",
  failed: "执行失败",
  aborted: "已中止",
};

export function analysisPhaseLabel(phase: string): string {
  return ANALYSIS_PHASE_LABELS[phase] ?? "处理中";
}

const PARK_REASON_LABELS: Readonly<Record<string, string>> = {
  llm_service_unavailable: "模型服务暂不可用",
  llm_route_unavailable: "暂无可用的模型",
  budget_exhausted: "后台任务已满，稍后继续",
  llm_timeout: "模型响应超时，稍后继续",
  timeout: "任务超时，稍后继续",
  rate_limited: "请求较多，稍后继续",
  worker_disposed: "后台任务已停止",
  no_model_configured: "未配置可用模型",
  stream_error: "模型响应中断",
};

export function parkReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "";
  const trimmed = reason.trim();
  if (trimmed in PARK_REASON_LABELS) return PARK_REASON_LABELS[trimmed]!;
  for (const [key, label] of Object.entries(PARK_REASON_LABELS)) {
    if (trimmed.startsWith(`${key}:`)) return label;
  }
  return "任务已暂停，稍后继续";
}

const paths = {
  triage: "M3 13 6 4h12l3 9v6H3z M3 13h5l2 3h4l2-3h5 M9 9h6",
  brewing: "M5 3h14M5 21h14M7 3v4c0 3 3 4 5 5-2 1-5 2-5 5v4M17 3v4c0 3-3 4-5 5 2 1 5 2 5 5v4M9 7h6M10 17h4",
  engine: "M5 3h14M9 3v7l-5 8q-1.5 3 2 3h12q3.5 0 2-3l-5-8V3M7 14h10M11 17h.1M13 8h.1",
  signals: "M2 13h4l4-9 4 16 3-10 2 3h3",
  preference: "M3 7h4m6 0h8M3 17h9m6 0h3M13 7a3 3 0 1 1-6 0 3 3 0 1 1 6 0M18 17a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  lesson: "M9 17c0-4-4-4-4-9a7 7 0 0 1 14 0c0 5-4 5-4 9z M10 21h4M10 9l2 2 2-2M12 11v5",
  procedure: "M4 3h6v6H4zM14 15h6v6h-6zM14 6h4v5m-8 7H6v-5",
  rule: "M12 2 3 6c0 9 3 13 9 16 6-3 9-7 9-16zM8 12l3 3 5-6",
  approval: "M12 3 1.5 21h21zM12 10v4m0 3v.2",
  source: "M11 7l2-2a5 5 0 1 1 7 7l-3 3M13 17l-2 2a5 5 0 1 1-7-7l3-3M9 15l6-6",
  edit: "M4 15 16 3q1-1 2 0l3 3q1 1 0 2L9 20l-6 1zM14 5l5 5M4 15l5 5",
  snooze: "M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  check: "m4 13 5 5L20 6",
  cross: "M6 6l12 12M6 18 18 6",
  refresh: "M20 10a8.5 8.5 0 0 0-15-4L3 9m0-6v6h6M4 14a8.5 8.5 0 0 0 15 4l2-3m0 6v-6h-6",
  plus: "M12 4v16M4 12h16",
  caret: "m9 6 6 6-6 6",
  back: "m15 6-6 6 6 6",
  play: "M6 4v16l14-8z",
  tag: "M3 3h9l10 10-9 9L3 12zM9 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0",
  document: "M4 2h11l5 5v15H4zM14 2v6h6M8 12h8m-8 4h5",
} as const;

export type GlyphName = keyof typeof paths;

export function Glyph({ name, size = 16 }: { name: GlyphName; size?: number }): ReactNode {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={paths[name]} />
    </svg>
  );
}

export function QuietWater({ title, children, actions }: {
  title: string;
  children?: ReactNode;
  actions?: ReactNode;
}): ReactNode {
  return (
    <div className="ev-quiet">
      <svg viewBox="0 0 172 86" width="172" height="86" aria-hidden="true" fill="none" stroke="currentColor">
        {[22, 32, 42].map((radius) => (
          <circle key={radius} cx="86" cy="44" r={radius} strokeDasharray="2 3" opacity={1 - radius / 48} />
        ))}
        <g strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 66q10-4 20 0t20 0 20 0 20 0 20 0 20 0 20 0 20 0M44 72q10-4 20 0t20 0 20 0 20 0" opacity=".55" />
          <g className="ev-boat">
            <path d="M86 18v33H62z" fill="currentColor" opacity=".32" />
            <path d="M90 26v25h18zM58 56h56l-8 7H66z" fill="currentColor" />
          </g>
          <path d="M27 23q5 0 7 4 2-4 7-4m-1-7q3 0 4 2 1-2 4-2" />
        </g>
      </svg>
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
      {actions && <div className="ev-row">{actions}</div>}
    </div>
  );
}

/** The absence of replay cases is not a successful replay. Keep that distinction visible. */
export function Evidence({ proposal: p }: { proposal: DecisionProposalDto }): ReactNode {
  const card = p.storyCard;
  const check = p.preflight;
  return (
    <section className="ev-evidence">
      <div className="ev-fact"><strong>来源</strong><p>{card.originStory}</p></div>
      <div className="ev-fact"><strong>证据</strong><p>{card.evidenceBasis}</p></div>
      <div className="ev-fact"><strong>影响</strong><p>{card.impactSummary}</p></div>
      {card.coldStartNote && (
        <div className="ev-warning"><Glyph name="approval" /><span>{card.coldStartNote}</span></div>
      )}
      <details className="ev-expand">
        <summary>
          <ChevronRightIcon size={14} />
          <strong>预检详情</strong>
          <span>{card.preflightSummary || card.preflightBadge || "查看预检结果"}</span>
        </summary>
        <div className="ev-stack">
          <div className="ev-row">
            <Badge tone={check?.passed ? "ok" : "neutral"}>{card.safetyBadge}</Badge>
            {card.preflightBadge && <Badge tone="accent">{card.preflightBadge}</Badge>}
          </div>
          {check && (
            <>
              <div className="ev-checks">
                <span>结构 <b>{check.structureOk ? "通过" : "未通过"}</b></span>
                <span>长度 <b>{check.sizeOk ? "通过" : "未通过"}</b></span>
                <span>冲突 <b>{check.conflictCount} 条</b></span>
                <span>案例回放 <b>{check.replayTotalCases
                  ? `${check.replayPassedCases}/${check.replayTotalCases} 通过` : "暂无案例"}</b></span>
              </div>
              {check.conflictSummary && <p>{check.conflictSummary}</p>}
              {!!check.replayUnverifiedCount && <p>未验证的案例共 {check.replayUnverifiedCount} 条</p>}
              {check.replayNote && <p>{check.replayNote}</p>}
              {check.replayFailedTitles?.map((title, index) => <p key={index}>回放失败 · {title}</p>)}
              {check.blockingReason && <p>{check.blockingReason}</p>}
            </>
          )}
          {p.tags && p.tags.length > 0 && (
            <div className="ev-row"><Glyph name="tag" />{p.tags.map(tag => <Badge key={tag}>{tag}</Badge>)}</div>
          )}
          {p.supersedesEntryId && <p>将取代旧条目</p>}
        </div>
      </details>
    </section>
  );
}
