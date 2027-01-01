// @vitest-environment jsdom
/**
 * r7 盲审缺陷 #7 回归 · p2-outcome-retry-close-r7（重试在途关闭丢最终回执）。
 *
 * 盲审原文：CommissionReceipt.tsx:91-118 retrying 未传父层，CommissionDialog.tsx:155-207 locked 不含 retrying，
 * 完成/叉/Esc 可在重试中关闭并回传首次结果。修：父层感知 retrying 并锁定，完成后才允许关闭。
 *
 * 覆盖（全部走真实 CommissionDialog / CommissionReceiptPanel 组件，只替换传输适配器）：
 *  - 慢 ask 在途：完成禁用；立即点完成 / 叉 / Esc 都不关闭、不触发 onDone/onClose、不回传首次失败回执；
 *  - 响应落定 running：此时才能关闭，onDone 拿到的是合并后的最终 running/ok model（不是首次 partial-failure）；
 *  - 响应落定 queued（warn）：关闭仍按最终 warn 回执，不把入队说成已确认开跑；
 *  - 重试报错：报错保留旧回执并解锁，关闭按真实旧回执（danger）回传，不假成功；
 *  - 面板 onRetryingChange 透传顺序（true 同步到达、false 仅在本次响应落定后到达），在途时面板自己的关闭按钮禁用；
 *  - 静态约束：父层 locked 含 retrying，且面板确实向父层上报重试在途状态。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CommissionDialog } from '../src/client/commission/CommissionDialog.tsx';
import type { CommissionFinalResult } from '../src/client/commission/CommissionDialog.tsx';
import { CommissionReceiptPanel } from '../src/client/commission/CommissionReceipt.tsx';
import { createCommissionDraft } from '../src/client/commission/draft.ts';
import { describeInitialReceipt } from '../src/client/commission/receipt.ts';
import type { CommissionAdapter, CommissionDraft, CommissionReceiptModel } from '../src/client/commission/types.ts';
import type {
  N1AskPushInput, N1OutcomeCreateInput, N1OutcomeItem, N1PushReceipt, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

const TS = '2026-12-31T00:00:00.000Z';

function binding(uid: 'author' | 'pm'): N1SessionBinding {
  const author = uid === 'author';
  return {
    sessionUid: uid, hostSessionId: `host-${uid}`, name: author ? '剪辑间' : '统筹间', status: 'idle',
    botId: `bot-${uid}`, botName: author ? '导演' : '制片', roleKey: author ? 'worker' : 'pm',
    roleLabel: author ? '执行成员' : '项目经理', roleTitle: author ? '执行成员' : '项目经理',
    streamId: null, streamName: null, locationGroup: 'local', deviceId: null, executorKind: 'dsh',
    executorModel: '对话一号', shareRule: 'confirm_each', membershipId: null,
  };
}
const AUTHOR = binding('author');
const PM = binding('pm');
const SESSIONS = [AUTHOR, PM];

type OutcomeFixture = Partial<N1OutcomeItem> & { initialReceipt?: N1PushReceipt };
function outcome(overrides: OutcomeFixture = {}): N1OutcomeItem {
  const { initialReceipt, ...rest } = overrides;
  const base: N1OutcomeItem = {
    id: 'out-1', projectId: 'p1', name: '开场短片', spec: '一支 30 秒开场短片', status: 'pending',
    teamSessionUids: ['author', 'pm'], versions: [], events: [], deliveryCount: 0, nudgeCount: 0, maxNudgeRounds: 2,
    blockReason: null, progressNote: null, updatedAt: TS, ...rest,
  };
  return initialReceipt === undefined ? base : ({ ...base, initialReceipt } as N1OutcomeItem);
}

function receipt(perSession: N1PushReceipt['perSession']): N1PushReceipt {
  const count = (status: N1PushReceipt['perSession'][number]['status']) =>
    perSession.filter(entry => entry.status === status).length;
  return {
    requestedCount: perSession.length,
    confirmedRunningCount: count('running'),
    queuedUnconfirmedCount: count('queued_unconfirmed'),
    failedCount: count('failed'),
    perSession,
    honestSummary: '回执',
  };
}

/** 首次创建：author 已开跑、pm 投递失败（重试入口只针对 pm）。 */
function partialFailure(): N1OutcomeItem {
  return outcome({
    id: 'out-part', projectId: 'p1', teamSessionUids: ['author', 'pm'],
    initialReceipt: receipt([
      { sessionUid: 'author', status: 'running', message: '已确认开跑' },
      { sessionUid: 'pm', status: 'failed', message: '会话已归档或不可用，未投递' },
    ]),
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

type AdapterMock = CommissionAdapter & {
  createOutcome: ReturnType<typeof vi.fn>;
  pushOutcomeAsk: ReturnType<typeof vi.fn>;
};
function adapter(overrides: Partial<CommissionAdapter> = {}): AdapterMock {
  return {
    createOutcome: vi.fn(async (pid: string, input: N1OutcomeCreateInput) => outcome({
      id: 'out-new', projectId: pid, name: input.name, spec: input.spec, teamSessionUids: input.teamSessionUids,
    })),
    pushOutcomeAsk: vi.fn(async (oid: string, _input: N1AskPushInput) => ({
      outcome: outcome({ id: oid }), receipt: receipt([]),
    })),
    ...overrides,
  } as AdapterMock;
}

function DialogHarness(props: {
  adapter: CommissionAdapter;
  onSaved?: (item: N1OutcomeItem) => void;
  onDone?: (final: CommissionFinalResult | null) => void;
  onClose?: () => void;
}) {
  const { adapter: transport, onSaved, onDone, onClose } = props;
  const [draft, setDraft] = useState<CommissionDraft>(() => createCommissionDraft());
  const [open, setOpen] = useState(true);
  return (
    <>
      <CommissionDialog
        open={open}
        projectId="p1"
        projectName="晴海项目"
        draft={draft}
        onDraftChange={setDraft}
        sessions={SESSIONS}
        adapter={transport}
        onSaved={onSaved}
        onDone={(final) => { setDraft(createCommissionDraft()); onDone?.(final); }}
        onClose={() => { setOpen(false); onClose?.(); }}
      />
      <output data-testid="draft-out">{JSON.stringify(draft)}</output>
    </>
  );
}

function fillForm(dialog: HTMLElement): void {
  fireEvent.change(within(dialog).getByLabelText('成果名称'), { target: { value: '开场短片' } });
  fireEvent.change(within(dialog).getByLabelText('交付要求与验收约定'), { target: { value: '一支 30 秒开场短片' } });
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /导演 · 剪辑间/ }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /制片 · 统筹间/ }));
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('r7 #7 · 重试在途锁定关闭，响应完成后才按最终 model 关闭', () => {
  it('慢 ask 在途：完成禁用，立即点完成/叉/Esc 都不关闭不回传；落定 running 后完成才回传最终 running/ok', async () => {
    const created = partialFailure();
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: vi.fn(() => pending.promise) });
    const onSaved = vi.fn();
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<DialogHarness adapter={a} onSaved={onSaved} onDone={onDone} onClose={onClose} />);
    const dialog = await screen.findByRole('dialog');
    fillForm(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));

    const first = await screen.findByTestId('commission-receipt');
    expect(first.getAttribute('data-kind')).toBe('partial-failure');
    expect(first.getAttribute('data-tone')).toBe('danger');
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledWith('out-part', expect.objectContaining({
      targetSessionUids: ['pm'], isRevision: false, intent: 'redelivery',
    }));
    expect((within(dialog).getByRole('button', { name: '正在重新推送…' }) as HTMLButtonElement).disabled).toBe(true);

    // 响应尚未返回（慢 ask）：完成禁用；立即点完成 / 叉 / Esc 都不得关闭，更不得拿首次失败回执冒充最终结果。
    const finishBtn = within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement;
    expect(finishBtn.disabled).toBe(true);
    fireEvent.click(finishBtn);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('partial-failure');
    expect(onDone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);

    // 响应落定：合并为最终 running/ok，此时才允许按最终 model 关闭。
    pending.resolve({ outcome: created, receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) });
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('running'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-tone')).toBe('ok');
    expect(onDone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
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
    expect(JSON.parse(screen.getByTestId('draft-out').textContent || '{}')).toMatchObject({ name: '', spec: '', teamSessionUids: [] });
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('慢 ask 落定 queued（warn）：在途叉/Esc 不关闭；响应后才允许关闭，仍按最终 warn 回执不冒充成功', async () => {
    const created = outcome({
      id: 'out-warn', projectId: 'p1', teamSessionUids: ['author', 'pm'],
      initialReceipt: receipt([
        { sessionUid: 'author', status: 'failed', message: '目标会话不可写' },
        { sessionUid: 'pm', status: 'failed', message: '目标会话不可写' },
      ]),
    });
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: vi.fn(() => pending.promise) });
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<DialogHarness adapter={a} onDone={onDone} onClose={onClose} />);
    const dialog = await screen.findByRole('dialog');
    fillForm(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    const first = await screen.findByTestId('commission-receipt');
    expect(first.getAttribute('data-kind')).toBe('failed');
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
    expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    pending.resolve({
      outcome: created,
      receipt: receipt([
        { sessionUid: 'author', status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' },
        { sessionUid: 'pm', status: 'queued_unconfirmed', message: '已入队，暂未确认开跑' },
      ]),
    });
    await waitFor(() => expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('queued'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-tone')).toBe('warn');
    expect(screen.getByTestId('commission-receipt').textContent).toContain('已入队，暂未确认开跑');
    expect(screen.getByTestId('commission-receipt').textContent).not.toContain('已确认开跑');
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(false));
    // 响应已落定：用 Esc 关闭同样走最终 model（queued/warn），不按首次 failed 也不冒充 running/ok。
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    const final = onDone.mock.calls[0]?.[0] as CommissionFinalResult | null;
    expect(final?.outcome.id).toBe('out-warn');
    expect(final?.model.kind).toBe('queued');
    expect(final?.model.tone).toBe('warn');
    expect(final?.model.lines.map(line => line.status)).toEqual(['queued_unconfirmed', 'queued_unconfirmed']);
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('慢 ask 报错：在途仍锁定；报错后解锁并保留真实失败回执，关闭按旧回执（danger）回传不假成功', async () => {
    const created = partialFailure();
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const a = adapter({ createOutcome: vi.fn(async () => created), pushOutcomeAsk: vi.fn(() => pending.promise) });
    const onDone = vi.fn();
    const onClose = vi.fn();
    render(<DialogHarness adapter={a} onDone={onDone} onClose={onClose} />);
    const dialog = await screen.findByRole('dialog');
    fillForm(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '创建需求' }));
    await screen.findByTestId('commission-receipt');
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败会话' }));
    expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.keyDown(window, { key: 'Escape' });
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onDone).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    pending.reject(new Error('重新投递暂时失败'));
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('重新投递暂时失败'));
    expect(screen.getByTestId('commission-receipt').getAttribute('data-kind')).toBe('partial-failure');
    expect(within(dialog).getByTestId('commission-receipt').textContent).toContain('会话已归档或不可用，未投递');
    await waitFor(() => expect((within(dialog).getByRole('button', { name: '完成' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    const final = onDone.mock.calls[0]?.[0] as CommissionFinalResult | null;
    expect(final?.outcome.id).toBe('out-part');
    expect(final?.model.kind).toBe('partial-failure');
    expect(final?.model.tone).toBe('danger');
    expect(final?.model.lines.map(line => line.status)).toEqual(['running', 'failed']);
    expect(a.createOutcome).toHaveBeenCalledTimes(1);
    expect(a.pushOutcomeAsk).toHaveBeenCalledTimes(1);
  });

  it('面板透传重试在途：true 同步到达、false 仅在响应落定后到达；在途时面板自己的关闭按钮也被禁用', async () => {
    const created = partialFailure();
    const initialModel = describeInitialReceipt(created, ['author', 'pm'], SESSIONS);
    const pending = deferred<{ outcome: N1OutcomeItem; receipt: N1PushReceipt }>();
    const pushOutcomeAsk = vi.fn(() => pending.promise);
    const onRetryingChange = vi.fn();
    const onChange = vi.fn();
    const onDismiss = vi.fn();
    render(
      <CommissionReceiptPanel
        receipt={initialModel}
        adapter={{ pushOutcomeAsk } as Pick<CommissionAdapter, 'pushOutcomeAsk'>}
        sessions={SESSIONS}
        onChange={onChange}
        onRetryingChange={onRetryingChange}
        onDismiss={onDismiss}
        dismissLabel="知道了"
      />,
    );
    expect(onRetryingChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '重试失败会话' }));
    expect(pushOutcomeAsk).toHaveBeenCalledTimes(1);
    expect(onRetryingChange.mock.calls).toEqual([[true]]);
    expect(onChange).not.toHaveBeenCalled();
    const dismissBtn = screen.getByRole('button', { name: '知道了' }) as HTMLButtonElement;
    expect(dismissBtn.disabled).toBe(true);
    fireEvent.click(dismissBtn);
    expect(onDismiss).not.toHaveBeenCalled();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(onRetryingChange.mock.calls).toEqual([[true]]);

    pending.resolve({ outcome: created, receipt: receipt([{ sessionUid: 'pm', status: 'running', message: '已确认开跑' }]) });
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onRetryingChange.mock.calls).toEqual([[true], [false]]));
    const next = onChange.mock.calls[0]![0] as CommissionReceiptModel;
    expect(next.kind).toBe('running');
    expect(next.tone).toBe('ok');
    expect(next.lines.map(line => [line.sessionUid, line.status])).toEqual([['author', 'running'], ['pm', 'running']]);
    expect((screen.getByRole('button', { name: '知道了' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('r7 #7 · 静态接线约束', () => {
  const dialogSrc = readFileSync(join(process.cwd(), 'src/client/commission/CommissionDialog.tsx'), 'utf8');
  const receiptSrc = readFileSync(join(process.cwd(), 'src/client/commission/CommissionReceipt.tsx'), 'utf8');

  it('面板定义并向上上报 onRetryingChange，弹窗把 retrying 纳入 locked 并透传给回执面板', () => {
    expect(receiptSrc).toContain('readonly onRetryingChange?: (retrying: boolean) => void;');
    expect(receiptSrc).toContain('onRetryingChangeRef.current?.(true)');
    expect(receiptSrc).toContain('onRetryingChangeRef.current?.(false)');
    expect(dialogSrc).toContain('const locked = submitting || binding || retrying;');
    expect(dialogSrc).toContain('<CommissionReceiptPanel');
    expect(dialogSrc).toContain('onRetryingChange={handleRetryingChange}');
    // 三个关闭入口（完成 / SfDialog onClose / onRequestClose 的 Esc·叉）都先过 isLocked。
    expect((dialogSrc.match(/if \(isLocked\(\)\) return;/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
});
