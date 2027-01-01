import { Plate } from "../../atelier/Print.tsx";
/**
 * W3 项目跟进深化 · 成果审阅弹窗（8+2 真实预览 + 版内位置批注 + 采纳进下一版追踪）。
 *
 * - Every preview reads the verified immutable snapshot via `/superfish/api/n1/file?deliveryId=` (Range)
 *   or a preview payload recomputed from the snapshot bytes by W3ArtifactReviewService.
 * - A metadata fallback is explicitly labelled “基础预览（元信息兜底）”, never masqueraded as native.
 * - Annotations bind to the immutable deliveryId + snapshotSha256; switching versions reloads the
 *   view for that delivery only (no cross-version leak).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { N1OutcomeItem } from '../../../shared/stage-n1-contracts.ts';
import type { Workspace } from './common.tsx';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import {
  artifactStreamUrl, createW3ProjectClient, type W3AnnotationView, type W3ArtifactAnchor, type W3ArtifactView,
  type W3OutcomeVersions, type W3PreviewPayload, type W3ProjectClient,
} from './w3-client.ts';

const STYLES = `
.w3-ar {display:flex; flex-direction:column; gap:12px; min-width:0; font-size:15px; color:var(--pf-ink,var(--sf-ink))}
.w3-ar * {font-size:15px}
.w3-ar-layout {display:grid; grid-template-columns:240px minmax(0,1fr); gap:16px; min-height:0}
.w3-ar-list {display:flex; flex-direction:column; gap:8px; max-height:60vh; overflow:auto; border-right:1px solid var(--pf-line); padding-right:10px}
.w3-ar-list button {text-align:left; justify-content:flex-start}
.w3-ar-list button[aria-pressed=true] {font-weight:700}
.w3-ar-main {display:flex; flex-direction:column; gap:12px; min-width:0; max-height:60vh; overflow:auto}
.w3-ar-head {display:flex; flex-wrap:wrap; gap:8px; align-items:center}
.w3-ar-notice {padding:8px 12px; border:1px solid var(--sf-warn-border,var(--pf-line)); background:var(--pf-soft); border-radius:8px}
.w3-ar-preview {border:1px solid var(--pf-line); border-radius:8px; padding:12px; background:var(--pf-base); min-width:0}
.w3-ar-preview pre {margin:0; white-space:pre-wrap; word-break:break-word; font-family:ui-monospace,Consolas,monospace; font-size:15px; max-height:44vh; overflow:auto}
.w3-ar-preview img, .w3-ar-preview video {max-width:100%; max-height:44vh}
.w3-ar-preview table {border-collapse:collapse; min-width:100%}
.w3-ar-preview td, .w3-ar-preview th {border:1px solid var(--pf-line); padding:4px 8px; font-size:15px}
.w3-ar-ann {border-top:1px solid var(--pf-line); padding-top:8px; display:grid; gap:6px}
.w3-ar-ann article {border:1px solid var(--pf-line); border-radius:8px; padding:8px 10px; display:grid; gap:4px}
.w3-ar-row {display:flex; flex-wrap:wrap; gap:8px; align-items:center}
.w3-ar-muted {color:var(--pf-muted); font-size:15px}
.w3-ar svg {flex:none}
@media (max-width: 900px) {.w3-ar-layout {grid-template-columns:minmax(0,1fr)} .w3-ar-list {max-height:24vh}}
`;

/**
 * Y6: an unsubmitted annotation draft is cached per project + delivery in module memory so a
 * navTarget/showView unmount never discards what the user was typing. It is restored when the
 * same delivery is opened again, isolated per delivery, and cleared once the annotation is sent.
 */
const annotationDrafts = new Map<string, string>();
function annotationDraftKey(projectId: string, deliveryId: string): string {
  return `${projectId}:${deliveryId}`;
}

