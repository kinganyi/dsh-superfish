/**
 * DSH 0.3.0-alpha.1 Native L1 Light Touchpoints (`src/client/l1-slots.tsx`).
 *
 * Registers strictly verified, non-intrusive L1 slots in DSH:
 *  1. `sidebar.panellist.trailing` — quiet numeric badge ONLY when `readyDecisions > 0`.
 *  2. `conversation.session.panel.section` — compact SuperFish session context card (auto-hides if empty).
 *  3. `conversation.chat.assistant-actions` — quiet "好案例" / "反例" tagging feeding `HumanSignalBus`.
 *  4. `ctx.actionCards` client body for `superfish.decision` — inline edit-then-adopt Story Card in chat!
 */
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { fetchSuperfish, type DecisionProposalDto, type OverviewDto, type SessionDto } from "./api.ts";

/**
 * 1. Sidebar trailing badge: quiet ready-decision count on the SuperFish rail entry.
 * Renders null when 0 so the rail stays visually calm.
 */
export function SuperfishSidebarBadge(): ReactNode {
  const [count, setCount] = useState<number>(0);

  useEffect(() => {
    let active = true;
    const poll = async (): Promise<void> => {
      if (typeof document !== "undefined" && document.hidden) return;
      const res = await fetchSuperfish<OverviewDto>("/overview");
      if (active && res.ok) {
        setCount(res.data.counts.readyDecisions);
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);

  if (count <= 0) return null;
  return (
    <span
      title={`SuperFish 有 ${count} 条已就绪待拍板决策`}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        minWidth: 18,
        height: 18,
        padding: "0 5px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 600,
        background: "#d97706",
        color: "#ffffff",
        lineHeight: 1,
      }}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/**
 * 2. Session Panel Section: compact SuperFish context card in the right-hand Chat session panel.
 * Respects DSH contract: returns null when there is nothing meaningful to show.
 */
export function SuperfishSessionPanelSection(props: { readonly sessionId?: string }): ReactNode {
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [session, setSession] = useState<SessionDto | null>(null);

  useEffect(() => {
    let active = true;
    const load = async (): Promise<void> => {
      const [oRes, sRes] = await Promise.all([
        fetchSuperfish<OverviewDto>("/overview"),
        fetchSuperfish<readonly SessionDto[]>("/sessions"),
      ]);
      if (!active) return;
      if (oRes.ok) setOverview(oRes.data);
      if (sRes.ok && props.sessionId) {
        const matched = sRes.data.find((s) => s.sessionId === props.sessionId || s.sessionUid === props.sessionId) ?? null;
        setSession(matched);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [props.sessionId]);

  if (!overview) return null;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "6px 8px",
        fontSize: 12,
        lineHeight: 1.5,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ opacity: 0.72 }}>绑定主脑</span>
        <strong>{session?.botName ?? overview.flagshipBot?.name ?? "超级肥鱼"}</strong>
      </div>
      {session?.projectKey && (
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <span style={{ opacity: 0.72 }}>所属项目</span>
          <span>{session.projectKey}</span>
        </div>
      )}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ opacity: 0.72 }}>共享知识</span>
        <span>{overview.counts.memories} 记忆 · {overview.counts.vaultDocs} 文档</span>
      </div>
      {overview.counts.readyDecisions > 0 && (
        <div
          style={{
            marginTop: 2,
            padding: "4px 8px",
            borderRadius: 6,
            background: "rgba(217, 119, 6, 0.14)",
            color: "#b45309",
            fontWeight: 500,
          }}
        >
          有 {overview.counts.readyDecisions} 条经验已就绪，待您拍板
        </div>
      )}
    </div>
  );
}

/**
 * 3. Assistant Message Actions: quiet "好案例" / "反例" tagging directly in chat.
 * Uses DSH `data-action-ongoing` so hover-revealed action rows remain visible while saving.
 */
export function SuperfishAssistantCaseTagger(props: {
  readonly messageId?: string;
  readonly sessionId?: string;
}): ReactNode {
  const [saving, setSaving] = useState<"golden" | "negative" | null>(null);
  const [tagged, setTagged] = useState<"golden" | "negative" | null>(null);

  const tagMessage = useCallback(
    async (kind: "golden" | "negative") => {
      if (!props.messageId || saving) return;
      setSaving(kind);
      const res = await fetchSuperfish<{ readonly signalId: string }>("/evolution/signals/case-tag", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scopeId: "general",
          kind,
          title: kind === "golden" ? `对话好案例 (${props.messageId.slice(0, 12)})` : `对话反例 (${props.messageId.slice(0, 12)})`,
          excerpt: `来自会话 ${props.sessionId ?? "unknown"} 消息 ${props.messageId}`,
          sessionId: props.sessionId,
          actor: "owner",
        }),
      });
      setSaving(null);
      if (res.ok) setTagged(kind);
    },
    [props.messageId, props.sessionId, saving],
  );

  if (!props.messageId) return null;

  if (tagged) {
    return (
      <span
        style={{
          fontSize: 11.5,
          opacity: 0.8,
          padding: "2px 6px",
        }}
      >
        {tagged === "golden" ? "✓ 已记为好案例" : "✓ 已记为反例"}
      </span>
    );
  }

  return (
    <span
      data-action-ongoing={saving ? "true" : undefined}
      style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
    >
      <button
        type="button"
        disabled={saving !== null}
        onClick={() => void tagMessage("golden")}
        title="将此回答静默沉淀为好案例，供后续自动对照"
        style={{
          fontSize: 11.5,
          padding: "2px 7px",
          borderRadius: 6,
          border: "1px solid currentColor",
          background: "transparent",
          color: "inherit",
          opacity: saving === "golden" ? 0.5 : 0.72,
          cursor: "pointer",
        }}
      >
        {saving === "golden" ? "记录中…" : "好案例"}
      </button>
      <button
        type="button"
        disabled={saving !== null}
        onClick={() => void tagMessage("negative")}
        title="将此回答静默记为反例，避免以后再犯"
        style={{
          fontSize: 11.5,
          padding: "2px 7px",
          borderRadius: 6,
          border: "1px solid currentColor",
          background: "transparent",
          color: "inherit",
          opacity: saving === "negative" ? 0.5 : 0.72,
          cursor: "pointer",
        }}
      >
        {saving === "negative" ? "记录中…" : "反例"}
      </button>
    </span>
  );
}

