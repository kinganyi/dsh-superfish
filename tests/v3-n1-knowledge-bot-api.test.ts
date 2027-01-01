/** Stage N1 knowledge-memory and partner BOT route/service coverage. */
import { afterEach, describe, expect, it } from "vitest";
import { openSqlite, type SqlDatabase } from "../src/storage/sqlite-engine.ts";
import { ensureMigrations } from "../src/storage/migrator.ts";
import { N1KnowledgeService } from "../src/app/knowledge/n1-knowledge-service.ts";
import { N1BotOverviewService } from "../src/app/bots/n1-bot-overview-service.ts";
import { handleN1KnowledgeBotRoutes } from "../src/host/routes/n1-knowledge-bot-routes.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import type { DomainResult } from "../src/domain/types.ts";

const TS = "2026-12-25T10:00:00.000Z";
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function migratedDb(kind: "control" | "memory"): SqlDatabase {
  const db = openSqlite(":memory:");
  ensureMigrations(db, kind);
  cleanups.push(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  });
  return db;
}

function ok<T>(data: T): DomainResult<T> {
  return { ok: true, data, effects: [] };
}

function memory(
  entryId: string,
  scopeKind: "project" | "role" | "bot" | "session",
  scopeId: string,
  scopeDisplayName: string,
  status = "active",
  sourceRefs: readonly unknown[] = [],
): Record<string, unknown> {
  return {
    entryId,
    scopeKind,
    scopeId,
    scopeDisplayName,
    kind: "lesson",
    title: entryId,
    body: `${entryId} body`,
    tags: [entryId === "mem-own" ? "pinned" : "shared"],
    sourceRefs,
    trust: "verified",
    visibility: "private",
    aiVisible: true,
    status,
    contentHash: `${entryId}-hash`,
    confidence: 0.9,
    decayClass: "stable",
    createdByKind: "human",
    createdById: "human:owner",
    createdAt: TS,
    updatedAt: TS,
    accessCount: 0,
    utility: { uses: 0, successes: 0, failures: 0, failureStreak: 0 },
  };
}

