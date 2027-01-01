// @vitest-environment jsdom
/**
 * 从新建会话直接进入接续设置（全部为离线合成数据，不访问真实网络/账号/应用）
 *
 * 覆盖：
 *  - 默认本机本体流程与旧请求载荷保持原样，不额外请求、不误挂接续面板；
 *  - 创建前显式选择外部目标，普通 ChatGPT 与包内 Codex 分列；
 *  - 已选外部目标时首任务不发送到本机会话，草稿保留且不自动发出；
 *  - 创建成功后同窗对真实 sessionUid 复用 AgentLinkPanel，初始化应用为默认指挥、可改直传；
 *  - 仅显式探测、点击确认后绑定，探测成功不冒充收发完成，绑定成功与仅创建本地会话区分；
 *  - 探测/绑定失败后已建会话可当场继续配置，禁止再次创建；
 *  - 前沿按有序档位解释受阻原因和已验证候选，unknown 不自动降级、手选可用档位仍通；
 *  - 模型刷新失效清理并提示重新选择，不静默改发默认；
 *  - 关闭重开无旧请求/错绑，晚到响应被丢弃；
 *  - 原生组件、15px、暗色变量、有限高度、无嵌套表单。
 */
import { readFileSync } from 'node:fs';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSuperfishCache } from '../src/client/cache.ts';
import { QuickSessionDialog } from '../src/client/stage-n1/project-follow/quick-session.tsx';
import { AgentLinkPanel } from '../src/client/agent-link/AgentLinkPanel.tsx';
import type {
  LinkApp,
  LinkBinding,
  LinkCapabilities,
  LinkCatalog,
  LinkEntry,
  LinkTarget,
} from '../src/client/agent-link/api.ts';

const originalFetch = globalThis.fetch;
const NOW = '2026-12-29T00:00:00.000Z';

interface Call {
  readonly method: string;
  readonly path: string;
  readonly search: URLSearchParams;
  readonly body: any;
}

let calls: Call[] = [];

beforeEach(() => {
  calls = [];
  clearSuperfishCache();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  clearSuperfishCache();
  vi.restoreAllMocks();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, text: async () => text } as unknown as Response;
}

function apiOk(data: unknown): Response {
  return jsonResponse({ ok: true, data, error: null, meta: { ts: NOW, durationMs: 1 } });
}

function apiFail(message: string, code = 'TEST_FAIL', status = 400): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message }, meta: { ts: NOW, durationMs: 1 } }, status);
}

function installFetch(handler: (call: Call) => Response | Promise<Response> | undefined): void {
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.toString() : (input as Request).url;
    const url = new URL(raw, 'http://localhost');
    let body: any = null;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    const call: Call = {
      method: (init?.method ?? 'GET').toUpperCase(),
      path: url.pathname,
      search: url.searchParams,
      body,
    };
    calls.push(call);
    return handler(call) ?? apiFail(`unhandled ${call.method} ${url.pathname}`, 'NOT_FOUND', 404);
  }) as unknown as typeof fetch;
}

