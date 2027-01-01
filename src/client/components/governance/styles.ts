/**
 * Scoped styles for the settings governance wrappers (`PolicySettingsPanel`,
 * `CredentialSettingsPanel`). Every rule is scoped under `.sf-gov-*`;
 * every font size is at least 15px.
 */
export const GOVERNANCE_STYLES = `
.sf-gov-policy { display: flex; flex-direction: column; gap: 12px; min-width: 0; color: var(--sf-ink); }
.sf-gov-head { display: flex; flex-direction: column; gap: 4px; }
.sf-gov-head h3 { margin: 0; font-family: inherit; font-size: 17px; font-weight: 600; line-height: 24px; color: var(--sf-ink); }
.sf-gov-head p { margin: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-gov-status { padding: 12px 4px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-gov-notice { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 8px; background: var(--sf-ok-soft); border: 1px solid var(--sf-ok-border); color: var(--sf-ok); font-size: 15px; line-height: 22px; }
.sf-gov-alert { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 8px; background: var(--sf-danger-soft); border: 1px solid var(--sf-danger-border); color: var(--sf-danger); font-size: 15px; line-height: 22px; }
.sf-gov-alert-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.sf-gov-summary { display: flex; flex-direction: column; gap: 8px; }
.sf-gov-row { display: flex; align-items: flex-start; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--sf-border); background: var(--sf-surface-subtle); font-size: 15px; line-height: 22px; color: var(--sf-ink); }
.sf-gov-row-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 220px; }
.sf-gov-row-title { font-size: 15px; font-weight: 600; line-height: 22px; color: var(--sf-ink); overflow-wrap: anywhere; }
.sf-gov-row-meta { font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow-wrap: anywhere; }
.sf-gov-empty { margin: 0; padding: 12px 4px; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); }
.sf-gov-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.sf-gov-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 7px 12px; border-radius: 8px; border: 1px solid var(--sf-border-strong); background: var(--sf-surface); color: var(--sf-ink); font-family: inherit; font-size: 15px; font-weight: 600; line-height: 20px; cursor: pointer; }
.sf-gov-btn:hover { background: var(--sf-surface-subtle); }
.sf-gov-btn:focus-visible { outline: 2px solid var(--sf-focus-ring); outline-offset: 1px; }
.sf-gov-credential { display: block; min-width: 0; min-height: 0; }
`;
