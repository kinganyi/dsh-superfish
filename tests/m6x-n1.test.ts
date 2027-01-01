import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { N1ProjectFollowService, type N1FollowPorts } from '../src/app/projects/n1-project-follow-service.ts';
import { panelAttribution } from '../src/host/route-helpers.ts';
import type { N1OutcomeItem, N1SessionBinding } from '../src/shared/stage-n1-contracts.ts';
import type { Effect } from '../src/domain/types.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

type PromptInput = Parameters<N1FollowPorts['prompt']>[0];
type PromptResult = Awaited<ReturnType<N1FollowPorts['prompt']>>;
type PromptMode = 'running' | 'queued' | 'failed' | 'throw';
type PromptBehavior = PromptMode | ((input: PromptInput) => PromptMode | PromptResult | Promise<PromptMode | PromptResult>);

function addSession(engine: SuperfishEngine, host: string) {
  const bot = engine.createBot({ name: `伙伴-${host}` }, 'owner');
  if (!bot.ok) throw new Error(bot.message);
  const session = engine.upsertSession({
    host: 'dsh', sessionId: host, title: `会话-${host}`, botId: bot.data.botId, status: 'idle', skipAutoMatch: true,
  });
  if (!session.ok) throw new Error(session.message);
  return session.data;
}

