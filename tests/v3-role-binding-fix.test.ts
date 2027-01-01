// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { verifyEventChain } from '../src/domain/events-hashchain.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { N1OutcomeStore } from '../src/storage/n1-outcome-store.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { createRouteContext, type PanelRouteDeps } from '../src/host/route-helpers.ts';
import { handleN1ProjectRoutes } from '../src/host/routes/n1-project-routes.ts';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import type {
  N1DeviceGroup, N1ProjectDetail, N1SessionBinding, StageN1ProjectApiClient,
} from '../src/shared/stage-n1-contracts.ts';

const cleanupFns: (() => void)[] = [];
afterEach(() => { cleanup(); vi.restoreAllMocks(); while (cleanupFns.length) cleanupFns.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-role-bind-'));
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanupFns.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');
  const engine = new SuperfishEngine(storage);
  const deps: PanelRouteDeps = {
    prefix: '/superfish/api', engine, controlDb: db, dataDir: dir, outbox: new EffectsOutbox(),
    ctx: { on: () => () => {} },
  };
  async function request(method: string, path: string, body?: unknown, owner = true) {
    const response = { status: 0, json: null as any };
    const context = createRouteContext({ method, subpath: `/n1${path}`, isOwner: owner,
      peer: { principal: { kind: owner ? 'owner' : 'viewer' } }, seg: path.split('/'), sp: new URLSearchParams(),
      startedMs: Date.now(), deps, req: { method, body } as never,
      res: { writeHead(code: number) { response.status = code; }, end(value: string) { response.json = JSON.parse(value); } } as never });
    const matched = await handleN1ProjectRoutes(context);
    return { ...response, matched };
  }
  async function ok<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const r = await request(method, path, body);
    expect(r, `${method} ${path}: ${JSON.stringify(r.json)}`).toMatchObject({ matched: true, status: 200, json: { ok: true } });
    return r.json.data;
  }
  function seedSession(id: string, title: string) {
    const bot = engine.createBot({ name: `伙伴-${id}` }, 'owner');
    if (!bot.ok) throw new Error(bot.message);
    const s = engine.upsertSession({ host: 'dsh', sessionId: id, title, botId: bot.data.botId, status: 'idle', skipAutoMatch: true });
    if (!s.ok) throw new Error(s.message);
    return { uid: s.data.sessionUid, botId: bot.data.botId };
  }
  function seedStream(projectId: string, name: string) {
    const st = engine.createStream({ projectKey: projectId, name, actorId: 'owner' });
    if (!st.ok) throw new Error(st.message);
    return st.data.streamId;
  }
  const project = () => ok<N1ProjectDetail>('POST', '/projects', { name: '岗位测试' });
  return { dir, db, engine, ok, request, seedSession, seedStream, project };
}

function seatRow(db: any, uid: string) {
  return db.prepare(`SELECT membership_id, role, stream_id, title, status FROM sf_project_memberships WHERE session_uid=? ORDER BY status='active' DESC, created_at`).all(uid);
}
function activeSeat(db: any, uid: string) {
  return db.prepare(`SELECT membership_id, role, stream_id, title FROM sf_project_memberships WHERE session_uid=? AND status='active'`).get(uid) as any;
}

