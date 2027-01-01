import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { tryHandleBotsFunctionsRoutes } from "../src/host/routes/bots-functions-routes.ts";
import { createRouteContext, parseSafeSubpath } from "../src/host/route-helpers.ts";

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
  const dir = mkdtempSync(join(root, "fix-pc-slug-"));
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

async function callFunctions(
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
  const handled = await tryHandleBotsFunctionsRoutes(rctx);
  if (!handled) throw new Error(`route not handled: ${subpath}`);
  if (responses.length === 0) throw new Error(`no response for ${subpath}`);
  return responses[0]!;
}

describe("O-1 POST /functions slug 错误码真实路由（真实引擎/路由，零业务 mock）", () => {
  it("非法 slug → HTTP 400 + INVALID_FUNCTION_SLUG + 中文友好 message（不再裸 Error/英文码）", async () => {
    const { storage, engine } = rig();
    const pureCn = await callFunctions(engine, storage, "POST", "/functions", {
      name: "纯中文函数",
      slug: "纯中文函数",
      summary: "用途",
      body: "正文",
      status: "draft",
    });
    expect(pureCn.status).toBe(400);
    expect(pureCn.ok).toBe(false);
    expect(pureCn.error?.code).toBe("INVALID_FUNCTION_SLUG");
    expect(String(pureCn.error?.message)).toContain("唯一标识需为 2–64 位小写字母或数字");
    expect(String(pureCn.error?.message)).not.toBe("INVALID_FUNCTION_SLUG");

    // 前端 O-2 同类病态输入：截断点落出尾横线 → 后端也拒绝
    const trailing = await callFunctions(engine, storage, "POST", "/functions", {
      name: "超长标识测试",
      slug: "a".repeat(63) + "-b",
      summary: "用途",
      body: "正文",
      status: "draft",
    });
    expect(trailing.status).toBe(400);
    expect(trailing.error?.code).toBe("INVALID_FUNCTION_SLUG");
    expect(String(trailing.error?.message)).not.toMatch(/UNIQUE|SQLITE/i);

    // 未写入任何脏行
    const count = Number(storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_functions").get().n);
    expect(count).toBe(0);
  });

  it("首次创建合法 slug 成功；重名 slug → HTTP 400 + FUNCTION_SLUG_CONFLICT 中文提示，不再裸显 SQL UNIQUE 原文", async () => {
    const { storage, engine } = rig();
    const first = await callFunctions(engine, storage, "POST", "/functions", {
      name: "Layout Review",
      slug: "layout-review",
      summary: "用途",
      body: "正文",
      status: "draft",
    });
    expect(first.status).toBe(201);
    expect(first.ok).toBe(true);
    expect(first.data.slug).toBe("layout-review");
    expect(typeof first.data.functionId).toBe("string");

    const dup = await callFunctions(engine, storage, "POST", "/functions", {
      name: "Layout Review 2",
      slug: "layout-review",
      summary: "用途",
      body: "正文2",
      status: "draft",
    });
    expect(dup.status).toBe(400);
    expect(dup.ok).toBe(false);
    expect(dup.error?.code).toBe("FUNCTION_SLUG_CONFLICT");
    expect(String(dup.error?.message)).toContain("唯一标识已被其它职能占用，请换一个标识");
    expect(String(dup.error?.message)).not.toMatch(/UNIQUE constraint failed|SQLITE|ERR_SQLITE_ERROR/i);
    expect(dup.data).toBeNull();

    // 只保留第一条，无重复写入
    const count = Number(storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_functions").get().n);
    expect(count).toBe(1);
  });

  it("engine.createFunction 直接调用也抛出带 code 的业务错误（同源契约）", async () => {
    const { engine } = rig();
    const ok = engine.createFunction(
      { slug: "cover-review", name: "封面审校", summary: "检查封面", level: "L2", status: "draft", body: "正文" },
      "owner",
    );
    expect(ok.ok).toBe(true);
    const dup = engine.createFunction(
      { slug: "cover-review", name: "封面审校 2", summary: "检查封面", level: "L2", status: "draft", body: "正文2" },
      "owner",
    );
    expect(dup.ok).toBe(false);
    expect(dup.code).toBe("FUNCTION_SLUG_CONFLICT");
    expect(dup.message).toContain("唯一标识已被其它职能占用");
    const bad = engine.createFunction(
      { slug: "中文", name: "中文职能", summary: "用途", level: "L2", status: "draft", body: "正文" },
      "owner",
    );
    expect(bad.ok).toBe(false);
    expect(bad.code).toBe("INVALID_FUNCTION_SLUG");
    expect(bad.message).toContain("唯一标识需为 2–64 位小写字母或数字");
  });
});
