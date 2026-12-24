/**
 * `<SteeringPanel>` — right-rail steering copilot ("项目推进组").
 *
 * - three segments: 讨论（未读 N）/ 待办（M）/ 成员与设备（K）
 * - hop guard renders ONE grey text line (never an alertdialog) with 放行一次 / 停止
 * - draft survives tab switches and room switches via `projectKey:roomId` module store
 * - composer grows upward to 180px then scrolls internally; bottom edge stays fixed
 * - message-type options hide behind a small `⋯` menu (no forced type choice)
 */
import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ClipboardEvent as ReactClipboardEvent, ReactElement } from "react";
import { SfDialog } from "../components/ui/SfDialog.tsx";
import { botStatusMeta } from "../surface-dsh/bot-status.ts";
import {
  SAMPLE2_DEFAULT_STEERING_DATA,
  SAMPLE2_DEFAULT_STEERING_MEMBERS,
} from "../surface-dsh/sample2-defaults.ts";
import type {
  SteeringMemberRow,
  SteeringMessage,
  SteeringPanelData,
  SteeringTodo,
} from "../surface-dsh/sample2-types.ts";
import {
  SAMPLE2_API_BASE,
  sample2FetchJson,
  sample2PostJson,
  sample2SteeringPanelUrl,
} from "../forward/sample2-client.ts";
import { useRoomDraft, type RoomDraftAttachment } from "./useRoomDraft.ts";

export type SteeringTab = "discussion" | "todo" | "members";

export interface SteeringSidebarRightLike {
  openContent?: (
    kind: string,
    content?: unknown,
    options?: { key?: string; destination?: "sidebar" | "float" },
  ) => void;
}

export interface SteeringPanelProps {
  readonly projectKey: string;
  readonly roomId?: string;
  readonly apiBase?: string;
  readonly initialData?: SteeringPanelData;
  readonly initialTab?: SteeringTab;
  readonly onOpenSourceSession?: (sourceSessionUid: string) => void;
  readonly onSendMessage?: (message: SteeringMessage) => void;
  readonly sidebarRight?: SteeringSidebarRightLike;
  readonly ports?: { readonly sidebarRight?: SteeringSidebarRightLike };
  readonly embedded?: boolean;
  readonly className?: string;
  readonly style?: CSSProperties;
}

export const COMPOSER_MAX_HEIGHT = 180;

export function computeComposerHeight(scrollHeight: number): number {
  if (!Number.isFinite(scrollHeight) || scrollHeight <= 0) return 0;
  return Math.min(COMPOSER_MAX_HEIGHT, Math.floor(scrollHeight));
}

export const COMPOSER_SHELL_STYLE: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  justifyContent: "flex-end",
};

export const STEERING_PANEL_CSS = `
.sf-steering-panel { display:flex; flex-direction:column; gap:8px; font-size:13px; color:#111827; }
.sf-steering-head { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.sf-steering-title { margin:0; font-size:17px; font-weight:700; }
.sf-steering-tabs { display:flex; gap:4px; border-bottom:1px solid #e5e7eb; }
.sf-steering-tab { border:0; background:transparent; padding:6px 8px; cursor:pointer; font-size:13px; color:#4b5563; }
.sf-steering-tab[aria-selected="true"] { color:#111827; font-weight:700; border-bottom:2px solid #1f4fd8; }
.sf-steering-hop-line { color:#6b7280; font-size:12px; padding:4px 0; }
.sf-steering-first-message { border-top:0 !important; margin-top:0; }
.sf-steering-message { border-top:1px solid #e5e7eb; padding-top:8px; }
.sf-steering-list { list-style:none; margin:0; padding:0; }
.sf-steering-member-row { display:flex; align-items:center; gap:6px; padding:4px 0; }
.sf-steering-dot { width:8px; height:8px; border-radius:50%; display:inline-block; }
.sf-steering-muted { color:#6b7280; font-size:12px; }
.sf-steering-bubble { border:1px solid #e5e7eb; border-radius:8px; padding:8px; background:#fff; font-size:12px; }
`;

export const STEERING_MESSAGE_TYPES = ["普通讨论", "任务指派", "决策请求"] as const;

export function formatAttachmentSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return `${Math.round(size)} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / 1024 / 1024).toFixed(1)} MB`;
}

