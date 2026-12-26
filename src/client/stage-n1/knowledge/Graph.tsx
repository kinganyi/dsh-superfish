import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KnowledgeApiClient, N1GraphNode, N1KnowledgeGraphPayload } from '../../../shared/stage-n1-contracts.ts';
import { pelagic } from './assets/pelagic.ts';
import { indexGraph, positionNodes, type Depth, type Point, type Side } from './layout.ts';
import { Icon, ReadState, useRead } from './ui.tsx';

const sides = ['knowledge', 'memory'] as const;
const sideName = { knowledge: '我的知识库', memory: 'AI 记忆与职能' };
const kindName = { doc: '文档', folder: '目录', memory: '记忆', skill: '职能' };

function cleanSummary(raw: string, title = ''): string {
  let text = (raw || '').replace(/\r?\n/g, ' ').trim();
  text = text
    .replace(/^---\s*(?:tags\s*:[^\n]*?\]\s*)?---\s*/i, '')
    .replace(/(?:^|\s+)#{1,6}\s+/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (title && text.startsWith(title + ' ')) text = text.slice(title.length + 1).trim();
  return text;
}

function cleanMeta(subtitle: string | undefined, tags: readonly string[], fallback: string): string {
  const parts = [subtitle || '', ...tags].flatMap(s => s.split(' · ')).map(s => s.trim()).filter(Boolean);
  const dedup = Array.from(new Set(parts));
  return dedup.join(' · ') || fallback;
}

type Props = {
  client: KnowledgeApiClient;
  graph: N1KnowledgeGraphPayload;
  selected?: string;
  pending: boolean;
  locked: boolean;
  onLock: (locked: boolean) => void;
  onSelect: (id?: string) => void;
  onRead: (side: Side, id?: string) => void;
  onReviewed: (message: string) => void;
  onClearPending: () => void;
};

function Provenance({ node, client, close }: { node: N1GraphNode; client: KnowledgeApiClient; close: () => void }) {
  const request = useCallback(() => client.getItemProvenance(node.readerRef), [client, node.readerRef]);
  const state = useRead(request);
  return <aside className="n1k-origin" aria-label="记忆来历" onKeyDown={e => { if (e.key === 'Escape') close(); }}>
    <div className="n1k-line"><strong className="n1k-cut">{state.data?.title || '记忆来历'}</strong>
      <button type="button" autoFocus aria-label="关闭来历" onClick={close}><Icon name="close" /></button></div>
    {state.data ? <p>{state.data.body || '没有留存来源记录。'}</p> : <ReadState label="来历" {...state} />}
  </aside>;
}

function Caption({ side, node, client, onRead, onReviewed, pending, onClearPending, onLock }: Props & { side: Side; node?: N1GraphNode }) {
  const [origin, setOrigin] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const memory = side === 'memory';
  if (!node) return <div className="n1k-leaf n1k-empty">
    <strong>{sideName[side]}</strong>
    <span>{pending && memory ? '没有待核对的记忆了。' : memory ? '没有关联的记忆或职能。' : '没有关联的原文。'}</span>
    {pending && memory ? <button type="button" onClick={onClearPending}>返回全景</button>
      : <button type="button" onClick={() => onRead(side)}>全部查阅 <Icon name="arrow" /></button>}
  </div>;
  const review = async (action: 'approve' | 'reject') => {
    if (saving) return;
    setSaving(true); setFailed(false); onLock(true);
    try {
      await client.reviewMemoryItem({ memoryId: node.id, action });
      onReviewed(action === 'approve' ? '已采纳这条记忆。' : '已拒绝这条记忆。');
    } catch { setFailed(true); setSaving(false); }
    finally { onLock(false); }
  };
  const read = () => onRead(side, node.readerRef);
  return <div className="n1k-leaf" data-side={side}>
    <div className="n1k-line">
      <span className="n1k-mark"><Icon name={memory ? node.kind === 'skill' ? 'skill' : 'memory' : 'bookmark'} /></span>
      <button type="button" className="n1k-leafTitle n1k-cut" title={node.title} onClick={read}>{node.title}</button>
      {memory && node.pendingCheck && <span className="n1k-flag">待核对</span>}
      <button type="button" className="n1k-action" disabled={!node.readerRef} aria-expanded={memory ? origin : undefined}
        onClick={memory ? () => setOrigin(!origin) : read}>{memory ? '看来历' : '读原文'} <Icon name="arrow" /></button>
    </div>
    <p className="n1k-preview" title={cleanSummary(node.preview, node.title)}>{cleanSummary(node.preview, node.title) || '暂无摘要'}</p>
    <div className="n1k-line n1k-meta">
      <span className="n1k-cut" title={cleanMeta(node.subtitle, node.tags, kindName[node.kind])}>{cleanMeta(node.subtitle, node.tags, kindName[node.kind])}</span>
      {memory && node.pendingCheck && node.id.startsWith('proposal:') && <>
        {failed && <span className="n1k-danger" role="alert">未提交，请重试</span>}
        <button type="button" disabled={saving} onClick={() => void review('reject')}>拒绝</button>
        <button type="button" className="n1k-primary" disabled={saving} onClick={() => void review('approve')}>{saving ? '提交中…' : '采纳'}</button>
      </>}
    </div>
    {origin && <Provenance node={node} client={client} close={() => setOrigin(false)} />}
  </div>;
}

