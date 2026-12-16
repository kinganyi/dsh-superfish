import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Project Role Roster & Native Session Launcher Bar (`src/client/pages/projects/ProjectRosterBar.tsx`).
 *
 * Renders active project role memberships sorted by governance tier
 * (`项目经理 -> 工作线负责人 -> 执行成员`), surfaces session readiness & preset badges,
 * supports one-click native DSH session spawning or jumping straight into an active session,
 * and provides a compact collapsible inline role assignment form.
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
import { Badge, StatusDot, type Tone } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { PRESET_LABEL_ZH, PROJECT_ROLE_META, SESSION_STATUS_META } from "../../i18n-labels.ts";

const ROLE_ORDER: Readonly<Record<ProjectMemberRole, number>> = {
  pm: 0,
  leader: 1,
  worker: 2,
};

const ROLE_OPTIONS: readonly SfSelectOption<ProjectMemberRole>[] = [
  { value: "pm", label: "项目经理", hint: "自动接入项目推进组 · 使用项目统筹预设" },
  { value: "leader", label: "工作线负责人", hint: "自动接入项目推进组 · 负责指定工作线" },
  { value: "worker", label: "执行成员", hint: "一线执行岗位 · 使用一线执行预设" },
];

function sessionOptionLabel(s: SessionDto): string {
  const title = s.title?.trim() || s.sessionId;
  return `${title} · ${s.status}`;
}

function sessionOptionHint(s: SessionDto): string {
  const proj = s.projectKey ? `项目 ${s.projectKey}` : "未归属项目";
  return `${s.botName} · ${proj} · ${s.sessionId.slice(0, 20)}`;
}

function resolveMemberSessionVisual(m: ProjectMembershipDto): { readonly label: string; readonly tone: Tone } {
  if (m.archived) {
    return { label: "会话已归档", tone: "danger" };
  }
  if (!m.hostSessionId) {
    return { label: "未拉起会话", tone: "neutral" };
  }
  const meta = m.sessionStatus ? SESSION_STATUS_META[m.sessionStatus] : undefined;
  return meta ?? { label: "空闲待命", tone: "neutral" };
}

