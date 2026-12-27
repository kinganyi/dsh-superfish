/**
 * W3 项目跟进深化 · 一步新建并绑定干净项目会话。
 * 两条路：① 现有项目下一键建干净会话；② 填项目名一步「新建项目 + 自动建归属该项目的根会话」。
 * 走正式 HTTP → SteeringDispatcher.provisionProjectRole / engine.createProject，不在前端造任何记录。
 */
import { useMemo, useState } from 'react';
import type { N1BotOption, N1ProjectDetail, N1ProjectSummary } from '../../../shared/stage-n1-contracts.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { createW3ProjectClient, type W3QuickProjectResult, type W3SessionInfo } from './w3-client.ts';

const STYLES = `.qs {display:flex; flex-direction:column; gap:12px; font-size:15px; color:var(--pf-ink,#19283b)}
.qs * {font-size:15px}
.qs-tabs {display:flex; gap:8px}
.qs-row {display:flex; gap:8px; align-items:center; flex-wrap:wrap}
.qs-error {color:#a73240}
.qs-ok {border:1px solid #a1d4b6; background:#e3f6e9; border-radius:8px; padding:10px 12px}
.qs-field {display:grid; gap:4px}
.qs-hint {color:#506378}
`;

export interface QuickSessionDialogProps {
  open: boolean;
  onClose: () => void;
  project?: N1ProjectDetail;
  projects?: N1ProjectSummary[];
  bots: N1BotOption[];
  onProjectCreated?: (projectId: string) => void | Promise<void>;
  onSessionCreated?: () => void | Promise<void>;
  onOpenSession?: (hostSessionId: string) => void;
  client?: Pick<ReturnType<typeof createW3ProjectClient>, 'quickCreateSession' | 'quickCreateProjectWithSession'>;
}

type Result = { kind: 'session'; session: W3SessionInfo } | { kind: 'project'; result: W3QuickProjectResult };

