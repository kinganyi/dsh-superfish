/**
 * Shared motion tokens + micro-interaction CSS (`src/client/styles/motion.ts`).
 *
 * Single source of truth for timing/easing values (SF_MOTION) and the motion CSS
 * (UI_MOTION_CSS) appended to the surface style bundle in
 * `src/client/platform/surface-styles.ts`. No raw hex colours, no important
 * overrides and every animation/transition is switched off or reduced to an opacity /
 * background-color / border-color fade under `prefers-reduced-motion: reduce`.
 */
export const SF_MOTION = Object.freeze({
  easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
  easeIn: "cubic-bezier(0.4, 0, 1, 1)",
  easeSpringSoft: "cubic-bezier(0.34, 1.4, 0.64, 1)",
  pressMs: 80,
  releaseMs: 185,
  hoverFastMs: 110,
  hoverMs: 140,
  hoverSlowMs: 150,
  layerMs: 185,
  enterMs: 200,
  panelMs: 280,
  staggerStepMs: 45,
  staggerMaxItems: 8,
  staggerTotalMs: 500,
  checkMs: 220,
  switchThumbMs: 200,
  switchTrackMs: 150,
  tabsMs: 200,
  focusCornersMs: 240,
  breatheMs: 4200,
  reducedTransitionMs: 140,
  presenceCapMs: 300,
});

const EASE_OUT = SF_MOTION.easeOut;

