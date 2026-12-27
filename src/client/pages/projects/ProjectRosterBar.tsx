import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Project Role Roster & Native Session Launcher Bar (`src/client/pages/projects/ProjectRosterBar.tsx`).
 *
 * v3.1 layout: fixed column order **BOT 名 → 会话名 → 角色 → 操作** aligned with CSS Grid (no ragged
 * pills). Narrow containers degrade to a two-line card grid without changing DOM reading order.
 *  - Session column shows `sessionTitle`; no native session => 「未拉起会话」; bound without title =>
 *    「未命名会话」; status is a small secondary line.
 *  - Role column shows the canonical role only; workstream name is secondary small text; the Agent
 *    preset is demoted to a tooltip.
 *  - Every provisioning entry enforces Bot + session title + role (leader also needs a stream).
 *  - Legacy unbound roster rows are kept and marked, and can only be back-filled one by one with an
 *    explicit session title (never auto-spawned in batch).
 *  - Owner-only BOT rename is available inline on each row with a global-impact explanation.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type BotBriefDto,
  type ProjectMemberRole,
  type ProjectMembershipDto,
  type SessionDto,
  type StreamDto,
} from "../../api.ts";
import { Badge, SfConfirmAction, StatusDot } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { PROJECT_ROLE_META } from "../../i18n-labels.ts";
import { shortHostSessionId } from "../../../domain/session-membership.ts";
import {
  deriveRebindCandidateView,
  deriveRosterRowView,
  deriveSessionBinding,
  describeSeatReplacement,
  findOccupiedSeat,
  sessionOptionHint,
  sessionOptionLabel,
} from "./rosterView.ts";

const ROLE_ORDER: Readonly<Record<ProjectMemberRole, number>> = {
  pm: 0,
  leader: 1,
  worker: 2,
};

const ROLE_OPTIONS: readonly SfSelectOption<ProjectMemberRole | "">[] = [
  { value: "", label: "请选择岗位角色…" },
  { value: "pm", label: "项目经理", hint: "统筹项目，自动加入推进组" },
  { value: "leader", label: "工作线负责人", hint: "负责指定工作线，自动加入推进组" },
  { value: "worker", label: "执行成员", hint: "一线执行岗位 · 可指定工作线" },
];

/** Shown before a second confirmation whenever a rebind replaces the currently bound session. */
export const REBIND_IMPACT_NOTICE =
  "改绑后将更新会话名称。旧会话将退役并归档；岗位的运行位置保留在该席位（若为远程驻点则新会话继承该运行位置）。";

