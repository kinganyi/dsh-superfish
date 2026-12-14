import { useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type FunctionDetailDto, type FunctionRevisionDto } from "../../api.ts";
import { Badge, InlineConfirmButton } from "../../components/Primitives.tsx";
import { formatIso } from "../../utils/format.ts";

const gates = [["structure", "结构"], ["size", "规模"], ["replay", "案例回放"], ["no_regression", "无回归"]] as const;
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function samples(rev: FunctionRevisionDto) {
  const observed = rev.observedJson;
  if (typeof observed?.samples !== "number") return "暂无实测统计";
  return `${observed.samples} 次实测 · 成功 ${observed.successCount ?? "—"} · 失败 ${observed.failureCount ?? "—"}`;
}

export function RevisionEvidence({ fn, rev, dirty, busy, setBusy, onNotice, onReload, onError }: {
  fn: FunctionDetailDto;
  rev: FunctionRevisionDto;
  dirty: boolean;
  busy: boolean;
  setBusy: (action: string | null) => void;
  onNotice: (message: string | null) => void;
  onError: (error: { code: string; message: string } | null) => void;
  onReload: (id: string) => Promise<void>;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<boolean | null>(null);
  const [note, setNote] = useState("");
  const [executionId, setExecutionId] = useState("");
  const [confirm, setConfirm] = useState(false);
  const live = fn.revisions?.find(item => item.revisionId === fn.currentRevisionId);
  const current = rev.revisionId === fn.currentRevisionId;
  const rollback = !!live && !current && rev.status === "superseded" && !!rev.publishedAt;
  const trialable = ["draft", "proposed", "admitted", "published"].includes(rev.status);
  const policy = record(rev.gatesJson?._policy);
  const hasGates = gates.some(([key]) => typeof record(rev.gatesJson?.[key]).status === "string");
  const valid = rollback ? !!note.trim() : trialable && !dirty && result !== null;
  const submit = async () => {
    if (busy || !valid || !confirm) return;
    const action = rollback ? "rollback" : "outcome";
    setBusy(action);
    onError(null);
    onNotice(null);
    try {
      const response = await fetchSuperfish<{ deduplicated?: boolean; circuitBroken?: boolean }>(
        `/functions/${encodeURIComponent(fn.functionId)}/${action}`,
        jsonRequestInit(rollback
          ? { targetRevisionId: rev.revisionId, expectedCurrentRevisionId: fn.currentRevisionId, reason: note.trim() }
          : { revisionId: rev.revisionId, success: result, executionId: executionId.trim() || undefined, note: note.trim() }),
      );
      if (!response.ok) {
        onError({ code: response.code, message: response.message });
        return;
      }
      setOpen(false);
      setResult(null);
      setExecutionId("");
      setNote("");
      onNotice(rollback ? `已回滚至 v${rev.revision} 并重新上线。`
        : response.data.deduplicated ? "该执行记录已存在，未重复计入。"
        : response.data.circuitBroken ? "已记录本次失败，当前职能已熔断。"
        : `已记录 v${rev.revision} 的实测结果。`);
      await onReload(fn.functionId);
    } finally {
      setConfirm(false);
      setBusy(null);
    }
  };
  const actionLabel = rollback ? `回滚到 v${rev.revision}` : current ? "记录运行结果" : "记录试运行结果";
  return (
    <section className="sf-crew-form" aria-label="准入证据">
      <div className="sf-crew-row sf-crew-apart">
        <h3>准入证据 · v{rev.revision}</h3>
        {(trialable || rollback) && <button type="button" className="sf-btn sf-btn-sm" disabled={busy || dirty}
          aria-expanded={open} onClick={() => { setOpen(!open); setConfirm(false); setResult(null); }}>
          {open ? "收起" : actionLabel}
        </button>}
      </div>
      <div className="sf-crew-row">
        <strong>{samples(rev)}</strong>
        {!current && live && <span className="sf-crew-meta">当前 v{live.revision} · {samples(live)}</span>}
      </div>
      {hasGates ? <details className="sf-crew-manual">
        <summary>查看准入快照 {typeof policy.evaluatedAt === "string" && formatIso(policy.evaluatedAt, "minute")}</summary>
        {gates.map(([key, title]) => {
          const gate = record(rev.gatesJson?.[key]);
          return <div key={key} className="sf-crew-row sf-crew-log">
            <div className="sf-crew-row">{title}
              <Badge tone={gate.status === "pass" ? "ok" : gate.status === "fail" ? "danger" : "neutral"}>
                {gate.status === "pass" ? "通过" : gate.status === "fail" ? "未通过" : gate.status === "not_run" ? "未运行" : "未知"}
              </Badge>
            </div>
            {typeof gate.detail === "string" && <span className="sf-crew-meta">{gate.detail}</span>}
          </div>;
        })}
        <details><summary>原始证据</summary><pre className="sf-pre">{JSON.stringify(rev.gatesJson, null, 2)}</pre></details>
      </details> : <span className="sf-crew-meta">暂无准入快照。发布时由服务器检查结构、规模、案例回放及无回归。</span>}
      {rev.observedJson && Object.keys(rev.observedJson).length > 0 && <details className="sf-crew-manual">
        <summary>查看实际观测记录</summary><pre className="sf-pre">{JSON.stringify(rev.observedJson, null, 2)}</pre>
      </details>}
      {dirty && <span className="sf-crew-meta">请先保存修改，再对照已保存的版本记录试运行结果。</span>}
      {open && !dirty && (rollback || trialable) && <>
        {rollback ? <p className="sf-crew-danger">将替换当前 v{live?.revision}，恢复 v{rev.revision} 的正文和适用边界，重置连续失败次数并重新上线。服务器将核验发布快照。</p> : <>
          <p>仅记录已完成的真实执行，此处不会启动任务。{current ? "结果会影响连续失败次数和熔断状态。" : "候选版本试运行不影响线上熔断状态。"}</p>
          <div className="sf-crew-row" role="group" aria-label="实际结果">
            {[true, false].map(ok => <button key={String(ok)} type="button" className={`sf-btn sf-btn-sm${result === ok ? " sf-btn-primary" : ""}`}
              aria-pressed={result === ok} disabled={busy} onClick={() => { setResult(ok); setConfirm(false); }}>{ok ? "成功" : "失败"}</button>)}
          </div>
          <label className="sf-crew-field">执行 ID（选填，用于去重）
            <input className="sf-input" value={executionId} maxLength={200} disabled={busy}
              onChange={e => { setExecutionId(e.target.value); setConfirm(false); }}/>
          </label>
        </>}
        <label className="sf-crew-field">{rollback ? "回滚原因（必填，将写入审计）" : "实测说明（选填）"}
          <textarea className="sf-textarea" rows={2} maxLength={rollback ? 500 : 200} value={note} disabled={busy}
            onChange={e => { setNote(e.target.value); setConfirm(false); }}/>
        </label>
        <div className="sf-crew-row">
          <InlineConfirmButton label={actionLabel} confirmLabel={rollback ? `确认回滚 v${live?.revision} → v${rev.revision} 并上线`
            : `确认记录 v${rev.revision} 实测${result ? "成功" : "失败"}`}
            disabled={!valid} busy={busy} confirming={confirm} onConfirmingChange={setConfirm} onConfirm={submit}/>
        </div>
      </>}
    </section>
  );
}
