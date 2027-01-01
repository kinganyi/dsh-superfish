import { selfStyles } from "./self-styles.ts";

/**
 * Tool-capability owner center styles: reuses the self-dossier modal primitives and adds the
 * capability card, configuration form and read-only history/audit list layout. Long user-facing
 * text wraps (`pre-wrap`) and the grid collapses to one column on narrow screens.
 */
export const toolCapabilitiesStyles = `${selfStyles}
.sf-cap {display:flex;flex-direction:column;gap:16px;min-width:0}
.sf-cap-empty-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.75;color:var(--sf-ink)}
.sf-cap-notice {box-sizing:border-box;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:10px;padding:12px 12px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.65;font-weight:600;color:var(--sf-ink)}
.sf-cap-list {display:flex;flex-direction:column;gap:16px;min-width:0}
.sf-cap-card {display:flex;flex-direction:column;gap:12px;border:1px solid var(--sf-border);border-radius:12px;padding:16px 16px;background:var(--sf-surface);min-width:0}
.sf-cap-title-row {display:flex;flex-wrap:wrap;align-items:center;gap:8px 8px}
.sf-cap-title {margin:0;font-size:16px;font-weight:700;color:var(--sf-ink);overflow-wrap:anywhere}
.sf-cap-desc {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.7;color:var(--sf-ink-2)}
.sf-cap-facts {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 16px;margin:0}
.sf-cap-facts>div {min-width:0;border-left:2px solid var(--sf-hairline);padding-left:8px}
.sf-cap-facts dt {font-size:15px;font-weight:650;color:var(--sf-ink-3);letter-spacing:.02em;margin-bottom:4px}
.sf-cap-facts dd {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;color:var(--sf-ink)}
.sf-cap-form {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 16px;border-top:1px solid var(--sf-hairline);padding-top:12px;min-width:0}
.sf-cap-field {display:flex;flex-direction:column;gap:4px;min-width:0}
.sf-cap-field-wide {grid-column:1/-1}
.sf-cap-field-label {display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:15px;font-weight:650;color:var(--sf-ink-2)}
.sf-cap-field-label small {font-weight:400;color:var(--sf-ink-3);font-size:15px;white-space:nowrap}
.sf-cap-input {box-sizing:border-box;width:100%;border:1px solid var(--sf-border);border-radius:8px;padding:8px 8px;background:var(--sf-surface);color:var(--sf-ink);font:inherit;font-size:15px;line-height:1.55}
.sf-cap-input:is(:focus,:focus-visible),.sf-cap-card .sf-self-textarea:is(:focus,:focus-visible) {outline:none;border-color:var(--sf-focus-ring,var(--sf-btn-primary-bg,#075c63));box-shadow:0 0 0 2px var(--sf-focus-halo,rgba(7,92,99,0.18))}
.sf-cap-input:disabled,.sf-cap-card .sf-self-textarea:disabled {opacity:.65}
.sf-cap-check {display:flex;align-items:flex-start;gap:8px;font-size:15px;line-height:1.55;color:var(--sf-ink-2);cursor:pointer}
.sf-cap-check input {margin:4px 0 0;flex:none}
.sf-cap-check input:disabled {cursor:not-allowed}
.sf-cap-check strong {font-weight:650;color:var(--sf-ink)}
.sf-cap-hint {display:block;margin:0;font-size:15px;line-height:1.55;color:var(--sf-ink-3);overflow-wrap:anywhere}
.sf-cap-expiry-row {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-cap-expiry-row .sf-cap-input {flex:1 1 180px;min-width:0}
.sf-cap-actions {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-cap-details {margin-top:4px;min-width:0}
.sf-cap-details>summary {cursor:pointer;font-size:15px;font-weight:600;color:var(--sf-ink-2);user-select:none;width:fit-content}
.sf-cap-details>summary:hover {color:var(--sf-accent)}
.sf-cap-details[open]>summary {margin-bottom:8px}
.sf-cap-details-body {display:flex;flex-direction:column;gap:8px;min-width:0}
.sf-cap-history-list {list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px;min-width:0}
.sf-cap-history-list li {display:flex;flex-direction:column;gap:4px;border-top:1px solid var(--sf-hairline);padding-top:8px;min-width:0;font-size:15px;line-height:1.55;color:var(--sf-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
.sf-cap-history-list li:first-child {border-top:0;padding-top:0}
.sf-cap-history-head {display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px}
.sf-cap-history-head strong {font-weight:650;color:var(--sf-ink)}
.sf-cap-history-head time {margin-left:auto;font-size:15px;color:var(--sf-ink-3)}
.sf-cap-history-note {white-space:pre-wrap;overflow-wrap:anywhere}
.sf-cap-pager {display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
.sf-cap-pager>span {font-size:15px;color:var(--sf-ink-3)}
.sf-cap-pager>div {display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
.sf-cap-test {display:flex;flex-direction:column;gap:8px;border-top:1px solid var(--sf-hairline);padding-top:12px;min-width:0}
.sf-cap-test-row {display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}
.sf-cap-test-row .sf-cap-hint {flex:1 1 240px}
.sf-cap-confirm {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:10px;padding:12px 12px;min-width:0}
.sf-cap-confirm-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.65;font-weight:650;color:var(--sf-ink)}
.sf-cap-test-result {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-border);border-radius:10px;padding:12px 12px;background:var(--sf-surface);min-width:0}
.sf-cap-output {margin:0;padding:8px 12px;border-radius:8px;background:var(--sf-zone-soft);color:var(--sf-ink);font-size:15px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.sf-cap-grant-section {border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 16px;display:flex;flex-direction:column;gap:12px;min-width:0}
.sf-cap-grant-notice {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;line-height:1.65;color:var(--sf-ink-2)}
.sf-cap-grant-list {list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:12px;min-width:0}
.sf-cap-grant-item {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-border);border-radius:10px;padding:12px 12px;background:var(--sf-surface);min-width:0}
.sf-cap-grant-head {display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px}
.sf-cap-grant-head strong {font-size:15px;font-weight:700;color:var(--sf-ink);overflow-wrap:anywhere}
.sf-cap-grant-head time {margin-left:auto;font-size:15px;color:var(--sf-ink-3)}
.sf-cap-grant-facts {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px 16px;margin:0}
.sf-cap-grant-facts>div {min-width:0;border-left:2px solid var(--sf-hairline);padding-left:8px}
.sf-cap-grant-facts dt {font-size:15px;font-weight:650;color:var(--sf-ink-3);margin-bottom:4px}
.sf-cap-grant-facts dd {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:15px;color:var(--sf-ink)}
.sf-cap-grant-countdown {font-variant-numeric:tabular-nums;font-weight:650}
.sf-cap-loop {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 16px;min-width:0}
.sf-cap-loop .sf-cap-title {font-size:15px}
.sf-cap-carrier {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 16px;min-width:0}
.sf-cap-carrier .sf-cap-title {font-size:15px}
.sf-cap-carrier .sf-cap-facts {grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px;border-top:1px solid var(--sf-hairline);padding-top:12px}
.sf-cap-carrier .sf-cap-facts dd {font-size:15px}
.sf-cap-runtime .sf-cap-facts {grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 16px;border-top:1px solid var(--sf-hairline);padding-top:12px}
.sf-cap-runtime .sf-cap-facts dd {font-size:15px}
@media (max-width:680px) {
  .sf-cap-facts,.sf-cap-form {grid-template-columns:minmax(0,1fr)}
  .sf-cap-runtime .sf-cap-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-carrier .sf-cap-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-grant-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-card {padding:12px}
}
`;
