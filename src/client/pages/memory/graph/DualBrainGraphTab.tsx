import { BusyLabel } from "../../../components/BusyLabel.tsx";
/**
 * Dual-Brain Side-by-Side Knowledge Graph Container (`src/client/pages/memory/graph/DualBrainGraphTab.tsx`).
 *
 * Left hemisphere: Human Brain (Personal Knowledge Base docs, wikilinks, tags).
 * Right hemisphere: AI Brain (Functions, structured memories, factual + weak structural edges).
 * Both sides hold strictly independent depth, focus node, and visual zoom state.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  superfishApi,
  type BrainGraphDepth,
  type DualBrainGraphDto,
} from "../../../api.ts";
import { graphStyle } from "./graphStyle.ts";
import { useRequestGuard } from "../../../hooks/useRequestGuard.ts";
import { BrainGraphPane } from "./BrainGraphPane.tsx";

export interface DualBrainGraphTabProps {
  readonly onOpenProvenance: (kind: string, id: string) => void;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
  readonly onOverviewChanged?: () => void;
}

export function DualBrainGraphTab(props: DualBrainGraphTabProps): ReactNode {
  const { onOpenProvenance, onError, onNotice, onOverviewChanged } = props;

  const [graph, setGraph] = useState<DualBrainGraphDto | null>(null);
  const [humanDepth, setHumanDepth] = useState<BrainGraphDepth>(1);
  const [aiDepth, setAiDepth] = useState<BrainGraphDepth>(1);
  const [humanFocusId, setHumanFocusId] = useState<string | null>(null);
  const [aiFocusId, setAiFocusId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [backfillingTags, setBackfillingTags] = useState<boolean>(false);
  const [buildingLinks, setBuildingLinks] = useState<boolean>(false);

  const reqGuard = useRequestGuard();

  const loadGraph = useCallback(async () => {
    const req = reqGuard.next();
    setLoading(true);
    const res = await superfishApi.getDualBrainGraph({
      humanDepth,
      aiDepth,
      humanFocusId,
      aiFocusId,
      maxNodesPerSide: 120,
    });
    if (!req.isCurrent()) return;
    setLoading(false);
    if (!res.ok) {
      onError({ code: res.code, message: `加载双脑图谱失败：${res.message}` });
      return;
    }
    onError(null);
    setGraph(res.data);
  }, [aiDepth, aiFocusId, humanDepth, humanFocusId, onError, reqGuard]);

  useEffect(() => {
    void loadGraph();
  }, [loadGraph]);

  const handleBackfillTags = async (): Promise<void> => {
    setBackfillingTags(true);
    onError(null);
    const res = await superfishApi.backfillVaultTags();
    setBackfillingTags(false);
    if (!res.ok) {
      onError({ code: res.code, message: `回填知识库标签失败：${res.message}` });
      return;
    }
    onNotice(`已完成知识库标签回填：扫描 ${res.data.docsScanned} 篇文档，新增 ${res.data.tagsInserted} 条标签关联。`);
    await loadGraph();
    onOverviewChanged?.();
  };

  const handleBuildLinks = async (): Promise<void> => {
    setBuildingLinks(true);
    onError(null);
    const res = await superfishApi.buildMemoryLinks({});
    setBuildingLinks(false);
    if (!res.ok) {
      onError({ code: res.code, message: `构建记忆关联边失败：${res.message}` });
      return;
    }
    const r = res.data.byRel;
    onNotice(
      `已构建记忆关联边：扫描 ${res.data.entriesScanned} 条记忆，新增 ${res.data.createdTotal} 条关联（版本取代 ${r.supersedes} · 血缘 ${r.provenance} · 语义 ${r.semantic} · 同域 ${r.same_scope}）。`,
    );
    await loadGraph();
    onOverviewChanged?.();
  };

  const [solo, setSolo] = useState<"ai" | "human" | null>(null);
  const [narrowView, setNarrowView] = useState<"human" | "ai" | "both">("human");
  const stats = graph?.stats;

  return (
    <div className="atlas-graph">
      <style>{graphStyle}</style>
      <div className="atlas-split">
        <div className="atlas-meta">拖动平移 · 方向键切换节点 · 点空白取消选择 · Esc 返回</div>
        <div className="atlas-pane-switch" role="group" aria-label="图谱布局">
          {([["human","人类大脑"],["ai","AI 大脑"],["both","上下对照"]] as const).map(([id, label]) =>
            <button type="button" key={id} aria-pressed={(solo ?? narrowView) === id}
              onClick={()=>{setSolo(null); setNarrowView(id);}}>{label}</button>
          )}
        </div>
        <div className="atlas-row">
          <button type="button" className="sf-btn sf-btn-sm" disabled={backfillingTags || loading}
            onClick={() => void handleBackfillTags()}>
            <BusyLabel busy={backfillingTags} pending="回填中…">回填知识库标签</BusyLabel>
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={buildingLinks || loading}
            onClick={() => void handleBuildLinks()}>
            <BusyLabel busy={buildingLinks} pending="构建中…">构建记忆关联边</BusyLabel>
          </button>
          <button type="button" className="sf-btn sf-btn-soft sf-btn-sm" disabled={loading}
            onClick={() => { void loadGraph(); onOverviewChanged?.(); }}>
            <BusyLabel busy={loading} pending="刷新中…">刷新图谱</BusyLabel>
          </button>
        </div>
      </div>
      <div className="atlas-brains" data-narrow={narrowView} data-solo={solo}>
        <BrainGraphPane
          sideKey="human"
          solo={solo === "human"} onSolo={()=>setSolo(solo ? null : "human")}
          title="人类大脑"
          subtitle={stats ? `${stats.humanTotalDocs} 文档 · ${stats.humanTotalLinks} 双链 · ${stats.humanTotalTags} 标签` : "个人知识库"}
          side={graph?.human ?? null}
          depth={humanDepth}
          focusId={humanFocusId}
          loading={loading}
          onDepthChange={setHumanDepth}
          onFocusChange={setHumanFocusId}
          onOpenProvenance={onOpenProvenance}
        />
        <BrainGraphPane
          sideKey="ai"
          solo={solo === "ai"} onSolo={()=>setSolo(solo ? null : "ai")}
          title="AI 大脑"
          subtitle={stats ? `${stats.aiTotalFunctions} 职能（已上线 ${stats.aiPublishedFunctions}） · ${stats.aiTotalMemories} 记忆 · ${stats.aiTotalLinks} 关联` : "职能与记忆"}
          side={graph?.ai ?? null}
          depth={aiDepth}
          focusId={aiFocusId}
          loading={loading}
          onDepthChange={setAiDepth}
          onFocusChange={setAiFocusId}
          onOpenProvenance={onOpenProvenance}
        />
      </div>
      <div className="atlas-row atlas-legend atlas-meta"><span>● 文档或记忆</span><span>◇ 职能</span><span>实线表示事实关联，虚线表示弱关联</span><span>节点越大，连接越多</span></div>
    </div>
  );
}
