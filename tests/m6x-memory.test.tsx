// @vitest-environment jsdom
/**
 * m6x-memory — owner feedback #4/#5 + global contract (IN-2026-12-31-010..022):
 *  - restored dual star clusters (gold knowledge / cyan AI memory) reusing `GraphCanvas`
 *  - real `meta.truncated / total*` totals, service cap disclosure, honest filter counts
 *  - verified edge endpoints (no cross-side / dangling / side-mismatched ghost edges)
 *  - detail card from the full returned graph, hidden neighbours labelled and reachable
 *  - compact pending-review queue with excerpt/full toggle, one scroll per column, fixed footer
 *  - accept success: card collapses, next card takes over, focus moves, scroll not reset
 *  - accept failure: card retained, error shown, focus kept; reduced-motion path
 *  - private footer receipt, illustration fallback; CSS static checks with mutation self-proof
 */
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryWorkspace } from "../src/client/components/memory/MemoryWorkspace.tsx";
import { ArtFrame } from "../src/client/components/memory/ArtFrame.tsx";
import { MEMORY_STYLES_CSS } from "../src/client/components/memory/styles.ts";
import { CREDENTIAL_STYLES_CSS } from "../src/client/components/memory/credentialStyles.ts";
import { mapKnowledgeGraph, proposalExcerpt } from "../src/client/components/memory/memoryLiveMappers.ts";
import { GRAPH_THEME_PALETTE } from "../src/client/stage-n1/knowledge/GraphExtras.tsx";
import {
  GRAPH_CORE_BUDGET,
  filterCounts,
  graphSideTotals,
  selectPaneEdges,
  selectPaneNodes,
  verifiedGraphEdges,
} from "../src/client/components/memory/graphViewModel.ts";
import { createEmptyServer, createFixtureServer, type MockApiServer } from "./soul-s3-mock-api.ts";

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
function lensTab(root: ParentNode, label: string): HTMLButtonElement {
  const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-testid="memory-lens-tabs"] [role="tab"]'));
  const tab = tabs.find((t) => (t.textContent ?? "").trim() === label);
  if (!tab) throw new Error(`lens tab not found: ${label}`);
  return tab;
}
async function wf<T>(fn: () => T | Promise<T>, timeout = 5000): Promise<T> {
  return waitFor(fn, { timeout });
}
function activeTestId(): string | null {
  return document.activeElement instanceof HTMLElement
    ? document.activeElement.getAttribute("data-testid")
    : null;
}

let server: MockApiServer | null = null;

