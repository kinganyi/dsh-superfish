// @vitest-environment jsdom
/**
 * B-3：执行位置/模型 touched 以基线值派生。
 * 覆盖原位置离线/不可用时改开再改回、保存成功同步基准、模型改回、切会话重挂载与失败保留草稿。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import type {
  N1BotOption, N1DeviceGroup, N1ProjectDetail, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

const now = '2026-12-28T20:30:00Z';
const botOptions: N1BotOption[] = [
  { botId: 'bot-1', name: '制片', description: null, avatarUrl: null },
  { botId: 'bot-2', name: '导演', description: null, avatarUrl: null },
  { botId: 'bot-3', name: '剪辑', description: null, avatarUrl: null },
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
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: 'm1', shareRule: 'confirm_each',
    membershipId: 'm-s1', ...overrides,
  };
}

type CatalogOptions = { offlineOnline?: boolean; remoteOnline?: boolean; localOnline?: boolean; codexAvailable?: boolean };

function catalog(options: CatalogOptions = {}): N1DeviceGroup[] {
  const offlineOnline = options.offlineOnline ?? false;
  const remoteOnline = options.remoteOnline ?? true;
  const localOnline = options.localOnline ?? true;
  const codexAvailable = options.codexAvailable ?? false;
  return [
    {
      group: 'default', label: '默认', deviceId: null, online: true, executors: [
        { kind: 'dsh', label: 'DSH 原生', models: ['默认模型'], available: true, deliveryReady: true },
      ],
    },
    {
      group: 'local', label: '本设备', deviceId: null, online: localOnline, executors: [
        { kind: 'dsh', label: 'DSH 原生', models: ['m1', 'm2'], available: localOnline, deliveryReady: localOnline },
        {
          kind: 'codex', label: 'Codex', models: ['开发一号'], available: codexAvailable, deliveryReady: false,
          deliveryNote: 'ACP 启动配置未配置',
        },
      ],
    },
    {
      group: 'device', deviceId: 'off-dev', label: '离线电脑', online: offlineOnline, executors: [
        { kind: 'dsh', label: '原生', models: ['m1', 'm2'], available: offlineOnline, deliveryReady: offlineOnline },
      ],
    },
    {
      group: 'device', deviceId: 'remote-dsh', label: '在线电脑', online: remoteOnline, executors: [
        { kind: 'dsh', label: '远端原生', models: ['r1', 'r2'], available: remoteOnline, deliveryReady: remoteOnline },
      ],
    },
  ];
}

function makeClient(options: {
  sessions?: N1SessionBinding[];
  catalog?: () => N1DeviceGroup[];
} = {}) {
  const p = project();
  const state = { sessions: options.sessions ?? [binding()] };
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
    getExecutorCatalog: vi.fn(async () => (options.catalog ? options.catalog() : catalog())),
    listBots: vi.fn(async () => botOptions),
    listCandidateSessions: vi.fn(async () => []),
    bindProjectSessions: vi.fn(async () => []),
    updateProjectSession: vi.fn(async (_pid: string, uid: string, patch: Partial<N1SessionBinding>) => {
      const base = state.sessions.find(s => s.sessionUid === uid) ?? binding();
      const updated = { ...base, ...patch };
      state.sessions = state.sessions.map(s => s.sessionUid === uid ? updated : s);
      return updated;
    }),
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
  return { client, state };
}

async function openSessions(client: ReturnType<typeof makeClient>['client']) {
  render(<ProjectFollowPage client={client as never} />);
  fireEvent.click(await screen.findByRole('button', { name: '项目会话' }));
  return await screen.findByLabelText(/位置与执行代理/) as HTMLSelectElement;
}

function findOption(select: HTMLSelectElement, match: (text: string) => boolean) {
  const found = Array.from(select.options).find(item => match(item.textContent ?? ''));
  if (!found) {
    throw new Error(`未找到选项：${Array.from(select.options).map(item => item.textContent).join(' / ')}`);
  }
  return found;
}

const modelSelect = () => screen.getByLabelText(/^执行模型/) as HTMLSelectElement;
const saveButton = () => screen.getByRole('button', { name: '保存会话设置' }) as HTMLButtonElement;

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('B-3 执行位置/模型 touched 基线', () => {
  it('原位置离线且原模型非首项：改选到可用位置再改回，恢复原模型，只改伙伴可保存且 patch 不带执行字段', async () => {
    const offline = binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: 'm2' });
    const { client, state } = makeClient({ sessions: [offline], catalog: () => catalog({ offlineOnline: false }) });
    const routeSelect = await openSessions(client);
    expect(routeSelect.value).toBe(JSON.stringify(['device', 'off-dev', 'dsh']));
    expect(modelSelect().value).toBe('m2');
    const available = findOption(routeSelect, text => text === '本设备 · DSH 原生');
    const original = findOption(routeSelect, text => text.includes('离线电脑'));
    fireEvent.change(routeSelect, { target: { value: available.value } });
    expect(routeSelect.value).toBe(available.value);
    expect(modelSelect().value).toBe('m1');
    fireEvent.change(routeSelect, { target: { value: original.value } });
    expect(routeSelect.value).toBe(original.value);
    expect(modelSelect().value).toBe('m2');
    expect(saveButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-2' } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    const patch = client.updateProjectSession.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(patch).toEqual({ botId: 'bot-2', role: 'worker', streamId: null });
    expect(state.sessions[0]).toMatchObject({
      botId: 'bot-2', locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: 'm2',
    });
    await screen.findByText('会话设置已保存（执行位置配置保持不变）。');
  });

  it('改选到另一可用位置按新位置规则判定；保存成功后同步基准，再改伙伴仍可保存且不重写执行配置', async () => {
    let remoteOnline = true;
    const local = binding({ locationGroup: 'local', executorKind: 'dsh', executorModel: 'm2' });
    const { client, state } = makeClient({
      sessions: [local], catalog: () => catalog({ offlineOnline: false, remoteOnline }),
    });
    const routeSelect = await openSessions(client);
    const offline = findOption(routeSelect, text => text.includes('离线电脑'));
    const remote = findOption(routeSelect, text => text.includes('在线电脑'));
    fireEvent.change(routeSelect, { target: { value: offline.value } });
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(client.updateProjectSession).not.toHaveBeenCalled();
    fireEvent.change(routeSelect, { target: { value: remote.value } });
    expect(modelSelect().value).toBe('r1');
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    expect(client.updateProjectSession.mock.calls[0]?.[2]).toEqual({
      botId: 'bot-1', role: 'worker', streamId: null,
      locationGroup: 'device', deviceId: 'remote-dsh', executorKind: 'dsh', executorModel: 'r1', shareRule: 'confirm_each',
    });
    await screen.findByText('会话设置已保存。');
    expect(state.sessions[0]).toMatchObject({ deviceId: 'remote-dsh', executorModel: 'r1' });

    remoteOnline = false;
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    await screen.findByText('已重新读取目录（未重新探测设备）；仍有 2 台设备暂时断开。');
    const refreshedRoute = screen.getByLabelText(/位置与执行代理/) as HTMLSelectElement;
    expect(findOption(refreshedRoute, text => text.includes('在线电脑')).textContent).toContain('暂时断开');
    expect(saveButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-3' } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(2));
    expect(client.updateProjectSession.mock.calls[1]?.[2]).toEqual({ botId: 'bot-3', role: 'worker', streamId: null });
    await screen.findByText('会话设置已保存（执行位置配置保持不变）。');
    expect(state.sessions[0]).toMatchObject({
      botId: 'bot-3', locationGroup: 'device', deviceId: 'remote-dsh', executorKind: 'dsh', executorModel: 'r1',
    });
  });

  it('原位置离线时只改模型再改回原模型，touched 自动复位，可保存伙伴且 patch 不带执行字段', async () => {
    const offline = binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: 'm2' });
    const { client } = makeClient({ sessions: [offline], catalog: () => catalog({ offlineOnline: false }) });
    await openSessions(client);
    expect(modelSelect().value).toBe('m2');
    fireEvent.change(modelSelect(), { target: { value: 'm1' } });
    expect(modelSelect().value).toBe('m1');
    expect(saveButton().disabled).toBe(true);
    fireEvent.change(modelSelect(), { target: { value: 'm2' } });
    expect(modelSelect().value).toBe('m2');
    expect(saveButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-2' } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    expect(client.updateProjectSession.mock.calls[0]?.[2]).toEqual({ botId: 'bot-2', role: 'worker', streamId: null });
  });

  it('原配置已不在可选列表且未改执行位置：只改伙伴仍可保存且不携带执行字段', async () => {
    const unavailable = binding({ locationGroup: 'local', executorKind: 'codex', executorModel: '开发一号' });
    const { client } = makeClient({
      sessions: [unavailable], catalog: () => catalog({ codexAvailable: false, offlineOnline: false }),
    });
    const routeSelect = await openSessions(client);
    expect(routeSelect.options[routeSelect.selectedIndex]?.textContent).toContain('原配置不可用');
    expect(modelSelect().value).toBe('开发一号');
    expect(saveButton().disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-2' } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    expect(client.updateProjectSession.mock.calls[0]?.[2]).toEqual({ botId: 'bot-2', role: 'worker', streamId: null });
    await screen.findByText('会话设置已保存（执行位置配置保持不变）。');
  });

  it('切换到另一条会话时按 sessionUid 重新挂载，草稿与基线均不串会话', async () => {
    const first = binding({
      sessionUid: 's1', hostSessionId: 'host-s1', name: '离线会话', membershipId: 'm-s1',
      locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: 'm2',
    });
    const second = binding({
      sessionUid: 's2', hostSessionId: 'host-s2', name: '本机会话', botId: 'bot-2', botName: '导演',
      membershipId: 'm-s2', locationGroup: 'local', executorKind: 'dsh', executorModel: 'm1',
    });
    const { client } = makeClient({ sessions: [first, second], catalog: () => catalog({ offlineOnline: false }) });
    const firstRoute = await openSessions(client);
    const remoteRoute = JSON.stringify(['device', 'remote-dsh', 'dsh']);
    fireEvent.change(firstRoute, { target: { value: remoteRoute } });
    expect(modelSelect().value).toBe('r1');
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('bot-1');

    fireEvent.click(screen.getByText('本机会话'));
    await screen.findByRole('heading', { name: '本机会话' });
    const secondRoute = screen.getByLabelText(/位置与执行代理/) as HTMLSelectElement;
    expect(secondRoute).not.toBe(firstRoute);
    expect(secondRoute.value).toBe(JSON.stringify(['local', null, 'dsh']));
    expect(modelSelect().value).toBe('m1');
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('bot-2');

    fireEvent.click(screen.getByText('离线会话'));
    await screen.findByRole('heading', { name: '离线会话' });
    const firstAgain = screen.getByLabelText(/位置与执行代理/) as HTMLSelectElement;
    expect(firstAgain.value).toBe(JSON.stringify(['device', 'off-dev', 'dsh']));
    expect(modelSelect().value).toBe('m2');
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('bot-1');
  });

  it('保存失败不更新基准也不丢草稿；随后新位置不可用时仍按已改动阻止保存', async () => {
    let localOnline = true;
    const offline = binding({ locationGroup: 'device', deviceId: 'off-dev', executorKind: 'dsh', executorModel: 'm2' });
    const { client, state } = makeClient({
      sessions: [offline], catalog: () => catalog({ offlineOnline: false, localOnline }),
    });
    client.updateProjectSession.mockRejectedValueOnce(new Error('服务暂不可用'));
    const routeSelect = await openSessions(client);
    const localRoute = JSON.stringify(['local', null, 'dsh']);
    fireEvent.change(routeSelect, { target: { value: localRoute } });
    fireEvent.change(screen.getByLabelText('伙伴 BOT'), { target: { value: 'bot-2' } });
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(client.updateProjectSession).toHaveBeenCalledTimes(1));
    await screen.findByText(/未能确认操作结果，请核对后重试：服务暂不可用/);
    expect(routeSelect.value).toBe(localRoute);
    expect(modelSelect().value).toBe('m1');
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('bot-2');
    expect(state.sessions[0]).toMatchObject({ executorModel: 'm2', deviceId: 'off-dev' });

    localOnline = false;
    fireEvent.click(screen.getByRole('button', { name: '刷新连接' }));
    await screen.findByText('已重新读取目录（未重新探测设备）；仍有 1 台设备暂时断开。');
    await waitFor(() => expect(saveButton().disabled).toBe(true));
    expect(routeSelect.value).toBe(localRoute);
    expect(modelSelect().value).toBe('m1');
    expect((screen.getByLabelText('伙伴 BOT') as HTMLSelectElement).value).toBe('bot-2');
  });
});
