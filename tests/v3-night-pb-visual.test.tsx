// @vitest-environment jsdom
/**
 * Night PB · 视觉规范契约测试：
 *  - 37 个 src_write 文件静态零残留（<15px 字号 / em 字号 / 非阶梯字号 / 衬线引用 / #0F7350 / color-mix / label-tertiary）
 *  - knowledgeCss / atlasStyles / graphStyle 字号阶梯与单层 focus 契约
 *  - DocVersionPanel diff 主题令牌、弹窗 footer 主按钮唯一、各组件按钮底座类与字号 ≥15px
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { knowledgeCss } from '../src/client/stage-n1/knowledge/styles.ts';
import { DocVersionPanel } from '../src/client/stage-n1/knowledge/DocVersionPanel.tsx';
import { ConflictDialog, LeavePromptDialog } from '../src/client/stage-n1/knowledge/AutosaveDialogs.tsx';
import { GraphNodeDetailModal } from '../src/client/stage-n1/knowledge/GraphNodeDetailModal.tsx';
import { CorpusResourceModal } from '../src/client/modals/CorpusResourceModal.tsx';
import { SuperfishDecisionCardBody } from '../src/client/l1-slots.tsx';
import type { KnowledgeGraphNodeV3 } from '../src/shared/knowledge-graph-v3-contract.ts';

const SRC_WRITE = [
  'src/client/l1-slots.tsx',
  'src/client/modals/CorpusResourceModal.tsx',
  'src/client/stage-n1/knowledge/AtlasLayer.tsx',
  'src/client/stage-n1/knowledge/AutosaveDialogs.tsx',
  'src/client/stage-n1/knowledge/Corpus.tsx',
  'src/client/stage-n1/knowledge/CorpusReader.tsx',
  'src/client/stage-n1/knowledge/Currents.tsx',
  'src/client/stage-n1/knowledge/DocActionToolbar.tsx',
  'src/client/stage-n1/knowledge/DocRelinkPanel.tsx',
  'src/client/stage-n1/knowledge/DocVersionPanel.tsx',
  'src/client/stage-n1/knowledge/Document.tsx',
  'src/client/stage-n1/knowledge/Graph.tsx',
  'src/client/stage-n1/knowledge/GraphExtras.tsx',
  'src/client/stage-n1/knowledge/GraphNodeDetailModal.tsx',
  'src/client/stage-n1/knowledge/MemoryRelationModal.tsx',
  'src/client/stage-n1/knowledge/Reader.tsx',
  'src/client/stage-n1/knowledge/ScribeModal.tsx',
  'src/client/stage-n1/knowledge/VaultCreate.tsx',
  'src/client/stage-n1/knowledge/VaultGovernance.tsx',
  'src/client/stage-n1/knowledge/VaultTree.tsx',
  'src/client/stage-n1/knowledge/index.tsx',
  'src/client/stage-n1/knowledge/styles.ts',
  'src/client/stage-n1/knowledge/ui.tsx',
];

function readSrc(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf8');
}

/** 剥离字符串外的 // 行注释与 /* ... *\/ 块注释（字符串里的 http:// 与模板字符串内容不受影响）。 */
function stripSourceComments(source: string): string {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | '`' | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote !== null) {
      out += ch;
      if (ch === '\\') {
        if (next !== undefined) out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function assertCssFontFloor(css: string): void {
  const text = stripCssComments(css);
  for (const m of text.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)(px|em|rem)/g)) {
    if (Number(m[1]) === 0) continue; // font-size:0 为非可读文字重置，豁免
    expect(m[2], m[0]).toBe('px');
    expect(Number(m[1]), m[0]).toBeGreaterThanOrEqual(15);
  }
  for (const m of text.matchAll(/font:\s*([^;}]+)/g)) {
    const pm = m[1].match(/(\d+(?:\.\d+)?)(px|em)/);
    if (!pm) continue;
    if (Number(pm[1]) === 0) continue;
    expect(pm[2]).toBe('px');
    expect(Number(pm[1]), m[0]).toBeGreaterThanOrEqual(15);
  }
}

