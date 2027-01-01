/**
 * `<DeliveryCard>` 成果卡（货架 / 需要你处理 / 右栏紧凑共用）：
 * - 内嵌预览区：视频卡内嵌 `<video controls>` 可直接播放，图片卡内嵌缩略图；
 * - 卡上直接「通过验收」「退回（常用短语 chips）」「发起迭代」，不进任何二级页面；
 * - Markdown 支持「收进书房」（预填目录「设定资料」与标签 -> 草稿提示 + 去书房查看链接）；
 * - 「移除」先确认，确认后由父级乐观移除（失败自动回滚并提示）。
 */
import { useEffect, useState, type ReactElement } from "react";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { useSuperfishNavigator } from "../platform/navigator.ts";
import { isSafeImageSrc } from "../delivery-logic/format.ts";
import { kindLabel, statusLabel } from "../delivery-logic/state.ts";
import { createDeliveryApi } from "./api.ts";
import { DecisionControls } from "./DecisionControls.tsx";
import { DeliveryReader } from "./DeliveryReader.tsx";
import { ensureDeliveryStyles } from "./styles.ts";
import type {
  DeliveryDensity,
  DeliveryReceipt,
  DeliveryThemeMode,
  HostContextLike,
  KrCard,
  SidebarRightLike,
  VisualPresetKey,
} from "./types.ts";

export interface DeliveryCardProps {
  readonly kr: KrCard;
  readonly density?: DeliveryDensity;
  readonly apiBase?: string;
  readonly projectKey?: string;
  readonly themeMode?: DeliveryThemeMode;
  readonly visualPreset?: VisualPresetKey;
  readonly highlight?: boolean;
  readonly ctx?: unknown;
  readonly sidebarRight?: SidebarRightLike | null;
  readonly onKrChanged?: (updatedKr: KrCard) => void;
  readonly onRequestRemove?: (kr: KrCard) => void | Promise<void>;
  readonly deliveryReceipt?: DeliveryReceipt | null;
  readonly onDeliveryReceipt?: (krId: string, receipt: DeliveryReceipt | null) => void;
}

const DEFAULT_LIBRARY_TAGS_TEXT = "设定资料, 场景设定";

