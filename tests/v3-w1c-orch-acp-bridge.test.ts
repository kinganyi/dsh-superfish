import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { N1ExecutionBridge, type N1BridgePortInput, type N1ExecutionBridgePorts,
  type TrustedExecutionEvent } from '../src/app/orchestration/n1-execution-bridge.ts';
import { resolveExecutionPlan } from '../src/app/orchestration/execution-plan-resolver.ts';
import { N1ProjectFollowService } from '../src/app/projects/n1-project-follow-service.ts';
import { createRuntimeProbeAdapter, RuntimeCatalogService } from '../src/app/runtime-detect/runtime-catalog-service.ts';
import { EffectsOutbox } from '../src/app/effects-outbox.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { panelAttribution, createRouteContext } from '../src/host/route-helpers.ts';
import { createN1ExecutionObserver, handleN1ProjectRoutes, type N1RouteDeps } from '../src/host/routes/n1-project-routes.ts';
import { PersistentAcpClientPool, type AcpLaunch, type AcpTransport } from '../src/host/acp-prototype/PersistentAcpClientPool.ts';
import { ExternalExecutorRunner } from '../src/host/external-executor-runner.ts';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const handoff = readFileSync(new URL('../migration-handoff/w1c/n1-execution-links.sql', import.meta.url), 'utf8');
function database() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-w1c-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
  cleanup.push(() => storage.close());
  const db = storage.controlDb;
  ensureMigrations(db, 'control');
  db.exec(handoff);
  db.exec(handoff); // handoff is additive, not a new migration authority
  db.prepare(`INSERT INTO sf_runtime_nodes(node_id,name,host,ssh_user,work_dir,last_probe_status,last_probe_at,created_at,updated_at)
    VALUES ('station','工作站','localhost','local','/workspace','ready',?,?,?)`).run(epoch, epoch, epoch);
  return { dir, db, storage };
}
const epoch = '2026-12-26T00:00:00.000Z';
async function fixture(overrides: N1ExecutionBridgePorts = {}) {
  const { dir, db, storage } = database();
  const engine = new SuperfishEngine(storage);
  let at = Date.parse(epoch);
  const sent: N1BridgePortInput[] = [];
  const native = vi.fn(async (input: N1BridgePortInput) => {
    sent.push(input);
    return { confirmed: true, status: 'running' as const };
  });
  const acp = vi.fn(async (input: N1BridgePortInput) => {
    sent.push(input);
    return { confirmed: true, claimed: true, status: 'running' as const };
  });
  const avatar = vi.fn(async (input: N1BridgePortInput) => {
    sent.push(input);
    return { confirmed: true, claimed: false, status: 'running' as const, message: '已读' };
  });
  const adapters = { now: () => new Date(at).toISOString(), checkIntervalMs: 100, leaseMs: 1000,
    dsh: native, acp, avatar, ...overrides };
  const legacy = vi.fn(async () => { throw new Error('legacy prompt must not run'); });
  const bridge = new N1ExecutionBridge(db, adapters);
  const reconnect = () => new N1ProjectFollowService({ controlDb: db, engine, actor: panelAttribution(true, 'owner'),
    executionBridge: new N1ExecutionBridge(db, adapters), prompt: legacy });
  const service = reconnect();
  const pid = (await service.createProject({ name: '同轮验收' })).id;
  const seats = {} as Record<'dsh' | 'acp' | 'avatar' | 'dsh2', string>;
  for (const host of ['dsh', 'acp', 'avatar', 'dsh2'] as const) {
    const bot = engine.createBot({ name: `伙伴-${host}` }, 'owner');
    if (!bot.ok) throw new Error(bot.message);
    const session = engine.upsertSession({ host: 'dsh', sessionId: host, title: host, botId: bot.data.botId, status: 'idle', skipAutoMatch: true });
    if (!session.ok) throw new Error(session.message);
    seats[host] = session.data.sessionUid;
  }
  await service.bindProjectSessions(pid, { hostSessionIds: Object.keys(seats) });
  await service.updateProjectSession(pid, seats.acp, { locationGroup: 'local', executorKind: 'codex', executorModel: 'm1', shareRule: 'none' });
  await service.updateProjectSession(pid, seats.avatar, { locationGroup: 'device', deviceId: 'station', executorKind: 'claude', shareRule: 'selected_only' });
  const create = (...hosts: (keyof typeof seats)[]) => service.createOutcome(pid,
    { name: '封面', spec: '原始要求', teamSessionUids: hosts.map(h => seats[h]) });
  const deps: N1RouteDeps = { controlDb: db, engine, ctx: {}, outbox: new EffectsOutbox(), prefix: '/superfish/api', dataDir: dir, n1Execution: adapters };
  const current = (id: string) => service.listOutcomes(pid).find(item => item.id === id)!;
  return { create, bridge, deps, current, db, sent, pid, service, seats, reconnect, legacy, native, acp, avatar,
    advance: (ms = 100) => { at += ms; } };
}
function evidence(job: N1BridgePortInput, kind: TrustedExecutionEvent['kind'] = 'delivery', text = '封面甲'): TrustedExecutionEvent {
  if (job.plan.route === 'dsh') throw new Error('not an external seat');
  return { executionId: job.executionId, attempt: job.attempt, sessionUid: job.plan.sessionUid,
    route: job.plan.route, sourceEventId: `evt-${kind}`, text, kind };
}