function makeEnv(initial: PromptBehavior = 'running') {
  const dir = mkdtempSync(join(tmpdir(), 'sf-m6x-n1-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');
  const engine = new SuperfishEngine(storage);
  const sent: PromptInput[] = [];
  const flushed: Effect[][] = [];
  const archived = new Set<string>();
  let behavior: PromptBehavior = initial;

  const respond = async (input: PromptInput): Promise<PromptResult> => {
    const raw = typeof behavior === 'function' ? await behavior(input) : behavior;
    if (typeof raw === 'object') return raw;
    if (raw === 'throw') throw new Error('unavailable');
    if (raw === 'failed') return { confirmed: false, status: 'failed', message: '投递失败，请检查会话是否可用' };
    if (raw === 'queued') return { confirmed: false, status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' };
    return { confirmed: true, status: 'running', message: '已确认开跑' };
  };

  const make = (overrides: Partial<N1FollowPorts> = {}) => new N1ProjectFollowService({
    controlDb: db,
    engine,
    actor: panelAttribution(true, 'owner'),
    archived,
    flush: async effects => { flushed.push([...effects]); },
    async prompt(input) {
      sent.push(input);
      if (db.isTransaction) throw new Error('prompt must not run inside a transaction');
      return respond(input);
    },
    ...overrides,
  });
  const service = make();
  const bind = async (pid: string, hosts: string[]): Promise<N1SessionBinding[]> =>
    service.bindProjectSessions(pid, { hostSessionIds: hosts });
  return { dir, db, engine, sent, flushed, archived, make, service, bind, setBehavior: (value: PromptBehavior) => { behavior = value; } };
}

function seedConfig(fx: ReturnType<typeof makeEnv>, pid: string, uid: string, model: string) {
  fx.db.prepare(`INSERT INTO sf_n1_session_exec_config
    (project_id,session_uid,role_title,location_group,executor_kind,executor_model,share_rule)
    VALUES (?,?,'','default','dsh',?,'confirm_each')
    ON CONFLICT(project_id,session_uid) DO UPDATE SET executor_model=excluded.executor_model`).run(pid, uid, model);
}

function addStream(fx: ReturnType<typeof makeEnv>, pid: string, name: string) {
  const stream = fx.engine.createStream({ projectKey: pid, name, actorId: 'owner' });
  if (!stream.ok) throw new Error(stream.message);
  return stream.data.streamId;
}

function unbindEvidence(fx: ReturnType<typeof makeEnv>, uid: string) {
  return {
    memberships: fx.db.prepare(`SELECT membership_id,project_id,stream_id,session_uid,role,status,binding_epoch,updated_at
      FROM sf_project_memberships ORDER BY membership_id`).all(),
    streams: fx.db.prepare(`SELECT stream_id,project_id,name,leader_bot_id,leader_session_uid,status
      FROM sf_streams ORDER BY stream_id`).all(),
    session: fx.db.prepare(`SELECT session_uid,project_id,stream_id,status,close_reason,last_seen_at
      FROM sf_sessions WHERE session_uid=?`).get(uid),
    presence: fx.db.prepare(`SELECT session_uid,project_id,bot_id,status,updated_at
      FROM sf_session_presence WHERE session_uid=?`).get(uid),
    configs: fx.db.prepare(`SELECT project_id,session_uid,role_title,location_group,device_id,executor_kind,executor_model,share_rule
      FROM sf_n1_session_exec_config WHERE session_uid=? ORDER BY project_id`).all(uid),
    settings: fx.db.prepare(`SELECT project_id,manager_session_uid,max_nudge_rounds FROM sf_n1_project_settings ORDER BY project_id`).all(),
    outcomes: fx.db.prepare(`SELECT outcome_id,team_session_uids_json,status FROM sf_outcome_requests ORDER BY outcome_id`).all(),
    audits: fx.db.prepare(`SELECT COUNT(*) AS n FROM sf_audit WHERE action IN ('n1.sessions.unbind','session.unclaimed')`).get(),
    events: fx.db.prepare(`SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'`).get(),
  };
}

describe('N1 session unbind ownership and idempotency', () => {
  it('first unbind clears seat, exec config, manager pointer and recipients in one audited transaction', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '归属甲' })).id;
    addSession(fx.engine, 'unbind-first');
    const [binding] = await fx.bind(pid, ['unbind-first']);
    const uid = binding.sessionUid;
    fx.service.saveProjectSettings(pid, { managerSessionUid: uid, maxNudgeRounds: 2 });
    fx.service.updateProjectSession(pid, uid, { executorKind: 'dsh', executorModel: 'model-a', shareRule: 'selected_only' });
    const outcome = await fx.service.createOutcome(pid, { name: '需求', spec: '保留记录', teamSessionUids: [] });
    fx.service.updateOutcomeRequirement(outcome.id, { name: '需求', spec: '保留记录', teamSessionUids: [uid] });

    const flushesBefore = fx.flushed.length;
    const result = await fx.service.unbindProjectSession(pid, uid);
    expect(result).toEqual({ unbound: true });
    expect(result).not.toHaveProperty('already');
    expect(fx.service.listProjectSessions(pid)).toEqual([]);
    expect(fx.db.prepare('SELECT status FROM sf_project_memberships WHERE project_id=? AND session_uid=?').get(pid, uid))
      .toEqual({ status: 'inactive' });
    expect(fx.db.prepare('SELECT project_id,stream_id FROM sf_sessions WHERE session_uid=?').get(uid))
      .toEqual({ project_id: null, stream_id: null });
    expect(fx.db.prepare('SELECT COUNT(*) AS n FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?').get(pid, uid))
      .toEqual({ n: 0 });
    expect(fx.service.getProjectSettings(pid).managerSessionUid).toBeNull();
    expect(fx.db.prepare('SELECT team_session_uids_json FROM sf_outcome_requests WHERE outcome_id=?').get(outcome.id))
      .toEqual({ team_session_uids_json: '[]' });
    expect(fx.db.prepare(`SELECT actor_kind,actor_id,on_behalf_of,recorded_by,delegation_ref,decision,target_kind,target_id
      FROM sf_audit WHERE action='n1.sessions.unbind'`).all()).toEqual([{
      actor_kind: 'human', actor_id: 'owner', on_behalf_of: 'human:owner', recorded_by: 'panel:http',
      delegation_ref: 'human_gate:owner_panel', decision: 'allow', target_kind: 'project', target_id: pid,
    }]);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get()).toEqual({ n: 1 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action='session.unclaimed' AND decision='allow'").get())
      .toEqual({ n: 1 });
    expect(fx.flushed).toHaveLength(flushesBefore + 1);
    expect(fx.flushed.at(-1)?.some(effect => effect.kind === 'refresh_panel')).toBe(true);
    expect(fx.db.isTransaction).toBe(false);
  });

  it('repeated unbind is an idempotent no-op that writes no event, audit or state', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '幂等项目' })).id;
    addSession(fx.engine, 'unbind-repeat');
    const [binding] = await fx.bind(pid, ['unbind-repeat']);
    const uid = binding.sessionUid;
    expect(await fx.service.unbindProjectSession(pid, uid)).toEqual({ unbound: true });
    const snapshot = () => ({
      membership: fx.db.prepare('SELECT status,binding_epoch,updated_at FROM sf_project_memberships WHERE membership_id=?')
        .get(binding.membershipId),
      session: fx.db.prepare('SELECT project_id,stream_id,status,last_seen_at FROM sf_sessions WHERE session_uid=?').get(uid),
      events: fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get(),
      audits: fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action IN ('n1.sessions.unbind','session.unclaimed')").get(),
      flushed: fx.flushed.length,
    });
    const before = snapshot();
    expect(await fx.service.unbindProjectSession(pid, uid)).toEqual({ unbound: true, already: true });
    expect(snapshot()).toEqual(before);
    expect(fx.service.listProjectSessions(pid)).toEqual([]);
  });

  it('rejects unknown session and missing project; rejects cross-project and stale DELETE after rebinding elsewhere', async () => {
    const fx = makeEnv();
    const pidA = (await fx.service.createProject({ name: '甲项目' })).id;
    const pidB = (await fx.service.createProject({ name: '乙项目' })).id;
    addSession(fx.engine, 'cross-host');
    const [binding] = await fx.bind(pidA, ['cross-host']);
    const uid = binding.sessionUid;

    await expect(fx.service.unbindProjectSession(pidA, 'ses_missing')).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND', status: 404 });
    await expect(fx.service.unbindProjectSession('prj_missing', uid)).rejects
      .toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    await expect(fx.service.unbindProjectSession(pidB, uid)).rejects
      .toMatchObject({ code: 'SESSION_BOUND_ELSEWHERE', status: 409 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action IN ('n1.sessions.unbind','session.unclaimed')").get())
      .toEqual({ n: 0 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get()).toEqual({ n: 0 });
    expect(fx.service.listProjectSessions(pidA)).toMatchObject([{ sessionUid: uid, roleKey: 'worker' }]);

    expect(await fx.service.unbindProjectSession(pidA, uid)).toEqual({ unbound: true });
    const [rebound] = await fx.bind(pidB, ['cross-host']);
    expect(rebound.sessionUid).toBe(uid);
    await expect(fx.service.unbindProjectSession(pidA, uid)).rejects
      .toMatchObject({ code: 'SESSION_BOUND_ELSEWHERE', status: 409 });
    expect(fx.service.listProjectSessions(pidA)).toEqual([]);
    expect(fx.service.listProjectSessions(pidB)).toMatchObject([{ sessionUid: uid, roleKey: 'worker' }]);
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(uid)).toEqual({ project_id: pidB });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid=? AND status='active' AND project_id=?")
      .get(uid, pidB)).toEqual({ n: 1 });
  });

  it('treats a PM-handover retired old seat as already unbound, while a ghost row still performs the real unbind', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '交接项目' })).id;
    addSession(fx.engine, 'pm-old');
    addSession(fx.engine, 'pm-new');
    addSession(fx.engine, 'ghost');
    const [oldB, newB, ghostB] = await fx.bind(pid, ['pm-old', 'pm-new', 'ghost']);
    await fx.service.updateProjectSession(pid, oldB.sessionUid, { role: 'pm', confirmPmHandover: true });
    await fx.service.updateProjectSession(pid, newB.sessionUid, { role: 'pm', confirmPmHandover: true });

    expect(fx.service.listProjectSessions(pid).find(row => row.sessionUid === oldB.sessionUid)).toBeUndefined();
    expect(fx.db.prepare('SELECT project_id,status,close_reason FROM sf_sessions WHERE session_uid=?').get(oldB.sessionUid))
      .toMatchObject({ project_id: null, status: 'closed', close_reason: 'membership_rebound' });
    // Stale UI snapshot still points at the retired PM session: idempotent success, never 400.
    expect(await fx.service.unbindProjectSession(pid, oldB.sessionUid)).toEqual({ unbound: true, already: true });

    // Ghost: sf_sessions.project_id still names this project but no active seat exists.
    fx.db.prepare("UPDATE sf_project_memberships SET status='inactive' WHERE project_id=? AND session_uid=?")
      .run(pid, ghostB.sessionUid);
    const ghostRow = fx.service.listProjectSessions(pid).find(row => row.sessionUid === ghostB.sessionUid)!;
    expect(ghostRow.membershipId).toBeNull();
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(ghostB.sessionUid))
      .toEqual({ project_id: pid });
    expect(await fx.service.unbindProjectSession(pid, ghostB.sessionUid)).toEqual({ unbound: true });
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(ghostB.sessionUid))
      .toEqual({ project_id: null });
    expect(await fx.service.unbindProjectSession(pid, ghostB.sessionUid)).toEqual({ unbound: true, already: true });
    expect(fx.service.listProjectSessions(pid)).toMatchObject([{ sessionUid: newB.sessionUid, roleKey: 'pm' }]);
  });

  it('archived sessions are labelled as history only: hostArchived is a real signal, roles stay, explicit unbind still works', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '归档项目' })).id;
    addSession(fx.engine, 'arch-db');
    addSession(fx.engine, 'arch-live');
    const [dbBinding, liveBinding] = await fx.bind(pid, ['arch-db', 'arch-live']);
    const outcome = await fx.service.createOutcome(pid, { name: '约定', spec: '保留', teamSessionUids: [] });
    fx.service.updateOutcomeRequirement(outcome.id, {
      name: '约定', spec: '保留', teamSessionUids: [dbBinding.sessionUid, liveBinding.sessionUid],
    });
    expect(fx.service.listProjectSessions(pid).every(row => row.hostArchived === undefined)).toBe(true);

    const archived = fx.engine.markSessionHostFlags('arch-db', { archived: true });
    expect(archived.ok).toBe(true);
    fx.archived.add('arch-live');
    const listed = fx.service.listProjectSessions(pid);
    expect(listed).toHaveLength(2);
    expect(listed.find(row => row.sessionUid === dbBinding.sessionUid)).toMatchObject({
      status: 'archived', hostArchived: true, roleKey: 'worker', membershipId: dbBinding.membershipId,
    });
    expect(listed.find(row => row.sessionUid === liveBinding.sessionUid)).toMatchObject({
      status: 'archived', hostArchived: true, roleKey: 'worker',
    });
    // Archive alone never withdraws the seats or rewrites the requirement recipients.
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid IN (?,?) AND status='active'")
      .get(dbBinding.sessionUid, liveBinding.sessionUid)).toEqual({ n: 2 });
    expect(fx.db.prepare("SELECT role FROM sf_project_memberships WHERE session_uid=? AND status='active'").get(dbBinding.sessionUid))
      .toEqual({ role: 'worker' });
    expect(fx.db.prepare('SELECT team_session_uids_json FROM sf_outcome_requests WHERE outcome_id=?').get(outcome.id))
      .toEqual({ team_session_uids_json: JSON.stringify([dbBinding.sessionUid, liveBinding.sessionUid]) });
    // Archived still bound → a real unbind, not an "already" no-op.
    expect(await fx.service.unbindProjectSession(pid, dbBinding.sessionUid)).toEqual({ unbound: true });
    expect(await fx.service.unbindProjectSession(pid, liveBinding.sessionUid)).toEqual({ unbound: true });
    expect(fx.service.listProjectSessions(pid)).toEqual([]);
  });

  it('authorization is checked before any project or session lookup and writes nothing', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '鉴权项目' })).id;
    addSession(fx.engine, 'auth-host');
    const [binding] = await fx.bind(pid, ['auth-host']);
    for (const actor of [panelAttribution(false, 'owner'), panelAttribution(true, 'someone-else'), undefined]) {
      const denied = fx.make({ actor });
      await expect(denied.unbindProjectSession(pid, binding.sessionUid)).rejects
        .toMatchObject({ code: 'OWNER_REQUIRED', status: 403 });
      await expect(denied.unbindProjectSession('prj_missing', 'ses_missing')).rejects
        .toMatchObject({ code: 'OWNER_REQUIRED', status: 403 });
    }
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action IN ('n1.sessions.unbind','session.unclaimed')").get())
      .toEqual({ n: 0 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get()).toEqual({ n: 0 });
    expect(fx.service.listProjectSessions(pid)).toMatchObject([{ sessionUid: binding.sessionUid, roleKey: 'worker' }]);
  });

  it('rolls back the whole unbind transaction when unclaim fails (no partial seat/config/audit change)', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '回滚项目' })).id;
    addSession(fx.engine, 'rollback-host');
    const [binding] = await fx.bind(pid, ['rollback-host']);
    const uid = binding.sessionUid;
    fx.service.saveProjectSettings(pid, { managerSessionUid: uid, maxNudgeRounds: 2 });
    fx.service.updateProjectSession(pid, uid, { executorModel: 'model-x' });
    const outcome = await fx.service.createOutcome(pid, { name: '约定', spec: '保留', teamSessionUids: [] });
    fx.service.updateOutcomeRequirement(outcome.id, { name: '约定', spec: '保留', teamSessionUids: [uid] });
    const failing = fx.make({
      engine: {
        unclaimSessionFromProject: () => ({ ok: false, code: 'UNCLAIM_FAILED', message: '模拟解绑失败', effects: [] }),
      } as unknown as N1FollowPorts['engine'],
    });
    const flushesBefore = fx.flushed.length;
    await expect(failing.unbindProjectSession(pid, uid)).rejects.toMatchObject({ code: 'UNCLAIM_FAILED', status: 409 });
    expect(fx.service.listProjectSessions(pid)).toMatchObject([{ sessionUid: uid, roleKey: 'worker' }]);
    expect(fx.db.prepare('SELECT status FROM sf_project_memberships WHERE membership_id=?').get(binding.membershipId))
      .toEqual({ status: 'active' });
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(uid)).toEqual({ project_id: pid });
    expect(fx.db.prepare('SELECT COUNT(*) AS n FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?').get(pid, uid))
      .toEqual({ n: 1 });
    expect(fx.service.getProjectSettings(pid).managerSessionUid).toBe(uid);
    expect(fx.db.prepare('SELECT team_session_uids_json FROM sf_outcome_requests WHERE outcome_id=?').get(outcome.id))
      .toEqual({ team_session_uids_json: JSON.stringify([uid]) });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action='n1.sessions.unbind'").get()).toEqual({ n: 0 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get()).toEqual({ n: 0 });
    expect(fx.flushed).toHaveLength(flushesBefore);
    expect(fx.db.isTransaction).toBe(false);
  });

  it('concurrent unbinds from two service instances run the real unbind once and answer the other idempotently', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '并发项目' })).id;
    addSession(fx.engine, 'race-host');
    const [binding] = await fx.bind(pid, ['race-host']);
    const other = fx.make();
    const flushesBefore = fx.flushed.length;
    const results = await Promise.all([
      fx.service.unbindProjectSession(pid, binding.sessionUid),
      other.unbindProjectSession(pid, binding.sessionUid),
    ]);
    expect(results.filter(result => result.already === true)).toHaveLength(1);
    expect(results.filter(result => result.already === undefined)).toHaveLength(1);
    expect(results.every(result => result.unbound === true)).toBe(true);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_events WHERE type='session.unclaimed'").get()).toEqual({ n: 1 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_audit WHERE action='n1.sessions.unbind'").get()).toEqual({ n: 1 });
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid=? AND status='active'")
      .get(binding.sessionUid)).toEqual({ n: 0 });
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(binding.sessionUid)).toEqual({ project_id: null });
    expect(fx.flushed).toHaveLength(flushesBefore + 1);
  });

  it('dirty ownership A→B (project_id here, active seat elsewhere) is rejected with zero writes on either side', async () => {
    const fx = makeEnv();
    const pidA = (await fx.service.createProject({ name: '归属甲' })).id;
    const pidB = (await fx.service.createProject({ name: '归属乙' })).id;
    addSession(fx.engine, 'dirty-a');
    const [binding] = await fx.bind(pidA, ['dirty-a']);
    const uid = binding.sessionUid;
    await fx.service.updateProjectSession(pidA, uid, { executorModel: 'model-a' });
    // Active seat moves to B while the session pointer still names A.
    fx.db.prepare("UPDATE sf_project_memberships SET project_id=? WHERE project_id=? AND session_uid=? AND status='active'")
      .run(pidB, pidA, uid);
    seedConfig(fx, pidB, uid, 'model-b');
    const before = unbindEvidence(fx, uid);
    const error = await fx.service.unbindProjectSession(pidA, uid).catch(caught => caught);
    expect(error).toMatchObject({ code: 'SESSION_OWNERSHIP_CONFLICT', status: 409 });
    expect(String(error.message)).not.toContain(pidB);
    expect(String(error.message)).not.toContain('归属乙');
    expect(unbindEvidence(fx, uid)).toEqual(before);
    expect(fx.db.prepare("SELECT COUNT(*) AS n FROM sf_project_memberships WHERE session_uid=? AND status='active' AND project_id=?")
      .get(uid, pidB)).toEqual({ n: 1 });
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(uid)).toEqual({ project_id: pidA });
    expect(fx.db.prepare('SELECT COUNT(*) AS n FROM sf_n1_session_exec_config WHERE session_uid=?').get(uid)).toEqual({ n: 2 });
  });

  it('dirty ownership B→A (active seat here, project_id elsewhere) is rejected with zero writes and works after repair', async () => {
    const fx = makeEnv();
    const pidA = (await fx.service.createProject({ name: '归属甲' })).id;
    const pidB = (await fx.service.createProject({ name: '归属乙' })).id;
    addSession(fx.engine, 'dirty-b');
    const [binding] = await fx.bind(pidA, ['dirty-b']);
    const uid = binding.sessionUid;
    await fx.service.updateProjectSession(pidA, uid, { executorModel: 'model-a' });
    fx.db.prepare('UPDATE sf_sessions SET project_id=? WHERE session_uid=?').run(pidB, uid);
    seedConfig(fx, pidB, uid, 'model-b');
    const before = unbindEvidence(fx, uid);
    const error = await fx.service.unbindProjectSession(pidA, uid).catch(caught => caught);
    expect(error).toMatchObject({ code: 'SESSION_OWNERSHIP_CONFLICT', status: 409 });
    expect(String(error.message)).not.toContain(pidB);
    expect(String(error.message)).not.toContain('归属乙');
    expect(unbindEvidence(fx, uid)).toEqual(before);

    // Repairing the foreign pointer lets the same request perform exactly one real unbind.
    fx.db.prepare('UPDATE sf_sessions SET project_id=? WHERE session_uid=?').run(pidA, uid);
    expect(await fx.service.unbindProjectSession(pidA, uid)).toEqual({ unbound: true });
    expect(fx.service.listProjectSessions(pidA)).toEqual([]);
    expect(fx.db.prepare('SELECT COUNT(*) AS n FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?')
      .get(pidA, uid)).toEqual({ n: 0 });
    expect(fx.db.prepare('SELECT executor_model FROM sf_n1_session_exec_config WHERE project_id=? AND session_uid=?')
      .get(pidB, uid)).toEqual({ executor_model: 'model-b' });
  });

  it('a leader mirror in another project blocks unbind instead of letting unclaim clear it', async () => {
    const fx = makeEnv();
    const pidA = (await fx.service.createProject({ name: '归属甲' })).id;
    const pidB = (await fx.service.createProject({ name: '归属乙' })).id;
    addSession(fx.engine, 'leader-ref');
    const [binding] = await fx.bind(pidA, ['leader-ref']);
    const uid = binding.sessionUid;
    await fx.service.updateProjectSession(pidA, uid, { executorModel: 'model-a' });
    const streamB = addStream(fx, pidB, '乙线');
    fx.db.prepare('UPDATE sf_streams SET leader_bot_id=?,leader_session_uid=? WHERE stream_id=?')
      .run(binding.botId, uid, streamB);
    const before = unbindEvidence(fx, uid);
    const error = await fx.service.unbindProjectSession(pidA, uid).catch(caught => caught);
    expect(error).toMatchObject({ code: 'SESSION_OWNERSHIP_CONFLICT', status: 409 });
    expect(String(error.message)).not.toContain(pidB);
    expect(String(error.message)).not.toContain('乙线');
    expect(unbindEvidence(fx, uid)).toEqual(before);
    expect(fx.db.prepare('SELECT leader_session_uid,leader_bot_id FROM sf_streams WHERE stream_id=?').get(streamB))
      .toEqual({ leader_session_uid: uid, leader_bot_id: binding.botId });
  });

  it('foreign presence and stream pointers also block unbind instead of being cleared globally', async () => {
    const fx = makeEnv();
    const pidA = (await fx.service.createProject({ name: '归属甲' })).id;
    const pidB = (await fx.service.createProject({ name: '归属乙' })).id;
    addSession(fx.engine, 'presence-dirty');
    addSession(fx.engine, 'stream-dirty');
    const [presenceBinding, streamBinding] = await fx.bind(pidA, ['presence-dirty', 'stream-dirty']);

    fx.db.prepare(`INSERT INTO sf_session_presence(session_uid,project_id,bot_id,last_activity_at,updated_at)
      VALUES (?,?,?,?,?)`).run(presenceBinding.sessionUid, pidB, presenceBinding.botId,
      '2026-12-31T00:00:00.000Z', '2026-12-31T00:00:00.000Z');
    const presenceBefore = unbindEvidence(fx, presenceBinding.sessionUid);
    const presenceError = await fx.service.unbindProjectSession(pidA, presenceBinding.sessionUid).catch(caught => caught);
    expect(presenceError).toMatchObject({ code: 'SESSION_OWNERSHIP_CONFLICT', status: 409 });
    expect(unbindEvidence(fx, presenceBinding.sessionUid)).toEqual(presenceBefore);

    const streamB = addStream(fx, pidB, '乙线2');
    fx.db.prepare('UPDATE sf_sessions SET stream_id=? WHERE session_uid=?').run(streamB, streamBinding.sessionUid);
    const streamBefore = unbindEvidence(fx, streamBinding.sessionUid);
    const streamError = await fx.service.unbindProjectSession(pidA, streamBinding.sessionUid).catch(caught => caught);
    expect(streamError).toMatchObject({ code: 'SESSION_OWNERSHIP_CONFLICT', status: 409 });
    expect(unbindEvidence(fx, streamBinding.sessionUid)).toEqual(streamBefore);
  });

  it('normalizes padded project/session identifiers and rejects blank or unknown ids without writes', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '规范化项目' })).id;
    addSession(fx.engine, 'norm-host');
    const [binding] = await fx.bind(pid, ['norm-host']);
    const uid = binding.sessionUid;
    const before = unbindEvidence(fx, uid);
    await expect(fx.service.unbindProjectSession(pid, '   ')).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND', status: 404 });
    await expect(fx.service.unbindProjectSession(`  ${pid}  `, '   ')).rejects
      .toMatchObject({ code: 'SESSION_NOT_FOUND', status: 404 });
    await expect(fx.service.unbindProjectSession('   ', uid)).rejects
      .toMatchObject({ code: 'PROJECT_NOT_FOUND', status: 404 });
    expect(unbindEvidence(fx, uid)).toEqual(before);

    expect(await fx.service.unbindProjectSession(`  ${pid}  `, `  ${uid}  `)).toEqual({ unbound: true });
    expect(fx.service.listProjectSessions(pid)).toEqual([]);
    expect(fx.db.prepare("SELECT target_id,actor_id FROM sf_audit WHERE action='n1.sessions.unbind'").get())
      .toEqual({ target_id: pid, actor_id: 'owner' });
    expect(fx.db.prepare('SELECT project_id FROM sf_sessions WHERE session_uid=?').get(uid)).toEqual({ project_id: null });
    expect(await fx.service.unbindProjectSession(pid, `  ${uid}  `)).toEqual({ unbound: true, already: true });
  });
});

