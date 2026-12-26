// @vitest-environment jsdom
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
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
    expect(Array.from(role.options).map(o => o.textContent)).toEqual(['项目经理', '工作线负责人', '执行成员']);
    expect(screen.getByText('岗位权限说明')).toBeTruthy();
    expect(screen.getByText(/按派工执行具体任务并提交交付证据/)).toBeTruthy();
    fireEvent.change(role, { target: { value: 'pm' } });
    expect(screen.getByText(/统筹项目目标、岗位任命与关键裁决/)).toBeTruthy();
    expect(screen.getByText('会话标题（跟随宿主会话，不在此处修改）')).toBeTruthy();
    expect(screen.queryByDisplayValue('剪辑间')).toBeNull();
    const note = screen.getByRole('note', { name: '岗位权限说明' });
    expect(note.style.fontSize).toBe('15px');
  });

  it('选 leader 必选活跃工作线（仅活跃线），保存提交 role+streamId', async () => {
    const client = uiClient([uiSession('a', '剪辑间', 'worker', null)]);
    await openEditor(client);
    const role = screen.getByLabelText('项目岗位') as HTMLSelectElement;
    fireEvent.change(role, { target: { value: 'leader' } });
    const stream = screen.getByLabelText('所属工作线') as HTMLSelectElement;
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
});
