/**
 * 「原地看来路」A3 侧舱内容（S2）。
 *
 * 只展示真实可得字段：
 * - 这一版的交付说明 `W3ArtifactView.summary` 与提交者/时间；
 * - 成果往来记录里用户真实留下的话 `GET /n1/projects/:id/outcomes` 的
 *   `events[]`（requirement 要求 / ask 追问与修改意见）——取不到就如实说没有，绝不编造原话；
 * - 来源会话按钮（真实 `props.openSession`，由壳统一处理 sessionUid / 宿主会话 id）；
 * - 真实版本链：来自 `artifact-versions` 的同一成果版本列表，点版本原地切换查看说明与主审片版本。
 */
import type { ReactElement } from 'react';
import {
  SfChatIcon,
  SfFileIcon,
  SfInfoIcon,
  SfRefreshIcon,
} from '../components/ui/icons.ts';
import { WorksButton, ICON_PROPS, ICON_STYLE } from './worksUi.tsx';
import type { WorksOutcomeRecord } from './worksApi.ts';
import type { WorksOutcomeState } from './WorksPage.tsx';
import {
  formatDateTime,
  resolveWorkPresentation,
  workPresentationInputFromView,
  type W3ArtifactVersionRow,
  type W3ArtifactView,
  type WorkItem,
} from './worksModel.ts';

export type WorksOriginTabId = 'origin' | 'versions';

export interface WorksOriginPanelProps {
  readonly work: WorkItem;
  readonly activeVersion: W3ArtifactVersionRow;
  readonly activeView: W3ArtifactView | null;
  readonly viewPhase: 'idle' | 'loading' | 'ready' | 'error';
  readonly viewError: string;
  readonly outcomeState: WorksOutcomeState | undefined;
  readonly tab: WorksOriginTabId;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onSelectVersion: (deliveryId: string) => void;
  readonly onRetryOutcomes: () => void;
  /** 侧舱内轻量刷新往来原话（真实重新拉取最新 events[]）。 */
  readonly onRefreshOutcomes: () => void;
  readonly onRetryView: () => void;
}

const EVENT_KIND_LABELS: Readonly<Record<string, string>> = {
  requirement: '当时提的要求',
  ask: '当时提的修改意见',
  delivery: '交付记录',
  accept: '收下记录',
  progress: '进展记录',
  nudge: '催办记录',
  blocked: '受阻记录',
  pm_sort: '整理记录',
};

function eventKindLabel(kind: string): string {
  return EVENT_KIND_LABELS[kind] ?? '往来记录';
}

