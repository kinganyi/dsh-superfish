import { Plate } from "../../atelier/Print.tsx";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type {
  N1BotOption, N1DeviceGroup, N1ExecutorKind, N1ExecutorOption, N1LocationGroup, N1RoleKey, N1SessionBinding,
  N1SessionBindingPatch, N1ShareRule,
} from '../../../shared/stage-n1-contracts.ts';
import { Avatars, fieldRoleText, sessionLabel, useLoad, type Workspace } from './common.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { SfPlusIcon } from '../../components/ui/icons.ts';
import { useSuperfishNavigator } from '../../platform/navigator.ts';
import type { N1ConnectionRefreshReport } from '../api-client.ts';
import { fetchSuperfish, jsonRequestInit } from '../../api.ts';
import { userFacingFailure } from '../../utils/errorText.ts';
import { QuickSessionDialog } from './quick-session.tsx';
import { SessionLinkForm, type SessionLinkFormHandle } from '../../agent-link/SessionLinkForm.tsx';
import type { UnifiedLinkSubmitResult } from '../../agent-link/session-link-submit.ts';

import { ProjectGoal } from "./GoalDialogue.tsx";

/**
 * DSH 已归档但仍绑定在本现场的会话（后端 status='archived'，或新契约 hostArchived=true）：
 * 展示为「已归档 · 历史绑定」，不计入活跃绑定 / PM 兜底 / 投递候选，仍允许解除关联。
 */
type SessionWithArchive = N1SessionBinding & { readonly hostArchived?: boolean | null };
function isSessionArchived(s: N1SessionBinding): boolean {
  return s.status === 'archived' || (s as SessionWithArchive).hostArchived === true;
}

function renderPanelFooter(footerMount: HTMLDivElement | null | undefined, buttons: ReactNode) {
  return footerMount ? createPortal(buttons, footerMount) : <div className="pf-row pf-footer-actions" style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap" }}>{buttons}</div>;
}

function Settings({ client, data: { project, sessions, settings, outcomes }, patch, busy, run, footerMount, closeDialog }: Workspace) {
  const [manager, setManager] = useState(settings.managerSessionUid ?? '');
  const [rounds, setRounds] = useState(settings.maxNudgeRounds);
  const [saved, setSaved] = useState(false);
  const choices = Array.from(new Set([0, 1, 2, 3, 5, 10, settings.maxNudgeRounds])).sort((a, b) => a - b);
  const pmSessions = sessions.filter(s => s.roleKey === 'pm' && !isSessionArchived(s));
  const stale = !!manager && !pmSessions.some(s => s.sessionUid === manager);
  const saveSettings = () => {
    if (busy) return;
    // 失败时绝不沿用上一次的「已保存」提示：每次保存先清空，只有真实响应成功才重新置为已保存。
    setSaved(false);
    run(async () => {
      const result = await client.saveProjectSettings(project.id, { managerSessionUid: manager || null, maxNudgeRounds: rounds });
      patch({ settings: result, outcomes: outcomes.map(o => ({ ...o, maxNudgeRounds: result.maxNudgeRounds })) });
      setManager(result.managerSessionUid ?? ''); setRounds(result.maxNudgeRounds); setSaved(true);
    });
  };
  return <form className="pf-sheet" onChange={() => setSaved(false)} onSubmit={e => {
    e.preventDefault();
    saveSettings();
  }}>
    <aside><Plate subject="mail"/><h2>交付跟进</h2><p>{rounds?"最多自动追问 "+rounds+" 次":"只由你手动追问"}</p></aside>
    <section><label>项目经理兜底会话<select value={manager} disabled={busy} onChange={e => setManager(e.target.value)}>
      <option value="">暂不指定</option>
      {stale && <option value={manager} disabled>原会话已不是现任项目经理，请重新选择</option>}
      {pmSessions.map(s => <option key={s.sessionUid} value={s.sessionUid}>{sessionLabel(s)}</option>)}
    </select></label>
    <p className="pf-hint">仅可选现任项目经理；交付会话不可用时，追问默认发给项目经理。</p>
    <label>自动催收轮数<select value={rounds} disabled={busy} onChange={e => setRounds(Number(e.target.value))}>
      {choices.map(n => <option key={n} value={n}>{n ? `${n} 次` : '0 · 不自动催'}</option>)}
    </select></label>
    <p className="pf-hint">会话停下且无交付、进展或交代时才催收；有进展不代替交付。</p>
    {renderPanelFooter(footerMount, <><button type="button" className="sf-btn" disabled={busy} onClick={() => closeDialog?.()}>取消</button><button type="button" className="sf-btn sf-btn-primary" disabled={busy || stale} onClick={saveSettings}>保存设置</button></>)}
    {saved && <p role="status">催收设置已保存。</p>}</section>
  </form>;
}