const rosterStyles = `
.sf-roster-wrap { container-type:inline-size; display:flex; flex-direction:column; gap:6px; min-width:0; }
.sf-roster-head, .sf-roster-row { display:grid; grid-template-columns:minmax(100px,.95fr) minmax(150px,1.45fr) minmax(112px,.95fr) auto; grid-template-areas:"bot session role actions"; column-gap:12px; align-items:center; }
.sf-roster-head { padding:0 10px; font-size:11px; letter-spacing:.04em; color:var(--sf-ink-3); font-weight:600; }
.sf-roster-head > span:nth-child(4) { text-align:right; }
.sf-roster-list { display:flex; flex-direction:column; gap:6px; min-width:0; }
.sf-roster-row { padding:9px 10px; border-radius:9px; background:var(--sf-surface-subtle); border:1px solid var(--sf-border); row-gap:6px; min-width:0; }
.sf-roster-row[data-unbound=true] { border-color:var(--sf-warn-border); background:var(--sf-warn-soft); }
.sf-roster-c { min-width:0; }
.sf-roster-bot { grid-area:bot; display:flex; flex-direction:column; align-items:flex-start; gap:2px; }
.sf-roster-botline { display:flex; align-items:center; gap:6px; min-width:0; max-width:100%; }
.sf-roster-botline strong { font-size:13px; color:var(--sf-ink); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; min-width:0; }
.sf-roster-link { border:0; background:none; padding:0; font-size:12px; color:var(--sf-zone-accent); cursor:pointer; text-decoration:underline; text-underline-offset:2px; }
.sf-roster-link:hover { color:var(--sf-ink); }
.sf-roster-session { grid-area:session; display:flex; flex-direction:column; align-items:flex-start; gap:2px; }
.sf-roster-session-title { font-size:13px; font-weight:600; color:var(--sf-ink); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sf-roster-session-code { font-size:11px; color:var(--sf-ink-3); }
.sf-roster-row[data-unbound=true] .sf-roster-session-title { color:var(--sf-warn); }
.sf-roster-status { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:var(--sf-ink-3); max-width:100%; }
.sf-roster-status[data-tone=danger] { color:var(--sf-danger); }
.sf-roster-status[data-tone=warn] { color:var(--sf-warn); }
.sf-roster-role { grid-area:role; display:flex; flex-direction:column; align-items:flex-start; gap:2px; min-width:0; }
.sf-roster-stream { font-size:12px; color:var(--sf-ink-3); max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.sf-roster-actions { grid-area:actions; display:flex; flex-wrap:wrap; gap:4px; justify-content:flex-end; align-items:center; }
.sf-roster-panel { grid-column:1 / -1; display:flex; gap:6px; flex-wrap:wrap; align-items:center; padding:8px 9px; border-radius:8px; background:var(--sf-bg); border:1px solid var(--sf-border); min-width:0; }
.sf-roster-panel input { flex:1; min-width:150px; }
.sf-roster-warn { flex-basis:100%; font-size:12px; color:var(--sf-ink-3); line-height:1.55; }
.sf-roster-replace-warn { color:var(--sf-warn); font-weight:600; }
.sf-roster-assign { display:flex; gap:8px; flex-wrap:wrap; align-items:flex-end; padding:9px 11px; border-radius:9px; background:var(--sf-bg); border:1px solid var(--sf-border); }
.sf-roster-field { display:flex; flex-direction:column; gap:3px; font-size:12px; color:var(--sf-ink-2); min-width:0; }
.sf-roster-field > span { font-weight:600; }
.sf-roster-field input { min-width:180px; }
@container (max-width:600px) {
  .sf-roster-head { display:none; }
  .sf-roster-row { grid-template-columns:minmax(0,1fr) minmax(0,1fr); grid-template-areas:"bot role" "session session" "actions actions"; padding:9px; }
  .sf-roster-actions { justify-content:flex-start; }
  .sf-roster-panel { flex-direction:column; align-items:stretch; }
  .sf-roster-panel input { min-width:0; width:100%; }
}
`;

