// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { handleN1FileStream } from '../src/host/routes/n1-file-stream.ts';
import { mediaUrl, webUrl } from '../src/client/stage-n1/project-follow/common.tsx';
import type { RouteContext } from '../src/host/route-helpers.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-n1-file-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'proj'), { recursive: true });
  const imgPath = join(dir, 'proj', 'cover.png');
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6]);
  writeFileSync(imgPath, bytes);
  const outsideMedia = join(dir, 'outside.png');
  writeFileSync(outsideMedia, Buffer.from([1, 2, 3]));
  const secretYaml = join(dir, 'proj', 'secret.yaml');
  writeFileSync(secretYaml, 'api_key: placeholder');
  const db = new DatabaseSync(':memory:');
  cleanups.push(() => db.close());
  db.exec('CREATE TABLE sf_outcome_deliveries (uri TEXT); CREATE TABLE sf_project_roots (path TEXT);');
  db.prepare('INSERT INTO sf_project_roots (path) VALUES (?)').run(join(dir, 'proj'));
  db.prepare('INSERT INTO sf_outcome_deliveries (uri) VALUES (?)').run(imgPath);
  return { db, imgPath, bytes, outsideMedia, secretYaml };
}

function runStream(db: DatabaseSync, p: string, opts?: { range?: string; isOwner?: boolean }): Promise<{ status: number; headers: Record<string, string | number>; body: Buffer }> {
  return new Promise((resolvePromise) => {
    const chunks: Buffer[] = [];
    const headers: Record<string, string | number> = {};
    const st = { code: 0 };
    const sink = new Writable({
      write(chunk, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(); },
      final(cb) { cb(); resolvePromise({ status: st.code, headers, body: Buffer.concat(chunks) }); },
    });
    Object.assign(sink, {
      writeHead: (s: number, h?: Record<string, string | number>) => { st.code = s; if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v; return sink; },
      setHeader: (k: string, v: string | number) => { headers[k.toLowerCase()] = v; },
    });
    const isOwner = opts?.isOwner !== false;
    const rctx = {
      method: 'GET',
      subpath: '/n1/file',
      sp: new URLSearchParams(p ? { path: p } : {}),
      req: { headers: opts?.range ? { range: opts.range } : {} },
      res: sink,
      deps: { controlDb: db },
      requireOwner: () => {
        if (!isOwner) { st.code = 403; sink.end(); return false; }
        return true;
      },
      sendJson: (code: number) => { st.code = code; },
    } as unknown as RouteContext;
    handleN1FileStream(rctx).catch((e) => { resolvePromise({ status: -1, headers: { err: String(e) }, body: Buffer.alloc(0) }); });
  });
}

describe('N1 file stream whitelist and preview url mapping', () => {
  it('maps local absolute media path to backend preview stream URL while keeping web URLs unchanged', () => {
    expect(mediaUrl('I:\\project\\a.png')).toContain('/superfish/api/n1/file?path=');
    expect(webUrl('I:\\project\\a.png')).toBeUndefined();
    expect(mediaUrl('https://example.com/a.png')).toBe('https://example.com/a.png');
  });

  it('streams registered project media with correct mime type (200)', async () => {
    const f = fixture();
    const r = await runStream(f.db, f.imgPath);
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('image/png');
    expect(r.body.equals(f.bytes)).toBe(true);
  });

  it('supports byte-range 206 and rejects out-of-range', async () => {
    const f = fixture();
    const r = await runStream(f.db, f.imgPath, { range: 'bytes=1-4' });
    expect(r.status).toBe(206);
    expect(r.body).toEqual(f.bytes.subarray(1, 5));
    expect(r.headers['content-range']).toBe(`bytes 1-4/${f.bytes.length}`);
    const bad = await runStream(f.db, f.imgPath, { range: 'bytes=999-1000' });
    expect(bad.status).toBe(416);
  });

  it('rejects files outside project roots, disallowed extensions and non-owner callers', async () => {
    const f = fixture();
    const outside = await runStream(f.db, f.outsideMedia);
    expect(outside.status).toBe(403);
    const yaml = await runStream(f.db, f.secretYaml);
    expect(yaml.status).toBe(404);
    const nonOwner = await runStream(f.db, f.imgPath, { isOwner: false });
    expect(nonOwner.status).toBe(403);
  });

  it('returns false for other routes without touching response', async () => {
    const ok = await handleN1FileStream({ method: 'GET', subpath: '/n1/projects', res: {} } as unknown as RouteContext);
    expect(ok).toBe(false);
  });
});
