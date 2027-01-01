/**
 * 作品多形态预设的展示主体（WorksStage 的子视图）。
 *
 * 每种形态的「默认交互」在这里：
 *  - bare-link：紧凑单行卡片（域名 + 路径 + 内聚操作组），绝不渲染大画布；
 *  - link：网址信息卡（域名徽章 / 安全标签 / 完整 URL / 复制 / 外跳 / 提意见），默认不嵌 iframe；
 *  - image：大幅画布（适配窗口 / 实际尺寸 100%），框选一处生成 rect 锚点，Esc 取消；
 *  - video：播放器 + 倍速 + 「按当前时刻提意见」（先暂停，再读 currentTime，夹在片长内保留两位小数）；
 *  - audio：播放器 + 「按当前时刻记意见」；
 *  - text：白纸阅读器（≥16px / 行高 1.7）+ 大纲 + 复制全文 + 选区批注；
 *  - office / pdf / spreadsheet / archive：各自诚实的默认阅读预设。
 */
import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import {
  SfAlertIcon,
  SfChatIcon,
  SfCheckIcon,
  SfClockIcon,
  SfCopyIcon,
  SfExternalLinkIcon,
  SfFileIcon,
  SfFolderIcon,
  SfImageIcon,
  SfInfoIcon,
  SfLinkIcon,
  SfRefreshIcon,
} from '../components/ui/icons.ts';
import { SfMediaLoading } from '../components/SfMediaLoading.tsx';
import { SfDialog } from '../components/ui/SfDialog.tsx';
import { WorksButton, ICON_PROPS, ICON_STYLE } from './worksUi.tsx';
import {
  formatBytes,
  formatClock,
  utf8ByteLength,
  type WorkArchivePresentation,
  type WorkAudioPresentation,
  type WorkBareLinkPresentation,
  type WorkImagePresentation,
  type WorkLinkPresentation,
  type WorkOfficePresentation,
  type WorkPdfPresentation,
  type WorkSpreadsheetPresentation,
  type WorkSpreadsheetSheet,
  type WorkTextPresentation,
  type WorkVideoPresentation,
} from './worksModel.ts';

export type ComposerSource = 'rect' | 'time' | 'selection' | 'link' | 'general';

export interface ComposerRequest {
  readonly title: string;
  readonly anchor: unknown;
  readonly summary: string;
  readonly quote?: string;
  readonly source: ComposerSource;
}

export type OpenComposer = (request: ComposerRequest) => void;

/** 只读查询剪贴板 API；不支持时抛错，由调用方展示「手动复制」提示。 */
export async function copyTextToClipboard(text: string): Promise<void> {
  const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    throw new Error('当前环境不支持自动复制');
  }
  await clipboard.writeText(text);
}

/**
 * 音视频时间点锚点：夹在 `[0, durationSeconds]` 内并保留两位小数。
 * 片尾绝不因进位超过真实时长；时长未知（null / 非正数）返回 null，调用方不生成时间锚点。
 */
export function timeAnchorSeconds(
  rawTime: number,
  durationSeconds: number | null | undefined,
): number | null {
  if (
    typeof durationSeconds !== 'number' ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return null;
  }
  const raw = Number.isFinite(rawTime) ? rawTime : 0;
  const clamped = Math.min(durationSeconds, Math.max(0, raw));
  const rounded = Math.round(clamped * 100) / 100;
  if (rounded > durationSeconds) return Math.floor(durationSeconds * 100) / 100;
  return Math.max(0, rounded);
}

/**
 * 图片框选锚点：起止端点先各自收敛到 `[0, 1]` 的 4 位小数格点，再算宽高，
 * 保证 `x + w <= 1`、`y + h <= 1` 且宽高大于 0（避开后端严格边界 400）。
 */
export function rectAnchorFromPoints(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
): { readonly kind: 'rect'; readonly x: number; readonly y: number; readonly w: number; readonly h: number } | null {
  const toUnits = (value: number): number => {
    const safe = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    return Math.round(safe * 10000);
  };
  const startX = Math.min(9999, toUnits(Math.min(x0, x1)));
  const endX = Math.min(10000, toUnits(Math.max(x0, x1)));
  const startY = Math.min(9999, toUnits(Math.min(y0, y1)));
  const endY = Math.min(10000, toUnits(Math.max(y0, y1)));
  const wUnits = Math.min(10000 - startX, Math.max(1, endX - startX));
  const hUnits = Math.min(10000 - startY, Math.max(1, endY - startY));
  const x = startX / 10000;
  const y = startY / 10000;
  const w = wUnits / 10000;
  const h = hUnits / 10000;
  if (!(w > 0) || !(h > 0)) return null;
  return { kind: 'rect', x, y, w, h };
}

function useClipboardFeedback(): {
  copied: boolean;
  failed: boolean;
  markCopied: () => void;
  markFailed: () => void;
  reset: () => void;
} {
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);
  return {
    copied,
    failed,
    markCopied: () => {
      setCopied(true);
      setFailed(false);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 2200);
    },
    markFailed: () => {
      setCopied(false);
      setFailed(true);
    },
    reset: () => {
      setCopied(false);
      setFailed(false);
    },
  };
}

function useManualCopyInput(failed: boolean): RefObject<HTMLInputElement | null> {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (!failed) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    try {
      input.select();
    } catch {
      /* 选区不可用不影响手动复制提示 */
    }
  }, [failed]);
  return inputRef;
}

