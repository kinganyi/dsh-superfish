/**
 * W4 文档版本列表与恢复（M12）+ 历史版本 diff 对照（M35）。
 * 只新建文件；由 PM 在 Document.tsx 挂载。
 * SfDialog 经 portal 挂在 body 下（不在 .n1k-root 内），字号与布局必须自包含。
 */
import { useCallback, useEffect, useState, type CSSProperties, type ReactElement } from 'react';
import { invalidateTags } from '../../cache.ts';
import { stageN1ReadTags } from '../../cache-tags.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';

export interface DiffRow {
  type: 'same' | 'add' | 'del';
  text: string;
}

const MAX_LCS_CELLS = 250_000;

function splitLines(text: string): string[] {
  return text === '' ? [] : text.split(/\r?\n/);
}

function diffMiddle(oldLines: string[], newLines: string[]): DiffRow[] {
  const n = oldLines.length;
  const m = newLines.length;
  if (n === 0) return newLines.map((text) => ({ type: 'add' as const, text }));
  if (m === 0) return oldLines.map((text) => ({ type: 'del' as const, text }));
  // 极大文本：不做 O(n*m) 的 DP，退化为“先全删再全加”的线性对比，保证不爆内存、不卡死。
  if (n * m > MAX_LCS_CELLS) {
    return [
      ...oldLines.map((text) => ({ type: 'del' as const, text })),
      ...newLines.map((text) => ({ type: 'add' as const, text })),
    ];
  }
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = oldLines[i] === newLines[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows: DiffRow[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      rows.push({ type: 'same', text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rows.push({ type: 'del', text: oldLines[i] });
      i += 1;
    } else {
      rows.push({ type: 'add', text: newLines[j] });
      j += 1;
    }
  }
  while (i < n) rows.push({ type: 'del', text: oldLines[i++] });
  while (j < m) rows.push({ type: 'add', text: newLines[j++] });
  return rows;
}

/** 自写纯 TypeScript 行级 LCS diff；可逆：过滤 del 得 newText，过滤 add 得 oldText。 */
export function computeLineDiff(oldText: string, newText: string): DiffRow[] {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let end = 0;
  while (
    end < oldLines.length - start
    && end < newLines.length - start
    && oldLines[oldLines.length - 1 - end] === newLines[newLines.length - 1 - end]
  ) end += 1;
  const rows: DiffRow[] = [];
  for (let k = 0; k < start; k += 1) rows.push({ type: 'same', text: oldLines[k] });
  rows.push(...diffMiddle(oldLines.slice(start, oldLines.length - end), newLines.slice(start, newLines.length - end)));
  for (let k = oldLines.length - end; k < oldLines.length; k += 1) rows.push({ type: 'same', text: oldLines[k] });
  return rows;
}

interface VersionInfo {
  version: number;
  versionId: string;
  sha256: string;
  bodySha256: string;
  aiVisible: boolean;
  createdAt: string;
}

interface VersionContent {
  version: number;
  content: string;
  aiVisible: boolean;
  sha256: string;
}

interface DiffResult {
  rows: DiffRow[];
  add: number;
  del: number;
  same: number;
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

const FIELD: CSSProperties = {
  fontSize: 15, lineHeight: '22px', padding: '6px 12px', borderRadius: 8, outline: 'none',
  background: 'var(--sf-surface)', color: 'var(--sf-ink, var(--dsw-alias-label-primary))', minWidth: 0,
};
const NOTE: CSSProperties = { margin: 0, fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' };
const BLOCK: CSSProperties = { display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' };
const DIFF_ROW: CSSProperties = {
  display: 'grid', gridTemplateColumns: '64px minmax(0, 1fr)', gap: 8, alignItems: 'baseline',
  padding: '4px 8px', borderRadius: 8, fontSize: 15, lineHeight: '22px', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
  color: 'var(--sf-ink, var(--dsw-alias-label-primary))',
};
const DIFF_ADD_BG = 'var(--dsw-alias-file-diff-added-bg, rgba(22,163,74,0.15))';
const DIFF_DEL_BG = 'var(--dsw-alias-file-diff-deleted-bg, rgba(220,38,38,0.13))';
const FOOT_HINT: CSSProperties = { marginRight: 'auto', fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' };

export interface DocVersionPanelProps {
  docId: string;
  currentVersion?: number;
  currentSha256?: string;
  currentBody?: string;
  apiBase?: string;
  onRestored?: () => void;
}

export function DocVersionPanel(props: DocVersionPanelProps): ReactElement {
  const apiBase = (props.apiBase ?? '/superfish/api').replace(/\/+$/, '');
  const docId = props.docId;

  const [restoreOpen, setRestoreOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [versions, setVersions] = useState<VersionInfo[]>([]);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionsError, setVersionsError] = useState('');

  const [m12Selected, setM12Selected] = useState('');
  const [m12Content, setM12Content] = useState<VersionContent | null>(null);
  const [m12ContentLoading, setM12ContentLoading] = useState(false);
  const [m12ContentError, setM12ContentError] = useState('');
  const [m12Confirm, setM12Confirm] = useState(false);
  const [m12Busy, setM12Busy] = useState(false);
  const [m12Success, setM12Success] = useState('');
  const [m12Error, setM12Error] = useState('');
  const [m12Conflict, setM12Conflict] = useState('');
  const [baseShaOverride, setBaseShaOverride] = useState('');
  const currentShaNow = baseShaOverride || props.currentSha256 || '';
  const selectedInfo = versions.find((v) => String(v.version) === m12Selected);
  const selectedIsCurrent = Boolean(selectedInfo && m12Selected && currentShaNow && String(selectedInfo.sha256 ?? '') === currentShaNow);

  const [diffA, setDiffA] = useState('');
  const [diffB, setDiffB] = useState('current');
  const [diffBusy, setDiffBusy] = useState(false);
  const [diffError, setDiffError] = useState('');
  const [diffResult, setDiffResult] = useState<DiffResult | null>(null);

  const loadVersions = useCallback(async (): Promise<VersionInfo[]> => {
    setVersionsLoading(true);
    setVersionsError('');
    try {
      const url = `${apiBase}/n1/knowledge/w3/study/versions?${new URLSearchParams({ docId }).toString()}`;
      const response = await fetch(url);
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const data = body?.data as { versions?: unknown } | undefined;
      const list = Array.isArray(data?.versions) ? (data.versions as VersionInfo[]) : [];
      const dObj = (data ?? {}) as { currentSha256?: unknown; currentVersion?: unknown };
      const latestSha = typeof dObj.currentSha256 === 'string' ? dObj.currentSha256 : '';
      if (latestSha) setBaseShaOverride(latestSha);
      setVersions(list);
      const fallbackPick = list.find((v) => !latestSha || String(v.sha256 ?? '') !== latestSha) ?? list[0];
      setM12Selected((prev) => (prev && list.some((v) => String(v.version) === prev) ? prev : fallbackPick ? String(fallbackPick.version) : ''));
      setDiffA((prev) => {
        if (prev && list.some((v) => String(v.version) === prev)) return prev;
        if (list.length > 0) return String(list.reduce((min, v) => (v.version < min.version ? v : min)).version);
        return '';
      });
      return list;
    } catch (error) {
      setVersionsError(error instanceof Error && error.message ? error.message : '版本列表加载失败');
      return [];
    } finally {
      setVersionsLoading(false);
    }
  }, [apiBase, docId]);

  useEffect(() => {
    if (restoreOpen || diffOpen) void loadVersions();
  }, [restoreOpen, diffOpen, loadVersions]);

  const readM12Content = async (): Promise<void> => {
    if (!m12Selected) {
      setM12ContentError('请先选择历史版本。');
      return;
    }
    setM12ContentLoading(true);
    setM12ContentError('');
    setM12Success('');
    setM12Error('');
    setM12Conflict('');
    try {
      const url = `${apiBase}/n1/knowledge/w3/study/versions/content?${new URLSearchParams({ docId, version: String(m12Selected) }).toString()}`;
      const response = await fetch(url);
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
      const data = (body?.data ?? {}) as Record<string, unknown>;
      setM12Content({
        version: typeof data.version === 'number' ? data.version : Number(m12Selected),
        content: typeof data.content === 'string' ? data.content : '',
        aiVisible: data.aiVisible !== false,
        sha256: typeof data.sha256 === 'string' ? data.sha256 : '',
      });
      setM12Confirm(false);
    } catch (error) {
      setM12ContentError(error instanceof Error && error.message ? error.message : '历史内容读取失败');
    } finally {
      setM12ContentLoading(false);
    }
  };

  const confirmM12Restore = async (): Promise<void> => {
    if (m12Busy || !m12Selected) return;
    setM12Busy(true);
    setM12Error('');
    setM12Conflict('');
    setM12Success('');
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/versions/restore`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ docId, targetVersion: Number(m12Selected), baseSha256: baseShaOverride || props.currentSha256 || '' }),
      });
      const body = await readResponseBody(response);
      if (!response.ok || body?.ok !== true) {
        if (response.status === 409 || body?.error?.code === 'VAULT_VERSION_CONFLICT') {
          setM12Conflict(errorText(body, response.status));
          setM12Confirm(false);
          return;
        }
        // ORANGE-7：非 409 失败可能已发生先行的可见性收紧（部分副作用），立即失效缓存并重新读取真实 aiVisible，绝不显示陈旧状态
        invalidateTags(['knowledge:vault', 'knowledge:item:' + docId, 'knowledge:item:doc:' + docId]);
        props.onRestored?.();
        void loadVersions();
        throw new Error(errorText(body, response.status));
      }
      const data = (body?.data ?? {}) as { newVersion?: number; versionCreated?: boolean; aiVisible?: boolean };
      const visNote = data.aiVisible === false ? '（已确保 AI 不可见）' : '';
      setM12Success(
        data.versionCreated === false
          ? `目标版本内容与当前一致，未新增版本（当前 v${data.newVersion}）${visNote}`
          : `已恢复生成新版本 v${data.newVersion}${visNote}`,
      );
      setM12Confirm(false);
      if (typeof data.newVersion === 'number') setM12Selected(String(data.newVersion));
      if (typeof invalidateTags === 'function') invalidateTags([...stageN1ReadTags('getReaderItem', { documentId: docId }), ...stageN1ReadTags('getReaderItem', { documentId: 'doc:' + docId })]);
      props.onRestored?.();
      await loadVersions();
    } catch (error) {
      invalidateTags(['knowledge:vault', 'knowledge:item:' + docId, 'knowledge:item:doc:' + docId]);
      setM12Error(error instanceof Error && error.message ? error.message : '恢复失败，请重试');
    } finally {
      setM12Busy(false);
    }
  };

  const runDiff = async (): Promise<void> => {
    if (!diffA) {
      setDiffError('请选择版本 A。');
      return;
    }
    setDiffBusy(true);
    setDiffError('');
    setDiffResult(null);
    try {
      const fetchContent = async (versionValue: string): Promise<string> => {
        const url = `${apiBase}/n1/knowledge/w3/study/versions/content?${new URLSearchParams({ docId, version: String(versionValue) }).toString()}`;
        const response = await fetch(url);
        const body = await readResponseBody(response);
        if (!response.ok || body?.ok !== true) throw new Error(errorText(body, response.status));
        const data = (body?.data ?? {}) as { content?: unknown };
        return typeof data.content === 'string' ? data.content : '';
      };
      const aText = await fetchContent(diffA);
      let bText: string;
      if (diffB === 'current') {
        bText = await fetchContent('current');
      } else {
        bText = await fetchContent(diffB);
      }
      const rows = computeLineDiff(aText, bText);
      setDiffResult({
        rows,
        add: rows.filter((row) => row.type === 'add').length,
        del: rows.filter((row) => row.type === 'del').length,
        same: rows.filter((row) => row.type === 'same').length,
      });
    } catch (error) {
      setDiffError(error instanceof Error && error.message ? error.message : '版本对照失败');
    } finally {
      setDiffBusy(false);
    }
  };

  return (
    <>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button type="button" data-sf-cap="library.m12.version-restore" className="sf-btn" style={{ fontSize: 15 }} onClick={() => setRestoreOpen(true)}>
          历史版本与恢复
        </button>
        <button type="button" data-sf-cap="library.m35.version-diff" className="sf-btn" style={{ fontSize: 15 }} onClick={() => setDiffOpen(true)}>
          版本对照 Diff
        </button>
      </div>

      <SfDialog layoutKind="reader"
        open={restoreOpen}
        title="文档版本列表与恢复" panelClassName="folio-versions"
        width={760}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setRestoreOpen(false)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={FOOT_HINT}>恢复会生成新版本，不删除任何历史版本。</span>
            <button type="button" className="sf-btn" onClick={() => setRestoreOpen(false)}>取消</button>
            {!m12Confirm && (
              <button type="button" className="sf-btn sf-btn-primary" disabled={!m12Selected || m12Busy || selectedIsCurrent} title={selectedIsCurrent ? '所选版本与当前最新内容一致，无需重复恢复' : undefined} onClick={() => setM12Confirm(true)}>
                恢复到所选版本
              </button>
            )}
          </>
        }
      >
        <div style={BLOCK}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              历史版本
              <select
                aria-label="选择历史版本"
                className="sf-input"
                value={m12Selected}
                disabled={versionsLoading||m12ContentLoading||m12Busy}
                onChange={(event) => {
                  setM12Selected(event.target.value);
                  setM12Content(null);
                  setM12ContentError('');
                  setM12Confirm(false);
                  setM12Success('');
                  setM12Error('');
                  setM12Conflict('');
                }}
                style={FIELD}
              >
                {versions.length === 0 && <option value="">（暂无版本）</option>}
                {versions.map((version) => (
                <option key={version.versionId || String(version.version)} value={String(version.version)} style={{ fontSize: 15 }}>
                    第 {version.version} 版 · {Number.isFinite(Date.parse(version.createdAt))?new Date(version.createdAt).toLocaleString('zh-CN',{dateStyle:'medium',timeStyle:'short'}):version.createdAt}
                  </option>
                ))}
              </select>
            </label>
            <button type="button" className="sf-btn sf-btn-sm" disabled={m12Busy||m12ContentLoading||versionsLoading} onClick={()=>{setM12Content(null);setM12Confirm(false);void loadVersions()}}>刷新版本列表</button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={!m12Selected || m12ContentLoading} onClick={() => void readM12Content()}>
              {m12ContentLoading ? <SfLoading variant="compact" label="读取中…" /> : '读取历史内容'}
            </button>
          </div>
          {versionsLoading && <p style={NOTE}><SfLoading variant="inline" label="正在加载版本列表…" /></p>}
          {versionsError && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{versionsError}</div>}
          {m12ContentError && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{m12ContentError}</div>}
          {!m12Content && !m12ContentError && !versionsLoading && !versionsError && <div className="folio-original">
            <strong>{selectedIsCurrent?"与当前正文一致":"当前正文"}</strong>
            {props.currentBody ? <div>{props.currentBody}</div> : <p>选择版本后，点击「读取历史内容」查看当时保存的原文。</p>}
          </div>}
          {m12Content && (
            <section aria-label="历史版本内容" style={{ display: 'grid', gap: 8 }}>
              <div style={{ fontSize: 15 }}>已读取 v{m12Content.version} 的正文（AI 可见：{m12Content.aiVisible ? '是' : '否'}）</div>
              <pre
                data-testid="m12-version-content"
                style={{ margin: 0, fontSize: 15, lineHeight: '24px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', padding: '8px 12px', border: '1px solid var(--sf-border)', borderRadius: 8, background: 'var(--sf-code-well, var(--sf-surface-subtle))', maxHeight: 260, overflow: 'auto' }}
              >
                {m12Content.content}
              </pre>
            </section>
          )}
          {selectedIsCurrent && <span style={{ fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>所选版本与当前内容一致，无需重复恢复</span>}
          {m12Confirm && (
            <section aria-label="恢复确认" style={{ display: 'grid', gap: 8, padding: '12px', border: '1px solid var(--sf-border)', borderRadius: 8, background: 'var(--sf-surface)' }}>
              <p style={{ margin: 0, fontSize: 15 }}>
                恢复将以所选版本内容生成一个新的最新版本（max+1），不会删除任何历史版本；若所选版本为 AI 不可见，恢复后文档同样收紧为 AI 不可见
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="sf-btn sf-btn-primary" disabled={m12Busy} onClick={() => void confirmM12Restore()}>
                  {m12Busy ? <SfLoading variant="compact" label="恢复中…" /> : '确认恢复'}
                </button>
                <button type="button" className="sf-btn" disabled={m12Busy} onClick={() => setM12Confirm(false)}>暂不恢复</button>
              </div>
            </section>
          )}
          {m12Conflict && (
            <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>
              <span>{m12Conflict}</span>{' '}
              <button
                type="button"
                className="sf-btn sf-btn-sm"
                style={{ fontSize: 15 }}
                onClick={() => {
                  setM12Confirm(false);
                  setM12Content(null);
                  setM12Success('');
                  void loadVersions().then((list) => {
                    setM12Conflict('');
                    if (list[0]) setM12Selected(String(list[0].version));
                  });
                }}
              >
                重新读取最新版本
              </button>
            </div>
          )}
          {m12Success && <div role="status" style={{ fontSize: 15 }}>{m12Success}</div>}
          {m12Error && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{m12Error}</div>}
        </div>
      </SfDialog>

      <SfDialog layoutKind="review"
        open={diffOpen}
        title="历史版本 diff 对照"
        width={860}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setDiffOpen(false)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={FOOT_HINT}>对照只读取所选版本正文，不会修改文档。</span>
            <button type="button" className="sf-btn" onClick={() => setDiffOpen(false)}>取消</button>
            <button type="button" className="sf-btn sf-btn-primary" disabled={diffBusy || !diffA} onClick={() => void runDiff()}>
              {diffBusy ? <SfLoading variant="compact" label="对照中…" /> : '开始对照'}
            </button>
          </>
        }
      >
        <div style={BLOCK}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
            <label style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              版本 A
              <select
                aria-label="版本 A"
                className="sf-input"
                value={diffA}
                disabled={versionsLoading}
                onChange={(event) => { setDiffA(event.target.value); setDiffResult(null); setDiffError(''); }}
                style={FIELD}
              >
                {versions.length === 0 && <option value="">（暂无版本）</option>}
                {versions.map((version) => (
                  <option key={`a-${version.versionId || version.version}`} value={String(version.version)} style={{ fontSize: 15 }}>
                    v{version.version} · {version.createdAt}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 15, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              版本 B
              <select
                aria-label="版本 B"
                className="sf-input"
                value={diffB}
                disabled={versionsLoading}
                onChange={(event) => { setDiffB(event.target.value); setDiffResult(null); setDiffError(''); }}
                style={FIELD}
              >
                {versions.map((version) => (
                  <option key={`b-${version.versionId || version.version}`} value={String(version.version)} style={{ fontSize: 15 }}>
                    v{version.version} · {version.createdAt}
                  </option>
                ))}
                <option value="current" style={{ fontSize: 15 }}>当前正文（磁盘最新）</option>
              </select>
            </label>
          </div>
          {versionsLoading && <p style={NOTE}><SfLoading variant="inline" label="正在加载版本列表…" /></p>}
          {versionsError && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{versionsError}</div>}
          {diffError && <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{diffError}</div>}
          {diffResult && (
            <section aria-label="版本差异结果" style={{ display: 'grid', gap: 8 }}>
              <div role="status" style={{ fontSize: 15 }}>
                共新增 {diffResult.add} 行、删除 {diffResult.del} 行、未变 {diffResult.same} 行
              </div>
              <ul aria-label="版本差异逐行对照" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4, maxHeight: 420, overflow: 'auto' }}>
                {diffResult.rows.map((row, index) => (
                  <li
                    key={`${index}-${row.type}`}
                    data-diff-type={row.type}
                    style={{
                      ...DIFF_ROW,
                      backgroundColor: row.type === 'add' ? DIFF_ADD_BG : row.type === 'del' ? DIFF_DEL_BG : 'transparent',
                    }}
                  >
                    <span style={{ fontSize: 15, fontWeight: 600 }}>
                      {row.type === 'add' ? '新增' : row.type === 'del' ? '删除' : '相同'}
                    </span>
                    <span style={{ fontSize: 15 }}>{row.text}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </SfDialog>
    </>
  );
}
