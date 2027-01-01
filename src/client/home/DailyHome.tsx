/**
 * 「超级肥鱼 · 日常总控」主场（`src/client/home/DailyHome.tsx`）。
 *
 * 页面结构：
 * - 左：直连旗舰普通会话的真实对话主区（`useDailySession` 四个真实端点：GET daily-session /
 *   GET messages 首屏与 after 增量 / 显式按钮 POST open / 用户发送 POST send），固定底部输入框与草稿保留；
 * - 右：独立立绘舞台，竖屏 786:1178 同框等比展示（`SheHomeStage` 三段常驻视频无跳变切换）；
 * - 「完整会话（含旧记录）」只在有明确目标时打开同一 hostSessionId 的完整会话窗口；
 * - 「管理她」显式打开单一 `ManageSelfModal`（独立非嵌入模式），离开日常页即关闭；
 * - 无会话时只显示显式「开启日常会话」按钮，绝不自动创建、不任意挑最近会话；
 * - 发送只认可与当前目标、本次 requestId 匹配的 `admitted:true`，成功只标「已入队」，不伪造回复；
 * - 「日常已移除审批」：本组件不再请求 `/evolution/inbox`，也不再渲染任何审批/提案入口。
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
import { SfCopyIcon } from "../components/ui/icons.ts";
import { isImeComposing } from "../utils/keyboard.ts";
import { ManageSelfModal } from "../agent/home/ManageSelfModal.tsx";
import { SheHomeStage } from "./SheHomeStage.tsx";
import {
  GreetIcon,
  ListenIcon,
  SendIcon,
} from "./homeIcons.tsx";
import {
  HOME_COPY,
  HOME_STAGE_BACKGROUND_URL,
  HOME_SUCCESS_NOTICE_MS,
  createHomeReactionState,
  transitionHomeReaction,
  type HomeReactionEvent,
  type HomeReactionState,
} from "./homeModel.ts";
import { useDailySession } from "./useDailySession.ts";
import type { DailySessionMessage } from "./dailySessionApi.ts";

export interface DailyFocusSignal {
  readonly target: "inbox" | "chat";
  readonly seq: number;
}

export interface DailyHomeProps {
  readonly isActive: boolean;
  readonly openSession?: (sessionIdOrUid?: string) => void | Promise<unknown>;
  readonly focusSignal?: DailyFocusSignal | null;
  /** @deprecated 日常已移除审批/提案入口；保留字段只为旧调用方类型兼容。 */
  readonly onInspectProposal?: (proposalId: string) => void;
}

interface DailyNotice {
  readonly tone: "ok" | "warn";
  readonly text: string;
  readonly seq?: number;
}

function messageOf(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err.trim();
  return fallback;
}

/** 完整会话打开失败：带上真实原因 + 替代指引（不丢弃后端/宿主给的 message）。 */
function openFailureText(message: string): string {
  const trimmed = message.trim();
  return trimmed
    ? `${HOME_COPY.chatOpenFailedPrefix}：${trimmed}。请从左侧会话列表找到超级肥鱼`
    : HOME_COPY.chatUnavailableNotice;
}

function formatClock(createdAt: string): string {
  if (!createdAt) return HOME_COPY.messageTimeUnknown;
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime())) return createdAt;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function toolCountText(count: number): string {
  return `${HOME_COPY.toolCountPrefix} ${count} ${HOME_COPY.toolCountSuffix}`;
}

