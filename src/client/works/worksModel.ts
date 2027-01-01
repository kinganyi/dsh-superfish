/**
 * 作品页多形态默认预设模型（W5）。
 *
 * 类型直接对齐后端真实预览契约 `src/app/projects/w3-artifact-review-service.ts`：
 * `W3PreviewKind` 11 种、`W3PreviewQuality` 3 种、`W3PreviewPayload`、`W3ArtifactVersionRow`、
 * `W3ArtifactView`、`W3ArtifactAnchor`。这里只做 `import type`（编译期擦除，不引入 Node 运行时）。
 *
 * 核心纯函数 `resolveWorkPresentation(input)` 把「预览 payload 或含 url/title/summary/preview 的条目」
 * 解析成带 `mode` 判别字段的联合类型，决定默认展示预设：
 *   empty-snapshot / metadata-fallback / bare-link / link / image / video / audio / text /
 *   office / pdf / spreadsheet / archive / generic-fallback。
 */
import type {
  W3AnnotationView,
  W3ArtifactAnchor,
  W3ArtifactVersionRow,
  W3ArtifactView,
  W3OutcomeVersions,
  W3PreviewKind,
  W3PreviewPayload,
  W3PreviewQuality,
} from '../../app/projects/w3-artifact-review-service.ts';

export type {
  W3AnnotationView,
  W3ArtifactAnchor,
  W3ArtifactVersionRow,
  W3ArtifactView,
  W3OutcomeVersions,
  W3PreviewKind,
  W3PreviewPayload,
  W3PreviewQuality,
};

export type WorkMode =
  | 'image'
  | 'video'
  | 'audio'
  | 'text'
  | 'link'
  | 'bare-link'
  | 'office'
  | 'pdf'
  | 'spreadsheet'
  | 'archive'
  | 'metadata-fallback'
  | 'empty-snapshot'
  | 'generic-fallback';

export const WORK_KINDS: readonly W3PreviewKind[] = [
  'text',
  'image',
  'video',
  'audio',
  'spreadsheet',
  'pdf',
  'archive',
  'link',
  'office',
  'fallback',
  'none',
];

/** 大白话类型徽标（真实 `W3PreviewKind` → 用户能秒懂的词）。 */
export const WORK_KIND_LABELS: Readonly<Record<W3PreviewKind, string>> = {
  text: '文本',
  image: '图片',
  video: '视频',
  audio: '音频',
  spreadsheet: '表格',
  pdf: 'PDF',
  archive: '压缩包',
  link: '网址链接',
  office: '文档',
  fallback: '文件',
  none: '待生成快照',
};

export const DEFAULT_EMPTY_NOTICE = '该版本还没有不可变快照，请先生成快照再预览。';
export const DEFAULT_FALLBACK_NOTICE =
  '基础预览（元信息兜底）：该文件没有原生渲染，仅展示文件元信息，不是完整内容预览。';
export const DEFAULT_GENERIC_NOTICE = '这类作品暂时没有内置预览预设，请打开原文件查看。';

/** 传给 `resolveWorkPresentation` 的条目：可直接给真实 `W3PreviewPayload`，也可给作品条目字段。 */
export interface WorkPresentationInput {
  readonly preview?: W3PreviewPayload | null;
  /** 交付类型（text/link/image/video/audio/file 等）；preview.kind 优先。 */
  readonly kind?: string | null;
  readonly title?: string | null;
  readonly summary?: string | null;
  /** 预览地址（同源流地址）或外部网址。 */
  readonly url?: string | null;
  /** 内联文本（text 交付的正文）。 */
  readonly text?: string | null;
  readonly fileName?: string | null;
  readonly versionLabel?: string | null;
  readonly author?: string | null;
  readonly createdAt?: string | null;
  readonly sizeBytes?: number | null;
}

/** 允许直接把真实 `W3PreviewPayload` 传进来，或传含 `preview` 的作品条目。 */
export type WorkPresentationSource = WorkPresentationInput | W3PreviewPayload;

const PREVIEW_ONLY_KEYS = [
  'previewQuality',
  'notice',
  'lineStarts',
  'headings',
  'width',
  'height',
  'durationSeconds',
  'pageCount',
  'sheets',
  'entryCount',
  'tree',
  'paragraphs',
  'truncated',
  'host',
  'origin',
  'protocol',
  'sha256',
  'mime',
  'reason',
  'language',
  'note',
  'format',
] as const;

function isPreviewPayloadLike(raw: Record<string, unknown>): boolean {
  return PREVIEW_ONLY_KEYS.some((key) => key in raw);
}

