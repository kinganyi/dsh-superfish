import { Glyph, SuperfishBrandMark } from "./components/Icons.tsx";
/**
 * DSH 0.3.0-alpha.1 Native L1 Light Touchpoints (`src/client/l1-slots.tsx`).
 *
 * Registers strictly verified, non-intrusive L1 slots in DSH:
 *  1. `sidebar.panellist.trailing` — quiet dot (collapsed rail) or numeric pill (wide rail) ONLY when the true
 *     pending backlog (`pendingDecisions`, all undecided proposals) is > 0; ready-to-decide stays in the label.
 *  2. `conversation.session.panel.section` — compact SuperFish session context card (theme-safe, resets cleanly on session change).
 *  3. `conversation.chat.assistant-actions` — quiet "好案例" / "反例" tagging feeding `HumanSignalBus`, persisted across virtual list unmounts.
 *  4. `ctx.actionCards` client body for `superfish.decision` — strict `ActionCardResult` verification, full terminal phases, theme-safe inputs.
 */
import { useCallback, useRef, useEffect, useState, type MouseEvent, type ReactNode } from "react";
import { fetchSuperfish, jsonRequestInit, type DecisionProposalDto, type OverviewDto, type SessionDto } from "./api.ts";
import { useFloatingPopover } from "./hooks/useFloatingPopover.ts";
import { usePolling } from "./hooks/usePolling.ts";
import { createEnterHandler } from "./utils/keyboard.ts";

/** Chat slots live outside the console. Stay by the originating action without
 * adding a row to the host's virtualized message or covering the sidebar. */
function SlotError({ message, onDismiss }: { message: string; onDismiss: () => void }): ReactNode {
  const panel = useRef<HTMLSpanElement>(null);
  const anchor = useRef<HTMLElement | null>(null);
  const { coords } = useFloatingPopover({
    open: true, rootRef: anchor, triggerRef: anchor, menuRef: panel, onClose: onDismiss,
    minWidth: 270, minHeight: 44, maxHeight: 155, clampWidthToViewport: true,
  });
  useEffect(() => {
    if (coords && panel.current?.showPopover && !panel.current.matches(":popover-open")) panel.current.showPopover();
  }, [coords]);
  return (
    <span ref={element => { panel.current = element; anchor.current = element?.parentElement ?? null; }}
      popover="manual" style={{
        position: "fixed", inset: "auto", margin: 0, ...coords, boxSizing: "border-box",
        font: "inherit", fontSize: 13, lineHeight: 1.55, color: "CanvasText", background: "Canvas",
        border: "1px solid #df514e80", borderLeft: "3px solid #df514e", borderRadius: 8,
        padding: "9px 33px 9px 12px", overflowWrap: "anywhere", boxShadow: "0 5px 16px #07101c26",
      }}>
      <span role="alert">{message}</span>
      <button type="button" aria-label="关闭提示" onClick={onDismiss}
        style={{ position: "absolute", right: 4, top: 5, border: 0, background: "none", color: "inherit", padding: 5, cursor: "pointer" }}>
        <Glyph name="close" size={15} />
      </button>
    </span>
  );
}

/** In-memory cache backing `SuperfishAssistantCaseTagger` across virtual-list unmounts. */
const taggedCaseMemory = new Map<string, "golden" | "negative">();

function caseTagStorageKey(sessionId: string | undefined, messageId: string): string {
  return `sf:case-tag:${sessionId ?? "default"}:${messageId}`;
}

function readPersistedCaseTag(sessionId: string | undefined, messageId: string | undefined): "golden" | "negative" | null {
  if (!messageId) return null;
  const key = caseTagStorageKey(sessionId, messageId);
  const mem = taggedCaseMemory.get(key);
  if (mem) return mem;
  try {
    if (typeof sessionStorage !== "undefined") {
      const saved = sessionStorage.getItem(key);
      if (saved === "golden" || saved === "negative") {
        taggedCaseMemory.set(key, saved);
        return saved;
      }
    }
  } catch {
    // Ignore storage quota or sandbox restriction
  }
  return null;
}

function writePersistedCaseTag(sessionId: string | undefined, messageId: string, kind: "golden" | "negative"): void {
  const key = caseTagStorageKey(sessionId, messageId);
  taggedCaseMemory.set(key, kind);
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.setItem(key, kind);
    }
  } catch {
    // Ignore storage quota or sandbox restriction
  }
}

