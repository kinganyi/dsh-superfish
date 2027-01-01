/**
 * M15 写笔记 Scribe：顶栏入口按钮 + 写笔记弹窗。
 *
 * - ScribeEntryButton：顶栏「写笔记」按钮（data-sf-cap="library.m15.scribe"）。
 * - ScribeModal：目录 / 标题 / 标签 / frontmatter 编辑，可选「AI 起草 / 润色」
 *   （POST {apiBase}/n1/knowledge/w3/study/scribe-draft，仅把真实 draft 放进编辑器），
 *   确认保存走 POST {apiBase}/vault/docs（精确 body: { relPath, content, aiVisible }）。
 * - S07：正文非空时 Esc / × / 取消需二次确认放弃；正文首行自动建议标题（手改不覆盖）。
 *
 * SfDialog 经 portal 挂在 document.body 下（不在 .n1k-root 内），本文件字号/布局全部自包含。
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactElement } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';

const DEFAULT_API_BASE = '/superfish/api';
const DEFAULT_SCRIBE_INSTRUCTION = '请把当前内容整理成便于日后查阅的 Markdown 笔记。先写要点，按主题组织依据，保留原文出处和未决问题。短内容无需凑章节。';
const SANS_FONT = 'var(--sf-font-sans, var(--dsw-font-family, system-ui, sans-serif))';

export const SCRIBE_DIR_SUGGESTIONS: readonly string[] = ['笔记', '会议', '项目', '收件箱'];

const WINDOWS_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const SCRIBE_DRAFT_TIMEOUT_MS = 60_000;
const SCRIBE_DRAFT_TIMEOUT_MESSAGE = 'AI 起草超过 60 秒未响应，已停止本次请求，可重试';
const PURIFIED_TITLE_MAX = 32;

/** 剥掉行内 Markdown 图片/链接/HTML 标签，保留可读文字（空 alt 图片返回空串，由调用方取下一有效行）。 */
function stripInlineMarkup(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?[A-Za-z][^>]*>/g, ' ');
}

/** 纯 URL 行没有可读标题价值，跳过取下一有效行。 */
function isPureUrlLine(text: string): boolean {
  return /^(?:https?:\/\/|www\.)\S+$/i.test(text.trim());
}

/** Windows 保留设备名（按首段 stem 判定）加前缀，避免生成 CON.md 之类被后端拒绝的文件名。 */
function protectReservedDeviceName(title: string): string {
  const stem = title.split('.')[0] ?? '';
  return WINDOWS_RESERVED_DEVICE_RE.test(stem) ? `笔记-${title}` : title;
}

/**
 * 清洗候选标题为 Windows 合法文件名片段：剥非法/控制字符、收敛空白、去前导点与尾点，
 * 可选截断后再清一次首尾点/空白，最后防护 Windows 保留设备名。
 */
function sanitizeTitleText(raw: string, maxLength?: number): string {
  let value = raw
    .replace(/\t/g, ' ')
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/[.\s]+$/g, '');
  if (typeof maxLength === 'number') {
    value = value.slice(0, maxLength).trim().replace(/^\.+/, '').replace(/[.\s]+$/g, '');
  }
  return value ? protectReservedDeviceName(value) : '';
}

/**
 * 规范化手填标题（不追加 .md）：剔除非法/控制字符、去前后空白、去前导点与尾点，
 * Windows 保留设备名加 `笔记-` 前缀。供保存时 legalTitle 使用，确保 hello. → hello.md、CON → 笔记-CON.md。
 */
export function normalizeNoteTitle(raw: string): string {
  if (!raw) return '';
  return sanitizeTitleText(raw);
}

/**
 * 从正文首行建议笔记标题（纯函数，不改输入）：
 * 跳过 YAML frontmatter（--- 块）、围栏代码块与空行/分隔线，取首个有效文本行，
 * 剥掉前导 #、- 、* 、> 、有序号或任务清单等 Markdown 标记，图片取 alt、链接取文字、
 * 剥离 HTML 标签、跳过纯 URL 行，清洗文件名非法字符与尾点，防护 Windows 保留设备名，取前 32 字。
 */
