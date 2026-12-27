import { useState } from 'react';
import type { KnowledgeApiClient, N1BrokenLink, N1KnowledgeBatch, N1TrashDoc } from '../../../shared/stage-n1-contracts.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { confirmDeleteMissingVaultDoc, ingestVaultBatch, listMissingVaultDocs, restoreMissingVaultDoc, type W3MissingVaultDoc } from './w3-knowledge-api.ts';

type Props = { client: KnowledgeApiClient; onChanged: () => void; onOpenItem: (id: string, line?: number) => void };
type Tab = 'trash' | 'links' | 'batches' | 'maintenance' | 'missing';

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
  return <div data-sf-cap="library.m23.trash" className="n1k-gov-panel" aria-label="回收站">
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

function LinkPanel({ client, onOpenItem }: { client: KnowledgeApiClient; onOpenItem: (id: string, line?: number) => void }) {
  const [list, setList] = useState<readonly N1BrokenLink[] | null>(null);
  const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const check = async () => {
    setBusy(true); setError('');
    try { setList(await client.checkKnowledgeBrokenLinks()); } catch (err) { setError(textOf(err, '断链检查失败，请重试')); }
    finally { setBusy(false); }
  };
  const open = (b: N1BrokenLink) => onOpenItem(b.docId.startsWith('doc:') ? b.docId : `doc:${b.docId}`, b.lineNo);
  return <div data-sf-cap="library.m20.broken-links-binder" className="n1k-gov-panel" aria-label="断链检查">
    <div className="n1k-line"><button type="button" disabled={busy} onClick={() => void check()}>检查断链</button>
      <span className="n1k-gov-note">文档双链随编辑自动更新，此列表用于核对失效链接。</span></div>
    {error && <span role="alert" className="n1k-danger">{error}</span>}
    {list && list.length === 0 && <p className="n1k-gov-note">没有发现断链</p>}
    {list?.map((b, i) => <div className="n1k-gov-row" key={`${b.docId}:${b.lineNo}:${i}`}>
      <strong>{b.docTitle}</strong><span>{b.docRelPath} · 第 {b.lineNo} 行 · 目标 {b.targetRaw}</span>
      <span data-sf-cap="library.m07.link-resolution">{b.resolution === 'ambiguous' ? `有歧义（候选：${b.candidates.join('、')}）` : '目标不存在'}</span>
      <div><button type="button" aria-label="打开原文" onClick={() => open(b)}>打开原文并跳到第 {b.lineNo} 行</button></div>
    </div>)}
  </div>;
}

function BatchPanel({ client, onChanged }: { client: KnowledgeApiClient; onChanged: () => void }) {
  const [list, setList] = useState<readonly N1KnowledgeBatch[] | null>(null);
  const [busy, setBusy] = useState(''); const [error, setError] = useState('');
  const [confirm, setConfirm] = useState<string>(); const [note, setNote] = useState('');
  const [bulk, setBulk] = useState('');
  const [bulkConflict, setBulkConflict] = useState(false);
  const runBulk = async (overwrite: boolean) => {
    let files: Array<{ relPath: string; content: string }>;
    try {
      const parsed = JSON.parse(bulk) as unknown;
      if (!Array.isArray(parsed) || parsed.some(f => !f || typeof f !== 'object' || typeof (f as { relPath?: unknown }).relPath !== 'string' || typeof (f as { content?: unknown }).content !== 'string')) throw new Error('bad');
      files = parsed.map(f => ({ relPath: String((f as { relPath: string }).relPath), content: String((f as { content: string }).content) }));
    } catch { setError('请按 [{"relPath":"…","content":"…"}] 的 JSON 数组格式填写'); return; }
    if (busy) return; setBusy('bulk'); setError(''); setNote(''); setBulkConflict(false);
    try {
      await ingestVaultBatch({ sourceKind: 'markdown', sourceLabel: '知识页批量录入', files, ...(overwrite ? { overwriteExisting: true } : {}) });
      setNote(overwrite ? '已批量录入（已确认覆盖同名文档）' : '已批量录入');
      setBulk('');
      onChanged();
      try { setList(await client.listKnowledgeBatches()); } catch { setError('录入已成功，但批次列表刷新失败，请点击「导入批次」重新加载'); }
    } catch (err) {
      const code = (err as { code?: string })?.code ?? '';
      const msg = textOf(err, '批量录入失败，请重试');
      if (code === 'VAULT_IMPORT_EXISTS_CONFIRM_REQUIRED' || msg.includes('同名文档已存在')) setBulkConflict(true);
      setError(msg);
    } finally { setBusy(''); }
  };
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
  return <div data-sf-cap="library.m19.ingest-ledger" className="n1k-gov-panel" aria-label="导入批次">
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void load()}>导入批次</button>
      {note && <span role="status">{note}</span>}{error && <span role="alert" className="n1k-danger">{error}</span>}</div>
    <details data-sf-cap="library.m18.ingest" className="n1k-gov-note"><summary>批量录入</summary>
      <textarea aria-label="批量录入内容" placeholder='[{"relPath":"资料/新文档.md","content":"正文"}]' value={bulk} onChange={e => setBulk(e.target.value)} />
      <button type="button" disabled={!!busy || !bulk.trim()} onClick={() => void runBulk(false)}>提交批量录入</button>
      {bulkConflict && <div className="n1k-line">
        <span>同名文档已存在，确认覆盖后重新提交？</span>
        <button type="button" disabled={!!busy} onClick={() => void runBulk(true)}>确认覆盖同名文档</button>
        <button type="button" disabled={!!busy} onClick={() => { setBulkConflict(false); setError(''); }}>取消</button>
      </div>}
    </details>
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

