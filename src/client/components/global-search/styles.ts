/**
 * Scoped styles for the shell-level global search palette (`GlobalSearchDialog`).
 * Every rule is scoped under `.sf-gsearch`; every font size is at least 15px.
 */
export const GLOBAL_SEARCH_STYLES = `
.sf-gsearch { display: flex; flex-direction: column; gap: 12px; min-height: 0; min-width: 0; }
.sf-gsearch-searchbar { display: flex; align-items: center; gap: 10px; padding: 9px 12px; border-radius: 10px; border: 1px solid var(--sf-border); background: var(--sf-surface-subtle); color: var(--sf-ink-3); }
.sf-gsearch-searchbar:focus-within { border-color: var(--sf-zone-accent); box-shadow: 0 0 0 3px var(--sf-focus-halo); }
.sf-gsearch-input { flex: 1 1 auto; min-width: 0; border: 0; outline: none; background: transparent; color: var(--sf-ink); font-family: inherit; font-size: 18px; line-height: 28px; padding: 0; }
.sf-gsearch-input::placeholder { color: var(--sf-ink-3); opacity: 1; }
.sf-gsearch-clear { flex: none; display: inline-flex; align-items: center; justify-content: center; padding: 4px 10px; border-radius: 6px; border: 1px solid var(--sf-border); background: var(--sf-surface); color: var(--sf-ink-2); font-family: inherit; font-size: 15px; line-height: 22px; cursor: pointer; }
.sf-gsearch-clear:hover { color: var(--sf-ink); background: var(--sf-surface-hover); }
.sf-gsearch-alert { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 9px 12px; border-radius: 8px; background: var(--sf-danger-soft); border: 1px solid var(--sf-danger-border); color: var(--sf-danger); font-size: 15px; line-height: 22px; }
.sf-gsearch-alert-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.sf-gsearch-retry { flex: none; display: inline-flex; align-items: center; justify-content: center; padding: 5px 12px; border-radius: 7px; border: 1px solid var(--sf-danger-border); background: var(--sf-surface); color: var(--sf-danger); font-family: inherit; font-size: 15px; font-weight: 600; line-height: 22px; cursor: pointer; }
.sf-gsearch-retry:hover { background: var(--sf-danger-soft); }
.sf-gsearch-retry:focus-visible, .sf-gsearch-clear:focus-visible, .sf-gsearch-option:focus-visible { outline: 2px solid var(--sf-focus-ring); outline-offset: 1px; }
.sf-gsearch-status { padding: 14px 6px; text-align: center; font-size: 15px; line-height: 23px; color: var(--sf-ink-2); }
.sf-gsearch-results { display: flex; flex-direction: column; gap: 10px; max-height: min(460px, 48vh); overflow-y: auto; overscroll-behavior: contain; padding-right: 2px; }
.sf-gsearch-group { display: flex; flex-direction: column; gap: 4px; }
.sf-gsearch-group-title { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 2px 4px; font-size: 15px; font-weight: 600; line-height: 22px; color: var(--sf-ink-2); }
.sf-gsearch-group-count { font-weight: 400; font-size: 15px; color: var(--sf-ink-3); }
.sf-gsearch-option { display: flex; flex-direction: column; gap: 4px; width: 100%; text-align: left; padding: 9px 10px; border-radius: 8px; border: 1px solid transparent; background: transparent; color: inherit; font-family: inherit; cursor: pointer; }
.sf-gsearch-option:hover { background: var(--sf-surface-subtle); }
.sf-gsearch-option[data-active="true"] { background: var(--sf-zone-soft); border-color: var(--sf-zone-line); }
.sf-gsearch-option-top { display: flex; align-items: center; gap: 8px; min-width: 0; }
.sf-gsearch-option-title { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 16px; font-weight: 600; line-height: 24px; color: var(--sf-ink); }
.sf-gsearch-badges { display: inline-flex; align-items: center; gap: 6px; flex: none; max-width: 60%; flex-wrap: wrap; justify-content: flex-end; }
.sf-gsearch-option-sub { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; min-width: 0; }
.sf-gsearch-option-context { flex: 1 1 auto; min-width: 0; font-size: 15px; line-height: 22px; color: var(--sf-ink-2); overflow-wrap: anywhere; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.sf-gsearch-option-meta { flex: none; max-width: 45%; font-size: 15px; line-height: 22px; color: var(--sf-ink-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sf-gsearch-hint { display: flex; flex-direction: column; gap: 6px; padding: 4px 4px 6px; font-size: 15px; line-height: 23px; color: var(--sf-ink-2); }
.sf-gsearch-hint-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 24px; color: var(--sf-ink); }
.sf-gsearch-hint p { margin: 0; font-size: 15px; line-height: 23px; }
.sf-gsearch-hint-stats { color: var(--sf-ink-3); font-size: 15px; line-height: 23px; }
.sf-gsearch-foot { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; width: 100%; padding: 0; margin: 0; color: var(--sf-ink-3); font-size: 15px; line-height: 22px; }
.sf-gsearch-foot-item { display: inline-flex; align-items: center; gap: 5px; font-size: 15px; line-height: 22px; color: var(--sf-ink-3); }
.sf-gsearch-foot-tail { margin-left: auto; }
.sf-gsearch-kbd { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 5px; border: 1px solid var(--sf-border); background: var(--sf-surface); color: var(--sf-ink-2); font-family: var(--sf-font-mono); font-size: 15px; line-height: 20px; }
`;