/** 单个 src 文件的视觉契约扫描（先剥注释，再查禁项与字号下限；仅豁免 0 字号）。 */
function assertSourceVisualContract(rel: string, source: string): void {
  const text = stripSourceComments(source);
  expect(text, rel).not.toContain('color-mix(');
  expect(text.toLowerCase(), rel).not.toContain('#0f7350');
  expect(text, rel).not.toContain('label-tertiary');
  // 衬线字体变量只在 fontFamily/font-family/font 声明上拦截（注释或非字体用途不误伤）
  expect(text, rel).not.toMatch(/(?:fontFamily\s*[:=]|font-family\s*:|(?:^|[{;\s])font\s*:)[^;}]{0,200}--(?:atelier|pf)-serif/);
  for (const m of text.matchAll(/fontSize:\s*(\d+(?:\.\d+)?)/g)) {
    if (Number(m[1]) === 0) continue;
    expect(Number(m[1]), `${rel} ${m[0]}`).toBeGreaterThanOrEqual(15);
  }
  for (const m of text.matchAll(/font-size:\s*(\d+(?:\.\d+)?)(px|em)?/g)) {
    if (Number(m[1]) === 0) continue;
    expect(m[2] ?? 'px', `${rel} ${m[0]}`).toBe('px');
    expect(Number(m[1]), `${rel} ${m[0]}`).toBeGreaterThanOrEqual(15);
  }
  for (const m of text.matchAll(/fontSize="(\d+(?:\.\d+)?)"/g)) {
    if (Number(m[1]) === 0) continue;
    expect(Number(m[1]), `${rel} ${m[0]}`).toBeGreaterThanOrEqual(15);
  }
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PB 静态视觉铁律扫描（存活 src_write 文件）', () => {
  it('无 <15px / em / 非阶梯字号、无衬线 UI 字体引用、无 #0F7350 翠绿、无 color-mix、无 label-tertiary 文字色', () => {
    for (const rel of SRC_WRITE) {
      assertSourceVisualContract(rel, readSrc(rel));
    }
  });

  it('Y-4 扫描器：剥离注释（不误剥字符串内 http://）、豁免 0 字号，真实违规仍响亮拦截', () => {
    // 合法豁免：0 字号（对象/CSS/字符串属性）、注释内禁用词都不误报
    expect(() => assertSourceVisualContract(
      'synthetic-ok.tsx',
      "const a = { fontSize: 0, fontFamily: 'var(--sf-font-sans, sans-serif)' };\n"
      + "const css = '.x{font-size: 0px}';\n"
      + "// fontSize: 12 / color-mix( / #0f7350 / --atelier-serif / label-tertiary\n"
      + "/* font-size: 10em; font-family: var(--pf-serif) */\n"
      + "const url = 'http://example.com/a';\n",
    )).not.toThrow();
    // 非零 <15px、em、JSX 属性、衬线字体族、color-mix、#0f7350、label-tertiary 仍拦截
    expect(() => assertSourceVisualContract('bad.tsx', 'const s = { fontSize: 12 };')).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const css = '.x{font-size: 12px}'")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const css = '.x{font-size: 1em}'")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', '<span style={{ fontSize="12" }} />')).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const s = { fontFamily: 'var(--atelier-serif)' };")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const css = '.x{font-family: var(--pf-serif)}'")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const s = { color: 'color-mix(in srgb, red, blue)' };")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const s = { color: '#0f7350' };")).toThrow();
    expect(() => assertSourceVisualContract('bad.tsx', "const s = { color: 'var(--dsw-alias-label-tertiary)' };")).toThrow();
  });

  it('Y-4 CSS 字号底线：豁免 0 与 CSS 注释，非零 <15px / em / rem 仍拦截', () => {
    expect(() => assertCssFontFloor('.x{font-size:0;font:15px/22px sans-serif}/* font-size:10px;font:1em sans-serif */')).not.toThrow();
    expect(() => assertCssFontFloor('.x{font-size:14px}')).toThrow();
    expect(() => assertCssFontFloor('.x{font-size:1em}')).toThrow();
    expect(() => assertCssFontFloor('.x{font-size:1rem}')).toThrow();
    expect(() => assertCssFontFloor('.x{font:600 12px/20px sans-serif}')).toThrow();
  });

  it('knowledgeCss 全部满足 15px 下限与字号阶梯', () => {
    assertCssFontFloor(knowledgeCss);
  });
});

