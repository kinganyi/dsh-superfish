// @vitest-environment jsdom
// agent-link-spectate：外部绑定目标（包内 Codex 等）只读旁观窗口回归。
// 覆盖：回合映射 / 打开即拉取 / 单飞与迟到丢弃 / 失败保旧块 / 代次切换整块替换 /
// STALE 不改源 / sendNote 只读拒绝 / retry 立即刷新 / close+disposeAll 清理 / CustomEvent 桥接。
import { act, cleanup, render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SPECTATE_LINK_DEFAULT_POLL_MS,
  SPECTATE_LINK_NOTICE_ID,
  SPECTATE_LINK_READONLY_MESSAGE,
  SpectateManager,
  agentLinkTurnsToBlocks,
  agentLinkWindowKey,
  isAgentLinkGenerationError,
} from '../src/client/spectate/manager.ts';
import {
  AGENT_LINK_DEFAULT_API_BASE,
  AGENT_LINK_OBSERVE_PATH,
  AgentLinkSourceError,
  createAgentLinkObserveSource,
  openAgentLinkSpectateWindow,
} from '../src/client/spectate/agent-link-source.ts';
import {
  SUPERFISH_AGENT_LINK_SPECTATE_EVENT,
  applySpectate,
} from '../src/client/spectate/index.tsx';
import { SpectateOverlayHost } from '../src/client/spectate/SpectateWindows.tsx';
import type {
  SpectateBlock,
  SpectateClientContext,
  SpectateLinkSource,
  SpectateSessionsLike,
  SpectateWindowState,
} from '../src/client/spectate/types.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type LinkResult = Awaited<ReturnType<SpectateLinkSource['load']>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

/** 最小可用的 Response 形状（不依赖 jsdom 是否暴露全局 Response）。 */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function noticeOf(state: SpectateWindowState): Extract<SpectateBlock, { kind: 'notice' }> {
  const notice = state.blocks[0];
  expect(notice?.kind).toBe('notice');
  return notice as Extract<SpectateBlock, { kind: 'notice' }>;
}

describe('agentLinkTurnsToBlocks 纯映射', () => {
  it('user/assistant 直接映射为旁观块（assistant streaming:false），eventId 生成稳定 id', () => {
    const blocks = agentLinkTurnsToBlocks([
      { role: 'user', text: '你好', eventId: 'e1' },
      { role: 'assistant', text: '在的', eventId: 'e2' },
      { role: 'user', text: '没有 eventId' },
    ]);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toMatchObject({ kind: 'user', text: '你好', id: 'link-user-e1' });
    expect(blocks[1]).toMatchObject({
      kind: 'assistant',
      text: '在的',
      id: 'link-assistant-e2',
      streaming: false,
    });
    expect(blocks[2]).toMatchObject({ kind: 'user', text: '没有 eventId' });
    expect(new Set(blocks.map((block) => block.id)).size).toBe(3);
  });

  it('重复 id 自动去重，非法 role 被忽略', () => {
    const blocks = agentLinkTurnsToBlocks([
      { role: 'user', text: 'a', eventId: 'dup' },
      { role: 'user', text: 'b', eventId: 'dup' },
      { role: 'assistant', text: 'c' },
      { role: 'tool', text: '不该出现' } as never,
    ]);
    expect(blocks.map((block) => block.id)).toEqual([
      'link-user-dup',
      'link-user-dup-2',
      'link-assistant-2',
    ]);
    expect(blocks.every((block) => block.kind === 'user' || block.kind === 'assistant')).toBe(true);
  });

  it('isAgentLinkGenerationError 识别 STALE/GENERATION；普通错误不误判', () => {
    expect(isAgentLinkGenerationError({ code: 'STALE_GENERATION' })).toBe(true);
    expect(isAgentLinkGenerationError({ code: 'LINK_STALE' })).toBe(true);
    expect(isAgentLinkGenerationError(new Error('expectedGeneration mismatch'))).toBe(true);
    expect(isAgentLinkGenerationError(new Error('network down'))).toBe(false);
    expect(isAgentLinkGenerationError(undefined)).toBe(false);
  });
});

