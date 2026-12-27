// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import type { CSSProperties } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectateMarkdown } from '../src/client/spectate/SpectateMarkdown.tsx';
import { SpectateWindow } from '../src/client/spectate/SpectateWindows.tsx';
import type { SpectateManager } from '../src/client/spectate/manager.ts';
import type { SpectateWindowState } from '../src/client/spectate/types.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function directTextElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('*')].filter((element) =>
    [...element.childNodes].some((node) => node.nodeType === 3 && (node.textContent ?? '').trim().length > 0),
  );
}

function fontSizeOf(element: HTMLElement): number {
  const inline = Number.parseFloat(element.style.fontSize);
  if (Number.isFinite(inline)) return inline;
  const computed = Number.parseFloat(globalThis.getComputedStyle(element).fontSize);
  return Number.isFinite(computed) ? computed : 0;
}

function makeWindowState(blocks: SpectateWindowState['blocks']): SpectateWindowState {
  return {
    sessionId: 'spectate-test',
    title: '测试会话',
    x: 0,
    y: 0,
    width: 400,
    height: 360,
    z: 1,
    collapsed: false,
    pinned: false,
    follow: false,
    loadState: 'ready',
    errorMessage: null,
    blocks,
    status: { phase: 'idle', label: '空闲' },
    revision: 1,
    sending: false,
    sendReceipt: null,
    sendReceiptOk: null,
    revealedStartIndex: 0,
    revealedUnitCount: blocks.length,
    hasMore: false,
    loadingOlder: false,
    previewActive: false,
  };
}

const manager = {
  toggleFollow: vi.fn(),
  requestOlder: vi.fn(() => false),
} as unknown as SpectateManager;

describe('SpectateMarkdown 暗底富文本可读性', () => {
  it('去掉标题、强调、代码、列表和分隔线的裸 Markdown 符号', () => {
    const text = ['### 四、标题', '**重点** 与 `code`', '1. 第一条', '- 要点', '---', '**多段嵌套**'].join('\n');
    const { container } = render(<SpectateMarkdown text={text} />);
    const root = container.firstElementChild as HTMLElement;
    const content = root.textContent ?? '';

    expect(content).not.toContain('###');
    expect(content).not.toContain('**');
    expect(content).not.toContain('---');
    expect(content).not.toContain('`');
    expect(root.querySelector('strong')?.textContent).toBe('重点');
    expect(content).toContain('多段嵌套');
    expect(root.querySelector('ol')).toBeNull();
    expect([...root.querySelectorAll('span')].some((span) => span.textContent === '1.')).toBe(true);
    expect(content).toContain('第一条');
  });

  it('图片、链接、任务列表只生成文本和 span，不生成任何控件', () => {
    const text = '![图](https://x/y.png) [链接](https://x)\n- [x] 任务';
    const { container } = render(<SpectateMarkdown text={text} />);
    const root = container.firstElementChild as HTMLElement;

    expect(root.textContent).toContain('[图片：图]');
    expect(root.textContent).toContain('链接');
    expect(root.textContent).toContain('■ 任务');
    expect(root.querySelectorAll('button, input, textarea, select, a, img')).toHaveLength(0);
  });

  it('根容器和所有带直接文字的叶子元素字号均不小于 15px', () => {
    const text = ['# 标题', '**重点** `code`', '| 名称 | 状态 |', '| --- | --- |', '| 一 | 二 |', '> 引用'].join('\n');
    const { container } = render(<SpectateMarkdown text={text} />);
    const root = container.firstElementChild as HTMLElement;

    expect(fontSizeOf(root)).toBeGreaterThanOrEqual(15);
    for (const element of directTextElements(root)) {
      expect(fontSizeOf(element)).toBeGreaterThanOrEqual(15);
    }
  });

  it('fenced 代码块原样保留井号注释，不当作标题解析', () => {
    const { container } = render(<SpectateMarkdown text={'```python\n# 这是 Python 注释\nprint("ok")\n```'} />);
    const root = container.firstElementChild as HTMLElement;

    expect(root.textContent).toContain('# 这是 Python 注释');
    expect(root.querySelector('h1, h2, h3, h4, h5, h6')).toBeNull();
    expect(root.querySelector('div')?.textContent).toContain('# 这是 Python 注释');
  });

  it('脚本尖括号按纯文本显示，文档中没有 script 节点', () => {
    const { container } = render(<SpectateMarkdown text={'<script>alert(1)</script>'} />);
    const root = container.firstElementChild as HTMLElement;

    expect(root.textContent).toBe('<script>alert(1)</script>');
    expect(document.querySelector('script')).toBeNull();
  });

  it('maxLines 只收敛视觉行数，DOM 仍保留思考正文结尾', () => {
    const ending = '思考正文最后一段结尾文字';
    const { container } = render(<SpectateMarkdown tone="secondary" maxLines={4} text={`${'长内容 '.repeat(120)}${ending}`} />);
    const root = container.firstElementChild as HTMLElement;
    const style = root.style as CSSProperties & { webkitLineClamp?: string };

    expect(style.display).toBe('-webkit-box');
    expect(style.webkitLineClamp ?? root.style.getPropertyValue('-webkit-line-clamp')).toBe('4');
    expect(root.style.overflow).toBe('hidden');
    expect(root.textContent).toContain(ending);
    expect(root.querySelectorAll('button, input, textarea, select, a, img')).toHaveLength(0);
  });

  it('SpectateWindows 的 assistant、user、reasoning 与 tool 块均渲染为 Markdown 富文本', () => {
    const { container } = render(
      <SpectateWindow
        manager={manager}
        windowState={makeWindowState([
          { kind: 'assistant', id: 'assistant', text: '**AI 回复**', streaming: false },
          { kind: 'user', id: 'user', text: '用户原话 `code`' },
          { kind: 'reasoning', id: 'reasoning', text: '思考内容 '.repeat(30), streaming: false },
          {
            kind: 'tool',
            id: 'tool',
            callId: 'call',
            name: 'read_file',
            argsSummary: '{"path":"a.txt"}',
            status: 'ok',
            resultSummary: '**工具结果**',
          },
        ])}
      />,
    );
    const root = container.querySelector('[data-spectate-window="spectate-test"]') as HTMLElement;

    expect(root.textContent).toContain('AI 回复');
    expect(root.textContent).toContain('用户原话 code');
    expect(root.textContent).toContain('思考内容');
    expect(root.textContent).toContain('工具结果');
    expect(root.querySelector('[data-spectate-block="reasoning"] [style*="-webkit-line-clamp"]')).toBeTruthy();
    expect(root.querySelectorAll('button, input, textarea, select, a, img')).toHaveLength(0);
  });
});

