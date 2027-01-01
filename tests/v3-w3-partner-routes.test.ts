import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import type { EngineForPanel } from "../src/domain/engine.ts";
import { handleW3PartnerRoutes } from "../src/host/routes/w3-partner-routes.ts";
import { createRouteContext, parseSafeSubpath } from "../src/host/route-helpers.ts";
import type { DomainResult } from "../src/domain/types.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function okData<T>(result: DomainResult<T>, label: string): T {
  if (!result.ok) throw new Error(`${label}: ${result.code} ${result.message}`);
  return result.data;
}

function rig() {
  const dir = mkdtempSync(join(tmpdir(), "sf-w3-partner-routes-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* best effort */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
  });
  const a = okData(engine.createBot({ name: "路由伙伴", promptContent: "负责路由验证" }, "owner"), "bot");
  const project = okData(engine.createProject({ name: "路由项目", key: "w3pr-p1", type: "code" }, "owner"), "project");
  storage.assignProjectRole({ projectKey: project.key, botId: a.botId, role: "worker", assignedBy: "owner" });
  return { dir, storage, engine, a, project };
}

type Response = { status: number; ok: boolean; data: unknown; error: { code?: string; message?: string } | null };

function routeContext(engine: EngineForPanel, storage: SqliteStorage | null, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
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
  const deps = storage
    ? { prefix: "/superfish/api", engine, ctx: {} as never, outbox: { flush: async () => undefined }, memoryDb: storage.memoryDb, controlDb: storage.controlDb }
    : { prefix: "/superfish/api", engine, ctx: {} as never, outbox: { flush: async () => undefined } };
  const rctx = createRouteContext({
    req, res, peer: undefined, method, subpath: parsed.subpath, seg: parsed.segments, sp: parsed.searchParams,
    isOwner, startedMs: Date.now(), deps: deps as never,
  });
  return { rctx, responses };
}

async function call(engine: EngineForPanel, storage: SqliteStorage | null, method: string, subpath: string, body: Record<string, unknown> = {}, isOwner = true) {
  const { rctx, responses } = routeContext(engine, storage, method, subpath, body, isOwner);
  const handled = await handleW3PartnerRoutes(rctx);
  return { handled, responses };
}

