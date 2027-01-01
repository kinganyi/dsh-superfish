/**
 * `SfMediaLoading` — soft first-frame placeholder for image/video media.
 *
 * Rendered while media has not produced its first frame yet (`loaded !== true`),
 * and returns `null` as soon as `loaded === true`.
 * Non-interactive (`pointer-events: none` in CSS) so it never blocks video controls,
 * drag-to-annotate frames, or test clicks.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { SuperfishBrandMark } from "./Icons.tsx";
import { ensureLoadingStyles } from "./loading-styles.ts";
import { pickTipFromPool, SCENE_LOADING_TIPS } from "./loading-scenes.ts";

export interface SfMediaLoadingProps {
  /** Status label. Defaults to "画面加载中…". */
  readonly label?: string;
  /** Set true once the media can paint a frame; returns `null` when true. */
  readonly loaded?: boolean;
  /** Optional CSS `aspect-ratio` (e.g. `"16 / 9"`). */
  readonly aspectRatio?: string;
  readonly className?: string;
  readonly testId?: string;
  /** Force one specific tip; otherwise one media tip is picked once at mount. */
  readonly tip?: string;
}

export function SfMediaLoading(props: SfMediaLoadingProps): ReactNode {
  const [mountTip] = useState<string>(() => pickTipFromPool(SCENE_LOADING_TIPS.media));

  useEffect(() => {
    ensureLoadingStyles();
  }, []);

  if (props.loaded === true) return null;

  const tipText = typeof props.tip === "string" && props.tip.trim().length > 0
    ? props.tip.trim()
    : mountTip;
  const label = typeof props.label === "string" && props.label.trim().length > 0
    ? props.label
    : "画面加载中…";
  const style: CSSProperties | undefined = props.aspectRatio
    ? { aspectRatio: props.aspectRatio, minHeight: 0 }
    : undefined;

  return (
    <div
      className={props.className ? `sf-media-loading ${props.className}` : "sf-media-loading"}
      role="status"
      aria-busy="true"
      data-testid={props.testId}
      style={style}
    >
      <span className="sf-media-loading-whale" aria-hidden="true">
        <SuperfishBrandMark size={32} />
      </span>
      <span className="sf-media-loading-label">{label}</span>
      <span className="sf-media-loading-tip">{tipText}</span>
    </div>
  );
}

export default SfMediaLoading;
