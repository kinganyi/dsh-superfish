// @vitest-environment jsdom
/**
 * S2 真瀑布流（IN-049）测试：
 *  - 纯函数 `assignWaterfallColumns`：最短列贪心、平局选最左列、确定性与边界（空列表 / columnCount<1）；
 *  - `waterfallColumnCount` 响应式阈值与「未测量/0 宽回退 4 列」；
 *  - `estimateWaterfallHeight` 按真实卡片比例/摘录行数/标题折行估算，单调且贴近真实渲染高度；
 *  - 组件层：WorksPage 画廊 `sfw-gallery-wall` 默认 4 列 `.sfw-gallery-col`，每张卡都在某一列内，
 *    前 4 张按顺序各落一列（最短列为空列时选最左），总卡片数不变；ResizeObserver 宽度变化时列数联动。
 */
import { act, cleanup, configure, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorksPage,
  assignWaterfallColumns,
  buildWorkItem,
  estimateWaterfallHeight,
  waterfallColumnCount,
  waterfallCoverAspectRatio,
  type W3ArtifactView,
  type W3PreviewPayload,
  type WorkCoverEntry,
  type WorkItem,
} from '../src/client/works/index.ts';
import {
  buildGalleryState,
  installFetch,
  makeVersion,
  makeView,
  renderWithNav,
} from './soul-s2-harness.tsx';