describe('N1 outcome creation initial receipt', () => {
  it('saves with no recipient as pending without initialReceipt or any delivery; editing never dispatches', async () => {
    const fx = makeEnv();
    const pid = (await fx.service.createProject({ name: '仅保存项目' })).id;
    const created = await fx.service.createOutcome(pid, { name: '仅保存', spec: '这次先不投递', teamSessionUids: [] });
    expect(created).toMatchObject({ status: 'pending', teamSessionUids: [], deliveryCount: 0, nudgeCount: 0 });
    expect(created).not.toHaveProperty('initialReceipt');
    expect(created).not.toHaveProperty('receipt');
    expect(fx.sent).toHaveLength(0);
    expect(fx.db.prepare(`SELECT r.status,e.dispatch_json FROM sf_outcome_requests r
      JOIN sf_outcome_events e ON e.outcome_id=r.outcome_id WHERE r.outcome_id=?`).get(created.id))
      .toEqual({ status: 'pending', dispatch_json: null });

    const edited = fx.service.updateOutcomeRequirement(created.id, { name: '仅保存改', spec: '更新约定', teamSessionUids: [] });
    expect(edited.status).toBe('pending');
    expect(edited).not.toHaveProperty('initialReceipt');
    expect(fx.sent).toHaveLength(0);
    const listed = fx.service.listOutcomes(pid).find(item => item.id === created.id)!;
    expect(listed.status).toBe('pending');
    expect(listed).not.toHaveProperty('initialReceipt');
  });

  it('confirmed running: single real send, initialReceipt echoes the recorded event, later reads keep status only', async () => {
    const fx = makeEnv('running');
    const pid = (await fx.service.createProject({ name: '运行项目' })).id;
    addSession(fx.engine, 'run-host');
    const [binding] = await fx.bind(pid, ['run-host']);
    const created = await fx.service.createOutcome(pid, {
      name: '样片', spec: '十秒视频', teamSessionUids: [binding.sessionUid],
    });
    expect(created).toMatchObject({ status: 'running', teamSessionUids: [binding.sessionUid], deliveryCount: 0 });
    expect(created).not.toHaveProperty('receipt');
    expect(created.initialReceipt).toMatchObject({
      requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0,
      perSession: [{ sessionUid: binding.sessionUid, status: 'running', message: '已确认开跑' }],
    });
    expect(created.initialReceipt?.honestSummary).toContain('1 个已开跑');
    expect(fx.sent).toHaveLength(1);
    expect(fx.sent[0]?.hostSessionId).toBe('run-host');
    expect(fx.sent[0]?.text).toContain(`成果编号：${created.id}`);

    const event = fx.db.prepare(`SELECT event_id,text,dispatch_json FROM sf_outcome_events
      WHERE outcome_id=? AND kind='requirement'`).get(created.id) as { event_id: string; text: string; dispatch_json: string };
    expect(event.text).toContain('共选 1 个会话：1 个已开跑');
    const dispatch = JSON.parse(event.dispatch_json) as Array<{ uid: string; requestId: string; status: string }>;
    expect(dispatch).toHaveLength(1);
    expect(dispatch[0]).toMatchObject({ uid: binding.sessionUid, status: 'running', requestId: fx.sent[0]!.requestId });
    expect(created.events[0]?.id).toBe(event.event_id);
    expect(created.events[0]?.text).toBe(event.text);

    const listed = fx.service.listOutcomes(pid).find(item => item.id === created.id)!;
    expect(listed.status).toBe('running');
    expect(listed).not.toHaveProperty('initialReceipt');
    expect(Object.keys(listed)).toEqual(expect.arrayContaining([
      'id', 'projectId', 'name', 'spec', 'status', 'teamSessionUids', 'versions', 'events',
      'deliveryCount', 'nudgeCount', 'maxNudgeRounds', 'blockReason', 'progressNote', 'updatedAt',
    ]));
  });

  it('queued-unconfirmed and failed creations stay pending, report honestly, and never retry delivery', async () => {
    const fx = makeEnv('queued');
    const pid = (await fx.service.createProject({ name: '未确认项目' })).id;
    addSession(fx.engine, 'queued-host');
    addSession(fx.engine, 'failed-host');
    await fx.bind(pid, ['queued-host', 'failed-host']);
    const bindings = fx.service.listProjectSessions(pid);
    const queuedUid = bindings.find(row => row.hostSessionId === 'queued-host')!.sessionUid;
    const failedUid = bindings.find(row => row.hostSessionId === 'failed-host')!.sessionUid;

    const queued = await fx.service.createOutcome(pid, { name: '排队', spec: '等待确认', teamSessionUids: [queuedUid] });
    expect(queued.status).toBe('pending');
    expect(queued.initialReceipt).toEqual({
      requestedCount: 1, confirmedRunningCount: 0, queuedUnconfirmedCount: 1, failedCount: 0,
      perSession: [{ sessionUid: queuedUid, status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' }],
      honestSummary: '共选 1 个会话：1 个已入队，暂未确认开跑',
    });
    expect(fx.sent).toHaveLength(1);
    const listedQueued = fx.service.listOutcomes(pid).find(item => item.id === queued.id)!;
    expect(listedQueued.status).toBe('pending');
    expect(listedQueued).not.toHaveProperty('initialReceipt');

    fx.sent.length = 0;
    fx.setBehavior(() => 'failed');
    const failed = await fx.service.createOutcome(pid, { name: '失败', spec: '明确报错', teamSessionUids: [failedUid] });
    expect(failed.status).toBe('pending');
    expect(failed.initialReceipt).toEqual({
      requestedCount: 1, confirmedRunningCount: 0, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: [{ sessionUid: failedUid, status: 'failed', message: '投递失败，请检查会话是否可用' }],
      honestSummary: '共选 1 个会话：1 个投递失败',
    });
    expect(failed.events[0]?.text).toContain('共选 1 个会话：1 个投递失败');
    expect(fx.sent).toHaveLength(1);
    expect(fx.sent[0]?.hostSessionId).toBe('failed-host');
    expect(fx.db.prepare('SELECT COUNT(*) AS n FROM sf_outcome_events WHERE outcome_id=?').get(failed.id)).toEqual({ n: 1 });
    expect(fx.service.listOutcomes(pid).find(item => item.id === failed.id)?.status).toBe('pending');
  });

  it('partial failure: one confirmed seat promotes running, each recipient gets exactly one attempt', async () => {
    const fx = makeEnv(input => input.hostSessionId === 'ok-host' ? 'running' : 'failed');
    const pid = (await fx.service.createProject({ name: '混合项目' })).id;
    addSession(fx.engine, 'ok-host');
    addSession(fx.engine, 'bad-host');
    await fx.bind(pid, ['ok-host', 'bad-host']);
    const bindings = fx.service.listProjectSessions(pid);
    const okUid = bindings.find(row => row.hostSessionId === 'ok-host')!.sessionUid;
    const badUid = bindings.find(row => row.hostSessionId === 'bad-host')!.sessionUid;
    const created = await fx.service.createOutcome(pid, { name: '混合', spec: '部分失败', teamSessionUids: [okUid, badUid] });
    expect(created.status).toBe('running');
    expect(created.initialReceipt).toEqual({
      requestedCount: 2, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: [
        { sessionUid: okUid, status: 'running', message: '已确认开跑' },
        { sessionUid: badUid, status: 'failed', message: '投递失败，请检查会话是否可用' },
      ],
      honestSummary: '共选 2 个会话：1 个已开跑，1 个投递失败',
    });
    expect(fx.sent).toHaveLength(2);
    expect(fx.sent.map(input => input.hostSessionId).sort()).toEqual(['bad-host', 'ok-host']);
    expect(new Set(fx.sent.map(input => input.requestId)).size).toBe(2);
    expect(created.events[0]?.text).toContain('共选 2 个会话：1 个已开跑，1 个投递失败');
  });

  it('archived recipient fails the pre-check honestly with zero host calls and leaves the outcome pending', async () => {
    const fx = makeEnv('running');
    const pid = (await fx.service.createProject({ name: '归档收件项目' })).id;
    addSession(fx.engine, 'arch-target');
    const [binding] = await fx.bind(pid, ['arch-target']);
    fx.archived.add('arch-target');
    const created = await fx.service.createOutcome(pid, {
      name: '归档目标', spec: '不应投递', teamSessionUids: [binding.sessionUid],
    });
    expect(created.status).toBe('pending');
    expect(created.initialReceipt).toEqual({
      requestedCount: 1, confirmedRunningCount: 0, queuedUnconfirmedCount: 0, failedCount: 1,
      perSession: [{ sessionUid: binding.sessionUid, status: 'failed', message: '会话已归档或不可用，未投递' }],
      honestSummary: '共选 1 个会话：1 个投递失败',
    });
    expect(fx.sent).toHaveLength(0);
    expect(created.events[0]?.text).toContain('共选 1 个会话：1 个投递失败');
  });

  it('keeps a already-saved status untouched on read/edit and never backfills initialReceipt', async () => {
    const fx = makeEnv('running');
    const pid = (await fx.service.createProject({ name: '旧记录项目' })).id;
    const created = await fx.service.createOutcome(pid, { name: '旧记录', spec: '历史状态', teamSessionUids: [] });
    // Simulate a pre-existing row saved by the old build with a running status.
    fx.db.prepare("UPDATE sf_outcome_requests SET status='running' WHERE outcome_id=?").run(created.id);
    const listed = fx.service.listOutcomes(pid).find(item => item.id === created.id)!;
    expect(listed.status).toBe('running');
    expect(listed).not.toHaveProperty('initialReceipt');
    const edited = fx.service.updateOutcomeRequirement(created.id, { name: '旧记录改', spec: '历史状态不变', teamSessionUids: [] });
    expect(edited.status).toBe('running');
    expect(edited).not.toHaveProperty('initialReceipt');
    expect(fx.sent).toHaveLength(0);
    // N1OutcomeItem stays assignable without the optional receipt fields (old clients/servers).
    const legacyCompatible: N1OutcomeItem = listed;
    expect(legacyCompatible.id).toBe(created.id);
  });
});