export function BindSessions({ client, data: { project, sessions }, patch, busy, run, close, bots, initialBotId, botsPending, footerMount, openQuickCreate }: Workspace & {
  close: () => void;
  bots?: readonly N1BotOption[];
  initialBotId?: string;
  botsPending?: boolean;
}) {
  const { value, pending } = useLoad(() => client.listCandidateSessions(project.id), '可绑定会话');
  // 整表重取用最新 props，避免异步完成后用旧闭包里的会话表覆盖别处刚写入的名册。
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const [ids, setIds] = useState<string[]>([]);
  const [query,search]=useState("");
  const [model,setModel]=useState("");
  const [models,setModels]=useState<string[]>([]);
  const [note,setNote]=useState("");
  const [notice,setNotice]=useState("");
  const [creating,setCreating]=useState(false);
  const [createdInDialog,setCreatedInDialog]=useState(false);
  // S13: one optional partner for every checked session; "" keeps each session's current partner.
  const [bindBotId, setBindBotId] = useState(initialBotId && (bots ?? []).some(b => b.botId === initialBotId) ? initialBotId : "");
  // O-3: bots 异步到达后再同步一次预选；prev || initialBotId 绝不覆盖用户已手动改选的伙伴。
  useEffect(() => {
    if (initialBotId && (bots ?? []).some(b => b.botId === initialBotId)) {
      setBindBotId(prev => prev || initialBotId);
    }
  }, [initialBotId, bots]);
  // Only real, available host models populate the optional per-session model selector.
  useEffect(() => {
    let alive = true;
    const load = (client as typeof client & { getExecutorCatalog?: () => Promise<N1DeviceGroup[]> }).getExecutorCatalog;
    if (typeof load !== 'function') return;
    Promise.resolve().then(() => load.call(client)).then(groups => {
      if (!alive) return;
      const names = (Array.isArray(groups) ? groups : [])
        .flatMap(group => group.executors ?? [])
        .filter(executor => executor.kind === 'dsh' && executor.available === true)
        .flatMap(executor => executor.models ?? [])
        .filter(name => typeof name === 'string' && name.trim() && name !== '默认模型')
        .map(name => name.trim());
      setModels(Array.from(new Set(names)));
    }).catch(() => { if (alive) setModels([]); });
    return () => { alive = false; };
  }, [client]);
  const waitingForInitialBot = !!initialBotId && !(bots ?? []).some(b => b.botId === initialBotId) && !!botsPending;
  const bindSelected = () => run(async () => {
    const selected = [...ids];
    const body = note.trim();
    setNotice("");
    const bound = await client.bindProjectSessions(project.id, {
      hostSessionIds: selected,
      ...(bindBotId ? { botId: bindBotId } : {}),
      ...(model ? { executorModel: model } : {}),
    });
    // 写后以服务端名册为准；仅当整表读取失败时才回退合并本次返回（不冒充最新名册）。
    let nextSessions: N1SessionBinding[];
    try {
      const fresh = await client.listProjectSessions(project.id);
      nextSessions = Array.isArray(fresh) ? fresh : [];
    } catch {
      const merged = new Map([...sessionsRef.current, ...(bound ?? [])].map(s => [s.sessionUid, s]));
      nextSessions = [...merged.values()];
    }
    patch({ sessions: nextSessions });
    if (!body) { close(); return; }
    // Only sessions that are newly bound receive this note; never attach it to sessions that
    // already belonged to the project. The note uses the existing session rail-note service.
    const oldUids = new Set(sessionsRef.current.map(s => s.sessionUid));
    const newlyBound = (bound ?? []).filter(s => !oldUids.has(s.sessionUid));
    const targets = newlyBound.length ? newlyBound : nextSessions.filter(s => !oldUids.has(s.sessionUid));
    const failed: string[] = [];
    for (const s of targets) {
      try {
        const res = await fetchSuperfish('/n1/rail/notes', jsonRequestInit({
          sessionUid: s.sessionUid, title: '给智能体的备注', body, shareWithBot: true, syncToLibrary: false,
        }));
        if (!res.ok) failed.push(`${s.name}：${res.message || '保存失败'}`);
      } catch (reason) {
        failed.push(`${s.name}：${reason instanceof Error && reason.message ? reason.message : '保存失败'}`);
      }
    }
    if (failed.length) {
      // Binding already succeeded. Keep the panel open with a clear note, clear the selection so
      // the user does not click bind again, and never pretend the notes were saved.
      setNotice(`已绑定所选会话，但部分备注未保存：${failed.join('；')}。请到对应会话的便签中补记，不要重复绑定。`);
      setIds([]);
      return;
    }
    close();
  });
  if (!value) return pending;
  const term = query.trim().toLowerCase();
  const filtered = value.filter(c => (c.title + " " + c.cwd).toLowerCase().includes(term));
  const trimmedQuery = query.trim();
  if (creating) return <QuickSessionDialog open project={project} bots={[...(bots ?? [])]} lockToProject
    initialBotId={(bindBotId || initialBotId) ?? undefined} initialTitle={trimmedQuery}
    onClose={() => {
      setCreating(false);
      if (createdInDialog) { setCreatedInDialog(false); close(); }
    }}
    onSessionCreated={async () => {
      setCreatedInDialog(true);
      const fresh = await client.listProjectSessions(project.id);
      patch({ sessions: fresh });
    }} />;
  return <div className="pf-stack">
    <input type="search" placeholder="搜索会话或目录" aria-label="搜索可绑定会话" value={query} onChange={e=>search(e.target.value)}/>
    {!value.length && <p className="pf-hint">目前没有可直接绑定的现有会话。输入一个名称即可新建并绑定（确认前不会写入）。</p>}
    {trimmedQuery && !filtered.length && <div className="pf-row">
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => { setNotice(""); setCreatedInDialog(false); setCreating(true); }}>用「{trimmedQuery}」新建并绑定会话</button>
      <span className="pf-hint">没有匹配的现有会话，将沿用输入名称新建；仍需确认后才创建。</span>
    </div>}
    {!!value.length && <>
      <label className="pf-hint">统一指派伙伴（可选）
        <select aria-label="统一指派伙伴" value={bindBotId} disabled={busy || waitingForInitialBot} onChange={e => setBindBotId(e.target.value)}>
          {waitingForInitialBot ? <option value="">正在读取伙伴列表…</option> : <option value="">沿用会话当前伙伴</option>}
          {(bots ?? []).map(b => <option key={b.botId} value={b.botId}>{b.name}</option>)}
        </select>
      </label>
      {initialBotId && <p className="pf-hint">已为你预选伙伴，勾选要绑定给它的会话后点「绑定所选会话」生效（不会自动修改其他会话原有伙伴）。</p>}
      <div className="pf-row">
        <label>执行模型（可选）<select aria-label="执行模型（可选）" value={models.includes(model) ? model : ''} disabled={busy || !models.length} onChange={e => setModel(e.target.value)}>
          <option value="">跟随默认模型</option>
          {models.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>给智能体的备注（可选）<textarea aria-label="给智能体的备注" rows={2} value={note} disabled={busy} onChange={e => setNote(e.target.value)} placeholder="绑定成功后逐会话保存为共享便签，不拼进初始任务。" /></label>
      </div>
      <p className="pf-hint">模型只写所选会话的执行配置，不改全局默认；备注只给对应会话的智能体读取，不进入项目资料库。</p>
      <div className="pf-candidates">{filtered.map(c => <label key={c.hostSessionId} className="pf-check">
      <input type="checkbox" disabled={busy} checked={ids.includes(c.hostSessionId)} onChange={e => setIds(e.target.checked
        ? [...ids, c.hostSessionId] : ids.filter(id => id !== c.hostSessionId))} />
      <span>{c.title}<span className="pf-hint pf-clip" title={c.cwd}>{c.cwd}</span></span>
      </label>)}</div>
      {!filtered.length && <p className="pf-hint">没有匹配的现有会话。</p>}
    </>}
    {!value.length && openQuickCreate && <div className="pf-row">
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={openQuickCreate}>一步新建并绑定会话</button>
    </div>}
    {notice && <p className="pf-hint" role="alert" style={{ fontSize: 15 }}>{notice}</p>}
    {renderPanelFooter(footerMount, <><button type="button" className="sf-btn" disabled={busy} onClick={close}>取消</button><button type="button" className="sf-btn sf-btn-primary" disabled={busy || !ids.length || waitingForInitialBot} onClick={bindSelected}>绑定所选会话</button></>)}
  </div>;
}

