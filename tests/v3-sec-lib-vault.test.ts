// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import type { VersionedFileStore } from '../src/storage/versioned-file-store.ts';
import { tryHandleMemoryVaultRoutes } from '../src/host/routes/memory-vault-routes.ts';

let root: string, storage: SqliteStorage, engine: SuperfishEngine, disk: VersionedFileStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-sec-vault-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(storage);
  disk = (storage as unknown as { m3: { vaultFiles: VersionedFileStore } }).m3.vaultFiles;
});
afterEach(() => {
  vi.restoreAllMocks(); storage.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});
const ingest = (...files: { relPath: string; content: string; aiVisible?: boolean }[]) =>
  storage.ingestVaultBatch({ files, actorId: 'owner', sourceLabel: '验证', sourceKind: 'markdown' });
const doc = (relPath: string, content: string) => ({ relPath, content });
const rollback = (id: string) => engine.rollbackImportBatch(id, '撤销', 'owner');

it('拒绝覆盖未登记的原件，整批预检先于任何写入', () => {
  const raw = Buffer.from([0xef, 0xbb, 0xbf, 0x41, 13, 10]);
  disk.write('a.md', raw);
  expect(() => ingest(doc('other.md', 'x'), doc('a.md', 'new'))).toThrow(/a.md/);
  expect(disk.readBuffer('a.md')).toEqual(raw);
  expect(disk.exists('other.md')).toBe(false);
  expect(storage.listVaultImportBatches()).toHaveLength(0);
});

it.each([null, 'same', 'different'])('回滚只处理库内相对路径，根文件为 %s', (outside) => {
  if (outside !== null) disk.write('a.md', outside);
  const a = ingest(doc('vault/a.md', '\ufeffold\r\n'));
  const b = ingest(doc('vault/a.md', 'same'));
  expect(rollback(b.batchId).ok).toBe(true);
  expect(disk.readText('vault/a.md')).toBe('\ufeffold\r\n');
  expect(disk.readText('a.md')).toBe(outside);
  expect(rollback(a.batchId).ok).toBe(true);
  expect(disk.readText('vault/a.md')).toBeNull();
  const c = ingest(doc('vault/a.md', 'same'));
  expect(rollback(c.batchId).ok).toBe(true);
  expect(disk.readText('a.md')).toBe(outside);
  expect(disk.readText('vault/a.md')).toBeNull();
});

it.each(['write', 'commit'])('补偿核对新建和覆盖两种文件的当前字节，故障点 %s', (point) => {
  ingest(doc('a.md', 'old'));
  const write = disk.write.bind(disk);
  if (point === 'commit') storage.memoryDb.exec(`CREATE TRIGGER stop_batch BEFORE INSERT ON vault_import_batches
    BEGIN SELECT RAISE(ABORT,'test commit failure'); END`);
  vi.spyOn(disk, 'write').mockImplementation((path, body, opt) => {
    if (path === 'c.md') {
      write('a.md', 'later a'); write('b.md', 'later b');
      if (point === 'write') throw Error('test write failure');
    }
    return write(path, body, opt);
  });
  expect(() => ingest(doc('a.md','a'), doc('b.md','b'), doc('c.md','c'))).toThrow(/a\.md|b\.md/);
  expect([disk.readText('a.md'), disk.readText('b.md'), disk.readText('c.md')]).toEqual(['later a','later b',null]);
});

it('未提交的批次可通过错误中的批次号重试失败补偿', () => {
  const write = disk.write.bind(disk);
  vi.spyOn(disk, 'remove').mockImplementationOnce(() => { throw Error('busy'); });
  vi.spyOn(disk, 'write').mockImplementation((path, body, opt) => {
    if (path === 'b.md') throw Error('test write failure');
    return write(path, body, opt);
  });
  const res = engine.ingestVaultBatch({ actorId: 'owner', sourceKind: 'markdown', sourceLabel: '验证',
    files: [doc('a.md', 'a'), doc('b.md', 'b')] });
  if (res.ok) throw Error('应报告补偿失败');
  expect(disk.readText('a.md')).toBe('a');
  const batchId = res.message.match(/vbt_[A-Z0-9]{26}/)?.[0];
  expect(batchId).toBeTruthy(); expect(rollback(batchId!).ok).toBe(true);
  expect(disk.exists('a.md')).toBe(false);
});

