import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  CompanionSelfContent,
  CompanionSelfRevision,
  CompanionSelfRevisionStatus,
} from "../../domain/companion-self.ts";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { localTime } from "./client.ts";
import {
  actCompanionSelfCapability,
  createCompanionSelfDraft,
  fetchCompanionSelf,
  fetchCompanionSelfSuggestions,
  issueCompanionSelfCapability,
  reviewCompanionSelfSuggestion,
  companionSelfSuggestionErrorMessage,
  type CompanionSelfCapabilityActionDto,
  type CompanionSelfSnapshotDto,
  type CompanionSelfSuggestionViewDto,
} from "./self-client.ts";
import { selfStyles } from "./self-styles.ts";

const FIELDS: ReadonlyArray<{
  readonly key: keyof CompanionSelfContent;
  readonly label: string;
  readonly hint: string;
  readonly fallbackMax: number;
}> = [
  { key: "expression", label: "她如何表达", hint: "语气、简洁度、说话方式等", fallbackMax: 1000 },
  { key: "personality", label: "性格倾向", hint: "稳定的偏好与待人风格，不是事实记忆", fallbackMax: 1000 },
  { key: "workPrinciples", label: "做事原则", hint: "面对问题、证据、失败与协作时的取向", fallbackMax: 2000 },
  { key: "relationshipBoundaries", label: "关系边界", hint: "如何尊重主人的决定、隐私、自主权与节奏", fallbackMax: 1000 },
];

type ConfirmKind = "activate-draft" | "approve-proposal" | "reject-proposal" | "rollback";

interface PendingConfirm {
  readonly kind: ConfirmKind;
  readonly id: string;
  readonly title: string;
}

const STATUS_LABEL: Readonly<Record<CompanionSelfRevisionStatus, string>> = {
  draft: "草稿 · 未生效",
  proposed: "她的提案 · 待审阅",
  active: "生效中",
  retired: "已退役",
  rejected: "已驳回",
  withdrawn: "已撤回",
};

function sourceLabel(revision: CompanionSelfRevision): string {
  if (revision.rollbackOfRevisionId) return "主人回滚";
  return revision.authorKind === "owner" ? "主人编辑" : "她的提案";
}

function confirmButtonLabel(kind: ConfirmKind): string {
  switch (kind) {
    case "activate-draft": return "确认启用";
    case "approve-proposal": return "确认批准";
    case "reject-proposal": return "确认驳回";
    case "rollback": return "确认回滚";
  }
}

function successNotice(kind: ConfirmKind, revision: CompanionSelfRevision): string {
  switch (kind) {
    case "activate-draft": return `已启用第 ${revision.revision} 版自我修订。`;
    case "approve-proposal": return `已批准并启用第 ${revision.revision} 版。`;
    case "reject-proposal": return `已驳回第 ${revision.revision} 版提案，当前生效版本未改变。`;
    case "rollback": return `已回滚：新的生效版本为第 ${revision.revision} 版，内容来自被恢复的历史版本。`;
  }
}

function ContentFields({ content }: { readonly content: CompanionSelfContent }): ReactNode {
  return <dl className="sf-self-content">
    {FIELDS.map((field) => <div key={field.key}>
      <dt>{field.label}</dt>
      <dd>{content[field.key]}</dd>
    </div>)}
  </dl>;
}

/** Keep only well-formed suggestion rows from a list response; anything malformed is ignored. */
function validSuggestionItems(data: unknown): CompanionSelfSuggestionViewDto[] {
  if (!Array.isArray(data)) return [];
  const out: CompanionSelfSuggestionViewDto[] = [];
  for (const raw of data) {
    if (typeof raw !== "object" || raw === null) continue;
    const row = raw as Record<string, unknown>;
    const content = row.content;
    if (typeof row.id !== "string" || typeof row.reason !== "string") continue;
    if (typeof content !== "object" || content === null) continue;
    const c = content as Record<string, unknown>;
    if (typeof c.expression !== "string" || typeof c.personality !== "string"
      || typeof c.workPrinciples !== "string" || typeof c.relationshipBoundaries !== "string") continue;
    out.push({
      id: row.id,
      content: {
        expression: c.expression,
        personality: c.personality,
        workPrinciples: c.workPrinciples,
        relationshipBoundaries: c.relationshipBoundaries,
      },
      reason: row.reason,
      proposedAt: typeof row.proposedAt === "string" ? row.proposedAt : "",
      sourceThreadId: typeof row.sourceThreadId === "string" ? row.sourceThreadId : "",
      sourceSummaryId: typeof row.sourceSummaryId === "string" ? row.sourceSummaryId : "",
      sourceSummaryVersion: typeof row.sourceSummaryVersion === "number" ? row.sourceSummaryVersion : 0,
      sourceCoveredStartSeq: typeof row.sourceCoveredStartSeq === "number" ? row.sourceCoveredStartSeq : 0,
      sourceCoveredEndSeq: typeof row.sourceCoveredEndSeq === "number" ? row.sourceCoveredEndSeq : 0,
      sourceMessageIds: Array.isArray(row.sourceMessageIds)
        ? row.sourceMessageIds.filter((id): id is string => typeof id === "string")
        : [],
    });
  }
  return out;
}

