/**
 * IN-008 / IN-009 — 伙伴 BOT 页深化：三类记忆分桶 + 职能全生命周期（真实 SuperfishEngine + SQLite 迁移库）。
 * 路由上下文用 route-helpers 的 createRouteContext（真实 requireOwner / panelAttribution）。
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import { N1BotOverviewService } from "../src/app/bots/n1-bot-overview-service.ts";
import { N1BotFunctionsService } from "../src/app/bots/n1-bot-functions-service.ts";
import { handleN1BotFunctionsRoutes } from "../src/host/routes/n1-bot-functions-routes.ts";
import { createRouteContext, parseSafeSubpath } from "../src/host/route-helpers.ts";
import { buildMemoryToolDefinitions } from "../src/host/memory-tools.ts";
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

/** 真 RouteContext：createRouteContext 提供真的 requireOwner / panelAttribution / readJsonBodyOrReply。 */
function routeContext(engine: EngineForPanel, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
  const parsed = parseSafeSubpath(`/superfish/api${subpath}`, "/superfish/api");
  if (!parsed.ok) throw new Error(`${parsed.code} ${parsed.message}`);
  const responses: Response[] = [];
  let status = 200;
  const res = {
    writeHead(statusCode: number) { status = statusCode; return res; },
    end(payload?: string) {
      if (typeof payload === "string" && payload.length > 0) {
        const env = JSON.parse(payload) as { ok: boolean; data: unknown; error: Response["error"] };
        responses.push({ status, ...env });
      }
      return res;
    },
  } as unknown as ServerResponse;
  const req = { body } as unknown as IncomingMessage;
  const rctx = createRouteContext({
    req, res, peer: undefined, method, subpath: parsed.subpath, seg: parsed.segments, sp: parsed.searchParams,
    isOwner, startedMs: Date.now(),
    deps: { prefix: "/superfish/api", engine, ctx: {} as never, outbox: { flush: async () => undefined } } as never,
  });
  return { rctx, responses };
}

async function dispatch(engine: EngineForPanel, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
  const { rctx, responses } = routeContext(engine, method, subpath, body, isOwner);
  return { handled: await handleN1BotFunctionsRoutes(rctx), responses };
}

function skillText(acceptance = "给出对比度检查结论", name = "封面检查"): string {
  return [
    "---",
    "schema: sffunction@1",
    "name: cover-check",
    `title: ${JSON.stringify(name)}`,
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
    `- **验收标准**：${acceptance}`,
    "- **需要证据**：是",
  ].join("\n");
}