function routeKey(group: N1LocationGroup, device: string | null, kind: N1ExecutorKind) {
  return JSON.stringify([group, device, kind]);
}

function isRegisteredDevice(group: N1DeviceGroup) {
  return group.group === 'device' || group.deviceId !== null;
}

type RouteState = 'connected' | 'channel-unready' | 'disconnected' | 'unavailable';

/**
 * R-08：按执行目录的真实字段区分四种状态。
 * - `N1DeviceGroup.online` 由后端 `N1OutcomeStore.devices()` 以 `enabled === 1 && last_probe_status === 'ready'`
 *   得出，只有已登记的远端设备可能为 false（默认/本设备分组恒为 true）。
 * - `N1ExecutorOption.available` 在本机分组只对探测 ready 的预置 CLI 为 true；从未探测/未安装的
 *   Codex、Claude 等属于「完全没有连接」，不展示。远端设备只有 `dsh` 原生代理经执行桥可用，
 *   其 Codex/Claude 恒不可用，属于无连接能力，同样不展示。
 * - `N1ExecutorOption.deliveryReady === false` 时，即使代理/设备本身在线可用，也只能归为
 *   `channel-unready`（委托通道未接通·仅保存配置），绝不能无提示地当作已连接可投递。
 * - 已登记但暂时不在线的设备（`online === false`）保留其 `dsh` 入口并标注「暂时断开」，
 *   由旁侧「刷新连接 / 前往设备设置」引导恢复。
 */
function routeState(group: N1DeviceGroup, executor: N1ExecutorOption): RouteState {
  if (group.online && executor.available) return executor.deliveryReady === false ? 'channel-unready' : 'connected';
  if (isRegisteredDevice(group) && !group.online && executor.kind === 'dsh') return 'disconnected';
  return 'unavailable';
}

type ConnectionProbeClient = { refreshExecutorConnections?: () => Promise<N1ConnectionRefreshReport> };

const DEVICE_STATUS_LABELS: Record<string, string> = {
  ready: '已就绪', offline: '离线', needs_init: '未初始化', incompatible: '不兼容', error: '探测失败', unknown: '状态未知',
};
const EXECUTOR_STATUS_LABELS: Record<string, string> = {
  ready: '已就绪', unavailable: '不可用', unknown: '状态未知', error: '探测失败',
};
const EXECUTOR_KIND_LABELS: Record<string, string> = {
  codex: 'Codex', cli_codex: 'Codex', claude: 'Claude', cli_claude: 'Claude', custom: '自定义代理', cli_custom: '自定义代理',
};

/** R-08：刷新结果只报真实探测到的内容；任何失败项都逐条列出，绝不冒充全成功。 */
function buildRefreshNote(report: N1ConnectionRefreshReport | undefined, probeFailure: string, next: N1DeviceGroup[]) {
  const offline = next.filter(group => isRegisteredDevice(group) && !group.online);
  if (!report && !probeFailure) {
    return offline.length
      ? `已重新读取目录（未重新探测设备）；仍有 ${offline.length} 台设备暂时断开。`
      : '已重新读取目录（未重新探测设备）。';
  }
  if (!report) {
    return `重新探测失败：${probeFailure || '未取得探测结果'}。已重新读取目录，连接状态可能仍是历史缓存。`;
  }
  const problems: string[] = [...report.errors];
  for (const device of report.devices) {
    if (!device.ready) problems.push(`${device.label}：${DEVICE_STATUS_LABELS[device.status] ?? '未就绪'}`);
  }
  for (const executor of report.executors) {
    if (!executor.ready) problems.push(`${EXECUTOR_KIND_LABELS[executor.kind] ?? '本机代理'}执行器：${EXECUTOR_STATUS_LABELS[executor.status] ?? '未就绪'}`);
  }
  if (probeFailure) problems.push(probeFailure);
  if (!problems.length) {
    return report.devices.length + report.executors.length === 0
      ? '已重新探测并重新读取目录：当前没有需要探测的设备或本机代理。'
      : '已重新探测并刷新连接状态。';
  }
  const tail = offline.length ? `仍有 ${offline.length} 台设备暂时断开。` : '目录已重新读取。';
  return `已重新探测并重新读取目录，但部分项目未就绪：${problems.join('；')}。${tail}`;
}

const ROLE_HELP: Record<N1RoleKey, string> = {
  pm: '项目经理：统筹项目目标、岗位任命与关键裁决，全现场唯一现任。',
  leader: '负责人：负责所选分组的分工、协调与交付推进。',
  worker: '执行成员：按派工执行具体任务并提交交付证据。',
};