function fmtBytes(n: number | undefined): string {
  if (n == null) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function fmtTime(seconds: number): string {
  const s = Math.max(0, Math.round(seconds * 10) / 10);
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(1).padStart(4, '0')}`;
}

export function anchorLabel(anchor: W3ArtifactAnchor | undefined, lineStarts?: number[]): string {
  if (!anchor) return '';
  switch (anchor.kind) {
    case 'text': case 'range': {
      if (lineStarts && lineStarts.length) {
        const line = (byte: number) => { let i = 0; while (i + 1 < lineStarts.length && lineStarts[i + 1]! <= byte) i++; return i + 1; };
        return `第 ${line(anchor.start)}–${line(anchor.end)} 行（字节 ${anchor.start}–${anchor.end}）`;
      }
      return `文本区间（字节 ${anchor.start}–${anchor.end}）`;
    }
    case 'point': return `图片坐标（${anchor.x.toFixed(2)}, ${anchor.y.toFixed(2)}）`;
    case 'rect': return `框选区域（x ${anchor.x.toFixed(2)}, y ${anchor.y.toFixed(2)}, w ${anchor.w.toFixed(2)}, h ${anchor.h.toFixed(2)}）`;
    case 'time': return anchor.endSeconds != null ? `时间段 ${fmtTime(anchor.seconds)}–${fmtTime(anchor.endSeconds)}` : `时间点 ${fmtTime(anchor.seconds)}`;
    case 'table_cell': return `表格 ${anchor.sheet}!${anchor.cell}`;
    case 'page': return `第 ${anchor.page} 页`;
    default: return JSON.stringify(anchor);
  }
}

export function anchorForLines(lineStarts: number[], byteLength: number, fromLine: number, toLine: number): W3ArtifactAnchor | null {
  if (!Number.isInteger(fromLine) || !Number.isInteger(toLine) || fromLine < 1 || toLine < fromLine || toLine > lineStarts.length) return null;
  const start = lineStarts[fromLine - 1]!;
  const end = toLine < lineStarts.length ? lineStarts[toLine]! : byteLength;
  if (!(end >= start) || end > byteLength) return null;
  return { kind: 'text', start, end };
}

function mdBlocks(text: string): ReactNode[] {
  const lines = text.split(/\r?\n/);
  const out: ReactNode[] = [];
  let i = 0;
  let bullet = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.startsWith('```')) {
      const code: string[] = []; i++;
      while (i < lines.length && !lines[i]!.startsWith('```')) { code.push(lines[i]!); i++; }
      i++;
      out.push(<pre key={`c${i}`}><code>{code.join('\n')}</code></pre>);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) { const level = h[1]!.length; const Tag = (`h${Math.min(6, level + 1)}`) as 'h2'; out.push(<Tag key={`h${i}`}>{h[2]}</Tag>); i++; continue; }
    if (/^\s*[-*]\s+/.test(line)) { bullet++; out.push(<div key={`b${i}`}>• {line.replace(/^\s*[-*]\s+/, '')}</div>); i++; continue; }
    if (line.trim()) out.push(<p key={`p${i}`}>{line}</p>);
    i++;
  }
  return out;
}

function SheetTable({ sheet }: { sheet: NonNullable<W3PreviewPayload['sheets']>[number] }) {
  const colNum = (ref: string) => {
    let n = 0; for (const ch of ref.match(/[A-Z]+/)?.[0] ?? '') n = n * 26 + (ch.charCodeAt(0) - 64);
    return n;
  };
  const rowNum = (ref: string) => Number(ref.match(/\d+/)?.[0] ?? 0);
  const maxCol = Math.max(0, ...sheet.cells.map(c => colNum(c.ref)));
  const maxRow = Math.max(0, ...sheet.cells.map(c => rowNum(c.ref)));
  const map = new Map(sheet.cells.map(c => [c.ref, c.value]));
  const colName = (n: number) => { let s = ''; while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); } return s; };
  const rows: ReactNode[] = [];
  for (let r = 1; r <= Math.min(maxRow, 200); r++) {
    const cells: ReactNode[] = [];
    for (let c = 1; c <= Math.min(maxCol, 50); c++) {
      const ref = `${colName(c)}${r}`;
      cells.push(<td key={ref}>{String(map.get(ref) ?? '')}</td>);
    }
    rows.push(<tr key={r}><th>{r}</th>{cells}</tr>);
  }
  return <table><thead><tr><th>行</th>{Array.from({ length: Math.min(maxCol, 50) }, (_, i) => <th key={i}>{colName(i + 1)}</th>)}</tr></thead><tbody>{rows}</tbody></table>;
}

