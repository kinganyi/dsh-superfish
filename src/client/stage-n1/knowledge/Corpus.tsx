import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { KnowledgeApiClient, N1CorpusFacets, N1CorpusGroup, N1CorpusQuery, N1CorpusSession } from '../../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../../components/SfLoading.tsx';
import { CorpusReader, corpusRole, formatCorpusTime, type CorpusSelection } from './CorpusReader.tsx';

type Props = { client: KnowledgeApiClient; openSession: (hostSessionId: string) => void };
type Verdict = 'all' | 'high_value' | 'distilled' | 'undistilled';
type Bucket = '' | 'today' | '7d' | '30d';
type Row = N1CorpusSession | N1CorpusGroup;

const textOf = (err: unknown) => err instanceof Error && err.message ? err.message : '加载失败，请稍后重试';
const keyOf = (row: { volumeId?: string; host: string; sessionId: string }) => `${row.volumeId ?? ''}:${row.host}:${row.sessionId}`;

function Highlight({ text, q }: { text: string; q: string }): ReactNode {
  if (!q) return text;
  const parts = text.split(q);
  if (parts.length === 1) return text;
  return parts.map((part, i) => <span key={i}>{part}{i < parts.length - 1 ? <mark>{q}</mark> : null}</span>);
}

const verdictNames: readonly [Verdict, string][] = [['all', '全部'], ['high_value', '高价值'], ['distilled', '已提炼'], ['undistilled', '未提炼']];
const bucketNames: readonly [Bucket, string][] = [['', '全部时间'], ['today', '今天'], ['7d', '近 7 天'], ['30d', '近 30 天']];

