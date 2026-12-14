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

export interface FunctionDraftEditorProps {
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

  // Full-field draft editor states
  const [bodyDraft, setBodyDraft] = useState<string>("");
  const [coversDraft, setCoversDraft] = useState<string>("");
  const [doesNotCoverDraft, setDoesNotCoverDraft] = useState<string>("");
  const [whyChangeDraft, setWhyChangeDraft] = useState<string>("");
  const [predictionText, setPredictionText] = useState<string>("");
  const [stepsDraft, setStepsDraft] = useState<readonly EditableStep[]>([]);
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

  // Hydrate editor fields whenever selected revision changes
  useEffect(() => {
    setConfirmPublish(false);
    if (!selectedRev) {
      setBodyDraft(fnDetail.body ?? "");
      setCoversDraft(fnDetail.covers.join("\n"));
      setDoesNotCoverDraft(fnDetail.doesNotCover.join("\n"));
      setWhyChangeDraft("");
      setPredictionText("");
      setStepsDraft(
        fnDetail.steps.map((s, idx) => ({
          key: s.stepId || `step-${idx}`,
          title: s.title,
          instruction: s.instruction,
          acceptance: s.acceptance,
          evidenceRequired: s.evidenceRequired,
        })),
      );
      return;
    }

    const revCovers = readRevisionBoundary(selectedRev, "covers", fnDetail.covers);
    const revDoesNotCover = readRevisionBoundary(selectedRev, "doesNotCover", fnDetail.doesNotCover);
    const revSteps =
      selectedRev.steps && selectedRev.steps.length > 0
        ? selectedRev.steps
        : selectedRev.revisionId === fnDetail.currentRevisionId
          ? fnDetail.steps
          : [];

    setBodyDraft(selectedRev.body ?? "");
    setCoversDraft(revCovers.join("\n"));
    setDoesNotCoverDraft(revDoesNotCover.join("\n"));
    setWhyChangeDraft(selectedRev.whyChange ?? "");
    setPredictionText(extractPredictionSummary(selectedRev.predictionJson));
    setStepsDraft(
      revSteps.map((s, idx) => ({
        key: s.stepId || `${selectedRev.revisionId}-step-${idx}`,
        title: s.title,
        instruction: s.instruction,
        acceptance: s.acceptance,
        evidenceRequired: s.evidenceRequired,
      })),
    );
  }, [fnDetail.body, fnDetail.covers, fnDetail.currentRevisionId, fnDetail.doesNotCover, fnDetail.steps, selectedRev]);

