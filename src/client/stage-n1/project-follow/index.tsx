import { useStudio } from '../../atelier/studioContext.ts';
import { usePolling } from '../../hooks/usePolling.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { N1ProjectSummary, StageN1ProjectNavTarget, StageN1ProjectPageProps } from '../../../shared/stage-n1-contracts.ts';
import { Stamp } from '../../atelier/Print.tsx';
import { Avatars, Icon, useCommand, useLoad, type ProjectData, type Workspace } from './common.tsx';
import { Follow, type FollowMemory } from './follow.tsx';
import { Landscape } from './preview.tsx';
import { Overview } from './overview.tsx';
import { panels, type Panel } from './panels.tsx';
import { projectStyles } from './styles.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfPlusIcon } from '../../components/ui/icons.ts';
import { LibraryManagerModal } from '../../library-core/LibraryManagerModal.tsx';
import { ArtifactReviewDialog } from './artifact-review.tsx';
import { QuickSessionDialog } from './quick-session.tsx';
import { clearGoalDraft, loadGoalDraft, saveGoalDraft } from './goalDraftStore.ts';
import { fetchSuperfish, type ProjectSummaryDto } from '../../api.ts';

/** 壳层交付物深链的一次性请求：按真实 deliveryId 打开成果审阅弹窗。 */
export interface ProjectArtifactNavTarget {
  readonly deliveryId: string;
  readonly seq: number;
}

export type ProjectFollowPageProps = StageN1ProjectPageProps & {
  readonly artifactNav?: ProjectArtifactNavTarget;
  /** 结果回报：true = 已找到该交付物并打开审阅弹窗；false = 当前项目数据里找不到该交付物。 */
  readonly onArtifactNavHandled?: (seq: number, ok: boolean) => void;
};

interface Projects {
  client: StageN1ProjectPageProps['client'];
  list: N1ProjectSummary[];
  current?: N1ProjectSummary;
  pins: string[];
  pin: (id:string)=>void;
  select: (id?: string) => void;
  setList: (list: N1ProjectSummary[]) => void;
  command: ReturnType<typeof useCommand>;
  openSession?: (hostSessionId: string) => void;
  /** S03: navigation target from the five-tab shell (seq increments per request). */
  navTarget?: StageN1ProjectNavTarget;
  /** Called once this Project has applied (or scheduled) the one-shot navigation intent of `seq`. */
  onProjectNavApplied?: (seq: number) => void;
  /** Shell artifact deep link consumed by this Project. */
  artifactNav?: ProjectArtifactNavTarget;
  onArtifactNavApplied?: (seq: number, ok: boolean) => void;
  /** S04: set while the mounted project holds an unsaved goal draft, so project switches can confirm. */
  dirtyGoalRef: { current: boolean };
}

type ViewName = Panel | '项目资料';

function NewProject({ projects, close }: { projects: Projects; close: () => void }) {
  const {client, list, setList, select, command: {busy, run}} = projects;
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  return <form className="pf-stack pf-start-form" onSubmit={e => {
    e.preventDefault();
    if (!name.trim() || busy) return;
    run(async () => {
      const project = await client.createProject({name:name.trim(), ...(goal.trim() ? {goal:goal.trim()} : {})});
      setList([project, ...list]); select(project.id);
    });
  }}>
    <label>项目名称<input autoFocus value={name} disabled={busy} required onChange={e => setName(e.target.value)} /></label>
    <label>初始目标（可选）<textarea rows={3} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label>
    <div className="pf-row"><button type="submit" disabled={busy || !name.trim()} className="pf-primary sf-btn sf-btn-primary">创建项目</button>
      <button type="button" disabled={busy} className="sf-btn sf-btn-sm" onClick={close}>取消</button></div>
  </form>;
}

