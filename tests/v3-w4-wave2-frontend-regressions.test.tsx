// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, useContext, type ReactNode } from 'react';
import { StageN1Shell } from '../src/client/stage-n1/shell/index.tsx';
import { ShellActiveTabContext } from '../src/client/stage-n1/shell/index.tsx';
import { FiveShellEvolutionPage, FiveShellSettingsPage } from '../src/client/stage-n1/shell/ShellFiveBridge.tsx';
import { DocActionToolbar } from '../src/client/stage-n1/knowledge/DocActionToolbar.tsx';
import { createStageN1Clients } from '../src/client/stage-n1/api-client.ts';
import { createMainWithWorkspace } from '../src/client/index.tsx';
import { installSoulShellMockFetch } from './soul-shell-mock-fetch';
import { clearDeepLinkQueue } from '../src/client/platform/navigator.ts';
import { clearSuperfishCache, uiMemory } from '../src/client/cache.ts';

// Mock heavy inner pages with lightweight probes that record isActive props
vi.mock('../src/client/pages/EvolutionPage.tsx', () => ({
  EvolutionPage: (props: { isActive?: boolean }) => (
    <div data-testid="mock-evo" data-isactive={String(props.isActive)}>进化桩</div>
  ),
}));
vi.mock('../src/client/pages/SettingsPage.tsx', () => ({
  SettingsPage: (props: { isActive?: boolean; themeMode?: string; onThemeModeChange?: (m: string) => void; companion?: ReactNode }) => (
    <div data-testid="mock-settings" data-isactive={String(props.isActive)} data-theme-mode={props.themeMode}>
      {props.companion}
      <button type="button" onClick={() => props.onThemeModeChange?.('dark')}>切暗色桩</button>
    </div>
  ),
}));


vi.mock('../src/client/stage-n1/project-follow/index.tsx', () => ({
  ProjectFollowPage: () => <div data-testid="mock-project-page">项目桩</div>,
}));
vi.mock('../src/client/stage-n1/knowledge/index.tsx', () => ({
  KnowledgePage: () => <div data-testid="mock-know-page">记忆桩</div>,
}));
vi.mock('../src/client/stage-n1/partner-bot/index.tsx', () => ({
  PartnerBotPage: () => <div data-testid="mock-bot-page">BOT桩</div>,
}));

