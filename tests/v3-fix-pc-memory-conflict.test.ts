import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { handleW3PartnerRoutes } from "../src/host/routes/w3-partner-routes.ts";
import { createRouteContext, parseSafeSubpath } from "../src/host/route-helpers.ts";
import { createW3PartnerClient } from "../src/client/stage-n1/partner-bot/w3-partner-client.ts";

type ResponseEnvelope = {
  status: number;
  ok: boolean;
  data: any;
  error: { code?: string; message?: string } | null;
};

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

function rig() {
  const root = process.env.SUPERFISH_DATA_DIR || tmpdir();
  const dir = mkdtempSync(join(root, "fix-pc-memory-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try {
      storage.close();
    } catch {
      /* best effort */
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* best effort */
    }
  });
  return { storage, engine };
}

async function call(
  engine: any,
  storage: any,
  method: "GET" | "POST",
  subpath: string,
  body: Record<string, unknown> = {},
): Promise<ResponseEnvelope> {
  const parsed = parseSafeSubpath(`/superfish/api${subpath}`, "/superfish/api") as any;
  if (!parsed.ok) throw new Error(`${parsed.code} ${parsed.message}`);
  const responses: ResponseEnvelope[] = [];
  let status = 200;
  const res = {
    writeHead(statusCode: number) {
      status = statusCode;
      return res;
    },
    end(payload?: string) {
      if (typeof payload === "string" && payload.length > 0) {
        const env = JSON.parse(payload) as { ok: boolean; data: unknown; error: ResponseEnvelope["error"] };
        responses.push({ status, ...env });
      }
      return res;
    },
  } as unknown as ServerResponse;
  const req = { body } as unknown as IncomingMessage;
  const deps = {
    prefix: "/superfish/api",
    engine,
    ctx: {} as never,
    outbox: { flush: async () => undefined },
    memoryDb: storage.memoryDb,
    controlDb: storage.controlDb,
  };
  const rctx = createRouteContext({
    req,
    res,
    peer: undefined,
    method,
    subpath: parsed.subpath,
    seg: parsed.segments,
    sp: parsed.searchParams,
    isOwner: true,
    startedMs: Date.now(),
    deps: deps as never,
  });
  const handled = await handleW3PartnerRoutes(rctx);
  if (!handled) throw new Error(`route not handled: ${subpath}`);
  if (responses.length === 0) throw new Error(`no response for ${subpath}`);
  return responses[0]!;
}

