/**
 * `<MemoryIntakeDialog>` — onboarding phase-1 "录入记忆".
 *
 * Flow: pick a folder through the DSH native chooser -> explain read-only / filters / model cost /
 * sensitive handling -> explicit AI-analysis consent -> local inventory + per-file classification
 * and summary (background, pausable) -> explicit confirm -> Vault docs + memory entries + graph ->
 * real result entries (vault-doc / memory / library-shelf navigation).
 *
 * Every user-visible text is >= 15px (own scoped CSS, portal-safe), uses only theme variables,
 * avoids the discouraged color function and honorific pronoun, and renders all errors inline
 * with role="alert".
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import { apiUrl } from "../../agent/api.ts";
import { SfButton } from "../../components/ui/SfButton.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import type { MiItem, MiPickResponse, MiPreview, MiRunStatus } from "./types.ts";

export interface MemoryIntakeDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly apiBase?: string;
  readonly onOpenProject?: (key: string) => void;
  readonly onOpenSession?: (sessionId: string) => void;
  /** Polling interval while a run is processing (tests may shorten it). */
  readonly pollIntervalMs?: number;
}

const API_PREFIX = "/onboarding/phase1/memory";
const DEFAULT_API_BASE = "/superfish/api";
const PICK_TIMEOUT_MS = 0; // no client-side timeout: the operator may browse as long as needed
const DEFAULT_POLL_MS = 500;

class MiRequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = "MiRequestError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Normalize the injected API base for the phase-1 memory routes. The shell may pass the
 * sample-3 base `/superfish/api/v3`; these routes live outside `/v3`, otherwise the panel's
 * `/v3` dispatcher would swallow them. Trailing slashes, a trailing `/v3` (case-insensitive)
 * and empty values are normalized to `/superfish/api`.
 */
export function normalizeMemoryIntakeApiBase(apiBase?: string): string {
  let base = typeof apiBase === "string" ? apiBase.trim() : "";
  if (!base) return DEFAULT_API_BASE;
  base = base.replace(/\/+$/, "");
  if (base.toLowerCase().endsWith("/v3")) base = base.slice(0, -3);
  base = base.replace(/\/+$/, "");
  return base || DEFAULT_API_BASE;
}

async function requestMi<T>(
  apiBase: string | undefined,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: unknown; readonly timeoutMs?: number },
): Promise<T> {
  const controller = init.timeoutMs && init.timeoutMs > 0 && typeof AbortController === "function" ? new AbortController() : null;
  const timer = controller !== null
    ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, init.timeoutMs)
    : null;
  try {
    const res = await fetch(apiUrl(normalizeMemoryIntakeApiBase(apiBase), path), {
      method: init.method,
      cache: "no-store",
      credentials: "same-origin",
      ...(init.body !== undefined ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(init.body) } : {}),
      ...(controller !== null ? { signal: controller.signal } : {}),
    });
    let parsed: unknown = null;
    try { parsed = await res.json(); } catch { parsed = null; }
    const rec = parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
    if (!res.ok || rec?.["ok"] === false) {
      const errObj = rec && typeof rec["error"] === "object" && rec["error"] !== null
        ? (rec["error"] as Record<string, unknown>) : null;
      throw new MiRequestError(
        String(errObj?.["message"] ?? `请求未完成（${String(res.status)}）`),
        String(errObj?.["code"] ?? "REQUEST_FAILED"),
        res.status,
      );
    }
    if (rec !== null && "data" in rec) return rec["data"] as T;
    return parsed as T;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function errorText(err: unknown, fallback: string): string {
  if (err instanceof MiRequestError) return err.message || fallback;
  return fallback;
}

function kindLabel(kind: string): string {
  if (kind === "article") return "完整文档";
  if (kind === "structured") return "结构化资料";
  return "片段或对话";
}

function summaryStatusLabel(item: MiItem): string {
  if (item.summaryStatus === "ai") return "AI 摘要已生成";
  if (item.summaryStatus === "failed") return `摘要生成失败：${item.summaryError || "模型不可用"}`;
  return "未生成摘要（未开启 AI 分析）";
}

function categoryLabel(category: string): string {
  switch (category) {
    case "blacklist": return "黑名单或密钥文件";
    case "large": return "超过 512KB";
    case "unsupported": return "不支持的类型";
    case "unreadable": return "空白或不可读";
    case "sensitive": return "含敏感信息";
    case "unparseable": return "无法解析";
    case "duplicate": return "重复内容";
    default: return "其他";
  }
}

function statusLabel(status: string): string {
  switch (status) {
    case "running": return "整理中";
    case "paused": return "已暂停";
    case "ready_for_confirm": return "待确认写入";
    case "completed": return "已完成";
    case "rolled_back": return "已撤回";
    case "failed": return "已中断";
    case "budget_stopped": return "模型额度已到上限";
    default: return status;
  }
}

function analysisStatusLabel(status: string | null): string {
  if (!status) return "";
  if (status === "running") return "后台分析中";
  if (status === "done") return "已完成";
  if (status === "failed") return "分析失败";
  if (status === "aborted") return "已中止";
  return status;
}