describe('外部只读旁观窗口生命周期', () => {
  it('openAgentLink 立即 load（带 expectedGeneration 与 signal），成功后 ready + notice/映射块 + 末尾 reveal；key 带前缀', async () => {
    const load = vi.fn(async () => ({
      turns: [
        { role: 'user', text: 'u1', eventId: 'e1' },
        { role: 'assistant', text: 'a1', eventId: 'e2' },
      ],
      generation: 3,
    }));
    const sessions = { retain: vi.fn() } as unknown as SpectateSessionsLike;
    const manager = new SpectateManager({ sessions });
    const key = manager.openAgentLink({
      sessionUid: 'u-1',
      generation: 3,
      title: '包内 Codex',
      source: { load, pollIntervalMs: 0 },
    });
    expect(key).toBe('agent-link:u-1');
    expect(key).toBe(agentLinkWindowKey('u-1'));
    expect(key).not.toBe('u-1');
    expect(load).toHaveBeenCalledTimes(1);
    expect(load.mock.calls[0][0]).toBe(3);
    expect(load.mock.calls[0][1]).toBeInstanceOf(AbortSignal);
    expect(manager.getWindow(key)?.loadState).toBe('loading');
    expect(manager.getWindow(key)?.link).toEqual({ sessionUid: 'u-1', generation: 3 });
    expect(manager.getWindow(key)?.readOnly).toBe(true);

    await flush();
    const state = manager.getWindow(key)!;
    expect(state.loadState).toBe('ready');
    expect(state.errorMessage).toBeNull();
    expect(state.title).toBe('包内 Codex');
    expect(state.link).toEqual({ sessionUid: 'u-1', generation: 3 });
    expect(state.readOnly).toBe(true);
    const notice = noticeOf(state);
    expect(notice.id).toBe(SPECTATE_LINK_NOTICE_ID);
    expect(notice.tone).toBe('info');
    expect(notice.text).toContain('外部目标只读旁观');
    expect(notice.text).toContain('包内 Codex');
    expect(state.blocks.slice(1).map((block) => block.kind)).toEqual(['user', 'assistant']);
    expect(state.status.label).toContain('只读');
    expect(state.revealedStartIndex).toBe(0);
    expect(state.revealedUnitCount).toBe(2);
    expect(sessions.retain).not.toHaveBeenCalled();
  });

  it('同 sessionUid 重复打开只置顶不叠窗；同一 source 不重复拉取；换新 source 刷新来源并重新拉取', async () => {
    const firstLoad = vi.fn(async () => ({
      turns: [{ role: 'user', text: 'old' }],
      generation: 1,
    }));
    const secondLoad = vi.fn(async () => ({
      turns: [{ role: 'user', text: 'new' }],
      generation: 1,
    }));
    const manager = new SpectateManager();
    const sharedSource: SpectateLinkSource = { load: firstLoad, pollIntervalMs: 0 };
    const key = manager.openAgentLink({
      sessionUid: 'u-2',
      generation: 1,
      title: '旧标题',
      source: sharedSource,
    });
    await flush();
    expect(firstLoad).toHaveBeenCalledTimes(1);

    const again = manager.openAgentLink({
      sessionUid: 'u-2',
      title: '旧标题',
      source: sharedSource,
    });
    // 用同一个 source 对象重复打开：只置顶、不再拉取。
    expect(again).toBe(key);
    expect(sharedSource.load).toBe(firstLoad);
    manager.openAgentLink({
      sessionUid: 'u-2',
      title: '旧标题',
      source: sharedSource,
    });
    expect(firstLoad).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows).toHaveLength(1);

    // 换新 source → 刷新来源并重新拉取（仍只有 1 个窗口）
    const key2 = manager.openAgentLink({
      sessionUid: 'u-2',
      title: '新标题',
      source: { load: secondLoad, pollIntervalMs: 0 },
    });
    expect(key2).toBe(key);
    expect(secondLoad).toHaveBeenCalledTimes(1);
    expect(manager.getSnapshot().windows).toHaveLength(1);
    await flush();
    const state = manager.getWindow(key2)!;
    expect(state.title).toBe('新标题');
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === 'old')).toBe(false);
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === 'new')).toBe(true);
    expect(key).toBe('agent-link:u-2');
  });

  it('单飞：上一请求未回时 retry 不并发第二次；完成后按 pollIntervalMs 才调度下一次轮询', async () => {
    vi.useFakeTimers();
    const first = deferred<LinkResult>();
    const second = deferred<LinkResult>();
    const load = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-3',
      title: '单飞',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 50 },
    });
    expect(load).toHaveBeenCalledTimes(1);
    manager.retry(key);
    manager.retry(key);
    expect(load).toHaveBeenCalledTimes(1);

    first.resolve({ turns: [{ role: 'user', text: 'ok1' }], generation: 1 });
    await flush();
    expect(manager.getWindow(key)!.loadState).toBe('ready');
    await vi.advanceTimersByTimeAsync(49);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);

    // 第二次仍在途：retry 不并发
    manager.retry(key);
    expect(load).toHaveBeenCalledTimes(2);
    second.resolve({ turns: [{ role: 'user', text: 'ok2' }], generation: 1 });
    await flush();
    const state = manager.getWindow(key)!;
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === 'ok2')).toBe(true);
    manager.disposeAll();
  });

  it('首次失败置 loadState=error + 友好 errorMessage；retry 立即刷新并恢复 ready', async () => {
    const load = vi
      .fn()
      .mockRejectedValueOnce(new AgentLinkSourceError('LINK_OBSERVE_NETWORK', '网络不可用'))
      .mockResolvedValueOnce({ turns: [{ role: 'assistant', text: '恢复了' }], generation: 2 });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-4',
      title: '失败',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    await flush();
    let state = manager.getWindow(key)!;
    expect(state.loadState).toBe('error');
    expect(state.errorMessage).toContain('读取外部目标失败');
    expect(state.errorMessage).toContain('网络不可用');
    expect(state.blocks).toHaveLength(0);
    expect(state.status.phase).toBe('error');

    manager.retry(key);
    expect(load).toHaveBeenCalledTimes(2);
    await flush();
    state = manager.getWindow(key)!;
    expect(state.loadState).toBe('ready');
    expect(state.errorMessage).toBeNull();
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '恢复了')).toBe(true);
  });

  it('刷新中途失败不清空已有 blocks：只 notice/status 提示暂时未刷新，loadState 保持 ready；恢复后清提示', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ turns: [{ role: 'user', text: '保留我' }], generation: 1 })
      .mockRejectedValueOnce(new Error('暂时断线'))
      .mockResolvedValueOnce({
        turns: [
          { role: 'user', text: '保留我' },
          { role: 'assistant', text: '新回复' },
        ],
        generation: 1,
      });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-5',
      title: '保旧块',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    await flush();
    manager.retry(key);
    await flush();
    let state = manager.getWindow(key)!;
    expect(state.loadState).toBe('ready');
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '保留我')).toBe(true);
    expect(noticeOf(state).tone).toBe('warn');
    expect(noticeOf(state).text).toContain('暂时未刷新');
    expect(state.status.phase).toBe('error');
    expect(state.status.label).toContain('暂时未刷新');

    manager.retry(key);
    await flush();
    state = manager.getWindow(key)!;
    expect(noticeOf(state).tone).toBe('info');
    expect(noticeOf(state).text).not.toContain('暂时未刷新');
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '新回复')).toBe(true);
    expect(state.status.label).toContain('已同步');
  });

  it('代次变化：整块替换（旧代次回合不混入）+ notice 明确「目标绑定已切换」，后续 load 带新 expectedGeneration', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({
        turns: [
          { role: 'user', text: '旧代次问题' },
          { role: 'assistant', text: '旧代次回答' },
        ],
        generation: 1,
      })
      .mockResolvedValueOnce({
        turns: [
          { role: 'user', text: '新代次问题' },
          { role: 'assistant', text: '新代次回答' },
        ],
        generation: 2,
      })
      .mockResolvedValueOnce({
        turns: [
          { role: 'user', text: '新代次问题' },
          { role: 'assistant', text: '新代次回答' },
          { role: 'assistant', text: '刷新' },
        ],
        generation: 2,
      });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-6',
      generation: 1,
      title: '代次',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    await flush();
    expect(load.mock.calls[0][0]).toBe(1);
    expect(
      manager.getWindow(key)!.blocks.some((block) => block.kind === 'assistant' && block.text === '旧代次回答'),
    ).toBe(true);

    manager.retry(key);
    await flush();
    expect(load.mock.calls[1][0]).toBe(1);
    let state = manager.getWindow(key)!;
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '旧代次回答')).toBe(false);
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '新代次回答')).toBe(true);
    expect(noticeOf(state).text).toContain('目标绑定已切换');
    expect(state.link).toEqual({ sessionUid: 'u-6', generation: 2 });

    manager.retry(key);
    await flush();
    expect(load.mock.calls[2][0]).toBe(2);
    state = manager.getWindow(key)!;
    expect(noticeOf(state).text).toContain('目标绑定已切换');
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '刷新')).toBe(true);
  });

  it('轮询刷新遇到代次变化同样整块替换并提示（默认按 source.pollIntervalMs 定时）', async () => {
    vi.useFakeTimers();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ turns: [{ role: 'user', text: '一' }], generation: 1 })
      .mockResolvedValueOnce({ turns: [{ role: 'user', text: '二' }], generation: 2 });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'poll-1',
      generation: 1,
      title: '轮询',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 100 },
    });
    await flush();
    expect(manager.getWindow(key)!.loadState).toBe('ready');
    await vi.advanceTimersByTimeAsync(100);
    expect(load).toHaveBeenCalledTimes(2);
    await flush();
    const state = manager.getWindow(key)!;
    expect(load.mock.calls[1][0]).toBe(1);
    expect(state.link).toEqual({ sessionUid: 'poll-1', generation: 2 });
    expect(noticeOf(state).text).toContain('目标绑定已切换');
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '一')).toBe(false);
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '二')).toBe(true);
    manager.disposeAll();
  });

  it('默认轮询约 4000ms；pollIntervalMs<=0 关闭自动轮询；close 清掉已排定的定时器', async () => {
    const setTimer = vi.fn((_callback: () => void, _ms: number) => 7);
    const clearTimer = vi.fn();
    const manager = new SpectateManager({ setTimer, clearTimer });
    const load = vi.fn(async () => ({ turns: [] }) as LinkResult);
    const key = manager.openAgentLink({
      sessionUid: 'default-poll',
      title: '默认',
      source: { load: load as unknown as SpectateLinkSource['load'] },
    });
    await flush();
    expect(SPECTATE_LINK_DEFAULT_POLL_MS).toBe(4000);
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(setTimer.mock.calls[0][1]).toBe(SPECTATE_LINK_DEFAULT_POLL_MS);
    manager.close(key);
    expect(clearTimer).toHaveBeenCalledWith(7);

    const offTimer = vi.fn();
    const manager2 = new SpectateManager({ setTimer: offTimer });
    manager2.openAgentLink({
      sessionUid: 'off-poll',
      title: '关闭轮询',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    await flush();
    expect(offTimer).not.toHaveBeenCalled();
    manager2.disposeAll();
    manager.disposeAll();
  });

  it('STALE/GENERATION 错误不盲目改源或改期望代次：保旧块并提示到绑定面板确认', async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce({ turns: [{ role: 'user', text: '旧内容' }], generation: 1 })
      .mockRejectedValueOnce(new AgentLinkSourceError('STALE_GENERATION', 'expectedGeneration 已过期'))
      .mockResolvedValueOnce({ turns: [{ role: 'user', text: '确认后' }], generation: 1 });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-7',
      generation: 1,
      title: '过期',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    await flush();
    manager.retry(key);
    await flush();
    let state = manager.getWindow(key)!;
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '旧内容')).toBe(true);
    expect(noticeOf(state).text).toContain('绑定面板确认');
    expect(state.status.label).toContain('暂时未刷新');
    expect(state.link).toEqual({ sessionUid: 'u-7', generation: 1 });

    manager.retry(key);
    expect(load.mock.calls[2][0]).toBe(1);
    await flush();
    state = manager.getWindow(key)!;
    expect(state.link).toEqual({ sessionUid: 'u-7', generation: 1 });
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '确认后')).toBe(true);
  });

  it('换源时旧请求被 abort，晚到的旧响应丢弃，绝不覆盖新来源内容', async () => {
    const oldDeferred = deferred<LinkResult>();
    let oldSignal: AbortSignal | undefined;
    const oldLoad = vi.fn((_generation: number | null, signal?: AbortSignal) => {
      oldSignal = signal;
      return oldDeferred.promise;
    });
    const newLoad = vi.fn(async () => ({
      turns: [{ role: 'user', text: '新来源' }],
      generation: 1,
    }));
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'late-1',
      generation: 1,
      title: '旧来源',
      source: { load: oldLoad as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    expect(oldSignal?.aborted).toBe(false);
    manager.openAgentLink({
      sessionUid: 'late-1',
      title: '新来源',
      source: { load: newLoad as unknown as SpectateLinkSource['load'], pollIntervalMs: 0 },
    });
    expect(oldSignal?.aborted).toBe(true);
    await flush();
    // 旧响应晚到：不得覆盖新来源内容。
    oldDeferred.resolve({ turns: [{ role: 'user', text: '旧响应不该出现' }], generation: 1 });
    await flush();
    const state = manager.getWindow(key)!;
    expect(state.title).toBe('新来源');
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '旧响应不该出现')).toBe(false);
    expect(state.blocks.some((block) => block.kind === 'user' && block.text === '新来源')).toBe(true);
  });

  it('sendNote 对 link 窗口一律只读拒绝，绝不调用宿主 sessions.retain 或宿主 prompt', async () => {
    const prompt = vi.fn(async () => ({ ok: true, value: { accepted: true } }));
    const retain = vi.fn(() => ({
      ready: Promise.resolve({ session: { prompt } }),
      release: vi.fn(),
    }));
    const sessions = { retain } as unknown as SpectateSessionsLike;
    const manager = new SpectateManager({ sessions });
    const key = manager.openAgentLink({
      sessionUid: 'u-8',
      title: '只读',
      source: {
        load: vi.fn(async () => ({ turns: [{ role: 'user', text: 'hi' }] })) as unknown as SpectateLinkSource['load'],
        pollIntervalMs: 0,
      },
    });
    await flush();
    const result = await manager.sendNote(key, '请帮我发出去');
    expect(result).toEqual({ ok: false, message: SPECTATE_LINK_READONLY_MESSAGE });
    expect(result.message).toBe('外部目标请在绑定面板确认后发送');
    expect(retain).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    const state = manager.getWindow(key)!;
    expect(state.sending).toBe(false);
    expect(state.sendReceiptOk).toBe(false);
    expect(state.sendReceipt).toBe(SPECTATE_LINK_READONLY_MESSAGE);
  });

  it('close / disposeAll 清理定时器与 AbortController；关闭或销毁后的晚到响应不复活窗口', async () => {
    vi.useFakeTimers();
    const first = deferred<LinkResult>();
    const signals: AbortSignal[] = [];
    const load = vi.fn((_generation: number | null, signal?: AbortSignal) => {
      signals.push(signal!);
      return first.promise;
    });
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'u-9',
      title: '关闭',
      source: { load: load as unknown as SpectateLinkSource['load'], pollIntervalMs: 1000 },
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(signals[0].aborted).toBe(false);
    manager.close(key);
    expect(signals[0].aborted).toBe(true);
    expect(manager.getWindow(key)).toBeUndefined();
    first.resolve({ turns: [{ role: 'user', text: '迟到的响应' }], generation: 1 });
    await flush();
    expect(manager.getWindow(key)).toBeUndefined();
    expect(manager.getSnapshot().windows).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(1);

    // 成功后再关：已排定的轮询定时器被清理，不再拉取。
    const load2 = vi.fn(async () => ({ turns: [{ role: 'user', text: 'ok' }] }));
    const key2 = manager.openAgentLink({
      sessionUid: 'u-10',
      title: '关闭2',
      source: { load: load2 as unknown as SpectateLinkSource['load'], pollIntervalMs: 1000 },
    });
    await flush();
    expect(manager.getWindow(key2)!.loadState).toBe('ready');
    manager.close(key2);
    await vi.advanceTimersByTimeAsync(5000);
    expect(load2).toHaveBeenCalledTimes(1);

    // disposeAll：所有在途请求 abort、窗口清空、之后不再受理。
    const third = deferred<LinkResult>();
    const signals3: AbortSignal[] = [];
    const load3 = vi.fn((_generation: number | null, signal?: AbortSignal) => {
      signals3.push(signal!);
      return third.promise;
    });
    const key3 = manager.openAgentLink({
      sessionUid: 'u-11',
      title: '销毁',
      source: { load: load3 as unknown as SpectateLinkSource['load'], pollIntervalMs: 1000 },
    });
    expect(manager.getSnapshot().windows.some((win) => win.sessionId === key3)).toBe(true);
    manager.disposeAll();
    expect(signals3[0].aborted).toBe(true);
    expect(manager.getSnapshot().windows).toHaveLength(0);
    third.resolve({ turns: [{ role: 'user', text: '迟到' }] });
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load3).toHaveBeenCalledTimes(1);
    expect(
      manager.openAgentLink({
        sessionUid: 'u-12',
        title: 'x',
        source: {
          load: vi.fn(async () => ({ turns: [] })) as unknown as SpectateLinkSource['load'],
        },
      }),
    ).toBe('');
  });

  it('reveal 末尾语义单元：超过 12 条只显示末尾 12 条，requestOlder 本地展开更早内容（不访问宿主）', async () => {
    const turns = Array.from({ length: 15 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `消息${index}`,
      eventId: `e${index}`,
    }));
    const sessions = { retain: vi.fn() } as unknown as SpectateSessionsLike;
    const manager = new SpectateManager({ sessions });
    const key = manager.openAgentLink({
      sessionUid: 'u-13',
      title: '长对话',
      source: {
        load: vi.fn(async () => ({ turns })) as unknown as SpectateLinkSource['load'],
        pollIntervalMs: 0,
      },
    });
    await flush();
    let state = manager.getWindow(key)!;
    expect(state.revealedStartIndex).toBe(3);
    expect(state.revealedUnitCount).toBe(12);
    const shownTexts = state.blocks.slice(1).map((block) => (block as { text: string }).text);
    expect(shownTexts).toHaveLength(12);
    expect(shownTexts[0]).toBe('消息3');
    expect(shownTexts[11]).toBe('消息14');
    expect(state.hasMore).toBe(true);

    expect(manager.requestOlder(key)).toBe(true);
    state = manager.getWindow(key)!;
    expect(state.revealedStartIndex).toBe(0);
    expect(state.revealedUnitCount).toBe(15);
    expect(state.blocks.slice(1)).toHaveLength(15);
    expect(state.hasMore).toBe(false);
    expect(manager.requestOlder(key)).toBe(false);
    expect(sessions.retain).not.toHaveBeenCalled();
  });
});

