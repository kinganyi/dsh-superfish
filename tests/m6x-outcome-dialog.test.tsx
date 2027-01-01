// @vitest-environment jsdom
/**
 * m6 · 右侧栏「提出成果需求」统一内核专项测试（task-54 / p1-outcome-dialog@v1）。
 *
 * 只做定向单文件验证，只替换全局 HTTP 传输（真实 StageN1 客户端与真实 fetch 请求体），
 * 不触达正式环境、真实投递或真实数据：
 *  - 无项目提示 / 读取中提示 / 项目读取失败重试 / 真实四件套读取；
 *  - 创建请求体精确为 { name, spec, teamSessionUids }；
 *  - 首次回执全部已确认开跑：真实结果（带 initialReceipt）立即交回父层，父层 onSaved 关闭弹窗并刷新；
 *  - 首次回执投递失败：不关闭、不调用 onSaved、逐会话展示真实原因；重试只走 /ask 不重复建单；
 *    重试成功后点「完成」才回传最终真实结果；回执页直接关闭同样交回真实结果，不丢已建记录刷新；
 *    慢 /ask 在途时点完成/叉/Esc 都不得关闭或交回首次失败回执，响应落定后才按最终回执关闭；
 *  - 旧服务无 initialReceipt：如实标「投递结果未确认」，不谎报成功；/ask 重试后按最终状态回传；
 *  - 创建失败：弹窗不关、草稿保留、真实错误可见、按钮恢复，未创建成功绝不回传 onSaved；
 *  - 切项目：旧项目在途创建的迟到响应作废（不误报、不串到新项目）；已建未回传的记录在切走时如实回传；
 *  - 统一内核静态约束：复用 CommissionDialog（不再引用旧 RequirementForm）/ 单一创建入口 / 文案字号 ≥15px。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OutcomeRequestDialog, finalOutcomeOf } from '../src/client/sidebar-rail/OutcomeRequestDialog.tsx';
import type { CommissionReceiptModel } from '../src/client/commission/types.ts';
import type {
  N1AskPushInput, N1OutcomeCreateInput, N1OutcomeItem, N1ProjectDetail, N1PushReceipt, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const TS = '2026-12-31T00:00:00.000Z';

function project(id: string, name: string): N1ProjectDetail {
  return {
    id, name, description: '', rootPaths: [], archived: false, updatedAt: TS, sessionCount: 1,
    outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  };
}
const PROJECT1 = project('p1', '晴海项目');
const PROJECT2 = project('p2', '另一项目');

const DIRECTOR: N1SessionBinding = {
  sessionUid: 'author', hostSessionId: 'host-author', name: '剪辑间', status: 'idle',
  botId: 'bot-author', botName: '导演', roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员',
  streamId: null, streamName: null, locationGroup: 'local', deviceId: null,
  executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each', membershipId: null,
};

type OutcomeFixture = Partial<N1OutcomeItem> & { initialReceipt?: N1PushReceipt };
function outcome(overrides: OutcomeFixture = {}): N1OutcomeItem {
  const { initialReceipt, ...rest } = overrides;
  const base: N1OutcomeItem = {
    id: 'out-1', projectId: 'p1', name: '展会主视觉', spec: '高清主视觉与延展尺寸', status: 'pending',
    teamSessionUids: ['author'], versions: [], events: [], deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2,
    blockReason: null, progressNote: null, updatedAt: TS, ...rest,
  };
  return initialReceipt === undefined ? base : ({ ...base, initialReceipt } as N1OutcomeItem);
}

function receipt(
  perSession: N1PushReceipt['perSession'],
  overrides: Partial<N1PushReceipt> = {},
): N1PushReceipt {
  const count = (status: N1PushReceipt['perSession'][number]['status']) =>
    perSession.filter(entry => entry.status === status).length;
  return {
    requestedCount: perSession.length,
    confirmedRunningCount: count('running'),
    queuedUnconfirmedCount: count('queued_unconfirmed'),
    failedCount: count('failed'),
    perSession,
    honestSummary: '回执',
    ...overrides,
  };
}

const RUNNING_RECEIPT = receipt(
  [{ sessionUid: 'author', status: 'running', message: '会话已接收' }],
  { honestSummary: '已创建成果需求《展会主视觉》：1 个会话已确认开跑。' },
);
const FAILED_RECEIPT = receipt(
  [{ sessionUid: 'author', status: 'failed', message: '目标会话不可写' }],
  { honestSummary: '已创建成果需求《展会主视觉》：1 个会话投递失败。' },
);

interface Reply {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
}
const replyOk = (data: unknown): Reply => ({
  ok: true, status: 200, json: async () => ({ ok: true, data, error: null }),
});
const replyFail = (message: string, status = 500, code = 'INTERNAL'): Reply => ({
  ok: false, status, json: async () => ({ ok: false, data: null, error: { code, message } }),
});

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly body: unknown;
}

interface ApiOptions {
  readonly projects?: Record<string, N1ProjectDetail>;
  readonly sessions?: Record<string, N1SessionBinding[]>;
  readonly failProjectOnce?: boolean;
  readonly onCreate?: (projectId: string, body: N1OutcomeCreateInput, attempt: number) => Reply | Promise<Reply>;
  readonly onAsk?: (outcomeId: string, body: N1AskPushInput, attempt: number) => Reply | Promise<Reply>;
}

/** 真实 N1 HTTP 契约的传输层替身；只替换全局 fetch，其余全部走真实客户端与真实请求体。 */
function stubApi(options: ApiOptions = {}) {
  const projects = options.projects ?? { p1: PROJECT1 };
  const sessionsByProject = options.sessions ?? { p1: [DIRECTOR], p2: [DIRECTOR] };
  const calls: RecordedCall[] = [];
  let projectAttempts = 0;
  let createAttempts = 0;
  let askAttempts = 0;
  const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href
      : String((input as { url?: string } | null)?.url ?? input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = typeof init?.body === 'string' ? init.body : undefined;
    let body: unknown;
    if (raw) { try { body = JSON.parse(raw); } catch { body = raw; } }
    calls.push({ url, method, body });

    const projectGet = /^\/superfish\/api\/n1\/projects\/([^/]+)$/.exec(url);
    if (projectGet && method === 'GET') {
      projectAttempts += 1;
      if (options.failProjectOnce && projectAttempts === 1) return replyFail('项目读取暂时不可用', 500);
      const found = projects[decodeURIComponent(projectGet[1]!)];
      return found ? replyOk(found) : replyFail('项目不存在', 404, 'NOT_FOUND');
    }
    const sessionsGet = /^\/superfish\/api\/n1\/projects\/([^/]+)\/sessions$/.exec(url);
    if (sessionsGet && method === 'GET') {
      const found = projects[decodeURIComponent(sessionsGet[1]!)];
      return found ? replyOk(sessionsByProject[found.id] ?? [DIRECTOR]) : replyFail('项目不存在', 404, 'NOT_FOUND');
    }
    const settingsGet = /^\/superfish\/api\/n1\/projects\/([^/]+)\/settings$/.exec(url);
    if (settingsGet && method === 'GET') return replyOk({ managerSessionUid: null, maxNudgeRounds: 2 });
    const outcomesList = /^\/superfish\/api\/n1\/projects\/([^/]+)\/outcomes$/.exec(url);
    if (outcomesList && method === 'GET') return replyOk([]);
    if (outcomesList && method === 'POST') {
      createAttempts += 1;
      const pid = decodeURIComponent(outcomesList[1]!);
      if (options.onCreate) return await options.onCreate(pid, body as N1OutcomeCreateInput, createAttempts);
      return replyFail('未配置创建响应', 500);
    }
    const ask = /^\/superfish\/api\/n1\/outcomes\/([^/]+)\/ask$/.exec(url);
    if (ask && method === 'POST') {
      askAttempts += 1;
      const outcomeId = decodeURIComponent(ask[1]!);
      if (options.onAsk) return await options.onAsk(outcomeId, body as N1AskPushInput, askAttempts);
      return replyFail('未配置追问响应', 500);
    }
    // 加载小提示等无关只读请求：返回空成功，断言只过滤目标 URL。
    return replyOk([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock, calls,
    get createCount() { return createAttempts; },
    get askCount() { return askAttempts; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const callsTo = (calls: readonly RecordedCall[], url: string, method: string) =>
  calls.filter(call => call.url === url && call.method === method);

/** 与右栏 tabs-outcomes 的父层一致：onSaved 会立刻关闭本弹窗并刷新列表/按真实结果提示。 */
function Harness({ projectId, onSaved, onRefresh }: {
  projectId: string | null;
  onSaved: (result: N1OutcomeItem) => void;
  onRefresh?: () => void;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div>
      {open ? (
        <OutcomeRequestDialog
          projectId={projectId}
          onClose={() => setOpen(false)}
          onSaved={result => {
            setOpen(false);
            onSaved(result);
            onRefresh?.();
          }}
        />
      ) : <p data-testid="outcome-dialog-closed">已关闭</p>}
    </div>
  );
}

async function fillAndSubmit(dialog: HTMLElement, name = '展会主视觉', spec = '高清主视觉与延展尺寸') {
  const nameInput = await within(dialog).findByLabelText('成果名称');
  const specInput = within(dialog).getByLabelText('交付要求与验收约定');
  fireEvent.change(nameInput, { target: { value: name } });
  fireEvent.change(specInput, { target: { value: spec } });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /剪辑间/ }));
  fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
}

describe('OutcomeRequestDialog 装载与无项目', () => {
  it('未关联项目：只提示先关联项目，不发起任何请求', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();
    render(<OutcomeRequestDialog projectId={null} onClose={() => {}} onSaved={onSaved} />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('status').textContent).toContain('当前会话尚未关联项目');
    expect(within(dialog).queryByLabelText('成果名称')).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('读取项目期间显示加载提示（尚不占用 dialog），到达后由统一 CommissionDialog 接管', async () => {
    const gate = deferred<Reply>();
    const fetchMock = vi.fn(async (input: unknown, init?: { method?: string }) => {
      const url = String(input);
      if (url === '/superfish/api/n1/projects/p1' && (init?.method ?? 'GET') === 'GET') return gate.promise;
      if (url === '/superfish/api/n1/projects/p1/sessions') return replyOk([DIRECTOR]);
      if (url === '/superfish/api/n1/projects/p1/settings') return replyOk({ managerSessionUid: null, maxNudgeRounds: 2 });
      return replyOk([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<OutcomeRequestDialog projectId="p1" onClose={() => {}} onSaved={() => {}} />);
    expect(screen.getByTestId('outcome-request-loading')).toBeTruthy();
    expect(screen.getByText(/正在读取项目信息/)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () => { gate.resolve(replyOk(PROJECT1)); await gate.promise; });
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    expect(await within(dialog).findByLabelText('成果名称')).toBeTruthy();
    expect(screen.queryByTestId('outcome-request-loading')).toBeNull();
  });

  it('项目读取失败：角色为 alert 的错误 + 「重试」，重试成功后恢复统一表单', async () => {
    const api = stubApi({ failProjectOnce: true });
    render(<OutcomeRequestDialog projectId="p1" onClose={() => {}} onSaved={() => {}} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('项目信息加载失败');
    expect(alert.textContent).toContain('项目读取暂时不可用');
    expect(within(dialog).queryByLabelText('成果名称')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
    const nameInput = await screen.findByLabelText('成果名称', undefined, { timeout: 5000 });
    expect(nameInput).toBeTruthy();
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1', 'GET').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('OutcomeRequestDialog 真实客户端与成功语义', () => {
  it('真实四件套读取 + 创建请求体精确三字段；首投全部 running 时把真实带回执结果立即交回父层并关闭刷新', async () => {
    const created = outcome({ id: 'out-ok', name: '展会主视觉', initialReceipt: RUNNING_RECEIPT });
    const api = stubApi({ onCreate: () => replyOk(created) });
    const onSaved = vi.fn();
    const onRefresh = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} onRefresh={onRefresh} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const nameInput = await within(dialog).findByLabelText('成果名称');
    expect(nameInput.tagName).toBe('INPUT');
    expect(within(dialog).getByLabelText('交付要求与验收约定').tagName).toBe('TEXTAREA');
    for (const path of ['/superfish/api/n1/projects/p1', '/superfish/api/n1/projects/p1/sessions',
      '/superfish/api/n1/projects/p1/settings', '/superfish/api/n1/projects/p1/outcomes']) {
      expect(api.calls.some(call => call.url === path && call.method === 'GET')).toBe(true);
    }
    await fillAndSubmit(dialog);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const posts = callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.body).toEqual({
      name: '展会主视觉', spec: '高清主视觉与延展尺寸', teamSessionUids: ['author'],
    });
    const passed = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(passed.id).toBe('out-ok');
    expect(passed.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(passed.initialReceipt?.failedCount).toBe(0);
    expect(passed.initialReceipt?.perSession[0]).toEqual({ sessionUid: 'author', status: 'running', message: '会话已接收' });
    // 父层 onSaved 立即关闭弹窗（真实右栏行为）。
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('outcome-dialog-closed')).toBeTruthy();
    expect(api.askCount).toBe(0);
  });

  it('未选承接会话：只保存不投递，成功回传不带投递回执的记录', async () => {
    const created = outcome({ id: 'out-save-only', teamSessionUids: [] });
    const api = stubApi({ onCreate: () => replyOk(created) });
    const onSaved = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const nameInput = await within(dialog).findByLabelText('成果名称');
    fireEvent.change(nameInput, { target: { value: '只记录' } });
    fireEvent.change(within(dialog).getByLabelText('交付要求与验收约定'), { target: { value: '先不投递' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const posts = callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST');
    expect(posts[0]!.body).toEqual({ name: '只记录', spec: '先不投递', teamSessionUids: [] });
    expect((onSaved.mock.calls[0]![0] as N1OutcomeItem).initialReceipt).toBeUndefined();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.askCount).toBe(0);
  });
});

describe('OutcomeRequestDialog 失败回执与 /ask 重试', () => {
  it('首投失败：不关闭、不调用 onSaved，逐项显示失败原因；重试只走 /ask；成功后点「完成」回传最终真实结果', async () => {
    const failed = outcome({ id: 'out-fail', initialReceipt: FAILED_RECEIPT });
    const runningReceipt = receipt(
      [{ sessionUid: 'author', status: 'running', message: '重试后已接收' }],
      { honestSummary: '已创建成果需求《展会主视觉》：1 个会话已确认开跑。' },
    );
    const api = stubApi({
      onCreate: () => replyOk(failed),
      onAsk: (_outcomeId, _body, attempt) => {
        if (attempt === 1) return replyOk({ outcome: { ...failed, initialReceipt: undefined }, receipt: runningReceipt });
        return replyFail('不应再次重试', 500);
      },
    });
    const onSaved = vi.fn();
    const onRefresh = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} onRefresh={onRefresh} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);

    await within(dialog).findByText('需求已保存，1 个会话投递失败');
    expect(onSaved).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    const receiptEl = document.querySelector('[data-testid="commission-receipt"]') as HTMLElement;
    expect(receiptEl.getAttribute('data-kind')).toBe('failed');
    expect(receiptEl.getAttribute('data-tone')).toBe('danger');
    expect(receiptEl.textContent).toContain('导演 · 剪辑间');
    expect(receiptEl.textContent).toContain('投递失败');
    expect(receiptEl.textContent).toContain('目标会话不可写');
    expect(receiptEl.textContent).not.toContain('已确认开跑');

    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    await within(dialog).findByText('需求已保存，1 个会话已确认开跑');
    const asks = callsTo(api.calls, '/superfish/api/n1/outcomes/out-fail/ask', 'POST');
    expect(asks).toHaveLength(1);
    expect(asks[0]!.body).toEqual({
      text: '请查收并按要求完成成果需求《展会主视觉》：本次只重新投递原需求，不新增或修改需求，请按原成果要求完成并交付。',
      targetSessionUids: ['author'],
      isRevision: false,
      intent: 'redelivery',
    });
    // 重试只走 /ask：绝不第二次建单。
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
    expect(api.createCount).toBe(1);
    expect(api.askCount).toBe(1);
    // 重试结果出来后仍需用户「完成」，此时还未把最终结果交回父层。
    expect(onSaved).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="commission-receipt"]')!.getAttribute('data-kind')).toBe('running');

    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const final = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(final.id).toBe('out-fail');
    expect(final.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(final.initialReceipt?.queuedUnconfirmedCount).toBe(0);
    expect(final.initialReceipt?.failedCount).toBe(0);
    expect(final.initialReceipt?.requestedCount).toBe(1);
    expect(final.initialReceipt?.perSession).toEqual([
      { sessionUid: 'author', status: 'running', message: '重试后已接收' },
    ]);
    expect(final.initialReceipt?.honestSummary).toContain('均已确认开跑');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
  });

  it('部分失败（1 个已开跑 + 1 个失败）：只重试失败会话，最终按逐会话真实状态汇总回传', async () => {
    const PRODUCER: N1SessionBinding = {
      ...DIRECTOR, sessionUid: 'pm', hostSessionId: 'host-pm', name: '统筹间', botId: 'bot-pm', botName: '制片',
      roleKey: 'pm', roleLabel: '项目经理', roleTitle: '项目经理',
    };
    const partialReceipt: N1PushReceipt = receipt([
      { sessionUid: 'author', status: 'failed', message: '目标会话不可写' },
      { sessionUid: 'pm', status: 'running', message: '生产会话已接收' },
    ], { honestSummary: '已创建成果需求《展会主视觉》：1 个已确认开跑，1 个投递失败。' });
    const failed = outcome({ id: 'out-partial', teamSessionUids: ['author', 'pm'], initialReceipt: partialReceipt });
    const retryReceipt = receipt(
      [{ sessionUid: 'author', status: 'running', message: '重试后已接收' }],
      { honestSummary: '本次重试：1 个会话已确认开跑。' },
    );
    const api = stubApi({
      sessions: { p1: [DIRECTOR, PRODUCER] },
      onCreate: () => replyOk(failed),
      onAsk: () => replyOk({ outcome: failed, receipt: retryReceipt }),
    });
    const onSaved = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const nameInput = await within(dialog).findByLabelText('成果名称');
    fireEvent.change(nameInput, { target: { value: '展会主视觉' } });
    fireEvent.change(within(dialog).getByLabelText('交付要求与验收约定'), { target: { value: '高清主视觉与延展尺寸' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /剪辑间/ }));
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /统筹间/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));

    await within(dialog).findByText('需求已保存，1 个会话投递失败');
    const receiptEl = document.querySelector('[data-testid="commission-receipt"]') as HTMLElement;
    expect(receiptEl.getAttribute('data-kind')).toBe('partial-failure');
    expect(receiptEl.textContent).toContain('导演 · 剪辑间');
    expect(receiptEl.textContent).toContain('目标会话不可写');
    expect(receiptEl.textContent).toContain('制片 · 统筹间');
    expect(receiptEl.textContent).toContain('已确认开跑');
    expect(receiptEl.textContent).toContain('生产会话已接收');
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    await within(dialog).findByText('需求已保存，2 个会话已确认开跑');
    // 只重试失败的那个会话，已确认开跑的会话不重复打扰。
    const asks = callsTo(api.calls, '/superfish/api/n1/outcomes/out-partial/ask', 'POST');
    expect(asks).toHaveLength(1);
    expect((asks[0]!.body as N1AskPushInput).targetSessionUids).toEqual(['author']);
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);

    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const final = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(final.initialReceipt?.requestedCount).toBe(2);
    expect(final.initialReceipt?.confirmedRunningCount).toBe(2);
    expect(final.initialReceipt?.failedCount).toBe(0);
    expect(final.initialReceipt?.perSession).toEqual([
      { sessionUid: 'author', status: 'running', message: '重试后已接收' },
      { sessionUid: 'pm', status: 'running', message: '生产会话已接收' },
    ]);
  });

  it('慢 /ask 在途：点完成/叉/Esc 都不交回 onSaved、不关闭；响应落定 running 后才按最终回执交回并关闭', async () => {
    const failed = outcome({ id: 'out-slow', initialReceipt: FAILED_RECEIPT });
    const gate = deferred<Reply>();
    const runningReceipt = receipt(
      [{ sessionUid: 'author', status: 'running', message: '重试后已接收' }],
      { honestSummary: '已创建成果需求《展会主视觉》：1 个会话已确认开跑。' },
    );
    const api = stubApi({
      onCreate: () => replyOk(failed),
      onAsk: () => gate.promise,
    });
    const onSaved = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);
    await within(dialog).findByText('需求已保存，1 个会话投递失败');
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(api.askCount).toBe(1));
    // /ask 尚未返回：完成禁用；立即点完成 / 叉 / Esc 都不得关闭或把首次失败回执交回父层。
    const finish = within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement;
    expect(finish.disabled).toBe(true);
    fireEvent.click(finish);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="commission-receipt"]')!.getAttribute('data-kind')).toBe('failed');
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);

    // 响应落定：合并为最终 running，此刻才允许「完成」并按最终回执交回 onSaved。
    await act(async () => {
      gate.resolve(replyOk({ outcome: { ...failed, initialReceipt: undefined }, receipt: runningReceipt }));
      await gate.promise;
    });
    await within(dialog).findByText('需求已保存，1 个会话已确认开跑');
    expect(onSaved).not.toHaveBeenCalled();
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const final = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(final.id).toBe('out-slow');
    expect(final.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(final.initialReceipt?.failedCount).toBe(0);
    expect(final.initialReceipt?.perSession).toEqual([
      { sessionUid: 'author', status: 'running', message: '重试后已接收' },
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
    expect(api.askCount).toBe(1);
  });

  it('失败回执页直接关闭（右上角 ×）：仍把已建记录与真实失败回执交回父层并刷新，不丢记录', async () => {
    const failed = outcome({ id: 'out-close', initialReceipt: FAILED_RECEIPT });
    const api = stubApi({ onCreate: () => replyOk(failed) });
    const onSaved = vi.fn();
    const onRefresh = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} onRefresh={onRefresh} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);
    await within(dialog).findByText('需求已保存，1 个会话投递失败');
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const passed = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(passed.id).toBe('out-close');
    expect(passed.initialReceipt?.failedCount).toBe(1);
    expect(passed.initialReceipt?.perSession[0]).toEqual({ sessionUid: 'author', status: 'failed', message: '目标会话不可写' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.askCount).toBe(0);
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
  });

  it('旧服务无 initialReceipt：如实标「投递结果未确认」，可 /ask 重试；成功后回传最终回执', async () => {
    const legacy = outcome({ id: 'out-legacy' });
    const runningReceipt = receipt(
      [{ sessionUid: 'author', status: 'running', message: '重试后已接收' }],
      { honestSummary: '已创建成果需求《展会主视觉》：1 个会话已确认开跑。' },
    );
    const api = stubApi({
      onCreate: () => replyOk(legacy),
      onAsk: () => replyOk({ outcome: legacy, receipt: runningReceipt }),
    });
    const onSaved = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);

    await within(dialog).findByText('需求已保存，投递结果未确认');
    expect(within(dialog).getByText(/不能视为投递成功/)).toBeTruthy();
    expect(onSaved).not.toHaveBeenCalled();
    const receiptEl = document.querySelector('[data-testid="commission-receipt"]') as HTMLElement;
    expect(receiptEl.getAttribute('data-kind')).toBe('unconfirmed');
    expect(receiptEl.textContent).toContain('未确认');
    expect(receiptEl.textContent).toContain('当前服务未返回该会话的投递结果');
    expect(receiptEl.textContent).not.toContain('已确认开跑');

    fireEvent.click(within(dialog).getByRole('button', { name: '重新推送并获取回执' }));
    await within(dialog).findByText('需求已保存，1 个会话已确认开跑');
    expect(callsTo(api.calls, '/superfish/api/n1/outcomes/out-legacy/ask', 'POST')).toHaveLength(1);
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
    expect(onSaved).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const final = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(final.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(final.initialReceipt?.failedCount).toBe(0);
    expect(final.initialReceipt?.perSession[0]?.status).toBe('running');
  });

  it('重试 /ask 本身失败：保留失败回执并显示真实错误，仍可再次重试且绝不建新单', async () => {
    const failed = outcome({ id: 'out-retry-fail', initialReceipt: FAILED_RECEIPT });
    const api = stubApi({
      onCreate: () => replyOk(failed),
      onAsk: () => replyFail('追问通道暂时不可用', 503, 'UNAVAILABLE'),
    });
    const onSaved = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);
    await within(dialog).findByText('需求已保存，1 个会话投递失败');

    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('追问通道暂时不可用');
    // 旧回执不被冲掉，仍显示失败原因与原重试入口。
    expect(document.querySelector('[data-testid="commission-receipt"]')!.getAttribute('data-kind')).toBe('failed');
    expect(within(dialog).getByText('需求已保存，1 个会话投递失败')).toBeTruthy();
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '重试失败会话' }) as HTMLButtonElement).disabled).toBe(false));
    expect(onSaved).not.toHaveBeenCalled();
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
    expect(api.askCount).toBe(1);
    // 再点一次仍只走 /ask。
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(api.askCount).toBe(2));
    expect(api.createCount).toBe(1);
  });

  it('纯函数 finalOutcomeOf：未重试原样交回；重试且全部明确时汇总；仍有未确认时不伪造回执', () => {
    const created = outcome({ id: 'out-pure', initialReceipt: FAILED_RECEIPT });
    const model: CommissionReceiptModel = {
      kind: 'running', tone: 'ok', projectId: 'p1', outcomeId: 'out-pure', outcomeName: '展会主视觉',
      title: '需求已保存，1 个会话已确认开跑', summary: '已创建成果需求《展会主视觉》，所选会话均已确认开跑。',
      lines: [{ sessionUid: 'author', label: '导演 · 剪辑间', status: 'running', statusLabel: '已确认开跑', message: '重试后已接收' }],
      retrySessionUids: [], retryLabel: null, retryHint: null,
    };
    // 未重试：同一对象原样返回（initialReceipt 只来自服务端）。
    expect(finalOutcomeOf(created, model, false)).toBe(created);
    const derived = finalOutcomeOf(created, model, true) as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(derived.initialReceipt).toEqual({
      requestedCount: 1, confirmedRunningCount: 1, queuedUnconfirmedCount: 0, failedCount: 0,
      perSession: [{ sessionUid: 'author', status: 'running', message: '重试后已接收' }],
      honestSummary: model.summary,
    });
    const unknownModel: CommissionReceiptModel = {
      ...model, kind: 'unconfirmed', tone: 'warn', title: '需求已保存，投递结果未确认',
      lines: [{ sessionUid: 'author', label: '导演 · 剪辑间', status: 'unknown', statusLabel: '未确认', message: '未返回回执' }],
    };
    const stripped = finalOutcomeOf(created, unknownModel, true) as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(stripped.initialReceipt).toBeUndefined();
    expect(stripped.id).toBe('out-pure');
  });
});