function Connections({ points, links, selected }: { points: Point[]; links: N1KnowledgeGraphPayload['edges']; selected: Set<string> }) {
  const locations = new Map(points.map(p => [p.node.id, p]));
  return <svg className="n1k-links" aria-hidden="true" viewBox="0 0 1000 300" preserveAspectRatio="none">
    {links.map(link => {
      const a = locations.get(link.from), b = locations.get(link.to);
      if (!a || !b) return null;
      const lit = selected.has(link.from) || selected.has(link.to);
      const cross = a.node.side !== b.node.side;
      const bend = (a.y + b.y > 300 ? -1 : 1) * (cross ? 50 : 30);
      const d = `M${a.x},${a.y} Q${(a.x + b.x) / 2},${(a.y + b.y) / 2 + bend} ${b.x},${b.y}`;
      return <g key={link.id} data-side={a.node.side}>
        <path d={d} stroke={cross ? '#d1fff0' : 'currentColor'} strokeWidth={lit ? 1.7 : 1.1}
          strokeOpacity={lit ? .98 : .58} vectorEffect="non-scaling-stroke" />
        {lit && <path d={d} className="n1k-current" stroke="white" strokeDasharray="3 42" strokeWidth="2" />}
      </g>;
    })}
  </svg>;
}

export function Graph(props: Props) {
  const { graph, selected, onSelect, pending, onRead } = props;
  const [depth, setDepth] = useState<Record<Side, Depth>>({ knowledge: 0, memory: 0 });
  const [labels, setLabels] = useState(true);
  const [size, setSize] = useState({ w: 1100, h: 300 });
  const canvas = useRef<HTMLDivElement>(null);
  const seaRef = useRef<HTMLElement>(null);
  const { peers, links } = useMemo(() => indexGraph(graph), [graph]);
  useEffect(() => {
    const area = seaRef.current ?? canvas.current;
    if (!area || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const { width: w, height: h } = entry.contentRect;
      if (w && h) setSize({ w, h });
    });
    observer.observe(area);
    return () => observer.disconnect();
  }, []);
  const visible = useMemo(() => {
    const allowed = (n: N1GraphNode) => !pending || (n.side === 'memory' ? n.pendingCheck : peers.get(n.id)?.some(p => p.pendingCheck));
    return graph.nodes.filter(n => allowed(n) && (!depth[n.side] || n.layer <= depth[n.side]));
  }, [graph, depth, pending, peers]);
  const ids = new Set(visible.map(n => n.id));
  const partner = (n: N1GraphNode) => peers.get(n.id)?.find(other => ids.has(other.id));
  const anchor = visible.find(n => n.id === selected) ?? (pending ? visible.find(n => n.side === 'memory') : visible.find(partner));
  const peer = anchor && partner(anchor);
  const pair = (side: Side) => anchor ? (anchor.side === side ? anchor : peer) : visible.find(n => n.side === side);
  const ART_W = 2061, ART_H = 763;
  const scale = Math.min(size.w / ART_W, size.h / ART_H) || 1;
  const fw = Math.max(1, Math.round(ART_W * scale)), fh = Math.max(1, Math.round(ART_H * scale));
  const fl = Math.round((size.w - fw) / 2), ft = Math.round((size.h - fh) / 2);
  const highlightOn = Boolean(selected || anchor);
  const groups = sides.map(side => {
    const nodes = visible.filter(n => n.side === side);
    const node = pair(side);
    const points = positionNodes(nodes, node, fw, fh);
    return { side, node, points, total: nodes.length };
  });
  const points = groups.flatMap(g => g.points);
  const selectedIds = new Set(groups.flatMap(g => g.node ? [g.node.id] : []));
  const choose = (node: N1GraphNode) => {
    // Follow an explicit cross-link even if its other end was hidden by a lens.
    const other = node.side === 'knowledge' ? 'memory' : 'knowledge';
    if (depth[other] && !partner(node) && peers.has(node.id)) setDepth({ ...depth, [other]: 0 });
    onSelect(node.id);
  };
  const { knowledgeCount: left, memoryCount: right } = graph;
  return <div className="n1k-spread" inert={props.locked} aria-busy={props.locked}>
    <section className="n1k-sea" aria-label="双图谱" ref={seaRef}>
      <img className="n1k-ambient" src={pelagic} alt="" aria-hidden="true" draggable={false} />
      <div className="n1k-art-frame" style={{ position: 'absolute', left: fl, top: ft, width: fw, height: fh }}>
      <img className="n1k-clear-art" src={pelagic} alt="深海里相映的两只水母，左侧暖金，右侧青蓝" draggable={false} />
      <div className="n1k-plane" ref={canvas}>
        <Connections points={points} links={links} selected={selectedIds} />
        {points.map(({ node, x, y, labelled }) => <button type="button" className="n1k-dot" key={node.id}
          aria-label={`${kindName[node.kind]} · ${node.title}`} aria-pressed={highlightOn && selectedIds.has(node.id)}
          data-side={node.side} data-kind={node.kind} data-layer={node.layer} data-pending={node.pendingCheck}
          style={{ left: `${x / 10}%`, top: `${y / 3}%` }} onClick={() => choose(node)}>
          <span className="n1k-star" />
          <span className="n1k-tooltip n1k-cut" data-show={labels && labelled} aria-hidden="true"
            style={{ maxWidth: Math.min(170, fw * .19, Math.min(x, 1000 - x) * fw / 500 - 8) }}>{node.title}</span>
        </button>)}
      </div>
      </div>
      {groups.map(({ side, points: shown, total }) => <div key={side} className="n1k-lobe" data-side={side}>
        <button type="button" className="n1k-name" onClick={() => onRead(side)}>
          <strong>{sideName[side]} <Icon name="arrow" /></strong>
          <span>{side === 'knowledge' ? `${left.docs} 篇文档 · ${left.links} 条关联` : `${right.memories} 条记忆 · ${right.skills} 项职能`}
            {total > shown.length && ` · 图示 ${shown.length} 项`}</span>
        </button>
        {!total && <span className="n1k-noPoints">{depth[side] ? '这一层没有条目' : pending ? side === 'knowledge' ? '暂无关联原文' : '暂时没有待核对项' : side === 'knowledge' ? '还没有知识文档' : '还没有记忆或职能'}</span>}
        <div className="n1k-lens" role="group" aria-label={side === 'knowledge' ? '知识图谱层数' : '记忆图谱层数'}>
          {([0, 1, 2, 3] as const).map(d => <button key={d} type="button" aria-pressed={depth[side] === d}
            title={d ? `显示前 ${d} 层（含第 1 层至第 ${d} 层）` : '显示全部层级'}
            onClick={() => setDepth({ ...depth, [side]: d })}>{d ? `${d}层` : '全景'}</button>)}
        </div>
      </div>)}
      <button type="button" className="n1k-labels" aria-pressed={labels} onClick={() => setLabels(!labels)}>
        <Icon name="label" />{labels ? '收起标注' : '显示标注'}
      </button>
    </section>
    <div className="n1k-compare" aria-live="polite">
      {groups.map(({ side, node }) => <Caption {...props} key={`${side}:${node?.id}`} side={side} node={node} />)}
    </div>
  </div>;
}