function MissingPanel({ onChanged }: { onChanged: () => void }) {
  const [list, setList] = useState<readonly W3MissingVaultDoc[] | null>(null);
  const [busy, setBusy] = useState(''); const [error, setError] = useState(''); const [note, setNote] = useState('');
  const [confirmRow, setConfirmRow] = useState<W3MissingVaultDoc | null>(null);
  const [reason, setReason] = useState(''); const [confirmBusy, setConfirmBusy] = useState(false); const [confirmError, setConfirmError] = useState('');
  const load = async () => {
    if (busy) return; setBusy('load'); setError('');
    try { setList(await listMissingVaultDocs()); } catch (err) { setError(textOf(err, '缺失文档加载失败，请重试')); }
    finally { setBusy(''); }
  };
  const restore = async (row: W3MissingVaultDoc) => {
    if (busy) return; setBusy('restore:' + row.docId); setError(''); setNote('');
    try { await restoreMissingVaultDoc(row.docId); setNote(`已从快照还原「${row.title}」`); onChanged();
      try { setList(await listMissingVaultDocs()); } catch { /* 列表刷新失败保留原列表 */ } }
    catch (err) { setError(textOf(err, '快照还原失败，请重试')); }
    finally { setBusy(''); }
  };
  const openConfirm = (row: W3MissingVaultDoc) => { setConfirmRow(row); setReason(''); setConfirmError(''); };
  const remove = async (row: W3MissingVaultDoc) => {
    if (confirmBusy) return; setConfirmBusy(true); setConfirmError('');
    try {
      await confirmDeleteMissingVaultDoc(row.docId, { confirmVersionCount: row.versionCount ?? 0, reason: reason.trim() });
      setConfirmRow(null); setNote(`已确认永久删除「${row.title}」的缺失记录`); onChanged();
      try { setList(await listMissingVaultDocs()); } catch { /* 列表刷新失败保留原列表 */ }
    } catch (err) {
      setConfirmError(textOf(err, '确认删除失败，请重试'));
      try { setList(await listMissingVaultDocs()); } catch { /* 列表刷新失败保留原列表 */ }
    } finally { setConfirmBusy(false); }
  };
  return <div data-sf-cap="library.m22.missing-docs" className="n1k-gov-panel" aria-label="缺失文档">
    <div className="n1k-line"><button type="button" disabled={!!busy} onClick={() => void load()}>查看缺失文档</button>
      {note && <span role="status">{note}</span>}{error && <span role="alert" className="n1k-danger">{error}</span>}</div>
    {list && list.length === 0 && <p className="n1k-gov-note">当前没有缺失文档。</p>}
    {list?.map(row => <div className="n1k-gov-row" key={row.docId}>
      <strong>{row.title}</strong><span>{row.relPath} · v{row.currentVersion} · 缺失于 {row.missingSince ?? '—'}</span>
      <span>{row.hasSnapshot ? '有历史快照可还原' : '没有历史快照'}</span>
      <div className="n1k-line">
        {row.hasSnapshot && <button type="button" disabled={!!busy} onClick={() => void restore(row)}>快照还原</button>}
        <button type="button" disabled={!!busy} onClick={() => openConfirm(row)}>确认删除缺失记录</button>
      </div>
    </div>)}
    {confirmRow && <SfDialog open title="确认永久删除缺失记录" width={560}
      panelStyle={{ maxHeight: 'min(860px, 88vh)' }} onClose={() => { if (!confirmBusy) setConfirmRow(null); }}
      footer={<div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" style={{ fontSize: 15, padding: '7px 14px' }} disabled={confirmBusy} onClick={() => setConfirmRow(null)}>取消</button>
        <button type="button" style={{ fontSize: 15, padding: '7px 16px', fontWeight: 600 }} disabled={confirmBusy || !reason.trim()}
          onClick={() => void remove(confirmRow)}>确认永久删除缺失记录</button>
      </div>}>
      <div style={{ display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.6 }}>
        <p style={{ margin: 0 }}>将永久删除该缺失文档的 {confirmRow.versionCount ?? 0} 个历史快照，删除后不可恢复（回收站无法找回），仅留无正文的删除记录。</p>
        <p style={{ margin: 0 }}>《{confirmRow.title}》 · {confirmRow.relPath}</p>
        <label style={{ display: 'grid', gap: 6, fontSize: 15 }}>确认删除原因
          <input aria-label="确认删除原因" value={reason} disabled={confirmBusy} onChange={e => setReason(e.target.value)}
            style={{ fontSize: 15, padding: '6px 8px' }} />
        </label>
        {confirmError && <p role="alert" style={{ margin: 0, color: '#a32d24', fontSize: 15 }}>{confirmError}</p>}
      </div>
    </SfDialog>}
  </div>;
}

export function VaultGovernance({ client, onChanged, onOpenItem }: Props) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<Tab>('trash');
  const tabs: readonly [Tab, string][] = [['trash', '回收站'], ['links', '断链检查'], ['batches', '批次与回滚'], ['maintenance', '图谱与标签维护'], ['missing', '缺失文档']];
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
      {tab === 'missing' && <MissingPanel onChanged={onChanged} />}
    </div>}
  </div>;
}
