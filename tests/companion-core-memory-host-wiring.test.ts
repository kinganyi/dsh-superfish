import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";
import type { DomainResult } from "../src/domain/types.ts";

const OWNER = "owner";
const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const cleanups: Array<() => void> = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try {
      cleanups.pop()!();
    } catch {
      /* best effort */
    }
  }
});

function tempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sf-core-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function okData<T>(result: DomainResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`);
  expect(result.effects).toEqual([]);
  return result.data;
}

interface CapturedCall {
  readonly system: string;
  readonly promptRaw: string;
  readonly prompt: any;
}

function fakeLlm(respond = JSON.stringify({ text: "主机答复。" })) {
  const calls: CapturedCall[] = [];
  const llm = {
    async *stream(args: any) {
      const promptRaw = args.messages[0].content[0].text as string;
      let prompt: any = null;
      try { prompt = JSON.parse(promptRaw); } catch { /* asserted through raw separately */ }
      calls.push({ system: args.system, promptRaw, prompt });
      yield { type: "text-delta", delta: respond };
      yield { type: "finish", reason: { kind: "stop" } };
    },
  };
  return { llm, calls };
}

function hostContext(llm: unknown) {
  const logs: unknown[][] = [];
  const ctx = {
    on(): () => void { return () => {}; },
    get(): unknown { return undefined; },
    logger: {
      info(...args: unknown[]) { logs.push(["info", ...args]); },
      warn(...args: unknown[]) { logs.push(["warn", ...args]); },
      error(...args: unknown[]) { logs.push(["error", ...args]); },
    },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "test", model: "one" }) },
  };
  return { ctx, logs };
}

interface PanelResponse {
  status: number;
  headers: Record<string, string>;
  body: any;
  text: string;
}

async function invokePanel(
  handler: PanelRequestHandler,
  peer: WebServerPeerLike | undefined,
  method: string,
  url: string,
  body?: unknown,
): Promise<PanelResponse> {
  const result: PanelResponse = { status: 0, headers: {}, body: null, text: "" };
  const req = {
    method,
    url,
    headers: {},
    ...(body !== undefined ? { body } : {}),
  } as never;
  const res: any = {
    destroyed: false,
    writeHead(status: number, headers: Record<string, string> = {}) {
      result.status = status;
      result.headers = Object.fromEntries(
        Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
      );
      return this;
    },
    setHeader(key: string, value: unknown) {
      result.headers[key.toLowerCase()] = String(value);
    },
    end(payload: unknown) {
      result.text = typeof payload === "string" ? payload : String(payload ?? "");
      try { result.body = JSON.parse(result.text); } catch { result.body = null; }
      return this;
    },
    on() { return this; },
    once() { return this; },
    off() { return this; },
  };
  await handler(req, res, peer);
  return result;
}

function stableFrom(system: string): Record<string, any> {
  const cut = system.indexOf("\n\n");
  expect(cut).toBeGreaterThan(0);
  return JSON.parse(system.slice(0, cut)) as Record<string, any>;
}

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "host-core-memory-test-window",
    },
    attempt: true,
  };
}

function countInDb(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

describe("Host opt-in wiring — CompanionCoreMemoryStore exists only with enabled Context V2", () => {
  it("HC01: default config (no companion-v2.json) creates no core-memory store or binding; /companion/ask keeps the legacy system bytes and works", async () => {
    const dir = tempDir("off");
    const fake = fakeLlm(JSON.stringify({ text: "旧路径回复。" }));
    const host = hostContext(fake.llm);
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionCoreMemory).toBeUndefined();
      expect(handle.companionSelf).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "host-core-off-1", text: "你好",
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.assistant.text).toBe("旧路径回复。");
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.system).toContain("你是 SuperFish 主页助手");
      expect(fake.calls[0]!.system).not.toContain("Context V2 适配层");
      expect(fake.calls[0]!.system).not.toContain("coreMemory");
      await handle.disposeAsync();
      handle = undefined;

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        // v28 schema is loaded by the existing migration runner; no store was constructed.
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_migrations WHERE version=28")).toBe(1);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_core_memory_binding")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_core_memory")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_identity")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("HC02: enabled V2 Host creates the core store over the existing control DB/owner profile and injects live active entries through its contextV2 resolver", async () => {
    const dir = tempDir("on");
    writeFileSync(join(dir, "companion-v2.json"), JSON.stringify(enabledHostConfig()), "utf8");
    const fake = fakeLlm(JSON.stringify({ text: "主机答复。" }));
    const host = hostContext(fake.llm);
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionSelf).toBeDefined();
      expect(handle.companionCoreMemory).toBeDefined();
      const store = handle.companionCoreMemory!;
      const db = new DatabaseSync(join(dir, "control.sqlite"));
      let profileId: string;
      try {
        const profile = db.prepare("SELECT id FROM sf_companion_profile WHERE singleton=1").get() as { id: string };
        profileId = profile.id;
        const binding = db.prepare(
          "SELECT owner_id, bound_at FROM sf_companion_core_memory_binding WHERE singleton=1",
        ).get() as { owner_id: string; bound_at: string } | undefined;
        expect(binding?.owner_id).toBe(OWNER);
        expect(binding?.bound_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
      } finally {
        db.close();
      }
      expect(store.getBinding()).toMatchObject({ ownerId: OWNER, companionId: profileId });

      const active = okData(store.createOwnerEntry({
        text: "主人偏好：每次回复先给结论。",
        category: "preference",
        sourceRefs: ["owner:host-wiring-test"],
      }));
      const ask = (requestId: string, text: string) =>
        invokePanel(handle!.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", { requestId, text });

      const first = await ask("host-core-on-1", "今天先做什么？");
      expect(first.status).toBe(200);
      expect(first.body.ok).toBe(true);
      expect(first.body.data.assistant.text).toBe("主机答复。");
      expect(fake.calls).toHaveLength(1);
      const firstStable = stableFrom(fake.calls[0]!.system);
      expect(firstStable.coreMemory).toEqual([{ id: active.id, version: 1, text: active.text }]);
      expect(fake.calls[0]!.system).toContain("Context V2 适配层");
      expect(fake.calls[0]!.promptRaw).not.toContain(active.text);

      // Companion-proposed memory is not visible until the owner approves it through the same store.
      const proposal = okData(store.proposeFromCompanion({
        text: "待审：主人早上希望先看项目日报。",
        category: "owner",
      }));
      const second = await ask("host-core-on-2", "明天早上先看什么？");
      expect(second.status).toBe(200);
      expect(fake.calls).toHaveLength(2);
      expect(stableFrom(fake.calls[1]!.system).coreMemory).toEqual([
        { id: active.id, version: 1, text: active.text },
      ]);
      expect(fake.calls[1]!.system).not.toContain(proposal.text);
      expect(fake.calls[1]!.promptRaw).not.toContain(proposal.text);

      const approved = okData(store.approveProposal(proposal.id));
      expect(approved).toMatchObject({ status: "active", version: 2, approvedBy: OWNER });
      const third = await ask("host-core-on-3", "明天早上先看什么？");
      expect(third.status).toBe(200);
      expect(fake.calls).toHaveLength(3);
      // category ASC: owner proposal first, preference owner-created entry second.
      expect(stableFrom(fake.calls[2]!.system).coreMemory).toEqual([
        { id: proposal.id, version: 2, text: proposal.text },
        { id: active.id, version: 1, text: active.text },
      ]);
      expect(fake.calls[2]!.promptRaw).not.toContain(proposal.text);
      expect(fake.calls[2]!.promptRaw).not.toContain(active.text);

      okData(store.retireOwnerEntry(active.id, { reason: "主人调整偏好" }));
      const fourth = await ask("host-core-on-4", "现在按哪条偏好？");
      expect(fourth.status).toBe(200);
      expect(fake.calls).toHaveLength(4);
      expect(stableFrom(fake.calls[3]!.system).coreMemory).toEqual([
        { id: proposal.id, version: 2, text: proposal.text },
      ]);
      expect(fake.calls[3]!.system).not.toContain(active.text);
      expect(fake.calls[3]!.promptRaw).not.toContain(proposal.text);

      await handle.disposeAsync();
      handle = undefined;
      const after = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(after, "SELECT COUNT(*) AS n FROM sf_companion_core_memory_binding")).toBe(1);
        expect(countInDb(after, "SELECT COUNT(*) AS n FROM sf_companion_core_memory")).toBe(2);
      } finally {
        after.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  }, 30_000);
});