export function suggestTitleFromBody(body: string): string {
  if (!body) return '';
  const lines = body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index += 1;
  if (index < lines.length && lines[index].trim() === '---') {
    let close = -1;
    for (let j = index + 1; j < lines.length; j += 1) {
      const t = lines[j].trim();
      if (t === '---' || t === '...') { close = j; break; }
    }
    // 只有找到闭合分隔线才当 frontmatter 整块跳过；未闭合的首行 --- 按分隔线跳过，继续找正文。
    index = close >= 0 ? close + 1 : index + 1;
  }
  let fence: string | null = null;
  for (; index < lines.length; index += 1) {
    const trimmed = lines[index].trim();
    if (fence !== null) {
      if (trimmed.startsWith(fence)) fence = null;
      continue;
    }
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fence = trimmed.slice(0, 3);
      continue;
    }
    if (!trimmed || /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;
    let candidate = trimmed;
    for (let pass = 0; pass < 4; pass += 1) {
      const before = candidate;
      candidate = candidate
        .replace(/^>\s*/, '')
        .replace(/^#{1,6}\s*/, '')
        .replace(/^(?:[-*+]|\d{1,3}[.)])\s+/, '')
        .replace(/^\[[ xX]\]\s*/, '')
        .trim();
      if (candidate === before) break;
    }
    if (/^\*\*[^*].*\*\*$/.test(candidate) && candidate.length >= 4) {
      candidate = candidate.slice(2, -2).trim();
    }
    candidate = stripInlineMarkup(candidate).trim();
    if (!candidate || isPureUrlLine(candidate)) continue;
    const cleaned = sanitizeTitleText(candidate, PURIFIED_TITLE_MAX);
    if (cleaned) return cleaned;
  }
  return '';
}

export interface ScribeEntryButtonProps {
  onClick: () => void;
}