function resolveSidebarRightFromProps(props: DeliveryCardProps): SidebarRightLike | null {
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

export function DeliveryCard(props: DeliveryCardProps): ReactElement {
  const { kr } = props;
  const density: DeliveryDensity = props.density ?? "full";
  const compact = density === "compact";
  const navigator = useSuperfishNavigator();

  const [modalOpen, setModalOpen] = useState(false);
  const [inlineReaderOpen, setInlineReaderOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryFolder, setLibraryFolder] = useState("设定资料");
  const [libraryTagsText, setLibraryTagsText] = useState(DEFAULT_LIBRARY_TAGS_TEXT);
  const [libraryBusy, setLibraryBusy] = useState(false);
  const [libraryResult, setLibraryResult] = useState<{ message: string; openLibraryUrl: string } | null>(null);
  const { error: libraryError, setError: setLibraryError } = useFeedback();
  const [cardSavedLibraryNotice, setCardSavedLibraryNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  useEffect(() => {
    ensureDeliveryStyles();
  }, []);

  const api = createDeliveryApi(props.apiBase);
  const currentVersion =
    kr.versions.find((v) => v.versionId === kr.currentVersionId) ?? kr.versions[kr.versions.length - 1];

  const readerDetailProps = {
    krId: kr.krId,
    projectKey: props.projectKey,
    apiBase: props.apiBase,
    themeMode: props.themeMode,
    visualPreset: props.visualPreset,
    fallbackKr: kr,
    ctx: props.ctx,
    onKrChanged: props.onKrChanged,
  };

  const handleConfirmSaveLibrary = async (): Promise<void> => {
    if (libraryBusy) return;
    setLibraryBusy(true);
    setLibraryError(null);
    const folder = libraryFolder.trim() || "设定资料";
    const tags = libraryTagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    try {
      const res = await api.saveToLibrary({
        krId: kr.krId,
        folder,
        tags: tags.length > 0 ? tags : ["设定资料"],
      });
      setLibraryResult({
        message: res.message || "已加入书房草稿，确认后正式入架",
        openLibraryUrl: res.openLibraryUrl || "#",
      });
      setCardSavedLibraryNotice("已收进书房草稿");
    } catch (err) {
      setLibraryError({
        code: "LIBRARY_SAVE_FAILED",
        message: err instanceof Error ? err.message : "收进书房失败，请重试",
      });
    } finally {
      setLibraryBusy(false);
    }
  };

  const statusTone = kr.status === "accepted" ? "ok" : kr.status === "rejected" ? "danger" : kr.status === "pending_acceptance" ? "warn" : undefined;

  const openReaderModal = (): void => {
    setModalOpen(true);
  };

  return (
    <article
      className={props.highlight ? "sf-dl-panel sf-kr-card sf-kr-highlight" : "sf-dl-panel sf-kr-card"}
      data-testid={`kr-card-${kr.krId}`}
      data-kr-id={kr.krId}
      data-status={kr.status}
      data-highlighted={props.highlight ? "true" : "false"}
      tabIndex={-1}
      style={{ padding: compact ? 12 : 16, display: "flex", flexDirection: "column", gap: 12, outline: "none" }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: "1 1 200px" }}>
          <strong style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.5, color: "var(--dl-ink)" }}>{kr.title}</strong>
          <div className="sf-dl-muted" style={{ fontSize: 15 }}>
            {kr.streamName} · 负责伙伴 {kr.ownerAgentName} · 批注 {kr.annotationCount}
            {currentVersion ? ` · 版本 ${currentVersion.label}` : ""}
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
          <span className="sf-dl-badge">{kindLabel(kr.kind)}</span>
          <span
            className="sf-dl-badge"
            {...(statusTone ? { "data-tone": statusTone } : {})}
            data-testid={`kr-status-${kr.krId}`}
          >
            {statusLabel(kr.status)}
          </span>
        </div>
      </div>

      {kr.status === "pending_acceptance" ? (
        <div className="sf-dl-muted" data-testid={`pending-hint-${kr.krId}`} style={{ color: "var(--dl-warn)", fontSize: 15 }}>
          待你验收：可以直接在卡片上播放预览或展开审片，通过或退回不用进其他页面。
        </div>
      ) : null}

      {/* 卡片内嵌预览区 */}
      <div data-testid={`card-preview-${kr.krId}`} style={{ width: "100%" }}>
        {kr.kind === "video" && currentVersion ? (
          <video
            controls
            preload="metadata"
            src={currentVersion.snapshotUrl}
            {...(currentVersion.posterUrl || kr.thumbnailUrl ? { poster: currentVersion.posterUrl ?? kr.thumbnailUrl } : {})}
            data-testid={`card-video-${kr.krId}`}
            style={{ width: "100%", maxHeight: compact ? 165 : 260, borderRadius: 8, background: "#000", display: "block" }}
          />
        ) : kr.kind === "image" && currentVersion && isSafeImageSrc(currentVersion.snapshotUrl) ? (
          <img
            src={currentVersion.snapshotUrl}
            alt={kr.title}
            data-testid={`card-image-${kr.krId}`}
            style={{ width: "100%", maxHeight: compact ? 150 : 220, objectFit: "contain", borderRadius: 8, background: "var(--dl-stage)", display: "block" }}
          />
        ) : (
          <div className="sf-dl-subpanel" style={{ padding: "8px 12px", fontSize: 15, color: "var(--dl-ink-2)" }}>
            {kr.summaryText}
          </div>
        )}
      </div>

      {kr.kind === "video" || kr.kind === "image" ? (
        <div className="sf-dl-muted" style={{ fontSize: 15 }}>{kr.summaryText}</div>
      ) : null}

      {kr.status === "accepted" && kr.acceptedMeta ? (
        <div className="sf-dl-subpanel" data-testid={`accepted-meta-${kr.krId}`} style={{ padding: "8px 12px", fontSize: 15, color: "var(--dl-ink-2)" }}>
          <div>验收人：{kr.acceptedMeta.actor} · 时间：{kr.acceptedMeta.at}</div>
          <div style={{ marginTop: 4 }}>当时评语：{kr.acceptedMeta.comment}</div>
        </div>
      ) : null}

      {kr.status === "rejected" && kr.rejectReason ? (
        <div className="sf-dl-muted" style={{ fontSize: 15, color: "var(--sf-danger, var(--dl-danger))" }}>退回原因：{kr.rejectReason}</div>
      ) : null}

      {cardSavedLibraryNotice ? (
        <div className="sf-dl-notice-ok" data-testid={`card-library-notice-${kr.krId}`}>{cardSavedLibraryNotice}</div>
      ) : null}

      {/* 操作按钮行 */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        {compact ? (
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid={`toggle-compact-reader-${kr.krId}`}
            aria-expanded={inlineReaderOpen}
            onClick={() => setInlineReaderOpen((v) => !v)}
          >
            {inlineReaderOpen ? "收起审片" : "审片"}
          </button>
        ) : (
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid={`open-reader-${kr.krId}`}
            onClick={openReaderModal}
          >
            展开审片
          </button>
        )}
        {kr.kind === "markdown" ? (
          <button data-sf-cap="library.m29.save-to-shelf"
            type="button"
            className="sf-btn sf-btn-sm"
            data-testid={`save-library-btn-${kr.krId}`}
            onClick={() => {
              setLibraryFolder("设定资料");
              setLibraryTagsText(DEFAULT_LIBRARY_TAGS_TEXT);
              setLibraryResult(null);
              setLibraryError(null);
              setLibraryOpen(true);
            }}
          >
            收进书房
          </button>
        ) : null}
        <button
          type="button"
          className="sf-btn sf-btn-sm"
          data-testid={`remove-kr-${kr.krId}`}
          aria-expanded={confirmRemove}
          onClick={() => setConfirmRemove((v) => !v)}
        >
          移除
        </button>
      </div>

      <DecisionControls
        kr={kr}
        {...(props.apiBase !== undefined ? { apiBase: props.apiBase } : {})}
        compact={compact}
        {...(props.deliveryReceipt !== undefined ? { controlledReceipt: props.deliveryReceipt } : {})}
        {...(props.onDeliveryReceipt ? { onReceiptChange: (r) => props.onDeliveryReceipt?.(kr.krId, r) } : {})}
        onKrChanged={(updatedKr) => props.onKrChanged?.(updatedKr)}
      />

      {confirmRemove ? (
        <div className="sf-dl-subpanel" data-testid={`remove-confirm-box-${kr.krId}`} style={{ padding: "8px 12px", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 15 }}>确认移除「{kr.title}」？会进入最近移除抽屉，可随时恢复。</span>
          <button
            type="button"
            className="sf-btn sf-btn-danger sf-btn-sm"
            data-testid={`confirm-remove-${kr.krId}`}
            onClick={() => {
              setConfirmRemove(false);
              if (props.onRequestRemove) void props.onRequestRemove(kr);
            }}
          >
            确认移除
          </button>
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => setConfirmRemove(false)}>
            取消
          </button>
        </div>
      ) : null}

      {/* 紧凑右栏内嵌审片（直接在右栏内播放、看批注、通过/退回） */}
      {compact && inlineReaderOpen ? (
        <div data-testid={`inline-reader-wrap-${kr.krId}`}>
          <DeliveryReader
            {...readerDetailProps}
            density="compact"
            sidebarRight={resolveSidebarRightFromProps(props)}
          />
        </div>
      ) : null}

      {/* 宽审片 Modal */}
      <SfDialog layoutKind="reader"
        open={modalOpen}
        title={`${kr.title} · 审片`}
        width={1160}
        onClose={() => setModalOpen(false)}
      >
        {modalOpen ? (
          <DeliveryReader
            {...readerDetailProps}
            density="full"
            sidebarRight={resolveSidebarRightFromProps(props)}
          />
        ) : null}
      </SfDialog>

      {/* 收进书房弹窗 */}
      <SfDialog layoutKind="editor"
        open={libraryOpen}
        title="收进书房"
        width={560}
        onClose={() => setLibraryOpen(false)}
        footer={
          <>
            <button type="button" className="sf-btn" onClick={() => setLibraryOpen(false)}>
              {libraryResult ? "完成" : "取消"}
            </button>
            {!libraryResult ? (
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                data-testid="confirm-save-library"
                disabled={libraryBusy}
                onClick={() => void handleConfirmSaveLibrary()}
              >
                确认收进书房
              </button>
            ) : null}
          </>
        }
      >
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {libraryResult ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="sf-dl-notice-ok" data-testid="save-library-success">
                已入书房草稿：{libraryResult.message}
              </div>
              <div>
                <a
                  href={libraryResult.openLibraryUrl}
                  data-testid="open-library-link"
                  style={{ color: "var(--dl-accent)", fontWeight: 600, textDecoration: "underline", cursor: "pointer" }}
                  onClick={(e) => {
                    e.preventDefault();
                    navigator.navigate({ type: "library-shelf", segment: "docs" });
                  }}
                >
                  去书房查看
                </a>
              </div>
            </div>
          ) : (
            <>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>
                <span>目标目录</span>
                <input
                  type="text"
                  className="sf-dl-input"
                  aria-label="书房目标目录"
                  data-testid="library-folder-input"
                  value={libraryFolder}
                  onChange={(e) => setLibraryFolder(e.target.value)}
                  style={{ outline: "none" }}
                />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 15, fontWeight: 500 }}>
                <span>标签（逗号分隔）</span>
                <input
                  type="text"
                  className="sf-dl-input"
                  aria-label="书房标签"
                  data-testid="library-tags-input"
                  value={libraryTagsText}
                  onChange={(e) => setLibraryTagsText(e.target.value)}
                  style={{ outline: "none" }}
                />
              </label>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {["设定资料", "色彩参考", "场景设定"].map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="sf-dl-chip"
                    onClick={() => setLibraryTagsText((prev) => (prev.includes(tag) ? prev : `${prev}, ${tag}`))}
                  >
                    + {tag}
                  </button>
                ))}
              </div>
              {libraryError ? (
                <Feedback
                  key={libraryError.code + libraryError.message}
                  tone="danger"
                  code={libraryError.code}
                  message={libraryError.message}
                  onDismiss={() => setLibraryError(null)}
                />
              ) : null}
            </>
          )}
        </div>
      </SfDialog>
    </article>
  );
}