describe("N1 伙伴 BOT 页 · 三类记忆分桶（诚实模型）", () => {
  it("puts ALL project-scope memories of active projects in projectShared, personal stays honestly empty", async () => {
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

    // 真实 superfish_remember 入口，以 BOT A 身份往 P1 写一条 project 记忆：落库确带 created_by_id = botA。
    const tool = buildMemoryToolDefinitions({ engine }).find((d) => d.name === "superfish_remember")!;
    const toolRes = await tool.execute(
      { title: "BOT 通过 superfish_remember 写的项目一记忆", body: "BOT 通过 superfish_remember 写入的项目内正文", kind: "lesson", scopeKind: "project", scopeId: p1.projectId },
      { callId: "call-bot008-remember", agent: { id: sessA.sessionId } } as never,
    ) as { ok?: boolean; entryId?: string; code?: string; message?: string };
    expect(toolRes.ok, String(toolRes.message ?? toolRes.code)).toBe(true);
    const entryId = String(toolRes.entryId);
    const row = storage.memoryDb.prepare("SELECT scope_kind, scope_id, created_by_kind, created_by_id, status FROM mem_entries WHERE entry_id = ?").get(entryId) as Record<string, unknown>;
    expect(row).toMatchObject({ scope_kind: "project", scope_id: p1.projectId, created_by_kind: "bot", created_by_id: a.botId, status: "active" });

    const service = new N1BotOverviewService(engine, storage.controlDb);
    const buckets = await service.getBotMemoryBuckets(a.botId);
    expect(buckets.personalMemoryModelSupported).toBe(false);
    expect(buckets.personalMemoryModelNote).toContain("当前记忆库尚未区分项目内个人记忆与全员共享记忆");
    expect(buckets.truncated).toBe(false);
    expect(buckets.longTerm.map((i) => i.title)).toEqual(["甲自己的长期记忆"]);
    expect(buckets.projectShared.map((g) => g.projectId)).toEqual([p1.projectId]);
    expect(buckets.projectShared[0]?.projectName).toBe("项目一");
    expect(new Set(buckets.projectShared.flatMap((g) => g.items.map((i) => i.title)))).toEqual(new Set(["项目一的共享记忆", "BOT 通过 superfish_remember 写的项目一记忆"]));
    expect(buckets.projectPersonal.flatMap((g) => g.items)).toEqual([]);
    expect(buckets.projectPersonal.every((g) => g.items.length === 0)).toBe(true);
    expect(JSON.stringify(buckets)).not.toContain("项目二的共享记忆");

    const detailA = await service.getBotDetail(a.botId);
    expect(detailA.projectMemories.some((i) => i.body.includes("P1 共享"))).toBe(true);
    expect(detailA.projectMemories.some((i) => i.body.includes("superfish_remember"))).toBe(true);
    expect(detailA.projectMemories.some((i) => i.body.includes("P2 共享"))).toBe(false);
    const summaries = await service.listBotSummaries();
    const summaryA = summaries.find((s) => s.botId === a.botId)!;
    const sharedTotal = buckets.projectShared.reduce((n, g) => n + g.items.length, 0);
    expect(summaryA.memoryCount).toBe(buckets.longTerm.length + sharedTotal);
    expect(detailA.longTermMemories.length + detailA.projectMemories.length).toBe(summaryA.memoryCount);
    const bucketsB = await service.getBotMemoryBuckets(b.botId);
    expect(summaries.find((s) => s.botId === b.botId)!.memoryCount)
      .toBe(bucketsB.longTerm.length + bucketsB.projectShared.reduce((n, g) => n + g.items.length, 0));

    // 岗位标签纯按 role 派生，绝不读 membership title / 会话标题
    expect(detailA.activeSessions.find((s) => s.sessionUid === sessA.sessionUid)?.roleTitle).toBe("工作线负责人");
    const detailB = await service.getBotDetail(b.botId);
    expect(detailB.activeSessions.find((s) => s.sessionUid === sessB.sessionUid)?.roleTitle).toBe("执行成员");
    expect(detailA.activeSessions.find((s) => s.sessionUid === sessA.sessionUid)?.roleTitle).not.toBe("旧式自由文本头衔");
  });

  it("returns honest empty buckets for a bot with no active project and never leaks other projects", async () => {
    const { storage, engine } = rig();
    const a = okData(engine.createBot({ name: "丙伙伴", promptContent: "无项目" }, "owner"), "bot");
    const p = okData(engine.createProject({ name: "别的项目", key: "bot008-other", type: "code" }, "owner"), "project");
    okData(engine.writeMemory({ scopeKind: "project", scopeId: p.projectId, kind: "lesson", title: "无关共享", body: "不许出现", createdByKind: "human", createdById: "human:owner" }), "other shared");
    const buckets = await new N1BotOverviewService(engine, storage.controlDb).getBotMemoryBuckets(a.botId);
    expect(buckets.projectShared).toEqual([]);
    expect(buckets.projectPersonal).toEqual([]);
    expect(buckets.personalMemoryModelSupported).toBe(false);
    expect(JSON.stringify(buckets)).not.toContain("无关共享");
  });

  it("serves memory buckets through GET /n1/bots/:botId/memory-buckets behind the real owner gate", async () => {
    const { engine } = rig();
    const a = okData(engine.createBot({ name: "戊伙伴", promptContent: "验证路由" }, "owner"), "bot");
    okData(engine.writeMemory({ scopeKind: "bot", scopeId: a.botId, kind: "lesson", title: "路由长期", body: "正文", createdByKind: "human", createdById: "human:owner" }), "mem");
    const denied = await dispatch(engine, "GET", `/n1/bots/${a.botId}/memory-buckets`, {}, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    expect(denied.responses[0]?.error?.code).toBe("OWNER_REQUIRED");
    const allowed = await dispatch(engine, "GET", `/n1/bots/${a.botId}/memory-buckets`);
    expect(allowed.responses[0]?.status).toBe(200);
    expect((allowed.responses[0]?.data as { longTerm: Array<{ title: string }> }).longTerm[0]?.title).toBe("路由长期");
  });
});

describe("N1 伙伴 BOT 页 · 职能全生命周期路由（真实 RouteContext）", () => {
  it("rejects non-owner requests through real requireOwner, lists mountable functions, mounts / unmounts", async () => {
    const { engine } = rig();
    const a = okData(engine.createBot({ name: "丁伙伴", promptContent: "负责封面" }, "owner"), "bot");
    const fn = okData(engine.createFunction({ slug: "cover-review", name: "封面审校", summary: "检查封面可读性", level: "L2", status: "published", covers: ["封面"], doesNotCover: ["正文"], body: "核对封面标题与对比度并给出结论。" }, "owner"), "function");
    const draftFn = okData(engine.createFunction({ slug: "draft-only", name: "草稿职能", summary: "未发布草稿", level: "L1", status: "draft", body: "未发布草稿正文。" }, "owner"), "draft fn");

    const denied = await dispatch(engine, "GET", "/n1/bot-functions", {}, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    const deniedMount = await dispatch(engine, "POST", `/n1/bot-functions/bot/${a.botId}/mount`, { functionId: fn.functionId }, false);
    expect(deniedMount.responses[0]?.status).toBe(403);
    expect(okData(engine.getBotDetail(a.botId), "detail").mountedFunctions).toHaveLength(0);
    const deniedImport = await dispatch(engine, "POST", "/n1/bot-functions/import", { text: skillText() }, false);
    expect(deniedImport.responses[0]?.status).toBe(403);
    expect(okData(engine.listFunctions(), "fns").length).toBe(2);
    const deniedPublish = await dispatch(engine, "POST", `/n1/bot-functions/${draftFn.functionId}/publish`, { revision: 1, confirmed: true }, false);
    expect(deniedPublish.responses[0]?.status).toBe(403);
    expect(okData(engine.getFunctionDetail(draftFn.functionId), "draft detail").status).toBe("draft");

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
  });

  it("imports SKILL.md as new-slug draft, refuses unconfirmed publish, then publishes after real gate evidence", async () => {
    const { storage, engine } = rig();
    const imported = await dispatch(engine, "POST", "/n1/bot-functions/import", { text: skillText() });
    expect(imported.responses[0]?.status).toBe(200);
    const draft = imported.responses[0]?.data as { functionId: string; revisionId: string; level: string; status: string; revision: number; revisionStatus: string; acceptance: string[]; liveRevision: number | null; functionStatus: string };
    expect(draft.level).toBe("L2");
    expect(draft.status).toBe("draft");
    expect(draft.revisionStatus).toBe("draft");
    expect(draft.acceptance).toContain("给出对比度检查结论");
    expect(draft.liveRevision).toBeNull();
    expect(draft.functionStatus).toBe("review");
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
    expect(revId).toBe(draft.revisionId);
    okData(engine.updateFunctionRevisionDraft(revId, { predictionJson: { expectedImpact: "可复核的封面质量提升" } }, "owner"), "prediction");
    const published = await dispatch(engine, "POST", `/n1/bot-functions/${draft.functionId}/publish`, { revision: draft.revision, confirmed: true });
    expect(published.responses[0]?.status).toBe(200);
    expect(okData(engine.getFunctionDetail(draft.functionId), "detail").status).toBe("published");
    expect((published.responses[0]?.data as { status: string; verified: boolean }).status).toBe("published");
    expect((published.responses[0]?.data as { verified: boolean }).verified).toBe(true);

    const exported = await dispatch(engine, "GET", `/n1/bot-functions/${draft.functionId}/export`);
    expect(exported.responses[0]?.status).toBe(200);
    const markdown = (exported.responses[0]?.data as { markdown: string }).markdown;
    expect(markdown).toContain("封面检查");
    expect(markdown).toContain("superfish_record_function_outcome");
    expect(markdown).toContain("执行后回报");
  });

  it("existing-slug import locates the NEW draft revision (not the old live v1) and publish switches currentRevisionId to v2", async () => {
    const { engine } = rig();
    const created = okData(engine.createFunction({ slug: "cover-check", name: "封面检查", summary: "检查封面", level: "L2", status: "published", covers: ["封面"], doesNotCover: ["正文"], body: "第一版正文：核对封面标题与对比度。" }, "owner"), "v1 create");
    const v1Id = created.currentRevisionId!;
    expect(v1Id).toBeTruthy();

    // 直接拿当前生效 v1 再点发布：必须 ALREADY_PUBLISHED 拒绝，不得幂等假成功
    const already = await dispatch(engine, "POST", `/n1/bot-functions/${created.functionId}/publish`, { revision: v1Id, confirmed: true });
    expect(already.responses[0]?.status).toBe(409);
    expect(already.responses[0]?.error?.code).toBe("ALREADY_PUBLISHED");

    const imported = await dispatch(engine, "POST", "/n1/bot-functions/import", { text: skillText("复核并给出对比度结论", "封面检查 v2") });
    expect(imported.responses[0]?.status).toBe(200);
    const draft = imported.responses[0]?.data as { functionId: string; revisionId: string; revision: number; revisionStatus: string; status: string; acceptance: string[]; liveRevision: number | null; liveRevisionId: string | null; level: string };
    expect(draft.functionId).toBe(created.functionId);
    expect(draft.revisionId).not.toBe(v1Id);
    expect(draft.revision).toBe(2);
    expect(draft.status).toBe("draft");
    expect(draft.revisionStatus).toBe("draft");
    expect(draft.acceptance).toContain("复核并给出对比度结论");
    expect(draft.liveRevision).toBe(1);
    expect(draft.liveRevisionId).toBe(v1Id);
    expect(okData(engine.getFunctionDetail(created.functionId), "after import").currentRevisionId).toBe(v1Id);

    okData(engine.addFunctionCase(created.functionId, { kind: "golden", sourceKind: "manual", title: "对比度复核", expectedBehavior: "复核并给出对比度结论", avoidBehavior: "" }, "owner"), "case");
    okData(engine.updateFunctionRevisionDraft(draft.revisionId, { predictionJson: { expectedImpact: "v2 质量提升" } }, "owner"), "prediction");
    for (let i = 0; i < 3; i += 1) {
      okData(engine.recordFunctionOutcome(created.functionId, true, "live ok", "owner", { actorKind: "human" }), "live sample");
      okData(engine.recordFunctionOutcome(created.functionId, true, "candidate ok", "owner", { actorKind: "human", revisionId: draft.revisionId }), "candidate sample");
    }
    const published = await dispatch(engine, "POST", `/n1/bot-functions/${created.functionId}/publish`, { revision: draft.revisionId, confirmed: true });
    expect(published.responses[0]?.status).toBe(200);
    const detail = okData(engine.getFunctionDetail(created.functionId), "after publish");
    expect(detail.currentRevisionId).toBe(draft.revisionId);
    expect(detail.status).toBe("published");
    expect((published.responses[0]?.data as { revisionId: string; revisionStatus: string }).revisionId).toBe(draft.revisionId);
    expect((published.responses[0]?.data as { revisionStatus: string }).revisionStatus).toBe("published");

    // 旧 v1 再点发布：拒绝，不得谎报变更
    const oldAgain = await dispatch(engine, "POST", `/n1/bot-functions/${created.functionId}/publish`, { revision: v1Id, confirmed: true });
    expect(oldAgain.responses[0]?.status).not.toBe(200);
    expect(okData(engine.getFunctionDetail(created.functionId), "after old retry").currentRevisionId).toBe(draft.revisionId);
  });

  it("ignores body.actor / actorKind for the audit owner identity (Y1)", async () => {
    const { storage, engine } = rig();
    const imported = await dispatch(engine, "POST", "/n1/bot-functions/import", { text: skillText("给出对比度检查结论", "审计探针") });
    const draft = imported.responses[0]?.data as { functionId: string; revisionId: string; revision: number };
    okData(engine.updateFunctionRevisionDraft(draft.revisionId, { predictionJson: { expectedImpact: "审计探针提升" } }, "owner"), "prediction");
    const res = await dispatch(engine, "POST", `/n1/bot-functions/${draft.functionId}/publish`, {
      revision: draft.revision, confirmed: true, actor: "fake-human-name", actorKind: "bot",
    });
    expect(res.responses[0]?.status).toBe(200);
    const audit = storage.controlDb.prepare(
      "SELECT actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref FROM sf_audit WHERE action = 'function.revision.publish' AND decision = 'allow' ORDER BY rowid DESC LIMIT 1",
    ).get() as Record<string, unknown>;
    expect(audit.actor_kind).toBe("human");
    expect(audit.actor_id).toBe("owner");
    expect(audit.actor_id).not.toBe("fake-human-name");
    expect(audit.on_behalf_of).toBe("human:owner");
  });

  it("does not handle method-mismatched or malformed-id requests and writes nothing", async () => {
    const { engine } = rig();
    const bot = okData(engine.createBot({ name: "错配伙伴", promptContent: "验证错配" }, "owner"), "bot");
    const fn = okData(engine.createFunction({ slug: "mismatch-probe", name: "错配探针", summary: "验证方法错配", level: "L2", status: "draft", body: "错配探针正文。" }, "owner"), "fn");
    const before = okData(engine.listFunctions(), "before").length;
    const mismatches: Array<[string, string]> = [
      ["GET", "/n1/bot-functions/import"],
      ["GET", `/n1/bot-functions/${fn.functionId}/publish`],
      ["GET", `/n1/bot-functions/bot/${bot.botId}/mount`],
      ["POST", `/n1/bot-functions/${fn.functionId}/export`],
    ];
    for (const [method, subpath] of mismatches) {
      const r = await dispatch(engine, method, subpath, { text: skillText(), functionId: fn.functionId, confirmed: true });
      expect(r.handled, `${method} ${subpath}`).toBe(false);
      expect(r.responses).toHaveLength(0);
    }
    expect(okData(engine.listFunctions(), "after").length).toBe(before);
    expect(okData(engine.getFunctionDetail(fn.functionId), "detail").status).toBe("draft");
    const malformed = await dispatch(engine, "GET", "/n1/bots/bad!id/memory-buckets");
    expect(malformed.handled).toBe(false);
    const malformed2 = await dispatch(engine, "GET", "/n1/bot-functions/bot/bad!id");
    expect(malformed2.handled).toBe(false);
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


describe("G7 Codex BE available functions and revision input guards", () => {
  it("listAvailableFunctions excludes functions with missing or unpublished current revision", async () => {
    const fn = (functionId: string) => ({ functionId, slug: functionId, name: functionId, summary: "s", status: "published", level: "L1" });
    const stub = {
      listFunctions: () => ({ ok: true, data: [fn("ok-fn"), fn("no-cur"), fn("draft-cur")] }),
      getFunctionDetail: (id: string) => {
        if (id === "ok-fn") return { ok: true, data: { ...fn(id), currentRevisionId: "r-ok", revisions: [{ revisionId: "r-ok", status: "published" }] } };
        if (id === "no-cur") return { ok: true, data: { ...fn(id), currentRevisionId: "r-missing", revisions: [{ revisionId: "r-other", status: "published" }] } };
        return { ok: true, data: { ...fn(id), currentRevisionId: "r-d", revisions: [{ revisionId: "r-d", status: "draft" }] } };
      },
    };
    const svc = new N1BotFunctionsService(stub as unknown as EngineForPanel);
    const list = await svc.listAvailableFunctions();
    expect(list.map(x => x.functionId)).toEqual(["ok-fn"]);
  });

  it("rejects blank or non-finite revision with 400 INVALID_REVISION at both route and service", async () => {
    const { engine } = rig();
    for (const rev of ["", "   ", NaN, Infinity]) {
      const r = await dispatch(engine, "POST", "/n1/bot-functions/fn-x/publish", { revision: rev, confirmed: true });
      expect(r.responses[0]?.status).toBe(400);
      expect(r.responses[0]?.error?.code).toBe("INVALID_REVISION");
    }
    const svc = new N1BotFunctionsService(engine);
    await expect(svc.publishFunctionHumanConfirmed({ functionId: "fn-x", revision: "  ", confirmed: true }, "human:owner"))
      .rejects.toMatchObject({ status: 400, code: "INVALID_REVISION" });
  });
});