configure({ asyncUtilTimeout: 4000 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function payload(over: Partial<W3PreviewPayload> & { readonly kind: W3PreviewPayload['kind'] }): W3PreviewPayload {
  return { previewQuality: 'native', notice: null, ...over };
}

function makeWork(
  outcomeId: string,
  title: string,
  projectName = '海光工作室',
  previewKind: 'image' | 'text' = 'image',
): WorkItem {
  const work = buildWorkItem({
    projectId: 'p1',
    projectKey: 'proj-1',
    projectName,
    outcomeId,
    outcomeName: title,
    acceptedVersionId: null,
    versions: [
      makeVersion({
        deliveryId: `d-${outcomeId}`,
        title,
        versionLabel: '第 1 版',
        ordinal: 1,
        previewKind,
      }),
    ],
  });
  if (!work) throw new Error('构建作品夹具失败');
  return work;
}

function readyEntry(
  over: Partial<W3ArtifactView> & { readonly deliveryId: string; readonly outcomeId: string },
): WorkCoverEntry {
  return { phase: 'ready', view: makeView(over) };
}

describe('assignWaterfallColumns 贪心最短列分列', () => {
  it('1. [600,200,300,200,180] × 3 列：精确落入最短列（能区分 round-robin 轮流分配）', () => {
    const items = [
      { id: 'a', h: 600 },
      { id: 'b', h: 200 },
      { id: 'c', h: 300 },
      { id: 'd', h: 200 },
      { id: 'e', h: 180 },
    ];
    const columns = assignWaterfallColumns(items, 3, (item) => item.h);
    const ids = columns.map((column) => column.map((item) => item.id));
    // 手算：a→列0(600)；b→列1(200)；c→列2(300)；d→当前最短列1(400)；e→当前最短列2(480)。
    expect(ids).toEqual([
      ['a'],
      ['b', 'd'],
      ['c', 'e'],
    ]);
    // 若错写成 round-robin 轮流分配，结果会是 [['a','d'],['b','e'],['c']]，本断言必红。
    expect(ids).not.toEqual([
      ['a', 'd'],
      ['b', 'e'],
      ['c'],
    ]);
  });

  it('2. 平局永远选最左列：空列时前 N 张依次落入 0/1/2 列；等重量时先填满左侧再叠高', () => {
    const equal = [0, 1, 2, 3, 4].map((id) => ({ id, h: 100 }));
    const columns = assignWaterfallColumns(equal, 3, (item) => item.h);
    expect(columns.map((column) => column.map((item) => item.id))).toEqual([
      [0, 3],
      [1, 4],
      [2],
    ]);
    // 空列：前 3 张严格 0→1→2，而不是都堆在列 0。
    const emptyCols = assignWaterfallColumns(equal.slice(0, 3), 3, (item) => item.h);
    expect(emptyCols.map((column) => column.map((item) => item.id))).toEqual([[0], [1], [2]]);
    // 4 列首轮：前 4 张各占一列。
    const four = assignWaterfallColumns(equal.slice(0, 4), 4, (item) => item.h);
    expect(four.map((column) => column.map((item) => item.id))).toEqual([[0], [1], [2], [3]]);
  });

  it('3. items.length >= columnCount 时不存在空列；元素不丢失不重复；返回数组长度恒等于 columnCount', () => {
    const items = Array.from({ length: 7 }, (_, index) => ({
      id: index,
      h: 100 + (index % 3) * 70,
    }));
    const columns = assignWaterfallColumns(items, 4, (item) => item.h);
    expect(columns).toHaveLength(4);
    for (const column of columns) expect(column.length).toBeGreaterThan(0);
    expect(columns.flat().map((item) => item.id).sort((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6,
    ]);
  });

  it('4. 确定性：同输入两次调用结果完全相同、不修改入参数组；空列表返回 columnCount 个空数组', () => {
    const input = Object.freeze([
      Object.freeze({ id: 'x', h: 420 }),
      Object.freeze({ id: 'y', h: 180 }),
      Object.freeze({ id: 'z', h: 260 }),
      Object.freeze({ id: 'w', h: 90 }),
    ]);
    const first = assignWaterfallColumns(input, 3, (item) => item.h);
    const second = assignWaterfallColumns(input, 3, (item) => item.h);
    expect(second).toEqual(first);
    expect(input.map((item) => item.id)).toEqual(['x', 'y', 'z', 'w']);

    expect(assignWaterfallColumns([], 4, () => 100)).toEqual([[], [], [], []]);
    expect(assignWaterfallColumns([], 1, () => 100)).toEqual([[]]);
  });

  it('5. 边界保护：columnCount=0 / 负数 / NaN 不崩并按 1 列处理；估算函数返回 0/NaN 也不崩', () => {
    const items = [{ id: 'a' }, { id: 'b' }];
    expect(assignWaterfallColumns(items, 0, () => 100)).toEqual([[items[0], items[1]]]);
    expect(assignWaterfallColumns(items, -3, () => 100)).toEqual([[items[0], items[1]]]);
    expect(assignWaterfallColumns(items, Number.NaN, () => 100)).toEqual([[items[0], items[1]]]);
    // 估算值全为 0：高度一直打平，按最左列依次堆叠。
    const zero = assignWaterfallColumns(items, 2, () => 0);
    expect(zero).toEqual([[items[0], items[1]], []]);
    const nan = assignWaterfallColumns(items, 2, () => Number.NaN);
    expect(nan).toEqual([[items[0], items[1]], []]);
  });
});

describe('waterfallColumnCount 响应式阈值与默认回退', () => {
  it('6. ≥1320→4、≥1000→3、≥640→2、<640→1；未测量/0/NaN 回退默认 4 列', () => {
    expect(waterfallColumnCount(1440)).toBe(4);
    expect(waterfallColumnCount(1320)).toBe(4);
    expect(waterfallColumnCount(1319)).toBe(3);
    expect(waterfallColumnCount(1000)).toBe(3);
    expect(waterfallColumnCount(999)).toBe(2);
    expect(waterfallColumnCount(640)).toBe(2);
    expect(waterfallColumnCount(639)).toBe(1);
    expect(waterfallColumnCount(320)).toBe(1);
    // jsdom clientWidth 默认 0 / 尚未测量 / 非法值 → 默认 4 列。
    expect(waterfallColumnCount(0)).toBe(4);
    expect(waterfallColumnCount(-10)).toBe(4);
    expect(waterfallColumnCount(Number.NaN)).toBe(4);
    expect(waterfallColumnCount(Number.POSITIVE_INFINITY)).toBe(4);
  });
});

describe('estimateWaterfallHeight 卡片高度估算', () => {
  const columnWidth = 346; // 封面宽 = 346 - 22 = 324

  it('7. 按真实封面比例估算：图片横/竖比例、视频/音频、文本竖幅纸面框、link 安全卡（信息区 161px）', () => {
    const imageWork = makeWork('o-land', '横图作品');
    const landscape = readyEntry({
      deliveryId: 'd-o-land',
      outcomeId: 'o-land',
      preview: payload({ kind: 'image', url: '/x', width: 1600, height: 1067, format: 'png' }),
    });
    // 324 / 1.5 = 216；216 + 161 = 377
    expect(estimateWaterfallHeight(imageWork, columnWidth, landscape)).toBe(377);

    const portraitWork = makeWork('o-port', '竖图作品');
    const portrait = readyEntry({
      deliveryId: 'd-o-port',
      outcomeId: 'o-port',
      preview: payload({ kind: 'image', url: '/y', width: 900, height: 1600, format: 'png' }),
    });
    // 900/1600=0.5625 夹到 0.72 → 324/0.72=450；+161=611
    expect(estimateWaterfallHeight(portraitWork, columnWidth, portrait)).toBe(611);

    const textWork = makeWork('o-text', '文本作品');
    const text = readyEntry({
      deliveryId: 'd-o-text',
      outcomeId: 'o-text',
      preview: payload({ kind: 'text', text: '这是一段较短的正文。', format: 'text' }),
    });
    // 弹性纸面框：36 + min(10, 1 行) × 24 = 60，夹在 [260, 460] → 260；+161=421
    expect(estimateWaterfallHeight(textWork, columnWidth, text)).toBe(421);

    const videoWork = makeWork('o-video', '视频作品');
    const video = readyEntry({
      deliveryId: 'd-o-video',
      outcomeId: 'o-video',
      preview: payload({ kind: 'video', url: '/v.mp4', durationSeconds: 12, format: 'mp4' }),
    });
    // 324 / 1.6 = 202.5 → round(202.5+161)=364
    expect(estimateWaterfallHeight(videoWork, columnWidth, video)).toBe(364);

    const audioWork = makeWork('o-audio', '音频作品');
    const audio = readyEntry({
      deliveryId: 'd-o-audio',
      outcomeId: 'o-audio',
      preview: payload({ kind: 'audio', url: '/a.mp3', durationSeconds: 9, format: 'mp3' }),
    });
    // 324 / (16/9) = 182.25 → round(182.25+161)=343
    expect(estimateWaterfallHeight(audioWork, columnWidth, audio)).toBe(343);

    const linkWork = makeWork('o-link', '链接作品');
    const link = readyEntry({
      deliveryId: 'd-o-link',
      outcomeId: 'o-link',
      preview: payload({
        kind: 'link',
        url: 'https://example.com/x',
        host: 'example.com',
        origin: 'https://example.com',
        protocol: 'https:',
      }),
    });
    // 324 / (4/3) = 243；+161=404
    expect(estimateWaterfallHeight(linkWork, columnWidth, link)).toBe(404);

    // 单调关系：竖图 > 文本 > 链接 > 横图 > 视频 > 音频。
    const landscapeH = estimateWaterfallHeight(imageWork, columnWidth, landscape);
    const portraitH = estimateWaterfallHeight(portraitWork, columnWidth, portrait);
    const textH = estimateWaterfallHeight(textWork, columnWidth, text);
    const linkH = estimateWaterfallHeight(linkWork, columnWidth, link);
    const videoH = estimateWaterfallHeight(videoWork, columnWidth, video);
    const audioH = estimateWaterfallHeight(audioWork, columnWidth, audio);
    expect(portraitH).toBeGreaterThan(textH);
    expect(textH).toBeGreaterThan(linkH);
    expect(linkH).toBeGreaterThan(landscapeH);
    expect(landscapeH).toBeGreaterThan(videoH);
    expect(videoH).toBeGreaterThan(audioH);
  });

  it('8. 标题折行加高（每行 24px）、封面未读回来按 previewKind 默认比例、窄列长文按下限保护', () => {
    const shortTitleWork = makeWork('o-short', '短标题');
    const longTitleWork = makeWork('o-long', '很长的标题'.repeat(8));
    const imageEntry = readyEntry({
      deliveryId: 'd-o-short',
      outcomeId: 'o-short',
      preview: payload({ kind: 'image', url: '/x', width: 1600, height: 1067, format: 'png' }),
    });
    const shortH = estimateWaterfallHeight(shortTitleWork, columnWidth, imageEntry);
    const longH = estimateWaterfallHeight(longTitleWork, columnWidth, imageEntry);
    // 长标题在 324 宽下折成 3 行（比单行多 2×24=48px）。
    expect(longH - shortH).toBe(48);

    // 封面还没读回来：按 previewKind 默认比例（image→4/3：243+161=404；text 按纸面下限 260+161=421）。
    const imageFallback = makeWork('o-img-fb', '图片兜底');
    expect(estimateWaterfallHeight(imageFallback, columnWidth, undefined)).toBe(404);
    const textFallbackWork = makeWork('o-txt-fb', '文本兜底', '海光工作室', 'text');
    const textFallbackEntry: WorkCoverEntry = { phase: 'loading' };
    // 文本/文档兜底按纸面下限 260px 估算：260 + 161 = 421。
    expect(estimateWaterfallHeight(textFallbackWork, columnWidth, textFallbackEntry)).toBe(421);

    // 窄列（封面宽 120）：7 行长摘录按每行 10 字折行后封顶 10 行 → 纸面高 36 + 10×24 = 276（夹在 260–460）；
    // 标题/来源均单行 → 信息区 161；总高 276 + 161 = 437。
    const manyLines = Array.from({ length: 7 }, (_, index) => `第 ${index + 1} 行正文内容继续写得更长一些`).join('\n');
    const narrowText = readyEntry({
      deliveryId: 'd-o-narrow',
      outcomeId: 'o-narrow',
      preview: payload({ kind: 'text', text: manyLines, format: 'text' }),
    });
    const narrowWork = makeWork('o-narrow', '窄列文本');
    const narrowH = estimateWaterfallHeight(narrowWork, 142, narrowText);
    expect(narrowH).toBe(437);
    // 非法列宽回退默认列宽 346，不返回 NaN。
    expect(estimateWaterfallHeight(imageFallback, Number.NaN, undefined)).toBe(404);
    expect(estimateWaterfallHeight(imageFallback, 0, undefined)).toBe(404);
  });

  it('9. waterfallCoverAspectRatio：图片比例夹在 0.72–1.6，文本/文档 3/4、视频 16/10、音频 16/9、链接 4/3', () => {
    const image = (width: number, height: number) => ({
      mode: 'image' as const,
      width,
      height,
      url: '/x',
      title: 't',
      notice: null,
      kindLabel: '图片',
      versionLabel: null,
      summary: null,
      author: null,
      createdAt: null,
      sizeBytes: null,
      format: 'png',
    });
    expect(waterfallCoverAspectRatio(image(1600, 1067))).toBeCloseTo(1600 / 1067, 5);
    expect(waterfallCoverAspectRatio(image(900, 1600))).toBe(0.72);
    expect(waterfallCoverAspectRatio(image(5000, 1000))).toBe(1.6);
    expect(waterfallCoverAspectRatio(null)).toBeCloseTo(4 / 3, 5);
    expect(waterfallCoverAspectRatio({
      mode: 'text', kindLabel: '文本', title: 't', notice: null, versionLabel: null, summary: null,
      author: null, createdAt: null, sizeBytes: null, text: '正文', format: 'text', language: null,
      lineCount: 1, lineStarts: [], byteLength: 4, truncated: false, headings: [], downloadUrl: null,
    })).toBe(0.75);
    expect(waterfallCoverAspectRatio({
      mode: 'video', kindLabel: '视频', title: 't', notice: null, versionLabel: null, summary: null,
      author: null, createdAt: null, sizeBytes: null, url: '/v.mp4', durationSeconds: 5, format: 'mp4',
    })).toBeCloseTo(1.6, 5);
    expect(waterfallCoverAspectRatio({
      mode: 'audio', kindLabel: '音频', title: 't', notice: null, versionLabel: null, summary: null,
      author: null, createdAt: null, sizeBytes: null, url: '/a.mp3', durationSeconds: 5, format: 'mp3',
    })).toBeCloseTo(16 / 9, 5);
  });
});

function buildSixWorkState() {
  const state = buildGalleryState();
  const copyOutcomes = state.outcomes['p-copy']!;
  copyOutcomes.push(
    {
      outcomeId: 'o-text2',
      outcomeName: '产品说明',
      acceptedVersionId: null,
      versions: [
        makeVersion({
          deliveryId: 't2',
          title: '产品说明正文',
          kind: 'text',
          previewKind: 'text',
          ordinal: 1,
          createdAt: '2026-12-28T09:00:00.000Z',
        }),
      ],
    },
    {
      outcomeId: 'o-text3',
      outcomeName: '活动方案',
      acceptedVersionId: null,
      versions: [
        makeVersion({
          deliveryId: 't3',
          title: '活动方案正文',
          kind: 'text',
          previewKind: 'text',
          ordinal: 1,
          createdAt: '2026-12-27T09:00:00.000Z',
        }),
      ],
    },
    {
      outcomeId: 'o-link',
      outcomeName: '参考链接',
      acceptedVersionId: null,
      versions: [
        makeVersion({
          deliveryId: 'lk1',
          title: '参考链接',
          kind: 'link',
          previewKind: 'link',
          ordinal: 1,
          createdAt: '2026-12-26T09:00:00.000Z',
        }),
      ],
    },
  );
  state.views.t2 = makeView({
    deliveryId: 't2',
    outcomeId: 'o-text2',
    outcomeName: '产品说明',
    versionLabel: '第 1 版',
    title: '产品说明正文',
    kind: 'text',
    summary: '产品说明一版',
    createdAt: '2026-12-28T09:00:00.000Z',
    byBotName: '小舟',
    bySessionUid: 'sess-copy',
    preview: payload({
      kind: 'text',
      text: '产品说明的正文内容，讲清楚三件事。',
      format: 'text',
      lineCount: 1,
      byteLength: 60,
      truncated: false,
      headings: [],
    }),
  });
  state.views.t3 = makeView({
    deliveryId: 't3',
    outcomeId: 'o-text3',
    outcomeName: '活动方案',
    versionLabel: '第 1 版',
    title: '活动方案正文',
    kind: 'text',
    summary: '活动方案一版',
    createdAt: '2026-12-27T09:00:00.000Z',
    byBotName: '小舟',
    bySessionUid: 'sess-copy',
    preview: payload({
      kind: 'text',
      text: '活动方案的正文内容，按周排好节奏。',
      format: 'text',
      lineCount: 1,
      byteLength: 60,
      truncated: false,
      headings: [],
    }),
  });
  state.views.lk1 = makeView({
    deliveryId: 'lk1',
    outcomeId: 'o-link',
    outcomeName: '参考链接',
    versionLabel: '第 1 版',
    title: '参考链接',
    kind: 'link',
    summary: '一份参考链接',
    createdAt: '2026-12-26T09:00:00.000Z',
    byBotName: '小鲸',
    bySessionUid: 'sess-sea',
    preview: payload({
      kind: 'link',
      url: 'https://example.com/docs?ref=gallery',
      host: 'example.com',
      origin: 'https://example.com',
      protocol: 'https:',
    }),
  });
  return state;
}

describe('WorksGallery 真瀑布流 DOM 结构', () => {
  it('10. 默认 4 列、每卡都在某一列内、总卡片数 6 不变；空列时前 4 张按顺序各落一列，列内独立竖向排列', async () => {
    installFetch(buildSixWorkState());
    renderWithNav(<WorksPage />);
    const cards = await screen.findAllByTestId('sfw-work-card');
    expect(cards).toHaveLength(6);

    const wall = screen.getByTestId('sfw-gallery-wall');
    expect(wall.getAttribute('data-columns')).toBe('4');
    expect(wall.style.getPropertyValue('--sfw-cols')).toBe('4');
    const columns = within(wall).getAllByTestId('sfw-gallery-col');
    expect(columns).toHaveLength(4);
    expect(columns.map((column) => column.getAttribute('data-col-index'))).toEqual(['0', '1', '2', '3']);

    // 每张卡都在某个 .sfw-gallery-col 直接子级内，且总数仍为 6。
    for (const card of cards) {
      expect(card.parentElement?.className).toContain('sfw-gallery-col');
      expect(columns).toContain(card.parentElement);
    }
    expect(columns.reduce((sum, column) => sum + column.querySelectorAll('[data-testid="sfw-work-card"]').length, 0)).toBe(6);

    // 作品按展示版本 createdAt 倒序：o-text(t1) → o-img(v2) → o-video(vv1) → o-text2(t2) → o-text3(t3) → o-link(lk1)。
    // 空列高度都为 0：前 4 张依次落入列 0/1/2/3（平局选最左），第 5、6 张进入当时累计高度最短的列。
    const outcomeInColumn = (colIndex: number): string[] =>
      Array.from(columns[colIndex]!.querySelectorAll('[data-testid="sfw-work-card"]')).map(
        (card) => card.getAttribute('data-outcome-id') ?? '',
      );
    expect(outcomeInColumn(0)[0]).toBe('o-text');
    expect(outcomeInColumn(1)[0]).toBe('o-img');
    expect(outcomeInColumn(2)[0]).toBe('o-video');
    expect(outcomeInColumn(3)[0]).toBe('o-text2');
    for (const column of columns) {
      expect(column.querySelectorAll('[data-testid="sfw-work-card"]').length).toBeGreaterThan(0);
    }
    // 第 5、6 张只能追加在列尾，不改变各列首张卡的顺序。
    const allIds = columns.flatMap((_, index) => outcomeInColumn(index));
    expect(new Set(allIds).size).toBe(6);
    expect(allIds).toEqual(expect.arrayContaining(['o-text3', 'o-link']));
    // 卡片内部 testid 原样保留。
    const firstCard = columns[0]!.querySelector<HTMLElement>('[data-testid="sfw-work-card"]')!;
    expect(within(firstCard).getByTestId('sfw-card-open')).toBeTruthy();
    expect(within(firstCard).getByTestId('sfw-card-title')).toBeTruthy();
    expect(within(firstCard).getByTestId('sfw-card-origin-btn')).toBeTruthy();
    expect(within(firstCard).getByTestId('sfw-card-pull')).toBeTruthy();
    // 文本卡为弹性纸面框（is-paper，无固定 aspectRatio）；图片卡仍走既有宽高比画框。
    const textCardCover = within(firstCard).getByTestId('sfw-card-cover');
    expect(textCardCover.className).toContain('is-paper');
    expect(textCardCover.getAttribute('data-paper')).toBe('true');
    expect(textCardCover.style.aspectRatio).toBe('');
    const imageCard = columns[1]!.querySelector<HTMLElement>('[data-testid="sfw-work-card"]')!;
    expect(imageCard.getAttribute('data-outcome-id')).toBe('o-img');
    const imageCardCover = within(imageCard).getByTestId('sfw-card-cover');
    expect(imageCardCover.className).not.toContain('is-paper');
    expect(imageCardCover.style.aspectRatio).not.toBe('');
  });

  it('11. ResizeObserver 响应式：≥1320→4 列、≥1000→3、≥640→2、<640→1，列容器与 CSS 变量同步更新', async () => {
    let roCallback: ResizeObserverCallback | null = null;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        roCallback = callback;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver as unknown as typeof ResizeObserver);
    installFetch(buildSixWorkState());
    renderWithNav(<WorksPage />);
    await screen.findAllByTestId('sfw-work-card');
    const wall = screen.getByTestId('sfw-gallery-wall');
    expect(screen.getAllByTestId('sfw-gallery-col')).toHaveLength(4);

    const emitWidth = (width: number): void => {
      act(() => {
        roCallback?.(
          [{ contentRect: { width } } as unknown as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
    };

    emitWidth(1100);
    expect(wall.getAttribute('data-columns')).toBe('3');
    expect(wall.style.getPropertyValue('--sfw-cols')).toBe('3');
    expect(screen.getAllByTestId('sfw-gallery-col')).toHaveLength(3);
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(6);

    emitWidth(700);
    expect(wall.getAttribute('data-columns')).toBe('2');
    expect(screen.getAllByTestId('sfw-gallery-col')).toHaveLength(2);
    expect(wall.style.getPropertyValue('--sfw-cols')).toBe('2');

    emitWidth(520);
    expect(wall.getAttribute('data-columns')).toBe('1');
    expect(screen.getAllByTestId('sfw-gallery-col')).toHaveLength(1);
    expect(wall.style.getPropertyValue('--sfw-cols')).toBe('1');

    emitWidth(1500);
    expect(wall.getAttribute('data-columns')).toBe('4');
    expect(screen.getAllByTestId('sfw-gallery-col')).toHaveLength(4);
    expect(wall.style.getPropertyValue('--sfw-cols')).toBe('4');
    // 多次测量同宽不改变卡片总数（无重复/丢失）。
    emitWidth(1500);
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(6);
  });
});
