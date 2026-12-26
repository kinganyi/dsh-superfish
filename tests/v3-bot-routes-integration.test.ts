import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join as pjoin, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { createPanelRequestHandler, DEFAULT_PANEL_API_PREFIX, type PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } } as never;
const MEMBER_PEER: WebServerPeerLike = { id: "member-peer-1", principal: { kind: "member", id: "member-1" } } as never;
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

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

async function invokePanel(handler: PanelRequestHandler, peer: WebServerPeerLike | undefined, method: string, url: string, body?: unknown) {
  const result = { status: 0, headers: {} as Record<string, string>, body: null as any, text: "" };
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]));
      return this;
    },
    setHeader(key: string, value: unknown) { result.headers[key.toLowerCase()] = String(value); },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; }, once() { return this; }, off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function setupHandler() {
  const dir = mkdtempSync(join(tmpdir(), "sf-bot-routes-int-"));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  cleanups.push(() => {
    try { storage.close(); } catch { /* ignore */ }
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  });
  const handler = createPanelRequestHandler({
    prefix: DEFAULT_PANEL_API_PREFIX,
    engine: engine as never,
    controlDb: (storage as any).controlDb,
    ctx: {} as never,
    outbox: { flush: async () => undefined } as never,
  } as never);
  return { handler, engine, storage };
}

describe("IN-008 R1: mounted bot-functions routes through real createPanelRequestHandler DOMAIN_ROUTES", () => {
  it("DOMAIN_ROUTES source mounts handleN1BotFunctionsRoutes after handleN1KnowledgeBotRoutes", () => {
    const p = pjoin(dirname(fileURLToPath(import.meta.url)), "../src/host/panel-routes.ts");
    const pr = readFileSync(p, "utf8");
    const idx = pr.indexOf("const DOMAIN_ROUTES");
    const block = pr.slice(idx, idx + 1500);
    expect(block).toContain("handleN1KnowledgeBotRoutes,");
    expect(block.indexOf("handleN1BotFunctionsRoutes,")).toBeGreaterThan(block.indexOf("handleN1KnowledgeBotRoutes,"));
  });

  it("owner GET /n1/bot-functions returns 200 through real dispatch (not 404), and non-owner gets 403", async () => {
    const { handler } = setupHandler();
    const ownerRes = await invokePanel(handler, OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/n1/bot-functions`);
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.body?.ok).toBe(true);
    expect(Array.isArray(ownerRes.body?.data) || typeof ownerRes.body?.data === "object").toBe(true);

    const memberRes = await invokePanel(handler, MEMBER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/n1/bot-functions`);
    expect(memberRes.status).toBe(403);
  });

  it("GET /n1/bots/:botId/memory-buckets returns 200 honest personalMemoryModelSupported=false via full handler", async () => {
    const { handler, engine } = setupHandler();
    const bot = engine.createBot({ name: "集成测试伙伴" }, "owner");
    if (!bot.ok) throw new Error(bot.message);
    const botId = bot.data.botId;
    const res = await invokePanel(handler, OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/n1/bots/${botId}/memory-buckets`);
    expect(res.status).toBe(200);
    expect(res.body?.data?.personalMemoryModelSupported).toBe(false);
    expect(Array.isArray(res.body?.data?.projectShared)).toBe(true);
    expect(res.body?.data?.projectPersonal === undefined || (Array.isArray(res.body.data.projectPersonal) && res.body.data.projectPersonal.every((b: any) => Array.isArray(b.items) && b.items.length === 0))).toBe(true);
  });

  it("import creates unpublished draft and publish without confirmed=true is rejected via full handler", async () => {
    const { handler } = setupHandler();
    const imp = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/n1/bot-functions/import`, {
      text: skillText("给出对比度检查结论", "集成封面检查"),
      content: skillText("给出对比度检查结论", "集成封面检查"),
    });
    expect(imp.status).toBe(200);
    const d = imp.body?.data ?? {};
    const functionId = d.functionId ?? d.detail?.functionId;
    const revision = d.revision ?? d.revisionNo ?? d.detail?.revision;
    expect(typeof functionId).toBe("string");
    const stText = JSON.stringify(d);
    expect(stText).not.toContain('"published"');
    expect(revision !== undefined).toBe(true);

    const pub = await invokePanel(handler, OWNER_PEER, "POST", `${DEFAULT_PANEL_API_PREFIX}/n1/bot-functions/${functionId}/publish`, {
      revision, confirmed: false,
    });
    expect(pub.status).toBe(400);
    expect(pub.body?.ok).toBe(false);
  });

  it("unmatched /n1/bot-functions paths still 404 instead of being swallowed", async () => {
    const { handler } = setupHandler();
    const res = await invokePanel(handler, OWNER_PEER, "GET", `${DEFAULT_PANEL_API_PREFIX}/n1/bot-functions/no-such-endpoint`);
    expect(res.status).toBe(404);
  });
});
