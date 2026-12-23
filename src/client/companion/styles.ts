export const homeStyles = `
.sf-hm { scrollbar-gutter:auto; }
.sf-hm-page {
  --sky:#65baca; --air:#d2eadd; --sun:#ffe2ad; --water:#246f7b; --horizon:#72c5c4;
  --ridge:#94b7b5;--ridge2:#548e99;--cloud:#fff6dd9c;--coast:#0b3640;--birds:#284650;--contour:#fffcdd;
  max-width:1640px; margin:auto; padding:var(--sf-pad); padding-top:16px;
}
.sf-root[data-theme=dark] .sf-hm-page {
  --sky:#08233b;--air:#24546c;--sun:#faac79;--water:#052337;--horizon:#44888e;
  --ridge:#39627b;--ridge2:#194055;--cloud:#eda68744;--coast:#f2fbff;--birds:#eedabc;--contour:#f6dec3;
}
.sf-hm-coast {position:relative;height:clamp(264px,min(31cqw,calc(var(--sf-height,800px)*.41)),428px);border-radius:15px;overflow:hidden;color:var(--coast);background:var(--sky)}
.sf-hm-coast::after {content:"";position:absolute;inset:0;background:linear-gradient(96deg,#e0f6f1bc 0%,#ebf8f33d 36%,transparent 55%);pointer-events:none}
.sf-root[data-theme=dark] .sf-hm-coast::after {background:linear-gradient(94deg,#041d32c9,#031b3330 38%,transparent 57%)}
.sf-sea {position:absolute;inset:0;width:100%;height:100%}
.sf-sea-stars {opacity:.24}
.sf-root[data-theme=dark] .sf-sea-stars {opacity:1}
.sf-sea-light {animation:sf-hm-shimmer 5s ease-in-out infinite alternate}
.sf-sea-beam {animation:sf-hm-sweep 9s ease-in-out infinite alternate;transform-origin:0 0}
.sf-sea-birds {animation:sf-hm-glide 14s ease-in-out infinite alternate}
@keyframes sf-hm-glide {to{transform:translate(33px,-10px)}}
@keyframes sf-hm-sweep {0%{opacity:.3;transform:rotate(-4deg)}60%{opacity:.9;transform:rotate(6deg)}100%{opacity:.3;transform:rotate(9deg)}}
@keyframes sf-hm-shimmer {to{opacity:.4;transform:translateX(3px)}}
@media (prefers-reduced-motion:reduce) {.sf-sea *{animation:none}}
.sf-hm-greeting {position:absolute;left:7.5%;top:39%;transform:translateY(-50%);z-index:1;width:41%;display:grid;gap:clamp(10px,1.3cqw,19px)}
.sf-hm-greeting h1 {font-size:clamp(34px,4cqw,62px);font-weight:700;line-height:1.18;letter-spacing:-.045em}
.sf-hm-date,.sf-hm-row,.sf-hm-line,.sf-hm-head,.sf-hm-attachment,.sf-hm-tools,.sf-hm-prompts,.sf-hm-greeting button,.sf-hm-model,.sf-hm-tools button,.sf-hm-prompts button,.sf-hm-desk strong {
 display:flex;align-items:center;gap:8px;
}
.sf-hm-date {font-size:12px;letter-spacing:.065em;font-weight:600}
.sf-hm-date i {height:1px;width:28px;background:currentColor;opacity:.6}
.sf-hm-greeting p,.sf-hm-greeting button {font-size:clamp(14px,1.4cqw,19px);font-weight:520}
.sf-hm-greeting button,.sf-hm-model,.sf-hm-tools button,.sf-hm-item {color:inherit;background:none;border:0;padding:0;text-align:left}
.sf-hm-greeting button {max-width:100%;overflow:hidden}
.sf-hm-greeting button:hover {text-decoration:underline;text-underline-offset:4px}
.sf-hm-greeting button span,.sf-hm-item span,.sf-hm-model span,.sf-hm-head>strong {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.sf-hm-body {position:relative;margin:-64px auto 0;width:86%;max-width:1100px}
.sf-hm-compose {position:relative;z-index:2;background:var(--sf-surface);padding:14px 16px 12px;border-radius:15px;border:1px solid var(--sf-border);box-shadow:0 8px 24px #12313a10,0 2px 4px #0c2a3205;flex:none}
.sf-hm-compose:focus-within {border-color:var(--sf-accent);box-shadow:0 0 0 3px var(--sf-zone-soft),0 8px 25px #12313a11}
.sf-hm-compose textarea.sf-textarea {background:none;box-shadow:none;outline:none;border:0;resize:none;font-size:15px;line-height:1.55;padding:0 2px;max-height:min(20vh,168px);scrollbar-gutter:auto}
.sf-hm-row {flex-wrap:wrap;min-width:0}
.sf-hm-compose .sf-hm-row {flex-wrap:nowrap;margin-top:10px}
.sf-hm-model {gap:7px;font-size:12px;font-weight:600;color:var(--sf-ink-2);max-width:56%;padding:5px 0}
.sf-hm-model i {flex:none;width:7px;height:7px;border-radius:50%;background:var(--sf-zone-accent-2);box-shadow:0 0 0 3px var(--sf-zone-soft);margin-left:4px}
.sf-hm-model:hover {color:var(--sf-accent)}
.sf-hm-privacy {font-size:11px;color:var(--sf-ink-3);padding-left:8px;border-left:1px solid var(--sf-border)}
.sf-hm-compose .sf-hm-row>.sf-btn {margin-left:auto;height:34px;border-radius:9px;padding-inline:15px}
.sf-hm-attachment {font-size:12px;padding:5px 8px 7px;margin-bottom:10px;border-radius:6px;background:var(--sf-zone-soft)}
.sf-hm-attachment button {margin-left:auto}
.sf-hm-prompts,.sf-hm-tools {justify-content:center;flex-wrap:wrap}
.sf-hm-body > .sf-hm-tools {margin-bottom:8px}
.sf-hm-prompts {margin:16px 0 28px;gap:10px}
.sf-hm-prompts button {padding:7px 14px;background:var(--sf-surface);border:1px solid var(--sf-border);border-radius:24px;font-size:12.5px;color:var(--sf-ink-2)}
.sf-hm-prompts svg,.sf-hm-desk strong svg {color:var(--sf-zone-accent)}
.sf-hm-prompts button:hover,.sf-hm-tools button:hover,.sf-hm-item:hover {background:var(--sf-zone-soft);color:var(--sf-accent)}
.sf-hm-prompts button:hover {border-color:var(--sf-zone-line)}
.sf-hm-inbox {margin:0 3px 24px;padding:14px 16px 6px;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface);box-shadow:0 6px 18px #12313a0b;min-width:0}
.sf-hm-inbox-head {display:flex;align-items:center;justify-content:space-between;gap:6px 14px;flex-wrap:wrap;padding-bottom:10px;border-bottom:1px solid var(--sf-border)}
.sf-hm-inbox-title {display:flex;align-items:center;gap:8px;margin:0;font-size:15px;font-weight:650;min-width:0}
.sf-hm-inbox-title svg {color:var(--sf-zone-accent);flex:none}
.sf-hm-inbox-count {flex:none;display:inline-flex;align-items:center;justify-content:center;min-width:22px;height:20px;padding:0 7px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font:600 11.5px var(--sf-font-mono)}
.sf-hm-inbox-hint {font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-inbox-list {list-style:none;margin:0;padding:0}
.sf-hm-suggestion {display:flex;flex-direction:column;gap:8px;padding:12px 2px 10px;min-width:0}
.sf-hm-suggestion+.sf-hm-suggestion {border-top:1px solid var(--sf-hairline)}
.sf-hm-suggestion-meta {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-suggestion-kind {flex:none;padding:1px 8px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font-size:11px;font-weight:650}
.sf-hm-suggestion-source {min-width:0;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--sf-ink-2);font-size:12px}
.sf-hm-suggestion-meta time {flex:none;font:11px var(--sf-font-mono);margin-left:auto}
.sf-hm-suggestion-text {margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.7;font-size:14px;display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden}
.sf-hm-suggestion-due {font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-suggestion-validity {align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:var(--sf-ink-2)}
.sf-hm-suggestion-validity .sf-input {width:auto;min-height:32px;padding:4px 8px}
.sf-hm-suggestion-actions {gap:8px;flex-wrap:wrap}
.sf-hm-suggestion-actions .sf-btn {min-height:32px}
.sf-hm-alerts {margin:0 3px 24px;padding:14px 16px 6px;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface);box-shadow:0 6px 18px #12313a0b;min-width:0}
.sf-hm-alert-list {list-style:none;margin:0;padding:0}
.sf-hm-alert {display:flex;align-items:center;gap:12px;padding:11px 2px;min-width:0}
.sf-hm-alert+.sf-hm-alert {border-top:1px solid var(--sf-hairline)}
.sf-hm-alert-main {display:flex;flex:1;flex-direction:column;gap:5px;min-width:0}
.sf-hm-alert-meta {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-alert-kind {flex:none;padding:1px 8px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font-size:11px;font-weight:650}
.sf-hm-alert[data-kind=error] .sf-hm-alert-kind {color:var(--sf-danger)}
.sf-hm-alert[data-kind=waiting_approval] .sf-hm-alert-kind {color:var(--sf-warn)}
.sf-hm-alert-priority {flex:none}
.sf-hm-alert-meta time {flex:none;font:11px var(--sf-font-mono)}
.sf-hm-alert-title {margin:0;font-size:13.5px;font-weight:560;line-height:1.55;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.sf-hm-alert>.sf-btn {flex:none;min-height:32px}
.sf-hm-alert-muted {flex:none;font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-alert-error {margin:6px 0 8px;font-size:12px;color:var(--sf-danger)}
.sf-hm-attention {margin:0 3px 24px;padding:14px 16px 6px;border:1px solid var(--sf-border);border-radius:14px;background:var(--sf-surface);box-shadow:0 6px 18px #12313a0b;min-width:0}
.sf-hm-attention-list {list-style:none;margin:0;padding:0;min-width:0}
.sf-hm-attention-item {display:flex;flex-direction:column;gap:5px;padding:11px 2px;min-width:0;max-width:100%}
.sf-hm-attention-item+.sf-hm-attention-item {border-top:1px solid var(--sf-hairline)}
.sf-hm-attention-meta {display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;font-size:11.5px;color:var(--sf-ink-3)}
.sf-hm-attention-priority {flex:none;padding:1px 8px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font-size:11px;font-weight:650}
.sf-hm-attention-priority[data-priority=urgent] {color:var(--sf-danger)}
.sf-hm-attention-priority[data-priority=high] {color:var(--sf-warn)}
.sf-hm-attention-decision {flex:none;font-size:11px;font-weight:650;color:var(--sf-warn)}
.sf-hm-attention-meta time {flex:none;font:11px var(--sf-font-mono)}
.sf-hm-attention-title {margin:0;font-size:13.5px;font-weight:560;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;min-width:0;max-width:100%}
.sf-hm-attention-summary {margin:0;font-size:12px;line-height:1.6;color:var(--sf-ink-3);white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;min-width:0;max-width:100%}
.sf-hm-desk {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5cqw;margin:0 3px 18px}
.sf-hm-desk section {min-width:0}
.sf-hm-desk .sf-hm-row {justify-content:space-between;padding-bottom:9px;border-bottom:1px solid var(--sf-border)}
.sf-hm-desk strong {font-size:15px}
.sf-hm-item {width:100%;display:flex;align-items:center;justify-content:space-between;flex:1;gap:16px;padding:12px 6px;min-height:42px;border-bottom:1px solid var(--sf-hairline);font-size:13.5px}
.sf-hm-item small {font:11.5px var(--sf-font-mono);color:var(--sf-ink-3);flex:none}
.sf-hm-item small[data-due=true] {color:var(--sf-warn)}
.sf-hm-empty {padding:24px 0;color:var(--sf-ink-3);line-height:1.9}
.sf-hm-tools {gap:5px}
.sf-hm-tools button {font-size:12.5px;white-space:nowrap;font-weight:540;color:var(--sf-ink-2);border-radius:8px;padding:7px 12px}
.sf-hm-room {height:100%;min-height:304px;display:flex;flex-direction:column;margin:auto;max-width:1000px;padding:12px var(--sf-pad) 20px}
.sf-hm-head {flex:none;gap:10px;border-bottom:1px solid var(--sf-border);padding-bottom:10px}
.sf-hm-head>strong {flex:1}
.sf-hm-flow {position:relative;min-height:90px;flex:1}
.sf-hm-log {height:100%;overflow:auto;scrollbar-gutter:stable;overscroll-behavior:contain}
.sf-hm-log>div {display:flex;flex-direction:column;align-items:flex-start;gap:23px;padding:24px 12px}
.sf-hm-msg {display:flex;min-width:0;max-width:92%;gap:8px;flex-direction:column;align-items:flex-start;font-size:14px;animation:sf-fade .18s}
.sf-hm-msg[data-own=true] {align-self:flex-end;align-items:flex-end;max-width:82%}
.sf-hm-msg[data-own=true]>.sf-hm-prose {padding:10px 15px;background:var(--sf-zone-soft);border-radius:14px 4px 14px 14px}
.sf-hm-msg>.sf-hm-line,.sf-hm-msg>small,.sf-hm-muted,.sf-hm-block p {font-size:12px;color:var(--sf-ink-3)}
.sf-hm-msg>.sf-hm-line strong {color:var(--sf-accent);font-weight:700;font-size:13px}
.sf-hm-line {flex-wrap:wrap;max-width:100%}
.sf-hm-msg .sf-hm-line button {padding:2px 6px;font-size:11px;color:var(--sf-ink-3);min-height:20px;background:none;border:0}
.sf-hm-prose {white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.85;max-width:100%;font-size:14px}
.sf-hm-proposal,.sf-hm-evidence {max-width:100%;width:480px;border-radius:9px;background:var(--sf-surface);border:1px solid var(--sf-border);padding:12px 14px;font-size:13px}
.sf-hm-proposal p {margin-block:8px;white-space:pre-wrap}
.sf-hm-evidence summary,.sf-hm-proposal strong {color:var(--sf-accent);font-weight:600}
.sf-hm-source {border-top:1px solid var(--sf-border);margin-top:10px;padding-top:10px}
.sf-hm-source p {margin-top:4px;white-space:pre-wrap;color:var(--sf-ink-2)}
.sf-hm-jump {position:absolute;bottom:8px;left:50%;transform:translateX(-50%);box-shadow:var(--sf-shadow-md)}
.sf-hm-wait {color:var(--sf-accent)}
.sf-modal-body>.sf-hm-room {width:100%;height:min(610px,calc(var(--sf-height,740px) - 170px));padding:0;flex-shrink:1}
.sf-hm-block {display:flex;flex-direction:column;gap:8px;align-items:flex-start;min-width:0}
.sf-hm-block label,.sf-hm-file {display:flex;gap:9px;flex-wrap:wrap;align-items:center;font-weight:600}
.sf-hm-block input {accent-color:var(--sf-accent)}
.sf-hm-block .sf-mono {font-size:12px;font-weight:400;color:var(--sf-ink-3)}
.sf-hm-error {color:var(--sf-danger);margin-right:auto}
.sf-hm-items {min-height:90px}
.sf-hm-items .sf-hm-row {flex-wrap:nowrap}
.sf-hm-items .sf-hm-item {flex-direction:column;align-items:stretch;gap:4px;padding:10px 6px}
.sf-hm-items .sf-hm-item span {display:block}
.sf-hm-items[aria-busy=true] {opacity:.55}
.sf-root[data-compact=true] .sf-hm-coast {height:200px}
.sf-root[data-compact=true] .sf-hm-greeting {gap:6px;top:36%}
.sf-root[data-compact=true] .sf-hm-greeting h1 {font-size:29px}
@container sf (max-width:820px) {
  .sf-root[data-theme=dark] .sf-hm-coast::after {background:linear-gradient(96deg,#041d32de,#031b33ab 48%,transparent 76%)}
  .sf-hm-body {width:94%}
  .sf-sea {width:866px;left:auto;right:clamp(-50px,calc(16% - 162px),0px)}
  .sf-hm-greeting {left:5%;width:49%}
  .sf-hm-head {flex-wrap:wrap;gap:4px}
  .sf-hm-head .sf-hm-tools {order:3;width:100%}
  .sf-hm-tools button {padding:5px 7px;font-size:12px;gap:4px}
  .sf-hm-prompts {gap:5px;margin:12px 0 18px}
  .sf-hm-prompts button {padding:6px 8px}
  .sf-hm-suggestion-meta time {margin-left:0}
}
@container sf (max-width:600px) {
  .sf-hm-body {width:95%;margin-top:-42px}
  .sf-hm-greeting {width:73%;left:6%}
  .sf-hm-greeting p,.sf-hm-greeting button {max-width:83%}
  .sf-hm-greeting h1 {font-size:28px}
  .sf-hm-desk {grid-template-columns:minmax(0,1fr);gap:18px}
  .sf-hm-coast {height:225px}
  .sf-sea {width:738px;left:auto;right:clamp(-87px,calc(16% - 138px),0px)}
  .sf-hm-tools {gap:2px}
  .sf-hm-prompts {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}
  .sf-hm-prompts button {font-size:12px;justify-content:center;gap:6px}
  .sf-hm-privacy {display:none}
  .sf-hm-compose {padding:12px}
  .sf-hm-msg {max-width:98%}
  .sf-hm-log>div {padding:14px 4px}
  .sf-hm-item {font-size:12.5px;gap:6px}
  .sf-hm-item small {font-size:10px}
  .sf-hm-inbox {padding:12px 12px 4px;margin-bottom:18px}
  .sf-hm-suggestion-actions .sf-btn {flex:1 1 auto}
  .sf-hm-alerts {padding:12px 12px 4px;margin-bottom:18px}
  .sf-hm-alert {align-items:flex-start;flex-wrap:wrap}
  .sf-hm-alert>.sf-btn {margin-left:auto}
  .sf-hm-attention {padding:12px 12px 4px;margin-bottom:18px}
}
@container sf (max-width:430px) {
  .sf-hm-tools {flex-wrap:nowrap;justify-content:flex-start;overflow-x:auto;max-width:100%;padding-bottom:2px;scrollbar-width:thin}
}
`;

