/**
 * m6 · 成果需求受控字段内核（无宿主依赖，可嵌在项目页、右侧栏或现场 SfDialog 中）。
 *
 * 完全受控：draft/onChange 由调用方持有；唯一的内部状态是“绑定现有会话”的瞬时面板状态
 * 与会话搜索词。提交、回执、清草稿由外层（RequirementForm / CommissionDialog）负责。
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { N1CandidateSession, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../components/SfLoading.tsx';
import { SfButton } from '../components/ui/SfButton.tsx';
import { SfInput } from '../components/ui/SfInput.tsx';
import { SfTextarea } from '../components/ui/SfTextarea.tsx';
import { SfPlusIcon } from '../components/ui/icons.ts';
import { commissionStyles } from './styles.ts';
import {
  COMMISSION_RATIO_OPTIONS, createCommissionDraft, resolveCommissionTeam, sessionDeliverable,
  sessionDisplayLabel, sessionRoleText, sessionUnavailableReason, sortCommissionSessions,
} from './draft.ts';
import type { CommissionBindingAdapter, CommissionDraft, CommissionFieldErrors } from './types.ts';

export interface CommissionFieldsProps {
  readonly draft: CommissionDraft;
  readonly onChange: (next: CommissionDraft) => void;
  readonly sessions: readonly N1SessionBinding[];
  readonly disabled?: boolean;
  readonly errors?: CommissionFieldErrors;
  readonly idPrefix?: string;
  /** 提供后显示「绑定现有会话」内联面板（候选、绑定、刷新都走真实接口回调）。 */
  readonly adapter?: CommissionBindingAdapter;
  /** 绑定/刷新后把合并后的真实会话列表交还调用方（用于更新项目 store）。 */
  readonly onSessionsChange?: (sessions: N1SessionBinding[]) => void;
  /** 绑定在途状态上抛，供外层禁用提交与关闭。 */
  readonly onBindingChange?: (pending: boolean) => void;
  /** 外部「新建会话」入口（例如项目跟进的 QuickSessionDialog）；不传则隐藏按钮。 */
  readonly onNewSession?: () => void;
  readonly newSessionDisabled?: boolean;
  /** 由调用方（新建会话刷新失败等）给出的可见状态文案。 */
  readonly note?: string;
  readonly onRetryRefresh?: () => void;
  readonly emptyHint?: ReactNode;
  readonly renderSessionAvatar?: (session: N1SessionBinding) => ReactNode;
  readonly hideExtras?: boolean;
}

const PLUS = { display: 'block', flex: 'none' } as const;

