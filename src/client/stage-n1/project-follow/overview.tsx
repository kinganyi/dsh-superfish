import { useStudio } from '../../atelier/studioContext.ts';
import { Diver } from '../../pages/bots/Mariners.tsx';
import { Tidemark } from '../../atelier/Tidemark.tsx';
import { Plate, Stamp } from '../../atelier/Print.tsx';
import { mediaUrl } from './common.tsx';
import { SESSION_STATUS_META } from '../../i18n-labels.ts';
import { useEffect, useRef, useState } from 'react';
import {
  N1_OUTCOME_STATUS_LABELS, type N1BotOption, type N1OutcomeItem, type N1OutcomeStatus,
  type N1SessionBinding,
} from '../../../shared/stage-n1-contracts.ts';
import { Avatars, Badge, currentVersion, fieldRoleText, groupVersions, Icon, versionName, When, type Workspace } from './common.tsx';
import { Artwork, Brief, Landscape } from './preview.tsx';
import type { FollowMemory } from './follow.tsx';
import { QuickSessionDialog } from './quick-session.tsx';
import { SfPlusIcon } from '../../components/ui/icons.ts';
import { CommissionFields } from '../../commission/CommissionFields.tsx';
import { CommissionReceiptPanel } from '../../commission/CommissionReceipt.tsx';
import type { CommissionDraft, CommissionFieldErrors, CommissionReceiptModel } from '../../commission/types.ts';
import {
  buildCommissionInput, createCommissionDraft, draftFromOutcome, resolveCommissionTeam, validateCommissionDraft,
} from '../../commission/draft.ts';
import { describeInitialReceipt } from '../../commission/receipt.ts';

