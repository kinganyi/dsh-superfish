/**
 * Dual-layer pixel-whale engine — one atlas, one decode, one rAF, two canvases.
 *
 * The drawing maths is a faithful port of `home-whale/renderer.ts` from DSH 0.3.0-alpha.1
 * (`packages/client/ui-brand-official`): same 137-frame atlas, same `progress = (now - started)
 * / rippleDurationMs`, same `index = floor(progress * 137)`, same `fade = min(1, p * 15,
 * (1 - p) * 10)`, same red-channel radius / green-channel coverage dot pass, same alternating
 * dots ↔ code-lettering `fill` state machine, same 24 fps throttle and the same gates
 * (reduced motion, `document.hidden`, ResizeObserver, IntersectionObserver).
 *
 * What is deliberately different — and the whole reason this module exists:
 *
 *  1. **One decode, two layers.** The host decodes its atlas per attachment. Here the
 *     `data:` atlas is decoded exactly once per process into one `Uint8ClampedArray`, and the
 *     backdrop layer and the near-top foreground layer both read that same buffer. A second
 *     decode would double an 11.9 MB read plus the WebP inflation for zero visual gain.
 *  2. **One timeline, one geometry.** Both layers are driven by the *same* rAF loop and the
 *     *same* started timestamp, and both compute their box with the *same* formula, so one
 *     `play()` breaches both in the same frame and at the same place. They are one animal seen
 *     through two surfaces, not two animals: any difference in scale or offset would read as a
 *     ghost whale behind the real one. Each layer still owns its own `resize` and its own
 *     lettering cache (`createCodeFill`), because the two surfaces have different ink and blend.
 *
 * Nothing here touches the DOM beyond the two canvases it is handed: the caller owns markup,
 * z-order and blend mode.
 */
import type { WhaleArtwork } from "./artwork.ts";
import { WHALE_ATLAS } from "./artwork.ts";
import { createCodeFill, type CodeFill } from "./codeFill.ts";

/** The two independent surfaces one breach is painted onto. */
export type WhaleLayer = "background" | "foreground";

/** Which fill the next {@link DualPixelWhaleController.play} must start in. */
export type WhalePlayMode = "toggle" | "pixels" | "code";

/** Observable playback state, mirrored onto both canvases as data attributes. */
export type WhalePhase = "idle" | "loading" | "playing" | "reduced" | "hidden" | "failed";

/** One layer's live geometry, exposed for acceptance measurements. */
export interface WhaleLayerGeometry {
  readonly layer: WhaleLayer;
  readonly attached: boolean;
  readonly width: number;
  readonly height: number;
  readonly sceneWidth: number;
  readonly sceneHeight: number;
  readonly left: number;
  readonly top: number;
  readonly visible: boolean;
}

/** Read-only snapshot of the controller, used by the acceptance harness. */
export interface WhaleStatus {
  readonly phase: WhalePhase;
  readonly form: "dots" | "code";
  /** 0…1 within the current breach, or -1 when idle. */
  readonly progress: number;
  readonly frames: number;
  /** rAF callbacks served since this controller was created; a live breach adds ~60/s. */
  readonly ticks: number;
  /** Timer-driven fallback frames served because rAF did not arrive; 0 on a healthy page. */
  readonly fallbacks: number;
  /** The message of the last frame error, when one was caught; otherwise undefined. */
  readonly lastError?: string;
  readonly layers: readonly WhaleLayerGeometry[];
}

/** Control of the paired decorations. */
export interface DualPixelWhaleController {
  /** Register (or unregister, with `null`) the canvas of one layer. */
  attach(layer: WhaleLayer, canvas: HTMLCanvasElement | null): void;
  /**
   * Request one breach. A breach already in flight is never interrupted — clicking again
   * while playing is a no-op, which is what keeps the alternation meaningful.
   */
  play(mode?: WhalePlayMode): void;
  /** Re-read the layers' computed ink and re-rasterise lettering, coalesced into one frame. */
  redraw(): void;
  /** Report the live state without touching the drawing. */
  status(): WhaleStatus;
  /** Release frame work, atlas pixels, observers and lettering; late atlas loads are ignored. */
  dispose(): void;
}

/** The frame count the atlas geometry promises; one source of truth for every stride. */
const FRAMES = WHALE_ATLAS.frames;
const COLUMNS = WHALE_ATLAS.columns;
const CELL_WIDTH = WHALE_ATLAS.width;
const CELL_HEIGHT = WHALE_ATLAS.height;
const STRIDE = CELL_WIDTH * COLUMNS;
const ATLAS_ROWS = Math.ceil(FRAMES / COLUMNS);
/**
 * Lowest VISIBLE pixel row in the atlas (green channel > 96/255), measured over all 137
 * frames: row 84 of 108. Rows below it only carry sub-2% alpha splash particles that are
 * invisible on real panels, so aligning to row 91 left ~100px of dead space under the
 * whale. Aligning to row 84 lands the visibly solid splash on the panel's bottom edge.
 */