export function ScribeEntryButton(props: ScribeEntryButtonProps): ReactElement {
  return (
    <button type="button" data-sf-cap="library.m15.scribe" className="sf-btn sf-btn-sm" onClick={props.onClick} style={{ fontSize: 15 }}>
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

const labelStyle: CSSProperties = { display: 'grid', gap: 4, fontSize: 15, fontWeight: 500, lineHeight: '22px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))', fontFamily: SANS_FONT };
const hintStyle: CSSProperties = { fontSize: 15, fontWeight: 400, lineHeight: '22px', color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' };
const inputStyle: CSSProperties = {
  fontSize: 15,
  lineHeight: '22px',
  padding: '6px 12px',
  borderRadius: 8,
  width: '100%',
  boxSizing: 'border-box',
  fontFamily: SANS_FONT,
  color: 'var(--sf-ink, var(--dsw-alias-label-primary))',
  background: 'var(--sf-surface)',
  outline: 'none',
};
const textareaStyle: CSSProperties = { ...inputStyle, lineHeight: '24px', resize: 'vertical' };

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
  const dirListId = useId();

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
  const [closeConfirm, setCloseConfirm] = useState(false);
  const titleTouchedRef = useRef(false);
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
    titleTouchedRef.current = Boolean((props.initialTitle ?? '').trim());
    setCloseConfirm(false);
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
    return () => { reqSeqRef.current += 1; abortRef.current?.abort(); abortRef.current = null; };
  }, [props.open, props.initialDir, props.initialTitle]);

  if (!props.open) return null;

  const hasDraftContent = content.trim().length > 0;

  // 用户改正文或 AI 草稿真正写入正文时统一走这里：保持 contentRef 同步，并在标题未被手改时自动建议标题。
  // 注意：pendingAiDraft 预览态绝不调用本函数（不覆盖用户正文/标题）。
  const applyContent = (next: string): void => {
    contentRef.current = next;
    setContent(next);
    if (!titleTouchedRef.current) {
      setTitle(suggestTitleFromBody(next));
    }
  };

  // 中止在途 AI 起草（用户按 Esc / 点 × / 点取消）：解除 drafting 禁用并让迟到回包/abort 回调不再 setState。
  const stopDrafting = (): void => {
    if (!drafting) return;
    abortRef.current?.abort();
    abortRef.current = null;
    reqSeqRef.current += 1;
    setDrafting(false);
  };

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
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const instructionText = instruction.trim() || DEFAULT_SCRIBE_INSTRUCTION;
      const mode = baseContentSnapshot.trim() ? 'polish' : 'draft';
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, SCRIBE_DRAFT_TIMEOUT_MS);
      const response = await fetch(`${apiBase}/n1/knowledge/w3/study/scribe-draft`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({ instruction: instructionText, currentText: baseContentSnapshot, mode }),
      });
      const body = await readJson(response);
      // 弹窗已关闭或已有更新的起草请求：忽略过期回包
      if (mySeq !== reqSeqRef.current) return;
      if (timedOut) {
        setError(SCRIBE_DRAFT_TIMEOUT_MESSAGE);
        return;
      }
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
        applyContent(draft);
        setNotice('AI 草稿已填入编辑器，请核对后再点保存');
      }
    } catch (err) {
      // 组件已卸载/弹窗已关闭/用户主动取消：静默结束，不报错、不 setState。
      if (mySeq !== reqSeqRef.current) return;
      if (err && (err as { name?: unknown }).name === 'AbortError') {
        if (timedOut) setError(SCRIBE_DRAFT_TIMEOUT_MESSAGE);
        return;
      }
      if (mySeq === reqSeqRef.current) setError(err instanceof Error && err.message ? err.message : 'AI 起草请求失败，请稍后重试');
    } finally {
      if (timer !== null) clearTimeout(timer);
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
    const legalTitle = normalizeNoteTitle(rawTitle);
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

  const requestFooterCancel = (): void => {
    if (saving) return;
    if (drafting) stopDrafting();
    if (hasDraftContent) {
      setCloseConfirm(true);
      return;
    }
    props.onClose();
  };

  return (
    <>
      <SfDialog layoutKind="compose"
        open={props.open}
        title="写笔记"
        width={860}
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onRequestClose={() => {
          if (saving) return false;
          if (drafting) stopDrafting();
          if (hasDraftContent) {
            setCloseConfirm(true);
            return false;
          }
          return true;
        }}
        onClose={() => props.onClose()}
        footer={
          <>
            <span className="sf-dialog-foot-hint" style={{ marginRight: 'auto', fontSize: 15, lineHeight: '22px', color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>保存后写入本地书房，之后还可以继续改。</span>
            <button type="button" className="sf-btn" disabled={saving} onClick={requestFooterCancel}>
              取消
            </button>
            <button type="button" className="sf-btn sf-btn-primary" disabled={saving || drafting} onClick={() => void handleSave()}>
              确认保存到书房
            </button>
          </>
        }
      >
        <div className="folio-compose">
          <div className="folio-fields">
            <label style={labelStyle}>
              笔记标题
              <input
                aria-label="标题"
                className="sf-input"
                value={title}
                placeholder="请输入笔记标题"
                disabled={saving}
                onChange={(event) => {
                  titleTouchedRef.current = true;
                  setTitle(event.target.value);
                }}
                style={inputStyle}
              />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={hintStyle}>标题会用作文件名，自动补上 .md。</span>
                {!title.trim() && content.trim() && (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    onClick={() => {
                      titleTouchedRef.current = false;
                      setTitle(suggestTitleFromBody(content));
                    }}
                  >
                    用首行作标题
                  </button>
                )}
              </div>
            </label>
            <label style={labelStyle}>
              保存目录
              <input
                aria-label="相对目录"
                className="sf-input"
                list={dirListId}
                value={dir}
                placeholder="笔记"
                disabled={saving}
                onChange={(event) => setDir(event.target.value)}
                style={inputStyle}
              />
              <span style={hintStyle}>相对于书房根目录。</span>
            </label>
            <datalist id={dirListId}>
              {SCRIBE_DIR_SUGGESTIONS.map((item) => (
                <option key={item} value={item} />
              ))}
            </datalist>
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15, lineHeight: '22px', flexWrap: 'wrap', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' }}>
            <input
              type="checkbox"
              aria-label="AI 可见（给助手读）"
              checked={aiVisible}
              style={{ width: 16, height: 16 }}
              onChange={(event) => { allowPrivateSendRef.current = false; setSendPrivateConfirmOpen(false); setAiVisible(event.target.checked); }}
            />
            AI 可见（给助手读）
            <span style={hintStyle}>关闭后，润色前会单独确认是否发送正文。</span>
          </label>
          <label style={labelStyle}>
            正文 Markdown
            <textarea
              aria-label="正文 Markdown"
              className="sf-textarea"
              value={content}
              rows={7}
              placeholder="在这里写正文，或先填下面要求让 AI 起草…"
              disabled={saving}
              onChange={(event) => {
                applyContent(event.target.value);
              }}
              style={{ ...textareaStyle, minHeight: 176 }}
            />
          </label>
          <details className="folio-note-meta">
            <summary style={{ fontSize: 15 }}>标签与附加属性{tags.trim() ? " · " + tags.trim().slice(0, 55) : ""}</summary>
            <div style={{ display: 'grid', gap: 12, paddingTop: 12 }}>
              <label style={labelStyle}>
                标签
                <input
                  aria-label="标签"
                  className="sf-input"
                  value={tags}
                  placeholder="英文逗号分隔，如：会议, 待办"
                  disabled={saving}
                  onChange={(event) => setTags(event.target.value)}
                  style={inputStyle}
                />
              </label>

              <label style={labelStyle}>
                附加属性（可选，每行填一组名称和值）
                <textarea
                  aria-label="附加 frontmatter"
                  className="sf-textarea"
                  value={extraFrontmatter}
                  rows={3}
                  placeholder="如：author: 张三"
                  disabled={saving}
                  onChange={(event) => setExtraFrontmatter(event.target.value)}
                  style={{ ...textareaStyle, minHeight: 72 }}
                />
              </label>
            </div>
          </details>

          <div style={{ display: 'grid', gap: 8 }}>
            <label style={labelStyle}>
              起草/润色要求
              <input
                aria-label="起草/润色要求"
                className="sf-input"
                value={instruction}
                placeholder="给 AI 的起草要求，如：把要点整理成清单"
                disabled={saving || drafting}
                onChange={(event) => setInstruction(event.target.value)}
                style={inputStyle}
              />
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <button type="button" className="sf-btn" disabled={saving || drafting} onClick={() => void handleDraft()}>
                {drafting ? <SfLoading variant="compact" label="AI 起草中…" /> : 'AI 起草 / 润色'}
              </button>
              <span style={hintStyle}>未填要求时用默认提示词；返回的是真实模型草稿，请核对后再保存。</span>
            </div>
          </div>

          {sendPrivateConfirmOpen && !drafting && (
            <section aria-label="确认发送正文给模型" style={{ display: 'grid', gap: 8, padding: '12px 16px', border: '1px solid var(--sf-warn-border, var(--sf-border))', borderRadius: 8, background: 'var(--sf-warn-soft, var(--sf-surface))', color: 'var(--sf-ink)', fontSize: 15 }}>
              <strong style={{ fontSize: 15 }}>{content.length > 400 ? `以下仅预览前 400 字，确认后实际发送完整正文（共 ${content.length} 字）给模型` : '以下正文将完整发送给模型'}（保存后仍保持 AI 不可见）</strong>
              <pre style={{ margin: 0, maxHeight: 120, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 15 }}>{content.slice(0, 400)}</pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="sf-btn" disabled={drafting || saving} onClick={() => { allowPrivateSendRef.current = true; setSendPrivateConfirmOpen(false); void handleDraft(); }}>确认发送此正文并润色</button>
                <button type="button" className="sf-btn" onClick={() => { setSendPrivateConfirmOpen(false); setNotice('已取消发送正文，未向模型传送内容'); }}>取消，不发送正文</button>
              </div>
            </section>
          )}
          {pendingAiDraft !== null && (
            <section aria-label="AI 待选择草稿" style={{ display: 'grid', gap: 8, padding: '12px 16px', border: '1px solid var(--sf-border)', borderRadius: 8, background: 'var(--sf-surface)', color: 'var(--sf-ink)', fontSize: 15 }}>
              <strong style={{ fontSize: 15 }}>AI 草稿预览（未覆盖当前正文）</strong>
              <pre style={{ margin: 0, maxHeight: 150, overflow: 'auto', whiteSpace: 'pre-wrap', fontSize: 15 }}>{pendingAiDraft}</pre>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button type="button" className="sf-btn" onClick={() => { applyContent(pendingAiDraft); setPendingAiDraft(null); setNotice('已应用 AI 草稿到正文，请核对后再保存'); }}>应用 AI 草稿到正文</button>
                <button type="button" className="sf-btn" onClick={() => { setPendingAiDraft(null); setNotice('已保留当前正文，放弃本次 AI 草稿'); }}>保留我的正文</button>
              </div>
            </section>
          )}
          {notice && (
            <div role="status" style={{ fontSize: 15, color: 'var(--sf-ok, var(--atelier-accent, #075c63))' }}>
              {notice}
            </div>
          )}
          {error && (
            <div role="alert" style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>
              {error}
            </div>
          )}
        </div>
      </SfDialog>

      <SfDialog
        layoutKind="confirm"
        kind="confirm"
        open={closeConfirm}
        title="放弃这篇未保存的笔记？"
        width={420}
        closeLabel="返回写笔记"
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        onClose={() => setCloseConfirm(false)}
        footer={
          <>
            <button type="button" className="sf-btn" data-sf-autofocus onClick={() => setCloseConfirm(false)}>
              继续写
            </button>
            <button type="button" className="sf-btn sf-btn-danger" onClick={() => { setCloseConfirm(false); props.onClose(); }}>
              放弃并关闭
            </button>
          </>
        }
      >
        <p style={{ margin: 0, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' }}>
          当前正文还没有保存到书房，放弃后无法找回。点「继续写」或直接按 Esc 都会保留这篇笔记的内容。
        </p>
      </SfDialog>
    </>
  );
}
