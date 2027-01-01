/**
 * 推进组/伙伴提问待主人回答卡片区（`src/client/pages/evolution/QuestionTicketsSection.tsx`）。
 *
 * - 真实读取 `GET /superfish/api/questions`，筛选仍处于开放状态的提问票；
 * - 主人可直接点选选项或补充文字，点击「回答并发送」调用真实 `/questions/:id/answer` 解阻塞回传链；
 * - 也可点「转 PM 跟进」调用真实 `/questions/:id/escalate` 交给项目经理裁决；
 * - 没有待答提问时返回 `null`，不占页面空间、不制造空卡片。
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { fetchSuperfish, jsonRequestInit, type QuestionTicketDto } from "../../api.ts";
import { SfButton, SfInput } from "../../components/ui/index.ts";

const OPEN_STATUSES = new Set(["routed_to_leader", "escalated_to_pm", "awaiting_human"]);

interface DraftAnswer {
  readonly selected: readonly string[];
  readonly custom: string;
}

function normalizeTickets(raw: unknown): QuestionTicketDto[] {
  const list = Array.isArray(raw)
    ? raw
    : (raw && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: QuestionTicketDto[] }).items)
      : []);
  return list.filter((t): t is QuestionTicketDto =>
    Boolean(t && typeof t.ticketId === "string" && OPEN_STATUSES.has(t.status)),
  );
}

const QT_STYLES = `
.sf-qt-section {
  margin-bottom: 14px;
  padding: 14px 16px;
  border: 1px solid var(--sf-border, var(--ev-border, #d6e3ec));
  border-radius: 14px;
  background: var(--sf-surface, var(--ev-surface, #ffffff));
  color: var(--sf-ink, var(--ev-ink, #17252e));
  font-size: var(--sf-font-body, 15px);
  line-height: var(--sf-leading-body, 22px);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.sf-qt-section .sf-qt-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.sf-qt-section .sf-qt-title {
  font-size: var(--sf-font-title, 18px);
  font-weight: 600;
  margin: 0;
}
.sf-qt-section .sf-qt-card {
  padding: 12px 14px;
  border-radius: 10px;
  background: var(--sf-surface-subtle, var(--ev-subtle, #f3f8fb));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.sf-qt-section .sf-qt-meta {
  font-size: var(--sf-font-meta, 15px);
  color: var(--sf-ink-2, var(--ev-muted, #4b5e6a));
}
.sf-qt-section .sf-qt-q {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.sf-qt-section .sf-qt-opts {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.sf-qt-section .sf-qt-opt {
  min-height: 36px;
  padding: 5px 12px;
  border-radius: 8px;
  border: 1px solid var(--sf-border, #cfe0eb);
  background: var(--sf-surface, #ffffff);
  color: var(--sf-ink, #17252e);
  font-size: var(--sf-font-body, 15px);
  cursor: pointer;
}
.sf-qt-section .sf-qt-opt[aria-pressed="true"] {
  border-color: var(--sf-accent, #1d6fd6);
  background: var(--sf-accent-soft, rgba(29, 111, 214, 0.10));
  color: var(--sf-accent, #1d6fd6);
  font-weight: 600;
}
.sf-qt-section .sf-qt-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 10px;
  flex-wrap: wrap;
}
.sf-qt-section .sf-qt-note {
  font-size: var(--sf-font-meta, 15px);
  color: var(--sf-accent, #1d6fd6);
}
`;

export function QuestionTicketsSection(props: { readonly isActive?: boolean }): ReactElement | null {
  const isActive = props.isActive !== false;
  const [items, setItems] = useState<readonly QuestionTicketDto[]>([]);
  const [drafts, setDrafts] = useState<Record<string, DraftAnswer>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noteText, setNoteText] = useState<string | null>(null);
  const mountedRef = useRef(true);

  const load = useCallback(async (): Promise<void> => {
    try {
      const res = await fetchSuperfish<unknown>("/questions?limit=100");
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorText(res.message || "提问列表暂时没读到");
        return;
      }
      setItems(normalizeTickets(res.data));
      setErrorText(null);
    } catch {
      if (mountedRef.current) setErrorText("提问列表暂时没读到");
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (isActive) void load();
    return () => {
      mountedRef.current = false;
    };
  }, [isActive, load]);

  if (!isActive || items.length === 0) return null;

  const pick = (ticket: QuestionTicketDto, qid: string, label: string, multi: boolean): void => {
    setDrafts((prev) => {
      const cur = prev[`${ticket.ticketId}:${qid}`] ?? { selected: [], custom: "" };
      const selected = multi
        ? (cur.selected.includes(label) ? cur.selected.filter((v) => v !== label) : [...cur.selected, label])
        : [label];
      return { ...prev, [`${ticket.ticketId}:${qid}`]: { ...cur, selected } };
    });
  };

  const canSubmit = (ticket: QuestionTicketDto): boolean =>
    ticket.questions.every((q) => {
      const d = drafts[`${ticket.ticketId}:${q.id}`];
      return Boolean((d && d.selected.length > 0) || (d && d.custom.trim().length > 0));
    });

  const submitAnswer = async (ticket: QuestionTicketDto): Promise<void> => {
    if (busyId || !canSubmit(ticket)) return;
    setBusyId(ticket.ticketId);
    setErrorText(null);
    setNoteText(null);
    try {
      const answers = ticket.questions.map((q) => {
        const d = drafts[`${ticket.ticketId}:${q.id}`];
        const custom = d?.custom.trim() ?? "";
        return {
          id: q.id,
          selected: [...(d?.selected ?? [])],
          ...(custom ? { custom } : {}),
        };
      });
      const res = await fetchSuperfish(
        `/questions/${encodeURIComponent(ticket.ticketId)}/answer`,
        jsonRequestInit({ answers, actorKind: "human" }),
      );
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorText(res.message || "回答没有提交成功，请再试一次");
        return;
      }
      setItems((prev) => prev.filter((t) => t.ticketId !== ticket.ticketId));
      setNoteText("已发送回答");
    } catch {
      if (mountedRef.current) setErrorText("回答没有提交成功，请再试一次");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  const escalateToPm = async (ticket: QuestionTicketDto): Promise<void> => {
    if (busyId) return;
    setBusyId(ticket.ticketId);
    setErrorText(null);
    setNoteText(null);
    try {
      const res = await fetchSuperfish(
        `/questions/${encodeURIComponent(ticket.ticketId)}/escalate`,
        jsonRequestInit({
          target: "pm",
          leaderContext: ticket.leaderContext || ticket.questions[0]?.question || "",
          ...(ticket.recommendation ? { recommendation: ticket.recommendation } : {}),
          actorKind: "human",
        }),
      );
      if (!mountedRef.current) return;
      if (!res.ok) {
        setErrorText(res.message || "转 PM 没有成功，请再试一次");
        return;
      }
      setItems((prev) => prev.filter((t) => t.ticketId !== ticket.ticketId));
      setNoteText("已转 PM 跟进");
    } catch {
      if (mountedRef.current) setErrorText("转 PM 没有成功，请再试一次");
    } finally {
      if (mountedRef.current) setBusyId(null);
    }
  };

  return (
    <section className="sf-qt-section sf-evolution" aria-label="提问待回答" data-testid="sf-question-tickets">
      <style>{QT_STYLES}</style>
      <div className="sf-qt-head">
        <h3 className="sf-qt-title">提问待回答（{items.length}）</h3>
        {noteText ? <span className="sf-qt-note" role="status">{noteText}</span> : null}
      </div>
      {errorText ? <div role="alert">{errorText}</div> : null}
      {items.map((ticket) => {
        const busy = busyId === ticket.ticketId;
        return (
          <article className="sf-qt-card" key={ticket.ticketId} aria-label="伙伴提问">
            <div className="sf-qt-meta">
              {ticket.sourceBotName || "伙伴"}
              {ticket.projectName ? ` · ${ticket.projectName}` : ""}
            </div>
            {ticket.questions.map((q) => {
              const d = drafts[`${ticket.ticketId}:${q.id}`] ?? { selected: [], custom: "" };
              return (
                <div className="sf-qt-q" key={q.id}>
                  {q.header ? <div className="sf-qt-meta">{q.header}</div> : null}
                  <div>{q.question}</div>
                  {q.options && q.options.length > 0 ? (
                    <div className="sf-qt-opts">
                      {q.options.map((opt) => (
                        <button
                          key={opt.label}
                          type="button"
                          className="sf-qt-opt"
                          aria-pressed={d.selected.includes(opt.label)}
                          disabled={busy}
                          onClick={() => pick(ticket, q.id, opt.label, Boolean(q.multiSelect))}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  <SfInput
                    aria-label="补充回答"
                    placeholder="补充说明（可选）"
                    value={d.custom}
                    disabled={busy}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      setDrafts((prev) => ({
                        ...prev,
                        [`${ticket.ticketId}:${q.id}`]: { ...d, custom: val },
                      }));
                    }}
                  />
                </div>
              );
            })}
            <div className="sf-qt-actions">
              <SfButton
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void escalateToPm(ticket)}
              >
                {busy ? "处理中…" : "转 PM 跟进"}
              </SfButton>
              <SfButton
                variant="primary"
                size="sm"
                data-sf-cap="ticket.answer"
                disabled={busy || !canSubmit(ticket)}
                onClick={() => void submitAnswer(ticket)}
              >
                {busy ? "发送中…" : "回答并发送"}
              </SfButton>
            </div>
          </article>
        );
      })}
    </section>
  );
}

export default QuestionTicketsSection;
