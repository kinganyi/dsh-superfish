/**
 * M30 记忆关联与合并：MemoryRelationButton 触发「记忆关联与合并」SfDialog。
 *
 *  - 建立记忆关联：POST {apiBase}/n1/knowledge/w3/study/memory-links
 *      body { fromEntryId: props.memoryId, toEntryId, rel }
 *  - 合并 / 替代旧记忆（保留历史）：POST {apiBase}/n1/knowledge/w3/study/revision-proposal
 *      body { targetKind: 'memory', targetId: props.memoryId, supersedesEntryId, title, body, kind: 'lesson', scopeId }
 *
 * 所有用户可读文字 ≥15px（SfDialog portal 在 body 下，样式自包含）。
 */
import { useState, type CSSProperties, type ReactElement } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';

const DEFAULT_API_BASE = '/superfish/api';

export interface MemoryRelationButtonProps {
  memoryId: string;
  scopeId?: string;
  apiBase?: string;
  onChanged?: () => void;
}

type ApiBody = {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string } | null;
};

const labelStyle: CSSProperties = { display: 'grid', gap: 4, fontSize: 15, fontWeight: 600, color: '#1B2A24' };
const hintStyle: CSSProperties = { fontSize: 15, fontWeight: 400, color: '#55676B' };
const inputStyle: CSSProperties = {
  fontSize: 15,
  padding: '6px 8px',
  border: '1px solid #B8CEC5',
  borderRadius: 6,
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: 'inherit',
  color: '#14261F',
  background: '#FFFFFF',
};
const textareaStyle: CSSProperties = { ...inputStyle, lineHeight: 1.55, resize: 'vertical' };
const primaryBtn: CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  padding: '7px 16px',
  borderRadius: 6,
  background: '#0F7350',
  color: '#FFFFFF',
  border: '1px solid #0F7350',
  cursor: 'pointer',
};
const secondaryBtn: CSSProperties = {
  fontSize: 15,
  fontWeight: 500,
  padding: '7px 14px',
  borderRadius: 6,
  background: '#F2F7F5',
  color: '#14261F',
  border: '1px solid #B8CEC5',
  cursor: 'pointer',
};
const alertStyle: CSSProperties = { fontSize: 15, color: '#a32d24' };
const okStyle: CSSProperties = { fontSize: 15, color: '#0F7350' };

const REL_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'related', label: 'related（关联）' },
  { value: 'derived_from', label: 'derived_from（派生自）' },
  { value: 'contradicts', label: 'contradicts（冲突）' },
  { value: 'part_of', label: 'part_of（属于）' },
  { value: 'same_scope', label: 'same_scope（同作用域）' },
  { value: 'semantic', label: 'semantic（语义相关）' },
];

function normalizeBase(apiBase: string | undefined): string {
  const raw = apiBase && apiBase.trim() ? apiBase.trim() : DEFAULT_API_BASE;
  return raw.replace(/\/+$/, '');
}

async function readJson(response: Response): Promise<ApiBody | null> {
  try {
    return (await response.json()) as ApiBody;
  } catch {
    return null;
  }
}

function readError(response: Response, body: ApiBody | null): string {
  const message = body?.error?.message;
  const code = body?.error?.code;
  if (message) return code && !message.includes(code) ? `${message}（${code}）` : message;
  return `操作失败（HTTP ${response.status}）`;
}

