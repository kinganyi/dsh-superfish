import { Plate } from "../../../atelier/Print.tsx";
/**
 * W3 设置与备份中心 · 设备与执行器探测帮配（K9）。
 *
 * 打开页面只读 GET /w3/storage/runtime/state（不 spawn 外部进程）；只有用户点击
 * 「探测本机运行环境」才 POST /w3/storage/runtime/environment/probe（Node/Python/Git/npm 版本）
 * 与 POST /w3/storage/runtime/probe（K9 RuntimeCatalogService 真实探测）。
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { tailPath } from "../../../utils/format.ts";
import { w3StorageApi, type W3RuntimeState } from "./api.ts";
import { W3_STORAGE_CSS } from "./styles.ts";
import { AgentLinkSettings } from "../../../agent-link/AgentLinkSettings.tsx";
import { SfButton } from "../../../components/ui/SfButton.tsx";

export interface RuntimeProbePanelProps {
  readonly isActive?: boolean;
}

export function RuntimeProbePanel(props: RuntimeProbePanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [state, setState] = useState<W3RuntimeState | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [lastRunSummary, setLastRunSummary] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    const res = await w3StorageApi.runtimeState();
    setLoading(false);
    if (!res.ok) {
      setError(res.message);
      return;
    }
    setState(res.data);
  }, []);

  useEffect(() => {
    if (isActive) void load();
  }, [isActive, load]);

  const probe = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    const [envRes, runtimeRes] = await Promise.all([
      w3StorageApi.environmentProbe(),
      w3StorageApi.runtimeProbe(),
    ]);
    setBusy(false);
    const problems: string[] = [];
    if (!envRes.ok) problems.push(`本机运行环境探测失败：${envRes.message}`);
    if (!runtimeRes.ok) problems.push(`执行器运行探测失败：${runtimeRes.message}`);
    if (problems.length > 0) setError(problems.join("；"));
    if (envRes.ok) {
      setNotice(`本机运行环境探测完成：未检测到 ${envRes.data.missingCount} 项。`);
    }
    if (runtimeRes.ok) {
      const summary = (runtimeRes.data as { summary?: { messageZh?: string } }).summary;
      if (summary?.messageZh) setLastRunSummary(summary.messageZh);
    }
    await load();
  };

  const env = state?.environment ?? null;
  const nodes = state?.nodes ?? [];
  const probeRuns = state?.probeRuns ?? [];
  const executors = state?.executors ?? [];

  return (
    <section className="w3s-root" aria-label="设备与执行器探测帮配">
      <style>{W3_STORAGE_CSS}</style>
      <div className="w3s-card sf-dive" aria-busy={busy}>
        <div className="sf-submarine">
          <Plate subject="vessel" />
        </div>
        <div className="sf-dive-log">
          <strong className="w3s-title">{env ? "本机上次检测结果" : "查找可用的工具和设备"}</strong>
          <p className="w3s-sub">检查 Node、Python、Git 和 npm，并测试已登记的运行节点与执行器。只有你点下按钮后才会运行检测。</p>
          <SfButton variant="primary" type="button"  disabled={busy || loading} onClick={() => void probe()}>
            {busy ? <SfLoading variant="compact" label="正在探测本机运行环境…" /> : "探测本机运行环境"}
          </SfButton>
        </div>
        {error && <div role="alert" className="w3s-alert">{error}</div>}
        {notice && <div role="status" className="w3s-ok">{notice}</div>}
        {lastRunSummary && <div className="w3s-sub">本次探测汇总：{lastRunSummary}</div>}
      </div>

      <div className="w3s-card" data-setting-anchor="probe-runtime">
        <strong className="w3s-title">本机工具链探测结果</strong>
        {!env ? (
          <div className="w3s-sub">{loading ? <SfLoading variant="compact" label="读取中…" /> : "尚未探测：点击上方「探测本机运行环境」生成结果。"}</div>
        ) : (
          <>
            <table className="w3s-table">
              <thead><tr><th>运行时</th><th>版本</th><th>状态</th><th>路径</th></tr></thead>
              <tbody>
                {env.items.map((item) => (
                  <tr key={item.id}>
                    <td>{item.name}</td>
                    <td>{item.available ? `v${String(item.version ?? "").replace(/^v/, "")}` : "未检测到"}</td>
                    <td>{item.available ? <span className="w3s-ok">可用</span> : <span className="w3s-bad">未检测到</span>}</td>
                    <td className="w3s-mono">{item.available ? tailPath(item.path, 3, true) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <ul className="w3s-list">
              {env.suggestions.map((s) => (
                <li key={s.id}>{s.text}</li>
              ))}
            </ul>
            <div className="w3s-sub">探测时间 {env.probedAt} · 平台 {env.platform} {env.arch}</div>
          </>
        )}
      </div>

      <div className="w3s-card" data-setting-anchor="probe-agents">
        <strong className="w3s-title">设备和执行器</strong>
        <div className="w3s-sub">已登记运行节点 {nodes.length} 个 · 探测记录 {probeRuns.length} 条 · 执行器 {executors.length} 个</div>
        {nodes.length > 0 && (
          <table className="w3s-table">
            <thead><tr><th>节点</th><th>类型</th><th>状态</th><th>能力</th></tr></thead>
            <tbody>
              {nodes.map((n, i) => (
                <tr key={String(n.nodeId ?? i)}>
                  <td>{String(n.label ?? n.nodeId ?? "")}</td>
                  <td>{String(n.kind ?? "")}</td>
                  <td>{String(n.status ?? "unknown")}</td>
                  <td className="w3s-mono">{Array.isArray(n.capabilities) ? n.capabilities.join("、") : ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {probeRuns.length > 0 && (
          <div className="w3s-sub">
            最近一次探测：{String((probeRuns[0] as { summary?: { messageZh?: string } })?.summary?.messageZh ?? probeRuns[0]?.status ?? "")}
          </div>
        )}
        {executors.length > 0 && (
          <table className="w3s-table">
            <thead><tr><th>执行器</th><th>类型</th><th>可用状态</th><th>命令</th></tr></thead>
            <tbody>
              {executors.map((e, i) => (
                <tr key={String(e.executorId ?? i)}>
                  <td>{String(e.name ?? e.executorId ?? "")}</td>
                  <td>{String(e.kind ?? "")}</td>
                  <td>{String(e.lastProbeStatus ?? "unknown")}</td>
                  <td className="w3s-mono">{tailPath(e.command, 3, true)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {nodes.length === 0 && probeRuns.length === 0 && executors.length === 0 && (
          <div className="w3s-sub">探测时会登记本机，其他设备可在「连接与外发」中添加。</div>
        )}
      </div>
      <AgentLinkSettings isActive={isActive} />
    </section>
  );
}
