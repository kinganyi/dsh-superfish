import { Stamp } from '../../atelier/Print.tsx';
import { SUBNAV_STYLES, SUBNAV_TAB_ICON_SIZE } from '../../styles/subnav.ts';
import { useEffect, useRef, useState } from 'react';
import { invalidateTags } from '../../cache.ts';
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
import { ScribeEntryButton, ScribeModal } from './ScribeModal.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { CredentialLibrary } from '../../pages/projects/ProjectLibrary.tsx';
import { SfDialog } from '../../components/ui/SfDialog.tsx';

type Reading = { side?: Side; id?: string };
type ViewMode = 'graph' | 'reader' | 'corpus' | 'credentials';

export function KnowledgePage(props: StageN1KnowledgePageProps) {
  const { client } = props;
  const [mode, setMode] = useState<ViewMode>('graph');
  const [reading, setReading] = useState<Reading>();
  const [selected, setSelected] = useState<string>();
  const [pending, setPending] = useState(false);
  const [query, setQuery] = useState('');
  const [locked, setLocked] = useState(false);
  const [message, setMessage] = useState('');
  const root = useRef<HTMLElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const [graphView, setGraphView] = useState<GraphViewState>(INITIAL_GRAPH_VIEW);
  const [graphData, setGraphData] = useState<N1KnowledgeGraphPayloadV3>();
  const [graphFailed, setGraphFailed] = useState(false);
  const [graphRevision, setGraphRevision] = useState(0);
  const readerLeave = useRef<ReaderLeaveGuard | null>(null);
  const [readerNavEpoch, setReaderNavEpoch] = useState(0);
  const consumedNavSeq = useRef<number | undefined>(undefined);
  const [scribeOpen, setScribeOpen] = useState(false);
  const [evolveOpen, setEvolveOpen] = useState(false);
  const [evolveText, setEvolveText] = useState('');
  const [evolveBusy, setEvolveBusy] = useState(false);
  const [evolveError, setEvolveError] = useState('');

  useEffect(() => {
    const onScribe = () => setScribeOpen(true);
    const onEvolve = () => setEvolveOpen(true);
    window.addEventListener('sf-open-scribe', onScribe);
    window.addEventListener('sf-evolve-memory-from-dialog', onEvolve);
    return () => {
      window.removeEventListener('sf-open-scribe', onScribe);
      window.removeEventListener('sf-evolve-memory-from-dialog', onEvolve);
    };
  }, []);

  const submitEvolveDialog = async () => {
    const t = evolveText.trim();
    if (!t || evolveBusy) return;
    setEvolveBusy(true); setEvolveError('');
    try {
      const response = await fetch('/superfish/api/n1/knowledge/w3/study/revision-proposal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'memory', targetId: '', scopeId: 'role:knowledge', kind: 'lesson',
          title: `对话提炼：${t.replace(/\s+/g, ' ').slice(0, 24)}`, body: t,
        }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.ok !== true) throw new Error(body?.error?.message || `提案提交失败（HTTP ${response.status}）`);
      invalidateTags(['knowledge:vault', 'knowledge:graph', 'knowledge:tree']);
      setEvolveOpen(false); setEvolveText('');
      changed('已提交记忆准入提案，已加入待核对。');
    } catch (e) {
      setEvolveError(e instanceof Error && e.message ? e.message : '提炼提交失败，请重试。');
    } finally {
      setEvolveBusy(false);
    }
  };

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

  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (!root.current || root.current.closest('[hidden],[inert],[aria-hidden=true]')) return;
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
  // O-4: consume shell library-shelf navigation once per seq. Always land on `reader` (never default/kept-alive `graph`)
  // with the requested side (`docs` → knowledge, `memories` → memory) and search term, guarded by leaveThen for unsaved edits.
  useEffect(() => {
    const nav = props.navTarget;
    if (!nav || consumedNavSeq.current === nav.seq) return;
    consumedNavSeq.current = nav.seq;
    const targetSide: Side = nav.entryId !== undefined ? 'memory' : (nav.segment === 'memories' ? 'memory' : 'knowledge');
    const targetId = nav.docId ?? nav.entryId;
    leaveThen(() => {
      setMessage('');
      setPending(false);
      setSelected(undefined);
      setQuery(nav.q ?? '');
      setReading({ side: targetSide, ...(targetId !== undefined ? { id: targetId } : {}) });
      setMode('reader');
      setReaderNavEpoch(n => n + 1);
    });
  }, [props.navTarget]);
  return <section ref={root} aria-label="知识记忆" className="n1k-root">
    <style>{knowledgeCss}</style>
    <style>{SUBNAV_STYLES}</style>
    <header className="n1k-header sf-subnav-bar">
      <button type="button" className="sf-subnav-tab" disabled={locked} aria-pressed={mode === 'graph'} onClick={() => switchMode('graph')}><Stamp name="atlas" size={SUBNAV_TAB_ICON_SIZE}/>双图谱</button>
      <button type="button" className="sf-subnav-tab" disabled={locked} aria-pressed={mode === 'reader'} onClick={() => switchMode('reader')}><Stamp name="knowledge" size={SUBNAV_TAB_ICON_SIZE}/>查阅</button>
      <button type="button" className="sf-subnav-tab" disabled={locked} aria-pressed={mode === 'corpus'} onClick={() => switchMode('corpus')}><Stamp name="gramophone" size={SUBNAV_TAB_ICON_SIZE}/>语料</button>
      <button type="button" className="sf-subnav-tab" disabled={locked} aria-pressed={mode === 'credentials'} onClick={() => leaveThen(() => { setMessage(''); setPending(false); setReading(undefined); setMode('credentials'); })}><Stamp name="key" size={SUBNAV_TAB_ICON_SIZE}/>密码与凭证</button>
      {pending && <button className="n1k-action" disabled={locked} type="button" onClick={() => leaveThen(() => showGraph())}>只看待核对 <Icon name="close" /></button>}
      <span className="sf-subnav-spacer" />
      <div className="n1k-line n1k-top">
        <h1>知识记忆</h1>
        {mode!=="credentials" && mode!=="corpus" && <><ScribeEntryButton onClick={() => setScribeOpen(true)} />
        <label className="n1k-search"><Icon name="search" />
          <input type="search" ref={search} disabled={locked} value={query} aria-label="搜索文档、记忆与职能" placeholder="搜索文档、记忆与职能" aria-keyshortcuts="/"
            onChange={e => changeSearch(e.target.value)} />
          {!query && <kbd>/</kbd>}
        </label></>}
      </div>
      {mode === 'reader' && graph.failed && <button type="button" onClick={graph.retry}>重试加载图谱</button>}
      {message && <div className="n1k-line n1k-note" role="status">{message}
        <button type="button" aria-label="关闭提示" onClick={() => setMessage('')}><Icon name="close" /></button></div>}
    </header>
    {mode === 'credentials' ? <div className="n1k-cred-safe" style={{ fontSize: 15 }}>

        <CredentialLibrary />
      </div>
      : mode === 'corpus' ? <Corpus client={client} openSession={props.openSession} />
      : mode === 'reader' ? <Reader {...props} key={`${readerNavEpoch}:${reading?.side ?? ''}:${query.trim()}`} initialSide={reading?.side} initialId={reading?.id} query={query.trim()}
        locked={locked} onLock={setLocked} onLocate={locate} onChange={changed} leaveGuardRef={readerLeave} />
        : graph.data ? <Graph graph={graph.data} client={client} selected={selected} pending={pending}
          locked={locked} onLock={setLocked} onSelect={setSelected} onRead={read} onReviewed={changed} onClearPending={() => showGraph()}
          view={graphView} onViewChange={setGraphView}
          onOpenScribe={() => setScribeOpen(true)} onStartEvolveMemory={() => setEvolveOpen(true)} />
          : <ReadState label="图谱" {...graph} />}
    <ScribeModal open={scribeOpen} onClose={() => setScribeOpen(false)}
      onSaved={() => { setScribeOpen(false); graph.retry(); changed('笔记已保存到书房。'); }} />
    <SfDialog layoutKind="editor" open={evolveOpen} title="从对话提炼记忆" onClose={() => setEvolveOpen(false)}
      footer={<>
        <button type="button" className="sf-btn" onClick={() => setEvolveOpen(false)}>取消</button>
        <button type="button" className="sf-btn sf-btn-primary" disabled={evolveBusy || !evolveText.trim()} onClick={() => void submitEvolveDialog()}>{evolveBusy ? <SfLoading variant="compact" label="提交中…" /> : '提炼为记忆（进入待核对）'}</button>
      </>}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 15 }}>
        <p style={{ fontSize: 15, margin: 0 }}>粘贴一段你与伙伴的对话或讨论片段，系统会将其提交为记忆准入提案，经核对后纳入记忆库。</p>
        <textarea aria-label="待提炼对话内容" className="sf-textarea" value={evolveText} onChange={e => setEvolveText(e.target.value)} rows={8}
          style={{ width: '100%', fontSize: 15, outline: 'none', boxSizing: 'border-box' }} placeholder="粘贴对话原文…" />
        {evolveError && <p role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)', margin: 0 }}>{evolveError}</p>}
      </div>
    </SfDialog>
  </section>;
}

export default KnowledgePage;
