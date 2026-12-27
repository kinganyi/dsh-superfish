// @vitest-environment jsdom
/**
 * v3.0 W2-A — stage-n1 跨页缓存失效自证测试.
 *
 * A 判据（主证）：GET 命中 tag 缓存 → 写成功 → 关联 tag 立即清空 → 下次 GET 重新发请求拿到新数据。
 * A0 变异对照：不调用失效时同 key 的第二次读仍返回旧缓存 —— 说明把映射删掉时 A 的断言会变红。
 * B：写失败（HTTP 500 / HTTP 200 ok:false）不广播、不误清；失败后无脏 promise，重试能发起。
 * C：无关 tag 的读缓存不被误清；onCacheInvalidated 跨页订阅能收到 tags、退订后不再收到。
 * D：从 api-client.ts 源码枚举所有写方法，断言每一个在失效映射表中都有非空 tag 覆盖。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearSuperfishCache,
  invalidateTags,
  readSuperfishTaggedCache,
  superfishTaggedCacheSize,
  superfishTagVersion,
} from "../src/client/cache.ts";
import { createStageN1Clients, onCacheInvalidated } from "../src/client/stage-n1/api-client.ts";
import {
  STAGE_N1_READ_TAG_TEMPLATES,
  STAGE_N1_WRITE_INVALIDATION_TAGS,
  STAGE_N1_WRITE_METHODS,
  stageN1WriteInvalidationTags,
} from "../src/client/cache-tags.ts";

const B = "/superfish/api/n1";

function ok(data: unknown): Response {
  return Response.json({ ok: true, data, error: null });
}
function fail(status = 500, message = "服务暂时不可用"): Response {
  return Response.json({ ok: false, data: null, error: { code: "TEST", message } }, { status });
}

beforeEach(() => clearSuperfishCache());
afterEach(() => {
  clearSuperfishCache();
  vi.restoreAllMocks();
});

describe("A · 写后 tag 缓存立即失效（主判据）", () => {
  it("A1 GET 缓存命中 → saveProjectGoal 成功 → 关联 tag 清空 → 下次 GET 重新发请求拿新数据", async () => {
    let goal = "旧目标";
    let getCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p1` && method === "GET") {
        getCalls += 1;
        return ok({ id: "p1", name: "项目", goalContent: goal });
      }
      if (url === `${B}/projects/p1/goal` && method === "PUT") {
        goal = "新目标";
        return ok({ version: 2 });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });

    await c.projectClient.getProject("p1");
    await c.projectClient.getProject("p1");
    expect(getCalls).toBe(1); // 第二次是 tag 缓存命中
    expect(superfishTaggedCacheSize()).toBeGreaterThan(0);

    await c.projectClient.saveProjectGoal("p1", "新目标");
    expect(superfishTaggedCacheSize()).toBe(0); // 写成功立刻清掉关联读缓存

    const after = await c.projectClient.getProject("p1");
    expect(getCalls).toBe(2);
    expect(after.goalContent).toBe("新目标");
  });

  it("A2 仅持 outcomeId 的写也按 outcome→project 关联清到成果列表（下次读新数据）", async () => {
    let listCalls = 0;
    let state = [{ id: "o1", projectId: "p1", name: "旧成果", status: "pending" }];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p1/outcomes` && method === "GET") {
        listCalls += 1;
        return ok(state);
      }
      if (url === `${B}/outcomes/o1/accept` && method === "POST") {
        state = [{ ...state[0], name: "新成果", status: "done" }];
        return ok({ id: "o1", projectId: "p1", name: "新成果", status: "done" });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });

    await c.projectClient.listOutcomes("p1");
    await c.projectClient.listOutcomes("p1");
    expect(listCalls).toBe(1);
    await c.projectClient.acceptOutcomeVersion("o1", "v1");
    const fresh = await c.projectClient.listOutcomes("p1");
    expect(listCalls).toBe(2);
    expect(fresh[0].name).toBe("新成果");
  });

  it("A3 带查询参数的 GET 以完整 URL 为 key，按 tag 失效时清掉全部查询变体", async () => {
    const counts: Record<string, number> = {};
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      counts[url] = (counts[url] ?? 0) + 1;
      if (url.startsWith(`${B}/knowledge/tree?`) && method === "GET") return ok({ items: [] });
      if (url === `${B}/knowledge/docs` && method === "POST") return ok({ id: "doc1" });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });
    const a = `${B}/knowledge/tree?category=a`;
    const b = `${B}/knowledge/tree?category=b`;

    await c.knowledgeClient.getKnowledgeTree({ category: "a" });
    await c.knowledgeClient.getKnowledgeTree({ category: "b" });
    await c.knowledgeClient.getKnowledgeTree({ category: "a" });
    expect(counts[a]).toBe(1);
    expect(counts[b]).toBe(1);

    await c.knowledgeClient.createKnowledgeDoc({ title: "x", relPath: "a.md", bodyMarkdown: "x" });
    await c.knowledgeClient.getKnowledgeTree({ category: "a" });
    await c.knowledgeClient.getKnowledgeTree({ category: "b" });
    expect(counts[a]).toBe(2);
    expect(counts[b]).toBe(2);
  });

  it("A0 变异对照：不调用失效时同 key 第二次读仍返回旧缓存（删掉映射判据即变红）", async () => {
    let n = 0;
    const loader = async () => ++n;
    await readSuperfishTaggedCache("mutation-key", ["mutation:tag"], loader);
    expect(await readSuperfishTaggedCache("mutation-key", ["mutation:tag"], loader)).toBe(1);
    expect(n).toBe(1); // 缓存命中 —— A 的判据会抓住“没有失效”的变异
    expect(stageN1WriteInvalidationTags("saveProjectGoal", { projectId: "p1" }, {})).toEqual([]);
    invalidateTags(["mutation:tag"]);
    expect(await readSuperfishTaggedCache("mutation-key", ["mutation:tag"], loader)).toBe(2);
  });
});

describe("B · 写失败不广播、不留脏缓存", () => {
  it("B1 HTTP 500 写失败：不广播成功失效、原缓存仍在；重试成功后可正常失效", async () => {
    let listCalls = 0;
    let writes = 0;
    let writeStatus = 500;
    let state = ["旧"];
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p1/outcomes` && method === "GET") {
        listCalls += 1;
        return ok([...state]);
      }
      if (url === `${B}/projects/p1/outcomes` && method === "POST") {
        writes += 1;
        if (writeStatus !== 200) return fail(writeStatus, "写失败");
        state = ["新"];
        return ok({ id: "o2", projectId: "p1" });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });
    const seen: readonly string[][] = [];
    const off = onCacheInvalidated((detail) => seen.push(detail.tags));
    try {
      await c.projectClient.listOutcomes("p1");
      await expect(c.projectClient.createOutcome("p1", { name: "x", spec: "x", teamSessionUids: [] })).rejects.toThrow("写失败");
      expect(seen).toHaveLength(0);
      expect(listCalls).toBe(1);
      expect((await c.projectClient.listOutcomes("p1"))[0]).toBe("旧");
      expect(listCalls).toBe(1);

      writeStatus = 200;
      await c.projectClient.createOutcome("p1", { name: "x", spec: "x", teamSessionUids: [] });
      expect(writes).toBe(2);
      expect(seen.length).toBeGreaterThan(0);
      expect((await c.projectClient.listOutcomes("p1"))[0]).toBe("新");
      expect(listCalls).toBe(2);
    } finally {
      off();
    }
  });

  it("B2 HTTP 200 但 ok:false（业务失败）：同样不广播、不误清", async () => {
    let listCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p1/outcomes` && method === "GET") {
        listCalls += 1;
        return ok([{ id: "o1", projectId: "p1" }]);
      }
      if (url === `${B}/projects/p1/outcomes` && method === "POST") {
        return Response.json({ ok: false, data: null, error: { code: "DENIED", message: "没有权限" } });
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });
    const seen: readonly string[][] = [];
    const off = onCacheInvalidated((detail) => seen.push(detail.tags));
    try {
      const before = superfishTagVersion("project:p1:outcomes");
      await c.projectClient.listOutcomes("p1");
      await expect(c.projectClient.createOutcome("p1", { name: "x", spec: "x", teamSessionUids: [] })).rejects.toThrow("没有权限");
      expect(seen).toHaveLength(0);
      expect(superfishTagVersion("project:p1:outcomes")).toBe(before);
      await c.projectClient.listOutcomes("p1");
      expect(listCalls).toBe(1);
    } finally {
      off();
    }
  });

  it("B3 读失败后 in-flight 立即清除：后续重试正常发起并拿到结果", async () => {
    let attempts = 0;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError("offline");
      return ok([{ id: "o1", projectId: "p1" }]);
    });
    const c = createStageN1Clients({ fetchImpl });
    await expect(c.projectClient.listOutcomes("p1")).rejects.toThrow("无法连接");
    const fresh = await c.projectClient.listOutcomes("p1");
    expect(attempts).toBe(2);
    expect(fresh[0].id).toBe("o1");
  });
});

describe("C · 无误清与跨页订阅", () => {
  it("C1 无关 tag 的读缓存不被误清", async () => {
    let resourceCalls = 0;
    let outcomeCalls = 0;
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p2/resources` && method === "GET") {
        resourceCalls += 1;
        return ok([{ id: "r1", title: "资料" }]);
      }
      if (url === `${B}/projects/p1/outcomes` && method === "GET") {
        outcomeCalls += 1;
        return ok([]);
      }
      if (url === `${B}/projects/p1/outcomes` && method === "POST") return ok({ id: "o2", projectId: "p1" });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });
    await c.projectClient.listProjectResources("p2");
    await c.projectClient.listOutcomes("p1");
    await c.projectClient.createOutcome("p1", { name: "x", spec: "x", teamSessionUids: [] });
    await c.projectClient.listProjectResources("p2");
    expect(resourceCalls).toBe(1); // 无关 tag 的缓存没有被清
    await c.projectClient.listOutcomes("p1");
    expect(outcomeCalls).toBe(2); // 关联 tag 被清，重新发请求
  });

  it("C2 onCacheInvalidated 收到对应 tags、退订后不再收到；浏览器 sf:cache-invalidated 同样派发", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url === `${B}/projects/p1/goal` && method === "PUT") return ok({ version: 1 });
      if (url === `${B}/projects/p1/settings` && method === "PUT") return ok({ managerSessionUid: null, maxNudgeRounds: 1 });
      throw new Error(`unexpected ${method} ${url}`);
    });
    const c = createStageN1Clients({ fetchImpl });
    const seen: string[][] = [];
    const winSeen: unknown[] = [];
    const onWin = (event: Event) => winSeen.push((event as CustomEvent).detail);
    window.addEventListener("sf:cache-invalidated", onWin);
    const off = onCacheInvalidated((detail) => seen.push([...detail.tags]));
    try {
      await c.projectClient.saveProjectGoal("p1", "x");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toContain("project:p1:goal");
      expect(winSeen).toHaveLength(1);
      expect((winSeen[0] as { tags: string[] }).tags).toContain("project:p1:goal");
      off();
      await c.projectClient.saveProjectSettings("p1", { managerSessionUid: null, maxNudgeRounds: 1 });
      expect(seen).toHaveLength(1);
      expect(winSeen).toHaveLength(2);
    } finally {
      off();
      window.removeEventListener("sf:cache-invalidated", onWin);
    }
  });
});

describe("D · 写方法 100% 有失效映射（防新增写漏配）", () => {
  it("D1 从 api-client.ts 源码枚举所有导出写方法，逐项断言映射表有非空 tag 覆盖", () => {
    const source = readFileSync(join(process.cwd(), "src/client/stage-n1/api-client.ts"), "utf8");
    const fromSource = [
      ...new Set(
        [...source.matchAll(/\b(?:write|command)\(\s*"([A-Za-z0-9]+)"\s*,\s*"(POST|PUT|PATCH|DELETE)"/g)].map((m) => m[1]),
      ),
    ].sort();
    const declared = [...STAGE_N1_WRITE_METHODS].sort();
    expect(fromSource.length).toBeGreaterThanOrEqual(21);
    expect(fromSource).toEqual(declared);
    expect(new Set(declared)).toEqual(new Set(Object.keys(STAGE_N1_WRITE_INVALIDATION_TAGS)));
    expect(source.match(/(?:request|read)\(\s*"(?:POST|PUT|PATCH|DELETE)"\s*,/g) ?? []).toHaveLength(0);

    for (const method of fromSource) {
      const tags = stageN1WriteInvalidationTags(method, { projectId: "p1", outcomeId: "o1", documentId: "d1", botId: "b1" });
      expect(tags.length, `${method} 的失效 tag 不能为空`).toBeGreaterThan(0);
      expect(tags.every((tag) => !tag.includes("{"))).toBe(true);
    }

    // 读侧也全部标注：源码里每个 read("...") 都有 read tag 模板
    const readFromSource = [...new Set([...source.matchAll(/\bread\(\s*"([A-Za-z0-9]+)"/g)].map((m) => m[1]))].sort();
    expect(readFromSource).toEqual(Object.keys(STAGE_N1_READ_TAG_TEMPLATES).sort());
  });

  it("D2 关键写映射含语义明确的读标签（示例合同）", () => {
    expect(stageN1WriteInvalidationTags("saveProjectGoal", { projectId: "p1" })).toEqual(
      expect.arrayContaining(["project:p1:goal", "project:p1"]),
    );
    expect(stageN1WriteInvalidationTags("createOutcome", { projectId: "p1" })).toEqual(
      expect.arrayContaining(["project:p1:outcomes", "project:p1"]),
    );
    expect(stageN1WriteInvalidationTags("saveProjectSettings", { projectId: "p1" })).toEqual(
      expect.arrayContaining(["project:p1:settings", "project:p1:sessions", "projects"]),
    );
    expect(stageN1WriteInvalidationTags("acceptOutcomeVersion", { outcomeId: "o1", projectId: "p1" })).toEqual(
      expect.arrayContaining(["outcome:o1", "project:p1:outcomes", "project:p1"]),
    );
  });
});
