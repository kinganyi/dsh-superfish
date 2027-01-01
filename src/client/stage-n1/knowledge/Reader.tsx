import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { N1ReaderItem, N1KnowledgeTreeNode, StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import type { DocumentLeaveGuard, ReaderLeaveGuard } from './autosave.ts';
import { Document } from './Document.tsx';
import type { Side } from './layout.ts';
import { Icon, ReadState, useRead } from './ui.tsx';
import { VaultCreate } from './VaultCreate.tsx';
import { VaultGovernance } from './VaultGovernance.tsx';
import { VaultTree, emptyVaultFilter, type VaultFilter } from './VaultTree.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { SfPlusIcon } from '../../components/ui/icons.ts';

type Props = StageN1KnowledgePageProps & {
  query: string;
  initialSide?: Side;
  initialId?: string;
  locked: boolean;
  onLock: (locked: boolean) => void;
  onLocate: (id: string) => void;
  onChange: (message: string) => void;
  leaveGuardRef?: { current: ReaderLeaveGuard | null };
};

const pageSize = 50;

function dirAncestors(directory: string): string[] {
  const parts = directory.split('/').filter(Boolean);
  const paths: string[] = [];
  let acc = '';
  for (const part of parts) { acc = acc ? `${acc}/${part}` : part; paths.push(acc); }
  return paths;
}

function seedExpanded(nodes: N1KnowledgeTreeNode[]): string[] {
  return nodes.map(node => node.path);
}

export function Reader({ client, openSession, query, initialSide, initialId, locked, onLock, onLocate, onChange, leaveGuardRef }: Props) {
  const [side, setSide] = useState(initialSide);
  const [directory, setDirectory] = useState('');
  const [target, setTarget] = useState(initialId);
  const [limit, setLimit] = useState(pageSize);
  const [vaultFilter, setVaultFilter] = useState<VaultFilter>(emptyVaultFilter);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [createKind, setCreateKind] = useState<'doc' | 'memory' | null>(null);
  const [lockNote, setLockNote] = useState('');
  const [lineNo, setLineNo] = useState<number | undefined>();
  const docGuard = useRef<DocumentLeaveGuard | null>(null);
  const rows = useRef<HTMLDivElement>(null);

  const listInput = useMemo(() => ({
    ...(vaultFilter.category !== 'all' ? { category: vaultFilter.category } : {}),
    ...(vaultFilter.scopeKind ? { scopeKind: vaultFilter.scopeKind } : {}),
    ...(vaultFilter.status ? { status: vaultFilter.status } : {}),
    ...(vaultFilter.tag ? { tag: vaultFilter.tag } : {}),
    ...(directory ? { directory } : {}),
    ...(query ? { query } : {}),
  }), [vaultFilter, directory, query]);
  const treeInput = useMemo(() => ({
    ...(vaultFilter.category !== 'all' ? { category: vaultFilter.category } : {}),
    ...(vaultFilter.scopeKind ? { scopeKind: vaultFilter.scopeKind } : {}),
    ...(vaultFilter.status ? { status: vaultFilter.status } : {}),
    ...(vaultFilter.tag ? { tag: vaultFilter.tag } : {}),
    ...(query ? { query } : {}),
  }), [vaultFilter, query]);
  const requestList = useCallback(() => client.listReaderItems(listInput), [client, listInput]);
  const list = useRead(requestList, query ? 180 : 0, true);
  const requestTree = useCallback(() => client.getKnowledgeTree(treeInput), [client, treeInput]);
  const tree = useRead(requestTree, query ? 250 : 0);
  const all = list.data ?? [];
  const chosenSide = side ?? all[0]?.side ?? 'knowledge';
  const id = target ?? all.find(row => row.side === chosenSide && (!directory || row.directory === directory))?.id;
  const requestItem = useMemo(() => id ? () => client.getReaderItem(id) : null, [client, id]);
  const detail = useRead(requestItem);
  const item = detail.data;

  useEffect(() => {
    const data = tree.data;
    if (!data) return;
    setExpanded(prev => {
      const next = new Set(prev);
      for (const path of seedExpanded(data.nodes)) next.add(path);
      return next;
    });
  }, [tree.data]);

  useEffect(() => {
    if (!item?.directory) return;
    const add = dirAncestors(item.directory);
    if (!add.length) return;
    setExpanded(prev => {
      if (add.every(p => prev.has(p))) return prev;
      const next = new Set(prev);
      for (const path of add) next.add(path);
      return next;
    });
  }, [item?.directory]);

  // Apply a cross-library jump in the same render as the new text, even when
  // the destination lies outside the current search result.
  const currentSide = item?.side ?? all.find(row => row.id === target)?.side ?? chosenSide;
  const group = all.filter(row => row.side === currentSide);
  const directories = Array.from(new Set(group.map(row => row.directory).filter(Boolean)));
  // 目录选择采用子树前缀语义：选 A 也包含 A/B 下的条目（与服务端 directory 过滤一致）。
  const matches = directory ? group.filter(row => row.directory === directory || row.directory.startsWith(`${directory}/`)) : group;
  const shown = Math.max(limit, matches.findIndex(row => row.id === id) + 1);
  useEffect(() => {
    rows.current?.querySelector('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [id, currentSide, list.data]);

  const filter = (newSide: Side, dir = '') => {
    setTarget(undefined); setSide(newSide); setDirectory(dir); setLimit(pageSize);
    if (rows.current) rows.current.scrollTop = 0;
  };
  const changeVaultFilter = (next: VaultFilter) => {
    setVaultFilter(next); setDirectory(''); setTarget(undefined); setLimit(pageSize); if (next.category !== 'all') setSide(undefined);
  };
  const chooseDirectory = (path: string) => {
    setDirectory(path); setTarget(undefined); setLimit(pageSize); setSide(undefined);
    if (rows.current) rows.current.scrollTop = 0;
  };
  const toggleDirectory = (path: string) => setExpanded(prev => {
    const next = new Set(prev);
    if (next.has(path)) next.delete(path); else next.add(path);
    return next;
  });
  const expandAll = () => {
    const all = new Set<string>();
    const walk = (nodes: readonly N1KnowledgeTreeNode[]) => { for (const node of nodes) { all.add(node.path); walk(node.children); } };
    walk(tree.data?.nodes ?? []);
    setExpanded(all);
  };
  const changed = (message: string, saved?: N1ReaderItem, removed?: boolean) => {
    if (saved) {
      detail.replace(saved);
      setTarget(saved.id);
      // Publish the returned version immediately. Keep the directory mounted until revalidation.
      if (list.data) list.replace(list.data.map(row => row.id === saved.id
        ? { ...row, title: saved.title, versionLabel: saved.versionLabel, updatedAt: saved.updatedAt } : row));
      list.retry(); tree.retry();
    }
    if (removed) { filter(currentSide); list.retry(); }
    onChange(message);
  };
  const created = (saved: N1ReaderItem, message: string) => {
    setCreateKind(null); detail.replace(saved); setTarget(saved.id); tree.retry(); list.retry(); onChange(message);
  };
  const refresh = () => { list.retry(); tree.retry(); detail.retry(); };
  const guarded = (run: () => void) => {
    if (locked) { setLockNote('当前有未保存的修改，请先保存或取消编辑'); return; }
    setLockNote('');
    const guard = docGuard.current;
    if (guard?.hasUnsaved()) { void guard.requestLeave().then(ok => { if (ok) run(); }); return; }
    run();
  };
  useEffect(() => { if (!locked) setLockNote(''); }, [locked]);
  useEffect(() => { if (locked) setCreateKind(null); }, [locked]);
  useEffect(() => {
    if (!leaveGuardRef) return;
    const handle: ReaderLeaveGuard = {
      hasUnsaved: () => docGuard.current?.hasUnsaved() ?? false,
      requestLeave: () => docGuard.current ? docGuard.current.requestLeave() : Promise.resolve(true),
    };
    leaveGuardRef.current = handle;
    return () => { if (leaveGuardRef.current === handle) leaveGuardRef.current = null; };
  }, [leaveGuardRef]);

  const [browse,setBrowse]=useState(false);
  return <div className="n1k-reader">
    <div className="reading-index">
    <div className="reading-modes">
      <button type="button" className="sf-btn sf-btn-sm" disabled={locked} onClick={()=>setBrowse(!browse)} aria-expanded={browse}>{browse?'← 返回条目':'目录与筛选'}</button>
      {!browse && <button type="button" className="sf-btn sf-btn-sm" disabled={locked} onClick={()=>guarded(()=>{setBrowse(true);setCreateKind(currentSide==='knowledge'?'doc':'memory')})}><SfPlusIcon size={16} style={{ display: 'block', flex: 'none' }} />{currentSide==='knowledge'?'新建文档':'新建记忆'}</button>}
    </div>
    <div className="n1k-vault-col" hidden={!browse}>
      {lockNote && <div className="n1k-locknote" role="status">{lockNote}</div>}
      {createKind && <VaultCreate client={client} kind={createKind} onCancel={() => setCreateKind(null)} onDone={(x,msg)=>{setBrowse(false);created(x,msg)}} />}
      <VaultTree tree={tree.data} failed={!!tree.failed} retry={tree.retry} filter={vaultFilter}
        onFilter={next => guarded(() => changeVaultFilter(next))} directory={directory}
        onDirectory={path => guarded(() => {chooseDirectory(path);setBrowse(false)})}
        expanded={expanded} onToggle={toggleDirectory}
        onCreateDoc={() => guarded(() => setCreateKind('doc'))} onCreateMemory={() => guarded(() => setCreateKind('memory'))}
        onExpandAll={expandAll} onCollapseAll={() => setExpanded(new Set())} />
      <VaultGovernance client={client} onChanged={() => { list.retry(); tree.retry(); }}
        onOpenItem={(next, line) => guarded(() => { setBrowse(false); setDirectory(''); setTarget(next); setLineNo(line); })} />
    </div>
    <aside className="n1k-directory" aria-label="查阅目录" hidden={browse} inert={locked}>
      <div data-sf-cap="library.m11.books-filter" className="n1k-line n1k-sections">
        {(['knowledge', 'memory'] as const).map(key => <button type="button" key={key} aria-pressed={currentSide === key}
          onClick={() => guarded(() => filter(key))}>{key === 'knowledge' ? '知识与文档' : '记忆与职能'}
          {query && list.data && ` ${all.filter(row => row.side === key).length}`}</button>)}
      </div>
      <div className="n1k-line n1k-filter">
        <select className="n1k-grow" aria-label="目录筛选" value={directory} onChange={e => guarded(() => filter(currentSide, e.target.value))}>
          <option value="">全部目录</option>
          {directories.map(dir => <option key={dir} value={dir}>{dir}</option>)}
        </select>
        {list.data && <span>{matches.length} 条</span>}
      </div>
      <div className="n1k-rows" ref={rows}>
        {!list.data ? <ReadState label="目录" {...list} /> : matches.length === 0 ? <div className="n1k-state">{query ? '没有匹配的条目' : '当前目录还没有条目'}</div> :
          matches.slice(0, shown).map(row => <button type="button" className="n1k-entry" aria-pressed={row.id === id} key={row.id} onClick={() => guarded(() => setTarget(row.id))}>
            <Icon name={row.side === 'knowledge' ? 'document' : 'memory'} />
            <span className="n1k-grow"><strong className="n1k-cut" title={row.title}>{row.title}</strong>
              <span className="n1k-cut">{[row.category, row.versionLabel, row.updatedAt?.slice(0, 10)].filter(Boolean).join(' · ')}</span></span>
          </button>)}
        {shown < matches.length && <button type="button" className="sf-btn sf-btn-sm" onClick={() => setLimit(shown + pageSize)}>继续显示</button>}
      </div>
    </aside>
    </div>
    {item ? <Document key={item.id} client={client} openSession={openSession} item={item} onLock={onLock}
      guardRef={docGuard} initialLine={lineNo}
      onRefresh={refresh} onChange={changed} onLocate={() => onLocate(item.id)}
      onLink={related => guarded(() => { setDirectory(''); setTarget(related); setLineNo(undefined); })} />
      : id ? <ReadState label="正文" {...detail} /> : <div className="n1k-state"><Icon name="book" />
        {list.data ? query ? '没有找到内容，换个关键词试试。' : '选择一条记录，查看全文与出处。' : list.failed ? '目录暂时不可用。' : <SfLoading variant="inline" label="正在查找条目…" />}</div>}
  </div>;
}
