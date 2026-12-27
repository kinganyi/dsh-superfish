import { useEffect, useRef, useState } from 'react';
import type { N1ProjectSummary, StageN1ProjectPageProps } from '../../../shared/stage-n1-contracts.ts';
import { Avatars, Icon, useCommand, useLoad, type ProjectData, type Workspace } from './common.tsx';
import { Follow, type FollowMemory } from './follow.tsx';
import { Overview } from './overview.tsx';
import { panels, type Panel } from './panels.tsx';
import { projectStyles } from './styles.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { LibraryManagerModal } from '../../library-core/LibraryManagerModal.tsx';
import { ArtifactReviewDialog } from './artifact-review.tsx';
import { QuickSessionDialog } from './quick-session.tsx';

interface Projects {
  client: StageN1ProjectPageProps['client'];
  list: N1ProjectSummary[];
  current?: N1ProjectSummary;
  select: (id?: string) => void;
  setList: (list: N1ProjectSummary[]) => void;
  command: ReturnType<typeof useCommand>;
  openSession?: (hostSessionId: string) => void;
}

function Switcher({ current, client, list, setList, select, command: { busy, run } }: Projects) {
  const [archived, setArchived] = useState(false);
  const [term, setTerm] = useState('');
  const [creating, setCreating] = useState(!list.length);
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [confirm, setConfirm] = useState<{ id: string; remove: boolean }>();
  const matches = list.filter(p => p.archived === archived && p.name.toLowerCase().includes(term.trim().toLowerCase()));
  function changeProject(p: N1ProjectSummary, remove: boolean) {
    run(async () => {
      if (remove) await client.deleteProject(p.id);
      else await client.archiveProject(p.id, !p.archived);
      const next = remove ? list.filter(item => item.id !== p.id) : list.map(item => item.id === p.id ? { ...p, archived: !p.archived } : item);
      setList(next);
      setConfirm(undefined);
      if (!remove && p.archived) select(p.id);
      else if (p.id === current?.id) select(next.find(item => !item.archived)?.id);
    });
  }
  return <section className="pf-switcher" aria-label="选择项目">
    <div className="pf-row">
      <label className="pf-search pf-grow"><Icon name="search" /><input autoFocus type="search" value={term} aria-label="搜索项目" placeholder="搜索项目" onChange={e => setTerm(e.target.value)} /></label>
      <button className="pf-primary" disabled={busy} aria-expanded={creating} onClick={() => { setConfirm(undefined); setCreating(!creating); }}><Icon name="plus" />新建项目</button>
    </div>
    {creating && <form className="pf-stack" onSubmit={e => {
      e.preventDefault();
      run(async () => {
        const project = await client.createProject({ name: name.trim(), ...(goal.trim() ? { goal: goal.trim() } : {}) });
        setList([project, ...list]); select(project.id);
      });
    }}>
      <label>项目名称<input value={name} disabled={busy} onChange={e => setName(e.target.value)} /></label>
      <label>初始目标（可选）<textarea rows={2} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label>
      <div className="pf-row"><button disabled={busy || !name.trim()} className="pf-primary">创建项目</button>
        <button disabled={busy} type="button" onClick={() => setCreating(false)}>取消</button></div>
    </form>}
    <div className="pf-row">{[false, true].map(flag => <button key={String(flag)} aria-pressed={flag === archived}
      onClick={() => { setArchived(flag); setConfirm(undefined); }}>{flag ? '已归档' : '进行中'}</button>)}</div>
    <div className="pf-projects">
      {!matches.length && <p className="pf-hint">{term ? '没有匹配的项目。' : archived ? '没有归档的项目。' : '暂无进行中的项目。'}</p>}
      {matches.map(p => <div className="pf-entry" key={p.id}>
        <div className="pf-row">
          {archived ? <strong className="pf-grow">{p.name}</strong>
            : <button className="pf-grow pf-project-pick" disabled={busy} aria-current={current?.id === p.id} onClick={() => select(p.id)}>{p.name}</button>}
          <button className="pf-quiet" disabled={busy} onClick={() => setConfirm({ id: p.id, remove: false })}>{p.archived ? '恢复' : '归档'}</button>
          <button className="pf-danger" disabled={busy} onClick={() => setConfirm({ id: p.id, remove: true })}>删除</button>
        </div>
        {confirm?.id === p.id && <div className="pf-stack">
          <p>{confirm.remove ? '只移除项目记录，不删除会话和文件。' : p.archived ? '恢复后会回到进行中列表。' : '归档后仍可恢复，不删除会话和文件。'}</p>
          <div className="pf-row"><button className={confirm.remove ? 'pf-danger' : ''} disabled={busy} onClick={() => changeProject(p, confirm.remove)}>
            确认{confirm.remove ? '删除' : p.archived ? '恢复' : '归档'}</button>
            <button disabled={busy} onClick={() => setConfirm(undefined)}>取消</button></div>
        </div>}
      </div>)}
    </div>
  </section>;
}

