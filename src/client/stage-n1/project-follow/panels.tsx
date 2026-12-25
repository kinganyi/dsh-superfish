import { useState } from 'react';
import type {
  N1BotOption, N1DeviceGroup, N1ExecutorKind, N1LocationGroup, N1SessionBinding, N1ShareRule,
} from '../../../shared/stage-n1-contracts.ts';
import { Avatars, Icon, sessionLabel, useLoad, webUrl, type Workspace } from './common.tsx';

function ProjectGoal({ client, data: { project }, busy, patch, run }: Workspace) {
  const [goal, setGoal] = useState(project.goalContent ?? '');
  return <form className="pf-stack" onSubmit={e => {
    e.preventDefault();
    run(async () => {
      const { version } = await client.saveProjectGoal(project.id, goal.trim());
      patch({ project: { ...project, goalContent: goal.trim(), goalVersion: version } });
    });
  }}>
    <p className="pf-hint" role="status">{project.goalVersion != null ? `第 ${project.goalVersion} 版已生效` : '保存后直接生效'}</p>
    <label>目标正文<textarea rows={10} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label>
    <button className="pf-primary" disabled={busy || !goal.trim() || goal.trim() === project.goalContent}>保存目标</button>
  </form>;
}

function Resources({ client, data: { project } }: Workspace) {
  const { value, pending } = useLoad(() => client.listProjectResources(project.id), '项目资料');
  if (!value) return pending;
  if (!value.length) return <p className="pf-hint">这个项目还没有资料。</p>;
  return value.map(item => <article className="pf-entry" key={item.id}>
    <div className="pf-row"><strong>{item.title}</strong><span className="pf-hint">{item.kind}</span></div>
    {webUrl(item.location) ? <a href={item.location} target="_blank" rel="noopener noreferrer">{item.location}</a> : <p>{item.location}</p>}
    {item.note && <p className="pf-hint">{item.note}</p>}
  </article>);
}

function Settings({ client, data: { project, sessions, settings, outcomes }, patch, busy, run }: Workspace) {
  const [manager, setManager] = useState(settings.managerSessionUid ?? '');
  const [rounds, setRounds] = useState(settings.maxNudgeRounds);
  const [saved, setSaved] = useState(false);
  const choices = Array.from(new Set([0, 1, 2, 3, 5, 10, settings.maxNudgeRounds])).sort((a, b) => a - b);
  const stale = !!manager && !sessions.some(s => s.sessionUid === manager);
  return <form className="pf-stack" onChange={() => setSaved(false)} onSubmit={e => {
    e.preventDefault();
    run(async () => {
      const result = await client.saveProjectSettings(project.id, { managerSessionUid: manager || null, maxNudgeRounds: rounds });
      patch({ settings: result, outcomes: outcomes.map(o => ({ ...o, maxNudgeRounds: result.maxNudgeRounds })) });
      setManager(result.managerSessionUid ?? ''); setRounds(result.maxNudgeRounds); setSaved(true);
    });
  }}>
    <label>项目经理兜底会话<select value={manager} disabled={busy} onChange={e => setManager(e.target.value)}>
      <option value="">暂不指定</option>
      {stale && <option value={manager} disabled>原会话已解绑，请重新选择</option>}
      {sessions.map(s => <option key={s.sessionUid} value={s.sessionUid}>{sessionLabel(s)}</option>)}
    </select></label>
    <p className="pf-hint">交付会话不可用时，追问默认发给项目经理。</p>
    <label>自动催收轮数<select value={rounds} disabled={busy} onChange={e => setRounds(Number(e.target.value))}>
      {choices.map(n => <option key={n} value={n}>{n ? `${n} 次` : '0 · 不自动催'}</option>)}
    </select></label>
    <p className="pf-hint">会话停下且无交付、进展或交代时才催收；有进展不代替交付。</p>
    <button className="pf-primary" disabled={busy || stale}>保存设置</button>
    {saved && <p role="status">催收设置已保存。</p>}
  </form>;
}