// The shelf is visible on entry. Opening the project must not ping a third
// party with every remote image URL a contributor has attached.
function localThumbnail(uri: string) {
  const url = mediaUrl(uri);
  if (!url) return;
  if (/^data:image\//i.test(url)) return url;
  try {
    const candidate = new URL(url, document.baseURI);
    if (candidate.origin === location.origin && candidate.origin !== 'null') return url;
  } catch { /* Keep the brief available when the address is malformed. */ }
}

export function RequirementForm({ workspace, item, cancel, saved, bots }: {
  workspace: Workspace; item?: N1OutcomeItem; cancel: () => void; saved: (item: N1OutcomeItem) => void; bots?: N1BotOption[];
}) {
  const { client, data: { project, sessions }, busy, run, patch } = workspace;
  const [draft, setDraft] = useState<CommissionDraft>(() => item ? draftFromOutcome(item) : createCommissionDraft());
  const [fieldErrors, setFieldErrors] = useState<CommissionFieldErrors>({});
  // 内联绑定在途状态由 CommissionFields 上抛：在途时禁用主按钮并阻止回车绕过。
  const [binding, setBinding] = useState(false);
  const [note, setNote] = useState('');
  const [needsSessionRefresh, setNeedsSessionRefresh] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [botOptions, setBotOptions] = useState<N1BotOption[]>(bots ?? []);
  const [botLoading, setBotLoading] = useState(false);
  const [botError, setBotError] = useState('');
  useEffect(() => { if (bots && bots.length) { setBotOptions(bots); setBotError(''); } }, [bots]);

  async function loadQuickBots() {
    setBotLoading(true); setBotError('');
    try {
      const list = await client.listBots();
      setBotOptions(list ?? []);
      setBotError('');
    } catch {
      setBotError('伙伴列表加载失败，请稍后重试。');
    } finally { setBotLoading(false); }
  }

  async function openQuickNew() {
    setNote(''); setNeedsSessionRefresh(false); setBotError('');
    setQuickOpen(true);
    if (!botOptions.length) await loadQuickBots();
  }

  async function afterSessionCreated(info?: { sessionUid?: string; hostSessionId?: string }) {
    const before = new Set(sessions.map(s => s.sessionUid));
    let fresh: N1SessionBinding[] | null = null;
    try { fresh = await client.listProjectSessions(project.id); } catch { fresh = null; }
    setQuickOpen(false);
    if (!fresh) {
      setNeedsSessionRefresh(true);
      setNote('会话已创建，但负责会话列表刷新失败，请点击“重试刷新”重试。');
      return;
    }
    const merged = new Map([...sessions, ...fresh].map(s => [s.sessionUid, s]));
    const nextSessions = [...merged.values()];
    patch({ sessions: nextSessions });
    let newUid = info?.sessionUid && merged.has(info.sessionUid) ? info.sessionUid : '';
    if (!newUid && info?.hostSessionId) {
      newUid = nextSessions.find(s => s.hostSessionId === info.hostSessionId && !before.has(s.sessionUid))?.sessionUid ?? '';
    }
    if (!newUid) newUid = nextSessions.filter(s => !before.has(s.sessionUid)).at(-1)?.sessionUid ?? '';
    if (newUid) setDraft(prev => ({ ...prev, teamSessionUids: Array.from(new Set([...prev.teamSessionUids, newUid])) }));
    setNote(newUid ? '已新建会话并自动勾选为负责会话。' : '会话已创建，但未在当前项目中找到它，请刷新会话列表后勾选。');
    if (!newUid) setNeedsSessionRefresh(true);
  }

  async function retryRefreshSessions() {
    const before = new Set(sessions.map(s => s.sessionUid));
    let fresh: N1SessionBinding[] | null = null;
    try { fresh = await client.listProjectSessions(project.id); } catch { fresh = null; }
    if (!fresh) { setNote('负责会话列表刷新失败，请稍后重试。'); return; }
    const merged = new Map([...sessions, ...fresh].map(s => [s.sessionUid, s]));
    const nextSessions = [...merged.values()];
    patch({ sessions: nextSessions });
    const added = nextSessions.filter(s => !before.has(s.sessionUid));
    if (added.length) setDraft(prev => ({ ...prev, teamSessionUids: Array.from(new Set([...prev.teamSessionUids, ...added.map(s => s.sessionUid)])) }));
    setNeedsSessionRefresh(false);
    setNote(added.length ? `已刷新并自动勾选 ${added.length} 个新增的负责会话。` : '已刷新负责会话列表。');
  }

  const selectedCount = resolveCommissionTeam(draft.teamSessionUids, sessions).selected.length;
  return <form className="pf-stack pf-requirement" aria-label={item ? '编辑需求' : '提出成果需求'} onSubmit={e => {
    e.preventDefault();
    if (busy || binding) return;
    const validation = validateCommissionDraft(draft);
    setFieldErrors(validation.errors);
    if (!validation.ok) return;
    const input = buildCommissionInput(draft, sessions);
    // 创建与编辑分开：编辑只 PATCH 约定，不创建、不投递；创建交给父层处理真实回执。
    // 返回记录必须与当前项目/正在编辑的对象一致，否则不当作成功。
    run(async () => {
      if (item) {
        const result = await client.updateOutcomeRequirement(item.id, input);
        if (!result || result.id !== item.id) throw new Error('服务返回的成果记录与正在编辑的需求不一致，请核对后再操作。');
        saved(result);
      } else {
        const result = await client.createOutcome(project.id, input);
        if (!result || !result.id || result.projectId !== project.id) throw new Error('服务返回的成果记录不属于当前项目，请核对后再操作。');
        saved(result);
      }
    });
  }}>
    <CommissionFields
      draft={draft}
      onChange={next => { setFieldErrors({}); setDraft(next); }}
      sessions={sessions}
      disabled={busy}
      errors={fieldErrors}
      idPrefix={item ? `requirement-edit-${item.id}` : 'requirement-new'}
      adapter={{
        listCandidateSessions: () => client.listCandidateSessions(project.id),
        bindProjectSessions: hostSessionIds => client.bindProjectSessions(project.id, { hostSessionIds }),
        listProjectSessions: () => client.listProjectSessions(project.id),
      }}
      onSessionsChange={next => patch({ sessions: next })}
      onBindingChange={setBinding}
      onNewSession={() => { void openQuickNew(); }}
      newSessionDisabled={busy || binding}
      note={note}
      onRetryRefresh={needsSessionRefresh ? () => { void retryRefreshSessions(); } : undefined}
      renderSessionAvatar={session => <Avatars team={[session]} bots={bots} />}
    />
    {item && <p className="pf-hint">保存只更新约定。如需提醒会话，请在下方推送。</p>}
    {!item && selectedCount > 0 && <p className="pf-hint">创建时会将需求推给选中的 {selectedCount} 个会话。</p>}
    <div className="pf-row"><button type="submit" className="pf-primary" disabled={busy || binding}>{item ? '保存需求' : '创建需求'}</button>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={cancel}>取消</button></div>
    {quickOpen && <QuickSessionDialog open project={project} projects={[project]} bots={botOptions} lockToProject
      botsError={botError} botsLoading={botLoading} onRetryBots={() => { void loadQuickBots(); }}
      onClose={() => setQuickOpen(false)} onSessionCreated={afterSessionCreated} />}
  </form>;
}

const filters = ['all', 'review', 'running', 'blocked', 'pending', 'done'] as const;
const rank: Record<N1OutcomeStatus, number> = { review: 0, blocked: 1, running: 2, pending: 3, done: 4 };

export function Overview({ workspace, bots, open, refresh, active, memory, ledger, setLedger, openTeam }: {
  ledger:boolean; setLedger: (on:boolean)=>void; openTeam:()=>void;
  workspace: Workspace; bots?: N1BotOption[]; open: (item: N1OutcomeItem, versionId?: string) => void; refresh: () => void;
  active: boolean; memory: FollowMemory;
}) {
  const { client, data: { outcomes, sessions, project }, patch, busy } = workspace;
  const studio = useStudio();
  const [atDesk, setAtDesk] = useState<string>();
  const person = sessions.find(s=>s.sessionUid===atDesk);
  const work = person ? outcomes.filter(o=>o.teamSessionUids.includes(person.sessionUid)||o.versions.some(v=>v.bySessionUid===person.sessionUid)) : [];
  const shelf = useRef<HTMLDivElement>(null);
  const directory = useRef<HTMLButtonElement>(null);
  const [creating, setCreating] = useState(false);
  const [receipt, setReceipt] = useState<CommissionReceiptModel | null>(null);
  // 回执与实际项目绑定：切到别的项目时上一项目的回执立即失效，不再展示或重试。
  useEffect(() => {
    setReceipt(previous => previous && previous.projectId === project.id ? previous : null);
  }, [project.id]);
  const returning = useRef(false);
  function backToStudio(){
    returning.current=true;
    setLedger(false);
  }
  useEffect(()=>{
    if(returning.current && !ledger && !creating){
      returning.current=false;
      directory.current?.focus({preventScroll:true});
    }
  },[ledger,creating]);
  const [filter, setFilter] = useState<N1OutcomeStatus | 'all'>('all');
  const [search, setSearch] = useState('');
  const [selection, setSelection] = useState<string>();
  const term = search.trim().toLowerCase();
  const visible = outcomes.filter(o => (filter === 'all' || o.status === filter)
    && [o.name, o.spec, o.blockReason, ...o.versions.map(v => v.title)].some(s => s?.toLowerCase().includes(term)))
    .sort((a, b) => filter === 'all' ? rank[a.status] - rank[b.status] : 0);
  const focus = visible.find(o => o.id === selection) ?? visible[0];
  const [proof, setProof] = useState<{ id: string; versionId?: string }>();
  const reading = !!focus && proof?.id === focus.id && !creating && !ledger;
  const piece = focus && ((reading && focus.versions.find(v=>v.id===proof?.versionId)) || currentVersion(focus));
  const [overflow, setOverflow] = useState(false);
  useEffect(() => {
    const el=shelf.current;
    if (!el || !active || atDesk || creating || ledger || studio && studio.tab !== 'project') return;
    const sync=()=>setOverflow(el.scrollWidth > el.clientWidth + 4);
    sync();
    const observer=typeof ResizeObserver==='function' ? new ResizeObserver(sync) : null;
    observer?.observe(el);
    // Revisit the last artwork after coming back from a colleague or the catalogue.
    const chosen=el.querySelector<HTMLElement>('[data-active=true]');
    if (chosen && el.clientWidth && (chosen.offsetLeft < el.scrollLeft || chosen.offsetLeft + chosen.offsetWidth > el.scrollLeft + el.clientWidth)) {
      chosen.scrollIntoView?.({block:'nearest',inline:'nearest'});
    }
    return ()=>observer?.disconnect();
  },[active, atDesk, creating, ledger, visible.length, focus?.id, studio?.tab]);
  function preview(o: N1OutcomeItem, moveFocus=false) {
    setSelection(o.id);
    setProof({ id:o.id, versionId:currentVersion(o)?.id });
    if (moveFocus) shelf.current?.querySelectorAll<HTMLButtonElement>('.pf-print')[visible.indexOf(o)]?.focus();
  }
  function dismissPreview() {
    setProof(undefined);
    shelf.current?.querySelector<HTMLButtonElement>('[data-active=true] .pf-print')?.focus();
  }
  const group = focus && groupVersions(focus.versions);
  const author = sessions.find(s => s.sessionUid === piece?.bySessionUid);
  const team = focus ? sessions.filter(s => focus.teamSessionUids.includes(s.sessionUid)) : [];
  const attribution = author ? [author] : piece ? [] : team;
  function clearFilters() { setFilter('all'); setSearch(''); }
  function enter(item: N1OutcomeItem) {
    setSelection(item.id);
    open(item, reading && item.id===focus?.id ? piece?.id : undefined);
  }
  const create = <button className="pf-primary" aria-expanded={creating} disabled={busy}
    onClick={() => setCreating(!creating)} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, lineHeight: 1.2 }}><SfPlusIcon size={16} style={{ display: 'block', flex: 'none' }} /><span style={{ lineHeight: 1.2 }}>提出成果需求</span></button>;
  const reload = <button className="pf-quiet" aria-label="刷新成果" title="刷新成果" disabled={busy} onClick={refresh}><Icon name="refresh" /></button>;
  const filtersBar = <div className="pf-filters" role="group" aria-label="成果状态">
        {filters.map(status => {
          const count = status === 'all' ? outcomes.length : outcomes.filter(o => o.status === status).length;
          const text = status === 'all' ? '全部' : N1_OUTCOME_STATUS_LABELS[status];
          if (!ledger && !creating && status!=='all' && count===0 && status!==filter) return null;
          return <button key={status} aria-label={`${text} ${count}`} aria-pressed={filter === status} onClick={() => {setFilter(status);setProof(undefined);}}>
            {text}<span className={status === 'review' && count > 0 ? 'pf-attention' : ''}>{count}</span>
          </button>;
        })}
      </div>;
  const searchField = <label className="pf-search"><Icon name="search" /><input type="search" aria-label="搜索成果" placeholder="搜索成果" value={search} onChange={e => {setSearch(e.target.value); setProof(undefined);}} /></label>;

  const receiptDock = receipt && receipt.projectId === project.id ? (
    <div style={{ flex: 'none', padding: '12px 16px 0', minWidth: 0 }}>
      <CommissionReceiptPanel
        receipt={receipt}
        adapter={client}
        sessions={sessions}
        onChange={setReceipt}
        onDismiss={() => setReceipt(null)}
        dismissLabel="知道了"
      />
    </div>
  ) : null;

  if (person && !ledger && !creating) return <>{receiptDock}<section className="pf-harbor" aria-label="工坊成员">
    <div className="pf-air">
      <Tidemark />
      <div className="pf-team-art">{person.botId
        ? <Diver bot={{botId:person.botId,name:person.botName || person.name}} size={310}/>
        : <Plate subject="mail" />}</div>
      <div className="pf-commission">
        <p className="pf-goal-intro">{fieldRoleText(person.roleKey, person.roleLabel)} · {person.name}</p>
        <h2>{person.botName || person.name}</h2>
        <p className="pf-station" data-mode={person.status}>
          会话{SESSION_STATUS_META[person.status]?.label ?? (person.status==="archived" ? "已归档" : "状态未知")}
          {person.executorModel && <> · {person.executorModel}</>}
        </p>
        <div className="pf-row">
          {person.botId && studio && <button className="pf-primary" onClick={()=>studio.meet(person.botId!)}>伙伴档案</button>}
          {person.hostSessionId && workspace.openSession && <button className="pf-primary" onClick={()=>workspace.run(async()=>workspace.openSession!(person.hostSessionId!))}>进入会话</button>}
          <button className="pf-quiet" onClick={openTeam}>配置会话</button>
        </div>
      </div>
    </div>
    <div className="pf-bench">
      <div className="pf-shelf-top"><button className="pf-quiet" onClick={()=>setAtDesk(undefined)}><Icon name="back"/>回到作品</button>
        <h2>参与的成果</h2>
        {work.length===0 ? <span className="pf-hint">还没有关联的成果</span> : work.map(item=><button className="pf-quiet" key={item.id} onClick={()=>{setAtDesk(undefined);clearFilters();enter(item)}}>{item.name} ↗</button>)}
      </div>
      <div className="pf-lineup">{sessions.map(s=><button type="button" key={s.sessionUid} aria-pressed={s===person} onClick={()=>setAtDesk(s.sessionUid)}>
        {s.botId ? <Diver bot={{botId:s.botId,name:s.botName || s.name}} size={82}/> : <Stamp name="letter" size={44}/>}
        <strong className="pf-clip">{s.botName || s.name}</strong><span className="pf-clip">{s.name}</span>
      </button>)}</div>
    </div>
  </section></>;
  if (!ledger && !creating && outcomes.length) return <>{receiptDock}<section className="pf-harbor" aria-label="项目成果总览台" data-reading={reading}
    onKeyDown={event=>{
      if (event.key==='Escape' && reading && !event.defaultPrevented && !(event.target as Element).closest('dialog,input')) {
        event.stopPropagation(); dismissPreview();
      }
    }}>
    <div className="pf-air">
      <Tidemark/>
      {reading && piece && active && <div key={piece.id} className="pf-easel">
        <Artwork version={piece} positions={memory.positions}/>
      </div>}
      {reading && !piece && <div className="pf-unstamped"><Plate subject="mail"/></div>}
      {!reading && <button type="button" className="pf-studio" onClick={()=>{const first = author ?? team[0] ?? sessions[0]; if (first) setAtDesk(first.sessionUid); else openTeam()}} aria-label="查看工坊成员" title="查看项目中的伙伴与会话">
        <Plate subject="studio"/><span className="pf-meet"><Stamp name="bot" size={20}/> {sessions.length ? "看看谁在做" : "绑定会话"}</span>
      </button>}
      <div className="pf-commission">
        {reading && <button className="pf-unpin" type="button" onClick={dismissPreview}><Icon name="back"/>收起预览</button>}
        {focus && <p className="pf-goal-intro"><Stamp name={piece ? "letter":"quill"} size={22}/> {piece
          ? `${author?.botName || author?.name || piece.byBotName || "项目组"} · ${versionName(group, piece)}`
          : (team.map(s=>s.botName || s.name).join("、") || "尚未指定会话")}</p>}
        <h2 className="pf-book-title">{focus ? `《${focus.name}》` : "未找到成果"}</h2>
        {focus && <p className="pf-despatch">{focus.blockReason ? "受阻 · " + focus.blockReason : focus.progressNote || focus.spec || piece?.summary || (piece ? '作品已送达，可打开查看。' : '还没有收到交付物。')}</p>}
        {reading && focus.versions.length>1 && <label className="pf-versions">
          <select value={piece?.id} aria-label="预览交付版本" onChange={e=>setProof({id:focus.id,versionId:e.target.value})}>
            {focus.versions.map(v=><option key={v.id} value={v.id}>{versionName(group,v)} · {v.title}</option>)}
          </select>
        </label>}
        <div className="pf-row">{focus && <button className="pf-primary" onClick={()=>enter(focus)}>
          {piece ? reading ? (focus.status==='review'?'追问与定稿':'追问与修改') : '打开作品' : '跟进需求'} <Stamp name="quill" size={18}/></button>}
          {reading && (author || team.length) ? <button type="button" className="pf-quiet" onClick={()=>setAtDesk((author ?? team[0]).sessionUid)}>看看谁在做</button> : create}
        </div>
      </div>
    </div>
    <div className="pf-bench">
      <div className="pf-shelf-top"><h2>成果</h2>{reload}
        {filtersBar}
        <span className="pf-grow"/>{searchField}
        {overflow && visible.length>1 && <span className="pf-turn">
          <button type="button" aria-label="上一份成果" disabled={focus===visible[0]} onClick={()=>preview(visible[visible.indexOf(focus)-1])}><Icon name="back"/></button>
          <button type="button" aria-label="下一份成果" disabled={focus===visible.at(-1)} onClick={()=>preview(visible[visible.indexOf(focus)+1])}><Icon name="back"/></button>
        </span>}
        <button ref={directory} className="pf-quiet" onClick={()=>{ setSelection(focus?.id);setLedger(true); }}><Stamp name="cabinet" size={20}/>目录</button>
      </div>
      {visible.length ? <div className="pf-shelf" ref={shelf} onKeyDown={event=>{
        if(event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const next = visible[Math.min(visible.length-1, Math.max(0,visible.indexOf(focus)+(event.key==='ArrowLeft'?-1:1)))];
        if(next){event.preventDefault();preview(next,true);}
      }}>
        {visible.map((o)=>{
          const v = currentVersion(o);
          const thumb = v?.kind === 'image' ? localThumbnail(v.uri) : null;
          return <article key={o.id} data-active={focus===o} data-medium={v?.kind ?? 'letter'} className="pf-print-wrap">
            <button type="button" className="pf-print" aria-pressed={focus===o}
              aria-label={`预览 ${o.name} · ${N1_OUTCOME_STATUS_LABELS[o.status]}`} onClick={()=>reading && focus===o ? dismissPreview() : preview(o)}>
              <span className="pf-stock">
                {!v && <span className="pf-wax" aria-hidden="true"><Stamp name="letter" size={23}/></span>}
                {v && o.status==='done' && <span className="pf-folio-seal" aria-hidden="true">定</span>}
                <span className="pf-title-line"><Badge status={o.status}/><When date={o.updatedAt}/></span>
                <strong>{o.name}</strong>
                <span className="pf-proof">
                  {v?.kind === "image" ? <>
                    <span className="pf-image-hint"><Stamp name="lens" size={24}/>{thumb ? "查看原图" : "打开图片"}</span>
                    {thumb && <img key={thumb} src={thumb} loading="lazy" referrerPolicy="no-referrer" alt="" onError={e=>{e.currentTarget.hidden=true}}/>}
                  </> :
                    v?.kind === "text" ? <span className="pf-proof-text">{v.uri.slice(0,180)}</span> :
                    v && (v.kind==='audio'||v.kind==='video'||v.kind==='file'||v.kind==='link') ? <span className="pf-medium">
                      <Icon size={26} name={v.kind==='video'?'play':v.kind}/><span className="pf-clip">{v.summary || o.spec}</span>
                    </span> :
                      <span className="pf-proof-text">{o.blockReason || o.spec || v?.summary || o.progressNote}</span>}
                </span>
              </span>
            </button>
            <button type="button" className="pf-caption-open" aria-label={`跟进 ${o.name} · ${N1_OUTCOME_STATUS_LABELS[o.status]}`} onClick={()=>enter(o)}>
              <span className="pf-clip">{v?.title || '等待首次交付'}</span><Icon name="back"/>
            </button>
          </article>;
        })}
      </div> : <button type="button" className="pf-quiet" onClick={clearFilters}>没有符合条件的成果，清除筛选</button>}
    </div>
  </section></>;
  return <>{receiptDock}<section className="pf-overview" aria-label="项目成果总览台" onKeyDown={e=>{
    if (e.key==="Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && !creating && ledger && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement || e.target instanceof HTMLTextAreaElement)) {
      e.stopPropagation();backToStudio();
    }
  }} data-blank={!outcomes.length}>
    {!!outcomes.length && <aside className="pf-catalog" aria-label="项目成果目录">
      <div className="pf-index-head">
        {creating ? <strong>新建需求</strong> : <button type="button" className="pf-quiet pf-return" title="返回项目总览 · Esc" onClick={backToStudio}><Icon name="back"/>返回项目总览</button>}
        <span className="pf-grow" />{reload}
      </div>
      <div className="pf-index-head">
        <h2>成果目录</h2><span className="pf-grow"/>{!creating && create}
      </div>
      {searchField}
      {filtersBar}
      <div className="pf-index">
        {visible.map(o => {
          const v = currentVersion(o);
          const selected = o === focus && !creating;
          return <div className="pf-index-entry" key={o.id} data-selected={selected}>
            <button className="pf-bookmark" type="button" aria-pressed={selected} disabled={busy || creating}
              aria-label={`预览 ${o.name} · ${N1_OUTCOME_STATUS_LABELS[o.status]}`} title={o.name} onClick={() => setSelection(o.id)}>
              <span className="pf-meta"><Badge status={o.status} /><When date={o.updatedAt} /></span>
              <strong>{o.name}</strong>
              <span className="pf-index-note pf-clip">{v ? v.title : '等待首次交付'}</span>
              {o.status === 'blocked' && o.blockReason && <span className="pf-clip pf-reason" title={o.blockReason}>{o.blockReason}</span>}
              {!v && o.progressNote && <span className="pf-index-note pf-clip" title={o.progressNote}>进展 · {o.progressNote}</span>}
            </button>
            <button className="pf-forward" aria-label={`跟进 ${o.name} · ${N1_OUTCOME_STATUS_LABELS[o.status]}`}
              title="直接跟进这份成果" disabled={busy || creating} onClick={() => enter(o)}><Icon name="back" /></button>
          </div>;
        })}
      </div>
    </aside>}
    {creating ? <div className="pf-compose">
      <div className="pf-draft-title"><Plate subject="sail" size={136}/><h2>提出成果需求</h2></div>
      <RequirementForm workspace={workspace} bots={bots} cancel={() => setCreating(false)} saved={result => {
        patch({ outcomes: [result, ...outcomes] }); setCreating(false); clearFilters(); setSelection(result.id);
        setReceipt(result.projectId === project.id ? describeInitialReceipt(result, result.teamSessionUids, sessions) : null);
      }} />
    </div> : !outcomes.length ? <div className="pf-invitation">
      <Landscape />
      <div className="pf-invitation-copy">
        <h2>你想收到什么？</h2><strong>还没有成果需求</strong>
        <p>写下想收到的作品，指定负责会话。交付后可以在这里查看原件、比较版本、追问和定稿。</p>
        {project.goalContent && <blockquote>{project.goalContent}</blockquote>}
        <div className="pf-row">{create}{reload}</div>
      </div>
    </div> : !focus ? <div className="pf-empty"><Icon name="search" size={32} />
      <strong>没有符合条件的成果</strong><button onClick={clearFilters}>清除筛选</button>
    </div> : active && <section key={focus.id} className="pf-spread" aria-label="当前成果">
      <div className="pf-spread-head">
        <div className="pf-row"><Badge status={focus.status} />
          {piece && <span className="pf-hint">{versionName(group, piece)}</span>}
          {piece && focus.versions.length > 1 && <button disabled={busy} className="pf-quiet" onClick={() => enter(focus)}>
            <Icon name="compare" />查看全部版本</button>}
        </div>
        <h2 title={focus.name}>《{focus.name}》</h2>
      </div>
      {piece ? <Artwork key={piece.id} version={piece} positions={memory.positions} /> : <Brief item={focus} />}
      {piece && ((focus.status === 'blocked' && focus.blockReason) || focus.progressNote) &&
        <p className="pf-clip pf-reason">{focus.status === 'blocked' ? focus.blockReason : focus.progressNote}</p>}
      <footer className="pf-spread-foot">
        <Avatars team={attribution} bots={bots} />
        <div className="pf-grow">
          <strong className="pf-clip">{piece ? author?.botName || author?.name || piece.byBotName || '未标注交付人'
            : team.map(s => s.botName || s.name).join('、') || '未指定会话'}</strong>
          <When date={piece?.createdAt ?? focus.updatedAt} />
        </div>
        <button className="pf-primary" disabled={busy} onClick={() => enter(focus)}>
          {piece ? focus.status === 'review' ? '追问与定稿' : '追问与修改' : '跟进需求'}<Icon name="back" />
        </button>
      </footer>
    </section>}
  </section></>;
}
