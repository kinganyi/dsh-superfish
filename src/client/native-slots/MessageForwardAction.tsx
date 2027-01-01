/**
 * Message-level forwarding entry（消息底部「转发消息」官方图标按钮）:
 * `conversation.chat.assistant-actions` and `conversation.chat.user-actions`.
 *
 * 按 IN-2026-12-28-014「让用户以为这是官方的」准则：渲染与宿主官方消息操作行（复制/点赞）完全同尺寸的
 * 图标按钮（28×28、16px 官方 share-outline 字形、--dsw-alias-label-tertiary 色、hover 用
 * --dsw-alias-interactive-bg-hover），悬停提示「转发消息」；点击打开「转到会话」弹窗（SessionForwardDialog）。
 */
import { useRef, useState, type ReactElement } from "react";
import { SessionForwardDialog } from "../forward/SessionForwardDialog.tsx";

export type MessageForwardRole = "assistant" | "user";

export interface MessageForwardActionProps {
  readonly messageId?: string;
  readonly sessionId?: string;
  readonly apiBase?: string;
  readonly className?: string;
  readonly useChat?: (selector: (snapshot: unknown) => unknown) => unknown;
}

function blockText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!value || typeof value !== "object") return "";
  const block = value as Record<string, unknown>;
  const text = block.text;
  if (typeof text !== "string") return "";
  const kind = block.kind ?? block.type;
  return kind === "text" ? text : "";
}

function blocksToText(blocks: unknown): string {
  if (typeof blocks === "string") return blocks;
  if (!Array.isArray(blocks)) return "";
  const parts: string[] = [];
  for (const block of blocks) {
    const text = blockText(block);
    if (text.trim().length > 0) parts.push(text);
  }
  return parts.join("\n").trim();
}

export function readMessageTextFromChatSnapshot(
  snapshot: unknown,
  messageId: string,
  role: MessageForwardRole,
): string {
  try {
    if (!messageId || !snapshot || typeof snapshot !== "object") return "";
    const nodesStore = (snapshot as { nodes?: unknown }).nodes;
    let nodes: readonly unknown[] = [];
    if (nodesStore && typeof nodesStore === "object" && typeof (nodesStore as { values?: unknown }).values === "function") {
      nodes = (nodesStore as { values: () => unknown[] }).values();
    } else if (Array.isArray(nodesStore)) {
      nodes = nodesStore;
    }
    for (const node of nodes) {
      if (!node || typeof node !== "object") continue;
      const record = node as Record<string, unknown>;
      const data = record.data && typeof record.data === "object" ? (record.data as Record<string, unknown>) : null;
      if (!data) continue;
      if (role === "user" && record.kind === "user" && data.messageId === messageId) {
        return blocksToText(data.content);
      }
      if (role === "assistant" && record.kind === "assistant-step") {
        const finalNode = data.finalNode && typeof data.finalNode === "object"
          ? (data.finalNode as Record<string, unknown>)
          : null;
        if (finalNode && finalNode.messageId === messageId) {
          const text = blocksToText(finalNode.blocks);
          if (text) return text;
        }
        if (data.messageId === messageId) {
          const text = blocksToText(data.blocks);
          if (text) return text;
        }
      }
    }
  } catch {
    return "";
  }
  return "";
}

export function readMessageTextFromElement(element: Element | null): string {
  try {
    if (!element || typeof element.closest !== "function") return "";
    const host = element.closest("[data-chat-node-key], [data-message-id], article, [role='article']");
    if (!host) return "";
    const sources = typeof host.querySelectorAll === "function"
      ? Array.from(host.querySelectorAll("[data-text-interaction-source]"))
      : [];
    const sourceText = sources.map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
    if (sourceText) return sourceText;
    let clone: Element | null = null;
    try {
      clone = host.cloneNode(true) as Element;
    } catch {
      clone = null;
    }
    if (clone && typeof clone.querySelectorAll === "function") {
      for (const child of Array.from(clone.querySelectorAll("*"))) {
        const tag = child.tagName.toLowerCase();
        const cls = (child.getAttribute("class") ?? "").toLowerCase();
        const testId = child.getAttribute("data-testid") ?? "";
        if (
          tag === "button" || tag === "time"
          || child.getAttribute("role") === "button" || child.hasAttribute("datetime")
          || /time|meta|action/.test(cls)
          || testId.startsWith("message-forward-")
        ) {
          child.remove();
        }
      }
    }
    return ((clone ?? host).textContent ?? "").replace(/\s+/g, " ").trim();
  } catch {
    return "";
  }
}

