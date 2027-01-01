/**
 * `SfLoading` — unified loading presentation (`src/client/components/SfLoading.tsx`).
 *
 * - `block`: centered gold whale stage (floating whale + expanding water ripples + soft halo),
 *   loading label, and one optional secondary tip. The tip label is screen-reader-only
 *   and the tip itself is borderless, transparent secondary text that wraps naturally
 *   onto multiple lines so the full sentence is always visible (never a pill or a card).
 * - `inline` / `compact`: render as a `<span>` so they are safe inside `<p>`, `<span>`,
 *   table cells, and button labels. `inline` can show the tip after the label when
 *   `showTip` is explicitly `true`; `compact` never shows a tip.
 * - Root always carries `role="status"`, `aria-busy="true"`, `aria-live="polite"` and
 *   `data-sf-loading={variant}`.
 * - First mount injects styles once and asks the tip store to hydrate (`GET /loading-tips`);
 *   that request is silent on failure and the built-in tips keep working.
 * - Tips: `tip` prop wins (verbatim, for editor previews/tests); otherwise every scene —
 *   including `general` and `boot` — picks from the non-blank display pool
 *   (`isDisplayableLoadingTip`). Stored long sentences are never filtered out by length;
 *   only when the list holds no non-blank sentence do built-in tips serve as fallback.
 *   One tip is picked at mount and kept stable, then re-picked only when the pool no longer
 *   contains it.
 * - Optional scene enhancements (all default to legacy behavior when omitted):
 *   `scene` (non-`general` block renders an illustration frame + mini gold whale),
 *   `rotateTips` (scene tips rotate every 4.5s unless reduced-motion is requested),
 *   `delayMs` (delays mounting the status DOM by N ms; `0` renders synchronously),
 *   `percent` (real progress bar for `block` only; never fakes progress).
 */
import { useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { SuperfishBrandMark } from "./Icons.tsx";
import { ensureLoadingStyles } from "./loading-styles.ts";
import { ensureLoadingTipsLoaded, isDisplayableLoadingTip, useLoadingTips } from "./loading-tips.ts";
import {
  pickTipFromPool,
  sceneDefaultLabel,
  sceneIllustrationUrl,
  sceneIllustrationSize,
  sceneTipPool,
  type SfLoadingScene,
} from "./loading-scenes.ts";
import { BUILTIN_LOADING_TIPS } from "../../shared/loading-tips.ts";

/**
 * Build the pool `SfLoading` may display for a scene: scene pool merged with the
 * user's stored list (pure `sceneTipPool` semantics unchanged), keeping every non-blank
 * tip (including long ones, which wrap in full). Built-in tips are only a fallback when
 * nothing non-blank remains.
 */
function displayTipPool(scene: SfLoadingScene, userTips: readonly string[]): readonly string[] {
  const visible = sceneTipPool(scene, userTips).filter(isDisplayableLoadingTip);
  if (visible.length > 0) return visible;
  const fallback = sceneTipPool(scene, BUILTIN_LOADING_TIPS).filter(isDisplayableLoadingTip);
  return fallback.length > 0 ? fallback : ["正在加载…"];
}

export type SfLoadingVariant = "block" | "inline" | "compact";
export type { SfLoadingScene } from "./loading-scenes.ts";

export interface SfLoadingProps {
  /** Visible label. Defaults to "正在加载…" (or the scene's default label for non-general scenes). */
  readonly label?: string;
  /** Layout variant. Defaults to "block". */
  readonly variant?: SfLoadingVariant;
  /** Show the tip line. Defaults to `variant === "block"`. `compact` never shows a tip. */
  readonly showTip?: boolean;
  /** Force one specific tip (previews / tests); takes priority over the random pick. */
  readonly tip?: string;
  readonly className?: string;
  readonly style?: CSSProperties;
  readonly testId?: string;
  /** Scene preset. Defaults to `"general"` (legacy whale stage + user tips). */
  readonly scene?: SfLoadingScene;
  /** Rotate tips every 4.5s for non-general scenes. Defaults to `false`. Honors reduced motion. */
  readonly rotateTips?: boolean;
  /** Delay rendering the status DOM by this many ms. Defaults to `0` (synchronous). */
  readonly delayMs?: number;
  /** Real progress percentage (clamped 0..100). Block variant only; omitted = no progress bar. */
  readonly percent?: number | null;
}

const TIP_LABEL = "小提示";
const TIP_ROTATE_INTERVAL_MS = 4500;

export function SfLoading(props: SfLoadingProps): ReactNode {
  const variant: SfLoadingVariant = props.variant ?? "block";
  const scene: SfLoadingScene = props.scene ?? "general";
  const label = props.label ?? (scene !== "general" ? sceneDefaultLabel(scene) : "正在加载…");
  const tips = useLoadingTips();
  const pool = useMemo(() => displayTipPool(scene, tips), [scene, tips]);
  // Every scene (including general/boot) picks from the non-blank display pool, so a
  // stored long sentence is rendered in full and wraps naturally rather than dropped.
  const [mountTip, setMountTip] = useState<string>(() => pickTipFromPool(pool));
  const mountTipValid = pool.includes(mountTip);

  const forcedTip = typeof props.tip === "string" && props.tip.trim().length > 0
    ? props.tip.trim()
    : null;
  const wantTip = variant === "compact"
    ? false
    : props.showTip === true
      ? true
      : props.showTip === false
        ? false
        : variant === "block";

  const delayMs = typeof props.delayMs === "number" && Number.isFinite(props.delayMs) && props.delayMs > 0
    ? props.delayMs
    : 0;
  const [delayVisible, setDelayVisible] = useState<boolean>(() => delayMs === 0);

  // Pick a fresh tip if the display pool changed and no longer holds the one picked at mount.
  useEffect(() => {
    if (!mountTipValid) {
      setMountTip(pickTipFromPool(pool, mountTip));
    }
  }, [mountTipValid, mountTip, pool]);

  // Hydrate styles + tips once on mount. Never touches document during render.
  useEffect(() => {
    ensureLoadingStyles();
    void ensureLoadingTipsLoaded();
  }, []);

  // Delayed appearance: when delayMs is 0, initial state is already true and renders synchronously.
  useEffect(() => {
    if (delayMs <= 0) {
      setDelayVisible(true);
      return undefined;
    }
    setDelayVisible(false);
    const timer = setTimeout(() => setDelayVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  const shouldRotate = props.rotateTips === true && scene !== "general" && wantTip && forcedTip === null;
  useEffect(() => {
    if (!shouldRotate) return undefined;
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      try {
        if (window.matchMedia("(prefers-reduced-motion: reduce)")?.matches === true) return undefined;
      } catch {
        /* fall through: if matchMedia cannot be queried, keep normal rotation */
      }
    }
    const timer = setInterval(() => {
      setMountTip((prev) => pickTipFromPool(pool, prev));
    }, TIP_ROTATE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [shouldRotate, pool]);

  if (!delayVisible) return null;

  const randomTip = mountTipValid ? mountTip : pickTipFromPool(pool, mountTip);
  const tipText = forcedTip ?? randomTip;
  const clampedPercent = typeof props.percent === "number" && Number.isFinite(props.percent)
    ? Math.min(100, Math.max(0, props.percent))
    : null;

  const progressNode = variant === "block" && clampedPercent !== null ? (
    <div
      className="sf-loading-progress"
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(clampedPercent)}
    >
      <span className="sf-loading-progress-track" aria-hidden="true">
        <span className="sf-loading-progress-bar" style={{ width: `${clampedPercent}%` }} />
      </span>
      <span className="sf-loading-progress-value">{`${Math.round(clampedPercent)}%`}</span>
    </div>
  ) : null;

  if (variant === "inline") {
    return (
      <span
        className={props.className ? `sf-loading ${props.className}` : "sf-loading"}
        role="status"
        aria-busy="true"
        aria-live="polite"
        data-sf-loading="inline"
        data-scene={scene !== "general" ? scene : undefined}
        data-testid={props.testId}
        style={props.style}
      >
        <span className="sf-loading-inline-whale" aria-hidden="true">
          <SuperfishBrandMark size={20} />
        </span>
        <span className="sf-loading-inline-dot" aria-hidden="true" />
        <span className="sf-loading-label">{label}</span>
        {wantTip ? <span className="sf-loading-inline-tip">· {tipText}</span> : null}
      </span>
    );
  }

  if (variant === "compact") {
    return (
      <span
        className={props.className ? `sf-loading ${props.className}` : "sf-loading"}
        role="status"
        aria-busy="true"
        aria-live="polite"
        data-sf-loading="compact"
        data-scene={scene !== "general" ? scene : undefined}
        data-testid={props.testId}
        style={props.style}
      >
        <span className="sf-loading-compact-whale" aria-hidden="true">
          <SuperfishBrandMark size={16} />
        </span>
        <span className="sf-loading-label">{label}</span>
      </span>
    );
  }

  const illusUrl = scene !== "general" ? sceneIllustrationUrl(scene) : null;
  if (illusUrl !== null) {
    const illusSize = sceneIllustrationSize(scene);
    const sceneClassName = [
      "sf-loading",
      "sf-loading--scene",
      `sf-loading--scene-${scene}`,
      props.className,
    ].filter(Boolean).join(" ");
    return (
      <div
        className={sceneClassName}
        role="status"
        aria-busy="true"
        aria-live="polite"
        data-sf-loading="block"
        data-scene={scene}
        data-testid={props.testId}
        style={props.style}
      >
        <span className="sf-loading-illus-stage" aria-hidden="true">
          <img
            className="sf-loading-illus"
            src={illusUrl}
            alt=""
            width={illusSize.width}
            height={illusSize.height}
            draggable={false}
            loading="eager"
          />
          <span className="sf-loading-sheen" />
          <span className="sf-loading-mini-whale">
            <SuperfishBrandMark size={22} />
          </span>
        </span>
        <span className="sf-loading-label">{label}</span>
        {progressNode}
        {wantTip ? (
          <p className="sf-loading-tip" title={tipText}>
            <span className="sf-loading-tip-label">{TIP_LABEL}</span>
            <span
              key={shouldRotate ? tipText : undefined}
              className={shouldRotate ? "sf-loading-tip-text sf-loading-tip-text--fade" : "sf-loading-tip-text"}
            >
              {tipText}
            </span>
          </p>
        ) : null}
      </div>
    );
  }

  if (scene === "boot") {
    const bootClassName = props.className ? `sf-loading sf-loading--boot ${props.className}` : "sf-loading sf-loading--boot";
    return (
      <div
        className={bootClassName}
        role="status"
        aria-busy="true"
        aria-live="polite"
        data-sf-loading="block"
        data-scene="boot"
        data-testid={props.testId}
        style={props.style}
      >
        <span className="sf-loading-stage" aria-hidden="true">
          <span className="sf-loading-halo" />
          <span className="sf-loading-boot-ring" />
          <span className="sf-loading-whale">
            <SuperfishBrandMark size={48} />
          </span>
          <span className="sf-loading-wave sf-loading-wave--a" />
          <span className="sf-loading-wave sf-loading-wave--b" />
        </span>
        <span className="sf-loading-label">{label}</span>
        {progressNode}
        {wantTip ? (
          <p className="sf-loading-tip" title={tipText}>
            <span className="sf-loading-tip-label">{TIP_LABEL}</span>
            <span className="sf-loading-tip-text">{tipText}</span>
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className={props.className ? `sf-loading ${props.className}` : "sf-loading"}
      role="status"
      aria-busy="true"
      aria-live="polite"
      data-sf-loading="block"
      data-testid={props.testId}
      style={props.style}
    >
      <span className="sf-loading-stage" aria-hidden="true">
        <span className="sf-loading-halo" />
        <span className="sf-loading-whale">
          <SuperfishBrandMark size={48} />
        </span>
        <span className="sf-loading-wave sf-loading-wave--a" />
        <span className="sf-loading-wave sf-loading-wave--b" />
      </span>
      <span className="sf-loading-label">{label}</span>
      {progressNode}
      {wantTip ? (
        <p className="sf-loading-tip" title={tipText}>
          <span className="sf-loading-tip-label">{TIP_LABEL}</span>
          <span className="sf-loading-tip-text">{tipText}</span>
        </p>
      ) : null}
    </div>
  );
}

export default SfLoading;