function extractTextFromUnknown(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) {
    return val
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && "text" in item && typeof (item as { text?: unknown }).text === "string") {
          return (item as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  return "";
}

/**
 * 1. Sidebar trailing badge: quiet pending-proposal indicator on the SuperFish rail entry.
 *    Shows the true pending total (`pendingDecisions`, falling back to `readyDecisions` for older hosts).
 * Renders null when 0. Collapsed rail (`wide === false`) renders a compact dot so the icon is never obscured.
 */
export function SuperfishSidebarBadge(props: {
  readonly wide?: boolean;
  readonly active?: boolean;
} = {}): ReactNode {
  const [counts, setCounts] = useState<{ readonly pending: number; readonly ready: number }>({
    pending: 0,
    ready: 0,
  });

  usePolling(
    async () => {
      const res = await fetchSuperfish<OverviewDto>("/overview");
      if (res.ok) {
        const ready = res.data.counts.readyDecisions ?? 0;
        const pending = res.data.counts.pendingDecisions ?? ready;
        setCounts((prev) => (prev.pending === pending && prev.ready === ready ? prev : { pending, ready }));
      }
    },
    { enabled: true, intervalMs: 30_000, immediate: true },
  );

  if (counts.pending <= 0) return null;

  const label = `SuperFish 有 ${counts.pending} 条待办提案（其中可立即拍板 ${counts.ready} 条）`;

  if (props.wide === false) {
    return (
      <span
        title={label}
        aria-label={label}
        role="status"
        style={{
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: "#d97706",
          boxShadow: "0 0 0 1.5px rgba(217, 119, 6, 0.25)",
          flexShrink: 0,
        }}
      >
        <span
          style={{
            position: "absolute",
            width: 1,
            height: 1,
            padding: 0,
            margin: -1,
            overflow: "hidden",
            clip: "rect(0, 0, 0, 0)",
            whiteSpace: "nowrap",
            border: 0,
          }}
        >
          {label}
        </span>
      </span>
    );
  }

  return (
    <span
      title={label}
      aria-label={label}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        minWidth: 18,
        height: 18,
        padding: "0 6px",
        borderRadius: 999,
        fontSize: 11,
        fontWeight: 650,
        background: "#a84d22",
        color: "#ffffff",
        lineHeight: 1,
        whiteSpace: "nowrap",
        flexShrink: 0,
      }}
    >
      {counts.pending}
    </span>
  );
}

/**
 * 2. Session Panel Section: compact SuperFish context card in the right-hand Chat session panel.
 * Respects DSH contract: clears stale session state when `sessionId` changes and uses theme-safe contrast.
 */