function BindSessions({ client, data: { project, sessions }, patch, busy, run, close }: Workspace & { close: () => void }) {
  const { value, pending } = useLoad(() => client.listCandidateSessions(project.id), '可绑定会话');
  const [ids, setIds] = useState<string[]>([]);
  if (!value) return pending;
  if (!value.length) return <p className="pf-hint">目前没有可绑定的会话。</p>;
  return <div className="pf-stack">
    <div className="pf-candidates">{value.map(c => <label key={c.hostSessionId} className="pf-check">
      <input type="checkbox" disabled={busy} checked={ids.includes(c.hostSessionId)} onChange={e => setIds(e.target.checked
        ? [...ids, c.hostSessionId] : ids.filter(id => id !== c.hostSessionId))} />
      <span>{c.title}<span className="pf-hint pf-clip" title={c.cwd}>{c.cwd}</span></span>
    </label>)}</div>
    <button className="pf-primary" disabled={busy || !ids.length} onClick={() => run(async () => {
      const bound = await client.bindProjectSessions(project.id, { hostSessionIds: ids });
      const merged = new Map([...sessions, ...bound].map(s => [s.sessionUid, s]));
      patch({ sessions: [...merged.values()] }); close();
    })}>绑定所选会话</button>
  </div>;
}

function routeKey(group: N1LocationGroup, device: string | null, kind: N1ExecutorKind) {
  return JSON.stringify([group, device, kind]);
}

function SessionEditor({ session, catalog, bots, workspace, close }: {
  session: N1SessionBinding; catalog: N1DeviceGroup[]; bots: N1BotOption[]; workspace: Workspace; close: () => void;
}) {
  const { client, data: { project, sessions }, run, patch, busy, openSession } = workspace;
  const routes = catalog.flatMap(group => group.executors.map(executor => ({
    group, executor, key: routeKey(group.group, group.deviceId, executor.kind),
  })));
  const [route, setRoute] = useState(routeKey(session.locationGroup, session.deviceId, session.executorKind));
  const [model, setModel] = useState(session.executorModel);
  const [bot, setBot] = useState(session.botId ?? '');
  const [role, setRole] = useState(session.roleTitle);
  const [share, setShare] = useState(session.shareRule);
  const [confirm, setConfirm] = useState(false);
  const selected = routes.find(r => r.key === route);
  const models = selected?.executor.models ?? [];
  const remote = selected?.group.group === 'device';
  const canSave = !!selected && selected.group.online && models.includes(model) && role.trim().length > 0;
  return <form className="pf-stack pf-editor" onSubmit={e => {
    e.preventDefault();
    if (!selected || !canSave) return;
    run(async () => {
      const updated = await client.updateProjectSession(project.id, session.sessionUid, {
        locationGroup: selected.group.group, deviceId: selected.group.deviceId,
        executorKind: selected.executor.kind, executorModel: model, shareRule: remote ? share : 'confirm_each',
        ...(bot ? { botId: bot } : {}), roleTitle: role.trim(),
      });
      patch({ sessions: sessions.map(s => s.sessionUid === session.sessionUid ? updated : s) }); close();
    });
  }}>
    <label>位置与执行代理<select disabled={busy} value={route} onChange={e => {
      const next = routes.find(r => r.key === e.target.value);
      setRoute(e.target.value); setModel(next?.executor.models[0] ?? '');
      // An existing grant never follows a change of device or executor.
      setShare('confirm_each');
    }}>
      {!selected && <option disabled value={route}>当前配置不可用，请重新选择</option>}
      {catalog.map(group => <optgroup key={`${group.group}:${group.deviceId}`} label={group.label}>
        {routes.filter(r => r.group === group).map(({ key, executor }) => <option key={key} value={key}>
          {group.label} · {executor.label}{!group.online ? '（离线）' : !executor.available ? '（当前未连接，仅保存配置）' : ''}
        </option>)}
      </optgroup>)}
    </select></label>
    <label>执行模型<select disabled={busy || !models.length} value={model} onChange={e => setModel(e.target.value)}>
      {!models.includes(model) && <option value={model} disabled>{model || '暂无可用模型'}（请重新选择）</option>}
      {models.map(name => <option value={name} key={name}>{name}</option>)}
    </select></label>
    <p className="pf-hint">此处为幕后执行模型；当前对话窗口聊天模型可在输入框右下角调整。</p>
    {selected?.executor.note && <p className="pf-hint">{selected.executor.note}</p>}
    {remote && <label>远端可用资料<select disabled={busy} value={share} onChange={e => setShare(e.target.value as N1ShareRule)}>
      <option value="confirm_each">按次确认</option><option value="selected_only">允许按需传递已选任务附件</option><option value="none">不传文件</option>
    </select></label>}
    <label>伙伴 BOT<select disabled={busy} value={bot} onChange={e => setBot(e.target.value)}>
      {!session.botId && <option value="">暂不指定</option>}
      {session.botId && !bots.some(b => b.botId === session.botId) && <option value={session.botId} disabled>{session.botName ?? '原伙伴不可用'}</option>}
      {bots.map(b => <option key={b.botId} value={b.botId}>{b.name}</option>)}
    </select></label>
    <label>角色头衔<input disabled={busy} placeholder="例如：项目经理、视觉设计" value={role} onChange={e => setRole(e.target.value)} /></label>
    <div className="pf-row"><button className="pf-primary" disabled={busy || !canSave}>保存会话设置</button>
      {openSession && <button type="button" disabled={busy || !session.hostSessionId} onClick={() => { if (session.hostSessionId) openSession(session.hostSessionId); }}>打开对话 ↗</button>}
      <button type="button" className="pf-danger" disabled={busy} onClick={() => setConfirm(!confirm)}>解除绑定</button></div>
    {confirm && <div className="pf-stack"><p>解除绑定后，保留这个会话及已有交付和跟进记录。</p>
      <div className="pf-row"><button type="button" className="pf-danger" disabled={busy} onClick={() => run(async () => {
        await client.unbindProjectSession(project.id, session.sessionUid);
        patch({ sessions: sessions.filter(s => s.sessionUid !== session.sessionUid) }); close();
      })}>确认解绑</button><button type="button" disabled={busy} onClick={() => setConfirm(false)}>取消</button></div>
    </div>}
  </form>;
}

