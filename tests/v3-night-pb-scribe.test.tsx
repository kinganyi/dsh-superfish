// @vitest-environment jsdom
/**
 * Night PB · S07 写笔记 ScribeModal 交互简化与视觉契约测试：
 *  - suggestTitleFromBody 纯函数（跳 frontmatter / 代码块 / 空行，剥 Markdown 标记，去非法字符，32 字截断）
 *  - 首行自动建议标题且不覆盖手改；手动清空给「用首行作标题」一键恢复
 *  - 脏稿 onRequestClose 拦截（Esc / × / 取消），二级 confirm 栈顶 Esc 只关确认框
 *  - 目录 datalist 建议 + 自由输入；AI 不可见外发人门与 AI 草稿预览确认保留
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScribeEntryButton, ScribeModal, normalizeNoteTitle, suggestTitleFromBody } from '../src/client/stage-n1/knowledge/ScribeModal.tsx';
import { typographyCssVars } from '../src/client/typography-tokens.ts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) } as unknown as Response;
}

function Harness({ onClosed }: { onClosed?: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>重开笔记</button>
      <ScribeModal open={open} onClose={() => { setOpen(false); onClosed?.(); }} />
    </>
  );
}

const esc = () => fireEvent.keyDown(document, { key: 'Escape' });

/**
 * jsdom 29 不替换 computed font-size 里的 var()（原样返回 "var(--sf-font-body, 15px)"），
 * 但它会按继承计算 custom property（getComputedStyle(el).getPropertyValue('--sf-font-body') === '15px'）。
 * 夹具按产品唯一字号真源 typographyCssVars() 向根注入真实令牌，再把 var() 等价解析为 px；
 * 只有真实计算值 >=15px 才能通过，绝不放宽阈值或跳过可见文本。
 */
const SF_TYPOGRAPHY_TOKENS = typographyCssVars();
const NON_RENDERED_TAGS = new Set(['STYLE', 'SCRIPT', 'HEAD', 'META', 'LINK', 'TITLE', 'NOSCRIPT', 'TEMPLATE', 'BASE']);

function ensureTypographyTokens(): void {
  if (document.querySelector('style[data-test-sf-typography-tokens]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-test-sf-typography-tokens', '');
  style.textContent = `:root{${Object.entries(SF_TYPOGRAPHY_TOKENS).map(([name, value]) => `${name}:${value}`).join(';')}}`;
  document.head.appendChild(style);
}

function resolveCssVars(raw: string, read: (name: string) => string, depth = 0): string {
  if (depth > 8) return '';
  let out = '';
  let cursor = 0;
  for (;;) {
    const start = raw.indexOf('var(', cursor);
    if (start === -1) return `${out}${raw.slice(cursor)}`.trim();
    out += raw.slice(cursor, start);
    let level = 0;
    let end = start + 3;
    for (; end < raw.length; end += 1) {
      if (raw[end] === '(') level += 1;
      else if (raw[end] === ')') {
        level -= 1;
        if (level === 0) break;
      }
    }
    if (end >= raw.length) return `${out}${raw.slice(start)}`.trim();
    const inner = raw.slice(start + 4, end);
    let comma = -1;
    let innerLevel = 0;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '(') innerLevel += 1;
      else if (inner[i] === ')') innerLevel -= 1;
      else if (inner[i] === ',' && innerLevel === 0) {
        comma = i;
        break;
      }
    }
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? '' : inner.slice(comma + 1).trim();
    const replacement = read(name) || fallback;
    out += resolveCssVars(replacement, read, depth + 1);
    cursor = end + 1;
  }
}

/** 真实 px 字号：直出 px 直接用，var(...) 用 jsdom 已计算的 custom property 解析。 */
function resolvedFontPx(el: HTMLElement): number {
  ensureTypographyTokens();
  const computed = globalThis.getComputedStyle(el);
  const raw = (computed.fontSize || el.style.fontSize || '').trim();
  const resolved = resolveCssVars(raw, (name) => computed.getPropertyValue(name).trim());
  const px = /^(\d+(?:\.\d+)?)px$/.exec(resolved);
  return px ? Number.parseFloat(px[1]!) : Number.NaN;
}