/**
 * Minimum owner UI for CompanionSelfService. A click that changes the active self first mints a
 * one-use capability from the authenticated home route, immediately consumes it for the exact
 * returned binding, and then reloads the snapshot. The plaintext token exists only in local
 * variables inside runConfirm; it is never rendered, stored in state/localStorage, or logged.
 */
export function CompanionSelf({ onClose, embedded, section }: {
  readonly onClose: () => void;
  readonly embedded?: boolean;
  /** 内嵌入口定位：自我修订 / 品味与偏好（同一份自我档案，用真实站位说明避免误导）。 */
  readonly section?: "revision" | "taste";
}): ReactNode {
  const mounted = useRef(true);
  const [snap, setSnap] = useState<CompanionSelfSnapshotDto | null>(null);
  const [form, setForm] = useState<CompanionSelfContent>({
    expression: "", personality: "", workPrinciples: "", relationshipBoundaries: "",
  });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState("");
  const { error, setError, notice, setNotice } = useFeedback();
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [suggestions, setSuggestions] = useState<readonly CompanionSelfSuggestionViewDto[]>([]);
  const [suggestionCount, setSuggestionCount] = useState(0);
  const [suggestionLoading, setSuggestionLoading] = useState(true);
  const [suggestionUnavailable, setSuggestionUnavailable] = useState(false);
  const [suggestionBusyId, setSuggestionBusyId] = useState<string | null>(null);
  const { error: suggestionError, setError: setSuggestionError, notice: suggestionNotice, setNotice: setSuggestionNotice } = useFeedback();
  const [suggestionConfirm, setSuggestionConfirm] = useState<CompanionSelfSuggestionViewDto | null>(null);
  const suggestionLoadAbort = useRef<AbortController | null>(null);
  const suggestionReviewAbort = useRef<AbortController | null>(null);

  const load = useCallback(async (resetForm = false): Promise<void> => {
    setLoading(true);
    const result = await fetchCompanionSelf();
    if (!mounted.current) return;
    setLoading(false);
    if (!result.ok) {
      setError({ code: result.code || "SELF_LOAD_FAILED", message: result.message });
      return;
    }
    setError(null);
    setSnap(result.data);
    if (resetForm) setForm({ ...result.data.effective.content });
  }, [setError]);

  const loadSuggestions = useCallback(async (): Promise<void> => {
    suggestionLoadAbort.current?.abort();
    const controller = new AbortController();
    suggestionLoadAbort.current = controller;
    setSuggestionLoading(true);
    let result: Awaited<ReturnType<typeof fetchCompanionSelfSuggestions>> | null = null;
    try {
      result = await fetchCompanionSelfSuggestions({}, controller.signal);
    } catch {
      result = null;
    }
    if (!mounted.current || suggestionLoadAbort.current !== controller) return;
    suggestionLoadAbort.current = null;
    setSuggestionLoading(false);
    if (!result || !result.ok) {
      if (!result || result.code !== "ABORTED") setSuggestionUnavailable(true);
      return;
    }
    const list = validSuggestionItems(result.data?.items);
    setSuggestions(list);
    setSuggestionCount(typeof result.data?.pendingCount === "number" ? result.data.pendingCount : list.length);
    setSuggestionUnavailable(false);
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load(true);
    void loadSuggestions();
    return () => {
      mounted.current = false;
      suggestionLoadAbort.current?.abort();
      suggestionReviewAbort.current?.abort();
    };
  }, [load, loadSuggestions]);

  const retryLoad = (): void => {
    setError(null);
    void load(true);
  };

  const saveDraft = async (): Promise<void> => {
    if (!snap || busy || loading) return;
    if (FIELDS.some((field) => form[field.key].trim().length === 0)) {
      setInvalid("四个字段都需要填写。");
      return;
    }
    setBusy(true);
    setInvalid("");
    setError(null);
    setNotice(null);
    try {
      const result = await createCompanionSelfDraft({
        content: form,
        expectedHeadRevision: snap.headRevision,
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "SELF_DRAFT_SAVE_FAILED", message: result.message });
        return;
      }
      setNotice(`已保存为第 ${result.data.revision} 版草稿（尚未生效）。请在下方核对并确认启用。`);
      setConfirm({
        kind: "activate-draft",
        id: result.data.id,
        title: `启用第 ${result.data.revision} 版草稿`,
      });
      await load(false);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const runConfirm = async (): Promise<void> => {
    if (!snap || !confirm || busy || loading) return;
    const pending = confirm;
    let action: CompanionSelfCapabilityActionDto = "self_revision.activate";
    let target: CompanionSelfRevision | undefined;
    let targetRevision = 0;
    switch (pending.kind) {
      case "activate-draft":
        target = snap.pendingDrafts.find((row) => row.id === pending.id);
        action = "self_revision.activate";
        targetRevision = target?.version ?? 0;
        break;
      case "approve-proposal":
        target = snap.pendingProposals.find((row) => row.id === pending.id);
        action = "self_revision.propose_approve";
        targetRevision = target?.version ?? 0;
        break;
      case "reject-proposal":
        target = snap.pendingProposals.find((row) => row.id === pending.id);
        action = "self_revision.reject";
        targetRevision = target?.version ?? 0;
        break;
      case "rollback":
        target = snap.revisions.find((row) => row.id === pending.id && row.status === "retired");
        action = "self_revision.rollback";
        targetRevision = snap.headRevision;
        break;
    }
    if (!target) {
      setConfirm(null);
      setError({ code: "SELF_REVISION_STALE", message: "版本或状态已变化，请刷新后重新确认。" });
      await load(false);
      return;
    }
    setBusy(true);
    setInvalid("");
    setError(null);
    setNotice(null);
    try {
      const issued = await issueCompanionSelfCapability({
        action,
        targetId: target.id,
        targetRevision,
      });
      if (!mounted.current) return;
      if (!issued.ok) {
        setConfirm(null);
        setError({ code: issued.code || "SELF_CAPABILITY_ISSUE_FAILED", message: issued.message });
        await load(false);
        return;
      }
      const acted = await actCompanionSelfCapability({
        capabilityToken: issued.data.token,
        action: issued.data.action,
        targetId: issued.data.target.id,
        targetRevision: issued.data.target.revision,
      });
      if (!mounted.current) return;
      if (!acted.ok) {
        setConfirm(null);
        setError({ code: acted.code || "SELF_REVISION_ACT_FAILED", message: acted.message });
        await load(false);
        return;
      }
      setConfirm(null);
      setNotice(successNotice(pending.kind, acted.data.revision));
      await load(pending.kind !== "reject-proposal");
    } catch {
      if (mounted.current) {
        setConfirm(null);
        setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const reviewSuggestion = async (
    item: CompanionSelfSuggestionViewDto,
    decision: "accept" | "dismiss",
  ): Promise<void> => {
    if (!snap || suggestionBusyId !== null) return;
    setSuggestionBusyId(item.id);
    setSuggestionError(null);
    setSuggestionNotice(null);
    const controller = new AbortController();
    suggestionReviewAbort.current = controller;
    try {
      const result = await reviewCompanionSelfSuggestion(item.id, decision, controller.signal);
      if (!mounted.current) return;
      if (!result.ok) {
        if (result.code !== "ABORTED") {
          setSuggestionError({
            code: result.code || "SELF_SUGGESTION_REVIEW_FAILED",
            message: companionSelfSuggestionErrorMessage(result.code),
          });
        }
        return;
      }
      setSuggestionConfirm(null);
      if (decision === "accept" && result.data.decision === "accepted") {
        setSuggestionNotice(`已采纳为第 ${result.data.revision.revision} 版草稿（尚未生效）。请核对后在下方「草稿」里点“启用草稿…”另行确认。`);
        await Promise.all([load(false), loadSuggestions()]);
      } else if (decision === "dismiss") {
        setSuggestions((previous) => previous.filter((row) => row.id !== item.id));
        setSuggestionCount((previous) => Math.max(0, previous - 1));
        setSuggestionNotice("已忽略，不再提示。");
      }
    } catch {
      if (mounted.current) {
        setSuggestionError({ code: "NETWORK_ERROR", message: companionSelfSuggestionErrorMessage("") });
      }
    } finally {
      suggestionReviewAbort.current = null;
      if (mounted.current) setSuggestionBusyId(null);
    }
  };

  const active = snap?.activeRevision ?? null;
  const disabled = busy || loading;

  const body = (<>
    <style>{selfStyles}</style>
    <div className="sf-self" aria-busy={busy || loading}>
      {invalid && <div className="sf-self-error" role="alert">{invalid}</div>}
      {error && (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      )}
      {notice && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={() => setNotice(null)} />}
      {!snap && loading && <div className="sf-self-loading"><SfLoading label="正在读取她的自我档案…" variant="block" /></div>}
      {!snap && !loading && <div className="sf-self-actions">
        <button type="button" className="sf-btn sf-btn-sm" onClick={retryLoad}>重试</button>
        <span className="sf-self-muted">未启用 Companion V2，或当前无法打开自我档案。</span>
      </div>}
      {snap && <>
        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>当前生效</h3>
            <span className="sf-self-pill" data-status={active ? "active" : "draft"}>
              {active ? "主人已启用" : "安全默认人格"}
            </span>
          </div>
          <div className="sf-self-summary">
            <span>{active ? `第 ${active.revision} 版 · 行版本 v${active.version}` : "尚无生效的自我修订"}</span>
            <span>来源：{active ? sourceLabel(active) : "safe_fallback（未持久化的中性默认）"}</span>
            <span>宪制：{snap.constitution.version}</span>
            <span>主人绑定：{snap.identity.ownerId}</span>
            <span>总修订：{snap.headRevision}</span>
          </div>
          <ContentFields content={active ?? snap.effective.content} />
          {!active && <p className="sf-self-muted">目前没有主人启用过的自我修订，对话只使用中性的安全默认内容，不冒充旧人格或历史版本。</p>}
        </section>

        <section className="sf-self-section" data-testid="companion-self-suggestions" aria-label="她根据经历提出的自我修订候选">
          <div className="sf-self-section-head">
            <h3>她根据经历提出的自我修订候选（{suggestionCount}）</h3>
            <span className="sf-self-muted">待你确认</span>
          </div>
          <p className="sf-self-muted">从对话摘要提出的待确认提议，不是生效修订；采纳只会生成草稿，仍要你另行确认启用。</p>
          {suggestionLoading && <div className="sf-self-loading" role="status"><SfLoading label="正在读取自我修订候选…" variant="inline" /></div>}
          {!suggestionLoading && suggestionUnavailable && <div className="sf-self-error" role="alert">
            <span>自我修订候选暂时不可用。</span>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => void loadSuggestions()}>重试读取自我修订候选</button>
          </div>}
          {!suggestionLoading && !suggestionUnavailable && suggestions.length === 0
            && <div className="sf-self-empty">暂无自我修订候选。打开一条对话的摘要面板，点「就此摘要征求自我修订候选」。</div>}
          {suggestions.length > 0 && <ul className="sf-self-suggestion-list" style={{ listStyle: "none", padding: 0, margin: 0 }}>
            {suggestions.map((item) => <li key={item.id} data-suggestion-id={item.id} className="sf-self-item">
              <div className="sf-self-item-head">
                <strong>自我修订候选</strong>
                <span>来自摘要 v{item.sourceSummaryVersion} · 覆盖 seq {item.sourceCoveredStartSeq}–{item.sourceCoveredEndSeq} · {localTime(item.proposedAt)}</span>
              </div>
              <ContentFields content={item.content} />
              <p className="sf-self-muted">她的理由 · 模型生成，不是事实：{item.reason}</p>
              <div className="sf-self-actions">
                <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={suggestionBusyId !== null}
                  aria-busy={suggestionBusyId === item.id || undefined}
                  onClick={() => setSuggestionConfirm(item)}>采纳为草稿…</button>
                <button type="button" className="sf-btn sf-btn-sm" disabled={suggestionBusyId !== null}
                  onClick={() => void reviewSuggestion(item, "dismiss")}>忽略</button>
              </div>
              {suggestionConfirm?.id === item.id && <div className="sf-self-confirm" role="alertdialog" aria-label="确认采纳自我修订候选">
                <span><strong>确认采纳为第 {snap.headRevision + 1} 版草稿（不会生效）</strong>：采纳只会生成一条待启用的主人草稿，不会改变当前生效版本；之后仍需你在下方「草稿」里另行确认启用。</span>
                <div className="sf-self-actions">
                  <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={suggestionBusyId !== null}
                    onClick={() => void reviewSuggestion(item, "accept")}>确认采纳为草稿</button>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={suggestionBusyId !== null}
                    onClick={() => setSuggestionConfirm(null)}>取消</button>
                </div>
              </div>}
            </li>)}
          </ul>}
          {suggestionError && (
            <Feedback
              key={suggestionError.code + suggestionError.message}
              tone="danger"
              code={suggestionError.code}
              message={suggestionError.message}
              onDismiss={() => setSuggestionError(null)}
            />
          )}
          {suggestionNotice && (
            <Feedback
              key={suggestionNotice.id}
              tone="ok"
              message={suggestionNotice.message}
              onDismiss={() => setSuggestionNotice(null)}
            />
          )}
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>宪制（只读，不可修改）</h3>
            <span className="sf-self-muted">{snap.constitution.clauses.length} 条 · {snap.constitution.version}</span>
          </div>
          <ol className="sf-self-constitution">
            {snap.constitution.clauses.map((clause) => <li key={clause.id}>
              <strong>{clause.title}</strong>
              <p>{clause.text}</p>
            </li>)}
          </ol>
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>主人编辑</h3>
            <span className="sf-self-muted">仅四字段 · 不包含宪制、权限、工具授权、记忆或模型路由</span>
          </div>
          <div className="sf-self-form">
            {FIELDS.map((field) => {
              const limit = snap.fieldLimits[field.key] ?? field.fallbackMax;
              const value = form[field.key];
              return <label key={field.key} className="sf-self-field">
                <span className="sf-self-field-label">
                  <span>{field.label}</span>
                  <small>{value.length}/{limit}</small>
                </span>
                <textarea
                  className="sf-self-textarea"
                  aria-label={field.label}
                  value={value}
                  maxLength={limit}
                  disabled={disabled}
                  onChange={(event) => {
                    const next = event.target.value;
                    setForm((previous) => ({ ...previous, [field.key]: next }));
                  }}
                />
                <span className="sf-self-muted">{field.hint}</span>
              </label>;
            })}
          </div>
          <div className="sf-self-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={disabled} onClick={() => void saveDraft()}>
              保存为草稿
            </button>
            <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={disabled}
                onClick={() => { setForm({ ...snap.effective.content }); setInvalid(""); setNotice(null); setError(null); }}>
              恢复为当前生效内容
            </button>
            <span className="sf-self-muted">保存草稿不会生效；启用前还会请你确认一次。草稿不会改动宪制或任何权限。</span>
          </div>
        </section>

        {confirm && <div className="sf-self-confirm" role="alertdialog" aria-label="确认操作">
          <span>
            <strong>{confirm.title}</strong>：确认后将执行一次。系统会为这次点击签发短时、一次性的主人确认，绑定当前版本；若版本或生效状态已变化，会拒绝执行且不会改动生效内容。
          </span>
          <div className="sf-self-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy} onClick={() => void runConfirm()}>
              {confirmButtonLabel(confirm.kind)}
            </button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
          </div>
        </div>}

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>草稿</h3>
            <span className="sf-self-muted">待主人确认启用</span>
          </div>
          {snap.pendingDrafts.length === 0
            ? <div className="sf-self-empty">暂无草稿。先在上方编辑并保存，草稿会出现在这里。</div>
            : snap.pendingDrafts.map((revision) => <div className="sf-self-item" key={revision.id}>
              <div className="sf-self-item-head">
                <strong>第 {revision.revision} 版草稿</strong>
                <span className="sf-self-pill" data-status="draft">{STATUS_LABEL[revision.status]}</span>
                <span>{sourceLabel(revision)} · {localTime(revision.createdAt)}</span>
                <div className="sf-self-actions">
                  <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={busy}
                    onClick={() => setConfirm({
                      kind: "activate-draft",
                      id: revision.id,
                      title: `启用第 ${revision.revision} 版草稿`,
                    })}>
                    启用草稿…
                  </button>
                </div>
              </div>
              <ContentFields content={revision} />
              {revision.decisionNote && <span className="sf-self-muted">备注：{revision.decisionNote}</span>}
            </div>)}
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>她主动提交的提案</h3>
            <span className="sf-self-muted">只有主人能批准或驳回</span>
          </div>
          {snap.pendingProposals.length === 0
            ? <div className="sf-self-empty">暂无待审阅提案。她主动提议的链路接入后会显示在这里。</div>
            : snap.pendingProposals.map((revision) => <div className="sf-self-item" key={revision.id}>
              <div className="sf-self-item-head">
                <strong>第 {revision.revision} 版提案</strong>
                <span className="sf-self-pill" data-status="proposed">{STATUS_LABEL[revision.status]}</span>
                <span>她提议 · {localTime(revision.createdAt)}</span>
                <div className="sf-self-actions">
                  <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={busy}
                    onClick={() => setConfirm({
                      kind: "approve-proposal",
                      id: revision.id,
                      title: `批准并启用第 ${revision.revision} 版提案`,
                    })}>
                    批准并启用…
                  </button>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
                    onClick={() => setConfirm({
                      kind: "reject-proposal",
                      id: revision.id,
                      title: `驳回第 ${revision.revision} 版提案`,
                    })}>
                    驳回…
                  </button>
                </div>
              </div>
              <ContentFields content={revision} />
            </div>)}
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>版本与历史</h3>
            <span className="sf-self-muted">回滚会新建生效版本；已退役的历史内容不会被改写</span>
          </div>
          {snap.revisions.length === 0
            ? <div className="sf-self-empty">尚无修订记录。</div>
            : snap.revisions.map((revision) => {
              const restored = revision.rollbackOfRevisionId
                ? snap.revisions.find((row) => row.id === revision.rollbackOfRevisionId)
                : null;
              return <div className="sf-self-item" key={revision.id}>
                <div className="sf-self-item-head">
                  <strong>第 {revision.revision} 版</strong>
                  <span className="sf-self-pill" data-status={revision.status}>{STATUS_LABEL[revision.status]}</span>
                  <span>{sourceLabel(revision)}{restored ? `自第 ${restored.revision} 版` : ""}</span>
                  <span>行版本 v{revision.version} · {localTime(revision.updatedAt)}</span>
                  {revision.status === "retired" && <div className="sf-self-actions">
                    <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
                      onClick={() => setConfirm({
                        kind: "rollback",
                        id: revision.id,
                        title: `回滚到第 ${revision.revision} 版`,
                      })}>
                      回滚到此版…
                    </button>
                  </div>}
                </div>
                <details>
                  <summary>查看四字段</summary>
                  <ContentFields content={revision} />
                </details>
                {revision.decisionNote && <span className="sf-self-muted">审阅备注：{revision.decisionNote}</span>}
              </div>;
            })}
        </section>

        <p className="sf-self-muted">
          这里只修改她的表达方式、性格倾向、做事原则和关系边界。长期 bearer、桌宠通道和其他调用者不能签发主人确认，也不能写入这里；宪制、权限、工具授权、记忆与模型路由不在本页范围内。
        </p>
      </>}
    </div>
  </>);
  if (embedded) return section ? <div data-testid={`companion-self-section-${section}`} data-section={section}>
    <div className="sf-self-notice" role="note" style={{ marginBottom: 8 }}>
      {section === "revision"
        ? "当前定位：自我修订 · 与「品味与偏好」共用同一份自我档案，修订与启发式候选都在这里统一维护。"
        : "当前定位：品味与偏好 · 与「自我修订」共用同一份自我档案；你的表达方式、性格倾向与关系边界都在下方「主人编辑」里调整。"}
    </div>
    {body}
  </div> : body;
  return <SfDialog layoutKind="review" open
    title="她的自我档案"
    description="宪制只读 · 自我修订须由主人再次确认后才生效"
    width={880}
    onClose={() => onClose()}
    headerActions={<span className="sf-self-pill">仅主人可见</span>}
  >{body}</SfDialog>;
}
