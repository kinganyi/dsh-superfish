import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { fetchSuperfish, type FunctionBriefDto } from "../../api.ts";
import type {
  BotEnhancementsClient,
  N1BotFunctionCard,
  N1BotFunctionsView,
} from "../../../shared/n1-bot-overview-contract.ts";
import { Plate } from "../../atelier/Print.tsx";
import { functionStatusLabel, revisionStatusLabel } from "./function-labels.ts";
import { SfLoading } from "../../components/SfLoading.tsx";

function fileNameFor(card: N1BotFunctionCard): string {
  const base = (card.name || card.slug || card.functionId || "function").replace(/[\\/:*?"<>|\r\n]+/g, "_").trim();
  return `${base || "function"}-SKILL.md`;
}

export function downloadMarkdown(name: string, text: string): void {
  try {
    const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  } catch {
    /* 无 Blob URL 的环境不支持下载，界面仍保留完整 Markdown 文本 */
  }
}

function FunctionCard({
  card, busy, exporting, exported, onExport, onUnmount,
}: {
  card: N1BotFunctionCard;
  busy: boolean;
  exporting: boolean;
  exported?: string;
  onExport: () => void;
  onUnmount: () => void;
}) {
  const counts = card.caseCounts;
  return <article className="n1e-card" data-status={card.status}>
    <div className="n1e-card-head">
      <h4>{card.name}</h4>
      <span className="n1e-level">{card.level}</span>
      <span className="n1e-status">{functionStatusLabel(card.status)}</span>
      <span className="n1e-version">v{card.revision}</span>
      <span className="n1e-revstatus">{revisionStatusLabel(card.revisionStatus)}</span>
    </div>
    <p className="n1e-summary">{card.summary}</p>
    <details><summary>适用范围与验收方法</summary><p className="n1e-line">擅长：{card.covers.length > 0 ? card.covers.join("、") : "—"}</p>
    <p className="n1e-line">不覆盖：{card.doesNotCover.length > 0 ? card.doesNotCover.join("、") : "—"}</p>
    {card.avoidText && <p className="n1e-line">避坑：{card.avoidText}</p>}
    <div className="n1e-line">验收要点：
      {card.acceptance.length > 0
        ? <ul className="n1e-acceptance">{card.acceptance.map((item, index) => <li key={index}>{item}</li>)}</ul>
        : <span>暂无验收要点</span>}
    </div>
    <p className="n1e-case-count">案例：金标 {counts.golden} · 反例 {counts.negative} · 校准 {counts.calibration} · 回归 {counts.regression}</p>
    </details>
    {card.circuitBroken
      ? <p role="alert" className="n1e-circuit">已熔断：连续失败 {card.failureStreak} 次，职能已暂停</p>
      : card.failureStreak > 0 && <p className="n1e-streak">连续失败 {card.failureStreak} 次</p>}
    <div className="n1e-actions">
      <button type="button" className="sf-btn sf-btn-sm" aria-label={`导出 SKILL.md - ${card.name}`}
        disabled={busy || exporting} onClick={onExport}>{exporting ? <SfLoading variant="compact" label="正在导出…" /> : "导出 SKILL.md"}</button>
      <button type="button" className="sf-btn sf-btn-sm" aria-label={`卸载职能 - ${card.name}`} disabled={busy} onClick={onUnmount}>卸载</button>
    </div>
    {exported !== undefined && <div className="n1e-export">
      <pre className="n1e-pre" style={{ fontSize: 15 }}>{exported}</pre>
      <button type="button" className="sf-btn sf-btn-sm" aria-label={`下载 .md 文件 - ${card.name}`}
        onClick={() => downloadMarkdown(fileNameFor(card), exported)}>下载 .md 文件</button>
    </div>}
  </article>;
}

type LoadState = { botId: string; status: "loading" | "ready" | "failed"; data?: N1BotFunctionsView };

type FunctionListState = { status: "loading" | "ready" | "failed"; items?: readonly FunctionBriefDto[]; error?: string };

/** 伙伴详情内的就地搜索下拉：候选来自职能库列表接口 GET /functions，选中已发布职能即直接挂载，不跳转到职能库。 */
function FunctionSearchPicker({ botId, mountedIds, busy, onMount }: {
  botId: string;
  mountedIds: ReadonlySet<string>;
  busy: boolean;
  onMount: (fn: FunctionBriefDto) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [reloadKey, setReloadKey] = useState(0);
  const [listState, setListState] = useState<FunctionListState>({ status: "loading" });
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [mountError, setMountError] = useState("");
  const [mountedHere, setMountedHere] = useState<readonly string[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const requestSeq = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // 每次展开都重新读取候选，保证状态与数量是最新的；live + 序号双保险，避免切换伙伴后旧响应串入。
  useEffect(() => {
    if (!open) return;
    let live = true;
    const request = ++requestSeq.current;
    setListState({ status: "loading" });
    void fetchSuperfish<FunctionBriefDto[]>("/functions")
      .then((result) => {
        if (!live || request !== requestSeq.current) return;
        if (!result.ok) {
          setListState({ status: "failed", error: result.message || result.code || "读取职能列表失败，请稍后重试" });
          return;
        }
        setListState({ status: "ready", items: Array.isArray(result.data) ? result.data : [] });
      })
      .catch((cause: unknown) => {
        if (!live || request !== requestSeq.current) return;
        setListState({ status: "failed", error: cause instanceof Error && cause.message ? cause.message : "读取职能列表失败，请稍后重试" });
      });
    return () => { live = false; };
  }, [open, reloadKey, botId]);

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDocumentMouseDown = (event: MouseEvent) => {
      const root = rootRef.current;
      if (root && event.target instanceof Node && !root.contains(event.target)) setOpen(false);
    };
    document.addEventListener("mousedown", onDocumentMouseDown);
    return () => document.removeEventListener("mousedown", onDocumentMouseDown);
  }, [open]);

  function handlePanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (!open || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation?.();
    setOpen(false);
    triggerRef.current?.focus();
  }

  function toggleOpen() {
    if (open) {
      setOpen(false);
      return;
    }
    setMountError("");
    setOpen(true);
  }

  async function mountOption(fn: FunctionBriefDto) {
    if (busy || pendingId !== null || fn.status !== "published" || mountedIds.has(fn.functionId) || mountedHere.includes(fn.functionId)) return;
    setPendingId(fn.functionId);
    setMountError("");
    try {
      await onMount(fn);
      if (!alive.current) return;
      setMountedHere((prev) => prev.includes(fn.functionId) ? prev : [...prev, fn.functionId]);
      setQ("");
    } catch (cause) {
      if (!alive.current) return;
      setMountError(cause instanceof Error && cause.message ? cause.message : "挂载失败，请稍后重试");
    } finally {
      if (alive.current) setPendingId(null);
    }
  }

  const needle = q.trim().toLowerCase();
  const candidates = listState.status === "ready"
    ? (listState.items ?? []).filter((fn) => !needle
      || fn.name.toLowerCase().includes(needle)
      || (fn.summary ?? "").toLowerCase().includes(needle)
      || fn.slug.toLowerCase().includes(needle))
    : [];
  const muted = "var(--sf-ink-2,#40515d)";

  return <div ref={rootRef} data-sf-local-escape={open ? "" : undefined} onKeyDown={open ? handlePanelKeyDown : undefined}
    style={{ position: "relative", display: "inline-flex", alignItems: "center", fontSize: 15 }}>
    <button ref={triggerRef} type="button" data-testid="bot-function-search-picker" aria-label="搜索职能挂载" aria-expanded={open}
      className="sf-btn sf-btn-sm" onClick={toggleOpen}
      style={{ fontSize: 15, whiteSpace: "nowrap", display: "inline-flex", alignItems: "center", gap: 6 }}>
      搜索职能挂载<span aria-hidden="true" style={{ fontSize: 15, lineHeight: 1 }}>▾</span>
    </button>
    {open && <div data-sf-local-escape="" role="group" aria-label="搜索并挂载职能" onKeyDown={handlePanelKeyDown}
      style={{
        position: "absolute", top: "calc(100% + 4px)", right: 0, zIndex: 40,
        width: 300, maxWidth: "min(90vw, 340px)",
        background: "var(--sf-surface,#ffffff)", color: "var(--sf-ink,#16242c)",
        border: "1px solid var(--sf-border,#dce6e9)", borderRadius: 10,
        boxShadow: "var(--sf-shadow-md,0 8px 24px rgba(0,0,0,0.14))", overflow: "hidden", fontSize: 15, lineHeight: 1.5, textAlign: "left",
      }}>
      <div style={{ padding: 8, borderBottom: "1px solid var(--sf-border,#dce6e9)" }}>
        <input ref={inputRef} type="text" value={q} data-testid="bot-function-picker-search"
          placeholder="搜索职能名称或用途…" aria-label="搜索可挂载职能"
          onChange={(event) => setQ(event.target.value)}
          style={{
            fontSize: 15, padding: "8px 10px", width: "100%", boxSizing: "border-box",
            border: "1px solid var(--sf-border-strong,var(--sf-border,#c8d2d7))", borderRadius: 8,
            background: "var(--sf-surface-well,#f4f7f8)", color: "var(--sf-ink,#16242c)", outline: "none",
          }} />
      </div>
      {mountError && <p role="alert" style={{ fontSize: 15, margin: 0, padding: "8px 10px 0", color: "var(--sf-danger,#b42318)" }}>{mountError}</p>}
      <div style={{ maxHeight: 260, overflowY: "auto", padding: 4 }}>
        {listState.status === "loading" && <p style={{ fontSize: 15, margin: 0, padding: "10px 8px", color: muted }}><SfLoading variant="inline" label="正在读取职能列表…" /></p>}
        {listState.status === "failed" && <div role="alert" style={{ fontSize: 15, color: "var(--sf-danger,#b42318)", padding: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ flex: "1 1 auto", minWidth: 0 }}>{listState.error || "读取职能列表失败，请稍后重试"}</span>
          <button type="button" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }} onClick={() => { setMountError(""); setReloadKey((value) => value + 1); }}>重试</button>
        </div>}
        {listState.status === "ready" && <>
          {candidates.length === 0 && <p style={{ fontSize: 15, margin: 0, padding: "10px 8px", color: muted }}>
            {needle ? "没有找到匹配的职能" : "职能库还没有职能"}
          </p>}
          {candidates.map((fn) => {
            const mounted = mountedIds.has(fn.functionId) || mountedHere.includes(fn.functionId);
            const published = fn.status === "published";
            const pending = pendingId === fn.functionId;
            const disabled = mounted || !published || pending || pendingId !== null || busy;
            const statusText = mounted ? "已挂载" : !published ? functionStatusLabel(fn.status) : pending ? "正在挂载…" : "挂载";
            return <button key={fn.functionId} type="button" data-testid={`bot-function-picker-option-${fn.functionId}`}
              data-state={mounted ? "mounted" : published ? "available" : fn.status}
              disabled={disabled} onClick={() => void mountOption(fn)}
              style={{
                display: "flex", width: "100%", alignItems: "center", justifyContent: "space-between", gap: 8,
                textAlign: "left", padding: "8px 10px", border: "0", borderRadius: 8, background: "transparent",
                color: "var(--sf-ink,#16242c)", font: "inherit", fontSize: 15,
                cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.74 : 1,
              }}>
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0, gap: 2, flex: "1 1 auto" }}>
                <strong style={{ fontSize: 15, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{fn.name}</strong>
                <span style={{ fontSize: 15, color: muted, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{fn.summary || "暂无用途说明"}</span>
              </span>
              <span style={{ fontSize: 15, flex: "none", whiteSpace: "nowrap", fontWeight: mounted || statusText === "挂载" ? 600 : 500, color: mounted || !published ? muted : statusText === "挂载" ? "var(--sf-btn-primary-bg,var(--sf-accent,#075c63))" : muted }}>{pending ? <SfLoading variant="compact" label="正在挂载…" /> : statusText}</span>
            </button>;
          })}
        </>}
      </div>
    </div>}
  </div>;
}

export function BotFunctionsSection({ botId, client, onChanged, readOnlySkills }: {
  readOnlySkills?:import("react").ReactNode;
  botId: string; client: BotEnhancementsClient; onChanged?: () => void; choose?:()=>void;
}) {
  const sequence = useRef(0);
  const [state, setState] = useState<LoadState>({ botId, status: "loading" });
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exported, setExported] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const activeBot = useRef(botId);
  activeBot.current = botId;

  const load = useCallback(async () => {
    const request = ++sequence.current;
    setState(prev => prev.botId === botId && prev.data ? prev : { botId, status: "loading" });

    try {
      const data = await client.listBotFunctions(botId);
      if (request === sequence.current) setState({ botId, status: "ready", data });
    } catch {
      if (request === sequence.current) setState({ botId, status: "failed" });
    }
  }, [botId, client]);
  useEffect(() => { void load(); return () => { sequence.current++; }; }, [load]);

  const current: LoadState = state.botId === botId ? state : { botId, status: "loading" };
  const data = current.status === "ready" ? current.data : undefined;
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3600);
    return () => window.clearTimeout(timer);
  }, [notice]);

  async function unmount(card: N1BotFunctionCard) {
    setBusy(true); setError(""); setNotice("");
    try {
      await client.unmountBotFunction(botId, card.functionId);
      onChanged?.();
      setNotice("已卸载");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "卸载失败，请稍后重试");
    } finally { setBusy(false); }
  }

  async function mountFunction(fn: FunctionBriefDto): Promise<void> {
    const targetBot = botId;
    setBusy(true); setError(""); setNotice("");
    try {
      await client.mountBotFunction(targetBot, fn.functionId);
      if (activeBot.current !== targetBot) return;
      onChanged?.();
      setNotice("挂载成功");
      await load();
    } finally {
      setBusy(false);
    }
  }

  async function exportCard(card: N1BotFunctionCard) {
    setExporting(card.functionId); setError("");
    try {
      const result = await client.exportFunctionMarkdown(card.functionId);
      setExported((prev) => ({ ...prev, [card.functionId]: result.markdown }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "导出失败，请稍后重试");
    } finally { setExporting(null); }
  }

  const mountedIds = new Set((data?.functions ?? []).map((card) => card.functionId));

  return <section className="n1e-section" aria-label="职能管理" style={{ fontSize: 15 }}>
    <div className="fn-collection"><h3>已挂载职能</h3>
      {data && <FunctionSearchPicker key={botId} botId={botId} mountedIds={mountedIds} busy={busy} onMount={mountFunction} />}
    </div>
    {current.status === "loading" && <div className="n1e-empty"><SfLoading variant="block" label="正在读取职能管理…" /></div>}
    {current.status === "failed" && <div role="alert" className="n1e-error">
      职能管理读取失败
      <button type="button" className="sf-btn sf-btn-sm" aria-label="重试读取职能管理" onClick={() => void load()}>重试</button>
    </div>}
    {data && <>
      {notice && <p role="status" className="n1b-toast">{notice}</p>}
      {error && <p role="alert" className="n1e-error">{error}</p>}
      {data.functions.length === 0
        ? readOnlySkills || <div className="fn-quiet"><Plate subject="trunk" size={215}/><strong>还没有挂载职能</strong>
            <p>搜索并选择一项职能，直接挂载给这位伙伴；也可以先查看职能的工作方法、用例和版本再决定。</p>
          </div>
        : <div className="n1e-cards">{data.functions.map((card) => <FunctionCard key={card.functionId} card={card}
            busy={busy} exporting={exporting === card.functionId} exported={exported[card.functionId]}
            onExport={() => void exportCard(card)} onUnmount={() => void unmount(card)} />)}</div>}

    </>}
  </section>;
}
