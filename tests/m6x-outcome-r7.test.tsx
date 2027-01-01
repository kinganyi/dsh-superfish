// @vitest-environment jsdom
/**
 * p2-outcome-r7 · m6 成果需求第三入口与结构化重投专项回归。
 *
 * 覆盖（全部离线合成，不触达正式环境/真实模型/外网）：
 *  - R1：真实 StageN1Shell 消费注入的 pages.ProjectPage + projectClient，现场 tab 内可切到项目页，
 *    真实挂载 ProjectFollowPage 与原导出 RequirementForm，第三条成果需求表单链路可创建/显示统一回执/重推；
 *    未注入 pages 的旧装配不出现切换条（兼容保留）。
 *  - R3：真实 N1ProjectFollowService + 临时 SQLite：
 *    intent='redelivery' 的 /ask 记录为 requirement 事件，提示词走“请按要求完成并交付”，
 *    不含“仅了解进展/回答问题，不启动改稿”，不要求交新版；仅按真实回执确认 running 才推进状态；
 *    非重投 ask（无 intent/intent='question'）仍只追问；权限拒绝、未知 intent 拒绝；不新建第二条记录。
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StageN1Shell } from '../src/client/stage-n1/shell/index.tsx';
import { AppearanceProvider } from '../src/client/stage-n1/shell/Appearance.tsx';
import ProjectFollowPage, { ProjectFollowPage as NamedProjectFollowPage } from '../src/client/stage-n1/project-follow/index.tsx';
import { RequirementForm } from '../src/client/stage-n1/project-follow/overview.tsx';
import { clearDeepLinkQueue } from '../src/client/platform/navigator.ts';
import { clearSuperfishCache } from '../src/client/cache.ts';
import { installSoulShellMockFetch } from './soul-shell-mock-fetch';
import { N1ProjectFollowService, type N1FollowPorts } from '../src/app/projects/n1-project-follow-service.ts';
import { N1ExecutionBridge, type N1BridgePortInput, type N1BridgePortResult,
  type TrustedExecutionEvent } from '../src/app/orchestration/n1-execution-bridge.ts';
import { SuperfishEngine } from '../src/domain/engine.ts';
import { SqliteStorage } from '../src/storage/sqlite-storage.ts';
import { ensureMigrations } from '../src/storage/migrator.ts';
import { panelAttribution } from '../src/host/route-helpers.ts';
import type {
  N1AskPushInput, N1OutcomeCreateInput, N1OutcomeItem, N1ProjectDetail, N1PushReceipt, N1SessionBinding,
  StageN1ProjectApiClient,
} from '../src/shared/stage-n1-contracts.ts';

configure({ asyncUtilTimeout: 8000 });

const NOW = '2026-01-02T12:30:00Z';

function session(uid: string, overrides: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return {
    sessionUid: uid, hostSessionId: `host-${uid}`, name: `${uid}会话`, status: 'idle', botId: `bot-${uid}`, botName: `伙伴${uid}`,
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '默认模型', shareRule: 'confirm_each',
    membershipId: null, ...overrides,
  };
}

function projectDetail(id: string, name: string): N1ProjectDetail {
  return {
    id, name, description: '', rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 1,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: '', goalVersion: 1,
  };
}

function receipt(perSession: N1PushReceipt['perSession'], overrides: Partial<N1PushReceipt> = {}): N1PushReceipt {
  const count = (status: N1PushReceipt['perSession'][number]['status']) => perSession.filter(x => x.status === status).length;
  return {
    requestedCount: perSession.length, confirmedRunningCount: count('running'),
    queuedUnconfirmedCount: count('queued_unconfirmed'), failedCount: count('failed'),
    perSession, honestSummary: '回执', ...overrides,
  };
}

/** ProjectFollowPage 真实传输替身：只替换传输，不替换组件/表单/回执逻辑。 */
function makeProjectClient() {
  const director = session('author', { name: '剪辑间', botName: '导演' });
  const project = projectDetail('p1', '晴海项目');
  let outcomes: N1OutcomeItem[] = [];
  let seq = 0;
  const createOutcome = vi.fn(async (_pid: string, input: N1OutcomeCreateInput): Promise<N1OutcomeItem> => {
    seq += 1;
    const created: N1OutcomeItem = {
      id: `out-r7-${seq}`, projectId: project.id, name: input.name, spec: input.spec, status: 'pending',
      teamSessionUids: [...input.teamSessionUids], versions: [], events: [], deliveryCount: 0, nudgeCount: 0,
      maxNudgeRounds: 2, blockReason: null, progressNote: null, updatedAt: NOW,
    };
    outcomes = [created, ...outcomes];
    return created;
  });
  const pushOutcomeAsk = vi.fn(async (outcomeId: string, _input: N1AskPushInput) => {
    const found = outcomes.find(o => o.id === outcomeId);
    if (!found) throw new Error('没有找到成果需求');
    return {
      outcome: { ...found, status: 'running' as const },
      receipt: receipt([{ sessionUid: 'author', status: 'running', message: '重投后已确认开跑' }]),
    };
  });
  const client = {
    listProjects: vi.fn(async () => [project]),
    getProject: vi.fn(async () => project),
    listOutcomes: vi.fn(async () => outcomes),
    listProjectSessions: vi.fn(async () => [director]),
    listCandidateSessions: vi.fn(async () => []),
    bindProjectSessions: vi.fn(async () => [director]),
    listBots: vi.fn(async () => []),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    createOutcome,
    pushOutcomeAsk,
    updateOutcomeRequirement: vi.fn(async () => outcomes[0]!),
  };
  return {
    client: client as unknown as StageN1ProjectApiClient,
    createOutcome,
    pushOutcomeAsk,
    outcomes: () => outcomes,
  };
}

