import type { BrainGraphEdgeDto, BrainGraphNodeDto } from "../../../api.ts";

export const VIEW_W = 560;
export const VIEW_H = 408;
export const CENTER_X = VIEW_W / 2;
export const CENTER_Y = VIEW_H / 2;

// Reproducible placement even if the server returns tied results in a new order.
function seed(id: string): number {
  let value = 2166136261;
  for (let i = 0; i < id.length; i++) value = Math.imul(value ^ id.charCodeAt(i), 16777619);
  return (value >>> 0) / 4294967296;
}

export function arrange(nodes: readonly BrainGraphNodeDto[], edges: readonly BrainGraphEdgeDto[], focus: string | null) {
  const ranked = [...nodes].sort((a,b) => b.degree - a.degree || seed(a.id) - seed(b.id));
  const peak = Math.max(1, ranked[0]?.degree ?? 0);
  const positioned = ranked.map((node, i) => {
    const angle = i * 2.39996 + seed(node.id) * .6;
    const radius = Math.sqrt(i) * 22;
    const power = Math.sqrt(node.degree / peak);
    return { node, r: 2.25 + 5.4 * power, power,
      x: Math.cos(angle) * radius, y: Math.sin(angle) * radius * .76, vx:0, vy:0 };
  });
  const byId = new Map(positioned.map(p => [p.node.id, p]));
  const links = edges.flatMap(edge => {
    const a = byId.get(edge.from), b = byId.get(edge.to);
    return a && b ? [{a,b,edge}] : [];
  });

  // A short, bounded spring simulation. Only genuine edges apply attraction.
  // It's run when the data changes, never on zoom, hover, drag or animation.
  for (let t = 0; t < 165; t++) {
    for (const p of positioned) {
      p.vx -= p.x * .0038;
      p.vy -= p.y * .006;
    }
    for (let i = 0; i < positioned.length; i++) {
      const a = positioned[i]!;
      for (let j = 0; j < i; j++) {
        const b = positioned[j]!;
        const dx = a.x - b.x, dy = a.y - b.y;
        const d2 = dx*dx + dy*dy + .01;
        const d = Math.sqrt(d2);
        const collision = Math.max(0, a.r + b.r + 13 - d);
        const force = (4.2 / (1 + d*.018) + collision * d * .23) / d2;
        a.vx += dx * force; a.vy += dy * force;
        b.vx -= dx * force; b.vy -= dy * force;
      }
    }
    for (const {a,b,edge} of links) {
      const dx = b.x-a.x, dy = b.y-a.y;
      const length = Math.sqrt(dx*dx + dy*dy) || 1;
      const force = (1 - (29 + a.r + b.r) / length) * (edge.dashed ? .009 : .025);
      a.vx += dx * force; a.vy += dy * force;
      b.vx -= dx * force; b.vy -= dy * force;
    }
    for (const p of positioned) {
      if (p.node.id === focus) { p.x = p.y = p.vx = p.vy = 0; continue; }
      p.x += p.vx *= .7;
      p.y += p.vy *= .7;
    }
  }
  const spanX = Math.max(140, ...positioned.map(p=>Math.abs(p.x)));
  const spanY = Math.max(120, ...positioned.map(p=>Math.abs(p.y)));
  for (const p of positioned) {
    p.x = CENTER_X + (CENTER_X - 33) * p.x / spanX;
    p.y = CENTER_Y + (CENTER_Y - 22) * p.y / spanY;
  }
  const paths = links.map(({a,b,edge}) => {
    const dx = b.x - a.x, dy = b.y - a.y;
    const d = Math.hypot(dx,dy) || 1;
    const bend = .055 + seed(edge.id)*.1;
    const path = a === b ? `M${a.x-3},${a.y-3}c-27,-30 33,-30 7,0` :
      `M${a.x + dx/d*a.r},${a.y + dy/d*a.r}Q${(a.x+b.x)/2 + dy*bend},${(a.y+b.y)/2 - dx*bend} ${b.x - dx/d*(b.r+2)},${b.y - dy/d*(b.r+2)}`;
    return {a,b,edge,path};
  });
  return {positioned, byId, paths};
}

type Point = ReturnType<typeof arrange>["positioned"][number];
function pointLayer(point: Point): number {
  const layer = point.node.meta.layer;
  return typeof layer === 'number' ? layer : point.node.hop + 1;
}

