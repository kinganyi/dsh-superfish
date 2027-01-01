/**
 * 「她想养成的习惯」提案卡 — always stays `proposed` until explicit human click.
 * No timer or background tick ever mutates a proposal into an active rule.
 */
import { useEffect, useRef, useState, type ReactElement } from "react";
import { apiPost } from "../api.ts";
import type { HabitProposalPayload } from "../types.ts";
import { Feedback, useFeedback } from "../../components/Feedback.tsx";

export interface HabitProposalCardProps {
  readonly proposal: HabitProposalPayload;
  readonly apiBase?: string;
  readonly onDecided?: (next: HabitProposalPayload, action: "adopt" | "edit_adopt" | "reject") => void;
}

export function HabitProposalCard(props: HabitProposalCardProps): ReactElement {
  const { proposal, apiBase } = props;
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editedText, setEditedText] = useState(proposal.habitText);
  const { error, setError } = useFeedback();
  const [localOverride, setLocalOverride] = useState<{
    readonly status: string;
    readonly habitText: string;
  } | null>(null);

  // Invalidate late replies even for A -> B -> A or an unmounted card.
  const generation = useRef(0);
  useEffect(() => {
    setBusy(false);
    setEditing(false);
    setEditedText(proposal.habitText);
    setError(null);
    setLocalOverride(null);
    return () => { generation.current += 1; };
    // Keep a draft across refreshes of the same proposal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposal.proposalId]);

  const status = localOverride?.status ?? proposal.status;
  const habitText = localOverride?.habitText ?? proposal.habitText;
  const isProposed = status === "proposed";

  const decide = async (action: "adopt" | "edit_adopt" | "reject"): Promise<void> => {
    if (busy) return;
    const started = generation.current;
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { proposalId: proposal.proposalId, action };
      if (action === "edit_adopt") body["editedText"] = editedText.trim() || habitText;
      const res = await apiPost<Partial<HabitProposalPayload> | null>(apiBase, "/home/producers/decide", body);
      if (started !== generation.current) return;
      const nextStatus = typeof res?.status === "string" && res.status
        ? res.status
        : action === "reject"
          ? "rejected"
          : "active";
      const nextHabit = typeof res?.habitText === "string" && res.habitText
        ? res.habitText
        : action === "edit_adopt"
          ? (editedText.trim() || habitText)
          : habitText;
      setLocalOverride({ status: nextStatus, habitText: nextHabit });
      setEditing(false);
      props.onDecided?.({ ...proposal, status: nextStatus, habitText: nextHabit }, action);
    } catch {
      if (started === generation.current) {
        setError({ code: "HABIT_DECIDE_FAILED", message: "提交没有成功，提案仍保留待你拍板。" });
      }
    } finally {
      if (started === generation.current) setBusy(false);
    }
  };

  return (
    <div
      className="sf-habit-card"
      data-testid="habit-proposal-card"
      data-proposal-status={status}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
        <strong style={{ fontSize: 16 }}>她想养成的习惯</strong>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <span className="sf-badge sf-badge-accent" data-testid="habit-proposal-badge">{status}</span>
          {isProposed ? <span className="sf-muted">待拍板 · 不会自动生效</span> : null}
        </span>
      </div>

      <p style={{ margin: 0, fontSize: 15, fontWeight: 600 }} data-testid="habit-proposal-text">
        她想养成的习惯：{habitText}
      </p>

      <blockquote className="sf-quote-block" data-testid="habit-evidence-quote">
        「{proposal.evidenceQuote}」
      </blockquote>
      <span className="sf-muted">引自你刚才的原话（已通过原文子串核对）</span>

      {isProposed ? (
        <>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <button
              type="button"
              className="sf-btn sf-btn-primary sf-btn-sm"
              data-testid="habit-adopt"
              disabled={busy}
              onClick={() => void decide("adopt")}
            >
              采纳
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-sm"
              data-testid="habit-edit-adopt"
              disabled={busy}
              aria-expanded={editing}
              onClick={() => {
                setEditedText(habitText);
                setEditing((v) => !v);
              }}
            >
              改一句再采纳
            </button>
            <button
              type="button"
              className="sf-btn sf-btn-ghost sf-btn-sm"
              data-testid="habit-reject"
              disabled={busy}
              onClick={() => void decide("reject")}
            >
              不用了
            </button>
          </div>
          {editing ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <input
                type="text"
                className="sf-input"
                style={{ flex: "1 1 240px" }}
                aria-label="改一句习惯内容"
                data-testid="habit-edit-input"
                value={editedText}
                onChange={(e) => setEditedText(e.target.value)}
              />
              <button
                type="button"
                className="sf-btn sf-btn-primary sf-btn-sm"
                data-testid="habit-edit-confirm"
                disabled={busy}
                onClick={() => void decide("edit_adopt")}
              >
                确认采纳
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <div className="sf-muted" data-testid="habit-decided-note">
          {status === "rejected" ? "已按你的意思搁置，不会写入长期习惯。" : "已按你的确认更新习惯。"}
        </div>
      )}

      {error ? (
        <Feedback
          key={error.code + error.message}
          tone="danger"
          code={error.code}
          message={error.message}
          onDismiss={() => setError(null)}
        />
      ) : null}
    </div>
  );
}