/** 全部真实可见文本节点（跳过 STYLE 等非渲染节点与 OPTION）及按钮/输入/下拉/文本域控件。 */
function assertVisibleFontAtLeast15(root: HTMLElement): void {
  ensureTypographyTokens();
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
  let checked = 0;
  for (const el of nodes) {
    if (NON_RENDERED_TAGS.has(el.tagName) || el.tagName === 'OPTION') continue;
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0);
    if (!direct) continue;
    checked += 1;
    const size = resolvedFontPx(el);
    expect(size, `${el.tagName}「${(el.textContent ?? '').slice(0, 20)}」`).toBeGreaterThanOrEqual(15);
    expect(globalThis.getComputedStyle(el).fontFamily.replace(/sans-serif/gi, '')).not.toMatch(/serif/i);
  }
  for (const control of Array.from(root.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), select, textarea'))) {
    checked += 1;
    const label = control.getAttribute('aria-label') ?? (control.textContent ?? '').trim().slice(0, 24);
    expect(resolvedFontPx(control), `${control.tagName}控件「${label}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

describe('S07 suggestTitleFromBody 纯函数', () => {
  it('跳过 frontmatter 与代码围栏，剥掉 # / - / * / > / 序号 / 任务标记', () => {
    expect(suggestTitleFromBody('---\ntags: [会议]\nauthor: A\n---\n\n# 季度复盘\n\n正文')).toBe('季度复盘');
    expect(suggestTitleFromBody('```ts\nconst a = 1;\n```\n\n> - 引用要点')).toBe('引用要点');
    expect(suggestTitleFromBody('1. 第一步计划')).toBe('第一步计划');
    expect(suggestTitleFromBody('* 星号要点')).toBe('星号要点');
    expect(suggestTitleFromBody('- [x] 已完成事项')).toBe('已完成事项');
    expect(suggestTitleFromBody('> ## 嵌套标题')).toBe('嵌套标题');
    expect(suggestTitleFromBody('###无空格标题')).toBe('无空格标题');
  });

  it('剔除文件名非法字符、收敛空白、取前 32 字并 trim', () => {
    const line = '> - 引用要点: 不能含 / \\ : * ? " < > |';
    expect(suggestTitleFromBody(line)).toBe('引用要点 不能含');
    expect(suggestTitleFromBody('# ' + '字'.repeat(40))).toBe('字'.repeat(32));
    expect(suggestTitleFromBody('  带   多个\t空白   ')).toBe('带 多个 空白');
  });

  it('跳过清理后为空的行与分隔线；空输入或纯代码块返回空串；支持 BOM 与 CRLF', () => {
    expect(suggestTitleFromBody('- /\n---\n\n真正标题')).toBe('真正标题');
    expect(suggestTitleFromBody('')).toBe('');
    expect(suggestTitleFromBody('---\na: 1\n---')).toBe('');
    expect(suggestTitleFromBody('```\n# 代码里的标题')).toBe('');
    expect(suggestTitleFromBody('   \n\n')).toBe('');
    expect(suggestTitleFromBody('\uFEFF---\r\na: 1\r\n...\r\n\r\n* 换行标题\r\n第二行')).toBe('换行标题');
  });
});

