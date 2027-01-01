/**
 * Scoped CSS for `<CorpusTriageDialog>`.
 *
 * R4 tokens only (`var(--sf-*)` fallbacks), every visible string is >= 15px, no blended colors,
 * and motion degrades cleanly under `prefers-reduced-motion`.
 */
export const CORPUS_TRIAGE_CSS = `
.sft-root{display:flex;flex-direction:column;gap:16px;color:var(--sf-ink,#101B33);font-family:inherit;font-size:15px;line-height:1.6}
.sft-root p,.sft-root h3,.sft-root dt,.sft-root dd,.sft-root span,.sft-root strong,.sft-root button{font-size:15px}
.sft-root .sf-ui-btn,.sft-root .sf-ui-btn-label,.sft-foot .sf-ui-btn,.sft-foot .sf-ui-btn-label{font-size:15px}
.sft-intro{margin:0;color:var(--sf-ink-2,var(--sf-ink,#101B33));line-height:1.65}
.sft-status{display:flex;flex-direction:column;gap:12px;padding:14px 16px;border:1px solid var(--sf-border,#B7CCF2);border-radius:12px;background:var(--sf-surface,#FFFFFF)}
.sft-status-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.sft-status-title{display:inline-flex;align-items:center;gap:8px;font-size:16px;font-weight:650;color:var(--sf-ink,#101B33)}
.sft-dot{width:10px;height:10px;border-radius:50%;flex:none;background:var(--sf-ink-3,#4E628A)}
.sft-dot-accent{background:var(--sf-accent,#0B63F6)}
.sft-dot-ok{background:var(--sf-ok,#0F7B55)}
.sft-dot-warn{background:var(--sf-warn,#B45309)}
.sft-dot-danger{background:var(--sf-danger,#B42318)}
.sft-indeterminate{position:relative;height:6px;border-radius:999px;background:var(--sf-surface-subtle,#EAF1FF);overflow:hidden}
.sft-indeterminate>span{position:absolute;top:0;bottom:0;left:0;width:38%;border-radius:999px;background:var(--sf-accent,#0B63F6);animation:sft-indeterminate 1.2s ease-in-out infinite}
@keyframes sft-indeterminate{0%{transform:translateX(-110%)}100%{transform:translateX(270%)}}
.sft-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px 16px;margin:0}
.sft-grid>div{display:flex;flex-direction:column;gap:2px;min-width:0}
.sft-grid dt{color:var(--sf-ink-3,#4E628A);font-size:15px;line-height:1.4}
.sft-grid dd{margin:0;color:var(--sf-ink,#101B33);font-weight:600;font-size:15px;line-height:1.5;overflow-wrap:anywhere}
.sft-current-label{margin:0;color:var(--sf-ink-2,var(--sf-ink,#101B33));overflow-wrap:anywhere}
.sft-other-active{margin:0;padding:8px 12px;border-radius:8px;background:var(--sf-warn-soft,#FFF3DF);color:var(--sf-ink,#101B33);border:1px solid var(--sf-warn-border,#F9D593)}
.sft-results{display:flex;flex-direction:column;gap:10px}
.sft-section-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;flex-wrap:wrap}
.sft-section-head h3{margin:0;font-size:16px;font-weight:650;color:var(--sf-ink,#101B33)}
.sft-muted{margin:0;color:var(--sf-ink-3,#4E628A);font-size:15px;line-height:1.5}
.sft-metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}
.sft-metric{display:flex;flex-direction:column;gap:2px;min-width:0;padding:10px 12px;border-radius:10px;border:1px solid var(--sf-border,#B7CCF2);background:var(--sf-surface-subtle,#EAF1FF)}
.sft-metric span{color:var(--sf-ink-2,var(--sf-ink,#101B33));font-size:15px;line-height:1.4}
.sft-metric strong{color:var(--sf-ink,#101B33);font-size:20px;line-height:1.3;font-weight:700}
.sft-empty{display:flex;flex-direction:column;gap:6px;padding:14px 16px;border:1px dashed var(--sf-border,#B7CCF2);border-radius:12px;background:var(--sf-surface-subtle,#EAF1FF)}
.sft-empty strong{font-size:16px;font-weight:650;color:var(--sf-ink,#101B33)}
.sft-empty p{margin:0;color:var(--sf-ink-2,var(--sf-ink,#101B33));line-height:1.6}
.sft-messages{display:flex;flex-direction:column;gap:8px}
.sft-error{padding:10px 12px;border-radius:8px;border:1px solid var(--sf-danger-border,#F3B4AE);background:var(--sf-danger-soft,#FFF1EF);color:var(--sf-ink,#101B33);line-height:1.55;overflow-wrap:anywhere}
.sft-note{margin:0;padding:8px 12px;border-radius:8px;background:var(--sf-surface-subtle,#EAF1FF);color:var(--sf-ink-2,var(--sf-ink,#101B33));line-height:1.55}
.sft-hint{margin:0;color:var(--sf-ink-2,var(--sf-ink,#101B33));line-height:1.6}
.sft-loading{padding:18px 0;color:var(--sf-ink-2,var(--sf-ink,#101B33));text-align:center}
.sft-foot{display:flex;flex-direction:column;gap:10px;width:100%}
.sft-foot-note{margin:0;color:var(--sf-ink-2,var(--sf-ink,#101B33));font-size:15px;line-height:1.5}
.sft-foot-actions{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
@media (max-width:560px){.sft-metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media (prefers-reduced-motion:reduce){.sft-indeterminate>span{animation:none;width:100%;opacity:.55;transform:none}.sft-root *,.sft-foot *{transition:none!important;animation:none!important}}
`;
