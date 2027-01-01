/**
 * 「项目设置」 lens (`src/client/field/FieldSettingsLens.tsx`) — true subpages:
 *   目标文档 · 会话归属 · 花名册 · 项目状态与参数 · 目录与协作 · 项目治理
 *
 * 左列是子页导航，右侧只条件渲染当前子页（受控 activeSubpage 由 localAnchor 派生）；
 * 切子页不丢页面级草稿（goalDraft / settingsDraft 在 FieldSpacePage 的 localMap）。
 * Every write goes through a real backend route; only a 2xx + `ok` response updates the
 * view, otherwise the backend message is shown in a `role="alert"` box and the draft stays.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfButton, SfInput, SfSelect, SfTextarea } from "../components/ui/index.ts";
import { SfRefreshIcon } from "../components/ui/icons.ts";
import {
  acceptKrDelivery,
  adoptLegacyKeyResult,
  approveKrProposal,
  decideGoalProposal,
  fieldErrorCode,
  fieldErrorText,
  getN1Project,
  getProjectGoalRoster,
  listKrDeliveries,
  listKrProposals,
  listProjectSessions,
  postGoalDiscussion,
  rejectKrDelivery,
  rejectKrProposal,
  reopenKeyResult,
  retireKeyResult,
  saveProjectGoal,
  saveProjectSettings,
  setProjectArchived,
  updateProjectSession,
  type GoalProposalRow,
  type KrDeliveryRow,
  type KrProposalRow,
  type ProjectGoalRoster,
} from "./fieldApi.ts";
import {
  KrDeliveryReverifyButton,
  KrDeliveryWithdrawButton,
  KrProposeButton,
  KrReviseButton,
  KrSubmitDeliveryButton,
} from "../pages/projects/KrLifecycleActions.tsx";
import { FieldSessionsPanel } from "./FieldSessionsPanel.tsx";
import { FieldCollabToolsSection } from "./FieldCollabToolsSection.tsx";
import {
  ROLE_OPTIONS,
  formatDate,
  formatDateTime,
  krLifecycleLabel,
  roleKeyLabel,
  sessionDisplayName,
  splitKeyResults,
  splitSessions,
} from "./fieldModel.ts";
import type {
  FieldProject,
  FieldSettingsDraft,
  FieldSpaceActions,
  FieldSpaceData,
  N1BotOption,
  N1OutcomeItem,
  N1ProjectDetail,
  N1ProjectSettings,
  N1SessionBinding,
  N1SessionBindingPatch,
  ProjectKeyResultDto,
} from "./types.ts";

export interface FieldSettingsLensProps {
  readonly project: FieldProject;
  readonly detail: N1ProjectDetail;
  readonly sessions: readonly N1SessionBinding[];
  readonly settings: N1ProjectSettings;
  readonly outcomes: readonly N1OutcomeItem[];
  readonly keyResults: readonly ProjectKeyResultDto[];
  readonly classicError: string | null;
  readonly bots: readonly N1BotOption[];
  readonly localGoalDraft: string | null;
  readonly localSettingsDraft: FieldSettingsDraft | null;
  readonly localAnchor: string | null;
  /** Incremented on every new deep-link request so the same anchor re-scrolls on a new seq. */
  readonly anchorSeq?: number;
  readonly localPrefillBotId: string | null;
  readonly actions: FieldSpaceActions;
  readonly onPatchData: (patch: Partial<FieldSpaceData>) => void;
  readonly isActive: boolean;
  readonly openSession?: (sessionIdOrUid: string) => void;
}

const SETTINGS_ANCHORS: readonly { readonly id: SettingsSubpageId; readonly label: string }[] = [
  { id: "goal", label: "目标文档" },
  { id: "sessions", label: "会话归属" },
  { id: "roster", label: "花名册" },
  { id: "params", label: "项目状态与参数" },
  { id: "collab", label: "目录与协作" },
  { id: "governance", label: "项目治理" },
];

export type SettingsSubpageId = "goal" | "sessions" | "roster" | "params" | "collab" | "governance";

/** 深链 / 旧值安全归一：未知锚点回落到第一项「目标文档」，右侧永不空白。 */
export function normalizeSettingsSubpage(anchor: string | null | undefined): SettingsSubpageId {
  const value = typeof anchor === "string" ? anchor.trim() : "";
  return SETTINGS_ANCHORS.some((item) => item.id === value) ? (value as SettingsSubpageId) : "goal";
}

const ROUND_OPTIONS = Array.from({ length: 11 }, (_, n) => ({
  value: String(n),
  label: n === 0 ? "0 轮（不自动催收）" : `${n} 轮`,
}));

const BIND_ROLE_OPTIONS = ROLE_OPTIONS.map((opt) => ({ value: opt.key, label: opt.label }));

function krTone(lifecycle: string): "emerald" | "gold" | "coral" | "plain" | "blue" {
  if (lifecycle === "achieved") return "emerald";
  if (lifecycle === "active") return "blue";
  if (lifecycle === "pending_acceptance" || lifecycle === "rework") return "gold";
  if (lifecycle === "retired") return "plain";
  return "plain";
}

function deliveryLifecycleLabel(lifecycle: string): string {
  switch (lifecycle) {
    case "submitted":
      return "待验收";
    case "accepted":
      return "已通过";
    case "rejected":
      return "已退回";
    case "superseded":
      return "已被替代";
    case "withdrawn":
      return "已撤回";
    default:
      return lifecycle;
  }
}

