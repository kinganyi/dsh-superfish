import { useEffect, useRef, useState, type ReactNode } from "react";
import { Feedback } from "../components/Feedback.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SfSelect } from "../components/SfSelect.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { localTime } from "./client.ts";
import { provenanceStyles } from "./styles.ts";
import { CompanionProvenancePanel } from "./CompanionProvenancePanel.tsx";
import {
  fetchCompanionForgetAudit,
  fetchCompanionModelCallAudit,
  isCompanionReadUnavailable,
  type CompanionForgetAuditRecord,
  type CompanionModelCallAuditItem,
} from "./provenance-client.ts";

export const FORGET_AUDIT_OUTCOME_LABEL: Readonly<Record<string, string>> = {
  ok: "成功",
  partial: "部分完成",
  failed: "失败",
};

export const MODEL_CALL_SOURCE_LABEL: Readonly<Record<string, string>> = {
  summary_manual: "手动摘要",
  summary_auto: "自动摘要",
  candidate_extract: "摘要候选提炼",
  self_suggest: "自我修订建议",
};

export const MODEL_CALL_OUTCOME_LABEL: Readonly<Record<string, string>> = {
  ok: "成功",
  error: "出错",
  aborted: "已中止",
  timeout: "超时",
};

const RECORD_KIND_LABEL: Readonly<Record<string, string>> = {
  memory: "长期记忆",
  commitment: "待办",
  reflection: "反思笔记",
  origin: "背景资料",
};

const AUDIT_LIMIT = 50;

type LoadPhase = "idle" | "loading" | "ready" | "error" | "unavailable";

interface ForgetAuditState {
  readonly phase: LoadPhase;
  readonly items: readonly CompanionForgetAuditRecord[];
  readonly count: number;
  readonly message: string;
}

interface ModelAuditState {
  readonly phase: LoadPhase;
  readonly items: readonly CompanionModelCallAuditItem[];
  readonly count: number;
  readonly message: string;
}

const EMPTY_FORGET: ForgetAuditState = { phase: "idle", items: [], count: 0, message: "" };
const EMPTY_MODEL: ModelAuditState = { phase: "idle", items: [], count: 0, message: "" };

function numberText(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "未知";
}

function tokenText(value: number | null | undefined): string {
  return value === null || value === undefined ? "未知" : String(value);
}

function ForgetAuditRow({ audit, onSource }: { readonly audit: CompanionForgetAuditRecord; readonly onSource: (recordId: string) => void }): ReactNode {
  const warnings = Array.isArray(audit.warnings) ? audit.warnings : [];
  const count = (value: unknown): number => Array.isArray(value) ? value.length : 0;
  return <li className="sf-audit-item" data-outcome={audit.outcome} data-partial={audit.partial ? "true" : undefined}>
    <div className="sf-audit-row-head">
      <strong>{audit.recordId}</strong>
      <span className="sf-audit-tag">{FORGET_AUDIT_OUTCOME_LABEL[audit.outcome] ?? audit.outcome}</span>
      {audit.partial && <span className="sf-audit-partial">部分完成，请留意</span>}
      {warnings.length > 0 && <span className="sf-audit-warn">有警告：{warnings.join("；")}</span>}
      <time dateTime={audit.at}>{localTime(audit.at)}</time>
    </div>
    <dl className="sf-audit-grid">
      <div><dt>recordKind</dt><dd>{audit.recordKind ? RECORD_KIND_LABEL[audit.recordKind] ?? audit.recordKind : "未知"}</dd></div>
      <div><dt>deleted</dt><dd>{audit.deleted ? "是" : "否"}</dd></div>
      <div><dt>partial</dt><dd>{audit.partial ? "是" : "否"}</dd></div>
      <div><dt>rolledBack</dt><dd>{audit.rolledBack ? "是" : "否"}</dd></div>
      <div><dt>errorCode</dt><dd>{audit.errorCode ?? "无"}</dd></div>
      <div><dt>stage</dt><dd>{audit.stage ?? "无"}</dd></div>
      <div><dt>核心记忆退出</dt><dd>{count(audit.retiredCoreMemoryIds)}</dd></div>
      <div><dt>核心记忆提案驳回</dt><dd>{count(audit.rejectedCoreMemoryProposalIds)}</dd></div>
      <div><dt>消息遗忘</dt><dd>{count(audit.forgottenMessageIds)}</dd></div>
      <div><dt>自我修订污点</dt><dd>{count(audit.taintedSelfRevisionIds)}</dd></div>
      <div><dt>摘要失效</dt><dd>{count(audit.invalidatedThreads)}</dd></div>
      <div><dt>摘要候选作废</dt><dd>{numberText(audit.invalidatedSummaryCandidateCount)}</dd></div>
      <div><dt>自我修订建议作废</dt><dd>{numberText(audit.invalidatedSelfSuggestionCount)}</dd></div>
    </dl>
    <div className="sf-audit-actions">
      <button type="button" className="sf-btn sf-btn-sm" onClick={() => onSource(audit.recordId)}>查看来源</button>
    </div>
  </li>;
}