const MI_CSS = `
.mi-panel .sf-dialog-body{font-size:15px}
.mi-panel .sf-ui-btn{font-size:15px;line-height:22px}
.mi-panel input[type="checkbox"]{width:18px;height:18px;flex:none;margin-top:2px;accent-color:var(--sf-accent,#075c63)}
.mi-root{display:flex;flex-direction:column;gap:16px;font-size:15px;line-height:1.6;color:var(--sf-ink,#17262f)}
.mi-root p,.mi-root li,.mi-root span,.mi-root strong,.mi-root label,.mi-root button,.mi-root h3,.mi-root h4{font-size:15px}
.mi-root h3{margin:0;font-size:17px;line-height:1.45;font-weight:650;color:var(--sf-ink,#17262f)}
.mi-root h4{margin:0;font-size:15px;line-height:1.45;font-weight:650;color:var(--sf-ink,#17262f)}
.mi-root p{margin:0;color:var(--sf-ink-2,#3d4f5b)}
.mi-muted{color:var(--sf-ink-2,#3d4f5b)}
.mi-card{display:flex;flex-direction:column;gap:10px;padding:14px;border:1px solid var(--sf-border,#dbe4e8);border-radius:12px;background:var(--sf-surface,#ffffff)}
.mi-card-subtle{background:var(--sf-surface-subtle,#f4f8fa)}
.mi-rules{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:4px;color:var(--sf-ink-2,#3d4f5b)}
.mi-chip-row{display:flex;flex-wrap:wrap;gap:6px}
.mi-chip{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;border:1px solid var(--sf-border,#dbe4e8);background:var(--sf-surface-well,#eef3f5);color:var(--sf-ink-2,#3d4f5b);font-size:15px;line-height:22px;white-space:nowrap}
.mi-chip-accent{border-color:var(--sf-accent-border,#9cc3c8);background:var(--sf-accent-soft,#e7f3f5);color:var(--sf-ink,#17262f)}
.mi-chip-warn{border-color:var(--sf-danger-border,#e5b6b0);background:var(--sf-danger-soft,#fbefed);color:var(--sf-danger,#ba392e)}
.mi-picked{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.mi-alert{padding:10px 12px;border-radius:10px;border:1px solid var(--sf-danger-border,#e5b6b0);background:var(--sf-danger-soft,#fbefed);color:var(--sf-danger,#ba392e);font-size:15px;line-height:1.55}
.mi-consent{display:flex;align-items:flex-start;gap:10px;cursor:pointer}
.mi-progress{height:10px;border-radius:999px;background:var(--sf-surface-well,#eef3f5);overflow:hidden;border:1px solid var(--sf-border,#dbe4e8)}
.mi-progress-fill{height:100%;background:var(--sf-accent,#075c63);border-radius:999px;transition:width .25s ease}
.mi-metrics{display:flex;flex-wrap:wrap;gap:6px 14px;color:var(--sf-ink-2,#3d4f5b)}
.mi-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}
.mi-row{display:flex;flex-direction:column;gap:4px;padding:10px 12px;border:1px solid var(--sf-border,#dbe4e8);border-radius:10px;background:var(--sf-surface,#ffffff)}
.mi-row-head{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.mi-row-title{font-weight:600;color:var(--sf-ink,#17262f);overflow-wrap:anywhere}
.mi-row-path{color:var(--sf-ink-2,#3d4f5b);overflow-wrap:anywhere}
.mi-row-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:2px}
.mi-error-text{color:var(--sf-danger,#ba392e);overflow-wrap:anywhere}
.mi-summary-box{margin:0;padding:8px 10px;border-left:3px solid var(--sf-accent-border,#9cc3c8);border-radius:8px;background:var(--sf-surface-subtle,#f4f8fa);color:var(--sf-ink,#17262f);overflow-wrap:anywhere}
.mi-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.mi-step-title{font-size:18px;font-weight:650;line-height:1.4}
.mi-stat-row{display:flex;flex-wrap:wrap;gap:8px 16px}
.mi-group{display:flex;flex-direction:column;gap:6px}
.mi-scroll{max-height:280px;overflow:auto;padding-right:4px}
@media (prefers-reduced-motion:reduce){
  .mi-panel *,.mi-panel *::before,.mi-panel *::after{animation:none !important;transition:none !important;scroll-behavior:auto !important}
}
`;

const footerBtn: CSSProperties = { fontSize: 15 };

