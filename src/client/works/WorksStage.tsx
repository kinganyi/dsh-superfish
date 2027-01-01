/**
 * 单作品多形态舞台（纯展示组件，不自行发任何网络请求）。
 *
 * 统一职责：
 *  - 顶部标题行：真实标题 + 大白话类型徽标 + 版本签 + 真实版本切换材质签（onSelectVersion，禁用原生 select）；
 *  - 未生成快照时给出诚实的快照条与「生成快照」真动作（不再让批注提交裸撞 409）；
 *  - 非原生预览原样展示 `notice`（数据诚实硬约束）；
 *  - 按 `resolveWorkPresentation` 的 `mode` 渲染对应默认预设主体；
 *  - 已有批注列表（数据为空时不显示空表格噪音）；
 *  - 统一批注弹窗（SfDialog composer）：不挤占舞台与底部验收操作，等待 `onSubmitAnnotation` 真实结果后才提示已提交；
 *    没有回调时明确提示「当前仅预览展示，批注请在作品验收面板提交」；
 *  - 底部验收动作：只有传入 `onAcceptVersion` 才渲染「收下这一版」并 await 真结果；
 *    否则有 `onGoField` 时诚实写「去现场验收这件作品」。
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import {
  SfAlertIcon,
  SfChatIcon,
  SfCheckIcon,
  SfCloseIcon,
  SfExternalLinkIcon,
  SfFileIcon,
  SfInfoIcon,
  SfPlusIcon,
  SfRefreshIcon,
  SfSendIcon,
} from '../components/ui/icons.ts';
import { FocusCorners } from '../components/scenes/index.ts';
import { SfDialog } from '../components/ui/SfDialog.tsx';
import { SfTextarea } from '../components/ui/SfTextarea.tsx';
import { WorksButton, ICON_PROPS, ICON_STYLE } from './worksUi.tsx';
import {
  ArchiveBody,
  AudioBody,
  BareLinkBody,
  ImageBody,
  LinkBody,
  OfficeBody,
  PdfBody,
  SpreadsheetBody,
  TextBody,
  VideoBody,
  type ComposerRequest,
} from './WorksModes.tsx';
import { useWorksStyles } from './worksStyles.ts';
import {
  annotationStatusLabel,
  describeAnnotationAnchor,
  formatBytes,
  formatDateTime,
  resolveWorkPresentation,
  utf8ByteLength,
  type W3AnnotationView,
  type W3ArtifactVersionRow,
  type WorkEmptySnapshotPresentation,
  type WorkGenericFallbackPresentation,
  type WorkMetadataFallbackPresentation,
  type WorkMode,
  type WorkPresentation,
  type WorkPresentationSource,
} from './worksModel.ts';

export interface WorksAnnotationDraft {
  readonly body: string;
  readonly anchor: unknown;
  readonly mode?: WorkMode;
  readonly summary?: string;
  readonly quote?: string;
}

export interface WorksStageProps {
  /** 未提供 presentation 时，用作品条目/预览 payload 现算默认预设。 */
  readonly input?: WorkPresentationSource;
  readonly presentation?: WorkPresentation;
  readonly versions?: readonly W3ArtifactVersionRow[];
  readonly activeDeliveryId?: string;
  readonly onSelectVersion?: (deliveryId: string) => void;
  readonly annotations?: readonly W3AnnotationView[];
  readonly onSubmitAnnotation?: (draft: WorksAnnotationDraft) => Promise<void> | void;
  readonly onGenerateSnapshot?: () => Promise<void> | void;
  readonly onAcceptVersion?: () => Promise<void> | void;
  readonly onGoField?: () => void;
  readonly isAccepted?: boolean;
  /** 这一版是否已有不可变快照；false 时在舞台顶部提示并给出生成快照真动作。 */
  readonly hasSnapshot?: boolean;
  /** 页面是否处于激活页签；false 时暂停视频/音频播放（不卸载子树、不丢草稿）。 */
  readonly active?: boolean;
  /** 生成快照失败或未生成时，可打开来源会话把意见直接发给伙伴（真实 openSession 回调）。 */
  readonly onOpenSourceSession?: () => void;
}

/**
 * 批注框状态：除了展示请求本身，还记录打开时所属的版本与形态。
 * 只有当前版本（deliveryId）真的换成别的版本、或形态确实变化时才关闭并清草稿；
 * 同一版本内标题/元数据慢一拍落地（或挂载后的首次 effect 晚于用户点击执行）绝不冲掉正在写的批注。
 */
