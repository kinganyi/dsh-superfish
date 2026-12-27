// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { StageN1Shell } from '../src/client/stage-n1/shell/index.tsx';
import { classifyReaderEntry } from '../src/client/stage-n1/knowledge/Document.tsx';
import { FiveShellSettingsPage } from '../src/client/stage-n1/shell/ShellFiveBridge.tsx';
import { collectSourceBridges } from '../src/client/stage-n1/knowledge/GraphExtras.tsx';
import { createStageN1Clients } from '../src/client/stage-n1/api-client.ts';
import type { KnowledgeGraphNodeV3, KnowledgeGraphEdgeV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Five-page shell (owner IN-2026-12-27-022)', () => {
  it('renders exactly 5 primary tabs 项目/记忆/BOT/进化/设置 without top tri-view switcher and brand click triggers egg callback', () => {
    const clients = createStageN1Clients({ fetchImpl: vi.fn() });
    const onEgg = vi.fn();
    render(createElement(StageN1Shell, {
      pages: {
        ProjectPage: () => <div>项目内容</div>,
        KnowledgePage: () => <div>记忆内容</div>,
        BotPage: () => <div>BOT内容</div>,
      },
      projectClient: clients.projectClient,
      knowledgeClient: clients.knowledgeClient,
      botClient: clients.botClient,
      openSession: vi.fn(),
      evolutionPage: <div>进化内容</div>,
      settingsPage: <div>设置内容</div>,
      onOpenSelfHome: onEgg,
    } as never));

    const tabs = screen.getAllByRole('tab').map(t => t.textContent);
    expect(tabs).toEqual(['项目', '记忆', 'BOT', '进化', '设置']);
    fireEvent.click(screen.getByRole('tab', { name: '进化' }));
    expect(screen.getByText('进化内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: '设置' }));
    expect(screen.getByText('设置内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '唤醒超级肥鱼' }));
    expect(onEgg).toHaveBeenCalledTimes(1);
  });

  it('classifyReaderEntry handles real id prefixes correctly (doc/mem/proposal/skill/folder)', () => {
    expect(classifyReaderEntry({ id: 'doc:abc', side: 'knowledge', category: '技术' })).toEqual({
      kind: 'doc', rawId: 'abc', showVaultTools: true, showMemoryRelations: false,
    });
    expect(classifyReaderEntry({ id: 'mem:e1', side: 'memory', category: '教训' })).toEqual({
      kind: 'memory', rawId: 'e1', showVaultTools: false, showMemoryRelations: true,
    });
    expect(classifyReaderEntry({ id: 'proposal:p1', side: 'memory', category: '待核对记忆' })).toEqual({
      kind: 'memory', rawId: 'p1', showVaultTools: false, showMemoryRelations: false,
    });
    expect(classifyReaderEntry({ id: 'skill:f1', side: 'memory', category: '职能' })).toEqual({
      kind: 'skill', rawId: 'f1', showVaultTools: false, showMemoryRelations: false,
    });
    expect(classifyReaderEntry({ id: 'folder:dir1', side: 'knowledge', category: '目录' }).showVaultTools).toBe(false);
  });

  it('collectSourceBridges draws real cross-side bridge from memory meta.sourceRefs to doc readerRef', () => {
    const nodes = [
      { id: 'doc:d1', side: 'knowledge', kind: 'doc', readerRef: 'doc:d1', title: '文档1', meta: {} },
      { id: 'memory:m1', side: 'memory', kind: 'memory', readerRef: 'mem:m1', title: '记忆1', sourceRefs: ['doc:d1'], meta: { sourceRefs: ['doc:d1'] } },
    ] as unknown as KnowledgeGraphNodeV3[];
    const bridges = collectSourceBridges(nodes, [] as KnowledgeGraphEdgeV3[]);
    expect(bridges).toHaveLength(1);
    expect(bridges[0].knowledgeId).toBe('doc:d1');
    expect(bridges[0].memoryId).toBe('memory:m1');
  });
});

describe('FiveShellSettingsPage capability authorization (IN-021/022)', () => {
  it('collects real L0/L1 ids from layers and posts batch-toggle, showing honest updated/total note', async () => {
    const calls: Array<{ url: string; body?: unknown }> = [];
    const fakeFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.includes('/capabilities/layers')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { layers: { L0: { items: [{ id: 'cap-a' }] }, L1: { items: [{ capabilityId: 'cap-b' }] } } } }) } as Response;
      }
      if (url.includes('/capabilities/batch-toggle')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { enabled: true, updated: 2, total: 2, failed: [] } }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { ok: true } }) } as Response;
    });
    vi.stubGlobal('fetch', fakeFetch);

    render(createElement(FiveShellSettingsPage, { isActive: false }));
    fireEvent.click(screen.getByRole('button', { name: /一键全能力授权/ }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('成功开启 2/2 项'));
    const bt = calls.find(c => c.url.includes('/capabilities/batch-toggle'));
    expect(bt?.body).toEqual({ capabilityIds: ['cap-a', 'cap-b'], enabled: true });
    vi.unstubAllGlobals();
  });

  it('shows role=alert and never fakes success when batch-toggle fails', async () => {
    const fakeFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/capabilities/layers')) {
        return { ok: true, status: 200, json: async () => ({ ok: true, data: { layers: { L0: { items: [{ id: 'cap-a' }] } } } }) } as Response;
      }
      if (url.includes('/capabilities/batch-toggle')) {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: '后端模拟授权失败' } }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { ok: true } }) } as Response;
    });
    vi.stubGlobal('fetch', fakeFetch);
    render(createElement(FiveShellSettingsPage, { isActive: false }));
    fireEvent.click(screen.getByRole('button', { name: /一键全能力授权/ }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('后端模拟授权失败'));
    expect(screen.queryByRole('status')).toBeNull();
    vi.unstubAllGlobals();
  });
});
