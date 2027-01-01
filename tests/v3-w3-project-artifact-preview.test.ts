import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ArtifactLedgerService } from '../src/app/artifacts/artifact-ledger-service.ts';
import { W3ArtifactReviewService } from '../src/app/projects/w3-artifact-review-service.ts';
import { handleW3ProjectRoutes } from '../src/host/routes/w3-project-routes.ts';
import { handleN1ProjectRoutes } from '../src/host/routes/n1-project-routes.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { openSqlite } from '../src/storage/sqlite-engine.ts';

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function zip(entries: Record<string, string>) {
  const data: Buffer[] = [], directory: Buffer[] = [];
  let offset = 0;
  for (const [path, text] of Object.entries(entries)) {
    const name = Buffer.from(path), src = Buffer.from(text), compressed = deflateRawSync(src);
    const local = Buffer.alloc(30), central = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(src), 14); local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(src.length, 22); local.writeUInt16LE(name.length, 26);
    central.writeUInt32LE(0x02014b50); local.copy(central, 6, 4); central.writeUInt32LE(offset, 42);
    data.push(local, name, compressed); directory.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8); end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...data, ...directory, end]);
}

const hex = (s: string) => Buffer.from(s, 'hex');
export const SAMPLE_BYTES: Record<string, Buffer> = {
  md: Buffer.from('# 标题\n\n正文 **粗体** 与 [链接](https://example.org)\n\n- 项一\n- 项二\n'),
  ts: Buffer.from('let a = 1;\nexport default a;\n'),
  png: hex('89504e470d0a1a0a0000000d4948445200000002000000030802000000368849d6'),
  wav: hex('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000'),
  mp4: hex('000000106674797069736f6d00000000000000246d6f6f760000001c6d766864000000000000000000000000000003e8000007d0'),
  pdf: Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page /Title (Hi) >> endobj\n%%EOF'),
  zip: zip({ 'a/b.txt': 'raw' }),
  xlsx: zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="A &amp; B" sheetId="2" r:id="r1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r1" Target="worksheets/sheet4.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>合</t></r><r><t>计</t></r></si></sst>',
    'xl/worksheets/sheet4.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>9</v></c></row></sheetData></worksheet>',
  }),
  docx: zip({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>第一段 正文</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>' }),
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-w3-preview-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, 'project'); mkdirSync(root);
  const db = openSqlite(':memory:'); cleanups.push(() => db.close());
  ensureMigrations(db, 'control');
  db.prepare("INSERT INTO sf_projects(project_id,key,name,type,root_path,created_at,updated_at) VALUES ('p','k','项目','mixed',?,'t','t')").run(root);
  db.exec("INSERT INTO sf_outcome_requests(outcome_id,project_id,name,spec,original_spec,created_at,updated_at) VALUES ('o','p','成果甲','规格','规格','t','t')");
  let seq = 0;
  function add(id: string, kind: string, uri: string, versionLabel = '第 1 版') {
    seq += 1;
    db.prepare(`INSERT INTO sf_outcome_deliveries(delivery_id,outcome_id,group_id,version_label,kind,title,uri,source_kind,created_at)
      VALUES (?,'o','g',?,?,?,?,'manual',?)`).run(id, versionLabel, kind, id, uri, `2026-01-01T00:00:0${seq}Z`);
  }
  const ledger = new ArtifactLedgerService({ controlDb: db, dataRoot: dir });
  const svc = new W3ArtifactReviewService({ controlDb: db, dataRoot: dir });
  return { dir, root, db, add, ledger, svc };
}

function callRoute(db: any, dir: string, method: string, path: string, body?: unknown, owner = true, handler: (rctx: never) => Promise<boolean> = handleW3ProjectRoutes) {
  const replies: Array<{ status: number; ok: boolean; data: any }> = [];
  const [pathname, query = ''] = path.split('?');
  const rctx = {
    method, subpath: pathname, seg: pathname!.split('/').filter(Boolean), sp: new URLSearchParams(query),
    isOwner: owner, deps: { controlDb: db, dataDir: dir },
    requireOwner: () => { if (!owner) { replies.push({ status: 403, ok: false, data: null }); return false; } return true; },
    readJsonBodyOrReply: async () => (body === undefined ? null : { body: body as Record<string, unknown>, rawText: '' }),
    sendJson: (status: number, ok: boolean, data: unknown) => { replies.push({ status, ok, data }); },
  } as never;
  return handler(rctx).then(matched => ({ matched, replies }));
}