/**
 * 4. Client Action Card Body for `superfish.decision`:
 * Lets the user Adopt, Inline-Edit-then-Adopt, Reject-with-Reason, or Snooze directly inside chat!
 */
export interface ActionCardBodyProps {
  readonly proposal: {
    readonly cardId: string;
    readonly action: string;
    readonly title: string;
    readonly brief: string;
    readonly details: Record<string, unknown>;
  };
  readonly decision?: { readonly phase?: string } | undefined;
  readonly act: (verb: string, payload?: Record<string, unknown>) => Promise<unknown>;
}

export function SuperfishDecisionCardBody(props: ActionCardBodyProps): ReactNode {
  const proposalId = typeof props.proposal.details.proposalId === "string" ? props.proposal.details.proposalId : "";
  const [live, setLive] = useState<DecisionProposalDto | null>(null);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(props.proposal.title);
  const [body, setBody] = useState(props.proposal.brief);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [doneText, setDoneText] = useState<string | null>(null);

  useEffect(() => {
    if (!proposalId) return;
    let active = true;
    void fetchSuperfish<{ readonly ready: readonly DecisionProposalDto[]; readonly brewing: readonly DecisionProposalDto[] }>(
      "/evolution/inbox",
    ).then((res) => {
      if (!active || !res.ok) return;
      const found = [...res.data.ready, ...res.data.brewing].find((p) => p.proposalId === proposalId) ?? null;
      if (found) {
        setLive(found);
        setTitle(found.title);
        setBody(found.body);
      }
    });
    return () => {
      active = false;
    };
  }, [proposalId]);

  const phase = props.decision?.phase;
  if (phase === "adopted" || phase === "rejected" || doneText) {
    return (
      <div style={{ padding: "8px 10px", fontSize: 12.5, opacity: 0.85 }}>
        {doneText ?? (phase === "adopted" ? "✓ 已采纳并同步到 SuperFish 共享大脑。" : "已拒绝，系统已记录反例。")}
      </div>
    );
  }

  const runVerb = async (verb: string, payload?: Record<string, unknown>, message?: string): Promise<void> => {
    setBusy(true);
    try {
      await props.act(verb, payload);
      setDoneText(message ?? "已处理");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "6px 2px", fontSize: 13 }}>
      {live?.storyCard.originStory && (
        <div style={{ fontSize: 12, opacity: 0.78 }}>{live.storyCard.originStory}</div>
      )}
      {live?.storyCard.coldStartNote && (
        <div style={{ fontSize: 12, padding: "6px 8px", borderRadius: 6, background: "rgba(217,119,6,0.12)" }}>
          {live.storyCard.coldStartNote}
        </div>
      )}

      {editing ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid rgba(128,128,128,0.35)", fontSize: 13 }}
          />
          <textarea
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            style={{ padding: "6px 8px", borderRadius: 6, border: "1px solid rgba(128,128,128,0.35)", fontSize: 13 }}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                void runVerb("edit_adopt", { title, body }, "✓ 已按您的修订采纳上线，并静默记住您的偏好。")
              }
              style={{ padding: "5px 10px", borderRadius: 6, cursor: "pointer" }}
            >
              保存修订并采纳
            </button>
            <button type="button" onClick={() => setEditing(false)} style={{ padding: "5px 10px", borderRadius: 6 }}>
              取消
            </button>
          </div>
        </div>
      ) : (
        <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.55 }}>{body}</div>
      )}

      {rejecting && (
        <div style={{ display: "flex", gap: 6 }}>
          <input
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="一句话说明原因（静默沉淀为反例）"
            style={{ flex: 1, padding: "5px 8px", borderRadius: 6, border: "1px solid rgba(128,128,128,0.35)" }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("reject", { reason }, "已拒绝并沉淀为反例。")}
            style={{ padding: "5px 10px", borderRadius: 6 }}
          >
            确认拒绝
          </button>
        </div>
      )}

      {!editing && !rejecting && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("adopt", undefined, "✓ 已采纳上线。")}
            style={{ padding: "5px 11px", borderRadius: 6, fontWeight: 600, cursor: "pointer" }}
          >
            采纳上线
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setEditing(true)}
            style={{ padding: "5px 10px", borderRadius: 6, cursor: "pointer" }}
          >
            改几句再采纳
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("snooze", undefined, "已暂缓处理。")}
            style={{ padding: "5px 10px", borderRadius: 6, cursor: "pointer" }}
          >
            先放着
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => setRejecting(true)}
            style={{ padding: "5px 10px", borderRadius: 6, cursor: "pointer" }}
          >
            不采纳
          </button>
        </div>
      )}
    </div>
  );
}
