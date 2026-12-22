import { selfStyles } from "./self-styles.ts";

/**
 * Thread-summary modal styles: reuses the self-dossier layout primitives and adds the
 * scrollable summary text, stale notice, read-only version rows and manual-action copy.
 */
export const threadSummaryStyles = `${selfStyles}
.sf-ts {gap:14px}
.sf-ts-meta {display:flex;flex-wrap:wrap;gap:4px 12px;align-items:center;font-size:12px;color:var(--sf-ink-3);line-height:1.6}
.sf-ts-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13.5px;line-height:1.8;color:var(--sf-ink);max-height:min(38vh,320px);overflow:auto;overscroll-behavior:contain;padding:10px 12px;border:1px solid var(--sf-hairline);border-radius:9px;background:var(--sf-surface-well,var(--sf-zone-soft))}
.sf-ts-text-history {max-height:min(30vh,240px)}
.sf-ts-stale {display:flex;flex-direction:column;gap:6px;border:1px solid var(--sf-warn-border,var(--sf-border));background:var(--sf-warn-soft,var(--sf-zone-soft));border-radius:12px;padding:12px 14px;font-size:13px;line-height:1.65;color:var(--sf-ink-2);min-width:0}
.sf-ts-stale strong {font-weight:650;color:var(--sf-warn,var(--sf-ink))}
.sf-ts-stale p {margin:0}
.sf-ts-old {border:1px solid var(--sf-border);border-radius:10px;padding:10px 12px;background:var(--sf-surface-well,transparent);min-width:0}
.sf-ts-old summary,.sf-ts-details summary {cursor:pointer;font-size:12.5px;color:var(--sf-ink-2);line-height:1.65;user-select:none}
.sf-ts-old summary:hover,.sf-ts-details summary:hover {color:var(--sf-accent)}
.sf-ts-old[open] summary,.sf-ts-details[open] summary {margin-bottom:8px}
.sf-ts-old .sf-ts-text,.sf-ts-details .sf-ts-text {margin-top:8px}
.sf-ts-details {min-width:0}
.sf-ts-history-item {border-top:1px solid var(--sf-hairline);padding-top:10px;min-width:0}
.sf-ts-history-item:first-child {border-top:0;padding-top:0}
.sf-ts-pill {display:inline-flex;align-items:center;padding:1px 8px;border-radius:99px;border:1px solid var(--sf-border);background:var(--sf-surface-well,transparent);font-size:11.5px;font-weight:600;color:var(--sf-ink-2);white-space:nowrap;margin-left:6px}
.sf-ts-pill[data-status=active] {color:var(--sf-ok);border-color:var(--sf-ok-border,var(--sf-border))}
.sf-ts-pill[data-status=stale] {color:var(--sf-warn,var(--sf-ink-2));border-color:var(--sf-warn-border,var(--sf-border))}
.sf-ts-action {background:var(--sf-zone-soft);border-color:var(--sf-zone-line)}
.sf-ts-disclaimer {margin:0;font-size:12.5px;color:var(--sf-ink-2);line-height:1.7}
.sf-ts-auto {border:1px solid var(--sf-border);border-radius:10px;background:var(--sf-surface-well,transparent);min-width:0;font-size:12.5px;color:var(--sf-ink-2);line-height:1.65}
.sf-ts-auto>summary {display:flex;align-items:center;justify-content:space-between;gap:10px;cursor:pointer;padding:10px 12px;font-weight:600;color:var(--sf-ink);user-select:none}
.sf-ts-auto>summary:hover {color:var(--sf-accent)}
.sf-ts-auto>summary:focus-visible {outline:2px solid var(--sf-accent);outline-offset:2px;border-radius:10px}
.sf-ts-auto[open]>summary {border-bottom:1px solid var(--sf-hairline)}
.sf-ts-auto-status {font-size:11.5px;font-weight:600;color:var(--sf-ink-3);white-space:nowrap}
.sf-ts-auto-status[data-auto-enabled=true] {color:var(--sf-ok)}
.sf-ts-auto-body {display:flex;flex-direction:column;gap:10px;padding:12px}
.sf-ts-auto-desc,.sf-ts-auto-current,.sf-ts-auto-meta,.sf-ts-auto-note,.sf-ts-auto-error,.sf-ts-auto-notice {margin:0;overflow-wrap:anywhere}
.sf-ts-auto-meta {font-size:11.5px;color:var(--sf-ink-3)}
.sf-ts-auto-toggle {display:flex;align-items:flex-start;gap:8px;color:var(--sf-ink);line-height:1.6;cursor:pointer}
.sf-ts-auto-toggle input {margin-top:3px;flex:0 0 auto}
.sf-ts-auto-fields {display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center}
.sf-ts-auto-fields label {display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--sf-ink-2)}
.sf-ts-auto-fields input[type=number] {width:92px;min-width:0;padding:5px 8px;border:1px solid var(--sf-border);border-radius:8px;background:var(--sf-surface,transparent);color:var(--sf-ink);font:inherit}
.sf-ts-auto-fields input[type=number]:focus-visible {outline:2px solid var(--sf-accent);outline-offset:1px}
.sf-ts-auto-confirm {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-warn-border,var(--sf-border));background:var(--sf-warn-soft,var(--sf-zone-soft));border-radius:9px;padding:10px 12px;color:var(--sf-ink-2)}
.sf-ts-auto-confirm p {margin:0;overflow-wrap:anywhere}
.sf-ts-auto-error {color:var(--sf-danger);font-weight:600}
.sf-ts-auto-notice {color:var(--sf-ok);font-weight:600}
.sf-ts-auto-actions {margin:0}
.sf-ts-error {display:flex;flex-wrap:wrap;align-items:center;gap:8px;border:1px solid var(--sf-danger-border,var(--sf-border));background:var(--sf-danger-soft,transparent);border-radius:10px;padding:10px 12px;color:var(--sf-danger);font-size:12.5px;line-height:1.65}
.sf-ts-error>span {flex:1 1 200px;min-width:0}
.sf-ts-more {display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.sf-ts-empty-history {font-size:12.5px;color:var(--sf-ink-3)}
@media (max-width:640px) {
  .sf-ts {gap:12px}
  .sf-ts-text {max-height:34vh}
  .sf-ts-text-history {max-height:26vh}
  .sf-ts-actions .sf-btn {flex:1 1 auto}
}
`;
