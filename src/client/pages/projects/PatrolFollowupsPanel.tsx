/**
 * Patrol reminders & follow-up workbench (`PatrolFollowupsPanel`).
 *
 * Self-contained replacement for the old passive "巡检与风险提醒" card:
 * - loads GET /projects/:key/patrol-followups?status=all on mount and polls it
 *   (default every 4s, paused while the tab is hidden; unmount cleans up);
 * - keeps the last good view when a refresh fails (error is shown inline);
 * - lets the Owner create / urge / re-urge follow-ups, batch-urge all current
 *   reminders, read the leader's goalRef / explanation, copy message/thread ids,
 *   and close a follow-up with a reason + optional note;
 * - exposes backend error codes verbatim (409 REMINDER_STALE / FOLLOWUP_CLOSED /
 *   NO_ASSIGNEE, 429 URGE_COOLDOWN / URGE_LIMIT, 403 OWNER_REQUIRED …).
 *
 * Owner-only writes go through the v3.1 client API in `src/client/api.ts`.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  closePatrolFollowup,
  createPatrolFollowup,
  createPatrolFollowupsBatch,
  listPatrolFollowups,
  urgePatrolFollowup,
  type PatrolCloseReasonDto,
  type PatrolFollowupBatchResultDto,
  type PatrolFollowupCloseInputDto,
  type PatrolFollowupDto,
  type PatrolFollowupsViewDto,
  type PatrolReminderDto,
} from "../../api.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Glyph } from "../../components/Icons.tsx";
import { Badge, CoordTag, CopyButton, ErrorBanner, StatusDot } from "../../components/Primitives.tsx";
import { usePolling } from "../../hooks/usePolling.ts";
import {
  PATROL_CLOSE_REASON_OPTIONS,
  PATROL_URGE_POLICY_TEXT,
  assigneeLabel,
  buildPatrolRows,
  closeReasonLabel,
  defaultCloseReason,
  deliveryStatusLabel,
  followupAssigneeLabel,
  formatPatrolTime,
  patrolGoalRefDisplay,
  patrolFollowupStatusMeta,
  patrolKindMeta,
  selectOrphanActiveFollowups,
  shortPatrolText,
  visiblePatrolReminders,
  type PatrolReminderRow,
} from "./patrolView.ts";

export interface PatrolFollowupsPanelError {
  readonly code: string;
  readonly message: string;
}

export interface PatrolFollowupsPanelProps {
  readonly projectKey: string;
  readonly onNotice: (msg: string) => void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  /** Called after a successful mutation + list refresh so the page can refresh detail/roster. */
  readonly onChanged?: () => Promise<void> | void;
  /** Background poll interval in ms (default 4000); `0` disables polling (mount/action refresh still runs). */
  readonly pollMs?: number;
  /** When true the panel drops its own `.sf-glass` card shell (embed inside an existing card). */
  readonly embedded?: boolean;
}

interface PatrolActionError extends PatrolFollowupsPanelError {
  readonly scope: string;
}

type LoadMode = "manual" | "poll" | "after";

type LoadOutcome =
  | { readonly ok: true; readonly data: PatrolFollowupsViewDto }
  | { readonly ok: false; readonly error: PatrolFollowupsPanelError };

const DEFAULT_POLL_MS = 4000;

function thrownMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function fetchPatrolView(projectKey: string): Promise<LoadOutcome> {
  try {
    const res = await listPatrolFollowups(projectKey, "all");
    if (res.ok) return { ok: true, data: res.data };
    return { ok: false, error: { code: res.code, message: res.message } };
  } catch (err) {
    return { ok: false, error: { code: "PATROL_FOLLOWUPS_LOAD_FAILED", message: thrownMessage(err) } };
  }
}