describe('createAgentLinkObserveSource / openAgentLinkSpectateWindow', () => {
  it('默认 apiBase 为 /superfish/api：POST observe 精确 body 并解析 {ok:true,data:{turns}} 信封', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        data: {
          turns: [
            { role: 'user', text: '你好', eventId: 'e1' },
            { role: 'assistant', text: '你好！', eventId: 'e2' },
          ],
          generation: 4,
          note: '已同步',
        },
      }),
    );
    const source = createAgentLinkObserveSource({
      sessionUid: 'uid-1',
      generation: 4,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(source.pollIntervalMs).toBeGreaterThan(0);
    const result = await source.load(4);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/superfish/api/agent-links/observe');
    expect(url.startsWith('/')).toBe(true);
    expect(url).not.toMatch(/^https?:/u);
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ sessionUid: 'uid-1', expectedGeneration: 4 });
    expect(result).toEqual({
      turns: [
        { role: 'user', text: '你好', eventId: 'e1' },
        { role: 'assistant', text: '你好！', eventId: 'e2' },
      ],
      generation: 4,
      note: '已同步',
    });
    expect(AGENT_LINK_DEFAULT_API_BASE).toBe('/superfish/api');
    expect(AGENT_LINK_OBSERVE_PATH).toBe('/agent-links/observe');
  });

  it('非 2xx / ok=false 抛带 code 的错误；STALE 错误可被上层识别为代次问题', async () => {
    const httpError = vi.fn(async () =>
      jsonResponse({ ok: false, error: { code: 'STALE_GENERATION', message: '代次已切换' } }, 409),
    );
    const source = createAgentLinkObserveSource({
      sessionUid: 'uid-2',
      fetchImpl: httpError as unknown as typeof fetch,
    });
    await expect(source.load(1)).rejects.toMatchObject({
      code: 'STALE_GENERATION',
      message: '代次已切换',
    });
    expect(isAgentLinkGenerationError({ code: 'STALE_GENERATION' })).toBe(true);

    const okFalse = vi.fn(async () =>
      jsonResponse({ ok: false, error: { code: 'LINK_OFFLINE', message: '目标离线' } }, 200),
    );
    await expect(
      createAgentLinkObserveSource({
        sessionUid: 'uid-2',
        fetchImpl: okFalse as unknown as typeof fetch,
      }).load(null),
    ).rejects.toMatchObject({ code: 'LINK_OFFLINE', message: '目标离线' });

    const badJson = vi.fn(async () => jsonResponse('not-json', 500));
    await expect(
      createAgentLinkObserveSource({
        sessionUid: 'uid-2',
        fetchImpl: badJson as unknown as typeof fetch,
      }).load(null),
    ).rejects.toMatchObject({ code: 'LINK_OBSERVE_HTTP_500' });

    const invalidEnvelope = vi.fn(async () => jsonResponse({ ok: true, data: {} }, 200));
    await expect(
      createAgentLinkObserveSource({
        sessionUid: 'uid-2',
        fetchImpl: invalidEnvelope as unknown as typeof fetch,
      }).load(null),
    ).rejects.toMatchObject({ code: 'LINK_OBSERVE_INVALID_RESPONSE' });

    const network = vi.fn(async () => {
      throw new Error('connect ECONNREFUSED');
    });
    await expect(
      createAgentLinkObserveSource({
        sessionUid: 'uid-2',
        fetchImpl: network as unknown as typeof fetch,
      }).load(null),
    ).rejects.toMatchObject({ code: 'LINK_OBSERVE_NETWORK' });
  });

  it('自定义 apiBase 去尾斜杠；openAgentLinkSpectateWindow 走 fetch 并打开只读窗口', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        data: {
          turns: [{ role: 'assistant', text: '来自外部', eventId: 'e9' }],
          generation: 2,
        },
      }),
    );
    const manager = new SpectateManager();
    const key = openAgentLinkSpectateWindow(manager, {
      sessionUid: 'uid-3',
      generation: 2,
      title: '包内 Codex',
      apiBase: '/custom/api/',
      fetchImpl: fetchMock as unknown as typeof fetch,
      pollIntervalMs: 0,
    });
    expect(key).toBe('agent-link:uid-3');
    await flush();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/custom/api/agent-links/observe');
    expect(JSON.parse(String(init.body))).toEqual({ sessionUid: 'uid-3', expectedGeneration: 2 });
    const state = manager.getWindow(key)!;
    expect(state.loadState).toBe('ready');
    expect(state.title).toBe('包内 Codex');
    expect(state.blocks.some((block) => block.kind === 'assistant' && block.text === '来自外部')).toBe(true);
    manager.disposeAll();
  });
});

