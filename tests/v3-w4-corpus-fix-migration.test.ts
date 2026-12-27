// @vitest-environment node
// W4 corpus 复审修复 O5 + Y2：0006 迁移的时间边界、非法值防护与预聚合语义。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { openSqlite, type SqlDatabase } from '../src/storage/sqlite-engine.ts';
import { ensureMigrations, loadMigrations, verifyMigrations } from '../src/storage/migrator.ts';

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-migration-'));
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function createV5(path: string): SqlDatabase {
  const db = openSqlite(path);
  for (const m of loadMigrations('corpus').filter((x) => x.version <= 5)) {
    db.exec(m.sql);
    db.prepare('INSERT INTO corpus_migrations (version, name, checksum, applied_at) VALUES (?,?,?,?)')
      .run(m.version, m.name, m.checksum, '2026-01-01T00:00:00.000Z');
  }
  db.exec('PRAGMA user_version = 5');
  return db;
}

function addSession(db: SqlDatabase, id: string, started: string | null, last: string | null) {
  db.prepare(`INSERT INTO corpus_session (host, session_id, sid8, workspace, project, project_source, origin,
    delegation_depth, conversation_type, segments, shadowed, started_at, last_event_at, privacy_tier, is_analyst, tool_stats_json)
    VALUES ('dsh', ?, ?, '', '', '', 'main', 0, 'unknown', 1, 0, ?, ?, 'owner_private', 0, '{}')`).run(id, id, started, last);
}

function addSegment(db: SqlDatabase, id: string, loc: string, occurredAt: string) {
  db.prepare(`INSERT INTO corpus_segment (host, session_id, loc, part, role, occurred_at, text, chars,
    redacted_count, raw_sha256, stored_sha256, byte_from, byte_to, offset_space, shadowed, ingested_at, fts_tokens)
    VALUES ('dsh', ?, ?, 0, 'user', ?, ?, 4, 0, 'x', 'y', 0, 4, 'utf8_bytes', 0, '2026-01-01T00:00:00.000Z', '')`)
    .run(id, loc, occurredAt, `段-${loc}`);
}

