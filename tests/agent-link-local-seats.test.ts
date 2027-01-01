/**
 * Local2 / seats2 — quick-create worker seats stay independent for the same partner & stream.
 *
 * Uses the real SqliteStorage (+ real control migrations), real SuperfishEngine and real
 * SteeringDispatcher. Only the DSH host session controller is a deterministic in-memory double;
 * every temporary database lives under an OS temp directory and is removed after each test.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { SteeringDispatcher } from '../src/app/steering-dispatcher.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { quickCreateSession } from '../src/app/projects/w3-quick-session-service.ts';
import { resolveSteeringRecipients } from '../src/domain/project-governance.ts';
import { verifyEventChain } from '../src/domain/events-hashchain.ts';
import { tryHandleGovernanceRoute } from '../src/host/governance-routes.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    try { cleanups.pop()!(); } catch { /* best effort */ }
  }
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-seats-local-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');

  const archived: Array<{ hostSessionId: string; reason: string }> = [];
  const created: Array<{ sessionId: string; agentPreset: string | undefined }> = [];
  const controllerState = { failCreates: 0 };
  const engine = new SuperfishEngine(storage, {
    retireHostSession: async (hostSessionId, reason) => {
      archived.push({ hostSessionId, reason });
      return { status: 'archived' as const };
    },
  });
  const sessionController = {
    async create(req: any) {
      if (controllerState.failCreates > 0) {
        controllerState.failCreates -= 1;
        throw new Error('simulated host create failure');
      }
      const sessionId = String(req.sessionId);
      created.push({ sessionId, agentPreset: typeof req.agentPreset === 'string' ? req.agentPreset : undefined });
      return { sessionId };
    },
    async rename() { return undefined; },
    async prompt() { return { accepted: true, status: 'delivered' }; },
  };
  const dispatcher = new SteeringDispatcher({
    getSessionController: () => sessionController as never,
    engine: engine as never,
  });
  cleanups.push(() => dispatcher.dispose());

  const attribution = {
    actorKind: 'human' as const,
    actorId: 'owner',
    onBehalfOf: 'human:owner',
    recordedBy: 'panel:http',
    delegationRef: 'human_gate:owner_panel',
  };
  const project = engine.createProject({ name: '席位回归项目', type: 'mixed' }, 'owner');
  if (!project.ok) throw new Error(project.message);
  const bot = engine.createBot({ name: '同人伙伴', kind: 'agent' }, 'owner');
  if (!bot.ok) throw new Error(bot.message);
  const projectId = project.data.projectId;
  const streamA = engine.createStream({ projectKey: projectId, name: '工作线甲', actorId: 'owner' });
  if (!streamA.ok) throw new Error(streamA.message);
  const streamB = engine.createStream({ projectKey: projectId, name: '工作线乙', actorId: 'owner' });
  if (!streamB.ok) throw new Error(streamB.message);

  const deps = {
    engine: engine as never,
    dispatcher: dispatcher as never,
    controlDb: db,
    attribution: { actorKind: 'human' as const, attribution },
  };
  const quick = (input: Record<string, unknown>, pid = projectId) => quickCreateSession(deps as never, pid, input);
  return {
    dir, db, storage, engine, dispatcher, projectId, botId: bot.data.botId,
    streamA: streamA.data.streamId, streamB: streamB.data.streamId,
    attribution, archived, created, controllerState, quick, deps,
  };
}

function activeMemberships(f: ReturnType<typeof fixture>) {
  const res = f.engine.listProjectMemberships(f.projectId);
  if (!res.ok) throw new Error(res.message);
  return res.data;
}

