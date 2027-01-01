/**
 * 「全部作品」 lens — this space's outcome gallery in real data (`src/client/field/FieldWorksLens.tsx`).
 *
 * One framed card per outcome (not per version row). Each card offers 「聚焦到推进台」
 * (in-place lens switch to the review stage with this outcome selected) and 「原地看来路」
 * (non-blocking A3 `InspectionPanel` with the real version chain + provenance text).
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import { SfButton } from "../components/ui/index.ts";
import {
  SfArrowRightIcon,
  SfBookIcon,
  SfFileIcon,
  SfImageIcon,
  SfLinkIcon,
  SfPlayIcon,
} from "../components/ui/icons.ts";
import { InspectionPanel } from "../components/scenes/index.ts";
import { UI_RESHAPE_ART_URLS } from "../agent/home/portrait/assets/manifest.ts";
import {
  acceptedVersionIdOf,
  artifactKey,
  defaultVersionId,
  eventLabel,
  findW3Outcome,
  formatDateTime,
  outcomeStatusLabel,
  outcomeStatusTone,
  versionChipLabel,
  versionKindLabel,
} from "./fieldModel.ts";
import type {
  FieldArtifactRegistry,
  FieldProject,
  FieldSpaceActions,
  N1OutcomeItem,
  W3OutcomeVersions,
} from "./types.ts";

export interface FieldWorksLensProps {
  readonly project: FieldProject;
  readonly outcomes: readonly N1OutcomeItem[];
  readonly artifacts: readonly W3OutcomeVersions[];
  readonly registry: FieldArtifactRegistry;
  readonly actions: FieldSpaceActions;
  readonly isActive: boolean;
  readonly onGoWorks?: (artifactId?: string) => void;
  readonly openSession?: (sessionIdOrUid: string) => void;
}

function kindIcon(kind: string): ReactElement {
  switch (kind) {
    case "image":
      return <SfImageIcon size={22} strokeWidth={1.5} />;
    case "video":
      return <SfPlayIcon size={22} strokeWidth={1.5} />;
    case "audio":
      return <SfPlayIcon size={22} strokeWidth={1.5} />;
    case "link":
      return <SfLinkIcon size={22} strokeWidth={1.5} />;
    case "text":
      return <SfBookIcon size={22} strokeWidth={1.5} />;
    default:
      return <SfFileIcon size={22} strokeWidth={1.5} />;
  }
}

interface WorkCardProps {
  readonly project: FieldProject;
  readonly outcome: N1OutcomeItem;
  readonly w3: W3OutcomeVersions | null;
  readonly index: number;
  readonly registry: FieldArtifactRegistry;
  readonly actions: FieldSpaceActions;
  readonly isActive: boolean;
  readonly onOpenOrigin: (outcomeId: string) => void;
  readonly onFocus: (outcome: N1OutcomeItem, versionId: string | null) => void;
}

function FieldWorkCard(props: WorkCardProps): ReactElement {
  const { project, outcome, w3, index, registry, actions, isActive } = props;
  const coverId = defaultVersionId(outcome, w3);
  const cover = outcome.versions.find((v) => v.id === coverId) ?? null;
  const coverIndex = cover ? outcome.versions.findIndex((v) => v.id === cover.id) : 0;
  const key = coverId ? artifactKey(project.id, coverId) : "";
  const view = key ? registry.views[key] ?? null : null;
  const coverKind = view?.preview.kind ?? (cover ? (cover.kind === "file" ? "fallback" : cover.kind) : "none");
  const accepted = acceptedVersionIdOf(outcome, w3);

  const imageUrl = coverKind === "image" && view?.preview.url ? view.preview.url : null;
  const title = outcome.name || "未命名成果";
  const initial = Array.from(title.trim())[0] ?? "作";

  return (
    <article
      className="sf-field-work"
      data-work-id={outcome.id}
      data-outcome-id={outcome.id}
      style={{ marginTop: index % 2 === 1 ? 20 : 0 }}
    >
      <div className={`sf-field-work-mat${imageUrl ? "" : " is-paper"}`} aria-hidden="true">
        {imageUrl ? (
          <img src={imageUrl} alt="" />
        ) : (
          <>
            <span style={{ display: "inline-flex", color: "var(--fld-blue)" }}>{kindIcon(cover ? cover.kind : "file")}</span>
            <span className="sf-field-work-initial">{initial}</span>
            <span className="sf-field-work-caption">{cover ? versionKindLabel(cover.kind) : "还没有交付版本"}</span>
          </>
        )}
      </div>
      <div className="sf-field-work-title-row">
        <h3 className="sf-field-work-title">{title}</h3>
        <span className="sf-field-badge" data-tone={outcomeStatusTone(outcome.status)}>
          {outcomeStatusLabel(outcome.status)}
        </span>
      </div>
      <div className="sf-field-work-meta">
        <span>{outcome.versions.length} 个版本</span>
        {cover ? <span>最新 {versionChipLabel(cover, coverIndex)} · {formatDateTime(cover.createdAt)}</span> : <span>暂无版本</span>}
        {accepted ? <span>已定稿</span> : null}
      </div>
      <div className="sf-field-work-actions">
        <SfButton
          id={`field-origin-btn-${outcome.id}`}
          size="sm"
          variant="secondary"
          onClick={() => props.onOpenOrigin(outcome.id)}
        >
          原地看来路
        </SfButton>
        <SfButton
          id={`field-focus-btn-${outcome.id}`}
          size="sm"
          variant="secondary"
          icon={<SfArrowRightIcon size={15} strokeWidth={1.5} />}
          onClick={() => props.onFocus(outcome, coverId)}
        >
          聚焦到推进台
        </SfButton>
      </div>
    </article>
  );
}

const MAX_PARALLEL_COVER_VIEWS = 4;

export function FieldWorksLens(props: FieldWorksLensProps): ReactElement {
  const { project, outcomes, artifacts, registry, actions, isActive } = props;
  const [originId, setOriginId] = useState<string | null>(null);
  const [originTab, setOriginTab] = useState<string>("chain");

  // L-04: load missing cover previews in bounded batches (never one request per card at once).
  // Each registry update re-runs this effect and starts the next batch (still at most 4 in flight).
  useEffect(() => {
    if (!isActive) return;
    const requested: { readonly key: string; readonly deliveryId: string }[] = [];
    for (const outcome of outcomes) {
      const coverId = defaultVersionId(outcome, findW3Outcome(artifacts, outcome.id));
      if (coverId) requested.push({ key: artifactKey(project.id, coverId), deliveryId: coverId });
    }
    const inFlight = requested.filter((item) => registry.loading[item.key]).length;
    const slots = MAX_PARALLEL_COVER_VIEWS - inFlight;
    if (slots <= 0) return;
    const missing = requested.filter(
      (item) => !registry.views[item.key] && !registry.errors[item.key] && !registry.loading[item.key],
    );
    for (const item of missing.slice(0, slots)) {
      void actions.ensureView(project.id, item.deliveryId);
    }
  }, [isActive, project.id, outcomes, artifacts, registry, actions]);

  const originOutcome = useMemo(
    () => (originId ? outcomes.find((o) => o.id === originId) ?? null : null),
    [originId, outcomes],
  );

  const focusOnStage = (outcome: N1OutcomeItem, versionId: string | null): void => {
    actions.guardedPatchLocal((prev) => ({
      sceneTab: "active",
      selectedOutcomeId: outcome.id,
      ...(versionId
        ? { selectedVersionByOutcome: { ...prev.selectedVersionByOutcome, [outcome.id]: versionId } }
        : {}),
    }));
    setOriginId(null);
  };

  const originW3 = originOutcome ? findW3Outcome(artifacts, originOutcome.id) : null;
  const originAccept = originOutcome ? acceptedVersionIdOf(originOutcome, originW3) : null;
  const originVersions = originOutcome?.versions ?? [];
  const originLatest = [...originVersions].reverse()[0] ?? null;
  const originSummary = (originLatest?.summary || "").trim();
  const originEvents = originOutcome
    ? [...originOutcome.events].sort((a, b) => {
        const ta = Date.parse(a.createdAt);
        const tb = Date.parse(b.createdAt);
        return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
      })
    : [];

  return (
    <section aria-label="本现场全部作品" data-allworks-space={project.id}>
      <div className="sf-field-gallery-head">
        <div className="sf-field-lib-title-row">
          <h2 className="sf-field-gallery-title">本现场全部作品</h2>
          <span className="sf-field-gallery-sub">
            {outcomes.length} 件成果 · 全部诞生自「{project.name}」
          </span>
        </div>
        <span className="sf-field-gallery-sub">只陈列本现场成果，不含参考资料</span>
      </div>

      {outcomes.length === 0 ? (
        <div className="sf-field-empty-card">
          <span className="sf-field-art-icon">{kindIcon("file")}</span>
          <strong>这个现场还没有成果</strong>
          <span>到「正在推进」提出第一条成果需求，伙伴交付后会在这里装裱成画面的。</span>
          <SfButton
            size="sm"
            variant="secondary"
            onClick={() => actions.guardedPatchLocal({ sceneTab: "active" })}
          >
            去「正在推进」看看
          </SfButton>
        </div>
      ) : (
        <div className="sf-field-gallery">
          {outcomes.map((outcome, index) => (
            <FieldWorkCard
              key={outcome.id}
              project={project}
              outcome={outcome}
              w3={findW3Outcome(artifacts, outcome.id)}
              index={index}
              registry={registry}
              actions={actions}
              isActive={isActive}
              onOpenOrigin={(id) => {
                setOriginTab("chain");
                setOriginId(id);
              }}
              onFocus={focusOnStage}
            />
          ))}
        </div>
      )}

      <div className="sf-field-gallery-foot">
        <button
          type="button"
          id="field-to-library"
          className="sf-field-more-btn"
          onClick={() => props.onGoWorks?.()}
        >
          去作品库看全部现场的作品 →
        </button>
      </div>

      <InspectionPanel
        open={originOutcome !== null}
        onClose={() => setOriginId(null)}
        title={originOutcome?.name ?? "作品来路"}
        subtitle={originOutcome ? `${project.name} · ${outcomeStatusLabel(originOutcome.status)}` : undefined}
        avatarUrl={UI_RESHAPE_ART_URLS.artworkV1}
        tabs={[
          { id: "chain", label: "版本链", count: originVersions.length },
          { id: "notes", label: "来路与说明", count: originEvents.length },
        ]}
        activeTab={originTab}
        onTabChange={setOriginTab}
        footer={
          originOutcome ? (
            <div className="sf-field-panel-foot">
              <SfButton
                size="sm"
                variant="primary"
                icon={<SfArrowRightIcon size={15} strokeWidth={1.5} />}
                onClick={() => focusOnStage(originOutcome, defaultVersionId(originOutcome, originW3))}
              >
                聚焦到推进台
              </SfButton>
              <span className="sf-field-muted">作品属于「{project.name}」现场，作品库只是跨现场的陈列索引。</span>
            </div>
          ) : undefined
        }
      >
        {originOutcome ? (
          <div className="sf-field-panel" data-origin-panel={originOutcome.id}>
            {originTab === "chain" ? (
              originVersions.length === 0 ? (
                <div className="sf-field-panel-section">
                  <p className="sf-field-panel-text">这件成果还没有交付版本。</p>
                </div>
              ) : (
                <div className="sf-field-timeline">
                  {originVersions.map((version, index) => {
                    const isAccepted = originAccept !== null && originAccept === version.id && originOutcome.status === "done";
                    return (
                      <div key={version.id} className="sf-field-timeline-item">
                        <span className="sf-field-timeline-dot" aria-hidden="true" />
                        <div className="sf-field-timeline-body">
                          <span className="sf-field-timeline-title">
                            {versionChipLabel(version, index)} · {version.title || originOutcome.name}
                            {isAccepted ? " · 已收下" : ""}
                          </span>
                          <span className="sf-field-timeline-meta">
                            {versionKindLabel(version.kind)} · {formatDateTime(version.createdAt)}
                            {version.byBotName ? ` · ${version.byBotName}` : ""}
                          </span>
                          <span className="sf-field-panel-text">{version.summary || "伙伴未附说明"}</span>
                          <div className="sf-field-panel-foot">
                            <SfButton
                              size="sm"
                              variant="ghost"
                              onClick={() => focusOnStage(originOutcome, version.id)}
                            >
                              在主舞台看这一版
                            </SfButton>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : (
              <>
                <div className="sf-field-panel-section">
                  <span className="sf-field-panel-label">最初提出的需求</span>
                  <p className="sf-field-panel-text">{originOutcome.spec || "需求说明未记录"}</p>
                </div>
                <div className="sf-field-panel-section">
                  <span className="sf-field-panel-label">最新一版的说明</span>
                  <p className="sf-field-panel-text">{originSummary || "伙伴未附说明"}</p>
                  <div className="sf-field-panel-foot">
                    <span className="sf-field-muted">
                      {originLatest?.byBotName ? `来源：${originLatest.byBotName}` : "来源：本现场交付"}
                      {originLatest ? ` · ${formatDateTime(originLatest.createdAt)}` : ""}
                    </span>
                    {originLatest?.bySessionUid && props.openSession ? (
                      <button
                        type="button"
                        className="sf-field-ghostbtn"
                        onClick={() => props.openSession?.(originLatest.bySessionUid as string)}
                      >
                        打开来源会话
                      </button>
                    ) : null}
                  </div>
                </div>
                <div className="sf-field-panel-section">
                  <span className="sf-field-panel-label">过程记录</span>
                  {originEvents.length === 0 ? (
                    <p className="sf-field-panel-text">还没有过程记录。</p>
                  ) : (
                    <div className="sf-field-timeline">
                      {originEvents.map((event) => (
                        <div key={event.id} className="sf-field-timeline-item">
                          <span className="sf-field-timeline-dot" aria-hidden="true" />
                          <div className="sf-field-timeline-body">
                            <span className="sf-field-timeline-title">{eventLabel(event)}</span>
                            <span className="sf-field-timeline-meta">{formatDateTime(event.createdAt)}</span>
                            <p className="sf-field-panel-text">{event.text}</p>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        ) : null}
      </InspectionPanel>
    </section>
  );
}
