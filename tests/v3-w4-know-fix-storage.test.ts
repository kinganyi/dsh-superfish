// @vitest-environment node
/**
 * W4 知识存储安全修复 · 存储层复现用例（R1 / R2 / R5）。
 * 先于修复编写：当前实现应在这些用例上变红。
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';

let root = '';
let storage: SqliteStorage | undefined;

function makeWorld(): SqliteStorage {
  root = mkdtempSync(join(tmpdir(), 'sf-w4-know-fix-storage-'));
  storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  return storage;
}

function vaultAbs(relPath: string): string {
  return join(storage!.getStorageLocations().vaultRoot, relPath);
}

function makeDoc(relPath: string, content: string): string {
  const engine = new SuperfishEngine(storage!);
  const res = engine.createVaultDoc({ relPath, content, actorId: 'owner' });
  if (!res.ok) throw new Error(`createVaultDoc failed: ${res.code} ${res.message}`);
  return res.data.docId;
}

function markMissing(docId: string): void {
  storage!.memoryDb
    .prepare("UPDATE vault_doc SET presence = 'missing', missing_since = ? WHERE doc_id = ?")
    .run('2026-12-27T00:00:00.000Z', docId);
}

afterEach(() => {
  try { storage?.close(); } catch { /* ignore */ }
  storage = undefined;
  try { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  vi.restoreAllMocks();
});

describe('R1 快照还原不得覆盖磁盘上已存在的文件', () => {
  it('对未缺失的文档传 docId：返回 VAULT_DOC_NOT_MISSING，且不改写磁盘新内容', () => {
    const s = makeWorld();
    const docId = makeDoc('r1/未缺失.md', '旧快照正文');
    writeFileSync(vaultAbs('r1/未缺失.md'), '磁盘上的新版内容', 'utf8');

    const res = s.restoreMissingVaultDoc(docId, 'owner');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VAULT_DOC_NOT_MISSING');
    expect(readFileSync(vaultAbs('r1/未缺失.md'), 'utf8')).toBe('磁盘上的新版内容');
  });

  it('缺失文档但目标路径在磁盘上已重新出现：返回 VAULT_RESTORE_TARGET_EXISTS，绝不覆盖', () => {
    const s = makeWorld();
    const docId = makeDoc('r1/已回盘.md', '旧快照正文');
    unlinkSync(vaultAbs('r1/已回盘.md'));
    markMissing(docId);
    writeFileSync(vaultAbs('r1/已回盘.md'), '外部已恢复的新版', 'utf8');

    const res = s.restoreMissingVaultDoc(docId, 'owner');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VAULT_RESTORE_TARGET_EXISTS');
    expect(readFileSync(vaultAbs('r1/已回盘.md'), 'utf8')).toBe('外部已恢复的新版');
    const row = s.memoryDb.prepare('SELECT presence FROM vault_doc WHERE doc_id = ?').get(docId) as { presence: string };
    expect(row.presence).toBe('missing');
  });

  it('缺失且目标不存在：独占落盘成功，状态回到 present，无临时文件残留', () => {
    const s = makeWorld();
    const docId = makeDoc('r1/可还原.md', '可还原的快照正文');
    unlinkSync(vaultAbs('r1/可还原.md'));
    markMissing(docId);

    const res = s.restoreMissingVaultDoc(docId, 'owner');
    expect(res.ok).toBe(true);
    expect(readFileSync(vaultAbs('r1/可还原.md'), 'utf8')).toBe('可还原的快照正文');
    const row = s.memoryDb.prepare('SELECT presence, current_version FROM vault_doc WHERE doc_id = ?').get(docId) as {
      presence: string; current_version: number;
    };
    expect(row.presence).toBe('present');
    expect(readdirSync(dirname(vaultAbs('r1/可还原.md'))).filter((n) => n.includes('.tmp')).length).toBe(0);
  });
});

