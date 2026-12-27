// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { CorpusV3Store, corpusSessionPage, normalizeCorpusTimestamp } from '../src/storage/corpus-v3-store.ts';
import { loadMigrations, ensureMigrations, verifyMigrations } from '../src/storage/migrator.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { N1KnowledgeService } from '../src/app/knowledge/n1-knowledge-service.ts';

let root: string, storage: SqliteStorage, engine: SuperfishEngine, writer: SqlDatabase, service: N1KnowledgeService;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w3-y3-'));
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

function ingestTz(sessionId: string, occurredAt: string) {
  const r = new CorpusV3Store({ db: writer, corpusRoot: storage.corpusV3.corpusRoot }).ingestBatch({
    session: { host: 'dsh', sessionId },
    segments: [{ host: 'dsh', sessionId, loc: 'line:0', occurredAt, role: 'user', text: `时间 ${sessionId}` }],
  });
  return r;
}

it('G3-Y3 写入统一为固定 24 字符 UTC 毫秒 ISO；+08:00 的 00:30 命中 16:00~17:00Z 窗口', async () => {
  expect(Number(writer.prepare('PRAGMA user_version').get()?.user_version)).toBe(6);
  expect(Number(writer.prepare('SELECT COUNT(*) AS n FROM corpus_migrations').get()?.n)).toBe(5);
  expect(normalizeCorpusTimestamp('2026-01-02T00:30:00+08:00')).toBe('2026-01-01T16:30:00.000Z');
  expect(normalizeCorpusTimestamp('2026-01-02T00:30:00Z')).toBe('2026-01-02T00:30:00.000Z');
  expect(normalizeCorpusTimestamp('not-a-time')).toBeNull();

  const a = ingestTz('tz-plus8', '2026-01-02T00:30:00+08:00');
  const b = ingestTz('tz-zulu', '2026-01-01T16:30:00Z');
  expect(a.errors).toEqual([]); expect(b.errors).toEqual([]);
  for (const sid of ['tz-plus8', 'tz-zulu']) {
    const row = writer.prepare('SELECT occurred_at FROM corpus_segment WHERE session_id=?').get(sid) as { occurred_at: string };
    expect(row.occurred_at).toBe('2026-01-01T16:30:00.000Z');
    const ses = writer.prepare('SELECT last_event_at, started_at FROM corpus_session WHERE session_id=?').get(sid) as { last_event_at: string; started_at: string };
    expect(ses.last_event_at).toBe('2026-01-01T16:30:00.000Z');
  }
  const inWindow = await service.listCorpusSessions({ from: '2026-01-01T16:00:00.000Z', to: '2026-01-01T17:00:00.000Z' });
  expect(inWindow.items.map(s => s.sessionId).sort()).toEqual(['tz-plus8', 'tz-zulu']);
});

it('G3-Y3 跨午夜边界：-05:00 的 23:30 属于次日 UTC 窗口', async () => {
  ingestTz('tz-midnight', '2026-01-01T23:30:00-05:00'); // 2026-01-02T04:30:00Z
  const hit = await service.listCorpusSessions({ from: '2026-01-02T04:00:00.000Z', to: '2026-01-02T05:00:00.000Z' });
  expect(hit.items.map(s => s.sessionId)).toContain('tz-midnight');
  const miss = await service.listCorpusSessions({ from: '2026-01-01T04:00:00.000Z', to: '2026-01-01T05:00:00.000Z' });
  expect(miss.items.map(s => s.sessionId)).not.toContain('tz-midnight');
});

it('G3-Y3 非法 occurredAt 明确拒绝并记录，不静默写脏串', () => {
  const r = ingestTz('tz-bad', 'definitely-not-a-date');
  expect(r.errors.some(e => e.includes('INVALID_OCCURRED_AT'))).toBe(true);
  expect(writer.prepare("SELECT COUNT(*) AS n FROM corpus_segment WHERE session_id='tz-bad'").get()?.n).toBe(0);
  const good = ingestTz('tz-bad2', '2026-01-01T16:30:00.000Z');
  expect(good.errors).toEqual([]);
});

