import { Plate } from "../../atelier/Print.tsx";
/**
 * W3 项目跟进深化 · 一步新建并绑定干净项目会话（基本模式）。
 * 两条路：① 现有项目下新建干净会话并绑定；② 填项目名一步「新建项目 + 自动建归属该项目的根会话」。
 * 走正式 HTTP → SteeringDispatcher.provisionProjectRole / engine.createProject，不在前端造任何记录。
 * 基本模式：伙伴可沿用默认、备注存会话共享便签、模型只写本会话执行配置（不改全局）。
 *
 * 会话名称使用可搜索下拉（SidebarSessionCombobox）：可输入新名字新建，也可显式点选已有侧栏会话
 * 直接认领进当前项目（不重复新建）。创建前可显式选择「创建后接续」的外部目标应用（默认仍为本机本体）：
 *  - 已选外部目标时，首任务绝不进入本机创建请求；原文保留为未发送草稿并在同窗继续展示；
 *  - 会话创建成功后同一次确定内先 GET 目录与当前绑定，只有评估全部通过（scope 已核验、协作模式就绪、
 *    推荐档位已验证可用、无需账号确认）才自动 bindLink 一次；否则进入就地 SessionLinkForm 由用户显式完成；
 *  - 探测/绑定失败可当场继续配置；创建成功后禁再次创建；关闭重开清理旧流程与迟到响应；
 *  - 模型预设刷新失效时清除并阻断提交，必须重新选择（或显式选择跟随默认）后才可提交；
 *  - 有未发送的首任务草稿时，关闭只先给明确提醒，再次确认后才丢弃。
 */
import { useEffect, useMemo, useRef, useState, useId } from 'react';
import type { N1BotOption, N1CandidateSession, N1ProjectDetail, N1ProjectSummary } from '../../../shared/stage-n1-contracts.ts';
import { SfDialog } from '../../components/ui/SfDialog.tsx';
import { SfLoading } from '../../components/SfLoading.tsx';
import { createW3ProjectClient, type W3QuickProjectResult, type W3QuickSessionClient, type W3SessionInfo } from './w3-client.ts';
import { SidebarSessionCombobox } from '../../agent-link/SidebarSessionCombobox.tsx';
import type { SidebarSessionOption } from '../../agent-link/SidebarSessionCombobox.tsx';
import { SessionLinkForm } from '../../agent-link/SessionLinkForm.tsx';
import {
  LINK_LOCAL_DEVICE,
  LINK_QUICK_TARGET_OPTIONS,
  bindLink,
  getLinkBinding,
  getLinkCatalog,
  linkEntryForApp,
  linkQuickTargetLabel,
  linkRecommended,
  type LinkApp,
} from '../../agent-link/api.ts';
import {
  buildLinkBindInput,
  evaluateSessionLinkDraft,
  type LinkDraftContext,
  type SessionLinkDraft,
} from '../../agent-link/session-link-submit.ts';

