import { useConversationScroll } from "../../hooks/useConversationScroll.ts";
import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Feedback } from "../../components/Feedback.tsx";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish, jsonRequestInit, type BotBriefDto, type ProjectMembershipDto, type RoomDto,
  type RoomMessageAttachmentDto, type RoomMessageDto, type RoomSessionLinkDto, type StreamDto,
} from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { SfGlassModal } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler, isImeComposing } from "../../utils/keyboard.ts";
import { sessionOpenFailure, type OpenSessionHandler } from "../../utils/sessionOpen.ts";
import { ChatComposer, emptyDraft, type ChatDraft, type DraftPatch } from "./ChatComposer.tsx";
import { ChatMessage, shortThreadTag } from "./ChatMessage.tsx";
import { roomSessionLinkState } from "./roomSessionLinks.ts";
import { steeringStyles } from "./steeringStyles.ts";
import {
  clearSteeringDraft,
  hasSteeringDraftContent,
  loadSteeringDraft,
  saveSteeringDraft,
  subscribeSteeringDraftChanges,
} from "./steeringDrafts.ts";
import {
  runSteeringSendOnce,
  steeringDraftSignature,
  steeringPayloadSignature,
  steeringRoomFlightKey,
} from "./steeringSend.ts";

const HOP_DISMISS_STORAGE_PREFIX = "superfish.steering.hop-dismissed.v1";
const HOP_BLOCKED_TITLE = "为防止 BOT 互聊，达到自动流转上限的消息已停止自动派发。请点击对应消息下方的「仅放行本条一次」，或在本房间新发一条消息继续。仅放行一条不会重置后续跳数上限，系统不会自动绕过。";

function hopDismissStorageKey(projectKey: string, roomId: string): string {
  return `${HOP_DISMISS_STORAGE_PREFIX}:${encodeURIComponent(projectKey)}:${encodeURIComponent(roomId)}`;
}

function loadDismissedHopIds(projectKey: string, roomId: string): ReadonlySet<string> {
  if (!roomId) return new Set();
  try {
    const raw = window.localStorage.getItem(hopDismissStorageKey(projectKey, roomId));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((id): id is string => typeof id === "string" && id.length > 0));
  } catch {
    return new Set();
  }
}

function saveDismissedHopIds(projectKey: string, roomId: string, ids: ReadonlySet<string>): void {
  try {
    window.localStorage.setItem(hopDismissStorageKey(projectKey, roomId), JSON.stringify([...ids]));
  } catch {
    // Storage can be unavailable or full; dismissal still applies to this mount.
  }
}

interface HopBarUi {
  readonly scope: string;
  readonly dismissedIds: ReadonlySet<string>;
  readonly manualOpen: boolean;
}

function threadOf(message: RoomMessageDto) {
  return message.threadId || message.messageId;
}

function threadChoices(messages: readonly RoomMessageDto[]) {
  const map = new Map<string, { count: number; snippet: string }>();
  for (const m of messages) {
    const tid = threadOf(m);
    const current = map.get(tid);
    if (current) current.count++;
    else {
      const text = m.body.replace(/\s+/g, " ").trim();
      map.set(tid, { count: 1, snippet: text.length > 18 ? text.slice(0, 18) + "…" : text || "讨论串" });
    }
  }
  const options: SfSelectOption[] = [{ value: "", label: "全部消息 (" + messages.length + ")" }];
  for (const [id, item] of map) {
    options.push({ value: id, label: item.snippet, hint: shortThreadTag(id) + " · " + item.count + " 条消息" });
  }
  return options;
}

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "textarea:not([disabled])",
  "summary",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableWithin(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.tabIndex < 0) return false;
    if (el.closest("[inert], [hidden], [aria-hidden='true']")) return false;
    if (!el.getClientRects().length) return false;
    return getComputedStyle(el).visibility !== "hidden";
  });
}

function hasVisibleModal(): boolean {
  return Array.from(document.querySelectorAll<HTMLElement>(".sf-modal-backdrop"))
    .some((backdrop) => backdrop.getClientRects().length > 0);
}

