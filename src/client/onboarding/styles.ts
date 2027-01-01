/**
 * Styles for Sample 3B onboarding wizard and cold-start B ingest progress card.
 * Pure TS strings (no `.css` files, no `color-mix`).
 * Buttons & inputs consume the shared `controls.ts` `.sf-btn*` / `.sf-input` base;
 * only onboarding-specific card, bubble, badge and hint styles live here.
 */

export const ONBOARDING_CSS = `
.sf-ob-root {
  box-sizing: border-box;
  width: 100%;
  max-width: 1160px;
  margin: 0 auto;
  padding: 24px;
  display: flex;
  flex-direction: column;
  gap: 24px;
  color: var(--sf-ink, #17262f);
  background: transparent;
  font-size: 15px;
  line-height: 22px;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif));
}
.sf-ob-root *, .sf-ob-root *::before, .sf-ob-root *::after { box-sizing: border-box; }
.sf-ob-root :is(button, input, textarea, select), .sf-ingest-card :is(button, input, textarea, select) {
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
}
.sf-ob-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.sf-ob-step-pill {
  padding: 4px 12px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  background: var(--sf-surface-well, #eef3f5);
  color: var(--sf-ink-2, #40515d, var(--dsw-alias-label-secondary));
  border: 1px solid transparent;
}
.sf-ob-step-pill[data-active="true"] {
  background: var(--sf-zone-soft, var(--sf-surface-subtle, #f8fafa));
  color: var(--sf-ink, #16242c);
  border-color: var(--sf-btn-primary-bg, var(--sf-accent, #075c63));
  font-weight: 600;
}
.sf-ob-card {
  background: var(--sf-surface, #ffffff);
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 12px;
  padding: 24px;
  box-shadow: var(--sf-shadow-sm, 0 1px 3px rgba(16, 24, 40, 0.05));
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.sf-ob-title {
  margin: 0;
  font-size: 24px;
  font-weight: 600;
  line-height: 32px;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  color: var(--sf-ink, #17262f);
}
.sf-ob-subtitle {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 26px;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif));
  color: var(--sf-ink, #17262f);
}
.sf-ob-lead-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-ob-lead-item {
  display: flex;
  gap: 12px;
  align-items: flex-start;
  font-size: 15px;
  line-height: 24px;
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-ob-num {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--sf-zone-soft, var(--sf-surface-well, #eef3f5));
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  font-weight: 600;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-top: 0;
}
.sf-ob-scope-box {
  padding: 16px;
  border-radius: 8px;
  background: var(--sf-surface-subtle, #f6f9fa);
  border: 1px solid var(--sf-hairline, #e8eef1);
  font-size: 15px;
  line-height: 24px;
}
.sf-ob-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.sf-ob-root .sf-input:is(:focus, :focus-visible),
.sf-ingest-card .sf-input:is(:focus, :focus-visible),
.sf-dialog-panel .sf-input:is(:focus, :focus-visible) {
  outline: none;
  outline-offset: 0;
  border-color: var(--sf-btn-primary-bg, #075c63);
  box-shadow: 0 0 0 2px var(--sf-focus-halo, rgba(7, 92, 99, 0.18));
}
.sf-muted {
  color: var(--sf-ink-2, #3d4f5b, var(--dsw-alias-label-secondary));
  font-size: 15px;
  line-height: 22px;
}
.sf-badge {
  display: inline-flex;
  align-items: center;
  min-height: 28px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  background: var(--sf-surface-well, #eef3f5);
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-badge-accent {
  background: var(--sf-zone-soft, var(--sf-surface-well, #eef3f5));
  color: var(--sf-ink, #16242c);
  font-weight: 600;
}
.sf-filter-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 16px;
  border-radius: 8px;
  background: var(--sf-ok-soft, #e3f7ef);
  border: 1px solid var(--sf-ok-border, #b2e5d2);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 22px;
}
.sf-bubble-canvas {
  position: relative;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 20px;
  min-height: 220px;
  padding: 24px;
  border-radius: 12px;
  background: var(--sf-surface-subtle, #f4f8fa);
  border: 1px dashed var(--sf-border, #cfdde4);
}
.sf-bubble-item {
  border-radius: 999px;
  border: 1px solid var(--sf-border-strong, #b9c9d1);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  padding: 16px 20px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-shadow: var(--sf-shadow-sm, 0 4px 12px rgba(15, 30, 50, 0.08));
  transform-origin: center center;
  transition: transform 0.4s ease, box-shadow 0.3s ease, border-color 0.2s ease;
  animation: sf-ob-bubble-in 0.4s ease;
}
.sf-bubble-item:hover { box-shadow: var(--sf-shadow-md, 0 8px 20px rgba(15, 30, 50, 0.12)); }
.sf-bubble-item[aria-pressed="true"] {
  border-color: var(--sf-btn-primary-bg, var(--sf-accent, #075c63));
  border-width: 2px;
  background: var(--sf-zone-soft, var(--sf-surface-subtle, #f8fafa));
}
.sf-bubble-label { font-size: 15px; font-weight: 600; line-height: 22px; }
.sf-bubble-meta { font-size: 15px; line-height: 22px; color: var(--sf-ink-2, #40515d); }
@keyframes sf-ob-bubble-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.sf-bubble-detail {
  padding: 16px;
  border-radius: 8px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: var(--sf-surface, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-bubble-detail ul { margin: 0; padding-left: 20px; font-size: 15px; line-height: 24px; }
.sf-budget-bar {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 8px;
  border: 1px solid var(--sf-warn-border, #f9d593);
  background: var(--sf-warn-soft, #fff3df);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 22px;
}
.sf-draft-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 16px;
}
.sf-draft-card {
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 12px;
  padding: 16px;
  background: var(--sf-surface, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-draft-card[data-selected="false"] { opacity: 0.6; }
.sf-draft-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.sf-draft-name-btn {
  border: 0;
  background: transparent;
  padding: 4px 0;
  font-size: 16px;
  font-weight: 600;
  line-height: 24px;
  font-family: inherit;
  color: var(--sf-ink, #17262f);
  text-align: left;
  cursor: text;
  border-bottom: 1px dashed var(--sf-border-strong, #b9c9d1);
}
.sf-draft-name-btn:hover { color: var(--sf-btn-primary-bg, var(--sf-accent, #075c63)); }
.sf-overlap-banner {
  padding: 12px;
  border-radius: 8px;
  background: var(--sf-warn-soft, #fff3df);
  border: 1px solid var(--sf-warn-border, #f9d593);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 22px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-draft-section { display: flex; flex-direction: column; gap: 8px; }
.sf-draft-section-title { font-size: 15px; font-weight: 500; line-height: 22px; color: var(--sf-ink-2, #3d4f5b); }
.sf-draft-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink, #17262f);
}
.sf-ob-commit-bar {
  position: sticky;
  bottom: 0;
  z-index: 5;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 16px 24px;
  border-radius: 12px;
  border: 1px solid var(--sf-border-strong, #c3d0d6);
  background: var(--sf-surface, #ffffff);
  box-shadow: var(--sf-shadow-md, 0 8px 24px rgba(15, 30, 50, 0.12));
}
.sf-ob-created-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-ob-created-link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 8px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: var(--sf-surface-subtle, #f7fafb);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  text-align: left;
}
.sf-ob-created-link:hover { border-color: var(--sf-btn-primary-bg, var(--sf-accent, #075c63)); }
.sf-ob-report {
  padding: 16px;
  border-radius: 8px;
  border: 1px solid var(--sf-ok-border, #b2e5d2);
  background: var(--sf-ok-soft, #e3f7ef);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 24px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

/* Ingest card */
.sf-ingest-card {
  box-sizing: border-box;
  width: 100%;
  max-width: 760px;
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 12px;
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  font-size: 15px;
  line-height: 22px;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-family: var(--sf-font-sans, var(--dsw-font-family, system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif));
}
.sf-ingest-card *, .sf-ingest-card *::before, .sf-ingest-card *::after { box-sizing: border-box; }
.sf-ingest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sf-ingest-title { font-size: 16px; line-height: 24px; font-weight: 600; }
.sf-ingest-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-progress-track {
  width: 100%;
  height: 8px;
  border-radius: 999px;
  background: var(--sf-surface-well, #e9f0f3);
  overflow: hidden;
}
.sf-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--sf-btn-primary-bg, var(--sf-accent, #075c63));
  transition: width 0.3s ease;
}
.sf-ingest-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.sf-file-detail-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 220px;
  overflow-y: auto;
  padding: 12px;
  border-radius: 8px;
  background: var(--sf-surface-subtle, #f6f9fa);
  border: 1px solid var(--sf-hairline, #e8eef1);
}
.sf-file-detail-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 15px;
  line-height: 22px;
}
.sf-privacy-panel {
  padding: 12px;
  border-radius: 8px;
  background: var(--sf-ok-soft, #e3f7ef);
  border: 1px solid var(--sf-ok-border, #b2e5d2);
  color: var(--sf-ink, #16242c);
  font-size: 15px;
  line-height: 24px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sf-preview-cols {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}
.sf-preview-col {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
}
.sf-preview-item {
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 8px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 15px;
  line-height: 22px;
}
@media (max-width: 720px) {
  .sf-preview-cols { grid-template-columns: 1fr; }
}
`;
