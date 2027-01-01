import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactLedgerService } from '../src/app/artifacts/artifact-ledger-service.ts';
import { W3ArtifactReviewService, W3RequestError } from '../src/app/projects/w3-artifact-review-service.ts';
import { handleW3ProjectRoutes } from '../src/host/routes/w3-project-routes.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { openSqlite } from '../src/storage/sqlite-engine.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const MP4 = Buffer.from('000000106674797069736f6d00000000000000246d6f6f760000001c6d766864000000000000000000000000000003e8000007d0', 'hex');

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-w3-ann-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, 'project'); mkdirSync(root);
  const db = openSqlite(':memory:'); cleanups.push(() => db.close());
  ensureMigrations(db, 'control');
  db.prepare("INSERT INTO sf_projects(project_id,key,name,type,root_path,created_at,updated_at) VALUES ('p','k','项目','mixed',?,'t','t')").run(root);
  db.exec("INSERT INTO sf_outcome_requests(outcome_id,project_id,name,spec,original_spec,created_at,updated_at) VALUES ('o','p','成果甲','规格','规格','t','t')");
  const add = (id: string, file: string, created: string, label: string, kind = 'file') =>
    db.prepare(`INSERT INTO sf_outcome_deliveries(delivery_id,outcome_id,group_id,version_label,kind,title,uri,source_kind,created_at)
      VALUES (?,'o','g',?,?,?,?,'manual',?)`).run(id, label, kind, id, file, created);
  for (const [id, text, created, label] of [
    ['d1', '第一行\n第二行\n第三行\n', '2026-01-01T00:00:01Z', '第 1 版'],
    ['d2', '第一行\n第二行\n第三行\n', '2026-01-01T00:00:02Z', '第 2 版'],
  ] as const) { const f = join(root, `${id}.txt`); writeFileSync(f, text); add(id, f, created, label); }
  const video = join(root, 'clip.mp4'); writeFileSync(video, MP4); add('v', video, '2026-01-01T00:00:03Z', '第 3 版');
  const ledger = new ArtifactLedgerService({ controlDb: db, dataRoot: dir });
  const svc = new W3ArtifactReviewService({ controlDb: db, dataRoot: dir });
  return { dir, root, db, ledger, svc, add };
}

