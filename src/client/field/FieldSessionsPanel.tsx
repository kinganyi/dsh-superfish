/**
 * 现场一级单页 · 会话归属 (`src/client/field/FieldSessionsPanel.tsx`)。
 *
 * 只呈现：本项目有哪些会话在服务（可点名称打开原对话）、当前伙伴 BOT（可直接改派）、
 * 在项目里的角色（项目经理 / 负责人 / 执行成员三枚胶囊直改），以及移出项目、把 DSH 侧栏
 * 尚未归属任何项目的会话添加进来。专注会话、伙伴与岗位角色本职信息。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfSelect } from "../components/ui/index.ts";
import { SfArrowRightIcon, SfPlusIcon, SfRefreshIcon } from "../components/ui/icons.ts";
import { SfLoading } from "../components/SfLoading.tsx";
import type { N1CandidateSession } from "../../shared/stage-n1-contracts.ts";
import {
  bindProjectSessions,
  fieldErrorText,
  listProjectSessions,
  listSessionCandidates,
  unbindProjectSession,
  updateProjectSession,
} from "./fieldApi.ts";
import { ROLE_OPTIONS, roleKeyLabel, splitSessions } from "./fieldModel.ts";
import type {
  FieldSpaceActions,
  N1BotOption,
  N1OutcomeItem,
  N1ProjectDetail,
  N1ProjectSettings,
  N1SessionBinding,
  N1SessionBindingPatch,
} from "./types.ts";

export interface FieldSessionsPatch {
  readonly detail?: N1ProjectDetail;
  readonly sessions?: N1SessionBinding[];
  readonly settings?: N1ProjectSettings;
  readonly outcomes?: N1OutcomeItem[];
}

export interface FieldSessionsPanelProps {
  readonly project: N1ProjectDetail;
  readonly sessions: readonly N1SessionBinding[];
  readonly bots: readonly N1BotOption[];
  readonly initialBotId?: string | null;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onPatchData: (patch: FieldSessionsPatch) => void;
  readonly actions: FieldSpaceActions;
}

type RoleKey = "pm" | "leader" | "worker";

function tailPath(cwd: string): string {
  const parts = (cwd || "").split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return "未记录目录";
  return parts.slice(-2).join("/");
}

export function FieldSessionsPanel(props: FieldSessionsPanelProps): ReactElement {
  const { project, sessions, bots, initialBotId, openSession, actions } = props;

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const onPatchDataRef = useRef(props.onPatchData);
  onPatchDataRef.current = props.onPatchData;

  const { active: activeSessions, archived: archivedSessions } = useMemo(() => splitSessions(sessions), [sessions]);
  const activeStreams = useMemo(() => (project.streams ?? []).filter((s) => s.status === "active"), [project.streams]);

  const rosterSeqRef = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const [listError, setListError] = useState<string | null>(null);

  const refreshRoster = useCallback(
    async (opts?: { readonly silent?: boolean }): Promise<void> => {
      const seq = ++rosterSeqRef.current;
      if (!opts?.silent) {
        setRefreshing(true);
        setListError(null);
      }
      try {
        const fresh = await listProjectSessions(project.id);
        if (seq !== rosterSeqRef.current) return;
        onPatchDataRef.current({ sessions: Array.isArray(fresh) ? fresh : [] });
      } catch (cause) {
        if (seq === rosterSeqRef.current) setListError(fieldErrorText(cause));
      } finally {
        if (seq === rosterSeqRef.current && !opts?.silent) setRefreshing(false);
      }
    },
    [project.id],
  );

  useEffect(() => {
    void refreshRoster({ silent: true });
  }, [refreshRoster]);

  // ── row role / BOT writes ─────────────────────────────────────────────────
  const writeLock = useRef(false);
  const [rowBusyUid, setRowBusyUid] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ uid: string; message: string } | null>(null);
  const [archivedOpen, setArchivedOpen] = useState(false);

  const applyUpdatedSession = useCallback(
    async (updated: N1SessionBinding): Promise<void> => {
      let next = sessionsRef.current.map((s) => (s.sessionUid === updated.sessionUid ? updated : s));
      try {
        const fresh = await listProjectSessions(project.id);
        if (Array.isArray(fresh)) next = fresh;
      } catch {
        // Write already succeeded on the server; keep the server-returned row when list read fails.
      }
      onPatchDataRef.current({ sessions: next });
    },
    [project.id],
  );

  const [streamDialog, setStreamDialog] = useState<{ session: N1SessionBinding; streamId: string } | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [handoverDialog, setHandoverDialog] = useState<N1SessionBinding | null>(null);
  const [handoverError, setHandoverError] = useState<string | null>(null);

  const closeAllDialogs = (): void => {
    setStreamDialog(null);
    setStreamError(null);
    setHandoverDialog(null);
    setHandoverError(null);
    setUnbindTarget(null);
    setUnbindError(null);
    setAddOpen(false);
  };

  async function saveRole(
    session: N1SessionBinding,
    patch: N1SessionBindingPatch,
    fromDialog?: "stream" | "handover",
  ): Promise<void> {
    if (writeLock.current) return;
    writeLock.current = true;
    setRowBusyUid(session.sessionUid);
    setRowError(null);
    setStreamError(null);
    setHandoverError(null);
    try {
      const updated = await updateProjectSession(project.id, session.sessionUid, patch);
      await applyUpdatedSession(updated);
      if (fromDialog === "stream") setStreamDialog(null);
      if (fromDialog === "handover") setHandoverDialog(null);
      actions.setNotice("ok", "角色已更新。");
    } catch (cause) {
      const message = fieldErrorText(cause);
      if (fromDialog === "stream") setStreamError(message);
      else if (fromDialog === "handover") setHandoverError(message);
      else setRowError({ uid: session.sessionUid, message });
    } finally {
      writeLock.current = false;
      setRowBusyUid(null);
    }
  }

  function handleRoleClick(session: N1SessionBinding, role: RoleKey): void {
    if (rowBusyUid !== null || writeLock.current) return;
    if (session.roleKey === role && role !== "leader") return;
    if (role === "leader") {
      if (activeStreams.length === 0) {
        setRowError({ uid: session.sessionUid, message: "还没有可用分组，请先添加分组。" });
        return;
      }
      const streamValid = session.streamId !== null && activeStreams.some((st) => st.streamId === session.streamId);
      if (session.roleKey === "leader" && streamValid) return;
      if (streamValid && session.streamId) {
        void saveRole(session, { role: "leader", streamId: session.streamId });
        return;
      }
      closeAllDialogs();
      setStreamDialog({ session, streamId: activeStreams[0]!.streamId });
      setStreamError(null);
      return;
    }
    if (role === "pm") {
      const otherPm = activeSessions.some((x) => x.roleKey === "pm" && x.sessionUid !== session.sessionUid);
      if (otherPm) {
        closeAllDialogs();
        setHandoverDialog(session);
        setHandoverError(null);
        return;
      }
      void saveRole(session, { role: "pm" });
      return;
    }
    void saveRole(session, { role: "worker" });
  }

  async function handleBotChange(session: N1SessionBinding, nextBotId: string): Promise<void> {
    if (!nextBotId || nextBotId === session.botId || writeLock.current) return;
    writeLock.current = true;
    setRowBusyUid(session.sessionUid);
    setRowError(null);
    try {
      const updated = await updateProjectSession(project.id, session.sessionUid, { botId: nextBotId });
      await applyUpdatedSession(updated);
      actions.setNotice("ok", "伙伴已更新。");
    } catch (cause) {
      setRowError({ uid: session.sessionUid, message: fieldErrorText(cause) });
    } finally {
      writeLock.current = false;
      setRowBusyUid(null);
    }
  }

  // ── unbind confirm dialog ─────────────────────────────────────────────────
  const [unbindTarget, setUnbindTarget] = useState<N1SessionBinding | null>(null);
  const [unbindError, setUnbindError] = useState<string | null>(null);
  const [unbindBusy, setUnbindBusy] = useState(false);

  function openUnbind(session: N1SessionBinding): void {
    closeAllDialogs();
    setUnbindTarget(session);
    setUnbindError(null);
  }

  async function confirmUnbind(): Promise<void> {
    if (!unbindTarget || unbindBusy) return;
    const target = unbindTarget;
    setUnbindBusy(true);
    setUnbindError(null);
    try {
      await unbindProjectSession(project.id, target.sessionUid);
      let next = sessionsRef.current.filter((s) => s.sessionUid !== target.sessionUid);
      try {
        const fresh = await listProjectSessions(project.id);
        if (Array.isArray(fresh)) next = fresh;
      } catch {
        // Unbind already succeeded; keep local removal when follow-up list read fails.
      }
      onPatchDataRef.current({ sessions: next });
      setUnbindTarget(null);
      actions.setNotice("ok", "已移出项目。");
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      setUnbindError(fieldErrorText(cause));
    } finally {
      setUnbindBusy(false);
    }
  }

  // ── add-session dialog (unassigned DSH sessions only) ─────────────────────
  const [addOpen, setAddOpen] = useState(false);
  const [candLoading, setCandLoading] = useState(false);
  const [candidates, setCandidates] = useState<N1CandidateSession[]>([]);
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bindBotId, setBindBotId] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [addBusy, setAddBusy] = useState(false);
  const addLock = useRef(false);
  const candSeqRef = useRef(0);

  const loadCandidates = useCallback(async (): Promise<void> => {
    const seq = ++candSeqRef.current;
    setCandLoading(true);
    setAddError(null);
    try {
      const rows = await listSessionCandidates(project.id);
      if (seq !== candSeqRef.current) return;
      setCandidates(Array.isArray(rows) ? rows : []);
    } catch (cause) {
      if (seq !== candSeqRef.current) return;
      setCandidates([]);
      setAddError(fieldErrorText(cause));
    } finally {
      if (seq === candSeqRef.current) setCandLoading(false);
    }
  }, [project.id]);

  const openAddDialog = useCallback(
    (botOverride?: string | null): void => {
      closeAllDialogs();
      setQuery("");
      setSelectedIds([]);
      setAddError(null);
      const pre = botOverride ?? "";
      setBindBotId(pre && bots.some((b) => b.botId === pre) ? pre : "");
      setAddOpen(true);
      void loadCandidates();
    },
    [bots, loadCandidates],
  );

  useEffect(() => {
    if (!initialBotId) return;
    openAddDialog(initialBotId);
    actions.patchLocal({ prefillBotId: null });
  }, [initialBotId, openAddDialog, actions]);

  async function submitAdd(): Promise<void> {
    if (addLock.current || selectedIds.length === 0) return;
    addLock.current = true;
    setAddBusy(true);
    setAddError(null);
    const chosen = selectedIds.slice();
    const count = chosen.length;
    try {
      await bindProjectSessions(project.id, {
        hostSessionIds: chosen,
        ...(bindBotId ? { botId: bindBotId } : {}),
      });
      let next: N1SessionBinding[] = [...sessionsRef.current];
      try {
        const fresh = await listProjectSessions(project.id);
        if (Array.isArray(fresh)) next = fresh;
      } catch {
        // Bind succeeded; ask page to refresh in background below.
      }
      onPatchDataRef.current({ sessions: next });
      setAddOpen(false);
      setSelectedIds([]);
      setQuery("");
      actions.setNotice("ok", `已加入 ${count} 个会话。`);
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      setAddError(fieldErrorText(cause));
    } finally {
      addLock.current = false;
      setAddBusy(false);
    }
  }

  const term = query.trim().toLowerCase();
  const filteredCandidates = useMemo(() => {
    if (!term) return candidates;
    return candidates.filter(
      (c) => c.title.toLowerCase().includes(term) || (c.cwd ?? "").toLowerCase().includes(term),
    );
  }, [candidates, term]);

  const botAssignOptions = useMemo(
    () => [{ value: "", label: "沿用会话当前伙伴" }, ...bots.map((b) => ({ value: b.botId, label: b.name }))],
    [bots],
  );

  function rowBotOptions(session: N1SessionBinding): { value: string; label: string }[] {
    const opts = bots.map((b) => ({ value: b.botId, label: b.name }));
    if (!session.botId) {
      return [{ value: "", label: session.botName || "未指定伙伴" }, ...opts];
    }
    if (!opts.some((o) => o.value === session.botId)) {
      return [...opts, { value: session.botId, label: session.botName || "当前伙伴" }];
    }
    return opts;
  }

  const renderAvatar = (session: N1SessionBinding): ReactElement => {
    const botOpt = session.botId ? bots.find((b) => b.botId === session.botId) : undefined;
    const avatarUrl = botOpt?.avatarUrl?.trim() || "";
    const label = session.botName || botOpt?.name || "未指定伙伴";
    if (avatarUrl) {
      return <img className="sf-fsa-avatar" src={avatarUrl} alt="" />;
    }
    return (
      <span className="sf-fsa-avatar sf-fsa-avatar-fallback" aria-hidden="true">
        {Array.from(label.trim())[0] ?? "伙"}
      </span>
    );
  };

  const renderRow = (session: N1SessionBinding, archived: boolean): ReactElement => {
    const rowBusy = rowBusyUid === session.sessionUid;
    const title = session.name || "未命名会话";
    const metaText = archived ? "已归档" : session.streamName ? `分组：${session.streamName}` : null;
    const botLabel = session.botName || (session.botId ? bots.find((b) => b.botId === session.botId)?.name : undefined) || "未指定伙伴";
    return (
      <div key={session.sessionUid} className="sf-fsa-item" data-session-row={session.sessionUid}>
        <div className="sf-fsa-row">
          <div className="sf-fsa-session-cell">
            {openSession ? (
              <button
                type="button"
                className="sf-fsa-session-btn"
                title="打开原对话"
                onClick={() => openSession(session.sessionUid)}
              >
                <span>{title}</span>
                <SfArrowRightIcon size={15} strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : (
              <span className="sf-fsa-session-name">{title}</span>
            )}
            {metaText ? <span className="sf-fsa-session-meta">{metaText}</span> : null}
          </div>

          <div className="sf-fsa-bot-cell">
            {renderAvatar(session)}
            {archived ? (
              <span className="sf-fsa-plain-text">{botLabel}</span>
            ) : (
              <div className="sf-fsa-bot-select">
                <SfSelect
                  value={session.botId ?? ""}
                  options={rowBotOptions(session)}
                  ariaLabel={`${title} 的伙伴`}
                  disabled={rowBusy}
                  onChange={(value) => void handleBotChange(session, value)}
                />
              </div>
            )}
          </div>

          {archived ? (
            <div className="sf-fsa-role-cell">
              <span className="sf-fsa-plain-text">{roleKeyLabel(session.roleKey)}</span>
            </div>
          ) : (
            <div
              className="sf-fsa-role-group"
              role="group"
              aria-label={`${title} 的角色`}
              data-sf-cap="roster.assign"
            >
              {ROLE_OPTIONS.map((opt) => {
                const active = session.roleKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    className="sf-fsa-role-chip"
                    data-active={active ? "true" : "false"}
                    aria-pressed={active}
                    disabled={rowBusy}
                    onClick={() => handleRoleClick(session, opt.key)}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          <div className="sf-fsa-actions">
            <SfButton
              size="sm"
              variant="ghost"
              data-sf-cap="roster.retire"
              disabled={rowBusyUid !== null || unbindBusy}
              onClick={() => openUnbind(session)}
            >
              移出项目
            </SfButton>
          </div>
        </div>
        {rowError?.uid === session.sessionUid ? (
          <p className="sf-fsa-row-error" role="alert">
            {rowError.message}
          </p>
        ) : null}
      </div>
    );
  };

  return (
    <section className="sf-fsa-page" aria-label="会话归属" data-testid="field-sessions-panel" data-sf-cap="proj.session.attribution" data-sessions-space={project.id}>
      <div className="sf-fsa-head">
        <div className="sf-fsa-head-text">
          <h2 className="sf-fsa-title">会话归属</h2>
          <span className="sf-fsa-sub">为这个项目服务的会话与角色</span>
        </div>
        <div className="sf-fsa-head-actions">
          <SfButton
            size="sm"
            variant="ghost"
            icon={<SfRefreshIcon size={15} strokeWidth={1.5} />}
            loading={refreshing}
            disabled={refreshing}
            onClick={() => void refreshRoster()}
          >
            刷新
          </SfButton>
          <SfButton
            id="field-sessions-add-open"
            size="sm"
            variant="primary"
            icon={<SfPlusIcon size={16} strokeWidth={1.5} aria-hidden="true" />}
            onClick={() => openAddDialog(initialBotId)}
          >
            添加会话
          </SfButton>
        </div>
      </div>

      {listError ? (
        <div className="sf-fsa-alert" role="alert" data-testid="field-sessions-list-error">
          <span>{listError}</span>
          <SfButton size="sm" variant="secondary" onClick={() => void refreshRoster()}>
            重试
          </SfButton>
        </div>
      ) : null}

      <div className="sf-fsa-list">
        {activeSessions.length === 0 && archivedSessions.length === 0 ? (
          <div className="sf-fsa-empty">
            {refreshing ? (
              <SfLoading variant="inline" label="正在读取会话…" />
            ) : (
              <>
                <span className="sf-fsa-empty-icon" aria-hidden="true">
                  <SfPlusIcon size={20} strokeWidth={1.6} />
                </span>
                <strong className="sf-fsa-empty-title">还没有会话为这个项目服务</strong>
                <SfButton size="sm" variant="primary" onClick={() => openAddDialog()}>
                  添加会话
                </SfButton>
              </>
            )}
          </div>
        ) : (
          activeSessions.map((s) => renderRow(s, false))
        )}

        {archivedSessions.length > 0 ? (
          <div className="sf-fsa-archived">
            <button
              type="button"
              className="sf-fsa-arch-toggle"
              aria-expanded={archivedOpen}
              onClick={() => setArchivedOpen((v) => !v)}
            >
              <span>已归档会话 · {archivedSessions.length}</span>
              <span>{archivedOpen ? "收起" : "展开"}</span>
            </button>
            {archivedOpen ? archivedSessions.map((s) => renderRow(s, true)) : null}
          </div>
        ) : null}
      </div>

      {/* 负责人缺分组时选分组弹窗 */}
      <SfDialog
        open={streamDialog !== null}
        layoutKind="editor"
        title="选择负责分组"
        subtitle={streamDialog ? streamDialog.session.name : undefined}
        width={460}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onRequestClose={() => rowBusyUid === null}
        onClose={() => {
          if (rowBusyUid !== null) return;
          setStreamDialog(null);
          setStreamError(null);
        }}
        footer={
          <>
            <SfButton size="sm" variant="ghost" disabled={rowBusyUid !== null} onClick={() => setStreamDialog(null)}>
              取消
            </SfButton>
            <SfButton
              size="sm"
              variant="primary"
              loading={rowBusyUid !== null}
              disabled={rowBusyUid !== null || !streamDialog?.streamId}
              onClick={() => {
                if (streamDialog) void saveRole(streamDialog.session, { role: "leader", streamId: streamDialog.streamId }, "stream");
              }}
            >
              确认设为负责人
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <div className="sf-field-form-field">
            <span className="sf-field-label">负责分组</span>
            <SfSelect
              ariaLabel="负责分组"
              value={streamDialog?.streamId ?? ""}
              options={activeStreams.map((st) => ({ value: st.streamId, label: st.name }))}
              disabled={rowBusyUid !== null}
              onChange={(value) => setStreamDialog((prev) => (prev ? { ...prev, streamId: value } : prev))}
            />
          </div>
          {streamError ? (
            <div className="sf-field-alert" role="alert">{streamError}</div>
          ) : null}
        </div>
      </SfDialog>

      {/* PM 交接确认弹窗 */}
      <SfDialog
        open={handoverDialog !== null}
        kind="confirm"
        layoutKind="confirm"
        title="交接项目经理"
        width={460}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onRequestClose={() => rowBusyUid === null}
        onClose={() => {
          if (rowBusyUid !== null) return;
          setHandoverDialog(null);
          setHandoverError(null);
        }}
        footer={
          <>
            <SfButton size="sm" variant="ghost" disabled={rowBusyUid !== null} onClick={() => setHandoverDialog(null)}>
              取消
            </SfButton>
            <SfButton
              size="sm"
              variant="primary"
              loading={rowBusyUid !== null}
              disabled={rowBusyUid !== null}
              onClick={() => {
                if (handoverDialog) void saveRole(handoverDialog, { role: "pm", confirmPmHandover: true }, "handover");
              }}
            >
              确认交接
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <p>{handoverDialog ? `把项目经理交接给「${handoverDialog.name}」？` : "确认交接项目经理？"} 现任项目经理将转为执行成员。</p>
          {handoverError ? (
            <div className="sf-field-alert" role="alert">{handoverError}</div>
          ) : null}
        </div>
      </SfDialog>

      {/* 移出项目确认弹窗 */}
      <SfDialog
        open={unbindTarget !== null}
        kind="confirm"
        layoutKind="confirm"
        title="移出项目"
        width={460}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onRequestClose={() => !unbindBusy}
        onClose={() => {
          if (!unbindBusy) {
            setUnbindTarget(null);
            setUnbindError(null);
          }
        }}
        footer={
          <>
            <SfButton size="sm" variant="ghost" disabled={unbindBusy} onClick={() => setUnbindTarget(null)}>
              取消
            </SfButton>
            <SfButton size="sm" variant="danger" loading={unbindBusy} disabled={unbindBusy} onClick={() => void confirmUnbind()}>
              确认移出
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <p>把「{unbindTarget?.name ?? ""}」移出本项目？只是解除归属，不会删除或归档这个会话。</p>
          {unbindError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-sessions-unbind-error">{unbindError}</div>
          ) : null}
        </div>
      </SfDialog>

      {/* 添加会话到项目弹窗 */}
      <SfDialog
        open={addOpen}
        layoutKind="editor"
        title="添加会话到项目"
        subtitle={project.name}
        width={640}
        panelClassName="sf-field-dialog-panel"
        dismissOnBackdrop={false}
        onRequestClose={() => !addBusy}
        onClose={() => {
          if (!addBusy) setAddOpen(false);
        }}
        footer={
          <div className="sf-fsa-foot">
            <span className="sf-fsa-foot-count">已选 {selectedIds.length} 个</span>
            <div className="sf-fsa-foot-actions">
              <SfButton size="sm" variant="ghost" disabled={addBusy} onClick={() => setAddOpen(false)}>
                取消
              </SfButton>
              <SfButton
                id="field-sessions-add-submit"
                size="sm"
                variant="primary"
                loading={addBusy}
                disabled={addBusy || selectedIds.length === 0}
                onClick={() => void submitAdd()}
              >
                加入项目
              </SfButton>
            </div>
          </div>
        }
      >
        <div className="sf-field-dialog-form sf-fsa-add-body">
          <SfInput
            aria-label="搜索会话名称或目录"
            placeholder="搜索会话名称或目录"
            value={query}
            disabled={addBusy}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="sf-fsa-bot-row">
            <span className="sf-fsa-label">指派伙伴</span>
            <div className="sf-fsa-bot-select-wide">
              <SfSelect
                ariaLabel="指派伙伴"
                value={bindBotId}
                options={botAssignOptions}
                disabled={addBusy}
                onChange={setBindBotId}
              />
            </div>
          </div>
          {(term && filteredCandidates.length > 0) || selectedIds.length > 0 ? (
            <div className="sf-fsa-toolbar" style={{ justifyContent: "flex-end" }}>
              <div className="sf-fsa-foot-actions">
                {term && filteredCandidates.length > 0 ? (
                  <SfButton
                    size="sm"
                    variant="ghost"
                    disabled={addBusy}
                    onClick={() =>
                      setSelectedIds((prev) =>
                        Array.from(new Set([...prev, ...filteredCandidates.map((c) => c.hostSessionId)])),
                      )
                    }
                  >
                    全选当前结果
                  </SfButton>
                ) : null}
                {selectedIds.length > 0 ? (
                  <SfButton size="sm" variant="ghost" disabled={addBusy} onClick={() => setSelectedIds([])}>
                    清空
                  </SfButton>
                ) : null}
              </div>
            </div>
          ) : null}
          <p className="sf-fsa-hint">新加入的会话默认为执行成员，加入后可随时改角色。</p>

          {candLoading ? (
            <p className="sf-fsa-hint">正在读取会话…</p>
          ) : candidates.length === 0 ? (
            <p className="sf-fsa-empty-line">侧栏现有会话都已归属，或暂无可添加的会话。</p>
          ) : filteredCandidates.length === 0 ? (
            <p className="sf-fsa-empty-line">没有匹配的会话。</p>
          ) : (
            <div className="sf-fsa-cands" role="group" aria-label="可添加的候选会话">
              {filteredCandidates.map((c) => {
                const checked = selectedIds.includes(c.hostSessionId);
                return (
                  <label key={c.hostSessionId} className="sf-fsa-cand" data-checked={checked ? "true" : "false"}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={addBusy}
                      onChange={() =>
                        setSelectedIds((prev) =>
                          checked ? prev.filter((id) => id !== c.hostSessionId) : [...prev, c.hostSessionId],
                        )
                      }
                    />
                    <span className="sf-fsa-cand-main">
                      <span className="sf-fsa-cand-title">{c.title}</span>
                      <span className="sf-fsa-cand-dir" title={c.cwd}>{tailPath(c.cwd)}</span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          {addError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-sessions-add-error">{addError}</div>
          ) : null}
        </div>
      </SfDialog>
    </section>
  );
}
