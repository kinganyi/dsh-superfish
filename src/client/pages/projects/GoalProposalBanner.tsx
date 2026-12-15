import { BusyLabel } from "../../components/BusyLabel.tsx";
/**
 * Human Owner Gate Banner for Project Goal Proposals (`src/client/pages/projects/GoalProposalBanner.tsx`).
 *
 * Displays all `status === "proposed"` goal change proposals at the top of the
 * Steering Console and Goals sub-tab, allowing the human owner to inspect
 * full content (with side-by-side comparison against the current active goal)
 * and explicitly approve or reject with an optional decision note.
 * Returns `null` when no pending proposals exist (zero vertical footprint).
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type GoalProposalDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { GOAL_PROPOSAL_STATUS_META, SUBJECT_ID_ZH, SUBJECT_KIND_ZH } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";

function formatProposer(p: GoalProposalDto): string {
  if (p.proposedByKind === "human") {
    return SUBJECT_ID_ZH[p.proposedById] ?? "您（所有者）";
  }
  const kindZh = SUBJECT_KIND_ZH[p.proposedByKind] ?? "成员";
  const idZh = SUBJECT_ID_ZH[p.proposedById] ?? p.proposedById;
  return `${kindZh} · ${idZh}`;
}

export function GoalProposalBanner(props: {
  readonly projectKey: string;
  readonly proposals: readonly GoalProposalDto[];
  readonly currentGoalContent?: string;
  readonly onChanged: () => Promise<void> | void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  const pending = useMemo(
    () => props.proposals.filter((p) => p.status === "proposed"),
    [props.proposals],
  );

  const [expandedIds, setExpandedIds] = useState<Readonly<Record<string, boolean>>>({});
  const [compareIds, setCompareIds] = useState<Readonly<Record<string, boolean>>>({});
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    setExpandedIds({});
    setCompareIds({});
    setNotes({});
    setBusyId(null);
  }, [props.projectKey]);

  if (pending.length === 0) return null;

  const hasCurrentGoal = Boolean(props.currentGoalContent && props.currentGoalContent.trim().length > 0);

  const handleDecision = async (proposal: GoalProposalDto, action: "approve" | "reject"): Promise<void> => {
    if (busyId) return;
    setBusyId(proposal.proposalId);
    const note = (notes[proposal.proposalId] ?? "").trim();
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(props.projectKey)}/goal-proposals/${encodeURIComponent(proposal.proposalId)}/${action}`,
      jsonRequestInit(note ? { note } : {}),
    );
    setBusyId(null);
    if (!res.ok) {
      props.onError({
        code: res.code,
        message: `${action === "approve" ? "确认生效总目标" : "退回目标草案"}失败：${res.message}`,
      });
      return;
    }
    setNotes((prev) => {
      const next = { ...prev };
      delete next[proposal.proposalId];
      return next;
    });
    props.onNotice(
      action === "approve"
        ? `已确认生效新版项目总目标「${proposal.title}」`
        : `已退回项目总目标草案「${proposal.title}」，原有总目标保持不变`,
    );
    await props.onChanged();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {pending.map((p) => {
        const expanded = Boolean(expandedIds[p.proposalId]);
        const comparing = Boolean(compareIds[p.proposalId]) && hasCurrentGoal;
        const isBusy = busyId === p.proposalId;
        const statusMeta = GOAL_PROPOSAL_STATUS_META[p.status] ?? {
          label: "待您确认",
          tone: "warn" as const,
        };

        return (
          <section
            key={p.proposalId}
            role="region"
            aria-label="项目总目标变更确认"
            style={{
              padding: "10px 12px",
              borderRadius: 6,
              background: "var(--sf-warn-soft)",
              border: "1px solid var(--sf-warn-border)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
                  <strong style={{ fontSize: 13, color: "var(--sf-warn)" }}>
                    项目经理起草了新的项目总目标（待您确认生效）
                  </strong>
                  <span style={{ fontSize: 13, color: "var(--sf-ink-3)" }}>
                    {p.baseVersion > 0 ? `基于第 ${p.baseVersion} 版修订` : "首版目标草案"}
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 13 }}>
                  <span style={{ fontWeight: 600, color: "var(--sf-ink)" }}>草案标题：{p.title}</span>
                  <span style={{ color: "var(--sf-ink-2)" }}>起草人：{formatProposer(p)}</span>
                  <span style={{ color: "var(--sf-ink-3)" }}>
                    {formatIso(p.createdAt, "short")}
                  </span>
                </div>
                {p.rationale && (
                  <div style={{ fontSize: 13, color: "var(--sf-ink-2)" }}>
                    起草理由：{p.rationale}
                  </div>
                )}
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="sf-btn"
                  onClick={() =>
                    setExpandedIds((prev) => ({ ...prev, [p.proposalId]: !prev[p.proposalId] }))
                  }
                >
                  {expanded ? "收起草案正文" : "查看草案正文"}
                </button>
                {expanded && hasCurrentGoal && (
                  <button
                    type="button"
                    className={`sf-btn ${comparing ? "sf-btn-primary" : ""}`}
                    onClick={() =>
                      setCompareIds((prev) => ({ ...prev, [p.proposalId]: !prev[p.proposalId] }))
                    }
                  >
                    {comparing ? "仅看新版草案" : "与当前目标对比"}
                  </button>
                )}
              </div>
            </div>

            {expanded && (
              comparing ? (
                <div className="sf-grid-2" style={{ gap: 10 }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink-2)" }}>
                      当前生效总目标（第 {p.baseVersion} 版）
                    </span>
                    <pre className="sf-pre" style={{ maxHeight: 240, background: "var(--sf-surface)" }}>
                      {props.currentGoalContent}
                    </pre>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>
                    <span style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-accent)" }}>
                      拟生效新版草案（{p.title}）
                    </span>
                    <pre className="sf-pre" style={{ maxHeight: 240, background: "var(--sf-surface)", borderColor: "var(--sf-accent-border)" }}>
                      {p.proposedContent}
                    </pre>
                  </div>
                </div>
              ) : (
                <pre className="sf-pre" style={{ maxHeight: 240, background: "var(--sf-surface)" }}>
                  {p.proposedContent}
                </pre>
              )
            )}

            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <input
                className="sf-input"
                style={{ flex: 1, minWidth: 200 }}
                aria-label="审批或退回备注"
                placeholder="填写简短审批备注或退回修改意见（可选）…"
                value={notes[p.proposalId] ?? ""}
                disabled={isBusy}
                onChange={(e) =>
                  setNotes((prev) => ({ ...prev, [p.proposalId]: e.target.value }))
                }
              />
              <button
                type="button"
                className="sf-btn sf-btn-primary"
                disabled={Boolean(busyId)}
                onClick={() => void handleDecision(p, "approve")}
              >
                <BusyLabel busy={isBusy} pending="处理中…">确认生效（写入新版目标）</BusyLabel>
              </button>
              <button
                type="button"
                className="sf-btn"
                style={{
                  color: "var(--sf-danger)",
                  borderColor: "var(--sf-danger-border)",
                  background: "var(--sf-surface)",
                }}
                disabled={Boolean(busyId)}
                onClick={() => void handleDecision(p, "reject")}
              >
                <BusyLabel busy={isBusy} pending="处理中…">退回修改</BusyLabel>
              </button>
            </div>
          </section>
        );
      })}
    </div>
  );
}
