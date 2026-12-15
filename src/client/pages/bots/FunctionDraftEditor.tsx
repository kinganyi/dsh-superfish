import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Function Revision Draft Full-Field Editor, Human-Gate Publish & Deep-Copy Merge UI
 * (`src/client/pages/bots/FunctionDraftEditor.tsx`).
 *
 * Enforces Decision 1 & Pending Decision A:
 *  - Revision history with status badges, `whyChange`, `predictionJson` vs `observedJson` scorecard summary,
 *    and `memEntryId` origin pointer.
 *  - Manual new revision draft (`POST /functions/:id/revisions`) + AI draft enqueue (`POST /functions/:id/draft-ai`).
 *  - Full-field human editing (`body`, `covers`, `doesNotCover`, `whyChange`, `predictionJson`, visual `steps`)
 *    strictly unlocked ONLY for `draft` / `proposed` revisions; `published` revisions are read-only locked.
 *  - Human-Gate Publish (`POST /functions/revisions/:revId/publish`) guarded by `InlineConfirmButton`.
 *  - Deep-copy function merge panel (`POST /functions/merge`) copying steps & cases and deprecating sources.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  superfishApi,
  type FunctionBriefDto,
  type FunctionDetailDto,
  type FunctionProposalKindDto,
  type FunctionRevisionDto,
  type FunctionStepDraftDto,
} from "../../api.ts";
import { Badge, InlineConfirmButton } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import {
  FUNCTION_PROPOSAL_KIND_ZH,
  FUNCTION_REVISION_STATUS_META,
  FUNCTION_STATUS_META,
} from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler } from "../../utils/keyboard.ts";
import { RevisionEvidence } from "./RevisionEvidence.tsx";

interface EditableStep {
  readonly key: string;
  readonly title: string;
  readonly instruction: string;
  readonly acceptance: string;
  readonly evidenceRequired: boolean;
}

const PROPOSAL_KIND_OPTIONS: readonly SfSelectOption<FunctionProposalKindDto>[] = [
  { value: "improve", label: `${FUNCTION_PROPOSAL_KIND_ZH.improve}（优化现有流程与边界）` },
  { value: "merge", label: `${FUNCTION_PROPOSAL_KIND_ZH.merge}（吸收相关经验整合）` },
  { value: "deprecate", label: `${FUNCTION_PROPOSAL_KIND_ZH.deprecate}（收束或退场提案）` },
  { value: "create", label: `${FUNCTION_PROPOSAL_KIND_ZH.create}（重构全新版本）` },
];

const MERGE_TARGET_STATUS_OPTIONS: readonly SfSelectOption<"published" | "proposed">[] = [
  { value: "published", label: "合并后直接发布上线", hint: "新版本立即生效，来源职能标为已弃用" },
  { value: "proposed", label: "合并为待审阅修订草案", hint: "先落为待审阅版本，审阅后再上线" },
];

function parseBoundaryList(raw: string): string[] {
  return raw
    .split(/[\n,，、]+/)
    .map((s) => s.trim())
    .filter((s, idx, arr) => s.length > 0 && arr.indexOf(s) === idx);
}

function readRevisionBoundary(
  rev: FunctionRevisionDto,
  field: "covers" | "doesNotCover",
  fallback: readonly string[],
): readonly string[] {
  const direct = rev[field];
  if (Array.isArray(direct)) return direct;
  const fromCtx = rev.contextJson?.[field];
  if (Array.isArray(fromCtx)) return fromCtx.map(String);
  return fallback;
}