describe('W3 8+2 artifact previews: dispatch by real type and honest metadata fallback', () => {
  it('covers the 8 native previews + office + fallback and never calls a fallback native', async () => {
    const f = fixture();
    f.add('md', 'file', join(f.root, 'doc.md'));
    writeFileSync(join(f.root, 'doc.md'), SAMPLE_BYTES.md);
    f.add('ts', 'file', join(f.root, 'code.ts')); writeFileSync(join(f.root, 'code.ts'), SAMPLE_BYTES.ts);
    f.add('img', 'file', join(f.root, 'pic.png')); writeFileSync(join(f.root, 'pic.png'), SAMPLE_BYTES.png);
    f.add('vid', 'file', join(f.root, 'clip.mp4')); writeFileSync(join(f.root, 'clip.mp4'), SAMPLE_BYTES.mp4);
    f.add('wav', 'file', join(f.root, 'snd.wav')); writeFileSync(join(f.root, 'snd.wav'), SAMPLE_BYTES.wav);
    f.add('xlsx', 'file', join(f.root, 'book.xlsx')); writeFileSync(join(f.root, 'book.xlsx'), SAMPLE_BYTES.xlsx);
    f.add('pdf', 'file', join(f.root, 'doc.pdf')); writeFileSync(join(f.root, 'doc.pdf'), SAMPLE_BYTES.pdf);
    f.add('zip', 'file', join(f.root, 'pack.zip')); writeFileSync(join(f.root, 'pack.zip'), SAMPLE_BYTES.zip);
    f.add('docx', 'file', join(f.root, 'office.docx')); writeFileSync(join(f.root, 'office.docx'), SAMPLE_BYTES.docx);
    f.add('bin', 'file', join(f.root, 'blob.bin')); writeFileSync(join(f.root, 'blob.bin'), Buffer.from('not a known type'));
    f.add('link', 'link', 'https://example.org/report?a=1');
    f.add('txt', 'text', '纯文稿内容第一行\n第二行');

    for (const id of ['md', 'ts', 'img', 'vid', 'wav', 'xlsx', 'pdf', 'zip', 'docx', 'bin']) await f.ledger.captureDelivery(id);

    const kinds: string[] = [];
    for (const id of ['md', 'ts', 'img', 'vid', 'wav', 'xlsx', 'pdf', 'zip', 'docx', 'bin', 'link', 'txt']) {
      const v = await f.svc.getArtifactView('p', id);
      kinds.push(v.preview.kind);
    }
    expect(kinds).toEqual(['text', 'text', 'image', 'video', 'audio', 'spreadsheet', 'pdf', 'archive', 'office', 'fallback', 'link', 'text']);

    expect((await f.svc.getArtifactView('p', 'md')).preview).toMatchObject({ kind: 'text', format: 'markdown', previewQuality: 'native' });
    expect((await f.svc.getArtifactView('p', 'md')).preview.headings?.[0]).toEqual({ depth: 1, title: '标题' });
    expect((await f.svc.getArtifactView('p', 'ts')).preview).toMatchObject({ format: 'code' });
    expect((await f.svc.getArtifactView('p', 'img')).preview).toMatchObject({ kind: 'image', width: 2, height: 3 });
    expect((await f.svc.getArtifactView('p', 'vid')).preview).toMatchObject({ kind: 'video', durationSeconds: 2 });
    expect((await f.svc.getArtifactView('p', 'wav')).preview).toMatchObject({ kind: 'audio' });
    const x = await f.svc.getArtifactView('p', 'xlsx');
    expect(x.preview.sheets?.[0]).toMatchObject({ name: 'A & B' });
    expect(x.preview.sheets?.[0]?.cells?.[0]).toEqual({ ref: 'A1', value: '合计' });
    expect((await f.svc.getArtifactView('p', 'pdf')).preview).toMatchObject({ kind: 'pdf', pageCount: 1, title: 'Hi' });
    expect((await f.svc.getArtifactView('p', 'zip')).preview.entryCount).toBe(1);
    const office = await f.svc.getArtifactView('p', 'docx');
    expect(office.preview).toMatchObject({ kind: 'office', format: 'docx', note: '正文预览（排版以 Office 打开为准）' });
    expect(office.preview.paragraphs).toContain('第一段 正文');
    const fb = await f.svc.getArtifactView('p', 'bin');
    expect(fb.preview).toMatchObject({ kind: 'fallback', previewQuality: 'metadata_fallback' });
    expect(fb.preview.notice).toContain('基础预览（元信息兜底）');
    expect(fb.preview.sha256).toBe(f.ledger.getSnapshot('bin')!.snapshotSha256);
    const link = await f.svc.getArtifactView('p', 'link');
    expect(link.preview).toMatchObject({ kind: 'link', host: 'example.org', origin: 'https://example.org' });
    const txt = await f.svc.getArtifactView('p', 'txt');
    expect(txt.preview.text).toContain('纯文稿内容第一行');
    expect(txt.snapshot).toBeNull();
    expect(txt.preview.kind).toBe('text');
  });

  it('list versions returns lightweight rows only and reports accepted / snapshot state', async () => {
    const f = fixture();
    f.add('a', 'file', join(f.root, 'a.md'), '第 1 版'); writeFileSync(join(f.root, 'a.md'), SAMPLE_BYTES.md);
    f.add('b', 'file', join(f.root, 'b.bin'), '第 2 版'); writeFileSync(join(f.root, 'b.bin'), Buffer.from('xx'));
    await f.ledger.captureDelivery('a');
    f.db.prepare("UPDATE sf_outcome_requests SET status='done', accepted_version_id='a' WHERE outcome_id='o'").run();
    const out = f.svc.listVersions('p');
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ outcomeId: 'o', outcomeName: '成果甲', acceptedVersionId: 'a' });
    expect(out[0]!.versions.map(v => [v.deliveryId, v.accepted, !!v.snapshot, v.previewKind])).toEqual([
      ['a', true, true, 'text'], ['b', false, false, 'fallback'],
    ]);
    expect(JSON.stringify(out)).not.toContain('标题');
  });

  it('GET artifact-view goes through the W3 route and requires the owner; missing snapshot is honest', async () => {
    const f = fixture();
    f.add('a', 'file', join(f.root, 'a.md')); writeFileSync(join(f.root, 'a.md'), SAMPLE_BYTES.md);
    f.add('t', 'text', '正文');
    const versions = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-versions');
    expect(versions.matched).toBe(true);
    expect(versions.replies[0]!.status).toBe(200);
    const viaN1 = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-versions', undefined, true, handleN1ProjectRoutes);
    expect(viaN1.matched).toBe(true);
    expect(viaN1.replies[0]!.data.outcomes.length).toBeGreaterThan(0);
    const noSnap = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-view/a');
    expect(noSnap.replies[0]!.data.preview.kind).toBe('none');
    const blocked = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-view/a', undefined, false);
    expect(blocked.replies[0]!.status).toBe(403);
    const snap = await callRoute(f.db, f.dir, 'POST', '/n1/projects/p/artifact-snapshots', { deliveryId: 'a' });
    expect(snap.replies[0]!.data.created).toBe(true);
    const view = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-view/a');
    expect(view.replies[0]!.data.preview.kind).toBe('text');
    const textSnap = await callRoute(f.db, f.dir, 'POST', '/n1/projects/p/artifact-snapshots', { deliveryId: 't' });
    expect(textSnap.replies[0]!.data.created).toBe(true);
    expect(textSnap.replies[0]!.data.snapshot.sizeBytes).toBe(Buffer.byteLength('正文'));
    const missing = await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-view/nope');
    expect(missing.replies[0]!.status).toBe(404);
    expect((await callRoute(f.db, f.dir, 'GET', '/n1/projects/p/artifact-unknown')).matched).toBe(false);
  });
});