interface ComposerState extends ComposerRequest {
  readonly deliveryId: string | null;
  readonly mode: WorkMode;
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}

function generalRequest(view: WorkPresentation): ComposerRequest | null {
  switch (view.mode) {
    case 'image':
      return {
        title: '对整张图片提修改意见',
        anchor: { kind: 'rect', x: 0, y: 0, w: 1, h: 1 },
        summary: '整张图片',
        source: 'general',
      };
    case 'text': {
      const bytes = utf8ByteLength(view.text);
      return {
        title: '对全文提修改意见',
        anchor: { kind: 'text', start: 0, end: bytes },
        summary: `全文（${bytes} 字节）`,
        source: 'general',
      };
    }
    case 'office':
      return {
        title: '对这份文档提修改意见',
        anchor: { kind: 'text', start: 0, end: view.sizeBytes ?? 0 },
        summary: '整个文档',
        source: 'general',
      };
    case 'pdf': {
      if (view.pageCount !== null && view.pageCount < 1) return null;
      return {
        title: '对这份 PDF 提修改意见',
        anchor: { kind: 'page', page: 1 },
        summary: '第 1 页',
        source: 'general',
      };
    }
    case 'spreadsheet': {
      const first = view.sheets[0];
      if (!first) return null;
      return {
        title: '对这份表格提修改意见',
        anchor: { kind: 'table_cell', sheet: first.name, cell: 'A1' },
        summary: `表格 ${first.name}!A1`,
        source: 'general',
      };
    }
    case 'archive':
      return {
        title: '对这个压缩包提修改意见',
        anchor: { kind: 'text', start: 0, end: view.sizeBytes ?? 0 },
        summary: '整个压缩包',
        source: 'general',
      };
    case 'metadata-fallback':
      return {
        title: '对这个文件提修改意见',
        anchor: { kind: 'text', start: 0, end: view.sizeBytes ?? 0 },
        summary: '整个文件',
        source: 'general',
      };
    case 'generic-fallback':
      return {
        title: '对这个作品提修改意见',
        anchor: { kind: 'text', start: 0, end: view.sizeBytes ?? 0 },
        summary: '整个作品',
        source: 'general',
      };
    default:
      return null;
  }
}