function Tree({ nodes }: { nodes: unknown[] }) {
  return <ul>{nodes.map((n, i) => {
    const node = n as { name?: string; size?: number; children?: unknown[] };
    return <li key={i}>{node.name}{node.size != null ? `（${node.size} B）` : ''}{node.children?.length ? <Tree nodes={node.children} /> : null}</li>;
  })}</ul>;
}

export interface ArtifactReviewDialogProps {
  open: boolean;
  onClose: () => void;
  projectId: string;
  projectName?: string;
  outcomes: N1OutcomeItem[];
  initialDeliveryId?: string;
  workspace: Workspace;
  apiBase?: string;
  client?: Pick<W3ProjectClient, 'listArtifactVersions' | 'getArtifactView' | 'captureArtifactSnapshot'
    | 'addArtifactAnnotation' | 'reviewArtifactAnnotation'>;
}

export function ArtifactReviewDialog(props: ArtifactReviewDialogProps) {
  const { open, onClose, projectId, projectName, workspace } = props;
  const w3 = useMemo(() => props.client ?? createW3ProjectClient({ baseUrl: props.apiBase }), [props.client, props.apiBase]);
  const [list, setList] = useState<W3OutcomeVersions[] | null>(null);
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState<string | undefined>(props.initialDeliveryId);
  const [view, setView] = useState<W3ArtifactView | null>(null);
  const [viewError, setViewError] = useState('');
  const [busy, setBusy] = useState(false);
  const activeDeliveryId = view?.deliveryId ?? selected;
  const draftKey = activeDeliveryId ? annotationDraftKey(projectId, activeDeliveryId) : '';
  const [draft, setDraft] = useState(() => (props.initialDeliveryId
    ? annotationDrafts.get(annotationDraftKey(projectId, props.initialDeliveryId)) ?? '' : ''));
  const draftKeyRef = useRef(draftKey);
  useEffect(() => {
    if (draftKeyRef.current === draftKey) return;
    draftKeyRef.current = draftKey;
    setDraft(draftKey ? annotationDrafts.get(draftKey) ?? '' : '');
  }, [draftKey]);
  const [lineFrom, setLineFrom] = useState('1');
  const [lineTo, setLineTo] = useState('1');
  const [timeSec, setTimeSec] = useState('0');
  const [timeEnd, setTimeEnd] = useState('');
  const [pointX, setPointX] = useState('0.5');
  const [pointY, setPointY] = useState('0.5');
  const [rectMode, setRectMode] = useState(false);
  const [rectX, setRectX] = useState('0.1');
  const [rectY, setRectY] = useState('0.1');
  const [rectW, setRectW] = useState('0.3');
  const [rectH, setRectH] = useState('0.3');
  const [sheetName, setSheetName] = useState('');
  const [cellRef, setCellRef] = useState('A1');
  const [pageNo, setPageNo] = useState('1');
  const [adoptTarget, setAdoptTarget] = useState<Record<string, string>>({});
  const [receipt, setReceipt] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');

  useEffect(() => { if (open) setSelected(props.initialDeliveryId); }, [open, props.initialDeliveryId]);

  const loadList = useCallback(async () => {
    setListError('');
    try { const r = await w3.listArtifactVersions(projectId); setList(r.outcomes); return r.outcomes; }
    catch (e) { setListError(e instanceof Error ? e.message : '读取成果版本失败'); return null; }
  }, [w3, projectId]);

  useEffect(() => {
    if (!open) return;
    setList(null); setView(null); setViewError(''); setListError(''); setNote('');
    void loadList().then(outcomes => {
      if (!outcomes) return;
      if (!selected) {
        const first = outcomes.find(o => o.versions.length)?.versions.find(v => v.accepted)
          ?? outcomes.find(o => o.versions.length)?.versions.at(-1);
        if (first) setSelected(first.deliveryId);
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const loadView = useCallback(async (deliveryId: string) => {
    setViewError('');
    try { const v = await w3.getArtifactView(projectId, deliveryId); setView(v); return v; }
    catch (e) { setViewError(e instanceof Error ? e.message : '读取预览失败'); return null; }
  }, [w3, projectId]);

  useEffect(() => { if (open && selected) void loadView(selected); }, [open, selected, loadView]);

  if (!open) return null;

  const doAction = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setNote('');
    try { await work(); } catch (e) { setNote(e instanceof Error ? e.message : '操作未完成，请稍后重试'); }
    finally { setBusy(false); }
  };

  const snapshotButton = <button type="button" className="pf-primary sf-btn sf-btn-primary" disabled={busy} onClick={() => doAction(async () => {
    await w3.captureArtifactSnapshot(projectId, view!.deliveryId); await loadView(view!.deliveryId); await loadList();
  })}>保存这一版并预览</button>;

  function makeAnchor(p: W3PreviewPayload): W3ArtifactAnchor | null {
    if (p.kind === 'text') {
      const a = anchorForLines(p.lineStarts ?? [], p.byteLength ?? 0, Number(lineFrom), Number(lineTo));
      if (!a) setNote('行号范围无效：请输入有效的起止行'); return a;
    }
    if (p.kind === 'image') return rectMode
      ? { kind: 'rect', x: Number(rectX), y: Number(rectY), w: Number(rectW), h: Number(rectH) }
      : { kind: 'point', x: Number(pointX), y: Number(pointY) };
    if (p.kind === 'video' || p.kind === 'audio') {
      const s = Number(timeSec); const e = timeEnd === '' ? undefined : Number(timeEnd);
      if (!Number.isFinite(s)) { setNote('请输入有效的时间秒数'); return null; }
      return e === undefined ? { kind: 'time', seconds: s } : { kind: 'time', seconds: s, endSeconds: e };
    }
    if (p.kind === 'spreadsheet') return { kind: 'table_cell', sheet: sheetName || p.sheets?.[0]?.name || '', cell: cellRef.toUpperCase() };
    if (p.kind === 'pdf') return { kind: 'page', page: Math.max(1, Number(pageNo) || 1) };
    return { kind: 'text', start: 0, end: view?.snapshot?.sizeBytes ?? 0 };
  }

  const review = (a: W3AnnotationView, verdict: string, extra?: { adoptedInDeliveryId?: string }) => doAction(async () => {
    await w3.reviewArtifactAnnotation(projectId, a.annotationId, { verdict, ...(extra ?? {}) });
    await loadView(view!.deliveryId);
  });

  const sendBack = (a: W3AnnotationView) => doAction(async () => {
    if (!view?.bySessionUid) return;
    const text = `【成果批注 · ${anchorLabel(a.anchor, view.preview.lineStarts)}】${a.body}\n请按这条意见修改并交付新一版。`;
    const result = await workspace.client.pushOutcomeAsk(view.outcomeId, { text, targetSessionUids: [view.bySessionUid], isRevision: true });
    setReceipt(prev => ({ ...prev, [a.annotationId]: result.receipt.honestSummary }));
    workspace.patch({ outcomes: workspace.data.outcomes.map(o => o.id === result.outcome.id ? result.outcome : o) });
  });

  const laterVersions = view ? (list?.find(o => o.outcomeId === view.outcomeId)?.versions
    .filter(v => v.deliveryId !== view.deliveryId && v.ordinal > (list?.find(o => o.outcomeId === view.outcomeId)?.versions.find(x => x.deliveryId === view.deliveryId)?.ordinal ?? 0)) ?? []) : [];

  return <SfDialog layoutKind="workspace" panelClassName="pf-root pf-pop sf-multiview pf-review" onRequestClose={()=>!busy} open onClose={onClose} title="成果审阅" subtitle={projectName ?? view?.outcomeName ?? ''}
    width="min(1000px, 94vw)" panelStyle={{ maxHeight: 'min(860px, 88vh)' }} dismissOnBackdrop={false}>
    <style>{STYLES}</style>
    <div className="w3-ar w3-ar-layout">
      <aside className="w3-ar-list" aria-label="成果版本列表">
        <strong>选择成果与版本</strong>
        {!list && !listError && <p className="w3-ar-muted"><SfLoading variant="inline" label="正在读取成果版本…" /></p>}
        {listError && <p role="alert" className="pf-danger">{listError}</p>}
        {list&&!list.some(o=>o.versions.length)&&<p className="w3-ar-muted">暂时没有可审阅的交付。</p>}
        {list?.map(o => <div key={o.outcomeId}>
          <strong>{o.outcomeName}</strong>{!o.versions.length&&<p className="w3-ar-muted">等待交付</p>}
          {o.versions.map(v => <button type="button" className="sf-btn sf-btn-sm" key={v.deliveryId} disabled={busy} aria-pressed={selected === v.deliveryId}
            onClick={() => setSelected(v.deliveryId)}>
            {v.versionLabel} · {v.title}{v.accepted ? ' 【定稿】' : ''}{v.snapshot ? '' : '（未生成快照）'}
          </button>)}
        </div>)}
      </aside>
      <main className="w3-ar-main" aria-label="成果审阅主区">
        {!selected && <p className="w3-ar-muted">请从左栏选择一个成果版本。</p>}
        {viewError && <p role="alert" className="pf-danger">{viewError}</p>}
        {view && <>
          <div className="w3-ar-head">
            <strong>{view.outcomeName} · {view.versionLabel} · {view.title}</strong>
            <span>{view.accepted ? '定稿版本' : '交付版本'}</span>
            {view.snapshot && <span className="w3-ar-muted">快照 {view.snapshot.snapshotSha256.slice(0, 12)}… · {fmtBytes(view.snapshot.sizeBytes)} · {view.drift === 'current' ? '与原件一致' : view.drift === 'changed' ? '原件已变更' : view.drift === 'missing' ? '原件缺失' : ''}</span>}
          </div>
          {!view.snapshot && view.preview.kind !== 'none' && view.kind !== 'text' && view.kind !== 'link' && <div className="w3-ar-notice">该版本还没有不可变快照，无法添加批注。{snapshotButton}</div>}
          {view.preview.kind === 'none' && <div className="ar-capture"><Plate subject="trunk" size={176}/><strong>留一份可批注的副本</strong><p>{view.preview.notice}</p><p>保存后，批注会跟随这一版。后续修改原件不会覆盖这里的内容。</p>{snapshotButton}</div>}
          {view.preview.kind !== 'none' && <PreviewBody view={view} apiBase={props.apiBase} />}
          {view.snapshot && <>
            <section className="w3-ar-ann" aria-label="添加批注">
              <strong>添加版内位置批注</strong>
              <div className="w3-ar-row">
                {view.preview.kind === 'text' && <>
                  <label>起始行<input aria-label="批注起始行" type="number" min={1} value={lineFrom} onChange={e => setLineFrom(e.target.value)} /></label>
                  <label>结束行<input aria-label="批注结束行" type="number" min={1} value={lineTo} onChange={e => setLineTo(e.target.value)} /></label>
                </>}
                {view.preview.kind === 'image' && <>
                  <label className="pf-check"><input type="checkbox" aria-label="框选区域批注" checked={rectMode} onChange={e => setRectMode(e.target.checked)} />框选区域批注</label>
                  {!rectMode && <>
                    <label>X（0–1）<input aria-label="图片坐标 X" value={pointX} onChange={e => setPointX(e.target.value)} /></label>
                    <label>Y（0–1）<input aria-label="图片坐标 Y" value={pointY} onChange={e => setPointY(e.target.value)} /></label>
                  </>}
                  {rectMode && <>
                    <label>X<input aria-label="框选 X" value={rectX} onChange={e => setRectX(e.target.value)} /></label>
                    <label>Y<input aria-label="框选 Y" value={rectY} onChange={e => setRectY(e.target.value)} /></label>
                    <label>宽<input aria-label="框选宽" value={rectW} onChange={e => setRectW(e.target.value)} /></label>
                    <label>高<input aria-label="框选高" value={rectH} onChange={e => setRectH(e.target.value)} /></label>
                  </>}
                </>}
                {(view.preview.kind === 'video' || view.preview.kind === 'audio') && <>
                  <label>时间（秒）<input aria-label="批注时间秒" value={timeSec} onChange={e => setTimeSec(e.target.value)} /></label>
                  <label>结束（秒，可选）<input aria-label="批注结束秒" value={timeEnd} onChange={e => setTimeEnd(e.target.value)} /></label>
                </>}
                {view.preview.kind === 'spreadsheet' && <>
                  <label>工作表<select aria-label="批注工作表" value={sheetName || view.preview.sheets?.[0]?.name || ''} onChange={e => setSheetName(e.target.value)}>
                    {(view.preview.sheets ?? []).map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
                  </select></label>
                  <label>单元格<input aria-label="批注单元格" value={cellRef} onChange={e => setCellRef(e.target.value)} /></label>
                </>}
                {view.preview.kind === 'pdf' && <label>页码<input aria-label="批注页码" type="number" min={1} value={pageNo} onChange={e => setPageNo(e.target.value)} /></label>}
              </div>
              <textarea className="sf-textarea" aria-label="批注内容" rows={2} value={draft} onChange={e => {
                const next = e.target.value;
                setDraft(next);
                if (draftKey) {
                  if (next) annotationDrafts.set(draftKey, next);
                  else annotationDrafts.delete(draftKey);
                }
              }} placeholder="写下这一处的意见" />
              <div className="w3-ar-row"><button type="button" className="pf-primary sf-btn sf-btn-primary" disabled={busy || !draft.trim()} onClick={() => doAction(async () => {
                const anchor = makeAnchor(view.preview); if (!anchor) return;
                const submittedKey = annotationDraftKey(projectId, view.deliveryId);
                const submittedSnapshot = draft;
                await w3.addArtifactAnnotation(projectId, view.deliveryId, anchor, submittedSnapshot.trim());
                // Compare-and-clear: only clear the cache/textarea when nothing new was typed while POST was in flight.
                if (annotationDrafts.get(submittedKey) === submittedSnapshot) {
                  annotationDrafts.delete(submittedKey);
                  if (draftKeyRef.current === submittedKey) setDraft('');
                }
                await loadView(view.deliveryId);
              })}>添加批注</button><span className="w3-ar-muted">批注绑定该版本的不可变快照（{view.snapshot.snapshotSha256.slice(0, 8)}…）</span></div>
            </section>
            <section className="w3-ar-ann" aria-label="批注列表">
              <strong>本版批注（{view.annotations.length}）</strong>
              {!view.annotations.length && <p className="w3-ar-muted">这一版还没有批注。</p>}
              {view.annotations.map(a => <article key={a.annotationId}>
                <div className="w3-ar-row"><strong>{anchorLabel(a.anchor, view.preview.lineStarts)}</strong><span>{a.adoption.label}</span></div>
                <p>{a.body}</p>
                {a.verdict === 'pending' && <div className="w3-ar-row">
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => review(a, 'confirmed')}>确认</button>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => review(a, 'iterate')}>要修改</button>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => review(a, 'rejected')}>驳回</button>
                  <select className="sf-input" aria-label={`采纳到下一版目标 ${a.annotationId}`} value={adoptTarget[a.annotationId] ?? ''} onChange={e => setAdoptTarget(p => ({ ...p, [a.annotationId]: e.target.value }))}>
                    <option value="">选择下一版…</option>
                    {laterVersions.map(v => <option key={v.deliveryId} value={v.deliveryId}>{v.versionLabel} · {v.title}</option>)}
                  </select>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy || !adoptTarget[a.annotationId]} onClick={() => review(a, 'adopted', { adoptedInDeliveryId: adoptTarget[a.annotationId]! })}>采纳进下一版</button>
                </div>}
                {a.verdict === 'adopted' && <span>已采纳进 {a.adoption.adoptedVersionLabel ?? a.adoptedInDeliveryId}</span>}
                {(a.verdict === 'confirmed' || a.verdict === 'iterate') && <div className="w3-ar-row">
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy || !view.bySessionUid} onClick={() => sendBack(a)}>{a.verdict === 'iterate' ? '把修改意见发回原席位' : '把确认意见发回原席位'}</button>
                  {!view.bySessionUid && <span className="w3-ar-muted">该版本没有来源会话，无法发回</span>}
                  {receipt[a.annotationId] && <span role="status">投递回执：{receipt[a.annotationId]}</span>}
                </div>}
              </article>)}
            </section>
            {!!view.adoptedFrom.length && <section className="w3-ar-ann" aria-label="上一版采纳到当前版本">
              <strong>上一版采纳到当前版本（{view.adoptedFrom.length}）</strong>
              {view.adoptedFrom.map(a => <article key={a.annotationId}><span>{anchorLabel(a.anchor)}</span> · {a.body}</article>)}
            </section>}
          </>}
          {note && <p role="alert">{note}</p>}
        </>}
      </main>
    </div>
  </SfDialog>;
}

