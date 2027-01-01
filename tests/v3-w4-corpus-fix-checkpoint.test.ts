// @vitest-environment node
// W4 corpus 复审修复 O7：有未落库拒绝行时，来源断点 lastSeqSeen/lastLineSeen 不得越过坏行。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { CorpusV3Store } from '../src/storage/corpus-v3-store.ts';
import { CorpusBackfillScheduler } from '../src/app/corpus-backfill-scheduler.ts';

let root: string, storage: SqliteStorage, writer: SqlDatabase;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-checkpoint-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  writer = openSqlite(storage.corpusV3.hotDbPath);
});
afterAll(() => {
  try { writer?.close(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const store = () => new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
const s = (loc: string, occurredAt: string) => ({ host: 'dsh', sessionId: 'ck-s', loc, role: 'user' as const, occurredAt, text: `t-${loc}` });
const src = (seq: number) => ({ path: 'D:\\corpus\\ck.jsonl', format: 'jsonl', bytesTotal: 100, mtimeNs: 1, eventsSeen: 1, status: 'ok', sourceKey: 'ck', lastSeqSeen: seq, lastLineSeen: seq });

it('O7 存储层：混合批 rejectedCount>0 时 corpus_source 断点保持旧值，回放好行靠去重不重复插入', () => {
  const first = store().ingestBatch({ session: { host: 'dsh', sessionId: 'ck-s' }, segments: [s('l0', '2026-01-01T00:00:00Z')], source: src(5) });
  expect(first.errors).toEqual([]);
  let row = writer.prepare("SELECT last_seq_seen, last_line_seen FROM corpus_source WHERE session_id='ck-s'").get() as Record<string, unknown>;
  expect(Number(row.last_seq_seen)).toBe(5); expect(Number(row.last_line_seen)).toBe(5);

  const mixed = store().ingestBatch({ session: { host: 'dsh', sessionId: 'ck-s' }, segments: [s('l1', '2026-01-01T00:01:00Z'), s('l2', 'BAD-MARKER-999')], source: src(10) });
  expect(mixed.accepted).toBe(1); expect(mixed.rejectedCount).toBe(1);
  row = writer.prepare("SELECT last_seq_seen, last_line_seen FROM corpus_source WHERE session_id='ck-s'").get() as Record<string, unknown>;
  expect(Number(row.last_seq_seen)).toBe(5); expect(Number(row.last_line_seen)).toBe(5);

  // 下一轮重放同一区间：好行 l1 幂等去重，不重复 insert（行数不涨）。
  const before = Number(writer.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id='ck-s'").get()?.n);
  const replay = store().ingestBatch({ session: { host: 'dsh', sessionId: 'ck-s' }, segments: [s('l1', '2026-01-01T00:01:00Z')], source: src(10) });
  expect(replay.deduplicated).toBe(1); expect(replay.accepted).toBe(1);
  expect(Number(writer.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id='ck-s'").get()?.n)).toBe(before);
  row = writer.prepare("SELECT last_seq_seen, last_line_seen FROM corpus_source WHERE session_id='ck-s'").get() as Record<string, unknown>;
  expect(Number(row.last_seq_seen)).toBe(10); expect(Number(row.last_line_seen)).toBe(10);
});

it('O7 调度器内存断点：emitBatch 返回 rejectedCount>0 时 getWatermark 不前进', async () => {
  const wm = {
    host: 'dsh', sessionId: 'ck-s2', path: 'D:\\corpus\\ck2.jsonl', format: 'jsonl', bytesTotal: 0,
    mtimeNs: '0', eventsSeen: 1, segmentsKept: 1, status: 'ok', sourceKey: 'ck2', lastSeqSeen: 5,
    lastLineSeen: 5, lastStepIdx: null, revisionToken: '', degradedReason: '', firstIngestedAt: '', lastIngestedAt: '',
  };
  const seen: Array<number | null> = [];
  const adapter = {
    id: 'dsh' as const, displayName: 'x', channelKind: 'host_native' as const,
    detectPaths: () => ['D:\\corpus\\ck2.jsonl'],
    scanIncremental: async (ctx: any) => {
      seen.push(ctx.getWatermark('dsh', 'ck-s2')?.lastSeqSeen ?? null);
      await ctx.emitBatch({
        session: { host: 'dsh', sessionId: 'ck-s2' },
        segments: [{ host: 'dsh', sessionId: 'ck-s2', loc: 'a', role: 'user', occurredAt: '2026-01-01T00:00:00Z', text: 'x' }],
        source: { ...src(10), path: 'D:\\corpus\\ck2.jsonl' },
      }, 'backfill');
      seen.push(ctx.getWatermark('dsh', 'ck-s2')?.lastSeqSeen ?? null);
      return { adapterId: 'dsh', filesScanned: 1, filesSkipped: 0, sessionsTouched: 1, segmentsEmitted: 1, degradedCount: 0, warnings: [], aborted: false };
    },
  };
  const sched = new CorpusBackfillScheduler({
    adapters: [adapter as never],
    resolveProjectIdByCwd: () => null,
    isAnalystSession: () => false,
    isTombstoned: () => false,
    listWatermarks: () => [wm],
    emitBatch: async () => ({ accepted: 1, inserted: 1, updated: 0, deduplicated: 0, redactedSegments: 0, tombstonedSkipped: 0, sessionsUpserted: 1, errors: ['INVALID_OCCURRED_AT: segment #1 in turn #0 has invalid occurredAt format'], received: 2, rejectedCount: 1, perSession: [] }),
  }, { batchYieldMs: 0 });
  await sched.triggerBackfillNow(undefined, { runKind: 'manual' });
  expect(seen[0]).toBe(5);
  expect(seen[1]).toBe(5); // 不前进：依然 5 而不是 10
  sched.dispose();
});