let shellMock: ReturnType<typeof installSoulShellMockFetch> | null = null;

beforeEach(() => {
  clearDeepLinkQueue();
  clearSuperfishCache();
  window.history.replaceState(null, '', '/?tab=project');
  try { window.localStorage.clear(); window.sessionStorage.clear(); } catch { /* ignore storage */ }
});

afterEach(() => {
  cleanup();
  clearDeepLinkQueue();
  clearSuperfishCache();
  shellMock = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('p2-outcome-r7 · R1 真实 StageN1Shell 的第三处成果需求入口', () => {
  it('真实壳消费 pages.ProjectPage + projectClient：项目页真实挂载 ProjectFollowPage/RequirementForm，可创建并显示统一回执', async () => {
    shellMock = installSoulShellMockFetch();
    const mock = makeProjectClient();
    render(
      <AppearanceProvider mode="light">
        <StageN1Shell
          pages={{ ProjectPage: ProjectFollowPage, KnowledgePage: () => null, BotPage: () => null }}
          projectClient={mock.client}
          openSession={vi.fn()}
        />
      </AppearanceProvider>,
    );

    // 保留原导出（默认导出 === 具名导出 ProjectFollowPage；RequirementForm 原签名导出仍在）。
    expect(ProjectFollowPage).toBe(NamedProjectFollowPage);
    expect(typeof RequirementForm).toBe('function');

    // 真实壳内存在视图切换条（只因为 pages + projectClient 同时真实注入）；默认仍是现场视图。
    const switcher = await screen.findByTestId('sf-project-view-switch', {}, { timeout: 12000 });
    const toProject = within(switcher).getByRole('button', { name: '项目页' });
    expect(toProject.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('[data-testid="sf-field-root"]')).toBeTruthy();

    // 切到项目页：真实挂载 ProjectFollowPage（能力标识 proj.create 与「提出成果需求」入口都在）。
    fireEvent.click(toProject);
    expect(toProject.getAttribute('aria-pressed')).toBe('true');
    const projectPane = await waitFor(() => {
      const el = document.querySelector<HTMLElement>('[data-surface="project-follow"]');
      expect(el).toBeTruthy();
      return el!;
    }, { timeout: 12000 });
    const openRequirement = await within(projectPane).findByRole('button', { name: '提出成果需求' }, { timeout: 12000 });
    // 能力标识与导出原样保留（proj.create 在项目切换面板中，源码与导出均在）。
    const followSource = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/index.tsx'), 'utf8');
    const overviewSource = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/overview.tsx'), 'utf8');
    expect(followSource).toContain('data-sf-cap="proj.create"');
    expect(followSource).toContain('export function ProjectFollowPage(');
    expect(overviewSource).toContain('export function RequirementForm(');
    expect(mock.client.listProjects).toHaveBeenCalled();

    // 第三条入口打开真实 RequirementForm（统一内核），创建走真实 client.createOutcome 且只提交三字段。
    fireEvent.click(openRequirement);
    const form = await within(projectPane).findByRole('form', { name: '提出成果需求' }, { timeout: 12000 });
    fireEvent.change(within(form).getByLabelText('成果名称'), { target: { value: '真实壳第三入口海报' } });
    fireEvent.change(within(form).getByLabelText('交付要求与验收约定'), { target: { value: '深蓝底' } });
    fireEvent.click(within(form).getByRole('checkbox', { name: /导演 · 剪辑间/ }));
    fireEvent.click(within(form).getByRole('button', { name: '创建需求' }));

    await waitFor(() => expect(mock.createOutcome).toHaveBeenCalledTimes(1), { timeout: 12000 });
    expect(mock.createOutcome).toHaveBeenCalledWith('p1', {
      name: '真实壳第三入口海报', spec: '深蓝底', teamSessionUids: ['author'],
    });
    // 旧服无 initialReceipt：统一回执不假成功（warn/unconfirmed）；记录仍进入成果列表。
    const panel = await within(projectPane).findByTestId('commission-receipt', {}, { timeout: 12000 });
    expect(panel.getAttribute('data-kind')).toBe('unconfirmed');
    expect(panel.getAttribute('data-tone')).toBe('warn');
    expect(panel.textContent).toContain('当前服务未返回投递回执');
    expect(panel.textContent).not.toContain('已确认开跑');

    // 显式重推只走 /ask（结构化 redelivery），绝不二次建单；成功后统一回执合并为 running。
    fireEvent.click(within(projectPane).getByRole('button', { name: '重新推送并获取回执' }));
    await waitFor(() => expect(mock.pushOutcomeAsk).toHaveBeenCalledTimes(1));
    expect(mock.pushOutcomeAsk).toHaveBeenCalledWith('out-r7-1', expect.objectContaining({
      targetSessionUids: ['author'], isRevision: false, intent: 'redelivery',
      text: expect.stringContaining('重新投递原需求'),
    }));
    await waitFor(() =>
      expect(within(projectPane).getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(within(projectPane).getByTestId('commission-receipt').getAttribute('data-tone')).toBe('ok');
    expect(mock.createOutcome).toHaveBeenCalledTimes(1);

    // 切回现场：现场根节点自始保活（不因切视图丢掉现场草稿/状态）。
    fireEvent.click(within(switcher).getByRole('button', { name: '现场' }));
    expect(toProject.getAttribute('aria-pressed')).toBe('false');
    expect(document.querySelector('[data-testid="sf-field-root"]')).toBeTruthy();
  }, 60000);

  it('真实壳未注入 pages/projectClient 时不出现切换条（旧装配/单测替身 DOM 兼容不变）', async () => {
    shellMock = installSoulShellMockFetch();
    render(
      <AppearanceProvider mode="light">
        <StageN1Shell openSession={vi.fn()} />
      </AppearanceProvider>,
    );
    await waitFor(() => expect(document.querySelector('[data-testid="sf-field-root"]')).toBeTruthy(), { timeout: 12000 });
    expect(screen.queryByTestId('sf-project-view-switch')).toBeNull();
    expect(screen.queryByRole('button', { name: '项目页' })).toBeNull();
  }, 60000);
});

// ---------------------------------------------------------------------------
// R3 · 真实服务端 /ask 结构化重投语义（真实 SQLite 临时库，离线）
// ---------------------------------------------------------------------------
describe('p2-outcome-r7 · R3 服务端真实重投提示词与状态语义', () => {
  const cleanupFns: Array<() => void> = [];

  afterEach(() => {
    while (cleanupFns.length) {
      try { cleanupFns.pop()!(); } catch { /* best effort */ }
    }
  });

  async function setupService(initialFail = true) {
    const dir = mkdtempSync(join(tmpdir(), 'sf-r7-outcome-'));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanupFns.push(() => storage.close());
    const db = storage.controlDb;
    ensureMigrations(db, 'control');
    const engine = new SuperfishEngine(storage);
    const sent: Parameters<N1FollowPorts['prompt']>[0][] = [];
    const state = { fail: initialFail };
    const ports: N1FollowPorts = {
      controlDb: db, engine, actor: panelAttribution(true, 'owner'),
      async prompt(input) {
        sent.push(input);
        if (state.fail) throw new Error('unavailable');
        return { confirmed: true, status: 'running', message: '已开跑' };
      },
    };
    const service = new N1ProjectFollowService(ports);
    const pid = (await service.createProject({ name: 'r7 重投验证' })).id;
    const bot = engine.createBot({ name: '编辑' }, 'owner');
    if (!bot.ok) throw new Error(bot.message);
    const upserted = engine.upsertSession({ host: 'dsh', sessionId: 'native-r7', botId: bot.data.botId, status: 'idle', title: 'r7 会话' });
    if (!upserted.ok) throw new Error(upserted.message);
    const uid = upserted.data.sessionUid;
    await service.bindProjectSessions(pid, { hostSessionIds: ['native-r7'] });
    service.saveProjectSettings(pid, { managerSessionUid: null, maxNudgeRounds: 2 });
    const input = { name: 'r7 手册', spec: '含示意图与验收清单', teamSessionUids: [uid] };
    const created = await service.createOutcome(pid, input);
    return { service, ports, pid, uid, db, sent, state, input, created };
  }

  it("intent='redelivery' 按原需求重投：提示词非“只追问/不改稿”，不要求交新版；只按真实回执推进状态、不新建记录", async () => {
    const { service, pid, uid, db, sent, state, created } = await setupService();
    // 首投失败：记录已建、pending、initialReceipt 如实 failed。
    expect(created.status).toBe('pending');
    expect(created.initialReceipt?.failedCount).toBe(1);
    expect(sent).toHaveLength(1);
    state.fail = false;
    const before = service.listOutcomes(pid);

    const result = await service.pushOutcomeAsk(created.id, {
      text: '请查收并按要求完成成果需求《r7 手册》：本次只重新投递原需求。',
      targetSessionUids: [uid], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput);

    expect(sent).toHaveLength(2);
    const prompt = sent[1]!.text;
    expect(prompt).toContain('成果要求：含示意图与验收清单');
    expect(prompt).toContain('请按要求完成并交付');
    expect(prompt).toContain('交付时注明是独立方案还是基于哪版迭代');
    expect(prompt).not.toContain('仅了解进展');
    expect(prompt).not.toContain('仅回答问题，不启动改稿');
    expect(prompt).not.toContain('请修改并交付新一版');

    // 真实回执确认 running 后才把 pending 推进为 running，且事件按 requirement 记录（非改稿）。
    expect(result.receipt.confirmedRunningCount).toBe(1);
    expect(result.outcome.status).toBe('running');
    const latest = result.outcome.events.filter(e => e.kind === 'requirement' || e.kind === 'ask').at(-1)!;
    expect(latest.kind).toBe('requirement');
    expect(latest.isRevision).toBe(false);
    // 不重复建单：仍只有原记录。
    expect(service.listOutcomes(pid)).toHaveLength(before.length);
    expect(service.listOutcomes(pid).map(o => o.id)).toEqual([created.id]);
    const row = db.prepare('SELECT dispatch_json FROM sf_outcome_events WHERE outcome_id=? ORDER BY rowid DESC LIMIT 1').get(created.id) as { dispatch_json: string };
    expect(JSON.parse(row.dispatch_json)[0].status).toBe('running');
  });

  it("非重投 ask（缺省 intent / intent='question'）仍只追问：保留“仅了解进展/回答问题，不启动改稿”，不要求完成或交新版", async () => {
    const { service, uid, sent, created, pid } = await setupService(false);
    const ask = await service.pushOutcomeAsk(created.id, {
      text: '进展如何？', targetSessionUids: [uid], isRevision: false,
    });
    expect(ask.outcome.status).toBe('running');
    expect(sent).toHaveLength(2);
    const questionPrompt = sent[1]!.text;
    expect(questionPrompt).toContain('仅了解进展/回答问题');
    expect(questionPrompt).toContain('仅回答问题，不启动改稿');
    expect(questionPrompt).not.toContain('请按要求完成并交付');
    expect(questionPrompt).not.toContain('请修改并交付新一版');

    const question = await service.pushOutcomeAsk(created.id, {
      text: '再问一次进展', targetSessionUids: [uid], isRevision: false, intent: 'question',
    } as N1AskPushInput);
    expect(question.outcome.status).toBe('running');
    expect(sent).toHaveLength(3);
    expect(sent[2]!.text).toContain('仅回答问题，不启动改稿');
    expect(sent[2]!.text).not.toContain('请按要求完成并交付');
    // 两次追问都没有新建第二条成果需求。
    expect(service.listOutcomes(pid)).toHaveLength(1);
  });

  it('重投仍未确认时不伪称 running；权限拒绝与未知 intent 仍在写入前拒绝', async () => {
    const { service, ports, uid, sent, created } = await setupService();
    // 首投失败后重投仍失败：回执如实 failed，状态保持 pending。
    const failed = await service.pushOutcomeAsk(created.id, {
      text: '再次重投', targetSessionUids: [uid], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput);
    expect(failed.receipt.failedCount).toBe(1);
    expect(failed.receipt.confirmedRunningCount).toBe(0);
    expect(failed.outcome.status).toBe('pending');
    expect(sent).toHaveLength(2);
    const eventsBefore = service.listOutcomes(created.projectId).find(o => o.id === created.id)!.events.length;

    // 未知 intent：写入前拒绝，不新增事件/不投递。
    await expect(service.pushOutcomeAsk(created.id, {
      text: '未知意图', targetSessionUids: [uid], isRevision: false, intent: 'bogus',
    } as unknown as N1AskPushInput)).rejects.toThrow('不支持的投递意图');
    expect(sent).toHaveLength(2);
    expect(service.listOutcomes(created.projectId).find(o => o.id === created.id)!.events).toHaveLength(eventsBefore);

    // 无 owner 归属凭据：拒绝，且不产生投递/事件。
    const unauthorized = new N1ProjectFollowService({ ...ports, actor: undefined });
    await expect(unauthorized.pushOutcomeAsk(created.id, {
      text: '越权重投', targetSessionUids: [uid], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput)).rejects.toThrow('仅限本人操作');
    expect(sent).toHaveLength(2);
    expect(service.listOutcomes(created.projectId).find(o => o.id === created.id)!.events).toHaveLength(eventsBefore);
  });

  it('非重投的 revision ask 仍保留改稿语义（isRevision:true 要求交新版）', async () => {
    const { service, uid, sent, state, created } = await setupService();
    state.fail = false;
    const revision = await service.pushOutcomeAsk(created.id, {
      text: '请再打磨一版', targetSessionUids: [uid], isRevision: true,
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]!.text).toContain('请修改并交付新一版');
    expect(sent[1]!.text).not.toContain('仅回答问题，不启动改稿');
    expect(revision.outcome.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// R4 · 按会话隔离成果游标（真实临时 SQLite + 真实执行桥，离线）
// ---------------------------------------------------------------------------
describe('p2-outcome-r7 · R4 按会话最新 requirement/ask 隔离游标', () => {
  const cleanupFns: Array<() => void> = [];

  afterEach(() => {
    while (cleanupFns.length) {
      try { cleanupFns.pop()!(); } catch { /* best effort */ }
    }
  });

  type Seat = 'a' | 'b';
  type SeatMode = 'running' | 'failed' | 'queued';

  async function setupBridge(initial: Record<Seat, SeatMode>) {
    const dir = mkdtempSync(join(tmpdir(), 'sf-r7-cursor-bridge-'));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanupFns.push(() => storage.close());
    const db = storage.controlDb;
    ensureMigrations(db, 'control');
    const engine = new SuperfishEngine(storage);
    const at = Date.parse(NOW);
    const sent: N1BridgePortInput[] = [];
    const mode: Record<Seat, SeatMode> = { ...initial };
    const acp = async (input: N1BridgePortInput): Promise<N1BridgePortResult> => {
      sent.push(input);
      const seat: Seat = input.plan.hostSessionId === 'host-a' ? 'a' : 'b';
      if (mode[seat] === 'failed') return { status: 'failed', confirmed: false, message: '执行端拒绝投递' };
      if (mode[seat] === 'queued') return { status: 'running', confirmed: true, claimed: false };
      return { status: 'running', confirmed: true, claimed: true };
    };
    const bridge = new N1ExecutionBridge(db, {
      now: () => new Date(at).toISOString(), checkIntervalMs: 100, leaseMs: 1000, acp,
    });
    const service = new N1ProjectFollowService({
      controlDb: db, engine, actor: panelAttribution(true, 'owner'), executionBridge: bridge,
    });
    const pid = (await service.createProject({ name: '游标隔离' })).id;
    const uid: Record<Seat, string> = { a: '', b: '' };
    for (const seat of ['a', 'b'] as const) {
      const bot = engine.createBot({ name: `伙伴-${seat}` }, 'owner');
      if (!bot.ok) throw new Error(bot.message);
      const session = engine.upsertSession({
        host: 'dsh', sessionId: `host-${seat}`, title: `会话-${seat}`, botId: bot.data.botId, status: 'idle', skipAutoMatch: true,
      });
      if (!session.ok) throw new Error(session.message);
      uid[seat] = session.data.sessionUid;
    }
    await service.bindProjectSessions(pid, { hostSessionIds: ['host-a', 'host-b'] });
    for (const seat of ['a', 'b'] as const) {
      await service.updateProjectSession(pid, uid[seat], {
        locationGroup: 'local', executorKind: 'codex', executorModel: 'm1', shareRule: 'none',
      });
    }
    const created = await service.createOutcome(pid, {
      name: '封面', spec: '深海蓝主图', teamSessionUids: [uid.a, uid.b],
    });
    const current = () => service.listOutcomes(pid).find(o => o.id === created.id)!;
    const evidence = (job: N1BridgePortInput, kind: TrustedExecutionEvent['kind'], sourceEventId: string,
      text = '交付稿'): TrustedExecutionEvent => ({ executionId: job.executionId, attempt: job.attempt,
      sourceEventId, sessionUid: job.plan.sessionUid, route: job.plan.route as TrustedExecutionEvent['route'], kind, text });
    const link = (executionId: string) => db.prepare('SELECT closed_reason FROM sf_n1_execution_links WHERE execution_id=?')
      .get(executionId) as { closed_reason: string | null } | undefined;
    return { db, service, bridge, pid, uid, sent, mode, created, current, evidence, link };
  }

  it('A开跑/B失败只重投B：A游标与后续交付保留，B旧游标不可回放、新游标交付入账', async () => {
    const f = await setupBridge({ a: 'running', b: 'failed' });
    expect(f.current().status).toBe('running');
    expect(f.sent).toHaveLength(2);
    const e1EventId = f.created.events[0]!.id;
    const jobA1 = f.sent.find(j => j.plan.hostSessionId === 'host-a')!;
    const jobB1 = f.sent.find(j => j.plan.hostSessionId === 'host-b')!;
    expect(jobA1.executionId).not.toBe(jobB1.executionId);
    expect(f.link(jobA1.executionId)?.closed_reason).toBeNull();
    expect(f.link(jobB1.executionId)?.closed_reason).toBe('rejected');
    expect(f.bridge.lookup(jobA1.executionId)).not.toBeNull();

    // 只给 B 重投原需求：新增一条 requirement 事件（target 只有 B）。
    f.mode.b = 'running';
    const redelivery = await f.service.pushOutcomeAsk(f.created.id, {
      text: '请按要求完成成果需求《封面》，本次只重新投递原需求。',
      targetSessionUids: [f.uid.b], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput);
    expect(redelivery.receipt).toMatchObject({ requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0 });
    expect(redelivery.outcome.teamSessionUids).toEqual([f.uid.a, f.uid.b]);
    expect(f.sent).toHaveLength(3);
    const jobB2 = f.sent[2]!;
    const e2EventId = f.current().events.at(-1)!.id;
    expect(f.current().events.at(-1)!.kind).toBe('requirement');
    expect(e2EventId).not.toBe(e1EventId);
    expect(jobB2.plan.hostSessionId).toBe('host-b');
    expect(jobB2.kind).toBe('commission');
    expect(jobB2.executionId).not.toBe(jobB1.executionId);
    expect(jobB2.requestId).not.toBe(jobB1.requestId);
    expect(jobB2.text).toContain('请按要求完成并交付');
    expect(jobB2.text).toContain('深海蓝主图');
    const e1Dispatch = JSON.parse(String((f.db.prepare('SELECT dispatch_json FROM sf_outcome_events WHERE event_id=?')
      .get(e1EventId) as { dispatch_json: string }).dispatch_json));
    expect(e1Dispatch).toMatchObject([
      { uid: f.uid.a, status: 'running', requestId: jobA1.requestId },
      { uid: f.uid.b, status: 'failed', requestId: jobB1.requestId },
    ]);

    // e2 只投给 B：A 的游标必须仍然存活（旧实现按整个成果最新轮判断会把它误判 superseded）。
    expect(f.link(jobA1.executionId)?.closed_reason).toBeNull();
    expect(f.link(jobB2.executionId)?.closed_reason).toBeNull();
    expect(f.bridge.lookup(jobA1.executionId)).not.toBeNull();
    expect(f.bridge.lookup(jobB2.executionId)).not.toBeNull();

    // A 的后续交付真实入账。
    expect(f.service.handleExecutionEvent(f.evidence(jobA1, 'delivery', 'evt-a-delivery', 'A稿'))).toBe(true);
    expect(f.current()).toMatchObject({ status: 'review', deliveryCount: 1, versions: [{ uri: 'A稿', bySessionUid: f.uid.a }] });

    // B 旧游标/旧 requestId 已终结，不能拿旧证据重放原需求。
    expect(f.service.handleExecutionEvent(f.evidence(jobB1, 'delivery', 'evt-b-old', '旧B稿'))).toBe(false);
    expect(f.db.prepare('SELECT COUNT(*) AS n FROM sf_n1_execution_receipts WHERE execution_id=?').get(jobB1.executionId)).toEqual({ n: 0 });

    // B 新游标的交付与 A 同轮入账，互不取代。
    expect(f.service.handleExecutionEvent(f.evidence(jobB2, 'delivery', 'evt-b-new', 'B稿'))).toBe(true);
    const item = f.current();
    expect(item.versions.map(v => v.uri)).toEqual(['A稿', 'B稿']);
    expect(item.versions[1]).toMatchObject({ bySessionUid: f.uid.b });
    expect(new Set(item.versions.map(v => v.groupId)).size).toBe(1);
  });

  it('同会话重投才取代B旧游标，未重投的A旧游标互不误取代', async () => {
    const f = await setupBridge({ a: 'queued', b: 'queued' });
    expect(f.current().status).toBe('pending');
    expect(f.sent).toHaveLength(2);
    const e1EventId = f.created.events[0]!.id;
    const oldA = f.sent.find(j => j.plan.hostSessionId === 'host-a')!;
    const oldB = f.sent.find(j => j.plan.hostSessionId === 'host-b')!;
    expect(f.link(oldA.executionId)?.closed_reason).toBeNull();
    expect(f.link(oldB.executionId)?.closed_reason).toBeNull();
    expect(f.bridge.lookup(oldA.executionId)).not.toBeNull();
    expect(f.bridge.lookup(oldB.executionId)).not.toBeNull();

    // 只对 B 重投：B 的旧未确认游标被新事件正确取代；A 不受影响。
    f.mode.b = 'running';
    const redelivery = await f.service.pushOutcomeAsk(f.created.id, {
      text: '仅重新投递 B', targetSessionUids: [f.uid.b], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput);
    expect(redelivery.receipt.confirmedRunningCount).toBe(1);
    const jobB2 = f.sent[2]!;
    expect(f.current().events.at(-1)!.id).not.toBe(e1EventId);
    expect(jobB2.executionId).not.toBe(oldB.executionId);
    expect(f.bridge.lookup(oldB.executionId)).toBeNull();
    expect(f.link(oldB.executionId)?.closed_reason).toBe('superseded');
    expect(f.link(oldA.executionId)?.closed_reason).toBeNull();
    expect(f.bridge.lookup(oldA.executionId)).not.toBeNull();
    expect(f.bridge.lookup(jobB2.executionId)).not.toBeNull();

    // 旧 B 证据无法入账（已被取代），A 旧游标与 B 新游标都能交付。
    expect(f.service.handleExecutionEvent(f.evidence(oldB, 'delivery', 'evt-b-old', '旧B稿'))).toBe(false);
    expect(f.service.handleExecutionEvent(f.evidence(jobB2, 'delivery', 'evt-b-new', 'B稿'))).toBe(true);
    expect(f.service.handleExecutionEvent(f.evidence(oldA, 'delivery', 'evt-a-late', 'A稿'))).toBe(true);
    const item = f.current();
    expect(item.versions.map(v => v.uri)).toEqual(['B稿', 'A稿']);
    expect(new Set(item.versions.map(v => v.bySessionUid))).toEqual(new Set([f.uid.a, f.uid.b]));
    expect(new Set(item.versions.map(v => v.groupId)).size).toBe(1);
  });

  async function setupNative() {
    const dir = mkdtempSync(join(tmpdir(), 'sf-r7-cursor-native-'));
    cleanupFns.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const storage = SqliteStorage.open({ dataDir: dir, memoryAccessRetention: false });
    cleanupFns.push(() => storage.close());
    const db = storage.controlDb;
    ensureMigrations(db, 'control');
    const engine = new SuperfishEngine(storage);
    const sent: Parameters<N1FollowPorts['prompt']>[0][] = [];
    const failedHosts = new Set<string>(['host-b']);
    const ports: N1FollowPorts = {
      controlDb: db, engine, actor: panelAttribution(true, 'owner'),
      async prompt(input) {
        sent.push(input);
        if (failedHosts.has(input.hostSessionId)) throw new Error('unavailable');
        return { confirmed: true, status: 'running', message: '已开跑' };
      },
    };
    const service = new N1ProjectFollowService(ports);
    const pid = (await service.createProject({ name: '原生游标隔离' })).id;
    const uid: Record<Seat, string> = { a: '', b: '' };
    for (const seat of ['a', 'b'] as const) {
      const bot = engine.createBot({ name: `原生伙伴-${seat}` }, 'owner');
      if (!bot.ok) throw new Error(bot.message);
      const session = engine.upsertSession({
        host: 'dsh', sessionId: `host-${seat}`, title: `原生会话-${seat}`, botId: bot.data.botId, status: 'idle', skipAutoMatch: true,
      });
      if (!session.ok) throw new Error(session.message);
      uid[seat] = session.data.sessionUid;
    }
    const bound = await service.bindProjectSessions(pid, { hostSessionIds: ['host-a', 'host-b'] });
    expect(bound).toHaveLength(2);
    const created = await service.createOutcome(pid, { name: '手册', spec: 'A开跑B失败', teamSessionUids: [uid.a, uid.b] });
    const current = () => service.listOutcomes(pid).find(o => o.id === created.id)!;
    return { db, service, pid, uid, sent, failedHosts, created, current };
  }

  it('pendingTurns 按会话最新事件：B重投后A轮末交付仍入账，旧B请求不能回放', async () => {
    const f = await setupNative();
    expect(f.created.status).toBe('running');
    expect(f.created.initialReceipt).toMatchObject({ confirmedRunningCount: 1, failedCount: 1 });
    const e1 = JSON.parse(String((f.db.prepare(`SELECT dispatch_json FROM sf_outcome_events WHERE outcome_id=? AND kind='requirement' ORDER BY rowid LIMIT 1`)
      .get(f.created.id) as { dispatch_json: string }).dispatch_json)) as Array<{ uid: string; requestId: string; status: string }>;
    const reqA = e1.find(d => d.uid === f.uid.a)!.requestId;
    const reqBOld = e1.find(d => d.uid === f.uid.b)!.requestId;
    expect(e1.find(d => d.uid === f.uid.a)!.status).toBe('running');
    expect(e1.find(d => d.uid === f.uid.b)!.status).toBe('failed');

    // 只重投 B：新增 requirement 事件（target 仅 B），整个成果的最新轮不再包含 A。
    f.failedHosts.delete('host-b');
    const redelivery = await f.service.pushOutcomeAsk(f.created.id, {
      text: '重新投递 B 的原需求', targetSessionUids: [f.uid.b], isRevision: false, intent: 'redelivery',
    } as N1AskPushInput);
    expect(redelivery.receipt).toMatchObject({ confirmedRunningCount: 1, failedCount: 0 });
    expect(f.sent).toHaveLength(3);
    const reqBNew = f.sent[2]!.requestId;
    expect(reqBNew).not.toBe(reqBOld);
    expect(f.sent[2]!.text).toContain('请按要求完成并交付');

    // A 在 B 重投后才结束回合：pendingTurns 必须仍认 A 原轮次，交付真实入账。
    await f.service.handleSessionTurnEnd('host-a', { seq: 11, requestIds: [reqA], text: `成果编号：${f.created.id}\n交付：A稿` });
    expect(f.current()).toMatchObject({ status: 'review', deliveryCount: 1, versions: [{ uri: 'A稿', bySessionUid: f.uid.a }] });

    // B 旧请求（首投失败那条）不能借重投回放原需求。
    await f.service.handleSessionTurnEnd('host-b', { seq: 12, requestIds: [reqBOld], text: `成果编号：${f.created.id}\n交付：旧B稿` });
    expect(f.current().versions.map(v => v.uri)).toEqual(['A稿']);

    // B 新请求交付与 A 同轮入账。
    await f.service.handleSessionTurnEnd('host-b', { seq: 13, requestIds: [reqBNew], text: `成果编号：${f.created.id}\n交付：B稿` });
    expect(f.current().versions.map(v => v.uri)).toEqual(['A稿', 'B稿']);
    expect(new Set(f.current().versions.map(v => v.groupId)).size).toBe(1);

    // A 已交付后同轮不再重复入账。
    await f.service.handleSessionTurnEnd('host-a', { seq: 14, requestIds: [reqA], text: `成果编号：${f.created.id}\n交付：A重复稿` });
    expect(f.current().versions.map(v => v.uri)).toEqual(['A稿', 'B稿']);
  });
});