function fixture() {
  const controlDb = migratedDb("control");
  const memoryDb = migratedDb("memory");
  const docDetails = new Map<string, Record<string, unknown>>([
    [
      "doc-1",
      {
        docId: "doc-1",
        rootFingerprint: "root-1",
        relPath: "guides/one.md",
        title: "One guide",
        currentVersion: 1,
        presence: "present",
        aiVisible: true,
        brokenLinkCount: 0,
        category: "指南",
        tags: ["guide"],
        updatedAt: TS,
        body: "# One\n正文一",
        frontmatter: { sourceSessionId: "source-session-1" },
        contentSha256: "sha-1",
        outgoingLinks: [],
        backlinks: [],
      },
    ],
  ]);
  const memories = new Map<string, Record<string, unknown>>([
    ["mem-own", memory("mem-own", "bot", "bot-1", "采编 BOT")],
    ["mem-project", memory("mem-project", "project", "project-1", "N1 项目")],
    ["proposal-1", memory("proposal-1", "role", "role:knowledge", "知识摘录", "pending")],
  ]);
  const skill = {
    functionId: "skill-1",
    slug: "research",
    name: "研究职能",
    summary: "整理来源并给出可复核摘要",
    level: "L2",
    status: "published",
    revision: 2,
    updatedAt: TS,
  };
  const bot: Record<string, unknown> = {
    botId: "bot-1",
    name: "采编 BOT",
    kind: "specialist",
    roleKey: "worker",
    scopeKind: "project",
    scopeId: "project-1",
    personaRef: null,
    memoryScope: "bot:bot-1",
    status: "active",
    isFlagship: false,
    activeVersion: 1,
    avoidFrozen: false,
    avoidFrozenAt: null,
    avoidFrozenBy: null,
    owner: null,
    createdAt: TS,
    lastSeenAt: TS,
    runtimeNodeId: null,
    runtimeNodeName: null,
    currentVersion: {
      revisionId: "rev-1",
      functionId: "bot-1",
      revision: 1,
      status: "active",
      promptText: "从真实来源中整理知识",
      expectedText: "有出处的摘要",
      whenText: "需要研究时",
    },
    activeWriter: null,
    mountedFunctions: [skill],
  };
  const proposalCalls: unknown[] = [];
  const reviewCalls: unknown[] = [];
  const editCalls: unknown[] = [];
  const trashCalls: unknown[] = [];
  const forgetCalls: unknown[] = [];
  const profileCalls: unknown[] = [];
  const sessions = [
    {
      sessionUid: "dsh-live",
      sessionId: "host-dsh",
      host: "dsh",
      hostArchived: false,
      hostBlank: false,
      status: "active",
      title: "实时 DSH 会话",
      projectId: "project-1",
    },
    {
      sessionUid: "claude-live",
      sessionId: "host-claude",
      host: "claude",
      hostArchived: false,
      hostBlank: false,
      status: "active",
      title: "外部会话",
      projectId: "project-1",
    },
    {
      sessionUid: "dsh-closed",
      sessionId: "host-closed",
      host: "dsh",
      hostArchived: false,
      hostBlank: false,
      status: "closed",
      title: "旧会话",
      projectId: "project-1",
    },
  ];
  const engine = {
    listVaultDocs: () => ok([...docDetails.values()].map((doc) => ({ ...doc }))),
    getVaultDocDetail: (id: string) => ok(docDetails.get(id)),
    listMemories: (filter?: { scopeKind?: string }) => {
      const values = [...memories.values()];
      return ok(filter?.scopeKind ? values.filter((item) => item.scopeKind === filter.scopeKind) : values);
    },
    getMemoryDetail: (id: string) => ok(memories.get(id)),
    listFunctions: () => ok([skill]),
    getFunctionDetail: () => ok(skill),
    getDualBrainGraph: () =>
      ok({
        human: {
          nodes: [{ id: "doc-1", label: "One guide", kind: "vault_doc", groupKey: "guides", colorTag: "blue", degree: 0, hop: 1, meta: { tags: ["guide"] } }],
          edges: [],
          availableTags: ["guide"],
          depth: "all",
          totalNodesInDb: 1,
          truncated: false,
        },
        ai: {
          nodes: [{ id: "mem-own", label: "mem-own", kind: "memory", groupKey: "bot:bot-1", colorTag: "green", degree: 0, hop: 2, meta: { status: "active", tags: ["pinned"] } }],
          edges: [],
          availableTags: ["pinned"],
          depth: "all",
          totalNodesInDb: 1,
          truncated: false,
        },
        stats: { humanTotalDocs: 1, humanTotalLinks: 0, humanTotalTags: 1, aiTotalFunctions: 1, aiPublishedFunctions: 1, aiTotalMemories: 2, aiTotalLinks: 0 },
      }),
    resolveProvenance2Hop: () =>
      ok({
        root: { title: "One guide", excerpt: "原始正文" },
        hop1: [{ rel: "derived_from", node: { title: "来源会话", excerpt: "source-session-1" } }],
        hop2: [],
      }),
    proposeEvolutionItem: (input: Record<string, unknown>) => {
      proposalCalls.push(input);
      const created = memory("proposal-1", "role", "role:knowledge", "知识摘录", "pending", input.sourceRefs as unknown[]);
      memories.set("proposal-1", created);
      return ok({ proposalId: "proposal-1" });
    },
    adoptEvolutionProposal: (input: Record<string, unknown>) => {
      reviewCalls.push({ action: "approve", input });
      const item = memories.get(String(input.proposalId));
      if (item) item.status = "active";
      return ok({});
    },
    rejectEvolutionProposal: (input: Record<string, unknown>) => {
      reviewCalls.push({ action: "reject", input });
      const item = memories.get(String(input.proposalId));
      if (item) item.status = "rejected";
      return ok({});
    },
    updateVaultDocContent: (id: string, input: Record<string, unknown>) => {
      editCalls.push({ id, input });
      const item = docDetails.get(id);
      if (item) {
        item.body = input.content;
        item.contentSha256 = "sha-edited";
        item.currentVersion = Number(item.currentVersion) + 1;
      }
      return ok(item);
    },
    trashVaultDoc: (id: string, input: Record<string, unknown>) => {
      trashCalls.push({ id, input });
      const item = docDetails.get(id);
      if (item) item.presence = "trashed";
      return ok({});
    },
    listBots: () => ok([bot]),
    getBotDetail: () => ok(bot),
    listBotSharedMemories: () => ok([memories.get("mem-own")].filter(Boolean)),
    listSessionsByBot: () => ok(sessions),
    listProjectMemberships: () =>
      ok([
        {
          membershipId: "membership-1",
          projectId: "project-1",
          streamId: null,
          streamName: null,
          botId: "bot-1",
          botName: "采编 BOT",
          runtimeNodeId: null,
          runtimeNodeName: null,
          role: "worker",
          sessionUid: "dsh-live",
          hostSessionId: "host-dsh",
          sessionTitle: "实时 DSH 会话",
          sessionStatus: "active",
          presetId: "standard",
          title: "执行成员",
          status: "active",
          assignedBy: "human:owner",
          createdAt: TS,
          updatedAt: TS,
        },
      ]),
    getProjectDetail: () => ok({ project: { name: "N1 项目" } }),
    renameBot: (id: string, name: string, actorId: string, attribution: unknown) => {
      profileCalls.push({ kind: "rename", id, name, actorId, attribution });
      bot.name = name;
      return ok({});
    },
    updateBotVersion: (id: string, patch: Record<string, unknown>, actorId: string, attribution: unknown) => {
      profileCalls.push({ kind: "bio", id, patch, actorId, attribution });
      (bot.currentVersion as Record<string, unknown>).promptText = patch.expectedText;
      return ok({});
    },
    forgetMemory: (id: string, reason: string, actorId: string, attribution: unknown) => {
      forgetCalls.push({ id, reason, actorId, attribution });
      memories.delete(id);
      return ok({});
    },
  } as unknown as EngineForPanel;
  return { controlDb, memoryDb, engine, docDetails, memories, proposalCalls, reviewCalls, editCalls, trashCalls, forgetCalls, profileCalls };
}

