/**
 * `<DeliveryReader>` 宽审片视图与紧凑右栏审片视图（8+2 预览器与审片批注、版本对比采纳核对）。
 * - 宽 Modal 或内嵌面板均可渲染；`density="compact"` 适配 380px 右栏（同样能播、看批注、通过/退回）。
 * - 批注与播放进度支持受控共享（`annotations` + `onAnnotationsChange`、`currentSec` + `onTimeChange`），
 *   因此在浮窗 / 内嵌降级宽 Modal 与侧栏之间切换时批注与进度不丢。
 * - 所有写接口均真实 fetch，返回后立即局部合并状态，无 SWR 缓存陈旧延迟。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { SfSurfaceScope } from "../platform/surface-scope.tsx";
import { formatTimecode } from "../delivery-logic/format.ts";
import {
  applyVerdictToCompare,
  kindLabel,
  mergeAnnotation,
  statusLabel,
  withUpdatedVersion,
} from "../delivery-logic/state.ts";
import { createDeliveryApi } from "./api.ts";
import { AnnotationList } from "./AnnotationList.tsx";
import { DecisionControls } from "./DecisionControls.tsx";
import { ImageAnnotator, type ImageCreateAnnotationInput } from "./ImageAnnotator.tsx";
import { SafeMarkdownReader } from "./SafeMarkdownReader.tsx";
import { SpreadsheetPreview, type SheetCellAnnotationInput } from "./SpreadsheetPreview.tsx";
import { ensureDeliveryStyles, presetStyle } from "./styles.ts";
import { VideoAnnotator, type VideoCreateAnnotationInput, seekAndPauseVideo } from "./VideoAnnotator.tsx";
import {
  DEFAULT_SAMPLE1_PROJECT_KEY,
  type Annotation,
  type CompareSummary,
  type DeliveryDensity,
  type DeliveryDetail,
  type DeliveryThemeMode,
  type HostContextLike,
  type KrCard,
  type RegionBox,
  type SidebarRightLike,
  type VisualPresetKey,
} from "./types.ts";
import { ZipPdfPreview } from "./ZipPdfPreview.tsx";

export const DELIVERY_READER_CONTENT_KIND = "superfish-delivery-reader";

export interface DeliveryReaderProps {
  readonly krId?: string;
  readonly detail?: DeliveryDetail;
  readonly initialDetail?: DeliveryDetail;
  readonly density?: DeliveryDensity;
  readonly onClose?: () => void;
  readonly apiBase?: string;
  readonly projectKey?: string;
  readonly themeMode?: DeliveryThemeMode;
  readonly visualPreset?: VisualPresetKey;
  /** 宿主 ClientContext（可选，鸭子类型读取 sidebarRight） */
  readonly ctx?: unknown;
  /** 直接传入 sidebarRight 服务（优先级高于 ctx 查找；显式传 null 强制走降级 Modal） */
  readonly sidebarRight?: SidebarRightLike | null;
  readonly initialVersionId?: string;
  readonly initialTimeSec?: number;
  /** 受控播放时间（浮窗/Modal 间共享） */
  readonly currentSec?: number;
  readonly onTimeChange?: (sec: number) => void;
  /** 受控批注列表（浮窗/Modal 间共享） */
  readonly annotations?: readonly Annotation[];
  readonly onAnnotationsChange?: (next: Annotation[]) => void;
  readonly onKrChanged?: (updatedKr: KrCard) => void;
  /** 接口暂不可达时用于降级预览的 KR 摘要（可选） */
  readonly fallbackKr?: KrCard;
}

function resolveSidebarRight(props: DeliveryReaderProps): SidebarRightLike | null {
  if (props.sidebarRight !== undefined) return props.sidebarRight;
  const ctx = props.ctx as HostContextLike | undefined;
  if (ctx) {
    if (ctx.sidebarRight && typeof ctx.sidebarRight.openContent === "function") return ctx.sidebarRight;
    if (typeof ctx.get === "function") {
      try {
        const sr = ctx.get("sidebarRight") as SidebarRightLike | undefined;
        if (sr && typeof sr.openContent === "function") return sr;
      } catch {
        return null;
      }
    }
  }
  return null;
}

