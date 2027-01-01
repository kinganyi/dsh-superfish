// @vitest-environment node
/**
 * SRC-1 regression: ingestVaultBatch AI visibility defaults.
 * - New batch doc with omitted aiVisible defaults to AI-visible (aiVisible=true), matching createVaultDoc / HTTP route / schema default 1.
 * - New batch doc with explicit aiVisible=false stays private (aiVisible=false).
 * - Overwriting an existing private doc with omitted aiVisible NEVER loosens privacy (stays private);
 *   overwriting a visible doc with explicit aiVisible=false tightens to private.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';

type World = { storage: SqliteStorage; engine: SuperfishEngine; root: string };
let activeWorld: World | null = null;

function makeWorld(): World {
  const root = mkdtempSync(join(tmpdir(), 'sf-src1-aivisible-'));
  const storage = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  const engine = new SuperfishEngine(storage);
  activeWorld = { storage, engine, root };
  return activeWorld;
}

afterEach(() => {
  try { activeWorld?.storage.close(); } catch { /* ignore */ }
  try { if (activeWorld?.root) rmSync(activeWorld.root, { recursive: true, force: true }); } catch { /* ignore */ }
  activeWorld = null;
});

function detailAiVisible(w: World, docId: string): boolean {
  const r = w.engine.getVaultDocDetail(docId);
  if (!r.ok) throw new Error(r.message);
  return r.data.aiVisible;
}

describe('SRC-1 ingestVaultBatch aiVisible default and privacy non-loosening', () => {
  it('new ingest with omitted aiVisible defaults to AI-visible while explicit false stays private', () => {
    const w = makeWorld();
    const ing = w.engine.ingestVaultBatch({
      sourceKind: 'markdown', actorId: 'owner', sourceLabel: '省略可见性导入',
      files: [
        { relPath: '批导/默认可见.md', content: '默认可见正文 v1' },
        { relPath: '批导/显式私密.md', content: '私密正文 v1', aiVisible: false },
      ],
    });
    expect(ing.ok).toBe(true);
    if (!ing.ok) return;
    expect(ing.data.docIds).toHaveLength(2);
    expect(detailAiVisible(w, ing.data.docIds[0]!)).toBe(true);
    expect(detailAiVisible(w, ing.data.docIds[1]!)).toBe(false);
  });

  it('overwriting a private doc with omitted aiVisible never loosens privacy, and explicit false tightens a visible doc', () => {
    const w = makeWorld();
    const ing1 = w.engine.ingestVaultBatch({
      sourceKind: 'markdown', actorId: 'owner', sourceLabel: '初建两条',
      files: [
        { relPath: '批导/私密保留.md', content: '私密 v1', aiVisible: false },
        { relPath: '批导/覆盖收紧.md', content: '公开 v1', aiVisible: true },
      ],
    });
    expect(ing1.ok).toBe(true);
    if (!ing1.ok) return;
    const privId = ing1.data.docIds[0]!;
    const pubId = ing1.data.docIds[1]!;
    expect(detailAiVisible(w, privId)).toBe(false);
    expect(detailAiVisible(w, pubId)).toBe(true);

    const ing2 = w.engine.ingestVaultBatch({
      sourceKind: 'markdown', actorId: 'owner', sourceLabel: '覆盖省略与显式收紧',
      files: [
        { relPath: '批导/私密保留.md', content: '私密 v2（省略 aiVisible）' },
        { relPath: '批导/覆盖收紧.md', content: '收紧为私密 v2', aiVisible: false },
      ],
    });
    expect(ing2.ok).toBe(true);
    expect(detailAiVisible(w, privId)).toBe(false);
    expect(detailAiVisible(w, pubId)).toBe(false);
  });
});
