/**
 * S2 作品库测试夹具（mock 只模拟已核验的真实 HTTP 路由，不发真实网络）。
 */
import { vi } from 'vitest';
import type {
  W3AnnotationView,
  W3ArtifactVersionRow,
  W3ArtifactView,
  W3OutcomeVersions,
  W3PreviewPayload,
} from '../src/client/works/index.ts';
import { NavigatorProvider, type SuperfishNavigator } from '../src/client/platform/navigator.ts';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';

export interface HarnessProject {
  projectId: string;
  key: string;
  name: string;
  status: string;
}

export interface HarnessCall {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

export interface HarnessState {
  projects: HarnessProject[];
  outcomes: Record<string, W3OutcomeVersions[]>;
  views: Record<string, W3ArtifactView>;
  events: Record<string, unknown[]>;
  failProjects: string | null;
  failVersionsFor: Record<string, string>;
  failViewFor: Record<string, string>;
  acceptError: string | null;
  annotationError: { status: number; code: string; message: string } | null;
  snapshotError: string | null;
  requireSnapshot: boolean;
  afterSnapshotPreview: Record<string, W3PreviewPayload>;
  accepts: Array<{ outcomeId: string; versionId: string }>;
  annotations: Array<{ projectId: string; deliveryId: string; body: string; anchor: unknown }>;
  snapshots: string[];
  calls: HarnessCall[];
}

export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function okEnvelope(data: unknown): Response {
  const text = JSON.stringify({ ok: true, data, error: null });
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

export function failEnvelope(status: number, message: string, code = 'MOCK_ERROR'): Response {
  const text = JSON.stringify({ ok: false, data: null, error: { code, message } });
  return {
    ok: false,
    status,
    text: async () => text,
    json: async () => JSON.parse(text),
  } as unknown as Response;
}

export function snapshotFixture(deliveryId: string, sizeBytes = 2048): NonNullable<W3ArtifactView['snapshot']> {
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

export function makeVersion(
  over: Partial<W3ArtifactVersionRow> & { readonly deliveryId: string },
): W3ArtifactVersionRow {
  return {
    groupId: 'g1',
    versionLabel: '第 1 版',
    kind: 'image',
    title: '未命名作品',
    createdAt: '2026-12-30T08:00:00.000Z',
    byBotName: '小鲸',
    bySessionUid: 'sess-1',
    ordinal: 1,
    accepted: false,
    snapshot: { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 },
    previewKind: 'image',
    ...over,
  };
}

export function makeView(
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

export function makeAnnotation(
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

export function installFetch(state: HarnessState): ReturnType<typeof vi.fn> {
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
      if (state.failProjects) return failEnvelope(503, state.failProjects);
      return okEnvelope(clone(state.projects));
    }
    const versionsMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-versions$/.exec(url);
    if (method === 'GET' && versionsMatch) {
      const pid = decodeURIComponent(versionsMatch[1]!);
      if (state.failVersionsFor[pid]) return failEnvelope(500, state.failVersionsFor[pid]!);
      return okEnvelope(clone({ outcomes: state.outcomes[pid] ?? [] }));
    }
    const outcomesMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/outcomes$/.exec(url);
    if (method === 'GET' && outcomesMatch) {
      const pid = decodeURIComponent(outcomesMatch[1]!);
      return okEnvelope(clone(state.events[pid] ?? []));
    }
    const viewMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-view\/([^/?]+)$/.exec(url);
    if (method === 'GET' && viewMatch) {
      const did = decodeURIComponent(viewMatch[2]!);
      if (state.failViewFor[did]) return failEnvelope(404, state.failViewFor[did]!);
      const view = state.views[did];
      if (!view) return failEnvelope(404, '没有找到该成果版本');
      return okEnvelope(clone(view));
    }
    const snapshotMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-snapshots$/.exec(url);
    if (method === 'POST' && snapshotMatch) {
      const pid = decodeURIComponent(snapshotMatch[1]!);
      const deliveryId = String(body?.deliveryId ?? '');
      state.snapshots.push(`${pid}:${deliveryId}`);
      if (state.snapshotError) return failEnvelope(409, state.snapshotError, 'SNAPSHOT_SOURCE_UNAVAILABLE');
      const view = state.views[deliveryId];
      if (view) {
        view.snapshot = snapshotFixture(deliveryId);
        if (state.afterSnapshotPreview[deliveryId]) view.preview = state.afterSnapshotPreview[deliveryId]!;
      }
      for (const outcomes of Object.values(state.outcomes)) {
        for (const outcome of outcomes) {
          for (const version of outcome.versions) {
            if (version.deliveryId === deliveryId) {
              version.snapshot = { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 };
            }
          }
        }
      }
      return okEnvelope({ created: true, snapshot: snapshotFixture(deliveryId) });
    }
    const annotationMatch = /^\/superfish\/api\/n1\/projects\/([^/]+)\/artifact-annotations$/.exec(url);
    if (method === 'POST' && annotationMatch) {
      const pid = decodeURIComponent(annotationMatch[1]!);
      const deliveryId = String(body?.deliveryId ?? '');
      if (state.annotationError) {
        return failEnvelope(state.annotationError.status, state.annotationError.message, state.annotationError.code);
      }
      if (state.requireSnapshot && state.views[deliveryId] && state.views[deliveryId]!.snapshot === null) {
        return failEnvelope(409, '请先生成该版本的不可变快照，再添加批注', 'SNAPSHOT_REQUIRED');
      }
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
      if (state.acceptError) return failEnvelope(400, state.acceptError);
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

function baseState(over: Partial<HarnessState> = {}): HarnessState {
  return {
    projects: [],
    outcomes: {},
    views: {},
    events: {},
    failProjects: null,
    failVersionsFor: {},
    failViewFor: {},
    acceptError: null,
    annotationError: null,
    snapshotError: null,
    requireSnapshot: false,
    afterSnapshotPreview: {},
    accepts: [],
    annotations: [],
    snapshots: [],
    calls: [],
    ...over,
  };
}

/**
 * 两处现场三件成果：
 *  - 海光工作室（proj-sea）：o-img 主视觉有两版（v1 初稿 / v2 已收下）、o-video 片头动画 vv1；
 *  - 文案现场（proj-copy）：o-text 发布文案 t1。
 */
export function buildGalleryState(over: Partial<HarnessState> = {}): HarnessState {
  const state = baseState({
    projects: [
      { projectId: 'p-sea', key: 'proj-sea', name: '海光工作室', status: 'active' },
      { projectId: 'p-copy', key: 'proj-copy', name: '文案现场', status: 'active' },
    ],
    outcomes: {
      'p-sea': [
        {
          outcomeId: 'o-img',
          outcomeName: '暮色暖灯·诗集封面',
          acceptedVersionId: 'v2',
          versions: [
            makeVersion({
              deliveryId: 'v1',
              versionLabel: '第 1 版',
              title: '暮色暖灯·初版',
              kind: 'image',
              ordinal: 1,
              createdAt: '2026-12-30T07:00:00.000Z',
              accepted: false,
              byBotName: '小鲸',
              bySessionUid: 'sess-sea',
              previewKind: 'image',
            }),
            makeVersion({
              deliveryId: 'v2',
              versionLabel: '第 2 版',
              title: '暮色暖灯·诗集封面',
              kind: 'image',
              ordinal: 2,
              createdAt: '2026-12-30T08:00:00.000Z',
              accepted: true,
              byBotName: '小鲸',
              bySessionUid: 'sess-sea',
              previewKind: 'image',
            }),
          ],
        },
        {
          outcomeId: 'o-video',
          outcomeName: '片头动画',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 'vv1',
              versionLabel: '第 1 版',
              title: '片头动画',
              kind: 'video',
              ordinal: 1,
              createdAt: '2026-12-29T10:00:00.000Z',
              accepted: false,
              byBotName: '小鲸',
              bySessionUid: 'sess-sea',
              previewKind: 'video',
            }),
          ],
        },
      ],
      'p-copy': [
        {
          outcomeId: 'o-text',
          outcomeName: '发布文案',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 't1',
              versionLabel: '第 1 版',
              title: '发布文案正文',
              kind: 'text',
              ordinal: 1,
              createdAt: '2026-12-30T09:00:00.000Z',
              accepted: false,
              byBotName: '小舟',
              bySessionUid: 'sess-copy',
              previewKind: 'text',
            }),
          ],
        },
      ],
    },
    views: {
      v1: makeView({
        deliveryId: 'v1',
        outcomeId: 'o-img',
        outcomeName: '暮色暖灯·诗集封面',
        versionLabel: '第 1 版',
        title: '暮色暖灯·初版',
        summary: '初稿：先铺海面与拱窗。',
        createdAt: '2026-12-30T07:00:00.000Z',
        byBotName: '小鲸',
        bySessionUid: 'sess-sea',
        preview: {
          kind: 'image',
          previewQuality: 'native',
          notice: null,
          url: '/superfish/api/n1/file?deliveryId=v1',
          width: 1600,
          height: 1067,
          format: 'png',
        },
      }),
      v2: makeView({
        deliveryId: 'v2',
        outcomeId: 'o-img',
        outcomeName: '暮色暖灯·诗集封面',
        versionLabel: '第 2 版',
        title: '暮色暖灯·诗集封面',
        summary: '定稿：提亮纱帘后的海雾。',
        createdAt: '2026-12-30T08:00:00.000Z',
        byBotName: '小鲸',
        bySessionUid: 'sess-sea',
        accepted: true,
        acceptedVersionId: 'v2',
        preview: {
          kind: 'image',
          previewQuality: 'native',
          notice: null,
          url: '/superfish/api/n1/file?deliveryId=v2',
          width: 1600,
          height: 1067,
          format: 'png',
        },
      }),
      vv1: makeView({
        deliveryId: 'vv1',
        outcomeId: 'o-video',
        outcomeName: '片头动画',
        versionLabel: '第 1 版',
        title: '片头动画',
        kind: 'video',
        summary: '片头第一版，节拍还在收。',
        createdAt: '2026-12-29T10:00:00.000Z',
        byBotName: '小鲸',
        bySessionUid: 'sess-sea',
        preview: {
          kind: 'video',
          previewQuality: 'native',
          notice: null,
          url: '/superfish/api/n1/file?deliveryId=vv1',
          durationSeconds: 12.56,
          format: 'mp4',
        },
      }),
      t1: makeView({
        deliveryId: 't1',
        outcomeId: 'o-text',
        outcomeName: '发布文案',
        versionLabel: '第 1 版',
        title: '发布文案正文',
        kind: 'text',
        summary: '发布文案第一版，先给两段正文。',
        createdAt: '2026-12-30T09:00:00.000Z',
        byBotName: '小舟',
        bySessionUid: 'sess-copy',
        preview: {
          kind: 'text',
          previewQuality: 'native',
          notice: null,
          format: 'markdown',
          text: '# 晨光里的文案\n\n海边的晨雾漫过拱窗，桌上的玻璃杯映着一点暖光。\n\n第二段正文：把日出前的蓝调留在纸面上。',
          lineCount: 5,
          byteLength: 156,
          truncated: false,
          headings: [{ depth: 1, title: '晨光里的文案' }],
        },
      }),
    },
    events: {
      'p-sea': [
        {
          id: 'o-img',
          outcomeId: 'o-img',
          projectId: 'p-sea',
          name: '暮色暖灯·诗集封面',
          spec: '做一张暮色暖灯主题的诗集封面',
          status: 'done',
          events: [
            {
              id: 'ev-req',
              outcomeId: 'o-img',
              kind: 'requirement',
              text: '把窗边的晨雾再提亮一点',
              timecodeSec: null,
              isRevision: null,
              targetSessionUids: [],
              targetLabels: [],
              deliveryId: null,
              createdAt: '2026-12-30T06:00:00.000Z',
            },
            {
              id: 'ev-ask',
              outcomeId: 'o-img',
              kind: 'ask',
              text: '拱窗的轮廓再柔一点',
              timecodeSec: null,
              isRevision: true,
              targetSessionUids: ['sess-sea'],
              targetLabels: ['小鲸'],
              deliveryId: null,
              createdAt: '2026-12-30T07:30:00.000Z',
            },
          ],
        },
        {
          id: 'o-video',
          outcomeId: 'o-video',
          projectId: 'p-sea',
          name: '片头动画',
          spec: '',
          status: 'done',
          events: [
            {
              id: 'ev-video',
              outcomeId: 'o-video',
              kind: 'requirement',
              text: '片头要一开场就有海浪声',
              timecodeSec: null,
              isRevision: null,
              targetSessionUids: [],
              targetLabels: [],
              deliveryId: null,
              createdAt: '2026-12-29T09:00:00.000Z',
            },
          ],
        },
      ],
      'p-copy': [
        {
          id: 'o-text',
          outcomeId: 'o-text',
          projectId: 'p-copy',
          name: '发布文案',
          spec: '',
          status: 'done',
          events: [
            {
              id: 'ev-text',
              outcomeId: 'o-text',
              kind: 'requirement',
              text: '这份发布文案要写出晨光里的暖意',
              timecodeSec: null,
              isRevision: null,
              targetSessionUids: [],
              targetLabels: [],
              deliveryId: null,
              createdAt: '2026-12-30T08:30:00.000Z',
            },
          ],
        },
      ],
    },
    ...over,
  });
  return state;
}

