// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { CorpusV3Store } from '../src/storage/corpus-v3-store.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';
import { hasLoneSurrogate, sliceCodePoints, truncateCodePoints } from '../src/domain/text-codepoint.ts';
import type { N1CorpusSegment } from '../src/shared/stage-n1-contracts.ts';

type SegView = N1CorpusSegment & { sourceTruncated: boolean | null; sourceOriginalChars: number | null; previewTruncated: boolean };

let root: string, storage: SqliteStorage, engine: SuperfishEngine, writer: SqlDatabase, service: N1KnowledgeService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w3-y2-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb });
  writer = openSqlite(storage.corpusV3.hotDbPath);
});
afterAll(() => {
  try { writer?.close(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const store = () => new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
function insert(sessionId: string, text: string, recordKind: 'dialogue' | 'tool_summary' = 'dialogue') {
  const r = store().ingestBatch({ session: { host: 'dsh', sessionId, title: sessionId },
    segments: [{ host: 'dsh', sessionId, loc: 'line:0', occurredAt: '2026-05-15T11:00:00.000Z', role: 'user',
      recordKind, text }] });
  expect(r.errors).toEqual([]);
  return Number(writer.prepare('SELECT id FROM corpus_segment WHERE session_id=? ORDER BY id DESC LIMIT 1').get(sessionId)?.id);
}

it('G3-Y2 入库超长截断如实落库并由详情返回 sourceTruncated/sourceOriginalChars，文本无孤代理', async () => {
  const big = '😀'.repeat(100001); // 200,002 UTF-16 code units, 100,001 code points
  const id = insert('trunc-big', big);
  const row = writer.prepare('SELECT length(text) AS n, chars, source_truncated, source_original_chars FROM corpus_segment WHERE id=?').get(id) as Record<string, unknown>;
  expect(Number(row.source_truncated)).toBe(1);
  expect(Number(row.source_original_chars)).toBe(200002);
  expect(Number(row.n)).toBeLessThanOrEqual(200000);
  expect(Number(row.chars)).toBe(200000);
  const detail = (await service.getCorpusSegment({ segmentId: id })) as SegView;
  expect(detail.sourceTruncated).toBe(true);
  expect(detail.sourceOriginalChars).toBe(200002);
  expect(detail.truncated).toBe(false);
  expect(detail.previewTruncated).toBe(false);
  expect(hasLoneSurrogate(detail.text)).toBe(false);
  expect(detail.text.length).toBe(200000);
});

it('G3-Y2 窗口第 12000 码元落在 surrogate pair 中间：按码点安全切分，不出现孤代理', async () => {
  const edge = '海'.repeat(11999) + '😀' + 'b'.repeat(10);
  expect(edge.length).toBe(12011);
  const id = insert('trunc-edge', edge);
  const page = await service.getCorpusTranscript({ host: 'dsh', sessionId: 'trunc-edge', limit: 10 });
  const seg = page.segments.find(s => s.id === id) as SegView;
  expect(seg.truncated).toBe(true);
  expect(seg.previewTruncated).toBe(true);
  expect(seg.text.length).toBeLessThanOrEqual(12000);
  expect(hasLoneSurrogate(seg.text)).toBe(false);
  expect(seg.text.length).toBe(11999);
  expect(sliceCodePoints(edge, 0, 12000).length).toBe(11999);
  expect(hasLoneSurrogate(sliceCodePoints(edge, 0, 12000))).toBe(false);
  expect(truncateCodePoints(edge, 12000)).toBe(sliceCodePoints(edge, 0, 12000));
  const rare = '𝄞'.repeat(3);
  expect(hasLoneSurrogate(truncateCodePoints(rare, 3))).toBe(false);
  expect(truncateCodePoints(rare, 3).length).toBe(2);
});

it('G3-Y2 历史老行（NULL）如实为 unknown，不批量编造 false；新行非截断为 false', async () => {
  const normalId = insert('trunc-normal', '普通文本');
  const normal = (await service.getCorpusSegment({ segmentId: normalId })) as SegView;
  expect(normal.sourceTruncated).toBe(false);
  expect(normal.sourceOriginalChars).toBe(4);

  writer.prepare('UPDATE corpus_segment SET source_truncated=NULL, source_original_chars=NULL WHERE id=?').run(normalId);
  const legacy = (await service.getCorpusSegment({ segmentId: normalId })) as SegView;
  expect(legacy.sourceTruncated).toBeNull();
  expect(legacy.sourceOriginalChars).toBeNull();
});

it('G3-Y2 工具摘要标为 plain_text_summary，不冒充可解析完整 JSON', async () => {
  const text = '[tool:shell] status=ok | result={"a":1';
  const id = insert('trunc-tool', text, 'tool_summary');
  const detail = (await service.getCorpusSegment({ segmentId: id })) as SegView & { textFormat?: string };
  expect(detail.textFormat).toBe('plain_text_summary');
  expect(detail.text).toBe(text);
});

it('G3-Y2 冷卷滚动原样带走 source_truncated/source_original_chars', async () => {
  const rolled = store().rollColdVolume(undefined, { force: true, nowIso: '2026-05-16T00:00:00.000Z' });
  expect(rolled.rolled).toBe(true);
  const vol = rolled.volume!;
  const cdb = openSqlite(vol.absPath, { readOnly: true });
  let bigId = 0;
  try {
    const row = cdb.prepare("SELECT source_truncated, source_original_chars FROM corpus_segment WHERE session_id='trunc-big'").get() as Record<string, unknown>;
    expect(Number(row.source_truncated)).toBe(1);
    expect(Number(row.source_original_chars)).toBe(200002);
    bigId = Number(cdb.prepare("SELECT id FROM corpus_segment WHERE session_id='trunc-big'").get()?.id);
  } finally { cdb.close(); }
  const detail = (await service.getCorpusSegment({ segmentId: bigId, volumeId: vol.volumeId })) as SegView;
  expect(detail.sourceTruncated).toBe(true);
});
