import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  CompanionCoreMemoryCategory,
  CompanionCoreMemoryStatus,
} from "../../domain/companion-core-memory.ts";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { SfSelect } from "../components/SfSelect.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { localTime } from "./client.ts";
import {
  actCoreMemoryCapability,
  createCoreMemoryEntry,
  fetchCoreMemorySnapshot,
  issueCoreMemoryCapability,
  replaceCoreMemoryEntry,
  retireCoreMemoryEntry,
  type CoreMemoryCapabilityActionDto,
  type CoreMemoryEntryDto,
  type CoreMemorySnapshotDto,
} from "./core-memory-client.ts";
import { coreMemoryStyles } from "./core-memory-styles.ts";

const HISTORY_PAGE_SIZE = 20;

const CATEGORY_LABEL: Readonly<Record<CompanionCoreMemoryCategory, string>> = {
  owner: "关于我",
  relationship: "关系",
  agreement: "约定",
  preference: "偏好",
  boundary: "边界",
};

const CATEGORY_ORDER: readonly CompanionCoreMemoryCategory[] = [
  "owner", "relationship", "agreement", "preference", "boundary",
];

const STATUS_LABEL: Readonly<Record<CompanionCoreMemoryStatus, string>> = {
  active: "生效中",
  retired: "已退役",
  proposed: "待审阅 · 尚未生效",
  rejected: "已驳回",
  withdrawn: "已撤回",
};

type ConfirmKind = "retire" | "approve" | "reject";

interface PendingConfirm {
  readonly kind: ConfirmKind;
  readonly id: string;
  readonly title: string;
  readonly supersedesId?: string;
}

interface FormState {
  readonly category: CompanionCoreMemoryCategory;
  readonly text: string;
  readonly refsText: string;
}

const EMPTY_FORM: FormState = { category: "preference", text: "", refsText: "" };

function codePointLength(value: string): number {
  let count = 0;
  for (const _ of value) count += 1;
  return count;
}

