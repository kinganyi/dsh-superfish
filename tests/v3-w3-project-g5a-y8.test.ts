/**
 * G5a-Y8 挂账清零：项目资源列表的归档一致性（删除便签并归档资料 → 默认列表不再返回，
 * 显式查历史可见且带 state，恢复后重新出现）。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { createRouteContext, type PanelRouteDeps } from '../src/host/route-helpers.ts';
import { handleN1ProjectRoutes } from '../src/host/routes/n1-project-routes.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-w3-y8-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanups.push(() => storage.close());
  const db = storage.controlDb; ensureMigrations(db, 'control');
  const engine = new SuperfishEngine(storage);
  const made = engine.createProject({ name: '归档一致性', type: 'mixed' }, 'owner');
  if (!made.ok) throw new Error(made.message);
  const projectId = made.data.projectId;
  const deps: PanelRouteDeps = { prefix: '/superfish/api', engine, controlDb: db, dataDir: dir, outbox: new EffectsOutbox(), ctx: {} };
  async function request(method: string, path: string, extra = '') {
    const response = { status: 0, json: null as any };
    const sp = new URLSearchParams(extra);
    const context = createRouteContext({ method, subpath: path, sp, isOwner: true, peer: undefined,
      startedMs: Date.now(), deps, req: { method, body: undefined } as never,
      res: { writeHead(code: number) { response.status = code; }, end(value: string) { response.json = JSON.parse(value); } } as never,
      seg: path.split('/').filter(Boolean) });
    const matched = await handleN1ProjectRoutes(context);
    return { ...response, matched };
  }
  const insert = (id: string, kind: string, state: string) => db.prepare(
    `INSERT INTO sf_library_items(id,version,kind,metadata,sealed,identity) VALUES(?,1,?,?,NULL,?)`)
    .run(id, kind, JSON.stringify({ title: id, location: 'https://example.org/' + id, note: '资料说明', state }), id)
    && db.prepare('INSERT INTO sf_library_projects(project_id,item_id) VALUES(?,?)').run(projectId, id);
  const setState = (id: string, state: string) => db.prepare(`UPDATE sf_library_items SET metadata=json_set(metadata,'$.state',?) WHERE id=?`).run(state, id);
  return { db, projectId, request, insert, setState };
}

describe('G5a-Y8 项目资源列表默认只返回 active，显式查历史带 state', () => {
  it('three phases: active visible → archived hidden by default and visible with includeArchived/state → restored visible', async () => {
    const f = fixture();
    f.insert('doc-1', 'document', 'active');
    f.insert('art-1', 'artifact', 'active');
    let r = await f.request('GET', `/n1/projects/${f.projectId}/resources`);
    expect(r.matched).toBe(true);
    expect(r.status).toBe(200);
    expect(r.json.data.map((x: any) => x.id).sort()).toEqual(['art-1', 'doc-1']);
    expect(r.json.data.every((x: any) => x.state === 'active')).toBe(true);

    f.setState('doc-1', 'archived'); f.setState('art-1', 'archived');
    r = await f.request('GET', `/n1/projects/${f.projectId}/resources`);
    expect(r.json.data).toEqual([]);
    r = await f.request('GET', `/n1/projects/${f.projectId}/resources`, 'includeArchived=1');
    expect(r.json.data.map((x: any) => [x.id, x.state]).sort()).toEqual([['art-1', 'archived'], ['doc-1', 'archived']]);
    r = await f.request('GET', `/n1/projects/${f.projectId}/resources`, 'state=archived');
    expect(r.json.data.map((x: any) => x.id).sort()).toEqual(['art-1', 'doc-1']);
    const bad = await f.request('GET', `/n1/projects/${f.projectId}/resources`, 'state=nonsense');
    expect(bad.status).toBe(400); expect(bad.json.error.code).toBe('INVALID_RESOURCE_STATE');

    f.setState('doc-1', 'active');
    r = await f.request('GET', `/n1/projects/${f.projectId}/resources`);
    expect(r.json.data.map((x: any) => x.id)).toEqual(['doc-1']);
    expect(r.json.data[0].state).toBe('active');
    f.setState('art-1', 'active');
    r = await f.request('GET', `/n1/projects/${f.projectId}/resources`);
    expect(r.json.data.map((x: any) => x.id).sort()).toEqual(['art-1', 'doc-1']);
  });
});
