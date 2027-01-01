// @vitest-environment jsdom
/**
 * Live「语料」search + facets + masked provenance two-hop + excerpt, and live「关系图谱」
 * built on the reused constellation engine (`arrange` / `layoutLabels` / `ThemeContours` /
 * `Currents`) with real node kinds including pending `proposal:*` nodes.
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { excerptCorpus } from "../src/client/components/memory/liveMemoryApi.ts";
import {
  mapKnowledgeGraph,
  toConstellationBrainEdges,
  toConstellationBrainNodes,
} from "../src/client/components/memory/memoryLiveMappers.ts";
import {
  arrange,
  VIEW_H,
  VIEW_W,
} from "../src/client/pages/memory/graph/constellation.ts";
import { GRAPH_THEME_PALETTE } from "../src/client/stage-n1/knowledge/GraphExtras.tsx";
import {
  selectPaneEdges,
  selectPaneNodes,
  verifiedGraphEdges,
} from "../src/client/components/memory/graphViewModel.ts";
import { createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

function byId(root: ParentNode, testId: string): HTMLElement {
  const el = root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
  if (!el) throw new Error(`testid not found: ${testId}`);
  return el;
}
function maybeById(root: ParentNode, testId: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
}
function clickById(root: ParentNode, testId: string): void {
  fireEvent.click(byId(root, testId));
}
function clickLensTab(root: ParentNode, label: string): void {
  const wrap = byId(root, "memory-lens-tabs");
  const tab = Array.from(wrap.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
    (b) => (b.textContent ?? "").trim() === label,
  );
  if (!tab) throw new Error(`lens tab not found: ${label}`);
  fireEvent.click(tab);
}
async function wf<T>(fn: () => T | Promise<T>, timeout = 5000): Promise<T> {
  return waitFor(fn, { timeout });
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openCorpus(serverInstance: MockApiServer) {
  const view = render(<MemoryWorkspace />);
  const root = byId(view.container, "memory-workspace");
  clickLensTab(root, "语料");
  await wf(() => expect(serverInstance.requestsOf("GET", "/n1/knowledge/corpus/facets").length).toBeGreaterThanOrEqual(1));
  return { ...view, root };
}

describe("soul-s3 corpus live", () => {
  it("searches via real API only with a non-empty q, highlights with <mark>, filters by host facets", async () => {
    server = createFixtureServer().install();
    const { root } = await openCorpus(server);
    expect(maybeById(root, "corpus-initial-hint")).not.toBeNull();
    expect(server.requestsOf("GET", "/n1/knowledge/corpus/search").length).toBe(0);

    await wf(() => expect(maybeById(root, "corpus-source-dsh")).not.toBeNull());
    expect(byId(root, "corpus-source-dsh").textContent).toContain("桌面会话");
    expect(byId(root, "corpus-source-feishu").textContent).toContain("飞书");

    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "海雾" } });
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/corpus/search").length).toBe(1));
    expect(server.requestsOf("GET", "/n1/knowledge/corpus/search")[0]!.query).toMatchObject({ q: "海雾", limit: "30" });

    await wf(() => expect(byId(root, "corpus-segment-list")).toBeTruthy());
    await wf(() => expect(byId(root, "corpus-hit-count").textContent).toBe("显示 2 组结果 · 命中 4 段"));
    expect(root.querySelectorAll(".mem-corpus-group").length).toBe(2);
    expect(byId(root, "corpus-segment-list").textContent).toContain("海光诗集·封面讨论");
    expect(byId(root, "corpus-segment-list").textContent).toContain("飞书配色记录");
    const marks = root.querySelectorAll<HTMLElement>('[data-testid="corpus-mark"]');
    expect(marks.length).toBe(3);
    expect(Array.from(marks).every((m) => m.tagName === "MARK" && m.textContent === "海雾")).toBe(true);

    clickById(root, "corpus-source-feishu");
    await wf(() =>
      expect(server!.requestsOf("GET", "/n1/knowledge/corpus/search").some((r) => r.query.host === "feishu")).toBe(true),
    );
    await wf(() => expect(byId(root, "corpus-hit-count").textContent).toBe("显示 1 组结果 · 命中 1 段"));
    expect(maybeById(root, "corpus-group-dsh-sess-1")).toBeNull();
    expect(maybeById(root, "corpus-group-feishu-sess-2")).not.toBeNull();
    expect(server.requestsOf("GET", "/n1/knowledge/corpus/search").every((r) => r.query.source === undefined)).toBe(true);

    clickById(root, "corpus-source-all");
    await wf(() => expect(byId(root, "corpus-hit-count").textContent).toBe("显示 2 组结果 · 命中 4 段"));
  });

  it("opens masked transcript context, jumps to derived memory and supports honest excerpt proposal flow", async () => {
    server = createFixtureServer().install();
    const { root } = await openCorpus(server);
    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "光" } });
    await wf(() => expect(maybeById(root, "corpus-seg-101")).not.toBeNull());

    clickById(root, "corpus-context-btn-101");
    await wf(() => expect(server!.requestsOf("GET", "/provenance/corpus_segment/101").length).toBe(1));
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/corpus/transcript").length).toBe(1));
    expect(server.requestsOf("GET", "/n1/knowledge/corpus/transcript")[0]!.query).toMatchObject({
      host: "dsh",
      sessionId: "sess-1",
      anchorSegmentId: "101",
    });
    await wf(() => expect(byId(root, "corpus-context-timeline").querySelectorAll(".mem-timeline-item").length).toBe(5));
    const timeline = byId(root, "corpus-context-timeline").textContent ?? "";
    expect(timeline).toContain("封面现在有点闷。");
    expect(timeline).toContain("窗户再开大一点，我想看见清晨的光落在海面上。");
    expect(timeline).toContain("那我把暖色只留在窗灯。");
    const panel = root.querySelector<HTMLElement>('[data-sf-side-panel="inspect"]')!;
    expect(panel.getAttribute("aria-label")).toBe("原话上下文");
    expect(root.querySelector('[role="dialog"]')).toBeNull();

    const jump = byId(root, "corpus-jump-memory");
    expect(jump.getAttribute("data-target-memory")).toBe("m1");
    expect(byId(root, "corpus-sediment-block").textContent).toContain("封面的冷暖落点");
    fireEvent.click(jump);
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1"));
    expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点");
    expect(root.querySelectorAll('[data-sf-side-panel="inspect"][data-state="open"]').length).toBe(0);

    clickLensTab(root, "语料");
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/corpus/facets").length).toBeGreaterThanOrEqual(2));
    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "海雾" } });
    await wf(() => expect(maybeById(root, "corpus-context-btn-102")).not.toBeNull());
    clickById(root, "corpus-context-btn-102");
    await wf(() => expect(maybeById(root, "corpus-no-related-memory")).not.toBeNull());
    expect(byId(root, "corpus-no-related-memory").textContent).toContain("暂未找到由此段原话沉淀的记忆");
    clickById(root, "corpus-excerpt-btn");
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/corpus/excerpt").length).toBe(1));
    expect(server.requestsOf("POST", "/n1/knowledge/corpus/excerpt")[0]!.body).toEqual({
      segmentId: 102,
      volumeId: "hot",
      text: "海雾蓝要偏青灰，暖色只点三处。",
    });
    await wf(() => expect(byId(root, "corpus-excerpt-notice").textContent).toContain("已摘录为待确认的记忆提案"));
    fireEvent.click(byId(root, "corpus-goto-proposal"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => {
      const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-testid^="proposal-card-adm_"]'));
      expect(cards.length).toBeGreaterThanOrEqual(1);
      expect(cards.some((c) => c.getAttribute("data-highlighted") === "true")).toBe(true);
    });
    // fixture has 3 ready memory proposals (including the function-linked one) + this newly extracted one
    expect(byId(root, "proposal-pending-count").textContent).toBe("4");
    expect(byId(root, "memory-count-badge").textContent).toBe("3");
  });

  it("uses masked segment text for PII corpus context/excerpt and rejects raw unmasked excerpt text", async () => {
    server = createFixtureServer().install();
    const { root } = await openCorpus(server);
    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "对接人" } });
    await wf(() => expect(maybeById(root, "corpus-seg-301")).not.toBeNull());
    expect(byId(root, "corpus-seg-301").textContent).toContain("138****0000");
    expect(byId(root, "corpus-seg-301").textContent).not.toContain("13812340000");

    // Backend mirror: the real excerpt route only accepts a substring of the masked segment text.
    await expect(
      excerptCorpus({ segmentId: 301, text: "对接人手机号 13812340000，请整理后入库。" }),
    ).rejects.toMatchObject({ message: expect.stringContaining("摘录必须来自选中的原话") });

    clickById(root, "corpus-context-btn-301");
    await wf(() => expect(maybeById(root, "corpus-context-timeline")).not.toBeNull());
    const timeline = byId(root, "corpus-context-timeline").textContent ?? "";
    expect(timeline).toContain("138****0000");
    expect(timeline).toContain("139****4321");
    expect(root.textContent).not.toContain("13812340000");
    expect(root.textContent).not.toContain("13987654321");

    clickById(root, "corpus-excerpt-btn");
    // 1 direct API call rejected above + 1 UI call using the masked transcript text
    await wf(() => expect(server!.requestsOf("POST", "/n1/knowledge/corpus/excerpt").length).toBe(2));
    expect(server.requestsOf("POST", "/n1/knowledge/corpus/excerpt")[1]!.body).toEqual({
      segmentId: 301,
      volumeId: "hot",
      text: "对接人手机号 138****0000，请整理后入库。",
    });
    await wf(() => expect(byId(root, "corpus-excerpt-notice").textContent).toContain("已摘录为待确认的记忆提案"));
  });

  it("shows honest empty search state with still-life art, clears filter, and surfaces API errors with retry", async () => {
    server = createFixtureServer().install();
    const { root } = await openCorpus(server);
    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "月亮钢琴不存在" } });
    await wf(() => expect(maybeById(root, "corpus-empty-search")).not.toBeNull());
    const empty = byId(root, "corpus-empty-search");
    expect(empty.textContent).toContain("这段范围内没找到相关原话");
    expect(empty.querySelector("img")?.getAttribute("src") ?? "").toContain("r2-still-life-artbook.webp");
    clickById(root, "corpus-clear-filter");
    expect((byId(root, "corpus-search-input") as HTMLInputElement).value).toBe("");
    expect(maybeById(root, "corpus-initial-hint")).not.toBeNull();

    server.failNext("GET", "/n1/knowledge/corpus/search", 500, "SEARCH_FAILED", "语料检索暂不可用");
    fireEvent.change(byId(root, "corpus-search-input"), { target: { value: "海雾" } });
    await wf(() => expect(byId(root, "corpus-error").textContent).toContain("语料检索暂不可用"));
    expect(byId(root, "corpus-error").getAttribute("role")).toBe("alert");
    const retry = Array.from(byId(root, "corpus-error").querySelectorAll("button")).find((b) => b.textContent === "重试")!;
    fireEvent.click(retry);
    await wf(() => expect(maybeById(root, "corpus-segment-list")).not.toBeNull());
    expect(maybeById(root, "corpus-error")).toBeNull();
  });
});

async function openGraph(serverInstance: MockApiServer) {
  const view = render(<MemoryWorkspace initialLens="graph" />);
  const root = byId(view.container, "memory-workspace");
  await wf(() => expect(serverInstance.requestsOf("GET", "/n1/knowledge/graph").length).toBeGreaterThanOrEqual(1));
  return { ...view, root };
}

describe("soul-s3 relation graph live (constellation engine)", () => {
  it("reuses the existing constellation engine across two independent gold/cyan panes with real metadata", async () => {
    server = createFixtureServer().install();
    server.graph = {
      ...server.graph,
      knowledgeCount: { docs: 1, links: 1 },
      memoryCount: { memories: 2, skills: 1 },
      meta: { truncated: false, totalKnowledgeNodes: 2, totalMemoryNodes: 4, shownKnowledge: 2, shownMemory: 4 },
    };
    const { root } = await openGraph(server);
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("显示 6 / 共 6 个关系节点"));
    // Only verified same-side edges are drawn: the fixture's e1 crosses knowledge/memory endpoints
    // (the real service never emits such an edge) and must never become a ghost line.
    expect(byId(root, "graph-count").textContent).toContain("3 条关系");
    expect(server.requestsOf("GET", "/n1/knowledge/graph")[0]!.query).toMatchObject({
      kDepth: "all",
      mDepth: "all",
      maxPerSide: "800",
    });

    expect(byId(root, "graph-lens").getAttribute("data-graph-engine")).toBe("constellation");
    expect(byId(root, "graph-lens").classList.contains("n1k-paper")).toBe(true);
    expect(maybeById(root, "graph-ambient")).not.toBeNull();
    const knowledgePane = byId(root, "graph-pane-knowledge");
    const memoryPane = byId(root, "graph-pane-memory");
    for (const pane of [knowledgePane, memoryPane]) {
      const svg = pane.querySelector<SVGSVGElement>("svg.n1k-gsvg")!;
      expect(svg.getAttribute("data-sf-cap")).toBe("library.m05.force-layout");
      expect(svg.querySelector("[data-plot-plane]")).not.toBeNull();
      // engine decorations: contour paths + radial glow gradient + arrow marker
      expect(svg.querySelectorAll(".n1k-contours .n1k-contour-path").length).toBe(5);
      expect(svg.querySelector("radialGradient")).not.toBeNull();
      expect(svg.querySelector("marker")).not.toBeNull();
    }
    expect(knowledgePane.querySelectorAll('[data-graph-node="1"]').length).toBe(2);
    expect(memoryPane.querySelectorAll('[data-graph-node="1"]').length).toBe(4);
    for (const g of Array.from(knowledgePane.querySelectorAll<SVGGElement>('[data-graph-node="1"]'))) {
      expect(g.getAttribute("data-side")).toBe("knowledge");
    }
    for (const g of Array.from(memoryPane.querySelectorAll<SVGGElement>('[data-graph-node="1"]'))) {
      expect(g.getAttribute("data-side")).toBe("memory");
    }

    // Curved constellation edges: knowledge keeps its dashed contains edge, memory keeps its two
    // solid edges with a flowing pulse. The cross-side e1 is absent from both panes.
    expect(byId(root, "graph-edge-e2").closest('[data-testid="graph-pane-knowledge"]')).not.toBeNull();
    expect(byId(root, "graph-edge-e3").closest('[data-testid="graph-pane-memory"]')).not.toBeNull();
    expect(byId(root, "graph-edge-e4").closest('[data-testid="graph-pane-memory"]')).not.toBeNull();
    expect(maybeById(root, "graph-edge-e1")).toBeNull();
    const solidEdge = byId(root, "graph-edge-e3").querySelector("path")!;
    expect(solidEdge.getAttribute("d")).toContain("Q");
    expect(root.querySelectorAll(".n1k-gpulse").length).toBeGreaterThanOrEqual(1);

    // Two independent arrange() runs equal the engine coordinates for each side separately.
    const mapped = mapKnowledgeGraph(server.graph);
    const byNodeId = new Map(mapped.nodes.map((n) => [n.id, n] as const));
    const verified = mapped.edges.filter((e) => {
      const a = byNodeId.get(e.from);
      const b = byNodeId.get(e.to);
      return Boolean(a && b && a.side === b.side && (!e.side || e.side === a.side));
    });
    const kNodes = mapped.nodes.filter((n) => n.side === "knowledge");
    const kIds = new Set(kNodes.map((n) => n.id));
    const kEdges = verified.filter((e) => kIds.has(e.from) && kIds.has(e.to));
    const kEngine = arrange(toConstellationBrainNodes(kNodes), toConstellationBrainEdges(kEdges), null);
    const docPoint = kEngine.positioned.find((p) => p.node.id === "doc:doc-tiaose")!;
    expect(byId(root, "graph-node-doc:doc-tiaose").getAttribute("data-pos")).toBe(
      `${docPoint.x.toFixed(1)},${docPoint.y.toFixed(1)}`,
    );
    const mNodes = mapped.nodes.filter((n) => n.side === "memory");
    const mIds = new Set(mNodes.map((n) => n.id));
    const mEdges = verified.filter((e) => mIds.has(e.from) && mIds.has(e.to));
    const mEngine = arrange(toConstellationBrainNodes(mNodes), toConstellationBrainEdges(mEdges), null);
    const m1Point = mEngine.positioned.find((p) => p.node.id === "memory:m1")!;
    expect(byId(root, "graph-node-memory:m1").getAttribute("data-pos")).toBe(
      `${m1Point.x.toFixed(1)},${m1Point.y.toFixed(1)}`,
    );
    // The two panes are really separate coordinate systems: the same engine input for one side
    // would place a solo cluster at a different arrangement than its own side run.
    expect(mEngine.positioned.map((p) => p.node.id).join("|")).not.toBe(
      arrange(toConstellationBrainNodes(mapped.nodes), toConstellationBrainEdges(mapped.edges), null)
        .positioned.filter((p) => p.node.side === "memory")
        .map((p) => p.node.id)
        .join("|"),
    );

    // Real shape semantics per side: memory/doc are glowing circles, folder/skill are diamonds,
    // pending proposals carry the dashed ring.
    const m1 = byId(root, "graph-node-memory:m1");
    const doc = byId(root, "graph-node-doc:doc-tiaose");
    const folder = byId(root, "graph-node-folder:vault/海光");
    const skill = byId(root, "graph-node-skill:fn-colors");
    const pending = byId(root, "graph-node-proposal:prop-2");
    expect(m1.getAttribute("data-kind")).toBe("memory");
    expect(doc.getAttribute("data-kind")).toBe("doc");
    expect(folder.getAttribute("data-kind")).toBe("folder");
    expect(skill.getAttribute("data-kind")).toBe("skill");
    expect(pending.getAttribute("data-kind")).toBe("memory");
    expect(pending.getAttribute("data-pending")).toBe("true");
    expect(m1.querySelector("circle")).not.toBeNull();
    expect(m1.querySelector('rect[transform*="rotate(45)"]')).toBeNull();
    expect(doc.querySelector('rect[transform*="rotate(45)"]')).toBeNull();
    expect(folder.querySelector('rect[transform*="rotate(45)"]')).not.toBeNull();
    expect(skill.querySelector('rect[transform*="rotate(45)"]')).not.toBeNull();
    expect(pending.querySelector('circle[stroke-dasharray="3 3"]')).not.toBeNull();

    // Capsule label plates live on their own crisp layer with 15px text.
    const labels = Array.from(root.querySelectorAll<SVGTextElement>(".n1k-node-labels text"));
    expect(labels.length).toBeGreaterThanOrEqual(1);
    for (const label of labels) expect(label.getAttribute("font-size")).toBe("15");

    // Gold knowledge / cyan memory palette semantics (paper + abyss).
    expect(GRAPH_THEME_PALETTE.paper.knowledge).toBe("#8A5C18");
    expect(GRAPH_THEME_PALETTE.paper.memory).toBe("#0B6E83");
    expect(GRAPH_THEME_PALETTE.abyss.knowledge).toBe("#FFD583");
    expect(GRAPH_THEME_PALETTE.abyss.memory).toBe("#92FAFF");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-knowledge")).toBe("#8A5C18");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-memory")).toBe("#0B6E83");

    const legend = byId(root, "graph-legend").textContent ?? "";
    expect(legend).toContain("我的知识库");
    expect(legend).toContain("AI 记忆与职能");
    expect(legend).toContain("记忆");
    expect(legend).toContain("文档");
    expect(legend).toContain("目录");
    expect(legend).toContain("职能");
    expect(legend).toContain("待核对提案");
    expect(legend).not.toContain("作品");
    const legendKnowledge = root.querySelector('[data-legend-group="knowledge"]')!;
    expect(legendKnowledge.querySelector('[data-legend-kind="doc"]')).not.toBeNull();
    expect(legendKnowledge.querySelector('[data-legend-kind="folder"]')).not.toBeNull();
    const legendMemory = root.querySelector('[data-legend-group="memory"]')!;
    expect(legendMemory.querySelector('[data-legend-kind="memory"]')).not.toBeNull();
    expect(legendMemory.querySelector('[data-legend-kind="skill"]')).not.toBeNull();
    expect(legendMemory.querySelector('[data-legend-kind="pending"]')).not.toBeNull();
  });

  it("selects nodes, dims unrelated geometry, filters honestly, zooms/focuses each side independently and follows real jumps", async () => {
    server = createFixtureServer().install();
    server.graph = {
      ...server.graph,
      knowledgeCount: { docs: 1, links: 1 },
      memoryCount: { memories: 2, skills: 5 },
      meta: { truncated: false, totalKnowledgeNodes: 2, totalMemoryNodes: 4, shownKnowledge: 2, shownMemory: 4 },
    };
    const { root } = await openGraph(server);
    await wf(() => expect(maybeById(root, "graph-node-memory:m1")).not.toBeNull());

    fireEvent.click(byId(root, "graph-node-memory:m1"));
    expect(byId(root, "graph-node-memory:m1").getAttribute("aria-pressed")).toBe("true");
    expect(byId(root, "graph-card-title").textContent).toBe("封面的冷暖落点");
    expect(byId(root, "graph-card-degree").textContent).toBe("关联 3 条");
    expect(byId(root, "graph-card-meta").textContent).toContain("AI 记忆与职能");
    expect(byId(root, "graph-card-meta").textContent).toContain("第 1 层");
    // Unrelated geometry dims inside the focused memory pane only; the knowledge pane and the
    // label layer stay untouched (crisp 15px text).
    const dimPending = byId(root, "graph-node-proposal:prop-2");
    expect(dimPending.getAttribute("opacity")).toBe("0.2");
    expect(byId(root, "graph-node-folder:vault/海光").getAttribute("opacity")).toBe("1");
    const renderedLabels = Array.from(root.querySelectorAll<SVGTextElement>(".n1k-node-labels text"));
    expect(renderedLabels.length).toBeGreaterThanOrEqual(1);
    for (const labelText of renderedLabels) {
      expect(labelText.getAttribute("font-size")).toBe("15");
      expect(labelText.getAttribute("fill")).toBe("var(--n1k-g-label-fg)");
    }
    expect(byId(root, "graph-label-memory:m1").textContent).toContain("封面的冷暖落点");

    clickById(root, "graph-card-origin-btn");
    expect(byId(root, "graph-card-origin").textContent).toContain("corpus:101");
    expect(byId(root, "graph-card-origin").textContent).not.toContain("窗户再开大一点");
    // Real adjacency from the verified full returned graph: m1 is linked to m2 + skill only.
    // The fixture's cross-side e1 is not a drawable relationship on either side.
    expect(maybeById(root, "graph-neighbor-memory:m2")).not.toBeNull();
    expect(maybeById(root, "graph-neighbor-skill:fn-colors")).not.toBeNull();
    expect(maybeById(root, "graph-neighbor-doc:doc-tiaose")).toBeNull();
    fireEvent.click(byId(root, "graph-neighbor-skill:fn-colors"));
    expect(byId(root, "graph-node-skill:fn-colors").getAttribute("aria-pressed")).toBe("true");
    expect(byId(root, "graph-card-title").textContent).toBe("色彩审校");
    expect(maybeById(root, "graph-card-open-memory")).toBeNull();
    fireEvent.click(byId(root, "graph-node-doc:doc-tiaose"));
    expect(byId(root, "graph-card-title").textContent).toBe("调色手记");
    expect(maybeById(root, "graph-card-open-doc")).not.toBeNull();
    expect(maybeById(root, "graph-card-open-memory")).toBeNull();

    clickById(root, "graph-filter-memory");
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("显示 5 / 共 6 个关系节点"));
    expect(byId(root, "graph-count").textContent).toContain("当前筛选在已返回节点中命中 5 个");
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(5);
    expect(maybeById(root, "graph-node-skill:fn-colors")).toBeNull();
    expect(byId(root, "graph-side-count-knowledge").textContent).toContain("显示 2 / 共 2 个节点");
    expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 3 / 共 4 个节点");
    // pending proposal node is still part of the memory-side filter and has no fake memory jump
    fireEvent.click(byId(root, "graph-node-proposal:prop-2"));
    expect(byId(root, "graph-card-title").textContent).toBe("窗口再开大一点时的构图顺序");
    expect(byId(root, "graph-node-card").textContent).toContain("待核对");
    expect(maybeById(root, "graph-card-open-memory")).toBeNull();
    expect(maybeById(root, "graph-card-open-doc")).toBeNull();
    expect(maybeById(root, "graph-card-open-proposal")).not.toBeNull();

    clickById(root, "graph-filter-skill");
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("显示 1 / 共 6 个关系节点"));
    expect(maybeById(root, "graph-node-skill:fn-colors")).not.toBeNull();
    expect(maybeById(root, "graph-node-memory:m1")).toBeNull();
    // The filtered-out knowledge side says so honestly instead of pretending the vault is empty.
    expect(maybeById(root, "graph-pane-empty-knowledge")).not.toBeNull();
    expect(byId(root, "graph-pane-empty-knowledge").textContent).toContain("并非空库");
    expect(byId(root, "graph-skill-cap").textContent).toContain("本次接口返回 1 项");
    expect(byId(root, "graph-skill-cap").textContent).toContain("全图 5 项");
    expect(byId(root, "graph-skill-cap").textContent).toContain("尚有 4 项未随接口返回");

    clickById(root, "graph-filter-all");
    await wf(() => expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(6));

    // Zoom and focus are independent per side.
    clickById(root, "graph-zoom-in-memory");
    expect(byId(root, "graph-zoom-label-memory").textContent).toBe("120%");
    expect(byId(root, "graph-zoom-label-knowledge").textContent).toBe("100%");
    clickById(root, "graph-zoom-out-memory");
    clickById(root, "graph-zoom-out-memory");
    expect(byId(root, "graph-zoom-label-memory").textContent).toBe("80%");
    clickById(root, "graph-zoom-reset-memory");
    expect(byId(root, "graph-zoom-label-memory").textContent).toBe("100%");
    fireEvent.click(byId(root, "graph-node-memory:m1"));
    expect(byId(root, "graph-focus-knowledge").hasAttribute("disabled")).toBe(true);
    clickById(root, "graph-focus-memory");
    expect(byId(root, "graph-zoom-label-memory").textContent).toBe("130%");
    expect(byId(root, "graph-viewport-memory").getAttribute("transform")).toContain("scale(1.3)");
    expect(byId(root, "graph-viewport-knowledge").getAttribute("transform")).not.toContain("scale(1.3)");
    expect(maybeById(root, "graph-focus-note-memory")).not.toBeNull();
    clickById(root, "graph-clear-focus-memory");
    expect(maybeById(root, "graph-focus-note-memory")).toBeNull();
  });

  it("jumps from graph cards to real memory/doc lenses and locates pending proposals in the memory lens", async () => {
    server = createFixtureServer().install();
    const { root } = await openGraph(server);
    await wf(() => expect(maybeById(root, "graph-node-memory:m1")).not.toBeNull());
    fireEvent.click(byId(root, "graph-node-memory:m1"));
    clickById(root, "graph-card-open-memory");
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1"));

    clickLensTab(root, "关系图谱");
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/graph").length).toBeGreaterThanOrEqual(2));
    await wf(() => expect(maybeById(root, "graph-node-proposal:prop-2")).not.toBeNull());
    fireEvent.click(byId(root, "graph-node-proposal:prop-2"));
    clickById(root, "graph-card-open-proposal");
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => {
      const card = maybeById(root, "proposal-card-prop-2");
      expect(card).not.toBeNull();
      expect(card!.getAttribute("data-highlighted")).toBe("true");
    });

    clickLensTab(root, "关系图谱");
    await wf(() => expect(server!.requestsOf("GET", "/n1/knowledge/graph").length).toBeGreaterThanOrEqual(3));
    await wf(() => expect(maybeById(root, "graph-node-doc:doc-tiaose")).not.toBeNull());
    fireEvent.click(byId(root, "graph-node-doc:doc-tiaose"));
    clickById(root, "graph-card-open-doc");
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    await wf(() => expect(byId(root, "kb-doc-title").textContent).toBe("调色手记"));
    await wf(() => expect(byId(root, "kb-reader-body").textContent).toContain("海雾蓝要偏青灰半度。"));
  });

  it("shows honest loading error with retry and empty graph state", async () => {
    server = createFixtureServer().install();
    server.failNext("GET", "/n1/knowledge/graph", 500, "N1_KB_BOT_FAILED", "图谱服务异常");
    const { root, unmount } = await openGraph(server);
    await wf(() => expect(byId(root, "graph-error").textContent).toContain("图谱服务异常"));
    expect(byId(root, "graph-error").getAttribute("role")).toBe("alert");
    clickById(root, "graph-retry");
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("6 / 共 6"));
    unmount();
    cleanup();

    server.graph = { nodes: [], edges: [], meta: { truncated: false } };
    const emptyView = render(<MemoryWorkspace initialLens="graph" />);
    const emptyRoot = byId(emptyView.container, "memory-workspace");
    await wf(() => expect(maybeById(emptyRoot, "graph-empty")).not.toBeNull());
    expect(byId(emptyRoot, "graph-empty").textContent).toContain("还没有连成星图");
    expect(byId(emptyRoot, "graph-empty").querySelector("img")?.getAttribute("src")).toContain("r2-still-life-artbook.webp");
  });

  it("uses a 120-node core budget per side, extends only that side, and keeps per-side `arrange` deterministic", async () => {
    server = createFixtureServer().install();
    const nodes: any[] = [];
    const edges: any[] = [];
    for (let i = 0; i < 200; i += 1) {
      nodes.push({
        id: `memory:m${i}`,
        side: "memory",
        kind: "memory",
        title: `记忆条目${i}`,
        subtitle: "偏好",
        preview: `预览${i}`,
        degree: i === 0 ? 199 : 1,
        layer: 1,
        distance: 0,
        clusterKey: "mem",
        pendingCheck: false,
        tags: [],
        readerRef: `mem:m${i}`,
      });
      if (i > 0) edges.push({ id: `e${i}`, side: "memory", from: "memory:m0", to: `memory:m${i}`, rel: "semantic" });
    }
    server.graph = {
      nodes,
      edges,
      knowledgeCount: { docs: 0, links: 0 },
      memoryCount: { memories: 200, skills: 0 },
      meta: { truncated: false, totalKnowledgeNodes: 0, totalMemoryNodes: 200, shownKnowledge: 0, shownMemory: 200 },
    };
    const mapped = mapKnowledgeGraph(server.graph);
    const paneNodes = selectPaneNodes(mapped.nodes, "memory", "all", 120);
    const paneIds = new Set(paneNodes.map((n) => n.id));
    const paneEdges = selectPaneEdges(mapped.nodes, verifiedGraphEdges(mapped.nodes, mapped.edges), "memory", paneIds);
    const brainNodes = toConstellationBrainNodes(paneNodes);
    const brainEdges = toConstellationBrainEdges(paneEdges);
    const a = arrange(brainNodes, brainEdges, null);
    const b = arrange([...brainNodes].reverse(), [...brainEdges].reverse(), null);
    // Same input → bit-identical; reversed input order → same ranked node order and positions
    // within floating-point summation tolerance (the engine sums edges in list order).
    const a2 = arrange(brainNodes, brainEdges, null);
    expect(a2.positioned.map((p) => [p.node.id, p.x, p.y])).toEqual(a.positioned.map((p) => [p.node.id, p.x, p.y]));
    expect(a.positioned.map((p) => p.node.id)).toEqual(b.positioned.map((p) => p.node.id));
    a.positioned.forEach((pa, idx) => {
      const pb = b.positioned[idx]!;
      expect(pa.x).toBeCloseTo(pb.x, 6);
      expect(pa.y).toBeCloseTo(pb.y, 6);
    });
    for (const p of a.positioned) {
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(VIEW_W);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeLessThanOrEqual(VIEW_H);
    }

    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "graph-count")).not.toBeNull());
    await wf(() => expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 120 / 共 200 个节点"));
    expect(byId(root, "graph-count").textContent).toContain("显示 120 / 共 200 个关系节点");
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(120);
    expect(byId(root, "graph-show-more-memory").textContent).toContain("还有 80 个");
    expect(maybeById(root, "graph-show-more-knowledge")).toBeNull();
    fireEvent.click(byId(root, "graph-show-more-memory"));
    await wf(() => expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 200 / 共 200 个节点"));
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(200);
    expect(maybeById(root, "graph-show-more-memory")).toBeNull();
  });
});