  const editable = selectedRev ? isRevisionEditable(selectedRev.status) : false;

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
      onError({ code: res.code, message: `入队 AI 起草任务失败：${res.message}` });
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
    const res = await superfishApi.submitFunctionRevision(selectedRev.revisionId);
    setBusyAction(null);
    if (!res.ok) {
      onError({ code: res.code, message: `提交审阅失败：${res.message}` });
      return;
    }
    onNotice(`修订 v${res.data.revision} 已提交为「待审阅」状态，可由人类所有者确认发布上线。`);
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
    setMergeSourceIds((prev) =>
      prev.includes(fnId) ? prev.filter((id) => id !== fnId) : [...prev, fnId],
    );
  };

  return (
    <section className="sf-card" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* Header & Revision Creation Actions */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div>
          <strong style={{ fontSize: 18 }}>修订历史与草案编辑器 ({revisions.length})</strong>
          <div style={{ fontSize: 16, color: "var(--sf-ink-3)", marginTop: 1 }}>
            已上线版本只读保护不可原地篡改；起草新修订后可人工全字段编辑，经人类所有者确认后发布生效
          </div>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            disabled={busyAction !== null}
            onClick={() => void handleCreateManualDraft()}
          >
            {busyAction === "create_draft" ? "起草中…" : "手动起草新修订"}
          </button>
          <button
            type="button"
            className="sf-btn"
            disabled={busyAction !== null}
            onClick={() => setShowAiDraftForm((v) => !v)}
          >
            {showAiDraftForm ? "收起 AI 起草" : "让 AI 起草新修订"}
          </button>
          <button
            type="button"
            className="sf-btn"
            disabled={busyAction !== null}
            onClick={() => setShowMergePanel((v) => !v)}
          >
            {showMergePanel ? "收起合并面板" : "合并其他职能（深拷贝）"}
          </button>
        </div>
      </div>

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
          <strong style={{ fontSize: 16 }}>委托 AI 后台起草新修订草案（绝不自动发布，产出后仍由您编辑与拍板）</strong>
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
              style={{ flex: 1, minWidth: 220 }}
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
              {busyAction === "draft_ai" ? "入队中…" : "入队 AI 起草"}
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
            <strong style={{ fontSize: 16 }}>合并其他职能到「{fnDetail.name}」（深拷贝策略）</strong>
            <div style={{ fontSize: 16, color: "var(--sf-ink-2)", marginTop: 2 }}>
              将把所选来源职能的全部步骤与案例深拷贝入本职能新版本，原职能标记为「已弃用」只读保留，绝不破坏历史记录。
            </div>
          </div>

          {mergeCandidates.length === 0 ? (
            <div style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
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
                      fontSize: 16,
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
                    <span style={{ fontSize: 16, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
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
              onChange={setMergeTargetStatus}
              style={{ minWidth: 195 }}
            />
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: 200 }}
              placeholder="合并原因与说明（将记入新版本变更理由与审计）…"
              value={mergeWhyChange}
              onChange={(e) => setMergeWhyChange(e.target.value)}
            />
            <InlineConfirmButton
              label={`深拷贝合并 (${mergeSourceIds.length})`}
              confirmLabel="确认执行深拷贝合并并弃用源职能"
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

      {/* Revision History List */}
      {revisions.length === 0 ? (
        <div style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
          当前尚无修订历史记录，点击上方「手动起草新修订」或「让 AI 起草新修订」即可开始迭代。
        </div>
      ) : (
        <div className="sf-pane-scroll" style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 200 }}>
          {revisions.map((rev) => {
            const active = rev.revisionId === selectedRevId;
            const meta = FUNCTION_REVISION_STATUS_META[rev.status] ?? {
              label: rev.status,
              tone: "neutral" as const,
            };
            const predSummary = summarizeScorecardJson(rev.predictionJson);
            const obsSummary = summarizeScorecardJson(rev.observedJson);
            return (
              <div
                key={rev.revisionId}
                role="button"
                tabIndex={0}
                className="sf-list-item"
                data-active={active}
                onClick={() => setSelectedRevId(rev.revisionId)}
                onKeyDown={createEnterHandler(() => setSelectedRevId(rev.revisionId))}
                style={{
                  padding: "8px 11px",
                  border: `1px solid ${active ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
                  background: active ? "var(--sf-accent-soft)" : "var(--sf-surface-subtle)",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 16 }}>v{rev.revision}</strong>
                    <Badge tone={meta.tone}>{meta.label}</Badge>
                    {rev.revisionId === fnDetail.currentRevisionId && (
                      <Badge tone="accent">当前生效版</Badge>
                    )}
                    {rev.memEntryId && (
                      <button
                        type="button"
                        className="sf-btn"
                        style={{ padding: "1px 6px", fontSize: 16 }}
                        onClick={(ev) => {
                          ev.stopPropagation();
                          onInspectProvenance?.("memory", rev.memEntryId!);
                        }}
                        disabled={!onInspectProvenance}
                        title={`来源记忆：${rev.memEntryId}`}
                      >
                        来源记忆：{rev.memEntryId.slice(0, 12)}
                      </button>
                    )}
                  </div>
                  <span className="sf-mono" style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                    {formatIso(rev.publishedAt ?? rev.updatedAt ?? rev.createdAt, "minute")}
                  </span>
                </div>
                {rev.whyChange && (
                  <div style={{ fontSize: 16, color: "var(--sf-ink-2)" }}>
                    变更理由：{rev.whyChange}
                  </div>
                )}
                {(predSummary || obsSummary) && (
                  <div style={{ fontSize: 16, color: "var(--sf-ink-3)", display: "flex", gap: 10, flexWrap: "wrap" }}>
                    {predSummary && <span>预期改善：{predSummary}</span>}
                    {obsSummary && <span style={{ color: "var(--sf-ok)" }}>实测观测：{obsSummary}</span>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Selected Revision Full-Field Editor */}
      {selectedRev && (
        <div
          style={{
            padding: "12px 14px",
            borderRadius: 10,
            background: "var(--sf-surface-subtle)",
            border: `1px solid ${editable ? "var(--sf-accent-border)" : "var(--sf-border)"}`,
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <strong style={{ fontSize: 16 }}>正在查看修订 v{selectedRev.revision}</strong>
              <Badge tone={FUNCTION_REVISION_STATUS_META[selectedRev.status]?.tone ?? "neutral"}>
                {FUNCTION_REVISION_STATUS_META[selectedRev.status]?.label ?? selectedRev.status}
              </Badge>
              {editable ? (
                <Badge tone="accent">人工全字段可编辑</Badge>
              ) : (
                <Badge tone="neutral">只读锁定</Badge>
              )}
            </div>
            {selectedRev.proposedBy && (
              <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                起草方：{selectedRev.proposedBy}
              </span>
            )}
          </div>

          {!editable && (
            <div
              role="status"
              style={{
                padding: "8px 11px",
                borderRadius: 8,
                background: "var(--sf-warn-soft)",
                border: "1px solid var(--sf-warn-border)",
                color: "var(--sf-warn)",
                fontSize: 16,
              }}
            >
              {selectedRev.status === "published"
                ? "已上线版本不可原地改写，请点击上方「手动起草新修订」基于本版另起新版。"
                : "该历史版本已归档锁定，仅支持只读查阅；如需继续迭代，请点击上方「手动起草新修订」。"}
            </div>
          )}

          {/* Body */}
          <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>职能正文（Markdown 指导手册）</span>
            <textarea
              className="sf-textarea"
              rows={5}
              disabled={!editable || busyAction !== null}
              value={bodyDraft}
              onChange={(e) => setBodyDraft(e.target.value)}
              placeholder="编写该职能的核心方法论、关键约束与执行原则…"
            />
          </label>

          {/* Covers & Does Not Cover */}
          <div className="sf-grid-2" style={{ gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                覆盖边界（每行或逗号分隔）
              </span>
              <textarea
                className="sf-textarea"
                rows={3}
                disabled={!editable || busyAction !== null}
                value={coversDraft}
                onChange={(e) => setCoversDraft(e.target.value)}
                placeholder="例如：&#10;项目需求拆解&#10;架构边界评审"
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                不覆盖边界（红线护栏，每行或逗号分隔）
              </span>
              <textarea
                className="sf-textarea"
                rows={3}
                disabled={!editable || busyAction !== null}
                value={doesNotCoverDraft}
                onChange={(e) => setDoesNotCoverDraft(e.target.value)}
                placeholder="例如：&#10;跳过人工确认直接外发&#10;修改生产库历史数据"
              />
            </label>
          </div>

          {/* Why Change & Prediction Target */}
          <div className="sf-grid-2" style={{ gap: 10 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>变更理由</span>
              <input
                className="sf-input"
                disabled={!editable || busyAction !== null}
                value={whyChangeDraft}
                onChange={(e) => setWhyChangeDraft(e.target.value)}
                placeholder="说明本版为何修订，解决了什么复盘问题…"
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                预期改善目标（自动封装入记分卡）
              </span>
              <input
                className="sf-input"
                disabled={!editable || busyAction !== null}
                value={predictionText}
                onChange={(e) => setPredictionText(e.target.value)}
                placeholder="例如：将交付返工率降到 0，并消除边界遗漏…"
              />
            </label>
          </div>

          {/* Visual Steps Editor */}
          <div style={{ display: "flex", flexDirection: "column", gap: 7 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 16, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                标准执行步骤编辑器 ({stepsDraft.length} 步)
              </span>
              {editable && (
                <button
                  type="button"
                  className="sf-btn"
                  style={{ padding: "2px 9px", fontSize: 16 }}
                  disabled={busyAction !== null}
                  onClick={addStep}
                >
                  + 新增步骤
                </button>
              )}
            </div>

            {stepsDraft.length === 0 ? (
              <div style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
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
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flex: 1, minWidth: 200 }}>
                        <Badge tone="accent">第 {idx + 1} 步</Badge>
                        <input
                          className="sf-input"
                          style={{ flex: 1 }}
                          disabled={!editable || busyAction !== null}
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
                            style={{ padding: "2px 7px", fontSize: 16 }}
                            disabled={idx === 0 || busyAction !== null}
                            onClick={() => moveStep(idx, -1)}
                          >
                            上移
                          </button>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "2px 7px", fontSize: 16 }}
                            disabled={idx === stepsDraft.length - 1 || busyAction !== null}
                            onClick={() => moveStep(idx, 1)}
                          >
                            下移
                          </button>
                          <button
                            type="button"
                            className="sf-btn"
                            style={{ padding: "2px 7px", fontSize: 16, color: "var(--sf-danger)" }}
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
                      disabled={!editable || busyAction !== null}
                      value={st.instruction}
                      onChange={(e) => updateStep(idx, { instruction: e.target.value })}
                      placeholder="执行说明：具体操作步骤与注意边界…"
                    />
                    <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                      <input
                        className="sf-input"
                        style={{ flex: 1, minWidth: 220 }}
                        disabled={!editable || busyAction !== null}
                        value={st.acceptance}
                        onChange={(e) => updateStep(idx, { acceptance: e.target.value })}
                        placeholder="验收口径：达到什么可核验标准才算通过…"
                      />
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 5,
                          fontSize: 16,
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
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
                paddingTop: 8,
                borderTop: "1px solid var(--sf-border)",
              }}
            >
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn"
                  disabled={busyAction !== null || !bodyDraft.trim()}
                  onClick={() => void handleSaveRevision()}
                >
                  {busyAction === "save" ? "保存中…" : "保存修改"}
                </button>
                {selectedRev.status === "draft" && (
                  <button
                    type="button"
                    className="sf-btn"
                    disabled={busyAction !== null || !bodyDraft.trim()}
                    onClick={() => void handleSubmitRevision()}
                  >
                    {busyAction === "submit" ? "提交中…" : "提交审阅"}
                  </button>
                )}
              </div>

              <InlineConfirmButton
                label="人类所有者确认发布上线"
                confirmLabel="确认签字发布该版上线"
                busyLabel="发布中…"
                busy={busyAction === "publish"}
                disabled={busyAction !== null || !bodyDraft.trim()}
                confirming={confirmPublish}
                onConfirmingChange={setConfirmPublish}
                onConfirm={handlePublishRevision}
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
