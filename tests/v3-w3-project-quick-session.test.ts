import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { handleW3ProjectRoutes } from '../src/host/routes/w3-project-routes.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-w3-quick-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  ensureMigrations(storage.controlDb, 'control');
  const engine = new SuperfishEngine(storage);
  const calls: any[] = [];
  let failNext = false;
  const dispatcher = {
    async provisionProjectRole(input: any) {
      calls.push(input);
      if (failNext) { failNext = false; return { ok: false, code: 'ROLE_SLOT_CONFLICT', message: '该岗位已被占用' }; }
      return { ok: true, mode: 'spawn', membership: { membershipId: 'mem-1' }, membershipId: 'mem-1',
        sessionUid: 'su-1', hostSessionId: 'host-1', title: input.sessionTitle, hostRenamed: true, presetId: 'standard',
        presetFallbackFrom: null, workspaceId: null, cwd: null };
    },
  };
  function call(method: string, path: string, body?: unknown, owner = true) {
    const replies: any[] = [];
    const [pathname, query = ''] = path.split('?');
    const rctx = {
      method, subpath: pathname, seg: pathname!.split('/').filter(Boolean), sp: new URLSearchParams(query), isOwner: owner,
      deps: { controlDb: storage.controlDb, dataDir: dir, engine, steeringDispatcher: dispatcher },
      panelAttribution: (isOwner: boolean, actorId: string) => ({ actorKind: 'human', humanApprovalVerified: true,
        attribution: { actorKind: 'human', actorId, onBehalfOf: 'human:owner', recordedBy: 'panel:http', delegationRef: 'human_gate:owner_panel' } }),
      requireOwner: () => owner,
      readJsonBodyOrReply: async () => ({ body: body as Record<string, unknown>, rawText: '' }),
      sendJson: (status: number, ok: boolean, data: unknown, error: unknown) => replies.push({ status, ok, data, error }),
    } as never;
    return handleW3ProjectRoutes(rctx).then(matched => ({ matched, reply: replies[0], replies }));
  }
  const project = engine.createProject({ name: '现有项目', type: 'mixed' }, 'owner');
  if (!project.ok) throw new Error(project.message);
  return { dir, db: storage.controlDb, engine, calls, dispatcher, call, projectId: project.data.projectId, fail: () => { failNext = true; } };
}

describe('W3 一步新建并绑定干净项目会话 via formal provisioning chain', () => {
  it('existing project: calls steeringDispatcher.provisionProjectRole and never writes sf_project_memberships', async () => {
    const f = fixture();
    const before = Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_project_memberships').get()?.n);
    const out = await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, { title: ' 新会话 ', botId: 'bot-x', role: 'worker' });
    expect(out.matched).toBe(true);
    expect(out.reply).toMatchObject({ status: 200, ok: true });
    expect(out.reply.data.session).toMatchObject({ sessionUid: 'su-1', hostSessionId: 'host-1', title: '新会话', role: 'worker' });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ projectKey: f.projectId, botId: 'bot-x', role: 'worker', sessionTitle: '新会话', actorId: 'owner', actorKind: 'human' });
    expect(f.calls[0].attribution).toMatchObject({ actorKind: 'human', actorId: 'owner', onBehalfOf: 'human:owner' });
    expect(Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_project_memberships').get()?.n)).toBe(before);
    const src = readFileSync('src/app/projects/w3-quick-session-service.ts', 'utf8');
    expect(src).not.toMatch(/INSERT\s+INTO\s+sf_project_memberships/i);
  });

  it('validates the fixed three roles and leader stream before any host call', async () => {
    const f = fixture();
    expect((await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, { title: 'x', botId: 'b', role: 'boss' })).reply.status).toBe(400);
    expect((await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, { title: 'x', botId: 'b', role: 'leader' })).reply.error.code).toBe('STREAM_REQUIRED');
    expect(f.calls).toHaveLength(0);
    expect((await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, { title: 'x', botId: 'b', role: 'leader', streamId: 's1' })).reply.status).toBe(200);
    expect(f.calls[0]).toMatchObject({ role: 'leader', streamId: 's1' });
    const denied = await f.call('POST', `/n1/projects/${f.projectId}/session-quick-create`, { title: 'x', botId: 'b', role: 'worker' }, false);
    expect(denied.matched).toBe(true); expect(denied.replies).toHaveLength(0);
  });

  it('new project path: engine.createProject then same provisioning; partial failure is reported honestly', async () => {
    const f = fixture();
    const before = Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get()?.n);
    const out = await f.call('POST', '/n1/projects/quick-create', { name: '一步新项目', title: '新项目会话', botId: 'bot-x', role: 'worker' });
    expect(out.reply).toMatchObject({ status: 200, ok: true });
    expect(out.reply.data.project).toMatchObject({ name: '一步新项目' });
    expect(out.reply.data.session).toMatchObject({ title: '新项目会话', hostSessionId: 'host-1' });
    expect(out.reply.data.sessionError).toBeNull();
    expect(Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get()?.n)).toBe(before + 1);
    expect(f.calls.at(-1)).toMatchObject({ projectKey: out.reply.data.project.id, role: 'worker' });

    f.fail();
    const partial = await f.call('POST', '/n1/projects/quick-create', { name: '只成一半', title: '会失败的会话', botId: 'bot-x', role: 'worker' });
    expect(partial.reply.status).toBe(200);
    expect(partial.reply.data.session).toBeNull();
    expect(partial.reply.data.sessionError).toMatchObject({ code: 'ROLE_SLOT_CONFLICT' });
    expect(partial.reply.data.project.name).toBe('只成一半');
    const fresh = f.engine.getProjectDetail(partial.reply.data.project.id);
    expect(fresh.ok).toBe(true);

    const countBefore = Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get()?.n);
    const invalid = await f.call('POST', '/n1/projects/quick-create', { name: '字段不全', botId: 'bot-x', role: 'worker' });
    expect(invalid.reply.status).toBe(400);
    expect(Number(f.db.prepare('SELECT COUNT(*) AS n FROM sf_projects').get()?.n)).toBe(countBefore);
  });
});
