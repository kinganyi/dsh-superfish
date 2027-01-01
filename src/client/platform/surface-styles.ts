import { windowStyles } from "../atelier/windowStyles.ts";
import { UI_PRIMITIVES_CSS } from "../styles/uiPrimitives.ts";
import { UI_MOTION_CSS } from "../styles/motion.ts";
/**
 * Shell surface & primitive styles (`src/client/platform/surface-styles.ts`).
 *
 * Pure TS CSS constant strings — never an external `.css` file (the build pipeline does not copy
 * `.css` assets). Injected idempotently as one `<style data-sf-surface-styles="v3">` tag per Document,
 * ref-counted so concurrent scopes/portals share the single tag and pre-existing external tags are
 * never removed or rewritten by us.
 */
import { SCOPED_PANEL_CSS } from "../theme.ts";

export const SURFACE_STYLE_ATTR = "data-sf-surface-styles";
export const SURFACE_STYLE_VERSION = "v3";
export const SURFACE_STYLE_SELECTOR = 'style[data-sf-surface-styles="v3"]';
export const SURFACE_STYLE_DEFAULT_HEIGHT = "800px";

const SHELL_BASE_CSS = `
.sf-root.sf-surface-scope {
  container-name: sf;
  container-type: inline-size;
  height: auto;
  min-height: 0;
  overflow: visible;
  display: block;
  width: 100%;
  max-width: 100%;
  min-width: 0;
  --sf-height: 800px;
}
.sf-root.sf-surface-scope.sf-app-shell {
  height: 100%;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.sf-surface-scope[data-density="compact"] .sf-grid-4,
.sf-surface-scope[data-density="compact"] .sf-grid-3,
.sf-surface-scope[data-density="compact"] .sf-brain-grid {
  grid-template-columns: repeat(auto-fit, minmax(min(140px, 100%), 1fr));
}
.sf-surface-scope[data-density="compact"] .sf-split {
  grid-template-columns: minmax(0, 1fr);
}
@container sf (max-width: 980px) {
  .sf-surface-scope .sf-grid-4 {
    grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
  }
}
:where(.sf-surface-scope, .sf-select-popover, .sf-dialog-portal-root) :where(button, a, [tabindex]:not(input):not(textarea):not(select), summary):focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-btn-primary-bg, var(--sf-zone-accent, var(--sf-accent))));
  outline-offset: 2px;
}
`;