function Sessions(workspace: Workspace & { bots: ReturnType<typeof useLoad<N1BotOption[]>> }) {
  const { client, data: { sessions, settings }, bots, busy } = workspace;
  const catalog = useLoad(() => client.getExecutorCatalog(), '执行配置');
  const [open, setOpen] = useState<string>();
  const [binding, setBinding] = useState(false);
  return <>
    <button disabled={busy} aria-expanded={binding} onClick={() => { setBinding(!binding); setOpen(undefined); }}><Icon name="plus" />绑定会话</button>
    {binding && <BindSessions {...workspace} close={() => setBinding(false)} />}
    {!sessions.length && <p className="pf-hint">还没有绑定会话。</p>}
    {sessions.map(s => {
      const group = catalog.value?.find(g => g.group === s.locationGroup && g.deviceId === s.deviceId);
      const executor = group?.executors.find(a => a.kind === s.executorKind);
      return <div className="pf-entry" key={s.sessionUid}>
        <button className="pf-session" aria-expanded={open === s.sessionUid} disabled={busy} onClick={() => {
          setOpen(open === s.sessionUid ? undefined : s.sessionUid); setBinding(false);
        }}>
          <Avatars team={[s]} bots={bots.value} />
          <span className="pf-grow"><strong>{s.name}{settings.managerSessionUid === s.sessionUid && ' · 项目经理'}</strong>
            <span>{s.botName || '未指定伙伴'} · {s.roleTitle || '未设头衔'}</span>
            <span className="pf-hint">{group?.label ?? '待确认位置'} · {executor?.label ?? s.executorKind} · {s.executorModel}</span>
          </span><Icon name="down" />
        </button>
        {open === s.sessionUid && (!catalog.value ? catalog.pending : !bots.value ? bots.pending :
          <SessionEditor session={s} catalog={catalog.value} bots={bots.value} workspace={workspace} close={() => setOpen(undefined)} />)}
      </div>;
    })}
  </>;
}

export const panels = { 项目目标: ProjectGoal, 项目资料: Resources, 项目会话: Sessions, 催收与设置: Settings };
export type Panel = keyof typeof panels;
