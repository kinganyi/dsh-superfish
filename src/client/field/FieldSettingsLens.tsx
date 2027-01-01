/**
 * 「项目设置」 lens (`src/client/field/FieldSettingsLens.tsx`)
 * 目标文档 · 项目状态与参数 · 目录与协作 · 项目治理
 *
 * 左列是受控子页导航（activeSubpage 由 localAnchor 派生），右侧只展示当前分组的状态摘要、
 * 列表与操作入口；编辑、危险确认与证据审阅统一走 SfDialog，不在页面下方拼接表单。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfButton, SfDialog, SfInput, SfSelect, SfTextarea } from "../components/ui/index.ts";
import { SfRefreshIcon } from "../components/ui/icons.ts";
import {
  acceptKrDelivery,
  adoptLegacyKeyResult,
  approveKrProposal,
  decideGoalProposal,
  fieldErrorText,
  getN1Project,
  getProjectGoalRoster,
  listKrDeliveries,
  listKrProposals,
  postGoalDiscussion,
  rejectKrDelivery,
  rejectKrProposal,
  reopenKeyResult,
  retireKeyResult,
  saveProjectGoal,
  saveProjectSettings,
  setProjectArchived,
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
import { FieldCollabToolsSection } from "./FieldCollabToolsSection.tsx";
import {
  formatDate,
  formatDateTime,
  krLifecycleLabel,
  sessionDisplayName,
  splitKeyResults,
  splitSessions,
} from "./fieldModel.ts";
import type {
  FieldProject,
  FieldSettingsDraft,
  FieldSpaceActions,
  FieldSpaceData,
  N1ProjectDetail,
  N1ProjectSettings,
  N1SessionBinding,
  ProjectKeyResultDto,
} from "./types.ts";

export interface FieldSettingsLensProps {
  readonly project: FieldProject;
  readonly detail: N1ProjectDetail;
  readonly sessions: readonly N1SessionBinding[];
  readonly settings: N1ProjectSettings;
  readonly keyResults: readonly ProjectKeyResultDto[];
  readonly classicError: string | null;
  readonly localGoalDraft: string | null;
  readonly localSettingsDraft: FieldSettingsDraft | null;
  readonly localAnchor: string | null;
  readonly anchorSeq?: number;
  readonly actions: FieldSpaceActions;
  readonly onPatchData: (patch: Partial<FieldSpaceData>) => void;
}

const SETTINGS_ANCHORS: readonly { readonly id: SettingsSubpageId; readonly label: string }[] = [
  { id: "goal", label: "目标文档" },
  { id: "params", label: "项目状态与参数" },
  { id: "collab", label: "目录与协作" },
  { id: "governance", label: "项目治理" },
];

export type SettingsSubpageId = "goal" | "params" | "collab" | "governance";

/** 深链 / 旧值安全归一：未知锚点回落到第一项「目标文档」，右侧永不空白。 */
export function normalizeSettingsSubpage(anchor: string | null | undefined): SettingsSubpageId {
  const value = typeof anchor === "string" ? anchor.trim() : "";
  return SETTINGS_ANCHORS.some((item) => item.id === value) ? (value as SettingsSubpageId) : "goal";
}

const ROUND_OPTIONS = Array.from({ length: 11 }, (_, n) => ({
  value: String(n),
  label: n === 0 ? "0 轮（不自动催收）" : `${n} 轮`,
}));