function ForgetAuditSection(): ReactNode {
  const [state, setState] = useState<ForgetAuditState>(EMPTY_FORGET);
  const [sourceFor, setSourceFor] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = async (): Promise<void> => {
    if (state.phase === "loading") return;
    setState({ phase: "loading", items: [], count: 0, message: "" });
    try {
      const result = await fetchCompanionForgetAudit(AUDIT_LIMIT);
      if (!alive.current) return;
      if (!result.ok) {
        if (isCompanionReadUnavailable(result)) {
          setState({ phase: "unavailable", items: [], count: 0, message: "审计账本当前未启用。" });
          return;
        }
        setState({ phase: "error", items: [], count: 0, message: "遗忘审计暂时无法读取，请稍后重试。" });
        return;
      }
      const items = Array.isArray(result.data?.items) ? result.data.items : [];
      const count = typeof result.data?.count === "number" ? result.data.count : items.length;
      setState({ phase: "ready", items, count, message: "" });
    } catch {
      if (alive.current) setState({ phase: "error", items: [], count: 0, message: "遗忘审计暂时无法读取，请稍后重试。" });
    }
  };

  return <section className="sf-audit-section" aria-label="遗忘审计">
    <div className="sf-audit-head"><h3>遗忘审计</h3><span className="sf-audit-hint">只读 · 最新的在前 · 不能修改或删除</span></div>
    <div className="sf-audit-actions">
      <button type="button" className="sf-btn sf-btn-sm" disabled={state.phase === "loading"} onClick={() => void load()}>
        {state.phase === "loading" ? <SfLoading label="正在读取…" variant="compact" /> : "加载遗忘审计"}
      </button>
    </div>
    {state.phase === "error" && (
      <Feedback
        tone="danger"
        code="FORGET_AUDIT_LOAD_FAILED"
        message={state.message}
        onDismiss={() => setState((prev) => (prev.phase === "error" ? { ...prev, phase: "idle", message: "" } : prev))}
      />
    )}
    {state.phase === "unavailable" && <div className="sf-audit-hint">{state.message}</div>}
    {state.phase === "ready" && <>
      <div className="sf-audit-count">共 {state.count} 条{state.items.length < state.count ? ` · 仅显示最新 ${state.items.length} 条（共 ${state.count} 条）` : ""}</div>
      {state.items.length === 0
        ? <div className="sf-audit-empty">暂无遗忘审计记录。</div>
        : <ul className="sf-audit-list" aria-label="遗忘审计列表">
          {state.items.map((audit, index) => <ForgetAuditRow key={`${audit.seq}:${audit.auditId}:${index}`} audit={audit} onSource={setSourceFor} />)}
        </ul>}
    </>}
    {sourceFor !== null && <div className="sf-audit-provenance">
      <CompanionProvenancePanel key={sourceFor} recordId={sourceFor} autoLoad />
    </div>}
  </section>;
}

