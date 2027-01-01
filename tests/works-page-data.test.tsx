// @vitest-environment jsdom
/**
 * S2 作品库真实数据容器测试（WorksPage）。
 *
 * 用可注入的 fetch 替身只模拟源码里已确认存在的真实 HTTP 路由：
 *   GET  /superfish/api/projects
 *   GET  /superfish/api/n1/projects/:id/artifact-versions
 *   GET  /superfish/api/n1/projects/:id/outcomes
 *   GET  /superfish/api/n1/projects/:id/artifact-view/:deliveryId
 *   POST /superfish/api/n1/projects/:id/artifact-snapshots
 *   POST /superfish/api/n1/projects/:id/artifact-annotations
 *   POST /superfish/api/n1/outcomes/:id/accept
 * 关键断言：默认是跨现场画廊画框墙（按 outcomeId 聚合，同成果多版本只出一张卡）；
 * 失败如实报错 + 重试、不塞假数据；真实写入成功才更新状态；
 * 空态水彩插画与「去现场看看」；详情审片版本切换、批注、快照、收下这一版全部走真接口。
 */
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  WorksPage,
  type W3AnnotationView,
  type W3ArtifactView,
  type W3OutcomeVersions,
} from '../src/client/works/index.ts';
import { NavigatorProvider, type SuperfishNavigator } from '../src/client/platform/navigator.ts';

// 高负载（并行构建/其它测试同时跑）时放宽异步查询等待，避免 1s 默认值造成偶发抖动。
configure({ asyncUtilTimeout: 4000 });

interface MockProject {
  projectId: string;
  key: string;
  name: string;
  status: string;
}