afterEach(() => {
  cleanup();
  if (server) server.uninstall();
  server = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/* ------------------------------------------------------------------ */
/* fixtures                                                             */
/* ------------------------------------------------------------------ */

function bigGraph() {
  const nodes: any[] = [];
  const edges: any[] = [];
  for (let i = 0; i < 140; i += 1) {
    nodes.push({
      id: `doc:d${i}`, side: "knowledge", kind: "doc", title: `知识文档${i}`, subtitle: "vault/海光",
      preview: `知识摘要${i}`, degree: i === 0 ? 60 : 1, layer: 1, distance: 0, clusterKey: "vault/海光",
      pendingCheck: false, tags: ["文档"], readerRef: `doc:d${i}`,
    });
  }
  for (let i = 0; i < 10; i += 1) {
    nodes.push({
      id: `folder:vault/f${i}`, side: "knowledge", kind: "folder", title: `目录${i}`, subtitle: `vault/f${i}`,
      preview: "目录", degree: 1, layer: 2, distance: 1, clusterKey: `vault/f${i}`, pendingCheck: false,
      tags: [], readerRef: `folder:vault/f${i}`,
    });
  }
  for (let i = 0; i < 140; i += 1) {
    nodes.push({
      id: `memory:m${i}`, side: "memory", kind: "memory", title: `记忆条目${i}`, subtitle: "偏好 · project",
      preview: `记忆摘要${i}`, degree: i === 0 ? 80 : 1, layer: 1, distance: 0, clusterKey: "project:proj-1",
      pendingCheck: false, tags: ["偏好"], readerRef: `mem:m${i}`,
    });
  }
  for (let i = 0; i < 8; i += 1) {
    nodes.push({
      id: `skill:fn${i}`, side: "memory", kind: "skill", title: `职能${i}`, subtitle: "published",
      preview: "职能摘要", degree: 2, layer: 1, distance: 0, clusterKey: "skill", pendingCheck: false,
      tags: ["published"], readerRef: `skill:fn${i}`,
    });
  }
  for (let i = 0; i < 2; i += 1) {
    nodes.push({
      id: `proposal:p${i}`, side: "memory", kind: "memory", title: `待核对提案${i}`, subtitle: "摘录 · 待核对",
      preview: `提案摘要${i}`, degree: 0, layer: 1, distance: 0, clusterKey: "admission:pending",
      pendingCheck: true, tags: ["待核对"], readerRef: `adm:p${i}`,
    });
  }
  for (let i = 1; i <= 100; i += 1) {
    edges.push({ id: `ke${i}`, side: "knowledge", from: `doc:d${i - 1}`, to: `doc:d${i % 140}`, rel: "wikilink", weight: 1 });
  }
  for (let i = 1; i <= 100; i += 1) {
    edges.push({ id: `me${i}`, side: "memory", from: "memory:m0", to: `memory:m${i}`, rel: "semantic", weight: 0.8 });
  }
  return {
    nodes,
    edges,
    knowledgeCount: { docs: 296, links: 859 },
    memoryCount: { memories: 925, skills: 15 },
    meta: { truncated: true, totalKnowledgeNodes: 350, totalMemoryNodes: 988, shownKnowledge: 150, shownMemory: 150 },
  };
}

function edgeGraph() {
  const nodes: any[] = [
    { id: "doc:ka", side: "knowledge", kind: "doc", title: "知识甲", subtitle: "vault/甲", preview: "知识甲摘要", degree: 1, layer: 1, distance: 0, clusterKey: "vault", pendingCheck: false, tags: ["知识"], readerRef: "doc:ka" },
    { id: "doc:kb", side: "knowledge", kind: "doc", title: "知识乙", subtitle: "vault/乙", preview: "知识乙摘要", degree: 1, layer: 2, distance: 1, clusterKey: "vault", pendingCheck: false, tags: [], readerRef: "doc:kb" },
    { id: "folder:kvault", side: "knowledge", kind: "folder", title: "知识目录", subtitle: "vault", preview: "2 篇文档", degree: 0, layer: 1, distance: 0, clusterKey: "folder", pendingCheck: false, tags: [], readerRef: "folder:kvault" },
    { id: "memory:m1", side: "memory", kind: "memory", title: "记忆甲", subtitle: "偏好 · project", preview: "记忆甲摘要", degree: 6, layer: 2, distance: 1, clusterKey: "project", pendingCheck: false, tags: ["偏好"], sourceRefs: ["corpus:9"], readerRef: "mem:m1" },
    { id: "memory:m2", side: "memory", kind: "memory", title: "记忆乙", subtitle: "流程 · project", preview: "记忆乙摘要", degree: 2, layer: 2, distance: 1, clusterKey: "project", pendingCheck: false, tags: [], readerRef: "mem:m2" },
    { id: "skill:fn1", side: "memory", kind: "skill", title: "职能甲", subtitle: "published", preview: "职能甲摘要", degree: 3, layer: 2, distance: 1, clusterKey: "skill", pendingCheck: false, tags: ["published"], readerRef: "skill:fn1" },
    { id: "proposal:adm_1", side: "memory", kind: "memory", title: "提案甲", subtitle: "摘录 · 待核对", preview: "提案甲摘要", degree: 0, layer: 1, distance: 0, clusterKey: "admission:pending", pendingCheck: true, tags: ["待核对"], readerRef: "adm:adm_1" },
    { id: "memory:tail", side: "memory", kind: "memory", title: "尾部记忆", subtitle: "教训 · project", preview: "尾部摘要", degree: 0, layer: 3, distance: 2, clusterKey: "project", pendingCheck: false, tags: [], readerRef: "mem:tail" },
  ];
  for (let i = 0; i < 130; i += 1) {
    nodes.push({
      id: `memory:f${i}`, side: "memory", kind: "memory", title: `填充记忆${String(i).padStart(3, "0")}`,
      subtitle: "事实", preview: "填充", degree: 1, layer: 1, distance: 0, clusterKey: "project",
      pendingCheck: false, tags: [], readerRef: `mem:f${i}`,
    });
  }
  const edges: any[] = [
    { id: "k-valid", side: "knowledge", from: "doc:ka", to: "doc:kb", rel: "wikilink", weight: 1 },
    { id: "k-contains", side: "knowledge", from: "folder:kvault", to: "doc:ka", rel: "contains", dashed: true },
    // invalid: cross-side endpoints despite a knowledge side tag
    { id: "k-cross", side: "knowledge", from: "memory:m1", to: "doc:ka", rel: "provenance", weight: 1 },
    { id: "m-valid", side: "memory", from: "memory:m1", to: "memory:m2", rel: "semantic", weight: 0.8 },
    { id: "m-skill", side: "memory", from: "memory:m1", to: "skill:fn1", rel: "same_scope", weight: 0.5 },
    // inferred side (edge.side omitted but both endpoints are memory)
    { id: "m-infer", from: "memory:m1", to: "memory:tail", rel: "derived_from", weight: 0.4 },
    // invalid: cross-side, dangling endpoint, and side mismatch
    { id: "m-cross", side: "memory", from: "memory:m1", to: "doc:ka", rel: "provenance", weight: 1 },
    { id: "m-ghost", side: "memory", from: "memory:m1", to: "memory:missing", rel: "semantic", weight: 1 },
    { id: "m-wrongside", side: "knowledge", from: "memory:m2", to: "memory:tail", rel: "semantic", weight: 1 },
  ];
  return {
    nodes,
    edges,
    knowledgeCount: { docs: 2, links: 1 },
    memoryCount: { memories: 133, skills: 1 },
    meta: { truncated: false, totalKnowledgeNodes: 3, totalMemoryNodes: 135, shownKnowledge: 3, shownMemory: 135 },
  };
}

/* ------------------------------------------------------------------ */
/* 1. dual clusters, metadata, service cap                              */
/* ------------------------------------------------------------------ */

describe("m6x memory · dual constellation graph", () => {
  it("renders two independent gold/cyan panes from GraphCanvas and keeps real totals + service truncation", async () => {
    server = createFixtureServer().install();
    const dto = bigGraph();
    server.graph = dto;
    const mapped = mapKnowledgeGraph(dto);
    const verified = verifiedGraphEdges(mapped.nodes, mapped.edges);
    const kSelected = selectPaneNodes(mapped.nodes, "knowledge", "all", GRAPH_CORE_BUDGET);
    const mSelected = selectPaneNodes(mapped.nodes, "memory", "all", GRAPH_CORE_BUDGET);
    const kEdges = selectPaneEdges(mapped.nodes, verified, "knowledge", new Set(kSelected.map((n) => n.id)));
    const mEdges = selectPaneEdges(mapped.nodes, verified, "memory", new Set(mSelected.map((n) => n.id)));
    const expectedRenderedEdges = kEdges.length + mEdges.length;

    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "graph-count")).not.toBeNull());
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("显示 240 / 共 1338 个关系节点"));
    expect(server.requestsOf("GET", "/n1/knowledge/graph")[0]!.query).toMatchObject({
      kDepth: "all", mDepth: "all", maxPerSide: "800",
    });
    // Totals are the service meta (350 + 988 = 1,338), never returned-array lengths (300) or old 600.
    expect(byId(root, "graph-count").textContent).not.toContain("共 600");
    expect(byId(root, "graph-count").textContent).not.toContain("显示 80");
    expect(byId(root, "graph-count").textContent).toContain(`· ${expectedRenderedEdges} 条关系`);
    expect(byId(root, "graph-side-count-knowledge").textContent).toContain("显示 120 / 共 350 个节点");
    expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 120 / 共 988 个节点");
    expect(byId(root, "graph-api-cap").textContent).toContain("接口每侧上限 800");
    expect(byId(root, "graph-api-cap").textContent).toContain("知识已返回 150 / 共 350");
    expect(byId(root, "graph-api-cap").textContent).toContain("记忆已返回 150 / 共 988");
    expect(byId(root, "graph-api-cap").textContent).toContain("尚有 1038 个节点未返回");

    // Each pane is the shared GraphCanvas (capability marker + independent plot plane).
    const kPane = byId(root, "graph-pane-knowledge");
    const mPane = byId(root, "graph-pane-memory");
    expect(kPane.querySelectorAll('[data-graph-node="1"]').length).toBe(120);
    expect(mPane.querySelectorAll('[data-graph-node="1"]').length).toBe(120);
    for (const pane of [kPane, mPane]) {
      const svg = pane.querySelector<SVGSVGElement>("svg.n1k-gsvg")!;
      expect(svg.getAttribute("data-sf-cap")).toBe("library.m05.force-layout");
      expect(svg.querySelector("[data-plot-plane]")).not.toBeNull();
    }
    expect(kPane.getAttribute("data-side")).toBe("knowledge");
    expect(mPane.getAttribute("data-side")).toBe("memory");
    for (const g of Array.from(kPane.querySelectorAll<SVGGElement>('[data-graph-node="1"]'))) {
      expect(g.getAttribute("data-side")).toBe("knowledge");
    }
    for (const g of Array.from(mPane.querySelectorAll<SVGGElement>('[data-graph-node="1"]'))) {
      expect(g.getAttribute("data-side")).toBe("memory");
    }
    // Real gold/cyan theme variables on the root (paper), and dark mode switches to abyss exacts.
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-knowledge")).toBe("#8A5C18");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-memory")).toBe("#0B6E83");
    expect(GRAPH_THEME_PALETTE.paper.knowledge).toBe("#8A5C18");
    expect(GRAPH_THEME_PALETTE.paper.memory).toBe("#0B6E83");
    expect(GRAPH_THEME_PALETTE.abyss.knowledge).toBe("#FFD583");
    expect(GRAPH_THEME_PALETTE.abyss.memory).toBe("#92FAFF");

    // Show more extends only the requested side; service-cap remainder stays visible.
    clickById(root, "graph-show-more-knowledge");
    await wf(() => expect(byId(root, "graph-side-count-knowledge").textContent).toContain("显示 150 / 共 350 个节点"));
    expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 120 / 共 988 个节点");
    expect(byId(root, "graph-count").textContent).toContain("显示 270 / 共 1338 个关系节点");
    expect(maybeById(root, "graph-show-more-knowledge")).toBeNull();
    expect(byId(root, "graph-side-limit-knowledge").textContent).toContain("尚有 200 个未返回");
    clickById(root, "graph-show-more-memory");
    await wf(() => expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 150 / 共 988 个节点"));
    expect(byId(root, "graph-count").textContent).toContain("显示 300 / 共 1338 个关系节点");
    expect(byId(root, "graph-side-limit-memory").textContent).toContain("尚有 838 个未返回");

    // Dark theme keeps both clusters' exact abyss tokens on the same root.
    view.rerender(<MemoryWorkspace initialLens="graph" themeMode="dark" />);
    await wf(() => expect(byId(root, "graph-lens").classList.contains("n1k-abyss")).toBe(true));
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-knowledge")).toBe("#FFD583");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-memory")).toBe("#92FAFF");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-active")).toBe("#FFD583");

    // Mutation self-proof: without meta (or with a lying truncated=false) the honest totals and
    // remaining-count logic change loudly — the UI assertions above depend on preserving meta.
    const withoutMeta = graphSideTotals(mapKnowledgeGraph({ ...dto, meta: undefined }));
    expect(withoutMeta.totalAll).toBe(300);
    expect(withoutMeta.remainingAll).toBe(0);
    const lieTruncated = graphSideTotals(mapKnowledgeGraph({ ...dto, meta: { ...dto.meta, truncated: false } }));
    expect(lieTruncated.remainingAll).toBe(1038);
    expect(withoutMeta.totalAll).not.toBe(1338);
  });

  it("filters over the full returned set with honest counts and discloses unreachable skills", async () => {
    server = createFixtureServer().install();
    const dto = bigGraph();
    server.graph = dto;
    const mapped = mapKnowledgeGraph(dto);
    const counts = filterCounts(mapped, "skill");
    expect(counts.total).toBe(8);

    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "graph-node-skill:fn0")).not.toBeNull());
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(240);

    clickById(root, "graph-filter-skill");
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("显示 8 / 共 1338 个关系节点"));
    expect(byId(root, "graph-count").textContent).toContain("当前筛选在已返回节点中命中 8 个");
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(8);
    expect(maybeById(root, "graph-node-memory:m1")).toBeNull();
    expect(maybeById(root, "graph-node-doc:d0")).toBeNull();
    // The filtered-out knowledge side is an honest "not empty" guide with a reset path.
    expect(maybeById(root, "graph-pane-empty-knowledge")).not.toBeNull();
    expect(byId(root, "graph-pane-empty-knowledge").textContent).toContain("并非空库");
    // Real full-graph skill total (15) vs returned skills (8): unreachable ones are disclosed.
    expect(byId(root, "graph-skill-cap").textContent).toContain("本次接口返回 8 项");
    expect(byId(root, "graph-skill-cap").textContent).toContain("全图 15 项");
    expect(byId(root, "graph-skill-cap").textContent).toContain("尚有 7 项未随接口返回");

    // Reset the filter from the empty guide; all nodes return.
    clickById(root, "graph-empty-reset-knowledge");
    await wf(() => expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(240));
    expect(byId(root, "graph-filter-all").getAttribute("aria-pressed")).toBe("true");
    expect(maybeById(root, "graph-skill-cap")).toBeNull();

    // memory-doc filter drops skills only; memory side shows its 142 matched nodes (120 core).
    clickById(root, "graph-filter-memory");
    await wf(() => expect(byId(root, "graph-count").textContent).toContain("当前筛选在已返回节点中命中 292 个"));
    expect(root.querySelectorAll('[data-graph-node="1"]').length).toBe(240);
    expect(maybeById(root, "graph-node-skill:fn0")).toBeNull();
    expect(maybeById(root, "graph-node-memory:m1")).not.toBeNull();
    expect(byId(root, "graph-side-count-memory").textContent).toContain("筛选命中 142 个已返回节点");
  });

  it("verifies edge endpoints and serves details/neighbours from the full graph with hidden-neighbour state", async () => {
    server = createFixtureServer().install();
    const dto = edgeGraph();
    server.graph = dto;
    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "graph-node-memory:m1")).not.toBeNull());

    // Returned nodes: 3 knowledge + 135 memory; default core shows 3 + 120; verified edges 5,
    // of which 4 have both endpoints inside the rendered core (m-infer's tail is outside).
    expect(byId(root, "graph-side-count-knowledge").textContent).toContain("显示 3 / 共 3 个节点");
    expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 120 / 共 135 个节点");
    expect(byId(root, "graph-count").textContent).toContain("显示 123 / 共 138 个关系节点 · 4 条关系");
    expect(byId(root, "graph-side-foot-memory").textContent).toContain("120 个节点 · 2 条关联");

    // Valid edges are drawn inside their own panes; invalid ghost edges are never in the DOM.
    expect(byId(root, "graph-edge-k-valid").closest('[data-testid="graph-pane-knowledge"]')).not.toBeNull();
    expect(byId(root, "graph-edge-k-contains").closest('[data-testid="graph-pane-knowledge"]')).not.toBeNull();
    expect(byId(root, "graph-edge-m-valid").closest('[data-testid="graph-pane-memory"]')).not.toBeNull();
    expect(byId(root, "graph-edge-m-skill").closest('[data-testid="graph-pane-memory"]')).not.toBeNull();
    for (const ghost of ["k-cross", "m-cross", "m-ghost", "m-wrongside", "m-infer"]) {
      expect(maybeById(root, `graph-edge-${ghost}`), `ghost edge ${ghost}`).toBeNull();
    }

    // Select m1: detail comes from real node metadata; degree is the service's full degree.
    fireEvent.click(byId(root, "graph-node-memory:m1"));
    expect(byId(root, "graph-card-title").textContent).toBe("记忆甲");
    expect(byId(root, "graph-card-degree").textContent).toBe("关联 6 条");
    expect(byId(root, "graph-card-meta").textContent).toContain("AI 记忆与职能");
    expect(byId(root, "graph-card-meta").textContent).toContain("第 2 层");
    expect(byId(root, "graph-card-summary").textContent).toBe("记忆甲摘要");
    expect(byId(root, "graph-node-card").textContent).toContain("偏好");
    clickById(root, "graph-card-origin-btn");
    expect(byId(root, "graph-card-origin").textContent).toContain("来源引用：corpus:9");
    // Neighbours come from verified edges of the full returned graph (real degree 6 > 3 shown).
    expect(byId(root, "graph-card-neighbors").textContent).toContain("3 条真实关系");
    expect(byId(root, "graph-card-neighbors").textContent).toContain("1 个当前未显示");
    expect(byId(root, "graph-neighbor-memory:m2").getAttribute("data-neighbor-shown")).toBe("true");
    expect(byId(root, "graph-neighbor-skill:fn1").getAttribute("data-neighbor-shown")).toBe("true");
    const hiddenTail = byId(root, "graph-neighbor-memory:tail");
    expect(hiddenTail.getAttribute("data-neighbor-shown")).toBe("false");
    expect(byId(root, "graph-neighbor-hidden-memory:tail").textContent).toBe("未显示");
    // Cross-side ghost edges never leak into adjacency.
    expect(maybeById(root, "graph-neighbor-doc:ka")).toBeNull();

    // Hidden neighbour is selectable: it is kept visible in the pane and its real edge appears.
    fireEvent.click(hiddenTail);
    await wf(() => expect(byId(root, "graph-node-card").getAttribute("data-node-id")).toBe("memory:tail"));
    expect(maybeById(root, "graph-node-memory:tail")).not.toBeNull();
    expect(byId(root, "graph-card-title").textContent).toBe("尾部记忆");
    expect(byId(root, "graph-card-degree").textContent).toBe("关联 1 条");
    expect(byId(root, "graph-card-meta").textContent).toContain("第 3 层");
    expect(byId(root, "graph-edge-m-infer").closest('[data-testid="graph-pane-memory"]')).not.toBeNull();
    expect(byId(root, "graph-count").textContent).toContain("· 5 条关系");
    expect(byId(root, "graph-neighbor-memory:m1").getAttribute("data-neighbor-shown")).toBe("true");
    // Pane still respects the per-side core budget after keeping the selected node.
    expect(byId(root, "graph-side-count-memory").textContent).toContain("显示 120 / 共 135 个节点");
  });
});

