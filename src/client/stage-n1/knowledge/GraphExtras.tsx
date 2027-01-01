/**
 * 双图谱（stage N1 knowledge）W4 能力补齐组件：
 *   M10 空库 firstWave 引导 / M32 双图谱双主题皮肤与 SVG 等高线；M09 来源桥线的纯函数与
 *   SourceLayer 源码保留，前端入口已按 owner 2026-12-28 拍板（IN-029）从图谱选项下拉下线。
 *
 * 这些组件只被 Graph.tsx 真实渲染挂载；data-sf-cap 字面量只写在本文件（每个恰好一处）。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { CENTER_X, CENTER_Y, VIEW_W } from '../../pages/memory/graph/constellation.ts';

export type GraphTheme = 'paper' | 'abyss';

export const GRAPH_THEME_PALETTE = {
  paper: {
    background: '#F3F7FF',
    surface: '#FFFFFF',
    text: '#101B33',
    strong: '#101B33',
    sub: '#34476B',
    muted: '#4E628A',
    line: '#7FA3E8',
    knowledge: '#8A5C18',
    memory: '#0B6E83',
    accent: '#0956D6',
    accentInk: '#FFFFFF',
    glow: 'rgba(11,99,246,.18)',
    contour: 'rgba(127,163,232,.38)',
    nodeRing: '#FFFFFF',
    nodeCore: '#FFFFFF',
    folder: '#D8B46A',
    active: '#8A5C18',
    pulse: 'rgba(11,99,246,.55)',
    labelBg: '#FFFFFF',
    labelFg: '#101B33',
    toolBg: 'rgba(255,255,255,.94)',
    toolInk: '#101B33',
    toolBorder: '#B7CCF2',
    noteBg: 'rgba(255,255,255,.96)',
    noteInk: '#101B33',
    hover: 'rgba(224,236,255,.85)',
    footBg: 'rgba(234,241,255,.95)',
    footInk: '#101B33',
    veil: 'linear-gradient(180deg,rgba(243,247,255,.92),transparent 30%,transparent 72%,rgba(243,247,255,.94))',
  },
  abyss: {
    background: '#0B1326',
    surface: '#14203B',
    text: '#F4F8FF',
    strong: '#F4F8FF',
    sub: '#C9D8F7',
    muted: '#A3BBEB',
    line: '#2D4370',
    knowledge: '#FFD583',
    memory: '#92FAFF',
    accent: '#5BA0FF',
    accentInk: '#0B1326',
    glow: 'rgba(91,160,255,.22)',
    contour: 'rgba(91,160,255,.30)',
    nodeRing: '#14203B',
    nodeCore: '#F4F8FF',
    folder: '#34507A',
    active: '#FFD583',
    pulse: 'rgba(91,160,255,.85)',
    labelBg: '#14203B',
    labelFg: '#F4F8FF',
    toolBg: 'rgba(20,32,59,.94)',
    toolInk: '#F4F8FF',
    toolBorder: '#2D4370',
    noteBg: 'rgba(20,32,59,.96)',
    noteInk: '#F4F8FF',
    hover: 'rgba(28,45,82,.85)',
    footBg: 'rgba(11,19,38,.86)',
    footInk: '#F4F8FF',
    veil: 'linear-gradient(180deg,rgba(11,19,38,.9),transparent 30%,transparent 72%,rgba(11,19,38,.94))',
  },
} as const;

export type GraphThemePalette = (typeof GRAPH_THEME_PALETTE)[GraphTheme];

function toVars(p: GraphThemePalette): Record<string, string> {
  return {
    '--n1k-g-bg': p.background,
    '--n1k-g-bg2': p.surface,
    '--n1k-g-ink': p.text,
    '--n1k-g-strong': p.strong,
    '--n1k-g-sub': p.sub,
    '--n1k-g-muted': p.muted,
    '--n1k-g-line': p.line,
    '--n1k-g-knowledge': p.knowledge,
    '--n1k-g-memory': p.memory,
    '--n1k-g-accent': p.accent,
    '--n1k-g-accent-ink': p.accentInk,
    '--n1k-g-glow': p.glow,
    '--n1k-g-contour': p.contour,
    '--n1k-g-node-ring': p.nodeRing,
    '--n1k-g-node-core': p.nodeCore,
    '--n1k-g-folder': p.folder,
    '--n1k-g-active': p.active,
    '--n1k-g-pulse': p.pulse,
    '--n1k-g-label-bg': p.labelBg,
    '--n1k-g-label-fg': p.labelFg,
    '--n1k-g-tool-bg': p.toolBg,
    '--n1k-g-tool-ink': p.toolInk,
    '--n1k-g-tool-border': p.toolBorder,
    '--n1k-g-note-bg': p.noteBg,
    '--n1k-g-note-ink': p.noteInk,
    '--n1k-g-hover': p.hover,
    '--n1k-g-foot-bg': p.footBg,
    '--n1k-g-foot-ink': p.footInk,
    '--n1k-g-veil': p.veil,
  };
}

export const GRAPH_THEME_VARS: Record<GraphTheme, Record<string, string>> = {
  paper: toVars(GRAPH_THEME_PALETTE.paper),
  abyss: toVars(GRAPH_THEME_PALETTE.abyss),
};

/** 图谱根容器上的主题变量 + 背景/正文色（真切换，不是只换按钮文字）。 */
export function graphThemeStyle(theme: GraphTheme): CSSProperties {
  return { ...GRAPH_THEME_VARS[theme], background: GRAPH_THEME_PALETTE[theme].background, color: GRAPH_THEME_PALETTE[theme].text } as CSSProperties;
}

