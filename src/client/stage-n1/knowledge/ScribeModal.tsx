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
import { useEffect, useState, type CSSProperties, type ReactElement } from 'react';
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

  useEffect(() => {
    if (!props.open) return;
    setDir(props.initialDir ?? '笔记');
    setTitle(props.initialTitle ?? '');
    setTags('');
    setExtraFrontmatter('');
    setAiVisible(true);
    setContent('');
    setInstruction('');
    setError('');
    setNotice('');
  }, [props.open, props.initialDir, props.initialTitle]);

  if (!props.open) return null;

  const handleDraft = async (): Promise<void> => {
    if (drafting) return;
    setDrafting(true);
    setError('');
    setNotice('');
    try {
      const instructionText = instruction.trim() || DEFAULT_SCRIBE_INSTRUCTION;
      const mode = content.trim() ? 'polish' : 'draft';
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/scribe-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction: instructionText, currentText: content, mode }),
      });
      const body = await readJson(response);
      const draft = body?.data?.draft;
      if (!response.ok || body?.ok !== true || typeof draft !== 'string') {
        setError(readError(response, body));
        return;
      }
      setContent(draft);
      setNotice('AI 草稿已填入编辑器，请核对后再点保存');
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'AI 起草请求失败，请稍后重试');
    } finally {
      setDrafting(false);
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
            onChange={(event) => setAiVisible(event.target.checked)}
          />
          AI 可见（给助手读）
        </label>

        <label style={labelStyle}>
          正文 Markdown
          <textarea
            aria-label="正文 Markdown"
            value={content}
            rows={10}
            placeholder="在这里写正文，或先填下面要求让 AI 起草…"
            disabled={saving}
            onChange={(event) => setContent(event.target.value)}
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