const DIALOG_CSS = `
.sf-root.sf-surface-scope.sf-dialog-portal-root {
  position: fixed;
  inset: 0;
  width: auto;
  max-width: none;
  height: auto;
  min-height: 0;
  margin: 0;
  padding: 0;
  display: block;
  overflow: visible;
  background: transparent;
  border: 0;
  box-shadow: none;
  pointer-events: none;
}
/* R-19 / R-21: non-blocking dialog. No full-viewport dim/blur backdrop; the empty element is
   kept only for backwards-compatible DOM/CSS queries and never intercepts pointer events. */
.sf-dialog-backdrop {
  display: none;
  pointer-events: none;
  background: transparent;
  backdrop-filter: none;
}
.sf-dialog-positioner {
  position: fixed;
  left: 0;
  right: 0;
  top: var(--sf-dialog-safe-top, 48px);
  bottom: var(--sf-dialog-safe-bottom, 24px);
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  pointer-events: none;
}
.sf-dialog-panel {
  position: relative;
  pointer-events: auto;
  width: min(var(--sf-dialog-w, 560px), calc(100vw - 96px));
  max-width: calc(100vw - 96px);
  max-height: min(860px, 88vh);
  max-height: min(860px, 88vh, 100%);
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  box-sizing: border-box;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background-color: var(--sf-dialog-surface, var(--sf-surface, #ffffff));
  background-image: var(--folio-fibre, none);
  color: var(--sf-dialog-ink, var(--sf-ink, #101b33));
  border: 1px solid var(--sf-dialog-border, var(--sf-border));
  border-radius: var(--sf-r-panel, 12px);
  box-shadow: var(--sf-shadow-md);
  outline: none;
  overflow: hidden;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
}
.sf-dialog-panel[data-sf-layout="workspace"] {
  width: min(var(--sf-dialog-w, 560px), 1080px, calc(100vw - 120px));
  max-width: min(1080px, calc(100vw - 120px));
}
.sf-dialog-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex: none;
  padding: 13px 16px;
  background-color: var(--sf-dialog-head-bg, var(--sf-bg, #f6f1e7));
  border-bottom: 1px solid var(--sf-dialog-hairline, var(--sf-hairline));
}
.sf-dialog-head h2 {
  margin: 0;
  font-size: var(--sf-font-title, 18px);
  font-weight: 600;
  line-height: var(--sf-leading-title, 24px);
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  color: var(--sf-dialog-ink, var(--sf-ink));
  overflow-wrap: anywhere;
}
.sf-dialog-head-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}
.sf-dialog-subtitle {
  font-size: var(--sf-font-meta, 15px);
  overflow-wrap: anywhere;
  line-height: var(--sf-leading-meta, 22px);
  color: var(--sf-ink-2);
}
.sf-dialog-head-side {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.sf-dialog-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border-radius: var(--sf-r-ctrl, 8px);
  border: none;
  background: transparent;
  color: var(--sf-ink-2);
  cursor: pointer;
}
.sf-dialog-close:hover {
  color: var(--sf-dialog-ink, var(--sf-ink));
  background: var(--sf-dialog-surface-hover, var(--dsw-alias-interactive-bg-hover, var(--sf-surface-hover)));
}
.sf-dialog-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  color: var(--sf-dialog-ink, var(--sf-ink));
}
.sf-dialog-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding: 11px 16px;
  border-top: 1px solid var(--sf-dialog-hairline, var(--sf-hairline));
  background-color: var(--sf-dialog-foot-bg, var(--sf-surface-subtle, #f6f1e7));
}
/* Compact controls and metadata retain their own colours and weight, not the rail's small type. */
.sf-dialog-portal-root .sf-dialog-panel :is(button, input, textarea, select, option, small, label, time, code, kbd, .sf-coord, .sf-muted, .sf-badge, .sf-dl-root, .sf-dl-badge, .sf-dl-muted, .sf-dl-md, .sf-dl-md table, .sf-dl-table, .sf-dl-tree-item, .sf-dl-notice-ok, .sf-dl-notice-err) {
  font-size: 15px;
}
/* Legacy readers also use inline 11–14px captions. Keep larger headings and artwork intact. */
.sf-dialog-panel :is([style*="font-size: 10"], [style*="font-size: 11"], [style*="font-size: 12"], [style*="font-size: 13"], [style*="font-size: 14"]) {
  font-size: 15px !important;
}
.sf-dialog-panel :is(.sf-steering-panel, .sf-steering-panel *, .sf-portable-list, .sf-portable-list *, .sf-switch-row, .sf-switch-row *, .sf-muted) {
  font-size: 15px;
}
`;

const SELECT_CSS = `
.sf-select-primitive {
  position: relative;
  display: inline-block;
  min-width: 0;
  max-width: 100%;
  width: 100%;
}
.sf-select-popover {
  position: fixed;
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px;
  min-width: 0;
  color: var(--sf-ink);
  background: var(--sf-surface);
  border: 1px solid var(--sf-border-strong);
  border-radius: var(--sf-r-ctrl, 8px);
  box-shadow: var(--sf-shadow-md);
  font: 15px/1.5 var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  overflow: hidden;
}
.sf-select-popover .sf-select-menu-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  overflow-y: auto;
  min-height: 0;
  max-height: inherit;
}
.sf-select-popover .sf-select-option {
  cursor: pointer;
  font: inherit;
  min-height: 30px;
}
.sf-select-popover .sf-select-option:focus-visible {
  outline: 2px solid var(--sf-zone-accent);
  outline-offset: -2px;
}
.sf-select-empty {
  padding: 8px 10px;
  font-size: 15px;
  color: var(--sf-ink-3);
}
.sf-select-search-row {
  padding: 2px 2px 4px;
  flex: none;
}
`;

