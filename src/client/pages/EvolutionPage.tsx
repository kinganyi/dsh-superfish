/**
 * `进化` Tab — Superhuman-style Focused DecisionHub & Self-Evolution Feed.
 *
 * Product Design Laws:
 *  - Ready-Only Human Inbox: only proposals that passed silent background preflight & replay appear here.
 *  - 100% Plain Natural Chinese Story Cards: zero table names, zero gate codes, zero DB jargon.
 *  - Honest Cold-Start Disclosure: clearly highlights brand-new domains with 0 historical cases.
 *  - Zero-Jump Inline Edit-then-Adopt: every edit diff, rejection reason, and snooze feeds `HumanSignalBus`.
 *  - Full Keyboard Flow: J/K navigate, E edit, Cmd/Ctrl+Enter adopt, R reject, S snooze, O provenance.
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  type AiTaskDto,
  type DecisionProposalDto,
  type EvolutionInboxDto,
} from "../api.ts";
import { Badge, ErrorBanner, MetricCard, SectionHeader } from "../components/Primitives.tsx";

const KIND_LABELS: Readonly<Record<string, string>> = {
  rule: "长期规则",
  lesson: "实战教训",
  procedure: "标准流程",
  preference: "个人偏好",
};

const SIGNAL_KIND_LABELS: Readonly<Record<string, string>> = {
  edit_diff: "编辑偏好校准",
  reject_reason: "反例沉淀与降权",
  snooze: "注意力降温",
  case_tag: "对话案例标注",
  outcome_ack: "实战效果反馈",
};

const REJECT_PRESETS = [
  "表述过于宽泛，缺乏具体边界",
  "与我当前的个人工作习惯不符",
  "仅属一次性个案，不适合固化为长期经验",
  "与现有经验重复或已过时",
];

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function EvolutionPage(props: {
  readonly onInspectProvenance: (kind: string, id: string) => void;
  readonly onOverviewChanged?: () => void;
}): ReactNode {
  const [inbox, setInbox] = useState<EvolutionInboxDto | null>(null);
  const [tasks, setTasks] = useState<readonly AiTaskDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<{ readonly code: string; readonly message: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Focused card & inline interaction state
  const [focusIdx, setFocusIdx] = useState(0);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editBody, setEditBody] = useState("");
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  // Folded drawers (background brewing stays tucked away unless opened)
  const [showBrewing, setShowBrewing] = useState(false);
  const [showSignals, setShowSignals] = useState(false);
  const [showComposer, setShowComposer] = useState(false);
  const [newScope, setNewScope] = useState("general");
  const [newKind, setNewKind] = useState<"rule" | "lesson" | "procedure" | "preference">("lesson");
  const [newTitle, setNewTitle] = useState("");
  const [newBody, setNewBody] = useState("");
  const [ticking, setTicking] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [inboxRes, tasksRes] = await Promise.all([
      fetchSuperfish<EvolutionInboxDto>("/evolution/inbox"),
      fetchSuperfish<readonly AiTaskDto[]>("/evolution/tasks"),
    ]);
    if (!inboxRes.ok) {
      setError({ code: inboxRes.code, message: inboxRes.message });
      setLoading(false);
      return;
    }
    setInbox(inboxRes.data);
    setTasks(tasksRes.ok ? tasksRes.data : []);
    setFocusIdx((prev) => {
      const len = inboxRes.data.ready.length;
      if (len === 0) return 0;
      return Math.min(prev, len - 1);
    });
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const readyList = inbox?.ready ?? [];
  const brewingList = inbox?.brewing ?? [];
  const focused: DecisionProposalDto | undefined = readyList[focusIdx];

  const startEdit = useCallback((p: DecisionProposalDto) => {
    setRejectingId(null);
    setEditingId(p.proposalId);
    setEditTitle(p.title);
    setEditBody(p.body);
  }, []);

  const adoptCard = useCallback(
    async (p: DecisionProposalDto, useEdits: boolean) => {
      setBusyId(p.proposalId);
      setNotice(null);
      const payload = useEdits
        ? { title: editTitle, body: editBody, note: "inline_edit_adopt", actor: "owner" }
        : { note: "direct_adopt", actor: "owner" };
      const res = await fetchSuperfish<{
        readonly publishedEntryId: string;
        readonly wasEdited: boolean;
        readonly distilledCaseId: string | null;
      }>(`/evolution/proposals/${encodeURIComponent(p.proposalId)}/adopt`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setEditingId(null);
      setRejectingId(null);
      setNotice(
        res.data.wasEdited
          ? "已按您的修订版本采纳上线，系统同时静默记住您的表述偏好，未来同类建议会更贴合您的口径。"
          : "已采纳上线，后续相关工作会自动参考这条经验。",
      );
      await loadAll();
      props.onOverviewChanged?.();
    },
    [editBody, editTitle, loadAll, props],
  );

  const rejectCard = useCallback(
    async (p: DecisionProposalDto, reasonText: string) => {
      setBusyId(p.proposalId);
      setNotice(null);
      const res = await fetchSuperfish<{ readonly distilledCaseId: string | null }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/reject`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: reasonText.trim() || "不符合当前工作偏好", actor: "owner" }),
        },
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setRejectingId(null);
      setRejectReason("");
      setNotice("已拒绝，您的原因已静默沉淀为反例并调低同类提醒频率，避免重复打扰。");
      await loadAll();
      props.onOverviewChanged?.();
    },
    [loadAll, props],
  );

  const snoozeCard = useCallback(
    async (p: DecisionProposalDto) => {
      setBusyId(p.proposalId);
      setNotice(null);
      const res = await fetchSuperfish<{ readonly downgradeLevel: number }>(
        `/evolution/proposals/${encodeURIComponent(p.proposalId)}/snooze`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reason: "暂缓处理", actor: "owner" }),
        },
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setEditingId(null);
      setRejectingId(null);
      setNotice(
        res.data.downgradeLevel >= 2
          ? "已暂缓。该领域近期多次暂缓，系统已自动调低提醒存在感，改由后台静默整理。"
          : "已暂缓，稍后在合适时机再请您确认。",
      );
      await loadAll();
    },
    [loadAll],
  );

  const preflightBrewing = useCallback(
    async (proposalId: string) => {
      setBusyId(proposalId);
      setNotice(null);
      const res = await fetchSuperfish<DecisionProposalDto>(
        `/evolution/proposals/${encodeURIComponent(proposalId)}/preflight`,
        { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
      );
      setBusyId(null);
      if (!res.ok) {
        setError({ code: res.code, message: res.message });
        return;
      }
      setNotice(
        res.data.readyState === "ready"
          ? `「${res.data.title}」已通过后台预检与对照，现已进入上方待您拍板队列！`
          : `「${res.data.title}」暂未通过预检：${res.data.preflight?.blockingReason ?? "仍需后台整理"}`,
      );
      await loadAll();
      props.onOverviewChanged?.();
    },
    [loadAll, props],
  );

  const submitProposal = useCallback(async () => {
    if (!newTitle.trim() || !newBody.trim()) return;
    setBusyId("__new__");
    setNotice(null);
    const res = await fetchSuperfish<DecisionProposalDto>("/evolution/proposals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        scopeId: newScope.trim() || "general",
        kind: newKind,
        title: newTitle.trim(),
        body: newBody.trim(),
        autoPreflight: true,
        actor: "owner",
      }),
    });
    setBusyId(null);
    if (!res.ok) {
      setError({ code: res.code, message: res.message });
      return;
    }
    setNewTitle("");
    setNewBody("");
    setShowComposer(false);
    setNotice(
      res.data.readyState === "ready"
        ? `已提交并通过后台自动预检，「${res.data.title}」已就绪，可直接拍板采纳。`
        : `已提交至后台酝酿区：${res.data.preflight?.blockingReason ?? "等待后台完成预检"}`,
    );
    await loadAll();
    props.onOverviewChanged?.();
  }, [loadAll, newBody, newKind, newScope, newTitle, props]);

  const runWorkerTick = useCallback(async () => {
    setTicking(true);
    const res = await fetchSuperfish<{ readonly status: string; readonly reason?: string }>(
      "/evolution/tasks/tick",
      { method: "POST", headers: { "content-type": "application/json" }, body: "{}" },
    );
    setTicking(false);
    if (res.ok) {
      setNotice(
        res.data.status === "idle"
          ? "后台复盘队列当前空闲，暂无待处理任务。"
          : `后台复盘已执行一步（状态：${res.data.status}${res.data.reason ? ` · ${res.data.reason}` : ""}）。`,
      );
      await loadAll();
    }
  }, [loadAll]);

  // Superhuman-style keyboard shortcuts
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent): void => {
      if (!focused) return;
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (editingId === focused.proposalId) {
          e.preventDefault();
          void adoptCard(focused, true);
        } else if (!isTypingTarget(e.target)) {
          e.preventDefault();
          void adoptCard(focused, false);
        }
        return;
      }
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "j") {
        e.preventDefault();
        setFocusIdx((i) => Math.min(readyList.length - 1, i + 1));
      } else if (k === "k") {
        e.preventDefault();
        setFocusIdx((i) => Math.max(0, i - 1));
      } else if (k === "e") {
        e.preventDefault();
        startEdit(focused);
      } else if (k === "r") {
        e.preventDefault();
        setEditingId(null);
        setRejectingId(focused.proposalId);
      } else if (k === "s") {
        e.preventDefault();
        void snoozeCard(focused);
      } else if (k === "o") {
        e.preventDefault();
        props.onInspectProvenance(focused.storyCard.provenanceKind, focused.storyCard.provenanceId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [adoptCard, editingId, focused, props, readyList.length, snoozeCard, startEdit]);

  const metrics = inbox?.metrics;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <SectionHeader
        title="进化"
        subtitle="所有冲突核查与历史案例对照均已在后台静默完成；这里只留下真正需要您拍板的故事卡，且您的每次修订、拒绝与暂缓都会持续反哺系统。"
        actions={
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              className="sf-btn"
              onClick={() => setShowComposer((v) => !v)}
            >
              {showComposer ? "收起录入" : "+ 手动沉淀经验"}
            </button>
            <button
              type="button"
              className="sf-btn"
              onClick={() => setShowBrewing((v) => !v)}
            >
              后台酝酿区 ({brewingList.length})
            </button>
            <button
              type="button"
              className="sf-btn"
              onClick={() => setShowSignals((v) => !v)}
            >
              进化信号 ({inbox?.recentSignals.length ?? 0})
            </button>
          </div>
        }
      />

      {error && (
        <ErrorBanner
          code={error.code}
          message={error.message}
          onRetry={() => void loadAll()}
        />
      )}

      {notice && (
        <div
          className="sf-card"
          style={{
            borderColor: "var(--sf-ok)",
            background: "var(--sf-ok-soft)",
            color: "var(--sf-ink)",
            fontSize: 13,
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 12,
          }}
        >
          <span>{notice}</span>
          <button type="button" className="sf-btn" onClick={() => setNotice(null)}>
            知道了
          </button>
        </div>
      )}

      {/* Optional manual proposal composer */}
      {showComposer && (
        <div
          className="sf-card"
          style={{ maxWidth: 760, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}
        >
          <strong style={{ fontSize: 14 }}>沉淀一条新规则 / 经验（提交后自动执行后台预检与历史对照）</strong>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <select
              className="sf-input"
              style={{ width: 140 }}
              value={newKind}
              onChange={(e) => setNewKind(e.target.value as "rule" | "lesson" | "procedure" | "preference")}
            >
              <option value="lesson">实战教训</option>
              <option value="rule">长期规则</option>
              <option value="procedure">标准流程</option>
              <option value="preference">个人偏好</option>
            </select>
            <input
              className="sf-input"
              style={{ flex: 1, minWidth: 160 }}
              value={newScope}
              onChange={(e) => setNewScope(e.target.value)}
              placeholder="适用领域或职能标识（如 general / coding / superfish）"
            />
          </div>
          <input
            className="sf-input"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="一句话标题（如：发布前必须执行全量双运行时验证）"
          />
          <textarea
            className="sf-input"
            rows={4}
            value={newBody}
            onChange={(e) => setNewBody(e.target.value)}
            placeholder="用自然语言说明具体做法、适用场景或希望系统避开的坑…"
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
            <button type="button" className="sf-btn" onClick={() => setShowComposer(false)}>
              取消
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={busyId === "__new__" || !newTitle.trim() || !newBody.trim()}
              onClick={() => void submitProposal()}
            >
              {busyId === "__new__" ? "后台预检中…" : "提交并自动预检"}
            </button>
          </div>
        </div>
      )}

      {/* Main Single-Column Ready-Only Story Card Stream */}
      <div style={{ maxWidth: 760, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 14 }}>
        {readyList.length > 0 && (
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: 12,
              color: "var(--sf-ink-3)",
              padding: "0 4px",
            }}
          >
            <span>当前共 {readyList.length} 条已就绪待拍板（第 {focusIdx + 1} 条已聚焦）</span>
            <span className="sf-mono">J/K 切换 · E 编辑 · ⌘↵ 采纳 · R 拒绝 · S 暂缓 · O 溯源</span>
          </div>
        )}

        {loading && !inbox ? (
          <div className="sf-card" style={{ textAlign: "center", padding: 36, color: "var(--sf-ink-3)" }}>
            正在整理待拍板故事卡…
          </div>
        ) : readyList.length === 0 ? (
          <div
            className="sf-card"
            style={{
              padding: "32px 24px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              gap: 14,
              textAlign: "center",
            }}
          >
            <Badge tone="ok">全部就绪决策已清空</Badge>
            <div style={{ fontSize: 17, fontWeight: 600, color: "var(--sf-ink)" }}>
              此刻没有需要您操心的事项
            </div>
            <div style={{ fontSize: 13, color: "var(--sf-ink-2)", maxWidth: 520, lineHeight: 1.6 }}>
              系统会在后台持续复盘协作记录、排查冲突与对照历史案例；只有准备充分、仅缺您拍板的新经验，才会以自然语言故事卡出现在这里。
              {brewingList.length > 0 && `（当前另有 ${brewingList.length} 条在后台酝酿区，可点击上方「后台酝酿区」查看或触发预检。）`}
            </div>
            <div className="sf-grid-4" style={{ width: "100%", marginTop: 6, textAlign: "left" }}>
              <MetricCard label="累计采纳" value={metrics?.adoptedTotal ?? 0} tone="ok" hint="已正式生效的经验" />
              <MetricCard label="修订后采纳" value={metrics?.editAdoptedTotal ?? 0} tone="accent" hint="直接对齐了您的表述偏好" />
              <MetricCard label="已拒绝" value={metrics?.rejectedTotal ?? 0} hint="已转为反例并降权" />
              <MetricCard label="已沉淀进化信号" value={metrics?.signalsDistilled ?? 0} tone="ok" hint={`当前活跃对照案例 ${metrics?.activeCases ?? 0} 条`} />
            </div>
          </div>
        ) : (
          readyList.map((p, idx) => {
            const isFocused = idx === focusIdx;
            const isEditing = editingId === p.proposalId;
            const isRejecting = rejectingId === p.proposalId;
            const isBusy = busyId === p.proposalId;
            const editedDiffers =
              isEditing && (editTitle.trim() !== p.title.trim() || editBody.trim() !== p.body.trim());

            return (
              <article
                key={p.proposalId}
                className="sf-card"
                onClick={() => setFocusIdx(idx)}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 12,
                  borderColor: isFocused ? "var(--sf-accent)" : "var(--sf-border)",
                  boxShadow: isFocused ? "0 0 0 1px var(--sf-accent)" : "none",
                  transition: "border-color 120ms ease",
                }}
              >
                {/* Header: Type + Safety Badge + Provenance trigger */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <Badge tone="accent">{KIND_LABELS[p.kind] ?? "新经验"}</Badge>
                    <Badge tone={p.coldStart ? "warn" : "ok"}>{p.storyCard.safetyBadge}</Badge>
                    {p.editCount > 0 && <Badge tone="neutral">已修订 {p.editCount} 次</Badge>}
                  </div>
                  <button
                    type="button"
                    className="sf-btn"
                    style={{ fontSize: 12, padding: "4px 9px" }}
                    onClick={(e) => {
                      e.stopPropagation();
                      props.onInspectProvenance(p.storyCard.provenanceKind, p.storyCard.provenanceId);
                    }}
                  >
                    查看来龙去脉 (O)
                  </button>
                </div>

                {/* Origin story in plain Chinese */}
                <div style={{ fontSize: 13, color: "var(--sf-ink-2)", lineHeight: 1.55 }}>
                  {p.storyCard.originStory}
                </div>

                {/* Honest Cold-Start Disclosure */}
                {p.storyCard.coldStartNote && (
                  <div
                    style={{
                      fontSize: 12.5,
                      padding: "8px 11px",
                      borderRadius: 8,
                      background: "var(--sf-warn-soft)",
                      border: "1px solid var(--sf-warn)",
                      color: "var(--sf-ink)",
                    }}
                  >
                    {p.storyCard.coldStartNote}
                  </div>
                )}

                {/* Proposed Content — View or Zero-Jump Inline Edit */}
                {isEditing ? (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 12,
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-accent)",
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ fontSize: 12, color: "var(--sf-accent)", fontWeight: 600 }}>
                      正在直接修订（保存并采纳后，系统会自动提炼您的改写偏好，无需额外配置）
                    </div>
                    <input
                      className="sf-input"
                      value={editTitle}
                      onChange={(e) => setEditTitle(e.target.value)}
                      placeholder="经验标题"
                    />
                    <textarea
                      className="sf-input"
                      rows={5}
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      placeholder="按您希望系统遵守的方式直接修改正文…"
                    />
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                      <span style={{ fontSize: 12, color: "var(--sf-ink-3)" }}>
                        {editedDiffers ? "检测到内容修订，采纳时将静默生成校准案例" : "内容与原稿一致"}
                      </span>
                      <div style={{ display: "flex", gap: 8 }}>
                        <button type="button" className="sf-btn" onClick={() => setEditingId(null)}>
                          取消编辑
                        </button>
                        <button
                          type="button"
                          className="sf-btn sf-btn-primary"
                          disabled={isBusy || !editTitle.trim() || !editBody.trim()}
                          onClick={() => void adoptCard(p, true)}
                        >
                          {isBusy ? "保存中…" : editedDiffers ? "保存修订并采纳 (⌘↵)" : "直接采纳 (⌘↵)"}
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ fontSize: 15, fontWeight: 600, color: "var(--sf-ink)" }}>
                      {p.storyCard.proposedTitle}
                    </div>
                    <div
                      style={{
                        fontSize: 13.5,
                        color: "var(--sf-ink)",
                        lineHeight: 1.65,
                        whiteSpace: "pre-wrap",
                      }}
                    >
                      {p.storyCard.proposedBody}
                    </div>
                  </div>
                )}

                {/* Impact Summary */}
                <div style={{ fontSize: 12.5, color: "var(--sf-ink-3)" }}>
                  采纳效果：{p.storyCard.impactSummary}
                </div>

                {/* Inline Reject-with-Reason Micro-Drawer */}
                {isRejecting && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                      padding: 12,
                      borderRadius: 10,
                      background: "var(--sf-surface-subtle)",
                      border: "1px solid var(--sf-danger)",
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ fontSize: 12.5, fontWeight: 600, color: "var(--sf-ink)" }}>
                      告诉我为什么不合适？（一句话即可，系统会自动记为反例并降低同类推荐）
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {REJECT_PRESETS.map((preset) => (
                        <button
                          key={preset}
                          type="button"
                          className="sf-btn"
                          style={{ fontSize: 12, padding: "4px 9px" }}
                          onClick={() => setRejectReason(preset)}
                        >
                          {preset}
                        </button>
                      ))}
                    </div>
                    <input
                      className="sf-input"
                      value={rejectReason}
                      onChange={(e) => setRejectReason(e.target.value)}
                      placeholder="或输入自定义原因…"
                    />
                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                      <button type="button" className="sf-btn" onClick={() => setRejectingId(null)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="sf-btn sf-btn-danger"
                        disabled={isBusy}
                        onClick={() => void rejectCard(p, rejectReason)}
                      >
                        {isBusy ? "提交中…" : "确认拒绝并记为反例"}
                      </button>
                    </div>
                  </div>
                )}

                {/* Primary Action Bar */}
                {!isEditing && !isRejecting && (
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 8,
                      paddingTop: 4,
                      flexWrap: "wrap",
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="sf-btn sf-btn-primary"
                        disabled={isBusy}
                        onClick={() => void adoptCard(p, false)}
                      >
                        {isBusy ? "处理中…" : "采纳上线"}
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={isBusy}
                        onClick={() => startEdit(p)}
                      >
                        改几句再采纳 (E)
                      </button>
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={isBusy}
                        onClick={() => void snoozeCard(p)}
                      >
                        先放着 (S)
                      </button>
                      <button
                        type="button"
                        className="sf-btn"
                        disabled={isBusy}
                        onClick={() => setRejectingId(p.proposalId)}
                      >
                        不采纳 (R)
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })
        )}

        {/* Compact Reconciliation Strip when inbox has items */}
        {readyList.length > 0 && metrics && (
          <div className="sf-grid-4" style={{ marginTop: 4 }}>
            <MetricCard label="累计采纳" value={metrics.adoptedTotal} tone="ok" />
            <MetricCard label="修订后采纳" value={metrics.editAdoptedTotal} tone="accent" />
            <MetricCard label="已拒绝" value={metrics.rejectedTotal} />
            <MetricCard label="已沉淀进化信号" value={metrics.signalsDistilled} tone="ok" />
          </div>
        )}
      </div>

      {/* Folded Background Brewing Drawer */}
      {showBrewing && (
        <div
          className="sf-card"
          style={{ maxWidth: 760, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 12 }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <div>
              <strong style={{ fontSize: 14 }}>后台酝酿区（不打扰您的主队列）</strong>
              <div style={{ fontSize: 12, color: "var(--sf-ink-3)", marginTop: 2 }}>
                尚未完成预检、冲突排查或历史对照的草稿会暂留此处；点击「立即后台预检」可立即运行检查。
              </div>
            </div>
            <button
              type="button"
              className="sf-btn"
              disabled={ticking}
              onClick={() => void runWorkerTick()}
            >
              {ticking ? "复盘执行中…" : "触发一次后台复盘"}
            </button>
          </div>

          {brewingList.length === 0 ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)", padding: "8px 0" }}>
              后台酝酿区目前为空。
            </div>
          ) : (
            brewingList.map((b) => (
              <div
                key={b.proposalId}
                style={{
                  padding: "10px 12px",
                  borderRadius: 8,
                  border: "1px solid var(--sf-border)",
                  background: "var(--sf-surface-subtle)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: 12,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13.5 }}>{b.title}</strong>
                    <Badge tone="neutral">{KIND_LABELS[b.kind] ?? b.kind}</Badge>
                  </div>
                  <div style={{ fontSize: 12.5, color: "var(--sf-ink-2)" }}>
                    {b.storyCard.safetyBadge}
                  </div>
                </div>
                <button
                  type="button"
                  className="sf-btn sf-btn-primary"
                  disabled={busyId === b.proposalId}
                  onClick={() => void preflightBrewing(b.proposalId)}
                >
                  {busyId === b.proposalId ? "预检中…" : "立即后台预检"}
                </button>
              </div>
            ))
          )}

          {tasks.length > 0 && (
            <div style={{ borderTop: "1px solid var(--sf-border)", paddingTop: 10, display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                最近后台复盘任务（{tasks.length} 条）
              </div>
              {tasks.slice(0, 6).map((t) => (
                <div
                  key={t.taskId}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: 12,
                    color: "var(--sf-ink-2)",
                  }}
                >
                  <span>
                    {t.kind} · {t.scope}
                    {t.parkReason ? `（暂停原因：${t.parkReason}）` : ""}
                  </span>
                  <Badge tone={t.status === "done" ? "ok" : t.status === "parked" || t.status === "failed" ? "warn" : "neutral"}>
                    {t.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Folded HumanSignalBus Feed */}
      {showSignals && (
        <div
          className="sf-card"
          style={{ maxWidth: 760, width: "100%", margin: "0 auto", display: "flex", flexDirection: "column", gap: 10 }}
        >
          <strong style={{ fontSize: 14 }}>近期进化闭环记录（您每次交互带来的真实改变）</strong>
          {(!inbox || inbox.recentSignals.length === 0) ? (
            <div style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
              尚未记录进化信号。当您修订采纳、拒绝卡片或在对话中标注好案例/反例时，系统会静默沉淀于此。
            </div>
          ) : (
            inbox.recentSignals.map((sig) => (
              <div
                key={sig.signalId}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  padding: "8px 10px",
                  borderRadius: 8,
                  background: "var(--sf-surface-subtle)",
                  fontSize: 12.5,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <Badge tone={sig.distilledStatus === "distilled" ? "ok" : "neutral"}>
                      {SIGNAL_KIND_LABELS[sig.kind] ?? sig.kind}
                    </Badge>
                    <span style={{ color: "var(--sf-ink)" }}>{sig.summary}</span>
                  </div>
                </div>
                <span className="sf-mono" style={{ fontSize: 11, color: "var(--sf-ink-3)", whiteSpace: "nowrap" }}>
                  {sig.createdAt.slice(0, 16).replace("T", " ")}
                </span>
              </div>
            ))
          )}
        </div>
      )}
    </div>
  );
}
