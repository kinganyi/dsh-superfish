// @vitest-environment jsdom
/**
 * S2 作品库核心验收（Mandate §三 1–6）：
 *  1. 默认首屏是「作品库」画廊画框墙（真实卡片、按 outcome 聚合、来源印记、无旧假数据）；
 *  2. 「原地看来路」滑出 A3 侧舱显示真实交付说明与真实往来原话，不触发切「现场」导航；
 *     侧舱/卡片「拉回现场」走 onPullToField 或领域导航（key/view/workId/versionId 精确）；
 *  3. 视频「按当前时刻提意见」先暂停再带真实时间锚点提交真实批注接口，失败如实报错；
 *  4. 「收下这一版」真调 accept {versionId}，成功才显示已收下，失败 role=alert 不改变状态；
 *  5. 网址 link / 裸链接 bare-link / metadata-fallback / none 各自默认交互与诚实边界；
 *  6. 真实空库显示水彩空态与「去现场看看」，不出现任何假作品卡。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WorksPage } from '../src/client/works/index.ts';
import {
  EMPTY_NOTICE,
  FALLBACK_NOTICE,
  buildGalleryState,
  buildModesState,
  installFetch,
  renderWithNav,
} from './soul-s2-harness.tsx';

configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function cardByOutcome(outcomeId: string): HTMLElement {
  const card = screen
    .getAllByTestId('sfw-work-card')
    .find((item) => item.getAttribute('data-outcome-id') === outcomeId);
  if (!card) throw new Error(`未找到成果卡 ${outcomeId}`);
  return card;
}

function openPanel(): HTMLElement {
  const panel = document.querySelector<HTMLElement>('[data-sf-side-panel="inspect"]');
  if (!panel) throw new Error('侧舱未挂载');
  return panel;
}

describe('作品库画廊画框墙（默认首屏）', () => {
  it('1. 默认就是跨现场画廊：按成果聚合出 3 张卡（4 个版本→3 件作品），真实封面/印记/筛选，无左列表右详情壳', async () => {
    const state = buildGalleryState();
    installFetch(state);
    const { navigate } = renderWithNav(<WorksPage />);
    const cards = await screen.findAllByTestId('sfw-work-card');
    expect(cards).toHaveLength(3);
    expect(screen.getByRole('heading', { name: '作品库' })).toBeTruthy();
    expect(screen.getByText('人和伙伴做出来的成果作品，按现场留住来路。')).toBeTruthy();
    expect(screen.getByTestId('sfw-gallery-wall')).toBeTruthy();
    expect(document.querySelector('.sfw-workspace')).toBeNull();
    expect(document.querySelectorAll('select')).toHaveLength(0);

    const bodyText = document.body.textContent ?? '';
    expect(bodyText).not.toContain('海光诗集');
    expect(bodyText).not.toContain('留白香');
    expect(bodyText).not.toContain('海风里的鲸鱼主视觉');

    // 同一成果的两版只出一张卡；展示已收下的第 2 版。
    const imgCard = cardByOutcome('o-img');
    expect(cards.filter((card) => card.getAttribute('data-outcome-id') === 'o-img')).toHaveLength(1);
    expect(within(imgCard).getByTestId('sfw-card-title').textContent).toBe('暮色暖灯·诗集封面');
    expect(within(imgCard).getByTestId('sfw-card-version').textContent).toBe('第 2 版');
    expect(within(imgCard).getByTestId('sfw-card-status').textContent).toBe('已收下');
    expect(within(imgCard).getByTestId('sfw-card-origin').textContent).toBe('来自：海光工作室');
    expect(within(imgCard).getByTestId('sfw-card-version-count').textContent).toContain('共 2 版');

    // 图片卡封面来自真实 artifact-view 预览 URL，加载前有柔和占位，load 后收起。
    const img = (await within(imgCard).findByTestId('sfw-card-image')) as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=v2');
    expect(within(imgCard).getByTestId('sfw-cover-loading')).toBeTruthy();
    fireEvent.load(img);
    expect(within(imgCard).queryByTestId('sfw-cover-loading')).toBeNull();

    // 视频卡：精致胶片画带 + 真实时长；文本卡：真实正文摘录。
    const videoCard = cardByOutcome('o-video');
    expect(within(videoCard).getByTestId('sfw-cover-band-video').textContent).toContain('时长 00:12');
    expect(within(videoCard).getByTestId('sfw-card-origin').textContent).toBe('来自：海光工作室');
    const textCard = cardByOutcome('o-text');
    await waitFor(() =>
      expect(within(textCard).getByTestId('sfw-cover-text').textContent).toContain('海边的晨雾漫过拱窗'),
    );
    expect(within(textCard).getByTestId('sfw-card-status').textContent).toBe('待验收');
    expect(within(textCard).getByTestId('sfw-card-origin').textContent).toBe('来自：文案现场');

    // 类型材质签筛选：视频与音频 → 只剩片头动画。
    const typeChips = screen.getAllByTestId('sfw-type-chip');
    const labels = typeChips.map((chip) => chip.textContent);
    expect(labels).toEqual(['全部', '图片与封面', '视频与音频', '文本与方案']);
    fireEvent.click(typeChips.find((chip) => chip.getAttribute('data-type') === 'media')!);
    await waitFor(() => expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1));
    expect(screen.getByTestId('sfw-card-title').textContent).toBe('片头动画');
    fireEvent.click(
      screen.getAllByTestId('sfw-type-chip').find((chip) => chip.getAttribute('data-type') === 'all')!,
    );
    await waitFor(() => expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(3));

    // 来源现场材质签：文案现场 → 只剩发布文案。
    fireEvent.click(
      screen.getAllByTestId('sfw-origin-chip').find((chip) => chip.getAttribute('data-origin') === 'p-copy')!,
    );
    await waitFor(() => expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1));
    expect(screen.getByTestId('sfw-card-origin').textContent).toBe('来自：文案现场');
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe('「原地看来路」A3 侧舱与「拉回现场」', () => {
  it('2. 原地看来路：真实交付说明 + 真实往来原话 + 版本链切换；全程不切现场导航；侧舱拉回现场传 key/outcome/version', async () => {
    const state = buildGalleryState();
    installFetch(state);
    const onOpenSession = vi.fn();
    const { navigate } = renderWithNav(<WorksPage openSession={onOpenSession} />);
    await screen.findAllByTestId('sfw-work-card');
    const imgCard = cardByOutcome('o-img');
    const trigger = within(imgCard).getByTestId('sfw-card-origin-btn');
    trigger.focus();
    fireEvent.click(trigger);

    const panel = openPanel();
    expect(panel.getAttribute('data-state')).toBe('open');
    expect(panel.getAttribute('aria-label')).toBe('这件作品的来路');
    expect(panel.textContent).toContain('暮色暖灯·诗集封面');
    expect(panel.textContent).toContain('来自：海光工作室');

    // 这一版真实交付说明 + 成果往来记录里的真实原话。
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('定稿：提亮纱帘后的海雾。'),
    );
    await waitFor(() => expect(screen.getAllByTestId('sfw-origin-quote')).toHaveLength(2));
    const quotes = screen.getAllByTestId('sfw-origin-quote');
    expect(quotes[0]!.textContent).toContain('把窗边的晨雾再提亮一点');
    expect(quotes[0]!.textContent).toContain('当时提的要求');
    expect(quotes[1]!.textContent).toContain('拱窗的轮廓再柔一点');
    expect(quotes[1]!.textContent).toContain('当时提的修改意见');

    // 顶栏高亮仍在作品：没有发任何 project 导航；底层画廊仍在原位。
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.getByTestId('sfw-root').getAttribute('data-view')).toBe('gallery');
    expect(screen.getByTestId('sfw-gallery-wall')).toBeTruthy();
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 来源会话按钮走真实 openSession。
    fireEvent.click(screen.getByTestId('sfw-origin-open-session'));
    expect(onOpenSession).toHaveBeenCalledWith('sess-sea');

    // 版本记录：真实版本链（v1/v2），当前查看为 v2。
    fireEvent.click(within(panel).getByRole('tab', { name: '版本记录' }));
    const versionButtons = within(panel).getAllByTestId('sfw-origin-version-btn');
    expect(versionButtons.map((button) => button.getAttribute('data-delivery-id'))).toEqual(['v1', 'v2']);
    expect(versionButtons[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(versionButtons[0]!.textContent).toContain('第 1 版');
    expect(versionButtons[0]!.textContent).toContain('暮色暖灯·初版');
    fireEvent.click(versionButtons[0]!);
    // 切回原话页签：说明已切到第 1 版的真实交付说明。
    fireEvent.click(within(panel).getByRole('tab', { name: '原话与来路' }));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('初稿：先铺海面与拱窗。'),
    );
    expect(screen.getByTestId('sfw-origin-summary-version').textContent).toContain('第 1 版');
    expect(navigate).not.toHaveBeenCalled();

    // 侧舱底部「拉回现场」→ 未传 onPullToField 时走领域导航，带当前选中的版本 v1。
    fireEvent.click(screen.getByTestId('sfw-origin-pull'));
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(navigate).toHaveBeenCalledWith({
      type: 'project',
      key: 'proj-sea',
      view: 'results',
      workId: 'o-img',
      versionId: 'v1',
    });
    expect(panel.getAttribute('data-state')).toBe('closed');
  });

  it('2b. 传 onPullToField 时只走回调（不重复发导航）；卡片底部拉回现场同样可用', async () => {
    installFetch(buildGalleryState());
    const onPull = vi.fn();
    const { navigate } = renderWithNav(<WorksPage onPullToField={onPull} />);
    await screen.findAllByTestId('sfw-work-card');
    const imgCard = cardByOutcome('o-img');
    fireEvent.click(within(imgCard).getByTestId('sfw-card-origin-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('定稿：提亮纱帘后的海雾。'),
    );
    fireEvent.click(screen.getByTestId('sfw-origin-pull'));
    expect(onPull).toHaveBeenCalledWith({ projectKey: 'proj-sea', artifactId: 'o-img', versionId: 'v2' });
    expect(navigate).not.toHaveBeenCalled();

    const videoCard = cardByOutcome('o-video');
    fireEvent.click(within(videoCard).getByTestId('sfw-card-pull'));
    expect(onPull).toHaveBeenLastCalledWith({ projectKey: 'proj-sea', artifactId: 'o-video', versionId: 'vv1' });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('2c. 侧舱 Esc / 关闭按钮可关，动画结束后焦点归还触发按钮', async () => {
    // jsdom 没有 AnimationEvent：用 reduced-motion 路径验证同一 completeExit（关舱即归还焦点）。
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({
        matches: query.includes('prefers-reduced-motion'),
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      })),
    );
    installFetch(buildGalleryState());
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    const trigger = within(cardByOutcome('o-img')).getByTestId('sfw-card-origin-btn');
    trigger.focus();
    fireEvent.click(trigger);
    let panel = openPanel();
    expect(panel.getAttribute('data-state')).toBe('open');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(document.querySelector('[data-sf-side-panel="inspect"][data-state="open"]')).toBeNull();
    expect(panel.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);

    // 再次打开并点关闭按钮。
    fireEvent.click(trigger);
    panel = openPanel();
    expect(panel.getAttribute('data-state')).toBe('open');
    fireEvent.click(within(panel).getByRole('button', { name: '关闭侧舱' }));
    expect(document.querySelector('[data-sf-side-panel="inspect"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('2d. 没有往来原话时绝不编造：只如实写没有原话记录，未接 openSession 时如实说明来源会话不可打开', async () => {
    installFetch(buildGalleryState({ events: {} }));
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-img')).getByTestId('sfw-card-origin-btn'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-origin-summary-note').textContent).toContain('定稿：提亮纱帘后的海雾。'),
    );
    expect(screen.queryAllByTestId('sfw-origin-quote')).toHaveLength(0);
    expect(screen.queryByTestId('sfw-origin-quotes')).toBeNull();
    expect(document.querySelector('[data-sf-side-panel="inspect"] blockquote')).toBeNull();
    expect(screen.getByTestId('sfw-origin-no-quotes').textContent).toContain('还没有留下要求或追问的原话记录');
    expect(screen.getByTestId('sfw-origin-session-unavailable').textContent).toContain('没有连接会话打开能力');
    expect(screen.queryByTestId('sfw-origin-open-session')).toBeNull();
  });
});

describe('主审片多形态默认交互', () => {
  it('3. 视频按当前时刻提意见：先 pause 再读真实 currentTime，POST 真接口带两位小数时间锚点；失败 role=alert 不假报成功', async () => {
    const state = buildGalleryState();
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-video')).getByTestId('sfw-card-open'));
    const stage = await screen.findByTestId('sfw-stage');
    expect(stage.getAttribute('data-mode')).toBe('video');
    const video = screen.getByTestId('sfw-video') as HTMLVideoElement;
    const pause = vi.fn();
    Object.defineProperty(video, 'pause', { value: pause, configurable: true, writable: true });
    Object.defineProperty(video, 'currentTime', { value: 12.55, configurable: true, writable: true });

    fireEvent.click(screen.getByTestId('sfw-video-annotate'));
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('00:12');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '片尾再收半拍' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(screen.getByTestId('sfw-submit-ok').textContent).toContain('意见已提交'));
    expect(state.annotations).toEqual([
      {
        projectId: 'p-sea',
        deliveryId: 'vv1',
        body: '片尾再收半拍',
        anchor: { kind: 'time', seconds: 12.55 },
      },
    ]);
    const post = state.calls.find((call) => call.method === 'POST' && call.url.endsWith('/artifact-annotations'));
    expect(post?.url).toBe('/superfish/api/n1/projects/p-sea/artifact-annotations');
    expect(post?.body).toEqual({
      deliveryId: 'vv1',
      anchor: { kind: 'time', seconds: 12.55 },
      body: '片尾再收半拍',
    });
    expect((post?.body as { anchor: { seconds: number } }).anchor.seconds).toBeLessThanOrEqual(12.56);

    // 失败场景：批注接口 400 → composer 内 role=alert 报错，不出现已提交、草稿仍在。
    cleanup();
    const failing = buildGalleryState({
      annotationError: { status: 400, code: 'INVALID_ANNOTATION_INPUT', message: '时间点超出该版本的时长' },
    });
    installFetch(failing);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-video')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    const failingVideo = screen.getByTestId('sfw-video') as HTMLVideoElement;
    Object.defineProperty(failingVideo, 'pause', { value: vi.fn(), configurable: true, writable: true });
    Object.defineProperty(failingVideo, 'currentTime', { value: 12.55, configurable: true, writable: true });
    fireEvent.click(screen.getByTestId('sfw-video-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '片尾再收半拍' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-composer-error').textContent).toContain('时间点超出该版本的时长'),
    );
    expect(screen.getByTestId('sfw-composer-error').getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('sfw-submit-ok')).toBeNull();
    expect(failing.annotations).toHaveLength(0);
    expect((screen.getByLabelText('批注内容') as HTMLTextAreaElement).value).toBe('片尾再收半拍');
  });

  it('4. 收下这一版：POST accept body 严格 {versionId}；失败 role=alert 保持待验收；成功才显示已收下', async () => {
    const state = buildGalleryState();
    state.acceptError = '请选择该成果已有的版本';
    installFetch(state);
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    fireEvent.click(within(cardByOutcome('o-img')).getByTestId('sfw-card-open'));
    await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·诗集封面'));
    // 已收下的第 2 版不再出现收下按钮。
    expect(screen.queryByTestId('sfw-accept-version')).toBeNull();

    const v1Chip = screen
      .getAllByTestId('sfw-version-chip')
      .find((chip) => chip.getAttribute('data-delivery-id') === 'v1')!;
    fireEvent.click(v1Chip);
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('暮色暖灯·初版'));
    expect(screen.queryByTestId('sfw-accepted-tag')).toBeNull();

    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-accept-error').textContent).toContain('请选择该成果已有的版本'),
    );
    expect(screen.getByTestId('sfw-accept-error').getAttribute('role')).toBe('alert');
    expect(screen.queryByTestId('sfw-accepted-tag')).toBeNull();
    expect(state.accepts).toHaveLength(0);

    state.acceptError = null;
    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() => expect(screen.getByTestId('sfw-accepted-tag').textContent).toContain('已收下'));
    expect(state.accepts).toEqual([{ outcomeId: 'o-img', versionId: 'v1' }]);
    const acceptCall = state.calls.find((call) => call.method === 'POST' && call.url.endsWith('/accept'));
    expect(acceptCall?.url).toBe('/superfish/api/n1/outcomes/o-img/accept');
    expect(acceptCall?.body).toEqual({ versionId: 'v1' });
    await waitFor(() => expect(screen.queryByTestId('sfw-accept-version')).toBeNull());
  });

  it('5. link 安全卡无 iframe、bare-link 紧凑内聚、metadata-fallback 显示 notice 原文、none 不放假预览按钮', async () => {
    const state = buildModesState();
    installFetch(state);
    renderWithNav(<WorksPage />);
    const cards = await screen.findAllByTestId('sfw-work-card');
    expect(cards).toHaveLength(4);
    // 画廊阶段：link / bare-link 卡面是域名安全卡，metadata / none 卡面是干净占位。
    await waitFor(() =>
      expect(within(cardByOutcome('o-link')).getByTestId('sfw-cover-link').textContent).toContain('example.com'),
    );
    expect(within(cardByOutcome('o-bare')).getByTestId('sfw-cover-link').textContent).toContain('example.com');
    expect(within(cardByOutcome('o-meta')).getByTestId('sfw-cover-placeholder').textContent).toContain('model-weights.bin');
    expect(within(cardByOutcome('o-none')).getByTestId('sfw-cover-placeholder').textContent).toContain('这一版还没有不可变快照');

    // ---- link ----
    fireEvent.click(within(cardByOutcome('o-link')).getByTestId('sfw-card-open'));
    let stage = await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(stage.getAttribute('data-mode')).toBe('link'));
    expect(document.querySelector('iframe')).toBeNull();
    let open = screen.getByTestId('sfw-link-open');
    expect(open.tagName).toBe('A');
    expect(open.getAttribute('href')).toBe('https://example.com/review?tab=1');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(open.getAttribute('rel')).toContain('noreferrer');
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));

    // ---- bare-link ----
    fireEvent.click(within(cardByOutcome('o-bare')).getByTestId('sfw-card-open'));
    stage = await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(stage.getAttribute('data-mode')).toBe('bare-link'));
    const bareCard = screen.getByTestId('sfw-bare-card');
    const bareActions = screen.getByTestId('sfw-bare-actions');
    expect(bareActions.parentElement).toBe(bareCard);
    expect(screen.getByTestId('sfw-bare-host').textContent).toBe('example.com');
    expect(bareCard.textContent).toContain('复制链接');
    expect(bareCard.textContent).toContain('提意见');
    open = screen.getByTestId('sfw-bare-open');
    expect(open.getAttribute('href')).toBe('https://example.com/a/b?x=1');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toContain('noopener');
    expect(bareActions.contains(open)).toBe(true);
    expect(document.querySelector('iframe')).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));

    // ---- metadata-fallback ----
    fireEvent.click(within(cardByOutcome('o-meta')).getByTestId('sfw-card-open'));
    stage = await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(stage.getAttribute('data-mode')).toBe('metadata-fallback'));
    expect(screen.getByTestId('sfw-notice').textContent).toBe(FALLBACK_NOTICE);
    const fallbackOpen = screen.getByTestId('sfw-fallback-open');
    expect(fallbackOpen.tagName).toBe('A');
    expect(fallbackOpen.getAttribute('href')).toBe('/superfish/api/n1/file?deliveryId=m1');
    expect(fallbackOpen.getAttribute('target')).toBe('_blank');
    expect(fallbackOpen.getAttribute('rel')).toContain('noopener');
    expect(stage.querySelector('img, video, audio, canvas, iframe')).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));

    // ---- none / empty-snapshot ----
    fireEvent.click(within(cardByOutcome('o-none')).getByTestId('sfw-card-open'));
    stage = await screen.findByTestId('sfw-stage');
    await waitFor(() => expect(stage.getAttribute('data-mode')).toBe('empty-snapshot'));
    expect(screen.getByTestId('sfw-notice').textContent).toBe(EMPTY_NOTICE);
    expect(stage.querySelector('img, video, audio, canvas, iframe')).toBeNull();
    expect(screen.queryByTestId('sfw-video-annotate')).toBeNull();
    expect(screen.queryByTestId('sfw-audio-annotate')).toBeNull();
    expect(screen.queryByTestId('sfw-general-annotate')).toBeNull();
    // 真实可用的只有生成快照（与真实可验收的收下这一版），没有假播放/假预览按钮。
    expect(screen.getByTestId('sfw-generate-snapshot')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /播放|打开|复制|预览/ })).toBeNull();
  });
});

describe('真实空库', () => {
  it('6. 后端返回空成果：展示水彩空态与「去现场看看」，无任何假作品卡', async () => {
    const state = buildGalleryState({ outcomes: {}, events: {}, views: {} });
    installFetch(state);
    const onGoField = vi.fn();
    render(<WorksPage onGoField={onGoField} />);
    const empty = await screen.findByTestId('sfw-empty');
    expect(empty.textContent).toContain('这里还没有成果作品');
    const art = screen.getByTestId('sfw-empty-art') as HTMLImageElement;
    expect(art.getAttribute('src')).toBe('/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp');
    expect(art.getAttribute('src')).not.toContain('data:');
    expect(screen.queryAllByTestId('sfw-work-card')).toHaveLength(0);
    expect(screen.queryByTestId('sfw-gallery-wall')).toBeNull();
    expect(document.body.textContent).not.toContain('暮色暖灯');
    expect(document.body.textContent).not.toContain('海光诗集');
    expect(document.body.textContent).not.toContain('留白香');
    fireEvent.click(screen.getByTestId('sfw-go-field'));
    expect(onGoField).toHaveBeenCalledTimes(1);
  });
});