export function CommissionFields(props: CommissionFieldsProps) {
  const {
    draft, onChange, sessions, disabled = false, errors, adapter, onSessionsChange,
    onBindingChange, onNewSession, newSessionDisabled, note, onRetryRefresh,
    emptyHint, renderSessionAvatar, hideExtras = false,
  } = props;
  const autoId = useId().replace(/:/g, '');
  const idPrefix = props.idPrefix ?? `sf-commission-${autoId}`;

  // —— 内联绑定现有会话（真实候选/绑定/刷新；与旧 RequirementForm 行为逐字兼容） ——
  const [picking, setPicking] = useState(false);
  const [candidates, setCandidates] = useState<N1CandidateSession[] | null>(null);
  const [candidateQuery, setCandidateQuery] = useState('');
  const [candidateIds, setCandidateIds] = useState<string[]>([]);
  const [candidateLoading, setCandidateLoading] = useState(false);
  const [candidateError, setCandidateError] = useState('');
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState('');
  const [localNote, setLocalNote] = useState('');
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [sessionQuery, setSessionQuery] = useState('');
  const candidateSeq = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; candidateSeq.current += 1; };
  }, []);

  /** 同步上抛在途状态：不依赖 effect 二次渲染，父层提交按钮在绑定开始/结束的同一拍切换。 */
  function markBinding(pending: boolean) {
    setBinding(pending);
    onBindingChange?.(pending);
  }

  function update(next: Partial<CommissionDraft>) {
    onChange({ ...draft, ...next });
  }

  function addTeam(uids: readonly string[]) {
    const next = Array.from(new Set([...draft.teamSessionUids, ...uids.filter(uid => typeof uid === 'string' && uid)]));
    if (next.length !== draft.teamSessionUids.length) update({ teamSessionUids: next });
  }

  async function loadCandidates() {
    if (!adapter) return;
    const seq = ++candidateSeq.current;
    setCandidateLoading(true);
    setCandidateError('');
    try {
      const list = await adapter.listCandidateSessions();
      if (!mounted.current || seq !== candidateSeq.current) return;
      const next = list ?? [];
      setCandidates(next);
      setCandidateIds(prev => prev.filter(id => next.some(c => c.hostSessionId === id)));
    } catch {
      if (!mounted.current || seq !== candidateSeq.current) return;
      setCandidates(null);
      setCandidateError('可绑定会话加载失败，请重试。');
    } finally {
      if (mounted.current && seq === candidateSeq.current) setCandidateLoading(false);
    }
  }

  function togglePicker() {
    if (disabled || binding || !adapter) return;
    setBindError('');
    setLocalNote('');
    setNeedsRefresh(false);
    if (picking) {
      candidateSeq.current += 1;
      setPicking(false);
      setCandidateLoading(false);
      return;
    }
    setPicking(true);
    setCandidates(null);
    setCandidateQuery('');
    setCandidateIds([]);
    void loadCandidates();
  }

  async function bindChosen() {
    if (!adapter || disabled || binding || !candidateIds.length) return;
    markBinding(true);
    setBindError('');
    try {
      const before = new Set(sessions.map(s => s.sessionUid));
      const bound = await adapter.bindProjectSessions([...candidateIds]);
      if (!mounted.current) return;
      let fresh: N1SessionBinding[] | null = null;
      try { fresh = await adapter.listProjectSessions(); } catch { fresh = null; }
      if (!mounted.current) return;
      const merged = new Map([...sessions, ...(bound ?? []), ...(fresh ?? [])].map(s => [s.sessionUid, s] as const));
      const nextSessions = [...merged.values()];
      onSessionsChange?.(nextSessions);
      const boundUids = (bound ?? []).map(s => s.sessionUid).filter(Boolean);
      if (fresh) {
        const addedUids = nextSessions.map(s => s.sessionUid).filter(id => !before.has(id));
        const chosen = Array.from(new Set([...boundUids, ...addedUids])).filter(id => merged.has(id));
        if (chosen.length) addTeam(chosen);
        setPicking(false);
        setCandidateIds([]);
        setCandidateQuery('');
        setNeedsRefresh(false);
        setLocalNote(chosen.length ? `已绑定并勾选 ${chosen.length} 个负责会话。` : '已绑定会话。');
      } else {
        // 绑定已提交成功，但刷新会话列表失败：如实说明并保留重试刷新入口，不假装全部完成。
        if (boundUids.length) addTeam(boundUids);
        setCandidateIds([]);
        setNeedsRefresh(true);
        setLocalNote('绑定已提交，但刷新会话列表失败，请重试刷新。');
      }
    } catch {
      if (mounted.current) setBindError('绑定会话失败，请重试。');
    } finally {
      if (mounted.current) markBinding(false);
    }
  }

  async function retryRefreshSessions() {
    if (!adapter || disabled || binding) return;
    markBinding(true);
    try {
      const before = new Set(sessions.map(s => s.sessionUid));
      let fresh: N1SessionBinding[] | null = null;
      try { fresh = await adapter.listProjectSessions(); } catch { fresh = null; }
      if (!mounted.current) return;
      if (!fresh) { setLocalNote('负责会话列表刷新失败，请稍后重试。'); return; }
      const merged = new Map([...sessions, ...fresh].map(s => [s.sessionUid, s] as const));
      const nextSessions = [...merged.values()];
      onSessionsChange?.(nextSessions);
      const added = nextSessions.filter(s => !before.has(s.sessionUid));
      if (added.length) addTeam(added.map(s => s.sessionUid));
      setNeedsRefresh(false);
      setLocalNote(added.length ? `已刷新并自动勾选 ${added.length} 个新增的负责会话。` : '已刷新负责会话列表。');
    } finally {
      if (mounted.current) markBinding(false);
    }
  }

  const resolution = resolveCommissionTeam(draft.teamSessionUids, sessions);
  const selectedUsable = new Set(resolution.selected);
  const staleUids = [...resolution.missing, ...resolution.unavailable];
  const staleText = staleUids.map(uid => {
    const session = sessions.find(candidate => candidate.sessionUid === uid);
    if (!session) return `${uid}（已解绑）`;
    const reason = sessionUnavailableReason(session) || '当前不可投递';
    return `${sessionDisplayLabel(session)}（${reason.replace('，不会投递', '')}）`;
  }).join('、');
  const sortedSessions = sortCommissionSessions(sessions);
  const usableSessions = sortedSessions.filter(sessionDeliverable);
  const allSelected = usableSessions.length > 0 && usableSessions.every(s => selectedUsable.has(s.sessionUid));
  const sessionTerm = sessionQuery.trim().toLowerCase();
  const visibleSessions = sortedSessions.filter(session =>
    !sessionTerm || `${sessionDisplayLabel(session)} ${sessionRoleText(session)} ${session.streamName ?? ''}`.toLowerCase().includes(sessionTerm));

  function toggleSession(session: N1SessionBinding, checked: boolean) {
    if (checked) update({ teamSessionUids: Array.from(new Set([...draft.teamSessionUids, session.sessionUid])) });
    else update({ teamSessionUids: draft.teamSessionUids.filter(uid => uid !== session.sessionUid) });
  }

  function handleRatioKeys(event: KeyboardEvent<HTMLDivElement>) {
    if (!['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp'].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'));
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const forward = event.key === 'ArrowRight' || event.key === 'ArrowDown';
    const nextIndex = (current + (forward ? 1 : -1) + buttons.length) % buttons.length;
    const next = buttons[nextIndex];
    if (!next) return;
    const option = COMMISSION_RATIO_OPTIONS[nextIndex];
    if (option) update({ ratio: option.value });
    next.focus();
  }

  const candidateTerm = candidateQuery.trim().toLowerCase();
  const filteredCandidates = (candidates ?? []).filter(c => `${c.title} ${c.cwd}`.toLowerCase().includes(candidateTerm));
  const shownNote = note || localNote;
  const showRetry = needsRefresh || !!onRetryRefresh;
  const nameError = errors?.name;
  const specError = errors?.spec;
  const locked = disabled || binding;

  return (
    <div className="sf-commission">
      <style>{commissionStyles}</style>
      <div className="sf-commission-fields">
        <div className="sf-commission-field">
          <label className="sf-commission-label" htmlFor={`${idPrefix}-name`}>成果名称</label>
          <SfInput
            id={`${idPrefix}-name`}
            className="sf-commission-input"
            autoFocus
            value={draft.name}
            maxLength={200}
            disabled={disabled}
            required
            placeholder="希望收到什么？"
            aria-invalid={nameError ? true : undefined}
            aria-describedby={nameError ? `${idPrefix}-name-error` : undefined}
            onChange={event => update({ name: event.target.value })}
          />
          {nameError && <p className="sf-commission-error" id={`${idPrefix}-name-error`} role="alert">{nameError}</p>}
        </div>

        <div className="sf-commission-field">
          <label className="sf-commission-label" htmlFor={`${idPrefix}-spec`}>交付要求与验收约定</label>
          <SfTextarea
            id={`${idPrefix}-spec`}
            className="sf-commission-input"
            value={draft.spec}
            rows={4}
            maxAutoHeight={200}
            disabled={disabled}
            required
            placeholder="想要什么、什么样算做好？写下格式、用途，或你特别在意的细节…"
            aria-invalid={specError ? true : undefined}
            aria-describedby={specError ? `${idPrefix}-spec-error` : undefined}
            onChange={event => update({ spec: event.target.value })}
          />
          {specError && <p className="sf-commission-error" id={`${idPrefix}-spec-error`} role="alert">{specError}</p>}
        </div>

        {!hideExtras && (
          <div className="sf-commission-section">
            <div className="sf-commission-field">
              <span className="sf-commission-label" id={`${idPrefix}-ratio-label`}>
                画幅 / 规格参考 <span className="sf-commission-optional">（可选）</span>
              </span>
              <div className="sf-commission-ratio-row" role="radiogroup" aria-labelledby={`${idPrefix}-ratio-label`} onKeyDown={handleRatioKeys}>
                {COMMISSION_RATIO_OPTIONS.map(option => (
                  <button
                    key={option.value || 'free'}
                    type="button"
                    role="radio"
                    aria-checked={draft.ratio === option.value}
                    tabIndex={draft.ratio === option.value ? 0 : -1}
                    className="sf-commission-ratio"
                    disabled={disabled}
                    onClick={() => update({ ratio: option.value })}
                  >
                    <span className="sf-commission-ratio-shape" data-shape={option.shape} aria-hidden="true" />
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
              <p className="sf-commission-hint">默认不限定，适合代码、方案和文档；只在选中时写入需求说明。</p>
            </div>
            <div className="sf-commission-field">
              <button
                type="button"
                className="sf-commission-disclosure"
                aria-expanded={draft.refOpen}
                aria-controls={`${idPrefix}-ref-panel`}
                disabled={disabled}
                onClick={() => update({ refOpen: !draft.refOpen })}
              >
                参考说明 / 参考链接 <span className="sf-commission-optional">（可选）</span>
              </button>
              {draft.refOpen && (
                <div className="sf-commission-field" id={`${idPrefix}-ref-panel`}>
                  <label className="sf-commission-label" htmlFor={`${idPrefix}-ref`}>参考说明（可选）</label>
                  <SfInput
                    id={`${idPrefix}-ref`}
                    className="sf-commission-input"
                    value={draft.refNote}
                    disabled={disabled}
                    placeholder="比如想参考的一句话、一个链接或一种感觉"
                    onChange={event => update({ refNote: event.target.value })}
                  />
                  <p className="sf-commission-hint">收起后不会写入需求说明。</p>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="sf-commission-field">
          <span className="sf-commission-label">
            负责会话 <span className="sf-commission-optional">（可多选；不选只保存记录，不投递）</span>
          </span>
          {sessions.length === 0 ? (
            <p className="sf-commission-hint">{emptyHint ?? '暂未指定负责会话，可在下方绑定现有会话或新建会话。'}</p>
          ) : (
            <>
              <div className="sf-commission-session-tools">
                <SfInput
                  className="sf-commission-input sf-commission-search"
                  type="search"
                  aria-label="搜索负责会话"
                  placeholder="搜索会话名称、岗位或分组"
                  value={sessionQuery}
                  disabled={disabled}
                  onChange={event => setSessionQuery(event.target.value)}
                />
                <SfButton
                  variant="ghost"
                  size="sm"
                  disabled={locked || usableSessions.length === 0}
                  onClick={() => update({ teamSessionUids: allSelected ? [] : Array.from(new Set([...draft.teamSessionUids, ...usableSessions.map(s => s.sessionUid)])) })}
                >
                  {allSelected ? '清空' : '全选'}
                </SfButton>
              </div>
              <div className="sf-commission-session-list" role="group" aria-label="负责会话列表">
                {visibleSessions.map(session => {
                  const usable = sessionDeliverable(session);
                  const checked = draft.teamSessionUids.includes(session.sessionUid);
                  const reason = sessionUnavailableReason(session);
                  const avatar = renderSessionAvatar?.(session);
                  return (
                    <label
                      key={session.sessionUid}
                      className="sf-commission-session"
                      data-checked={checked}
                      data-disabled={!usable}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={disabled || !usable}
                        onChange={event => toggleSession(session, event.target.checked)}
                      />
                      {avatar ? (
                        <span className="sf-commission-avatar sf-commission-avatar-custom" aria-hidden="true">{avatar}</span>
                      ) : (
                        <span className="sf-commission-avatar" aria-hidden="true">
                          {Array.from(session.botName || session.name || '伙')[0]}
                        </span>
                      )}
                      <span className="sf-commission-session-main">
                        <span className="sf-commission-session-name">{sessionDisplayLabel(session)}</span>
                        <span className="sf-commission-session-meta">
                          <span className="sf-commission-role">{sessionRoleText(session)}</span>
                          {session.streamName && <span>{session.streamName}</span>}
                          {reason && <span className="sf-commission-session-unavailable">{reason}</span>}
                        </span>
                      </span>
                    </label>
                  );
                })}
                {visibleSessions.length === 0 && <p className="sf-commission-hint">没有匹配的会话。</p>}
              </div>
            </>
          )}
          {staleUids.length > 0 && (
            <div className="sf-commission-warn" role="status" data-testid="commission-stale-team">
              <span>草稿中已选的 {staleUids.length} 个会话已解绑或不可用，本次不会投递：{staleText}</span>
              <button
                type="button"
                className="sf-commission-linkbtn"
                disabled={disabled}
                onClick={() => update({ teamSessionUids: draft.teamSessionUids.filter(uid => !staleUids.includes(uid)) })}
              >
                移除不可用选择
              </button>
            </div>
          )}
          {(adapter || onNewSession) && (
            <div className="sf-commission-actions" role="group" aria-label="绑定负责会话">
              {adapter && (
                <SfButton
                  variant="secondary"
                  size="sm"
                  icon={<SfPlusIcon size={16} style={PLUS} />}
                  disabled={locked}
                  aria-expanded={picking}
                  onClick={togglePicker}
                >
                  绑定现有会话
                </SfButton>
              )}
              {onNewSession && (
                <SfButton
                  variant="secondary"
                  size="sm"
                  icon={<SfPlusIcon size={16} style={PLUS} />}
                  disabled={locked || newSessionDisabled}
                  onClick={onNewSession}
                >
                  新建会话
                </SfButton>
              )}
              {shownNote && <span className="sf-commission-note" role="status">{shownNote}</span>}
              {showRetry && (
                <SfButton
                  variant="ghost"
                  size="sm"
                  disabled={locked}
                  onClick={() => {
                    if (needsRefresh) void retryRefreshSessions();
                    onRetryRefresh?.();
                  }}
                >
                  重试刷新
                </SfButton>
              )}
            </div>
          )}
          {(shownNote || showRetry) && !(adapter || onNewSession) && (
            <div className="sf-commission-actions">
              {shownNote && <span className="sf-commission-note" role="status">{shownNote}</span>}
              {showRetry && (
                <SfButton variant="ghost" size="sm" disabled={locked} onClick={() => { if (needsRefresh) void retryRefreshSessions(); onRetryRefresh?.(); }}>
                  重试刷新
                </SfButton>
              )}
            </div>
          )}
          {picking && adapter && (
            <section className="sf-commission-bindpanel" aria-label="绑定现有会话">
              {candidateLoading ? (
                <p className="sf-commission-hint" role="status"><SfLoading variant="inline" label="正在读取可绑定的会话…" /></p>
              ) : candidateError ? (
                <div className="sf-commission-actions" role="alert">
                  <span className="sf-commission-error">{candidateError}</span>
                  <SfButton variant="secondary" size="sm" onClick={() => { void loadCandidates(); }}>重试</SfButton>
                  <SfButton variant="ghost" size="sm" onClick={() => setPicking(false)}>收起</SfButton>
                </div>
              ) : !candidates?.length ? (
                <div className="sf-commission-actions">
                  <p className="sf-commission-hint sf-commission-grow">目前没有可绑定的会话，可以点「新建会话」创建一个。</p>
                  <SfButton variant="ghost" size="sm" onClick={() => setPicking(false)}>收起</SfButton>
                </div>
              ) : (
                <>
                  <SfInput
                    className="sf-commission-input"
                    type="search"
                    aria-label="搜索可绑定会话"
                    placeholder="搜索会话名称或目录"
                    value={candidateQuery}
                    onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
                    onChange={event => setCandidateQuery(event.target.value)}
                  />
                  <div className="sf-commission-candidate-list" role="group" aria-label="可绑定会话列表">
                    {filteredCandidates.map(candidate => (
                      <label key={candidate.hostSessionId} className="sf-commission-candidate">
                        <input
                          type="checkbox"
                          disabled={binding}
                          checked={candidateIds.includes(candidate.hostSessionId)}
                          onChange={event => setCandidateIds(event.target.checked
                            ? [...candidateIds, candidate.hostSessionId]
                            : candidateIds.filter(id => id !== candidate.hostSessionId))}
                        />
                        <span className="sf-commission-candidate-main">
                          <span>{candidate.title}</span>
                          <span className="sf-commission-candidate-cwd">{candidate.cwd}</span>
                        </span>
                      </label>
                    ))}
                    {filteredCandidates.length === 0 && <p className="sf-commission-hint">没有匹配的会话。</p>}
                  </div>
                  <div className="sf-commission-actions">
                    <SfButton
                      variant="secondary"
                      size="sm"
                      loading={binding}
                      disabled={disabled || binding || !candidateIds.length}
                      onClick={() => { void bindChosen(); }}
                    >
                      {binding ? '正在绑定…' : '绑定并选用'}
                    </SfButton>
                    <SfButton variant="ghost" size="sm" disabled={binding} onClick={() => { setPicking(false); setBindError(''); }}>收起</SfButton>
                    {bindError && <span className="sf-commission-error" role="alert">{bindError}</span>}
                  </div>
                </>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/** 供外层在草稿变化时创建归一化草稿（避免直接拼对象漏字段）。 */
export { createCommissionDraft };
