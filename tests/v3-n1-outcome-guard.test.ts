import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { N1ProjectFollowService, type N1FollowPorts, type N1TurnEnd } from '../src/app/projects/n1-project-follow-service.ts';
import { panelAttribution } from '../src/host/route-helpers.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
async function setup(max = 2, fail = false) {
  const dir = mkdtempSync(join(tmpdir(), 'sf-n1-turn-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');
  const engine = new SuperfishEngine(storage);
  const sent: Parameters<N1FollowPorts['prompt']>[0][] = [];
  const ports: N1FollowPorts = { controlDb: db, engine, actor: panelAttribution(true, 'owner'),
    async prompt(input) {
      sent.push(input);
      if (db.isTransaction) throw new Error('prompt inside transaction');
      if (fail) throw new Error('unavailable');
      return { confirmed: true, status: 'running', message: '已开跑' };
    } };
  const service = new N1ProjectFollowService(ports);
  const pid = (await service.createProject({ name: '查岗验证' })).id;
  const bot = engine.createBot({ name: '编辑' }, 'owner');
  if (!bot.ok) throw new Error(bot.message);
  const session = engine.upsertSession({ host: 'dsh', sessionId: 'native', botId: bot.data.botId, status: 'idle', title: '终稿编辑' });
  if (!session.ok) throw new Error(session.message);
  const uid = session.data.sessionUid;
  await service.bindProjectSessions(pid, { hostSessionIds: ['native'] });
  service.saveProjectSettings(pid, { managerSessionUid: null, maxNudgeRounds: max });
  const input = { name: '手册', spec: '含示意图', teamSessionUids: [uid] };
  const { id } = await service.createOutcome(pid, input);
  const current = () => service.listOutcomes(pid).find(o => o.id === id)!;
  const end = async (seq: number, message = '', extra: Partial<N1TurnEnd> = {}) => {
    await service.handleSessionTurnEnd('native', { seq, text: message, ...extra });
    return current();
  };
  return { pid, id, uid, service, input, sent, ports, db, end, current };
}

describe('N1 automatic turn guard', () => {
  it('ingests anchored file delivery exactly once, resets nudges, records source and stops polling', async () => {
    const { id, uid, end, db, sent } = await setup();
    expect((await end(1)).nudgeCount).toBe(1);
    const result = await end(2, `成果编号：${id}\n交付：/work/final.png`);
    expect(result).toMatchObject({ status: 'review', nudgeCount: 0, blockReason: null, deliveryCount: 1,
      versions: [{ kind: 'image', uri: '/work/final.png', bySessionUid: uid, byHostSessionId: 'native', byBotName: '编辑' }] });
    expect(result.events.at(-1)).toMatchObject({ kind: 'delivery', deliveryId: result.versions[0]?.id });
    expect(db.prepare('SELECT source_kind,source_seq FROM sf_outcome_deliveries').get()).toEqual({ source_kind: 'turn', source_seq: 2 });
    expect((await end(2, `成果编号：${id}\n交付：/work/final.png`)).deliveryCount).toBe(1);
    expect((await end(3)).status).toBe('review');
    expect(sent).toHaveLength(2);
  });

  it('supports explicit text delivery and skips missing or different anchors for automatic intake', async () => {
    const { id, end, sent } = await setup();
    expect((await end(1, '成果编号：out_other\n交付：/elsewhere.png')).events).toHaveLength(1);
    expect((await end(2, '交付：/work/draft.png')).deliveryCount).toBe(0);
    expect((await end(3, `【成果编号：${id}】\n【交付回执】整篇文稿`)).versions).toMatchObject([{ uri: '整篇文稿', kind: 'text' }]);
    expect(sent).toHaveLength(2);
  });

  it('records concrete progress without treating a draft path as delivery or incrementing the count', async () => {
    const { id, end, sent } = await setup();
    await end(1);
    const progress = await end(2, `成果编号：${id}\n进展：已完成示意图草稿 /work/draft.png，还需校对。`);
    expect(progress).toMatchObject({ status: 'running', deliveryCount: 0, nudgeCount: 1 });
    expect(progress.progressNote).toContain('已完成示意图草稿');
    expect(progress.events.at(-1)?.kind).toBe('progress');
    expect(sent).toHaveLength(2);
  });

  it('stops on an explicit blocker and resumes only on a new revision request', async () => {
    const { id, uid, service, end, sent } = await setup();
    await end(1);
    const blocked = await end(2, '受阻：缺少凭证，无法继续');
    expect(blocked).toMatchObject({ status: 'blocked', deliveryCount: 0, nudgeCount: 1 });
    expect(blocked.blockReason).toContain('缺少凭证');
    expect(blocked.events.at(-1)?.kind).toBe('blocked');
    expect((await end(3)).events).toEqual(blocked.events);
    expect(sent).toHaveLength(2);
    const next = await service.pushOutcomeAsk(id, { text: '重新排版', targetSessionUids: [uid], isRevision: true });
    expect(next.outcome).toMatchObject({ status: 'running', nudgeCount: 0, blockReason: null });
    expect((await end(4, '', { requestIds: [sent[0]!.requestId] })).nudgeCount).toBe(0);
    expect((await end(5, '', { requestIds: [sent.at(-1)!.requestId] })).nudgeCount).toBe(1);
  });

  it('commits the turn before reentry and deduplicates across service instances and older sequences', async () => {
    const { service, ports, sent, current } = await setup();
    const duplicate = new N1ProjectFollowService(ports);
    await Promise.all([service.handleSessionTurnEnd('native', { seq: 8 }), duplicate.handleSessionTurnEnd('native', { seq: 8 })]);
    await duplicate.handleSessionTurnEnd('native', { seq: 7 });
    await duplicate.handleSessionTurnEnd('different', { seq: 9 });
    expect(current().nudgeCount).toBe(1);
    expect(current().events.filter(e => e.kind === 'nudge')).toHaveLength(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('提交交付物、具体进展或受阻原因');
    expect(sent[1]!.hostSessionId).toBe('native');
    expect(sent[1]!.text).toContain(`成果编号：${current().id}`);
  });

  it('nudges up to the configured limit then blocks on the next silent turn', async () => {
    const { end, sent } = await setup();
    expect((await end(1)).nudgeCount).toBe(1);
    expect((await end(2, '收到')).nudgeCount).toBe(2);
    const capped = await end(3);
    expect(capped).toMatchObject({ status: 'blocked', nudgeCount: 2, blockReason: '自动催收已达上限仍未收到交付或有效交代' });
    expect((await end(4)).events.map(e => e.kind)).toEqual(['requirement','nudge','nudge','blocked']);
    expect(sent).toHaveLength(3);
  });

  it('zero rounds blocks immediately and manual intake clears the block', async () => {
    const { id, service, end, sent } = await setup(0);
    expect(await end(1)).toMatchObject({ status: 'blocked', nudgeCount: 0, maxNudgeRounds: 0 });
    expect(sent).toHaveLength(1);
    expect(service.intakeOutcomeVersion(id, { title: '手稿', content: '正文' })).toMatchObject({ status: 'review', blockReason: null, nudgeCount: 0 });
  });

  it('does not follow up a failed dispatch, an unbound session or another project', async () => {
    const { service, pid, uid, id, end, sent } = await setup(2, true);
    expect((await end(1)).events[0]?.text).toContain('1 个投递失败');
    expect(sent).toHaveLength(1);
    const other = await service.createProject({ name: '另一个项目' });
    await expect(service.createOutcome(other.id, { name: '跨项目', spec: '说明', teamSessionUids: [uid] })).rejects.toThrow('不属于');
    await service.unbindProjectSession(pid, uid);
    await expect(service.pushOutcomeAsk(id, { targetSessionUids: [uid], text: '确认', isRevision: false })).rejects.toThrow('不属于');
    expect((await end(2)).nudgeCount).toBe(0);
  });

  it('reads supplied turn ports and keeps a revision of one outcome isolated in a shared conversation', async () => {
    const { ports, id, pid, service, input, sent, current } = await setup();
    const other = await service.createOutcome(pid, { ...input, name: '另一个交付' });
    const read = new N1ProjectFollowService({ ...ports, readTurn: async () => ({ seq: 8, requestIds: [sent[0]!.requestId],
      presented: [{ path: '/work/demo.mp4', description: '剪辑成片' }] }) });
    await read.handleSessionTurnEnd('native');
    expect(current().id).toBe(id);
    expect(current().versions).toMatchObject([{ kind: 'video', title: '剪辑成片' }]);
    expect(service.listOutcomes(pid).find(o => o.id === other.id)).toMatchObject({ status: 'running', deliveryCount: 0, nudgeCount: 0 });
  });
  it('tracks progress-only (non-revision) asks: brings back progress note without new version and nudges silent replies', async () => {
    const { pid, uid, service, db } = await setup(2);
    const created = await service.createOutcome(pid, { name: '只问进展稿', spec: '先了解进度', teamSessionUids: [] });
    expect(created.status).toBe('pending');
    await service.pushOutcomeAsk(created.id, { text: '先只说说构思', targetSessionUids: [uid], isRevision: false });
    const row = db.prepare('SELECT dispatch_json FROM sf_outcome_events WHERE outcome_id=? ORDER BY rowid DESC LIMIT 1').get(created.id) as { dispatch_json: string };
    const reqId = JSON.parse(row.dispatch_json)[0].requestId as string;

    await service.handleSessionTurnEnd('native', { seq: 50, requestIds: [reqId], text: `成果编号：${created.id}\n进展：已确定深海蓝主色，稍后出图` });
    const afterProgress = service.listOutcomes(pid).find(o => o.id === created.id)!;
    expect(afterProgress.progressNote).toContain('深海蓝主色');
    expect(afterProgress.versions.length).toBe(0);
    expect(afterProgress.events.at(-1)?.kind).toBe('progress');

    await service.pushOutcomeAsk(created.id, { text: '再问一次进展', targetSessionUids: [uid], isRevision: false });
    const row2 = db.prepare('SELECT dispatch_json FROM sf_outcome_events WHERE outcome_id=? ORDER BY rowid DESC LIMIT 1').get(created.id) as { dispatch_json: string };
    const reqId2 = JSON.parse(row2.dispatch_json)[0].requestId as string;
    const nudgeBefore = afterProgress.nudgeCount;
    await service.handleSessionTurnEnd('native', { seq: 51, requestIds: [reqId2], text: '嗯' });
    const afterSilent = service.listOutcomes(pid).find(o => o.id === created.id)!;
    expect(afterSilent.nudgeCount).toBe(nudgeBefore + 1);
  });
});
