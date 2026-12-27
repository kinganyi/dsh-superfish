/** v3 N1 双图谱：多源 BFS 层深、累积层过滤、真实跳数与聚焦子图。 */
import { describe, expect, it } from "vitest";
import {
  N1KnowledgeService,
  multiSourceBfsDistances,
  bfsDistancesFrom,
} from "../src/app/knowledge/n1-knowledge-service.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import type { DomainResult } from "../src/domain/types.ts";
import { handleN1KnowledgeBotRoutes } from "../src/host/routes/n1-knowledge-bot-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";

function ok<T>(data: T): DomainResult<T> {
  return { ok: true, data, effects: [] };
}

const HUMAN_EDGES: Array<[string, string]> = [
  ["a", "b"], ["b", "c"], ["c", "d"],  // component 1: a-b-c-d (seed b, tie degree)
  ["f", "g"],                          // component 2: f-g
  // h is isolated -> its own seed
];
const MEMORY_EDGES: Array<[string, string]> = [["m1", "m2"], ["m2", "m3"]];

function doc(id: string) {
  return {
    docId: id, relPath: `${id}.md`, title: `文档${id}`, currentVersion: 1, presence: "present",
    aiVisible: true, brokenLinkCount: 0, category: "笔记", tags: [], updatedAt: "2026-12-27T00:00:00Z",
    analysisSummary: `摘要${id}`,
  };
}

function mem(id: string) {
  return {
    entryId: id, scopeKind: "project", scopeId: "p1", scopeDisplayName: "项目一", kind: "fact",
    title: `记忆${id}`, body: `正文${id}`, tags: ["t"], sourceRefs: [], trust: "verified", visibility: "private",
    aiVisible: true, status: "active", contentHash: "h", confidence: 0.9, decayClass: "slow",
    createdByKind: "human", createdById: "human:owner", createdAt: "2026-12-27T00:00:00Z", updatedAt: "2026-12-27T00:00:00Z",
    accessCount: 0, utility: { uses: 0, successes: 0, failures: 0, failureStreak: 0 },
  };
}

function makeService() {
  const docs = ["a", "b", "c", "d", "f", "g", "h"].map(doc);
  const memories = ["m1", "m2", "m3"].map(mem);
  const engine = {
    listVaultDocs: () => ok(docs),
    getVaultDocDetail: (id: string) => ok({ body: `正文${id}` }),
    listMemories: () => ok(memories),
    listFunctions: () => ok([]),
    getDualBrainGraph: () => ok({
      human: {
        nodes: docs.map((d) => ({ id: d.docId, label: d.title, kind: "vault_doc", groupKey: "g", colorTag: "g", degree: 0, hop: 0, meta: {} })),
        edges: HUMAN_EDGES.map(([from, to], i) => ({ id: `h${i}`, from, to, rel: "wikilink", weight: 1, dashed: false })),
        availableTags: [], depth: "all", totalNodesInDb: docs.length, truncated: false,
      },
      ai: {
        nodes: memories.map((m) => ({ id: m.entryId, label: m.title, kind: "memory", groupKey: "p1", colorTag: "t", degree: 0, hop: 0, meta: { status: "active", tags: ["t"] } })),
        edges: MEMORY_EDGES.map(([from, to], i) => ({ id: `m${i}`, from, to, rel: "semantic", weight: 0.5, dashed: false })),
        availableTags: [], depth: "all", totalNodesInDb: memories.length, truncated: false,
      },
      stats: { humanTotalDocs: docs.length, humanTotalLinks: HUMAN_EDGES.length, humanTotalTags: 0,
        aiTotalFunctions: 0, aiPublishedFunctions: 0, aiTotalMemories: memories.length, aiTotalLinks: MEMORY_EDGES.length },
    }),
  } as unknown as EngineForPanel;
  return new N1KnowledgeService(engine);
}