function Switcher(projects: Projects & {updated?:(project:Awaited<ReturnType<Projects['client']['renameProject']>>)=>void}) {
  const {current, client, list, setList, select, pins, pin, command:{busy, run}}=projects;
  const [edit,rename]=useState<{id:string;name:string}>();
  const [archived, setArchived] = useState(!current);
  const [term, setTerm] = useState('');
  const [creating, setCreating] = useState(false);
  const [confirm, setConfirm] = useState<{ id: string; remove: boolean }>();
  const matches = list.filter(p => p.archived === archived && term.toLowerCase().trim().split(/\s+/).every(part=>p.name.toLowerCase().includes(part)))
    .sort((a,b)=>Number(pins.includes(b.id))-Number(pins.includes(a.id)));
  function changeProject(p: N1ProjectSummary, remove: boolean) {
    run(async () => {
      if (remove) await client.deleteProject(p.id);
      else await client.archiveProject(p.id, !p.archived);
      const next = remove ? list.filter(item => item.id !== p.id) : list.map(item => item.id === p.id ? { ...p, archived: !p.archived } : item);
      if (remove && pins.includes(p.id)) pin(p.id);
      setList(next);
      setConfirm(undefined);
      if (!remove && p.archived) select(p.id);
      else if (p.id === current?.id) select(next.find(item => !item.archived)?.id);
    });
  }
  return <section className="pf-switcher" aria-label="选择项目" onKeyDown={e=>{
      if(e.key==="Escape"&&edit){e.stopPropagation();rename(undefined);return}
      if(!["ArrowDown","ArrowUp"].includes(e.key)||edit||creating)return;
      const rows=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(".pf-project-pick"));
      if(!rows.length)return;
      e.preventDefault();const index=rows.indexOf(e.target as HTMLButtonElement);
      rows[index<0?0:(index+(e.key==="ArrowDown"?1:-1)+rows.length)%rows.length]?.focus();
    }}>
    <div className="pf-row">
      <label className="pf-search pf-grow"><Icon name="search" /><input autoFocus type="search" value={term} aria-label="搜索项目" placeholder="搜索项目" onKeyDown={e=>{if(e.key==="Enter"&&!e.nativeEvent.isComposing&&!archived&&matches[0]&&!busy)select(matches[0].id)}} onChange={e => setTerm(e.target.value)} /></label>
      <button type="button" data-sf-cap="proj.create" className="pf-primary sf-btn sf-btn-primary" disabled={busy} aria-expanded={creating} onClick={() => { setConfirm(undefined); setCreating(!creating); }} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, lineHeight: 1.2 }}><SfPlusIcon size={16} style={{ display: 'block', flex: 'none' }} /><span style={{ lineHeight: 1.2 }}>新建项目</span></button>
    </div>
    {creating && <NewProject projects={projects} close={()=>setCreating(false)} />}
    <div className="pf-row">{[false, true].map(flag => <button type="button" className="sf-btn sf-btn-sm" key={String(flag)} aria-pressed={flag === archived}
      onClick={() => { rename(undefined);setArchived(flag); setConfirm(undefined); }}>{flag ? '已归档' : '进行中'}</button>)}</div>
    <div className="pf-projects">
      {!matches.length && <p className="pf-hint">{term ? '没有匹配的项目。' : archived ? '没有归档的项目。' : '暂无进行中的项目。'}</p>}
      {matches.map(p => <div className="pf-entry" key={p.id}>
        <div className="pf-row">
          {!archived && <button className="pf-pin" type="button" aria-pressed={pins.includes(p.id)}
            title={pins.includes(p.id)?'取消本机置顶':'在本机置顶，下次优先打开'}
            aria-label={(pins.includes(p.id)?'取消置顶 ':'置顶 ')+p.name} onClick={()=>pin(p.id)}><Stamp name="star" size={20}/></button>}
          {edit?.id===p.id ? <form className="pf-grow pf-row" onSubmit={e=>{e.preventDefault();if(!edit.name.trim()||busy)return;
            run(async()=>{const updated=await client.renameProject(p.id,edit.name.trim());setList(list.map(x=>x.id===updated.id?updated:x));if(current?.id===updated.id)projects.updated?.(updated);rename(undefined)})}}>
            <input className="pf-grow" autoFocus aria-label="修改项目名称" disabled={busy} value={edit.name} onChange={e=>rename({id:p.id,name:e.target.value})}/>
            <button type="submit" className="sf-btn sf-btn-sm" disabled={busy||!edit.name.trim()}>保存</button><button type="button" className="sf-btn sf-btn-sm" onClick={()=>rename(undefined)}>取消</button></form> : <>
          {archived ? <strong className="pf-grow">{p.name}</strong>
            : <button className="pf-grow pf-project-pick" disabled={busy} aria-current={current?.id === p.id} onClick={() => select(p.id)}>{p.name}</button>}
          {!archived&&<button className="pf-quiet" title="重命名" aria-label={"重命名 "+p.name} onClick={()=>{setConfirm(undefined);rename(p)}}><Icon name="pencil"/></button>}
          <button className="pf-quiet" disabled={busy} onClick={() => setConfirm({ id: p.id, remove: false })}>{p.archived ? '恢复' : '归档'}</button>
          <button className="pf-danger" disabled={busy} onClick={() => setConfirm({ id: p.id, remove: true })}>删除</button></>}
        </div>
        {!archived && p.outcomeCounts && (p.outcomeCounts.review>0 || p.outcomeCounts.blocked>0) &&
          <div className="pf-arrivals">{[p.outcomeCounts.review && p.outcomeCounts.review+' 份待看',p.outcomeCounts.blocked && p.outcomeCounts.blocked+' 项受阻'].filter(Boolean).join(' · ')}</div>}
        {confirm?.id === p.id && <div className="pf-stack">
          <p>{confirm.remove ? '只移除项目记录，不删除会话和文件。' : p.archived ? '恢复后会回到进行中列表。' : '归档后仍可恢复，不删除会话和文件。'}</p>
          <div className="pf-row"><button type="button" className={(confirm.remove ? 'pf-danger ' : '') + 'sf-btn sf-btn-sm'} disabled={busy} onClick={() => changeProject(p, confirm.remove)}>
            确认{confirm.remove ? '删除' : p.archived ? '恢复' : '归档'}</button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => setConfirm(undefined)}>取消</button></div>
        </div>}
      </div>)}
    </div>
  </section>;
}