export function SuperfishSessionPanelSection(props: { readonly sessionId?: string }): ReactNode {
  const [overview, setOverview] = useState<OverviewDto | null>(null);
  const [session, setSession] = useState<SessionDto | null>(null);

  useEffect(() => {
    let active = true;
    // Immediately clear stale session info when switching conversations
    setSession(null);

    const load = async (): Promise<void> => {
      const [oRes, sRes] = await Promise.all([
        fetchSuperfish<OverviewDto>("/overview"),
        fetchSuperfish<readonly SessionDto[]>("/sessions"),
      ]);
      if (!active) return;
      if (oRes.ok) setOverview(oRes.data);
      if (sRes.ok) {
        if (props.sessionId) {
          const matched =
            sRes.data.find((s) => s.sessionId === props.sessionId || s.sessionUid === props.sessionId) ?? null;
          setSession(matched);
        } else {
          setSession(null);
        }
      } else {
        setSession(null);
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [props.sessionId]);

  if (!overview) return null;
  const pendingCount = overview.counts.pendingDecisions ?? overview.counts.readyDecisions ?? 0;
  const readyCount = overview.counts.readyDecisions ?? 0;

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "10px 12px",
        background:"rgba(105,135,146,.07)",
        borderRadius:8,
        fontSize:13,
        lineHeight: 1.5,
        color: "inherit",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <span style={{ display:"inline-flex", gap:5, alignItems:"center" }}><SuperfishBrandMark size={19}/> 绑定主脑</span>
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
      {pendingCount > 0 && (
        <div
          style={{
            marginTop: 2,
            padding: "5px 8px",
            borderRadius: 6,
            background: "rgba(217, 119, 6, 0.14)",
            border: "1px solid rgba(217, 119, 6, 0.36)",
            color: "inherit",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              width: 6.5,
              height: 6.5,
              borderRadius: "50%",
              background: "#f59e0b",
              flexShrink: 0,
            }}
          />
          <span>{pendingCount} 条待办提案（可立即拍板 {readyCount} 条）</span>
        </div>
      )}
    </div>
  );
}

/**
 * 3. Assistant Message Actions: quiet "好案例" / "反例" tagging directly in chat.
 * Uses DSH `data-action-ongoing` so hover-revealed action rows remain visible while saving,
 * remembers tagged state in `sessionStorage` + memory Map, and surfaces real errors on failure.
 */
export function SuperfishAssistantCaseTagger(props: {
  readonly messageId?: string;
  readonly sessionId?: string;
  readonly text?: string;
  readonly content?: unknown;
  readonly title?: string;
  readonly message?: {
    readonly content?: unknown;
    readonly text?: string;
    readonly title?: string;
  };
}): ReactNode {
  const [saving, setSaving] = useState<"golden" | "negative" | null>(null);
  const [tagged, setTagged] = useState<"golden" | "negative" | null>(() =>
    readPersistedCaseTag(props.sessionId, props.messageId),
  );
  const [errMsg, setErrMsg] = useState<string | null>(null);

  useEffect(() => {
    setTagged(readPersistedCaseTag(props.sessionId, props.messageId));
    setErrMsg(null);
  }, [props.sessionId, props.messageId]);

  const resolveContextExcerpt = useCallback(
    (btnEl: HTMLElement | null): { readonly titleHint: string; readonly excerpt: string } => {
      const fromProps =
        (typeof props.text === "string" && props.text.trim())
        || extractTextFromUnknown(props.content)
        || (typeof props.message?.text === "string" && props.message.text.trim())
        || extractTextFromUnknown(props.message?.content)
        || "";
      const titleProp =
        (typeof props.title === "string" && props.title.trim())
        || (typeof props.message?.title === "string" && props.message.title.trim())
        || "";

      let rawText = fromProps;
      if (!rawText && btnEl && typeof btnEl.closest === "function") {
        const container = btnEl.closest("[data-message-id], article, [role='article']");
        if (container) {
          const clonedText = (container.textContent ?? "").replace(/\s+/g, " ").trim();
          if (clonedText.length > 0) {
            rawText = clonedText;
          }
        }
      }

      const compact = rawText.replace(/\s+/g, " ").trim();
      const excerpt = compact
        ? compact.slice(0, 280)
        : `来自会话 ${props.sessionId ?? "当前会话"} 的助手回复（${props.messageId?.slice(0, 12) ?? ""}）`;
      const titleHint = titleProp || (compact ? compact.slice(0, 28) : (props.messageId?.slice(0, 12) ?? ""));
      return { titleHint, excerpt };
    },
    [props.content, props.message, props.messageId, props.sessionId, props.text, props.title],
  );

  const tagMessage = useCallback(
    async (kind: "golden" | "negative", e: MouseEvent<HTMLButtonElement>) => {
      if (!props.messageId || saving) return;
      setSaving(kind);
      setErrMsg(null);
      const { titleHint, excerpt } = resolveContextExcerpt(e.currentTarget);
      const res = await fetchSuperfish<{ readonly signalId: string }>(
        "/evolution/signals/case-tag",
        jsonRequestInit({
          scopeId: "general",
          kind,
          title: kind === "golden" ? `对话好案例：${titleHint}` : `对话反例：${titleHint}`,
          excerpt,
          sessionId: props.sessionId,
          actor: "owner",
        }),
      );
      setSaving(null);
      if (res.ok) {
        writePersistedCaseTag(props.sessionId, props.messageId, kind);
        setTagged(kind);
      } else {
        setErrMsg(res.message || "标注失败，请重试");
      }
    },
    [props.messageId, props.sessionId, resolveContextExcerpt, saving],
  );

  if (!props.messageId) return null;

  if (tagged) {
    return (
      <span
        style={{
          fontSize: 13,
          display:"inline-flex", gap:4, alignItems:"center", borderRadius:5, background:"rgba(7,154,128,.09)",
          padding: "2px 6px",
          color: "inherit",
        }}
      >
        <Glyph name="evolution" size={14}/>{tagged === "golden" ? "已记为好案例" : "已记为反例"}
      </span>
    );
  }

  return (
    <span
      data-action-ongoing={saving || errMsg ? "true" : undefined}
      style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "inherit" }}
    >
      <button
        type="button"
        disabled={saving !== null}
        onClick={(e) => void tagMessage("golden", e)}
        title="将此回答静默沉淀为好案例，供后续自动对照"
        style={{
          fontSize: 13,
          padding: "2px 7px", minWidth: 85, justifyContent: "center",
          borderRadius: 6,
          border:"1px solid rgba(122,141,150,.25)", display:"inline-flex", alignItems:"center", gap:4,
          background: "transparent",
          color: "inherit",
          opacity: saving === "golden" ? 0.5 : 0.78,
          cursor: saving !== null ? "not-allowed" : "pointer",
        }}
      >
        <Glyph name="evolution" size={13}/>{saving === "golden" ? "记录中…" : "好案例"}
      </button>
      <button
        type="button"
        disabled={saving !== null}
        onClick={(e) => void tagMessage("negative", e)}
        title="将此回答静默记为反例，避免以后再犯"
        style={{
          fontSize: 13,
          padding: "2px 7px", minWidth: 85, justifyContent: "center",
          borderRadius: 6,
          border:"1px solid rgba(122,141,150,.25)", display:"inline-flex", alignItems:"center", gap:4,
          background: "transparent",
          color: "inherit",
          opacity: saving === "negative" ? 0.5 : 0.78,
          cursor: saving !== null ? "not-allowed" : "pointer",
        }}
      >
        <Glyph name="branch" size={13}/>{saving === "negative" ? "记录中…" : "反例"}
      </button>
      {errMsg && <SlotError message={"标注失败：" + errMsg} onDismiss={() => setErrMsg(null)} />}
    </span>
  );
}