function linkCalls(): Call[] {
  return calls.filter((call) => call.path.startsWith('/superfish/api/agent-links/'));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

function caps(overrides: Partial<LinkCapabilities> = {}): LinkCapabilities {
  return {
    tiers: { sidebar: 'available', background: 'unsupported', task: 'unknown', connector: 'setup' },
    create: true,
    resume: true,
    context: true,
    observe: true,
    models: ['m-1', 'm-2'],
    ...overrides,
  };
}

function entryFor(app: LinkApp, overrides: Partial<LinkEntry> = {}): LinkEntry {
  return {
    app,
    installed: true,
    executable: `C:\\Apps\\${app}\\run.exe`,
    dataDir: `C:\\Data\\${app}`,
    detail: '可信驱动已读取',
    version: '1.0.0',
    capabilities: caps(),
    scope: { app, deviceId: 'local', profileId: `prof-${app}`, workspace: `C:\\Work\\local\\${app}` },
    recommended: 'sidebar',
    ...overrides,
  };
}

function catalogFor(entries: LinkEntry[], overrides: Partial<LinkCatalog> = {}): LinkCatalog {
  return {
    devices: [{ deviceId: 'local', label: '本机', online: true }],
    entries,
    directReady: true,
    commandReady: true,
    ...overrides,
  };
}

function bindingFor(overrides: Partial<LinkBinding> = {}): LinkBinding {
  return {
    app: 'workbuddy',
    deviceId: 'local',
    profileId: 'prof-workbuddy',
    workspace: 'C:\\Work\\local\\workbuddy',
    sessionUid: 'su-ext',
    generation: 1,
    title: '接续标题',
    nativeId: 'native-1',
    tier: 'sidebar',
    mode: 'command',
    keepContext: true,
    status: 'ready',
    ...overrides,
  };
}

function sessionResult(sessionUid: string, hostSessionId: string, input: any, extra: Record<string, unknown> = {}) {
  return {
    session: {
      sessionUid,
      hostSessionId,
      title: input.title,
      role: input.role,
      streamId: input.streamId ?? null,
      membershipId: `mem-${sessionUid}`,
      presetId: null,
      model: input.model ?? null,
      noteSaved: input.note ? true : null,
      initialPrompt: input.initialPrompt ? 'queued' : null,
      ...extra,
    },
  };
}

const PROJECT = {
  id: 'p', name: '项目一', description: '', rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  streams: [{ streamId: 's1', name: '线一', status: 'active' }],
};

const BOTS = [
  { botId: 'b1', name: '伙伴一', description: null, avatarUrl: null },
  { botId: 'b2', name: '伙伴二', description: null, avatarUrl: null },
];

function groups(models: string[]) {
  return [{
    group: 'local', label: '本设备', deviceId: null, online: true,
    executors: [{ kind: 'dsh', label: 'DSH 原生', models, available: true }],
  }];
}

function selectOptions(select: HTMLSelectElement): Array<{ value: string; text: string; disabled: boolean }> {
  return Array.from(select.options).map((option) => ({ value: option.value, text: option.textContent ?? '', disabled: option.disabled }));
}

describe('快速新建默认本机本体流程不变', () => {
  it('默认不选外部目标：创建前选项可达但默认本机，请求载荷与原接口一致，首任务照常随本机创建，不挂接续面板、不额外请求', async () => {
    installFetch(() => undefined);
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-local', 'host-local', input));
    const quickCreateProjectWithSession = vi.fn();
    const client = { quickCreateSession, quickCreateProjectWithSession };
    const onSessionCreated = vi.fn();
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={client as never} onSessionCreated={onSessionCreated} />);

    const select = screen.getByLabelText('创建后接续') as HTMLSelectElement;
    expect(select.value).toBe('');
    expect(selectOptions(select)).toEqual([
      { value: '', text: '本机本体（默认，本机原生处理）', disabled: false },
      { value: 'dsh', text: 'DeepSeek Harness', disabled: false },
      { value: 'chatgpt', text: 'ChatGPT · 普通聊天', disabled: false },
      { value: 'codex', text: 'ChatGPT · 包内 Codex', disabled: false },
      { value: 'antigravity', text: 'Antigravity', disabled: false },
      { value: 'workbuddy', text: 'WorkBuddy', disabled: false },
      { value: 'zcode', text: 'ZCode', disabled: false },
    ]);
    expect(screen.getByText(/默认创建后由本机本体处理/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '默认本机会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '本机首任务' } });
    // 未点击创建前没有任何写入或探测请求。
    expect(quickCreateSession).not.toHaveBeenCalled();
    expect(quickCreateProjectWithSession).not.toHaveBeenCalled();
    expect(linkCalls()).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建：/);
    expect(quickCreateSession).toHaveBeenCalledWith('p', {
      title: '默认本机会话', role: 'worker', streamId: null, cwd: null, initialPrompt: '本机首任务',
    });
    expect(onSessionCreated).toHaveBeenCalledWith({ sessionUid: 'su-local', hostSessionId: 'host-local' });
    const receipt = screen.getByText(/会话已创建：/).closest('[role="status"]') as HTMLElement;
    expect(within(receipt).getByText('默认本机会话')).toBeTruthy();
    expect(within(receipt).getByText(/host-local/)).toBeTruthy();
    expect(screen.getByText(/初始任务已加入会话队列/)).toBeTruthy();
    // 默认本机流程不自动进入外部接续设置，也不发任何 agent-links 请求。
    expect(screen.queryByLabelText('智能体接续')).toBeNull();
    expect(linkCalls()).toHaveLength(0);
    // 原防重复提交按钮保持不变：已创建后禁用且点击不会二次创建。
    const blocked = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    // 同窗仍可显式进入接续设置（不创建、不写入），但默认流程本身不自动跳转。
    expect(screen.getByRole('button', { name: '进入接续设置' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '完成' })).toBeTruthy();
  });
});

describe('创建前选择外部目标：首任务不误发本机、草稿保留、同窗进入接续设置', () => {
  it.each([
    ['codex', '包内 Codex', '普通聊天'],
    ['chatgpt', '普通聊天', '包内 Codex'],
  ] as const)('外部目标 %s：首任务不进入本机创建请求且保留草稿，同窗 AgentLinkPanel 初始化选中 %s 与默认指挥，仅 GET、不自动探测绑定', async (targetApp, checkedSub, uncheckedSub) => {
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) {
        return apiOk(catalogFor([
          entryFor('chatgpt', { scope: null, detail: '尚未按会话核实' }),
          entryFor('codex', { scope: null, detail: '尚未按会话核实' }),
        ]));
      }
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      return undefined;
    });
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-ext', 'host-ext', input));
    const quickCreateProjectWithSession = vi.fn();
    const onSessionCreated = vi.fn();
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never}
      client={{ quickCreateSession, quickCreateProjectWithSession } as never} onSessionCreated={onSessionCreated} />);

    const targetSelect = screen.getByLabelText('创建后接续') as HTMLSelectElement;
    fireEvent.change(targetSelect, { target: { value: targetApp } });
    expect(targetSelect.value).toBe(targetApp);
    expect(screen.getByText(new RegExp(`已选外部目标：ChatGPT · ${checkedSub}`))).toBeTruthy();
    expect(screen.getByText(/首任务不会发送给本机会话/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '外部会话' } });
    fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: '本地便签备注' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '只给外部看的首任务' } });
    expect(quickCreateSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByLabelText('智能体接续');
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());

    // 1) 首任务不进入本机创建请求，备注仍按原样保存（不拼进首任务）。
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    const [pid, input] = quickCreateSession.mock.calls[0] as [string, any];
    expect(pid).toBe('p');
    expect(input).toMatchObject({ title: '外部会话', role: 'worker', streamId: null, cwd: null, note: '本地便签备注' });
    expect(input.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(input)).not.toContain('只给外部看的首任务');
    expect(input).not.toHaveProperty('targetApp');
    expect(input).not.toHaveProperty('targetApplication');

    // 2) 已建本地会话回执与外部绑定状态分开呈现。
    const receipt = screen.getByLabelText('会话创建结果');
    expect(receipt.textContent).toContain('会话已创建：外部会话');
    expect(receipt.textContent).toContain('host-ext');
    expect(receipt.textContent).toContain('su-ext');
    expect(receipt.textContent).not.toContain('已保存绑定');
    expect(screen.getByText(/外部接续尚未保存。完成下方确认后绑定才会生效/)).toBeTruthy();
    expect(onSessionCreated).toHaveBeenCalledWith({ sessionUid: 'su-ext', hostSessionId: 'host-ext' });

    // 3) 用户输入没有静默丢失：首任务原样保留为草稿，明确标注未发送。
    const draft = screen.getByLabelText('首任务草稿（未发送）') as HTMLTextAreaElement;
    expect(draft.value).toBe('只给外部看的首任务');
    expect(screen.getByText(/以下首任务草稿未发送，也不会自动发出/)).toBeTruthy();
    expect(screen.queryByLabelText('初始任务')).toBeNull();
    expect(draft.readOnly).toBe(true);

    // 4) 同窗复用 SessionLinkForm：真实 sessionUid，初始化应用为所选外部目标、默认指挥。
    await waitFor(() => expect((screen.getByLabelText('目标应用') as HTMLSelectElement).value).toBe(targetApp));
    const appSelect = screen.getByLabelText('目标应用') as HTMLSelectElement;
    const appTexts = Array.from(appSelect.options).map((option) => option.textContent ?? '');
    expect(appTexts).toContain(`ChatGPT · ${checkedSub}`);
    expect(appTexts).toContain(`ChatGPT · ${uncheckedSub}`);
    const command = screen.getByRole('radio', { name: '指挥' }) as HTMLInputElement;
    const direct = screen.getByRole('radio', { name: '程序穿透' }) as HTMLInputElement;
    expect(command.checked).toBe(true);
    expect(direct.checked).toBe(false);
    expect(direct.disabled).toBe(false);
    // 只读加载当前绑定/目录：真实 sessionUid，无任何 POST /probe /bind。
    await waitFor(() => expect(linkCalls().some((call) => call.path.endsWith('/catalog'))).toBe(true));
    const bindingCall = linkCalls().find((call) => call.path.endsWith('/binding'));
    expect(bindingCall?.method).toBe('GET');
    expect(bindingCall?.search.get('sessionUid')).toBe('su-ext');
    expect(linkCalls().every((call) => call.method === 'GET')).toBe(true);
    expect(linkCalls().some((call) => call.path.endsWith('/probe') || call.path.endsWith('/bind'))).toBe(false);
    expect(linkCalls().some((call) => call.path.endsWith('/catalog') && call.search.get('sessionUid') === 'su-ext')).toBe(true);

    // 5) 禁再次创建；全部按钮不提交外层表单（无嵌套表单）。
    const blocked = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect(quickCreateProjectWithSession).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('form')).toBeNull();
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button.getAttribute('type')).toBe('button');
    }
  });

  it('新建项目并建会话：外部目标的首任务同样不进入 quickCreateProjectWithSession，成功后同窗进入接续设置', async () => {
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([entryFor('workbuddy', { scope: null })]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      return undefined;
    });
    const quickCreateProjectWithSession = vi.fn(async (input: any) => ({
      project: { id: 'np', name: input.name },
      session: sessionResult('su-np', 'host-np', input).session,
      sessionError: null,
    }));
    const quickCreateSession = vi.fn();
    const client = { quickCreateSession, quickCreateProjectWithSession };
    render(<QuickSessionDialog open onClose={() => {}} bots={BOTS as never} client={client as never} />);
    expect(screen.getByRole('tab', { name: '新建项目并建会话' }).getAttribute('aria-selected')).toBe('true');

    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'workbuddy' } });
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '新项目' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新项目会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '外部首任务X' } });
    fireEvent.click(screen.getByRole('button', { name: '新建项目并建会话' }));
    await screen.findByLabelText('智能体接续');
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());

    expect(quickCreateProjectWithSession).toHaveBeenCalledTimes(1);
    const input = quickCreateProjectWithSession.mock.calls[0]![0] as any;
    expect(input).toMatchObject({ name: '新项目', title: '新项目会话', role: 'worker', streamId: null, cwd: null });
    expect(input.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(input)).not.toContain('外部首任务X');
    expect(quickCreateSession).not.toHaveBeenCalled();
    const receipt = screen.getByLabelText('会话创建结果');
    expect(receipt.textContent).toContain('项目已创建：新项目');
    expect(receipt.textContent).toContain('会话已创建：新项目会话');
    expect(receipt.textContent).toContain('host-np');
    expect((screen.getByLabelText('首任务草稿（未发送）') as HTMLTextAreaElement).value).toBe('外部首任务X');
    expect((screen.getByLabelText('目标应用') as HTMLSelectElement).value).toBe('workbuddy');
  });

  it('反例：外部目标下项目已建但会话没建成时，不进入接续面板（无真实 sessionUid），首任务也不发送', async () => {
    installFetch(() => undefined);
    const quickCreateProjectWithSession = vi.fn(async () => ({
      project: { id: 'np', name: '新项目' },
      session: null,
      sessionError: { code: 'ROLE_SLOT_CONFLICT', message: '会话没建成' },
    }));
    render(<QuickSessionDialog open onClose={() => {}} bots={BOTS as never}
      client={{ quickCreateSession: vi.fn(), quickCreateProjectWithSession } as never} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'workbuddy' } });
    fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: '新项目' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新项目会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '不能误发的内容' } });
    fireEvent.click(screen.getByRole('button', { name: '新建项目并建会话' }));
    await screen.findByText(/项目已建好，但会话没有建成：会话没建成/);
    expect(quickCreateProjectWithSession).toHaveBeenCalledTimes(1);
    const input = quickCreateProjectWithSession.mock.calls[0]![0] as any;
    expect(input.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(input)).not.toContain('不能误发的内容');
    expect(screen.queryByLabelText('智能体接续')).toBeNull();
    expect(screen.getByText(/请不要再次提交「新建项目并建会话」/)).toBeTruthy();
    const blocked = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    expect(linkCalls()).toHaveLength(0);
    // 原草稿仍保留在输入框中，没有被静默清空。
    expect((screen.getByLabelText('初始任务') as HTMLTextAreaElement).value).toBe('不能误发的内容');
  });
});