const NARROW_STACK_CSS = `
.sf-narrow-stack {
  display: flex;
  flex-direction: column;
  gap: 8px;
  width: 100%;
  min-width: 0;
  color: var(--sf-ink);
}
.sf-narrow-stack-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  min-height: 30px;
}
.sf-narrow-stack-back {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex: none;
  min-height: 32px;
  padding: 3px 8px 3px 6px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--sf-zone-accent, var(--sf-accent));
  font-size: 15px;
  font-weight: 550;
  cursor: pointer;
}
.sf-narrow-stack-back:hover {
  background: var(--sf-zone-soft, var(--sf-accent-soft));
}
.sf-narrow-stack-title {
  min-width: 0;
  flex: 1 1 auto;
  font-size: 15px;
  font-weight: 600;
  color: var(--sf-ink);
  overflow-wrap: anywhere;
}
.sf-narrow-stack-view {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 10px;
  outline: none;
}
.sf-narrow-stack-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  min-width: 0;
}
`;

const REDUCED_MOTION_CSS = `
@media (prefers-reduced-motion: reduce) {
  .sf-surface-scope *, .sf-dialog-panel, .sf-select-popover {
    animation: none !important;
    transition: none !important;
  }
}
`;

export const SURFACE_STYLES_CSS = [
  SCOPED_PANEL_CSS,
  SHELL_BASE_CSS,
  DIALOG_CSS,
  SELECT_CSS,
  NARROW_STACK_CSS,
  windowStyles,
  REDUCED_MOTION_CSS,
  UI_PRIMITIVES_CSS,
  UI_MOTION_CSS,
].join("\n");

interface SurfaceStyleRecord {
  readonly el: HTMLStyleElement;
  refs: number;
  readonly owned: boolean;
}

const styleRecords = new WeakMap<Document, SurfaceStyleRecord>();

function resolveDoc(doc?: Document | null): Document | null {
  if (doc) return doc;
  return typeof document !== "undefined" ? document : null;
}

/**
 * Ensure the single `<style data-sf-surface-styles="v3">` tag exists and increment its usage count.
 * Reuses an existing tag with that attribute (never inserts a duplicate, never rewrites its text).
 */
export function acquireSurfaceStyles(doc?: Document | null): HTMLStyleElement | null {
  const d = resolveDoc(doc);
  if (!d) return null;

  const existingRecord = styleRecords.get(d);
  if (existingRecord && existingRecord.el.isConnected) {
    existingRecord.refs += 1;
    return existingRecord.el;
  }

  const parent = d.head ?? d.documentElement;
  if (!parent) return null;

  const preexisting = parent.querySelector<HTMLStyleElement>(SURFACE_STYLE_SELECTOR)
    ?? d.querySelector<HTMLStyleElement>(SURFACE_STYLE_SELECTOR);
  if (preexisting) {
    styleRecords.set(d, { el: preexisting, refs: 1, owned: false });
    return preexisting;
  }

  const el = d.createElement("style");
  el.setAttribute(SURFACE_STYLE_ATTR, SURFACE_STYLE_VERSION);
  el.textContent = SURFACE_STYLES_CSS;
  parent.appendChild(el);
  styleRecords.set(d, { el, refs: 1, owned: true });
  return el;
}

/**
 * Decrement usage count for a previously acquired tag. Only removes a tag that this module
 * created itself once the count reaches zero; externally supplied tags are never removed.
 */
export function releaseSurfaceStyles(doc?: Document | null): void {
  const d = resolveDoc(doc);
  if (!d) return;
  const rec = styleRecords.get(d);
  if (!rec) return;
  rec.refs -= 1;
  if (rec.refs > 0) return;
  styleRecords.delete(d);
  if (rec.owned && rec.el.isConnected) rec.el.remove();
}

/** Non-mutating helper: ensure style tag once without reference counting (for one-shot renders). */
export function ensureSurfaceStyles(doc?: Document | null): HTMLStyleElement | null {
  const d = resolveDoc(doc);
  if (!d) return null;
  const found = d.querySelector<HTMLStyleElement>(SURFACE_STYLE_SELECTOR);
  if (found) return found;
  const parent = d.head ?? d.documentElement;
  if (!parent) return null;
  const el = d.createElement("style");
  el.setAttribute(SURFACE_STYLE_ATTR, SURFACE_STYLE_VERSION);
  el.textContent = SURFACE_STYLES_CSS;
  parent.appendChild(el);
  return el;
}