it('G3-Y3 迁移升级：旧 v5 库（含 +08:00 行）→ user_version=6 → integrity ok → 行数不变 → 时间查询正确 → 重开幂等', () => {
  const path = join(root, 'corpus-v5-upgrade.sqlite');
  const db = openSqlite(path);
  try {
    const old = loadMigrations('corpus').filter(m => m.version <= 5);
    for (const m of old) {
      db.exec(m.sql);
      db.prepare('INSERT INTO corpus_migrations (version, name, checksum, applied_at) VALUES (?,?,?,?)')
        .run(m.version, m.name, m.checksum, '2026-01-01T00:00:00.000Z');
    }
    db.exec('PRAGMA user_version = 5');
    db.prepare(`INSERT INTO corpus_session (host, session_id, sid8, workspace, project, project_source, origin,
      delegation_depth, conversation_type, segments, shadowed, started_at, last_event_at, privacy_tier, is_analyst, tool_stats_json)
      VALUES ('dsh','legacy-tz','legacy-tz','','','','main',0,'unknown',1,0,'2026-01-02T00:30:00+08:00','2026-01-02T00:30:00+08:00','owner_private',0,'{}')`).run();
    db.prepare(`INSERT INTO corpus_segment (host, session_id, loc, part, role, occurred_at, text, chars,
      redacted_count, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens)
      VALUES ('dsh','legacy-tz','line:0',0,'user','2026-01-02T00:30:00+08:00','旧时区段',4,0,'x','y',0,4,'utf8_bytes',0,'2026-01-01T00:00:00.000Z','旧时区段')`).run();
    const beforeCounts = JSON.stringify(['corpus_session','corpus_segment'].map(t =>
      Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n)));

    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(5);
    const res = ensureMigrations(db, 'corpus');
    expect(res).toEqual({ applied: 1, version: 6 });
    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(6);
    expect(String(db.prepare('PRAGMA integrity_check').get()?.integrity_check)).toBe('ok');
    expect(JSON.stringify(['corpus_session','corpus_segment'].map(t =>
      Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n)))).toBe(beforeCounts);
    expect(db.prepare("SELECT occurred_at FROM corpus_segment WHERE session_id='legacy-tz'").get()?.occurred_at)
      .toBe('2026-01-01T16:30:00.000Z');
    expect(db.prepare("SELECT last_event_at FROM corpus_session WHERE session_id='legacy-tz'").get()?.last_event_at)
      .toBe('2026-01-01T16:30:00.000Z');
    expect(db.prepare("SELECT source_truncated, source_original_chars FROM corpus_segment WHERE session_id='legacy-tz'").get())
      .toMatchObject({ source_truncated: null, source_original_chars: null });
    expect(db.prepare("SELECT name FROM corpus_migrations WHERE version=6").get()?.name)
      .toContain('0006_');

    // 直接走查询条件：同一段旧值经迁移后按 UTC 窗口可见。
    db.exec("ATTACH DATABASE ':memory:' AS control");
    db.exec('CREATE TABLE control.sf_bots (bot_id TEXT, name TEXT)');
    const page = corpusSessionPage(db, 'hot', { from: '2026-01-01T16:00:00.000Z', to: '2026-01-01T17:00:00.000Z' }, null, 10);
    expect(page.some(r => r.session_id === 'legacy-tz')).toBe(true);
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT session_id FROM corpus_session AS ses
      WHERE ses.last_event_at >= ? AND ses.last_event_at < ? ORDER BY ses.last_event_at DESC LIMIT 10`)
      .all('2026-01-01T16:00:00.000Z', '2026-01-01T17:00:00.000Z').map(r => String(r.detail)).join(' ');
    expect(plan).toContain('ix_cses_last_event_at');
    expect(verifyMigrations(db, 'corpus').ok).toBe(true);
  } finally {
    db.close();
  }
  const reopened = openSqlite(path);
  try {
    const again = ensureMigrations(reopened, 'corpus');
    expect(again.applied).toBe(0);
    expect(Number(reopened.prepare('PRAGMA user_version').get()?.user_version)).toBe(6);
    expect(Number(reopened.prepare("SELECT COUNT(*) AS n FROM corpus_migrations WHERE version=6").get()?.n)).toBe(1);
    expect(String(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check)).toBe('ok');
  } finally { reopened.close(); }
});
