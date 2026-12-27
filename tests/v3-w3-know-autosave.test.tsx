// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document } from '../src/client/stage-n1/knowledge/Document.tsx';
import KnowledgePage from '../src/client/stage-n1/knowledge/index.tsx';
import { AUTOSAVE_DEBOUNCE_MS } from '../src/client/stage-n1/knowledge/autosave.ts';
import type { N1ReaderItem } from '../src/shared/stage-n1-contracts.ts';
import type { DocumentLeaveGuard } from '../src/client/stage-n1/knowledge/autosave.ts';

const BASE = 'a'.repeat(64);
const NEXT = 'b'.repeat(64);
const NEXT2 = 'c'.repeat(64);

function item(over: Partial<N1ReaderItem> = {}): N1ReaderItem {
  return { id: 'doc:a', side: 'knowledge', title: '镜头清单', category: '笔记', versionLabel: 'v2',
    directory: '资料', bodyMarkdown: '原正文', relatedIds: [], relatedTitles: [], tags: [],
    sourceFilePath: '资料/清单.md', sourceSessionId: null, sourceSessionTitle: null, provenanceText: null,
    updatedAt: '2026-12-14', canEdit: true, version: 2, sha256: BASE, ...over };
}

function makeClient(over: Record<string, unknown> = {}) {
  return {
    updateReaderDocument: vi.fn(async (_id: string, body: string, _base: unknown) => ({ ...item(), bodyMarkdown: body, editBodyMarkdown: body, version: 3, sha256: NEXT, versionLabel: 'v3' })),
    createKnowledgeDoc: vi.fn(async (input: { title: string; relPath: string; bodyMarkdown: string }) => ({
      ...item(), id: 'doc:new', title: input.title, bodyMarkdown: input.bodyMarkdown, versionLabel: 'v1', version: 1, sha256: NEXT2,
    })),
    getReaderItem: vi.fn(async () => ({ ...item(), bodyMarkdown: '最新服务器正文', editBodyMarkdown: '最新服务器正文', version: 3, sha256: NEXT, versionLabel: 'v3' })),
    getItemProvenance: vi.fn(async () => ({ title: '来源', body: '两跳出处正文' })),
    ...over,
  };
}

