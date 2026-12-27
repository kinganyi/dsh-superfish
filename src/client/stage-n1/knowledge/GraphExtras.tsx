/**
 * 双图谱（stage N1 knowledge）W4 能力补齐组件：
 *   M09 跨脑来源桥线 / M10 空库 firstWave 引导 / M32 双图谱双主题皮肤与 SVG 等高线。
 *
 * 这些组件只被 Graph.tsx 真实渲染挂载；data-sf-cap 字面量只写在本文件（每个恰好一处）。
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import type { KnowledgeGraphEdgeV3, KnowledgeGraphNodeV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { CENTER_X, CENTER_Y, VIEW_W } from '../../pages/memory/graph/constellation.ts';

export type GraphTheme = 'paper' | 'abyss';

export const GRAPH_THEME_PALETTE = {
  paper: {
    background: '#f6f1e7',
    surface: '#fffaf0',
    text: '#1b2a34',
    strong: '#14232e',
    sub: '#43535e',
    muted: '#5b6b74',
    line: '#2c4a63',
    knowledge: '#8a5c18',
    memory: '#2c4a63',
    accent: '#b9852c',
    accentInk: '#4d3208',
    glow: 'rgba(201,162,74,.22)',
    contour: 'rgba(196,154,69,.45)',
    nodeRing: '#fffaf0',
    nodeCore: '#fffaf0',
    folder: '#d8b46a',
    active: '#1e4a6b',
    pulse: 'rgba(154,107,30,.8)',
    labelBg: '#fff8e7',
    labelFg: '#1b2a34',
    toolBg: 'rgba(255,250,240,.92)',
    toolInk: '#1b2a34',
    toolBorder: '#b9996a',
    noteBg: 'rgba(255,250,240,.93)',
    noteInk: '#3c2c14',
    hover: 'rgba(214,196,158,.65)',
    footBg: 'rgba(240,231,211,.95)',
    footInk: '#2c3b44',
    veil: 'linear-gradient(180deg,rgba(246,241,231,.92),transparent 30%,transparent 72%,rgba(246,241,231,.94))',
  },
  abyss: {
    background: '#0b1d2a',
    surface: '#102b3d',
    text: '#eaf6f4',
    strong: '#f4fbfa',
    sub: '#b7d3d2',
    muted: '#9dbcc3',
    line: '#6ee7d8',
    knowledge: '#e8b45c',
    memory: '#6ee7d8',
    accent: '#e8b45c',
    accentInk: '#2a1d05',
    glow: 'rgba(110,231,216,.28)',
    contour: 'rgba(110,231,216,.32)',
    nodeRing: '#0b1d2a',
    nodeCore: '#eaf6f4',
    folder: '#34507a',
    active: '#e0fcff',
    pulse: '#ffffff',
    labelBg: '#08182d',
    labelFg: '#eaf6f4',
    toolBg: 'rgba(4,30,46,.85)',
    toolInk: '#eaf6f4',
    toolBorder: 'rgba(110,231,216,.5)',
    noteBg: 'rgba(4,30,46,.86)',
    noteInk: '#eaf6f4',
    hover: 'rgba(30,80,100,.6)',
    footBg: 'rgba(5,26,42,.78)',
    footInk: '#e6f3fb',
    veil: 'linear-gradient(180deg,#06141fb8,transparent 22%,transparent 78%,#06141fb0)',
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
.n1k-graph .n1k-graphtools { position:absolute; z-index:7; bottom:56px; left:50%; transform:translateX(-50%); display:flex; align-items:center; gap:8px; }
.n1k-graph .n1k-graphtools button { font-size:15px; min-height:36px; padding:4px 12px; border-radius:18px; border:1px solid var(--n1k-g-tool-border); background:var(--n1k-g-tool-bg); color:var(--n1k-g-tool-ink); }
.n1k-graph .n1k-graphtools button[aria-pressed="true"] { border-color:var(--n1k-g-accent); box-shadow:0 0 0 1px var(--n1k-g-accent); font-weight:700; }
.n1k-graph .n1k-bridge-note { position:absolute; z-index:6; left:50%; top:52px; transform:translateX(-50%); font-size:15px; line-height:1.5; padding:4px 12px; border-radius:8px; background:var(--n1k-g-note-bg); color:var(--n1k-g-note-ink); pointer-events:none; white-space:nowrap; }
.n1k-graph .n1k-empty-guide { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:12px; width:100%; height:100%; padding:12px; text-align:center; }
.n1k-graph .n1k-empty-actions { display:flex; flex-wrap:wrap; justify-content:center; gap:8px; }
.n1k-graph .n1k-empty-actions button { font-size:15px; border:1px solid var(--n1k-g-tool-border); border-radius:8px; padding:6px 14px; color:var(--n1k-g-tool-ink); background:var(--n1k-g-tool-bg); }
.n1k-graph .n1k-empty-ok { font-size:15px; color:var(--n1k-g-ink); }
.n1k-graph .n1k-sea { background:var(--n1k-g-bg); color:var(--n1k-g-ink); }
.n1k-graph .n1k-sea::after { background:var(--n1k-g-veil); }
.n1k-graph .n1k-sea > .n1k-ambient { opacity:.34; filter:blur(26px) saturate(.4) brightness(1.25); }
.n1k-graph .n1k-sea [data-side="knowledge"] { color:var(--n1k-g-knowledge); }
.n1k-graph .n1k-sea [data-side="memory"] { color:var(--n1k-g-memory); }
.n1k-graph .n1k-sea .n1k-name strong { color:var(--n1k-g-strong); }
.n1k-graph .n1k-sea .n1k-name span { color:var(--n1k-g-sub); }
.n1k-graph .n1k-sea .n1k-name:enabled:hover { background:var(--n1k-g-hover); color:var(--n1k-g-ink); }
.n1k-graph .n1k-sea .n1k-noPoints { color:var(--n1k-g-ink); background:var(--n1k-g-note-bg); text-shadow:none; }
.n1k-graph .n1k-sea .n1k-lens, .n1k-graph .n1k-sea .n1k-labels { background:var(--n1k-g-tool-bg); border-color:var(--n1k-g-tool-border); color:var(--n1k-g-tool-ink); box-shadow:none; }
.n1k-graph .n1k-sea .n1k-lens button { color:var(--n1k-g-tool-ink); }
.n1k-graph .n1k-sea .n1k-lens [aria-pressed="true"] { background:var(--n1k-g-accent); color:var(--n1k-g-accent-ink); }
.n1k-graph .n1k-sea :focus-visible { outline-color:var(--n1k-g-accent); }
.n1k-graph .n1k-g2foot { background:var(--n1k-g-foot-bg); color:var(--n1k-g-foot-ink); }
.n1k-graph .n1k-zoom, .n1k-graph .n1k-zoom button { color:var(--n1k-g-foot-ink) !important; }
.n1k-graph .n1k-zoom button { background:var(--n1k-g-tool-bg) !important; border-color:var(--n1k-g-tool-border) !important; }
.n1k-graph .n1k-g2count { color:var(--n1k-g-foot-ink); }
.n1k-graph .n1k-node-labels text { fill:var(--n1k-g-label-fg); }
.n1k-graph .n1k-node-labels rect { fill:var(--n1k-g-label-bg); stroke:var(--n1k-g-line); }
.n1k-graph.n1k-abyss .n1k-sea { background:#0b1d2a; color:#eaf6f4; }
.n1k-graph.n1k-abyss .n1k-sea > .n1k-ambient { opacity:1; filter:blur(26px) brightness(.55) saturate(1.1); }
.n1k-graph.n1k-abyss .n1k-sea [data-side="knowledge"] { color:#e8b45c; }
.n1k-graph.n1k-abyss .n1k-sea [data-side="memory"] { color:#6ee7d8; }
.n1k-graph.n1k-abyss .n1k-contour-path { stroke:#6ee7d8; }
.n1k-graph.n1k-paper .n1k-contour-path { stroke:#c49a45; }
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
  const stroke = theme === 'abyss' ? '#6ee7d8' : '#c49a45';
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
  readonly bridgeOn: boolean;
  readonly theme: GraphTheme;
  readonly onToggleBridge: () => void;
  readonly onToggleTheme: () => void;
}

/** 图谱顶部工具栏：来源桥线开关（默认关）+ 双主题切换（默认纸海）。 */
export function GraphToolbar({ bridgeOn, theme, onToggleBridge, onToggleTheme }: GraphToolbarProps): ReactNode {
  return (
    <div className="n1k-graphtools" role="toolbar" aria-label="图谱工具栏">
      <button type="button" data-sf-cap="library.m09.source-bridges" aria-pressed={bridgeOn}
        style={{ fontSize: 15 }} onClick={onToggleBridge}>来源桥线</button>
      <button type="button" data-sf-cap="library.m32.dual-theme" aria-pressed={theme === 'abyss'}
        style={{ fontSize: 15 }} onClick={onToggleTheme}>{theme === 'abyss' ? '主题：深海' : '主题：纸海'}</button>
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
    <SfDialog open={open} title="导入 Markdown 文档" width={640} onClose={onClose}
      footer={
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" style={{ fontSize: 15 }} onClick={onClose}>取消</button>
          {!overwriteRequired ? (
            <button type="button" style={{ fontSize: 15 }} disabled={busy} onClick={() => void submit(false)}>{busy ? '导入中…' : '确认导入'}</button>
          ) : (
            <button type="button" style={{ fontSize: 15 }} disabled={busy || !confirmOverwrite} onClick={() => void submit(true)}>{busy ? '导入中…' : '确认覆盖同名文档'}</button>
          )}
        </div>
      }
    >
      <div style={{ display: 'grid', gap: 12, fontSize: 15 }}>
        <label style={{ fontSize: 15, display: 'grid', gap: 6 }}>
          文件名（含 .md）
          <input aria-label="文件名（含 .md）" value={name} onChange={(e) => { setName(e.target.value); setOverwriteRequired(false); setError(''); }} style={{ fontSize: 15 }} />
        </label>
        <label style={{ fontSize: 15, display: 'grid', gap: 6 }}>
          正文 Markdown
          <textarea aria-label="正文 Markdown" value={markdown} onChange={(e) => { setMarkdown(e.target.value); setOverwriteRequired(false); setError(''); }} rows={8} style={{ fontSize: 15 }} />
        </label>
        <label style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 8 }}>
          <input type="checkbox" checked={aiVisible} onChange={(e) => setAiVisible(e.target.checked)} />
          新文档允许 AI 读取（同名覆盖时保留原有不可见设置，不会自动放宽）
        </label>
        {overwriteRequired && (
          <label style={{ fontSize: 15, display: 'flex', alignItems: 'center', gap: 8, color: '#8A3B16' }}>
            <input type="checkbox" checked={confirmOverwrite} onChange={(e) => setConfirmOverwrite(e.target.checked)} />
            我已知晓这是覆盖已有文档，确认继续
          </label>
        )}
        {error && <div role="alert" style={{ fontSize: 15, color: '#b42318' }}>{error}</div>}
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
