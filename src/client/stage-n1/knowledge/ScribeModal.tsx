/**
 * M15 写笔记 Scribe：顶栏入口按钮 + 写笔记弹窗。
 *
 * - ScribeEntryButton：顶栏「写笔记」按钮（data-sf-cap="library.m15.scribe"）。
 * - ScribeModal：目录 / 标题 / 标签 / frontmatter 编辑，可选「AI 起草 / 润色」
 *   （POST {apiBase}/n1/knowledge/w3/study/scribe-draft，仅把真实 draft 放进编辑器），
 *   确认保存走 POST {apiBase}/vault/docs（精确 body: { relPath, content, aiVisible }）。
 *
 * SfDialog 经 portal 挂在 document.body 下（不在 .n1k-root 内），本文件字号/布局全部自包含。
 */
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';

const DEFAULT_API_BASE = '/superfish/api';
const DEFAULT_SCRIBE_INSTRUCTION = '请把当前内容整理成结构清晰、要点分明的 Markdown 笔记。';

export interface ScribeEntryButtonProps {
  onClick: () => void;
}

export function ScribeEntryButton(props: ScribeEntryButtonProps): ReactElement {
  return (
    <button type="button" data-sf-cap="library.m15.scribe" onClick={props.onClick} style={{ fontSize: 15 }}>
      写笔记
    </button>
  );
}

export interface ScribeModalProps {
  open: boolean;
  onClose: () => void;
  apiBase?: string;
  initialTitle?: string;
  initialDir?: string;
  onSaved?: (docId: string) => void;
}