function timestampOf(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function quotesOf(record: WorksOutcomeRecord | null): WorksOutcomeRecord['events'] {
  if (!record) return [];
  return record.events
    .filter(
      (event) =>
        (event.kind === 'requirement' || event.kind === 'ask') && event.text.trim().length > 0,
    )
    .slice()
    .sort((a, b) => timestampOf(a.createdAt) - timestampOf(b.createdAt));
}

function VersionTimeline(props: {
  readonly work: WorkItem;
  readonly activeDeliveryId: string;
  readonly onSelectVersion: (deliveryId: string) => void;
}): ReactElement {
  const { work, activeDeliveryId } = props;
  const ordered = work.versions
    .slice()
    .sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));
  return (
    <div className="sfw-origin-pane" data-testid="sfw-origin-versions">
      <p className="sfw-origin-lead">
        这件作品一共交过 {ordered.length} 个版本，按先后顺序列出；点一个版本就能原地查看它的说明和画面。
      </p>
      <ol className="sfw-origin-timeline" data-testid="sfw-origin-timeline">
        {ordered.map((version) => {
          const current = version.deliveryId === activeDeliveryId;
          const accepted =
            version.accepted === true ||
            (work.acceptedVersionId !== null && work.acceptedVersionId === version.deliveryId);
          return (
            <li key={version.deliveryId} className="sfw-origin-timeline-item">
              <button
                type="button"
                className="sfw-origin-version-btn"
                data-testid="sfw-origin-version-btn"
                data-delivery-id={version.deliveryId}
                data-active={current ? 'true' : 'false'}
                aria-pressed={current}
                onClick={() => props.onSelectVersion(version.deliveryId)}
              >
                <span className="sfw-origin-version-dot" aria-hidden="true" />
                <span className="sfw-origin-version-body">
                  <span className="sfw-origin-version-head">
                    <span className="sfw-origin-version-label">{version.versionLabel}</span>
                    {current ? (
                      <span className="sfw-pill sfw-pill-current" data-testid="sfw-origin-version-current">
                        当前查看
                      </span>
                    ) : null}
                    {accepted ? <span className="sfw-pill sfw-pill-done">已收下</span> : null}
                  </span>
                  <span className="sfw-origin-version-title">
                    {version.title.trim() || work.outcomeName || '未命名作品'}
                  </span>
                  <span className="sfw-origin-version-meta">
                    {version.createdAt ? formatDateTime(version.createdAt) : '时间未记录'}
                    {version.byBotName ? ` · ${version.byBotName}` : ''}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export function WorksOriginPanel(props: WorksOriginPanelProps): ReactElement {
  const {
    work,
    activeVersion,
    activeView,
    viewPhase,
    viewError,
    outcomeState,
    tab,
    openSession,
  } = props;

  if (tab === 'versions') {
    return (
      <VersionTimeline
        work={work}
        activeDeliveryId={activeVersion.deliveryId}
        onSelectVersion={props.onSelectVersion}
      />
    );
  }

  const title = activeView?.title?.trim() || activeVersion.title.trim() || work.outcomeName || '未命名作品';
  const previewTitle =
    activeView && viewPhase === 'ready'
      ? resolveWorkPresentation(workPresentationInputFromView(activeView)).kindLabel
      : null;
  const summary = activeView?.summary?.trim() ?? '';
  const record =
    outcomeState?.phase === 'ready'
      ? outcomeState.records?.find((item) => item.id === work.outcomeId) ?? null
      : null;
  const quotes = quotesOf(record);
  const specText = record?.spec?.trim() ?? '';

  return (
    <div className="sfw-origin-pane" data-testid="sfw-origin-content">
      <div className="sfw-origin-card" data-testid="sfw-origin-summary">
        <div className="sfw-origin-card-head">
          <span className="sfw-origin-card-ico" aria-hidden="true">
            <SfFileIcon size={20} style={ICON_STYLE} />
          </span>
          <div className="sfw-origin-card-text">
            <span className="sfw-origin-work-title" data-testid="sfw-origin-summary-title">
              {title}
            </span>
            <span className="sfw-origin-sub" data-testid="sfw-origin-summary-version">
              {activeVersion.versionLabel}
              {previewTitle ? ` · ${previewTitle}` : ''} · 来自：{work.projectName}
            </span>
          </div>
        </div>
        {viewPhase === 'loading' || viewPhase === 'idle' ? (
          <p className="sfw-origin-note" data-testid="sfw-origin-summary-loading">
            正在读取这一版的说明…
          </p>
        ) : viewPhase === 'error' ? (
          <div className="sfw-origin-error" role="alert" data-testid="sfw-origin-summary-error">
            <span>这一版的说明没有读取成功：{viewError || '请稍后重试'}</span>
            <WorksButton
              variant="secondary"
              size="sm"
              icon={<SfRefreshIcon {...ICON_PROPS} />}
              onClick={props.onRetryView}
              testId="sfw-origin-view-retry"
            >
              重试
            </WorksButton>
          </div>
        ) : (
          <>
            <p className="sfw-origin-note" data-testid="sfw-origin-summary-note">
              {summary || '这一版没有填写交付说明。'}
            </p>
            <p className="sfw-origin-byline">
              {activeView?.byBotName ? `提交者：${activeView.byBotName}` : '提交者未记录'}
              {activeView?.createdAt ? ` · 交付于 ${formatDateTime(activeView.createdAt)}` : ''}
            </p>
          </>
        )}
      </div>

      <section className="sfw-origin-section" aria-label="当时的原话与上下文">
        <div className="sfw-origin-section-head">
          <h3 className="sfw-origin-section-title">当时的原话与上下文</h3>
          <WorksButton
            variant="ghost"
            size="sm"
            icon={<SfRefreshIcon {...ICON_PROPS} />}
            loading={outcomeState?.phase === 'loading'}
            onClick={props.onRefreshOutcomes}
            testId="sfw-origin-outcomes-refresh"
          >
            刷新原话
          </WorksButton>
        </div>
        {outcomeState === undefined || outcomeState.phase === 'loading' ? (
          <p className="sfw-origin-note" data-testid="sfw-origin-outcomes-loading">
            正在翻找这项成果的往来记录…
          </p>
        ) : outcomeState.phase === 'error' ? (
          <div className="sfw-origin-error" role="alert" data-testid="sfw-origin-outcomes-error">
            <span>往来记录没有读取成功：{outcomeState.message || '请稍后重试'}</span>
            <WorksButton
              variant="secondary"
              size="sm"
              icon={<SfRefreshIcon {...ICON_PROPS} />}
              onClick={props.onRetryOutcomes}
              testId="sfw-origin-outcomes-retry"
            >
              重试
            </WorksButton>
          </div>
        ) : quotes.length > 0 ? (
          <ul className="sfw-origin-quotes" data-testid="sfw-origin-quotes">
            {quotes.map((quote) => (
              <li key={quote.id} className="sfw-origin-quote" data-testid="sfw-origin-quote">
                <p className="sfw-origin-quote-text">{quote.text}</p>
                <p className="sfw-origin-quote-meta">
                  {eventKindLabel(quote.kind)}
                  {quote.timecodeSec !== null && Number.isFinite(quote.timecodeSec)
                    ? ` · 第 ${Math.max(0, Math.round(quote.timecodeSec))} 秒`
                    : ''}
                  {quote.createdAt ? ` · ${formatDateTime(quote.createdAt)}` : ''}
                </p>
              </li>
            ))}
          </ul>
        ) : specText ? (
          <blockquote className="sfw-origin-quote" data-testid="sfw-origin-spec-quote">
            <p className="sfw-origin-quote-text">{specText}</p>
            <p className="sfw-origin-quote-meta">这项成果的原始需求 · 来自成果记录</p>
          </blockquote>
        ) : (
          <p className="sfw-origin-note" data-testid="sfw-origin-no-quotes">
            这项成果还没有留下要求或追问的原话记录。
          </p>
        )}
      </section>

      <section className="sfw-origin-section" aria-label="来源会话">
        <h3 className="sfw-origin-section-title">来源会话</h3>
        {activeView?.bySessionUid ? (
          openSession ? (
            <div className="sfw-origin-session-row">
              <WorksButton
                variant="secondary"
                size="sm"
                icon={<SfChatIcon {...ICON_PROPS} />}
                onClick={() => openSession(activeView.bySessionUid!)}
                testId="sfw-origin-open-session"
              >
                打开来源会话查看当时对话
              </WorksButton>
              <span className="sfw-origin-byline">会打开产生这一版的真实会话。</span>
            </div>
          ) : (
            <p className="sfw-origin-note" data-testid="sfw-origin-session-unavailable">
              这一版记录了来源会话，但当前入口没有连接会话打开能力。
            </p>
          )
        ) : (
          <p className="sfw-origin-note" data-testid="sfw-origin-session-none">
            {viewPhase === 'ready'
              ? '这一版没有记录来源会话。'
              : viewPhase === 'error'
                ? '这一版的说明没有读取成功，暂时无法确认来源会话；请先重试上面的读取。'
                : '这一版的来源会话要等说明读取完成后才能确认。'}
          </p>
        )}
      </section>

      <p className="sfw-origin-footnote">
        <SfInfoIcon {...ICON_PROPS} />
        <span>上面的话来自这项成果的真实往来记录；没有原文时只如实说明，不补写引语。</span>
      </p>
    </div>
  );
}