const PATROL_PANEL_CSS = `
.sf-patrol-panel { min-width:0; container-type:inline-size; }
.sf-patrol-panel.sf-glass { overflow:hidden; }
.sf-patrol-panel [hidden] { display:none !important; }
.sf-patrol-panel .sf-patrol-head { align-items:flex-start; gap:8px 12px; }
.sf-patrol-panel .sf-patrol-headmain { display:flex; flex-direction:column; gap:4px; min-width:0; flex:1 1 260px; }
.sf-patrol-panel .sf-patrol-title { display:flex; align-items:center; gap:7px; flex-wrap:wrap; min-width:0; }
.sf-patrol-panel .sf-patrol-desc { font-size:12px; color:var(--sf-ink-3); line-height:1.55; overflow-wrap:anywhere; }
.sf-patrol-panel .sf-patrol-actions { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
.sf-patrol-panel .sf-patrol-body { padding:8px 11px 11px; display:flex; flex-direction:column; gap:8px; min-width:0; }
.sf-patrol-panel .sf-patrol-body > * { min-width:0; }
.sf-patrol-panel .sf-patrol-row { border-left:2.5px solid var(--sf-zone-accent); background:var(--sf-surface-subtle); border-radius:0 var(--sf-r-ctrl) var(--sf-r-ctrl) 0; padding:9px 11px; display:flex; flex-direction:column; gap:7px; min-width:0; }
.sf-patrol-panel .sf-patrol-row[data-kind="scope_overlap"] { border-left-color:var(--sf-danger); }
.sf-patrol-panel .sf-patrol-row[data-kind="patrol_alert"] { border-left-color:var(--sf-warn); }
.sf-patrol-panel .sf-patrol-rowhead { display:flex; align-items:flex-start; justify-content:space-between; gap:6px 10px; flex-wrap:wrap; min-width:0; }
.sf-patrol-panel .sf-patrol-rowline { display:flex; align-items:center; gap:6px; flex-wrap:wrap; min-width:0; flex:1 1 180px; }
.sf-patrol-panel .sf-patrol-summary { font-size:13px; font-weight:500; color:var(--sf-ink); overflow-wrap:anywhere; line-height:1.55; min-width:0; }
.sf-patrol-panel .sf-patrol-muted { font-size:12px; color:var(--sf-ink-3); overflow-wrap:anywhere; line-height:1.5; }
.sf-patrol-panel .sf-patrol-detail { border-top:1px dashed var(--sf-hairline); padding-top:8px; display:flex; flex-direction:column; gap:6px; min-width:0; }
.sf-patrol-panel .sf-patrol-meta { display:flex; flex-wrap:wrap; gap:4px 14px; font-size:12px; color:var(--sf-ink-2); line-height:1.6; }
.sf-patrol-panel .sf-patrol-meta b { font-weight:600; color:var(--sf-ink); }
.sf-patrol-panel .sf-patrol-box { border:1px solid var(--sf-hairline); border-radius:var(--sf-r-ctrl); padding:7px 9px; background:var(--sf-surface); display:flex; flex-direction:column; gap:4px; min-width:0; }
.sf-patrol-panel .sf-patrol-quote { margin:0; font-size:13px; line-height:1.65; color:var(--sf-ink); white-space:pre-wrap; overflow-wrap:anywhere; }
.sf-patrol-panel .sf-patrol-idrow { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:12px; color:var(--sf-ink-3); min-width:0; }
.sf-patrol-panel .sf-patrol-code { font-family:var(--sf-font-mono); font-size:11px; color:var(--sf-ink-2); overflow-wrap:anywhere; word-break:break-all; }
.sf-patrol-panel .sf-patrol-warn { font-size:12px; color:var(--sf-warn); overflow-wrap:anywhere; line-height:1.5; }
.sf-patrol-panel .sf-patrol-answer { display:flex; flex-wrap:wrap; gap:6px; align-items:center; justify-content:flex-end; }
.sf-patrol-panel .sf-patrol-closeform { border-top:1px dashed var(--sf-hairline); padding-top:8px; display:flex; flex-direction:column; gap:6px; min-width:0; }
.sf-patrol-panel .sf-patrol-radios { display:flex; flex-wrap:wrap; gap:6px 12px; align-items:center; }
.sf-patrol-panel .sf-patrol-radio { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--sf-ink); cursor:pointer; }
.sf-patrol-panel .sf-patrol-batch { border:1px solid var(--sf-hairline); border-radius:var(--sf-r-ctrl); padding:8px 10px; background:var(--sf-surface-subtle); font-size:12px; display:flex; flex-direction:column; gap:4px; min-width:0; overflow-wrap:anywhere; }
.sf-patrol-panel .sf-patrol-live { font-size:11px; color:var(--sf-ink-3); line-height:1.5; min-height:16px; overflow-wrap:anywhere; }
.sf-patrol-panel .sf-patrol-empty { padding:12px 6px; text-align:center; font-size:12px; color:var(--sf-ink-3); line-height:1.6; }
.sf-patrol-panel button:focus-visible, .sf-patrol-panel summary:focus-visible, .sf-patrol-panel input:focus-visible, .sf-patrol-panel textarea:focus-visible { outline:2px solid var(--sf-zone-accent); outline-offset:1px; }
@container (max-width: 520px) {
  .sf-patrol-panel .sf-patrol-head { padding:10px 11px; }
  .sf-patrol-panel .sf-patrol-body { padding:8px 8px 10px; }
  .sf-patrol-panel .sf-patrol-answer { justify-content:flex-start; }
  .sf-patrol-panel .sf-patrol-row { padding:8px 9px; }
}
`;

