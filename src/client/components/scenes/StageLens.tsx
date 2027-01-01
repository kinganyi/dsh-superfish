/**
 * StageLens (`A6` 晨光放映舞台) — the artwork is the absolute protagonist.
 *
 * Soft projection mat, ultra-clean status line (`待你审片` / `已收下` + notice),
 * central `object-fit: contain` viewport with `FocusCorners` signature and a
 * double-slot crossfade (previous image stays underneath until the incoming layer
 * finishes its 220ms fade + 8px glide, so the frame never flashes white).
 * Below: two separate rows — film-strip version cards, then an instrument-grade
 * decision dock with three clear action tiers.
 */
import { useEffect, useState, type AnimationEvent, type ReactElement } from "react";
import { SfButton, usePrefersReducedMotion } from "../ui/index.ts";
import { SfCheckIcon } from "../ui/icons.ts";
import { FocusCorners } from "./FocusCorners.tsx";
import { useSceneStyles } from "./sceneStyles.ts";

export interface StageVersion {
  readonly id: string;
  readonly label: string;
  readonly imageUrl: string;
  readonly subtitle?: string;
  readonly statusLabel?: string;
}

export interface StageLensProps {
  readonly versions: readonly StageVersion[];
  readonly activeVersionId: string;
  readonly onVersionChange: (id: string) => void;
  readonly onAccept: (id: string) => void;
  readonly onRequestChange: (id: string) => void;
  readonly onThirdIdea: (id: string) => void;
  readonly acceptedVersionIds?: readonly string[];
  readonly notice?: string;
}

export function StageLens(props: StageLensProps): ReactElement {
  useSceneStyles();
  const reducedMotion = usePrefersReducedMotion();

  const current = props.versions.find((item) => item.id === props.activeVersionId) ?? props.versions[0] ?? null;
  const [pair, setPair] = useState<{ currentId: string; previous: StageVersion | null }>(() => ({
    currentId: current?.id ?? "",
    previous: null,
  }));

  if (current && pair.currentId !== current.id) {
    const previousItem = props.versions.find((item) => item.id === pair.currentId) ?? null;
    setPair({ currentId: current.id, previous: previousItem });
  }

  useEffect(() => {
    if (reducedMotion && pair.previous !== null) {
      setPair((prev) => ({ currentId: prev.currentId, previous: null }));
    }
  }, [reducedMotion, pair.previous]);

  const handleLayerEnd = (event: AnimationEvent<HTMLImageElement>): void => {
    if (event.target !== event.currentTarget) return;
    if (pair.previous !== null) {
      setPair((prev) => ({ currentId: prev.currentId, previous: null }));
    }
  };

  const acceptedIds = props.acceptedVersionIds ?? [];
  const isAccepted = current ? acceptedIds.includes(current.id) : false;
  const activeIndex = current ? Math.max(0, props.versions.findIndex((item) => item.id === current.id)) : 0;

  return (
    <section className="sf-stage-lens" aria-label="晨光放映舞台">
      <div className="sf-stage-status">
        <div className="sf-stage-status-left">
          <span className="sf-stage-subtitle">
            {current?.subtitle ?? current?.label ?? "当前作品"}
          </span>
          <span className={`sf-stage-status-pill${isAccepted ? " is-accepted" : ""}`}>
            {isAccepted ? <SfCheckIcon size={14} strokeWidth={1.8} /> : null}
            <span>{isAccepted ? "已收下" : "待你审片"}</span>
          </span>
        </div>
        {props.notice ? (
          <span key={props.notice} className="sf-stage-notice is-fresh" role="status" aria-live="polite">
            {props.notice}
          </span>
        ) : null}
      </div>

      <div className="sf-stage-viewport">
        <div className="sf-stage-screen">
          {pair.previous ? (
            <img
              src={pair.previous.imageUrl}
              alt=""
              aria-hidden="true"
              className="sf-stage-artwork sf-stage-artwork-prev"
            />
          ) : null}
          {current ? (
            <img
              key={current.id}
              src={current.imageUrl}
              alt={`${current.label} 作品画面`}
              className={`sf-stage-artwork${pair.previous ? " is-entering" : ""}`}
              onAnimationEnd={handleLayerEnd}
            />
          ) : null}
          <span className="sf-stage-rim" aria-hidden="true" />
          <FocusCorners inset={12} active pulseKey={current?.id ?? "empty"} />
        </div>
      </div>

      <div className="sf-stage-filmstrip" role="group" aria-label="作品版本胶片条">
        {props.versions.map((version) => {
          const active = version.id === current?.id;
          const itemAccepted = acceptedIds.includes(version.id);
          return (
            <button
              key={version.id}
              type="button"
              className="sf-stage-film-btn"
              data-active={active ? "true" : "false"}
              aria-pressed={active}
              onClick={() => {
                if (!active) props.onVersionChange(version.id);
              }}
            >
              <span className="sf-stage-film-thumb">
                <img src={version.imageUrl} alt="" />
              </span>
              <span className="sf-stage-film-label">{version.label}</span>
              {itemAccepted ? <SfCheckIcon size={15} strokeWidth={1.8} /> : null}
            </button>
          );
        })}
      </div>

      <div className="sf-stage-dock-row">
        <span className="sf-stage-dock-note">
          {current?.statusLabel ?? `共 ${props.versions.length} 个版本 · 当前第 ${activeIndex + 1} 版`}
        </span>
        <div className="sf-stage-dock" role="group" aria-label="作品决策坞">
          <SfButton
            variant={isAccepted ? "secondary" : "primary"}
            success={isAccepted}
            className={`sf-stage-accept-btn${isAccepted ? " is-accepted-quiet" : ""}`}
            disabled={!current}
            onClick={() => {
              if (current) props.onAccept(current.id);
            }}
          >
            {isAccepted ? "已收下这一版" : "收下这一版"}
          </SfButton>
          <span className="sf-stage-dock-divider" aria-hidden="true" />
          <SfButton
            variant="secondary"
            disabled={!current}
            onClick={() => {
              if (current) props.onRequestChange(current.id);
            }}
          >
            说说怎么改
          </SfButton>
          <SfButton
            variant="ghost"
            disabled={!current}
            onClick={() => {
              if (current) props.onThirdIdea(current.id);
            }}
          >
            第三种想法
          </SfButton>
        </div>
      </div>
    </section>
  );
}
