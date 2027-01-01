import { Plate } from '../../atelier/Print.tsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { KnowledgeApiClient, N1CorpusSegment, N1CorpusSessionRef, N1CorpusTranscript } from '../../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../../components/SfLoading.tsx';
import { CorpusResourceModal } from '../../modals/CorpusResourceModal.tsx';
import { formatLocalTime as formatCorpusTime } from '../../utils/format.ts';

export type CorpusSelection = { ref: N1CorpusSessionRef; anchorSegmentId?: number };

type Props = { client: KnowledgeApiClient; openSession: (hostSessionId: string) => void; selection: CorpusSelection | null };
type FormState = { kind: 'excerpt'; segId: number } | null;
type CorpusSegmentView = N1CorpusSegment & {
  sourceTruncated?: boolean | null;
  sourceOriginalChars?: number | null;
  previewTruncated?: boolean;
};

export { formatCorpusTime };

export function corpusRole(role: string): string {
  return role === 'user' ? '用户' : role === 'assistant' ? '伙伴' : role;
}

const textOf = (err: unknown, fallback = '加载失败，请稍后重试') => err instanceof Error && err.message ? err.message : fallback;
const mergeSegments = (items: N1CorpusSegment[]) => {
  const map = new Map<number, N1CorpusSegment>();
  for (const item of items) if (!map.has(item.id)) map.set(item.id, item);
  return [...map.values()].sort((a, b) => a.id - b.id);
};
const clip = (text: string, n: number) => text.replace(/\s+/g, ' ').slice(0, n);