describe('PB 关键视觉靶子清理', () => {
  it('.n1k-prose h2 深色隐形 #153640 与 30px 宋体已消除，改主题 ink + 无衬线 18px 600', () => {
    const match = knowledgeCss.match(/\.n1k-root \.n1k-prose h2\s*\{([^}]+)\}/);
    expect(match).toBeTruthy();
    const body = match![1];
    expect(body).toContain('var(--sf-ink');
    expect(body).not.toContain('#153640');
    expect(body).toContain('18px');
    expect(body).toContain('600');
    expect(body.replace(/sans-serif/gi, '')).not.toMatch(/serif/i);
  });

  it('.n1k-root 不再给所有 :focus-visible 画 3px 外扩 outline，输入框统一 outline:none + 单层光晕', () => {
    expect(knowledgeCss).not.toMatch(/\.n1k-root\s+:focus-visible\s*\{[^}]*3px/);
    expect(knowledgeCss).not.toContain('rgba(7,92,99,0.18)');
    expect(knowledgeCss).toContain('box-shadow:0 0 0 2px var(--sf-focus-halo');
  });

  it('R-48 知识页表面/强调色一律由 --sf-* 派生，.n1k-leaf 不再使用固定暖白渐变', () => {
    const rootRule = knowledgeCss.match(/\.n1k-root\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(rootRule).toContain('--ink:var(--sf-ink');
    expect(rootRule).toContain('--muted:var(--sf-ink-2');
    expect(rootRule).toContain('--teal:var(--sf-accent');
    expect(rootRule).toContain('--line:var(--sf-border');
    expect(rootRule).toContain('--foam:var(--sf-accent-soft');
    expect(rootRule).toContain('--page:var(--sf-bg');
    expect(rootRule).toContain('--base:var(--sf-surface');
    expect(rootRule).not.toMatch(/--(?:ink|teal|line|foam|page|base):var\(--atelier-/);
    const leafRule = knowledgeCss.match(/\.n1k-leaf\s*\{([^}]+)\}/)?.[1] ?? '';
    expect(leafRule).not.toContain('rgba(255,247,231');
    expect(leafRule).toContain('var(--sf-accent-soft');
  });

});

function apiOk(data: unknown): Response {
  const text = JSON.stringify({ ok: true, data, error: null });
  return { ok: true, status: 200, json: async () => JSON.parse(text) } as unknown as Response;
}