export function PatrolFollowupsPanel(props: PatrolFollowupsPanelProps): ReactNode {
  const { projectKey, embedded = false, pollMs: pollMsProp } = props;
  const pollMs = pollMsProp ?? DEFAULT_POLL_MS;
  const bodyId = useId();

  const [view, setView] = useState<PatrolFollowupsViewDto | null>(null);
  const [hasLoaded, setHasLoaded] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<PatrolFollowupsPanelError | null>(null);
  const [actionError, setActionError] = useState<PatrolActionError | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<boolean>(false);
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(null);
  const [batchResult, setBatchResult] = useState<PatrolFollowupBatchResultDto | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [closeReason, setCloseReason] = useState<PatrolCloseReasonDto>("dismissed");
  const [closeNote, setCloseNote] = useState<string>("");

  // Latest props / async guards. Notification callbacks must not go stale in polling closures.
  const propsRef = useRef(props);
  propsRef.current = props;
  const viewRef = useRef<PatrolFollowupsViewDto | null>(null);
  const busyRef = useRef<string | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const seqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Initial load + full reset whenever the selected project changes. Unmount cancels state writes.
  useEffect(() => {
    seqRef.current += 1;
    const seq = seqRef.current;
    let cancelled = false;

    inFlightRef.current = true;
    busyRef.current = null;
    viewRef.current = null;
    setView(null);
    setHasLoaded(false);
    setRefreshing(true);
    setBusy(null);
    setLoadError(null);
    setActionError(null);
    setLastLoadedAt(null);
    setBatchResult(null);
    setClosingId(null);
    setCloseReason("dismissed");
    setCloseNote("");

    if (!projectKey) {
      inFlightRef.current = false;
      setRefreshing(false);
      setHasLoaded(true);
      return;
    }

    void (async () => {
      const outcome = await fetchPatrolView(projectKey);
      if (cancelled || !mountedRef.current || seq !== seqRef.current) return;
      inFlightRef.current = false;
      setHasLoaded(true);
      setRefreshing(false);
      if (outcome.ok) {
        viewRef.current = outcome.data;
        setView(outcome.data);
        setLastLoadedAt(outcome.data.generatedAt);
        setLoadError(null);
      } else {
        setLoadError(outcome.error);
        propsRef.current.onError(outcome.error);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [projectKey]);

  const runLoad = useCallback(async (mode: LoadMode): Promise<PatrolFollowupsViewDto | null> => {
    const key = propsRef.current.projectKey;
    if (!key) return null;
    // Polls never overtake manual/action work or each other. Manual refresh overrides a silent poll.
    if (mode === "poll" && (inFlightRef.current || busyRef.current !== null)) return null;
    if (mode === "manual" && busyRef.current !== null) return null;
    if (mode !== "after" && typeof document !== "undefined" && document.hidden && mode === "poll") return null;

    const seq = ++seqRef.current;
    inFlightRef.current = true;
    if (mode !== "poll" && mountedRef.current) setRefreshing(true);

    const outcome = await fetchPatrolView(key);
    if (!mountedRef.current || seq !== seqRef.current) return null;

    inFlightRef.current = false;
    setRefreshing(false);
    if (outcome.ok) {
      viewRef.current = outcome.data;
      setView(outcome.data);
      setLastLoadedAt(outcome.data.generatedAt);
      setLoadError(null);
      return outcome.data;
    }
    setLoadError(outcome.error);
    // Silent polls only update the inline strip; user-triggered loads also raise the page feedback.
    if (mode !== "poll" || viewRef.current === null) propsRef.current.onError(outcome.error);
    return null;
  }, []);

  usePolling(
    () => {
      if (busyRef.current !== null) return;
      return runLoad("poll").then(() => undefined);
    },
    {
      enabled: Boolean(projectKey) && pollMs > 0,
      intervalMs: pollMs > 0 ? pollMs : 0,
      immediate: false,
      pauseWhenHidden: true,
    },
  );

  const rows = useMemo(() => (view ? buildPatrolRows(view) : []), [view]);
  const visibleReminders = useMemo(() => (view ? visiblePatrolReminders(view) : []), [view]);
  const orphanFollowups = useMemo(() => (view ? selectOrphanActiveFollowups(view) : []), [view]);

  const activeCount = view?.activeCount ?? 0;
  const reminderCount = visibleReminders.length;
  const initialLoading = !hasLoaded && view === null;

  const reportActionError = useCallback((scope: string, code: string, message: string): void => {
    if (!mountedRef.current) return;
    setActionError({ scope, code, message });
    propsRef.current.onError({ code, message });
  }, []);

  const finishMutation = useCallback(
    async (notice: string): Promise<void> => {
      if (!mountedRef.current) return;
      propsRef.current.onNotice(notice);
      await runLoad("after");
      if (!mountedRef.current) return;
      try {
        await propsRef.current.onChanged?.();
      } catch (err) {
        if (mountedRef.current) {
          propsRef.current.onError({
            code: "PATROL_ON_CHANGED_FAILED",
            message: `操作已生效，但页面刷新失败：${thrownMessage(err)}`,
          });
        }
      }
    },
    [runLoad],
  );

  const handleRefresh = (): void => {
    if (busyRef.current !== null) return;
    void runLoad("manual");
  };

  const handleBatch = async (): Promise<void> => {
    const key = propsRef.current.projectKey;
    if (!key || busyRef.current !== null) return;
    const token = "batch";
    busyRef.current = token;
    setBusy(token);
    setActionError(null);
    setBatchResult(null);
    try {
      const res = await createPatrolFollowupsBatch(key, { all: true });
      if (!mountedRef.current || propsRef.current.projectKey !== key) return;
      if (!res.ok) {
        reportActionError(token, res.code, res.message);
        return;
      }
      setBatchResult(res.data);
      const summary = `批量催办完成：新建 ${res.data.createdCount} 项，已存在 ${res.data.dedupedCount} 项，失败 ${res.data.failedCount} 项`;
      await finishMutation(res.data.failedCount > 0 ? `${summary}（失败原因见结果列表）` : summary);
    } catch (err) {
      if (mountedRef.current && propsRef.current.projectKey === key) {
        reportActionError(token, "PATROL_BATCH_FAILED", thrownMessage(err));
      }
    } finally {
      if (propsRef.current.projectKey === key) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  const handleCreate = async (reminder: PatrolReminderDto): Promise<void> => {
    const key = propsRef.current.projectKey;
    if (!key || busyRef.current !== null) return;
    const token = `create:${reminder.reminderKey}`;
    busyRef.current = token;
    setBusy(token);
    setActionError(null);
    try {
      const res = await createPatrolFollowup(key, reminder.reminderKey);
      if (!mountedRef.current || propsRef.current.projectKey !== key) return;
      if (!res.ok) {
        const stale = res.code === "REMINDER_STALE";
        reportActionError(token, res.code, stale ? `${res.message}（正在刷新列表）` : res.message);
        if (stale) await runLoad("after");
        return;
      }
      const label = `${reminder.streamName ? `${reminder.streamName}：` : ""}${shortPatrolText(reminder.summary, 36)}`;
      await finishMutation(
        res.data.deduped ? "该提醒已有进行中的催办项，无需重复发起" : `已发起催办：${label}`,
      );
    } catch (err) {
      if (mountedRef.current && propsRef.current.projectKey === key) {
        reportActionError(token, "PATROL_FOLLOWUP_CREATE_FAILED", thrownMessage(err));
      }
    } finally {
      if (propsRef.current.projectKey === key) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  const handleUrge = async (followup: PatrolFollowupDto): Promise<void> => {
    const key = propsRef.current.projectKey;
    if (!key || busyRef.current !== null) return;
    const token = `urge:${followup.followupId}`;
    busyRef.current = token;
    setBusy(token);
    setActionError(null);
    try {
      const res = await urgePatrolFollowup(key, followup.followupId);
      if (!mountedRef.current || propsRef.current.projectKey !== key) return;
      if (!res.ok) {
        reportActionError(token, res.code, res.message);
        if (res.code === "FOLLOWUP_CLOSED" || res.code === "FOLLOWUP_NOT_FOUND") await runLoad("after");
        return;
      }
      const next = res.data.followup;
      const delivery = deliveryStatusLabel(next.lastDeliveryStatus);
      const tail = next.lastError ? `；${shortPatrolText(next.lastError, 80)}` : "";
      await finishMutation(`已发起第 ${next.urgeCount} 次催办：${delivery}${tail}`);
    } catch (err) {
      if (mountedRef.current && propsRef.current.projectKey === key) {
        reportActionError(token, "PATROL_FOLLOWUP_URGE_FAILED", thrownMessage(err));
      }
    } finally {
      if (propsRef.current.projectKey === key) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  const beginClose = (followup: PatrolFollowupDto): void => {
    if (busyRef.current !== null) return;
    setActionError(null);
    setClosingId(followup.followupId);
    setCloseReason(defaultCloseReason(followup.status));
    setCloseNote("");
  };

  const cancelClose = (): void => {
    if (busyRef.current !== null) return;
    setClosingId(null);
    setCloseNote("");
  };

  const handleClose = async (followup: PatrolFollowupDto): Promise<void> => {
    const key = propsRef.current.projectKey;
    if (!key || busyRef.current !== null) return;
    const token = `close:${followup.followupId}`;
    const reason = closeReason;
    const note = closeNote.trim();
    busyRef.current = token;
    setBusy(token);
    setActionError(null);
    try {
      const input: PatrolFollowupCloseInputDto = note ? { reason, note } : { reason };
      const res = await closePatrolFollowup(key, followup.followupId, input);
      if (!mountedRef.current || propsRef.current.projectKey !== key) return;
      if (!res.ok) {
        reportActionError(token, res.code, res.message);
        if (res.code === "FOLLOWUP_CLOSED" || res.code === "FOLLOWUP_NOT_FOUND") {
          setClosingId(null);
          await runLoad("after");
        }
        return;
      }
      const closed = res.data.followup;
      setClosingId(null);
      setCloseNote("");
      setCloseReason("dismissed");
      await finishMutation(`已关闭待办：${closeReasonLabel(closed.closeReason ?? reason)}`);
    } catch (err) {
      if (mountedRef.current && propsRef.current.projectKey === key) {
        reportActionError(token, "PATROL_FOLLOWUP_CLOSE_FAILED", thrownMessage(err));
      }
    } finally {
      if (propsRef.current.projectKey === key) {
        busyRef.current = null;
        if (mountedRef.current) setBusy(null);
      }
    }
  };

  const renderActionError = (error: PatrolActionError): ReactNode => (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 8,
        flexWrap: "wrap",
        padding: "6px 9px",
        borderRadius: 6,
        background: "var(--sf-danger-soft)",
        border: "1px solid var(--sf-danger-border)",
        color: "var(--sf-danger)",
        fontSize: 12,
        lineHeight: 1.55,
        overflowWrap: "anywhere",
      }}
    >
      <div style={{ minWidth: 0, flex: "1 1 180px" }}>
        {error.message}
      </div>
      <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setActionError(null)}>
        知道了
      </button>
    </div>
  );

  const renderFollowupBlock = (followup: PatrolFollowupDto, errorScopes: readonly string[]): ReactNode => {
    const meta = patrolFollowupStatusMeta(followup.status, followup.goalRef);
    const goal = patrolGoalRefDisplay(followup.goalRef);
    const isClosing = closingId === followup.followupId;
    const urgeToken = `urge:${followup.followupId}`;
    const closeToken = `close:${followup.followupId}`;
    const error = actionError && errorScopes.includes(actionError.scope) ? actionError : null;
    return (
      <div className="sf-patrol-detail">
        {meta.hint && <div className="sf-patrol-muted">{meta.hint}</div>}
        <div className="sf-patrol-meta">
          <span>
            负责人：<b>{followupAssigneeLabel(followup)}</b>
          </span>
          <span>
            催办次数：<b>{followup.urgeCount}</b>
          </span>
          <span>
            最近催办：<b>{formatPatrolTime(followup.lastUrgedAt)}</b>
          </span>
          <span>
            发送状态：<b>{deliveryStatusLabel(followup.lastDeliveryStatus)}</b>
          </span>
          <span>创建：{formatPatrolTime(followup.createdAt)}</span>
        </div>
        {followup.lastError && <div className="sf-patrol-warn">发送错误：{followup.lastError}</div>}
        {goal && (
          <div className="sf-patrol-box">
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Badge tone={goal.badgeTone}>{goal.badge}</Badge>
              <span style={{ fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>{goal.title}</span>
            </div>
            <div className="sf-patrol-muted">{goal.detail}</div>
          </div>
        )}
        {followup.explanation.trim() && (
          <div className="sf-patrol-box">
            <div className="sf-patrol-muted" style={{ fontWeight: 600 }}>
              负责人说明
            </div>
            <p className="sf-patrol-quote">{followup.explanation}</p>
          </div>
        )}
        {(followup.threadId || followup.responseMessageId) && (
          <div className="sf-patrol-box">
            <div className="sf-patrol-muted">关联讨论串与回复消息</div>
            {followup.threadId && (
              <div className="sf-patrol-idrow">
                <span>讨论串</span>
                <code className="sf-patrol-code">{followup.threadId}</code>
                <CopyButton
                  text={followup.threadId}
                  label="复制讨论串编号"
                  copiedLabel="已复制"
                  style={{ minHeight: 24, padding: "1px 6px", fontSize: 11 }}
                />
              </div>
            )}
            {followup.responseMessageId && (
              <div className="sf-patrol-idrow">
                <span>回复消息</span>
                <code className="sf-patrol-code">{followup.responseMessageId}</code>
                <CopyButton
                  text={followup.responseMessageId}
                  label="复制消息编号"
                  copiedLabel="已复制"
                  style={{ minHeight: 24, padding: "1px 6px", fontSize: 11 }}
                />
              </div>
            )}
          </div>
        )}
        {isClosing ? (
          <div className="sf-patrol-closeform">
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink)" }}>关闭待办 · 选择原因</div>
            <div className="sf-patrol-radios" role="radiogroup" aria-label="关闭待办原因">
              {PATROL_CLOSE_REASON_OPTIONS.map((opt) => (
                <label key={opt.value} className="sf-patrol-radio">
                  <input
                    type="radio"
                    name={`patrol-close-${followup.followupId}`}
                    value={opt.value}
                    checked={closeReason === opt.value}
                    onChange={() => setCloseReason(opt.value)}
                    disabled={busy === closeToken}
                  />
                  {opt.label}
                </label>
              ))}
            </div>
            <textarea
              className="sf-textarea"
              aria-label="关闭备注（可选）"
              placeholder="备注（可选）：例如已与负责人确认，将在下一周期补充目标……"
              value={closeNote}
              onChange={(e) => setCloseNote(e.target.value)}
              maxLength={500}
              rows={2}
              disabled={busy === closeToken}
              style={{ fontSize: 12, padding: "5px 8px", minHeight: 0 }}
            />
            <div className="sf-patrol-answer">
              <button
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                onClick={cancelClose}
                disabled={busy === closeToken}
              >
                取消
              </button>
              <button
                type="button"
                className="sf-btn sf-btn-primary sf-btn-sm"
                onClick={() => void handleClose(followup)}
                disabled={busy !== null || refreshing}
              >
                <BusyLabel busy={busy === closeToken} pending="关闭中…">
                  确认关闭
                </BusyLabel>
              </button>
            </div>
          </div>
        ) : (
          <div className="sf-patrol-answer">
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              onClick={() => void handleUrge(followup)}
              disabled={busy !== null || refreshing}
              title={PATROL_URGE_POLICY_TEXT}
            >
              <Glyph name="send" size={13} />
              <BusyLabel busy={busy === urgeToken} pending="催办中…">
                {followup.status === "pending" ? "重试发送" : "再次催办"}
              </BusyLabel>
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm sf-btn-ghost"
              onClick={() => beginClose(followup)}
              disabled={busy !== null || refreshing}
              aria-expanded={isClosing}
            >
              关闭待办
            </button>
          </div>
        )}
        {error && renderActionError(error)}
      </div>
    );
  };

  const renderReminderRow = (row: PatrolReminderRow): ReactNode => {
    const { reminder, followup } = row;
    const kind = patrolKindMeta(reminder.kind);
    const status = row.activeStatus ? patrolFollowupStatusMeta(row.activeStatus, followup?.goalRef ?? null) : null;
    const createToken = `create:${reminder.reminderKey}`;
    const detailPending = !followup && row.activeFollowupId !== null;
    const rowError =
      actionError &&
      (actionError.scope === createToken ||
        (followup !== null &&
          (actionError.scope === `urge:${followup.followupId}` || actionError.scope === `close:${followup.followupId}`)))
        ? actionError
        : null;
    return (
      <div key={reminder.reminderKey} className="sf-patrol-row" data-kind={reminder.kind}>
        <div className="sf-patrol-rowhead">
          <div className="sf-patrol-rowline">
            <Badge tone={kind.tone}>{kind.label}</Badge>
            {reminder.streamName && (
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)", overflowWrap: "anywhere" }}>
                {reminder.streamName}
              </span>
            )}
            <span className="sf-patrol-summary">{reminder.summary}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            {status ? <Badge tone={status.tone}>{status.label}</Badge> : <Badge tone="neutral">未催办</Badge>}
          </div>
        </div>
        {followup ? (
          renderFollowupBlock(followup, [`urge:${followup.followupId}`, `close:${followup.followupId}`])
        ) : (
          <>
            <div className="sf-patrol-rowhead" style={{ alignItems: "center" }}>
              <span className="sf-patrol-muted" style={{ flex: "1 1 180px", minWidth: 0 }}>
                {detailPending ? (
                  "已有进行中的催办，请刷新查看详情。"
                ) : reminder.assignee ? (
                  `催办对象：${assigneeLabel(reminder.assignee)}`
                ) : (
                  "暂无负责人，请先指派负责人或项目经理"
                )}
              </span>
              <div className="sf-patrol-answer">
                {detailPending ? (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    onClick={handleRefresh}
                    disabled={busy !== null || refreshing}
                  >
                    <Glyph name="refresh" size={13} />
                    <BusyLabel busy={refreshing} pending="刷新中…">
                      刷新
                    </BusyLabel>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="sf-btn sf-btn-sm"
                    onClick={() => void handleCreate(reminder)}
                    disabled={busy !== null || refreshing}
                    title={
                      reminder.assignee
                        ? `向 ${assigneeLabel(reminder.assignee)} 发起催办`
                        : "请先指派负责人或项目经理"
                    }
                  >
                    <Glyph name="send" size={13} />
                    <BusyLabel busy={busy === createToken} pending="催办中…">
                      催办
                    </BusyLabel>
                  </button>
                )}
              </div>
            </div>
            {rowError && renderActionError(rowError)}
          </>
        )}
      </div>
    );
  };

  const liveText = initialLoading
    ? "正在加载巡检提醒…"
    : refreshing
      ? "正在刷新巡检提醒…"
      : lastLoadedAt
        ? `更新于 ${formatPatrolTime(lastLoadedAt)}`
        : "";
  const batchFailed = batchResult ? batchResult.items.filter((item) => !item.ok) : [];

  return (
    <section
      className={`sf-patrol-panel${embedded ? "" : " sf-glass"}`}
      aria-label="巡检与风险提醒"
      aria-busy={refreshing || busy !== null}
      style={{ minWidth: 0 }}
    >
      <style>{PATROL_PANEL_CSS}</style>
      <div className="sf-tech-head sf-patrol-head">
        <div className="sf-patrol-headmain">
          <div className="sf-patrol-title">
            <StatusDot tone={activeCount > 0 ? "warn" : "neutral"} />
            <strong style={{ fontSize: 13, fontWeight: 700 }}>巡检与风险提醒</strong>
            {view ? (
              <>
                <CoordTag
                  tone={activeCount > 0 ? "accent" : "neutral"}
                  title={`进行中的催办 ${activeCount} 项`}
                >{`跟进中 ${activeCount}`}</CoordTag>
                <CoordTag title={`当前可操作的巡检提醒 ${reminderCount} 条`}>{`提醒 ${reminderCount}`}</CoordTag>
              </>
            ) : (
              <CoordTag title={hasLoaded ? "尚未加载到巡检数据" : "正在加载"}>
                {hasLoaded ? (loadError ? "加载失败" : "暂无数据") : "加载中…"}
              </CoordTag>
            )}
          </div>
        </div>
        <div className="sf-patrol-actions">
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={handleRefresh}
            disabled={busy !== null || refreshing}
            aria-label="刷新巡检提醒"
          >
            <Glyph name="refresh" size={13} />
            <BusyLabel busy={refreshing} pending="刷新中…">
              刷新
            </BusyLabel>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-sm sf-btn-primary"
            onClick={() => void handleBatch()}
            disabled={busy !== null || refreshing || !view || reminderCount === 0}
            title={
              reminderCount > 0 ? "催办全部未处理的提醒" : "当前没有可催办的巡检提醒"
            }
          >
            <Glyph name="send" size={13} />
            <BusyLabel busy={busy === "batch"} pending="催办中…">
              全部催办
            </BusyLabel>
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            onClick={() => setCollapsed((v) => !v)}
          >
            <Glyph name={collapsed ? "expand" : "compact"} size={13} />
            {collapsed ? "展开" : "全部收起"}
          </button>
        </div>
      </div>

      <div id={bodyId} className="sf-patrol-body" hidden={collapsed}>
        <div className="sf-patrol-live" role="status" aria-live="polite">
          {liveText}
        </div>

        {loadError && view && (
          <ErrorBanner
            inline
            code={loadError.code}
            message={`刷新失败：${loadError.message}`}
            onRetry={handleRefresh}
          />
        )}
        {actionError && actionError.scope === "batch" && renderActionError(actionError)}

        {batchResult && (
          <div className="sf-patrol-batch" role="status" aria-live="polite">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
              <span>
                批量催办结果：新建 <b>{batchResult.createdCount}</b> · 已存在 <b>{batchResult.dedupedCount}</b> · 失败{" "}
                <b>{batchResult.failedCount}</b>
              </span>
              <button
                type="button"
                className="sf-btn sf-btn-ghost sf-btn-sm"
                onClick={() => setBatchResult(null)}
              >
                关闭
              </button>
            </div>
            {batchFailed.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
                {batchFailed.map((item, idx) => (
                  <li key={`${item.reminderKey}-${idx}`} style={{ overflowWrap: "anywhere" }}>
                    {shortPatrolText(item.summary, 60) || "该提醒"}：{item.message ?? "失败"}
                  </li>
                ))}
              </ul>
            )}
            {batchResult.failedCount === 0 && batchResult.createdCount === 0 && batchResult.dedupedCount > 0 && (
              <div className="sf-patrol-muted">提醒均已催办。</div>
            )}
          </div>
        )}

        {initialLoading && (
          <div className="sf-patrol-empty" role="status" aria-live="polite">
            正在加载巡检提醒与催办进度…
          </div>
        )}

        {!initialLoading && !view && loadError && (
          <ErrorBanner
            inline
            code={loadError.code}
            message={loadError.message}
            onRetry={handleRefresh}
          />
        )}
        {!initialLoading && !view && !loadError && (
          <div className="sf-patrol-empty">
            {projectKey ? "加载失败，请刷新重试。" : "尚未选择项目。"}
          </div>
        )}

        {view && (
          <>
            {visibleReminders.length === 0 && (
              <div className="sf-patrol-empty">
                {view.activeCount > 0
                  ? "暂无新提醒，下方仍有跟进中的催办。"
                  : "暂无巡检提醒。"}
              </div>
            )}
            {rows.map((row) => renderReminderRow(row))}

            {orphanFollowups.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
                <div className="sf-patrol-muted" style={{ fontWeight: 600, color: "var(--sf-ink-2)" }}>
                  {`其他进行中的催办（${orphanFollowups.length}）`}
                </div>
                <div className="sf-patrol-muted">
                  对应提醒已消除，可继续跟进或关闭。
                </div>
                {orphanFollowups.map((followup) => {
                  const kind = patrolKindMeta(followup.kind ?? followup.reminderKind);
                  const meta = patrolFollowupStatusMeta(followup.status, followup.goalRef);
                  return (
                    <div key={followup.followupId} className="sf-patrol-row" data-kind={followup.kind}>
                      <div className="sf-patrol-rowhead">
                        <div className="sf-patrol-rowline">
                          <Badge tone={kind.tone}>{kind.label}</Badge>
                          {followup.streamName && (
                            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)", overflowWrap: "anywhere" }}>
                              {followup.streamName}
                            </span>
                          )}
                          <span className="sf-patrol-summary">{followup.summary}</span>
                        </div>
                        <Badge tone={meta.tone}>{meta.label}</Badge>
                      </div>
                      {renderFollowupBlock(followup, [`urge:${followup.followupId}`, `close:${followup.followupId}`])}
                    </div>
                  );
                })}
              </div>
            )}

          </>
        )}
      </div>
    </section>
  );
}