describe("R-1 长期记忆并发内容修改冲突：真实引擎 + 真实路由（零业务 mock）", () => {
  it("他人内容修改 supersede 后：旧 id 409 MEMORY_NOT_CURRENT → 链解析最新 active → 携带 draft 重试 200 并保留版本链", async () => {
    const { storage, engine } = rig();
    const bot = (engine.createBot({ name: "审校伙伴", promptContent: "测试" }, "owner") as any).data;
    const base = `/w3/partner/bots/${bot.botId}/long-term`;

    // 1) 会话 A 打开长期记忆 id1
    const add = await call(engine, storage, "POST", base, { title: "标题", body: "初始正文 v1" });
    expect(add.status).toBe(200);
    expect(add.error).toBeNull();
    const id1 = String(add.data.entryId);
    const v1 = await call(engine, storage, "GET", `${base}/${id1}`);
    expect(v1.status).toBe(200);
    expect(v1.data.body).toBe("初始正文 v1");

    // 2) 会话 B 修改正文并保存 -> id1 被 supersede，产生新 active id2
    const bSave = await call(engine, storage, "POST", `${base}/${id1}`, {
      title: "标题",
      body: "会话B并发修改的正文 v2",
      updatedAt: v1.data.updatedAt,
    });
    expect(bSave.status).toBe(200);
    expect(bSave.error).toBeNull();
    const id2 = String(bSave.data.entryId);
    expect(id2).not.toBe(id1);

    // 3) 会话 A 携带旧基线保存 -> 409 MEMORY_NOT_CURRENT（真实根因契约）
    const aStale = await call(engine, storage, "POST", `${base}/${id1}`, {
      title: "标题",
      body: "会话A保留的草稿正文",
      updatedAt: v1.data.updatedAt,
    });
    expect(aStale.status).toBe(409);
    expect(aStale.ok).toBe(false);
    expect(aStale.error?.code).toBe("MEMORY_NOT_CURRENT");
    expect(aStale.data).toBeNull();

    // 4) 旧 id 的严格读/写拒绝未被放宽：GET 旧 id 仍 409
    const oldRead = await call(engine, storage, "GET", `${base}/${id1}`);
    expect(oldRead.status).toBe(409);
    expect(oldRead.error?.code).toBe("MEMORY_NOT_CURRENT");

    // 5) 新增只读链解析路由：拿回最新 active id2 与最新正文 / updatedAt / entryId
    const resolved = await call(engine, storage, "GET", `${base}/${id1}/current`);
    expect(resolved.status).toBe(200);
    expect(resolved.ok).toBe(true);
    expect(resolved.data.entryId).toBe(id2);
    expect(resolved.data.title).toBe("标题");
    expect(resolved.data.body).toBe("会话B并发修改的正文 v2");
    expect(resolved.data.updatedAt).toBe(bSave.data.updatedAt);
    expect(resolved.data.excerpt).toBe("会话B并发修改的正文 v2");

    // active 自身解析返回自身
    const selfResolved = await call(engine, storage, "GET", `${base}/${id2}/current`);
    expect(selfResolved.status).toBe(200);
    expect(selfResolved.data.entryId).toBe(id2);

    // 6) 会话 A 基于最新版（id2 + id2.updatedAt + 自己的 draft 正文）重试 -> 200 产生新 active id3
    const retry = await call(engine, storage, "POST", `${base}/${id2}`, {
      title: "标题",
      body: "会话A保留的草稿正文",
      updatedAt: resolved.data.updatedAt,
    });
    expect(retry.status).toBe(200);
    expect(retry.error).toBeNull();
    const id3 = String(retry.data.entryId);
    expect(id3).not.toBe(id2);
    expect(retry.data.excerpt).toBe("会话A保留的草稿正文");
    expect(retry.data.aiVisible).toBe(true);

    // 7) 历史版本 / supersede 链完整保留：id1(superseded) ← id2(superseded) ← id3(active)
    const rows = storage.memoryDb
      .prepare("SELECT entry_id, status, supersedes_entry_id, title, body FROM mem_entries WHERE scope_kind = 'bot' AND scope_id = ? ORDER BY created_at ASC, entry_id ASC")
      .all(bot.botId) as Array<Record<string, unknown>>;
    const byId = new Map(rows.map((row) => [String(row.entry_id), row]));
    expect(byId.get(id1)?.status).toBe("superseded");
    expect(byId.get(id2)?.status).toBe("superseded");
    expect(byId.get(id2)?.supersedes_entry_id).toBe(id1);
    expect(byId.get(id3)?.status).toBe("active");
    expect(byId.get(id3)?.supersedes_entry_id).toBe(id2);
    expect(byId.get(id3)?.body).toBe("会话A保留的草稿正文");

    // 8) 从更早的旧 id1 用同一只读路由沿多跳链解析，直接到达当前 active id3，正文为 A 的修改
    const resolvedFromOld = await call(engine, storage, "GET", `${base}/${id1}/current`);
    expect(resolvedFromOld.status).toBe(200);
    expect(resolvedFromOld.data.entryId).toBe(id3);
    expect(resolvedFromOld.data.body).toBe("会话A保留的草稿正文");
    expect(resolvedFromOld.data.updatedAt).toBe(retry.data.updatedAt);
  });

  it("跨 bot 的 memoryId 与不属于该 bot 的条目被拒绝，不泄露任何正文", async () => {
    const { storage, engine } = rig();
    const botA = (engine.createBot({ name: "伙伴甲", promptContent: "测试" }, "owner") as any).data;
    const botB = (engine.createBot({ name: "伙伴乙", promptContent: "测试" }, "owner") as any).data;
    const addA = await call(engine, storage, "POST", `/w3/partner/bots/${botA.botId}/long-term`, { title: "甲的秘密", body: "甲机器正文" });
    const idA = String(addA.data.entryId);
    const addB = await call(engine, storage, "POST", `/w3/partner/bots/${botB.botId}/long-term`, { title: "乙的秘密", body: "乙机器正文" });
    const idB = String(addB.data.entryId);

    // 用 botA 的 URL 查询 botB 的条目
    const cross = await call(engine, storage, "GET", `/w3/partner/bots/${botA.botId}/long-term/${idB}/current`);
    expect(cross.status).toBe(409);
    expect(cross.ok).toBe(false);
    expect(cross.error?.code).toBe("MEMORY_NOT_CURRENT");
    expect(cross.data).toBeNull();
    expect(JSON.stringify(cross)).not.toContain("乙机器正文");

    // 不存在的 bot
    const missingBot = await call(engine, storage, "GET", `/w3/partner/bots/bot_not_exist/long-term/${idA}/current`);
    expect(missingBot.status).toBe(404);
    expect(missingBot.ok).toBe(false);
    expect(JSON.stringify(missingBot)).not.toContain("甲机器正文");

    // 反方向同样拒绝
    const crossReverse = await call(engine, storage, "GET", `/w3/partner/bots/${botB.botId}/long-term/${idA}/current`);
    expect(crossReverse.status).toBe(409);
    expect(crossReverse.error?.code).toBe("MEMORY_NOT_CURRENT");
    expect(JSON.stringify(crossReverse)).not.toContain("甲机器正文");
  });

  it("链断裂（起点 superseded 但无 active 后继）返回 409 MEMORY_NOT_CURRENT", async () => {
    const { storage, engine } = rig();
    const bot = (engine.createBot({ name: "链断裂伙伴", promptContent: "测试" }, "owner") as any).data;
    const base = `/w3/partner/bots/${bot.botId}/long-term`;
    const add = await call(engine, storage, "POST", base, { title: "标题", body: "正文" });
    const id1 = String(add.data.entryId);
    storage.memoryDb.prepare("UPDATE mem_entries SET status = 'superseded' WHERE entry_id = ?").run(id1);
    const broken = await call(engine, storage, "GET", `${base}/${id1}/current`);
    expect(broken.status).toBe(409);
    expect(broken.error?.code).toBe("MEMORY_NOT_CURRENT");
    expect(broken.data).toBeNull();
  });

  it("前端 W3 client 的 resolveCurrentLongTerm 请求 /long-term/{id}/current 并回传完整正文与最新 entryId", async () => {
    const seen: string[] = [];
    const fetchImpl = vi.fn(async (url: RequestInfo | URL) => {
      seen.push(String(url));
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            entryId: "mem-2", title: "标题", excerpt: "新正文", kind: "fact", kindLabel: "事实",
            updatedAt: "2026-12-28T01:00:00.000Z", pinned: false, aiVisible: true, sourceCount: 0, body: "新正文（完整）",
          },
          error: null,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    const client = createW3PartnerClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await client.resolveCurrentLongTerm!("bot 1", "mem/1");
    expect(seen[0]).toBe("/superfish/api/w3/partner/bots/bot%201/long-term/mem%2F1/current");
    expect(result.entryId).toBe("mem-2");
    expect(result.body).toBe("新正文（完整）");
    expect(result.updatedAt).toBe("2026-12-28T01:00:00.000Z");
  });
});
