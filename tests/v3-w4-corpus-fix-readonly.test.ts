// @vitest-environment node
// W4 corpus 复审修复 O4：读旧封存冷卷必须 100% 只读（绝不再原地迁移），并按旧 schema 兼容查询。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { loadMigrations } from '../src/storage/migrator.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';

let root: string;
let storage: SqliteStorage;
let engine: SuperfishEngine;
let service: N1KnowledgeService;
let writer: SqlDatabase;
let archivePath: string;
let volumeId: string;

const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-readonly-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  service = new N1KnowledgeService(engine, storage.controlDb, { corpusDb: storage.corpusDb });
  writer = openSqlite(storage.corpusV3.hotDbPath);

  const archiveDir = join(storage.corpusV3.corpusRoot, 'corpus-archive');
  mkdirSync(archiveDir, { recursive: true });
  archivePath = join(archiveDir, 'legacy-v5.sqlite');
  volumeId = 'legacy-vol-1';

  const db = openSqlite(archivePath);
  for (const m of loadMigrations('corpus').filter((x) => x.version <= 5)) {
    db.exec(m.sql);
    db.prepare('INSERT INTO corpus_migrations (version, name, checksum, applied_at) VALUES (?,?,?,?)')
      .run(m.version, m.name, m.checksum, '2026-01-01T00:00:00.000Z');
  }
  db.exec('PRAGMA user_version = 5');
  db.prepare(`INSERT INTO corpus_session (host, session_id, sid8, workspace, project, project_source, origin,
    delegation_depth, conversation_type, segments, shadowed, started_at, last_event_at, privacy_tier, is_analyst, tool_stats_json)
    VALUES ('dsh','legacy-a','legacy-a','','','','main',0,'unknown',1,0,'2026-01-01T23:30:00.000Z','2026-01-01T23:30:00.000Z','owner_private',0,'{}')`).run();
  db.prepare(`INSERT INTO corpus_session (host, session_id, sid8, workspace, project, project_source, origin,
    delegation_depth, conversation_type, segments, shadowed, started_at, last_event_at, privacy_tier, is_analyst, tool_stats_json)
    VALUES ('dsh','legacy-b','legacy-b','','','','main',0,'unknown',1,0,'2026-01-02T00:30:00+08:00','2026-01-02T00:30:00+08:00','owner_private',0,'{}')`).run();
  db.prepare(`INSERT INTO corpus_segment (host, session_id, loc, part, role, occurred_at, text, chars,
    redacted_count, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens)
    VALUES ('dsh','legacy-a','line:0',0,'user','2026-01-01T23:30:00.000Z','legacy a text',12,0,'x','y',0,12,'utf8_bytes',0,'2026-01-01T00:00:00.000Z','')`).run();
  db.prepare(`INSERT INTO corpus_segment (host, session_id, loc, part, role, occurred_at, text, chars,
    redacted_count, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens)
    VALUES ('dsh','legacy-b','line:0',0,'user','2026-01-02T00:30:00+08:00','legacy b text',12,0,'x','y',0,12,'utf8_bytes',0,'2026-01-01T00:00:00.000Z','')`).run();
  db.exec('PRAGMA journal_mode = DELETE');
  db.close();

  const size = statSync(archivePath).size;
  writer.prepare(`INSERT INTO corpus_volumes
    (volume_id, label, file_name, status, min_occurred_at, max_occurred_at, session_count, segment_count,
     size_bytes, sha256, sealed_at, checked_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(volumeId, '旧封存卷', 'legacy-v5.sqlite', 'sealed', null, null, 2, 2, size, sha(archivePath),
      '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
}, 60000);

afterAll(() => {
  try { writer?.close(); } catch { /* ignore */ }
  try { storage?.close(); } catch { /* ignore */ }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

it('O4 读取旧封存卷：字节 sha256 不变、user_version 仍 5、无 -wal/-shm 残留，返回降级标记', async () => {
  const beforeHash = sha(archivePath);
  const beforeSize = statSync(archivePath).size;
  const beforeFiles = readdirSync(join(storage.corpusV3.corpusRoot, 'corpus-archive')).sort();

  const page = await service.listCorpusSessions({ includeCold: true });
  expect(page.degradedLegacySchema).toBe(true);
  // 旧卷未规范化的时间必须按 UTC 归一后比对：legacy-b 的 00:30+08:00 = 16:30Z，
  // 正确顺序是 legacy-a(23:30Z) 在前 legacy-b(16:30Z) 在后（裸文本会把 b 排前）。
  expect(page.items.map((x) => x.sessionId)).toEqual(['legacy-a', 'legacy-b']);
  expect(page.items[0]!.lastEventAt).toBe('2026-01-01T23:30:00.000Z');
  expect(page.items[1]!.lastEventAt).toBe('2026-01-01T16:30:00.000Z');

  const window = await service.listCorpusSessions({
    includeCold: true, from: '2026-01-01T16:00:00.000Z', to: '2026-01-01T17:00:00.000Z',
  });
  expect(window.items.map((x) => x.sessionId)).toEqual(['legacy-b']);

  const facets = await service.getCorpusFacets({ includeCold: true });
  expect(facets.volumes.some((v) => v.volumeId === volumeId)).toBe(true);
  expect(facets.degradedLegacySchema).toBe(true);

  const afterHash = sha(archivePath);
  expect(afterHash).toBe(beforeHash);
  expect(statSync(archivePath).size).toBe(beforeSize);
  expect(existsSync(`${archivePath}-wal`)).toBe(false);
  expect(existsSync(`${archivePath}-shm`)).toBe(false);
  expect(readdirSync(join(storage.corpusV3.corpusRoot, 'corpus-archive')).sort()).toEqual(beforeFiles);

  const check = openSqlite(archivePath, { readOnly: true });
  try {
    expect(Number(check.prepare('PRAGMA user_version').get()?.user_version)).toBe(5);
    expect(String(check.prepare('PRAGMA journal_mode').get()?.journal_mode)).toBe('delete');
    const cols = check.prepare("PRAGMA table_info('corpus_segment')").all().map((r) => String(r.name));
    expect(cols).not.toContain('source_truncated');
  } finally { check.close(); }
});

it('O4 旧卷详情/窗口同样只读且带 degradedLegacySchema', async () => {
  const ro = openSqlite(archivePath, { readOnly: true });
  let segId = 0;
  try { segId = Number(ro.prepare("SELECT id FROM corpus_segment WHERE session_id='legacy-b'").get()?.id); } finally { ro.close(); }
  const beforeHash = sha(archivePath);

  const detail = await service.getCorpusSegment({ segmentId: segId, volumeId });
  expect(detail.text).toBe('legacy b text');
  expect(detail.degradedLegacySchema).toBe(true);

  const tx = await service.getCorpusTranscript({ host: 'dsh', sessionId: 'legacy-b', volumeId, limit: 10 });
  expect(tx.segments.length).toBe(1);
  expect(tx.degradedLegacySchema).toBe(true);
  expect(sha(archivePath)).toBe(beforeHash);
});
