import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { createRouteContext, type PanelRouteDeps } from '../src/host/route-helpers.ts';
import { createN1TurnObserver, handleN1ProjectRoutes } from '../src/host/routes/n1-project-routes.ts';
import type { N1OutcomeItem, N1ProjectDetail, N1SessionBinding, N1PushReceipt } from '../src/shared/stage-n1-contracts.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-n1-api-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');
  const engine = new SuperfishEngine(storage);
  const sent: Array<{ hostSessionId: string; text: string; requestId: string }> = [];
  const observers = new Set<(...args: unknown[]) => unknown>();
  function emit(host: string, type: string, data: unknown, seq = 1) {
    for (const observe of observers) observe({ id: host }, { seq, type, data });
  }
  const deps: PanelRouteDeps = {
    prefix: '/superfish/api', engine, controlDb: db, dataDir: dir, outbox: new EffectsOutbox(),
    ctx: { on(event, listener) {
      expect(event).toBe('session/event');
      observers.add(listener);
      return () => observers.delete(listener);
    } },
    steeringDispatcher: {
      async promptSession(input: typeof sent[number]) {
        sent.push(input);
        if (input.hostSessionId === 'failed') return { ok: false, status: 'failed' };
        emit(input.hostSessionId, 'user/message', { source: { rpcId: input.hostSessionId === 'queued' ? 'other' : input.requestId } });
        return { ok: true, status: 'queued', requestId: input.requestId, hostSessionId: input.hostSessionId };
      },
    } as unknown as PanelRouteDeps['steeringDispatcher'],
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
    expect(r, `${method} ${path}`).toMatchObject({ matched: true, status: 200, json: { ok: true, error: null } });
    return r.json.data;
  }
  function session(id: string, host = 'dsh') {
    const bot = engine.createBot({ name: `伙伴-${id}` }, 'owner');
    if (!bot.ok) throw new Error(bot.message);
    const s = engine.upsertSession({ host, sessionId: id, title: `会话-${id}`, botId: bot.data.botId, status: 'idle', skipAutoMatch: true });
    if (!s.ok) throw new Error(s.message);
    return s.data;
  }
  const project = () => ok<N1ProjectDetail>('POST', '/projects', { name: '产品计划', goal: '交付第一稿' });
  return { dir, db, deps, ok, request, session, sent, project, emit, observers };
}