const CONTENT_BOTTOM_RATIO = 84 / 108;

/** One decoded atlas shared by every controller in this process while at least one holds it. */
interface AtlasEntry {
  readonly task: Promise<Uint8ClampedArray>;
  holders: number;
}

const ATLAS_CACHE = new Map<string, AtlasEntry>();

/** Assert the packaged geometry before any frame maths can index out of bounds. */
function validateGeometry(width: number, height: number): void {
  if (width !== CELL_WIDTH * COLUMNS || height !== CELL_HEIGHT * ATLAS_ROWS) {
    throw new Error(
      `whale atlas geometry ${width}x${height} does not match ${CELL_WIDTH * COLUMNS}x${CELL_HEIGHT * ATLAS_ROWS}`,
    );
  }
}

function decodeAtlas(url: string): Promise<Uint8ClampedArray> {
  return new Promise<Uint8ClampedArray>((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const source = document.createElement("canvas");
      source.width = image.naturalWidth;
      source.height = image.naturalHeight;
      try {
        validateGeometry(source.width, source.height);
        const reader = source.getContext("2d", { willReadFrequently: true });
        if (reader === null) throw new Error("whale atlas Canvas context is unavailable");
        reader.drawImage(image, 0, 0);
        resolve(reader.getImageData(0, 0, source.width, source.height).data);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      } finally {
        source.width = source.height = 0;
        image.removeAttribute("src");
      }
    };
    image.onerror = () => reject(new Error("whale atlas could not be decoded"));
    image.src = url;
  });
}

/** Take a reference on the process-wide decode, starting it on first use. */
function holdAtlas(url: string): Promise<Uint8ClampedArray> {
  let entry = ATLAS_CACHE.get(url);
  if (entry === undefined) {
    const task = decodeAtlas(url);
    // A failed decode must stay retryable, so it never becomes a cached rejection.
    task.catch(() => {
      if (ATLAS_CACHE.get(url)?.task === task) ATLAS_CACHE.delete(url);
    });
    entry = { task, holders: 0 };
    ATLAS_CACHE.set(url, entry);
  }
  entry.holders += 1;
  return entry.task;
}

/** Drop one reference; the decoded buffer is freed with the last holder. */
function releaseAtlas(url: string): void {
  const entry = ATLAS_CACHE.get(url);
  if (entry === undefined) return;
  entry.holders -= 1;
  if (entry.holders <= 0) ATLAS_CACHE.delete(url);
}

/** Per-layer mutable state: everything that must *not* be shared between two surfaces. */
interface LayerSlot {
  readonly layer: WhaleLayer;
  canvas: HTMLCanvasElement | null;
  ctx: CanvasRenderingContext2D | null;
  code: CodeFill | undefined;
  width: number;
  height: number;
  sceneWidth: number;
  sceneHeight: number;
  left: number;
  top: number;
  visible: boolean;
  sizeObserver: ResizeObserver | null;
  visibilityObserver: IntersectionObserver | null;
  layoutFrame: number;
}

function createSlot(layer: WhaleLayer): LayerSlot {
  return {
    layer,
    canvas: null,
    ctx: null,
    code: undefined,
    width: 0,
    height: 0,
    sceneWidth: 0,
    sceneHeight: 0,
    left: 0,
    top: 0,
    visible: true,
    sizeObserver: null,
    visibilityObserver: null,
    layoutFrame: 0,
  };
}

/**
 * Bind the paired decorations to one shared atlas and one shared timeline.
 * @param options - fixed opacity, lettering, frame rate and duration artwork.
 * @param atlasUrl - the packaged frame atlas, decoded once on the first eligible playback.
 * @returns the attach / play / redraw / dispose surface.
 */