// Reserve room for the most connected labels without covering another hub.
export function captions(points: Point[], important: string, matches: Set<string> | null) {
  const used: Array<{x:number; y:number; w:number; text:string; p:Point}> = [];
  const ordered = points.slice().sort((a,b) => Number(b.node.id === important) - Number(a.node.id === important));
  for (const p of ordered) {
    if (matches && !matches.has(p.node.id) && p.node.id !== important) continue;
    if (used.some(l => Math.hypot(l.p.x-p.x,l.p.y-p.y) < 92)) continue;
    const clean = Array.from(p.node.label.trim());
    const text = clean.length > 10 ? clean.slice(0,9).join("") + "…" : clean.join("");
    const w = 10 + Array.from(text).reduce((s,c)=> s + (c.charCodeAt(0)>255 ? 7.5 : 4.3),0);
    const candidates = [-1,1].flatMap(dir=>[-1,1].flatMap(up=>[28,44,60].map(h=>({
      x:Math.min(VIEW_W-w-6,Math.max(w+6,p.x+dir*(w+16))), y:p.y+up*h,
    }))));
    let score = Infinity;
    let best;
    for (const {x,y} of candidates) {
      if (y < 15 || y > VIEW_H-15 || used.some(b=>Math.abs(b.x-x)<w+b.w+8 && Math.abs(b.y-y)<32)) continue;
      const cost = points.reduce((v,b)=>v+(Math.abs(b.x-x)<w+b.r && Math.abs(b.y-y)<14+b.r ? 1+9*b.power : 0),0)
        + Math.abs(y-p.y)*.05;
      if (cost < score) { best = {x,y,w,text,p}; score = cost; }
    }
    if (best) used.push(best);
    if (used.length === (important ? 1 : 4)) break;
  }
  return used;
}

export type CaptionLayoutOptions = {
  maxLabels?: number;
  minSpacing?: number;
  matches?: ReadonlySet<string> | null;
};

export type CaptionPlacement = {
  x: number;
  y: number;
  w: number;
  text: string;
  p: Point;
};

/**
 * Readable labels for the N1 graph polish pass. The legacy `captions` function
 * remains untouched for 2.11.2 callers; this helper opts into a larger, active
 * neighbourhood-aware label budget without changing the classic engine.
 */
export function layoutLabels(points: readonly Point[], activeId: string | null, options: CaptionLayoutOptions = {}): CaptionPlacement[] {
  const maxLabels = Math.max(1, options.maxLabels ?? (activeId ? 1 : 4));
  const minSpacing = options.minSpacing ?? 92;
  const matches = options.matches ?? null;
  const activePointExists = activeId ? points.some(point => point.node.id === activeId) : false;
  const filterMatches = matches && activePointExists ? matches : null;
  const ordered = points.slice().sort((a, b) =>
    Number(b.node.id === activeId) - Number(a.node.id === activeId)
    || Number(filterMatches?.has(b.node.id) ?? false) - Number(filterMatches?.has(a.node.id) ?? false)
    || b.node.degree - a.node.degree
    || pointLayer(a) - pointLayer(b)
    || a.node.label.localeCompare(b.node.label)
    || a.node.id.localeCompare(b.node.id),
  );
  const used: CaptionPlacement[] = [];
  for (const p of ordered) {
    if (filterMatches && !filterMatches.has(p.node.id) && p.node.id !== activeId) continue;
    if (used.some(label => Math.hypot(label.p.x - p.x, label.p.y - p.y) < minSpacing)) continue;
    const chars = Array.from(p.node.label.trim());
    const text = chars.length > 12 ? chars.slice(0, 11).join('') + '…' : chars.join('');
    const textWidth = chars.slice(0, 12).reduce((sum, char) => sum + (char.charCodeAt(0) > 255 ? 15 : 8.5), 0);
    const halfWidth = Math.max(24, (textWidth + 20) / 2);
    const offsets = activeId ? [26, 40, 56, 72] : [28, 44, 60];
    const candidates = [-1, 1].flatMap(dir => [-1, 1].flatMap(up => offsets.map(offset => ({
      x: Math.min(VIEW_W - halfWidth - 6, Math.max(halfWidth + 6, p.x + dir * (halfWidth + 16))),
      y: Math.min(VIEW_H - 54, Math.max(54, p.y + up * offset)),
    }))));
    let best: CaptionPlacement | undefined;
    let score = Infinity;
    for (const candidate of candidates) {
      const overlapsLabel = used.some(label =>
        Math.abs(label.x - candidate.x) < label.w + halfWidth + 12
        && Math.abs(label.y - candidate.y) < 30,
      );
      if (overlapsLabel) continue;
      const pointPenalty = points.reduce((sum, other) => sum + (
        other !== p
        && Math.abs(other.x - candidate.x) < halfWidth + other.r + 10
        && Math.abs(other.y - candidate.y) < 15 + other.r
          ? 1 + 9 * other.power
          : 0
      ), 0);
      const candidateScore = pointPenalty + Math.abs(candidate.y - p.y) * .05;
      if (candidateScore < score) {
        best = { ...candidate, w: halfWidth, text, p };
        score = candidateScore;
      }
    }
    if (best) used.push(best);
    if (used.length >= maxLabels) break;
  }
  return used;
}