function ModelCallAuditRow({ item }: { readonly item: CompanionModelCallAuditItem }): ReactNode {
  return <li className="sf-audit-item" data-call-id={item.callId} data-outcome={item.outcome}>
    <div className="sf-audit-row-head">
      <strong>{item.callId}</strong>
      <span className="sf-audit-tag">{MODEL_CALL_SOURCE_LABEL[item.sourceKind] ?? item.sourceKind}</span>
      <span className="sf-audit-tag" data-outcome={item.outcome}>{MODEL_CALL_OUTCOME_LABEL[item.outcome] ?? item.outcome}</span>
    </div>
    <dl className="sf-audit-grid">
      <div><dt>callId</dt><dd>{item.callId}</dd></div>
      <div><dt>sourceKind</dt><dd>{item.sourceKind}</dd></div>
      <div><dt>sourceId</dt><dd>{item.sourceId ?? "无"}</dd></div>
      <div><dt>{"thread" + "Id"}</dt><dd>{item.threadId}</dd></div>
      <div><dt>provider</dt><dd>{item.provider}</dd></div>
      <div><dt>model</dt><dd>{item.model}</dd></div>
      <div><dt>startedAt</dt><dd>{localTime(item.startedAt)}</dd></div>
      <div><dt>finishedAt</dt><dd>{localTime(item.finishedAt)}</dd></div>
      <div><dt>durationMs</dt><dd>{numberText(item.durationMs)}</dd></div>
      <div><dt>outcome</dt><dd>{item.outcome}</dd></div>
      <div><dt>finishKind</dt><dd>{item.finishKind ?? "无"}</dd></div>
      <div><dt>errorCode</dt><dd>{item.errorCode ?? "无"}</dd></div>
      <div><dt>inputTokens</dt><dd>{tokenText(item.inputTokens)}</dd></div>
      <div><dt>outputTokens</dt><dd>{tokenText(item.outputTokens)}</dd></div>
      <div><dt>cacheReadTokens</dt><dd>{tokenText(item.cacheReadTokens)}</dd></div>
      <div><dt>cacheWriteTokens</dt><dd>{tokenText(item.cacheWriteTokens)}</dd></div>
      <div><dt>reasoningTokens</dt><dd>{tokenText(item.reasoningTokens)}</dd></div>
    </dl>
  </li>;
}