/**
 * 4. Client Action Card Body for `superfish.decision`:
 * Lets the user Adopt, Inline-Edit-then-Adopt, Reject-with-Reason, or Snooze directly inside chat!
 */
export interface ActionCardResultLike {
  readonly status: "settled" | "accepted" | "refused" | "unconfirmed";
  readonly reason?: string;
  readonly decision?: unknown;
}

export interface ActionCardBodyProps {
  readonly proposal: {
    readonly cardId: string;
    readonly action: string;
    readonly title: string;
    readonly brief: string;
    readonly details: Record<string, unknown>;
  };
  readonly decision?: { readonly phase?: string } | undefined;
  readonly sessionId?: string;
  readonly summary?: ReactNode;
  readonly fallback?: ReactNode;
  readonly act: (
    verb: string,
    payload?: Record<string, unknown>,
  ) => Promise<ActionCardResultLike | undefined>;
}

function isSuccessfulActionResult(res: ActionCardResultLike | undefined): boolean {
  return Boolean(res && (res.status === "settled" || res.status === "accepted"));
}

const L1_INPUT_STYLE = {
  padding: "6px 8px",
  borderRadius: 6,
  border: "1px solid rgba(128, 128, 128, 0.38)",
  background: "transparent",
  color: "inherit",
  fontSize: 13,
  fontFamily:"inherit", minWidth:0,
} as const;

const L1_BTN_STYLE = {
  padding: "5px 10px",
  borderRadius: 6,
  border: "1px solid rgba(128, 128, 128, 0.35)",
  background: "rgba(128, 128, 128, 0.12)",
  color: "inherit",
  fontSize: 13,
  cursor: "pointer",
} as const;

const L1_PRIMARY_BTN_STYLE = {
  padding: "5px 11px",
  borderRadius: 6,
  border: "1px solid #00746e",
  background: "#00746e",
  color: "#ffffff",
  fontSize: 13,
  fontWeight: 600,
  cursor: "pointer",
} as const;