export function Corpus({ client, openSession }: Props) {
  const [draftQ, setDraftQ] = useState('');
  const [q, setQ] = useState('');
  const [projectId, setProjectId] = useState('');
  const [host, setHost] = useState('');
  const [botId, setBotId] = useState('');
  const [timeBucket, setTimeBucket] = useState<Bucket>('');
  const [verdict, setVerdict] = useState<Verdict>('all');
  const [includeAnalyst, setIncludeAnalyst] = useState(false);
  const [includeSubagents, setIncludeSubagents] = useState(false);
  const [includeCold, setIncludeCold] = useState(false);
  const [facets, setFacets] = useState<N1CorpusFacets>();
  const [facetsError, setFacetsError] = useState('');
  const [facetsTry, setFacetsTry] = useState(0);
  const [rows, setRows] = useState<Row[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [listTry, setListTry] = useState(0);
  const [warnDismissed, setWarnDismissed] = useState(false);
  const [selected, setSelected] = useState<CorpusSelection | null>(null);
  const requestSeq = useRef(0);

  useEffect(() => {
    let live = true;
    setFacetsError('');
    void client.getCorpusFacets({ includeAnalyst, includeSubagents, includeCold }).then(data => { if (live) setFacets(data); })
      .catch(err => { if (live) setFacetsError(textOf(err)); });
    return () => { live = false; };
  }, [client, includeAnalyst, includeSubagents, includeCold, facetsTry]);

  const query = useMemo<N1CorpusQuery>(() => ({
    ...(projectId ? { projectId } : {}), ...(host ? { host } : {}), ...(botId ? { botId } : {}),
    ...(timeBucket ? { timeBucket } : {}), verdict,
    ...(includeAnalyst ? { includeAnalyst: true } : {}), ...(includeSubagents ? { includeSubagents: true } : {}),
    ...(includeCold ? { includeCold: true } : {}), limit: 30,
  }), [projectId, host, botId, timeBucket, verdict, includeAnalyst, includeSubagents, includeCold]);

  useEffect(() => {
    const seq = ++requestSeq.current;
    let live = true;
    setLoading(true); setError(''); setLoadingMore(false);
    void (async () => {
      try {
        const page = q ? await client.searchCorpus({ ...query, q }) : await client.listCorpusSessions(query);
        if (!live || seq !== requestSeq.current) return;
        setRows(page.items); setNextCursor(page.nextCursor ?? null); setWarnings(page.warnings ?? []);
      } catch (err) { if (live && seq === requestSeq.current) { setError(textOf(err)); setRows([]); setNextCursor(null); } }
      finally { if (live && seq === requestSeq.current) setLoading(false); }
    })();
    return () => { live = false; };
  }, [client, query, q, listTry]);

  useEffect(() => () => { requestSeq.current += 1; }, []);

  // Changing filter or submitted search invalidates the previously picked session selection.
  useEffect(() => { setSelected(null); }, [query, q]);

  const loadMore = async () => {
    if (loadingMore || !nextCursor) return;
    const seq = requestSeq.current;
    setLoadingMore(true);
    try {
      const page = q ? await client.searchCorpus({ ...query, q, cursor: nextCursor }) : await client.listCorpusSessions({ ...query, cursor: nextCursor });
      if (seq !== requestSeq.current) return;
      setRows(prev => { const seen = new Set(prev.map(r => keyOf(r))); return [...prev, ...page.items.filter(r => !seen.has(keyOf(r)))]; });
      setNextCursor(page.nextCursor ?? null); setWarnings(page.warnings ?? []);
    } catch (err) { if (seq === requestSeq.current) setError(textOf(err)); }
    finally { if (seq === requestSeq.current) setLoadingMore(false); }
  };
  const submitSearch = () => setQ(draftQ.trim());
  const clearSearch = () => { setDraftQ(''); setQ(''); };
  const pickSession = (row: N1CorpusSession) => setSelected({ ref: { host: row.host, sessionId: row.sessionId, volumeId: row.volumeId || undefined } });
  const pickHit = (group: N1CorpusGroup, hit: { segmentId: number; volumeId: string }) =>
    setSelected({ ref: { host: group.host, sessionId: group.sessionId, volumeId: hit.volumeId || group.volumeId }, anchorSegmentId: hit.segmentId });
  const isSelected = (row: N1CorpusSession) => !!selected && selected.ref.host === row.host && selected.ref.sessionId === row.sessionId;
  const allWarnings = Array.from(new Set([...(facets?.warnings ?? []), ...warnings]));

  const [filters,showFilters]=useState(false);
  const count=[projectId,host,botId,timeBucket,verdict!=="all",includeAnalyst,includeSubagents,includeCold].filter(Boolean).length;
  return <div className="n1k-corpus" aria-label="语料">
    <div className="reading-index transcripts">
      <div className="reading-modes">
        <strong>会话原文</strong>
        <button type="button" className="sf-btn sf-btn-sm" aria-expanded={filters} onClick={()=>showFilters(!filters)}>{filters?"返回结果":"筛选"}{count? " · "+count:""}</button>
      </div>
            <div className="n1k-csearch">
        <input id="n1k-corpus-search" type="search" aria-label="搜索语料原话" placeholder="搜索记得的原话" value={draftQ}
          onChange={e => setDraftQ(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); submitSearch();showFilters(false); } }} />
        <button type="button" className="sf-btn sf-btn-sm" onClick={()=>{submitSearch();showFilters(false)}}>搜索</button>
        {(draftQ || q) && <button type="button" className="sf-btn sf-btn-sm" onClick={clearSearch}>清除</button>}
      </div>

    <aside hidden={!filters} className="n1k-cfilters" aria-label="语料筛选">
      <div className="reading-modes"><strong>查找范围</strong><button type="button" className="sf-btn sf-btn-sm" onClick={()=>{setProjectId("");setHost("");setBotId("");setTimeBucket("");setVerdict("all");setIncludeAnalyst(false);setIncludeSubagents(false);setIncludeCold(false)}}>重置筛选</button></div>
      <label className="n1k-cfield">项目<select aria-label="项目筛选" value={projectId} onChange={e => setProjectId(e.target.value)}>
        <option value="">全部项目</option>{(facets?.projects ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <label className="n1k-cfield">来源宿主<select aria-label="来源宿主筛选" value={host} onChange={e => setHost(e.target.value)}>
        <option value="">全部宿主</option>{(facets?.hosts ?? []).map(h => <option key={h.host} value={h.host}>{h.host}（{h.count}）</option>)}</select></label>
      <label className="n1k-cfield">伙伴<select aria-label="伙伴筛选" value={botId} onChange={e => setBotId(e.target.value)}>
        <option value="">全部伙伴</option>{(facets?.bots ?? []).map(b => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label>
      <label className="n1k-cfield">时间范围<select aria-label="时间范围筛选" value={timeBucket} onChange={e => setTimeBucket(e.target.value as Bucket)}>
        {bucketNames.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
      <label className="n1k-cfield">内容筛选<select aria-label="内容筛选" value={verdict} onChange={e => setVerdict(e.target.value as Verdict)}>
        {verdictNames.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select></label>
      <label className="n1k-ccheck"><input type="checkbox" checked={includeAnalyst} onChange={e => setIncludeAnalyst(e.target.checked)} />显示分析组会话</label>
      <label className="n1k-ccheck"><input type="checkbox" checked={includeSubagents} onChange={e => setIncludeSubagents(e.target.checked)} />显示子代理会话</label>
      <label className="n1k-ccheck"><input type="checkbox" checked={includeCold} onChange={e => setIncludeCold(e.target.checked)} />包含冷归档卷（按需加载较慢）</label>
      {facetsError && <div role="alert" className="n1k-danger">{facetsError} <button type="button" className="sf-btn sf-btn-sm" onClick={() => setFacetsTry(n => n + 1)}>重试</button></div>}
      <details className="n1k-cvolumes"><summary>数据卷状态</summary>
        {(facets?.volumes ?? []).map(v => {
          const availability = (v as typeof v & { availability?: string }).availability;
          const state = availability === 'available' ? '在线' : availability === 'unavailable' ? '离线'
            : availability === 'unknown' ? '可用性待确认' : v.status;
          return <p key={v.volumeId} style={{ fontSize: 15 }}>{v.label} · {state} · {v.sessionCount} 个会话</p>;
        })}
      </details>
      <button type="button" className="sf-btn sf-btn-primary" onClick={()=>showFilters(false)}>{loading?<SfLoading variant="compact" label="正在查找…" />:"查看匹配会话"}{!loading&&" · "+rows.length+(nextCursor!==null?"+":"")}</button>
    </aside>
    <section hidden={filters} className="n1k-cmid" aria-label="语料列表">
      {allWarnings.length > 0 && !warnDismissed && <div role="status" className="n1k-cwarn">{allWarnings.join('；')}
        <button type="button" className="sf-btn sf-btn-sm" aria-label="关闭提示" onClick={() => setWarnDismissed(true)}>关闭</button></div>}
      <div className="n1k-cnote n1k-cmidhead">{q ? `搜索「${q}」` : '全部会话'}{loading ? <>{' · '}<SfLoading variant="inline" label="正在加载…" /></> : ` · ${rows.length} 条`}</div>
      {error && <div role="alert" className="n1k-danger">{error} <button type="button" className="sf-btn sf-btn-sm" onClick={() => setListTry(n => n + 1)}>重试</button></div>}
      <div className="n1k-clist" style={{ width: '100%', boxSizing: 'border-box', overflowX: 'hidden', minWidth: 0, gridTemplateColumns: 'minmax(0, 1fr)' }}>
        {!loading && !error && rows.length === 0 && <div className="n1k-state">没有匹配的语料。</div>}
        {rows.map(row => {
          const group = 'hitCount' in row ? row : null;
          return <div className="n1k-ccard" key={keyOf(row)} style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', boxSizing: 'border-box', minWidth: 0, overflow: 'hidden' }}>
            <button type="button" className="n1k-ctitle" aria-pressed={isSelected(row)} onClick={() => pickSession(row)}
              style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 6, width: '100%', minWidth: 0, whiteSpace: 'normal', textAlign: 'left' }}>
              <strong className="n1k-cut" style={{ maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'normal', fontSize: 15 }}>{row.title || row.sessionId.slice(0, 8)}</strong>
              {group && <span className="n1k-cbadge" style={{ maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'normal', fontSize: 15 }}>命中 {group.hitCount} 处</span>}
              <span className="n1k-cmeta" style={{ maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'normal', fontSize: 15 }}>{row.botName || '伙伴'} · {row.host} · {formatCorpusTime(row.lastEventAt)} · {row.segmentCount} 段</span>
            </button>
            {group && group.hits.slice(0, 3).map(hit => <button type="button" className="n1k-chit" key={hit.segmentId}
              onClick={() => pickHit(group, hit)}>
              <span className="n1k-crole">{corpusRole(hit.role)}</span>
              <span><Highlight text={hit.snippet} q={q} /></span>
            </button>)}
          </div>;
        })}
        {nextCursor !== null && !loading && <button type="button" className="sf-btn sf-btn-sm" disabled={loadingMore} onClick={() => void loadMore()}>{loadingMore ? <SfLoading variant="compact" label="正在加载…" /> : '加载更多'}</button>}
        {!loading && nextCursor === null && rows.length > 0 && <p className="n1k-cnote">已加载全部匹配结果</p>}
      </div>
    </section>
    </div>
    <div className="n1k-cright">
      <CorpusReader client={client} openSession={openSession} selection={selected} />
    </div>
  </div>;
}