export const FALLBACK_NOTICE =
  '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。';
export const EMPTY_NOTICE = '该版本还没有不可变快照，请先生成快照再预览。';

/** 样式形态专用夹具：link / bare-link / metadata-fallback / none 四件作品。 */
export function buildModesState(over: Partial<HarnessState> = {}): HarnessState {
  const snapshot = { snapshotSha256: 'a'.repeat(64), sizeBytes: 2048 };
  return baseState({
    projects: [{ projectId: 'pm', key: 'proj-modes', name: '样式现场', status: 'active' }],
    outcomes: {
      pm: [
        {
          outcomeId: 'o-link',
          outcomeName: '评审页链接',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 'l1',
              title: '成果评审页',
              kind: 'link',
              previewKind: 'link',
              byBotName: '小鲸',
              bySessionUid: 'sess-m',
              snapshot,
            }),
          ],
        },
        {
          outcomeId: 'o-bare',
          outcomeName: '纯链接交付',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 'b1',
              title: '',
              kind: 'text',
              previewKind: 'text',
              byBotName: '小鲸',
              bySessionUid: 'sess-m',
              snapshot,
            }),
          ],
        },
        {
          outcomeId: 'o-meta',
          outcomeName: '模型权重文件',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 'm1',
              title: '模型权重文件',
              kind: 'file',
              previewKind: 'fallback',
              byBotName: '小鲸',
              bySessionUid: 'sess-m',
              snapshot,
            }),
          ],
        },
        {
          outcomeId: 'o-none',
          outcomeName: '还没保存快照的交付',
          acceptedVersionId: null,
          versions: [
            makeVersion({
              deliveryId: 'n1',
              title: '还没保存快照的交付',
              kind: 'image',
              previewKind: 'none',
              byBotName: '小鲸',
              bySessionUid: 'sess-m',
              snapshot: null,
            }),
          ],
        },
      ],
    },
    views: {
      l1: makeView({
        deliveryId: 'l1',
        outcomeId: 'o-link',
        outcomeName: '评审页链接',
        title: '成果评审页',
        kind: 'link',
        summary: '评审页链接一版',
        preview: {
          kind: 'link',
          previewQuality: 'native',
          notice: null,
          url: 'https://example.com/review?tab=1',
          host: 'example.com',
          origin: 'https://example.com',
          protocol: 'https:',
        },
      }),
      b1: makeView({
        deliveryId: 'b1',
        outcomeId: 'o-bare',
        outcomeName: '纯链接交付',
        title: '',
        kind: 'text',
        summary: '只交来一个链接',
        preview: {
          kind: 'text',
          previewQuality: 'native',
          notice: null,
          text: 'https://example.com/a/b?x=1',
          lineCount: 1,
          byteLength: 33,
        },
      }),
      m1: makeView({
        deliveryId: 'm1',
        outcomeId: 'o-meta',
        outcomeName: '模型权重文件',
        title: '模型权重文件',
        kind: 'file',
        summary: '权重文件一版',
        preview: {
          kind: 'fallback',
          previewQuality: 'metadata_fallback',
          notice: FALLBACK_NOTICE,
          fileName: 'model-weights.bin',
          format: 'bin',
          sizeBytes: 2048,
          sha256: 'a'.repeat(64),
          url: '/superfish/api/n1/file?deliveryId=m1',
        },
      }),
      n1: makeView({
        deliveryId: 'n1',
        outcomeId: 'o-none',
        outcomeName: '还没保存快照的交付',
        title: '还没保存快照的交付',
        kind: 'image',
        summary: '还没生成快照',
        snapshot: null,
        preview: {
          kind: 'none',
          previewQuality: 'none',
          notice: EMPTY_NOTICE,
        },
      }),
    },
    ...over,
  });
}

export function renderWithNav(ui: ReactElement): {
  navigate: ReturnType<typeof vi.fn>;
  rerenderUi: (next: ReactElement) => void;
} {
  const navigate = vi.fn();
  const navigator: SuperfishNavigator = {
    navigate: navigate as unknown as SuperfishNavigator['navigate'],
    onNavigate: () => () => {},
  };
  const utils = render(<NavigatorProvider value={navigator}>{ui}</NavigatorProvider>);
  return {
    navigate,
    rerenderUi: (next: ReactElement) => utils.rerender(<NavigatorProvider value={navigator}>{next}</NavigatorProvider>),
  };
}