type ApiBody = {
  ok?: boolean;
  data?: { docId?: unknown; draft?: unknown } | null;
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

function readError(response: Response, body: ApiBody | null): string {
  const message = body?.error?.message;
  const code = body?.error?.code;
  if (message) return code && !message.includes(code) ? `${message}（${code}）` : message;
  return `操作失败（HTTP ${response.status}）`;
}

async function readJson(response: Response): Promise<ApiBody | null> {
  try {
    return (await response.json()) as ApiBody;
  } catch {
    return null;
  }
}

function normalizeBase(apiBase: string | undefined): string {
  const raw = apiBase && apiBase.trim() ? apiBase.trim() : DEFAULT_API_BASE;
  return raw.replace(/\/+$/, '');
}

export function ScribeModal(props: ScribeModalProps): ReactElement | null {
  const apiBase = normalizeBase(props.apiBase);

  const [dir, setDir] = useState(props.initialDir ?? '笔记');
  const [title, setTitle] = useState(props.initialTitle ?? '');
  const [tags, setTags] = useState('');
  const [extraFrontmatter, setExtraFrontmatter] = useState('');
  const [aiVisible, setAiVisible] = useState(true);
  const [content, setContent] = useState('');
  const [instruction, setInstruction] = useState('');
  const [drafting, setDrafting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pendingAiDraft, setPendingAiDraft] = useState<string | null>(null);
  const [sendPrivateConfirmOpen, setSendPrivateConfirmOpen] = useState(false);
  const allowPrivateSendRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const contentRef = useRef('');
  const reqSeqRef = useRef(0);
  useEffect(() => {
    contentRef.current = content;
  }, [content]);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    allowPrivateSendRef.current = false;
    setSendPrivateConfirmOpen(false);
    setPendingAiDraft(null);
    setDrafting(false);
    if (!props.open) return;
    setDir(props.initialDir ?? '笔记');
    setTitle(props.initialTitle ?? '');
    setTags('');
    setExtraFrontmatter('');
    setAiVisible(true);
    contentRef.current = '';
    setContent('');
    setInstruction('');
    setError('');
    setNotice('');
    return () => { abortRef.current?.abort(); abortRef.current = null; };
  }, [props.open, props.initialDir, props.initialTitle]);

  if (!props.open) return null;

  const handleDraft = async (): Promise<void> => {
    // Y1 防御加固：先取走并立即清零一次性授权票据，再做所有 return 判断（绝不残留 true 票据）
    const confirmedSend = allowPrivateSendRef.current;
    allowPrivateSendRef.current = false;
    if (drafting || saving) return;
    // O10：保存后 AI 可见性不等于本次模型传送授权。关闭 AI 可见且正文非空时，必须先确认本次发送内容。
    if (!aiVisible && contentRef.current.trim().length > 0 && !confirmedSend) {
      setSendPrivateConfirmOpen(true);
      setNotice('当前文档设为保存后「不允许 AI 读取」，请先确认本次是否将该正文发送给模型进行润色。');
      return;
    }
    setSendPrivateConfirmOpen(false);
    const mySeq = ++reqSeqRef.current;
    const baseContentSnapshot = contentRef.current;
    setDrafting(true);
    setError('');
    setNotice('');
    setPendingAiDraft(null);
    try {
      const instructionText = instruction.trim() || DEFAULT_SCRIBE_INSTRUCTION;
      const mode = baseContentSnapshot.trim() ? 'polish' : 'draft';
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/scribe-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ instruction: instructionText, currentText: baseContentSnapshot, mode }),
      });
      const body = await readJson(response);
      // 弹窗已关闭或已有更新的起草请求：忽略过期回包
      if (mySeq !== reqSeqRef.current) return;
      const draft = body?.data?.draft;
      if (!response.ok || body?.ok !== true || typeof draft !== 'string') {
        setError(readError(response, body));
        return;
      }
      // R5：若等待期间用户又输入了新内容，保留用户正文，把 AI 草稿放入待选择预览，绝不覆盖！
      if (contentRef.current !== baseContentSnapshot) {
        setPendingAiDraft(draft);
        setNotice('AI 草稿已生成；检测到等待期间正文有新修改，已保留当前输入，可选择是否应用草稿。');
      } else {
        contentRef.current = draft;
        setContent(draft);
        setNotice('AI 草稿已填入编辑器，请核对后再点保存');
      }
    } catch (err) {
      if (err && (err as { name?: unknown }).name === 'AbortError') return;
      if (mySeq === reqSeqRef.current) setError(err instanceof Error && err.message ? err.message : 'AI 起草请求失败，请稍后重试');
    } finally {
      if (mySeq === reqSeqRef.current) setDrafting(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    if (saving) return;
    setError('');
    setNotice('');
    const rawTitle = title.trim();
    if (!rawTitle) {
      setError('请填写笔记标题');
      return;
    }
    const legalTitle = rawTitle.replace(/[\\/:*?"<>|]/g, '').trim();
    if (!legalTitle) {
      setError('标题去掉非法字符后为空，请换一个标题');
      return;
    }
    const fileName = /\.md$/i.test(legalTitle) ? legalTitle : `${legalTitle}.md`;
    const cleanDir = dir.trim().replace(/^[\\/]+|[\\/]+$/g, '').replace(/\\/g, '/');
    const relPath = cleanDir ? `${cleanDir}/${fileName}` : fileName;

    const tagList = tags.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
    const frontmatterLines: string[] = [];
    if (tagList.length > 0) frontmatterLines.push(`tags: [${tagList.join(', ')}]`);
    if (extraFrontmatter.trim()) frontmatterLines.push(...extraFrontmatter.trim().split(/\r?\n/));
    frontmatterLines.push(`aiVisible: ${aiVisible ? 'true' : 'false'}`);
    const fullContent = `---\n${frontmatterLines.join('\n')}\n---\n\n${content}`;

    setSaving(true);
    try {
      const response = await fetch(`${apiBase}/vault/docs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPath, content: fullContent, aiVisible }),
      });
      const body = await readJson(response);
      if (!response.ok || body?.ok !== true) {
        setError(readError(response, body));
        return;
      }
      const docId = typeof body.data?.docId === 'string' ? body.data.docId : '';
      setNotice('已保存到书房');
      props.onSaved?.(docId);
      props.onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '保存请求失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  };

  return (
    <SfDialog
      open={props.open}
      title="写笔记"
      width={860}
      panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
      onClose={() => props.onClose()}
      footer={
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span style={{ fontSize: 15, color: '#55676B' }}>保存后写入本地书房，之后还可以继续改。</span>
          <span style={{ flex: 1 }} />
          <button type="button" style={secondaryBtn} disabled={saving || drafting} onClick={() => props.onClose()}>
            取消
          </button>
          <button type="button" style={primaryBtn} disabled={saving || drafting} onClick={() => void handleSave()}>
            确认保存到书房
          </button>
        </div>
      }
    >
      <div style={{ display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.6, color: '#1B2A24' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 10 }}>
          <label style={labelStyle}>
            相对目录
            <input
              aria-label="相对目录"
              value={dir}
              placeholder="笔记"
              disabled={saving}
              onChange={(event) => setDir(event.target.value)}
              style={inputStyle}
            />
            <span style={hintStyle}>相对于书房根目录，如：笔记 / 项目资料。</span>
          </label>
          <label style={labelStyle}>
            标题（文件名）
            <input
              aria-label="标题"
              value={title}
              placeholder="请输入笔记标题"
              disabled={saving}
              onChange={(event) => setTitle(event.target.value)}
              style={inputStyle}
            />
            <span style={hintStyle}>保存时自动补 .md 并去掉 \ / : * ? " &lt; &gt; | 等非法字符。</span>
          </label>
        </div>

        <label style={labelStyle}>
          标签
          <input
            aria-label="标签"
            value={tags}
            placeholder="英文逗号分隔，如：会议, 待办"
            disabled={saving}
            onChange={(event) => setTags(event.target.value)}
            style={inputStyle}
          />
        </label>

        <label style={labelStyle}>
          附加 frontmatter（可选，每行 key: value）
          <textarea
            aria-label="附加 frontmatter"
            value={extraFrontmatter}
            rows={3}
            placeholder="如：author: 张三"
            disabled={saving}
            onChange={(event) => setExtraFrontmatter(event.target.value)}
            style={textareaStyle}
          />
        </label>

        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 15 }}>
          <input
            type="checkbox"
            aria-label="AI 可见（给助手读）"
            checked={aiVisible}
            onChange={(event) => { allowPrivateSendRef.current = false; setSendPrivateConfirmOpen(false); setAiVisible(event.target.checked); }}
          />
          AI 可见（给助手读）
          <span style={{ fontSize: 15, color: '#4A5D57' }}>（仅约束保存后是否允许 AI 读取；关闭时润色需单独确认本次发送正文）</span>
        </label>

        <label style={labelStyle}>
          正文 Markdown
          <textarea
            aria-label="正文 Markdown"
            value={content}
            rows={10}
            placeholder="在这里写正文，或先填下面要求让 AI 起草…"
            disabled={saving}
            onChange={(event) => { contentRef.current = event.target.value; setContent(event.target.value); }}
            style={{ ...textareaStyle, minHeight: 220 }}
          />
        </label>

        <div style={{ display: 'grid', gap: 6 }}>
          <label style={labelStyle}>
            起草/润色要求
            <input
              aria-label="起草/润色要求"
              value={instruction}
              placeholder="给 AI 的起草要求，如：把要点整理成清单"
              disabled={saving || drafting}
              onChange={(event) => setInstruction(event.target.value)}
              style={inputStyle}
            />
          </label>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <button type="button" style={secondaryBtn} disabled={saving || drafting} onClick={() => void handleDraft()}>
              {drafting ? 'AI 起草中…' : 'AI 起草 / 润色'}
            </button>
            <span style={hintStyle}>未填要求时用默认提示词；返回的是真实模型草稿，请核对后再保存。</span>
          </div>
        </div>

        {sendPrivateConfirmOpen && !drafting && (
          <section role="alertdialog" aria-label="确认发送正文给模型" style={{ display: 'grid', gap: 8, padding: '10px 12px', border: '1px solid #D8A24A', borderRadius: 8, background: '#FFF9EE' }}>
            <strong style={{ fontSize: 15 }}>{content.length > 400 ? `以下仅预览前 400 字，确认后实际发送完整正文（共 ${content.length} 字）给模型` : '以下正文将完整发送给模型'}（保存后仍保持 AI 不可见）</strong>
            <pre style={{ margin: 0, maxHeight: 120, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 15 }}>{content.slice(0, 400)}</pre>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" style={{ fontSize: 15 }} disabled={drafting || saving} onClick={() => { allowPrivateSendRef.current = true; setSendPrivateConfirmOpen(false); void handleDraft(); }}>确认发送此正文并润色</button>
              <button type="button" style={{ fontSize: 15 }} onClick={() => { setSendPrivateConfirmOpen(false); setNotice('已取消发送正文，未向模型传送内容'); }}>取消，不发送正文</button>
            </div>
          </section>
        )}
        {pendingAiDraft !== null && (
          <section aria-label="AI 待选择草稿" style={{ display: 'grid', gap: 8, padding: '10px 12px', border: '1px solid #B8D0C8', borderRadius: 8, background: '#F4FAF8' }}>
            <strong style={{ fontSize: 15 }}>AI 草稿预览（未覆盖当前正文）</strong>
            <pre style={{ margin: 0, maxHeight: 150, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 15 }}>{pendingAiDraft}</pre>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" style={{ fontSize: 15 }} onClick={() => { contentRef.current = pendingAiDraft; setContent(pendingAiDraft); setPendingAiDraft(null); setNotice('已应用 AI 草稿到正文，请核对后再保存'); }}>应用 AI 草稿到正文</button>
              <button type="button" style={{ fontSize: 15 }} onClick={() => { setPendingAiDraft(null); setNotice('已保留当前正文，放弃本次 AI 草稿'); }}>保留我的正文</button>
            </div>
          </section>
        )}
        {notice && (
          <div role="status" style={{ fontSize: 15, color: '#0F7350' }}>
            {notice}
          </div>
        )}
        {error && (
          <div role="alert" style={{ fontSize: 15, color: '#a32d24' }}>
            {error}
          </div>
        )}
      </div>
    </SfDialog>
  );
}
