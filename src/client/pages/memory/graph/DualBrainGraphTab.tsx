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
import { Badge } from "../../../components/Primitives.tsx";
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

  const stats = graph?.stats;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 0, height: "100%", minHeight: 0 }}>
      {/* Flush Dual-Brain Telemetry & Action Strip */}
      <div className="sf-tech-head" style={{ flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
          <span className="sf-tech-code">DUAL.BRAIN</span>
          <strong style={{ fontSize: 16 }}>左右半脑认知图谱</strong>
          {stats ? (
            <>
              <Badge tone="ok">
                人类左脑：{stats.humanTotalDocs} 文档 · {stats.humanTotalLinks} 双链 · {stats.humanTotalTags} 标签
              </Badge>
              <Badge tone="accent">
                AI 右脑：{stats.aiTotalFunctions} 职能（已上线 {stats.aiPublishedFunctions}）· {stats.aiTotalMemories} 记忆 · {stats.aiTotalLinks} 关联边
              </Badge>
            </>
          ) : (
            <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>正在汇总双脑统计…</span>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            disabled={backfillingTags || loading}
            onClick={() => void handleBackfillTags()}
          >
            {backfillingTags ? "回填中…" : "回填知识库标签"}
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-soft sf-btn-sm"
            disabled={buildingLinks || loading}
            onClick={() => void handleBuildLinks()}
          >
            {buildingLinks ? "构建中…" : "构建记忆关联边"}
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            disabled={loading}
            onClick={() => void loadGraph()}
          >
            {loading ? "刷新中…" : "刷新图谱"}
          </button>
        </div>
      </div>

      {/* Responsive 50/50 Dual-Hemisphere Grid */}
      <div className="sf-brain-grid" style={{ padding: "10px 12px 12px", flex: 1, minHeight: 0, overflowY: "auto" }}>
        <BrainGraphPane
          sideKey="human"
          title="人类大脑 · 个人知识库图谱"
          subtitle="以个人 Markdown 知识库文档为节点、[[双向链接]]与文档标签为脉络；深度与缩放独立调节"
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
          title="AI 大脑 · 职能与记忆图谱"
          subtitle="呈现职能模块与结构化记忆的实线事实边（版本取代/血缘/语义）及职能间虚线弱结构边"
          side={graph?.ai ?? null}
          depth={aiDepth}
          focusId={aiFocusId}
          loading={loading}
          onDepthChange={setAiDepth}
          onFocusChange={setAiFocusId}
          onOpenProvenance={onOpenProvenance}
        />
      </div>
    </div>
  );
}
