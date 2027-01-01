/**
 * 作品库画廊画框墙（S2）：跨现场成果作品的默认视图。
 *
 * - 每张卡 = 一个真实成果（`outcomeId`），同一成果多版本聚合在一张卡里；
 * - 封面只来自真实 `artifact-view` 预览（图片真实缩略图 / 视频胶片画带 / 文本真实正文摘录 /
 *   网址域名安全卡），读不到时显示干净占位，不放假图片 URL；
 * - 卡内两个真动作：「原地看来路」（打开 A3 侧舱，由页面负责）与「拉回现场」（页面负责导航）；
 * - 点击封面或作品名进入主审片视图（页面负责切视图）。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react';
import {
  SfAlertIcon,
  SfArrowRightIcon,
  SfBookIcon,
  SfClockIcon,
  SfFileIcon,
  SfFolderIcon,
  SfImageIcon,
  SfInfoIcon,
  SfLayersIcon,
  SfLinkIcon,
  SfPlayIcon,
} from '../components/ui/icons.ts';
import { SfMediaLoading } from '../components/SfMediaLoading.tsx';
import { WorksButton, ICON_PROPS, ICON_STYLE } from './worksUi.tsx';
import {
  assignWaterfallColumns,
  estimateWaterfallHeight,
  formatClock,
  resolveWorkPresentation,
  waterfallColumnCount,
  waterfallCoverAspectRatio,
  workPresentationInputFromView,
  workRowKindLabel,
  type WorkCoverEntry,
  type WorkItem,
  type WorkMode,
  type WorkPresentation,
} from './worksModel.ts';

export interface WorksGalleryProps {
  readonly works: readonly WorkItem[];
  readonly coverViews: Readonly<Record<string, WorkCoverEntry>>;
  readonly onOpenReview: (workKey: string) => void;
  readonly onOpenOrigin: (workKey: string) => void;
  readonly onPull: (work: WorkItem) => void;
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  return `${chars.slice(0, max).join('')}…`;
}

function textExcerpt(text: string, max = 150): string {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map((line) => line.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/^\s*>\s?/, '').trimEnd())
    .filter((line, index, all) => line.trim().length > 0 || (index > 0 && all[index - 1]?.trim().length));
  const joined = lines.join('\n').trim();
  return truncate(joined, max);
}

function coverAspect(presentation: WorkPresentation | null): string {
  const ratio = waterfallCoverAspectRatio(presentation);
  return String(Math.round(ratio * 1000) / 1000);
}

function CoverPlaceholder(props: {
  readonly label: string;
  readonly hint?: string;
  readonly icon?: ReactNode;
  readonly tone?: 'loading' | 'error' | 'empty';
}): ReactElement {
  return (
    <div
      className={`sfw-cover-placeholder is-${props.tone ?? 'empty'}`}
      data-testid="sfw-cover-placeholder"
    >
      <span className="sfw-cover-placeholder-ico" aria-hidden="true">
        {props.icon ?? <SfImageIcon size={26} style={ICON_STYLE} />}
      </span>
      <span className="sfw-cover-placeholder-label">{props.label}</span>
      {props.hint ? <span className="sfw-cover-placeholder-hint">{props.hint}</span> : null}
    </div>
  );
}

function ImageCover(props: { readonly url: string; readonly alt: string }): ReactElement {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setLoaded(false);
    setFailed(false);
  }, [props.url]);
  if (failed) {
    return (
      <CoverPlaceholder
        label="封面图片暂时没有显示出来"
        hint="点开作品，可在主审片里查看原图和重试。"
        icon={<SfAlertIcon size={24} style={ICON_STYLE} />}
        tone="error"
      />
    );
  }
  return (
    <>
      <img
        className="sfw-cover-img"
        data-testid="sfw-card-image"
        src={props.url}
        alt={props.alt}
        draggable={false}
        style={{ opacity: loaded ? 1 : 0 }}
        onLoad={() => setLoaded(true)}
        onError={() => setFailed(true)}
      />
      {!loaded ? (
        <SfMediaLoading
          label="封面加载中…"
          loaded={false}
          testId="sfw-cover-loading"
          className="sfw-cover-loading"
        />
      ) : null}
    </>
  );
}

function MediaBand(props: {
  readonly icon: ReactNode;
  readonly label: string;
  readonly duration: string | null;
  readonly tone: 'video' | 'audio';
}): ReactElement {
  return (
    <div className={`sfw-cover-band is-${props.tone}`} data-testid={`sfw-cover-band-${props.tone}`}>
      <span className="sfw-cover-band-play" aria-hidden="true">
        {props.icon}
      </span>
      <span className="sfw-cover-band-text">
        <span className="sfw-cover-band-label">{props.label}</span>
        <span className="sfw-cover-band-sub">
          {props.duration ? `时长 ${props.duration}` : '时长以主审片播放器为准'}
        </span>
      </span>
      {props.tone === 'audio' ? (
        <span className="sfw-cover-wave" aria-hidden="true">
          {[10, 22, 34, 18, 28, 14, 26, 20, 32, 12].map((height, index) => (
            <span key={index} className="sfw-cover-wave-bar" style={{ height: `${height}px` }} />
          ))}
        </span>
      ) : null}
    </div>
  );
}

function LinkCover(props: { readonly host: string; readonly url: string; readonly secure: boolean }): ReactElement {
  return (
    <div className="sfw-cover-link" data-testid="sfw-cover-link">
      <span className="sfw-cover-domain">
        <SfLinkIcon size={18} style={ICON_STYLE} />
        {props.host}
      </span>
      <span className="sfw-cover-url">{truncate(props.url, 64)}</span>
      <span className={`sfw-cover-secure ${props.secure ? 'is-https' : 'is-http'}`}>
        {props.secure ? 'https 加密连接' : 'http 非加密连接'}
      </span>
    </div>
  );
}

function modeLabel(mode: WorkMode): string {
  switch (mode) {
    case 'image':
      return '图片';
    case 'video':
      return '视频';
    case 'audio':
      return '音频';
    case 'text':
      return '文本';
    case 'link':
    case 'bare-link':
      return '网址';
    case 'office':
      return '文档';
    case 'pdf':
      return 'PDF';
    case 'spreadsheet':
      return '表格';
    case 'archive':
      return '压缩包';
    case 'metadata-fallback':
      return '文件';
    case 'empty-snapshot':
      return '待生成快照';
    default:
      return '作品';
  }
}

function CardCover(props: {
  readonly work: WorkItem;
  readonly entry: WorkCoverEntry | undefined;
}): ReactElement {
  const { work, entry } = props;
  const version = work.displayVersion;
  const fallbackLabel = workRowKindLabel(version.previewKind, version.title);
  if (!entry || entry.phase === 'loading') {
    return (
      <CoverPlaceholder
        label={`${fallbackLabel}封面读取中…`}
        icon={<SfLayersIcon size={26} style={ICON_STYLE} />}
        tone="loading"
      />
    );
  }
  if (entry.phase === 'error' || !entry.view) {
    return (
      <CoverPlaceholder
        label="封面没有读取出来"
        hint={entry.message ? truncate(entry.message, 40) : '点开作品可重试读取预览。'}
        icon={<SfAlertIcon size={24} style={ICON_STYLE} />}
        tone="error"
      />
    );
  }
  const presentation = resolveWorkPresentation(workPresentationInputFromView(entry.view));
  switch (presentation.mode) {
    case 'image':
      return presentation.url ? (
        <ImageCover url={presentation.url} alt={`${presentation.title} 封面`} />
      ) : (
        <CoverPlaceholder label="这一版没有提供图片地址" icon={<SfImageIcon size={26} style={ICON_STYLE} />} />
      );
    case 'video':
      return (
        <MediaBand
          icon={<SfPlayIcon size={22} style={ICON_STYLE} />}
          label={`${presentation.title}`}
          duration={formatClock(presentation.durationSeconds)}
          tone="video"
        />
      );
    case 'audio':
      return (
        <MediaBand
          icon={<SfClockIcon size={22} style={ICON_STYLE} />}
          label={`${presentation.title}`}
          duration={formatClock(presentation.durationSeconds)}
          tone="audio"
        />
      );
    case 'text': {
      const excerpt = textExcerpt(presentation.text, 170);
      return (
        <div className="sfw-cover-text" data-testid="sfw-cover-text">
          {excerpt || '这一版没有正文内容'}
        </div>
      );
    }
    case 'office': {
      const excerpt = textExcerpt(presentation.paragraphs.join('\n\n'), 170);
      return (
        <div className="sfw-cover-text" data-testid="sfw-cover-text">
          {excerpt || '这一版文档没有可显示的正文段落'}
        </div>
      );
    }
    case 'link':
      return <LinkCover host={presentation.host} url={presentation.url} secure={presentation.secure} />;
    case 'bare-link':
      return <LinkCover host={presentation.host} url={presentation.url} secure={presentation.secure} />;
    case 'pdf':
      return (
        <CoverPlaceholder
          label={presentation.docTitle || presentation.title}
          hint={presentation.pageCount !== null ? `共 ${presentation.pageCount} 页` : '页数以原件为准'}
          icon={<SfBookIcon size={26} style={ICON_STYLE} />}
          tone="empty"
        />
      );
    case 'spreadsheet':
      return (
        <CoverPlaceholder
          label={presentation.title}
          hint={
            presentation.sheets.length > 0
              ? `${presentation.sheets.length} 个工作表：${presentation.sheets
                  .slice(0, 3)
                  .map((sheet) => sheet.name)
                  .join('、')}`
              : '这份表格没有可显示的工作表'
          }
          icon={<SfFileIcon size={26} style={ICON_STYLE} />}
          tone="empty"
        />
      );
    case 'archive':
      return (
        <CoverPlaceholder
          label={presentation.title}
          hint={`压缩包 · 共 ${presentation.entryCount} 个条目`}
          icon={<SfFolderIcon size={26} style={ICON_STYLE} />}
          tone="empty"
        />
      );
    case 'metadata-fallback':
      return (
        <CoverPlaceholder
          label={presentation.fileName}
          hint={presentation.format ? `${presentation.format} · 仅元信息预览` : '仅元信息预览'}
          icon={<SfFileIcon size={26} style={ICON_STYLE} />}
          tone="empty"
        />
      );
    case 'empty-snapshot':
      return (
        <CoverPlaceholder
          label="这一版还没有不可变快照"
          hint={truncate(presentation.notice, 44)}
          icon={<SfFileIcon size={26} style={ICON_STYLE} />}
          tone="empty"
        />
      );
    case 'generic-fallback':
    default:
      return (
        <CoverPlaceholder
          label={presentation.title || modeLabel(presentation.mode)}
          hint={truncate(presentation.notice, 44)}
          icon={<SfInfoIcon size={24} style={ICON_STYLE} />}
          tone="empty"
        />
      );
  }
}

export function WorksGallery(props: WorksGalleryProps): ReactElement {
  const { works, coverViews } = props;
  const wallRef = useRef<HTMLDivElement | null>(null);
  // jsdom 无布局（clientWidth=0）时回退默认 4 列；浏览器按容器宽度响应式调整。
  const [columnCount, setColumnCount] = useState(4);
  const [containerWidth, setContainerWidth] = useState(0);

  useEffect(() => {
    const el = wallRef.current;
    if (!el || typeof window === 'undefined') return undefined;
    const applyWidth = (rawWidth: number): void => {
      const width = Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : 0;
      if (width > 0) {
        setContainerWidth((prev) => (Math.abs(prev - width) > 0.5 ? width : prev));
      }
      const nextColumns = waterfallColumnCount(width);
      setColumnCount((prev) => (prev === nextColumns ? prev : nextColumns));
    };
    applyWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') {
      const onResize = (): void => applyWidth(el.clientWidth);
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const measured = entry?.contentRect?.width;
      // 只读宽度；条目宽度暂为 0 时退回元素 clientWidth，仍为 0 则走默认 4 列回退。
      applyWidth(typeof measured === 'number' && measured > 0 ? measured : el.clientWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const columnWidth =
    containerWidth > 0
      ? Math.max(180, (containerWidth - 22 * (columnCount - 1)) / columnCount)
      : 346;
  // 确定性贪心分列：每张卡进入当前累计高度最小的列（平局选最靠左），各列独立竖向排列。
  const columns = assignWaterfallColumns(works, columnCount, (work) =>
    estimateWaterfallHeight(work, columnWidth, coverViews[work.displayVersion.deliveryId]),
  );
  const indexByKey = new Map(works.map((work, index) => [work.key, index]));
  const wallStyle = { '--sfw-cols': columnCount } as CSSProperties;

  return (
    <div className="sfw-gallery" data-testid="sfw-gallery">
      <div
        ref={wallRef}
        className="sfw-gallery-wall"
        data-testid="sfw-gallery-wall"
        data-columns={columnCount}
        style={wallStyle}
        aria-label="成果作品画廊"
      >
        {columns.map((columnWorks, colIndex) => (
          <div
            key={colIndex}
            className="sfw-gallery-col"
            data-testid="sfw-gallery-col"
            data-col-index={colIndex}
          >
            {columnWorks.map((work) => {
              const index = indexByKey.get(work.key) ?? 0;
              const version = work.displayVersion;
              const accepted =
                version.accepted === true ||
                (work.acceptedVersionId !== null && work.acceptedVersionId === version.deliveryId);
              const title = version.title.trim() || work.outcomeName.trim() || '未命名作品';
              const entry = coverViews[version.deliveryId];
              const presentation =
                entry?.phase === 'ready' && entry.view
                  ? resolveWorkPresentation(workPresentationInputFromView(entry.view))
                  : null;
              // 文本/文档用弹性纸面框（高度随正文行数自然增长）；其余形态保留既有宽高比画框。
              const isPaper =
                presentation !== null
                  ? presentation.mode === 'text' || presentation.mode === 'office'
                  : version.previewKind === 'text' || version.previewKind === 'office';
              const coverStyle: CSSProperties | undefined = isPaper
                ? undefined
                : { aspectRatio: coverAspect(presentation) };
              const cardStyle: CSSProperties = {
                animationDelay: `${Math.min(index, 8) * 28}ms`,
              };
              return (
                <article
                  key={work.key}
                  className="sfw-card"
                  data-testid="sfw-work-card"
                  data-work-key={work.key}
                  data-outcome-id={work.outcomeId}
                  data-project-id={work.projectId}
                  style={cardStyle}
                >
                  <button
                    type="button"
                    className="sfw-card-cover-btn"
                    data-testid="sfw-card-open"
                    aria-label={`在主审片打开作品：${title}`}
                    onClick={() => props.onOpenReview(work.key)}
                  >
                    <span
                      className={`sfw-card-cover${isPaper ? ' is-paper' : ''}`}
                      style={coverStyle}
                      data-testid="sfw-card-cover"
                      data-paper={isPaper ? 'true' : undefined}
                    >
                      <CardCover work={work} entry={entry} />
                    </span>
                  </button>
                  <div className="sfw-card-info">
                    <button
                      type="button"
                      className="sfw-card-title-btn"
                      data-testid="sfw-card-title"
                      onClick={() => props.onOpenReview(work.key)}
                    >
                      <span className="sfw-card-title">{title}</span>
                    </button>
                    <div className="sfw-card-tags">
                      <span className="sfw-pill sfw-pill-version" data-testid="sfw-card-version">
                        {version.versionLabel}
                      </span>
                      <span
                        className={`sfw-pill ${accepted ? 'sfw-pill-done' : 'sfw-pill-todo'}`}
                        data-testid="sfw-card-status"
                      >
                        {accepted ? '已收下' : '待验收'}
                      </span>
                      {work.versions.length > 1 ? (
                        <span className="sfw-card-count" data-testid="sfw-card-version-count">
                          共 {work.versions.length} 版
                        </span>
                      ) : null}
                    </div>
                    <div className="sfw-card-origin" data-testid="sfw-card-origin">
                      来自：{work.projectName}
                    </div>
                    <div className="sfw-card-actions">
                      <WorksButton
                        variant="secondary"
                        size="sm"
                        icon={<SfLayersIcon {...ICON_PROPS} />}
                        onClick={() => props.onOpenOrigin(work.key)}
                        testId="sfw-card-origin-btn"
                      >
                        原地看来路
                      </WorksButton>
                      <WorksButton
                        variant="soft"
                        size="sm"
                        icon={<SfArrowRightIcon {...ICON_PROPS} />}
                        onClick={() => props.onPull(work)}
                        testId="sfw-card-pull"
                      >
                        拉回现场
                      </WorksButton>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        ))}
      </div>
    </div>
  );
}