/** Read-only provenance panel and audit-ledger center (shares the home style vars). */
export const provenanceStyles = `
.sf-prov {margin-top:12px;border:1px solid var(--sf-border);border-radius:10px;padding:10px 12px;background:var(--sf-surface);min-width:0;font-size:12.5px;line-height:1.6}
.sf-prov-head {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sf-prov-head strong {font-size:13px;font-weight:650}
.sf-prov-sub {margin:4px 0 0;color:var(--sf-ink-3);font-size:11.5px}
.sf-prov-counts {list-style:none;display:flex;flex-wrap:wrap;gap:4px 12px;margin:8px 0 0;padding:0}
.sf-prov-counts li {display:inline-flex;align-items:baseline;gap:4px;color:var(--sf-ink-2)}
.sf-prov-counts strong {font:600 12px var(--sf-font-mono)}
.sf-prov-section {margin-top:10px}
.sf-prov-section h4 {margin:0 0 4px;font-size:12.5px;font-weight:650}
.sf-prov-nodes {list-style:none;margin:0;padding:0;min-width:0}
.sf-prov-node {display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap;padding:5px 0;border-top:1px solid var(--sf-hairline);min-width:0}
.sf-prov-node:first-child {border-top:0}
.sf-prov-node-kind {flex:none;padding:1px 7px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font-size:11px}
.sf-prov-node-id {font:11.5px var(--sf-font-mono);overflow-wrap:anywhere;min-width:0}
.sf-prov-node-status,.sf-prov-node-via {flex:none;color:var(--sf-ink-3);font:11px var(--sf-font-mono)}
.sf-prov-note {margin:4px 0 0;color:var(--sf-ink-3);font-size:11.5px}
.sf-prov-warning {margin:4px 0 0;color:var(--sf-warn);font-size:11.5px;font-weight:550}
.sf-prov-impact-list {list-style:none;margin:4px 0 0;padding:0}
.sf-prov-impact {padding:2px 0;color:var(--sf-ink-2)}
.sf-prov-muted {color:var(--sf-ink-3);font-size:11.5px}
.sf-prov-error {color:var(--sf-danger);font-size:12px}
.sf-prov-actions {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sf-prov-audits {list-style:none;margin:4px 0 0;padding:0}
.sf-prov-audit {padding:4px 0;border-top:1px solid var(--sf-hairline);color:var(--sf-ink-2)}
.sf-prov-audit:first-child {border-top:0}
.sf-audit {display:flex;flex-direction:column;gap:14px;font-size:13px;line-height:1.6;min-width:0}
.sf-audit-lead {margin:0;color:var(--sf-ink-3);font-size:12px}
.sf-audit-section {border:1px solid var(--sf-border);border-radius:12px;padding:12px 14px;background:var(--sf-surface);min-width:0}
.sf-audit-head {display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sf-audit-head h3 {margin:0;font-size:15px}
.sf-audit-hint {color:var(--sf-ink-3);font-size:11.5px}
.sf-audit-actions {display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}
.sf-audit-error {margin-top:8px;color:var(--sf-danger);font-size:12.5px}
.sf-audit-empty {margin-top:8px;color:var(--sf-ink-3);font-size:12.5px}
.sf-audit-count {margin-top:8px;color:var(--sf-ink-2);font-size:12px}
.sf-audit-list {list-style:none;margin:8px 0 0;padding:0;min-width:0}
.sf-audit-item {border-top:1px solid var(--sf-hairline);padding:9px 0;min-width:0}
.sf-audit-item:first-child {border-top:0}
.sf-audit-row-head {display:flex;align-items:center;gap:6px 8px;flex-wrap:wrap}
.sf-audit-tag {flex:none;padding:1px 7px;border-radius:999px;background:var(--sf-zone-soft);color:var(--sf-accent);font-size:11px}
.sf-audit-grid {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px 12px;margin:5px 0 0}
.sf-audit-grid > div {display:flex;gap:5px;min-width:0}
.sf-audit-grid dt {flex:none;color:var(--sf-ink-3);font-size:11px}
.sf-audit-grid dd {margin:0;overflow-wrap:anywhere;min-width:0}
.sf-audit-warn {color:var(--sf-warn);font-weight:550;overflow-wrap:anywhere}
.sf-audit-partial {color:var(--sf-danger);font-weight:600}
.sf-audit-filters {display:flex;align-items:flex-end;gap:8px 10px;flex-wrap:wrap;margin-top:8px}
.sf-audit-field {display:flex;flex-direction:column;gap:2px;font-size:11.5px;color:var(--sf-ink-3)}
.sf-audit-field .sf-input,.sf-audit-field select {font-size:12.5px;min-height:30px;padding:3px 6px}
.sf-audit-provenance {margin-top:8px}
.sf-audit-sub {margin-top:8px}
.sf-audit-sub h4 {margin:0 0 4px;font-size:12.5px;font-weight:650}
@media (max-width:640px) {
  .sf-audit-grid {grid-template-columns:minmax(0,1fr)}
}
`;