describe('S07 ScribeModal 标题建议、目录建议与真实保存', () => {
  it('只改正文自动建议标题；手改标题不被后续正文覆盖；手动清空给「用首行作标题」恢复', () => {
    render(<ScribeModal open onClose={() => {}} />);
    const body = screen.getByLabelText('正文 Markdown');
    const title = screen.getByLabelText('标题') as HTMLInputElement;

    fireEvent.change(body, { target: { value: '---\na: 1\n---\n## 首行标题\n正文内容' } });
    expect(title.value).toBe('首行标题');
    expect(screen.queryByRole('button', { name: '用首行作标题' })).toBeNull();

    fireEvent.change(body, { target: { value: '- 更新后的首行\n更多内容' } });
    expect(title.value).toBe('更新后的首行');

    fireEvent.change(title, { target: { value: '我手改的名字' } });
    fireEvent.change(body, { target: { value: '## 新的首行' } });
    expect(title.value).toBe('我手改的名字');

    fireEvent.change(title, { target: { value: '' } });
    fireEvent.change(body, { target: { value: '## 第三版首行\n正文' } });
    expect(title.value).toBe('');
    const restoreBtn = screen.getByRole('button', { name: '用首行作标题' });
    expect(restoreBtn.className).toContain('sf-btn');
    fireEvent.click(restoreBtn);
    expect(title.value).toBe('第三版首行');
    expect(screen.queryByRole('button', { name: '用首行作标题' })).toBeNull();

    fireEvent.change(body, { target: { value: '## 第四版首行' } });
    expect(title.value).toBe('第四版首行');
  });

  it('目录 datalist 提供四项建议且允许自由输入目录；只写正文不填标题即可保存且路径正确（反例：旧版必报请填写笔记标题）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, data: { docId: 'd-scribe' }, error: null }, 201));
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<ScribeModal open onClose={onClose} onSaved={onSaved} />);

    const dirInput = screen.getByLabelText('相对目录') as HTMLInputElement;
    expect(dirInput.value).toBe('笔记');
    const listId = dirInput.getAttribute('list');
    expect(listId).toBeTruthy();
    const datalist = document.getElementById(listId!);
    expect(datalist?.tagName).toBe('DATALIST');
    expect(Array.from(datalist!.querySelectorAll('option')).map((o) => o.getAttribute('value')))
      .toEqual(['笔记', '会议', '项目', '收件箱']);

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '# 自动标题笔记\n正文' } });
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('自动标题笔记');
    fireEvent.change(dirInput, { target: { value: '会议/2026' } });
    fireEvent.click(screen.getByRole('button', { name: '确认保存到书房' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('d-scribe'));
    expect(screen.queryByText('请填写笔记标题')).toBeNull();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/superfish/api/vault/docs');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['aiVisible', 'content', 'relPath']);
    expect(body.relPath).toBe('会议/2026/自动标题笔记.md');
    expect(body.aiVisible).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('ScribeEntryButton 保留唯一 data-sf-cap="library.m15.scribe" 字面量并挂底座按钮类', () => {
    const onClick = vi.fn();
    render(<ScribeEntryButton onClick={onClick} />);
    const buttons = document.querySelectorAll('button[data-sf-cap="library.m15.scribe"]');
    expect(buttons.length).toBe(1);
    expect(buttons[0].textContent).toBe('写笔记');
    expect(buttons[0].className).toContain('sf-btn');
    expect((buttons[0] as HTMLElement).style.fontSize).toBe('15px');
    fireEvent.click(buttons[0]);
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('S07 ScribeModal 脏稿关窗防丢与嵌套 Esc', () => {
  it('正文为空时 Esc 直接关（即便有手填标题或曾自动建议过标题）；footer 取消也直接关', () => {
    const onClosed = vi.fn();
    const { rerender } = render(<ScribeModal open={true} onClose={onClosed} />);
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '临时一句' } });
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('临时一句');
    // 清空正文后正文为空，不算丢正文稿
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '   ' } });
    esc();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeNull();

    onClosed.mockClear();
    rerender(<ScribeModal open={true} onClose={onClosed} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '只有标题没有正文' } });
    esc();
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeNull();
  });

  it('已写正文：Esc 弹确认框 → 再按 Esc 只关确认框且正文不丢 → 继续写 → × 弹确认 → 放弃并关闭才真正关闭', () => {
    const onClosed = vi.fn();
    render(<Harness onClosed={onClosed} />);

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '重要草稿内容' } });
    esc();
    expect(onClosed).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeTruthy();
    expect(screen.getAllByRole('dialog').length).toBe(2);

    // 嵌套栈顶 Esc：只关确认框，编辑器保留
    esc();
    expect(screen.queryByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeNull();
    expect(screen.getByRole('dialog', { name: '写笔记' })).toBeTruthy();
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('重要草稿内容');
    expect(onClosed).not.toHaveBeenCalled();

    // 再 Esc 出确认，点「继续写」保留
    esc();
    fireEvent.click(screen.getByRole('button', { name: '继续写' }));
    expect(screen.queryByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeNull();
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('重要草稿内容');
    expect(onClosed).not.toHaveBeenCalled();

    // footer 取消也被守卫拦截
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '继续写' }));
    expect(onClosed).not.toHaveBeenCalled();

    // 右上角 × 被守卫拦截，确认放弃后关闭
    const editorDialog = screen.getByRole('dialog', { name: '写笔记' });
    fireEvent.click(within(editorDialog).getByRole('button', { name: '关闭' }));
    expect(screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeTruthy();
    expect(onClosed).not.toHaveBeenCalled();

    const confirmDialog = screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' });
    expect(confirmDialog.querySelectorAll('.sf-btn-danger').length).toBe(1);
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '放弃并关闭' }));
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();

    // 重开是全新空白笔记，不串入上次草稿
    fireEvent.click(screen.getByRole('button', { name: '重开笔记' }));
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('');
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('');
  });

  it('编辑弹窗任何时刻最多 1 个 sf-btn-primary，全部可读文字计算字号 ≥15px', () => {
    render(<ScribeModal open onClose={() => {}} />);
    const dialog = screen.getByRole('dialog', { name: '写笔记' });
    expect(dialog.querySelectorAll('.sf-btn-primary').length).toBe(1);
    expect(dialog.querySelector('.sf-dialog-foot')).toBeTruthy();
    expect(dialog.querySelector('.sf-dialog-foot .sf-btn-primary')?.textContent).toBe('确认保存到书房');
    assertVisibleFontAtLeast15(dialog);
  });
});

