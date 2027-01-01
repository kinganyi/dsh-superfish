/**
 * Scoped CSS for the onboarding guide entry and first-run floating card.
 *
 * Rules:
 * - `--sf-*` tokens only (with safe fallbacks), every literal font-size is >= 15px.
 * - Typography consumes the shared role tokens (`--sf-font-body/meta/title/heading`) with the
 *   agreed 15/15/18/22px fallbacks, so the global font-size setting applies automatically.
 * - The guide dialog body is the only scroll container; its footer stays fixed (SfDialog).
 * - No CSS color-mixing functions; motion degrades under `prefers-reduced-motion`.
 * - The first-run card is an anchored non-modal float: only the card itself is interactive, there
 *   is no full-viewport wrapper, and it sits below the host window controls safe area.
 */
export const ONBOARDING_GUIDE_CSS = `
.sfg-guide-entry{display:flex;align-items:center;flex:none;position:relative}
.sfg-guide-trigger{box-sizing:border-box;height:32px;min-height:32px;padding:0 10px;border-radius:16px;border:1px solid var(--sf-border-strong,var(--sf-border));background:var(--sf-surface);color:var(--sf-ink);display:inline-flex;align-items:center;gap:6px;font-family:inherit;font-size:15px;font-size:var(--sf-font-body,15px);line-height:22px;font-weight:500;white-space:nowrap;cursor:pointer;flex:none;appearance:none;transition:background-color .16s ease,border-color .16s ease,color .16s ease}
.sfg-guide-trigger svg{flex:none}
.sfg-guide-trigger:hover{border-color:var(--sf-accent);background:var(--sf-surface-hover)}
.sfg-guide-trigger:focus-visible{outline:2px solid var(--sf-accent);outline-offset:2px}
.sfg-guide-root{display:flex;flex-direction:column;gap:14px;min-width:0;color:var(--sf-ink);font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));font-size:15px;font-size:var(--sf-font-body,15px);line-height:1.55}
.sfg-guide-root *{box-sizing:border-box}
.sfg-guide-hero{display:flex;align-items:center;justify-content:space-between;gap:16px;min-width:0;padding:14px 18px;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface-subtle)}
.sfg-guide-hero-copy{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 auto}
.sfg-guide-hero-title{margin:0;font-size:22px;font-size:var(--sf-font-heading,22px);line-height:1.35;font-weight:700;color:var(--sf-ink)}
.sfg-guide-hero-sub{margin:0;font-size:15px;font-size:var(--sf-font-body,15px);line-height:1.55;color:var(--sf-ink-2)}
.sfg-guide-hero-art{display:block;flex:none;width:auto;height:112px;max-width:150px;object-fit:contain}
.sfg-guide-group{margin:0;min-width:0}
.sfg-guide-section-title{margin:0 0 8px;font-size:15px;font-size:var(--sf-font-meta,15px);line-height:1.5;font-weight:650;color:var(--sf-ink-2)}
.sfg-guide-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px;align-items:stretch}
.sfg-guide-card{display:flex;flex-direction:column;min-width:0;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface);overflow:hidden}
.sfg-guide-card-art{position:relative;width:100%;aspect-ratio:16/9;overflow:hidden;background:var(--sf-surface-subtle)}
.sfg-guide-card-art img{display:block;width:100%;height:100%;object-fit:cover}
.sfg-guide-step{position:absolute;top:10px;left:10px;display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;border-radius:999px;border:1px solid var(--sf-border);background:var(--sf-surface);color:var(--sf-ink);font-size:15px;font-size:var(--sf-font-meta,15px);line-height:1;font-weight:700}
.sfg-guide-card-body{display:flex;flex-direction:column;gap:6px;min-width:0;padding:12px 14px 0}
.sfg-guide-card h4{margin:0;font-size:18px;font-size:var(--sf-font-title,18px);line-height:1.4;font-weight:650;color:var(--sf-ink)}
.sfg-guide-card p{margin:0;font-size:15px;font-size:var(--sf-font-body,15px);line-height:1.55;color:var(--sf-ink-2);overflow-wrap:anywhere}
.sfg-guide-card-btn{align-self:stretch;margin:12px 14px 14px;font-size:15px;font-size:var(--sf-font-body,15px)}
.sfg-guide-card-btn .sf-ui-btn-label{font-size:15px;font-size:var(--sf-font-body,15px)}
.sfg-guide-more{border:1px solid var(--sf-border);border-radius:12px;background:var(--sf-surface-subtle);padding:0 14px}
.sfg-guide-more-summary{cursor:pointer;padding:11px 0;font-size:15px;font-size:var(--sf-font-meta,15px);line-height:1.5;font-weight:600;color:var(--sf-ink);list-style-position:inside}
.sfg-guide-more-summary:focus-visible{outline:2px solid var(--sf-accent);outline-offset:2px}
.sfg-guide-more-body{display:flex;flex-direction:column;gap:12px;padding:0 0 14px}
.sfg-guide-more-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.sfg-guide-card-compact{background:var(--sf-surface)}
.sfg-guide-card-compact .sfg-guide-card-body{padding-top:12px}
.sfg-guide-card-compact .sfg-guide-card-btn{margin-top:10px}
.sfg-guide-foot{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;width:100%}
.sfg-guide-foot .sf-ui-btn,.sfg-guide-foot .sf-ui-btn-label{font-size:15px;font-size:var(--sf-font-body,15px)}
.sf-dialog-portal-root .sf-dialog-panel.sfg-guide-dialog .sf-dialog-head{padding:14px 24px;min-height:52px;background:var(--sf-surface);border-bottom:1px solid var(--sf-border);box-shadow:none}
.sf-dialog-portal-root .sf-dialog-panel.sfg-guide-dialog .sf-dialog-head-text{border-inline-start:0;padding-inline-start:0}
.sf-dialog-portal-root .sf-dialog-panel.sfg-guide-dialog .sf-dialog-body{padding:14px 24px 16px;gap:0;scrollbar-gutter:auto}
.sf-dialog-portal-root .sf-dialog-panel.sfg-guide-dialog .sf-dialog-foot{padding:12px 24px;background:var(--sf-surface);border-top:1px solid var(--sf-border)}
@media (max-width:980px){.sfg-guide-grid{grid-template-columns:minmax(0,1fr)}.sfg-guide-more-grid{grid-template-columns:minmax(0,1fr)}.sfg-guide-hero-art{height:88px}}
@media (prefers-reduced-motion:reduce){.sfg-guide-trigger,.sfg-guide-more-summary{transition:none}}
`;