function shortOpenSummary(bodies: readonly string[]): string {
  if (bodies.length === 0) return "";
  const first = bodies[0] ?? "";
  if (/BGM|配乐|人声/i.test(bodies.join(" "))) return "BGM 人声比例";
  return first.length > 16 ? `${first.slice(0, 16)}…` : first;
}

export function DeliveryReader(props: DeliveryReaderProps): ReactElement {
  const density: DeliveryDensity = props.density ?? "full";
  const compact = density === "compact";
  const themeMode: DeliveryThemeMode = props.themeMode ?? "auto";
  const visualPreset: VisualPresetKey = props.visualPreset ?? "host";
  const api = useMemo(() => createDeliveryApi(props.apiBase), [props.apiBase]);
  const seedDetail = props.detail ?? props.initialDetail ?? null;

  const [detail, setDetail] = useState<DeliveryDetail | null>(seedDetail);
  const [localAnnotations, setLocalAnnotations] = useState<Annotation[]>(() => seedDetail?.annotations ?? []);
  const [countOverride, setCountOverride] = useState<number | null>(null);
  const [localSec, setLocalSec] = useState<number>(props.initialTimeSec ?? 0);
  const [activeAnnotationId, setActiveAnnotationId] = useState<string | null>(null);
  const [activeSheetName, setActiveSheetName] = useState<string | undefined>(undefined);
  const [compareData, setCompareData] = useState<CompareSummary | null>(seedDetail?.compareSummary ?? null);
  const [comparing, setComparing] = useState(false);
  const [compareBusy, setCompareBusy] = useState(false);
  const [openRejectNoteId, setOpenRejectNoteId] = useState<string | null>(null);
  const [rejectNoteDraft, setRejectNoteDraft] = useState("");
  const [verdictBusyId, setVerdictBusyId] = useState<string | null>(null);
  const [floatModalOpen, setFloatModalOpen] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [textComment, setTextComment] = useState("");
  const [textCommentOpen, setTextCommentOpen] = useState(false);
  const [textCommentBusy, setTextCommentBusy] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);

  const effectiveSec = props.currentSec ?? localSec;
  const setSec = useCallback((sec: number) => {
    setLocalSec(sec);
    props.onTimeChange?.(sec);
  }, [props.onTimeChange]);

  const isControlledAnn = props.annotations !== undefined;
  const annotations: readonly Annotation[] = isControlledAnn ? props.annotations! : localAnnotations;
  const annotationsRef = useRef<readonly Annotation[]>(annotations);
  annotationsRef.current = annotations;

  const updateAnnotations = useCallback((next: Annotation[]) => {
    if (!isControlledAnn) setLocalAnnotations(next);
    props.onAnnotationsChange?.(next);
  }, [isControlledAnn, props.onAnnotationsChange]);

  const applyDetailToState = useCallback((next: DeliveryDetail, syncAnnotations: boolean): void => {
    setDetail(next);
    setCompareData(next.compareSummary ?? null);
    if (syncAnnotations) {
      updateAnnotations(next.annotations ?? []);
      setCountOverride(null);
    }
  }, [updateAnnotations]);

  // krId 或外部初始版本变化时重新装载种子数据
  const seedKey = `${props.krId ?? seedDetail?.kr.krId ?? ""}|${props.initialVersionId ?? seedDetail?.activeVersion.versionId ?? ""}`;
  useEffect(() => {
    const s = props.detail ?? props.initialDetail ?? null;
    setDetail(s);
    setLocalAnnotations(s?.annotations ?? []);
    setCountOverride(null);
    setCompareData(s?.compareSummary ?? null);
    setComparing(false);
    setLoadError(null);
    if (s) setActiveSheetName(s.sheets?.[0]?.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在目标 KR 或指定初始版本变化时重载种子
  }, [seedKey]);

  // 无种子 detail 但给了 krId 时，从契约接口拉取真实详情
  useEffect(() => {
    if (props.detail || props.initialDetail) return undefined;
    const targetKrId = props.krId ?? null;
    if (!targetKrId) return undefined;
    let cancelled = false;
    setLoadError(null);
    api.getKrDetail(targetKrId, props.initialVersionId)
      .then((d) => {
        if (cancelled) return;
        applyDetailToState(d, true);
        setActiveSheetName(d.sheets?.[0]?.name);
      })
      .catch((err) => {
        if (cancelled) return;
        if (props.fallbackKr) {
          const ver = props.fallbackKr.versions.find((v) => v.versionId === props.fallbackKr!.currentVersionId) ?? props.fallbackKr.versions[0];
          if (ver) {
            setDetail({
              kr: props.fallbackKr!,
              activeVersion: ver,
              annotations: [],
              markdownText: props.fallbackKr!.summaryText,
            });
          }
        }
        setLoadError(err instanceof Error ? err.message : "加载成果详情失败");
      });
    return () => {
      cancelled = true;
    };
  }, [props.krId, props.initialVersionId, props.detail, props.initialDetail, api, applyDetailToState]);

  useEffect(() => {
    ensureDeliveryStyles();
  }, []);

  const displayCount = countOverride !== null && countOverride >= annotations.length ? countOverride : annotations.length;
  const currentKrId = detail?.kr.krId ?? props.krId ?? "";
  const currentVersionId = detail?.activeVersion.versionId ?? "";

  const handleSelectVersion = async (versionId: string): Promise<void> => {
    if (!detail || versionId === detail.activeVersion.versionId) return;
    const localVer = detail.kr.versions.find((v) => v.versionId === versionId);
    if (localVer) {
      setDetail((prev) => (prev ? { ...prev, activeVersion: localVer } : prev));
    }
    setCountOverride(null);
    setComparing(false);
    try {
      const fresh = await api.getKrDetail(detail.kr.krId, versionId);
      applyDetailToState(fresh, true);
      setActiveSheetName(fresh.sheets?.[0]?.name);
    } catch {
      // 离线预览降级：保留已切换的本地版本快照
      if (!localVer && detail) {
        try {
          const res = await api.getAnnotations(detail.kr.krId, versionId);
          updateAnnotations(res.items ?? []);
        } catch {
          // 保持现有列表
        }
      }
    }
  };

  const handleSimulateV4 = async (): Promise<void> => {
    if (!detail || compareBusy) return;
    setCompareBusy(true);
    setLoadError(null);
    try {
      const res = await api.simulateVersion({ krId: detail.kr.krId, versionLabel: "V4" });
      const nextKr = withUpdatedVersion(detail.kr, res.version, true);
      const nextDetail: DeliveryDetail = {
        ...detail,
        kr: nextKr,
        activeVersion: res.version,
        compareSummary: res.compare,
      };
      setDetail(nextDetail);
      setCompareData(res.compare);
      setComparing(true);
      props.onKrChanged?.(nextKr);
      // 拉取新版本批注（若接口尚未带全则保留现有列表用于对照）
      try {
        const ann = await api.getAnnotations(detail.kr.krId, res.version.versionId);
        if (ann.items && ann.items.length > 0) updateAnnotations(ann.items);
      } catch {
        // 保留本地批注列表供逐条核对
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "模拟新版本交付失败");
    } finally {
      setCompareBusy(false);
    }
  };

  const handleOpenCompare = async (): Promise<void> => {
    if (!detail || compareBusy) return;
    if (comparing) {
      setComparing(false);
      return;
    }
    if (detail.compareSummary) {
      setCompareData(detail.compareSummary);
      setComparing(true);
      return;
    }
    if (compareData) {
      setComparing(true);
      return;
    }
    setCompareBusy(true);
    try {
      const targetVersion =
        detail.kr.versions.find((v) => v.label === "V4" && v.versionId !== detail.activeVersion.versionId)
        ?? detail.kr.versions[detail.kr.versions.length - 1];
      if (targetVersion && targetVersion.versionId !== detail.activeVersion.versionId) {
        try {
          const fresh = await api.getKrDetail(detail.kr.krId, targetVersion.versionId);
          if (fresh.compareSummary) {
            setCompareData(fresh.compareSummary);
            setComparing(true);
            return;
          }
        } catch {
          // 落入本地推导兜底
        }
      }
      // 兜底：按现有批注生成对比结构（绝不自动置绿）
      const derived: CompareSummary = {
        fromVersionLabel: detail.kr.versions.find((v) => v.label === "V3")?.label ?? "V3",
        toVersionLabel: targetVersion?.label ?? "V4",
        items: annotations.map((a) => ({
          annotationId: a.annotationId,
          body: a.body,
          authorClaim: a.verifiedByOwner ? "declared_done" : "open",
          verifiedByOwner: a.verifiedByOwner,
          ...(a.ownerVerdict ? { ownerVerdict: a.ownerVerdict } : {}),
        })),
        declaredDoneCount: annotations.filter((a) => a.verifiedByOwner).length,
        declaredOpenCount: annotations.filter((a) => !a.verifiedByOwner).length,
      };
      setCompareData(derived);
      setComparing(true);
    } finally {
      setCompareBusy(false);
    }
  };

  const handleVerdict = async (
    annotationId: string,
    verdict: "confirmed" | "rejected",
    note?: string,
  ): Promise<void> => {
    if (verdictBusyId) return;
    setVerdictBusyId(annotationId);
    setLoadError(null);
    try {
      const res = await api.postVerdict({
        annotationId,
        verdict,
        ...(note !== undefined ? { note } : {}),
      });
      const ann = res.annotation;
      const nextList = mergeAnnotation(annotationsRef.current as Annotation[], ann);
      updateAnnotations(nextList);
      setCompareData((prev) => applyVerdictToCompare(prev, ann) ?? prev);
      if (verdict === "rejected") {
        setOpenRejectNoteId(null);
        setRejectNoteDraft("");
      }
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : "核对结果提交失败");
    } finally {
      setVerdictBusyId(null);
    }
  };

  const postNewAnnotation = async (payload: {
    kind: Annotation["kind"];
    startSec?: number;
    endSec?: number;
    region?: RegionBox;
    sheet?: string;
    cell?: string;
    body: string;
    mentions?: string[];
  }): Promise<Annotation> => {
    if (!detail) throw new Error("成果详情尚未加载完成");
    const res = await api.createAnnotation({
      krId: detail.kr.krId,
      versionId: detail.activeVersion.versionId,
      ...payload,
    });
    const merged = mergeAnnotation(annotationsRef.current as Annotation[], res.annotation);
    updateAnnotations(merged);
    setCountOverride(typeof res.annotationCount === "number" ? res.annotationCount : merged.length);
    setActiveAnnotationId(res.annotation.annotationId);
    return res.annotation;
  };

  const handleCreateVideoAnnotation = (input: VideoCreateAnnotationInput): Promise<Annotation> =>
    postNewAnnotation(input);

  const handleCreateImageAnnotation = (input: ImageCreateAnnotationInput): Promise<Annotation> =>
    postNewAnnotation(input);

  const handleCreateSheetAnnotation = (input: SheetCellAnnotationInput): Promise<Annotation> =>
    postNewAnnotation(input);

  const handleSelectAnnotation = (a: Annotation): void => {
    setActiveAnnotationId(a.annotationId);
    if (typeof a.startSec === "number" && Number.isFinite(a.startSec)) {
      seekAndPauseVideo(videoRef.current, a.startSec);
      setSec(a.startSec);
    }
    if (a.sheet) {
      setActiveSheetName(a.sheet);
    }
  };

  const handleOpenFloat = (): void => {
    if (!detail) return;
    const sr = resolveSidebarRight(props);
    if (sr && typeof sr.openContent === "function") {
      try {
        const sharedDetail: DeliveryDetail = { ...detail, annotations: [...annotations] };
        sr.openContent(
          DELIVERY_READER_CONTENT_KIND,
          {
            krId: detail.kr.krId,
            projectKey: props.projectKey ?? DEFAULT_SAMPLE1_PROJECT_KEY,
            versionId: detail.activeVersion.versionId,
            detail: sharedDetail,
            annotations: [...annotations],
            currentTimeSec: effectiveSec,
            themeMode,
            visualPreset,
          },
          {
            key: `${detail.kr.krId}:${detail.activeVersion.versionId}`,
            destination: "float",
          },
        );
        return;
      } catch {
        // 浮窗调用失败时降级到内嵌宽 Modal
      }
    }
    setFloatModalOpen(true);
  };

  if (!detail) {
    return (
      <SfSurfaceScope density={density} zone="projects" themeMode={themeMode}>
        <div className="sf-dl-root sf-dl-reader" data-theme-mode={themeMode} data-density={density} style={{ ...presetStyle(visualPreset, themeMode), padding: 20 }}>
          {loadError ? (
            <div className="sf-dl-notice-err" role="alert">加载失败：{loadError}</div>
          ) : (
            <div className="sf-dl-muted">正在加载成果预览…</div>
          )}
          {props.onClose ? (
            <div style={{ marginTop: 10 }}>
              <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={props.onClose}>关闭</button>
            </div>
          ) : null}
        </div>
      </SfSurfaceScope>
    );
  }

  const currentVersion = detail.activeVersion;
  const compareOpen = comparing && compareData !== null;

  const previewNode = (() => {
    switch (detail.kr.kind) {
      case "video":
        return (
          <VideoAnnotator
            src={currentVersion.snapshotUrl}
            poster={currentVersion.posterUrl ?? detail.kr.thumbnailUrl}
            videoRef={videoRef}
            currentSec={effectiveSec}
            onCurrentSecChange={setSec}
            annotations={annotations}
            onCreateAnnotation={handleCreateVideoAnnotation}
            compact={compact}
          />
        );
      case "image":
        return (
          <ImageAnnotator
            src={currentVersion.snapshotUrl}
            alt={detail.kr.title}
            annotations={annotations}
            onCreateAnnotation={handleCreateImageAnnotation}
            compact={compact}
          />
        );
      case "xlsx":
        return (
          <SpreadsheetPreview
            sheets={detail.sheets ?? []}
            annotations={annotations}
            onCreateAnnotation={handleCreateSheetAnnotation}
            compact={compact}
            {...(activeSheetName !== undefined ? { activeSheetName } : {})}
            onActiveSheetChange={setActiveSheetName}
          />
        );
      case "markdown":
        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <SafeMarkdownReader
              markdownText={detail.markdownText ?? detail.kr.summaryText}
              {...(detail.imageUrls ? { imageUrls: detail.imageUrls } : {})}
              onSaveRegionAnnotation={async (input) => {
                await postNewAnnotation(input);
              }}
              compact={compact}
            />
            <div>
              <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={() => setTextCommentOpen((v) => !v)}>
                添加整篇意见
              </button>
            </div>
            {textCommentOpen ? (
              <div className="sf-dl-subpanel" style={{ padding: 10, display: "flex", flexDirection: "column", gap: 6 }}>
                <textarea
                  className="sf-dl-textarea"
                  aria-label="整篇意见内容"
                  placeholder="写下对这篇文档的整体修改意见"
                  value={textComment}
                  onChange={(e) => setTextComment(e.target.value)}
                />
                <div style={{ display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary"
                    disabled={textCommentBusy}
                    onClick={async () => {
                      const t = textComment.trim();
                      if (!t || textCommentBusy) return;
                      setTextCommentBusy(true);
                      try {
                        await postNewAnnotation({ kind: "text", body: t, mentions: [] });
                        setTextComment("");
                        setTextCommentOpen(false);
                      } finally {
                        setTextCommentBusy(false);
                      }
                    }}
                  >
                    保存整篇意见
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        );
      case "zip_pdf":
      case "archive":
        return <ZipPdfPreview detail={detail} compact={compact} />;
      default:
        return <ZipPdfPreview detail={detail} compact={compact} />;
    }
  })();

  const annotationPanel = (
    <div className="sf-dl-panel" data-testid="annotation-panel" style={{ padding: compact ? 10 : 12, display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
        <strong style={{ fontSize: 13.5 }}>
          批注（<span data-testid="annotation-count-number" data-count={displayCount}>{displayCount}</span>）
        </strong>
        <span className="sf-dl-muted" data-testid="annotation-count" data-count={displayCount}>{displayCount} 条</span>
      </div>
      <div style={{ maxHeight: compact ? 280 : 560, overflow: "auto", paddingRight: 2 }}>
        <AnnotationList
          annotations={annotations}
          currentSec={detail.kr.kind === "video" ? effectiveSec : undefined}
          activeAnnotationId={activeAnnotationId}
          onSelectAnnotation={handleSelectAnnotation}
          compact={compact}
        />
      </div>
    </div>
  );

  return (
    <SfSurfaceScope density={density} zone="projects" surface={compact ? "card" : "panel"} themeMode={themeMode}>
      <div
        className="sf-dl-root sf-dl-reader"
        data-testid="delivery-reader"
        data-density={density}
        data-theme-mode={themeMode}
        data-visual-preset={visualPreset}
        style={{ ...presetStyle(visualPreset, themeMode), padding: compact ? 10 : 16, borderRadius: 10, display: "flex", flexDirection: "column", gap: 12 }}
      >
        {/* 顶部工具条 */}
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: "1 1 220px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <h3 style={{ margin: 0, fontSize: compact ? 14 : 16, fontWeight: 700, lineHeight: 1.35 }}>{detail.kr.title}</h3>
              <span className="sf-dl-badge">{kindLabel(detail.kr.kind)}</span>
              <span
                className="sf-dl-badge"
                data-tone={detail.kr.status === "accepted" ? "ok" : detail.kr.status === "rejected" ? "danger" : "warn"}
                data-testid="reader-status-badge"
              >
                {statusLabel(detail.kr.status)}
              </span>
            </div>
            <div className="sf-dl-muted" style={{ fontSize: 12 }}>
              当前版本 {currentVersion.label} · {currentVersion.changeNote || "版本快照"} · 时间 <span className="sf-dl-mono">{formatTimecode(effectiveSec)}</span>
            </div>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <select
              className="sf-dl-select"
              aria-label="版本选择"
              data-testid="version-select"
              value={currentVersion.versionId}
              onChange={(e) => void handleSelectVersion(e.target.value)}
              style={{ width: "auto", minWidth: 76, padding: "4px 8px" }}
            >
              {detail.kr.versions.map((v) => (
                <option key={v.versionId} value={v.versionId}>{v.label}</option>
              ))}
            </select>
            <button
              type="button"
              className="sf-dl-btn sf-dl-btn-sm"
              data-testid="simulate-v4-btn"
              disabled={compareBusy}
              onClick={() => void handleSimulateV4()}
            >
              模拟 V4 交付
            </button>
            <button
              type="button"
              className={comparing ? "sf-dl-btn sf-dl-btn-sm sf-dl-btn-primary" : "sf-dl-btn sf-dl-btn-sm"}
              data-testid="compare-v3-v4-btn"
              aria-pressed={comparing}
              disabled={compareBusy}
              onClick={() => void handleOpenCompare()}
            >
              对比 V3 → V4
            </button>
            <button
              type="button"
              className="sf-dl-btn sf-dl-btn-sm"
              data-testid="open-in-float"
              onClick={handleOpenFloat}
              title="在独立浮窗中继续审片"
            >
              在浮窗打开
            </button>
            {props.onClose ? (
              <button type="button" className="sf-dl-btn sf-dl-btn-sm" onClick={props.onClose} aria-label="关闭审片">
                关闭
              </button>
            ) : null}
          </div>
        </div>

        {loadError ? <div className="sf-dl-notice-err" role="alert">{loadError}</div> : null}

        {/* V3 -> V4 版本对比采纳核对 */}
        {compareOpen && compareData ? (
          <div className="sf-dl-panel" data-testid="compare-panel" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 13.5 }}>版本对比：{compareData.fromVersionLabel} → {compareData.toVersionLabel}</strong>
              <span className="sf-dl-muted">逐条人工核对：只有你点「确认已改好」的条目才会标记为已确认</span>
            </div>
            <div className="sf-dl-subpanel" data-testid="compare-summary-banner" style={{ padding: "8px 10px", fontSize: 13, fontWeight: 600 }}>
              上次 {compareData.items.length > 0 ? compareData.items.length : compareData.declaredDoneCount + compareData.declaredOpenCount} 条意见：
              作者声明已处理 {compareData.declaredDoneCount} 条、未处理 {compareData.declaredOpenCount} 条
              {compareData.declaredOpenCount > 0
                ? `（${shortOpenSummary(compareData.items.filter((i) => i.authorClaim === "open").map((i) => i.body))}）`
                : ""}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {compareData.items.map((item) => {
                const liveAnn = annotations.find((a) => a.annotationId === item.annotationId);
                const liveVerified = liveAnn ? liveAnn.verifiedByOwner === true : item.verifiedByOwner === true;
                const liveVerdict = liveAnn?.ownerVerdict ?? item.ownerVerdict;
                const liveNote = liveAnn?.verdictNote;
                const isRejectOpen = openRejectNoteId === item.annotationId;
                return (
                  <div
                    key={item.annotationId}
                    className="sf-dl-subpanel"
                    data-testid={`compare-row-${item.annotationId}`}
                    style={{ padding: 10, display: "flex", flexDirection: "column", gap: 7 }}
                  >
                    <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
                      <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                        <div style={{ fontSize: 13, fontWeight: 600 }}>{item.body}</div>
                        <div className="sf-dl-muted" style={{ marginTop: 2 }}>
                          {item.authorClaim === "declared_done" ? "作者声明已处理" : "作者声明未处理"}
                        </div>
                      </div>
                      {liveVerified ? (
                        <span
                          className="sf-dl-badge"
                          data-tone="ok"
                          data-verified-by-owner="true"
                          data-testid={`compare-verified-${item.annotationId}`}
                        >
                          已确认已改好
                        </span>
                      ) : liveVerdict === "rejected" ? (
                        <span
                          className="sf-dl-badge"
                          data-tone="danger"
                          data-verified-by-owner="false"
                          data-testid={`compare-verified-${item.annotationId}`}
                        >
                          退回修改
                        </span>
                      ) : (
                        <span
                          className="sf-dl-badge"
                          data-verified-by-owner="false"
                          data-testid={`compare-verified-${item.annotationId}`}
                        >
                          待确认
                        </span>
                      )}
                    </div>
                    {liveNote ? <div className="sf-dl-muted">核对备注：{liveNote}</div> : null}
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      <button
                        type="button"
                        className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-ok"
                        data-testid={`confirm-annotation-${item.annotationId}`}
                        disabled={verdictBusyId !== null}
                        onClick={() => void handleVerdict(item.annotationId, "confirmed")}
                      >
                        确认已改好
                      </button>
                      <button
                        type="button"
                        className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-danger"
                        data-testid={`reject-annotation-btn-${item.annotationId}`}
                        aria-expanded={isRejectOpen}
                        disabled={verdictBusyId !== null}
                        onClick={() => {
                          setOpenRejectNoteId(isRejectOpen ? null : item.annotationId);
                          setRejectNoteDraft("");
                        }}
                      >
                        还没改好，退回
                      </button>
                    </div>
                    {isRejectOpen ? (
                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                        <input
                          type="text"
                          className="sf-dl-input"
                          aria-label="核对退回理由"
                          data-testid={`verdict-reason-input-${item.annotationId}`}
                          placeholder="写一句为什么还没改好"
                          value={rejectNoteDraft}
                          onChange={(e) => setRejectNoteDraft(e.target.value)}
                          style={{ flex: "1 1 200px", width: "auto" }}
                        />
                        <button
                          type="button"
                          className="sf-dl-chip"
                          onClick={() => setRejectNoteDraft("BGM 人声比例仍未调整，请重新混音")}
                        >
                          BGM 人声比例仍未调整
                        </button>
                        <button
                          type="button"
                          className="sf-dl-btn sf-dl-btn-sm sf-dl-btn-danger"
                          data-testid={`confirm-reject-annotation-${item.annotationId}`}
                          disabled={verdictBusyId !== null}
                          onClick={() =>
                            void handleVerdict(
                              item.annotationId,
                              "rejected",
                              rejectNoteDraft.trim() || "尚未改好，请继续修改",
                            )
                          }
                        >
                          确认退回
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* 预览区 + 批注列表 */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: compact ? "minmax(0, 1fr)" : "minmax(0, 1fr) 350px",
            gap: 12,
            alignItems: "start",
          }}
        >
          <div className="sf-dl-panel" style={{ padding: compact ? 10 : 12, minWidth: 0 }} data-testid="preview-stage-panel">
            {previewNode}
          </div>
          {annotationPanel}
        </div>

        {/* 底部直接验收与退回 */}
        <div className="sf-dl-panel" style={{ padding: compact ? 10 : 12 }} data-testid="reader-decision-bar">
          <DecisionControls
            kr={{ ...detail.kr, annotationCount: displayCount }}
            {...(props.apiBase !== undefined ? { apiBase: props.apiBase } : {})}
            compact={compact}
            onKrChanged={(updatedKr) => {
              setDetail((prev) => (prev ? { ...prev, kr: updatedKr } : prev));
              props.onKrChanged?.(updatedKr);
            }}
          />
          {detail.kr.rejectReason && detail.kr.status === "rejected" ? (
            <div className="sf-dl-muted" style={{ marginTop: 6 }}>退回原因：{detail.kr.rejectReason}</div>
          ) : null}
          {detail.kr.acceptedMeta && detail.kr.status === "accepted" ? (
            <div className="sf-dl-muted" style={{ marginTop: 6 }}>
              验收人 {detail.kr.acceptedMeta.actor} · {detail.kr.acceptedMeta.at} · {detail.kr.acceptedMeta.comment}
            </div>
          ) : null}
        </div>

        {/* 无宿主 sidebarRight 时的降级内嵌宽 Modal（与当前审片共享 annotations 与播放进度） */}
        <SfDialog
          open={floatModalOpen}
          title={`${detail.kr.title} · 宽屏审片`}
          width={1120}
          onClose={() => setFloatModalOpen(false)}
        >
          <DeliveryReader
            krId={detail.kr.krId}
            projectKey={props.projectKey}
            detail={{ ...detail, annotations: [...annotations] }}
            initialVersionId={detail.activeVersion.versionId}
            density="full"
            apiBase={props.apiBase}
            themeMode={themeMode}
            visualPreset={visualPreset}
            currentSec={effectiveSec}
            onTimeChange={setSec}
            annotations={annotations}
            onAnnotationsChange={(next) => updateAnnotations(next)}
            onKrChanged={(updatedKr) => {
              setDetail((prev) => (prev ? { ...prev, kr: updatedKr } : prev));
              props.onKrChanged?.(updatedKr);
            }}
            onClose={() => setFloatModalOpen(false)}
          />
        </SfDialog>
      </div>
    </SfSurfaceScope>
  );
}

export default DeliveryReader;