/* ------------------------------------------------------------------------------------------ */
/* bare-link（纯链接）                                                                         */
/* ------------------------------------------------------------------------------------------ */

export function BareLinkBody(props: {
  readonly view: WorkBareLinkPresentation;
  readonly openComposer: OpenComposer;
}): ReactElement {
  const { view, openComposer } = props;
  const { copied, failed, markCopied, markFailed, reset } = useClipboardFeedback();
  const inputRef = useManualCopyInput(failed);

  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.url]);

  const handleCopy = async (): Promise<void> => {
    try {
      await copyTextToClipboard(view.url);
      markCopied();
    } catch {
      markFailed();
    }
  };

  return (
    <div className="sfw-stage-body">
      <div className="sfw-bare-card" data-testid="sfw-bare-card">
        <span className="sfw-bare-ico" aria-hidden="true">
          <SfLinkIcon size={20} style={ICON_STYLE} />
        </span>
        <div className="sfw-bare-text">
          <span className="sfw-bare-host" data-testid="sfw-bare-host">{view.host}</span>
          <span className="sfw-bare-path" title={view.url} data-testid="sfw-bare-path">{view.pathSummary}</span>
        </div>
        <div className="sfw-bare-actions" data-testid="sfw-bare-actions">
          <a
            className="sfw-btn sfw-btn-primary sfw-btn-sm"
            href={view.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="sfw-bare-open"
          >
            <SfExternalLinkIcon {...ICON_PROPS} />
            <span className="sfw-btn-label">打开</span>
          </a>
          <WorksButton
            variant="secondary"
            size="sm"
            icon={copied ? <SfCheckIcon {...ICON_PROPS} /> : <SfCopyIcon {...ICON_PROPS} />}
            onClick={() => void handleCopy()}
            testId="sfw-copy-link"
          >
            {copied ? '已复制' : '复制链接'}
          </WorksButton>
          <WorksButton
            variant="ghost"
            size="sm"
            icon={<SfChatIcon {...ICON_PROPS} />}
            onClick={() => openComposer({
              title: '对这个链接提意见',
              anchor: { kind: 'text', start: 0, end: utf8ByteLength(view.url), text: view.url },
              summary: `链接全文（${utf8ByteLength(view.url)} 字节）`,
              source: 'link',
            })}
            testId="sfw-annotate-link"
          >
            提意见
          </WorksButton>
        </div>
      </div>
      {copied ? (
        <span role="status" className="sfw-copy-ok" data-testid="sfw-copy-status">
          <SfCheckIcon {...ICON_PROPS} />
          已复制
        </span>
      ) : null}
      {failed ? (
        <div className="sfw-copy-fallback" data-testid="sfw-copy-fallback">
          <p role="alert">复制失败，请手动复制下面的链接</p>
          <input
            ref={inputRef}
            className="sfw-input"
            readOnly
            aria-label="手动复制链接"
            value={view.url}
            data-testid="sfw-copy-fallback-input"
          />
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* link（网址信息卡）                                                                          */
/* ------------------------------------------------------------------------------------------ */

export function LinkBody(props: {
  readonly view: WorkLinkPresentation;
  readonly openComposer: OpenComposer;
}): ReactElement {
  const { view, openComposer } = props;
  const { copied, failed, markCopied, markFailed, reset } = useClipboardFeedback();
  const inputRef = useManualCopyInput(failed);

  useEffect(() => {
    reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view.url]);

  const handleCopy = async (): Promise<void> => {
    try {
      await copyTextToClipboard(view.url);
      markCopied();
    } catch {
      markFailed();
    }
  };

  return (
    <div className="sfw-stage-body">
      <div className="sfw-link-card" data-testid="sfw-link-card">
        <div className="sfw-link-top">
          <span className="sfw-domain-badge" data-testid="sfw-link-host">
            <SfLinkIcon {...ICON_PROPS} />
            {view.host}
          </span>
          <span
            className={`sfw-security-tag ${view.secure ? 'is-https' : 'is-http'}`}
            data-testid="sfw-link-security"
          >
            {view.secure ? (
              <SfCheckIcon {...ICON_PROPS} />
            ) : (
              <SfAlertIcon {...ICON_PROPS} />
            )}
            {view.secure ? 'https 加密连接' : '非加密 http 连接'}
          </span>
        </div>
        <p className="sfw-link-url" data-testid="sfw-link-url">{view.url}</p>
        <dl className="sfw-link-meta">
          <div><dt>域名</dt><dd>{view.host}</dd></div>
          <div><dt>来源</dt><dd>{view.origin}</dd></div>
          <div><dt>协议</dt><dd>{view.protocol}</dd></div>
        </dl>
        <div className="sfw-link-actions" data-testid="sfw-link-actions">
          <a
            className="sfw-btn sfw-btn-primary"
            href={view.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="sfw-link-open"
          >
            <SfExternalLinkIcon {...ICON_PROPS} />
            <span className="sfw-btn-label">在浏览器打开</span>
          </a>
          <WorksButton
            variant="secondary"
            icon={copied ? <SfCheckIcon {...ICON_PROPS} /> : <SfCopyIcon {...ICON_PROPS} />}
            onClick={() => void handleCopy()}
            testId="sfw-copy-link"
          >
            {copied ? '已复制' : '复制链接'}
          </WorksButton>
          <WorksButton
            variant="secondary"
            icon={<SfChatIcon {...ICON_PROPS} />}
            onClick={() => openComposer({
              title: '针对这个网址提意见',
              anchor: { kind: 'text', start: 0, end: utf8ByteLength(view.url), text: view.url },
              summary: `网址全文（${utf8ByteLength(view.url)} 字节）`,
              source: 'link',
            })}
            testId="sfw-annotate-link"
          >
            针对这个网址提意见
          </WorksButton>
        </div>
      </div>
      {copied ? (
        <span role="status" className="sfw-copy-ok" data-testid="sfw-copy-status">
          <SfCheckIcon {...ICON_PROPS} />
          已复制
        </span>
      ) : null}
      {failed ? (
        <div className="sfw-copy-fallback" data-testid="sfw-copy-fallback">
          <p role="alert">复制失败，请手动复制下面的链接</p>
          <input
            ref={inputRef}
            className="sfw-input"
            readOnly
            aria-label="手动复制链接"
            value={view.url}
            data-testid="sfw-copy-fallback-input"
          />
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* image（大幅画布 + 框选提意见）                                                              */
/* ------------------------------------------------------------------------------------------ */

export function ImageBody(props: {
  readonly view: WorkImagePresentation;
  readonly openComposer: OpenComposer;
}): ReactElement {
  const { view, openComposer } = props;
  const [fit, setFit] = useState<'fit' | 'actual'>('fit');
  const [rectMode, setRectMode] = useState(false);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const [tip, setTip] = useState('');
  const [naturalWidth, setNaturalWidth] = useState<number | null>(view.width);
  const [imgLoaded, setImgLoaded] = useState(false);
  const [imgError, setImgError] = useState(false);
  const [imgRetryKey, setImgRetryKey] = useState(0);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    setFit('fit');
    setRectMode(false);
    setDrag(null);
    setTip('');
    setNaturalWidth(view.width);
    setImgLoaded(false);
    setImgError(false);
    setImgRetryKey(0);
  }, [view.url, view.width]);

  useEffect(() => {
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      setImgLoaded(true);
      setImgError(false);
      setNaturalWidth(el.naturalWidth);
    }
  }, [view.url, imgRetryKey]);

  useEffect(() => {
    if (!rectMode) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      setRectMode(false);
      setDrag(null);
      setTip('已取消框选');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [rectMode]);

  const pointOf = (event: { clientX: number; clientY: number }): { x: number; y: number } | null => {
    const rect = frameRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return null;
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const toggleRectMode = (): void => {
    const next = !rectMode;
    setRectMode(next);
    setDrag(null);
    setTip(next ? '在图片上按住鼠标拖拽框选，按 Esc 取消' : '');
  };

  const onMouseDown = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!rectMode) return;
    const point = pointOf(event);
    if (!point) return;
    event.preventDefault();
    setDrag({ x0: point.x, y0: point.y, x1: point.x, y1: point.y });
  };

  const onMouseMove = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!rectMode || !drag) return;
    const point = pointOf(event);
    if (!point) return;
    setDrag({ ...drag, x1: point.x, y1: point.y });
  };

  const onMouseUp = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (!rectMode || !drag) return;
    const point = pointOf(event) ?? { x: drag.x1, y: drag.y1 };
    setDrag(null);
    const anchor = rectAnchorFromPoints(drag.x0, drag.y0, point.x, point.y);
    if (!anchor || anchor.w < 0.02 || anchor.h < 0.02) {
      setTip('框选区域太小，请重新拖拽框选');
      return;
    }
    setRectMode(false);
    setTip('');
    openComposer({
      title: '框选区域提意见',
      anchor,
      summary: `框选区域（x ${anchor.x}，y ${anchor.y}，宽 ${anchor.w}，高 ${anchor.h}）`,
      source: 'rect',
    });
  };

  if (!view.url) {
    return (
      <div className="sfw-stage-body">
        <div className="sfw-missing" data-testid="sfw-image-missing">
          <SfAlertIcon {...ICON_PROPS} />
          当前版本没有提供图片地址，无法显示画面。
        </div>
      </div>
    );
  }

  const actualWidth = view.width ?? naturalWidth;
  const baseImgStyle: CSSProperties = fit === 'actual'
    ? { maxWidth: 'none', maxHeight: 'none', width: actualWidth ? `${actualWidth}px` : 'auto', height: 'auto' }
    : { width: 'auto', height: 'auto' };
  const imgStyle: CSSProperties = {
    ...baseImgStyle,
    opacity: imgLoaded && !imgError ? 1 : 0,
    transition: 'opacity 220ms ease',
  };
  const overlay = drag
    ? {
        left: `${Math.min(drag.x0, drag.x1) * 100}%`,
        top: `${Math.min(drag.y0, drag.y1) * 100}%`,
        width: `${Math.abs(drag.x1 - drag.x0) * 100}%`,
        height: `${Math.abs(drag.y1 - drag.y0) * 100}%`,
      }
    : null;

  return (
    <div className="sfw-stage-body">
      <div className="sfw-image-toolbar">
        <div className="sfw-seg-group" role="group" aria-label="图片显示尺寸">
          <button
            type="button"
            className="sfw-seg-btn"
            aria-pressed={fit === 'fit'}
            data-testid="sfw-image-fit-window"
            onClick={() => setFit('fit')}
          >
            适配窗口
          </button>
          <button
            type="button"
            className="sfw-seg-btn"
            aria-pressed={fit === 'actual'}
            data-testid="sfw-image-fit-actual"
            onClick={() => setFit('actual')}
          >
            实际尺寸 100%
          </button>
        </div>
        <WorksButton
          variant={rectMode ? 'primary' : 'secondary'}
          icon={<SfImageIcon {...ICON_PROPS} />}
          onClick={toggleRectMode}
          testId="sfw-image-rect-toggle"
        >
          {rectMode ? '退出框选' : '框选一处提意见'}
        </WorksButton>
        {view.width !== null && view.height !== null ? (
          <span className="sfw-meta-chip">{view.width}×{view.height}</span>
        ) : null}
        {view.format ? <span className="sfw-meta-chip">{view.format}</span> : null}
      </div>
      <div className="sfw-image-canvas" data-fit={fit} data-testid="sfw-image-canvas">
        <div
          ref={frameRef}
          className="sfw-image-frame"
          data-testid="sfw-image-frame"
          data-rect-mode={rectMode ? 'true' : 'false'}
          data-loading={!imgLoaded && !imgError ? 'true' : 'false'}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
        >
          <img
            key={`${view.url}#${imgRetryKey}`}
            ref={imgRef}
            className="sfw-image-img"
            data-testid="sfw-image"
            src={view.url}
            alt={view.title}
            draggable={false}
            style={imgStyle}
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth;
              if (width > 0) setNaturalWidth(width);
              setImgLoaded(true);
              setImgError(false);
            }}
            onError={() => {
              setImgLoaded(false);
              setImgError(true);
              setTip('图片没有加载出来，请检查原文件或稍后重试。');
            }}
          />
          {!imgLoaded && !imgError ? (
            <SfMediaLoading
              label="作品原片加载中…"
              loaded={false}
              testId="work-image-loading"
              className="sfw-image-media-loading"
            />
          ) : null}
          {imgError ? (
            <div
              className="sfw-image-error-box"
              role="alert"
              data-testid="work-image-error"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <span className="sfw-image-error-text">图片暂时未能加载</span>
              <WorksButton
                variant="secondary"
                size="sm"
                icon={<SfRefreshIcon {...ICON_PROPS} />}
                onClick={() => {
                  setImgError(false);
                  setImgLoaded(false);
                  setTip('');
                  setImgRetryKey((value) => value + 1);
                }}
                testId="work-image-retry"
              >
                重试
              </WorksButton>
            </div>
          ) : null}
          {overlay ? <span className="sfw-rect-overlay" data-testid="sfw-rect-overlay" style={overlay} /> : null}
        </div>
      </div>
      {tip ? (
        <p className="sfw-image-tip" role="status" data-testid="sfw-image-tip">{tip}</p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* video / audio（按当前时刻提意见）                                                           */
/* ------------------------------------------------------------------------------------------ */

export function VideoBody(props: {
  readonly view: WorkVideoPresentation;
  readonly openComposer: OpenComposer;
  readonly active?: boolean;
}): ReactElement {
  const { view, openComposer } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [rate, setRate] = useState(1);
  const [duration, setDuration] = useState<number | null>(view.durationSeconds);
  const [currentTime, setCurrentTime] = useState(0);
  const [videoReady, setVideoReady] = useState(false);

  useEffect(() => {
    setRate(1);
    setDuration(view.durationSeconds);
    setCurrentTime(0);
    setVideoReady(false);
  }, [view.url, view.durationSeconds]);

  useEffect(() => {
    if (props.active !== false) return;
    const video = videoRef.current;
    if (!video) return;
    try {
      video.pause();
    } catch {
      /* 测试环境 pause 可能未实现 */
    }
  }, [props.active]);

  const applyRate = (next: number): void => {
    setRate(next);
    const video = videoRef.current;
    if (!video) return;
    try {
      video.playbackRate = next;
    } catch {
      /* 某些测试环境不支持 playbackRate */
    }
  };

  const annotateAtCurrent = (): void => {
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
      } catch {
        /* 测试环境 pause 可能未实现 */
      }
    }
    const raw = video && Number.isFinite(video.currentTime) ? video.currentTime : currentTime;
    const seconds = timeAnchorSeconds(raw, duration ?? view.durationSeconds);
    if (seconds === null) return;
    const clock = formatClock(seconds) ?? '00:00';
    setCurrentTime(seconds);
    openComposer({
      title: `对 ${clock} 处的画面/节奏提意见`,
      anchor: { kind: 'time', seconds },
      summary: `时间点 ${clock}（第 ${seconds} 秒）`,
      source: 'time',
    });
  };

  const hasDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0;

  return (
    <div className="sfw-stage-body">
      {view.url ? (
        <div className="sfw-video-stage">
          <div className="sfw-video-box">
            <video
              ref={videoRef}
              className="sfw-video"
              data-testid="sfw-video"
              controls
              playsInline
              preload="metadata"
              src={view.url}
              onLoadedMetadata={(event) => {
                const value = event.currentTarget.duration;
                if (Number.isFinite(value) && value > 0) setDuration(value);
              }}
              onCanPlay={() => setVideoReady(true)}
              onLoadedData={() => setVideoReady(true)}
              onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
            />
            <SfMediaLoading
              label="视频准备中…"
              loaded={videoReady}
              testId="work-video-loading"
              className="sfw-video-media-loading"
            />
          </div>
        </div>
      ) : (
        <div className="sfw-missing" data-testid="sfw-video-missing">当前版本没有提供视频地址，无法播放。</div>
      )}
      <div className="sfw-media-bar">
        <span className="sfw-meta-chip" data-testid="sfw-video-duration">
          <SfClockIcon {...ICON_PROPS} />
          时长 {formatClock(duration) ?? '未知'}
        </span>
        <div className="sfw-speed-group" role="group" aria-label="播放倍速">
          {[1, 1.25, 1.5].map((value) => (
            <button
              key={value}
              type="button"
              className="sfw-chip-btn"
              data-active={rate === value ? 'true' : undefined}
              aria-pressed={rate === value}
              onClick={() => applyRate(value)}
            >
              {value}x
            </button>
          ))}
        </div>
        <WorksButton
          variant="primary"
          icon={<SfClockIcon {...ICON_PROPS} />}
          onClick={annotateAtCurrent}
          testId="sfw-video-annotate"
          disabled={!view.url || !hasDuration}
        >
          按当前时刻提意见
        </WorksButton>
        {!hasDuration ? (
          <span className="sfw-meta-muted" data-testid="sfw-video-noduration">
            这一版缺少时长信息，暂时无法按时间点提意见。
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function AudioBody(props: {
  readonly view: WorkAudioPresentation;
  readonly openComposer: OpenComposer;
  readonly active?: boolean;
}): ReactElement {
  const { view, openComposer } = props;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [duration, setDuration] = useState<number | null>(view.durationSeconds);
  const [currentTime, setCurrentTime] = useState(0);

  useEffect(() => {
    setDuration(view.durationSeconds);
    setCurrentTime(0);
  }, [view.url, view.durationSeconds]);

  useEffect(() => {
    if (props.active !== false) return;
    const audio = audioRef.current;
    if (!audio) return;
    try {
      audio.pause();
    } catch {
      /* 测试环境 pause 可能未实现 */
    }
  }, [props.active]);

  const annotateAtCurrent = (): void => {
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch {
        /* 测试环境 pause 可能未实现 */
      }
    }
    const raw = audio && Number.isFinite(audio.currentTime) ? audio.currentTime : currentTime;
    const seconds = timeAnchorSeconds(raw, duration ?? view.durationSeconds);
    if (seconds === null) return;
    const clock = formatClock(seconds) ?? '00:00';
    setCurrentTime(seconds);
    openComposer({
      title: `对 ${clock} 处的音频提意见`,
      anchor: { kind: 'time', seconds },
      summary: `时间点 ${clock}（第 ${seconds} 秒）`,
      source: 'time',
    });
  };

  const hasDuration =
    typeof duration === 'number' && Number.isFinite(duration) && duration > 0;

  return (
    <div className="sfw-stage-body">
      <div className="sfw-audio-stage">
        <span className="sfw-audio-title">
          <SfClockIcon {...ICON_PROPS} />
          音频作品
          <span className="sfw-meta-chip" data-testid="sfw-audio-duration">
            时长 {formatClock(duration) ?? '未知'}
          </span>
        </span>
        {view.url ? (
          <audio
            ref={audioRef}
            className="sfw-audio"
            data-testid="sfw-audio"
            controls
            preload="metadata"
            src={view.url}
            onLoadedMetadata={(event) => {
              const value = event.currentTarget.duration;
              if (Number.isFinite(value) && value > 0) setDuration(value);
            }}
            onTimeUpdate={(event) => setCurrentTime(event.currentTarget.currentTime)}
          />
        ) : (
          <div className="sfw-missing" data-testid="sfw-audio-missing">当前版本没有提供音频地址，无法播放。</div>
        )}
        <div className="sfw-row">
          <WorksButton
            variant="primary"
            icon={<SfClockIcon {...ICON_PROPS} />}
            onClick={annotateAtCurrent}
            testId="sfw-audio-annotate"
            disabled={!view.url || !hasDuration}
          >
            按当前时刻记意见
          </WorksButton>
          {!hasDuration ? (
            <span className="sfw-meta-muted" data-testid="sfw-audio-noduration">
              这一版缺少时长信息，暂时无法按时间点提意见。
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* text（阅读器 + 大纲 + 选区批注 + 复制全文）                                                  */
/* ------------------------------------------------------------------------------------------ */

interface TextSelection {
  readonly start: number;
  readonly end: number;
  readonly chars: number;
  readonly quote: string;
}

export function TextBody(props: {
  readonly view: WorkTextPresentation;
  readonly openComposer: OpenComposer;
}): ReactElement {
  const { view, openComposer } = props;
  const textRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [selection, setSelection] = useState<TextSelection | null>(null);
  const [hint, setHint] = useState('');
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [activeHeading, setActiveHeading] = useState<number | null>(null);

  useEffect(() => () => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
  }, []);

  useEffect(() => {
    setSelection(null);
    setHint('');
    setCopyState('idle');
    setActiveHeading(null);
  }, [view.text, view.title, view.downloadUrl]);

  const readSelection = (): TextSelection | null => {
    const root = textRef.current;
    if (!root || typeof window === 'undefined') return null;
    const selected = window.getSelection();
    if (!selected || selected.rangeCount === 0 || selected.isCollapsed) return null;
    const range = selected.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
    const raw = range.toString();
    if (!raw.trim()) return null;
    try {
      const prefix = document.createRange();
      prefix.selectNodeContents(root);
      prefix.setEnd(range.startContainer, range.startOffset);
      const startChar = prefix.toString().length;
      const endChar = Math.min(view.text.length, startChar + raw.length);
      const start = utf8ByteLength(view.text.slice(0, Math.min(startChar, view.text.length)));
      const end = utf8ByteLength(view.text.slice(0, endChar));
      return {
        start,
        end,
        chars: Array.from(raw).length,
        quote: Array.from(raw).length > 120 ? `${Array.from(raw).slice(0, 120).join('')}…` : raw,
      };
    } catch {
      return null;
    }
  };

  const syncSelection = (): void => {
    const next = readSelection();
    setSelection(next);
    if (next) setHint('');
  };

  const handleSelectionAnnotate = (): void => {
    const fresh = readSelection();
    const target = fresh ?? selection;
    if (!target) {
      setHint('请先用鼠标选中一段文字');
      return;
    }
    setSelection(target);
    setHint('');
    openComposer({
      title: `针对选中文本提意见（已选 ${target.chars} 字）`,
      anchor: { kind: 'text', start: target.start, end: target.end, quote: target.quote },
      summary: `选中 ${target.chars} 字（字节 ${target.start}–${target.end}）`,
      quote: target.quote,
      source: 'selection',
    });
  };

  const selectAllText = (): void => {
    const root = textRef.current;
    if (!root || typeof document === 'undefined' || typeof window === 'undefined') return;
    try {
      const range = document.createRange();
      range.selectNodeContents(root);
      const selected = window.getSelection();
      selected?.removeAllRanges();
      selected?.addRange(range);
    } catch {
      /* 选区不可用不影响手动复制提示 */
    }
  };

  const handleCopyAll = async (): Promise<void> => {
    setHint('');
    try {
      await copyTextToClipboard(view.text);
      setCopyState('copied');
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopyState('idle'), 2200);
    } catch {
      setCopyState('failed');
      selectAllText();
    }
  };

  const jumpToHeading = (title: string, index: number): void => {
    setActiveHeading(index);
    const root = textRef.current;
    const scroller = scrollerRef.current;
    if (!root || !scroller) return;
    const offset = view.text.indexOf(title);
    if (offset < 0) return;
    try {
      const node = root.firstChild;
      if (node && node.nodeType === 3) {
        const range = document.createRange();
        range.setStart(node, Math.min(offset, view.text.length));
        range.setEnd(node, Math.min(view.text.length, offset + title.length));
        const rect = range.getBoundingClientRect();
        const box = scroller.getBoundingClientRect();
        const top = Math.max(0, scroller.scrollTop + (rect.top - box.top) - 12);
        scroller.scrollTop = top;
      }
    } catch {
      /* 布局不可用时只切换大纲高亮 */
    }
  };

  const formatLabel =
    view.format === 'markdown' ? 'Markdown 阅读' : view.format === 'code' ? '代码阅读' : '文本阅读';

  return (
    <div className="sfw-stage-body">
      <div className="sfw-text-bar">
        <span className="sfw-meta-chip">{formatLabel}</span>
        <span className="sfw-meta-chip" data-testid="sfw-text-linecount">共 {view.lineCount} 行</span>
        <span className="sfw-meta-chip">{formatBytes(view.byteLength)}</span>
        {view.language ? <span className="sfw-meta-chip">{view.language}</span> : null}
      </div>
      {view.truncated ? (
        <div className="sfw-notice" role="note" data-testid="sfw-text-truncated">
          <SfAlertIcon {...ICON_PROPS} />
          <span>
            内容过长已截断预览
            {view.downloadUrl ? (
              <>
                {' · '}
                <a
                  className="sfw-inline-link"
                  href={view.downloadUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  下载全文
                  <SfExternalLinkIcon {...ICON_PROPS} />
                </a>
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      <div className={view.headings.length > 0 ? 'sfw-text-layout has-outline' : 'sfw-text-layout'}>
        {view.headings.length > 0 ? (
          <aside className="sfw-text-outline" data-testid="sfw-text-outline">
            <div className="sfw-text-outline-title">大纲</div>
            <nav aria-label="文本大纲">
              {view.headings.map((heading, index) => (
                <button
                  key={`${heading.title}-${index}`}
                  type="button"
                  className="sfw-outline-btn"
                  data-active={activeHeading === index ? 'true' : undefined}
                  data-testid="sfw-outline-item"
                  style={{ paddingLeft: `${8 + Math.max(0, Math.min(3, heading.depth - 1)) * 8}px` }}
                  onClick={() => jumpToHeading(heading.title, index)}
                >
                  {heading.title}
                </button>
              ))}
            </nav>
          </aside>
        ) : null}
        <div className="sfw-text-main">
          <div ref={scrollerRef} className="sfw-text-scroll" data-testid="sfw-text-scroll">
            <div
              ref={textRef}
              className="sfw-text-paper"
              data-testid="sfw-text-body"
              tabIndex={0}
              onMouseUp={syncSelection}
              onKeyUp={syncSelection}
            >
              {view.text || '（这一版没有正文内容）'}
            </div>
          </div>
          <div className="sfw-text-actions">
            <WorksButton
              variant="secondary"
              icon={
                copyState === 'copied' ? (
                  <SfCheckIcon {...ICON_PROPS} />
                ) : copyState === 'failed' ? (
                  <SfAlertIcon {...ICON_PROPS} />
                ) : (
                  <SfCopyIcon {...ICON_PROPS} />
                )
              }
              onClick={() => void handleCopyAll()}
              testId="sfw-copy-all"
            >
              {copyState === 'copied' ? '已复制' : copyState === 'failed' ? '请手动复制' : '复制全文'}
            </WorksButton>
            <WorksButton
              variant={selection ? 'primary' : 'secondary'}
              icon={<SfChatIcon {...ICON_PROPS} />}
              onClick={handleSelectionAnnotate}
              testId="sfw-text-annotate-selection"
            >
              针对选中文本提意见
            </WorksButton>
            {selection ? (
              <span className="sfw-meta-chip" data-testid="sfw-selection-count">
                已选中 {selection.chars} 字
              </span>
            ) : (
              <span className="sfw-meta-muted" data-testid="sfw-selection-empty">未选中文字</span>
            )}
          </div>
          {copyState === 'copied' ? (
            <span role="status" className="sfw-copy-ok" data-testid="sfw-copy-status">
              <SfCheckIcon {...ICON_PROPS} />
              已复制全文
            </span>
          ) : null}
          {copyState === 'failed' ? (
            <p className="sfw-text-hint" role="alert" data-testid="sfw-copy-status">
              复制失败，已选中全文，请手动复制
            </p>
          ) : null}
          {hint ? (
            <p className="sfw-text-hint" role="status" data-testid="sfw-text-hint">{hint}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* office                                                                                      */
/* ------------------------------------------------------------------------------------------ */

export function OfficeBody(props: { readonly view: WorkOfficePresentation }): ReactElement {
  const { view } = props;
  return (
    <div className="sfw-stage-body">
      <div className="sfw-notice" role="note" data-testid="sfw-office-note">
        <SfInfoIcon {...ICON_PROPS} />
        <span>{view.note}</span>
      </div>
      {view.truncated ? (
        <div className="sfw-notice" role="note" data-testid="sfw-office-truncated">
          <SfAlertIcon {...ICON_PROPS} />
          <span>内容过长已截断预览</span>
        </div>
      ) : null}
      {view.paragraphs.length > 0 ? (
        <div className="sfw-office-paper" data-testid="sfw-office-body">
          {view.paragraphs.map((paragraph, index) => (
            <p key={index} className="sfw-office-p">{paragraph}</p>
          ))}
        </div>
      ) : (
        <div className="sfw-missing">这一版文档没有可显示的正文段落。</div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* pdf                                                                                         */
/* ------------------------------------------------------------------------------------------ */

export function PdfBody(props: { readonly view: WorkPdfPresentation }): ReactElement {
  const { view } = props;
  const [previewOpen, setPreviewOpen] = useState(false);
  useEffect(() => {
    setPreviewOpen(false);
  }, [view.url]);
  const pages = view.pageCount !== null ? `共 ${view.pageCount} 页` : '页数未知';
  const canPreview = Boolean(view.url && view.sameOrigin);
  return (
    <div className="sfw-stage-body">
      <div className="sfw-pdf-card">
        <div className="sfw-pdf-head">
          <span className="sfw-pdf-ico">
            <SfFileIcon size={24} style={ICON_STYLE} />
          </span>
          <div className="sfw-pdf-title-wrap">
            <span className="sfw-pdf-title" data-testid="sfw-pdf-title">{view.docTitle || view.title}</span>
            <span className="sfw-pdf-sub" data-testid="sfw-pdf-pages">
              {pages}
            </span>
          </div>
        </div>
        <div className="sfw-pdf-actions">
          {view.url ? (
            <a
              className="sfw-btn sfw-btn-primary"
              href={view.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="sfw-pdf-open"
            >
              <SfExternalLinkIcon {...ICON_PROPS} />
              <span className="sfw-btn-label">在新窗口打开 PDF</span>
            </a>
          ) : null}
          {canPreview ? (
            <WorksButton
              variant="secondary"
              icon={<SfFileIcon {...ICON_PROPS} />}
              onClick={() => setPreviewOpen((value) => !value)}
              testId="sfw-pdf-toggle"
            >
              {previewOpen ? '关闭预览' : '预览 PDF'}
            </WorksButton>
          ) : null}
        </div>
        {!view.url ? (
          <div className="sfw-missing" data-testid="sfw-pdf-missing">
            当前版本没有 PDF 文件地址，无法预览。
          </div>
        ) : null}
        {view.url && !view.sameOrigin ? (
          <p className="sfw-meta-muted" data-testid="sfw-pdf-external-note">
            外部地址不内嵌预览，请在新窗口打开。
          </p>
        ) : null}
      </div>
      {previewOpen && view.url && view.sameOrigin ? (
        <SfDialog
          open
          modal={false}
          layoutKind="workspace"
          width={1060}
          panelStyle={{ height: 'min(780px, 82vh)' }}
          title={view.docTitle || view.title || 'PDF 预览'}
          subtitle={pages}
          onClose={() => setPreviewOpen(false)}
          className="sfw-dialog-scope"
          panelClassName="sfw-pdf-dialog"
          data-testid="sfw-pdf-dialog"
          actions={
            <a
              className="sfw-btn sfw-btn-secondary sfw-btn-sm"
              href={view.url}
              target="_blank"
              rel="noopener noreferrer"
            >
              <SfExternalLinkIcon {...ICON_PROPS} />
              <span className="sfw-btn-label">新窗口打开</span>
            </a>
          }
        >
          <iframe
            className="sfw-pdf-frame"
            title="PDF 预览"
            src={view.url}
            data-testid="sfw-pdf-frame"
          />
        </SfDialog>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* spreadsheet                                                                                 */
/* ------------------------------------------------------------------------------------------ */

function colToNumber(ref: string): number {
  const letters = ref.match(/[A-Z]+/)?.[0] ?? '';
  let value = 0;
  for (const char of letters) value = value * 26 + (char.charCodeAt(0) - 64);
  return value;
}

function colName(n: number): string {
  let value = n;
  let out = '';
  while (value > 0) {
    const rest = (value - 1) % 26;
    out = String.fromCharCode(65 + rest) + out;
    value = Math.floor((value - 1) / 26);
  }
  return out;
}

function SheetTable(props: { readonly sheet: WorkSpreadsheetSheet }): ReactElement {
  const { sheet } = props;
  const maxCol = Math.min(50, Math.max(0, ...sheet.cells.map((cell) => colToNumber(cell.ref))));
  const maxRow = Math.min(200, Math.max(0, ...sheet.cells.map((cell) => Number(cell.ref.match(/\d+/)?.[0] ?? 0))));
  if (maxCol === 0 || maxRow === 0) {
    return <div className="sfw-missing" data-testid="sfw-sheet-empty">这个工作表没有单元格内容。</div>;
  }
  const map = new Map(sheet.cells.map((cell) => [cell.ref, cell.value]));
  const rows: ReactElement[] = [];
  for (let r = 1; r <= maxRow; r += 1) {
    const cells: ReactElement[] = [];
    for (let c = 1; c <= maxCol; c += 1) {
      const ref = `${colName(c)}${r}`;
      cells.push(<td key={ref}>{String(map.get(ref) ?? '')}</td>);
    }
    rows.push(<tr key={r}><th>{r}</th>{cells}</tr>);
  }
  return (
    <table className="sfw-sheet-table" data-testid="sfw-sheet-table">
      <thead>
        <tr>
          <th>行</th>
          {Array.from({ length: maxCol }, (_, index) => (
            <th key={index}>{colName(index + 1)}</th>
          ))}
        </tr>
      </thead>
      <tbody>{rows}</tbody>
    </table>
  );
}

export function SpreadsheetBody(props: { readonly view: WorkSpreadsheetPresentation }): ReactElement {
  const { view } = props;
  const [active, setActive] = useState(0);
  const sheetKey = view.sheets.map((sheet) => sheet.name).join('\u0000');
  useEffect(() => {
    setActive(0);
  }, [sheetKey]);
  const sheets = view.sheets;
  if (sheets.length === 0) {
    return (
      <div className="sfw-stage-body">
        <div className="sfw-missing" data-testid="sfw-sheet-empty">这份表格没有可显示的工作表。</div>
      </div>
    );
  }
  const current = sheets[Math.max(0, Math.min(active, sheets.length - 1))]!;
  return (
    <div className="sfw-stage-body">
      <div className="sfw-sheet-tabs" role="tablist" aria-label="工作表">
        {sheets.map((sheet, index) => (
          <button
            key={`${sheet.name}-${index}`}
            type="button"
            role="tab"
            aria-selected={index === active}
            className="sfw-chip-btn"
            data-testid="sfw-sheet-tab"
            onClick={() => setActive(index)}
          >
            {sheet.name}
          </button>
        ))}
      </div>
      <div className="sfw-sheet-wrap" role="tabpanel" aria-label={current.name} data-testid="sfw-sheet-panel">
        <SheetTable sheet={current} />
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------ */
/* archive                                                                                     */
/* ------------------------------------------------------------------------------------------ */

interface ArchiveNode {
  readonly name: string;
  readonly size: number | null;
  readonly children: ArchiveNode[];
}

function normalizeTree(nodes: readonly unknown[]): ArchiveNode[] {
  const out: ArchiveNode[] = [];
  nodes.forEach((node, index) => {
    if (!node || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    const name = typeof record.name === 'string' && record.name.trim()
      ? record.name
      : `条目 ${index + 1}`;
    const size = typeof record.size === 'number' && Number.isFinite(record.size) ? record.size : null;
    const children = Array.isArray(record.children) ? normalizeTree(record.children) : [];
    out.push({ name, size, children });
  });
  return out;
}

function ArchiveTree(props: { readonly nodes: readonly ArchiveNode[] }): ReactElement {
  return (
    <ul className="sfw-tree-list" role="list">
      {props.nodes.map((node, index) => (
        <li key={`${node.name}-${index}`}>
          <div className="sfw-tree-item">
            {node.children.length > 0 ? (
              <SfFolderIcon {...ICON_PROPS} />
            ) : (
              <SfFileIcon {...ICON_PROPS} />
            )}
            <span>{node.name}</span>
            {node.size !== null ? (
              <span className="sfw-tree-size">（{formatBytes(node.size)}）</span>
            ) : null}
          </div>
          {node.children.length > 0 ? <ArchiveTree nodes={node.children} /> : null}
        </li>
      ))}
    </ul>
  );
}

export function ArchiveBody(props: { readonly view: WorkArchivePresentation }): ReactElement {
  const { view } = props;
  const nodes = normalizeTree(view.tree);
  return (
    <div className="sfw-stage-body">
      <div className="sfw-archive-card">
        <div className="sfw-archive-head">
          <span className="sfw-meta-chip" data-testid="sfw-archive-count">
            <SfFolderIcon {...ICON_PROPS} />
            共 {view.entryCount} 个条目
          </span>
          <span className="sfw-meta-muted" data-testid="sfw-archive-note">
            压缩包仅展示目录，不直接解压预览
          </span>
        </div>
        {nodes.length > 0 ? (
          <div className="sfw-tree" data-testid="sfw-archive-tree">
            <ArchiveTree nodes={nodes} />
          </div>
        ) : (
          <div className="sfw-missing">压缩包目录为空，或没有提供目录结构。</div>
        )}
      </div>
    </div>
  );
}
