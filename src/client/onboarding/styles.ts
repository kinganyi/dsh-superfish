/**
 * Styles for Sample 3B onboarding wizard and cold-start B ingest progress card.
 * Pure TS strings (no `.css` files, no `color-mix`).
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
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif);
}
.sf-ob-root *, .sf-ob-root *::before, .sf-ob-root *::after { box-sizing: border-box; }
.sf-ob-steps {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.sf-ob-step-pill {
  padding: 6px 12px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 500;
  background: var(--sf-surface-well, #eef3f5);
  color: var(--sf-ink-3, #5c6d78);
  border: 1px solid transparent;
}
.sf-ob-step-pill[data-active="true"] {
  background: var(--sf-accent-soft, #e4f3f3);
  color: var(--sf-accent, #0b5d61);
  border-color: var(--sf-accent, #0f6f74);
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
  font-weight: 700;
  line-height: 1.4;
  color: var(--sf-ink, #17262f);
}
.sf-ob-subtitle {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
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
  line-height: 1.7;
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-ob-num {
  flex: none;
  width: 24px;
  height: 24px;
  border-radius: 999px;
  background: var(--sf-accent-soft, #e4f3f3);
  color: var(--sf-accent, #0b5d61);
  font-size: 15px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-top: 2px;
}
.sf-ob-scope-box {
  padding: 16px;
  border-radius: 10px;
  background: var(--sf-surface-subtle, #f6f9fa);
  border: 1px solid var(--sf-hairline, #e8eef1);
  font-size: 15px;
  line-height: 1.7;
}
.sf-ob-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.sf-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 36px;
  padding: 8px 16px;
  border-radius: 8px;
  border: 1px solid var(--sf-border-strong, #c3d0d6);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  font-size: 15px;
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
}
.sf-btn:hover:not(:disabled) { background: var(--sf-surface-hover, #eef4f7); }
.sf-btn:disabled { opacity: 0.55; cursor: not-allowed; }
.sf-btn-primary {
  background: var(--sf-accent, #0f6f74);
  border-color: var(--sf-accent, #0f6f74);
  color: #ffffff;
  font-weight: 600;
}
.sf-btn-primary:hover:not(:disabled) { background: var(--sf-accent, #0b5d61); filter: brightness(1.06); }
.sf-btn-lg { min-height: 44px; padding: 10px 20px; font-size: 15px; }
.sf-btn-sm { min-height: 30px; padding: 4px 10px; font-size: 15px; }
.sf-btn-ghost { border-color: transparent; background: transparent; color: var(--sf-ink-2, #3d4f5b); }
.sf-btn-danger-outline { border-color: #e2a19b; color: #a63228; background: var(--sf-surface, #ffffff); }
.sf-muted { color: var(--sf-ink-3, #5c6d78); font-size: 15px; line-height: 1.6; }
.sf-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 15px;
  background: var(--sf-surface-well, #eef3f5);
  color: var(--sf-ink-2, #3d4f5b);
}
.sf-badge-accent { background: var(--sf-accent-soft, #e4f3f3); color: var(--sf-accent, #0b5d61); font-weight: 600; }
.sf-filter-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 10px;
  background: #edf8f3;
  border: 1px solid #b4e2cd;
  color: #145c45;
  font-size: 15px;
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
  background: radial-gradient(circle at 20% 30%, rgba(31, 111, 235, 0.06), transparent 60%), var(--sf-surface-subtle, #f4f8fa);
  border: 1px dashed var(--sf-border, #cfdde4);
}
.sf-bubble-item {
  border-radius: 999px;
  border: 1px solid rgba(31, 111, 235, 0.32);
  background: linear-gradient(145deg, #e7f3ff 0%, #d4e9ff 100%);
  color: #12365e;
  padding: 20px 24px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  box-shadow: 0 8px 20px rgba(25, 90, 160, 0.12);
  transform-origin: center center;
  transition: transform 0.4s ease, box-shadow 0.3s ease, border-color 0.2s ease;
  animation: sf-ob-bubble-in 0.4s ease;
}
.sf-bubble-item:hover { box-shadow: 0 10px 24px rgba(25, 90, 160, 0.2); }
.sf-bubble-item[aria-pressed="true"] {
  border-color: #1b62c9;
  border-width: 2px;
  background: linear-gradient(145deg, #d5e9ff 0%, #bfe0ff 100%);
}
.sf-bubble-label { font-size: 15px; font-weight: 600; }
.sf-bubble-meta { font-size: 15px; color: #2b4f7a; }
@keyframes sf-ob-bubble-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.sf-bubble-detail {
  padding: 16px;
  border-radius: 10px;
  border: 1px solid var(--sf-accent-border, #c5e2e2);
  background: var(--sf-surface, #ffffff);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-bubble-detail ul { margin: 0; padding-left: 20px; font-size: 15px; line-height: 1.7; }
.sf-budget-bar {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 10px;
  border: 1px solid #f0d39a;
  background: #fff8eb;
  color: #5e3d00;
  font-size: 15px;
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
  padding: 2px 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--sf-ink, #17262f);
  text-align: left;
  cursor: text;
  border-bottom: 1px dashed var(--sf-border-strong, #b9c9d1);
}
.sf-draft-name-btn:hover { color: var(--sf-accent, #0f6f74); }
.sf-overlap-banner {
  padding: 10px 12px;
  border-radius: 8px;
  background: #fff6e6;
  border: 1px solid #f1d59e;
  color: #6b4700;
  font-size: 15px;
  line-height: 1.5;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sf-draft-section { display: flex; flex-direction: column; gap: 6px; }
.sf-draft-section-title { font-size: 15px; font-weight: 600; color: var(--sf-ink-3, #5c6d78); }
.sf-draft-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 15px;
  color: var(--sf-ink, #17262f);
}
.sf-input {
  width: 100%;
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--sf-border-strong, #c3d0d6);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17262f);
  font-size: 15px;
  font-family: inherit;
  line-height: 1.4;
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
  box-shadow: 0 10px 24px rgba(15, 30, 50, 0.12);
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
  border-radius: 10px;
  border: 1px solid var(--sf-border, #dbe4e8);
  background: var(--sf-surface-subtle, #f7fafb);
  color: var(--sf-accent, #0b5d61);
  font-size: 15px;
  font-weight: 600;
  text-decoration: none;
  cursor: pointer;
  text-align: left;
}
.sf-ob-report {
  padding: 16px;
  border-radius: 10px;
  border: 1px solid #b4e2cd;
  background: #f0faf5;
  color: #145c45;
  font-size: 15px;
  line-height: 1.6;
  display: flex;
  flex-direction: column;
  gap: 6px;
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
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif);
}
.sf-ingest-card *, .sf-ingest-card *::before, .sf-ingest-card *::after { box-sizing: border-box; }
.sf-ingest-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.sf-ingest-title { font-size: 15px; font-weight: 600; }
.sf-ingest-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 15px;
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
  background: var(--sf-accent, #0f6f74);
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
  gap: 6px;
  max-height: 220px;
  overflow-y: auto;
  padding: 10px;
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
}
.sf-privacy-panel {
  padding: 12px;
  border-radius: 8px;
  background: #f2f8f5;
  border: 1px solid #c6e6d6;
  color: #175340;
  font-size: 15px;
  line-height: 1.7;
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
  gap: 10px;
  min-width: 0;
}
.sf-preview-item {
  border: 1px solid var(--sf-border, #dbe4e8);
  border-radius: 10px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 15px;
  line-height: 1.5;
}
@media (max-width: 720px) {
  .sf-preview-cols { grid-template-columns: 1fr; }
}
`;
