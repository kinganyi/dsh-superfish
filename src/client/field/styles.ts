/**
 * Scoped stylesheet for 「现场」 (`src/client/field/styles.ts`).
 *
 * Rules live under `.sf-field-` classes only (zero unscoped universal / bare tag
 * selectors, zero CSS colour-mixing functions). Readable type is >= 15px everywhere;
 * motion only touches transform / opacity and is fully disabled under reduced motion.
 */
export const FIELD_CSS = `
.sf-field-root {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  box-sizing: border-box;
  background: var(--fld-bg);
  color: var(--fld-ink);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
  font-size: 15px;
  line-height: 22px;
}
.sf-field-root *,
.sf-field-root *::before,
.sf-field-root *::after {
  box-sizing: border-box;
}
.sf-field-root button {
  -webkit-tap-highlight-color: transparent;
  font-family: inherit;
}
.sf-field-root button:focus-visible,
.sf-field-root input:focus-visible,
.sf-field-root textarea:focus-visible,
.sf-field-root a:focus-visible {
  outline: 2px solid var(--fld-focus);
  outline-offset: 2px;
}
.sf-field-root p {
  margin: 0;
}
.sf-field-root h1,
.sf-field-root h2,
.sf-field-root h3 {
  margin: 0;
  font-weight: 700;
}

/* Stronger specificity so field primary buttons stay solid bright blue (never outline-like). */
.sf-field-root .sf-ui-btn-primary {
  background: var(--fld-primary);
  border-color: var(--fld-primary);
  color: var(--fld-primary-fg);
  font-weight: 600;
}
.sf-field-root .sf-ui-btn-primary:hover:not(:disabled) {
  background: var(--fld-primary-hover);
  border-color: var(--fld-primary-hover);
  color: var(--fld-primary-fg);
}
.sf-field-root .sf-ui-btn:disabled {
  opacity: 0.56;
  cursor: not-allowed;
}

@keyframes sf-field-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@keyframes sf-field-rise {
  from { opacity: 0; transform: translateY(6px); }
  to { opacity: 1; transform: translateY(0); }
}
@keyframes sf-field-breathe {
  0%, 100% { opacity: 0.55; transform: scale(1); }
  50% { opacity: 1; transform: scale(1.25); }
}

/* ── Ambient backdrop ─────────────────────────────────────────────────── */
.sf-field-ambient {
  position: absolute;
  inset: 0;
  pointer-events: none;
  overflow: hidden;
  z-index: 0;
}
.sf-field-ambient-img {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center 42%;
  opacity: 0.16;
  border-radius: 0;
  -webkit-mask-image: radial-gradient(ellipse 32% 28% at 66% 30%, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.55) 45%, rgba(0, 0, 0, 0.15) 78%, transparent 100%);
  mask-image: radial-gradient(ellipse 32% 28% at 66% 30%, rgba(0, 0, 0, 0.95) 0%, rgba(0, 0, 0, 0.55) 45%, rgba(0, 0, 0, 0.15) 78%, transparent 100%);
  mask-repeat: no-repeat;
  -webkit-mask-repeat: no-repeat;
}
.sf-field-ambient-veil {
  position: absolute;
  inset: 0;
  background: linear-gradient(180deg, rgba(243, 247, 255, 0.25) 0%, rgba(243, 247, 255, 0.86) 62%, var(--fld-bg) 100%);
}
.sf-field-root[data-theme="dark"] .sf-field-ambient-img { opacity: 0.12; }
.sf-field-root[data-theme="dark"] .sf-field-ambient-veil {
  background: linear-gradient(180deg, rgba(11, 19, 38, 0.30) 0%, rgba(11, 19, 38, 0.86) 62%, var(--fld-bg) 100%);
}
.sf-field-shell {
  position: relative;
  z-index: 1;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
}

/* ── Header / context bar ─────────────────────────────────────────────── */
.sf-field-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 14px 24px 8px;
}
.sf-field-head-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1 1 320px;
}
.sf-field-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}
.sf-field-title {
  display: flex;
  align-items: center;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  font-size: 24px;
  line-height: 32px;
  letter-spacing: -0.01em;
  color: var(--fld-ink);
}
/* ── Title switcher (space dropdown inside the top-left title) ─────────── */
/* Width budget uses viewport/px caps inside the shrink-to-fit chain (never a cyclic
   percentage max-width on inline-flex inside block h1); outer row keeps max-width:100%. */
.sf-field-title-switcher { display: inline-flex; flex: 0 1 auto; min-width: 0; max-width: 100%; vertical-align: middle; }
.sf-field-title-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: auto;
  min-width: 0;
  max-width: min(56vw, 640px);
  flex: 0 1 auto;
  min-height: 42px;
  padding: 4px 10px 4px 6px;
  margin-left: -6px;
  border-radius: 12px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fld-ink);
  font-size: 24px;
  line-height: 32px;
  font-weight: 700;
  letter-spacing: -0.01em;
  cursor: pointer;
}
.sf-field-title-btn:hover,
.sf-field-title-btn[aria-expanded="true"] {
  background: var(--fld-blue-soft);
  border-color: var(--fld-blue-line);
}
.sf-field-title-text { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sf-field-title-btn svg { flex: none; color: var(--fld-ink-2); }
.sf-field-space-menu {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 16px;
  background: var(--fld-paper);
  color: var(--fld-ink);
  border: 1px solid var(--fld-hairline);
  box-shadow: 0 16px 40px rgba(16, 27, 51, 0.2);
  font-family: var(--sf-font-sans, -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif);
  font-size: 15px;
  line-height: 22px;
  overflow: hidden;
}
.sf-field-space-menu * { box-sizing: border-box; }
.sf-field-space-menu button:focus-visible,
.sf-field-space-menu input:focus-visible { outline: 2px solid var(--fld-focus); outline-offset: 2px; }
.sf-field-space-search {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
  color: var(--fld-ink-3);
}
.sf-field-space-search .sf-ui-input {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 36px;
  border-radius: 10px;
  border: 1px solid var(--fld-line);
  background: var(--fld-paper);
  color: var(--fld-ink);
  font-size: 15px;
  padding: 6px 10px;
}
.sf-field-space-segments { display: flex; align-items: center; gap: 6px; flex: none; }
.sf-field-space-segment {
  appearance: none;
  flex: 1 1 0;
  min-height: 34px;
  padding: 4px 10px;
  border-radius: 9px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper-warm);
  color: var(--fld-ink-2);
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
}
.sf-field-space-segment[data-active="true"] {
  border-color: var(--fld-blue);
  background: var(--fld-blue-soft);
  color: var(--fld-ink);
}
.sf-field-space-list {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
}
.sf-field-space-empty { padding: 12px 6px; color: var(--fld-ink-3); font-size: 15px; }
.sf-field-space-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid transparent;
}
.sf-field-space-row:hover { background: var(--fld-paper-warm); }
.sf-field-space-row[data-current="true"] { border-color: var(--fld-blue-line); background: var(--fld-blue-soft); }
.sf-field-space-pick {
  appearance: none;
  flex: 1 1 160px;
  min-width: 0;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 4px 6px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--fld-ink);
  font-size: 15px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;
}
.sf-field-space-pick:hover { background: var(--fld-subtle); }
.sf-field-space-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sf-field-space-count {
  flex: none;
  min-width: 22px;
  height: 22px;
  padding: 0 6px;
  border-radius: 999px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fld-gold-soft);
  border: 1px solid var(--fld-gold-line);
  color: var(--fld-gold);
  font-size: 15px;
  line-height: 18px;
  font-weight: 700;
}
.sf-field-space-current {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 600;
}
.sf-field-space-row-actions { display: inline-flex; align-items: center; gap: 4px; flex: none; margin-left: auto; }
.sf-field-space-iconbtn,
.sf-field-space-rowbtn {
  appearance: none;
  min-height: 32px;
  padding: 4px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fld-ink-2);
  font-size: 15px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
.sf-field-space-iconbtn:hover,
.sf-field-space-rowbtn:hover { background: var(--fld-subtle); color: var(--fld-ink); }
.sf-field-space-edit { display: flex; flex: 1 1 100%; flex-wrap: wrap; align-items: center; gap: 6px; }
.sf-field-space-edit .sf-ui-input {
  flex: 1 1 180px;
  min-width: 0;
  min-height: 34px;
  border-radius: 9px;
  border: 1px solid var(--fld-line);
  background: var(--fld-paper);
  color: var(--fld-ink);
  font-size: 15px;
  padding: 5px 9px;
}
.sf-field-space-error { flex: 1 1 100%; color: var(--fld-on-danger); font-size: 15px; line-height: 21px; }
.sf-field-space-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 10px;
  border-top: 1px solid var(--fld-hairline);
}
.sf-field-space-manage {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 600;
  min-height: 34px;
  padding: 4px 6px;
  border-radius: 8px;
  cursor: pointer;
}
.sf-field-space-manage:hover { background: var(--fld-blue-soft); }
.sf-field-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 15px;
  line-height: 20px;
  font-weight: 600;
  background: var(--fld-blue-soft);
  color: var(--fld-blue);
  border: 1px solid var(--fld-blue-line);
  white-space: nowrap;
}
.sf-field-badge[data-tone="emerald"] {
  background: var(--fld-emerald-soft);
  color: var(--fld-emerald);
  border-color: var(--sf-ok-border);
}
.sf-field-badge[data-tone="gold"] {
  background: var(--fld-gold-soft);
  color: var(--fld-gold);
  border-color: var(--fld-gold-line);
}
.sf-field-badge[data-tone="coral"] {
  background: var(--fld-coral-soft);
  color: var(--fld-on-danger);
  border-color: var(--sf-danger-border);
}
.sf-field-badge[data-tone="violet"] {
  background: var(--fld-violet-soft);
  color: var(--fld-violet);
  border-color: rgba(91, 52, 214, 0.35);
}
.sf-field-badge[data-tone="plain"] {
  background: var(--fld-subtle);
  color: var(--fld-ink-2);
  border-color: var(--fld-hairline);
}
.sf-field-goal-line {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: 15px;
  color: var(--fld-ink-2);
}
.sf-field-goal-inline {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}
.sf-field-ghostbtn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 600;
  padding: 4px 8px;
  min-height: 30px;
  border-radius: 8px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.sf-field-ghostbtn:hover { background: var(--fld-blue-soft); }
.sf-field-ghostbtn:disabled { opacity: 0.52; cursor: not-allowed; }
.sf-field-head-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex: none;
}
.sf-field-linkbtn {
  appearance: none;
  background: transparent;
  border: 1px solid transparent;
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 600;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
}
.sf-field-linkbtn:hover { background: var(--fld-blue-soft); }
.sf-field-goal-dialog-text {
  font-size: 15px;
  line-height: 24px;
  color: var(--sf-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

/* ── Space chips + lens tabs ──────────────────────────────────────────── */
.sf-field-lensbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  flex-wrap: wrap;
  padding: 0 24px 10px;
}
.sf-field-spaces {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.sf-field-kicker {
  font-size: 15px;
  font-weight: 600;
  color: var(--fld-ink-3);
  margin-right: 2px;
}
.sf-field-space-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  max-width: 220px;
  padding: 4px 12px 4px 9px;
  border-radius: 999px;
  border: 1px solid var(--fld-line);
  background: var(--fld-paper);
  color: var(--fld-ink-2);
  font-size: 15px;
  line-height: 20px;
  cursor: pointer;
  transition: background-color 160ms ease-out, border-color 160ms ease-out, box-shadow 160ms ease-out, transform 160ms ease-out;
}
.sf-field-space-chip:hover { border-color: var(--fld-blue-line); transform: translateY(-1px); }
.sf-field-space-chip[data-active="true"] {
  border-color: var(--fld-blue);
  background: var(--fld-blue-soft);
  color: var(--fld-ink);
  font-weight: 600;
  box-shadow: 0 3px 10px rgba(11, 99, 246, 0.14);
}
.sf-field-space-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  flex: none;
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.65);
}
.sf-field-space-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 132px;
}
.sf-field-space-count {
  font-size: 15px;
  font-weight: 700;
  color: var(--fld-gold);
  flex: none;
}
.sf-field-space-more,
.sf-field-space-add {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 34px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px dashed var(--fld-line);
  background: transparent;
  color: var(--fld-ink-2);
  font-size: 15px;
  cursor: pointer;
  white-space: nowrap;
}
.sf-field-space-more:hover,
.sf-field-space-add:hover { background: var(--fld-subtle); color: var(--fld-ink); }
.sf-field-space-add { border-style: solid; color: var(--fld-blue); border-color: var(--fld-blue-line); background: var(--fld-paper); font-weight: 600; }
.sf-field-tabs-wrap {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  flex: 0 1 auto;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: none;
  overscroll-behavior-x: contain;
}
.sf-field-tabs-wrap::-webkit-scrollbar { display: none; }
.sf-field-tabs {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0;
  padding: 4px;
  border-radius: 999px;
  background: var(--fld-subtle);
  border: 1px solid var(--fld-hairline);
  flex: none;
}
.sf-field-tab-slider {
  position: absolute;
  top: 4px;
  bottom: 4px;
  left: 4px;
  width: calc((100% - 8px) / var(--field-tab-count, 5));
  border-radius: 999px;
  background: var(--fld-paper);
  box-shadow: var(--fld-shadow-sm);
  transform: translateX(calc(var(--field-tab-index, 0) * 100%));
  transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1);
  pointer-events: none;
  z-index: 0;
}
.sf-field-tab {
  appearance: none;
  position: relative;
  z-index: 1;
  flex: 1 1 0;
  border: 0;
  background: transparent;
  color: var(--fld-ink-2);
  font-size: 15px;
  line-height: 20px;
  font-weight: 500;
  min-height: 34px;
  padding: 4px 14px;
  border-radius: 999px;
  cursor: pointer;
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: color 160ms ease-out;
}
.sf-field-tab:hover { color: var(--fld-ink); }
.sf-field-tab[data-active="true"] {
  background: transparent;
  color: var(--fld-ink);
  font-weight: 600;
  box-shadow: none;
}
.sf-field-lens-meta {
  font-size: 15px;
  line-height: 20px;
  color: var(--fld-ink-3);
  white-space: nowrap;
}

/* ── Notices / alerts ─────────────────────────────────────────────────── */
.sf-field-notice {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin: 0 24px 8px;
  padding: 8px 14px;
  border-radius: 12px;
  font-size: 15px;
  line-height: 22px;
  border: 1px solid transparent;
  animation: sf-field-rise 200ms ease-out both;
}
.sf-field-notice.is-ok {
  background: var(--fld-emerald-soft);
  color: var(--fld-emerald);
  border-color: var(--sf-ok-border);
}
.sf-field-notice.is-error {
  background: var(--fld-coral-soft);
  color: var(--fld-on-danger);
  border-color: var(--sf-danger-border);
}
.sf-field-notice-close {
  appearance: none;
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: 8px;
  flex: none;
}
.sf-field-notice-close:hover { background: rgba(16, 27, 51, 0.08); }
.sf-field-alert {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-on-danger);
  background: var(--fld-coral-soft);
  border: 1px solid var(--sf-danger-border);
  border-radius: 10px;
  padding: 8px 10px;
  overflow-wrap: anywhere;
}
.sf-field-ok {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-emerald);
  background: var(--fld-emerald-soft);
  border: 1px solid var(--sf-ok-border);
  border-radius: 10px;
  padding: 8px 10px;
  overflow-wrap: anywhere;
}
.sf-field-hint {
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-ink-3);
}
.sf-field-muted {
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-ink-3);
  margin: 0;
}

/* ── Scroll body / lens enter ─────────────────────────────────────────── */
.sf-field-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 24px 36px;
}
.sf-field-lens-enter { animation: sf-field-fade 220ms ease-out both; }
.sf-field-loading { display: flex; justify-content: center; padding: 28px 0; }
.sf-field-error-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  max-width: 640px;
  margin: 20px auto;
  padding: 16px;
  border-radius: 16px;
  background: var(--fld-coral-soft);
  border: 1px solid var(--sf-danger-border);
  color: var(--fld-on-danger);
  font-size: 15px;
  line-height: 23px;
}

/* ── Review lens ──────────────────────────────────────────────────────── */
.sf-field-review { display: flex; flex-direction: column; gap: 12px; }
.sf-field-progress {
  appearance: none;
  display: flex;
  align-items: center;
  gap: 12px;
  width: 100%;
  text-align: left;
  padding: 8px 14px;
  border-radius: 12px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper);
  color: var(--fld-ink-2);
  font-size: 15px;
  cursor: pointer;
  box-shadow: var(--fld-shadow-sm);
  flex-wrap: wrap;
}
.sf-field-progress:hover { border-color: var(--fld-blue-line); }
.sf-field-progress-kicker {
  font-size: 15px;
  font-weight: 700;
  color: var(--fld-gold);
  white-space: nowrap;
}
.sf-field-progress-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--fld-ink);
  max-width: 260px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Track base: never grows in a vertical flex (the old flex-basis:160px became a 160px tall
   blue block inside the drawer). Only the horizontal strip opts into the inline flex rule. */
.sf-field-progress-track {
  display: block;
  flex: none;
  width: 100%;
  height: 6px;
  min-width: 0;
  border-radius: 999px;
  background: var(--fld-subtle);
  overflow: hidden;
}
.sf-field-progress > .sf-field-progress-track {
  flex: 1 1 160px;
  width: auto;
  min-width: 90px;
}
.sf-field-progress-track--panel {
  display: block;
  flex: none;
  width: 100%;
  height: 6px;
  min-width: 0;
}
.sf-field-progress-main {
  font-size: 20px;
  line-height: 28px;
  font-weight: 700;
  color: var(--fld-ink);
  overflow-wrap: anywhere;
}
.sf-field-history-toggle {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 10px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper-warm);
  color: var(--fld-ink-2);
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
}
.sf-field-history-toggle:hover { border-color: var(--fld-blue-line); background: var(--fld-blue-soft); }
.sf-field-kr-history-list { display: flex; flex-direction: column; gap: 10px; }
.sf-field-progress-fill {
  display: block;
  height: 100%;
  width: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, var(--fld-primary), #5BA0FF);
  transform-origin: left center;
  transition: transform 360ms cubic-bezier(0.22, 1, 0.36, 1);
}
.sf-field-progress-pct {
  font-size: 15px;
  font-weight: 700;
  color: var(--fld-ink);
  white-space: nowrap;
}
.sf-field-progress-unstarted {
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-ink-2);
  white-space: nowrap;
  flex: none;
}
.sf-field-panel .sf-field-progress-unstarted {
  display: block;
  margin-top: 6px;
  white-space: normal;
}
.sf-field-progress-cta {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: 15px;
  font-weight: 600;
  color: var(--fld-blue);
  white-space: nowrap;
}
.sf-field-review-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.72fr) minmax(300px, 0.78fr);
  gap: 16px;
  align-items: start;
}
.sf-field-stage {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  padding: 16px;
  border-radius: 18px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow);
}
.sf-field-stage-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.sf-field-stage-title-wrap { min-width: 0; display: flex; flex-direction: column; gap: 4px; }
.sf-field-stage-title {
  font-size: 20px;
  line-height: 28px;
  font-weight: 700;
  color: var(--fld-ink);
  overflow-wrap: anywhere;
}
.sf-field-stage-sub {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  color: var(--fld-ink-3);
}
.sf-field-viewport {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: clamp(260px, 42vh, 420px);
  padding: 18px;
  border-radius: 14px;
  border: 1px solid var(--fld-mat-line);
  background: var(--fld-mat);
  overflow: hidden;
}
.sf-field-viewport[data-kind="image"],
.sf-field-viewport[data-kind="video"] { background: var(--fld-paper-warm); }
.sf-field-art-center { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 100%; min-width: 0; }
.sf-field-art-imgwrap { position: relative; display: inline-block; max-width: 100%; line-height: 0; }
.sf-field-art-img-prev {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: contain;
  z-index: 0;
  pointer-events: none;
}
.sf-field-art-img-in {
  position: relative;
  z-index: 1;
  animation: sf-field-img-in 240ms cubic-bezier(0.22, 1, 0.36, 1) both;
}
@keyframes sf-field-img-in {
  from { opacity: 0; }
  to { opacity: 1; }
}
.sf-field-art-img {
  display: block;
  max-width: 100%;
  max-height: 400px;
  border-radius: 10px;
  object-fit: contain;
  user-select: none;
  -webkit-user-drag: none;
  box-shadow: 0 10px 26px rgba(16, 27, 51, 0.18);
  cursor: crosshair;
}
.sf-field-art-video {
  display: block;
  max-width: 100%;
  max-height: 400px;
  border-radius: 10px;
  background: #0B1326;
  box-shadow: 0 10px 26px rgba(16, 27, 51, 0.22);
}
.sf-field-art-audio { width: min(420px, 100%); display: flex; flex-direction: column; align-items: center; gap: 10px; }
.sf-field-art-audio audio { width: 100%; }
.sf-field-audio-badge {
  width: 54px;
  height: 54px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fld-blue-soft);
  color: var(--fld-blue);
}
.sf-field-art-text {
  align-self: stretch;
  width: 100%;
  margin: 0;
  padding: 16px 18px;
  max-height: 400px;
  overflow-y: auto;
  border-radius: 10px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper);
  color: var(--fld-ink);
  font-family: var(--sf-font-mono, ui-monospace, "Cascadia Code", Consolas, monospace);
  font-size: 15px;
  line-height: 24px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  user-select: text;
}
.sf-field-art-card {
  display: flex;
  align-items: center;
  gap: 12px;
  max-width: 560px;
  padding: 14px 16px;
  border-radius: 14px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-blue-line);
  box-shadow: var(--fld-shadow-sm);
  text-align: left;
}
.sf-field-art-card-icon {
  width: 46px;
  height: 46px;
  flex: none;
  border-radius: 12px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fld-blue-soft);
  color: var(--fld-blue);
}
.sf-field-art-card-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sf-field-art-card-title { font-size: 16px; font-weight: 600; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-art-card-sub { font-size: 15px; color: var(--fld-ink-3); overflow-wrap: anywhere; }
.sf-field-art-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 15px;
  font-weight: 600;
  color: var(--fld-blue);
  text-decoration: none;
  white-space: nowrap;
}
.sf-field-art-link:hover { text-decoration: underline; }
.sf-field-art-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  max-width: 560px;
  padding: 8px 12px;
  border-radius: 10px;
  background: var(--fld-gold-soft);
  border: 1px solid var(--fld-gold-line);
  color: var(--fld-gold);
  font-size: 15px;
  line-height: 22px;
  text-align: left;
  overflow-wrap: anywhere;
}
.sf-field-art-paras { display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; width: 100%; text-align: left; }
.sf-field-art-para { font-size: 15px; line-height: 24px; color: var(--fld-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.sf-field-art-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 14px;
  font-size: 15px;
  color: var(--fld-ink-3);
}
.sf-field-art-meta strong { color: var(--fld-ink-2); font-weight: 600; }
.sf-field-selbox {
  position: absolute;
  border: 2px solid var(--fld-blue);
  background: rgba(11, 99, 246, 0.16);
  border-radius: 4px;
  pointer-events: none;
  box-shadow: 0 0 0 9999px rgba(16, 27, 51, 0.10);
}
.sf-field-selbox-tag {
  position: absolute;
  top: -26px;
  left: -2px;
  padding: 1px 8px;
  border-radius: 6px;
  background: var(--fld-blue);
  color: #FFFFFF;
  font-size: 15px;
  line-height: 20px;
  font-weight: 600;
  white-space: nowrap;
}
.sf-field-preview-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  width: 100%;
  font-size: 15px;
  color: var(--fld-ink-2);
}
.sf-field-filmstrip {
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-x: auto;
  padding: 2px 2px 4px;
}
.sf-field-film {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex: none;
  min-height: 44px;
  padding: 4px 10px 4px 5px;
  border-radius: 12px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper-warm);
  color: var(--fld-ink-2);
  font-size: 15px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 160ms ease-out, background-color 160ms ease-out, box-shadow 160ms ease-out;
}
.sf-field-film:hover { border-color: var(--fld-blue-line); }
.sf-field-film[data-active="true"] {
  border-color: var(--fld-blue);
  background: var(--fld-blue-soft);
  color: var(--fld-ink);
  box-shadow: var(--fld-shadow-sm);
}
.sf-field-film-mat {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 46px;
  height: 32px;
  flex: none;
  border-radius: 7px;
  overflow: hidden;
  background: var(--fld-mat);
  color: var(--fld-blue);
  border: 1px solid var(--fld-mat-line);
}
.sf-field-film-mat img { width: 100%; height: 100%; object-fit: cover; display: block; }
.sf-field-film-label { white-space: nowrap; }
.sf-field-film-kind { font-weight: 400; color: var(--fld-ink-3); font-size: 15px; }
.sf-field-annot-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 2px;
}
.sf-field-annot-input { flex: 1 1 220px; min-width: 0; }
.sf-field-annot-hint { flex: 1 1 100%; font-size: 15px; color: var(--fld-ink-3); }
.sf-field-dock {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--fld-hairline);
}
.sf-field-dock-note { font-size: 15px; color: var(--fld-ink-3); }
.sf-field-dock-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-field-dock-divider { width: 1px; height: 22px; background: var(--fld-hairline); }

/* Side panel */
.sf-field-side {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
  padding: 16px;
  border-radius: 18px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow);
}
.sf-field-side-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sf-field-side-title { font-size: 18px; line-height: 26px; font-weight: 700; }
.sf-field-side-count { font-size: 15px; color: var(--fld-ink-3); }
.sf-field-pending-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 15px;
  font-weight: 600;
  background: var(--fld-gold-soft);
  color: var(--fld-gold);
  white-space: nowrap;
}
.sf-field-pending-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: sf-field-breathe 2.6s ease-in-out infinite;
}
.sf-field-spec-card {
  padding: 8px 10px;
  border-radius: 12px;
  background: var(--fld-paper-warm);
  border: 1px solid var(--fld-hairline);
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-ink-2);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 96px;
  overflow-y: auto;
}
.sf-field-feed {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: 380px;
  overflow-y: auto;
  padding-right: 2px;
}
.sf-field-feed-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper-warm);
}
.sf-field-feed-card[data-tone="blue"] { border-color: var(--fld-blue-line); background: var(--fld-blue-soft); }
.sf-field-feed-card[data-tone="gold"] { border-color: var(--fld-gold-line); background: var(--fld-gold-soft); }
.sf-field-feed-card[data-tone="coral"] { border-color: var(--sf-danger-border); background: var(--fld-coral-soft); }
.sf-field-feed-card[data-tone="emerald"] { border-color: var(--sf-ok-border); background: var(--fld-emerald-soft); }
.sf-field-feed-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  font-size: 15px;
  color: var(--fld-ink-3);
}
.sf-field-feed-label { font-size: 15px; font-weight: 700; color: var(--fld-ink-2); }
.sf-field-feed-text {
  font-size: 15px;
  line-height: 23px;
  color: var(--fld-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-field-feed-quote {
  margin: 2px 0 0;
  padding-left: 10px;
  border-left: 3px solid var(--fld-blue);
  font-size: 15px;
  line-height: 23px;
  color: var(--fld-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.sf-field-feed-empty { font-size: 15px; color: var(--fld-ink-3); padding: 6px 2px; }

/* Composer */
.sf-field-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 14px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper-warm);
}
.sf-field-composer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.sf-field-composer-title { font-size: 15px; font-weight: 700; color: var(--fld-ink); }
.sf-field-chip-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sf-field-chip {
  appearance: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 30px;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid var(--fld-line);
  background: var(--fld-paper);
  color: var(--fld-ink-2);
  font-size: 15px;
  line-height: 20px;
  cursor: pointer;
  white-space: nowrap;
}
.sf-field-chip:hover { border-color: var(--fld-blue-line); }
.sf-field-chip[data-active="true"],
.sf-field-chip[aria-pressed="true"] {
  background: var(--fld-blue-soft);
  border-color: var(--fld-blue);
  color: var(--fld-ink);
  font-weight: 600;
}
.sf-field-receipt {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  font-size: 15px;
  line-height: 22px;
}
.sf-field-receipt-summary { font-weight: 600; color: var(--fld-ink-2); overflow-wrap: anywhere; }
.sf-field-receipt-line { display: flex; flex-direction: column; gap: 1px; color: var(--fld-ink-2); overflow-wrap: anywhere; }
.sf-field-receipt-line strong { color: var(--fld-ink); font-weight: 600; }

/* Empty outcome stage */
.sf-field-empty-stage {
  display: flex;
  align-items: center;
  gap: 20px;
  flex-wrap: wrap;
  padding: 24px;
  border-radius: 18px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow);
}
.sf-field-empty-art {
  width: 240px;
  max-width: 100%;
  aspect-ratio: 16 / 9;
  flex: none;
  overflow: hidden;
  border-radius: 14px;
  border: 1px solid var(--fld-mat-line);
  background: var(--fld-mat);
}
.sf-field-empty-art img { width: 100%; height: 100%; object-fit: contain; display: block; }
.sf-field-empty-main {
  flex: 1 1 300px;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.sf-field-empty-eyebrow { font-size: 15px; font-weight: 600; color: var(--fld-blue); }
.sf-field-empty-title { font-size: 22px; line-height: 30px; }
.sf-field-empty-sub { font-size: 15px; line-height: 23px; color: var(--fld-ink-2); }

/* ── Gallery ──────────────────────────────────────────────────────────── */
.sf-field-gallery-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}
.sf-field-gallery-sub { font-size: 15px; line-height: 22px; color: var(--fld-ink-3); }
.sf-field-gallery {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: 18px;
  align-items: start;
}
.sf-field-work {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 10px 12px;
  border-radius: 16px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow-sm);
  transition: transform 180ms ease-out, box-shadow 180ms ease-out, border-color 180ms ease-out;
}
.sf-field-work:hover {
  transform: translateY(-2px);
  box-shadow: var(--fld-shadow);
  border-color: var(--fld-blue-line);
}
.sf-field-work-mat {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: center;
  aspect-ratio: 4 / 3;
  padding: 6px;
  border-radius: 10px;
  overflow: hidden;
  background: var(--fld-mat);
  border: 1px solid var(--fld-mat-line);
  color: var(--fld-blue);
}
.sf-field-work-mat.is-paper {
  flex-direction: column;
  gap: 4px;
  background-image: radial-gradient(circle at 22% 18%, rgba(11, 99, 246, 0.08) 0, transparent 42%), radial-gradient(circle at 82% 78%, rgba(245, 180, 90, 0.14) 0, transparent 46%);
}
.sf-field-work-mat img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 6px; display: block; }
.sf-field-work-initial { font-size: 28px; line-height: 34px; font-weight: 700; color: var(--fld-blue); }
.sf-field-work-caption { font-size: 15px; color: var(--fld-ink-3); }
.sf-field-work-title-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.sf-field-work-title { font-size: 16px; line-height: 22px; font-weight: 600; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-work-meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; font-size: 15px; color: var(--fld-ink-3); }
.sf-field-work-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.sf-field-more-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 600;
  padding: 8px 12px;
  border-radius: 10px;
  cursor: pointer;
}
.sf-field-more-btn:hover { background: var(--fld-blue-soft); }

/* ── Library lens ─────────────────────────────────────────────────────── */
.sf-field-lib { display: flex; flex-direction: column; gap: 12px; }
.sf-field-lib-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.sf-field-lib-title-row { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sf-field-lib-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-field-pending-strip {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 14px;
  background: var(--fld-gold-soft);
  border: 1px solid var(--fld-gold-line);
}
.sf-field-pending-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 15px; font-weight: 700; color: var(--fld-gold); }
.sf-field-pending-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  font-size: 15px;
}
.sf-field-pending-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.sf-field-pending-name { font-weight: 600; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-lib-layout {
  display: grid;
  grid-template-columns: 220px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.sf-field-lib-rail {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border-radius: 16px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow-sm);
}
.sf-field-rail-art {
  aspect-ratio: 1 / 1;
  border-radius: 12px;
  overflow: hidden;
  border: 1px solid var(--fld-mat-line);
  background: var(--fld-mat);
}
.sf-field-rail-art img { width: 100%; height: 100%; object-fit: contain; display: block; }
.sf-field-rail-title { font-size: 15px; font-weight: 700; color: var(--fld-ink-2); margin-top: 2px; }
.sf-field-rail-btn {
  appearance: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 36px;
  padding: 4px 10px;
  border-radius: 10px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--fld-ink-2);
  font-size: 15px;
  text-align: left;
  cursor: pointer;
}
.sf-field-rail-btn:hover { background: var(--fld-subtle); }
.sf-field-rail-btn[data-active="true"] {
  background: var(--fld-blue-soft);
  border-color: var(--fld-blue-line);
  color: var(--fld-ink);
  font-weight: 600;
}
.sf-field-rail-count { font-size: 15px; color: var(--fld-ink-3); font-weight: 600; }
.sf-field-lib-main { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.sf-field-lib-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(228px, 1fr));
  gap: 14px;
}
.sf-field-lib-card {
  appearance: none;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px;
  text-align: left;
  border-radius: 14px;
  border: 1px solid var(--fld-hairline);
  background: var(--fld-paper);
  box-shadow: var(--fld-shadow-sm);
  color: var(--fld-ink);
  font-size: 15px;
  cursor: pointer;
  transition: border-color 160ms ease-out, box-shadow 160ms ease-out, transform 160ms ease-out;
}
.sf-field-lib-card:hover { border-color: var(--fld-blue-line); box-shadow: var(--fld-shadow); transform: translateY(-1px); }
.sf-field-lib-card-title { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; font-size: 16px; line-height: 22px; font-weight: 600; overflow-wrap: anywhere; }
.sf-field-lib-card-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 15px; color: var(--fld-ink-3); }
.sf-field-lib-card-excerpt {
  font-size: 15px;
  line-height: 22px;
  color: var(--fld-ink-2);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  overflow-wrap: anywhere;
}
.sf-field-lib-card-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap; margin-top: 2px; }
.sf-field-empty-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 28px 18px;
  border-radius: 16px;
  border: 1px dashed var(--fld-line);
  background: var(--fld-paper);
  text-align: center;
  color: var(--fld-ink-2);
  font-size: 15px;
  line-height: 23px;
}
.sf-field-empty-card strong { font-size: 16px; color: var(--fld-ink); }

/* Credential reference badge and detail */
.sf-field-cred-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 1 auto;
  max-width: 100%;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid var(--sf-accent-border, var(--fld-blue-line));
  background: var(--sf-surface, var(--fld-paper));
  color: var(--sf-accent, var(--fld-blue));
  font-size: 15px;
  line-height: 21px;
  font-weight: 600;
  white-space: normal;
  overflow-wrap: anywhere;
}
.sf-field-cred-detail {
  background: var(--sf-accent-soft, var(--fld-blue-soft));
  border-color: var(--sf-accent-border, var(--fld-blue-line));
}
.sf-field-cred-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.sf-field-cred-detail .sf-field-panel-text { color: var(--sf-ink, var(--fld-ink)); }
.sf-field-cred-empty {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
  padding: 10px 12px;
  border-radius: 12px;
  border: 1px dashed var(--sf-accent-border, var(--fld-blue-line));
  background: var(--sf-surface-subtle, var(--fld-paper-warm));
  color: var(--sf-ink-2, var(--fld-ink-2));
  font-size: 15px;
  line-height: 23px;
  overflow-wrap: anywhere;
}
.sf-field-cred-empty .sf-field-dialog-meta { color: var(--sf-ink-2, var(--fld-ink-2)); overflow-wrap: anywhere; }

/* ── Settings lens ────────────────────────────────────────────────────── */
.sf-field-settings {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  gap: 16px;
  align-items: start;
}
.sf-field-anchors {
  position: sticky;
  top: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px;
  border-radius: 14px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow-sm);
}
.sf-field-anchor-btn {
  appearance: none;
  text-align: left;
  min-height: 36px;
  padding: 6px 10px;
  border-radius: 10px;
  border: 0;
  background: transparent;
  color: var(--fld-ink-2);
  font-size: 15px;
  cursor: pointer;
}
.sf-field-anchor-btn:hover { background: var(--fld-subtle); }
.sf-field-anchor-btn[data-active="true"] {
  background: var(--fld-blue-soft);
  color: var(--fld-ink);
  font-weight: 600;
}
.sf-field-settings-main { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.sf-field-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 16px;
  border-radius: 16px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow-sm);
  scroll-margin-top: 12px;
}
.sf-field-block-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.sf-field-block-title { font-size: 18px; line-height: 26px; font-weight: 700; }
.sf-field-block-sub { font-size: 15px; color: var(--fld-ink-3); }
.sf-field-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-field-row-between { justify-content: space-between; }
.sf-field-form-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.sf-field-label { font-size: 15px; font-weight: 600; color: var(--fld-ink-2); }
.sf-field-text-block {
  font-size: 15px;
  line-height: 24px;
  color: var(--fld-ink);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--fld-paper-warm);
  border: 1px solid var(--fld-hairline);
}
.sf-field-soft-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--fld-paper-warm);
  border: 1px solid var(--fld-hairline);
  font-size: 15px;
  line-height: 23px;
  color: var(--fld-ink-2);
  overflow-wrap: anywhere;
}
.sf-field-params-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px 16px; }
.sf-field-entry-list { display: flex; flex-direction: column; min-width: 0; }
.sf-field-entry-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 12px 0;
  border-bottom: 1px solid var(--sf-hairline);
}
.sf-field-entry-row:last-of-type { border-bottom: 0; }
.sf-field-archive-row { border-top: 1px solid var(--sf-hairline); border-bottom: 0; margin-top: 4px; padding-top: 14px; }
.sf-field-entry-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 180px; }
.sf-field-entry-title { font-size: 15px; font-weight: 600; line-height: 22px; color: var(--sf-ink); }
.sf-field-entry-meta { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow-wrap: anywhere; }
.sf-field-kv {
  display: grid;
  grid-template-columns: 96px minmax(0, 1fr);
  gap: 4px 10px;
  margin: 0;
  font-size: 15px;
  line-height: 22px;
}
.sf-field-kv dt { color: var(--fld-ink-3); }
.sf-field-kv dd { margin: 0; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-kr-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--fld-paper-warm);
  border: 1px solid var(--fld-hairline);
}
.sf-field-kr-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sf-field-kr-title { font-size: 16px; font-weight: 600; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-kr-desc { font-size: 15px; line-height: 22px; color: var(--fld-ink-2); overflow-wrap: anywhere; }
.sf-field-timeline { display: flex; flex-direction: column; gap: 0; }
.sf-field-timeline-item {
  display: flex;
  gap: 10px;
  padding: 8px 0;
  border-bottom: 1px dashed var(--fld-hairline);
}
.sf-field-timeline-item:last-child { border-bottom: 0; }
.sf-field-timeline-dot {
  width: 8px;
  height: 8px;
  margin-top: 7px;
  border-radius: 50%;
  background: var(--fld-blue);
  flex: none;
}
.sf-field-timeline-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.sf-field-timeline-title { font-size: 15px; font-weight: 600; color: var(--fld-ink); overflow-wrap: anywhere; }
.sf-field-timeline-meta { font-size: 15px; color: var(--fld-ink-3); overflow-wrap: anywhere; }

/* ── Inspection panel page interiors ──────────────────────────────────── */
.sf-field-panel { display: flex; flex-direction: column; gap: 10px; font-size: 15px; line-height: 22px; color: var(--fld-ink); }
.sf-field-panel-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--fld-paper-warm);
  border: 1px solid var(--fld-hairline);
}
.sf-field-panel-label { font-size: 15px; font-weight: 700; color: var(--fld-ink-2); }
.sf-field-panel-text { font-size: 15px; line-height: 23px; color: var(--fld-ink); white-space: pre-wrap; overflow-wrap: anywhere; }
.sf-field-panel-preview {
  max-height: 240px;
  overflow: auto;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  font-family: var(--sf-font-mono, ui-monospace, "Cascadia Code", Consolas, monospace);
  font-size: 15px;
  line-height: 23px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--fld-ink);
}
.sf-field-panel-foot { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

/* ── Dialogs (SfDialog interiors) ─────────────────────────────────────── */
.sf-root.sf-dialog-portal-root .sf-dialog-panel.sf-field-dialog-panel {
  width: min(var(--sf-dialog-w, 560px), calc(100vw - 32px));
  max-width: calc(100vw - 32px);
  height: auto;
  overflow: hidden;
}
.sf-field-dialog-form { display: flex; flex-direction: column; gap: 10px; font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sf-field-dialog-list { display: flex; flex-direction: column; gap: 8px; max-height: 52vh; overflow-y: auto; }
.sf-field-dialog-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 10px;
  border-radius: 12px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle, var(--fld-paper-warm));
  font-size: 15px;
}
.sf-field-dialog-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 200px; }
.sf-field-dialog-name { font-size: 15px; font-weight: 600; overflow-wrap: anywhere; }
.sf-field-dialog-meta { font-size: 15px; color: var(--sf-ink-2, var(--fld-ink-3)); overflow-wrap: anywhere; }
/* Dialog portals inherit only --sf-* tokens (not the page's --fld-* extras). */
.sf-field-dialog-form .sf-field-alert {
  color: var(--sf-danger);
  background: var(--sf-danger-soft);
  border-color: var(--sf-danger-border);
}
.sf-field-dialog-form .sf-field-ok {
  color: var(--sf-ok);
  background: var(--sf-ok-soft);
  border-color: var(--sf-ok-border);
}
.sf-field-dialog-form .sf-field-hint,
.sf-field-dialog-form .sf-field-muted { color: var(--sf-ink-2); }
.sf-field-dialog-form .sf-field-label { color: var(--sf-ink); }
.sf-field-dialog-form .sf-field-soft-card {
  background: var(--sf-surface-subtle);
  border-color: var(--sf-hairline);
  color: var(--sf-ink-2);
}
.sf-field-dialog-form .sf-field-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-field-dialog-form .sf-field-kv { grid-template-columns: 84px minmax(0, 1fr); }
.sf-field-dialog-panel .sf-field-soft-card {
  background: var(--sf-surface-subtle);
  border-color: var(--sf-hairline);
  color: var(--sf-ink-2);
}
.sf-field-dialog-panel .sf-field-label { color: var(--sf-ink); }
.sf-field-dialog-panel .sf-field-hint,
.sf-field-dialog-panel .sf-field-muted { color: var(--sf-ink-2); }
.sf-field-dialog-panel .sf-field-alert {
  color: var(--sf-ink);
  background: var(--sf-danger-soft);
  border-color: var(--sf-danger-border);
}
.sf-field-dialog-note {
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 15px;
  line-height: 24px;
  color: var(--sf-ink);
}
.sf-field-dialog-warn {
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--sf-danger-border);
  background: var(--sf-danger-soft);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
}
.sf-field-dlg-item {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--sf-hairline);
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
  font-size: 15px;
}
.sf-field-dlg-item-main { display: flex; flex-direction: column; gap: 4px; min-width: 0; flex: 1 1 260px; }
.sf-field-dlg-item-title { font-size: 15px; font-weight: 600; color: var(--sf-ink); overflow-wrap: anywhere; }
.sf-field-dlg-item-meta { font-size: 15px; color: var(--sf-ink-2); overflow-wrap: anywhere; }

/* ── First-run (no project yet) ───────────────────────────────────────── */
.sf-field-firstrun {
  position: relative;
  z-index: 1;
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 36px 24px;
  overflow-y: auto;
}
.sf-field-firstrun-card {
  display: flex;
  align-items: center;
  gap: 22px;
  flex-wrap: wrap;
  width: 100%;
  max-width: 780px;
  padding: 24px;
  border-radius: 22px;
  background: var(--fld-paper);
  border: 1px solid var(--fld-hairline);
  box-shadow: var(--fld-shadow);
}
.sf-field-firstrun-art {
  width: 230px;
  aspect-ratio: 1 / 1;
  flex: 0 1 230px;
  border-radius: 16px;
  overflow: hidden;
  border: 1px solid var(--fld-mat-line);
  background: var(--fld-mat);
}
.sf-field-firstrun-art img { width: 100%; height: 100%; object-fit: contain; display: block; }
.sf-field-firstrun-main { flex: 1 1 320px; min-width: 0; display: flex; flex-direction: column; gap: 10px; }
.sf-field-firstrun-title { font-size: 24px; line-height: 32px; }
.sf-field-firstrun-sub { font-size: 16px; line-height: 24px; color: var(--fld-ink-2); }
.sf-field-presence { display: flex; align-items: center; gap: 8px; font-size: 15px; color: var(--fld-ink-2); }
.sf-field-presence-avatar {
  width: 34px;
  height: 34px;
  flex: none;
  border-radius: 50%;
  overflow: hidden;
  border: 2px solid #FFFFFF;
  box-shadow: 0 2px 8px rgba(16, 27, 51, 0.16);
}
.sf-field-presence-avatar img { width: 100%; height: 100%; object-fit: cover; object-position: 50% 16%; display: block; }
.sf-field-step { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-field-step-num {
  width: 22px;
  height: 22px;
  flex: none;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--fld-blue-soft);
  color: var(--fld-blue);
  font-size: 15px;
  font-weight: 700;
}
.sf-field-step-label { font-size: 15px; font-weight: 600; color: var(--fld-ink-2); min-width: 72px; }
.sf-field-step-control { flex: 1 1 200px; min-width: 0; }

/* ── Empty / placeholder helpers ──────────────────────────────────────── */
.sf-field-art-icon { display: inline-flex; color: var(--fld-blue); }

/* ── Reduced motion: decoration stops moving ──────────────────────────── */
@media (prefers-reduced-motion: reduce) {
  .sf-field-root .sf-field-lens-enter,
  .sf-field-root .sf-field-notice,
  .sf-field-root .sf-field-pending-dot,
  .sf-field-root .sf-field-art-img-in {
    animation: none;
  }
  .sf-field-root .sf-field-space-chip,
  .sf-field-root .sf-field-tab,
  .sf-field-root .sf-field-tab-slider,
  .sf-field-root .sf-field-film,
  .sf-field-root .sf-field-work,
  .sf-field-root .sf-field-lib-card,
  .sf-field-root .sf-field-progress-fill {
    transition: none;
  }
  .sf-field-root .sf-field-space-chip:hover,
  .sf-field-root .sf-field-work:hover,
  .sf-field-root .sf-field-lib-card:hover {
    transform: none;
  }
}

/* ── Responsive ───────────────────────────────────────────────────────── */
@media (max-width: 1080px) {
  .sf-field-review-grid { grid-template-columns: minmax(0, 1fr); }
  .sf-field-side { padding: 12px; gap: 8px; }
  .sf-field-side > * { order: 4; }
  .sf-field-side-head { order: 0; }
  .sf-field-composer { order: 1; scroll-margin-top: 12px; }
  .sf-field-spec-card { order: 2; }
  .sf-field-feed { order: 3; max-height: 320px; }
  .sf-field-settings { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .sf-field-anchors {
    position: static;
    flex-direction: row;
    flex-wrap: nowrap;
    overflow-x: auto;
    gap: 6px;
    padding: 6px;
    max-width: 100%;
    scrollbar-width: thin;
  }
  .sf-field-anchor-btn { flex: none; white-space: nowrap; padding: 6px 12px; }
  .sf-field-lib-layout { grid-template-columns: minmax(0, 1fr); }
  .sf-field-lib-rail { flex-direction: row; flex-wrap: wrap; align-items: center; }
  .sf-field-lib-rail .sf-field-rail-btn { flex: 0 0 auto; }
  .sf-field-lib-rail input { flex: 1 1 180px; min-width: 160px; width: auto; }
  .sf-field-rail-art { display: none; }
  .sf-field-cred-detail-head { align-items: flex-start; }
  .sf-field-cred-empty { padding: 8px 10px; }
}

@media (max-width: 760px) {
  .sf-field-head { padding: 10px 14px 6px; gap: 10px; }
  .sf-field-head-main { flex: 1 1 100%; }
  .sf-field-head-actions { width: 100%; }
  .sf-field-lensbar { padding: 0 14px 8px; gap: 8px; }
  .sf-field-tabs-wrap { width: 100%; flex: 1 1 100%; }
  .sf-field-tabs { width: max-content; min-width: 100%; }
  .sf-field-tab { flex: 1 0 88px; padding: 4px 10px; }
  .sf-field-body { padding: 4px 14px 28px; }
  .sf-field-notice { margin: 0 14px 8px; }
  .sf-field-block { padding: 12px; }
  .sf-field-params-grid { grid-template-columns: minmax(0, 1fr); }
  .sf-field-entry-row { align-items: flex-start; }
  .sf-field-feed { max-height: 280px; }
  .sf-field-composer-head { align-items: flex-start; }
  .sf-field-lib-actions { width: 100%; }
  .sf-field-kv { grid-template-columns: 80px minmax(0, 1fr); }
}

@media (max-height: 680px) {
  .sf-field-head { padding-top: 8px; padding-bottom: 4px; }
  .sf-field-lensbar { padding-bottom: 6px; }
  .sf-field-body { padding-bottom: 20px; }
}

/* ── First-level session attribution page (sf-fsa-*) ──────────────────── */
.sf-fsa-page { display: flex; flex-direction: column; gap: 14px; min-width: 0; color: var(--sf-ink); font-size: 15px; line-height: 22px; }
.sf-fsa-page h2, .sf-fsa-page p { margin: 0; }
.sf-fsa-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.sf-fsa-head-text { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
.sf-fsa-title { font-size: 20px; line-height: 28px; font-weight: 700; color: var(--sf-ink); }
.sf-fsa-sub { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-fsa-head-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.sf-fsa-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
  border: 1px solid var(--sf-hairline);
  border-radius: 14px;
  background: var(--sf-surface);
  overflow: hidden;
}
.sf-fsa-item { display: flex; flex-direction: column; min-width: 0; border-bottom: 1px solid var(--sf-hairline); }
.sf-fsa-item:last-child { border-bottom: 0; }
.sf-fsa-row {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1.25fr) minmax(0, 1.55fr) auto;
  align-items: center;
  gap: 12px 16px;
  min-width: 0;
  padding: 12px 16px;
}
.sf-fsa-session-cell { display: flex; flex-direction: column; align-items: flex-start; gap: 3px; min-width: 0; }
.sf-fsa-session-btn {
  appearance: none;
  border: 0;
  background: transparent;
  padding: 0;
  color: var(--sf-accent);
  font-size: 16px;
  line-height: 24px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
  overflow-wrap: anywhere;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.sf-fsa-session-btn svg { flex: none; }
.sf-fsa-session-btn:hover { text-decoration: underline; text-underline-offset: 3px; }
.sf-fsa-session-name { font-size: 16px; line-height: 24px; font-weight: 600; color: var(--sf-ink); overflow-wrap: anywhere; }
.sf-fsa-session-meta { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow-wrap: anywhere; }
.sf-fsa-bot-cell { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.sf-fsa-avatar { width: 30px; height: 30px; border-radius: 50%; object-fit: cover; flex: none; }
.sf-fsa-avatar-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  border: 1px solid var(--sf-hairline);
  font-size: 15px;
  font-weight: 600;
}
.sf-fsa-bot-select { flex: 1 1 120px; min-width: 0; max-width: 210px; }
.sf-fsa-plain-text { font-size: 15px; line-height: 22px; color: var(--sf-ink); overflow-wrap: anywhere; }
.sf-fsa-role-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.sf-fsa-role-chip {
  appearance: none;
  min-height: 32px;
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid var(--sf-border);
  background: var(--sf-surface);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 24px;
  cursor: pointer;
  white-space: nowrap;
}
.sf-fsa-role-chip:hover:not(:disabled) { border-color: var(--sf-accent); }
.sf-fsa-role-chip[data-active="true"] {
  background: var(--sf-accent-soft);
  border-color: var(--sf-accent);
  color: var(--sf-accent);
  font-weight: 600;
}
.sf-fsa-role-chip:disabled { opacity: 0.6; cursor: default; }
.sf-fsa-role-cell { display: flex; align-items: center; min-width: 0; }
.sf-fsa-actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
.sf-fsa-row-error {
  margin: 0;
  padding: 0 16px 10px;
  color: var(--sf-danger);
  font-size: 15px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.sf-fsa-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 10px; padding: 36px 16px; color: var(--sf-ink-2); text-align: center; font-size: 15px; }
.sf-fsa-empty-icon {
  width: 40px;
  height: 40px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--sf-surface-subtle);
  color: var(--sf-accent);
}
.sf-fsa-empty-title { font-size: 16px; font-weight: 600; color: var(--sf-ink); }
.sf-fsa-archived { border-top: 1px solid var(--sf-hairline); }
.sf-fsa-arch-toggle {
  appearance: none;
  width: 100%;
  border: 0;
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-size: 15px;
  font-weight: 600;
  padding: 10px 16px;
  min-height: 42px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  cursor: pointer;
}
.sf-fsa-arch-toggle:hover { background: var(--sf-surface-hover); }
.sf-fsa-alert {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink);
  background: var(--sf-danger-soft);
  border: 1px solid var(--sf-danger-border);
}
.sf-fsa-add-body { gap: 10px; }
.sf-fsa-label { font-size: 15px; font-weight: 600; color: var(--sf-ink); }
.sf-fsa-bot-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.sf-fsa-bot-select-wide { flex: 1 1 200px; min-width: 0; max-width: 360px; }
.sf-fsa-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.sf-fsa-muted { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-fsa-hint { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-fsa-empty-line { font-size: 15px; line-height: 24px; color: var(--sf-ink-2); padding: 12px 4px; }
.sf-fsa-cands { display: flex; flex-direction: column; gap: 6px; overflow: visible; }
.sf-fsa-cand {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--sf-hairline);
  border-radius: 10px;
  background: var(--sf-surface);
  color: var(--sf-ink);
  cursor: pointer;
  font-size: 15px;
}
.sf-fsa-cand[data-checked="true"] { background: var(--sf-accent-soft); border-color: var(--sf-accent-border); }
.sf-fsa-cand input[type="checkbox"] { accent-color: var(--sf-accent); width: 16px; height: 16px; margin: 3px 0 0; flex: none; }
.sf-fsa-cand-main { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.sf-fsa-cand-title { font-size: 15px; line-height: 22px; font-weight: 600; color: var(--sf-ink); overflow-wrap: anywhere; }
.sf-fsa-cand-dir { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow-wrap: anywhere; }
.sf-fsa-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; flex-wrap: wrap; }
.sf-fsa-foot-count { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-fsa-foot-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

@media (max-width: 960px) {
  .sf-fsa-row { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .sf-fsa-actions { justify-content: flex-start; }
}
@media (max-width: 600px) {
  .sf-fsa-row { grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .sf-fsa-bot-select { max-width: none; width: 100%; }
}
`;
