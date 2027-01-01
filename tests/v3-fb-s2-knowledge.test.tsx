// @vitest-environment jsdom
/**
 * FB-S2 R-10 / R-12 / R-13 / R-17 / R-18 回归：
 * - R-10 图谱选项下拉：标准 SVG 下箭头 + 去掉「来源桥线」
 * - R-13 记忆顶栏不再常驻「待核对 N」
 * - R-18 二级页签接入共享 subnav 样式、图标统一 20
 * - R-17 语料卡片 grid 行高不被压扁
 * - R-12 查阅「查看出处」三态互斥、正文不被压塌、出处结构化分行
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Graph, INITIAL_GRAPH_VIEW } from '../src/client/stage-n1/knowledge/Graph.tsx';
import { GRAPH_THEME_CSS } from '../src/client/stage-n1/knowledge/GraphExtras.tsx';
import { Document } from '../src/client/stage-n1/knowledge/Document.tsx';
import KnowledgePage from '../src/client/stage-n1/knowledge/index.tsx';
import { knowledgeCss } from '../src/client/stage-n1/knowledge/styles.ts';
import type { KnowledgeApiClient, N1ReaderItem } from '../src/shared/stage-n1-contracts.ts';
import type { KnowledgeGraphNodeV3, N1KnowledgeGraphPayloadV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const SHA = 'a'.repeat(64);

function docItem(over: Partial<N1ReaderItem> = {}): N1ReaderItem {
  return {
    id: 'doc:a', side: 'knowledge', title: '镜头清单', category: '笔记', versionLabel: 'v2', directory: '资料',
    bodyMarkdown: '正文内容', relatedIds: [], relatedTitles: [], tags: [], sourceFilePath: '资料/清单.md',
    sourceSessionId: null, sourceSessionTitle: null, provenanceText: null, updatedAt: '2026-12-14', canEdit: true,
    version: 2, sha256: SHA, ...over,
  };
}

function documentProps(client: Record<string, unknown>) {
  return {
    client: client as never, item: docItem(), openSession: vi.fn(), onLocate: vi.fn(), onLink: vi.fn(),
    onChange: vi.fn(), onLock: vi.fn(),
  };
}

function graphNode(side: 'knowledge' | 'memory', index: number): KnowledgeGraphNodeV3 {
  return {
    id: `${side}:${index}`, side, kind: side === 'knowledge' ? 'doc' : 'memory',
    title: `${side === 'knowledge' ? '知识' : '记忆'}节点${index}`, subtitle: side, preview: '节点摘要',
    layer: 1, distance: 0, degree: 0, clusterKey: `${side}-cluster`, pendingCheck: false, tags: ['图谱'],
    readerRef: `${side === 'knowledge' ? 'doc' : 'mem'}:${index}`,
    meta: { tags: ['图谱'], path: `${side}/${index}.md`, relCount: 0 },
  };
}

function graphPayload(): N1KnowledgeGraphPayloadV3 {
  const nodes = [graphNode('knowledge', 0), graphNode('memory', 0)];
  return {
    knowledgeCount: { docs: 1, links: 0 }, memoryCount: { memories: 1, skills: 0 }, nodes, edges: [],
    meta: { truncated: false, totalKnowledgeNodes: 1, totalMemoryNodes: 1, shownKnowledge: 1, shownMemory: 1, layerHistogram: { '1': 2, '2': 0, '3': 0 } },
  };
}

describe('R-10 双图谱「图谱选项」：标准居中 SVG 下箭头，下拉去掉来源桥线', () => {
  it('chevron is a real 16×16 SVG (not the wide Unicode ﹀) and stays inside the option button', () => {
    render(<Graph graph={graphPayload()} client={{} as KnowledgeApiClient} pending={false} locked={false}
      onLock={() => {}} onSelect={() => {}} onRead={() => {}} onReviewed={() => {}} onClearPending={() => {}}
      view={INITIAL_GRAPH_VIEW} onViewChange={() => {}} />);

    const toggle = screen.getByRole('button', { name: '图谱选项' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toContain('图谱选项');
    expect(toggle.textContent).not.toContain('﹀');
    expect(toggle.textContent).not.toContain('▼');
    const chevron = toggle.querySelector('svg');
    expect(chevron).toBeTruthy();
    expect(chevron?.getAttribute('viewBox')).toBe('0 0 16 16');
    expect(chevron?.getAttribute('aria-hidden')).toBe('true');
    const path = chevron?.querySelector('path');
    expect(path?.getAttribute('d')).toBe('M4 6l4 4 4-4');
    expect(path?.getAttribute('stroke')).toBe('currentColor');
    expect(path?.getAttribute('stroke-width')).toBe('1.8');

    // 居中与间距契约来自主题样式（inline-flex + 垂直居中 + gap）。
    const rule = GRAPH_THEME_CSS.match(/\.n1k-graph \.n1k-mapTools \.map-control\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(rule).toContain('display:inline-flex');
    expect(rule).toContain('align-items:center');
    expect(rule).toContain('justify-content:center');
    expect(rule).toContain('gap:6px');

    // 点击后展开的工具栏不再有「来源桥线」，只留主题与标注。
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.queryByRole('button', { name: '来源桥线' })).toBeNull();
    expect(document.querySelector('[data-sf-cap="library.m09.source-bridges"]')).toBeNull();
    const toolbar = screen.getByRole('toolbar', { name: '图谱工具栏' });
    expect(within(toolbar).getByRole('button', { name: '主题：星潮' })).toBeTruthy();
    expect(within(toolbar).getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: '收起标注' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('来源桥线');
  });
});

describe('R-13 / R-18 记忆二级顶栏：去掉「待核对 N」并接入共享 subnav', () => {
  const EMPTY_GRAPH = { nodes: [], edges: [], knowledgeCount: { docs: 0, links: 0 }, memoryCount: { memories: 0, skills: 0 } };
  const EMPTY_TREE = { nodes: [], items: [], stats: { all: 0, vault: 0, feishu: 0, memory: 0, function: 0 }, tags: [], scopeKinds: [], statuses: [] };

  function headerClient() {
    return {
      getKnowledgeGraph: vi.fn(async () => EMPTY_GRAPH),
      getKnowledgeTree: vi.fn(async () => EMPTY_TREE),
      listReaderItems: vi.fn(async () => []),
      getReaderItem: vi.fn(async () => { throw new Error('no-item'); }),
      getItemProvenance: vi.fn(),
      reviewMemoryItem: vi.fn(async () => undefined),
      excerptToMemory: vi.fn(),
      updateReaderDocument: vi.fn(),
      trashReaderItem: vi.fn(),
    } as unknown as KnowledgeApiClient;
  }

  it('no 待核对 header button or retired m26 mark; shared sf-subnav-bar/tab classes, spacer and 20px icons are used', async () => {
    render(<KnowledgePage client={headerClient()} openSession={() => {}} />);
    await waitFor(() => expect(screen.getByLabelText('双图谱')).toBeTruthy());

    const header = document.querySelector('header.n1k-header') as HTMLElement;
    expect(header).toBeTruthy();
    expect(header.classList.contains('sf-subnav-bar')).toBe(true);
    expect(header.querySelector('[data-sf-cap="library.m26.stale-check"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain('library.m26.stale-check');
    expect(document.body.innerHTML).not.toContain('library.m09.source-bridges');
    expect(within(header).queryByRole('button', { name: /待核对/ })).toBeNull();
    // 兜底「只看待核对」只在 pending=true 时出现，默认顶栏不渲染。
    expect(within(header).queryByRole('button', { name: /只看待核对/ })).toBeNull();

    const tabs = ['双图谱', '查阅', '语料', '密码与凭证'].map(name => within(header).getByRole('button', { name }) as HTMLButtonElement);
    for (const tab of tabs) {
      expect(tab.classList.contains('sf-subnav-tab')).toBe(true);
      const icon = tab.querySelector('svg');
      expect(icon?.getAttribute('width')).toBe('20');
      expect(icon?.getAttribute('height')).toBe('20');
    }
    expect(tabs[0].getAttribute('aria-pressed')).toBe('true');
    expect(tabs[1].getAttribute('aria-pressed')).toBe('false');

    // 共享二级导航契约样式已注入页面（不是只挂类名）。
    const styles = Array.from(document.querySelectorAll('style')).map(style => style.textContent ?? '').join('\n');
    expect(styles).toContain('.sf-subnav-bar');
    expect(styles).toContain('.sf-subnav-tab[aria-pressed="true"]');
    expect(styles).toContain('.sf-subnav-spacer');

    // 顶栏 = 左侧 4 页签 + spacer + 右侧操作区（写笔记、搜索框）。
    const spinner = header.querySelector('.sf-subnav-spacer') as HTMLElement;
    const top = header.querySelector('.n1k-top') as HTMLElement;
    expect(spinner).toBeTruthy();
    expect(top).toBeTruthy();
    expect(tabs[3].compareDocumentPosition(spinner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(spinner.compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(top).getByRole('button', { name: '写笔记' })).toBeTruthy();
    expect(top.querySelector('[data-sf-cap="library.m15.scribe"]')).toBeTruthy();
    expect(within(top).getByRole('searchbox', { name: '搜索文档、记忆与职能' })).toBeTruthy();
    expect(top.querySelectorAll('[data-sf-cap]').length).toBe(1);

    // 旧 .n1k-switch 专属规则不应再覆盖共享契约。
    expect(knowledgeCss).not.toContain('.n1k-switch > button');
    expect(knowledgeCss).not.toContain('.n1k-header .n1k-switch');
  });
});

describe('R-17 语料列表卡片行高不被压成扁条', () => {
  it('clist sets grid-auto-rows:max-content, card keeps min-height:fit-content, and inner scrolling survives', () => {
    const clist = knowledgeCss.match(/\.n1k-clist\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(clist).toContain('grid-auto-rows:max-content');
    expect(clist).toContain('overflow:auto');
    expect(clist).toContain('align-content:start');
    const ccard = knowledgeCss.match(/\.n1k-ccard\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(ccard).toContain('min-height:fit-content');
    expect(ccard).toContain('padding:12px');
  });
});

describe('R-12 查阅「查看出处」：三态互斥、不压塌正文、出处干净分行', () => {
  it('read/source/prov share one group; 查看出处 replaces the body in-place before footer and 阅读 restores the prose immediately', async () => {
    const getItemProvenance = vi.fn(async () => ({ title: '原话出处', body: '第一行出处\n第二行出处' }));
    render(<Document {...documentProps({ getItemProvenance })} item={docItem()} />);

    expect(document.querySelector('.n1k-prose')).toBeTruthy();
    const group = screen.getByRole('group', { name: '阅读方式' });
    expect(group.getAttribute('data-sf-cap')).toBe('library.m36.export');
    const readBtn = within(group).getByRole('button', { name: '阅读' });
    const sourceBtn = within(group).getByRole('button', { name: '原文' });
    const provBtn = within(group).getByRole('button', { name: '查看出处' });
    expect(provBtn.getAttribute('data-sf-cap')).toBe('library.m25.provenance-trace');
    expect(readBtn.getAttribute('aria-pressed')).toBe('true');
    expect(sourceBtn.getAttribute('aria-pressed')).toBe('false');
    expect(provBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(provBtn);
    await screen.findByText('第一行出处');
    expect(getItemProvenance).toHaveBeenCalledTimes(1);
    expect(getItemProvenance).toHaveBeenCalledWith('doc:a');
    expect(provBtn.getAttribute('aria-pressed')).toBe('true');
    expect(readBtn.getAttribute('aria-pressed')).toBe('false');

    // 出处视图替代正文区（h2/正文不在 DOM），而非堆在 footer 之后挤压正文。
    expect(document.querySelector('.n1k-prose')).toBeNull();
    expect(screen.queryByRole('heading', { name: '镜头清单' })).toBeNull();
    const provRegion = screen.getByRole('region', { name: '两跳出处' });
    expect(provRegion.classList.contains('n1k-scroll')).toBe(true);
    const article = document.querySelector('article.n1k-document') as HTMLElement;
    expect(provRegion.parentElement).toBe(article);
    const footer = article.querySelector('footer.n1k-foot') as HTMLElement;
    expect(provRegion.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector('.n1k-origin')).toBeNull();

    // 多行 body 拆成独立段落，不折叠成一坨。
    const lines = Array.from(provRegion.querySelectorAll('.n1k-prov-line')).map(node => node.textContent);
    expect(lines).toEqual(['第一行出处', '第二行出处']);
    expect(provRegion.querySelector('.n1k-prov-state')).toBeNull();

    // 点「阅读」立即回到正常正文。
    fireEvent.click(within(group).getByRole('button', { name: '阅读' }));
    expect(document.querySelector('.n1k-prose')).toBeTruthy();
    expect(screen.getByRole('heading', { name: '镜头清单' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: '两跳出处' })).toBeNull();
    expect(within(group).getByRole('button', { name: '阅读' }).getAttribute('aria-pressed')).toBe('true');

    // 原文态与出处态互斥；再次查看出处复用缓存，不重复请求。
    fireEvent.click(within(group).getByRole('button', { name: '原文' }));
    expect(document.querySelector('.n1k-sourceview')?.textContent).toBe('正文内容');
    expect(document.querySelector('.n1k-prose')).toBeNull();
    fireEvent.click(within(group).getByRole('button', { name: '查看出处' }));
    await screen.findByText('第一行出处');
    expect(getItemProvenance).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '返回阅读' }));
    expect(document.querySelector('.n1k-prose')).toBeTruthy();
    expect(screen.queryByRole('region', { name: '两跳出处' })).toBeNull();
  });

  it('structured items render one card per source with relation label, bold title and its own excerpt paragraph', async () => {
    const getItemProvenance = vi.fn(async () => ({
      title: '来源：根条目', body: '旧版合并正文',
      items: [
        { rel: 'root', relLabel: '当前条目', title: '根条目', excerpt: '根条目摘录第一段' },
        { rel: 'derived_from', relLabel: '来源出处', title: '原稿甲', excerpt: '原稿甲里的一句摘录' },
        { rel: 'related_to', relLabel: '相关条目', title: '旁证条目', excerpt: '旁证条目摘录' },
      ],
    }));
    render(<Document {...documentProps({ getItemProvenance })} item={docItem()} />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处' }));
    await screen.findByText('根条目摘录第一段');

    const items = document.querySelectorAll('.n1k-prov-item');
    expect(items).toHaveLength(3);
    expect(items[0].querySelector('.n1k-prov-rel')?.textContent).toBe('当前条目');
    expect(items[0].querySelector('.n1k-prov-itemtitle')?.textContent).toBe('根条目');
    expect(items[0].querySelector('.n1k-prov-excerpt')?.textContent).toBe('根条目摘录第一段');
    expect(items[1].querySelector('.n1k-prov-rel')?.textContent).toBe('来源出处');
    expect(items[1].querySelector('strong')?.textContent).toBe('原稿甲');
    expect(items[1].querySelector('p')?.textContent).toBe('原稿甲里的一句摘录');
    expect(items[2].querySelector('.n1k-prov-rel')?.textContent).toBe('相关条目');
    expect(items[2].querySelector('.n1k-prov-itemtitle')?.textContent).toBe('旁证条目');
    // items 优先；不再把旧版合并 body 混进视图。
    expect(screen.queryByText('旧版合并正文')).toBeNull();
    // 每个摘录只在自己的段落里，不串条。
    expect(document.querySelectorAll('.n1k-prov-excerpt')).toHaveLength(3);
  });

  it('provenance fetch failure stays in the provenance view with retry, and footer/provenance layout CSS is pinned', async () => {
    const getItemProvenance = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ title: '原话出处', body: '恢复后的出处' });
    render(<Document {...documentProps({ getItemProvenance })} item={docItem()} />);
    fireEvent.click(screen.getByRole('button', { name: '查看出处' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('offline');
    expect(document.querySelector('.n1k-prose')).toBeNull();
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    expect(await screen.findByText('恢复后的出处')).toBeTruthy();
    expect(getItemProvenance).toHaveBeenCalledTimes(2);

    const footRule = knowledgeCss.match(/\.n1k-foot\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(footRule).toContain('flex:none');
    expect(knowledgeCss).toMatch(/\.n1k-document \.n1k-prov\s*\{[^}]*padding:16px 24px 24px/);
    expect(knowledgeCss).toMatch(/\.n1k-prov-excerpt\s*\{[^}]*white-space:pre-wrap/);
    expect(knowledgeCss).toMatch(/\.n1k-prov-line\s*\{[^}]*font-size:15px/);
  });
});