describe('IN-011 项目岗位三选一与成员绑定硬伤修复（真实 SQLite + 路由）', () => {
  it('执行位置/模型保存与项目设置保存都不改 role、stream_id、title', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-a', '会话A');
    const stream = f.seedStream(p.id, '工作线甲');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-a'] });
    const leader = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`,
      { role: 'leader', streamId: stream });
    expect(leader).toMatchObject({ roleKey: 'leader', streamId: stream, streamName: '工作线甲' });
    const before = activeSeat(f.db, a.uid);
    expect(before).toMatchObject({ role: 'leader', stream_id: stream, title: '会话A' });

    const saved = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`,
      { locationGroup: 'local', executorKind: 'codex', executorModel: 'gpt-5.2-codex' });
    expect(saved).toMatchObject({ roleKey: 'leader', streamId: stream });
    expect(activeSeat(f.db, a.uid)).toEqual(before);

    await f.ok('PUT', `/projects/${p.id}/settings`, { managerSessionUid: a.uid, maxNudgeRounds: 2 });
    expect(activeSeat(f.db, a.uid)).toEqual(before);
    expect(f.db.prepare(`SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid=? AND status='active'`).get(a.uid)).toEqual({ n: 1 });
  });

  it('leader 无 streamId / 不存在 / 别项目 / 已归档均 400 且原记录不变；合法活跃 streamId 正确落库且 title 不被覆盖', async () => {
    const f = fixture();
    const p = await f.project();
    const other = await f.project();
    const a = f.seedSession('s-b', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-b'] });
    const activeStream = f.seedStream(p.id, '有效线');
    const otherStream = f.seedStream(other.id, '别线');
    const archivedStream = f.seedStream(p.id, '归档线');
    f.db.prepare(`UPDATE sf_streams SET status='archived' WHERE stream_id=?`).run(archivedStream);
    const baseline = activeSeat(f.db, a.uid);

    for (const body of [
      { role: 'leader' }, { role: 'leader', streamId: 'does-not-exist' },
      { role: 'leader', streamId: otherStream }, { role: 'leader', streamId: archivedStream },
    ]) {
      const r = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(activeSeat(f.db, a.uid)).toEqual(baseline);
    }

    const patched = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`,
      { role: 'leader', streamId: activeStream });
    expect(patched).toMatchObject({ roleKey: 'leader', roleLabel: '工作线负责人', streamId: activeStream, streamName: '有效线', name: '会话A' });
    expect(activeSeat(f.db, a.uid)).toMatchObject({ role: 'leader', stream_id: activeStream, title: '会话A' });
    expect(f.db.prepare(`SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?`).get(activeStream))
      .toEqual({ leader_bot_id: a.botId, leader_session_uid: a.uid });

    // Once leader, an explicit leader patch without streamId is still a 400 and must not touch the row.
    const kept = activeSeat(f.db, a.uid);
    expect((await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader' })).status).toBe(400);
    expect(activeSeat(f.db, a.uid)).toEqual(kept);
  });

  it('worker: undefined 保留原 stream_id；显式合法 streamId 更新；显式 null 清空；非法 stream 400', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-c', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-c'] });
    const s1 = f.seedStream(p.id, '线一');
    const s2 = f.seedStream(p.id, '线二');
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: s1 });

    const kept = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker' });
    expect(kept).toMatchObject({ roleKey: 'worker', streamId: s1 });
    expect(activeSeat(f.db, a.uid)).toMatchObject({ role: 'worker', stream_id: s1 });

    const moved = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: s2 });
    expect(moved.streamId).toBe(s2);
    expect(activeSeat(f.db, a.uid).stream_id).toBe(s2);

    const cleared = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: null });
    expect(cleared.streamId).toBeNull();
    expect(activeSeat(f.db, a.uid).stream_id).toBeNull();

    const before = activeSeat(f.db, a.uid);
    expect((await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: 'nope' })).status).toBe(400);
    expect(activeSeat(f.db, a.uid)).toEqual(before);
  });

  it('worker: 空字符串或纯空白 streamId 拒绝 400 且保留原工作线（只有显式 null 才清空）', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-empty-stream', '会话空串线');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-empty-stream'] });
    const s1 = f.seedStream(p.id, '保留线');
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: s1 });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker' });

    const before = activeSeat(f.db, a.uid);
    expect(before.stream_id).toBe(s1);
    for (const bad of ['', '   ']) {
      const r = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: bad });
      expect(r.status).toBe(400);
      expect(activeSeat(f.db, a.uid)).toEqual(before);
    }
    const cleared = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: null });
    expect(cleared.streamId).toBeNull();
  });

  it('roleTitle 项目经理 与 role 项目经理 均不会提权（后者 400），经理兜底设置也不改岗位', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-d', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-d'] });
    const before = activeSeat(f.db, a.uid);

    const titled = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { roleTitle: '项目经理' });
    expect(titled.roleKey).toBe('worker');
    expect(activeSeat(f.db, a.uid)).toEqual(before);

    const bad = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: '项目经理' });
    expect(bad.status).toBe(400);
    expect(activeSeat(f.db, a.uid)).toEqual(before);

    await f.ok('PUT', `/projects/${p.id}/settings`, { managerSessionUid: a.uid, maxNudgeRounds: 2 });
    expect(activeSeat(f.db, a.uid).role).toBe('worker');
  });

  it('PM 唯一与交接：无确认 409 保持旧 PM，有 confirmPmHandover 后现任 PM 恰为新会话一人', async () => {
    const f = fixture();
    const p = await f.project();
    const s1 = f.seedSession('s-e1', '会话一');
    const s2 = f.seedSession('s-e2', '会话二');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-e1', 's-e2'] });

    const pm = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(s1.uid)}`, { role: 'pm' });
    expect(pm.roleKey).toBe('pm');
    expect(f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).all(p.id))
      .toEqual([{ session_uid: s1.uid }]);

    const conflict = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(s2.uid)}`, { role: 'pm' });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe('PM_HANDOVER_CONFIRM_REQUIRED');
    expect(f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).all(p.id))
      .toEqual([{ session_uid: s1.uid }]);
    expect(activeSeat(f.db, s2.uid).role).toBe('worker');

    const handed = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(s2.uid)}`,
      { role: 'pm', confirmPmHandover: true });
    expect(handed.roleKey).toBe('pm');
    expect(f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).all(p.id))
      .toEqual([{ session_uid: s2.uid }]);
    expect(f.db.prepare(`SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).get(p.id)).toEqual({ n: 1 });
    expect(f.db.prepare(`SELECT status FROM sf_project_memberships WHERE session_uid=?`).all(s1.uid))
      .toEqual([{ status: 'inactive' }, { status: 'inactive' }]);
  });

  it('项目详情带活跃工作线，供前端岗位选择器复用（不新造接口）', async () => {
    const f = fixture();
    const p = await f.project();
    const sid = f.seedStream(p.id, '设计线');
    const detail = await f.ok<N1ProjectDetail>('GET', `/projects/${p.id}`);
    expect(detail.streams).toEqual([{ streamId: sid, name: '设计线', status: 'active' }]);
  });

  it('换伙伴 BOT：同事务同步席位与 session 的 bot_id，leader 的 role / stream_id / title 完全不变', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-f1', '会话A');
    const stream = f.seedStream(p.id, '工作线甲');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-f1'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: stream });
    const newBot = f.engine.createBot({ name: '新伙伴' }, 'owner');
    if (!newBot.ok) throw new Error(newBot.message);
    const updated = await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`,
      { botId: newBot.data.botId });
    expect(updated).toMatchObject({ botId: newBot.data.botId, roleKey: 'leader', streamId: stream, name: '会话A' });
    expect(activeSeat(f.db, a.uid)).toMatchObject({ role: 'leader', stream_id: stream, title: '会话A' });
    expect(f.db.prepare(`SELECT bot_id, status FROM sf_project_memberships WHERE session_uid=? AND status='active'`).get(a.uid))
      .toEqual({ bot_id: newBot.data.botId, status: 'active' });
    expect(f.db.prepare('SELECT bot_id FROM sf_sessions WHERE session_uid=?').get(a.uid)).toEqual({ bot_id: newBot.data.botId });
    expect(f.db.prepare('SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?').get(stream))
      .toEqual({ leader_bot_id: newBot.data.botId, leader_session_uid: a.uid });
    // After the bot sync the later leader cleanup condition still hits the renamed mirror.
    await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker' });
    expect(f.db.prepare('SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?').get(stream))
      .toEqual({ leader_bot_id: null, leader_session_uid: null });
  });

  it('岗位变更中 engine 失败：deactivateSeat 随外层事务回滚，旧 leader 席位原封不动', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-f2', '会话A');
    const stream1 = f.seedStream(p.id, '工作线甲');
    const stream2 = f.seedStream(p.id, '工作线乙');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-f2'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: stream1 });
    const before = f.db.prepare(`SELECT membership_id, role, stream_id, title, status, bot_id
      FROM sf_project_memberships WHERE session_uid=? AND status='active'`).get(a.uid) as any;
    const beforeStream = f.db.prepare('SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?').get(stream1);
    vi.spyOn(f.engine, 'provisionProjectRole').mockReturnValueOnce({
      ok: false, code: 'ROLE_ASSIGN_FAILED', message: '模拟岗位事务失败', effects: [],
    } as any);
    const failed = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`,
      { role: 'leader', streamId: stream2 });
    expect(failed.status).toBe(400);
    expect(f.db.prepare(`SELECT membership_id, role, stream_id, title, status, bot_id
      FROM sf_project_memberships WHERE session_uid=? AND status='active'`).get(a.uid)).toEqual(before);
    expect(f.db.prepare('SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?').get(stream1)).toEqual(beforeStream);
    expect(f.db.prepare('SELECT stream_id FROM sf_sessions WHERE session_uid=?').get(a.uid)).toEqual({ stream_id: stream1 });
  });

  it('换伙伴 BOT 的 PM 镜像：sf_projects.default_bot_id 同步新 BOT，且 role/title 不变', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-f3', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-f3'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'pm', confirmPmHandover: true });
    expect(f.db.prepare('SELECT default_bot_id FROM sf_projects WHERE project_id=?').get(p.id)).toEqual({ default_bot_id: a.botId });
    const newBot = f.engine.createBot({ name: '新伙伴' }, 'owner');
    if (!newBot.ok) throw new Error(newBot.message);
    await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { botId: newBot.data.botId });
    expect(f.db.prepare('SELECT default_bot_id FROM sf_projects WHERE project_id=?').get(p.id)).toEqual({ default_bot_id: newBot.data.botId });
    expect(activeSeat(f.db, a.uid)).toMatchObject({ role: 'pm', stream_id: null, title: '会话A' });
  });

  it('330B 中文长标题：leader 变更与 PM 交接后 sf_sessions.title 与 membership.title 全等原标题', async () => {
    const f = fixture();
    const p = await f.project();
    const longTitle = '长'.repeat(110);
    expect(Buffer.byteLength(longTitle, 'utf8')).toBe(330);
    const a = f.seedSession('s-long', longTitle);
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-long'] });
    const stream = f.seedStream(p.id, '长标题线');
    await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: stream });
    expect(f.db.prepare('SELECT title FROM sf_sessions WHERE session_uid=?').get(a.uid)).toEqual({ title: longTitle });
    expect(activeSeat(f.db, a.uid).title).toBe(longTitle);
    await f.ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'pm', confirmPmHandover: true });
    expect(f.db.prepare('SELECT title FROM sf_sessions WHERE session_uid=?').get(a.uid)).toEqual({ title: longTitle });
    expect(activeSeat(f.db, a.uid).title).toBe(longTitle);
  });

  it('橙2：首次绑定选 PM 无确认 409 回滚干净；有确认走正式交接并产 project.role_assigned 事件，无幽灵会话', async () => {
    const f = fixture();
    const p = await f.project();
    const s1 = f.seedSession('s-g1', '会前一');
    const s2 = f.seedSession('s-g2', '会后二');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-g1'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(s1.uid)}`, { role: 'pm' });
    const noConfirm = await f.request('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-g2'], role: 'pm' });
    expect(noConfirm.status).toBe(409);
    expect(f.db.prepare(`SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid=?`).get(s2.uid)).toEqual({ n: 0 });
    expect(f.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(s2.uid)).toEqual({ project_id: null });
    expect(f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).all(p.id))
      .toEqual([{ session_uid: s1.uid }]);
    expect((await f.ok<N1SessionBinding[]>('GET', `/projects/${p.id}/sessions`)).some(s => s.sessionUid === s2.uid)).toBe(false);

    const bound = await f.ok<N1SessionBinding[]>('POST', `/projects/${p.id}/sessions`,
      { hostSessionIds: ['s-g2'], role: 'pm', confirmPmHandover: true });
    expect(bound.some(s => s.sessionUid === s2.uid && s.roleKey === 'pm')).toBe(true);
    expect(f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='pm' AND status='active'`).all(p.id))
      .toEqual([{ session_uid: s2.uid }]);
    const ev = f.db.prepare(`SELECT payload FROM sf_events WHERE type='project.role_assigned' ORDER BY seq DESC LIMIT 1`).get() as any;
    expect(JSON.parse(String(ev.payload))).toMatchObject({ sessionUid: s2.uid, role: 'pm' });
    const list = await f.ok<N1SessionBinding[]>('GET', `/projects/${p.id}/sessions`);
    expect(list.every(s => !!s.membershipId)).toBe(true);
    expect(list.some(s => s.sessionUid === s1.uid)).toBe(false);
  });

  it('橙3：leader→worker 与 worker 换 streamId 都追加 project.role_assigned 事件与四格审计，hash 链完整', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-h1', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-h1'] });
    const st1 = f.seedStream(p.id, '线一');
    const st2 = f.seedStream(p.id, '线二');
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: st1 });
    const countEvent = () => Number(f.db.prepare(`SELECT COUNT(*) AS n FROM sf_events WHERE type='project.role_assigned'`).get()!.n);
    const before = countEvent();
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker' });
    expect(countEvent()).toBe(before + 1);
    const e1 = JSON.parse(String((f.db.prepare(`SELECT payload FROM sf_events WHERE type='project.role_assigned' ORDER BY seq DESC LIMIT 1`).get() as any).payload));
    expect(e1).toMatchObject({ sessionUid: a.uid, role: 'worker', streamId: st1, previousRole: 'leader' });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker', streamId: st2 });
    expect(countEvent()).toBe(before + 2);
    const audit = f.db.prepare(`SELECT actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref, target_kind, decision
      FROM sf_audit WHERE action='project.role.assign' ORDER BY rowid DESC LIMIT 1`).get() as any;
    expect(audit).toMatchObject({ actor_kind: 'human', actor_id: 'owner', on_behalf_of: 'human:owner',
      recorded_by: 'panel:http', delegation_ref: 'human_gate:owner_panel', target_kind: 'project_membership', decision: 'allow' });
    expect(verifyEventChain(f.db.prepare('SELECT * FROM sf_events ORDER BY seq').all() as any).ok).toBe(true);
  });

  it('黄1：managerSessionUid 有现任 PM 时只能选该 PM 席位，否则 400；现任 PM 可设', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-i1', '会话甲');
    const b = f.seedSession('s-i2', '会话乙');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-i1', 's-i2'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'pm' });
    expect((await f.request('PUT', `/projects/${p.id}/settings`, { managerSessionUid: b.uid, maxNudgeRounds: 2 })).status).toBe(400);
    const okSet = await f.ok('PUT', `/projects/${p.id}/settings`, { managerSessionUid: a.uid, maxNudgeRounds: 2 });
    expect(okSet).toEqual({ managerSessionUid: a.uid, maxNudgeRounds: 2 });
    expect(await f.ok('PUT', `/projects/${p.id}/settings`, { managerSessionUid: null, maxNudgeRounds: 2 }))
      .toEqual({ managerSessionUid: null, maxNudgeRounds: 2 });
  });

  it('黄2：changeSeatRole 的 MEMBERSHIP_NOT_FOUND 映射为 404 而非 500', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-j1', '会话A');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-j1'] });
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: f.seedStream(p.id, '线') });
    vi.spyOn(N1OutcomeStore.prototype, 'changeSeatRole').mockImplementationOnce(() => { throw new Error('MEMBERSHIP_NOT_FOUND: 已失效'); });
    const failed = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'worker' });
    expect(failed.status).toBe(404);
    expect(failed.json.error.code).toBe('MEMBERSHIP_NOT_FOUND');
  });

  it('黄3：目标工作线已有其他 leader 时按引擎规则受控替换：仅一条 active leader、镜像正确、无半改状态', async () => {
    const f = fixture();
    const p = await f.project();
    const a = f.seedSession('s-k1', '会话甲');
    const b = f.seedSession('s-k2', '会话乙');
    await f.ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['s-k1', 's-k2'] });
    const st = f.seedStream(p.id, '同线');
    await f.ok('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.uid)}`, { role: 'leader', streamId: st });
    const res = await f.request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(b.uid)}`, { role: 'leader', streamId: st });
    expect(res.status).toBe(200);
    const leaders = f.db.prepare(`SELECT session_uid FROM sf_project_memberships WHERE project_id=? AND role='leader' AND stream_id=? AND status='active'`).all(p.id, st);
    expect(leaders).toEqual([{ session_uid: b.uid }]);
    expect(f.db.prepare('SELECT leader_bot_id, leader_session_uid FROM sf_streams WHERE stream_id=?').get(st))
      .toEqual({ leader_bot_id: b.botId, leader_session_uid: b.uid });
  });
});

function uiProject(streamId: string): N1ProjectDetail {
  return { id: 'p', name: '项目甲', description: '', rootPaths: [], archived: false, updatedAt: '2026-01-01T00:00:00Z',
    sessionCount: 2, outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
    streams: [{ streamId, name: '设计线', status: 'active' }, { streamId: 'arch', name: '归档线', status: 'archived' }] };
}
function uiSession(id: string, name: string, roleKey: 'pm' | 'leader' | 'worker', streamId: string | null): N1SessionBinding {
  return { sessionUid: id, hostSessionId: `host-${id}`, name, status: 'idle', botId: `bot-${id}`, botName: `伙伴-${id}`,
    roleKey, roleLabel: roleKey === 'pm' ? '项目经理' : roleKey === 'leader' ? '工作线负责人' : '执行成员',
    roleTitle: roleKey === 'pm' ? '项目经理' : roleKey === 'leader' ? '工作线负责人' : '执行成员',
    streamId, streamName: streamId === 'st' ? '设计线' : null, locationGroup: 'local', deviceId: null,
    executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each', membershipId: `m-${id}` };
}
function uiClient(sessions: N1SessionBinding[]): StageN1ProjectApiClient {
  const p = uiProject('st');
  const catalog: N1DeviceGroup[] = [{ group: 'local', deviceId: null, label: '本设备', online: true,
    executors: [{ kind: 'dsh', label: '原生', models: ['对话一号'], available: true }] }];
  const client: Partial<StageN1ProjectApiClient> = {
    listProjects: vi.fn(async () => [p]), getProject: vi.fn(async () => p),
    listProjectSessions: vi.fn(async () => sessions), getExecutorCatalog: vi.fn(async () => catalog),
    listBots: vi.fn(async () => sessions.map(s => ({ botId: s.botId!, name: s.botName!, description: null, avatarUrl: null }))),
    listCandidateSessions: vi.fn(async () => []), listOutcomes: vi.fn(async () => []),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    updateProjectSession: vi.fn(async (_pid, _uid, patch) => ({ ...sessions[0], ...patch })),
    saveProjectSettings: vi.fn(async (_pid, s) => s),
  };
  return client as StageN1ProjectApiClient;
}

describe('IN-011 项目会话面板：固定三选一岗位、工作线下拉、权限说明与 PM 交接确认', () => {
  async function openEditor(client: StageN1ProjectApiClient) {
    render(createElement(ProjectFollowPage, { client }));
    await screen.findByRole('button', { name: '项目会话' });
    fireEvent.click(screen.getByRole('button', { name: '项目会话' }));
    fireEvent.click(await screen.findByText('剪辑间'));
    await screen.findByLabelText(/位置与执行代理/);
  }

  it('无角色头衔自由文本框；三选一岗位下拉、岗位权限说明、只读会话标题、字号≥15px', async () => {
    const client = uiClient([uiSession('a', '剪辑间', 'worker', null)]);
    await openEditor(client);
    expect(screen.queryByLabelText(/角色头衔/)).toBeNull();
    const role = screen.getByLabelText('项目岗位') as HTMLSelectElement;
    expect(Array.from(role.options).map(o => o.value)).toEqual(['pm', 'leader', 'worker']);
    expect(Array.from(role.options).map(o => o.textContent)).toEqual(['项目经理', '负责人', '执行成员']);
    expect(screen.getByText('岗位权限说明')).toBeTruthy();
    expect(screen.getByText(/按派工执行具体任务并提交交付证据/)).toBeTruthy();
    fireEvent.change(role, { target: { value: 'pm' } });
    expect(screen.getByText(/统筹项目目标、岗位任命与关键裁决/)).toBeTruthy();
    // 会话标题只读展示（跟随宿主会话，不在此处修改）：标题为标题元素，不存在可编辑的同名输入框。
    const sessionTitle = screen.getByRole('heading', { name: '剪辑间' });
    expect(sessionTitle.getAttribute('title')).toBe('会话名称跟随 DSH');
    expect(screen.queryByDisplayValue('剪辑间')).toBeNull();
    const note = screen.getByRole('note', { name: '岗位权限说明' });
    expect(note.style.fontSize).toBe('15px');
  });

  it('选 leader 必选活跃工作线（仅活跃线），保存提交 role+streamId', async () => {
    const client = uiClient([uiSession('a', '剪辑间', 'worker', null)]);
    await openEditor(client);
    const role = screen.getByLabelText('项目岗位') as HTMLSelectElement;
    fireEvent.change(role, { target: { value: 'leader' } });
    const stream = screen.getByLabelText('负责分组') as HTMLSelectElement;
    expect(Array.from(stream.options).map(o => o.textContent)).toContain('设计线');
    expect(Array.from(stream.options).map(o => o.textContent)).not.toContain('归档线');
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(stream, { target: { value: 'st' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledWith('p', 'a', expect.objectContaining({ role: 'leader', streamId: 'st' })));
  });

  it('PM 交接需二次确认：先提示当前项目经理，确认后才提交 confirmPmHandover', async () => {
    const pm = uiSession('pm1', '统筹间', 'pm', null);
    const worker = uiSession('a', '剪辑间', 'worker', null);
    const client = uiClient([pm, worker]);
    await openEditor(client);
    const role = screen.getByLabelText('项目岗位') as HTMLSelectElement;
    fireEvent.change(role, { target: { value: 'pm' } });
    fireEvent.click(screen.getByRole('button', { name: '保存会话设置' }));
    expect(screen.getByText(/当前项目经理是.*统筹间.*确认交接给该成员/)).toBeTruthy();
    expect(client.updateProjectSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认交接并保存' }));
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledWith('p', 'a',
      expect.objectContaining({ role: 'pm', confirmPmHandover: true })));
  });

  it('交接确认展开后不可被普通保存/表单提交绕过，且切到离线位置时确认按钮禁用不可误提交', async () => {
    const pm = uiSession('pm1', '统筹间', 'pm', null);
    const worker = uiSession('a', '剪辑间', 'worker', null);
    const client = uiClient([pm, worker]);
    const baseCatalog = await client.getExecutorCatalog();
    vi.mocked(client.getExecutorCatalog).mockResolvedValue([
      ...baseCatalog,
      { group: 'device', deviceId: 'dev-off', label: '离线电脑', online: false,
        executors: [{ kind: 'dsh', label: '原生', models: ['对话一号'], available: false }] },
    ]);
    await openEditor(client);
    fireEvent.change(screen.getByLabelText('项目岗位'), { target: { value: 'pm' } });

    const normalSave = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    fireEvent.click(normalSave);
    const confirmBtn = screen.getByRole('button', { name: '确认交接并保存' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);
    expect(normalSave.disabled).toBe(true);
    expect(client.updateProjectSession).not.toHaveBeenCalled();

    // Direct form submit (e.g. Enter key) must not bypass the explicit handover confirm button.
    fireEvent.submit(confirmBtn.closest('form')!);
    fireEvent.click(normalSave);
    expect(client.updateProjectSession).not.toHaveBeenCalled();

    const routeSelect = screen.getByLabelText(/位置与执行代理/) as HTMLSelectElement;
    const offlineValue = Array.from(routeSelect.options).find(o => o.textContent?.includes('离线电脑'))!.value;
    const onlineValue = Array.from(routeSelect.options).find(o => !o.disabled && !o.textContent?.includes('离线'))!.value;

    fireEvent.change(routeSelect, { target: { value: offlineValue } });
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(confirmBtn);
    expect(client.updateProjectSession).not.toHaveBeenCalled();

    fireEvent.change(routeSelect, { target: { value: onlineValue } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    expect(client.updateProjectSession).toHaveBeenCalledWith('p', 'a',
      expect.objectContaining({ role: 'pm', confirmPmHandover: true }));
  });

  it('催收设置：项目经理兜底会话下拉只列现任项目经理并提示仅可选现任项目经理', async () => {
    const client = uiClient([uiSession('pm1', '统筹间', 'pm', null), uiSession('a', '剪辑间', 'worker', null)]);
    render(createElement(ProjectFollowPage, { client }));
    await screen.findByRole('button', { name: '催收与设置' });
    fireEvent.click(screen.getByRole('button', { name: '催收与设置' }));
    const select = screen.getByLabelText(/项目经理兜底会话/) as HTMLSelectElement;
    const options = Array.from(select.options).map(o => o.textContent ?? '');
    expect(options.some(t => t.includes('统筹间'))).toBe(true);
    expect(options.some(t => t.includes('剪辑间'))).toBe(false);
    expect(screen.getByText(/仅可选现任项目经理/)).toBeTruthy();
  });
});