export const ONBOARDING_FIRST_RUN_CSS = `
@keyframes sfg-first-run-in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
.sfg-first-run{pointer-events:auto;box-sizing:border-box;display:flex;flex-direction:column;gap:12px;width:100%;padding:16px 18px;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface);color:var(--sf-ink);font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif));font-size:15px;font-size:var(--sf-font-body,15px);line-height:1.55;box-shadow:var(--sf-shadow-md,0 12px 32px rgba(7,27,38,.16));outline:none;animation:sfg-first-run-in .18s ease-out}
.sfg-first-run-main{display:flex;align-items:flex-start;gap:14px;min-width:0}
.sfg-first-run-art{display:block;flex:none;width:92px;height:92px;object-fit:contain}
.sfg-first-run-copy{display:flex;flex-direction:column;gap:6px;min-width:0;flex:1 1 auto}
.sfg-first-run h2{margin:0;font-size:18px;font-size:var(--sf-font-title,18px);line-height:1.4;font-weight:700;color:var(--sf-ink)}
.sfg-first-run p{margin:0;font-size:15px;font-size:var(--sf-font-body,15px);line-height:1.55;color:var(--sf-ink-2);overflow-wrap:anywhere}
.sfg-first-run-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.sfg-first-run .sf-ui-btn,.sfg-first-run .sf-ui-btn-label{font-size:15px;font-size:var(--sf-font-body,15px)}
.sfg-first-run-error{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:0;padding:8px 12px;border:1px solid var(--sf-danger-border,var(--sf-border));border-radius:8px;background:var(--sf-danger-soft,var(--sf-surface-subtle));color:var(--sf-ink);font-size:15px;font-size:var(--sf-font-meta,15px);line-height:1.55;overflow-wrap:anywhere}
.sfg-first-run-error .sf-ui-btn,.sfg-first-run-error .sf-ui-btn-label{font-size:15px;font-size:var(--sf-font-body,15px)}
@media (max-width:520px){.sfg-first-run-art{display:none}}
@media (prefers-reduced-motion:reduce){.sfg-first-run{animation:none}.sfg-first-run *{transition:none!important;animation:none!important}}
`;