describe('W3 版内位置批注：绑定不可变 deliveryId+snapshotSha256，不串版，裁决与采纳追踪', () => {
  it('binds annotations to one version only and walks pending → confirmed/iterate → adopted → next version', async () => {
    const f = fixture();
    await f.ledger.captureDelivery('d1'); await f.ledger.captureDelivery('d2'); await f.ledger.captureDelivery('v');
    const d1 = await f.svc.getArtifactView('p', 'd1');
    expect(d1.preview.lineStarts?.length).toBeGreaterThan(1);
    const line2 = d1.preview.lineStarts![1]!;
    const a = f.svc.addAnnotation('p', 'd1', { kind: 'text', start: 0, end: line2 }, '第一行改短一点');
    expect(a.annotationId).toBeTruthy();
    expect(a.adoption.state).toBe('open');
    expect(a.snapshotSha256).toBe(d1.snapshot!.snapshotSha256);
    expect((await f.svc.getArtifactView('p', 'd1')).annotations.map(x => x.body)).toEqual(['第一行改短一点']);
    expect((await f.svc.getArtifactView('p', 'd2')).annotations).toEqual([]); // 不一版不串

    const ok = f.svc.reviewAnnotation('p', a.annotationId, { verdict: 'confirmed' });
    expect(ok.adoption.state).toBe('confirmed');
    const rejected = f.svc.addAnnotation('p', 'd1', { kind: 'text', start: 0, end: 1 }, '不要这一句');
    expect(f.svc.reviewAnnotation('p', rejected.annotationId, { verdict: 'rejected' }).adoption.state).toBe('rejected');
    const iter = f.svc.addAnnotation('p', 'd1', { kind: 'text', start: 0, end: 1 }, '再改一版');
    expect(f.svc.reviewAnnotation('p', iter.annotationId, { verdict: 'iterate' }).adoption.state).toBe('iterate');

    const adopted = f.svc.addAnnotation('p', 'd1', { kind: 'text', start: 0, end: 1 }, '采纳这句');
    const after = f.svc.reviewAnnotation('p', adopted.annotationId, { verdict: 'adopted', adoptedInDeliveryId: 'd2' });
    expect(after.adoption.state).toBe('adopted');
    expect(after.adoption.adoptedVersionLabel).toBe('第 2 版');
    const next = await f.svc.getArtifactView('p', 'd2');
    expect(next.adoptedFrom.map(x => x.body)).toContain('采纳这句');
    const back = await f.svc.getArtifactView('p', 'd1');
    expect(back.annotations.find(x => x.annotationId === adopted.annotationId)?.adoption.label).toContain('第 2 版');

    // time range anchor for audio/video
    const timed = f.svc.addAnnotation('p', 'v', { kind: 'time', seconds: 0, endSeconds: 2 }, '从 0 到 2 秒都太快');
    expect(timed.anchor).toMatchObject({ kind: 'time', seconds: 0, endSeconds: 2 });
    expect((await f.svc.getArtifactView('p', 'v')).annotations[0]!.anchor).toMatchObject({ kind: 'time', seconds: 0, endSeconds: 2 });
  });

  it('rejects out-of-range / wrong-type anchors and requires an immutable snapshot first', async () => {
    const f = fixture();
    await f.ledger.captureDelivery('d1');
    expect(() => f.svc.addAnnotation('p', 'd1', { kind: 'text', start: 0, end: 99999 }, '越界'))
      .toThrowError(W3RequestError);
    expect(() => f.svc.addAnnotation('p', 'd1', { kind: 'time', seconds: 1 }, '文本没有时间轴'))
      .toThrowError(/时间|时长/);
    expect(() => f.svc.addAnnotation('p', 'd2', { kind: 'text', start: 0, end: 1 }, '没有快照'))
      .toThrowError(/快照/);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM sf_artifact_annotations').get()?.n).toBe(0);
  });

  it('routes annotation create and review through the W3 project paths, owner-gated', async () => {
    const f = fixture(); await f.ledger.captureDelivery('d1');
    const replies: Array<{ status: number; ok: boolean; data: any }> = [];
    let gate = 0;
    const call = async (method: string, path: string, body?: unknown, owner = true) => {
      const [pathname, query = ''] = path.split('?');
      const replies2: typeof replies = [];
      const rctx = {
        method, subpath: pathname, seg: pathname!.split('/').filter(Boolean), sp: new URLSearchParams(query),
        isOwner: owner, deps: { controlDb: f.db, dataDir: f.dir },
        requireOwner: () => { gate += 1; if (!owner) { replies2.push({ status: 403, ok: false, data: null }); return false; } return true; },
        readJsonBodyOrReply: async () => (body === undefined ? null : { body: body as Record<string, unknown>, rawText: '' }),
        sendJson: (status: number, ok: boolean, data: unknown) => { replies2.push({ status, ok, data }); },
      } as never;
      const matched = await handleW3ProjectRoutes(rctx);
      replies.push(...replies2);
      return { matched, reply: replies2[0] };
    };
    const added = await call('POST', '/n1/projects/p/artifact-annotations', { deliveryId: 'd1', anchor: { kind: 'text', start: 0, end: 1 }, body: '批注一' });
    expect(added.reply).toMatchObject({ status: 201, ok: true });
    const id = added.reply!.data.item.annotationId;
    const review = await call('POST', `/n1/projects/p/artifact-annotations/${id}/review`, { verdict: 'confirmed', note: '好' });
    expect(review.reply).toMatchObject({ status: 200, ok: true });
    expect(review.reply!.data.item.adoption.state).toBe('confirmed');
    const denied = await call('POST', '/n1/projects/p/artifact-annotations', { deliveryId: 'd1', anchor: { kind: 'text', start: 0, end: 1 }, body: '不该写' }, false);
    expect(denied.reply).toMatchObject({ status: 403 });
    expect(gate).toBeGreaterThan(0);
    expect((await call('GET', '/n1/projects/p/artifact-annotations/whatever')).matched).toBe(false);
  });
});