export const UI_MOTION_CSS = `
/* --- Motion tokens (defined once for every surface). --- */
:root {
  --sf-ease-out: ${SF_MOTION.easeOut};
  --sf-ease-in: ${SF_MOTION.easeIn};
  --sf-ease-spring-soft: ${SF_MOTION.easeSpringSoft};
  --sf-stagger-step: ${SF_MOTION.staggerStepMs}ms;
}

/* --- Press feedback: 80ms press in, 185ms release with the ease-out curve. --- */
.sf-press {
  -webkit-tap-highlight-color: transparent;
  transition: transform ${SF_MOTION.releaseMs}ms var(--sf-ease-out);
}
.sf-press:active:not(:disabled) {
  transform: scale(0.97);
  transition-duration: ${SF_MOTION.pressMs}ms;
}
.sf-ui-btn {
  transition-property: background-color, border-color, color, box-shadow, transform;
  transition-duration: ${SF_MOTION.hoverMs}ms, ${SF_MOTION.hoverMs}ms, ${SF_MOTION.hoverMs}ms, ${SF_MOTION.hoverMs}ms, ${SF_MOTION.releaseMs}ms;
  transition-timing-function: var(--sf-ease-out);
}

/* --- Success check draws itself once and pops with a small overshoot. --- */
.sf-check-pop {
  flex: none;
  stroke-dasharray: 24;
  stroke-dashoffset: 24;
  transform-origin: center;
  animation: sf-check-draw ${SF_MOTION.checkMs}ms var(--sf-ease-out) forwards, sf-check-bump 260ms var(--sf-ease-spring-soft) both;
}
@keyframes sf-check-draw {
  from { stroke-dashoffset: 24; }
  to { stroke-dashoffset: 0; }
}
@keyframes sf-check-bump {
  0% { transform: scale(0.8); }
  70% { transform: scale(1.1); }
  100% { transform: scale(1); }
}

/* --- First-enter stagger: 45ms per item, first eight items only (< 600ms total). --- */
.sf-stagger-in > * {
  opacity: 0;
  transform: translateY(8px);
}
.sf-stagger-in > :nth-child(1) { --sf-stagger-index: 0; }
.sf-stagger-in > :nth-child(2) { --sf-stagger-index: 1; }
.sf-stagger-in > :nth-child(3) { --sf-stagger-index: 2; }
.sf-stagger-in > :nth-child(4) { --sf-stagger-index: 3; }
.sf-stagger-in > :nth-child(5) { --sf-stagger-index: 4; }
.sf-stagger-in > :nth-child(6) { --sf-stagger-index: 5; }
.sf-stagger-in > :nth-child(7) { --sf-stagger-index: 6; }
.sf-stagger-in > :nth-child(8) { --sf-stagger-index: 7; }
.sf-stagger-in > :nth-child(n+9) { --sf-stagger-index: 7; }
.sf-stagger-in[data-entered="true"] > * {
  opacity: 1;
  transform: none;
  transition-property: opacity, transform;
  transition-duration: ${SF_MOTION.releaseMs}ms;
  transition-timing-function: var(--sf-ease-out);
  transition-delay: calc(${SF_MOTION.staggerStepMs}ms * min(var(--sf-stagger-index, 0), ${SF_MOTION.staggerMaxItems - 1}));
}

/* --- Floating layer / card entrance. --- */
.sf-layer-in {
  animation: sf-layer-in ${SF_MOTION.enterMs}ms var(--sf-ease-out);
}
@keyframes sf-layer-in {
  from { opacity: 0; transform: scale(0.97) translateY(4px); }
  to { opacity: 1; transform: none; }
}

/* --- Focus halo breathing + inward-closing corner frame. --- */
@keyframes sf-focus-breathe {
  0% { opacity: 0.55; }
  100% { opacity: 0.9; }
}
.sf-focus-corners {
  position: absolute;
  inset: 0;
  display: block;
  pointer-events: none;
}
.sf-focus-corners .sf-focus-corner {
  position: absolute;
  width: 14px;
  height: 14px;
  opacity: 0;
  transition-property: opacity, top, right, bottom, left;
  transition-duration: ${SF_MOTION.focusCornersMs}ms;
  transition-timing-function: var(--sf-ease-out);
}
.sf-focus-corner-tl {
  top: 0;
  left: 0;
  border-top: 2px solid var(--sf-accent);
  border-left: 2px solid var(--sf-accent);
  border-top-left-radius: var(--sf-r-micro);
}
.sf-focus-corner-tr {
  top: 0;
  right: 0;
  border-top: 2px solid var(--sf-accent);
  border-right: 2px solid var(--sf-accent);
  border-top-right-radius: var(--sf-r-micro);
}
.sf-focus-corner-bl {
  bottom: 0;
  left: 0;
  border-bottom: 2px solid var(--sf-accent);
  border-left: 2px solid var(--sf-accent);
  border-bottom-left-radius: var(--sf-r-micro);
}
.sf-focus-corner-br {
  bottom: 0;
  right: 0;
  border-bottom: 2px solid var(--sf-accent);
  border-right: 2px solid var(--sf-accent);
  border-bottom-right-radius: var(--sf-r-micro);
}
.sf-focus-corners[data-active="true"] .sf-focus-corner {
  opacity: 1;
}
.sf-focus-corners[data-active="true"] .sf-focus-corner-tl { top: 6px; left: 6px; }
.sf-focus-corners[data-active="true"] .sf-focus-corner-tr { top: 6px; right: 6px; }
.sf-focus-corners[data-active="true"] .sf-focus-corner-bl { bottom: 6px; left: 6px; }
.sf-focus-corners[data-active="true"] .sf-focus-corner-br { bottom: 6px; right: 6px; }
.sf-focus-corners::before {
  content: "";
  position: absolute;
  inset: 6px;
  border-radius: var(--sf-r-panel);
  box-shadow: 0 0 0 4px var(--sf-focus-halo);
  opacity: 0;
  pointer-events: none;
  transition: opacity ${SF_MOTION.focusCornersMs}ms var(--sf-ease-out);
}
.sf-focus-corners[data-active="true"]::before {
  opacity: 0.8;
  animation: sf-focus-breathe ${SF_MOTION.breatheMs}ms var(--sf-ease-out) infinite alternate;
}

/* --- Presence wrapper: enter fade/scale, exit driven by transitionend + capped fallback timer. --- */
.sf-ui-presence {
  opacity: 1;
  transform: none;
  transition: opacity ${SF_MOTION.layerMs}ms var(--sf-ease-out), transform ${SF_MOTION.layerMs}ms var(--sf-ease-out);
}
.sf-ui-presence[data-state="closed"] {
  opacity: 0;
  transform: scale(0.97) translateY(4px);
  pointer-events: none;
}

/* --- SfButton spinner. --- */
.sf-ui-spinner {
  animation: sf-ui-spin 700ms linear infinite;
}
@keyframes sf-ui-spin {
  to { transform: rotate(360deg); }
}

/* --- SfSwitch: thumb slides via transform, track colour fades. --- */
.sf-ui-switch-track {
  transition: background-color ${SF_MOTION.switchTrackMs}ms var(--sf-ease-out);
}
.sf-ui-switch-thumb {
  transition: transform ${SF_MOTION.switchThumbMs}ms var(--sf-ease-spring-soft);
}

/* --- SfTabs indicator: the only element allowed to transition width (it is tiny). --- */
.sf-ui-tab-indicator {
  transition-property: transform, width;
  transition-duration: ${SF_MOTION.tabsMs}ms;
  transition-timing-function: var(--sf-ease-out);
  will-change: transform;
}
.sf-ui-tab-indicator.sf-tabs-no-motion,
.sf-ui-tab-indicator.sf-no-motion {
  transition: none;
}

/* --- Reduced motion: no transforms, no loops, only gentle opacity/colour fades. --- */
@media (prefers-reduced-motion: reduce) {
  .sf-press,
  .sf-check-pop,
  .sf-stagger-in > *,
  .sf-layer-in,
  .sf-focus-corners::before,
  .sf-ui-presence,
  .sf-ui-spinner,
  .sf-ui-switch-track,
  .sf-ui-switch-thumb,
  .sf-ui-tab-indicator {
    animation: none;
  }
  .sf-press:active:not(:disabled),
  .sf-ui-btn:active:not(:disabled) {
    transform: none;
    scale: none;
  }
  .sf-press,
  .sf-ui-btn,
  .sf-press:active:not(:disabled),
  .sf-ui-btn:active:not(:disabled),
  .sf-ui-presence,
  .sf-ui-presence[data-state="closed"],
  .sf-focus-corners::before,
  .sf-ui-switch-track {
    transition: opacity ${SF_MOTION.reducedTransitionMs}ms linear, background-color ${SF_MOTION.reducedTransitionMs}ms linear, border-color ${SF_MOTION.reducedTransitionMs}ms linear;
  }
  .sf-ui-switch-thumb,
  .sf-ui-tab-indicator,
  .sf-ui-tab-indicator.sf-tabs-no-motion,
  .sf-focus-corners .sf-focus-corner {
    transition: none;
  }
  .sf-stagger-in > * {
    opacity: 1;
    transform: none;
  }
  .sf-stagger-in[data-entered="true"] > * {
    transition: opacity ${SF_MOTION.reducedTransitionMs}ms linear;
    transition-delay: 0ms;
  }
}
`;

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** Index of the closing brace matching the `{` at `openIndex` (or -1). */
function matchingBrace(css: string, openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Returns the inner text of the first block opened by `pattern` (pattern ends at `{`). */
function blockBody(css: string, pattern: RegExp): string | null {
  const match = pattern.exec(css);
  if (!match) return null;
  const open = match.index + match[0].length - 1;
  if (css[open] !== "{") return null;
  const close = matchingBrace(css, open);
  if (close < 0) return null;
  return css.slice(open + 1, close);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let at = 0;
  for (;;) {
    const found = haystack.indexOf(needle, at);
    if (found < 0) return count;
    count += 1;
    at = found + needle.length;
  }
}

function parseTimeMs(token: string): number | null {
  const match = /^([0-9]*\.?[0-9]+)(ms|s)$/i.exec(token.trim());
  if (!match) return null;
  const value = Number(match[1]);
  return match[2].toLowerCase() === "s" ? value * 1000 : value;
}

const ALLOWED_REDUCED_TRANSITION_PROPS = new Set(["opacity", "background-color", "border-color"]);

function checkReducedTransitionValue(value: string, where: string, violations: string[]): void {
  const text = value.trim();
  if (text === "none") return;
  const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) {
    violations.push(`${where}:empty-transition`);
    return;
  }
  for (const part of parts) {
    const tokens = part.split(/\s+/).filter(Boolean);
    const prop = tokens[0] ?? "";
    if (!ALLOWED_REDUCED_TRANSITION_PROPS.has(prop)) {
      violations.push(`${where}:forbidden-reduced-transition-property:${prop}`);
    }
    const times = tokens.map((token) => parseTimeMs(token)).filter((ms): ms is number => ms !== null);
    if (times.length === 0) {
      violations.push(`${where}:missing-duration:${part}`);
      continue;
    }
    for (const ms of times) {
      if (ms < 120 || ms > 180) violations.push(`${where}:duration-out-of-range:${ms}`);
    }
  }
}

