/**
 * IN-008 / IN-009 — 伙伴 BOT 页深化：三类记忆分桶 + 职能全生命周期（真实 SuperfishEngine + SQLite 迁移库）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import { N1BotOverviewService } from "../src/app/bots/n1-bot-overview-service.ts";
import { N1BotFunctionsService } from "../src/app/bots/n1-bot-functions-service.ts";
import { handleN1BotFunctionsRoutes } from "../src/host/routes/n1-bot-functions-routes.ts";
import type { RouteContext } from "../src/host/route-helpers.ts";
import type { DomainResult } from "../src/domain/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-bot-in008-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  return { dir, storage, engine };
}

function okData<T>(result: DomainResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code} ${result.message}`);
  return result.data;
}

type Response = { status: number; ok: boolean; data: unknown; error: { code?: string; message?: string } | null };

function routeContext(engine: EngineForPanel, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
  const responses: Response[] = [];
  const rctx = {
    req: {} as never, res: {} as never, peer: undefined, method, subpath, seg: [], sp: new URLSearchParams(), isOwner,
    deps: { prefix: "/superfish/api", engine, ctx: {}, outbox: {} },
    engine, outbox: {},
    readJsonBodyOrReply: async () => ({ body, rawText: JSON.stringify(body) }),
    envelope: (ok: boolean, data: unknown, error: unknown) => ({ ok, data, error, meta: { ts: "2026-12-27T00:00:00.000Z", durationMs: 0 } }),
    sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => responses.push({ status, ok, data, error: error as Response["error"] }),
    denyOwnerRequired: () => responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } }),
    requireOwner: () => {
      if (!isOwner) { responses.push({ status: 403, ok: false, data: null, error: { code: "OWNER_REQUIRED" } }); return false; }
      return true;
    },
    respondDomain: async () => undefined,
    actorFromBody: (b: Record<string, unknown>) => (typeof b.actor === "string" && b.actor.trim() ? b.actor.trim() : "owner"),
    panelAttribution: (owner: boolean, actor: string, delegationRef?: string | null) => ({
      actorKind: owner ? "human" : "panel",
      humanApprovalVerified: owner,
      attribution: {
        actorKind: owner ? "human" : "panel", actorId: actor, onBehalfOf: owner ? "human:owner" : null,
        recordedBy: "panel:http", delegationRef: delegationRef ?? (owner ? "human_gate:owner_panel" : null),
      },
    }),
  } as unknown as RouteContext;
  return { rctx, responses };
}

async function dispatch(engine: EngineForPanel, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
  const { rctx, responses } = routeContext(engine, method, subpath, body, isOwner);
  return { handled: await handleN1BotFunctionsRoutes(rctx), responses };
}

function skillText(): string {
  return [
    "---",
    "schema: sffunction@1",
    "name: cover-check",
    `title: ${JSON.stringify("封面检查")}`,
    `description: ${JSON.stringify("检查封面是否清晰可读")}`,
    "level: L2",
    'covers: ["封面"]',
    'does_not_cover: ["正文"]',
    "---",
    "",
    "# 封面检查",
    "",
    "核对封面标题与对比度。",
    "",
    "### Step 1: 核对对比度",
    "检查封面主标题对比度并记录结论。",
    "- **验收标准**：给出对比度检查结论",
    "- **需要证据**：是",
  ].join("\n");
}

describe("N1 伙伴 BOT 页 · 三类记忆分桶", () => {
  it("buckets only the bot's active projects and separates shared from personal project memory", async () => {
    const { storage, engine } = rig();
    const a = okData(engine.createBot({ name: "甲伙伴", promptContent: "负责甲线工作" }, "owner"), "create bot A");
    const b = okData(engine.createBot({ name: "乙伙伴", promptContent: "负责乙线工作" }, "owner"), "create bot B");
    const p1 = okData(engine.createProject({ name: "项目一", key: "bot008-p1", type: "code" }, "owner"), "create p1");
    const p2 = okData(engine.createProject({ name: "项目二", key: "bot008-p2", type: "code" }, "owner"), "create p2");

    const stream = okData(engine.createStream({ projectKey: p1.key, name: "设计线", actorId: "owner" }), "create stream");
    const sessA = okData(engine.upsertSession({ host: "dsh", sessionId: "host-leader-a", botId: a.botId, projectId: p1.projectId, streamId: stream.streamId, title: "甲的真实会话标题", status: "active" }), "session A");
    storage.assignProjectRole({ projectKey: p1.key, botId: a.botId, role: "leader", streamId: stream.streamId, sessionUid: sessA.sessionUid, title: "旧式自由文本头衔", assignedBy: "owner" });
    const sessB = okData(engine.upsertSession({ host: "dsh", sessionId: "host-worker-b", botId: b.botId, projectId: p2.projectId, title: "乙的真实会话标题", status: "active" }), "session B");
    storage.assignProjectRole({ projectKey: p2.key, botId: b.botId, role: "worker", sessionUid: sessB.sessionUid, title: "另一个旧头衔", assignedBy: "owner" });

    okData(engine.writeMemory({ scopeKind: "bot", scopeId: a.botId, kind: "preference", title: "甲自己的长期记忆", body: "甲长期正文", createdByKind: "human", createdById: "human:owner" }), "A long-term");
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: b.botId, kind: "preference", title: "乙自己的长期记忆", body: "乙长期正文", createdByKind: "human", createdById: "human:owner" }), "B long-term");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p1.projectId, kind: "lesson", title: "项目一的共享记忆", body: "P1 共享", createdByKind: "human", createdById: "human:owner" }), "P1 shared");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p2.projectId, kind: "lesson", title: "项目二的共享记忆", body: "P2 共享", createdByKind: "human", createdById: "human:owner" }), "P2 shared");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p1.projectId, kind: "lesson", title: "甲在项目一的个人记忆", body: "甲个人项目正文", createdByKind: "bot", createdById: a.botId }), "A personal");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p2.projectId, kind: "lesson", title: "乙在项目二的个人记忆", body: "乙个人项目正文", createdByKind: "bot", createdById: b.botId }), "B personal");

    const service = new N1BotOverviewService(engine, storage.controlDb);
    const buckets = await service.getBotMemoryBuckets(a.botId);
    expect(buckets.personalMemoryModelSupported).toBe(true);
    expect(buckets.longTerm.map((i) => i.title)).toEqual(["甲自己的长期记忆"]);
    expect(buckets.projectShared.map((g) => g.projectId)).toEqual([p1.projectId]);
    expect(buckets.projectShared[0]?.projectName).toBe("项目一");
    expect(buckets.projectShared.flatMap((g) => g.items.map((i) => i.title))).toEqual(["项目一的共享记忆"]);
    expect(buckets.projectPersonal.flatMap((g) => g.items.map((i) => i.title))).toEqual(["甲在项目一的个人记忆"]);
    const sharedIds = new Set(buckets.projectShared.flatMap((g) => g.items.map((i) => i.entryId)));
    const personalIds = buckets.projectPersonal.flatMap((g) => g.items.map((i) => i.entryId));
    expect(personalIds.every((id) => !sharedIds.has(id))).toBe(true);
    expect(JSON.stringify(buckets)).not.toContain("项目二的共享记忆");
    expect(JSON.stringify(buckets)).not.toContain("乙在项目二的个人记忆");

    const detailA = await service.getBotDetail(a.botId);
    expect(detailA.projectMemories.some((i) => i.body.includes("P1 共享"))).toBe(true);
    expect(detailA.projectMemories.some((i) => i.body.includes("P2 共享"))).toBe(false);
    const summaries = await service.listBotSummaries();
    const summaryA = summaries.find((s) => s.botId === a.botId)!;
    const summaryB = summaries.find((s) => s.botId === b.botId)!;
    expect(summaryA.memoryCount).toBe(1 + buckets.projectShared.flatMap((g) => g.items).length + buckets.projectPersonal.flatMap((g) => g.items).length);
    const bucketsB = await service.getBotMemoryBuckets(b.botId);
    expect(summaryB.memoryCount).toBe(bucketsB.longTerm.length + bucketsB.projectShared.flatMap((g) => g.items).length + bucketsB.projectPersonal.flatMap((g) => g.items).length);

    // 岗位标签纯按 role 派生，绝不读 membership title / 会话标题
    expect(detailA.activeSessions.find((s) => s.sessionUid === sessA.sessionUid)?.roleTitle).toBe("工作线负责人");
    const detailB = await service.getBotDetail(b.botId);
    expect(detailB.activeSessions.find((s) => s.sessionUid === sessB.sessionUid)?.roleTitle).toBe("执行成员");
    expect(detailA.activeSessions.find((s) => s.sessionUid === sessA.sessionUid)?.roleTitle).not.toBe("旧式自由文本头衔");
  });

  it("returns an honest empty personal bucket for a bot with no project memory and never leaks other projects", async () => {
    const { storage, engine } = rig();
    const a = okData(engine.createBot({ name: "丙伙伴", promptContent: "无项目" }, "owner"), "bot");
    const p = okData(engine.createProject({ name: "别的项目", key: "bot008-other", type: "code" }, "owner"), "project");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p.projectId, kind: "lesson", title: "无关共享", body: "不许出现", createdByKind: "human", createdById: "human:owner" }), "other shared");
    const buckets = await new N1BotOverviewService(engine, storage.controlDb).getBotMemoryBuckets(a.botId);
    expect(buckets.projectShared).toEqual([]);
    expect(buckets.projectPersonal).toEqual([]);
    expect(JSON.stringify(buckets)).not.toContain("无关共享");
  });

  it("serves memory buckets through GET /n1/bots/:botId/memory-buckets behind the owner gate", async () => {
    const { storage, engine } = rig();
    const a = okData(engine.createBot({ name: "戊伙伴", promptContent: "验证路由" }, "owner"), "bot");
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: a.botId, kind: "lesson", title: "路由长期", body: "正文", createdByKind: "human", createdById: "human:owner" }), "mem");
    const denied = await dispatch(engine, "GET", `/n1/bots/${a.botId}/memory-buckets`, {}, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    const allowed = await dispatch(engine, "GET", `/n1/bots/${a.botId}/memory-buckets`);
    expect(allowed.responses[0]?.status).toBe(200);
    expect((allowed.responses[0]?.data as { longTerm: Array<{ title: string }> }).longTerm[0]?.title).toBe("路由长期");
    void storage;
  });
});

describe("N1 伙伴 BOT 页 · 职能全生命周期路由", () => {
  it("rejects non-owner requests, lists mountable functions, and really mounts / unmounts", async () => {
    const { storage, engine } = rig();
    const a = okData(engine.createBot({ name: "丁伙伴", promptContent: "负责封面" }, "owner"), "bot");
    const fn = okData(engine.createFunction({ slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2", status: "published", covers: ["封面"], doesNotCover: ["正文"], body: "核对封面标题与对比度并给出结论。" }, "owner"), "function");

    const denied = await dispatch(engine, "GET", "/n1/bot-functions", {}, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    const deniedMount = await dispatch(engine, "POST", `/n1/bot-functions/bot/${a.botId}/mount`, { functionId: fn.functionId }, false);
    expect(deniedMount.responses[0]?.status).toBe(403);
    expect(okData(engine.getBotDetail(a.botId), "detail").mountedFunctions).toHaveLength(0);

    const available = await dispatch(engine, "GET", "/n1/bot-functions");
    expect(available.responses[0]?.status).toBe(200);
    expect((available.responses[0]?.data as Array<{ functionId: string }>).some((f) => f.functionId === fn.functionId)).toBe(true);

    const mounted = await dispatch(engine, "POST", `/n1/bot-functions/bot/${a.botId}/mount`, { functionId: fn.functionId });
    expect(mounted.responses[0]?.status).toBe(200);
    expect(okData(engine.getBotDetail(a.botId), "detail").mountedFunctions.map((f) => f.functionId)).toContain(fn.functionId);

    const view = await dispatch(engine, "GET", `/n1/bot-functions/bot/${a.botId}`);
    expect(view.responses[0]?.status).toBe(200);
    const card = (view.responses[0]?.data as { functions: Array<Record<string, unknown>> }).functions.find((f) => f.functionId === fn.functionId)!;
    expect(card).toMatchObject({ name: "封面审校", level: "L2", status: "published", revision: 1, mounted: true });
    expect(card.covers).toEqual(["封面"]);
    expect(card.doesNotCover).toEqual(["正文"]);
    expect(card.caseCounts).toEqual({ golden: 0, negative: 0, calibration: 0, regression: 0 });
    expect(card.circuitBroken).toBe(false);

    const unmounted = await dispatch(engine, "POST", `/n1/bot-functions/bot/${a.botId}/unmount`, { functionId: fn.functionId });
    expect(unmounted.responses[0]?.status).toBe(200);
    expect(okData(engine.getBotDetail(a.botId), "detail").mountedFunctions).toHaveLength(0);
    void storage;
  });

  it("imports SKILL.md as unpublished draft, refuses unconfirmed publish, then publishes after real gate evidence", async () => {
    const { storage, engine } = rig();
    const imported = await dispatch(engine, "POST", "/n1/bot-functions/import", { text: skillText() });
    expect(imported.responses[0]?.status).toBe(200);
    const draft = imported.responses[0]?.data as { functionId: string; level: string; status: string; revision: number; revisionStatus: string; acceptance: string[] };
    expect(draft.level).toBe("L2");
    expect(draft.status).not.toBe("published");
    expect(draft.revisionStatus).toBe("draft");
    expect(draft.acceptance).toContain("给出对比度检查结论");
    const row = storage.controlDb.prepare("SELECT status FROM sf_functions WHERE function_id = ?").get(draft.functionId) as { status: string };
    expect(row.status).toBe("review");

    const noConfirm = await dispatch(engine, "POST", `/n1/bot-functions/${draft.functionId}/publish`, { revision: draft.revision, confirmed: false });
    expect(noConfirm.responses[0]?.status).toBe(400);
    expect(noConfirm.responses[0]?.error?.code).toBe("PUBLISH_CONFIRM_REQUIRED");
    expect(okData(engine.getFunctionDetail(draft.functionId), "detail").status).toBe("review");

    const gateFail = await dispatch(engine, "POST", `/n1/bot-functions/${draft.functionId}/publish`, { revision: draft.revision, confirmed: true });
    expect(gateFail.responses[0]?.status).toBe(400);
    expect(gateFail.responses[0]?.error?.code).toBe("PREDICTION_REQUIRED");
    expect(okData(engine.getFunctionDetail(draft.functionId), "detail").status).toBe("review");

    const before = okData(engine.getFunctionDetail(draft.functionId), "detail");
    const revId = before.currentRevisionId!;
    okData(engine.updateFunctionRevisionDraft(revId, { predictionJson: { expectedImpact: "可复核的封面质量提升" } }, "owner"), "prediction");
    const published = await dispatch(engine, "POST", `/n1/bot-functions/${draft.functionId}/publish`, { revision: draft.revision, confirmed: true });
    expect(published.responses[0]?.status).toBe(200);
    expect(okData(engine.getFunctionDetail(draft.functionId), "detail").status).toBe("published");
    expect((published.responses[0]?.data as { status: string }).status).toBe("published");

    const exported = await dispatch(engine, "GET", `/n1/bot-functions/${draft.functionId}/export`);
    expect(exported.responses[0]?.status).toBe(200);
    const markdown = (exported.responses[0]?.data as { markdown: string }).markdown;
    expect(markdown).toContain("封面检查");
    expect(markdown).toContain("superfish_record_function_outcome");
    expect(markdown).toContain("执行后回报");
    void engine;
  });

  it("lists real case counts and circuit breaker state from the engine detail", async () => {
    const { engine } = rig();
    const fn = okData(engine.createFunction({ slug: "circuit-probe", name: "熔断探针", summary: "验证熔断状态透传", level: "L2", status: "published", body: "核对输出并记录结论。" }, "owner"), "fn");
    const bot = okData(engine.createBot({ name: "熔断伙伴", promptContent: "验证熔断" }, "owner"), "bot");
    okData(engine.mountBotFunction(bot.botId, fn.functionId, "熔断测试挂载", "owner"), "mount");
    for (const kind of ["golden", "negative", "calibration", "regression"] as const) {
      okData(engine.addFunctionCase(fn.functionId, { kind, sourceKind: "manual", title: `案例-${kind}`, expectedBehavior: "给出结论", avoidBehavior: kind === "negative" ? "不要臆测" : "" }, "owner"), "case");
    }
    for (let i = 0; i < 3; i += 1) okData(engine.recordFunctionOutcome(fn.functionId, false, `失败 ${i}`, "owner", { actorKind: "human" }), "outcome");
    const service = new N1BotFunctionsService(engine as unknown as EngineForPanel);
    const detail = okData(engine.getFunctionDetail(fn.functionId), "detail");
    expect(detail.status).toBe("blocked");
    expect(detail.failureStreak).toBe(3);
    const view = await service.listBotFunctions(bot.botId);
    const card = view.functions.find((item) => item.functionId === fn.functionId)!;
    expect(card.circuitBroken).toBe(true);
    expect(card.failureStreak).toBe(3);
    expect(card.caseCounts).toEqual({ golden: 1, negative: 1, calibration: 1, regression: 1 });
  });
});
