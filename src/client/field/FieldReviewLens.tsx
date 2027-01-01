/**
 * 「正在推进」 lens — the main review stage for the active space (`src/client/field/FieldReviewLens.tsx`).
 *
 * Everything rendered here derives from real N1 outcome rows, W3 artifact views and the
 * backend-booked receipts; there is no seed copy and no optimistic fake success.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { SfButton, SfInput, SfTextarea } from "../components/ui/index.ts";
import {
  SfAlertIcon,
  SfBookIcon,
  SfCheckIcon,
  SfChevronRightIcon,
  SfFileIcon,
  SfImageIcon,
  SfLinkIcon,
  SfPlayIcon,
  SfRefreshIcon,
  SfSparkleIcon,
} from "../components/ui/icons.ts";
import { FocusCorners, InspectionPanel } from "../components/scenes/index.ts";
import { UI_RESHAPE_ART_URLS } from "../agent/home/portrait/assets/manifest.ts";
import { retryAskText } from "../commission/receipt.ts";
import {
  acceptOutcome,
  addArtifactAnnotation,
  askOutcome,
  captureArtifactSnapshot,
  fieldErrorCode,
  fieldErrorText,
} from "./fieldApi.ts";
import {
  FIELD_SCENE_TAB_LABELS,
  acceptedVersionIdOf,
  anchorText,
  artifactKey,
  askReceiptLabel,
  buildAskReceiptLines,
  clampRectAnchor,
  clampTextAnchor,
  clampTimeAnchor,
  defaultOutcomeId,
  defaultVersionId,
  deriveGoalTitle,
  deriveSpaceProgress,
  eventLabel,
  findW3Outcome,
  formatDateTime,
  formatSeconds,
  isVersionAccepted,
  krLifecycleLabel,
  outcomeStatusLabel,
  outcomeStatusTone,
  resolveSelectedVersionId,
  sessionDisplayName,
  splitKeyResults,
  versionChipLabel,
  versionKindLabel,
} from "./fieldModel.ts";
import type {
  AskReceiptEntry,
  FieldArtifactRegistry,
  FieldNavSelection,
  FieldProject,
  FieldSpaceActions,
  LibraryItem,
  N1OutcomeItem,
  N1OutcomeVersion,
  N1ProjectDetail,
  N1SessionBinding,
  ProjectKeyResultDto,
  SpaceLocalState,
  W3AnnotationView,
  W3ArtifactAnchor,
  W3OutcomeVersions,
} from "./types.ts";
import { FieldArtworkView, type ArtworkRect } from "./FieldArtworkView.tsx";

export interface FieldReviewLensProps {
  readonly project: FieldProject;
  readonly detail: N1ProjectDetail;
  readonly outcomes: readonly N1OutcomeItem[];
  readonly sessions: readonly N1SessionBinding[];
  readonly artifacts: readonly W3OutcomeVersions[];
  readonly keyResults: readonly ProjectKeyResultDto[];
  readonly local: SpaceLocalState;
  readonly registry: FieldArtifactRegistry;
  readonly actions: FieldSpaceActions;
  readonly askReceipts: Readonly<Record<string, AskReceiptEntry>>;
  readonly isActive: boolean;
  readonly openSession?: (sessionIdOrUid: string) => void;
  readonly onOpenCommission: () => void;
  /** Deep-link pending selection: while set, no other outcome may be shown as if it were the target. */
  readonly pendingSelection?: FieldNavSelection | null;
  /** Non-empty when a requested workId/versionId was not found: blocks acceptance and shows the reason. */
  readonly missingTarget?: string | null;
  /** Deep-link focus for the goal-progress / key-results side panel (krId / delivery fallback). */
  readonly focusKr?: { readonly krId: string; readonly seq: number } | null;
  /**
   * Real redelivery targets handed over from the creation receipt (failed / unconfirmed sessions).
   * Only renders on the matching outcome, outside the 「给伙伴留言」 composer: normal notes stay
   * revision/question only and never pretend to be a redelivery.
   */
  readonly redelivery?: { readonly outcomeId: string; readonly sessionUids: readonly string[] } | null;
  /** Reports the still-failed targets after a real /ask redelivery; empty means no retry remains. */
  readonly onRedeliveryResult?: (outcomeId: string, remainingSessionUids: readonly string[]) => void;
}

function verdictLabel(verdict: W3AnnotationView["verdict"] | string): string {
  switch (verdict) {
    case "pending":
      return "待处理";
    case "confirmed":
      return "已确认";
    case "rejected":
      return "已驳回";
    case "iterate":
      return "要求再改";
    case "adopted":
      return "已采纳";
    default:
      return String(verdict);
  }
}

function pickTargets(
  outcome: N1OutcomeItem,
  sessions: readonly N1SessionBinding[],
  override: readonly string[] | undefined,
): string[] {
  const bound = new Set(sessions.map((s) => s.sessionUid));
  if (override !== undefined) return override.filter((uid) => bound.has(uid));
  const fromOutcome = outcome.teamSessionUids.filter((uid) => bound.has(uid));
  if (fromOutcome.length > 0) return fromOutcome;
  const pm = sessions.find((s) => s.roleKey === "pm");
  if (pm) return [pm.sessionUid];
  return sessions.length > 0 ? [sessions[0]!.sessionUid] : [];
}

function filmKindIcon(kind: string): ReactElement {
  switch (kind) {
    case "image":
      return <SfImageIcon size={16} strokeWidth={1.5} />;
    case "video":
    case "audio":
      return <SfPlayIcon size={16} strokeWidth={1.5} />;
    case "text":
      return <SfBookIcon size={16} strokeWidth={1.5} />;
    case "link":
      return <SfLinkIcon size={16} strokeWidth={1.5} />;
    default:
      return <SfFileIcon size={16} strokeWidth={1.5} />;
  }
}

