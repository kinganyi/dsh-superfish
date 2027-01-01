// @vitest-environment jsdom
/**
 * S4 · project-follow 体验反馈回归（R-08 / R-15 / R-16 / R-19 本模块适配）。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import type {
  N1BotOption, N1CandidateSession, N1DeviceGroup, N1OutcomeItem, N1ProjectDetail, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

const now = '2026-12-28T18:00:00Z';
const botOptions: N1BotOption[] = [
  { botId: 'bot-1', name: '制片', description: null, avatarUrl: null },
  { botId: 'bot-new', name: '新伙伴', description: null, avatarUrl: null },
];

function project(): N1ProjectDetail {
  return { id: 'p', name: '放映周', description: '', rootPaths: [], archived: false, updatedAt: now, sessionCount: 1,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: '完成影展提案', goalVersion: 1 };
}

function binding(overrides: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return { sessionUid: 's1', hostSessionId: 'host-s1', name: '剪辑间', status: 'idle', botId: 'bot-1', botName: '制片',
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each',
    membershipId: 'm-s1', ...overrides };
}

function outcomeBase(overrides: Partial<N1OutcomeItem> = {}): N1OutcomeItem {
  return { id: 'o1', projectId: 'p', name: '原成果', spec: '', status: 'done', teamSessionUids: [], versions: [], events: [],
    deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2, blockReason: null, progressNote: null, updatedAt: now, ...overrides };
}

/**
 * 目录语义与后端 `getExecutorCatalog()` 一致：
 * - 默认/本设备：online 恒 true；未探测 ready 的 Claude / Codex 为 available:false（完全没有连接，应隐藏）。
 * - 已登记但暂时不在线的远端设备：online:false、dsh available:false（保留为「暂时断开」并引导连接）。
 * - 在线远端设备：仅 dsh 原生可用；其 Codex / Claude 恒不可用（无连接能力，应隐藏）。
 */
function catalog(offlineDeviceOnline = false): N1DeviceGroup[] {
  return [
    { group: 'default', label: '默认', deviceId: null, online: true, executors: [
      { kind: 'dsh', label: 'DSH 原生', models: ['默认模型'], available: true },
      { kind: 'claude', label: 'Claude', models: ['claude-sonnet'], available: false },
    ] },
    { group: 'local', label: '本设备', deviceId: null, online: true, executors: [
      { kind: 'dsh', label: 'DSH 原生', models: ['对话一号', '对话二号'], available: true },
      { kind: 'codex', label: 'Codex', models: ['开发一号'], available: false },
    ] },
    { group: 'device', deviceId: 'off-dev', label: '离线电脑', online: offlineDeviceOnline, executors: [
      { kind: 'dsh', label: '原生', models: ['模型A', '模型B'], available: offlineDeviceOnline },
      { kind: 'codex', label: 'Codex', models: ['x'], available: false },
    ] },
    { group: 'device', deviceId: 'on-dev', label: '在线电脑', online: true, executors: [
      { kind: 'dsh', label: '原生', models: ['远端一'], available: true },
      { kind: 'claude', label: 'Claude', models: ['c'], available: false },
    ] },
  ];
}