function krTone(lifecycle: string): "emerald" | "gold" | "coral" | "plain" | "blue" {
  if (lifecycle === "achieved") return "emerald";
  if (lifecycle === "active") return "blue";
  if (lifecycle === "pending_acceptance" || lifecycle === "rework") return "gold";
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
  const { project, detail, sessions, settings, keyResults, localGoalDraft, localSettingsDraft, localAnchor, actions } = props;

  const activeStreams = (detail.streams ?? []).filter((s) => s.status === "active");
  const krCounts = useMemo(() => {
    const buckets = splitKeyResults(keyResults);
    return { current: buckets.current.length, retired: buckets.retired.length, legacy: buckets.legacy.length };
  }, [keyResults]);
  const goalContent = detail.goalContent ?? "";
  const goalEditing = localGoalDraft !== null;
  const goalDirty = goalEditing && (localGoalDraft ?? "") !== goalContent;

  const activeSubpage = normalizeSettingsSubpage(localAnchor);
  const handledAnchorRef = useRef<string>("");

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
  const [goalDiscardConfirm, setGoalDiscardConfirm] = useState(false);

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
      try {
        const fresh = await getN1Project(project.id);
        props.onPatchData({ detail: fresh });
      } catch {
        await actions.refreshSpace({ silent: true });
      }
      actions.setNotice("ok", decision === "approve" ? "已采纳目标修改提案。" : "已拒绝目标修改提案。");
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
      setGoalPostError("请先写下讨论问题。");
      return;
    }
    if (!goalRoster?.steeringRoom) {
      setGoalPostError("这个现场还没有可用的推进组讨论。");
      return;
    }
    setGoalPostBusy(true);
    setGoalPostError(null);
    try {
      const currentGoal = goalContent.trim();
      const lines = [
        "【项目目标讨论】" + `第 ${detail.goalVersion ?? 0} 版`,
        currentGoal || "（目标文档暂无内容）",
        "我的问题：" + question,
        "如需调整目标请提交修改提案，确认后再生效。",
      ];
      const threadId = goalMessages.length > 0 ? goalMessages[goalMessages.length - 1]!.threadId ?? undefined : undefined;
      const res = await postGoalDiscussion(project.key, lines.join("\n\n"), threadId);
      const status = res && typeof res.deliveryStatus === "string" && res.deliveryStatus ? res.deliveryStatus : "pending";
      actions.setNotice("ok", `已发到推进组讨论（状态：${status}）`);
      setGoalQuestion("");
      await reloadGoalRoster();
    } catch (cause) {
      setGoalPostError(fieldErrorText(cause));
    } finally {
      setGoalPostBusy(false);
    }
  };

  const openGoalDialog = (): void => {
    setGoalError(null);
    setGoalDiscardConfirm(false);
    if (localGoalDraft === null) actions.patchLocal({ goalDraft: goalContent });
  };

  const discardGoalDraft = (): void => {
    setGoalError(null);
    setGoalDiscardConfirm(false);
    actions.patchLocal({ goalDraft: null });
  };

  const requestGoalClose = (): void => {
    if (goalBusy) return;
    if (goalDirty) {
      setGoalDiscardConfirm(true);
      return;
    }
    discardGoalDraft();
  };

  const saveGoal = async (): Promise<void> => {
    if (goalBusy) return;
    const content = (localGoalDraft ?? "").trim();
    if (!content) {
      setGoalError("请填写目标内容。");
      return;
    }
    setGoalDiscardConfirm(false);
    setGoalBusy(true);
    setGoalError(null);
    try {
      await saveProjectGoal(project.id, content);
      props.onPatchData({ detail: { ...detail, goalContent: content } });
      actions.patchLocal({ goalDraft: null });
      actions.setNotice("ok", "目标文档已保存。");
    } catch (cause) {
      setGoalError(fieldErrorText(cause));
    } finally {
      setGoalBusy(false);
    }
  };

  const sessionBuckets = splitSessions(sessions);
  const activeSessions = sessionBuckets.active;
  const archivedSessions = sessionBuckets.archived;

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

  const pmSessions = activeSessions.filter((s) => s.roleKey === "pm");
  const managerOptions: { readonly value: string; readonly label: string }[] = [
    { value: "", label: "暂不指定项目经理席位" },
    ...pmSessions.map((s) => ({ value: s.sessionUid, label: `${sessionDisplayName(s)}（项目经理）` })),
  ];
  if (draft.managerSessionUid && !pmSessions.some((s) => s.sessionUid === draft.managerSessionUid)) {
    const staleArchived = archivedSessions.some((s) => s.sessionUid === draft.managerSessionUid);
    managerOptions.push({
      value: draft.managerSessionUid,
      label: staleArchived ? "当前记录的会话（已归档，不可投递）" : "当前记录的会话（已非项目经理）",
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
      actions.setNotice("ok", next ? "已归档，可在标题菜单恢复。" : "已恢复这个现场。");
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
  const [krConfirm, setKrConfirm] = useState<{
    readonly kr: ProjectKeyResultDto;
    readonly action: "retire" | "reopen";
  } | null>(null);
  const [deliveriesKr, setDeliveriesKr] = useState<ProjectKeyResultDto | null>(null);
  const deliveriesKrRef = useRef<ProjectKeyResultDto | null>(null);
  deliveriesKrRef.current = deliveriesKr;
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

  const refreshGov = async (): Promise<void> => {
    await actions.refreshSpace({ silent: true });
    await loadKrProposals();
    const openKr = deliveriesKrRef.current;
    if (openKr) await loadDeliveries(openKr.krId);
  };

  const openDeliveriesDialog = (kr: ProjectKeyResultDto): void => {
    setGovError(null);
    setDeliveriesKr(kr);
    void loadDeliveries(kr.krId);
  };

  const decideProposal = async (proposal: KrProposalRow, decision: "approve" | "reject"): Promise<void> => {
    if (proposalBusyId) return;
    setProposalBusyId(proposal.proposalId);
    setGovError(null);
    try {
      if (decision === "approve") {
        await approveKrProposal(project.key, proposal.proposalId);
        actions.setNotice("ok", `已采纳提案「${proposal.title}」。`);
      } else {
        await rejectKrProposal(project.key, proposal.proposalId);
        actions.setNotice("ok", `已拒绝提案「${proposal.title}」。`);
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

  const runRetire = async (kr: ProjectKeyResultDto): Promise<void> => {
    if (govBusy) return;
    setGovBusy(`retire:${kr.krId}`);
    setGovError(null);
    try {
      await retireKeyResult(project.key, kr.krId);
      setKrConfirm(null);
      actions.setNotice("ok", `关键成果「${kr.title}」已退役。`);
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
      setKrConfirm(null);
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
            ? `已通过交付证据，「${kr.title}」已达成。`
            : `已通过这条证据${missing.length > 0 ? `，还缺 ${missing.length} 类证据` : ""}。`
          : `已退回交付证据，「${kr.title}」回到修改。`,
      );
      await actions.refreshSpace({ silent: true });
      await loadDeliveries(kr.krId);
    } catch (cause) {
      setGovError(fieldErrorText(cause));
    } finally {
      setGovBusy(null);
    }
  };

  const activeDeliveryState = deliveriesKr ? deliveries[deliveriesKr.krId] : undefined;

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
      </aside>

      <div className="sf-field-settings-main" data-active-subpage={activeSubpage}>
        {/* 1. 目标文档 */}
        {activeSubpage === "goal" ? (
          <section className="sf-field-block" id="field-settings-goal" aria-label="目标文档">
            <div className="sf-field-block-head">
              <div className="sf-field-row">
                <span className="sf-field-badge" data-tone="plain">第 {detail.goalVersion ?? 0} 版</span>
                {goalDirty ? (
                  <span className="sf-field-badge" data-tone="gold">未保存</span>
                ) : null}
              </div>
              <SfButton id="field-goal-edit-btn" size="sm" variant="secondary" aria-haspopup="dialog" onClick={openGoalDialog}>
                编辑目标
              </SfButton>
            </div>
            <div className="sf-field-text-block" data-testid="field-goal-content">
              {goalContent || "还没有填写目标。"}
            </div>
            {goalRosterError ? (
              <div className="sf-field-alert" role="alert" data-testid="field-goal-roster-error">
                <span>提案与讨论读取失败：{goalRosterError}</span>
                <SfButton size="sm" variant="secondary" onClick={() => void reloadGoalRoster()}>
                  重试
                </SfButton>
              </div>
            ) : null}

            <div className="sf-field-soft-card" data-testid="field-goal-proposals">
              <div className="sf-field-row-between sf-field-row">
                <span className="sf-field-label">目标修改提案</span>
                {detail.pendingGoalProposals && detail.pendingGoalProposals > 0 ? (
                  <span className="sf-field-badge" data-tone="gold" data-testid="field-goal-pending-count">
                    待决定 {detail.pendingGoalProposals}
                  </span>
                ) : null}
                {goalRosterLoading ? <span className="sf-field-muted">正在读取…</span> : null}
              </div>
              {goalDecisionError ? (
                <div className="sf-field-alert" role="alert" data-testid="field-goal-decision-error">
                  {goalDecisionError}
                </div>
              ) : null}
              {pendingGoalProposals.length === 0 ? (
                <span className="sf-field-muted">暂无待决定提案。</span>
              ) : (
                pendingGoalProposals.map((proposal) => (
                  <div key={proposal.proposalId} className="sf-field-kr-item" data-goal-proposal={proposal.proposalId}>
                    <div className="sf-field-kr-head">
                      <span className="sf-field-kr-title">{proposal.title || "目标修改提案"}</span>
                      <span className="sf-field-badge" data-tone="gold">基于第 {proposal.baseVersion ?? "?"} 版</span>
                    </div>
                    <p className="sf-field-kr-desc" data-testid={`field-goal-proposal-content-${proposal.proposalId}`}>
                      {proposal.proposedContent || "（提案未填写内容）"}
                    </p>
                    {proposal.rationale ? <span className="sf-field-muted">理由：{proposal.rationale}</span> : null}
                    <span className="sf-field-muted">
                      {proposal.proposedById ? (proposal.proposedByKind === "human" ? "本人" : proposal.proposedById) : "推进组"}
                      {" · "}
                      {formatDateTime(proposal.createdAt)}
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
                        采纳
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
              <span className="sf-field-label">推进组讨论</span>
              {goalMessages.length === 0 ? (
                <span className="sf-field-muted">暂无讨论记录。</span>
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
                  placeholder="写下想讨论的问题…"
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
                  发到推进组
                </SfButton>
              </div>
              {!goalRoster?.steeringRoom && !goalRosterLoading ? (
                <span className="sf-field-muted">暂无可用推进组。</span>
              ) : null}
            </div>
          </section>
        ) : null}

        {/* 2. 项目状态与参数 */}
        {activeSubpage === "params" ? (
          <section className="sf-field-block" id="field-settings-params" aria-label="项目状态与参数">
            <div className="sf-field-block-head">
              <span className="sf-field-badge" data-tone={detail.archived ? "plain" : "emerald"} data-testid="field-project-status">
                {detail.archived ? "已归档" : project.classicStatus === "paused" ? "已暂停" : "推进中"}
              </span>
              {paramsDirty ? (
                <span className="sf-field-badge" data-tone="gold">参数有未保存的修改</span>
              ) : null}
            </div>
            <div className="sf-field-params-grid">
              <div className="sf-field-form-field">
                <span className="sf-field-label">项目经理席位</span>
                <SfSelect
                  value={draft.managerSessionUid ?? ""}
                  options={managerOptions}
                  onChange={(value) => updateDraft({ managerSessionUid: value ? value : null })}
                  ariaLabel="项目经理席位"
                  disabled={paramsBusy}
                />
              </div>
              <div className="sf-field-form-field">
                <span className="sf-field-label">自动催收轮数</span>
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

            <div className="sf-field-entry-row sf-field-archive-row">
              <div className="sf-field-entry-info">
                <span className="sf-field-entry-title">{detail.archived ? "恢复现场" : "归档现场"}</span>
                <span className="sf-field-entry-meta">成果、资料与会话记录都会保留</span>
              </div>
              <SfButton
                id="field-archive-btn"
                data-sf-cap="proj.archive"
                size="sm"
                variant="secondary"
                disabled={archiveBusy}
                onClick={() => {
                  setArchiveError(null);
                  setConfirmArchive(true);
                }}
              >
                {detail.archived ? "恢复这个现场" : "归档这个现场"}
              </SfButton>
            </div>
            {archiveError && !confirmArchive ? (
              <div className="sf-field-alert" role="alert">{archiveError}</div>
            ) : null}
          </section>
        ) : null}

        {/* 3. 目录与协作 */}
        {activeSubpage === "collab" ? (
          <section className="sf-field-block" id="field-settings-collab" aria-label="目录与协作">
            <FieldCollabToolsSection
              projectKey={project.key}
              rootCount={detail.rootPaths?.length ?? 0}
              streamCount={activeStreams.length}
            />
          </section>
        ) : null}

        {/* 4. 项目治理 */}
        {activeSubpage === "governance" ? (
          <section className="sf-field-block" id="field-settings-governance" aria-label="项目治理">
            <div className="sf-field-block-head">
              <span className="sf-field-block-sub" data-testid="field-governance-counts">
                当前 {krCounts.current} · 已退役 {krCounts.retired}
                {krCounts.legacy > 0 ? ` · 历史未评审 ${krCounts.legacy}` : ""}
              </span>
              <div className="sf-field-row" data-testid="field-kr-tools">
                <SfButton size="sm" variant="ghost" icon={<SfRefreshIcon size={15} strokeWidth={1.5} />} onClick={() => void actions.refreshSpace({ silent: true })}>
                  刷新
                </SfButton>
                <KrProposeButton projectKey={project.key} onChanged={() => void refreshGov()} />
              </div>
            </div>

            <div className="sf-field-soft-card" data-testid="field-kr-proposals">
              <div className="sf-field-row-between sf-field-row">
                <span className="sf-field-label">关键成果提案</span>
                {krProposalsLoading ? <span className="sf-field-muted">正在读取…</span> : null}
              </div>
              {krProposalsError ? (
                <div className="sf-field-alert" role="alert">
                  <span>提案读取失败：{krProposalsError}</span>
                  <SfButton size="sm" variant="secondary" onClick={() => void loadKrProposals()}>
                    重试
                  </SfButton>
                </div>
              ) : null}
              {!krProposalsLoading && !krProposalsError && krProposals.length === 0 ? (
                <span className="sf-field-muted">暂无待认可提案。</span>
              ) : null}
              {krProposals.map((proposal) => (
                <div key={proposal.proposalId} className="sf-field-kr-item" data-kr-proposal={proposal.proposalId}>
                  <div className="sf-field-kr-head">
                    <span className="sf-field-kr-title">{proposal.title}</span>
                    <span className="sf-field-badge" data-tone="gold">{proposal.kind === "revise" ? "修订提案" : "新建提案"}</span>
                  </div>
                  <p className="sf-field-kr-desc">交付：{proposal.deliverable}</p>
                  <p className="sf-field-kr-desc">结果：{proposal.visibleOutcome}</p>
                  <p className="sf-field-kr-desc">验收：{proposal.acceptance}</p>
                  <span className="sf-field-muted">
                    类型：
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
                      采纳提案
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
                关键成果读取失败：{props.classicError}
              </div>
            ) : null}
            {govError && !krConfirm && !deliveriesKr ? (
              <div className="sf-field-alert" role="alert" data-testid="field-governance-error">
                {govError}
              </div>
            ) : null}

            {keyResults.length === 0 ? (
              <p className="sf-field-muted">{props.classicError ? "关键成果读取中。" : "这个现场还没有关键成果。"}</p>
            ) : (
              keyResults.map((kr) => (
                <div key={kr.krId} className="sf-field-kr-item" data-kr-id={kr.krId}>
                  <div className="sf-field-kr-head">
                    <span className="sf-field-kr-title">{kr.title}</span>
                    <span className="sf-field-badge" data-tone={krTone(kr.lifecycle)} data-testid={`field-kr-lifecycle-${kr.krId}`}>
                      {krLifecycleLabel(kr.lifecycle)}
                    </span>
                  </div>
                  <p className="sf-field-kr-desc">交付：{kr.deliverable}</p>
                  <p className="sf-field-kr-desc">验收：{kr.acceptance}</p>
                  <dl className="sf-field-kv">
                    <dt>版本</dt>
                    <dd>v{kr.version}</dd>
                    <dt>负责人</dt>
                    <dd>{kr.ownerBotName || "未指定"}</dd>
                    <dt>证据</dt>
                    <dd>有效 {kr.validDeliveryCount} · 待确认 {kr.pendingDeliveryCount}</dd>
                    <dt>截止</dt>
                    <dd>{kr.dueAt ? formatDate(kr.dueAt) : "未设定"}</dd>
                    {kr.latestDeliveryAt ? (
                      <>
                        <dt>最近交付</dt>
                        <dd>{formatDateTime(kr.latestDeliveryAt)}</dd>
                      </>
                    ) : null}
                  </dl>
                  <div className="sf-field-row">
                    {kr.lifecycle === "retired" || kr.lifecycle === "achieved" || kr.lifecycle === "rework" || kr.lifecycle === "pending_acceptance" ? (
                      <SfButton
                        id={`field-kr-reopen-${kr.krId}`}
                        size="sm"
                        variant="secondary"
                        disabled={govBusy !== null}
                        onClick={() => {
                          setGovError(null);
                          setKrConfirm({ kr, action: "reopen" });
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
                          setGovError(null);
                          setKrConfirm({ kr, action: "retire" });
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
                      onClick={() => openDeliveriesDialog(kr)}
                    >
                      查看交付证据
                    </SfButton>
                  </div>
                </div>
              ))
            )}
          </section>
        ) : null}
      </div>

      {/* 目标编辑弹窗（含未保存保护） */}
      <SfDialog
        open={goalEditing}
        layoutKind="editor"
        title="编辑目标文档"
        subtitle={project.name}
        width={760}
        dismissOnBackdrop={false}
        panelClassName="sf-field-dialog-panel"
        onRequestClose={() => {
          if (goalBusy) return false;
          if (goalDirty) {
            setGoalDiscardConfirm(true);
            return false;
          }
          return true;
        }}
        onClose={() => discardGoalDraft()}
        footer={
          goalDiscardConfirm ? (
            <>
              <SfButton size="sm" variant="ghost" disabled={goalBusy} onClick={() => setGoalDiscardConfirm(false)}>
                继续编辑
              </SfButton>
              <SfButton size="sm" variant="danger" disabled={goalBusy} onClick={discardGoalDraft}>
                放弃修改
              </SfButton>
            </>
          ) : (
            <>
              <SfButton size="sm" variant="ghost" disabled={goalBusy} onClick={requestGoalClose}>
                取消修改
              </SfButton>
              <SfButton id="field-goal-save-btn" size="sm" variant="primary" loading={goalBusy} disabled={goalBusy} onClick={() => void saveGoal()}>
                保存目标
              </SfButton>
            </>
          )
        }
      >
        <div className="sf-field-dialog-form">
          {goalDiscardConfirm ? (
            <div className="sf-field-dialog-warn" role="alert">
              目标有未保存的修改，放弃后不可恢复。
            </div>
          ) : null}
          <SfTextarea
            aria-label="编辑目标文档"
            value={localGoalDraft ?? ""}
            rows={12}
            maxAutoHeight={360}
            disabled={goalBusy}
            placeholder="写清楚这个现场要达成什么…"
            onChange={(event) => {
              setGoalDiscardConfirm(false);
              actions.patchLocal({ goalDraft: event.target.value });
            }}
          />
          {goalError ? (
            <div className="sf-field-alert" role="alert" data-testid="field-goal-error">
              {goalError}
            </div>
          ) : null}
        </div>
      </SfDialog>

      {/* 归档 / 恢复现场确认弹窗 */}
      <SfDialog
        open={confirmArchive}
        layoutKind="confirm"
        kind="confirm"
        title={detail.archived ? "恢复这个现场" : "归档这个现场"}
        subtitle={project.name}
        width={480}
        dismissOnBackdrop={false}
        panelClassName="sf-field-dialog-panel"
        onRequestClose={() => !archiveBusy}
        onClose={() => {
          if (!archiveBusy) setConfirmArchive(false);
        }}
        footer={
          <>
            <SfButton size="sm" variant="ghost" disabled={archiveBusy} onClick={() => setConfirmArchive(false)}>
              取消
            </SfButton>
            <SfButton size="sm" variant={detail.archived ? "primary" : "danger"} loading={archiveBusy} disabled={archiveBusy} onClick={() => void toggleArchive()}>
              {detail.archived ? "确认恢复" : "确认归档"}
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <p>{detail.archived ? "确认恢复这个现场到进行中？" : `确认归档「${project.name}」？归档后可在标题菜单恢复。`}</p>
          {archiveError ? (
            <div className="sf-field-alert" role="alert">{archiveError}</div>
          ) : null}
        </div>
      </SfDialog>

      {/* KR 退役 / 重开确认弹窗 */}
      <SfDialog
        open={krConfirm !== null}
        layoutKind="confirm"
        kind="confirm"
        title={krConfirm?.action === "retire" ? "退役关键成果" : "重新开启关键成果"}
        subtitle={krConfirm?.kr.title}
        width={480}
        dismissOnBackdrop={false}
        panelClassName="sf-field-dialog-panel"
        onRequestClose={() => govBusy === null}
        onClose={() => {
          if (govBusy === null) setKrConfirm(null);
        }}
        footer={
          <>
            <SfButton size="sm" variant="ghost" disabled={govBusy !== null} onClick={() => setKrConfirm(null)}>
              取消
            </SfButton>
            <SfButton
              id={
                krConfirm
                  ? krConfirm.action === "retire"
                    ? `field-kr-retire-confirm-${krConfirm.kr.krId}`
                    : `field-kr-reopen-confirm-${krConfirm.kr.krId}`
                  : undefined
              }
              size="sm"
              variant={krConfirm?.action === "retire" ? "danger" : "primary"}
              loading={krConfirm ? govBusy === `${krConfirm.action === "retire" ? "retire" : "reopen"}:${krConfirm.kr.krId}` : false}
              disabled={govBusy !== null}
              onClick={() => {
                if (!krConfirm) return;
                if (krConfirm.action === "retire") void runRetire(krConfirm.kr);
                else void runReopen(krConfirm.kr);
              }}
            >
              {krConfirm?.action === "retire" ? "确认退役" : "确认重新开启"}
            </SfButton>
          </>
        }
      >
        <div className="sf-field-dialog-form">
          <p>
            {krConfirm?.action === "retire"
              ? "确认退役该关键成果？历史与证据会保留，之后可重新开启。"
              : "确认重新开启该关键成果？开启后可继续提交交付证据。"}
          </p>
          {govError && krConfirm ? (
            <div className="sf-field-alert" role="alert" data-testid="field-governance-error">
              {govError}
            </div>
          ) : null}
        </div>
      </SfDialog>

      {/* 交付证据审阅弹窗 */}
      <SfDialog
        open={deliveriesKr !== null}
        layoutKind="review"
        title="交付证据"
        subtitle={deliveriesKr?.title}
        width={880}
        panelClassName="sf-field-dialog-panel"
        onClose={() => setDeliveriesKr(null)}
        footer={
          <SfButton size="sm" variant="secondary" onClick={() => setDeliveriesKr(null)}>
            完成
          </SfButton>
        }
      >
        <div className="sf-field-dialog-form sf-field-delivery-dialog" data-kr-deliveries={deliveriesKr?.krId}>
          {govError && deliveriesKr ? (
            <div className="sf-field-alert" role="alert" data-testid="field-governance-error">
              {govError}
            </div>
          ) : null}
          {activeDeliveryState?.status === "loading" && activeDeliveryState.items.length === 0 ? (
            <span className="sf-field-hint">正在读取交付证据…</span>
          ) : null}
          {activeDeliveryState?.status === "error" ? (
            <div className="sf-field-alert" role="alert">
              <span>交付证据读取失败：{activeDeliveryState.error}</span>
              {deliveriesKr ? (
                <SfButton size="sm" variant="secondary" onClick={() => void loadDeliveries(deliveriesKr.krId)}>
                  重试
                </SfButton>
              ) : null}
            </div>
          ) : null}
          {activeDeliveryState?.status === "ready" && activeDeliveryState.items.length === 0 ? (
            <span className="sf-field-hint">还没有交付证据。</span>
          ) : null}
          {deliveriesKr
            ? (activeDeliveryState?.items ?? []).map((delivery) => {
                const target = delivery.targetUrl || delivery.targetText || "未记录交付位置";
                const safe = /^https?:\/\//i.test(target);
                return (
                  <div key={delivery.deliveryId} className="sf-field-dlg-item">
                    <div className="sf-field-dlg-item-main">
                      <span className="sf-field-dlg-item-title">
                        {delivery.kind === "link" ? "链接交付" : "文件交付"} · {deliveryLifecycleLabel(delivery.lifecycle)}
                        {delivery.validationStatus === "invalid" ? " · 校验未通过" : ""}
                      </span>
                      <span className="sf-field-dlg-item-meta">
                        {safe ? (
                          <a href={target} target="_blank" rel="noopener noreferrer" style={{ color: "var(--sf-accent)" }}>
                            {target}
                          </a>
                        ) : (
                          target
                        )}
                      </span>
                      <span className="sf-field-dlg-item-meta">
                        {formatDateTime(delivery.createdAt)}
                        {delivery.note ? ` · ${delivery.note}` : ""}
                      </span>
                    </div>
                    <div className="sf-field-row">
                      {delivery.lifecycle === "submitted" ? (
                        <>
                          <SfButton
                            id={`field-kr-delivery-accept-${delivery.deliveryId}`}
                            size="sm"
                            variant="secondary"
                            loading={govBusy === `accept:${deliveriesKr.krId}:${delivery.deliveryId}`}
                            disabled={govBusy !== null}
                            onClick={() => void decideDelivery(deliveriesKr, delivery, "accept")}
                          >
                            通过
                          </SfButton>
                          <SfButton
                            id={`field-kr-delivery-reject-${delivery.deliveryId}`}
                            size="sm"
                            variant="ghost"
                            loading={govBusy === `reject:${deliveriesKr.krId}:${delivery.deliveryId}`}
                            disabled={govBusy !== null}
                            onClick={() => void decideDelivery(deliveriesKr, delivery, "reject")}
                          >
                            退回
                          </SfButton>
                          <KrDeliveryWithdrawButton
                            projectKey={project.key}
                            krId={deliveriesKr.krId}
                            deliveryId={delivery.deliveryId}
                            onChanged={async () => { await refreshGov(); }}
                          />
                        </>
                      ) : null}
                      <KrDeliveryReverifyButton
                        projectKey={project.key}
                        krId={deliveriesKr.krId}
                        deliveryId={delivery.deliveryId}
                        onChanged={async () => { await refreshGov(); }}
                      />
                    </div>
                  </div>
                );
              })
            : null}
        </div>
      </SfDialog>
    </section>
  );
}