describe('同窗接续面板：默认指挥可改直传、有序档位与诚实候选、显式探测与确认绑定', () => {
  it('初始化默认指挥受阻时解释原因，可显式改程序直传；unknown 推荐不自动降级，手选可用档位仍可完成绑定且不冒充收发完成', async () => {
    const agyCaps = caps({
      tiers: { sidebar: 'unknown', background: 'available', task: 'unsupported', connector: 'setup' },
      models: ['agy-1'],
    });
    const initialEntry = entryFor('antigravity', {
      scope: null, detail: '尚未按会话核实', capabilities: agyCaps, recommended: 'sidebar',
    });
    const scopedEntry = entryFor('antigravity', {
      scope: { app: 'antigravity', deviceId: 'local', profileId: 'prof-antigravity', workspace: 'C:\\Work\\local\\antigravity' },
      detail: '已按来源工作区核实', capabilities: agyCaps, recommended: 'sidebar',
    });
    const target: LinkTarget = {
      app: 'antigravity', deviceId: 'local', profileId: 'prof-antigravity', workspace: 'C:\\Work\\local\\antigravity',
      nativeId: 'native-agy', title: '旧会话',
    };
    const probeBodies: any[] = [];
    const bindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([initialEntry], { commandReady: false, directReady: true }));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      if (call.path.endsWith('/agent-links/probe')) {
        probeBodies.push(call.body);
        return apiOk(catalogFor([scopedEntry], { commandReady: false, directReady: true }));
      }
      if (call.path.endsWith('/agent-links/targets')) return apiOk({ targets: [target], complete: true });
      if (call.path.endsWith('/agent-links/bind')) {
        bindBodies.push(call.body);
        return apiOk({
          binding: bindingFor({
            app: 'antigravity', profileId: 'prof-antigravity', workspace: 'C:\\Work\\local\\antigravity',
            sessionUid: 'su-ext', nativeId: 'native-agy', title: '旧会话', tier: 'background', mode: 'direct', generation: 3, status: 'ready',
          }),
        });
      }
      return undefined;
    });
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-ext', 'host-ext', input));
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never}
      client={{ quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'antigravity' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '外部接入会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '不要误发的首任务' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await findPanelReady();

    // 创建完成：仅 GET，没有自动探测/绑定，也没有误发首任务。
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    const createInput = quickCreateSession.mock.calls[0]![1] as any;
    expect(createInput.initialPrompt ?? null).toBeNull();
    expect(JSON.stringify(createInput)).not.toContain('不要误发的首任务');
    expect(linkCalls().every((call) => call.method === 'GET')).toBe(true);
    expect(probeBodies).toHaveLength(0);
    expect(bindBodies).toHaveLength(0);

    // 默认指挥：已选但当前受阻，不能保存；不自动降级到直传。
    const commandRadio = screen.getByRole('radio', { name: '指挥' }) as HTMLInputElement;
    const directRadio = screen.getByRole('radio', { name: '程序穿透' }) as HTMLInputElement;
    expect(commandRadio.checked).toBe(true);
    expect(commandRadio.disabled).toBe(true);
    expect(directRadio.checked).toBe(false);
    expect(directRadio.disabled).toBe(false);
    expect(screen.getByText('尚未完成程序/配置域核验，无法绑定')).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);

    // 显式点击探测：带 deviceId 与真实 sessionUid，成功只说明探测完成。
    fireEvent.click(screen.getByRole('button', { name: '探测当前设备应用' }));
    await waitFor(() => expect(probeBodies).toHaveLength(1));
    expect(probeBodies[0]).toEqual({ deviceId: 'local', sessionUid: 'su-ext' });
    await screen.findByText(/当前设备探测已完成/);
    expect(screen.getByText(/当前设备探测已完成/).textContent).toContain('不会自动保存绑定或发送消息');
    expect(screen.getByText('默认指挥当前未确认可用')).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);

    // 四档按固定顺序解释，已验证候选明确；推荐档位 unknown 不自动降级。
    const tierList = screen.getByLabelText('Antigravity 四档能力');
    const tierItems = Array.from(tierList.querySelectorAll('li')).map((li) => li.textContent ?? '');
    expect(tierItems).toHaveLength(4);
    expect(tierItems[0]).toContain('侧栏接续');
    expect(tierItems[0]).toContain('待验证：尚未获得可信证据');
    expect(tierItems[1]).toContain('后台对话');
    expect(tierItems[1]).toContain('可用');
    expect(tierItems[2]).toContain('后台任务分派');
    expect(tierItems[2]).toContain('不支持：目标未提供这项能力');
    expect(tierItems[3]).toContain('连接器');
    expect(tierItems[3]).toContain('需要安装或配置：需要先安装或配置对应组件/连接器');
    const tierNote = await screen.findByText(/建议档位「侧栏接续」当前为「待验证」/);
    expect(tierNote.textContent).toContain('不会自动改用下一档');
    const candidates = screen.getByLabelText('Antigravity 已验证档位候选');
    expect(candidates.textContent).toContain('后台对话');
    expect(candidates.textContent).toContain('可手动选择');
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe(''));
    const tierSelect = screen.getByLabelText('接续档位') as HTMLSelectElement;
    expect(tierSelect.value).toBe('');
    const tierOptions = selectOptions(tierSelect);
    expect(tierOptions.find((option) => option.value === 'sidebar')?.disabled).toBe(true);
    expect(tierOptions.find((option) => option.value === 'background')?.disabled).toBe(false);
    expect(tierOptions.find((option) => option.value === 'task')?.disabled).toBe(true);
    expect(tierOptions.find((option) => option.value === 'connector')?.disabled).toBe(true);

    // 用户显式改选程序穿透后才放行该模式。
    fireEvent.click(screen.getByRole('radio', { name: '程序穿透' }));
    expect((screen.getByRole('radio', { name: '程序穿透' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: '指挥' }) as HTMLInputElement).checked).toBe(false);

    // 手选已验证可用的后台对话档位，再显式查找并选择原会话，最后点击确认绑定。
    fireEvent.change(screen.getByLabelText('接续档位'), { target: { value: 'background' } });
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('请选择原会话，或明确选择新建目标')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: '旧' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /旧会话/ });
    expect(bindBodies).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /旧会话/ }));
    // antigravity 的官方账号未核：按契约需人工勾选确认后才能绑定。
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));
    const confirm = screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBodies).toHaveLength(1));
    expect(bindBodies[0]).toEqual({
      sessionUid: 'su-ext', expectedGeneration: null, deviceId: 'local', app: 'antigravity',
      profileId: 'prof-antigravity', workspace: 'C:\\Work\\local\\antigravity', nativeId: 'native-agy',
      title: '旧会话', tier: 'background', mode: 'direct', keepContext: true,
    });
    await screen.findByText(/已保存绑定（代次 3）/);
    expect(screen.getByText(/已保存绑定（代次 3）/).textContent).toContain('不会自动发送测试消息');
    expect(screen.getByLabelText('当前绑定').textContent).toContain('旧会话');
    // 绑定成功与仅创建本地会话状态区分：创建回执不被改写成绑定成功。
    expect(screen.getByLabelText('会话创建结果').textContent).toContain('会话已创建：外部接入会话');
    expect(screen.getByLabelText('会话创建结果').textContent).not.toContain('已保存绑定');
    // 探测只完成能力核实，不冒充已收发完成。
    const panelText = screen.getByLabelText('智能体接续').textContent ?? '';
    expect(panelText).not.toMatch(/收发完成|已接通|消息已送达/);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect(linkCalls().filter((call) => call.method === 'POST').map((call) => call.path.split('/').pop()))
      .toEqual(['probe', 'targets', 'bind']);
  });
});

