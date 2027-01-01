/**
 * ArtFrame — explicit rounded mat frame for non-character watercolor illustrations.
 * In light and dark themes alike the picture sits inside a visible matted frame with
 * hairline keylines (a framed painting on the wall, never a bare light rectangle on dark).
 */
import { useState, type ReactElement } from "react";
import { useThemeStore } from "../../theme-store.ts";

export interface ArtFrameProps {
  readonly src: string;
  readonly alt: string;
  readonly className?: string;
  readonly imgClassName?: string;
  readonly fit?: "cover" | "contain";
  readonly position?: string;
  readonly eager?: boolean;
}

export function ArtFrame(props: ArtFrameProps): ReactElement {
  const [failed, setFailed] = useState(false);
  const classes = ["mem-art-frame", props.className].filter(Boolean).join(" ");
  return (
    <span className={classes} data-framed-art="true" data-art-fallback={failed ? "true" : "false"}>
      <span className="mem-art-mat">
        {failed ? (
          <span className="mem-art-fallback" role="img" aria-label={props.alt} data-testid="art-fallback">
            <StarGlyph size={28} />
          </span>
        ) : (
          <img
            src={props.src}
            alt={props.alt}
            className={props.imgClassName}
            style={{ objectFit: props.fit ?? "cover", objectPosition: props.position ?? "center" }}
            loading={props.eager === false ? "lazy" : "eager"}
            decoding="async"
            onError={() => setFailed(true)}
          />
        )}
      </span>
    </span>
  );
}

/** Tiny four-point star mark used on paper tags and section headers. */
export function StarGlyph({ size = 16, className }: { readonly size?: number; readonly className?: string }): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M12 3.2c.7 5.3 3.5 8.1 8.8 8.8-5.3.7-8.1 3.5-8.8 8.8-.7-5.3-3.5-8.1-8.8-8.8 5.3-.7 8.1-3.5 8.8-8.8z" />
    </svg>
  );
}

/** Upper bound accepted by the shared theme palette for `paperGrain` (0 = off). */
export const PAPER_GRAIN_MAX = 60;

/** Same 0–60 integer normalisation the shared palette applies to `paperGrain`. */
function clampPaperGrain(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(PAPER_GRAIN_MAX, Math.max(0, Math.round(value)));
}

/**
 * Map a paper-grain strength (0–60) onto the decorative SVG's opacity.
 * 0 means off (nothing is rendered); 60 reaches 0.9 so even the strongest
 * setting stays a faint paper tooth. Linear in strength, never a fixed 0.5.
 */
export function paperGrainOpacity(grain: number): number {
  const clamped = clampPaperGrain(grain);
  if (clamped <= 0) return 0;
  return Math.round((clamped / PAPER_GRAIN_MAX) * 0.9 * 1000) / 1000;
}

/**
 * Inline SVG paper-grain pattern (DOM-only, no data URL, no external request).
 * Purely decorative: aria-hidden and pointer-events none.
 *
 * Reads the shared theme store (`previewPref ?? pref`) so the texture follows
 * live previews, saved palettes and cleared previews: grain 0 renders nothing
 * at all, while non-zero strengths scale the pattern's opacity with the value.
 */
export function PaperGrain({ id }: { readonly id: string }): ReactElement | null {
  const themeState = useThemeStore();
  const activePref = themeState.previewPref ?? themeState.pref;
  const grain = clampPaperGrain(activePref.paperGrain);
  if (grain <= 0) return null;
  return (
    <svg
      className="mem-paper-grain"
      aria-hidden="true"
      focusable="false"
      width="100%"
      height="100%"
      data-paper-grain={grain}
      style={{ opacity: paperGrainOpacity(grain) }}
    >
      <defs>
        <pattern id={id} width="36" height="36" patternUnits="userSpaceOnUse">
          <circle cx="5" cy="7" r="0.7" fill="currentColor" opacity="0.22" />
          <circle cx="21" cy="13" r="0.55" fill="currentColor" opacity="0.16" />
          <circle cx="13" cy="28" r="0.65" fill="currentColor" opacity="0.18" />
          <circle cx="31" cy="31" r="0.5" fill="currentColor" opacity="0.14" />
          <path d="M3 21h6M24 4h5M17 20h4" stroke="currentColor" strokeWidth="0.5" opacity="0.1" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}
