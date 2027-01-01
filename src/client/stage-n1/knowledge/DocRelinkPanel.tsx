/**
 * W4 断链就地修复 Relink（M21）。
 * 只新建文件；由 PM 在 Document.tsx 挂载。
 * SfDialog 经 portal 挂在 body 下（不在 .n1k-root 内），字号与布局必须自包含。
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactElement } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { invalidateTags } from '../../cache.ts';

export interface DocRelinkPanelProps {
  docId?: string;
  sourceRelPath?: string;
  bodyMarkdown?: string;
  currentSha256?: string;
  apiBase?: string;
  onRepaired?: () => void;
}

interface BrokenLinkItem {
  docId?: string;
  docTitle?: string;
  docRelPath?: string;
  lineNo?: number;
  targetRaw?: string;
  oldTarget?: string;
  target?: string;
  resolution?: string;
  candidates?: readonly string[];
  [key: string]: unknown;
}

interface ApiEnvelope {
  ok?: boolean;
  data?: any;
  error?: { code?: string; message?: string };
}

async function readResponseBody(response: Response): Promise<ApiEnvelope | null> {
  try {
    const maybeJson = response as Response & { json?: () => Promise<unknown> };
    if (typeof maybeJson.json === 'function') return (await maybeJson.json()) as ApiEnvelope;
  } catch { /* fall through to text() */ }
  try {
    if (typeof response.text === 'function') {
      const raw = await response.text();
      return raw ? (JSON.parse(raw) as ApiEnvelope) : null;
    }
  } catch { /* unreadable body */ }
  return null;
}

function errorText(body: ApiEnvelope | null, status: number): string {
  const message = body?.error?.message;
  return typeof message === 'string' && message.trim() ? message : `请求失败（HTTP ${status}）`;
}

function brokenTargetOf(item: BrokenLinkItem): string {
  const value = item.targetRaw ?? item.oldTarget ?? item.target;
  return typeof value === 'string' ? value : '';
}

function parseBrokenList(data: unknown): BrokenLinkItem[] {
  let raw: unknown = data;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (Array.isArray(record.items)) raw = record.items;
    else if (Array.isArray(record.brokenLinks)) raw = record.brokenLinks;
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is BrokenLinkItem => !!item && typeof item === 'object');
}