function resolveMemberRoleLabel(m: ProjectMembershipDto): { readonly label: string; readonly tone: "accent" | "ok" | "neutral" } {
  const base = PROJECT_ROLE_META[m.role] ?? { label: "执行成员", tone: "neutral" as const };
  if (m.role === "leader" && m.streamName) {
    return { label: `${m.streamName}负责人`, tone: base.tone };
  }
  if (m.role === "worker" && m.streamName) {
    return { label: `${m.streamName} · 执行成员`, tone: base.tone };
  }
  return base;
}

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
  const [roleDraft, setRoleDraft] = useState<ProjectMemberRole>("pm");
  const [botIdDraft, setBotIdDraft] = useState<string>("");
  const [streamIdDraft, setStreamIdDraft] = useState<string>("");
  const [existingSessionUid, setExistingSessionUid] = useState<string>("");
  const [autoSpawn, setAutoSpawn] = useState<boolean>(true);
  const [submittingAssign, setSubmittingAssign] = useState<boolean>(false);
  const [spawningId, setSpawningId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [rebindId, setRebindId] = useState<string | null>(null);
  const [rebindDraft, setRebindDraft] = useState<string>("");
  const [bindingId, setBindingId] = useState<string | null>(null);

  useEffect(() => {
    setAssigning(false);
    setRoleDraft("pm");
    setBotIdDraft("");
    setStreamIdDraft("");
    setExistingSessionUid("");
    setAutoSpawn(true);
    setSubmittingAssign(false);
    setSpawningId(null);
    setRemovingId(null);
    setRebindId(null);
    setRebindDraft("");
    setBindingId(null);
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
        label: b.isFlagship ? `${b.name}（默认主脑）` : b.name,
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
      { value: "", label: botIdDraft ? "不绑定 · 由系统拉起新会话" : "先选择 BOT 成员" },
    ];
    return [
      ...base,
      ...sessionsForAssignBot.map((s) => ({
        value: s.sessionUid,
        label: sessionOptionLabel(s),
        hint: sessionOptionHint(s),
      })),
    ];
  }, [botIdDraft, sessionsForAssignBot]);

  const streamOptions: SfSelectOption[] = useMemo(() => {
    const base: SfSelectOption[] =
      roleDraft === "leader"
        ? [{ value: "", label: "请选择负责的工作线（必选）…" }]
        : [{ value: "", label: "不限定工作线（全项目机动）" }];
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
    Boolean(botIdDraft) && (roleDraft !== "leader" || Boolean(streamIdDraft)) && !submittingAssign;

  const handleAssign = async (): Promise<void> => {
    if (!canSubmitAssign) return;
    setSubmittingAssign(true);
    const bindingExisting = existingSessionUid.length > 0;
    const res = await fetchSuperfish<{
      readonly membership?: ProjectMembershipDto;
      readonly spawn?: { readonly ok: boolean; readonly message?: string; readonly presetId?: string };
    }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships`,
      jsonRequestInit({
        role: roleDraft,
        botId: botIdDraft,
        streamId: roleDraft === "pm" ? null : (streamIdDraft || null),
        autoSpawn: bindingExisting ? false : autoSpawn,
        ...(bindingExisting ? { sessionUid: existingSessionUid } : {}),
      }),
    );
    setSubmittingAssign(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: `指派项目岗位失败：${res.message}` });
      return;
    }
    const roleLabel = PROJECT_ROLE_META[roleDraft]?.label ?? "项目成员";
    const spawnInfo = res.data.spawn;
    if (bindingExisting) {
      props.onNotice(`已指派${roleLabel}岗位并绑定已有会话`);
    } else if (autoSpawn && spawnInfo && !spawnInfo.ok) {
      props.onNotice(`已指派${roleLabel}岗位，但自动拉起原生会话未成功：${spawnInfo.message ?? "请稍后手动点击拉起"}`);
    } else if (autoSpawn && spawnInfo?.ok) {
      props.onNotice(`已指派${roleLabel}岗位并自动拉起原生会话`);
    } else {
      props.onNotice(`已指派${roleLabel}岗位`);
    }
    setAssigning(false);
    setBotIdDraft("");
    setStreamIdDraft("");
    setExistingSessionUid("");
    await props.onChanged();
  };

  const handleSpawn = async (m: ProjectMembershipDto): Promise<void> => {
    if (spawningId) return;
    setSpawningId(m.membershipId);
    const res = await fetchSuperfish<{
      readonly hostSessionId?: string;
      readonly presetId?: string;
      readonly presetFallbackFrom?: string | null;
    }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships/${encodeURIComponent(m.membershipId)}/spawn`,
      jsonRequestInit({}),
    );
    setSpawningId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `拉起原生会话失败：${res.message}` });
      return;
    }
    const presetText = res.data.presetId
      ? (PRESET_LABEL_ZH[res.data.presetId] ?? res.data.presetId)
      : (PRESET_LABEL_ZH[m.presetId] ?? m.presetId);
    props.onNotice(
      res.data.presetFallbackFrom
        ? `已为「${m.botName}」拉起原生会话（已自动回退使用 ${presetText}）`
        : `已为「${m.botName}」拉起原生会话（${presetText}）`,
    );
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
    await props.onChanged();
  };

  const handleRebind = async (m: ProjectMembershipDto): Promise<void> => {
    if (!rebindDraft || bindingId) return;
    setBindingId(m.membershipId);
    const res = await fetchSuperfish<{ readonly membership?: ProjectMembershipDto }>(
      `/projects/${encodeURIComponent(props.projectKey)}/memberships`,
      jsonRequestInit({
        role: m.role,
        botId: m.botId,
        streamId: m.role === "pm" ? null : (m.streamId ?? null),
        sessionUid: rebindDraft,
        autoSpawn: false,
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
    props.onNotice(`已把「${m.botName}」的${resolveMemberRoleLabel(m).label}岗位改绑到所选会话`);
    await props.onChanged();
  };

  const steeringMemberCount = sortedActive.filter((m) => m.role === "pm" || m.role === "leader").length;

  return (
    <section
      className="sf-card"
      style={{ padding: "11px 14px", display: "flex", flexDirection: "column", gap: 9 }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 13 }}>项目岗位花名册</strong>
          <Badge tone={sortedActive.length > 0 ? "accent" : "neutral"}>
            在岗 {sortedActive.length} 人
          </Badge>
          <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
            项目经理与工作线负责人自动接入项目推进组（当前 {steeringMemberCount} 位）
          </span>
        </div>
        <button
          type="button"
          className={`sf-btn ${assigning ? "" : "sf-btn-primary"}`}
          style={{ padding: "4px 10px", fontSize: 13 }}
          onClick={() => setAssigning((v) => !v)}
        >
          {assigning ? "收起指派" : "+ 指派岗位"}
        </button>
      </div>

      {assigning && (
        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            alignItems: "center",
            padding: "9px 11px",
            borderRadius: 9,
            background: "var(--sf-bg)",
            border: "1px solid var(--sf-border)",
          }}
        >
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
          {roleDraft !== "pm" && (
            <SfSelect
              ariaLabel="所属工作线"
              value={streamIdDraft}
              options={streamOptions}
              onChange={setStreamIdDraft}
              placeholder={roleDraft === "leader" ? "请选择工作线（必选）" : "可选：绑定工作线"}
              style={{ minWidth: 175 }}
            />
          )}
          <SfSelect
            ariaLabel="绑定已有会话（可选）"
            value={existingSessionUid}
            options={sessionAssignOptions}
            onChange={setExistingSessionUid}
            disabled={!botIdDraft}
            style={{ minWidth: 200 }}
          />
          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              fontSize: 13,
              color: "var(--sf-ink-2)",
              cursor: existingSessionUid ? "default" : "pointer",
              userSelect: "none",
              opacity: existingSessionUid ? 0.55 : 1,
            }}
          >
            <input
              type="checkbox"
              checked={existingSessionUid ? false : autoSpawn}
              disabled={Boolean(existingSessionUid)}
              onChange={(e) => setAutoSpawn(e.target.checked)}
            />
            <span>{existingSessionUid ? "绑定已有会话（不新拉起）" : "同时拉起原生 DSH 会话"}</span>
          </label>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={!canSubmitAssign}
            title={
              roleDraft === "leader" && !streamIdDraft
                ? "指派工作线负责人时必须先选择一条活跃工作线"
                : undefined
            }
            onClick={() => void handleAssign()}
          >
            <BusyLabel busy={submittingAssign} pending="指派中…">确认指派</BusyLabel>
          </button>
        </div>
      )}

      {sortedActive.length === 0 ? (
        <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
          尚未配置项目岗位成员。点击「+ 指派岗位」安排项目经理或工作线负责人并拉起原生会话后，项目推进组发言将自动定向唤醒对应成员。
        </div>
      ) : (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {sortedActive.map((m) => {
            const roleMeta = resolveMemberRoleLabel(m);
            const sessionVisual = resolveMemberSessionVisual(m);
            const presetLabel = PRESET_LABEL_ZH[m.presetId] ?? m.presetId;
            const needsSpawn = !m.hostSessionId || Boolean(m.archived);
            const isSpawning = spawningId === m.membershipId;
            const isRemoving = removingId === m.membershipId;

            return (
              <div
                key={m.membershipId}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 7,
                  flexWrap: "wrap",
                  padding: "6px 10px",
                  borderRadius: 9,
                  background: "var(--sf-surface-subtle)",
                  border: "1px solid var(--sf-border)",
                }}
              >
                <Badge tone={roleMeta.tone}>{roleMeta.label}</Badge>
                <strong style={{ fontSize: 13, color: "var(--sf-ink)" }}>{m.botName}</strong>
                <span
                  style={{
                    fontSize: 13,
                    color: "var(--sf-ink-3)",
                    padding: "1px 6px",
                    borderRadius: 5,
                    background: "var(--sf-bg)",
                    border: "1px solid var(--sf-border)",
                  }}
                  title={presetLabel}
                >
                  {presetLabel}
                </span>
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 13,
                    color: sessionVisual.tone === "danger" ? "var(--sf-danger)" : "var(--sf-ink-2)",
                  }}
                >
                  <StatusDot tone={sessionVisual.tone} />
                  <span>{sessionVisual.label}</span>
                </span>

                {needsSpawn ? (
                  <button
                    type="button"
                    className="sf-btn sf-btn-primary"
                    style={{ padding: "2px 8px", fontSize: 13 }}
                    disabled={isSpawning || isRemoving}
                    onClick={() => void handleSpawn(m)}
                  >
                    <BusyLabel busy={isSpawning} pending="拉起中…">拉起原生会话</BusyLabel>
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

                <button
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

                {(props.sessions ?? []).some((s) => s.botId === m.botId) && (
                  <button
                    type="button"
                    className="sf-btn"
                    style={{ padding: "2px 7px", fontSize: 13 }}
                    disabled={isRemoving || isSpawning || bindingId === m.membershipId}
                    title="把已有会话改绑到该岗位"
                    onClick={() => {
                      if (rebindId === m.membershipId) {
                        setRebindId(null);
                        setRebindDraft("");
                      } else {
                        setRebindId(m.membershipId);
                        setRebindDraft(m.sessionUid ?? "");
                      }
                    }}
                  >
                    {rebindId === m.membershipId ? "取消改绑" : "改绑会话"}
                  </button>
                )}

                {rebindId === m.membershipId && (() => {
                  const candidates = (props.sessions ?? []).filter((s) => s.botId === m.botId);
                  const rebindOptions: SfSelectOption[] = [
                    {
                      value: "",
                      label: candidates.length > 0 ? "请选择要绑定的已有会话…" : "当前没有可绑定的可见根会话",
                    },
                    ...candidates.map((s) => ({
                      value: s.sessionUid,
                      label: sessionOptionLabel(s),
                      hint: s.sessionUid === m.sessionUid ? `当前绑定 · ${sessionOptionHint(s)}` : sessionOptionHint(s),
                    })),
                  ];
                  return (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", flexBasis: "100%" }}>
                      <SfSelect
                        ariaLabel="改绑已有会话"
                        value={rebindDraft}
                        options={rebindOptions}
                        onChange={setRebindDraft}
                        disabled={candidates.length === 0}
                        style={{ minWidth: 200, flex: 1 }}
                      />
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        disabled={!rebindDraft || bindingId === m.membershipId}
                        onClick={() => void handleRebind(m)}
                      >
                        <BusyLabel busy={bindingId === m.membershipId} pending="改绑中…">确认改绑</BusyLabel>
                      </button>
                    </div>
                  );
                })()}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