export function CorpusReader({ client, openSession, selection }: Props) {
  const host = selection?.ref.host ?? '';
  const sessionId = selection?.ref.sessionId ?? '';
  const anchor = selection?.anchorSegmentId;
  const selectionKey = selection ? `${host}\u0000${sessionId}\u0000${selection.ref.volumeId ?? ''}\u0000${anchor ?? ''}` : '';
  const [transcript, setTranscript] = useState<N1CorpusTranscript>();
  const [segments, setSegments] = useState<N1CorpusSegment[]>([]);
  const [hasMoreBefore, setHasMoreBefore] = useState(false);
  const [hasMoreAfter, setHasMoreAfter] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [beforeBusy, setBeforeBusy] = useState(false);
  const [afterBusy, setAfterBusy] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [details, setDetails] = useState<Record<number, N1CorpusSegment>>({});
  const [detailBusy, setDetailBusy] = useState<Record<number, boolean>>({});
  const [detailError, setDetailError] = useState<Record<number, string>>({});
  const [form, setForm] = useState<FormState>(null);
  const [formTitle, setFormTitle] = useState(''); const [formText, setFormText] = useState('');
  const [formError, setFormError] = useState('');
  const [formBusy, setFormBusy] = useState(false);
  const [resourceSegmentId, setResourceSegmentId] = useState<number | null>(null);
  const [receipts, setReceipts] = useState<Record<number, { memory?: string; resource?: string }>>({});
  const epoch = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollComp = useRef<{ token: number; h: number; top: number } | null>(null);
  const scrollToken = useRef(0);
  const scrollCommit = useRef(0);
  const anchorDone = useRef('');
  const submitSeq = useRef(0);
  const activeContext = useRef('');
  activeContext.current = `${selectionKey}#${form?.segId ?? ''}`;

  useEffect(() => {
    if (!selection) return;
    const my = ++epoch.current;
    let live = true;
    submitSeq.current += 1; scrollComp.current = null; scrollCommit.current = 0; anchorDone.current = '';
    setTranscript(undefined); setSegments([]); setHasMoreBefore(false); setHasMoreAfter(false);
    setBeforeBusy(false); setAfterBusy(false);
    setExpanded(new Set()); setDetails({}); setDetailBusy({}); setDetailError({});
     setForm(null); setResourceSegmentId(null); setFormBusy(false); setReceipts({}); setError(''); setLoading(true);
    void (async () => {
      try {
        const t = await client.getCorpusTranscript({ host, sessionId, ...(selection.ref.volumeId ? { volumeId: selection.ref.volumeId } : {}),
          ...(anchor !== undefined ? { anchorSegmentId: anchor } : {}), limit: 40 });
        if (!live || my !== epoch.current) return;
        setTranscript(t); setSegments(t.segments); setHasMoreBefore(t.hasMoreBefore); setHasMoreAfter(t.hasMoreAfter);
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      } catch (err) { if (live && my === epoch.current) setError(textOf(err)); }
      finally { if (live && my === epoch.current) setLoading(false); }
    })();
    return () => { live = false; };
  }, [client, selectionKey, reload]);

  useEffect(() => () => { epoch.current += 1; }, []);

  useLayoutEffect(() => {
    const snap = scrollComp.current;
    if (!snap || !scrollRef.current || snap.token !== scrollCommit.current) return;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight - snap.h + snap.top;
    scrollComp.current = null; scrollCommit.current = 0;
  }, [segments]);

  useLayoutEffect(() => {
    if (anchor === undefined || !transcript || anchorDone.current === selectionKey) return;
    const candidates = scrollRef.current?.querySelectorAll<HTMLElement>('[data-segment-id]');
    if (!candidates) return;
    const target = Array.from(candidates).find(el => el.dataset.segmentId === String(anchor));
    if (!target) return;
    anchorDone.current = selectionKey;
    target.scrollIntoView?.({ block: 'center' });
  }, [segments, transcript, anchor, selectionKey]);

  const loadBefore = async () => {
    if (beforeBusy || !segments.length) return;
    const my = epoch.current; const first = segments[0].id;
    setBeforeBusy(true); setError('');
    const token = ++scrollToken.current;
    scrollComp.current = scrollRef.current ? { token, h: scrollRef.current.scrollHeight, top: scrollRef.current.scrollTop } : null;
    try {
      const t = await client.getCorpusTranscript({ host, sessionId, volumeId: transcript?.session.volumeId ?? selection?.ref.volumeId,
        before: first, limit: 40 });
      if (my !== epoch.current) { if (scrollComp.current?.token === token) scrollComp.current = null; return; }
      scrollCommit.current = token;
      setSegments(prev => mergeSegments([...t.segments, ...prev]));
      setHasMoreBefore(t.hasMoreBefore);
    } catch (err) { if (my === epoch.current) { if (scrollComp.current?.token === token) scrollComp.current = null; setError(textOf(err)); } }
    finally { if (my === epoch.current) setBeforeBusy(false); }
  };
  const loadAfter = async () => {
    if (afterBusy || !segments.length) return;
    const my = epoch.current; const last = segments[segments.length - 1].id;
    setAfterBusy(true); setError('');
    try {
      const t = await client.getCorpusTranscript({ host, sessionId, volumeId: transcript?.session.volumeId ?? selection?.ref.volumeId,
        after: last, limit: 40 });
      if (my !== epoch.current) return;
      setSegments(prev => mergeSegments([...prev, ...t.segments]));
      setHasMoreAfter(t.hasMoreAfter);
    } catch (err) { if (my === epoch.current) setError(textOf(err)); }
    finally { if (my === epoch.current) setAfterBusy(false); }
  };
  const loadDetail = async (seg: N1CorpusSegment) => {
    if (details[seg.id] || detailBusy[seg.id]) return;
    const my = epoch.current;
    setDetailBusy(prev => ({ ...prev, [seg.id]: true })); setDetailError(prev => ({ ...prev, [seg.id]: '' }));
    try {
      const full = await client.getCorpusSegment({ segmentId: seg.id, volumeId: transcript?.session.volumeId ?? selection?.ref.volumeId });
      if (my === epoch.current) setDetails(prev => ({ ...prev, [seg.id]: full }));
    } catch (err) { if (my === epoch.current) setDetailError(prev => ({ ...prev, [seg.id]: textOf(err) })); }
    finally { if (my === epoch.current) setDetailBusy(prev => ({ ...prev, [seg.id]: false })); }
  };
  const toggleTool = (seg: N1CorpusSegment) => {
    if (expanded.has(seg.id)) { setExpanded(prev => { const next = new Set(prev); next.delete(seg.id); return next; }); return; }
    setExpanded(prev => new Set(prev).add(seg.id));
    void loadDetail(seg);
  };
  const sourceText = (seg: N1CorpusSegment) => details[seg.id]?.text ?? seg.text;
  const openExcerpt = (seg: N1CorpusSegment) => {
    submitSeq.current += 1; setFormBusy(false);
    setForm({ kind: 'excerpt', segId: seg.id }); setFormError('');
    setFormTitle(`摘录：${transcript?.session.title ?? ''}`.slice(0, 40));
    setFormText(sourceText(seg));
  };
  const openResourceModal = (seg: N1CorpusSegment) => {
    submitSeq.current += 1; setForm(null); setFormBusy(false); setFormError('');
    setResourceSegmentId(seg.id);
  };
  const submit = async () => {
    if (!form || formBusy) return;
    const seg = segments.find(s => s.id === form.segId); if (!seg) return;
    setFormError('');
    if (form.kind === 'excerpt') {
      const text = formText.trim();
      if ((seg.recordKind === 'tool_summary' || seg.collapsed) && !expanded.has(seg.id)) {
        setFormError('请先展开该工具段，再摘录完整原文'); return;
      }
      if ((seg.recordKind === 'tool_summary' || seg.collapsed) && !details[seg.id]) {
        setFormError(detailBusy[seg.id] ? '工具段完整原文正在加载，请稍候再提交摘录' : '工具段完整原文尚未加载成功，请重新展开或重试后再摘录'); return;
      }
      if (!text) { setFormError('请填写摘录内容'); return; }
      if (!sourceText(seg).includes(text)) { setFormError('请保持原话原文，不要改写摘录内容'); return; }
    }
    const seq = ++submitSeq.current;
    const context = activeContext.current;
    const current = () => submitSeq.current === seq && activeContext.current === context;
    const title = formTitle.trim();
    setFormBusy(true);
    try {
      if (form.kind === 'excerpt') {
        await client.excerptCorpusToMemory({ segmentId: seg.id, volumeId: transcript?.session.volumeId, title, text: formText.trim() });
        if (!current()) return;
        setReceipts(prev => ({ ...prev, [seg.id]: { ...prev[seg.id], memory: '已提交记忆准入，待核对后生效' } }));
        setForm(null);
      }
    } catch (err) { if (current()) setFormError(textOf(err, '提交失败，请重试')); }
    finally { if (current()) setFormBusy(false); }
  };

  if (!selection) return <div className="n1k-corpus-empty">
    <button type="button" aria-label="查找当时的原话" onClick={event => event.currentTarget.closest('.n1k-corpus')?.querySelector<HTMLInputElement>('.n1k-csearch input')?.focus()}>
      <Plate subject="gramophone" /><strong>查找当时的原话</strong>
    </button>
    <p>选一个会话，或输入记得的几个词，回到当时的对话。</p>
  </div>;
  const session = transcript?.session;
  return <section className="n1k-creader" aria-label="语料正文">
    <header className="n1k-chead">
      {session ? <div className="n1k-line">
        <strong className="n1k-cut">{session.title || session.sessionId.slice(0, 8)}</strong>
        <span>{session.botName || '伙伴'}</span><span>{session.host}</span>
        <time dateTime={session.lastEventAt ?? undefined}>{formatCorpusTime(session.lastEventAt)}</time>
        <span className="n1k-grow" />
        {session.host === 'dsh' && <button type="button" className="sf-btn sf-btn-sm" onClick={() => openSession(session.sessionId)}>打开完整会话</button>}
      </div> : <span className="n1k-cnote">{loading ? <SfLoading variant="inline" label="正在加载会话…" /> : ''}</span>}
    </header>
    <div className="n1k-cscroll" ref={scrollRef}>
      {loading && <div className="n1k-cnote"><SfLoading variant="block" scene="memory" rotateTips label="正在加载正文…" /></div>}
      {error && <div role="alert" className="n1k-danger">{error} <button type="button" className="sf-btn sf-btn-sm" onClick={() => setReload(n => n + 1)}>重试</button></div>}
      {!loading && transcript && <>
        {hasMoreBefore && <button type="button" className="sf-btn sf-btn-sm" disabled={beforeBusy} onClick={() => void loadBefore()}>{beforeBusy ? <SfLoading variant="compact" label="正在加载更早…" /> : '加载更早的对话 ↑'}</button>}
        {segments.length === 0 && <div className="n1k-cnote">这个小窗口没有对话段。</div>}
        {segments.map(seg => {
          const isCollapsed = seg.recordKind === 'tool_summary' || !!seg.collapsed;
          const open = expanded.has(seg.id);
          const detail = details[seg.id];
          const receipt = receipts[seg.id];
          return <div className="n1k-cseg" key={seg.id} data-segment-id={seg.id}>
            {isCollapsed ? <div>
              <button type="button" className="n1k-ctoolrow" aria-expanded={open} onClick={() => toggleTool(seg)}>
                <span>工具</span><strong>{seg.toolName || '工具调用'}</strong><span>{seg.toolStatus ?? ''}</span>
                <span className="n1k-cut">{clip(seg.text, 80)}</span><span>{open ? '收起' : '展开'}</span>
              </button>
              {open && (detail ? <pre className="n1k-ctooltext">{detail.text}</pre>
                : detailError[seg.id] ? <span role="alert" className="n1k-danger">{detailError[seg.id]}
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => void loadDetail(seg)}>重试</button></span>
                  : detailBusy[seg.id] ? <span className="n1k-cnote"><SfLoading variant="inline" label="正在加载工具详情…" /></span> : null)}
            </div> : <div>
              <div className="n1k-line"><span className="n1k-crole">{corpusRole(seg.role)}</span>
                <time className="n1k-cnote" dateTime={seg.occurredAt}>{formatCorpusTime(seg.occurredAt)}</time></div>
              <p>{detail?.text ?? seg.text}</p>
              {seg.truncated && !detail && <>
                <p className="n1k-cnote" style={{ fontSize: 15 }}>本窗口还有后续内容，继续加载</p>
                <button type="button" className="sf-btn sf-btn-sm" disabled={!!detailBusy[seg.id]} onClick={() => void loadDetail(seg)}>
                  {detailBusy[seg.id] ? <SfLoading variant="compact" label="正在加载…" /> : '展开完整段'}</button>
                {detailError[seg.id] && <span role="alert" className="n1k-danger">{detailError[seg.id]}
                  <button type="button" className="sf-btn sf-btn-sm" onClick={() => void loadDetail(seg)}>重试</button></span>}
              </>}
            </div>}
            {((detail ?? seg) as CorpusSegmentView).sourceTruncated === true && <p role="note" className="n1k-cnote" style={{ fontSize: 15 }}>
              本段入库时因超长已被截断，仅展示留存部分</p>}
            <div className="n1k-line n1k-cactions">
              <span className="n1k-grow" />
              <button type="button" className="sf-btn sf-btn-sm" onClick={() => openExcerpt(seg)}>摘录为记忆</button>
               <button type="button" className="sf-btn sf-btn-sm" onClick={() => openResourceModal(seg)}>收入资料</button>
            </div>
            {form && form.segId === seg.id && <form className="n1k-cform" onSubmit={e => { e.preventDefault(); void submit(); }}>
              {form.kind === 'excerpt' && <>
                <label>标题<input aria-label="摘录标题" value={formTitle} disabled={formBusy} onChange={e => setFormTitle(e.target.value)} /></label>
                <label>摘录内容<textarea aria-label="摘录内容" value={formText} disabled={formBusy} onChange={e => setFormText(e.target.value)} /></label>
                <p className="n1k-cnote">摘录内容须为该段原话原文（可截取其中一部分，不可改写）</p>
              </>}
              {formError && <span role="alert" className="n1k-danger">{formError}</span>}
              <div className="n1k-line"><button type="button" className="sf-btn sf-btn-sm" disabled={formBusy} onClick={() => setForm(null)}>取消</button>
                <span className="n1k-grow" /><button type="submit" className="sf-btn sf-btn-primary" disabled={formBusy}>{formBusy ? <SfLoading variant="compact" label="提交中…" /> : '提交摘录'}</button></div>
            </form>}
            {receipt?.memory && <p role="status" className="n1k-cnote">{receipt.memory}</p>}
            {receipt?.resource && <p role="status" className="n1k-cnote">{receipt.resource}</p>}
          </div>;
        })}
        {hasMoreAfter && <button type="button" className="sf-btn sf-btn-sm" disabled={afterBusy} onClick={() => void loadAfter()}>{afterBusy ? <SfLoading variant="compact" label="正在加载…" /> : '加载更新内容 ↓'}</button>}
       </>}
    </div>
    {resourceSegmentId !== null && transcript?.session ? <CorpusResourceModal
      open
      segment={segments.find(s => s.id === resourceSegmentId) ?? { id: resourceSegmentId, loc: '', role: '', recordKind: 'dialogue', occurredAt: '', text: '', truncated: false }}
      session={transcript.session}
      text={sourceText(segments.find(s => s.id === resourceSegmentId) ?? { id: resourceSegmentId, loc: '', role: '', recordKind: 'dialogue', occurredAt: '', text: '', truncated: false })}
      onClose={() => setResourceSegmentId(null)}
      onSubmitted={(message) => setReceipts(prev => ({ ...prev, [resourceSegmentId]: { ...prev[resourceSegmentId], resource: message } }))}
    /> : null}
  </section>;
}