function makeClient(options: {
  sessions?: N1SessionBinding[];
  outcomes?: N1OutcomeItem[];
  candidates?: N1CandidateSession[];
  catalog?: () => N1DeviceGroup[];
  bindResult?: (hostSessionIds: string[]) => N1SessionBinding[];
} = {}) {
  const state = { sessions: options.sessions ?? [], catalogCalls: 0 };
  const p = project();
  const client = {
    listProjects: vi.fn(async () => [p]),
    getProject: vi.fn(async () => p),
    renameProject: vi.fn(async (_id: string, name: string) => ({ ...p, name })),
    archiveProject: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    createProject: vi.fn(async (input: { name: string }) => ({ ...p, id: 'new', name: input.name })),
    saveProjectGoal: vi.fn(async () => ({ version: 2 })),
    listProjectResources: vi.fn(async () => []),
    listProjectSessions: vi.fn(async () => state.sessions),
    getExecutorCatalog: vi.fn(async () => {
      state.catalogCalls += 1;
      return options.catalog ? options.catalog() : catalog();
    }),
    listBots: vi.fn(async () => botOptions),
    listCandidateSessions: vi.fn(async () => options.candidates ?? []),
    bindProjectSessions: vi.fn(async (_pid: string, input: { hostSessionIds: string[]; botId?: string }) => {
      const added = options.bindResult ? options.bindResult(input.hostSessionIds) : [];
      state.sessions = [...state.sessions, ...added.filter(a => !state.sessions.some(s => s.sessionUid === a.sessionUid))];
      return added;
    }),
    updateProjectSession: vi.fn(async (_pid: string, uid: string, patch: Partial<N1SessionBinding>) => ({
      ...(state.sessions.find(s => s.sessionUid === uid) ?? binding()), ...patch,
    })),
    unbindProjectSession: vi.fn(async () => {}),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    saveProjectSettings: vi.fn(async (_pid: string, input: unknown) => input),
    listOutcomes: vi.fn(async () => options.outcomes ?? []),
    createOutcome: vi.fn(async (_pid: string, input: { name: string; spec: string; teamSessionUids: string[] }) => outcomeBase({
      id: 'new-outcome', name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
    })),
    updateOutcomeRequirement: vi.fn(async (_id: string, input: Record<string, unknown>) => outcomeBase({ ...input })),
    pushOutcomeAsk: vi.fn(),
    acceptOutcomeVersion: vi.fn(),
    intakeOutcomeVersion: vi.fn(),
    organizeOutcomeGroups: vi.fn(),
  };
  return { client, state };
}

async function openSessions(client: ReturnType<typeof makeClient>['client']) {
  render(<ProjectFollowPage client={client as never} />);
  fireEvent.click(await screen.findByRole('button', { name: '项目会话' }));
  return await screen.findByLabelText(/位置与执行代理/) as HTMLSelectElement;
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('R-08 位置与执行代理：隐藏完全未连接项、暂时断开引导去连接', () => {
  it('未安装/无连接能力的代理不展示；当前隐藏配置保留兜底 option；无「请重新选择」假选项', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'local', executorKind: 'codex', executorModel: '开发一号' })],
      catalog: () => catalog(false),
    });
    const routeSelect = await openSessions(client);
    const optionTexts = Array.from(routeSelect.options).map(o => o.textContent ?? '');
    // 本机未就绪的 Codex 不再作为可选项铺出（仅当前原配置保留一条兜底提示）。
    expect(optionTexts).not.toContain('本设备 · Codex');
    // 默认 Cluade、远端 Codex/Claude 等完全没有连接的代理全部隐藏。
    expect(optionTexts.some(t => t.includes('Claude'))).toBe(false);
    expect(optionTexts.some(t => t.includes('仅保存配置'))).toBe(false);
    expect(optionTexts.some(t => t.includes('请重新选择'))).toBe(false);
    // 暂时断开的已登记设备保留并明确标注状态。
    expect(optionTexts).toContain('离线电脑 · 原生（暂时断开）');
    // 当前 route 原值被隐藏时仍保留匹配的兜底 option，受控 select 不会空白。
    expect(routeSelect.value).not.toBe('');
    expect(routeSelect.options[routeSelect.selectedIndex]?.textContent).toBe('本设备 · Codex（原配置不可用，请改选其他位置）');
    // 真实可点的连接引导入口。
    expect(screen.getByRole('button', { name: '刷新连接' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '前往设备设置' })).toBeTruthy();
    // 模型下拉不再出现 disabled 的「（请重新选择）」假 option。
    const modelSelect = screen.getByLabelText(/^执行模型/) as HTMLSelectElement;
    expect(Array.from(modelSelect.options).some(o => (o.textContent ?? '').includes('请重新选择'))).toBe(false);
    // 手动改选在线位置时模型自动切到该执行器第一个可用模型。
    const online = Array.from(routeSelect.options).find(o => o.textContent === '在线电脑 · 原生')!;
    fireEvent.change(routeSelect, { target: { value: online.value } });
    expect((screen.getByLabelText(/^执行模型/) as HTMLSelectElement).value).toBe('远端一');
    // 选到暂时断开的设备：状态提示出现且保存不可用。
    const offline = Array.from(routeSelect.options).find(o => o.textContent === '离线电脑 · 原生（暂时断开）')!;
    fireEvent.change(routeSelect, { target: { value: offline.value } });
    expect(screen.getByText(/所选设备暂时断开/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('原保存模型不在新列表时默认选中首个可用模型；刷新连接真实探测后重读目录，不改执行位置时保存不携带执行字段', async () => {
    let online = false;
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '已下线模型' })],
      catalog: () => catalog(online),
    });
    (client as unknown as Record<string, unknown>).refreshExecutorConnections = vi.fn(async () => {
      online = true;
      return { devices: [{ deviceId: 'off-dev', label: '离线电脑', ready: true, status: 'ready' }], executors: [], errors: [] };
    });
    const routeSelect = await openSessions(client);
    expect(routeSelect.options[routeSelect.selectedIndex]?.textContent).toBe('离线电脑 · 原生（暂时断开）');
    const modelSelect = screen.getByLabelText(/^执行模型/) as HTMLSelectElement;
    expect(modelSelect.value).toBe('模型A');
    expect(Array.from(modelSelect.options).some(o => (o.textContent ?? '').includes('请重新选择'))).toBe(false);
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    // 未改执行位置时可只保存其他会话设置，离线不阻塞。
    expect(save.disabled).toBe(false);
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    await waitFor(() => expect(client.getExecutorCatalog).toHaveBeenCalledTimes(2));
    await screen.findByText('已重新探测并刷新连接状态。');
    await waitFor(() => expect(Array.from(routeSelect.options).some(o => o.textContent === '离线电脑 · 原生')).toBe(true));
    expect(routeSelect.options[routeSelect.selectedIndex]?.textContent).toBe('离线电脑 · 原生');
    await waitFor(() => expect((screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '保存会话设置' }));
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    const patch = (client.updateProjectSession as unknown as { mock: { calls: unknown[][] } }).mock.calls[0]?.[2] as Record<string, unknown>;
    expect(patch).not.toHaveProperty('locationGroup');
    expect(patch).not.toHaveProperty('deviceId');
    expect(patch).not.toHaveProperty('executorKind');
    expect(patch).not.toHaveProperty('executorModel');
    await screen.findByText('会话设置已保存（执行位置配置保持不变）。');
  });
});

