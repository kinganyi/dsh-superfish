/**
 * 自动保存的两种拦截弹窗（W3 知识记忆页）：外部冲突处理、未保存离开确认。
 * SfDialog 经 portal 挂在 body 下（不在 .n1k-root 内），字号与布局必须自包含。
 */
import type { CSSProperties, ReactNode } from 'react';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { diffSummary, previewText, textCount } from './autosave.ts';

const bodyStyle: CSSProperties = { display: 'grid', gap: 10, fontSize: 15, lineHeight: 1.6, color: '#1B2A24' };
const boxStyle: CSSProperties = { border: '1px solid #C9D9D4', borderRadius: 8, padding: '8px 12px', background: '#F7FBFA', fontSize: 15, lineHeight: 1.55 };
const primaryStyle: CSSProperties = { fontSize: 15, fontWeight: 600, padding: '7px 16px', borderRadius: 6, background: '#0F7350', color: '#fff', border: '1px solid #0F7350', cursor: 'pointer' };
const secondaryStyle: CSSProperties = { fontSize: 15, fontWeight: 500, padding: '7px 14px', borderRadius: 6, background: '#F2F7F5', color: '#14261F', border: '1px solid #B8CEC5', cursor: 'pointer' };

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
  return <SfDialog
    open={open}
    title="这篇文档已被外部修改或另一窗口更新"
    width={760}
    panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
    onClose={() => onLater()}
    footer={<div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
      <span style={{ fontSize: 15, color: '#55676B' }}>自动保存已暂停，不会覆盖最新版本。</span>
      <span style={{ flex: 1 }} />
      <button type="button" style={secondaryStyle} disabled={busy} onClick={onLater}>暂不处理</button>
      <button type="button" style={secondaryStyle} disabled={busy} onClick={onSaveAsNew}>另存为新文档保留我的修改</button>
      <button type="button" style={primaryStyle} disabled={busy} onClick={onReload}>重新加载最新版本</button>
    </div>}
  >
    <div style={bodyStyle}>
      <p style={{ margin: 0 }}>这篇文档已被外部修改或另一窗口更新。你的修改没有覆盖服务器版本，请选择安全处理方式。</p>
      {message && <p style={{ margin: 0, color: '#8A3B16' }}>{message}</p>}
      {typeof latestText === 'string' && <p style={{ margin: 0, fontSize: 15 }}>字数对比：{diffSummary(localText, latestText)}</p>}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 10 }}>
        <section style={boxStyle} aria-label="你当前的编辑内容">
          <strong style={{ fontSize: 16 }}>你当前的编辑内容（未保存）</strong>
          <div style={{ fontSize: 15 }}>{textCount(localText)} 字</div>
          <div style={{ fontSize: 15, wordBreak: 'break-word' }}>{previewText(localText) || '（空）'}</div>
        </section>
        <section style={boxStyle} aria-label="最新服务器版本">
          <strong style={{ fontSize: 16 }}>最新服务器版本（重新拉取）</strong>
          {latestLoading && <div style={{ fontSize: 15 }}>正在读取最新版本…</div>}
          {latestError && <div style={{ fontSize: 15, color: '#a32d24' }}>{latestError}</div>}
          {latestKnown && <>
            <div style={{ fontSize: 15 }}>{textCount(latestText!)} 字{latestVersion != null ? ` · v${latestVersion}` : ''}</div>
            <div style={{ fontSize: 15, wordBreak: 'break-word' }}>{previewText(latestText!) || '（空）'}</div>
          </>}
          {!latestLoading && !latestError && !latestKnown && <div style={{ fontSize: 15 }}>尚未读取</div>}
        </section>
      </div>
      {actionError && <p role="alert" style={{ margin: 0, color: '#a32d24' }}>{actionError}</p>}
      <p style={{ margin: 0, fontSize: 15, color: '#55676B' }}>「重新加载最新版本」会放弃你当前未保存的修改；「另存为新文档保留我的修改」会以新标题新建文档，原最新版本不会被覆盖。</p>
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
  return <SfDialog
    open={open}
    title={title}
    width={560}
    panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
    onClose={() => onCancel()}
    footer={<div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button type="button" style={secondaryStyle} disabled={busy} onClick={onCancel}>取消离开</button>
      <button type="button" style={secondaryStyle} disabled={busy} onClick={onDiscardAndLeave}>放弃更改离开</button>
      <button type="button" style={primaryStyle} disabled={busy} onClick={onRetrySaveAndLeave}>重试保存并离开</button>
    </div>}
  >
    <div style={bodyStyle}>
      <p style={{ margin: 0 }}>{detail}</p>
      {message && <p style={{ margin: 0, color: '#8A3B16' }}>{message}</p>}
    </div>
  </SfDialog>;
}
