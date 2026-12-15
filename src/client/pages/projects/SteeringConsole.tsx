import { BusyLabel } from "../../components/BusyLabel.tsx";
import { Feedback } from "../../components/Feedback.tsx";
import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish, jsonRequestInit, type BotBriefDto, type ProjectMembershipDto, type RoomDto,
  type RoomMessageAttachmentDto, type RoomMessageDto, type StreamDto,
} from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { SfGlassModal } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler } from "../../utils/keyboard.ts";
import { ChatComposer, emptyDraft, type ChatDraft, type DraftPatch } from "./ChatComposer.tsx";
import { ChatMessage, shortThreadTag } from "./ChatMessage.tsx";
import { steeringStyles } from "./steeringStyles.ts";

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

// Polling returns a rolling window. Use message identity rather than the list
// length so that a new message still counts when the oldest item drops off.
function useConversationScroll(roomId: string, threadId: string, messages: readonly RoomMessageDto[]) {
  const list = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const last = useRef<string | undefined>(undefined);
  const [unread, setUnread] = useState<number | null>(null);

  function jump() {
    pinned.current = true;
    setUnread(null);
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }
  function onScroll() {
    const el = list.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 28;
    setUnread(count => pinned.current ? null : count ?? 0);
  }
  useLayoutEffect(() => {
    jump();
    last.current = undefined;
  }, [roomId, threadId]);
  useLayoutEffect(() => {
    const newest = messages.at(-1)?.messageId;
    if (newest === last.current) return;
    if (pinned.current) jump();
    else if (newest) {
      const index = messages.findIndex(m => m.messageId === last.current);
      setUnread(count => (count ?? 0) + messages.length - index - 1);
    }
    last.current = newest;
  }, [messages]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el || typeof ResizeObserver !== "function") return;
    // The bottom follows late image loads and the composer growing/shrinking.
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
      else if (el.scrollHeight <= el.clientHeight) jump();
    });
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, []);
  return { list, onScroll, jump, unread };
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
  readonly openSession?: (sessionId: string) => void;
  readonly onError: (err: { readonly code: string; readonly message: string }) => void;
  readonly onNotice: (msg: string) => void;
}): ReactNode {
  // ProjectsPage keys this component by project. Drafts live only as long as
  // their project, and each async edit captures its originating room.
  const [drafts, setDrafts] = useState<Readonly<Record<string, ChatDraft>>>({});
  const [preview, setPreview] = useState<RoomMessageAttachmentDto | null>(null);
  const [sending, setSending] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [creatingRoom, setCreatingRoom] = useState(false);
  const [newRoomName, setNewRoomName] = useState("");
  const [newRoomTopic, setNewRoomTopic] = useState("");
  const [submittingRoom, setSubmittingRoom] = useState(false);
  const [createError, setCreateError] = useState("");
  const [threadFilter, setThreadFilter] = useState<{ room: string; id: string } | null>(null);
  const roomId = props.selectedRoomId ?? "";
  const room = props.rooms.find(r => r.roomId === roomId);
  const main = Boolean(roomId && roomId === props.steeringRoomId);
  const draft = drafts[roomId] ?? emptyDraft;
  const busy = sending || !!retryingId || submittingRoom;
  const filterOpen = threadFilter?.room === roomId;
  const threadId = filterOpen ? threadFilter.id : "";
  const messages = useMemo(() => props.messages.filter(m => m.roomId === roomId), [props.messages, roomId]);
  const threads = useMemo(() => threadChoices(messages), [messages]);
  const visible = useMemo(() => threadId ? messages.filter(m => threadOf(m) === threadId) : messages, [messages, threadId]);
  const scroll = useConversationScroll(roomId, threadId, visible);
  const activeSteeringMembers = useMemo(
    () =>
      props.memberships
        .filter((m) => m.status === "active" && (m.role === "pm" || m.role === "leader"))
        .slice()
        .sort((a, b) => (a.role === b.role ? (a.streamName ?? "").localeCompare(b.streamName ?? "", "zh-CN") : a.role === "pm" ? -1 : 1)),
    [props.memberships],
  );

  const roomOptions = props.rooms.map(r => {
    const pending = drafts[r.roomId];
    const hasDraft = pending && (pending.body || pending.attachments.length);
    const info = r.roomId === props.steeringRoomId ? "主讨论组" : r.topic || "项目讨论组";
    return { value: r.roomId, label: r.name, hint: (hasDraft ? "草稿 · " : "") + info };
  });

  function update(patch: DraftPatch) {
    setDrafts(all => {
      const current = all[roomId] ?? emptyDraft;
      return { ...all, [roomId]: { ...current, ...(typeof patch === "function" ? patch(current) : patch) } };
    });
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

  async function send() {
    const { body, kind, recipient, attachments, reply } = draft;
    if (!roomId || sending || (!body.trim() && !attachments.length) || attachments.some(att => !att.dataUrl)) return;
    const payload: Record<string, unknown> = { body: body.trim() || "（图片）", kind };
    if (attachments.length) payload.attachments = attachments;
    if (main) {
      if (reply) payload.threadId = reply.threadId;
      if (recipient !== "default") payload.mentions = [recipient];
      if (recipient === "none") payload.deliveryMode = "record_only";
    }
    const path = main ? "/projects/" + encodeURIComponent(props.projectKey) + "/steering/post"
      : "/rooms/" + encodeURIComponent(roomId) + "/messages";
    setSending(true);
    try {
      const res = await fetchSuperfish<RoomMessageDto>(path, jsonRequestInit(payload));
      if (!res.ok) {
        update({ error: "消息发送失败：" + res.message });
        return;
      }
      update({ body: "", reply: null, attachments: [], error: "" });
      if (threadId && threadId !== reply?.threadId) setThreadFilter(null);
      scroll.jump();
      await Promise.all([props.onMessagesChanged(), main && props.onProjectChanged()]);
    } finally {
      setSending(false);
    }
  }

  const handleRetry = async (messageId: string): Promise<void> => {
    if (retryingId) return;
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
    props.onNotice("已重新尝试向目标成员投递该条推进消息");
    await Promise.all([props.onMessagesChanged(), props.onProjectChanged()]);
  };


  const title = room?.name || (main ? "项目推进小组" : "选择讨论组");
  const onCreateEnter = createEnterHandler(() => void createRoom());
  return (
    <>
      <style>{steeringStyles}</style>
      <section className="sf-glass sf-chat" aria-label="项目讨论">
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
              {activeSteeringMembers.length} 位成员 · 可定向唤醒会话
            </small> : <small title={room?.topic}>{room?.topic || "项目专项讨论组"}</small>}
          </div>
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
                    onPreview={setPreview} onRetry={() => void handleRetry(m.messageId)} openSession={props.openSession} />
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
          sending={sending} unavailable={!roomId} onSend={() => void send()} onPreview={setPreview} />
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