function SessionEditor({ session, catalog, bots, workspace, close, refreshCatalog, refreshingCatalog, catalogNote }: {
  session: N1SessionBinding; catalog: N1DeviceGroup[]; bots: N1BotOption[]; workspace: Workspace; close: (message?: string) => void;
  refreshCatalog: () => Promise<void> | void; refreshingCatalog?: boolean; catalogNote?: string;
}) {
  const { client, data: { project, sessions }, run, patch, busy, openSession, footerMount, closeDialog } = workspace;
  const navigator = useSuperfishNavigator();
  const routes = catalog.flatMap(group => group.executors.map(executor => ({
    group, executor, key: routeKey(group.group, group.deviceId, executor.kind), state: routeState(group, executor),
  })));
  const visibleRoutes = routes.filter(r => r.state !== 'unavailable');
  const [route, setRoute] = useState(routeKey(session.locationGroup, session.deviceId, session.executorKind));
  const [model, setModel] = useState(session.executorModel);
  const [baseline, setBaseline] = useState(() => ({
    route: routeKey(session.locationGroup, session.deviceId, session.executorKind),
    model: session.executorModel,
  }));
  const routeTouched = route !== baseline.route;
  const modelTouched = model !== baseline.model;
  const [shareTouched, setShareTouched] = useState(false);
  // S0A O-6：编辑既有会话时绝不用外部导航的 initialBotId 覆盖它原本的伙伴；只有用户手动改下拉框才变更。
  const [bot, setBot] = useState(session.botId ?? '');
  const [role, setRole] = useState<N1RoleKey>(session.roleKey);
  const [streamId, setStreamId] = useState(session.streamId ?? '');
  const [handover, setHandover] = useState(false);
  const [share, setShare] = useState(session.shareRule);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const linkFormRef = useRef<SessionLinkFormHandle>(null);
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkSaveError, setLinkSaveError] = useState<string | null>(null);
  const selected = routes.find(r => r.key === route);
  const selectedState: RouteState = selected?.state ?? 'unavailable';
  const routeVisible = !!selected && selectedState !== 'unavailable';
  const models = selected?.executor.models ?? [];
  // 受控 select 始终用列表内合法的值：原保存模型不在新列表时默认选中第一个可用模型。
  const chosenModel = models.includes(model) ? model : (models[0] ?? '');
  const remote = selected?.group.group === 'device';
  const streams = (project.streams ?? []).filter(s => s.status === 'active');
  const otherPm = sessions.find(s => s.roleKey === 'pm' && s.sessionUid !== session.sessionUid);
  const needHandover = role === 'pm' && !!otherPm;
  const streamReady = role !== 'leader' || (!!streamId && streams.some(s => s.streamId === streamId));
  const execTouched = routeTouched || modelTouched;
  const channelUnready = selectedState === 'channel-unready' || selected?.executor.deliveryReady === false;
  // 执行位置/模型被主动改动时，新位置必须可选（已连接或仅保存配置的委托通道未接通）且模型合法；
  // 未改动时只校验岗位/伙伴，保存不会携带执行位置字段（离线/未接通也不阻塞改伙伴或岗位）。
  const execUsable = !!selected && routeVisible && (selectedState === 'connected' || selectedState === 'channel-unready')
    && models.includes(chosenModel);
  const canSave = streamReady && (execTouched ? execUsable : true);
  const disconnectedRoutes = visibleRoutes.filter(r => r.state === 'disconnected');
  const save = () => {
    if (busy || !canSave || linkBusy) return;
    return run(async () => {
      const changes: N1SessionBindingPatch = {
        ...(bot ? { botId: bot } : {}),
        role, streamId: role === 'pm' ? null : (streamId || null),
        ...(needHandover ? { confirmPmHandover: true } : {}),
      };
      if (execTouched && selected) {
        changes.locationGroup = selected.group.group;
        changes.deviceId = selected.group.deviceId;
        changes.executorKind = selected.executor.kind;
        changes.executorModel = chosenModel;
        changes.shareRule = remote ? share : 'confirm_each';
      } else if (shareTouched && selected) {
        changes.shareRule = remote ? share : 'confirm_each';
      }
      const updated = await client.updateProjectSession(project.id, session.sessionUid, changes);
      setBaseline({ route, model });
      // 岗位/伙伴保存后整表重取：转项目经理的交接会让旧 PM 行从名册消失，空表 [] 也如实生效。
      let nextSessions: N1SessionBinding[];
      try {
        const fresh = await client.listProjectSessions(project.id);
        nextSessions = Array.isArray(fresh) ? fresh : [];
      } catch {
        nextSessions = sessions.map(s => s.sessionUid === session.sessionUid ? updated : s);
      }
      patch({ sessions: nextSessions });
      const message = !execTouched
        ? '会话设置已保存（执行位置配置保持不变）。'
        : channelUnready
          ? '已保存配置（该委托通道当前未接通，不会自动投递执行）。'
          : '会话设置已保存。';
      // 未展开高级模式（或表单未挂载）：走与原来一字不差的原路径。
      const linkForm = linkFormRef.current;
      if (!linkForm) { close(message); return; }
      setLinkSaveError(null);
      setLinkBusy(true);
      let linkRes: UnifiedLinkSubmitResult | null = null;
      let linkThrow: string | null = null;
      try {
        linkRes = await linkForm.submit();
      } catch (error) {
        linkThrow = error instanceof Error && error.message.trim() ? error.message : '外部接续提交失败';
      } finally {
        setLinkBusy(false);
      }
      if (linkThrow !== null || !linkRes || !linkRes.ok) {
        const reason = linkThrow ?? linkRes?.reason ?? linkRes?.message ?? '请检查目标配置';
        setLinkSaveError(`上方岗位与伙伴设置已保存，但外部接续未生效：${reason}。表单已保留，可直接修正后再次点「保存会话设置」重试（不会重复新建会话）。`);
        return;
      }
      close(linkRes.linkStatus === 'unchanged-self' ? message : `${message} ${linkRes.message}`);
    });
  };
  const handleSubmit = (e: { preventDefault(): void }) => {
    e.preventDefault();
    if (!canSave || busy || linkBusy) return;
    if (needHandover) { setHandover(true); return; }
    save();
  };
  const sessionFooterForm = (
    <form className="pf-footer-form" onSubmit={handleSubmit} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", margin: 0 }}>
      <button type="button" className="sf-btn" disabled={busy} onClick={() => { if (handover && needHandover) setHandover(false); else closeDialog?.(); }}>{handover && needHandover ? "取消交接" : "取消"}</button>
      {handover && needHandover && <button type="button" className="sf-btn sf-btn-primary" disabled={busy || !canSave || linkBusy} onClick={save}>确认交接并保存</button>}
      <button type="submit" className="sf-btn sf-btn-primary" hidden={handover && needHandover} style={(handover && needHandover) ? { display: "none" } : undefined} disabled={busy || !canSave || linkBusy || (needHandover && handover)}>保存会话设置</button>
    </form>
  );
  return <div className="pf-stack pf-editor">
    <div className="pf-editor-head">
      <div className="pf-editor-title">
        <Avatars team={[session]} bots={bots} />
        <h2 title="会话名称跟随 DSH">{session.name}</h2>
        <span className="pf-role-tag" data-role={session.roleKey}>{fieldRoleText(session.roleKey, session.roleLabel)}</span>
        <span className="pf-hint" style={{ fontSize: 15 }}>{bots.find(b => b.botId === bot)?.name ?? session.botName ?? '未指定伙伴'}</span>
      </div>
      {openSession && <button type="button" className="sf-btn sf-btn-sm" disabled={busy || !session.hostSessionId} onClick={() => { if (session.hostSessionId) openSession(session.hostSessionId); }}>打开对话 ↗</button>}
    </div>
    <fieldset><legend>任务交给谁执行</legend>
    <label>位置与执行代理<select disabled={busy} value={route} onChange={e => {
      const nextRoute = e.target.value;
      const next = routes.find(r => r.key === nextRoute);
      setRoute(nextRoute);
      // 只有改到非基准位置才取新执行器首模型；改回基准位置时恢复原模型，避免静默覆盖。
      setModel(nextRoute === baseline.route ? baseline.model : (next?.executor.models[0] ?? ''));
      // An existing grant never follows a change of device or executor.
      setShare('confirm_each'); setShareTouched(false);
    }}>
      {!routeVisible && <option value={route}>{selected
        ? `${selected.group.label} · ${selected.executor.label}（原配置不可用，请改选其他位置）`
        : '当前配置不可用，请改选其他位置'}</option>}
      {catalog.map(group => {
        const groupRoutes = visibleRoutes.filter(r => r.group === group);
        if (!groupRoutes.length) return null;
        return <optgroup key={`${group.group}:${group.deviceId}`} label={group.label}>
          {groupRoutes.map(({ key, executor, state: optionState }) => <option key={key} value={key}>
            {group.label} · {executor.label}{optionState === 'disconnected' ? '（暂时断开）' : optionState === 'channel-unready' ? '（委托通道未接通）' : ''}
          </option>)}
        </optgroup>;
      })}
    </select></label>
    <div className="pf-row" style={{ gap: 8, flexWrap: 'wrap' }}>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy || refreshingCatalog} onClick={() => { void refreshCatalog(); }}>{refreshingCatalog ? <SfLoading variant="compact" label="正在重新探测连接…" /> : '刷新连接'}</button>
      <span className="pf-hint" style={{ fontSize: 15 }}>点击后会真实探测已登记设备与本机代理，不是只重读旧状态。</span>
    </div>
    {!routeVisible && <p className="pf-hint" role="status" style={{ fontSize: 15 }}>当前位置与执行代理不可用，请改选下方可用的位置。</p>}
    {selectedState === 'channel-unready' && <div className="pf-confirm" role="alert" style={{ fontSize: 15 }}>
      <p style={{ fontSize: 15 }}>该执行位置的跨 Agent / 远端委托投递通道当前未接通：可以保存此配置，但在通道配置接通前系统不会自动投递执行，也不会将成果委托送到这里。{selected?.executor.deliveryNote ? `原因：${selected.executor.deliveryNote}` : ''}</p>
    </div>}
    {(selectedState === 'disconnected' || disconnectedRoutes.length > 0) && <div className="pf-stack" role="group" aria-label="连接引导" style={{ gap: 6 }}>
      <p className="pf-hint" role="status" style={{ fontSize: 15 }}>{selectedState === 'disconnected'
        ? '所选设备暂时断开：可重新探测连接，或前往设备设置重新连接。'
        : '部分设备暂时断开：可重新探测连接，或前往设备设置重新连接。'}</p>
      <div className="pf-row">
        <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => navigator.navigate({ type: 'settings', section: 'w3probe', anchor: 'probe-agents' })}>前往设备设置</button>
      </div>
    </div>}
    {catalogNote && <p className="pf-hint" role="status" style={{ fontSize: 15 }}>{catalogNote}</p>}
    <label>执行模型<select disabled={busy || !models.length || selectedState === 'unavailable'} value={chosenModel} onChange={e => { setModel(e.target.value); }}>
      {!models.length && <option value="">{selected ? (selectedState === 'disconnected' ? '连接后可用模型' : '暂无可用模型') : '请先选择可用位置'}</option>}
      {models.map(name => <option value={name} key={name}>{name}</option>)}
    </select></label>
    <p className="pf-hint">此处为幕后执行模型；当前对话窗口聊天模型可在输入框右下角调整。</p>
    {selected?.executor.note && <p className="pf-hint">{selected.executor.note}</p>}
    {remote && <label>远端可用资料<select disabled={busy} value={share} onChange={e => { setShare(e.target.value as N1ShareRule); setShareTouched(true); }}>
      <option value="confirm_each">按次确认</option><option value="selected_only">允许按需传递已选任务附件</option><option value="none">不传文件</option>
    </select></label>}
    </fieldset>
    <fieldset><legend>伙伴与分工</legend>
    <label>伙伴 BOT<select disabled={busy} value={bot} onChange={e => setBot(e.target.value)}>
      {!session.botId && <option value="">暂不指定</option>}
      {session.botId && !bots.some(b => b.botId === session.botId) && <option value={session.botId} disabled>{session.botName ?? '原伙伴不可用'}</option>}
      {bots.map(b => <option key={b.botId} value={b.botId}>{b.name}</option>)}
    </select></label>

    <label>项目岗位<select disabled={busy} value={role} onChange={e => {
      setRole(e.target.value as N1RoleKey); setHandover(false);
    }}>
      <option value="pm">项目经理</option>
      <option value="leader">负责人</option>
      <option value="worker">执行成员</option>
    </select></label>
    {role === 'leader' && <label>负责分组<select disabled={busy} value={streamId} onChange={e => setStreamId(e.target.value)}>
      <option value="">请选择负责分组（必选）</option>
      {streams.map(s => <option key={s.streamId} value={s.streamId}>{s.name}</option>)}
    </select></label>}
    {role === 'leader' && !streams.length && <div className="pf-row pf-full">
      <p className="pf-hint pf-grow" role="status" style={{ fontSize: 15 }}>该项目还没有活跃的负责分组，请先在项目详情里创建分组后再选择负责人。</p>
      <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => { setRole('worker'); setStreamId(''); setHandover(false); }}>改选执行成员（不指定分组）</button>
    </div>}
    {role === 'leader' && !!streams.length && !streamId && <p className="pf-hint" role="status" style={{ fontSize: 15 }}>负责人必须选择负责分组。</p>}
    {role === 'worker' && <label>负责分组（可选）<select disabled={busy} value={streamId} onChange={e => setStreamId(e.target.value)}>
      <option value="">不指定分组</option>
      {streams.map(s => <option key={s.streamId} value={s.streamId}>{s.name}</option>)}
    </select></label>}
    </fieldset>
    <section className="pf-role-help" role="note" aria-label="岗位权限说明" style={{ fontSize: 15 }}>
      <strong style={{ fontSize: 15 }}>岗位权限说明</strong>
      <p style={{ fontSize: 15 }}>{ROLE_HELP[role]}</p>
    </section>
    {linkSaveError && <p role="alert" className="pf-hint" style={{ fontSize: 15, color: 'var(--pf-error, var(--sf-danger))' }}>{linkSaveError}</p>}
    <section className="pf-stack" aria-label="高级模式">
      <div className="pf-row">
        <button type="button" className="sf-btn sf-btn-sm" disabled={busy} aria-expanded={advancedOpen} onClick={() => setAdvancedOpen(open => !open)}>高级模式</button>
        <span className="pf-hint" style={{ fontSize: 15 }}>接入其他设备、外部应用与目标会话；不影响上方的基本岗位与执行设置。</span>
      </div>
      {advancedOpen && <div className="pf-stack" data-testid="agent-link-advanced">
        <p className="pf-hint" style={{ fontSize: 15 }}>接入其他设备、外部应用与目标会话；点底部「保存会话设置」一次同时保存上方设置与这里的接续配置。</p>
        <SessionLinkForm ref={linkFormRef} sessionUid={session.sessionUid} embedded />
      </div>}
    </section>
    {handover && needHandover && <div className="pf-confirm" role="alert" style={{ fontSize: 15 }}>
      <p style={{ fontSize: 15 }}>当前项目经理是「{otherPm!.name}」，确认交接给该成员？</p>
    </div>}
    {renderPanelFooter(footerMount, sessionFooterForm)}
  </div>;
}