function props(client: ReturnType<typeof makeClient>, guardRef?: { current: DocumentLeaveGuard | null }) {
  return { client: client as never, item: item(), openSession: vi.fn(), onLocate: vi.fn(), onLink: vi.fn(),
    onChange: vi.fn(), onLock: vi.fn(), guardRef };
}

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('W3 知识查阅 · 自动保存状态机', () => {
  it('900ms 防抖只发一次、带最新正文与当前 expectedBase，成功后基线上移', async () => {
    vi.useFakeTimers();
    const c = makeClient();
    render(<Document {...props(c)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const box = screen.getByLabelText('编辑正文') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: '第一版' } });
    await act(async () => { vi.advanceTimersByTime(400); });
    fireEvent.change(box, { target: { value: '第二版' } });
    await act(async () => { vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS - 1); });
    expect(c.updateReaderDocument).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(c.updateReaderDocument).toHaveBeenCalledTimes(1);
    expect(c.updateReaderDocument).toHaveBeenCalledWith('doc:a', '第二版', { version: 2, sha256: BASE });
    expect(screen.getByText(/已自动保存/)).toBeTruthy();
    fireEvent.change(box, { target: { value: '第三版' } });
    await act(async () => { vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS); await Promise.resolve(); });
    expect(c.updateReaderDocument).toHaveBeenNthCalledWith(2, 'doc:a', '第三版', { version: 3, sha256: NEXT });
  });

  it('卸载时清理防抖定时器，不会再发保存', async () => {
    vi.useFakeTimers();
    const c = makeClient();
    const view = render(<Document {...props(c)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '改了就走' } });
    view.unmount();
    await act(async () => { vi.advanceTimersByTime(AUTOSAVE_DEBOUNCE_MS * 2); });
    expect(c.updateReaderDocument).not.toHaveBeenCalled();
  });

  it('保存失败进入 error 状态，可手动重试；不静默丢稿', async () => {
    const c = makeClient();
    c.updateReaderDocument.mockRejectedValueOnce(new Error('网络中断'));
    render(<Document {...props(c)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    const box = screen.getByLabelText('编辑正文');
    fireEvent.change(box, { target: { value: '失败重试稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('网络中断')).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe('失败重试稿');
    fireEvent.click(screen.getByRole('button', { name: '重试保存' }));
    await waitFor(() => expect(c.updateReaderDocument).toHaveBeenCalledTimes(2));
  });
});

describe('W3 知识查阅 · 外部 409 冲突保护', () => {
  it('409 冲突暂停自动保存，展示双侧内容与字数差，重新加载取最新版本', async () => {
    const c = makeClient();
    c.updateReaderDocument.mockRejectedValueOnce(new Error('请求失败：文档已被其他地方修改，请刷新后重新编辑'));
    render(<Document {...props(c)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '冲突里的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByText('这篇文档已被外部修改或另一窗口更新')).toBeTruthy();
    expect(screen.getByText('你当前的编辑内容（未保存）')).toBeTruthy();
    expect(screen.getByText('最新服务器版本（重新拉取）')).toBeTruthy();
    await waitFor(() => expect(c.getReaderItem).toHaveBeenCalledWith('doc:a'));
    expect(await screen.findByText(/字数对比/)).toBeTruthy();
    // 冲突后自动保存已暂停：再改再等也不发覆盖请求。
    await act(async () => { await new Promise(r => setTimeout(r, AUTOSAVE_DEBOUNCE_MS + 100)); });
    expect(c.updateReaderDocument).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '重新加载最新版本' }));
    await waitFor(() => expect(screen.getByLabelText('编辑正文').value).toBe('最新服务器正文'));
    expect(c.updateReaderDocument).toHaveBeenCalledTimes(1);
  });

  it('另存为新文档保留修改（新建接口），原最新版本不被覆盖', async () => {
    const c = makeClient();
    c.updateReaderDocument.mockRejectedValueOnce(new Error('文档已被其他地方修改，请刷新后重新编辑'));
    render(<Document {...props(c)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '另存里的草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('这篇文档已被外部修改或另一窗口更新');
    fireEvent.click(screen.getByRole('button', { name: '另存为新文档保留我的修改' }));
    await waitFor(() => expect(c.createKnowledgeDoc).toHaveBeenCalledTimes(1));
    expect(c.createKnowledgeDoc).toHaveBeenCalledWith(expect.objectContaining({ bodyMarkdown: '另存里的草稿', title: expect.stringContaining('冲突另存') }));
    expect(c.updateReaderDocument).toHaveBeenCalledTimes(1);
  });
});

describe('W3 知识查阅 · 未保存拦截', () => {
  it('自动保存失败时离开弹三选，取消留下；重试保存成功后离开', async () => {
    const c = makeClient();
    c.updateReaderDocument.mockRejectedValueOnce(new Error('断网了'));
    const guardRef: { current: DocumentLeaveGuard | null } = { current: null };
    render(<Document {...props(c, guardRef)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '拦截草稿' } });
    let pending: Promise<boolean> = Promise.resolve(true);
    await act(async () => { pending = guardRef.current!.requestLeave(); await Promise.resolve(); });
    expect(await screen.findByText('当前更改尚未保存成功')).toBeTruthy();
    for (const name of ['重试保存并离开', '放弃更改离开', '取消离开']) expect(screen.getByRole('button', { name })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消离开' }));
    await expect(pending).resolves.toBe(false);
    expect((screen.getByLabelText('编辑正文') as HTMLTextAreaElement).value).toBe('拦截草稿');
    c.updateReaderDocument.mockRejectedValueOnce(new Error('断网了'));
    await act(async () => { pending = guardRef.current!.requestLeave(); await Promise.resolve(); });
    await screen.findByText('当前更改尚未保存成功');
    fireEvent.click(screen.getByRole('button', { name: '重试保存并离开' }));
    await expect(pending).resolves.toBe(true);
    expect(c.updateReaderDocument).toHaveBeenCalledTimes(3);
  });

  it('关闭自动保存后，未保存切换必须确认；放弃才离开', async () => {
    const c = makeClient();
    const guardRef: { current: DocumentLeaveGuard | null } = { current: null };
    render(<Document {...props(c, guardRef)} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByLabelText('自动保存'));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '关自动保存稿' } });
    let pending: Promise<boolean> = Promise.resolve(true);
    await act(async () => { pending = guardRef.current!.requestLeave(); await Promise.resolve(); });
    expect(await screen.findByText('当前更改尚未保存')).toBeTruthy();
    expect(c.updateReaderDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '放弃更改离开' }));
    await expect(pending).resolves.toBe(true);
  });

  it('编辑 dirty 期间注册 beforeunload，卸载清理监听', () => {
    const c = makeClient();
    const view = render(<Document {...props(c)} />);
    const ev1 = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev1); expect(ev1.defaultPrevented).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: 'beforeunload 草稿' } });
    const ev2 = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev2); expect(ev2.defaultPrevented).toBe(true);
    view.unmount();
    const ev3 = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(ev3); expect(ev3.defaultPrevented).toBe(false);
  });

  it('三平级视图切换前会过未保存拦截：保存失败弹框，不直接切走', async () => {
    const c = makeClient({
      getKnowledgeGraph: vi.fn(async () => ({ nodes: [], edges: [], knowledgeCount: { docs: 0, links: 0 }, memoryCount: { memories: 0, skills: 0 } })),
      getKnowledgeTree: vi.fn(async () => ({ nodes: [], items: [], stats: { all: 0, vault: 0, feishu: 0, memory: 0, function: 0 }, tags: [], scopeKinds: [], statuses: [] })),
      listReaderItems: vi.fn(async () => [item()]),
      getReaderItem: vi.fn(async () => item()),
    });
    c.updateReaderDocument.mockRejectedValueOnce(new Error('网络断了'));
    render(<KnowledgePage client={c as never} openSession={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '查阅' }));
    await screen.findByRole('article', { name: '镜头清单' });
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '视图切换草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '双图谱' }));
    expect(await screen.findByText('当前更改尚未保存成功')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消离开' }));
    expect(screen.getByRole('article', { name: '镜头清单' })).toBeTruthy();
  });
});
