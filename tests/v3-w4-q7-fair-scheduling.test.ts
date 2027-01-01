// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';

type World = { storage: SqliteStorage; engine: SuperfishEngine; root: string; closed?: boolean };
const activeWorlds: World[] = [];
const knownRoots = new Set<string>();

afterEach(() => {
  for (const w of activeWorlds.splice(0)) {
    if (!w.closed) {
      try { w.storage.close(); } catch { /* ignore */ }
    }
  }
  for (const r of knownRoots) {
    try { rmSync(r, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best-effort temp cleanup */ }
  }
  knownRoots.clear();
});

function makeWorld(existingRoot?: string): World {
  const root = existingRoot ?? mkdtempSync(join(tmpdir(), 'sf-q7-fair-'));
  knownRoots.add(root);
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  const w: World = { storage, engine, root };
  activeWorlds.push(w);
  const now = new Date().toISOString();
  storage.controlDb.prepare("INSERT OR REPLACE INTO sf_ai_budget(scope, limit_units, updated_at) VALUES ('global', ?, ?)").run(100000000, now);
  return w;
}

function seedBurstScopes(w: World, scopes: readonly string[], perScope: number, estimateUnits = 1): Map<string, string[]> {
  const nowBase = Date.now() - 1_000_000;
  const byScopeIds = new Map<string, string[]>();
  const ins = w.storage.controlDb.prepare(
    'INSERT INTO sf_ai_tasks(task_id, kind, scope, payload_json, status, estimate_units, created_at, updated_at) VALUES (?,?,?,?,\'queued\',?,?,?)',
  );
  let n = 0;
  for (const sc of scopes) {
    const ids: string[] = [];
    for (let i = 0; i < perScope; i += 1) {
      const id = `task-${sc}-${i}`;
      const ts = new Date(nowBase + n * 5).toISOString();
      ins.run(id, 'judge', sc, JSON.stringify({ project: sc, i }), estimateUnits, ts, ts);
      ids.push(id);
      n += 1;
    }
    byScopeIds.set(sc, ids);
  }
  return byScopeIds;
}

function leaseAll(w: World, maxSameScopeConsecutive?: number): Array<{ taskId: string; scope: string }> {
  const out: Array<{ taskId: string; scope: string }> = [];
  for (;;) {
    const r = w.engine.leaseNextAiTask({ staleLeaseMs: 999_999_999, ...(maxSameScopeConsecutive === undefined ? {} : { maxSameScopeConsecutive }) });
    expect(r.ok).toBe(true);
    if (!r.ok || !r.data.leased) break;
    out.push({ taskId: r.data.leased.taskId, scope: r.data.leased.scope });
  }
  return out;
}

function maxStreak(seq: Array<{ scope: string }>): number {
  let cur = 0, max = 0, last: string | null = null;
  for (const x of seq) {
    if (x.scope === last) cur += 1; else { last = x.scope; cur = 1; }
    if (cur > max) max = cur;
  }
  return max;
}

describe('Q7 方案二：按 scope 公平轮转 + 同 scope 连续认领上限（IN-2026-12-28 拍板，盲审后根治版）', () => {
  it('4 个 scope burst 入队默认 maxSame=3：连续峰值为 3、首 60 内无任何 scope 饿死、每个 scope 内部严格 FIFO', () => {
    const w = makeWorld();
    const scopes = ['proj-A', 'proj-B', 'proj-C', 'proj-D'] as const;
    const seeded = seedBurstScopes(w, scopes, 30);
    const claimed = leaseAll(w);
    expect(claimed.length).toBe(120);
    expect(new Set(claimed.map((c) => c.taskId)).size).toBe(120);
    expect(maxStreak(claimed)).toBe(3);
    const first60 = claimed.slice(0, 60);
    for (const sc of scopes) expect(first60.some((c) => c.scope === sc)).toBe(true);
    for (const sc of scopes) {
      const got = claimed.filter((c) => c.scope === sc).map((c) => c.taskId);
      expect(got).toEqual(seeded.get(sc)!);
    }
  });

  it('变异自证对照：关闭轮转（maxSameScopeConsecutive=0）时同一 burst 夹具出现 30 连独占与首 60 饿死其他 scope', () => {
    const w = makeWorld();
    const scopes = ['proj-A', 'proj-B', 'proj-C', 'proj-D'] as const;
    seedBurstScopes(w, scopes, 30);
    const out = leaseAll(w, 0);
    expect(maxStreak(out)).toBe(30);
    expect(out.slice(0, 60).some((c) => c.scope === 'proj-D')).toBe(false);
  });

  it('只有一个 scope 有排队任务时不卡死：连续认领完所有任务', () => {
    const w = makeWorld();
    seedBurstScopes(w, ['only-proj'], 25);
    const claimed = leaseAll(w);
    expect(claimed.length).toBe(25);
    expect(claimed.every((c) => c.scope === 'only-proj')).toBe(true);
  });

  it('Y-1 旋钮真实生效：maxSameScopeConsecutive=1 为严格逐项轮转（streak=1），=2 峰值恰为 2，序列互不相同', () => {
    const w1 = makeWorld();
    seedBurstScopes(w1, ['s1', 's2', 's3'], 10);
    const seq1 = leaseAll(w1, 1);
    expect(maxStreak(seq1)).toBe(1);
    expect(seq1.slice(0, 6).map((c) => c.scope)).toEqual(['s1', 's2', 's3', 's1', 's2', 's3']);

    const w2 = makeWorld();
    seedBurstScopes(w2, ['s1', 's2', 's3'], 10);
    const seq2 = leaseAll(w2, 2);
    expect(maxStreak(seq2)).toBe(2);
    expect(seq2.slice(0, 6).map((c) => c.scope)).toEqual(['s1', 's1', 's2', 's2', 's3', 's3']);
    expect(seq1.map((c) => c.scope).slice(0, 12)).not.toEqual(seq2.map((c) => c.scope).slice(0, 12));
  });

  it('Y-2 同毫秒 tie 保持插入序 FIFO（先插入先出），且 maxSame=0 原始分支同样保持插入序', () => {
    const ts = new Date(Date.now() - 10_000).toISOString();
    for (const mode of [0, 1]) {
      const w = makeWorld();
      const ins = w.storage.controlDb.prepare(
        "INSERT INTO sf_ai_tasks(task_id, kind, scope, payload_json, status, estimate_units, created_at, updated_at) VALUES (?,?,?,?,'queued',1,?,?)",
      );
      ins.run('ait_ZZZ_first_inserted', 'judge', 'tie-scope', '{}', ts, ts);
      ins.run('ait_AAA_second_inserted', 'judge', 'tie-scope', '{}', ts, ts);
      const r = w.engine.leaseNextAiTask({ maxSameScopeConsecutive: mode });
      expect(r.ok && r.data.leased?.taskId).toBe('ait_ZZZ_first_inserted');
    }
  });

  it('O-2 预算泊车也推进公平游标：A 超预算任务不再连续无限占位，其他有预算的 B scope 及时被认领完成', () => {
    const w = makeWorld();
    const now = new Date().toISOString();
    // 全局预算 limit=8：A 的 estimate=100 必超预算被泊车，B 的 estimate=1 可正常认领
    w.storage.controlDb.prepare("INSERT OR REPLACE INTO sf_ai_budget(scope, limit_units, updated_at) VALUES ('global', 8, ?)").run(now);
    seedBurstScopes(w, ['scope-A'], 6, 100);
    seedBurstScopes(w, ['scope-B'], 4, 1);

    const events: Array<{ leasedScope?: string; parkedScope?: string }> = [];
    for (let step = 0; step < 40; step += 1) {
      const r = w.engine.leaseNextAiTask({ maxSameScopeConsecutive: 1, staleLeaseMs: 999_999_999 });
      expect(r.ok).toBe(true);
      if (!r.ok) break;
      if (r.data.leased) {
        events.push({ leasedScope: r.data.leased.scope });
        w.storage.completeAiTask(r.data.leased.taskId, 1, { ok: true });
      } else if (r.data.parkedTaskId) {
        const prow = w.storage.controlDb.prepare('SELECT scope FROM sf_ai_tasks WHERE task_id = ?').get(r.data.parkedTaskId) as { scope: string };
        events.push({ parkedScope: prow.scope });
      } else {
        break;
      }
      // 一旦 B 已领完且 A 也已基本推进就继续直到无 queued
    }

    const firstBLeaseIdx = events.findIndex((e) => e.leasedScope === 'scope-B');
    expect(firstBLeaseIdx).toBeGreaterThanOrEqual(0);
    // maxSame=1 下 A 最多先被 park 1 次就必须切到 B（旧实现会把 6 条 A 全部 park 完才轮 B）
    expect(firstBLeaseIdx).toBeLessThanOrEqual(1);

    const bDone = w.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_ai_tasks WHERE scope='scope-B' AND status='done'").get() as { n: number };
    expect(Number(bDone.n)).toBe(4);
    const aParked = w.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_ai_tasks WHERE scope='scope-A' AND status='parked' AND park_reason='budget_exhausted'").get() as { n: number };
    expect(Number(aParked.n)).toBe(6);
    const pendingDiag = w.storage.controlDb.prepare("SELECT COUNT(*) AS n FROM sf_ai_pending WHERE reason_code='budget_exhausted'").get() as { n: number };
    expect(Number(pendingDiag.n)).toBe(6);
    const uv = w.storage.controlDb.prepare('PRAGMA user_version').get() as Record<string, number>;
    expect(Number(Object.values(uv)[0])).toBe(83);
  });

  it('Y-3 真实重开连接持久化：close 旧 SqliteStorage 后用同目录新开 SqliteStorage，游标仍在且按原轮转继续', () => {
    const w1 = makeWorld();
    seedBurstScopes(w1, ['s1', 's2', 's3'], 5);
    const first = leaseAllPartial(w1, 3, 1);
    expect(first).toEqual(['s1', 's2', 's3']);
    const rowBefore = w1.storage.controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'ai_task_queue_fair_cursor'").get() as { value_json: string };
    expect(JSON.parse(rowBefore.value_json)).toMatchObject({ lastScope: 's3', runLen: 1 });

    w1.storage.close();
    w1.closed = true;

    const w2 = makeWorld(w1.root);
    const rowAfter = w2.storage.controlDb.prepare("SELECT value_json FROM sf_settings_kv WHERE key = 'ai_task_queue_fair_cursor'").get() as { value_json: string };
    expect(JSON.parse(rowAfter.value_json)).toMatchObject({ lastScope: 's3', runLen: 1 });

    const next = leaseAllPartial(w2, 2, 1);
    expect(next).toEqual(['s1', 's2']);
  });
});

function leaseAllPartial(w: World, count: number, maxSame: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const r = w.engine.leaseNextAiTask({ maxSameScopeConsecutive: maxSame, staleLeaseMs: 999_999_999 });
    expect(r.ok && r.data.leased).toBeTruthy();
    if (r.ok && r.data.leased) out.push(r.data.leased.scope);
  }
  return out;
}