type Response = { status: number; ok: boolean; data: unknown; error: unknown };

function routeContext(
  fixtureValue: ReturnType<typeof fixture>,
  method: string,
  subpath: string,
  body: Record<string, unknown> = {},
  isOwner = true,
  query = "",
): { rctx: RouteContext; responses: Response[] } {
  const responses: Response[] = [];
  const rctx = {
    req: {} as never,
    res: {} as never,
    peer: undefined,
    method,
    subpath,
    seg: [],
    sp: new URLSearchParams(query),
    isOwner,
    deps: { prefix: "/superfish/api", engine: fixtureValue.engine, ctx: {}, outbox: {}, controlDb: fixtureValue.controlDb },
    engine: fixtureValue.engine,
    outbox: {},
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (okValue: boolean, data: unknown, error: unknown) => ({ ok: okValue, data, error, meta: { ts: TS, durationMs: 0 } }),
    sendJson: (status: number, okValue: boolean, data: unknown, error: unknown) => responses.push({ status, ok: okValue, data, error }),
    denyOwnerRequired: () => responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } }),
    requireOwner: () => {
      if (!isOwner) {
        responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } });
        return false;
      }
      return true;
    },
    respondDomain: async () => undefined,
    actorFromBody: () => "human:owner",
    panelAttribution: (_owner: boolean, actor: string) => ({ actorId: actor, actorKind: "human", attribution: { recordedBy: "panel" } }),
  } as unknown as RouteContext;
  return { rctx, responses };
}

async function dispatch(
  fixtureValue: ReturnType<typeof fixture>,
  method: string,
  subpath: string,
  body: Record<string, unknown> = {},
  isOwner = true,
  query = "",
) {
  const { rctx, responses } = routeContext(fixtureValue, method, subpath, body, isOwner, query);
  return { handled: await handleN1KnowledgeBotRoutes(rctx), responses };
}