export function QuickSessionDialog(props: QuickSessionDialogProps) {
  const { open, onClose, project, bots, onOpenSession } = props;
  const client = useMemo(() => props.client ?? createW3ProjectClient(), [props.client]);
  const [mode, setMode] = useState<'existing' | 'new'>(project ? 'existing' : 'new');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [title, setTitle] = useState('');
  const [botId, setBotId] = useState('');
  const [role, setRole] = useState<'pm' | 'leader' | 'worker'>('worker');
  const [streamId, setStreamId] = useState('');
  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [opened, setOpened] = useState('');
  const [copied, setCopied] = useState('');
  if (!open) return null;

  const streams = (project?.streams ?? []).filter(s => s.status === 'active');
  const needsStream = role === 'leader' && mode === 'existing';
  const canSubmit = mode === 'existing'
    ? !!project && !!title.trim() && !!botId && (!needsStream || !!streamId)
    : !!name.trim() && !!title.trim() && !!botId && role !== 'leader';

  const reset = () => { setResult(null); setError(''); setOpened(''); setCopied(''); };

  async function submit() {
    if (!canSubmit || busy) return;
    setBusy(true); setError(''); setResult(null);
    try {
      if (mode === 'existing' && project) {
        const r = await client.quickCreateSession(project.id, {
          title: title.trim(), botId, role, streamId: role === 'pm' ? null : (streamId || null),
          cwd: cwd.trim() || null, initialPrompt: prompt.trim() || null,
        });
        setResult({ kind: 'session', session: r.session });
        await props.onSessionCreated?.();
      } else {
        const r = await client.quickCreateProjectWithSession({
          name: name.trim(), goal: goal.trim() || undefined, title: title.trim(), botId, role,
          streamId: null, cwd: cwd.trim() || null, initialPrompt: prompt.trim() || null,
        });
        setResult({ kind: 'project', result: r });
        await props.onProjectCreated?.(r.project.id);
        if (r.session) await props.onSessionCreated?.();
      }
    } catch (e) { setError(e instanceof Error ? e.message : '操作未完成，请稍后重试'); }
    finally { setBusy(false); }
  }

  function openIt(session: W3SessionInfo) {
    if (onOpenSession) { try { onOpenSession(session.hostSessionId); setOpened('已请求打开会话'); return; } catch { /* fall through to copy */ } }
    setOpened('当前页面没有传入打开会话的入口，请复制会话 ID 后在左侧会话列表打开。');
    try { void navigator.clipboard?.writeText(session.hostSessionId); setCopied('已复制会话 ID'); } catch { /* ignore */ }
  }

  const sessionOf = result ? (result.kind === 'session' ? result.session : result.result.session) : null;
  const projectOf = result?.kind === 'project' ? result.result.project : null;
  const sessionError = result?.kind === 'project' ? result.result.sessionError : null;

  return <SfDialog open onClose={onClose} title="一步新建并绑定项目会话" subtitle="新建干净根会话，自动归属项目"
    width={720} panelStyle={{ maxHeight: 'min(860px, 88vh)' }} dismissOnBackdrop={false}
    footer={<div className="qs-row">
      <button className="pf-primary" disabled={busy || !canSubmit} onClick={submit}>{busy ? '正在创建…' : mode === 'existing' ? '一键建会话' : '新建项目并建会话'}</button>
      <button onClick={onClose}>关闭</button>
    </div>}>
    <style>{STYLES}</style>
    <div className="qs">
      <div className="qs-tabs" role="tablist" aria-label="创建方式">
        <button role="tab" aria-selected={mode === 'existing'} disabled={busy || !project} onClick={() => { setMode('existing'); reset(); }}>在现有项目下新建</button>
        <button role="tab" aria-selected={mode === 'new'} disabled={busy} onClick={() => { setMode('new'); reset(); }}>新建项目并建会话</button>
      </div>
      {mode === 'existing' && project && <p className="qs-hint">项目：{project.name}</p>}
      {mode === 'new' && <div className="qs-field"><label>项目名称<input aria-label="项目名称" value={name} disabled={busy} onChange={e => setName(e.target.value)} /></label>
        <label>项目目标（可选）<textarea aria-label="项目目标" rows={2} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label></div>}
      <div className="qs-field"><label>会话名称<input aria-label="会话名称" value={title} disabled={busy} onChange={e => setTitle(e.target.value)} /></label></div>
      <div className="qs-row">
        <label>伙伴 BOT<select aria-label="伙伴 BOT" value={botId} disabled={busy} onChange={e => setBotId(e.target.value)}>
          <option value="">请选择伙伴 BOT</option>{bots.map(b => <option key={b.botId} value={b.botId}>{b.name}</option>)}
        </select></label>
        <label>项目岗位<select aria-label="项目岗位" value={role} disabled={busy} onChange={e => setRole(e.target.value as 'pm' | 'leader' | 'worker')}>
          <option value="worker">执行成员</option><option value="leader">工作线负责人</option><option value="pm">项目经理</option>
        </select></label>
      </div>
      {mode === 'existing' && role === 'leader' && <label>所属工作线（必选）<select aria-label="所属工作线" value={streamId} disabled={busy} onChange={e => setStreamId(e.target.value)}>
        <option value="">请选择所属工作线</option>{streams.map(s => <option key={s.streamId} value={s.streamId}>{s.name}</option>)}
      </select></label>}
      {mode === 'existing' && role === 'leader' && !streams.length && <p className="qs-hint">该项目还没有活跃工作线，不能指派工作线负责人。</p>}
      {mode === 'new' && role === 'leader' && <p className="qs-hint">新项目还没有工作线；建好后可在「项目会话」里改岗位。</p>}
      <div className="qs-field"><label>工作目录（可选）<input aria-label="工作目录" value={cwd} disabled={busy} onChange={e => setCwd(e.target.value)} placeholder="留空则用项目根目录" /></label></div>
      <div className="qs-field"><label>交给它的第一件事（可选）<textarea aria-label="初始任务" rows={2} value={prompt} disabled={busy} onChange={e => setPrompt(e.target.value)} /></label></div>
      {error && <p role="alert" className="qs-error">{error}</p>}
      {result && <div className="qs-ok" role="status">
        {projectOf && <p>项目已创建：{projectOf.name}（{projectOf.id}）</p>}
        {sessionOf ? <>
          <p>会话已创建：<strong>{sessionOf.title}</strong></p>
          <p>会话 ID：<code>{sessionOf.hostSessionId}</code> · 内部 ID：{sessionOf.sessionUid} · 岗位：{sessionOf.role}</p>
          <div className="qs-row"><button className="pf-primary" onClick={() => openIt(sessionOf)}>立即打开会话</button>
            {opened && <span role="status">{opened}</span>}{copied && <span role="status">{copied}</span>}</div>
        </> : sessionError ? <p role="alert" className="qs-error">项目已建好，但会话没有建成：{sessionError.message}（{sessionError.code}）</p> : null}
      </div>}
    </div>
  </SfDialog>;
}
