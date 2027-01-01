import { useState } from 'react';
import type { KnowledgeApiClient, N1ReaderItem } from '../../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../../components/SfLoading.tsx';

type Props = {
  client: KnowledgeApiClient;
  kind: 'doc' | 'memory';
  onCancel: () => void;
  onDone: (item: N1ReaderItem, message: string) => void;
};

const textOf = (err: unknown, fallback: string) => err instanceof Error && err.message ? err.message : fallback;

export function VaultCreate({ client, kind, onCancel, onDone }: Props) {
  const [title, setTitle] = useState('');
  const [relPath, setRelPath] = useState('');
  const [body, setBody] = useState('');
  const [scopeKind, setScopeKind] = useState('');
  const [tags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (busy || !title.trim()) return;
    setBusy(true); setError('');
    try {
      if (kind === 'doc') {
        if (!relPath.trim()) { setError('请填写相对路径，如 资料/新文档.md。'); setBusy(false); return; }
        const item = await client.createKnowledgeDoc({ title: title.trim(), relPath: relPath.trim(), bodyMarkdown: body });
        onDone(item, '已创建文档。');
      } else {
        const tagList = tags.split(/[,，]/).map(s => s.trim()).filter(Boolean);
        const item = await client.createKnowledgeMemory({
          title: title.trim(), body, ...(scopeKind.trim() ? { scopeKind: scopeKind.trim() } : {}),
          ...(tagList.length ? { tags: tagList } : {}),
        });
        onDone(item, item.status && item.status !== 'active' ? '已提交记忆准入，待核对后生效。' : '已创建记忆。');
      }
    } catch (err) { setError(textOf(err, '创建失败，请重试')); }
    finally { setBusy(false); }
  };
  return <form className="n1k-vcreate" onSubmit={e => { e.preventDefault(); void submit(); }}>
    <strong>{kind === 'doc' ? '新建文档' : '新建记忆'}</strong>
    <label>标题<input aria-label="新建标题" className="sf-input" value={title} disabled={busy} onChange={e => setTitle(e.target.value)} /></label>
    {kind === 'doc' ? <>
      <label>相对路径<input aria-label="相对路径" className="sf-input" placeholder="资料/新文档.md" value={relPath} disabled={busy} onChange={e => setRelPath(e.target.value)} /></label>
      <label>正文<textarea aria-label="文档正文" className="sf-textarea" value={body} disabled={busy} onChange={e => setBody(e.target.value)} /></label>
    </> : <>
      <label>正文<textarea aria-label="记忆正文" className="sf-textarea" value={body} disabled={busy} onChange={e => setBody(e.target.value)} /></label>
      <label>作用域（可选）<input aria-label="作用域（可选）" className="sf-input" value={scopeKind} disabled={busy} onChange={e => setScopeKind(e.target.value)} /></label>
      <label>标签（逗号分隔）<input aria-label="标签（逗号分隔）" className="sf-input" value={tags} disabled={busy} onChange={e => setTags(e.target.value)} /></label>
    </>}
    {error && <span role="alert" className="n1k-danger">{error}</span>}
    <div className="n1k-line"><button type="button" className="sf-btn" disabled={busy} onClick={onCancel}>取消</button>
      <span className="n1k-grow" /><button type="submit" className="sf-btn sf-btn-primary" disabled={busy || !title.trim()}>{
        busy ? <SfLoading variant="compact" label="提交中…" /> : kind === 'doc' ? '创建文档' : '创建记忆'}</button></div>
  </form>;
}