describe('S07 ScribeModal 人门与 AI 草稿安全确认保留', () => {
  it('AI 不可见时先确认发送正文（400 字预览与提示原样保留），取消不发请求，确认后才发 POST', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      // R-42: SfLoading 挂载会静默 GET /loading-tips，与 AI 起草请求分开计数。
      if (String(input).includes("/loading-tips")) return jsonResponse({ ok: false, data: null, error: { code: 'NOT_FOUND', message: 'not found' } }, 404);
      return jsonResponse({ ok: true, data: { draft: 'AI 润色后的正文' } });
    });
    const businessCalls = () => fetchMock.mock.calls.filter(([u]) => !String(u).includes("/loading-tips"));
    vi.stubGlobal('fetch', fetchMock);
    render(<ScribeModal open onClose={() => {}} />);

    fireEvent.click(screen.getByLabelText('AI 可见（给助手读）'));
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '私密正文'.repeat(150) } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByText(/以下仅预览前 400 字，确认后实际发送完整正文（共 600 字）给模型/)).toBeTruthy();
    expect(screen.getByText(/（保存后仍保持 AI 不可见）/)).toBeTruthy();
    expect(screen.getByLabelText('确认发送正文给模型')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '取消，不发送正文' }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('确认发送正文给模型')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    fireEvent.click(screen.getByRole('button', { name: '确认发送此正文并润色' }));
    await waitFor(() => expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('AI 润色后的正文'));
    expect(businessCalls()).toHaveLength(1);
    const [url] = businessCalls()[0] as unknown as [string, RequestInit];
    expect(url).toBe('/superfish/api/n1/knowledge/w3/study/scribe-draft');
  });

  it('AI 起草等待期间用户改字：AI 草稿进预览不自动覆盖，点「应用 AI 草稿到正文」才替换', async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      if (String(input).includes("/loading-tips")) return Promise.resolve(jsonResponse({ ok: false, data: null, error: { code: 'NOT_FOUND', message: 'not found' } }, 404));
      return new Promise<Response>((resolve) => { resolveFetch = resolve; });
    });
    const businessCalls = () => fetchMock.mock.calls.filter(([u]) => !String(u).includes("/loading-tips"));
    vi.stubGlobal('fetch', fetchMock);
    render(<ScribeModal open onClose={() => {}} />);

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '原始内容' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls()).toHaveLength(1));

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '用户等待时新改的正文' } });
    resolveFetch(jsonResponse({ ok: true, data: { draft: '迟到的AI草稿' } }));

    await screen.findByText('AI 草稿预览（未覆盖当前正文）');
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('用户等待时新改的正文');
    fireEvent.click(screen.getByRole('button', { name: '应用 AI 草稿到正文' }));
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('迟到的AI草稿');
    expect(screen.getByText('已应用 AI 草稿到正文，请核对后再保存')).toBeTruthy();
  });
});

