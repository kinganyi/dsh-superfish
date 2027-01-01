/**
 * W24-M2 governance — Proactive material patrol panel.
 * Calls the real W2-C route /n1/w24/library-patrol/preview (GET/POST) only; every value shown
 * comes from that response (never a sample).
 */
import { useCallback, useState, type ReactNode } from "react";
import { fetchSuperfish } from "../../../api.ts";
import { SfLoading } from "../../../components/SfLoading.tsx";
import { W24_GOV_CSS } from "./styles.ts";
import { SfButton } from "../../../components/ui/SfButton.tsx";
import { SfInput } from "../../../components/ui/SfInput.tsx";

export interface MaterialPatrolPanelProps {
  readonly isActive?: boolean;
}

interface MaterialPatrolPacketView {
  readonly projectId: string;
  readonly existingDigest: string;
  readonly existingCount: number;
  readonly pendingCount: number;
  readonly canPropose: boolean;
  readonly instructions: string;
  readonly allowedKinds: readonly string[];
}

const KIND_LABEL: Record<string, string> = {
  machine: "服务器/主机",
  workspace: "工作区",
  dependency: "依赖",
  document: "文档",
  artifact: "成果物",
  service: "服务入口",
};

const KIND_REASON: Record<string, string> = {
  machine: "可长期复用的主机入口",
  workspace: "可长期复用的目录位置",
  dependency: "可长期复用的依赖信息",
  document: "可长期复用的重要文档",
  artifact: "可长期复用的成果文件",
  service: "可长期复用的服务入口",
};

export function MaterialPatrolPanel(props: MaterialPatrolPanelProps): ReactNode {
  const isActive = props.isActive !== false;
  const [projectId, setProjectId] = useState("");
  const [packet, setPacket] = useState<MaterialPatrolPacketView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    const id = projectId.trim();
    if (!id) {
      setError("请先填写项目标识。");
      return;
    }
    setLoading(true);
    setError(null);
    const res = await fetchSuperfish<MaterialPatrolPacketView>(
      `/n1/w24/library-patrol/preview?projectId=${encodeURIComponent(id)}`,
    );
    if (res.ok) setPacket(res.data);
    else setError(`巡检提示读取失败：${res.message}`);
    setLoading(false);
  }, [projectId]);

  if (!isActive) return <section className="w24-gov-root" data-setting-anchor="gov-patrol" aria-label="主动资料巡检" />;

  const digestParts = packet && packet.existingDigest.trim().length > 0
    ? packet.existingDigest.split(" ; ").filter((x) => x.trim().length > 0)
    : [];

  return (
    <section className="w24-gov-root" data-setting-anchor="gov-patrol" aria-label="主动资料巡检">
      <style>{W24_GOV_CSS}</style>
      <div className="w24-gov-card">
        <h3 className="w24-gov-title">主动资料巡检</h3>
        <p className="w24-gov-sub">先填写项目标识，再手动拉取一次巡检提示包。巡检只给提示，不会直接写入资料。</p>
        <div className="w24-gov-row">
          <label htmlFor="w24-gov-patrol-project">项目标识</label>
          <SfInput id="w24-gov-patrol-project"  value={projectId}
            onChange={(event) => setProjectId(event.target.value)} placeholder="输入项目标识" />
          <SfButton type="button"  disabled={loading} onClick={() => void load()}>
            {loading ? <SfLoading variant="compact" label="巡检中…" /> : "刷新巡检提示"}
          </SfButton>
        </div>
        {loading ? <p className="w24-gov-sub"><SfLoading variant="inline" label="正在读取巡检提示…" /></p> : null}
        {error ? (
          <div className="w24-gov-alert" role="alert">
            <span>{error}</span>
            <SfButton type="button"  onClick={() => void load()}>重试</SfButton>
          </div>
        ) : null}
        {packet ? (
          <>
            <p className="w24-gov-sub">
              项目 {packet.projectId} · 现有资料 {packet.existingCount} 条 · 待确认 {packet.pendingCount} 条 · {packet.canPropose ? "当前可以提议" : "当前暂不可提议"}
            </p>
            <h4 className="w24-gov-title">巡检建议条目与理由（可提议类别）</h4>
            <ul className="w24-gov-list">
              {packet.allowedKinds.map((kind) => (
                <li key={kind}>
                  <strong>{KIND_LABEL[kind] ?? kind}</strong> · {KIND_REASON[kind] ?? "服务端允许的巡检类别"}
                </li>
              ))}
            </ul>
            <h4 className="w24-gov-title">巡检说明</h4>
            <p className="w24-gov-pre">{packet.instructions}</p>
            <h4 className="w24-gov-title">现有资料摘要（查重依据）</h4>
            {digestParts.length === 0 ? <p className="w24-gov-sub">暂无现有资料摘要。</p> : (
              <ul className="w24-gov-list">
                {digestParts.map((part, index) => <li key={`${index}-${part}`}>{part}</li>)}
              </ul>
            )}
          </>
        ) : null}
      </div>
    </section>
  );
}
