// @vitest-environment node
// W4 corpus 复审修复：R6 错误去原文、O7 accepted/rejected 口径、O5 运行时时间严格化、Y3 码点边界。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { CorpusV3Store, normalizeCorpusTimestamp } from '../src/storage/corpus-v3-store.ts';
import { hasLoneSurrogate, sliceCodePoints } from '../src/domain/text-codepoint.ts';
import { normalizeProtocolCorpusSegments } from '../src/host/corpus-tools.ts';

let root: string, storage: SqliteStorage, writer: SqlDatabase;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-ingest-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  writer = openSqlite(storage.corpusV3.hotDbPath);
});
afterAll(() => {
  try { writer?.close(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
const store = () => new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
const seg = (sessionId: string, loc: string, occurredAt: string, text = 'text') => ({
  host: 'dsh', sessionId, loc, role: 'user' as const, occurredAt, text,
});

it('O7 accepted 只算通过校验的段；received === accepted + rejectedCount；坏行错误不含原文标记', () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  const r = store().ingestBatch({
    session: { host: 'dsh', sessionId: 'acc-1' },
    segments: [
      seg('acc-1', 'ok', '2026-01-01T00:00:00Z', 'good'),
      seg('acc-1', 'bad1', marker, 'bad-one'),
      seg('acc-1', 'bad2', '2026-02-30T00:00:00Z', 'bad-two'),
    ],
  });
  expect(r.accepted).toBe(1);
  expect(r.inserted).toBe(1);
  expect(r.rejectedCount).toBe(2);
  expect(r.received).toBe(3);
  expect(r.received).toBe(r.accepted + r.rejectedCount);
  expect(r.errors.length).toBe(2);
  expect(r.errors.every((e) => e.includes('INVALID_OCCURRED_AT'))).toBe(true);
  expect(JSON.stringify(r)).not.toContain(marker);
  expect(r.errors.join('|')).not.toContain('dsh:acc-1');
  expect(Number(writer.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id='acc-1'").get()?.n)).toBe(1);

  const ok = store().ingestBatch({ session: { host: 'dsh', sessionId: 'acc-2' }, segments: [seg('acc-2', 'a', '2026-01-01T00:00:00Z')] });
  expect(ok.received).toBe(1); expect(ok.accepted).toBe(1); expect(ok.rejectedCount).toBe(0);

  const allBad = store().ingestBatch({ session: { host: 'dsh', sessionId: 'acc-3' }, segments: [seg('acc-3', 'a', 'nope')] });
  expect(allBad.accepted).toBe(0); expect(allBad.rejectedCount).toBe(1); expect(allBad.received).toBe(1);
});

it('R6 perSession 按会话分开计数与错误，错误文本只说段号不说 host:session 与原文', () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  const r = store().ingestBatch({ turns: [
    { session: { host: 'dsh', sessionId: 'ps-a' }, segments: [
      seg('ps-a', 'a0', '2026-01-01T00:00:00Z'), seg('ps-a', 'a1', '2026-01-01T00:01:00Z'),
    ] },
    { session: { host: 'dsh', sessionId: 'ps-b' }, segments: [
      seg('ps-b', 'b0', '2026-01-01T00:00:00Z'), seg('ps-b', 'b1', marker), seg('ps-b', 'b2', 'bad-again'),
    ] },
  ] });
  expect(r.perSession?.length).toBe(2);
  const a = r.perSession!.find((s) => s.sessionId === 'ps-a')!;
  const b = r.perSession!.find((s) => s.sessionId === 'ps-b')!;
  expect([a.received, a.accepted, a.rejectedCount, a.errors.length]).toEqual([2, 2, 0, 0]);
  expect([b.received, b.accepted, b.rejectedCount, b.errors.length]).toEqual([3, 1, 2, 2]);
  expect(JSON.stringify(r)).not.toContain(marker);
  expect(a.errors.join(' ')).not.toContain('ps-b');
  expect(b.errors.every((e) => e.includes('INVALID_OCCURRED_AT'))).toBe(true);
});

it('O5 normalizeCorpusTimestamp：无区时间按 UTC 解释，日历越界/非法偏移拒绝，纯日期仍支持', () => {
  expect(normalizeCorpusTimestamp('2026-01-02T00:30:00')).toBe('2026-01-02T00:30:00.000Z');
  expect(normalizeCorpusTimestamp('2026-01-02 00:30:00')).toBe('2026-01-02T00:30:00.000Z');
  expect(normalizeCorpusTimestamp('2026-01-02')).toBe('2026-01-02T00:00:00.000Z');
  expect(normalizeCorpusTimestamp('2026-01-02T00:30:00+08:00')).toBe('2026-01-01T16:30:00.000Z');
  expect(normalizeCorpusTimestamp('2026-01-02T00:30:00+0800')).toBe('2026-01-01T16:30:00.000Z');
  expect(normalizeCorpusTimestamp('2026-02-30T00:00:00Z')).toBeNull();
  expect(normalizeCorpusTimestamp('2026-13-01T00:00:00Z')).toBeNull();
  expect(normalizeCorpusTimestamp('2026-01-01T25:00:00Z')).toBeNull();
  expect(normalizeCorpusTimestamp('2026-01-01T00:00:00+15:00')).toBeNull();
  expect(normalizeCorpusTimestamp('2026-04-31T00:00:00Z')).toBeNull();
  expect(normalizeCorpusTimestamp('2024-02-29T00:00:00Z')).toBe('2024-02-29T00:00:00.000Z');
  const savedTz = process.env.TZ;
  try {
    process.env.TZ = 'America/New_York';
    expect(normalizeCorpusTimestamp('2026-01-02T00:30:00')).toBe('2026-01-02T00:30:00.000Z');
    expect(normalizeCorpusTimestamp('2026-01-02 00:30:00')).toBe('2026-01-02T00:30:00.000Z');
  } finally {
    if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
  }
});

it('R6 corpus-tools 规范化：invalidOccurredAt 只收安全序号+原因码，不带 loc 或原始值', () => {
  const marker = 'MARKER-SECRET-XYZ-999';
  const seen: unknown[] = [];
  const out = normalizeProtocolCorpusSegments(
    [{ loc: 'SECRET-LOC-1', role: 'user', text: 't', occurredAt: marker }],
    { host: 'dsh', sessionId: 'tool-s', defaultSpeakerId: 'x', defaultSourceKind: 'protocol_tool',
      onInvalidOccurredAt: (info) => { seen.push(info); } },
  );
  expect(out).toHaveLength(0);
  expect(JSON.stringify(seen)).not.toContain(marker);
  expect(JSON.stringify(seen)).not.toContain('SECRET-LOC-1');
  expect(seen[0]).toMatchObject({ index: 0, field: 'occurredAt', reasonCode: 'INVALID_OCCURRED_AT' });
});

it('Y3 sliceCodePoints 非零起点不扩预算、不产孤代理；元数据截断不切代理对', () => {
  const text = 'a😀b'; // index: 0 a, 1 high, 2 low, 3 b
  const s = sliceCodePoints(text, 2, 4);
  expect(s).toBe('b');
  expect(s.length).toBeLessThanOrEqual(2);
  expect(hasLoneSurrogate(s)).toBe(false);
  expect(sliceCodePoints(text, 1, 4)).toBe('😀b');
  expect(sliceCodePoints(text, 0, 3)).toBe('a😀');
  expect(sliceCodePoints(text, 0, 4)).toBe('a😀b');
  expect(sliceCodePoints('😀abc', 0, 2)).toBe('😀');
  expect(sliceCodePoints(text, 2, 3)).toBe('');
  expect(sliceCodePoints('ab😀', 2, 4).length).toBeLessThanOrEqual(2);
  expect(hasLoneSurrogate(sliceCodePoints('ab😀', 2, 4))).toBe(false);

  const cut = 'a'.repeat(127) + '😀';
  const r = store().ingestBatch({ session: { host: 'dsh', sessionId: 'meta-emoji' }, segments: [{
    ...seg('meta-emoji', 'm0', '2026-01-01T00:00:00Z'),
    speakerName: cut, toolName: cut, toolStatus: cut,
  }] });
  expect(r.errors).toEqual([]);
  const row = writer.prepare("SELECT speaker_name, tool_name, tool_status FROM corpus_segment WHERE session_id='meta-emoji'").get() as Record<string, unknown>;
  for (const v of Object.values(row)) expect(hasLoneSurrogate(String(v ?? ''))).toBe(false);
});