function extractPredictionSummary(predictionJson: Readonly<Record<string, unknown>> | undefined): string {
  if (!predictionJson || typeof predictionJson !== "object") return "";
  for (const key of ["summary", "goal", "expectedImprovement", "target", "note"]) {
    const val = predictionJson[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  const entries = Object.entries(predictionJson).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (entries.length === 0) return "";
  return entries.map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("；");
}

function summarizeScorecardJson(obj: Readonly<Record<string, unknown>> | undefined): string {
  if (!obj || typeof obj !== "object") return "";
  const summary = extractPredictionSummary(obj);
  if (summary) return summary;
  return "";
}

function buildPredictionPayload(
  existing: Readonly<Record<string, unknown>> | undefined,
  text: string,
): Record<string, unknown> {
  const trimmed = text.trim();
  const base: Record<string, unknown> = existing && typeof existing === "object" ? { ...existing } : {};
  if (!trimmed) {
    delete base.summary;
    return base;
  }
  return { ...base, summary: trimmed };
}

function isRevisionEditable(status: FunctionRevisionDto["status"]): boolean {
  return status === "draft" || status === "proposed";
}

export interface RevisionDraft {
  readonly bodyDraft: string;
  readonly coversDraft: string;
  readonly doesNotCoverDraft: string;
  readonly whyChangeDraft: string;
  readonly predictionText: string;
  readonly stepsDraft: readonly EditableStep[];
}

export interface FunctionDraftEditorProps {
  readonly drafts: Map<string, RevisionDraft>;
  readonly fnDetail: FunctionDetailDto;
  readonly allFunctions: readonly FunctionBriefDto[];
  readonly onReload: (focusFunctionId?: string) => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string } | null) => void;
  readonly onNotice: (msg: string | null) => void;
  readonly onInspectProvenance?: (kind: string, id: string) => void;
}