function normalizeSingleLine(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function confirmButtonLabel(kind: ConfirmKind): string {
  switch (kind) {
    case "retire": return "确认退役";
    case "approve": return "确认批准";
    case "reject": return "确认驳回";
  }
}

function confirmHint(kind: ConfirmKind): string {
  switch (kind) {
    case "retire":
      return "退役后这条记忆不再进入对话上下文，但仍可在历史中只读回看。";
    case "approve":
      return "待审提议尚未生效，批准后才会进入对话。系统会为这次点击签发短时、一次性的主人确认，并绑定当前版本与生效列表；若状态已变化，会拒绝执行且不会改动生效内容。";
    case "reject":
      return "驳回不会改动当前生效的记忆，提议会进入只读历史。";
  }
}

function SourceRefs({ entry }: { readonly entry: CoreMemoryEntryDto }): ReactNode {
  if (entry.sourceRefs.length === 0) return null;
  return <ul className="sf-cm-refs" aria-label="来源引用列表">
    {entry.sourceRefs.map((ref, index) => <li key={`${entry.id}-ref-${String(index)}`}>{ref}</li>)}
  </ul>;
}

function entryOrigin(entry: CoreMemoryEntryDto): string {
  return entry.authorKind === "owner" ? "主人写下" : "她提议";
}

function entryApproval(entry: CoreMemoryEntryDto): string {
  return entry.approvedBy ? `主人已批准 · ${entry.authorKind === "owner" ? "主人写下" : "她的提议"}` : entryOrigin(entry);
}

/**
 * Owner-only core memory panel. Active entries (what the Companion actually follows in new
 * conversations), pending model proposals and read-only terminal history are three separate
 * sections and are never mixed. There is no free-form approval-with-edits: the owner may only
 * approve the proposal text as written, optionally choosing one active entry to replace.
 *
 * Approve/reject use the same one-time confirmation shape as the self-dossier: the click mints
 * a short-lived capability from the owner-auth route, immediately consumes it for the exact
 * returned binding, then reloads. The plaintext token stays in a local variable inside
 * runConfirm: never in state, rendered text, storage or logs.
 */
export function CoreMemory({ onClose, embedded }: { readonly onClose: () => void; readonly embedded?: boolean }): ReactNode {
  const mounted = useRef(true);
  const formRef = useRef<HTMLDivElement>(null);
  const [snap, setSnap] = useState<CoreMemorySnapshotDto | null>(null);
  const [historyOffset, setHistoryOffset] = useState(0);
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [editing, setEditing] = useState<CoreMemoryEntryDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState("");
  const { error, setError, notice, setNotice } = useFeedback();
  const [confirm, setConfirm] = useState<PendingConfirm | null>(null);
  const [confirmNote, setConfirmNote] = useState("");
  const [supersedesChoice, setSupersedesChoice] = useState<Record<string, string>>({});

  const load = useCallback(async (offset: number): Promise<void> => {
    setLoading(true);
    try {
      let result = await fetchCoreMemorySnapshot({ limit: HISTORY_PAGE_SIZE, offset });
      if (!mounted.current) return;
      if (result.ok && offset > 0 && result.data.history.length === 0 && result.data.historyPage.total > 0) {
        offset = Math.max(0, Math.floor((result.data.historyPage.total - 1) / HISTORY_PAGE_SIZE) * HISTORY_PAGE_SIZE);
        result = await fetchCoreMemorySnapshot({ limit: HISTORY_PAGE_SIZE, offset });
        if (!mounted.current) return;
      }
      setLoading(false);
      if (!result.ok) {
        setError({ code: result.code || "CORE_MEMORY_LOAD_FAILED", message: result.message });
        return;
      }
      setError(null);
      setSnap(result.data);
      setHistoryOffset(offset);
    } catch {
      if (!mounted.current) return;
      setLoading(false);
      setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    }
  }, [setError]);

  useEffect(() => {
    mounted.current = true;
    void load(0);
    return () => {
      mounted.current = false;
    };
  }, [load]);

  const retryLoad = (): void => {
    setError(null);
    void load(historyOffset);
  };

  const resetForm = (): void => {
    setEditing(null);
    setForm(EMPTY_FORM);
  };

  const beginEdit = (entry: CoreMemoryEntryDto): void => {
    setEditing(entry);
    setForm({ category: entry.category, text: entry.text, refsText: entry.sourceRefs.join("\n") });
    setConfirm(null);
    setInvalid("");
    setNotice(null);
    setError(null);
    window.requestAnimationFrame(() => {
      formRef.current?.scrollIntoView?.({ block: "nearest" });
    });
  };

  const submitForm = async (): Promise<void> => {
    if (!snap || busy || loading) return;
    const text = normalizeSingleLine(form.text);
    if (text.length === 0) {
      setInvalid("请先写下一条核心记忆。");
      return;
    }
    if (codePointLength(text) > snap.limits.textMaxChars) {
      setInvalid(`一条核心记忆最多 ${snap.limits.textMaxChars} 字。`);
      return;
    }
    const refs = form.refsText.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line.length > 0);
    if (refs.length > snap.limits.maxSourceRefs) {
      setInvalid(`来源引用最多 ${snap.limits.maxSourceRefs} 条。`);
      return;
    }
    setBusy(true);
    setInvalid("");
    setError(null);
    setNotice(null);
    try {
      const result = editing
        ? await replaceCoreMemoryEntry({
            supersedesId: editing.id,
            category: form.category,
            text,
            ...(refs.length > 0 ? { sourceRefs: refs } : {}),
          })
        : await createCoreMemoryEntry({
            category: form.category,
            text,
            ...(refs.length > 0 ? { sourceRefs: refs } : {}),
          });
      if (!mounted.current) return;
      if (!result.ok) {
        setError({ code: result.code || "CORE_MEMORY_SAVE_FAILED", message: result.message });
        return;
      }
      const wasEditing = editing !== null;
      resetForm();
      setNotice(wasEditing ? "已保存：新版已生效，旧版进入只读历史。" : "已新增一条生效的核心记忆。");
      await load(historyOffset);
    } catch {
      if (mounted.current) setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const askConfirm = (kind: ConfirmKind, id: string, title: string, supersedesId?: string): void => {
    setConfirm({ kind, id, title, ...(supersedesId ? { supersedesId } : {}) });
    setConfirmNote("");
    setInvalid("");
    setNotice(null);
    setError(null);
  };

  const runConfirm = async (): Promise<void> => {
    if (!snap || !confirm || busy || loading) return;
    const pending = confirm;
    setBusy(true);
    setInvalid("");
    setError(null);
    setNotice(null);
    try {
      if (pending.kind === "retire") {
        const note = normalizeSingleLine(confirmNote);
        const result = await retireCoreMemoryEntry({ id: pending.id, ...(note ? { note } : {}) });
        if (!mounted.current) return;
        if (!result.ok) {
          setConfirm(null);
          setError({ code: result.code || "CORE_MEMORY_RETIRE_FAILED", message: result.message });
          await load(historyOffset);
          return;
        }
        setConfirm(null);
        setConfirmNote("");
        setEditing((previous) => (previous && previous.id === pending.id ? null : previous));
        setNotice("已退役：不再进入对话上下文，仍可在历史中回看。");
        await load(historyOffset);
        return;
      }

      const proposal = snap.pending.find((row) => row.id === pending.id);
      if (!proposal) {
        setConfirm(null);
        setError({ code: "CORE_MEMORY_PROPOSAL_STALE", message: "提议状态已变化，请刷新后重新确认。" });
        await load(historyOffset);
        return;
      }
      const supersedesId = pending.kind === "approve" ? pending.supersedesId : undefined;
      const action: CoreMemoryCapabilityActionDto = pending.kind === "approve" ? "proposal.confirm" : "proposal.dismiss";
      const issued = await issueCoreMemoryCapability({
        action,
        targetId: proposal.id,
        targetRevision: proposal.version,
        ...(supersedesId ? { supersedesId } : {}),
      });
      if (!mounted.current) return;
      if (!issued.ok) {
        setConfirm(null);
        setError({ code: issued.code || "CORE_MEMORY_CAPABILITY_ISSUE_FAILED", message: issued.message });
        await load(historyOffset);
        return;
      }
      const note = pending.kind === "reject" ? normalizeSingleLine(confirmNote) : "";
      const acted = await actCoreMemoryCapability({
        capabilityToken: issued.data.token,
        action: issued.data.action,
        targetId: issued.data.target.id,
        targetRevision: issued.data.target.revision,
        ...(supersedesId ? { supersedesId } : {}),
        ...(note ? { note } : {}),
      });
      if (!mounted.current) return;
      if (!acted.ok) {
        setConfirm(null);
        setError({ code: acted.code || "CORE_MEMORY_CAPABILITY_ACT_FAILED", message: acted.message });
        await load(historyOffset);
        return;
      }
      setConfirm(null);
      setConfirmNote("");
      if (pending.kind === "approve" && supersedesId) {
        setEditing((previous) => (previous && previous.id === supersedesId ? null : previous));
      }
      setNotice(pending.kind === "approve"
        ? "已批准并生效：之后新建的对话会遵循这条核心记忆。"
        : "已驳回：这条提议没有生效，当前生效内容未改变。");
      await load(historyOffset);
    } catch {
      if (mounted.current) {
        setConfirm(null);
        setError({ code: "NETWORK_ERROR", message: "暂时无法连接本地服务，请稍后重试。" });
        await load(historyOffset);
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const disabled = busy || loading;
  const active = snap?.active ?? [];
  const pending = snap?.pending ?? [];
  const history = snap?.history ?? [];
  const byId = new Map<string, CoreMemoryEntryDto>();
  for (const row of [...active, ...pending, ...history]) byId.set(row.id, row);
  const shortText = (value: string, max = 24): string => (value.length > max ? `${value.slice(0, max)}…` : value);

  const body = (<>
    <style>{coreMemoryStyles}</style>
    <div className="sf-self" aria-busy={busy || loading} data-testid="core-memory-panel">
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
      {!snap && loading && <div className="sf-self-loading"><SfLoading label="正在读取她的核心记忆…" variant="block" /></div>}
      {!snap && !loading && <div className="sf-self-actions">
        <button type="button" className="sf-btn sf-btn-sm" onClick={retryLoad}>重试</button>
        <span className="sf-self-muted">尚未启用核心记忆，或当前无法读取。</span>
      </div>}
      {snap && <>
        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>记忆配额</h3>
            <span className="sf-self-muted">主人绑定：{snap.binding.ownerId} · 绑定时间 {localTime(snap.binding.boundAt)}</span>
          </div>
          <div className="sf-cm-summary">
            <span>生效 {snap.limits.used.activeEntries}/{snap.limits.maxActiveEntries} 条</span>
            <span>生效字数 {snap.limits.used.activeChars}/{snap.limits.maxActiveTextChars}</span>
            <span>待审提议 {snap.limits.used.pendingProposals}/{snap.limits.maxPendingProposals} 条</span>
            <span>单条最多 {snap.limits.textMaxChars} 字 · 来源引用最多 {snap.limits.maxSourceRefs} 条</span>
          </div>
          <p className="sf-self-muted">
            这里只放长期稳定、由主人明确批准的核心记忆：关于我、关系、约定、偏好与边界。情景与事实检索不在这里，核心记忆也不会授予工具、权限或模型路由。
          </p>
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>当前生效</h3>
            <span className="sf-self-pill" data-status={active.length > 0 ? "active" : "draft"}>
              {active.length > 0 ? "会进入后续对话" : "尚无生效条目"}
            </span>
          </div>
          {active.length === 0
            ? <div className="sf-self-empty">还没有生效的核心记忆。在下方新增一条，或批准她提交的提议。只有这里「当前生效」的内容会进入对话上下文。</div>
            : active.map((entry) => <div className="sf-self-item" key={entry.id} data-entry-id={entry.id}>
              <div className="sf-self-item-head">
                <span className="sf-cm-cat">{CATEGORY_LABEL[entry.category]}</span>
                <span className="sf-cm-meta">
                  <span>{entryApproval(entry)} · {localTime(entry.activatedAt ?? entry.createdAt)} 生效 · 行版本 v{entry.version}</span>
                </span>
                <div className="sf-self-actions">
                  <button type="button" className="sf-btn sf-btn-sm" disabled={disabled}
                    onClick={() => beginEdit(entry)}>编辑（替换）…</button>
                  <button type="button" className="sf-btn sf-btn-sm" disabled={disabled}
                    onClick={() => askConfirm("retire", entry.id, `退役：${shortText(entry.text)}`)}>退役…</button>
                </div>
              </div>
              <p className="sf-cm-text">{entry.text}</p>
              <SourceRefs entry={entry} />
              <span className="sf-self-muted">
                {entry.authorKind === "owner" ? "来源：主人写下并批准" : "来源：她的提议，经主人批准"}
                {entry.supersedesId ? ` · 替代了早先版本（${byId.get(entry.supersedesId)?.id ?? entry.supersedesId}）` : ""}
              </span>
            </div>)}
        </section>

        <section className="sf-self-section" ref={formRef}>
          <div className="sf-self-section-head">
            <h3>{editing ? "编辑并替换" : "新增一条核心记忆"}</h3>
            {editing && <span className="sf-self-pill" data-status="draft">将替换旧版 · 旧版进入历史</span>}
          </div>
          {editing && <div className="sf-self-confirm">
            <span>正在编辑：<strong>{shortText(editing.text, 36)}</strong>。保存后会新增一条生效版本并让旧版退役；旧版不会丢失。</span>
          </div>}
          {!editing && <div className="sf-self-empty">
            写下你希望她长期记得并遵循的内容。保存后立即生效，并会进入之后新建对话的稳定核心记忆。
          </div>}
          <div className="sf-cm-row">
            <label className="sf-cm-field" style={{ flex: "0 1 200px" }}>
              <span className="sf-cm-field-label"><span>类别</span></span>
              <SfSelect ariaLabel="核心记忆类别" value={form.category} disabled={disabled}
                onChange={(next) => setForm((previous) => ({ ...previous, category: next as CompanionCoreMemoryCategory }))}
                options={CATEGORY_ORDER.map((category) => ({ value: category, label: CATEGORY_LABEL[category] }))} />
            </label>
          </div>
          <label className="sf-cm-field">
            <span className="sf-cm-field-label">
              <span>内容（一句话，不换行）</span>
              <small>{codePointLength(form.text)}/{snap.limits.textMaxChars}</small>
            </span>
            <textarea className="sf-self-textarea" aria-label="核心记忆内容" value={form.text} maxLength={snap.limits.textMaxChars}
              disabled={disabled} placeholder="例如：回答先给结论，再补必要依据。"
              onChange={(event) => {
                const next = event.target.value;
                setForm((previous) => ({ ...previous, text: next }));
              }} />
          </label>
          <label className="sf-cm-field">
            <span className="sf-cm-field-label">
              <span>来源引用（可选，每行一条）</span>
              <small>最多 {snap.limits.maxSourceRefs} 条 · 每条 ≤ {snap.limits.maxSourceRefChars} 字符</small>
            </span>
            <textarea className="sf-self-textarea" aria-label="来源引用（每行一条）" style={{ minHeight: 56 }} value={form.refsText}
              disabled={disabled} placeholder="例如：conversation:2026-12-20" rows={2}
              onChange={(event) => {
                const next = event.target.value;
                setForm((previous) => ({ ...previous, refsText: next }));
              }} />
          </label>
          <div className="sf-self-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={disabled} onClick={() => void submitForm()}>
              {editing ? "保存并替换旧版" : "保存为核心记忆"}
            </button>
            {editing && <button type="button" className="sf-btn sf-btn-sm" disabled={disabled}
              onClick={() => { resetForm(); setInvalid(""); setError(null); setNotice(null); }}>取消编辑</button>}
            <span className="sf-self-muted">保存会自动合并多余空格与换行；审批、作者、时间与生效状态由系统写入，不能由请求指定。</span>
          </div>
        </section>

        {confirm && <div className="sf-self-confirm" role="alertdialog" aria-label="确认操作">
          <span>
            <strong>{confirm.title}</strong>：{confirmHint(confirm.kind)}
          </span>
          {(confirm.kind === "retire" || confirm.kind === "reject") && <input
            className="sf-cm-input"
            aria-label={confirm.kind === "retire" ? "退役备注（可选）" : "驳回备注（可选）"}
            placeholder={confirm.kind === "retire" ? "退役备注（可选，只读留档）" : "驳回备注（可选，只读留档）"}
            value={confirmNote}
            maxLength={snap.limits.maxDecisionNoteChars}
            disabled={busy}
            onChange={(event) => setConfirmNote(event.target.value)}
          />}
          <div className="sf-self-actions">
            <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy} onClick={() => void runConfirm()}>
              {confirmButtonLabel(confirm.kind)}
            </button>
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
          </div>
        </div>}

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>她提议的核心记忆</h3>
            <span className="sf-self-muted">待审阅 · 尚未生效 · 只有主人能批准或驳回</span>
          </div>
          {pending.length === 0
            ? <div className="sf-self-empty">暂无待审提议。她只能提议，不能自己写入；提议在批准前不会进入对话。</div>
            : pending.map((entry) => {
              const choice = supersedesChoice[entry.id] ?? "";
              return <div className="sf-self-item" key={entry.id} data-proposal-id={entry.id}>
                <div className="sf-self-item-head">
                  <span className="sf-cm-cat">{CATEGORY_LABEL[entry.category]}</span>
                  <span className="sf-self-pill" data-status="proposed">{STATUS_LABEL.proposed}</span>
                  <span className="sf-self-muted">{entryOrigin(entry)} · {localTime(entry.createdAt)} · 行版本 v{entry.version}</span>
                </div>
                <p className="sf-cm-text">{entry.text}</p>
                <SourceRefs entry={entry} />
                <div className="sf-cm-approve-row">
                  <label>
                    <span>批准后</span>
                    <SfSelect ariaLabel={`批准这条提议后的生效方式：${shortText(entry.text, 16)}`}
                      value={choice} disabled={disabled || active.length === 0}
                      onChange={(next) => { setSupersedesChoice((previous) => ({ ...previous, [entry.id]: next })); setConfirm(null); }}
                      options={[{ value: "", label: "直接新增为生效条目" },
                        ...active.map((item) => ({ value: item.id, label: `替换：${CATEGORY_LABEL[item.category]} · ${shortText(item.text, 22)}` }))]} />
                  </label>
                  <div className="sf-self-actions" style={{ marginLeft: "auto" }}>
                    <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={disabled}
                      onClick={() => askConfirm(
                        "approve",
                        entry.id,
                        choice ? `批准并替换：${shortText(entry.text, 20)}` : `批准并生效：${shortText(entry.text, 20)}`,
                        choice || undefined,
                      )}>批准…</button>
                    <button type="button" className="sf-btn sf-btn-sm" disabled={disabled}
                      onClick={() => askConfirm("reject", entry.id, `驳回：${shortText(entry.text, 20)}`)}>驳回…</button>
                  </div>
                </div>
                <span className="sf-self-muted">批准只按她写下的原文生效，不能在批准时改写正文；需要调整请先驳回，再在下方由主人编辑新增。</span>
              </div>;
            })}
        </section>

        <section className="sf-self-section">
          <div className="sf-self-section-head">
            <h3>历史版本（只读）</h3>
            <span className="sf-self-muted">已退役、已驳回、已撤回的条目不会被改写或删除</span>
          </div>
          {history.length === 0
            ? <div className="sf-self-empty">暂无历史版本。被替换、退役或驳回的条目会留在这里供回看。</div>
            : history.map((entry) => {
              const replacedBy = [...active, ...history].find((row) => row.supersedesId === entry.id);
              return <div className="sf-self-item" key={entry.id} data-entry-id={entry.id}>
                <div className="sf-self-item-head">
                  <span className="sf-cm-cat">{CATEGORY_LABEL[entry.category]}</span>
                  <span className="sf-self-pill" data-status={entry.status}>{STATUS_LABEL[entry.status]}</span>
                  <span className="sf-self-muted">{entryOrigin(entry)} · 行版本 v{entry.version} · 更新于 {localTime(entry.updatedAt)}</span>
                </div>
                <p className="sf-cm-text">{entry.text}</p>
                <SourceRefs entry={entry} />
                <div className="sf-cm-meta">
                  {entry.activatedAt && <span>生效于 {localTime(entry.activatedAt)}</span>}
                  {entry.retiredAt && <span>退役于 {localTime(entry.retiredAt)}</span>}
                  {entry.supersedesId && <span>曾替代 {byId.get(entry.supersedesId)?.id ?? entry.supersedesId}</span>}
                  {replacedBy && <span>后来被 {CATEGORY_LABEL[replacedBy.category]} 新版替代（{replacedBy.id}）</span>}
                  {entry.approvedBy && <span>经主人批准</span>}
                </div>
                {entry.decisionNote && <span className="sf-self-muted">备注：{entry.decisionNote}</span>}
              </div>;
            })}
          {snap.historyPage.total > 0 && <div className="sf-cm-pager">
            <span>第 {snap.historyPage.offset + 1}–{snap.historyPage.offset + history.length} 条，共 {snap.historyPage.total} 条</span>
            <div className="sf-self-actions">
              <button type="button" className="sf-btn sf-btn-sm" disabled={disabled || snap.historyPage.offset === 0}
                onClick={() => void load(Math.max(0, snap.historyPage.offset - HISTORY_PAGE_SIZE))}>上一页</button>
              <button type="button" className="sf-btn sf-btn-sm" disabled={disabled || !snap.historyPage.hasMore}
                onClick={() => void load(snap.historyPage.offset + HISTORY_PAGE_SIZE)}>下一页</button>
            </div>
          </div>}
        </section>

        <p className="sf-self-muted">
          这里只管理主人明确批准的核心记忆：不是情景记忆或全文检索，不提供「遗忘」；退役与驳回只改变状态并保留只读历史。长期 bearer、桌宠通道和其他调用者不能写入这里；待审提议和已退役条目都不会进入对话上下文。
        </p>
      </>}
    </div>
  </>);
  if (embedded) return body;
  return <SfDialog layoutKind="review" open
    title="她的核心记忆"
    description="只有主人确认过的内容才会进入对话 · 待审提议尚未生效"
    width={880}
    onClose={() => onClose()}
    headerActions={<span className="sf-self-pill">仅主人可见</span>}
  >{body}</SfDialog>;
}