describe('失败可就地继续配置且禁止二次创建', () => {
  it('探测失败与绑定失败都不丢已建会话，可当场重试并完成绑定；全程只创建一次会话', async () => {
    const wbCaps = caps({
      tiers: { sidebar: 'available', background: 'unknown', task: 'setup', connector: 'setup' },
      models: ['wb-1'],
    });
    const initialEntry = entryFor('workbuddy', {
      scope: null, detail: '尚未按会话核实', capabilities: wbCaps, recommended: 'sidebar',
    });
    const scopedEntry = entryFor('workbuddy', {
      scope: { app: 'workbuddy', deviceId: 'local', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy' },
      detail: '已按来源工作区核实', capabilities: wbCaps, recommended: 'sidebar',
    });
    const target: LinkTarget = {
      app: 'workbuddy', deviceId: 'local', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
      nativeId: 'native-wb', title: '工作会话',
    };
    let probeMode: 'fail' | 'ok' = 'fail';
    let bindMode: 'fail' | 'ok' = 'fail';
    let probeCount = 0;
    let bindCount = 0;
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([initialEntry]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      if (call.path.endsWith('/agent-links/probe')) {
        probeCount += 1;
        return probeMode === 'fail'
          ? apiFail('可信驱动未就绪', 'PROBE_FAILED', 503)
          : apiOk(catalogFor([scopedEntry]));
      }
      if (call.path.endsWith('/agent-links/targets')) return apiOk({ targets: [target], complete: true });
      if (call.path.endsWith('/agent-links/bind')) {
        bindCount += 1;
        if (bindMode === 'fail') return apiFail('绑定保存失败：服务暂不可用', 'TEST_FAIL', 503);
        return apiOk({
          binding: bindingFor({
            app: 'workbuddy', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
            sessionUid: 'su-ext', nativeId: 'native-wb', title: '工作会话', tier: 'sidebar', mode: 'command', generation: 9, status: 'ready',
          }),
        });
      }
      return undefined;
    });
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-ext', 'host-ext', input));
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never}
      client={{ quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'workbuddy' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '工作接续' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '外部草稿内容' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await findPanelReady();

    // 探测失败：显示真实失败原因，会话仍在、草稿仍在。
    fireEvent.click(screen.getByRole('button', { name: '探测当前设备应用' }));
    await screen.findByText(/探测当前设备失败：可信驱动未就绪/);
    expect(probeCount).toBe(1);
    expect(screen.getByLabelText('会话创建结果').textContent).toContain('会话已创建：工作接续');
    expect((screen.getByLabelText('首任务草稿（未发送）') as HTMLTextAreaElement).value).toBe('外部草稿内容');
    expect(screen.getByRole('button', { name: '重新探测' })).toBeTruthy();
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    const blocked = screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement;
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);

    // 就地重试探测成功（不重开、不重建），档位与查找恢复可用。
    probeMode = 'ok';
    fireEvent.click(screen.getByRole('button', { name: '重新探测' }));
    await screen.findByText(/程序\/配置域：已核实/);
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe('sidebar'));
    expect(probeCount).toBe(2);
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: '工作' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /工作会话/ });
    fireEvent.click(screen.getByRole('button', { name: /工作会话/ }));
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));

    // 绑定失败：保留选择与已建会话，可当场再次确认。
    fireEvent.click(screen.getByRole('button', { name: '确认绑定' }));
    await screen.findByText('绑定保存失败：服务暂不可用');
    expect(bindCount).toBe(1);
    expect(screen.getByLabelText('会话创建结果').textContent).toContain('会话已创建：工作接续');
    expect((screen.getByLabelText('首任务草稿（未发送）') as HTMLTextAreaElement).value).toBe('外部草稿内容');
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(false);
    // 关闭按钮仍可用，完成态不出现可再次创建入口。
    expect((screen.getByRole('button', { name: '已创建，请勿重复提交' }) as HTMLButtonElement).disabled).toBe(true);

    bindMode = 'ok';
    fireEvent.click(screen.getByRole('button', { name: '确认绑定' }));
    await screen.findByText(/已保存绑定（代次 9）/);
    expect(bindCount).toBe(2);
    expect(quickCreateSession).toHaveBeenCalledTimes(1);
    const bindCalls = linkCalls().filter((call) => call.path.endsWith('/bind'));
    expect(bindCalls).toHaveLength(2);
    expect(bindCalls.every((call) => call.body.sessionUid === 'su-ext')).toBe(true);
    expect(screen.getByLabelText('当前绑定').textContent).toContain('工作会话');
    expect(screen.getByLabelText('会话创建结果').textContent).toContain('会话已创建：工作接续');
  });
});

