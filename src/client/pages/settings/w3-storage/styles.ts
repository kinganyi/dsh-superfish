/**
 * W3 设置与备份中心布局样式（唯一 token 来源：`--sf-*` 颜色与 `--sf-font-*` 字号）。
 * 不再用 `!important` 强刷字号，也不再写青绿回退；按钮/输入/页签在组件中用
 * `components/ui` 的 SfButton / SfInput / SfTabs。
 */
export const W3_STORAGE_CSS = `
.w3s-root { display:flex; flex-direction:column; gap:16px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); color:var(--sf-ink-2); }
.w3s-root .w3s-card { border:1px solid var(--sf-border); background:var(--sf-surface); border-radius:var(--sf-r-panel, 12px); padding:16px; display:flex; flex-direction:column; gap:12px; text-align:left; }
.w3s-root .w3s-title { font-size:var(--sf-font-title, 18px); line-height:var(--sf-leading-title, 24px); font-weight:600; color:var(--sf-ink); margin:0; font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.w3s-root .w3s-sub { color:var(--sf-ink-2); margin:0; }
.w3s-root .w3s-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
.w3s-root .w3s-btn { box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:36px; padding:6px 14px;
  border:1px solid var(--sf-border-strong, var(--sf-border)); border-radius:var(--sf-r-ctrl, 8px); background:var(--sf-surface); color:var(--sf-ink);
  font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); font-weight:500; cursor:pointer; font-family:var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif)); }
.w3s-root .w3s-btn:hover:not(:disabled) { background:var(--sf-surface-hover); }
.w3s-root .w3s-btn:disabled { opacity:0.5; cursor:not-allowed; }
.w3s-root .w3s-btn:focus-visible { outline:2px solid var(--sf-focus-ring, var(--sf-accent)); outline-offset:2px; }
.w3s-root .w3s-btn-primary { border-color:transparent; background:var(--sf-btn-primary-bg); color:var(--sf-btn-primary-fg); font-weight:600; }
.w3s-root .w3s-btn-primary:hover:not(:disabled) { background:var(--sf-btn-primary-hover-bg); color:var(--sf-btn-primary-fg); }
.w3s-root .w3s-input { box-sizing:border-box; min-height:36px; border:1px solid var(--sf-border-strong, var(--sf-border)); background:var(--sf-surface); color:var(--sf-ink); border-radius:var(--sf-r-ctrl, 8px); padding:6px 12px; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); outline:none; }
.w3s-root .w3s-input:is(:focus, :focus-visible) { outline:none; border-color:var(--sf-focus-ring, var(--sf-accent)); box-shadow:0 0 0 3px var(--sf-focus-halo, var(--sf-accent-soft)); }
.w3s-root .w3s-table { width:100%; border-collapse:collapse; }
.w3s-root .w3s-table th, .w3s-root .w3s-table td { text-align:left; padding:8px 12px; border-bottom:1px solid var(--sf-border); vertical-align:top; }
.w3s-root .w3s-tabs { display:flex; gap:8px; flex-wrap:wrap; }
.w3s-root .w3s-tab { box-sizing:border-box; min-height:36px; border:1px solid var(--sf-border-strong, var(--sf-border)); background:var(--sf-surface); color:var(--sf-ink-2); border-radius:var(--sf-r-ctrl, 8px); padding:6px 12px; cursor:pointer; font-weight:500; font-size:var(--sf-font-body, 15px); line-height:var(--sf-leading-body, 22px); }
.w3s-root .w3s-tab:hover { background:var(--sf-surface-hover); }
.w3s-root .w3s-tab[aria-selected=true] { border-color:var(--sf-accent-border, var(--sf-accent)); color:var(--sf-accent); background:var(--sf-accent-soft); font-weight:600; }
.w3s-root .w3s-alert { border:1px solid var(--sf-warn-border); background:var(--sf-warn-soft); color:var(--sf-ink); border-radius:var(--sf-r-ctrl, 8px); padding:12px; }
.w3s-root .w3s-ok { color:var(--sf-ok); }
.w3s-root .w3s-bad { color:var(--sf-danger); }
.w3s-root .w3s-mono { font-family:var(--sf-font-mono, ui-monospace, Menlo, Consolas, monospace); word-break:break-all; }
.w3s-root .w3s-chip { display:inline-flex; align-items:center; min-height:28px; border:1px solid var(--sf-border); border-radius:var(--sf-r-ctrl, 8px); padding:0 8px; }
.w3s-root .w3s-list { margin:0; padding-left:24px; display:flex; flex-direction:column; gap:4px; }
`;
