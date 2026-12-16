export const graphStyle = `
/* Every memory sub-view keeps the same Seascape header. Only the mast's
   compact-mode toggle may hide the illustration and overline; the graph tab
   must never collapse the shared header on its own. */
.sf-atlas .atlas-graph {display:grid;gap:12px;grid-template-columns:minmax(0,1fr)}
.sf-atlas .atlas-brains {
  display:grid;grid-template-columns:repeat(2,minmax(0,1fr));border-radius:12px;
  color:#f1faff;background:linear-gradient(111deg,#071a29,#071325 52%,#121431);
  border:1px solid #192e49;box-shadow:0 4px 14px #0b1c3310;
}
.sf-atlas .atlas-brain {
  --sea:#6cf9ea;--fog:23,154,170;--faint:#a8c3d2;
  background:radial-gradient(ellipse at 50% 48%,rgba(var(--fog),.21),transparent 71%);
  display:flex;flex-direction:column;min-width:0;overflow-wrap:anywhere;
}
.sf-atlas .atlas-brain[data-side=ai] {
  --sea:#d2adff;--fog:137,95,240;--faint:#bdbedf;
}
.sf-atlas .atlas-brains:not([data-solo]) .atlas-brain + .atlas-brain {border-left:1px solid #cbe1ff25}
.sf-atlas .atlas-brains[data-solo] {grid-template-columns:minmax(0,1fr)}
.atlas-brains[data-solo=human] [data-side=ai],.atlas-brains[data-solo=ai] [data-side=human]{display:none}
.sf-atlas :is(.atlas-brain-head,.atlas-brain-foot) {display:grid;grid-template-columns:minmax(0,1fr);padding:15px 19px;gap:7px}
.sf-atlas .atlas-brain-head {padding-bottom:4px}
.sf-atlas .atlas-brain-head strong {font-weight:680;font-size:17px}
.sf-atlas .atlas-brain-head :is(svg,.sf-mono) {color:var(--sea)}
.sf-atlas .atlas-brain-head .sf-mono {font-size:11px;letter-spacing:.15em}
.sf-atlas .atlas-brain :is(.atlas-meta,.atlas-totals,.atlas-no-nodes){color:var(--faint);font-size:12px}
.sf-atlas .atlas-zoom-side {color:var(--sea);border:none;background:none;display:flex;align-items:center;gap:5px;padding:5px;font-size:12px;border-radius:5px}
.sf-atlas .atlas-filters {display:flex;gap:7px;flex-wrap:wrap;margin-top:4px}
.sf-atlas .atlas-filters :is(.sf-select-trigger,input) {
  border:1px solid #cce1ff38;color:#e1ecff;background:#d1e9ff0a;font-size:12px;min-height:31px;height:31px;
  width:100%;padding:4px 9px;border-radius:5px;
}
.sf-atlas .atlas-filters :is(.sf-select-trigger:not(:disabled):hover,input:focus){border-color:var(--sea)}
.sf-atlas .atlas-finder {position:relative;flex:1;min-width:88px}
.sf-atlas .atlas-finder input::placeholder {color:var(--faint)}
.sf-atlas .atlas-hits {
  position:absolute;right:0;top:100%;z-index:2;width:max(100%,min(285px,66cqi));max-height:220px;overflow:auto;
  background:#101e35;border:1px solid #465778;border-radius:6px;padding:4px;font-size:13px;
}
.sf-atlas .atlas-finder:not(:focus-within) .atlas-hits {display:none}
.sf-atlas .atlas-hits button {display:block;width:100%;padding:7px;text-align:left;border:0;background:none;color:white}
.sf-atlas .atlas-hits button:is(:hover,:focus-visible),.sf-atlas .atlas-zoom-side:hover {background:#ffffff20}
.sf-atlas .atlas-sonar {
  display:grid;place-items:center;position:relative;height:clamp(298px,min(calc(var(--sf-height,100vh) - 478px),40cqi),680px);
  color:var(--sea);background:radial-gradient(ellipse at 50% 52%,rgba(var(--fog),.15),transparent 66%);
  isolation:isolate;overflow:hidden;
}
.sf-atlas .atlas-brains[data-solo] .atlas-sonar {height:clamp(390px,65vh,850px)}
.sf-atlas .atlas-sonar > svg {position:absolute;inset:0;user-select:none;z-index:1}
/* v3.1: the decorative tech curves are an independent, inert background layer (never inside the
   interactive graph SVG). slice fills any panel aspect; horizontal + vertical CSS masks fade
   every edge so no curve is ever hard-cut at the panel boundary (widths, solo, zoom, themes). */
.sf-atlas .atlas-tidal {
  position:absolute;inset:0;z-index:0;overflow:hidden;pointer-events:none;
  -webkit-mask-image:linear-gradient(90deg,transparent 0,#000 10%,#000 90%,transparent 100%),linear-gradient(180deg,transparent 0,#000 8%,#000 92%,transparent 100%);
  mask-image:linear-gradient(90deg,transparent 0,#000 10%,#000 90%,transparent 100%),linear-gradient(180deg,transparent 0,#000 8%,#000 92%,transparent 100%);
  -webkit-mask-composite:source-in;
  mask-composite:intersect;
}
.sf-atlas .atlas-tidal svg {display:block;width:100%;height:100%;pointer-events:none}
.sf-atlas .atlas-sonar [data-graph-node] {cursor:pointer;transition:opacity .14s}
.sf-atlas .atlas-sonar [data-graph-node]:focus {outline:none}
.sf-atlas .atlas-sonar [data-graph-node]:focus-visible > circle {stroke:#fff;stroke-width:2px}
.sf-atlas .atlas-node-labels [data-graph-caption] {cursor:pointer}
.sf-atlas .atlas-node-labels [data-graph-caption]:hover rect {stroke-opacity:1;fill:#163054}
.sf-atlas .atlas-sonar > svg:focus {outline:none}
.sf-atlas .atlas-sonar[data-dragging=true] .atlas-detail {visibility:hidden}
.sf-atlas .atlas-detail {
  position:absolute;z-index:2;display:flex;flex-direction:column;gap:4px;
  color:#f2f8ff;min-height:0;padding:7px 9px 9px;overflow:hidden;
  background:linear-gradient(120deg,rgba(var(--fog),.15),transparent 65%),#0a192cef;
  border:1px solid rgba(var(--fog),.82);border-radius:9px;box-shadow:0 5px 19px #0005;
  backdrop-filter:blur(12px);font-size:12px;line-height:1.4;
}
.sf-atlas .atlas-detail button {
  padding:0;display:inline-flex;align-items:center;justify-content:center;
  background:none;cursor:pointer;color:inherit;font-size:12px;line-height:1.35;
  border:none;border-radius:5px;gap:4px;white-space:nowrap;min-width:0;
}
.sf-atlas .atlas-detail button:focus-visible {outline:1px solid var(--sea);outline-offset:-2px}
.sf-atlas .atlas-detail-title {display:flex;align-items:center;gap:7px;flex:none;height:24px}
.sf-atlas .atlas-detail-title strong,.sf-atlas .atlas-node-meta,
.sf-atlas .atlas-relations :is(span,small) {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;min-width:0}
.sf-atlas .atlas-detail-title strong {flex:1;font-size:14px;letter-spacing:.01em}
.sf-atlas .atlas-detail-mark {width:7px;height:7px;flex:none;border-radius:50%;background:var(--sea);box-shadow:0 0 8px var(--sea)}
.sf-atlas .atlas-detail-mark[data-kind=function] {border-radius:1px;transform:rotate(45deg)}
.sf-atlas .atlas-detail-title button {flex:none;padding:4px;color:#d4e6fc}
.sf-atlas .atlas-node-meta {color:#bacbe0;font-size:11px;line-height:16px;flex:none}
.sf-atlas .atlas-node-actions {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px;flex:none}
.sf-atlas .atlas-node-actions button {height:29px;background:#bbd5ff12;color:#e7ecfa}
.sf-atlas .atlas-node-actions svg {color:var(--sea)}
.sf-atlas .atlas-detail-title .atlas-toggle {background:#cee2ff10;color:var(--sea);padding-inline:6px}
.sf-atlas .atlas-detail-title .atlas-toggle[aria-expanded=true] {background:var(--sea);color:#0c1726;font-weight:650}
.sf-atlas .atlas-detail button:is(:hover,:focus-visible):not(:disabled) {background:#bcd3ff26;color:#fff}
.sf-atlas .atlas-relations {
  display:flex;flex-direction:column;min-height:0;overflow:auto;overscroll-behavior:contain;
  border-top:1px solid #bedfff29;scrollbar-color:#9db0d17d transparent;scrollbar-width:thin;
}
.sf-atlas .atlas-detail[data-rise=true] .atlas-relations {order:-1;border:none;border-bottom:1px solid #bedfff29}
.sf-atlas .atlas-relations button {display:grid;grid-template-columns:15px minmax(0,1fr) auto;flex:none;
  padding:7px 3px;min-height:31px;text-align:left;width:100%}
.sf-atlas .atlas-relations span:first-child {color:var(--sea)}
.sf-atlas .atlas-relations small {font-size:11px;color:var(--faint);max-width:86px}
.sf-atlas .atlas-brain :is(button,input,summary):focus-visible {outline-color:var(--sea)}
.sf-atlas .atlas-hover-label {
  background:#060f20ec;position:absolute;left:12px;right:12px;bottom:6px;padding:6px 9px;
  border:1px solid #d7f3ff42;font-size:12px;border-radius:5px;pointer-events:none;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;
}
.sf-atlas .atlas-brain-foot {font-size:12px;gap:5px;padding-block:5px 14px}
.sf-atlas .atlas-brain-foot input {width:min(94px,18cqi);accent-color:var(--sea);cursor:pointer}
.sf-atlas .atlas-brain .atlas-icon {font-size:18px;background:#ffffff0e;color:white}
.sf-atlas .atlas-brain .atlas-icon:hover{background:#ffffff22}
.sf-atlas .atlas-brain :is(.atlas-wiki,.atlas-brain-foot .atlas-meta span){color:var(--sea)}
.sf-atlas .atlas-legend {gap:16px}
@keyframes sf-current {to{stroke-dashoffset:-100}}
.sf-atlas .atlas-pulse {animation:sf-current 5.6s linear infinite;pointer-events:none}
@media(prefers-reduced-motion:reduce){.sf-atlas .atlas-pulse{display:none}}
/* The graph fills the remaining host height below the shared header. Every
   wrapper can shrink (min-height:0) and only the canvas has a responsive
   floor; very short panes still scroll as a unit instead of clipping controls. */
@container sf (min-width:796px) {
  .sf-atlas:has(> .atlas-graph-page:not([hidden])) {height:100%;min-height:0}
  .sf-atlas .atlas-graph-page:not([hidden]),.sf-atlas .atlas-graph {flex:1 1 0;display:flex;flex-direction:column;min-height:0}
  .sf-atlas .atlas-graph {gap:10px}
  .sf-atlas .atlas-brains {flex:1 1 0;grid-template-rows:minmax(0,1fr);min-height:0}
  .sf-atlas .atlas-brain {min-height:0}
  .sf-atlas .atlas-brain-head,.sf-atlas .atlas-brain-foot {flex:none}
  .sf-atlas .atlas-brain .atlas-sonar,.sf-atlas .atlas-brains[data-solo] .atlas-sonar {
    flex:1 1 0;height:auto;min-height:clamp(160px,calc(var(--sf-height,100dvh) * 0.21),222px);
  }
  .sf-atlas .atlas-graph > .atlas-split,.sf-atlas .atlas-legend {flex:none}
}
.sf-atlas .atlas-pane-switch {display:none}
@container sf (max-width:795px) {
  .sf-atlas .atlas-graph {gap:6px}
  .sf-atlas .atlas-graph > .atlas-split > .atlas-meta,.sf-atlas .atlas-zoom-side {display:none}
  .sf-atlas .atlas-pane-switch {
    display:flex;flex:1;gap:3px;padding:3px;background:var(--sf-surface-subtle);border:var(--atlas-rule);border-radius:7px;
  }
  .sf-atlas .atlas-pane-switch button {
    flex:1;white-space:nowrap;cursor:pointer;border:0;border-radius:4px;padding:4px 8px;
    font-size:12px;line-height:1.55;color:var(--sf-ink-2);background:transparent;
  }
  .sf-atlas .atlas-pane-switch button[aria-pressed=true] {
    color:var(--sf-zone-accent);background:var(--sf-zone-soft);font-weight:650;
  }
  .sf-atlas .atlas-brains:is([data-solo],[data-narrow=human],[data-narrow=ai]) .atlas-brain-head > .atlas-split {display:none}
  .sf-atlas .atlas-brain-foot {display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:3px 6px}
  .sf-atlas .atlas-brain-foot .atlas-row {gap:6px}
  .sf-atlas .atlas-brain-foot .atlas-meta {font-size:11px}
  .sf-atlas .atlas-brain-foot input {width:clamp(39px,14cqi,76px)}
  .sf-atlas .atlas-legend {gap:2px 8px;font-size:11px;line-height:1.35}
  .sf-atlas .atlas-brains:not([data-solo])[data-narrow=human] [data-side=ai],
  .sf-atlas .atlas-brains:not([data-solo])[data-narrow=ai] [data-side=human] {display:none}
  .sf-atlas .atlas-brains {grid-template-columns:minmax(0,1fr)}
  .sf-atlas .atlas-brains:not([data-solo]) .atlas-brain + .atlas-brain {border-left:none}
  .sf-atlas .atlas-brains:not([data-solo])[data-narrow=both] .atlas-brain + .atlas-brain {border-top:1px solid #cbe1ff25}
  .sf-atlas .atlas-brain-head {padding:10px 12px 2px;gap:4px}
  .sf-atlas .atlas-brain-foot {padding:3px 12px 9px}
  .sf-atlas .atlas-sonar,.sf-atlas .atlas-brains[data-solo] .atlas-sonar {
    height:clamp(245px,min(73cqi,calc(var(--sf-height,100vh) - 500px)),490px)
  }
}
@container sf (max-width:545px) {
  .sf-atlas .atlas-graph > .atlas-split > .atlas-row {gap:5px;width:100%}
  .sf-atlas .atlas-graph > .atlas-split .sf-btn {flex:auto;padding-inline:4px;font-size:11px}
}
`;
