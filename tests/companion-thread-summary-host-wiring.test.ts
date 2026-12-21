import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PanelRequestHandler } from "../src/host/panel-routes.ts";
import type { WebServerPeerLike } from "../src/host/route-helpers.ts";
import { applyForTest, type SuperfishRuntimeHandle } from "../src/host/index.ts";

const OWNER_PEER: WebServerPeerLike = { id: "human-peer-1", principal: { kind: "owner", id: "human-42" } };
const SUMMARY_MARKER = "HOST_SUMMARY_MARKER";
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
  const dir = mkdtempSync(join(tmpdir(), `sf-summary-host-${tag}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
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
      try { prompt = JSON.parse(promptRaw); } catch { /* asserted separately */ }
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
  const req = { method, url, headers: {}, ...(body !== undefined ? { body } : {}) } as never;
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

function enabledHostConfig(): Record<string, unknown> {
  return {
    enabled: true,
    context: {
      inputWindowTokens: 14_848,
      outputReserveTokens: 1_024,
      safetyMarginTokens: 512,
      toolSchemaReserveTokens: 0,
      stream: false,
      windowSource: "host-summary-test-window",
    },
    attempt: false,
  };
}

function stableFrom(system: string): Record<string, any> {
  const cut = system.indexOf("\n\n");
  expect(cut).toBeGreaterThan(0);
  return JSON.parse(system.slice(0, cut)) as Record<string, any>;
}

function countInDb(db: DatabaseSync, sql: string, ...params: Array<string | number>): number {
  const row = db.prepare(sql).get(...params) as { n: number } | undefined;
  return Number(row?.n ?? 0);
}

describe("Host opt-in wiring — CompanionThreadSummaryStore exists only with enabled Context V2", () => {
  it("TH01: default config (no companion-v2.json) creates no summary store or binding; /companion/ask keeps legacy bytes; v29 is applied", async () => {
    const dir = tempDir("off");
    const fake = fakeLlm(JSON.stringify({ text: "旧路径回复。" }));
    const host = hostContext(fake.llm);
    let handle: SuperfishRuntimeHandle | undefined;
    try {
      handle = applyForTest(host.ctx as never, {
        dataDir: dir, aiWorkerEnabled: false, corpusBackfillOnBoot: false, stationRelayOnBoot: false,
      });
      expect(handle.companionThreadSummaries).toBeUndefined();
      expect(handle.companionSelf).toBeUndefined();
      expect(handle.companionCoreMemory).toBeUndefined();
      const res = await invokePanel(handle.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", {
        requestId: "host-summary-off-1", text: "你好",
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      expect(res.body.data.assistant.text).toBe("旧路径回复。");
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.system).toContain("你是 SuperFish 主页助手");
      expect(fake.calls[0]!.system).not.toContain("Context V2 适配层");
      await handle.disposeAsync();
      handle = undefined;

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_migrations WHERE version=29")).toBe(1);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries")).toBe(0);
        expect(countInDb(db, "SELECT COUNT(*) AS n FROM sf_companion_identity")).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });

  it("TH02: enabled V2 Host creates the summary store over the existing control DB/owner, injects it through contextV2, and a host-recorded summary reaches only the next turn's dynamic prompt", async () => {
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
      expect(handle.companionThreadSummaries).toBeDefined();
      const summaryStore = handle.companionThreadSummaries!;
      expect(summaryStore.getBinding().ownerId).toBe("owner");

      const ask = (body: Record<string, unknown>) =>
        invokePanel(handle!.panelHandler, OWNER_PEER, "POST", "/superfish/api/companion/ask", body);
      const first = await ask({ requestId: "host-summary-on-1", text: "第一问" });
      expect(first.status).toBe(200);
      expect(first.body.ok).toBe(true);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]!.system).toContain("Context V2 适配层");
      expect(fake.calls[0]!.prompt.workContext.threadSummary).toBeUndefined();
      const firstStable = stableFrom(fake.calls[0]!.system);

      const db = new DatabaseSync(join(dir, "control.sqlite"));
      let threadId: string;
      let previousId: string;
      let pointers: Array<{ seq: number; id: string }>;
      try {
        const messageRows = db.prepare(
          "SELECT seq, id, thread_id FROM sf_companion_messages ORDER BY seq ASC",
        ).all() as Array<{ seq: number; id: string; thread_id: string }>;
        expect(messageRows).toHaveLength(2);
        threadId = messageRows[0]!.thread_id;
        previousId = messageRows[1]!.id;
        pointers = messageRows.map((row) => ({ seq: Number(row.seq), id: String(row.id) }));
      } finally {
        db.close();
      }

      const saved = summaryStore.recordGenerated({
        threadId, text: SUMMARY_MARKER + " 主机写入的线程摘要",
        sourceMessageIds: pointers.map((p) => p.id),
        coveredStartSeq: pointers[0]!.seq, coveredEndSeq: pointers[pointers.length - 1]!.seq,
        modelRunId: "mr_host_summary_1",
      });
      expect(saved.ok).toBe(true);
      if (!saved.ok) throw new Error(saved.message);

      const second = await ask({
        requestId: "host-summary-on-2", text: "第二问", threadId, previousId,
      });
      expect(second.status).toBe(200);
      expect(second.body.ok).toBe(true);
      expect(fake.calls).toHaveLength(2);
      const secondCall = fake.calls[1]!;
      expect(secondCall.prompt.workContext.threadSummary).toEqual({
        id: saved.data.id, version: 1,
        coveredRange: `seq:${pointers[0]!.seq}-${pointers[pointers.length - 1]!.seq}`,
        text: SUMMARY_MARKER + " 主机写入的线程摘要",
      });
      expect(secondCall.promptRaw).toContain(SUMMARY_MARKER);
      expect(secondCall.system).not.toContain(SUMMARY_MARKER);
      expect(secondCall.system).toBe(fake.calls[0]!.system);
      expect(stableFrom(secondCall.system)).toEqual(firstStable);

      const check = new DatabaseSync(join(dir, "control.sqlite"));
      try {
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_thread_summary_binding")).toBe(1);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_thread_summaries")).toBe(1);
        // The pre-existing core-memory store binds itself when V2 is enabled; no core entries were written.
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_core_memory_binding")).toBe(1);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_core_memory")).toBe(0);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_records")).toBe(0);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_self_revisions")).toBe(0);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_attempts")).toBe(0);
        expect(countInDb(check, "SELECT COUNT(*) AS n FROM sf_companion_messages")).toBe(4);
      } finally {
        check.close();
      }

      await handle.disposeAsync();
      handle = undefined;
    } finally {
      try { await handle?.disposeAsync(); } catch { /* best effort */ }
    }
  });
});
