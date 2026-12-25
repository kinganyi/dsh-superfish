import { useRef, useState, type RefObject } from 'react';
import type { N1OutcomeVersion } from '../../../shared/stage-n1-contracts.ts';
import { Icon, mediaUrl, planName, webUrl } from './common.tsx';

export function Thumbnail({ version }: { version?: N1OutcomeVersion }) {
  const [failed, setFailed] = useState(false);
  if (!version) return <span className="pf-thumb pf-placeholder"><Icon name="wait" size={32} />等待首次交付</span>;
  const { kind, uri, title } = version;
  const url = mediaUrl(uri);
  if (kind === 'text') return <span className="pf-thumb pf-excerpt"><span>{uri.slice(0, 320)}</span></span>;
  if (kind === 'image' && url && !failed) return <span className="pf-thumb"><img loading="lazy" src={url} alt={title} onError={() => setFailed(true)} /></span>;
  if (kind === 'video') return <span className="pf-thumb pf-movie">
    {url && !failed && <video muted preload="metadata" src={url} onError={() => setFailed(true)} aria-hidden="true" />}
    <span><Icon name="play" size={24} />视频</span>
  </span>;
  return <span className="pf-thumb pf-placeholder">
    <Icon name={kind === 'audio' || kind === 'link' ? kind : 'file'} size={32} />
    {kind === 'audio' ? '音频' : kind === 'image' ? '图片暂不可预览' : <span className="pf-clip">{title}</span>}
  </span>;
}

function ImagePreview({ url, title, fail }: { url: string; title: string; fail: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button className="pf-zoom" aria-label={`放大查看 ${title}`} onClick={() => {
      const element = dialog.current;
      if (element?.showModal) element.showModal();
      else element?.setAttribute('open', '');
    }}><img src={url} alt={title} onError={fail} /><Icon name="zoom" /></button>
    <dialog className="pf-lightbox" ref={dialog} aria-label={`查看原图 ${title}`}>
      <img src={url} alt={title} />
      <button onClick={() => {
        if (dialog.current?.close) dialog.current.close();
        else dialog.current?.removeAttribute('open');
      }}><Icon name="close" />关闭大图</button>
    </dialog>
  </>;
}

function PathFallback({ uri }: { uri: string }) {
  const [status, setStatus] = useState('');
  return <div className="pf-path">
    <p>当前地址无法直接预览。可以复制后在原位置查看。</p>
    <code>{uri}</code>
    <button onClick={async () => {
      try { await navigator.clipboard.writeText(uri); setStatus('已复制'); }
      catch { setStatus('请选中上方地址手动复制'); }
    }}>复制地址</button>
    <span role="status">{status}</span>
  </div>;
}

export interface Playback {
  media: RefObject<HTMLMediaElement | null>;
  onTime: (position: number) => void;
}

function Artwork({ version, playback }: { version: N1OutcomeVersion; playback?: Playback }) {
  const [failed, setFailed] = useState(false);
  const { kind, uri, title } = version;
  const url = kind === 'link' || kind === 'file' ? webUrl(uri) : mediaUrl(uri);
  const fail = () => setFailed(true);
  const player = {
    controls: true, preload: 'metadata', src: url, 'aria-label': title, onError: fail,
    ref: (node: HTMLMediaElement | null) => { if (playback) playback.media.current = node; },
    onTimeUpdate: (e: { currentTarget: HTMLMediaElement }) => playback?.onTime(e.currentTarget.currentTime),
  };
  const file = kind === 'text' ? `${title}.txt` : title;
  return <div className="pf-artwork">
    <div className="pf-canvas">
      {kind === 'text' ? <article className="pf-manuscript">{uri}</article>
        : !url || failed ? <PathFallback uri={uri} />
        : kind === 'image' ? <ImagePreview url={url} title={title} fail={fail} />
        : kind === 'video' ? <video {...player} />
        : kind === 'audio' ? <div className="pf-audio"><Icon name="audio" size={48} /><audio {...player} /></div>
        : <a className="pf-link" href={url} target="_blank" rel="noopener noreferrer"><Icon name={kind} size={32} />{title}</a>}
    </div>
    <div className="pf-caption">
      <span className="pf-clip" title={title}>{title}</span>
      {kind === 'text' ? <a download={file} href={`data:text/plain;charset=utf-8,${encodeURIComponent(uri)}`}>下载文稿</a>
        : url && (webUrl(url) ? <a href={url} target="_blank" rel="noopener noreferrer">{kind === 'link' ? '打开链接' : '打开原件'}<Icon name="link" /></a>
          : <a download={file} href={url}>下载原件</a>)}
    </div>
  </div>;
}

export function Preview({ groups, version, select, playback, organize, busy }: {
  groups: N1OutcomeVersion[][]; version?: N1OutcomeVersion; select: (version: N1OutcomeVersion) => void;
  playback: Playback; organize: (mode: 'linear' | 'parallel') => void; busy: boolean;
}) {
  const [compare, setCompare] = useState(false);
  if (!version) return <section className="pf-preview pf-placeholder" aria-label="作品预览">
    <Icon name="wait" size={48} />等待首次交付
  </section>;
  const group = groups.find(g => g[0].groupId === version.groupId)!;
  const comparing = compare && group.length > 1;
  const start = Math.min(Math.floor(group.indexOf(version) / 3) * 3, Math.max(0, group.length - 3));
  const visible = comparing ? group.slice(start, start + 3) : [version];
  return <section className="pf-preview" aria-label="作品预览">
    <div className="pf-version-controls">
      <div className="pf-row" role="group" aria-label="版本切换">
        {groups.map((g, index) => <button key={g[0].groupId} disabled={busy} aria-pressed={group === g}
          onClick={() => { if (group !== g) { setCompare(false); select(g[0]); } }}>第 {index + 1} 版</button>)}
      </div>
      {group.length > 1 && <div className="pf-row" role="group" aria-label="方案切换">
        {group.map((v, i) => <button key={v.id} disabled={busy} aria-pressed={version === v} onClick={() => select(v)}>{planName(i)}</button>)}
        <button aria-pressed={comparing} onClick={() => setCompare(!compare)}><Icon name="compare" />{comparing ? '退出对比' : '并排对比'}</button>
      </div>}
    </div>
    <div className="pf-panes" data-compare={comparing}>
      {visible.map(v => <div key={v.id} className="pf-pane" data-selected={version === v}>
        {comparing && <button aria-pressed={version === v} disabled={busy} onClick={() => select(v)}>
          {planName(group.indexOf(v))} · {version === v ? '正在跟进' : '跟进此案'}
        </button>}
        <Artwork version={v} playback={version === v ? playback : undefined} />
      </div>)}
    </div>
    {(groups.length > 1 || group.length > 1) && <div className="pf-row pf-organize">
      <span className="pf-hint">整理最近交付</span>
      <button disabled={busy} onClick={() => organize('linear')}>按先后顺序排</button>
      <button disabled={busy} onClick={() => organize('parallel')}>并排作方案对比</button>
    </div>}
  </section>;
}
