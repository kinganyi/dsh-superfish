/**
 * SuperFish 双层点阵虎鲸 —— DSH 官方跃水算法的同源实现。
 *
 * 结构：一层挂在 `sf-bg-telemetry` 当深海大轮廓，一层挂在 `sf-main` 末子级当近顶前景水印；
 * 两层的像素数据、时间轴、rAF 全部共享（见 `whale/renderer.ts`），只有画布与几何各自独立。
 *
 * 交互：进入主面板 350 ms 后自动轻播一次；此后点击任意空白处再播一次。
 * 正在播放时点击不打断——所以「点空白 → 播完 → 再点空白」才会得到点阵 ↔ 代码文字两种形态交替。
 *
 * 无障碍：`prefers-reduced-motion: reduce` 下不播、并监听 change 即时停绘；
 * canvas 与容器全部 `aria-hidden`，且不接收任何指针事件。
 */
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { SUPERFISH_WHALE_ARTWORK } from "./whale/artwork.ts";
import { BREACH_ATLAS_DATA_URL } from "./whale/breachAtlasData.ts";
import {
  createDualPixelWhaleController,
  type DualPixelWhaleController,
  type WhalePlayMode,
  type WhaleStatus,
} from "./whale/renderer.ts";

/**
 * Interactive descendants whose clicks belong to the control, not to blank space.
 * The list starts from the host's `CONTROLS` whitelist and adds this console's own overlay
 * shells, so a click that dismisses a modal never also launches a breach.
 */
export const WHALE_CONTROL_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "label",
  "[contenteditable]",
  '[role="button"]',
  '[role="dialog"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="tab"]',
  "[data-composer-card]",
  ".sf-modal-backdrop",
  ".sf-navpop-stack",
  ".sf-select-menu",
].join(", ");

/** The live handle of the paired layers. */
export interface DualWhaleBinding {
  /** Pass to the backdrop canvas. */
  readonly backgroundRef: (canvas: HTMLCanvasElement | null) => void;
  /** Pass to the near-top foreground canvas. */
  readonly foregroundRef: (canvas: HTMLCanvasElement | null) => void;
  /** Start one breach; ignored while playing, while hidden, and under reduced motion. */
  readonly play: (mode?: WhalePlayMode) => void;
  /** Re-read ink + re-rasterise lettering after a theme or token change, in one frame. */
  readonly redraw: () => void;
  /** Read the current phase, form and both layer geometries. */
  readonly status: () => WhaleStatus;
}

declare global {
  interface Window {
    /** Acceptance-harness handle; absent until the console mounts. */
    __sfWhale?: {
      readonly status: () => WhaleStatus;
      readonly play: (mode?: WhalePlayMode) => void;
    };
  }
}

/**
 * Classify a click that reached the console root as "blank space".
 *
 * Faithful to the host `isBlankClick`: a primary-button click inside the root that is not on a
 * control, and that does not merely end a text selection made inside the root. React bubbles
 * portaled overlays through their React parent, so the "inside the root" test keeps a click in a
 * portal that is visually elsewhere from starting a breach — and this console's overlay shells are
 * in the selector list for the same reason.
 *
 * @param event - the click observed on the console root.
 * @returns whether the click is a primary click on blank console space.
 */
export function isWhaleBlankClick(event: MouseEvent<HTMLElement>): boolean {
  const target = event.target;
  const frame = event.currentTarget;
  if (!(target instanceof Element)) return false;
  const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
  return (
    event.button === 0
    && frame.contains(target)
    && target.closest(WHALE_CONTROL_SELECTOR) === null
    && !(selection !== null && !selection.isCollapsed && frame.contains(selection.anchorNode))
  );
}

/**
 * Own the two canvases for the lifetime of the console.
 * @param dark - whether the active palette is dark; a flip repaints both layers with the new ink.
 * @returns the canvas refs plus the play / redraw / status triggers.
 */
export function useDualPixelWhale(dark: boolean): DualWhaleBinding {
  const [controller] = useState<DualPixelWhaleController>(() =>
    createDualPixelWhaleController(SUPERFISH_WHALE_ARTWORK, BREACH_ATLAS_DATA_URL),
  );

  useEffect(() => {
    return (): void => controller.dispose();
  }, [controller]);

  // A palette switch changes the canvas `color` and `--sf-whale-code-ink`, so the dots and the
  // lettering both have to be rebuilt; `redraw` coalesces that into a single frame.
  useEffect((): void => controller.redraw(), [controller, dark]);

  // Read-only probe for the acceptance harness. It exposes no mutator beyond `play`, which is the
  // same call a blank click makes, so it cannot put the layer into a state a user could not reach.
  useEffect((): (() => void) => {
    window.__sfWhale = {
      status: (): WhaleStatus => controller.status(),
      play: (mode?: WhalePlayMode): void => controller.play(mode),
    };
    return (): void => {
      delete window.__sfWhale;
    };
  }, [controller]);

  const backgroundRef = useCallback(
    (canvas: HTMLCanvasElement | null): void => controller.attach("background", canvas),
    [controller],
  );
  const foregroundRef = useCallback(
    (canvas: HTMLCanvasElement | null): void => controller.attach("foreground", canvas),
    [controller],
  );
  const play = useCallback((mode: WhalePlayMode = "toggle"): void => controller.play(mode), [controller]);
  const redraw = useCallback((): void => controller.redraw(), [controller]);
  const status = useCallback((): WhaleStatus => controller.status(), [controller]);

  return { backgroundRef, foregroundRef, play, redraw, status };
}
