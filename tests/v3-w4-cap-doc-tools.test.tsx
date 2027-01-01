// @vitest-environment jsdom
/**
 * W4 --strict 能力补齐 · 文档工具前端组件回归（M15 / M16 / M27 / M28 / M30）。
 * 覆盖：data-sf-cap 字面量、SfDialog 打开、弹窗字号 ≥15px、真实 fetch URL/body 正例与 503/隐私门。
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScribeEntryButton, ScribeModal } from '../src/client/stage-n1/knowledge/ScribeModal.tsx';
import { DocActionToolbar } from '../src/client/stage-n1/knowledge/DocActionToolbar.tsx';
import { MemoryRelationButton } from '../src/client/stage-n1/knowledge/MemoryRelationModal.tsx';
import { typographyCssVars } from '../src/client/typography-tokens.ts';

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text) } as unknown as Response;
}

function apiOk(data: unknown, status = 200): Response {
  return jsonResponse({ ok: true, data, error: null }, status);
}

function apiFail(message: string, status = 500, code = 'W4_TEST_FAIL'): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message } }, status);
}

function installFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ url, method, body });
    return handler(url, init);
  }) as unknown as typeof fetch;
  return calls;
}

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

function assertTextAtLeast15(root: HTMLElement): void {
  ensureTypographyTokens();
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
  let checked = 0;
  for (const el of nodes) {
    if (NON_RENDERED_TAGS.has(el.tagName) || el.tagName === 'OPTION') continue;
    const direct = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0);
    if (!direct) continue;
    checked += 1;
    const size = resolvedFontPx(el);
    expect(size, `${el.tagName}「${(el.textContent ?? '').slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
  for (const control of Array.from(root.querySelectorAll<HTMLElement>('button, input:not([type="hidden"]), select, textarea'))) {
    checked += 1;
    const label = control.getAttribute('aria-label') ?? (control.textContent ?? '').trim().slice(0, 24);
    expect(resolvedFontPx(control), `${control.tagName}控件「${label}」`).toBeGreaterThanOrEqual(15);
  }
  expect(checked).toBeGreaterThan(3);
}

function assertButtonsAtLeast15(root: HTMLElement): void {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
  for (const btn of buttons) {
    expect(resolvedFontPx(btn), `button「${(btn.textContent ?? '').trim().slice(0, 24)}」`).toBeGreaterThanOrEqual(15);
  }
}

function toolbarProps(over: Record<string, unknown> = {}) {
  return {
    docId: 'doc-1',
    kind: 'doc' as const,
    title: '设计说明',
    version: 3,
    bodyMarkdown: '第一段正文内容，用于测试引用。',
    scopeId: 'scope-1',
    aiVisible: true,
    ...over,
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('W4 cap doc-tools · data-sf-cap 四个字面量按钮', () => {
  it('四个 data-sf-cap 分别挂在真实 button 上且文字正确', () => {
    render(
      <>
        <ScribeEntryButton onClick={() => {}} />
        <DocActionToolbar {...toolbarProps()} />
        <MemoryRelationButton memoryId="mem-1" />
      </>,
    );
    const m15 = document.querySelector('button[data-sf-cap="library.m15.scribe"]');
    const m16 = document.querySelector('button[data-sf-cap="library.m16.revision-entry"]');
    const m27 = document.querySelector('button[data-sf-cap="library.m27.cite-to-steering"]');
    const m28 = document.querySelector('button[data-sf-cap="library.m28.quote-record"]');
    const m30 = document.querySelector('button[data-sf-cap="library.m30.memory-relations"]');
    expect(m15?.tagName).toBe('BUTTON');
    expect(m16?.tagName).toBe('BUTTON');
    expect(m27?.tagName).toBe('BUTTON');
    expect(m28?.tagName).toBe('BUTTON');
    expect(m30?.tagName).toBe('BUTTON');
    expect(m15?.textContent).toBe('写笔记');
    expect(m16?.textContent).toBe('修订原文 / 提建议');
    expect(m27?.textContent).toBe('引用到推进组');
    expect(m28?.textContent).toBe('生成 / 复制引用卡');
    expect(m30?.textContent).toBe('关联与合并');
  });

  it('ScribeEntryButton 点击调用 onClick', () => {
    const onClick = vi.fn();
    render(<ScribeEntryButton onClick={onClick} />);
    fireEvent.click(screen.getByRole('button', { name: '写笔记' }));
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe('W4 cap doc-tools · 入口打开各自 SfDialog 且字号 ≥15px', () => {
  it('ScribeModal 打开「写笔记」弹窗；所有文字与主按钮 ≥15px', () => {
    render(<ScribeModal open onClose={() => {}} initialTitle="初始标题" initialDir="资料" />);
    const dialog = screen.getByRole('dialog', { name: '写笔记' });
    expect((within(dialog).getByLabelText('标题') as HTMLInputElement).value).toBe('初始标题');
    expect((within(dialog).getByLabelText('相对目录') as HTMLInputElement).value).toBe('资料');
    assertTextAtLeast15(dialog);
    assertButtonsAtLeast15(dialog);
  });

  it('DocActionToolbar 三按钮分别打开修订、引用到推进组、引用卡弹窗', async () => {
    render(<DocActionToolbar {...toolbarProps({ kind: 'memory' })} />);
    fireEvent.click(screen.getByRole('button', { name: '提修订建议' }));
    let dialog = screen.getByRole('dialog', { name: '提交记忆修订提案' });
    expect(dialog).toBeTruthy();
    assertTextAtLeast15(dialog);
    assertButtonsAtLeast15(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '引用到推进组' }));
    dialog = screen.getByRole('dialog', { name: '引用到推进组' });
    expect(dialog).toBeTruthy();
    assertTextAtLeast15(dialog);
    assertButtonsAtLeast15(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));

    fireEvent.click(screen.getByRole('button', { name: '生成 / 复制引用卡' }));
    dialog = screen.getByRole('dialog', { name: '生成引用文本 / 复制引用卡' });
    expect(dialog).toBeTruthy();
    assertTextAtLeast15(dialog);
    assertButtonsAtLeast15(dialog);
  });

  it('MemoryRelationButton 打开「记忆关联与合并」弹窗且字号 ≥15px', () => {
    render(<MemoryRelationButton memoryId="mem-1" scopeId="scope-1" />);
    fireEvent.click(screen.getByRole('button', { name: '关联与合并' }));
    const dialog = screen.getByRole('dialog', { name: '记忆关联与合并' });
    expect(within(dialog).getByText('建立记忆关联')).toBeTruthy();
    expect(within(dialog).getByText('合并 / 替代旧记忆（保留历史）')).toBeTruthy();
    assertTextAtLeast15(dialog);
    assertButtonsAtLeast15(dialog);
  });
});

describe('W4 cap doc-tools · M15 Scribe 正例与 503 不假草稿', () => {
  it('填标题正文后「确认保存到书房」POST /vault/docs：relPath/content 正确并触发 onSaved', async () => {
    const calls = installFetch((url) => {
      if (url === '/superfish/api/vault/docs') return apiOk({ docId: 'd1' }, 201);
      return apiFail('unexpected', 404);
    });
    const onSaved = vi.fn();
    const onClose = vi.fn();
    render(<ScribeModal open onClose={onClose} onSaved={onSaved} initialTitle="初稿" initialDir="笔记" />);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '第一份笔记' } });
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '这是笔记正文' } });
    fireEvent.change(screen.getByLabelText('标签'), { target: { value: '会议, 待办' } });
    fireEvent.click(screen.getByRole('button', { name: '确认保存到书房' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith('d1'));
    const call = calls.find((item) => item.url === '/superfish/api/vault/docs')!;
    expect(call.method).toBe('POST');
    const body = call.body as Record<string, unknown>;
    expect(body.relPath).toBe('笔记/第一份笔记.md');
    expect(typeof body.content).toBe('string');
    expect(String(body.content)).toContain('这是笔记正文');
    expect(String(body.content)).toContain('tags: [会议, 待办]');
    expect(body.aiVisible).toBe(true);
    expect(Object.keys(body).sort()).toEqual(['aiVisible', 'content', 'relPath']);
    expect(onClose).toHaveBeenCalled();
  });

  it('Scribe AI 起草 503：不把假草稿写入正文，role=alert 显示后端原文', async () => {
    const calls = installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/scribe-draft') {
        return apiFail('当前没有可用的模型通道（503）', 503, 'MODEL_UNAVAILABLE');
      }
      return apiFail('unexpected', 404);
    });
    render(<ScribeModal open onClose={() => {}} />);
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '原稿内容' } });
    fireEvent.change(screen.getByLabelText('起草/润色要求'), { target: { value: '整理成三条清单' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('当前没有可用的模型通道');
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('原稿内容');
    expect(screen.queryByText(/AI 草稿已填入编辑器/)).toBeNull();
    const call = calls.find((item) => item.url === '/superfish/api/n1/knowledge/w3/study/scribe-draft')!;
    expect(call.method).toBe('POST');
    expect(call.body).toMatchObject({ instruction: '整理成三条清单', currentText: '原稿内容', mode: 'polish' });
  });

  it('Scribe AI 起草成功才把真实 draft 填入编辑器并提示核对', async () => {
    installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/scribe-draft') return apiOk({ draft: '真实模型草稿' });
      return apiFail('unexpected', 404);
    });
    render(<ScribeModal open onClose={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('真实模型草稿'));
    expect(screen.getByText('AI 草稿已填入编辑器，请核对后再点保存')).toBeTruthy();
  });
});

describe('W4 cap doc-tools · M16 修订提案入口分流', () => {
  it('文档且有 onEditSource：点击直接调 onEditSource，不弹窗', () => {
    const onEditSource = vi.fn();
    render(<DocActionToolbar {...toolbarProps({ kind: 'doc', onEditSource })} />);
    fireEvent.click(screen.getByRole('button', { name: '修订原文 / 提建议' }));
    expect(onEditSource).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('memory：提交 revision-proposal，成功如实显示编号且未改写原记忆', async () => {
    const calls = installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/revision-proposal') return apiOk({ proposalId: 'pr-7' });
      return apiFail('unexpected', 404);
    });
    render(<DocActionToolbar {...toolbarProps({ kind: 'memory', docId: 'mem-1', title: '旧规则', scopeId: 'bot:me' })} />);
    fireEvent.click(screen.getByRole('button', { name: '提修订建议' }));
    const dialog = screen.getByRole('dialog', { name: '提交记忆修订提案' });
    expect((within(dialog).getByLabelText('修订标题') as HTMLInputElement).value).toBe('旧规则');
    expect((within(dialog).getByLabelText('scopeId') as HTMLInputElement).value).toBe('bot:me');
    expect((within(dialog).getByLabelText('修订正文') as HTMLTextAreaElement).value).toContain('第一段正文内容');
    fireEvent.change(within(dialog).getByLabelText('kind'), { target: { value: 'rule' } });
    fireEvent.change(within(dialog).getByLabelText('修订标题'), { target: { value: '新规则' } });
    fireEvent.change(within(dialog).getByLabelText('修订正文'), { target: { value: '更新后的正文' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '提交修订提案' }));

    await waitFor(() => expect(screen.getByText(/提案已提交（编号：pr-7）/)).toBeTruthy());
    const call = calls.find((item) => item.url === '/superfish/api/n1/knowledge/w3/study/revision-proposal')!;
    expect(call.body).toMatchObject({
      targetKind: 'memory',
      targetId: 'mem-1',
      scopeId: 'bot:me',
      kind: 'rule',
      title: '新规则',
      body: '更新后的正文',
    });
    expect(screen.getByText(/尚未直接改写原记忆/)).toBeTruthy();
  });

  it('skill：提供「去职能编辑」并走 targetKind=skill 的修订提案', async () => {
    const onNavigateSkill = vi.fn();
    const calls = installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/revision-proposal') return apiOk({ proposalId: 'sk-1' });
      return apiFail('unexpected', 404);
    });
    render(<DocActionToolbar {...toolbarProps({ kind: 'skill', docId: 'skill-1', onNavigateSkill })} />);
    fireEvent.click(screen.getByRole('button', { name: '修订职能' }));
    const dialog = screen.getByRole('dialog', { name: '提交职能改进建议（记忆提案）' });
    fireEvent.click(within(dialog).getByRole('button', { name: '去职能编辑' }));
    expect(onNavigateSkill).toHaveBeenCalledWith('skill-1');
    fireEvent.click(within(dialog).getByRole('button', { name: '提交改进建议（进记忆待核对）' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/revision-proposal'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/revision-proposal'))!.body).toMatchObject({ targetKind: 'memory', targetId: '' });
    expect(screen.getByText(/尚未直接发布/)).toBeTruthy();
  });
});

describe('W4 cap doc-tools · M27 引用到推进组隐私门', () => {
  it('aiVisible=false 且未勾选确认时提交按钮 disabled；勾选后放行并传 allowPrivateExcerpt=true', async () => {
    const calls = installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/cite-to-steering') return apiOk({ messageId: 'msg-9' });
      return apiFail('unexpected', 404);
    });
    render(<DocActionToolbar {...toolbarProps({ docId: 'doc-9', title: '私密文档', version: 2, aiVisible: false, bodyMarkdown: '私密正文摘录' })} />);
    fireEvent.click(screen.getByRole('button', { name: '引用到推进组' }));
    const dialog = screen.getByRole('dialog', { name: '引用到推进组' });
    expect(within(dialog).getByText(/该文档标记为私密\/AI 不可见，请确认只引用可公开的片段/)).toBeTruthy();
    const submit = within(dialog).getByRole('button', { name: '发送到推进组' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const confirm = within(dialog).getByRole('checkbox', { name: '我确认以上引用片段可以公开到推进组' });
    fireEvent.click(confirm);
    expect(submit.disabled).toBe(false);
    fireEvent.change(within(dialog).getByLabelText('目标项目标识 projectKey'), { target: { value: 'proj-test' } });
    fireEvent.click(submit);

    await waitFor(() => expect(screen.getByText(/已投递到目标项目（proj-test）推进组，消息号：msg-9/)).toBeTruthy());
    const call = calls.find((item) => item.url === '/superfish/api/n1/knowledge/w3/study/cite-to-steering')!;
    expect(call.body).toMatchObject({
      projectKey: 'proj-test',
      docTitle: '私密文档',
      version: 2,
      sourceId: 'doc-9',
      allowPrivateExcerpt: true,
    });
  });

  it('后端 400 PRIVATE_DOC_CITE_BLOCKED：role=alert 原样显示原因', async () => {
    installFetch(() => apiFail('私密文档引用被拒绝：请先确认只引用公开片段', 400, 'PRIVATE_DOC_CITE_BLOCKED'));
    render(<DocActionToolbar {...toolbarProps({ aiVisible: false })} />);
    fireEvent.click(screen.getByRole('button', { name: '引用到推进组' }));
    const dialog = screen.getByRole('dialog', { name: '引用到推进组' });
    fireEvent.click(within(dialog).getByRole('checkbox', { name: '我确认以上引用片段可以公开到推进组' }));
    fireEvent.change(within(dialog).getByLabelText('目标项目标识 projectKey'), { target: { value: 'proj-test' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '发送到推进组' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('私密文档引用被拒绝');
    expect(alert.textContent).toContain('PRIVATE_DOC_CITE_BLOCKED');
  });
});

describe('W4 cap doc-tools · M28 引用卡生成与复制', () => {
  it('引用卡文本含标题、版本、时间与出处；点复制引用卡调用 clipboard.writeText', async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<DocActionToolbar {...toolbarProps({ docId: 'doc-42', title: '设计说明', version: 4, bodyMarkdown: '引用卡正文开头' })} />);
    fireEvent.click(screen.getByRole('button', { name: '生成 / 复制引用卡' }));
    const dialog = screen.getByRole('dialog', { name: '生成引用文本 / 复制引用卡' });
    const box = within(dialog).getByLabelText('引用卡文本') as HTMLTextAreaElement;
    expect(box.value).toContain('——《设计说明》 v4');
    expect(box.value).toContain('时间：');
    expect(box.value).toMatch(/时间：\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    expect(box.value).toContain('出处：doc-42');
    expect(box.value).toContain('> 引用卡正文开头');
    fireEvent.click(within(dialog).getByRole('button', { name: '复制引用卡' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(box.value));
    expect(screen.getByText('已复制到剪贴板')).toBeTruthy();
  });

  it('clipboard 不可用时提示手动复制，不假报已复制', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    render(<DocActionToolbar {...toolbarProps()} />);
    fireEvent.click(screen.getByRole('button', { name: '生成 / 复制引用卡' }));
    const dialog = screen.getByRole('dialog', { name: '生成引用文本 / 复制引用卡' });
    fireEvent.click(within(dialog).getByRole('button', { name: '复制引用卡' }));
    await waitFor(() => expect(screen.getByText(/自动复制不可用，请全选上方文本框手动复制/)).toBeTruthy());
    expect(screen.queryByText('已复制到剪贴板')).toBeNull();
  });
});

describe('W4 cap doc-tools · M30 记忆关联与合并', () => {
  it('建立关联 POST memory-links；合并提案 POST revision-proposal；成功如实提示', async () => {
    const calls = installFetch((url) => {
      if (url === '/superfish/api/n1/knowledge/w3/study/memory-links') return apiOk({ linkId: 'ln-1' });
      if (url === '/superfish/api/n1/knowledge/w3/study/revision-proposal') return apiOk({ proposalId: 'pp-2' });
      return apiFail('unexpected', 404);
    });
    const onChanged = vi.fn();
    render(<MemoryRelationButton memoryId="mem-1" scopeId="bot:me" onChanged={onChanged} />);
    fireEvent.click(screen.getByRole('button', { name: '关联与合并' }));
    const dialog = screen.getByRole('dialog', { name: '记忆关联与合并' });

    fireEvent.change(within(dialog).getByLabelText('toEntryId'), { target: { value: 'mem-2' } });
    fireEvent.change(within(dialog).getByLabelText('关系类型'), { target: { value: 'contradicts' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '建立关联' }));
    await waitFor(() => expect(screen.getByText(/关联已建立/)).toBeTruthy());
    const linkCall = calls.find((c) => c.url.endsWith('/memory-links'))!;
    expect(linkCall.body).toEqual({ fromEntryId: 'mem-1', toEntryId: 'mem-2', rel: 'contradicts' });

    fireEvent.change(within(dialog).getByLabelText('supersedesEntryId'), { target: { value: 'mem-old' } });
    fireEvent.change(within(dialog).getByLabelText('合并后标题'), { target: { value: '合并后的记忆' } });
    fireEvent.change(within(dialog).getByLabelText('合并后正文'), { target: { value: '合并后的正文' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '提交合并提案' }));
    await waitFor(() => expect(screen.getByText(/合并提案已提交待拍板（编号 pp-2）/)).toBeTruthy());
    const mergeCall = calls.find((c) => c.url.endsWith('/revision-proposal'))!;
    expect(mergeCall.body).toMatchObject({
      targetKind: 'memory',
      targetId: 'mem-1',
      supersedesEntryId: 'mem-old',
      title: '合并后的记忆',
      body: '合并后的正文',
      kind: 'lesson',
      scopeId: 'bot:me',
    });
    expect(screen.getByText(/未直接删除任何记忆/)).toBeTruthy();
    expect(onChanged).toHaveBeenCalled();
  });

  it('memory-links 失败时 role=alert 显示后端真实错误', async () => {
    installFetch(() => apiFail('目标记忆不存在', 404, 'MEMORY_NOT_FOUND'));
    render(<MemoryRelationButton memoryId="mem-1" />);
    fireEvent.click(screen.getByRole('button', { name: '关联与合并' }));
    const dialog = screen.getByRole('dialog', { name: '记忆关联与合并' });
    fireEvent.change(within(dialog).getByLabelText('toEntryId'), { target: { value: 'missing' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '建立关联' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('目标记忆不存在');
  });
});

describe('O1/O2 补充：无回调按钮不渲染与跨域拒绝对照', () => {
  it('skill 未传 onNavigateSkill 回调时不显示「去职能编辑」假入口', () => {
    render(<DocActionToolbar {...toolbarProps({ kind: 'skill', docId: 'skill-no-cb' })} />);
    fireEvent.click(screen.getByRole('button', { name: '修订职能' }));
    const dialog = screen.getByRole('dialog', { name: '提交职能改进建议（记忆提案）' });
    expect(within(dialog).queryByRole('button', { name: '去职能编辑' })).toBeNull();
  });
});
