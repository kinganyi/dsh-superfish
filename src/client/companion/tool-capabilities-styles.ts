import { selfStyles } from "./self-styles.ts";

/**
 * Tool-capability owner center styles: reuses the self-dossier modal primitives and adds the
 * capability card, configuration form and read-only history/audit list layout. Long user-facing
 * text wraps (`pre-wrap`) and the grid collapses to one column on narrow screens.
 */
export const toolCapabilitiesStyles = `${selfStyles}
.sf-cap {display:flex;flex-direction:column;gap:14px;min-width:0}
.sf-cap-empty-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13.5px;line-height:1.75;color:var(--sf-ink)}
.sf-cap-notice {box-sizing:border-box;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:10px;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.65;font-weight:600;color:var(--sf-ink)}
.sf-cap-list {display:flex;flex-direction:column;gap:14px;min-width:0}
.sf-cap-card {display:flex;flex-direction:column;gap:11px;border:1px solid var(--sf-border);border-radius:12px;padding:14px 16px;background:var(--sf-surface);min-width:0}
.sf-cap-title-row {display:flex;flex-wrap:wrap;align-items:center;gap:6px 9px}
.sf-cap-title {margin:0;font-size:15.5px;font-weight:700;color:var(--sf-ink);overflow-wrap:anywhere}
.sf-cap-desc {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.7;color:var(--sf-ink-2)}
.sf-cap-facts {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px 16px;margin:0}
.sf-cap-facts>div {min-width:0;border-left:2px solid var(--sf-hairline);padding-left:9px}
.sf-cap-facts dt {font-size:11.5px;font-weight:650;color:var(--sf-ink-3);letter-spacing:.02em;margin-bottom:2px}
.sf-cap-facts dd {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;color:var(--sf-ink)}
.sf-cap-form {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 14px;border-top:1px solid var(--sf-hairline);padding-top:12px;min-width:0}
.sf-cap-field {display:flex;flex-direction:column;gap:5px;min-width:0}
.sf-cap-field-wide {grid-column:1/-1}
.sf-cap-field-label {display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:650;color:var(--sf-ink-2)}
.sf-cap-field-label small {font-weight:400;color:var(--sf-ink-3);font-size:11px;white-space:nowrap}
.sf-cap-input {box-sizing:border-box;width:100%;border:1px solid var(--sf-border);border-radius:8px;padding:7px 9px;background:var(--sf-surface);color:var(--sf-ink);font:inherit;font-size:13px;line-height:1.55}
.sf-cap-input:focus,.sf-cap-card .sf-self-textarea:focus {outline:none;border-color:var(--sf-accent);box-shadow:0 0 0 3px var(--sf-zone-soft)}
.sf-cap-input:disabled,.sf-cap-card .sf-self-textarea:disabled {opacity:.65}
.sf-cap-check {display:flex;align-items:flex-start;gap:8px;font-size:12.5px;line-height:1.55;color:var(--sf-ink-2);cursor:pointer}
.sf-cap-check input {margin:3px 0 0;flex:none}
.sf-cap-check input:disabled {cursor:not-allowed}
.sf-cap-check strong {font-weight:650;color:var(--sf-ink)}
.sf-cap-hint {display:block;margin:0;font-size:12px;line-height:1.55;color:var(--sf-ink-3);overflow-wrap:anywhere}
.sf-cap-expiry-row {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-cap-expiry-row .sf-cap-input {flex:1 1 180px;min-width:0}
.sf-cap-actions {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-cap-details {margin-top:2px;min-width:0}
.sf-cap-details>summary {cursor:pointer;font-size:12.5px;font-weight:600;color:var(--sf-ink-2);user-select:none;width:fit-content}
.sf-cap-details>summary:hover {color:var(--sf-accent)}
.sf-cap-details[open]>summary {margin-bottom:8px}
.sf-cap-details-body {display:flex;flex-direction:column;gap:8px;min-width:0}
.sf-cap-history-list {list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:9px;min-width:0}
.sf-cap-history-list li {display:flex;flex-direction:column;gap:3px;border-top:1px solid var(--sf-hairline);padding-top:8px;min-width:0;font-size:12.5px;line-height:1.55;color:var(--sf-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
.sf-cap-history-list li:first-child {border-top:0;padding-top:0}
.sf-cap-history-head {display:flex;flex-wrap:wrap;align-items:center;gap:5px 10px}
.sf-cap-history-head strong {font-weight:650;color:var(--sf-ink)}
.sf-cap-history-head time {margin-left:auto;font-size:11.5px;color:var(--sf-ink-3)}
.sf-cap-history-note {white-space:pre-wrap;overflow-wrap:anywhere}
.sf-cap-pager {display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:space-between}
.sf-cap-pager>span {font-size:12px;color:var(--sf-ink-3)}
.sf-cap-pager>div {display:flex;gap:8px;flex-wrap:wrap;margin-left:auto}
.sf-cap-test {display:flex;flex-direction:column;gap:9px;border-top:1px solid var(--sf-hairline);padding-top:11px;min-width:0}
.sf-cap-test-row {display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}
.sf-cap-test-row .sf-cap-hint {flex:1 1 240px}
.sf-cap-confirm {display:flex;flex-direction:column;gap:9px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:10px;padding:11px 12px;min-width:0}
.sf-cap-confirm-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;line-height:1.65;font-weight:650;color:var(--sf-ink)}
.sf-cap-test-result {display:flex;flex-direction:column;gap:7px;border:1px solid var(--sf-border);border-radius:10px;padding:10px 12px;background:var(--sf-surface);min-width:0}
.sf-cap-output {margin:0;padding:9px 10px;border-radius:8px;background:var(--sf-zone-soft);color:var(--sf-ink);font-size:12px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.sf-cap-grant-section {border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 14px;display:flex;flex-direction:column;gap:10px;min-width:0}
.sf-cap-grant-notice {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.65;color:var(--sf-ink-2)}
.sf-cap-grant-list {list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px;min-width:0}
.sf-cap-grant-item {display:flex;flex-direction:column;gap:8px;border:1px solid var(--sf-border);border-radius:10px;padding:10px 12px;background:var(--sf-surface);min-width:0}
.sf-cap-grant-head {display:flex;flex-wrap:wrap;align-items:center;gap:5px 10px}
.sf-cap-grant-head strong {font-size:14px;font-weight:700;color:var(--sf-ink);overflow-wrap:anywhere}
.sf-cap-grant-head time {margin-left:auto;font-size:11.5px;color:var(--sf-ink-3)}
.sf-cap-grant-facts {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:7px 14px;margin:0}
.sf-cap-grant-facts>div {min-width:0;border-left:2px solid var(--sf-hairline);padding-left:8px}
.sf-cap-grant-facts dt {font-size:11.5px;font-weight:650;color:var(--sf-ink-3);margin-bottom:2px}
.sf-cap-grant-facts dd {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;color:var(--sf-ink)}
.sf-cap-grant-countdown {font-variant-numeric:tabular-nums;font-weight:650}
.sf-cap-loop {display:flex;flex-direction:column;gap:9px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 14px;min-width:0}
.sf-cap-loop .sf-cap-title {font-size:14.5px}
.sf-cap-carrier {display:flex;flex-direction:column;gap:9px;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:12px;padding:12px 14px;min-width:0}
.sf-cap-carrier .sf-cap-title {font-size:14.5px}
.sf-cap-carrier .sf-cap-facts {grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px;border-top:1px solid var(--sf-hairline);padding-top:10px}
.sf-cap-carrier .sf-cap-facts dd {font-size:12px}
.sf-cap-runtime .sf-cap-facts {grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px;border-top:1px solid var(--sf-hairline);padding-top:10px}
.sf-cap-runtime .sf-cap-facts dd {font-size:12px}
@media (max-width:680px) {
  .sf-cap-facts,.sf-cap-form {grid-template-columns:minmax(0,1fr)}
  .sf-cap-runtime .sf-cap-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-carrier .sf-cap-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-grant-facts {grid-template-columns:minmax(0,1fr)}
  .sf-cap-card {padding:12px}
}
`;