describe('N1 → K1 commissioned seats with real control migrations', () => {
  it('resolves and freezes three routes with host-only adapters and does not count a read as a claim', async () => {
    const { create, service, pid, seats, db, sent, legacy, native, acp, avatar, deps } = await fixture();
    const item = await create();
    const path = `/n1/outcomes/${item.id}/ask`;
    const body = { text: '请各自交一版', targetSessionUids: [seats.dsh, seats.acp, seats.avatar], isRevision: true };
    let response: any;
    const context = createRouteContext({ method: 'POST', subpath: path, isOwner: true, peer: { principal: { kind: 'owner' } },
      seg: path.split('/'), sp: new URLSearchParams(), startedMs: Date.now(), deps, req: { method: 'POST', body } as never,
      res: { writeHead() {}, end(data: string) { response = JSON.parse(data); } } as never });
    expect(await handleN1ProjectRoutes(context)).toBe(true);
    expect(response.data.receipt).toMatchObject({ confirmedRunningCount: 2, queuedUnconfirmedCount: 1, failedCount: 0 });
    expect(sent.map(job => job.plan)).toMatchObject([{ route: 'dsh' }, { route: 'acp', modelRef: 'm1', shareRule: 'none' },
      { route: 'avatar', deviceId: 'station', executorKind: 'claude', shareRule: 'selected_only' }]);
    for (const adapter of [native, acp, avatar]) expect(adapter).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
    expect(sent.every(job => Object.isFrozen(job.plan) && job.attempt === 1)).toBe(true);
    expect(db.prepare('SELECT kind,status FROM sf_orch_steps ORDER BY kind').all()).toEqual([
      { kind: 'n1:acp', status: 'running' }, { kind: 'n1:avatar', status: 'leased' }, { kind: 'n1:dsh', status: 'running' }]);
    const binding = service.listProjectSessions(pid).find(b => b.sessionUid === seats.dsh)!;
    const inherited = resolveExecutionPlan({ binding, projectId: pid, hasConfig: false, bindingEpoch: 0,
      defaults: { deviceId: 'station', executorKind: 'custom', modelRef: 'partner-model' } });
    expect(inherited).toMatchObject({ route: 'avatar', modelRef: 'partner-model', shareRule: 'confirm_each' });
    const explicit = resolveExecutionPlan({ binding: { ...binding, locationGroup: 'local' }, projectId: pid, bindingEpoch: 0,
      defaults: { deviceId: 'station', executorKind: 'custom', modelRef: 'wrong' } });
    expect(explicit).toMatchObject({ route: 'dsh', modelRef: null, deviceId: null });
  });

  it('requires a real execution claim, validates provenance and records one terminal version even across restart', async () => {
    const { create, service, sent, db, current, deps, reconnect } = await fixture();
    const item = await create('avatar');
    expect(item.status).toBe('pending');
    const job = sent[0]!;
    await service.handleSessionTurnEnd('avatar', { seq: 1, requestIds: [job.requestId], text: '交付：前台文字' });
    expect(current(item.id).versions).toHaveLength(0);
    const observer = createN1ExecutionObserver(deps);
    const event = evidence(job);
    for (const wrong of [{ attempt: 2 }, { sessionUid: 'different' }, { route: 'acp' as const }, { executionId: 'missing' }]) {
      expect(observer.onExecutionEvent({ ...event, ...wrong })).toBe(false);
    }
    expect(observer.onExecutionEvent(evidence(job, 'claimed'))).toBe(true);
    expect(current(item.id).status).toBe('running');
    expect(observer.onExecutionEvent(evidence(job, 'progress', '正在绘制'))).toBe(true);
    expect(observer.onExecutionEvent(evidence(job, 'progress', '重复'))).toBe(false);
    expect(current(item.id).progressNote).toBe('正在绘制');
    expect(() => observer.onExecutionEvent({ ...event, media: 'link', text: 'invalid' })).toThrow();
    expect(observer.onExecutionEvent(event)).toBe(true);
    expect(reconnect().handleExecutionEvent(event)).toBe(false);
    expect(reconnect().handleExecutionEvent({ ...event, sourceEventId: 'duplicate-terminal' })).toBe(false);
    expect(current(item.id)).toMatchObject({ status: 'review', deliveryCount: 1, versions: [{ bySessionUid: job.plan.sessionUid, uri: '封面甲' }] });
    expect(db.prepare('SELECT disposition FROM sf_n1_execution_receipts ORDER BY rowid').all().map(r => r.disposition)).toEqual(['claimed','progress','delivery']);
    expect(db.prepare('SELECT status,attempt FROM sf_orch_steps').get()).toMatchObject({ status: 'succeeded', attempt: 1 });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  });

  it('keeps collecting native seats after progress and first review; rejects same-seat repeats', async () => {
    const { create, service, sent, current, seats } = await fixture();
    const { id } = await create('dsh', 'dsh2');
    const turn = (i: number, seq: number, text: string) => service.handleSessionTurnEnd(sent[i]!.plan.hostSessionId,
      { seq, requestIds: [sent[i]!.requestId], text });
    await turn(0, 10, '进展：已经完成草图');
    await turn(0, 11, '交付：甲稿');
    await turn(0, 12, '交付：重复甲稿');
    await turn(1, 20, '进展：已经完成线稿');
    expect(current(id)).toMatchObject({ status: 'review', deliveryCount: 1 });
    await turn(1, 21, '交付：乙稿');
    expect(current(id).versions).toMatchObject([{ bySessionUid: seats.dsh, uri: '甲稿' }, { bySessionUid: seats.dsh2, uri: '乙稿' }]);
    expect(new Set(current(id).versions.map(v => v.groupId)).size).toBe(1);
  });

  it('collects the second native seat’s delivery in the same round after the first seat blocks', async () => {
    const { create, service, sent, current, seats, advance } = await fixture();
    const { id } = await create('dsh', 'dsh2');
    advance(250); // Both reminders are overdue, but both leases are still live.
    await service.handleSessionTurnEnd('dsh', { seq: 10, requestIds: [sent[0]!.requestId], text: '受阻：缺少资料' });
    expect(current(id)).toMatchObject({ status: 'running', blockReason: null, deliveryCount: 0 });
    await service.handleSessionTurnEnd('dsh2', { seq: 20, requestIds: [sent[1]!.requestId], text: '交付：乙稿' });
    const item = current(id);
    expect(item).toMatchObject({ status: 'review', deliveryCount: 1, versions: [{ bySessionUid: seats.dsh2, uri: '乙稿' }] });
    expect(item.events.map(e => e.kind)).toEqual(['requirement', 'blocked', 'delivery']);
  });

  it('ignores an unclosed link from the previous requirement when the new ask blocks', async () => {
    const { create, service, sent, current, seats, db } = await fixture();
    const { id } = await create('dsh');
    await service.pushOutcomeAsk(id, { targetSessionUids: [seats.acp], isRevision: true, text: '换一稿' });
    expect(db.prepare('SELECT closed_reason FROM sf_n1_execution_links WHERE execution_id=?').get(sent[0]!.executionId))
      .toMatchObject({ closed_reason: null });
    expect(service.handleExecutionEvent(evidence(sent[1]!, 'blocked', '缺少原图'))).toBe(true);
    expect(current(id)).toMatchObject({ status: 'blocked', blockReason: '缺少原图' });
  });

  it('ignores an unclosed peer at lease expiry while the reporting seat has renewed', async () => {
    const { create, service, sent, current, advance } = await fixture();
    const { id } = await create('acp', 'avatar');
    advance(500);
    expect(service.handleExecutionEvent(evidence(sent[0]!, 'progress', '正在核对素材'))).toBe(true);
    advance(500);
    expect(service.handleExecutionEvent(evidence(sent[0]!, 'blocked', '缺少底图'))).toBe(true);
    expect(current(id)).toMatchObject({ status: 'blocked', blockReason: '缺少底图' });
  });

  it('accepts two external seats in either callback order and fences old requests and rebinding', async () => {
    const { create, service, pid, seats, sent, current } = await fixture();
    const { id } = await create('acp', 'avatar');
    expect(service.handleExecutionEvent(evidence(sent[1]!))).toBe(true);
    expect(service.handleExecutionEvent(evidence(sent[0]!, 'delivery', '封面乙'))).toBe(true);
    expect(current(id).versions.map(v => v.uri)).toEqual(['封面甲', '封面乙']);
    expect(new Set(current(id).versions.map(v => v.groupId)).size).toBe(1);
    const ask = () => service.pushOutcomeAsk(id, { targetSessionUids: [seats.acp], isRevision: true, text: '换一稿' });
    await ask();
    await ask();
    expect(service.handleExecutionEvent(evidence(sent[2]!))).toBe(false);
    await service.updateProjectSession(pid, seats.acp, { executorModel: 'm2' });
    expect(service.handleExecutionEvent(evidence(sent[3]!))).toBe(false);
    expect(current(id).versions).toHaveLength(2);
  });

  it('does not let one blocked seat withdraw another seat or a due reminder imply a worker claim', async () => {
    const { create, service, sent, advance, current } = await fixture();
    const waiting = await create('avatar');
    advance();
    expect(await service.collectDueExecutions()).toBe(1);
    expect(current(waiting.id)).toMatchObject({ status: 'pending', nudgeCount: 1 });
    expect(service.handleExecutionEvent(evidence(sent[0]!))).toBe(true);
    const { id } = await create('acp', 'avatar');
    expect(service.handleExecutionEvent(evidence(sent[2]!, 'blocked', '工作站暂不可用'))).toBe(true);
    expect(service.handleExecutionEvent(evidence(sent[3]!))).toBe(true);
    expect(current(id)).toMatchObject({ status: 'review', deliveryCount: 1 });
    expect(current(id).events.map(e => e.kind)).toEqual(['requirement', 'blocked', 'delivery']);
  });

  it('reserves before I/O, accepts a reentrant finish and never replays an identical commission', async () => {
    const calls: N1BridgePortInput[] = [];
    const f = await fixture({ async acp(job) {
      calls.push(job);
      if (f.db.isTransaction) throw new Error('transaction held across I/O');
      f.service.handleExecutionEvent(evidence(job));
      return { status: 'running', confirmed: true, claimed: true };
    } });
    const item = await f.create('acp');
    expect(item).toMatchObject({ status: 'review', deliveryCount: 1 });
    const job = calls[0]!;
    await f.bridge.dispatch({ projectId: f.pid, outcomeId: item.id, eventId: item.events[0]!.id, requestId: job.requestId,
      target: f.service.listProjectSessions(f.pid).find(b => b.sessionUid === f.seats.acp)!, bindingEpoch: job.plan.bindingEpoch, text: '重复' });
    expect(calls).toHaveLength(1);
  });

  it('nudges without a turn/end on an injected clock, once per due interval, then blocks at the cap', async () => {
    const { create, sent, current, deps, advance, db, reconnect } = await fixture();
    const { id } = await create('acp');
    const observer = createN1ExecutionObserver(deps);
    advance(99);
    expect(await observer.collectDue()).toBe(0);
    advance(1);
    expect(await Promise.all([observer.collectDue(), reconnect().collectDueExecutions()])).toEqual([1, 0]);
    expect(current(id).nudgeCount).toBe(1);
    advance();
    expect(await observer.collectDue()).toBe(1);
    advance();
    expect(await observer.collectDue()).toBe(1);
    advance();
    expect(await observer.collectDue()).toBe(0);
    expect(current(id)).toMatchObject({ status: 'blocked', nudgeCount: 2 });
    expect(sent.map(j => j.kind)).toEqual(['commission', 'nudge', 'nudge']);
    expect(sent.slice(1).every(job => job.executionId === sent[0]!.executionId && !job.text.includes('原始要求'))).toBe(true);
    expect(db.prepare('SELECT status FROM sf_orch_runs').all()).toEqual([{ status: 'failed' }]);
  });

  it('does not reroute on missing adapters or reclaim a lease after downtime', async () => {
    const { create, sent, advance, legacy, native, current, service } = await fixture({ acp: undefined });
    expect((await create('acp')).events[0]!.text).toContain('投递失败');
    expect(legacy).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalled();
    const { id } = await create('avatar');
    advance(1001);
    expect(service.handleExecutionEvent(evidence(sent[0]!))).toBe(false);
    expect(await service.collectDueExecutions()).toBe(1);
    expect(current(id)).toMatchObject({ status: 'blocked', nudgeCount: 0 });
    expect(sent).toHaveLength(1);
  });
});