function PreviewBody({ view, apiBase }: { view: W3ArtifactView; apiBase?: string }) {
  const p = view.preview;
  const media = p.url ?? artifactStreamUrl(view.deliveryId, apiBase);
  const notice = p.notice ? <div className="w3-ar-notice" role="note">{p.notice}</div> : null;
  if (p.kind === 'text') return <div className="w3-ar-preview">
    <div className="w3-ar-row"><span>{p.format === 'markdown' ? 'Markdown 安全渲染' : p.format === 'code' ? '代码阅读' : '文本预览'}</span><span className="w3-ar-muted">{p.lineCount ?? 0} 行 · {fmtBytes(p.byteLength)}</span></div>
    {p.format === 'markdown' ? <div>{mdBlocks(p.text ?? '')}</div> : <pre><code>{p.text ?? ''}</code></pre>}
    {p.truncated && <p className="w3-ar-muted">仅显示前 256 KB（共 {fmtBytes(p.byteLength)}）。</p>}
  </div>;
  if (p.kind === 'image') return <div className="w3-ar-preview"><img src={media} alt={view.title} />{notice}<p className="w3-ar-muted">{p.width}×{p.height} · {p.format}</p></div>;
  if (p.kind === 'video') return <div className="w3-ar-preview"><video controls preload="metadata" src={media} />{notice}<p className="w3-ar-muted">时长 {p.durationSeconds ?? '未知'} 秒</p></div>;
  if (p.kind === 'audio') return <div className="w3-ar-preview"><audio controls src={media} />{notice}</div>;
  if (p.kind === 'spreadsheet') return <div className="w3-ar-preview">{notice}{(p.sheets ?? []).map(s => <div key={s.name}><strong>{s.name}</strong><SheetTable sheet={s} /></div>)}</div>;
  if (p.kind === 'pdf') return <div className="w3-ar-preview"><p>{p.pageCount ?? '未知'} 页 · {p.title ?? ''}</p><iframe title="PDF 预览" src={media} style={{ width: '100%', height: '44vh' }} /><a href={media} target="_blank" rel="noopener noreferrer">在浏览器新标签打开</a></div>;
  if (p.kind === 'archive') return <div className="w3-ar-preview">{notice}<p>{p.entryCount} 个条目</p><Tree nodes={p.tree ?? []} /></div>;
  if (p.kind === 'link') return <div className="w3-ar-preview"><a href={p.url} target="_blank" rel="noopener noreferrer">{p.url}</a><p className="w3-ar-muted">{p.origin} · {p.protocol}</p></div>;
  if (p.kind === 'office') return <div className="w3-ar-preview"><div className="w3-ar-notice">{p.note}</div>{(p.paragraphs ?? []).map((x, i) => <p key={i}>{x}</p>)}</div>;
  if (p.kind === 'fallback') return <div className="w3-ar-preview">{notice}<p>{p.fileName} · {fmtBytes(p.sizeBytes)} · {p.mime ?? '未知类型'}</p>
    <p className="w3-ar-muted">哈希 {p.sha256?.slice(0, 16)}…</p><a href={media} target="_blank" rel="noopener noreferrer">下载 / 打开原文件</a></div>;
  return <div className="w3-ar-preview">{notice}</div>;
}