afterEach(() => { cleanup(); clearDeepLinkQueue(); clearSuperfishCache(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('ORANGE-4 5 页壳隐藏面板真实 isActive 门控', () => {
  it('切到「超级肥鱼」真实 SheHomePage 收到 isActive=true（视频播放），切走后收到 isActive=false（视频暂停且保活不卸载），设置页 isActive 同步门控', async () => {
    installSoulShellMockFetch();
    uiMemory.lastSettingsGroup = 'prefs';
    const playSpy = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pauseSpy = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    render(createElement(StageN1Shell, {
      openSession: vi.fn(),
      evolutionPage: <FiveShellEvolutionPage isActive={true} />,
      settingsPage: <FiveShellSettingsPage isActive={true} />,
    } as never));

    fireEvent.click(screen.getByRole('tab', { name: '超级肥鱼' }));
    expect(screen.getByTestId('she-home-page')).toBeTruthy();
    const evoPanel = document.getElementById('sf-soul-panel-evolution')!;
    expect(evoPanel.style.display).toBe('block');
    const stageVideo = evoPanel.querySelector('video') as HTMLVideoElement | null;
    expect(stageVideo).not.toBeNull();
    await waitFor(() => expect(playSpy.mock.instances).toContain(stageVideo));

    const pauseCountBeforeSwitch = pauseSpy.mock.calls.length;
    fireEvent.click(screen.getByRole('tab', { name: '设置' }));
    // 切走后 SheHomePage 必须收到 isActive=false → SheHomeStage syncPlayback 暂停视频；面板保活 display:none 不卸载。
    await waitFor(() => expect(pauseSpy.mock.calls.length).toBeGreaterThan(pauseCountBeforeSwitch));
    expect(pauseSpy.mock.instances).toContain(stageVideo);
    expect(screen.getByTestId('she-home-page')).toBeTruthy();
    expect(evoPanel.style.display).toBe('none');
    expect(screen.getByTestId('mock-settings').getAttribute('data-isactive')).toBe('true');
    const playCountWhileHidden = playSpy.mock.calls.length;

    fireEvent.click(screen.getByRole('tab', { name: '现场' }));
    expect(screen.getByTestId('mock-settings').getAttribute('data-isactive')).toBe('false');
    expect(screen.getByTestId('mock-settings')).toBeTruthy(); // still mounted in keep-alive slot

    // Return to 超级肥鱼 → SheHomePage isActive=true again → resumes video play on the same mounted element.
    fireEvent.click(screen.getByRole('tab', { name: '超级肥鱼' }));
    await waitFor(() => expect(playSpy.mock.calls.length).toBeGreaterThan(playCountWhileHidden));
    expect(evoPanel.style.display).toBe('block');
  });
});

describe('ORANGE-5 受控主题模式传递', () => {
  it('FiveShellSettingsPage 受控 themeMode 透传给 SettingsPage 且 onThemeModeChange 回调外层', () => {
    const onChange = vi.fn();
    render(createElement(FiveShellSettingsPage, { isActive: false, themeMode: 'light', onThemeModeChange: onChange }));
    expect(screen.getByTestId('mock-settings').getAttribute('data-theme-mode')).toBe('light');
    fireEvent.click(screen.getByRole('button', { name: '切暗色桩' }));
    expect(onChange).toHaveBeenCalledWith('dark');
  });
});

describe('ORANGE-2 与 YELLOW-1 前端控件边界', () => {
  it('skill:/folder:/proposal: 前缀条目不渲染必 404 的 M27 引用按钮，普通 doc: 渲染', () => {
    const { rerender } = render(<DocActionToolbar docId="s1" kind="skill" title="职能" bodyMarkdown="文" sourceRefId="skill:s1" />);
    expect(screen.queryByRole('button', { name: '引用到推进组' })).toBeNull();

    rerender(<DocActionToolbar docId="d1" kind="doc" title="文档" bodyMarkdown="文" sourceRefId="folder:dir1" />);
    expect(screen.queryByRole('button', { name: '引用到推进组' })).toBeNull();

    rerender(<DocActionToolbar docId="d1" kind="doc" title="文档" bodyMarkdown="文" sourceRefId="doc:d1" />);
    expect(screen.getByRole('button', { name: '引用到推进组' })).toBeTruthy();
  });

  it('ScribeModal 关闭弹窗时中止在途润色请求（AbortController.signal aborted）', async () => {
    // Fresh module graph so the loading-tips cache is deterministically cold for scenario 1,
    // then run the same close gesture again against the warm cache (scenario 2).
    vi.resetModules();
    const [rtl, react] = await Promise.all([
      import('@testing-library/react'),
      import('react'),
    ]);
    const { ScribeModal: FreshScribeModal } = await import('../src/client/stage-n1/knowledge/ScribeModal.tsx');

    interface DraftCall {
      readonly url: URL;
      readonly method: string;
      readonly body: { readonly mode?: string; readonly currentText?: string; readonly instruction?: string } | null;
      readonly signal: AbortSignal | null;
      readonly promise: Promise<Response>;
    }
    const draftCalls: DraftCall[] = [];
    const unexpected: string[] = [];
    let tipsGets = 0;
    const fakeFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(raw, 'http://127.0.0.1');
      const method = String(init?.method ?? 'GET').toUpperCase();
      // Capture ONLY the scribe-draft POST; the tips GET driven by SfLoading has its own signal.
      if (method === 'POST' && url.pathname.endsWith('/n1/knowledge/w3/study/scribe-draft')) {
        const signal = (init?.signal as AbortSignal | undefined) ?? null;
        const promise = new Promise<Response>((_resolve, reject) => {
          if (!signal) return;
          if (signal.aborted) {
            reject(new DOMException('The operation was aborted.', 'AbortError'));
            return;
          }
          signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            { once: true },
          );
        });
        draftCalls.push({
          url,
          method,
          body: init?.body ? JSON.parse(String(init.body)) as DraftCall['body'] : null,
          signal,
          promise,
        });
        return promise;
      }
      if (method === 'GET' && url.pathname.endsWith('/loading-tips')) {
        tipsGets += 1;
        const payload = {
          ok: true,
          data: { tips: ['测试加载提示一', '测试加载提示二'] },
          meta: { ts: '2026-12-30T00:00:00.000Z', durationMs: 0 },
        };
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => payload,
          text: async () => JSON.stringify(payload),
        } as unknown as Response);
      }
      unexpected.push(`${method} ${url.pathname}`);
      return Promise.reject(new Error(`unexpected fetch: ${method} ${url.pathname}`));
    });
    vi.stubGlobal('fetch', fakeFetch);

    const runCloseScenario = async (label: 'cold' | 'hot') => {
      const draftBefore = draftCalls.length;
      const tipsBefore = tipsGets;
      const view = rtl.render(react.createElement(FreshScribeModal, { open: true, onClose: () => {} }));
      try {
        const ta = rtl.screen.getByLabelText('正文 Markdown');
        rtl.fireEvent.change(ta, { target: { value: '初稿' } });
        rtl.fireEvent.click(rtl.screen.getByRole('button', { name: /AI 起草/ }));
        await rtl.waitFor(() => expect(draftCalls.length).toBe(draftBefore + 1));
        const call = draftCalls[draftBefore]!;
        expect(call.method).toBe('POST');
        expect(call.url.pathname.endsWith('/n1/knowledge/w3/study/scribe-draft')).toBe(true);
        // The non-empty editor body selects "polish" and sends the real current text.
        expect(call.body?.mode).toBe('polish');
        expect(call.body?.currentText).toBe('初稿');
        expect(call.signal, `${label}: draft request must carry an AbortSignal`).not.toBeNull();
        expect(call.signal!.aborted, `${label}: in-flight signal starts un-aborted`).toBe(false);
        // Cold cache issues exactly one independent loading-tips GET; warm cache issues none.
        if (label === 'cold') await rtl.waitFor(() => expect(tipsGets).toBe(tipsBefore + 1));
        else expect(tipsGets).toBe(tipsBefore);

        view.rerender(react.createElement(FreshScribeModal, { open: false, onClose: () => {} }));
        // Same signal captured for the draft must flip false -> true; the hung promise rejects.
        expect(call.signal!.aborted, `${label}: closing must abort the draft signal`).toBe(true);
        await expect(call.promise).rejects.toMatchObject({ name: 'AbortError' });
        await rtl.waitFor(() => expect(rtl.screen.queryByRole('dialog')).toBeNull());
        expect(draftCalls.length, `${label}: exactly one draft request`).toBe(draftBefore + 1);
      } finally {
        view.unmount();
        rtl.cleanup();
      }
    };

    try {
      await runCloseScenario('cold');
      await runCloseScenario('hot');
      expect(tipsGets).toBe(1);
      expect(draftCalls).toHaveLength(2);
      expect(unexpected).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('N-YELLOW-2 与暗色卡片真实 DOM 验证（非 mock 断言）', () => {
  it('MainWithWorkspace 根节点随设置主题回调更新 data-theme 与 --sf-* 变量，并响应 documentElement 主题属性变化', async () => {
    installSoulShellMockFetch();
    uiMemory.lastSettingsGroup = 'prefs';
    document.documentElement.removeAttribute('data-ds-theme-source');
    document.documentElement.style.colorScheme = 'light';
    document.body.removeAttribute('data-ds-dark-theme');
    const Comp = createMainWithWorkspace(() => ({ ok: true }));
    render(createElement(Comp));
    const root = document.querySelector('.sf-root') as HTMLElement;
    expect(root).not.toBeNull();
    expect(root.getAttribute('data-theme')).toBe('light');

    // 切到设置页 -> 点击「切暗色桩」（SettingsPage 被 mock 但按钮回调走真实 FiveShellSettingsPage -> MainWithWorkspace 受控 themeMode）
    fireEvent.click(screen.getByRole('tab', { name: '设置' }));
    fireEvent.click(await screen.findByRole('button', { name: '切暗色桩' }));
    await waitFor(() => expect(root.getAttribute('data-theme')).toBe('dark'));
    expect(root.style.getPropertyValue('--sf-bg')).not.toBe('');

    // 验证暗色模式下收纳卡背景与标题均使用 --sf-surface / --sf-ink（不再是纯白回退）
    const card = document.querySelector('section[aria-label="本体与能力授权收纳"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.style.background).toContain('--sf-surface');
    expect(card.style.color).toContain('--sf-ink');

    expect(root.getAttribute('data-theme')).toBe('dark');
  });
});