export function graphSurfaceStyle(theme: GraphTheme): CSSProperties {
  return { background: GRAPH_THEME_PALETTE[theme].background, color: GRAPH_THEME_PALETTE[theme].text };
}

export function graphThemeClass(theme: GraphTheme): string {
  return `n1k-graph ${theme === 'abyss' ? 'n1k-abyss' : 'n1k-paper'}`;
}

/**
 * 主题作用域覆盖（内联 <style> 注入）：`.n1k-abyss` 深海暗色 / `.n1k-paper` 纸海浅色。
 * 只作用在 Graph 根容器，不改全局；所有可读文字字号 ≥15px。
 */
export const GRAPH_THEME_CSS = `
.n1k-graph .n1k-sea {
  color-scheme:light; isolation:isolate; overflow:hidden; position:relative;
}
.n1k-graph.n1k-abyss .n1k-sea { color-scheme:dark }
.n1k-graph .n1k-ambient { position:absolute; inset:0; width:100%; height:100%; pointer-events:none; user-select:none; z-index:-2; transition:filter .6s }
.n1k-graph.n1k-abyss .n1k-ambient { filter:saturate(.8) brightness(.61) hue-rotate(10deg) }
.n1k-graph .n1k-sea::before,.n1k-graph .n1k-sea::after { position:absolute; inset:0; content:''; pointer-events:none; z-index:-1 }
.n1k-graph.n1k-paper .n1k-sea::before { background:linear-gradient(180deg,rgba(243,247,255,.92),rgba(243,247,255,.18) 34%,rgba(234,241,255,.24) 70%,rgba(243,247,255,.88)) }
.n1k-graph.n1k-abyss .n1k-sea::before { background:linear-gradient(180deg,#001724f5,#01233677 19%,#02243712 42%,#00182a2b 80%,#01111dd9) }
.n1k-graph.n1k-paper .n1k-sea::after { background:repeating-conic-gradient(from 160deg at 50% -12%,transparent 0deg 7deg,rgba(11,99,246,.06) 9deg,transparent 14deg); mask-image:radial-gradient(ellipse at top,#000,transparent 70%); transform-origin:50% -12%; animation:n1k-tide 16s ease-in-out infinite alternate }
.n1k-graph.n1k-abyss .n1k-sea::after { background:repeating-conic-gradient(from 160deg at 50% -12%,transparent 0deg 7deg,#8becef10 9deg,transparent 14deg); mask-image:radial-gradient(ellipse at top,#000,transparent 70%); transform-origin:50% -12%; animation:n1k-tide 16s ease-in-out infinite alternate }
@keyframes n1k-tide { to { transform:rotate(-12deg); opacity:.5 } }
.n1k-graph .n1k-sea [data-side=knowledge] { color:var(--n1k-g-knowledge) }
.n1k-graph .n1k-sea [data-side=memory] { color:var(--n1k-g-memory) }
.n1k-graph .n1k-g2pane[data-side=knowledge] { --n1k-g-active: var(--n1k-g-knowledge) }
.n1k-graph .n1k-g2pane[data-side=memory] { --n1k-g-active: var(--n1k-g-memory) }
.n1k-graph .n1k-sea .n1k-name { justify-items:start; text-align:left; overflow:hidden; grid-template-columns:minmax(0,1fr) }
.n1k-graph [data-side=memory] .n1k-name { justify-items:end; text-align:right }
.n1k-graph .n1k-name strong { font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); color:inherit; font-size:18px; font-weight:600; letter-spacing:0 }
.n1k-graph .n1k-name span { max-width:100%; color:var(--n1k-g-sub) }
.n1k-graph .n1k-sea button { color:var(--n1k-g-tool-ink); background:var(--n1k-g-tool-bg); border-radius:4px; min-height:32px; padding:4px 8px; border:1px solid var(--n1k-g-tool-border) }
.n1k-graph .n1k-sea .n1k-name { background:none; border:none; color:inherit; padding:0 4px }
.n1k-graph .n1k-sea button:enabled:hover { background:var(--n1k-g-hover); color:var(--n1k-g-strong); border-color:var(--n1k-g-tool-border) }
.n1k-graph .n1k-sea :is(button,summary):focus-visible { outline-color:var(--n1k-g-accent) }
.n1k-graph .n1k-sea input:focus-visible { outline:none }
.n1k-graph .n1k-lens { display:flex; gap:0; padding:0 2px; border-radius:4px; background:var(--n1k-g-tool-bg); border:1px solid var(--n1k-g-tool-border); box-shadow:none }
.n1k-graph .n1k-sea .n1k-lens button { background:none; border:none; border-radius:4px; min-width:38px; padding:4px 8px; min-height:32px }
.n1k-graph .n1k-sea .n1k-lens [aria-pressed=true] { font-weight:700; color:var(--n1k-g-accent-ink); background:var(--n1k-g-accent) }
.n1k-graph .n1k-sea [data-side=knowledge] .n1k-lens [aria-pressed=true] { background:var(--n1k-g-knowledge); color:var(--n1k-g-accent-ink) }
.n1k-graph .n1k-sea [data-side=memory] .n1k-lens [aria-pressed=true] { background:var(--n1k-g-memory); color:var(--n1k-g-accent-ink) }
.n1k-graph .n1k-sea .n1k-lens button[aria-pressed=false]:hover { background:var(--n1k-g-hover); color:var(--n1k-g-strong) }
.n1k-graph .n1k-mapTools { display:flex; gap:8px; position:absolute; top:20px; left:50%; transform:translateX(-50%); z-index:4; align-items:center }
.n1k-graph .n1k-graphtools { display:contents }
.n1k-graph .n1k-mapTools button { background:var(--n1k-g-tool-bg); color:var(--n1k-g-tool-ink); transition:color .24s,background .24s }
.n1k-graph .n1k-mapTools .map-control { display:inline-flex; align-items:center; justify-content:center; gap:6px; line-height:1 }
.n1k-graph .n1k-mapTools .map-control svg { display:block; width:16px; height:16px; flex:none; transition:transform .16s }
.n1k-graph .n1k-mapTools .map-control[aria-expanded=true] svg { transform:rotate(180deg) }
/* 画布内按钮固定白底深字：不读取外层 --sf-*，两种图谱主题下都保持高对比。 */
.n1k-graph .n1k-graphtools button[aria-pressed=true],.n1k-graph .n1k-mapTools .n1k-clear { background:#ffffff; color:#101b33 }
.n1k-graph .n1k-bridge-note { position:absolute; left:50%; top:calc(100% + 8px); transform:translateX(-50%); font-size:15px; padding:4px 12px; border-radius:8px; background:var(--n1k-g-note-bg); color:var(--n1k-g-note-ink); pointer-events:none; white-space:nowrap }
.n1k-graph .n1k-mapTools .n1k-walk { pointer-events:auto; border:none; background:transparent; color:var(--n1k-g-accent); text-decoration:underline; padding:4px 8px; margin-left:4px; cursor:pointer; font-size:15px }
.n1k-graph .n1k-bridge-layer { position:absolute; inset:0; width:100%; height:100%; z-index:1; pointer-events:none }
.n1k-graph .n1k-g2pane { padding:clamp(12px,1.4cqw,24px) clamp(12px,2cqw,32px) 16px }
.n1k-graph .n1k-g2head { gap:8px }
.n1k-graph .n1k-g2foot { margin:0; background:var(--n1k-g-foot-bg); padding:4px 8px; border-radius:8px; text-shadow:none; color:var(--n1k-g-foot-ink) }
.n1k-graph [data-side=memory] .n1k-g2foot { flex-direction:row-reverse }
.n1k-graph .n1k-zoom { display:flex; padding:4px 8px; background:var(--n1k-g-tool-bg); border:1px solid var(--n1k-g-tool-border); border-radius:8px; gap:4px; color:var(--n1k-g-tool-ink) }
.n1k-graph .n1k-zoom input { accent-color:var(--n1k-g-memory); width:clamp(62px,7cqw,110px) }
.n1k-graph [data-side=knowledge] .n1k-zoom input { accent-color:var(--n1k-g-knowledge) }
.n1k-graph .n1k-zoom button { border:none; background:none; min-width:30px; padding:4px }
.n1k-graph .n1k-g2count { background:var(--n1k-g-note-bg); color:var(--n1k-g-note-ink); padding:4px 8px; border-radius:3px }
.n1k-graph .n1k-gsvg { overflow:hidden }
.n1k-graph .n1k-gnode { transition:opacity .23s ease }
.n1k-graph .n1k-gnode:hover,.n1k-graph .n1k-gnode:focus-visible { filter:drop-shadow(0 0 5px currentColor) brightness(1.08) }
.n1k-graph .n1k-node-labels rect { fill:var(--n1k-g-label-bg); stroke:currentColor }
.n1k-graph .n1k-node-labels [data-graph-caption]:hover rect { fill:var(--n1k-g-hover); stroke-opacity:1 }
.n1k-graph .n1k-contours { opacity:.26 }
.n1k-graph .n1k-empty-guide { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; width:100%; height:100%; overflow:auto; text-align:center; }
.n1k-graph .n1k-empty-guide span { font-size:16px; color:var(--n1k-g-strong); background:var(--n1k-g-note-bg); padding:8px 12px; border-radius:8px }
.n1k-graph .n1k-empty-actions { display:flex; flex-wrap:wrap; justify-content:center; gap:8px }
.n1k-graph .n1k-empty-actions button { background:var(--n1k-g-tool-bg,rgba(255,255,255,0.92)); color:var(--n1k-g-tool-ink,#101B33); border-color:var(--n1k-g-tool-border,#B7CCF2); font-weight:600; padding:4px 12px }
.n1k-graph [data-side=memory] .n1k-empty-actions button { border-color:var(--n1k-g-memory) }
.n1k-graph .n1k-mobileSwitch { display:none }
.n1k-graph .n1k-compare { background:var(--n1k-g-bg); color:var(--n1k-g-ink); max-height:none; border-top:2px solid var(--n1k-g-line) }
.n1k-graph .n1k-leaf { padding:8px 2cqw; gap:3px; line-height:1.4; grid-template-rows:34px minmax(0,40px) 32px; overflow:hidden }
.n1k-graph .n1k-leaf + .n1k-leaf { border-color:var(--n1k-g-line) }
.n1k-graph .n1k-leafTitle { font-family:var(--sf-font-sans,var(--dsw-font-family,system-ui,sans-serif)); font-size:16px; font-weight:600; color:var(--n1k-g-strong) }
.n1k-graph .n1k-leaf .n1k-meta { color:var(--n1k-g-sub); min-height:30px }
.n1k-graph .n1k-leaf .n1k-action,.n1k-graph .n1k-empty button { color:var(--n1k-g-accent) }
.n1k-graph .n1k-empty,.n1k-graph .n1k-empty strong { color:var(--n1k-g-ink) }
.n1k-graph.n1k-paper .n1k-leaf { background:linear-gradient(130deg,rgba(11,99,246,0.08),transparent) }
.n1k-graph.n1k-paper .n1k-leaf + .n1k-leaf { background:linear-gradient(130deg,rgba(11,110,131,0.08),transparent) }
.n1k-graph.n1k-abyss .n1k-leaf { background:linear-gradient(130deg,#ffdba90f,transparent) }
.n1k-graph.n1k-abyss .n1k-leaf + .n1k-leaf { background:linear-gradient(130deg,#91fff30e,transparent) }
@container n1k (max-width:1000px) {
 .n1k-graph .n1k-g2count { display:none }
 .n1k-graph .n1k-mapTools { gap:4px; top:68px }
 .n1k-graph .n1k-mapTools button { padding-inline:4px }
 .n1k-graph .n1k-g2head { gap:8px }
 .n1k-graph .n1k-name { max-width:96% }
}
@container n1k (max-width:830px) {
 .n1k-graph .n1k-mapTools { top:auto; bottom:calc(100% - 40px) }
 .n1k-graph .n1k-g2pane { padding-top:48px }
 .n1k-graph .n1k-mapTools .n1k-bridge-note { top:40px }
}
@container n1k (max-width:680px) {
 .n1k-graph.n1k-spread { grid-template-rows:auto minmax(260px,1fr) auto; overflow:auto }
 .n1k-graph .n1k-mobileSwitch { display:flex }
 .n1k-graph .n1k-mobileSwitch button { flex:1; color:inherit }
 .n1k-graph .n1k-mobileSwitch [aria-pressed=true] { border-bottom:2px solid var(--n1k-g-accent); font-weight:700 }
 .n1k-graph[data-mobile=knowledge] :is(.n1k-g2pane,.n1k-leaf)[data-side=memory],
 .n1k-graph[data-mobile=memory] :is(.n1k-g2pane,.n1k-leaf)[data-side=knowledge] { display:none }
 .n1k-graph .n1k-g2grid { grid-template-columns:minmax(0,1fr) }

 .n1k-graph .n1k-mapTools { width:100%; overflow:auto; justify-content:safe center }
 .n1k-graph .n1k-mapTools .n1k-bridge-note { position:fixed; top:40px }
 .n1k-graph .n1k-compare { grid-template-columns:minmax(0,1fr) }
 .n1k-graph .n1k-g2foot { justify-content:center }
 .n1k-graph .n1k-g2head { flex-direction:row; flex-wrap:wrap; align-items:center; justify-content:space-between }
}
.n1k-graph .map-lens{position:relative;z-index:3}
.n1k-graph .map-lens summary{cursor:pointer;list-style:none;font-size:15px;padding:4px 8px;color:inherit}
.map-lens>div,.n1k-graph .map-setup:not([hidden]){position:absolute;display:grid;gap:8px;inset:auto auto auto 0;padding:12px;background:var(--n1k-g-tool-bg);color:var(--n1k-g-tool-ink);border:1px solid var(--n1k-g-tool-border);border-radius:8px;box-shadow:0 12px 30px rgba(16,27,51,.18)}
.n1k-graph [data-side=memory] .map-lens>div{right:0;left:auto}
.n1k-graph .n1k-mapTools{top:16px;bottom:auto;overflow:visible;width:auto;white-space:nowrap}
.n1k-graph .map-setup:not([hidden]){top:105%;left:50%;transform:translateX(-50%);min-width:140px}
.n1k-graph .n1k-bridge-note{pointer-events:auto}
.n1k-graph .n1k-g2foot{display:none}
.n1k-graph .n1k-g2head{gap:0}
.n1k-graph .n1k-node-labels rect{fill-opacity:.94;stroke-opacity:.8;rx:6px}
.n1k-graph .n1k-node-labels text{paint-order:stroke;stroke:var(--n1k-g-label-bg);stroke-width:3px;font-weight:600;fill:var(--n1k-g-label-fg)}
@container n1k (max-width:830px){.n1k-graph .n1k-mapTools{top:4px}}
`;

