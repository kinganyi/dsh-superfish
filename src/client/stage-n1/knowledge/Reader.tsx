import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { N1ReaderItem, StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import { Document } from './Document.tsx';
import type { Side } from './layout.ts';
import { Icon, ReadState, useRead } from './ui.tsx';

type Props = StageN1KnowledgePageProps & {
  query: string;
  initialSide?: Side;
  initialId?: string;
  locked: boolean;
  onLock: (locked: boolean) => void;
  onLocate: (id: string) => void;
  onChange: (message: string) => void;
};

const pageSize = 50;

export function Reader({ client, openSession, query, initialSide, initialId, locked, onLock, onLocate, onChange }: Props) {
  const [side, setSide] = useState(initialSide);
  const [directory, setDirectory] = useState('');
  const [target, setTarget] = useState(initialId);
  const [limit, setLimit] = useState(pageSize);
  const rows = useRef<HTMLDivElement>(null);
  const requestList = useCallback(() => client.listReaderItems(query ? { query } : {}), [client, query]);
  const list = useRead(requestList, query ? 180 : 0);
  const all = list.data ?? [];
  const chosenSide = side ?? all[0]?.side ?? 'knowledge';
  const id = target ?? all.find(row => row.side === chosenSide && (!directory || row.directory === directory))?.id;
  const requestItem = useMemo(() => id ? () => client.getReaderItem(id) : null, [client, id]);
  const detail = useRead(requestItem);
  const item = detail.data;
  // Apply a cross-library jump in the same render as the new text, even when
  // the destination lies outside the current search result.
  const currentSide = item?.side ?? all.find(row => row.id === target)?.side ?? chosenSide;
  const group = all.filter(row => row.side === currentSide);
  const directories = Array.from(new Set(group.map(row => row.directory).filter(Boolean)));
  const matches = directory ? group.filter(row => row.directory === directory) : group;
  const shown = Math.max(limit, matches.findIndex(row => row.id === id) + 1);
  useEffect(() => {
    rows.current?.querySelector('[aria-pressed=true]')?.scrollIntoView?.({ block: 'nearest' });
  }, [id, currentSide, list.data]);
  const filter = (newSide: Side, dir = '') => {
    setTarget(undefined); setSide(newSide); setDirectory(dir); setLimit(pageSize);
    if (rows.current) rows.current.scrollTop = 0;
  };
  const changed = (message: string, saved?: N1ReaderItem, removed?: boolean) => {
    if (saved) { detail.replace(saved); setTarget(saved.id); list.retry(); }
    if (removed) { filter(currentSide); list.retry(); }
    onChange(message);
  };
  return <div className="n1k-reader">
    <aside className="n1k-directory" aria-label="查阅目录" inert={locked}>
      <div className="n1k-line n1k-sections">
        {(['knowledge', 'memory'] as const).map(key => <button type="button" key={key} aria-pressed={currentSide === key}
          onClick={() => filter(key)}>{key === 'knowledge' ? '知识与文档' : '记忆与职能'}
          {query && list.data && ` ${all.filter(row => row.side === key).length}`}</button>)}
      </div>
      <div className="n1k-line n1k-filter">
        <select className="n1k-grow" aria-label="目录筛选" value={directory} onChange={e => filter(currentSide, e.target.value)}>
          <option value="">全部目录</option>
          {directories.map(dir => <option key={dir} value={dir}>{dir}</option>)}
        </select>
        {list.data && <span>{matches.length} 条</span>}
      </div>
      <div className="n1k-rows" ref={rows}>
        {!list.data ? <ReadState label="目录" {...list} /> : matches.length === 0 ? <div className="n1k-state">{query ? '没有匹配的条目' : '当前目录还没有条目'}</div> :
          matches.slice(0, shown).map(row => <button type="button" className="n1k-entry" aria-pressed={row.id === id} key={row.id} onClick={() => setTarget(row.id)}>
            <Icon name={row.side === 'knowledge' ? 'document' : 'memory'} />
            <span className="n1k-grow"><strong className="n1k-cut" title={row.title}>{row.title}</strong>
              <span className="n1k-cut">{[row.category, row.versionLabel].filter(Boolean).join(' · ')}</span></span>
          </button>)}
        {shown < matches.length && <button type="button" onClick={() => setLimit(shown + pageSize)}>继续显示</button>}
      </div>
    </aside>
    {item ? <Document key={item.id} client={client} openSession={openSession} item={item} onLock={onLock}
      onChange={changed} onLocate={() => onLocate(item.id)} onLink={related => { setDirectory(''); setTarget(related); }} />
      : id ? <ReadState label="正文" {...detail} /> : <div className="n1k-state"><Icon name="book" />
        {list.data ? query ? '没有找到内容，换个关键词试试。' : '选择一条记录，查看全文与出处。' : list.failed ? '目录暂时不可用。' : '正在查找条目…'}</div>}
  </div>;
}