describe('关闭重开：无旧请求/错绑', () => {
  it('关闭后重开恢复默认本机新建，旧会话迟到的绑定响应被丢弃，不污染新会话', async () => {
    const gates: Record<string, ReturnType<typeof deferred<Response>>> = {};
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) {
        return apiOk(catalogFor([entryFor('codex', {
          scope: { app: 'codex', deviceId: 'local', profileId: 'prof-codex', workspace: 'C:\\Work\\local\\codex' },
        })]));
      }
      if (call.path.endsWith('/agent-links/binding')) {
        const sid = call.search.get('sessionUid') ?? '';
        const gate = deferred<Response>();
        gates[sid] = gate;
        return gate.promise;
      }
      return undefined;
    });
    const quickCreateSession = vi.fn()
      .mockImplementationOnce(async (_pid: string, input: any) => sessionResult('su-A', 'host-A', input))
      .mockImplementationOnce(async (_pid: string, input: any) => sessionResult('su-B', 'host-B', input));
    const baseProps = {
      onClose: () => {}, project: PROJECT as never, bots: BOTS as never,
      client: { quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never,
    };
    const view = render(<QuickSessionDialog open {...baseProps} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'A 会话' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await waitFor(() => expect(gates['su-A']).toBeTruthy());
    expect(screen.getByLabelText('智能体接续')).toBeTruthy();
    const callsAfterA = calls.length;

    // 关闭：面板卸载，旧绑定请求尚未返回。
    view.rerender(<QuickSessionDialog open={false} {...baseProps} />);
    await waitFor(() => expect(screen.queryByLabelText('智能体接续')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();

    // 重开：恢复干净的新建表单，默认回到本机本体，没有旧回执、没有旧面板、没有旧请求重放。
    view.rerender(<QuickSessionDialog open {...baseProps} />);
    expect((screen.getByLabelText('创建后接续') as HTMLSelectElement).value).toBe('');
    expect(screen.queryByLabelText('智能体接续')).toBeNull();
    expect(screen.queryByText(/会话已创建/)).toBeNull();
    expect(screen.queryByText('A 会话')).toBeNull();
    expect(calls.length).toBe(callsAfterA);
    expect(calls.some((call) => call.path.endsWith('/probe') || call.path.endsWith('/bind'))).toBe(false);

    // 重新选择外部并创建第二个会话：只请求 su-B。
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'B 会话' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await waitFor(() => expect(gates['su-B']).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText('智能体接续')).toBeTruthy());

    // 旧会话 su-A 的绑定响应迟到且带旧绑定：必须被丢弃。
    await act(async () => {
      gates['su-A']!.resolve(apiOk({ binding: bindingFor({ sessionUid: 'su-A', title: '旧会话绑定', nativeId: 'native-A' }) }));
    });
    await act(async () => {
      gates['su-B']!.resolve(apiOk({ binding: null }));
    });
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    expect(screen.queryByText('旧会话绑定')).toBeNull();
    expect(screen.getByLabelText('当前绑定').textContent).not.toContain('旧会话绑定');
    expect(screen.getByLabelText('当前绑定').textContent).not.toContain('native-A');
    expect(quickCreateSession).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('会话创建结果').textContent).toContain('host-B');
    expect(screen.getByLabelText('会话创建结果').textContent).not.toContain('host-A');
    // 新行为：B 目录已核验且无需账号确认 → 自动完成接续绑定尝试只为 su-B 发一次 bind（此 mock 未实现 /bind，返回 404），
    // 旧的 su-A 迟到响应绝不产生任何写请求（不 probe、不 bind su-A）。
    const autoBindPosts = linkCalls().filter((call) => call.method === 'POST' && call.path.endsWith('/bind'));
    expect(autoBindPosts.map((call) => call.body?.sessionUid)).toEqual(['su-B']);
    expect(linkCalls().some((call) => call.method === 'POST' && call.path.endsWith('/probe'))).toBe(false);
    expect(linkCalls().some((call) => call.method === 'POST' && call.body?.sessionUid === 'su-A')).toBe(false);
    const bindingSessionUids = linkCalls().filter((call) => call.path.endsWith('/binding')).map((call) => call.search.get('sessionUid'));
    expect(bindingSessionUids).toEqual(['su-A', 'su-B']);
  });

  it('关闭时仍在途的旧创建请求晚到，不把旧结果带入重开后的窗口，也不回调旧会话', async () => {
    const oldGate = deferred<any>();
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      return undefined;
    });
    const quickCreateSession = vi.fn()
      .mockImplementationOnce(() => oldGate.promise)
      .mockImplementationOnce(async (_pid: string, input: any) => sessionResult('su-new', 'host-new', input));
    const onSessionCreated = vi.fn();
    const baseProps = {
      onClose: () => {}, project: PROJECT as never, bots: BOTS as never,
      client: { quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never,
      onSessionCreated,
    };
    const view = render(<QuickSessionDialog open {...baseProps} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'workbuddy' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '废弃会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '不应发送的旧任务' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await waitFor(() => expect(quickCreateSession).toHaveBeenCalledTimes(1));

    // 旧创建请求在途期间关闭并重开。
    view.rerender(<QuickSessionDialog open={false} {...baseProps} />);
    view.rerender(<QuickSessionDialog open {...baseProps} />);
    expect((screen.getByLabelText('创建后接续') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('会话名称') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('初始任务') as HTMLTextAreaElement).value).toBe('');

    // 重开后新建本机会话，应正常成功。
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '新会话' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建：/);
    await waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith({ sessionUid: 'su-new', hostSessionId: 'host-new' }));
    expect(quickCreateSession).toHaveBeenCalledTimes(2);

    // 旧请求晚到：完全忽略，不产生旧回执、旧面板、旧回调或旧会话绑定请求。
    await act(async () => {
      oldGate.resolve(sessionResult('su-old', 'host-old', { title: '废弃会话', role: 'worker', streamId: null }));
    });
    expect(onSessionCreated).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/host-old/)).toBeNull();
    expect(screen.queryByText(/废弃会话/)).toBeNull();
    expect(screen.queryByLabelText('智能体接续')).toBeNull();
    expect(screen.getByText(/host-new/)).toBeTruthy();
    expect(linkCalls().some((call) => call.search.get('sessionUid') === 'su-old')).toBe(false);
    expect(linkCalls().some((call) => call.path.endsWith('/probe') || call.path.endsWith('/bind'))).toBe(false);
  });

  it('关闭时有未发送的首任务草稿：首次关闭只提醒不静默丢失，再次确认才真正关闭', async () => {
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([entryFor('codex', { scope: null })]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      return undefined;
    });
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-ext', 'host-ext', input));
    const onClose = vi.fn();
    render(<QuickSessionDialog open onClose={onClose} project={PROJECT as never} bots={BOTS as never}
      client={{ quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '草稿会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '尚未发送的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await findPanelReady();

    // 首次点击关闭（含 SfDialog 头部关闭）：不关闭，给出明确提醒。
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText(/首任务草稿尚未发送/)).toBeTruthy();
    const confirmClose = screen.getByRole('button', { name: '仍要关闭（丢弃草稿）' }) as HTMLButtonElement;
    expect(confirmClose).toBeTruthy();
    // 草稿仍原样保留，未被静默清空。
    expect((screen.getByLabelText('首任务草稿（未发送）') as HTMLTextAreaElement).value).toBe('尚未发送的草稿');
    expect(screen.getByLabelText('智能体接续')).toBeTruthy();

    // 再次确认后才允许关闭。
    fireEvent.click(confirmClose);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('模型刷新失效：清理并提示重新选择，不可静默改发默认', () => {
  it('快速新建的模型预设刷新后消失：清除并阻断提交，显式选择有效新模型后才提交', async () => {
    installFetch(() => undefined);
    const createMock = vi.fn(async (_pid: string, input: any) => sessionResult('su-m', 'host-m', input));
    const clientA = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => groups(['对话一号', '对话二号'])),
    };
    const clientB = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => groups(['对话二号', '对话三号'])),
    };
    const view = render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientA as never} />);
    await waitFor(() => expect((screen.getByLabelText('模型预设') as HTMLSelectElement).options.length).toBe(3));
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '模型会话' } });
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '对话一号' } });
    expect((screen.getByLabelText('模型预设') as HTMLSelectElement).value).toBe('对话一号');
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);

    // 目录刷新：原选择「对话一号」消失。
    view.rerender(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientB as never} />);
    await screen.findByRole('option', { name: '对话三号' });
    await screen.findByText(/模型「对话一号」已失效并清除/);
    const select = screen.getByLabelText('模型预设') as HTMLSelectElement;
    expect(select.value).not.toBe('对话一号');
    expect(select.querySelector('option[value="对话一号"]')).toBeNull();
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('失效并清除');
    expect(alert.textContent).toContain('重新选择');
    expect(alert.textContent).toContain('不会静默改发默认');
    const submit = screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(submit);
    expect(createMock).not.toHaveBeenCalled();

    // 显式选择有效新模型：清除失效提示，提交只携带新模型。
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '对话三号' } });
    expect(screen.queryByText(/模型「对话一号」已失效/)).toBeNull();
    expect((screen.getByLabelText('模型预设') as HTMLSelectElement).value).toBe('对话三号');
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建/);
    expect(createMock).toHaveBeenCalledTimes(1);
    const input = createMock.mock.calls[0]![1] as any;
    expect(input).toMatchObject({ title: '模型会话', model: '对话三号' });
    expect(JSON.stringify(input)).not.toContain('对话一号');
  });

  it('快速新建的模型预设失效后，只有显式选择「跟随默认模型」才可提交，且请求不携带模型', async () => {
    installFetch(() => undefined);
    const createMock = vi.fn(async (_pid: string, input: any) => sessionResult('su-d', 'host-d', input));
    const clientA = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => groups(['对话一号', '对话二号'])),
    };
    const clientB = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => groups(['对话二号'])),
    };
    const view = render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientA as never} />);
    await waitFor(() => expect((screen.getByLabelText('模型预设') as HTMLSelectElement).options.length).toBe(3));
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '显式默认会话' } });
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '对话一号' } });
    view.rerender(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientB as never} />);
    await screen.findByText(/模型「对话一号」已失效并清除/);
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(true);

    // 选择当前界面上的「明确选择：跟随默认模型」（value=""）。
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '' } });
    expect((screen.getByLabelText('模型预设') as HTMLSelectElement).value).toBe('');
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建/);
    expect(createMock).toHaveBeenCalledTimes(1);
    const input = createMock.mock.calls[0]![1] as any;
    expect(input).not.toHaveProperty('model');
    expect(JSON.stringify(input)).not.toContain('对话一号');
  });

  it('目录刷新后完全读不到模型时：已选模型同样失效待重选，不会静默沿用默认', async () => {
    installFetch(() => undefined);
    const createMock = vi.fn(async (_pid: string, input: any) => sessionResult('su-u', 'host-u', input));
    const clientA = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => groups(['对话一号'])),
    };
    const clientB = {
      quickCreateSession: createMock,
      quickCreateProjectWithSession: vi.fn(),
      listExecutorCatalog: vi.fn(async () => { throw new Error('目录不可用'); }),
    };
    const view = render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientA as never} />);
    await waitFor(() => expect((screen.getByLabelText('模型预设') as HTMLSelectElement).options.length).toBe(2));
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '离线目录会话' } });
    fireEvent.change(screen.getByLabelText('模型预设'), { target: { value: '对话一号' } });
    view.rerender(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never} client={clientB as never} />);
    await screen.findByText(/模型「对话一号」已失效并清除/);
    const select = screen.getByLabelText('模型预设') as HTMLSelectElement;
    // 即使列表为空，仍必须提供可见的“明确选择默认”入口来解除阻断。
    expect(select.disabled).toBe(false);
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByText('暂时读不到可用模型，将沿用默认模型。')).toBeNull();
    fireEvent.change(select, { target: { value: '' } });
    expect((screen.getByRole('button', { name: '一键建会话' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await screen.findByText(/会话已创建/);
    expect((createMock.mock.calls[0] as any)[1]).not.toHaveProperty('model');
  });

  it('AgentLinkPanel 目标模型刷新失效：清除并提示重新选择，阻断绑定；显式选新模型后绑定携带新模型', async () => {
    const tiers = { sidebar: 'available' as const, background: 'unknown' as const, task: 'setup' as const, connector: 'setup' as const };
    const initial = entryFor('workbuddy', {
      capabilities: caps({ tiers, models: ['model-a', 'model-b'] }), recommended: 'sidebar',
    });
    const fresh = entryFor('workbuddy', {
      detail: '探测后的新证据',
      capabilities: caps({ tiers, models: ['model-b', 'model-c'] }), recommended: 'sidebar',
    });
    const target: LinkTarget = {
      app: 'workbuddy', deviceId: 'local', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
      nativeId: 'native-wb', title: '工作会话',
    };
    const bindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([initial]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      if (call.path.endsWith('/agent-links/probe')) return apiOk(catalogFor([fresh]));
      if (call.path.endsWith('/agent-links/targets')) return apiOk({ targets: [target], complete: true });
      if (call.path.endsWith('/agent-links/bind')) {
        bindBodies.push(call.body);
        return apiOk({
          binding: bindingFor({
            app: 'workbuddy', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
            sessionUid: 'sess-1', nativeId: 'native-wb', title: '工作会话', tier: 'sidebar', mode: 'command',
            model: 'model-b', generation: 6, status: 'ready',
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText('目标应用'), { target: { value: 'workbuddy' } });
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe('sidebar'));
    const modelSelect = () => screen.getByLabelText('目标模型') as HTMLSelectElement;
    fireEvent.change(modelSelect(), { target: { value: 'model-a' } });
    expect(modelSelect().value).toBe('model-a');
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: '工作' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /工作会话/ });
    fireEvent.click(screen.getByRole('button', { name: /工作会话/ }));
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(false);

    // 显式探测刷新目录：model-a 从可用列表消失。
    fireEvent.click(screen.getByRole('button', { name: '探测当前设备应用' }));
    await screen.findByText(/目标模型「model-a」已失效并清除/);
    const alert = screen.getByText(/目标模型「model-a」已失效并清除/);
    expect(alert.textContent).toContain('失效并清除');
    expect(alert.textContent).toContain('重新选择');
    expect(alert.textContent).toContain('不会静默改发默认');
    expect(modelSelect().value).not.toBe('model-a');
    expect(modelSelect().querySelector('option[value="model-a"]')).toBeNull();
    // 探测后的自动档位说明与模型阻断提示由 effect 落定，等待后再断言。
    await screen.findByText(/目标模型已失效，请重新选择目标模型/);
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);

    // 即使重选了原会话，只要模型未重新选择，仍阻断绑定且不发送任何 /bind。
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: '工作' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /工作会话/ });
    fireEvent.click(screen.getByRole('button', { name: /工作会话/ }));
    // 探测会重置账号人工确认：重选目标后须重新勾选，才只由模型失效单独阻断。
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/目标模型已失效，请重新选择目标模型/)).toBeTruthy();
    expect(bindBodies).toHaveLength(0);

    // 显式选择有效新模型后放行，绑定请求携带新模型而非旧 model-a。
    fireEvent.change(modelSelect(), { target: { value: 'model-b' } });
    expect(screen.queryByText(/目标模型「model-a」已失效/)).toBeNull();
    const confirm = screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBodies).toHaveLength(1));
    expect(bindBodies[0]).toMatchObject({
      sessionUid: 'sess-1', expectedGeneration: null, deviceId: 'local', app: 'workbuddy',
      profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy', nativeId: 'native-wb',
      title: '工作会话', tier: 'sidebar', mode: 'command', model: 'model-b', keepContext: true,
    });
    expect(JSON.stringify(bindBodies[0])).not.toContain('model-a');
  });

  it('AgentLinkPanel 目标模型失效且新目录不再提供模型：显式选「由目标应用决定」后才可绑定，绑定请求不带模型', async () => {
    const tiers = { sidebar: 'available' as const, background: 'unknown' as const, task: 'setup' as const, connector: 'setup' as const };
    const initial = entryFor('workbuddy', {
      capabilities: caps({ tiers, models: ['model-a'] }), recommended: 'sidebar',
    });
    const fresh = entryFor('workbuddy', {
      detail: '探测后不再提供模型列表',
      capabilities: caps({ tiers, models: [] }), recommended: 'sidebar',
    });
    const target: LinkTarget = {
      app: 'workbuddy', deviceId: 'local', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
      nativeId: 'native-wb', title: '工作会话',
    };
    const bindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([initial]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      if (call.path.endsWith('/agent-links/probe')) return apiOk(catalogFor([fresh]));
      if (call.path.endsWith('/agent-links/targets')) return apiOk({ targets: [target], complete: true });
      if (call.path.endsWith('/agent-links/bind')) {
        bindBodies.push(call.body);
        return apiOk({
          binding: bindingFor({
            app: 'workbuddy', profileId: 'prof-workbuddy', workspace: 'C:\\Work\\local\\workbuddy',
            sessionUid: 'sess-1', nativeId: 'native-wb', title: '工作会话', tier: 'sidebar', mode: 'command', generation: 5, status: 'ready',
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText('目标应用'), { target: { value: 'workbuddy' } });
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe('sidebar'));
    fireEvent.change(screen.getByLabelText('目标模型'), { target: { value: 'model-a' } });
    fireEvent.click(screen.getByRole('button', { name: '探测当前设备应用' }));
    await screen.findByText(/目标模型「model-a」已失效并清除/);
    // 列表为空也必须仍提供目标模型选择，才能显式解除阻断。
    const select = screen.getByLabelText('目标模型') as HTMLSelectElement;
    expect(select.disabled).toBe(false);
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: '工作' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /工作会话/ });
    fireEvent.click(screen.getByRole('button', { name: /工作会话/ }));
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));
    // model 状态已被清空，但 modelStale 本身仍必须阻断，直到用户显式重新选择。
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/目标模型已失效，请重新选择目标模型/)).toBeTruthy();
    expect(bindBodies).toHaveLength(0);

    fireEvent.change(select, { target: { value: '' } });
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '确认绑定' }));
    await waitFor(() => expect(bindBodies).toHaveLength(1));
    expect(bindBodies[0]).not.toHaveProperty('model');
    expect(JSON.stringify(bindBodies[0])).not.toContain('model-a');
    await screen.findByText(/已保存绑定（代次 5）/);
  });

  it('模型失效后切换目标应用等状态重置会清除失效标记，不误阻断新应用；新应用可正常绑定', async () => {
    const tiers = { sidebar: 'available' as const, background: 'unknown' as const, task: 'setup' as const, connector: 'setup' as const };
    const wb = entryFor('workbuddy', {
      capabilities: caps({ tiers, models: ['wb-1'] }), recommended: 'sidebar',
    });
    const wbEmpty = entryFor('workbuddy', {
      detail: '探测后不再提供模型',
      capabilities: caps({ tiers, models: [] }), recommended: 'sidebar',
    });
    const zcode = entryFor('zcode', {
      capabilities: caps({ tiers, models: ['zc-1', 'zc-2'] }), recommended: 'sidebar',
    });
    const bindBodies: any[] = [];
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([wb, zcode]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      if (call.path.endsWith('/agent-links/probe')) return apiOk(catalogFor([wbEmpty, zcode]));
      if (call.path.endsWith('/agent-links/targets')) {
        const app = call.body.app as LinkApp;
        return apiOk({
          targets: app === 'zcode'
            ? [{ app: 'zcode', deviceId: 'local', profileId: 'prof-zcode', workspace: 'C:\\Work\\local\\zcode', nativeId: 'native-zc', title: 'ZCode 会话' }]
            : [],
          complete: true,
        });
      }
      if (call.path.endsWith('/agent-links/bind')) {
        bindBodies.push(call.body);
        return apiOk({
          binding: bindingFor({
            app: 'zcode', profileId: 'prof-zcode', workspace: 'C:\\Work\\local\\zcode',
            sessionUid: 'sess-1', nativeId: 'native-zc', title: 'ZCode 会话', tier: 'sidebar', mode: 'command', generation: 7, status: 'ready',
          }),
        });
      }
      return undefined;
    });
    render(<AgentLinkPanel sessionUid="sess-1" />);
    await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
    fireEvent.change(screen.getByLabelText('目标应用'), { target: { value: 'workbuddy' } });
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe('sidebar'));
    fireEvent.change(screen.getByLabelText('目标模型'), { target: { value: 'wb-1' } });
    fireEvent.click(screen.getByRole('button', { name: '探测当前设备应用' }));
    await screen.findByText(/目标模型「wb-1」已失效并清除/);
    expect((screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement).disabled).toBe(true);
    expect(bindBodies).toHaveLength(0);

    // 显式切换目标应用会重置目标相关状态（含模型失效标记），不得继续误阻断新应用。
    fireEvent.change(screen.getByLabelText('目标应用'), { target: { value: 'zcode' } });
    await waitFor(() => expect(screen.queryByText(/目标模型「wb-1」已失效/)).toBeNull());
    await waitFor(() => expect(screen.getByLabelText('ZCode 四档能力')).toBeTruthy());
    await waitFor(() => expect((screen.getByLabelText('接续档位') as HTMLSelectElement).value).toBe('sidebar'));
    expect(screen.getByText('请选择原会话，或明确选择新建目标')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('查找原会话'), { target: { value: 'ZCode' } });
    fireEvent.click(screen.getByRole('button', { name: '查找目标' }));
    await screen.findByRole('button', { name: /ZCode 会话/ });
    fireEvent.click(screen.getByRole('button', { name: /ZCode 会话/ }));
    fireEvent.click(screen.getByLabelText('已在目标应用核对当前账号与目标会话归属'));
    const confirm = screen.getByRole('button', { name: '确认绑定' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);
    await waitFor(() => expect(bindBodies).toHaveLength(1));
    expect(bindBodies[0]).toMatchObject({
      sessionUid: 'sess-1', deviceId: 'local', app: 'zcode', profileId: 'prof-zcode',
      workspace: 'C:\\Work\\local\\zcode', nativeId: 'native-zc', title: 'ZCode 会话', tier: 'sidebar', mode: 'command',
    });
    expect(bindBodies[0]).not.toHaveProperty('model');
    expect(JSON.stringify(bindBodies[0])).not.toContain('wb-1');
    await screen.findByText(/已保存绑定（代次 7）/);
  });
});

