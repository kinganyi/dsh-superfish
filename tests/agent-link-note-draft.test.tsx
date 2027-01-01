// @vitest-environment jsdom
/**
 * agent-link-note-draft · 会话绑定部分失败时保留备注草稿：
 * - 绑定成功但部分备注保存失败：提示如实、选择清空、对话框不关闭、备注输入框逐字符保留原文。
 * - 全部备注保存成功正对照：按原逻辑关闭对话框，不出现失败提示。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BindSessions } from '../src/client/stage-n1/project-follow/panels.tsx';
import type {
  N1BotOption, N1CandidateSession, N1ExecutorOption, N1ProjectDetail, N1SessionBinding,
} from '../src/shared/stage-n1-contracts.ts';

// 静态替身：本文件只验证 BindSessions 的绑定与备注流程，不挂载高级编辑面板。
vi.mock('../src/client/agent-link/AgentLinkPanel.tsx', () => ({
  AgentLinkPanel: ({ sessionUid }: { sessionUid: string }) => (
    <div data-testid="mock-agent-link-panel">{sessionUid}</div>
  ),
}));

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const NOW = '2026-12-28T00:00:00.000Z';
const PROJECT = {
  id: 'p', name: '项目一', description: '', rootPaths: [], archived: false, updatedAt: NOW, sessionCount: 0,
  outcomeCounts: { pending: 0, running: 0, review: 0, blocked: 0, done: 0 }, goalContent: null, goalVersion: null,
  streams: [],
} as unknown as N1ProjectDetail;
const BOTS: N1BotOption[] = [{ botId: 'b1', name: '伙伴一', description: null, avatarUrl: null }];
const CATALOG = [{
  group: 'local', label: '本设备', deviceId: null, online: true,
  executors: [{ kind: 'dsh', label: 'DSH 原生', models: ['对话一号'], available: true }] as N1ExecutorOption[],
}];

function envelope(data: unknown): Response {
  const text = JSON.stringify({ ok: true, data, error: null, meta: { ts: NOW, durationMs: 1 } });
  return { ok: true, status: 200, text: async () => text, json: async () => JSON.parse(text) } as unknown as Response;
}
function failure(message: string, status = 500): Response {
  const text = JSON.stringify({ ok: false, data: null, error: { code: 'TEST_FAIL', message }, meta: { ts: NOW, durationMs: 1 } });
  return { ok: false, status, text: async () => text, json: async () => JSON.parse(text) } as unknown as Response;
}

function binding(sessionUid: string, hostSessionId: string, name: string): N1SessionBinding {
  return {
    sessionUid, hostSessionId, name, status: 'idle', botId: 'b1', botName: '伙伴一',
    roleKey: 'worker', roleLabel: '执行成员', roleTitle: '执行成员', streamId: null, streamName: null,
    locationGroup: 'local', deviceId: null, executorKind: 'dsh', executorModel: '对话一号', shareRule: 'confirm_each',
    membershipId: `m-${sessionUid}`,
  };
}

function mountBind(options: { failFirstNote: boolean; failRosterRefresh?: boolean }) {
  const calls: Array<{ url: string; body: any }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body });
    if (url.endsWith('/n1/rail/notes')) {
      if (options.failFirstNote && body.sessionUid === 'u1') return failure('模拟便签保存失败');
      return envelope({ note: { noteId: `note-${body.sessionUid}` } });
    }
    return failure('没有这个接口', 404);
  }));
  const candidates: N1CandidateSession[] = [
    { hostSessionId: 'h1', title: '已有甲', cwd: 'D:/work/a', updatedAt: null },
    { hostSessionId: 'h2', title: '已有乙', cwd: 'D:/work/b', updatedAt: null },
  ];
  const boundList = [binding('u1', 'h1', '已有甲'), binding('u2', 'h2', '已有乙')];
  const bindProjectSessions = vi.fn(async () => boundList);
  const client = {
    listCandidateSessions: vi.fn(async () => candidates),
    getExecutorCatalog: vi.fn(async () => CATALOG),
    bindProjectSessions,
    // 绑定写后组件以服务端名册 listProjectSessions 为准（重取失败才回退合并 bindProjectSessions 返回）。
    listProjectSessions: vi.fn(async () => {
      if (options.failRosterRefresh) throw new Error('名册重取失败');
      return boundList;
    }),
    updateProjectSession: vi.fn(),
    unbindProjectSession: vi.fn(),
  };
  const patch = vi.fn();
  const close = vi.fn();
  const run = vi.fn(async (work: () => Promise<void>) => { await work(); });
  render(<BindSessions {...({
    client: client as never,
    data: { project: PROJECT, sessions: [], settings: { managerSessionUid: null, maxNudgeRounds: 2 }, outcomes: [] },
    patch, busy: false, run, close, bots: BOTS,
  } as never)} />);
  return { calls, client, bindProjectSessions, patch, close, boundList };
}

const DRAFT = '  重要备注原文\n第二行 🚀  ';
const TRIMMED = '重要备注原文\n第二行 🚀';

async function chooseBothAndFillDraft() {
  await screen.findByLabelText('搜索可绑定会话');
  fireEvent.click(await screen.findByRole('checkbox', { name: /已有甲/ }));
  fireEvent.click(screen.getByRole('checkbox', { name: /已有乙/ }));
  fireEvent.change(screen.getByLabelText('给智能体的备注'), { target: { value: DRAFT } });
}

describe('绑定会话 · 备注草稿保留', () => {
  it('部分备注保存失败：草稿逐字符保留、选择清空、提示如实、对话框不关闭', async () => {
    const f = mountBind({ failFirstNote: true });
    await chooseBothAndFillDraft();
    expect(f.bindProjectSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '绑定所选会话' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      '已绑定所选会话，但部分备注未保存：已有甲：模拟便签保存失败。请到对应会话的便签中补记，不要重复绑定。',
    );
    expect(alert.textContent).toContain('部分备注未保存');
    expect(f.bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(f.bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['h1', 'h2'] });
    expect(f.client.listProjectSessions).toHaveBeenCalledWith('p');
    expect(f.patch).toHaveBeenCalledTimes(1);
    expect(f.patch).toHaveBeenCalledWith({ sessions: f.boundList });

    const noteCalls = f.calls.filter(c => c.url.endsWith('/n1/rail/notes'));
    await waitFor(() => expect(noteCalls).toHaveLength(2));
    expect(noteCalls.map(c => c.body)).toEqual([
      { sessionUid: 'u1', title: '给智能体的备注', body: TRIMMED, shareWithBot: true, syncToLibrary: false },
      { sessionUid: 'u2', title: '给智能体的备注', body: TRIMMED, shareWithBot: true, syncToLibrary: false },
    ]);

    // 草稿必须逐字符保留：首尾空白、中文、换行与表情都不能被 trim 或清空。
    const textarea = screen.getByLabelText('给智能体的备注') as HTMLTextAreaElement;
    expect(textarea.value).toBe(DRAFT);
    expect(textarea.value.startsWith('  ')).toBe(true);
    expect(textarea.value.endsWith('  ')).toBe(true);

    // 选择清空以防重复绑定；对话框保持打开。
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box.checked).toBe(false);
    expect((screen.getByRole('button', { name: '绑定所选会话' }) as HTMLButtonElement).disabled).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
  });

  it('全部备注保存成功：按原逻辑关闭对话框且无失败提示', async () => {
    const f = mountBind({ failFirstNote: false });
    await chooseBothAndFillDraft();
    fireEvent.click(screen.getByRole('button', { name: '绑定所选会话' }));
    await waitFor(() => expect(f.close).toHaveBeenCalledTimes(1));
    expect(f.calls.filter(c => c.url.endsWith('/n1/rail/notes'))).toHaveLength(2);
    expect(f.bindProjectSessions).toHaveBeenCalledTimes(1);
    expect(f.client.listProjectSessions).toHaveBeenCalledWith('p');
    expect(f.patch).toHaveBeenCalledWith({ sessions: f.boundList });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('部分备注保存失败且名册重取失败：回退合并绑定结果写回、选择清空、草稿逐字保留且不关闭', async () => {
    const f = mountBind({ failFirstNote: true, failRosterRefresh: true });
    await chooseBothAndFillDraft();
    expect(f.bindProjectSessions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '绑定所选会话' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(
      '已绑定所选会话，但部分备注未保存：已有甲：模拟便签保存失败。请到对应会话的便签中补记，不要重复绑定。',
    );
    expect(f.bindProjectSessions).toHaveBeenCalledWith('p', { hostSessionIds: ['h1', 'h2'] });
    expect(f.client.listProjectSessions).toHaveBeenCalledWith('p');
    expect(f.patch).toHaveBeenCalledTimes(1);
    expect(f.patch).toHaveBeenCalledWith({ sessions: f.boundList });

    await waitFor(() => expect(f.calls.filter(c => c.url.endsWith('/n1/rail/notes'))).toHaveLength(2));
    expect((screen.getByLabelText('给智能体的备注') as HTMLTextAreaElement).value).toBe(DRAFT);
    const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    for (const box of boxes) expect(box.checked).toBe(false);
    expect((screen.getByRole('button', { name: '绑定所选会话' }) as HTMLButtonElement).disabled).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
  });
});