describe("N1 knowledge and BOT services", () => {
  it("keeps the dual graph split into knowledge and memory sides", async () => {
    const f = fixture();
    const payload = await new N1KnowledgeService(f.engine, f.controlDb).getKnowledgeGraph();
    expect(payload.nodes.filter((node) => node.side === "knowledge").every((node) => node.readerRef?.startsWith("doc:") || node.readerRef?.startsWith("folder:"))).toBe(true);
    expect(payload.nodes.filter((node) => node.side === "memory").every((node) => node.readerRef?.startsWith("mem:") || node.readerRef?.startsWith("skill:"))).toBe(true);
    expect(payload.nodes.find((node) => node.id === "doc:doc-1")?.layer).toBe(1);
    // v3 多源 BFS：无关系边的孤立节点自成种子 → distance 0 → layer 1（旧 hop 直读口径已废弃）。
    expect(payload.nodes.find((node) => node.id === "memory:mem-own")?.layer).toBe(1);
  });

  it("reads a graph document readerRef back as a detail item", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    const graph = await service.getKnowledgeGraph();
    const ref = graph.nodes.find((node) => node.id === "doc:doc-1")!.readerRef!;
    const item = await service.getReaderItem(ref);
    expect(item.id).toBe("doc:doc-1");
    expect(item.bodyMarkdown).toContain("正文一");
    expect(item.canEdit).toBe(true);
  });

  it("reads a graph memory readerRef back as a detail item", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    const graph = await service.getKnowledgeGraph();
    const ref = graph.nodes.find((node) => node.id === "memory:mem-own")!.readerRef!;
    const item = await service.getReaderItem(ref);
    expect(item.id).toBe("mem:mem-own");
    expect(item.side).toBe("memory");
    expect(item.sourceFilePath).toBeNull();
  });

  it("lists knowledge items with side and query filters", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    const docs = await service.listReaderItems({ side: "knowledge", query: "one" });
    const memories = await service.listReaderItems({ side: "memory", query: "mem-own" });
    expect(docs.some((item) => item.id === "doc:doc-1")).toBe(true);
    expect(memories.map((item) => item.id)).toContain("mem:mem-own");
    expect(memories.every((item) => item.side === "memory")).toBe(true);
  });

  it("returns item provenance through the real two-hop resolver", async () => {
    const f = fixture();
    const provenance = await new N1KnowledgeService(f.engine, f.controlDb).getItemProvenance("doc:doc-1");
    expect(provenance.title).toContain("One guide");
    expect(provenance.body).toContain("source-session-1");
  });

  it("excerpt creates an admission proposal carrying the source reference", async () => {
    const f = fixture();
    const result = await new N1KnowledgeService(f.engine, f.controlDb).excerptToMemory({ sourceId: "doc:doc-1", text: "可复核摘录", title: "摘录标题" });
    expect(result.memoryId).toBe("proposal-1");
    expect(f.proposalCalls[0]).toMatchObject({ scopeId: "role:knowledge", proposerKind: "panel", sourceRefs: [{ kind: "vault_doc", id: "doc-1" }] });
  });

  it("approving a proposal changes its status through the admission service", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    await service.reviewMemoryItem({ memoryId: "proposal-1", action: "approve" }, "human:owner", { actorKind: "human", attribution: { recordedBy: "panel" } });
    expect(f.reviewCalls[0]).toMatchObject({ action: "approve", input: { proposalId: "proposal-1", humanApprovalVerified: true } });
    expect(f.memories.get("proposal-1")?.status).toBe("active");
  });

  it("rejecting a proposal records a real rejection", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    await service.reviewMemoryItem({ memoryId: "proposal-1", action: "reject" });
    expect(f.reviewCalls[0]).toMatchObject({ action: "reject", input: { proposalId: "proposal-1" } });
    expect(f.memories.get("proposal-1")?.status).toBe("rejected");
  });

  it("edits a document with its current optimistic-lock hash", async () => {
    const f = fixture();
    const service = new N1KnowledgeService(f.engine, f.controlDb);
    const before = await service.getReaderItem("doc:doc-1");
    const item = await service.updateReaderDocument("doc:doc-1", "# Updated", { version: before.version, sha256: before.sha256 });
    expect(item.bodyMarkdown).toContain("# Updated");
    expect(f.editCalls[0]).toMatchObject({ id: "doc-1", input: { baseSha256: "sha-1", content: "# Updated", mode: "body" } });
  });

  it("trashes only a document and keeps the operation reversible", async () => {
    const f = fixture();
    await new N1KnowledgeService(f.engine, f.controlDb).trashReaderItem("doc:doc-1");
    expect(f.trashCalls[0]).toMatchObject({ id: "doc-1", input: { baseSha256: "sha-1" } });
    expect(f.docDetails.get("doc-1")?.presence).toBe("trashed");
  });

  it("separates BOT summaries from project memory counts", async () => {
    const f = fixture();
    const summaries = await new N1BotOverviewService(f.engine, f.controlDb).listBotSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({ botId: "bot-1", skillCount: 1, memoryCount: 2 });
  });

  it("returns BOT long-term memory and project memory in distinct blocks", async () => {
    const f = fixture();
    const detail = await new N1BotOverviewService(f.engine, f.controlDb).getBotDetail("bot-1");
    expect(detail.longTermMemories.map((item) => item.id)).toEqual(["mem-own"]);
    expect(detail.longTermMemories[0]?.projectId).toBeNull();
    expect(detail.projectMemories.map((item) => item.id)).toContain("mem-project");
    expect(detail.projectMemories[0]?.projectId).toBe("project-1");
  });

  it("exposes only active dsh sessions on the BOT page", async () => {
    const f = fixture();
    const detail = await new N1BotOverviewService(f.engine, f.controlDb).getBotDetail("bot-1");
    expect(detail.activeSessions).toHaveLength(1);
    expect(detail.activeSessions[0]).toMatchObject({ sessionUid: "dsh-live", projectName: "N1 项目", roleTitle: "执行成员" });
  });

  it("updates the BOT profile through the canonical engine methods", async () => {
    const f = fixture();
    const detail = await new N1BotOverviewService(f.engine, f.controlDb).updateBotProfile("bot-1", { name: "新采编", bio: "新的简介" });
    expect(detail.name).toBe("新采编");
    expect(f.profileCalls.map((call) => (call as { kind: string }).kind)).toEqual(["rename", "bio"]);
  });

  it("forgets only a memory owned by the selected BOT", async () => {
    const f = fixture();
    await new N1BotOverviewService(f.engine, f.controlDb).forgetBotMemory("bot-1", "mem-own");
    expect(f.forgetCalls[0]).toMatchObject({ id: "mem-own" });
    await expect(new N1BotOverviewService(f.engine, f.controlDb).forgetBotMemory("bot-1", "mem-project")).rejects.toMatchObject({ code: "BOT_MEMORY_NOT_FOUND", status: 404 });
  });
});