interface MockState {
  projects: MockProject[];
  outcomes: Record<string, W3OutcomeVersions[]>;
  views: Record<string, W3ArtifactView>;
  outcomeRecords: Record<string, unknown[]>;
  failProjects: boolean;
  failVersionsFor: string | null;
  failViewFor: string | null;
  failAccept: boolean;
  failAnnotation: boolean;
  failSnapshot: boolean;
  accepts: Array<{ outcomeId: string; versionId: string }>;
  annotations: Array<{ projectId: string; deliveryId: string; body: string; anchor: unknown }>;
  snapshots: string[];
  calls: Array<{ url: string; method: string; body: Record<string, unknown> | undefined }>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function okEnvelope(data: unknown): Response {
  const text = JSON.stringify({ ok: true, data, error: null });
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

function failEnvelope(status: number, message: string, code = 'MOCK_ERROR'): Response {
  const text = JSON.stringify({ ok: false, data: null, error: { code, message } });
  return {
    ok: false,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

function snapshotFixture(deliveryId: string, sizeBytes = 2048): NonNullable<W3ArtifactView['snapshot']> {
  return {
    deliveryId,
    blobPath: 'aa/bb',
    originalSha256: 'b'.repeat(64),
    snapshotSha256: 'a'.repeat(64),
    sizeBytes,
    mtimeMs: 1,
    summary: null,
  } as unknown as NonNullable<W3ArtifactView['snapshot']>;
}

function makeView(
  over: Partial<W3ArtifactView> & { readonly deliveryId: string; readonly outcomeId: string },
): W3ArtifactView {
  const base: W3ArtifactView = {
    deliveryId: over.deliveryId,
    outcomeId: over.outcomeId,
    outcomeName: '主视觉成果',
    groupId: 'g1',
    versionLabel: '第 1 版',
    kind: 'image',
    title: '海风主视觉',
    summary: '第一版主视觉',
    createdAt: '2026-12-30T08:00:00.000Z',
    byBotName: '小鲸',
    bySessionUid: 'sess-1',
    accepted: false,
    acceptedVersionId: null,
    snapshot: snapshotFixture(over.deliveryId),
    drift: null,
    preview: {
      kind: 'image',
      previewQuality: 'native',
      notice: null,
      url: `/superfish/api/n1/file?deliveryId=${over.deliveryId}`,
      width: 1200,
      height: 800,
      format: 'png',
    },
    annotations: [],
    adoptedFrom: [],
    ...over,
  };
  return base;
}

function makeAnnotation(
  deliveryId: string,
  body: string,
  anchor: W3AnnotationView['anchor'],
  index: number,
): W3AnnotationView {
  return {
    annotationId: `ann-${index}`,
    deliveryId,
    snapshotSha256: 'a'.repeat(64),
    anchor,
    body,
    actor: 'owner',
    createdAt: '2026-12-30T09:00:00.000Z',
    verdict: 'pending',
    verdictNote: null,
    reviewedBy: null,
    reviewedAt: null,
    adoptedInDeliveryId: null,
    attribution: null,
    adoption: { state: 'open', label: '待处理', adoptedVersionLabel: null },
  };
}

function installFetch(state: MockState): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: Record<string, unknown> | undefined;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = undefined;
      }
    }
    state.calls.push({ url, method, body });
    if (method === 'GET' && url === '/superfish/api/projects') {
      if (state.failProjects) return failEnvelope(503, '项目目录暂时不可用');
      return okEnvelope(clone(state.projects));
    }
    const versionsMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-versions$/.exec(url);
    if (method === 'GET' && versionsMatch) {
      const pid = decodeURIComponent(versionsMatch[1]!);
      if (state.failVersionsFor === pid) return failEnvelope(500, '成果版本服务暂时不可用');
      return okEnvelope(clone({ outcomes: state.outcomes[pid] ?? [] }));
    }
    const outcomesMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/outcomes$/.exec(url);
    if (method === 'GET' && outcomesMatch) {
      const pid = decodeURIComponent(outcomesMatch[1]!);
      return okEnvelope(clone(state.outcomeRecords[pid] ?? []));
    }
    const viewMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-view\/([^/?]+)$/.exec(url);
    if (method === 'GET' && viewMatch) {
      const did = decodeURIComponent(viewMatch[2]!);
      if (state.failViewFor === did) return failEnvelope(404, '没有找到该成果版本');
      const view = state.views[did];
      if (!view) return failEnvelope(404, '没有找到该成果版本');
      return okEnvelope(clone(view));
    }
    const snapshotMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-snapshots$/.exec(url);
    if (method === 'POST' && snapshotMatch) {
      const pid = decodeURIComponent(snapshotMatch[1]!);
      const deliveryId = String(body?.deliveryId ?? '');
      state.snapshots.push(`${pid}:${deliveryId}`);
      if (state.failSnapshot) return failEnvelope(409, '该版本的原件无法读取，未能生成不可变快照');
      const view = state.views[deliveryId];
      if (view) {
        view.snapshot = snapshotFixture(deliveryId);
        view.preview = {
          kind: 'image',
          previewQuality: 'native',
          notice: null,
          url: `/superfish/api/n1/file?deliveryId=${deliveryId}`,
          width: 1200,
          height: 800,
          format: 'png',
        };
      }
      for (const outcomes of Object.values(state.outcomes)) {
        for (const outcome of outcomes) {
          for (const version of outcome.versions) {
            if (version.deliveryId === deliveryId) version.snapshot = { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 };
          }
        }
      }
      return okEnvelope({ created: true, snapshot: snapshotFixture(deliveryId) });
    }
    const annotationMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-annotations$/.exec(url);
    if (method === 'POST' && annotationMatch) {
      const pid = decodeURIComponent(annotationMatch[1]!);
      const deliveryId = String(body?.deliveryId ?? '');
      if (state.failAnnotation) return failEnvelope(409, '请先生成该版本的不可变快照，再添加批注', 'SNAPSHOT_REQUIRED');
      const text = String(body?.body ?? '');
      const anchor = body?.anchor;
      state.annotations.push({ projectId: pid, deliveryId, body: text, anchor });
      const item = makeAnnotation(deliveryId, text, anchor as W3AnnotationView['anchor'], state.annotations.length);
      const view = state.views[deliveryId];
      if (view) view.annotations = [...view.annotations, item];
      return okEnvelope({ item });
    }
    const acceptMatch = /^\/superfish\/api\/n1\/outcomes\/([^/]+)\/accept$/.exec(url);
    if (method === 'POST' && acceptMatch) {
      const outcomeId = decodeURIComponent(acceptMatch[1]!);
      const versionId = String(body?.versionId ?? '');
      if (state.failAccept) return failEnvelope(400, '该版本不存在或已被替换');
      state.accepts.push({ outcomeId, versionId });
      for (const outcomes of Object.values(state.outcomes)) {
        for (const outcome of outcomes) {
          if (outcome.outcomeId !== outcomeId) continue;
          outcome.acceptedVersionId = versionId;
          for (const version of outcome.versions) version.accepted = version.deliveryId === versionId;
        }
      }
      for (const view of Object.values(state.views)) {
        if (view.outcomeId !== outcomeId) continue;
        view.accepted = view.deliveryId === versionId;
        view.acceptedVersionId = versionId;
      }
      return okEnvelope({ id: outcomeId });
    }
    return failEnvelope(404, `未模拟的接口 ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function emptyState(over: Partial<MockState> = {}): MockState {
  return {
    projects: [{ projectId: 'p1', key: 'proj-1', name: '今晚发版项目', status: 'active' }],
    outcomes: { p1: [] },
    views: {},
    outcomeRecords: {},
    failProjects: false,
    failVersionsFor: null,
    failViewFor: null,
    failAccept: false,
    failAnnotation: false,
    failSnapshot: false,
    accepts: [],
    annotations: [],
    snapshots: [],
    calls: [],
    ...over,
  };
}

/** p1 的成果 o1 有两版（d1 第 1 版、d2 第 2 版已收下）；p2 的成果 o2 是文本 d3。 */
function populatedState(over: Partial<MockState> = {}): MockState {
  const outcomeVersions: W3OutcomeVersions[] = [
    {
      outcomeId: 'o1',
      outcomeName: '主视觉成果',
      acceptedVersionId: 'd2',
      versions: [
        {
          deliveryId: 'd1', groupId: 'g1', versionLabel: '第 1 版', kind: 'image', title: '海风主视觉 初稿',
          createdAt: '2026-12-30T07:00:00.000Z', byBotName: '小鲸', bySessionUid: 'sess-1', ordinal: 1, accepted: false,
          snapshot: { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 }, previewKind: 'image',
        },
        {
          deliveryId: 'd2', groupId: 'g1', versionLabel: '第 2 版', kind: 'image', title: '海风主视觉 定稿',
          createdAt: '2026-12-30T08:00:00.000Z', byBotName: '小鲸', bySessionUid: 'sess-1', ordinal: 2, accepted: true,
          snapshot: { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 }, previewKind: 'image',
        },
      ],
    },
  ];
  const views: Record<string, W3ArtifactView> = {
    d1: makeView({ deliveryId: 'd1', outcomeId: 'o1', versionLabel: '第 1 版', title: '海风主视觉 初稿' }),
    d2: makeView({
      deliveryId: 'd2',
      outcomeId: 'o1',
      versionLabel: '第 2 版',
      title: '海风主视觉 定稿',
      accepted: true,
      acceptedVersionId: 'd2',
    }),
    d3: makeView({
      deliveryId: 'd3',
      outcomeId: 'o2',
      outcomeName: '发布文案',
      versionLabel: '第 1 版',
      kind: 'text',
      title: '发布文案正文',
      summary: '发布文案的第一版说明',
      byBotName: '小舟',
      bySessionUid: 'sess-2',
      snapshot: null,
      preview: {
        kind: 'text',
        previewQuality: 'native',
        notice: null,
        format: 'text',
        text: '这是一段真实的发布文案正文。',
        lineCount: 1,
        byteLength: 42,
        truncated: false,
        headings: [],
      },
    }),
  };
  return emptyState({
    projects: [
      { projectId: 'p1', key: 'proj-1', name: '今晚发版项目', status: 'active' },
      { projectId: 'p2', key: 'proj-2', name: '文案项目', status: 'active' },
    ],
    outcomes: {
      p1: outcomeVersions,
      p2: [
        {
          outcomeId: 'o2',
          outcomeName: '发布文案',
          acceptedVersionId: null,
          versions: [
            {
              deliveryId: 'd3', groupId: 'g2', versionLabel: '第 1 版', kind: 'text', title: '发布文案正文',
              createdAt: '2026-12-29T08:00:00.000Z', byBotName: '小舟', bySessionUid: 'sess-2', ordinal: 1, accepted: false,
              snapshot: null, previewKind: 'text',
            },
          ],
        },
      ],
    },
    views,
    outcomeRecords: {
      p1: [
        {
          id: 'o1',
          name: '主视觉成果',
          spec: '做一张海风主视觉',
          status: 'done',
          events: [
            { id: 'ev-1', outcomeId: 'o1', kind: 'requirement', text: '把海边的光线画暖一点', timecodeSec: null, isRevision: null, targetSessionUids: [], targetLabels: [], deliveryId: null, createdAt: '2026-12-30T06:00:00.000Z' },
          ],
        },
      ],
      p2: [],
    },
    ...over,
  });
}

function renderWithNavigator(ui: React.ReactElement): { navigate: ReturnType<typeof vi.fn> } {
  const navigate = vi.fn();
  const navigator: SuperfishNavigator = {
    navigate: navigate as unknown as SuperfishNavigator['navigate'],
    onNavigate: () => () => {},
  };
  render(<NavigatorProvider value={navigator}>{ui}</NavigatorProvider>);
  return { navigate };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('WorksPage 空态与 isActive 保活', () => {
  it('1. 真实空列表：水彩插画 + 这里还没有成果作品 + 去现场看看（调 onGoField），没有假作品卡', async () => {
    const state = emptyState();
    installFetch(state);
    const onGoField = vi.fn();
    render(<WorksPage onGoField={onGoField} />);
    const empty = await screen.findByTestId('sfw-empty');
    expect(empty.textContent).toContain('这里还没有成果作品');
    const art = screen.getByTestId('sfw-empty-art') as HTMLImageElement;
    expect(art.getAttribute('src')).toBe('/superfish/api/v3/final-assets/r2-artwork-whale-v1.webp');
    expect(art.getAttribute('src')).not.toContain('data:');
    expect(screen.queryAllByTestId('sfw-work-card')).toHaveLength(0);
    expect(document.querySelector('[data-testid="sfw-demo"]')).toBeNull();
    expect(document.body.textContent).not.toContain('海风里的鲸鱼主视觉');
    expect(document.body.textContent).not.toContain('留白香');
    expect(screen.getByRole('heading', { name: '作品库' })).toBeTruthy();
    fireEvent.click(screen.getByTestId('sfw-go-field'));
    expect(onGoField).toHaveBeenCalledTimes(1);
    const projectsCall = state.calls.find((call) => call.url === '/superfish/api/projects');
    expect(projectsCall?.method).toBe('GET');
  });

  it('2. 空态未传 onGoField 时「去现场看看」走真实领域导航兜底', async () => {
    installFetch(emptyState());
    const { navigate } = renderWithNavigator(<WorksPage />);
    expect(await screen.findByTestId('sfw-empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sfw-go-field'));
    expect(navigate).toHaveBeenCalledWith({ type: 'project', key: '', view: 'results' });
  });

  it('3. isActive=false 不卸载子树也不发请求；切回 true 后真实加载', async () => {
    const state = emptyState();
    const fetchFn = installFetch(state);
    const { rerender } = render(<WorksPage isActive={false} />);
    const root = screen.getByTestId('sfw-root');
    expect(root.getAttribute('data-inactive')).toBe('true');
    // 子树仍在（不是返回空 div），壳层负责按需隐藏。
    expect(screen.getByRole('heading', { name: '作品库' })).toBeTruthy();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(state.calls).toHaveLength(0);

    rerender(<WorksPage isActive />);
    expect(await screen.findByTestId('sfw-empty')).toBeTruthy();
    expect(root.getAttribute('data-inactive')).toBeNull();
    expect(fetchFn).toHaveBeenCalled();
  });
});

describe('WorksPage 真实列表读取与错误诚实', () => {
  it('4. 项目列表失败：真实错误 + 重试；重试后按成果聚合成两张作品卡（o1 两版只出一张卡）', async () => {
    const state = populatedState({ failProjects: true });
    const fetchFn = installFetch(state);
    render(<WorksPage />);
    const errorPanel = await screen.findByTestId('sfw-error');
    expect(errorPanel.textContent).toContain('项目目录暂时不可用');
    expect(screen.queryByTestId('sfw-empty')).toBeNull();
    expect(screen.queryAllByTestId('sfw-work-card')).toHaveLength(0);

    state.failProjects = false;
    fireEvent.click(screen.getByTestId('sfw-retry'));
    const cards = await screen.findAllByTestId('sfw-work-card');
    expect(cards).toHaveLength(2);
    await waitFor(() => expect(screen.queryByTestId('sfw-error')).toBeNull());
    const o1Card = cards.find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    expect(within(o1Card).getByTestId('sfw-card-title').textContent).toBe('海风主视觉 定稿');
    expect(within(o1Card).getByTestId('sfw-card-version').textContent).toBe('第 2 版');
    expect(within(o1Card).getByTestId('sfw-card-status').textContent).toBe('已收下');
    expect(within(o1Card).getByTestId('sfw-card-origin').textContent).toBe('来自：今晚发版项目');
    expect(within(o1Card).getByTestId('sfw-card-version-count').textContent).toContain('共 2 版');
    const o2Card = cards.find((card) => card.getAttribute('data-outcome-id') === 'o2')!;
    expect(within(o2Card).getByTestId('sfw-card-title').textContent).toBe('发布文案正文');
    expect(within(o2Card).getByTestId('sfw-card-status').textContent).toBe('待验收');
    expect(within(o2Card).getByTestId('sfw-card-origin').textContent).toBe('来自：文案项目');
    const projectCalls = fetchFn.mock.calls.filter(([input]) => String(input) === '/superfish/api/projects');
    expect(projectCalls.length).toBe(2);
  });

  it('5. 成果版本接口失败：显示真实错误与重试，不显示空态冒充没有作品', async () => {
    const state = populatedState({
      failVersionsFor: 'p1',
      projects: [{ projectId: 'p1', key: 'proj-1', name: '今晚发版项目', status: 'active' }],
    });
    const fetchFn = installFetch(state);
    render(<WorksPage />);
    const errorPanel = await screen.findByTestId('sfw-error');
    expect(errorPanel.textContent).toContain('成果版本服务暂时不可用');
    expect(errorPanel.textContent).toContain('今晚发版项目');
    expect(screen.queryByTestId('sfw-empty')).toBeNull();
    expect(screen.queryAllByTestId('sfw-work-card')).toHaveLength(0);

    state.failVersionsFor = null;
    fireEvent.click(screen.getByTestId('sfw-retry'));
    expect(await screen.findAllByTestId('sfw-work-card')).toHaveLength(1);
    expect(
      fetchFn.mock.calls.filter(([input]) => String(input).includes('/artifact-versions')).length,
    ).toBe(2);
  });

  it('6. 单个项目失败但其它项目成功：展示非阻断提示，真实作品仍可读', async () => {
    const state = populatedState({ failVersionsFor: 'p2' });
    installFetch(state);
    render(<WorksPage />);
    expect(await screen.findByTestId('sfw-gallery-wall')).toBeTruthy();
    const notice = screen.getByTestId('sfw-partial-error');
    expect(notice.textContent).toContain('部分现场的作品暂未取到');
    expect(notice.textContent).toContain('文案项目');
    expect(notice.textContent).toContain('成果版本服务暂时不可用');
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1);
  });
});

describe('WorksPage 画廊 → 主审片、版本切换、批注、快照、收下这一版', () => {
  it('7. 画廊筛选 + 点卡进主审片 + 版本材质签切换真实版本 + 打开来源会话 + 返回画廊', async () => {
    const state = populatedState();
    installFetch(state);
    const onOpenSession = vi.fn();
    render(<WorksPage openSession={onOpenSession} />);
    const cards = await screen.findAllByTestId('sfw-work-card');
    expect(cards).toHaveLength(2);
    expect(screen.getByTestId('sfw-top-count').textContent).toContain('共 2 件成果作品');
    expect(screen.getByTestId('sfw-top-count').textContent).toContain('来自 2 个现场');

    // 来源现场筛选：只留下文案项目的一张卡。
    const originChips = screen.getAllByTestId('sfw-origin-chip');
    const w2Chip = originChips.find((chip) => chip.getAttribute('data-origin') === 'p2')!;
    fireEvent.click(w2Chip);
    expect(w2Chip.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(1);
    expect(screen.getByTestId('sfw-card-title').textContent).toBe('发布文案正文');
    fireEvent.click(originChips.find((chip) => chip.getAttribute('data-origin') === 'all')!);
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(2);

    // 点 o1 的封面进入主审片（不离开作品库）。
    const o1Card = screen.getAllByTestId('sfw-work-card').find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    fireEvent.click(within(o1Card).getByTestId('sfw-card-open'));
    expect(await screen.findByTestId('sfw-review')).toBeTruthy();
    expect(screen.getByTestId('sfw-root').getAttribute('data-view')).toBe('review');
    expect(screen.getByTestId('sfw-review-origin').textContent).toBe('来自：今晚发版项目');
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('海风主视觉 定稿'));
    expect(screen.getByTestId('sfw-version-tag').textContent).toBe('第 2 版');
    expect(screen.getByTestId('sfw-accepted-tag').textContent).toContain('已收下');
    expect((screen.getByTestId('sfw-image') as HTMLImageElement).getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=d2');

    // 版本材质签：切到第 1 版 → 真实 GET d1 并更新舞台。
    const chips = screen.getAllByTestId('sfw-version-chip');
    expect(chips.map((chip) => chip.getAttribute('data-delivery-id'))).toEqual(['d1', 'd2']);
    expect(chips[1]!.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chips[0]!);
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('海风主视觉 初稿'));
    expect((screen.getByTestId('sfw-image') as HTMLImageElement).getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=d1');
    expect(state.calls.some((call) => call.method === 'GET' && call.url.endsWith('/artifact-view/d1'))).toBe(true);
    expect(document.querySelectorAll('select')).toHaveLength(0);

    // 打开提交者真实会话。
    fireEvent.click(screen.getByTestId('sfw-open-session'));
    expect(onOpenSession).toHaveBeenCalledWith('sess-1');

    // 返回作品库：保留画廊挂载与筛选值。
    const typeAll = screen.getAllByTestId('sfw-type-chip').find((chip) => chip.getAttribute('data-type') === 'all')!;
    fireEvent.click(typeAll);
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));
    expect(await screen.findByTestId('sfw-gallery-wall')).toBeTruthy();
    expect(screen.getByTestId('sfw-root').getAttribute('data-view')).toBe('gallery');
    expect(screen.getAllByTestId('sfw-work-card')).toHaveLength(2);
  });

  it('8. 作品预览读取失败显示真实错误与重试，重试成功后恢复舞台', async () => {
    const state = populatedState({ failViewFor: 'd1' });
    installFetch(state);
    render(<WorksPage />);
    const o1Card = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    fireEvent.click(within(o1Card).getByTestId('sfw-card-open'));
    expect(await screen.findByTestId('sfw-stage')).toBeTruthy();
    const chips = screen.getAllByTestId('sfw-version-chip');
    fireEvent.click(chips[0]!);
    const err = await screen.findByTestId('sfw-view-error');
    expect(err.textContent).toContain('没有找到该成果版本');
    expect(screen.queryByTestId('sfw-stage')).toBeNull();
    state.failViewFor = null;
    fireEvent.click(screen.getByTestId('sfw-view-retry'));
    expect(await screen.findByTestId('sfw-stage')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('海风主视觉 初稿'));
  });

  it('9. 真实批注：POST 真实路由与 {deliveryId, anchor, body}，成功刷新真实批注；失败如实显示错误且不报已提交', async () => {
    const state = populatedState();
    installFetch(state);
    render(<WorksPage />);
    const o1Card = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    fireEvent.click(within(o1Card).getByTestId('sfw-card-open'));
    expect(await screen.findByTestId('sfw-stage')).toBeTruthy();
    const chips = screen.getAllByTestId('sfw-version-chip');
    fireEvent.click(chips[0]!);
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('海风主视觉 初稿'));
    // 批注侧栏空态诚实，不塞演示批注。
    expect(screen.getByTestId('sfw-annotations-empty').textContent).toContain('这一版还没有批注');

    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    expect(screen.getByTestId('sfw-composer-title').textContent).toContain('图片');
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '把海面提亮一点' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() => expect(screen.getByTestId('sfw-submit-ok').textContent).toContain('意见已提交'));
    expect(state.annotations).toHaveLength(1);
    expect(state.annotations[0]).toEqual({
      projectId: 'p1',
      deliveryId: 'd1',
      body: '把海面提亮一点',
      anchor: { kind: 'rect', x: 0, y: 0, w: 1, h: 1 },
    });
    const post = state.calls.find((call) => call.method === 'POST' && call.url.endsWith('/artifact-annotations'));
    expect(post?.url).toBe('/superfish/api/n1/projects/p1/artifact-annotations');
    expect(post?.body).toMatchObject({
      deliveryId: 'd1',
      body: '把海面提亮一点',
      anchor: { kind: 'rect', x: 0, y: 0, w: 1, h: 1 },
    });
    const aside = await screen.findByTestId('sfw-annotations');
    expect(aside.textContent).toContain('这一版的批注（1）');
    expect(aside.textContent).toContain('把海面提亮一点');
    expect(aside.textContent).toContain('待确认');

    // 失败场景：POST 非 2xx → composer 内错误，不出现提交成功提示。
    cleanup();
    const failingState = populatedState({ failAnnotation: true });
    installFetch(failingState);
    render(<WorksPage />);
    const failCard = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    fireEvent.click(within(failCard).getByTestId('sfw-card-open'));
    expect(await screen.findByTestId('sfw-stage')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sfw-general-annotate'));
    fireEvent.change(screen.getByLabelText('批注内容'), { target: { value: '这一条不会保存成功' } });
    fireEvent.click(screen.getByTestId('sfw-composer-submit'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-composer-error').textContent).toContain('请先生成该版本的不可变快照，再添加批注'),
    );
    expect(screen.queryByTestId('sfw-submit-ok')).toBeNull();
    expect(failingState.annotations).toHaveLength(0);
    expect(screen.getByTestId('sfw-annotations-empty')).toBeTruthy();
  });

  it('10. 收下这一版：POST /n1/outcomes/:id/accept {versionId}；失败如实报错不显示已收下；成功后刷新真实状态', async () => {
    const state = populatedState({ failAccept: true });
    installFetch(state);
    render(<WorksPage />);
    const o1Card = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    fireEvent.click(within(o1Card).getByTestId('sfw-card-open'));
    expect(await screen.findByTestId('sfw-stage')).toBeTruthy();
    const chips = screen.getAllByTestId('sfw-version-chip');
    fireEvent.click(chips[0]!);
    await waitFor(() => expect(screen.getByTestId('sfw-stage-title').textContent).toBe('海风主视觉 初稿'));
    expect(screen.queryByTestId('sfw-accepted-tag')).toBeNull();
    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-accept-error').textContent).toContain('该版本不存在或已被替换'),
    );
    expect(screen.queryByTestId('sfw-accepted-tag')).toBeNull();
    expect(state.accepts).toHaveLength(0);

    state.failAccept = false;
    fireEvent.click(screen.getByTestId('sfw-accept-version'));
    await waitFor(() => expect(screen.getByTestId('sfw-accepted-tag').textContent).toContain('已收下'));
    expect(state.accepts).toEqual([{ outcomeId: 'o1', versionId: 'd1' }]);
    const acceptCall = state.calls.find((call) => call.method === 'POST' && call.url.endsWith('/accept'));
    expect(acceptCall?.url).toBe('/superfish/api/n1/outcomes/o1/accept');
    expect(acceptCall?.body).toEqual({ versionId: 'd1' });
    await waitFor(() => expect(screen.queryByTestId('sfw-accept-version')).toBeNull());
    expect(screen.queryByTestId('sfw-accept-error')).toBeNull();

    // 回画廊后卡片状态来自真实刷新：已收下的第 1 版成为展示版本。
    fireEvent.click(screen.getByTestId('sfw-back-to-gallery'));
    const refreshed = await screen.findAllByTestId('sfw-work-card');
    const refreshedO1 = refreshed.find((card) => card.getAttribute('data-outcome-id') === 'o1')!;
    expect(within(refreshedO1).getByTestId('sfw-card-title').textContent).toBe('海风主视觉 初稿');
    expect(within(refreshedO1).getByTestId('sfw-card-version').textContent).toBe('第 1 版');
    expect(within(refreshedO1).getByTestId('sfw-card-status').textContent).toBe('已收下');
  });

  it('11. 生成快照：POST /artifact-snapshots {deliveryId}，成功后按真实预览切到图片；失败显示真实错误', async () => {
    const state = populatedState();
    state.views.d3 = makeView({
      deliveryId: 'd3',
      outcomeId: 'o2',
      outcomeName: '主视觉成果',
      versionLabel: '第 1 版',
      kind: 'image',
      title: '还没保存快照的交付',
      snapshot: null,
      preview: {
        kind: 'none',
        previewQuality: 'none',
        notice: '该版本还没有不可变快照，请先生成快照再预览。',
      },
    });
    for (const outcome of state.outcomes.p2 ?? []) {
      for (const version of outcome.versions) {
        if (version.deliveryId === 'd3') {
          version.snapshot = null;
          version.previewKind = 'none';
          version.kind = 'image';
          version.title = '还没保存快照的交付';
        }
      }
    }
    installFetch(state);
    render(<WorksPage />);
    const o2Card = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o2')!;
    fireEvent.click(within(o2Card).getByTestId('sfw-card-open'));
    await waitFor(() => expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('empty-snapshot'));
    expect(screen.getByTestId('sfw-notice').textContent).toContain('还没有不可变快照');
    expect(screen.getByTestId('sfw-generate-snapshot')).toBeTruthy();
    fireEvent.click(screen.getByTestId('sfw-generate-snapshot'));
    await waitFor(() => expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('image'));
    expect(state.snapshots).toEqual(['p2:d3']);
    const snapshotCall = state.calls.find((call) => call.method === 'POST' && call.url.endsWith('/artifact-snapshots'));
    expect(snapshotCall?.url).toBe('/superfish/api/n1/projects/p2/artifact-snapshots');
    expect(snapshotCall?.body).toEqual({ deliveryId: 'd3' });
    expect(screen.getByTestId('sfw-stage-title').textContent).toBe('还没保存快照的交付');
    expect((screen.getByTestId('sfw-image') as HTMLImageElement).getAttribute('src')).toBe('/superfish/api/n1/file?deliveryId=d3');

    // 失败场景：POST 非 2xx 时留在空快照态并展示真实错误。
    cleanup();
    const failingState = populatedState();
    failingState.views.d3 = makeView({
      deliveryId: 'd3',
      outcomeId: 'o2',
      versionLabel: '第 1 版',
      kind: 'image',
      title: '读不到原件的交付',
      snapshot: null,
      preview: { kind: 'none', previewQuality: 'none', notice: '该版本还没有不可变快照，请先生成快照再预览。' },
    });
    for (const outcome of failingState.outcomes.p2 ?? []) {
      for (const version of outcome.versions) {
        if (version.deliveryId === 'd3') {
          version.snapshot = null;
          version.previewKind = 'none';
          version.kind = 'image';
          version.title = '读不到原件的交付';
        }
      }
    }
    failingState.failSnapshot = true;
    installFetch(failingState);
    render(<WorksPage />);
    const failCard2 = (await screen.findAllByTestId('sfw-work-card')).find((card) => card.getAttribute('data-outcome-id') === 'o2')!;
    fireEvent.click(within(failCard2).getByTestId('sfw-card-open'));
    await waitFor(() => expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('empty-snapshot'));
    fireEvent.click(screen.getByTestId('sfw-generate-snapshot'));
    await waitFor(() =>
      expect(screen.getByTestId('sfw-snapshot-error').textContent).toContain('该版本的原件无法读取，未能生成不可变快照'),
    );
    expect(screen.getByTestId('sfw-stage').getAttribute('data-mode')).toBe('empty-snapshot');
    expect(screen.getByTestId('sfw-generate-snapshot')).toBeTruthy();
  });
});