/** 自绘 SVG 等高线：几组柔和闭合贝塞尔曲线（浅色浅金 / 深海冰青），只做装饰。 */
const CONTOUR_PATHS: readonly string[] = [
  'M -18 118 C 48 34 176 20 252 60 C 318 96 312 170 246 208 C 164 254 34 214 -18 118 Z',
  'M 12 120 C 70 58 170 46 232 78 C 286 106 284 158 230 188 C 162 226 52 196 12 120 Z',
  'M 302 250 C 354 196 456 192 520 232 C 574 266 560 330 500 360 C 422 398 320 346 302 250 Z',
  'M 332 258 C 376 222 438 220 484 244 C 520 264 516 306 472 326 C 412 350 346 318 332 258 Z',
  'M 58 286 C 94 246 158 248 198 280 C 228 304 220 346 178 364 C 128 386 68 342 58 286 Z',
];

export function ThemeContours({ theme }: { theme: GraphTheme }): ReactNode {
  const stroke = theme === 'abyss' ? '#5BA0FF' : '#7FA3E8';
  const opacity = theme === 'abyss' ? 0.28 : 0.42;
  return (
    <g className="n1k-contours" data-contour-theme={theme} aria-hidden="true" pointerEvents="none">
      {CONTOUR_PATHS.map((d, index) => (
        <path key={index} className="n1k-contour-path" d={d} fill="none" stroke={stroke}
          strokeWidth={index % 2 === 0 ? 1.1 : 0.8} opacity={opacity - index * 0.02} />
      ))}
    </g>
  );
}

