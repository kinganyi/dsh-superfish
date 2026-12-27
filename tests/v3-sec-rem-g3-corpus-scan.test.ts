// @vitest-environment node
/** G3 O8: grouped search candidate scan budget — explicit refusal instead of a partial hitCount. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SqliteStorage } from "../src/storage/sqlite-storage.ts";
import { openSqlite } from "../src/storage/sqlite-engine.ts";
import { CorpusV3Store, CorpusSearchScanLimitError, searchCascadePage } from "../src/storage/corpus-v3-store.ts";
import { SuperfishEngine } from "../src/domain/engine.ts";
import { N1KnowledgeService } from "../src/app/knowledge/n1-knowledge-service.ts";
import { CorpusReads } from "../src/app/knowledge/corpus-reads.ts";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } } });

function makeWorld() {
  const root = mkdtempSync(join(tmpdir(), "sf-rem-scan-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const engine = new SuperfishEngine(storage);
  const service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb });
  const writer = openSqlite(storage.corpusV3.hotDbPath);
  cleanups.push(() => writer.close());
  const corpus = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
  return { storage, engine, service, writer, corpus };
}

it("O8：候选扫描超过预算立即报错，不返回截断的 hitCount；预算内 hitCount 仍完整", async () => {
  const w = makeWorld();
  const n = 30;
  const r = w.corpus.ingestBatch({ session: { host: "dsh", sessionId: "long", title: "长会话" },
    segments: Array.from({ length: n }, (_, i) => ({ host: "dsh", sessionId: "long", loc: `line:${i}`,
      occurredAt: "2026-05-15T11:00:00.000Z", role: "user", recordKind: "dialogue", text: `扫描预算 第${i}段` })) });
  expect(r.errors).toEqual([]);

  const reads = new CorpusReads(w.engine, w.storage.controlDb, { corpusDb: w.storage.corpusDb });
  await expect(reads.one("hot", db => searchCascadePage(db, "hot", {}, "扫描预算", null, 2, { maxScan: 5 })))
    .rejects.toBeInstanceOf(CorpusSearchScanLimitError);
  const page = await reads.one("hot", db => searchCascadePage(db, "hot", {}, "扫描预算", null, 2));
  expect(page[0]?.hitCount).toBe(n);

  await expect(w.service.searchCorpus({ q: "扫描预算", searchScanLimit: 5 } as never))
    .rejects.toMatchObject({ code: "CORPUS_SEARCH_SCAN_LIMIT", status: 422 });
  const ok = await w.service.searchCorpus({ q: "扫描预算" });
  expect(ok.items[0]?.hitCount).toBe(n);
});
