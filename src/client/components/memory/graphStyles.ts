/**
 * Self-contained styles for RelationGraphLens (2.X deep-sea star map aesthetic).
 * Scoped under `.rg-root` with dedicated `rg-*` class names so outer `.mem-*` rules never
 * leak gold/warn/danger colors or fixed 304px side rails into the graph.
 * All user-readable text is >=15px and every color is fixed cool deep-sea cyan/violet/slate.
 */
import type { CSSProperties } from "react";

export const RELATION_GRAPH_VARS: Record<"abyss" | "paper", CSSProperties> = {
  abyss: {
    "--n1k-g-knowledge": "#6cf9ea",
    "--n1k-g-memory": "#d2adff",
    "--n1k-g-label-bg": "#08182d",
    "--n1k-g-label-fg": "#ffffff",
    "--n1k-g-node-core": "#ffffff",
    "--n1k-g-node-ring": "rgba(255, 255, 255, 0.88)",
  } as CSSProperties,
  paper: {
    "--n1k-g-knowledge": "#0b7c86",
    "--n1k-g-memory": "#6941c6",
    "--n1k-g-label-bg": "#ffffff",
    "--n1k-g-label-fg": "#10233f",
    "--n1k-g-node-core": "#ffffff",
    "--n1k-g-node-ring": "#ffffff",
  } as CSSProperties,
};