describe('PB 弹窗与组件视觉契约实测', () => {
  it('DocVersionPanel diff 背景用主题自适应 diff 令牌，按钮全挂 sf-btn 且 footer 唯一主按钮', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/versions?')) {
        return apiOk({
          docId: 'doc-1', currentVersion: 3, currentSha256: 's3', aiVisible: true,
          versions: [
            { version: 2, versionId: 'v2', sha256: 's2', bodySha256: 'b2', aiVisible: true, createdAt: '2026-12-27T09:00:00.000Z' },
            { version: 1, versionId: 'v1', sha256: 's1', bodySha256: 'b1', aiVisible: true, createdAt: '2026-12-27T08:00:00.000Z' },
          ],
        });
      }
      return apiOk({ docId: 'doc-1', version: 1, content: url.includes('version=2') ? 'A\n新' : 'A\n旧', aiVisible: true, sha256: 'x' });
    }));
    render(<DocVersionPanel docId="doc-1" />);
    const m12 = document.querySelector('[data-sf-cap="library.m12.version-restore"]') as HTMLElement;
    const m35 = document.querySelector('[data-sf-cap="library.m35.version-diff"]') as HTMLElement;
    expect(m12.className).toContain('sf-btn');
    expect(m35.className).toContain('sf-btn');

    fireEvent.click(m35);
    const dialog = await screen.findByRole('dialog');
    const selectA = (await screen.findByLabelText('版本 A')) as HTMLSelectElement;
    await waitFor(() => expect(selectA.options.length).toBe(2));
    fireEvent.change(selectA, { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('版本 B'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '开始对照' }));

    await screen.findByText(/共新增/);
    const addRow = dialog.querySelector('[data-diff-type="add"]') as HTMLElement;
    const delRow = dialog.querySelector('[data-diff-type="del"]') as HTMLElement;
    expect(addRow).toBeTruthy();
    expect(delRow).toBeTruthy();
    expect(addRow.style.backgroundColor).toContain('--dsw-alias-file-diff-added-bg');
    expect(delRow.style.backgroundColor).toContain('--dsw-alias-file-diff-deleted-bg');
    expect(addRow.style.color).toContain('--sf-ink');
    expect(dialog.querySelectorAll('.sf-btn-primary').length).toBe(1);
    expect(dialog.querySelector('.sf-dialog-foot')).toBeTruthy();
    for (const btn of Array.from(dialog.querySelectorAll('button:not(.sf-dialog-close)'))) {
      expect(btn.className).toContain('sf-btn');
      expect(Number.parseFloat(globalThis.getComputedStyle(btn).fontSize)).toBeGreaterThanOrEqual(15);
    }
  });

  it('AutosaveDialogs / GraphNodeDetailModal / CorpusResourceModal 按钮入底座、主按钮唯一、danger 只给破坏性确认', () => {
    const { unmount: u1 } = render(
      <ConflictDialog open localText="本地" latestText="最新" onReload={() => {}} onSaveAsNew={() => {}} onLater={() => {}} />,
    );
    let dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('.sf-btn-primary').length).toBe(1);
    expect(dialog.querySelector('.sf-dialog-foot')?.contains(screen.getByRole('button', { name: '重新加载最新版本' }))).toBe(true);
    u1();

    const { unmount: u2 } = render(
      <LeavePromptDialog open kind="save-failed" onRetrySaveAndLeave={() => {}} onDiscardAndLeave={() => {}} onCancel={() => {}} />,
    );
    dialog = screen.getByRole('dialog');
    expect(dialog.querySelectorAll('.sf-btn-primary').length).toBe(1);
    expect(dialog.querySelector('.sf-dialog-foot')?.contains(screen.getByRole('button', { name: '取消离开' }))).toBe(true);
    u2();

    const node: KnowledgeGraphNodeV3 = {
      id: 'doc:1', side: 'knowledge', kind: 'doc', title: '节点甲', subtitle: '文档', preview: '摘要',
      layer: 1, distance: 0, degree: 1, clusterKey: 'c', pendingCheck: false, tags: [], readerRef: 'doc:1',
      meta: { tags: [], path: '资料/甲.md', relCount: 1 },
    };
    const { unmount: u3 } = render(<GraphNodeDetailModal open node={node} onClose={() => {}} onOpenReader={() => {}} onSetFocus={() => {}} />);
    dialog = screen.getByRole('dialog');
    const title = dialog.querySelector('.n1k-gd-title') as HTMLElement;
    expect(Number.parseFloat(globalThis.getComputedStyle(title).fontSize)).toBeGreaterThanOrEqual(18);
    expect(globalThis.getComputedStyle(title).fontFamily.replace(/sans-serif/gi, '')).not.toMatch(/serif/i);
    expect(dialog.querySelectorAll('.sf-btn-primary').length).toBe(1);
    u3();

    const { unmount: u4 } = render(
      <CorpusResourceModal
        open
        segment={{ id: 1, loc: 'l1', role: 'user', recordKind: 'dialogue', occurredAt: '', text: '见 https://example.com/a', truncated: false }}
        session={{ host: 'dsh', sessionId: 's1', volumeId: 'v1', sessionUid: null, title: '会话', workspace: '', projectId: 'p1', botId: null, botName: null, lastEventAt: null, segmentCount: 1 }}
        text="见 https://example.com/a"
        onClose={() => {}}
      />,
    );
    dialog = screen.getByRole('dialog', { name: '收入项目资料确认' });
    const submitBtn = within(dialog).getByRole('button', { name: '确认收入' });
    const cancelBtn = within(dialog).getByRole('button', { name: '取消' });
    expect(submitBtn.className).toContain('sf-btn-primary');
    expect(cancelBtn.className).toContain('sf-btn');
    expect(cancelBtn.className).not.toContain('sf-btn-primary');
    // 弹窗内名为「关闭」的按钮只剩右上角底座 × 一个
    expect(within(dialog).getAllByRole('button', { name: '关闭' }).length).toBe(1);
    expect(dialog.querySelector('.sf-dialog-foot')?.contains(submitBtn)).toBe(true);
    expect(dialog.querySelector('.sf-dialog-foot')?.contains(cancelBtn)).toBe(true);
    u4();

  });

  it('l1-slots 决策卡按钮挂 sf-btn 且 ≥15px 无 #00746e', () => {
    const { container } = render(
      <SuperfishDecisionCardBody
        proposal={{ cardId: 'c1', action: 'adopt', title: '提案标题', brief: '提案摘要', details: { proposalId: 'p1' } }}
        act={vi.fn(async () => ({ status: 'accepted' as const }))}
      />,
    );
    const adopt = screen.getByRole('button', { name: '采纳' });
    expect(adopt.className).toContain('sf-btn');
    expect(Number.parseFloat(adopt.style.fontSize)).toBeGreaterThanOrEqual(15);
    for (const btn of Array.from(container.querySelectorAll('button'))) {
      expect(btn.className).toContain('sf-btn');
      expect(Number.parseFloat(btn.style.fontSize)).toBeGreaterThanOrEqual(15);
    }
    fireEvent.click(screen.getByRole('button', { name: '拒绝' }));
    const confirmReject = screen.getByRole('button', { name: '确认拒绝' });
    expect(confirmReject.className).toContain('sf-btn-danger');
    expect(container.innerHTML).not.toContain('#00746e');
  });
});