function newAttachmentId(): string {
  return `att-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

export function SteeringPanel(props: SteeringPanelProps): ReactElement {
  const apiBase = props.apiBase ?? SAMPLE2_API_BASE;
  const roomId = props.roomId ?? "main";
  const [data, setData] = useState<SteeringPanelData | null>(props.initialData ?? null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<SteeringTab>(props.initialTab ?? "discussion");
  const [hopBlocked, setHopBlocked] = useState<boolean>(props.initialData?.hopBlocked ?? false);
  const [hopDismissed, setHopDismissed] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [messageKind, setMessageKind] = useState<string>(STEERING_MESSAGE_TYPES[0]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [composerHeight, setComposerHeight] = useState(0);
  const [extraMessages, setExtraMessages] = useState<SteeringMessage[]>([]);
  const [focusOpen, setFocusOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const draft = useRoomDraft(props.projectKey, roomId);

  useEffect(() => {
    if (props.initialData) {
      setData(props.initialData);
      setHopBlocked(Boolean(props.initialData.hopBlocked));
    }
  }, [props.initialData]);

  useEffect(() => {
    if (props.initialData) return;
    let cancelled = false;
    setLoadError(null);
    sample2FetchJson<SteeringPanelData>(
      sample2SteeringPanelUrl(apiBase, props.projectKey, roomId),
    )
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setHopBlocked(Boolean(next?.hopBlocked));
      })
      .catch(() => {
        if (!cancelled) setLoadError("推进组读取失败");
      });
    return () => {
      cancelled = true;
    };
  }, [apiBase, props.projectKey, roomId, props.initialData]);

  const unreadCount = data?.unreadCount ?? 0;
  const todoCount = data?.todoCount ?? 0;
  const memberCount = data?.memberCount ?? 0;
  const members: readonly SteeringMemberRow[] =
    data?.members && data.members.length > 0
      ? data.members
      : data
        ? SAMPLE2_DEFAULT_STEERING_MEMBERS
        : SAMPLE2_DEFAULT_STEERING_MEMBERS;

  const baseMessages = (data?.messages ?? []).filter((m) => m.kind !== "todo");
  const discussionMessages = [...baseMessages, ...extraMessages.filter((m) => m.kind !== "todo")];
  const baseTodos: readonly SteeringTodo[] = data?.todos ?? [];
  const extraTodos: SteeringTodo[] = extraMessages
    .filter((m) => m.kind === "todo")
    .map((m) => ({ id: m.id, text: m.text, done: false }));
  const todoList: SteeringTodo[] = [...baseTodos, ...extraTodos];
  const showHopLine = hopBlocked && !hopDismissed;

  const handleResume = async (): Promise<void> => {
    if (resuming) return;
    setResuming(true);
    setActionError(null);
    try {
      await sample2PostJson<Record<string, unknown>>(apiBase, "/steering-panel/owner-resume", {
        projectKey: props.projectKey,
        roomId,
      });
      setHopBlocked(false);
      setHopDismissed(false);
    } catch {
      setActionError("放行未成功，请稍后再试");
    } finally {
      setResuming(false);
    }
  };

  const handleSimulateHop = async (): Promise<void> => {
    try {
      await sample2PostJson<Record<string, unknown>>(apiBase, "/steering-panel/simulate-hop-block", {
        projectKey: props.projectKey,
        roomId,
      });
      setHopBlocked(true);
      setHopDismissed(false);
    } catch {
      setActionError("模拟触发未成功");
    }
  };

  const handleOpenSource = (message: SteeringMessage): void => {
    if (!message.sourceSessionUid) return;
    if (props.onOpenSourceSession) {
      props.onOpenSourceSession(message.sourceSessionUid);
      return;
    }
    if (typeof window !== "undefined") {
      try {
        window.location.hash = `#session/${encodeURIComponent(message.sourceSessionUid)}`;
      } catch {
        /* navigation is best-effort */
      }
    }
  };

  const handleFocus = (): void => {
    const sidebarRight = props.sidebarRight ?? props.ports?.sidebarRight;
    if (sidebarRight && typeof sidebarRight.openContent === "function") {
      try {
        sidebarRight.openContent(
          "superfish.steering",
          { projectKey: props.projectKey, roomId },
          { key: `sf-steering-${props.projectKey}`, destination: "float" },
        );
        return;
      } catch {
        /* fall through to the in-browser preview dialog */
      }
    }
    setFocusOpen(true);
  };

  const handlePaste = (event: ReactClipboardEvent<HTMLTextAreaElement>): void => {
    const items = event.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item && typeof item.type === "string" && item.type.startsWith("image/")) {
        const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    for (const file of files) {
      const id = newAttachmentId();
      const attachment: RoomDraftAttachment = {
        id,
        name: file.name || "粘贴的图片",
        dataUrl: "",
        sizeText: formatAttachmentSize(file.size),
      };
      draft.addAttachment(attachment);
      try {
        const reader = new FileReader();
        reader.onload = () => {
          draft.updateAttachment(id, {
            dataUrl: typeof reader.result === "string" ? reader.result : "",
          });
        };
        reader.readAsDataURL(file);
      } catch {
        /* preview is optional in non-browser test environments */
      }
    }
  };

  const handleSend = (): void => {
    const text = draft.text.trim();
    if (!text) return;
    const message: SteeringMessage = {
      id: `local-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`,
      author: "我",
      text,
      createdAt: new Date().toLocaleString(),
      kind: messageKind === "普通讨论" ? "discussion" : "todo",
    };
    setExtraMessages((prev) => [...prev, message]);
    props.onSendMessage?.(message);
    draft.reset();
    setComposerHeight(0);
    setMenuOpen(false);
  };

  const textareaStyle: CSSProperties = {
    width: "100%",
    boxSizing: "border-box",
    resize: "none",
    minHeight: 40,
    maxHeight: `${COMPOSER_MAX_HEIGHT}px`,
    height: composerHeight > 0 ? `${composerHeight}px` : undefined,
    overflowY: composerHeight >= COMPOSER_MAX_HEIGHT ? "auto" : "hidden",
  };

  return (
    <div
      data-testid="steering-panel"
      className={`sf-steering-panel ${props.className ?? ""}`}
      style={props.style}
    >
      <style>{STEERING_PANEL_CSS}</style>
      <header className="sf-steering-head">
        <h2 className="sf-steering-title">项目推进组</h2>
        {!props.embedded ? (
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" data-testid="steering-simulate-hop" onClick={() => void handleSimulateHop()}>
              模拟 hop 触发
            </button>
            <button type="button" data-testid="steering-focus-button" onClick={handleFocus}>
              浮窗专注
            </button>
          </div>
        ) : null}
      </header>

      {showHopLine ? (
        <div data-testid="steering-hop-line" className="sf-steering-hop-line" role="status">
          为保护讨论秩序，本轮自动接力已暂停 ·{" "}
          <button type="button" data-testid="steering-hop-resume" disabled={resuming} onClick={() => void handleResume()}>
            放行一次
          </button>{" "}
          /{" "}
          <button type="button" data-testid="steering-hop-stop" onClick={() => setHopDismissed(true)}>
            停止
          </button>
        </div>
      ) : null}
      {actionError ? (
        <div role="status" style={{ color: "#b91c1c", fontSize: 12 }}>
          {actionError}
        </div>
      ) : null}

      <div role="tablist" className="sf-steering-tabs" aria-label="推进组分区">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "discussion"}
          data-testid="steering-tab-discussion"
          className="sf-steering-tab"
          onClick={() => setTab("discussion")}
        >
          讨论（未读 {unreadCount}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "todo"}
          data-testid="steering-tab-todo"
          className="sf-steering-tab"
          onClick={() => setTab("todo")}
        >
          待办（{todoCount}）
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "members"}
          data-testid="steering-tab-members"
          className="sf-steering-tab"
          onClick={() => setTab("members")}
        >
          成员与设备（{memberCount}）
        </button>
      </div>

      {loadError ? (
        <div role="status" style={{ color: "#b91c1c" }}>
          {loadError}
        </div>
      ) : null}
      {data === null && !loadError ? <div className="sf-steering-muted">正在读取推进组…</div> : null}

      {tab === "discussion" ? (
        <div data-testid="steering-discussion-view">
          {discussionMessages.length === 0 ? (
            <div className="sf-steering-muted">暂无讨论</div>
          ) : (
            <div className="sf-steering-list">
              {discussionMessages.map((message, index) => (
                <article
                  key={message.id}
                  data-testid={`steering-message-${message.id}`}
                  className={
                    index === 0 ? "sf-steering-message sf-steering-first-message" : "sf-steering-message"
                  }
                >
                  <div style={{ display: "flex", gap: 6, alignItems: "baseline" }}>
                    <strong>{message.author}</strong>
                    {message.createdAt ? <span className="sf-steering-muted">{message.createdAt}</span> : null}
                  </div>
                  <div>{message.text}</div>
                  {message.sourceSessionUid ? (
                    <button
                      type="button"
                      data-testid={`steering-message-source-${message.id}`}
                      onClick={() => handleOpenSource(message)}
                    >
                      前往来源对话
                    </button>
                  ) : null}
                </article>
              ))}
            </div>
          )}

          <div data-testid="steering-composer" style={COMPOSER_SHELL_STYLE}>
            {draft.attachments.length > 0 ? (
              <div data-testid="steering-attachments" style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {draft.attachments.map((attachment) => (
                  <span
                    key={attachment.id}
                    data-testid="steering-attachment"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, border: "1px solid #e5e7eb", borderRadius: 6, padding: "2px 4px" }}
                  >
                    <img alt={attachment.name} src={attachment.dataUrl || undefined} width={24} height={24} />
                    <span>{attachment.name}</span>
                    <span className="sf-steering-muted">{attachment.sizeText}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${attachment.name}`}
                      onClick={() => draft.removeAttachment(attachment.id)}
                    >
                      移除
                    </button>
                  </span>
                ))}
              </div>
            ) : null}
            <textarea
              ref={textareaRef}
              data-testid="steering-textarea"
              aria-label="推进组输入框"
              value={draft.text}
              style={textareaStyle}
              placeholder="在项目推进组里说点什么…"
              onChange={(event) => {
                draft.setText(event.target.value);
                setComposerHeight(computeComposerHeight(event.currentTarget.scrollHeight));
              }}
              onPaste={handlePaste}
            />
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <div style={{ position: "relative" }}>
                <button
                  type="button"
                  aria-label="消息类型"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  data-testid="steering-more-menu-button"
                  onClick={() => setMenuOpen((prev) => !prev)}
                >
                  ⋯
                </button>
                {menuOpen ? (
                  <div
                    role="menu"
                    data-testid="steering-type-menu"
                    style={{ position: "absolute", bottom: "100%", left: 0, border: "1px solid #e5e7eb", background: "#fff", zIndex: 2, minWidth: 120 }}
                  >
                    {STEERING_MESSAGE_TYPES.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        role="menuitemradio"
                        aria-checked={messageKind === kind}
                        onClick={() => {
                          setMessageKind(kind);
                          setMenuOpen(false);
                        }}
                      >
                        {kind}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <button type="button" data-testid="steering-send" onClick={handleSend}>
                发送
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === "todo" ? (
        <div data-testid="steering-todo-view">
          {todoList.length === 0 ? (
            <div className="sf-steering-muted">暂无待办</div>
          ) : (
            <ul className="sf-steering-list">
              {todoList.map((todo, index) => (
                <li key={todo.id ?? `todo-${index}`} data-testid={`steering-todo-${index}`} style={{ padding: "3px 0" }}>
                  <span>{todo.done ? "已完成" : "待办"}</span> · <span>{todo.text ?? todo.title ?? ""}</span>
                  {todo.assignee ? <span className="sf-steering-muted"> · {todo.assignee}</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      {tab === "members" ? (
        <div data-testid="steering-members-view">
          {members.map((member, index) => {
            const meta = botStatusMeta(member.status);
            return (
              <div key={member.botId ?? `member-${index}`} className="sf-steering-member-row" data-testid={`steering-member-${index}`}>
                <span className="sf-steering-dot" style={{ background: meta.color }} />
                <span>{member.name}</span>
                <span className="sf-steering-muted">
                  {member.deviceLabel ?? ""} · {member.agentLabel ?? ""}
                </span>
                <span style={{ color: meta.color, fontSize: 12 }}>{meta.label}</span>
              </div>
            );
          })}
        </div>
      ) : null}

      {focusOpen ? (
        <SfDialog
          open={focusOpen}
          title="项目推进组 · 浮窗专注"
          width={760}
          onClose={() => setFocusOpen(false)}
        >
          <SteeringPanel
            {...props}
            embedded
            initialData={data ?? SAMPLE2_DEFAULT_STEERING_DATA}
          />
        </SfDialog>
      ) : null}
    </div>
  );
}