describe('PB 盲审修复 Y-1 initialTitle 与 Y-2 AI 草稿标题建议', () => {
  it('Y-1 initialTitle 视为已定标题：输入正文不覆盖预填标题；手改标题后仍保留手改值；空白 initialTitle 仍可自动建议', () => {
    const first = render(<ScribeModal open initialTitle="初始标题" initialDir="资料" onClose={() => {}} />);
    const body = screen.getByLabelText('正文 Markdown');
    const title = screen.getByLabelText('标题') as HTMLInputElement;
    expect(title.value).toBe('初始标题');
    fireEvent.change(body, { target: { value: '正文第一行\n后续内容' } });
    expect(title.value).toBe('初始标题');
    fireEvent.change(title, { target: { value: '手改标题' } });
    fireEvent.change(body, { target: { value: '另一段首行\n后续内容' } });
    expect(title.value).toBe('手改标题');
    first.unmount();

    render(<ScribeModal open initialTitle="   " onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '# 自动建议标题\n正文' } });
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('自动建议标题');
  });

  it('Y-2 空正文 AI 起草直接填入后自动建议标题；随后直接保存成功且 aiVisible=false 隐私标记保留', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/n1/knowledge/w3/study/scribe-draft')) {
        return jsonResponse({ ok: true, data: { draft: '# 季度复盘\n\n要点一\n要点二' } });
      }
      if (url.endsWith('/vault/docs')) {
        return jsonResponse({ ok: true, data: { docId: 'doc-y2' } }, 201);
      }
      return jsonResponse({ ok: false, error: { message: 'unexpected' } }, 404);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<ScribeModal open onClose={onClose} onSaved={onSaved} />);

    fireEvent.click(screen.getByLabelText('AI 可见（给助手读）'));
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('# 季度复盘\n\n要点一\n要点二'));
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('季度复盘');

    fireEvent.click(screen.getByRole('button', { name: '确认保存到书房' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('doc-y2'));
    expect(screen.queryByText('请填写笔记标题')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [saveUrl, saveInit] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(saveUrl).toBe('/superfish/api/vault/docs');
    const body = JSON.parse(String(saveInit.body)) as Record<string, unknown>;
    expect(body.relPath).toBe('笔记/季度复盘.md');
    expect(body.aiVisible).toBe(false);
    expect(String(body.content)).toContain('aiVisible: false\n---\n\n# 季度复盘\n\n要点一\n要点二');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('Y-2 AI 草稿等待期间用户改字：预览态不偷改正文或标题，点「应用 AI 草稿到正文」后才更新正文与标题', async () => {
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ScribeModal open onClose={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '用户等待时改的正文' } });
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('用户等待时改的正文');

    resolveFetch(jsonResponse({ ok: true, data: { draft: '# 迟到的草稿标题\n正文' } }));
    await screen.findByText('AI 草稿预览（未覆盖当前正文）');
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('用户等待时改的正文');
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('用户等待时改的正文');

    fireEvent.click(screen.getByRole('button', { name: '应用 AI 草稿到正文' }));
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('# 迟到的草稿标题\n正文');
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('迟到的草稿标题');
  });
});

