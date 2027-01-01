// @vitest-environment jsdom
/**
 * W4 文档版本能力补齐全链路前端测试（Route D）：
 *   M12 文档版本列表与恢复 / M35 历史版本 diff 对照 / M21 断链就地修复 Relink。
 * 用 vi.stubGlobal('fetch', ...) mock 真 HTTP 契约，断言真实请求参数与结果、失败不假报成功。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeLineDiff, DocVersionPanel } from '../src/client/stage-n1/knowledge/DocVersionPanel.tsx';
import { DocRelinkPanel } from '../src/client/stage-n1/knowledge/DocRelinkPanel.tsx';
import { typographyCssVars } from '../src/client/typography-tokens.ts';

interface FetchCall {
  url: string;
  method: string;
  body?: unknown;
}

type FetchHandler = (call: FetchCall) => Response | Promise<Response> | undefined;

function jsonResponse(payload: unknown, status = 200): Response {
  const text = JSON.stringify(payload);
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => JSON.parse(text),
    text: async () => text,
  } as unknown as Response;
}

function apiOk(data: unknown, status = 200): Response {
  return jsonResponse({ ok: true, data }, status);
}

function apiFail(message: string, status = 500, code = 'W4_TEST_FAIL'): Response {
  return jsonResponse({ ok: false, data: null, error: { code, message } }, status);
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

function assertTextFontAtLeast15(root: HTMLElement): void {
  ensureTypographyTokens();
  const nodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*'))];
  let checked = 0;
  for (const el of nodes) {
    if (NON_RENDERED_TAGS.has(el.tagName) || el.tagName === 'OPTION') continue;
    const hasDirectText = Array.from(el.childNodes).some((node) => node.nodeType === 3 && (node.textContent ?? '').trim().length > 0);
    if (!hasDirectText) continue;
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

function installFetch(handler: FetchHandler): FetchCall[] {
  const calls: FetchCall[] = [];
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = String(init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string' && init.body.length > 0) body = JSON.parse(init.body);
    const call: FetchCall = { url, method, body };
    calls.push(call);
    const result = await handler(call);
    if (!result) throw new Error(`unexpected fetch: ${method} ${url}`);
    return result;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

const VERSIONS = [
  { version: 3, versionId: 'v3', sha256: 'sha-3', bodySha256: 'body-3', aiVisible: true, createdAt: '2026-12-27T10:00:00.000Z' },
  { version: 2, versionId: 'v2', sha256: 'sha-2', bodySha256: 'body-2', aiVisible: false, createdAt: '2026-12-27T09:00:00.000Z' },
  { version: 1, versionId: 'v1', sha256: 'sha-1', bodySha256: 'body-1', aiVisible: true, createdAt: '2026-12-27T08:00:00.000Z' },
];

function versionsEnvelope() {
  return {
    docId: 'doc-1',
    currentVersion: 3,
    currentSha256: 'sha-current',
    aiVisible: true,
    versions: VERSIONS,
  };
}

function contentByVersion(version: string): string {
  if (version === '1') return '标题\n旧内容\n保留';
  if (version === '2') return '标题\n新内容\n保留\n追加';
  return '标题\n最新内容\n保留';
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('computeLineDiff —— 自写行级 LCS', () => {
  it('替换：同一位置旧行标 del、新行标 add，前后相同行保留 same', () => {
    const rows = computeLineDiff('第一行\n旧内容\n保留', '第一行\n新内容\n保留\n新增一行');
    expect(rows).toEqual([
      { type: 'same', text: '第一行' },
      { type: 'del', text: '旧内容' },
      { type: 'add', text: '新内容' },
      { type: 'same', text: '保留' },
      { type: 'add', text: '新增一行' },
    ]);
  });

  it('纯新增与纯删除', () => {
    expect(computeLineDiff('甲\n乙', '甲\n乙\n丙')).toEqual([
      { type: 'same', text: '甲' },
      { type: 'same', text: '乙' },
      { type: 'add', text: '丙' },
    ]);
    expect(computeLineDiff('甲\n乙\n丙', '甲\n丙')).toEqual([
      { type: 'same', text: '甲' },
      { type: 'del', text: '乙' },
      { type: 'same', text: '丙' },
    ]);
  });

  it('可逆性恒等式：过滤 del 得 newText，过滤 add 得 oldText', () => {
    const cases: Array<[string, string]> = [
      ['甲\n乙\n丙\n丁', '甲\n乙修改\n丙\n戊\n丁'],
      ['a\nb\nc\nd\ne', 'a\nc\ne'],
      ['one\ntwo', 'zero\none\ntwo\nthree'],
      ['重复\n重复\n不同', '重复\n新\n不同'],
    ];
    for (const [oldText, newText] of cases) {
      const rows = computeLineDiff(oldText, newText);
      expect(rows.filter((row) => row.type !== 'del').map((row) => row.text).join('\n')).toBe(newText);
      expect(rows.filter((row) => row.type !== 'add').map((row) => row.text).join('\n')).toBe(oldText);
    }
  });

  it('空文本与相同文本边界', () => {
    expect(computeLineDiff('', '')).toEqual([]);
    expect(computeLineDiff('', '甲\n乙')).toEqual([
      { type: 'add', text: '甲' },
      { type: 'add', text: '乙' },
    ]);
    expect(computeLineDiff('甲\n乙', '')).toEqual([
      { type: 'del', text: '甲' },
      { type: 'del', text: '乙' },
    ]);
    const same = computeLineDiff('甲\n乙', '甲\n乙');
    expect(same.every((row) => row.type === 'same')).toBe(true);
    expect(same.map((row) => row.text).join('\n')).toBe('甲\n乙');
  });

  it('按 \\r?\\n 拆行（CRLF 不残留 \\r）', () => {
    expect(computeLineDiff('甲\r\n乙', '甲\r\n丙')).toEqual([
      { type: 'same', text: '甲' },
      { type: 'del', text: '乙' },
      { type: 'add', text: '丙' },
    ]);
  });

  it('极大文本（m*n > 250000）走降级路径，不卡死且仍可逆', () => {
    const oldText = Array.from({ length: 600 }, (_, i) => `old-${i}`).join('\n');
    const newText = Array.from({ length: 600 }, (_, i) => `new-${i}`).join('\n');
    const started = Date.now();
    const rows = computeLineDiff(oldText, newText);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(rows.length).toBe(1200);
    expect(rows.filter((row) => row.type !== 'del').map((row) => row.text).join('\n')).toBe(newText);
    expect(rows.filter((row) => row.type !== 'add').map((row) => row.text).join('\n')).toBe(oldText);
  });
});

describe('DocVersionPanel —— M12 / M35 触发按钮', () => {
  it('两个 data-sf-cap 按钮都挂在真实 button 上，文字与字号 ≥15px，各恰好一个', () => {
    render(<DocVersionPanel docId="doc-1" />);
    const m12 = document.querySelector('[data-sf-cap="library.m12.version-restore"]') as HTMLButtonElement;
    const m35 = document.querySelector('[data-sf-cap="library.m35.version-diff"]') as HTMLButtonElement;
    expect(m12).toBeTruthy();
    expect(m35).toBeTruthy();
    expect(m12.tagName).toBe('BUTTON');
    expect(m12.getAttribute('type')).toBe('button');
    expect(m12.textContent?.trim()).toBe('历史版本与恢复');
    expect(m35.tagName).toBe('BUTTON');
    expect(m35.textContent?.trim()).toBe('版本对照 Diff');
    expect(Number.parseFloat(m12.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(Number.parseFloat(m35.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(document.querySelectorAll('[data-sf-cap="library.m12.version-restore"]').length).toBe(1);
    expect(document.querySelectorAll('[data-sf-cap="library.m35.version-diff"]').length).toBe(1);
  });
});

describe('DocVersionPanel —— M12 文档版本列表与恢复', () => {
  it('打开版本列表 → 选版本 → 读取历史内容 → 确认后才 POST 恢复并显示 newVersion', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/versions?docId=doc-1') {
        return apiOk(versionsEnvelope());
      }
      if (call.method === 'GET' && call.url.startsWith('/superfish/api/n1/knowledge/w3/study/versions/content?')) {
        const url = new URL(call.url, 'http://localhost');
        const version = url.searchParams.get('version') ?? '';
        return apiOk({ docId: 'doc-1', version: Number(version), content: contentByVersion(version), aiVisible: version !== '2', sha256: `sha-${version}` });
      }
      if (call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/versions/restore') {
        return apiOk({ docId: 'doc-1', newVersion: 4, restoredFromVersion: 2, aiVisible: true });
      }
      return undefined;
    });
    const onRestored = vi.fn();
    render(<DocVersionPanel docId="doc-1" currentVersion={3} currentSha256="sha-current" currentBody="当前正文" onRestored={onRestored} />);

    fireEvent.click(document.querySelector('[data-sf-cap="library.m12.version-restore"]') as HTMLButtonElement);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('文档版本列表与恢复');
    assertTextFontAtLeast15(dialog);

    const select = (await screen.findByLabelText('选择历史版本')) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBe(3));
    expect(select.style.fontSize).toBe('15px');
    const options = Array.from(select.options);
    expect(options.map((option) => option.value)).toEqual(['3', '2', '1']);
    for (const option of options) {
      expect(option.textContent).toContain(`第 ${option.value} 版`);
      expect(option.textContent).toMatch(/\d{4}年\d{1,2}月\d{1,2}日/);
    }

    fireEvent.change(select, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '读取历史内容' }));
    await waitFor(() => expect(screen.getByTestId('m12-version-content').textContent).toBe('标题\n新内容\n保留\n追加'));
    expect(dialog.textContent).toContain('已读取 v2 的正文');

    fireEvent.click(screen.getByRole('button', { name: '恢复到所选版本' }));
    expect(screen.getByText(/恢复将以所选版本内容生成一个新的最新版本（max\+1），不会删除任何历史版本；若所选版本为 AI 不可见，恢复后文档同样收紧为 AI 不可见/)).toBeTruthy();
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    await screen.findByText('已恢复生成新版本 v4');
    expect(onRestored).toHaveBeenCalledTimes(1);
    const post = calls.find((call) => call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/versions/restore');
    expect(post?.body).toEqual({ docId: 'doc-1', targetVersion: 2, baseSha256: 'sha-current' });
    await waitFor(() => {
      expect(calls.filter((call) => call.method === 'GET' && call.url.startsWith('/superfish/api/n1/knowledge/w3/study/versions?')).length).toBeGreaterThanOrEqual(2);
    });
  });

  it('409 VAULT_VERSION_CONFLICT：role=alert 显示后端冲突原因与「重新读取最新版本」按钮，不假报成功', async () => {
    let versionGets = 0;
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/versions?docId=doc-1') {
        versionGets += 1;
        return apiOk(versionsEnvelope());
      }
      if (call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/versions/restore') {
        return apiFail('版本已被其他窗口更新，请刷新后再试', 409, 'VAULT_VERSION_CONFLICT');
      }
      return undefined;
    });
    const onRestored = vi.fn();
    render(<DocVersionPanel docId="doc-1" currentSha256="sha-current" onRestored={onRestored} />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m12.version-restore"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    await waitFor(() => expect((screen.getByLabelText('选择历史版本') as HTMLSelectElement).options.length).toBe(3));

    fireEvent.click(screen.getByRole('button', { name: '恢复到所选版本' }));
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    const conflictText = await screen.findByText('版本已被其他窗口更新，请刷新后再试');
    expect(conflictText.closest('[role="alert"]')).toBeTruthy();
    const reread = screen.getByRole('button', { name: '重新读取最新版本' });
    expect(reread).toBeTruthy();
    expect(screen.queryByText(/已恢复生成新版本/)).toBeNull();
    expect(onRestored).not.toHaveBeenCalled();

    const before = versionGets;
    fireEvent.click(reread);
    await waitFor(() => expect(versionGets).toBeGreaterThan(before));
    expect(calls.some((call) => call.method === 'POST')).toBe(true);
  });

  it('非 409 的 ok:false 也以 role=alert 展示后端 error.message', async () => {
    installFetch((call) => {
      if (call.method === 'GET' && call.url.startsWith('/superfish/api/n1/knowledge/w3/study/versions?')) return apiOk(versionsEnvelope());
      if (call.method === 'POST') return apiFail('存档写盘失败：磁盘只读', 500, 'VERSION_WRITE_FAILED');
      return undefined;
    });
    render(<DocVersionPanel docId="doc-1" currentSha256="sha-current" />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m12.version-restore"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    await waitFor(() => expect((screen.getByLabelText('选择历史版本') as HTMLSelectElement).options.length).toBe(3));
    fireEvent.click(screen.getByRole('button', { name: '恢复到所选版本' }));
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    const message = await screen.findByText('存档写盘失败：磁盘只读');
    expect(message.closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText(/已恢复生成新版本/)).toBeNull();
  });
});

describe('DocVersionPanel —— M35 历史版本 diff 对照', () => {
  it('选两版 → 开始对照 → 显示「新增」「删除」「相同」文字标签与汇总，不出现对勾叉号符号', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/versions?docId=doc-1') return apiOk(versionsEnvelope());
      if (call.method === 'GET' && call.url.startsWith('/superfish/api/n1/knowledge/w3/study/versions/content?')) {
        const url = new URL(call.url, 'http://localhost');
        const version = url.searchParams.get('version') ?? '';
        return apiOk({ docId: 'doc-1', version: Number(version), content: contentByVersion(version), aiVisible: true, sha256: `sha-${version}` });
      }
      return undefined;
    });
    render(<DocVersionPanel docId="doc-1" currentBody={'标题\n最新内容\n保留'} />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m35.version-diff"]') as HTMLButtonElement);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('历史版本 diff 对照');

    const selectA = (await screen.findByLabelText('版本 A')) as HTMLSelectElement;
    const selectB = (await screen.findByLabelText('版本 B')) as HTMLSelectElement;
    await waitFor(() => expect(selectA.options.length).toBe(3));
    expect(Array.from(selectB.options).some((option) => option.value === 'current' && option.textContent === '当前正文（磁盘最新）')).toBe(true);

    fireEvent.change(selectA, { target: { value: '1' } });
    fireEvent.change(selectB, { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: '开始对照' }));
    await screen.findByText('共新增 2 行、删除 1 行、未变 2 行');

    expect(screen.getAllByText('新增').length).toBe(2);
    expect(screen.getAllByText('删除').length).toBe(1);
    expect(screen.getAllByText('相同').length).toBe(2);
    expect(dialog.querySelectorAll('[data-diff-type="add"]').length).toBe(2);
    expect(dialog.querySelectorAll('[data-diff-type="del"]').length).toBe(1);
    expect(dialog.textContent).not.toMatch(/[\u2713\u2717]/);
    assertTextFontAtLeast15(dialog);

    // O7 修复：B 选 current 也通过后端 version=current 取与历史同格式的磁盘源文本（不再用去头摘要混比）
    const contentCallsBefore = calls.filter((call) => call.url.includes('/study/versions/content?')).length;
    fireEvent.change(selectB, { target: { value: 'current' } });
    fireEvent.click(screen.getByRole('button', { name: '开始对照' }));
    await waitFor(() => expect(calls.some((c) => c.url.includes('/study/versions/content?') && c.url.includes('version=current'))).toBe(true));
    const contentCallsAfter = calls.filter((call) => call.url.includes('/study/versions/content?')).length;
    expect(contentCallsAfter).toBe(contentCallsBefore + 2); // 同时取 A 与 current 两份同源文本
  });

  it('B 选 current 时统一走后端 version=current 读取同源磁盘源文本', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/versions?docId=doc-1') return apiOk(versionsEnvelope());
      if (call.method === 'GET' && call.url.startsWith('/superfish/api/n1/knowledge/w3/study/versions/content?')) {
        const url = new URL(call.url, 'http://localhost');
        const version = url.searchParams.get('version') ?? '';
        return apiOk({ docId: 'doc-1', version: Number(version), content: contentByVersion(version), aiVisible: true, sha256: `sha-${version}` });
      }
      return undefined;
    });
    render(<DocVersionPanel docId="doc-1" />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m35.version-diff"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    const selectA = (await screen.findByLabelText('版本 A')) as HTMLSelectElement;
    await waitFor(() => expect(selectA.options.length).toBe(3));
    fireEvent.change(selectA, { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '开始对照' }));
    await waitFor(() => expect(calls.some((call) => call.url.includes('/study/versions/content?') && call.url.includes('version=current'))).toBe(true));
  });
});

describe('DocRelinkPanel —— M21 断链就地修复', () => {
  it('data-sf-cap 只在顶部触发按钮；打开加载断链列表并可点击填入 oldTarget', async () => {
    installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/broken-links') {
        return apiOk({ items: [{ docId: 'doc-1', docTitle: '工作计划', docRelPath: 'plan.md', lineNo: 12, targetRaw: '旧链接目标', resolution: 'missing', candidates: ['新链接目标'] }] });
      }
      return undefined;
    });
    render(<DocRelinkPanel docId="doc-1" currentSha256="sha-current" />);
    const trigger = document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    expect(trigger.tagName).toBe('BUTTON');
    expect(trigger.textContent?.trim()).toBe('断链修复');
    expect(Number.parseFloat(trigger.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(document.querySelectorAll('[data-sf-cap="library.m21.relink"]').length).toBe(1);
    expect(document.querySelectorAll('[data-sf-cap]').length).toBe(1);

    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('断链就地修复（Relink）');
    const itemButton = await screen.findByRole('button', { name: /工作计划.*旧链接目标/ });
    fireEvent.click(itemButton);
    expect((screen.getByLabelText('原链接目标 oldTarget') as HTMLInputElement).value).toBe('旧链接目标');
    expect(document.querySelectorAll('[data-sf-cap]').length).toBe(1);
  });

  it('修改链接指向：POST relink 参数正确，成功显示 replacedCount/newVersion 并调 onRepaired', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/broken-links') return apiOk({ items: [] });
      if (call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/relink') {
        return apiOk({ docId: 'doc-1', replacedCount: 3, newVersion: 5 });
      }
      return undefined;
    });
    const onRepaired = vi.fn();
    render(<DocRelinkPanel docId="doc-1" currentSha256="sha-current" onRepaired={onRepaired} />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('原链接目标 oldTarget'), { target: { value: '旧链接目标' } });
    fireEvent.change(screen.getByLabelText('新链接目标 / 同名标题 newTarget'), { target: { value: '新链接目标' } });
    fireEvent.click(screen.getByRole('button', { name: '修改链接指向' }));
    await screen.findByText('已替换 3 处链接指向，生成新版本 v5');
    expect(onRepaired).toHaveBeenCalledTimes(1);
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.url).toBe('/superfish/api/n1/knowledge/w3/study/relink');
    expect(post?.body).toEqual({
      docId: 'doc-1', oldTarget: '旧链接目标', newTarget: '新链接目标', baseSha256: 'sha-current', action: 'relink',
    });
  });

  it('补写同名文档：POST action=write-target，带 baseRelPath（不要求 baseSha256）', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/broken-links') return apiOk({ items: [] });
      if (call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/relink') {
        return apiOk({ docId: 'doc-1', relPath: '资料/新链接目标.md', created: true });
      }
      return undefined;
    });
    const onRepaired = vi.fn();
    render(<DocRelinkPanel docId="doc-1" currentSha256="sha-current" onRepaired={onRepaired} />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('原链接目标 oldTarget'), { target: { value: '旧链接目标' } });
    fireEvent.change(screen.getByLabelText('新链接目标 / 同名标题 newTarget'), { target: { value: '新链接目标' } });
    fireEvent.change(screen.getByLabelText('补写所在目录'), { target: { value: '资料/子目录' } });
    fireEvent.click(screen.getByRole('button', { name: '补写同名文档' }));
    await screen.findByText(/已创建同名文档：资料/);
    expect(onRepaired).toHaveBeenCalledTimes(1);
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({
      docId: 'doc-1', oldTarget: '旧链接目标', newTarget: '新链接目标', action: 'write-target', baseSha256: 'sha-current', targetDir: '资料/子目录',
    });
  });

  it('失败时 role=alert 如实展示后端 error.message，不假报成功', async () => {
    installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/broken-links') return apiOk({ items: [] });
      if (call.method === 'POST') return apiFail('后端拒绝：目标文档不存在', 422, 'RELINK_TARGET_MISSING');
      return undefined;
    });
    render(<DocRelinkPanel docId="doc-1" currentSha256="sha-current" />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('原链接目标 oldTarget'), { target: { value: '旧链接目标' } });
    fireEvent.change(screen.getByLabelText('新链接目标 / 同名标题 newTarget'), { target: { value: '新链接目标' } });
    fireEvent.click(screen.getByRole('button', { name: '修改链接指向' }));
    const message = await screen.findByText('后端拒绝：目标文档不存在');
    expect(message.closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText(/已替换/)).toBeNull();
  });

  it('未传 docId：修改链接指向提示需先打开具体文档，不发 POST；补写同名文档可用 docId 空串', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'POST' && call.url === '/superfish/api/n1/knowledge/w3/study/relink') {
        return apiOk({ docId: '', relPath: '新链接目标.md', created: true });
      }
      return undefined;
    });
    render(<DocRelinkPanel />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByRole('dialog');
    fireEvent.change(screen.getByLabelText('原链接目标 oldTarget'), { target: { value: '旧链接目标' } });
    fireEvent.change(screen.getByLabelText('新链接目标 / 同名标题 newTarget'), { target: { value: '新链接目标' } });
    fireEvent.click(screen.getByRole('button', { name: '修改链接指向' }));
    await screen.findByText(/未指定当前文档，请先打开具体文档再修复/);
    expect(calls.length).toBe(0);
    expect(calls.some((call) => call.url.includes('/study/broken-links'))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '补写同名文档' }));
    await screen.findByText(/已创建同名文档：新链接目标\.md/);
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({ docId: '', oldTarget: '旧链接目标', newTarget: '新链接目标', action: 'write-target' });
  });

  it('broken-links 返回裸数组也能容错显示；读取失败只在弹窗内提示可手动输入', async () => {
    installFetch((call) => {
      if (call.method === 'GET' && call.url === '/superfish/api/n1/knowledge/w3/study/broken-links') {
        return apiOk([{ docId: 'doc-1', docTitle: '计划', lineNo: 3, targetRaw: '失联目标', resolution: 'missing' }]);
      }
      return undefined;
    });
    const first = render(<DocRelinkPanel docId="doc-1" />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByRole('button', { name: /计划.*失联目标/ });
    first.unmount();
    cleanup();

    installFetch(() => apiFail('断链接口不可用', 503));
    render(<DocRelinkPanel docId="doc-1" />);
    fireEvent.click(document.querySelector('[data-sf-cap="library.m21.relink"]') as HTMLButtonElement);
    await screen.findByText(/断链接口不可用.*可手动输入 oldTarget/);
    expect(screen.getByLabelText('原链接目标 oldTarget')).toBeTruthy();
  });
});
