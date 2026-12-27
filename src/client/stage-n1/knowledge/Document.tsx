import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { N1ReaderItem, StageN1KnowledgePageProps } from '../../../shared/stage-n1-contracts.ts';
import { Icon } from './ui.tsx';

type Props = StageN1KnowledgePageProps & {
  item: N1ReaderItem;
  onLocate: () => void;
  onLink: (id: string) => void;
  onChange: (message: string, updated?: N1ReaderItem, removed?: boolean) => void;
  onLock: (lock: boolean) => void;
  onRefresh?: () => void;
};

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

export function Document({ client, item, openSession, onLocate, onLink, onChange, onLock, onRefresh }: Props) {
  const [action, setAction] = useState<Action>();
  const [text, setText] = useState('');
  const [quote, setQuote] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [auxBusy, setAuxBusy] = useState('');
  const [auxNote, setAuxNote] = useState('');
  const content = useRef<HTMLDivElement>(null);
  const isDoc = item.side === 'knowledge';
  // The reader body is redacted for display; the owner-only edit draft is the lossless text.
  const editDraft = (item as N1ReaderItem & { editBodyMarkdown?: string }).editBodyMarkdown;
  useEffect(() => () => { onLock(false); }, [onLock]);
  const capture = () => {
    const selection = window.getSelection();
    setQuote(selection && content.current?.contains(selection.anchorNode) && content.current.contains(selection.focusNode)
      ? selection.toString().trim() : '');
  };
  const start = (next?: Action) => {
    setError(''); setAction(next); onLock(!!next);
    setText(next === 'edit' ? (editDraft ?? item.bodyMarkdown) : next === 'excerpt' ? quote || stripFrontmatter(item.bodyMarkdown).trim().split(/\n\s*\n/).find(p => !p.startsWith('#')) || stripFrontmatter(item.bodyMarkdown).trim() : '');
  };
  const submit = async () => {
    if (saving || !action) return;
    setSaving(true); setError('');
    try {
      if (action === 'edit') {
        if (item.version === undefined && !item.sha256) {
          setError('缺少原文版本信息，请重新打开文档后再编辑。'); setSaving(false); return;
        }
        const updated = await client.updateReaderDocument(item.id, text, {
          ...(item.version !== undefined ? { version: item.version } : {}),
          ...(item.sha256 ? { sha256: item.sha256 } : {}),
        });
        onChange('原文已保存。', updated);
      } else if (action === 'excerpt') {
        const result = await client.excerptToMemory({ sourceId: item.id, text: text.trim() });
        if (!result.memoryId) throw new Error('Missing receipt');
        onChange('已提交记忆准入，待核对后生效。');
      } else {
        await client.trashReaderItem(item.id);
        onChange('已移入回收站，可从回收站恢复。', undefined, true);
      }
      setQuote(''); start();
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
  return <article className="n1k-document" aria-label={item.title}>
    <div className="n1k-line n1k-tools">
      <button type="button" disabled={!!action} onClick={onLocate}><Icon name="locate" />定位图谱</button>
      <span className="n1k-grow" />
      <button type="button" disabled={!!action} onClick={() => {
        try { setError(''); download(item); } catch { setError('导出失败，请重试。'); }
      }}><Icon name="download" />导出</button>
      {item.aiVisible !== undefined && <button type="button" aria-pressed={item.aiVisible}
        disabled={!!action || !!auxBusy} onClick={() => void toggleAi()}>对伙伴开放</button>}
      {item.canEdit && <button type="button" className="n1k-primary" disabled={!!action} onClick={() => start('edit')}><Icon name="edit" />编辑</button>}
    </div>
    {action === 'edit' ? <textarea className="n1k-editor" aria-label="编辑正文" autoFocus disabled={saving} value={text} onChange={e => setText(e.target.value)} /> :
      <div className="n1k-scroll" inert={!!action}>
        <div className="n1k-prose">
          <h2>{item.title}</h2>
          <div className="n1k-line n1k-tags">
            <span>{[item.category, item.versionLabel].filter(Boolean).join(' · ')}</span>
            {item.tags.map((tag, i) => <span key={i}>{tag}</span>)}
            {item.updatedAt && <time dateTime={item.updatedAt}>{item.updatedAt.slice(0, 10)}</time>}
          </div>
          <div ref={content} className="n1k-body" onMouseUp={capture} onKeyUp={capture}><Body item={item} onLink={onLink} /></div>
          {item.relatedIds.length > 0 && <nav aria-label="关联条目" className="n1k-related">
            {item.relatedIds.map((id, i) => <button type="button" key={id} onClick={() => onLink(id)}><Icon name="link" />另见 {item.relatedTitles[i] || id}</button>)}
          </nav>}
          {item.provenanceText && <p className="n1k-history">{item.provenanceText}</p>}
        </div>
      </div>}
    <footer className="n1k-foot">
      {error && <span role="alert" className="n1k-danger">{error}</span>}
      {auxNote && <span role="status">{auxNote}</span>}
      {action ? <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        {action === 'excerpt' && <label>摘录内容<textarea autoFocus value={text} disabled={saving} onChange={e => setText(e.target.value)} /></label>}
        {action === 'trash' && <p>将《{item.title}》移入回收站？之后可以恢复。</p>}
        <div className="n1k-line">
          {action === 'excerpt' && <span>核对后才会生效</span>}<span className="n1k-grow" />
          <button type="button" disabled={saving} onClick={() => start()}>取消</button>
          <button type="submit" className={action === 'trash' ? 'n1k-danger' : 'n1k-primary'}
            disabled={saving || (action !== 'trash' && !text.trim())}>{saving ? '提交中…' : verb[action]}</button>
        </div>
      </form> : <>
        {isDoc && <div className="n1k-line">
          <button type="button" className="n1k-action" onClick={() => start('excerpt')}><Icon name="memory" />摘录为记忆</button>
          <span className="n1k-grow n1k-cut">{quote ? `已选：${quote}` : ''}</span>
          <button type="button" onClick={() => start('trash')}><Icon name="trash" />移入回收站</button>
        </div>}
        {item.id.startsWith('proposal:') && <div className="n1k-line">
          <button type="button" disabled={!!action || !!auxBusy} onClick={() => void review('approve')}>核对通过</button>
          <button type="button" disabled={!!action || !!auxBusy} onClick={() => void review('reject')}>驳回</button>
        </div>}
        {(item.sourceFilePath || source) && <div className="n1k-line n1k-source">
          <span className="n1k-grow n1k-cut" title={item.sourceFilePath ?? undefined}>{item.sourceFilePath || item.sourceSessionTitle}</span>
          {source && <button type="button" className="n1k-action" title={item.sourceSessionTitle ?? undefined}
            onClick={() => openSession(source)}><Icon name="session" />来源会话 <Icon name="arrow" /></button>}
        </div>}
      </>}
    </footer>
  </article>;
}