describe('PB 盲审修复 Y-3 标题边界与保存规范化', () => {
  it('图片/链接/纯 URL/HTML/分隔线（含未闭合 ---）/尾点/隐藏文件/保留设备名', () => {
    expect(suggestTitleFromBody('![季度复盘配图](https://example.com/a.png)')).toBe('季度复盘配图');
    expect(suggestTitleFromBody('![](https://example.com/a.png)\n\n# 下一行标题')).toBe('下一行标题');
    expect(suggestTitleFromBody('[设计方案](https://example.com/doc)')).toBe('设计方案');
    expect(suggestTitleFromBody('https://example.com/foo/bar\n\n# 真正的标题')).toBe('真正的标题');
    expect(suggestTitleFromBody('https://example.com/foo/bar')).toBe('');
    expect(suggestTitleFromBody('www.example.com/path\n后续首行')).toBe('后续首行');
    expect(suggestTitleFromBody('<div>hello</div>')).toBe('hello');
    expect(suggestTitleFromBody('###\n开头标题')).toBe('开头标题');
    expect(suggestTitleFromBody('###')).toBe('');
    expect(suggestTitleFromBody('CON')).toBe('笔记-CON');
    expect(suggestTitleFromBody('con.txt')).toBe('笔记-con.txt');
    expect(suggestTitleFromBody('hello.')).toBe('hello');
    expect(suggestTitleFromBody('hello....')).toBe('hello');
    expect(suggestTitleFromBody('.hidden')).toBe('hidden');
    expect(suggestTitleFromBody('---\n正文')).toBe('正文');
    // 闭合 frontmatter 仍整块跳过；未闭合首行 --- 按分隔线跳过取下一有效行
    expect(suggestTitleFromBody('---\ntags: [会议]\n---\n正文')).toBe('正文');
    expect(suggestTitleFromBody('---\n---\n正文')).toBe('正文');
  });

  it('normalizeNoteTitle 清洗手填标题：尾点/前导点/保留设备名/非法字符', () => {
    expect(normalizeNoteTitle('hello.')).toBe('hello');
    expect(normalizeNoteTitle('hello.md.')).toBe('hello.md');
    expect(normalizeNoteTitle('.hidden')).toBe('hidden');
    expect(normalizeNoteTitle('CON')).toBe('笔记-CON');
    expect(normalizeNoteTitle('CON.md')).toBe('笔记-CON.md');
    expect(normalizeNoteTitle('com1')).toBe('笔记-com1');
    expect(normalizeNoteTitle('...')).toBe('');
    expect(normalizeNoteTitle('a/b:c')).toBe('abc');
  });

  it('Y-3 保存链路：手填 hello. / CON / .hidden 规范化为合法 relPath，不生成双点文件名或保留设备名', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, data: { docId: 'doc-y3' } }, 201));
    vi.stubGlobal('fetch', fetchMock);
    const cases: Array<[string, string]> = [
      ['hello.', '笔记/hello.md'],
      ['CON', '笔记/笔记-CON.md'],
      ['.hidden', '笔记/hidden.md'],
      ['hello.md.', '笔记/hello.md'],
    ];
    for (const [rawTitle, relPath] of cases) {
      fetchMock.mockClear();
      const onSaved = vi.fn();
      const { unmount } = render(<ScribeModal open onClose={() => {}} onSaved={onSaved} />);
      fireEvent.change(screen.getByLabelText('标题'), { target: { value: rawTitle } });
      fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '正文' } });
      fireEvent.click(screen.getByRole('button', { name: '确认保存到书房' }));
      await waitFor(() => expect(onSaved).toHaveBeenCalledWith('doc-y3'));
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('/superfish/api/vault/docs');
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(body.relPath, rawTitle).toBe(relPath);
      expect(String(body.relPath)).not.toMatch(/\.\.md$/);
      unmount();
    }
  });

  it('Y-3 标题清洗后为空（如 ...）时给清晰 alert 且不发保存请求', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, data: { docId: 'd' } }, 201));
    vi.stubGlobal('fetch', fetchMock);
    render(<ScribeModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '...' } });
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '正文' } });
    fireEvent.click(screen.getByRole('button', { name: '确认保存到书房' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('标题去掉非法字符后为空，请换一个标题')).toBeTruthy();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