function EmptySnapshotBody(props: {
  readonly view: WorkEmptySnapshotPresentation;
  readonly onGenerateSnapshot?: () => Promise<void> | void;
}): ReactElement {
  const { view, onGenerateSnapshot } = props;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setError('');
  }, [view.notice]);

  const run = async (): Promise<void> => {
    if (!onGenerateSnapshot || busy) return;
    setBusy(true);
    setError('');
    try {
      await onGenerateSnapshot();
    } catch (cause) {
      setError(errorText(cause, '生成快照没有成功，请稍后重试'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sfw-stage-body">
      <div className="sfw-empty-snapshot" data-testid="sfw-empty-snapshot">
        <span className="sfw-empty-snapshot-ico" aria-hidden="true">
          <SfFileIcon size={26} style={ICON_STYLE} />
        </span>
        <div className="sfw-empty-snapshot-title">这一版还没有不可变快照</div>
        <p className="sfw-empty-snapshot-reason" role="note" data-testid="sfw-notice">{view.notice}</p>
        <p className="sfw-empty-snapshot-desc">生成快照后内容固定，可预览和批注。</p>
        {onGenerateSnapshot ? (
          <WorksButton
            variant="primary"
            icon={<SfPlusIcon {...ICON_PROPS} />}
            loading={busy}
            onClick={() => void run()}
            testId="sfw-generate-snapshot"
          >
            {busy ? '正在生成快照…' : '生成快照'}
          </WorksButton>
        ) : (
          <p className="sfw-honest-note" data-testid="sfw-snapshot-unavailable">
            当前仅预览展示，请在作品验收面板生成快照。
          </p>
        )}
        {error ? (
          <p className="sfw-error-inline" role="alert" data-testid="sfw-snapshot-error">{error}</p>
        ) : null}
      </div>
    </div>
  );
}

function MetadataFallbackBody(props: { readonly view: WorkMetadataFallbackPresentation }): ReactElement {
  const { view } = props;
  const sha = view.sha256 ?? '';
  return (
    <div className="sfw-stage-body">
      <div className="sfw-fallback-card" data-testid="sfw-fallback-card">
        <div className="sfw-row">
          <SfFileIcon size={20} style={ICON_STYLE} />
          <span className="sfw-section-title">文件元信息</span>
        </div>
        <dl className="sfw-meta-grid">
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">文件名</dt>
            <dd className="sfw-meta-val" data-testid="sfw-fallback-name">{view.fileName}</dd>
          </div>
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">格式</dt>
            <dd className="sfw-meta-val" data-testid="sfw-fallback-format">
              {view.format || view.mime || '未知格式'}
            </dd>
          </div>
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">大小</dt>
            <dd className="sfw-meta-val" data-testid="sfw-fallback-size">{formatBytes(view.sizeBytes)}</dd>
          </div>
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">文件指纹</dt>
            <dd
              className="sfw-meta-val sfw-mono"
              data-testid="sfw-fallback-hash"
              title={sha || undefined}
            >
              {sha ? `${sha.slice(0, 12)}…` : '未提供'}
            </dd>
          </div>
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">提交者</dt>
            <dd className="sfw-meta-val" data-testid="sfw-fallback-author">{view.author || '未记录'}</dd>
          </div>
          <div className="sfw-meta-row">
            <dt className="sfw-meta-key">提交时间</dt>
            <dd className="sfw-meta-val">{view.createdAt ? formatDateTime(view.createdAt) : '未记录'}</dd>
          </div>
        </dl>
        <div className="sfw-fallback-actions">
          {view.url ? (
            <a
              className="sfw-btn sfw-btn-primary"
              href={view.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="sfw-fallback-open"
            >
              <SfExternalLinkIcon {...ICON_PROPS} />
              <span className="sfw-btn-label">打开或下载原文件</span>
            </a>
          ) : (
            <span className="sfw-meta-muted">当前版本没有可下载的原文件地址。</span>
          )}
        </div>
      </div>
    </div>
  );
}

function GenericFallbackBody(props: { readonly view: WorkGenericFallbackPresentation }): ReactElement {
  const { view } = props;
  return (
    <div className="sfw-stage-body">
      <div className="sfw-missing" data-testid="sfw-generic-missing">
        <SfInfoIcon {...ICON_PROPS} />
        <span>
          暂不支持内置预览{view.rawKind ? `（${view.rawKind}）` : ''}，请打开原文件查看
        </span>
      </div>
      {view.url ? (
        <div className="sfw-row">
          <a
            className="sfw-btn sfw-btn-secondary"
            href={view.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            <SfExternalLinkIcon {...ICON_PROPS} />
            <span className="sfw-btn-label">打开原文件</span>
          </a>
        </div>
      ) : null}
    </div>
  );
}

function AnnotationList(props: { readonly annotations: readonly W3AnnotationView[] }): ReactElement {
  return (
    <section className="sfw-ann-list" aria-label="已有批注" data-testid="sfw-annotations">
      <h3 className="sfw-section-title">已有批注（{props.annotations.length}）</h3>
      <ul className="sfw-ann-items">
        {props.annotations.map((annotation) => (
          <li key={annotation.annotationId} className="sfw-ann-item" data-testid="sfw-annotation-item">
            <div className="sfw-ann-head">
              <span className="sfw-ann-anchor" data-testid="sfw-ann-anchor">
                {describeAnnotationAnchor(annotation.anchor)}
              </span>
              <span
                className={`sfw-ann-status sfw-ann-${annotation.verdict}`}
                data-testid="sfw-ann-status"
                data-verdict={annotation.verdict}
              >
                {annotationStatusLabel(annotation)}
              </span>
            </div>
            <p className="sfw-ann-body">{annotation.body}</p>
            <div className="sfw-ann-meta">
              {annotation.actor}
              {annotation.createdAt ? ` · ${formatDateTime(annotation.createdAt)}` : ''}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function WorksStage(props: WorksStageProps): ReactElement {
  useWorksStyles();
  const view = useMemo<WorkPresentation>(
    () => props.presentation ?? resolveWorkPresentation(props.input ?? {}),
    [props.presentation, props.input],
  );
  const currentDeliveryId = props.activeDeliveryId ?? null;
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const composerRef = useRef<ComposerState | null>(null);
  composerRef.current = composer;
  const lastDeliveryIdRef = useRef<string | null>(currentDeliveryId);
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [submitSuccess, setSubmitSuccess] = useState('');
  const [acceptBusy, setAcceptBusy] = useState(false);
  const [acceptError, setAcceptError] = useState('');
  const [snapshotBusy, setSnapshotBusy] = useState(false);
  const [snapshotError, setSnapshotError] = useState('');

  // 真正切到另一个版本，或同一版本形态发生变化（如补建快照后由待快照变成图片）时，
  // 旧批注框的锚点/归属已不再匹配 → 关闭并清理草稿与旧错误。
  // 不监听 view.title：同版本内文案/元数据异步落地不得把用户刚打开的批注框与草稿冲掉。
  useEffect(() => {
    const versionChanged = lastDeliveryIdRef.current !== currentDeliveryId;
    if (versionChanged) lastDeliveryIdRef.current = currentDeliveryId;
    const active = composerRef.current;
    const composerTargetChanged =
      active !== null &&
      (active.deliveryId !== currentDeliveryId || active.mode !== view.mode);
    if (!versionChanged && !composerTargetChanged) return;
    composerRef.current = null;
    setComposer(null);
    setDraft('');
    setSubmitError('');
    setSubmitSuccess('');
    setAcceptError('');
    setSnapshotError('');
  }, [currentDeliveryId, view.mode]);

  const openComposer = (request: ComposerRequest): void => {
    const next: ComposerState = {
      ...request,
      deliveryId: currentDeliveryId,
      mode: view.mode,
    };
    composerRef.current = next;
    setComposer(next);
    setDraft('');
    setSubmitError('');
    setSubmitSuccess('');
  };

  const closeComposer = (): void => {
    if (submitting) return;
    composerRef.current = null;
    setComposer(null);
    setDraft('');
    setSubmitError('');
  };

  const handleSubmit = async (): Promise<void> => {
    if (!composer || submitting) return;
    if (!props.onSubmitAnnotation) {
      setSubmitError('当前仅预览展示，批注请在作品验收面板提交');
      return;
    }
    const body = draft.trim();
    if (!body) {
      setSubmitError('请先写下意见内容');
      return;
    }
    setSubmitting(true);
    setSubmitError('');
    setSubmitSuccess('');
    try {
      await props.onSubmitAnnotation({
        body,
        anchor: composer.anchor,
        mode: composer.mode,
        summary: composer.summary,
        ...(composer.quote ? { quote: composer.quote } : {}),
      });
      composerRef.current = null;
      setDraft('');
      setComposer(null);
      setSubmitSuccess('意见已提交');
    } catch (error) {
      setSubmitError(errorText(error, '提交失败，请稍后重试'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleAccept = async (): Promise<void> => {
    if (!props.onAcceptVersion || acceptBusy) return;
    setAcceptBusy(true);
    setAcceptError('');
    try {
      await props.onAcceptVersion();
    } catch (error) {
      setAcceptError(errorText(error, '收下这一版没有成功，请稍后重试'));
    } finally {
      setAcceptBusy(false);
    }
  };

  const handleSnapshotFromBar = async (): Promise<void> => {
    if (!props.onGenerateSnapshot || snapshotBusy) return;
    setSnapshotBusy(true);
    setSnapshotError('');
    try {
      await props.onGenerateSnapshot();
    } catch (error) {
      setSnapshotError(errorText(error, '生成快照没有成功，请稍后重试'));
    } finally {
      setSnapshotBusy(false);
    }
  };

  const versions = props.versions ?? [];
  const accepted = props.isAccepted === true;
  const general = generalRequest(view);
  const canAcceptAction = !accepted && (props.onAcceptVersion !== undefined || props.onGoField !== undefined);
  const footerVisible = canAcceptAction || general !== null;

  let body: ReactElement;
  switch (view.mode) {
    case 'empty-snapshot':
      body = <EmptySnapshotBody view={view} onGenerateSnapshot={props.onGenerateSnapshot} />;
      break;
    case 'metadata-fallback':
      body = <MetadataFallbackBody view={view} />;
      break;
    case 'bare-link':
      body = <BareLinkBody view={view} openComposer={openComposer} />;
      break;
    case 'link':
      body = <LinkBody view={view} openComposer={openComposer} />;
      break;
    case 'image':
      body = <ImageBody view={view} openComposer={openComposer} />;
      break;
    case 'video':
      body = <VideoBody view={view} openComposer={openComposer} active={props.active} />;
      break;
    case 'audio':
      body = <AudioBody view={view} openComposer={openComposer} active={props.active} />;
      break;
    case 'text':
      body = <TextBody view={view} openComposer={openComposer} />;
      break;
    case 'office':
      body = <OfficeBody view={view} />;
      break;
    case 'pdf':
      body = <PdfBody view={view} />;
      break;
    case 'spreadsheet':
      body = <SpreadsheetBody view={view} />;
      break;
    case 'archive':
      body = <ArchiveBody view={view} />;
      break;
    case 'generic-fallback':
      body = <GenericFallbackBody view={view} />;
      break;
  }

  return (
    <section
      className={`sfw-stage sfw-stage-${view.mode}`}
      data-testid="sfw-stage"
      data-mode={view.mode}
      aria-label="作品舞台"
    >
      <header className="sfw-stage-head">
        <div className="sfw-stage-title-row">
          <h2 className="sfw-stage-title" data-testid="sfw-stage-title">{view.title}</h2>
          <span
            className={`sfw-kind-badge sfw-kind-${view.mode}`}
            data-testid="sfw-kind-badge"
            data-kind={view.mode}
          >
            {view.kindLabel}
          </span>
          {view.versionLabel ? (
            <span className="sfw-version-tag" data-testid="sfw-version-tag">{view.versionLabel}</span>
          ) : null}
          {accepted ? (
            <span className="sfw-accepted-tag" data-testid="sfw-accepted-tag">
              <SfCheckIcon {...ICON_PROPS} />
              已收下
            </span>
          ) : null}
        </div>
        {versions.length > 0 ? (
          <div className="sfw-stage-tools">
            <div
              className="sfw-version-strip"
              role="group"
              aria-label="切换作品版本"
              data-testid="sfw-version-strip"
            >
              {versions.map((version) => {
                const current = version.deliveryId === props.activeDeliveryId;
                return (
                  <button
                    key={version.deliveryId}
                    type="button"
                    className="sfw-version-chip"
                    data-testid="sfw-version-chip"
                    data-delivery-id={version.deliveryId}
                    data-active={current ? 'true' : 'false'}
                    aria-pressed={current}
                    title={`${version.versionLabel} · ${version.title}`}
                    disabled={!props.onSelectVersion}
                    onClick={() => {
                      if (!current) props.onSelectVersion?.(version.deliveryId);
                    }}
                  >
                    <span className="sfw-version-chip-label">{version.versionLabel}</span>
                    {version.accepted ? (
                      <SfCheckIcon size={14} strokeWidth={1.8} />
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}
      </header>

      {props.hasSnapshot === false && view.mode !== 'empty-snapshot' ? (
        <div className="sfw-snapshot-bar" role="note" data-testid="sfw-snapshot-bar">
          <SfInfoIcon {...ICON_PROPS} />
          <span className="sfw-snapshot-text">
            这一版还没有生成不可变快照，提交意见时会自动补建。
          </span>
          {props.onGenerateSnapshot ? (
            <WorksButton
              variant="secondary"
              size="sm"
              icon={<SfRefreshIcon {...ICON_PROPS} />}
              loading={snapshotBusy}
              onClick={() => void handleSnapshotFromBar()}
              testId="sfw-snapshot-bar-generate"
            >
              {snapshotBusy ? '正在生成快照…' : '生成快照'}
            </WorksButton>
          ) : null}
          {snapshotError ? (
            <p className="sfw-error-inline" role="alert" data-testid="sfw-snapshot-bar-error">
              {snapshotError}
            </p>
          ) : null}
        </div>
      ) : null}

      {view.notice && view.mode !== 'empty-snapshot' ? (
        <div className="sfw-notice" role="note" data-testid="sfw-notice">
          <SfAlertIcon {...ICON_PROPS} />
          <span>{view.notice}</span>
        </div>
      ) : null}

      <div className="sfw-stage-mat" data-testid="sfw-stage-mat">
        <FocusCorners inset={10} active pulseKey={`${view.mode}:${props.activeDeliveryId ?? ''}`} />
        {body}
      </div>

      {props.annotations && props.annotations.length > 0 ? (
        <AnnotationList annotations={props.annotations} />
      ) : null}

      {submitSuccess ? (
        <p className="sfw-ok-inline" role="status" data-testid="sfw-submit-ok">
          <SfCheckIcon {...ICON_PROPS} />
          {submitSuccess}
        </p>
      ) : null}

      {composer ? (
        <SfDialog
          open
          modal={false}
          layoutKind="editor"
          width={560}
          title={<span data-testid="sfw-composer-title">{composer.title}</span>}
          onClose={() => closeComposer()}
          onRequestClose={() => !submitting}
          className="sfw-dialog-scope"
          panelClassName="sfw-composer-dialog"
          data-testid="sfw-composer-dialog"
          footer={
            props.onSubmitAnnotation ? (
              <>
                <WorksButton
                  variant="ghost"
                  icon={<SfCloseIcon {...ICON_PROPS} />}
                  disabled={submitting}
                  onClick={closeComposer}
                  testId="sfw-composer-cancel"
                >
                  取消
                </WorksButton>
                <WorksButton
                  variant="primary"
                  icon={<SfSendIcon {...ICON_PROPS} />}
                  loading={submitting}
                  onClick={() => void handleSubmit()}
                  testId="sfw-composer-submit"
                >
                  {submitting ? '正在提交…' : '提交意见'}
                </WorksButton>
              </>
            ) : (
              <WorksButton
                variant="ghost"
                icon={<SfCloseIcon {...ICON_PROPS} />}
                onClick={closeComposer}
                testId="sfw-composer-cancel"
              >
                关闭
              </WorksButton>
            )
          }
        >
          <section className="sfw-composer" data-testid="sfw-composer" aria-label="作品批注">
            <div className="sfw-composer-anchor" data-testid="sfw-composer-anchor">{composer.summary}</div>
            {composer.quote ? <blockquote className="sfw-quote">{composer.quote}</blockquote> : null}
            {props.onSubmitAnnotation ? (
              <>
                <SfTextarea
                  className="sfw-textarea"
                  aria-label="批注内容"
                  data-testid="sfw-composer-body"
                  rows={3}
                  value={draft}
                  placeholder="写下这一处的意见"
                  onChange={(event) => setDraft(event.target.value)}
                />
                {submitError ? (
                  <p className="sfw-error-inline" role="alert" data-testid="sfw-composer-error">
                    {submitError}
                  </p>
                ) : null}
                {submitError && props.onOpenSourceSession ? (
                  <div className="sfw-row">
                    <WorksButton
                      variant="secondary"
                      size="sm"
                      icon={<SfChatIcon {...ICON_PROPS} />}
                      onClick={props.onOpenSourceSession}
                      testId="sfw-composer-open-session"
                    >
                      打开来源会话把意见发给伙伴
                    </WorksButton>
                  </div>
                ) : null}
              </>
            ) : (
              <p className="sfw-honest-note" role="note" data-testid="sfw-annotation-unavailable">
                当前仅预览展示，批注请在作品验收面板提交
              </p>
            )}
          </section>
        </SfDialog>
      ) : null}

      {footerVisible ? (
        <footer className="sfw-stage-foot" data-testid="sfw-stage-foot">
          <div className="sfw-accept-block">
            <div className="sfw-row">
              {canAcceptAction ? (
                props.onAcceptVersion ? (
                  <WorksButton
                    variant="primary"
                    icon={<SfCheckIcon {...ICON_PROPS} />}
                    loading={acceptBusy}
                    onClick={() => void handleAccept()}
                    testId="sfw-accept-version"
                  >
                    {acceptBusy ? '正在收下…' : '收下这一版'}
                  </WorksButton>
                ) : (
                  <WorksButton
                    variant="secondary"
                    icon={<SfExternalLinkIcon {...ICON_PROPS} />}
                    onClick={props.onGoField}
                    testId="sfw-go-field-accept"
                  >
                    去现场验收这件作品
                  </WorksButton>
                )
              ) : null}
              {general ? (
                <WorksButton
                  variant="secondary"
                  icon={<SfChatIcon {...ICON_PROPS} />}
                  onClick={() => openComposer(general)}
                  testId="sfw-general-annotate"
                >
                  提修改意见
                </WorksButton>
              ) : null}
            </div>
            {acceptError ? (
              <p className="sfw-error-inline" role="alert" data-testid="sfw-accept-error">
                {acceptError}
              </p>
            ) : null}
          </div>
        </footer>
      ) : null}
    </section>
  );
}