// The controlled peer speaks the installed SDK's stdio protocol. Completion of
// session A deliberately depends on session B, so a global FIFO cannot pass.
const peer = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
const reply = (id, result) => send({ id, result });
const active = new Map(), models = new Map();
const options = sid => [{ id: 'runtime-model', name: 'Model', category: 'model', type: 'select',
  currentValue: models.get(sid), options: ['small','large','refused'].map(value => ({ value, name: value })) }];
const update = (sessionId, update) => send({ method: 'session/update', params: { sessionId, update } });
const chunk = (sid, text) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
function finish(sid, stopReason = 'end_turn') {
  const id = active.get(sid);
  if (id === undefined) throw Error('No active prompt');
  active.delete(sid);
  reply(id, { stopReason });
}
rl.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') return reply(id, { protocolVersion: 1, agentCapabilities: {} });
  if (method === 'session/new') {
    const sessionId = 's-' + models.size;
    models.set(sessionId, 'small');
    return reply(id, { sessionId, configOptions: options(sessionId) });
  }
  const sid = params.sessionId;
  if (method === 'session/set_config_option' && params.configId === 'runtime-model') {
    if (params.value !== 'refused') models.set(sid, params.value);
    return reply(id, { configOptions: options(sid) });
  }
  if (method === 'session/cancel') return finish(sid, 'cancelled');
  if (method !== 'session/prompt' || active.has(sid)) return send({ id, error: { code: -32603, message: 'overlap' } });
  active.set(sid, id);
  const text = params.prompt[0].text;
  chunk(sid, models.get(sid) + ':');
  chunk(sid, text);
  if (text === 'hold') return;
  if (text === 'release') finish('s-0');
  if (text === 'switch') {
    models.set(sid, 'small');
    update(sid, { sessionUpdate: 'config_option_update', configOptions: options(sid) });
  }
  finish(sid);
});
`;

// Keep this suite independent from the DSH subprocess host. It still uses the
// real ACP SDK, but launches the controlled peer directly with Node so a test
// never needs to instantiate a Cordis runtime or mutate the host environment.
async function isolatedLaunch(spec: AcpLaunch): Promise<AcpTransport> {
  const source = process.env.DSH_SOURCE;
  if (!source) throw new Error('Set DSH_SOURCE to load the ACP SDK for this test');
  const sdk = createRequire(join(source, 'packages/acp/acp/package.json'))('@agentclientprotocol/sdk');
  const processChild = spawn(spec.command, [...(spec.args ?? [])], {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (!processChild.stdin || !processChild.stdout || !processChild.stderr) throw new Error('ACP test pipes unavailable');
  let exited = false;
  const done = new Promise<{ exitCode: number | null; signal: string | null }>(resolve => {
    processChild.once('exit', (exitCode, signal) => { exited = true; resolve({ exitCode, signal }); });
  });
  const waitForExit = (signal?: AbortSignal) => {
    if (exited) return Promise.resolve(true);
    return new Promise<boolean>(resolve => {
      const cleanup = () => {
        processChild.removeListener('exit', onExit);
        signal?.removeEventListener('abort', onAbort);
      };
      const onExit = () => { cleanup(); resolve(true); };
      const onAbort = () => { cleanup(); resolve(false); };
      processChild.once('exit', onExit);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  };
  processChild.stderr.resume();
  return { child: { stdin: processChild.stdin, stdout: processChild.stdout, stderr: processChild.stderr, done,
    terminate: () => { processChild.kill(); }, waitForExit }, sdk,
    fiber: { async dispose() {} } };
}

const launch: AcpLaunch = { command: process.execPath, args: ['--input-type=commonjs', '-e', peer],
  cwd: tmpdir(), permissionPolicy: 'reject' };
function pool(options: ConstructorParameters<typeof PersistentAcpClientPool>[0] = {}) {
  const instance = new PersistentAcpClientPool({ graceMs: 400, timeoutMs: 5000, launch: isolatedLaunch, ...options });
  cleanup.push(() => instance.shutdown(0));
  return instance;
}

describe('persistent ACP connections', () => {
  it('shares a signature, queues one thread only, streams isolated chunks and drains admitted work', async () => {
    const p = pool();
    const [client, same] = await Promise.all([p.acquire(launch), p.acquire({ ...launch, env: {} })]);
    expect(same).toBe(client);
    const a = await client.newSession(launch.cwd), b = await same.newSession(launch.cwd);
    const chunks: string[] = [];
    const started = Promise.withResolvers<void>();
    const hold = client.enqueuePrompt(a, 'hold', { onProgress: chunk => { chunks.push(chunk); started.resolve(); } });
    const next = client.enqueuePrompt(a, 'next', { modelId: 'large' });
    await started.promise;
    const release = same.enqueuePrompt(b, 'release');
    const drain = p.shutdown(3000);
    await expect(p.acquire(launch)).rejects.toThrow(/shut down/);
    expect((await Promise.all([hold, next, release])).map(v => v.text)).toEqual(['small:hold', 'large:next', 'small:release']);
    expect(chunks).toEqual(['small:', 'hold']);
    await drain;
    expect(p.size).toBe(0);
  }, 15000);

  it('negotiates only advertised models, verifies actual readback, cancels and then releases the queue', async () => {
    const p = pool();
    const c = await p.acquire(launch);
    const id = await c.newSession(launch.cwd);
    expect(c.readModel(id)).toMatchObject({ current: 'small', available: ['small','large','refused'] });
    await expect(c.setModel(id, 'missing')).rejects.toThrow(/not offered/);
    await expect(c.setModel(id, 'refused')).rejects.toThrow(/readback mismatch/);
    expect(c.readModel(id)?.current).toBe('small');
    expect((await c.setModel(id, 'large')).current).toBe('large');
    const started = Promise.withResolvers<void>();
    const hold = c.enqueuePrompt(id, 'hold', { onProgress() { started.resolve(); } });
    const next = c.enqueuePrompt(id, 'switch');
    await started.promise;
    expect(await c.cancel(id)).toBe(true);
    expect((await hold).stopReason).toBe('cancelled');
    expect((await next).text).toBe('large:switch');
    expect(c.readModel(id)?.current).toBe('small');
    expect(await c.cancel(id)).toBe(false);
  }, 15000);

  it('retires the entire timed-out generation, marks both in-flight sessions and never starts queued work', async () => {
    const reconcile = vi.fn();
    const p = pool({ timeoutMs: 3000, onReconciliationRequired: reconcile });
    const c = await p.acquire(launch);
    const a = await c.newSession(launch.cwd), b = await c.newSession(launch.cwd);
    const progress = vi.fn();
    const results = await Promise.allSettled([c.enqueuePrompt(a, 'hold'), c.enqueuePrompt(b, 'hold'),
      c.enqueuePrompt(a, 'never', { onProgress: progress })]);
    for (const result of results.slice(0, 2)) expect(result).toMatchObject({ status: 'rejected',
      reason: { code: 'ACP_RECONCILIATION_REQUIRED', sessionIds: [a, b] } });
    expect(results[2]).toMatchObject({ status: 'rejected', reason: { message: 'ACP connection closed before dispatch' } });
    expect(progress).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledTimes(1);
    await p.close(c.key);
    expect(p.size).toBe(0);
    await expect(c.prompt(a, 'stale')).rejects.toThrow(/closed/);
    expect(await p.acquire(launch)).not.toBe(c);
  }, 20000);

  it('reaps an idle connection and isolates callback exceptions from a prompt', async () => {
    const p = pool({ idleMs: 300 });
    const c = await p.acquire(launch);
    const sid = await c.newSession(launch.cwd);
    expect((await c.prompt(sid, 'first', { onProgress() { throw new Error('observer'); } })).text).toBe('small:first');
    await vi.waitFor(() => expect(p.size).toBe(0), { timeout: 5000 });
    await expect(c.enqueuePrompt(sid, 'second')).rejects.toThrow(/closed/);
  }, 15000);
});

describe('K9 probe adapter', () => {
  it('reads actual local executable visibility without writing executor state or returning a path', async () => {
    const { db, storage } = database();
    db.exec(`INSERT INTO sf_executors(executor_id,kind,name,command,created_at,updated_at)
      VALUES ('node-cli','cli_custom','Node','node','now','now')`);
    const runner = new ExternalExecutorRunner(new SuperfishEngine(storage));
    const probe = createRuntimeProbeAdapter({ db, probeExecutor: id => runner.probeReadOnly(id) });
    expect(await runner.probeReadOnly('node-cli')).toEqual({ executorId: 'node-cli', status: 'ready' });
    expect(await probe.probeNode('local')).toMatchObject({ evidence: 'installed', status: 'degraded' });
    expect(db.prepare(`SELECT last_probe_status,last_probe_at FROM sf_executors WHERE executor_id='node-cli'`).get())
      .toEqual({ last_probe_status: 'unknown', last_probe_at: null });
  });
  it('distinguishes unprobed, installed-only and available; offline and stale nodes cannot claim model readiness', async () => {
    const { db } = database();
    let ready = false;
    let detected = false;
    const probeExecutor = vi.fn(async (executorId: string) => ({ executorId, status: detected ? 'ready' as const : 'unknown' as const }));
    const checkModel = vi.fn(async () => ({ available: ready }));
    const probe = createRuntimeProbeAdapter({ db, nowMs: () => Date.parse(epoch), probeExecutor, checkModel,
      localReady: async () => ready, localModels: async () => [{ modelKey: 'one', agentKind: 'dsh' }] });
    const catalog = new RuntimeCatalogService(db, { probe });
    catalog.ensureLocalNode();
    catalog.registerNode({ nodeId: 'station', label: '工作站', kind: 'remote_ssh' });
    db.exec(`INSERT INTO sf_executors(executor_id,kind,name,enabled,created_at,updated_at) VALUES
      ('enabled-cli','cli_codex','本机',1,'now','now'), ('disabled-cli','cli_custom','禁用',0,'now','now'),
      ('channel','channel_webhook','消息',1,'now','now')`);
    expect(await probe.probeNode('local')).toMatchObject({ status: 'unknown', evidence: 'unprobed' });
    expect(await probe.probeNode('not-registered')).toMatchObject({ status: 'unknown' });
    detected = true;
    expect(await probe.probeNode('local')).toMatchObject({ status: 'degraded', evidence: 'installed' });
    expect((await catalog.probeSingleNode('local')).status).toBe('partial');
    expect(catalog.getNode('local')!.status).toBe('degraded');
    expect(probeExecutor.mock.calls.every(([id]) => id === 'enabled-cli')).toBe(true);
    expect(checkModel).not.toHaveBeenCalled();
    ready = true;
    expect(await probe.probeNode('local')).toMatchObject({ status: 'online', evidence: 'available' });
    expect(await probe.probeNode('station')).toMatchObject({ status: 'online', evidence: 'available' });
    expect((await catalog.probeAll()).summary.availableModels).toBe(1);
    db.exec(`UPDATE sf_runtime_nodes SET last_probe_status='offline' WHERE node_id='station'`);
    expect(await probe.probeNode('station')).toMatchObject({ status: 'offline', evidence: 'offline' });
    expect(await probe.probeModel('station', 'one')).toMatchObject({ available: false, errorCode: 'NODE_OFFLINE' });
    expect(checkModel).toHaveBeenCalledTimes(1);
    expect((await catalog.probeAll()).status).toBe('partial');
    db.exec(`UPDATE sf_runtime_nodes SET last_probe_status='ready',last_probe_at='2025-01-01' WHERE node_id='station'`);
    expect(await probe.probeNode('station')).toMatchObject({ status: 'unknown', evidence: 'unprobed' });
  });
});