/* ------------------------------------------------------------------ */
/* 2. pending-review queue layout, density, accept/leave/focus          */
/* ------------------------------------------------------------------ */

const LONG_BODY =
  "先确认配色检查的顺序，再核对留白上限。" +
  "这是完整正文里的一段较长说明，用来验证列表不会把原文全部倾倒出来。".repeat(6) +
  "依据：最早的原话在第二批记录里。";

function queueLayoutViolations(css: string): string[] {
  const violations: string[] = [];
  const block = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = css.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"));
    return match?.[1] ?? "";
  };
  if (!/overflow\s*:\s*hidden/.test(block(".mem-lens-body"))) violations.push("lens-body-overflow");
  if (!/grid-template-rows\s*:\s*minmax\(0,\s*1fr\)/.test(block(".mem-memory-grid"))) violations.push("grid-rows");
  if (!/overflow-y\s*:\s*auto/.test(block(".mem-memory-left"))) violations.push("left-scroll");
  if (!/overflow-y\s*:\s*auto/.test(block(".mem-memory-right"))) violations.push("right-scroll");
  if (/\.mem-cluster-section\s*\{[^}]*overflow\s*:\s*hidden/.test(css)) violations.push("cluster-clipped");
  if (/\.mem-cluster-grid\s*\{[^}]*overflow-y\s*:\s*auto/.test(css)) violations.push("nested-scroll");
  if (!/flex\s*:\s*none/.test(block(".mem-status-line"))) violations.push("footer-not-fixed");
  if (!/-webkit-line-clamp\s*:\s*2/.test(block(".mem-proposal-title"))) violations.push("title-clamp");
  if (!/-webkit-line-clamp\s*:\s*2/.test(block(".mem-proposal-summary"))) violations.push("summary-clamp");
  if (!/prefers-reduced-motion\s*:\s*reduce/.test(css)) violations.push("reduced-motion-missing");
  return violations;
}