const STYLES = `.qs {display:flex; flex-direction:column; gap:12px; font-size:15px; color:var(--pf-ink,var(--sf-ink))}
.qs * {font-size:15px}
.qs-tabs {display:flex; gap:8px}
.qs-row {display:flex; gap:8px; align-items:center; flex-wrap:wrap}
.qs-error {color:var(--pf-error,var(--sf-danger))}
.qs-ok {border:1px solid var(--sf-ok-border,var(--sf-border)); background:var(--sf-ok-soft,var(--sf-surface-subtle)); border-radius:8px; padding:12px; display:grid; gap:8px}
.qs-warn {border:1px solid var(--pf-line,var(--sf-border)); background:var(--pf-soft,var(--sf-surface-subtle)); border-radius:8px; padding:10px 12px; display:grid; gap:6px; color:var(--pf-ink,var(--sf-ink))}
.qs-warn p {margin:0}
.qs-warn textarea {width:100%; min-width:0; resize:vertical}
.qs-status {color:var(--pf-ink,var(--sf-ink))}
.qs-field {display:grid; gap:4px}
.qs-field-label {font-size:15px; color:var(--pf-ink,var(--sf-ink))}
.qs-hint {color:var(--pf-muted,var(--sf-ink-2))}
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
  /** 基本模式：从「查不到就用输入名称新建」带入的初始会话名称；用户确认前不创建。 */
  initialTitle?: string;
  /** 只在当前 project 下新建并绑定会话；隐藏「新建项目并建会话」切换，避免内嵌表单刷新不到别项目的会话。 */
  lockToProject?: boolean;
  /** 内嵌表单拉取伙伴列表失败时的错误提示与重试入口（可选）。 */
  botsError?: string;
  botsLoading?: boolean;
  onRetryBots?: () => void;
  client?: W3QuickSessionClient;
}

type Result =
  | { kind: 'session'; session: W3SessionInfo; claimed?: boolean }
  | { kind: 'project'; result: W3QuickProjectResult; claimed?: boolean };

/** Sentinel option value for the model select while a previously chosen model has become invalid. */
const STALE_MODEL_OPTION = '__sf_stale_model__';

function errorMessageOf(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) return error.message.trim();
  return fallback;
}

function isExternalTarget(value: string): value is LinkApp {
  return LINK_QUICK_TARGET_OPTIONS.some((option) => option.app === value);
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
  /** '' keeps the default local/self flow; any other value seeds the post-create continuation panel. */
  const [targetApp, setTargetApp] = useState<'' | LinkApp>('');
  /** 外部接续时由用户选择的协作模式；选外部 Agent 即要外部接续，因此不提供 self。 */
  const [linkModeChoice, setLinkModeChoice] = useState<'command' | 'direct'>('command');
  /** 侧栏已有会话候选：只有显式从下拉点选某项才走「认领已有会话」路径。 */
  const [candidates, setCandidates] = useState<N1CandidateSession[]>([]);
  const [pickedCandidate, setPickedCandidate] = useState<{ hostSessionId: string; title: string } | null>(null);
  /** 一次确定自动完成接续绑定的结果（成功代次 / 未自动完成的诚实提示）。 */
  const [autoBindDone, setAutoBindDone] = useState<{ generation: number } | null>(null);
  const [autoBindNotice, setAutoBindNotice] = useState<string | null>(null);
  const [step, setStep] = useState<'create' | 'continue'>('create');
  /** Set when the user tries to close while an external-target first-task draft is still unsent. */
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

  // 候选侧栏会话（只读；client 未提供 listCandidateSessions 时绝不调用、绝不报错）。
  useEffect(() => {
    if (!open) return;
    if (activeMode !== 'existing' || !project) { setCandidates([]); return; }
    const load = client.listCandidateSessions;
    if (typeof load !== 'function') { setCandidates([]); return; }
    let alive = true;
    Promise.resolve().then(() => load.call(client, project.id)).then((rows) => {
      if (!alive) return;
      setCandidates((Array.isArray(rows) ? rows : []).filter((row): row is N1CandidateSession =>
        !!row && typeof row.hostSessionId === 'string' && typeof row.title === 'string'));
    }).catch(() => { if (alive) setCandidates([]); });
    return () => { alive = false; };
  }, [open, activeMode, project?.id, client]);

  // `initialBotId` is scoped to THIS open window only: re-opening after close resets selection,
  // and late-arriving bot catalog only fills an untouched/empty prefill (never overwrites user choice).
  // Closing also resets the continuation hand-off, created result, drafts and in-flight guard,
  // so re-opening always starts from the historical local default and never replays old requests.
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
      setTargetApp('');
      setLinkModeChoice('command');
      setCandidates([]);
      setPickedCandidate(null);
      setAutoBindDone(null);
      setAutoBindNotice(null);
      setStep('create');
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

  // A catalog refresh that drops the chosen model clears it and waits for a fresh explicit
  // decision. We never silently fall back to the default model on the user's behalf.
  useEffect(() => {
    if (!open || modelState === 'loading') return;
    // Read the ref rather than the effect's closure: an explicit selection made while this effect
    // was pending must always win and never be re-marked stale by the earlier render's effect.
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
  const hasUnsentDraft = targetApp !== '' && prompt.trim() !== '';

  const reset = () => { setResult(null); setError(''); setSyncNote(''); setOpened(''); setCopied(''); setCopiedDraft(''); setDraftCloseWarn(false); setPickedCandidate(null); setAutoBindDone(null); setAutoBindNotice(null); };

  /** Close only after an explicit reminder when the external-target first task is still unsent. */
  const confirmClose = () => {
    if (busy) return;
    if (hasUnsentDraft && !draftCloseWarn) {
      setDraftCloseWarn(true);
      return;
    }
    onClose();
  };

  const sessionNameOptions: readonly SidebarSessionOption[] = activeMode === 'existing' && project
    ? candidates.map((candidate) => ({
      value: candidate.hostSessionId,
      label: candidate.title,
      ...(candidate.cwd ? { hint: candidate.cwd } : {}),
      hostSessionId: candidate.hostSessionId,
    }))
    : [];

  const exactCandidateTitle = title.trim().length > 0 && activeMode === 'existing'
    ? candidates.some((candidate) => candidate.title.trim() === title.trim())
    : false;

  const handleTitleChange = (text: string): void => {
    setTitle(text);
    setPickedCandidate(null);
    setError('');
    setSyncNote('');
    setDraftCloseWarn(false);
  };

  const handleTitleSelect = (option: SidebarSessionOption | null): void => {
    if (option && typeof option.hostSessionId === 'string' && option.hostSessionId.length > 0) {
      setTitle(option.label);
      setPickedCandidate({ hostSessionId: option.hostSessionId, title: option.label });
      setError('');
      setSyncNote('');
      setDraftCloseWarn(false);
      return;
    }
    setPickedCandidate(null);
  };

  async function submit() {
    if (!canSubmit || busy || hasResult || staleModel !== null) return;
    setBusy(true); setError(''); setSyncNote(''); setResult(null); setDraftCloseWarn(false); setAutoBindDone(null); setAutoBindNotice(null);
    const runId = ++flowSeqRef.current;
    const isCurrent = () => aliveRef.current && runId === flowSeqRef.current;
    try {
      const titleValue = title.trim();
      const externalTarget = targetApp !== '';
      const shared = {
        title: titleValue,
        ...(botId ? { botId } : {}),
        role,
        ...(chosenModel ? { model: chosenModel } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      };
      // With an external target chosen, the first task must never reach the local session.
      // The original text stays in `prompt` as an unsent draft and is shown again in the continuation view.
      const localPrompt = externalTarget ? null : (prompt.trim() || null);
      let createdSession: W3SessionInfo | null = null;
      let claimedSession = false;

      if (activeMode === 'existing' && project && pickedCandidate) {
        // 认领已有侧栏会话：显式点选下拉项才会进入这里，绝不重复新建。
        const bindProjectSessions = client.bindProjectSessions;
        if (typeof bindProjectSessions !== 'function') {
          throw new Error('当前环境不支持认领已有会话，请新建或到项目会话页绑定');
        }
        const boundList = await bindProjectSessions.call(client, project.id, {
          hostSessionIds: [pickedCandidate.hostSessionId],
          ...(botId ? { botId } : {}),
          role,
          streamId: role === 'pm' ? null : (streamId || null),
          ...(chosenModel ? { executorModel: chosenModel } : {}),
        });
        if (!isCurrent()) return;
        const rows = Array.isArray(boundList) ? boundList : [];
        // 严格按 hostSessionId 精确匹配：绝不回退到 rows[0]（可能是项目里无关的已有成员会话）。
        const matched = rows.find((row) => row && row.hostSessionId === pickedCandidate.hostSessionId);
        if (!matched || typeof matched.sessionUid !== 'string' || matched.sessionUid.trim().length === 0) {
          throw new Error('已提交认领但未在返回列表匹配到该宿主会话，请刷新会话列表核对，不要重复提交');
        }
        const warnings: string[] = [];
        let noteSaved: boolean | undefined = note.trim() ? undefined : true;
        if (note.trim()) {
          const addNote = client.addSessionNote;
          if (typeof addNote === 'function') {
            try {
              await addNote.call(client, {
                sessionUid: matched.sessionUid,
                title: '给智能体的备注',
                body: note.trim(),
                shareWithBot: true,
                syncToLibrary: false,
              });
              if (!isCurrent()) return;
              noteSaved = true;
            } catch {
              if (!isCurrent()) return;
              noteSaved = false;
              warnings.push('会话已认领，但给智能体的备注未保存。请到该会话的便签中补记，不要重复认领。');
            }
          } else {
            noteSaved = false;
            warnings.push('会话已认领，但当前环境不支持保存备注。请到该会话的便签中补记，不要重复认领。');
          }
        }
        const info: W3SessionInfo = {
          sessionUid: matched.sessionUid,
          hostSessionId: matched.hostSessionId ?? pickedCandidate.hostSessionId,
          title: matched.name || pickedCandidate.title,
          role: matched.roleKey ?? role,
          streamId: matched.streamId ?? null,
          membershipId: matched.membershipId ?? '',
          presetId: null,
          ...(matched.executorModel ? { model: matched.executorModel } : {}),
          noteSaved,
          ...(warnings.length ? { warnings } : {}),
        };
        createdSession = info;
        claimedSession = true;
        setResult({ kind: 'session', session: info, claimed: true });
        try {
          await props.onSessionCreated?.({ sessionUid: info.sessionUid, hostSessionId: info.hostSessionId });
        } catch {
          if (isCurrent()) setSyncNote('会话已接续认领，但页面会话列表刷新失败；请关闭后重新打开项目会话核对，不要重复提交。');
        }
        if (!isCurrent()) return;
      } else if (activeMode === 'existing' && project) {
        const r = await client.quickCreateSession(project.id, {
          ...shared,
          streamId: role === 'pm' ? null : (streamId || null),
          cwd: cwd.trim() || null,
          initialPrompt: localPrompt,
        });
        if (!isCurrent()) return;
        createdSession = r.session;
        setResult({ kind: 'session', session: r.session });
        try {
          await props.onSessionCreated?.({ sessionUid: r.session.sessionUid, hostSessionId: r.session.hostSessionId });
        } catch {
          if (isCurrent()) setSyncNote('会话已创建，但页面会话列表刷新失败；请关闭后重新打开项目会话核对，不要重复创建会话。');
        }
        if (!isCurrent()) return;
      } else {
        const r = await client.quickCreateProjectWithSession({
          ...shared,
          name: name.trim(),
          goal: goal.trim() || undefined,
          streamId: null,
          cwd: cwd.trim() || null,
          initialPrompt: localPrompt,
        });
        if (!isCurrent()) return;
        createdSession = r.session;
        setResult({ kind: 'project', result: r });
        try { await props.onProjectCreated?.(r.project.id); }
        catch { if (isCurrent()) setSyncNote('项目已创建，但页面项目列表刷新失败；请刷新后到该项目继续，不要重复提交创建。'); }
        if (r.session) {
          try { await props.onSessionCreated?.({ sessionUid: r.session.sessionUid, hostSessionId: r.session.hostSessionId }); }
          catch { if (isCurrent()) setSyncNote('会话已创建，但页面会话列表刷新失败；请关闭后重新打开项目会话核对，不要重复创建会话。'); }
          if (!isCurrent()) return;
        }
      }

      // 外部目标：同一次确定内先乐观进入就地接续视图（面板自行 GET 绑定/目录），再尝试「零额外交互即可安全完成」的自动绑定。
      if (externalTarget && createdSession) {
        setStep('continue');
        const createdUid = createdSession.sessionUid;
        const titleForDraft = createdSession.title || titleValue;
        if (!isExternalTarget(targetApp)) return;
        let catalogRes: Awaited<ReturnType<typeof getLinkCatalog>> | null = null;
        let bindingRes: Awaited<ReturnType<typeof getLinkBinding>> | null = null;
        try {
          [catalogRes, bindingRes] = await Promise.all([
            getLinkCatalog({ deviceId: LINK_LOCAL_DEVICE, sessionUid: createdUid }),
            getLinkBinding(createdUid),
          ]);
        } catch {
          catalogRes = null;
          bindingRes = null;
        }
        if (!isCurrent()) return;
        if (!catalogRes || !bindingRes || !catalogRes.ok || !bindingRes.ok || !catalogRes.data || !Array.isArray(catalogRes.data.entries)) {
          return;
        }
        const entry = linkEntryForApp(catalogRes.data.entries, targetApp);
        const recommendation = entry ? linkRecommended(entry) : null;
        const bindingData = bindingRes.data.binding ?? null;
        const ctx: LinkDraftContext = {
          catalog: catalogRes.data,
          catalogLoaded: true,
          binding: bindingData,
          bindingLoaded: true,
          bindingError: false,
          bindingLoading: false,
        };
        const draft: SessionLinkDraft = {
          deviceId: LINK_LOCAL_DEVICE,
          app: targetApp,
          linkMode: linkModeChoice,
          tier: recommendation?.tier ?? '',
          model: '',
          targetMode: 'new',
          nativeId: null,
          targetTitle: titleForDraft,
          keepContext: true,
          // 账号确认只能由用户本人在目标应用核对后勾选；一次确定绝不替用户确认未核账号。
          accountConfirmed: false,
        };
        const ev = evaluateSessionLinkDraft(draft, ctx);
        if (!ev.ok) return;
        if (ev.isNoop && ev.unchangedBinding && bindingData) {
          setAutoBindDone({ generation: bindingData.generation });
          setAutoBindNotice(`${claimedSession ? '已完成会话接续绑定' : '已创建会话并完成接续绑定'}（第 ${bindingData.generation} 代），未发送测试消息。`);
          setStep('create');
          return;
        }
        try {
          const bindRes = await bindLink(buildLinkBindInput(createdUid, draft, ctx, ev));
          if (!isCurrent()) return;
          if (bindRes.ok) {
            setAutoBindDone({ generation: bindRes.data.binding.generation });
            setAutoBindNotice(`${claimedSession ? '已完成会话接续绑定' : '已创建会话并完成接续绑定'}（第 ${bindRes.data.binding.generation} 代），未发送测试消息。`);
            setStep('create');
          } else {
            setAutoBindNotice(`自动完成接续绑定未成功：${bindRes.message}。请在下方确认后重试。`);
          }
        } catch (bindError) {
          if (!isCurrent()) return;
          setAutoBindNotice(`自动完成接续绑定未成功：${errorMessageOf(bindError, '操作未完成')}。请在下方确认后重试。`);
        }
      }
    } catch (e) {
      // Keep every draft field as-is so the user can correct/retry without retyping.
      if (isCurrent()) setError(errorMessageOf(e, '操作未完成，请稍后重试'));
    }
    finally { if (isCurrent()) setBusy(false); }
  }

  function openIt(session: W3SessionInfo) {
    if (onOpenSession) { try { onOpenSession(session.hostSessionId); setOpened('已请求打开会话'); return; } catch { /* fall through to copy */ } }
    setOpened('当前页面没有传入打开会话的入口，请复制会话 ID 后在左侧会话列表打开。');
    try { void navigator.clipboard?.writeText(session.hostSessionId); setCopied('已复制会话 ID'); } catch { /* ignore */ }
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
    setCopiedDraft('当前环境无法访问剪贴板，请手动选中草稿文字复制。');
  }

  const sessionOf = result ? (result.kind === 'session' ? result.session : result.result.session) : null;
  const claimedResult = result ? (result.kind === 'session' ? result.claimed === true : result.claimed === true) : false;
  const projectOf = result?.kind === 'project' ? result.result.project : null;
  const sessionError = result?.kind === 'project' ? result.result.sessionError : null;
  const continuing = step === 'continue' && sessionOf !== null;
  const externalLabel = targetApp ? linkQuickTargetLabel(targetApp) : '';

  return <SfDialog layoutKind="workspace" panelClassName="pf-root pf-pop sf-multiview pf-quick" onRequestClose={() => { if (busy) return false; if (hasUnsentDraft && !draftCloseWarn) { setDraftCloseWarn(true); return false; } return true; }} open onClose={onClose} title="一步新建并绑定项目会话" subtitle="新建干净根会话，自动归属项目"
    width={820} panelStyle={{ maxHeight: 'min(860px, 88vh)' }} dismissOnBackdrop={false}
    footer={<>
      <button type="button" className="sf-btn" disabled={busy} onClick={confirmClose}>{draftCloseWarn ? '仍要关闭（丢弃草稿）' : hasResult ? '完成' : '取消'}</button>
      <button type="button" className="pf-primary sf-btn sf-btn-primary" disabled={busy || !canSubmit || hasResult} onClick={submit}>{hasResult ? '已创建，请勿重复提交' : busy ? <SfLoading variant="compact" label="正在创建…" /> : activeMode === 'existing' ? '一键建会话' : '新建项目并建会话'}</button>
    </>}>
    <style>{STYLES}</style>
    <div className="pf-sheet"><aside><Plate subject="vessel"/><h2>{bots.find(b=>b.botId===botId)?.name??"新会话"}</h2><p>{title||"等待命名"}</p></aside>
    <div className="qs">
      {!continuing && <>
      <div className="qs-tabs" role="tablist" aria-label="创建方式">
        <button type="button" className="sf-btn sf-btn-sm" role="tab" aria-selected={activeMode === 'existing'} disabled={busy || !project} onClick={() => { setMode('existing'); reset(); }}>在现有项目下新建</button>
        {!props.lockToProject && <button type="button" className="sf-btn sf-btn-sm" role="tab" aria-selected={activeMode === 'new'} disabled={busy} onClick={() => { setMode('new'); reset(); }}>新建项目并建会话</button>}
      </div>
      {activeMode === 'existing' && project && <p className="qs-hint">项目：{project.name}</p>}
      {activeMode === 'new' && <div className="qs-field"><label>项目名称<input aria-label="项目名称" value={name} disabled={busy} onChange={e => setName(e.target.value)} /></label>
        <label>项目目标（可选）<textarea aria-label="项目目标" rows={4} value={goal} disabled={busy} onChange={e => setGoal(e.target.value)} /></label></div>}
      <div className="qs-field">
        <span className="qs-field-label">会话名称</span>
        <SidebarSessionCombobox
          id={titleInputId}
          ariaLabel="会话名称"
          value={title}
          options={sessionNameOptions}
          disabled={busy}
          onChange={handleTitleChange}
          onSelect={handleTitleSelect}
          placeholder="输入会话名称，或从下拉选择已有侧栏会话"
        />
        <p className="qs-hint">{pickedCandidate
          ? '已选中侧栏已有会话，点确定将直接接续并认领进当前项目（不重复新建）'
          : title.trim().length > 0
            ? (exactCandidateTitle
              ? '已有同名侧栏会话，可从下拉点选它直接接续认领（不重复新建）'
              : `将新建名为「${title.trim()}」的会话`)
            : '可输入新的会话名称，或从下拉选择已有侧栏会话直接认领（不重复新建）'}</p>
      </div>
      {props.botsError && <div className="qs-row" role="alert">
        <span className="qs-error" style={{ fontSize: 15 }}>{props.botsError}</span>
        {props.onRetryBots && <button type="button" className="sf-btn sf-btn-sm" disabled={busy || props.botsLoading === true} onClick={props.onRetryBots}>{props.botsLoading ? <SfLoading variant="compact" label="正在重试…" /> : '重试加载伙伴'}</button>}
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
      {activeMode === 'existing' && role === 'leader' && !streams.length && <p className="qs-hint">该项目还没有活跃的负责分组，不能指派负责人。</p>}
      {activeMode === 'new' && role === 'leader' && <p className="qs-hint">新项目还没有负责分组；建好后可在「项目会话」里改岗位。</p>}
      <div className="qs-field">
        <label>创建后接续<select aria-label="创建后接续" value={targetApp} disabled={busy || hasResult} onChange={e => { setTargetApp(e.target.value as '' | LinkApp); setError(''); setSyncNote(''); setDraftCloseWarn(false); setAutoBindDone(null); setAutoBindNotice(null); }}>
          <option value="">本机本体（默认，本机原生处理）</option>
          <optgroup label="外部智能体（创建后在本窗进入接续设置）">
            {LINK_QUICK_TARGET_OPTIONS.map(option => <option key={option.app} value={option.app}>{option.label}</option>)}
          </optgroup>
        </select></label>
        {targetApp !== '' && <label>创建后协作模式<select aria-label="创建后协作模式" value={linkModeChoice} disabled={busy || hasResult} onChange={e => setLinkModeChoice(e.target.value === 'direct' ? 'direct' : 'command')}>
          <option value="command">指挥（默认）</option>
          <option value="direct">程序穿透</option>
        </select></label>}
        {targetApp
          ? <p className="qs-warn" role="note">已选外部目标：{externalLabel}。点下方确定会一次创建会话并尝试完成接续绑定；首任务不会发送给本机会话，原文保留为草稿。</p>
          : <p className="qs-hint">默认创建后由本机本体处理；也可以在「创建后接续」选择外部智能体，创建后同窗继续配置。</p>}
      </div>
      <div className="qs-row">
        <label>模型预设（可选）<select aria-label="模型预设" value={staleModel !== null ? STALE_MODEL_OPTION : chosenModel} disabled={busy || (!models.length && staleModel === null)} onChange={e => {
          const next = e.target.value;
          if (next === STALE_MODEL_OPTION) return;
          modelRef.current = next;
          setModel(next);
          setModelStale(null);
        }}>
          {staleModel !== null
            ? <option value={STALE_MODEL_OPTION} disabled>请重新选择模型（原选择「{staleModel}」已失效）</option>
            : <option value="">跟随默认模型</option>}
          {staleModel !== null && <option value="">明确选择：跟随默认模型</option>}
          {models.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>工作区（可选）<input aria-label="工作区" value={cwd} disabled={busy} onChange={e => setCwd(e.target.value)} placeholder="留空跟随项目默认工作区" /></label>
      </div>
      {staleModel !== null
        ? <p className="qs-warn" role="alert">模型「{staleModel}」已失效并清除；请重新选择可用模型，或明确选择「跟随默认模型」后再提交（不会静默改发默认）。</p>
        : modelState === 'unavailable' && <p className="qs-hint" role="status">暂时读不到可用模型，将沿用默认模型。</p>}
      {modelState === 'loading' && <p className="qs-hint" role="status">正在读取可用模型…</p>}
      <p className="qs-hint">模型只用于本会话，不修改全局默认模型；工作区留空时跟随项目默认值。</p>
      <div className="qs-field"><label>给智能体的备注（可选）<textarea aria-label="给智能体的备注" rows={3} value={note} disabled={busy} onChange={e => setNote(e.target.value)} placeholder="仅本会话可见；保存为供智能体读取的共享便签，不拼进初始任务。" /></label></div>
      <div className="qs-field"><label>交给它的第一件事（可选）<textarea aria-label="初始任务" rows={2} value={prompt} disabled={busy} onChange={e => { setPrompt(e.target.value); setDraftCloseWarn(false); }} /></label>
        {pickedCandidate && prompt.trim() && <p className="qs-warn" role="note">认领已有会话不会自动发送首任务草稿，草稿已保留可稍后发送。</p>}
        {targetApp && <p className="qs-warn" role="note">外部目标：此处首任务仅保留为草稿，不会发送给本机会话，也不会自动发出；绑定后请回到刚建好的 SuperFish 项目会话发送。</p>}
      </div>
      {draftCloseWarn && <p className="qs-warn" role="alert">首任务草稿尚未发送：可先复制草稿；再次点击「仍要关闭（丢弃草稿）」将丢弃草稿。</p>}
      {error && <div role="alert" className="qs-error">
        <p>{error}</p>
        <p className="qs-hint">草稿已保留。如果是网络中断导致结果不明，请先刷新项目会话列表核对，再决定是否重试。</p>
      </div>}
      {result && <div className="qs-ok" role="status" aria-label="会话创建结果">
        {projectOf && <p>项目已创建：{projectOf.name}（{projectOf.id}）</p>}
        {syncNote && <p role="alert" className="qs-error">{syncNote}</p>}
        {sessionOf ? <>
          {claimedResult
            ? <p>已接续侧栏已有会话：<strong>{sessionOf.title}</strong></p>
            : <p>会话已创建：<strong>{sessionOf.title}</strong></p>}
          <p>会话 ID：<code>{sessionOf.hostSessionId}</code> · 内部 ID：{sessionOf.sessionUid} · 岗位：{sessionOf.role === 'pm' ? '项目经理' : sessionOf.role === 'leader' ? '负责人' : '执行成员'}</p>
          {sessionOf.model && <p className="qs-status">执行模型仅用于本会话：{sessionOf.model}</p>}
          {sessionOf.noteSaved === true && <p className="qs-status">给智能体的备注已保存为仅本会话共享便签，未拼入初始任务。</p>}
          {sessionOf.initialPrompt === 'queued' && <p className="qs-status">初始任务已加入会话队列（宿主已接纳，尚未确认执行完成）。</p>}
          {sessionOf.initialPrompt === 'delivered' && <p className="qs-status">初始任务已递交会话。</p>}
          {!!sessionOf.warnings?.length && <div className="qs-warn" role="alert">
            {sessionOf.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
            <p>会话已经创建，请不要再次提交创建。</p>
          </div>}
          {autoBindDone && <p className="qs-status" role="status">{autoBindNotice ?? `${claimedResult ? '已完成会话接续绑定' : '已创建会话并完成接续绑定'}（第 ${autoBindDone.generation} 代），未发送测试消息。`}</p>}
          {claimedResult && prompt.trim() && <p className="qs-warn" role="note">认领已有会话不会自动发送首任务草稿，草稿已保留可稍后发送。</p>}
          <div className="qs-row"><button type="button" className="sf-btn sf-btn-sm" onClick={() => openIt(sessionOf)}>立即打开会话</button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => { setDraftCloseWarn(false); setStep('continue'); }}>{autoBindDone ? '查看/调整接续设置' : '进入接续设置'}</button>
            {opened && <span role="status">{opened}</span>}{copied && <span role="status">{copied}</span>}</div>
        </> : sessionError ? <>
          <p role="alert" className="qs-error">项目已建好，但会话没有建成：{sessionError.message}（{sessionError.code}）</p>
          <p className="qs-hint">项目已经创建，请不要再次提交「新建项目并建会话」；请到该项目里通过「项目会话」新建会话。</p>
        </> : null}
      </div>}
      {result && sessionOf && targetApp && prompt.trim() && <>
        <div className="qs-warn" role="note">
          <p>以下首任务草稿未发送，也不会自动发出；绑定后请回到刚建好的 SuperFish 项目会话发送。</p>
          <textarea aria-label="首任务草稿（未发送）" rows={2} readOnly value={prompt} />
          <div className="qs-row"><button type="button" className="sf-btn sf-btn-sm" onClick={() => { void copyDraft(); }}>复制草稿</button>{copiedDraft && <span role="status">{copiedDraft}</span>}</div>
        </div>
      </>}
      </>}
      {continuing && sessionOf && <>
        <div className="qs-ok" role="status" aria-label="会话创建结果">
          {projectOf && <p>项目已创建：{projectOf.name}（{projectOf.id}）</p>}
          {syncNote && <p role="alert" className="qs-error">{syncNote}</p>}
          {claimedResult
            ? <p>已接续侧栏已有会话：<strong>{sessionOf.title}</strong></p>
            : <p>会话已创建：<strong>{sessionOf.title}</strong></p>}
          <p>会话 ID：<code>{sessionOf.hostSessionId}</code> · 内部 ID：{sessionOf.sessionUid} · 岗位：{sessionOf.role === 'pm' ? '项目经理' : sessionOf.role === 'leader' ? '负责人' : '执行成员'}</p>
          {sessionOf.model && <p className="qs-status">执行模型仅用于本机会话：{sessionOf.model}（不改变全局默认模型）</p>}
          {sessionOf.noteSaved === true && <p className="qs-status">给智能体的备注已保存为仅本会话共享便签，未拼入初始任务。</p>}
          {sessionOf.initialPrompt === 'queued' && <p className="qs-status">初始任务已加入会话队列（宿主已接纳，尚未确认执行完成）。</p>}
          {sessionOf.initialPrompt === 'delivered' && <p className="qs-status">初始任务已递交会话。</p>}
          {!!sessionOf.warnings?.length && <div className="qs-warn" role="alert">
            {sessionOf.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
            <p>会话已经创建，请不要再次提交创建。</p>
          </div>}
        </div>
        {targetApp ? <>
          {autoBindDone ? (
            <p className="qs-warn" role="note">{`接续绑定已生效（第 ${autoBindDone.generation} 代），不会自动发送首任务草稿；如需调整可在下方修改后点「确认绑定」。`}</p>
          ) : (
            <p className="qs-warn" role="note">{claimedResult ? '已接续侧栏已有会话' : '会话已创建'}；外部接续尚未保存。完成下方确认后绑定才会生效，首任务草稿不会自动发出。</p>
          )}
          {autoBindNotice && !autoBindDone && <p className="qs-warn" role="status">{autoBindNotice}</p>}
          {prompt.trim() && <div className="qs-warn" role="note">
            <p>以下首任务草稿未发送，也不会自动发出；绑定后请回到刚建好的 SuperFish 项目会话发送。</p>
            <textarea aria-label="首任务草稿（未发送）" rows={2} readOnly value={prompt} />
            <div className="qs-row"><button type="button" className="sf-btn sf-btn-sm" onClick={() => { void copyDraft(); }}>复制草稿</button>{copiedDraft && <span role="status">{copiedDraft}</span>}</div>
          </div>}
        </> : <p className="qs-hint">会话已创建。下方可继续配置外部接续；默认保持本机本体，只有显式点击确认后才会保存绑定。</p>}
        {draftCloseWarn && <p className="qs-warn" role="alert">首任务草稿尚未发送：可先复制草稿；再次点击「仍要关闭（丢弃草稿）」将丢弃草稿。</p>}
        {targetApp
          ? <SessionLinkForm key={sessionOf.sessionUid} sessionUid={sessionOf.sessionUid} initialApp={targetApp} initialMode={linkModeChoice} />
          : <SessionLinkForm key={sessionOf.sessionUid} sessionUid={sessionOf.sessionUid} />}
        <div className="qs-row">
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => openIt(sessionOf)}>立即打开会话</button>
          {opened && <span role="status">{opened}</span>}{copied && <span role="status">{copied}</span>}
        </div>
      </>}
    </div>
  </div></SfDialog>;
}
