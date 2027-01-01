import { useLayoutEffect, useRef, useState } from 'react';
import { VIEW_H, VIEW_W } from '../../pages/memory/graph/constellation.ts';
import type { SourceBridge } from './GraphExtras.tsx';

/** The two SVGs letterbox independently. Measuring their true transforms keeps
 * provenance lines on the stars during drag, zoom, font loading and resize. */
export function SourceLayer({ bridges }: { bridges: readonly SourceBridge[] }) {
  const layer = useRef<SVGSVGElement>(null);
  useLayoutEffect(() => {
    const svg = layer.current;
    const scene = svg?.parentElement;
    if (!svg || !scene) return;
    const nodes = new Map<string, SVGGElement>();
    scene.querySelectorAll<SVGGElement>('[data-node-id]').forEach(node => nodes.set(node.dataset.nodeId!, node));
    const lines = svg.querySelectorAll('line');
    const position = () => {
      const origin = svg.getBoundingClientRect();
      const endpoints = new Map<string, { x: number; y: number } | null>();
      const limits = new Map<SVGSVGElement, DOMRect>();
      const point = (id: string) => {
        if (endpoints.has(id)) return endpoints.get(id);
        const g = nodes.get(id);
        const pane = g?.ownerSVGElement;
        const matrix = g?.getScreenCTM?.();
        if (!matrix || !pane) return null;
        const bounds = limits.get(pane) ?? pane.getBoundingClientRect();
        limits.set(pane, bounds);
        const { e: x, f: y } = matrix;
        const inside = x > bounds.left && x < bounds.right && y > bounds.top && y < bounds.bottom;
        const xy = inside ? { x: x - origin.left, y: y - origin.top } : null;
        endpoints.set(id, xy);
        return xy;
      };
      const segments = bridges.map(b => [point(b.knowledgeId), point(b.memoryId)]);
      lines.forEach((line, index) => {
        const [a, b] = segments[index];
        line.style.visibility = a && b ? 'visible' : 'hidden';
        if (!a || !b) return;
        line.setAttribute('x1', String(a.x));
        line.setAttribute('y1', String(a.y));
        line.setAttribute('x2', String(b.x));
        line.setAttribute('y2', String(b.y));
      });
    };
    const size = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(position) : null;
    const motion = new MutationObserver(position);
    scene.querySelectorAll('.n1k-gsvg').forEach(canvas => size?.observe(canvas));
    scene.querySelectorAll('[data-plot-plane]').forEach(plane =>
      motion.observe(plane, { attributes: true, attributeFilter: ['transform'] }));
    position();
    return () => { motion.disconnect(); size?.disconnect(); };
  }, [bridges]);
  return <svg ref={layer} className="n1k-bridge-layer" data-bridge-layer="1" pointerEvents="none" aria-hidden="true">
    {bridges.map(line => <line key={line.id} className="n1k-bridge-line" data-bridge-line={line.id}
      data-bridge-rel={line.rel} stroke="#fcf2ac" strokeDasharray="4 4" strokeWidth={1} opacity={0.45}>
      <title>跨侧来源桥线 · {line.rel}</title>
    </line>)}
  </svg>;
}

export function usePlotSize() {
  const ref = useRef<SVGSVGElement>(null);
  const [size, update] = useState({ width: VIEW_W, height: VIEW_H, scale: 1 });
  useLayoutEffect(() => {
    if (!ref.current || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) update({ width, height, scale: Math.min(width / VIEW_W, height / VIEW_H) });
    });
    watch.observe(ref.current);
    return () => watch.disconnect();
  }, []);
  return { ref, ...size };
}