const FIELD: CSSProperties = {
  fontSize: 15, lineHeight: '22px', padding: '6px 12px', borderRadius: 8, outline: 'none',
  background: 'var(--sf-surface)', color: 'var(--sf-ink, var(--dsw-alias-label-primary))', minWidth: 0, width: '100%', boxSizing: 'border-box',
};
const BLOCK: CSSProperties = { display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' };
const LIST_BTN: CSSProperties = {
  fontSize: 15, width: '100%', justifyContent: 'flex-start', textAlign: 'left', whiteSpace: 'normal',
};

export function DocRelinkPanel(props: DocRelinkPanelProps): ReactElement {
  const apiBase = (props.apiBase ?? '/superfish/api').replace(/\/+$/, '');
  const docId = props.docId;

  const [open, setOpen] = useState(false);
  const [brokenItems, setBrokenItems] = useState<BrokenLinkItem[]>([]);
  const [brokenLoading, setBrokenLoading] = useState(false);
  const [brokenError, setBrokenError] = useState('');
  const [otherDocsBrokenCount, setOtherDocsBrokenCount] = useState(0);
  const [baseShaOverride, setBaseShaOverride] = useState('');

  const [oldTarget, setOldTarget] = useState('');
  const [newTarget, setNewTarget] = useState('');
  const [baseRelPath, setBaseRelPath] = useState('');
  const [busy, setBusy] = useState<'' | 'relink' | 'write-target'>('');
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const loadBrokenLinks = useCallback(async (): Promise<void> => {
    if (!docId) return;
    setBrokenLoading(true);
    setBrokenError('');
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/broken-links`);
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const allItems = parseBrokenList(body?.data);
      setOtherDocsBrokenCount(allItems.filter((it) => String(it.docId ?? '') !== String(docId ?? '')).length);
      setBrokenItems(allItems.filter((it) => String(it.docId ?? '') === String(docId ?? '')));
    } catch (err) {
      setBrokenItems([]);
      setBrokenError(`${err instanceof Error && err.message ? err.message : '断链列表读取失败'}（可手动输入 oldTarget）`);
    } finally {
      setBrokenLoading(false);
    }
  }, [apiBase, docId]);

  useEffect(() => {
    if (!open) return;
    setError('');
    setSuccess('');
    if (!baseRelPath && props.sourceRelPath) {
      const norm = props.sourceRelPath.replace(/\\/g, '/');
      const cut = norm.lastIndexOf('/');
      if (cut > 0) setBaseRelPath(norm.slice(0, cut));
    }
    if (docId) void loadBrokenLinks();
  }, [open, docId, loadBrokenLinks, props.sourceRelPath, baseRelPath]);

  const reloadLatestBase = async (): Promise<void> => {
    if (!docId) return;
    setError('');
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/versions?${new URLSearchParams({ docId }).toString()}`);
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const sha = (body?.data as { currentSha256?: unknown } | undefined)?.currentSha256;
      if (typeof sha === 'string' && sha) setBaseShaOverride(sha);
      else throw new Error('后端未返回最新基线指纹');
      setSuccess('已读取最新基线指纹，请确认后重试修改。');
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : '读取最新基线失败');
    }
  };

  const handleRelink = async (): Promise<void> => {
    if (!docId) {
      setError('未指定当前文档，请先打开具体文档再修复。');
      return;
    }
    if (!oldTarget.trim() || !newTarget.trim()) {
      setError('请填写原链接目标与新链接目标。');
      return;
    }
    if (oldTarget.trim() === newTarget.trim()) {
      setError('新旧链接目标相同，无需替换，未执行修改。');
      return;
    }
    if (busy) return;
    setBusy('relink');
    setError('');
    setSuccess('');
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/relink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId,
          oldTarget: oldTarget.trim(),
          newTarget: newTarget.trim(),
          ...(baseShaOverride || props.currentSha256 ? { baseSha256: baseShaOverride || props.currentSha256 } : {}),
          action: 'relink',
        }),
      });
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const data = (body?.data ?? {}) as { replacedCount?: number; newVersion?: number; versionCreated?: boolean };
      invalidateTags(['knowledge:vault', 'knowledge:item:' + docId, 'knowledge:item:doc:' + docId, 'knowledge:broken-links', 'knowledge:graph']);
      setSuccess(
        data.versionCreated === false
          ? `已处理 ${data.replacedCount ?? 0} 处链接，内容未变化未新增版本（当前 v${data.newVersion}）`
          : `已替换 ${data.replacedCount} 处链接指向，生成新版本 v${data.newVersion}`,
      );
      props.onRepaired?.();
      void loadBrokenLinks();
    } catch (err) {
      setBaseShaOverride('');
      setError(err instanceof Error && err.message ? err.message : '修改链接指向失败');
    } finally {
      setBusy('');
    }
  };

  const handleWriteTarget = async (): Promise<void> => {
    if (!oldTarget.trim() && !newTarget.trim()) {
      setError('请填写要补写的原链接目标（新标题可不填，默认同原名）。');
      return;
    }
    if (busy) return;
    setBusy('write-target');
    setError('');
    setSuccess('');
    try {
      const trimmedDir = baseRelPath.trim();
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/relink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          docId: docId ?? '',
          oldTarget: oldTarget.trim(),
          newTarget: newTarget.trim(),
          action: 'write-target',
          ...(baseShaOverride || props.currentSha256 ? { baseSha256: baseShaOverride || props.currentSha256 } : {}),
          ...(trimmedDir ? { targetDir: trimmedDir } : {}),
        }),
      });
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const data = (body?.data ?? {}) as { relPath?: string; created?: boolean; reusedExisting?: boolean; sourceRelinkedCount?: number };
      invalidateTags(['knowledge:vault', 'knowledge:item:' + String(docId ?? ''), 'knowledge:item:doc:' + String(docId ?? ''), 'knowledge:broken-links', 'knowledge:tree', 'knowledge:graph']);
      setSuccess(
        data.reusedExisting
          ? `已复用已有目标文档：${data.relPath}${data.sourceRelinkedCount ? `，已同步更新当前文档 ${data.sourceRelinkedCount} 处链接` : ''}`
          : (data.sourceRelinkedCount && data.sourceRelinkedCount > 0
            ? `已创建同名文档：${data.relPath}（已同步更新当前文档 ${data.sourceRelinkedCount} 处链接）`
            : `已创建同名文档：${data.relPath}${oldTarget.trim() !== newTarget.trim() && oldTarget.trim() ? '（源链接未变更）' : ''}`),
      );
      props.onRepaired?.();
      void loadBrokenLinks();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '补写同名文档失败');
    } finally {
      setBusy('');
    }
  };

  return (
    <>
      <button type="button" data-sf-cap="library.m21.relink" className="sf-btn" style={{ fontSize: 15 }} onClick={() => setOpen(true)}>
        断链修复
      </button>
      <SfDialog layoutKind="review"
        open={open}
        title="断链就地修复（Relink）"
        width={760}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setOpen(false)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={{ marginRight: 'auto', fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>修改链接会生成新版本，历史版本保留。</span>
            <button type="button" className="sf-btn" disabled={busy !== ''} onClick={() => setOpen(false)}>取消</button>
            <button type="button" className="sf-btn" disabled={busy !== ''} onClick={() => void handleWriteTarget()}>
              {busy === 'write-target' ? <SfLoading variant="compact" label="写入中…" /> : '补写同名文档'}
            </button>
            <button type="button" className="sf-btn sf-btn-primary" disabled={busy !== ''} onClick={() => void handleRelink()}>
              {busy === 'relink' ? <SfLoading variant="compact" label="修改中…" /> : '修改链接指向'}
            </button>
          </>
        }
      >
        <div style={BLOCK}>
          {!docId && <p style={{ margin: 0, fontSize: 15, color: 'var(--sf-warn, #8a4b08)' }}>未打开具体文档：可先补写同名文档；若要修改已有链接指向，请先打开对应文档。</p>}
          {docId && (
            <section aria-label="断链列表" style={{ display: 'grid', gap: 8 }}>
              <strong style={{ fontSize: 16, fontWeight: 600 }}>当前断链</strong>
              {brokenLoading && <p style={{ margin: 0, fontSize: 15 }}><SfLoading variant="inline" label="正在读取断链列表…" /></p>}
              {brokenError && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{brokenError}</div>}
              {!brokenLoading && !brokenError && brokenItems.length === 0 && <p style={{ margin: 0, fontSize: 15 }}>没有读到断链，可手动输入 oldTarget。</p>}
              {brokenItems.length > 0 && (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 8, maxHeight: 180, overflow: 'auto' }}>
                  {brokenItems.map((item, index) => {
                    const target = brokenTargetOf(item);
                    const title = typeof item.docTitle === 'string' ? item.docTitle : (typeof item.docId === 'string' ? item.docId : '未知文档');
                    const line = typeof item.lineNo === 'number' ? `第 ${item.lineNo} 行 · ` : '';
                    return (
                      <li key={`${String(item.docId ?? '')}-${index}`}>
                        <button
                          type="button"
                          className="sf-btn"
                          style={LIST_BTN}
                          onClick={() => { setOldTarget(target); setError(''); setSuccess(''); }}
                        >
                          {title} · {line}→ {target}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {otherDocsBrokenCount > 0 && <p style={{ margin: 0, fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>其它文档另有 {otherDocsBrokenCount} 条断链，为避免改错文档未在此列出，请到对应文档中处理。</p>}
            </section>
          )}
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 15 }}>
            <span style={{ fontSize: 15 }}>{docId ? '写入对象：当前打开的这篇文档' : '未打开具体文档：仅可补写新文档'}</span>
            <button type="button" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }} onClick={() => void reloadLatestBase()}>重新读取最新文档基线</button>
          </div>
          <label style={{ fontSize: 15, display: 'grid', gap: 4 }}>
            原链接目标 oldTarget
            <input aria-label="原链接目标 oldTarget" className="sf-input" value={oldTarget} onChange={(event) => setOldTarget(event.target.value)} style={FIELD} />
          </label>
          <label style={{ fontSize: 15, display: 'grid', gap: 4 }}>
            新链接目标 / 同名标题 newTarget
            <input aria-label="新链接目标 / 同名标题 newTarget" className="sf-input" value={newTarget} onChange={(event) => setNewTarget(event.target.value)} style={FIELD} />
          </label>
          <label style={{ fontSize: 15, display: 'grid', gap: 4 }}>
            补写所在目录
            <input aria-label="补写所在目录" className="sf-input" value={baseRelPath} onChange={(event) => setBaseRelPath(event.target.value)} style={FIELD} />
          </label>
          {success && <div role="status" style={{ fontSize: 15 }}>{success}</div>}
          {error && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{error}</div>}
        </div>
      </SfDialog>
    </>
  );
}