it('文件恢复后数据库事务中断可接续，未登记成功事件', () => {
  const seed = ingest(doc('a.md','old'));
  const batch = ingest(doc('a.md','new'), doc('b.md','b'));
  storage.memoryDb.exec(`CREATE TRIGGER stop_ack BEFORE UPDATE ON vault_import_batches BEGIN SELECT RAISE(ABORT,'test'); END`);
  expect(rollback(batch.batchId).ok).toBe(false);
  storage.memoryDb.exec('DROP TRIGGER stop_ack');
  expect(rollback(batch.batchId)).toMatchObject({ ok: true, data: { restoredCount: 2 } });
  expect(storage.getVaultDocDetail(seed.docIds[0]!)).toMatchObject({ currentVersion: 1, body: 'old', diskChanged: false });
  expect(storage.getVaultDocDetail(batch.docIds[0]!)).toBeNull();
  const events = storage.controlDb.prepare(`SELECT payload FROM sf_events WHERE type='vault.batch_rolled_back'`).all();
  expect(events).toHaveLength(1); expect(JSON.parse(String(events[0]!.payload))).toMatchObject({ fileCount: 2 });
});

it.each(['readBuffer', 'write', 'remove'] as const)('回滚 %s 失败能重试，不提前记成功', (op) => {
  const seed = ingest(doc('a.md', 'old'));
  const batch = ingest(doc('a.md', 'new'), doc('b.md', 'b'));
  const spy = vi.spyOn(disk, op).mockImplementationOnce(() => { throw Error('locked'); });
  expect(rollback(batch.batchId)).toMatchObject({ ok: false, code: 'BATCH_ROLLBACK_FAILED', message: expect.stringMatching(/\.md/) });
  spy.mockRestore();
  expect(storage.listVaultImportBatches().find(b => b.batchId === batch.batchId)).toMatchObject({ status: 'committed', rolledBackAt: null });
  expect(rollback(batch.batchId)).toMatchObject({ ok: true, data: { status: 'rolled_back' } });
  expect(disk.readText('a.md')).toBe('old'); expect(disk.exists('b.md')).toBe(false);
  expect(storage.getVaultDocDetail(seed.docIds[0]!)).toMatchObject({ currentVersion: 1, diskChanged: false });
  expect(storage.getVaultDocDetail(batch.docIds[0]!)).toBeNull();
});

it('列表以外的批次按主键回执，报告受保护的外部保存', () => {
  const old = ingest(doc('old.md','old'), doc('edit.md','before'));
  disk.write('edit.md','after');
  for (let i = 0; i < 50; i++) ingest(doc(`${i}.md`, 'f'));
  expect(storage.listVaultImportBatches().some(b => b.batchId === old.batchId)).toBe(false);
  const result = rollback(old.batchId);
  expect(result).toMatchObject({ ok: true, data: { batchId: old.batchId, status: 'rolled_back', restoredCount: 1,
    skipped: [expect.objectContaining({ relPath: 'edit.md' })] } });
  expect(disk.exists('old.md')).toBe(false); expect(disk.readText('edit.md')).toBe('after');
});

it('覆盖保留隐藏，撤销尊重批次后隐藏决定', () => {
  const seed = ingest({ ...doc('a.md','a'), aiVisible: false }, doc('b.md','b'));
  const batch = ingest(doc('a.md','new'), doc('b.md','new'));
  expect(storage.getVaultDocDetail(seed.docIds[0]!)?.aiVisible).toBe(false);
  storage.setVaultDocAiVisible(seed.docIds[1]!, false);
  expect(rollback(batch.batchId).ok).toBe(true);
  expect(seed.docIds.map(id => storage.getVaultDocDetail(id)?.aiVisible)).toEqual([false, false]);
});

it('路由与存储均拒绝缺失正文、错误类型、空项，允许明确空字符串', async () => {
  const sendJson = vi.fn(), respondDomain = vi.fn();
  const route = (files: unknown[]) => tryHandleMemoryVaultRoutes({ method: 'POST', subpath: '/vault/ingest', seg: ['vault','ingest'],
    deps: { engine }, requireOwner: () => true, readJsonBodyOrReply: () => ({ body: { files } }),
    actorFromBody: () => 'owner', panelAttribution: () => ({}), sendJson, respondDomain } as never);
  for (const bad of [null, [], { relPath: 'a.md' }, { relPath: 'a.md', content: null }, { ...doc('a.md',''), aiVisible: 'false' }]) {
    const files = [doc('good.md','ok'), bad];
    await route(files);
    expect(sendJson).toHaveBeenLastCalledWith(400, false, null, expect.objectContaining({ message: expect.stringContaining('[1]') }));
    expect(() => ingest(...files as Parameters<typeof ingest>)).toThrow(/\[1\]/);
    expect(disk.exists('good.md')).toBe(false);
  }
  await route([doc('a.md','')]); expect(disk.readText('a.md')).toBe('');
});
