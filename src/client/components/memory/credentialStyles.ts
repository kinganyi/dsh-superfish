/**
 * Credential-lens skin for the memory workspace (p1-cred-memory@v1).
 *
 * Every rule is scoped under `.mem-workspace .mem-cred`, so the shared `.sf-library` /
 * `.sfl-*` views (and the sibling `.sfl-editor-view` form) inherit the memory workspace's
 * bright-sea tokens without changing ProjectLibrary.tsx, libraryStyles.ts or any other lens.
 * Paper-white rounded surfaces, hairline rules, gold accent line and >=15px type only.
 */
export const CREDENTIAL_STYLES_CSS = `
.mem-workspace .mem-cred {
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.mem-workspace .mem-cred .mem-cred-head {
  flex: none;
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px 20px;
  min-width: 0;
  padding: 0 4px;
}
.mem-workspace .mem-cred .mem-cred-head-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.mem-workspace .mem-cred .mem-cred-kicker {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--sf-accent);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
  letter-spacing: 0.04em;
}
.mem-workspace .mem-cred .mem-cred-kicker svg {
  display: block;
  color: var(--mem-gold);
  flex: none;
}
.mem-workspace .mem-cred .mem-cred-title {
  margin: 0;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 22px;
  line-height: 30px;
  font-weight: 650;
  letter-spacing: 0.01em;
}
.mem-workspace .mem-cred .mem-cred-desc {
  margin: 0;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.mem-workspace .mem-cred .mem-cred-notes {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  min-width: 0;
}
.mem-workspace .mem-cred .mem-cred-note {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 3px 11px;
  border: 1px solid var(--sf-hairline);
  border-radius: 999px;
  background: var(--mem-paper);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 20px;
  white-space: nowrap;
}
.mem-workspace .mem-cred .mem-cred-note::before {
  content: "";
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--mem-gold);
}
.mem-workspace .mem-cred .mem-cred-surface {
  position: relative;
  flex: 1 1 0;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--sf-hairline);
  border-radius: 18px;
  background: var(--mem-paper);
  box-shadow: var(--sf-shadow-sm);
  overflow: hidden;
}
.mem-workspace .mem-cred .mem-cred-surface::before {
  content: "";
  position: absolute;
  top: 0;
  left: 22px;
  right: 22px;
  height: 2px;
  border-radius: 2px;
  background: var(--mem-gold-line);
  pointer-events: none;
  z-index: 2;
}

/* Real global CredentialLibrary: paper surface inside the memory workspace card. */
.mem-workspace .mem-cred .sf-library,
.mem-workspace .mem-cred .sf-library[data-global="true"] {
  flex: 1 1 auto;
  height: auto;
  min-height: 0;
  min-width: 0;
  max-width: 100%;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--sf-ink);
  overflow: hidden;
}
.mem-workspace .mem-cred .sf-library .sfl-body {
  grid-template-columns: clamp(248px, 30%, 336px) minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  min-height: 0;
  min-width: 0;
  background: transparent;
}

/* Index column */
.mem-workspace .mem-cred .sf-library .sfl-index {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border-right: 1px solid var(--sf-hairline);
  background: var(--mem-paper-warm);
}
.mem-workspace .mem-cred .sf-library .sfl-lock {
  flex: none;
  justify-content: flex-start;
  gap: 12px;
  min-width: 0;
  padding: 18px 16px 10px;
}
.mem-workspace .mem-cred .sf-library .sfl-lock .folio-object {
  flex: none;
  width: 52px !important;
  height: 52px !important;
}
.mem-workspace .mem-cred .sf-library .sfl-lock > div {
  min-width: 0;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.mem-workspace .mem-cred .sf-library .sfl-lock strong {
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 18px;
  line-height: 26px;
  font-weight: 650;
  letter-spacing: 0.01em;
}
.mem-workspace .mem-cred .sf-library .sfl-lock .sf-btn-ghost {
  width: 30px;
  min-height: 30px;
  padding: 4px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--sf-ink-3);
}
.mem-workspace .mem-cred .sf-library .sfl-lock .sf-btn-ghost:hover:not(:disabled) {
  border-color: var(--sf-accent-border);
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sf-library .sfl-filters {
  flex: none;
  padding: 8px 14px 12px;
  gap: 8px;
  min-width: 0;
  border-bottom: 1px solid var(--sf-hairline);
}
.mem-workspace .mem-cred .sf-library .sfl-search {
  min-width: 0;
  color: var(--sf-ink-3);
}
.mem-workspace .mem-cred .sf-library .sfl-search svg {
  left: 11px;
  color: var(--sf-ink-3);
}
.mem-workspace .mem-cred .sf-library .sfl-search .sf-input {
  width: 100%;
  height: 38px;
  padding: 7px 11px 7px 34px;
  border: 1px solid var(--sf-border);
  border-radius: 10px;
  background: var(--mem-paper);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-search .sf-input::placeholder {
  color: var(--sf-ink-3);
}
.mem-workspace .mem-cred .sf-library .sfl-search .sf-input:focus {
  border-color: var(--sf-accent);
  outline: none;
  box-shadow: 0 0 0 3px var(--sf-focus-halo);
}
.mem-workspace .mem-cred .sf-library .sfl-filter-pop > summary {
  min-height: 38px;
  padding: 6px 13px;
  border: 1px solid var(--sf-border);
  border-radius: 10px;
  background: var(--mem-paper);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-filter-pop > summary:hover {
  border-color: var(--sf-accent-border);
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sf-library .sfl-filter-panel {
  z-index: 30;
  min-width: 0;
  border: 1px solid var(--sf-hairline);
  border-radius: 14px;
  background: var(--mem-paper);
  box-shadow: var(--sf-shadow-md);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-filter-group > strong {
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-items {
  min-width: 0;
  min-height: 0;
  padding: 8px 10px 10px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.mem-workspace .mem-cred .sf-library .sfl-entry {
  width: 100%;
  min-width: 0;
  margin: 2px 0;
  padding: 9px 10px;
  gap: 10px;
  border: 1px solid transparent;
  border-radius: 12px;
  background: transparent;
  color: var(--sf-ink);
  box-shadow: none;
  transition: background 140ms ease, border-color 140ms ease;
}
.mem-workspace .mem-cred .sf-library .sfl-entry:hover:not(:disabled) {
  border-color: var(--sf-hairline);
  background: var(--mem-paper);
}
.mem-workspace .mem-cred .sf-library .sfl-entry[aria-current="true"] {
  border-color: var(--sf-accent-border);
  background: var(--mem-paper);
  color: var(--sf-ink);
  box-shadow: var(--sf-shadow-sm);
}
.mem-workspace .mem-cred .sf-library .sfl-entry > i {
  width: 34px;
  height: 34px;
  border-radius: 10px;
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sf-library .sfl-entry[aria-current="true"] > i {
  background: var(--sf-accent);
  color: var(--sf-ink-inv);
}
.mem-workspace .mem-cred .sf-library .sfl-entry strong {
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.mem-workspace .mem-cred .sf-library .sfl-entry small {
  margin-top: 2px;
  color: var(--sf-ink-3);
  font-size: 15px;
  line-height: 21px;
}
.mem-workspace .mem-cred .sf-library .sfl-entry[aria-current="true"] strong {
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sf-library .sfl-warning {
  color: var(--sf-warn);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-items .sfl-empty {
  padding: 28px 12px;
  gap: 10px;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-new {
  flex: none;
  padding: 12px 14px;
  gap: 8px;
  border-top: 1px solid var(--sf-hairline);
  background: var(--mem-paper-warm);
}
.mem-workspace .mem-cred .sf-library .sfl-new button {
  flex: 1;
  min-width: 0;
  min-height: 38px;
  border-radius: 10px;
  font-size: 15px;
  font-weight: 600;
}

/* Shared buttons inside both the library and its sibling editor view */
.mem-workspace .mem-cred .sf-library .sf-btn,
.mem-workspace .mem-cred .sfl-editor-view .sf-btn {
  min-height: 36px;
  border-radius: 10px;
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library small,
.mem-workspace .mem-cred .sfl-editor-view small {
  font-size: 15px;
  line-height: 22px;
}

/* Reader pane */
.mem-workspace .mem-cred .sf-library .sfl-detail {
  min-width: 0;
  min-height: 0;
  padding: 20px 24px 24px;
  gap: 14px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: contain;
  background: transparent;
}
.mem-workspace .mem-cred .sf-library .sfl-detail > header {
  min-width: 0;
  gap: 8px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--sf-hairline);
}
.mem-workspace .mem-cred .sf-library .sfl-detail :is(h2, h3) {
  overflow-wrap: anywhere;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 22px;
  line-height: 30px;
  font-weight: 650;
  letter-spacing: 0.01em;
}
.mem-workspace .mem-cred .sf-library .sfl-detail :is(p, code),
.mem-workspace .mem-cred .sf-library .sfl-callout p {
  overflow-wrap: anywhere;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 1.65;
}
.mem-workspace .mem-cred .sf-library .sfl-detail code {
  font-family: var(--sf-font-mono);
  color: var(--sf-ink);
}
.mem-workspace .mem-cred .sf-library .sfl-detail .sfl-row,
.mem-workspace .mem-cred .sfl-editor-view .sfl-row {
  min-width: 0;
  gap: 8px;
}
.mem-workspace .mem-cred .sf-library .sfl-value {
  min-width: 0;
  gap: 8px 12px;
  padding: 10px 14px;
  border: 1px solid var(--sf-hairline);
  border-radius: 12px;
  background: var(--mem-paper-warm);
  color: var(--sf-ink);
  box-shadow: none;
}
.mem-workspace .mem-cred .sf-library .sfl-value > code,
.mem-workspace .mem-cred .sf-library .sfl-friendly {
  flex: 1 1 140px;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-value .sf-btn {
  min-height: 32px;
  padding: 4px 10px;
  border-radius: 9px;
  font-size: 15px;
}
.mem-workspace .mem-cred .sf-library .sfl-value.sfl-protected {
  height: auto;
  min-height: 58px;
  padding: 10px 12px;
  grid-template-columns: minmax(0, 1fr) max-content;
  align-items: center;
  gap: 8px 10px;
  border-color: var(--mem-gold-line);
  background: var(--mem-gold-soft);
}
.mem-workspace .mem-cred .sf-library .sfl-protected > code {
  max-height: 48px;
  overflow: auto;
  overflow-wrap: anywhere;
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-protected > .sfl-row {
  min-width: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 6px;
}
.mem-workspace .mem-cred .sf-library .sfl-protected .sf-btn:nth-child(2) {
  order: 0;
}
.mem-workspace .mem-cred .sf-library .sfl-links {
  min-width: 0;
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--sf-hairline);
}
.mem-workspace .mem-cred .sf-library .sfl-link {
  min-width: 0;
  padding: 10px 12px;
  border: 1px solid var(--sf-hairline);
  border-left: 3px solid var(--sf-accent);
  border-radius: 10px;
  background: var(--mem-paper-warm);
}
.mem-workspace .mem-cred .sf-library .sfl-callout,
.mem-workspace .mem-cred .sfl-editor-view .sfl-callout {
  min-width: 0;
  align-items: flex-start;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--sf-accent-border);
  border-radius: 12px;
  background: var(--sf-accent-soft);
  color: var(--sf-ink);
}
.mem-workspace .mem-cred .sfl-callout > svg {
  flex: none;
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sfl-callout strong {
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sfl-callout p {
  margin-top: 2px;
  color: var(--sf-ink-2);
}
.mem-workspace .mem-cred .sf-library .sfl-empty {
  min-width: 0;
  gap: 10px;
  padding: 28px 20px;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-empty strong {
  color: var(--sf-ink);
  font-size: 16px;
  line-height: 24px;
}
.mem-workspace .mem-cred .sf-library .sfl-empty p,
.mem-workspace .mem-cred .sf-library .sfl-empty small {
  max-width: 36ch;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 24px;
}
.mem-workspace .mem-cred .sf-library .sfl-guide > svg {
  color: var(--sf-accent);
}
.mem-workspace .mem-cred .sf-library .sfl-guide-actions {
  justify-content: center;
  gap: 8px;
}
.mem-workspace .mem-cred .sf-library .sfl-heading {
  min-width: 0;
  gap: 8px;
}
.mem-workspace .mem-cred .sf-library .sfl-access {
  border-radius: 999px;
  padding: 3px 10px;
  border: 1px solid var(--sf-accent-border);
  background: var(--sf-accent-soft);
  color: var(--sf-accent);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-ref {
  min-width: 0;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sf-library .sfl-ref code {
  display: block;
  overflow-wrap: anywhere;
  font-family: var(--sf-font-mono);
  font-size: 15px;
  color: var(--sf-ink);
}

/* Sibling editor view: shown in place of the list when 新增凭据 / 编辑 opens. */
.mem-workspace .mem-cred .sfl-editor-view {
  flex: 1 1 auto;
  width: 100%;
  max-width: none;
  min-width: 0;
  min-height: 0;
  padding: 20px 24px 24px;
  gap: 14px;
  overflow-x: hidden;
  overflow-y: auto;
  background: transparent;
  color: var(--sf-ink);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-stack {
  width: 100%;
  max-width: 860px;
  min-width: 0;
  gap: 14px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-fields {
  min-width: 0;
  gap: 12px 14px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-field {
  min-width: 0;
  gap: 6px;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-label-row {
  min-width: 0;
  gap: 8px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-label-row label {
  color: var(--sf-ink);
  font-size: 15px;
  font-weight: 600;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-field :is(.sf-input, .sf-textarea) {
  width: 100%;
  min-width: 0;
  border: 1px solid var(--sf-border);
  border-radius: 10px;
  background: var(--mem-paper);
  color: var(--sf-ink);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-field :is(.sf-input, .sf-textarea):focus {
  border-color: var(--sf-accent);
  outline: none;
  box-shadow: 0 0 0 3px var(--sf-focus-halo);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-field .sf-input[readonly] {
  background: var(--mem-paper-warm);
  color: var(--sf-ink-2);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-field .sfl-secret {
  -webkit-text-security: disc;
  field-sizing: fixed;
  overflow-wrap: anywhere;
  font-family: var(--sf-font-mono);
  font-size: 15px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-hint {
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-back-list {
  align-self: flex-start;
  margin-bottom: 0;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-editor-actions {
  margin-top: 0;
  padding-top: 14px;
  gap: 10px;
  flex-wrap: wrap;
  border-top: 1px solid var(--sf-hairline);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-permission {
  min-width: 0;
  align-items: flex-start;
  gap: 8px;
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 22px;
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-permission input {
  flex: none;
  margin-top: 4px;
  accent-color: var(--sf-accent);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-picker {
  border: 1px solid var(--sf-hairline);
  border-radius: 12px;
  background: var(--mem-paper-warm);
  color: var(--sf-ink);
}
.mem-workspace .mem-cred .sfl-editor-view .sfl-link-form {
  max-width: min(100%, 480px);
  justify-self: start;
}

/* Narrow widths: keep the header stacked, the index readable and both panes inside 1024. */
@media (max-width: 1120px) {
  .mem-workspace .mem-cred .mem-cred-head {
    align-items: flex-start;
  }
  .mem-workspace .mem-cred .sf-library .sfl-body {
    grid-template-columns: clamp(228px, 32%, 300px) minmax(0, 1fr);
  }
  .mem-workspace .mem-cred .sf-library .sfl-detail {
    padding: 16px 18px 20px;
  }
  .mem-workspace .mem-cred .sf-library .sfl-detail :is(h2, h3) {
    font-size: 20px;
    line-height: 28px;
  }
  .mem-workspace .mem-cred .sfl-editor-view {
    padding: 16px 18px 20px;
  }
}
@media (max-width: 900px) {
  .mem-workspace .mem-cred .mem-cred-head {
    flex-direction: column;
    align-items: flex-start;
    gap: 8px;
  }
  .mem-workspace .mem-cred .mem-cred-notes {
    width: 100%;
  }
  .mem-workspace .mem-cred .sfl-editor-view .sfl-fields {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;