function pickProposalId(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const record = data as Record<string, unknown>;
  for (const key of ['proposalId', 'proposal_id', 'id', 'itemId', 'entryId']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  for (const key of ['proposal', 'item', 'result']) {
    const nested = record[key];
    if (nested && typeof nested === 'object') {
      const found = pickProposalId(nested);
      if (found) return found;
    }
  }
  return '';
}

function pickLinkId(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  const record = data as Record<string, unknown>;
  for (const key of ['linkId', 'link_id', 'id']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

export function MemoryRelationButton(props: MemoryRelationButtonProps): ReactElement {
  const apiBase = normalizeBase(props.apiBase);
  const [open, setOpen] = useState(false);

  const [toEntryId, setToEntryId] = useState('');
  const [rel, setRel] = useState('related');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState('');
  const [linkNotice, setLinkNotice] = useState('');

  const [supersedesEntryId, setSupersedesEntryId] = useState('');
  const [mergeTitle, setMergeTitle] = useState('');
  const [mergeBody, setMergeBody] = useState('');
  const [mergeScopeId, setMergeScopeId] = useState(props.scopeId ?? '');
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState('');
  const [mergeNotice, setMergeNotice] = useState('');

  const openDialog = (): void => {
    setToEntryId('');
    setRel('related');
    setLinkError('');
    setLinkNotice('');
    setSupersedesEntryId('');
    setMergeTitle('');
    setMergeBody('');
    setMergeScopeId(props.scopeId ?? '');
    setMergeError('');
    setMergeNotice('');
    setOpen(true);
  };

  const submitLink = async (): Promise<void> => {
    if (linkBusy) return;
    setLinkError('');
    setLinkNotice('');
    if (!toEntryId.trim()) {
      setLinkError('请填写目标记忆 ID toEntryId');
      return;
    }
    setLinkBusy(true);
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/memory-links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromEntryId: props.memoryId, toEntryId: toEntryId.trim(), rel }),
      });
      const body = await readJson(response);
      if (!response.ok || body?.ok !== true) {
        setLinkError(readError(response, body));
        return;
      }
      const linkId = pickLinkId(body.data);
      setLinkNotice(`关联已建立${linkId ? `（编号：${linkId}）` : ''}：${props.memoryId} → ${toEntryId.trim()}（${rel}）`);
      props.onChanged?.();
    } catch (err) {
      setLinkError(err instanceof Error && err.message ? err.message : '建立关联失败，请稍后重试');
    } finally {
      setLinkBusy(false);
    }
  };

  const submitMerge = async (): Promise<void> => {
    if (mergeBusy) return;
    setMergeError('');
    setMergeNotice('');
    if (!supersedesEntryId.trim()) {
      setMergeError('请填写旧记忆 ID supersedesEntryId');
      return;
    }
    if (!mergeTitle.trim()) {
      setMergeError('请填写合并后标题');
      return;
    }
    setMergeBusy(true);
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/revision-proposal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind: 'memory',
          targetId: props.memoryId,
          supersedesEntryId: supersedesEntryId.trim(),
          title: mergeTitle.trim(),
          body: mergeBody,
          kind: 'lesson',
          scopeId: mergeScopeId.trim(),
        }),
      });
      const body = await readJson(response);
      if (!response.ok || body?.ok !== true) {
        setMergeError(readError(response, body));
        return;
      }
      const proposalId = pickProposalId(body.data);
      setMergeNotice(`合并提案已提交待拍板（编号 ${proposalId || '—'}），未直接删除任何记忆`);
      props.onChanged?.();
    } catch (err) {
      setMergeError(err instanceof Error && err.message ? err.message : '提交合并提案失败，请稍后重试');
    } finally {
      setMergeBusy(false);
    }
  };

  return (
    <>
      <button type="button" data-sf-cap="library.m30.memory-relations" style={{ fontSize: 15 }} onClick={openDialog}>
        关联与合并
      </button>
      <SfDialog
        open={open}
        title="记忆关联与合并"
        width={760}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setOpen(false)}
        footer={
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={secondaryBtn} onClick={() => setOpen(false)}>
              关闭
            </button>
          </div>
        }
      >
        <div style={{ display: 'grid', gap: 14, fontSize: 15, lineHeight: 1.6, color: '#1B2A24' }}>
          <section aria-label="建立记忆关联" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>建立记忆关联</h3>
            <p style={{ margin: 0, fontSize: 15, color: '#55676B' }}>
              把当前记忆（{props.memoryId}）连到另一条记忆上，关系类型与后端合法值一致。
            </p>
            <label style={labelStyle}>
              目标记忆 ID toEntryId
              <input
                aria-label="toEntryId"
                value={toEntryId}
                placeholder="要关联到的记忆 ID"
                disabled={linkBusy}
                onChange={(event) => setToEntryId(event.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              关系类型
              <select
                aria-label="关系类型"
                value={rel}
                disabled={linkBusy}
                onChange={(event) => setRel(event.target.value)}
                style={inputStyle}
              >
                {REL_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
            <div>
              <button type="button" style={primaryBtn} disabled={linkBusy} onClick={() => void submitLink()}>
                建立关联
              </button>
            </div>
            {linkNotice && (
              <div role="status" style={okStyle}>
                {linkNotice}
              </div>
            )}
            {linkError && (
              <div role="alert" style={alertStyle}>
                {linkError}
              </div>
            )}
          </section>

          <hr style={{ border: 0, borderTop: '1px solid #C9D9D4', margin: 0 }} />

          <section aria-label="合并或替代旧记忆" style={{ display: 'grid', gap: 8 }}>
            <h3 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>合并 / 替代旧记忆（保留历史）</h3>
            <p style={{ margin: 0, fontSize: 15, color: '#8A3B16' }}>
              提交合并提案，人工拍板后旧记忆才标记被替代，原历史保留可追溯
            </p>
            <label style={labelStyle}>
              旧记忆 ID supersedesEntryId
              <input
                aria-label="supersedesEntryId"
                value={supersedesEntryId}
                placeholder="被替代的旧记忆 ID"
                disabled={mergeBusy}
                onChange={(event) => setSupersedesEntryId(event.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              合并后标题
              <input
                aria-label="合并后标题"
                value={mergeTitle}
                disabled={mergeBusy}
                onChange={(event) => setMergeTitle(event.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={labelStyle}>
              合并后正文
              <textarea
                aria-label="合并后正文"
                value={mergeBody}
                rows={5}
                disabled={mergeBusy}
                onChange={(event) => setMergeBody(event.target.value)}
                style={textareaStyle}
              />
            </label>
            <label style={labelStyle}>
              作用域 scopeId
              <input
                aria-label="合并 scopeId"
                value={mergeScopeId}
                placeholder="默认取当前记忆的 scopeId"
                disabled={mergeBusy}
                onChange={(event) => setMergeScopeId(event.target.value)}
                style={inputStyle}
              />
            </label>
            <div>
              <button type="button" style={primaryBtn} disabled={mergeBusy} onClick={() => void submitMerge()}>
                提交合并提案
              </button>
            </div>
            {mergeNotice && (
              <div role="status" style={okStyle}>
                {mergeNotice}
              </div>
            )}
            {mergeError && (
              <div role="alert" style={alertStyle}>
                {mergeError}
              </div>
            )}
          </section>
        </div>
      </SfDialog>
    </>
  );
}