describe('OutcomeRequestDialog 创建失败与切项目保护', () => {
  it('创建失败：报错不关窗、草稿保留、不刷新不回调；再次提交成功才回传（两次同请求体）', async () => {
    const created = outcome({ id: 'out-second', initialReceipt: RUNNING_RECEIPT });
    const api = stubApi({
      onCreate: (_pid, _body, attempt) => attempt === 1
        ? replyFail('没有创建成果需求的权限', 403, 'FORBIDDEN')
        : replyOk(created),
    });
    const onSaved = vi.fn();
    const onRefresh = vi.fn();
    render(<Harness projectId="p1" onSaved={onSaved} onRefresh={onRefresh} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog, '展会主视觉', '高清主视觉与延展尺寸');

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('没有创建成果需求的权限');
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((within(dialog).getByLabelText('成果名称') as HTMLInputElement).value).toBe('展会主视觉');
    expect((within(dialog).getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('高清主视觉与延展尺寸');
    expect((within(dialog).getByRole('checkbox', { name: /剪辑间/ }) as HTMLInputElement).checked).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
    expect(onRefresh).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="commission-receipt"]')).toBeNull();
    const submit = within(dialog).getByRole('button', { name: '创建需求' }) as HTMLButtonElement;
    await waitFor(() => expect(submit.disabled).toBe(false));

    fireEvent.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const posts = callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toEqual(posts[1]!.body);
    expect(posts[0]!.body).toEqual({ name: '展会主视觉', spec: '高清主视觉与延展尺寸', teamSessionUids: ['author'] });
    expect(api.askCount).toBe(0);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('切项目迟到保护：旧项目在途创建响应到达后不回调 onSaved、不显示旧回执，新项目表单重置', async () => {
    const gate = deferred<Reply>();
    const late = outcome({ id: 'out-late', projectId: 'p1', initialReceipt: FAILED_RECEIPT });
    const api = stubApi({
      projects: { p1: PROJECT1, p2: PROJECT2 },
      onCreate: () => gate.promise,
    });
    const onSaved = vi.fn();
    const view = render(<OutcomeRequestDialog projectId="p1" onClose={() => {}} onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);

    // 创建尚未返回时切到另一个项目：旧页面的在途请求属于旧项目，必须作废。
    view.rerender(<OutcomeRequestDialog projectId="p2" onClose={() => {}} onSaved={onSaved} />);
    const dialog2 = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const nameInput2 = await within(dialog2).findByLabelText('成果名称', undefined, { timeout: 5000 });
    expect((nameInput2 as HTMLInputElement).value).toBe('');
    expect(within(dialog2).queryByText('需求已保存，1 个会话投递失败')).toBeNull();

    await act(async () => { gate.resolve(replyOk(late)); await gate.promise; });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onSaved).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="commission-receipt"]')).toBeNull();
    expect(screen.queryByText(/需求已保存/)).toBeNull();
    expect(api.askCount).toBe(0);
    // 新项目表单仍在，未被旧项目的迟到结果污染。
    expect((screen.getByLabelText('成果名称') as HTMLInputElement).value).toBe('');
    expect(api.calls.filter(call => call.url === '/superfish/api/n1/projects/p2' && call.method === 'GET').length).toBe(1);
    expect(callsTo(api.calls, '/superfish/api/n1/projects/p1/outcomes', 'POST')).toHaveLength(1);
  });

  it('已建记录在回执页因切项目离开：离开前把真实结果交回父层，刷新不丢；新项目表单干净', async () => {
    const failed = outcome({ id: 'out-switch', initialReceipt: FAILED_RECEIPT });
    stubApi({ projects: { p1: PROJECT1, p2: PROJECT2 }, onCreate: () => replyOk(failed) });
    const onSaved = vi.fn();
    const view = render(<OutcomeRequestDialog projectId="p1" onClose={() => {}} onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    await fillAndSubmit(dialog);
    await within(dialog).findByText('需求已保存，1 个会话投递失败');
    expect(onSaved).not.toHaveBeenCalled();

    view.rerender(<OutcomeRequestDialog projectId="p2" onClose={() => {}} onSaved={onSaved} />);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const passed = onSaved.mock.calls[0]![0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(passed.id).toBe('out-switch');
    expect(passed.initialReceipt?.failedCount).toBe(1);
    const dialog2 = await screen.findByRole('dialog', undefined, { timeout: 5000 });
    const nameInput2 = await within(dialog2).findByLabelText('成果名称', undefined, { timeout: 5000 });
    expect((nameInput2 as HTMLInputElement).value).toBe('');
    expect(document.querySelector('[data-testid="commission-receipt"]')).toBeNull();
    // 卸载后不重复回传。
    view.unmount();
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

describe('OutcomeRequestDialog 静态约束', () => {
  const source = readFileSync(join(process.cwd(), 'src/client/sidebar-rail/OutcomeRequestDialog.tsx'), 'utf8');

  it('复用 commission/CommissionDialog 统一内核，不再引用旧 RequirementForm，也不叠第二层 SfDialog', () => {
    expect(source).toContain("import { CommissionDialog } from '../commission/CommissionDialog.tsx';");
    expect(source).not.toContain("stage-n1/project-follow/overview.tsx");
    expect(source).not.toMatch(/import\s*\{[^}]*RequirementForm/);
    // 只有一个创建入口（adapter.createOutcome）与一个重试入口（adapter.pushOutcomeAsk）。
    expect((source.match(/client\.createOutcome\(/g) ?? []).length).toBe(1);
    expect((source.match(/client\.pushOutcomeAsk\(/g) ?? []).length).toBe(1);
    // 回执/重试逻辑只来自统一内核，不在弹窗里自造。
    expect(source).toContain("from '../commission/receipt.ts'");
    // 所有渲染分支最多只出现一个 SfDialog（统一内核自身或装载/无项目/失败提示），不把 CommissionDialog 包在 SfDialog 内。
    expect((source.match(/<CommissionDialog/g) ?? []).length).toBe(1);
    expect((source.match(/<SfDialog/g) ?? []).length).toBe(1);
  });

  it('弹窗自有内联字号均 ≥15px，失败重试文案不出现二次建单', () => {
    const sizes = [...source.matchAll(/fontSize:\s*(\d+)/g)].map(match => Number.parseInt(match[1]!, 10));
    expect(sizes.length).toBeGreaterThan(0);
    for (const size of sizes) expect(size).toBeGreaterThanOrEqual(15);
    expect(source).toContain('重试只走');
    expect(source).not.toContain('lastIndexOf');
  });
});
