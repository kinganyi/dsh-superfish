// @vitest-environment jsdom
/** W4 知识存储安全修复 · 前端确认弹窗 / 基线参数复现用例（R2 / R4 / R5）。 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document } from '../src/client/stage-n1/knowledge/Document.tsx';
import { VaultGovernance } from '../src/client/stage-n1/knowledge/VaultGovernance.tsx';
import type { N1ReaderItem } from '../src/shared/stage-n1-contracts.ts';

const SHA = 'd'.repeat(64);
function doc(over: Partial<N1ReaderItem> = {}): N1ReaderItem {
  return { id: 'doc:a', side: 'knowledge', title: '镜头清单', category: '笔记', versionLabel: 'v2', directory: '资料',
    bodyMarkdown: '原正文', relatedIds: [], relatedTitles: [], tags: [], sourceFilePath: '资料/清单.md',
    sourceSessionId: null, sourceSessionTitle: null, provenanceText: null, updatedAt: '2026-12-14', canEdit: true,
    version: 2, sha256: SHA, ...over };
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('W4 UI · R2 缺失文档确认删除弹窗', () => {
  it('点确认删除先弹窗：写明 N 个快照不可恢复，填原因后才可提交，传 confirmPermanent/confirmVersionCount/reason', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('confirm-delete')) return { ok: true, status: 200, json: async () => ({ ok: true, data: { deleted: true } }) };
      return { ok: true, status: 200, json: async () => ({ ok: true, data: [
        { docId: 'd1', relPath: '资料/缺失.md', title: '缺失稿', currentVersion: 2, missingSince: '2026-12-20', hasSnapshot: true, lastCheckedAt: null, versionCount: 4 },
      ] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<VaultGovernance client={{}} onChanged={vi.fn()} onOpenItem={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /书房治理/ }));
    fireEvent.click(screen.getByRole('button', { name: '缺失文档' }));
    fireEvent.click(screen.getByRole('button', { name: '查看缺失文档' }));
    await screen.findByText('缺失稿');
    fireEvent.click(screen.getByRole('button', { name: '确认删除缺失记录' }));
    expect(await screen.findByText(/4 个历史快照/)).toBeTruthy();
    expect(screen.getByText(/不可恢复/)).toBeTruthy();
    const confirmButton = screen.getByRole('button', { name: '确认永久删除缺失记录' }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('确认删除原因'), { target: { value: '核对后确认删除' } });
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/missing-docs/d1/confirm-delete'))).toBe(true));
    const call = fetchMock.mock.calls.find(([u]) => String(u).includes('confirm-delete'))!;
    const sent = JSON.parse(String(call[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(sent.confirmPermanent).toBe(true);
    expect(sent.confirmVersionCount).toBe(4);
    expect(sent.reason).toBe('核对后确认删除');
  });
});

describe('W4 UI · R4 冲突另存传 sourceDocId；R5 移动传基线参数', () => {
  it('冲突另存调用 createKnowledgeDoc 时带 sourceDocId（去 doc: 前缀）', async () => {
    const c = {
      updateReaderDocument: vi.fn(async () => { throw new Error('文档已被其他地方修改，请刷新后重新编辑'); }),
      createKnowledgeDoc: vi.fn(async (input: Record<string, unknown>) => ({ ...doc(), id: 'doc:new', title: String(input.title), bodyMarkdown: String(input.bodyMarkdown) })),
      getReaderItem: vi.fn(async () => ({ ...doc(), bodyMarkdown: '最新服务器正文', version: 3, sha256: 'b'.repeat(64) })),
    };
    render(<Document client={c as never} item={doc()} openSession={vi.fn()} onLocate={vi.fn()} onLink={vi.fn()} onChange={vi.fn()} onLock={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.change(screen.getByLabelText('编辑正文'), { target: { value: '冲突草稿' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await screen.findByText('这篇文档已被外部修改或另一窗口更新');
    fireEvent.click(screen.getByRole('button', { name: '另存为新文档保留我的修改' }));
    await waitFor(() => expect(c.createKnowledgeDoc).toHaveBeenCalledTimes(1));
    expect(c.createKnowledgeDoc).toHaveBeenCalledWith(expect.objectContaining({ sourceDocId: 'a' }));
  });

  it('重命名移动调用带 expectedRelPath 与 baseVersion 基线', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { ...doc(), sourceFilePath: '新/路径.md' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<Document client={{}} item={doc()} openSession={vi.fn()} onLocate={vi.fn()} onLink={vi.fn()} onChange={vi.fn()} onLock={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('button', { name: '重命名移动' }));
    fireEvent.change(screen.getByLabelText('新相对路径'), { target: { value: '新/路径.md' } });
    fireEvent.click(screen.getByRole('button', { name: '确认移动' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([u]) => String(u).includes('/docs/a/move'))!;
    const sent = JSON.parse(String(call[1]?.body ?? '{}')) as Record<string, unknown>;
    expect(sent.relPath).toBe('新/路径.md');
    expect(sent.expectedRelPath).toBe('资料/清单.md');
    expect(sent.baseVersion).toBe(2);
  });
});