describe("m6x memory · compact proposal queue and continuous review", () => {
  it("shows compact excerpt cards (full body on demand), one scroll per column and a fixed footer", async () => {
    server = createFixtureServer().install();
    server.ready[0]!.body = LONG_BODY;
    server.ready[0]!.storyCard.proposedBody = LONG_BODY;
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull());

    const card = byId(root, "proposal-card-prop-1");
    // Compact meta/title/excerpt: the full body (and its 依据 paragraph) is not dumped in the list.
    expect(card.textContent).not.toContain("依据：最早的原话");
    expect(card.textContent).not.toContain("建议收进记忆 ·");
    const summary = byId(root, "proposal-summary-prop-1").textContent ?? "";
    expect(summary).toBe(proposalExcerpt(LONG_BODY));
    expect(summary.length).toBeLessThanOrEqual(86);
    expect(summary.endsWith("…")).toBe(true);
    expect(summary).not.toContain("依据：最早的原话");
    expect(maybeById(root, "proposal-full-prop-1")).toBeNull();

    // Expand full text in place (no API call), and collapse back to the excerpt.
    const inboxBefore = server.requestsOf("GET", "/evolution/inbox").length;
    clickById(root, "proposal-expand-prop-1");
    expect(byId(root, "proposal-full-prop-1").textContent).toBe(LONG_BODY);
    expect(maybeById(root, "proposal-summary-prop-1")).toBeNull();
    expect(byId(root, "proposal-expand-prop-1").textContent).toBe("收起全文");
    expect(server.requestsOf("GET", "/evolution/inbox").length).toBe(inboxBefore);
    clickById(root, "proposal-expand-prop-1");
    expect(byId(root, "proposal-summary-prop-1").textContent).toBe(proposalExcerpt(LONG_BODY));
    // Evidence stays lazy: nothing is fetched until its own button is clicked.
    expect(server.requestsOf("GET", "/provenance/admission/prop-1").length).toBe(0);
    clickById(root, "proposal-evidence-btn-prop-1");
    await wf(() => expect(server!.requestsOf("GET", "/provenance/admission/prop-1").length).toBe(1));
    await wf(() => expect(byId(root, "proposal-evidence-list-prop-1").querySelectorAll("li").length).toBe(3));

    // Editing and adopting still use the FULL body (display-only truncation, contract unchanged).
    clickById(root, "proposal-edit-prop-1");
    const bodyInput = byId(root, "proposal-edit-textarea-prop-1") as HTMLTextAreaElement;
    expect(bodyInput.value).toBe(LONG_BODY);
    clickById(root, "proposal-cancel-edit-prop-1");

    // Single scroll chain per column + fixed footer, proven statically with a mutant that fails.
    expect(queueLayoutViolations(MEMORY_STYLES_CSS)).toEqual([]);
    const mutatedGridRows = MEMORY_STYLES_CSS.replace("grid-template-rows: minmax(0, 1fr);", "");
    expect(queueLayoutViolations(mutatedGridRows)).toContain("grid-rows");
    const mutatedRight = MEMORY_STYLES_CSS.replace(
      ".mem-memory-right {\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n  min-height: 0;\n  min-width: 0;\n  overflow-y: auto;",
      ".mem-memory-right {\n  display: flex;\n  flex-direction: column;\n  gap: 12px;\n  min-height: 0;\n  min-width: 0;",
    );
    expect(mutatedRight).not.toBe(MEMORY_STYLES_CSS);
    expect(queueLayoutViolations(mutatedRight)).toContain("right-scroll");
    const mutatedFooter = MEMORY_STYLES_CSS.replace(".mem-status-line {\n  flex: none;", ".mem-status-line {\n  flex: 1 1 auto;");
    expect(queueLayoutViolations(mutatedFooter)).toContain("footer-not-fixed");
    // DOM side: right column is the single named scroller, footer is a sibling below the body.
    const right = byId(root, "memory-right-scroll");
    expect(right.classList.contains("mem-memory-right")).toBe(true);
    expect(root.querySelector(".mem-memory-left")).not.toBeNull();
    expect(byId(root, "memory-cluster").parentElement).toBe(right);
    const body = root.querySelector(".mem-lens-body")!;
    const footer = root.querySelector(".mem-status-line")!;
    expect(footer.parentElement).toBe(root);
    expect(Array.from(body.children).includes(footer)).toBe(false);
  });

  it("collapses a successful accept, promotes the next card, moves focus and never pins accepted cards", async () => {
    server = createFixtureServer().install();
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull());
    const scroller = byId(root, "memory-right-scroll");
    scroller.scrollTop = 120;
    const scrollBefore = scroller.scrollTop;

    fireEvent.click(byId(root, "proposal-accept-prop-1"));
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-1/adopt").length).toBe(1));
    expect(server.requestsOf("POST", "/evolution/proposals/prop-1/adopt")[0]!.body).toEqual({ note: "direct_adopt" });
    // Leaving snapshot: out-of-flow, aria-hidden, present only during the 260ms fade.
    await wf(() => expect(maybeById(root, "proposal-leaving-prop-1")).not.toBeNull());
    expect(byId(root, "proposal-leaving-prop-1").getAttribute("aria-hidden")).toBe("true");
    // The accepted card is already out of the pending queue; next one takes over and gets focus.
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).toBeNull());
    await wf(() => expect(activeTestId()).toBe("proposal-accept-prop-2"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
    await wf(() => expect(maybeById(root, "proposal-leaving-prop-1")).toBeNull());
    expect(maybeById(root, "proposal-accepted-badge-prop-1")).toBeNull();
    expect(maybeById(root, "proposal-view-memory-prop-1")).toBeNull();
    expect(byId(root, "proposal-pending-count").textContent).toBe("2");
    expect(byId(root, "workspace-status").textContent).toContain("已收进记忆");
    const pendingCards = Array.from(root.querySelectorAll<HTMLElement>('.mem-proposal-list .mem-proposal-card[data-status="pending"]'));
    expect(pendingCards.map((c) => c.getAttribute("data-testid"))).toEqual(["proposal-card-prop-2", "proposal-card-prop-fn"]);
    expect(scroller.scrollTop).toBe(scrollBefore);
    // Footer receipt keeps the accepted memory reachable (not a pinned card).
    clickById(root, "status-view-accepted");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));

    // Continuous approval: accept the next promoted card, then the last pending one.
    clickById(root, "proposal-accept-prop-2");
    await wf(() => expect(server!.requestsOf("POST", "/evolution/proposals/prop-2/adopt").length).toBe(1));
    await wf(() => expect(activeTestId()).toBe("proposal-accept-prop-fn"));
    await wf(() => expect(maybeById(root, "proposal-card-prop-2")).toBeNull());
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-2"));
    expect(byId(root, "proposal-pending-count").textContent).toBe("1");

    clickById(root, "proposal-accept-prop-fn");
    await wf(() => expect(maybeById(root, "proposal-card-prop-fn")).toBeNull());
    await wf(() => expect(activeTestId()).toBe("proposal-section"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-fn"));
    expect(byId(root, "proposal-pending-count").textContent).toBe("0");
    // Accepted cards are never re-pinned; only the deferred (not-yet-ready) collapsed row remains.
    expect(root.querySelectorAll('.mem-proposal-list .mem-proposal-card[data-status="pending"]').length).toBe(0);
    expect(root.querySelectorAll('[data-status="accepted"]').length).toBe(0);
    expect(maybeById(root, "proposal-card-prop-3")?.getAttribute("data-status")).toBe("deferred");
    await wf(() => expect(root.querySelectorAll('[data-testid^="proposal-leaving-"]').length).toBe(0));
  });

  it("keeps the card and focus on failure, and removes without an overlay under reduced motion", async () => {
    server = createFixtureServer().install();
    server.failNext("POST", "/evolution/proposals/prop-1/adopt", 500, "ADOPT_FAILED", "写入失败");
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull());
    clickById(root, "proposal-accept-prop-1");
    await wf(() => expect(byId(root, "memory-action-error").textContent).toContain("收进记忆失败：写入失败"));
    expect(byId(root, "memory-action-error").getAttribute("role")).toBe("alert");
    expect(byId(root, "proposal-card-prop-1").getAttribute("data-status")).toBe("pending");
    expect(maybeById(root, "proposal-leaving-prop-1")).toBeNull();
    expect(byId(root, "proposal-pending-count").textContent).toBe("3");
    expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m1");
    expect(server.activeMemories().length).toBe(3);
    // Focus returns to the failed card's primary action once busy clears.
    await wf(() => expect(activeTestId()).toBe("proposal-accept-prop-1"));
    // Error is user-dismissible; the plain success receipt auto-clears on its own TTL.
    clickById(root, "memory-action-error-dismiss");
    expect(maybeById(root, "memory-action-error")).toBeNull();
    cleanup();
    server.uninstall();

    // Reduced motion: no leaving overlay, card removed immediately, focus still advances.
    server = createFixtureServer().install();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as typeof window.matchMedia;
    try {
      const reduced = render(<MemoryWorkspace statusTtlMs={500} />);
      const reducedRoot = byId(reduced.container, "memory-workspace");
      await wf(() => expect(maybeById(reducedRoot, "proposal-card-prop-1")).not.toBeNull());
      clickById(reducedRoot, "proposal-accept-prop-1");
      await wf(() => expect(byId(reducedRoot, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
      expect(maybeById(reducedRoot, "proposal-leaving-prop-1")).toBeNull();
      expect(maybeById(reducedRoot, "proposal-card-prop-1")).toBeNull();
      await wf(() => expect(activeTestId()).toBe("proposal-accept-prop-2"));
      // Private transient footer receipt appears, then clears on its TTL; errors stay dismissible.
      expect(byId(reducedRoot, "workspace-status").textContent).toContain("已收进记忆");
      expect(byId(reducedRoot, "workspace-status").getAttribute("role")).toBe("status");
      await wf(() => expect(byId(reducedRoot, "workspace-status").textContent).toBe(""), 2500);
      expect(maybeById(reducedRoot, "status-view-accepted")).not.toBeNull();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });
});

/* ------------------------------------------------------------------ */
/* 3. private feedback + illustration fallback                          */
/* ------------------------------------------------------------------ */

describe("m6x memory · feedback and illustration fallback", () => {
  it("uses the static still-life asset, falls back gracefully on image error, and keeps empty-state art", async () => {
    server = createFixtureServer().install();
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "memory-art-strip")).not.toBeNull());
    const strip = byId(root, "memory-art-strip");
    const img = strip.querySelector<HTMLImageElement>("img")!;
    const src = img.getAttribute("src") ?? "";
    expect(src).toBe("/superfish/api/v3/final-assets/r2-still-life-artbook.webp");
    expect(src).not.toContain("data:image");
    const frame = img.closest<HTMLElement>("[data-framed-art]")!;
    expect(frame).not.toBeNull();
    expect(frame.getAttribute("data-art-fallback")).toBe("false");
    fireEvent.error(img);
    await wf(() => expect(frame.getAttribute("data-art-fallback")).toBe("true"));
    expect(strip.querySelector("img")).toBeNull();
    const fallback = strip.querySelector<HTMLElement>('[data-testid="art-fallback"]')!;
    expect(fallback.getAttribute("role")).toBe("img");
    expect(fallback.getAttribute("aria-label")).toBe("画本与植物静物水彩插画");
    expect(fallback.querySelector("svg")).not.toBeNull();
    cleanup();
    server.uninstall();

    // Standalone ArtFrame fallback (any static art route) and genuinely empty graph state.
    const solo = render(<ArtFrame src="/superfish/api/v3/final-assets/missing.webp" alt="静物插图" eager />);
    const soloImg = solo.container.querySelector("img")!;
    fireEvent.error(soloImg);
    await wf(() => expect(solo.container.querySelector('[data-art-fallback="true"]')).not.toBeNull());
    expect(solo.container.querySelector<HTMLElement>('[data-testid="art-fallback"]')?.getAttribute("aria-label")).toBe("静物插图");
    cleanup();

    server = createEmptyServer().install();
    const empty = render(<MemoryWorkspace initialLens="graph" />);
    const emptyRoot = byId(empty.container, "memory-workspace");
    await wf(() => expect(maybeById(emptyRoot, "graph-empty")).not.toBeNull());
    const emptyImg = byId(emptyRoot, "graph-empty").querySelector("img")!;
    expect(emptyImg.getAttribute("src")).toBe("/superfish/api/v3/final-assets/r2-still-life-artbook.webp");
    expect(emptyImg.closest("[data-framed-art]")).not.toBeNull();
    fireEvent.error(emptyImg);
    await wf(() => expect(byId(emptyRoot, "graph-empty").querySelector('[data-art-fallback="true"]')).not.toBeNull());
  });

  it("exposes error retry and honest empty states without fabricating graph data", async () => {
    server = createFixtureServer().install();
    server.failNext("GET", "/n1/knowledge/graph", 500, "N1_KB_BOT_FAILED", "图谱服务异常");
    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(byId(root, "graph-error").textContent).toContain("图谱服务异常"));
    expect(byId(root, "graph-error").getAttribute("role")).toBe("alert");
    expect(maybeById(root, "graph-count")).toBeNull();
    clickById(root, "graph-retry");
    await wf(() => expect(maybeById(root, "graph-count")).not.toBeNull());
    expect(byId(root, "graph-pane-knowledge")).not.toBeNull();
    expect(byId(root, "graph-pane-memory")).not.toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* 4. p1-memory-fix@v2 targeted regressions (7 defects + mutation proof) */
/* ------------------------------------------------------------------ */

import { readFileSync } from "node:fs";

function readSource(rel: string): string {
  return readFileSync(new URL(rel, import.meta.url), "utf8");
}

const COLLECTION_SOURCE = readSource("../src/client/components/memory/useMemoryCollection.ts");
const WORKSPACE_SOURCE = readSource("../src/client/components/memory/MemoryWorkspace.tsx");
const GRAPH_LENS_SOURCE = readSource("../src/client/components/memory/RelationGraphLens.tsx");

function cssBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(escaped + "\\s*\\{([^}]*)\\}"));
  return match?.[1] ?? "";
}