export function MemoryIntakeDialog(props: MemoryIntakeDialogProps): ReactElement {
  const { open, apiBase } = props;
  const navigator = useSuperfishNavigator();
  const [picked, setPicked] = useState<{ handle: string; name: string } | null>(null);
  const [consent, setConsent] = useState(false);
  const [picking, setPicking] = useState(false);
  const [preview, setPreview] = useState<MiPreview | null>(null);
  const [status, setStatus] = useState<MiRunStatus | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [rollbackConfirm, setRollbackConfirm] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const reqSeq = useRef(0);
  // Stable start idempotency key per picked folder handle: retries after timeout/network
  // failure reuse it so the server returns the original run instead of starting a second one.
  const startReqRef = useRef<{ handle: string; id: string } | null>(null);
  const statusRef = useRef<MiRunStatus | null>(null);
  statusRef.current = status;
  const pickedRef = useRef<{ handle: string; name: string } | null>(null);
  pickedRef.current = picked;
  const runId = status?.runId ?? null;

  const refreshStatus = useCallback(async (id: string): Promise<MiRunStatus | null> => {
    try {
      const next = await requestMi<MiRunStatus | null>(apiBase, `${API_PREFIX}/runs/status?runId=${encodeURIComponent(id)}`, { method: "GET", timeoutMs: 20_000 });
      if (next && typeof next.runId === "string") {
        setStatus(next);
        return next;
      }
    } catch {
      // transient poll failure: keep the current view
    }
    return null;
  }, [apiBase]);

  // Restore the most relevant run when the dialog is (re)opened after being closed/unmounted.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setRestoring(true);
    void (async () => {
      try {
        const latest = await requestMi<MiRunStatus | null>(apiBase, `${API_PREFIX}/runs/latest`, { method: "GET", timeoutMs: 20_000 });
        if (cancelled) return;
        if (latest && typeof latest.runId === "string") {
          const curStatus = statusRef.current;
          const curPicked = pickedRef.current;
          // Correct the local view with the server's latest truth whenever a local run exists
          // (same run advanced or a newer/more relevant run took over) or the user has not
          // picked a folder in the meantime. Never clobber a freshly picked folder with an
          // unrelated older run.
          const samePickedFolder = curPicked !== null && curPicked.handle === latest.directoryName;
          if (curStatus !== null || curPicked === null || samePickedFolder) {
            setStatus(latest);
            setPicked({ handle: latest.directoryName, name: latest.folderLabel });
          }
        }
      } catch {
        // fresh install / no run yet: stay on the pick step
      } finally {
        if (!cancelled) setRestoring(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open, apiBase]);

  const running = status?.status === "running";
  useEffect(() => {
    if (!open || !running || !runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const interval = Math.max(40, props.pollIntervalMs ?? DEFAULT_POLL_MS);
    const tick = async (): Promise<void> => {
      if (stopped) return;
      try {
        const next = await requestMi<MiRunStatus | null>(apiBase, `${API_PREFIX}/runs/status?runId=${encodeURIComponent(runId)}`, { method: "GET", timeoutMs: 20_000 });
        if (stopped) return;
        if (next && typeof next.runId === "string") {
          setStatus(next);
          if (next.status === "running") {
            timer = setTimeout(() => { void tick(); }, interval);
            return;
          }
        } else {
          timer = setTimeout(() => { void tick(); }, interval * 2);
          return;
        }
      } catch {
        if (stopped) return;
        timer = setTimeout(() => { void tick(); }, interval * 2);
        return;
      }
      if (!stopped) timer = setTimeout(() => { void tick(); }, interval);
    };
    timer = setTimeout(() => { void tick(); }, interval);
    return () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [open, running, runId, apiBase, props.pollIntervalMs]);

  const resetToPick = (): void => {
    startReqRef.current = null;
    setPicked(null);
    setConsent(false);
    setPreview(null);
    setStatus(null);
    setRollbackConfirm(false);
    setError("");
  };

  const handlePick = async (): Promise<void> => {
    if (picking || busy) return;
    setPicking(true);
    setError("");
    try {
      const res = await requestMi<MiPickResponse>(apiBase, `${API_PREFIX}/directory/pick`, { method: "POST", body: {}, timeoutMs: PICK_TIMEOUT_MS });
      if (res && res.cancelled === true) {
        return;
      }
      if (res && typeof res.handle === "string" && res.handle) {
        startReqRef.current = null;
        setPicked({ handle: res.handle, name: typeof res.name === "string" && res.name ? res.name : "已选文件夹" });
        setConsent(false);
        setPreview(null);
        setStatus(null);
        setRollbackConfirm(false);
      } else {
        setError("系统文件夹选择没有返回有效结果，请重试。");
      }
    } catch (err) {
      setError(errorText(err, "没能打开系统文件夹选择器，请重试。"));
    } finally {
      setPicking(false);
    }
  };

  const handlePreview = async (): Promise<void> => {
    if (!picked || busy || picking) return;
    setBusy("preview");
    setError("");
    try {
      const res = await requestMi<MiPreview>(apiBase, `${API_PREFIX}/preview`, { method: "POST", body: { directoryName: picked.handle }, timeoutMs: 60_000 });
      setPreview(res && typeof res.totalFiles === "number" ? res : null);
    } catch (err) {
      setPreview(null);
      setError(errorText(err, "本地盘点暂时没有完成，请稍后重试。"));
    } finally {
      setBusy(null);
    }
  };

  const handleStart = async (): Promise<void> => {
    if (!picked || !consent || busy || picking) return;
    setBusy("start");
    setError("");
    const handle = picked.handle;
    let entry = startReqRef.current;
    if (!entry || entry.handle !== handle) {
      reqSeq.current += 1;
      entry = { handle, id: `mi-req-${String(Date.now())}-${String(reqSeq.current)}` };
      startReqRef.current = entry;
    }
    const clientRequestId = entry.id;
    try {
      const res = await requestMi<MiRunStatus>(apiBase, `${API_PREFIX}/runs/start`, {
        method: "POST",
        body: { directoryName: picked.handle, allowAiAnalysis: true, clientRequestId },
        timeoutMs: 120_000,
      });
      if (res && typeof res.runId === "string") {
        // The server has confirmed the run (including an idempotent replay of this request id).
        startReqRef.current = null;
        setStatus(res);
        setPreview(null);
        setRollbackConfirm(false);
      } else {
        setError("服务端没有返回任务编号，请重试。");
      }
    } catch (err) {
      setError(errorText(err, "没能开始整理，请稍后重试。"));
    } finally {
      setBusy(null);
    }
  };

  const handlePause = async (): Promise<void> => {
    if (!runId || busy) return;
    setBusy("pause");
    setError("");
    try {
      const res = await requestMi<MiRunStatus>(apiBase, `${API_PREFIX}/runs/pause`, { method: "POST", body: { runId }, timeoutMs: 20_000 });
      if (res && typeof res.runId === "string") setStatus(res);
    } catch (err) {
      setError(errorText(err, "暂停没有成功，请重试。"));
    } finally {
      setBusy(null);
    }
  };

  const handleResume = async (): Promise<void> => {
    if (!runId || busy) return;
    setBusy("resume");
    setError("");
    try {
      const res = await requestMi<MiRunStatus>(apiBase, `${API_PREFIX}/runs/resume`, { method: "POST", body: { runId }, timeoutMs: 20_000 });
      if (res && typeof res.runId === "string") setStatus(res);
    } catch (err) {
      setError(errorText(err, "继续没有成功，请重试。"));
    } finally {
      setBusy(null);
    }
  };

  const handleConfirm = async (): Promise<void> => {
    // A rolled-back run may still have documents available for another rollback, but it is
    // never a fresh confirm/write action. Keep this guard next to the request as well as in
    // the footer so a stale click can never POST runs/confirm for the wrong state.
    if (!runId || busy || status?.status !== "ready_for_confirm") return;
    setBusy("confirm");
    setError("");
    try {
      const res = await requestMi<MiRunStatus>(apiBase, `${API_PREFIX}/runs/confirm`, { method: "POST", body: { runId }, timeoutMs: 180_000 });
      if (res && typeof res.runId === "string") {
        setStatus(res);
        setRollbackConfirm(false);
      }
    } catch (err) {
      setError(errorText(err, "写入知识库没有完成，请重试；已经写入的内容不会重复导入。"));
      await refreshStatus(runId);
    } finally {
      setBusy(null);
    }
  };

  const handleRollback = async (): Promise<void> => {
    if (!runId || busy) return;
    setBusy("rollback");
    setError("");
    try {
      const res = await requestMi<MiRunStatus>(apiBase, `${API_PREFIX}/runs/rollback`, { method: "POST", body: { runId, confirmed: true }, timeoutMs: 60_000 });
      if (res && typeof res.runId === "string") {
        setStatus(res);
        setRollbackConfirm(false);
      }
    } catch (err) {
      setError(errorText(err, "撤回没有完成，请重试。"));
    } finally {
      setBusy(null);
    }
  };

  const openDoc = (docId: string): void => {
    try { navigator.navigate({ type: "vault-doc", docId }); } finally { props.onClose(); }
  };
  const openMemory = (entryId: string): void => {
    try { navigator.navigate({ type: "memory", entryId }); } finally { props.onClose(); }
  };
  const openLibrary = (segment: "docs" | "memories"): void => {
    try { navigator.navigate({ type: "library-shelf", segment }); } finally { props.onClose(); }
  };

  const st = status;
  const phase = st ? st.status : "idle";
  const counts = st?.counts;
  const graph = st?.graph;
  const committedItems = st ? st.items.filter((i) => i.outcome === "committed" || i.outcome === "updated") : [];
  const readyItems = st ? st.items.filter((i) => i.outcome === "ready") : [];
  const failedItems = st ? st.items.filter((i) => i.outcome === "failed") : [];
  const readyNewCount = readyItems.filter((i) => !i.needsUpdate).length;
  const readyUpdateCount = readyItems.filter((i) => i.needsUpdate).length;
  const committedCount = (counts?.added ?? 0) + (counts?.updated ?? 0);
  const hasCommits = committedItems.length > 0;
  const isPartial = phase === "ready_for_confirm" && hasCommits;
  const showResults = phase === "completed" || phase === "rolled_back" || isPartial;
  const skipSummary = st?.skipSummary ?? [];
  const percent = st ? Math.max(0, Math.min(100, st.progress.percent)) : 0;

  const renderSkipped = (): ReactNode => {
    if (!st || st.skipped.length === 0) return null;
    return (
      <section className="mi-card mi-card-subtle" data-testid="mi-skipped">
        <h3>单独列出的跳过与重复项（{String(st.skipped.length)}）</h3>
        <ul className="mi-list">
          {st.skipped.map((s, idx) => (
            <li key={`${s.category}-${s.relPath}-${String(idx)}`} className="mi-row">
              <div className="mi-row-head">
                <span className="mi-chip">{categoryLabel(s.category)}</span>
                <span className="mi-row-path">{s.relPath}</span>
              </div>
              <span className="mi-muted">{s.reason}{s.duplicateOf && s.duplicateOf !== s.relPath ? `（同：${s.duplicateOf}）` : ""}</span>
            </li>
          ))}
        </ul>
      </section>
    );
  };

  const renderProgress = (): ReactNode => {
    if (!st) return null;
    const items = st.items;
    return (
      <section className="mi-card" data-testid="mi-progress-card">
        <div className="mi-row-head">
          <span className="mi-step-title">整理中：{st.folderLabel}</span>
          <span className="mi-chip mi-chip-accent" data-testid="mi-status-chip">{statusLabel(st.status)}</span>
        </div>
        <p data-testid="mi-stage">{st.stageLabel}</p>
        <div className="mi-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)} data-testid="mi-progress">
          <div className="mi-progress-fill" style={{ width: `${String(percent)}%` }} />
        </div>
        <div className="mi-metrics" data-testid="mi-metrics">
          <span>共 {String(counts?.totalFiles ?? 0)} 项</span>
          <span>待整理 {String(counts?.candidates ?? 0)}</span>
          <span>已处理 {String(st.progress.processed)}</span>
          <span>跳过 {String(counts?.skipped ?? 0)}</span>
          <span>重复 {String(counts?.duplicate ?? 0)}</span>
          <span>摘要失败 {String(counts?.summaryFailed ?? 0)}</span>
        </div>
        {st.modelLabel ? <p className="mi-muted">模型：{st.modelLabel}{st.modelAvailable ? "" : "（不可用）"}</p> : null}
        {!st.directoryValid ? (
          <p className="mi-error-text" data-testid="mi-grant-invalid">资料夹授权已失效，请重新选择文件夹开始新的整理；已经写入的内容不会丢失。</p>
        ) : null}
        {st.status === "running" ? (
          <div className="mi-actions">
            <SfButton variant="secondary" data-testid="mi-pause" loading={busy === "pause"} disabled={busy !== null} onClick={() => { void handlePause(); }} style={footerBtn}>暂停</SfButton>
            <SfButton variant="secondary" data-testid="mi-close-bg" onClick={() => props.onClose()} style={footerBtn}>收起窗口，后台继续</SfButton>
          </div>
        ) : null}
        {st.status === "paused" || st.status === "budget_stopped" ? (
          <div className="mi-actions">
            <SfButton variant="primary" data-testid="mi-resume" loading={busy === "resume"} disabled={busy !== null || !st.directoryValid} onClick={() => { void handleResume(); }} style={footerBtn}>继续整理</SfButton>
            <SfButton variant="secondary" data-testid="mi-close-bg" onClick={() => props.onClose()} style={footerBtn}>收起窗口</SfButton>
          </div>
        ) : null}
        {st.status === "failed" ? (
          <div className="mi-actions">
            <SfButton variant="primary" data-testid="mi-restart" onClick={resetToPick} style={footerBtn}>重新选择文件夹</SfButton>
          </div>
        ) : null}
        {items.length > 0 ? (
          <div className="mi-group">
            <h4>已整理清单（{String(items.length)}）</h4>
            <ul className="mi-list mi-scroll" data-testid="mi-progress-items">
              {items.map((it) => (
                <li key={it.id} className="mi-row" data-testid={`mi-item-${it.id}`}>
                  <div className="mi-row-head">
                    <span className="mi-row-title">{it.title}</span>
                    <span className="mi-chip">{kindLabel(it.kind)}</span>
                    <span className={`mi-chip ${it.summaryStatus === "failed" ? "mi-chip-warn" : ""}`}>
                      {it.processed ? summaryStatusLabel(it) : "待整理"}
                    </span>
                    {it.outcome === "failed" ? <span className="mi-chip mi-chip-warn">失败</span> : null}
                  </div>
                  <span className="mi-row-path">{it.relPath}</span>
                  {it.summaryStatus === "ai" && it.summary ? <p className="mi-summary-box">{it.summary}</p> : null}
                  {it.error || it.commitError ? <span className="mi-error-text">{it.error || it.commitError}</span> : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {renderSkipped()}
      </section>
    );
  };

  const renderReady = (): ReactNode => {
    if (!st || st.status !== "ready_for_confirm") return null;
    return (
      <section className="mi-card" data-testid="mi-ready-card">
        <h3>确认写入知识库</h3>
        <div className="mi-stat-row" data-testid="mi-ready-counts">
          <span>将新增 {String(readyNewCount)} 篇</span>
          <span>将更新 {String(readyUpdateCount)} 篇</span>
          {committedCount > 0 ? <span>已写入 {String(committedCount)} 篇</span> : null}
          <span>重复 {String(counts?.duplicate ?? 0)} 项</span>
          <span>跳过 {String(counts?.skipped ?? 0)} 项</span>
          <span>失败 {String(counts?.failed ?? 0)} 项</span>
        </div>
        {readyItems.length === 0 && failedItems.length === 0 ? (
          <div className="mi-card mi-card-subtle" data-testid="mi-empty-ready">
            <strong>这次没有需要写入的新内容</strong>
            <p>所选文件夹里的资料要么已经在知识库中，要么被策略跳过。可以查看下方明细，或重新选择另一个文件夹。</p>
          </div>
        ) : null}
        {readyItems.length > 0 ? (
          <div className="mi-group">
            <h4>待写入清单（{String(readyItems.length)}）</h4>
            <ul className="mi-list mi-scroll" data-testid="mi-ready-list">
              {readyItems.map((it) => (
                <li key={it.id} className="mi-row" data-testid={`mi-ready-${it.id}`}>
                  <div className="mi-row-head">
                    <span className="mi-row-title">{it.title}</span>
                    <span className="mi-chip">{kindLabel(it.kind)}</span>
                    <span className="mi-chip mi-chip-accent">{it.needsUpdate ? "更新已有文档" : "新增文档"}</span>
                    <span className="mi-chip">{it.aiVisible ? "可被 AI 分析" : "仅本地保存"}</span>
                  </div>
                  <span className="mi-row-path">{it.relPath}</span>
                  {it.summaryStatus === "ai" && it.summary ? (
                    <p className="mi-summary-box">AI 摘要（AI 生成，原文为事实依据）：{it.summary}</p>
                  ) : it.summaryStatus === "failed" ? (
                    <p className="mi-error-text">摘要生成失败：{it.summaryError || "模型不可用"}。不会生成替代摘要，原文完整保留。</p>
                  ) : (
                    <p className="mi-muted">未生成摘要：本次未调用模型，原文完整保留。</p>
                  )}
                  {it.tags.length > 0 ? (
                    <div className="mi-chip-row">{it.tags.map((t) => <span key={t} className="mi-chip">#{t}</span>)}</div>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {failedItems.length > 0 ? (
          <div className="mi-group">
            <h4>未完成项（{String(failedItems.length)}）</h4>
            <ul className="mi-list" data-testid="mi-failed-list-ready">
              {failedItems.map((it) => (
                <li key={it.id} className="mi-row">
                  <span className="mi-row-title">{it.relPath}</span>
                  {it.summaryStatus === "failed" ? (
                    <span className="mi-error-text">摘要生成失败：{it.summaryError || "模型不可用"}。不会生成替代摘要，原文完整保留。</span>
                  ) : null}
                  <span className="mi-error-text">{it.commitError || it.error || "未完成"}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {renderSkipped()}
      </section>
    );
  };

  const renderResults = (): ReactNode => {
    if (!st || !showResults) return null;
    const graphData = graph;
    const rollbackStageLabel = st.status === "rolled_back"
      ? st.stageLabel.trim() || st.rollback.message?.trim() || statusLabel(st.status)
      : "";
    return (
      <>
        <section className="mi-card" data-testid="mi-results">
          <div className="mi-row-head">
            <span className="mi-step-title">{st.status === "rolled_back" ? rollbackStageLabel : isPartial ? "部分写入完成" : "写入结果"}</span>
            <span className="mi-chip mi-chip-accent" data-testid="mi-result-chip">{statusLabel(st.status)}</span>
          </div>
          <div className="mi-metrics" data-testid="mi-result-counts">
            <span>新增 {String(counts?.added ?? 0)} 篇</span>
            <span>更新 {String(counts?.updated ?? 0)} 篇</span>
            <span>新建记忆 {String(counts?.memoriesCreated ?? 0)} 条</span>
            <span>跳过 {String(counts?.skipped ?? 0)} 项</span>
            <span>重复 {String(counts?.duplicate ?? 0)} 项</span>
            <span>失败 {String(counts?.failed ?? 0)} 项</span>
          </div>
          <p>{st.stageLabel}</p>
          {st.rollback.message ? <p className="mi-muted" data-testid="mi-rollback-message">{st.rollback.message}</p> : null}
          {committedItems.length > 0 ? (
            <ul className="mi-list" data-testid="mi-docs-list">
              {committedItems.map((it) => (
                <li key={it.id} className="mi-row" data-testid={`mi-doc-${it.id}`}>
                  <div className="mi-row-head">
                    <span className="mi-row-title">{it.title}</span>
                    <span className="mi-chip">{kindLabel(it.kind)}</span>
                    {it.docVersion ? <span className="mi-chip">第 {String(it.docVersion)} 版</span> : null}
                    <span className="mi-chip mi-chip-accent">{it.aiVisible ? "可被 AI 分析" : "仅本地保存"}</span>
                    {it.updated ? <span className="mi-chip">更新</span> : null}
                  </div>
                  <span className="mi-row-path">{it.relPath}</span>
                  {it.summaryStatus === "ai" && it.summary ? <p className="mi-summary-box">AI 摘要（AI 生成，原文为事实依据）：{it.summary}</p> : null}
                  {it.summaryStatus === "failed" ? <p className="mi-error-text">摘要生成失败：{it.summaryError || "模型不可用"}；原文完整保留。</p> : null}
                  {it.memoryError ? <p className="mi-error-text">记忆条目写入失败：{it.memoryError}（文档已写入）</p> : null}
                  {it.commitError ? <p className="mi-error-text">{it.commitError}</p> : null}
                  <div className="mi-row-actions">
                    {it.docId ? (
                      <SfButton variant="secondary" size="sm" data-testid={`mi-open-doc-${it.id}`} onClick={() => openDoc(it.docId!)} style={footerBtn}>打开文档</SfButton>
                    ) : null}
                    {it.memoryEntryId ? (
                      <SfButton variant="secondary" size="sm" data-testid={`mi-open-memory-${it.id}`} onClick={() => openMemory(it.memoryEntryId!)} style={footerBtn}>查看记忆</SfButton>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
          {failedItems.length > 0 ? (
            <div className="mi-group">
              <h4>未完成项（{String(failedItems.length)}）——重试会只写入未完成项，已写入的内容按内容哈希复用回执</h4>
              <ul className="mi-list" data-testid="mi-failed-list">
                {failedItems.map((it) => (
                  <li key={it.id} className="mi-row">
                    <span className="mi-row-title">{it.relPath}</span>
                    <span className="mi-error-text">{it.commitError || it.error || "未完成"}</span>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="mi-actions">
            <SfButton variant="secondary" data-testid="mi-open-docs" onClick={() => openLibrary("docs")} style={footerBtn}>打开知识库文档</SfButton>
            <SfButton variant="secondary" data-testid="mi-open-memories" onClick={() => openLibrary("memories")} style={footerBtn}>打开记忆库</SfButton>
            <SfButton variant="secondary" data-testid="mi-restart" onClick={resetToPick} style={footerBtn}>再整理一个文件夹</SfButton>
          </div>
        </section>
        {graphData && (graphData.provenance.length > 0 || hasCommits) ? (
          <section className="mi-card mi-card-subtle" data-testid="mi-graph">
            <h3>知识关联（来自真实写入）</h3>
            <div className="mi-metrics" data-testid="mi-graph-stats">
              <span>主题标签 {String(graphData.tagCount)} 个</span>
              <span>文档链接 {String(graphData.docLinkCount)} 条</span>
              <span>记忆关联 {String(graphData.memoryLinkCount)} 条</span>
              <span>已由知识库分析 {String(graphData.analyzedDocCount)} 篇</span>
            </div>
            {graphData.tags.length > 0 ? (
              <div className="mi-chip-row" data-testid="mi-graph-tags">
                {graphData.tags.map((t) => <span key={t} className="mi-chip">#{t}</span>)}
              </div>
            ) : null}
            {graphData.provenance.length > 0 ? (
              <ul className="mi-list" data-testid="mi-provenance-list">
                {graphData.provenance.map((p) => (
                  <li key={p.docId} className="mi-row">
                    <div className="mi-row-head">
                      <span className="mi-row-title">来源文件 → 文档</span>
                    </div>
                    <span className="mi-row-path">{p.relPath} → {p.title}</span>
                    <span className="mi-muted">内容哈希 sha256:{p.contentSha256.slice(0, 16)}… · {p.aiVisible ? "可被 AI 分析" : "仅本地保存"}</span>
                    {p.tags.length > 0 ? (
                      <div className="mi-chip-row">{p.tags.map((t) => <span key={t} className="mi-chip">#{t}</span>)}</div>
                    ) : null}
                    {p.linkedTitles.length > 0 ? <span className="mi-muted">链接到：{p.linkedTitles.join("、")}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {graphData.uncertainRelations.length > 0 ? (
              <div className="mi-group" data-testid="mi-uncertain-relations">
                <h4>不确定关系（仅建议，未写入图谱）</h4>
                <ul className="mi-list">
                  {graphData.uncertainRelations.map((u, idx) => (
                    <li key={`${u.relPath}-${String(idx)}`} className="mi-muted">{u.relPath}：{u.target}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {st.analysis.note ? <p className="mi-muted" data-testid="mi-analysis-note">{st.analysis.note}{st.analysis.batchId && st.analysis.status ? `（${analysisStatusLabel(st.analysis.status)}${st.analysis.processedCount !== null ? `，已处理 ${String(st.analysis.processedCount)} 条` : ""}）` : ""}</p> : null}
          </section>
        ) : null}
        {st.rollback.available ? (
          <section className="mi-card" data-testid="mi-rollback-card">
            <h3>{st.status === "rolled_back" ? "继续撤回剩余文档" : "撤回本次写入"}</h3>
            <p>撤回只会移除本次新建且没有被改动过的文档；更新版本或已经改动的文档不会被撤回，AI 生成的记忆条目也不会自动删除。</p>
            {!rollbackConfirm ? (
              <div className="mi-actions">
                <SfButton variant="danger" data-testid={st.status === "rolled_back" ? "mi-rollback-resume" : "mi-rollback"} disabled={busy !== null} onClick={() => setRollbackConfirm(true)} style={footerBtn}>{st.status === "rolled_back" ? "继续撤回剩余文档" : "撤回本次写入"}</SfButton>
              </div>
            ) : (
              <div className="mi-actions">
                <SfButton variant="danger" data-testid="mi-rollback-confirm" loading={busy === "rollback"} disabled={busy !== null} onClick={() => { void handleRollback(); }} style={footerBtn}>{st.status === "rolled_back" ? "确认继续撤回" : "确认撤回"}</SfButton>
                <SfButton variant="secondary" data-testid="mi-rollback-cancel" disabled={busy !== null} onClick={() => setRollbackConfirm(false)} style={footerBtn}>取消</SfButton>
              </div>
            )}
          </section>
        ) : null}
      </>
    );
  };

  const renderPick = (): ReactNode => (
    <>
      <div className="mi-card" data-testid="mi-intro-card">
        <h3>把小文件夹里的资料录成记忆</h3>
        <p>选择一个本地文件夹，系统会只读其中的文本资料，整理后写入知识库文档与记忆。整理完先给你看清单，确认后才会写入。</p>
        <ul className="mi-rules" data-testid="mi-rules">
          <li>只读取你选中的这个文件夹，原文件不会被改动，不会访问文件夹外的路径。</li>
          <li>只处理 .md .txt .csv .json .yml .yaml；单个文件不超过 512KB，最多 5000 项。</li>
          <li>黑名单或密钥类文件、大文件、不支持的类型、含敏感信息或无法解析的文件会真实跳过并单独列出；重复内容按内容哈希去重。</li>
          <li>会使用 DSH 当前默认模型给非敏感资料分类、提取标题标签并生成摘要，每份资料一次模型调用，可能消耗模型额度。</li>
          <li>摘要会标明由 AI 生成，原文为事实依据并完整保留；模型不可用时会如实显示失败，不会编造摘要。</li>
        </ul>
      </div>
      <div className="mi-card">
        <div className="mi-picked">
          <SfButton variant="secondary" data-testid="mi-pick" loading={picking} disabled={picking || busy !== null} onClick={() => { void handlePick(); }} style={footerBtn}>
            {picking ? "请在系统窗口中选择…" : picked ? "重新选择文件夹" : "选择文件夹"}
          </SfButton>
          {picked ? <span data-testid="mi-picked"><strong>已选择：</strong>{picked.name}</span> : <span className="mi-muted">还没有选择文件夹。</span>}
        </div>
        {picked ? (
          <>
            <label className="mi-consent">
              <input type="checkbox" data-testid="mi-consent" checked={consent} disabled={busy !== null || picking} onChange={(e) => setConsent(e.target.checked)} />
              <span>允许 AI 读取并分析这个文件夹里的非敏感文档（用于生成摘要、标签与关联；会消耗模型额度）。敏感文件不会送入模型，知识库中这些资料会标记为可被 AI 分析。</span>
            </label>
            {!consent ? <p className="mi-muted" data-testid="mi-consent-hint">请先勾选上面的 AI 分析授权，再开始整理。</p> : null}
            <div className="mi-actions">
              <SfButton variant="secondary" data-testid="mi-preview" loading={busy === "preview"} disabled={busy !== null} onClick={() => { void handlePreview(); }} style={footerBtn}>只读盘点（不调用模型）</SfButton>
            </div>
            {preview ? (
              <div className="mi-card mi-card-subtle" data-testid="mi-preview-result">
                <strong>本地盘点结果</strong>
                <div className="mi-stat-row">
                  <span>共 {String(preview.totalFiles)} 项</span>
                  <span>可整理 {String(preview.candidates)} 项</span>
                  <span>跳过 {String(preview.skipped)} 项</span>
                  <span>重复 {String(preview.duplicate)} 项</span>
                </div>
                {preview.skipSummary.length > 0 ? (
                  <div className="mi-chip-row">
                    {preview.skipSummary.map((s) => <span key={s.category} className="mi-chip">{s.label} {String(s.count)}</span>)}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
        {restoring ? <p className="mi-muted">正在恢复上次的录入任务…</p> : null}
      </div>
    </>
  );

  const footer = ((): ReactNode => {
    if (phase === "running") {
      return (
        <>
          <SfButton variant="secondary" data-testid="mi-footer-close" onClick={() => props.onClose()} style={footerBtn}>收起窗口，后台继续</SfButton>
        </>
      );
    }
    if (phase === "paused" || phase === "budget_stopped") {
      return (
        <>
          <SfButton variant="secondary" data-testid="mi-footer-close" onClick={() => props.onClose()} style={footerBtn}>收起窗口</SfButton>
          <SfButton variant="primary" data-testid="mi-footer-resume" loading={busy === "resume"} disabled={busy !== null || !st?.directoryValid} onClick={() => { void handleResume(); }} style={footerBtn}>继续整理</SfButton>
        </>
      );
    }
    if (phase === "ready_for_confirm") {
      return (
        <>
          <SfButton variant="secondary" data-testid="mi-footer-close" disabled={busy !== null} onClick={() => props.onClose()} style={footerBtn}>稍后再确认</SfButton>
          <SfButton variant="primary" data-testid="mi-confirm" loading={busy === "confirm"} disabled={busy !== null} onClick={() => { void handleConfirm(); }} style={footerBtn}>
            {isPartial || failedItems.length > 0 ? `重试未完成项（${String(failedItems.length + readyItems.length)}）` : readyItems.length > 0 ? `确认写入知识库（${String(readyItems.length)} 项）` : "完成"}
          </SfButton>
        </>
      );
    }
    if (phase === "completed" || phase === "rolled_back" || phase === "failed") {
      return (
        <>
          <SfButton variant="secondary" data-testid="mi-footer-restart" onClick={resetToPick} style={footerBtn}>再整理一个文件夹</SfButton>
          <SfButton variant="primary" data-testid="mi-footer-close" onClick={() => props.onClose()} style={footerBtn}>关闭</SfButton>
        </>
      );
    }
    return (
      <>
        <SfButton variant="secondary" data-testid="mi-footer-close" disabled={picking || busy !== null} onClick={() => props.onClose()} style={footerBtn}>关闭</SfButton>
        <SfButton
          variant="primary"
          data-testid="mi-start"
          loading={busy === "start"}
          disabled={!picked || !consent || picking || busy !== null}
          onClick={() => { void handleStart(); }}
          style={footerBtn}
        >
          开始整理
        </SfButton>
      </>
    );
  })();

  return (
    <SfDialog
      open={open}
      layoutKind="review"
      panelClassName="mi-panel"
      title="录入记忆"
      description="只读选定文件夹，AI 分类并生成摘要，确认后写入知识库文档、记忆与知识关联。"
      width={900}
      onClose={() => props.onClose()}
      footer={footer}
      data-testid="mi-dialog"
    >
      <style>{MI_CSS}</style>
      <div className="mi-root" data-testid="mi-root">
        {error ? <div role="alert" className="mi-alert" data-testid="mi-alert">{error}</div> : null}
        {st ? (
          <div className="mi-card mi-card-subtle" data-testid="mi-run-head">
            <div className="mi-row-head">
              <span className="mi-step-title">{st.folderLabel}</span>
              <span className="mi-chip mi-chip-accent">{statusLabel(st.status)}</span>
              {st.allowAiAnalysis ? <span className="mi-chip">已授权 AI 分析非敏感文档</span> : <span className="mi-chip">未授权 AI 分析</span>}
            </div>
            {st.status === "ready_for_confirm" || st.status === "completed" || st.status === "rolled_back" || st.status === "paused" || st.status === "failed" || st.status === "budget_stopped" ? (
              <p data-testid="mi-run-stage">{st.stageLabel}</p>
            ) : null}
          </div>
        ) : null}
        {!st ? renderPick() : null}
        {st && (st.status === "running" || st.status === "paused" || st.status === "budget_stopped" || st.status === "failed") ? renderProgress() : null}
        {renderReady()}
        {showResults ? renderResults() : null}
      </div>
    </SfDialog>
  );
}
