/**
 * 「超级肥鱼 · 日常总控」页（`src/client/home/DailyHome.tsx`）。
 *
 * - 对话使用 SuperFish 自带的 `/v3/home/chat` 独立连续对话与 `sf_os_main_messages` 历史；
 * - 工具调用以行内授权卡呈现，主人点「允许这一次」后依次走授权确认与真实执行；
 * - 顶部仅一行轻量工具条：状态字 + 「设置」+ 刷新按钮；舞台固定待机视频。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import { SfTextarea } from "../components/ui/index.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { SheHomeStage } from "./SheHomeStage.tsx";
import { RefreshIcon, SendIcon } from "./homeIcons.tsx";
import { HOME_COPY } from "./homeModel.ts";
import {
  useOneSelfChat,
  type OneSelfChatMessage,
  type OneSelfInlineGrantCard,
} from "./useOneSelfChat.ts";

export interface DailyFocusSignal {
  readonly target: "inbox" | "chat";
  readonly seq: number;
}

export interface DailyHomeProps {
  readonly isActive: boolean;
  readonly focusSignal?: DailyFocusSignal | null;
  readonly onOpenSettings?: () => void;
  /** @deprecated 日常总控已移除审批列表；仅保留字段兼容旧类型引用。 */
  readonly onInspectProposal?: (proposalId: string) => void;
}