export interface GraphToolbarProps {
  /** @deprecated owner 2026-12-28 拍板下线来源桥线入口；保留可选字段兼容旧调用方。 */
  readonly bridgeOn?: boolean;
  readonly theme: GraphTheme;
  /** @deprecated 同 bridgeOn；下拉不再渲染来源桥线开关。 */
  readonly onToggleBridge?: () => void;
  readonly onToggleTheme: () => void;
}

/** 图谱顶部工具栏：双主题切换（默认星潮）。来源桥线入口已按 owner 拍板下线。 */
export function GraphToolbar({ theme, onToggleTheme }: GraphToolbarProps): ReactNode {
  return (
    <div className="n1k-graphtools" role="toolbar" aria-label="图谱工具栏">
      <button type="button" data-sf-cap="library.m32.dual-theme" aria-pressed={theme === 'abyss'}
        style={{ fontSize: 15 }} onClick={onToggleTheme}>{theme === 'abyss' ? '主题：深海' : '主题：星潮'}</button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// M09 跨脑来源桥线：只认图谱数据里真实记录过的跨侧关系（边两端分属左右两侧）。
// `knowledge-graph-v3-contract.ts` 没有节点级 sourceRefs 字段；只额外容错读取
// 节点上可能出现的 sourceRefs 扩展字段，绝不按标题相似度造线。
// ---------------------------------------------------------------------------

export interface SourceBridge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly knowledgeId: string;
  readonly memoryId: string;
  readonly rel: string;
}

function readNodeSourceRefs(node: KnowledgeGraphNodeV3): unknown[] {
  const record = node as unknown as Record<string, unknown>;
  const meta = record.meta && typeof record.meta === 'object' ? record.meta as Record<string, unknown> : undefined;
  const containers = [
    record.sourceRefs, record.source_refs, record.sourceRef, record.sourceIds, record.source_ids,
    meta?.sourceRefs, meta?.source_refs,
  ];
  const out: unknown[] = [];
  for (const value of containers) {
    if (Array.isArray(value)) out.push(...value);
    else if (value !== undefined && value !== null) out.push(value);
  }
  return out;
}

function sourceRefKey(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['targetId', 'target', 'readerRef', 'id', 'sourceId', 'ref']) {
      if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
    }
  }
  return '';
}