describe('原生风格与静态约束', () => {
  it('沿用 SfDialog/AgentLinkPanel 与既有样式变量：正文≥15px、有限高度、无嵌套表单、不新造视觉体系', () => {
    const quick = readFileSync('src/client/stage-n1/project-follow/quick-session.tsx', 'utf8');
    const panel = readFileSync('src/client/agent-link/AgentLinkPanel.tsx', 'utf8');
    const api = readFileSync('src/client/agent-link/api.ts', 'utf8');
    for (const source of [quick, panel, api]) {
      expect(source).not.toMatch(/font-size:\s*(?:[1-9]|1[0-4])px/);
      expect(source).not.toMatch(/fontSize:\s*(?:[1-9]|1[0-4])(?!\d)/);
    }
    expect(quick).toMatch(/import\s*\{\s*SessionLinkForm/);
    expect(quick).toMatch(/import\s*\{\s*SidebarSessionCombobox\s*\}/);
    expect(quick).toContain('SfDialog');
    expect(quick).toContain('min(860px, 88vh)');
    expect(quick).not.toMatch(/<form[\s>]/);
    expect(quick).not.toContain('sfal-panel');
    // 新样式只复用原有 .qs-* 类（基于 pf/sf 主题变量，不新增硬编码底/前景色）。
    expect(quick).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    const form = readFileSync('src/client/agent-link/SessionLinkForm.tsx', 'utf8');
    expect(form).not.toMatch(/font-size:\s*(?:[1-9]|1[0-4])px/);
    expect(form).not.toMatch(/fontSize:\s*(?:[1-9]|1[0-4])(?!\d)/);
    expect(panel).toContain('initialApp');
    expect(panel).toContain('modelStale');
    expect(api).toContain('LINK_QUICK_TARGET_OPTIONS');
    expect(api).toContain('ChatGPT · 包内 Codex');
    expect(api).toContain('linkInitialSelection');
    expect(api).toContain('linkTierGuidance');
  });

  it('渲染后的接续面板与快速新建弹窗内不存在嵌套 form，所有按钮 type=button，含 15px 以上的原生样式类', async () => {
    installFetch((call) => {
      if (call.path.endsWith('/agent-links/catalog')) return apiOk(catalogFor([entryFor('codex', { scope: null })]));
      if (call.path.endsWith('/agent-links/binding')) return apiOk({ binding: null });
      return undefined;
    });
    const quickCreateSession = vi.fn(async (_pid: string, input: any) => sessionResult('su-ext', 'host-ext', input));
    render(<QuickSessionDialog open onClose={() => {}} project={PROJECT as never} bots={BOTS as never}
      client={{ quickCreateSession, quickCreateProjectWithSession: vi.fn() } as never} />);
    fireEvent.change(screen.getByLabelText('创建后接续'), { target: { value: 'codex' } });
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '样式核查会话' } });
    fireEvent.change(screen.getByLabelText('初始任务'), { target: { value: '草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '一键建会话' }));
    await findPanelReady();
    const dialog = screen.getByRole('dialog');
    expect(dialog.querySelector('form')).toBeNull();
    for (const button of within(dialog).getAllByRole('button')) {
      expect(button.getAttribute('type')).toBe('button');
    }
    // 草稿区域可读且字号继承 .qs 的 15px；面板沿用 sfal-panel 原生样式域。
    expect(dialog.querySelector('.qs')?.className).toBe('qs');
    expect(dialog.querySelector('.sfal-panel')).toBeTruthy();
    expect(dialog.querySelector('.sf-dialog-foot')).toBeTruthy();
  });
});

async function findPanelReady(): Promise<void> {
  await screen.findByLabelText('智能体接续');
  await waitFor(() => expect(screen.getByText(/当前为本机本体/)).toBeTruthy());
}