function ModelCallAuditSection(): ReactNode {
  const [state, setState] = useState<ModelAuditState>(EMPTY_MODEL);
  const [sourceKind, setSourceKind] = useState("");
  const [outcome, setOutcome] = useState("");
  const [threadFilter, setThreadFilter] = useState("");
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const load = async (): Promise<void> => {
    if (state.phase === "loading") return;
    setState({ phase: "loading", items: [], count: 0, message: "" });
    try {
      const result = await fetchCompanionModelCallAudit({
        limit: AUDIT_LIMIT,
        ...(sourceKind ? { sourceKind } : {}),
        ...(outcome ? { outcome } : {}),
        ...(threadFilter.trim() ? { threadId: threadFilter.trim() } : {}),
      });
      if (!alive.current) return;
      if (!result.ok) {
        if (isCompanionReadUnavailable(result)) {
          setState({ phase: "unavailable", items: [], count: 0, message: "审计账本当前未启用。" });
          return;
        }
        if (result.code === "MODEL_CALL_AUDIT_INVALID") {
          setState({ phase: "error", items: [], count: 0, message: "筛选条件无效，请调整后重试。" });
          return;
        }
        setState({ phase: "error", items: [], count: 0, message: "模型调用账本暂时无法读取，请稍后重试。" });
        return;
      }
      const items = Array.isArray(result.data?.items) ? result.data.items : [];
      const count = typeof result.data?.count === "number" ? result.data.count : items.length;
      setState({ phase: "ready", items, count, message: "" });
    } catch {
      if (alive.current) setState({ phase: "error", items: [], count: 0, message: "模型调用账本暂时无法读取，请稍后重试。" });
    }
  };

  const clearFilters = (): void => {
    setSourceKind("");
    setOutcome("");
    setThreadFilter("");
  };

  return <section className="sf-audit-section" aria-label="模型调用账本">
    <div className="sf-audit-head"><h3>模型调用账本</h3><span className="sf-audit-hint">只读 · 最新的在前 · 不能修改或删除</span></div>
    <p className="sf-audit-hint">只有调用编号、来源、耗时和 token 计数，没有提示词、回复或推理正文；这不是成功判据。</p>
    <div className="sf-audit-filters">
      <label className="sf-audit-field">调用来源
        <SfSelect ariaLabel="调用来源" value={sourceKind} onChange={setSourceKind}
          options={[{ value: "", label: "不限来源" }, ...Object.entries(MODEL_CALL_SOURCE_LABEL).map(([value, label]) => ({ value, label }))]} />
      </label>
      <label className="sf-audit-field">调用结果
        <SfSelect ariaLabel="调用结果" value={outcome} onChange={setOutcome}
          options={[{ value: "", label: "不限结果" }, ...Object.entries(MODEL_CALL_OUTCOME_LABEL).map(([value, label]) => ({ value, label }))]} />
      </label>
      <label className="sf-audit-field">会话标识
        <input className="sf-input" aria-label="会话标识" value={threadFilter} maxLength={128}
          onChange={(e) => setThreadFilter(e.target.value)} />
      </label>
      <button type="button" className="sf-btn sf-btn-sm" disabled={state.phase === "loading"} onClick={() => void load()}>
        {state.phase === "loading" ? <SfLoading label="正在读取…" variant="compact" /> : "加载模型调用账本"}
      </button>
      <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={clearFilters}>清筛选</button>
    </div>
    {state.phase === "error" && (
      <Feedback
        tone="danger"
        code="MODEL_CALL_AUDIT_LOAD_FAILED"
        message={state.message}
        onDismiss={() => setState((prev) => (prev.phase === "error" ? { ...prev, phase: "idle", message: "" } : prev))}
      />
    )}
    {state.phase === "unavailable" && <div className="sf-audit-hint">{state.message}</div>}
    {state.phase === "ready" && <>
      <div className="sf-audit-count">共 {state.count} 条{state.items.length < state.count ? ` · 仅显示最新 ${state.items.length} 条（共 ${state.count} 条）` : ""}</div>
      {state.items.length === 0
        ? <div className="sf-audit-empty">暂无模型调用账本记录。</div>
        : <ul className="sf-audit-list" aria-label="模型调用账本列表">
          {state.items.map((item, index) => <ModelCallAuditRow key={`${item.callId}:${index}`} item={item} />)}
        </ul>}
    </>}
  </section>;
}

export function CompanionAuditCenter({ onClose, embedded }: { readonly onClose: () => void; readonly embedded?: boolean }): ReactNode {
  const body = (<>
    <style>{provenanceStyles}</style>
    <div className="sf-audit" data-testid="companion-audit-center">
      <p className="sf-audit-lead">遗忘审计和模型调用账本都是只读记录。点按钮才会读取，这里没有修改入口。</p>
      <ForgetAuditSection />
      <ModelCallAuditSection />
    </div>
  </>);
  if (embedded) return body;
  return <SfDialog layoutKind="reader" open
    title="审计账本"
    description="只读 · 最新的在前 · 不能修改或删除"
    width={920}
    onClose={() => onClose()}
    headerActions={<span className="sf-self-pill">仅主人可见</span>}
  >{body}</SfDialog>;
}
