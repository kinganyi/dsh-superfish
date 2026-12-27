import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BotEnhancementsClient,
  N1BotFunctionCard,
  N1BotFunctionOption,
  N1BotFunctionsView,
} from "../../../shared/n1-bot-overview-contract.ts";
import { FunctionImportPanel } from "./function-import-panel.tsx";
import { functionStatusLabel, revisionStatusLabel } from "./function-labels.ts";

function fileNameFor(card: N1BotFunctionCard): string {
  const base = (card.name || card.slug || card.functionId || "function").replace(/[\\/:*?"<>|\r\n]+/g, "_").trim();
  return `${base || "function"}-SKILL.md`;
}

function downloadMarkdown(name: string, text: string): void {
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
    <p className="n1e-line">擅长：{card.covers.length > 0 ? card.covers.join("、") : "—"}</p>
    <p className="n1e-line">不覆盖：{card.doesNotCover.length > 0 ? card.doesNotCover.join("、") : "—"}</p>
    {card.avoidText && <p className="n1e-line">避坑：{card.avoidText}</p>}
    <div className="n1e-line">验收要点：
      {card.acceptance.length > 0
        ? <ul className="n1e-acceptance">{card.acceptance.map((item, index) => <li key={index}>{item}</li>)}</ul>
        : <span>暂无验收要点</span>}
    </div>
    <p className="n1e-case-count">案例：金标 {counts.golden} · 反例 {counts.negative} · 校准 {counts.calibration} · 回归 {counts.regression}</p>
    {card.circuitBroken
      ? <p role="alert" className="n1e-circuit">已熔断：连续失败 {card.failureStreak} 次，职能已暂停</p>
      : card.failureStreak > 0 && <p className="n1e-streak">连续失败 {card.failureStreak} 次</p>}
    <div className="n1e-actions">
      <button type="button" className="n1e-btn" aria-label={`导出 SKILL.md - ${card.name}`}
        disabled={busy || exporting} onClick={onExport}>{exporting ? "正在导出…" : "导出 SKILL.md"}</button>
      <button type="button" className="n1e-btn" aria-label={`卸载职能 - ${card.name}`} disabled={busy} onClick={onUnmount}>卸载</button>
    </div>
    {exported !== undefined && <div className="n1e-export">
      <pre className="n1e-pre" style={{ fontSize: 15 }}>{exported}</pre>
      <button type="button" className="n1e-btn" aria-label={`下载 .md 文件 - ${card.name}`}
        onClick={() => downloadMarkdown(fileNameFor(card), exported)}>下载 .md 文件</button>
    </div>}
  </article>;
}

type LoadState = { botId: string; status: "loading" | "ready" | "failed"; data?: N1BotFunctionsView };

/** 伙伴详情内的职能全生命周期区（独立于旧「职能」文字区，旧区零改动）。 */
export function BotFunctionsSection({ botId, client }: { botId: string; client: BotEnhancementsClient }) {
  const sequence = useRef(0);
  const [state, setState] = useState<LoadState>({ botId, status: "loading" });
  const [options, setOptions] = useState<readonly N1BotFunctionOption[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [exporting, setExporting] = useState<string | null>(null);
  const [exported, setExported] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    const request = ++sequence.current;
    setState({ botId, status: "loading" });
    try {
      const data = await client.listBotFunctions(botId);
      if (request === sequence.current) setState({ botId, status: "ready", data });
    } catch {
      if (request === sequence.current) setState({ botId, status: "failed" });
    }
    try { setOptions(await client.listAvailableFunctions()); } catch { setOptions([]); }
  }, [botId, client]);
  useEffect(() => { void load(); return () => { sequence.current++; }; }, [load]);

  const current: LoadState = state.botId === botId ? state : { botId, status: "loading" };
  const data = current.status === "ready" ? current.data : undefined;

  async function mountSelected() {
    if (!selected) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await client.mountBotFunction(botId, selected);
      setNotice("已挂载，下一轮生效");
      setSelected("");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "挂载失败，请稍后重试");
    } finally { setBusy(false); }
  }

  async function unmount(card: N1BotFunctionCard) {
    setBusy(true); setError(""); setNotice("");
    try {
      await client.unmountBotFunction(botId, card.functionId);
      setNotice("已卸载");
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "卸载失败，请稍后重试");
    } finally { setBusy(false); }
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

  return <section className="n1e-section" aria-label="职能管理" style={{ fontSize: 15 }}>
    <h3 className="n1e-title">职能管理</h3>
    {current.status === "loading" && <p role="status" className="n1e-empty">正在读取职能管理…</p>}
    {current.status === "failed" && <div role="alert" className="n1e-error">
      职能管理读取失败
      <button type="button" aria-label="重试读取职能管理" onClick={() => void load()}>重试</button>
    </div>}
    {data && <>
      <div className="n1e-mount">
        <label className="n1e-label">挂载职能
          <select className="n1e-select" aria-label="选择要挂载的职能" value={selected} disabled={busy}
            onChange={(event) => setSelected(event.currentTarget.value)}>
            <option value="">请选择要挂载的职能</option>
            {options.map((option) => <option key={option.functionId} value={option.functionId}>{option.name}（{option.level}）</option>)}
          </select>
        </label>
        <button data-sf-cap="fn.mount" type="button" className="n1e-primary" aria-label="挂载职能到当前伙伴" disabled={!selected || busy}
          onClick={() => void mountSelected()}>挂载职能</button>
        {options.length === 0 && <span className="n1e-empty">暂无可挂载的职能</span>}
      </div>
      {notice && <p role="status" className="n1e-notice">{notice}</p>}
      {error && <p role="alert" className="n1e-error">{error}</p>}
      {data.functions.length === 0
        ? <p className="n1e-empty">这位伙伴还没有挂载职能。</p>
        : <div className="n1e-cards">{data.functions.map((card) => <FunctionCard key={card.functionId} card={card}
            busy={busy} exporting={exporting === card.functionId} exported={exported[card.functionId]}
            onExport={() => void exportCard(card)} onUnmount={() => void unmount(card)} />)}</div>}
      <FunctionImportPanel client={client} onPublished={load} />
    </>}
  </section>;
}
