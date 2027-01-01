/**
 * DraftToolsDialog — one-layer SfDialog with two first-level material tabs:
 * 「AI 起草提案」｜「合并职能」.
 *
 * Real bindings:
 *  - AI drafting calls POST /functions/:id/draft-ai (async task) and polls
 *    GET /evolution/tasks. The worker itself creates a `proposed` revision; there
 *    is no separate adopt endpoint, so 「刷新并查看审阅修订」 reloads the detail
 *    and nothing is ever auto-published.
 *  - Merge calls POST /functions/merge with targetStatus:"proposed" so the
 *    result always stops at a reviewable revision (human sign-off remains
 *    mandatory); source functions are marked deprecated by the backend.
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import { SfAlertIcon, SfButton, SfDialog, SfInput, SfTextarea } from "../ui/index.ts";
import { trapTabKey } from "./focusUtils.ts";
import { apiErrorMessage } from "./livePartnersApi.ts";
import type { AiRequestInput, AiTaskState } from "./livePartnersTypes.ts";
import {
  FUNCTION_STATUS_LABEL,
  type FunctionDef,
  type FunctionDraftState,
} from "./model.ts";

export type DraftToolsTab = "ai" | "merge";

export interface DraftToolsDialogProps {
  readonly open: boolean;
  readonly initialTab: DraftToolsTab;
  readonly func: FunctionDef;
  readonly draft: FunctionDraftState;
  readonly allFunctions: readonly FunctionDef[];
  readonly activeStepId: string;
  readonly isActive?: boolean;
  readonly onClose: () => void;
  readonly onDraftAi?: (input: AiRequestInput) => Promise<AiTaskState>;
  readonly onPollAiTask?: (taskId: string) => Promise<AiTaskState>;
  readonly onReloadFunction?: () => Promise<FunctionDef | null | void> | void;
  readonly onMergeFunctions?: (sourceIds: string[], whyChange: string) => Promise<void>;
  readonly onNotice?: (message: string | null) => void;
}

type ProposalKind = "improve" | "merge" | "deprecate" | "create";

const AI_PROPOSAL_OPTIONS: readonly { readonly id: ProposalKind; readonly label: string }[] = [
  { id: "improve", label: "改进" },
  { id: "merge", label: "合并" },
  { id: "deprecate", label: "废弃" },
  { id: "create", label: "新建" },
];

const TASK_STATUS_LABEL: Readonly<Record<string, string>> = {
  queued: "排队中 · 等待后台处理",
  running: "生成中 · 后台正在起草",
  parked: "已停放 · 未生成合格草稿",
  done: "已完成 · 已生成审阅中修订",
  failed: "失败",
  expired: "已过期",
  unknown: "暂未在最近任务列表里查到 · 继续查询中",
};

function taskStatusLabel(status: string): string {
  return TASK_STATUS_LABEL[status] ?? `任务状态：${status}`;
}

function isTerminal(status: string): boolean {
  return status === "done" || status === "failed" || status === "expired" || status === "parked";
}

function taskResultText(result: unknown): string {
  if (result === null || result === undefined) return "";
  if (typeof result === "string") return result;
  if (typeof result === "object") {
    try {
      return JSON.stringify(result, null, 2);
    } catch {
      return String(result);
    }
  }
  return String(result);
}

export function DraftToolsDialog(props: DraftToolsDialogProps): ReactElement {
  const [tab, setTab] = useState<DraftToolsTab>(props.initialTab);
  const [aiKind, setAiKind] = useState<ProposalKind>("improve");
  const [aiWhy, setAiWhy] = useState("");
  const [aiTask, setAiTask] = useState<AiTaskState | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiReloadBusy, setAiReloadBusy] = useState(false);
  const [aiMergeSelected, setAiMergeSelected] = useState<readonly string[]>([]);
  const [aiPollStartedAt, setAiPollStartedAt] = useState<number | null>(null);
  const [aiPollTimedOut, setAiPollTimedOut] = useState(false);
  const [mergeSelected, setMergeSelected] = useState<readonly string[]>([]);
  const [mergeWhy, setMergeWhy] = useState("");
  const [mergeBusy, setMergeBusy] = useState(false);
  const [mergeError, setMergeError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!props.open) return;
    setTab(props.initialTab);
    setAiKind("improve");
    setAiWhy("");
    setAiTask(null);
    setAiError(null);
    setAiBusy(false);
    setAiMergeSelected([]);
    setAiPollStartedAt(null);
    setAiPollTimedOut(false);
    setMergeSelected([]);
    setMergeWhy("");
    setMergeError(null);
    setMergeBusy(false);
  }, [props.open, props.initialTab]);

  // Poll the real AI task while the dialog is open and the page is active.
  const taskId = aiTask?.taskId ?? null;
  const taskStatus = aiTask?.status ?? "";
  useEffect(() => {
    if (!props.open || props.isActive === false || !taskId || isTerminal(taskStatus) || aiPollTimedOut) return undefined;
    if (!props.onPollAiTask) return undefined;
    let cancelled = false;
    const tick = async (): Promise<void> => {
      if (aiPollStartedAt !== null && Date.now() - aiPollStartedAt > 5 * 60 * 1000) {
        if (!cancelled) {
          setAiPollTimedOut(true);
          setAiError("暂时查不到任务状态（任务可能已掉出最近任务列表），可稍后手动刷新职能详情确认结果。");
        }
        return;
      }
      try {
        const next = await props.onPollAiTask!(taskId);
        if (!cancelled) setAiTask(next);
      } catch (error) {
        if (!cancelled) setAiError(apiErrorMessage(error));
      }
    };
    const timer = setInterval(() => {
      void tick();
    }, 1200);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [props.open, props.isActive, props.onPollAiTask, taskId, taskStatus, aiPollStartedAt, aiPollTimedOut]);

  const candidates = useMemo(
    () =>
      props.allFunctions.filter((candidate) => {
        if (candidate.id === props.func.id) return false;
        const status: string = candidate.backendStatus ?? candidate.status;
        return status !== "deprecated" && status !== "retired";
      }),
    [props.allFunctions, props.func.id],
  );
  const aiMergeCandidates = candidates;

  const toggleSource = (id: string): void => {
    setMergeError(null);
    setMergeSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const toggleAiMergeSource = (id: string): void => {
    setAiError(null);
    setAiMergeSelected((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  };

  const startAiDraft = async (): Promise<void> => {
    if (aiBusy || !props.onDraftAi) {
      if (!props.onDraftAi) setAiError("当前未连接 AI 起草接口。");
      return;
    }
    if (aiKind === "merge" && aiMergeSelected.length === 0) {
      setAiError("请选择要合并的来源职能（至少选择 1 项）。");
      return;
    }
    setAiBusy(true);
    setAiError(null);
    setAiTask(null);
    setAiPollTimedOut(false);
    try {
      const task = await props.onDraftAi({
        proposalKind: aiKind,
        whyChange: aiWhy.trim(),
        ...(aiKind === "merge" ? { mergeSourceIds: [...aiMergeSelected] } : {}),
      });
      setAiTask(task);
      setAiPollStartedAt(Date.now());
    } catch (error) {
      setAiError(apiErrorMessage(error));
    } finally {
      setAiBusy(false);
    }
  };

  const reloadAfterAi = async (): Promise<void> => {
    if (aiReloadBusy) return;
    setAiReloadBusy(true);
    setAiError(null);
    try {
      const beforeIds = new Set((props.func.revisions ?? []).map((rev) => rev.revisionId));
      const result = await props.onReloadFunction?.();
      if (!result || typeof result !== "object") {
        setAiError("已请求刷新职能详情，但未能核对到新修订；请手动刷新后确认结果。");
        return;
      }
      const refreshed = result.revisions ?? [];
      const rawResult = aiTask?.result;
      const resultRevisionId =
        rawResult && typeof rawResult === "object" && typeof (rawResult as Record<string, unknown>).revisionId === "string"
          ? ((rawResult as Record<string, unknown>).revisionId as string)
          : null;
      const hasNewProposed = refreshed.some((rev) => rev.status === "proposed" && !beforeIds.has(rev.revisionId));
      const resultPresent = resultRevisionId
        ? refreshed.some((rev) => rev.revisionId === resultRevisionId && rev.status === "proposed")
        : null;
      if (resultPresent === false || (resultPresent === null && !hasNewProposed)) {
        setAiError("任务已完成，但未在最新职能详情中找到对应的审阅中修订；请刷新职能详情后核对。");
        return;
      }
      props.onNotice?.("已刷新职能详情：AI 起草生成的审阅中修订已载入（尚未发布）");
      props.onClose();
    } catch (error) {
      setAiError(apiErrorMessage(error));
    } finally {
      setAiReloadBusy(false);
    }
  };

  const confirmMerge = async (): Promise<void> => {
    if (mergeSelected.length === 0 || mergeBusy) return;
    if (!props.onMergeFunctions) {
      setMergeError("当前未连接合并职能接口。");
      return;
    }
    setMergeBusy(true);
    setMergeError(null);
    try {
      await props.onMergeFunctions([...mergeSelected], mergeWhy.trim());
      await props.onReloadFunction?.();
      props.onNotice?.("已合并到待审阅修订（尚未发布生效）；来源职能已标记为弃用");
      props.onClose();
    } catch (error) {
      setMergeError(apiErrorMessage(error));
    } finally {
      setMergeBusy(false);
    }
  };

  const cardStatus = aiTask ? taskStatusLabel(aiTask.status) : "";
  const done = aiTask?.status === "done";
  const failed = aiTask ? ["failed", "expired", "parked"].includes(aiTask.status) : false;

  return (
    <SfDialog
      open={props.open}
      title="起草与合并"
      subtitle={`${props.func.name} · 单层弹窗 · AI 与合并结果都停在修订审阅，不会自动发布`}
      width={880}
      layoutKind="compose"
      data-testid="draft-tools-dialog"
      onClose={() => {
        if (!aiBusy && !mergeBusy) props.onClose();
      }}
    >
      <div
        ref={bodyRef}
        className="sfp-draft-dialog"
        onKeyDown={(event) => trapTabKey(event, bodyRef.current)}
      >
        <div className="sfp-draft-tabs" role="tablist" aria-label="起草与合并">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "ai"}
            className="sfp-draft-tab"
            data-active={tab === "ai" ? "true" : "false"}
            data-testid="draft-tab-ai"
            onClick={() => setTab("ai")}
          >
            AI 起草提案
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "merge"}
            className="sfp-draft-tab"
            data-active={tab === "merge" ? "true" : "false"}
            data-testid="draft-tab-merge"
            onClick={() => setTab("merge")}
          >
            合并职能
          </button>
        </div>

        {tab === "ai" ? (
          <section className="sfp-draft-pane" data-testid="draft-pane-ai">
            <div className="sfp-draft-field">
              <span className="sfp-draft-label">提案类型</span>
              <div className="sfp-draft-kinds" role="radiogroup" aria-label="AI 起草提案类型">
                {AI_PROPOSAL_OPTIONS.map((option) => {
                  const active = aiKind === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className="sfp-mat-chip"
                      data-active={active ? "true" : "false"}
                      data-testid={`ai-kind-${option.id}`}
                      onClick={() => {
                        setAiKind(option.id);
                        setAiError(null);
                      }}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {aiKind === "merge" ? (
              <div className="sfp-draft-field" data-testid="ai-merge-sources">
                <span className="sfp-draft-label">合并来源职能（至少选 1 项）</span>
                {aiMergeCandidates.length === 0 ? (
                  <div className="sfp-empty sfp-empty-compact" data-testid="ai-merge-empty">
                    暂无可合并的其他职能；合并类型需要至少一个来源职能。
                  </div>
                ) : (
                  <div className="sfp-merge-list" role="group" aria-label="AI 合并来源职能">
                    {aiMergeCandidates.map((candidate) => {
                      const checked = aiMergeSelected.includes(candidate.id);
                      return (
                        <label key={candidate.id} className="sfp-merge-row" data-checked={checked ? "true" : "false"}>
                          <span className="sfp-merge-row-main">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={aiBusy}
                              data-testid={`ai-merge-source-${candidate.id}`}
                              onChange={() => toggleAiMergeSource(candidate.id)}
                            />
                            <strong>{candidate.name}</strong>
                            <span className="sfp-status-tag" data-status={candidate.status}>
                              {FUNCTION_STATUS_LABEL[candidate.status]}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
                <span className="sfp-muted-hint">
                  合并提案会把这些来源职能的标识传给 AI 任务；生成的修订同样停在审阅中，不自动发布。
                </span>
              </div>
            ) : null}
            <div className="sfp-draft-field">
              <label className="sfp-draft-label" htmlFor="sfp-ai-why-input">
                方向说明 / 改进要求
              </label>
              <SfTextarea
                id="sfp-ai-why-input"
                className="sfp-ai-why-input"
                data-testid="ai-why-input"
                aria-label="AI 起草方向说明"
                value={aiWhy}
                rows={2}
                maxAutoHeight={92}
                disabled={aiBusy}
                placeholder="改进方向或背景说明（选填）"
                onChange={(event) => {
                  setAiWhy(event.target.value);
                  setAiError(null);
                }}
              />
            </div>
            <div className="sfp-draft-actions-row">
              <SfButton
                variant="primary"
                disabled={aiBusy || !props.onDraftAi}
                data-testid="ai-start-btn"
                onClick={() => {
                  void startAiDraft();
                }}
              >
                {aiBusy ? "正在提交起草任务…" : "开始起草"}
              </SfButton>
              <span className="sfp-muted-hint">
                提交到后台 AI 任务（队列状态来自真实任务接口）；完成后的修订停在「审阅中」，仍需你签字发布。
              </span>
            </div>
            {aiError ? (
              <p className="sfp-inline-error" role="alert" data-testid="ai-error">
                <SfAlertIcon size={15} strokeWidth={1.7} />
                <span>{aiError}</span>
              </p>
            ) : null}
            {aiTask ? (
              <article className="sfp-ai-proposal" data-testid="ai-proposal-card" data-status={aiTask.status}>
                <div className="sfp-ai-proposal-tag" data-testid="ai-proposal-disclaimer">
                  真实后台任务 · {cardStatus}
                </div>
                <div className="sfp-ai-proposal-title">
                  任务编号：{aiTask.taskId} · 提案类型：
                  {AI_PROPOSAL_OPTIONS.find((option) => option.id === aiKind)?.label ?? aiKind}
                </div>
                <p className="sfp-ai-proposal-direction">
                  方向说明：{aiWhy.trim() || "（未填写）"}
                </p>
                {failed ? (
                  <p className="sfp-inline-error" role="alert" data-testid="ai-task-failed">
                    <SfAlertIcon size={15} strokeWidth={1.7} />
                    <span>
                      {cardStatus}
                      {aiTask.parkReason ? `：${aiTask.parkReason}` : ""}
                    </span>
                  </p>
                ) : null}
                {done ? (
                  <div className="sfp-ai-proposal-diff">
                    <span className="sfp-ai-proposal-diff-title">任务已完成 · 服务端已生成审阅中的新修订</span>
                    {taskResultText(aiTask.result) ? (
                      <pre className="sfp-ai-result-pre">{taskResultText(aiTask.result)}</pre>
                    ) : (
                      <p className="sfp-muted-hint">刷新职能详情即可查看新修订内容。</p>
                    )}
                  </div>
                ) : null}
                {!done && !failed ? (
                  <p className="sfp-muted-hint">任务正在后台运行；关闭弹窗不会取消任务，可稍后重新刷新职能详情查看结果。</p>
                ) : null}
                <div className="sfp-ai-proposal-actions">
                  <SfButton
                    variant="primary"
                    disabled={!done || aiReloadBusy}
                    data-testid="ai-adopt-btn"
                    onClick={() => {
                      void reloadAfterAi();
                    }}
                  >
                    {aiReloadBusy ? "正在刷新…" : "刷新并查看审阅修订（仍需你签字发布）"}
                  </SfButton>
                  <SfButton
                    variant="secondary"
                    data-testid="ai-ignore-btn"
                    onClick={() => {
                      setAiTask(null);
                      setAiError(null);
                      props.onClose();
                    }}
                  >
                    忽略
                  </SfButton>
                </div>
              </article>
            ) : null}
          </section>
        ) : (
          <section className="sfp-draft-pane" data-testid="draft-pane-merge">
            <div className="sfp-merge-intro">
              <strong>合并其他职能到「{props.func.name}」</strong>
              <p>
                合并会调用真实合并事务：把所选职能的步骤与用例完整复制到「{props.func.name}」的新修订，并把来源职能标记为已弃用。
              </p>
              <p className="sfp-merge-status-note" data-testid="merge-status-note">
                合并结果一律停在「待审阅」修订，不会自动发布；之后仍需你可在底坞提交审阅或提交发布申请并亲自签字。
              </p>
              <p className="sfp-merge-preview-tag" data-testid="merge-deprecate-preview">
                注意：来源职能在合并成功后会立即标记为已弃用（由后端事务处理）。
              </p>
            </div>
            {candidates.length === 0 ? (
              <div className="sfp-empty sfp-empty-compact" data-testid="merge-empty">
                暂无可合并的其他职能。
              </div>
            ) : (
              <div className="sfp-merge-list" role="group" aria-label="可合并的其他职能">
                {candidates.map((candidate) => {
                  const checked = mergeSelected.includes(candidate.id);
                  const stepText = candidate.steps.length > 0 ? candidate.steps.length : candidate.stepCount ?? 0;
                  const caseText = candidate.tests.length > 0 ? candidate.tests.length : candidate.caseCount ?? 0;
                  return (
                    <label key={candidate.id} className="sfp-merge-row" data-checked={checked ? "true" : "false"}>
                      <span className="sfp-merge-row-main">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={mergeBusy}
                          data-testid={`merge-candidate-${candidate.id}`}
                          onChange={() => toggleSource(candidate.id)}
                        />
                        <strong>{candidate.name}</strong>
                        <span className="sfp-status-tag" data-status={candidate.status}>
                          {FUNCTION_STATUS_LABEL[candidate.status]}
                        </span>
                      </span>
                      <span className="sfp-merge-row-meta">
                        {stepText} 步 · {caseText} 用例
                      </span>
                    </label>
                  );
                })}
              </div>
            )}
            <div className="sfp-draft-field">
              <label className="sfp-draft-label" htmlFor="sfp-merge-why-input">
                合并原因（选填）
              </label>
              <SfInput
                id="sfp-merge-why-input"
                data-testid="merge-why-input"
                aria-label="合并原因"
                value={mergeWhy}
                disabled={mergeBusy}
                placeholder="合并原因（选填）"
                onChange={(event) => setMergeWhy(event.target.value)}
              />
            </div>
            {mergeError ? (
              <p className="sfp-inline-error" role="alert" data-testid="merge-error">
                <SfAlertIcon size={15} strokeWidth={1.7} />
                <span>{mergeError}</span>
              </p>
            ) : null}
            <div className="sfp-draft-actions-row">
              <SfButton
                variant="primary"
                disabled={mergeSelected.length === 0 || mergeBusy || !props.onMergeFunctions}
                data-testid="merge-confirm-btn"
                onClick={() => {
                  void confirmMerge();
                }}
              >
                {mergeBusy ? "正在合并…" : `确认合并到待审阅修订（${mergeSelected.length}）`}
              </SfButton>
              <SfButton
                variant="ghost"
                disabled={mergeBusy}
                data-testid="merge-cancel-btn"
                onClick={() => props.onClose()}
              >
                取消
              </SfButton>
            </div>
          </section>
        )}
      </div>
    </SfDialog>
  );
}
