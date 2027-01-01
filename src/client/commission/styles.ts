/**
 * m6 · 成果需求统一表单内核的样式（直接消费 --sf-* 表面/边框/强调/圆角/字号令牌）。
 * 样式只挂在 .sf-commission / .sf-commission-dialog / .sf-commission-subdialog 命名空间，
 * portal 到 document.body 的弹窗与二级弹窗内部同样显式声明 ≥15px 字号并跟随明暗主题。
 */
export const commissionStyles = `
.sf-commission {
  display: flex; flex-direction: column; gap: 14px; min-width: 0;
  color: var(--sf-ink, #101b33);
  font-family: var(--sf-font-sans, system-ui, 'Microsoft YaHei', sans-serif);
  font-size: var(--sf-font-body, 15px); line-height: 1.55; text-align: left;
  box-sizing: border-box;
}
.sf-commission *, .sf-commission *::before, .sf-commission *::after { box-sizing: border-box; }
.sf-commission button, .sf-commission input, .sf-commission textarea {
  font-family: var(--sf-font-sans, system-ui, 'Microsoft YaHei', sans-serif);
}
.sf-commission .sf-ui-btn { font-size: var(--sf-font-body, 15px); }
.sf-commission .sf-ui-btn-sm { min-height: 34px; padding: 5px 12px; }
.sf-commission .sf-ui-btn:focus-visible { outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 2px; }

.sf-commission-dialog > .sf-dialog-body,
.sf-commission-subdialog > .sf-dialog-body {
  padding: 18px 20px 20px; gap: 14px; background: var(--sf-bg, #f3f7ff);
}
.sf-commission-dialog > .sf-dialog-foot,
.sf-commission-subdialog > .sf-dialog-foot {
  padding: 12px 20px; background: var(--sf-surface, #ffffff);
  border-top: 1px solid var(--sf-hairline, #dce8fb);
}

.sf-commission-fields { display: grid; gap: 14px; min-width: 0; }
.sf-commission-hero {
  display: grid; gap: 16px; min-width: 0; padding: 20px;
  border-radius: var(--sf-r-panel, 12px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface, #ffffff);
}
.sf-commission-panel {
  display: grid; gap: 12px; min-width: 0; padding: 14px 16px;
  border-radius: var(--sf-r-panel, 12px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface, #ffffff);
}
.sf-commission-panel-head {
  display: flex; align-items: center; justify-content: space-between;
  flex-wrap: wrap; gap: 8px; min-width: 0;
}
.sf-commission-field { display: grid; gap: 8px; min-width: 0; }
.sf-commission-label {
  display: block; margin: 0; font-size: var(--sf-font-body, 15px);
  font-weight: 600; color: var(--sf-ink, #101b33); line-height: 1.4;
}
.sf-commission-optional {
  font-weight: 400; color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px);
}
.sf-commission-count {
  font-size: var(--sf-font-meta, 15px); color: var(--sf-ink-2, #4a5568); line-height: 1.4;
}
.sf-commission-tag {
  display: inline-flex; align-items: center; min-height: 24px; padding: 0 6px;
  border-radius: var(--sf-r-micro, 4px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface-well, #f5f8ff); color: var(--sf-ink-2, #4a5568);
  font-size: var(--sf-font-meta, 15px); font-weight: 400; line-height: 1.3; white-space: nowrap;
}

.sf-commission .sf-commission-input {
  width: 100%; min-width: 0; font-size: var(--sf-font-body, 15px); line-height: 1.5;
  color: var(--sf-ink, #101b33); padding: 10px 14px; min-height: 44px;
  border-radius: var(--sf-r-ctrl, 8px);
}
.sf-commission .sf-commission-input::placeholder { color: var(--sf-ink-2, #4a5568); opacity: 1; }
.sf-commission .sf-commission-input:disabled { cursor: not-allowed; }
.sf-commission textarea.sf-commission-input { min-height: 124px; padding: 12px 14px; line-height: 1.6; }

.sf-commission-hint {
  margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--sf-ink-2, #4a5568);
}
.sf-commission-error {
  margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--sf-danger, #b42318);
}
.sf-commission-alert {
  display: flex; align-items: flex-start; flex-wrap: wrap; gap: 8px 12px; padding: 10px 12px;
  border-radius: var(--sf-r-ctrl, 8px); border: 1px solid var(--sf-danger-border, #efb1ab);
  background: var(--sf-danger-soft, #fdecea); color: var(--sf-danger, #b42318);
  font-size: var(--sf-font-body, 15px); line-height: 1.5;
}
.sf-commission-warn {
  display: flex; align-items: center; flex-wrap: wrap; justify-content: space-between; gap: 8px 12px;
  padding: 10px 12px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-warn-border, #e8c88a); background: var(--sf-warn-soft, #fff4df);
  color: var(--sf-warn, #8a5a00); font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sf-commission-grow { flex: 1 1 120px; min-width: 0; }

.sf-commission-ratio-line {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; min-width: 0;
}
.sf-commission-ratio-label { display: inline-flex; align-items: center; gap: 8px; flex: none; }
.sf-commission-ratio-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px; flex: 1 1 auto; min-width: 0;
}
.sf-commission-ratio {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  min-height: 32px; padding: 4px 10px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-border, #b7ccf2); background: var(--sf-surface-well, #f5f8ff);
  color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px); font-weight: 500;
  line-height: 1.3; cursor: pointer;
  transition: background-color 140ms ease, border-color 140ms ease, color 140ms ease;
}
.sf-commission-ratio:hover:not(:disabled) {
  border-color: var(--sf-border-strong, #7fa3e8); color: var(--sf-ink, #101b33);
}
.sf-commission-ratio[aria-checked="true"] {
  border-color: var(--sf-accent, #0b63f6); background: var(--sf-accent-soft, #e6f0ff);
  color: var(--sf-accent, #0b63f6); font-weight: 600;
}
.sf-commission-ratio:focus-visible {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 2px;
}
.sf-commission-ratio:disabled { opacity: .55; cursor: not-allowed; }
.sf-commission-ratio-shape {
  display: inline-block; flex: none; border: 1.5px solid currentColor; border-radius: 2px; background: transparent;
}
.sf-commission-ratio-shape[data-shape="free"] { width: 15px; height: 15px; border-style: dashed; }
.sf-commission-ratio-shape[data-shape="wide"] { width: 19px; height: 12px; }
.sf-commission-ratio-shape[data-shape="square"] { width: 15px; height: 15px; }
.sf-commission-ratio-shape[data-shape="portrait"] { width: 11px; height: 16px; }
.sf-commission-ratio-shape[data-shape="cinema"] { width: 21px; height: 10px; }

.sf-commission-ref {
  display: grid; gap: 8px; min-width: 0; padding-top: 10px;
  border-top: 1px solid var(--sf-hairline, #dce8fb);
}
.sf-commission-disclosure {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  width: 100%; min-height: 34px; margin: 0; padding: 4px 0;
  border: 0; border-radius: var(--sf-r-ctrl, 8px); background: transparent;
  color: var(--sf-ink, #101b33); font-size: var(--sf-font-body, 15px); font-weight: 500;
  line-height: 1.4; cursor: pointer; text-align: left;
}
.sf-commission-disclosure:hover:not(:disabled) { color: var(--sf-accent, #0b63f6); }
.sf-commission-disclosure:focus-visible {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 2px;
}
.sf-commission-disclosure:disabled { opacity: .55; cursor: not-allowed; }
.sf-commission-disclosure-left { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.sf-commission-chevron {
  flex: none; color: var(--sf-ink-2, #4a5568); transition: transform 150ms ease;
}
.sf-commission-disclosure[aria-expanded="true"] .sf-commission-chevron {
  transform: rotate(180deg); color: var(--sf-accent, #0b63f6);
}
.sf-commission-refbody { display: grid; gap: 6px; min-width: 0; }
.sf-commission-ref-label {
  font-size: var(--sf-font-meta, 15px); color: var(--sf-ink-2, #4a5568); font-weight: 500;
}

.sf-commission-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sf-commission-chip {
  display: inline-flex; align-items: center; gap: 6px; max-width: 100%; min-height: 34px;
  padding: 4px 6px 4px 12px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-accent-border, #9dbdf7); background: var(--sf-accent-soft, #e6f0ff);
  color: var(--sf-ink, #101b33); font-size: var(--sf-font-body, 15px); line-height: 1.35;
}
.sf-commission-chip-label { min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.sf-commission-chip-remove {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 26px; height: 26px; padding: 0; border: 0; border-radius: var(--sf-r-micro, 4px);
  background: transparent; color: var(--sf-ink-2, #4a5568); cursor: pointer;
}
.sf-commission-chip-remove:hover:not(:disabled) {
  background: var(--sf-surface, #ffffff); color: var(--sf-ink, #101b33);
}
.sf-commission-chip-remove:focus-visible {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 1px;
}
.sf-commission-chip-remove:disabled { cursor: not-allowed; }
.sf-commission-unassigned {
  font-size: var(--sf-font-body, 15px); color: var(--sf-ink-2, #4a5568); line-height: 1.5;
}

.sf-commission-capsules { display: flex; flex-wrap: wrap; gap: 8px; min-width: 0; }
.sf-commission-capsule {
  display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; max-width: 100%;
  min-height: 38px; padding: 6px 10px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-border, #b7ccf2); background: var(--sf-surface-well, #f5f8ff);
  font-size: var(--sf-font-body, 15px); color: var(--sf-ink, #101b33); line-height: 1.4; cursor: pointer;
}
.sf-commission-capsule:hover { border-color: var(--sf-border-strong, #7fa3e8); }
.sf-commission-capsule[data-checked="true"] {
  border-color: var(--sf-accent, #0b63f6); background: var(--sf-accent-soft, #e6f0ff);
}
.sf-commission-capsule[data-disabled="true"] { cursor: not-allowed; }
.sf-commission-capsule:has(input:focus-visible) {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 1px;
}
.sf-commission-capsule-name { font-weight: 500; overflow-wrap: anywhere; }
.sf-commission input[type="checkbox"] {
  flex: none; width: 16px; height: 16px; margin: 0;
  accent-color: var(--sf-accent, #0b63f6); cursor: pointer;
}
.sf-commission input[type="checkbox"]:disabled { cursor: not-allowed; }
.sf-commission input[type="checkbox"]:focus-visible {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 2px;
}

.sf-commission-avatar {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 32px; height: 32px; border-radius: 50%;
  background: var(--sf-accent-soft, #e6f0ff); color: var(--sf-accent, #0b63f6);
  font-size: var(--sf-font-meta, 15px); font-weight: 600; line-height: 1; overflow: hidden;
}
.sf-commission-avatar img { width: 100%; height: 100%; object-fit: cover; display: block; }
.sf-commission-avatar-custom { width: 34px; height: 34px; background: transparent; overflow: visible; }
.sf-commission-role {
  display: inline-flex; align-items: center; min-height: 24px; padding: 0 6px;
  border-radius: var(--sf-r-micro, 4px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface, #ffffff); color: var(--sf-ink-2, #4a5568);
  font-size: var(--sf-font-meta, 15px); line-height: 1.3; white-space: nowrap;
}
.sf-commission-stream { color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px); }
.sf-commission-session-unavailable {
  color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px);
}

.sf-commission-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sf-commission-note {
  font-size: var(--sf-font-meta, 15px); color: var(--sf-ink-2, #4a5568);
  line-height: 1.5; min-width: 0; overflow-wrap: anywhere;
}

.sf-commission-subtools {
  display: grid; gap: 10px; min-width: 0; padding: 12px 14px;
  border-radius: var(--sf-r-panel, 12px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface, #ffffff);
}
.sf-commission-subbar {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;
}
.sf-commission-option-list {
  display: grid; gap: 8px; min-width: 0; max-height: none; overflow: visible;
}
.sf-commission-option {
  display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 10px 12px;
  border-radius: var(--sf-r-ctrl, 8px); border: 1px solid var(--sf-hairline, #dce8fb);
  background: var(--sf-surface, #ffffff); font-size: var(--sf-font-body, 15px);
  line-height: 1.45; color: var(--sf-ink, #101b33); cursor: pointer;
}
.sf-commission-option:hover { border-color: var(--sf-border, #b7ccf2); }
.sf-commission-option[data-checked="true"] {
  border-color: var(--sf-accent, #0b63f6); background: var(--sf-accent-soft, #e6f0ff);
}
.sf-commission-option[data-disabled="true"] { cursor: not-allowed; }
.sf-commission-option:has(input:focus-visible) {
  outline: 2px solid var(--sf-focus-ring, #0b63f6); outline-offset: 1px;
}
.sf-commission-option input[type="checkbox"] { margin-top: 3px; }
.sf-commission-option-main { display: grid; gap: 4px; min-width: 0; flex: 1 1 auto; }
.sf-commission-option-head {
  display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-width: 0;
}
.sf-commission-option-name {
  font-weight: 600; color: var(--sf-ink, #101b33); overflow-wrap: anywhere;
}
.sf-commission-option-meta {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px;
  color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px);
}
.sf-commission-candidate-cwd {
  color: var(--sf-ink-2, #4a5568); font-size: var(--sf-font-meta, 15px);
  overflow-wrap: anywhere; word-break: break-word;
}
.sf-commission-empty {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  flex-wrap: wrap; gap: 12px; padding: 20px 16px;
  border: 1px dashed var(--sf-border, #b7ccf2); border-radius: var(--sf-r-panel, 12px);
  background: var(--sf-surface, #ffffff); text-align: center;
}
.sf-commission-loading {
  display: flex; align-items: center; gap: 8px; padding: 12px 0;
  font-size: var(--sf-font-body, 15px); color: var(--sf-ink-2, #4a5568);
}

.sf-commission-receipt {
  display: grid; gap: 14px; min-width: 0; padding: 18px 20px;
  border-radius: var(--sf-r-panel, 12px); border: 1px solid var(--sf-border, #b7ccf2);
  background: var(--sf-surface, #ffffff); font-size: var(--sf-font-body, 15px);
  color: var(--sf-ink, #101b33);
}
.sf-commission-receipt[data-tone="ok"] { border-color: var(--sf-ok-border, #a8d8c5); }
.sf-commission-receipt[data-tone="warn"] { border-color: var(--sf-warn-border, #e8c88a); }
.sf-commission-receipt[data-tone="danger"] { border-color: var(--sf-danger-border, #efb1ab); }
.sf-commission-receipt-hero { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.sf-commission-receipt-badge {
  display: inline-flex; align-items: center; justify-content: center; flex: none;
  width: 36px; height: 36px; border-radius: var(--sf-r-ctrl, 8px);
  background: var(--sf-surface-well, #f5f8ff); color: var(--sf-ink-2, #4a5568);
}
.sf-commission-receipt[data-tone="ok"] .sf-commission-receipt-badge {
  background: var(--sf-ok-soft, #e9f6f0); color: var(--sf-ok, #157347);
}
.sf-commission-receipt[data-tone="warn"] .sf-commission-receipt-badge {
  background: var(--sf-warn-soft, #fff4df); color: var(--sf-warn, #8a5a00);
}
.sf-commission-receipt[data-tone="danger"] .sf-commission-receipt-badge {
  background: var(--sf-danger-soft, #fdecea); color: var(--sf-danger, #b42318);
}
.sf-commission-receipt-headtext { display: grid; gap: 4px; min-width: 0; }
.sf-commission-receipt-title {
  margin: 0; font-size: var(--sf-font-title, 18px); line-height: 1.4;
  font-weight: 600; color: var(--sf-ink, #101b33); overflow-wrap: anywhere;
}
.sf-commission-receipt-summary {
  margin: 0; font-size: var(--sf-font-body, 15px); line-height: 1.55;
  color: var(--sf-ink, #101b33); overflow-wrap: anywhere;
}
.sf-commission-receipt-id {
  margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5;
  color: var(--sf-ink-2, #4a5568); overflow-wrap: anywhere;
}
.sf-commission-receipt-lines { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.sf-commission-receipt-line {
  display: grid; gap: 4px; padding: 10px 12px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-hairline, #dce8fb); border-left-width: 3px;
  background: var(--sf-surface, #ffffff); font-size: var(--sf-font-meta, 15px); line-height: 1.5;
}
.sf-commission-receipt-line[data-status="running"] { border-left-color: var(--sf-ok, #157347); }
.sf-commission-receipt-line[data-status="queued_unconfirmed"] { border-left-color: var(--sf-warn, #8a5a00); }
.sf-commission-receipt-line[data-status="failed"] { border-left-color: var(--sf-danger, #b42318); }
.sf-commission-receipt-line[data-status="unknown"] { border-left-color: var(--sf-ink-2, #4a5568); border-left-style: dashed; }
.sf-commission-receipt-line-head {
  display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 4px 10px;
}
.sf-commission-receipt-label { font-weight: 600; color: var(--sf-ink, #101b33); overflow-wrap: anywhere; }
.sf-commission-receipt-status {
  display: inline-flex; align-items: center; min-height: 26px; padding: 1px 8px;
  border-radius: var(--sf-r-micro, 4px); font-weight: 600;
  font-size: var(--sf-font-meta, 15px); line-height: 1.3;
}
.sf-commission-receipt-line[data-status="running"] .sf-commission-receipt-status {
  background: var(--sf-ok-soft, #e9f6f0); color: var(--sf-ok, #157347);
}
.sf-commission-receipt-line[data-status="queued_unconfirmed"] .sf-commission-receipt-status {
  background: var(--sf-warn-soft, #fff4df); color: var(--sf-warn, #8a5a00);
}
.sf-commission-receipt-line[data-status="failed"] .sf-commission-receipt-status {
  background: var(--sf-danger-soft, #fdecea); color: var(--sf-danger, #b42318);
}
.sf-commission-receipt-line[data-status="unknown"] .sf-commission-receipt-status {
  background: var(--sf-surface-well, #f5f8ff); color: var(--sf-ink-2, #4a5568);
}
.sf-commission-receipt-message { color: var(--sf-ink-2, #4a5568); overflow-wrap: anywhere; }
.sf-commission-receipt-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.sf-commission-receipt-hint {
  margin: 0; font-size: var(--sf-font-meta, 15px); line-height: 1.5; color: var(--sf-ink-2, #4a5568);
}
.sf-commission-receipt-alert {
  margin: 0; padding: 10px 12px; border-radius: var(--sf-r-ctrl, 8px);
  border: 1px solid var(--sf-danger-border, #efb1ab); background: var(--sf-danger-soft, #fdecea);
  color: var(--sf-danger, #b42318); font-size: var(--sf-font-body, 15px); line-height: 1.5;
}
.sf-commission-receipt-done { display: flex; justify-content: flex-end; }

@media (max-width: 700px) {
  .sf-commission-dialog > .sf-dialog-body,
  .sf-commission-subdialog > .sf-dialog-body { padding: 14px 14px 16px; }
  .sf-commission-hero { padding: 16px; gap: 14px; }
  .sf-commission-panel { padding: 12px 14px; }
  .sf-commission-ratio-line { flex-direction: column; align-items: stretch; gap: 8px; }
  .sf-commission-ratio-row { width: 100%; }
  .sf-commission-actions .sf-commission-note { flex: 1 1 100%; }
  .sf-commission-receipt { padding: 14px 16px; }
}

@media (max-width: 480px) {
  .sf-commission-dialog > .sf-dialog-body,
  .sf-commission-subdialog > .sf-dialog-body { padding: 12px; }
  .sf-commission-hero { padding: 14px; }
  .sf-commission-panel { padding: 12px; }
  .sf-commission-ratio-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
  .sf-commission-ratio { width: 100%; padding: 6px 8px; }
  .sf-commission-capsules { display: grid; grid-template-columns: minmax(0, 1fr); }
  .sf-commission-capsule { width: 100%; }
  .sf-commission-actions .sf-ui-btn { flex: 1 1 100%; }
  .sf-commission-dialog > .sf-dialog-foot .sf-ui-btn,
  .sf-commission-subdialog > .sf-dialog-foot .sf-ui-btn { flex: 1 1 0; min-width: 0; }
  .sf-commission-receipt { padding: 14px; }
  .sf-commission-option { padding: 10px; }
}

@media (prefers-reduced-motion: reduce) {
  .sf-commission-ratio, .sf-commission-chevron { transition: none; }
}
`;