export function SuperfishDecisionCardBody(props: ActionCardBodyProps): ReactNode {
  const proposalId = typeof props.proposal.details?.proposalId === "string" ? props.proposal.details.proposalId : "";
  const [live, setLive] = useState<DecisionProposalDto | null>(null);
  const [editing, setEditing] = useState(false);
  const dirty = useRef(false);
  const [title, setTitle] = useState(props.proposal.title);
  const [body, setBody] = useState(props.proposal.brief);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [doneText, setDoneText] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    setTitle(props.proposal.title);
    setBody(props.proposal.brief);
    dirty.current = false;
    setReason("");
    setEditing(false);
    setRejecting(false);
    setLive(null);
    setActionError(null);
    setDoneText(null);
  }, [props.proposal.cardId, props.proposal.title, props.proposal.brief]);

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
        if (dirty.current) return;
        setTitle(found.title);
        setBody(found.body);
      }
    });
    return () => {
      active = false;
    };
  }, [proposalId]);

  // Missing proposalId -> delegate cleanly to DSH fallback body when provided
  if (!proposalId && props.fallback !== undefined) {
    return props.fallback;
  }

  const phase = props.decision?.phase;
  const terminalLabel =
    doneText
    ?? (phase === "adopted"
      ? "已采纳并同步到 SuperFish 共享大脑。"
      : phase === "rejected"
        ? "已拒绝，系统已记录反例。"
        : phase === "dismissed"
          ? "已忽略此提案卡片。"
          : phase === "snoozed"
            ? "已暂缓处理，稍后再在合适时机提醒。"
            : null);

  if (terminalLabel !== null) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 6, padding: "6px 2px", fontSize: 13, color: "inherit" }}>
        {props.summary && <div>{props.summary}</div>}
        <div role="status" style={{ opacity: 0.85 }}>{terminalLabel}</div>
      </div>
    );
  }

  const runVerb = async (verb: string, payload?: Record<string, unknown>, message?: string): Promise<void> => {
    setBusy(true);
    setActionError(null);
    try {
      const res = await props.act(verb, payload);
      if (isSuccessfulActionResult(res)) {
        setDoneText(message ?? "已处理");
        setEditing(false);
        setRejecting(false);
      } else {
        const failReason =
          res && typeof res.reason === "string" && res.reason.trim().length > 0
            ? res.reason.trim()
            : "操作未能确认，请重试或前往 SuperFish 控制台处理";
        setActionError(failReason);
      }
    } catch (err) {
      setActionError(err instanceof Error && err.message ? err.message : "操作未能确认，请重试或前往 SuperFish 控制台处理");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "6px 2px", fontSize: 13, color: "inherit" }}>
      {props.summary && <div>{props.summary}</div>}

      {live?.storyCard.originStory && (
        <div style={{ fontSize: 12, opacity: .82, borderLeft:"2px solid #189d97", paddingLeft:9 }}>来源 · {live.storyCard.originStory}</div>
      )}
      {live?.storyCard.coldStartNote && (
        <div
          style={{
            fontSize: 13,
            padding: "6px 8px",
            borderRadius: 6,
            background: "rgba(217, 119, 6, 0.14)",
            border: "1px solid rgba(217, 119, 6, 0.36)",
            color: "inherit",
          }}
        >
          {live.storyCard.coldStartNote}
        </div>
      )}

      {actionError && <SlotError message={"操作未完成：" + actionError} onDismiss={() => setActionError(null)} />}

      {editing ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <input
            value={title}
            aria-label="经验标题" onChange={(e) => {dirty.current=true;setTitle(e.target.value);}}
            placeholder="经验标题"
            style={L1_INPUT_STYLE}
          />
          <textarea
            rows={4}
            value={body}
            aria-label="经验正文" onChange={(e) => {dirty.current=true;setBody(e.target.value);}}
            placeholder="经验正文"
            style={L1_INPUT_STYLE}
          />
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              disabled={busy || !title.trim() || !body.trim()}
              onClick={() =>
                void runVerb("edit_adopt", { title, body }, "已按您的修订采纳上线，并静默记录您的偏好。")
              }
              style={{ ...L1_PRIMARY_BTN_STYLE, opacity: busy ? 0.6 : 1 }}
            >
              {busy ? "提交中…" : "保存修订并采纳"}
            </button>
            <button type="button" disabled={busy} onClick={() => {setEditing(false);dirty.current=false;setTitle(live?.title??props.proposal.title);setBody(live?.body??props.proposal.brief);}} style={L1_BTN_STYLE}>
              取消
            </button>
          </div>
        </div>
      ) : (!props.summary || (live && live.body && live.body !== props.proposal.brief)) ? (
        <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.55 }}>{body}</div>
      ) : null}

      {rejecting && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <input
            aria-label="拒绝理由"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={createEnterHandler(
              () => void runVerb("reject", { reason }, "已拒绝并沉淀为反例。"),
              { guard: () => !busy },
            )}
            placeholder="一句话说明原因（静默沉淀为反例）"
            style={{ ...L1_INPUT_STYLE, flex: 1, minWidth: 160 }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("reject", { reason }, "已拒绝并沉淀为反例。")}
            style={{...L1_PRIMARY_BTN_STYLE, background:"#b93931",borderColor:"#b93931"}}
          >
            {busy ? "提交中…" : "确认拒绝"}
          </button>
          <button type="button" disabled={busy} onClick={() => setRejecting(false)} style={L1_BTN_STYLE}>
            取消
          </button>
        </div>
      )}

      {!editing && !rejecting && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", paddingTop: 2 }}>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("adopt", undefined, "已采纳上线。")}
            style={{ ...L1_PRIMARY_BTN_STYLE, opacity: busy ? 0.6 : 1 }}
          >
            {busy ? "处理中…" : "采纳上线"}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setActionError(null);
              setEditing(true);
            }}
            style={L1_BTN_STYLE}
          >
            修改后采纳
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runVerb("snooze", undefined, "已暂缓处理。")}
            style={L1_BTN_STYLE}
          >
            先放着
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setActionError(null);
              setRejecting(true);
            }}
            style={L1_BTN_STYLE}
          >
            不采纳
          </button>
        </div>
      )}
    </div>
  );
}
