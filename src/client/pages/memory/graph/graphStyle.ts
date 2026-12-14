export const graphStyle = `
.sf-atlas .atlas-graph {display:grid; gap:14px; grid-template-columns:minmax(0,1fr)}
.sf-atlas .atlas-brains {
  display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px;align-items:start;
}
.sf-atlas .atlas-brain {
  border-radius:10px;border:var(--atlas-rule);background:var(--sf-surface);overflow-wrap:anywhere;
}
.sf-atlas :is(.atlas-brain-head,.atlas-brain-foot,.atlas-detail) {
  display:grid;grid-template-columns:minmax(0,1fr);padding:14px;gap:10px;
}
.sf-atlas .atlas-brain-head strong {font-weight:660;font-size:15px}
.sf-atlas .atlas-sonar {
  display:grid;place-items:center;position:relative; height:clamp(245px, 33vh, 520px);
  background-color:var(--sf-surface-subtle);
  background-image:radial-gradient(var(--sf-border) .8px, transparent 1px);
  background-size:14px 14px; border-block:var(--atlas-rule);
}
.sf-atlas .atlas-sonar > svg {position:absolute;inset:0}
.sf-atlas .atlas-sonar [data-graph-node] {transition:opacity .14s}
.sf-atlas .atlas-sonar [data-graph-node]:hover {filter:drop-shadow(0 0 3px var(--sf-zone-line))}
.sf-atlas .atlas-hover-label {
  background:var(--sf-surface);position:absolute;left:8px;right:8px;bottom:6px;padding:4px 8px;
  border:var(--atlas-rule);font-size:12px;border-radius:4px;pointer-events:none;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap;
}
.sf-atlas .atlas-brain-foot {font-size:12px;gap:4px;padding-block:7px 12px}
.sf-atlas .atlas-brain-foot input {width:min(100px,18cqi);accent-color:var(--sf-zone-accent)}
.sf-atlas .atlas-brain-foot .atlas-icon {font-size:18px}
.sf-atlas .atlas-detail {border-top:var(--atlas-rule)}
.sf-atlas .atlas-detail details button {display:block;font-size:12px;margin-top:6px}
@container sf (max-width:850px) {
  .sf-atlas .atlas-brains {grid-template-columns:minmax(0,1fr)}
}
`;