function MessageBubble({ message }: { readonly message: DailySessionMessage }): ReactElement {
  if (message.role === "error") {
    return (
      <div
        className="she-msg she-msg-error"
        data-testid="she-home-message"
        data-role="error"
        data-seq={message.seq}
        data-code={message.code ?? ""}
        role="alert"
      >
        <div className="she-msg-bubble">
          <span className="she-msg-who">运行提示</span>
          <p className="she-msg-text">{message.text}</p>
          <p className="she-msg-meta">
            <time dateTime={message.createdAt || undefined}>{formatClock(message.createdAt)}</time>
          </p>
        </div>
      </div>
    );
  }
  const toolCount = message.role === "assistant"
    && typeof message.toolCount === "number"
    && message.toolCount > 0
    ? message.toolCount
    : 0;
  return (
    <div
      className={`she-msg she-msg-${message.role}`}
      data-testid="she-home-message"
      data-role={message.role}
      data-seq={message.seq}
      data-tool-count={toolCount}
    >
      <div className="she-msg-bubble">
        <span className="she-msg-who">
          {message.role === "assistant" ? HOME_COPY.messageAssistantLabel : HOME_COPY.messageUserLabel}
        </span>
        <p className="she-msg-text">{message.text}</p>
        <p className="she-msg-meta">
          {toolCount > 0 ? (
            <>
              <span className="she-msg-tools" data-testid="she-home-tool-count">{toolCountText(toolCount)}</span>
              <span aria-hidden="true"> · </span>
            </>
          ) : null}
          <time dateTime={message.createdAt || undefined}>{formatClock(message.createdAt)}</time>
        </p>
      </div>
    </div>
  );
}