export function FieldReviewLens(props: FieldReviewLensProps): ReactElement {
  const { project, detail, outcomes, sessions, artifacts, keyResults, local, registry, actions, askReceipts } = props;
  const blocked = Boolean(props.pendingSelection) || Boolean(props.missingTarget);

  const selectedOutcome = useMemo<N1OutcomeItem | null>(() => {
    if (outcomes.length === 0) return null;
    if (local.selectedOutcomeId) {
      const found = outcomes.find((o) => o.id === local.selectedOutcomeId);
      if (found) return found;
    }
    const fallbackId = defaultOutcomeId(outcomes);
    return outcomes.find((o) => o.id === fallbackId) ?? null;
  }, [outcomes, local.selectedOutcomeId]);

  const w3 = useMemo(() => findW3Outcome(artifacts, selectedOutcome?.id), [artifacts, selectedOutcome?.id]);
  const selectedVersionId = selectedOutcome
    ? resolveSelectedVersionId(selectedOutcome, local.selectedVersionByOutcome[selectedOutcome.id], w3)
    : null;
  const selectedVersion: N1OutcomeVersion | null =
    selectedOutcome?.versions.find((v) => v.id === selectedVersionId) ?? null;
  const versionIndex = selectedOutcome && selectedVersion ? selectedOutcome.versions.findIndex((v) => v.id === selectedVersion.id) : -1;

  const viewKey = selectedVersion ? artifactKey(project.id, selectedVersion.id) : "";
  const selectedView = viewKey ? registry.views[viewKey] ?? null : null;
  const viewLoading = viewKey ? registry.loading[viewKey] === true : false;
  const viewError = viewKey ? registry.errors[viewKey] ?? null : null;
  const resolvedKind: string = selectedView?.preview.kind ?? (selectedVersion ? (selectedVersion.kind === "file" ? "fallback" : selectedVersion.kind) : "none");

  const [acceptBusy, setAcceptBusy] = useState(false);
  const [acceptError, setAcceptError] = useState<string | null>(null);
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [redeliverBusy, setRedeliverBusy] = useState(false);
  const [redeliverError, setRedeliverError] = useState<string | null>(null);
  const [annotBusy, setAnnotBusy] = useState(false);
  const [annotError, setAnnotError] = useState<string | null>(null);
  const [rectSel, setRectSel] = useState<ArtworkRect | null>(null);
  const [mediaTime, setMediaTime] = useState<{ seconds: number; duration: number | null }>({ seconds: 0, duration: null });
  const [progressOpen, setProgressOpen] = useState(false);
  const [focusedKrId, setFocusedKrId] = useState<string | null>(null);
  // 历史关键成果（已退役 / 历史未评审）默认折叠；深链定位到历史项时自动展开。
  const [retiredOpen, setRetiredOpen] = useState(false);
  const [legacyOpen, setLegacyOpen] = useState(false);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const noteAreaRef = useRef<HTMLTextAreaElement | null>(null);

  const outcomeId = selectedOutcome?.id ?? null;

  // Reset transient errors / selection when the outcome or version changes.
  useEffect(() => {
    setAcceptError(null);
    setAskError(null);
    setRedeliverError(null);
    setAnnotError(null);
  }, [outcomeId, selectedVersionId]);

  useEffect(() => {
    setRectSel(null);
    setMediaTime({ seconds: 0, duration: null });
  }, [selectedVersionId]);

  useEffect(() => {
    const focus = props.focusKr;
    if (!focus || !focus.krId || focus.seq <= 0) return;
    setFocusedKrId(focus.krId);
    setProgressOpen(true);
    window.setTimeout(() => {
      try {
        document.getElementById(`field-kr-panel-${focus.krId}`)?.scrollIntoView({ block: "center" });
      } catch {
        // jsdom has no scrollIntoView; real browsers scroll the matched KR card into view.
      }
    }, 0);
  }, [props.focusKr?.krId, props.focusKr?.seq]);

  const krBuckets = useMemo(() => splitKeyResults(keyResults), [keyResults]);
  const currentKrs = krBuckets.current;
  const retiredKrs = krBuckets.retired;
  const legacyKrs = krBuckets.legacy;

  // 深链指向历史关键成果（已退役 / 历史未评审）时自动展开对应分组。
  useEffect(() => {
    if (!focusedKrId) return;
    if (retiredKrs.some((kr) => kr.krId === focusedKrId)) setRetiredOpen(true);
    if (legacyKrs.some((kr) => kr.krId === focusedKrId)) setLegacyOpen(true);
  }, [focusedKrId, retiredKrs, legacyKrs]);

  // 历史分组展开后，确保被定位的 KR 卡真正滚入视野（首帧时该卡尚未挂载）。
  useEffect(() => {
    if (!progressOpen || !focusedKrId) return;
    const el = document.getElementById(`field-kr-panel-${focusedKrId}`);
    if (!el) return;
    try {
      el.scrollIntoView({ block: "center" });
    } catch {
      // jsdom has no scrollIntoView; best-effort in real browsers.
    }
  }, [progressOpen, focusedKrId, retiredOpen, legacyOpen]);

  // 进度与关键成果都来自页面 props 的同一快照：mergeProjects 已原值透传 startedFraction/unstartedCount，
  // 这里不再自行补拉 /projects（失败或迟到只会让主口径闪回旧值，且每次挂载/updatedAt 变化都多一次无效请求）。
  // 进度正文、抽屉与「当前关键成果」在同一次 render 中共用同一份 project 与 keyResults。

  // Load the real W3 artifact view for the selected version (only while this page is active).
  useEffect(() => {
    if (!props.isActive) return;
    if (!selectedVersionId) return;
    void actions.ensureView(project.id, selectedVersionId);
  }, [props.isActive, project.id, selectedVersionId, actions]);

  const noteMode = outcomeId ? local.noteModes[outcomeId] ?? "revise" : "revise";
  const noteDraft = outcomeId ? local.noteDrafts[outcomeId] ?? "" : "";
  const annotDraft = outcomeId ? local.annotationDrafts[outcomeId] ?? "" : "";
  const targets = selectedOutcome ? pickTargets(selectedOutcome, sessions, outcomeId ? local.noteTargetsByOutcome[outcomeId] : undefined) : [];
  const redeliveryTargets = useMemo(() => {
    if (!props.redelivery || !selectedOutcome || props.redelivery.outcomeId !== selectedOutcome.id) return [];
    const bound = new Set(sessions.map((session) => session.sessionUid));
    return Array.from(new Set(props.redelivery.sessionUids)).filter((uid) => bound.has(uid));
  }, [props.redelivery, selectedOutcome, sessions]);

  const onTime = useCallback((seconds: number, duration: number | null) => {
    setMediaTime({ seconds, duration });
  }, []);
  const onSelectRect = useCallback((rect: ArtworkRect | null) => {
    setRectSel(rect);
  }, []);
  const onRetryView = useCallback(() => {
    if (selectedVersionId) void actions.ensureView(project.id, selectedVersionId, true);
  }, [actions, project.id, selectedVersionId]);

  const handleSelectOutcome = (id: string): void => {
    actions.patchLocal({ selectedOutcomeId: id });
  };

  const handleSelectVersion = (id: string): void => {
    if (!selectedOutcome) return;
    actions.patchLocal((prev) => ({
      selectedOutcomeId: selectedOutcome.id,
      selectedVersionByOutcome: { ...prev.selectedVersionByOutcome, [selectedOutcome.id]: id },
    }));
  };

  const openComposer = (mode: "revise" | "idea"): void => {
    if (!selectedOutcome) return;
    actions.patchLocal((prev) => ({
      noteModes: { ...prev.noteModes, [selectedOutcome.id]: mode },
    }));
    window.setTimeout(() => {
      try {
        composerRef.current?.scrollIntoView({ block: "nearest" });
      } catch {
        // scrollIntoView is not implemented in jsdom
      }
      noteAreaRef.current?.focus();
    }, 0);
  };

  const handleAccept = async (): Promise<void> => {
    if (!selectedOutcome || !selectedVersion || acceptBusy) return;
    setAcceptBusy(true);
    setAcceptError(null);
    try {
      const updated = await acceptOutcome(selectedOutcome.id, selectedVersion.id);
      actions.replaceOutcome(updated);
      actions.setNotice("ok", `已收下「${selectedOutcome.name}」的 ${versionChipLabel(selectedVersion, Math.max(0, versionIndex))}`);
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      const message = fieldErrorText(cause);
      setAcceptError(message);
      actions.setNotice("error", `没有收下这一版：${message}`);
    } finally {
      setAcceptBusy(false);
    }
  };

  const handleAsk = async (): Promise<void> => {
    if (!selectedOutcome || askBusy) return;
    const raw = noteDraft.trim();
    if (!raw) {
      setAskError("请先写下你的修改想法或新思路。");
      return;
    }
    if (targets.length === 0) {
      setAskError("请至少选择一位已绑定的伙伴会话。");
      return;
    }
    setAskBusy(true);
    setAskError(null);
    try {
      const isRevision = noteMode === "revise";
      const text = isRevision ? raw : raw.startsWith("另一种想法：") ? raw : `另一种想法：${raw}`;
      const mediaKind = resolvedKind === "video" || resolvedKind === "audio";
      const result = await askOutcome(selectedOutcome.id, {
        text,
        targetSessionUids: targets,
        isRevision,
        ...(mediaKind ? { timecodeSec: Math.round(Math.max(0, mediaTime.seconds) * 100) / 100 } : {}),
      });
      actions.replaceOutcome(result.outcome);
      actions.setAskReceipt(selectedOutcome.id, result.receipt);
      actions.patchLocal((prev) => ({
        noteDrafts: { ...prev.noteDrafts, [selectedOutcome.id]: "" },
      }));
      actions.setNotice("ok", isRevision ? "修改想法已提交，投递结果见「伙伴的来话」里的回执。" : "这个想法已提交，投递结果见「伙伴的来话」里的回执。");
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      const message = fieldErrorText(cause);
      setAskError(message);
      actions.setNotice("error", `没有提交成功：${message}`);
    } finally {
      setAskBusy(false);
    }
  };

  const handleRedeliver = async (): Promise<void> => {
    if (!selectedOutcome || redeliverBusy) return;
    if (redeliveryTargets.length === 0) {
      setRedeliverError("请至少保留一位已绑定的未确认伙伴会话。");
      return;
    }
    const targetOutcome = selectedOutcome;
    setRedeliverBusy(true);
    setRedeliverError(null);
    try {
      // Initial-requirement redelivery is a distinct intent, not a revision or a plain question.
      const payload = {
        text: retryAskText(targetOutcome),
        targetSessionUids: redeliveryTargets,
        isRevision: false,
        intent: "redelivery" as const,
      };
      const result = await askOutcome(targetOutcome.id, payload);
      if (!result?.outcome || result.outcome.id !== targetOutcome.id) {
        throw new Error("返回的回执不属于当前成果需求，已忽略。");
      }
      if (result.outcome.projectId && result.outcome.projectId !== project.id) {
        throw new Error("返回的回执不属于当前项目，已忽略。");
      }
      actions.replaceOutcome(result.outcome);
      actions.setAskReceipt(targetOutcome.id, result.receipt);
      const remaining = redeliveryTargets.filter((uid) => {
        const line = result.receipt?.perSession?.find((entry) => entry.sessionUid === uid);
        return !line || line.status === "failed";
      });
      props.onRedeliveryResult?.(targetOutcome.id, remaining);
      const failedCount = result.receipt?.failedCount ?? remaining.length;
      if (failedCount > 0) {
        actions.setNotice("error", `重新投递未全部成功：${failedCount} 个会话仍失败，回执见「伙伴的来话」里的回执。`);
      } else {
        actions.setNotice("ok", "原需求已重新投递，投递结果见「伙伴的来话」里的回执。");
      }
      void actions.refreshSpace({ silent: true });
    } catch (cause) {
      const message = fieldErrorText(cause);
      setRedeliverError(message);
      actions.setNotice("error", `重新投递没有成功：${message}`);
    } finally {
      setRedeliverBusy(false);
    }
  };

  const handleAnnotate = async (): Promise<void> => {
    if (!selectedOutcome || !selectedVersion || annotBusy) return;
    const body = annotDraft.trim();
    if (!body) {
      setAnnotError("请先写下这条批注的内容。");
      return;
    }
    setAnnotBusy(true);
    setAnnotError(null);
    try {
      let anchor: W3ArtifactAnchor;
      let hasSnapshot = Boolean(selectedView?.snapshot && (selectedView.snapshot.sizeBytes ?? 0) > 0);
      if (resolvedKind === "image") {
        anchor = clampRectAnchor(rectSel ?? { x: 0, y: 0, w: 1, h: 1 });
      } else if (resolvedKind === "video" || resolvedKind === "audio") {
        // L-02: the backend metadata duration (preview.durationSeconds) is the strict upper bound;
        // a decoder duration reported by the browser is only a fallback when metadata has none.
        anchor = clampTimeAnchor(mediaTime.seconds, selectedView?.preview.durationSeconds ?? mediaTime.duration ?? null);
      } else if (resolvedKind === "text") {
        // L-01: a text anchor is measured in real snapshot bytes — capture the snapshot first so the
        // submitted range is never (0, 0) against a missing snapshot.
        let size = selectedView?.snapshot?.sizeBytes ?? 0;
        if (!hasSnapshot || !(size > 0)) {
          await captureArtifactSnapshot(project.id, selectedVersion.id);
          hasSnapshot = true;
          const fresh = await actions.ensureView(project.id, selectedVersion.id, true);
          size =
            fresh?.snapshot?.sizeBytes ??
            selectedView?.snapshot?.sizeBytes ??
            selectedView?.preview.byteLength ??
            new TextEncoder().encode(selectedVersion.uri ?? "").length;
        }
        anchor = clampTextAnchor(0, size, size);
      } else {
        setAnnotError("这一版的类型暂不支持画面或时间点批注，可以改用「说说怎么改」把想法发给伙伴。");
        return;
      }
      const dispatch = async (): Promise<void> => {
        if (!hasSnapshot) {
          await captureArtifactSnapshot(project.id, selectedVersion.id);
          hasSnapshot = true;
        }
        await addArtifactAnnotation(project.id, selectedVersion.id, anchor, body);
      };
      try {
        await dispatch();
      } catch (cause) {
        if (fieldErrorCode(cause) === "SNAPSHOT_REQUIRED") {
          await captureArtifactSnapshot(project.id, selectedVersion.id);
          await addArtifactAnnotation(project.id, selectedVersion.id, anchor, body);
        } else {
          throw cause;
        }
      }
      actions.patchLocal((prev) => ({
        annotationDrafts: { ...prev.annotationDrafts, [selectedOutcome.id]: "" },
      }));
      setRectSel(null);
      actions.setNotice("ok", "批注已提交，已写入这一版的最新记录。");
      await actions.ensureView(project.id, selectedVersion.id, true);
    } catch (cause) {
      const message = fieldErrorText(cause);
      setAnnotError(message);
      actions.setNotice("error", `批注没有提交成功：${message}`);
    } finally {
      setAnnotBusy(false);
    }
  };

  const handleOpenSessions = (): void => {
    actions.guardedPatchLocal({ sceneTab: "settings", settingsAnchor: "sessions" });
  };

  // 打开目标进度抽屉时向真实 API 静默刷新一次；正文与抽屉在刷新前后始终读同一次 render 的 progress。
  // refreshSpace 失败时保留当前快照与它的更新时间，不伪造新进度（silent 刷新不打断阅读）。
  const openProgressPanel = useCallback((): void => {
    setProgressOpen(true);
    void actions.refreshSpace({ silent: true }).catch(() => {});
  }, [actions]);

  const progress = deriveSpaceProgress(project, outcomes, keyResults);
  // 目标标题只取目标文档首个非空行 / 项目名，永不取任何 KR 标题（含已退役）。
  const goalTitle = deriveGoalTitle(detail, project.name);
  const pendingCount = outcomes.filter((o) => o.status === "review").length;
  const chipLabels = selectedOutcome ? selectedOutcome.versions.map((v, i) => versionChipLabel(v, i)) : [];

  const versionSummary = (selectedView?.summary || selectedVersion?.summary || "").trim();
  const events = selectedOutcome
    ? [...selectedOutcome.events].sort((a, b) => {
        const ta = Date.parse(a.createdAt);
        const tb = Date.parse(b.createdAt);
        return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
      })
    : [];
  const annotations = selectedView?.annotations ?? [];
  const feedCount = (selectedVersion ? 1 : 0) + events.length + annotations.length;

  const receiptEntry = outcomeId ? askReceipts[outcomeId] : undefined;
  const receiptLines = receiptEntry ? buildAskReceiptLines(receiptEntry.receipt, sessions) : [];
  const acceptedNow = selectedOutcome ? isVersionAccepted(selectedOutcome, selectedVersionId, w3) : false;
  const acceptedAny = selectedOutcome ? acceptedVersionIdOf(selectedOutcome, w3) : null;

  const annotHint =
    resolvedKind === "image"
      ? rectSel
        ? `批注位置：已框选画面区域（宽 ${Math.round(rectSel.w * 100)}% × 高 ${Math.round(rectSel.h * 100)}%）`
        : "在画面上按住拖动可框选批注区域；不框选则批注整幅画面。"
      : resolvedKind === "video" || resolvedKind === "audio"
        ? `批注时间点：${formatSeconds(mediaTime.seconds)}${mediaTime.duration ? ` / ${formatSeconds(mediaTime.duration)}` : ""}（跟随当前播放位置）`
        : resolvedKind === "text"
          ? "批注针对整段文稿内容。"
          : "";

  const renderKrCard = (kr: ProjectKeyResultDto): ReactElement => (
    <div
      key={kr.krId}
      id={`field-kr-panel-${kr.krId}`}
      className={`sf-field-panel-section${focusedKrId === kr.krId ? " is-focused" : ""}`}
      data-kr-panel={kr.krId}
      data-kr-lifecycle={kr.lifecycle}
      data-focused={focusedKrId === kr.krId ? "true" : undefined}
    >
      <div className="sf-field-kr-head">
        <span className="sf-field-kr-title">{kr.title}</span>
        <span className="sf-field-badge" data-tone={kr.lifecycle === "achieved" ? "emerald" : kr.lifecycle === "retired" ? "plain" : "gold"}>
          {krLifecycleLabel(kr.lifecycle)}
        </span>
      </div>
      <p className="sf-field-panel-text">交付什么：{kr.deliverable}</p>
      <p className="sf-field-panel-text">验收标准：{kr.acceptance}</p>
      <span className="sf-field-muted">
        证据：已收录 {kr.validDeliveryCount} 条有效交付 · 待确认 {kr.pendingDeliveryCount} 条
        {kr.dueAt ? ` · 截止 ${formatDateTime(kr.dueAt)}` : ""}
      </span>
      {focusedKrId === kr.krId ? (
        <span className="sf-field-badge" data-tone="blue" data-testid="field-kr-focused">
          已定位到这条关键成果 · 交付证据记录可在「项目设置 → 项目治理」查看
        </span>
      ) : null}
    </div>
  );

  return (
    <div className="sf-field-review">
      {outcomes.length > 1 ? (
        <div className="sf-field-chip-row" role="group" aria-label="切换本现场成果">
          {outcomes.map((item) => {
            const active = item.id === selectedOutcome?.id;
            return (
              <button
                key={item.id}
                type="button"
                className="sf-field-chip"
                data-active={active ? "true" : "false"}
                aria-pressed={active}
                data-outcome-chip={item.id}
                onClick={() => handleSelectOutcome(item.id)}
              >
                {outcomeStatusLabel(item.status)} · {item.name}
              </button>
            );
          })}
        </div>
      ) : null}

      {progress ? (
        <button
          type="button"
          id="field-progress-strip"
          className="sf-field-progress"
          onClick={openProgressPanel}
          aria-label="打开目标进度与关键成果"
        >
          <span className="sf-field-progress-kicker">目标进度</span>
          <span className="sf-field-progress-title">{goalTitle}</span>
          <span className="sf-field-progress-track" aria-hidden="true">
            {progress.pct !== null ? (
              <span className="sf-field-progress-fill" style={{ transform: `scaleX(${progress.pct / 100})` }} />
            ) : null}
          </span>
          <span className="sf-field-progress-pct" data-testid="field-progress-pct">
            {progress.summary}
          </span>
          {progress.unstartedLabel ? (
            <span className="sf-field-progress-unstarted" data-testid="field-progress-unstarted">
              {progress.unstartedLabel}
            </span>
          ) : null}
          <span className="sf-field-progress-cta">
            关键成果 <SfChevronRightIcon size={15} strokeWidth={1.5} />
          </span>
        </button>
      ) : null}

      {blocked ? (
        <div className="sf-field-empty-stage" data-testid="field-target-blocked">
          <div className="sf-field-empty-main">
            <span className="sf-field-empty-eyebrow">定位指定作品</span>
            <h2 className="sf-field-empty-title">
              {props.missingTarget ? "没有找到指定的作品或版本" : "正在核对指定的作品…"}
            </h2>
            <p className="sf-field-empty-sub">
              {props.missingTarget ?? "正在按你指定的作品或版本核对本现场的作品列表，核对完成前不会展示其他作品。"}
            </p>
            {props.missingTarget ? (
              <div className="sf-field-row">
                <SfButton
                  size="sm"
                  variant="secondary"
                  onClick={() => actions.patchLocal({ missingTarget: null, pendingSelection: null, selectedOutcomeId: null })}
                >
                  回到本现场默认作品
                </SfButton>
              </div>
            ) : null}
          </div>
        </div>
      ) : !selectedOutcome ? (
        <div className="sf-field-empty-stage">
          <div className="sf-field-empty-art">
            <img src={UI_RESHAPE_ART_URLS.artworkV1} alt="" />
          </div>
          <div className="sf-field-empty-main">
            <span className="sf-field-empty-eyebrow">这个现场还没有成果需求</span>
            <h2 className="sf-field-empty-title">从一句话，交给伙伴做出第一件成果</h2>
            <p className="sf-field-empty-sub">
              像交代一位懂你的伙伴那样说清楚想要什么。提出后，需求会记录在本现场，并按你选择的承接会话投递。
            </p>
            <div>
              <SfButton
                variant="primary"
                icon={<SfSparkleIcon size={16} strokeWidth={1.5} />}
                onClick={props.onOpenCommission}
                id="field-empty-commission"
              >
                提出第一条成果需求
              </SfButton>
            </div>
          </div>
        </div>
      ) : (
        <div className="sf-field-review-grid">
          <section className="sf-field-stage" aria-label="作品舞台">
            <div className="sf-field-stage-head">
              <div className="sf-field-stage-title-wrap">
                <h2 className="sf-field-stage-title">{selectedOutcome.name}</h2>
                <div className="sf-field-stage-sub">
                  <span className="sf-field-badge" data-tone={outcomeStatusTone(selectedOutcome.status)} data-testid="field-outcome-status">
                    {outcomeStatusLabel(selectedOutcome.status)}
                  </span>
                  {selectedVersion ? (
                    <span data-testid="field-version-label">
                      {chipLabels[Math.max(0, versionIndex)] ?? "V1"} · {versionKindLabel(selectedVersion.kind)} ·{" "}
                      {selectedVersion.title || selectedOutcome.name}
                    </span>
                  ) : (
                    <span>还没有交付版本</span>
                  )}
                  {selectedOutcome.blockReason ? <span>阻碍原因：{selectedOutcome.blockReason}</span> : null}
                </div>
              </div>
              {selectedOutcome.progressNote ? (
                <span className="sf-field-gallery-sub" style={{ maxWidth: 260 }}>
                  {selectedOutcome.progressNote}
                </span>
              ) : null}
            </div>

            <div className="sf-field-viewport" data-kind={resolvedKind} data-testid="field-viewport">
              <FocusCorners inset={12} active={props.isActive !== false} pulseKey={selectedVersion?.id ?? "empty"} />
              {selectedVersion ? (
                <FieldArtworkView
                  projectId={project.id}
                  version={selectedVersion}
                  view={selectedView}
                  loading={viewLoading}
                  error={viewError}
                  isActive={props.isActive}
                  onRetry={onRetryView}
                  onTime={onTime}
                  onSelectRect={resolvedKind === "image" ? onSelectRect : undefined}
                  selectedRect={resolvedKind === "image" ? rectSel : null}
                />
              ) : (
                <div className="sf-field-empty-main" style={{ alignItems: "center", textAlign: "center", flex: "0 1 420px" }}>
                  <span className="sf-field-gallery-sub">
                    伙伴还没有交来这一版的成果内容。你可以在右下角的「说说怎么改」里给伙伴留一句话，或稍后再来看。
                  </span>
                </div>
              )}
            </div>

            {selectedOutcome.versions.length > 0 ? (
              <div className="sf-field-filmstrip" role="group" aria-label="作品版本">
                {selectedOutcome.versions.map((version, index) => {
                  const active = version.id === selectedVersion?.id;
                  const isAccepted = acceptedAny !== null && acceptedAny === version.id && selectedOutcome.status === "done";
                  const versionView = registry.views[artifactKey(project.id, version.id)];
                  const thumb = versionView?.preview.kind === "image" && versionView.preview.url ? versionView.preview.url : null;
                  return (
                    <button
                      key={version.id}
                      type="button"
                      className="sf-field-film"
                      data-active={active ? "true" : "false"}
                      data-version-id={version.id}
                      aria-pressed={active}
                      onClick={() => {
                        if (!active) handleSelectVersion(version.id);
                      }}
                    >
                      <span className="sf-field-film-mat" data-kind={version.kind} aria-hidden="true">
                        {thumb ? <img src={thumb} alt="" draggable={false} /> : filmKindIcon(version.kind)}
                      </span>
                      <span className="sf-field-film-label">{versionChipLabel(version, index)}</span>
                      <span className="sf-field-film-kind">{versionKindLabel(version.kind)}</span>
                      {isAccepted ? <SfCheckIcon size={15} strokeWidth={1.8} /> : null}
                    </button>
                  );
                })}
              </div>
            ) : null}

            {selectedVersion && ["image", "video", "audio", "text"].includes(resolvedKind) ? (
              <div className="sf-field-annot-row">
                <SfInput
                  className="sf-field-annot-input"
                  aria-label="给这一版加一条批注"
                  placeholder="给这一版加一条批注…"
                  value={annotDraft}
                  disabled={annotBusy}
                  onChange={(event) => {
                    if (!selectedOutcome) return;
                    const value = event.target.value;
                    actions.patchLocal((prev) => ({
                      annotationDrafts: { ...prev.annotationDrafts, [selectedOutcome.id]: value },
                    }));
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      void handleAnnotate();
                    }
                  }}
                />
                <SfButton
                  id="field-annotate-btn"
                  size="sm"
                  variant="secondary"
                  loading={annotBusy}
                  disabled={annotBusy}
                  onClick={() => void handleAnnotate()}
                >
                  加批注
                </SfButton>
                <span className="sf-field-annot-hint">{annotHint}</span>
                {annotError ? (
                  <div className="sf-field-alert" role="alert" style={{ flex: "1 1 100%" }}>
                    {annotError}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="sf-field-dock">
              <span className="sf-field-dock-note" data-testid="field-dock-note">
                {selectedVersion
                  ? `${chipLabels[Math.max(0, versionIndex)] ?? "V1"} 由 ${selectedVersion.byBotName || "伙伴"} 交于 ${formatDateTime(selectedVersion.createdAt)}${selectedOutcome.status === "done" && acceptedNow ? " · 已收下" : ""}`
                  : "还没有可收下的版本"}
              </span>
              <div className="sf-field-dock-actions" role="group" aria-label="作品决策坞">
                <SfButton
                  id="field-accept-btn"
                  data-testid="field-accept-btn"
                  variant={acceptedNow ? "secondary" : "primary"}
                  success={acceptedNow}
                  loading={acceptBusy}
                  disabled={!selectedVersion || acceptBusy || acceptedNow}
                  onClick={() => void handleAccept()}
                >
                  {acceptedNow ? "已收下这一版" : "收下这一版"}
                </SfButton>
                <span className="sf-field-dock-divider" aria-hidden="true" />
                <SfButton
                  id="field-request-change-btn"
                  variant="secondary"
                  disabled={acceptBusy}
                  onClick={() => openComposer("revise")}
                >
                  说说怎么改
                </SfButton>
                <SfButton
                  id="field-third-idea-btn"
                  variant="ghost"
                  disabled={acceptBusy}
                  onClick={() => openComposer("idea")}
                >
                  第三种想法
                </SfButton>
              </div>
            </div>

            {acceptError ? (
              <div className="sf-field-alert" role="alert" data-testid="field-accept-error">
                {acceptError}
              </div>
            ) : null}
          </section>

          <aside className="sf-field-side" aria-label="伙伴的来话">
            <div className="sf-field-side-head">
              <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                <h2 className="sf-field-side-title">伙伴的来话</h2>
                <span className="sf-field-side-count">{feedCount} 条</span>
              </div>
              <span className="sf-field-pending-pill" data-testid="field-pending-pill">
                <span className="sf-field-pending-dot" aria-hidden="true" />
                待你回应 {pendingCount}
              </span>
            </div>

            {selectedOutcome.spec ? (
              <div className="sf-field-spec-card" title={selectedOutcome.spec}>
                <strong style={{ fontWeight: 600 }}>需求原文：</strong>
                {selectedOutcome.spec}
              </div>
            ) : null}

            <div className="sf-field-feed" aria-label="伙伴来话列表">
              {selectedVersion ? (
                <div className="sf-field-feed-card" data-tone={versionSummary ? "gold" : undefined} data-feed-kind="version-note">
                  <div className="sf-field-feed-meta">
                    <span className="sf-field-feed-label">这版的说明</span>
                    <span>
                      {chipLabels[Math.max(0, versionIndex)] ?? "V1"} · {formatDateTime(selectedVersion.createdAt)}
                    </span>
                  </div>
                  <p className="sf-field-feed-text" data-testid="field-version-summary">
                    {versionSummary || "伙伴未附说明"}
                  </p>
                  <div className="sf-field-feed-meta">
                    <span>{selectedVersion.byBotName ? `来源：${selectedVersion.byBotName}` : "来源：本现场交付"}</span>
                    {selectedVersion.bySessionUid && props.openSession ? (
                      <button
                        type="button"
                        className="sf-field-ghostbtn"
                        onClick={() => props.openSession?.(selectedVersion.bySessionUid as string)}
                      >
                        打开来源会话
                      </button>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {events.map((event) => {
                const tone =
                  event.kind === "accept"
                    ? "emerald"
                    : event.kind === "ask"
                      ? "blue"
                      : event.kind === "delivery"
                        ? "gold"
                        : event.kind === "blocked"
                          ? "coral"
                          : undefined;
                return (
                  <div key={event.id} className="sf-field-feed-card" data-tone={tone} data-feed-kind={event.kind}>
                    <div className="sf-field-feed-meta">
                      <span className="sf-field-feed-label">{eventLabel(event)}</span>
                      <span>
                        {formatDateTime(event.createdAt)}
                        {event.timecodeSec !== null && event.timecodeSec !== undefined ? ` · ${formatSeconds(event.timecodeSec)}` : ""}
                      </span>
                    </div>
                    <p className="sf-field-feed-text">{event.text}</p>
                    {event.targetLabels.length > 0 ? (
                      <div className="sf-field-feed-meta">
                        <span>发给：{event.targetLabels.join("、")}</span>
                      </div>
                    ) : null}
                  </div>
                );
              })}

              {annotations.map((annotation) => (
                <div key={annotation.annotationId} className="sf-field-feed-card" data-feed-kind="annotation">
                  <div className="sf-field-feed-meta">
                    <span className="sf-field-feed-label">批注 · {verdictLabel(annotation.verdict)}</span>
                    <span>{formatDateTime(annotation.createdAt)}</span>
                  </div>
                  <p className="sf-field-feed-text">{annotation.body}</p>
                  <div className="sf-field-feed-meta">
                    <span>{anchorText(annotation.anchor)}</span>
                  </div>
                </div>
              ))}

              {feedCount === 0 ? (
                <p className="sf-field-feed-empty">这个成果还没有交付说明、过程记录或批注。</p>
              ) : null}
            </div>

            {redeliveryTargets.length > 0 ? (
              <div data-testid="field-redelivery" style={{ marginBottom: 8 }}>
                <div className="sf-field-row">
                  <SfButton
                    id="field-redeliver-outcome"
                    size="sm"
                    variant="secondary"
                    loading={redeliverBusy}
                    disabled={redeliverBusy || askBusy}
                    onClick={() => void handleRedeliver()}
                  >
                    {redeliverBusy ? "正在重新投递…" : "重新投递原需求"}
                  </SfButton>
                  <span className="sf-field-hint">
                    只向未确认的 {redeliveryTargets.length} 位伙伴重投原需求：走 /ask，不新建成果，不改稿；可能重复提醒已收到的会话。
                  </span>
                </div>
                {redeliverError ? (
                  <div className="sf-field-alert" role="alert" data-testid="field-redelivery-error" style={{ marginTop: 6 }}>
                    {redeliverError}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="sf-field-composer" ref={composerRef} aria-label="给伙伴留言">
              <div className="sf-field-composer-head">
                <span className="sf-field-composer-title">{noteMode === "revise" ? "说说怎么改" : "第三种想法"}</span>
                <div className="sf-field-chip-row" role="group" aria-label="留言方式">
                  <button
                    type="button"
                    className="sf-field-chip"
                    data-active={noteMode === "revise" ? "true" : "false"}
                    aria-pressed={noteMode === "revise"}
                    onClick={() => actions.patchLocal((prev) => ({ noteModes: { ...prev.noteModes, [selectedOutcome.id]: "revise" } }))}
                  >
                    要求改一版
                  </button>
                  <button
                    type="button"
                    className="sf-field-chip"
                    data-active={noteMode === "idea" ? "true" : "false"}
                    aria-pressed={noteMode === "idea"}
                    onClick={() => actions.patchLocal((prev) => ({ noteModes: { ...prev.noteModes, [selectedOutcome.id]: "idea" } }))}
                  >
                    只是提个想法
                  </button>
                </div>
              </div>

              {sessions.length === 0 ? (
                <div className="sf-field-alert" role="status">
                  <span>
                    本现场还没有绑定的会话，暂时不能把想法发给伙伴。请先在「{FIELD_SCENE_TAB_LABELS.settings} → 会话归属」绑定会话。
                  </span>
                  <SfButton size="sm" variant="secondary" onClick={handleOpenSessions}>
                    去「会话归属」
                  </SfButton>
                </div>
              ) : (
                <>
                  <span className="sf-field-label">发给谁（本现场已绑定的会话）</span>
                  <div className="sf-field-chip-row" role="group" aria-label="选择收件会话">
                    {sessions.map((session) => {
                      const selected = targets.includes(session.sessionUid);
                      return (
                        <button
                          key={session.sessionUid}
                          type="button"
                          className="sf-field-chip"
                          data-active={selected ? "true" : "false"}
                          aria-pressed={selected}
                          onClick={() => {
                            const next = selected
                              ? targets.filter((uid) => uid !== session.sessionUid)
                              : [...targets, session.sessionUid];
                            actions.patchLocal((prev) => ({
                              noteTargetsByOutcome: { ...prev.noteTargetsByOutcome, [selectedOutcome.id]: next },
                            }));
                          }}
                        >
                          {sessionDisplayName(session)}
                        </button>
                      );
                    })}
                  </div>
                  <SfTextarea
                    ref={noteAreaRef}
                    aria-label={noteMode === "revise" ? "修改想法" : "第三种想法"}
                    placeholder={
                      noteMode === "revise"
                        ? "写下想怎么改，比如：标题再醒目一些，结尾那句保留……"
                        : "写下另一个思路或参考方向，供伙伴参考……"
                    }
                    rows={3}
                    maxAutoHeight={160}
                    value={noteDraft}
                    disabled={askBusy}
                    onChange={(event) => {
                      const value = event.target.value;
                      actions.patchLocal((prev) => ({
                        noteDrafts: { ...prev.noteDrafts, [selectedOutcome.id]: value },
                      }));
                    }}
                  />
                  <span className="sf-field-hint">
                    {noteMode === "revise"
                      ? "提交后会请伙伴按这条意见交一版新的；投递结果会如实显示在下方回执里。"
                      : "只把这个想法发给伙伴参考，不会要求重做这一版；投递结果会如实显示在下方回执里。"}
                  </span>
                  {askError ? (
                    <div className="sf-field-alert" role="alert" data-testid="field-ask-error">
                      {askError}
                    </div>
                  ) : null}
                  <div className="sf-field-row">
                    <SfButton
                      id="field-ask-submit"
                      variant="secondary"
                      loading={askBusy}
                      disabled={askBusy || !noteDraft.trim() || targets.length === 0}
                      onClick={() => void handleAsk()}
                    >
                      {noteMode === "revise" ? "提交修改想法" : "提交这个想法"}
                    </SfButton>
                    <span className="sf-field-hint">{targets.length} 位伙伴会话将收到</span>
                  </div>
                </>
              )}

              {receiptEntry ? (
                <div className="sf-field-receipt" role="status" data-testid="field-ask-receipt">
                  <span className="sf-field-receipt-summary">投递回执 · {formatDateTime(receiptEntry.at)}</span>
                  {receiptEntry.receipt.honestSummary ? (
                    <span className="sf-field-receipt-summary">{receiptEntry.receipt.honestSummary}</span>
                  ) : null}
                  {receiptLines.map((line, index) => (
                    <span key={`${line.sessionLabel}-${index}`} className="sf-field-receipt-line">
                      <strong>发给 {line.sessionLabel}</strong>
                      <span data-receipt-status={line.status}>
                        {line.statusLabel}
                        {line.status === "failed" && line.message ? `：${line.message}` : ""}
                      </span>
                    </span>
                  ))}
                  {receiptLines.length === 0 && receiptEntry.receipt.perSession.length === 0 ? (
                    <span className="sf-field-receipt-line">这次没有逐会话的回执明细。</span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </aside>
        </div>
      )}

      <InspectionPanel
        open={progressOpen}
        onClose={() => setProgressOpen(false)}
        title="目标进度与关键成果"
        subtitle={project.name}
        tabs={[{ id: "kr", label: "关键成果", count: currentKrs.length }]}
        activeTab="kr"
        onTabChange={() => {}}
        footer={
          <div className="sf-field-panel-foot">
            <SfButton
              size="sm"
              variant="secondary"
              onClick={() => {
                setProgressOpen(false);
                actions.guardedPatchLocal({ sceneTab: "settings", settingsAnchor: "governance" });
              }}
            >
              去「{FIELD_SCENE_TAB_LABELS.settings} · 项目治理」管理关键成果
            </SfButton>
          </div>
        }
      >
        <div className="sf-field-panel">
          {focusedKrId && !keyResults.some((kr) => kr.krId === focusedKrId) ? (
            <div className="sf-field-alert" role="status" data-testid="field-kr-focus-missing">
              没有在关键成果里找到指定的目标（{focusedKrId}），下面列出本现场全部关键成果。
            </div>
          ) : null}
          <div className="sf-field-panel-section" data-testid="field-progress-drawer">
            <span className="sf-field-panel-label">目标进度</span>
            {progress ? (
              <>
                <p className="sf-field-panel-text" data-testid="field-progress-goal-title">
                  {goalTitle}
                </p>
                <p className="sf-field-progress-main" data-testid="field-progress-drawer-main">
                  {progress.mainLabel}
                </p>
                <div
                  className="sf-field-progress-track sf-field-progress-track--panel"
                  role="progressbar"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progress.pct ?? undefined}
                  aria-valuetext={progress.pct === null ? "尚未启动" : `${progress.pct}%`}
                  aria-label={progress.pct === null ? `${goalTitle} 目标进度 尚未启动` : `${goalTitle} 目标进度 ${progress.pct}%`}
                >
                  {progress.pct !== null ? (
                    <span className="sf-field-progress-fill" style={{ transform: `scaleX(${progress.pct / 100})` }} />
                  ) : null}
                </div>
                <span className="sf-field-muted" data-testid="field-progress-drawer-detail">
                  {progress.detail}
                </span>
                {progress.unstartedLabel ? (
                  <span className="sf-field-progress-unstarted" data-testid="field-progress-drawer-unstarted">
                    {progress.unstartedLabel}
                  </span>
                ) : null}
                <span className="sf-field-muted" data-testid="field-progress-updated-at">
                  进度数据更新于 {formatDateTime(project.updatedAt)}
                </span>
              </>
            ) : (
              <p className="sf-field-panel-text">暂时没有可显示的目标进度。</p>
            )}
          </div>

          <div className="sf-field-panel-section" data-testid="field-kr-summary-row">
            <div className="sf-field-row-between sf-field-row">
              <span className="sf-field-panel-label">关键成果</span>
              <span className="sf-field-muted" data-testid="field-kr-summary">
                当前 {currentKrs.length} · 已退役 {retiredKrs.length}
                {legacyKrs.length > 0 ? ` · 历史未评审 ${legacyKrs.length}` : ""}
              </span>
            </div>
            {currentKrs.length > 0 ? (
              currentKrs.map(renderKrCard)
            ) : (
              <p className="sf-field-panel-text" data-testid="field-kr-empty">
                当前没有有效关键成果
                {retiredKrs.length + legacyKrs.length > 0
                  ? `（已退役 ${retiredKrs.length} 条${legacyKrs.length > 0 ? `、历史未评审 ${legacyKrs.length} 条` : ""}，可在下方展开回看）`
                  : "。"}
              </p>
            )}
          </div>

          {retiredKrs.length > 0 ? (
            <div className="sf-field-panel-section sf-field-kr-history" data-kr-history="retired">
              <button
                type="button"
                id="field-kr-history-retired"
                className="sf-field-history-toggle"
                aria-expanded={retiredOpen}
                aria-controls="field-kr-history-retired-list"
                onClick={() => setRetiredOpen((value) => !value)}
              >
                <span>已退役（{retiredKrs.length}）</span>
                <span>{retiredOpen ? "收起" : "展开回看"}</span>
              </button>
              {retiredOpen ? (
                <div id="field-kr-history-retired-list" className="sf-field-kr-history-list">
                  {retiredKrs.map(renderKrCard)}
                </div>
              ) : null}
            </div>
          ) : null}

          {legacyKrs.length > 0 ? (
            <div className="sf-field-panel-section sf-field-kr-history" data-kr-history="legacy">
              <button
                type="button"
                id="field-kr-history-legacy"
                className="sf-field-history-toggle"
                aria-expanded={legacyOpen}
                aria-controls="field-kr-history-legacy-list"
                onClick={() => setLegacyOpen((value) => !value)}
              >
                <span>历史目标未评审（{legacyKrs.length}）</span>
                <span>{legacyOpen ? "收起" : "展开回看"}</span>
              </button>
              {legacyOpen ? (
                <div id="field-kr-history-legacy-list" className="sf-field-kr-history-list">
                  {legacyKrs.map(renderKrCard)}
                </div>
              ) : null}
            </div>
          ) : null}

          {retiredKrs.length + legacyKrs.length > 0 ? (
            <p className="sf-field-muted" data-testid="field-kr-history-hint">
              已退役与历史未评审的关键成果仅作历史回看；认可、重新开启或修订请到「项目设置 · 项目治理」。
            </p>
          ) : null}
          {keyResults.length === 0 ? (
            <div className="sf-field-panel-section">
              <span className="sf-field-panel-label">本现场成果一览</span>
              {outcomes.length === 0 ? (
                <p className="sf-field-panel-text">这个现场还没有关键成果或成果需求。</p>
              ) : (
                outcomes.map((item) => (
                  <span key={item.id} className="sf-field-panel-text">
                    {outcomeStatusLabel(item.status)} · {item.name}（交付 {item.deliveryCount} 次）
                  </span>
                ))
              )}
            </div>
          ) : null}
        </div>
      </InspectionPanel>
    </div>
  );
}

/** Exposed for unit tests: the composer's honest mode→payload semantics. */
export { pickTargets as pickFieldAskTargets, askReceiptLabel };
