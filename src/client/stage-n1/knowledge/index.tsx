import { useCallback, useEffect, useRef, useState } from 'react';
import type { StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import { Corpus } from './Corpus.tsx';
import { Graph } from './Graph.tsx';
import type { Side } from './layout.ts';
import { Reader } from './Reader.tsx';
import { knowledgeCss } from './styles.ts';
import { Icon, ReadState, useRead } from './ui.tsx';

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
  const requestGraph = useCallback(() => client.getKnowledgeGraph(), [client]);
  const graph = useRead(requestGraph);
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
  return <section aria-label="知识记忆" className="n1k-root">
    <style>{knowledgeCss}</style>
    <header className="n1k-header">
      <div className="n1k-line n1k-top">
        <h1>知识记忆</h1>
        <button type="button" className="n1k-pending" aria-pressed={pending} disabled={locked || (!waiting.length && !pending)}
          onClick={() => pending ? showGraph() : showGraph(waiting[0]?.id, true)}>
          <Icon name="review" />待核对 {graph.data ? waiting.length : '—'}</button>
        {mode !== 'corpus' && <label className="n1k-search"><Icon name="search" />
          <input type="search" ref={search} disabled={locked} value={query} aria-label="搜索文档、记忆与职能" placeholder="搜索文档、记忆与职能" aria-keyshortcuts="/"
            onChange={e => { setMessage(''); setQuery(e.target.value); setPending(false); setReading({}); setMode('reader'); }} />
          {!query && <kbd>/</kbd>}
        </label>}
      </div>
      <div className="n1k-line n1k-switch">
        <button type="button" disabled={locked} aria-pressed={mode === 'graph'} onClick={() => showGraph(selected)}><Icon name="graph" />双图谱</button>
        <button type="button" disabled={locked} aria-pressed={mode === 'reader'} onClick={() => { if (mode !== 'reader') read(); }}><Icon name="book" />查阅</button>
        <button type="button" disabled={locked} aria-pressed={mode === 'corpus'} onClick={openCorpus}><Icon name="layers" />语料</button>
        {pending && <button className="n1k-action" disabled={locked} type="button" onClick={() => showGraph()}>只看待核对 <Icon name="close" /></button>}
        {message && <div className="n1k-line n1k-note" role="status">{message}
          <button type="button" aria-label="关闭提示" onClick={() => setMessage('')}><Icon name="close" /></button></div>}
        {mode === 'reader' && graph.failed && <button type="button" onClick={graph.retry}>重试加载图谱</button>}
      </div>
    </header>
    {mode === 'corpus' ? <Corpus client={client} openSession={props.openSession} />
      : mode === 'reader' ? <Reader {...props} key={query.trim()} initialSide={reading?.side} initialId={reading?.id} query={query.trim()}
        locked={locked} onLock={setLocked} onLocate={locate} onChange={changed} />
        : graph.data ? <Graph key={String(pending)} graph={graph.data} client={client} selected={selected} pending={pending}
          locked={locked} onLock={setLocked} onSelect={setSelected} onRead={read} onReviewed={changed} onClearPending={() => showGraph()} />
          : <ReadState label="图谱" {...graph} />}
  </section>;
}

export default KnowledgePage;