export function DailyHome(props: DailyHomeProps): ReactElement {
  const isActive = props.isActive;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── 互动状态机（三段真实视频，均由 SheHomeStage 常驻承载） ─────────────────
  const [reaction, setReaction] = useState<HomeReactionState>(() => createHomeReactionState());
  const dispatchReaction = useCallback((event: HomeReactionEvent): void => {
    setReaction((prev) => transitionHomeReaction(prev, event, Date.now()));
  }, []);

  useEffect(() => {
    if (reaction.reaction === "idle" || reaction.expiresAtMs === null) return undefined;
    const delay = Math.max(0, reaction.expiresAtMs - Date.now());
    const timer = window.setTimeout(() => {
      dispatchReaction({ type: "timeout" });
    }, delay);
    return () => window.clearTimeout(timer);
  }, [reaction.reaction, reaction.expiresAtMs, dispatchReaction]);

  const onNewAssistantReply = useCallback((): void => {
    dispatchReaction({ type: "new-reply" });
  }, [dispatchReaction]);

  // ── 直连会话状态机（四个真实端点；无会话不自动创建、不挑最近会话） ────────────
  const daily = useDailySession({
    active: isActive,
    onNewAssistantReply,
  });
  const currentSessionIdRef = useRef<string | null>(null);
  currentSessionIdRef.current = daily.session?.hostSessionId ?? null;

  // ── 草稿 / 本地提示 / 管理她 ────────────────────────────────────────────────
  const [draft, setDraft] = useState("");
  const draftRef = useRef("");
  const [chatNotice, setChatNotice] = useState<DailyNotice | null>(null);
  const localNoticeSeqRef = useRef(0);
  const [copyNotice, setCopyNotice] = useState<DailyNotice | null>(null);
  const [fullOpening, setFullOpening] = useState(false);
  const fullOpeningRef = useRef(false);
  const [manageOpen, setManageOpen] = useState(false);
  const chatInputRef = useRef<HTMLTextAreaElement | null>(null);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const composingRef = useRef(false);

  const updateDraft = useCallback((next: string): void => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const pushLocalNotice = useCallback((tone: "ok" | "warn", text: string): void => {
    localNoticeSeqRef.current += 1;
    setChatNotice({ tone, text, seq: localNoticeSeqRef.current });
  }, []);

  // Hook 的新提示优先展示；本地提示出现时已清空 Hook 提示。
  const notice: DailyNotice | null = chatNotice ?? daily.notice;

  // 成功提示自动消失；失败提示（role=alert）保留到下一次操作。
  useEffect(() => {
    if (!chatNotice || chatNotice.tone !== "ok") return undefined;
    const timer = window.setTimeout(() => {
      setChatNotice((prev) => (prev && prev.seq === chatNotice.seq ? null : prev));
    }, HOME_SUCCESS_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [chatNotice]);

  // 复制成功提示同样自动消失；复制失败提示保留。
  useEffect(() => {
    if (!copyNotice || copyNotice.tone !== "ok") return undefined;
    const timer = window.setTimeout(() => {
      setCopyNotice((prev) => (prev === copyNotice ? null : prev));
    }, HOME_SUCCESS_NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [copyNotice]);

  // 离开日常页（切 tab / 壳层停用）时关闭「管理她」。
  useEffect(() => {
    if (!isActive) setManageOpen(false);
  }, [isActive]);

  // 新消息/入队气泡出现时滚到最新（jsdom 下 scrollHeight 为 0，无副作用）。
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    if (typeof el.scrollHeight === "number") el.scrollTop = el.scrollHeight;
  }, [daily.messages.length, daily.enqueued.length, daily.sending]);

  /** 发送：仅用户显式提交；成功只在草稿仍是原文时清空，发送途中新稿不动。 */
  const submitChat = useCallback((): void => {
    if (composingRef.current) return;
    const raw = draftRef.current;
    const text = raw.trim();
    if (!text) return;
    if (daily.sending) return;
    dispatchReaction({ type: "send" });
    void (async () => {
      const outcome = await daily.send(text);
      if (!mountedRef.current) return;
      // 只清「发到当前目标且草稿仍是原文」的那一份；切目标或发送途中新稿一律保留。
      if (
        outcome.accepted
        && outcome.sessionId === currentSessionIdRef.current
        && draftRef.current === raw
      ) {
        updateDraft("");
        setCopyNotice(null);
      }
    })();
  }, [daily, dispatchReaction, updateDraft]);

  /** 显式开启日常会话（只在无会话时由按钮触发；不自动创建、不挑最近会话）。 */
  const openDaily = useCallback((): void => {
    if (daily.opening) return;
    void daily.open();
  }, [daily]);

  /** 手动刷新：复核目标并读取最新消息。 */
  const refreshDaily = useCallback((): void => {
    if (daily.refreshing) return;
    void daily.refresh();
  }, [daily]);

  /** 仅在用户显式点击后，才把目标切换到刷新发现的新旗舰会话。 */
  const switchDrifted = useCallback((): void => {
    void daily.switchDriftedTarget();
  }, [daily]);

  /** 显式打开同目标完整会话（参数固定为当前目标的 hostSessionId，绝不传 undefined 乱选）。 */
  const openFullSession = useCallback((): void => {
    const target = daily.session;
    if (!target) {
      daily.clearNotice();
      pushLocalNotice("warn", HOME_COPY.chatFullSessionNoTarget);
      return;
    }
    const fn = props.openSession;
    if (typeof fn !== "function") {
      daily.clearNotice();
      pushLocalNotice("warn", HOME_COPY.chatUnavailableNotice);
      return;
    }
    if (fullOpeningRef.current) return;
    fullOpeningRef.current = true;
    daily.clearNotice();
    setChatNotice(null);
    let returned: void | Promise<unknown>;
    try {
      returned = fn(target.hostSessionId);
    } catch (err) {
      fullOpeningRef.current = false;
      pushLocalNotice("warn", openFailureText(messageOf(err, "")));
      return;
    }
    if (returned && typeof (returned as PromiseLike<unknown>).then === "function") {
      setFullOpening(true);
      Promise.resolve(returned).then(
        (resolved) => {
          fullOpeningRef.current = false;
          if (!mountedRef.current) return;
          setFullOpening(false);
          const failed = resolved !== null
            && typeof resolved === "object"
            && (resolved as { readonly ok?: unknown }).ok === false;
          if (failed) {
            const reason = messageOf((resolved as { readonly message?: unknown }).message, "");
            pushLocalNotice("warn", openFailureText(reason));
          } else {
            pushLocalNotice("ok", HOME_COPY.chatOpenedNotice);
          }
        },
        (err: unknown) => {
          fullOpeningRef.current = false;
          if (!mountedRef.current) return;
          setFullOpening(false);
          pushLocalNotice("warn", openFailureText(messageOf(err, "")));
        },
      );
    } else {
      fullOpeningRef.current = false;
      pushLocalNotice("ok", HOME_COPY.chatRequestedNotice);
    }
  }, [daily.session, daily.clearNotice, props.openSession, pushLocalNotice]);

  const onInputChange = useCallback(
    (event: ChangeEvent<HTMLTextAreaElement>): void => {
      updateDraft(event.target.value);
      setCopyNotice(null);
      dispatchReaction({ type: "listen" });
    },
    [dispatchReaction, updateDraft],
  );

  const onChatKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (isImeComposing(event) || composingRef.current) return;
    event.preventDefault();
    submitChat();
  };

  const copyDraft = useCallback(async (): Promise<void> => {
    const text = draft;
    if (!text.trim()) return;
    try {
      const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
      if (!clipboard || typeof clipboard.writeText !== "function") {
        throw new Error("当前环境不支持剪贴板写入");
      }
      await clipboard.writeText(text);
      if (!mountedRef.current) return;
      setCopyNotice({ tone: "ok", text: HOME_COPY.copiedNotice });
    } catch {
      if (!mountedRef.current) return;
      setCopyNotice({ tone: "warn", text: HOME_COPY.copyFailedNotice });
    }
  }, [draft]);

  // ── 壳层焦点深链：只消费一次（新 seq 才动焦点） ────────────────────────────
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

  const statusText = daily.sessionPhase === "loading"
    ? HOME_COPY.statusLoading
    : daily.sessionPhase === "error"
      ? HOME_COPY.statusError
      : daily.sending
        ? HOME_COPY.statusSending
        : daily.session
          ? HOME_COPY.statusIdle
          : HOME_COPY.statusNoSession;

  const waitingInitial = daily.sessionPhase === "loading"
    || (daily.session !== null
      && daily.messagesPhase === "loading"
      && daily.messages.length === 0
      && daily.enqueued.length === 0);

  const renderThread = (): ReactElement => {
    if (waitingInitial) {
      return (
        <div className="she-chat-state" data-testid="she-home-chat-loading" role="status">
          <span className="she-chat-mark" aria-hidden="true">
            <ListenIcon size={24} />
          </span>
          <p className="she-chat-state-text">{HOME_COPY.messagesLoading}</p>
        </div>
      );
    }
    if (daily.sessionPhase === "error") {
      return (
        <div className="she-chat-state" data-testid="she-home-session-error" role="alert">
          <h2 className="she-chat-empty-title">{HOME_COPY.statusError}</h2>
          <p className="she-chat-empty-body">{daily.sessionError ?? ""}</p>
          <button type="button" className="she-btn she-btn-sm" data-testid="she-home-retry" onClick={refreshDaily}>
            {HOME_COPY.refresh}
          </button>
        </div>
      );
    }
    if (!daily.session) {
      return (
        <div className="she-chat-empty" data-testid="she-home-no-session">
          <span className="she-chat-mark" aria-hidden="true">
            <ListenIcon size={24} />
          </span>
          <h2 className="she-chat-empty-title">{HOME_COPY.openDailyTitle}</h2>
          <p className="she-chat-empty-body">{HOME_COPY.openDailyBody}</p>
          <button
            type="button"
            className="she-btn she-btn-primary"
            data-testid="she-home-open-daily"
            onClick={openDaily}
            disabled={daily.opening}
            aria-busy={daily.opening ? "true" : undefined}
          >
            {daily.opening ? HOME_COPY.openDailyOpening : HOME_COPY.openDailySubmit}
          </button>
          <p className="she-honest">{HOME_COPY.chatHonestNote}</p>
        </div>
      );
    }
    if (daily.messagesPhase === "error" && daily.messages.length === 0) {
      return (
        <div className="she-chat-state" data-testid="she-home-messages-error" role="alert">
          <h2 className="she-chat-empty-title">{HOME_COPY.statusError}</h2>
          <p className="she-chat-empty-body">{daily.messagesError ?? ""}</p>
          <button type="button" className="she-btn she-btn-sm" data-testid="she-home-retry" onClick={refreshDaily}>
            {HOME_COPY.messagesRetry}
          </button>
        </div>
      );
    }
    if (daily.messages.length === 0 && daily.enqueued.length === 0 && daily.messagesPhase === "ready") {
      return (
        <div className="she-chat-empty" data-testid="she-home-chat-empty">
          <span className="she-chat-mark" aria-hidden="true">
            <ListenIcon size={24} />
          </span>
          <h2 className="she-chat-empty-title">{HOME_COPY.messagesEmptyTitle}</h2>
          <p className="she-chat-empty-body">{HOME_COPY.messagesEmptyBody}</p>
          <p className="she-honest">{HOME_COPY.chatHonestNote}</p>
        </div>
      );
    }
    return (
      <>
        <div className="she-chat-messages" data-testid="she-home-messages" role="log" aria-live="polite">
          {daily.messages.map((message) => (
            <MessageBubble key={`${message.seq}:${message.id}`} message={message} />
          ))}
          {daily.enqueued.map((item) => (
            <div
              key={`enqueued:${item.requestId}`}
              className="she-msg she-msg-user she-msg-pending"
              data-testid="she-home-enqueued"
              data-request-id={item.requestId}
              data-baseline-seq={item.baselineSeq}
            >
              <div className="she-msg-bubble">
                <span className="she-msg-who">{HOME_COPY.messageUserLabel}</span>
                <p className="she-msg-text">{item.text}</p>
                <p className="she-msg-meta">
                  {item.runStage === "unconfirmed" ? (
                    <>
                      <span className="she-msg-queued" data-testid="she-home-enqueued-unconfirmed">已入队</span>
                      <span> · 尚未确认她开始处理</span>
                    </>
                  ) : item.runStage === "error" ? (
                    <>
                      <span className="she-msg-queued" data-testid="she-home-enqueued-run-error">已入队</span>
                      <span> · 本轮运行未成功</span>
                    </>
                  ) : (
                    <span className="she-msg-queued">{HOME_COPY.enqueuedLabel}</span>
                  )}
                </p>
              </div>
            </div>
          ))}
        </div>
        {daily.pollError ? (
          <p className="she-chat-sync" data-testid="she-home-sync-warning" role="status">
            {HOME_COPY.pollWarning}
          </p>
        ) : null}
      </>
    );
  };

  return (
    <div className="she-daily" data-testid="she-daily">
      <section className="she-chat-panel" data-testid="she-home-chat" aria-label={HOME_COPY.chatTitle}>
        <header className="she-chat-head">
          <div className="she-chat-heading">
            <p className="she-eyebrow">{HOME_COPY.dailyEyebrow}</p>
            <h1 className="she-daily-title">{HOME_COPY.dailyTitle}</h1>
            <p
              className="she-daily-status"
              data-testid="she-home-status"
              data-session-phase={daily.sessionPhase}
            >
              {statusText}
            </p>
            {daily.session ? (
              <p
                className="she-daily-target"
                data-testid="she-home-target"
                data-session-id={daily.session.hostSessionId}
              >
                <span>当前会话：{daily.session.title || "未命名会话"}</span>
                <span className="she-daily-target-id" title={daily.session.hostSessionId}>
                  {daily.session.hostSessionId}
                </span>
              </p>
            ) : null}
          </div>
          <div className="she-chat-head-actions">
            <button
              type="button"
              className="she-btn she-btn-sm"
              onClick={() => dispatchReaction({ type: "greet" })}
              data-testid="she-home-greet"
            >
              <GreetIcon size={16} />
              {HOME_COPY.chatGreet}
            </button>
            <button
              type="button"
              className="she-btn she-btn-sm"
              data-testid="she-home-refresh"
              onClick={refreshDaily}
              disabled={daily.refreshing || daily.sessionPhase === "loading"}
              title="重新读取她的日常会话与最新消息"
            >
              {daily.refreshing ? HOME_COPY.refreshing : HOME_COPY.refresh}
            </button>
            <button
              type="button"
              className="she-btn she-btn-sm"
              data-testid="she-home-manage"
              onClick={() => setManageOpen(true)}
            >
              {HOME_COPY.manageSelf}
            </button>
            <button
              type="button"
              className="she-btn she-btn-sm"
              data-testid="she-home-open-session"
              title={HOME_COPY.chatFullSessionTitle}
              onClick={openFullSession}
              disabled={fullOpening}
            >
              {HOME_COPY.chatFullSession}
            </button>
          </div>
        </header>

        <div className="she-chat-thread" data-testid="she-home-chat-thread" ref={threadRef}>
          {renderThread()}
        </div>

        <div className="she-chat-compose-wrap">
          {daily.drift ? (
            <div className="she-drift" data-testid="she-home-drift" role="alert">
              <p className="she-drift-text">
                旗舰会话已变为「{daily.drift.to.title || daily.drift.to.hostSessionId}」，当前仍停留在「
                {daily.drift.from.title || daily.drift.from.hostSessionId}」，未自动切换，发送已暂停。
              </p>
              <button
                type="button"
                className="she-btn she-btn-sm"
                data-testid="she-home-switch-drifted"
                onClick={switchDrifted}
              >
                改用新会话
              </button>
            </div>
          ) : null}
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
              onFocus={() => dispatchReaction({ type: "focus" })}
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
              disabled={daily.sending || daily.sessionPhase === "loading" || daily.drift !== null}
              aria-busy={daily.sending ? "true" : undefined}
              data-testid="she-home-chat-submit"
            >
              <SendIcon size={17} />
              {daily.sending ? HOME_COPY.chatSending : HOME_COPY.chatSubmit}
            </button>
          </div>
          <div className="she-actions">
            {draft.trim() ? (
              <button
                type="button"
                className="she-btn she-btn-sm"
                onClick={() => void copyDraft()}
                data-testid="she-home-copy-draft"
              >
                <SfCopyIcon size={16} />
                {HOME_COPY.copyDraft}
              </button>
            ) : null}
          </div>
          {fullOpening ? (
            <p className="she-notice" data-testid="she-home-chat-pending">
              {HOME_COPY.openedPending}
            </p>
          ) : null}
          {daily.sending ? (
            <p className="she-actions-pending" data-testid="she-home-send-pending">
              {HOME_COPY.sendPending}
            </p>
          ) : null}
          {notice ? (
            <p
              className="she-notice"
              data-tone={notice.tone === "warn" ? "warn" : undefined}
              role={notice.tone === "warn" ? "alert" : "status"}
              data-testid="she-home-chat-notice"
            >
              {notice.text}
            </p>
          ) : null}
          {copyNotice ? (
            <p
              className="she-notice"
              data-tone={copyNotice.tone === "warn" ? "warn" : undefined}
              role={copyNotice.tone === "warn" ? "alert" : "status"}
              data-testid="she-home-copy-notice"
            >
              {copyNotice.text}
            </p>
          ) : null}
        </div>
      </section>

      <aside className="she-stage-panel" data-testid="she-home-stage-panel" aria-label="她的立绘">
        <div
          className="she-stage-ambient"
          aria-hidden="true"
          style={{ backgroundImage: `url("${HOME_STAGE_BACKGROUND_URL}")` }}
        />
        <div className="she-stage-frame" data-testid="she-home-stage-frame">
          <SheHomeStage
            state={reaction.reaction}
            isActive={isActive}
            onGreet={() => dispatchReaction({ type: "greet" })}
            onReactionEnded={() => dispatchReaction({ type: "reaction-ended" })}
          />
        </div>
      </aside>

      {manageOpen ? (
        <ManageSelfModal
          open={manageOpen}
          onClose={() => setManageOpen(false)}
          apiBase="/superfish/api/v3"
        />
      ) : null}
    </div>
  );
}