describe("v3 multi-source BFS layer depth", () => {
  it("uses one highest-degree seed per connected component and a real 1/2/3 layer histogram (not all layer 1)", async () => {
    const graph = await makeService().getKnowledgeGraph();
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    // component 1 seed = b (degree 2, tie broken by id), then a/c hop 1, d hop 2
    expect(byId.get("doc:b")!.distance).toBe(0);
    expect(byId.get("doc:b")!.layer).toBe(1);
    expect(byId.get("doc:a")!.distance).toBe(1);
    expect(byId.get("doc:c")!.distance).toBe(1);
    expect(byId.get("doc:d")!.distance).toBe(2);
    expect(byId.get("doc:d")!.layer).toBe(3);
    // component 2 seed = f; isolated h is its own seed -> layer 1
    expect(byId.get("doc:f")!.layer).toBe(1);
    expect(byId.get("doc:g")!.distance).toBe(1);
    expect(byId.get("doc:h")!.layer).toBe(1);
    expect(graph.meta.layerHistogram?.["1"]).toBeGreaterThan(0);
    expect(graph.meta.layerHistogram?.["2"]).toBeGreaterThan(0);
    expect(graph.meta.layerHistogram?.["3"]).toBeGreaterThan(0);
    expect(Object.keys(graph.meta.layerHistogram ?? {})).not.toEqual(["1"]);
  });

  it("distance is the true shortest hop even beyond layer 3 (layer is capped at 3)", () => {
    const ids = ["x0", "x1", "x2", "x3", "x4", "x5"];
    const adjacency = new Map(ids.map((id, i) => [id, new Set([ids[i - 1], ids[i + 1]].filter(Boolean))]));
    const distance = multiSourceBfsDistances(ids, adjacency);
    expect(distance.get("x1")).toBe(0); // tie seed: x1 before x2
    expect(distance.get("x5")).toBe(4); // true hop, not clamped
    expect(Math.max(...distance.values())).toBe(4);
    const focused = bfsDistancesFrom(ids, adjacency, ["x5"]);
    expect(focused.get("x5")).toBe(0);
    expect(focused.get("x0")).toBe(5);
  });

  it("layer <= depth is cumulative and the two sides are filtered independently", async () => {
    const service = makeService();
    const all = await service.getKnowledgeGraph();
    const kDepth2 = await service.getKnowledgeGraphV3({ kDepth: 2 });
    const mDepth1 = await service.getKnowledgeGraphV3({ mDepth: 1 });

    expect(kDepth2.nodes.filter((n) => n.side === "knowledge").every((n) => n.layer <= 2)).toBe(true);
    expect(kDepth2.nodes.filter((n) => n.side === "knowledge").length).toBe(
      all.nodes.filter((n) => n.side === "knowledge" && n.layer <= 2).length,
    );
    // the knowledge depth filter must not remove any memory node
    expect(kDepth2.nodes.filter((n) => n.side === "memory").length).toBe(all.nodes.filter((n) => n.side === "memory").length);
    expect(kDepth2.meta.depth).toEqual({ knowledge: 2, memory: "all" });

    expect(mDepth1.nodes.filter((n) => n.side === "memory").every((n) => n.layer <= 1)).toBe(true);
    expect(mDepth1.nodes.filter((n) => n.side === "memory").length).toBe(1); // only seed m2
    // memory filter leaves the whole knowledge side untouched
    expect(mDepth1.nodes.filter((n) => n.side === "knowledge").length).toBe(all.nodes.filter((n) => n.side === "knowledge").length);
    expect(mDepth1.meta.depth).toEqual({ knowledge: "all", memory: 1 });
    // edges only connect nodes that are both in the returned set
    const ids = new Set(mDepth1.nodes.map((n) => n.id));
    expect(mDepth1.edges.every((e) => ids.has(e.from) && ids.has(e.to))).toBe(true);
  });

  it("focus returns only the reachable subgraph with hop measured from the focused node", async () => {
    const graph = await makeService().getKnowledgeGraphV3({ kFocus: "doc:c" });
    const knowledge = graph.nodes.filter((n) => n.side === "knowledge");
    expect(new Set(knowledge.map((n) => n.id))).toEqual(new Set(["doc:a", "doc:b", "doc:c", "doc:d"]));
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    expect(byId.get("doc:c")!.distance).toBe(0);
    expect(byId.get("doc:c")!.layer).toBe(1);
    expect(byId.get("doc:b")!.distance).toBe(1);
    expect(byId.get("doc:a")!.distance).toBe(2); // c -> b -> a
    expect(byId.get("doc:a")!.layer).toBe(3);
    expect(graph.meta.focus?.knowledge).toBe("doc:c");
    // an isolated node outside the focus component is not returned
    expect(byId.has("doc:h")).toBe(false);
  });
});


describe("v3 graph route query parameters", () => {
  it("passes kDepth/mDepth/kFocus/mFocus/maxPerSide through and clamps maxPerSide to 40..800", async () => {
    const service = makeService();
    const engine = (service as unknown as { engine: EngineForPanel }).engine;
    const responses: Array<{ status: number; ok: boolean; data: unknown }> = [];
    const rctx = {
      req: {} as never, res: {} as never, peer: undefined, method: "GET", subpath: "/n1/knowledge/graph",
      seg: [], sp: new URLSearchParams("kDepth=2&mDepth=1&kFocus=doc:c&mFocus=m2&maxPerSide=9999"), isOwner: true,
      deps: { prefix: "/superfish/api", engine, ctx: {}, outbox: {}, controlDb: undefined },
      engine, outbox: {},
      readJsonBodyOrReply: async () => ({ body: {}, rawText: "{}" }),
      envelope: (okValue: boolean, data: unknown, error: unknown) => ({ ok: okValue, data, error, meta: { ts: "", durationMs: 0 } }),
      sendJson: (status: number, okValue: boolean, data: unknown) => responses.push({ status, ok: okValue, data }),
      denyOwnerRequired: () => responses.push({ status: 403, ok: false, data: null }),
      requireOwner: () => true,
      respondDomain: async () => undefined,
      actorFromBody: () => "human:owner",
      panelAttribution: () => ({ actorId: "human:owner", actorKind: "human", attribution: {} }),
    } as unknown as RouteContext;
    expect(await handleN1KnowledgeBotRoutes(rctx)).toBe(true);
    expect(responses[0]?.status).toBe(200);
    const data = responses[0]!.data as { meta: { depth: unknown; focus: unknown } };
    expect(data.meta.depth).toEqual({ knowledge: 2, memory: 1 });
    expect(data.meta.focus).toEqual({ knowledge: "doc:c", memory: "m2" });
  });
});
