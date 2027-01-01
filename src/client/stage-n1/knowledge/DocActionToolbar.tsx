/**
 * M16 修订提案入口 + M27 引用到推进组 + M28 引用卡生成/复制 的阅读栏操作条。
 *
 * - M16: 文档改原文走 onEditSource()；memory 打开「提交记忆修订提案」走
 *   POST {apiBase}/n1/knowledge/w3/study/revision-proposal（targetKind: 'memory'）；
 *   skill 提供「去职能编辑」和 targetKind: 'skill' 的职能修订提案。
 * - M27: 「引用到推进组」对话框，私密文档（aiVisible === false）有必选确认门，
 *   提交 POST {apiBase}/n1/knowledge/w3/study/cite-to-steering。
 * - M28: 「生成 / 复制引用卡」对话框，生成带标题/版本/时间/出处的引用卡并真调剪贴板。
 *
 * 所有用户可读文字 ≥15px（SfDialog portal 在 body 下，样式自包含）。
 */
import { useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';

const DEFAULT_API_BASE = '/superfish/api';

export interface DocActionToolbarProps {
  docId: string;
  kind: 'doc' | 'memory' | 'skill' | string;
  title: string;
  version?: number;
  versionLabel?: string;
  bodyMarkdown: string;
  scopeId?: string;
  aiVisible?: boolean;
  sourceRefId?: string;
  apiBase?: string;
  onEditSource?: () => void;
  onNavigateSkill?: (skillId: string) => void;
}

type ApiBody = {
  ok?: boolean;
  data?: unknown;
  error?: { code?: string; message?: string } | null;
};

const labelStyle: CSSProperties = { display: 'grid', gap: 4, fontSize: 15, lineHeight: '22px', fontWeight: 500, color: 'var(--sf-ink, var(--dsw-alias-label-primary))' };
const hintStyle: CSSProperties = { fontSize: 15, fontWeight: 400, lineHeight: '22px', color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' };
const inputStyle: CSSProperties = {
  fontSize: 15,
  lineHeight: '22px',
  padding: '6px 12px',
  borderRadius: 8,
  width: '100%',
  boxSizing: 'border-box',
  outline: 'none',
  color: 'var(--sf-ink, var(--dsw-alias-label-primary))',
  background: 'var(--sf-surface)',
};
const textareaStyle: CSSProperties = { ...inputStyle, lineHeight: '24px', resize: 'vertical' };
const alertStyle: CSSProperties = { fontSize: 15, color: 'var(--sf-danger, #b42318)' };
const okStyle: CSSProperties = { fontSize: 15, color: 'var(--sf-ok, var(--atelier-accent, #075c63))' };
const FOOT_HINT: CSSProperties = { marginRight: 'auto', fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' };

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

function currentSelection(): string {
  try {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return '';
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return '';
    const containers = Array.from(document.querySelectorAll('[data-sf-reader-body="1"]'));
    if (containers.length === 0) return '';
    const a = sel.anchorNode;
    const f = sel.focusNode;
    if (!a || !f) return '';
    // O9：仅接受当前阅读正文容器内的选段，外部残留选区绝不冠上当前条目标题。
    const inside = containers.some((c) => c.contains(a) && c.contains(f));
    return inside ? (sel.toString() || '').trim() : '';
  } catch {
    return '';
  }
}

function formatVersionLabel(version: number | undefined, versionLabel?: string): string {
  if (typeof version === 'number' && Number.isFinite(version)) return `v${version}`;
  const lbl = String(versionLabel ?? '').trim();
  return lbl || '无版本号';
}

function formatNow(): string {
  const now = new Date();
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function buildQuoteCard(quote: string, title: string, versionText: string, time: string, docId: string): string {
  const quoted = quote.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
  return `${quoted}\n\n——《${title}》 ${versionText}\n时间：${time}\n出处：${docId}`;
}

type ActiveDialog = 'revision' | 'cite' | 'quote' | null;

export function DocActionToolbar(props: DocActionToolbarProps): ReactElement {
  const apiBase = normalizeBase(props.apiBase);
  const [active, setActive] = useState<ActiveDialog>(null);

  // —— M16 修订提案 ——
  const [revKind, setRevKind] = useState('lesson');
  const [revTitle, setRevTitle] = useState('');
  const [revBody, setRevBody] = useState('');
  const [revScope, setRevScope] = useState('');
  const [revBusy, setRevBusy] = useState(false);
  const [revError, setRevError] = useState('');
  const [revNotice, setRevNotice] = useState('');

  // —— M27 引用到推进组 ——
  const [citeText, setCiteText] = useState('');
  const [citeProjectKey, setCiteProjectKey] = useState('');
  const [citeConfirm, setCiteConfirm] = useState(false);
  const [citeBusy, setCiteBusy] = useState(false);
  const [citeError, setCiteError] = useState('');
  const [citeNotice, setCiteNotice] = useState('');

  // —— M28 引用卡 ——
  const [quoteText, setQuoteText] = useState('');
  const [copyNotice, setCopyNotice] = useState('');
  const quoteRef = useRef<HTMLTextAreaElement | null>(null);

  const isSkill = props.kind === 'skill';
  const isPrivate = props.aiVisible === false;
  const refId = (props.sourceRefId ?? '').trim();
  // ORANGE-2 / ORANGE-8: folder/proposal/adm/skill 不支持 M27 来源前缀；proposal/folder 不支持记忆修订替代
  const canCite = !(refId.startsWith('folder:') || refId.startsWith('proposal:') || refId.startsWith('adm:') || refId.startsWith('skill:'));
  const canRevision = !(refId.startsWith('folder:') || refId.startsWith('proposal:') || refId.startsWith('adm:')) && !(props.kind === 'doc' && !props.onEditSource);

  const openRevision = (): void => {
    if (!canRevision) {
      setRevError('当前条目类型不支持在此提交修订建议，请打开具体文档/记忆条目操作。');
      return;
    }
    if (props.kind !== 'memory' && props.kind !== 'skill' && props.onEditSource) {
      props.onEditSource();
      return;
    }
    setRevKind('lesson');
    setRevTitle(props.title);
    setRevBody(props.bodyMarkdown.slice(0, 600));
    setRevScope(props.scopeId ?? '');
    setRevError('');
    setRevNotice('');
    setActive('revision');
  };

  const submitRevision = async (): Promise<void> => {
    if (revBusy) return;
    setRevError('');
    setRevNotice('');
    if (!revTitle.trim()) {
      setRevError('请填写修订标题');
      return;
    }
    if (!revBody.trim()) {
      setRevError('请填写修订正文');
      return;
    }
    setRevBusy(true);
    try {
      // O2：职能建议以记忆提案进入待核对（不冒充修改职能正式版本），scopeId 缺省回退到改进建议域
      const targetKind = 'memory';
      const targetId = isSkill ? '' : props.docId;
      const scopeIdFinal = revScope.trim() || (isSkill ? 'role:function-improvement' : '');
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/revision-proposal`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          targetKind,
          targetId,
          scopeId: scopeIdFinal,
          kind: revKind,
          title: revTitle.trim(),
          body: revBody,
        }),
      });
      const body = await readJson(response);
      if (!response.ok || body?.ok !== true) {
        setRevError(readError(response, body));
        return;
      }
      const proposalId = pickProposalId(body.data);
      setRevNotice(
        isSkill
          ? `职能修订提案已提交（编号：${proposalId || '—'}），待人工拍板后生效，尚未直接发布`
          : `提案已提交（编号：${proposalId || '—'}），待人工拍板后生效，尚未直接改写原记忆`,
      );
    } catch (err) {
      setRevError(err instanceof Error && err.message ? err.message : '提交修订提案失败，请稍后重试');
    } finally {
      setRevBusy(false);
    }
  };

  const openCite = (): void => {
    if (!canCite) return;
    const selection = currentSelection();
    setCiteText(selection || props.bodyMarkdown.slice(0, 600));
    setCiteProjectKey('');
    setCiteConfirm(false);
    setCiteError('');
    setCiteNotice('');
    setActive('cite');
  };

  const submitCite = async (): Promise<void> => {
    if (citeBusy) return;
    if (isPrivate && !citeConfirm) return;
    setCiteError('');
    setCiteNotice('');
    if (!citeProjectKey.trim()) {
      setCiteError('请填写目标项目标识（可在项目列表查看项目标识）');
      return;
    }
    if (!citeText.trim()) {
      setCiteError('引用片段不能为空');
      return;
    }
    setCiteBusy(true);
    try {
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/cite-to-steering`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectKey: citeProjectKey.trim(),
          text: citeText,
          docTitle: props.title,
          version: typeof props.version === 'number' ? props.version : (props.versionLabel ?? undefined),
          sourceId: refId || props.docId,
          allowPrivateExcerpt: citeConfirm,
        }),
      });
      const body = await readJson(response);
      if (!response.ok || body?.ok !== true) {
        setCiteError(readError(response, body));
        return;
      }
      const data = body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : null;
      const messageId = data && typeof data.messageId === 'string' ? data.messageId : '';
      setCiteNotice(`已投递到目标项目（${citeProjectKey.trim()}）推进组，消息号：${messageId || '—'}；分发进度以房间回执为准`);
    } catch (err) {
      setCiteError(err instanceof Error && err.message ? err.message : '引用到推进组失败，请稍后重试');
    } finally {
      setCiteBusy(false);
    }
  };

  const openQuote = (): void => {
    const selection = currentSelection();
    const quote = selection || props.bodyMarkdown.slice(0, 300);
    setQuoteText(buildQuoteCard(quote, props.title, formatVersionLabel(props.version, props.versionLabel), formatNow(), props.docId));
    setCopyNotice('');
    setActive('quote');
  };

  const copyQuote = async (): Promise<void> => {
    setCopyNotice('');
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (!clipboard || typeof clipboard.writeText !== 'function') throw new Error('clipboard unavailable');
      await clipboard.writeText(quoteText);
      setCopyNotice('已复制到剪贴板');
    } catch {
      setCopyNotice('自动复制不可用，请全选上方文本框手动复制（Ctrl+A, Ctrl+C）');
      const box = quoteRef.current;
      if (box) {
        box.focus();
        box.select();
      }
    }
  };

  const revisionLabel = isSkill ? '修订职能' : props.kind === 'memory' ? '提修订建议' : '修订原文 / 提建议';

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
      <button type="button" data-sf-cap="library.m16.revision-entry" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }} disabled={!canRevision} title={!canRevision ? '目录、待核对提案或不可编辑条目不支持此修订入口' : undefined} onClick={openRevision}>
        {revisionLabel}
      </button>
      {canCite && <button type="button" data-sf-cap="library.m27.cite-to-steering" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }} onClick={openCite}>
        引用到推进组
      </button>}
      <button type="button" data-sf-cap="library.m28.quote-record" className="sf-btn sf-btn-sm" style={{ fontSize: 15 }} onClick={openQuote}>
        生成 / 复制引用卡
      </button>

      <SfDialog layoutKind="editor"
        open={active === 'revision'}
        title={isSkill ? '提交职能改进建议（记忆提案）' : '提交记忆修订提案'}
        width={720}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setActive(null)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={FOOT_HINT}>提案进入待审队列，人工拍板前不会改原内容。</span>
            <button type="button" className="sf-btn" disabled={revBusy} onClick={() => setActive(null)}>
              取消
            </button>
            <button type="button" className="sf-btn sf-btn-primary" disabled={revBusy} onClick={() => void submitRevision()}>
              {isSkill ? '提交改进建议（进记忆待核对）' : '提交修订提案'}
            </button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' }}>
          {isSkill && (
            <div style={{ display: 'grid', gap: 8, fontSize: 15 }}>
              {props.onNavigateSkill && (
                <div>
                  <button type="button" className="sf-btn" onClick={() => props.onNavigateSkill?.(props.docId)}>
                    去职能编辑
                  </button>
                </div>
              )}
              <span style={hintStyle}>说明：此处提交的是职能改进经验建议（以记忆提案进入待核对，需人工拍板），不会直接修改职能正式版本。</span>
            </div>
          )}
          <label style={labelStyle}>
            提案类型 kind
            <select
              aria-label="kind"
              className="sf-input"
              value={revKind}
              disabled={revBusy}
              onChange={(event) => setRevKind(event.target.value)}
              style={inputStyle}
            >
              <option value="rule">rule（规则）</option>
              <option value="lesson">lesson（经验）</option>
              <option value="procedure">procedure（流程）</option>
              <option value="preference">preference（偏好）</option>
            </select>
          </label>
          <label style={labelStyle}>
            标题
            <input
              aria-label="修订标题"
              className="sf-input"
              value={revTitle}
              disabled={revBusy}
              onChange={(event) => setRevTitle(event.target.value)}
              style={inputStyle}
            />
          </label>
          <label style={labelStyle}>
            正文（默认预填当前内容节选）
            <textarea
              aria-label="修订正文"
              className="sf-textarea"
              value={revBody}
              rows={8}
              disabled={revBusy}
              onChange={(event) => setRevBody(event.target.value)}
              style={textareaStyle}
            />
          </label>
          <label style={labelStyle}>
            作用域 scopeId
            <input
              aria-label="scopeId"
              className="sf-input"
              value={revScope}
              placeholder="如：project:xxx / 当前记忆的 scope"
              disabled={revBusy}
              onChange={(event) => setRevScope(event.target.value)}
              style={inputStyle}
            />
            <span style={hintStyle}>留空时由后端尝试取当前记忆的 scope；取不到会提示填写。</span>
          </label>
          {revNotice && (
            <div role="status" style={okStyle}>
              {revNotice}
            </div>
          )}
          {revError && (
            <div role="alert" style={alertStyle}>
              {revError}
            </div>
          )}
        </div>
      </SfDialog>

      <SfDialog layoutKind="compose"
        open={active === 'cite'}
        title="引用到推进组"
        width={720}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setActive(null)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={FOOT_HINT}>引用会带上文档标题与版本快照。</span>
            <button type="button" className="sf-btn" disabled={citeBusy} onClick={() => setActive(null)}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={citeBusy || (isPrivate && !citeConfirm)}
              onClick={() => void submitCite()}
            >
              发送到推进组
            </button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' }}>
          <label style={labelStyle}>
            目标项目标识 projectKey
            <input
              aria-label="目标项目标识 projectKey"
              className="sf-input"
              value={citeProjectKey}
              disabled={citeBusy}
              onChange={(event) => setCiteProjectKey(event.target.value)}
              style={inputStyle}
            />
            <span style={hintStyle}>请填写要投递到的目标项目标识（不预填默认项目，避免误投）。</span>
          </label>
          <label style={labelStyle}>
            引用摘录（可编辑）
            <textarea
              aria-label="引用摘录"
              className="sf-textarea"
              value={citeText}
              rows={8}
              disabled={citeBusy}
              onChange={(event) => setCiteText(event.target.value)}
              style={textareaStyle}
            />
          </label>
          {isPrivate && (
            <div
              style={{
                border: '1px solid var(--sf-warn-border, var(--sf-border))',
                borderRadius: 8,
                padding: '12px',
                background: 'var(--sf-warn-soft, var(--sf-surface))',
                color: 'var(--sf-ink)',
                fontSize: 15,
              }}
            >
              <div style={{ fontSize: 15, fontWeight: 600 }}>
                该文档标记为私密/AI 不可见，请确认只引用可公开的片段
              </div>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, marginTop: 8 }}>
                <input
                  type="checkbox"
                  aria-label="我确认以上引用片段可以公开到推进组"
                  checked={citeConfirm}
                  style={{ width: 16, height: 16 }}
                  onChange={(event) => setCiteConfirm(event.target.checked)}
                />
                我确认以上引用片段可以公开到推进组
              </label>
            </div>
          )}
          {citeNotice && (
            <div role="status" style={okStyle}>
              {citeNotice}
            </div>
          )}
          {citeError && (
            <div role="alert" style={alertStyle}>
              {citeError}
            </div>
          )}
        </div>
      </SfDialog>

      <SfDialog layoutKind="compose"
        open={active === 'quote'}
        title="生成引用文本 / 复制引用卡"
        width={720}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setActive(null)}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={FOOT_HINT}>引用卡带上标题、版本、时间与出处，可直接粘贴。</span>
            <button type="button" className="sf-btn" onClick={() => setActive(null)}>
              取消
            </button>
            <button type="button" className="sf-btn sf-btn-primary" onClick={() => void copyQuote()}>
              复制引用卡
            </button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' }}>
          <label style={labelStyle}>
            引用卡文本（可编辑）
            <textarea
              ref={quoteRef}
              aria-label="引用卡文本"
              className="sf-textarea"
              value={quoteText}
              rows={7}
              onChange={(event) => setQuoteText(event.target.value)}
              style={textareaStyle}
            />
          </label>
          <section aria-label="实时预览">
            <strong style={{ fontSize: 15 }}>实时预览</strong>
            <pre
              style={{
                margin: '8px 0 0 0',
                padding: '12px',
                border: '1px solid var(--sf-border)',
                borderRadius: 8,
                background: 'var(--sf-code-well, var(--sf-surface-subtle))',
                color: 'var(--sf-ink)',
                fontSize: 15,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {quoteText}
            </pre>
          </section>
          {copyNotice && (
            <div role="status" style={okStyle}>
              {copyNotice}
            </div>
          )}
        </div>
      </SfDialog>
    </div>
  );
}