describe("W3 伙伴页 · w3-partner-routes 路由", () => {
  it("非 /w3/partner 前缀返回 false，不吞相邻路由", async () => {
    const { engine, storage } = rig();
    const other = await call(engine, storage, "GET", "/n1/bots/x/memory-buckets");
    expect(other.handled).toBe(false);
    const unrelated = await call(engine, storage, "GET", "/whatever");
    expect(unrelated.handled).toBe(false);
    expect(unrelated.responses).toEqual([]);
  });

  it("owner 门禁：非 owner 访问本前缀被 403 OWNER_REQUIRED 拒绝", async () => {
    const { engine, storage, a } = rig();
    const denied = await call(engine, storage, "GET", `/w3/partner/bots/${a.botId}/memory-buckets`, {}, false);
    expect(denied.handled).toBe(true);
    expect(denied.responses[0]?.status).toBe(403);
    expect(denied.responses[0]?.error?.code).toBe("OWNER_REQUIRED");
  });

  it("仅本人可改长期记忆，保留全文与可见性，旧版本和项目个人记忆均不可覆盖",async()=>{
    const {a,engine,storage,project}=rig();
    const url="/w3/partner/bots/"+a.botId;
    const path=url+"/long-term";
    const input={title:"复核",body:"长文本".repeat(140)+"最终段落"};
    expect((await call(engine,storage,"POST",path,input,false)).responses[0]?.status).toBe(403);
    const add=await call(engine,storage,"POST",path,input);
    const id=(add.responses[0]?.data as {entryId:string}).entryId;
    expect((await call(engine,storage,"GET",path+"/"+id,{},false)).responses[0]?.status).toBe(403);
    expect((await call(engine,storage,"POST",path,input)).responses[0]?.status).toBe(409);
    await call(engine,storage,"POST",url+"/memories/"+id+"/ai-visible",{aiVisible:false});
    const full=(await call(engine,storage,"GET",path+"/"+id)).responses[0]?.data as typeof input & {updatedAt:string};
    expect(full.body).toBe(input.body);
    const next={...full,body:"修订后的完整内容"};
    const post=async(data:Record<string,unknown>)=>(await call(engine,storage,"POST",path+"/"+id,data)).responses[0];
    expect((await post({...next,updatedAt:"stale"}))?.status).toBe(409);
    expect((await post(next))?.data).toMatchObject({aiVisible:false,excerpt:next.body});
    expect((await post(next))?.status).toBe(409);
    const privateItem=await call(engine,storage,"POST",url+"/projects/"+project.projectId+"/personal-memory",{title:"项目内",body:"不能改归长期"});
    expect((await call(engine,storage,"GET",path+"/"+(privateItem.responses[0]?.data as {entryId:string}).entryId)).responses[0]?.status).toBe(409);
  });

  it("完整链路：memory-buckets → add personal → ai-visible → remove → memory-counts → provenance", async () => {
    const { engine, storage, a, project } = rig();
    const before = await call(engine, storage, "GET", `/w3/partner/bots/${a.botId}/memory-buckets`);
    expect(before.responses[0]?.status).toBe(200);
    expect((before.responses[0]?.data as { projects: unknown[] }).projects).toHaveLength(1);

    const added = await call(engine, storage, "POST", `/w3/partner/bots/${a.botId}/projects/${project.projectId}/personal-memory`, {
      title: "路由新增的个人记忆", body: "路由正文", tags: ["a", "b"],
    });
    expect(added.responses[0]?.status).toBe(200);
    const entryId = String((added.responses[0]?.data as { entryId: string }).entryId);
    expect(entryId).toMatch(/^mem_/);

    const after = await call(engine, storage, "GET", `/w3/partner/bots/${a.botId}/memory-buckets`);
    const bucket = (after.responses[0]?.data as { projects: Array<{ personal: Array<{ entryId: string }> }> }).projects[0]!;
    expect(bucket.personal.map((i) => i.entryId)).toContain(entryId);

    const visible = await call(engine, storage, "POST", `/w3/partner/bots/${a.botId}/memories/${entryId}/ai-visible`, { aiVisible: false });
    expect((visible.responses[0]?.data as { aiVisible: boolean }).aiVisible).toBe(false);

    const counts = await call(engine, storage, "GET", "/w3/partner/memory-counts");
    expect(counts.responses[0]?.status).toBe(200);
    expect((counts.responses[0]?.data as Array<{ botId: string; personalCount?: number; projectPersonalCount: number }>).find((c) => c.botId === a.botId)!.projectPersonalCount).toBe(1);

    const prov = await call(engine, storage, "GET", `/w3/partner/memories/${entryId}/provenance`);
    expect(prov.responses[0]?.status).toBe(200);
    expect((prov.responses[0]?.data as { entryId: string }).entryId).toBe(entryId);

    const removed = await call(engine, storage, "POST", `/w3/partner/bots/${a.botId}/projects/${project.projectId}/personal-memory/${entryId}/remove`, {});
    expect((removed.responses[0]?.data as { removed: boolean }).removed).toBe(true);
    const final = await call(engine, storage, "GET", `/w3/partner/bots/${a.botId}/memory-buckets`);
    expect((final.responses[0]?.data as { projects: Array<{ personal: unknown[] }> }).projects[0]!.personal).toEqual([]);
  });

  it("quick-create 走 engine.createBot 正式建档：成功即出现在 listBots；重名 409 真错，空字段 400", async () => {
    const { engine, storage } = rig();
    const created = await call(engine, storage, "POST", "/w3/partner/bots/quick-create", {
      name: "新建伙伴甲", responsibility: "负责路由新建验证",
    });
    expect(created.responses[0]?.status).toBe(200);
    const botId = String((created.responses[0]?.data as { botId: string }).botId);
    expect(okData(engine.getBotDetail(botId), "new bot").name).toBe("新建伙伴甲");
    expect(okData(engine.listBots(), "list").some((b) => b.botId === botId)).toBe(true);

    const duplicate = await call(engine, storage, "POST", "/w3/partner/bots/quick-create", { name: "新建伙伴甲", responsibility: "再来一次" });
    expect(duplicate.responses[0]?.status).toBe(409);
    expect(duplicate.responses[0]?.error?.code).toBe("BOT_NAME_CONFLICT");

    const invalid = await call(engine, storage, "POST", "/w3/partner/bots/quick-create", { name: "", responsibility: "" });
    expect(invalid.responses[0]?.status).toBe(400);
    expect(invalid.responses[0]?.error?.code).toBe("INVALID_PARTNER_NAME");
  });

  it("injection-receipt 返回真实 mem_access 流水 + 明确标注的当前配置两块；缺 memoryDb 返回 503 不假成功", async () => {
    const { engine, storage, a } = rig();
    const res = await call(engine, storage, "GET", `/w3/partner/bots/${a.botId}/injection-receipt`);
    expect(res.responses[0]?.status).toBe(200);
    const data = res.responses[0]?.data as { ledger: { basis: string }; configured: { basis: string; label: string } };
    expect(data.ledger.basis).toBe("mem_access_action_inject");
    expect(data.configured.basis).toBe("current_configured_sources");
    expect(data.configured.label).toContain("当前生效注入配置（实时读取，非上一轮实测快照）");

    const noDb = await call(engine, null, "GET", `/w3/partner/bots/${a.botId}/memory-buckets`);
    expect(noDb.responses[0]?.status).toBe(503);
    expect(noDb.responses[0]?.error?.code).toBe("W3_PARTNER_MEMORY_DB_UNAVAILABLE");
  });
});