describe('SpectateWindows 渲染与 CustomEvent 桥接', () => {
  it('link 窗口渲染只读 badge（字号>=15px）、通知与对话；外层 pointer-events none、窗本体 auto；无宿主就绪错误', async () => {
    const manager = new SpectateManager();
    const key = manager.openAgentLink({
      sessionUid: 'view-1',
      generation: 1,
      title: '包内 Codex',
      source: {
        load: vi.fn(async () => ({
          turns: [
            { role: 'user', text: '外部提问' },
            { role: 'assistant', text: '外部回答' },
          ],
          generation: 1,
        })) as unknown as SpectateLinkSource['load'],
        pollIntervalMs: 0,
      },
    });
    await flush();
    const { container } = render(<SpectateOverlayHost manager={manager} />);
    await act(async () => {
      await flush();
    });
    const root = container.querySelector('[data-spectate-root]') as HTMLElement;
    expect(root.style.pointerEvents).toBe('none');
    const win = container.querySelector(`[data-spectate-window="${key}"]`) as HTMLElement;
    expect(win).not.toBeNull();
    expect(win.style.pointerEvents).toBe('auto');
    expect(win.getAttribute('data-spectate-readonly')).toBe('1');
    expect(win.getAttribute('aria-label')).toContain('旁观：包内 Codex');
    const badge = win.querySelector('[data-spectate-readonly-badge]') as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.getAttribute('aria-label')).toContain('外部目标只读旁观');
    expect(badge.textContent).toContain('只读');
    const badgeText = badge.querySelector('span') as HTMLElement;
    expect(parseFloat(badgeText.style.fontSize)).toBeGreaterThanOrEqual(15);
    const notice = win.querySelector('[data-spectate-block-id="spectate-link-notice"] > div') as HTMLElement;
    expect(notice).not.toBeNull();
    expect(parseFloat(notice.style.fontSize)).toBeGreaterThanOrEqual(15);
    expect(notice.textContent).toContain('外部目标只读旁观');
    expect(win.textContent).toContain('外部提问');
    expect(win.textContent).toContain('外部回答');
    expect(win.textContent).not.toContain('会话观察服务尚未就绪');
    manager.disposeAll();
  });

  it('applySpectate 监听 CustomEvent：合法 detail 经 observe 源打开只读窗口；非法 detail 忽略；cleanup 后卸载监听', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        ok: true,
        data: {
          turns: [{ role: 'user', text: '桥接对话', eventId: 'e1' }],
          generation: 2,
        },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const observeCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url) === '/superfish/api/agent-links/observe');
    const records: Array<{ options: Record<string, unknown>; component: unknown }> = [];
    const slots = {
      inject(_slot: string, callback: () => () => void): () => void {
        return callback();
      },
      register(options: Record<string, unknown>, component: unknown): () => void {
        records.push({ options, component });
        return () => {};
      },
    };
    const ctx = { slots, get: () => undefined } as unknown as SpectateClientContext;
    const dispose = applySpectate(ctx);
    const overlay = records.find((record) => record.options.name === 'shell.overlay');
    expect(overlay).toBeDefined();
    const Overlay = overlay!.component as () => ReactElement;
    const { container } = render(<Overlay />);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, {
          detail: { sessionUid: 'bridge-1', generation: 2, title: '桥接目标' },
        }),
      );
      await flush(12);
    });
    // SfLoading 加载态挂载时会静默 GET /superfish/api/loading-tips（主线既有行为，测试桩按路径过滤）。
    expect(observeCalls()).toHaveLength(1);
    const [url, init] = observeCalls()[0] as unknown as [string, RequestInit];
    expect(url).toBe('/superfish/api/agent-links/observe');
    expect(JSON.parse(String(init.body))).toEqual({ sessionUid: 'bridge-1', expectedGeneration: 2 });
    const win = container.querySelector('[data-spectate-window="agent-link:bridge-1"]') as HTMLElement;
    expect(win).not.toBeNull();
    expect(win.textContent).toContain('桥接目标');
    expect(win.textContent).toContain('桥接对话');

    // 非法 detail 一律忽略。
    window.dispatchEvent(new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, { detail: null }));
    window.dispatchEvent(new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, { detail: {} }));
    window.dispatchEvent(new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, { detail: { sessionUid: '' } }));
    window.dispatchEvent(new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, { detail: { sessionUid: 123 } }));
    window.dispatchEvent(
      new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, {
        detail: { sessionUid: 'bridge-bad', generation: 'x' },
      }),
    );
    window.dispatchEvent(
      new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, {
        detail: { sessionUid: 'bridge-bad2', title: 7 },
      }),
    );
    await act(async () => {
      await flush();
    });
    expect(observeCalls()).toHaveLength(1);

    // cleanup：卸载监听并释放窗口；之后派发事件不得再发请求。
    await act(async () => {
      dispose();
      await flush();
    });
    expect(container.querySelector('[data-spectate-window]')).toBeNull();
    window.dispatchEvent(
      new CustomEvent(SUPERFISH_AGENT_LINK_SPECTATE_EVENT, {
        detail: { sessionUid: 'bridge-2', generation: 1 },
      }),
    );
    await act(async () => {
      await flush();
    });
    expect(observeCalls()).toHaveLength(1);
  });
});