export interface WorkPresentationBase {
  readonly mode: WorkMode;
  readonly kindLabel: string;
  readonly title: string;
  readonly notice: string | null;
  readonly versionLabel: string | null;
  readonly summary: string | null;
  readonly author: string | null;
  readonly createdAt: string | null;
  readonly sizeBytes: number | null;
}

export interface WorkEmptySnapshotPresentation extends WorkPresentationBase {
  readonly mode: 'empty-snapshot';
  readonly notice: string;
}

export interface WorkMetadataFallbackPresentation extends WorkPresentationBase {
  readonly mode: 'metadata-fallback';
  readonly notice: string;
  readonly fileName: string;
  readonly format: string | null;
  readonly sha256: string | null;
  readonly mime: string | null;
  readonly reason: string | null;
  readonly url: string | null;
}

export interface WorkBareLinkPresentation extends WorkPresentationBase {
  readonly mode: 'bare-link';
  readonly url: string;
  readonly host: string;
  readonly pathSummary: string;
  readonly secure: boolean;
}

export interface WorkLinkPresentation extends WorkPresentationBase {
  readonly mode: 'link';
  readonly url: string;
  readonly host: string;
  readonly origin: string;
  readonly protocol: string;
  readonly secure: boolean;
}

export interface WorkImagePresentation extends WorkPresentationBase {
  readonly mode: 'image';
  readonly url: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly format: string | null;
}

export interface WorkVideoPresentation extends WorkPresentationBase {
  readonly mode: 'video';
  readonly url: string;
  readonly durationSeconds: number | null;
  readonly format: string | null;
}

export interface WorkAudioPresentation extends WorkPresentationBase {
  readonly mode: 'audio';
  readonly url: string;
  readonly durationSeconds: number | null;
  readonly format: string | null;
}

export interface WorkTextHeading {
  readonly depth: number;
  readonly title: string;
}

export interface WorkTextPresentation extends WorkPresentationBase {
  readonly mode: 'text';
  readonly text: string;
  readonly format: string;
  readonly language: string | null;
  readonly lineCount: number;
  readonly lineStarts: number[];
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly headings: WorkTextHeading[];
  readonly downloadUrl: string | null;
}

export interface WorkOfficePresentation extends WorkPresentationBase {
  readonly mode: 'office';
  readonly paragraphs: string[];
  readonly note: string;
  readonly truncated: boolean;
  readonly format: string | null;
}

export interface WorkPdfPresentation extends WorkPresentationBase {
  readonly mode: 'pdf';
  readonly url: string | null;
  readonly pageCount: number | null;
  readonly docTitle: string | null;
  /** 仅同源相对路径（以单个 `/` 开头）才允许展开内嵌预览；外部地址只给新窗口打开。 */
  readonly sameOrigin: boolean;
}

export interface WorkSpreadsheetSheet {
  readonly name: string;
  readonly cells: ReadonlyArray<{ readonly ref: string; readonly value: string | number | boolean | null }>;
}

export interface WorkSpreadsheetPresentation extends WorkPresentationBase {
  readonly mode: 'spreadsheet';
  readonly sheets: WorkSpreadsheetSheet[];
}

export interface WorkArchivePresentation extends WorkPresentationBase {
  readonly mode: 'archive';
  readonly entryCount: number;
  readonly tree: unknown[];
}

export interface WorkGenericFallbackPresentation extends WorkPresentationBase {
  readonly mode: 'generic-fallback';
  readonly notice: string;
  readonly url: string | null;
  readonly rawKind: string | null;
}

export type WorkPresentation =
  | WorkEmptySnapshotPresentation
  | WorkMetadataFallbackPresentation
  | WorkBareLinkPresentation
  | WorkLinkPresentation
  | WorkImagePresentation
  | WorkVideoPresentation
  | WorkAudioPresentation
  | WorkTextPresentation
  | WorkOfficePresentation
  | WorkPdfPresentation
  | WorkSpreadsheetPresentation
  | WorkArchivePresentation
  | WorkGenericFallbackPresentation;

const SINGLE_HTTP_URL = /^https?:\/\/\S+$/i;

