/* Static tiles for the paper fibre and fine chart engraving. No document-sized filter layers. */
import { ATELIER_SERIF_FONT } from "../../shared/theme-colors.ts";

/* Non-colour tokens only. Semantic colours, `--brass`, translucent accents and
   `--folio-fibre` are emitted inline on the theme root by `themeVarsFromTokens`. */
export const printTokens = `
 --atelier-serif:${ATELIER_SERIF_FONT};
`;
export const printStyles = `
.n1-shell {${printTokens}}
.n1-shell .n1-shell-bar{
 background:var(--folio-fibre),var(--atelier-paper);gap:clamp(14px,4.5cqw,86px);
 border-bottom:1px solid var(--atelier-line);box-shadow:inset 0 -3px var(--atelier-paper),inset 0 -4px var(--atelier-line);
}
.n1-shell .n1-shell-brand{font:italic 900 25px/1 Georgia,serif;color:var(--atelier-ink);letter-spacing:-1.2px;gap:7px}
.n1-shell .n1-shell-brand svg{color:var(--atelier-accent);width:39px;height:39px}
.n1-shell .n1-shell-tabs{gap:clamp(3px,1.1cqw,20px)}
.n1-shell .n1-shell-tab{gap:9px;font-weight:600;min-height:64px;padding-inline:clamp(10px,1.7cqw,32px)}
.n1-shell .n1-shell-tab[aria-selected=true]{background:linear-gradient(180deg,transparent,var(--atelier-brass-12));color:var(--atelier-ink)}
.n1-shell .n1-shell-tab::after{background:var(--brass);border-radius:0;inset:auto 1px 0}
.n1-shell-tab[aria-selected=true]::before{content:"";position:absolute;bottom:-1px;transform:rotate(45deg);width:8px;height:8px;background:var(--brass)}
.n1-shell-tab:hover .folio-die{transform:translateY(-2px)}
.folio-die{transition:transform .22s ease-out;flex-shrink:0}
.folio-object,.folio-actor{vertical-align:middle;pointer-events:none}
.n1-shell .n1-shell-bar .folio-mark{margin-left:auto;color:var(--brass);display:flex;align-items:center;gap:8px}
.folio-mark::before,.folio-mark::after{content:"";width:2.8cqw;height:2px;border-block:1px solid currentColor;opacity:.66}
@container n1-shell (max-width:960px){.n1-shell .n1-shell-bar .folio-mark{display:none}.n1-shell .n1-shell-tab{gap:6px;padding-inline:9px;min-height:53px}}
@container n1-shell (max-width:780px){.n1-shell .n1-shell-tab{padding-inline:4px}.n1-shell .n1-shell-bar{gap:8px}.n1-shell .n1-shell-tab svg{width:21px}}
@container n1-shell (max-width:530px){.n1-shell .n1-shell-tab{gap:0;padding:0 3px}.n1-shell .n1-shell-brand svg{width:26px}}
@media(prefers-reduced-motion:reduce){.n1-shell .folio-die{transition:none}}
`;
