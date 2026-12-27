import { useEffect, useRef, useState } from 'react';
import type { StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import type { N1KnowledgeGraphPayloadV3 } from '../../../shared/knowledge-graph-v3-contract.ts';
import { Corpus } from './Corpus.tsx';
import { Graph, INITIAL_GRAPH_VIEW, type GraphViewState } from './Graph.tsx';
import { loadKnowledgeGraph } from './graph-data.ts';
import type { Side } from './layout.ts';
import { Reader } from './Reader.tsx';
import type { ReaderLeaveGuard } from './autosave.ts';
import { knowledgeCss } from './styles.ts';
import { Icon, ReadState } from './ui.tsx';

type Reading = { side?: Side; id?: string };
type ViewMode = 'graph' | 'reader' | 'corpus';

export function KnowledgePage(props: StageN1KnowledgePageProps) {
  const { client } = props;
  const [mode, setMode] = useState<ViewMode>('graph');
  const [reading, setReading] = useState<Reading>();
  const [selected, setSelected] = useState<string>();
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState('');
  const [locked, setLocked] = useState(false);
  const [message, setMessage] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const [graphView, setGraphView] = useState<GraphViewState>(INITIAL_GRAPH_VIEW);
  const [graphData, setGraphData] = useState<N1KnowledgeGraphPayloadV3>();
  const [graphFailed, setGraphFailed] = useState(false);
  const [graphRevision, setGraphRevision] = useState(0);
  const readerLeave = useRef<ReaderLeaveGuard | null>(null);

  // 左右 depth/focus 是页面级状态：切到查阅/语料再回来不丢；变化时带上参数重新取图谱。
  useEffect(() => {
    let active = true;
    setGraphFailed(false);
    loadKnowledgeGraph({
      kDepth: graphView.knowledge.depth, mDepth: graphView.memory.depth,
      kFocus: graphView.knowledge.focusId, mFocus: graphView.memory.focusId,
      maxPerSide: 600,
    }, client).then(data => { if (active) setGraphData(data); })
      .catch(() => { if (active) setGraphFailed(true); });
    return () => { active = false; };
  }, [client, graphView.knowledge.depth, graphView.memory.depth, graphView.knowledge.focusId, graphView.memory.focusId, graphRevision]);

  const graph = { data: graphData, failed: graphFailed, retry: () => setGraphRevision(n => n + 1) };
  const waiting = graph.data?.nodes.filter(n => n.side === 'memory' && n.pendingCheck) ?? [];

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (locked || e.key !== '/' || e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest('input,textarea,select,[contenteditable=true]'))) return;
      if (mode === 'corpus') {
        const corpusSearch = document.getElementById('n1k-corpus-search');
        if (corpusSearch instanceof HTMLInputElement) { e.preventDefault(); corpusSearch.focus(); }
        return;
      }
      e.preventDefault(); search.current?.focus();
    };
    document.addEventListener('keydown', shortcut);
    return () => document.removeEventListener('keydown', shortcut);
  }, [locked, mode]);
  const showGraph = (id?: string, review = false) => {
    setMessage(''); setQuery(''); setReading(undefined); setSelected(id); setPending(review); setMode('graph');
  };
  const read = (side?: Side, id?: string) => {
    setMessage(''); setQuery(''); setReading({ side, id }); setPending(false); setMode('reader');
  };
  const locate = (id: string) => {
    const node = graph.data?.nodes.find(n => n.readerRef === id);
    if (node) showGraph(node.id);
    else setMessage(graph.data ? '图谱里还没有这个条目。' : '图谱暂时不可用。');
  };
  const changed = (text: string) => { setMessage(text); graph.retry(); };
  const openCorpus = () => { setMessage(''); setPending(false); setMode('corpus'); };
  /** 切走查阅前先问遗留守卫：有未保存更改时由编辑器 flush / 弹确认。 */
  const leaveThen = (run: () => void) => {
    if (mode === 'reader' && readerLeave.current?.hasUnsaved()) {
      void readerLeave.current.requestLeave().then(ok => { if (ok) run(); });
      return;
    }
    run();
  };
  const switchMode = (next: ViewMode) => {
    if (next === mode) { if (next === 'graph') showGraph(selected); return; }
    leaveThen(() => {
      if (next === 'graph') showGraph(selected);
      else if (next === 'corpus') openCorpus();
      else read();
    });
  };
  const changeSearch = (value: string) => {
    leaveThen(() => { setMessage(''); setQuery(value); setPending(false); setReading({}); setMode('reader'); });
  };
  return <section aria-label="知识记忆" className="n1k-root">
    <style>{knowledgeCss}</style>
    <header className="n1k-header">
      <div className="n1k-line n1k-top">
        <h1>知识记忆</h1>
        <button data-sf-cap="library.m26.stale-check" type="button" className="n1k-pending" aria-pressed={pending} disabled={locked || (!waiting.length && !pending)}
          onClick={() => leaveThen(() => pending ? showGraph() : showGraph(waiting[0]?.id, true))}>
          <Icon name="review" />待核对 {graph.data ? waiting.length : '—'}</button>
        {mode !== 'corpus' && <label className="n1k-search"><Icon name="search" />
          <input type="search" ref={search} disabled={locked} value={query} aria-label="搜索文档、记忆与职能" placeholder="搜索文档、记忆与职能" aria-keyshortcuts="/"
            onChange={e => changeSearch(e.target.value)} />
          {!query && <kbd>/</kbd>}
        </label>}
      </div>
      <div className="n1k-line n1k-switch">
        <button type="button" disabled={locked} aria-pressed={mode === 'graph'} onClick={() => switchMode('graph')}><Icon name="graph" />双图谱</button>
        <button type="button" disabled={locked} aria-pressed={mode === 'reader'} onClick={() => switchMode('reader')}><Icon name="book" />查阅</button>
        <button type="button" disabled={locked} aria-pressed={mode === 'corpus'} onClick={() => switchMode('corpus')}><Icon name="layers" />语料</button>
        {pending && <button className="n1k-action" disabled={locked} type="button" onClick={() => leaveThen(() => showGraph())}>只看待核对 <Icon name="close" /></button>}
        {message && <div className="n1k-line n1k-note" role="status">{message}
          <button type="button" aria-label="关闭提示" onClick={() => setMessage('')}><Icon name="close" /></button></div>}
        {mode === 'reader' && graph.failed && <button type="button" onClick={graph.retry}>重试加载图谱</button>}
      </div>
    </header>
    {mode === 'corpus' ? <Corpus client={client} openSession={props.openSession} />
      : mode === 'reader' ? <Reader {...props} key={query.trim()} initialSide={reading?.side} initialId={reading?.id} query={query.trim()}
        locked={locked} onLock={setLocked} onLocate={locate} onChange={changed} leaveGuardRef={readerLeave} />
        : graph.data ? <Graph graph={graph.data} client={client} selected={selected} pending={pending}
          locked={locked} onLock={setLocked} onSelect={setSelected} onRead={read} onReviewed={changed} onClearPending={() => showGraph()}
          view={graphView} onViewChange={setGraphView} />
          : <ReadState label="图谱" {...graph} />}
  </section>;
}

export default KnowledgePage;
