// @vitest-environment jsdom
/**
 * m6 · 统一成果需求内核专项测试（task-18 / p1-demand@v1）。
 *
 * 只做定向单文件验证，不触达正式环境/真实发送：
 *  - 纯逻辑：字段合成、画幅默认不限定、参考折叠不泄漏、解绑/归档会话显式告警；
 *  - 回执模型：无收件人、running、queued、partial-failure、failed、旧服无回执、迟到/重试/编辑；
 *  - CommissionDialog：提交中关闭被阻止、回执页叉/Escape 清草稿、切项目作废在途响应、失败保留草稿；
 *  - 统一回执面板：显式重试只走 /ask（不新建记录）、回执对象/项目绑定、失败保留旧回执并显示错误；
 *  - RequirementForm：原签名与字段兼容、创建透传 initialReceipt、编辑只 PATCH 不投递、内联绑定；
 *  - Overview 集成：旧服无回执不假成功、不自动重试、重试后更新、切项目回执消失；
 *  - 右侧栏 OutcomeRequestDialog：真实拿到带 initialReceipt 的创建结果；
 *  - 样式静态检查：字号 ≥15px 且只消费 --sf-* token。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CommissionDialog, CommissionFields, buildCommissionInput, createCommissionDraft, deriveOutcomeName,
  describeEditReceipt, describeInitialReceipt, describeRetryReceipt, draftFromOutcome, initialReceiptOf, resolveCommissionTeam,
  validateCommissionDraft,
} from '../src/client/commission/index.ts';
import type { CommissionAdapter, CommissionDraft, CommissionReceiptModel } from '../src/client/commission/index.ts';
import type { CommissionFinalResult } from '../src/client/commission/CommissionDialog.tsx';
import { RequirementForm } from '../src/client/stage-n1/project-follow/overview.tsx';
import type { Workspace } from '../src/client/stage-n1/project-follow/common.tsx';
import ProjectFollowPage from '../src/client/stage-n1/project-follow/index.tsx';
import { OutcomeRequestDialog } from '../src/client/sidebar-rail/OutcomeRequestDialog.tsx';
import type {
  N1AskPushInput, N1BotOption, N1CandidateSession, N1DeviceGroup, N1OutcomeCreateInput, N1OutcomeItem,
  N1OutcomeVersion, N1ProjectDetail, N1PushReceipt, N1SessionBinding, StageN1ProjectApiClient,
} from '../src/shared/stage-n1-contracts.ts';

const now = '2026-01-02T12:30:00Z';

function session(id: string, overrides: Partial<N1SessionBinding> = {}): N1SessionBinding {
  return {
    sessionUid: id, hostSessionId: `host-${id}`, name: `${id}会话`, status: 'idle', botId: `bot-${id}`, botName: `伙伴${id}`,
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '默认模型', shareRule: 'confirm_each',
    membershipId: null, ...overrides,
  };
}
const pm = session('pm', { name: '统筹间', botName: '制片', roleKey: 'pm', roleLabel: '项目经理', roleTitle: '项目经理' });
const director = session('author', { name: '剪辑间', botName: '导演' });
const archived = session('old', { name: '旧会话', botName: '离场', status: 'archived' });
const SESSIONS = [director, pm, archived];

function project(id: string, name: string): N1ProjectDetail {
  return {
    id, name, description: '', rootPaths: [], archived: false, updatedAt: now, sessionCount: 2,
    outcomeCounts: { review: 0, pending: 0, running: 0, blocked: 0, done: 0 }, goalContent: '', goalVersion: 1,
  };
}
function version(id: string): N1OutcomeVersion {
  return {
    id, groupId: id, versionLabel: '第1版', title: `交付 ${id}`, summary: '', createdAt: now,
    bySessionUid: 'author', byBotName: '导演', byHostSessionId: 'host-author', kind: 'text', uri: `内容 ${id}`,
  };
}
type OutcomeFixture = Partial<N1OutcomeItem> & { initialReceipt?: N1PushReceipt };
function outcome(overrides: OutcomeFixture = {}): N1OutcomeItem {
  const { initialReceipt, ...rest } = overrides;
  const base: N1OutcomeItem = {
    id: 'out-1', projectId: 'p1', name: '开场短片', spec: '一支 30 秒开场短片', status: 'pending',
    teamSessionUids: ['author'], versions: [], events: [], deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2,
    blockReason: null, progressNote: null, updatedAt: now, ...rest,
  };
  return initialReceipt === undefined ? base : ({ ...base, initialReceipt } as N1OutcomeItem);
}
function receipt(
  perSession: N1PushReceipt['perSession'],
  overrides: Partial<N1PushReceipt> = {},
): N1PushReceipt {
  const count = (status: N1PushReceipt['perSession'][number]['status']) => perSession.filter(x => x.status === status).length;
  return {
    requestedCount: perSession.length, confirmedRunningCount: count('running'),
    queuedUnconfirmedCount: count('queued_unconfirmed'), failedCount: count('failed'),
    perSession, honestSummary: '回执', ...overrides,
  };
}

function makeClient(options: {
  outcomes?: N1OutcomeItem[];
  outcomesByProject?: Record<string, N1OutcomeItem[]>;
  sessions?: N1SessionBinding[];
  createOutcome?: StageN1ProjectApiClient['createOutcome'];
  pushOutcomeAsk?: StageN1ProjectApiClient['pushOutcomeAsk'];
  bindResult?: N1SessionBinding[];
  candidates?: N1CandidateSession[];
} = {}) {
  const p1 = project('p1', '晴海项目');
  const p2 = project('p2', '另一项目');
  let sessions = options.sessions ?? [pm, director];
  const baseOutcomes = options.outcomes ?? [];
  const bound = options.bindResult ?? [];
  const client: StageN1ProjectApiClient = {
    listProjects: vi.fn(async () => [p1, p2]),
    getProject: vi.fn(async id => id === 'p2' ? p2 : p1),
    renameProject: vi.fn(async (_id, name) => ({ ...p1, name })),
    archiveProject: vi.fn(async () => {}),
    deleteProject: vi.fn(async () => {}),
    createProject: vi.fn(async input => project('new', input.name)),
    saveProjectGoal: vi.fn(async () => ({ version: 1 })),
    listProjectResources: vi.fn(async () => []),
    getExecutorCatalog: vi.fn(async () => [] as N1DeviceGroup[]),
    listBots: vi.fn(async () => [] as N1BotOption[]),
    listProjectSessions: vi.fn(async () => sessions),
    listCandidateSessions: vi.fn(async () => options.candidates ?? []),
    bindProjectSessions: vi.fn(async (_pid, input) => {
      const picked = bound.filter(item => input.hostSessionIds.includes(item.hostSessionId ?? ''));
      sessions = [...sessions.filter(item => !picked.some(b => b.hostSessionId === item.hostSessionId)), ...picked];
      return picked;
    }),
    updateProjectSession: vi.fn(async (_pid, uid, patch) => ({ ...(sessions.find(s => s.sessionUid === uid) ?? pm), ...patch })),
    unbindProjectSession: vi.fn(async () => {}),
    getProjectSettings: vi.fn(async () => ({ managerSessionUid: null, maxNudgeRounds: 2 })),
    saveProjectSettings: vi.fn(async (_pid, input) => input),
    listOutcomes: vi.fn(async (pid: string) => options.outcomesByProject?.[pid] ?? (pid === 'p1' ? baseOutcomes : [])),
    createOutcome: options.createOutcome ?? vi.fn(async (_pid: string, input: N1OutcomeCreateInput) => outcome({
      id: 'out-new', projectId: _pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids, versions: [],
    })),
    updateOutcomeRequirement: vi.fn(async (oid: string, input: N1OutcomeCreateInput) => ({
      ...outcome({ id: oid }), ...input,
    })),
    pushOutcomeAsk: options.pushOutcomeAsk ?? vi.fn(async (oid: string): Promise<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }> => ({
      outcome: outcome({ id: oid }), receipt: receipt([]),
    })),
    acceptOutcomeVersion: vi.fn(async () => outcome()),
    intakeOutcomeVersion: vi.fn(async () => outcome()),
    organizeOutcomeGroups: vi.fn(async () => outcome()),
  };
  return client;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

type CommissionAdapterMock = CommissionAdapter & {
  createOutcome: ReturnType<typeof vi.fn>;
  pushOutcomeAsk: ReturnType<typeof vi.fn>;
};
function adapter(overrides: Partial<CommissionAdapter> = {}): CommissionAdapterMock {
  return {
    createOutcome: vi.fn(async (pid: string, input: N1OutcomeCreateInput) => outcome({
      id: 'out-new', projectId: pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
    })),
    pushOutcomeAsk: vi.fn(async (oid: string, _input: N1AskPushInput) => ({
      outcome: outcome({ id: oid }), receipt: receipt([]),
    })),
    ...overrides,
  } as CommissionAdapterMock;
}

function DialogHarness(props: {
  adapter: CommissionAdapter;
  sessions?: N1SessionBinding[];
  projectId?: string;
  onSaved?: (item: N1OutcomeItem) => void;
  onDone?: (final: CommissionFinalResult | null) => void;
  onClose?: () => void;
  clearOnDone?: boolean;
}) {
  const { adapter: transport, sessions = [pm, director], projectId = 'p1', onSaved, onDone, onClose } = props;
  const [draft, setDraft] = useState<CommissionDraft>(() => createCommissionDraft());
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>重开需求</button>
      <CommissionDialog
        open={open}
        projectId={projectId}
        projectName="晴海项目"
        draft={draft}
        onDraftChange={setDraft}
        sessions={sessions}
        adapter={transport}
        onSaved={onSaved}
        onDone={props.clearOnDone === false ? undefined : (final) => { setDraft(createCommissionDraft()); onDone?.(final); }}
        onClose={() => { setOpen(false); onClose?.(); }}
      />
      <output data-testid="draft-out">{JSON.stringify(draft)}</output>
    </>
  );
}

const fillIn = (scope: HTMLElement, label: string | RegExp, value: string) => {
  fireEvent.change(within(scope).getByLabelText(label), { target: { value } });
};
const checkIn = (scope: HTMLElement, name: RegExp) => {
  fireEvent.click(within(scope).getByRole('checkbox', { name }));
};

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('统一字段纯逻辑', () => {
  it('画幅/参考按需写入 spec，默认不限定；只提交后端三字段，会话去重', () => {
    const plain = buildCommissionInput(createCommissionDraft({
      name: ' 周报 ', spec: ' 写一份周报 ', teamSessionUids: ['author', 'pm', 'author'],
    }), SESSIONS);
    expect(plain).toEqual({ name: '周报', spec: '写一份周报', teamSessionUids: ['author', 'pm'] });

    const rich = buildCommissionInput(createCommissionDraft({
      name: '海报', spec: '做一张海报', teamSessionUids: ['author'], ratio: '9:16', refNote: '深蓝底，大字标题', refOpen: true,
    }), SESSIONS);
    expect(rich.spec).toBe('做一张海报\n参考说明：深蓝底，大字标题\n画幅参考：竖画幅 9:16');

    const collapsed = buildCommissionInput(createCommissionDraft({
      name: '海报', spec: '做一张海报', teamSessionUids: ['author'], ratio: '16:9', refNote: '不应出现', refOpen: false,
    }), SESSIONS);
    expect(collapsed.spec).toBe('做一张海报\n画幅参考：横画幅 16:9');
    expect(collapsed.spec).not.toContain('不应出现');

    const none = buildCommissionInput(createCommissionDraft({ name: '方案', spec: '写方案', teamSessionUids: ['author'] }), SESSIONS);
    expect(none.spec).not.toContain('画幅参考');
  });

  it('解绑/归档的已选会话不静默提交，显式列为缺失或不可用', () => {
    const res = resolveCommissionTeam(['author', 'gone', 'old'], [pm, director, archived]);
    expect(res).toEqual({ selected: ['author'], missing: ['gone'], unavailable: ['old'] });
    expect(buildCommissionInput(createCommissionDraft({ name: 'x', spec: 'y', teamSessionUids: ['gone'] }), [pm, director]))
      .toEqual({ name: 'x', spec: 'y', teamSessionUids: [] });
  });

  it('名称与说明都必填，前端阻止空提交；deriveOutcomeName 兼容旧现场', () => {
    const invalid = validateCommissionDraft({ name: ' ', spec: '' });
    expect(invalid.ok).toBe(false);
    expect(invalid.errors.name).toContain('成果名称');
    expect(invalid.errors.spec).toContain('交付要求');
    expect(validateCommissionDraft({ name: 'x', spec: 'y' }).ok).toBe(true);
    expect(deriveOutcomeName('「做一张定档海报」\n深蓝底')).toBe('做一张定档海报');
    expect(deriveOutcomeName('   ')).toBe('新的成果需求');
  });
});

describe('统一回执模型（真实 initialReceipt，不猜事件文本）', () => {
  it('无收件人：仅保存未投递、中性色、不重试；编辑只保存不投递', () => {
    const m = describeInitialReceipt(outcome({ initialReceipt: receipt([]) }), [], SESSIONS);
    expect(m.kind).toBe('not-delivered');
    expect(m.tone).toBe('neutral');
    expect(m.title).toContain('未投递');
    expect(m.summary).toContain('未投递');
    expect(m.lines).toEqual([]);
    expect(m.retrySessionUids).toEqual([]);
    expect(m.projectId).toBe('p1');
    expect(m.outcomeId).toBe('out-1');

    const edit = describeEditReceipt(outcome());
    expect(edit.kind).toBe('edit-saved');
    expect(edit.tone).toBe('neutral');
    expect(edit.retrySessionUids).toEqual([]);
    expect(edit.summary).toContain('不会重新投递');
    expect(edit.summary).not.toContain('已确认开跑');
  });

  it('running 才 ok/已确认开跑；queued 为 warn，文案不得出现「已确认开跑」', () => {
    const running = describeInitialReceipt(outcome({
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'running', message: '已确认开跑' },
      ]),
    }), ['author', 'pm'], SESSIONS);
    expect(running.kind).toBe('running');
    expect(running.tone).toBe('ok');
    expect(running.title).toContain('已确认开跑');
    expect(running.lines.map(l => l.label)).toEqual(['导演 · 剪辑间', '制片 · 统筹间']);
    expect(running.lines.every(l => l.statusLabel === '已确认开跑')).toBe(true);
    expect(running.retrySessionUids).toEqual([]);

    const queued = describeInitialReceipt(outcome({
      initialReceipt: receipt([{ sessionUid: 'author', status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' }]),
    }), ['author'], SESSIONS);
    expect(queued.kind).toBe('queued');
    expect(queued.tone).toBe('warn');
    expect(queued.title).not.toContain('已确认开跑');
    expect(queued.summary).not.toContain('已确认开跑');
    expect(queued.title).toContain('已入队');
    expect(queued.lines[0]?.statusLabel).toBe('已入队，暂未确认开跑');
    expect(queued.retrySessionUids).toEqual([]);
    expect(queued.retryLabel).toBeNull();
  });

  it('部分失败逐项展示失败原因、只重试失败会话；全部失败不是成功', () => {
    const partial = describeInitialReceipt(outcome({
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
      ]),
    }), ['author', 'pm'], SESSIONS);
    expect(partial.kind).toBe('partial-failure');
    expect(partial.tone).toBe('danger');
    expect(partial.lines.find(l => l.sessionUid === 'pm')?.message).toBe('会话已归档或不可用，未投递');
    expect(partial.retrySessionUids).toEqual(['pm']);
    expect(partial.retryLabel).toBe('重试失败会话');
    expect(partial.summary).toContain('1 个已确认开跑');
    expect(partial.summary).toContain('1 个投递失败');

    const allFail = describeInitialReceipt(outcome({
      initialReceipt: receipt([{ sessionUid: 'pm', status: 'failed', message: '执行桥未就绪' }]),
    }), ['pm'], SESSIONS);
    expect(allFail.kind).toBe('failed');
    expect(allFail.tone).toBe('danger');
    expect(allFail.retrySessionUids).toEqual(['pm']);
    expect(allFail.summary).not.toContain('已确认开跑');
  });

  it('旧服务无回执 / 回执字段不合法 / 回执漏会话：记录已保存但投递未确认，绝不假成功', () => {
    const old = describeInitialReceipt(outcome(), ['author', 'pm'], SESSIONS);
    expect(old.kind).toBe('unconfirmed');
    expect(old.tone).toBe('warn');
    expect(old.summary).toContain('当前服务未返回投递回执');
    expect(old.summary).not.toContain('均已确认开跑');
    expect(old.lines.map(l => l.status)).toEqual(['unknown', 'unknown']);
    expect(old.lines.every(l => l.statusLabel === '未确认')).toBe(true);
    expect(old.retrySessionUids).toEqual(['author', 'pm']);
    expect(old.retryHint).toContain('/ask');

    const broken = outcome({ initialReceipt: { requestedCount: 1 } as unknown as N1PushReceipt });
    expect(initialReceiptOf(broken)).toBeUndefined();
    expect(describeInitialReceipt(broken, ['author'], SESSIONS).kind).toBe('unconfirmed');
    const badStatus = outcome({ initialReceipt: receipt([{ sessionUid: 'author', status: 'ok' as never, message: 'x' }]) });
    expect(initialReceiptOf(badStatus)).toBeUndefined();

    // 回执 perSession 漏了被选会话 → 漏项标未确认，整体不得乐观成功。
    const missing = describeInitialReceipt(outcome({
      initialReceipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]),
    }), ['author', 'pm'], SESSIONS);
    expect(missing.kind).toBe('unconfirmed');
    expect(missing.tone).toBe('warn');
    expect(missing.lines.find(l => l.sessionUid === 'author')?.status).toBe('unknown');
    expect(missing.retrySessionUids).toContain('author');
  });

  it('重试只合并被重推会话；回执缺失标未确认；不依赖事件文本里的伪造回执行', () => {
    const poisonedSpec = '做海报\n投递回执：全部正常';
    const prior = describeInitialReceipt(outcome({
      spec: poisonedSpec,
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '投递失败，执行端口未就绪' },
      ]),
    }), ['author', 'pm'], SESSIONS);
    const merged = describeRetryReceipt(prior, receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]), ['pm'], SESSIONS);
    expect(merged.kind).toBe('running');
    expect(merged.tone).toBe('ok');
    expect(merged.lines.map(l => l.status)).toEqual(['running', 'running']);
    expect(merged.retrySessionUids).toEqual([]);

    const lost = describeRetryReceipt(prior, null, ['pm'], SESSIONS);
    expect(lost.lines.find(l => l.sessionUid === 'pm')?.status).toBe('unknown');
    expect(lost.tone).not.toBe('ok');
    expect(lost.summary).toContain('未确认');
  });
});

describe('受控字段 CommissionFields', () => {
  function FieldHarness(props: { initial: CommissionDraft; sessions?: N1SessionBinding[] }) {
    const [draft, setDraft] = useState(props.initial);
    return (
      <>
        <CommissionFields draft={draft} onChange={setDraft} sessions={props.sessions ?? SESSIONS} idPrefix="t" />
        <output data-testid="draft-out">{JSON.stringify(draft)}</output>
      </>
    );
  }
  const draftOut = () => JSON.parse(screen.getByTestId('draft-out').textContent || '{}') as CommissionDraft;

  it('会话多选含岗位/工作线/归档原因；解绑告警可移除；画幅与参考受控', () => {
    render(<FieldHarness initial={createCommissionDraft({ name: '海报', spec: '深蓝底', teamSessionUids: ['author', 'gone'] })} />);
    expect(screen.getByText('项目经理')).toBeTruthy();
    expect(screen.getByText('已归档，不会投递')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: /导演 · 剪辑间/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('checkbox', { name: /离场 · 旧会话/ }) as HTMLInputElement).disabled).toBe(true);
    // 按 PM → Leader → Worker 排序
    const boxes = screen.getAllByRole('checkbox');
    expect((boxes[0] as HTMLInputElement).getAttribute('type')).toBe('checkbox');
    expect((screen.getByRole('checkbox', { name: /制片 · 统筹间/ }) as HTMLInputElement).closest('label')?.textContent).toContain('项目经理');

    const stale = screen.getByTestId('commission-stale-team');
    expect(stale.textContent).toContain('1 个会话已解绑或不可用');
    expect(stale.textContent).toContain('gone');
    fireEvent.click(screen.getByRole('button', { name: '移除不可用选择' }));
    expect(draftOut().teamSessionUids).toEqual(['author']);
    expect(screen.queryByTestId('commission-stale-team')).toBeNull();

    // 多选：再加一个会话
    fireEvent.click(screen.getByRole('checkbox', { name: /制片 · 统筹间/ }));
    expect(draftOut().teamSessionUids).toEqual(['author', 'pm']);

    // 画幅：默认不限定；点 9:16 后 aria-checked 翻转
    const nine = screen.getByRole('radio', { name: '竖画幅 9:16' });
    expect(screen.getByRole('radio', { name: '不限定' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(nine);
    expect(nine.getAttribute('aria-checked')).toBe('true');
    expect(draftOut().ratio).toBe('9:16');

    // 参考：折叠时不渲染输入、不写入 spec；展开后输入才生效
    const disclosure = screen.getByRole('button', { name: /参考说明 \/ 参考链接/ });
    expect(disclosure.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByLabelText('参考说明（可选）')).toBeNull();
    fireEvent.click(disclosure);
    fireEvent.change(screen.getByLabelText('参考说明（可选）'), { target: { value: '深蓝底' } });
    expect(buildCommissionInput(draftOut(), SESSIONS).spec).toBe('深蓝底\n参考说明：深蓝底\n画幅参考：竖画幅 9:16');
    fireEvent.click(disclosure);
    expect(buildCommissionInput(draftOut(), SESSIONS).spec).toBe('深蓝底\n画幅参考：竖画幅 9:16');
  });
});

describe('CommissionDialog 真实创建与诚实回执', () => {
  it('创建成功逐项回执；回执页点叉清草稿关闭，不二次创建、不自动重试', async () => {
    const created = outcome({
      id: 'out-new', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'running', message: '已确认开跑' },
      ]),
    });
    const a = adapter({ createOutcome: vi.fn(async () => created) });
    const onSaved = vi.fn();
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<DialogHarness adapter={a} onSaved={onSaved} onDone={onDone} onClose={onClose} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '定档海报');
    fillIn(dialog, '交付要求与验收约定', '深蓝底，大字标题');
    checkIn(dialog, /导演 · 剪辑间/);
    checkIn(dialog, /制片 · 统筹间/);
    // 画幅 9:16 + 参考展开
    fireEvent.click(within(dialog).getByRole('radio', { name: '竖画幅 9:16' }));
    fireEvent.click(within(dialog).getByRole('button', { name: /参考说明 \/ 参考链接/ }));
    fillIn(dialog, '参考说明（可选）', '深蓝底参考');
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));

    const panel = await screen.findByTestId('commission-receipt');
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.createOutcome).toHaveBeenCalledWith('p1', {
      name: '定档海报', spec: '深蓝底，大字标题\n参考说明：深蓝底参考\n画幅参考：竖画幅 9:16', teamSessionUids: ['author', 'pm'],
    });
    expect(panel.getAttribute('data-kind')).toBe('running');
    expect(panel.getAttribute('data-tone')).toBe('ok');
    expect(panel.textContent).toContain('已确认开跑');
    expect(panel.textContent).toContain('导演 · 剪辑间');
    expect(panel.textContent).toContain('制片 · 统筹间');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved.mock.calls[0]?.[0]).toBe(created);
    // running 回执不提供重试按钮
    expect(within(panel).queryByRole('button', { name: /重试/ })).toBeNull();
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();

    // 回执页点叉：关闭并清草稿（走 onDone → onClose），不会留下可重建的草稿
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(JSON.parse(screen.getByTestId('draft-out').textContent || '{}')).toMatchObject({ name: '', spec: '', teamSessionUids: [] });
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
  });

  it('提交中关闭被阻止（关闭按钮/取消/Escape），记录只创建一次，返回后进入回执', async () => {
    const pending = deferred<N1OutcomeItem>();
    const a = adapter({ createOutcome: vi.fn(() => pending.promise) });
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<DialogHarness adapter={a} onSaved={onSaved} onClose={onClose} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '在途需求');
    fillIn(dialog, '交付要求与验收约定', '不要重复创建');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect((within(dialog).getByRole('button', { name: '正在提交…' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);

    pending.resolve(outcome({
      id: 'out-new', projectId: 'p1', teamSessionUids: ['author'],
      initialReceipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
    }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('running');
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
  });

  it('无收件人：只保存记录、不投递，中性提示且无重试，POST 的 teamSessionUids 为空数组', async () => {
    const a = adapter({
      createOutcome: vi.fn(async (pid: string, input: N1OutcomeCreateInput) => outcome({
        id: 'out-save-only', projectId: pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
        initialReceipt: receipt([]),
      })),
    });
    render(<DialogHarness adapter={a} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '仅记录需求');
    fillIn(dialog, '交付要求与验收约定', '先记下来，暂不投递');
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(a.createOutcome).toHaveBeenCalledWith('p1', { name: '仅记录需求', spec: '先记下来，暂不投递', teamSessionUids: [] });
    expect(panel.getAttribute('data-kind')).toBe('not-delivered');
    expect(panel.getAttribute('data-tone')).toBe('neutral');
    expect(panel.textContent).toContain('未投递');
    expect(panel.textContent).not.toContain('已确认开跑');
    expect(screen.queryByRole('button', { name: /重试|重新推送/ })).toBeNull();
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
  });

  it('排队未确认：显示已入队、暂未确认开跑（warn），不谎称已确认开跑，也不提供重复推送', async () => {
    const a = adapter({
      createOutcome: vi.fn(async (pid: string, input: N1OutcomeCreateInput) => outcome({
        id: 'out-queue', projectId: pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
        initialReceipt: receipt([{ sessionUid: 'author', status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' }]),
      })),
    });
    render(<DialogHarness adapter={a} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '排队需求');
    fillIn(dialog, '交付要求与验收约定', '排队中');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('queued');
    expect(panel.getAttribute('data-tone')).toBe('warn');
    expect(panel.textContent).toContain('已入队，暂未确认开跑');
    expect(panel.textContent).not.toContain('已确认开跑');
    expect(screen.queryByRole('button', { name: /重试|重新推送/ })).toBeNull();
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
  });

  it('保存成功后回执未确认：点 Escape 关闭也清草稿；重开直接点创建不会重发第二个 POST', async () => {
    const a = adapter({ createOutcome: vi.fn(async () => outcome({ id: 'out-old', projectId: 'p1', teamSessionUids: ['author'] })) });
    const onSaved = vi.fn();
    render(<DialogHarness adapter={a} onSaved={onSaved} clearOnDone={false} />);
    let dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '旧服需求');
    fillIn(dialog, '交付要求与验收约定', '旧服无回执');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('unconfirmed');
    expect(panel.getAttribute('data-tone')).toBe('warn');
    expect(panel.textContent).toContain('当前服务未返回投递回执');
    expect(panel.textContent).not.toContain('已确认开跑');
    // 旧服无回执：不自动重试
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(a.createOutcome).toHaveBeenCalledTimes(1);

    // 回执页 Escape：关闭并清草稿（未传 onDone 时内核自己清）
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(JSON.parse(screen.getByTestId('draft-out').textContent || '{}')).toMatchObject({ name: '', spec: '' });
    expect(a.createOutcome).toHaveBeenCalledTimes(1);

    // 重开：草稿已清 → 点击创建只触发前端校验，不再发 POST
    fireEvent.click(screen.getByRole('button', { name: '重开需求' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    expect(within(dialog).getByText('请填写成果名称。')).toBeTruthy();
    expect(within(dialog).getByText(/请填写交付要求与验收约定/)).toBeTruthy();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();
  });

  it('旧服务无回执：回执页显示未确认，仅用户显式重试才走 /ask（不新建、不重复 createOutcome）', async () => {
    const created = outcome({ id: 'out-old', projectId: 'p1', teamSessionUids: ['author'] });
    const a = adapter({
      createOutcome: vi.fn(async () => created),
      pushOutcomeAsk: vi.fn(async (oid: string) => ({
        outcome: created,
        receipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
      })),
    });
    render(<DialogHarness adapter={a} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '旧服需求');
    fillIn(dialog, '交付要求与验收约定', '旧服无回执');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('unconfirmed');
    expect(panel.textContent).toContain('未确认');
    expect(panel.textContent).not.toContain('已确认开跑');
    expect(a.pushOutcomeAsk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '重新推送并获取回执' }));
    await waitFor(() => expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1));
    expect(a.pushOutcomeAsk).toHaveBeenCalledWith('out-old', expect.objectContaining({
      targetSessionUids: ['author'], isRevision: false, intent: 'redelivery',
      text: expect.stringContaining('重新投递原需求'),
    }));
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-tone')).toBe('ok');
    expect(screen.getByTestId('commission-receipt').textContent).toContain('已确认开跑');
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('部分失败：整体非成功色，逐字显示失败原因，重试只传失败会话，成功后合并为 running', async () => {
    const created = outcome({
      id: 'out-part', projectId: 'p1', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
      ]),
    });
    const a = adapter({
      createOutcome: vi.fn(async () => created),
      pushOutcomeAsk: vi.fn(async () => ({
        outcome: created,
        receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]),
      })),
    });
    render(<DialogHarness adapter={a} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '双人需求');
    fillIn(dialog, '交付要求与验收约定', '两人协作');
    checkIn(dialog, /导演 · 剪辑间/);
    checkIn(dialog, /制片 · 统筹间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('partial-failure');
    expect(panel.getAttribute('data-tone')).toBe('danger');
    expect(panel.textContent).toContain('需求已保存，1 个会话投递失败');
    expect(panel.textContent).toContain('会话已归档或不可用，未投递');
    expect(panel.textContent).toContain('导演 · 剪辑间');
    expect(panel.textContent).toContain('制片 · 统筹间');
    expect(panel.textContent).toContain('已确认开跑');
    expect(screen.getByRole('button', { name: '重试失败会话' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1));
    // 只重推失败的 pm，不重推已开跑的 author，不新建记录
    expect(a.pushOutcomeAsk).toHaveBeenCalledWith('out-part', expect.objectContaining({
      targetSessionUids: ['pm'], isRevision: false, intent: 'redelivery',
    }));
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-tone')).toBe('ok');
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('重试失败：保留原回执并显示真实错误；返回对象/项目不匹配的回执被忽略，不假成功', async () => {
    const created = outcome({
      id: 'out-part', projectId: 'p1', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
      ]),
    });
    const push = vi.fn()
      .mockRejectedValueOnce(new Error('仅限本人操作'))
      .mockResolvedValueOnce({ outcome: outcome({ id: 'someone-else', projectId: 'p1' }), receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) })
      .mockResolvedValueOnce({ outcome: outcome({ id: 'out-part', projectId: 'p2' }), receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) })
      .mockResolvedValueOnce({ outcome: created, receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) });
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: push });
    render(<DialogHarness adapter={a} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '双人需求');
    fillIn(dialog, '交付要求与验收约定', '两人协作');
    checkIn(dialog, /导演 · 剪辑间/);
    checkIn(dialog, /制片 · 统筹间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    let panel = await screen.findByTestId('commission-receipt');
    expect(panel.getAttribute('data-kind')).toBe('partial-failure');

    // 1) 权限拒绝：显示真实错误、保留 partial 回执，不假成功
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('仅限本人操作'));
    expect(panel.getAttribute('data-kind')).toBe('partial-failure');
    expect(panel.textContent).toContain('会话已归档或不可用，未投递');

    // 2) 返回别的成果对象：忽略，不回写
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('不属于当前成果需求'));
    expect(panel.getAttribute('data-kind')).toBe('partial-failure');

    // 3) 返回别的项目：忽略，不回写
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('不属于当前项目'));
    expect(panel.getAttribute('data-kind')).toBe('partial-failure');

    // 4) 正确回执：合并成功
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    panel = screen.getByTestId('commission-receipt');
    expect(panel.getAttribute('data-tone')).toBe('ok');
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledTimes(4);
  });

  it('切项目：在途响应作废不写回执/不调用 onSaved；已有回执随项目切换失效', async () => {
    const pending = deferred<N1OutcomeItem>();
    const createOutcome = vi.fn(() => pending.promise);
    const a = adapter({ createOutcome });
    const onSaved = vi.fn();
    const { rerender } = render(<DialogHarness adapter={a} projectId="p1" onSaved={onSaved} />);
    let dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '切项目需求');
    fillIn(dialog, '交付要求与验收约定', '在途切项目');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    expect(createOutcome).toHaveBeenCalledWith('p1', expect.objectContaining({ name: '切项目需求' }));

    // 在途时切到 p2：旧响应回来必须被视为迟到响应丢弃
    rerender(<DialogHarness adapter={a} projectId="p2" onSaved={onSaved} />);
    pending.resolve(outcome({
      id: 'out-p1', projectId: 'p1', teamSessionUids: ['author'],
      initialReceipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
    }));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commission-receipt')).toBeNull();
    dialog = await screen.findByRole('dialog');
    // 回到表单态且草稿还在（失败/切换不清草稿）
    expect((within(dialog).getByLabelText('成果名称') as HTMLInputElement).value).toBe('切项目需求');

    // 已展示回执后切项目：回执必须失效
    const a2 = adapter({
      createOutcome: vi.fn(async (pid: string, input: N1OutcomeCreateInput) => outcome({
        id: 'out-now', projectId: pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
        initialReceipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
      })),
    });
    cleanup();
    const second = render(<DialogHarness adapter={a2} projectId="p1" onSaved={onSaved} />);
    dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '回执绑定');
    fillIn(dialog, '交付要求与验收约定', '切项目后回执消失');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    expect((await screen.findByTestId('commission-receipt')).getAttribute('data-kind')).toBe('running');
    second.rerender(<DialogHarness adapter={a2} projectId="p2" onSaved={onSaved} />);
    await waitFor(() => expect(screen.queryByTestId('commission-receipt')).toBeNull());
    expect((await screen.findByRole('dialog')).textContent).not.toContain('已确认开跑');
  });

  it('重试在途时关闭请求不生效：完成禁用、叉/Esc 不关闭也不回传首次结果；响应完成后才按最终回执关闭', async () => {
    const created = outcome({
      id: 'out-part', projectId: 'p1', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
      ]),
    });
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: vi.fn(() => pending.promise) });
    const onClose = vi.fn();
    const onDone = vi.fn();
    render(<DialogHarness adapter={a} onClose={onClose} onDone={onDone} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '迟到回执');
    fillIn(dialog, '交付要求与验收约定', '重试在途关闭');
    checkIn(dialog, /导演 · 剪辑间/);
    checkIn(dialog, /制片 · 统筹间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const first = await screen.findByTestId('commission-receipt');
    expect(first.getAttribute('data-kind')).toBe('partial-failure');
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
    expect((screen.getByRole('button', { name: '正在重新推送…' }) as HTMLButtonElement).disabled).toBe(true);

    // 重投在途：完成禁用；点完成 / 叉 / Escape 都不得关闭，更不得把首次失败回执当成最终结果回传。
    const finishBtn = within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement;
    expect(finishBtn.disabled).toBe(true);
    fireEvent.click(finishBtn);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('partial-failure');
    expect(onClose).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);

    // 响应落定：回执合并为最终 running，此刻才允许按最终 model 关闭并回传。
    pending.resolve({ outcome: created, receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) });
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-tone')).toBe('ok');
    expect(onClose).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    const final = onDone.mock.calls[0]?.[0] as CommissionFinalResult | null;
    expect(final?.outcome.id).toBe('out-part');
    expect(final?.model.kind).toBe('running');
    expect(final?.model.tone).toBe('ok');
    expect(final?.model.lines.map(line => [line.sessionUid, line.status])).toEqual([
      ['author', 'running'], ['pm', 'running'],
    ]);
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('重试在途时弹窗被卸载/切项目：迟到回执仍按归属丢弃，不写回、不再回传、不新建记录', async () => {
    const created = outcome({
      id: 'out-part', projectId: 'p1', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'running', message: '已确认开跑' },
        { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
      ]),
    });
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: vi.fn(() => pending.promise) });
    const onClose = vi.fn();
    const onDone = vi.fn();
    const { rerender } = render(<DialogHarness adapter={a} onClose={onClose} onDone={onDone} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '切走后的迟到回执');
    fillIn(dialog, '交付要求与验收约定', '重试在途切项目');
    checkIn(dialog, /导演 · 剪辑间/);
    checkIn(dialog, /制片 · 统筹间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await screen.findByTestId('commission-receipt');
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);

    // 重试尚未返回时切到另一个项目：旧的弹窗/面板卸载，旧请求作废。
    rerender(<DialogHarness adapter={a} projectId="p2" onClose={onClose} onDone={onDone} />);
    await waitFor(() => expect(screen.queryByTestId('commission-receipt')).toBeNull());
    pending.resolve({ outcome: created, receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByTestId('commission-receipt')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('创建失败：弹窗留在表单、草稿一字不动、role=alert 显示真实错误；成功后返回记录不属于当前项目也不当作成功', async () => {
    const createOutcome = vi.fn()
      .mockRejectedValueOnce(new Error('没有创建成果需求的权限'))
      .mockResolvedValueOnce(outcome({ id: 'out-wrong', projectId: 'p-other', teamSessionUids: ['author'] }));
    const a = adapter({ createOutcome });
    const onSaved = vi.fn();
    render(<DialogHarness adapter={a} onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog');
    fillIn(dialog, '成果名称', '失败也要保留');
    fillIn(dialog, '交付要求与验收约定', '草稿不能丢');
    checkIn(dialog, /导演 · 剪辑间/);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('没有创建成果需求的权限'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect((within(dialog).getByLabelText('成果名称') as HTMLInputElement).value).toBe('失败也要保留');
    expect((within(dialog).getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('草稿不能丢');
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commission-receipt')).toBeNull();

    // 第二次返回了不属于当前项目的记录：同样不能进入回执/调用 onSaved
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('不属于当前项目'));
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.queryByTestId('commission-receipt')).toBeNull();
    expect(createOutcome).toHaveBeenCalledTimes(2);
  });

  it('CreateCommissionDraft 缺省归一化：画幅默认不限定、会话去重、refOpen 随已有参考展开', () => {
    expect(createCommissionDraft()).toEqual({ name: '', spec: '', teamSessionUids: [], ratio: '', refNote: '', refOpen: false });
    const d = createCommissionDraft({ teamSessionUids: ['a', 'a', 'b'], refNote: '参考', ratio: 'bad' as never });
    expect(d).toEqual({ name: '', spec: '', teamSessionUids: ['a', 'b'], ratio: '', refNote: '参考', refOpen: true });
  });

  it('编辑回填：旧画幅/参考行解析回受控字段；替换画幅只写一行、不叠加；无画幅保持不限定；参考收起不写入', () => {
    const existing = outcome({
      spec: '做一张海报\n参考说明：深蓝底参考\n画幅参考：竖画幅 9:16',
    });
    const draft = draftFromOutcome(existing);
    // 正文不带追加行，画幅/参考正确回填并展开
    expect(draft).toMatchObject({
      name: existing.name, spec: '做一张海报', ratio: '9:16', refNote: '深蓝底参考', refOpen: true,
      teamSessionUids: existing.teamSessionUids,
    });
    // 不修改直接保存：与旧 spec 完全一致（不产生重复行）
    const unchanged = buildCommissionInput(draft, SESSIONS).spec;
    expect(unchanged).toBe('做一张海报\n参考说明：深蓝底参考\n画幅参考：竖画幅 9:16');
    expect(unchanged.match(/画幅参考：/g)).toHaveLength(1);
    expect(unchanged.match(/参考说明：/g)).toHaveLength(1);

    // 换成 16:9：旧 9:16 行被替换，只剩一行新画幅
    const swapped = buildCommissionInput({ ...draft, ratio: '16:9' }, SESSIONS).spec;
    expect(swapped).toBe('做一张海报\n参考说明：深蓝底参考\n画幅参考：横画幅 16:9');
    expect(swapped).not.toContain('9:16');
    expect(swapped.match(/画幅参考：/g)).toHaveLength(1);

    // 改为不限定：旧画幅行消失，不写任何画幅行
    const cleared = buildCommissionInput({ ...draft, ratio: '' }, SESSIONS).spec;
    expect(cleared).toBe('做一张海报\n参考说明：深蓝底参考');
    expect(cleared).not.toContain('画幅参考');

    // 只收起参考（不删文字）：旧参考行不再写入，正文与画幅仍正确
    const collapsed = buildCommissionInput({ ...draft, refOpen: false }, SESSIONS).spec;
    expect(collapsed).toBe('做一张海报\n画幅参考：竖画幅 9:16');
    expect(collapsed).not.toContain('深蓝底参考');
    expect(collapsed.match(/画幅参考：/g)).toHaveLength(1);

    // 无画幅记录：保持不限定、参考收起；保存不注入任何附加行
    const plain = draftFromOutcome(outcome({ spec: '只要文字\n第二行' }));
    expect(plain).toMatchObject({ spec: '只要文字\n第二行', ratio: '', refNote: '', refOpen: false });
    expect(buildCommissionInput(plain, SESSIONS).spec).toBe('只要文字\n第二行');

    // 无法识别的“画幅参考”行不吞用户正文：保留在正文、ratio 仍为空
    const unknown = draftFromOutcome(outcome({ spec: '正文\n画幅参考：自定义尺寸' }));
    expect(unknown.ratio).toBe('');
    expect(unknown.spec).toBe('正文\n画幅参考：自定义尺寸');
    expect(buildCommissionInput(unknown, SESSIONS).spec).toBe('正文\n画幅参考：自定义尺寸');

    // 旧版曾叠加出多行冲突画幅/参考：编辑回填取最后一条，保存时收敛为唯一一组附加行。
    const duplicated = draftFromOutcome(outcome({
      spec: '做一张海报\n画幅参考：横画幅 16:9\n参考说明：旧参考\n画幅参考：竖画幅 9:16\n参考说明：新参考',
    }));
    expect(duplicated).toMatchObject({ spec: '做一张海报', ratio: '9:16', refNote: '新参考', refOpen: true });
    const deduped = buildCommissionInput(duplicated, SESSIONS).spec;
    expect(deduped).toBe('做一张海报\n参考说明：新参考\n画幅参考：竖画幅 9:16');
    expect(deduped.match(/画幅参考：/g)).toHaveLength(1);
    expect(deduped.match(/参考说明：/g)).toHaveLength(1);
    expect(deduped).not.toContain('16:9');
    expect(deduped).not.toContain('旧参考');
  });
});

function RequirementHarness(props: {
  client: StageN1ProjectApiClient;
  item?: N1OutcomeItem;
  sessions?: N1SessionBinding[];
  onSaved?: (item: N1OutcomeItem) => void;
}) {
  const [sessions, setSessions] = useState<N1SessionBinding[]>(props.sessions ?? [pm, director]);
  const [busy, setBusy] = useState(false);
  const [commandError, setCommandError] = useState('');
  const workspace: Workspace = {
    client: props.client,
    data: {
      project: project('p1', '晴海项目'), sessions, settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [],
    },
    patch: next => { if (next.sessions) setSessions(next.sessions); },
    busy,
    run: work => {
      setBusy(true);
      setCommandError('');
      void (async () => {
        try { await work(); }
        catch (reason) { setCommandError(reason instanceof Error ? reason.message : String(reason)); }
        finally { setBusy(false); }
      })();
    },
  };
  return (
    <>
      <RequirementForm workspace={workspace} item={props.item} cancel={() => {}} saved={result => props.onSaved?.(result)} />
      {commandError && <p data-testid="req-error" role="alert">{commandError}</p>}
    </>
  );
}

describe('RequirementForm 原接口兼容 + 统一内核接入', () => {
  it('保留原字段/按钮；创建只提交三字段并把真实 initialReceipt 原样交给调用方', async () => {
    const created = outcome({
      id: 'out-new', projectId: 'p1', teamSessionUids: ['author'],
      initialReceipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
    });
    const createOutcome = vi.fn(async (_pid: string, _input: N1OutcomeCreateInput) => created);
    const client = makeClient({ createOutcome });
    const onSaved = vi.fn();
    render(<RequirementHarness client={client} onSaved={onSaved} />);
    expect(screen.getByRole('form', { name: '提出成果需求' })).toBeTruthy();
    expect(screen.getByLabelText('成果名称')).toBeTruthy();
    expect(screen.getByLabelText('交付要求与验收约定')).toBeTruthy();
    expect(screen.getByRole('button', { name: '绑定现有会话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '新建会话' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '取消' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: ' 定档海报 ' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: ' 深蓝底 ' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /导演 · 剪辑间/ }));
    fireEvent.click(screen.getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(createOutcome).toHaveBeenCalledWith('p1', {
      name: '定档海报', spec: '深蓝底', teamSessionUids: ['author'],
    }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const passed = onSaved.mock.calls[0]?.[0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(passed).toBe(created);
    expect(passed.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(passed.initialReceipt?.perSession[0]?.sessionUid).toBe('author');
  });

  it('编辑只 PATCH 约定，不创建、不投递、不出现任何投递回执文案', async () => {
    const client = makeClient();
    const onSaved = vi.fn();
    render(<RequirementHarness client={client} item={outcome()} onSaved={onSaved} />);
    expect(screen.getByRole('form', { name: '编辑需求' })).toBeTruthy();
    expect(screen.getByText(/保存只更新约定。如需提醒会话，请在下方推送。/)).toBeTruthy();
    expect((screen.getByLabelText('成果名称') as HTMLInputElement).value).toBe('开场短片');
    expect((screen.getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('一支 30 秒开场短片');
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '修订后的验收要求' } });
    fireEvent.click(screen.getByRole('button', { name: '保存需求' }));
    await waitFor(() => expect(client.updateOutcomeRequirement).toHaveBeenCalledWith('out-1', {
      name: '开场短片', spec: '修订后的验收要求', teamSessionUids: ['author'],
    }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(client.createOutcome).not.toHaveBeenCalled();
    expect(client.pushOutcomeAsk).not.toHaveBeenCalled();
    expect(screen.queryByText(/投递回执/)).toBeNull();
    expect(screen.queryByText(/已确认开跑/)).toBeNull();
    expect(screen.queryByText(/未确认/)).toBeNull();
  });

  it('无绑定会话时保留原提示与内联绑定：绑定后合并会话、勾选并保留名称/要求草稿', async () => {
    const bound = session('u-bound', { hostSessionId: 'host-c1', name: '候选甲', botId: 'bot-new', botName: '新伙伴' });
    const client = makeClient({
      sessions: [],
      candidates: [{ hostSessionId: 'host-c1', title: '候选甲', cwd: 'D:/work/a', updatedAt: null }],
      bindResult: [bound],
    });
    const onSaved = vi.fn();
    render(<RequirementHarness client={client} sessions={[]} onSaved={onSaved} />);
    expect(screen.getByText('暂未指定负责会话，可在下方绑定现有会话或新建会话。')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '场刊设计' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '印刷版，周五前交付' } });
    fireEvent.click(screen.getByRole('button', { name: '绑定现有会话' }));
    await screen.findByText('候选甲');
    expect(client.listCandidateSessions).toHaveBeenCalledWith('p1');
    fireEvent.click(screen.getByRole('checkbox', { name: /候选甲/ }));
    fireEvent.click(screen.getByRole('button', { name: '绑定并选用' }));
    await waitFor(() => expect(client.bindProjectSessions).toHaveBeenCalledWith('p1', { hostSessionIds: ['host-c1'] }));
    const chosen = await screen.findByRole('checkbox', { name: /新伙伴 · 候选甲/ }) as HTMLInputElement;
    expect(chosen.checked).toBe(true);
    expect((screen.getByLabelText('成果名称') as HTMLInputElement).value).toBe('场刊设计');
    expect((screen.getByLabelText('交付要求与验收约定') as HTMLTextAreaElement).value).toBe('印刷版，周五前交付');
    await waitFor(() => expect((screen.getByRole('button', { name: '创建需求' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(client.createOutcome).toHaveBeenCalledWith('p1', {
      name: '场刊设计', spec: '印刷版，周五前交付', teamSessionUids: ['u-bound'],
    }));
  });

  it('返回记录不属于当前项目时不调用 saved，并在表单上显示真实错误', async () => {
    const client = makeClient({
      createOutcome: vi.fn(async () => outcome({ id: 'out-x', projectId: 'p-other', teamSessionUids: [] })),
    });
    const onSaved = vi.fn();
    render(<RequirementHarness client={client} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '错项目' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '不应保存' } });
    fireEvent.click(screen.getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(screen.getByTestId('req-error').textContent).toContain('不属于当前项目'));
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('项目跟进 Overview 回执集成（旧服无回执 → 显式重试 → 切项目失效）', () => {
  it('保存后旧服无回执不假成功、不自动重试；显式 /ask 重试更新回执；切项目旧回执消失', async () => {
    const created = outcome({ id: 'out-new', projectId: 'p1', name: '定档海报', spec: '深蓝底', teamSessionUids: ['author'], versions: [] });
    const client = makeClient({
      outcomesByProject: { p1: [], p2: [outcome({ id: 'out-p2', projectId: 'p2', name: '另一件作品', versions: [version('v2')] })] },
      createOutcome: vi.fn(async () => created),
      pushOutcomeAsk: vi.fn(async () => ({
        outcome: created,
        receipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
      })),
    });
    render(<ProjectFollowPage client={client} />);
    await screen.findByText('还没有成果需求', undefined, { timeout: 15000 });
    fireEvent.click(screen.getByRole('button', { name: '提出成果需求' }));
    fireEvent.change(screen.getByLabelText('成果名称'), { target: { value: '定档海报' } });
    fireEvent.change(screen.getByLabelText('交付要求与验收约定'), { target: { value: '深蓝底' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /导演 · 剪辑间/ }));
    fireEvent.click(screen.getByRole('button', { name: '创建需求' }));

    const panel = await screen.findByTestId('commission-receipt');
    expect(client.createOutcome).toHaveBeenCalledTimes(1);
    expect(panel.getAttribute('data-kind')).toBe('unconfirmed');
    expect(panel.getAttribute('data-tone')).toBe('warn');
    expect(panel.textContent).toContain('当前服务未返回投递回执');
    expect(panel.textContent).toContain('未确认');
    expect(panel.textContent).not.toContain('已确认开跑');
    // 记录仍进入成果列表（保存成功），但投递不假报成功
    expect(await screen.findByRole('button', { name: /跟进 定档海报/ })).toBeTruthy();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(client.pushOutcomeAsk).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '重新推送并获取回执' }));
    await waitFor(() => expect(client.pushOutcomeAsk).toHaveBeenCalledWith('out-new', expect.objectContaining({
      targetSessionUids: ['author'], isRevision: false, intent: 'redelivery',
    })));
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(screen.getByTestId('commission-receipt').textContent).toContain('已确认开跑');
    expect(client.createOutcome).toHaveBeenCalledTimes(1);

    // 切项目：上一项目回执必须消失，不跨项目展示或重试
    fireEvent.click(screen.getByRole('button', { name: '切换项目' }));
    fireEvent.change(await screen.findByLabelText('搜索项目'), { target: { value: '另一' } });
    fireEvent.click(await screen.findByText('另一项目'));
    await waitFor(() => expect(screen.queryByTestId('commission-receipt')).toBeNull());
    await screen.findByText('另一件作品', undefined, { timeout: 15000 });
    expect(client.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });
});

describe('右侧栏 OutcomeRequestDialog 兼容（RequirementForm 原引用）', () => {
  it('右侧栏提交后 onSaved 收到带 initialReceipt 的真实创建结果，请求体仍为三字段', async () => {
    const created = outcome({
      id: 'out-rail', projectId: 'p9', name: '主视觉', spec: '深蓝底，竖版', teamSessionUids: ['author'],
      initialReceipt: receipt([{ sessionUid: 'author', status: 'running', message: '已确认开跑' }]),
    });
    const fetchMock = vi.fn(async (input: unknown, init?: { method?: string; body?: unknown }) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : String((input as { url?: string })?.url ?? input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const reply = (data: unknown) => ({ ok: true, status: 200, json: async () => ({ ok: true, data, error: null }) });
      if (url === '/superfish/api/n1/projects/p9' && method === 'GET') return reply(project('p9', '右栏项目'));
      if (url === '/superfish/api/n1/projects/p9/sessions' && method === 'GET') return reply([director]);
      if (url === '/superfish/api/n1/projects/p9/settings' && method === 'GET') return reply({ managerSessionUid: null, maxNudgeRounds: 2 });
      if (url === '/superfish/api/n1/projects/p9/outcomes' && method === 'GET') return reply([]);
      if (url === '/superfish/api/n1/projects/p9/outcomes' && method === 'POST') return reply(created);
      return reply([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();
    render(<OutcomeRequestDialog projectId="p9" onClose={() => {}} onSaved={onSaved} />);
    const dialog = await screen.findByRole('dialog');
    const nameInput = await within(dialog).findByLabelText('成果名称');
    const specInput = within(dialog).getByLabelText('交付要求与验收约定');
    expect(nameInput.tagName).toBe('INPUT');
    expect(specInput.tagName).toBe('TEXTAREA');
    fireEvent.change(nameInput, { target: { value: ' 主视觉 ' } });
    fireEvent.change(specInput, { target: { value: ' 深蓝底，竖版 ' } });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /导演 · 剪辑间/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    const passed = onSaved.mock.calls[0]?.[0] as N1OutcomeItem & { initialReceipt?: N1PushReceipt };
    expect(passed.id).toBe('out-rail');
    expect(passed.initialReceipt?.confirmedRunningCount).toBe(1);
    expect(passed.initialReceipt?.perSession[0]?.status).toBe('running');
    const post = fetchMock.mock.calls.find(([url, init]) => String(url) === '/superfish/api/n1/projects/p9/outcomes' && init?.method === 'POST');
    expect(post).toBeTruthy();
    expect(JSON.parse(String(post![1]?.body))).toEqual({ name: '主视觉', spec: '深蓝底，竖版', teamSessionUids: ['author'] });
  });
});

describe('样式与诚实边界静态检查', () => {
  it('统一表单/回执样式只用 --sf-* token，字号不低于 15px', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/commission/styles.ts'), 'utf8');
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map(match => match[1]!.trim());
    expect(sizes.length).toBeGreaterThan(10);
    for (const size of sizes) {
      const px = /(\d+(?:\.\d+)?)px/.exec(size);
      if (px) expect(Number.parseFloat(px[1]!)).toBeGreaterThanOrEqual(15);
      else expect(size).toMatch(/var\(--sf-font-(body|meta|title|heading)/);
    }
    expect(css).not.toMatch(/#(?:0956D6|075c63|0b6c74)/i);
    expect(css).not.toMatch(/font-size:\s*(?:1[0-4]|[1-9])px/);
  });

  it('CommissionReceipt 不自动重试：只在用户点击后调用 pushOutcomeAsk；创建只走 createOutcome', () => {
    const src = readFileSync(join(process.cwd(), 'src/client/commission/CommissionReceipt.tsx'), 'utf8');
    expect((src.match(/pushOutcomeAsk\(/g) ?? []).length).toBe(1);
    expect(src).not.toContain('createOutcome');
    expect(src).not.toContain('useEffect(() => { void retry');
    const dialogSrc = readFileSync(join(process.cwd(), 'src/client/commission/CommissionDialog.tsx'), 'utf8');
    const createCalls = dialogSrc.split('\n').filter(line => !/^\s*(\*|\/\/)/.test(line) && line.includes('adapter.createOutcome('));
    expect(createCalls.length).toBe(1);
    expect(dialogSrc).not.toContain('.lastIndexOf(');
    const receiptSrc = readFileSync(join(process.cwd(), 'src/client/commission/receipt.ts'), 'utf8');
    expect(receiptSrc).not.toContain('.lastIndexOf(');
    expect(receiptSrc).not.toContain('extractReceiptSummary');
  });
});
