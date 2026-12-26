/** Scoped sidebar rail styles. Every font-size is >=15px (hard requirement); colors stay readable in both themes. */
export const SIDEBAR_RAIL_STYLE_ATTR = "data-superfish-siderail";

export const sidebarRailCss = `
.sfr-root { box-sizing:border-box; display:flex; flex-direction:column; gap:10px; height:100%; min-height:0; padding:10px 12px 0;
  font-family:'Microsoft YaHei UI','PingFang SC',sans-serif; font-size:15px; line-height:1.5; color:CanvasText; background:Canvas; }
.sfr-root *, .sfr-root *::before, .sfr-root *::after { box-sizing:border-box; }
.sfr-root button, .sfr-root input, .sfr-root textarea, .sfr-root select { font:inherit; font-size:15px; color:inherit; }
.sfr-root button { cursor:pointer; border:1px solid #b7c2cc; border-radius:6px; padding:5px 10px; min-height:32px;
  background:#f6f8fa; color:CanvasText; }
.sfr-root button:hover:enabled { background:#e7edf4; }
.sfr-root button:disabled { opacity:.6; cursor:default; }
.sfr-root button[aria-pressed="true"] { background:#dbeafe; border-color:#3b6ea5; font-weight:700; }
.sfr-root input, .sfr-root textarea, .sfr-root select { border:1px solid #b7c2cc; border-radius:6px; padding:4px 8px;
  background:Canvas; color:CanvasText; max-width:100%; }
.sfr-root textarea { width:100%; resize:vertical; }
.sfr-root h2, .sfr-root h3, .sfr-root h4, .sfr-root p { margin:0; }
.sfr-root h2 { font-size:18px; }
.sfr-root h3 { font-size:17px; }
.sfr-root h4 { font-size:16px; }
.sfr-topbar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sfr-title { font-size:18px; font-weight:700; }
.sfr-muted { color:#5a6672; font-size:15px; }
.sfr-tabs { display:flex; gap:6px; flex-wrap:wrap; }
.sfr-tab { flex:1 1 auto; }
.sfr-badge { display:inline-block; margin-left:6px; min-width:22px; padding:0 6px; border-radius:11px; background:#bf3c16;
  color:#fff; font-size:15px; line-height:22px; font-weight:700; text-align:center; }
.sfr-card { border:1px solid #cbd5df; border-radius:8px; padding:10px; background:Canvas; display:flex; flex-direction:column; gap:8px; }
.sfr-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sfr-grow { flex:1 1 auto; min-width:0; }
.sfr-session-gate { gap:8px; }
.sfr-session-gate p, .sfr-session-gate select, .sfr-session-gate input, .sfr-session-gate button, .sfr-session-gate summary { font-size:15px; }
.sfr-session-gate summary { cursor:pointer; }
.sfr-uid-fallback { display:flex; flex-direction:column; gap:8px; }
.sfr-uid-fallback summary { font-size:15px; cursor:pointer; }
.sfr-state { padding:10px; border:1px dashed #9aa8b5; border-radius:6px; color:#45515d; }
.sfr-error { padding:8px 10px; border:1px solid #d08a8a; border-radius:6px; background:#fdf0f0; color:#8a1f1f; }
.sfr-notice { padding:6px 10px; border:1px solid #9db7d8; border-radius:6px; background:#eef4fb; }
.sfr-warn { padding:6px 10px; border:1px solid #d4a545; border-radius:6px; background:#fdf5df; color:#704e00; }
.sfr-chip { display:inline-flex; align-items:center; gap:4px; border:1px solid #b7c2cc; border-radius:14px; padding:1px 8px; font-size:15px; }
.sfr-context-meta { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
.sfr-role-badge { border:1px solid #8aa4c8; border-radius:12px; padding:1px 8px; background:#eef4fb; font-weight:600; }
.sfr-func-list { display:flex; gap:6px; flex-wrap:wrap; }
.sfr-func-chip { display:inline-flex; align-items:center; gap:4px; }
.sfr-question { border-left:3px solid #3b6ea5; padding-left:8px; display:flex; flex-direction:column; gap:6px; }
.sfr-options { display:flex; gap:6px; flex-wrap:wrap; }
.sfr-option { text-align:left; }
.sfr-material, .sfr-outcome, .sfr-annotation { border:1px solid #cbd5df; border-radius:8px; padding:8px 10px; display:flex; flex-direction:column; gap:6px; }
.sfr-note { border:1px solid #cbd5df; border-radius:8px; padding:8px 10px; display:flex; flex-direction:column; gap:6px; border-left:4px solid #c9ced3; }
.sfr-note[data-done="true"] .sfr-note-body { text-decoration:line-through; opacity:.75; }
.sfr-note-head { display:flex; gap:6px; align-items:center; flex-wrap:wrap; }
.sfr-note-tools { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
.sfr-conflict { border:1px solid #d08a8a; background:#fdf0f0; border-radius:6px; padding:6px 8px; }
.sfr-unsaved { color:#8a5a00; font-weight:600; }
.sfr-basket { position:sticky; bottom:0; z-index:3; border-top:1px solid #b7c2cc; background:Canvas; padding:6px 0 8px; display:flex; flex-direction:column; gap:6px; }
.sfr-basket-list { display:flex; flex-direction:column; gap:6px; max-height:40vh; overflow:auto; }
.sfr-basket-item { display:flex; gap:6px; align-items:center; flex-wrap:wrap; border:1px solid #cbd5df; border-radius:6px; padding:4px 6px; }
.sfr-annotation-list { display:flex; flex-direction:column; gap:6px; }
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
