import { useState } from 'react';
import type { KnowledgeApiClient, N1BrokenLink, N1KnowledgeBatch, N1TrashDoc } from '../../../shared/stage-n1-contracts.ts';

type Props = { client: KnowledgeApiClient; onChanged: () => void; onOpenItem: (id: string) => void };
type Tab = 'trash' | 'links' | 'batches' | 'maintenance';

const textOf = (err: unknown, fallback: string) => err instanceof Error && err.message ? err.message : fallback;

function TrashPanel({ client, onChanged }: { client: KnowledgeApiClient; onChanged: () => void }) {
  const [list, setList] = useState<readonly N1TrashDoc[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<string>();
  const [note, setNote] = useState('');
  const load = async () => {
    if (busy) return; setBusy('load'); setError('');
    try { setList(await client.listTrashDocs()); } catch (err) { setError(textOf(err, '回收站加载失败，请重试')); }
    finally { setBusy(''); }
  };
  const restore = async (row: N1TrashDoc) => {
    if (busy) return; setBusy('restore:' + row.trashId); setError('');
    try { await client.restoreTrashedDoc(row.trashId); setList(prev => prev ? prev.filter(x => x.trashId !== row.trashId) : prev);
      setNote(`已恢复「${row.title}」`); onChanged(); }
    catch (err) { setError(textOf(err, '恢复失败，请重试')); }
    finally { setBusy(''); }
  };
  const purge = async (row: N1TrashDoc) => {
    if (busy) return; setBusy('purge:' + row.trashId); setError('');
    try { await client.purgeTrashedDoc(row.trashId); setList(prev => prev ? prev.filter(x => x.trashId !== row.trashId) : prev);
      setConfirm(undefined); setNote(`已永久删除「${row.title}」`); onChanged(); }
    catch (err) { setError(textOf(err, '永久删除失败，请重试')); }
    finally { setBusy(''); }
  };
  return <div className="n1k-gov-panel" aria-label="回收站">
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void load()}>查看回收站</button>
      {note && <span role="status">{note}</span>}{error && <span role="alert" className="n1k-danger">{error}</span>}</div>
    {list && list.length === 0 && <p className="n1k-gov-note">回收站是空的。</p>}
    {list?.map(row => <div className="n1k-gov-row" key={row.trashId}>
      <strong>{row.title}</strong><span>{row.originalRelPath} · 删除于 {row.deletedAt}</span>
      {confirm === row.trashId ? <div className="n1k-line">
        <span role="alert">永久删除「{row.title}」不可恢复，确认删除这条回收记录吗？</span>
        <button type="button" className="n1k-danger" disabled={!!busy} onClick={() => void purge(row)}>确认永久删除</button>
        <button type="button" onClick={() => setConfirm(undefined)}>取消</button>
      </div> : <div className="n1k-line">
        <button type="button" disabled={!!busy} onClick={() => void restore(row)}>恢复</button>
        <button type="button" disabled={!!busy} onClick={() => setConfirm(row.trashId)}>永久删除</button>
      </div>}
    </div>)}
  </div>;
}

function LinkPanel({ client, onOpenItem }: { client: KnowledgeApiClient; onOpenItem: (id: string) => void }) {
  const [list, setList] = useState<readonly N1BrokenLink[] | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const check = async () => {
    setBusy(true); setError('');
    try { setList(await client.checkKnowledgeBrokenLinks()); } catch (err) { setError(textOf(err, '断链检查失败，请重试')); }
    finally { setBusy(false); }
  };
  const open = (b: N1BrokenLink) => onOpenItem(b.docId.startsWith('doc:') ? b.docId : `doc:${b.docId}`);
  return <div className="n1k-gov-panel" aria-label="断链检查">
    <div className="n1k-line"><button type="button" disabled={busy} onClick={() => void check()}>检查断链</button>
      <span className="n1k-gov-note">文档双链随编辑自动更新，此列表用于核对失效链接。</span></div>
    {error && <span role="alert" className="n1k-danger">{error}</span>}
    {list && list.length === 0 && <p className="n1k-gov-note">没有发现断链</p>}
    {list?.map((b, i) => <div className="n1k-gov-row" key={`${b.docId}:${b.lineNo}:${i}`}>
      <strong>{b.docTitle}</strong><span>{b.docRelPath} · 第 {b.lineNo} 行 · 目标 {b.targetRaw}</span>
      <span>{b.resolution === 'ambiguous' ? `有歧义（候选：${b.candidates.join('、')}）` : '目标不存在'}</span>
      <div><button type="button" onClick={() => open(b)}>打开原文</button></div>
    </div>)}
  </div>;
}

