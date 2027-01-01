/**
 * 自动保存的两种拦截弹窗（W3 知识记忆页）：外部冲突处理、未保存离开确认。
 * SfDialog 经 portal 挂在 body 下（不在 .n1k-root 内），字号与布局必须自包含。
 */
import type { CSSProperties, ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { diffSummary, previewText, textCount } from './autosave.ts';

const bodyStyle: CSSProperties = { display: 'grid', gap: 12, fontSize: 15, lineHeight: '24px', color: 'var(--sf-ink, var(--dsw-alias-label-primary))' };
const boxStyle: CSSProperties = { border: '1px solid var(--sf-border)', borderRadius: 8, padding: '12px', background: 'var(--sf-surface)', fontSize: 15, lineHeight: '24px' };

export interface ConflictDialogProps {
  readonly open: boolean;
  readonly message?: string;
  readonly localText: string;
  readonly latestText?: string | null;
  readonly latestVersion?: number | null;
  readonly latestLoading?: boolean;
  readonly latestError?: string;
  readonly actionError?: string;
  readonly busy?: boolean;
  readonly onReload: () => void;
  readonly onSaveAsNew: () => void;
  readonly onLater: () => void;
}

export function ConflictDialog(props: ConflictDialogProps): ReactNode {
  const { open, message, localText, latestText, latestVersion, latestLoading, latestError, actionError, busy, onReload, onSaveAsNew, onLater } = props;
  const latestKnown = typeof latestText === 'string';
  return <SfDialog layoutKind="review"
    open={open}
    title="这篇文档已被外部修改或另一窗口更新"
    width={760}
    panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
    onClose={() => onLater()}
    footer={
      <>
        <span className="sf-dialog-foot-hint" style={{ marginRight: 'auto', fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>自动保存已暂停，不会覆盖最新版本。</span>
        <button type="button" className="sf-btn" disabled={busy} onClick={onLater}>暂不处理</button>
        <button type="button" className="sf-btn" disabled={busy} onClick={onSaveAsNew}>另存为新文档保留我的修改</button>
        <button type="button" className="sf-btn sf-btn-primary" disabled={busy} onClick={onReload}>重新加载最新版本</button>
      </>
    }
  >
    <div style={bodyStyle}>
      <p style={{ margin: 0 }}>这篇文档已被外部修改或另一窗口更新。你的修改没有覆盖服务器版本，请选择安全处理方式。</p>
      {message && <p style={{ margin: 0, color: 'var(--sf-warn, #8a4b08)' }}>{message}</p>}
      {typeof latestText === 'string' && <p style={{ margin: 0, fontSize: 15 }}>字数对比：{diffSummary(localText, latestText)}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 12 }}>
        <section style={boxStyle} aria-label="你当前的编辑内容">
          <strong style={{ fontSize: 16, fontWeight: 600 }}>你当前的编辑内容（未保存）</strong>
          <div style={{ fontSize: 15 }}>{textCount(localText)} 字</div>
          <div style={{ fontSize: 15, wordBreak: 'break-word' }}>{previewText(localText) || '（空）'}</div>
        </section>
        <section style={boxStyle} aria-label="最新服务器版本">
          <strong style={{ fontSize: 16, fontWeight: 600 }}>最新服务器版本（重新拉取）</strong>
          {latestLoading && <div style={{ fontSize: 15 }}><SfLoading variant="inline" label="正在读取最新版本…" /></div>}
          {latestError && <div style={{ fontSize: 15, color: 'var(--sf-danger, #b42318)' }}>{latestError}</div>}
          {latestKnown && <>
            <div style={{ fontSize: 15 }}>{textCount(latestText!)} 字{latestVersion != null ? ` · v${latestVersion}` : ''}</div>
            <div style={{ fontSize: 15, wordBreak: 'break-word' }}>{previewText(latestText!) || '（空）'}</div>
          </>}
          {!latestLoading && !latestError && !latestKnown && <div style={{ fontSize: 15 }}>尚未读取</div>}
        </section>
      </div>
      {actionError && <p role="alert" style={{ margin: 0, color: 'var(--sf-danger, #b42318)' }}>{actionError}</p>}
      <p style={{ margin: 0, fontSize: 15, color: 'var(--sf-ink-2, var(--dsw-alias-label-secondary, #4a5860))' }}>「重新加载最新版本」会放弃你当前未保存的修改；「另存为新文档保留我的修改」会以新标题新建文档，原最新版本不会被覆盖。</p>
    </div>
  </SfDialog>;
}

export interface LeavePromptDialogProps {
  readonly open: boolean;
  readonly kind: 'save-failed' | 'autosave-off';
  readonly message?: string;
  readonly busy?: boolean;
  readonly onRetrySaveAndLeave: () => void;
  readonly onDiscardAndLeave: () => void;
  readonly onCancel: () => void;
}

export function LeavePromptDialog(props: LeavePromptDialogProps): ReactNode {
  const { open, kind, message, busy, onRetrySaveAndLeave, onDiscardAndLeave, onCancel } = props;
  const title = kind === 'save-failed' ? '当前更改尚未保存成功' : '当前更改尚未保存';
  const detail = kind === 'save-failed'
    ? '自动保存没有成功，直接离开会丢失当前修改。'
    : '自动保存已关闭，当前更改还没有保存。';
  return <SfDialog layoutKind="confirm"
    open={open}
    title={title}
    width={440}
    panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
    onClose={() => onCancel()}
    footer={
      <>
        <button type="button" className="sf-btn" disabled={busy} onClick={onCancel}>取消离开</button>
        <button type="button" className="sf-btn" disabled={busy} onClick={onDiscardAndLeave}>放弃更改离开</button>
        <button type="button" className="sf-btn sf-btn-primary" disabled={busy} onClick={onRetrySaveAndLeave}>重试保存并离开</button>
      </>
    }
  >
    <div style={bodyStyle}>
      <p style={{ margin: 0 }}>{detail}</p>
      {message && <p style={{ margin: 0, color: 'var(--sf-warn, #8a4b08)' }}>{message}</p>}
    </div>
  </SfDialog>;
}