function useChatMessageText(
  useChat: MessageForwardActionProps["useChat"],
  messageId: string,
  role: MessageForwardRole,
): string {
  try {
    if (typeof useChat !== "function" || !messageId) return "";
    const value = useChat((snapshot: unknown) => readMessageTextFromChatSnapshot(snapshot, messageId, role));
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

export function MessageForwardAction(props: MessageForwardActionProps & { readonly role: MessageForwardRole }): ReactElement | null {
  const messageId = typeof props.messageId === "string" ? props.messageId : "";
  const liveText = useChatMessageText(props.useChat, messageId, props.role);
  const [open, setOpen] = useState(false);
  const [selectedText, setSelectedText] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);

  if (!messageId) return null;

  const handleClick = (event: { stopPropagation?: () => void }): void => {
    event?.stopPropagation?.();
    const text = liveText.trim() || readMessageTextFromElement(buttonRef.current);
    if (!text) {
      setNotice("没能读到这条消息的原文，请先选中文字再试");
      return;
    }
    setNotice(null);
    setSelectedText(text);
    setOpen(true);
  };

  return (
    <>
      <style>{`.sf-msg-fwd-action{display:inline-flex;align-items:center;justify-content:center;width:calc(28px + var(--dsh-content-font-delta, 0px));height:calc(28px + var(--dsh-content-font-delta, 0px));padding:6px;border:none;border-radius:var(--dsw-radius-sm, 6px);background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer;box-sizing:border-box;}.sf-msg-fwd-action svg{flex:none;width:calc(16px + var(--dsh-content-font-delta, 0px));height:calc(16px + var(--dsh-content-font-delta, 0px));}@media (hover: hover){.sf-msg-fwd-action:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);}}`}</style>
      <button
        ref={buttonRef}
        type="button"
        className={`sf-msg-fwd-action${props.className ? " " + props.className : ""}`}
        data-testid={`message-forward-${props.role}-button`}
        aria-label="转发消息"
        title="转发消息"
        onClick={(e) => handleClick(e)}
      >
        <svg viewBox="0 0 16 16" fill="none" strokeWidth={1.2} aria-hidden="true">
          <path vectorEffect="non-scaling-stroke" strokeLinejoin="round" d="M14.1256 7.58723C14.3483 7.81942 14.3482 8.18589 14.1254 8.41799L8.6646 14.1077C8.53985 14.2377 8.32031 14.1494 8.32031 13.9692L8.32035 10.2039C8.32035 10.1943 8.31534 10.1864 8.30592 10.1849C8.08306 10.148 5.30067 9.7729 1.50993 13.2904C1.49711 13.3023 1.47561 13.2943 1.4757 13.2768C1.49273 9.87168 3.42001 5.07166 8.29999 5.05835C8.31103 5.05832 8.32035 5.04937 8.32035 5.03832L8.32031 2.03109C8.32031 1.85088 8.53993 1.76259 8.66466 1.89266L14.1256 7.58723Z" stroke="currentColor" />
        </svg>
      </button>
      {notice ? (
        <span data-testid={`message-forward-${props.role}-notice`} role="status" style={{ fontSize: "var(--dsh-content-font-size-secondary, 13px)", color: "var(--dsw-alias-state-error-primary)" }}>
          {notice}
        </span>
      ) : null}
      <SessionForwardDialog
        open={open}
        selectedText={selectedText}
        sourceLabel={props.role === "assistant" ? "当前会话 · 助手回复" : "当前会话 · 我的消息"}
        currentHostSessionId={props.sessionId ?? null}
        apiBase={props.apiBase}
        onClose={() => setOpen(false)}
      />
    </>
  );
}

export function AssistantMessageForwardAction(props: MessageForwardActionProps): ReactElement | null {
  return <MessageForwardAction {...props} role="assistant" />;
}

export function UserMessageForwardAction(props: MessageForwardActionProps): ReactElement | null {
  return <MessageForwardAction {...props} role="user" />;
}