export const RELATION_GRAPH_STYLES = `
.rg-root {
  --sea: #6cf9ea;
  --faint: #a8c3d2;
  position: relative;
  isolation: isolate;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid #192e49;
  background: linear-gradient(111deg, #071a29, #071325 52%, #121431);
  color: #f1faff;
  color-scheme: dark;
  box-shadow: 0 4px 14px rgba(11, 28, 51, 0.18);
  font-size: 15px;
  line-height: 1.45;
}
.mem-workspace .rg-root,
.mem-workspace .mem-cgraph.rg-root {
  position: relative;
  isolation: isolate;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-radius: 12px;
  border: 1px solid #192e49;
  background: linear-gradient(111deg, #071a29, #071325 52%, #121431);
  color: #f1faff;
  box-shadow: 0 4px 14px rgba(11, 28, 51, 0.18);
}
.rg-root *, .rg-root *::before, .rg-root *::after { box-sizing: border-box; }
.rg-root button {
  font-family: inherit;
  font-size: 15px;
  line-height: 1.3;
  -webkit-tap-highlight-color: transparent;
}
.rg-root input { font-family: inherit; }
.rg-root button:focus-visible,
.rg-root input:focus-visible,
.rg-root [tabindex]:focus-visible {
  outline: 2px solid var(--sea, #6cf9ea);
  outline-offset: 2px;
}
.mem-workspace .rg-root button:focus-visible,
.mem-workspace .rg-root input:focus-visible {
  outline: 2px solid var(--sea, #6cf9ea);
  outline-offset: 2px;
}

/* Top minimal toolbar: filter + quick locate + refresh (+ tiny theme toggle) */
.rg-toolbar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(203, 225, 255, 0.12);
  background: rgba(5, 16, 30, 0.32);
  color: #e1ecff;
  font-size: 15px;
}
.rg-filters {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 3px;
  border-radius: 8px;
  background: rgba(209, 233, 255, 0.05);
  border: 1px solid rgba(204, 225, 255, 0.14);
  flex: none;
}
.rg-filter-btn {
  appearance: none;
  cursor: pointer;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: #b9d2e8;
  font-size: 15px;
  min-height: 32px;
  padding: 4px 12px;
  white-space: nowrap;
  transition: background-color 120ms ease, color 120ms ease, border-color 120ms ease;
}
.rg-filter-btn:hover { background: rgba(209, 233, 255, 0.09); color: #f1faff; }
.rg-filter-btn[aria-pressed="true"] {
  background: rgba(108, 249, 234, 0.15);
  border-color: rgba(108, 249, 234, 0.35);
  color: #b5fff6;
  font-weight: 600;
}
.rg-search {
  position: relative;
  flex: 1 1 200px;
  min-width: 170px;
  max-width: 340px;
  display: flex;
  align-items: center;
}
.rg-search-icon {
  position: absolute;
  left: 10px;
  display: inline-flex;
  color: #9db6cf;
  pointer-events: none;
  z-index: 1;
}
.rg-search-input {
  width: 100%;
  height: 36px;
  padding: 4px 12px 4px 33px;
  border-radius: 7px;
  border: 1px solid rgba(204, 225, 255, 0.22);
  background: rgba(209, 233, 255, 0.06);
  color: #e1ecff;
  font-size: 15px;
  outline: none;
}
.rg-search-input::placeholder { color: #9db6cf; font-size: 15px; opacity: 1; }
.rg-search-input:focus {
  border-color: #6cf9ea;
  background: rgba(8, 24, 45, 0.9);
  box-shadow: 0 0 0 2px rgba(108, 249, 234, 0.12);
}
.rg-hits {
  position: absolute;
  left: 0;
  top: calc(100% + 6px);
  z-index: 40;
  width: max(100%, 260px);
  max-width: min(360px, 88vw);
  max-height: 264px;
  overflow-y: auto;
  background: #101e35;
  border: 1px solid #35517a;
  border-radius: 8px;
  box-shadow: 0 12px 28px rgba(0, 0, 0, 0.42);
  padding: 4px;
  scrollbar-width: thin;
  scrollbar-color: rgba(157, 176, 209, 0.45) transparent;
}
.rg-hit {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: #f1faff;
  font-size: 15px;
  text-align: left;
  cursor: pointer;
}
.rg-hit:hover, .rg-hit:focus-visible { background: rgba(108, 249, 234, 0.12); color: #ffffff; }
.rg-hit-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #6cf9ea; }
.rg-hit-dot[data-side="memory"] { background: #d2adff; }
.rg-hit-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 15px;
}
.rg-hit-kind { flex: none; color: #a8c3d2; font-size: 15px; }
.rg-hit-empty { padding: 8px 10px; color: #a8c3d2; font-size: 15px; }
.rg-toolbar-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 6px; flex: none; }
.rg-tool-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 4px 12px;
  border-radius: 7px;
  border: 1px solid rgba(204, 225, 255, 0.22);
  background: rgba(209, 233, 255, 0.06);
  color: #e1ecff;
  font-size: 15px;
  cursor: pointer;
}
.rg-tool-btn:hover:not(:disabled) { background: rgba(209, 233, 255, 0.13); border-color: rgba(108, 249, 234, 0.4); }
.rg-tool-btn:disabled { opacity: 0.55; cursor: default; }
.rg-tool-btn svg { display: block; flex: none; }
.rg-icon-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 7px;
  border: 1px solid rgba(204, 225, 255, 0.18);
  background: rgba(209, 233, 255, 0.04);
  color: #b9d2e8;
  cursor: pointer;
}
.rg-icon-btn:hover { background: rgba(209, 233, 255, 0.12); color: #f1faff; }

/* Neutral error bar (slate blue-grey only, never danger red or warn amber) */
.rg-error {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: 10px 14px 0;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid rgba(160, 190, 230, 0.32);
  background: rgba(16, 30, 53, 0.95);
  color: #e1ecff;
  font-size: 15px;
}
.rg-error-text { min-width: 0; overflow-wrap: anywhere; font-size: 15px; color: #e1ecff; }
.rg-error-wrap {
  flex: 1 1 0;
  min-height: 260px;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
}
.rg-error-wrap .rg-error { margin: 0; width: 100%; max-width: 720px; }
.rg-btn-ghost {
  appearance: none;
  flex: none;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 6px;
  border: 1px solid rgba(108, 249, 234, 0.35);
  background: rgba(108, 249, 234, 0.08);
  color: #a8fff5;
  font-size: 15px;
  cursor: pointer;
}
.rg-btn-ghost:hover { background: rgba(108, 249, 234, 0.16); color: #ffffff; }

/* Stage & dual-brain star map */
.rg-stage { flex: 1 1 0; min-height: 0; position: relative; display: flex; flex-direction: column; }
.rg-brains {
  flex: 1 1 0;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  width: 100%;
}
.rg-pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  position: relative;
  font-size: 15px;
  --sea: #6cf9ea;
  --faint: #a8c3d2;
  --fog: 23, 154, 170;
  --card-border: rgba(108, 249, 234, 0.35);
  --n1k-g-folder: #134e5c;
  --n1k-g-active: #d8fffa;
  --n1k-g-pulse: rgba(216, 255, 250, 0.85);
  background: radial-gradient(ellipse at 50% 48%, rgba(23, 154, 170, 0.16), transparent 71%);
  color: #6cf9ea;
}
.rg-pane[data-side="memory"] {
  --sea: #d2adff;
  --faint: #bdbedf;
  --fog: 137, 95, 240;
  --card-border: rgba(210, 173, 255, 0.35);
  --n1k-g-folder: #443582;
  --n1k-g-active: #f2e6ff;
  --n1k-g-pulse: rgba(242, 230, 255, 0.85);
  background: radial-gradient(ellipse at 50% 48%, rgba(137, 95, 240, 0.16), transparent 71%);
  color: #d2adff;
}
.rg-pane + .rg-pane { border-left: 1px solid rgba(203, 225, 255, 0.12); }
.rg-pane-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px 10px;
  flex-wrap: wrap;
  padding: 10px 14px 6px;
  flex: none;
  color: #f1faff;
}
.rg-pane-heading { display: flex; align-items: baseline; gap: 10px; min-width: 0; flex-wrap: wrap; }
.rg-pane-title {
  font-size: 17px;
  font-weight: 650;
  line-height: 1.35;
  color: #f1faff;
  white-space: nowrap;
}
.rg-pane-count { font-size: 15px; line-height: 1.35; color: var(--faint); white-space: nowrap; }
.rg-zoom { display: inline-flex; align-items: center; gap: 2px; flex: none; color: var(--sea); }
.rg-zoom-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--sea);
  cursor: pointer;
}
.rg-zoom-btn:hover:not(:disabled) { background: rgba(255, 255, 255, 0.1); color: #ffffff; }
.rg-zoom-btn:disabled { opacity: 0.38; cursor: default; }
.rg-zoom-btn svg { display: block; flex: none; }
.rg-zoom-val {
  min-width: 46px;
  text-align: center;
  font-size: 15px;
  color: #e1ecff;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.rg-viewport {
  position: relative;
  flex: 1 1 0;
  min-height: 300px;
  overflow: hidden;
  color: var(--sea);
}
.rg-viewport .n1k-gsvg {
  display: block;
  width: 100%;
  height: 100%;
  overflow: hidden;
  user-select: none;
  touch-action: none;
}
.rg-root .n1k-gnode { cursor: pointer; transition: opacity 0.14s ease; }
.rg-root .n1k-gnode:focus { outline: none; }
.rg-root .n1k-gnode[data-side="knowledge"] { color: #6cf9ea; }
.rg-root .n1k-gnode[data-side="memory"] { color: #d2adff; }
.rg-root[data-cgraph-theme="paper"] .n1k-gnode[data-side="knowledge"] { color: #0b7c86; }
.rg-root[data-cgraph-theme="paper"] .n1k-gnode[data-side="memory"] { color: #6941c6; }
.rg-root .n1k-gpulse { animation: rg-current 5.6s linear infinite; pointer-events: none; }
@keyframes rg-current { to { stroke-dashoffset: -100; } }
@media (prefers-reduced-motion: reduce) {
  .rg-root .n1k-gpulse { animation: none; }
  .rg-root .rg-spin { animation: none; }
}
.rg-root .n1k-contours { opacity: 0.55; }
.rg-root .n1k-node-labels rect,
.rg-root .n1k-gsvg [data-graph-caption] rect {
  fill: var(--n1k-g-label-bg, #08182d);
  fill-opacity: 0.92;
  stroke: currentColor;
  stroke-opacity: 0.55;
  rx: 5px;
}
.rg-root .n1k-node-labels [data-graph-caption]:hover rect {
  fill: #163054;
  stroke-opacity: 1;
}
.rg-root .n1k-node-labels text,
.rg-root .n1k-gsvg [data-graph-caption] text {
  fill: var(--n1k-g-label-fg, #ffffff);
  font-size: 15px;
  font-weight: 600;
  stroke: none;
  paint-order: normal;
  pointer-events: none;
}

/* Pane empty, load-more and global states */
.rg-pane-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 16px;
  text-align: center;
  color: var(--faint);
  font-size: 15px;
}
.rg-pane-empty span { font-size: 15px; color: var(--faint); }
.rg-load-more {
  appearance: none;
  position: absolute;
  left: 12px;
  bottom: 10px;
  z-index: 3;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid rgba(204, 225, 255, 0.26);
  background: rgba(10, 25, 44, 0.88);
  color: #cfe6ff;
  font-size: 15px;
  cursor: pointer;
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
}
.rg-load-more:hover { border-color: var(--sea); color: #ffffff; }
.rg-state, .rg-empty {
  flex: 1 1 0;
  min-height: 280px;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  color: #a8c3d2;
  font-size: 16px;
}
.rg-state span, .rg-empty span { font-size: 16px; color: #a8c3d2; }
.rg-spinner {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: 2px solid rgba(108, 249, 234, 0.22);
  border-top-color: #6cf9ea;
  animation: rg-spin 0.9s linear infinite;
}
.rg-spin { animation: rg-spin 0.9s linear infinite; transform-origin: center; }
@keyframes rg-spin { to { transform: rotate(360deg); } }

/* Floating on-demand node inspector (absolute overlay, zero flex width cost) */
.rg-detail {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 12;
  width: min(284px, calc(100% - 20px));
  max-height: calc(100% - 20px);
  overflow-y: auto;
  overscroll-behavior: contain;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 13px;
  border-radius: 10px;
  border: 1px solid var(--card-border, rgba(108, 249, 234, 0.35));
  background: linear-gradient(120deg, rgba(var(--fog), 0.14), transparent 65%), rgba(10, 25, 44, 0.94);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.38);
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  color: #f1faff;
  font-size: 15px;
  line-height: 1.45;
  scrollbar-width: thin;
  scrollbar-color: rgba(157, 176, 209, 0.45) transparent;
}
.rg-detail-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex: none; }
.rg-detail-kind { display: inline-flex; align-items: center; gap: 7px; color: var(--sea); font-size: 15px; font-weight: 600; }
.rg-detail-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--sea); box-shadow: 0 0 8px rgba(var(--fog), 0.8); flex: none; }
.rg-detail-close {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: rgba(209, 233, 255, 0.06);
  color: #cfe2f5;
  cursor: pointer;
  flex: none;
}
.rg-detail-close:hover { background: rgba(209, 233, 255, 0.16); color: #ffffff; }
.rg-detail-title {
  margin: 0;
  font-size: 17px;
  font-weight: 650;
  line-height: 1.38;
  color: #f7fbff;
  overflow-wrap: anywhere;
}
.rg-detail-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; color: var(--faint); font-size: 15px; }
.rg-detail-meta span { font-size: 15px; color: var(--faint); }
.rg-detail-sep { opacity: 0.6; }
.rg-detail-summary {
  margin: 0;
  font-size: 15px;
  line-height: 1.55;
  color: #d6e6f7;
  overflow-wrap: anywhere;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.rg-detail-tags { display: flex; flex-wrap: wrap; gap: 5px; }
.rg-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 7px;
  border-radius: 4px;
  border: 1px solid rgba(204, 225, 255, 0.2);
  background: rgba(209, 233, 255, 0.05);
  color: #c8dcf2;
  font-size: 15px;
  line-height: 1.35;
}
.rg-detail-note {
  padding: 6px 8px;
  border-radius: 6px;
  border-left: 2px solid #6cb8ff;
  background: rgba(30, 58, 96, 0.38);
  color: #d6e8ff;
  font-size: 15px;
  overflow-wrap: anywhere;
}
.rg-detail-actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 7px; flex: none; }
.rg-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-height: 34px;
  padding: 5px 10px;
  border-radius: 6px;
  border: 1px solid rgba(204, 225, 255, 0.24);
  background: rgba(209, 233, 255, 0.08);
  color: #eef7ff;
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
}
.rg-btn:hover { background: rgba(209, 233, 255, 0.16); border-color: var(--sea); color: #ffffff; }
.rg-btn-primary {
  background: rgba(var(--fog), 0.2);
  border-color: var(--card-border, rgba(108, 249, 234, 0.35));
  color: #e8fffc;
}
.rg-pane[data-side="knowledge"] .rg-btn-primary { color: #b8fff6; }
.rg-pane[data-side="memory"] .rg-btn-primary { color: #ecd9ff; }
.rg-btn-primary:hover { background: rgba(var(--fog), 0.3); }
.rg-btn-focus[aria-pressed="true"] {
  background: rgba(var(--fog), 0.26);
  border-color: var(--sea);
  color: #ffffff;
}
.rg-detail-subactions { display: flex; align-items: center; gap: 12px; flex: none; }
.rg-link-btn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 1px 0;
  color: #9fd8ff;
  font-size: 15px;
  cursor: pointer;
  text-align: left;
}
.rg-link-btn:hover { color: #e5f6ff; text-decoration: underline; text-underline-offset: 3px; }
.rg-detail-origin {
  padding: 6px 8px;
  border-radius: 6px;
  background: rgba(2, 12, 26, 0.5);
  border: 1px solid rgba(204, 225, 255, 0.12);
  color: #c5daef;
  font-size: 15px;
  line-height: 1.5;
  overflow-wrap: anywhere;
  max-height: 92px;
  overflow-y: auto;
}
.rg-detail-neighbors {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 8px;
  border-top: 1px solid rgba(203, 225, 255, 0.12);
  flex: none;
}
.rg-neighbors-head { font-size: 15px; color: var(--faint); }
.rg-neighbor-list {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  max-height: 108px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: rgba(157, 176, 209, 0.45) transparent;
}
.rg-neighbor {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 3px 8px;
  border-radius: 5px;
  border: 1px solid rgba(204, 225, 255, 0.16);
  background: rgba(209, 233, 255, 0.06);
  color: #e6f2ff;
  font-size: 15px;
  cursor: pointer;
}
.rg-neighbor:hover { border-color: var(--sea); background: rgba(var(--fog), 0.16); }
.rg-neighbor-rel { font-size: 15px; color: var(--sea); flex: none; }
.rg-neighbor-label {
  font-size: 15px;
  min-width: 0;
  max-width: 136px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Single-line bottom legend */
.rg-legend {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 16px;
  padding: 7px 14px;
  border-top: 1px solid rgba(203, 225, 255, 0.12);
  background: rgba(5, 16, 30, 0.28);
  color: #a8c3d2;
  font-size: 15px;
}
.rg-legend-item { display: inline-flex; align-items: center; gap: 6px; font-size: 15px; color: #a8c3d2; }
.rg-legend-glyph { font-size: 15px; line-height: 1; color: #6cf9ea; }
.rg-legend-glyph.rg-legend-violet { color: #d2adff; }
.rg-legend-line { display: inline-block; width: 20px; height: 0; border-top: 2px solid #8fd9e6; }
.rg-legend-line.rg-legend-dashed { border-top: 2px dashed #b49af2; }

/* Narrow mobile layout switch (only visible <=900px) */
.rg-narrow-bar { display: none; }

/* Optional explicit light-sea skin (only after user clicks the tiny theme toggle; default is abyss) */
.rg-root[data-cgraph-theme="paper"] {
  color-scheme: light;
  background: linear-gradient(111deg, #eef7fc, #e6f1fb 52%, #eceffb);
  border-color: #c4d9ee;
  color: #10233f;
}
.mem-workspace .mem-cgraph.rg-root[data-cgraph-theme="paper"] {
  background: linear-gradient(111deg, #eef7fc, #e6f1fb 52%, #eceffb);
  border-color: #c4d9ee;
  color: #10233f;
}
.rg-root[data-cgraph-theme="paper"] .rg-toolbar,
.rg-root[data-cgraph-theme="paper"] .rg-legend {
  background: rgba(255, 255, 255, 0.55);
  border-color: rgba(30, 70, 120, 0.14);
  color: #334e6f;
}
.rg-root[data-cgraph-theme="paper"] .rg-filters { background: rgba(255, 255, 255, 0.7); border-color: rgba(30, 70, 120, 0.16); }
.rg-root[data-cgraph-theme="paper"] .rg-filter-btn { color: #33506f; }
.rg-root[data-cgraph-theme="paper"] .rg-filter-btn:hover { background: rgba(11, 124, 134, 0.08); color: #10233f; }
.rg-root[data-cgraph-theme="paper"] .rg-filter-btn[aria-pressed="true"] {
  background: rgba(11, 124, 134, 0.13);
  border-color: rgba(11, 124, 134, 0.35);
  color: #0a5f68;
}
.rg-root[data-cgraph-theme="paper"] .rg-search-input {
  background: rgba(255, 255, 255, 0.88);
  border-color: rgba(30, 70, 120, 0.24);
  color: #10233f;
}
.rg-root[data-cgraph-theme="paper"] .rg-search-input:focus { background: #ffffff; border-color: #0b7c86; box-shadow: 0 0 0 2px rgba(11, 124, 134, 0.14); }
.rg-root[data-cgraph-theme="paper"] .rg-search-input::placeholder { color: #567390; }
.rg-root[data-cgraph-theme="paper"] .rg-tool-btn,
.rg-root[data-cgraph-theme="paper"] .rg-icon-btn { background: rgba(255, 255, 255, 0.85); border-color: rgba(30, 70, 120, 0.22); color: #1c3b5c; }
.rg-root[data-cgraph-theme="paper"] .rg-pane-title { color: #10233f; }
.rg-root[data-cgraph-theme="paper"] .rg-pane[data-side="knowledge"] {
  color: #0b7c86;
  background: radial-gradient(ellipse at 50% 48%, rgba(11, 124, 134, 0.11), transparent 71%);
  --sea: #0b7c86;
  --faint: #3d5c76;
  --n1k-g-folder: #d7eef2;
  --n1k-g-active: #0b7285;
  --n1k-g-pulse: rgba(11, 114, 133, 0.7);
}
.rg-root[data-cgraph-theme="paper"] .rg-pane[data-side="memory"] {
  color: #6941c6;
  background: radial-gradient(ellipse at 50% 48%, rgba(105, 65, 198, 0.1), transparent 71%);
  --sea: #6941c6;
  --faint: #4d5575;
  --n1k-g-folder: #ddd3f8;
  --n1k-g-active: #5b34b5;
  --n1k-g-pulse: rgba(105, 65, 198, 0.7);
}
.rg-root[data-cgraph-theme="paper"] .rg-pane + .rg-pane { border-left-color: rgba(30, 70, 120, 0.14); }
.rg-root[data-cgraph-theme="paper"] .rg-zoom-val { color: #1c3b5c; }
.rg-root[data-cgraph-theme="paper"] .rg-zoom-btn:hover:not(:disabled) { background: rgba(11, 124, 134, 0.1); color: #0b5c64; }
.rg-root[data-cgraph-theme="paper"] .rg-root .n1k-node-labels [data-graph-caption]:hover rect,
.rg-root[data-cgraph-theme="paper"] .n1k-node-labels [data-graph-caption]:hover rect { fill: #e6f3fb; }
.rg-root[data-cgraph-theme="paper"] .rg-legend-item,
.rg-root[data-cgraph-theme="paper"] .rg-legend { color: #3d5c76; }

@media (max-width: 900px) {
  .mem-workspace .mem-cgraph.rg-root { overflow-y: auto; }
  .rg-root { overflow-y: auto; }
  .rg-toolbar { padding: 8px 12px; gap: 8px; }
  .rg-search { flex: 1 1 180px; }
  .rg-toolbar-actions { margin-left: auto; }
  .rg-narrow-bar { display: flex; align-items: center; gap: 6px; padding: 8px 12px 0; flex: none; flex-wrap: wrap; }
  .rg-narrow-btn {
    appearance: none;
    flex: 1 1 auto;
    min-height: 34px;
    padding: 4px 10px;
    border-radius: 6px;
    border: 1px solid rgba(204, 225, 255, 0.2);
    background: rgba(209, 233, 255, 0.05);
    color: #cfe2f5;
    font-size: 15px;
    cursor: pointer;
    white-space: nowrap;
  }
  .rg-narrow-btn[aria-pressed="true"] {
    background: rgba(108, 249, 234, 0.14);
    border-color: rgba(108, 249, 234, 0.4);
    color: #b5fff6;
    font-weight: 600;
  }
  .rg-stage { flex: 1 0 auto; }
  .rg-brains { flex: 1 0 auto; grid-template-columns: minmax(0, 1fr); }
  .rg-pane { min-height: 430px; }
  .rg-pane + .rg-pane { border-left: none; }
  .rg-root[data-narrow="both"] .rg-pane + .rg-pane { border-top: 1px solid rgba(203, 225, 255, 0.14); }
  .rg-viewport { min-height: 320px; flex: 1 1 auto; }
  .rg-root[data-narrow="knowledge"] .rg-pane[data-side="memory"],
  .rg-root[data-narrow="memory"] .rg-pane[data-side="knowledge"] { display: none; }
  .rg-legend { padding: 8px 12px; gap: 4px 12px; }
}
`;
