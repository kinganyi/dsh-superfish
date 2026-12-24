/**
 * P0-08 O4（盲审橙 O4）语料出口第二道闸：
 * 用临时 SQLite 库直接插入一条模拟历史未脱敏（测试密钥 + 手机号）的 corpus_segment，
 * 验证所有出口（superfish_search_corpus / engine.searchFederated / searchCorpusCascade /
 * readCorpusSegmentWithContext / pullNextAnalysisBatch / analysis-runner prompt）都不含明文密钥、
 * 手机号被 pii:'mask' 掩码。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildCorpusToolDefinitions } from "../src/host/corpus-tools.ts";
import { AnalysisRunner } from "../src/app/analysis-runner.ts";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length > 0) cleanup.pop()!();
});

const RAW_KEY = "sk-" + "A".repeat(24);
const RAW_PHONE = "13812345678";
const QUERY_TOKEN = "zqexitkey";
const RAW_TEXT = `历史遗留未脱敏段 ${QUERY_TOKEN} key=${RAW_KEY} 联系电话 ${RAW_PHONE} 请回电`;

function sha256Hex(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

function seedEnv() {
  const dir = mkdtempSync(join(tmpdir(), "sf-v3-wp2-corpus-exit-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const bot = engine.createBot({ name: "O4 语料出口测试 BOT" }, "owner");
  if (!bot.ok) throw new Error(bot.message);
  const now = new Date().toISOString();
  // SqliteStorage opens the corpus DB read-only for readers; seed through a short-lived RW handle.
  const cdb = openSqlite(join(dir, "corpus.sqlite"));
  cleanup.push(() => cdb.close());
  cdb.prepare(
    `INSERT INTO corpus_session (host, session_id, sid8, title, origin, delegation_depth, privacy_tier)
     VALUES ('dsh', 'o4-exit-session', 'o4-exit', 'O4 语料出口会话', 'main', 0, 'project_shared')`,
  ).run();
  cdb.prepare(
    `INSERT INTO corpus_segment
     (host, session_id, loc, part, role, occurred_at, text, chars, raw_sha256, stored_sha256,
      byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens, record_kind)
     VALUES ('dsh', 'o4-exit-session', 'loc-1', 0, 'assistant', ?, ?, ?, ?, ?, 0, ?, 'utf8', 0, ?, ?, 'dialogue')`,
  ).run(now, RAW_TEXT, RAW_TEXT.length, sha256Hex(RAW_TEXT), sha256Hex(RAW_TEXT), Buffer.byteLength(RAW_TEXT, "utf8"), now, QUERY_TOKEN + " 历史遗留 未脱敏");
  const row = cdb.prepare("SELECT id FROM corpus_segment WHERE session_id = 'o4-exit-session' AND loc = 'loc-1'").get();
  return { dir, storage, engine, botId: bot.data.botId, segId: Number(row?.id) };
}

function assertNoLeak(serial: string): void {
  expect(serial.includes(RAW_KEY)).toBe(false);
  expect(serial.includes(RAW_PHONE)).toBe(false);
}

describe("P0-08 O4 语料出口第二道闸", () => {
  it("superfish_search_corpus 工具返回的 hit.snippet 无明文密钥且手机号被掩码", async () => {
    const env = seedEnv();
    const tool = buildCorpusToolDefinitions({ engine: env.engine })
      .find((d) => d.name === "superfish_search_corpus");
    expect(tool).toBeTruthy();
    const res = await tool!.execute({ query: QUERY_TOKEN, botId: env.botId });
    expect(res.ok).toBe(true);
    const serial = JSON.stringify(res);
    assertNoLeak(serial);
    expect(serial).toContain("138****5678");
    expect(serial).toContain("已脱敏");
  });

  it("engine.searchFederated / searchCorpusCascade / readCorpusSegmentWithContext 返回视图脱敏", () => {
    const env = seedEnv();
    const fed = env.engine.searchFederated({ query: QUERY_TOKEN, caller: "human", includeCorpus: true, limit: 20 });
    expect(fed.ok).toBe(true);
    if (fed.ok) {
      const corpusHits = fed.data.hits.filter((h) => h.source === "corpus");
      expect(corpusHits.length).toBeGreaterThan(0);
      assertNoLeak(JSON.stringify(corpusHits));
      expect(JSON.stringify(corpusHits)).toContain("138****5678");
    }
    const casc = env.engine.searchCorpusCascade({ query: QUERY_TOKEN, limit: 20, includeHot: true });
    expect(casc.ok).toBe(true);
    if (casc.ok) {
      expect(casc.data.hits.length).toBeGreaterThan(0);
      assertNoLeak(JSON.stringify(casc.data.hits));
      expect(casc.data.hits[0]!.text).toContain("已脱敏");
    }
    const ctx = env.engine.readCorpusSegmentWithContext(env.segId);
    expect(ctx.ok).toBe(true);
    if (ctx.ok) {
      assertNoLeak(JSON.stringify(ctx.data));
      expect(ctx.data.segment.text).toContain("138****5678");
    }
  });

  it("pullNextAnalysisBatch 的 corpus_triage / corpus_distill 批次 items 已脱敏", () => {
    const env = seedEnv();
    const triage = env.engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 10 });
    expect(triage.ok).toBe(true);
    if (triage.ok) {
      expect(triage.data.items.length).toBeGreaterThan(0);
      assertNoLeak(JSON.stringify(triage.data.items));
      expect(String(triage.data.items[0]!.excerpt)).toContain("138****5678");
    }
    const env2 = seedEnv();
    const triagePull = env2.engine.pullNextAnalysisBatch({ groupKind: "corpus_triage", batchSize: 10 });
    expect(triagePull.ok).toBe(true);
    if (!triagePull.ok) return;
    env2.storage.controlDb.prepare("UPDATE sf_analysis_batch_items SET status = 'done' WHERE segment_id = ?").run(env2.segId);
    const now = new Date().toISOString();
    env2.storage.controlDb
      .prepare("INSERT INTO sf_corpus_triage (segment_id, batch_id, verdict, reason, bot_id, triaged_at) VALUES (?, ?, 'high_value', 'o4', 'b', ?)")
      .run(env2.segId, triagePull.data.batch.batchId, now);
    const distill = env2.engine.pullNextAnalysisBatch({ groupKind: "corpus_distill", batchSize: 10 });
    expect(distill.ok).toBe(true);
    if (distill.ok) {
      expect(distill.data.items.length).toBeGreaterThan(0);
      assertNoLeak(JSON.stringify(distill.data.items));
      expect(String(distill.data.items[0]!.text)).toContain("已脱敏");
    }
  });

  it("analysis-runner corpus_triage / corpus_distill buildPrompt 无明文密钥、手机号被掩码", () => {
    const env = seedEnv();
    const runner = new AnalysisRunner({
      engine: env.engine as never,
      llm: null,
      outbox: { flush: async () => undefined } as never,
    });
    const handlers = (runner as unknown as {
      handlers: Map<string, { buildPrompt: (chunk: ReadonlyArray<Record<string, unknown>>, ctx: unknown) => { prompt: string; system: string } }>;
    }).handlers;
    const triage = handlers.get("corpus_triage")!;
    const triagePrompt = triage.buildPrompt(
      [{ segmentId: env.segId, role: "assistant", occurredAt: "2026-01-01T00:00:00.000Z", excerpt: RAW_TEXT }],
      { existingMemories: [] },
    ).prompt;
    assertNoLeak(triagePrompt);
    expect(triagePrompt).toContain("138****5678");
    const distill = handlers.get("corpus_distill")!;
    const distillPrompt = distill.buildPrompt(
      [{ segmentId: env.segId, host: "dsh", sessionId: "o4-exit-session", loc: "loc-1", role: "assistant", occurredAt: "2026-01-01T00:00:00.000Z", triageReason: "o4", text: RAW_TEXT }],
      { existingMemories: [] },
    ).prompt;
    assertNoLeak(distillPrompt);
    expect(distillPrompt).toContain("138****5678");
  });
});
