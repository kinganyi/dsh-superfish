/**
 * W24 governance settings panels — shared layout styles only.
 * Colors/typography come from the single `--sf-*` token pipeline; no `!important`
 * font locks and no hardcoded teal fallbacks. Controls use `components/ui`.
 */
export const W24_GOV_CSS = `
.w24-gov-root { display:flex; flex-direction:column; gap:16px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink-2); }
.w24-gov-root .w24-gov-card { border:1px solid var(--sf-border); background:var(--sf-surface); border-radius:var(--sf-r-panel, 12px); padding:16px; display:flex; flex-direction:column; gap:12px; text-align:left; }
.w24-gov-root .w24-gov-title { font-size:var(--sf-font-title, 18px); line-height:var(--sf-leading-title, 24px); font-weight:600; margin:0; color:var(--sf-ink); font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.w24-gov-root .w24-gov-sub { color:var(--sf-ink-2); margin:0; }
.w24-gov-root .w24-gov-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w24-gov-root .w24-gov-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:6px 14px;
  border:1px solid var(--sf-border-strong, var(--sf-border)); background:var(--sf-surface); color:var(--sf-ink); border-radius:var(--sf-r-ctrl, 8px);
  font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); font-weight:500; cursor:pointer; font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.w24-gov-root .w24-gov-btn:hover:not(:disabled) { background:var(--sf-surface-hover); }
.w24-gov-root .w24-gov-btn:disabled { opacity:0.5; cursor:not-allowed; }
.w24-gov-root .w24-gov-btn:focus-visible { outline:2px solid var(--sf-focus-ring, var(--sf-accent)); outline-offset:2px; }
.w24-gov-root .w24-gov-input { box-sizing:border-box; min-height:36px; border:1px solid var(--sf-border-strong, var(--sf-border)); background:var(--sf-surface); color:var(--sf-ink);
  border-radius:var(--sf-r-ctrl, 8px); padding:6px 12px; min-width:220px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); outline:none; }
.w24-gov-root .w24-gov-input:is(:focus, :focus-visible) { outline:none; border-color:var(--sf-focus-ring, var(--sf-accent)); box-shadow:0 0 0 3px var(--sf-focus-halo, var(--sf-accent-soft)); }
.w24-gov-root .w24-gov-list { margin:0; padding-left:24px; display:flex; flex-direction:column; gap:8px; }
.w24-gov-root .w24-gov-pre { white-space:pre-wrap; word-break:break-word; margin:0; padding:12px; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface-subtle); }
.w24-gov-root .w24-gov-alert { border:1px solid var(--sf-warn-border); background:var(--sf-warn-soft); color:var(--sf-ink); border-radius:var(--sf-r-ctrl, 8px); padding:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w24-gov-root .w24-gov-tabs { display:flex; gap:8px; flex-wrap:wrap; }
.w24-gov-root .w24-gov-tab { box-sizing:border-box; min-height:36px; border:1px solid var(--sf-border-strong, var(--sf-border)); background:var(--sf-surface); color:var(--sf-ink-2); border-radius:var(--sf-r-ctrl, 8px); padding:6px 12px; cursor:pointer; font-weight:500; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.w24-gov-root .w24-gov-tab:hover { background:var(--sf-surface-hover); }
.w24-gov-root .w24-gov-tab[aria-selected=true] { border-color:var(--sf-accent-border, var(--sf-accent)); color:var(--sf-accent); background:var(--sf-accent-soft); font-weight:600; }
`;
