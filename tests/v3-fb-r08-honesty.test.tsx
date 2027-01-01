// @vitest-environment jsdom
/**
 * R-08 位置与执行代理诚实性加固：
 * 1) 「刷新连接」调用真实探测路由并如实提示结果（失败不冒充全成功）；
 * 2) deliveryReady=false 的执行器标注委托通道未接通并提示不会自动投递；
 * 3) 仅改伙伴/岗位时保存不依赖执行位置在线，且 patch 不携带执行位置字段。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import { createStageN1Clients, type N1ConnectionRefreshReport } from '../src/client/stage-n1/api-client.ts';
import { executorDeliveryReadiness } from '../src/app/projects/n1-project-follow-service.ts';
import type {
  N1BotOption, N1DeviceGroup, N1ProjectDetail, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

const now = '2026-12-28T19:00:00Z';
const botOptions: N1BotOption[] = [
  { botId: 'bot-1', name: '制片', description: null, avatarUrl: null },
  { botId: 'bot-2', name: '导演', description: null, avatarUrl: null },
];

function project(): N1ProjectDetail {
  return {
    id: 'p', name: '放映周', description: '', rootPaths: [], archived: false, updatedAt: now, sessionCount: 1,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: '完成影展提案', goalVersion: 1,
    streams: [{ streamId: 'st', name: '设计线', status: 'active' }],
  };
}

function binding(overrides: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return {
    sessionUid: 's1', hostSessionId: 'host-s1', name: '剪辑间', status: 'idle', botId: 'bot-1', botName: '制片',
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each',
    membershipId: 'm-s1', ...overrides,
  };
}

function catalog(options: { offline?: boolean } = {}): N1DeviceGroup[] {
  const offline = options.offline ?? true;
  return [
    {
      group: 'default', label: '默认', deviceId: null, online: true, executors: [
        { kind: 'dsh', label: 'DSH 原生', models: ['默认模型'], available: true, deliveryReady: true },
      ],
    },
    {
      group: 'local', label: '本设备', deviceId: null, online: true, executors: [
        { kind: 'dsh', label: 'DSH 原生', models: ['对话一号', '对话二号'], available: true, deliveryReady: true },
        {
          kind: 'codex', label: 'Codex', models: ['开发一号'], available: true, deliveryReady: false,
          deliveryNote: 'ACP 启动配置未配置',
        },
      ],
    },
    {
      group: 'device', deviceId: 'off-dev', label: '离线电脑', online: !offline, executors: [
        { kind: 'dsh', label: '原生', models: ['模型A'], available: !offline, deliveryReady: !offline },
      ],
    },
  ];
}

function makeClient(options: {
  sessions?: N1SessionBinding[];
  catalog?: () => N1DeviceGroup[];
  probe?: () => Promise<N1ConnectionRefreshReport>;
} = {}) {
  const p = project();
  const state = { sessions: options.sessions ?? [binding()] };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const client: any = {
    listProjects: vi.fn(async () => [p]),
    getProject: vi.fn(async () => p),
    renameProject: vi.fn(async (_id: string, name: string) => ({ ...p, name })),
    archiveProject: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    createProject: vi.fn(async (input: { name: string }) => ({ ...p, id: 'new', name: input.name })),
    saveProjectGoal: vi.fn(async () => ({ version: 2 })),
    listProjectResources: vi.fn(async () => []),
    listProjectSessions: vi.fn(async () => state.sessions),
    getExecutorCatalog: vi.fn(async () => (options.catalog ? options.catalog() : catalog())),
    listBots: vi.fn(async () => botOptions),
    listCandidateSessions: vi.fn(async () => []),
    bindProjectSessions: vi.fn(async () => []),
    updateProjectSession: vi.fn(async (_pid: string, uid: string, patch: Record<string, unknown>) => ({
      ...(state.sessions.find(s => s.sessionUid === uid) ?? binding()), ...patch,
    })),
    unbindProjectSession: vi.fn(async () => {}),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    saveProjectSettings: vi.fn(async (_pid: string, input: unknown) => input),
    listOutcomes: vi.fn(async () => []),
    createOutcome: vi.fn(),
    updateOutcomeRequirement: vi.fn(),
    pushOutcomeAsk: vi.fn(),
    acceptOutcomeVersion: vi.fn(),
    intakeOutcomeVersion: vi.fn(),
    organizeOutcomeGroups: vi.fn(),
  };
  if (options.probe) client.refreshExecutorConnections = vi.fn(options.probe);
  return { client, state };
}

async function openSessions(client: unknown) {
  render(<ProjectFollowPage client={client as never} />);
  fireEvent.click(await screen.findByRole('button', { name: '项目会话' }));
  return await screen.findByLabelText(/位置与执行代理/) as HTMLSelectElement;
}

function jsonResponse(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ ok: true, data, error: null }) } as unknown as Response;
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('R-08 刷新连接诚实性', () => {
  it('点击刷新先调用真实探测并等待完成后才重读目录，成功才提示已重新探测并刷新连接状态', async () => {
    let offline = true;
    let release!: (report: N1ConnectionRefreshReport) => void;
    const pending = new Promise<N1ConnectionRefreshReport>((resolve) => { release = resolve; });
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline }),
      probe: () => pending,
    });
    await openSessions(client);
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    expect(client.refreshExecutorConnections).toHaveBeenCalledTimes(1);
    // 探测还没结束时不得提前重读目录/假报成功，按钮进入防重复点的加载态。
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: /正在重新探测/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('已重新探测并刷新连接状态。')).toBeNull();
    offline = false;
    release({ devices: [{ deviceId: 'off-dev', label: '离线电脑', ready: true, status: 'ready' }], executors: [], errors: [] });
    await waitFor(() => expect(client.getExecutorCatalog).toHaveBeenCalledTimes(2));
    await screen.findByText('已重新探测并刷新连接状态。');
    expect(screen.queryByRole('button', { name: /正在重新探测/ })).toBeNull();
    // 设备恢复在线后连接引导收起，但真实探测入口仍保留且恢复可点。
    const refresh = screen.getByRole('button', { name: '刷新连接' }) as HTMLButtonElement;
    expect(refresh.disabled).toBe(false);
  });

  it('探测部分失败时列出失败项并说明已重读目录，不冒充全成功', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline: true }),
      probe: async () => ({
        devices: [{ deviceId: 'off-dev', label: '离线电脑', ready: false, status: 'offline', detail: '这台设备暂时连不上' }],
        executors: [{ executorId: 'ex-codex', kind: 'cli_codex', ready: false, status: 'unavailable' }],
        errors: [],
      }),
    });
    await openSessions(client);
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    const note = await screen.findByText(/部分项目未就绪/);
    expect(note.textContent).toContain('离线电脑');
    expect(note.textContent).toContain('Codex');
    expect(note.textContent).not.toContain('已刷新连接状态');
    expect(note.textContent).not.toContain('已重新探测并刷新连接状态');
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(2);
  });

  it('探测请求异常时明确提示失败并说明状态可能仍是历史缓存', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline: true }),
      probe: async () => { throw new Error('探测服务未响应'); },
    });
    await openSessions(client);
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    const note = await screen.findByText(/重新探测失败/);
    expect(note.textContent).toContain('探测服务未响应');
    expect(note.textContent).toContain('历史缓存');
    expect(note.textContent).not.toContain('已刷新连接状态');
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(2);
  });

  it('没有真实探测方法时只重读目录，并明确说明未重新探测设备', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline: true }),
    });
    await openSessions(client);
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    const note = await screen.findByText(/未重新探测设备/);
    expect(note.textContent).not.toContain('已刷新连接状态');
    expect(note.textContent).not.toContain('已重新探测并刷新连接状态');
    expect(client.getExecutorCatalog).toHaveBeenCalledTimes(2);
  });
});

describe('R-08 委托通道未接通标识与提示', () => {
  it('deliveryReady=false 的 Codex 标注委托通道未接通，选中后提示不会自动投递；正常 DSH 不提示', async () => {
    const { client } = makeClient({ catalog: () => catalog({ offline: true }) });
    const routeSelect = await openSessions(client);
    const optionTexts = Array.from(routeSelect.options).map(o => o.textContent ?? '');
    expect(optionTexts).toContain('本设备 · Codex（委托通道未接通）');
    expect(optionTexts).toContain('本设备 · DSH 原生');
    const codex = Array.from(routeSelect.options).find(o => (o.textContent ?? '').includes('Codex'))!;
    fireEvent.change(routeSelect, { target: { value: codex.value } });
    const alert = await screen.findByText(/不会自动投递执行/);
    expect(alert.textContent).toContain('跨 Agent / 远端委托投递通道当前未接通');
    expect(alert.textContent).toContain('ACP 启动配置未配置');
    expect((alert as HTMLElement).style.fontSize).toBe('15px');
    const dsh = Array.from(routeSelect.options).find(o => o.textContent === '本设备 · DSH 原生')!;
    fireEvent.change(routeSelect, { target: { value: dsh.value } });
    expect(screen.queryByText(/不会自动投递执行/)).toBeNull();
  });
});

describe('R-08 保存与执行位置解耦', () => {
  it('原执行位置离线时只改伙伴仍可保存，携带新伙伴且 patch 不包含执行位置字段', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline: true }),
    });
    await openSessions(client);
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-2' } });
    fireEvent.click(save);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    const patch = client.updateProjectSession.mock.calls[0][2] as Record<string, unknown>;
    expect(patch).toMatchObject({ botId: 'bot-2', role: 'worker', streamId: null });
    expect(patch).not.toHaveProperty('locationGroup');
    expect(patch).not.toHaveProperty('deviceId');
    expect(patch).not.toHaveProperty('executorKind');
    expect(patch).not.toHaveProperty('executorModel');
    await screen.findByText('会话设置已保存（执行位置配置保持不变）。');
  });

  it('只改岗位为 Leader 仍强制合法工作线，且保存不携带执行位置字段', async () => {
    const { client } = makeClient({
      sessions: [binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: '模型A' })],
      catalog: () => catalog({ offline: true }),
    });
    await openSessions(client);
    const role = screen.getByLabelText('项目岗位') as HTMLSelectElement;
    fireEvent.change(role, { target: { value: 'leader' } });
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('负责分组'), { target: { value: 'st' } });
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    const patch = client.updateProjectSession.mock.calls[0][2] as Record<string, unknown>;
    expect(patch).toMatchObject({ role: 'leader', streamId: 'st' });
    expect(patch).not.toHaveProperty('locationGroup');
    expect(patch).not.toHaveProperty('deviceId');
    expect(patch).not.toHaveProperty('executorModel');
  });

  it('只改岗位为 PM 且已有其他 PM 时仍需二次确认交接，不能绕过确认直接保存', async () => {
    const pm = binding({
      sessionUid: 'pm1', hostSessionId: 'host-pm', name: '统筹间', roleKey: 'pm', roleLabel: '项目经理',
      roleTitle: '项目经理', membershipId: 'm-pm',
    });
    const worker = binding();
    const { client } = makeClient({ sessions: [pm, worker], catalog: () => catalog({ offline: true }) });
    render(<ProjectFollowPage client={client as never} />);
    fireEvent.click(await screen.findByRole('button', { name: '项目会话' }));
    fireEvent.click(await screen.findByText('剪辑间'));
    await screen.findByLabelText(/位置与执行代理/);
    fireEvent.change(screen.getByLabelText('项目岗位'), { target: { value: 'pm' } });
    fireEvent.click(screen.getByRole('button', { name: '保存会话设置' }));
    await screen.findByText(/确认交接给该成员/);
    expect(client.updateProjectSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认交接并保存' }));
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledWith(
      'p', 's1', expect.objectContaining({ role: 'pm', confirmPmHandover: true }),
    ));
  });

  it('主动改选通道未接通的执行位置允许保存配置，但成功提示如实说明不会自动投递执行', async () => {
    const { client } = makeClient({ catalog: () => catalog({ offline: true }) });
    const routeSelect = await openSessions(client);
    const codex = Array.from(routeSelect.options).find(o => (o.textContent ?? '').includes('Codex'))!;
    fireEvent.change(routeSelect, { target: { value: codex.value } });
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    const patch = client.updateProjectSession.mock.calls[0][2] as Record<string, unknown>;
    expect(patch).toMatchObject({
      locationGroup: 'local', deviceId: null, executorKind: 'codex', executorModel: '开发一号', shareRule: 'confirm_each',
    });
    await screen.findByText('已保存配置（该委托通道当前未接通，不会自动投递执行）。');
  });

  it('主动改选暂时断开的执行位置仍不可保存', async () => {
    const { client } = makeClient({ catalog: () => catalog({ offline: true }) });
    const routeSelect = await openSessions(client);
    const offline = Array.from(routeSelect.options).find(o => (o.textContent ?? '').includes('离线电脑'))!;
    fireEvent.change(routeSelect, { target: { value: offline.value } });
    const save = screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(client.updateProjectSession).not.toHaveBeenCalled();
  });
});

describe('R-08 后端 deliveryReady 纯函数', () => {
  it('ACP 启动配置已确认且执行端口已装配时，本机非 DSH 执行器可投递', () => {
    expect(executorDeliveryReadiness({
      local: true, executorKind: 'codex', acpConfigured: true, bridgeSupports: route => route === 'acp',
    })).toEqual({ deliveryReady: true });
    expect(executorDeliveryReadiness({
      local: true, executorKind: 'custom', acpConfigured: true, bridgeSupports: route => route === 'acp',
    })).toEqual({ deliveryReady: true });
  });

  it('ACP 启动配置缺失或未确认时，本机非 DSH 执行器标记未接通', () => {
    const missing = executorDeliveryReadiness({
      local: true, executorKind: 'claude', acpConfigured: false, bridgeSupports: route => route === 'acp',
    });
    expect(missing.deliveryReady).toBe(false);
    expect(missing.deliveryNote).toContain('ACP');
    expect(missing.deliveryNote).toContain('不会自动投递');
    const unconfirmed = executorDeliveryReadiness({
      local: true, executorKind: 'codex', bridgeSupports: route => route === 'acp',
    });
    expect(unconfirmed.deliveryReady).toBe(false);
  });

  it('远端设备的 avatar 投递端口未装配时标记未接通；装配后可投递', () => {
    const missing = executorDeliveryReadiness({
      local: false, executorKind: 'dsh', acpConfigured: true, bridgeSupports: route => route === 'acp',
    });
    expect(missing.deliveryReady).toBe(false);
    expect(missing.deliveryNote).toContain('远端设备委托投递通道当前未接通');
    expect(executorDeliveryReadiness({
      local: false, executorKind: 'dsh', acpConfigured: true, bridgeSupports: route => route === 'acp' || route === 'avatar',
    })).toEqual({ deliveryReady: true });
  });

  it('本机 DSH 跟随会话投递能力，缺少投递能力时保守返回不可投递', () => {
    expect(executorDeliveryReadiness({ local: true, executorKind: 'dsh', dshAvailable: true }))
      .toEqual({ deliveryReady: true });
    const off = executorDeliveryReadiness({ local: true, executorKind: 'dsh', dshAvailable: false });
    expect(off.deliveryReady).toBe(false);
  });
});

describe('R-08 api-client 调用现成真实探测路由', () => {
  it('refreshExecutorConnections 依次探测驻点设备与本机 CLI 执行器，并只汇总 ready 结果', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/n1/executor-catalog')) {
        return jsonResponse([
          { group: 'default', deviceId: null, label: '默认', online: true, executors: [] },
          { group: 'device', deviceId: 'dev-1', label: '工位甲', online: true, executors: [] },
        ]);
      }
      if (url.endsWith('/executors')) {
        return jsonResponse([
          { executorId: 'ex-1', kind: 'cli_codex', enabled: true },
          { executorId: 'ex-2', kind: 'channel_webhook', enabled: true },
        ]);
      }
      if (url.endsWith('/stations/dev-1/probe')) {
        return jsonResponse({ status: 'ready', detail: '已连通', probedAt: 'now' });
      }
      if (url.endsWith('/executors/ex-1/probe')) {
        return jsonResponse({ executorId: 'ex-1', status: 'ready', detail: 'ok' });
      }
      throw new Error(`unexpected ${url}`);
    });
    const { projectClient } = createStageN1Clients({ baseUrl: '/superfish/api', fetchImpl: fetchImpl as unknown as typeof fetch });
    const refresher = (projectClient as unknown as { refreshExecutorConnections: () => Promise<N1ConnectionRefreshReport> })
      .refreshExecutorConnections;
    const report = await refresher.call(projectClient);
    expect(calls).toEqual([
      'GET /superfish/api/n1/executor-catalog',
      'POST /superfish/api/stations/dev-1/probe',
      'GET /superfish/api/executors',
      'POST /superfish/api/executors/ex-1/probe',
    ]);
    expect(report.devices).toEqual([{ deviceId: 'dev-1', label: '工位甲', ready: true, status: 'ready', detail: '已连通' }]);
    expect(report.executors).toEqual([{ executorId: 'ex-1', kind: 'cli_codex', ready: true, status: 'ready', detail: 'ok' }]);
    expect(report.errors).toEqual([]);
  });
});

describe('R-08 追加体验加固（YELLOW-02 / 绑定在途防抢跑）', () => {
  it('绑定请求在途时主提交按钮禁用，回车提交也不能绕过', async () => {
    let release!: (value: N1SessionBinding[]) => void;
    const pending = new Promise<N1SessionBinding[]>((resolve) => { release = resolve; });
    const { client, state } = makeClient({ sessions: [], catalog: () => catalog({ offline: true }) });
    const added = binding({
      sessionUid: 'u-bound', hostSessionId: 'host-c1', name: '候选甲', botId: 'bot-2', botName: '导演', membershipId: 'm-c1',
    });
    client.listCandidateSessions = vi.fn(async () => [{ hostSessionId: 'host-c1', title: '候选甲', cwd: 'D:/work/a', updatedAt: null }]);
    client.bindProjectSessions = vi.fn(() => pending);
    render(<ProjectFollowPage client={client as never} />);
    await screen.findByText('还没有成果需求');
    fireEvent.click(screen.getByRole('button', { name: '提出成果需求' }));
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '场刊设计' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '印刷版' } });
    fireEvent.click(screen.getByRole('button', { name: '绑定现有会话' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /候选甲/ }));
    const create = screen.getByRole('button', { name: '创建需求' }) as HTMLButtonElement;
    expect(create.disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '绑定并选用' }));
    await waitFor(() => expect(screen.getByRole('button', { name: '正在绑定…' })).toBeTruthy());
    expect(create.disabled).toBe(true);
    fireEvent.submit(create.closest('form')!);
    expect(client.createOutcome).not.toHaveBeenCalled();
    state.sessions = [added];
    release([added]);
    await waitFor(() => expect((screen.getByRole('button', { name: '创建需求' }) as HTMLButtonElement).disabled).toBe(false));
    const chosen = (await screen.findByRole('checkbox', { name: /候选甲/ })) as HTMLInputElement;
    expect(chosen.checked).toBe(true);
  });

  it('绑定后刷新会话列表失败时如实提示并保留重试，重试成功把所有新增负责会话都勾上', async () => {
    const { client } = makeClient({ sessions: [], catalog: () => catalog({ offline: true }) });
    const added1 = binding({ sessionUid: 'u1', hostSessionId: 'h1', name: '甲会话', membershipId: 'm1' });
    const added2 = binding({ sessionUid: 'u2', hostSessionId: 'h2', name: '乙会话', membershipId: 'm2' });
    const added3 = binding({ sessionUid: 'u3', hostSessionId: 'h3', name: '丙会话', membershipId: 'm3' });
    let phase: 'initial' | 'fail' | 'ok' = 'initial';
    client.listCandidateSessions = vi.fn(async () => [{ hostSessionId: 'h1', title: '候选甲', cwd: 'D:/work/a', updatedAt: null }]);
    client.bindProjectSessions = vi.fn(async () => [added1, added2]);
    client.listProjectSessions = vi.fn(async () => {
      if (phase === 'fail') throw new Error('列表刷新失败');
      if (phase === 'ok') return [added1, added2, added3];
      return [];
    });
    render(<ProjectFollowPage client={client as never} />);
    await screen.findByText('还没有成果需求');
    fireEvent.click(screen.getByRole('button', { name: '提出成果需求' }));
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '场刊设计' } });
    fireEvent.click(screen.getByRole('button', { name: '绑定现有会话' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /候选甲/ }));
    phase = 'fail';
    fireEvent.click(screen.getByRole('button', { name: '绑定并选用' }));
    await screen.findByText('绑定已提交，但刷新会话列表失败，请重试刷新。');
    expect(screen.getByRole('button', { name: '重试刷新' })).toBeTruthy();
    expect(screen.queryByText('已绑定会话。')).toBeNull();
    phase = 'ok';
    fireEvent.click(screen.getByRole('button', { name: '重试刷新' }));
    for (const name of ['甲会话', '乙会话', '丙会话']) {
      await waitFor(() => expect((screen.getByRole('checkbox', { name: new RegExp(name) }) as HTMLInputElement).checked).toBe(true));
    }
  });
});
