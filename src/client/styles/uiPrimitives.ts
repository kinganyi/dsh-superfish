/**
 * Unified UI primitive styles (`src/client/styles/uiPrimitives.ts`).
 *
 * Single CSS source for `.sf-ui-*` field / input / textarea / button / switch /
 * tabs primitives and the `SfDialog` `data-sf-archetype` layout rules. Appended
 * to the surface style bundle in `src/client/platform/surface-styles.ts` so
 * portal dialogs (which call `acquireSurfaceStyles`) receive the same rules.
 *
 * Hard rules encoded here and enforced by `uiPrimitivesCssViolations`:
 * - colours/geometry only through `var(--sf-*)` tokens (no raw hex, no rgb()/hsl());
 * - no important overrides;
 * - visible type only on the 15 / 16 / 18 / 20px scale;
 * - new primitives use isolated `.sf-ui-*` class names, never the legacy
 *   `.sf-textarea` (which carries `field-sizing: content`);
 * - `.sf-ui-textarea` explicitly declares `field-sizing: normal`;
 * - no motion declarations here (all transitions/animations live in motion.ts).
 */
export const UI_PRIMITIVES_CSS = `
/* --- SfField --- */
.sf-ui-field {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
}
.sf-ui-field[data-layout="inline"] {
  flex-direction: row;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
.sf-ui-field-label {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  max-width: 100%;
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--sf-ink);
}
.sf-ui-field-required {
  flex: none;
  color: var(--sf-danger);
  font-size: 15px;
  line-height: 22px;
  font-weight: 600;
}
.sf-ui-field-control {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.sf-ui-field[data-layout="inline"] .sf-ui-field-control {
  flex: 1 1 200px;
}
.sf-ui-field-hint,
.sf-ui-field-error {
  font-size: 15px;
  line-height: 22px;
  overflow-wrap: anywhere;
}
.sf-ui-field-hint {
  color: var(--sf-ink-2);
}
.sf-ui-field-error {
  color: var(--sf-danger);
}

/* --- SfInput --- */
.sf-ui-input {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 36px;
  margin: 0;
  padding: 6px 12px;
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface-well);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 16px;
  line-height: 22px;
  appearance: none;
}
.sf-ui-input::placeholder,
.sf-ui-textarea::placeholder {
  color: var(--sf-ink-2);
  opacity: 1;
}
.sf-ui-input:hover:not(:disabled),
.sf-ui-textarea:hover:not(:disabled) {
  border-color: var(--sf-border-strong);
}
.sf-ui-input:focus,
.sf-ui-textarea:focus {
  outline: none;
  border-color: var(--sf-focus-ring);
  box-shadow: 0 0 0 3px var(--sf-focus-halo);
}
.sf-ui-input[aria-invalid="true"],
.sf-ui-textarea[aria-invalid="true"] {
  border-color: var(--sf-danger);
}
.sf-ui-input[aria-invalid="true"]:focus,
.sf-ui-textarea[aria-invalid="true"]:focus {
  border-color: var(--sf-danger);
  box-shadow: 0 0 0 3px var(--sf-danger-soft);
}
.sf-ui-input:disabled,
.sf-ui-textarea:disabled {
  opacity: 0.55;
  cursor: not-allowed;
  background: var(--sf-surface-subtle);
}

/* --- SfTextarea: never the legacy textarea class. --- */
.sf-ui-textarea {
  display: block;
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  min-height: 44px;
  margin: 0;
  padding: 8px 12px;
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface-well);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 16px;
  line-height: 22px;
  resize: none;
  field-sizing: normal;
  overflow-y: hidden;
}

/* --- SfButton (one primary call-to-action per form only). --- */
.sf-ui-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  box-sizing: border-box;
  min-height: 36px;
  margin: 0;
  padding: 6px 14px;
  border: 1px solid var(--sf-border);
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface);
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 1.2;
  font-weight: 500;
  vertical-align: middle;
  white-space: nowrap;
  cursor: pointer;
  appearance: none;
  text-decoration: none;
}
.sf-ui-btn:hover:not(:disabled) {
  background: var(--sf-surface-hover);
}
.sf-ui-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sf-ui-btn-secondary {
  background: var(--sf-surface);
  color: var(--sf-ink);
  border-color: var(--sf-border);
}
.sf-ui-btn-secondary:hover:not(:disabled) {
  background: var(--sf-surface-hover);
}
.sf-ui-btn-primary {
  background: var(--sf-btn-primary-bg);
  color: var(--sf-btn-primary-fg);
  border-color: var(--sf-btn-primary-bg);
  font-weight: 600;
}
.sf-ui-btn-primary:hover:not(:disabled) {
  background: var(--sf-btn-primary-hover-bg);
  border-color: var(--sf-btn-primary-hover-bg);
  color: var(--sf-btn-primary-fg);
}
.sf-ui-btn-ghost {
  background: transparent;
  color: var(--sf-ink-2);
  border-color: transparent;
}
.sf-ui-btn-ghost:hover:not(:disabled) {
  background: var(--sf-surface-subtle);
  color: var(--sf-ink);
}
.sf-ui-btn-danger {
  background: var(--sf-surface);
  color: var(--sf-danger);
  border-color: var(--sf-danger-border);
}
.sf-ui-btn-danger:hover:not(:disabled) {
  background: var(--sf-danger-soft);
  border-color: var(--sf-danger);
  color: var(--sf-danger);
}
.sf-ui-btn-sm {
  min-height: 30px;
  padding: 4px 10px;
}
.sf-ui-btn-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  line-height: 1.2;
}
.sf-ui-btn svg,
.sf-ui-btn-icon svg {
  display: block;
  flex: none;
}
.sf-ui-btn-label {
  display: inline-flex;
  align-items: center;
  line-height: 1.2;
  min-width: 0;
}
.sf-ui-spinner {
  display: inline-block;
  flex: none;
  box-sizing: border-box;
  width: 14px;
  height: 14px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
}

/* --- SfSwitch --- */
.sf-ui-switch {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  color: var(--sf-ink);
  font-family: var(--sf-font-sans);
}
.sf-ui-switch-control {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  align-self: flex-start;
  max-width: 100%;
  margin: 0;
  padding: 4px 0;
  border: 0;
  border-radius: var(--sf-r-ctrl);
  background: transparent;
  color: inherit;
  font-family: var(--sf-font-sans);
  text-align: left;
  cursor: pointer;
}
.sf-ui-switch-control:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sf-ui-switch-track {
  position: relative;
  display: inline-block;
  flex: none;
  width: 36px;
  height: 20px;
  border-radius: 999px;
  background: var(--sf-border-strong);
}
.sf-ui-switch-control[aria-checked="true"] .sf-ui-switch-track {
  background: var(--sf-btn-primary-bg);
}
.sf-ui-switch-thumb {
  position: absolute;
  top: 1px;
  left: 1px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
  transform: translateX(0);
}
.sf-ui-switch-control[aria-checked="true"] .sf-ui-switch-thumb {
  transform: translateX(16px);
}
.sf-ui-switch-text {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.sf-ui-switch-label {
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  color: var(--sf-ink);
  overflow-wrap: anywhere;
}
.sf-ui-switch-description {
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow-wrap: anywhere;
}
.sf-ui-switch-reason {
  padding-left: 46px;
  font-size: 15px;
  line-height: 22px;
  color: var(--sf-ink-2);
  overflow-wrap: anywhere;
}

/* --- SfTabs --- */
.sf-ui-tabs {
  display: block;
  min-width: 0;
  width: 100%;
  font-family: var(--sf-font-sans);
}
.sf-ui-tabs-track {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  max-width: 100%;
  overflow-x: auto;
  scrollbar-width: thin;
}
.sf-ui-tabs-underline .sf-ui-tabs-track {
  border-bottom: 1px solid var(--sf-hairline);
}
.sf-ui-tabs-pill .sf-ui-tabs-track {
  display: inline-flex;
  padding: 3px;
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface-well);
}
.sf-ui-tab {
  position: relative;
  z-index: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  flex: none;
  min-height: 36px;
  margin: 0;
  padding: 6px 12px;
  border: 0;
  border-radius: var(--sf-r-ctrl);
  background: transparent;
  color: var(--sf-ink-2);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 22px;
  font-weight: 500;
  white-space: nowrap;
  cursor: pointer;
}
.sf-ui-tab:hover:not(:disabled) {
  color: var(--sf-ink);
  background: var(--sf-surface-subtle);
}
.sf-ui-tab[aria-selected="true"] {
  color: var(--sf-ink);
  font-weight: 600;
}
.sf-ui-tabs-pill .sf-ui-tab[aria-selected="true"]:hover:not(:disabled) {
  background: transparent;
}
.sf-ui-tab:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}
.sf-ui-tab-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--sf-surface-well);
  color: var(--sf-ink-2);
  font-size: 15px;
  line-height: 20px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}
.sf-ui-tab[aria-selected="true"] .sf-ui-tab-count {
  background: var(--sf-accent-soft);
  color: var(--sf-ink);
}
.sf-ui-tab-indicator {
  position: absolute;
  left: 0;
  bottom: 0;
  z-index: 0;
  width: 0;
  height: 2px;
  border-radius: 999px;
  background: var(--sf-accent);
  pointer-events: none;
}
.sf-ui-tabs-pill .sf-ui-tab-indicator {
  top: 3px;
  bottom: 3px;
  height: auto;
  border-radius: var(--sf-r-ctrl);
  background: var(--sf-surface);
  box-shadow: var(--sf-shadow-sm);
}

/* --- SfDialog archetypes: fixed header, single scrolling body, fixed footer. --- */
.sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype] {
  height: auto;
  min-height: 0;
}
.sf-dialog-panel[data-sf-archetype="confirm"] {
  width: min(var(--sf-dialog-w, 460px), calc(100vw - 64px));
  max-width: calc(100vw - 64px);
}
.sf-dialog-panel[data-sf-archetype="form"] {
  width: min(var(--sf-dialog-w, 600px), calc(100vw - 64px));
  max-width: calc(100vw - 64px);
}
.sf-dialog-panel[data-sf-archetype="inspect"] {
  width: min(var(--sf-dialog-w, 640px), calc(100vw - 64px));
  max-width: calc(100vw - 64px);
}
.sf-dialog-panel[data-sf-archetype="picker"] {
  width: min(var(--sf-dialog-w, 520px), calc(100vw - 64px));
  max-width: calc(100vw - 64px);
}
.sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype] .sf-dialog-head {
  flex: none;
  padding: 16px 20px;
}
.sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype] .sf-dialog-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 20px 24px;
  gap: 16px;
}
.sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype] .sf-dialog-foot {
  flex: none;
  padding: 12px 20px;
}
.sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype="form"] .sf-dialog-body {
  container-type: inline-size;
  container-name: sf-form;
}

/* --- Form grid: two columns, collapsing to one in a narrow (<520px) container. --- */
.sf-ui-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px 20px;
  min-width: 0;
}
.sf-ui-span-2 {
  grid-column: 1 / -1;
}
@container sf-form (max-width: 519px) {
  .sf-ui-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 560px) {
  .sf-ui-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* Archetype header cleanup: no decorative brass bar or paper-fibre shadow (R2 hairline rule) */
.sf-dialog-panel[data-sf-archetype] .sf-dialog-head-text {
  border-inline-start: 0;
  padding-inline-start: 0;
}
.sf-dialog-panel[data-sf-archetype] .sf-dialog-head {
  background: var(--sf-dialog-head-bg, var(--sf-surface));
  box-shadow: none;
  border-bottom: 1px solid var(--sf-dialog-hairline, var(--sf-hairline));
  min-height: 0;
}
.sf-dialog-panel[data-sf-archetype] .sf-dialog-foot {
  background: var(--sf-dialog-foot-bg, var(--sf-surface));
  border-top: 1px solid var(--sf-dialog-hairline, var(--sf-hairline));
}

/* --- HelpTip (shared atelier/hints runtime via data-sf-tip; colours & type via --sf-*). --- */
.sf-help-tip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  box-sizing: border-box;
  width: 22px;
  height: 22px;
  min-width: 22px;
  min-height: 22px;
  margin: 0;
  padding: 0;
  border: 1px solid var(--sf-border);
  border-radius: 999px;
  background: var(--sf-surface-subtle);
  color: var(--sf-ink-2);
  font-family: var(--sf-font-sans);
  font-size: 15px;
  line-height: 1;
  font-weight: 600;
  vertical-align: middle;
  cursor: help;
}
.sf-help-tip:hover {
  background: var(--sf-surface-hover);
  color: var(--sf-accent);
  border-color: var(--sf-accent);
}
.sf-help-tip:focus-visible {
  outline: 2px solid var(--sf-focus-ring, var(--sf-accent));
  outline-offset: 2px;
  border-color: var(--sf-focus-ring, var(--sf-accent));
}
`;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function ruleBody(css: string, selectorPattern: RegExp): string | null {
  const match = selectorPattern.exec(css);
  if (!match) return null;
  const open = css.indexOf("{", match.index + match[0].length - 1);
  if (open < 0) return null;
  const close = css.indexOf("}", open + 1);
  if (close < 0) return null;
  return css.slice(open + 1, close);
}