describe('local2 seats2 · same partner quick-create worker seats stay independent', () => {
  it('keeps two worker seats/sessions alive for the same partner & same stream, with distinct per-session targets and full audit', async () => {
    const f = fixture();
    const first = await f.quick({ title: '一号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA, model: 'model-alpha' });
    const second = await f.quick({ title: '二号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA, model: 'model-beta' });

    expect(first.modelSaved).toBe(true);
    expect(second.modelSaved).toBe(true);
    expect(first.sessionUid).not.toBe(second.sessionUid);
    expect(first.hostSessionId).not.toBe(second.hostSessionId);
    expect(first.membershipId).not.toBe(second.membershipId);

    const active = activeMemberships(f);
    expect(active).toHaveLength(2);
    const byId = new Map(active.map((m) => [m.membershipId, m]));
    expect(byId.get(first.membershipId)).toMatchObject({
      role: 'worker', botId: f.botId, streamId: f.streamA, sessionUid: first.sessionUid,
      status: 'active', sessionTitle: '一号执行成员',
    });
    expect(byId.get(second.membershipId)).toMatchObject({
      role: 'worker', botId: f.botId, streamId: f.streamA, sessionUid: second.sessionUid,
      status: 'active', sessionTitle: '二号执行成员',
    });

    for (const uid of [first.sessionUid, second.sessionUid]) {
      const sess = f.engine.getSessionByUid(uid);
      expect(sess.ok).toBe(true);
      if (sess.ok && sess.data) {
        expect(sess.data).toMatchObject({ status: 'active', projectId: f.projectId, streamId: f.streamA });
        expect(sess.data.closeReason ?? null).toBeNull();
      }
    }
    // The old seat/session was neither locally tombstoned nor archived on the host.
    expect(f.archived).toEqual([]);
    const inactive = f.db.prepare(
      "SELECT COUNT(*) AS n FROM sf_project_memberships WHERE project_id=? AND status <> 'active'",
    ).get(f.projectId) as { n: number | bigint };
    expect(Number(inactive.n)).toBe(0);

    // Each session can bind its own execution target (per-session model config).
    const configs = f.db.prepare(
      'SELECT session_uid, executor_model FROM sf_n1_session_exec_config WHERE project_id=? ORDER BY executor_model',
    ).all(f.projectId) as Array<{ session_uid: string; executor_model: string }>;
    expect(configs.map((r) => ({ sessionUid: String(r.session_uid), model: String(r.executor_model) }))).toEqual([
      { sessionUid: first.sessionUid, model: 'model-alpha' },
      { sessionUid: second.sessionUid, model: 'model-beta' },
    ]);

    // Both seats can be addressed independently as steering targets.
    const detail = f.engine.getProjectDetail(f.projectId);
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      const streams = detail.data.streams;
      const t1 = resolveSteeringRecipients({
        senderKind: 'human', explicitMentions: [`member:${first.membershipId}`], body: '', hopCount: 0,
        memberships: active, streams,
      });
      const t2 = resolveSteeringRecipients({
        senderKind: 'human', explicitMentions: [`member:${second.membershipId}`], body: '', hopCount: 0,
        memberships: active, streams,
      });
      expect(t1.targets.map((t) => ({ membershipId: t.membershipId, sessionUid: t.sessionUid })))
        .toEqual([{ membershipId: first.membershipId, sessionUid: first.sessionUid }]);
      expect(t2.targets.map((t) => ({ membershipId: t.membershipId, sessionUid: t.sessionUid })))
        .toEqual([{ membershipId: second.membershipId, sessionUid: second.sessionUid }]);
    }

    // Each seat commit wrote its own role_assigned event and four-slot allow audit.
    const audits = f.db.prepare(
      `SELECT target_id, actor_kind, actor_id, on_behalf_of, recorded_by, delegation_ref, decision
       FROM sf_audit WHERE action='project.role.assign' ORDER BY rowid`,
    ).all() as Array<Record<string, unknown>>;
    expect(audits).toHaveLength(2);
    expect(new Set(audits.map((a) => String(a.target_id)))).toEqual(new Set([first.membershipId, second.membershipId]));
    for (const audit of audits) {
      expect(audit).toMatchObject({
        actor_kind: 'human', actor_id: 'owner', on_behalf_of: 'human:owner',
        recorded_by: 'panel:http', delegation_ref: 'human_gate:owner_panel', decision: 'allow',
      });
    }
    const events = f.db.prepare(
      "SELECT payload FROM sf_events WHERE type='project.role_assigned' ORDER BY seq",
    ).all() as Array<{ payload: string }>;
    expect(events).toHaveLength(2);
    expect(events.map((e) => JSON.parse(String(e.payload)).sessionUid).sort())
      .toEqual([first.sessionUid, second.sessionUid].sort());
    expect(verifyEventChain(f.db.prepare('SELECT * FROM sf_events ORDER BY seq').all() as any).ok).toBe(true);
  });

  it('keeps independent seats across different streams and blank/null streams', async () => {
    const f = fixture();
    const a = await f.quick({ title: '甲线一号', botId: f.botId, role: 'worker', streamId: f.streamA });
    const b = await f.quick({ title: '乙线一号', botId: f.botId, role: 'worker', streamId: f.streamB });
    const n1 = await f.quick({ title: '无线一号', botId: f.botId, role: 'worker' });
    const n2 = await f.quick({ title: '无线二号', botId: f.botId, role: 'worker', streamId: '   ' });

    const active = activeMemberships(f);
    expect(active).toHaveLength(4);
    expect(new Set(active.map((m) => m.membershipId)))
      .toEqual(new Set([a.membershipId, b.membershipId, n1.membershipId, n2.membershipId]));
    const byId = new Map(active.map((m) => [m.membershipId, m]));
    expect(byId.get(a.membershipId)?.streamId).toBe(f.streamA);
    expect(byId.get(b.membershipId)?.streamId).toBe(f.streamB);
    expect(byId.get(n1.membershipId)?.streamId).toBeNull();
    expect(byId.get(n2.membershipId)?.streamId).toBeNull();
    for (const r of [a, b, n1, n2]) {
      const sess = f.engine.getSessionByUid(r.sessionUid);
      expect(sess.ok && sess.data?.status).toBe('active');
      expect(sess.ok && sess.data?.projectId).toBe(f.projectId);
    }
    expect(f.archived).toEqual([]);
  });

  it('repeated identical quick-create requests and concurrent creates never collapse or retire sibling seats', async () => {
    const f = fixture();
    const seq1 = await f.quick({ title: '同名会话', botId: f.botId, role: 'worker', streamId: f.streamA });
    const seq2 = await f.quick({ title: '同名会话', botId: f.botId, role: 'worker', streamId: f.streamA });
    expect(seq1.sessionUid).not.toBe(seq2.sessionUid);
    expect(seq1.membershipId).not.toBe(seq2.membershipId);

    const [c1, c2] = await Promise.all([
      f.quick({ title: '并发会话', botId: f.botId, role: 'worker', streamId: f.streamA }),
      f.quick({ title: '并发会话', botId: f.botId, role: 'worker', streamId: f.streamA }),
    ]);
    expect(c1.sessionUid).not.toBe(c2.sessionUid);
    expect(c1.membershipId).not.toBe(c2.membershipId);

    const active = activeMemberships(f);
    expect(active).toHaveLength(4);
    const ids = new Set(active.map((m) => m.membershipId));
    for (const r of [seq1, seq2, c1, c2]) {
      expect(ids.has(r.membershipId)).toBe(true);
      const sess = f.engine.getSessionByUid(r.sessionUid);
      expect(sess.ok && sess.data?.status).toBe('active');
      expect(sess.ok && sess.data?.projectId).toBe(f.projectId);
    }
    expect(f.archived).toEqual([]);
  });

  it('replaying the same session commit is idempotent and rejects moving an already-seated session', async () => {
    const f = fixture();
    const first = await f.quick({ title: '一号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA });
    const second = await f.quick({ title: '二号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA });
    const snapshot = () => activeMemberships(f)
      .map((m) => ({ id: m.membershipId, sessionUid: m.sessionUid, title: m.title, status: m.status }))
      .sort((x, y) => x.id.localeCompare(y.id));
    const before = snapshot();

    // Engine-level duplicate commit for the same session + explicit internal intent: same seat returned.
    const replay = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员', assignedBy: 'owner',
      seatIntent: 'new-seat', actorKind: 'human', attribution: f.attribution,
    });
    expect(replay.ok).toBe(true);
    if (replay.ok) {
      expect(replay.data.membershipId).toBe(second.membershipId);
      expect(replay.data.sessionUid).toBe(second.sessionUid);
    }
    expect(snapshot()).toEqual(before);

    // Dispatcher-level duplicate commit (existing-session branch) is idempotent too.
    const replayDispatch = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员',
      seatIntent: 'new-seat', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(replayDispatch.ok).toBe(true);
    if (replayDispatch.ok) {
      expect(replayDispatch.mode).toBe('bind');
      expect(replayDispatch.membershipId).toBe(second.membershipId);
      expect(replayDispatch.sessionUid).toBe(second.sessionUid);
    }
    expect(snapshot()).toEqual(before);
    expect(f.archived).toEqual([]);
    for (const r of [first, second]) {
      const sess = f.engine.getSessionByUid(r.sessionUid);
      expect(sess.ok && sess.data?.status).toBe('active');
    }

    // Same session cannot be silently moved to another stream or promoted to another role.
    const moved = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamB,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员', assignedBy: 'owner', seatIntent: 'new-seat',
    });
    expect(moved.ok).toBe(false);
    if (!moved.ok) expect(moved.code).toBe('SESSION_ALREADY_BOUND');

    const promoted = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'leader', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员', assignedBy: 'owner',
    });
    expect(promoted.ok).toBe(false);
    if (!promoted.ok) expect(promoted.code).toBe('SESSION_ALREADY_BOUND');

    expect(snapshot()).toEqual(before);
    expect(f.archived).toEqual([]);
  });

  it('ordinary provisioning without the internal intent keeps slot-rebind semantics at dispatcher and engine level', async () => {
    const f = fixture();
    const first = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionTitle: '普通一号', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.message);
    expect(first.mode).toBe('spawn');

    const second = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionTitle: '普通二号', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.message);
    expect(second.membershipId).toBe(first.membershipId);
    expect(second.sessionUid).not.toBe(first.sessionUid);

    let active = activeMemberships(f);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      membershipId: first.membershipId, sessionUid: second.sessionUid, status: 'active',
    });
    const old = f.engine.getSessionByUid(first.sessionUid);
    expect(old.ok && old.data).toMatchObject({
      status: 'closed', projectId: null, streamId: null, closeReason: 'membership_rebound',
    });
    expect(f.archived).toEqual([{ hostSessionId: first.hostSessionId, reason: 'membership_rebound' }]);

    // Engine-level ordinary re-provision with a new session also reuses the same slot and retires the old one.
    const extra = f.engine.upsertSession({
      host: 'dsh', sessionId: 'ordinary-extra-session', botId: f.botId,
      projectId: f.projectId, streamId: f.streamA, title: '普通三号', status: 'active', skipAutoMatch: true,
    });
    expect(extra.ok).toBe(true);
    if (!extra.ok) throw new Error(extra.message);
    const third = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: extra.data.sessionUid, sessionTitle: '普通三号', assignedBy: 'owner',
      actorKind: 'human', attribution: f.attribution,
    });
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.data.membershipId).toBe(first.membershipId);
      expect(third.data.sessionUid).toBe(extra.data.sessionUid);
    }
    active = activeMemberships(f);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ membershipId: first.membershipId, sessionUid: extra.data.sessionUid });
    const secondSession = f.engine.getSessionByUid(second.sessionUid);
    expect(secondSession.ok && secondSession.data?.status).toBe('closed');
  });

  it('quick-create preserves PM and per-stream leader uniqueness even when the internal intent is supplied', async () => {
    const f = fixture();
    const pm1 = await f.quick({ title: 'PM 一号', botId: f.botId, role: 'pm' });
    const pm2 = await f.quick({ title: 'PM 二号', botId: f.botId, role: 'pm' });
    expect(pm1.sessionUid).not.toBe(pm2.sessionUid);
    expect(pm2.membershipId).toBe(pm1.membershipId);
    let active = activeMemberships(f);
    expect(active.filter((m) => m.role === 'pm')).toHaveLength(1);
    expect(active.find((m) => m.role === 'pm')?.sessionUid).toBe(pm2.sessionUid);
    const pmOld = f.engine.getSessionByUid(pm1.sessionUid);
    expect(pmOld.ok && pmOld.data).toMatchObject({ status: 'closed', closeReason: 'membership_rebound' });

    const l1 = await f.quick({ title: '甲线负责人一号', botId: f.botId, role: 'leader', streamId: f.streamA });
    const l2 = await f.quick({ title: '甲线负责人二号', botId: f.botId, role: 'leader', streamId: f.streamA });
    const l3 = await f.quick({ title: '乙线负责人', botId: f.botId, role: 'leader', streamId: f.streamB });
    expect(l2.membershipId).toBe(l1.membershipId);
    expect(l3.membershipId).not.toBe(l1.membershipId);
    active = activeMemberships(f);
    expect(active.filter((m) => m.role === 'leader' && m.streamId === f.streamA)).toHaveLength(1);
    expect(active.filter((m) => m.role === 'leader' && m.streamId === f.streamB)).toHaveLength(1);
    const leaderOld = f.engine.getSessionByUid(l1.sessionUid);
    expect(leaderOld.ok && leaderOld.data?.status).toBe('closed');

    // Even direct dispatcher calls that carry the internal intent must not duplicate PM/leader slots.
    const pm3 = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'pm', sessionTitle: 'PM 三号',
      seatIntent: 'new-seat', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(pm3.ok).toBe(true);
    active = activeMemberships(f);
    expect(active.filter((m) => m.role === 'pm')).toHaveLength(1);
    expect(active.find((m) => m.role === 'pm')?.sessionUid).toBe(pm3.ok ? pm3.sessionUid : 'unexpected');

    const l4 = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'leader', streamId: f.streamA, sessionTitle: '甲线负责人三号',
      seatIntent: 'new-seat', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(l4.ok).toBe(true);
    active = activeMemberships(f);
    expect(active.filter((m) => m.role === 'leader' && m.streamId === f.streamA)).toHaveLength(1);
    expect(active.find((m) => m.role === 'leader' && m.streamId === f.streamA)?.sessionUid)
      .toBe(l4.ok ? l4.sessionUid : 'unexpected');
  });

  it('public input cannot inject or override the internal seat intent on the quick-create path', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const mockDispatcher = {
      async provisionProjectRole(input: Record<string, unknown>) {
        calls.push(input);
        return {
          ok: true, mode: 'spawn', membership: { membershipId: 'mem-fake' }, membershipId: 'mem-fake',
          sessionUid: 'su-fake', hostSessionId: 'host-fake', title: input.sessionTitle,
          hostRenamed: true, presetId: 'standard', presetFallbackFrom: null, workspaceId: null, cwd: null,
        };
      },
    };
    const mockEngine = {
      createProject: () => ({ ok: true }),
      saveProjectGoal: () => ({ ok: true }),
      getProjectDetail: () => ({ ok: true, data: { project: { defaultBotId: null } } }),
      getSetting: () => ({ ok: true, data: null }),
    };
    const mockDeps = { engine: mockEngine as never, dispatcher: mockDispatcher as never };
    const saved = await quickCreateSession(mockDeps as never, 'project-x', {
      title: '注入尝试', botId: 'bot-x', role: 'worker', streamId: 'stream-x',
      seatIntent: 'reuse-slot', newSeat: false, forceNewSeat: false, actorId: 'attacker', actorKind: 'bot',
    });
    expect(saved.sessionUid).toBe('su-fake');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      botId: 'bot-x', role: 'worker', streamId: 'stream-x',
      seatIntent: 'new-seat', actorId: 'owner', actorKind: 'human',
    });
    expect(calls[0]).not.toHaveProperty('newSeat');
    expect(calls[0]).not.toHaveProperty('forceNewSeat');

    calls.length = 0;
    await quickCreateSession(mockDeps as never, 'project-x', {
      title: 'PM 注入尝试', botId: 'bot-x', role: 'pm', seatIntent: 'new-seat',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].role).toBe('pm');
    expect(calls[0]).not.toHaveProperty('seatIntent');
  });

  it('the ordinary membership HTTP route ignores an injected seatIntent and keeps slot-rebind semantics', async () => {
    const f = fixture();
    const first = await f.quick({ title: '已有一号', botId: f.botId, role: 'worker', streamId: f.streamA });
    const replies: Array<Record<string, unknown>> = [];
    const matched = await tryHandleGovernanceRoute({
      req: {} as never, res: {} as never, method: 'POST',
      seg: ['projects', f.projectId, 'memberships'], sp: new URLSearchParams(), isOwner: true,
      engine: f.engine as never, outbox: new EffectsOutbox(), steeringDispatcher: f.dispatcher,
      getWorkspaceRegistry: () => null,
      readJsonBodyOrReply: async () => ({
        body: {
          botId: f.botId, role: 'worker', streamId: f.streamA,
          sessionTitle: '普通指派注入', seatIntent: 'new-seat',
        },
        rawText: JSON.stringify({
          botId: f.botId, role: 'worker', streamId: f.streamA,
          sessionTitle: '普通指派注入', seatIntent: 'new-seat',
        }),
      }),
      sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => {
        replies.push({ status, ok, data, error });
      },
      denyOwnerRequired: () => { throw new Error('owner required'); },
      respondDomain: async () => {},
      actorFromBody: () => 'owner',
      panelAttribution: () => ({ actorKind: 'human', attribution: f.attribution }),
    } as never);
    expect(matched).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ status: 201, ok: true });
    const active = activeMemberships(f);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      membershipId: first.membershipId, status: 'active',
    });
    expect(active[0]?.sessionUid).not.toBe(first.sessionUid);
    const injected = f.engine.getSessionByUid(active[0]!.sessionUid!);
    expect(injected.ok && injected.data?.title).toBe('普通指派注入');
    const old = f.engine.getSessionByUid(first.sessionUid);
    expect(old.ok && old.data).toMatchObject({ status: 'closed', closeReason: 'membership_rebound' });
  });

  it('failed engine commit after spawn retires only the new session and leaves existing seats untouched', async () => {
    const f = fixture();
    const first = await f.quick({ title: '已有一号', botId: f.botId, role: 'worker', streamId: f.streamA });
    f.db.exec(
      `CREATE TRIGGER inject_fail_new_worker BEFORE INSERT ON sf_project_memberships
       WHEN NEW.project_id = '${f.projectId}' AND NEW.role = 'worker'
       BEGIN SELECT RAISE(ABORT, 'INJECTED_SEAT_INSERT_FAILURE'); END;`,
    );
    let caught: any = null;
    try {
      await f.quick({ title: '注定失败', botId: f.botId, role: 'worker', streamId: f.streamA });
    } catch (error) {
      caught = error;
    }
    f.db.exec('DROP TRIGGER inject_fail_new_worker;');
    expect(caught).toBeTruthy();
    expect(caught.code).toBe('ROLE_ASSIGN_FAILED');

    const active = activeMemberships(f);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({
      membershipId: first.membershipId, sessionUid: first.sessionUid, status: 'active',
    });
    const old = f.engine.getSessionByUid(first.sessionUid);
    expect(old.ok && old.data?.status).toBe('active');
    expect(f.archived).toHaveLength(1);
    expect(f.archived[0]?.reason).toBe('role_provision_failed');
    expect(f.archived[0]?.hostSessionId).not.toBe(first.hostSessionId);

    const failedSession = f.engine.getSessionByHostId('dsh', f.archived[0]!.hostSessionId);
    expect(failedSession.ok).toBe(true);
    if (failedSession.ok && failedSession.data) {
      expect(failedSession.data).toMatchObject({
        status: 'closed', projectId: null, streamId: null, closeReason: 'role_provision_failed',
      });
    }

    // Removing the injected fault lets a retry succeed without poisoning the project.
    const second = await f.quick({ title: '重试成功', botId: f.botId, role: 'worker', streamId: f.streamA });
    expect(second.membershipId).not.toBe(first.membershipId);
    expect(activeMemberships(f)).toHaveLength(2);
  });

  it('host session create failure rolls back the pre-reserved session and leaves active seats intact', async () => {
    const f = fixture();
    const first = await f.quick({ title: '已有一号', botId: f.botId, role: 'worker', streamId: f.streamA });
    f.controllerState.failCreates = 1;
    let caught: any = null;
    try {
      await f.quick({ title: '宿主失败', botId: f.botId, role: 'worker', streamId: f.streamA });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeTruthy();
    expect(caught.code).toBe('SESSION_CREATE_FAILED');

    const active = activeMemberships(f);
    expect(active).toHaveLength(1);
    expect(active[0]).toMatchObject({ membershipId: first.membershipId, sessionUid: first.sessionUid, status: 'active' });
    const old = f.engine.getSessionByUid(first.sessionUid);
    expect(old.ok && old.data?.status).toBe('active');
    expect(f.archived).toEqual([]);

    const failedRows = f.db.prepare(
      "SELECT status, project_id, stream_id, close_reason FROM sf_sessions WHERE close_reason='spawn_create_failed'",
    ).all() as Array<Record<string, unknown>>;
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]).toMatchObject({ status: 'closed', project_id: null, stream_id: null });

    const second = await f.quick({ title: '重试二号', botId: f.botId, role: 'worker', streamId: f.streamA });
    expect(second.membershipId).not.toBe(first.membershipId);
    expect(activeMemberships(f)).toHaveLength(2);
  });

  it('ordinary re-submit of an already-bound session hits its own seat among sibling worker seats', async () => {
    const f = fixture();
    const first = await f.quick({ title: '一号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA });
    const second = await f.quick({ title: '二号执行成员', botId: f.botId, role: 'worker', streamId: f.streamA });
    const snapshot = () => activeMemberships(f)
      .map((m) => ({ id: m.membershipId, sessionUid: m.sessionUid, title: m.title, status: m.status }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const before = snapshot();

    // Validation recognizes the newer sibling as the session's own seat (not foreign occupancy).
    const pre = f.engine.validateProjectRoleProvision({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionTitle: '二号执行成员', sessionUid: second.sessionUid,
    });
    expect(pre.ok).toBe(true);

    // Engine direct ordinary re-submit (no internal intent) hits the second seat itself.
    const engineReplay = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员', assignedBy: 'owner',
      actorKind: 'human', attribution: f.attribution,
    });
    expect(engineReplay.ok).toBe(true);
    if (engineReplay.ok) {
      expect(engineReplay.data.membershipId).toBe(second.membershipId);
      expect(engineReplay.data.sessionUid).toBe(second.sessionUid);
    }

    // Dispatcher existing-session bind branch ordinary re-submit hits the second seat itself.
    const dispatchReplay = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员',
      actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(dispatchReplay.ok).toBe(true);
    if (dispatchReplay.ok) {
      expect(dispatchReplay.mode).toBe('bind');
      expect(dispatchReplay.membershipId).toBe(second.membershipId);
      expect(dispatchReplay.sessionUid).toBe(second.sessionUid);
    }

    // Storage direct call also prefers the session's own seat over LIMIT 1 sibling selection.
    const storageReplay = f.storage.assignProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: second.sessionUid, sessionTitle: '二号执行成员', assignedBy: 'owner',
    });
    expect(storageReplay?.membershipId).toBe(second.membershipId);
    expect(storageReplay?.sessionUid).toBe(second.sessionUid);

    // Re-submitting the older sibling hits the older seat; neither replaces the other.
    const engineReplayFirst = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: first.sessionUid, sessionTitle: '一号执行成员', assignedBy: 'owner',
      actorKind: 'human', attribution: f.attribution,
    });
    expect(engineReplayFirst.ok).toBe(true);
    if (engineReplayFirst.ok) {
      expect(engineReplayFirst.data.membershipId).toBe(first.membershipId);
      expect(engineReplayFirst.data.sessionUid).toBe(first.sessionUid);
    }

    expect(snapshot()).toEqual(before);
    expect(f.archived).toEqual([]);
    for (const r of [first, second]) {
      const sess = f.engine.getSessionByUid(r.sessionUid);
      expect(sess.ok && sess.data?.status).toBe('active');
    }
  });

  it('ordinary assignment rejects ambiguous sibling slots with no side effects while single-seat rebind stays intact', async () => {
    const f = fixture();
    const first = await f.quick({ title: '甲线一号', botId: f.botId, role: 'worker', streamId: f.streamA });
    const second = await f.quick({ title: '甲线二号', botId: f.botId, role: 'worker', streamId: f.streamA });
    const lone = await f.quick({ title: '乙线唯一', botId: f.botId, role: 'worker', streamId: f.streamB });

    const pending = f.engine.upsertSession({
      host: 'dsh', sessionId: 'unbound-ordinary-new', botId: f.botId,
      title: '待普通指派', status: 'active', skipAutoMatch: true,
    });
    expect(pending.ok).toBe(true);
    if (!pending.ok) throw new Error(pending.message);

    const snapMemberships = () => activeMemberships(f)
      .map((m) => ({ id: m.membershipId, sessionUid: m.sessionUid, title: m.title, status: m.status }))
      .sort((a, b) => a.id.localeCompare(b.id));
    const snapSessions = () => f.db.prepare(
      'SELECT session_uid, status, project_id, stream_id, close_reason FROM sf_sessions ORDER BY session_uid',
    ).all() as Array<Record<string, unknown>>;
    const beforeMemberships = snapMemberships();
    const beforeSessions = snapSessions();
    const createdBefore = f.created.length;
    const archivedBefore = f.archived.length;

    // Engine commit with an unbound session + ordinary intent: typed rejection, zero writes.
    const engineAmb = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: pending.data.sessionUid, sessionTitle: '待普通指派', assignedBy: 'owner',
      actorKind: 'human', attribution: f.attribution,
    });
    expect(engineAmb.ok).toBe(false);
    if (!engineAmb.ok) expect(engineAmb.code).toBe('ROLE_SLOT_AMBIGUOUS');

    const validateAmb = f.engine.validateProjectRoleProvision({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionTitle: '待普通指派', sessionUid: pending.data.sessionUid,
    });
    expect(validateAmb.ok).toBe(false);
    if (!validateAmb.ok) expect(validateAmb.code).toBe('ROLE_SLOT_AMBIGUOUS');

    // Dispatcher spawn path (no sessionUid) rejects before creating any host session.
    const dispatchAmb = await f.dispatcher.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionTitle: '普通新建应拒绝', actorId: 'owner', actorKind: 'human', attribution: f.attribution,
    });
    expect(dispatchAmb.ok).toBe(false);
    if (!dispatchAmb.ok) expect(dispatchAmb.code).toBe('ROLE_SLOT_AMBIGUOUS');

    // Direct storage call rejects too instead of updating LIMIT 1 arbitrarily.
    expect(() => f.storage.assignProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamA,
      sessionUid: pending.data.sessionUid, sessionTitle: '待普通指派', assignedBy: 'owner',
    })).toThrow(/ROLE_SLOT_AMBIGUOUS/);

    expect(snapMemberships()).toEqual(beforeMemberships);
    expect(snapSessions()).toEqual(beforeSessions);
    expect(f.created.length).toBe(createdBefore);
    expect(f.archived.length).toBe(archivedBefore);
    const pendingNow = f.engine.getSessionByUid(pending.data.sessionUid);
    expect(pendingNow.ok && pendingNow.data).toMatchObject({
      status: 'active', projectId: null, streamId: null,
    });

    // Single-seat rebind in another stream still works while streamA has siblings.
    const replacement = f.engine.upsertSession({
      host: 'dsh', sessionId: 'stream-b-replacement', botId: f.botId,
      title: '乙线新会话', status: 'active', skipAutoMatch: true,
    });
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) throw new Error(replacement.message);
    const rebound = f.engine.provisionProjectRole({
      projectKey: f.projectId, botId: f.botId, role: 'worker', streamId: f.streamB,
      sessionUid: replacement.data.sessionUid, sessionTitle: '乙线新会话', assignedBy: 'owner',
      actorKind: 'human', attribution: f.attribution,
    });
    expect(rebound.ok).toBe(true);
    if (rebound.ok) {
      expect(rebound.data.membershipId).toBe(lone.membershipId);
      expect(rebound.data.sessionUid).toBe(replacement.data.sessionUid);
    }
    const loneOld = f.engine.getSessionByUid(lone.sessionUid);
    expect(loneOld.ok && loneOld.data).toMatchObject({
      status: 'closed', projectId: null, streamId: null, closeReason: 'membership_rebound',
    });
    expect(f.archived).toContainEqual({ hostSessionId: lone.hostSessionId, reason: 'membership_rebound' });
    const after = activeMemberships(f);
    expect(after.filter((m) => m.streamId === f.streamA).map((m) => m.membershipId).sort())
      .toEqual([first.membershipId, second.membershipId].sort());
    for (const r of [first, second]) {
      const sess = f.engine.getSessionByUid(r.sessionUid);
      expect(sess.ok && sess.data?.status).toBe('active');
    }
  });
});
