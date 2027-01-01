/**
 * 合并审批台的详情增强（`src/client/pages/evolution/ProposalExtras.tsx`）。
 *
 * 把原「成长舞台」独有的两块真实能力接进以经验分诊布局为主的审批台：
 * 1. `ProposalCompare`：当提案带 `supersedesEntryId` 时，读 `GET /provenance/memory/:id`
 *    并排展示「正在用的做法 / 她新练的做法」；memory 节点只返回节选，如实标注，不伪造全文。
 * 2. `LinkedFunctionToolkit`：当 `storyCard.provenanceKind === "function"` 时，读
 *    `GET /functions/:id` 展示真实测试题与试用登记，支持 `POST /functions/:id/cases`
 *    与 `POST /functions/:id/outcome`。与记忆采纳相互独立，不触发实时模型重跑。
 *
 * 全部数据来自真实接口；失败如实报错，绝不伪造成功。
 */
import {
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import type {
  DecisionProposalDto,
  FunctionDetailDto,
  FunctionRevisionDto,
} from "../../api.ts";
import { SfInput, SfTextarea } from "../../components/ui/index.ts";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { useSwrSuperfish } from "../../hooks/useSwrSuperfish.ts";
import { formatIso } from "../../utils/format.ts";
import { EVOLUTION_SF_BRIDGE_VARS } from "./styles.ts";
import {
  addFunctionCase,
  recordFunctionOutcome,
  type ProvenanceGraph,
} from "../../home/growth/growthApi.ts";
import {
  CASE_KIND_LABELS,
  REVISION_STATUS_LABELS,
  formatCaseInput,
  pickLiveRevision,
  proposalLinkedFunctionId,
  readObserved,
} from "../../home/growth/growthModel.ts";

interface FunctionCaseView {
  readonly caseId: string;
  readonly kind?: string;
  readonly title?: string;
  readonly input?: unknown;
  readonly expectedBehavior?: string;
  readonly avoidBehavior?: string;
  readonly status?: string;
}

function activeCases(detail: FunctionDetailDto | null): readonly FunctionCaseView[] {
  if (!detail) return [];
  const list = Array.isArray(detail.cases) ? (detail.cases as unknown as readonly FunctionCaseView[]) : [];
  return list.filter((item) => item && typeof item.caseId === "string" && item.status !== "archived");
}

function oldRuleText(graph: ProvenanceGraph | null): string {
  const node = graph?.root;
  if (!node) return "";
  const text = typeof node.text === "string" ? node.text.trim() : "";
  const excerpt = typeof node.excerpt === "string" ? node.excerpt.trim() : "";
  return text || excerpt;
}

function revisionOptionLabel(
  rev: Pick<FunctionRevisionDto, "revisionId" | "revision" | "status">,
  liveRevisionId: string,
): string {
  const base = rev.revision !== undefined ? `v${rev.revision}` : (rev.revisionId || "修订");
  if (rev.revisionId && liveRevisionId && rev.revisionId === liveRevisionId) return `${base} 线上`;
  const statusLabel = REVISION_STATUS_LABELS[String(rev.status ?? "")] ?? "修订";
  return `${base} ${statusLabel}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  try {
    const rendered = formatIso(iso, "datetime");
    return rendered || iso;
  } catch {
    return iso;
  }
}

/** 新旧做法并排对照（仅当提案将要取代一条旧记忆时渲染）。 */
export function ProposalCompare({ proposal }: { proposal: DecisionProposalDto }): ReactElement | null {
  const supersedesId = (proposal.supersedesEntryId ?? "").trim();
  const oldRuleQuery = useSwrSuperfish<ProvenanceGraph>(
    supersedesId ? `/provenance/memory/${encodeURIComponent(supersedesId)}` : "",
    { enabled: !!supersedesId, staleTimeMs: 30_000, timeoutMs: 12_000 },
  );
  if (!supersedesId) return null;
  const oldText = oldRuleText(oldRuleQuery.data ?? null);
  const oldTitle = oldRuleQuery.data?.root?.title?.trim() || "正在用的旧做法";
  const oldError = oldRuleQuery.error?.message ?? null;
  return (
    <section className="ev-compare" data-testid="m6x-proposal-compare" aria-label="新旧做法对照">
      <div className="ev-compare-card" data-testid="m6x-old-rule-card">
        <span className="ev-compare-label">正在用的做法</span>
        {oldRuleQuery.isLoading && !oldRuleQuery.data ? (
          <p className="ev-muted">正在读取旧做法…</p>
        ) : oldError && !oldRuleQuery.data ? (
          <p className="ev-muted">旧做法暂时没读到（{oldError}），仍可继续审批。</p>
        ) : oldText ? (
          <>
            <strong>{oldTitle}</strong>
            <p className="ev-body" data-testid="m6x-old-rule">{oldText}</p>
            {oldRuleQuery.data?.root?.kind === "memory" && (
              <span className="ev-compare-note">旧记忆接口仅返回节选，未展示完整原文</span>
            )}
          </>
        ) : (
          <p className="ev-muted">暂未读取到旧做法正文，请以「查看来源」核对。</p>
        )}
      </div>
      <div className="ev-compare-card" data-testid="m6x-new-rule-card">
        <span className="ev-compare-label">她新练的做法</span>
        <strong>{proposal.storyCard.proposedTitle}</strong>
        <p className="ev-body" data-testid="m6x-new-rule">{proposal.storyCard.proposedBody}</p>
      </div>
    </section>
  );
}

/** 关联职能的真实测试题 / 存题 / 登记试用（折叠在详情底部，不挤占审批区）。 */
export function LinkedFunctionToolkit(props: {
  readonly functionId: string;
  readonly isActive: boolean;
}): ReactNode {
  const functionId = props.functionId.trim();
  const functionQuery = useSwrSuperfish<FunctionDetailDto>(
    functionId ? `/functions/${encodeURIComponent(functionId)}` : "",
    { enabled: props.isActive && !!functionId, staleTimeMs: 15_000, timeoutMs: 12_000 },
  );
  const detail = functionQuery.data;
  const cases = useMemo(() => activeCases(detail), [detail]);
  const revisions = useMemo(() => detail?.revisions ?? [], [detail]);
  const liveRev = useMemo(
    () => (detail ? pickLiveRevision(revisions, detail.currentRevisionId) : null),
    [detail, revisions],
  );
  const liveVersionLabel = liveRev?.revision !== undefined ? `v${liveRev.revision}` : "线上版本";
  const liveRevisionId = liveRev?.revisionId ?? detail?.currentRevisionId ?? "";
  const outcomeRevisions = useMemo<readonly FunctionRevisionDto[]>(() => {
    if (!detail) return [];
    const trialable = new Set(["draft", "proposed", "admitted", "published"]);
    const list = revisions.filter(
      (rev) => typeof rev.revisionId === "string" && rev.revisionId.length > 0 && trialable.has(String(rev.status)),
    );
    if (list.length > 0) return list;
    if (detail.currentRevisionId) {
      return [{
        revisionId: detail.currentRevisionId,
        functionId: detail.functionId,
        revision: detail.revision,
        status: detail.status,
      } as FunctionRevisionDto];
    }
    return [];
  }, [detail, revisions]);
  const validOutcomeRevisionIds = useMemo(
    () => outcomeRevisions.map((rev) => rev.revisionId),
    [outcomeRevisions],
  );

  const [caseId, setCaseId] = useState<string | null>(null);
  const [askOpen, setAskOpen] = useState(false);
  const [askKind, setAskKind] = useState<"golden" | "negative">("golden");
  const [askTitle, setAskTitle] = useState("");
  const [askExpected, setAskExpected] = useState("");
  const [askAvoid, setAskAvoid] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askError, setAskError] = useState<string | null>(null);
  const [askNotice, setAskNotice] = useState<string | null>(null);
  const [outcomeOpen, setOutcomeOpen] = useState(false);
  const [outcomeRevisionId, setOutcomeRevisionId] = useState("");
  const [outcomeSuccess, setOutcomeSuccess] = useState<boolean | null>(null);
  const [outcomeNote, setOutcomeNote] = useState("");
  const [outcomeBusy, setOutcomeBusy] = useState(false);
  const [outcomeError, setOutcomeError] = useState<string | null>(null);
  const [outcomeNotice, setOutcomeNotice] = useState<string | null>(null);

  useEffect(() => {
    setCaseId((prev) => (prev && cases.some((item) => item.caseId === prev) ? prev : cases[0]?.caseId ?? null));
  }, [cases]);

  useEffect(() => {
    setAskOpen(false);
    setOutcomeOpen(false);
    setOutcomeRevisionId((prev) => (
      prev && validOutcomeRevisionIds.includes(prev)
        ? prev
        : validOutcomeRevisionIds[0] ?? ""
    ));
    setOutcomeSuccess(null);
    setOutcomeNote("");
    setOutcomeError(null);
  }, [functionId, validOutcomeRevisionIds]);

  const selectedCase = useMemo(
    () => (caseId ? cases.find((item) => item.caseId === caseId) ?? null : null),
    [caseId, cases],
  );

  const submitAsk = async (): Promise<void> => {
    if (!functionId || askBusy) return;
    if (!askTitle.trim() || !askExpected.trim()) {
      setAskError("请填写题目标题和期望表现，再保存到测试题集。");
      return;
    }
    setAskBusy(true);
    setAskError(null);
    setAskNotice(null);
    const res = await addFunctionCase(functionId, {
      kind: askKind,
      title: askTitle,
      expectedBehavior: askExpected,
      avoidBehavior: askAvoid,
    });
    setAskBusy(false);
    if (!res.ok) {
      setAskError(res.message || "保存测试题失败，请稍后重试");
      return;
    }
    const newCaseId = typeof res.data?.caseId === "string" ? res.data.caseId : "";
    setAskTitle("");
    setAskExpected("");
    setAskAvoid("");
    if (newCaseId) setCaseId(newCaseId);
    await functionQuery.refresh();
    setAskOpen(false);
    setAskNotice("已保存到该职能的测试题集");
  };

  const submitOutcome = async (): Promise<void> => {
    if (!functionId || outcomeBusy) return;
    if (outcomeSuccess === null) {
      setOutcomeError("请选择这次表现是否符合预期。");
      return;
    }
    if (!outcomeRevisionId || !validOutcomeRevisionIds.includes(outcomeRevisionId)) {
      setOutcomeError("请先选择一个当前职能的修订版本，再登记试用结果。");
      return;
    }
    setOutcomeBusy(true);
    setOutcomeError(null);
    setOutcomeNotice(null);
    const res = await recordFunctionOutcome(functionId, {
      revisionId: outcomeRevisionId,
      success: outcomeSuccess,
      note: outcomeNote,
    });
    setOutcomeBusy(false);
    if (!res.ok) {
      setOutcomeError(res.message || "登记试用结果失败，请稍后重试");
      return;
    }
    setOutcomeSuccess(null);
    setOutcomeNote("");
    await functionQuery.refresh();
    setOutcomeOpen(false);
    setOutcomeNotice("已登记这次试用结果");
  };

  if (!functionId) {
    return (
      <p className="ev-muted ev-toolkit-empty" data-testid="m6x-toolkit-unlinked">
        未关联职能，暂无测试题
      </p>
    );
  }

  const pending = !!functionId && !detail && !functionQuery.error;
  const errorMessage = functionQuery.error?.message || "读取职能详情失败";

  return (
    <>
    <details className="ev-expand ev-toolkit" data-testid="m6x-toolkit" open>
      <summary>
        <strong>关联职能的测试题与试用登记</strong>
        <span>已保存记录</span>
      </summary>
      {pending ? (
        <p className="ev-muted" data-testid="m6x-toolkit-loading">
          正在读取关联职能「{functionId}」的测试题…
        </p>
      ) : functionQuery.error && !detail ? (
        <div className="ev-warning" role="alert" data-testid="m6x-toolkit-error">
          <span>读取关联职能信息失败：{errorMessage}</span>
          <button type="button" className="sf-btn sf-btn-sm" onClick={() => void functionQuery.refresh()}>
            重试
          </button>
        </div>
      ) : detail ? (
        <div className="ev-toolkit-body">
          <p className="ev-muted" data-testid="m6x-toolkit-function">
            所属职能：<strong>{detail.name}</strong>（{functionId}）· 当前线上 {liveVersionLabel}
          </p>
          {cases.length > 0 ? (
            <div className="ev-toolkit-cases" role="group" aria-label="测试题">
              {cases.map((item) => (
                <button
                  key={item.caseId}
                  type="button"
                  className="sf-chip"
                  data-active={caseId === item.caseId}
                  aria-pressed={caseId === item.caseId}
                  data-testid={`m6x-toolkit-case-${item.caseId}`}
                  onClick={() => setCaseId(item.caseId)}
                >
                  {CASE_KIND_LABELS[item.kind ?? ""] ?? "测试题"} · {item.title || "未命名测试题"}
                </button>
              ))}
            </div>
          ) : (
            <p className="ev-muted">暂无测试题</p>
          )}

          {selectedCase ? (
            <div className="ev-toolkit-case" data-testid="m6x-toolkit-case-detail">
              <div className="ev-row">
                <strong>{selectedCase.title || "未命名测试题"}</strong>
                <span className="ev-muted">题号 {selectedCase.caseId}</span>
              </div>
              {formatCaseInput(selectedCase.input) ? (
                <p><span className="ev-muted">题目输入：</span>{formatCaseInput(selectedCase.input)}</p>
              ) : null}
              <p><span className="ev-muted">期望表现：</span>{selectedCase.expectedBehavior || "未填写"}</p>
              <p><span className="ev-muted">要避免：</span>{selectedCase.avoidBehavior || "未填写"}</p>
              <div className="ev-toolkit-observed">
                {outcomeRevisions.length === 0 ? (
                  <p className="ev-muted">该职能暂无可用修订记录。</p>
                ) : outcomeRevisions.map((rev) => {
                  const observed = readObserved(rev);
                  return (
                    <p key={rev.revisionId}>
                      {revisionOptionLabel(rev, liveRevisionId)}：{observed
                        ? `已登记 ${observed.samples} 次（成功 ${observed.successCount}，失败 ${observed.failureCount}）`
                        : "暂无试用记录"}
                    </p>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div className="ev-row">
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              data-testid="m6x-toolkit-ask-toggle"
              aria-expanded={askOpen}
              aria-haspopup="dialog"
              onClick={() => {
                setAskOpen(true);
                setAskError(null);
                setAskNotice(null);
              }}
            >
              自己出一题
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              data-testid="m6x-toolkit-outcome-toggle"
              aria-expanded={outcomeOpen}
              aria-haspopup="dialog"
              onClick={() => {
                setOutcomeOpen(true);
                setOutcomeError(null);
                setOutcomeNotice(null);
              }}
            >
              登记一次试用结果
            </button>
          </div>

          {askNotice ? <p className="ev-muted ev-toolkit-notice" role="status" data-testid="m6x-toolkit-ask-notice">{askNotice}</p> : null}
          {outcomeNotice ? <p className="ev-muted ev-toolkit-notice" role="status" data-testid="m6x-toolkit-outcome-notice">{outcomeNotice}</p> : null}

          {outcomeRevisions.some((rev) => readObserved(rev)?.lastOutcomes.some((outcome) => !outcome.success)) ? (
            <details className="ev-expand">
              <summary>查看未通过的登记记录</summary>
              <ul className="ev-toolkit-failures">
                {outcomeRevisions
                  .flatMap((rev) => (readObserved(rev)?.lastOutcomes ?? [])
                    .filter((outcome) => !outcome.success)
                    .map((outcome) => ({ label: revisionOptionLabel(rev, liveRevisionId), ...outcome })))
                  .map((outcome, index) => (
                    <li key={index}>
                      {outcome.label} · {formatDateTime(outcome.at) || "时间未记录"}：{outcome.note || "未填写原因"}
                    </li>
                  ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}
    </details>

    <SfDialog
      layoutKind="editor"
      open={askOpen}
      title="自己出一题"
      width={560}
      panelClassName="sf-evolution"
      onClose={() => { if (!askBusy) setAskOpen(false); }}
      footer={
        <div className="ev-row" style={{ width: "100%", justifyContent: "flex-end" }}>
          <button type="button" className="sf-btn" disabled={askBusy} onClick={() => setAskOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            data-testid="m6x-toolkit-ask-save"
            disabled={askBusy || !askTitle.trim() || !askExpected.trim()}
            onClick={() => void submitAsk()}
          >
            {askBusy ? "保存中…" : "保存到测试题集"}
          </button>
        </div>
      }
    >
      <div className="sf-evolution">
        <div className="ev-toolkit-dialog" data-testid="m6x-toolkit-ask-form" style={EVOLUTION_SF_BRIDGE_VARS}>
              <div className="ev-row" role="group" aria-label="题目类型">
                <button
                  type="button"
                  className="sf-chip"
                  aria-pressed={askKind === "golden"}
                  data-active={askKind === "golden"}
                  disabled={askBusy}
                  onClick={() => setAskKind("golden")}
                >
                  正例 · 希望她这样做
                </button>
                <button
                  type="button"
                  className="sf-chip"
                  aria-pressed={askKind === "negative"}
                  data-active={askKind === "negative"}
                  disabled={askBusy}
                  onClick={() => setAskKind("negative")}
                >
                  反例 · 要避免这样做
                </button>
              </div>
              <label className="ev-stack">
                <span>题目标题</span>
                <SfInput
                  value={askTitle}
                  onChange={(event) => setAskTitle(event.target.value)}
                  placeholder="一句话概括这道题"
                  disabled={askBusy}
                  data-testid="m6x-toolkit-ask-title"
                />
              </label>
              <label className="ev-stack">
                <span>期望表现</span>
                <SfTextarea
                  rows={2}
                  maxAutoHeight={120}
                  value={askExpected}
                  onChange={(event) => setAskExpected(event.target.value)}
                  placeholder="遇到这种情况，希望她先做什么、给出什么结果"
                  disabled={askBusy}
                  data-testid="m6x-toolkit-ask-expected"
                />
              </label>
              <label className="ev-stack">
                <span>要避免的表现（选填）</span>
                <SfTextarea
                  rows={2}
                  maxAutoHeight={120}
                  value={askAvoid}
                  onChange={(event) => setAskAvoid(event.target.value)}
                  placeholder="哪些做法是不希望出现的"
                  disabled={askBusy}
                  data-testid="m6x-toolkit-ask-avoid"
                />
              </label>
              {askError ? <p className="ev-warning" role="alert" data-testid="m6x-toolkit-ask-error">{askError}</p> : null}
        </div>
      </div>
    </SfDialog>

    <SfDialog
      layoutKind="editor"
      open={outcomeOpen}
      title="登记一次试用结果"
      width={560}
      panelClassName="sf-evolution"
      onClose={() => { if (!outcomeBusy) setOutcomeOpen(false); }}
      footer={
        <div className="ev-row" style={{ width: "100%", justifyContent: "flex-end" }}>
          <button type="button" className="sf-btn" disabled={outcomeBusy} onClick={() => setOutcomeOpen(false)}>
            取消
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            data-testid="m6x-toolkit-outcome-save"
            disabled={outcomeBusy || outcomeSuccess === null || !outcomeRevisionId || !validOutcomeRevisionIds.includes(outcomeRevisionId)}
            onClick={() => void submitOutcome()}
          >
            {outcomeBusy ? "登记中…" : "登记试用结果"}
          </button>
        </div>
      }
    >
      <div className="sf-evolution">
        <div className="ev-toolkit-dialog" data-testid="m6x-toolkit-outcome-form" style={EVOLUTION_SF_BRIDGE_VARS}>
              <div className="ev-row" role="group" aria-label="被试用的版本">
                {outcomeRevisions.length === 0 ? (
                  <p className="ev-muted">暂无可登记的版本</p>
                ) : outcomeRevisions.map((rev) => (
                  <button
                    key={rev.revisionId}
                    type="button"
                    className="sf-chip"
                    data-active={outcomeRevisionId === rev.revisionId}
                    aria-pressed={outcomeRevisionId === rev.revisionId}
                    disabled={outcomeBusy}
                    data-testid={`m6x-toolkit-outcome-rev-${rev.revisionId}`}
                    onClick={() => setOutcomeRevisionId(rev.revisionId)}
                  >
                    {revisionOptionLabel(rev, liveRevisionId)}
                  </button>
                ))}
              </div>
              <div className="ev-row" role="group" aria-label="试用结果">
                <button
                  type="button"
                  className="sf-chip"
                  aria-pressed={outcomeSuccess === true}
                  data-active={outcomeSuccess === true}
                  disabled={outcomeBusy}
                  data-testid="m6x-toolkit-outcome-ok"
                  onClick={() => setOutcomeSuccess(true)}
                >
                  表现符合预期
                </button>
                <button
                  type="button"
                  className="sf-chip"
                  aria-pressed={outcomeSuccess === false}
                  data-active={outcomeSuccess === false}
                  disabled={outcomeBusy}
                  data-testid="m6x-toolkit-outcome-fail"
                  onClick={() => setOutcomeSuccess(false)}
                >
                  表现不符合预期
                </button>
              </div>
              <SfInput
                value={outcomeNote}
                onChange={(event) => setOutcomeNote(event.target.value)}
                placeholder="一句实际情况说明（选填）"
                disabled={outcomeBusy}
                data-testid="m6x-toolkit-outcome-note"
              />
              {outcomeError ? <p className="ev-warning" role="alert" data-testid="m6x-toolkit-outcome-error">{outcomeError}</p> : null}
        </div>
      </div>
    </SfDialog>
    </>
  );
}

export function linkedFunctionIdOf(proposal: DecisionProposalDto): string {
  return proposalLinkedFunctionId(proposal);
}