const ALLOWED_FONT_SIZES = new Set(["15px", "16px", "18px", "20px"]);

/**
 * Pure static check for UI_PRIMITIVES_CSS. Returns human-readable violations;
 * an empty list means the stylesheet honours the contract (tokens only, no
 * important overrides, 15/16/18/20px type scale, isolated `.sf-ui-*` classes with an
 * explicit `field-sizing: normal` textarea, archetype layout rules present).
 */
export function uiPrimitivesCssViolations(input: string): string[] {
  const violations: string[] = [];
  if (typeof input !== "string" || input.trim() === "") {
    violations.push("empty-css");
    return violations;
  }
  const css = stripComments(input);
  if (/!important/i.test(css)) violations.push("important-forbidden");
  if (/#[0-9a-fA-F]{3,8}\b/.test(css)) violations.push("raw-hex-colour");
  if (/\b(?:rgba?|hsla?)\s*\(/i.test(css)) violations.push("raw-colour-function");
  if (/color-mix\s*\(/i.test(css)) violations.push("color-mix-forbidden");
  if (/(?:^|[;{\s])font\s*:/i.test(css)) violations.push("font-shorthand-forbidden");
  if (/\*\s*(?:,[^{}]*)?\{[^{}]*font-size/i.test(css)) violations.push("wildcard-font-size-forbidden");
  if (/(?:^|[;{\s])(?:animation|transition)(?:-property|-duration|-timing-function|-delay)?\s*:/i.test(css) || /@keyframes/i.test(css)) {
    violations.push("motion-must-live-in-motion-ts");
  }
  // Legacy `.sf-textarea` must never be referenced (only `.sf-ui-textarea`).
  if (/(?:^|[^-\w])\.sf-textarea\b/.test(css)) violations.push("legacy-sf-textarea-reference");

  // Every font-size declaration is on the 15/16/18/20px scale.
  for (const match of css.matchAll(/(?:^|[;{\s])font-size\s*:\s*([^;{}]+);/gi)) {
    const value = match[1].trim().toLowerCase();
    if (!ALLOWED_FONT_SIZES.has(value)) violations.push(`font-size-out-of-scale:${value}`);
  }

  // Textarea isolation + explicit field-sizing.
  const textareaBody = ruleBody(css, /\.sf-ui-textarea\s*\{/);
  if (textareaBody === null) {
    violations.push("missing:.sf-ui-textarea");
  } else {
    if (!/field-sizing\s*:\s*normal\s*;/.test(textareaBody)) violations.push("textarea:field-sizing-normal-missing");
    if (/field-sizing\s*:\s*content/.test(textareaBody)) violations.push("textarea:field-sizing-content-forbidden");
    if (!/min-height\s*:\s*44px\s*;/.test(textareaBody)) violations.push("textarea:min-height-missing");
    if (!/width\s*:\s*100%\s*;/.test(textareaBody)) violations.push("textarea:width-missing");
    if (!/resize\s*:\s*none\s*;/.test(textareaBody)) violations.push("textarea:resize-none-missing");
  }

  const inputBody = ruleBody(css, /\.sf-ui-input\s*\{/);
  if (inputBody === null) violations.push("missing:.sf-ui-input");
  else {
    if (!/background\s*:\s*var\(--sf-surface-well\)\s*;/.test(inputBody)) violations.push("input:surface-well-missing");
    if (!/min-height\s*:\s*36px\s*;/.test(inputBody)) violations.push("input:min-height-missing");
    if (!/border-radius\s*:\s*var\(--sf-r-ctrl\)\s*;/.test(inputBody)) violations.push("input:radius-token-missing");
    if (!/font-size\s*:\s*16px\s*;/.test(inputBody)) violations.push("input:font-size-missing");
  }

  const required: readonly string[] = [
    ".sf-ui-field",
    ".sf-ui-field-label",
    ".sf-ui-field-hint",
    ".sf-ui-field-error",
    ".sf-ui-field-required",
    ".sf-ui-field-control",
    '.sf-ui-field[data-layout="inline"]',
    ".sf-ui-btn",
    ".sf-ui-btn-primary",
    ".sf-ui-btn-secondary",
    ".sf-ui-btn-ghost",
    ".sf-ui-btn-danger",
    ".sf-ui-btn-sm",
    ".sf-ui-btn:disabled",
    ".sf-ui-switch",
    ".sf-ui-switch-track",
    ".sf-ui-switch-thumb",
    ".sf-ui-switch-reason",
    ".sf-ui-tabs",
    ".sf-ui-tabs-track",
    ".sf-ui-tab",
    ".sf-ui-tab-count",
    ".sf-ui-tab-indicator",
    ".sf-ui-form-grid",
    ".sf-ui-span-2",
    "@container sf-form",
    ".sf-dialog-portal-root .sf-dialog-panel[data-sf-archetype]",
    '.sf-dialog-panel[data-sf-archetype="confirm"]',
    '.sf-dialog-panel[data-sf-archetype="form"]',
    '.sf-dialog-panel[data-sf-archetype="inspect"]',
    '.sf-dialog-panel[data-sf-archetype="picker"]',
  ];
  for (const needle of required) {
    if (!css.includes(needle)) violations.push(`missing:${needle}`);
  }

  // Archetype widths + layout geometry.
  const archetypeWidths: readonly [string, string][] = [
    ['confirm', 'min(var(--sf-dialog-w, 460px), calc(100vw - 64px))'],
    ['form', 'min(var(--sf-dialog-w, 600px), calc(100vw - 64px))'],
    ['inspect', 'min(var(--sf-dialog-w, 640px), calc(100vw - 64px))'],
    ['picker', 'min(var(--sf-dialog-w, 520px), calc(100vw - 64px))'],
  ];
  for (const [kind, widthExpr] of archetypeWidths) {
    const body = ruleBody(css, new RegExp(`\\.sf-dialog-panel\\[data-sf-archetype="${kind}"\\]\\s*\\{`));
    if (body === null) violations.push(`missing:archetype-rule:${kind}`);
    else if (!body.includes(widthExpr)) violations.push(`archetype-width:${kind}`);
  }
  const heightBody = ruleBody(css, /\.sf-dialog-portal-root \.sf-dialog-panel\[data-sf-archetype\]\s*\{/);
  if (heightBody === null || !/height\s*:\s*auto\s*;/.test(heightBody)) violations.push("archetype:height-auto-missing");
  const headBody = ruleBody(css, /\.sf-dialog-portal-root \.sf-dialog-panel\[data-sf-archetype\] \.sf-dialog-head\s*\{/);
  if (headBody === null || !/padding\s*:\s*16px 20px\s*;/.test(headBody)) violations.push("archetype:head-padding-missing");
  const bodyBody = ruleBody(css, /\.sf-dialog-portal-root \.sf-dialog-panel\[data-sf-archetype\] \.sf-dialog-body\s*\{/);
  if (bodyBody === null) violations.push("archetype:body-rule-missing");
  else {
    if (!/flex\s*:\s*1 1 auto\s*;/.test(bodyBody)) violations.push("archetype:body-flex-missing");
    if (!/overflow\s*:\s*auto\s*;/.test(bodyBody)) violations.push("archetype:body-overflow-missing");
    if (!/padding\s*:\s*20px 24px\s*;/.test(bodyBody)) violations.push("archetype:body-padding-missing");
    if (!/gap\s*:\s*16px\s*;/.test(bodyBody)) violations.push("archetype:body-gap-missing");
  }
  const footBody = ruleBody(css, /\.sf-dialog-portal-root \.sf-dialog-panel\[data-sf-archetype\] \.sf-dialog-foot\s*\{/);
  if (footBody === null || !/flex\s*:\s*none\s*;/.test(footBody) || !/padding\s*:\s*12px 20px\s*;/.test(footBody)) {
    violations.push("archetype:foot-rule-missing");
  }

  // Button visual tokens + disabled contract.
  const primaryBody = ruleBody(css, /\.sf-ui-btn-primary\s*\{/);
  if (primaryBody === null) violations.push("missing:.sf-ui-btn-primary");
  else {
    if (!/background\s*:\s*var\(--sf-btn-primary-bg\)\s*;/.test(primaryBody)) violations.push("btn-primary:bg-token-missing");
    if (!/color\s*:\s*var\(--sf-btn-primary-fg\)\s*;/.test(primaryBody)) violations.push("btn-primary:fg-token-missing");
  }
  const primaryHover = ruleBody(css, /\.sf-ui-btn-primary:hover:not\(:disabled\)\s*\{/);
  if (primaryHover === null || !/var\(--sf-btn-primary-hover-bg\)/.test(primaryHover)) violations.push("btn-primary:hover-token-missing");
  const disabledBody = ruleBody(css, /\.sf-ui-btn:disabled\s*\{/);
  if (disabledBody === null || !/opacity\s*:\s*0\.55\s*;/.test(disabledBody) || !/cursor\s*:\s*not-allowed\s*;/.test(disabledBody)) {
    violations.push("btn:disabled-contract-missing");
  }
  const dangerBody = ruleBody(css, /\.sf-ui-btn-danger\s*\{/);
  if (dangerBody === null || !/var\(--sf-danger\)/.test(dangerBody) || !/var\(--sf-danger-border\)/.test(dangerBody)) {
    violations.push("btn-danger:tokens-missing");
  }

  // Form grid geometry + narrow-container fallback.
  const gridBody = ruleBody(css, /\.sf-ui-form-grid\s*\{/);
  if (gridBody === null) violations.push("missing:.sf-ui-form-grid");
  else {
    if (!/grid-template-columns\s*:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)\s*;/.test(gridBody)) violations.push("form-grid:columns-missing");
    if (!/gap\s*:\s*16px 20px\s*;/.test(gridBody)) violations.push("form-grid:gap-missing");
  }
  const spanBody = ruleBody(css, /\.sf-ui-span-2\s*\{/);
  if (spanBody === null || !/grid-column\s*:\s*1 \/ -1\s*;/.test(spanBody)) violations.push("form-grid:span-2-missing");
  if (!/@container\s+sf-form\s*\(\s*max-width\s*:\s*519px\s*\)\s*\{[^{}]*\.sf-ui-form-grid\s*\{[^{}]*grid-template-columns\s*:\s*minmax\(0,\s*1fr\)\s*;/.test(css)) {
    violations.push("form-grid:narrow-container-fallback-missing");
  }

  return violations;
}

/** Boolean wrapper around `uiPrimitivesCssViolations`. */
export function isUiPrimitivesCssSafe(input: string): boolean {
  return uiPrimitivesCssViolations(input).length === 0;
}
