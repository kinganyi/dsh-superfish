import { Plate } from '../../atelier/Print.tsx';
import { useState } from 'react';
import type {
  N1AskPushInput, N1DeliverableKind, N1FollowEventKind, N1OutcomeItem, N1OutcomeVersion, N1PushReceipt,
} from '../../../shared/stage-n1-contracts.ts';
import { Avatars, Badge, currentVersion, groupVersions, Icon, SessionChoices, sessionLabel, versionName, When, type Workspace } from './common.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { RequirementForm } from './overview.tsx';
import { Preview } from './preview.tsx';

const formats: Record<N1DeliverableKind, string> = {
  text: '文稿', image: '图片', video: '视频', audio: '音频', link: '链接', file: '文件',
};
const records: Record<N1FollowEventKind, string> = {
  requirement: '需求', delivery: '交付', ask: '追问', progress: '进展', nudge: '催收',
  blocked: '受阻', accept: '定稿', pm_sort: '整理版本',
};

function Intake({ item, workspace, saved, cancel }: {
  item: N1OutcomeItem; workspace: Workspace; saved: (result: N1OutcomeItem) => void; cancel: () => void;
}) {
  const { client, data: { sessions }, busy, run } = workspace;
  const [title, setTitle] = useState('');
  const [kind, setKind] = useState<N1DeliverableKind>('text');
  const [content, setContent] = useState('');
  const [source, setSource] = useState('');
  return <form className="pf-stack" aria-label="手动收录" onSubmit={e => {
    e.preventDefault();
    run(async () => saved(await client.intakeOutcomeVersion(item.id, {
      title: title.trim(), kind, content: kind === 'text' ? content : content.trim(), fromSessionUid: source || null,
    })));
  }}>
    <label>交付标题<input autoFocus value={title} disabled={busy} onChange={e => setTitle(e.target.value)} /></label>
    <label>作品类型<select value={kind} disabled={busy} onChange={e => setKind(e.target.value as N1DeliverableKind)}>
      {Object.entries(formats).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
    </select></label>
    <label>正文、链接或路径<textarea disabled={busy} value={content} rows={3} onChange={e => setContent(e.target.value)} /></label>
    <label>来源会话<select disabled={busy} value={source} onChange={e => setSource(e.target.value)}>
      <option value="">不指定</option>{sessions.map(s => <option key={s.sessionUid} value={s.sessionUid}>{sessionLabel(s)}</option>)}
    </select></label>
    <div className="pf-row"><button className="pf-primary" disabled={busy || !title.trim() || !content.trim()}>确认收进</button>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={cancel}>取消</button></div>
  </form>;
}

interface Draft extends N1AskPushInput { audience: string }
export interface FollowMemory {
  positions: Map<string, number>;
  drafts: Map<string, Draft>;
  receipts: Map<string, N1PushReceipt>;
}

function Ask({ workspace, item, version, media, time, memory, apply, bind }: {
  workspace: Workspace; item: N1OutcomeItem; version?: N1OutcomeVersion; media: HTMLMediaElement | null; time: number;
  memory: FollowMemory; apply: (result: N1OutcomeItem) => void; bind: () => void;
}) {
  const { data: { sessions, settings }, busy, client, run } = workspace;
  const [sending, setSending] = useState(false);
  const [, redraw] = useState(0);
  const key = JSON.stringify([item.id, version?.id]);
  const audience = JSON.stringify([settings.managerSessionUid, sessions.map(s => [s.sessionUid, s.botId, s.roleTitle,
    s.locationGroup, s.deviceId, s.executorKind, s.executorModel, s.shareRule]).sort()]);
  const available = (id: string) => sessions.some(s => s.sessionUid === id);
  const author = version?.bySessionUid;
  const manager = settings.managerSessionUid;
  const team = item.teamSessionUids.filter(available);
  const preferred = version ? (author && available(author) ? [author] : []) : team;
  const defaults = preferred.length ? preferred : manager && available(manager) ? [manager] : [];
  const previous = memory.drafts.get(key);
  const changed = previous && previous.audience !== audience;
  const draft = previous ?? { audience, text: '', targetSessionUids: defaults, isRevision: !!version && item.status === 'review' };
  const [choosing,choose]=useState(false);
  const targets = changed ? [] : draft.targetSessionUids;
  const receipt = memory.receipts.get(key);
  // The ask contract has no version field. Show the exact context that will
  // accompany the message when the same outcome has several deliveries.
  const context = version && item.versions.length > 1
    ? `【${versionName(groupVersions(item.versions), version)} · ${version.title}】` : '';
  function edit(patch: Partial<N1AskPushInput>) {
    memory.drafts.set(key, { ...draft, targetSessionUids: targets, audience, ...patch });
    redraw(n => n + 1);
  }
  function push() {
    const text = draft.text.trim();
    if (!text || !targets.length || busy) return;
    const input: N1AskPushInput = { text: context ? `${context}\n${text}` : text, targetSessionUids: targets, isRevision: draft.isRevision };
    if (draft.timecodeSec != null) input.timecodeSec = draft.timecodeSec;
    run(async () => {
      setSending(true);
      memory.receipts.delete(key);
      try {
        const result = await client.pushOutcomeAsk(item.id, input);
        memory.receipts.set(key, result.receipt);
        // A partial send keeps only failed recipients, not sessions already queued.
        if (result.receipt.failedCount) {
          const failed = result.receipt.perSession.filter(s => s.status === 'failed').map(s => s.sessionUid);
          edit({ targetSessionUids: failed.filter(available) });
        } else memory.drafts.delete(key);
        apply(result.outcome);
      } finally { setSending(false); }
    });
  }
  return <section className="pf-ask" aria-label="追问这份成果">
    <div className="pf-address"><span>发给</span><button aria-label={"选择收件人 · "+(sessions.filter(s=>targets.includes(s.sessionUid)).map(s=>s.name).join("、")||"未选择")} aria-expanded={choosing} disabled={busy} onClick={()=>choose(!choosing)}>
      <Avatars team={sessions.filter(s=>targets.includes(s.sessionUid))}/>
      <span className="pf-clip">{targets.length>1?targets.length+" 个会话":sessions.find(s=>targets.includes(s.sessionUid))?.name??"选择会话"}</span><Icon name="down"/></button></div>
    {(choosing||!sessions.length)&&<div className="pf-addresses">
    <SessionChoices sessions={sessions} selected={targets} label="推给会话" disabled={busy} change={ids => edit({ targetSessionUids: ids })}
      empty={<button disabled={busy} onClick={bind}>先绑定项目会话</button>} />
      {!!sessions.length&&<button className="pf-quiet" onClick={()=>choose(false)}>完成选择</button>}</div>}
    {context&&<span className="pf-hint pf-clip" title={context}>关于 {context}</span>}
    <label>问题或修改意见<textarea disabled={busy} value={draft.text} rows={3} placeholder={draft.isRevision?"写下希望下一版如何调整…":"想了解哪一部分的进展？"}
      onChange={e => edit({ text: e.target.value })} /></label>
    <div className="pf-row">
      <label className="pf-check"><input type="checkbox" disabled={busy} checked={draft.isRevision}
        onChange={e => edit({ isRevision: e.target.checked })} />要求交出新一版</label>
      {media && <button className="pf-quiet" disabled={busy} onClick={() => {
        const position = media.currentTime;
        if (Number.isFinite(position)) edit({ timecodeSec: Math.round(position * 10) / 10 });
      }}>带上当前播放位置（{time.toFixed(1)} 秒）</button>}
      {draft.timecodeSec != null && <button className="pf-time" disabled={busy} aria-label="移除时间标记" onClick={() => edit({ timecodeSec: null })}>
        {draft.timecodeSec.toFixed(1)} 秒<Icon name="close" /></button>}
    </div>
    {changed && <p className="pf-reason">会话配置已变化，草稿已保留，请重新选择收件人。</p>}

    {receipt && <div className="pf-receipt" role="status">
      {receipt.failedCount < receipt.requestedCount && <Plate subject="mail" size={75}/>}
      <div>{receipt.honestSummary}
      {receipt.perSession.length > 0 && <details><summary>逐个查看回执</summary>
        {receipt.perSession.map(result=><p key={result.sessionUid}>
          <b>{sessions.find(s=>s.sessionUid===result.sessionUid)?.name ?? '原会话'}</b> · {result.status==='running' ? '已在运行' : result.status==='failed' ? '未能投递' : '已排队，尚未确认运行'}
          {result.message && <> · {result.message}</>}
        </p>)}
      </details>}
      </div></div>}
    <div className="pf-row"><span className="pf-grow pf-hint">{draft.isRevision ? '要求修改并交付新版' : '只问进展，不要求改稿'}</span>
      <button className="pf-primary" disabled={busy || !draft.text.trim() || !targets.length} onClick={push}><Icon name="send" />{sending ? <SfLoading variant="compact" label="发送中…" /> : '推送'}</button>
    </div>
  </section>;
}

export function Follow({ workspace, item, back, bind, refresh, memory, initialVersion }: {
  initialVersion?: string;
  workspace: Workspace; item: N1OutcomeItem; back: () => void; bind: () => void; refresh: () => void; memory: FollowMemory;
}) {
  const { data: { outcomes, sessions }, client, busy, run, patch } = workspace;
  const [selected, setSelected] = useState(initialVersion);
  const [editor, setEditor] = useState<'intake' | 'requirement'>();
  const [time, setTime] = useState(0);
  const [media, setMedia] = useState<HTMLMediaElement | null>(null);
  const playback = { setMedia, onTime: setTime };
  const version = item.versions.find(v => v.id === selected) ?? currentVersion(item);
  const groups = groupVersions(item.versions);
  const author = sessions.find(s => s.sessionUid === version?.bySessionUid);
  const label = (id: string) => sessions.find(s => s.sessionUid === id)?.name ?? '已解绑会话';
  const select = (v: N1OutcomeVersion) => { if (v.id !== version?.id) setTime(0); setSelected(v.id); };
  function apply(result: N1OutcomeItem) {
    patch({ outcomes: outcomes.map(o => o.id === result.id ? result : o) });
  }
  const close = () => setEditor(undefined);
  return <section className="pf-follow" aria-label="单成果作品跟进台">
    <div className="pf-stage">
      <div className="pf-row"><button autoFocus disabled={busy} className="pf-quiet" onClick={back}><Icon name="back" />返回成果总览</button>
        <button aria-label="刷新成果" title="刷新成果" className="pf-quiet" disabled={busy} onClick={refresh}><Icon name="refresh" /></button>
      </div>
      <Preview item={item} positions={memory.positions} groups={groups} version={version} select={select} playback={playback} busy={busy}
        organize={mode => run(async () => { const result = await client.organizeOutcomeGroups(item.id, { mode });
          if (version) select(version); apply(result); })} />
    </div>
    <aside className="pf-rail" aria-label="成果跟进">
      <div className="pf-summary">
        <div className="pf-row"><Badge status={item.status} />
          {version && <span className="pf-hint">{versionName(groups, version)}{item.status === 'done' && currentVersion(item)?.id === version.id && ' · 定稿版本'}</span>}
          <span className="pf-grow" />
          {version && item.status === 'review' && <button className="pf-accept" disabled={busy} onClick={() => run(async () => {
            apply(await client.acceptOutcomeVersion(item.id, version.id)); select(version);
          })}>定稿这版</button>}
        </div>
        <h2>{item.name}</h2>
        <div className="pf-row"><button disabled={busy} onClick={() => setEditor(editor === 'requirement' ? undefined : 'requirement')} aria-expanded={editor === 'requirement'}><Icon name="pencil" />编辑需求</button>
          <button disabled={busy} onClick={() => setEditor(editor === 'intake' ? undefined : 'intake')} aria-expanded={editor === 'intake'}><Icon name="folder" />收进成果</button></div>
        {editor === 'requirement' ? <RequirementForm workspace={workspace} item={item} cancel={close} saved={result => { apply(result); close(); }} />
          : version && <p className="pf-copy">{item.spec || '还没有填写交付要求。'}</p>}
        {editor === 'intake' && <Intake workspace={workspace} item={item} cancel={close} saved={result => {
          apply(result); setSelected(result.versions.at(-1)?.id); setTime(0); close();
        }} />}
        {version && <div className="pf-delivery">
          <div className="pf-row"><strong className="pf-grow">{author ? sessionLabel(author) : version.byBotName || '未标注来源会话'}</strong><When date={version.createdAt} /></div>
          {version.summary && <p className="pf-copy">{version.summary}</p>}
          <div className="pf-row"><button disabled={busy} onClick={() => workspace.openArtifactReview?.(version.id)}>成果审阅与批注</button>
            {author?.hostSessionId && workspace.openSession &&
              <button disabled={busy} onClick={() => workspace.openSession?.(author.hostSessionId!)}>去交付会话<Icon name="link" /></button>}</div>
        </div>}
        {(item.status === 'running' || item.status === 'blocked') && <div className="pf-progress">
          {version && <p className={item.status === 'blocked' ? 'pf-reason' : ''}>{item.status === 'blocked' ? item.blockReason || '暂未说明受阻原因' : item.progressNote || '等待交付'}</p>}
          <span className="pf-hint">{item.maxNudgeRounds === 0 ? '自动催收已关闭' :
            <>已自动催收 {item.nudgeCount} / {item.maxNudgeRounds} 次</>}</span>
        </div>}
        <details><summary>跟进记录（{item.events.length}）</summary>
          {!item.events.length && <p className="pf-hint">暂无记录。</p>}
          {item.events.slice().reverse().map(e => {
            const delivery = item.versions.find(v => v.id === e.deliveryId);
            return <article className="pf-entry" key={e.id}>
              <div className="pf-row"><strong>{records[e.kind]}</strong><When date={e.createdAt} /></div>
              <p className="pf-hint">{(e.targetLabels.length ? e.targetLabels : e.targetSessionUids.map(label)).join('、')}
                {e.timecodeSec != null && ` · ${e.timecodeSec.toFixed(1)} 秒`}</p>
              <p className="pf-copy">{delivery ? e.text.replace(/第\s*\d+\s*版/g, versionName(groups, delivery)) : e.text}</p>
              {delivery && <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => select(delivery)}>查看{versionName(groups, delivery)}</button>}
            </article>;
          })}
        </details>
      </div>
      <Ask workspace={workspace} item={item} version={version} media={media} time={time} memory={memory} apply={apply} bind={bind} />
    </aside>
  </section>;
}