/**
 * Pure static check for UI_MOTION_CSS. Returns a list of human-readable
 * violations; an empty list means the CSS satisfies the motion contract.
 * Exposed so tests (and any later gate) can prove the rule fails on mutated CSS.
 */
export function motionCssViolations(input: string): string[] {
  const violations: string[] = [];
  if (typeof input !== "string" || input.trim() === "") {
    violations.push("empty-css");
    return violations;
  }
  const css = stripCssComments(input);
  if (/!important/i.test(css)) violations.push("important-forbidden");
  if (/#[0-9a-fA-F]{3,8}\b/.test(css)) violations.push("raw-hex-colour");

  const required: readonly string[] = [
    ".sf-press",
    ".sf-press:active:not(:disabled)",
    "transform: scale(0.97)",
    ".sf-check-pop",
    "stroke-dasharray: 24",
    "stroke-dashoffset: 24",
    "stroke-dashoffset: 0",
    ".sf-stagger-in > *",
    '.sf-stagger-in[data-entered="true"] > *',
    "var(--sf-stagger-index, 0)",
    ".sf-layer-in",
    "@keyframes sf-layer-in",
    "@keyframes sf-focus-breathe",
    ".sf-focus-corners",
    '.sf-focus-corners[data-active="true"] .sf-focus-corner-tl',
    ".sf-ui-presence",
    ".sf-ui-tab-indicator",
    ".sf-ui-spinner",
    ".sf-ui-switch-thumb",
    ".sf-tabs-no-motion",
  ];
  for (const needle of required) {
    if (!css.includes(needle)) violations.push(`missing:${needle}`);
  }

  const tokenDefs: readonly [string, string][] = [
    ["--sf-ease-out", SF_MOTION.easeOut],
    ["--sf-ease-in", SF_MOTION.easeIn],
    ["--sf-ease-spring-soft", SF_MOTION.easeSpringSoft],
  ];
  for (const [name, value] of tokenDefs) {
    if (countOccurrences(css, `${name}:`) !== 1) violations.push(`token-defined-once:${name}`);
    if (!css.includes(`${name}: ${value};`)) violations.push(`token-value:${name}`);
  }
  if (!css.includes("--sf-stagger-step: 45ms;")) violations.push("token-value:--sf-stagger-step");

  // 1. Reduced-motion block exists and is strict.
  const reducedPattern = /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/;
  const reducedMatch = reducedPattern.exec(css);
  if (!reducedMatch) {
    violations.push("missing-reduced-motion-block");
  } else {
    const open = reducedMatch.index + reducedMatch[0].length - 1;
    const close = matchingBrace(css, open);
    if (close < 0) {
      violations.push("reduced-motion-block-unbalanced");
    } else {
      const reduced = css.slice(open + 1, close);
      if (!/animation\s*:\s*none\s*;/.test(reduced)) violations.push("reduced:animation-none-missing");
      const animations = [...reduced.matchAll(/(?:^|[;{\s])animation\s*:\s*([^;{}]+);/g)].map((m) => m[1].trim());
      for (const value of animations) {
        if (!/^none(\s*,\s*none)*$/.test(value)) violations.push(`reduced:animation-not-disabled:${value}`);
      }
      if (/\bscale\s*:\s*1(?:\s*;|\s*\})/.test(reduced) || /\bscale\s*:\s*1(?:\s|;|$)/.test(reduced)) {
        violations.push("reduced:scale-1-forbidden");
      }
      if (!/\.sf-press:active[^{}]*\{[^{}]*transform\s*:\s*none[^{}]*scale\s*:\s*none/.test(reduced)) {
        violations.push("reduced:press-transform-none-scale-none-missing");
      }
      if (!/transform\s*:\s*none/.test(reduced)) violations.push("reduced:transform-none-missing");
      if (!/scale\s*:\s*none/.test(reduced)) violations.push("reduced:scale-none-missing");
      const transitions = [...reduced.matchAll(/(?:^|[;{\s])transition(-property|-duration)?\s*:\s*([^;{}]+);/g)];
      for (const match of transitions) {
        checkReducedTransitionValue(match[2], "reduced", violations);
      }
    }
  }

  // 2. Focus-breathe keyframes may only animate opacity (0.55 -> 0.9).
  const breathe = blockBody(css, /@keyframes\s+sf-focus-breathe\s*\{/);
  if (breathe === null) {
    violations.push("missing:keyframes-sf-focus-breathe");
  } else {
    if (/\b(transform|scale|width|height|top|right|bottom|left|margin|padding)\s*:/.test(breathe)) {
      violations.push("focus-breathe:only-opacity-allowed");
    }
    if (!/opacity\s*:\s*0\.55/.test(breathe) || !/opacity\s*:\s*0\.9/.test(breathe)) {
      violations.push("focus-breathe:opacity-range-missing");
    }
  }

  // 3. Outside the reduced block: only the tiny tabs indicator may transition width/height.
  let outside = css;
  if (reducedMatch) {
    const open = reducedMatch.index + reducedMatch[0].length - 1;
    const close = matchingBrace(css, open);
    if (close > open) outside = css.slice(0, reducedMatch.index) + css.slice(close + 1);
  }
  // Drop @keyframes blocks so rule scanning does not see their inner stops.
  outside = outside.replace(/@keyframes\s+[A-Za-z0-9_-]+\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
  if (/(?:^|[;{\s])transition[^:;{}]*:\s*all\b/.test(outside)) violations.push("transition-all-forbidden");
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  for (const rule of outside.matchAll(ruleRe)) {
    const selector = rule[1].replace(/\s+/g, " ").trim();
    const body = rule[2];
    const transitionDecls = [...body.matchAll(/(?:^|[;{\s])transition(?:-property|-duration)?\s*:\s*([^;{}]+);/g)];
    for (const decl of transitionDecls) {
      const value = decl[1];
      if (/\b(width|height)\b/.test(value) && !selector.includes(".sf-ui-tab-indicator")) {
        violations.push(`transition-size-forbidden:${selector}`);
      }
    }
  }

  // 4. Stagger timing stays under 600ms for the first eight items.
  const step = /calc\(\s*45ms\s*\*\s*min\(/.test(css);
  if (!step) violations.push("stagger:step-calc-missing");
  if (SF_MOTION.staggerStepMs * (SF_MOTION.staggerMaxItems - 1) + SF_MOTION.releaseMs >= 600) {
    violations.push("stagger:total-ms-too-long");
  }
  if (SF_MOTION.releaseMs !== 185 || SF_MOTION.pressMs !== 80) violations.push("tokens:press-release");

  return violations;
}

/** Boolean wrapper around `motionCssViolations`. */
export function isMotionCssSafe(input: string): boolean {
  return motionCssViolations(input).length === 0;
}
