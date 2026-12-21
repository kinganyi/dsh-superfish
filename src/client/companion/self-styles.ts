export const selfStyles = `
.sf-self {display:flex;flex-direction:column;gap:16px;font-size:13px;color:var(--sf-ink);line-height:1.6}
.sf-self h3 {margin:0;font-size:15px;font-weight:700;color:var(--sf-ink)}
.sf-self p {margin:0}
.sf-self-muted {color:var(--sf-ink-3);font-size:12px}
.sf-self-section {display:flex;flex-direction:column;gap:10px;border:1px solid var(--sf-border);border-radius:12px;padding:14px 16px;background:var(--sf-surface);min-width:0}
.sf-self-section-head {display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
.sf-self-summary {display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;color:var(--sf-ink-2);font-size:12.5px}
.sf-self-pill {display:inline-flex;align-items:center;padding:1px 8px;border-radius:99px;border:1px solid var(--sf-border);background:var(--sf-surface-well,transparent);font-size:11.5px;font-weight:600;color:var(--sf-ink-2);white-space:nowrap}
.sf-self-pill[data-status=active] {color:var(--sf-ok);border-color:var(--sf-ok-border,var(--sf-border))}
.sf-self-pill[data-status=draft] {color:var(--sf-accent);border-color:var(--sf-zone-line);background:var(--sf-zone-soft)}
.sf-self-pill[data-status=proposed] {color:var(--sf-accent);border-color:var(--sf-zone-line)}
.sf-self-pill[data-status=rejected] {color:var(--sf-danger)}
.sf-self-constitution {margin:0;padding-left:20px;display:flex;flex-direction:column;gap:9px}
.sf-self-constitution li::marker {color:var(--sf-ink-3);font-weight:600}
.sf-self-constitution strong {font-weight:650;color:var(--sf-ink)}
.sf-self-constitution p {margin-top:2px;color:var(--sf-ink-3);font-size:12.5px;line-height:1.65}
.sf-self-content {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 16px;margin:0}
.sf-self-content>div {min-width:0;border-left:2px solid var(--sf-hairline);padding-left:10px}
.sf-self-content dt {font-size:11.5px;font-weight:650;color:var(--sf-ink-3);letter-spacing:.02em;margin-bottom:2px}
.sf-self-content dd {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:13px;color:var(--sf-ink)}
.sf-self-form {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 14px}
.sf-self-field {display:flex;flex-direction:column;gap:5px;min-width:0}
.sf-self-field-label {display:flex;align-items:baseline;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:650;color:var(--sf-ink-2)}
.sf-self-field-label small {font-weight:400;color:var(--sf-ink-3);font-size:11px;white-space:nowrap}
.sf-self-textarea {width:100%;box-sizing:border-box;min-height:88px;resize:vertical;border:1px solid var(--sf-border);border-radius:9px;padding:8px 10px;background:var(--sf-surface);color:var(--sf-ink);font:inherit;font-size:13px;line-height:1.65}
.sf-self-textarea:focus {outline:none;border-color:var(--sf-accent);box-shadow:0 0 0 3px var(--sf-zone-soft)}
.sf-self-textarea:disabled {opacity:.65}
.sf-self-actions {display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.sf-self-confirm {display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;border:1px solid var(--sf-zone-line);background:var(--sf-zone-soft);border-radius:10px;padding:10px 12px}
.sf-self-confirm strong {font-weight:650}
.sf-self-confirm .sf-self-actions {margin-left:auto}
.sf-self-error {color:var(--sf-danger);font-size:12.5px;font-weight:550;white-space:pre-wrap}
.sf-self-notice {color:var(--sf-ok);font-size:12.5px;font-weight:550;white-space:pre-wrap}
.sf-self-item {display:flex;flex-direction:column;gap:7px;border-top:1px solid var(--sf-hairline);padding-top:11px;min-width:0}
.sf-self-item:first-child {border-top:0;padding-top:0}
.sf-self-item-head {display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;font-size:12.5px;color:var(--sf-ink-2)}
.sf-self-item-head strong {font-weight:650;color:var(--sf-ink)}
.sf-self-item-head .sf-self-actions {margin-left:auto}
.sf-self-item details {min-width:0}
.sf-self-item summary {cursor:pointer;font-size:12px;color:var(--sf-ink-3);user-select:none;width:fit-content}
.sf-self-item summary:hover {color:var(--sf-accent)}
.sf-self-item details[open] summary {margin-bottom:8px}
.sf-self-empty {color:var(--sf-ink-3);font-size:12.5px}
.sf-self-loading {padding:24px 6px;color:var(--sf-ink-3);text-align:center}
@media (max-width:640px) {
  .sf-self-form,.sf-self-content {grid-template-columns:minmax(0,1fr)}
}
`;
