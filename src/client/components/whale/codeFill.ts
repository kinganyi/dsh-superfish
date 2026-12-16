/**
 * Cached code lettering clipped by the very same frames that drive the dotted breach.
 *
 * Faithful port of `home-whale/code-fill.ts` from DSH 0.3.0-alpha.1
 * (`packages/client/ui-brand-official`): one LCG-scattered word field per layer, rendered
 * once into an offscreen "lettering" canvas, then masked every frame by the atlas green
 * channel written into a 192 × 108 alpha-only mate and composited with `destination-in`.
 *
 * Two deliberate differences from the host original, both cosmetic and both required here:
 *  1. the ink custom property is `--sf-whale-code-ink` (the host reads `--home-whale-code-ink`),
 *     because this plugin must never claim a `--home-*` name that another theme layer owns;
 *  2. the computed value is trimmed and falls back to the element's `color` when a theme
 *     layer leaves the property empty, so a theme swap can never silently paint black.
 * The scattering order, stride, seed, spacing and alpha range are byte-identical.
 */
import type { WhaleArtwork, WhaleAtlas } from "./artwork.ts";

/** One attachment's lettering + mask caches. */
export interface CodeFill {
  /** Re-render the word field for a new scene width (also re-reads the layer's ink). */
  resize(canvas: HTMLCanvasElement, width: number): void
  /** Composite one atlas frame of lettering at `level` opacity. */
  paint(
    ctx: CanvasRenderingContext2D,
    pixels: Uint8ClampedArray,
    frame: number,
    left: number,
    top: number,
    width: number,
    level: number,
  ): void
  /** Release both backing stores. */
  dispose(): void
}

/**
 * Allocate lettering and alpha canvases for one whale layer.
 * @param options - authored code phrases and font size.
 * @param atlas - bundled frame geometry; green stores opacity.
 * @returns a drawing cache, or undefined when Canvas 2D is unavailable.
 */
export function createCodeFill(options: WhaleArtwork, atlas: WhaleAtlas): CodeFill | undefined {
  const lettering = document.createElement("canvas");
  const mask = document.createElement("canvas");
  const ink = lettering.getContext("2d");
  const matte = mask.getContext("2d");
  if (ink === null || matte === null) return undefined;
  mask.width = atlas.width;
  mask.height = atlas.height;
  const alpha = matte.createImageData(atlas.width, atlas.height);
  const stride = atlas.width * atlas.columns;

  function opacity(pixels: Uint8ClampedArray, frame: number, x: number, y: number): number {
    const offsetX = (frame % atlas.columns) * atlas.width;
    const offsetY = Math.floor(frame / atlas.columns) * atlas.height;
    return pixels[((offsetY + y) * stride + offsetX + x) * 4 + 1] as number;
  }

  return {
    resize(canvas: HTMLCanvasElement, width: number): void {
      const height = (width * atlas.height) / atlas.width;
      const dpr = Math.min(devicePixelRatio, 2);
      lettering.width = Math.ceil(width * dpr);
      lettering.height = Math.ceil(height * dpr);
      ink.setTransform(dpr, 0, 0, dpr, 0, 0);
      const style = getComputedStyle(canvas);
      const authored = style.getPropertyValue("--sf-whale-code-ink").trim();
      ink.fillStyle = authored.length > 0 ? authored : style.color;
      ink.font = `500 ${options.fontSize}px ${style.fontFamily}`;
      ink.textBaseline = "middle";
      let seed = 0x9e3779b9;
      const random = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 0x1_0000_0000;
      };
      const words: { text: string; x: number; y: number; room: number; alpha: number }[] = [];
      for (let y = options.fontSize; y < height; y += options.fontSize * 1.2) {
        for (let x = -random() * options.fontSize * 10; x < width;) {
          const text = options.phrases[Math.floor(random() * options.phrases.length)] as string;
          const room = ink.measureText(text).width;
          words.push({ text, x, y, room, alpha: 0.65 + random() * 0.35 });
          x += room + options.fontSize * (0.35 + random() * 0.65);
        }
      }
      for (const word of words) {
        ink.globalAlpha = word.alpha;
        ink.fillText(word.text, word.x, word.y);
      }
      ink.globalAlpha = 1;
    },

    paint(
      ctx: CanvasRenderingContext2D,
      pixels: Uint8ClampedArray,
      frame: number,
      left: number,
      top: number,
      width: number,
      level: number,
    ): void {
      for (let y = 0; y < atlas.height; y++) {
        for (let x = 0; x < atlas.width; x++) {
          alpha.data[(y * atlas.width + x) * 4 + 3] = opacity(pixels, frame, x, y);
        }
      }
      matte.putImageData(alpha, 0, 0);
      const height = (width * atlas.height) / atlas.width;
      ctx.globalAlpha = level;
      ctx.drawImage(lettering, left, top, width, height);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = "destination-in";
      ctx.drawImage(mask, left, top, width, height);
      ctx.globalCompositeOperation = "source-over";
    },

    dispose(): void {
      lettering.width = lettering.height = mask.width = mask.height = 0;
    },
  };
}
