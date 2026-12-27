/**
 * Message-level forwarding entry: `conversation.chat.assistant-actions` and
 * `conversation.chat.user-actions` only receive `{ messageId }` (+ standard props).
 *
 * We read the exact message text from the host's own Chat snapshot (`useChat`) first, and
 * fall back to the rendered message node's text. When neither yields text we show a clear
 * Chinese notice and do NOT open the dialog or send anything.
 */
import { useRef, useState, type ReactElement } from "react";
import { ForwardDialog } from "../forward/ForwardDialog.tsx";
import { forwardTargetsNotice, useForwardTargets } from "./useForwardTargets.ts";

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

/**
 * Extract the message text from a host Chat snapshot (`ChatSnapshot.nodes.values()`). The
 * shapes are the rc.1 `ChatConversationViewNode` layouts: user message data has `messageId`
 * + `content`; an assistant step has `data.finalNode.messageId` + `blocks`.
 */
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

/** Fallback: the message node that contains this action button. */
export function readMessageTextFromElement(element: Element | null): string {
  try {
    if (!element || typeof element.closest !== "function") return "";
    const host = element.closest("[data-chat-node-key], [data-message-id], article, [role='article']");
    if (!host) return "";
    // Prefer the host's own text-interaction source containers (the real message prose).
    const sources = typeof host.querySelectorAll === "function"
      ? Array.from(host.querySelectorAll("[data-text-interaction-source]"))
      : [];
    const sourceText = sources.map((node) => (node.textContent ?? "").replace(/\s+/g, " ").trim()).filter(Boolean).join(" ");
    if (sourceText) return sourceText;
    // Fallback: clone the node, then strip buttons / timestamps / meta / our own toolbar so
    // the forwarded body never picks up "17:05 转发" noise (Y3).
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
  const targets = useForwardTargets(props.sessionId, open);

  if (!messageId) return null;

  const handleClick = (event?: { stopPropagation?: () => void }): void => {
    event?.stopPropagation?.();
    const fromChat = liveText.trim();
    const text = fromChat || readMessageTextFromElement(buttonRef.current);
    if (!text) {
      setNotice("没能读到这条消息的原文，请先选中文字再用「转发这段」");
      return;
    }
    setNotice(null);
    setSelectedText(text);
    setOpen(true);
  };

  return (
    <span data-testid={`message-forward-${props.role}`} className={props.className} style={{ fontSize: 15, display: "inline-flex", alignItems: "center", gap: 4 }}>
      <button
        ref={buttonRef}
        type="button"
        data-testid={`message-forward-${props.role}-button`}
        title="转给伙伴、另一个会话或生成转达卡"
        onClick={(event) => handleClick(event)}
        style={{ fontSize: 15, padding: "2px 8px", cursor: "pointer", background: "transparent", border: "1px solid rgba(128,128,128,.3)", borderRadius: 6, color: "inherit" }}
      >
        转发
      </button>
      {notice ? (
        <span data-testid={`message-forward-${props.role}-notice`} role="status" style={{ fontSize: 15, color: "#b91c1c" }}>
          {notice}
        </span>
      ) : null}
      <ForwardDialog
        open={open}
        selectedText={selectedText}
        sourceLabel={props.role === "assistant" ? "当前会话 · 助手回复" : "当前会话 · 我的消息"}
        sourceSessionUid={targets.sessionUid ?? undefined}
        apiBase={props.apiBase}
        peers={targets.peers}
        targetsNotice={forwardTargetsNotice(targets)}
        onClose={() => setOpen(false)}
        onDone={() => setOpen(false)}
      />
    </span>
  );
}

export function AssistantMessageForwardAction(props: MessageForwardActionProps): ReactElement | null {
  return <MessageForwardAction {...props} role="assistant" />;
}

export function UserMessageForwardAction(props: MessageForwardActionProps): ReactElement | null {
  return <MessageForwardAction {...props} role="user" />;
}
