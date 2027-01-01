import { useStudio } from '../../atelier/studioContext.ts';
import { useEffect, useRef, useState } from 'react';
import type { N1OutcomeItem, N1OutcomeVersion } from '../../../shared/stage-n1-contracts.ts';
import { Icon, mediaUrl, planName, webUrl } from './common.tsx';

import { Plate } from '../../atelier/Print.tsx';
import { Tidemark } from '../../atelier/Tidemark.tsx';

export function Landscape() {
  return <div className="pf-water" aria-hidden="true"><Tidemark/><Plate subject="studio"/></div>;
}

export function Brief({ item }: { item: N1OutcomeItem }) {
  return <div className="pf-brief">
    <Landscape />
    <div className="pf-brief-copy">
      {item.status === 'blocked' && <p className="pf-reason">{item.blockReason || '暂未说明受阻原因'}</p>}
      {item.progressNote && <p className="pf-copy">进展 · {item.progressNote}</p>}
      <strong>交付约定</strong>
      <p className="pf-copy">{item.spec || '还没有填写交付要求。'}</p>
    </div>
  </div>;
}

function ImagePreview({ url, title, fail }: { url: string; title: string; fail: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const restoreFocus = () => {
    try { trigger.current?.focus({ preventScroll: true }); } catch { /* focus restore is best effort */ }
  };
  const closeView = () => {
    const element = dialog.current;
    if (element?.close) element.close();
    else element?.removeAttribute('open');
    setOpen(false);
    restoreFocus();
  };
  return <>
    <button ref={trigger} className="pf-zoom" aria-label={`放大查看 ${title}`} onClick={() => {
      const element = dialog.current;
      // R-19：用非模态浮卡查看原图，不进入 top layer、不铺全屏背板，避免遮挡或禁用宿主窗体控制。
      setOpen(true);
      if (element?.show) element.show();
      else element?.setAttribute('open', '');
    }}><img src={url} referrerPolicy="no-referrer" alt={title} onError={fail} /><Icon name="zoom" /></button>
    <dialog className="pf-lightbox" ref={dialog} aria-label={`查看原图 ${title}`}
      onCancel={event => { event.preventDefault(); closeView(); }}
      onClose={() => { setOpen(false); restoreFocus(); }}>
      {open && <>
        <img src={url} referrerPolicy="no-referrer" alt={title} />
        <button type="button" className="sf-btn sf-btn-sm" onClick={closeView}><Icon name="close" />关闭大图</button>
      </>}
    </dialog>
  </>;
}

function PathFallback({ uri }: { uri: string }) {
  const [status, setStatus] = useState('');
  return <div className="pf-path">
    <p>当前地址无法直接预览。可以复制后在原位置查看。</p>
    <code>{uri}</code>
    <button type="button" className="sf-btn sf-btn-sm" onClick={async () => {
      try { await navigator.clipboard.writeText(uri); setStatus('已复制'); }
      catch { setStatus('请选中上方地址手动复制'); }
    }}>复制地址</button>
    <span role="status">{status}</span>
  </div>;
}

export interface Playback {
  setMedia: (player: HTMLMediaElement | null) => void;
  onTime: (position: number) => void;
}

/** Share the reading or playback position between the spread and its review view. */
export function Artwork({ version, playback, positions }: {
  version: N1OutcomeVersion; playback?: Playback; positions: Map<string, number>;
}) {
  const studio = useStudio();
  const canvas = useRef<HTMLDivElement>(null);
  useEffect(()=>{
    if (studio && studio.tab !== "project") {
      canvas.current?.querySelectorAll<HTMLMediaElement>("audio,video").forEach(player=>player.pause());
    }
  },[studio?.tab]);
  const [failed, setFailed] = useState(false);
  const { kind, uri, title } = version;
  const url = kind === 'link' || kind === 'file' ? webUrl(uri) : mediaUrl(uri);
  const fail = () => setFailed(true);
  const player = {
    controls: true, preload: 'metadata', src: url, 'aria-label': title, onError: fail,
    ref: playback?.setMedia,
    onLoadedMetadata: (e: { currentTarget: HTMLMediaElement }) => {
      const previous = positions.get(version.id);
      const media = e.currentTarget;
      if (previous && Number.isFinite(media.duration) && previous < media.duration) media.currentTime = previous;
    },
    onTimeUpdate: (e: { currentTarget: HTMLMediaElement }) => {
      const media = e.currentTarget;
      positions.set(version.id, media.ended ? 0 : media.currentTime);
      playback?.onTime(media.currentTime);
    },
  };
  const file = kind === 'text' ? `${title}.txt` : title;
  return <div className="pf-artwork">
    <div ref={canvas} className="pf-canvas" data-medium={kind}>
      {kind === 'text' ? <article className="pf-manuscript" tabIndex={0}
        ref={node => { if (node) node.scrollTop = positions.get(version.id) ?? 0; }}
        onScroll={e => positions.set(version.id, e.currentTarget.scrollTop)}>{uri}</article>
        : !url || failed ? <PathFallback uri={uri} />
        : kind === 'image' ? <ImagePreview url={url} title={title} fail={fail} />
        : kind === 'video' ? <video {...player} />
        : kind === 'audio' ? <div className="pf-audio"><Icon name="audio" size={48} /><audio {...player} /></div>
        : <a className="pf-link" href={url} target="_blank" rel="noopener noreferrer"><Icon name={kind} size={32} />{title}</a>}
    </div>
    <div className="pf-caption">
      <span className="pf-clip" title={title}>{title}</span>
      {kind === 'text' ? <a download={file} href={`data:text/plain;charset=utf-8,${encodeURIComponent(uri.toWellFormed())}`}>下载文稿</a>
        : url && (webUrl(url) ? <a href={url} target="_blank" rel="noopener noreferrer">{kind === 'link' ? '打开链接' : '打开原件'}<Icon name="link" /></a>
          : <a download={file} href={url}>下载原件</a>)}
    </div>
  </div>;
}

export function Preview({ groups, version, select, playback, organize, busy, item, positions }: {
  item: N1OutcomeItem; positions: Map<string, number>;
  groups: N1OutcomeVersion[][]; version?: N1OutcomeVersion; select: (version: N1OutcomeVersion) => void;
  playback: Playback; organize: (mode: 'linear' | 'parallel') => void; busy: boolean;
}) {
  const [compare, setCompare] = useState(false);
  if (!version) return <section className="pf-preview" aria-label="作品预览">
    <Brief item={item} />
  </section>;
  // The service can regroup deliveries from the latest request only.
  const cutoff = item.events.findLastIndex(e => e.kind === 'accept' || (e.kind === 'ask' && e.isRevision));
  const batch = new Set(item.events.slice(cutoff + 1).filter(e => e.kind === 'delivery').map(e => e.deliveryId));
  const canOrganize = cutoff === -1 ? item.versions.length > 1 : item.versions.filter(v => batch.has(v.id)).length > 1;
  const group = groups.find(g => g[0].groupId === version.groupId)!;
  const comparing = compare && group.length > 1;
  const start = Math.min(Math.floor(group.indexOf(version) / 3) * 3, Math.max(0, group.length - 3));
  const visible = comparing ? group.slice(start, start + 3) : [version];
  return <section className="pf-preview" aria-label="作品预览">
    <div className="pf-version-controls">
      <div className="pf-row" role="group" aria-label="版本切换">
        {groups.map((g, index) => <button type="button" className="sf-btn sf-btn-sm" key={g[0].groupId} disabled={busy} aria-pressed={group === g}
          onClick={() => { if (group !== g) { setCompare(false); select(g[0]); } }}>第 {index + 1} 版</button>)}
      </div>
      {group.length > 1 && <div className="pf-row" role="group" aria-label="方案切换">
        {group.map((v, i) => <button type="button" className="sf-btn sf-btn-sm" key={v.id} disabled={busy} aria-pressed={version === v} onClick={() => select(v)}>{planName(i)}</button>)}
        <button type="button" className="sf-btn sf-btn-sm" aria-pressed={comparing} onClick={() => setCompare(!compare)}><Icon name="compare" />{comparing ? '退出对比' : '并排对比'}</button>
      </div>}
    </div>
    <div className="pf-panes" data-compare={comparing}>
      {visible.map(v => <div key={v.id} className="pf-pane" data-selected={version === v}>
        {comparing && <button type="button" className="sf-btn sf-btn-sm" aria-pressed={version === v} disabled={busy} onClick={() => select(v)}>
          {planName(group.indexOf(v))} · {version === v ? '正在跟进' : '跟进此案'}
        </button>}
        <Artwork key={v.id} version={v} positions={positions} playback={version === v ? playback : undefined} />
      </div>)}
    </div>
    {canOrganize && <div className="pf-row pf-organize">
      <span className="pf-hint">整理最近交付</span>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => organize('linear')}>按先后顺序排</button>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => organize('parallel')}>并排作方案对比</button>
    </div>}
  </section>;
}
