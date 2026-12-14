export const graphStyle = `
.sf-atlas:has(.atlas-graph) {gap:12px}
.sf-atlas:has(.atlas-graph) .sf-horizon {
  flex-direction:row; flex-wrap:wrap; align-items:center; justify-content:space-between;
  min-height:0; padding:0; background:none; border:none; gap:8px;
}
.sf-atlas:has(.atlas-graph) :is(.sf-plate,.sf-caption .sf-index,.sf-summary) {display:none}
.sf-atlas:has(.atlas-graph) .sf-title {font-size:21px;margin:0;max-width:none}
.sf-atlas:has(.atlas-graph) .sf-actions {margin-top:0}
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
.sf-atlas :is(.atlas-brain-head,.atlas-brain-foot,.atlas-detail) {display:grid;grid-template-columns:minmax(0,1fr);padding:15px 19px;gap:7px}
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
.sf-atlas .atlas-sonar > svg {position:absolute;inset:0;user-select:none}
.sf-atlas .atlas-sonar [data-graph-node] {cursor:pointer;transition:opacity .14s}
.sf-atlas .atlas-sonar [data-graph-node]:focus {outline:none}
.sf-atlas .atlas-sonar [data-graph-node]:focus-visible > circle {stroke:#fff;stroke-width:2px}
.sf-atlas .atlas-node-labels [data-graph-caption] {cursor:pointer}
.sf-atlas .atlas-node-labels [data-graph-caption]:hover rect {stroke-opacity:1;fill:#163054}
.sf-atlas .atlas-detail summary {color:var(--faint)}
.sf-atlas .atlas-detail summary:hover {color:var(--sea)}
.sf-atlas .atlas-relations {max-height:225px;overflow:auto;overscroll-behavior:contain;padding:2px}
.sf-atlas .atlas-detail {scroll-margin-block:8px}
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
.sf-atlas .atlas-detail {font-size:13px;border-top:1px solid #cbe1ff25}
.sf-atlas .atlas-detail details button {display:block;font-size:12px;margin-top:6px}
.sf-atlas .atlas-legend {gap:16px}
@keyframes sf-current {to{stroke-dashoffset:-100}}
.sf-atlas .atlas-pulse {animation:sf-current 5.6s linear infinite;pointer-events:none}
@media(prefers-reduced-motion:reduce){.sf-atlas .atlas-pulse{display:none}}
@container sf (max-width:795px) {
  .sf-atlas .atlas-brains {grid-template-columns:minmax(0,1fr)}
  .sf-atlas .atlas-brains:not([data-solo]) .atlas-brain + .atlas-brain {border-left:none;border-top:1px solid #cbe1ff25}
  .sf-atlas .atlas-sonar {height:clamp(245px,65cqi,490px)}
}
`;
