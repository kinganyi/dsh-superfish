// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { SuperfishEngine, createToolsEngineProxy } from '../src/domain/engine.ts';
import { AnalysisRunner } from '../src/app/analysis-runner.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { buildAnalysisToolDefinitions } from '../src/host/analysis-tools.ts';
import * as llm from '../src/app/llm-runtime-helper.ts';

let root: string, db: SqliteStorage, engine: SuperfishEngine;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'sf-sec-analysis-'));
  db = SqliteStorage.open({ dataDir: root, memoryAccessRetention: false });
  engine = new SuperfishEngine(db);
});
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
function add(label: string, aiVisible = true) {
  const result = engine.writeMemory({ title: label, body: `${label}的详情`, tags: [label], scopeKind: 'project',
    scopeId: 'test', kind: 'fact', aiVisible, createdByKind: 'human', createdById: 'owner', origin: 'human' });
  if (!result.ok) throw Error(result.message);
  return result.data.entry;
}
const groupKind = 'memory_consolidate' as const;
it('隐藏记忆不参与认领和正文读取，恢复可见后仍能认领', () => {
  const hidden = add('保密拍摄标题', false), shown = add('公开镜头');
  const res = engine.pullNextAnalysisBatch({ groupKind });
  if (!res.ok) throw Error(res.message);
  expect(res.data.items.map(i => i.entryId)).toEqual([shown.entryId]);
  expect(engine.reportAnalysisBatch({ batchId: res.data.batch.batchId, actorId: 'owner' }).ok).toBe(true);
  engine.setMemoryAiVisible(hidden.entryId, true, 'owner');
  expect(engine.pullNextAnalysisBatch({ groupKind })).toMatchObject({ data: { items: [{ entryId: hidden.entryId }] } });
});

it('工具返回前重新核验已认领样本，拒绝公开刚撤回的正文与元数据', async () => {
  const hidden = add('撤回的资料'), shown = add('保留的八音盒');
  db.upsertSession({ host: 'dsh', sessionId: 'analyst', status: 'active', title: '分析' });
  const [tool] = buildAnalysisToolDefinitions({ engine: createToolsEngineProxy(engine),
    onAnalystSessionMarked: () => { engine.setMemoryAiVisible(hidden.entryId, false, 'owner'); } });
  const res = await tool!.execute({ groupKind }, { callId: 'call', agent: { id: 'analyst' } });
  expect(res).toMatchObject({ batch: { itemCount: 1 }, items: [{ entryId: shown.entryId }] });
  expect(JSON.stringify(res)).not.toContain(hidden.title); expect(JSON.stringify(res)).not.toContain(hidden.entryId);
});

it.each(['empty','failure'])('联邦检索 %s，送模复查认领样本和最近记忆', async mode => {
  const hidden = add('撤回条目'), shown = add('有效分镜'), other = add('不可见的背景资料', false);
  const pull = engine.pullNextAnalysisBatch({ groupKind });
  if (!pull.ok) throw Error(pull.message);
  vi.spyOn(engine, 'searchFederated').mockImplementation(() => {
    if (mode === 'failure') throw Error('unavailable');
    return { ok: true, data: { hits: [] } } as never;
  });
  const recent = vi.spyOn(engine, 'listMemories').mockImplementation(() => ({ ok: true, effects: [],
    data: [other, db.getMemoryDetail(hidden.entryId)!, shown] }));
  vi.spyOn(llm, 'resolveLlmRoute').mockImplementation(async () => {
    engine.setMemoryAiVisible(hidden.entryId, false, 'owner');
    return { provider: 'test', model: 'test' } as never;
  });
  const stream = vi.spyOn(llm, 'streamLlmText').mockResolvedValue({ ok: true, text: '{"proposals":[]}' } as never);
  const runner = new AnalysisRunner({ engine, llm: { stream: vi.fn() } as never, outbox: new EffectsOutbox() });
  const out = await runner.runBatch(pull.data.batch, pull.data.items);
  expect(out).toMatchObject({ status: 'done', processedCount: 1 });
  expect(recent).toHaveBeenCalledWith(expect.objectContaining({ aiVisibleOnly: true }));
  const prompt = stream.mock.calls[0]![1].prompt;
  expect(prompt).toContain(shown.title);
  for (const item of [hidden, other]) { expect(prompt).not.toContain(item.title); expect(prompt).not.toContain(item.entryId); }
});