function narrowMediaBlock(css: string): string {
  return css.match(/@media \(max-width: 900px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
}

/** Defects 1/4/5/6: static style contract; every key must be caught again when reverted. */
function memoryFixCssViolations(css: string): string[] {
  const out: string[] = [];
  const tag = cssBlock(css, ".mem-tag-title");
  if (!/flex\s*:\s*1 1 auto/.test(tag) || !/min-width\s*:\s*0/.test(tag) || /flex\s*:\s*none/.test(tag)) {
    out.push("tag-title-flex");
  }
  if (!/var\(--sf-font-body,\s*15px\)/.test(cssBlock(css, ".mem-exhibit-body"))) out.push("exhibit-body-fallback");
  const quote = cssBlock(css, ".mem-quote-text");
  if (!/var\(--sf-font-body,\s*15px\)/.test(quote) || /font-size\s*:\s*17px/.test(quote)) out.push("quote-text-token");
  if (!/var\(--sf-font-body,\s*15px\)/.test(cssBlock(css, ".mem-proposal-full"))) out.push("proposal-full-fallback");
  const mobile = cssBlock(css, ".mem-workspace .mem-cgraph .mem-cgraph-mobile");
  if (!/position\s*:\s*relative/.test(mobile) || !/z-index\s*:\s*1/.test(mobile)) out.push("mobile-switch-stacking");
  const narrow = narrowMediaBlock(css);
  const info = cssBlock(narrow, ".mem-workspace .mem-cgraph .mem-graph-info");
  if (!/flex\s*:\s*0 1 auto/.test(info) || /flex\s*:\s*none/.test(info)) out.push("narrow-info-flex");
  if (!/max-height\s*:\s*176px/.test(info)) out.push("narrow-info-max-height");
  if (!/min-height\s*:\s*280px/.test(cssBlock(narrow, ".mem-workspace .mem-cgraph .mem-cgraph-sea"))) {
    out.push("narrow-sea-min-height");
  }
  if (!/min-height\s*:\s*120px/.test(cssBlock(narrow, ".mem-workspace .mem-cgraph .mem-g2-viewport"))) {
    out.push("narrow-viewport-min-height");
  }
  return out;
}

/** Defect 2: accept flow source contract inside `acceptProposal` (deep-link scrolling stays intact). */
function acceptFlowViolations(source: string): string[] {
  const out: string[] = [];
  const start = source.indexOf("const acceptProposal = useCallback(");
  const end = source.indexOf("const saveMemoryDraft = useCallback(", start);
  const body = start >= 0 && end > start ? source.slice(start, end) : "";
  if (!body) return ["acceptProposal-not-found"];
  if (/setCardScrollTarget\(/.test(body)) out.push("accept-scrolls-to-cluster");
  const reloadIdx = body.indexOf("await Promise.all([reloadMemories(newId), reloadProposals()])");
  const acceptedIdx = body.indexOf("setAccepted(");
  if (reloadIdx < 0 || acceptedIdx < 0 || acceptedIdx < reloadIdx) out.push("accepted-before-reload-gap");
  return out;
}

/** Defect 3: the persistent footer entry must really switch lens before any located receipt. */
function footerRevealViolations(source: string): string[] {
  const out: string[] = [];
  const anchor = source.indexOf('data-testid="status-view-accepted"');
  const block = anchor >= 0 ? source.slice(anchor, anchor + 1400) : "";
  if (!block) return ["footer-entry-not-found"];
  if (!/setActiveLens\("memory"\)/.test(block)) out.push("cross-lens-no-switch");
  if (!/setSidePanelOpen\(false\)/.test(block)) out.push("cross-lens-side-panel-open");
  if (!/revealMemory\(just\.memoryId\)/.test(block)) out.push("footer-not-revealing-accepted");
  if (!/if \(found\) notify\(`已定位到刚收进的记忆/.test(block)) out.push("footer-fake-located-receipt");
  if (block.indexOf('setActiveLens("memory")') > block.indexOf("revealMemory(just.memoryId)")) {
    out.push("switch-after-reveal");
  }
  return out;
}

/** Defect 7: legend line keys use the same gold/cyan variables Graph.tsx draws edges with. */
function legendSourceViolations(source: string): string[] {
  const out: string[] = [];
  const direct = source.match(/data-legend-edge="direct"[\s\S]{0,400}?<line[^>]*stroke="([^"]+)"/);
  const weak = source.match(/data-legend-edge="weak"[\s\S]{0,400}?<line[^>]*stroke="([^"]+)"/);
  if (!direct) out.push("legend-direct-missing");
  else if (direct[1] !== "var(--n1k-g-knowledge)") out.push("legend-direct-not-gold");
  if (!weak) out.push("legend-weak-missing");
  else if (weak[1] !== "var(--n1k-g-memory)") out.push("legend-weak-not-cyan");
  if (/stroke="var\(--n1k-g-line\)"/.test(source)) out.push("legend-uses-low-contrast-line-token");
  return out;
}

describe("m6x memory · p1-memory-fix v2 static contracts with mutation self-proof", () => {
  it("keeps cluster titles shrinkable and body typography on the 15px token fallbacks", () => {
    expect(memoryFixCssViolations(MEMORY_STYLES_CSS)).toEqual([]);
    const fixedTitle = ".mem-tag-title {\n  flex: 1 1 auto;\n  min-width: 0;";
    expect(MEMORY_STYLES_CSS).toContain(fixedTitle);
    const revertedTitle = MEMORY_STYLES_CSS.replace(fixedTitle, ".mem-tag-title {\n  flex: none;");
    expect(revertedTitle).not.toBe(MEMORY_STYLES_CSS);
    expect(memoryFixCssViolations(revertedTitle)).toContain("tag-title-flex");

    const revertedBody = MEMORY_STYLES_CSS.replace(/var\(--sf-font-body, 15px\)/g, "var(--sf-font-body, 16px)");
    expect(revertedBody).not.toBe(MEMORY_STYLES_CSS);
    expect(memoryFixCssViolations(revertedBody)).toContain("exhibit-body-fallback");
    expect(memoryFixCssViolations(revertedBody)).toContain("proposal-full-fallback");

    const revertedQuote = MEMORY_STYLES_CSS.replace(
      ".mem-quote-text {\n  margin: 0;\n  font-size: var(--sf-font-body, 15px);",
      ".mem-quote-text {\n  margin: 0;\n  font-size: 17px;",
    );
    expect(memoryFixCssViolations(revertedQuote)).toContain("quote-text-token");
  });

  it("keeps the narrow mobile switch above the ambient canvas and the selected canvas non-zero", () => {
    const fixedMobile =
      ".mem-workspace .mem-cgraph .mem-cgraph-mobile {\n  /* Above the opaque ambient canvas (z-index 0) so narrow switch buttons stay visible. */\n  position: relative;\n  z-index: 1;\n  display: none;";
    expect(MEMORY_STYLES_CSS).toContain(fixedMobile);
    const revertedMobile = MEMORY_STYLES_CSS.replace(
      fixedMobile,
      ".mem-workspace .mem-cgraph .mem-cgraph-mobile {\n  display: none;",
    );
    expect(memoryFixCssViolations(revertedMobile)).toContain("mobile-switch-stacking");

    const revertedInfo = MEMORY_STYLES_CSS.replace(
      "    flex: 0 1 auto;\n    width: 100%;\n    max-height: 176px;",
      "    flex: none;\n    width: 100%;\n    max-height: 320px;",
    );
    expect(revertedInfo).not.toBe(MEMORY_STYLES_CSS);
    expect(memoryFixCssViolations(revertedInfo)).toContain("narrow-info-flex");
    expect(memoryFixCssViolations(revertedInfo)).toContain("narrow-info-max-height");

    const revertedSea = MEMORY_STYLES_CSS.replace(
      "  .mem-workspace .mem-cgraph .mem-cgraph-sea {\n    min-height: 280px;\n  }",
      "  .mem-workspace .mem-cgraph .mem-cgraph-sea {\n    min-height: 0;\n  }",
    );
    expect(memoryFixCssViolations(revertedSea)).toContain("narrow-sea-min-height");
    const revertedViewport = MEMORY_STYLES_CSS.replace(
      "  .mem-workspace .mem-cgraph .mem-g2-viewport {\n    min-height: 120px;\n  }",
      "  .mem-workspace .mem-cgraph .mem-g2-viewport {\n    min-height: 0;\n  }",
    );
    expect(memoryFixCssViolations(revertedViewport)).toContain("narrow-viewport-min-height");
  });

  it("suppresses the accepted card only after refresh and never scrolls to the star cluster", () => {
    expect(acceptFlowViolations(COLLECTION_SOURCE)).toEqual([]);
    // Deep-link / "view just accepted" positioning still uses cardScrollTarget elsewhere.
    const reveal = COLLECTION_SOURCE.slice(COLLECTION_SOURCE.indexOf("const revealMemory = useCallback("));
    expect(reveal.slice(0, reveal.indexOf("const selectMemory"))).toContain("setCardScrollTarget({ id, nonce");

    const scrolled = COLLECTION_SOURCE.replace(
      'notifyRef.current(edit ? "已按你改过的文字收进记忆" : "已收进记忆");',
      'setCardScrollTarget({ id: targetId || newId, nonce: scrollNonceRef.current });\n        notifyRef.current(edit ? "已按你改过的文字收进记忆" : "已收进记忆");',
    );
    expect(scrolled).not.toBe(COLLECTION_SOURCE);
    expect(acceptFlowViolations(scrolled)).toContain("accept-scrolls-to-cluster");

    const acceptedBlock = COLLECTION_SOURCE.match(/        \/\/ Commit the suppression[\s\S]*?        \}\)\);\n/)?.[0] ?? "";
    expect(acceptedBlock).toContain("setAccepted((prev) => ({");
    const early = COLLECTION_SOURCE.replace(acceptedBlock, "").replace(
      "        const [list] = await Promise.all([reloadMemories(newId), reloadProposals()]);",
      `${acceptedBlock}        const [list] = await Promise.all([reloadMemories(newId), reloadProposals()]);`,
    );
    expect(early).not.toBe(COLLECTION_SOURCE);
    expect(acceptFlowViolations(early)).toContain("accepted-before-reload-gap");
  });

  it("switches lens before the located receipt and keeps real gold/cyan legend strokes", () => {
    expect(footerRevealViolations(WORKSPACE_SOURCE)).toEqual([]);
    const noSwitch = WORKSPACE_SOURCE.replace(
      'setActiveLens("memory");\n              setSidePanelOpen(false);\n              void collection.revealMemory(just.memoryId)',
      "void collection.revealMemory(just.memoryId)",
    );
    expect(noSwitch).not.toBe(WORKSPACE_SOURCE);
    expect(footerRevealViolations(noSwitch)).toContain("cross-lens-no-switch");
    expect(footerRevealViolations(noSwitch)).toContain("cross-lens-side-panel-open");
    const fakeReceipt = WORKSPACE_SOURCE.replace(
      "if (found) notify(`已定位到刚收进的记忆：${just.title}`);",
      "notify(`已定位到刚收进的记忆：${just.title}`);",
    );
    expect(footerRevealViolations(fakeReceipt)).toContain("footer-fake-located-receipt");

    expect(legendSourceViolations(GRAPH_LENS_SOURCE)).toEqual([]);
    const revertedDirect = GRAPH_LENS_SOURCE.replace(
      '<line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-knowledge)"',
      '<line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-line)"',
    );
    expect(revertedDirect).not.toBe(GRAPH_LENS_SOURCE);
    expect(legendSourceViolations(revertedDirect)).toContain("legend-direct-not-gold");
    expect(legendSourceViolations(revertedDirect)).toContain("legend-uses-low-contrast-line-token");
    const revertedWeak = GRAPH_LENS_SOURCE.replace(
      '<line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-memory)"',
      '<line x1="1" y1="6" x2="27" y2="6" stroke="var(--n1k-g-line)"',
    );
    expect(legendSourceViolations(revertedWeak)).toContain("legend-weak-not-cyan");
  });
});

describe("m6x memory · p1-memory-fix v2 interactive accept and cross-lens receipt", () => {
  it("keeps the busy card mounted, moves focus before disabling and settles snapshot with removal", async () => {
    server = createFixtureServer().install();
    const baseFetch = server.fetch;
    let releaseAdopt: (() => void) | null = null;
    const adoptGate = new Promise<void>((resolve) => {
      releaseAdopt = resolve;
    });
    let adoptCalls = 0;
    const gatedFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.includes("/evolution/proposals/") && url.includes("/adopt")) {
        adoptCalls += 1;
        await adoptGate;
      }
      return baseFetch(input, init);
    };
    vi.stubGlobal("fetch", gatedFetch);

    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull());
    const scroller = byId(root, "memory-right-scroll") as HTMLDivElement;
    scroller.scrollTop = 0;

    fireEvent.click(byId(root, "proposal-accept-prop-1"));

    // In flight (adopt POST held open): no early disappearance, busy action natively disabled,
    // next action focusable via aria-disabled only, and keyboard focus already on it (not BODY).
    await wf(() => expect((byId(root, "proposal-accept-prop-1") as HTMLButtonElement).disabled).toBe(true));
    expect(adoptCalls).toBe(1);
    expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull();
    expect(byId(root, "proposal-accept-prop-1").textContent).toContain("处理中");
    const nextButton = byId(root, "proposal-accept-prop-2") as HTMLButtonElement;
    expect(nextButton.disabled).toBe(false);
    expect(nextButton.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).not.toBe(document.body);
    expect(activeTestId()).toBe("proposal-accept-prop-2");

    // Single flight: activating another card while busy must not fire a second adopt POST.
    fireEvent.click(nextButton);
    expect(adoptCalls).toBe(1);
    expect(server.requestsOf("POST", "/evolution/proposals/prop-2/adopt").length).toBe(0);

    releaseAdopt?.();
    // Snapshot and removal are observable in the same settled state (no blank window first).
    await wf(() => expect(maybeById(root, "proposal-leaving-prop-1")).not.toBeNull());
    expect(maybeById(root, "proposal-card-prop-1")).toBeNull();
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
    expect(byId(root, "proposal-pending-count").textContent).toBe("2");
    expect(scroller.scrollTop).toBe(0);
    expect(activeTestId()).toBe("proposal-accept-prop-2");
    expect(byId(root, "workspace-status").textContent).toContain("已收进记忆");
    await wf(() => expect(maybeById(root, "proposal-leaving-prop-1")).toBeNull());

    // Continuous review: activating the focused next action (what Enter does on a focused button)
    // accepts the following card and advances focus again without touching queue scroll.
    fireEvent.click(document.activeElement as HTMLElement);
    await wf(() => expect(maybeById(root, "proposal-card-prop-2")).toBeNull());
    await wf(() => expect(activeTestId()).toBe("proposal-accept-prop-fn"));
    expect(adoptCalls).toBe(2);
    expect(server.requestsOf("POST", "/evolution/proposals/prop-1/adopt").length).toBe(1);
    expect(server.requestsOf("POST", "/evolution/proposals/prop-2/adopt").length).toBe(1);
    expect(byId(root, "proposal-pending-count").textContent).toBe("1");
    expect(scroller.scrollTop).toBe(0);
  });

  it("really switches back to the memory lens before reporting the located receipt", async () => {
    server = createFixtureServer().install();
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "proposal-card-prop-1")).not.toBeNull());
    clickById(root, "proposal-accept-prop-1");
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
    expect(maybeById(root, "status-view-accepted")).not.toBeNull();

    const knowledgeTab = root.querySelector<HTMLButtonElement>(
      '[data-testid="memory-lens-tabs"] button[id$="-tab-knowledge"]',
    );
    expect(knowledgeTab).not.toBeNull();
    fireEvent.click(knowledgeTab!);
    await wf(() => expect(root.getAttribute("data-lens")).toBe("knowledge"));
    expect(maybeById(root, "memory-exhibit")).toBeNull();
    expect(maybeById(root, "status-view-accepted")).not.toBeNull();

    clickById(root, "status-view-accepted");
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    await wf(() => expect(byId(root, "memory-exhibit").getAttribute("data-memory-id")).toBe("m-adopted-prop-1"));
    expect(root.getAttribute("data-side-panel")).toBe("closed");
    await wf(() => expect(byId(root, "workspace-status").textContent).toContain("已定位到刚收进的记忆"));
    expect(byId(root, "memory-tag-m-adopted-prop-1").getAttribute("data-selected")).toBe("true");
  });

  it("renders gold/cyan legend line keys in both themes", async () => {
    server = createFixtureServer().install();
    server.graph = bigGraph();
    const view = render(<MemoryWorkspace initialLens="graph" />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(maybeById(root, "graph-count")).not.toBeNull());
    const legend = byId(root, "graph-legend");
    expect(legend.querySelector('[data-legend-edge="direct"] line')?.getAttribute("stroke")).toBe("var(--n1k-g-knowledge)");
    expect(legend.querySelector('[data-legend-edge="weak"] line')?.getAttribute("stroke")).toBe("var(--n1k-g-memory)");
    expect(legend.querySelectorAll('line[stroke="var(--n1k-g-line)"]').length).toBe(0);
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-knowledge")).toBe("#8A5C18");
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-memory")).toBe("#0B6E83");
    expect(GRAPH_THEME_PALETTE.paper.knowledge).toBe("#8A5C18");
    expect(GRAPH_THEME_PALETTE.paper.memory).toBe("#0B6E83");

    view.rerender(<MemoryWorkspace initialLens="graph" themeMode="dark" />);
    await wf(() => expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-knowledge")).toBe("#FFD583"));
    expect(byId(root, "graph-lens").style.getPropertyValue("--n1k-g-memory")).toBe("#92FAFF");
    expect(GRAPH_THEME_PALETTE.abyss.knowledge).toBe("#FFD583");
    expect(GRAPH_THEME_PALETTE.abyss.memory).toBe("#92FAFF");
    const darkLegend = byId(root, "graph-legend");
    expect(darkLegend.querySelector('[data-legend-edge="direct"] line')?.getAttribute("stroke")).toBe("var(--n1k-g-knowledge)");
    expect(darkLegend.querySelector('[data-legend-edge="weak"] line')?.getAttribute("stroke")).toBe("var(--n1k-g-memory)");
  });
});

/* ------------------------------------------------------------------ */
/* 5. credentials fifth lens (p1-cred-memory@v1)                        */
/* ------------------------------------------------------------------ */

const CREDENTIAL_PLAINTEXT_SENTINEL = "plaintext-sentinel-never-rendered";

/** Metadata-only snapshot in the real /library DTO shape; the sealed sentinel must never render. */
function credentialSnapshot() {
  return {
    items: [
      {
        id: "cred-ops-1",
        version: 3,
        kind: "credential",
        title: "发布服务器登录",
        location: "vault.example.test",
        account: "deploy-bot",
        secret: CREDENTIAL_PLAINTEXT_SENTINEL,
        note: "仅用于界面测试的元信息",
        environment: "生产",
        state: "active",
        source: "owner",
        sessionId: null,
        botId: null,
        updatedAt: "2026-12-31T00:00:00.000Z",
        links: [{ projectId: "proj-1", name: "项目甲", shared: false, readers: [] }],
      },
    ],
    projects: [{ projectId: "proj-1", name: "项目甲" }],
    members: [],
    supported: true,
    sources: [],
  };
}

function envelopeResponse(data: unknown): Response {
  const body = JSON.stringify({
    ok: true,
    data,
    error: null,
    meta: { ts: new Date().toISOString(), durationMs: 1 },
  });
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) } as unknown as Response;
}

/** Every non-/library request still hits the real mock contract server. */
function stubCredentialLibrary(serverInstance: MockApiServer, calls: string[]): void {
  const baseFetch = serverInstance.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/superfish/api/library" && method === "GET") {
      calls.push(raw);
      return envelopeResponse(credentialSnapshot());
    }
    if (url.pathname === "/superfish/api/library/warm") return envelopeResponse({ warmed: true });
    return baseFetch(input, init);
  });
}

function credentialCssViolations(css: string): string[] {
  const out: string[] = [];
  if (!/\.mem-workspace \.mem-cred\b/.test(css)) out.push("scope");
  if (!/var\(--sf-/.test(css) || !/var\(--mem-/.test(css)) out.push("theme-tokens");
  if (/#[0-9a-fA-F]{3,8}\b/.test(css)) out.push("raw-hex");
  if (!/font-size:\s*15px/.test(css)) out.push("15px");
  for (const m of css.matchAll(/font-size:\s*([\d.]+)px/g)) {
    if (Number(m[1]) < 15) out.push(`sub-15:${m[0]}`);
  }
  if (!/@media \(max-width:\s*\d+px\)/.test(css)) out.push("narrow");
  if (!/min-width:\s*0/.test(css) || !/overflow-wrap:\s*anywhere/.test(css)) out.push("overflow-guard");
  if (!/\.mem-workspace \.mem-cred \.sfl-editor-view/.test(css)) out.push("editor-sibling");
  if (!/grid-template-columns:\s*clamp\(/.test(css)) out.push("fluid-columns");
  if (/color-mix\s*\(/.test(css)) out.push("banned-color-mix");
  return out;
}

describe("m6x memory · credentials fifth lens (p1-cred-memory)", () => {
  it("shows the fifth tab, mounts the real global CredentialLibrary, lists metadata only and unmounts on lens switch", async () => {
    server = createFixtureServer().install();
    const libraryCalls: string[] = [];
    stubCredentialLibrary(server, libraryCalls);
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    const tabs = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="memory-lens-tabs"] [role="tab"]'));
    expect(tabs.map((t) => (t.textContent ?? "").trim())).toEqual(["记忆", "知识库", "语料", "关系图谱", "密码与凭证"]);
    expect(root.querySelector('[data-testid="credential-lens"]')).toBeNull();
    expect(root.querySelector(".sf-library")).toBeNull();
    expect(libraryCalls).toEqual([]);

    fireEvent.click(lensTab(root, "密码与凭证"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    const cred = byId(root, "credential-lens");
    await wf(() => expect(cred.textContent).toContain("新增凭据"));
    await wf(() => expect(cred.textContent).toContain("发布服务器登录"));

    // Real global CredentialLibrary from ProjectLibrary.tsx, fetched through the real /library path.
    expect(libraryCalls).toEqual(["/superfish/api/library"]);
    expect(cred.querySelector(".sf-library")?.getAttribute("data-global")).toBe("true");
    expect(cred.querySelector(".sf-library")?.getAttribute("aria-label")).toBe("凭据库");
    expect(cred.textContent).toContain("全局凭据库 · 明文只在授权查看时于本机解密显示");
    expect(byId(root, "credential-toolbar-meta").textContent).toContain("凭据列表仅含元信息");
    expect(cred.querySelector("style")?.textContent).toContain(".mem-workspace .mem-cred");
    // Full real credential controls are present: create, edit, archive and on-demand reveal (not auto-revealed).
    expect(cred.textContent).toContain("查看明文");
    expect(cred.textContent).toContain("编辑");
    expect(cred.textContent).toContain("归档");
    expect(cred.textContent).not.toContain("plaintext-sentinel-never-rendered");
    expect(cred.innerHTML).not.toContain(CREDENTIAL_PLAINTEXT_SENTINEL);
    // The list shows metadata (name, account, project count) but never the sealed plaintext.
    expect(cred.textContent).toContain("发布服务器登录");
    expect(cred.textContent).toContain("deploy-bot");
    expect(cred.textContent).toContain("1 个项目");
    const addButton = Array.from(cred.querySelectorAll<HTMLButtonElement>("button")).find((b) =>
      (b.textContent ?? "").includes("新增凭据"),
    );
    expect(addButton).toBeDefined();
    expect(addButton!.disabled).toBe(false);

    // Switching away immediately unmounts the whole sensitive subtree (never kept alive).
    fireEvent.click(lensTab(root, "记忆"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(root.querySelector(".sf-library")).toBeNull();
    expect(maybeById(root, "credential-toolbar-meta")).toBeNull();
    expect(root.textContent).not.toContain("发布服务器登录");
    expect(root.textContent).not.toContain("新增凭据");

    // Re-entering mounts a fresh instance and performs a second real request (no cached markup).
    fireEvent.click(lensTab(root, "密码与凭证"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("发布服务器登录"));
    expect(libraryCalls).toHaveLength(2);
    expect(libraryCalls[1]).toBe("/superfish/api/library");
  });

  it("honours initialLens=credentials and unmounts on shell isActive=false, discarding a pending /library response", async () => {
    server = createFixtureServer().install();
    const baseFetch = server.fetch;
    let releaseFirst: (() => void) | null = null;
    const signals: Array<AbortSignal | null | undefined> = [];
    let libraryCalls = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, "http://localhost");
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/superfish/api/library" && method === "GET") {
        libraryCalls += 1;
        if (libraryCalls === 1) {
          signals.push(init?.signal);
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return envelopeResponse(credentialSnapshot());
        }
        return envelopeResponse(credentialSnapshot());
      }
      if (url.pathname === "/superfish/api/library/warm") return envelopeResponse({ warmed: true });
      return baseFetch(input, init);
    });

    const view = render(<MemoryWorkspace initialLens="credentials" />);
    const root = byId(view.container, "memory-workspace");
    expect(root.getAttribute("data-lens")).toBe("credentials");
    await wf(() => expect(libraryCalls).toBe(1));
    expect(maybeById(root, "credential-lens")).not.toBeNull();
    const signal = signals[0];
    expect(signal?.aborted).toBe(false);
    expect(maybeById(root, "credential-lens")?.textContent).not.toContain("发布服务器登录");

    // The shell deactivates while the request is still unresolved: the mount must drop immediately.
    view.rerender(<MemoryWorkspace initialLens="credentials" isActive={false} />);
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(root.querySelector(".sf-library")).toBeNull();
    await wf(() => expect(signal?.aborted).toBe(true));

    // Late resolution must never backfill the sensitive list into the page.
    releaseFirst?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(root.textContent).not.toContain("发布服务器登录");
    expect(root.textContent).not.toContain("新增凭据");
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(root.querySelector(".sf-library")).toBeNull();

    // Re-activation mounts fresh and sends a second real request; nothing was kept alive in between.
    view.rerender(<MemoryWorkspace initialLens="credentials" isActive />);
    await wf(() => expect(libraryCalls).toBe(2));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("新增凭据"));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("发布服务器登录"));
  });

  it("routes credentials through requestedLens and guarded navTarget while preserving memory draft guards", async () => {
    server = createFixtureServer().install();
    const libraryCalls: string[] = [];
    stubCredentialLibrary(server, libraryCalls);
    const handled: number[] = [];
    const view = render(<MemoryWorkspace />);
    const root = byId(view.container, "memory-workspace");
    await wf(() => expect(byId(root, "memory-exhibit-title").textContent).toBe("封面的冷暖落点"));

    // Lens tab switch with an unsaved memory draft stays behind the existing guard.
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), {
      target: { value: "未保存的记忆草稿，切到凭据前必须被守卫拦住。" },
    });
    fireEvent.click(lensTab(root, "密码与凭证"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')?.textContent).toContain("还有未保存的草稿"));
    expect(root.getAttribute("data-lens")).toBe("memory");
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(libraryCalls).toEqual([]);
    fireEvent.click(byId(document, "kb-leave-guard-continue"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).toBeNull());
    expect((byId(root, "memory-edit-textarea") as HTMLTextAreaElement).value).toContain("未保存的记忆草稿");

    fireEvent.click(lensTab(root, "密码与凭证"));
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')).not.toBeNull());
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("发布服务器登录"));
    expect(libraryCalls).toHaveLength(1);

    // requestedLens prop opens the fifth lens through the same leave-lens path.
    fireEvent.click(lensTab(root, "记忆"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    view.rerender(<MemoryWorkspace requestedLens={{ id: "credentials", nonce: 1 }} />);
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("发布服务器登录"));
    expect(libraryCalls).toHaveLength(2);

    // navTarget lens=credentials is guarded while a memory draft is dirty; discard proceeds and acknowledges.
    fireEvent.click(lensTab(root, "记忆"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("memory"));
    clickById(root, "memory-edit-btn");
    fireEvent.change(byId(root, "memory-edit-textarea"), {
      target: { value: "深链切到凭据前的未保存草稿。" },
    });
    view.rerender(
      <MemoryWorkspace navTarget={{ lens: "credentials", seq: 11 }} onNavTargetHandled={(seq) => handled.push(seq)} />,
    );
    await wf(() => expect(document.querySelector('[data-testid="kb-leave-guard"]')?.textContent).toContain("还有未保存的草稿"));
    expect(root.getAttribute("data-lens")).toBe("memory");
    expect(handled).toEqual([]);
    expect(maybeById(root, "credential-lens")).toBeNull();
    expect(libraryCalls).toHaveLength(2);
    fireEvent.click(byId(document, "kb-leave-guard-discard"));
    await wf(() => expect(root.getAttribute("data-lens")).toBe("credentials"));
    await wf(() => expect(handled).toEqual([11]));
    await wf(() => expect(byId(root, "credential-lens").textContent).toContain("发布服务器登录"));
    expect(libraryCalls).toHaveLength(3);
  });

  it("keeps the credential skin scoped to the memory workspace with 15px+ type, theme tokens and narrow rules", () => {
    expect(credentialCssViolations(CREDENTIAL_STYLES_CSS)).toEqual([]);
    expect(CREDENTIAL_STYLES_CSS).toContain(".mem-workspace .mem-cred");
    expect(CREDENTIAL_STYLES_CSS).toContain("font-size: 15px");
    expect(CREDENTIAL_STYLES_CSS).toContain("var(--sf-accent)");
    expect(CREDENTIAL_STYLES_CSS).toContain("var(--mem-paper)");
    expect(CREDENTIAL_STYLES_CSS).toContain("@media (max-width: 1120px)");
    expect(CREDENTIAL_STYLES_CSS).toContain(".mem-workspace .mem-cred .sfl-editor-view");
    // Mutation self-proof: a sub-15px size, removed tokens or removed narrow rules fail loudly.
    const tooSmall = CREDENTIAL_STYLES_CSS.replace("font-size: 15px;", "font-size: 14px;");
    expect(tooSmall).not.toBe(CREDENTIAL_STYLES_CSS);
    expect(credentialCssViolations(tooSmall).some((v) => v.startsWith("sub-15:"))).toBe(true);
    const noTokens = CREDENTIAL_STYLES_CSS.replace(/var\(--/g, "red(");
    expect(noTokens).not.toBe(CREDENTIAL_STYLES_CSS);
    expect(credentialCssViolations(noTokens)).toContain("theme-tokens");
    const noNarrow = CREDENTIAL_STYLES_CSS.replace(/@media \(max-width: 1120px\)/, "@media (min-width: 1120px)").replace(
      /@media \(max-width: 900px\)/,
      "@media (min-width: 900px)",
    );
    expect(noNarrow).not.toBe(CREDENTIAL_STYLES_CSS);
    expect(credentialCssViolations(noNarrow)).toContain("narrow");
    const rawHex = `${CREDENTIAL_STYLES_CSS}\n.mem-workspace .mem-cred .probe { color: #123456; }`;
    expect(credentialCssViolations(rawHex)).toContain("raw-hex");
  });
});
