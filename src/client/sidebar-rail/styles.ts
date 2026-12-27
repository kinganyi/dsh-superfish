/** Scoped sidebar rail styles. Every font-size is >=15px (hard requirement); host DSW tokens with fallbacks. */
export const SIDEBAR_RAIL_STYLE_ATTR = "data-superfish-siderail";

export const sidebarRailCss = `
.sfr-root {
  --sfr-bg: var(--dsw-alias-bg-base, #f6f8fa);
  --sfr-layer: var(--dsw-alias-bg-layer-1, #ffffff);
  --sfr-soft: var(--dsw-alias-bg-layer-2, #eff3f6);
  --sfr-overlay: var(--dsw-alias-bg-overlay, #ffffff);
  --sfr-line: var(--dsw-alias-border-l1, #dfe5eb);
  --sfr-field: var(--dsw-alias-border-l2, #8998a6);
  --sfr-ink: var(--dsw-alias-label-primary, #19283b);
  --sfr-muted: var(--dsw-alias-label-secondary, #506378);
  --sfr-brand: var(--dsw-alias-brand-primary, #1263b7);
  --sfr-error: var(--dsw-alias-state-error-primary, #a73240);
  --sfr-warn: var(--dsw-alias-state-warn-primary, #7a5a00);
  --sfr-success: var(--dsw-alias-state-success-primary, #0f6b46);
  --sfr-sidebar: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base, #f6f8fa));
  box-sizing:border-box; display:flex; flex-direction:column; gap:8px; height:100%; min-height:0; min-width:0;
  padding:6px 12px 0; font-family:'Microsoft YaHei UI','PingFang SC',sans-serif; font-size:15px; line-height:1.5;
  color:var(--sfr-ink); background:var(--sfr-sidebar); overflow-x:hidden; overflow-wrap:anywhere;
}
.sfr-root *, .sfr-root *::before, .sfr-root *::after { box-sizing:border-box; }
.sfr-root button, .sfr-root input, .sfr-root textarea, .sfr-root select { font:inherit; font-size:15px; color:inherit; max-width:100%; }
.sfr-root button { cursor:pointer; border:1px solid var(--sfr-field); border-radius:6px; padding:4px 10px; min-height:32px;
  background:var(--sfr-layer); color:var(--sfr-ink); }
.sfr-root button:hover:enabled { background:var(--sfr-soft); }
.sfr-root button:disabled { opacity:.6; cursor:default; }
.sfr-root button[aria-pressed="true"], .sfr-root button[aria-current="true"] { background:var(--sfr-soft); border-color:var(--sfr-brand); font-weight:700; }
.sfr-root input, .sfr-root textarea, .sfr-root select { border:1px solid var(--sfr-field); border-radius:6px; padding:4px 8px;
  background:var(--sfr-layer); color:var(--sfr-ink); min-width:0; }
.sfr-root textarea { width:100%; resize:vertical; }
.sfr-root h2, .sfr-root h3, .sfr-root h4, .sfr-root p { margin:0; }
.sfr-root h2 { font-size:18px; }
.sfr-root h3 { font-size:17px; }
.sfr-root h4 { font-size:16px; }
.sfr-topbar { display:flex; align-items:center; justify-content:space-between; gap:8px; height:44px; min-height:44px; flex:none; }
.sfr-scope-button { flex:1 1 auto; min-width:0; text-align:left; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
  border-color:transparent; background:transparent; font-weight:600; padding:4px 6px; }
.sfr-partner-link { flex:none; border-color:transparent; background:transparent; color:var(--sfr-brand); font-weight:600; }
.sfr-muted { color:var(--sfr-muted); font-size:15px; }
.sfr-tabs { display:flex; gap:4px; flex-wrap:wrap; }
.sfr-tab { flex:1 1 auto; white-space:nowrap; }
.sfr-badge { display:inline-block; margin-left:4px; min-width:24px; padding:0 5px; border-radius:11px; background:var(--sfr-error);
  color:#fff; font-size:15px; line-height:22px; font-weight:700; text-align:center; }
.sfr-card { border:1px solid var(--sfr-line); border-radius:8px; padding:8px 10px; background:var(--sfr-layer); display:flex; flex-direction:column; gap:6px; }
.sfr-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.sfr-grow { flex:1 1 auto; min-width:0; }
.sfr-session-gate { gap:8px; }
.sfr-session-gate p, .sfr-session-gate select, .sfr-session-gate input, .sfr-session-gate button, .sfr-session-gate summary { font-size:15px; }
.sfr-session-gate summary { cursor:pointer; }
.sfr-uid-fallback { display:flex; flex-direction:column; gap:8px; }
.sfr-uid-fallback summary { font-size:15px; cursor:pointer; }
.sfr-state { padding:8px; border:1px dashed var(--sfr-field); border-radius:6px; color:var(--sfr-muted); }
.sfr-error { padding:6px 8px; border:1px solid var(--sfr-error); border-radius:6px; background:var(--sfr-soft); color:var(--sfr-error); }
.sfr-notice { padding:5px 8px; border:1px solid var(--sfr-brand); border-radius:6px; background:var(--sfr-soft); }
.sfr-warn { padding:5px 8px; border:1px solid var(--sfr-warn); border-radius:6px; background:var(--sfr-soft); color:var(--sfr-warn); }
.sfr-chip { display:inline-flex; align-items:center; gap:4px; border:1px solid var(--sfr-line); border-radius:14px; padding:1px 8px; font-size:15px; }
.sfr-role-badge { border:1px solid var(--sfr-field); border-radius:12px; padding:1px 8px; background:var(--sfr-soft); font-weight:600; }
.sfr-func-list { display:flex; gap:6px; flex-wrap:wrap; }
.sfr-func-chip { display:inline-flex; align-items:center; gap:4px; }
.sfr-question { border-left:3px solid var(--sfr-brand); padding-left:8px; display:flex; flex-direction:column; gap:6px; }
.sfr-options { display:flex; gap:6px; flex-wrap:wrap; }
.sfr-option { text-align:left; }
.sfr-inbox-group { display:flex; flex-direction:column; gap:6px; }
.sfr-inbox-hint { display:flex; align-items:center; gap:6px; padding:4px 8px; border:1px solid var(--sfr-brand); border-radius:6px; background:var(--sfr-soft); }
.sfr-foreign-hint { display:flex; align-items:center; gap:6px; font-size:15px; }
.sfr-foreign-hint button { border-color:transparent; background:transparent; color:var(--sfr-brand); }
.sfr-switch-confirm { border-color:var(--sfr-warn); }
.sfr-session-picker { max-height:40vh; overflow:auto; }
.sfr-session-option { text-align:left; width:100%; }
.sfr-partner-details h4 { margin-top:4px; }
.sfr-counts { display:flex; gap:4px; flex-wrap:wrap; }
.sfr-count-chip { flex:1 1 auto; white-space:nowrap; }
.sfr-pending-alert { font-weight:700; }
.sfr-kind-chips { display:flex; gap:4px; flex-wrap:wrap; }
.sfr-kind-chips button { padding:2px 8px; }
.sfr-material { border-bottom:1px solid var(--sfr-line); padding:6px 0; display:flex; flex-direction:column; gap:4px; min-width:0; }
.sfr-material-head { display:flex; align-items:center; gap:6px; flex-wrap:wrap; text-align:left; border:0; background:transparent; padding:4px 0; min-height:32px; }
.sfr-material-head strong { font-size:15px; }
.sfr-ellipsis { display:block; max-width:100%; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
.sfr-preview { white-space:pre-wrap; max-height:280px; overflow:auto; }
.sfr-outcome { border:1px solid var(--sfr-line); border-radius:8px; padding:6px 8px; display:flex; flex-direction:column; gap:4px; }
.sfr-outcome-row { display:flex; align-items:center; gap:6px; flex-wrap:wrap; text-align:left; border:0; background:transparent; padding:4px 0; }
.sfr-outcome-version { border:0; padding:4px 0 0; }
.sfr-note { border:1px solid var(--sfr-line); border-radius:8px; padding:6px 8px; display:flex; flex-direction:column; gap:4px; border-left:4px solid #c9ced3; }
.sfr-note[data-done="true"] .sfr-note-body { text-decoration:line-through; opacity:.75; }
.sfr-note-summary { display:flex; align-items:center; gap:6px; flex-wrap:wrap; text-align:left; border:0; background:transparent; padding:2px 0; width:100%; }
.sfr-note-head { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.sfr-note-tools { display:flex; gap:4px; flex-wrap:wrap; align-items:center; }
.sfr-note-quick { flex-wrap:nowrap; }
.sfr-conflict { border:1px solid var(--sfr-error); border-radius:6px; padding:6px 8px; }
.sfr-unsaved { color:var(--sfr-warn); font-weight:600; }
.sfr-basket { position:sticky; bottom:0; z-index:3; border-top:1px solid var(--sfr-field); background:var(--sfr-sidebar); padding:4px 0 6px; display:flex; flex-direction:column; gap:4px; }
.sfr-basket-toggle { text-align:left; }
.sfr-basket-list { display:flex; flex-direction:column; gap:6px; max-height:40vh; overflow:auto; }
.sfr-basket-item { display:flex; gap:6px; align-items:center; flex-wrap:wrap; border:1px solid var(--sfr-line); border-radius:6px; padding:4px 6px; }
.sfr-annotation-list { display:flex; flex-direction:column; gap:6px; }
.sfr-annotation-input { display:flex; flex-direction:column; gap:4px; }
.sfr-verdict { font-weight:700; }
.sfr-actions { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.sfr-small { font-size:15px; }
.sfr-strike { text-decoration:line-through; }
.sfr-root img, .sfr-root video { max-width:100%; height:auto; }
.sfr-root audio { width:100%; }
.sfr-root code { font-size:15px; word-break:break-all; }
`;

let styleRefCount = 0;
let sharedStyleEl: HTMLStyleElement | null = null;

/** Insert the scoped style tag once (reference-counted across mounts) and return its releaser. No-op outside a DOM. */
export function ensureSidebarRailStyle(): () => void {
  if (typeof document === "undefined") return () => {};
  if (sharedStyleEl === null || !sharedStyleEl.isConnected) {
    sharedStyleEl = document.querySelector<HTMLStyleElement>(`style[${SIDEBAR_RAIL_STYLE_ATTR}]`)
      ?? document.createElement("style");
    sharedStyleEl.setAttribute(SIDEBAR_RAIL_STYLE_ATTR, "");
    sharedStyleEl.textContent = sidebarRailCss;
    if (!sharedStyleEl.isConnected) document.head.appendChild(sharedStyleEl);
  }
  styleRefCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    styleRefCount -= 1;
    if (styleRefCount <= 0) {
      styleRefCount = 0;
      sharedStyleEl?.remove();
      sharedStyleEl = null;
    }
  };
}
