// @vitest-environment jsdom
/**
 * Night PB 盲审修复（FIX-PB-BR）专项回归：
 *  - O-1：白名单源码内 SF 主题令牌优先于宿主 label 令牌（无倒挂），SF 浅/深主题 --sf-ink-2 在真实底色上 WCAG ≥4.5:1；
 *  - O-2：AI 起草在途时 Esc / × / 取消都可中止请求并走正常脏稿保护，60s 超时给出可重试 role=alert；
 *  - 保留 AI 隐私人门（不发送确认、不发请求）。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScribeModal } from '../src/client/stage-n1/knowledge/ScribeModal.tsx';
import { DARK_TOKENS, LIGHT_TOKENS, resolvePalette, tokensToCssVars } from '../src/client/theme.ts';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// O-1 工具：源码注释剥离、宿主令牌倒挂扫描、WCAG 对比度
// ---------------------------------------------------------------------------

/** 字符串外注释剥离：去掉 JS 行注释（仅 // 开头，HTTP:// 在字符串内不受影响）与块注释，保留换行。 */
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

/**
 * 找出「宿主 label 令牌在前、--sf-ink* 在后」或脱离 SF 令牌包裹的倒挂用法。
 * 合法回退写法形如 var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))，
 * 其宿主 var( 前面紧邻的是 var(--sf-ink..., ；否则计为违规。
 */
