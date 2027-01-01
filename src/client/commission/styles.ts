/**
 * m6 · 成果需求统一表单内核的样式（仅消费 --sf-* 主题 token 与角色字号 token）。
 * 样式只挂在 .sf-commission* 命名空间，随组件渲染进 portal 也能拿到自身变量与 ≥15px 字号。
 */
export const commissionStyles = `
.sf-commission {
  display: flex; flex-direction: column; gap: 14px; min-width: 0; color: var(--sf-ink, #15181e);
  font-family: var(--sf-font-sans, system-ui, 'Microsoft YaHei', sans-serif);
  font-size: var(--sf-font-body, 15px); line-height: 1.55; text-align: left;
  --cp-line: var(--sf-border, #d9dce3);
  --cp-line-strong: var(--sf-border-strong, #b9bec9);
  --cp-paper: var(--sf-surface, #fffdf8);
  --cp-soft: var(--sf-surface-subtle, var(--sf-accent-soft, #eef2ff));
  --cp-ink: var(--sf-ink, #15181e);
  --cp-muted: var(--sf-ink-2, #4a4e57);
  --cp-accent: var(--sf-accent, #1f4fd8);
  --cp-accent-soft: var(--sf-accent-soft, var(--sf-zone-soft, #e8edff));
  --cp-ok: var(--sf-ok, #0f7350);
  --cp-ok-soft: var(--sf-ok-soft, #e9f6f0);
  --cp-ok-border: var(--sf-ok-border, #a8d8c5);
  --cp-warn: var(--sf-warn, #8a5a00);
  --cp-warn-soft: var(--sf-warn-soft, #fff4df);
  --cp-warn-border: var(--sf-warn-border, #e8c88a);
  --cp-danger: var(--sf-danger, #b42318);
  --cp-danger-soft: var(--sf-danger-soft, #fdecea);
  --cp-danger-border: var(--sf-danger-border, #efb1ab);
  box-sizing: border-box;
}
.sf-commission *, .sf-commission *::before, .sf-commission *::after { box-sizing: border-box; }
.sf-commission-fields { display: grid; gap: 14px; min-width: 0; }
.sf-commission-field { display: grid; gap: 6px; min-width: 0; }
.sf-commission-label { display: block; margin: 0; font-size: var(--sf-font-body, 15px); font-weight: 600; color: var(--cp-ink); line-height: 1.45; }
.sf-commission-optional { font-weight: 400; color: var(--cp-muted); font-size: var(--sf-font-meta, 15px); }
.sf-commission .sf-commission-input {
  width: 100%; min-width: 0; font-size: var(--sf-font-body, 15px); line-height: 1.5; color: var(--cp-ink);
  background: var(--cp-paper); border: 1px solid var(--cp-line-strong, var(--cp-line)); border-radius: 10px; padding: 9px 12px;
}
.sf-commission .sf-commission-input::placeholder { color: var(--cp-muted); opacity: .85; }
.sf-commission .sf-commission-input:focus-visible { outline: 2px solid var(--cp-accent); outline-offset: 1px; border-color: var(--cp-accent); }
.sf-commission .sf-commission-input:disabled { opacity: .6; cursor: not-allowed; }
.sf-commission textarea.sf-commission-input { resize: vertical; min-height: 92px; max-height: 220px; }
.sf-commission-hint { margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.55; color: var(--cp-muted); }
.sf-commission-error { margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--cp-danger); }
.sf-commission-alert {
  display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px; padding: 9px 11px; border-radius: 10px;
  border: 1px solid var(--cp-danger-border); background: var(--cp-danger-soft); color: var(--cp-danger);
  font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-warn {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 9px 11px; border-radius: 10px;
  border: 1px solid var(--cp-warn-border); background: var(--cp-warn-soft); color: var(--cp-warn);
  font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-section { display: grid; gap: 10px; min-width: 0; padding-top: 12px; border-top: 1px solid var(--sf-hairline, var(--cp-line)); }
.sf-commission-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sf-commission-grow { flex: 1 1 120px; min-width: 0; }
.sf-commission-disclosure {
  display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; min-height: 32px; padding: 4px 2px;
  border: 0; border-radius: 8px; background: transparent; color: var(--cp-accent); font-size: var(--sf-font-meta, 15px);
  font-weight: 600; line-height: 1.4; cursor: pointer;
}
.sf-commission-disclosure:hover { text-decoration: underline; }
.sf-commission-disclosure:focus-visible { outline: 2px solid var(--cp-accent); outline-offset: 2px; }
.sf-commission-disclosure::before { content: '▸'; font-size: 15px; line-height: 1; }
.sf-commission-disclosure[aria-expanded="true"]::before { content: '▾'; }
.sf-commission-linkbtn {
  display: inline-flex; align-items: center; min-height: 30px; padding: 2px 4px; border: 0; border-radius: 6px;
  background: transparent; color: var(--cp-accent); font-size: var(--sf-font-meta, 15px); font-weight: 600;
  line-height: 1.4; text-decoration: underline; text-underline-offset: 2px; cursor: pointer;
}
.sf-commission-linkbtn:disabled { opacity: .55; cursor: not-allowed; }
.sf-commission-linkbtn:focus-visible { outline: 2px solid var(--cp-accent); outline-offset: 2px; }
.sf-commission-ratio-row { display: flex; flex-wrap: wrap; gap: 8px; }
.sf-commission-ratio {
  display: inline-flex; align-items: center; gap: 8px; min-height: 38px; padding: 6px 11px; border-radius: 10px;
  border: 1px solid var(--cp-line); background: var(--cp-paper); color: var(--cp-ink);
  font-size: var(--sf-font-meta, 15px); font-weight: 500; line-height: 1.3; cursor: pointer;
}
.sf-commission-ratio:hover:not(:disabled) { border-color: var(--cp-line-strong); background: var(--cp-soft); }
.sf-commission-ratio[aria-checked="true"] { border-color: var(--cp-accent); background: var(--cp-accent-soft); color: var(--cp-ink); font-weight: 650; box-shadow: inset 0 0 0 1px var(--cp-accent); }
.sf-commission-ratio:focus-visible { outline: 2px solid var(--cp-accent); outline-offset: 2px; }
.sf-commission-ratio:disabled { opacity: .55; cursor: not-allowed; }
.sf-commission-ratio-shape { display: inline-block; flex: none; border: 1.5px solid currentColor; border-radius: 2px; background: transparent; }
.sf-commission-ratio-shape[data-shape="free"] { width: 17px; height: 17px; border-style: dashed; }
.sf-commission-ratio-shape[data-shape="wide"] { width: 22px; height: 14px; }
.sf-commission-ratio-shape[data-shape="square"] { width: 17px; height: 17px; }
.sf-commission-ratio-shape[data-shape="portrait"] { width: 12px; height: 19px; }
.sf-commission-ratio-shape[data-shape="cinema"] { width: 24px; height: 11px; }
.sf-commission-session-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.sf-commission .sf-commission-search { flex: 1 1 180px; width: auto; min-width: 0; }
.sf-commission-session-list {
  display: grid; gap: 2px; max-height: 208px; overflow-y: auto; padding: 6px; border-radius: 10px;
  border: 1px solid var(--cp-line); background: var(--cp-soft);
  scrollbar-color: var(--cp-line-strong) transparent;
}
.sf-commission-session {
  display: flex; align-items: flex-start; gap: 8px; min-width: 0; padding: 7px 8px; border-radius: 8px;
  font-size: var(--sf-font-meta, 15px); font-weight: 500; line-height: 1.45; color: var(--cp-ink); cursor: pointer;
}
.sf-commission-session:hover { background: var(--cp-paper); }
.sf-commission-session[data-checked="true"] { background: var(--cp-paper); box-shadow: inset 0 0 0 1px var(--cp-accent); }
.sf-commission-session[data-disabled="true"] { cursor: not-allowed; color: var(--cp-muted); }
.sf-commission-session input[type="checkbox"] { flex: none; width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--cp-accent); cursor: pointer; }
.sf-commission-session input[type="checkbox"]:disabled { cursor: not-allowed; }
.sf-commission-avatar {
  display: inline-flex; align-items: center; justify-content: center; flex: none; width: 28px; height: 28px;
  border-radius: 50%; background: var(--cp-accent-soft); color: var(--cp-accent); font-size: var(--sf-font-meta, 15px);
  font-weight: 650; line-height: 1; overflow: hidden;
}
.sf-commission-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.sf-commission-avatar-custom { width: 32px; height: 32px; background: transparent; overflow: visible; }
.sf-commission-session-main { display: grid; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sf-commission-session-name { font-weight: 600; overflow-wrap: anywhere; }
.sf-commission-session-meta { display: flex; flex-wrap: wrap; gap: 4px 8px; color: var(--cp-muted); font-size: var(--sf-font-meta, 15px); font-weight: 400; }
.sf-commission-role {
  display: inline-flex; align-items: center; padding: 0 7px; min-height: 22px; border-radius: 999px;
  border: 1px solid var(--cp-line); background: var(--cp-paper); color: var(--cp-muted); font-size: var(--sf-font-meta, 15px);
  line-height: 1.3; white-space: nowrap;
}
.sf-commission-session-unavailable { color: var(--cp-danger); font-size: var(--sf-font-meta, 15px); }
.sf-commission-bindpanel { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--cp-line); border-radius: 10px; background: var(--cp-soft); }
.sf-commission-candidate-list { display: grid; gap: 2px; max-height: 200px; overflow-y: auto; padding: 5px; border: 1px solid var(--cp-line); border-radius: 8px; background: var(--cp-paper); }
.sf-commission-candidate { display: flex; align-items: flex-start; gap: 8px; padding: 6px 7px; border-radius: 7px; font-size: var(--sf-font-meta, 15px); line-height: 1.45; cursor: pointer; }
.sf-commission-candidate:hover { background: var(--cp-soft); }
.sf-commission-candidate input[type="checkbox"] { flex: none; width: 16px; height: 16px; margin: 2px 0 0; accent-color: var(--cp-accent); }
.sf-commission-candidate-main { display: grid; gap: 1px; min-width: 0; }
.sf-commission-candidate-cwd { color: var(--cp-muted); font-size: var(--sf-font-meta, 15px); overflow-wrap: anywhere; }
.sf-commission-note { font-size: var(--sf-font-meta, 15px); color: var(--cp-muted); line-height: 1.5; }
.sf-commission-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.sf-commission-footnote { margin: 0; font-size: var(--sf-font-meta, 15px); color: var(--cp-muted); line-height: 1.55; }

.sf-commission-receipt {
  display: grid; gap: 9px; padding: 14px 16px; border-radius: 12px; border: 1px solid var(--cp-line);
  background: var(--cp-paper); font-size: var(--sf-font-body, 15px); color: var(--cp-ink);
}
.sf-commission-receipt[data-tone="ok"] { border-color: var(--cp-ok-border); background: var(--cp-ok-soft); }
.sf-commission-receipt[data-tone="warn"] { border-color: var(--cp-warn-border); background: var(--cp-warn-soft); }
.sf-commission-receipt[data-tone="danger"] { border-color: var(--cp-danger-border); background: var(--cp-danger-soft); }
.sf-commission-receipt-title { margin: 0; font-size: var(--sf-font-title, 18px); line-height: 1.4; font-weight: 650; color: var(--cp-ink); }
.sf-commission-receipt-summary { margin: 0; font-size: var(--sf-font-body, 15px); line-height: 1.6; color: var(--cp-ink); }
.sf-commission-receipt-id { margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--cp-muted); overflow-wrap: anywhere; }
.sf-commission-receipt-lines { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.sf-commission-receipt-line {
  display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; padding: 8px 10px; border-radius: 9px;
  border: 1px solid var(--cp-line); border-left-width: 3px; background: var(--cp-paper); font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-receipt-line[data-status="running"] { border-left-color: var(--cp-ok); }
.sf-commission-receipt-line[data-status="queued_unconfirmed"] { border-left-color: var(--cp-warn); }
.sf-commission-receipt-line[data-status="failed"] { border-left-color: var(--cp-danger); }
.sf-commission-receipt-line[data-status="unknown"] { border-left-color: var(--cp-muted); border-left-style: dashed; }
.sf-commission-receipt-label { font-weight: 650; color: var(--cp-ink); overflow-wrap: anywhere; }
.sf-commission-receipt-status { font-weight: 650; }
.sf-commission-receipt-line[data-status="running"] .sf-commission-receipt-status { color: var(--cp-ok); }
.sf-commission-receipt-line[data-status="queued_unconfirmed"] .sf-commission-receipt-status { color: var(--cp-warn); }
.sf-commission-receipt-line[data-status="failed"] .sf-commission-receipt-status { color: var(--cp-danger); }
.sf-commission-receipt-line[data-status="unknown"] .sf-commission-receipt-status { color: var(--cp-muted); }
.sf-commission-receipt-message { color: var(--cp-muted); overflow-wrap: anywhere; }
.sf-commission-receipt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.sf-commission-receipt-hint { margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--cp-muted); }
.sf-commission-receipt-alert {
  margin: 0; padding: 8px 10px; border-radius: 9px; border: 1px solid var(--cp-danger-border); background: var(--cp-paper);
  color: var(--cp-danger); font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-receipt-done { display: flex; justify-content: flex-end; }
`;
