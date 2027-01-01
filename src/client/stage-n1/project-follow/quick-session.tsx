import { Plate } from "../../atelier/Print.tsx";
/**
 * W3 项目跟进 · 一步新建并绑定本机项目会话（纯本机版）。
 * 两条路：① 现有项目下新建干净会话并绑定；② 填项目名一步新建项目并建归属会话。
 * 走正式 HTTP → SteeringDispatcher.provisionProjectRole / engine.createProject，不在前端造记录。
 * 会话名称用 SfInput 输入新名称；认领已有未归属会话由「会话归属 → 添加会话」专责完成。
 * 保留守卫：防双发锁、创建前不写入、失败如实提示、模型失效阻断、未发送首任务关闭确认。
 */
import { useEffect, useMemo, useRef, useState, useId } from 'react';
import type { N1BotOption, N1ProjectDetail, N1ProjectSummary } from '../../../shared/stage-n1-contracts.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfInput } from '../../components/ui/SfInput.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { createW3ProjectClient, type W3QuickProjectResult, type W3QuickSessionClient, type W3SessionInfo } from './w3-client.ts';

const STYLES = `.qs {display:flex; flex-direction:column; gap:12px; font-size:var(--sf-font-body, 15px); color:var(--pf-ink,var(--sf-ink))}
.qs * {font-size:var(--sf-font-body, 15px)}
.qs-tabs {display:flex; gap:8px; flex-wrap:wrap}
.qs-row {display:flex; gap:8px; align-items:center; flex-wrap:wrap}
.qs-error {color:var(--pf-error,var(--sf-danger)); margin:0}
.qs-ok {border:1px solid var(--sf-ok-border,var(--sf-border)); background:var(--sf-ok-soft,var(--sf-surface-subtle)); border-radius:8px; padding:12px; display:grid; gap:8px}
.qs-warn {border:1px solid var(--pf-line,var(--sf-border)); background:var(--pf-soft,var(--sf-surface-subtle)); border-radius:8px; padding:10px 12px; display:grid; gap:8px; color:var(--pf-ink,var(--sf-ink))}
.qs-warn p {margin:0}
.qs-status {color:var(--pf-ink,var(--sf-ink)); margin:0}
.qs-field {display:grid; gap:6px}
.qs-field-label {font-size:var(--sf-font-body, 15px); color:var(--pf-ink,var(--sf-ink))}
.qs-hint {color:var(--pf-muted,var(--sf-ink-2)); margin:0}
.qs label {display:grid; gap:6px; font-size:var(--sf-font-body, 15px)}
.qs input, .qs select, .qs textarea {width:100%; max-width:100%; box-sizing:border-box; font-size:var(--sf-font-body, 15px); color:var(--pf-ink,var(--sf-ink)); border:1px solid var(--sf-border,var(--pf-line)); border-radius:8px; padding:6px 10px}
.qs textarea {resize:vertical}
.qs-row > label {flex:1 1 240px}
.qs button {font-size:var(--sf-font-body, 15px)}
`;

export interface QuickSessionDialogProps {
  open: boolean;
  onClose: () => void;
  project?: N1ProjectDetail;
  projects?: N1ProjectSummary[];
  bots: N1BotOption[];
  onProjectCreated?: (projectId: string) => void | Promise<void>;
  /** R-15：新建成功后回传真实会话标识（可选参数，旧的无参回调仍向后兼容）。 */
  onSessionCreated?: (created?: { sessionUid?: string; hostSessionId?: string }) => void | Promise<void>;
  onOpenSession?: (hostSessionId: string) => void;
  /** S13/S03: preselect this partner when opened from a navigation target (validated against bots). */
  initialBotId?: string;
  /** 基本模式：带入的初始会话名称；用户确认前不创建。 */
  initialTitle?: string;
  /** 只在当前 project 下新建并绑定会话；隐藏「新建项目并建会话」切换。 */
  lockToProject?: boolean;
  /** 内嵌表单拉取伙伴列表失败时的错误提示与重试入口（可选）。 */
  botsError?: string;
  botsLoading?: boolean;
  onRetryBots?: () => void;
  client?: W3QuickSessionClient;
}