function Project({ projects }: { projects: Projects }) {
  const { client, current, command: { busy, run, alert }, list, setList } = projects;
  const id = current?.id;
  const { value: data, setValue, pending } = useLoad<ProjectData | null>(async () => {
    if (!id) return null;
    const [project, sessions, settings, outcomes] = await Promise.all([
      client.getProject(id), client.listProjectSessions(id), client.getProjectSettings(id), client.listOutcomes(id),
    ]);
    return { project, sessions, settings, outcomes };
  }, '项目');
  const bots = useLoad(() => id ? client.listBots() : Promise.resolve([]), '伙伴');
  const [panel, setPanel] = useState<Panel>();
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewDeliveryId, setReviewDeliveryId] = useState<string>();
  const [quickOpen, setQuickOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [rename, setRename] = useState<string>();
  const [outcomeId, setOutcomeId] = useState<string>();
  const [memory] = useState<FollowMemory>(() => ({ drafts: new Map(), receipts: new Map() }));
  const switchArea = useRef<HTMLDivElement>(null);
  const menuToggle = useRef<HTMLButtonElement>(null);
  const lastCard = useRef<HTMLElement | null>(null);
  const activePanel = useRef<HTMLButtonElement | null>(null);
  const closePanel = () => { setPanel(undefined); activePanel.current?.focus(); };
  useEffect(() => {
    if (!switching) return;
    function outside(event: PointerEvent) {
      if (!busy && !switchArea.current?.contains(event.target as Node)) setSwitching(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [switching, busy]);
  const workspace: Workspace | undefined = data ? {
    client, data, busy, run, openSession: projects.openSession,
    patch: next => setValue(previous => previous ? { ...previous, ...next } : previous),
    openArtifactReview: deliveryId => { setReviewDeliveryId(deliveryId); setReviewOpen(true); },
  } : undefined;
  const refreshSessionsAfterQuick = async () => {
    if (!id) return;
    const sessions = await client.listProjectSessions(id);
    setValue(previous => previous ? { ...previous, sessions } : previous);
  };
  const item = data?.outcomes.find(o => o.id === outcomeId);
  const PanelBody = panel && panels[panel];
  const refresh = () => run(async () => {
    if (!workspace) return;
    const outcomes = await client.listOutcomes(workspace.data.project.id);
    workspace.patch({ outcomes });
    if (!outcomes.some(o => o.id === outcomeId)) setOutcomeId(undefined);
  });
  return <section className="pf-root" aria-label="项目跟进" aria-busy={busy} onKeyDown={e => {
    if (e.key !== 'Escape' || busy || e.target instanceof HTMLDialogElement) return;
    if (switching) { setSwitching(false); menuToggle.current?.focus(); }
    else if (rename !== undefined) setRename(undefined);
    else if (panel) closePanel();
  }}>
    <style>{projectStyles}</style>
    <header className="pf-bar">
      <div className="pf-identity" ref={switchArea}>
        {data && rename !== undefined ? <form className="pf-row pf-grow" onSubmit={e => {
          e.preventDefault();
          run(async () => {
            const updated = await client.renameProject(data.project.id, rename.trim());
            workspace?.patch({ project: updated });
            setList(list.map(p => p.id === updated.id ? updated : p)); setRename(undefined);
          });
        }}><input className="pf-grow" autoFocus aria-label="修改项目名称" disabled={busy} value={rename} onChange={e => setRename(e.target.value)} />
          <button disabled={busy || !rename.trim()}>保存</button><button type="button" disabled={busy} onClick={() => setRename(undefined)}>取消</button>
        </form> : current && <button className="pf-title" title="点击修改项目名称" disabled={!data || busy} onClick={() => { setSwitching(false); setRename(data?.project.name); }}>
          <span className="pf-clip">{data?.project.name ?? current.name}</span><Icon name="pencil" /></button>}
        <button ref={menuToggle} disabled={busy} aria-expanded={switching} onClick={() => {
          setSwitching(!switching); setPanel(undefined); setRename(undefined);
        }}>切换项目<Icon name="down" /></button>
        {switching && <Switcher {...projects} select={next => { setSwitching(false); projects.select(next); }} />}
      </div>
      {data && <div className="pf-row">
        <nav aria-label="项目工具">{(['项目目标', '项目资料', '项目会话', '催收与设置'] as const).map(name => <button key={name}
          className="pf-quiet" disabled={busy} title={name === '项目资料' ? '管理项目资料（全量）' : undefined}
          aria-expanded={name === '项目资料' ? libraryOpen : panel === name} onClick={e => {
            activePanel.current = e.currentTarget; setSwitching(false);
            if (name === '项目资料') setLibraryOpen(v => !v);
            else setPanel(panel === name ? undefined : name);
          }}>
          {name === '项目会话' ? <Avatars team={data.sessions} bots={bots.value} /> :
            <Icon name={name === '项目目标' ? 'goal' : name === '项目资料' ? 'folder' : 'settings'} />}{name}
        </button>)}</nav>
        <button className="pf-primary" disabled={busy} onClick={() => setQuickOpen(true)}>一步建项目会话</button>
        <button className="pf-quiet" disabled={busy} onClick={() => { setReviewDeliveryId(undefined); setReviewOpen(true); }}>成果审阅</button>
      </div>}
    </header>
    {alert}
    {!id ? <div className="pf-empty"><Icon name="folder" size={32} /><strong>还没有进行中的项目</strong>
      <button className="pf-primary" onClick={() => setSwitching(true)}>{list.length ? '选择或新建项目' : '新建项目'}</button></div>
      : !workspace ? pending : <>
        <div className="pf-main" hidden={!!item}>
          <Overview workspace={workspace} bots={bots.value} refresh={refresh} open={o => {
            lastCard.current = document.activeElement as HTMLElement; setOutcomeId(o.id); setPanel(undefined);
          }} />
        </div>
        {item && <Follow key={item.id} workspace={workspace} item={item} memory={memory} refresh={refresh}
          bind={() => setPanel('项目会话')} back={() => {
            setOutcomeId(undefined); setPanel(undefined); requestAnimationFrame(() => lastCard.current?.focus({ preventScroll: true }));
          }} />}
      </>}
    {libraryOpen && data && <LibraryManagerModal open projectId={data.project.id} projectName={data.project.name}
      openSession={projects.openSession} onClose={() => setLibraryOpen(false)} />}
    {reviewOpen && data && workspace && <ArtifactReviewDialog open projectId={data.project.id} projectName={data.project.name}
      outcomes={data.outcomes} initialDeliveryId={reviewDeliveryId} workspace={workspace}
      onClose={() => { setReviewOpen(false); setReviewDeliveryId(undefined); }} />}
    {quickOpen && data && <QuickSessionDialog open project={data.project} projects={list} bots={bots.value ?? []}
      onClose={() => setQuickOpen(false)} onOpenSession={projects.openSession}
      onSessionCreated={refreshSessionsAfterQuick}
      onProjectCreated={async projectId => { const next = await client.listProjects(); setList(next); projects.select(projectId); }} />}
    {panel && workspace && PanelBody && <SfDialog open title={panel} width={panel === '催收与设置' ? 640 : 860}
      onClose={closePanel} dismissOnBackdrop={false} panelStyle={{ maxHeight: 'min(860px, 88vh)' }}>
      <div className="pf-dialog-body"><PanelBody {...workspace} bots={bots} /></div>
    </SfDialog>}
  </section>;
}

function ProjectList({ client, initialProjectId, openSession }: StageN1ProjectPageProps) {
  const { value: list, setValue: setList, pending } = useLoad(() => client.listProjects(), '项目列表');
  const command = useCommand();
  const [active, select] = useState(initialProjectId);
  if (!list) return <div className="pf-root"><style>{projectStyles}</style>{pending}</div>;
  const current = list.find(p => !p.archived && p.id === active) ?? list.find(p => !p.archived);
  return <Project key={current?.id} projects={{ client, list, current, select, setList, command, openSession }} />;
}

export function ProjectFollowPage(props: StageN1ProjectPageProps) {
  return <ProjectList key={props.initialProjectId} {...props} />;
}

export default ProjectFollowPage;