function Project({ projects }: { projects: Projects }) {
  const { client, current, command: { busy, run, alert }, list, setList, navTarget, onProjectNavApplied, dirtyGoalRef } = projects;
  const id = current?.id;
  const { value: data, setValue, pending } = useLoad<ProjectData | null>(async () => {
    if (!id) return null;
    const [project, sessions, settings, outcomes] = await Promise.all([
      client.getProject(id), client.listProjectSessions(id), client.getProjectSettings(id), client.listOutcomes(id),
    ]);
    return { project, sessions, settings, outcomes };
  }, '项目', { presentation: 'stage' });
  const bots = useLoad(() => id ? client.listBots() : Promise.resolve([]), '伙伴');
  const [panel, setPanel] = useState<Panel>();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewDeliveryId, setReviewDeliveryId] = useState<string>();
  const studio = useStudio();
  const [ledger, setLedger] = useState(false);
  const [quickOpen, setQuickOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  // S04: draft + discussion question are restored per project from local storage and never
  // silently activate a goal — only the explicit 保存目标 button calls saveProjectGoal.
  const [restoredDraft] = useState(() => id ? loadGoalDraft(id) : undefined);
  const [question,onQuestion]=useState(() => restoredDraft?.question ?? "");
  const [goalDraft,setGoalDraft]=useState<string | undefined>(() => restoredDraft?.text || undefined);
  const [draftBaseVersion, setDraftBaseVersion] = useState<number | undefined>(() => restoredDraft?.baseVersion);
  const [goalCloseConfirm, setGoalCloseConfirm] = useState(false);
  const [initialVersion, setInitialVersion] = useState<string>();
  const [outcomeId, setOutcomeId] = useState<string>();
  const [lastNavView, setLastNavView] = useState<string>();
  const [lastNavKrId, setLastNavKrId] = useState<string>();
  const [krFocus, setKrFocus] = useState<{ krId: string; token: number }>();
  const [oneShotBotId, setOneShotBotId] = useState<string>();
  const [panelFooterMount, setPanelFooterMount] = useState<HTMLDivElement | null>(null);
  const [bindSessionBotId, setBindSessionBotId] = useState<string>();
  const rootSectionRef = useRef<HTMLElement>(null);
  const [memory] = useState<FollowMemory>(() => ({ drafts: new Map(), receipts: new Map(), positions: new Map() }));
  const switchArea = useRef<HTMLDivElement>(null);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const lastCard = useRef<HTMLElement | null>(null);
  const activePanel = useRef<HTMLButtonElement | null>(null);
  const quickReturnToSessions = useRef(false);
  const navAppliedRef = useRef<number | undefined>(undefined);
  const artifactNavAppliedRef = useRef<number | undefined>(undefined);
  const closePanel = () => { setPanel(undefined); setOneShotBotId(undefined); setBindSessionBotId(undefined); activePanel.current?.focus(); };
  const dirtyGoal = goalDraft !== undefined && goalDraft.trim() !== (data?.project.goalContent ?? "").trim();
  const handleDraftChange = (next?: string) => {
    setGoalDraft(next);
    if (next === undefined || !next.trim()) setDraftBaseVersion(undefined);
    else if (goalDraft === undefined || goalDraft.trim() === "") setDraftBaseVersion(data?.project.goalVersion ?? undefined);
  };
  const fillGoalDraftFrom = (text: string, baseVersion?: number) => {
    setGoalDraft(text || undefined);
    setDraftBaseVersion(text.trim() ? (baseVersion ?? data?.project.goalVersion ?? undefined) : undefined);
  };
  // Persist draft using ITS OWN base version (`draftBaseVersion ?? current`), never overwriting an older
  // draft's baseVersion with server polling's newer goalVersion (prevents stale-base hint loss on remount).
  useEffect(() => {
    if (!id) return;
    const server = (data?.project.goalContent ?? "").trim();
    const text = goalDraft ?? "";
    const meaningful = text.trim() !== "" && text.trim() !== server ? text : "";
    if (!meaningful && !question) {
      clearGoalDraft(id);
      if (draftBaseVersion !== undefined) setDraftBaseVersion(undefined);
      return;
    }
    const base = draftBaseVersion ?? data?.project.goalVersion ?? undefined;
    saveGoalDraft(id, { text: meaningful, question, ...(base !== undefined ? { baseVersion: base } : {}) });
    if (meaningful && draftBaseVersion === undefined && base !== undefined) setDraftBaseVersion(base);
  }, [id, goalDraft, question, data?.project.goalContent, data?.project.goalVersion, draftBaseVersion]);
  useEffect(() => {
    dirtyGoalRef.current = dirtyGoal;
    return () => { dirtyGoalRef.current = false; };
  }, [dirtyGoal, dirtyGoalRef]);
  useEffect(() => {
    if (!switching) return;
    function outside(event: PointerEvent) {
      if (!busy && !switchArea.current?.contains(event.target as Node)) setSwitching(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [switching, busy]);
  /** Shared open/toggle handler for the toolbar buttons and S03 navTarget views. */
  function showView(name: ViewName, mode: 'toggle' | 'open' = 'open', navBotId?: string) {
    setSwitching(false);
    setReviewOpen(false);
    setOutcomeId(undefined);
    // Only a current one-shot sessions navigation supplies botId; manual opens never inherit stale botId.
    setOneShotBotId(name === '项目会话' ? navBotId : undefined);
    if (name !== '项目会话' || !navBotId) setBindSessionBotId(undefined);
    if (name === '项目资料') {
      setPanel(undefined);
      setLibraryOpen(prev => mode === 'toggle' ? !prev : true);
      return;
    }
    setLibraryOpen(false);
    setQuickOpen(false);
    quickReturnToSessions.current = false;
    setPanel(prev => mode === 'toggle' ? (prev === name ? undefined : name) : name);
  }
  // S03/PA-O1: apply each one-shot navigation target ONCE, then notify ProjectList (and shell via callback)
  // to clear `navTarget`. Local oneShotBotId/lastNavView stay for THIS dialog session and clear on close.
  useEffect(() => {
    const target = navTarget;
    if (!target || navAppliedRef.current === target.seq) return;
    if (!id) {
      if (!target.key) setSwitching(true);
      return;
    }
    if (target.key && target.key !== id && target.key !== current?.key) return;
    navAppliedRef.current = target.seq;
    setLastNavView(target.view ?? '');
    setLastNavKrId(target.krId);
    if (target.krId) setKrFocus({ krId: target.krId, token: target.seq });
    switch (target.view) {
      case 'sessions':
        showView('项目会话', 'open', target.botId);
        if (!target.key && target.botId) setBindSessionBotId(target.botId);
        break;
      case 'goal': showView('项目目标'); break;
      case 'settings': showView('催收与设置'); break;
      case 'materials': showView('项目资料'); break;
      case 'results':
        // 成果/概览视图：切回成果总览，不盲目关闭用户其它已开面板。
        setSwitching(false); setLedger(false);
        if (!target.krId) setOutcomeId(undefined);
        break;
      case 'workstreams':
        // 推进目录台账视图：切到项目成果目录台账，不盲目关闭其它已开面板。
        setSwitching(false); setLedger(true);
        if (!target.krId) setOutcomeId(undefined);
        break;
      default:
        // view 未指定（纯选项目）或未知枚举值：绝不落进 else 关闭用户面板。
        break;
    }
    onProjectNavApplied?.(target.seq);
  }, [navTarget?.seq, navTarget?.key, navTarget?.view, navTarget?.botId, navTarget?.krId, id, current?.key, onProjectNavApplied]);
  // Shell artifact deep link: once the active project's outcomes are loaded, resolve the exact
  // delivery id and open the real artifact review dialog (or report failure so the shell alerts).
  useEffect(() => {
    const target = projects.artifactNav;
    if (!target) return;
    if (artifactNavAppliedRef.current === target.seq) return;
    if (!data) return;
    artifactNavAppliedRef.current = target.seq;
    const deliveryId = target.deliveryId.trim();
    const found = deliveryId !== '' && data.outcomes.some(o => o.versions.some(v => v.id === deliveryId));
    if (!found) {
      projects.onArtifactNavApplied?.(target.seq, false);
      return;
    }
    setSwitching(false);
    setPanel(undefined);
    setLibraryOpen(false);
    setQuickOpen(false);
    setOutcomeId(undefined);
    setReviewDeliveryId(deliveryId);
    setReviewOpen(true);
    projects.onArtifactNavApplied?.(target.seq, true);
  }, [projects.artifactNav, projects.onArtifactNavApplied, data]);
  // O-5 / PA-O2: land krId once project data is available (opens matching outcome or highlights data-kr-id row).
  useEffect(() => {
    if (!krFocus || !data) return;
    const { krId } = krFocus;
    setKrFocus(undefined);
    const matched = data.outcomes.find(o => o.id === krId);
    if (matched) {
      setPanel(undefined); setLibraryOpen(false); setReviewOpen(false); setLedger(false);
      setOutcomeId(matched.id);
      return;
    }
    const rootEl = rootSectionRef.current;
    const el = rootEl
      ? (Array.from(rootEl.querySelectorAll<HTMLElement>('[data-kr-id]')).find(node => node.getAttribute('data-kr-id') === krId)
        ?? Array.from(rootEl.querySelectorAll<HTMLElement>('[id]')).find(node => node.id === krId))
      : undefined;
    if (el) {
      el.scrollIntoView?.({ block: 'center' });
      el.setAttribute('data-nav-highlight', 'true');
      window.setTimeout(() => el.removeAttribute('data-nav-highlight'), 2400);
    }
  }, [krFocus, data]);
  const workspace: Workspace | undefined = data ? {
    client, data, busy, run, openSession: projects.openSession,
    patch: next => setValue(previous => previous ? { ...previous, ...next } : previous),
    openArtifactReview: deliveryId => { setReviewDeliveryId(deliveryId); setReviewOpen(true); },
    footerMount: panelFooterMount, closeDialog: closePanel,
    openQuickCreate: () => { quickReturnToSessions.current = true; setOneShotBotId(undefined); setBindSessionBotId(undefined); setPanel(undefined); setReviewOpen(false); setOutcomeId(undefined); setQuickOpen(true); },
  } : undefined;
  const closeQuick = () => {
    setQuickOpen(false);
    setOneShotBotId(undefined);
    setBindSessionBotId(undefined);
    if (quickReturnToSessions.current) {
      quickReturnToSessions.current = false;
      setPanel('项目会话');
    }
  };
  const refreshSessionsAfterQuick = async () => {
    if (!id) return;
    const sessions = await client.listProjectSessions(id);
    setValue(previous => previous ? { ...previous, sessions } : previous);
  };
  const item = data?.outcomes.find(o => o.id === outcomeId);
  // Never refresh over a write, an open draft or a newer response. A hidden project stays quiet.
  const paused = !data || busy || !!outcomeId || !!panel || switching || libraryOpen || reviewOpen || quickOpen || (studio && studio.tab!=="project");
  // usePolling serializes ticks. Invalidate pending reads across pauses, project changes and unmount.
  const pollGeneration = useRef(0);
  useEffect(() => () => { pollGeneration.current++; }, [client, id, paused]);
  usePolling(async () => {
    if (!id || paused || document.querySelector('[aria-modal="true"]')) return;
    const generation = pollGeneration.current;
    const [outcomes, sessions] = await Promise.all([client.listOutcomes(id), client.listProjectSessions(id)]);
    if (generation !== pollGeneration.current) return;
    setValue(current => current && current.project.id === id ? { ...current, outcomes, sessions } : current);
  }, { enabled: !!id && !paused, intervalMs: 30_000, immediate: false, pauseWhenHidden: true });
  const PanelBody = panel && panels[panel];
  const refresh = () => run(async () => {
    if (!workspace) return;
    const outcomes = await client.listOutcomes(workspace.data.project.id);
    workspace.patch({ outcomes });
    if (!outcomes.some(o => o.id === outcomeId)) setOutcomeId(undefined);
  });
  return <section ref={rootSectionRef} className="pf-root" data-harbor={!item && !ledger} data-nav-view={lastNavView} data-nav-kr-id={lastNavKrId || undefined} aria-label="项目跟进" aria-busy={busy} onKeyDown={e => {
    if (e.key !== 'Escape' || busy || e.target instanceof HTMLDialogElement) return;
    if (switching) { setSwitching(false); menuToggle.current?.focus(); }

    else if (panel) closePanel();
  }}>
    <style>{projectStyles}</style>
    {list.length > 0 && <header className="pf-bar">
      <div className="pf-identity" ref={switchArea}>
        <button ref={menuToggle} className="pf-title" disabled={busy} aria-label="切换项目" title="切换、置顶或管理项目" aria-expanded={switching} onClick={()=>{
          setSwitching(!switching);setPanel(undefined)
        }}>{current&&projects.pins.includes(current.id)&&<Stamp name="star" size={19}/>}<span className="pf-clip">{data?.project.name??current?.name??"切换项目"}</span><Icon name="down"/></button>
        {switching&&<Switcher {...projects} updated={project=>workspace?.patch({project})} select={next=>{setSwitching(false);projects.select(next)}}/>}
      </div>
      {data && <div className="pf-row pf-tools">
        <nav aria-label="项目工具">{(['项目目标', '项目资料', '项目会话'] as const).map(name => <button key={name} type="button"
          className="pf-quiet" disabled={busy} title={name === '项目资料' ? '管理项目资料（全量）' : undefined}
          aria-expanded={name === '项目资料' ? libraryOpen : panel === name} onClick={e => {
            activePanel.current = e.currentTarget;
            showView(name, 'toggle');
          }}>
          {name === '项目会话' ? <Avatars team={data.sessions} bots={bots.value} /> :
            <Stamp size={22} name={name === '项目目标' ? 'flag' : 'archive'} />}{name}{name==="项目目标"&&!!data.project.pendingGoalProposals&&<b className="goal-mark">{data.project.pendingGoalProposals}</b>}
        </button>)}</nav>
        <details className="pf-moreTools" onBlur={e=>{if(e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node))e.currentTarget.open=false;}} onKeyDown={e=>{if(e.key==='Escape'){e.currentTarget.open=false;e.currentTarget.querySelector('summary')?.focus();}}}>
          <summary aria-label="更多项目操作" title="新建会话、审阅、催收与设置"><Stamp size={21} name="compass" />更多</summary>
          <div onClick={e=>{const menu=e.currentTarget.closest("details"); if(menu) menu.open=false;}}>
          <button type="button" className="pf-quiet" disabled={busy} onClick={() => workspace?.openQuickCreate?.()}><SfPlusIcon size={16} style={{ display: 'block', flex: 'none' }} />一步建项目会话</button>
        <button type="button" className="pf-quiet" disabled={busy} onClick={() => { setReviewDeliveryId(undefined); setReviewOpen(true); }}>成果审阅</button>
          <button type="button" className="pf-quiet" disabled={busy} onClick={()=>showView('催收与设置')}>催收与设置</button>
          </div></details>
      </div>}
    </header>}
    {!panel && alert}
    {!id ? <div className="pf-invitation pf-first"><Landscape />
      <div className="pf-invitation-copy">
        {switching && !list.length ? <>
          <h2>新建项目</h2>
          <NewProject projects={projects} close={()=>setSwitching(false)}/>
        </> : <>
          <h2>还没有进行中的项目</h2>
          {navTarget && !list.length && <p role="status">还没有可继续的项目。先给项目起个名字，或从已归档项目里恢复。</p>}
          <p>{list.length ? '已归档的项目仍然可以恢复。' : '先给项目起个名字。之后可以把已有会话带进来，或直接写下你想收到的第一件作品。'}</p>
          <div className="pf-row"><button type="button" className="pf-primary sf-btn sf-btn-primary" onClick={() => setSwitching(true)}>
            <Stamp name="quill" size={20}/>{list.length ? '选择或新建项目' : '新建项目'}
          </button></div>
        </>}
      </div>
    </div>
      : !workspace ? pending : <>
        <div className="pf-main" hidden={!!item}>
          <Overview ledger={ledger} setLedger={setLedger} openTeam={()=>showView("项目会话")} workspace={workspace} bots={bots.value} refresh={refresh} active={!item} memory={memory} open={(o,versionId) => {
            setInitialVersion(versionId);lastCard.current = document.activeElement as HTMLElement; setOutcomeId(o.id); setPanel(undefined);
          }} />
        </div>
        {item && <Follow key={item.id} initialVersion={initialVersion} workspace={workspace} item={item} memory={memory} refresh={refresh}
          bind={() => showView('项目会话')} back={() => {
            setOutcomeId(undefined); setPanel(undefined); requestAnimationFrame(() => lastCard.current?.focus({ preventScroll: true }));
          }} />}
      </>}
    {libraryOpen && data && <LibraryManagerModal open projectId={data.project.id} projectName={data.project.name}
      openSession={projects.openSession} onClose={() => setLibraryOpen(false)} />}
    {reviewOpen && data && workspace && <ArtifactReviewDialog open projectId={data.project.id} projectName={data.project.name}
      outcomes={data.outcomes} initialDeliveryId={reviewDeliveryId} workspace={workspace}
      onClose={() => { setReviewOpen(false); setReviewDeliveryId(undefined); }} />}
    {quickOpen && data && <QuickSessionDialog open project={data.project} projects={list} bots={bots.value ?? []}
      initialBotId={undefined} onClose={closeQuick} onOpenSession={projects.openSession}
      onSessionCreated={refreshSessionsAfterQuick}
      onProjectCreated={async projectId => { const next = await client.listProjects(); setList(next); projects.select(projectId); }} />}
    {panel && workspace && PanelBody && <SfDialog layoutKind={panel === '项目会话' ? 'workspace' : panel === '项目目标' ? 'review' : 'editor'} open panelClassName={"pf-root pf-pop"+(panel==="催收与设置"?"":" sf-multiview")} title={panel} subtitle={workspace.data.project.name} width={panel==='项目会话'?960:panel==='项目目标'?1000:810}
      onRequestClose={()=>{
        if (panel === '项目目标' && dirtyGoal) { setGoalCloseConfirm(true); return false; }
        return !busy;
      }}
      onClose={closePanel} dismissOnBackdrop={false} panelStyle={{ maxHeight: 'min(860px, 88vh)' }} footer={<div ref={setPanelFooterMount} />}>
      <div className="pf-dialog-body">{panel === '项目会话' && bindSessionBotId
        ? <p role="status" className="pf-hint" style={{ fontSize: 15, margin: '0 0 8px' }}>请在下方勾选要绑定的会话（当前项目：{workspace.data.project.name}）</p>
        : null}{alert}<PanelBody {...workspace} bots={bots} draft={goalDraft} onDraft={handleDraftChange} onFillDraft={fillGoalDraftFrom} onRebaseDraft={setDraftBaseVersion} question={question} onQuestion={onQuestion}
        onOpenPanel={next => showView(next)} draftBaseVersion={draftBaseVersion} initialBotId={oneShotBotId} /></div>
    </SfDialog>}
    {goalCloseConfirm && <SfDialog layoutKind="confirm" open kind="confirm" size="sm" title="关闭项目目标？" dismissOnBackdrop={false}
      onClose={() => setGoalCloseConfirm(false)}
      footer={<>
        <button type="button" className="sf-btn" onClick={() => setGoalCloseConfirm(false)}>继续编辑</button>
        <button type="button" className="sf-btn sf-btn-primary" onClick={() => { setGoalCloseConfirm(false); closePanel(); }}>保留草稿并关闭</button>
      </>}>
      <p>目标正文有未保存的草稿，草稿会按项目保留，下次打开可继续编辑。</p>
    </SfDialog>}
  </section>;
}

function ProjectList({ client, initialProjectId, openSession, navTarget, onNavTargetHandled, artifactNav, onArtifactNavHandled }: ProjectFollowPageProps) {
  const { value: list, setValue: setList, pending } = useLoad(() => client.listProjects(), '项目列表', { presentation: 'stage' });
  const command = useCommand();
  const [active, setActive] = useState(initialProjectId);
  const [pendingSwitch, setPendingSwitch] = useState<{ nextId?: string; nav?: StageN1ProjectNavTarget } | null>(null);
  const dirtyGoalRef = useRef(false);
  const navSeqRef = useRef<number | undefined>(undefined);
  const handledNavSeqRef = useRef<number | undefined>(undefined);
  const [resolvedNav, setResolvedNav] = useState<StageN1ProjectNavTarget | undefined>();
  const [navResolveNote, setNavResolveNote] = useState('');
  const resolveRunRef = useRef(0);
  const [pins,setPins] = useState<string[]>(()=>{
    try {
      const ids:unknown=JSON.parse(localStorage.getItem('sf3.project.pins') ?? '[]');
      return Array.isArray(ids) ? ids.filter(id=>typeof id==="string") : [];
    } catch { return []; }
  });
  function pin(id:string) {
    const next=pins.includes(id) ? pins.filter(v=>v!==id) : [id,...pins];
    setPins(next);
    // Pinning changes the next visit, never the project under the user's cursor.
    if (!active) setActive(current?.id);
    try { localStorage.setItem('sf3.project.pins', JSON.stringify(next)); } catch { /* session only */ }
  }
  const current = list?.find(p => !p.archived && p.id === active) ?? (list ? pins.map(id=>list.find(p=>!p.archived && p.id===id)).find(Boolean) : undefined) ?? list?.find(p => !p.archived);
  const currentRef = useRef(current?.id);
  currentRef.current = current?.id;
  /** Guarded switch: a different project with an unsaved goal draft asks first (the draft is kept locally). */
  function select(nextId?: string) {
    if (nextId === current?.id) { setActive(nextId); return; }
    if (dirtyGoalRef.current) { setPendingSwitch({ nextId }); return; }
    setActive(nextId);
  }
  /** Mark a one-shot nav intent consumed/cancelled at the stable ProjectList level AND clear shell `projectNav`. */
  const markNavHandled = useCallback((seq: number) => {
    handledNavSeqRef.current = seq;
    setResolvedNav(prev => (prev && prev.seq === seq ? undefined : prev));
    onNavTargetHandled?.(seq);
  }, [onNavTargetHandled]);
  // S03: navTarget drives selection without remounting ProjectList/Project (seq-based, never key-based).
  // `key` accepts BOTH project_id (`p.id`) and business `sf_projects.key` (`p.key` from list, or classic `/projects` fallback).
  useEffect(() => {
    const target = navTarget;
    if (!target || !list) return;
    if (navSeqRef.current === target.seq || handledNavSeqRef.current === target.seq) return;
    navSeqRef.current = target.seq;
    const run = ++resolveRunRef.current;
    const rawKey = target.key.trim();

    const routeToSummary = (targetSummary: N1ProjectSummary | undefined) => {
      if (run !== resolveRunRef.current) return;
      if (!targetSummary || targetSummary.archived) {
        setResolvedNav(undefined);
        setNavResolveNote(`未找到要打开的项目（${target.key}），已停留在当前项目。`);
        markNavHandled(target.seq);
        return;
      }
      const nextNav: StageN1ProjectNavTarget = { ...target, key: targetSummary.id, projectKey: target.projectKey ?? target.key };
      setNavResolveNote('');
      if (targetSummary.id === currentRef.current) {
        setResolvedNav(nextNav);
      } else if (dirtyGoalRef.current) {
        // Dirty draft on current project: confirm switch. Cancel marks seq handled so it never ambushes later.
        setPendingSwitch({ nextId: targetSummary.id, nav: nextNav });
      } else {
        setResolvedNav(nextNav);
        setActive(targetSummary.id);
      }
    };

    if (!rawKey) {
      // `key === ""` (bind-session intent or current-project intent): keep current selection.
      setNavResolveNote('');
      if (currentRef.current) setResolvedNav({ ...target, key: '' });
      else markNavHandled(target.seq);
      return;
    }
    const direct = list.find(p => !p.archived && (p.id === rawKey || (p.key !== undefined && p.key === rawKey)));
    if (direct) {
      routeToSummary(direct);
      return;
    }
    void (async () => {
      const res = await fetchSuperfish<readonly ProjectSummaryDto[]>('/projects').catch(() => null);
      if (run !== resolveRunRef.current) return;
      const mappedProjectId = res?.ok
        ? res.data.find(x => (x.key === rawKey || x.projectId === rawKey) && x.status !== 'archived')?.projectId
        : undefined;
      let targetSummary = mappedProjectId ? list.find(p => !p.archived && p.id === mappedProjectId) : undefined;
      if (!targetSummary && !res?.ok) {
        // Adapter fallback when classic directory is unavailable: try resolving rawKey directly via getProject.
        const viaGet = await client.getProject(rawKey).then(d => list.find(p => !p.archived && p.id === d.id)).catch(() => undefined);
        if (run !== resolveRunRef.current) return;
        targetSummary = viaGet;
      }
      routeToSummary(targetSummary);
    })();
  }, [navTarget, list, client]);
  useEffect(() => () => { resolveRunRef.current += 1; }, []);
  useEffect(() => {
    if (initialProjectId && initialProjectId !== active && list?.some(p => !p.archived && p.id === initialProjectId)) select(initialProjectId);
  }, [initialProjectId, list]);
  // No active project to resolve the artifact against: report failure so the shell can alert honestly.
  useEffect(() => {
    if (!artifactNav || !list) return;
    if (!current) onArtifactNavHandled?.(artifactNav.seq, false);
  }, [artifactNav, list, current, onArtifactNavHandled]);
  if (!list) return <div className="pf-root"><style>{projectStyles}</style>{pending}</div>;
  return <>
    {navResolveNote && <div role="status" className="pf-hint" style={{ fontSize: 15, padding: '6px 12px' }}>{navResolveNote} <button type="button" className="sf-btn sf-btn-sm" onClick={() => setNavResolveNote('')}>知道了</button></div>}
    <Project key={current?.id} projects={{ client, list, current, select, setList, command, openSession, pins, pin, navTarget: resolvedNav, onProjectNavApplied: markNavHandled, artifactNav, onArtifactNavApplied: onArtifactNavHandled, dirtyGoalRef }} />
    {pendingSwitch && <SfDialog layoutKind="confirm" open kind="confirm" size="sm" title="切换项目？" dismissOnBackdrop={false}
      onClose={() => { const seq = pendingSwitch.nav?.seq; setPendingSwitch(null); if (seq !== undefined) markNavHandled(seq); }}
      footer={<>
        <button type="button" className="sf-btn" data-sf-autofocus onClick={() => { const seq = pendingSwitch.nav?.seq; setPendingSwitch(null); if (seq !== undefined) markNavHandled(seq); }}>继续编辑</button>
        <button type="button" className="sf-btn sf-btn-primary" onClick={() => { const next = pendingSwitch.nextId; const nav = pendingSwitch.nav; setPendingSwitch(null); if (nav) setResolvedNav(nav); setActive(next); }}>保留草稿并切换</button>
      </>}>
      <p>当前项目目标有未保存的草稿，草稿会为这个项目保留，仍要切换项目吗？</p>
    </SfDialog>}
  </>;
}

export function ProjectFollowPage(props: ProjectFollowPageProps) {
  // No key={props.initialProjectId}/key={navTarget.key}: selection is handled by effects so state survives navigation.
  return <ProjectList {...props} />;
}

export default ProjectFollowPage;
