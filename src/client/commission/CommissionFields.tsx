/**
 * m6 · 成果需求受控字段内核（主聚焦字段 + 紧凑规格/参考 + 负责会话卡片与独立挑选/绑定弹窗）。
 *
 * 完全受控：draft/onChange 由调用方持有；内部只维护会话挑选/绑定二级弹窗的瞬时状态与搜索词。
 * 提交、回执、清草稿由外层（CommissionDialog / RequirementForm）负责。
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { N1CandidateSession, N1SessionBinding } from '../../shared/stage-n1-contracts.ts';
import { SfLoading } from '../components/SfLoading.tsx';
import { SfButton } from '../components/ui/SfButton.tsx';
import { SfDialog } from '../components/ui/SfDialog.tsx';
import { SfInput } from '../components/ui/SfInput.tsx';
import { SfTextarea } from '../components/ui/SfTextarea.tsx';
import {
  SfChevronDownIcon, SfCloseIcon, SfLinkIcon, SfPlusIcon, SfUsersIcon,
} from '../components/ui/icons.ts';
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
  /** 提供后显示「绑定已有会话」入口，在独立二级弹窗中挑选候选并绑定。 */
  readonly adapter?: CommissionBindingAdapter;
  /** 绑定/刷新后把合并后的真实会话列表交还调用方（用于更新项目 store）。 */
  readonly onSessionsChange?: (sessions: N1SessionBinding[]) => void;
  /** 绑定在途状态上抛，供外层禁用提交与关闭。 */
  readonly onBindingChange?: (pending: boolean) => void;
  /** 外部「新建会话」入口；不传则隐藏按钮。 */
  readonly onNewSession?: () => void;
  readonly newSessionDisabled?: boolean;
  /** 由调用方（新建会话刷新失败等）给出的可见状态文案。 */
  readonly note?: string;
  readonly onRetryRefresh?: () => void;
  readonly emptyHint?: ReactNode;
  readonly renderSessionAvatar?: (session: N1SessionBinding) => ReactNode;
  readonly hideExtras?: boolean;
}

type SubDialogMode = 'pick' | 'bind' | null;