/**
 * 从 graph.nodes / graph.edges 算出真实的跨侧来源桥线（纯函数）。
 * 只接受端点分别落在 knowledge / memory 两侧的已记录边；同侧边、悬空边、
 * 自环都不算。dedupe 按无向节点对。
 */
export function collectSourceBridges(
  nodes: readonly KnowledgeGraphNodeV3[],
  edges: readonly KnowledgeGraphEdgeV3[],
): SourceBridge[] {
  const byId = new Map<string, KnowledgeGraphNodeV3>();
  const byRef = new Map<string, KnowledgeGraphNodeV3>();
  for (const node of nodes) {
    byId.set(node.id, node);
    if (node.readerRef) byRef.set(node.readerRef, node);
  }
  const resolve = (key: unknown): KnowledgeGraphNodeV3 | undefined => {
    if (typeof key !== 'string' || !key.trim()) return undefined;
    const raw = key.trim();
    return byId.get(raw) ?? byRef.get(raw) ?? byId.get(`doc:${raw}`) ?? byId.get(`memory:${raw}`) ?? byId.get(`mem:${raw}`);
  };
  const out: SourceBridge[] = [];
  const seen = new Set<string>();
  const add = (a: KnowledgeGraphNodeV3 | undefined, b: KnowledgeGraphNodeV3 | undefined, id: string, rel?: string) => {
    if (!a || !b || a.id === b.id || a.side === b.side) return;
    const k = a.side === 'knowledge' ? a : b;
    const m = a.side === 'knowledge' ? b : a;
    const key = `${k.id}\u0000${m.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id, fromId: a.id, toId: b.id, knowledgeId: k.id, memoryId: m.id, rel: rel?.trim() || 'provenance' });
  };
  for (const edge of edges) add(resolve(edge.from), resolve(edge.to), edge.id, edge.rel);
  for (const node of nodes) {
    readNodeSourceRefs(node).forEach((raw, index) => add(node, resolve(sourceRefKey(raw)), `sourceRef:${node.id}:${index}`, 'provenance'));
  }
  return out;
}

export interface BridgeLine {
  readonly id: string;
  readonly rel: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface BridgeViewport {
  readonly zoomPct: number;
  readonly pan: { readonly x: number; readonly y: number };
}

/**
 * 把一条来源桥线投影到「知识侧 GraphCanvas 的 group 局部坐标」（该 group 会被知识侧
 * 的 translate/scale 变换）。这样线就放在同一个变换层里，随节点缩放/平移实时跟随；
 * 右端按记忆侧自身的 zoom/pan 做过反投影，两侧各自缩放也能对上。
 */
export function bridgeLineForKnowledgeCanvas(
  bridge: SourceBridge,
  points: ReadonlyMap<string, { readonly x: number; readonly y: number }>,
  knowledgeView: BridgeViewport,
  memoryView: BridgeViewport,
): BridgeLine | null {
  const kp = points.get(bridge.knowledgeId);
  const mp = points.get(bridge.memoryId);
  if (!kp || !mp) return null;
  const ks = knowledgeView.zoomPct / 100;
  const ms = memoryView.zoomPct / 100;
  const mx = CENTER_X + (mp.x - CENTER_X + memoryView.pan.x) * ms;
  const my = CENTER_Y + (mp.y - CENTER_Y + memoryView.pan.y) * ms;
  // 右端点落到知识侧 svg 的局部坐标：右侧画布与左侧同宽（VIEW_W 单位）。
  const tx = VIEW_W + mx;
  const ty = my;
  const x2 = CENTER_X + (tx - CENTER_X) / ks - knowledgeView.pan.x;
  const y2 = CENTER_Y + (ty - CENTER_Y) / ks - knowledgeView.pan.y;
  return { id: bridge.id, rel: bridge.rel, x1: kp.x, y1: kp.y, x2, y2 };
}

// ---------------------------------------------------------------------------
// M10 空库 firstWave 可点击行动引导
// ---------------------------------------------------------------------------

interface ImportMarkdownDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onImported: () => void;
}

function ImportMarkdownDialog({ open, onClose, onImported }: ImportMarkdownDialogProps): ReactNode {
  const [name, setName] = useState('新笔记.md');
  const [markdown, setMarkdown] = useState('');
  const [aiVisible, setAiVisible] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [overwriteRequired, setOverwriteRequired] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);

  useEffect(() => {
    if (open) {
      setOverwriteRequired(false);
      setConfirmOverwrite(false);
      setError('');
    }
  }, [open]);

  const submit = async (allowOverwrite: boolean): Promise<void> => {
    if (busy) return;
    const relPath = name.trim();
    if (!relPath) { setError('请填写文件名（含 .md）'); return; }
    if (!relPath.toLowerCase().endsWith('.md')) { setError('文件名需以 .md 结尾'); return; }
    if (!markdown.trim()) { setError('请填写正文 Markdown'); return; }
    if (allowOverwrite && !confirmOverwrite) { setError('请先勾选确认覆盖同名文档'); return; }
    setBusy(true); setError('');
    try {
      const response = await fetch('/superfish/api/vault/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'markdown',
          sourceLabel: '图谱导入文档',
          strictConflictCheck: true,
          overwriteExisting: allowOverwrite,
          files: [{ relPath, content: markdown, aiVisible }],
        }),
      });
      let body: { ok?: unknown; error?: { message?: string } } | null = null;
      try { body = (await response.json()) as { ok?: unknown; error?: { message?: string } }; } catch { /* non-JSON body */ }
      if (response.status === 409 && (body?.error as { code?: string } | undefined)?.code === 'VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED' && body?.error?.message) {
        setOverwriteRequired(true);
        setConfirmOverwrite(false);
        setError(body.error.message);
        return;
      }
      if (!response.ok || body?.ok !== true) {
        throw new Error(body?.error?.message || `请求失败（HTTP ${response.status}）`);
      }
      setBusy(false);
      onClose();
      onImported();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : '导入失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <SfDialog layoutKind="picker" open={open} title="导入 Markdown 文档" width={640} onClose={onClose}
      footer={
        <>
          <button type="button" className="sf-btn" onClick={onClose}>取消</button>
          {!overwriteRequired ? (
            <button type="button" className="sf-btn sf-btn-primary" disabled={busy} onClick={() => void submit(false)}>{busy ? <SfLoading variant="compact" label="导入中…" /> : '确认导入'}</button>
          ) : (
            <button type="button" className="sf-btn sf-btn-primary" disabled={busy || !confirmOverwrite} onClick={() => void submit(true)}>{busy ? <SfLoading variant="compact" label="导入中…" /> : '确认覆盖同名文档'}</button>
          )}
        </>
      }
    >
      <div style={{ display: 'grid', gap: 12, fontSize: 15 }}>
        <label style={{ fontSize: 15, display: 'grid', gap: 4 }}>
          文件名（含 .md）
          <input aria-label="文件名（含 .md）" className="sf-input" value={name} onChange={(e) => { setName(e.target.value); setOverwriteRequired(false); setError(''); }} style={{ fontSize: 15, outline: 'none' }} />
        </label>
        <label style={{ fontSize: 15, display: 'grid', gap: 4 }}>
          正文 Markdown
          <textarea aria-label="正文 Markdown" className="sf-textarea" value={markdown} onChange={(e) => { setMarkdown(e.target.value); setOverwriteRequired(false); setError(''); }} rows={8} style={{ fontSize: 15, outline: 'none' }} />
        </label>
        <label style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" style={{ width: 16, height: 16 }} checked={aiVisible} onChange={(e) => setAiVisible(e.target.checked)} />
          新文档允许 AI 读取（同名覆盖时保留原有不可见设置，不会自动放宽）
        </label>
        {overwriteRequired && (
          <label style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 8, color: 'var(--sf-ink)' }}>
            <input type="checkbox" style={{ width: 16, height: 16 }} checked={confirmOverwrite} onChange={(e) => setConfirmOverwrite(e.target.checked)} />
            我已知晓这是覆盖已有文档，确认继续
          </label>
        )}
        {error && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{error}</div>}
      </div>
    </SfDialog>
  );
}
export interface GraphEmptyStateProps {
  readonly side: 'knowledge' | 'memory';
  readonly depthAll: boolean;
  readonly onReviewed: (message: string) => void;
  readonly onOpenScribe?: () => void;
  readonly onStartEvolveMemory?: () => void;
}

/** 空库 firstWave：左侧「导入文档」「写第一篇笔记」，右侧「从对话提炼记忆」。 */
export function GraphEmptyState({ side, depthAll, onReviewed, onOpenScribe, onStartEvolveMemory }: GraphEmptyStateProps): ReactNode {
  const [importOpen, setImportOpen] = useState(false);
  const [imported, setImported] = useState(false);
  const openScribe = (): void => {
    if (onOpenScribe) onOpenScribe();
    else window.dispatchEvent(new CustomEvent('sf-open-scribe'));
  };
  const startEvolve = (): void => {
    if (onStartEvolveMemory) onStartEvolveMemory();
    else window.dispatchEvent(new CustomEvent('sf-evolve-memory-from-dialog'));
  };
  return (
    <div className="n1k-empty-guide" data-empty-side={side}>
      <span className="n1k-noPoints">{depthAll ? (side === 'knowledge' ? '还没有知识文档' : '还没有记忆或职能') : '这一层没有条目'}</span>
      {depthAll && side === 'knowledge' && (
        <div className="n1k-empty-actions">
          <button type="button" data-sf-cap="library.m10.empty-first-wave" style={{ fontSize: 15 }}
            onClick={() => setImportOpen(true)}>导入文档</button>
          <button type="button" style={{ fontSize: 15 }} onClick={openScribe}>写第一篇笔记</button>
          {imported && <span className="n1k-empty-ok" role="status">已导入</span>}
          <ImportMarkdownDialog open={importOpen} onClose={() => setImportOpen(false)}
            onImported={() => { setImported(true); onReviewed('已导入文档'); }} />
        </div>
      )}
      {depthAll && side === 'memory' && (
        <div className="n1k-empty-actions">
          <button type="button" style={{ fontSize: 15 }} onClick={startEvolve}>从对话提炼记忆</button>
        </div>
      )}
    </div>
  );
}