export function SteeringConsole(props: {
  readonly projectKey: string;
  readonly projectId: string;
  readonly bots?: readonly BotBriefDto[];
  readonly rooms: readonly RoomDto[];
  readonly selectedRoomId: string | null;
  readonly onSelectRoom: (roomId: string) => void;
  readonly steeringRoomId: string | null;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly streams: readonly StreamDto[];
  readonly messages: readonly RoomMessageDto[];
  readonly onMessagesChanged: () => Promise<void> | void;
  readonly onProjectChanged: () => Promise<void> | void;
  readonly openSession?: OpenSessionHandler;
  readonly focus: boolean;
  readonly onToggleFocus: () => void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  // ProjectsPage keys this component by project. Drafts are kept per project + room in
  // module memory + sessionStorage so switching tabs/projects or leaving the DSH panel
  // never discards something the owner already typed.
  const [drafts, setDrafts] = useState<Readonly<Record<string, ChatDraft>>>(() => {
    const initial: Record<string, ChatDraft> = {};
    for (const item of props.rooms) {
      const saved = loadSteeringDraft(props.projectKey, item.roomId);
      if (saved) initial[item.roomId] = saved;
    }
    return initial;
  });
  const [preview, setPreview] = useState<RoomMessageAttachmentDto | null>(null);
  const [sending, setSending] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomTopic, setNewRoomTopic] = useState("");
  const [submittingRoom, setSubmittingRoom] = useState(false);
  const [createError, setCreateError] = useState("");
  const [threadFilter, setThreadFilter] = useState<{ room: string; id: string } | null>(null);
  const draftsRef = useRef<Readonly<Record<string, ChatDraft>>>(drafts);
  const aliveRef = useRef(true);
  const sendingRef = useRef(false);
  const chatRef = useRef<HTMLElement>(null);
  const focusToggleRef = useRef<HTMLButtonElement>(null);
  const wasFocusedRef = useRef(props.focus);
  const modalOpenRef = useRef(false);
  modalOpenRef.current = creatingRoom || preview !== null;
  const roomId = props.selectedRoomId ?? "";
  const hopScope = roomId ? `${props.projectKey}\u0000${roomId}` : "";
  const room = props.rooms.find(r => r.roomId === roomId);
  const main = Boolean(roomId && roomId === props.steeringRoomId);
  const draft = drafts[roomId] ?? loadSteeringDraft(props.projectKey, roomId) ?? emptyDraft;
  const busy = sending || !!retryingId || submittingRoom;
  const filterOpen = threadFilter?.room === roomId;
  const threadId = filterOpen ? threadFilter.id : "";
  const messages = useMemo(() => props.messages.filter(m => m.roomId === roomId), [props.messages, roomId]);
  const threads = useMemo(() => threadChoices(messages), [messages]);
  const visible = useMemo(() => threadId ? messages.filter(m => threadOf(m) === threadId) : messages, [messages, threadId]);
  const hopBlocked = useMemo(
    () => messages.filter((m) => m.deliveryStatus === "skipped" && m.deliveryDetail?.blockedByHopLimit === true),
    [messages],
  );
  const [hopUi, setHopUi] = useState<HopBarUi>(() => ({
    scope: hopScope,
    dismissedIds: loadDismissedHopIds(props.projectKey, roomId),
    manualOpen: false,
  }));
  // Room/project switches take effect during render: read that room's dismissal
  // record and reset any manual expansion immediately, before the effect syncs state.
  const activeHopUi: HopBarUi = hopUi.scope === hopScope
    ? hopUi
    : { scope: hopScope, dismissedIds: loadDismissedHopIds(props.projectKey, roomId), manualOpen: false };
  useEffect(() => {
    setHopUi((prev) => prev.scope === hopScope
      ? prev
      : { scope: hopScope, dismissedIds: loadDismissedHopIds(props.projectKey, roomId), manualOpen: false });
  }, [hopScope, props.projectKey, roomId]);
  const allHopBlockedDismissed = hopBlocked.length > 0
    && hopBlocked.every((m) => activeHopUi.dismissedIds.has(m.messageId));
  const showHopBar = hopBlocked.length > 0 && (activeHopUi.manualOpen || !allHopBlockedDismissed);
  const showHopChip = hopBlocked.length > 0 && allHopBlockedDismissed && !showHopBar;
  const scroll = useConversationScroll(roomId, threadId, visible, m => m.messageId);
  const activeSteeringMembers = useMemo(
    () =>
      props.memberships
        .filter((m) => m.status === "active" && (m.role === "pm" || m.role === "leader"))
        .slice()
        .sort((a, b) => (a.role === b.role ? (a.streamName ?? "").localeCompare(b.streamName ?? "", "zh-CN") : a.role === "pm" ? -1 : 1)),
    [props.memberships],
  );

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // Another mounted SteeringConsole for this project may finish an in-flight
  // send and clear the durable draft after we remounted. Re-sync from storage
  // so a project switch back never re-displays an already-sent message.
  useEffect(() => subscribeSteeringDraftChanges((changedProjectKey) => {
    if (changedProjectKey !== props.projectKey) return;
    const previous = draftsRef.current;
    const next: Record<string, ChatDraft> = {};
    let changed = false;
    for (const item of props.rooms) {
      const saved = loadSteeringDraft(props.projectKey, item.roomId);
      if (saved) next[item.roomId] = saved;
      if (JSON.stringify(saved ?? null) !== JSON.stringify(previous[item.roomId] ?? null)) changed = true;
    }
    if (!changed) return;
    draftsRef.current = next;
    setDrafts(next);
  }), [props.projectKey, props.rooms]);

  // The focus layer is the same SteeringConsole, only re-composed by CSS. The
  // room, drafts, composer instance and scroll hook above are never remounted.
  useEffect(() => {
    const wasFocused = wasFocusedRef.current;
    wasFocusedRef.current = props.focus;
    if (props.focus) {
      const input = chatRef.current?.querySelector<HTMLTextAreaElement>(
        ".sf-chat-compose textarea:not([disabled])",
      );
      (input ?? focusToggleRef.current)?.focus({ preventScroll: true });
    } else if (wasFocused) {
      focusToggleRef.current?.focus();
    }
  }, [props.focus]);

  useEffect(() => {
    if (!props.focus) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      // SfGlassModal (new room, image preview) and any other visible host
      // dialog own Escape and Tab while open; never steal their keys.
      if (isImeComposing(event) || event.defaultPrevented || modalOpenRef.current || hasVisibleModal()) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        props.onToggleFocus();
        return;
      }
      if (event.key !== "Tab") return;
      const chat = chatRef.current;
      if (!chat) return;
      // SfSelect closes its own listbox on Tab; don't race its focus handoff.
      if (chat.querySelector(".sf-select-wrap .sf-select-menu")) return;
      const items = focusableWithin(chat);
      if (!items.length) {
        event.preventDefault();
        return;
      }
      const active = document.activeElement;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (!(active instanceof HTMLElement) || !chat.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
        return;
      }
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [props.focus, props.onToggleFocus]);

  const roomOptions = props.rooms.map(r => {
    const pending = drafts[r.roomId] ?? loadSteeringDraft(props.projectKey, r.roomId);
    const hasDraft = hasSteeringDraftContent(pending);
    const info = r.roomId === props.steeringRoomId ? "主讨论组" : r.topic || "项目讨论组";
    const label = r.roomId === props.steeringRoomId || r.name === "项目推进小组" ? "项目推进组" : r.name;
    return { value: r.roomId, label, hint: (hasDraft ? "草稿 · " : "") + info };
  });

  function update(patch: DraftPatch) {
    // Persist first, outside any setState updater: React may replay or skip
    // updaters (StrictMode / unmount), and side effects there are not reliable.
    const current = draftsRef.current[roomId] ?? loadSteeringDraft(props.projectKey, roomId) ?? emptyDraft;
    const next = { ...current, ...(typeof patch === "function" ? patch(current) : patch) };
    draftsRef.current = { ...draftsRef.current, [roomId]: next };
    setDrafts(draftsRef.current);
    saveSteeringDraft(props.projectKey, roomId, next);
  }

  async function createRoom() {
    if (!newRoomName.trim() || submittingRoom) return;
    setSubmittingRoom(true);
    setCreateError("");
    try {
      const res = await fetchSuperfish<RoomDto>("/rooms", jsonRequestInit({
        projectId: props.projectId, name: newRoomName.trim(), topic: newRoomTopic.trim(), actor: "owner",
      }));
      if (!res.ok) {
        setCreateError("新建讨论组失败：" + res.message);
        return;
      }
      setCreatingRoom(false);
      setNewRoomName("");
      setNewRoomTopic("");
      props.onNotice("已新建讨论组「" + res.data.name + "」");
      await props.onProjectChanged();
      setThreadFilter(null);
      props.onSelectRoom(res.data.roomId);
    } finally {
      setSubmittingRoom(false);
    }
  }

  /**
   * Clear the durable + in-memory draft for the exact room the message was
   * sent from, without depending on this component instance still being
   * mounted. If the owner typed something else meanwhile, keep the newer text.
   */
  function clearSentDraft(originProjectKey: string, originRoomId: string, snapshotSignature: string): void {
    const stored = loadSteeringDraft(originProjectKey, originRoomId);
    const stateDraft = draftsRef.current[originRoomId];
    const storedMatches = stored === undefined || steeringDraftSignature(stored) === snapshotSignature;
    const stateMatches = stateDraft === undefined || steeringDraftSignature(stateDraft) === snapshotSignature;
    if (!storedMatches || !stateMatches) return;
    clearSteeringDraft(originProjectKey, originRoomId);
    if (!aliveRef.current || draftsRef.current[originRoomId] === undefined) return;
    const next = { ...draftsRef.current };
    delete next[originRoomId];
    draftsRef.current = next;
    setDrafts(next);
  }

  async function send() {
    const draftSnapshot = draft;
    const { body, recipient, attachments, reply } = draftSnapshot;
    if (!roomId || sendingRef.current || (!body.trim() && !attachments.length) || attachments.some(att => !att.dataUrl)) return;
    // Capture the origin before awaiting: switching projects unmounts this
    // instance, and the eventual success must still clear this exact draft.
    const originProjectKey = props.projectKey;
    const originRoomId = roomId;
    const originMain = main;
    const originThreadId = threadId;
    // Human steering messages are plain broadcasts: the server defaults the category to broadcast.
    const payload: Record<string, unknown> = { body: body.trim() || "（图片）" };
    if (attachments.length) payload.attachments = attachments;
    if (originMain) {
      if (reply) payload.threadId = reply.threadId;
      if (recipient !== "default") payload.mentions = [recipient];
      if (recipient === "none") payload.deliveryMode = "record_only";
    }
    const path = originMain ? "/projects/" + encodeURIComponent(originProjectKey) + "/steering/post"
      : "/rooms/" + encodeURIComponent(originRoomId) + "/messages";
    const snapshotSignature = steeringDraftSignature(draftSnapshot);
    sendingRef.current = true;
    setSending(true);
    try {
      // Shares an already in-flight POST for the same room + payload (rapid
      // double submit, or re-entering the project before the first reply lands).
      const res = await runSteeringSendOnce(
        steeringRoomFlightKey(originProjectKey, originRoomId),
        steeringPayloadSignature(payload),
        () => fetchSuperfish<RoomMessageDto>(path, jsonRequestInit(payload)),
      );
      if (!res.ok) {
        update({ error: "消息发送失败：" + res.message });
        return;
      }
      clearSentDraft(originProjectKey, originRoomId, snapshotSignature);
      if (originThreadId && originThreadId !== reply?.threadId) setThreadFilter(null);
      scroll.jump();
      await Promise.all([props.onMessagesChanged(), originMain && props.onProjectChanged()]);
    } finally {
      sendingRef.current = false;
      if (aliveRef.current) setSending(false);
    }
  }

  const handleRetry = async (messageId: string): Promise<void> => {
    if (retryingId) return;
    const target = props.messages.find((m) => m.messageId === messageId);
    const wasHopBlocked = target?.deliveryStatus === "skipped" && target.deliveryDetail?.blockedByHopLimit === true;
    setRetryingId(messageId);
    const res = await fetchSuperfish(
      `/projects/${encodeURIComponent(props.projectKey)}/steering/${encodeURIComponent(messageId)}/retry`,
      jsonRequestInit({}),
    );
    setRetryingId(null);
    if (!res.ok) {
      props.onError({ code: res.code, message: `重试投递失败：${res.message}` });
      return;
    }
    if (wasHopBlocked) {
      props.onNotice("已仅放行本条一次：仅获得一次人工放行，不重置后续跳数上限；继续推进请在本房间新发一条消息。");
    } else {
      props.onNotice("已重新尝试向目标成员投递该条推进消息");
    }
    await Promise.all([props.onMessagesChanged(), props.onProjectChanged()]);
  };

  const revealHopBlocked = (): void => {
    const first = hopBlocked[0];
    if (!first) return;
    setThreadFilter({ room: roomId, id: threadOf(first) });
    const el = Array.from(chatRef.current?.querySelectorAll<HTMLElement>("[data-message-id]") ?? [])
      .find((node) => node.dataset.messageId === first.messageId);
    if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
  };

  const dismissHopBar = (): void => {
    const next = new Set(activeHopUi.dismissedIds);
    for (const message of hopBlocked) next.add(message.messageId);
    saveDismissedHopIds(props.projectKey, roomId, next);
    setHopUi({ scope: hopScope, dismissedIds: next, manualOpen: false });
  };

  const reopenHopBar = (): void => {
    setHopUi({ scope: hopScope, dismissedIds: activeHopUi.dismissedIds, manualOpen: true });
  };

  const openRoomSession = (link: RoomSessionLinkDto): void => {
    const state = roomSessionLinkState(link);
    if (state.reason || !link.hostSessionId) {
      props.onNotice("无法前往对话：" + (state.reason || "原会话不可用"));
      return;
    }
    if (!props.openSession) {
      props.onError({ code: "OPEN_SESSION_UNAVAILABLE", message: "无法前往对话：当前环境不支持打开宿主对话" });
      return;
    }
    let failure: string | null = null;
    try {
      failure = sessionOpenFailure(props.openSession(link.hostSessionId));
    } catch (err) {
      failure = err instanceof Error && err.message ? err.message : "宿主会话不存在或已归档";
    }
    if (failure) {
      props.onError({ code: "OPEN_SESSION_FAILED", message: "无法前往对话：" + failure });
    }
  };


  const title = main ? "项目推进组" : (room?.name || "选择讨论组");
  const onCreateEnter = createEnterHandler(() => void createRoom());
  return (
    <>
      <style>{steeringStyles}</style>
      <section
        ref={chatRef}
        className="sf-glass sf-chat"
        data-focus={props.focus ? "true" : undefined}
        role={props.focus ? "dialog" : undefined}
        aria-modal={props.focus ? "true" : undefined}
        aria-label={props.focus ? "项目推进组专注模式" : "项目讨论"}
      >
        <header className="sf-chat-head">
          <span className="sf-chat-emblem"><Glyph name="chat" size={20} /></span>
          <div className="sf-chat-title">
            <SfSelect ariaLabel="切换讨论组" options={roomOptions} value={roomId} placeholder={title}
              disabled={busy || !roomOptions.length}
              onChange={id => {
                if (id === roomId) return;
                setThreadFilter(null);
                props.onSelectRoom(id);
              }} />
            {main ? <small><span className="sf-led" data-tone={activeSteeringMembers.length ? "live" : undefined} />
              {activeSteeringMembers.length} 位成员 · 未 @ 默认发给项目经理，可 @ 成员或角色唤醒
            </small> : <small title={room?.topic}>{room?.topic || "项目专项讨论组"}</small>}
          </div>
          {showHopChip && (
            <button type="button" className="sf-chat-hop-chip"
              aria-label={`${hopBlocked.length} 条待放行，点击展开提示`}
              title={`有 ${hopBlocked.length} 条消息待放行，点击展开提示`}
              onClick={reopenHopBar}>
              {hopBlocked.length} 条待放行
            </button>
          )}
          <button
            ref={focusToggleRef}
            type="button"
            className="sf-btn sf-btn-ghost sf-btn-sm sf-chat-focus-toggle"
            aria-pressed={props.focus}
            aria-label={props.focus ? "退出专注模式" : "开启专注模式"}
            title={props.focus ? "退出专注模式（Esc）" : "在面板内展开专注模式"}
            onClick={props.onToggleFocus}
          >
            <Glyph name={props.focus ? "compact" : "expand"} size={15} /><span>{props.focus ? "退出专注" : "专注"}</span>
          </button>
          <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" aria-expanded={filterOpen}
            disabled={!roomId || (!messages.length && !filterOpen)} onClick={() => setThreadFilter(filterOpen ? null : { room: roomId, id: "" })}
            title="按讨论串筛选" aria-label="按讨论串筛选">
            <Glyph name="branch" size={15} /><span>讨论串</span>
          </button>
          <button type="button" className="sf-btn sf-btn-sm" aria-label="新建讨论组" title="新建讨论组" disabled={busy}
            onClick={() => { setCreateError(""); setCreatingRoom(true); }}>
            <Glyph name="plus" size={17} />
          </button>
        </header>
        {showHopBar && (
          <div className="sf-chat-hopbar" role="status" aria-live="polite" data-count={hopBlocked.length}
            title={HOP_BLOCKED_TITLE}>
            <span className="sf-chat-hopbar-text">
              有 {hopBlocked.length} 条 BOT 消息达到自动流转上限，待放行。
            </span>
            <div className="sf-chat-hopbar-actions">
              <button type="button" className="sf-btn sf-btn-sm" onClick={revealHopBlocked}>查看待处理</button>
              <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm sf-chat-hopbar-close"
                aria-label="关闭提示" title="关闭提示" onClick={dismissHopBar}>
                <Glyph name="close" size={14} />
              </button>
            </div>
          </div>
        )}
        {filterOpen && <div className="sf-chat-filter">
          <span>只看</span>
          <SfSelect ariaLabel="选择讨论串" options={threads} value={threadId} placeholder="该讨论串暂无消息"
            onChange={id => setThreadFilter({ room: roomId, id })} />
          <button type="button" className="sf-chat-link" aria-label="关闭筛选" title="查看全部消息" onClick={() => setThreadFilter(null)}>
            <Glyph name="close" />
          </button>
        </div>}
        <div className="sf-chat-feed">
          <div className="sf-pane-scroll sf-chat-log" ref={scroll.list} onScroll={scroll.onScroll}
            role="log" aria-label={title + "消息"} aria-relevant="additions">
            <div>
              {!visible.length && <div className="sf-chat-empty">
                <Glyph name="chat" size={26} />
                {threadId ? "当前讨论串暂无消息" : props.messages.length ? "正在切换讨论组…" : !roomId
                  ? "新建讨论组，开始讨论" : "还没有消息，来发起讨论吧"}
              </div>}
              {visible.map((m, i) => {
                const date = formatIso(m.createdAt, "date");
                const tid = threadOf(m);
                return <Fragment key={m.messageId}>
                  {(i === 0 || date !== formatIso(visible[i - 1].createdAt, "date")) &&
                    <time className="sf-chat-date" dateTime={date}>{date}</time>}
                  <ChatMessage message={m} memberships={props.memberships} bots={props.bots ?? []} streams={props.streams}
                    main={main} filtered={threadId === tid} busy={busy} retrying={retryingId === m.messageId}
                    onFilter={() => setThreadFilter(threadId === tid ? null : { room: roomId, id: tid })}
                    onReply={() => update({ reply: { threadId: tid, snippet: m.body.replace(/\s+/g, " ").slice(0, 72) } })}
                    onPreview={setPreview} onRetry={() => void handleRetry(m.messageId)} onOpenSession={openRoomSession} />
                </Fragment>;
              })}
            </div>
          </div>
          {scroll.unread !== null && <button type="button" className="sf-btn sf-btn-sm sf-chat-latest" onClick={scroll.jump}>
            {scroll.unread > 0 ? scroll.unread + " 条新消息" : "回到底部"}
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M7 1v11M2 7l5 5 5-5" />
            </svg>
          </button>}
        </div>
        <ChatComposer key={roomId} main={main} members={activeSteeringMembers} draft={draft} update={update}
          sending={sending} unavailable={!roomId} focus={props.focus} onSend={() => void send()} onPreview={setPreview} />
      </section>

      <SfGlassModal open={creatingRoom} title="新建讨论组" width={420}
        onClose={() => { if (!submittingRoom) setCreatingRoom(false); }}
        footer={<>
          <button type="button" className="sf-btn sf-btn-ghost" disabled={submittingRoom} onClick={() => setCreatingRoom(false)}>取消</button>
          <button type="button" className="sf-btn sf-btn-primary" disabled={!newRoomName.trim() || submittingRoom} onClick={() => void createRoom()}>
            <BusyLabel busy={submittingRoom} pending="创建中…">创建并进入</BusyLabel>
          </button>
        </>}>
        <label className="sf-chat-room-field">讨论组名称
          <input className="sf-input" data-dialog-focus placeholder="例如，联调专项组" value={newRoomName}
            onChange={e => setNewRoomName(e.target.value)} onKeyDown={onCreateEnter} disabled={submittingRoom} />
        </label>
        <label className="sf-chat-room-field">讨论主题（可选）
          <input className="sf-input" value={newRoomTopic} onChange={e => setNewRoomTopic(e.target.value)}
            onKeyDown={onCreateEnter} disabled={submittingRoom} />
        </label>
        {createError && <Feedback tone="danger" message={createError} onDismiss={() => setCreateError("")} />}
      </SfGlassModal>
      {preview && <SfGlassModal open width={920} title={preview.name || "图片预览"}
        subtitle={Math.ceil(preview.size / 1024) + " KB"} onClose={() => setPreview(null)}>
        <img className="sf-chat-preview" src={preview.dataUrl} alt={preview.name} />
      </SfGlassModal>}
    </>
  );
}
