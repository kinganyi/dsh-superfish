import { railPrint } from "./railPrint.ts";

export const SIDEBAR_RAIL_STYLE_ATTR = "data-superfish-siderail";

/**
 * 右栏样式分三段：
 * 1) 基础契约段：承载颜色方案、横幅、主按钮等既有语义锚点（零字面量色值，全部引用 --sf-* 活令牌）；
 * 2) railPrint 原样内插（保持兼容文件零改动）；
 * 3) 现代窄栏皮肤层：在末尾以更高优先级干净类规则统一明亮/暗色令牌、发丝线连续列表与工具行视觉。
 * 所有 font-size 均为 >=15px 的 px 值。
 */
export const sidebarRailCss = `
.sfr-root {
  position:relative; isolation:isolate; color-scheme:light; box-sizing:border-box;
  display:flex; flex-direction:column; height:100%; min-height:0; min-width:0; margin:0;
  font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  font-size:var(--sf-font-body, 15px); line-height:1.5; color:var(--sf-ink); background:var(--sf-surface); background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); overflow:hidden;
}
.sfr-root[data-theme="dark"] { color-scheme:dark; }
.sfr-root *, .sfr-root *::before, .sfr-root *::after { box-sizing:border-box; }
.sfr-root button, .sfr-root input, .sfr-root textarea, .sfr-root select { font-family:inherit; font-size:var(--sf-font-body, 15px); color:inherit; max-width:100%; }
.sfr-root button { cursor:pointer; }
.sfr-root button:disabled { cursor:not-allowed; }
.sfr-root h2, .sfr-root h3, .sfr-root h4, .sfr-root p { margin:0; }
.sfr-root .sf-btn-primary { border-color:transparent; background:var(--sf-btn-primary-bg, var(--sf-accent)); color:var(--sf-btn-primary-fg); font-weight:600; }
.sfr-root .sf-btn-primary:hover:enabled { background:var(--sf-btn-primary-hover-bg, var(--sf-accent-2)); color:var(--sf-btn-primary-fg); }
.sfr-foreign-hint { display:flex; align-items:center; justify-content:space-between; gap:8px; min-height:40px; box-sizing:border-box; border:1px solid var(--sfr-line); background:var(--sfr-soft); border-radius:8px; padding:6px 10px 6px 12px; margin:4px 10px 6px; font-size:var(--sf-font-body, 15px); line-height:1.5; }
.sfr-foreign-left { display:flex; align-items:center; gap:6px; min-width:0; color:var(--sf-ink); font-size:var(--sf-font-body, 15px); font-weight:600; }
.sfr-foreign-label { min-width:0; overflow-wrap:anywhere; }
.sfr-foreign-hint button.sfr-foreign-back { flex:none; border:1px solid var(--sfr-field); background:var(--sfr-layer); color:var(--sfr-ink); border-radius:6px; min-height:28px; padding:2px 10px; font-size:var(--sf-font-meta, 15px); font-weight:500; line-height:1.4; white-space:nowrap; }
.sfr-foreign-hint button.sfr-foreign-back:hover:enabled { background:var(--sf-bg); color:var(--sf-accent); }
.sfr-note-quick { display:flex; flex-wrap:wrap; align-items:center; }
.sfr-outcome-toolbar { display:flex; align-items:center; justify-content:space-between; }
.sfr-outcome-filters.sfr-leaves { display:flex; justify-content:flex-start; align-items:center; gap:4px; }
.sfr-session-gate p, .sfr-session-gate select, .sfr-session-gate input, .sfr-session-gate button, .sfr-session-gate summary { font-size:var(--sf-font-body, 15px); }
.sfr-muted { color:var(--sf-ink-3); font-size:var(--sf-font-meta, 15px); }
.sfr-row { display:flex; align-items:center; gap:8px; min-width:0; }
.sfr-grow { flex:1 1 auto; min-width:0; }
.sfr-actions { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
.sfr-card { border:1px solid var(--sf-hairline); border-radius:12px; background:var(--sf-surface); padding:12px; }
.sfr-state { font-size:var(--sf-font-body, 15px); color:var(--sf-ink-3); }
.sfr-error { font-size:var(--sf-font-body, 15px); color:var(--sf-danger); background:var(--sf-danger-soft); border:1px solid var(--sf-danger-border); border-radius:10px; padding:8px 12px; }
.sfr-notice { font-size:var(--sf-font-body, 15px); color:var(--sf-accent); background:var(--sfr-soft); border-radius:10px; padding:8px 12px; }
.sfr-warn { font-size:var(--sf-font-body, 15px); color:var(--sf-warn); background:var(--sf-warn-soft); border:1px solid var(--sf-warn-border); border-radius:10px; padding:8px 12px; }

${railPrint}

/* ── 现代窄栏皮肤层（后置覆盖 railPrint 版式与纸纹叠底，全部走 --sf-* 活令牌） ── */
.sfr-root.sfr-desk[data-theme] {
  background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  color:var(--sf-ink);
  gap:0;
  padding:0;
  font-variant-numeric:tabular-nums;
}
.sfr-root.sfr-desk > .sfr-root.sfr-materials-workbench,
.sfr-root.sfr-desk > .sfr-root.sfr-jot,
.sfr-root.sfr-desk > .sfr-root.sfr-results {
  flex:1 1 auto; min-height:0; height:auto; overflow-y:auto; overflow-x:hidden;
  padding:0 0 20px; margin:0; gap:0; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  color-scheme:inherit;
  scrollbar-width:thin; scrollbar-color:var(--sf-hairline) transparent; overscroll-behavior:contain;
}
.sfr-root.sfr-desk :is(button,summary,a):focus-visible { outline:2px solid var(--sf-focus-ring,var(--sf-accent)); outline-offset:2px; }
.sfr-desk button:focus:not(:focus-visible), .sfr-desk summary:focus:not(:focus-visible) { outline:none; box-shadow:none; }

/* 通用按钮与输入底座 */
.sfr-desk button.sf-btn, .sfr-desk button.sf-ui-btn {
  box-sizing:border-box; border:1px solid var(--sf-hairline,var(--sf-border)); border-radius:9px;
  background:var(--sf-surface); color:var(--sf-ink); box-shadow:none; font-size:var(--sf-font-meta, 15px); font-weight:500;
  transition:background-color 120ms ease, border-color 120ms ease, color 120ms ease, transform 80ms ease;
}
.sfr-desk button.sf-btn:hover:enabled, .sfr-desk button.sf-ui-btn:hover:not(:disabled) { background:var(--sf-bg); border-color:var(--sf-border); color:var(--sf-ink); }
.sfr-desk button.sf-btn:active:enabled, .sfr-desk button.sf-ui-btn:active:not(:disabled) { transform:scale(0.98); }
.sfr-desk button.sf-btn:disabled, .sfr-desk button.sf-ui-btn:disabled { opacity:.55; cursor:not-allowed; }
.sfr-desk button.sf-btn.sf-btn-primary, .sfr-desk button.sf-ui-btn.sf-btn-primary, .sfr-desk button.sf-ui-btn-primary {
  background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); border-color:transparent; font-weight:600;
}
.sfr-desk button.sf-btn.sf-btn-primary:hover:enabled, .sfr-desk button.sf-ui-btn-primary:hover:not(:disabled) {
  background:var(--sf-btn-primary-hover-bg); color:var(--sf-btn-primary-fg); border-color:transparent;
}
.sfr-desk button.sf-btn.sf-btn-ghost, .sfr-desk button.sf-ui-btn-ghost { border-color:transparent; background:transparent; }
.sfr-desk input:not([type="checkbox"]):not([type="radio"]), .sfr-desk textarea, .sfr-desk select {
  border:1px solid var(--sf-border); border-radius:9px; background:var(--sf-surface); color:var(--sf-ink);
  min-height:38px; padding:6px 10px; font-size:var(--sf-font-body, 15px); box-shadow:none; outline:none; max-width:100%;
}
.sfr-desk textarea { width:100%; resize:vertical; line-height:1.55; }
.sfr-desk input[type="checkbox"] { width:16px; height:16px; accent-color:var(--sf-accent); flex:none; margin:0; }
.sfr-desk input::placeholder, .sfr-desk textarea::placeholder { color:var(--sf-ink-3); }
.sfr-desk input:not([type="checkbox"]):focus, .sfr-desk textarea:focus, .sfr-desk select:focus {
  border-color:var(--sf-btn-primary-bg); box-shadow:0 0 0 3px var(--sf-accent-soft); outline:none;
}

/* 顶栏 */
.sfr-desk .sfr-topbar.sfr-scope-bar {
  height:52px; min-height:52px; padding:0 12px; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  border-bottom:1px solid var(--sf-hairline); display:flex; align-items:center; justify-content:space-between;
  gap:8px; flex:none; position:relative; overflow:visible;
}
.sfr-desk .sfr-topbar.sfr-scope-bar .sfr-scope-button {
  flex:1 1 auto; min-width:0; border:0; background:transparent; box-shadow:none; padding:6px 4px;
  border-radius:8px; min-height:36px; display:flex; align-items:center; text-align:left;
}
.sfr-desk .sfr-topbar.sfr-scope-bar .sfr-scope-button:hover:enabled { background:var(--sf-bg); }
.sfr-desk .sfr-place { display:flex; align-items:center; gap:8px; min-width:0; max-width:100%; }
.sfr-desk .sfr-place b { font-size:var(--sf-font-title, 18px); font-weight:600; line-height:1.4; color:var(--sf-ink); overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.sfr-desk .sfr-scope-button:hover .sfr-place b { color:var(--sf-accent); }

/* 四页签：纯文字 + 角标 + 底部短蓝条（普通 flex 自适应，不依赖容器查询） */
.sfr-desk .sfr-tabs {
  display:flex; align-items:stretch; justify-content:space-between; flex-wrap:nowrap;
  height:46px; min-height:46px; padding:0 10px; gap:2px; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  border-top:0; border-bottom:1px solid var(--sf-hairline); flex:none; overflow:visible;
}
.sfr-desk button.sfr-tab {
  flex:0 1 auto; display:inline-flex; align-items:center; justify-content:center; gap:3px;
  min-width:0; min-height:44px; height:auto; padding:0 1px; border:0; border-radius:0;
  background:transparent; box-shadow:none; font-size:var(--sf-font-meta, 15px); line-height:1.4; font-weight:500;
  color:var(--sf-ink-2); position:relative; white-space:nowrap; overflow:visible; max-width:none;
}
.sfr-desk button.sfr-tab:hover:enabled { background:transparent; color:var(--sf-accent); box-shadow:none; }
.sfr-desk button.sfr-tab[aria-pressed="true"] {
  background:transparent; color:var(--sf-accent); font-weight:600; border-color:transparent; box-shadow:none;
}
.sfr-desk button.sfr-tab[aria-pressed="true"]::after {
  content:""; position:absolute; left:50%; bottom:-1px; width:24px; height:3px;
  transform:translateX(-50%); border-radius:3px 3px 0 0; background:var(--sf-btn-primary-bg,var(--sf-accent));
}
.sfr-desk .sfr-tab-label { display:inline-block; min-width:0; flex:0 1 auto; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
.sfr-desk .sfr-tab .sfr-badge {
  position:static; display:inline-flex; align-items:center; justify-content:center; flex:none;
  min-width:20px; height:auto; min-height:20px; padding:1px 5px; margin-left:0; border-radius:7px; box-sizing:border-box; overflow:visible;
  background:var(--sf-danger); color:var(--sf-ink-inv,var(--sf-btn-primary-fg));
  font-size:var(--sf-font-meta, 15px); font-weight:600; line-height:1.25; vertical-align:middle;
}

/* 浮层与横幅 */
.sfr-veil { position:absolute; inset:0; z-index:6; background:rgba(0, 0, 0, 0.10); }
.sfr-root.sfr-desk :is(.sfr-session-picker,.sfr-switch-confirm) {
  inset:60px 12px auto; z-index:8; max-height:min(68%, 540px); overflow-y:auto;
  padding:10px; border:1px solid var(--sf-hairline); border-top:1px solid var(--sf-hairline);
  border-radius:12px; background:var(--sf-surface); box-shadow:0 14px 34px rgba(0, 0, 0, 0.12);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  display:flex; flex-direction:column; gap:6px;
}
.sfr-desk .sfr-session-picker input { position:sticky; top:0; z-index:1; min-height:38px; background:var(--sf-bg); border:1px solid var(--sf-hairline); border-radius:9px; margin-bottom:4px; }
.sfr-desk .sfr-session-option { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:2px 8px; text-align:left; width:100%; padding:9px 10px; border:0; border-radius:8px; background:transparent; box-shadow:none; }
.sfr-desk .sfr-session-option:hover:enabled { background:var(--sf-bg); }
.sfr-desk .sfr-session-option[aria-current="true"] { background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-desk .sfr-session-option span { color:var(--sf-ink-3); font-size:var(--sf-font-meta, 15px); grid-column:1 / -1; }
.sfr-desk .sfr-session-option strong { font-size:var(--sf-font-body, 15px); font-weight:600; color:var(--sf-ink); }
.sfr-desk .sfr-switch-confirm { inset:112px 12px auto; padding:14px; gap:12px; }
.sfr-desk .sfr-switch-confirm p { font-size:var(--sf-font-body, 15px); color:var(--sf-ink); line-height:1.5; }
.sfr-desk .sfr-toast, .sfr-root.sfr-desk .sfr-toast {
  position:absolute; inset:auto 12px 12px; z-index:9; max-height:32%; max-width:calc(100% - 24px);
  display:flex; align-items:center; justify-content:space-between; gap:8px;
  padding:10px 12px; border:1px solid var(--sf-hairline); border-left:3px solid var(--sf-accent);
  border-radius:10px; background:var(--sf-surface); color:var(--sf-ink); box-shadow:0 10px 26px rgba(0, 0, 0, 0.12);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  font-size:var(--sf-font-meta, 15px); pointer-events:auto;
}
.sfr-desk .sfr-toast button { border:0; background:transparent; color:var(--sf-ink-3); min-width:28px; min-height:28px; padding:0 4px; font-size:18px; border-radius:6px; }
.sfr-desk .sfr-foreign-hint { margin:8px 14px 2px; box-shadow:inset 3px 0 var(--sf-accent); padding-left:10px; }
.sfr-desk .sfr-foreign-left .folio-die { color:var(--sf-accent); flex:none; }

/* 资料工具行 */
.sfr-desk .sfr-materials-workbench .sfr-index-search { display:flex; flex-wrap:nowrap; align-items:center; justify-content:space-between; gap:8px; padding:12px 14px 4px; margin:0; }
.sfr-search-field {
  flex:1 1 auto; min-width:0; height:36px; display:flex; align-items:center; gap:7px;
  background:var(--sf-bg); border:1px solid transparent; border-radius:9px; padding:0 10px;
  color:var(--sf-ink-3); transition:border-color 120ms ease, background-color 120ms ease;
}
/* IN-023：外层 .sfr-search-field:focus-within 是两种搜索（资料 .sfr-find / 便签 .sfr-note-search）唯一的整组焦点环；
   内层 input 对点击与键盘都不再描边/加阴影，避免双层高亮。全局高对比焦点仍由 forced-colors 规则保留。 */
.sfr-search-field:focus-within { background:var(--sf-surface); border-color:var(--sf-btn-primary-bg); box-shadow:0 0 0 3px var(--sf-accent-soft); }
.sfr-desk .sfr-find .sfr-search-field input,
.sfr-desk .sfr-find input.sfr-grow,
.sfr-desk .sfr-note-search .sfr-search-field input,
.sfr-desk .sfr-note-search input.sfr-grow,
.sfr-desk .sfr-search-field input[type="search"] {
  flex:1 1 auto; width:auto; min-width:0; height:34px; min-height:34px; padding:0;
  border:0; border-bottom:0; border-radius:0; background:transparent; box-shadow:none; font-size:var(--sf-font-body, 15px); color:var(--sf-ink); outline:none;
}
.sfr-desk .sfr-find .sfr-search-field input:focus,
.sfr-desk .sfr-find input.sfr-grow:focus,
.sfr-desk .sfr-note-search .sfr-search-field input:focus,
.sfr-desk .sfr-note-search input.sfr-grow:focus,
.sfr-desk .sfr-search-field input[type="search"]:focus,
.sfr-desk .sfr-search-field input[type="search"]:focus-visible {
  border:0; border-bottom:0; border-radius:0; background:transparent; box-shadow:none; outline:none;
}
@media (forced-colors: active) {
  .sfr-search-field:focus-within { outline:2px solid Highlight; outline-offset:2px; }
  .sfr-search-field:focus-within input:focus { outline:none; }
}
.sfr-search-icon { flex:none; color:var(--sf-ink-3); }
.sfr-desk .sfr-materials-workbench .sfr-index-search button.sfr-plus {
  flex:none; height:36px; min-height:36px; width:auto; padding:0 12px; border:0; border-radius:9px;
  background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); font-size:var(--sf-font-meta, 15px); font-weight:600; line-height:1.2;
  box-shadow:none; white-space:nowrap;
}
.sfr-desk .sfr-materials-workbench .sfr-index-search button.sfr-plus:hover:enabled { background:var(--sf-btn-primary-hover-bg); color:var(--sf-btn-primary-fg); }

.sfr-desk .sfr-materials-toolbar {
  display:flex; justify-content:flex-start; align-items:center; gap:4px;
  padding:8px 14px 10px; margin:0; flex-wrap:nowrap; min-width:0;
}
.sfr-desk .sfr-materials-toolbar .sfr-sieve { flex:0 1 auto; min-width:0; }
.sfr-desk .sfr-materials-toolbar .sfr-sieve > summary {
  list-style:none; display:inline-flex; align-items:center; justify-content:space-between; gap:5px;
  height:32px; min-height:32px; max-width:100%; padding:0 10px; border:1px solid var(--sf-hairline);
  border-radius:8px; background:var(--sf-surface); color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:400;
  line-height:1.3; white-space:nowrap; cursor:pointer; user-select:none; box-sizing:border-box;
}
.sfr-desk .sfr-materials-toolbar .sfr-sieve > summary::-webkit-details-marker { display:none; }
.sfr-desk .sfr-materials-toolbar .sfr-sieve > summary > span { overflow:hidden; text-overflow:ellipsis; min-width:0; }
.sfr-desk .sfr-materials-toolbar .sfr-sieve > summary:hover, .sfr-desk .sfr-materials-toolbar .sfr-sieve[open] > summary { background:var(--sf-bg); color:var(--sf-accent); border-color:var(--sf-border); }
.sfr-desk .sfr-materials-workbench .sfr-materials-toolbar button.sfr-eye-toggle {
  flex:none; margin-left:auto; width:32px; min-width:32px; height:32px; min-height:32px; padding:0; border:0; border-radius:8px;
  background:var(--sf-bg); color:var(--sf-accent); box-shadow:none; display:inline-flex; align-items:center; justify-content:center;
}
.sfr-desk .sfr-materials-workbench .sfr-materials-toolbar button.sfr-eye-toggle:hover { background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-desk .sfr-materials-workbench .sfr-materials-toolbar button.sfr-eye-toggle[aria-pressed="true"] { background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-desk .sfr-materials-workbench .sfr-materials-toolbar button.sfr-manage {
  flex:none; display:inline-flex; align-items:center; gap:3px; height:32px; min-height:32px;
  padding:0 5px; border:0; border-radius:7px; background:transparent; color:var(--sf-ink-2);
  font-size:var(--sf-font-meta, 15px); font-weight:400; line-height:1.3; white-space:nowrap; box-shadow:none;
}
.sfr-desk .sfr-materials-workbench .sfr-materials-toolbar button.sfr-manage:hover { background:var(--sf-bg); color:var(--sf-accent); }
.sfr-desk .sfr-materials-toolbar .sfr-more-menu { flex:none; }
.sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary {
  list-style:none; display:inline-flex; align-items:center; justify-content:center;
  width:32px; min-width:32px; height:32px; min-height:32px; padding:0 0 4px; border:0; border-radius:8px;
  background:transparent; color:var(--sf-ink-2); font-size:20px; font-weight:600; line-height:1; cursor:pointer; user-select:none;
}
.sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary::-webkit-details-marker { display:none; }
.sfr-desk .sfr-materials-toolbar .sfr-more-menu[open] > summary, .sfr-desk .sfr-materials-toolbar .sfr-more-menu > summary:hover { background:var(--sfr-soft); color:var(--sf-accent); }
.sfr-desk .sfr-materials-toolbar .sfr-more-menu .sfr-materials-more-list {
  position:absolute; top:calc(100% + 6px); right:0; left:auto; z-index:30;
  width:272px; min-width:0; max-width:calc(100vw - 32px); max-height:none;
  padding:8px; border:1px solid var(--sf-hairline); border-radius:12px; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  box-shadow:0 14px 34px rgba(0, 0, 0, 0.12), 0 2px 8px rgba(0, 0, 0, 0.06);
  display:flex; flex-direction:column; gap:4px;
}
.sfr-desk .sfr-materials-more-list button.sfr-materials-guide.sf-btn {
  width:100%; min-height:40px; padding:8px 10px; border:1px solid transparent; border-radius:9px;
  background:var(--sf-bg); color:var(--sf-ink); font-size:var(--sf-font-meta, 15px); font-weight:600; line-height:1.3;
  display:flex; align-items:center; justify-content:flex-start; gap:8px; text-align:left; box-shadow:none;
}
.sfr-desk .sfr-materials-more-list button.sfr-materials-guide.sf-btn:hover:enabled { background:var(--sfr-soft); color:var(--sf-accent); border-color:transparent; }
.sfr-guide-menu-icon { flex:none; color:var(--sf-accent); }
.sfr-guide-menu-hint { margin:2px 4px 4px; font-size:var(--sf-font-meta, 15px); line-height:1.45; color:var(--sf-ink-3); }

.sfr-desk .sfr-materials-toolbar .sfr-filter-options {
  position:absolute; z-index:30; display:flex; flex-direction:column; gap:8px;
  padding:12px; border:1px solid var(--sf-hairline); border-radius:12px;
  background:var(--sf-surface); box-shadow:0 14px 34px rgba(0, 0, 0, 0.12); overflow-y:auto; overflow-x:hidden;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-filter-label { font-size:var(--sf-font-meta, 15px); font-weight:600; color:var(--sf-ink-3); line-height:1.3; }
.sfr-desk .sfr-filter-options .sfr-counts, .sfr-desk .sfr-filter-options .sfr-kind-chips { display:flex; flex-wrap:wrap; gap:6px; }
.sfr-desk .sfr-filter-options :is(.sfr-counts,.sfr-kind-chips) button, .sfr-desk .sfr-materials-more-list button {
  border:1px solid var(--sf-hairline); border-radius:7px; background:var(--sf-surface); color:var(--sf-ink-2);
  min-height:30px; height:auto; padding:3px 10px; font-size:var(--sf-font-meta, 15px); font-weight:400; line-height:1.35; box-shadow:none; white-space:nowrap;
}
.sfr-desk .sfr-filter-options button[aria-pressed="true"] {
  background:var(--sfr-soft); border-color:var(--sf-accent-border,var(--sf-border)); color:var(--sf-accent); font-weight:600;
}
.sfr-desk .sfr-filter-options .sfr-filter-foot { display:flex; justify-content:space-between; align-items:center; gap:8px; margin-top:4px; padding-top:8px; border-top:1px solid var(--sf-hairline); }
.sfr-desk .sfr-filter-options button.sfr-filter-reset { border-color:transparent; background:transparent; color:var(--sf-ink-3); padding:4px 6px; }
.sfr-desk .sfr-filter-options .sfr-filter-apply.sf-btn, .sfr-desk .sfr-filter-options button.sfr-filter-apply { background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); border-color:transparent; font-weight:600; min-height:32px; padding:0 12px; }

.sfr-desk .sfr-state { border:0; padding:16px 14px; color:var(--sf-ink-3); font-size:var(--sf-font-body, 15px); background:transparent; }
.sfr-desk .sfr-empty { display:flex; flex-direction:column; align-items:center; gap:12px; text-align:center; margin-top:24px; }
.sfr-desk .sfr-blank { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; text-align:center; margin-top:24px; color:var(--sf-ink-3); font-size:var(--sf-font-body, 15px); }

/* 资料连续列表与行 */
.sfr-desk .sfr-materials-workbench p.sfr-pending-alert {
  margin:0 14px 8px; padding:6px 11px; border:1px solid var(--sf-hairline); border-left:3px solid var(--sf-accent);
  border-radius:8px; background:var(--sfr-soft); color:var(--sf-accent); font-size:var(--sf-font-body, 15px); font-weight:500; line-height:1.45;
}
.sfr-material-list { display:flex; flex-direction:column; min-width:0; }
.sfr-material-group { display:block; min-width:0; }
.sfr-group-head { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:10px 14px 6px; background:var(--sf-surface); background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); }
.sfr-group-head-left { display:inline-flex; align-items:center; gap:7px; font-size:var(--sf-font-title, 18px); font-weight:600; color:var(--sf-ink); }
.sfr-group-dot { width:6px; height:6px; border-radius:50%; background:var(--sf-btn-primary-bg,var(--sf-accent)); flex:none; }
.sfr-group-n { font-size:var(--sf-font-meta, 15px); font-weight:500; color:var(--sf-ink-3); }

.sfr-desk .sfr-materials-workbench .sfr-material.sfr-material-row {
  display:flex; flex-direction:column; gap:0; min-width:0; margin:0; padding:11px 14px 11px;
  border:0; border-top:1px solid var(--sf-hairline); border-radius:0; background:var(--sf-surface); box-shadow:none;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-materials-workbench .sfr-material-head {
  position:relative; display:grid; width:100%; grid-template-columns:28px minmax(0,1fr) 18px;
  grid-template-rows:auto auto; column-gap:10px; row-gap:3px; align-items:start;
  text-align:left; padding:0; margin:0; border:0; background:transparent; box-shadow:none;
  min-height:0; line-height:1.45; color:var(--sf-ink);
}
.sfr-desk .sfr-materials-workbench .sfr-material-head:hover:enabled { background:transparent; box-shadow:none; }
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-material-icon {
  grid-column:1; grid-row:1 / span 2; width:28px; height:28px; border-radius:8px;
  background:var(--sf-bg); color:var(--sf-accent); display:inline-flex; align-items:center; justify-content:center; margin-top:1px;
}
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-material-icon svg { grid-row:auto; color:inherit; display:block; }
.sfr-desk .sfr-materials-workbench .sfr-material-head strong {
  grid-column:2; grid-row:1; min-width:0; font-size:var(--sf-font-body, 15px); font-weight:600; line-height:1.45; color:var(--sf-ink);
  white-space:normal; overflow:visible; text-overflow:clip; overflow-wrap:break-word; text-align:left; text-wrap:pretty;
}
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-material-chevron {
  grid-column:3; grid-row:1; display:inline-flex; align-items:center; justify-content:center; color:var(--sf-ink-3); margin-top:2px;
}
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-kind {
  position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden;
  clip:rect(0,0,0,0); clip-path:inset(50%); white-space:nowrap; border:0;
}
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-material-sub {
  grid-column:2 / -1; grid-row:2; display:flex; align-items:center; min-width:0; max-width:100%;
}
.sfr-desk .sfr-materials-workbench .sfr-material-head .sfr-ellipsis {
  display:block; width:auto; min-width:0; max-width:100%; font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3);
  line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
}
.sfr-desk .sfr-materials-workbench .sfr-material-pending-actions {
  margin:8px 0 0 38px; padding:0; display:flex; align-items:center; justify-content:flex-end; gap:6px; flex-wrap:wrap;
}
.sfr-desk .sfr-materials-workbench .sfr-material-pending-actions button.sfr-btn-accept.sf-btn {
  background:var(--sfr-soft); color:var(--sf-accent); border:1px solid transparent; border-radius:7px;
  height:30px; min-height:30px; padding:0 11px; font-size:var(--sf-font-meta, 15px); font-weight:600; box-shadow:none;
}
.sfr-desk .sfr-materials-workbench .sfr-material-pending-actions button.sfr-btn-accept.sf-btn:hover:enabled { background:var(--sfr-soft); color:var(--sf-accent); border-color:var(--sf-accent-border,var(--sf-border)); }
.sfr-desk .sfr-materials-workbench .sfr-material-pending-actions button.sfr-btn-ignore.sf-btn {
  background:transparent; color:var(--sf-ink-2); border:1px solid transparent; border-radius:7px;
  height:30px; min-height:30px; padding:0 9px; font-size:var(--sf-font-meta, 15px); font-weight:400; box-shadow:none;
}
.sfr-desk .sfr-materials-workbench .sfr-material-pending-actions button.sfr-btn-ignore.sf-btn:hover:enabled { background:var(--sf-bg); color:var(--sf-ink); }
.sfr-desk .sfr-materials-workbench .sfr-material-facts { margin:8px 0 0 38px; padding:0; font-size:var(--sf-font-meta, 15px); color:var(--sf-accent); line-height:1.45; }
.sfr-desk .sfr-materials-workbench .sfr-material-detail.sfr-card {
  margin:8px 0 2px 38px; padding:10px 12px; border:1px solid var(--sf-hairline); border-left:1px solid var(--sf-hairline);
  border-radius:10px; background:var(--sf-bg); box-shadow:none; display:flex; flex-direction:column; gap:6px; color:var(--sf-ink-2); font-size:var(--sf-font-body, 15px);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-materials-workbench .sfr-material-detail p { font-size:var(--sf-font-body, 15px); }
.sfr-desk .sfr-materials-workbench .sfr-material-detail .sfr-preview { white-space:pre-wrap; overflow-wrap:anywhere; max-height:240px; overflow:auto; line-height:1.55; color:var(--sf-ink); margin:0; }
.sfr-desk .sfr-materials-workbench .sfr-material-detail button.sf-btn { align-self:flex-start; min-height:32px; font-size:var(--sf-font-meta, 15px); }

/* 便签页 */
.sfr-desk .sfr-jot .sfr-note-quick {
  display:flex; flex-wrap:wrap; justify-content:space-between; align-items:center; gap:10px;
  margin:8px 14px 10px; padding:12px; border:1px solid var(--sf-hairline); border-radius:12px; background:var(--sf-bg);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-jot .sfr-note-quick textarea {
  flex:1 1 100%; width:100%; min-height:76px; max-height:min(42vh, 320px); background:var(--sf-surface);
  border:1px solid var(--sf-border); border-radius:9px; padding:8px 10px; font-size:var(--sf-font-body, 15px); line-height:1.55; resize:vertical; field-sizing:normal;
}
.sfr-desk .sfr-jot .sfr-note-quick-tools { display:flex; align-items:flex-start; justify-content:space-between; gap:8px; flex-wrap:wrap; flex:1 1 100%; min-width:0; }
.sfr-desk .sfr-jot .sfr-note-meta { flex:1 1 170px; min-width:0; margin:0; }
.sfr-desk .sfr-jot .sfr-note-meta summary { color:var(--sf-accent); font-size:var(--sf-font-meta, 15px); cursor:pointer; padding:4px 0; }
.sfr-desk .sfr-jot .sfr-note-meta input:not([type="checkbox"]) { width:100%; margin:6px 0; min-height:36px; }
.sfr-desk .sfr-jot .sfr-note-check label { display:flex; align-items:flex-start; gap:8px; font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-2); line-height:1.45; }
.sfr-desk .sfr-jot .sfr-note-check p { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); margin-top:4px; line-height:1.45; }
.sfr-desk .sfr-jot .sfr-note-quick-tools button.sf-btn { background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); border-color:transparent; min-height:34px; padding:0 12px; font-size:var(--sf-font-meta, 15px); font-weight:600; }

.sfr-note-filter-scope-wrap { padding:6px 14px 8px; }
.sfr-desk .sfr-jot .sfr-note-scope {
  display:flex; width:100%; align-items:center; justify-content:space-between; gap:2px;
  background:var(--sf-bg); border-radius:10px; padding:3px; border:0; margin:0;
}
.sfr-desk .sfr-jot .sfr-note-scope button { flex:1 1 50%; height:32px; min-height:32px; padding:0 8px; border:0; border-radius:8px; background:transparent; color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:500; box-shadow:none; }
.sfr-desk .sfr-jot .sfr-note-scope button[aria-pressed="true"] { background:var(--sf-surface); color:var(--sf-accent); font-weight:600; box-shadow:0 1px 3px rgba(0, 0, 0, 0.08); }

.sfr-desk .sfr-jot .sfr-note-search { display:flex; flex-wrap:nowrap; align-items:center; gap:8px; padding:0 14px 10px; margin:0; }
.sfr-desk .sfr-jot .sfr-note-filter { position:relative; flex:none; }
.sfr-desk .sfr-jot .sfr-note-filter > summary {
  list-style:none; display:inline-flex; align-items:center; justify-content:center; gap:4px;
  height:36px; min-height:36px; padding:0 11px; border:1px solid var(--sf-hairline); border-radius:9px;
  background:var(--sf-surface); color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:400; white-space:nowrap; cursor:pointer; box-sizing:border-box;
}
.sfr-desk .sfr-jot .sfr-note-filter > summary::-webkit-details-marker { display:none; }
.sfr-desk .sfr-jot .sfr-note-filter[open] > summary { border-color:var(--sf-accent); color:var(--sf-accent); background:var(--sf-surface); }
.sfr-desk .sfr-jot .sfr-note-filter-panel {
  position:absolute; top:calc(100% + 6px); right:0; left:auto; z-index:20;
  width:min(292px, calc(100vw - 28px)); display:flex; flex-direction:column; gap:10px;
  padding:12px; border:1px solid var(--sf-hairline); border-radius:12px; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  box-shadow:0 14px 34px rgba(0, 0, 0, 0.12); max-height:min(360px, 50vh); overflow:auto; font-size:var(--sf-font-body, 15px);
}
.sfr-desk .sfr-jot .sfr-note-filter-panel label { display:flex; align-items:center; gap:8px; font-size:var(--sf-font-meta, 15px); color:var(--sf-ink); }
.sfr-desk .sfr-jot .sfr-note-filter-panel .sfr-note-filter-tag { flex-direction:column; align-items:stretch; gap:4px; }
.sfr-desk .sfr-jot .sfr-note-filter-panel button { min-height:32px; padding:4px 10px; border:1px solid var(--sf-hairline); border-radius:8px; background:var(--sf-surface); color:var(--sf-ink); font-size:var(--sf-font-meta, 15px); box-shadow:none; }
.sfr-desk .sfr-jot .sfr-note-filter-panel button[aria-pressed="true"] { background:var(--sfr-soft); color:var(--sf-accent); border-color:var(--sf-border); }
.sfr-desk .sfr-jot .sfr-note-filter-panel .sfr-note-filter-actions { display:flex; justify-content:space-between; gap:8px; }
.sfr-desk .sfr-jot .sfr-note-filter-panel button.sf-btn-primary { background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); border-color:transparent; }
.sfr-note-empty-action { padding:12px 14px; display:flex; justify-content:center; }

.sfr-desk .sfr-jot .sfr-tag-group { display:flex; flex-direction:column; min-width:0; gap:0; }
.sfr-desk .sfr-jot .sfr-tag-group h4 { margin:0; padding:8px 14px 6px; font-size:var(--sf-font-title, 18px); font-weight:600; color:var(--sf-ink); line-height:1.4; }
.sfr-desk .sfr-jot article.sfr-note {
  position:relative; display:flex; flex-direction:column; gap:8px; min-width:0;
  margin:0; padding:12px 14px; border:0; border-top:1px solid var(--sf-hairline); border-left:3px solid var(--sf-hairline);
  border-radius:0; background:var(--sf-surface); box-shadow:none;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-jot .sfr-note-summary {
  display:flex; flex-wrap:wrap; align-items:flex-start; justify-content:space-between; gap:4px 8px;
  width:100%; padding:0; border:0; background:transparent; text-align:left; box-shadow:none; line-height:1.45;
}
.sfr-desk .sfr-jot .sfr-note-summary:hover:enabled { background:transparent; }
.sfr-note-summary-main { flex:1 1 calc(100% - 28px); min-width:0; display:flex; flex-direction:column; gap:3px; }
.sfr-desk .sfr-jot .sfr-note-summary-title { display:flex; align-items:center; gap:5px; flex-wrap:wrap; font-size:var(--sf-font-body, 15px); font-weight:600; color:var(--sf-ink); line-height:1.45; }
.sfr-desk .sfr-jot .sfr-note-summary-title .folio-die { color:var(--sf-accent); flex:none; }
.sfr-note-summary-sub { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); line-height:1.45; overflow:hidden; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; }
.sfr-note-summary-chips { flex:1 1 100%; display:flex; flex-wrap:wrap; align-items:center; gap:6px; font-size:var(--sf-font-meta, 15px); }
.sfr-note-summary-chips:empty { display:none; }
.sfr-desk .sfr-jot .sfr-note .sfr-chip { display:inline-flex; align-items:center; min-height:24px; padding:0 7px; border:0; border-radius:6px; background:var(--sf-bg); color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:400; }
.sfr-desk .sfr-jot .sfr-keywords { display:inline-flex; flex-wrap:wrap; gap:6px; color:var(--sf-accent); font-size:var(--sf-font-meta, 15px); }
.sfr-desk .sfr-jot .sfr-unsaved { color:var(--sf-warn); font-size:var(--sf-font-meta, 15px); font-weight:600; }

.sfr-note-editor { display:flex; flex-direction:column; gap:10px; min-width:0; }
.sfr-desk .sfr-jot .sfr-note-editor-head { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding-bottom:8px; border-bottom:1px solid var(--sf-hairline); }
.sfr-note-editor-title { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.sfr-note-editor-title strong { font-size:var(--sf-font-body, 15px); font-weight:600; color:var(--sf-ink); }
.sfr-note-editor-title .folio-die { color:var(--sf-accent); }
.sfr-note-editor-actions { display:flex; align-items:center; gap:8px; margin-left:auto; }
.sfr-desk .sfr-jot button.sfr-note-collapse { min-height:32px; padding:2px 10px; border:1px solid var(--sf-hairline); border-radius:8px; background:var(--sf-surface); color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); box-shadow:none; }
.sfr-desk .sfr-jot .sfr-note-field { display:grid; gap:5px; min-width:0; font-size:var(--sf-font-body, 15px); }
.sfr-desk .sfr-jot .sfr-note-field > span { color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:500; }
.sfr-desk .sfr-jot .sfr-note-field input { width:100%; min-height:38px; }
.sfr-desk .sfr-jot .sfr-note-field .sfr-note-body { width:100%; min-height:96px; max-height:360px; font-size:var(--sf-font-body, 15px); line-height:1.6; }
.sfr-desk .sfr-jot .sfr-note-settings { display:grid; grid-template-columns:minmax(0,1fr); gap:6px; padding:8px 10px; border-radius:10px; background:var(--sf-bg); }
.sfr-desk .sfr-jot .sfr-note-check-inline { display:flex; align-items:center; gap:8px; min-width:0; min-height:30px; font-size:var(--sf-font-meta, 15px); line-height:1.4; color:var(--sf-ink); cursor:pointer; }
.sfr-desk .sfr-jot .sfr-note-color { flex-direction:row; justify-content:space-between; }
.sfr-desk .sfr-jot .sfr-note-color select { min-height:34px; min-width:112px; width:auto; padding:4px 10px; background:var(--sf-surface); }
.sfr-desk .sfr-jot .sfr-note-hint { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); line-height:1.45; }
.sfr-desk .sfr-jot .sfr-note-footer { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px; padding-top:8px; border-top:1px solid var(--sf-hairline); }
.sfr-desk .sfr-jot button.sfr-note-delete { border:0; background:transparent; color:var(--sf-danger); min-height:32px; padding:4px 6px; font-size:var(--sf-font-meta, 15px); box-shadow:none; border-radius:7px; }
.sfr-desk .sfr-jot button.sfr-note-delete:hover:enabled { background:var(--sf-danger-soft); color:var(--sf-danger); }
.sfr-desk .sfr-jot .sfr-note-actions { display:inline-flex; align-items:center; gap:8px; margin-left:auto; }
.sfr-desk .sfr-jot .sfr-note-actions button.sf-btn { min-height:34px; padding:0 13px; font-size:var(--sf-font-meta, 15px); border-radius:8px; }
.sfr-desk .sfr-jot .sfr-note-actions button.sf-btn-primary.sf-btn { background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); }
.sfr-desk .sfr-jot .sfr-conflict { border:1px solid var(--sf-warn-border); background:var(--sf-warn-soft); color:var(--sf-warn); border-radius:10px; padding:10px; display:flex; flex-direction:column; gap:8px; font-size:var(--sf-font-body, 15px); }

/* 成果页 */
.sfr-desk .sfr-outcome-toolbar {
  display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:8px;
  padding:12px 12px 10px; margin:0; border-bottom:1px solid var(--sf-hairline); background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-outcome-filters.sfr-leaves {
  display:flex; justify-content:flex-start; align-items:center; gap:4px;
  background:var(--sf-bg); border-radius:10px; padding:3px; border:0; margin:0; flex:0 1 auto;
}
.sfr-desk .sfr-results .sfr-outcome-filters button { height:32px; min-height:32px; padding:0 10px; border:0; border-radius:8px; background:transparent; color:var(--sf-ink-2); font-size:var(--sf-font-meta, 15px); font-weight:500; box-shadow:none; white-space:nowrap; }
.sfr-desk .sfr-results .sfr-outcome-filters button:hover:enabled { background:transparent; color:var(--sf-accent); box-shadow:none; }
.sfr-desk .sfr-results .sfr-outcome-filters button[aria-pressed="true"] { background:var(--sf-surface); color:var(--sf-accent); font-weight:600; box-shadow:0 1px 3px rgba(0, 0, 0, 0.08); }
.sfr-desk .sfr-results button.sfr-outcome-refresh {
  flex:none; width:32px; min-width:32px; height:32px; min-height:32px; padding:0; border:1px solid var(--sf-hairline);
  border-radius:8px; background:var(--sf-surface); color:var(--sf-ink-2); display:inline-flex; align-items:center; justify-content:center; box-shadow:none;
}
.sfr-desk .sfr-results button.sfr-outcome-refresh:hover:enabled { background:var(--sf-bg); color:var(--sf-accent); border-color:var(--sf-border); }
.sfr-desk .sfr-results button.sfr-outcome-new {
  border:1px solid transparent; border-radius:8px; background:var(--sfr-soft); color:var(--sf-accent);
  font-size:var(--sf-font-meta, 15px); font-weight:500; box-shadow:none;
}
.sfr-desk .sfr-results button.sfr-outcome-new:hover:enabled { background:var(--sfr-soft); color:var(--sf-accent); border-color:var(--sf-accent-border,var(--sf-border)); }
.sfr-desk .sfr-results .sfr-notice { margin:8px 14px; font-size:var(--sf-font-body, 15px); }

.sfr-outcome-list { display:flex; flex-direction:column; min-width:0; }
.sfr-desk .sfr-results .sfr-outcome {
  display:block; margin:0; padding:13px 14px; border:0; border-top:1px solid var(--sf-hairline);
  border-radius:0; background:var(--sf-surface); box-shadow:none; min-width:0;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-results .sfr-outcome:first-child { border-top:0; }
.sfr-desk .sfr-results button.sfr-outcome-row {
  display:flex; flex-wrap:nowrap; align-items:flex-start; gap:12px; width:100%; padding:0;
  border:0; background:transparent; text-align:left; box-shadow:none; color:var(--sf-ink);
}
.sfr-desk .sfr-results button.sfr-outcome-row:hover:enabled { background:transparent; }
.sfr-outcome-thumb { width:52px; height:52px; border-radius:10px; overflow:hidden; border:1px solid var(--sf-hairline); flex:none; display:block; background:var(--sf-bg); }
.sfr-outcome-thumb svg { display:block; }
.sfr-outcome-row-main { flex:1 1 auto; min-width:0; display:flex; flex-direction:column; gap:4px; }
.sfr-outcome-title-line { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
.sfr-desk .sfr-results .sfr-outcome-title-line strong { font-size:var(--sf-font-body, 15px); font-weight:600; color:var(--sf-ink); line-height:1.4; min-width:0; white-space:normal; overflow-wrap:break-word; text-wrap:pretty; }
.sfr-desk .sfr-results .sfr-outcome-status { flex:none; background:transparent; border:0; padding:0; min-height:0; font-size:var(--sf-font-meta, 15px); font-weight:400; color:var(--sf-ink-3); white-space:nowrap; }
.sfr-desk .sfr-results .sfr-outcome-status[data-status="review"] { color:var(--sf-accent); font-weight:500; }
.sfr-outcome-sub-line { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; }
.sfr-ver-chip { display:inline-flex; align-items:center; height:24px; padding:0 7px; border-radius:6px; background:var(--sfr-soft); color:var(--sf-accent); font-size:var(--sf-font-meta, 15px); font-weight:600; line-height:1; flex:none; }
.sfr-desk .sfr-results .sfr-edition { min-width:0; max-width:100%; font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sfr-outcome-count-row { font-size:var(--sf-font-meta, 15px); line-height:1.35; color:var(--sf-ink-3); }

.sfr-desk .sfr-results .sfr-outcome-detail {
  margin:12px -14px -13px; padding:12px 14px 14px; background:var(--sf-bg);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  border-top:1px solid var(--sf-hairline); display:flex; flex-direction:column; gap:10px;
}
.sfr-ver-strip { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.sfr-ver-lab { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); margin-right:2px; }
.sfr-desk .sfr-results button.sfr-ver-tab {
  height:28px; min-width:40px; min-height:28px; padding:0 10px; border-radius:7px;
  border:1px solid var(--sf-hairline); background:var(--sf-surface); color:var(--sf-ink-2);
  font-size:var(--sf-font-meta, 15px); font-weight:500; line-height:1.2; box-shadow:none;
}
.sfr-desk .sfr-results button.sfr-ver-tab[aria-pressed="true"] { background:var(--sfr-soft); border-color:var(--sf-accent-border,var(--sf-border)); color:var(--sf-accent); font-weight:600; }
.sfr-outcome-version { display:flex; flex-direction:column; gap:8px; min-width:0; padding:0; background:transparent; }
.sfr-outcome-version h4 { margin:0; font-size:var(--sf-font-body, 15px); font-weight:600; color:var(--sf-ink); line-height:1.45; }
.sfr-outcome-kind-time { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); margin:0; }
.sfr-outcome-desc { font-size:var(--sf-font-body, 15px); line-height:1.55; color:var(--sf-ink-2); margin:0; overflow-wrap:anywhere; }
.sfr-outcome-media { border-radius:10px; overflow:hidden; border:1px solid var(--sf-hairline); background:var(--sf-surface); }
.sfr-outcome-media img { display:block; width:100%; height:auto; }
.sfr-outcome-preview-fallback { display:flex; flex-direction:column; gap:8px; align-items:flex-start; }
.sfr-outcome-origin { font-size:var(--sf-font-meta, 15px); min-width:0; overflow-wrap:anywhere; }
.sfr-desk .sfr-results a.sfr-outcome-link { color:var(--sf-accent); font-size:var(--sf-font-body, 15px); text-decoration:none; font-weight:500; }
.sfr-desk .sfr-results a.sfr-outcome-link:hover { text-decoration:underline; }
.sfr-outcome-uri { font-size:var(--sf-font-meta, 15px); color:var(--sf-ink-3); }
.sfr-desk .sfr-results .sfr-outcome-actions { display:flex; flex-wrap:wrap; gap:8px; }
.sfr-desk .sfr-results .sfr-outcome-actions button.sf-btn { height:32px; min-height:32px; padding:0 11px; border-radius:8px; font-size:var(--sf-font-meta, 15px); }
.sfr-desk .sfr-results .sfr-outcome-actions button.sf-btn-primary.sf-btn { background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); }

.sfr-desk .sfr-results details.sfr-annotation-input {
  display:flex; flex-direction:column; gap:8px; padding:8px 10px;
  border:1px solid var(--sf-hairline); border-radius:9px; background:var(--sf-surface);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-results .sfr-annotation-input summary { font-size:var(--sf-font-meta, 15px); color:var(--sf-accent); font-weight:500; cursor:pointer; }
.sfr-desk .sfr-results .sfr-annotation-input textarea { width:100%; min-height:68px; font-size:var(--sf-font-body, 15px); }
.sfr-desk .sfr-results .sfr-annotation-list { display:flex; flex-direction:column; gap:8px; font-size:var(--sf-font-body, 15px); }
.sfr-desk .sfr-results .sfr-annotation { padding:10px; border:1px solid var(--sf-hairline); border-radius:9px; background:var(--sf-surface); background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); display:flex; flex-direction:column; gap:6px; }
.sfr-desk .sfr-results .sfr-annotation p { margin:0; font-size:var(--sf-font-body, 15px); }
.sfr-desk .sfr-results .sfr-verdict { color:var(--sf-accent); font-weight:600; font-size:var(--sf-font-body, 15px); }

/* 会话模式外壳与未就绪三态 */
.sfr-root.sfr-desk > .sfr-mode-body {
  flex:1 1 auto; min-height:0; height:auto; overflow-y:auto; overflow-x:hidden;
  padding:4px 12px 16px; background:var(--sf-surface); color:var(--sf-ink); color-scheme:inherit;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-desk .sfr-mode-guide-bar { display:flex; justify-content:flex-end; align-items:center; padding:4px 0 6px; }
.sfr-desk button.sfr-mode-guide-toggle {
  display:inline-flex; align-items:center; gap:4px; min-height:30px; padding:2px 9px;
  border:1px solid var(--sf-hairline); border-radius:7px; background:var(--sf-bg); color:var(--sf-ink-2);
  font-size:var(--sf-font-meta, 15px); line-height:1.4; box-shadow:none;
}
.sfr-desk button.sfr-mode-guide-toggle:hover { background:var(--sfr-soft); color:var(--sf-accent); border-color:var(--sf-hairline); }
.sfr-desk .sfr-mode-body .sfal-card { border-color:var(--sf-hairline); border-radius:10px; }

.sfr-desk .sfr-session-loading { align-items:center; justify-content:center; text-align:center; gap:12px; margin:auto 0; padding:28px 16px; border:0; background:transparent; min-height:300px; box-shadow:none; }
.sfr-desk .sfr-session-error-card {
  max-width:300px; width:100%; padding:20px 16px 16px; border:1px solid var(--sf-hairline); border-radius:16px;
  background:var(--sf-surface); box-shadow:0 8px 24px rgba(0, 0, 0, 0.06);
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
  display:flex; flex-direction:column; align-items:center; text-align:center; gap:12px;
}
.sfr-desk .sfr-session-error-card .sfr-error { margin:0; padding:0; border:0; background:transparent; color:var(--sf-ink); font-size:var(--sf-font-body, 15px); line-height:1.5; font-weight:600; text-align:center; overflow-wrap:anywhere; }
.sfr-desk .sfr-session-error-actions { display:flex; align-items:center; justify-content:center; gap:8px; flex-wrap:wrap; width:100%; margin-top:4px; }
.sfr-desk .sfr-session-error-actions button.sf-btn { min-height:36px; height:36px; padding:0 12px; font-size:var(--sf-font-meta, 15px); border-radius:9px; white-space:nowrap; }

.sfr-root.sfr-desk .sfr-session-gate {
  flex:1 1 auto; min-height:0; overflow-y:auto; padding:18px 14px 24px; gap:14px;
  background:var(--sf-surface); border:0; margin:0; display:flex; flex-direction:column; align-items:stretch; text-align:left;
  background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent));
}
.sfr-gate-hero { display:flex; justify-content:center; align-items:center; }
.sfr-desk .sfr-session-gate h2 { font-size:var(--sf-font-heading, 22px); font-weight:600; line-height:1.35; text-align:center; color:var(--sf-ink); margin:0; }
.sfr-desk .sfr-gate-intro { color:var(--sf-ink-3); font-size:var(--sf-font-body, 15px); line-height:1.55; text-align:center; margin:0; }
.sfr-desk .sfr-session-gate .sfr-gate-option { display:flex; flex-direction:column; gap:10px; min-width:0; padding:14px; border:1px solid var(--sf-hairline); border-radius:12px; background:var(--sf-bg); background-image:var(--folio-fibre, linear-gradient(0deg, transparent, transparent)); }
.sfr-desk .sfr-gate-option-head { display:flex; align-items:center; justify-content:space-between; gap:6px; flex-wrap:wrap; min-width:0; }
.sfr-desk .sfr-gate-option-head strong { color:var(--sf-ink); font-size:var(--sf-font-body, 15px); font-weight:600; line-height:1.5; }
.sfr-desk .sfr-gate-status { color:var(--sf-ink-3); font-size:var(--sf-font-meta, 15px); font-weight:400; line-height:1.4; }
.sfr-desk .sfr-gate-hint { color:var(--sf-ink-3); font-size:var(--sf-font-meta, 15px); line-height:1.5; margin:0; }
.sfr-select-wrap { position:relative; width:100%; }
.sfr-desk .sfr-select-wrap select {
  width:100%; min-height:38px; appearance:none; -webkit-appearance:none;
  border:1px solid var(--sf-border); border-radius:9px; background:var(--sf-surface); color:var(--sf-ink);
  padding:0 32px 0 10px; font-size:var(--sf-font-body, 15px); box-shadow:none;
}
.sfr-select-wrap > svg { position:absolute; right:10px; top:0; bottom:0; height:16px; margin:auto 0; pointer-events:none; }
.sfr-desk .sfr-session-gate .sfr-gate-open-row { display:flex; width:100%; }
.sfr-desk .sfr-session-gate .sfr-gate-open-row button.sfr-gate-open-btn {
  width:100%; min-height:38px; padding:0 12px; border:0; border-radius:9px;
  background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); font-size:var(--sf-font-meta, 15px); font-weight:600; line-height:1.3; box-shadow:none;
}
.sfr-desk .sfr-session-gate .sfr-gate-open-row button.sfr-gate-open-btn:hover:enabled { background:var(--sf-btn-primary-hover-bg); }
.sfr-desk .sfr-gate-actions { display:flex; justify-content:flex-end; }
.sfr-desk .sfr-session-gate button.sfr-gate-bind-btn.sf-btn { width:100%; min-height:38px; border-radius:9px; font-size:var(--sf-font-meta, 15px); font-weight:600; background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); }
.sfr-desk .sfr-gate-error { display:flex; flex-direction:column; align-items:stretch; gap:8px; }
.sfr-desk .sfr-gate-alert, .sfr-desk .sfr-gate-error .sfr-error { padding:8px 10px; border-radius:9px; background:var(--sf-danger-soft); border:1px solid var(--sf-danger-border); color:var(--sf-danger); font-size:var(--sf-font-meta, 15px); line-height:1.45; }

@media (prefers-reduced-motion:reduce) {
  .sfr-desk *, .sfr-desk *::before, .sfr-desk *::after { transition:none !important; animation:none !important; }
}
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
