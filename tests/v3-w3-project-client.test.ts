import { describe, expect, it, vi } from 'vitest';
import { artifactStreamUrl, createW3ProjectClient } from '../src/client/stage-n1/project-follow/w3-client.ts';

describe('W3 前端客户端 URL 与后端已挂路由逐条对齐', () => {
  it('uses only /superfish/api/n1 paths that the W3/ledger handlers actually match', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      return { ok: true, status: 200, json: async () => ({ ok: true, data: {} }) } as unknown as Response;
    });
    const c = createW3ProjectClient({ baseUrl: '/superfish/api', fetchImpl: fetchImpl as unknown as typeof fetch });
    await c.listArtifactVersions('p 1');
    await c.getArtifactView('p 1', 'd/1');
    await c.captureArtifactSnapshot('p1', 'd1');
    await c.addArtifactAnnotation('p1', 'd1', { kind: 'text', start: 0, end: 1 }, 'x');
    await c.reviewArtifactAnnotation('p1', 'a1', { verdict: 'confirmed' });
    await c.quickCreateSession('p1', { title: 't', botId: 'b', role: 'worker' });
    await c.quickCreateProjectWithSession({ name: 'n', title: 't', botId: 'b', role: 'worker' });
    expect(calls).toEqual([
      'GET /superfish/api/n1/projects/p%201/artifact-versions',
      'GET /superfish/api/n1/projects/p%201/artifact-view/d%2F1',
      'POST /superfish/api/n1/projects/p1/artifact-snapshots',
      'POST /superfish/api/n1/projects/p1/artifact-annotations',
      'POST /superfish/api/n1/projects/p1/artifact-annotations/a1/review',
      'POST /superfish/api/n1/projects/p1/session-quick-create',
      'POST /superfish/api/n1/projects/quick-create',
    ]);
    expect(artifactStreamUrl('d 1')).toBe('/superfish/api/n1/file?deliveryId=d%201');
  });

  it('surfaces the server message and throws on non-ok envelopes', async () => {
    const c = createW3ProjectClient({ fetchImpl: (async () => ({ ok: false, status: 409, json: async () => ({ ok: false, error: { message: '岗位已被占用' } }) })) as unknown as typeof fetch });
    await expect(c.quickCreateSession('p', { title: 't', botId: 'b', role: 'worker' })).rejects.toThrow('岗位已被占用');
  });
});
