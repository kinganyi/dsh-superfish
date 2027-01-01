/**
 * Project-intake dialog styles. Pure TS string; colors are deterministic tokens.
 * Every text rule is >= 15px. Colors use R4 tokens first, then shared theme tokens.
 */
export const PROJECT_INTAKE_CSS = `
.sf-pi-root, .sf-pi-footer {
  --sfpi-ink: var(--sfr-ink, var(--sf-ink, #16242c));
  --sfpi-muted: var(--sfr-muted, var(--sf-ink-2, #40515d));
  --sfpi-line: var(--sfr-line, var(--sf-border, #dbe4e8));
  --sfpi-field: var(--sfr-field, var(--sf-border-strong, #9aa8b0));
  --sfpi-layer: var(--sfr-layer, var(--sf-surface, #ffffff));
  --sfpi-soft: var(--sfr-soft, var(--sf-zone-soft, #edf4f4));
  --sfpi-brand: var(--sfr-brand, var(--sf-accent, #075c63));
  --sfpi-warn: var(--sfr-warn, var(--sf-warn, #8a5300));
  --sfpi-error: var(--sfr-error, var(--sf-danger, #b3261e));
  --sfpi-success: var(--sfr-success, var(--sf-ok, #0b6b53));
}
.sf-pi-root {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
  color: var(--sfpi-ink);
  font-size: 15px;
  line-height: 22px;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif));
}
.sf-pi-root *, .sf-pi-root *::before, .sf-pi-root *::after { box-sizing: border-box; }
.sf-pi-root h3 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 650; color: var(--sfpi-ink); }
.sf-pi-root p { margin: 0; font-size: 15px; line-height: 23px; }
.sf-pi-root ul { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; font-size: 15px; line-height: 23px; }
.sf-pi-lead { color: var(--sfpi-muted); }
.sf-pi-muted { color: var(--sfpi-muted); }
.sf-pi-note { color: var(--sfpi-muted); }
.sf-pi-picker-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; min-width: 0; }
.sf-pi-selected-box {
  display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px;
  border: 1px solid var(--sfpi-brand); border-radius: 10px; background: var(--sfpi-soft);
}
.sf-pi-selected-head { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
.sf-pi-directory-title { font-size: 16px; line-height: 24px; font-weight: 650; color: var(--sfpi-ink); overflow-wrap: anywhere; }
.sf-pi-details { border-top: 1px solid var(--sfpi-line); padding-top: 8px; font-size: 15px; line-height: 22px; }
.sf-pi-details summary { cursor: pointer; font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfpi-ink); }
.sf-pi-divider-label { display: flex; align-items: center; gap: 10px; color: var(--sfpi-muted); font-size: 15px; line-height: 22px; }
.sf-pi-loading-block { padding: 8px 0; }
.sf-pi-root .sf-select-trigger { font-size: 15px; line-height: 22px; }
.sf-pi-section {
  display: flex; flex-direction: column; gap: 12px; min-width: 0; padding: 16px;
  border: 1px solid var(--sfpi-line); border-radius: 12px; background: var(--sfpi-layer);
}
.sf-pi-section-soft { background: var(--sfpi-soft); }
.sf-pi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; min-width: 0; }
.sf-pi-choice-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.sf-pi-session-list { margin: 8px 0 0; padding-left: 20px; display: flex; flex-direction: column; gap: 4px; }
.sf-pi-choice {
  display: flex; align-items: flex-start; gap: 10px; min-width: 0; padding: 10px 12px;
  border: 1px solid var(--sfpi-line); border-radius: 10px; background: var(--sfpi-layer); cursor: pointer;
}
.sf-pi-choice[data-checked="true"] { border-color: var(--sfpi-brand); background: var(--sfpi-soft); }
.sf-pi-choice[data-disabled="true"] { cursor: default; }
.sf-pi-choice input[type="checkbox"] { flex: none; width: 18px; height: 18px; margin: 2px 0 0; accent-color: var(--sfpi-brand); }
.sf-pi-choice-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sf-pi-choice-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfpi-ink); overflow-wrap: anywhere; }
.sf-pi-choice-meta { font-size: 15px; line-height: 22px; color: var(--sfpi-muted); overflow-wrap: anywhere; }
.sf-pi-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sf-pi-field label, .sf-pi-label { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfpi-ink); }
.sf-pi-input, .sf-pi-textarea, .sf-pi-select {
  width: 100%; min-width: 0; border: 1px solid var(--sfpi-field); border-radius: 8px;
  padding: 8px 10px; background: var(--sfpi-layer); color: var(--sfpi-ink);
  font-family: inherit; font-size: 15px; line-height: 22px;
}
.sf-pi-textarea { min-height: 80px; resize: vertical; }
.sf-pi-input:focus-visible, .sf-pi-textarea:focus-visible, .sf-pi-select:focus-visible {
  outline: 2px solid var(--sfpi-brand); outline-offset: 1px; border-color: var(--sfpi-brand);
}
.sf-pi-session-card {
  display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 12px;
  border: 1px solid var(--sfpi-line); border-radius: 10px; background: var(--sfpi-layer);
}
.sf-pi-session-head { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; min-width: 0; }
.sf-pi-session-head .sf-pi-choice { flex: 1 1 260px; padding: 6px 8px; border-color: transparent; background: transparent; }
.sf-pi-session-head .sf-pi-choice[data-checked="true"] { background: var(--sfpi-soft); border-color: var(--sfpi-brand); }
.sf-pi-session-bot { flex: 1 1 220px; min-width: 0; }
.sf-pi-alert {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  padding: 10px 12px; border: 1px solid var(--sfpi-error); border-radius: 10px;
  background: var(--sfpi-layer); color: var(--sfpi-error); font-size: 15px; line-height: 23px;
}
.sf-pi-warn-list { color: var(--sfpi-warn); }
.sf-pi-ok { color: var(--sfpi-success); }
.sf-pi-empty {
  padding: 18px 12px; border: 1px dashed var(--sfpi-field); border-radius: 10px;
  color: var(--sfpi-muted); font-size: 15px; line-height: 23px; text-align: center;
}
.sf-pi-badge {
  display: inline-flex; align-items: center; min-height: 26px; padding: 2px 10px; border-radius: 999px;
  border: 1px solid var(--sfpi-line); background: var(--sfpi-soft); color: var(--sfpi-ink);
  font-size: 15px; line-height: 20px; font-weight: 600; white-space: nowrap;
}
.sf-pi-metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; min-width: 0; }
.sf-pi-metric {
  display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 10px 12px;
  border: 1px solid var(--sfpi-line); border-radius: 10px; background: var(--sfpi-layer);
}
.sf-pi-metric-value { font-size: 18px; line-height: 26px; font-weight: 650; color: var(--sfpi-ink); overflow-wrap: anywhere; }
.sf-pi-metric-label { font-size: 15px; line-height: 22px; color: var(--sfpi-muted); }
.sf-pi-row {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
  min-width: 0; padding: 10px 12px; border: 1px solid var(--sfpi-line); border-radius: 10px; background: var(--sfpi-layer);
}
.sf-pi-row-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 220px; }
.sf-pi-row-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sfpi-ink); overflow-wrap: anywhere; }
.sf-pi-row-meta { font-size: 15px; line-height: 22px; color: var(--sfpi-muted); overflow-wrap: anywhere; }
.sf-pi-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 10px; width: 100%; }
.sf-pi-footer .sf-pi-footer-left { margin-right: auto; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.sf-pi-loading { padding: 20px 8px; text-align: center; color: var(--sfpi-muted); font-size: 15px; }
.sf-pi-hint { color: var(--sfpi-muted); font-size: 15px; line-height: 23px; }
`;