describe('R2 确认删除缺失记录前必须重查磁盘并保留历史', () => {
  it('磁盘上已重新出现该文件：返回 VAULT_DOC_PRESENT_ON_DISK，快照一行不删', () => {
    const s = makeWorld();
    const docId = makeDoc('r2/回盘.md', '回盘文档正文');
    unlinkSync(vaultAbs('r2/回盘.md'));
    markMissing(docId);
    writeFileSync(vaultAbs('r2/回盘.md'), '磁盘重新出现的文件', 'utf8');
    const before = Number((s.memoryDb.prepare('SELECT count(*) AS n FROM vault_version WHERE doc_id = ?').get(docId) as { n: number }).n);
    expect(before).toBeGreaterThan(0);

    const res = s.confirmDeleteMissingVaultDoc(docId, 'owner_confirmed_delete', 'owner');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('VAULT_DOC_PRESENT_ON_DISK');
    const after = Number((s.memoryDb.prepare('SELECT count(*) AS n FROM vault_version WHERE doc_id = ?').get(docId) as { n: number }).n);
    expect(after).toBe(before);
    expect(s.memoryDb.prepare('SELECT 1 AS x FROM vault_doc WHERE doc_id = ?').get(docId)).toBeTruthy();
  });

  it('确实缺失的文档仍可确认删除（回归基准）', () => {
    const s = makeWorld();
    const docId = makeDoc('r2/真缺失.md', '真缺失正文');
    unlinkSync(vaultAbs('r2/真缺失.md'));
    markMissing(docId);
    const res = s.confirmDeleteMissingVaultDoc(docId, '确认删除', 'owner');
    expect(res.ok).toBe(true);
    expect(s.memoryDb.prepare('SELECT 1 AS x FROM vault_doc WHERE doc_id = ?').get(docId)).toBeUndefined();
  });
});

describe('R5 移动存储层加固', () => {
  it('expectedRelPath 与当前 rel_path 不一致：VAULT_MOVE_CONFLICT，文件不动', () => {
    const s = makeWorld();
    const docId = makeDoc('r5/旧路径.md', '移动前正文');
    const m3 = (s as unknown as { m3: { moveVaultDoc: (p: Record<string, unknown>) => { ok: boolean; code?: string } } }).m3;
    const res = m3.moveVaultDoc({ docId, relPath: 'r5/新路径.md', actorId: 'owner', expectedRelPath: 'r5/别的路径.md' });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('VAULT_MOVE_CONFLICT');
    expect(existsSync(vaultAbs('r5/旧路径.md'))).toBe(true);
    expect(existsSync(vaultAbs('r5/新路径.md'))).toBe(false);
  });

  it('baseVersion 不一致：VAULT_MOVE_CONFLICT', () => {
    const s = makeWorld();
    const docId = makeDoc('r5/版本基线.md', '版本基线正文');
    const m3 = (s as unknown as { m3: { moveVaultDoc: (p: Record<string, unknown>) => { ok: boolean; code?: string } } }).m3;
    const res = m3.moveVaultDoc({ docId, relPath: 'r5/版本基线新.md', actorId: 'owner', baseVersion: 99 });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('VAULT_MOVE_CONFLICT');
  });

  it('文档登记的根与当前 vaultFiles 根不一致：VAULT_ROOT_MISMATCH，不盲用当前根动文件', () => {
    const s = makeWorld();
    const docId = makeDoc('r5/根不符.md', '根不符正文');
    const orig = s.memoryDb.prepare('SELECT root_fingerprint, root_path FROM vault_root LIMIT 1').get() as { root_fingerprint: string; root_path: string };
    s.memoryDb.prepare('UPDATE vault_root SET root_path = ? WHERE root_fingerprint = ?').run(join(root, '另一个根目录'), orig.root_fingerprint);
    try {
      const m3 = (s as unknown as { m3: { moveVaultDoc: (p: Record<string, unknown>) => { ok: boolean; code?: string } } }).m3;
      const res = m3.moveVaultDoc({ docId, relPath: 'r5/根不符新.md', actorId: 'owner' });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('VAULT_ROOT_MISMATCH');
      expect(existsSync(vaultAbs('r5/根不符.md'))).toBe(true);
    } finally {
      s.memoryDb.prepare('UPDATE vault_root SET root_path = ? WHERE root_fingerprint = ?').run(orig.root_path, orig.root_fingerprint);
    }
  });

  it('源路径是目录（非普通文件）：拒绝移动', () => {
    const s = makeWorld();
    const docId = makeDoc('r5/源是目录.md', '源是目录正文');
    unlinkSync(vaultAbs('r5/源是目录.md'));
    mkdirSync(vaultAbs('r5/源是目录.md'));
    const m3 = (s as unknown as { m3: { moveVaultDoc: (p: Record<string, unknown>) => { ok: boolean; code?: string } } }).m3;
    const res = m3.moveVaultDoc({ docId, relPath: 'r5/源是目录新.md', actorId: 'owner' });
    expect(res.ok).toBe(false);
  });

  it('带基线且一致时可移动（成功基线）', () => {
    const s = makeWorld();
    const docId = makeDoc('r5/正常.md', '正常移动正文');
    const m3 = (s as unknown as { m3: { moveVaultDoc: (p: Record<string, unknown>) => { ok: boolean; code?: string } } }).m3;
    const res = m3.moveVaultDoc({ docId, relPath: 'r5/正常新.md', actorId: 'owner', expectedRelPath: 'r5/正常.md', baseVersion: 1 });
    expect(res.ok).toBe(true);
    expect(existsSync(vaultAbs('r5/正常新.md'))).toBe(true);
  });
});
