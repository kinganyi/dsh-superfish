import { Flyout } from "../../atelier/Flyout.tsx";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { SfLoading } from '../../components/SfLoading.tsx';
import { invalidateTags } from '../../cache.ts';
import { stageN1ReadTags } from '../../cache-tags.ts';
import type { N1ReaderItem, StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import { ConflictDialog, LeavePromptDialog } from './AutosaveDialogs.tsx';
import {
  AUTOSAVE_DEBOUNCE_MS, isConflictFailure, savedTimeLabel, type DocumentLeaveGuard, type EditStatus,
} from './autosave.ts';
import { Icon } from './ui.tsx';
import { moveKnowledgeDoc } from './w3-knowledge-api.ts';
import { DocActionToolbar } from './DocActionToolbar.tsx';
import { DocVersionPanel } from './DocVersionPanel.tsx';
import { DocRelinkPanel } from './DocRelinkPanel.tsx';
import { MemoryRelationButton } from './MemoryRelationModal.tsx';

type Props = StageN1KnowledgePageProps & {
  item: N1ReaderItem;
  onLocate: () => void;
  onLink: (id: string) => void;
  onChange: (message: string, updated?: N1ReaderItem, removed?: boolean) => void;
  onLock: (lock: boolean) => void;
  onRefresh?: () => void;
  /** Reader 的离开守卫：在切换文档/分类/三平级视图前询问是否可离开。 */
  guardRef?: { current: DocumentLeaveGuard | null };
  /** 断链跳源行：进入原文态并把这一行标出来。 */
  initialLine?: number;
};

export function classifyReaderEntry(item: Pick<N1ReaderItem, 'id' | 'side' | 'category'>): {
  kind: 'doc' | 'memory' | 'skill';
  rawId: string;
  showVaultTools: boolean;
  showMemoryRelations: boolean;
} {
  const idx = item.id.indexOf(':');
  const prefix = idx > 0 ? item.id.slice(0, idx) : '';
  const rawId = idx > 0 ? item.id.slice(idx + 1) : item.id;
  const kind: 'doc' | 'memory' | 'skill' =
    (prefix === 'skill' || item.category === '职能') ? 'skill'
      : (prefix === 'mem' || prefix === 'memory' || prefix === 'proposal' || prefix === 'adm' || (item.side === 'memory' && prefix !== 'doc')) ? 'memory'
      : 'doc';
  return {
    kind,
    rawId,
    showVaultTools: prefix === 'doc',
    showMemoryRelations: kind === 'memory' && (prefix === 'mem' || prefix === 'memory'),
  };
}

type ConflictState = {
  message: string;
  latest?: N1ReaderItem;
  latestLoading?: boolean;
  latestError?: string;
  actionError?: string;
};

type LeavePrompt = { kind: 'save-failed' | 'autosave-off'; message?: string };

/** 两跳出处的结构化条目（服务端 items 扩展字段；共享契约未含此字段，读取时本地收窄断言）。 */
type ProvenanceItem = { rel: string; relLabel: string; title: string; excerpt: string };
type ProvenanceState = { loading: boolean; title?: string; body?: string; items?: readonly ProvenanceItem[]; error?: string };

// Treat Markdown as text, not HTML. Only resolved document references navigate.
function stripFrontmatter(md: string): string {
  return (md || '').replace(/^\uFEFF?---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/, '');
}
function Body({ item, onLink }: Pick<Props, 'item' | 'onLink'>) {
  const links = new Map(item.relatedTitles.map((name, i) => [name, item.relatedIds[i]]));
  const inline = (line: string) => line.split(/(\[\[[^\]\n]+\]\]|\*\*[^*\n]+\*\*|`[^`\n]+`)/g).map((part, i) => {
    if (part.startsWith('[[') && part.endsWith(']]')) {
      const [target, alias] = part.slice(2, -2).split('|');
      const id = links.get(target) ?? (item.relatedIds.includes(target) ? target : null);
      return id ? <button type="button" key={i} className="n1k-wiki" onClick={() => onLink(id)}>{alias || target}</button>
        : <mark key={i}>{alias || target}</mark>;
    }
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    return part;
  });
  const blocks: ReactNode[] = [];
  const lines = stripFrontmatter(item.bodyMarkdown).replace(/\r\n?/g, '\n').split('\n');
  const list = /^\s*(?:[-*+] |\d+[.)] )/;
  for (let i = 0; i < lines.length;) {
    const line = lines[i++], key = i;
    if (!line.trim()) continue;
    if (line.startsWith('```')) {
      const start = i;
      while (i < lines.length && !lines[i].startsWith('```')) i++;
      blocks.push(<pre key={key}>{lines.slice(start, i++).join('\n')}</pre>);
    } else if (/^#{1,6}\s/.test(line)) {
      const title = line.replace(/^#+\s+/, '');
      if (blocks.length === 0 && title === item.title) continue;
      const Heading = line.startsWith('###') ? 'h4' : 'h3';
      blocks.push(<Heading key={key}>{inline(title)}</Heading>);
    } else if (list.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const List = ordered ? 'ol' : 'ul';
      const entries = [line];
      while (i < lines.length && list.test(lines[i]) && /^\s*\d/.test(lines[i]) === ordered) entries.push(lines[i++]);
      blocks.push(<List key={key}>{entries.map((entry, n) => <li key={n}>{inline(entry.replace(list, ''))}</li>)}</List>);
    } else if (/^>\s?/.test(line)) {
      blocks.push(<blockquote key={key}>{inline(line.replace(/^>\s?/, ''))}</blockquote>);
    } else {
      const paragraph = [line];
      while (i < lines.length && lines[i].trim() && !/^(?:#|>|```)/.test(lines[i]) && !list.test(lines[i])) paragraph.push(lines[i++]);
      blocks.push(<p key={key}>{inline(paragraph.join('\n'))}</p>);
    }
  }
  return <>{blocks.length ? blocks : <p>暂无正文。</p>}</>;
}

function download(item: N1ReaderItem) {
  const blob = new Blob([item.bodyMarkdown], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = url;
    link.download = `${item.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 130) || '文档'}.md`;
    link.click();
  } finally { window.setTimeout(URL.revokeObjectURL.bind(URL, url), 1000); }
}

type Action = 'edit' | 'excerpt' | 'trash';
const verb = { edit: '保存', excerpt: '提交摘录', trash: '确认移入回收站' };

/** 原文（含 frontmatter，脱敏前底稿优先）——只给「原文」三态里的原文视图用。 */
function sourceTextOf(item: N1ReaderItem): string {
  return (item as N1ReaderItem & { editBodyMarkdown?: string }).editBodyMarkdown ?? item.bodyMarkdown;
}

export function Document({ client, item, openSession, onLocate, onLink, onChange, onLock, onRefresh, guardRef, initialLine }: Props) {
  const [action, setAction] = useState<Action>();
  const [text, setText] = useState('');
  const [quote, setQuote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [auxBusy, setAuxBusy] = useState('');
  const [auxNote, setAuxNote] = useState('');
  const [view, setView] = useState<'read' | 'source' | 'prov'>(initialLine ? 'source' : 'read');
  const [editStatus, setEditStatus] = useState<EditStatus>('clean');
  const [savedAt, setSavedAt] = useState('');
  const [saveError, setSaveError] = useState('');
  const [autoSave, setAutoSave] = useState(true);
  const [conflict, setConflict] = useState<ConflictState>();
  const [leavePrompt, setLeavePrompt] = useState<LeavePrompt>();
  const [leaveBusy, setLeaveBusy] = useState(false);
  const [prov, setProv] = useState<ProvenanceState>();
  const [moveOpen, setMoveOpen] = useState(false);
  const [movePath, setMovePath] = useState('');
  const [moveBusy, setMoveBusy] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const editStatusRef = useRef<EditStatus>('clean');
  const textRef = useRef('');
  const baselineRef = useRef('');
  const baseRef = useRef<{ version?: number; sha256?: string }>({});
  const timerRef = useRef<number | null>(null);
  const inflightRef = useRef<Promise<boolean> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const aliveRef = useRef(true);
  const saveRef = useRef<() => Promise<boolean>>(async () => true);
  const requestLeaveRef = useRef<() => Promise<boolean>>(async () => true);
  const leaveWaiter = useRef<((ok: boolean) => void) | null>(null);

  const isDoc = item.side === 'knowledge';
  // The reader body is redacted for display; the owner-only edit draft is the lossless text.
  const editDraft = (item as N1ReaderItem & { editBodyMarkdown?: string }).editBodyMarkdown;

  const setStatus = (next: EditStatus) => { editStatusRef.current = next; setEditStatus(next); };
  const clearTimer = () => { if (timerRef.current !== null) { window.clearTimeout(timerRef.current); timerRef.current = null; } };

  useEffect(() => () => { onLock(false); aliveRef.current = false; clearTimer(); abortRef.current?.abort(); }, [onLock]);
  useEffect(() => { if (initialLine) setView('source'); }, [initialLine]);

  const scheduleSave = () => {
    clearTimer();
    timerRef.current = window.setTimeout(() => { timerRef.current = null; void saveRef.current(); }, AUTOSAVE_DEBOUNCE_MS);
  };

  const beginEdit = () => {
    clearTimer(); setError(''); setSaveError(''); setConflict(undefined); setSavedAt('');
    const draft = editDraft ?? item.bodyMarkdown;
    textRef.current = draft; baselineRef.current = draft;
    baseRef.current = { version: item.version, sha256: item.sha256 };
    setText(draft); setStatus('clean'); setView('read'); setAction('edit');
  };

  const cancelAction = () => {
    clearTimer(); setAction(undefined); onLock(false); setText(''); setQuote('');
    setStatus('clean'); setSaveError(''); setConflict(undefined); setView('read');
  };

  const doSave = async (): Promise<boolean> => {
    clearTimer();
    if (editStatusRef.current === 'conflict') return false;
    if (inflightRef.current) return inflightRef.current;
    const draft = textRef.current;
    if (draft === baselineRef.current) { setStatus('clean'); return true; }
    setStatus('saving'); setSaveError('');
    const base = baseRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    const request = (async (): Promise<boolean> => {
      try {
        const updated = await client.updateReaderDocument(item.id, draft, {
          ...(base.version !== undefined ? { version: base.version } : {}),
          ...(base.sha256 !== undefined ? { sha256: base.sha256 } : {}),
        });
        if (!aliveRef.current || controller.signal.aborted) return false;
        baseRef.current = { version: updated.version, sha256: updated.sha256 };
        baselineRef.current = draft;
        if (textRef.current === draft) { setStatus('saved'); setSavedAt(savedTimeLabel()); setSaveError(''); }
        else { setStatus('dirty'); scheduleSave(); }
        onChange('原文已保存。', updated);
        return true;
      } catch (err) {
        if (!aliveRef.current) return false;
        if (isConflictFailure(err)) {
          setStatus('conflict');
          setConflict({ message: err instanceof Error ? err.message : '文档已被其他地方修改', latestLoading: true });
          void (async () => {
            try {
              const latest = await client.getReaderItem(item.id);
              if (aliveRef.current) setConflict(prev => prev ? { ...prev, latest, latestLoading: false } : prev);
            } catch (e) {
              if (aliveRef.current) setConflict(prev => prev ? { ...prev, latestLoading: false, latestError: e instanceof Error ? e.message : '最新版本读取失败' } : prev);
            }
          })();
          return false;
        }
        setStatus('error');
        setSaveError(err instanceof Error && err.message ? err.message : '保存失败，请重试。');
        return false;
      } finally {
        inflightRef.current = null;
        if (abortRef.current === controller) abortRef.current = null;
      }
    })();
    inflightRef.current = request;
    return request;
  };
  saveRef.current = doSave;

  const answerLeave = (ok: boolean) => {
    const waiter = leaveWaiter.current;
    leaveWaiter.current = null;
    setLeavePrompt(undefined);
    setLeaveBusy(false);
    waiter?.(ok);
  };

  const askLeave = (prompt: LeavePrompt): Promise<boolean> => new Promise<boolean>(resolve => {
    leaveWaiter.current = resolve;
    setLeavePrompt(prompt);
    setLeaveBusy(false);
  });

  requestLeaveRef.current = async (): Promise<boolean> => {
    if (action !== 'edit') return true;
    const status = editStatusRef.current;
    if (status === 'clean' || status === 'saved') return true;
    if (status === 'conflict') return false;
    if (inflightRef.current) {
      const ok = await inflightRef.current;
      if (ok) return true;
      if (editStatusRef.current === 'conflict') return false;
    }
    if (autoSave) {
      const ok = await doSave();
      if (ok) return true;
      if (editStatusRef.current === 'conflict') return false;
      return askLeave({ kind: 'save-failed', message: saveError });
    }
    return askLeave({ kind: 'autosave-off' });
  };

  useEffect(() => {
    if (!guardRef) return;
    const handle: DocumentLeaveGuard = {
      hasUnsaved: () => editStatusRef.current !== 'clean' && editStatusRef.current !== 'saved',
      requestLeave: () => requestLeaveRef.current(),
    };
    guardRef.current = handle;
    return () => { if (guardRef.current === handle) guardRef.current = null; };
  }, [guardRef]);

  useEffect(() => {
    const onUnload = (e: BeforeUnloadEvent) => {
      const status = editStatusRef.current;
      if (status === 'dirty' || status === 'saving' || status === 'error' || status === 'conflict') {
        e.preventDefault();
        e.returnValue = '';
      }
    };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  const changeText = (value: string) => {
    textRef.current = value; setText(value);
    if (editStatusRef.current === 'conflict') return;
    if (value === baselineRef.current) { clearTimer(); setStatus('clean'); }
    else { setStatus('dirty'); if (autoSave) scheduleSave(); }
  };

  const manualSave = async () => {
    const ok = await doSave();
    if (ok && editStatusRef.current !== 'saving') {
      clearTimer(); setAction(undefined); onLock(false); setView('read'); setStatus('clean');
    }
  };

  const reloadLatest = async () => {
    setConflict(prev => prev ? { ...prev, actionError: undefined } : prev);
    let latest = conflict?.latest;
    if (!latest) {
      try {
        invalidateTags(stageN1ReadTags('getReaderItem', { documentId: item.id }));
        latest = await client.getReaderItem(item.id);
      } catch (e) { setConflict(prev => prev ? { ...prev, actionError: e instanceof Error ? e.message : '重新加载失败' } : prev); onChange('操作已提交，但读取最新内容失败，请稍后手动刷新。'); return; }
    }
    const draft = (latest as N1ReaderItem & { editBodyMarkdown?: string }).editBodyMarkdown ?? latest.bodyMarkdown;
    textRef.current = draft; baselineRef.current = draft;
    baseRef.current = { version: latest.version, sha256: latest.sha256 };
    setText(draft); setStatus('clean'); setSavedAt(''); setConflict(undefined);
    onChange('已重新加载最新版本。', latest);
  };

  const saveAsNew = async () => {
    if (!conflict) return;
    setConflict(prev => prev ? { ...prev, actionError: undefined } : prev);
    try {
      const baseName = (item.sourceFilePath ?? item.title).replace(/\\/g, '/');
      const stem = baseName.replace(/\.md$/i, '');
      const relPath = `${stem}-冲突另存.md`;
      const created = await client.createKnowledgeDoc({
        title: `${item.title}（冲突另存）`, relPath, bodyMarkdown: textRef.current,
        sourceDocId: item.id.replace(/^doc:/, ''),
      } as Parameters<typeof client.createKnowledgeDoc>[0] & { sourceDocId: string });
      clearTimer(); setStatus('clean'); setConflict(undefined); setAction(undefined); onLock(false);
      onChange('已另存为新文档，原文档未被覆盖。', created);
    } catch (e) {
      setConflict(prev => prev ? { ...prev, actionError: e instanceof Error ? e.message : '另存失败，请重试' } : prev);
    }
  };

  const openProvenance = async () => {
    setView('prov');
    if (prov?.loading) return;
    if (prov && !prov.error) return;
    setProv({ loading: true });
    try {
      const data = await client.getItemProvenance(item.id) as { title: string; body: string; items?: readonly ProvenanceItem[] };
      if (!aliveRef.current) return;
      setProv({ loading: false, title: data.title, body: data.body, items: Array.isArray(data.items) ? data.items : undefined });
    } catch (e) {
      if (!aliveRef.current) return;
      setProv({ loading: false, error: e instanceof Error ? e.message : '出处读取失败' });
    }
  };

  const submitMove = async () => {
    if (moveBusy || !movePath.trim()) return;
    setMoveBusy(true); setError('');
    try {
      const updated = await moveKnowledgeDoc(item.id.replace(/^doc:/, ''), movePath.trim(), {
        ...(item.sourceFilePath ? { expectedRelPath: item.sourceFilePath } : {}),
        ...(item.version !== undefined ? { baseVersion: item.version } : {}),
      }) as N1ReaderItem;
      setMoveOpen(false); onChange('已重命名移动。', updated);
    } catch (e) { setError(e instanceof Error ? e.message : '重命名移动失败，请重试。'); }
    finally { setMoveBusy(false); }
  };

  const capture = () => {
    const selection = window.getSelection();
    setQuote(selection && content.current?.contains(selection.anchorNode) && content.current.contains(selection.focusNode)
      ? selection.toString().trim() : '');
  };
  const start = (next?: Action) => {
    setError(''); setSaveError('');
    if (next === 'edit') { beginEdit(); return; }
    setAction(next); onLock(!!next);
    setText(next === 'excerpt' ? quote || stripFrontmatter(item.bodyMarkdown).trim().split(/\n\s*\n/).find(p => !p.startsWith('#')) || stripFrontmatter(item.bodyMarkdown).trim() : '');
  };
  const submit = async () => {
    if (saving || !action) return;
    setSaving(true); setError('');
    try {
      if (action === 'edit') {
        await manualSave();
      } else if (action === 'excerpt') {
        const result = await client.excerptToMemory({ sourceId: item.id, text: text.trim() });
        if (!result.memoryId) throw new Error('Missing receipt');
        onChange('已提交记忆准入，待核对后生效。');
        setQuote(''); start();
      } else {
        await client.trashReaderItem(item.id);
        onChange('已移入回收站，可从回收站恢复。', undefined, true);
        setQuote(''); start();
      }
    } catch (err) {
      if (err instanceof Error && (err.message.includes('刷新') || err.message.includes('原始版本'))) setError(err.message);
      else setError(`${verb[action]}失败，请重试。`);
    }
    finally { setSaving(false); }
  };
  const toggleAi = async () => {
    if (auxBusy || item.aiVisible === undefined) return;
    setAuxBusy('ai'); setAuxNote(''); setError('');
    try { await client.setDocumentAiVisible(item.id, !item.aiVisible); onRefresh?.(); setAuxNote('已更新对伙伴开放状态。'); }
    catch (err) { setError(err instanceof Error && err.message ? err.message : '更新对伙伴开放状态失败，请重试。'); }
    finally { setAuxBusy(''); }
  };
  const review = async (action: 'approve' | 'reject') => {
    if (auxBusy) return;
    setAuxBusy('review'); setAuxNote(''); setError('');
    try { await client.reviewMemoryItem({ memoryId: item.id, action }); onRefresh?.();
      setAuxNote(action === 'approve' ? '已核对通过。' : '已驳回。'); }
    catch (err) { setError(err instanceof Error && err.message ? err.message : '提交核对失败，请重试。'); }
    finally { setAuxBusy(''); }
  };
  const source = item.sourceSessionId;
  const classified = classifyReaderEntry(item);
  const cleanDocId = classified.rawId;
  const cleanMemId = classified.rawId;
  const isDocItem = classified.showVaultTools;
  const relKind = classified.kind;
  const isMemoryItem = classified.showMemoryRelations;
  const chain = item.side === 'memory' ? item as N1ReaderItem & {
    accessCount?: number; utility?: { uses?: number; successes?: number; failures?: number; failureStreak?: number };
    supersedesEntryId?: string | null;
  } : undefined;
  const statusText = editStatus === 'clean' ? '无改动'
    : editStatus === 'dirty' ? '有未保存更改 · 将自动保存'
    : editStatus === 'saved' ? `已自动保存 ${savedAt}`
    : editStatus === 'error' ? '保存失败'
    : editStatus === 'saving' ? ''
    : '外部冲突，已暂停自动保存';
  const provBodyLines = (prov?.body ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);

  return <article className="n1k-document" aria-label={item.title} data-sf-reader-body="1">
    <div className="n1k-line n1k-tools">
      <div data-sf-cap="library.m36.export" className="n1k-line" role="group" aria-label="阅读方式">
        {!action && <>
          <button type="button" className="sf-btn sf-btn-sm" aria-pressed={view === 'read'} onClick={() => setView('read')}>阅读</button>
          <button type="button" className="sf-btn sf-btn-sm" aria-pressed={view === 'source'} onClick={() => setView('source')}>原文</button>
        </>}
        <button data-sf-cap="library.m25.provenance-trace" type="button" className="sf-btn sf-btn-sm" aria-pressed={view === 'prov'} disabled={!!action} onClick={() => void openProvenance()}>查看出处</button>
      </div>
      <span className="n1k-grow" />
      {item.canEdit && <button type="button" className="sf-btn sf-btn-primary" disabled={!!action} onClick={() => start('edit')}><Icon name="edit" />编辑</button>}
      {!action && <Flyout label="更多操作"><strong>文档与权限</strong>
      <button data-sf-cap="library.m17.graph-reader-locate" type="button" disabled={!!action} onClick={onLocate}><Icon name="locate" />定位图谱</button>
      <button type="button" disabled={!!action} onClick={() => {
        try { setError(''); download(item); } catch { setError('导出失败，请重试。'); }
      }}><Icon name="download" />导出</button>
      {item.aiVisible !== undefined && <button type="button" aria-pressed={item.aiVisible}
        disabled={!!action || !!auxBusy} onClick={() => void toggleAi()}>{item.aiVisible ? "已对伙伴开放" : "对伙伴开放"}</button>}
      {item.canEdit && !action && <button type="button" onClick={() => { setMoveOpen(v => !v); setMovePath(item.sourceFilePath ?? ''); }}>重命名移动</button>}
      <strong>引用与维护</strong>
      <div className="reading-extra" role="group" aria-label="进阶查阅工具">
      <DocActionToolbar
        docId={isDocItem ? cleanDocId : cleanMemId}
        sourceRefId={item.id}
        kind={relKind}
        title={item.title}
        version={item.version}
        versionLabel={item.versionLabel}
        bodyMarkdown={item.bodyMarkdown}
        scopeId={item.scopeId}
        aiVisible={item.aiVisible}
        onEditSource={item.canEdit ? () => start('edit') : undefined}
      />
      {isDocItem && <DocVersionPanel
        docId={cleanDocId}
        currentVersion={item.version}
        currentSha256={item.sha256}
        currentBody={item.bodyMarkdown}
        onRestored={() => { void reloadLatest(); onRefresh?.(); }}
      />}
      {isDocItem && <DocRelinkPanel
        docId={cleanDocId}
        sourceRelPath={item.sourceFilePath ?? undefined}
        bodyMarkdown={item.bodyMarkdown}
        currentSha256={item.sha256}
        onRepaired={() => { void reloadLatest(); onRefresh?.(); }}
      />}
      {isMemoryItem && <MemoryRelationButton
        memoryId={cleanMemId}
        scopeId={item.scopeId}
        onChanged={() => { void reloadLatest(); onRefresh?.(); }}
      />}
    </div></Flyout>}
    </div>
    {!action && moveOpen && <form className="n1k-line n1k-moveform" onSubmit={e => { e.preventDefault(); void submitMove(); }}>
      <label>新相对路径<input aria-label="新相对路径" value={movePath} disabled={moveBusy} onChange={e => setMovePath(e.target.value)} /></label>
      <button type="submit" className="sf-btn sf-btn-sm sf-btn-primary" disabled={moveBusy || !movePath.trim()}>{moveBusy ? <SfLoading variant="compact" label="移动中…" /> : '确认移动'}</button>
      <button type="button" className="sf-btn sf-btn-sm" disabled={moveBusy} onClick={() => setMoveOpen(false)}>取消</button>
    </form>}
    {action === 'edit' ? <>
      <div className="n1k-editbar" role="status" aria-live="polite">
        <span className="n1k-savechip" data-state={editStatus}>{editStatus === 'saving' ? <SfLoading variant="compact" label="保存中…" /> : statusText}</span>
        <span>{text.length} 字</span>
        {saveError && editStatus === 'error' && <span className="n1k-danger" role="alert">{saveError}</span>}
        <label className="n1k-autosave"><input type="checkbox" checked={autoSave} disabled={editStatus === 'saving' || editStatus === 'conflict'}
          onChange={e => { setAutoSave(e.target.checked); if (e.target.checked && editStatusRef.current === 'dirty') scheduleSave(); else if (!e.target.checked) clearTimer(); }} />自动保存</label>
        <span className="n1k-grow" />
        {editStatus === 'error' && <button type="button" className="sf-btn sf-btn-sm" onClick={() => void doSave()}>重试保存</button>}
        {editStatus === 'conflict' && <button type="button" className="sf-btn sf-btn-sm" onClick={() => setConflict(prev => prev ?? { message: '文档已被其他地方修改' })}>处理冲突</button>}
        <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={editStatus === 'saving' || editStatus === 'conflict'} onClick={() => void manualSave()}>保存</button>
        <button type="button" className="sf-btn sf-btn-sm" disabled={editStatus === 'saving'} onClick={() => cancelAction()}>取消</button>
      </div>
      <textarea className="n1k-editor" aria-label="编辑正文" autoFocus disabled={editStatus === 'saving'}
        readOnly={editStatus === 'conflict'} value={text} onChange={e => changeText(e.target.value)}
        onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); void doSave(); } }} />
    </> : view === 'prov' ? <div className="n1k-scroll n1k-prov" role="region" aria-label="两跳出处">
      <div className="n1k-prov-head">
        <strong>{prov?.title || '两跳出处'}</strong>
        <button type="button" className="sf-btn sf-btn-sm" onClick={() => setView('read')}>返回阅读</button>
      </div>
      {prov?.loading ? <p className="n1k-prov-state"><SfLoading variant="inline" label="正在读取出处…" /></p>
        : prov?.error ? <p className="n1k-prov-state" role="alert">{prov.error} <button type="button" className="sf-btn sf-btn-sm" onClick={() => void openProvenance()}>重试</button></p>
        : prov?.items && prov.items.length > 0 ? <ul className="n1k-prov-list">
          {prov.items.map((entry, index) => <li className="n1k-prov-item" key={`${entry.rel}:${index}`}>
            <div className="n1k-prov-meta">
              <span className="n1k-prov-rel">{entry.relLabel || entry.rel || '相关记录'}</span>
              {entry.title && <strong className="n1k-prov-itemtitle">{entry.title}</strong>}
            </div>
            {entry.excerpt && <p className="n1k-prov-excerpt">{entry.excerpt}</p>}
          </li>)}
        </ul>
        : provBodyLines.length > 0 ? <div className="n1k-prov-lines">
          {provBodyLines.map((line, index) => <p className="n1k-prov-line" key={index}>{line}</p>)}
        </div>
        : <p className="n1k-prov-state">没有留存来源记录。</p>}
    </div>
    : view === 'source' ? <div className="n1k-scroll"><pre className="n1k-sourceview">{initialLine
      ? sourceTextOf(item).split('\n').map((line, i) => <span key={i}>{i === initialLine - 1 ? <mark title={`第 ${initialLine} 行`}>{line}</mark> : line}{i < sourceTextOf(item).split('\n').length - 1 ? '\n' : ''}</span>)
      : sourceTextOf(item)}</pre></div>
      : <div className="n1k-scroll" inert={!!action}>
        <div className="n1k-prose">
          <h2>{item.title}</h2>
          <div className="n1k-line n1k-tags">
            <span>{[item.category, item.versionLabel].filter(Boolean).join(' · ')}</span>
            {item.tags.map((tag, i) => <span key={i}>{tag}</span>)}
            {item.updatedAt && <time dateTime={item.updatedAt}>{item.updatedAt.slice(0, 10)}</time>}
          </div>
          <div data-sf-cap="library.m13.markdown-reader" ref={content} className="n1k-body" onMouseUp={capture} onKeyUp={capture}><Body item={item} onLink={onLink} /></div>
          {item.relatedIds.length > 0 && <details className="related-fold"><summary>关联条目　{item.relatedIds.length}</summary><nav aria-label="关联条目" className="n1k-related">
            {item.relatedIds.map((id, i) => <button type="button" key={id} onClick={() => onLink(id)}><Icon name="link" />另见 {item.relatedTitles[i] || id}</button>)}
          </nav></details>}
          {item.provenanceText && !(item.sourceFilePath && item.provenanceText.endsWith(item.sourceFilePath)) && <p className="n1k-history">{item.provenanceText}</p>}
          {chain && <div className="n1k-chain" aria-label="记忆链">
            <span>引用 {chain.accessCount ?? 0} 次</span>
            <span>成功 {chain.utility?.successes ?? 0}</span>
            <span>失败 {chain.utility?.failures ?? 0}</span>
            <span>使用 {chain.utility?.uses ?? 0}</span>
            {chain.utility?.failureStreak ? <span>连续失败 {chain.utility.failureStreak}</span> : null}
            {chain.supersedesEntryId && <button type="button" className="sf-btn sf-btn-sm" onClick={() => onLink(`mem:${chain.supersedesEntryId}`)}>查看被取代的记忆</button>}
          </div>}
        </div>
      </div>}
    <footer className="n1k-foot">
      {error && <span role="alert" className="n1k-danger">{error}</span>}
      {auxNote && <span role="status">{auxNote}</span>}
      {action && action !== 'edit' ? <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        {action === 'excerpt' && <label>摘录内容<textarea autoFocus value={text} disabled={saving} onChange={e => setText(e.target.value)} /></label>}
        {action === 'trash' && <p data-sf-cap="library.m24.discard-confirm">将《{item.title}》移入回收站？之后可以恢复。</p>}
        <div className="n1k-line">
          {action === 'excerpt' && <span>核对后才会生效</span>}<span className="n1k-grow" />
          <button type="button" className="sf-btn" disabled={saving} onClick={() => start()}>取消</button>
          <button type="submit" className={action === 'trash' ? 'sf-btn sf-btn-danger' : 'sf-btn sf-btn-primary'}
            disabled={saving || (action !== 'trash' && !text.trim())}>{saving ? <SfLoading variant="compact" label="提交中…" /> : verb[action]}</button>
        </div>
      </form> : action === 'edit' ? null : <>
        {isDoc && <div className="n1k-line">
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => start('excerpt')}><Icon name="memory" />摘录为记忆</button>
          <span className="n1k-grow n1k-cut">{quote ? `已选：${quote}` : ''}</span>
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => start('trash')}><Icon name="trash" />移入回收站</button>
        </div>}
        {item.id.startsWith('proposal:') && <div className="n1k-line">
          <button type="button" className="sf-btn sf-btn-sm" disabled={!!action || !!auxBusy} onClick={() => void review('approve')}>核对通过</button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={!!action || !!auxBusy} onClick={() => void review('reject')}>驳回</button>
        </div>}
        {(item.sourceFilePath || source) && <div className="n1k-line n1k-source">
          <span className="n1k-grow n1k-cut" title={item.sourceFilePath ?? undefined}>{item.sourceFilePath && <Icon name="link" />} {item.sourceFilePath || item.sourceSessionTitle}</span>
          {source && <button type="button" className="sf-btn sf-btn-sm" title={item.sourceSessionTitle ?? undefined}
            onClick={() => openSession(source)}><Icon name="session" />来源会话 <Icon name="arrow" /></button>}
        </div>}
      </>}
    </footer>
    {conflict && <ConflictDialog open
      message={conflict.message}
      localText={text}
      latestText={conflict.latest?.bodyMarkdown ?? null}
      latestVersion={conflict.latest?.version}
      latestLoading={conflict.latestLoading}
      latestError={conflict.latestError}
      actionError={conflict.actionError}
      onReload={() => void reloadLatest()}
      onSaveAsNew={() => void saveAsNew()}
      onLater={() => setConflict(prev => prev ? { ...prev, actionError: '已暂停自动保存。可再次点「处理冲突」继续。' } : prev)}
    />}
    {leavePrompt && <LeavePromptDialog open
      kind={leavePrompt.kind}
      message={leavePrompt.message}
      busy={leaveBusy}
      onCancel={() => answerLeave(false)}
      onDiscardAndLeave={() => { clearTimer(); setStatus('clean'); answerLeave(true); }}
      onRetrySaveAndLeave={() => { void (async () => { setLeaveBusy(true); const ok = await doSave(); setLeaveBusy(false); if (ok) answerLeave(true); else if (editStatusRef.current === 'conflict') answerLeave(false); })(); }}
    />}
  </article>;
}