it('O5+Y2 0006：空格 24 位被规范化；非法值原样保留且不污染 MIN/MAX；last_event_at 不回退', () => {
  const path = join(root, 'v5-main.sqlite');
  const db = createV5(path);
  try {
    addSession(db, 'mix', '2026-01-01T23:30:00.000Z', '2026-01-01T23:30:00.000Z');
    addSegment(db, 'mix', 'l0', '2026-01-01T23:30:00.000Z');
    addSegment(db, 'mix', 'l1', '2026-01-02 00:30:00.000Z'); // 24 字符但第 11 位是空格：旧哨兵漏掉
    addSegment(db, 'mix', 'l2', '2026-01-02T08:30:00+08:00'); // = 2026-01-02T00:30:00Z
    addSegment(db, 'mix', 'l3', '2026-01-02T00:30:00.123456Z'); // 微秒 6 位 → .123
    addSegment(db, 'mix', 'l4', 'not-a-date-zzz'); // 文本排序在 '2...' 之后，绝不能成为 MAX

    addSession(db, 'ceiling', '2020-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z');
    addSegment(db, 'ceiling', 'l0', '2020-01-01T00:00:00.000Z');
    addSegment(db, 'ceiling', 'l1', '2020-01-02T00:00:00.000Z');

    addSession(db, 'bad-start', 'garbage-start', null);
    addSegment(db, 'bad-start', 'l0', '2026-03-01T00:00:00Z');
    addSegment(db, 'bad-start', 'l1', '2026-03-02T00:00:00Z');

    const before = JSON.stringify(['corpus_session', 'corpus_segment'].map((t) =>
      Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n)));
    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(5);

    const res = ensureMigrations(db, 'corpus');
    expect(res).toEqual({ applied: 1, version: 6 });
    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(6);
    expect(String(db.prepare('PRAGMA integrity_check').get()?.integrity_check)).toBe('ok');
    expect(JSON.stringify(['corpus_session', 'corpus_segment'].map((t) =>
      Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get()?.n)))).toBe(before);

    // 可解析的（含空格分隔）都成为 24 位 T…Z；非法文本保持原值，不被改成 NULL。
    const notStd = Number(db.prepare(`SELECT COUNT(*) AS n FROM corpus_segment
      WHERE session_id='mix' AND occurred_at <> 'not-a-date-zzz'
        AND (length(occurred_at) <> 24 OR substr(occurred_at, -1) <> 'Z' OR substr(occurred_at, 11, 1) <> 'T')`).get()?.n);
    expect(notStd).toBe(0);
    expect(db.prepare("SELECT occurred_at FROM corpus_segment WHERE session_id='mix' AND loc='l1'").get()?.occurred_at)
      .toBe('2026-01-02T00:30:00.000Z');
    expect(db.prepare("SELECT occurred_at FROM corpus_segment WHERE session_id='mix' AND loc='l2'").get()?.occurred_at)
      .toBe('2026-01-02T00:30:00.000Z');
    expect(db.prepare("SELECT occurred_at FROM corpus_segment WHERE session_id='mix' AND loc='l3'").get()?.occurred_at)
      .toBe('2026-01-02T00:30:00.123Z');
    expect(db.prepare("SELECT occurred_at FROM corpus_segment WHERE session_id='mix' AND loc='l4'").get()?.occurred_at)
      .toBe('not-a-date-zzz');

    // 非法串不得成为 MAX：mix 的 last_event_at 是合法最大者，而不是 'not-a-date-zzz'。
    expect(db.prepare("SELECT last_event_at FROM corpus_session WHERE session_id='mix'").get()?.last_event_at)
      .toBe('2026-01-02T00:30:00.123Z');
    // 只扩张不回退：2030 的会话边线保持不动。
    expect(db.prepare("SELECT last_event_at FROM corpus_session WHERE session_id='ceiling'").get()?.last_event_at)
      .toBe('2030-01-01T00:00:00.000Z');
    // 非法 started_at 被合法段最小值替换；NULL last_event_at 补为最大合法值。
    expect(db.prepare("SELECT started_at FROM corpus_session WHERE session_id='bad-start'").get()?.started_at)
      .toBe('2026-03-01T00:00:00.000Z');
    expect(db.prepare("SELECT last_event_at FROM corpus_session WHERE session_id='bad-start'").get()?.last_event_at)
      .toBe('2026-03-02T00:00:00.000Z');

    // 新列存在（旧行为 NULL）。
    expect(db.prepare("SELECT source_truncated, source_original_chars FROM corpus_segment WHERE session_id='mix' LIMIT 1").get())
      .toMatchObject({ source_truncated: null, source_original_chars: null });
    // 哨兵索引的 WHERE 也补了 T 检查。
    expect(String(db.prepare("SELECT sql FROM sqlite_master WHERE name='ix_cses_last_event_at_legacy'").get()?.sql))
      .toContain('substr(last_event_at, 11, 1)');
    // 热查询仍走原索引（没有被函数包列）。
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT session_id FROM corpus_session AS ses
      WHERE ses.last_event_at >= ? AND ses.last_event_at < ? ORDER BY ses.last_event_at DESC LIMIT 10`)
      .all('2026-01-01T16:00:00.000Z', '2026-01-01T17:00:00.000Z').map((r) => String(r.detail)).join(' ');
    expect(plan).toContain('ix_cses_last_event_at');
    expect(verifyMigrations(db, 'corpus').ok).toBe(true);
    // 临时表已清理干净。
    expect(db.prepare("SELECT COUNT(*) AS n FROM sqlite_temp_master WHERE name IN ('_w3_corpus_session_bounds','_w3_corpus_legacy_time_sessions')").get()?.n).toBe(0);

    expect(ensureMigrations(db, 'corpus').applied).toBe(0);
  } finally { db.close(); }
});

it('O5 全新建库从 0 跑 0001..0006 通过；二次执行幂等', () => {
  const path = join(root, 'fresh.sqlite');
  const db = openSqlite(path);
  try {
    const res = ensureMigrations(db, 'corpus');
    expect(Number(db.prepare('PRAGMA user_version').get()?.user_version)).toBe(6);
    expect(res.version).toBe(6);
    expect(String(db.prepare('PRAGMA integrity_check').get()?.integrity_check)).toBe('ok');
    expect(Number(db.prepare('SELECT COUNT(*) AS n FROM corpus_migrations').get()?.n)).toBe(5);
    expect(ensureMigrations(db, 'corpus').applied).toBe(0);
  } finally { db.close(); }
});
