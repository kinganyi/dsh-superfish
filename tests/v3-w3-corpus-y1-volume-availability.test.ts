// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import {
  CorpusV3Store, clearVolumeAvailabilityCache, corpusVolumeProbeStats, refreshVolumeAvailability,
} from '../src/storage/corpus-v3-store.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';

let root: string;
let storage: SqliteStorage;
let engine: SuperfishEngine;
let writer: SqlDatabase;
let service: N1KnowledgeService;
let coldId: string;
let coldSegId: number;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'sf-w3-y1-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb });
  writer = openSqlite(storage.corpusV3.hotDbPath);
  const store = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot });
  store.ingestBatch({
    session: { host: 'dsh', sessionId: 'cold-target' },
    segments: [{ host: 'dsh', sessionId: 'cold-target', loc: 'line:0', occurredAt: '2026-05-15T11:00:00.000Z',
      role: 'user', recordKind: 'dialogue', text: '冷卷里的目标段' }],
  });
  const rolled = store.rollColdVolume(undefined, { force: true, nowIso: '2026-05-15T12:00:00.000Z' });
  expect(rolled.rolled).toBe(true);
  coldId = rolled.volume!.volumeId;
  coldSegId = Number(writer.prepare("SELECT id FROM corpus_segment WHERE session_id='cold-target'").get());
  if (!Number.isFinite(coldSegId)) {
    const coldDb = openSqlite(rolled.volume!.absPath, { readOnly: true });
    coldSegId = Number(coldDb.prepare("SELECT id FROM corpus_segment WHERE session_id='cold-target'").get()?.id);
    coldDb.close();
  }
  // 再挂 19 个冷卷台账项（文件可见或不可见都行）：修复前每个单卷详情都会把它们全部 stat 一遍。
  for (let i = 0; i < 19; i += 1) {
    const id = `fake-volume-${String(i).padStart(2, '0')}`;
    writer.prepare(`INSERT INTO corpus_volumes
      (volume_id, label, file_name, status, min_occurred_at, max_occurred_at, session_count, segment_count,
       size_bytes, sha256, sealed_at, checked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, id, `${id}.sqlite`, 'sealed', null, null, 0, 0, 0, '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
  }
}, 60000);

afterAll(() => {
  try { writer?.close(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it('G3-Y1 有 20 个冷卷时取 1 个冷段详情只做 ≤1 次同步磁盘探测；缓存命中为 0', async () => {
  clearVolumeAvailabilityCache();
  const before = corpusVolumeProbeStats.syncProbeCalls;
  const detail = await service.getCorpusSegment({ segmentId: coldSegId, volumeId: coldId });
  expect(detail.text).toContain('冷卷里的目标段');
  expect(corpusVolumeProbeStats.syncProbeCalls - before).toBeLessThanOrEqual(1);
  const afterFirst = corpusVolumeProbeStats.syncProbeCalls;
  const second = await service.getCorpusSegment({ segmentId: coldSegId, volumeId: coldId });
  expect(second.id).toBe(detail.id);
  expect(corpusVolumeProbeStats.syncProbeCalls).toBe(afterFirst);
});

it('G3-Y1 目录元数据不做同步全量 stat，可用性由短时共享缓存补充', async () => {
  clearVolumeAvailabilityCache();
  const before = corpusVolumeProbeStats.syncProbeCalls;
  const facets = await service.getCorpusFacets();
  expect(facets.volumes.map(v => v.volumeId)).toContain(coldId);
  expect(corpusVolumeProbeStats.syncProbeCalls - before).toBe(0);
  const cold = facets.volumes.find(v => v.volumeId === coldId) as typeof facets.volumes[number] & { availability?: string };
  expect(cold.availability).toBe('available');
});

it('G3-Y1 可用性缓存过期后单卷重探；缓存说 available 但文件真的没了，open 错误必须透传', async () => {
  clearVolumeAvailabilityCache();
  const volumeFile = join(storage.corpusV3.corpusRoot, 'corpus-archive',
    String(writer.prepare('SELECT file_name FROM corpus_volumes WHERE volume_id=?').get(coldId)?.file_name));
  const backup = `${volumeFile}.bak`;
  const fs = await import('node:fs');
  fs.renameSync(volumeFile, backup);
  try {
    // 第一次探到 unavailable → 404；不是静默返回旧缓存。
    await expect(service.getCorpusSegment({ segmentId: coldSegId, volumeId: coldId })).rejects.toMatchObject({ status: 404 });
    // 放回文件 -> 需要清缓存重新探测（模拟 TTL 过期）。
    fs.renameSync(backup, volumeFile);
    clearVolumeAvailabilityCache();
    const ok = await service.getCorpusSegment({ segmentId: coldSegId, volumeId: coldId });
    expect(ok.id).toBe(coldSegId);
    // 缓存现在说 available；立刻删文件再取 → open 的真实失败必须透传（不能吞成空结果）。
    fs.renameSync(volumeFile, backup);
    await expect(service.getCorpusSegment({ segmentId: coldSegId, volumeId: coldId })).rejects.toThrow();
  } finally {
    if (!fs.existsSync(volumeFile) && fs.existsSync(backup)) fs.renameSync(backup, volumeFile);
    if (fs.existsSync(backup)) fs.rmSync(backup, { force: true });
  }
});

it('G3-Y1 refreshVolumeAvailability 限并发 ≤3 且共享缓存可复用', async () => {
  clearVolumeAvailabilityCache();
  const files = Array.from({ length: 8 }, (_, i) => {
    const path = join(root, `avail-${i}.sqlite`);
    writeFileSync(path, 'x');
    return { volumeId: `avail-${i}`, absPath: path };
  });
  corpusVolumeProbeStats.asyncMaxInFlight = 0;
  const before = corpusVolumeProbeStats.asyncProbeCalls;
  await refreshVolumeAvailability(root, files);
  expect(corpusVolumeProbeStats.asyncProbeCalls - before).toBe(8);
  expect(corpusVolumeProbeStats.asyncMaxInFlight).toBeLessThanOrEqual(3);
  expect(corpusVolumeProbeStats.asyncMaxInFlight).toBeGreaterThan(0);
});
