// @vitest-environment node
// W4 corpus 复审修复 R6：同一微批内不同调用方的回执必须严格隔离（计数与错误都只属于自己）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { CorpusIngestClient } from '../src/app/corpus-ingest-client.ts';

let root: string, storage: SqliteStorage, client: CorpusIngestClient;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-micro-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  client = new CorpusIngestClient({ corpusRoot: storage.corpusV3.corpusRoot, preferDirect: true, liveBatchSize: 100 });
  await client.whenReady();
});
afterAll(async () => {
  try { await client?.dispose(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it('R6 commitMicroBatch：A 看不到 B 的 errors/计数；B 看不到原文标记', async () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  const good = (sessionId: string, i: number) => ({
    host: 'dsh', sessionId, loc: `g:${i}`, role: 'user' as const, occurredAt: '2026-01-01T00:00:00Z', text: `good ${i}`,
  });
  const pA = client.enqueueLive({ session: { host: 'dsh', sessionId: 'mb-a' },
    segments: [good('mb-a', 0), good('mb-a', 1)] });
  const pB = client.enqueueLive({ session: { host: 'dsh', sessionId: 'mb-b' },
    segments: [good('mb-b', 0), { ...good('mb-b', 1), occurredAt: marker }, { ...good('mb-b', 2), occurredAt: 'not-a-time' }] });
  await client.flushNow();
  const [a, b] = await Promise.all([pA, pB]);

  expect(a.errors).toEqual([]);
  expect(a.rejectedCount).toBe(0);
  expect([a.accepted, a.inserted, a.deduplicated]).toEqual([2, 2, 0]);
  expect(JSON.stringify(a)).not.toContain(marker);
  expect(JSON.stringify(a)).not.toContain('mb-b');

  expect(b.accepted).toBe(1);
  expect(b.rejectedCount).toBe(2);
  expect(b.received).toBe(3);
  expect(b.errors.length).toBe(2);
  expect(b.errors.every((e) => e.includes('INVALID_OCCURRED_AT'))).toBe(true);
  expect(JSON.stringify(b)).not.toContain(marker);
  expect(JSON.stringify(b)).not.toContain('mb-a');
});

it('R6 无 perSession 的旧 worker 兜底：多 item 时不把聚合 errors 群发', async () => {
  const anyClient = client as unknown as { sendRequest: (...args: unknown[]) => Promise<unknown> };
  const original = anyClient.sendRequest.bind(client);
  anyClient.sendRequest = async () => ({
    accepted: 9, inserted: 9, updated: 0, deduplicated: 0, redactedSegments: 0, tombstonedSkipped: 0,
    sessionsUpserted: 9, errors: ['LEAK-FROM-ANOTHER-CALLER'],
  });
  try {
    const pA = client.enqueueLive({ session: { host: 'dsh', sessionId: 'mb-c' },
      segments: [{ host: 'dsh', sessionId: 'mb-c', loc: 'x', role: 'user', occurredAt: '2026-01-01T00:00:00Z', text: 'x' }] });
    const pB = client.enqueueLive({ session: { host: 'dsh', sessionId: 'mb-d' },
      segments: [{ host: 'dsh', sessionId: 'mb-d', loc: 'y', role: 'user', occurredAt: '2026-01-01T00:00:00Z', text: 'y' }] });
    await client.flushNow();
    const [a, b] = await Promise.all([pA, pB]);
    for (const r of [a, b]) {
      expect(JSON.stringify(r)).not.toContain('LEAK-FROM-ANOTHER-CALLER');
      expect(r.accepted).toBe(0);
    }
  } finally {
    anyClient.sendRequest = original;
  }
});