export function FunctionDraftEditor(props: FunctionDraftEditorProps): ReactNode {
  const { fnDetail, allFunctions, onReload, onError, onNotice, onInspectProvenance } = props;

  const revisions = useMemo<readonly FunctionRevisionDto[]>(() => {
    const list = fnDetail.revisions ?? [];
    return [...list].sort((a, b) => b.revision - a.revision);
  }, [fnDetail.revisions]);

  const [selectedRevId, setSelectedRevId] = useState<string>("");
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const [, repaint] = useState(0);
  const [confirmPublish, setConfirmPublish] = useState<boolean>(false);

  // AI Draft popover controls
  const [showAiDraftForm, setShowAiDraftForm] = useState<boolean>(false);
  const [aiWhyChange, setAiWhyChange] = useState<string>("");
  const [aiProposalKind, setAiProposalKind] = useState<FunctionProposalKindDto>("improve");

  // Deep-copy Merge collapsible panel
  const [showMergePanel, setShowMergePanel] = useState<boolean>(false);
  const [mergeSourceIds, setMergeSourceIds] = useState<readonly string[]>([]);
  const [mergeWhyChange, setMergeWhyChange] = useState<string>("");
  const [mergeTargetStatus, setMergeTargetStatus] = useState<"published" | "proposed">("published");
  const [confirmMerge, setConfirmMerge] = useState<boolean>(false);

  // Auto-select latest draft/proposed revision, or current revision when function changes
  useEffect(() => {
    setConfirmPublish(false);
    setConfirmMerge(false);
    setMergeSourceIds([]);
    setMergeWhyChange("");
    setShowAiDraftForm(false);
    setAiWhyChange("");

    setSelectedRevId((prev) => {
      if (prev && revisions.some((r) => r.revisionId === prev)) return prev;
      const openDraft = revisions.find((r) => r.status === "draft" || r.status === "proposed");
      if (openDraft) return openDraft.revisionId;
      if (fnDetail.currentRevisionId && revisions.some((r) => r.revisionId === fnDetail.currentRevisionId)) {
        return fnDetail.currentRevisionId;
      }
      return revisions[0]?.revisionId ?? "";
    });
  }, [fnDetail.functionId, fnDetail.currentRevisionId, revisions]);

  const selectedRev = useMemo(
    () => revisions.find((r) => r.revisionId === selectedRevId) ?? null,
    [revisions, selectedRevId],
  );

  // Keep edits in the parent page, keyed by revision, so a comparison against
  // another version (or a different function) never discards work in progress.
  const editable = selectedRev ? isRevisionEditable(selectedRev.status) : false;
  const base = useMemo<RevisionDraft>(() => {
    const steps = selectedRev?.steps?.length ? selectedRev.steps
      : !selectedRev || selectedRev.revisionId === fnDetail.currentRevisionId ? fnDetail.steps : [];
    return {
      bodyDraft: selectedRev?.body ?? fnDetail.body ?? "",
      coversDraft: (selectedRev ? readRevisionBoundary(selectedRev, "covers", fnDetail.covers) : fnDetail.covers).join("\n"),
      doesNotCoverDraft: (selectedRev ? readRevisionBoundary(selectedRev, "doesNotCover", fnDetail.doesNotCover) : fnDetail.doesNotCover).join("\n"),
      whyChangeDraft: selectedRev?.whyChange ?? "",
      predictionText: extractPredictionSummary(selectedRev?.predictionJson),
      stepsDraft: steps.map((step, i) => ({ ...step, key: step.stepId || "step-" + i })),
    };
  }, [selectedRev, fnDetail]);
  const data = editable ? (props.drafts.get(selectedRevId) ?? base) : base;
  const { bodyDraft, coversDraft, doesNotCoverDraft, whyChangeDraft, predictionText, stepsDraft } = data;
  const edit = (patch: Partial<RevisionDraft>): void => {
    if (!editable || busyAction) return;
    props.drafts.set(selectedRevId, { ...data, ...patch });
    setConfirmPublish(false);
    repaint((n) => n + 1);
  };
  const setStepsDraft = (update: (prev: readonly EditableStep[]) => readonly EditableStep[]): void => {
    edit({ stepsDraft: update(stepsDraft) });
  };
  useEffect(() => { setConfirmPublish(false); }, [selectedRevId]);

  const mergeCandidates = useMemo(
    () =>
      allFunctions.filter(
        (f) =>
          f.functionId !== fnDetail.functionId
          && f.status !== "deprecated"
          && f.status !== "retired",
      ),
    [allFunctions, fnDetail.functionId],
  );

  const handleCreateManualDraft = async (): Promise<void> => {
    setBusyAction("create_draft");
    onError(null);
    const baseBody = (selectedRev?.body || fnDetail.body || `# ${fnDetail.name}\n\n${fnDetail.summary}`).trim();
    const baseSteps: FunctionStepDraftDto[] = (
      selectedRev?.steps && selectedRev.steps.length > 0 ? selectedRev.steps : fnDetail.steps
    ).map((s, idx) => ({
      ordinal: idx + 1,
      title: s.title,
      instruction: s.instruction,
      acceptance: s.acceptance,
      evidenceRequired: s.evidenceRequired,
    }));
    const baseCovers = selectedRev
      ? readRevisionBoundary(selectedRev, "covers", fnDetail.covers)
      : fnDetail.covers;
    const baseDoesNotCover = selectedRev
      ? readRevisionBoundary(selectedRev, "doesNotCover", fnDetail.doesNotCover)
      : fnDetail.doesNotCover;

    const res = await superfishApi.createFunctionRevision(fnDetail.functionId, {
      body: baseBody,
      steps: baseSteps,
      covers: [...baseCovers],
      doesNotCover: [...baseDoesNotCover],
      whyChange: `基于 v${selectedRev?.revision ?? fnDetail.revision} 手动起草新修订`,
      proposalKind: "improve",
    });
    setBusyAction(null);
    if (!res.ok) {
      onError({ code: res.code, message: `起草新修订失败：${res.message}` });
      return;
    }
    setSelectedRevId(res.data.revisionId);
    onNotice(`已基于当前版本创建修订草案 v${res.data.revision}，现可自由编辑全部字段。`);
    await onReload(fnDetail.functionId);
  };

  const handleDraftWithAi = async (): Promise<void> => {
    setBusyAction("draft_ai");
    onError(null);
    const res = await superfishApi.draftFunctionWithAi(fnDetail.functionId, {
      whyChange: aiWhyChange.trim() || undefined,
      proposalKind: aiProposalKind,
    });
    setBusyAction(null);
    if (!res.ok) {
      onError({ code: res.code, message: `开始起草任务失败：${res.message}` });
      return;
    }
    setShowAiDraftForm(false);
    setAiWhyChange("");
    onNotice(`已将「${fnDetail.name}」的 AI 修订起草任务加入后台队列（状态：${res.data.status === "queued" ? "排队中" : res.data.status}），完成后会自动生成新草案供您审阅修改。`);
    await onReload(fnDetail.functionId);
  };

  const serializeSteps = (): FunctionStepDraftDto[] =>
    stepsDraft
      .filter((s) => s.title.trim().length > 0 || s.instruction.trim().length > 0)
      .map((s, idx) => ({
        ordinal: idx + 1,
        title: s.title.trim() || `步骤 ${idx + 1}`,
        instruction: s.instruction.trim(),
        acceptance: s.acceptance.trim(),
        evidenceRequired: s.evidenceRequired,
      }));

  const handleSaveRevision = async (): Promise<void> => {
    if (!selectedRev || !editable) return;
    setBusyAction("save");
    onError(null);
    const res = await superfishApi.updateFunctionRevision(selectedRev.revisionId, {
      body: bodyDraft,
      covers: parseBoundaryList(coversDraft),
      doesNotCover: parseBoundaryList(doesNotCoverDraft),
      whyChange: whyChangeDraft.trim(),
      predictionJson: buildPredictionPayload(selectedRev.predictionJson, predictionText),
      steps: serializeSteps(),
    });
    setBusyAction(null);
    if (!res.ok) {
      onError({ code: res.code, message: `保存修订草案失败：${res.message}` });
      return;
    }
    props.drafts.delete(selectedRevId);
    onNotice(`已保存修订草案 v${res.data.revision} 的全部字段修改。`);
    await onReload(fnDetail.functionId);
  };

  const handleSubmitRevision = async (): Promise<void> => {
    if (!selectedRev || selectedRev.status !== "draft") return;
    setBusyAction("submit");
    onError(null);
    // Persist pending edits first so reviewers see latest changes
    const saveRes = await superfishApi.updateFunctionRevision(selectedRev.revisionId, {
      body: bodyDraft,
      covers: parseBoundaryList(coversDraft),
      doesNotCover: parseBoundaryList(doesNotCoverDraft),
      whyChange: whyChangeDraft.trim(),
      predictionJson: buildPredictionPayload(selectedRev.predictionJson, predictionText),
      steps: serializeSteps(),
    });
    if (!saveRes.ok) {
      setBusyAction(null);
      onError({ code: saveRes.code, message: `提交前保存修改失败：${saveRes.message}` });
      return;
    }
    props.drafts.delete(selectedRevId);
    const res = await superfishApi.submitFunctionRevision(selectedRev.revisionId);
    setBusyAction(null);
    if (!res.ok) {
      onError({ code: res.code, message: `提交审阅失败：${res.message}` });
      return;
    }
    onNotice(`修订 v${res.data.revision} 已提交为「待审阅」状态，可由所有者发布。`);
    await onReload(fnDetail.functionId);
  };

  const handlePublishRevision = async (): Promise<void> => {
    if (!selectedRev || !editable) return;
    setBusyAction("publish");
    onError(null);
    // Save latest human edits before human-gate publishing
    const saveRes = await superfishApi.updateFunctionRevision(selectedRev.revisionId, {
      body: bodyDraft,
      covers: parseBoundaryList(coversDraft),
      doesNotCover: parseBoundaryList(doesNotCoverDraft),
      whyChange: whyChangeDraft.trim(),
      predictionJson: buildPredictionPayload(selectedRev.predictionJson, predictionText),
      steps: serializeSteps(),
    });
    if (!saveRes.ok) {
      setBusyAction(null);
      setConfirmPublish(false);
      onError({ code: saveRes.code, message: `发布前保存修改失败：${saveRes.message}` });
      return;
    }
    props.drafts.delete(selectedRevId);
    // R1 — deprecate is an explicit, human-given publish intent; never inferred from editable
    // context by the server. Only a revision the UI knows was created as a deprecate proposal
    // carries it; every other publish is a normal improve publish.
    const publishIntent = selectedRev.contextJson?.proposalKind === "deprecate" ? "deprecate" : undefined;
    const res = await superfishApi.publishFunctionRevision(
      selectedRev.revisionId,
      publishIntent ? { publishIntent } : {},
    );
    setBusyAction(null);
    setConfirmPublish(false);
    if (!res.ok) {
      // Saving succeeded even when a server-side admission gate rejected publication.
      await onReload(fnDetail.functionId);
      onError({ code: res.code, message: `发布修订上线失败：${res.message}` });
      return;
    }
    onNotice(`已由人类所有者确认发布「${res.data.detail.name}」v${res.data.revision.revision} 上线生效。`);
    await onReload(res.data.detail.functionId);
  };

  const handleMergeFunctions = async (): Promise<void> => {
    if (mergeSourceIds.length === 0) return;
    setBusyAction("merge");
    onError(null);
    const res = await superfishApi.mergeFunctions({
      targetFunctionId: fnDetail.functionId,
      sourceFunctionIds: [...mergeSourceIds],
      whyChange: mergeWhyChange.trim() || `深拷贝合并 ${mergeSourceIds.length} 项来源职能`,
      targetStatus: mergeTargetStatus,
    });
    setBusyAction(null);
    setConfirmMerge(false);
    if (!res.ok) {
      onError({ code: res.code, message: `合并职能失败：${res.message}` });
      return;
    }
    setMergeSourceIds([]);
    setMergeWhyChange("");
    setShowMergePanel(false);
    onNotice(
      `深拷贝合并完成：已生成「${res.data.target.name}」v${res.data.revision.revision}（深拷贝 ${res.data.copiedStepCount} 步流程、${res.data.copiedCaseCount} 条案例），原 ${res.data.deprecatedSourceIds.length} 项来源职能已标为已弃用只读保留。`,
    );
    await onReload(res.data.target.functionId);
  };

  const addStep = (): void => {
    setStepsDraft((prev) => [
      ...prev,
      {
        key: `new-step-${Date.now()}-${prev.length}`,
        title: "",
        instruction: "",
        acceptance: "",
        evidenceRequired: false,
      },
    ]);
  };

  const updateStep = (idx: number, patch: Partial<EditableStep>): void => {
    setStepsDraft((prev) => prev.map((item, i) => (i === idx ? { ...item, ...patch } : item)));
  };

  const removeStep = (idx: number): void => {
    setStepsDraft((prev) => prev.filter((_, i) => i !== idx));
  };

  const moveStep = (idx: number, delta: -1 | 1): void => {
    setStepsDraft((prev) => {
      const target = idx + delta;
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const moved = next[idx]!;
      next[idx] = next[target]!;
      next[target] = moved;
      return next;
    });
  };

  const toggleMergeSource = (fnId: string): void => {
    setConfirmMerge(false);
    setMergeSourceIds((prev) =>
      prev.includes(fnId) ? prev.filter((id) => id !== fnId) : [...prev, fnId],
    );
  };

  return (
    <section className="sf-crew-revisions">
      <div className="sf-crew-row sf-crew-apart">
        <h3>修订历史 <span className="sf-crew-meta">{revisions.length}</span></h3>
        <div className="sf-crew-row">
          <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={!!busyAction}
            onClick={() => void handleCreateManualDraft()}>
            <BusyLabel busy={busyAction === "create_draft"} pending="起草中…">手动起草新修订</BusyLabel>
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={!!busyAction} aria-expanded={showAiDraftForm}
            onClick={() => { setShowMergePanel(false); setShowAiDraftForm((v) => !v); }}>
            {showAiDraftForm ? "收起 AI 起草" : "让 AI 起草"}
          </button>
          <button type="button" className="sf-btn sf-btn-sm" disabled={!!busyAction} aria-expanded={showMergePanel}
            onClick={() => { setShowAiDraftForm(false); setConfirmMerge(false); setShowMergePanel((v) => !v); }}>
            {showMergePanel ? "收起合并" : "合并职能"}
          </button>
        </div>
      </div>
      {data !== base && <span className="sf-crew-meta">起草新修订将使用已保存的版本。本次改动仍保留在当前草稿中。</span>}

      {/* AI Draft Enqueue Inline Form */}
      {showAiDraftForm && (
        <div
          style={{
            padding: "10px 12px",
            borderRadius: 9,
            background: "var(--sf-accent-soft)",
            border: "1px solid var(--sf-accent-border)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <strong style={{ fontSize: 13 }}>AI 在后台起草，您审核后再发布。</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfSelect
              ariaLabel="AI 起草提案类型"
              value={aiProposalKind}
              options={PROPOSAL_KIND_OPTIONS}
              onChange={setAiProposalKind}
              style={{ minWidth: 210 }}
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: "min(220px,100%)" }}
              placeholder="补充改进方向或背景说明（可选，按 Enter 入队）…"
              value={aiWhyChange}
              onChange={(e) => setAiWhyChange(e.target.value)}
              onKeyDown={createEnterHandler(() => void handleDraftWithAi(), {
                guard: () => busyAction === null,
              })}
            />
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={busyAction !== null}
              onClick={() => void handleDraftWithAi()}
            >
              <BusyLabel busy={busyAction === "draft_ai"} pending="入队中…">入队 AI 起草</BusyLabel>
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Deep-Copy Function Merge Panel (Decision A) */}
      {showMergePanel && (
        <div
          style={{
            padding: "11px 13px",
            borderRadius: 9,
            background: "var(--sf-warn-soft)",
            border: "1px solid var(--sf-warn-border)",
            display: "flex",
            flexDirection: "column",
            gap: 9,
          }}
        >
          <div>
            <strong style={{ fontSize: 13 }}>合并其他职能到「{fnDetail.name}」</strong>
            <div style={{ fontSize: 13, color: "var(--sf-ink-2)", marginTop: 2 }}>
              所选职能的步骤和案例将复制到新版本，来源职能会标记为已弃用并只读保留。
            </div>
          </div>

          {mergeCandidates.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
              当前没有可合并的其他活跃职能。
            </div>
          ) : (
            <div
              className="sf-pane-scroll"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 5,
                maxHeight: 165,
                padding: 8,
                borderRadius: 8,
                background: "var(--sf-surface)",
                border: "1px solid var(--sf-border)",
              }}
            >
              {mergeCandidates.map((cand) => {
                const checked = mergeSourceIds.includes(cand.functionId);
                const statusMeta = FUNCTION_STATUS_META[cand.status] ?? {
                  label: cand.status,
                  tone: "neutral" as const,
                };
                return (
                  <label
                    key={cand.functionId}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "5px 8px",
                      borderRadius: 6,
                      background: checked ? "var(--sf-accent-soft)" : "transparent",
                      cursor: "pointer",
                      fontSize: 13,
                    }}
                  >
                    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleMergeSource(cand.functionId)}
                      />
                      <strong>{cand.name}</strong>
                      <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                    </span>
                    <span style={{ fontSize: 13, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                      {cand.stepCount} 步 · {cand.caseCount} 用例
                    </span>
                  </label>
                );
              })}
            </div>
          )}

          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <SfSelect
              ariaLabel="合并后目标状态"
              value={mergeTargetStatus}
              options={MERGE_TARGET_STATUS_OPTIONS}
              onChange={(v) => { setConfirmMerge(false); setMergeTargetStatus(v); }}
              style={{ minWidth: 195 }}
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: "min(200px,100%)" }}
              placeholder="合并原因与说明（将记入新版本变更理由与审计）…"
              value={mergeWhyChange}
              onChange={(e) => setMergeWhyChange(e.target.value)}
            />
            <InlineConfirmButton
              label={`深拷贝合并 (${mergeSourceIds.length})`}
              confirmLabel="确认合并并弃用来源"
              busyLabel="合并中…"
              busy={busyAction === "merge"}
              disabled={mergeSourceIds.length === 0 || busyAction !== null}
              confirming={confirmMerge}
              onConfirmingChange={setConfirmMerge}
              onConfirm={handleMergeFunctions}
            />
          </div>
        </div>
      )}

      {!revisions.length ? (
        <div className="sf-crew-meta">暂无修订历史。请手动起草新修订，或让 AI 起草。</div>
      ) : (
        <div className="sf-crew-history" aria-label="选择修订版本">
          {revisions.map((rev) => {
            const meta = FUNCTION_REVISION_STATUS_META[rev.status];
            return (
              <button type="button" key={rev.revisionId} aria-current={rev.revisionId === selectedRevId}
                disabled={busyAction !== null} onClick={() => setSelectedRevId(rev.revisionId)}
                title={rev.whyChange ?? undefined}>
                <strong>v{rev.revision}</strong>
                <Badge tone={meta?.tone}>{meta?.label ?? rev.status}</Badge>
                {rev.revisionId === fnDetail.currentRevisionId && <span>生效中</span>}
                {props.drafts.has(rev.revisionId) && <span>未保存</span>}
              </button>
            );
          })}
        </div>
      )}

      {selectedRev && (
        <>
          <div className="sf-crew-log">
            <div className="sf-crew-row">
              <h3>修订 v{selectedRev.revision}</h3>
              <Badge tone={editable ? "accent" : "neutral"}>{editable ? "可编辑" : "只读"}</Badge>
              <span className="sf-crew-meta">
                {selectedRev.proposedBy && "由 " + selectedRev.proposedBy + " 起草 · "}
                {formatIso(selectedRev.publishedAt ?? selectedRev.updatedAt ?? selectedRev.createdAt, "minute")}
              </span>
              {selectedRev.memEntryId && <button type="button" className="sf-btn sf-btn-sm" disabled={!onInspectProvenance}
                title={selectedRev.memEntryId} onClick={() => onInspectProvenance?.("memory", selectedRev.memEntryId!)}>
                来源记忆 · {selectedRev.memEntryId.slice(0, 12)}
              </button>}
            </div>
            {selectedRev.whyChange && <p>{selectedRev.whyChange}</p>}
            <p>预期改善 · {summarizeScorecardJson(selectedRev.predictionJson) || "未填写"}</p>
            {!editable && <span className="sf-crew-meta">历史版本仅供查阅。点击「手动起草新修订」创建可编辑的副本。</span>}
          </div>

          <RevisionEvidence key={`${selectedRev.revisionId}:${fnDetail.currentRevisionId}:${selectedRev.status}:${data !== base}`}
            fn={fnDetail} rev={selectedRev} dirty={data !== base} busy={busyAction !== null}
            setBusy={setBusyAction} onReload={onReload} onNotice={onNotice} onError={onError}/>

          {/* Body */}
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>职能正文（Markdown 指导手册）</span>
            <textarea
              className="sf-textarea"
              rows={8}
              readOnly={!editable} disabled={busyAction !== null}
              value={bodyDraft}
              onChange={(e) => edit({ bodyDraft: e.target.value })}
              placeholder="编写该职能的核心方法论、关键约束与执行原则…"
            />
          </label>

          {/* Covers & Does Not Cover */}
          <div className="sf-crew-columns" style={{ gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                覆盖边界（每行或逗号分隔）
              </span>
              <textarea
                className="sf-textarea"
                rows={3}
                readOnly={!editable} disabled={busyAction !== null}
                value={coversDraft}
                onChange={(e) => edit({ coversDraft: e.target.value })}
                placeholder="例如：&#10;项目需求拆解&#10;架构边界评审"
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                不覆盖边界（红线护栏，每行或逗号分隔）
              </span>
              <textarea
                className="sf-textarea"
                rows={3}
                readOnly={!editable} disabled={busyAction !== null}
                value={doesNotCoverDraft}
                onChange={(e) => edit({ doesNotCoverDraft: e.target.value })}
                placeholder="例如：&#10;跳过人工确认直接外发&#10;修改生产库历史数据"
              />
            </label>
          </div>

          {/* Why Change & Prediction Target */}
          <div className="sf-crew-columns" style={{ gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>变更理由</span>
              <input
                className="sf-input"
                readOnly={!editable} disabled={busyAction !== null}
                value={whyChangeDraft}
                onChange={(e) => edit({ whyChangeDraft: e.target.value })}
                placeholder="说明本版为何修订，解决了什么复盘问题…"
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                预期改善目标（自动封装入记分卡）
              </span>
              <input
                className="sf-input"
                readOnly={!editable} disabled={busyAction !== null}
                value={predictionText}
                onChange={(e) => edit({ predictionText: e.target.value })}
                placeholder="例如：将交付返工率降到 0，并消除边界遗漏…"
              />
            </label>
          </div>

          {/* Visual Steps Editor */}
          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                执行步骤 · {stepsDraft.length}
              </span>
              {editable && (
                <button
                  type="button"
                  className="sf-btn"
                  style={{ padding: "2px 9px", fontSize: 13 }}
                  disabled={busyAction !== null}
                  onClick={addStep}
                >
                  + 新增步骤
                </button>
              )}
            </div>

            {stepsDraft.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                当前修订尚未配置步骤。{editable ? "可点击「+ 新增步骤」逐条编排执行指令与验收口径。" : ""}
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
                {stepsDraft.map((st, idx) => (
                  <div
                    key={st.key}
                    style={{
                      padding: "9px 11px",
                      borderRadius: 8,
                      background: "var(--sf-surface)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: "min(200px,100%)" }}>
                        <Badge tone="accent">第 {idx + 1} 步</Badge>
                        <input
                          className="sf-input"
                          style={{ flex: 1 }}
                          readOnly={!editable} disabled={busyAction !== null}
                          value={st.title}
                          onChange={(e) => updateStep(idx, { title: e.target.value })}
                          placeholder="步骤标题"
                        />
                      </div>
                      {editable && (
                        <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "2px 7px", fontSize: 13 }}
                            disabled={idx === 0 || busyAction !== null}
                            onClick={() => moveStep(idx, -1)}
                          >
                            上移
                          </button>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "2px 7px", fontSize: 13 }}
                            disabled={idx === stepsDraft.length - 1 || busyAction !== null}
                            onClick={() => moveStep(idx, 1)}
                          >
                            下移
                          </button>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "2px 7px", fontSize: 13, color: "var(--sf-danger)" }}
                            disabled={busyAction !== null}
                            onClick={() => removeStep(idx)}
                          >
                            删除
                          </button>
                        </div>
                      )}
                    </div>
                    <textarea
                      className="sf-textarea"
                      rows={2}
                      readOnly={!editable} disabled={busyAction !== null}
                      value={st.instruction}
                      onChange={(e) => updateStep(idx, { instruction: e.target.value })}
                      placeholder="执行说明：具体操作步骤与注意边界…"
                    />
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <input
                        className="sf-input"
                        style={{ flex: 1, minWidth: "min(220px,100%)" }}
                        readOnly={!editable} disabled={busyAction !== null}
                        value={st.acceptance}
                        onChange={(e) => updateStep(idx, { acceptance: e.target.value })}
                        placeholder="验收口径：达到什么可核验标准才算通过…"
                      />
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 13,
                          color: "var(--sf-ink-2)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <input
                          type="checkbox"
                          disabled={!editable || busyAction !== null}
                          checked={st.evidenceRequired}
                          onChange={(e) => updateStep(idx, { evidenceRequired: e.target.checked })}
                        />
                        必须留存实证
                      </label>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Bottom Action Bar (Save / Submit / Human-Gate Publish) */}
          {editable && (
            <div className="sf-crew-row sf-crew-apart sf-crew-rev-actions">
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn"
                  disabled={busyAction !== null || !bodyDraft.trim()}
                  onClick={() => void handleSaveRevision()}
                >
                  <BusyLabel busy={busyAction === "save"} pending="保存中…">保存修改</BusyLabel>
                </button>
                {selectedRev.status === "draft" && (
                  <button
                    type="button"
                    className="sf-btn"
                    disabled={busyAction !== null || !bodyDraft.trim()}
                    onClick={() => void handleSubmitRevision()}
                  >
                    <BusyLabel busy={busyAction === "submit"} pending="提交中…">提交审阅</BusyLabel>
                  </button>
                )}
              </div>

              <InlineConfirmButton
                label="所有者发布"
                confirmLabel="确认签字发布此版"
                busyLabel="发布中…"
                busy={busyAction === "publish"}
                disabled={busyAction !== null || !bodyDraft.trim()}
                confirming={confirmPublish}
                onConfirmingChange={setConfirmPublish}
                onConfirm={handlePublishRevision}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