export function isSingleHttpUrl(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!SINGLE_HTTP_URL.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function hasIndependentTitle(title: string | null | undefined, url: string): boolean {
  const t = (title ?? '').trim();
  if (!t) return false;
  return t !== url.trim();
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t : null;
}

function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

function linkParts(url: string): {
  host: string;
  pathSummary: string;
  origin: string;
  protocol: string;
  secure: boolean;
} {
  const parsed = new URL(url);
  const subPath = `${parsed.pathname === '/' ? '' : parsed.pathname}${parsed.search}${parsed.hash}`;
  return {
    host: parsed.host || parsed.hostname,
    pathSummary: subPath ? truncateMiddle(subPath, 44) : '/',
    origin: parsed.origin,
    protocol: parsed.protocol,
    secure: parsed.protocol === 'https:',
  };
}

/**
 * 把预览 payload 或作品条目解析成默认展示预设（判别联合，`mode` 必选）。
 * 判定优先级：空快照 → 元数据兜底 → 单 URL（裸链接/网址卡）→ 各原生类型 → 通用兜底。
 */
export function resolveWorkPresentation(input: WorkPresentationSource): WorkPresentation {
  const raw = input as unknown as Record<string, unknown>;
  const entryPreview = (input as WorkPresentationInput).preview ?? null;
  const preview: W3PreviewPayload | null =
    entryPreview ?? (isPreviewPayloadLike(raw) ? (input as W3PreviewPayload) : null);
  const rawTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  const rawText = typeof raw.text === 'string' ? raw.text : null;
  const rawUrl = typeof raw.url === 'string' ? raw.url : null;
  const rawFileName = typeof raw.fileName === 'string' ? raw.fileName : null;
  const rawSummary = typeof raw.summary === 'string' ? raw.summary : null;
  const quality: W3PreviewQuality | null = preview?.previewQuality ?? null;
  const previewKind: string | null = preview?.kind ?? null;
  const inputKind =
    (typeof raw.kind === 'string' ? raw.kind.trim().toLowerCase() : '') || null;
  const kind: string | null = previewKind ?? inputKind;
  const versionLabel = trimmedOrNull(raw.versionLabel);
  const summary = trimmedOrNull(rawSummary);
  const author = trimmedOrNull(raw.author);
  const createdAt = trimmedOrNull(raw.createdAt);
  const sizeBytes =
    numberOrNull(raw.sizeBytes) ??
    numberOrNull(preview?.sizeBytes) ??
    numberOrNull(preview?.byteLength);
  const common = { versionLabel, summary, author, createdAt, sizeBytes };
  const previewNotice = trimmedOrNull(preview?.notice);

  // 0) 既没有 preview 也没有类型：尝试把条目本身当网址识别。
  if (!preview && !kind) {
    const urlCandidate = trimmedOrNull(rawText) ?? trimmedOrNull(rawUrl) ?? '';
    if (isSingleHttpUrl(urlCandidate)) {
      if (!hasIndependentTitle(rawTitle, urlCandidate)) return buildBareLink(urlCandidate, rawTitle, common);
      return buildLinkCard(urlCandidate, rawTitle, common, null);
    }
    return {
      ...common,
      mode: 'generic-fallback',
      kindLabel: '作品',
      title: rawTitle || '未命名作品',
      notice: DEFAULT_GENERIC_NOTICE,
      url: trimmedOrNull(rawUrl),
      rawKind: null,
    };
  }

  // 1) 无快照 / 空态。
  if (kind === 'none' || quality === 'none') {
    return {
      ...common,
      mode: 'empty-snapshot',
      kindLabel: '待生成快照',
      title: rawTitle || '未命名作品',
      notice: previewNotice ?? DEFAULT_EMPTY_NOTICE,
    };
  }

  // 2) 元数据兜底（非原生预览：notice 原样透传，缺省时给出诚实兜底说明）。
  if (kind === 'fallback' || quality === 'metadata_fallback') {
    const fileName = trimmedOrNull(preview?.fileName) ?? trimmedOrNull(rawFileName) ?? '未命名文件';
    return {
      ...common,
      mode: 'metadata-fallback',
      kindLabel: '文件',
      title: rawTitle || fileName,
      notice: previewNotice ?? DEFAULT_FALLBACK_NOTICE,
      fileName,
      format: trimmedOrNull(preview?.format),
      sha256: trimmedOrNull(preview?.sha256),
      mime: trimmedOrNull(preview?.mime),
      reason: trimmedOrNull(preview?.reason),
      url: trimmedOrNull(preview?.url) ?? trimmedOrNull(rawUrl),
    };
  }

  // 3) 文本 / 网址：先判单 URL（裸链接或网址信息卡），再落到文本阅读器。
  if (kind === 'link' || kind === 'text') {
    const inlineText = preview?.text ?? rawText ?? '';
    const href = trimmedOrNull(preview?.url) ?? trimmedOrNull(rawUrl) ?? '';
    const urlCandidate = kind === 'link' ? href : inlineText.trim();
    if (isSingleHttpUrl(urlCandidate)) {
      if (!hasIndependentTitle(rawTitle, urlCandidate)) {
        return buildBareLink(urlCandidate, rawTitle, common);
      }
      return buildLinkCard(
        urlCandidate,
        rawTitle,
        common,
        kind === 'link'
          ? {
              host: trimmedOrNull(preview?.host),
              origin: trimmedOrNull(preview?.origin),
              protocol: trimmedOrNull(preview?.protocol),
            }
          : null,
      );
    }
    if (kind === 'link') {
      return {
        ...common,
        mode: 'generic-fallback',
        kindLabel: '网址链接',
        title: rawTitle || '网址链接',
        notice: previewNotice ?? '这个网址条目没有可打开的链接地址。',
        url: null,
        rawKind: kind,
      };
    }
    const headings: WorkTextHeading[] = Array.isArray(preview?.headings)
      ? preview.headings
          .filter((h): h is { depth: number; title: string } => Boolean(h) && typeof h.title === 'string')
          .map((h) => ({ depth: typeof h.depth === 'number' ? h.depth : 1, title: h.title }))
      : [];
    const text = inlineText;
    const format = trimmedOrNull(preview?.format) ?? 'text';
    return {
      ...common,
      mode: 'text',
      kindLabel: '文本',
      title: rawTitle || '未命名文本',
      notice: previewNotice,
      text,
      format,
      language: trimmedOrNull(preview?.language),
      lineCount:
        typeof preview?.lineCount === 'number'
          ? preview.lineCount
          : text
            ? text.split('\n').length
            : 0,
      lineStarts: Array.isArray(preview?.lineStarts) ? preview.lineStarts : [],
      byteLength:
        typeof preview?.byteLength === 'number' ? preview.byteLength : utf8ByteLength(text),
      truncated: preview?.truncated === true,
      headings,
      downloadUrl: href || null,
    };
  }

  // 4) 其余原生类型。
  const href = trimmedOrNull(preview?.url) ?? trimmedOrNull(rawUrl) ?? '';
  switch (kind) {
    case 'image':
      return {
        ...common,
        mode: 'image',
        kindLabel: '图片',
        title: rawTitle || '未命名图片',
        notice: previewNotice,
        url: href,
        width: numberOrNull(preview?.width),
        height: numberOrNull(preview?.height),
        format: trimmedOrNull(preview?.format),
      };
    case 'video':
      return {
        ...common,
        mode: 'video',
        kindLabel: '视频',
        title: rawTitle || '未命名视频',
        notice: previewNotice,
        url: href,
        durationSeconds: numberOrNull(preview?.durationSeconds),
        format: trimmedOrNull(preview?.format),
      };
    case 'audio':
      return {
        ...common,
        mode: 'audio',
        kindLabel: '音频',
        title: rawTitle || '未命名音频',
        notice: previewNotice,
        url: href,
        durationSeconds: numberOrNull(preview?.durationSeconds),
        format: trimmedOrNull(preview?.format),
      };
    case 'office':
      return {
        ...common,
        mode: 'office',
        kindLabel: '文档',
        title: rawTitle || '未命名文档',
        notice: previewNotice,
        paragraphs: Array.isArray(preview?.paragraphs)
          ? preview.paragraphs.filter((p): p is string => typeof p === 'string')
          : [],
        note: trimmedOrNull(preview?.note) ?? '正文预览（排版以 Office 打开为准）',
        truncated: preview?.truncated === true,
        format: trimmedOrNull(preview?.format),
      };
    case 'pdf':
      return {
        ...common,
        mode: 'pdf',
        kindLabel: 'PDF',
        title: rawTitle || '未命名 PDF',
        notice: previewNotice,
        url: href || null,
        pageCount: numberOrNull(preview?.pageCount),
        docTitle: trimmedOrNull(preview?.title),
        sameOrigin: href.startsWith('/') && !href.startsWith('//'),
      };
    case 'spreadsheet':
      return {
        ...common,
        mode: 'spreadsheet',
        kindLabel: '表格',
        title: rawTitle || '未命名表格',
        notice: previewNotice,
        sheets: Array.isArray(preview?.sheets)
          ? preview.sheets
              .filter((s) => Boolean(s) && typeof s.name === 'string')
              .map((s) => ({
                name: s.name,
                cells: Array.isArray(s.cells) ? s.cells : [],
              }))
          : [],
      };
    case 'archive':
      return {
        ...common,
        mode: 'archive',
        kindLabel: '压缩包',
        title: rawTitle || '未命名压缩包',
        notice: previewNotice,
        entryCount: numberOrNull(preview?.entryCount) ?? 0,
        tree: Array.isArray(preview?.tree) ? preview.tree : [],
      };
    default:
      return {
        ...common,
        mode: 'generic-fallback',
        kindLabel: '作品',
        title: rawTitle || '未命名作品',
        notice: previewNotice ?? DEFAULT_GENERIC_NOTICE,
        url: href || null,
        rawKind: kind,
      };
  }
}

type CommonFields = Pick<
  WorkPresentationBase,
  'versionLabel' | 'summary' | 'author' | 'createdAt' | 'sizeBytes'
>;

function buildBareLink(url: string, rawTitle: string, common: CommonFields): WorkBareLinkPresentation {
  const parts = linkParts(url);
  return {
    ...common,
    mode: 'bare-link',
    kindLabel: '链接',
    title: rawTitle || parts.host,
    notice: null,
    url,
    host: parts.host,
    pathSummary: parts.pathSummary,
    secure: parts.secure,
  };
}

function buildLinkCard(
  url: string,
  rawTitle: string,
  common: CommonFields,
  fromBackend: { host: string | null; origin: string | null; protocol: string | null } | null,
): WorkLinkPresentation {
  const parts = linkParts(url);
  const protocol = fromBackend?.protocol ?? parts.protocol;
  return {
    ...common,
    mode: 'link',
    kindLabel: '网址链接',
    title: rawTitle || parts.host,
    notice: null,
    url,
    host: fromBackend?.host ?? parts.host,
    origin: fromBackend?.origin ?? parts.origin,
    protocol,
    secure: protocol === 'https:',
  };
}

/* ------------------------------------------------------------------------------------------ */
/* Formatting + annotation helpers                                                             */
/* ------------------------------------------------------------------------------------------ */

export function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '未知大小';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** 秒 → `mm:ss`（向下取整）；非法/负值返回 null。 */
export function formatClock(seconds: number | null | undefined): string | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const total = Math.floor(seconds);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(text: string): number {
  if (encoder) return encoder.encode(text).length;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** 侧栏条目（只有 previewKind 与交付 kind/title）的类型徽标。 */
export function workRowKindLabel(
  previewKind: W3PreviewKind | null | undefined,
  title?: string | null,
): string {
  if (!previewKind) return '作品';
  if (previewKind === 'link') return (title ?? '').trim() ? '网址链接' : '链接';
  return WORK_KIND_LABELS[previewKind] ?? '作品';
}

/** 已有批注的锚点说明书（真实 `W3ArtifactAnchor` + 我们写入的可选摘要字段）。 */
export function describeAnnotationAnchor(anchor: unknown): string {
  if (!anchor || typeof anchor !== 'object') return '作品批注';
  const a = anchor as Record<string, unknown>;
  switch (a.kind) {
    case 'time': {
      const start = typeof a.seconds === 'number' ? formatClock(a.seconds) ?? '00:00' : '00:00';
      if (typeof a.endSeconds === 'number') return `时间段 ${start}–${formatClock(a.endSeconds) ?? ''}`;
      return `时间点 ${start}`;
    }
    case 'rect':
      return '框选区域';
    case 'point':
      return '图片位置';
    case 'table_cell':
      return `表格 ${String(a.sheet ?? '')}!${String(a.cell ?? '')}`;
    case 'page':
      return `第 ${String(a.page ?? 1)} 页`;
    case 'text':
    case 'range': {
      const quote = typeof a.quote === 'string' ? a.quote.trim() : '';
      if (quote) return `选中文本「${quote.length > 24 ? `${quote.slice(0, 24)}…` : quote}」`;
      const text = typeof a.text === 'string' ? a.text.trim() : '';
      if (text) return `链接「${text.length > 36 ? `${text.slice(0, 36)}…` : text}」`;
      return '文本区间';
    }
    default:
      return '作品批注';
  }
}

/** 把真实批注裁决映射成用户能秒懂的状态标签（保留后端已采纳版本标签）。 */
export function annotationStatusLabel(annotation: Pick<W3AnnotationView, 'verdict' | 'adoption'>): string {
  switch (annotation.verdict) {
    case 'pending':
      return '待确认';
    case 'confirmed':
      return '已确认';
    case 'rejected':
      return '已驳回';
    case 'iterate':
      return '继续修改';
    case 'adopted': {
      const label = annotation.adoption?.label?.trim();
      return label && label.includes('已采纳') ? label : '已采纳';
    }
    default:
      return '待确认';
  }
}

/* ------------------------------------------------------------------------------------------ */
/* Gallery model helpers（跨现场作品库：按成果聚合、类型筛选、缩略图取数）                          */
/* ------------------------------------------------------------------------------------------ */

/**
 * 作品库里的一张作品卡 = 一个真实成果（`outcomeId`）。
 * 同一成果的多个交付版本聚合到这一张卡上，展示最新（或已收下）的那一版。
 */
export interface WorkItem {
  /** 页面内稳定键：`${projectId}:${outcomeId}` */
  readonly key: string;
  /** N1 现场 id（成果接口的 `:projectId`） */
  readonly projectId: string;
  /** 现场业务 key（来自 `/projects` 的 `key`，缺省回退 `projectId`） */
  readonly projectKey: string;
  readonly projectName: string;
  readonly outcomeId: string;
  readonly outcomeName: string;
  readonly acceptedVersionId: string | null;
  readonly versions: readonly W3ArtifactVersionRow[];
  /** 卡片默认展示版本：已收下版本优先，否则最新版本。 */
  readonly displayVersion: W3ArtifactVersionRow;
}

export interface WorkCoverEntry {
  readonly phase: 'loading' | 'ready' | 'error';
  readonly view?: W3ArtifactView;
  readonly message?: string;
}

export type WorkTypeFilter = 'all' | 'image' | 'media' | 'text' | 'link' | 'other';
export type WorkTypeCategory = Exclude<WorkTypeFilter, 'all'>;

export const WORK_TYPE_FILTERS: readonly {
  readonly id: WorkTypeCategory;
  readonly label: string;
}[] = [
  { id: 'image', label: '图片与封面' },
  { id: 'media', label: '视频与音频' },
  { id: 'text', label: '文本与方案' },
  { id: 'link', label: '网址与链接' },
  { id: 'other', label: '其他文件' },
];

export function workTypeFilterLabel(filter: WorkTypeCategory): string {
  return WORK_TYPE_FILTERS.find((item) => item.id === filter)?.label ?? '其他文件';
}

/** 真实 `resolveWorkPresentation` 的 mode → 作品库的成果类型筛选项（不发明后端 kind）。 */
export function workTypeCategoryFromMode(mode: WorkMode): WorkTypeCategory {
  switch (mode) {
    case 'image':
      return 'image';
    case 'video':
    case 'audio':
      return 'media';
    case 'text':
    case 'office':
    case 'pdf':
    case 'spreadsheet':
      return 'text';
    case 'link':
    case 'bare-link':
      return 'link';
    default:
      return 'other';
  }
}

/** 预览视图还没读回来时，用真实 `W3PreviewKind` 先归类（读到视图后以 resolve 结果为准）。 */
export function workTypeCategoryFromPreviewKind(
  kind: W3PreviewKind | null | undefined,
): WorkTypeCategory {
  switch (kind) {
    case 'image':
      return 'image';
    case 'video':
    case 'audio':
      return 'media';
    case 'text':
    case 'office':
    case 'pdf':
    case 'spreadsheet':
      return 'text';
    case 'link':
      return 'link';
    default:
      return 'other';
  }
}

export function buildWorkKey(projectId: string, outcomeId: string): string {
  return `${projectId}:${outcomeId}`;
}

/** 把 `artifact-versions` 的一个成果聚合成作品卡；没有任何版本交付的成果不算作品。 */
export function buildWorkItem(input: {
  readonly projectId: string;
  readonly projectKey: string;
  readonly projectName: string;
  readonly outcomeId: string;
  readonly outcomeName: string;
  readonly acceptedVersionId?: string | null;
  readonly versions: readonly W3ArtifactVersionRow[];
}): WorkItem | null {
  const versions = input.versions
    .slice()
    .sort(
      (a, b) =>
        (a.ordinal ?? 0) - (b.ordinal ?? 0) ||
        (a.createdAt || '').localeCompare(b.createdAt || ''),
    );
  if (versions.length === 0) return null;
  const acceptedId = input.acceptedVersionId ?? null;
  const accepted = acceptedId
    ? versions.find((version) => version.deliveryId === acceptedId) ?? null
    : null;
  const latest = versions[versions.length - 1]!;
  return {
    key: buildWorkKey(input.projectId, input.outcomeId),
    projectId: input.projectId,
    projectKey: input.projectKey || input.projectId,
    projectName: input.projectName,
    outcomeId: input.outcomeId,
    outcomeName: input.outcomeName,
    acceptedVersionId: acceptedId,
    versions,
    displayVersion: accepted ?? latest,
  };
}

/** 取该作品当前应展示的版本：显式选中的版本优先，其次已收下版本，再次最新版本。 */
export function resolveActiveWorkVersion(
  work: WorkItem,
  selectedDeliveryId: string | null | undefined,
): W3ArtifactVersionRow {
  if (selectedDeliveryId) {
    const chosen = work.versions.find((version) => version.deliveryId === selectedDeliveryId);
    if (chosen) return chosen;
  }
  return work.displayVersion;
}

/** 把真实 `W3ArtifactView` 收口成 `resolveWorkPresentation` 的输入（舞台与画廊共用同一映射）。 */
export function workPresentationInputFromView(
  view: W3ArtifactView,
  streamUrl?: (deliveryId: string) => string,
): WorkPresentationInput {
  const preview = view.preview;
  return {
    preview,
    kind: view.kind,
    title: view.title,
    summary: view.summary,
    url: preview.url ?? (view.snapshot && streamUrl ? streamUrl(view.deliveryId) : undefined),
    text: preview.text ?? undefined,
    fileName: preview.fileName,
    versionLabel: view.versionLabel,
    author: view.byBotName,
    createdAt: view.createdAt,
    sizeBytes:
      view.snapshot?.sizeBytes ??
      preview.sizeBytes ??
      preview.byteLength ??
      0,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* 作品库瀑布流：确定性贪心分列 + 卡片高度估算                                                   */
/* ------------------------------------------------------------------------------------------ */

/** 未测量到容器宽度时的默认列宽估算（1500px 视口 4 列时约 346px）。 */
const WATERFALL_DEFAULT_COLUMN_WIDTH = 346;
/** 卡片左右内边距 10×2 + 边框 1×2：封面实际宽度 = 列宽 - 22。 */
const WATERFALL_CARD_CHROME_X = 22;
const WATERFALL_COVER_MIN_HEIGHT = 150;
const WATERFALL_COVER_MAX_HEIGHT = 460;
/** 文本/文档弹性纸面框：min 260 / max 460；正文行高 24、上下内边距 18×2=36、最多显示 10 行。 */
const WATERFALL_PAPER_MIN_HEIGHT = 260;
const WATERFALL_PAPER_PADDING_Y = 36;
const WATERFALL_PAPER_LINE_HEIGHT = 24;
const WATERFALL_PAPER_LINE_CLAMP = 10;
/**
 * 卡片信息区/底部按钮的固定高度（px）：
 * 卡片上下内边距+边框 24 + 信息区内边距 12 + 3 处 flex gap 18 + 底部按钮区 margin 4
 * + 版本签 26 + 按钮高 32 = 116；标题按 24px/行、来源行按 21px/行另计。
 */
const WATERFALL_CARD_CHROME_Y = 116;

/**
 * 响应式列数（确定性阈值）：
 *   ≥ 1320px → 4 列；≥ 1000px → 3 列；≥ 640px → 2 列；< 640px → 1 列。
 * 尚未测量、宽度非正或非有限（含 jsdom 的 clientWidth=0）→ 回退默认 4 列。
 */
export function waterfallColumnCount(width: number): number {
  if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) return 4;
  if (width >= 1320) return 4;
  if (width >= 1000) return 3;
  if (width >= 640) return 2;
  return 1;
}

/**
 * 瀑布流分列纯函数（零 DOM 依赖）：
 * 按 items 当前顺序逐个放入「当前累计高度最小」的列；累计高度相同时永远选下标最小的列（最靠左），
 * 完全确定性、不随机。返回数组长度恒等于有效列数（columnCount < 1 时按 1 保护）。
 */
export function assignWaterfallColumns<T>(
  items: readonly T[],
  columnCount: number,
  estimateHeight: (item: T) => number,
): T[][] {
  const floored = Math.floor(columnCount);
  const cols = Number.isFinite(floored) && floored >= 1 ? floored : 1;
  const columns: T[][] = Array.from({ length: cols }, () => []);
  const heights: number[] = new Array<number>(cols).fill(0);
  for (const item of items) {
    let target = 0;
    for (let i = 1; i < cols; i += 1) {
      if (heights[i]! < heights[target]!) target = i;
    }
    columns[target]!.push(item);
    const raw = estimateHeight(item);
    const add = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
    heights[target] = heights[target]! + add;
  }
  return columns;
}

/**
 * 固定宽高比画框（图片/视频/音频/PDF/表格/链接等）的封面 w/h，与 `WorksGallery` 的封面框一致。
 * 文本/文档改为弹性纸面框，由 `estimateWaterfallHeight` 的纸面高度公式单独估算（此处保留 3/4 兜底值）。
 */
export function waterfallCoverAspectRatio(presentation: WorkPresentation | null): number {
  if (!presentation) return 4 / 3;
  switch (presentation.mode) {
    case 'image': {
      const width = presentation.width;
      const height = presentation.height;
      if (width && height && width > 0 && height > 0) {
        return Math.min(1.6, Math.max(0.72, width / height));
      }
      return 4 / 3;
    }
    case 'video':
      return 16 / 10;
    case 'audio':
      return 16 / 9;
    case 'text':
    case 'office':
    case 'pdf':
    case 'spreadsheet':
      return 3 / 4;
    case 'link':
    case 'bare-link':
    case 'archive':
    case 'metadata-fallback':
    case 'empty-snapshot':
    case 'generic-fallback':
    default:
      return 4 / 3;
  }
}

function previewKindCoverAspectRatio(kind: W3PreviewKind | null | undefined): number {
  switch (kind) {
    case 'video':
      return 16 / 10;
    case 'audio':
      return 16 / 9;
    case 'text':
    case 'office':
    case 'pdf':
    case 'spreadsheet':
      return 3 / 4;
    default:
      return 4 / 3;
  }
}

/** 估算文本摘录在纸面框内占用的行数（最多 10 行，与 `.sfw-cover-text` 的 line-clamp: 10 一致）。 */
function estimateExcerptLines(text: string, innerWidth: number): number {
  const cleaned = text
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s{0,3}#{1,6}\s+/, '').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
  if (!cleaned) return 1;
  const chars = Array.from(cleaned).length;
  const lineCount = cleaned.split('\n').length;
  const charsPerLine = Math.max(10, Math.floor(Math.max(80, innerWidth - 32) / 15));
  const wrapped = Math.ceil(chars / charsPerLine) + Math.max(0, lineCount - 1);
  return Math.min(WATERFALL_PAPER_LINE_CLAMP, Math.max(1, wrapped));
}

/**
 * 取文本/文档类 Presentation 的纸面正文；用判别联合的 `mode` 字面量规范收窄，
 * 其它形态返回 null（避免对联合类型直接读不存在的 `paragraphs` 字段）。
 */
function paperCoverText(presentation: WorkPresentation | null): string | null {
  if (!presentation) return null;
  if (presentation.mode === 'text') return presentation.text;
  if (presentation.mode === 'office') return presentation.paragraphs.join('\n\n');
  return null;
}

/**
 * 估算一张作品卡在给定列宽下的真实渲染高度（px），供贪心分列把各列总高度拉平。
 * 依据 `WorksGallery` 的卡片 DOM 与 CSS：
 *  - 封面：图片按真实宽高比（夹在 0.72–1.6）；视频 16:10；音频 16:9；PDF/表格为 3:4 竖幅框；网址/其他 4:3；
 *    固定比例框高度夹在 150–460px；
 *  - 文本/文档为弹性纸面框：高 = 36 + min(10, 摘录行数) × 24，夹在 260–460px（与 CSS min-height 260 / line-clamp 10 一致），
 *    封面未读回来时按纸面下限 260px 估算；
 *  - 卡片信息区含标题（17px/行，按列宽折行 1–3 行）、版本/状态签、来源行（1–2 行）与底部两枚按钮。
 */
export function estimateWaterfallHeight(
  work: WorkItem,
  columnWidth: number,
  coverEntry?: WorkCoverEntry,
): number {
  const safeWidth =
    typeof columnWidth === 'number' && Number.isFinite(columnWidth) && columnWidth > 0
      ? columnWidth
      : WATERFALL_DEFAULT_COLUMN_WIDTH;
  const coverWidth = Math.max(120, safeWidth - WATERFALL_CARD_CHROME_X);

  let presentation: WorkPresentation | null = null;
  if (coverEntry && coverEntry.phase === 'ready' && coverEntry.view) {
    presentation = resolveWorkPresentation(workPresentationInputFromView(coverEntry.view));
  }

  const paperText = paperCoverText(presentation);
  const previewKind = work.displayVersion.previewKind;
  const isPaperKind = !presentation && (previewKind === 'text' || previewKind === 'office');

  let coverHeight: number;
  if (paperText !== null) {
    const lines = estimateExcerptLines(paperText, coverWidth);
    const paperHeight = WATERFALL_PAPER_PADDING_Y + lines * WATERFALL_PAPER_LINE_HEIGHT;
    coverHeight = Math.min(
      WATERFALL_COVER_MAX_HEIGHT,
      Math.max(WATERFALL_PAPER_MIN_HEIGHT, paperHeight),
    );
  } else if (isPaperKind) {
    coverHeight = WATERFALL_PAPER_MIN_HEIGHT;
  } else {
    const ratio = presentation
      ? waterfallCoverAspectRatio(presentation)
      : previewKindCoverAspectRatio(previewKind);
    const ratioHeight = coverWidth / ratio;
    coverHeight = Math.min(
      WATERFALL_COVER_MAX_HEIGHT,
      Math.max(WATERFALL_COVER_MIN_HEIGHT, ratioHeight),
    );
  }

  const title = work.displayVersion.title.trim() || work.outcomeName.trim() || '未命名作品';
  const titleChars = Array.from(title).length;
  const titlePerLine = Math.max(6, Math.floor((coverWidth - 4) / 17));
  const titleLines = Math.min(3, Math.max(1, Math.ceil(titleChars / titlePerLine)));
  const originText = `来自：${work.projectName}`;
  const originPerLine = Math.max(8, Math.floor((coverWidth - 4) / 15));
  const originLines = Math.min(2, Math.max(1, Math.ceil(Array.from(originText).length / originPerLine)));

  const infoHeight =
    WATERFALL_CARD_CHROME_Y +
    titleLines * 24 +
    originLines * 21;
  return Math.round(coverHeight + infoHeight);
}