type Result =
  | { kind: 'session'; session: W3SessionInfo }
  | { kind: 'project'; result: W3QuickProjectResult };

/** Sentinel option value for the model select while a previously chosen model has become invalid. */
const STALE_MODEL_OPTION = '__sf_stale_model__';

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return fallback;
}

export function QuickSessionDialog(props: QuickSessionDialogProps) {
  const { open, onClose, project, bots, onOpenSession } = props;
  const client = useMemo<W3QuickSessionClient>(() => props.client ?? createW3ProjectClient(), [props.client]);
  const titleInputId = `qs-session-name-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const [mode, setMode] = useState<'existing' | 'new'>(project ? 'existing' : 'new');
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [title, setTitle] = useState(() => props.initialTitle?.trim() ?? '');
  const [botId, setBotId] = useState(() => props.initialBotId && bots.some(b => b.botId === props.initialBotId) ? props.initialBotId : '');
  const [role, setRole] = useState<'pm' | 'leader' | 'worker'>('worker');
  const [streamId, setStreamId] = useState('');
  const [cwd, setCwd] = useState('');
  const [prompt, setPrompt] = useState('');
  const [model, setModel] = useState('');
  const [models, setModels] = useState<string[]>([]);
  const [modelState, setModelState] = useState<'loading' | 'ready' | 'unavailable'>('unavailable');
  /** The model that was selected before a catalog refresh removed it; blocks submit until resolved. */
  const [modelStale, setModelStale] = useState<string | null>(null);
  const [note, setNote] = useState('');
  /** Set when the user tries to close while a first-task prompt is still unsent. */
  const [draftCloseWarn, setDraftCloseWarn] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [syncNote, setSyncNote] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [opened, setOpened] = useState('');
  const [copied, setCopied] = useState('');
  const [copiedDraft, setCopiedDraft] = useState('');
  const wasOpenRef = useRef(false);
  const prefilledRef = useRef<string>('');
  const aliveRef = useRef(true);
  const flowSeqRef = useRef(0);
  const modelRef = useRef('');

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      flowSeqRef.current++;
    };
  }, []);

  const activeMode: 'existing' | 'new' = props.lockToProject && project ? 'existing' : mode;

  // `initialBotId` is scoped to THIS open window only: closing resets drafts, results and guards.
  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      prefilledRef.current = '';
      flowSeqRef.current++;
      setMode(project ? 'existing' : 'new');
      setName('');
      setGoal('');
      setTitle(props.initialTitle?.trim() ?? '');
      setBotId('');
      setRole('worker');
      setStreamId('');
      setCwd('');
      setPrompt('');
      modelRef.current = '';
      setModel('');
      setModels([]);
      setModelState('unavailable');
      setModelStale(null);
      setNote('');
      setDraftCloseWarn(false);
      setBusy(false);
      setError('');
      setSyncNote('');
      setResult(null);
      setOpened('');
      setCopied('');
      setCopiedDraft('');
      return;
    }
    const wanted = props.initialBotId && bots.some(b => b.botId === props.initialBotId) ? props.initialBotId : '';
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      prefilledRef.current = wanted;
      setBotId(wanted);
      if (props.initialTitle?.trim()) setTitle(props.initialTitle.trim());
      return;
    }
    if (wanted && (botId === '' || botId === prefilledRef.current)) {
      prefilledRef.current = wanted;
      setBotId(wanted);
    }
  }, [open, props.initialBotId, props.initialTitle, bots]);

  // Read-only catalog lookup. Only real, available host models are offered; if the catalog cannot
  // be read we keep the default option and say so instead of inventing capabilities.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    const load = client.listExecutorCatalog;
    if (typeof load !== 'function') {
      setModels([]);
      setModelState('unavailable');
      return;
    }
    setModelState('loading');
    Promise.resolve().then(() => load.call(client)).then(groups => {
      if (!alive) return;
      const names = (Array.isArray(groups) ? groups : [])
        .flatMap(group => group.executors ?? [])
        .filter(executor => executor.kind === 'dsh' && executor.available === true)
        .flatMap(executor => executor.models ?? [])
        .filter(name => typeof name === 'string' && name.trim().length > 0 && name !== '默认模型');
      const unique = Array.from(new Set(names.map(name => name.trim())));
      setModels(unique);
      setModelState(unique.length ? 'ready' : 'unavailable');
    }).catch(() => {
      if (!alive) return;
      setModels([]);
      setModelState('unavailable');
    });
    return () => { alive = false; };
  }, [open, client]);

  // A catalog refresh that drops the chosen model clears it and waits for a fresh explicit decision.
  useEffect(() => {
    if (!open || modelState === 'loading') return;
    const current = modelRef.current;
    if (current === '' || models.includes(current)) return;
    modelRef.current = '';
    setModel('');
    setModelStale(current);
  }, [open, modelState, models]);

  if (!open) return null;
  modelRef.current = model;

  const streams = (project?.streams ?? []).filter(s => s.status === 'active');
  const needsStream = role === 'leader' && activeMode === 'existing';
  const chosenModel = models.includes(model) ? model : '';
  const staleModel = modelStale ?? (model !== '' && !models.includes(model) ? model : null);
  const canSubmit = staleModel === null && (activeMode === 'existing'
    ? !!project && !!title.trim() && (!needsStream || !!streamId)
    : !!name.trim() && !!title.trim() && role !== 'leader');
  const hasResult = result !== null;
  const sessionOf = result ? (result.kind === 'session' ? result.session : result.result.session) : null;
  const projectOf = result?.kind === 'project' ? result.result.project : null;
  const sessionError = result?.kind === 'project' ? result.result.sessionError : null;
  const firstTaskDraftUnsent = prompt.trim() !== '' && (!hasResult
    || sessionOf?.initialPrompt === 'failed'
    || sessionOf?.initialPrompt === 'unconfirmed');

  const reset = () => {
    setResult(null);
    setError('');
    setSyncNote('');
    setOpened('');
    setCopied('');
    setCopiedDraft('');
    setDraftCloseWarn(false);
  };

  /** Close only after an explicit reminder when the first-task prompt is still unsent. */
  const confirmClose = () => {
    if (busy) return;
    if (firstTaskDraftUnsent && !draftCloseWarn) {
      setDraftCloseWarn(true);
      return;
    }
    onClose();
  };

  const handleTitleChange = (text: string): void => {
    setTitle(text);
    setError('');
    setSyncNote('');
    setDraftCloseWarn(false);
  };

  async function submit() {
    if (!canSubmit || busy || hasResult || staleModel !== null) return;
    setBusy(true);
    setError('');
    setSyncNote('');
    setResult(null);
    setDraftCloseWarn(false);
    const runId = ++flowSeqRef.current;
    const isCurrent = () => aliveRef.current && runId === flowSeqRef.current;
    try {
      const shared = {
        title: title.trim(),
        ...(botId ? { botId } : {}),
        role,
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      };
      const initialPrompt = prompt.trim() || null;
      if (activeMode === 'existing' && project) {
        const r = await client.quickCreateSession(project.id, {
          ...shared,
          streamId: role === 'pm' ? null : (streamId || null),
          cwd: cwd.trim() || null,
          initialPrompt,
        });
        if (!isCurrent()) return;
        setResult({ kind: 'session', session: r.session });
        try {
          await props.onSessionCreated?.({ sessionUid: r.session.sessionUid, hostSessionId: r.session.hostSessionId });
        } catch {
          if (isCurrent()) setSyncNote('会话已创建，但列表刷新失败。请关闭后重开项目核对，勿重复创建。');
        }
        if (!isCurrent()) return;
      } else {
        const r = await client.quickCreateProjectWithSession({
          ...shared,
          name: name.trim(),
          goal: goal.trim() || undefined,
          streamId: null,
          cwd: cwd.trim() || null,
          initialPrompt,
        });
        if (!isCurrent()) return;
        setResult({ kind: 'project', result: r });
        try {
          await props.onProjectCreated?.(r.project.id);
        } catch {
          if (isCurrent()) setSyncNote('项目已创建，但项目列表刷新失败。请刷新后核对，勿重复提交。');
        }
        if (!isCurrent()) return;
        if (r.session) {
          try {
            await props.onSessionCreated?.({ sessionUid: r.session.sessionUid, hostSessionId: r.session.hostSessionId });
          } catch {
            if (isCurrent()) setSyncNote('会话已创建，但列表刷新失败。请关闭后重开项目核对，勿重复创建。');
          }
          if (!isCurrent()) return;
        }
      }
    } catch (e) {
      // Keep every draft field as-is so the user can correct/retry without retyping.
      if (isCurrent()) setError(errorMessageOf(e, '操作未完成，请稍后重试'));
    } finally {
      if (isCurrent()) setBusy(false);
    }
  }

  function openIt(session: W3SessionInfo) {
    if (onOpenSession) {
      try {
        onOpenSession(session.hostSessionId);
        setOpened('已请求打开会话');
        return;
      } catch { /* fall through to copy */ }
    }
    setOpened('当前页面未提供打开入口，已尝试复制会话编号。');
    try {
      void navigator.clipboard?.writeText(session.hostSessionId);
      setCopied('已复制会话编号');
    } catch { /* ignore */ }
  }

  async function copyDraft() {
    try {
      const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
      if (clipboard && typeof clipboard.writeText === 'function') {
        await clipboard.writeText(prompt);
        setCopiedDraft('草稿已复制到剪贴板（未发送）。');
        return;
      }
    } catch { /* fall through to guidance */ }
    setCopiedDraft('无法访问剪贴板，请手动选中文字复制。');
  }

  return <SfDialog layoutKind="workspace" panelClassName="pf-root pf-pop sf-multiview pf-quick" onRequestClose={() => {
    if (busy) return false;
    if (firstTaskDraftUnsent && !draftCloseWarn) { setDraftCloseWarn(true); return false; }
    return true;
  }} open onClose={onClose} title="一步新建并绑定项目会话" subtitle="在本机新建干净会话，自动归属当前项目"
    width={820} panelStyle={{ maxHeight: 'min(860px, 88vh)' }} dismissOnBackdrop={false}
    footer={<>
      <button type="button" className="sf-btn" disabled={busy} onClick={confirmClose}>{draftCloseWarn ? '仍要关闭（丢弃草稿）' : hasResult ? '完成' : '取消'}</button>
      <button type="button" className="pf-primary sf-btn sf-btn-primary" disabled={busy || !canSubmit || hasResult} onClick={() => { void submit(); }}>{hasResult ? '已创建，请勿重复提交' : busy ? <SfLoading variant="compact" label="正在创建…" /> : activeMode === 'existing' ? '一键建会话' : '新建项目并建会话'}</button>
    </>}>
    <style>{STYLES}</style>
    <div className="pf-sheet"><aside><Plate subject="vessel" /><h2>{bots.find(b => b.botId === botId)?.name ?? '新会话'}</h2><p>{title || '等待命名'}</p></aside>
      <div className="qs">
        <div className="qs-tabs" role="tablist" aria-label="创建方式">
          <button type="button" className="sf-btn" role="tab" aria-selected={activeMode === 'existing'} disabled={busy || !project || hasResult} onClick={() => { setMode('existing'); reset(); }}>在现有项目下新建</button>
          {!props.lockToProject && <button type="button" className="sf-btn" role="tab" aria-selected={activeMode === 'new'} disabled={busy || hasResult} onClick={() => { setMode('new'); reset(); }}>新建项目并建会话</button>}
        </div>
        {activeMode === 'existing' && project && <p className="qs-hint">当前项目：{project.name}</p>}
        {activeMode === 'new' && <div className="qs-field">
          <label>项目名称<SfInput aria-label="项目名称" value={name} disabled={busy} onChange={e => setName(e.target.value)} /></label>
          <label>项目目标（可选）<textarea aria-label="项目目标" rows={3} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label>
        </div>}
        <div className="qs-field">
          <label htmlFor={titleInputId} className="qs-field-label">会话名称</label>
          <SfInput
            id={titleInputId}
            aria-label="会话名称"
            value={title}
            disabled={busy || hasResult}
            onChange={e => handleTitleChange(e.target.value)}
            placeholder="输入新的会话名称"
          />
          <p className="qs-hint">{title.trim().length > 0
            ? `将在本机新建会话：${title.trim()}`
            : '只创建本机新会话；认领已有会话请用会话归属里的添加会话。'}</p>
        </div>
        {props.botsError && <div className="qs-row" role="alert">
          <span className="qs-error">{props.botsError}</span>
          {props.onRetryBots && <button type="button" className="sf-btn" disabled={busy || props.botsLoading === true} onClick={props.onRetryBots}>{props.botsLoading ? <SfLoading variant="compact" label="正在重试…" /> : '重试加载伙伴'}</button>}
        </div>}
        <div className="qs-row">
          <label>伙伴 BOT<select aria-label="伙伴 BOT" value={botId} disabled={busy} onChange={e => setBotId(e.target.value)}>
            <option value="">沿用默认伙伴（可不手选）</option>{bots.map(b => <option key={b.botId} value={b.botId}>{b.name}</option>)}
          </select></label>
          <label>项目岗位<select aria-label="项目岗位" value={role} disabled={busy} onChange={e => {
            const next = e.target.value as 'pm' | 'leader' | 'worker';
            setRole(next);
            if (next !== 'leader') setStreamId('');
          }}>
            <option value="worker">执行成员</option><option value="leader">负责人</option><option value="pm">项目经理</option>
          </select></label>
        </div>
        {activeMode === 'existing' && role === 'leader' && <label>负责分组（必选）<select aria-label="负责分组" value={streamId} disabled={busy} onChange={e => setStreamId(e.target.value)}>
          <option value="">请选择负责分组</option>{streams.map(s => <option key={s.streamId} value={s.streamId}>{s.name}</option>)}
        </select></label>}
        {activeMode === 'existing' && role === 'leader' && !streams.length && <p className="qs-hint">该项目还没有活跃分组，暂不能指派负责人。</p>}
        {activeMode === 'new' && role === 'leader' && <p className="qs-hint">新项目还没有分组，建好后可在项目会话里改岗位。</p>}
        <div className="qs-row">
          <label>模型预设（可选）<select aria-label="模型预设" value={staleModel !== null ? STALE_MODEL_OPTION : chosenModel} disabled={busy || (!models.length && staleModel === null)} onChange={e => {
            const next = e.target.value;
            if (next === STALE_MODEL_OPTION) return;
            modelRef.current = next;
            setModel(next);
            setModelStale(null);
          }}>
            {staleModel !== null
              ? <option value={STALE_MODEL_OPTION} disabled>请重新选择模型（原选择已失效）</option>
              : <option value="">跟随默认模型</option>}
            {staleModel !== null && <option value="">明确选择：跟随默认模型</option>}
            {models.map(item => <option key={item} value={item}>{item}</option>)}
          </select></label>
          <label>工作区（可选）<SfInput aria-label="工作区" value={cwd} disabled={busy} onChange={e => setCwd(e.target.value)} placeholder="留空跟随项目默认工作区" /></label>
        </div>
        {staleModel !== null
          ? <p className="qs-warn" role="alert">模型「{staleModel}」已失效，请重新选择可用模型或跟随默认。</p>
          : modelState === 'unavailable' && <p className="qs-hint" role="status">暂时读不到可用模型，将沿用默认模型。</p>}
        {modelState === 'loading' && <p className="qs-hint" role="status">正在读取可用模型…</p>}
        <p className="qs-hint">模型只用于本会话，不改全局默认；工作区留空用项目默认。</p>
        <div className="qs-field">
          <label>给智能体的备注（可选）<textarea aria-label="给智能体的备注" rows={2} value={note} disabled={busy} onChange={e => setNote(e.target.value)} placeholder="仅本会话可见，存为共享便签。" /></label>
        </div>
        <div className="qs-field">
          <label>交给它的第一件事（可选）<textarea aria-label="初始任务" rows={2} value={prompt} disabled={busy} onChange={e => { setPrompt(e.target.value); setDraftCloseWarn(false); }} placeholder="随创建一并递交给本机会话。" /></label>
        </div>
        {draftCloseWarn && <div className="qs-warn" role="alert">
          <p>首任务草稿尚未发出：再次点击「仍要关闭」将丢弃草稿。</p>
          <div className="qs-row">
            <button type="button" className="sf-btn" onClick={() => { void copyDraft(); }}>复制首任务草稿</button>
            {copiedDraft && <span role="status">{copiedDraft}</span>}
          </div>
        </div>}
        {error && <div role="alert" className="qs-warn">
          <p className="qs-error">{error}</p>
          <p className="qs-hint">输入内容已保留。若网络中断结果不明，先刷新会话列表核对。</p>
        </div>}
        {result && <div className="qs-ok" role="status" aria-label="会话创建结果">
          {projectOf && <p>项目已创建：{projectOf.name}</p>}
          {syncNote && <p role="alert" className="qs-error">{syncNote}</p>}
          {sessionOf ? <>
            <p>会话已创建：<strong>{sessionOf.title}</strong></p>
            <p className="qs-status">会话编号：<code>{sessionOf.hostSessionId}</code></p>
            <p className="qs-status">岗位：{sessionOf.role === 'pm' ? '项目经理' : sessionOf.role === 'leader' ? '负责人' : '执行成员'}</p>
            {sessionOf.model && <p className="qs-status">本会话模型：{sessionOf.model}</p>}
            {sessionOf.noteSaved === true && <p className="qs-status">备注已存为本会话共享便签，未拼入首任务。</p>}
            {sessionOf.initialPrompt === 'queued' && <p className="qs-status">初始任务已加入队列，尚未确认执行完成。</p>}
            {sessionOf.initialPrompt === 'delivered' && <p className="qs-status">初始任务已递交本会话。</p>}
            {sessionOf.initialPrompt === 'failed' && <p className="qs-error" role="alert">初始任务发送失败，请到会话中手动发送。</p>}
            {sessionOf.initialPrompt === 'unconfirmed' && <p className="qs-warn" role="status">初始任务投递未确认，请到会话中核对。</p>}
            {!!sessionOf.warnings?.length && <div className="qs-warn" role="alert">
              {sessionOf.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
              <p>会话已创建，请勿重复提交创建。</p>
            </div>}
            {firstTaskDraftUnsent && <div className="qs-warn" role="note">
              <p>以下首任务草稿未确认发出，可复制后到会话里发送。</p>
              <textarea aria-label="首任务草稿（未发送）" rows={2} readOnly value={prompt} />
              <div className="qs-row">
                <button type="button" className="sf-btn" onClick={() => { void copyDraft(); }}>复制草稿</button>
                {copiedDraft && <span role="status">{copiedDraft}</span>}
              </div>
            </div>}
            <div className="qs-row">
              <button type="button" className="sf-btn" onClick={() => openIt(sessionOf)}>立即打开会话</button>
              {opened && <span role="status">{opened}</span>}
              {copied && <span role="status">{copied}</span>}
            </div>
          </> : sessionError ? <>
            <p role="alert" className="qs-error">项目已建好，但会话未建成：{sessionError.message}（{sessionError.code}）</p>
            <p className="qs-hint">项目已创建，请勿重复提交；请到项目会话里补建会话。</p>
          </> : null}
        </div>}
      </div>
    </div>
  </SfDialog>;
}