export function FieldSettingsLens(props: FieldSettingsLensProps): ReactElement {
  const { project, detail, sessions, settings, outcomes, keyResults, bots, localGoalDraft, localSettingsDraft, localAnchor, localPrefillBotId, actions } = props;

  const activeStreams = (detail.streams ?? []).filter((s) => s.status === "active");
  const krCounts = useMemo(() => {
    const buckets = splitKeyResults(keyResults);
    return { current: buckets.current.length, retired: buckets.retired.length, legacy: buckets.legacy.length };
  }, [keyResults]);
  const goalContent = detail.goalContent ?? "";
  const goalEditing = localGoalDraft !== null;
  const goalDirty = goalEditing && (localGoalDraft ?? "") !== goalContent;

  // ── subpage rail（受控：由 localAnchor 派生，右侧只渲染当前子页）──────────────
  const activeSubpage = normalizeSettingsSubpage(localAnchor);
  const handledAnchorRef = useRef<string>("");

  // 子页已是条件渲染：这里只在新深链 seq 到达时把当前激活子页滚到可视起点
  // （保留对既有深链定位约定的兼容；不再依赖 scrolled 全页锚点）。
  useEffect(() => {
    const subpage = normalizeSettingsSubpage(localAnchor);
    const key = `${subpage}::${props.anchorSeq ?? 0}`;
    if (handledAnchorRef.current === key) return;
    handledAnchorRef.current = key;
    try {
      document.getElementById(`field-settings-${subpage}`)?.scrollIntoView({ behavior: "auto", block: "start" });
    } catch {
      // scrollIntoView is a no-op in jsdom
    }
  }, [localAnchor, props.anchorSeq]);

  const jumpTo = (id: SettingsSubpageId): void => {
    if (id === activeSubpage) return;
    actions.patchLocal({ settingsAnchor: id });
  };

  // ── goal ──────────────────────────────────────────────────────────────────
  const [goalBusy, setGoalBusy] = useState(false);
  const [goalError, setGoalError] = useState<string | null>(null);

  // ── goal proposals & discussion (M-08) ───────────────────────────────────
  const [goalRoster, setGoalRoster] = useState<ProjectGoalRoster | null>(null);
  const [goalRosterLoading, setGoalRosterLoading] = useState(false);
  const [goalRosterError, setGoalRosterError] = useState<string | null>(null);
  const [goalDecisionBusyId, setGoalDecisionBusyId] = useState<string | null>(null);
  const [goalDecisionError, setGoalDecisionError] = useState<string | null>(null);
  const [goalQuestion, setGoalQuestion] = useState("");
  const [goalPostBusy, setGoalPostBusy] = useState(false);
  const [goalPostError, setGoalPostError] = useState<string | null>(null);

  const reloadGoalRoster = useCallback(async (): Promise<void> => {
    setGoalRosterLoading(true);
    setGoalRosterError(null);
    try {
      const data = await getProjectGoalRoster(project.key, 60);
      setGoalRoster(data);
    } catch (cause) {
      setGoalRosterError(fieldErrorText(cause));
    } finally {
      setGoalRosterLoading(false);
    }
  }, [project.key]);

  useEffect(() => {
    void reloadGoalRoster();
  }, [reloadGoalRoster]);

  const pendingGoalProposals: readonly GoalProposalRow[] = (goalRoster?.goalProposals ?? []).filter((p) => p.status === "proposed");
  const goalMessages = (goalRoster?.steeringMessages ?? [])
    .filter((msg) => (msg.refs ?? []).includes("project-goal") || (typeof msg.body === "string" && msg.body.startsWith("【项目目标讨论】")))
    .slice()
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));

  const decideGoalProposalAction = async (proposal: GoalProposalRow, decision: "approve" | "reject"): Promise<void> => {
    if (goalDecisionBusyId) return;
    setGoalDecisionBusyId(proposal.proposalId);
    setGoalDecisionError(null);
    try {
      await decideGoalProposal(project.key, proposal.proposalId, decision);
      // Both decisions change pendingGoalProposals; approve also rewrites the goal document server-side.
      try {
        const fresh = await getN1Project(project.id);
        props.onPatchData({ detail: fresh });
      } catch {
        await actions.refreshSpace({ silent: true });
      }
      actions.setNotice(
        "ok",
        decision === "approve" ? "已采纳这份目标修改提案，目标文档已更新。" : "已拒绝这份目标修改提案，原目标保持不变。",
      );
      await reloadGoalRoster();
    } catch (cause) {
      setGoalDecisionError(fieldErrorText(cause));
    } finally {
      setGoalDecisionBusyId(null);
    }
  };

  const sendGoalQuestion = async (): Promise<void> => {
    if (goalPostBusy) return;
    const question = goalQuestion.trim();
    if (!question) {
      setGoalPostError("请先写下想和推进组讨论的问题。");
      return;
    }
    if (!goalRoster?.steeringRoom) {
      setGoalPostError("这个现场还没有可用的推进组讨论。");
      return;
    }
    setGoalPostBusy(true);
    setGoalPostError(null);
    try {
      const currentGoal = (localGoalDraft ?? goalContent).trim();
      const lines = [
        "【项目目标讨论】" + (goalDirty ? "未生效草稿" : `第 ${detail.goalVersion ?? 0} 版`),
        currentGoal || "（目标文档暂无内容）",
        "我的问题：" + question,
        "请在本讨论中回复。如需调整目标，请提交项目目标修改提案，等我确认后再生效。",
      ];
      const threadId = goalMessages.length > 0 ? goalMessages[goalMessages.length - 1]!.threadId ?? undefined : undefined;
      const res = await postGoalDiscussion(project.key, lines.join("\n\n"), threadId);
      const status = res && typeof res.deliveryStatus === "string" && res.deliveryStatus ? res.deliveryStatus : "pending";
      // 临时成功反馈走页面统一 Feedback（独立浮层、自动收起），不再挤占讨论卡片布局。
      actions.setNotice("ok", `已记录到推进组讨论（投递状态：${status}）`);
      setGoalQuestion("");
      await reloadGoalRoster();
    } catch (cause) {
      setGoalPostError(fieldErrorText(cause));
    } finally {
      setGoalPostBusy(false);
    }
  };

  const saveGoal = async (): Promise<void> => {
    if (goalBusy) return;
    const content = (localGoalDraft ?? "").trim();
    if (!content) {
      setGoalError("请填写目标内容。");
      return;
    }
    setGoalBusy(true);
    setGoalError(null);
    try {
      await saveProjectGoal(project.id, content);
      const next = (localGoalDraft ?? "").trim();
      props.onPatchData({ detail: { ...detail, goalContent: next } });
      actions.patchLocal({ goalDraft: null });
      actions.setNotice("ok", "目标文档已保存。");
    } catch (cause) {
      setGoalError(fieldErrorText(cause));
    } finally {
      setGoalBusy(false);
    }
  };

  // ── roster: role assignment ───────────────────────────────────────────────
  const [roleError, setRoleError] = useState<string | null>(null);
  const [roleBusyUid, setRoleBusyUid] = useState<string | null>(null);
  const [leaderPick, setLeaderPick] = useState<{ readonly uid: string; readonly streamId: string } | null>(null);
  const [pmConfirmUid, setPmConfirmUid] = useState<string | null>(null);
  const [sessionsRefreshing, setSessionsRefreshing] = useState(false);
  const [sessionsRefreshError, setSessionsRefreshError] = useState<string | null>(null);
  // 单一请求序号：任何晚到的旧名册响应都不得覆盖更新一次写入/刷新后的整表。
  const sessionsReqSeqRef = useRef(0);
  // 页面传入的 onPatchData 可能是每次渲染的新函数；用 ref 保持回调用最新值，
  // 让 refreshSessionsFromServer 只随 project.id 变化（避免挂载/聚焦 effect 反复触发）。
  const onPatchDataRef = useRef(props.onPatchData);
  onPatchDataRef.current = props.onPatchData;

  /** 以服务端名册整表替换（含空表 []），失败如实提示，不清空现有行。 */
  const refreshSessionsFromServer = useCallback(
    async (opts?: { readonly silent?: boolean }): Promise<void> => {
      const seq = ++sessionsReqSeqRef.current;
      if (!opts?.silent) {
        setSessionsRefreshing(true);
        setSessionsRefreshError(null);
      }
      try {
        const fresh = await listProjectSessions(project.id);
        if (seq !== sessionsReqSeqRef.current) return;
        onPatchDataRef.current({ sessions: Array.isArray(fresh) ? fresh : [] });
        if (!opts?.silent) setSessionsRefreshError(null);
      } catch (cause) {
        if (seq === sessionsReqSeqRef.current && !opts?.silent) setSessionsRefreshError(fieldErrorText(cause));
      } finally {
        if (seq === sessionsReqSeqRef.current && !opts?.silent) setSessionsRefreshing(false);
      }
    },
    [project.id],
  );
  const refreshSessionsForPanel = useCallback(
    () => refreshSessionsFromServer({ silent: true }),
    [refreshSessionsFromServer],
  );

  // 进入「会话归属 / 花名册」时静默重验一次；窗口重新聚焦或页面可见时再重验，清掉幽灵行。
  useEffect(() => {
    if (!props.isActive) return undefined;
    if (activeSubpage !== "sessions" && activeSubpage !== "roster") return undefined;
    void refreshSessionsFromServer({ silent: true });
    const onFocus = (): void => {
      void refreshSessionsFromServer({ silent: true });
    };
    const onVisible = (): void => {
      if (!document.hidden) onFocus();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [activeSubpage, props.isActive, project.id, refreshSessionsFromServer]);

  const patchRole = async (
    session: N1SessionBinding,
    patch: N1SessionBindingPatch,
  ): Promise<void> => {
    if (roleBusyUid) return;
    setRoleBusyUid(session.sessionUid);
    setRoleError(null);
    try {
      const updated = await updateProjectSession(project.id, session.sessionUid, patch);
      const seq = ++sessionsReqSeqRef.current;
      let nextSessions: N1SessionBinding[] = sessions.map((s) => (s.sessionUid === updated.sessionUid ? updated : s));
      try {
        // 岗位变更后必须整表重取：PM 交接会让旧 PM 行从名册消失，结果可以是空表 []。
        const fresh = await listProjectSessions(project.id);
        if (seq === sessionsReqSeqRef.current) nextSessions = Array.isArray(fresh) ? fresh : [];
      } catch {
        // Keep the updated row when a follow-up list read fails; the write itself succeeded.
      }
      // 只有本次写入仍是最新请求时才整表替换，迟到的旧响应不覆盖更新的名册。
      if (seq === sessionsReqSeqRef.current) onPatchDataRef.current({ sessions: nextSessions });
      setLeaderPick(null);
      setPmConfirmUid(null);
      actions.setNotice("ok", `已把「${sessionDisplayName(session)}」的岗位更新为${roleKeyLabel(updated.roleKey)}。`);
    } catch (cause) {
      const code = fieldErrorCode(cause) ?? "";
      const message = fieldErrorText(cause);
      if (patch.role === "pm" && !patch.confirmPmHandover && code.includes("PM_HANDOVER")) {
        setPmConfirmUid(session.sessionUid);
      }
      setRoleError(message);
      actions.setNotice("error", message);
    } finally {
      setRoleBusyUid(null);
    }
  };

  const sessionBuckets = splitSessions(sessions);
  const activeSessions = sessionBuckets.active;
  const archivedSessions = sessionBuckets.archived;

  const assignRole = (session: N1SessionBinding, role: "pm" | "leader" | "worker"): void => {
    if (role === session.roleKey) return;
    setRoleError(null);
    setPmConfirmUid(null);
    if (role === "leader") {
      if (activeStreams.length === 0) {
        setRoleError("本现场还没有可用的分组，暂时不能把成员设为负责人。");
        return;
      }
      const currentValid = session.streamId !== null && activeStreams.some((s) => s.streamId === session.streamId);
      if (!currentValid) {
        setLeaderPick({ uid: session.sessionUid, streamId: activeStreams[0]!.streamId });
        return;
      }
      setLeaderPick(null);
      // Real backend `seatTarget` (n1-project-follow-service.ts:374-376) REQUIRES a non-empty
      // streamId for role=leader; it does not fall back to the seat's previous stream.
      void patchRole(session, { role: "leader", streamId: session.streamId as string });
      return;
    }
    setLeaderPick(null);
    // worker / pm: never clear streamId; only the role changes.
    void patchRole(session, { role });
  };

  // ── project params ────────────────────────────────────────────────────────
  const [paramsBusy, setParamsBusy] = useState(false);
  const [paramsError, setParamsError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);

  const draft: FieldSettingsDraft = localSettingsDraft ?? {
    managerSessionUid: settings.managerSessionUid,
    maxNudgeRounds: String(settings.maxNudgeRounds),
  };
  const paramsDirty =
    localSettingsDraft !== null &&
    (localSettingsDraft.managerSessionUid !== settings.managerSessionUid ||
      localSettingsDraft.maxNudgeRounds !== String(settings.maxNudgeRounds));

  const updateDraft = (patch: Partial<FieldSettingsDraft>): void => {
    actions.patchLocal((prev) => ({
      settingsDraft: {
        ...(prev.settingsDraft ?? {
          managerSessionUid: settings.managerSessionUid,
          maxNudgeRounds: String(settings.maxNudgeRounds),
        }),
        ...patch,
      },
    }));
  };

  // 项目经理兜底只列活跃绑定：已归档/历史绑定的会话不可投递，不能当管理席位。
  const pmSessions = activeSessions.filter((s) => s.roleKey === "pm");
  const managerOptions: { readonly value: string; readonly label: string }[] = [
    { value: "", label: "暂不指定项目经理席位" },
    ...pmSessions.map((s) => ({ value: s.sessionUid, label: `${sessionDisplayName(s)}（项目经理）` })),
  ];
  if (draft.managerSessionUid && !pmSessions.some((s) => s.sessionUid === draft.managerSessionUid)) {
    const staleArchived = archivedSessions.some((s) => s.sessionUid === draft.managerSessionUid);
    managerOptions.push({
      value: draft.managerSessionUid,
      label: staleArchived ? "当前记录的会话（已归档，不可投递；请重新选择）" : "当前记录的会话（已不在项目经理岗位）",
    });
  }

  const saveParams = async (): Promise<void> => {
    if (paramsBusy) return;
    const rounds = Number(draft.maxNudgeRounds);
    if (!Number.isInteger(rounds) || rounds < 0 || rounds > 10) {
      setParamsError("自动催收轮数需为 0 到 10 的整数。");
      return;
    }
    setParamsBusy(true);
    setParamsError(null);
    try {
      const saved = await saveProjectSettings(project.id, {
        managerSessionUid: draft.managerSessionUid ? draft.managerSessionUid : null,
        maxNudgeRounds: rounds,
      });
      props.onPatchData({ settings: saved });
      actions.patchLocal({ settingsDraft: null });
      actions.setNotice("ok", "项目参数已保存。");
    } catch (cause) {
      setParamsError(fieldErrorText(cause));
    } finally {
      setParamsBusy(false);
    }
  };

  const toggleArchive = async (): Promise<void> => {
    if (archiveBusy) return;
    setArchiveBusy(true);
    setArchiveError(null);
    const next = !project.archived;
    try {
      await setProjectArchived(project.id, next);
      props.onPatchData({ detail: { ...detail, archived: next } });
      setConfirmArchive(false);
      actions.setNotice("ok", next ? "已归档这个现场；可在「全部现场」里随时恢复。" : "已恢复这个现场。");
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      setArchiveError(fieldErrorText(cause));
    } finally {
      setArchiveBusy(false);
    }
  };

  // ── governance (KR lifecycle + delivery evidence) ─────────────────────────
  const [govError, setGovError] = useState<string | null>(null);
  const [govBusy, setGovBusy] = useState<string | null>(null);
  const [confirmRetireKr, setConfirmRetireKr] = useState<string | null>(null);
  const [confirmReopenKr, setConfirmReopenKr] = useState<string | null>(null);
  const [deliveriesOpen, setDeliveriesOpen] = useState<Record<string, boolean>>({});
  const [deliveries, setDeliveries] = useState<
    Record<string, { readonly status: "loading" | "ready" | "error"; readonly items: readonly KrDeliveryRow[]; readonly error: string | null }>
  >({});
  const [krProposals, setKrProposals] = useState<readonly KrProposalRow[]>([]);
  const [krProposalsLoading, setKrProposalsLoading] = useState(false);
  const [krProposalsError, setKrProposalsError] = useState<string | null>(null);
  const [proposalBusyId, setProposalBusyId] = useState<string | null>(null);

  const loadDeliveries = useCallback(
    async (krId: string): Promise<void> => {
      setDeliveries((prev) => ({ ...prev, [krId]: { status: "loading", items: prev[krId]?.items ?? [], error: null } }));
      try {
        const rows = await listKrDeliveries(project.key, krId);
        setDeliveries((prev) => ({ ...prev, [krId]: { status: "ready", items: Array.isArray(rows) ? rows : [], error: null } }));
      } catch (cause) {
        setDeliveries((prev) => ({ ...prev, [krId]: { status: "error", items: prev[krId]?.items ?? [], error: fieldErrorText(cause) } }));
      }
    },
    [project.key],
  );

  const loadKrProposals = useCallback(async (): Promise<void> => {
    setKrProposalsLoading(true);
    setKrProposalsError(null);
    try {
      const rows = await listKrProposals(project.key, "proposed");
      setKrProposals(Array.isArray(rows) ? rows : []);
    } catch (cause) {
      setKrProposalsError(fieldErrorText(cause));
    } finally {
      setKrProposalsLoading(false);
    }
  }, [project.key]);

  useEffect(() => {
    void loadKrProposals();
  }, [loadKrProposals]);

  // Shared refresh after KrLifecycleActions/KrProposeButton mutations: reload space data (classic
  // keyResults), pending proposals, and any expanded delivery-evidence lists.
  const refreshGov = async (): Promise<void> => {
    await actions.refreshSpace({ silent: true });
    await loadKrProposals();
    for (const krId of Object.keys(deliveriesOpen)) {
      if (deliveriesOpen[krId]) await loadDeliveries(krId);
    }
  };

  const decideProposal = async (proposal: KrProposalRow, decision: "approve" | "reject"): Promise<void> => {
    if (proposalBusyId) return;
    setProposalBusyId(proposal.proposalId);
    setGovError(null);
    try {
      if (decision === "approve") {
        await approveKrProposal(project.key, proposal.proposalId);
        actions.setNotice("ok", `已采纳关键成果提案「${proposal.title}」，已写入关键成果。`);
      } else {
        await rejectKrProposal(project.key, proposal.proposalId);
        actions.setNotice("ok", `已拒绝关键成果提案「${proposal.title}」。`);
      }
      await refreshGov();
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setProposalBusyId(null);
    }
  };

  const adoptLegacy = async (kr: ProjectKeyResultDto): Promise<void> => {
    if (govBusy) return;
    setGovBusy(`adopt:${kr.krId}`);
    setGovError(null);
    try {
      await adoptLegacyKeyResult(project.key, kr.krId, {
        title: kr.title,
        deliverable: kr.deliverable,
        visibleOutcome: kr.visibleOutcome,
        acceptance: kr.acceptance,
        requiredKinds: kr.requiredKinds,
        deliverableSpec: kr.deliverableSpec,
        note: "历史关键成果认可",
      });
      actions.setNotice("ok", `已认可「${kr.title}」为正式关键成果。`);
      await refreshGov();
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setGovBusy(null);
    }
  };

  const toggleDeliveries = (krId: string): void => {
    const nextOpen = !deliveriesOpen[krId];
    setDeliveriesOpen((prev) => ({ ...prev, [krId]: nextOpen }));
    if (nextOpen) void loadDeliveries(krId);
  };

  const runRetire = async (kr: ProjectKeyResultDto): Promise<void> => {
    if (govBusy) return;
    setGovBusy(`retire:${kr.krId}`);
    setGovError(null);
    try {
      await retireKeyResult(project.key, kr.krId);
      setConfirmRetireKr(null);
      actions.setNotice("ok", `关键成果「${kr.title}」已退役，历史与证据都保留。`);
      await actions.refreshSpace({ silent: true });
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setGovBusy(null);
    }
  };

  const runReopen = async (kr: ProjectKeyResultDto): Promise<void> => {
    if (govBusy) return;
    setGovBusy(`reopen:${kr.krId}`);
    setGovError(null);
    try {
      await reopenKeyResult(project.key, kr.krId);
      setConfirmReopenKr(null);
      actions.setNotice("ok", `关键成果「${kr.title}」已重新开启。`);
      await actions.refreshSpace({ silent: true });
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setGovBusy(null);
    }
  };

  const decideDelivery = async (
    kr: ProjectKeyResultDto,
    delivery: KrDeliveryRow,
    verdict: "accept" | "reject",
  ): Promise<void> => {
    if (govBusy) return;
    setGovBusy(`${verdict}:${kr.krId}:${delivery.deliveryId}`);
    setGovError(null);
    try {
      const result =
        verdict === "accept"
          ? await acceptKrDelivery(project.key, kr.krId, delivery.deliveryId)
          : await rejectKrDelivery(project.key, kr.krId, delivery.deliveryId);
      const achieved = verdict === "accept" && result && result.achieved === true;
      const missing = result && Array.isArray(result.missingKinds) && result.missingKinds.length > 0 ? result.missingKinds : [];
      actions.setNotice(
        "ok",
        verdict === "accept"
          ? achieved
            ? `已通过这条交付证据，「${kr.title}」已达成。`
            : `已通过这条交付证据${missing.length > 0 ? `；还缺 ${missing.map((k) => (k === "link" ? "链接" : "文件路径")).join("、")} 类型的证据` : ""}。`
          : `已退回这条交付证据，「${kr.title}」回到再改。`,
      );
      await actions.refreshSpace({ silent: true });
      await loadDeliveries(kr.krId);
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setGovBusy(null);
    }
  };

  return (
    <section aria-label="项目设置" className="sf-field-settings" data-settings-space={project.id}>
      <aside className="sf-field-anchors" aria-label="项目设置分组直达">
        {SETTINGS_ANCHORS.map((anchor) => (
          <button
            key={anchor.id}
            type="button"
            className="sf-field-anchor-btn"
            data-active={activeSubpage === anchor.id ? "true" : "false"}
            data-anchor-target={anchor.id}
            aria-current={activeSubpage === anchor.id ? "page" : undefined}
            aria-controls={`field-settings-${anchor.id}`}
            onClick={() => jumpTo(anchor.id)}
          >
            {anchor.label}
          </button>
        ))}
        {props.openSession ? (
          <span className="sf-field-muted" style={{ padding: "6px 4px 0" }}>
            会话内容在左侧会话列表打开；带来源的会话可直接从这里跳到原对话。
          </span>
        ) : null}
      </aside>

      <div className="sf-field-settings-main" data-active-subpage={activeSubpage}>
        {/* ── 1. 目标文档 ─────────────────────────────────────────────── */}
        {activeSubpage === "goal" ? (
        <section className="sf-field-block" id="field-settings-goal" aria-label="目标文档">
          <div className="sf-field-block-head">
            <h2 className="sf-field-block-title">目标文档</h2>
            <div className="sf-field-row">
              {goalDirty ? (
                <span className="sf-field-badge" data-tone="gold">
                  有未保存的修改
                </span>
              ) : null}
              {!goalEditing ? (
                <SfButton
                  id="field-goal-edit-btn"
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setGoalError(null);
                    actions.patchLocal({ goalDraft: goalContent });
                  }}
                >
                  编辑目标
                </SfButton>
              ) : null}
            </div>
          </div>
          <p className="sf-field-hint">
            目标文档是这个现场的方向说明；保存后会写入真实项目记录。离开前若有未保存的修改，会先请你确认。
          </p>

          {goalEditing ? (
            <div className="sf-field-form-field">
              <SfTextarea
                aria-label="编辑目标文档"
                value={localGoalDraft ?? ""}
                rows={4}
                maxAutoHeight={180}
                disabled={goalBusy}
                placeholder="写清楚这个现场要达成什么……"
                onChange={(event) => actions.patchLocal({ goalDraft: event.target.value })}
              />
              {goalError ? (
                <div className="sf-field-alert" role="alert" data-testid="field-goal-error">
                  {goalError}
                </div>
              ) : null}
              <div className="sf-field-row">
                <SfButton id="field-goal-save-btn" size="sm" variant="primary" loading={goalBusy} disabled={goalBusy} onClick={() => void saveGoal()}>
                  保存目标
                </SfButton>
                <SfButton
                  size="sm"
                  variant="ghost"
                  disabled={goalBusy}
                  onClick={() => {
                    setGoalError(null);
                    actions.patchLocal({ goalDraft: null });
                  }}
                >
                  取消修改
                </SfButton>
              </div>
            </div>
          ) : (
            <div className="sf-field-text-block" data-testid="field-goal-content">
              {goalContent || "还没有填写目标文档。点「编辑目标」写下这个现场要达成什么。"}
            </div>
          )}
          {goalRosterError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-goal-roster-error">
              <span>目标提案与讨论没有读取成功：{goalRosterError}</span>
              <SfButton size="sm" variant="secondary" onClick={() => void reloadGoalRoster()}>
                重试
              </SfButton>
            </div>
          ) : null}

          <div className="sf-field-soft-card" data-testid="field-goal-proposals">
            <div className="sf-field-row-between sf-field-row">
              <span className="sf-field-label">目标修改提案（待你拍板才生效）</span>
              {detail.pendingGoalProposals && detail.pendingGoalProposals > 0 ? (
                <span className="sf-field-badge" data-tone="gold" data-testid="field-goal-pending-count">
                  待你决定 {detail.pendingGoalProposals} 项
                </span>
              ) : null}
              {goalRosterLoading ? <span className="sf-field-muted">正在读取提案与讨论…</span> : null}
            </div>
            {goalDecisionError ? (
              <div className="sf-field-alert" role="alert" data-testid="field-goal-decision-error">
                {goalDecisionError}
              </div>
            ) : null}
            {pendingGoalProposals.length === 0 ? (
              <span className="sf-field-muted">目前没有待你决定的目标修改提案。</span>
            ) : (
              pendingGoalProposals.map((proposal) => (
                <div key={proposal.proposalId} className="sf-field-kr-item" data-goal-proposal={proposal.proposalId}>
                  <div className="sf-field-kr-head">
                    <span className="sf-field-kr-title">{proposal.title || "目标修改提案"}</span>
                    <span className="sf-field-badge" data-tone="gold">
                      基于第 {proposal.baseVersion ?? "?"} 版
                    </span>
                  </div>
                  <p className="sf-field-kr-desc" data-testid={`field-goal-proposal-content-${proposal.proposalId}`}>
                    {proposal.proposedContent || "（提案没有填写内容）"}
                  </p>
                  {proposal.rationale ? <span className="sf-field-muted">提议理由：{proposal.rationale}</span> : null}
                  <span className="sf-field-muted">
                    提案来源：{proposal.proposedById
                      ? proposal.proposedByKind === "human"
                        ? "本人"
                        : proposal.proposedById
                      : "推进组"}{" "}
                    · {formatDateTime(proposal.createdAt)}
                  </span>
                  <div className="sf-field-row">
                    <SfButton
                      id={`field-goal-proposal-approve-${proposal.proposalId}`}
                      size="sm"
                      variant="secondary"
                      loading={goalDecisionBusyId === proposal.proposalId}
                      disabled={goalDecisionBusyId !== null}
                      onClick={() => void decideGoalProposalAction(proposal, "approve")}
                    >
                      采纳这份目标修改
                    </SfButton>
                    <SfButton
                      id={`field-goal-proposal-reject-${proposal.proposalId}`}
                      size="sm"
                      variant="ghost"
                      disabled={goalDecisionBusyId !== null}
                      onClick={() => void decideGoalProposalAction(proposal, "reject")}
                    >
                      不采纳
                    </SfButton>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="sf-field-soft-card" data-testid="field-goal-discussion">
            <span className="sf-field-label">目标讨论（推进组）</span>
            {goalMessages.length === 0 ? (
              <span className="sf-field-muted">还没有关于目标的讨论记录。</span>
            ) : (
              <div className="sf-field-feed" aria-label="目标讨论记录">
                {goalMessages.map((message, index) => (
                  <div key={message.messageId || index} className="sf-field-feed-card" data-feed-kind="goal-discussion">
                    <div className="sf-field-feed-meta">
                      <span className="sf-field-feed-label">{message.botName || message.actor || "推进组"}</span>
                      <span>{formatDateTime(message.createdAt)}</span>
                    </div>
                    <p className="sf-field-feed-text">{message.body}</p>
                  </div>
                ))}
              </div>
            )}
            {goalPostError ? (
              <div className="sf-field-alert" role="alert" data-testid="field-goal-post-error">
                {goalPostError}
              </div>
            ) : null}
            <div className="sf-field-row">
              <SfInput
                aria-label="目标讨论问题"
                placeholder="写下想和推进组确认的问题…"
                value={goalQuestion}
                disabled={goalPostBusy}
                style={{ flex: "1 1 260px" }}
                onChange={(event) => setGoalQuestion(event.target.value)}
              />
              <SfButton
                id="field-goal-question-send"
                data-sf-cap="steering.send"
                size="sm"
                variant="secondary"
                loading={goalPostBusy}
                disabled={goalPostBusy || !goalQuestion.trim() || !goalRoster?.steeringRoom}
                onClick={() => void sendGoalQuestion()}
              >
                发到推进组讨论
              </SfButton>
            </div>
            {!goalRoster?.steeringRoom && !goalRosterLoading ? (
              <span className="sf-field-muted">这个现场还没有可用的推进组讨论。</span>
            ) : null}
          </div>
        </section>
        ) : null}

        {/* ── 2. 会话归属（只读复用 project-follow 已验证的「项目会话」面板） ── */}
        {activeSubpage === "sessions" ? (
        <section className="sf-field-block" id="field-settings-sessions" aria-label="会话归属">
          <p className="sf-field-hint">
            已绑定会话的岗位、伙伴、执行位置/模型、跨端高级模式与「一步新建并绑定项目会话」都在下方完整沿用项目跟进里验证过的设置面板；解绑与重新绑定同样走真实接口。
          </p>
          <p className="sf-field-hint">
            提示：解绑后重新绑定默认以「执行成员」身份加入；如原为负责人或项目经理，请重新在下方会话设置或「花名册」里设置岗位。
          </p>
          <FieldSessionsPanel
            project={detail}
            sessions={sessions}
            settings={settings}
            outcomes={outcomes}
            bots={bots}
            initialBotId={localPrefillBotId}
            openSession={props.openSession}
            onPatchData={(patch) => props.onPatchData(patch)}
            onRefreshSessions={refreshSessionsForPanel}
          />
        </section>
        ) : null}
        {/* ── 3. 花名册 ─────────────────────────────────────────────── */}
        {activeSubpage === "roster" ? (
        <section className="sf-field-block" id="field-settings-roster" aria-label="花名册">
          <div className="sf-field-block-head">
            <h2 className="sf-field-block-title" data-testid="field-roster-title">花名册</h2>
            <div className="sf-field-row">
              <span className="sf-field-block-sub" data-testid="field-roster-counts">
                活跃成员 {activeSessions.length}
                {archivedSessions.length > 0 ? ` · 已归档 ${archivedSessions.length}` : ""} · 封闭三种岗位 · 项目经理全现场唯一
              </span>
              <SfButton
                id="field-roster-refresh"
                data-testid="field-roster-refresh"
                size="sm"
                variant="ghost"
                icon={<SfRefreshIcon size={15} strokeWidth={1.5} />}
                loading={sessionsRefreshing}
                disabled={sessionsRefreshing}
                onClick={() => void refreshSessionsFromServer()}
              >
                刷新名册
              </SfButton>
            </div>
          </div>
          {sessionsRefreshError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-roster-refresh-error">
              <span>名册刷新没有成功：{sessionsRefreshError}</span>
              <SfButton size="sm" variant="secondary" onClick={() => void refreshSessionsFromServer()}>
                重试
              </SfButton>
            </div>
          ) : null}
          {roleError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-role-error">
              {roleError}
            </div>
          ) : null}
          {sessions.length === 0 ? (
            <p className="sf-field-muted">还没有成员。先在上面「会话归属」里绑定会话。</p>
          ) : activeSessions.length === 0 ? (
            <p className="sf-field-muted">当前没有活跃成员；已归档/历史绑定见下方，仍可在「会话归属」解除关联。</p>
          ) : (
            activeSessions.map((session) => {
              const busy = roleBusyUid === session.sessionUid;
              return (
                <div key={session.sessionUid} className="sf-field-session" data-roster-row={session.sessionUid}>
                  <div className="sf-field-session-top">
                    <div className="sf-field-session-info">
                      <span className="sf-field-session-name">{sessionDisplayName(session)}</span>
                      <span className="sf-field-session-meta">
                        {session.botName ? `伙伴：${session.botName} · ` : ""}
                        {session.streamName ? `所属分组：${session.streamName}` : "未分组"}
                      </span>
                    </div>
                    <div className="sf-field-session-actions" data-sf-cap="roster.assign" role="group" aria-label={`${sessionDisplayName(session)} 的岗位`}>
                      {ROLE_OPTIONS.map((option) => {
                        const active = session.roleKey === option.key;
                        return (
                          <button
                            key={option.key}
                            type="button"
                            className="sf-field-chip"
                            data-active={active ? "true" : "false"}
                            data-role-key={option.key}
                            data-role-target={session.sessionUid}
                            aria-pressed={active}
                            disabled={busy}
                            onClick={() => assignRole(session, option.key)}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  {leaderPick && leaderPick.uid === session.sessionUid ? (
                    <div className="sf-field-confirm-row is-soft">
                      <span>把「{sessionDisplayName(session)}」设为负责人，需要指定一个所属分组：</span>
                      <div className="sf-field-row">
                        <SfSelect
                          value={leaderPick.streamId}
                          options={activeStreams.map((s) => ({ value: s.streamId, label: s.name }))}
                          onChange={(value) => setLeaderPick((prev) => (prev ? { ...prev, streamId: value } : prev))}
                          ariaLabel="负责人所属分组"
                          disabled={busy}
                        />
                        <SfButton
                          id={`field-leader-confirm-${session.sessionUid}`}
                          size="sm"
                          variant="secondary"
                          loading={busy}
                          disabled={busy || !leaderPick.streamId}
                          onClick={() => void patchRole(session, { role: "leader", streamId: leaderPick.streamId })}
                        >
                          确认设为负责人
                        </SfButton>
                        <SfButton size="sm" variant="ghost" disabled={busy} onClick={() => setLeaderPick(null)}>
                          取消
                        </SfButton>
                      </div>
                    </div>
                  ) : null}
                  {pmConfirmUid === session.sessionUid ? (
                    <div className="sf-field-confirm-row">
                      <span>
                        本现场已有项目经理。确认把项目经理交接给「{sessionDisplayName(session)}」？原项目经理会转回普通成员，需要你明确确认。
                      </span>
                      <div className="sf-field-row">
                        <SfButton
                          id={`field-pm-confirm-${session.sessionUid}`}
                          size="sm"
                          variant="secondary"
                          loading={busy}
                          disabled={busy}
                          onClick={() => void patchRole(session, { role: "pm", confirmPmHandover: true })}
                        >
                          确认交接
                        </SfButton>
                        <SfButton size="sm" variant="ghost" disabled={busy} onClick={() => setPmConfirmUid(null)}>
                          取消
                        </SfButton>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
          {archivedSessions.length > 0 ? (
            <div className="sf-field-roster-archived" data-testid="field-roster-archived">
              <div className="sf-field-row-between sf-field-row">
                <span className="sf-field-label">已归档 · 历史绑定（{archivedSessions.length}）</span>
                <span className="sf-field-muted">岗位与历史保留；不可投递，仍可解除关联</span>
              </div>
              {archivedSessions.map((session) => (
                <div key={session.sessionUid} className="sf-field-session is-archived" data-roster-archived={session.sessionUid}>
                  <div className="sf-field-session-top">
                    <div className="sf-field-session-info">
                      <span className="sf-field-session-name">{sessionDisplayName(session)}</span>
                      <span className="sf-field-session-meta">
                        {roleKeyLabel(session.roleKey)}
                        {session.botName ? ` · 伙伴：${session.botName}` : ""}
                        {session.streamName ? ` · 所属分组：${session.streamName}` : ""}
                      </span>
                    </div>
                    <span className="sf-field-badge" data-tone="plain">
                      已归档 · 历史绑定
                    </span>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </section>
        ) : null}

        {/* ── 4. 项目状态与参数 ──────────────────────────────────────── */}
        {activeSubpage === "params" ? (
        <section className="sf-field-block" id="field-settings-params" aria-label="项目状态与参数">
          <div className="sf-field-block-head">
            <h2 className="sf-field-block-title">项目状态与参数</h2>
            <div className="sf-field-row">
              <span className="sf-field-badge" data-tone={detail.archived ? "plain" : "emerald"} data-testid="field-project-status">
                {detail.archived ? "已归档" : project.classicStatus === "paused" ? "已暂停" : "推进中"}
              </span>
              {paramsDirty ? (
                <span className="sf-field-badge" data-tone="gold">
                  参数有未保存的修改
                </span>
              ) : null}
            </div>
          </div>
          <p className="sf-field-hint">
            这里只有后端真实保存的项目参数：管理席位与自动催收轮数。保存后会按服务端返回的最新值回显。
          </p>
          <div className="sf-field-row" style={{ alignItems: "flex-start" }}>
            <div className="sf-field-form-field" style={{ flex: "1 1 240px", minWidth: 220 }}>
              <span className="sf-field-label">项目经理席位（管理会话）</span>
              <SfSelect
                value={draft.managerSessionUid ?? ""}
                options={managerOptions}
                onChange={(value) => updateDraft({ managerSessionUid: value ? value : null })}
                ariaLabel="项目经理席位"
                disabled={paramsBusy}
              />
              <span className="sf-field-muted">只能指定现任项目经理会话，或暂不指定。</span>
            </div>
            <div className="sf-field-form-field" style={{ flex: "0 1 200px", minWidth: 170 }}>
              <span className="sf-field-label">自动催收最多几轮</span>
              <SfSelect
                value={draft.maxNudgeRounds}
                options={ROUND_OPTIONS}
                onChange={(value) => updateDraft({ maxNudgeRounds: value })}
                ariaLabel="自动催收轮数"
                disabled={paramsBusy}
              />
            </div>
          </div>
          {paramsError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-params-error">
              {paramsError}
            </div>
          ) : null}
          <div className="sf-field-row">
            <SfButton
              id="field-params-save-btn"
              data-sf-cap="proj.edit"
              size="sm"
              variant="secondary"
              loading={paramsBusy}
              disabled={paramsBusy || !paramsDirty}
              onClick={() => void saveParams()}
            >
              保存参数
            </SfButton>
            <SfButton
              size="sm"
              variant="ghost"
              disabled={paramsBusy || localSettingsDraft === null}
              onClick={() => {
                setParamsError(null);
                actions.patchLocal({ settingsDraft: null });
              }}
            >
              撤销改动
            </SfButton>
          </div>

          <div className="sf-field-soft-card">
            <span className="sf-field-label">归档这个现场</span>
            <span className="sf-field-muted">
              归档后现场会收进左上角标题下拉的「已归档」分段，仍可在那里或「全部现场管理」里找到并恢复；不会删除成果、资料与会话记录。
            </span>
            {archiveError ? (
              <div className="sf-field-alert" role="alert">
                {archiveError}
              </div>
            ) : null}
            {confirmArchive && !detail.archived ? (
              <div className="sf-field-confirm-row">
                <span>确认归档「{project.name}」？归档后可随时恢复。</span>
                <div className="sf-field-row">
                  <SfButton size="sm" variant="secondary" loading={archiveBusy} disabled={archiveBusy} onClick={() => void toggleArchive()}>
                    确认归档
                  </SfButton>
                  <SfButton size="sm" variant="ghost" disabled={archiveBusy} onClick={() => setConfirmArchive(false)}>
                    取消
                  </SfButton>
                </div>
              </div>
            ) : (
              <div className="sf-field-row">
                <SfButton
                  id="field-archive-btn"
                  data-sf-cap="proj.archive"
                  size="sm"
                  variant="secondary"
                  loading={archiveBusy}
                  disabled={archiveBusy}
                  onClick={() => {
                    if (detail.archived) void toggleArchive();
                    else setConfirmArchive(true);
                  }}
                >
                  {detail.archived ? "恢复这个现场" : "归档这个现场"}
                </SfButton>
              </div>
            )}
          </div>
        </section>
        ) : null}

        {/* ── 4b. 目录与协作（原孤儿块，独立子页） ─────────────────── */}
        {activeSubpage === "collab" ? (
        <section className="sf-field-block" id="field-settings-collab" aria-label="目录与协作">
          <div className="sf-field-block-head">
            <h2 className="sf-field-block-title">目录与协作</h2>
            <span className="sf-field-block-sub">绑成果根目录、建分组、推进组图片、恢复放行与释放写面</span>
          </div>
          <FieldCollabToolsSection projectKey={project.key} />
        </section>
        ) : null}

        {/* ── 5. 项目治理 ───────────────────────────────────────────── */}
        {activeSubpage === "governance" ? (
        <section className="sf-field-block" id="field-settings-governance" aria-label="项目治理">
          <div className="sf-field-block-head">
            <h2 className="sf-field-block-title">项目治理</h2>
            <div className="sf-field-row">
              <span className="sf-field-block-sub" data-testid="field-governance-counts">
                当前 {krCounts.current} · 已退役 {krCounts.retired}
                {krCounts.legacy > 0 ? ` · 历史未评审 ${krCounts.legacy}` : ""}
              </span>
              <SfButton size="sm" variant="ghost" icon={<SfRefreshIcon size={15} strokeWidth={1.5} />} onClick={() => void actions.refreshSpace({ silent: true })}>
                刷新
              </SfButton>
            </div>
          </div>
          <p className="sf-field-hint">
            完整的项目治理都在这里：提议/修订关键成果（修订携带版本号防覆盖）、认可历史遗留成果、退役与重新开启；交付证据可提交、重验、撤回、通过或退回，是否达成都按必需交付类型与数量真实判断。
          </p>
          <div className="sf-field-row" data-testid="field-kr-tools">
            <KrProposeButton projectKey={project.key} onChanged={() => void refreshGov()} />
          </div>
          <div className="sf-field-soft-card" data-testid="field-kr-proposals">
            <div className="sf-field-row-between sf-field-row">
              <span className="sf-field-label">关键成果提案（待你认可后才生效）</span>
              {krProposalsLoading ? <span className="sf-field-muted">正在读取提案…</span> : null}
            </div>
            {krProposalsError ? (
              <div className="sf-field-alert" role="alert">
                <span>关键成果提案没有读取成功：{krProposalsError}</span>
                <SfButton size="sm" variant="secondary" onClick={() => void loadKrProposals()}>
                  重试
                </SfButton>
              </div>
            ) : null}
            {!krProposalsLoading && !krProposalsError && krProposals.length === 0 ? (
              <span className="sf-field-muted">目前没有待你认可的关键成果提案。</span>
            ) : null}
            {krProposals.map((proposal) => (
              <div key={proposal.proposalId} className="sf-field-kr-item" data-kr-proposal={proposal.proposalId}>
                <div className="sf-field-kr-head">
                  <span className="sf-field-kr-title">{proposal.title}</span>
                  <span className="sf-field-badge" data-tone="gold">
                    {proposal.kind === "revise" ? "修订提案" : "新建提案"}
                  </span>
                </div>
                <p className="sf-field-kr-desc">交付什么：{proposal.deliverable}</p>
                <p className="sf-field-kr-desc">最终看到什么：{proposal.visibleOutcome}</p>
                <p className="sf-field-kr-desc">验收标准：{proposal.acceptance}</p>
                <span className="sf-field-muted">
                  需要的交付类型：
                  {(proposal.requiredKinds && proposal.requiredKinds.length > 0
                    ? proposal.requiredKinds.map((kind) => (kind === "link" ? "链接" : "文件路径"))
                    : ["未注明"]
                  ).join("、")}
                </span>
                {proposal.rationale ? <p className="sf-field-kr-desc">理由：{proposal.rationale}</p> : null}
                <div className="sf-field-row">
                  <SfButton
                    id={`field-kr-proposal-approve-${proposal.proposalId}`}
                    data-sf-cap="kr.approve"
                    size="sm"
                    variant="secondary"
                    loading={proposalBusyId === proposal.proposalId}
                    disabled={proposalBusyId !== null}
                    onClick={() => void decideProposal(proposal, "approve")}
                  >
                    采纳这份提案
                  </SfButton>
                  <SfButton
                    id={`field-kr-proposal-reject-${proposal.proposalId}`}
                    size="sm"
                    variant="ghost"
                    disabled={proposalBusyId !== null}
                    onClick={() => void decideProposal(proposal, "reject")}
                  >
                    不采纳
                  </SfButton>
                </div>
              </div>
            ))}
          </div>
          {props.classicError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-classic-error">
              关键成果没有读取成功：{props.classicError}
            </div>
          ) : null}
          {govError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-governance-error">
              {govError}
            </div>
          ) : null}

          {keyResults.length === 0 ? (
            <p className="sf-field-muted">
              {props.classicError ? "等关键成果读取成功后，这里会列出它们。" : "这个现场还没有关键成果。"}
            </p>
          ) : (
            keyResults.map((kr) => {
              const retiring = confirmRetireKr === kr.krId;
              const reopening = confirmReopenKr === kr.krId;
              const showDeliveries = deliveriesOpen[kr.krId] === true;
              const deliveryState = deliveries[kr.krId];
              const busyRetire = govBusy === `retire:${kr.krId}`;
              const busyReopen = govBusy === `reopen:${kr.krId}`;
              return (
                <div key={kr.krId} className="sf-field-kr-item" data-kr-id={kr.krId}>
                  <div className="sf-field-kr-head">
                    <span className="sf-field-kr-title">{kr.title}</span>
                    <span className="sf-field-badge" data-tone={krTone(kr.lifecycle)} data-testid={`field-kr-lifecycle-${kr.krId}`}>
                      {krLifecycleLabel(kr.lifecycle)}
                    </span>
                  </div>
                  <p className="sf-field-kr-desc">交付什么：{kr.deliverable}</p>
                  <p className="sf-field-kr-desc">验收标准：{kr.acceptance}</p>
                  <dl className="sf-field-kv">
                    <dt>版本</dt>
                    <dd>v{kr.version}</dd>
                    <dt>负责人</dt>
                    <dd>{kr.ownerBotName || "未指定"}</dd>
                    <dt>证据</dt>
                    <dd>
                      已收录 {kr.validDeliveryCount} 条有效交付 · 待确认 {kr.pendingDeliveryCount} 条
                    </dd>
                    <dt>截止</dt>
                    <dd>{kr.dueAt ? formatDate(kr.dueAt) : "未设定"}</dd>
                    {kr.latestDeliveryAt ? (
                      <>
                        <dt>最近交付</dt>
                        <dd>{formatDateTime(kr.latestDeliveryAt)}</dd>
                      </>
                    ) : null}
                  </dl>
                  {retiring ? (
                    <div className="sf-field-confirm-row">
                      <span>确认退役「{kr.title}」？退役后保留历史与证据，之后仍可以重新开启。</span>
                      <div className="sf-field-row">
                        <SfButton
                          id={`field-kr-retire-confirm-${kr.krId}`}
                          size="sm"
                          variant="danger"
                          loading={busyRetire}
                          disabled={govBusy !== null}
                          onClick={() => void runRetire(kr)}
                        >
                          确认退役
                        </SfButton>
                        <SfButton size="sm" variant="ghost" disabled={busyRetire} onClick={() => setConfirmRetireKr(null)}>
                          取消
                        </SfButton>
                      </div>
                    </div>
                  ) : null}
                  {reopening ? (
                    <div className="sf-field-confirm-row is-soft">
                      <span>确认重新开启「{kr.title}」？重新开启后会回到进行中，可继续接收交付证据。</span>
                      <div className="sf-field-row">
                        <SfButton
                          id={`field-kr-reopen-confirm-${kr.krId}`}
                          size="sm"
                          variant="secondary"
                          loading={busyReopen}
                          disabled={govBusy !== null}
                          onClick={() => void runReopen(kr)}
                        >
                          确认重新开启
                        </SfButton>
                        <SfButton size="sm" variant="ghost" disabled={busyReopen} onClick={() => setConfirmReopenKr(null)}>
                          取消
                        </SfButton>
                      </div>
                    </div>
                  ) : null}
                  <div className="sf-field-row">
                    {kr.lifecycle === "retired" || kr.lifecycle === "achieved" || kr.lifecycle === "rework" || kr.lifecycle === "pending_acceptance" ? (
                      <SfButton
                        id={`field-kr-reopen-${kr.krId}`}
                        size="sm"
                        variant="secondary"
                        disabled={govBusy !== null}
                        onClick={() => {
                          setConfirmRetireKr(null);
                          setConfirmReopenKr(kr.krId);
                        }}
                      >
                        重新开启
                      </SfButton>
                    ) : null}
                    {kr.lifecycle !== "retired" ? (
                      <SfButton
                        id={`field-kr-retire-${kr.krId}`}
                        data-sf-cap="kr.retire"
                        size="sm"
                        variant="ghost"
                        disabled={govBusy !== null}
                        onClick={() => {
                          setConfirmReopenKr(null);
                          setConfirmRetireKr(kr.krId);
                        }}
                      >
                        退役
                      </SfButton>
                    ) : null}
                    <KrReviseButton projectKey={project.key} kr={kr} onChanged={async () => { await refreshGov(); }} />
                    <KrSubmitDeliveryButton projectKey={project.key} kr={kr} onChanged={async () => { await refreshGov(); }} />
                    {kr.lifecycle === "legacy_unreviewed" ? (
                      <SfButton
                        id={`field-kr-adopt-legacy-${kr.krId}`}
                        size="sm"
                        variant="secondary"
                        loading={govBusy === `adopt:${kr.krId}`}
                        disabled={govBusy !== null}
                        onClick={() => void adoptLegacy(kr)}
                      >
                        认可为正式关键成果
                      </SfButton>
                    ) : null}
                    <SfButton
                      id={`field-kr-deliveries-${kr.krId}`}
                      size="sm"
                      variant="ghost"
                      onClick={() => toggleDeliveries(kr.krId)}
                    >
                      {showDeliveries ? "收起交付证据" : "查看交付证据"}
                    </SfButton>
                  </div>
                  {showDeliveries ? (
                    <div className="sf-field-soft-card" data-kr-deliveries={kr.krId}>
                      {deliveryState?.status === "loading" && deliveryState.items.length === 0 ? (
                        <span className="sf-field-muted">正在读取交付证据…</span>
                      ) : null}
                      {deliveryState?.status === "error" ? (
                        <div className="sf-field-alert" role="alert">
                          <span>交付证据没有读取成功：{deliveryState.error}</span>
                          <SfButton size="sm" variant="secondary" onClick={() => void loadDeliveries(kr.krId)}>
                            重试
                          </SfButton>
                        </div>
                      ) : null}
                      {deliveryState?.status === "ready" && deliveryState.items.length === 0 ? (
                        <span className="sf-field-muted">这个关键成果还没有人提交交付证据。</span>
                      ) : null}
                      {(deliveryState?.items ?? []).map((delivery) => {
                        const target = delivery.targetUrl || delivery.targetText || "未记录交付位置";
                        const safe = /^https?:\/\//i.test(target);
                        return (
                          <div key={delivery.deliveryId} className="sf-field-session">
                            <div className="sf-field-session-top">
                              <div className="sf-field-session-info">
                                <span className="sf-field-session-name">
                                  {delivery.kind === "link" ? "链接交付" : "文件交付"} · {deliveryLifecycleLabel(delivery.lifecycle)}
                                  {delivery.validationStatus === "invalid" ? " · 校验未通过" : ""}
                                </span>
                                <span className="sf-field-session-meta">
                                  {safe ? (
                                    <a href={target} target="_blank" rel="noopener noreferrer" className="sf-field-linkbtn" style={{ padding: 0, minHeight: 0 }}>
                                      {target}
                                    </a>
                                  ) : (
                                    target
                                  )}
                                </span>
                                <span className="sf-field-session-meta">
                                  提交于 {formatDateTime(delivery.createdAt)}
                                  {delivery.note ? ` · 说明：${delivery.note}` : ""}
                                </span>
                              </div>
                              <div className="sf-field-session-actions">
                                {delivery.lifecycle === "submitted" ? (
                                  <>
                                    <SfButton
                                      id={`field-kr-delivery-accept-${delivery.deliveryId}`}
                                      size="sm"
                                      variant="secondary"
                                      loading={govBusy === `accept:${kr.krId}:${delivery.deliveryId}`}
                                      disabled={govBusy !== null}
                                      onClick={() => void decideDelivery(kr, delivery, "accept")}
                                    >
                                      通过
                                    </SfButton>
                                    <SfButton
                                      id={`field-kr-delivery-reject-${delivery.deliveryId}`}
                                      size="sm"
                                      variant="ghost"
                                      loading={govBusy === `reject:${kr.krId}:${delivery.deliveryId}`}
                                      disabled={govBusy !== null}
                                      onClick={() => void decideDelivery(kr, delivery, "reject")}
                                    >
                                      退回
                                    </SfButton>
                                    <KrDeliveryWithdrawButton
                                      projectKey={project.key}
                                      krId={kr.krId}
                                      deliveryId={delivery.deliveryId}
                                      onChanged={async () => { await refreshGov(); }}
                                    />
                                  </>
                                ) : null}
                                <KrDeliveryReverifyButton
                                  projectKey={project.key}
                                  krId={kr.krId}
                                  deliveryId={delivery.deliveryId}
                                  onChanged={async () => { await refreshGov(); }}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </section>
        ) : null}
      </div>
    </section>
  );
}
