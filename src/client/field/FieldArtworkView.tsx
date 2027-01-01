/**
 * FieldArtworkView — real preview surface for the selected version on the review stage.
 *
 * Uses the backend `W3ArtifactView.preview` (kind/url/text/notice/paragraphs/…) when it
 * loaded, and gracefully falls back to the N1 version row (text body / registered local
 * media path / web link) when the artifact view is unavailable — always showing the real
 * backend `notice` for non-native previews instead of inventing a preview.
 */
import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactElement,
} from "react";
import { artifactStreamUrl } from "../stage-n1/project-follow/w3-client.ts";
import type { N1OutcomeVersion, W3ArtifactView, W3PreviewPayload } from "./types.ts";
import { SfMediaLoading } from "../components/SfMediaLoading.tsx";
import {
  SfAlertIcon,
  SfClockIcon,
  SfExternalLinkIcon,
  SfFileIcon,
  SfLinkIcon,
  SfPlayIcon,
  SfRefreshIcon,
} from "../components/ui/icons.ts";
import { SfButton, usePrefersReducedMotion } from "../components/ui/index.ts";

export interface ArtworkRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface FieldArtworkViewProps {
  readonly projectId: string;
  readonly version: N1OutcomeVersion;
  readonly view: W3ArtifactView | null;
  readonly loading: boolean;
  readonly error: string | null;
  readonly isActive: boolean;
  readonly onRetry: () => void;
  /** Reports the real current playback time of video/audio (used for time anchors). */
  readonly onTime?: (seconds: number, duration: number | null) => void;
  /** Image box selection in normalized coordinates (0..1). */
  readonly onSelectRect?: (rect: ArtworkRect | null) => void;
  readonly selectedRect?: ArtworkRect | null;
}

function safeHttpUrl(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!/^https?:\/\//i.test(value)) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return value;
  } catch {
    // fall through
  }
  return null;
}

function formatBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} 字节`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImageKind(kind: string | undefined): boolean {
  return kind === "image";
}

export function FieldArtworkView(props: FieldArtworkViewProps): ReactElement {
  const { version, view, loading, error, isActive } = props;
  const preview: W3PreviewPayload | null = view ? view.preview : null;
  const resolvedKind: string = preview?.kind ?? (version.kind === "file" ? "fallback" : version.kind);
  const streamUrl = artifactStreamUrl(version.id);
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null);
  const [mediaLoaded, setMediaLoaded] = useState<boolean>(false);
  const [mediaFailed, setMediaFailed] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ x0: number; y0: number; x1: number; y1: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const reducedMotion = usePrefersReducedMotion();
  // M-06: when the selected image version switches, the previously loaded picture stays underneath
  // while the next one fades in (220–260ms) instead of flashing back to the loading skeleton.
  const [loadedImageSrc, setLoadedImageSrc] = useState<string | null>(null);
  const [outgoingSrc, setOutgoingSrc] = useState<string | null>(null);
  const loadedSrcRef = useRef<string | null>(null);
  const fadeTimerRef = useRef<number | null>(null);
  const imageSrc: string | null = resolvedKind === "image" ? preview?.url ?? streamUrl : null;
  const imageLoaded = imageSrc !== null && loadedImageSrc === imageSrc;

  // Pause media whenever the page becomes inactive (kept mounted so drafts never drop).
  useEffect(() => {
    if (!isActive) {
      try {
        mediaRef.current?.pause();
      } catch {
        // jsdom media methods are not implemented; pausing is best-effort
      }
    }
  }, [isActive]);

  useEffect(() => {
    setMediaLoaded(false);
    setMediaFailed(null);
    setDrag(null);
  }, [version.id, view?.deliveryId]);

  // Cross-fade bookkeeping follows the actual image src (preview URL or stream URL).
  useEffect(() => {
    if (!imageSrc) return;
    setImageFailed(null);
    const previous = loadedSrcRef.current;
    if (previous && previous !== imageSrc) {
      setOutgoingSrc(previous);
      if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current);
      // Safety net: drop the underlay even if the next picture never finishes loading.
      fadeTimerRef.current = window.setTimeout(() => {
        setOutgoingSrc(null);
        fadeTimerRef.current = null;
      }, 600);
    } else if (!previous) {
      setOutgoingSrc(null);
    }
    setLoadedImageSrc((cur) => (cur === imageSrc ? cur : null));
  }, [imageSrc]);

  useEffect(
    () => () => {
      if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current);
    },
    [],
  );

  const notice = preview?.notice ?? null;

  // ── Loading skeleton: only before a view exists; the N1 fallback is rendered after error.
  if (loading && !view && !error) {
    return (
      <div className="sf-field-art-center" data-testid="field-artwork-loading">
        <SfMediaLoading loaded={false} label="正在准备这一版的预览…" />
      </div>
    );
  }

  const errorBanner = error ? (
    <div className="sf-field-art-notice" role="alert">
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span>预览详情没有读取成功：{error}</span>
        {view ? null : <span>下面按这一版的原始交付信息展示。</span>}
        <span>
          <SfButton size="sm" variant="secondary" icon={<SfRefreshIcon size={15} />} onClick={props.onRetry}>
            重新读取预览
          </SfButton>
        </span>
      </div>
    </div>
  ) : null;

  const noticeBanner = notice ? (
    <div className="sf-field-art-notice" role="status">
      <SfAlertIcon size={16} />
      <span>{notice}</span>
    </div>
  ) : null;

  // ── Image ────────────────────────────────────────────────────────────────
  if (isImageKind(resolvedKind)) {
    const src = imageSrc ?? streamUrl;
    const crossfade = outgoingSrc !== null && outgoingSrc !== src && !reducedMotion;
    const finishDrag = (): void => {
      if (!drag) return;
      const x = Math.max(0, Math.min(drag.x0, drag.x1));
      const y = Math.max(0, Math.min(drag.y0, drag.y1));
      const w = Math.min(1 - x, Math.abs(drag.x1 - drag.x0));
      const h = Math.min(1 - y, Math.abs(drag.y1 - drag.y0));
      setDrag(null);
      if (w >= 0.01 && h >= 0.01) {
        props.onSelectRect?.({ x, y, w, h });
      }
    };
    const posFromEvent = (event: ReactPointerEvent<HTMLDivElement>): { x: number; y: number } | null => {
      const rect = wrapRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
        y: Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height)),
      };
    };
    const sel = drag
      ? {
          x: Math.min(drag.x0, drag.x1),
          y: Math.min(drag.y0, drag.y1),
          w: Math.abs(drag.x1 - drag.x0),
          h: Math.abs(drag.y1 - drag.y0),
        }
      : props.selectedRect ?? null;
    return (
      <div className="sf-field-art-center" data-preview-kind="image">
        {errorBanner}
        {!imageLoaded && !imageFailed ? (
          <SfMediaLoading loaded={false} label="画面加载中…" aspectRatio="16 / 9" />
        ) : null}
        {imageFailed ? (
          <div className="sf-field-art-notice" role="alert">
            <span>{imageFailed}</span>
            <SfButton
              size="sm"
              variant="secondary"
              icon={<SfRefreshIcon size={15} />}
              onClick={() => {
                setImageFailed(null);
                setLoadedImageSrc(null);
                setOutgoingSrc(null);
                props.onRetry();
              }}
            >
              再试一次
            </SfButton>
          </div>
        ) : null}
        <div
          ref={wrapRef}
          className="sf-field-art-imgwrap"
          onPointerDown={(event) => {
            const pos = posFromEvent(event);
            if (!pos) return;
            try {
              event.currentTarget.setPointerCapture(event.pointerId);
            } catch {
              // pointer capture is optional
            }
            setDrag({ x0: pos.x, y0: pos.y, x1: pos.x, y1: pos.y });
          }}
          onPointerMove={(event) => {
            if (!drag) return;
            const pos = posFromEvent(event);
            if (!pos) return;
            setDrag((prev) => (prev ? { ...prev, x1: pos.x, y1: pos.y } : prev));
          }}
          onPointerUp={finishDrag}
          onPointerCancel={() => setDrag(null)}
        >
          {outgoingSrc !== null && outgoingSrc !== src && !imageLoaded ? (
            <img
              className="sf-field-art-img"
              src={outgoingSrc}
              alt=""
              aria-hidden="true"
              draggable={false}
            />
          ) : null}
          {crossfade && imageLoaded ? (
            <img
              className="sf-field-art-img sf-field-art-img-prev"
              src={outgoingSrc as string}
              alt=""
              aria-hidden="true"
              draggable={false}
            />
          ) : null}
          <img
            className={`sf-field-art-img${crossfade && imageLoaded ? " sf-field-art-img-in" : ""}`}
            src={src}
            alt={version.title || "这一版的作品画面"}
            draggable={false}
            style={{ display: imageLoaded ? "block" : "none" }}
            onLoad={() => {
              loadedSrcRef.current = src;
              setImageFailed(null);
              setLoadedImageSrc(src);
              if (crossfade) {
                if (fadeTimerRef.current !== null) window.clearTimeout(fadeTimerRef.current);
                fadeTimerRef.current = window.setTimeout(() => {
                  setOutgoingSrc(null);
                  fadeTimerRef.current = null;
                }, 260);
              } else {
                setOutgoingSrc(null);
              }
            }}
            onError={() => {
              setImageFailed("画面没有加载成功，可能是文件暂时不可用或还没有生成快照。");
              setLoadedImageSrc(null);
              setOutgoingSrc(null);
            }}
          />
          {sel && imageLoaded ? (
            <span
              className="sf-field-selbox"
              style={{ left: `${sel.x * 100}%`, top: `${sel.y * 100}%`, width: `${sel.w * 100}%`, height: `${sel.h * 100}%` }}
            >
              <span className="sf-field-selbox-tag">批注位置</span>
            </span>
          ) : null}
        </div>
        {noticeBanner}
        {props.onSelectRect ? (
          <div className="sf-field-art-notice" style={{ background: "transparent", border: "0", padding: 0, color: "var(--fld-ink-3)" }}>
            <span>在画面上按住拖动可框选批注位置；不框选则批注整幅画面。</span>
            {props.selectedRect ? (
              <button type="button" className="sf-field-ghostbtn" onClick={() => props.onSelectRect?.(null)}>
                清除框选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  // ── Video ────────────────────────────────────────────────────────────────
  if (resolvedKind === "video") {
    const src = preview?.url ?? streamUrl;
    const duration = preview?.durationSeconds ?? null;
    return (
      <div className="sf-field-art-center" data-preview-kind="video">
        {errorBanner}
        {mediaFailed ? (
          <div className="sf-field-art-notice" role="alert">
            <span>{mediaFailed}</span>
          </div>
        ) : null}
        <video
          key={src}
          ref={(node) => {
            mediaRef.current = node;
          }}
          className="sf-field-art-video"
          src={src}
          controls
          preload="metadata"
          playsInline
          onLoadedMetadata={(event) => {
            setMediaLoaded(true);
            props.onTime?.(event.currentTarget.currentTime || 0, Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : duration);
          }}
          onTimeUpdate={(event) => {
            const el = event.currentTarget;
            props.onTime?.(el.currentTime, Number.isFinite(el.duration) ? el.duration : duration);
          }}
          onError={() => setMediaFailed("这段视频没有加载成功，可能是文件暂时不可用或还没有生成快照。")}
        />
        {!mediaLoaded && !mediaFailed ? <SfMediaLoading loaded={false} label="视频准备中…" /> : null}
        {noticeBanner}
        {preview?.width && preview?.height ? (
          <div className="sf-field-art-meta">
            <span>
              画面尺寸 <strong>{preview.width}×{preview.height}</strong>
            </span>
            {duration ? (
              <span>
                时长 <strong>{Math.round(duration)} 秒</strong>
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  }

  // ── Audio ────────────────────────────────────────────────────────────────
  if (resolvedKind === "audio") {
    const src = preview?.url ?? streamUrl;
    const duration = preview?.durationSeconds ?? null;
    return (
      <div className="sf-field-art-center" data-preview-kind="audio">
        {errorBanner}
        <div className="sf-field-art-audio">
          <span className="sf-field-audio-badge" aria-hidden="true">
            <SfPlayIcon size={22} />
          </span>
          <div className="sf-field-art-card-title" style={{ textAlign: "center" }}>
            {version.title || view?.title || "音频版本"}
          </div>
          <audio
            key={src}
            ref={(node) => {
              mediaRef.current = node;
            }}
            src={src}
            controls
            preload="metadata"
            onLoadedMetadata={(event) => {
              props.onTime?.(event.currentTarget.currentTime || 0, Number.isFinite(event.currentTarget.duration) ? event.currentTarget.duration : duration);
            }}
            onTimeUpdate={(event) => {
              const el = event.currentTarget;
              props.onTime?.(el.currentTime, Number.isFinite(el.duration) ? el.duration : duration);
            }}
          />
          {noticeBanner}
        </div>
      </div>
    );
  }

  // ── Text ─────────────────────────────────────────────────────────────────
  if (resolvedKind === "text") {
    const body = preview?.text ?? version.uri ?? "";
    return (
      <div className="sf-field-art-center" data-preview-kind="text" style={{ width: "100%", alignItems: "stretch" }}>
        {errorBanner}
        <pre className="sf-field-art-text" tabIndex={0} aria-label="这一版的文稿正文">
          {body || "这一版没有可显示的正文。"}
        </pre>
        {preview?.truncated ? (
          <div className="sf-field-art-notice" role="status">
            <span>文稿较长，当前只显示前面一部分（共 {preview.lineCount ?? "多"} 行）。</span>
          </div>
        ) : null}
        {noticeBanner}
      </div>
    );
  }

  // ── Link ─────────────────────────────────────────────────────────────────
  if (resolvedKind === "link") {
    const href = safeHttpUrl(preview?.url) ?? safeHttpUrl(version.uri);
    const shown = href ?? preview?.url ?? version.uri ?? "";
    return (
      <div className="sf-field-art-center" data-preview-kind="link">
        {errorBanner}
        <div className="sf-field-art-card">
          <span className="sf-field-art-card-icon" aria-hidden="true">
            <SfLinkIcon size={22} />
          </span>
          <div className="sf-field-art-card-body">
            <span className="sf-field-art-card-title">{version.title || preview?.title || "外部链接"}</span>
            <span className="sf-field-art-card-sub">{preview?.host ?? (shown || "地址未记录")}</span>
            {href ? (
              <a className="sf-field-art-link" href={href} target="_blank" rel="noopener noreferrer">
                在新窗口打开链接 <SfExternalLinkIcon size={15} />
              </a>
            ) : (
              <span className="sf-field-art-card-sub">这个地址不是可直接打开的网址，已按纯文本保留。</span>
            )}
          </div>
        </div>
        {noticeBanner}
      </div>
    );
  }

  // ── PDF / Office / Spreadsheet / Archive / Fallback / None ───────────────
  const fileTitle = version.title || view?.title || version.id;
  const metaLine = (
    <div className="sf-field-art-meta">
      {preview?.fileName ? (
        <span>
          文件 <strong>{preview.fileName}</strong>
        </span>
      ) : null}
      {preview?.format ? (
        <span>
          格式 <strong>{preview.format}</strong>
        </span>
      ) : null}
      {preview?.sizeBytes !== undefined ? (
        <span>
          大小 <strong>{formatBytes(preview.sizeBytes)}</strong>
        </span>
      ) : null}
      {preview?.pageCount ? (
        <span>
          页数 <strong>{preview.pageCount}</strong>
        </span>
      ) : null}
      {preview?.entryCount !== undefined ? (
        <span>
          条目 <strong>{preview.entryCount}</strong>
        </span>
      ) : null}
      <span>
        标识 <strong>{version.id}</strong>
      </span>
    </div>
  );

  let special: ReactElement | null = null;
  if (resolvedKind === "office" && preview?.paragraphs && preview.paragraphs.length > 0) {
    special = (
      <div className="sf-field-art-paras" aria-label="文稿段落预览">
        {preview.paragraphs.map((para, index) => (
          <p key={index} className="sf-field-art-para">
            {para}
          </p>
        ))}
      </div>
    );
  } else if (resolvedKind === "spreadsheet" && preview?.sheets && preview.sheets.length > 0) {
    special = (
      <div className="sf-field-art-paras" aria-label="表格预览">
        {preview.sheets.map((sheet) => (
          <div key={sheet.name} className="sf-field-soft-card">
            <span className="sf-field-panel-label">工作表：{sheet.name}</span>
            <span className="sf-field-muted">共 {sheet.cells.length} 个单元格</span>
          </div>
        ))}
      </div>
    );
  }

  const downloadUrl = preview?.url && (safeHttpUrl(preview.url) || preview.url.startsWith("/")) ? preview.url : null;

  return (
    <div className="sf-field-art-center" data-preview-kind={resolvedKind} style={{ width: "100%", alignItems: "stretch" }}>
      {errorBanner}
      <div className="sf-field-art-card" style={{ alignSelf: "center", width: "100%", maxWidth: 560 }}>
        <span className="sf-field-art-card-icon" aria-hidden="true">
          {resolvedKind === "pdf" || resolvedKind === "office" || resolvedKind === "spreadsheet" || resolvedKind === "archive"
            ? <SfFileIcon size={22} />
            : <SfAlertIcon size={22} />}
        </span>
        <div className="sf-field-art-card-body">
          <span className="sf-field-art-card-title">{fileTitle}</span>
          <span className="sf-field-art-card-sub">
            {resolvedKind === "pdf"
              ? "PDF 文档"
              : resolvedKind === "office"
                ? "办公文档"
                : resolvedKind === "spreadsheet"
                  ? "表格"
                  : resolvedKind === "archive"
                    ? "压缩包"
                    : resolvedKind === "none"
                      ? "暂无可预览内容"
                      : "文件"}
          </span>
          {metaLine}
          {downloadUrl ? (
            <a className="sf-field-art-link" href={downloadUrl} target="_blank" rel="noopener noreferrer">
              在新窗口打开原文件 <SfExternalLinkIcon size={15} />
            </a>
          ) : null}
        </div>
      </div>
      {special}
      {resolvedKind === "none" && !notice ? (
        <div className="sf-field-art-notice" role="status">
          <SfClockIcon size={16} />
          <span>这一版暂时没有可预览的内容，后端没有返回预览数据。</span>
        </div>
      ) : null}
      {resolvedKind === "fallback" && !notice ? (
        <div className="sf-field-art-notice" role="status">
          <SfAlertIcon size={16} />
          <span>这一版暂时没有内置预览，可以在右侧「伙伴的来话」里看交付说明，或者让伙伴换一种格式再交一版。</span>
        </div>
      ) : null}
      {noticeBanner}
      {resolvedKind === "fallback" && !view && version.kind === "file" ? (
        <div className="sf-field-art-notice" role="status" style={{ background: "transparent", border: "0", padding: 0, color: "var(--fld-ink-3)" }}>
          <SfFileIcon size={16} />
          <span>本地文件：{version.uri || "未记录路径"}</span>
        </div>
      ) : null}
    </div>
  );
}