describe("N1 knowledge and BOT route dispatch", () => {
  it("dispatches graph, list, detail and provenance routes", async () => {
    const f = fixture();
    const graph = await dispatch(f, "GET", "/n1/knowledge/graph");
    const list = await dispatch(f, "GET", "/n1/knowledge/items", {}, true, "side=knowledge&query=one");
    const detail = await dispatch(f, "GET", "/n1/knowledge/items/doc%3Adoc-1");
    const provenance = await dispatch(f, "GET", "/n1/knowledge/items/doc%3Adoc-1/provenance");
    expect([graph, list, detail, provenance].every((result) => result.handled && result.responses[0]?.status === 200)).toBe(true);
    expect((detail.responses[0]?.data as { id: string }).id).toBe("doc:doc-1");
  });

  it("owner-gates knowledge graph, items list, detail and provenance reads for non-owner callers", async () => {
    const f = fixture();
    const paths: string[] = [
      "/n1/knowledge/graph",
      "/n1/knowledge/items",
      "/n1/knowledge/items?side=memory",
      "/n1/knowledge/items/doc%3Adoc-1",
      "/n1/knowledge/items/proposal%3Aproposal-1",
      "/n1/knowledge/items/doc%3Adoc-1/provenance",
    ];
    for (const full of paths) {
      const [pathname, query = ""] = full.split("?");
      const denied = await dispatch(f, "GET", pathname, {}, false, query);
      expect(denied.handled).toBe(true);
      expect(denied.responses[0]?.status).toBe(403);
      expect(denied.responses[0]?.ok).toBe(false);
    }
    const ownerGraph = await dispatch(f, "GET", "/n1/knowledge/graph");
    const ownerList = await dispatch(f, "GET", "/n1/knowledge/items", {}, true, "side=memory");
    expect(ownerGraph.responses[0]?.status).toBe(200);
    expect(ownerList.responses[0]?.status).toBe(200);
  });

  it("dispatches excerpt and review only after the owner gate", async () => {
    const f = fixture();
    const denied = await dispatch(f, "POST", "/n1/knowledge/excerpt", { sourceId: "doc:doc-1", text: "x" }, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    expect(f.proposalCalls).toHaveLength(0);
    const excerpt = await dispatch(f, "POST", "/n1/knowledge/excerpt", { sourceId: "doc:doc-1", text: "x" });
    const review = await dispatch(f, "POST", "/n1/knowledge/review", { memoryId: "proposal-1", action: "approve" });
    expect(excerpt.responses[0]?.status).toBe(200);
    expect(review.responses[0]?.data).toEqual({ reviewed: true });
  });

  it("dispatches document edit and trash routes with the correct item path", async () => {
    const f = fixture();
    const edit = await dispatch(f, "PUT", "/n1/knowledge/items/doc%3Adoc-1", { bodyMarkdown: "# Routed", expectedBase: { version: 1, sha256: "sha-1" } });
    const trash = await dispatch(f, "POST", "/n1/knowledge/items/doc%3Adoc-1/trash");
    expect(edit.responses[0]?.status).toBe(200);
    expect((edit.responses[0]?.data as { bodyMarkdown: string }).bodyMarkdown).toContain("# Routed");
    expect(trash.responses[0]?.data).toEqual({ trashed: true });
  });

  it("dispatches BOT list, detail, profile and forget routes", async () => {
    const f = fixture();
    const list = await dispatch(f, "GET", "/n1/bots");
    const detail = await dispatch(f, "GET", "/n1/bots/bot-1");
    const patch = await dispatch(f, "PATCH", "/n1/bots/bot-1", { bio: "路由简介" });
    const forget = await dispatch(f, "POST", "/n1/bots/bot-1/memories/mem-own/forget");
    expect(list.responses[0]?.status).toBe(200);
    expect((detail.responses[0]?.data as { botId: string }).botId).toBe("bot-1");
    expect((patch.responses[0]?.data as { bio: string }).bio).toContain("路由简介");
    expect(forget.responses[0]?.data).toEqual({ forgotten: true });
  });

  it("does not intercept options or unrelated paths", async () => {
    const f = fixture();
    const options = await dispatch(f, "GET", "/n1/bots/options");
    const unrelated = await dispatch(f, "GET", "/n1/not-this-route");
    expect(options.handled).toBe(false);
    expect(unrelated.handled).toBe(false);
    expect(options.responses).toHaveLength(0);
    expect(unrelated.responses).toHaveLength(0);
  });
});

describe("n1 knowledge PM-H2 guards: provenance existence and review action whitelist", () => {
  it("returns 404 provenance for nonexistent folder or skill and 200 for real doc provenance", async () => {
    const f = fixture();
    const badFolder = await dispatch(f, "GET", "/n1/knowledge/items/folder%3Ano-such-folder-pmh2/provenance");
    const badSkill = await dispatch(f, "GET", "/n1/knowledge/items/skill%3Ano-such-skill-pmh2/provenance");
    expect(badFolder.responses[0]?.status).toBe(404);
    expect(badFolder.responses[0]?.ok).toBe(false);
    expect(badSkill.responses[0]?.status).toBe(404);
    expect(badSkill.responses[0]?.ok).toBe(false);
    const okDoc = await dispatch(f, "GET", "/n1/knowledge/items/doc%3Adoc-1/provenance");
    expect(okDoc.responses[0]?.status).toBe(200);
    const okSkill = await dispatch(f, "GET", "/n1/knowledge/items/skill%3Askill-1/provenance");
    expect(okSkill.responses[0]?.status).toBe(200);
  });

  it("rejects unknown review action with 400 instead of falling through to reject proposal", async () => {
    const f = fixture();
    const svc = new N1KnowledgeService(f.engine, f.controlDb);
    await expect(svc.reviewMemoryItem({ memoryId: "proposal-1", action: "bogus" as never }))
      .rejects.toMatchObject({ status: 400, code: "INVALID_REVIEW_INPUT" });
    const stillOk = await dispatch(f, "POST", "/n1/knowledge/review", { memoryId: "proposal-1", action: "reject" });
    expect(stillOk.responses[0]?.status).toBe(200);
  });

  it("drops graph edges whose endpoints are not in returned nodes and requests full doc limit", async () => {
    const f = fixture();
    const engineRef = f.engine as unknown as {
      listVaultDocs: (filter?: { limit?: number }) => unknown;
      getDualBrainGraph: () => unknown;
    };
    const origListVaultDocs = engineRef.listVaultDocs;
    let seenLimit: number | undefined;
    engineRef.listVaultDocs = (filter?: { limit?: number }) => {
      seenLimit = filter?.limit;
      return origListVaultDocs(filter);
    };
    const origGraph = engineRef.getDualBrainGraph;
    engineRef.getDualBrainGraph = () => {
      const base = origGraph() as { ok: true; data: Record<string, unknown> };
      const human = base.data.human as { nodes: unknown[]; edges: unknown[] };
      return {
        ok: true,
        data: {
          ...base.data,
          human: {
            ...human,
            edges: [...human.edges, { id: "dangling-edge-1", from: "doc-1", to: "missing-doc-outside-nodes" }],
          },
        },
      };
    };

    const graph = await new N1KnowledgeService(f.engine, f.controlDb).getKnowledgeGraph();
    const nodeIds = new Set(graph.nodes.map((n) => n.id));
    expect(seenLimit).toBe(500);
    for (const edge of graph.edges) {
      expect(nodeIds.has(edge.from)).toBe(true);
      expect(nodeIds.has(edge.to)).toBe(true);
    }
    expect(graph.edges.some((e) => e.to === "doc:missing-doc-outside-nodes")).toBe(false);
  });
});


describe("G7 Codex BE forget scope and truncation guards", () => {
  it("forgetBotMemory only erases active bot-owned memories regardless of list window, blocks cross-bot/project and blank ids", async () => {
    const f = fixture();
    f.memories.set("mem-bot2", memory("mem-bot2", "bot", "bot-2", "另一伙伴"));
    f.memories.set("mem-own-deep", memory("mem-own-deep", "bot", "bot-1", "本BOT"));
    const svc = new N1BotOverviewService(f.engine, f.controlDb);
    await expect(svc.forgetBotMemory("", "mem-own")).rejects.toMatchObject({ status: 400, code: "INVALID_BOT_ID" });
    await expect(svc.forgetBotMemory("bot-1", "")).rejects.toMatchObject({ status: 400, code: "INVALID_MEMORY_ID" });
    await expect(svc.forgetBotMemory("bot-1", "mem-bot2")).rejects.toMatchObject({ status: 404, code: "BOT_MEMORY_NOT_FOUND" });
    await expect(svc.forgetBotMemory("bot-1", "mem-project")).rejects.toMatchObject({ status: 404, code: "BOT_MEMORY_NOT_FOUND" });
    // Fixture listBotSharedMemories only returns mem-own, proving O(1) getMemoryDetail lookup instead of 200-cap list scan.
    await svc.forgetBotMemory("bot-1", "mem-own-deep");
    expect(f.forgetCalls).toContainEqual(expect.objectContaining({ id: "mem-own-deep" }));
  });

  it("getBotMemoryBuckets reports longTermTruncated when own memory list reaches 200", async () => {
    const f0 = fixture();
    const b0 = await new N1BotOverviewService(f0.engine, f0.controlDb).getBotMemoryBuckets("bot-1");
    expect(b0.longTermTruncated).toBe(false);
    const f = fixture();
    (f.engine as Record<string, unknown>).listBotSharedMemories = () => ({ ok: true, data: Array.from({ length: 200 }, (_, i) => memory(`m-${i}`, "bot", "bot-1", "B")) });
    const b = await new N1BotOverviewService(f.engine, f.controlDb).getBotMemoryBuckets("bot-1");
    expect(b.longTerm).toHaveLength(200);
    expect(b.longTermTruncated).toBe(true);
  });
});