export function CommissionFields(props: CommissionFieldsProps) {
  const {
    draft, onChange, sessions, disabled = false, errors, adapter, onSessionsChange,
    onBindingChange, onNewSession, newSessionDisabled, note, onRetryRefresh,
    renderSessionAvatar, hideExtras = false,
  } = props;
  const autoId = useId().replace(/:/g, '');
  const idPrefix = props.idPrefix ?? `sf-commission-${autoId}`;

  const [dialogMode, setDialogMode] = useState<SubDialogMode>(null);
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

  function openPickDialog() {
    if (disabled || binding) return;
    setLocalNote('');
    setSessionQuery('');
    setDialogMode('pick');
  }

  function openBindDialog() {
    if (disabled || binding || !adapter) return;
    setBindError('');
    setLocalNote('');
    setNeedsRefresh(false);
    setDialogMode('bind');
    setCandidates(null);
    setCandidateQuery('');
    setCandidateIds([]);
    void loadCandidates();
  }

  function closeSubDialog() {
    if (binding) return;
    candidateSeq.current += 1;
    setDialogMode(null);
    setCandidateLoading(false);
    setCandidateQuery('');
  }

  function handleNewSession() {
    if (locked || newSessionDisabled || !onNewSession) return;
    if (dialogMode !== null) {
      candidateSeq.current += 1;
      setDialogMode(null);
      setCandidateLoading(false);
    }
    onNewSession();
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
      setDialogMode(null);
      setCandidateIds([]);
      setCandidateQuery('');
      if (fresh) {
        const addedUids = nextSessions.map(s => s.sessionUid).filter(id => !before.has(id));
        const chosen = Array.from(new Set([...boundUids, ...addedUids])).filter(id => merged.has(id));
        if (chosen.length) addTeam(chosen);
        setNeedsRefresh(false);
        setLocalNote(chosen.length ? `已绑定并勾选 ${chosen.length} 个会话` : '已绑定会话');
      } else {
        // 绑定已提交成功，但刷新会话列表失败：如实说明并保留重试刷新入口，不假装全部完成。
        if (boundUids.length) addTeam(boundUids);
        setNeedsRefresh(true);
        setLocalNote('已绑定，但会话列表刷新失败');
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
      if (!fresh) { setLocalNote('负责会话列表刷新失败，请重试'); return; }
      const merged = new Map([...sessions, ...fresh].map(s => [s.sessionUid, s] as const));
      const nextSessions = [...merged.values()];
      onSessionsChange?.(nextSessions);
      const added = nextSessions.filter(s => !before.has(s.sessionUid));
      if (added.length) addTeam(added.map(s => s.sessionUid));
      setNeedsRefresh(false);
      setLocalNote(added.length ? `已刷新并勾选 ${added.length} 个新会话` : '已刷新负责会话列表');
    } finally {
      if (mounted.current) markBinding(false);
    }
  }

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

  function avatarNode(session: N1SessionBinding, customClass = ''): ReactNode {
    const custom = renderSessionAvatar ? renderSessionAvatar(session) : null;
    const cls = custom != null
      ? `sf-commission-avatar sf-commission-avatar-custom ${customClass}`.trim()
      : `sf-commission-avatar ${customClass}`.trim();
    return (
      <span className={cls} aria-hidden="true">
        {custom != null ? custom : Array.from(session.botName || session.name || '伙')[0]}
      </span>
    );
  }

  const resolution = resolveCommissionTeam(draft.teamSessionUids, sessions);
  const selectedUsable = new Set(resolution.selected);
  const sortedSessions = sortCommissionSessions(sessions);
  const selectedSessions = sortedSessions.filter(session => selectedUsable.has(session.sessionUid));
  const staleUids = [...resolution.missing, ...resolution.unavailable];
  const staleText = staleUids.map(uid => {
    const session = sessions.find(candidate => candidate.sessionUid === uid);
    if (!session) return `${uid}（已解绑）`;
    const reason = sessionUnavailableReason(session) || '当前不可投递';
    return `${sessionDisplayLabel(session)}（${reason.replace('，不会投递', '')}）`;
  }).join('、');

  const usableSessions = sortedSessions.filter(sessionDeliverable);
  const allSelected = usableSessions.length > 0 && usableSessions.every(s => selectedUsable.has(s.sessionUid));
  const sessionTerm = sessionQuery.trim().toLowerCase();
  const visibleSessions = sortedSessions.filter(session =>
    !sessionTerm || `${sessionDisplayLabel(session)} ${sessionRoleText(session)} ${session.streamName ?? ''}`.toLowerCase().includes(sessionTerm));

  const candidateTerm = candidateQuery.trim().toLowerCase();
  const filteredCandidates = (candidates ?? []).filter(c => `${c.title} ${c.cwd}`.toLowerCase().includes(candidateTerm));
  const candidateAllSelected = filteredCandidates.length > 0
    && filteredCandidates.every(candidate => candidateIds.includes(candidate.hostSessionId));

  const shownNote = note || localNote;
  const showRetry = needsRefresh || !!onRetryRefresh;
  const nameError = errors?.name;
  const specError = errors?.spec;
  const locked = disabled || binding;
  const showQuickCapsules = sortedSessions.length > 0 && sortedSessions.length <= 4;

  const subFooter = dialogMode === 'bind' ? (
    <>
      <SfButton variant="secondary" disabled={binding} onClick={closeSubDialog}>取消</SfButton>
      <SfButton
        variant="primary"
        loading={binding}
        disabled={disabled || binding || candidateLoading || candidateIds.length === 0}
        onClick={() => { void bindChosen(); }}
      >
        {binding ? '正在绑定…' : '绑定并选用'}
      </SfButton>
    </>
  ) : (
    <SfButton variant="primary" onClick={closeSubDialog}>完成</SfButton>
  );

  return (
    <div className="sf-commission">
      <style>{commissionStyles}</style>
      <div className="sf-commission-fields">
        <section className="sf-commission-hero" aria-label="成果核心要求">
          <div className="sf-commission-field">
            <label className="sf-commission-label" htmlFor={`${idPrefix}-name`}>成果名称</label>
            <SfInput
              id={`${idPrefix}-name`}
              className="sf-commission-input"
              autoFocus
              value={draft.name}
              maxLength={200}
              disabled={locked}
              required
              placeholder="希望收到什么成果"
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
              maxAutoHeight={260}
              disabled={locked}
              required
              placeholder="写清交付内容、格式与验收标准"
              aria-invalid={specError ? true : undefined}
              aria-describedby={specError ? `${idPrefix}-spec-error` : undefined}
              onChange={event => update({ spec: event.target.value })}
            />
            {specError && <p className="sf-commission-error" id={`${idPrefix}-spec-error`} role="alert">{specError}</p>}
          </div>
        </section>

        {!hideExtras && (
          <section className="sf-commission-panel" aria-label="规格与参考">
            <div className="sf-commission-ratio-line">
              <div className="sf-commission-ratio-label">
                <span className="sf-commission-label" id={`${idPrefix}-ratio-label`}>画幅 / 规格</span>
                <span className="sf-commission-tag">可选</span>
              </div>
              <div className="sf-commission-ratio-row" role="radiogroup" aria-labelledby={`${idPrefix}-ratio-label`} onKeyDown={handleRatioKeys}>
                {COMMISSION_RATIO_OPTIONS.map(option => (
                  <button
                    key={option.value || 'free'}
                    type="button"
                    role="radio"
                    aria-checked={draft.ratio === option.value}
                    tabIndex={draft.ratio === option.value ? 0 : -1}
                    className="sf-commission-ratio"
                    disabled={locked}
                    onClick={() => update({ ratio: option.value })}
                  >
                    <span className="sf-commission-ratio-shape" data-shape={option.shape} aria-hidden="true" />
                    <span>{option.label}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="sf-commission-ref">
              <button
                type="button"
                className="sf-commission-disclosure"
                aria-expanded={draft.refOpen}
                aria-controls={`${idPrefix}-ref-panel`}
                disabled={locked}
                onClick={() => update({ refOpen: !draft.refOpen })}
              >
                <span className="sf-commission-disclosure-left">
                  <span>参考说明 / 参考链接</span>
                  <span className="sf-commission-tag">可选</span>
                </span>
                <SfChevronDownIcon size={16} className="sf-commission-chevron" />
              </button>
              {draft.refOpen && (
                <div className="sf-commission-refbody" id={`${idPrefix}-ref-panel`}>
                  <label className="sf-commission-ref-label" htmlFor={`${idPrefix}-ref`}>参考说明（可选）</label>
                  <SfInput
                    id={`${idPrefix}-ref`}
                    className="sf-commission-input"
                    value={draft.refNote}
                    disabled={locked}
                    placeholder="链接或一句话参考"
                    onChange={event => update({ refNote: event.target.value })}
                  />
                </div>
              )}
            </div>
          </section>
        )}

        <section className="sf-commission-panel" aria-label="负责会话">
          <div className="sf-commission-panel-head">
            <span className="sf-commission-label">负责会话</span>
            {selectedSessions.length > 0 && <span className="sf-commission-count">已选 {selectedSessions.length} 个</span>}
          </div>

          <div className="sf-commission-chips">
            {selectedSessions.length === 0 ? (
              <span className="sf-commission-unassigned">未指派（仅保存记录）</span>
            ) : (
              selectedSessions.map(session => {
                const label = sessionDisplayLabel(session);
                return (
                  <span key={session.sessionUid} className="sf-commission-chip">
                    <span className="sf-commission-chip-label">{label}</span>
                    <button
                      type="button"
                      className="sf-commission-chip-remove"
                      aria-label={`移除 ${label}`}
                      title={`移除 ${label}`}
                      disabled={locked}
                      onClick={() => update({ teamSessionUids: draft.teamSessionUids.filter(uid => uid !== session.sessionUid) })}
                    >
                      <SfCloseIcon size={14} />
                    </button>
                  </span>
                );
              })
            )}
          </div>

          {showQuickCapsules && (
            <div className="sf-commission-capsules" role="group" aria-label="负责会话列表">
              {sortedSessions.map(session => {
                const usable = sessionDeliverable(session);
                const checked = draft.teamSessionUids.includes(session.sessionUid);
                const reason = sessionUnavailableReason(session);
                return (
                  <label
                    key={session.sessionUid}
                    className="sf-commission-capsule"
                    data-checked={checked}
                    data-disabled={!usable || locked}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={locked || !usable}
                      onChange={event => toggleSession(session, event.target.checked)}
                    />
                    <span className="sf-commission-capsule-name">{sessionDisplayLabel(session)}</span>
                    <span className="sf-commission-role">{sessionRoleText(session)}</span>
                    {session.streamName && <span className="sf-commission-stream">{session.streamName}</span>}
                    {reason && <span className="sf-commission-session-unavailable">{reason}</span>}
                  </label>
                );
              })}
            </div>
          )}

          {staleUids.length > 0 && (
            <div className="sf-commission-warn" role="status" data-testid="commission-stale-team">
              <span>已选的 {staleUids.length} 个会话已解绑或不可用：{staleText}</span>
              <SfButton
                variant="secondary"
                size="sm"
                disabled={locked}
                onClick={() => update({ teamSessionUids: draft.teamSessionUids.filter(uid => !staleUids.includes(uid)) })}
              >
                移除不可用选择
              </SfButton>
            </div>
          )}

          <div className="sf-commission-actions" role="group" aria-label="负责会话操作">
            <SfButton
              variant="secondary"
              size="sm"
              icon={<SfUsersIcon size={16} />}
              disabled={locked}
              aria-haspopup="dialog"
              onClick={openPickDialog}
            >
              选择会话
            </SfButton>
            {adapter && (
              <SfButton
                variant="secondary"
                size="sm"
                icon={<SfLinkIcon size={16} />}
                disabled={locked}
                aria-haspopup="dialog"
                onClick={openBindDialog}
              >
                绑定已有会话
              </SfButton>
            )}
            {onNewSession && (
              <SfButton
                variant="secondary"
                size="sm"
                icon={<SfPlusIcon size={16} />}
                disabled={locked || newSessionDisabled}
                onClick={handleNewSession}
              >
                新建会话
              </SfButton>
            )}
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
          {shownNote && <span className="sf-commission-note" role="status">{shownNote}</span>}
        </section>
      </div>

      <SfDialog
        open={dialogMode !== null}
        title={dialogMode === 'bind' ? '绑定已有会话' : '选择负责会话'}
        width={640}
        layoutKind="picker"
        panelClassName="sf-commission-subdialog"
        panelStyle={{ maxHeight: 'min(860px, 88vh)' }}
        dismissOnBackdrop={false}
        onRequestClose={() => !binding}
        onClose={() => closeSubDialog()}
        footer={subFooter}
      >
        <div className="sf-commission sf-commission-subbody">
          <style>{commissionStyles}</style>
          {dialogMode === 'pick' ? (
            <>
              <div className="sf-commission-subtools">
                <SfInput
                  className="sf-commission-input"
                  type="search"
                  aria-label="搜索负责会话"
                  placeholder="搜索会话名称、岗位或分组"
                  value={sessionQuery}
                  disabled={locked}
                  onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
                  onChange={event => setSessionQuery(event.target.value)}
                />
                <div className="sf-commission-subbar">
                  <span className="sf-commission-note">已选 {resolution.selected.length} 个</span>
                  <SfButton
                    variant="secondary"
                    size="sm"
                    disabled={locked || usableSessions.length === 0}
                    onClick={() => update({
                      teamSessionUids: allSelected
                        ? []
                        : Array.from(new Set([...draft.teamSessionUids, ...usableSessions.map(s => s.sessionUid)])),
                    })}
                  >
                    {allSelected ? '清空' : '全选'}
                  </SfButton>
                </div>
              </div>
              <div className="sf-commission-option-list" role="group" aria-label="挑选负责会话列表">
                {visibleSessions.map(session => {
                  const usable = sessionDeliverable(session);
                  const checked = draft.teamSessionUids.includes(session.sessionUid);
                  const reason = sessionUnavailableReason(session);
                  return (
                    <label
                      key={session.sessionUid}
                      className="sf-commission-option"
                      data-checked={checked}
                      data-disabled={!usable || locked}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={locked || !usable}
                        onChange={event => toggleSession(session, event.target.checked)}
                      />
                      {avatarNode(session)}
                      <span className="sf-commission-option-main">
                        <span className="sf-commission-option-head">
                          <span className="sf-commission-option-name">{sessionDisplayLabel(session)}</span>
                          <span className="sf-commission-role">{sessionRoleText(session)}</span>
                        </span>
                        <span className="sf-commission-option-meta">
                          {session.streamName && <span>{session.streamName}</span>}
                          {reason && <span className="sf-commission-session-unavailable">{reason}</span>}
                        </span>
                      </span>
                    </label>
                  );
                })}
                {visibleSessions.length === 0 && (
                  <div className="sf-commission-empty">
                    <p className="sf-commission-hint">{sortedSessions.length === 0 ? '暂无可选负责会话' : '没有匹配的会话。'}</p>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              {candidateLoading ? (
                <div className="sf-commission-loading">
                  <SfLoading variant="inline" label="正在读取可绑定的会话…" />
                </div>
              ) : candidateError ? (
                <div className="sf-commission-alert" role="alert">
                  <span className="sf-commission-grow">{candidateError}</span>
                  <SfButton variant="secondary" size="sm" onClick={() => { void loadCandidates(); }}>重试</SfButton>
                </div>
              ) : !candidates?.length ? (
                <div className="sf-commission-empty">
                  <p className="sf-commission-hint">暂无可绑定的会话</p>
                  {onNewSession && (
                    <SfButton
                      variant="secondary"
                      size="sm"
                      icon={<SfPlusIcon size={16} />}
                      disabled={locked || newSessionDisabled}
                      onClick={handleNewSession}
                    >
                      新建会话
                    </SfButton>
                  )}
                </div>
              ) : (
                <>
                  <div className="sf-commission-subtools">
                    <SfInput
                      className="sf-commission-input"
                      type="search"
                      aria-label="搜索可绑定会话"
                      placeholder="搜索会话名称或目录"
                      value={candidateQuery}
                      disabled={binding}
                      onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
                      onChange={event => setCandidateQuery(event.target.value)}
                    />
                    <div className="sf-commission-subbar">
                      <span className="sf-commission-note">已选 {candidateIds.length} 个</span>
                      <SfButton
                        variant="secondary"
                        size="sm"
                        disabled={binding || filteredCandidates.length === 0}
                        onClick={() => {
                          if (candidateAllSelected) {
                            const visibleIds = new Set(filteredCandidates.map(c => c.hostSessionId));
                            setCandidateIds(candidateIds.filter(id => !visibleIds.has(id)));
                          } else {
                            setCandidateIds(Array.from(new Set([...candidateIds, ...filteredCandidates.map(c => c.hostSessionId)])));
                          }
                        }}
                      >
                        {candidateAllSelected ? '清空' : '全选'}
                      </SfButton>
                    </div>
                  </div>
                  <div className="sf-commission-option-list" role="group" aria-label="可绑定会话列表">
                    {filteredCandidates.map(candidate => (
                      <label
                        key={candidate.hostSessionId}
                        className="sf-commission-option sf-commission-candidate"
                        data-checked={candidateIds.includes(candidate.hostSessionId)}
                      >
                        <input
                          type="checkbox"
                          disabled={binding}
                          checked={candidateIds.includes(candidate.hostSessionId)}
                          onChange={event => setCandidateIds(event.target.checked
                            ? [...candidateIds, candidate.hostSessionId]
                            : candidateIds.filter(id => id !== candidate.hostSessionId))}
                        />
                        <span className="sf-commission-option-main">
                          <span className="sf-commission-option-name">{candidate.title}</span>
                          {candidate.cwd && <span className="sf-commission-candidate-cwd">{candidate.cwd}</span>}
                        </span>
                      </label>
                    ))}
                    {filteredCandidates.length === 0 && (
                      <div className="sf-commission-empty">
                        <p className="sf-commission-hint">没有匹配的会话。</p>
                      </div>
                    )}
                  </div>
                </>
              )}
              {bindError && <div className="sf-commission-alert" role="alert">{bindError}</div>}
            </>
          )}
        </div>
      </SfDialog>
    </div>
  );
}

/** 供外层在草稿变化时创建归一化草稿（避免直接拼对象漏字段）。 */
export { createCommissionDraft };