describe('N1 project API through the panel envelope + real engine and control migrations', () => {
  it('uses the migration chain through 83, is idempotent, enforces checks and foreign keys', () => {
    const { db } = fixture();
    expect(ensureMigrations(db, 'control')).toEqual({ applied: 0, version: 83 });
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(83);
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=76`).get()?.name).toBe('0076_v91_n1_outcome_follow.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=77`).get()?.name).toBe('0077_v92_n1_session_slot_guard.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=78`).get()?.name).toBe('0078_v93_n1_execution_links.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=79`).get()?.name).toBe('0079_v94_artifact_ledger.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=80`).get()?.name).toBe('0080_v95_sidebar_session_notes.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=81`).get()?.name).toBe('0081_v96_w24_path_roots.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=82`).get()?.name).toBe('0082_v97_prompt_catalog.sql');
    expect(db.prepare(`SELECT name FROM sf_migrations WHERE version=83`).get()?.name).toBe('0083_v98_agent_links.sql');
    expect(db.prepare(`SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'sf_agent_link_%' ORDER BY name`)
      .all().map(row => String(row.name))).toEqual([
      'sf_agent_link_bindings', 'sf_agent_link_requests', 'sf_agent_link_targets', 'sf_agent_link_turns',
    ]);
    expect(db.prepare(`SELECT name FROM sqlite_schema WHERE type='index' AND name='idx_sf_agent_link_targets_one_active'`)
      .get()?.name).toBe('idx_sf_agent_link_targets_one_active');
    expect(() => db.prepare('INSERT INTO sf_n1_project_settings(project_id) VALUES (?)').run('missing')).toThrow(/FOREIGN KEY/);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('only handles exact paths, verifies owner before body parsing, and records denied admissions', async () => {
    const { request, db } = fixture();
    for (const [method, path] of [['GET','/bots/abc'],['PATCH','/projects/p/sessions/'],['GET','/projects/p/unknown'],
      ['PUT','/projects/p'],['GET','/projects/p/archive'],['POST','/outcomes/o/ask/extra']]) {
      expect((await request(method!, path!)).matched).toBe(false);
    }
    expect(await request('POST','/projects', [], false)).toMatchObject({ status: 403, json: { ok: false, error: { code: 'OWNER_REQUIRED' } } });
    expect(db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE decision='deny' AND action LIKE 'n1.%'").get()?.n).toBe(1);
    expect((await request('POST','/projects', [])).status).toBe(400);
    expect((await request('GET','/projects/%xx')).status).toBe(400);
    expect((await request('GET','/projects/no-such-project')).status).toBe(404);
    expect(db.prepare('SELECT * FROM sf_projects').all()).toHaveLength(0);
  });

  it('activates goals directly, keeps revisions, renames, archives and restores', async () => {
    const { project, ok, db } = fixture();
    const p = await project();
    expect(p).toMatchObject({ name: '产品计划', goalContent: '交付第一稿', goalVersion: 1, archived: false, sessionCount: 0 });
    const path = `/projects/${p.id}`;
    expect(await ok('PATCH', path, { name: '新项目名' })).toMatchObject({ name: '新项目名' });
    expect(await ok('PUT', `${path}/goal`, { content: '最终目标' })).toEqual({ version: 2 });
    expect(await ok('GET', path)).toMatchObject({ goalVersion: 2, goalContent: '最终目标' });
    expect(db.prepare('SELECT version,status FROM sf_docs WHERE project_id=? ORDER BY version').all(p.id))
      .toEqual([{ version: 1, status: 'removed' }, { version: 2, status: 'active' }]);
    expect(db.prepare('SELECT * FROM sf_goal_proposals WHERE project_id=?').all(p.id)).toHaveLength(0);
    expect(await ok('POST', `${path}/archive`, { archived: true })).toEqual({ archived: true });
    expect(await ok('GET', '/projects')).toMatchObject([{ id: p.id, archived: true }]);
    expect(await ok('POST', `${path}/archive`, { archived: false })).toEqual({ archived: false });
    expect(db.prepare("SELECT * FROM sf_audit WHERE action='n1.goal.save' AND on_behalf_of IS NOT NULL AND delegation_ref IS NOT NULL").all()).toHaveLength(2);
  });

  it('limits library records to the current project and excludes credential metadata', async () => {
    const { project, db, ok } = fixture();
    const a = await project(), b = await project();
    for (const [id, kind, pid] of [['art','artifact',a.id],['doc','document',a.id],['hidden','credential',a.id],['other','document',b.id]]) {
      const meta = JSON.stringify({ title: id, kind, location: 'https://example.org/report', note: '图文资料', state: 'active' });
      db.prepare(`INSERT INTO sf_library_items(id,version,kind,metadata,sealed,identity) VALUES (?,1,?,?,?,?)`)
        .run(id, kind, meta, kind === 'credential' ? 'opaque' : null, id);
      db.prepare('INSERT INTO sf_library_projects(project_id,item_id) VALUES (?,?)').run(pid, id);
    }
    const resources = await ok('GET', `/projects/${a.id}/resources`);
    expect(resources.map((r: {id: string}) => r.id).sort()).toEqual(['art','doc']);
    expect(resources[0]).toMatchObject({ location: 'https://example.org/report', note: '图文资料' });
  });

  it('rejects missing, non-native and archived candidates and rolls back a mixed batch', async () => {
    const { project, ok, request, db, session } = fixture();
    const path = `/projects/${(await project()).id}`;
    session('live'); session('other', 'external'); session('archived');
    db.prepare('UPDATE sf_sessions SET host_archived=1 WHERE session_id=?').run('archived');
    expect(await ok('GET', `${path}/session-candidates`)).toMatchObject([{ hostSessionId: 'live' }]);
    for (const invalid of ['missing','other','archived']) {
      expect((await request('POST', `${path}/sessions`, { hostSessionIds: ['live', invalid] })).status).toBe(400);
      expect(await ok('GET', `${path}/sessions`)).toHaveLength(0);
    }
    expect((await request('POST', `${path}/sessions`, { hostSessionIds: ['live'], shareRule: 'invalid' })).status).toBe(400);
    expect(db.prepare('SELECT * FROM sf_project_memberships').all()).toHaveLength(0);
  });

  it('persists the quartet per session, keeps role independent of display title and never changes global bot placement', async () => {
    const { project, ok, request, db, session } = fixture();
    const path = `/projects/${(await project()).id}`;
    const a = session('native1'), b = session('native2'), c = session('native3');
    db.prepare(`INSERT INTO sf_runtime_nodes(node_id,name,host,ssh_user,work_dir,last_probe_status,created_at,updated_at)
      VALUES ('dev','实验设备','localhost','local','/workspace','ready','now','now')`).run();
    expect((await ok('GET', '/bots/options')).map((v: {botId:string}) => v.botId)).toContain(a.botId);
    const catalog = await ok('GET', '/executor-catalog');
    expect(catalog).toMatchObject([{ group: 'default' }, { group: 'local' }, { group: 'device', deviceId: 'dev', online: true }]);
    expect(catalog[1].executors).toMatchObject([{ kind: 'dsh' }, { kind: 'codex', available: false }, { kind: 'claude', available: false }]);
    expect(await ok('GET', `${path}/settings`)).toEqual({ managerSessionUid: null, maxNudgeRounds: 2 });
    const members = await ok<N1SessionBinding[]>('POST', `${path}/sessions`, { hostSessionIds: ['native1','native2'] });
    expect(members).toHaveLength(2);
    expect(members[0]).toMatchObject({ locationGroup: 'default', executorKind: 'dsh', roleKey: 'worker', shareRule: 'confirm_each' });
    expect(await ok('GET', `${path}/session-candidates`)).toMatchObject([{ hostSessionId: 'native3' }]);
    expect((await ok('GET', path)).sessionCount).toBe(2);
    const ap = `${path}/sessions/${a.sessionUid}`;
    expect(await ok('PATCH', ap, { roleTitle: '项目经理' })).toMatchObject({ roleKey: 'worker' });
    // Only the explicit formal role path grants 项目经理; a read-only roleTitle label cannot.
    const promoted = await ok<N1SessionBinding>('PATCH', ap, { role: 'pm', confirmPmHandover: true });
    expect(promoted.roleKey).toBe('pm');
    const settings = { managerSessionUid: a.sessionUid, maxNudgeRounds: 10 };
    expect(await ok('PUT', `${path}/settings`, settings)).toEqual(settings);
    expect((await ok<N1SessionBinding[]>('GET', `${path}/sessions`)).find(v => v.sessionUid === a.sessionUid)?.roleKey).toBe('pm');
    for (const max of [-1, 11, 3.5, '3', null]) {
      expect((await request('PUT', `${path}/settings`, { ...settings, maxNudgeRounds: max })).status).toBe(400);
    }
    const patch = { botId: c.botId, locationGroup: 'device', deviceId: 'dev', executorKind: 'claude', executorModel: 'model-a', shareRule: 'selected_only' };
    const bp = `${path}/sessions/${b.sessionUid}`;
    const patchedB = await ok<N1SessionBinding>('PATCH', bp, patch);
    expect(patchedB).toMatchObject(patch);
    expect(patchedB).toMatchObject({ roleKey: 'worker', roleTitle: '执行成员', roleLabel: '执行成员' });
    const listedB = (await ok<N1SessionBinding[]>('GET', `${path}/sessions`)).find(v => v.sessionUid === b.sessionUid);
    expect(listedB).toMatchObject(patch);
    expect(listedB).toMatchObject({ roleKey: 'worker', roleTitle: '执行成员', roleLabel: '执行成员' });
    // IN-011: only the explicit role='pm' patch granted a's PM seat; b stays worker and every
    // membership title is the real session-title snapshot (never a free-text role word).
    expect(db.prepare("SELECT role,stream_id,title FROM sf_project_memberships WHERE status='active' ORDER BY title").all())
      .toEqual([{ role: 'pm', stream_id: null, title: '会话-native1' }, { role: 'worker', stream_id: null, title: '会话-native2' }]);
    expect(db.prepare('SELECT bot_id FROM sf_sessions WHERE session_uid=?').get(b.sessionUid)?.bot_id).toBe(c.botId);
    expect(db.prepare('SELECT runtime_node_id FROM sf_bots WHERE bot_id=?').get(c.botId)?.runtime_node_id).toBeNull();
    expect(await ok('DELETE', ap)).toEqual({ unbound: true });
    expect(await ok('GET', `${path}/settings`)).toEqual({ managerSessionUid: null, maxNudgeRounds: 10 });
    expect(db.prepare('SELECT status FROM sf_project_memberships WHERE session_uid=?').get(a.sessionUid)?.status).toBe('inactive');
  });

  it('keeps the frozen create response, records auto-dispatch and reports three distinct ask outcomes', async () => {
    const { session, project, sent, ok, observers, db } = fixture();
    const p = await project();
    const hosts = ['running', 'queued', 'failed'];
    const teamSessionUids = hosts.map(h => session(h).sessionUid);
    await ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: hosts });
    const item = await ok<N1OutcomeItem>('POST', `/projects/${p.id}/outcomes`, { name: '样片', spec: '十秒视频', teamSessionUids: [teamSessionUids[0]] });
    expect(item).not.toHaveProperty('receipt');
    expect(item.status).toBe('running');
    expect(item.events[0]?.text).toContain('1 个已开跑');
    expect(sent[0]?.text).toContain(`成果编号：${item.id}`);
    const result = await ok<{ receipt: N1PushReceipt; outcome: N1OutcomeItem }>('POST', `/outcomes/${item.id}/ask`, {
      text: '缩短片头', targetSessionUids: teamSessionUids, isRevision: true, timecodeSec: 0,
    });
    expect(result.receipt).toMatchObject({ requestedCount: 3, confirmedRunningCount: 1, queuedUnconfirmedCount: 1, failedCount: 1 });
    expect(result.receipt.perSession.map(r => r.status)).toEqual(['running','queued_unconfirmed','failed']);
    expect(result.receipt.honestSummary).toContain('1 个已入队，暂未确认开跑');
    expect(result.outcome.events.at(-1)).toMatchObject({ kind: 'ask', timecodeSec: 0, isRevision: true, targetSessionUids: teamSessionUids });
    expect(sent[1]?.text).toContain('请修改并交付新一版');
    expect(sent[1]?.text).toContain('时间点标记：0s');
    expect(observers.size).toBe(0);
    expect(db.isTransaction).toBe(false);
  });

  it('keeps version and event history after unbinding, organizes alternatives and never deletes host sessions or user files', async () => {
    const { ok, project, db, dir, session, request, sent } = fixture();
    const p = await project();
    const path = `/projects/${p.id}`;
    const uid = session('author').sessionUid;
    await ok('POST', `${path}/sessions`, { hostSessionIds: ['author'] });
    const input = { name: '配图', spec: '黑白', teamSessionUids: [] };
    const item = await ok('POST', `${path}/outcomes`, input);
    expect(item.status).toBe('pending');
    const base = `/outcomes/${item.id}`;
    expect(await ok('PATCH', base, { ...input, spec: '彩色' })).toMatchObject({ spec: '彩色' });
    expect(db.prepare('SELECT original_spec FROM sf_outcome_requests WHERE outcome_id=?').get(item.id)?.original_spec).toBe('黑白');
    const file = join(dir, 'user-document.txt');
    writeFileSync(file, 'preserve');
    const a = await ok('POST', `${base}/intake`, { title: '第一版', kind: 'file', content: file, fromSessionUid: uid });
    expect(a.versions[0]).toMatchObject({ byHostSessionId: 'author', bySessionUid: uid, byBotName: '伙伴-author', uri: file });
    await ok('POST', `${base}/intake`, { title: '第二版', content: '正文' });
    const parallel = await ok('POST', `${base}/organize`, { mode: 'parallel', reason: '比较' });
    expect(parallel.versions[0].groupId).toBe(parallel.versions[1].groupId);
    expect(parallel.versions.map((v: any) => v.versionLabel)).toEqual(['方案 A','方案 B']);
    const linear = await ok('POST', `${base}/organize`, { mode: 'linear' });
    expect(linear.versions[0].groupId).not.toBe(linear.versions[1].groupId);
    expect(linear.versions.map((v: any) => v.versionLabel)).toEqual(['第 1 版','第 2 版']);
    expect((await request('POST', `${base}/accept`, { versionId: 'missing' })).status).toBe(400);
    const versionId = a.versions[0].id;
    const accepted = await ok('POST', `${base}/accept`, { versionId });
    expect(accepted.status).toBe('done');
    expect(accepted.events.at(-1)).toMatchObject({ kind: 'accept', deliveryId: versionId });
    const answer = await ok('POST', `${base}/ask`, { text: '怎么选的？', targetSessionUids: [uid], isRevision: false });
    expect(answer.outcome.status).toBe('done');
    expect(sent.at(-1)?.text).toContain('本次仅了解进展/回答问题，可不改动成果');
    expect(db.prepare('SELECT accepted_version_id FROM sf_outcome_requests').get()?.accepted_version_id).toBe(versionId);
    await ok('DELETE', `${path}/sessions/${uid}`);
    expect((await ok('GET', `${path}/outcomes`))[0]).toMatchObject({ deliveryCount: 2, status: 'done' });
    expect((await ok('GET', '/projects'))[0].outcomeCounts).toEqual({ pending: 0, running: 0, review: 0, blocked: 0, done: 1 });
    expect(await ok('DELETE', path)).toEqual({ deleted: true });
    expect(db.prepare('SELECT * FROM sf_outcome_events').all()).toHaveLength(0);
    expect(db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(uid)).toEqual({ project_id: null });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toHaveLength(0);
    expect(existsSync(file)).toBe(true);
  });

  it('correlates real event shapes, ignores other turns, and accepts only successful present results', async () => {
    const { deps, observers, ok, project, session, sent, emit } = fixture();
    observers.add(createN1TurnObserver(deps));
    const path = `/projects/${(await project()).id}`;
    const uid = session('native').sessionUid;
    await ok('POST', `${path}/sessions`, { hostSessionIds: ['native'] });
    const created = await ok('POST', `${path}/outcomes`, { name: '配图', spec: '图片', teamSessionUids: [uid] });
    expect(sent[0]?.requestId).toMatch(/^n1-/);
    emit('native', 'assistant/message', { message: { content: [{ type: 'text', text: `成果编号：${created.id} 进展：已完成排版` }] } });
    emit('native', 'turn/end', {}, 20);
    await Promise.resolve();
    expect((await ok('GET', `${path}/outcomes`))[0].progressNote).toContain('已完成排版');
    emit('native','turn/start',{});
    emit('native','user/message',{ source: { rpcId: 'other' } });
    emit('native','turn/end',{}, 30);
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    await ok('POST', `/outcomes/${created.id}/ask`, { targetSessionUids: [uid], text: '继续', isRevision: true });
    for (const id of ['bad','good']) {
      emit('native','tool/call',{ name: 'present', callId: id, arguments: { files: [{ path: `/${id}.png` }] } });
      emit('native','tool/result',{ callId: id, isError: id === 'bad' });
    }
    emit('native','turn/end',{}, 40);
    await Promise.resolve();
    expect((await ok('GET', `${path}/outcomes`))[0]).toMatchObject({ status: 'review', deliveryCount: 1, versions: [{ uri: '/good.png', kind: 'image' }] });
  });
  it('allows the same partner BOT to hold multiple sessions with distinct titles and executors', async () => {
    const { project, ok, db, deps } = fixture();
    const engine = deps.engine as SuperfishEngine;
    const p = await project();
    const bot = engine.createBot({ name: '多面手伙伴' }, 'owner');
    if (!bot.ok) throw new Error(bot.message);
    const botId = bot.data.botId;
    for (const id of ['shared-bot-s1', 'shared-bot-s2']) {
      const s = engine.upsertSession({ host: 'dsh', sessionId: id, title: `会话-${id}`, botId, status: 'idle', skipAutoMatch: true });
      if (!s.ok) throw new Error(s.message);
    }
    const bound = await ok<N1SessionBinding[]>('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['shared-bot-s1', 'shared-bot-s2'] });
    expect(bound).toHaveLength(2);
    const [a, b] = bound;
    const aUpd = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.sessionUid)}`, {
      botId, executorKind: 'dsh', executorModel: 'model-visual', locationGroup: 'default',
    });
    const bUpd = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(b.sessionUid)}`, {
      botId, executorKind: 'codex', executorModel: 'gpt-5.2-codex', locationGroup: 'local',
    });
    expect(aUpd.executorModel).toBe('model-visual');
    expect(bUpd.executorModel).toBe('gpt-5.2-codex');
    expect(aUpd.roleKey).toBe('worker');
    expect(aUpd.roleTitle).toBe('执行成员');
    expect(aUpd.name).toBe('会话-shared-bot-s1');
    expect(bUpd.name).toBe('会话-shared-bot-s2');
    expect(aUpd.botId).toBe(botId);
    expect(bUpd.botId).toBe(botId);
    // Reconfiguring the same session updates in place rather than inserting a second active row
    const aV2 = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(a.sessionUid)}`, { executorModel: 'model-visual-v2' });
    expect(aV2.executorModel).toBe('model-visual-v2');
    expect(aV2.roleKey).toBe('worker');
    const rows = db.prepare("SELECT session_uid, role, title, stream_id FROM sf_project_memberships WHERE project_id=? AND status='active' ORDER BY created_at").all(p.id) as any[];
    expect(rows).toHaveLength(2);
    expect(rows.every(r => r.stream_id === null && r.role === 'worker')).toBe(true);
    expect(new Set(rows.map(r => r.session_uid)).size).toBe(2);
    expect(rows.map(r => r.title).sort()).toEqual(['会话-shared-bot-s1', '会话-shared-bot-s2']);
  });

  it('decouples pm permission role from free-text display title (no demotion or self-elevation)', async () => {
    const { project, ok, request, session } = fixture();
    const p = await project();
    const a = session('rt-pm-s1');
    const b = session('rt-pm-s2');
    await ok('POST', `/projects/${p.id}/sessions`, { hostSessionIds: ['rt-pm-s1', 'rt-pm-s2'] });
    const list = await ok<N1SessionBinding[]>('GET', `/projects/${p.id}/sessions`);
    const aUid = list.find(x => x.hostSessionId === 'rt-pm-s1')!.sessionUid;
    const bUid = list.find(x => x.hostSessionId === 'rt-pm-s2')!.sessionUid;
    // Only the explicit formal role path grants 项目经理; managerSessionUid must point at that PM seat.
    const promoted = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(aUid)}`, { role: 'pm', confirmPmHandover: true });
    expect(promoted.roleKey).toBe('pm');
    await ok('PUT', `/projects/${p.id}/settings`, { managerSessionUid: aUid, maxNudgeRounds: 2 });
    // A legacy roleTitle-only patch is a read-only label, not a role change: the PM seat stays pm.
    const renamed = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(aUid)}`, { roleTitle: '总导演' });
    expect(renamed.roleKey).toBe('pm');
    expect(renamed.roleTitle).toBe('项目经理');
    expect(renamed.name).toBe('会话-rt-pm-s1');
    // Non-manager named '项目经理' does not self-elevate to roleKey 'pm'
    const workerNamedPm = await ok<N1SessionBinding>('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(bUid)}`, { roleTitle: '项目经理' });
    expect(workerNamedPm.roleKey).toBe('worker');
    expect(workerNamedPm.roleTitle).toBe('执行成员');
    expect((await request('PATCH', `/projects/${p.id}/sessions/${encodeURIComponent(bUid)}`, { role: '项目经理' })).status).toBe(400);
  });

});