function formatClock(createdAt: string): string {
  if (!createdAt) return "";
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return "";
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function cardStateLabel(card: OneSelfInlineGrantCard, busy: boolean): string {
  if (busy || card.status === "executing") return HOME_COPY.grantExecuting;
  switch (card.status) {
    case "pending": return HOME_COPY.grantStatePending;
    case "approved": return card.statusLabel || "已批准，尚未执行";
    case "executed": return HOME_COPY.grantStateExecuted;
    case "denied": return HOME_COPY.grantStateDenied;
    case "failed":
    case "interrupted": return HOME_COPY.grantStateFailed;
    default: return card.statusLabel || HOME_COPY.grantStatePending;
  }
}

function cardBadgeTone(card: OneSelfInlineGrantCard, busy: boolean): string {
  if (busy || card.status === "executing" || card.status === "approved") return "executing";
  if (card.status === "executed") return "executed";
  if (card.status === "denied") return "denied";
  if (card.status === "failed" || card.status === "interrupted") return "failed";
  return "pending";
}

function formatGrantArgs(targetDesc: string): string {
  if (!targetDesc) return "";
  try {
    const parsed: unknown = JSON.parse(targetDesc);
    const formatted = JSON.stringify(parsed, null, 2);
    return typeof formatted === "string" ? formatted : targetDesc;
  } catch {
    return targetDesc;
  }
}

interface InlineGrantCardViewProps {
  readonly card: OneSelfInlineGrantCard;
  readonly busy: boolean;
  readonly onDecide: (cardId: string, action: "allow_once" | "deny") => void;
  readonly onRetryExecute: (cardId: string) => void;
}

function InlineGrantCardBlock(props: InlineGrantCardViewProps): ReactElement {
  const { card, busy, onDecide, onRetryExecute } = props;
  const actionable = card.status === "pending" && !busy;
  const title = card.actionHumanText || card.title || card.targetName || HOME_COPY.grantTitlePrefix;
  const argsText = formatGrantArgs(card.targetDesc);
  return (
    <div
      className="she-grant-card"
      data-testid="she-home-inline-grant"
      data-card-id={card.cardId}
      data-status={cardBadgeTone(card, busy)}
      data-grant-card="inline"
    >
      <div className="she-grant-head">
        <span className="she-grant-kicker">{HOME_COPY.grantTitlePrefix}</span>
        <span className="she-grant-badge" data-status={cardBadgeTone(card, busy)} data-testid="she-home-grant-status">
          {cardStateLabel(card, busy)}
        </span>
      </div>
      <div className="she-grant-title">{title}</div>
      {card.reasonText ? <p className="she-grant-reason">{card.reasonText}</p> : null}
      {card.impactText ? <p className="she-grant-impact">{card.impactText}</p> : null}
      {argsText ? (
        <div className="she-grant-params">
          <div className="she-grant-params-label">完整参数</div>
          <pre className="she-grant-args" data-testid={`she-home-grant-args-${card.cardId}`}>{argsText}</pre>
        </div>
      ) : null}
      {card.status === "pending" && (actionable || busy) ? (
        <div className="she-grant-actions">
          <button
            type="button"
            className="she-btn she-btn-primary she-btn-sm she-grant-allow"
            data-testid={`she-home-grant-allow-${card.cardId}`}
            disabled={busy}
            aria-busy={busy ? "true" : undefined}
            onClick={() => onDecide(card.cardId, "allow_once")}
          >
            {busy ? HOME_COPY.grantExecuting : HOME_COPY.grantAllow}
          </button>
          <button
            type="button"
            className="she-btn she-btn-sm she-grant-deny"
            data-testid={`she-home-grant-deny-${card.cardId}`}
            disabled={busy}
            onClick={() => onDecide(card.cardId, "deny")}
          >
            {HOME_COPY.grantDeny}
          </button>
        </div>
      ) : null}
      {card.status === "approved" ? (
        <div className="she-grant-actions">
          <button
            type="button"
            className="she-btn she-btn-primary she-btn-sm she-grant-continue"
            data-testid={`she-home-grant-continue-${card.cardId}`}
            disabled={busy}
            aria-busy={busy ? "true" : undefined}
            onClick={() => onRetryExecute(card.cardId)}
          >
            {busy ? HOME_COPY.grantExecuting : "继续执行"}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function DailyHome(props: DailyHomeProps): ReactElement {
  const isActive = props.isActive;
  const chat = useOneSelfChat({ active: isActive });
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);

  const updateDraft = useCallback((next: string): void => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const handleDecide = useCallback((cardId: string, action: "allow_once" | "deny"): void => {
    void chat.decideCard(cardId, action);
  }, [chat.decideCard]);

  const handleRetryExecute = useCallback((cardId: string): void => {
    void chat.executeApprovedCard(cardId);
  }, [chat.executeApprovedCard]);

  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    if (typeof el.scrollHeight === "number") el.scrollTop = el.scrollHeight;
  }, [chat.messages.length, chat.streamingTurnId, chat.sending]);

  const submitChat = useCallback((): void => {
    if (composingRef.current || chat.sending) return;
    const raw = draftRef.current;
    if (!raw.trim()) return;
    void (async () => {
      const accepted = await chat.send(raw);
      if (accepted && draftRef.current === raw) {
        updateDraft("");
      }
    })();
  }, [chat.send, chat.sending, updateDraft]);

  const onInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>): void => {
      updateDraft(event.target.value);
    },
    [updateDraft],
  );

  const onChatKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (isImeComposing(event) || composingRef.current) return;
    event.preventDefault();
    submitChat();
  };

  const lastFocusSeqRef = useRef<number | null>(null);
  useEffect(() => {
    const focus = props.focusSignal;
    if (!focus || focus.seq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focus.seq;
    if (focus.target !== "chat") return;
    const input = chatInputRef.current;
    if (input && typeof input.focus === "function") {
      try {
        input.focus({ preventScroll: true });
      } catch {
        input.focus();
      }
    }
  }, [props.focusSignal]);

  const statusText = chat.sending
    ? HOME_COPY.statusThinking
    : chat.busyCardId
      ? HOME_COPY.statusExecuting
      : chat.phase === "loading"
        ? HOME_COPY.statusConnecting
        : chat.phase === "error"
          ? HOME_COPY.statusOffline
          : HOME_COPY.statusReady;

  const renderMessage = (message: OneSelfChatMessage): ReactElement | null => {
    const isUser = message.role === "user";
    const isStreamingRow = !isUser && message.kind === "streaming";
    const showText = message.text.trim().length > 0 || !message.inlineGrantCard;
    const time = formatClock(message.createdAt);
    if (!isUser && !showText && !message.inlineGrantCard && !isStreamingRow) return null;
    return (
      <div
        key={message.messageId}
        className={`she-msg she-msg-${isUser ? "user" : "assistant"}${isStreamingRow ? " she-msg-pending" : ""}`}
        data-testid="she-home-message"
        data-role={isUser ? "user" : "assistant"}
        data-kind={message.kind}
        data-turn-id={message.turnId ?? ""}
      >
        <div className="she-msg-bubble">
          <span className="she-msg-who">{isUser ? HOME_COPY.messageUserLabel : HOME_COPY.messageAssistantLabel}</span>
          {message.text.trim() ? <p className="she-msg-text">{message.text}</p> : null}
          {isStreamingRow && !message.text.trim() ? (
            <p className="she-msg-text she-msg-thinking">{HOME_COPY.statusThinking}</p>
          ) : null}
          {message.inlineGrantCard ? (
            <InlineGrantCardBlock
              card={message.inlineGrantCard}
              busy={chat.busyCardId === message.inlineGrantCard.cardId}
              onDecide={handleDecide}
              onRetryExecute={handleRetryExecute}
            />
          ) : null}
          {time ? (
            <p className="she-msg-meta">
              <time dateTime={message.createdAt}>{time}</time>
            </p>
          ) : null}
        </div>
      </div>
    );
  };

  const renderThread = (): ReactElement => {
    if (chat.phase === "loading" && chat.messages.length === 0) {
      return (
        <div className="she-chat-state" data-testid="she-home-chat-loading" role="status">
          <p className="she-chat-state-text">{HOME_COPY.messagesLoading}</p>
        </div>
      );
    }
    if (chat.phase === "error" && chat.messages.length === 0) {
      return (
        <div className="she-chat-state" data-testid="she-home-messages-error" role="alert">
          <p className="she-chat-state-text">{chat.error ?? HOME_COPY.statusOffline}</p>
          <button type="button" className="she-btn she-btn-sm" data-testid="she-home-retry" onClick={() => void chat.refresh()}>
            {HOME_COPY.refresh}
          </button>
        </div>
      );
    }
    if (chat.messages.length === 0) {
      return (
        <div className="she-chat-empty" data-testid="she-home-chat-empty">
          <p className="she-chat-empty-body">{HOME_COPY.chatEmptyWelcome}</p>
        </div>
      );
    }
    return (
      <div className="she-chat-messages" data-testid="she-home-messages" role="log" aria-live="polite">
        {chat.messages.map((message) => renderMessage(message))}
      </div>
    );
  };

  return (
    <div className="she-daily" data-testid="she-daily">
      <section className="she-chat-panel" data-testid="she-home-chat" aria-label={HOME_COPY.chatTitle}>
        <header className="she-chat-toolbar">
          <span
            className="she-chat-status"
            data-testid="she-home-status"
            data-phase={chat.sending ? "thinking" : chat.phase}
          >
            {statusText}
          </span>
          <div className="she-chat-toolbar-actions">
            <button
              type="button"
              className="she-btn she-btn-sm she-chat-settings-btn"
              data-testid="she-home-settings"
              onClick={() => props.onOpenSettings?.()}
            >
              {HOME_COPY.settingsLabel}
            </button>
            <button
              type="button"
              className="she-btn she-btn-sm she-btn-icon"
              aria-label={HOME_COPY.refreshLabel}
              title={HOME_COPY.refreshLabel}
              data-testid="she-home-refresh"
              onClick={() => void chat.refresh()}
              disabled={chat.refreshing}
            >
              <RefreshIcon size={16} />
            </button>
          </div>
        </header>

        <div className="she-chat-thread" data-testid="she-home-chat-thread" ref={threadRef}>
          {renderThread()}
        </div>

        <div className="she-chat-compose-wrap">
          <div className="she-chat-compose">
            <SfTextarea
              ref={chatInputRef}
              className="she-textarea"
              rows={2}
              maxAutoHeight={132}
              aria-label="对她说句话"
              placeholder={HOME_COPY.chatPlaceholder}
              value={draft}
              onChange={onInputChange}
              onKeyDown={onChatKeyDown}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              data-testid="she-home-chat-input"
              autoComplete="off"
              spellCheck={false}
            />
            <button
              type="button"
              className="she-btn she-btn-primary she-chat-send"
              onClick={submitChat}
              disabled={chat.sending}
              aria-busy={chat.sending ? "true" : undefined}
              data-testid="she-home-chat-submit"
            >
              <SendIcon size={17} />
              {chat.sending ? HOME_COPY.chatSending : HOME_COPY.chatSubmit}
            </button>
          </div>
          {chat.error ? (
            <p className="she-notice" data-tone="warn" role="alert" data-testid="she-home-chat-notice">
              {chat.error}
            </p>
          ) : null}
          {chat.notice && chat.notice !== chat.error ? (
            <p className="she-notice" role="status" data-testid="she-home-chat-action-notice">
              {chat.notice}
            </p>
          ) : null}
        </div>
      </section>

      <aside className="she-stage-panel" data-testid="she-home-stage-panel" aria-label="她的立绘">
        <div className="she-stage-frame" data-testid="she-home-stage-frame">
          <SheHomeStage isActive={isActive} />
        </div>
      </aside>
    </div>
  );
}
