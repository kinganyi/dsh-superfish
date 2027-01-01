// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Document } from '../src/client/stage-n1/knowledge/Document.tsx';
import { Reader } from '../src/client/stage-n1/knowledge/Reader.tsx';
import { VaultGovernance } from '../src/client/stage-n1/knowledge/VaultGovernance.tsx';
import type { N1ReaderItem } from '../src/shared/stage-n1-contracts.ts';

const SHA = 'd'.repeat(64);
function doc(over: Partial<N1ReaderItem> = {}): N1ReaderItem {
  return { id: 'doc:a', side: 'knowledge', title: '镜头清单', category: '笔记', versionLabel: 'v2', directory: '资料',
    bodyMarkdown: '原正文', relatedIds: [], relatedTitles: [], tags: [], sourceFilePath: '资料/清单.md',
    sourceSessionId: null, sourceSessionTitle: null, provenanceText: null, updatedAt: '2026-12-14', canEdit: true,
    version: 2, sha256: SHA, ...over };
}
function memory(over: Record<string, unknown> = {}): N1ReaderItem {
  return { ...doc(), id: 'mem:m1', side: 'memory', title: '一条记忆', canEdit: false,
    accessCount: 7, utility: { uses: 9, successes: 3, failures: 2, failureStreak: 1 }, supersedesEntryId: 'mem:old', ...over } as unknown as N1ReaderItem;
}
function dp(client: Record<string, unknown> = {}) {
  return { client: { getItemProvenance: vi.fn(async () => ({ title: '来源', body: '两跳出处正文' })), ...client } as never,
    openSession: vi.fn(), onLocate: vi.fn(), onLink: vi.fn(), onChange: vi.fn(), onLock: vi.fn() };
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('W3 查阅 2.11 对表补齐 · 原文三态 / 两跳出处 / 记忆链', () => {
  it('阅读 / 原文 / 编辑原文三态切换：原文是原始底稿', () => {
    render(<Document {...dp()} item={doc({ editBodyMarkdown: '原始底稿全文' } as never)} />);
    expect(document.querySelector('.n1k-prose')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '原文' }));
    expect(document.querySelector('.n1k-sourceview')?.textContent).toBe('原始底稿全文');
    fireEvent.click(screen.getByRole('button', { name: '阅读' }));
    expect(document.querySelector('.n1k-sourceview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    expect(screen.getByLabelText('编辑正文')).toBeTruthy();
  });

  it('查阅正文里能看两跳出处', async () => {
    const p = dp();
    render(<Document {...p} item={doc()} />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处' }));
    expect(await screen.findByText('两跳出处正文')).toBeTruthy();
    expect(p.client.getItemProvenance).toHaveBeenCalledWith('doc:a');
  });

  it('记忆详情显示引用/成功/失败与被取代链入口', () => {
    const p = dp();
    render(<Document {...p} item={memory()} />);
    expect(screen.getByText('引用 7 次')).toBeTruthy();
    expect(screen.getByText('成功 3')).toBeTruthy();
    expect(screen.getByText('失败 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看被取代的记忆' }));
    expect(p.onLink).toHaveBeenCalledWith('mem:mem:old');
  });
});

describe('W3 查阅 2.11 对表补齐 · 展开全部 / 断链跳源行 / 缺失快照 / 重命名移动', () => {
  it('目录树有展开全部与收起全部，状态真实生效', async () => {
    const tree = { nodes: [{ path: '资料', name: '资料', children: [{ path: '资料/子', name: '子', children: [], docCount: 1, itemIds: [] }], docCount: 0, itemIds: [] }],
      items: [], stats: { all: 0, vault: 0, feishu: 0, memory: 0, function: 0 }, tags: [], scopeKinds: [], statuses: [] };
    const client = { getKnowledgeTree: vi.fn(async () => tree), listReaderItems: vi.fn(async () => []), getReaderItem: vi.fn(async () => { throw new Error('none'); }) } as never;
    render(<Reader {...{ client, openSession: vi.fn(), query: '', initialSide: 'knowledge', locked: false, onLock: vi.fn(), onLocate: vi.fn(), onChange: vi.fn() }} />);
    fireEvent.click(screen.getByRole('button', { name: '目录与筛选' }));
    await screen.findByRole('button', { name: '收起全部' });
    expect(await screen.findByText('子')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '收起全部' }));
    expect(screen.queryByText('子')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开全部' }));
    expect(await screen.findByText('子')).toBeTruthy();
  });

  it('断链检查「打开原文」带 lineNo 跳回源行', async () => {
    const client = { checkKnowledgeBrokenLinks: vi.fn(async () => [{ docId: 'doc-1', docTitle: '断链文', docRelPath: '资料/断链.md', lineNo: 7, targetRaw: '缺失目标', resolution: 'missing', candidates: [] }]) } as never;
    const onOpen = vi.fn();
    render(<VaultGovernance client={client} onChanged={vi.fn()} onOpenItem={onOpen} />);
    fireEvent.click(screen.getByRole('button', { name: /书房治理/ }));
    fireEvent.click(screen.getByRole('button', { name: '断链检查' }));
    fireEvent.click(screen.getByRole('button', { name: '检查断链' }));
    await screen.findByText('断链文');
    fireEvent.click(screen.getByRole('button', { name: '打开原文' }));
    expect(onOpen).toHaveBeenCalledWith('doc:doc-1', 7);
  });

  it('缺失文档有快照还原入口，走 w3 新路由', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: [
      { docId: 'd1', relPath: '资料/缺失.md', title: '缺失稿', currentVersion: 2, missingSince: '2026-12-20', hasSnapshot: true, lastCheckedAt: null },
    ] }) }));
    vi.stubGlobal('fetch', fetchMock);
    render(<VaultGovernance client={{}} onChanged={vi.fn()} onOpenItem={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /书房治理/ }));
    fireEvent.click(screen.getByRole('button', { name: '缺失文档' }));
    fireEvent.click(screen.getByRole('button', { name: '查看缺失文档' }));
    await screen.findByText('缺失稿');
    fireEvent.click(screen.getByRole('button', { name: '快照还原' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/superfish/api/n1/knowledge/w3/missing-docs/d1/restore', expect.objectContaining({ method: 'POST' })));
  });

  it('重命名移动走 w3 新路由并回填新路径', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, data: { ...doc(), sourceFilePath: '新/路径.md' } }) }));
    vi.stubGlobal('fetch', fetchMock);
    const p = dp();
    render(<Document {...p} item={doc()} />);
    fireEvent.click(screen.getByRole('button', { name: '更多操作' }));
    fireEvent.click(screen.getByRole('button', { name: '重命名移动' }));
    fireEvent.change(screen.getByLabelText('新相对路径'), { target: { value: '新/路径.md' } });
    fireEvent.click(screen.getByRole('button', { name: '确认移动' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/superfish/api/n1/knowledge/w3/docs/a/move', expect.objectContaining({ method: 'POST' })));
  });
});