function findHostLabelFirstViolations(source: string): string[] {
  const text = stripSourceComments(source);
  const violations: string[] = [];
  const re = /var\(\s*--dsw-alias-label-(?:primary|secondary)\b/g;
  for (const match of text.matchAll(re)) {
    const idx = match.index ?? 0;
    const before = text.slice(Math.max(0, idx - 100), idx);
    if (!/var\(\s*--sf-ink(?:-[23])?\s*,\s*$/.test(before)) violations.push(match[0]);
  }
  return violations;
}

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const h = hex.replace('#', '');
  const r = Number.parseInt(h.slice(0, 2), 16);
  const g = Number.parseInt(h.slice(2, 4), 16);
  const b = Number.parseInt(h.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

function contrastRatio(foreground: string, background: string): number {
  const a = relativeLuminance(foreground);
  const b = relativeLuminance(background);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITELIST_SRC = [
  'src/client/stage-n1/knowledge/styles.ts',
  'src/client/stage-n1/knowledge/ScribeModal.tsx',
  'src/client/stage-n1/knowledge/AutosaveDialogs.tsx',
  'src/client/stage-n1/knowledge/DocActionToolbar.tsx',
  'src/client/stage-n1/knowledge/DocRelinkPanel.tsx',
  'src/client/stage-n1/knowledge/DocVersionPanel.tsx',
  'src/client/stage-n1/knowledge/GraphNodeDetailModal.tsx',
  'src/client/stage-n1/knowledge/MemoryRelationModal.tsx',
  'src/client/modals/CorpusResourceModal.tsx',
];

function readSrc(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf8');
}

describe('O-1 SF 主题令牌优先与 WCAG 对比度', () => {
  it('SF 浅/深主题 --sf-ink-2 真实值在 SF 底色（surface/bg/subtle/atelier paper/base）上对比度均 ≥4.5:1', () => {
    const lightVars = tokensToCssVars(LIGHT_TOKENS) as Record<string, string>;
    const darkVars = tokensToCssVars(DARK_TOKENS) as Record<string, string>;
    expect(lightVars['--sf-ink-2']).toBe('#34476b');
    expect(darkVars['--sf-ink-2']).toBe('#c9d8f7');
    // 主题可独立于宿主：SF 深色 + 宿主浅色、SF 浅色 + 宿主深色都由 resolvePalette 支持
    expect(resolvePalette('dark', false)).toBe(DARK_TOKENS);
    expect(resolvePalette('light', true)).toBe(LIGHT_TOKENS);

    const lightBackgrounds = [
      LIGHT_TOKENS.surface,
      LIGHT_TOKENS.bg,
      LIGHT_TOKENS.surfaceSubtle,
      LIGHT_TOKENS.sidebar,
      LIGHT_TOKENS.surfaceWell,
    ];
    for (const bg of lightBackgrounds) {
      expect(contrastRatio(lightVars['--sf-ink-2'], bg), `light ink-2 on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    const darkBackgrounds = [
      DARK_TOKENS.surface,
      DARK_TOKENS.bg,
      DARK_TOKENS.surfaceSubtle,
      DARK_TOKENS.sidebar,
      DARK_TOKENS.surfaceWell,
    ];
    for (const bg of darkBackgrounds) {
      expect(contrastRatio(darkVars['--sf-ink-2'], bg), `dark ink-2 on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    // 反例自证：宿主另一主题 label-secondary 落在 SF 反向底色上确实 < 4.5:1（旧写法会触发的问题）
    expect(contrastRatio('#61666b', '#172d39')).toBeLessThan(4.5);
    expect(contrastRatio('#cfd3d6', '#fffefa')).toBeLessThan(4.5);
  });

  it('倒挂扫描器能识别旧写法/独立宿主令牌，且不误伤正确回退与注释（变异自证）', () => {
    expect(findHostLabelFirstViolations("color: 'var(--dsw-alias-label-secondary, var(--sf-ink-2))'")).toHaveLength(1);
    expect(findHostLabelFirstViolations("color: 'var(--dsw-alias-label-primary)'")).toHaveLength(1);
    expect(findHostLabelFirstViolations("color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))'")).toHaveLength(0);
    expect(findHostLabelFirstViolations("color: 'var(--sf-ink, var(--dsw-alias-label-primary))'")).toHaveLength(0);
    expect(findHostLabelFirstViolations("color: 'var(--sf-ink-3, var(--dsw-alias-label-secondary))'")).toHaveLength(0);
    // 注释里的旧写法不应误报
    expect(findHostLabelFirstViolations("// color: 'var(--dsw-alias-label-secondary, var(--sf-ink-2))'")).toHaveLength(0);
    expect(findHostLabelFirstViolations("/* color: 'var(--dsw-alias-label-secondary, var(--sf-ink-2))' */")).toHaveLength(0);
    // 字符串里的 http:// 不应被当成注释剥掉
    expect(findHostLabelFirstViolations("const u = 'http://x'; // var(--dsw-alias-label-secondary)")).toHaveLength(0);
  });

  it('白名单 9 个 src 文件无宿主 label 令牌倒挂；styles.ts --muted 与占位符顺序正确', () => {
    for (const rel of WHITELIST_SRC) {
      const text = readSrc(rel);
      expect(findHostLabelFirstViolations(text), rel).toEqual([]);
    }
    const styles = readSrc('src/client/stage-n1/knowledge/styles.ts');
    expect(styles).toContain('--muted:var(--sf-ink-2,var(--dsw-alias-label-secondary,var(--atelier-muted,#496370)))');
    expect(styles).toContain('.n1k-search input::placeholder { color:var(--sf-ink-2,var(--dsw-alias-label-secondary,var(--muted))); opacity:1 }');
    const scribe = readSrc('src/client/stage-n1/knowledge/ScribeModal.tsx');
    expect(scribe).toContain("var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))");
    expect(findHostLabelFirstViolations(scribe)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// O-2 关窗守卫与超时
// ---------------------------------------------------------------------------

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

function installPendingAbortableFetch() {
  const signals: AbortSignal[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    // R-42: SfLoading 挂载时的静默 tips 请求不参与 AI 起草的挂起/中止计数。
    if (String(input).includes("/loading-tips")) {
      return Promise.resolve({
        ok: false, status: 404,
        text: async () => JSON.stringify({ ok: false, data: null, error: { code: "NOT_FOUND", message: "not found" } }),
      } as unknown as Response);
    }
    const signal = init?.signal as AbortSignal | undefined;
    if (signal) signals.push(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        const err = new Error('The operation was aborted.');
        err.name = 'AbortError';
        reject(err);
      });
    });
  });
  return { fetchMock, signals };
}

/** R-42：SfLoading 挂载时的静默 /loading-tips 请求不计入 AI 起草的业务请求次数。 */
function businessCalls(mock: ReturnType<typeof vi.fn>) {
  return mock.mock.calls.filter(([u]) => !String(u).includes("/loading-tips"));
}

describe('O-2 AI 起草在途：Esc / × / 取消均可中止并走正常脏稿保护', () => {
  it('已有正文时按 Esc：先中止请求并解除 drafting、弹二级确认；内层 Esc 只关确认且正文不丢；放弃并关闭才 onClose', async () => {
    const { fetchMock, signals } = installPendingAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onClosed = vi.fn();
    render(<Harness onClosed={onClosed} />);

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '用户已经写好的正文' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls(fetchMock)).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);
    expect((screen.getByRole('button', { name: 'AI 起草中…' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(false);

    esc();
    expect(signals[0].aborted).toBe(true);
    expect(screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeTruthy();
    expect(onClosed).not.toHaveBeenCalled();

    // 内层 Esc：只关确认框，编辑器保留，drafting 已 false 按钮恢复可用
    esc();
    expect(screen.queryByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeNull();
    expect(screen.getByRole('dialog', { name: '写笔记' })).toBeTruthy();
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('用户已经写好的正文');
    expect((screen.getByRole('button', { name: 'AI 起草 / 润色' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(false);
    expect(onClosed).not.toHaveBeenCalled();

    // 再次 Esc 弹确认 → 放弃并关闭
    esc();
    const confirm = screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '放弃并关闭' }));
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('无正文时起草在途按 Esc 或点 ×：直接关闭不弹确认，底层 fetch signal 均被中止', async () => {
    const { fetchMock, signals } = installPendingAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);

    const onClosedEsc = vi.fn();
    const first = render(<Harness onClosed={onClosedEsc} />);
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls(fetchMock)).toHaveLength(1));
    esc();
    expect(onClosedEsc).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    first.unmount();

    const onClosedX = vi.fn();
    render(<Harness onClosed={onClosedX} />);
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls(fetchMock)).toHaveLength(2));
    const dialog = screen.getByRole('dialog', { name: '写笔记' });
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    expect(onClosedX).toHaveBeenCalledTimes(1);
    expect(signals[1].aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('「取消」按钮在 drafting 时不禁用：点击中止起草并弹确认保留正文；无正文时取消直接关闭', async () => {
    const { fetchMock, signals } = installPendingAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onClosed = vi.fn();
    const first = render(<Harness onClosed={onClosed} />);

    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '需要保留的正文' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls(fetchMock)).toHaveLength(1));
    const cancel = screen.getByRole('button', { name: '取消' }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    fireEvent.click(cancel);
    expect(signals[0].aborted).toBe(true);
    expect(onClosed).not.toHaveBeenCalled();
    const confirm = screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' });
    fireEvent.click(within(confirm).getByRole('button', { name: '继续写' }));
    expect((screen.getByLabelText('正文 Markdown') as HTMLTextAreaElement).value).toBe('需要保留的正文');
    expect((screen.getByRole('button', { name: 'AI 起草 / 润色' }) as HTMLButtonElement).disabled).toBe(false);
    expect(onClosed).not.toHaveBeenCalled();
    first.unmount();

    // 无正文时点取消：直接关闭并中止
    const onClosedEmpty = vi.fn();
    render(<Harness onClosed={onClosedEmpty} />);
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    await waitFor(() => expect(businessCalls(fetchMock)).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onClosedEmpty).toHaveBeenCalledTimes(1);
    expect(signals[1].aborted).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('AI 起草 60 秒超时：中止请求、解除 drafting 并显示可重试 role=alert；59 秒时尚未超时', async () => {
    vi.useFakeTimers();
    const { fetchMock, signals } = installPendingAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);
    render(<ScribeModal open onClose={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    expect(businessCalls(fetchMock)).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(59_999);
    });
    expect(signals[0].aborted).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    expect((screen.getByRole('button', { name: 'AI 起草中…' }) as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(signals[0].aborted).toBe(true);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('AI 起草超过 60 秒未响应，已停止本次请求，可重试');
    expect((screen.getByRole('button', { name: 'AI 起草 / 润色' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: '取消' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('AI 不可见 + 有正文时：起草仍先走发送确认门（不因 O-2 修复被绕过）', async () => {
    const { fetchMock } = installPendingAbortableFetch();
    vi.stubGlobal('fetch', fetchMock);
    const onClosed = vi.fn();
    render(<Harness onClosed={onClosed} />);
    fireEvent.click(screen.getByLabelText('AI 可见（给助手读）'));
    fireEvent.change(screen.getByLabelText('正文 Markdown'), { target: { value: '私密正文内容' } });
    fireEvent.click(screen.getByRole('button', { name: 'AI 起草 / 润色' }));
    expect(businessCalls(fetchMock)).toHaveLength(0);
    expect(screen.getByLabelText('确认发送正文给模型')).toBeTruthy();
    expect(screen.getByText(/以下正文将完整发送给模型/)).toBeTruthy();
    // 取消发送正文后关窗仍走脏稿确认，不静默丢稿
    fireEvent.click(screen.getByRole('button', { name: '取消，不发送正文' }));
    expect(businessCalls(fetchMock)).toHaveLength(0);
    esc();
    expect(screen.getByRole('dialog', { name: '放弃这篇未保存的笔记？' })).toBeTruthy();
    expect(onClosed).not.toHaveBeenCalled();
  });
});