export function ProjectRosterBar(props: {
  readonly projectKey: string;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly streams: readonly StreamDto[];
  readonly bots: readonly BotBriefDto[];
  readonly sessions?: readonly SessionDto[];
  readonly openSession?: (sessionId: string) => void;
  readonly onChanged: () => Promise<void> | void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  const [assigning, setAssigning] = useState<boolean>(false);
  const [roleDraft, setRoleDraft] = useState<ProjectMemberRole | "">("");
  const [botIdDraft, setBotIdDraft] = useState<string>("");
  const [streamIdDraft, setStreamIdDraft] = useState<string>("");
  const [existingSessionUid, setExistingSessionUid] = useState<string>("");
  const [sessionTitleDraft, setSessionTitleDraft] = useState<string>("");
  const [submittingAssign, setSubmittingAssign] = useState<boolean>(false);
  const [spawnPanelId, setSpawnPanelId] = useState<string | null>(null);
  const [spawnTitleDraft, setSpawnTitleDraft] = useState<string>("");
  const [spawningId, setSpawningId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [rebindId, setRebindId] = useState<string | null>(null);
  const [rebindDraft, setRebindDraft] = useState<string>("");
  const [rebindTitleDraft, setRebindTitleDraft] = useState<string>("");
  const [bindingId, setBindingId] = useState<string | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState<string>("");
  const [renamingBusy, setRenamingBusy] = useState<boolean>(false);

  useEffect(() => {
    setAssigning(false);
    setRoleDraft("");
    setBotIdDraft("");
    setStreamIdDraft("");
    setExistingSessionUid("");
    setSessionTitleDraft("");
    setSubmittingAssign(false);
    setSpawnPanelId(null);
    setSpawnTitleDraft("");
    setSpawningId(null);
    setRemovingId(null);
    setRebindId(null);
    setRebindDraft("");
    setRebindTitleDraft("");
    setBindingId(null);
    setRenameId(null);
    setRenameDraft("");
    setRenamingBusy(false);
  }, [props.projectKey]);

  const sortedActive = useMemo(() => {
    return props.memberships
      .filter((m) => m.status === "active")
      .slice()
      .sort((a, b) => {
        const rd = ROLE_ORDER[a.role] - ROLE_ORDER[b.role];
        if (rd !== 0) return rd;
        return (a.streamName ?? "").localeCompare(b.streamName ?? "", "zh-CN");
      });
  }, [props.memberships]);

  const activeStreams = useMemo(
    () => props.streams.filter((s) => s.status === "active"),
    [props.streams],
  );

  const botOptions: SfSelectOption[] = useMemo(
    () => [
      { value: "", label: "请选择 BOT 成员…" },
      ...props.bots.map((b) => ({
        value: b.botId,
        label: b.isFlagship ? `${b.name}（默认）` : b.name,
      })),
    ],
    [props.bots],
  );

  const sessionsForAssignBot = useMemo(
    () => (botIdDraft ? (props.sessions ?? []).filter((s) => s.botId === botIdDraft) : []),
    [props.sessions, botIdDraft],
  );

  const sessionAssignOptions: readonly SfSelectOption[] = useMemo(() => {
    const base: SfSelectOption[] = [
      { value: "", label: botIdDraft ? "新建会话" : "先选择 BOT 成员" },
    ];
    return [
      ...base,
      ...sessionsForAssignBot.map((s) => {
        const binding = deriveSessionBinding(s.sessionUid, props.memberships);
        return {
          value: s.sessionUid,
          label: sessionOptionLabel(s),
          hint: binding.bound
            ? `${binding.label} · 已绑定其他岗位，不可选 · ${sessionOptionHint(s)}`
            : sessionOptionHint(s, props.memberships),
          disabled: binding.bound,
        };
      }),
    ];
  }, [botIdDraft, sessionsForAssignBot, props.memberships]);

  const streamOptions: SfSelectOption[] = useMemo(() => {
    const base: SfSelectOption[] =
      roleDraft === "leader"
        ? [{ value: "", label: "请选择负责的工作线（必选）…" }]
        : [{ value: "", label: "不限定工作线" }];
    return [
      ...base,
      ...activeStreams.map((s) => ({
        value: s.streamId,
        label: s.name,
        hint: s.leaderBotName ? `当前负责人：${s.leaderBotName}` : "暂无负责人",
      })),
    ];
  }, [activeStreams, roleDraft]);

  const canSubmitAssign =
    Boolean(roleDraft)
    && Boolean(botIdDraft)
    && Boolean(sessionTitleDraft.trim())
    && (roleDraft !== "leader" || Boolean(streamIdDraft))
    && !submittingAssign;

  const slotOccupant = useMemo(
    () => findOccupiedSeat(props.memberships, { role: roleDraft, streamId: streamIdDraft, botId: botIdDraft }),
    [props.memberships, roleDraft, streamIdDraft, botIdDraft],
  );
  const replacementApplies = Boolean(
    slotOccupant && (!existingSessionUid || existingSessionUid !== slotOccupant.sessionUid),
  );

  const handleAssign = async (): Promise<void> => {
    if (!canSubmitAssign || !roleDraft) return;
    const role = roleDraft;
    setSubmittingAssign(true);
    const bindingExisting = existingSessionUid.length > 0;
    const title = sessionTitleDraft.trim();
    const res = await fetchSuperfish<{
      readonly membership?: ProjectMembershipDto;
      readonly sessionTitle?: string | null;
      readonly spawn?: {
        readonly ok: boolean;
        readonly message?: string;
        readonly presetId?: string;
        readonly presetFallbackFrom?: string | null;
        readonly title?: string;
      };
      readonly bind?: { readonly ok: boolean; readonly title?: string; readonly hostRenamed?: boolean };
    }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships`,
      jsonRequestInit({
        role,
        botId: botIdDraft,
        streamId: role === "pm" ? null : (streamIdDraft || null),
        sessionTitle: title,
        ...(bindingExisting ? { sessionUid: existingSessionUid } : {}),
      }),
    );
    setSubmittingAssign(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: `指派项目岗位失败：${res.message}` });
      return;
    }
    const roleLabel = PROJECT_ROLE_META[role]?.label ?? "项目成员";
    if (bindingExisting) {
      props.onNotice(`已指派${roleLabel}岗位并绑定已有会话「${res.data.bind?.title ?? title}」`);
    } else if (res.data.spawn?.ok) {
      props.onNotice(`已指派${roleLabel}岗位并创建会话「${res.data.spawn.title ?? title}」`);
    } else {
      props.onNotice(`已指派${roleLabel}岗位并绑定会话「${title}」`);
    }
    setAssigning(false);
    setRoleDraft("");
    setBotIdDraft("");
    setStreamIdDraft("");
    setExistingSessionUid("");
    setSessionTitleDraft("");
    await props.onChanged();
  };

  const handleSpawn = async (m: ProjectMembershipDto): Promise<void> => {
    if (spawningId) return;
    const title = spawnTitleDraft.trim();
    if (!title) {
      props.onError({
        code: "SESSION_TITLE_REQUIRED",
        message: "请填写会话名称。",
      });
      return;
    }
    setSpawningId(m.membershipId);
    const res = await fetchSuperfish<{
      readonly hostSessionId?: string;
      readonly presetId?: string;
      readonly presetFallbackFrom?: string | null;
      readonly title?: string;
    }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships/${encodeURIComponent(m.membershipId)}/spawn`,
      jsonRequestInit({ sessionTitle: title }),
    );
    setSpawningId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `创建会话失败：${res.message}` });
      return;
    }
    props.onNotice(`已为「${m.botName}」创建会话「${res.data.title ?? title}」`);
    setSpawnPanelId(null);
    setSpawnTitleDraft("");
    await props.onChanged();
  };

  const handleRemove = async (m: ProjectMembershipDto): Promise<void> => {
    if (removingId) return;
    setRemovingId(m.membershipId);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships/${encodeURIComponent(m.membershipId)}`,
      { method: "DELETE" },
    );
    setRemovingId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `停用移除岗位失败：${res.message}` });
      return;
    }
    props.onNotice(`已停用「${m.botName}」的${PROJECT_ROLE_META[m.role]?.label ?? "项目"}岗位`);
    if (spawnPanelId === m.membershipId) setSpawnPanelId(null);
    if (rebindId === m.membershipId) setRebindId(null);
    await props.onChanged();
  };

  const handleRebind = async (m: ProjectMembershipDto): Promise<void> => {
    if (!rebindDraft || bindingId) return;
    const title = rebindTitleDraft.trim();
    if (!title) {
      props.onError({
        code: "SESSION_TITLE_REQUIRED",
        message: "请填写会话名称。",
      });
      return;
    }
    setBindingId(m.membershipId);
    const res = await fetchSuperfish<{ readonly membership?: ProjectMembershipDto; readonly sessionTitle?: string | null }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships`,
      jsonRequestInit({
        role: m.role,
        botId: m.botId,
        streamId: m.role === "pm" ? null : (m.streamId ?? null),
        sessionUid: rebindDraft,
        sessionTitle: title,
        presetId: m.presetId,
        title: m.title,
      }),
    );
    setBindingId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `改绑会话失败：${res.message}` });
      return;
    }
    setRebindId(null);
    setRebindDraft("");
    setRebindTitleDraft("");
    const roleLabel = PROJECT_ROLE_META[m.role]?.label ?? "项目";
    const replaced = Boolean(m.sessionUid && m.sessionUid !== rebindDraft);
    props.onNotice(replaced
      ? `已把「${m.botName}」的${roleLabel}岗位改绑到所选会话「${title}」；旧会话已退役并归档，席位运行位置保留`
      : `已把「${m.botName}」的${roleLabel}岗位改绑到所选会话「${title}」`);
    await props.onChanged();
  };

  const handleRenameBot = async (m: ProjectMembershipDto): Promise<void> => {
    if (renamingBusy) return;
    const clean = renameDraft.trim();
    if (!clean) {
      props.onError({ code: "BOT_NAME_REQUIRED", message: "BOT 名称不能为空" });
      return;
    }
    if (clean === m.botName) {
      setRenameId(null);
      return;
    }
    setRenamingBusy(true);
    const res = await fetchSuperfish<
      { readonly name?: string; readonly sessionsRenamed?: ReadonlyArray<{ readonly hostRenamed?: boolean }>; readonly sessionsFailed?: ReadonlyArray<unknown> }
    >(
      `/bots/${encodeURIComponent(m.botId)}`,
      jsonRequestInit({ name: clean }, "PATCH"),
    );
    setRenamingBusy(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: `修改 BOT 名称失败：${res.message}` });
      return;
    }
    const failedCount = res.data.sessionsFailed?.length ?? 0;
    const suffix = failedCount > 0 ? `，${failedCount} 个会话改名失败` : "";
    props.onNotice(`已改名为「${res.data.name ?? clean}」${suffix}`);
    setRenameId(null);
    await props.onChanged();
  };

  const steeringMemberCount = sortedActive.filter((m) => m.role === "pm" || m.role === "leader").length;
  const boundCount = sortedActive.filter((m) => m.hostSessionId && !m.archived).length;
  const unboundCount = sortedActive.length - boundCount;

  return (
    <section
      className="sf-card sf-roster"
      style={{ padding: "11px 14px", display: "flex", flexDirection: "column", gap: 9 }}
    >
      <style>{rosterStyles}</style>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 13 }}>项目岗位花名册</strong>
          <Badge tone={sortedActive.length > 0 ? "accent" : "neutral"}>
            在岗 {sortedActive.length} 人
          </Badge>
          {sortedActive.length > 0 && (
            <Badge tone={unboundCount > 0 ? "warn" : "ok"}>
              已关联 {boundCount}{unboundCount > 0 ? ` · 待建会话 ${unboundCount}` : ""}
            </Badge>
          )}
          <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            推进组成员 {steeringMemberCount} 位 · 未 @ 默认发给项目经理
          </span>
        </div>
        <button data-sf-cap="roster.assign"
          type="button"
          className={`sf-btn ${assigning ? "" : "sf-btn-primary"}`}
          style={{ padding: "4px 10px", fontSize: 13 }}
          onClick={() => setAssigning((v) => !v)}
        >
          {assigning ? "收起指派" : "+ 指派岗位"}
        </button>
      </div>

      {assigning && (
        <div className="sf-roster-assign">
          <label className="sf-roster-field">
            <span>BOT 成员（必填）</span>
            <SfSelect
              ariaLabel="指派 BOT 成员"
              value={botIdDraft}
              options={botOptions}
              onChange={(v) => {
                setBotIdDraft(v);
                setExistingSessionUid("");
              }}
              placeholder="请选择 BOT 成员…"
              style={{ minWidth: 170 }}
            />
          </label>
          <label className="sf-roster-field">
            <span>会话名（必填）</span>
            <input
              className="sf-input"
              aria-label="会话名（必填）"
              placeholder="例如：漫剧项目 · 内容线负责人"
              value={sessionTitleDraft}
              maxLength={120}
              onChange={(e) => setSessionTitleDraft(e.target.value)}
            />
          </label>
          <label className="sf-roster-field">
            <span>岗位角色（必填）</span>
            <SfSelect
              ariaLabel="岗位角色"
              value={roleDraft}
              options={ROLE_OPTIONS}
              onChange={(v) => {
                setRoleDraft(v);
                if (v === "pm") setStreamIdDraft("");
              }}
              style={{ minWidth: 148 }}
            />
          </label>
          {roleDraft && roleDraft !== "pm" && (
            <label className="sf-roster-field">
              <span>{roleDraft === "leader" ? "工作线（必填）" : "工作线（可选）"}</span>
              <SfSelect
                ariaLabel="所属工作线"
                value={streamIdDraft}
                options={streamOptions}
                onChange={setStreamIdDraft}
                placeholder={roleDraft === "leader" ? "请选择工作线（必选）" : "可选：绑定工作线"}
                style={{ minWidth: 175 }}
              />
            </label>
          )}
          <label className="sf-roster-field">
            <span>绑定已有会话（可选）</span>
            <SfSelect
              ariaLabel="绑定已有会话（可选）"
              value={existingSessionUid}
              options={sessionAssignOptions}
              onChange={(v) => {
                setExistingSessionUid(v);
                const picked = sessionsForAssignBot.find((s) => s.sessionUid === v);
                if (picked) setSessionTitleDraft(picked.title?.trim() || "");
              }}
              disabled={!botIdDraft}
              style={{ minWidth: 200 }}
            />
          </label>
          {replacementApplies && slotOccupant && (
            <div className="sf-roster-warn sf-roster-replace-warn" role="alert">
              {describeSeatReplacement(slotOccupant)}
            </div>
          )}
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={!canSubmitAssign}
            title={
              !roleDraft
                ? "请选择岗位角色"
                : !botIdDraft
                ? "请先选择 BOT"
                : !sessionTitleDraft.trim()
                  ? "请填写会话名"
                  : roleDraft === "leader" && !streamIdDraft
                    ? "请选择工作线"
                    : existingSessionUid
                      ? "保存并绑定会话"
                      : "保存并创建会话"
            }
            onClick={() => void handleAssign()}
          >
            <BusyLabel busy={submittingAssign} pending="指派中…">确认指派</BusyLabel>
          </button>
        </div>
      )}

      {sortedActive.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          暂无岗位成员。
        </div>
      ) : (
        <div className="sf-roster-wrap">
          <div className="sf-roster-head" aria-hidden="true">
            <span>BOT 名</span>
            <span>会话名</span>
            <span>角色</span>
            <span>操作</span>
          </div>
          <div className="sf-roster-list">
            {sortedActive.map((m) => {
              const candidates = (props.sessions ?? []).filter((s) => s.botId === m.botId);
              const view = deriveRosterRowView(m, { hasRebindCandidates: candidates.length > 0 });
              const isSpawning = spawningId === m.membershipId;
              const isRemoving = removingId === m.membershipId;
              const isBinding = bindingId === m.membershipId;
              const hasPanel = spawnPanelId === m.membershipId || rebindId === m.membershipId || renameId === m.membershipId;

              const rebindOptions: SfSelectOption[] = [
                {
                  value: "",
                  label: candidates.length > 0 ? "请选择要绑定的已有会话…" : "暂无可绑定的会话",
                },
                ...candidates.map((s) => {
                  const candidate = deriveRebindCandidateView(s, m, props.memberships);
                  return {
                    value: s.sessionUid,
                    label: sessionOptionLabel(s),
                    hint: candidate.hint,
                    disabled: candidate.disabled,
                  };
                }),
              ];

              return (
                <div
                  key={m.membershipId}
                  className="sf-roster-row"
                  data-unbound={!view.sessionBound ? "true" : "false"}
                  data-open={hasPanel ? "true" : undefined}
                >
                  <div className="sf-roster-c sf-roster-bot" title={view.botLabel}>
                    <div className="sf-roster-botline">
                      <strong>{view.botLabel}</strong>
                      {!view.sessionBound && <Badge tone="warn">未创建</Badge>}
                      {m.runtimeNodeId && (
                        <span title={`运行位置：远程驻点「${m.runtimeNodeName || m.runtimeNodeId}」`}>
                          <Badge tone="accent">远程</Badge>
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="sf-roster-link"
                      title="全局修改 BOT 名称"
                      onClick={() => {
                        const next = renameId === m.membershipId ? null : m.membershipId;
                        setRenameId(next);
                        setRenameDraft(m.botName);
                        setSpawnPanelId(null);
                        setRebindId(null);
                      }}
                    >
                      改 BOT 名
                    </button>
                  </div>

                  <div className="sf-roster-c sf-roster-session">
                    <span
                      className="sf-roster-session-title"
                      title={view.sessionShortId
                        ? `${m.sessionTitle?.trim() || view.sessionLabel} · #${view.sessionShortId}${m.hostSessionId ? ` · ${m.hostSessionId}` : ""}`
                        : (m.sessionTitle?.trim() || view.sessionLabel)}
                    >
                      {view.sessionLabel}
                    </span>
                    {view.sessionShortId && (
                      <span className="sf-roster-session-code sf-mono" title={m.hostSessionId ?? undefined}>
                        #{view.sessionShortId}
                      </span>
                    )}
                    <span className="sf-roster-status" data-tone={view.sessionTone}>
                      <StatusDot tone={view.sessionTone} />
                      {view.sessionStatusLabel}
                    </span>
                  </div>

                  <div className="sf-roster-c sf-roster-role" title={view.tooltip}>
                    <Badge tone={view.roleTone}>{view.roleLabel}</Badge>
                    {view.streamLabel && <span className="sf-roster-stream">{view.streamLabel}</span>}
                  </div>

                  <div className="sf-roster-c sf-roster-actions">
                    {view.needsSpawn ? (
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        style={{ padding: "2px 8px", fontSize: 13 }}
                        disabled={isSpawning || isRemoving}
                        onClick={() => {
                          const next = spawnPanelId === m.membershipId ? null : m.membershipId;
                          setSpawnPanelId(next);
                          setSpawnTitleDraft("");
                          setRebindId(null);
                          setRenameId(null);
                        }}
                      >
                        <BusyLabel busy={isSpawning} pending="创建中…">创建会话</BusyLabel>
                      </button>
                    ) : (
                      props.openSession && (
                        <button
                          type="button"
                          className="sf-btn"
                          style={{ padding: "2px 8px", fontSize: 13 }}
                          onClick={() => props.openSession!(m.hostSessionId!)}
                        >
                          进入对话
                        </button>
                      )
                    )}

                    {candidates.length > 0 && (
                      <button
                        type="button"
                        className="sf-btn"
                        style={{ padding: "2px 7px", fontSize: 13 }}
                        disabled={isRemoving || isSpawning || isBinding}
                        title="把已有会话改绑到该岗位（必须填写会话名）"
                        onClick={() => {
                          if (rebindId === m.membershipId) {
                            setRebindId(null);
                            setRebindDraft("");
                            setRebindTitleDraft("");
                          } else {
                            setRebindId(m.membershipId);
                            setRebindDraft(m.sessionUid ?? "");
                            const current = (props.sessions ?? []).find((s) => s.sessionUid === m.sessionUid);
                            setRebindTitleDraft(current?.title?.trim() || "");
                            setSpawnPanelId(null);
                            setRenameId(null);
                          }
                        }}
                      >
                        {rebindId === m.membershipId ? "取消改绑" : "改绑会话"}
                      </button>
                    )}

                    <button data-sf-cap="roster.retire"
                      type="button"
                      className="sf-btn"
                      style={{
                        padding: "2px 7px",
                        fontSize: 13,
                        color: "var(--sf-ink-3)",
                      }}
                      disabled={isRemoving || isSpawning}
                      title="停用并移除该岗位"
                      onClick={() => void handleRemove(m)}
                    >
                      <BusyLabel busy={isRemoving} pending="移除中…">停用</BusyLabel>
                    </button>
                  </div>

                  {spawnPanelId === m.membershipId && (
                    <div className="sf-roster-panel">
                      <input
                        className="sf-input"
                        aria-label={`会话名（${m.botName}）`}
                        placeholder="输入会话名（必填）"
                        value={spawnTitleDraft}
                        maxLength={120}
                        onChange={(e) => setSpawnTitleDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary sf-btn-sm"
                        disabled={isSpawning || !spawnTitleDraft.trim()}
                        onClick={() => void handleSpawn(m)}
                      >
                        <BusyLabel busy={isSpawning} pending="创建中…">确认创建</BusyLabel>
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-ghost sf-btn-sm"
                        onClick={() => {
                          setSpawnPanelId(null);
                          setSpawnTitleDraft("");
                        }}
                      >
                        取消
                      </button>
                      <div className="sf-roster-warn">
                        该岗位暂未关联会话，请填写名称以新建。
                      </div>
                    </div>
                  )}

                  {rebindId === m.membershipId && (
                    <div className="sf-roster-panel">
                      <SfSelect
                        ariaLabel="改绑已有会话"
                        value={rebindDraft}
                        options={rebindOptions}
                        onChange={(v) => {
                          const picked = candidates.find((s) => s.sessionUid === v);
                          if (!picked) return;
                          if (deriveRebindCandidateView(picked, m, props.memberships).disabled) return;
                          setRebindDraft(v);
                          setRebindTitleDraft(picked.title?.trim() || "");
                        }}
                        disabled={candidates.length === 0}
                        style={{ minWidth: 200, flex: 1 }}
                      />
                      <input
                        className="sf-input"
                        aria-label={`改绑会话名（${m.botName}）`}
                        placeholder="输入会话名（必填）"
                        value={rebindTitleDraft}
                        maxLength={120}
                        onChange={(e) => setRebindTitleDraft(e.target.value)}
                      />
                      <SfConfirmAction
                        label="确认改绑"
                        confirmLabel="确认改绑并退役旧会话"
                        busyLabel="改绑中…"
                        busy={isBinding}
                        disabled={!rebindDraft || !rebindTitleDraft.trim() || isBinding}
                        onConfirm={() => handleRebind(m)}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-ghost sf-btn-sm"
                        onClick={() => {
                          setRebindId(null);
                          setRebindDraft("");
                          setRebindTitleDraft("");
                        }}
                      >
                        取消
                      </button>
                      <div className="sf-roster-warn" role="note">
                        {rebindDraft === (m.sessionUid ?? "")
                          ? "当前会话未更换：确认后仅更新会话名称，不退役会话，运行位置不变。"
                          : (
                            <>
                              {REBIND_IMPACT_NOTICE}
                              {m.hostSessionId && ` 当前绑定旧会话 #${shortHostSessionId(m.hostSessionId)}。`}
                            </>
                          )}
                      </div>
                    </div>
                  )}

                  {renameId === m.membershipId && (
                    <div className="sf-roster-panel">
                      <input
                        className="sf-input"
                        aria-label={`BOT 新名称（${m.botName}）`}
                        placeholder="输入新的 BOT 名称"
                        value={renameDraft}
                        maxLength={120}
                        onChange={(e) => setRenameDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary sf-btn-sm"
                        disabled={renamingBusy || !renameDraft.trim()}
                        onClick={() => void handleRenameBot(m)}
                      >
                        <BusyLabel busy={renamingBusy} pending="保存中…">确认改名</BusyLabel>
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-ghost sf-btn-sm"
                        onClick={() => {
                          setRenameId(null);
                          setRenameDraft("");
                        }}
                      >
                        取消
                      </button>
                      <div className="sf-roster-warn">
                        改名将在所有项目生效，并同步更新关联会话标题。
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
