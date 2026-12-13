/**
 * Interactive Question Answer Card (`src/client/pages/projects/QuestionTicketCard.tsx`).
 * Lets Owner answer an escalated/blocking execution BOT question directly from the
 * Project Steering Group sidebar, with IME composition guard on Enter submission.
 */
import { useState, type ReactNode } from "react";
import { fetchSuperfish, type QuestionTicketDto } from "../../api.ts";
import { Badge } from "../../components/Primitives.tsx";
import { TICKET_STATUS_META } from "../../i18n-labels.ts";

export function QuestionTicketCard(props: {
  readonly ticket: QuestionTicketDto;
  readonly onAnswered: () => Promise<void>;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
}): ReactNode {
  const { ticket } = props;
  const isHumanRequired = ticket.status === "awaiting_human";
  const isOpen =
    ticket.status === "awaiting_human"
    || ticket.status === "routed_to_leader"
    || ticket.status === "escalated_to_pm";
  const [expandedAnswer, setExpandedAnswer] = useState<boolean>(isHumanRequired);
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [customMap, setCustomMap] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<boolean>(false);

  const toggleOption = (qId: string, label: string, multi?: boolean): void => {
    setSelectedMap((prev) => {
      const cur = prev[qId] ?? [];
      if (multi) {
        return { ...prev, [qId]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [qId]: cur.includes(label) ? [] : [label] };
    });
  };

  const handleSubmit = async (): Promise<void> => {
    const answers = ticket.questions.map((q) => ({
      id: q.id,
      selected: selectedMap[q.id] ?? [],
      custom: (customMap[q.id] ?? "").trim() || undefined,
    }));
    const unanswered = ticket.questions.filter((q) => {
      const picked = selectedMap[q.id] ?? [];
      const custom = (customMap[q.id] ?? "").trim();
      return picked.length === 0 && custom.length === 0;
    });
    if (submitting) return;
    if (unanswered.length > 0) {
      props.onError({
        code: "INCOMPLETE_ANSWERS",
        message: `请完整回答全部 ${ticket.questions.length} 道问题（仍有 ${unanswered.length} 题未填写）`,
      });
      return;
    }
    setSubmitting(true);
    const res = await fetchSuperfish(`/questions/${encodeURIComponent(ticket.ticketId)}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ actorKind: "human", answers }),
    });
    setSubmitting(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: res.message });
      return;
    }
    await props.onAnswered();
  };

  const statusMeta = TICKET_STATUS_META[ticket.status] ?? { label: ticket.status, tone: "neutral" as const };
  const allAnswered =
    ticket.questions.length > 0
    && ticket.questions.every((q) => (selectedMap[q.id]?.length ?? 0) > 0 || (customMap[q.id] ?? "").trim().length > 0);

  return (
    <div
      style={{
        padding: "11px 12px",
        borderRadius: 9,
        background: isHumanRequired ? "var(--sf-danger-soft)" : "var(--sf-surface-subtle)",
        border: `1px solid ${isHumanRequired ? "var(--sf-danger-border)" : "var(--sf-border)"}`,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
          {ticket.streamName && <Badge tone="neutral">{ticket.streamName}</Badge>}
        </div>
        <span style={{ fontSize: 11.5, color: "var(--sf-ink-3)" }}>
          提问者：{ticket.sourceBotName ?? "执行成员"}
          {ticket.leaderBotName ? ` → ${ticket.leaderBotName}` : ""}
        </span>
      </div>

      {ticket.leaderContext && (
        <div style={{ fontSize: 12.5, color: "var(--sf-ink)", background: "var(--sf-surface)", padding: "7px 9px", borderRadius: 7, border: "1px solid var(--sf-border)" }}>
          <strong style={{ fontSize: 12, color: "var(--sf-ink-2)" }}>负责人背景说明：</strong>
          <div>{ticket.leaderContext}</div>
          {ticket.recommendation && (
            <div style={{ marginTop: 4, color: "var(--sf-accent)" }}>建议方案：{ticket.recommendation}</div>
          )}
        </div>
      )}

      {ticket.questions.map((q) => {
        const picked = selectedMap[q.id] ?? [];
        return (
          <div key={q.id} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 13, fontWeight: 600, color: "var(--sf-ink)" }}>
              {q.header ? `【${q.header}】` : ""}
              {q.question}
            </div>
            {isOpen && expandedAnswer && (
              <>
                {q.options && q.options.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {q.options.map((opt) => {
                      const active = picked.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          className={`sf-btn ${active ? "sf-btn-primary" : ""}`}
                          style={{ fontSize: 12 }}
                          onClick={() => toggleOption(q.id, opt.label, q.multiSelect)}
                          title={opt.description}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                )}
                <input
                  className="sf-input"
                  placeholder="输入您的答复或补充要求…"
                  value={customMap[q.id] ?? ""}
                  onChange={(e) => setCustomMap((prev) => ({ ...prev, [q.id]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSubmit();
                    }
                  }}
                />
              </>
            )}
          </div>
        );
      })}

      {isOpen ? (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
          {!isHumanRequired && (
            <button type="button" className="sf-btn" onClick={() => setExpandedAnswer((v) => !v)}>
              {expandedAnswer ? "收起" : "由我直接代答"}
            </button>
          )}
          {expandedAnswer && (
            <button
              type="button"
              className="sf-btn sf-btn-primary"
              disabled={submitting || !allAnswered}
              title={!allAnswered ? "请完整回答全部问题后再提交" : undefined}
              onClick={() => void handleSubmit()}
            >
              {submitting ? "提交中…" : "提交答复并恢复执行"}
            </button>
          )}
        </div>
      ) : (
        ticket.answers && ticket.answers.length > 0 && (
          <div style={{ fontSize: 12, color: "var(--sf-ok)", background: "var(--sf-ok-soft)", padding: "6px 9px", borderRadius: 6 }}>
            已由 {ticket.handledByKind === "human" ? "您（所有者）" : (ticket.leaderBotName ?? "负责人")} 答复：
            {ticket.answers.map((a) => [...a.selected, ...(a.custom ? [a.custom] : [])].join(" / ")).filter(Boolean).join("；")}
          </div>
        )
      )}
    </div>
  );
}