function BatchPanel({ client, onChanged }: { client: KnowledgeApiClient; onChanged: () => void }) {
  const [list, setList] = useState<readonly N1KnowledgeBatch[] | null>(null);
  const [busy, setBusy] = useState(''); const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<string>(); const [note, setNote] = useState('');
  const load = async () => {
    if (busy) return; setBusy('load'); setError('');
    try { setList(await client.listKnowledgeBatches()); } catch (err) { setError(textOf(err, '批次加载失败，请重试')); }
    finally { setBusy(''); }
  };
  const rollback = async (b: N1KnowledgeBatch) => {
    if (busy) return; setBusy('rollback:' + b.batchId); setError(''); setNote('');
    try {
      await client.rollbackKnowledgeBatch(b.batchId);
    } catch (err) {
      setError(textOf(err, '回滚失败，请重试'));
      setBusy('');
      return;
    }
    setConfirm(undefined); setNote('已回滚该批次');
    onChanged();
    try { setList(await client.listKnowledgeBatches()); }
    catch (err) { setError('批次已回滚成功，但列表刷新失败，请重新点击「导入批次」加载'); }
    finally { setBusy(''); }
  };
  return <div className="n1k-gov-panel" aria-label="导入批次">
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void load()}>导入批次</button>
      {note && <span role="status">{note}</span>}{error && <span role="alert" className="n1k-danger">{error}</span>}</div>
    {list?.map(b => <div className="n1k-gov-row" key={b.batchId}>
      <strong>{b.sourceLabel}</strong>
      <span>{b.docIds.length} 篇文档 · {b.createdAt} · {b.status === 'committed' ? '已入库' : '已回滚'}</span>
      {b.status === 'committed' && (confirm === b.batchId ? <div className="n1k-line">
        <span role="alert">只回滚本批次未被人后续修改的内容，确认回滚？</span>
        <button type="button" className="n1k-danger" disabled={!!busy} onClick={() => void rollback(b)}>确认回滚</button>
        <button type="button" onClick={() => setConfirm(undefined)}>取消</button>
      </div> : <div><button type="button" disabled={!!busy} onClick={() => setConfirm(b.batchId)}>回滚此批次</button></div>)}
    </div>)}
  </div>;
}

function MaintenancePanel({ client, onChanged }: { client: KnowledgeApiClient; onChanged: () => void }) {
  const [busy, setBusy] = useState(''); const [note, setNote] = useState(''); const [error, setError] = useState('');
  const rebuild = async () => {
    if (busy) return; setBusy('rebuild'); setError(''); setNote('');
    try { const r = await client.rebuildGraphLinks(); setNote(`已扫描 ${r.entriesScanned} 条，新建 ${r.createdTotal} 条图谱关联`); onChanged(); }
    catch (err) { setError(textOf(err, '重建图谱关联失败，请重试')); }
    finally { setBusy(''); }
  };
  const tags = async () => {
    if (busy) return; setBusy('tags'); setError(''); setNote('');
    try { const r = await client.backfillKnowledgeTags(); setNote(`已检查 ${r.docsScanned} 篇，新增 ${r.tagsInserted} 个标签`); onChanged(); }
    catch (err) { setError(textOf(err, '补齐标签失败，请重试')); }
    finally { setBusy(''); }
  };
  return <div className="n1k-gov-panel" aria-label="图谱与标签维护">
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void rebuild()}>重建图谱关联</button>
      <span className="n1k-gov-note">刷新记忆间的图谱关系；文档之间的链接在编辑时已自动更新</span></div>
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void tags()}>补齐标签</button></div>
    {note && <p role="status">{note}</p>}{error && <p role="alert" className="n1k-danger">{error}</p>}
  </div>;
}

export function VaultGovernance({ client, onChanged, onOpenItem }: Props) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('trash');
  const tabs: readonly [Tab, string][] = [['trash', '回收站'], ['links', '断链检查'], ['batches', '批次与回滚'], ['maintenance', '图谱与标签维护']];
  return <div className="n1k-gov">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>书房治理 <span aria-hidden="true">{open ? '▾' : '▸'}</span></button>
    {open && <div className="n1k-gov-body">
      <div className="n1k-gov-tabs" role="group" aria-label="治理工具">
        {tabs.map(([key, label]) => <button type="button" key={key} aria-pressed={tab === key}
          onClick={() => setTab(key)}>{label}</button>)}
      </div>
      {tab === 'trash' && <TrashPanel client={client} onChanged={onChanged} />}
      {tab === 'links' && <LinkPanel client={client} onOpenItem={onOpenItem} />}
      {tab === 'batches' && <BatchPanel client={client} onChanged={onChanged} />}
      {tab === 'maintenance' && <MaintenancePanel client={client} onChanged={onChanged} />}
    </div>}
  </div>;
}