export function createDualPixelWhaleController(
  options: WhaleArtwork,
  atlasUrl: string,
): DualPixelWhaleController {
  const media = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;
  const slots: Record<WhaleLayer, LayerSlot> = {
    background: createSlot("background"),
    foreground: createSlot("foreground"),
  };
  const order: readonly WhaleLayer[] = ["background", "foreground"];

  let pixels: Uint8ClampedArray | undefined;
  let started: number | undefined;
  let loading = false;
  let disposed = false;
  let failed = false;
  let frame = 0;
  let watchdog = 0;
  let layoutFrame = 0;
  let last = -Infinity;
  let ticks = 0;
  let fallbacks = 0;
  let fill: "pixels" | "code" = "code";
  let phase: WhalePhase = "idle";
  let lastError: string | undefined;

  const moving = (): boolean => media === null || !media.matches;

  function drawable(slot: LayerSlot): boolean {
    return (
      !disposed
      && !document.hidden
      && slot.visible
      && slot.canvas !== null
      && slot.ctx !== null
      && slot.width > 0
      && slot.height > 0
    );
  }

  function anyDrawable(): boolean {
    return order.some((name) => drawable(slots[name]));
  }

  function progressAt(now: number): number {
    return started === undefined ? -1 : (now - started) / options.rippleDurationMs;
  }

  /** Mirror the live state onto both canvases: the acceptance harness reads these. */
  function publish(): void {
    for (const name of order) {
      const canvas = slots[name].canvas;
      if (canvas === null) continue;
      canvas.dataset.sfWhalePhase = phase;
      canvas.dataset.sfWhaleForm = fill === "pixels" ? "dots" : "code";
    }
  }

  function clear(slot: LayerSlot): void {
    slot.ctx?.clearRect(0, 0, slot.width, slot.height);
  }

  function stop(): void {
    disarm();
    started = undefined;
    last = -Infinity;
    for (const name of order) clear(slots[name]);
    phase = failed ? "failed" : moving() ? "idle" : "reduced";
    publish();
  }

  function fail(error: unknown): void {
    if (disposed) return;
    failed = true;
    stop();
    console.warn("SuperFish whale animation is unavailable; the console stays usable.", error);
  }

  /**
   * Paint one layer for the current breach progress.
   * Dot pass and code pass are the host's, unchanged apart from reading the slot's geometry.
   */
  function paint(slot: LayerSlot, progress: number): void {
    const ctx = slot.ctx;
    if (ctx === null) return;
    ctx.clearRect(0, 0, slot.width, slot.height);
    const source = pixels;
    if (source === undefined) return;
    const index = Math.floor(progress * FRAMES);
    const offsetX = (index % COLUMNS) * CELL_WIDTH;
    const offsetY = Math.floor(index / COLUMNS) * CELL_HEIGHT;
    const cell = slot.sceneWidth / CELL_WIDTH;
    const fade = Math.min(1, progress * 15, (1 - progress) * 10);
    if (fill === "code" && slot.code !== undefined) {
      slot.code.paint(
        ctx,
        source,
        index,
        slot.left,
        slot.top,
        slot.sceneWidth,
        Math.min(1, options.activeOpacity * 1.5) * fade,
      );
      return;
    }
    for (let y = 0; y < CELL_HEIGHT; y++) {
      for (let x = 0; x < CELL_WIDTH; x++) {
        const offset = ((offsetY + y) * STRIDE + offsetX + x) * 4;
        const alpha = (source[offset + 1] as number) / 255;
        if (alpha < 0.015) continue;
        ctx.globalAlpha = alpha * options.activeOpacity * fade * 0.8;
        ctx.beginPath();
        ctx.arc(
          slot.left + (x + 0.5) * cell,
          slot.top + (y + 0.5) * cell,
          ((source[offset] as number) / 255) * cell,
          0,
          Math.PI * 2,
        );
        ctx.fill();
      }
    }
    ctx.globalAlpha = 1;
  }

  function paintAll(progress: number): void {
    for (const name of order) {
      const slot = slots[name];
      if (drawable(slot)) paint(slot, progress);
    }
  }

  /** Cancel whichever of the two clocks is currently armed. */
  function disarm(): void {
    cancelAnimationFrame(frame);
    frame = 0;
    if (watchdog !== 0) {
      clearTimeout(watchdog);
      watchdog = 0;
    }
  }

  /**
   * Arm the next step on rAF *and* on a watchdog timer.
   *
   * A browser may park `requestAnimationFrame` for a page it considers occluded or backgrounded,
   * and a headless capture surface can stop producing frames entirely. The host only has one
   * decoration to keep alive, so losing a frame costs it a repaint; here a lost frame would freeze
   * a half-drawn breach *on screen* with no way back, because no further callback would ever run
   * to notice that the clock had passed 1. The timer converts that hang into a slower animation.
   */
  function arm(): void {
    disarm();
    frame = requestAnimationFrame(tick);
    watchdog = window.setTimeout(() => {
      watchdog = 0;
      fallbacks += 1;
      // `tick` cancels whatever rAF is still outstanding, so a redundant timer step is harmless.
      tick(performance.now());
    }, 250);
  }

  function tick(now: number): void {
    try {
      ticks += 1;
      if (watchdog !== 0) {
        clearTimeout(watchdog);
        watchdog = 0;
      }
      // When this step came from the watchdog, a real frame request is still outstanding.
      cancelAnimationFrame(frame);
      frame = 0;
      if (disposed) return;
      if (!moving()) {
        stop();
        return;
      }
      const progress = progressAt(now);
      if (progress < 0) return;
      if (progress >= 1) {
        stop();
        return;
      }
      // A layer that is off-screen, collapsed or in a hidden tab simply is not painted — but the
      // loop stays armed. The host can afford to `return` here because one canvas is observed by
      // everything; with two surfaces and one shared clock, dropping the only scheduled frame
      // would strand `started` at a progress that can never reach 1, and the breach would freeze
      // on screen instead of ending. Painting is skipped, the timeline is not.
      if (anyDrawable() && now - last + 0.5 >= 1000 / options.frameRate) {
        paintAll(progress);
        last = now;
      }
      if (started !== undefined) arm();
    } catch (error) {
      // One bad frame must not kill the decoration silently: record it, report it, and stop the
      // layer instead of leaving a half-drawn breach on screen with no loop left to finish it.
      lastError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
      fail(error);
    }
  }

  /** Repaint immediately at the current clock and (re)arm the loop. */
  function resume(): void {
    disarm();
    if (disposed) return;
    if (!moving()) {
      stop();
      return;
    }
    const now = performance.now();
    const progress = progressAt(now);
    // Idle: nothing to repaint, and nothing to re-arm.
    if (progress < 0) return;
    // Expired but still marked live: an observer fired after the deadline (a resize, a theme
    // swap, a tab regaining focus) and the final frame never got to run its own stop(). Finish
    // the breach here instead of returning, or the clock is stranded at `playing` forever with a
    // half-faded frame frozen on the canvas and no loop left to notice.
    if (progress >= 1) {
      stop();
      return;
    }
    if (anyDrawable()) {
      paintAll(progress);
      last = now;
    }
    phase = "playing";
    publish();
    // Arm even when nothing is drawable yet: a layer can become visible on a later observer
    // callback, and the shared clock must already be running for it to catch the same breach.
    arm();
  }

  /**
   * The one whale box both layers use, byte-for-byte identical.
   *
   * The two layers are not two whales and not two framings — they are one animal rendered twice
   * on two surfaces that sit on either side of the glass. Any difference in scale or offset shows
   * up as a double image (a ghost whale behind the real one), so the geometry is computed by a
   * single function from the same inputs, and the canvas boxes are identical by construction.
   * Frame width tracks the panel width (capped by the 16:9 stage height so a very wide panel
   * never pushes the whale off-screen). The atlas frames carry ~16% empty rows below the
   * splash (measured: lowest non-empty green pixel sits on row 91 of 108), so the stage is
   * lifted by that measured ratio — the visible content's bottom edge, not the frame's blank
   * margin, is what lands on the floor of the window.
   */
  function layout(slot: LayerSlot): void {
    const widthByHeight = (slot.height * CELL_WIDTH) / CELL_HEIGHT;
    slot.sceneWidth = Math.min(slot.width, widthByHeight);
    slot.sceneHeight = (slot.sceneWidth * CELL_HEIGHT) / CELL_WIDTH;
    slot.left = (slot.width - slot.sceneWidth) / 2;
    slot.top = slot.height - slot.sceneHeight * CONTENT_BOTTOM_RATIO;
  }

  function resize(slot: LayerSlot): void {
    const canvas = slot.canvas;
    const ctx = slot.ctx;
    if (canvas === null || ctx === null || disposed) return;
    slot.width = canvas.clientWidth;
    slot.height = canvas.clientHeight;
    if (slot.width <= 0 || slot.height <= 0) return;
    const dpr = Math.min(devicePixelRatio, 2);
    canvas.width = Math.round(slot.width * dpr);
    canvas.height = Math.round(slot.height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = getComputedStyle(canvas).color;
    layout(slot);
    if (slot.code !== undefined && slot.sceneWidth > 0) slot.code.resize(canvas, slot.sceneWidth);
    resume();
  }

  // Layout redraws all lettering, so bursts of size or theme changes collapse into one frame.
  function scheduleLayout(): void {
    if (disposed || layoutFrame !== 0) return;
    layoutFrame = requestAnimationFrame(() => {
      layoutFrame = 0;
      for (const name of order) resize(slots[name]);
    });
  }

  /** Flip (or force) the fill and start a fresh breach on the shared timeline. */
  function begin(): void {
    if (!moving() || !anyDrawable()) return;
    if (fill === "pixels") {
      for (const name of order) {
        const slot = slots[name];
        if (slot.ctx === null) continue;
        slot.code ??= createCodeFill(options, WHALE_ATLAS);
        if (slot.code === undefined) {
          fail(new Error("whale code Canvas context is unavailable"));
          return;
        }
        if (slot.sceneWidth > 0) slot.code.resize(slot.canvas as HTMLCanvasElement, slot.sceneWidth);
      }
    }
    fill = fill === "pixels" ? "code" : "pixels";
    started = performance.now();
    last = -Infinity;
    phase = "playing";
    publish();
    resume();
  }

  function play(mode: WhalePlayMode = "toggle"): void {
    if (disposed || failed) return;
    if (!moving()) {
      phase = "reduced";
      publish();
      return;
    }
    if (!anyDrawable()) return;
    // A click that lands after a stalled breach must still work: settle the stale timeline first.
    if (started !== undefined && progressAt(performance.now()) >= 1) stop();
    // Never interrupt: a second click mid-breach is dropped, so the alternation stays legible.
    if (started !== undefined) return;
    if (mode === "pixels") fill = "code";
    else if (mode === "code") fill = "pixels";
    if (pixels !== undefined) {
      begin();
      return;
    }
    if (loading) return;
    loading = true;
    phase = "loading";
    publish();
    holdAtlas(atlasUrl).then(
      (data) => {
        loading = false;
        if (disposed || failed) return;
        pixels = data;
        begin();
      },
      (error: unknown) => {
        loading = false;
        fail(error);
      },
    );
  }

  function detach(name: WhaleLayer): void {
    const slot = slots[name];
    cancelAnimationFrame(slot.layoutFrame);
    slot.layoutFrame = 0;
    slot.sizeObserver?.disconnect();
    slot.visibilityObserver?.disconnect();
    slot.sizeObserver = null;
    slot.visibilityObserver = null;
    if (slot.ctx !== null) slot.ctx.clearRect(0, 0, slot.width, slot.height);
    slot.code?.dispose();
    slot.code = undefined;
    slot.canvas = null;
    slot.ctx = null;
    slot.width = 0;
    slot.height = 0;
    slot.sceneWidth = 0;
    slot.sceneHeight = 0;
    slot.left = 0;
    slot.top = 0;
    slot.visible = true;
  }

  function attach(name: WhaleLayer, canvas: HTMLCanvasElement | null): void {
    const slot = slots[name];
    if (disposed) return;
    if (canvas === null) {
      detach(name);
      if (!anyDrawable() && started !== undefined) stop();
      return;
    }
    if (slot.canvas === canvas) {
      // Same node re-attached by a ref callback: keep the geometry, just refresh it.
      scheduleLayout();
      return;
    }
    detach(name);
    const ctx = canvas.getContext("2d");
    slot.canvas = canvas;
    slot.ctx = ctx;
    if (ctx === null) {
      phase = "failed";
      publish();
      return;
    }
    if (typeof ResizeObserver === "function") {
      slot.sizeObserver = new ResizeObserver(scheduleLayout);
      slot.sizeObserver.observe(canvas);
    }
    if (typeof IntersectionObserver === "function") {
      slot.visibilityObserver = new IntersectionObserver(([entry]) => {
        slot.visible = entry?.isIntersecting ?? false;
        resume();
      });
      slot.visibilityObserver.observe(canvas);
    }
    resize(slot);
    publish();
  }

  function status(): WhaleStatus {
    return {
      phase,
      form: fill === "pixels" ? "dots" : "code",
      progress: progressAt(performance.now()),
      frames: FRAMES,
      ticks,
      fallbacks,
      ...(lastError === undefined ? {} : { lastError }),
      layers: order.map((name) => {
        const slot = slots[name];
        return {
          layer: name,
          attached: slot.canvas !== null,
          width: slot.width,
          height: slot.height,
          sceneWidth: slot.sceneWidth,
          sceneHeight: slot.sceneHeight,
          left: slot.left,
          top: slot.top,
          visible: slot.visible,
        };
      }),
    };
  }

  document.addEventListener("visibilitychange", resume);
  media?.addEventListener("change", resume);

  return {
    attach,
    play,
    redraw: scheduleLayout,
    status,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      stop();
      disarm();
      cancelAnimationFrame(layoutFrame);
      layoutFrame = 0;
      for (const name of order) detach(name);
      pixels = undefined;
      releaseAtlas(atlasUrl);
      document.removeEventListener("visibilitychange", resume);
      media?.removeEventListener("change", resume);
      phase = "idle";
    },
  };
}
