/**
 * Unified loading presentation CSS (`src/client/components/loading-styles.ts`).
 *
 * - Pure CSS text injected once into `<head>` (`ensureLoadingStyles`), idempotent per document.
 * - Only transform/opacity are animated, so the loading state never causes layout shift.
 * - Reads the resolved theme tokens first (`--sf-ink/--sf-ink-2/--sf-surface/--sf-border`),
 *   then sidebar `.sfr-root` tokens (`--sfr-ink/--sfr-muted/--sfr-layer/--sfr-line`),
 *   then host DSH tokens (`--dsw-alias-*`) and finally `light-dark()` fallbacks.
 * - Every visible text size consumes the shared typography role variables
 *   (`--sf-font-{meta,body,title,heading}` / `--sf-leading-{meta,body,title,heading}`)
 *   with standard-tier fallbacks of 15/15/18/22px and 22/22/24/30px, so all sizes stay
 *   ≥ 15px and grow with the user's typography tier. Line heights use the matching
 *   leading variable and tip rows grow with wrapped lines via min-height.
 * - `prefers-reduced-motion: reduce` stops the whale/wave/entrance animations and shows
 *   the tip immediately.
 */

export const LOADING_STYLES_ATTR = "data-sf-loading-styles";

export const loadingCss = `
.sf-loading {
  --sf-load-ink: var(--sf-ink, var(--sfr-ink, var(--dsw-alias-label-primary, light-dark(#16242c, #edf3f5))));
  --sf-load-muted: var(--sf-ink-2, var(--sfr-muted, var(--dsw-alias-label-secondary, light-dark(#34476B, #C9D8F7))));
  --sf-load-layer: var(--sf-surface, var(--sfr-layer, var(--dsw-alias-bg-layer-1, light-dark(#fffdf8, #1b2127))));
  --sf-load-line: var(--sf-border, var(--sfr-line, var(--dsw-alias-border-l1, light-dark(#dce3e6, #333e47))));
  --sf-load-gold: #ffc905;
  --sf-load-gold-ink: light-dark(#9A5B00, #FFCC4D);
  --sf-load-gold-soft: light-dark(#FFF6DC, rgba(255, 176, 32, 0.16));
  --sf-load-wave: light-dark(rgba(11, 99, 246, 0.32), rgba(91, 160, 255, 0.38));
  --sf-load-halo: light-dark(rgba(255, 201, 5, 0.28), rgba(255, 201, 5, 0.18));
  box-sizing: border-box;
  color: var(--sf-load-ink);
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif));
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.sf-loading *,
.sf-loading *::before,
.sf-loading *::after { box-sizing: border-box; }

/* ── block: centered whale stage + label + optional tip ─────────────────── */
.sf-loading[data-sf-loading="block"] {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  width: 100%;
  max-width: 100%;
  padding: 28px 16px;
  text-align: center;
  animation: sf-load-rise-in 260ms ease both;
}
.sf-loading-stage {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 104px;
  height: 64px;
  flex: none;
}
.sf-loading-halo {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 76px;
  height: 76px;
  margin: -42px 0 0 -38px;
  border-radius: 50%;
  background: radial-gradient(circle, var(--sf-load-halo) 0%, rgba(11, 99, 246, 0.10) 52%, rgba(255, 201, 5, 0) 72%);
  animation: sf-load-halo 3.2s ease-in-out infinite;
  pointer-events: none;
  will-change: transform, opacity;
}
.sf-loading-whale {
  position: relative;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  margin-top: -8px;
  transform-origin: 50% 62%;
  animation: sf-load-float 2.2s ease-in-out infinite;
  will-change: transform;
}
.sf-loading-whale .sf-orca-logo,
.sf-loading-inline-whale .sf-orca-logo,
.sf-loading-compact-whale .sf-orca-logo {
  display: block;
  width: 100%;
  height: 100%;
}
.sf-loading-wave {
  position: absolute;
  left: 50%;
  bottom: 2px;
  width: 46px;
  height: 11px;
  margin-left: -23px;
  border: 2px solid var(--sf-load-wave);
  border-radius: 50%;
  opacity: 0;
  transform: scale(0.5);
  pointer-events: none;
  will-change: transform, opacity;
}
.sf-loading-wave--a { animation: sf-load-wave 2.4s ease-out infinite; }
.sf-loading-wave--b { animation: sf-load-wave 3s ease-out 1.1s infinite; }

.sf-loading-label {
  margin: 0;
  font-size: var(--sf-font-title, 18px);
  line-height: var(--sf-leading-title, 24px);
  font-weight: 600;
  color: var(--sf-load-ink);
  letter-spacing: 0.01em;
}
/* Secondary tip: borderless, transparent, full-width wrapping text under the label.
   The "小提示" label stays in the DOM (and the accessibility tree) as screen-reader-only
   text with zero visual footprint, so there is no pill, no reserved left column and no
   blank area below it. Height is auto with a body-leading min-height, and text wraps
   naturally with no ellipsis so long tips always render in full. */
.sf-loading-tip {
  position: relative;
  display: block;
  flex: none;
  width: 100%;
  max-width: min(480px, 100%);
  height: auto;
  min-height: var(--sf-leading-body, 22px);
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  box-shadow: none;
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  font-weight: 400;
  color: var(--sf-load-muted);
  text-align: center;
  white-space: normal;
  animation: sf-load-tip-in 0.45s ease both;
  animation-delay: 0.18s;
}
.sf-loading-tip-label {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  clip-path: inset(50%);
  white-space: nowrap;
  border: 0;
  border-radius: 0;
  background: none;
  box-shadow: none;
  font-size: var(--sf-font-meta, 15px);
  line-height: var(--sf-leading-meta, 22px);
  font-weight: 400;
  color: inherit;
}
.sf-loading-tip-text {
  display: block;
  width: 100%;
  min-width: 0;
  font-size: var(--sf-font-body, 15px);
  font-weight: 400;
  line-height: var(--sf-leading-body, 22px);
  color: var(--sf-load-muted);
  text-align: center;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  text-wrap: pretty;
}

/* ── inline / compact: safe inside <p>, <span> and button labels ────────── */
.sf-loading[data-sf-loading="inline"],
.sf-loading[data-sf-loading="compact"] {
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  gap: 8px;
}
.sf-loading[data-sf-loading="compact"] { gap: 5px; }
.sf-loading[data-sf-loading="inline"] .sf-loading-label,
.sf-loading[data-sf-loading="compact"] .sf-loading-label {
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  font-weight: 500;
}
.sf-loading-inline-whale {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex: none;
  transform-origin: 50% 62%;
  animation: sf-load-inline-float 1.9s ease-in-out infinite;
  will-change: transform;
}
.sf-loading-compact-whale {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
  transform-origin: 50% 62%;
  animation: sf-load-inline-float 2.4s ease-in-out infinite;
  will-change: transform;
}
.sf-loading-inline-dot {
  width: 5px;
  height: 5px;
  flex: none;
  border-radius: 50%;
  background: var(--sf-load-gold);
  opacity: 0.7;
  animation: sf-load-dot 1.9s ease-in-out infinite;
  will-change: transform, opacity;
}
.sf-loading-inline-tip {
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  color: var(--sf-load-muted);
  overflow-wrap: anywhere;
}

@keyframes sf-load-rise-in {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes sf-load-float {
  0%, 100% { transform: translateY(0) rotate(-2deg); }
  50% { transform: translateY(-5px) rotate(2deg); }
}
@keyframes sf-load-inline-float {
  0%, 100% { transform: translateY(0) rotate(-2deg); }
  50% { transform: translateY(-2.5px) rotate(2deg); }
}
@keyframes sf-load-wave {
  0% { transform: scale(0.5); opacity: 0.45; }
  70% { opacity: 0.12; }
  100% { transform: scale(1.3); opacity: 0; }
}
@keyframes sf-load-halo {
  0%, 100% { transform: scale(0.92); opacity: 0.55; }
  50% { transform: scale(1.08); opacity: 1; }
}
@keyframes sf-load-tip-in {
  from { opacity: 0; transform: translateY(4px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes sf-load-dot {
  0%, 100% { transform: scale(0.75); opacity: 0.35; }
  50% { transform: scale(1.15); opacity: 0.95; }
}

/* ── scene illustration cards + real progress + boot ring ─────────────────── */
.sf-loading--scene {
  gap: 12px;
  padding: 22px 18px 20px;
}
.sf-loading--scene .sf-loading-tip {
  max-width: min(480px, 100%);
}
.sf-loading-illus-stage {
  box-sizing: border-box;
  position: relative;
  display: block;
  width: min(256px, 100%);
  aspect-ratio: 16 / 9;
  height: auto;
  flex: none;
  padding: 0;
  overflow: hidden;
  border-radius: 14px;
  background: light-dark(#FFFFFF, #0F1930);
  border: 1px solid light-dark(#DCE8FB, #2D4370);
  box-shadow: 0 10px 26px rgba(11, 52, 120, 0.10), 0 2px 6px rgba(11, 52, 120, 0.06), 0 0 0 3px rgba(255, 201, 5, 0.10);
}
.sf-loading--scene-memory .sf-loading-illus-stage {
  aspect-ratio: 1 / 1;
  width: min(200px, 100%);
}
.sf-loading--scene-ingest .sf-loading-illus-stage {
  aspect-ratio: 1 / 1;
  width: min(200px, 100%);
}
.sf-loading-illus {
  display: block;
  width: 100%;
  height: 100%;
  flex: none;
  max-width: 100%;
  border-radius: 12px;
  object-fit: cover;
  object-position: center center;
  margin: 0;
  background: transparent;
  user-select: none;
  -webkit-user-drag: none;
}
.sf-loading-sheen {
  position: absolute;
  inset: 0;
  border-radius: 12px;
  overflow: hidden;
  pointer-events: none;
}
.sf-loading-sheen::before {
  content: "";
  position: absolute;
  top: -20%;
  bottom: -20%;
  left: -55%;
  width: 48%;
  background: linear-gradient(90deg, rgba(255, 255, 255, 0) 0%, rgba(255, 255, 255, 0.34) 50%, rgba(255, 255, 255, 0) 100%);
  opacity: 0;
  transform: translateX(-120%) skewX(-16deg);
  animation: sf-loading-sheen-sweep 5.2s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  will-change: transform, opacity;
}
.sf-loading-mini-whale {
  position: absolute;
  right: 8px;
  bottom: 8px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #FFFFFF;
  border: 1px solid rgba(245, 184, 61, 0.85);
  box-shadow: 0 3px 10px rgba(11, 52, 120, 0.18), 0 0 0 2px rgba(255, 255, 255, 0.95);
  transform-origin: 50% 62%;
  animation: sf-load-inline-float 2.2s ease-in-out infinite;
  will-change: transform;
  pointer-events: none;
}
.sf-loading-mini-whale .sf-orca-logo {
  display: block;
  width: 22px;
  height: 22px;
}
.sf-loading-boot-ring {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 86px;
  height: 86px;
  margin: -47px 0 0 -43px;
  border-radius: 50%;
  border: 2px solid rgba(11, 99, 246, 0.22);
  box-shadow: 0 0 24px rgba(11, 99, 246, 0.12), inset 0 0 16px rgba(255, 201, 5, 0.14);
  pointer-events: none;
  animation: sf-load-boot-breathe 2.8s ease-in-out infinite;
  will-change: transform, opacity;
}
.sf-loading-progress {
  display: flex;
  align-items: center;
  gap: 10px;
  width: min(256px, 100%);
  max-width: 100%;
  margin: 0;
}
.sf-loading-progress-track {
  flex: 1 1 auto;
  height: 8px;
  border-radius: 999px;
  background: light-dark(#E6F0FF, rgba(91, 160, 255, 0.18));
  box-shadow: inset 0 0 0 1px rgba(11, 99, 246, 0.10);
  overflow: hidden;
}
.sf-loading-progress-bar {
  display: block;
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #0B63F6 0%, #0E8CF0 62%, #06B6D4 100%);
}
.sf-loading-progress-value {
  flex: none;
  min-width: 40px;
  text-align: right;
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  font-weight: 700;
  color: var(--sf-load-ink);
  font-variant-numeric: tabular-nums;
}
.sf-loading-tip-text--fade {
  animation: sf-loading-tip-fade 0.36s ease-out both;
}

@keyframes sf-loading-sheen-sweep {
  0% { transform: translateX(-120%) skewX(-16deg); opacity: 0; }
  12% { opacity: 0.72; }
  44% { transform: translateX(430%) skewX(-16deg); opacity: 0; }
  100% { transform: translateX(430%) skewX(-16deg); opacity: 0; }
}
@keyframes sf-load-boot-breathe {
  0%, 100% { transform: scale(0.92); opacity: 0.45; }
  50% { transform: scale(1.08); opacity: 0.95; }
}
@keyframes sf-loading-tip-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

/* ── SfMediaLoading: soft first-frame media placeholder (non-interactive) ──── */
.sf-media-loading {
  box-sizing: border-box;
  --sf-media-ink: var(--sf-ink, light-dark(#101B33, #F4F8FF));
  --sf-media-muted: var(--sf-ink-2, light-dark(#34476B, #C9D8F7));
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  min-height: 160px;
  padding: 18px 20px;
  border-radius: 12px;
  border: 1px solid light-dark(#DCE8FB, #2D4370);
  background-color: light-dark(#EEF4FF, #162848);
  color: var(--sf-media-ink);
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif));
  line-height: 1.5;
  text-align: center;
  pointer-events: none;
  -webkit-font-smoothing: antialiased;
}
.sf-media-loading *,
.sf-media-loading *::before,
.sf-media-loading *::after { box-sizing: border-box; }
.sf-media-loading-whale {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  flex: none;
  margin-bottom: 2px;
  transform-origin: 50% 62%;
  animation: sf-load-inline-float 2.2s ease-in-out infinite;
  will-change: transform;
}
.sf-media-loading-whale .sf-orca-logo {
  display: block;
  width: 32px;
  height: 32px;
}
.sf-media-loading-label {
  margin: 0;
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  font-weight: 600;
  color: var(--sf-media-ink);
}
.sf-media-loading-tip {
  margin: 0;
  max-width: min(440px, 100%);
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  color: var(--sf-media-muted);
  overflow-wrap: anywhere;
  text-wrap: pretty;
}

@media (prefers-reduced-motion: reduce) {
  .sf-loading,
  .sf-loading .sf-loading-whale,
  .sf-loading .sf-loading-halo,
  .sf-loading .sf-loading-wave,
  .sf-loading .sf-loading-inline-whale,
  .sf-loading .sf-loading-compact-whale,
  .sf-loading .sf-loading-inline-dot,
  .sf-loading .sf-loading-tip {
    animation: none !important;
    transition: none !important;
  }
  .sf-loading .sf-loading-wave { opacity: 0; transform: none; }
  .sf-loading .sf-loading-halo { opacity: 0.8; transform: none; }
  .sf-loading .sf-loading-tip { opacity: 1; transform: none; animation-delay: 0s !important; }
}

@media (prefers-reduced-motion: reduce) {
  .sf-loading .sf-loading-sheen,
  .sf-loading .sf-loading-sheen::before,
  .sf-loading .sf-loading-mini-whale,
  .sf-loading .sf-loading-boot-ring,
  .sf-loading .sf-loading-tip-text--fade,
  .sf-media-loading .sf-media-loading-whale {
    animation: none !important;
    transition: none !important;
  }
  .sf-loading .sf-loading-tip-text--fade { opacity: 1; }
  .sf-loading .sf-loading-sheen::before { opacity: 0; transform: none; }
}

/* ── R-42 BusyLabel: gold activity dot as a pseudo-element (no DOM text, no layout shift) ── */
.sf-busy-label[data-busy="true"] > span { position: relative; }
.sf-busy-label[data-busy="true"] > span::before {
  content: "";
  position: absolute;
  top: 50%;
  right: -7px;
  width: 5px;
  height: 5px;
  margin-top: -2.5px;
  border-radius: 50%;
  background: #ffc905;
  box-shadow: 0 0 0 2px rgba(255, 201, 5, 0.18);
  pointer-events: none;
  animation: sf-busy-dot 1.1s ease-in-out infinite;
}
@keyframes sf-busy-dot {
  0%, 100% { transform: scale(0.7); opacity: 0.45; }
  50% { transform: scale(1); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .sf-busy-label[data-busy="true"] > span::before {
    animation: none;
    transform: none;
    opacity: 1;
  }
}

/* ── R-42 blindfix: loading inside interactive controls inherits the control foreground ──
   DSH's primary-button fill and --dsw-alias-label-primary share the same value in both the
   default light and dark themes, so forcing --sf-load-ink inside a primary button paints text
   at 1:1 contrast. Interactive controls (.sf-btn-primary uses --sf-btn-primary-fg, i.e.
   --dsw-alias-label-primary-foreground) already paint their own readable foreground; inherit
   it for the loading root and label. Scoped to descendants of a control so block/inline
   loaders elsewhere keep --sf-load-ink, and specificity (0,2,0)/(0,3,0) beats the (0,1,0)
   --sf-load-ink rules above regardless of stylesheet order. */
:is(button, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], a, summary, .sf-btn, .sf-btn-primary, .pf-primary, .pf-quiet, .sf-switch) .sf-loading,
:is(button, [role="button"], [role="tab"], [role="menuitem"], [role="switch"], a, summary, .sf-btn, .sf-btn-primary, .pf-primary, .pf-quiet, .sf-switch) .sf-loading .sf-loading-label {
  color: inherit;
}
`;

/**
 * Inject `loadingCss` once per document. Safe in SSR/tests: returns quietly when no
 * document exists. Idempotent via the style node itself (no sticky module flag), so
 * test cleanups and multiple documents each behave correctly.
 */
export function ensureLoadingStyles(doc?: Document | null): void {
  const d = doc ?? (typeof document !== "undefined" ? document : null);
  if (!d || !d.head) return;
  if (d.head.querySelector(`style[${LOADING_STYLES_ATTR}]`)) return;
  const style = d.createElement("style");
  style.setAttribute(LOADING_STYLES_ATTR, "v1");
  style.textContent = loadingCss;
  d.head.appendChild(style);
}
