// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, useContext } from 'react';
import { StageN1Shell } from '../src/client/stage-n1/shell/index.tsx';
import { ShellActiveTabContext } from '../src/client/stage-n1/shell/index.tsx';
import { FiveShellEvolutionPage, FiveShellSettingsPage } from '../src/client/stage-n1/shell/ShellFiveBridge.tsx';
import { DocActionToolbar } from '../src/client/stage-n1/knowledge/DocActionToolbar.tsx';
import { ScribeModal } from '../src/client/stage-n1/knowledge/ScribeModal.tsx';
import { createStageN1Clients } from '../src/client/stage-n1/api-client.ts';

// Mock heavy inner pages with lightweight probes that record isActive props
vi.mock('../src/client/pages/EvolutionPage.tsx', () => ({
  EvolutionPage: (props: { isActive?: boolean }) => (
    <div data-testid="mock-evo" data-isactive={String(props.isActive)}>进化桩</div>
  ),
}));
vi.mock('../src/client/pages/SettingsPage.tsx', () => ({
  SettingsPage: (props: { isActive?: boolean; themeMode?: string; onThemeModeChange?: (m: string) => void }) => (
    <div data-testid="mock-settings" data-isactive={String(props.isActive)} data-theme-mode={props.themeMode}>
      <button type="button" onClick={() => props.onThemeModeChange?.('dark')}>切暗色桩</button>
    </div>
  ),
}));

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('ORANGE-4 5 页壳隐藏面板真实 isActive 门控', () => {
  it('切到「进化」时 EvolutionPage 收到 isActive=true，切走后变为 false（停止后台轮询）；设置页同理', () => {
    const clients = createStageN1Clients({ fetchImpl: vi.fn() });
    render(createElement(StageN1Shell, {
      pages: {
        ProjectPage: () => <div>项目页</div>,
        KnowledgePage: () => <div>记忆页</div>,
        BotPage: () => <div>BOT页</div>,
      },
      projectClient: clients.projectClient,
      knowledgeClient: clients.knowledgeClient,
      botClient: clients.botClient,
      openSession: vi.fn(),
      evolutionPage: <FiveShellEvolutionPage isActive={true} />,
      settingsPage: <FiveShellSettingsPage isActive={true} />,
    } as never));

    fireEvent.click(screen.getByRole('tab', { name: '进化' }));
    expect(screen.getByTestId('mock-evo').getAttribute('data-isactive')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: '设置' }));
    // 切走后进化面板仍保活挂载，但其 isActive 必须变 false！
    expect(screen.getByTestId('mock-evo').getAttribute('data-isactive')).toBe('false');
    expect(screen.getByTestId('mock-settings').getAttribute('data-isactive')).toBe('true');

    fireEvent.click(screen.getByRole('tab', { name: '项目' }));
    expect(screen.getByTestId('mock-settings').getAttribute('data-isactive')).toBe('false');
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
    let capturedSignal: AbortSignal | null = null;
    const fakeFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
      capturedSignal = (init?.signal as AbortSignal) ?? null;
      return new Promise<Response>(() => { /* 故意挂起模拟慢模型 */ });
    });
    vi.stubGlobal('fetch', fakeFetch);

    const { rerender } = render(<ScribeModal open={true} onClose={() => {}} />);
    const ta = screen.getByLabelText('正文 Markdown');
    fireEvent.change(ta, { target: { value: '初稿' } });
    fireEvent.click(screen.getByRole('button', { name: /AI 起草/ }));
    await waitFor(() => expect(capturedSignal).not.toBeNull());
    expect(capturedSignal!.aborted).toBe(false);

    rerender(<ScribeModal open={false} onClose={() => {}} />);
    expect(capturedSignal!.aborted).toBe(true);
    vi.unstubAllGlobals();
  });
});