function Sessions(workspace: Workspace & { bots: ReturnType<typeof useLoad<N1BotOption[]>>; initialBotId?: string }) {
  const { client, data: { project, sessions }, bots, busy, run, patch } = workspace;
  // 最新 props 引用 + 单调请求序号：异步写后用服务端整表替换，晚到的旧响应绝不覆盖新名册。
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const rosterSeq = useRef(0);
  const reloadRoster = async (): Promise<{ applied: boolean; list: N1SessionBinding[] | null }> => {
    const seq = ++rosterSeq.current;
    try {
      const fresh = await client.listProjectSessions(project.id);
      if (seq !== rosterSeq.current) return { applied: false, list: null };
      const list = Array.isArray(fresh) ? fresh : [];
      patch({ sessions: list });
      return { applied: true, list };
    } catch {
      return { applied: seq === rosterSeq.current, list: null };
    }
  };
  const catalog = useLoad(() => client.getExecutorCatalog(), '执行配置');
  const [refreshingCatalog, setRefreshingCatalog] = useState(false);
  const [catalogNote, setCatalogNote] = useState('');
  const refreshCatalog = async () => {
    if (refreshingCatalog) return;
    setRefreshingCatalog(true); setCatalogNote('');
    let report: N1ConnectionRefreshReport | undefined;
    let probeFailure = '';
    try {
      const probe = (client as typeof client & ConnectionProbeClient).refreshExecutorConnections;
      if (typeof probe === 'function') {
        try { report = await probe.call(client); }
        catch (error) { probeFailure = error instanceof Error && error.message.trim() ? error.message : '探测请求未完成'; }
      }
      const next = await client.getExecutorCatalog();
      catalog.setValue(next);
      setCatalogNote(buildRefreshNote(report, probeFailure, next));
    } catch (error) {
      const detail = error instanceof Error && error.message.trim() ? error.message : '未知错误';
      setCatalogNote(`重新读取执行目录失败：${detail}。请重试或前往设备设置。`);
    } finally { setRefreshingCatalog(false); }
  };
  const [open,setOpen]=useState((sessions.find(s => !isSessionArchived(s)) ?? sessions[0])?.sessionUid);
  // 外部带 botId 的「前往项目绑定/分配会话」意图必须进入绑定面板，而不是打开既有会话的编辑器。
  const [binding,setBinding]=useState(Boolean(workspace.initialBotId) || !sessions.length);
  useEffect(() => { if (workspace.initialBotId) setBinding(true); }, [workspace.initialBotId]);
  const [query,search]=useState("");
  const [notice,announce]=useState("");
  // m6：解绑原地两步确认 + 诚实重新绑定（只有真实接口成功才提示已绑定，绝不在本地假装撤销）。
  const [confirmUid, setConfirmUid] = useState<string | null>(null);
  const [unbinding, setUnbinding] = useState(false);
  const [unbindFailure, setUnbindFailure] = useState<{ uid: string; message: string; rosterGone?: boolean } | null>(null);
  const [receipt, setReceipt] = useState<{ sessionUid: string; hostSessionId: string | null; name: string } | null>(null);
  const [rebound, setRebound] = useState(false);
  const [rebindBusy, setRebindBusy] = useState(false);
  const [rebindFailure, setRebindFailure] = useState('');
  const term = query.trim().toLowerCase();
  const activeSessions = sessions.filter(s => !isSessionArchived(s));
  const archivedSessions = sessions.filter(isSessionArchived);
  const matches = (s: N1SessionBinding) => sessionLabel(s).toLowerCase().includes(term) || (s.name ?? '').toLowerCase().includes(term);
  const activeRows = activeSessions.filter(matches);
  const archivedRows = archivedSessions.filter(matches);
  const active = sessions.find(s=>s.sessionUid===open) ?? activeSessions[0] ?? sessions[0];
  const allStreams = project.streams ?? [];
  const activeStreams = allStreams.filter(s => s.status === 'active');
  // 分组名一律从真实项目数据读取：优先会话行自带的 streamName，其次项目分组表；绝不编造。
  const groupNameOf = (s: N1SessionBinding) => (s.streamName ?? '').trim()
    || allStreams.find(st => st.streamId === s.streamId)?.name
    || '未命名分组';
  const unbind = (s: N1SessionBinding) => {
    if (busy || unbinding) return;
    setUnbindFailure(null);
    setUnbinding(true);
    void run(async () => {
      try {
        await client.unbindProjectSession(project.id, s.sessionUid);
        // 只有真实解绑接口成功后才从列表移除：以服务端整表为准（清幽灵行）；整表读取失败时
        // 才本地移除刚解绑的这一行，绝不在失败时假装成功。
        const fresh = await reloadRoster();
        let table = fresh.list;
        if (table === null) {
          table = sessionsRef.current.filter(x => x.sessionUid !== s.sessionUid);
          if (fresh.applied) patch({ sessions: table });
        }
        setConfirmUid(null);
        setReceipt({ sessionUid: s.sessionUid, hostSessionId: s.hostSessionId ?? null, name: s.name });
        setRebound(false);
        setRebindFailure('');
        announce("");
        if (open === s.sessionUid) setOpen(table.find(x => x.sessionUid !== s.sessionUid)?.sessionUid ?? '');
      } catch (error) {
        const message = userFacingFailure(error, '解绑失败，请重试');
        // 失败后也按服务端名册对账一次：行仍在或读取失败时保留原确认条可重试；行已消失则
        // 收掉失效确认条，并在名册上方继续可见地报出这次失败。不报成功、不重投、不本地伪删。
        const fresh = await reloadRoster();
        const stillListed = fresh.list === null
          ? sessionsRef.current.some(x => x.sessionUid === s.sessionUid)
          : fresh.list.some(x => x.sessionUid === s.sessionUid);
        if (!stillListed) setConfirmUid(current => current === s.sessionUid ? null : current);
        setUnbindFailure({ uid: s.sessionUid, message, rosterGone: !stillListed });
      } finally {
        setUnbinding(false);
      }
    });
  };
  const rebind = () => {
    if (!receipt || rebindBusy) return;
    const hostSessionId = receipt.hostSessionId;
    if (!hostSessionId) { setRebindFailure('这个会话没有可用的宿主会话编号，无法在这里直接重新绑定。'); return; }
    setRebindBusy(true);
    setRebindFailure('');
    void (async () => {
      try {
        // 真实绑定接口：只有 2xx 成功返回后才会走到下面，失败在这里抛错并由 role=alert 如实呈现。
        const bound = await client.bindProjectSessions(project.id, { hostSessionIds: [hostSessionId] });
        // 以服务端名册整表为准；读取失败时退回本次绑定返回（不把本地合并冒充最新名册）。
        const fresh = await reloadRoster();
        let table: N1SessionBinding[] | null = fresh.list;
        if (table === null) {
          const merged = new Map([...sessionsRef.current, ...((Array.isArray(bound) ? bound : []) as N1SessionBinding[])].map(s => [s.sessionUid, s]));
          table = [...merged.values()];
          if (fresh.applied) patch({ sessions: table });
        }
        const restored = table.find(s => s.sessionUid === receipt.sessionUid && s.hostSessionId === hostSessionId)
          ?? table.find(s => s.hostSessionId === hostSessionId);
        if (!restored) {
          setRebindFailure('绑定接口已返回，但项目会话里没有找到这个会话，请刷新后核对，不要重复绑定。');
          return;
        }
        setReceipt({ sessionUid: restored.sessionUid, hostSessionId: restored.hostSessionId ?? hostSessionId, name: restored.name });
        setOpen(restored.sessionUid);
        setBinding(false);
        setConfirmUid(null);
        setRebound(true);
      } catch (error) {
        setRebindFailure(userFacingFailure(error, '重新绑定失败，请重试'));
      } finally {
        setRebindBusy(false);
      }
    })();
  };
  const refreshRosterManually = () => {
    if (busy) return;
    announce('');
    void run(async () => {
      const fresh = await reloadRoster();
      if (fresh.list !== null) announce(`已刷新项目会话名册（${fresh.list.length} 个会话）。`);
      else announce('刷新项目会话名册失败，请稍后重试。');
    });
  };
  const renderRosterRow = (s: N1SessionBinding, archived: boolean) => {
    const confirming = confirmUid === s.sessionUid;
    const failure = unbindFailure?.uid === s.sessionUid && !unbindFailure.rosterGone ? unbindFailure.message : '';
    return <li key={s.sessionUid} className="pf-roster-row" data-active={!binding && active === s} data-confirming={confirming || undefined} data-archived={archived || undefined}>
      <div className="pf-roster-line">
        <button type="button" className="pf-roster-pick" aria-pressed={!binding && active === s} disabled={busy} title="查看并配置这个会话"
          onClick={()=>{setOpen(s.sessionUid);setBinding(false);setConfirmUid(null);setUnbindFailure(null);announce("")}}>
          <Avatars team={[s]} bots={bots.value}/><span className="pf-roster-name"><strong>{s.name}</strong></span>
        </button>
        <span className="pf-role-tag" data-role={s.roleKey}>{fieldRoleText(s.roleKey, s.roleLabel)}</span>
        {archived && <span className="pf-role-tag pf-archived-tag" data-role="archived">已归档 · 历史绑定</span>}
        <span className="pf-roster-meta">{s.botName ?? '未指定伙伴'}{s.roleKey === 'leader' ? ` · 负责分组：${groupNameOf(s)}` : s.streamId ? ` · 分组：${groupNameOf(s)}` : ''}</span>
        <span className="pf-roster-actions">
          <button type="button" data-sf-cap="roster.retire" className="sf-btn sf-btn-sm pf-unbind-btn" disabled={busy || unbinding} aria-expanded={confirming}
            onClick={()=>{setConfirmUid(confirming ? null : s.sessionUid);setUnbindFailure(null)}}>解绑</button>
        </span>
      </div>
      {confirming && <div className="pf-unbind-confirm" role="group" aria-label={`解除「${s.name}」与本现场的绑定`}>
        <p>{`解除「${s.name}」与本现场的绑定？解绑后可重新添加绑定。`}</p>
        {failure && <p className="pf-rebind-error" role="alert">{failure}</p>}
        <div className="pf-row">
          <button type="button" className="pf-danger sf-btn sf-btn-sm" disabled={busy || unbinding} onClick={()=>unbind(s)}>{unbinding ? <SfLoading variant="compact" label="正在解绑…" /> : '确认解绑'}</button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={unbinding} onClick={()=>{setConfirmUid(null);setUnbindFailure(null)}}>取消</button>
        </div>
      </div>}
    </li>;
  };
  return <div className="pf-crew pf-field-board">
    <div className="pf-board-head">
      <div className="pf-board-title">
        <h2>会话归属</h2>
        <p className="pf-hint">本现场活跃绑定 {activeSessions.length} 个会话{archivedSessions.length > 0 ? `，已归档 · 历史绑定 ${archivedSessions.length} 个（不计入活跃绑定与投递候选，仍可解除关联）` : ''}；成员岗位只有项目经理、负责人、执行成员三种，项目经理全现场唯一。外部应用的跨端接续不在归属列表里，请选中会话后在下方「高级模式」单独配置。</p>
      </div>
      <div className="pf-row">
        <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={refreshRosterManually}>刷新名册</button>
        <button type="button" className="sf-btn sf-btn-sm pf-plus-btn" disabled={busy} aria-expanded={binding} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 6, lineHeight: 1.2 }}
          onClick={()=>{setBinding(!binding);setConfirmUid(null);setUnbindFailure(null);announce("")}}>
          <SfPlusIcon size={16} style={{ display: 'block', flex: 'none' }} /><span style={{ lineHeight: 1.2 }}>绑定会话</span>
        </button>
      </div>
    </div>
    <input type="search" value={query} onChange={e=>search(e.target.value)} placeholder="搜索会话或伙伴" aria-label="搜索项目会话"/>
    {receipt && <div className="pf-rebind">
      {rebound
        ? <>
          <p role="status">{`已重新绑定「${receipt.name}」与本现场的归属。`}</p>
          <div className="pf-row"><button type="button" className="sf-btn sf-btn-sm" onClick={() => { setReceipt(null); setRebindFailure(''); }}>知道了</button></div>
        </>
        : <>
          <p role="status">{`已解除「${receipt.name}」与本现场的绑定。会话、历史成果与跟进记录都已保留，可重新添加绑定。`}</p>
          {receipt.hostSessionId
            ? <div className="pf-row">
              <button type="button" className="sf-btn sf-btn-sm" disabled={rebindBusy} onClick={rebind}>{rebindBusy ? <SfLoading variant="compact" label="正在重新绑定…" /> : '重新绑定'}</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={rebindBusy} onClick={() => { setReceipt(null); setRebindFailure(''); }}>知道了</button>
            </div>
            : <p className="pf-hint" style={{ fontSize: 15 }}>这个会话没有可用的宿主会话编号，无法在这里直接重新绑定；请点上方「绑定会话」从候选列表重新选择。</p>}
          {rebindFailure && <p className="pf-rebind-error" role="alert">{rebindFailure}</p>}
        </>}
    </div>}
    {unbindFailure?.rosterGone && <p className="pf-rebind-error" role="alert">{unbindFailure.message}</p>}
    <ul className="pf-roster" aria-label="本现场会话归属">
      {activeRows.map(s => renderRosterRow(s, false))}
      {!activeRows.length && !archivedRows.length && <li className="pf-roster-empty"><p className="pf-hint" style={{ fontSize: 15 }}>{sessions.length?"没有匹配的会话":"尚未绑定会话"}</p></li>}
      {!activeRows.length && archivedRows.length > 0 && <li className="pf-roster-empty"><p className="pf-hint" style={{ fontSize: 15 }}>没有匹配的活跃会话；已归档的历史绑定见下方。</p></li>}
    </ul>
    {archivedRows.length > 0 && <div className="pf-roster-archived" data-testid="pf-roster-archived">
      <p className="pf-hint" style={{ fontSize: 15 }}>已归档 · 历史绑定（{archivedRows.length}）：岗位与历史记录保留；不参与投递，仍可解除关联。</p>
      <ul className="pf-roster" aria-label="已归档的历史绑定">
        {archivedRows.map(s => renderRosterRow(s, true))}
      </ul>
    </div>}
    <section className="pf-board-editor">{notice&&<span className="pf-hint" role="status">{notice}</span>}
      {binding?<><h2>绑定现有会话</h2>{!bots.value ? bots.pending : <BindSessions {...workspace} bots={bots.value} initialBotId={workspace.initialBotId} close={()=>{setBinding(false);announce("已更新项目会话")}}/>}</>:
        !active?<p className="pf-hint" style={{ fontSize: 15 }}>还没有绑定会话，点上方「绑定会话」添加成员。</p>:!catalog.value?catalog.pending:!bots.value?bots.pending:
        <SessionEditor key={active.sessionUid} session={active} catalog={catalog.value} bots={bots.value} workspace={workspace} close={(message?: string)=>announce(message ?? "已更新项目会话")}
          refreshCatalog={refreshCatalog} refreshingCatalog={refreshingCatalog} catalogNote={catalogNote}/>}
    </section>
  </div>;
}

export const panels = { 项目目标: ProjectGoal, 项目会话: Sessions, 催收与设置: Settings };
export type Panel = keyof typeof panels;