describe('R-15 提出成果需求时在当前表单内绑定会话', () => {
  it('无绑定会话时可就地绑定现有会话并自动勾选，名称与要求保留，提交包含新会话', async () => {
    const boundSession = binding({ sessionUid: 'u-bound', hostSessionId: 'host-c1', name: '候选甲', botId: 'bot-new', botName: '新伙伴' });
    const { client } = makeClient({
      outcomes: [],
      sessions: [],
      candidates: [
        { hostSessionId: 'host-c1', title: '候选甲', cwd: 'D:/work/a', updatedAt: null },
        { hostSessionId: 'host-c2', title: '候选乙', cwd: 'D:/work/b', updatedAt: null },
      ],
      bindResult: ids => ids.includes('host-c1') ? [boundSession] : [],
    });
    render(<ProjectFollowPage client={client as never} />);
    await screen.findByText('还没有成果需求');
    fireEvent.click(screen.getByRole('button', { name: '提出成果需求' }));
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '场刊设计' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '印刷版，周五前交付' } });

    expect(screen.getByText('暂未指定负责会话，可在下方绑定现有会话或新建会话。')).toBeTruthy();
    const bindEntry = screen.getByRole('button', { name: '绑定现有会话' });
    expect(bindEntry.getAttribute('type')).toBe('button');
    expect(screen.getByRole('button', { name: '新建会话' }).getAttribute('type')).toBe('button');

    fireEvent.click(bindEntry);
    await screen.findByText('候选甲');
    expect(client.listCandidateSessions).toHaveBeenCalledWith('p');
    // 搜索按标题/目录过滤。
    fireEvent.change(screen.getByLabelText('搜索可绑定会话'), { target: { value: 'work/b' } });
    expect(screen.getByText('候选乙')).toBeTruthy();
    expect(screen.queryByText('候选甲')).toBeNull();
    fireEvent.change(screen.getByLabelText('搜索可绑定会话'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /候选甲/ }));
    fireEvent.click(screen.getByRole('button', { name: '绑定并选用' }));
    await waitFor(() => expect(client.bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['host-c1'] }));
    await waitFor(() => expect(screen.queryByLabelText('搜索可绑定会话')).toBeNull());

    // 新会话进入负责会话勾选列表并自动勾选。
    const chosen = (await screen.findByRole('checkbox', { name: /候选甲/ })) as HTMLInputElement;
    expect(chosen.checked).toBe(true);
    // 草稿完整保留，仍在当前表单内（未跳到「项目会话」弹窗）。
    expect((screen.getByLabelText('成果名称') as HTMLInputElement).value).toBe('场刊设计');
    expect((screen.getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('印刷版，周五前交付');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('form', { name: '提出成果需求' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(client.createOutcome).toHaveBeenCalledWith('p', {
      name: '场刊设计', spec: '印刷版，周五前交付', teamSessionUids: ['u-bound'],
    }));
  });

  it('表单内新建会话后自动关闭新建弹窗、刷新并勾选新会话，不跳走', async () => {
    const created = binding({ sessionUid: 'u-created', hostSessionId: 'host-new', name: '新会话', botId: 'bot-1', botName: '制片' });
    const { client, state } = makeClient({ outcomes: [], sessions: [] });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/session-quick-create')) {
        state.sessions = [...state.sessions, created];
        return {
          ok: true, status: 200,
          json: async () => ({ ok: true, data: { session: {
            sessionUid: 'u-created', hostSessionId: 'host-new', title: '新会话', role: 'worker', streamId: null, membershipId: 'm-new', presetId: null,
          } } }),
        } as unknown as Response;
      }
      return { ok: false, status: 404, json: async () => ({ ok: false, error: { code: 'NOT_FOUND', message: '未找到' } }) } as unknown as Response;
    }));

    render(<ProjectFollowPage client={client as never} />);
    await screen.findByText('还没有成果需求');
    fireEvent.click(screen.getByRole('button', { name: '提出成果需求' }));
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '海报' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '竖版' } });

    fireEvent.click(screen.getByRole('button', { name: '新建会话' }));
    await screen.findByRole('dialog');
    expect(screen.getByText('一步新建并绑定项目会话')).toBeTruthy();
    // 内嵌在成果需求表单里时必须锁定当前项目：不提供「新建项目并建会话」入口。
    expect(screen.queryByRole('tab', { name: '新建项目并建会话' })).toBeNull();
    expect(screen.getByRole('tab', { name: '在现有项目下新建' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '一键建会话' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新会话' } });
    await waitFor(() => expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).options.length).toBeGreaterThan(1));
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-1' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const chosen = (await screen.findByRole('checkbox', { name: /新会话/ })) as HTMLInputElement;
    expect(chosen.checked).toBe(true);
    expect((screen.getByLabelText('成果名称') as HTMLInputElement).value).toBe('海报');
    expect((screen.getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('竖版');
    expect(screen.getByRole('form', { name: '提出成果需求' })).toBeTruthy();
  });
});

describe('R-16 / R-19 静态样式与宽度约束', () => {
  it('R-16 .pf-title 有左留白（不再 padding-inline:0）且圆角协调', () => {
    const styles = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/styles.ts'), 'utf8');
    const titleRule = styles.match(/\.pf-root button\.pf-title\s*\{([^}]*)\}/)?.[1] ?? '';
    expect(titleRule).toContain('padding-inline:12px 10px');
    expect(titleRule).not.toMatch(/padding-inline\s*:\s*0\b/);
    expect(titleRule).toMatch(/border-radius\s*:\s*8px/);
  });

  it('R-19 project-follow 超大弹窗宽度收敛，查看原图不再使用全屏 modal 背板', () => {
    const index = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/index.tsx'), 'utf8');
    const review = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/artifact-review.tsx'), 'utf8');
    const preview = readFileSync(join(process.cwd(), 'src/client/stage-n1/project-follow/preview.tsx'), 'utf8');
    expect(index).toContain("panel==='项目会话'?960:panel==='项目目标'?1000:810");
    expect(review).toContain('width="min(1000px, 94vw)"');
    expect(review).not.toContain('min(1180px, 94vw)');
    expect(preview).not.toContain('showModal');
  });
});
