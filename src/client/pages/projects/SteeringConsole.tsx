/**
 * Live Multi-Session Project Steering Console (`src/client/pages/projects/SteeringConsole.tsx`).
 *
 * Replaces the static room chat pane with a live collaborative command deck:
 *  - Shows active core steering members (PM + Stream Leaders), room switcher, new room form,
 *    and thread filtering.
 *  - Renders messages with role badges, localized mention pills, thread tags, delivery status
 *    receipts (expandable per-target details), hop circuit-breaker alerts, retry dispatch,
 *    and one-click "continue thread" (resetting human hopCount=0).
 *  - Supports targeted (`member:...`), broadcast (`all`), default (PM -> Leaders), and
 *    record-only (`none`) posting via `POST /projects/:key/steering/post`, with strict
 *    IME composition guard on Enter submission.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  fetchSuperfish,
  jsonRequestInit,
  type ProjectMembershipDto,
  type RoomDto,
  type RoomMessageAttachmentDto,
  type RoomMessageDto,
  type SteeringTargetReceiptDto,
  type StreamDto,
} from "../../api.ts";
import { Badge, SfGlassModal, type Tone } from "../../components/Primitives.tsx";
import { SfSelect, type SfSelectOption } from "../../components/SfSelect.tsx";
import { DELIVERY_STATUS_META, MSG_KIND_LABEL, PROJECT_ROLE_META } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { createEnterHandler } from "../../utils/keyboard.ts";

const MSG_KIND_OPTIONS: readonly SfSelectOption<"broadcast" | "decision" | "handoff" | "status">[] = [
  { value: "broadcast", label: MSG_KIND_LABEL.broadcast!.label },
  { value: "decision", label: "目标/权重拍板" },
  { value: "handoff", label: MSG_KIND_LABEL.handoff!.label },
  { value: "status", label: MSG_KIND_LABEL.status!.label },
];

// —— 图片附件约束（与后端 host/room-attachment-validation.ts 保持一致）——
const ATTACHMENT_MAX_COUNT = 4;
const ATTACHMENT_MAX_DATA_URL_LENGTH = 2_000_000;
const ATTACHMENT_MIMES: readonly string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

type PendingAttachment = RoomMessageAttachmentDto;

function newAttachmentId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    /* fall through to timestamp id */
  }
  return `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
    reader.readAsDataURL(file);
  });
}

function shortThreadTag(threadId: string): string {
  const clean = threadId.trim();
  if (clean.length <= 8) return `#${clean}`;
  return `#${clean.slice(-6)}`;
}

function extractTargets(detail: Record<string, unknown> | undefined): readonly SteeringTargetReceiptDto[] {
  if (!detail || !Array.isArray(detail.targets)) return [];
  const out: SteeringTargetReceiptDto[] = [];
  for (const item of detail.targets) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.botName !== "string") continue;
    out.push({
      membershipId: typeof rec.membershipId === "string" ? rec.membershipId : "",
      botId: typeof rec.botId === "string" ? rec.botId : "",
      botName: rec.botName,
      role: rec.role === "pm" || rec.role === "leader" ? rec.role : "worker",
      hostSessionId: typeof rec.hostSessionId === "string" ? rec.hostSessionId : null,
      autoSpawned: rec.autoSpawned === true,
      status: rec.status === "delivered" || rec.status === "failed" ? rec.status : "skipped",
      code: typeof rec.code === "string" ? rec.code : undefined,
      reason: typeof rec.reason === "string" ? rec.reason : undefined,
      requestId: typeof rec.requestId === "string" ? rec.requestId : undefined,
    });
  }
  return out;
}

function formatMentionLabel(
  token: string,
  memberships: readonly ProjectMembershipDto[],
  streams: readonly StreamDto[],
): string {
  const norm = token.trim();
  const lower = norm.toLowerCase();
  if (lower === "all" || lower === "@all") return "@所有人";
  if (lower === "none" || lower === "@none") return "仅留痕";
  if (lower === "role:pm") return "@项目经理";
  if (lower === "role:leader") return "@全体负责人";
  if (norm.startsWith("member:")) {
    const id = norm.slice(7);
    const found = memberships.find((m) => m.membershipId === id);
    return found ? `@${found.botName}` : "@指定成员";
  }
  if (norm.startsWith("bot:")) {
    const id = norm.slice(4);
    const found = memberships.find((m) => m.botId === id);
    return found ? `@${found.botName}` : "@指定成员";
  }
  if (norm.startsWith("stream:")) {
    const id = norm.slice(7);
    const found = streams.find((s) => s.streamId === id);
    return found ? `@${found.name}负责人` : "@指定工作线";
  }
  return norm.startsWith("@") ? norm : `@${norm}`;
}

function resolveDeliveryBadge(m: RoomMessageDto): { readonly label: string; readonly tone: Tone } | null {
  if (!m.deliveryStatus) return null;
  const detail = m.deliveryDetail;
  const blockedByHop = detail?.blockedByHopLimit === true;
  if (m.deliveryStatus === "skipped" && blockedByHop) {
    return { label: "已熔断（已达 2 跳上限，待您介入）", tone: "warn" };
  }
  const targets = extractTargets(detail);
  if (m.deliveryStatus === "failed" && targets.some((t) => t.code === "SESSION_ARCHIVED")) {
    return { label: "投递失败（会话已归档）", tone: "danger" };
  }
  const meta = DELIVERY_STATUS_META[m.deliveryStatus];
  return meta ? { label: meta.label, tone: meta.tone } : null;
}

export function SteeringConsole(props: {
  readonly projectKey: string;
  readonly projectId: string;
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
  const [msgBody, setMsgBody] = useState<string>("");
  const [msgKind, setMsgKind] = useState<"broadcast" | "decision" | "handoff" | "status">("broadcast");
  const [recipient, setRecipient] = useState<string>("default");
  const [replyThreadId, setReplyThreadId] = useState<string | null>(null);
  const [filterThreadId, setFilterThreadId] = useState<string>("");
  const [sending, setSending] = useState<boolean>(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [expandedReceiptIds, setExpandedReceiptIds] = useState<Readonly<Record<string, boolean>>>({});
  const [pendingAttachments, setPendingAttachments] = useState<readonly PendingAttachment[]>([]);
  const pendingAttachmentsRef = useRef<readonly PendingAttachment[]>([]);
  const [previewAttachment, setPreviewAttachment] = useState<RoomMessageAttachmentDto | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Create sub-room form
  const [creatingRoom, setCreatingRoom] = useState<boolean>(false);
  const [newRoomName, setNewRoomName] = useState<string>("");
  const [newRoomTopic, setNewRoomTopic] = useState<string>("");
  const [submittingRoom, setSubmittingRoom] = useState<boolean>(false);

  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // —— 对话窗滚动行为：贴底时新消息自动跟随，翻上去看历史时不打扰 ——
  const listRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef<boolean>(true);
  const prevLenRef = useRef<number>(0);
  const [atBottom, setAtBottom] = useState<boolean>(true);
  const [unseenCount, setUnseenCount] = useState<number>(0);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto"): void => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    setAtBottom(true);
    setUnseenCount(0);
  }, []);

  const handleListScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 32;
    stickRef.current = nearBottom;
    setAtBottom(nearBottom);
    if (nearBottom) setUnseenCount(0);
  };

  // —— 图片附件：选图 / 粘贴 / 拖拽 → 校验 → 追加到待发送列表 ——
  const addImageFiles = useCallback(
    async (files: readonly File[]): Promise<void> => {
      for (const file of files) {
        const mime = (file.type || "").toLowerCase();
        const label = file.name || "粘贴的图片";
        if (!ATTACHMENT_MIMES.includes(mime)) {
          props.onError({
            code: "ATTACHMENT_REJECTED",
            message: `不支持的图片格式「${label}」（${mime || "未知 mime"}）：仅支持 PNG / JPEG / WebP / GIF`,
          });
          continue;
        }
        if (pendingAttachmentsRef.current.length >= ATTACHMENT_MAX_COUNT) {
          props.onError({
            code: "ATTACHMENT_REJECTED",
            message: `最多只能附加 ${ATTACHMENT_MAX_COUNT} 张图片`,
          });
          break;
        }
        let dataUrl = "";
        try {
          dataUrl = await readFileAsDataUrl(file);
        } catch {
          props.onError({ code: "ATTACHMENT_REJECTED", message: `读取图片「${label}」失败，请重试` });
          continue;
        }
        if (!dataUrl.startsWith("data:image/")) {
          props.onError({ code: "ATTACHMENT_REJECTED", message: `图片「${label}」不是有效的图片数据` });
          continue;
        }
        if (dataUrl.length > ATTACHMENT_MAX_DATA_URL_LENGTH) {
          props.onError({
            code: "ATTACHMENT_REJECTED",
            message: `图片「${label}」过大：编码后 ${dataUrl.length.toLocaleString()} 字符，上限 2,000,000（约 1.5MB）`,
          });
          continue;
        }
        if (pendingAttachmentsRef.current.length >= ATTACHMENT_MAX_COUNT) {
          props.onError({
            code: "ATTACHMENT_REJECTED",
            message: `最多只能附加 ${ATTACHMENT_MAX_COUNT} 张图片`,
          });
          break;
        }
        const next: readonly PendingAttachment[] = [
          ...pendingAttachmentsRef.current,
          { id: newAttachmentId(), name: label, mime, size: file.size, dataUrl },
        ];
        pendingAttachmentsRef.current = next;
        setPendingAttachments(next);
      }
    },
    [props],
  );

  const removePendingAttachment = (id: string): void => {
    const next = pendingAttachmentsRef.current.filter((att) => att.id !== id);
    pendingAttachmentsRef.current = next;
    setPendingAttachments(next);
  };

  const clearPendingAttachments = (): void => {
    pendingAttachmentsRef.current = [];
    setPendingAttachments([]);
  };

  // Strict cross-project draft reset
  useEffect(() => {
    setMsgBody("");
    setMsgKind("broadcast");
    setRecipient("default");
    setReplyThreadId(null);
    setFilterThreadId("");
    setSending(false);
    setRetryingId(null);
    setExpandedReceiptIds({});
    setCreatingRoom(false);
    setNewRoomName("");
    setNewRoomTopic("");
    setSubmittingRoom(false);
    pendingAttachmentsRef.current = [];
    setPendingAttachments([]);
    setPreviewAttachment(null);
  }, [props.projectKey]);

  // Reset thread filter when switching rooms
  useEffect(() => {
    setFilterThreadId("");
    setReplyThreadId(null);
  }, [props.selectedRoomId]);

  const isMainSteeringRoom = Boolean(
    props.selectedRoomId && props.steeringRoomId && props.selectedRoomId === props.steeringRoomId,
  );

  const activeSteeringMembers = useMemo(
    () =>
      props.memberships
        .filter((m) => m.status === "active" && (m.role === "pm" || m.role === "leader"))
        .slice()
        .sort((a, b) => (a.role === b.role ? (a.streamName ?? "").localeCompare(b.streamName ?? "", "zh-CN") : a.role === "pm" ? -1 : 1)),
    [props.memberships],
  );

  const roomOptions: SfSelectOption[] = useMemo(
    () => props.rooms.map((r) => ({ value: r.roomId, label: r.name })),
    [props.rooms],
  );

  const recipientOptions: SfSelectOption[] = useMemo(() => {
    const opts: SfSelectOption[] = [
      { value: "default", label: "默认发给项目经理", hint: "无项目经理时自动发给各工作线负责人" },
      { value: "all", label: "@所有人", hint: "广播给项目经理与全部活跃工作线负责人" },
    ];
    for (const m of activeSteeringMembers) {
      const roleLabel = PROJECT_ROLE_META[m.role]?.label ?? "负责人";
      const streamPart = m.streamName ? ` · ${m.streamName}` : "";
      opts.push({
        value: `member:${m.membershipId}`,
        label: `@${m.botName}`,
        hint: `${roleLabel}${streamPart}`,
      });
    }
    opts.push({ value: "none", label: "仅留痕", hint: "只写入小组记录，不唤醒任何 BOT" });
    return opts;
  }, [activeSteeringMembers]);

  // Keep recipient valid if selected member was removed
  useEffect(() => {
    if (recipient.startsWith("member:") && !recipientOptions.some((o) => o.value === recipient)) {
      setRecipient("default");
    }
  }, [recipient, recipientOptions]);

  const threadOptions: SfSelectOption[] = useMemo(() => {
    const map = new Map<string, { count: number; snippet: string }>();
    for (const m of props.messages) {
      const tid = m.threadId || m.messageId;
      const prev = map.get(tid);
      if (prev) {
        prev.count += 1;
      } else {
        const clean = m.body.replace(/\s+/g, " ").trim();
        map.set(tid, {
          count: 1,
          snippet: clean.length > 18 ? `${clean.slice(0, 18)}…` : clean || "讨论串",
        });
      }
    }
    const items: SfSelectOption[] = [{ value: "", label: `全部对话 (${props.messages.length})` }];
    for (const [tid, info] of map.entries()) {
      items.push({
        value: tid,
        label: `${shortThreadTag(tid)} · ${info.snippet}`,
        hint: `共 ${info.count} 条发言`,
      });
    }
    return items;
  }, [props.messages]);

  const visibleMessages = useMemo(() => {
    if (!filterThreadId) return props.messages;
    return props.messages.filter((m) => (m.threadId || m.messageId) === filterThreadId);
  }, [props.messages, filterThreadId]);

  const currentRoom = useMemo(
    () => props.rooms.find((r) => r.roomId === props.selectedRoomId) ?? null,
    [props.rooms, props.selectedRoomId],
  );

  // 新消息到达：贴着底部就自动跟到底；用户翻上去看历史时只计未读、不强行打扰
  useEffect(() => {
    const len = visibleMessages.length;
    const prevLen = prevLenRef.current;
    prevLenRef.current = len;
    if (len > prevLen) {
      if (stickRef.current) {
        requestAnimationFrame(() => scrollToBottom("auto"));
      } else {
        setUnseenCount((n) => n + (len - prevLen));
      }
    }
  }, [visibleMessages, scrollToBottom]);

  // 切房间 / 切讨论串：回到最新
  useEffect(() => {
    stickRef.current = true;
    setUnseenCount(0);
    setAtBottom(true);
    requestAnimationFrame(() => scrollToBottom("auto"));
  }, [props.selectedRoomId, filterThreadId, scrollToBottom]);

  // 列表高度变化（窗口缩放 / 面板变矮）时，仍贴住底部
  useEffect(() => {
    const el = listRef.current;
    if (!el || typeof ResizeObserver !== "function") return undefined;
    const ro = new ResizeObserver(() => {
      if (stickRef.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleCreateRoom = async (): Promise<void> => {
    if (!newRoomName.trim() || submittingRoom) return;
    setSubmittingRoom(true);
    const res = await fetchSuperfish<RoomDto>(
      "/rooms",
      jsonRequestInit({
        projectId: props.projectId,
        name: newRoomName.trim(),
        topic: newRoomTopic.trim(),
        actor: "owner",
      }),
    );
    setSubmittingRoom(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: `新建讨论组失败：${res.message}` });
      return;
    }
    setCreatingRoom(false);
    setNewRoomName("");
    setNewRoomTopic("");
    props.onNotice(`已新建讨论组「${res.data.name}」`);
    await props.onProjectChanged();
    props.onSelectRoom(res.data.roomId);
  };

  const handleSend = async (): Promise<void> => {
    const trimmed = msgBody.trim();
    const attachmentsToSend = pendingAttachmentsRef.current;
    if (!props.selectedRoomId || (!trimmed && attachmentsToSend.length === 0) || sending) return;
    setSending(true);
    const bodyToSend = trimmed || "（图片）";

    if (isMainSteeringRoom) {
      const payload: Record<string, unknown> = {
        body: bodyToSend,
        kind: msgKind,
      };
      if (attachmentsToSend.length > 0) payload.attachments = attachmentsToSend;
      if (replyThreadId) payload.threadId = replyThreadId;
      if (recipient === "none") {
        payload.deliveryMode = "record_only";
        payload.mentions = ["none"];
      } else if (recipient === "all") {
        payload.mentions = ["all"];
      } else if (recipient.startsWith("member:")) {
        payload.mentions = [recipient];
      }

      const res = await fetchSuperfish<RoomMessageDto>(
        `/projects/${encodeURIComponent(props.projectKey)}/steering/post`,
        jsonRequestInit(payload),
      );
      setSending(false);
      if (!res.ok) {
        props.onError({ code: res.code, message: `发言发送失败：${res.message}` });
        return;
      }
      setMsgBody("");
      clearPendingAttachments();
      await Promise.all([props.onMessagesChanged(), props.onProjectChanged()]);
      scrollToBottom("smooth");
      return;
    }

    // Secondary sub-room fallback
    const res = await fetchSuperfish<RoomMessageDto>(
      `/rooms/${encodeURIComponent(props.selectedRoomId)}/messages`,
      jsonRequestInit({
        body: bodyToSend,
        kind: msgKind,
        ...(attachmentsToSend.length > 0 ? { attachments: attachmentsToSend } : {}),
      }),
    );
    setSending(false);
    if (!res.ok) {
      props.onError({ code: res.code, message: `发言发送失败：${res.message}` });
      return;
    }
    setMsgBody("");
    clearPendingAttachments();
    await props.onMessagesChanged();
    scrollToBottom("smooth");
  };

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

  const findSenderMembership = (m: RoomMessageDto): ProjectMembershipDto | null => {
    if (m.sessionUid) {
      const bySess = props.memberships.find((x) => x.sessionUid === m.sessionUid && x.status === "active");
      if (bySess) return bySess;
    }
    if (m.botId) {
      const byBot = props.memberships.find((x) => x.botId === m.botId && x.status === "active");
      if (byBot) return byBot;
    }
    return null;
  };

  return (
    <section
      className="sf-glass"
      style={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        height: "100%",
        overflow: "hidden",
      }}
    >
      {/* Top Bar: Electronic Hatch Header + Presence + Room Switcher + Thread Filter + Create Room */}
      <div className="sf-tech-head" style={{ flexWrap: "wrap", alignItems: "flex-start", flexShrink: 0 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
            <span className="sf-led" data-tone={activeSteeringMembers.length > 0 ? "live" : undefined} aria-hidden="true" />
            <span className="sf-tech-code">// CMD</span>
            <strong style={{ fontSize: 16, fontWeight: 700 }}>{currentRoom?.name || "项目推进小组"}</strong>
            {isMainSteeringRoom && (
              <span className="sf-coord" data-tone={activeSteeringMembers.length > 0 ? "accent" : "neutral"}>
                {activeSteeringMembers.length} 在线
              </span>
            )}
          </div>
          <div style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
            {isMainSteeringRoom
              ? "实时协同指挥 · 发言定向唤醒原生会话"
              : currentRoom?.topic || "项目专项讨论组"}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
          {threadOptions.length > 2 && (
            <SfSelect
              ariaLabel="按讨论串筛选"
              value={filterThreadId}
              options={threadOptions}
              onChange={setFilterThreadId}
              style={{ minWidth: 114 }}
            />
          )}
          {props.rooms.length > 1 && props.selectedRoomId && (
            <SfSelect
              ariaLabel="切换讨论组"
              value={props.selectedRoomId}
              options={roomOptions}
              onChange={props.onSelectRoom}
              style={{ minWidth: 116 }}
            />
          )}
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={() => setCreatingRoom((v) => !v)}
          >
            {creatingRoom ? "取消" : "+ 讨论组"}
          </button>
        </div>
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1, minHeight: 0, padding: "9px 11px 10px" }}>

      {/* Collapsible New Room Form */}
      {creatingRoom && (
        <div className="sf-well" style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", padding: "7px 9px", flexShrink: 0 }}>
          <input
            className="sf-input"
            style={{ flex: 1, minWidth: 120 }}
            placeholder="讨论组名称（如 联调专项组）"
            value={newRoomName}
            onChange={(e) => setNewRoomName(e.target.value)}
            onKeyDown={createEnterHandler(
              () => void handleCreateRoom(),
              { guard: () => Boolean(newRoomName.trim()) },
            )}
          />
          <input
            className="sf-input"
            style={{ flex: 1.2, minWidth: 130 }}
            placeholder="议题说明（可选）"
            value={newRoomTopic}
            onChange={(e) => setNewRoomTopic(e.target.value)}
            onKeyDown={createEnterHandler(
              () => void handleCreateRoom(),
              { guard: () => Boolean(newRoomName.trim()) },
            )}
          />
          <button
            type="button"
            className="sf-btn sf-btn-primary sf-btn-sm"
            disabled={!newRoomName.trim() || submittingRoom}
            onClick={() => void handleCreateRoom()}
          >
            {submittingRoom ? "创建中…" : "创建"}
          </button>
        </div>
      )}

      {/* Message Stream (Full-height recessed optical telemetry well, zero nested boxes) */}
      <div
        ref={listRef}
        onScroll={handleListScroll}
        className="sf-pane-scroll sf-well"
        style={{
          flex: 1,
          minHeight: 180,
          display: "flex",
          flexDirection: "column",
          padding: "4px 11px",
        }}
      >
        {visibleMessages.length === 0 ? (
          <div style={{ color: "var(--sf-ink-3)", fontSize: 16, padding: "28px 12px", textAlign: "center" }}>
            {filterThreadId
              ? "当前筛选的讨论串暂无消息。"
              : "推进小组尚无讨论记录。您可以在下方选择定向接收对象或 @所有人，与项目经理及各工作线负责人实时敲定总目标、拆解关键成果并推进交付。"}
          </div>
        ) : (
          visibleMessages.map((m) => {
            const km = MSG_KIND_LABEL[m.kind] ?? { label: "讨论", tone: "neutral" as const };
            const isHuman = !m.botId && !m.sessionUid && (m.actor === "owner" || m.actor === "human");
            const senderMember = isHuman ? null : findSenderMembership(m);
            const senderRoleMeta = senderMember ? PROJECT_ROLE_META[senderMember.role] : null;
            const senderName = isHuman ? "您" : (m.botName || m.actor);

            const deliveryBadge = resolveDeliveryBadge(m);
            const targets = extractTargets(m.deliveryDetail);
            const detailReason = typeof m.deliveryDetail?.reason === "string" ? m.deliveryDetail.reason : null;
            const hasReceiptDetail = targets.length > 0 || Boolean(detailReason);
            const receiptExpanded = Boolean(expandedReceiptIds[m.messageId]);
            const canRetry =
              isMainSteeringRoom
              && (m.deliveryStatus === "failed" || m.deliveryStatus === "skipped" || m.deliveryStatus === "partial");
            const effectiveThreadId = m.threadId || m.messageId;
            const mentions = Array.isArray(m.mentions) ? m.mentions : [];

            return (
              <div
                key={m.messageId}
                style={{
                  padding: "9px 2px",
                  borderBottom: "1px solid var(--sf-hairline)",
                  background: m.kind === "decision" ? "var(--sf-zone-soft)" : "transparent",
                  borderRadius: m.kind === "decision" ? 8 : 0,
                  paddingLeft: m.kind === "decision" ? 9 : 2,
                  paddingRight: m.kind === "decision" ? 9 : 2,
                  marginTop: m.kind === "decision" ? 4 : 0,
                  marginBottom: m.kind === "decision" ? 4 : 0,
                  display: "flex",
                  flexDirection: "column",
                  gap: 5,
                }}
              >
                {/* Header: Sender + Role + Kind + Mentions + Time */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 16, color: isHuman ? "var(--sf-accent)" : "var(--sf-ink)" }}>
                      {senderName}
                    </strong>
                    {senderRoleMeta && (
                      <Badge tone={senderRoleMeta.tone}>
                        {senderMember?.role === "leader" && senderMember.streamName
                          ? `${senderMember.streamName}负责人`
                          : senderRoleMeta.label}
                      </Badge>
                    )}
                    <Badge tone={km.tone}>{km.label}</Badge>
                    {mentions.map((tk) => (
                      <Badge key={tk} tone={tk === "none" ? "neutral" : "accent"}>
                        {formatMentionLabel(tk, props.memberships, props.streams)}
                      </Badge>
                    ))}
                    {m.threadId && (
                      <button
                        type="button"
                        onClick={() =>
                          setFilterThreadId((prev) => (prev === effectiveThreadId ? "" : effectiveThreadId))
                        }
                        title="点击按此讨论串筛选"
                        style={{
                          appearance: "none",
                          border: "1px solid var(--sf-border)",
                          background: "var(--sf-bg)",
                          color: "var(--sf-ink-3)",
                          borderRadius: 6,
                          padding: "1px 6px",
                          fontSize: 16,
                          cursor: "pointer",
                        }}
                      >
                        {shortThreadTag(effectiveThreadId)}
                      </button>
                    )}
                  </div>
                  <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
                    {formatIso(m.createdAt, "short")}
                  </span>
                </div>

                {/* Body */}
                <div style={{ fontSize: 16, whiteSpace: "pre-wrap", wordBreak: "break-word", color: "var(--sf-ink)" }}>
                  {m.body}
                </div>

                {/* Image Attachments: thumbnail, click to enlarge */}
                {m.attachments && m.attachments.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-start" }}>
                    {m.attachments.map((att, idx) => (
                      <img
                        key={att.id || `${m.messageId}-att-${idx}`}
                        src={att.dataUrl}
                        alt={att.name}
                        title={`${att.name}（点击放大）`}
                        loading="lazy"
                        onClick={() => setPreviewAttachment(att)}
                        style={{
                          maxWidth: 220,
                          maxHeight: 160,
                          borderRadius: 6,
                          cursor: "zoom-in",
                          border: "1px solid var(--sf-hairline)",
                          display: "block",
                        }}
                      />
                    ))}
                  </div>
                )}

                {/* Footer: Delivery Receipt + Actions */}
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    {deliveryBadge && (
                      hasReceiptDetail ? (
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedReceiptIds((prev) => ({
                              ...prev,
                              [m.messageId]: !prev[m.messageId],
                            }))
                          }
                          title="点击查看逐目标投递回执详情"
                          style={{
                            appearance: "none",
                            border: "none",
                            background: "transparent",
                            padding: 0,
                            cursor: "pointer",
                          }}
                        >
                          <Badge tone={deliveryBadge.tone}>
                            {deliveryBadge.label}
                            {targets.length > 0 ? ` (${targets.filter((t) => t.status === "delivered").length}/${targets.length})` : ""}
                          </Badge>
                        </button>
                      ) : (
                        <Badge tone={deliveryBadge.tone}>{deliveryBadge.label}</Badge>
                      )
                    )}
                    {canRetry && (
                      <button
                        type="button"
                        className="sf-btn"
                        style={{ padding: "2px 8px", fontSize: 16 }}
                        disabled={retryingId === m.messageId}
                        onClick={() => void handleRetry(m.messageId)}
                      >
                        {retryingId === m.messageId ? "重试中…" : "重试投递"}
                      </button>
                    )}
                  </div>

                  {isMainSteeringRoom && (
                    <button
                      type="button"
                      className="sf-btn"
                      style={{ padding: "2px 8px", fontSize: 16 }}
                      onClick={() => {
                        setReplyThreadId(effectiveThreadId);
                        inputRef.current?.focus();
                      }}
                    >
                      接续此讨论串
                    </button>
                  )}
                </div>

                {/* Expanded Per-Target Delivery Receipt Panel */}
                {receiptExpanded && hasReceiptDetail && (
                  <div
                    style={{
                      padding: "7px 9px",
                      borderRadius: 7,
                      background: "var(--sf-bg)",
                      border: "1px solid var(--sf-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 5,
                      fontSize: 16,
                    }}
                  >
                    {detailReason && (
                      <div style={{ color: "var(--sf-ink-2)" }}>回执说明：{detailReason}</div>
                    )}
                    {targets.map((t, idx) => {
                      const tStatus = DELIVERY_STATUS_META[t.status] ?? { label: "未知状态", tone: "neutral" as const };
                      const tRole = PROJECT_ROLE_META[t.role] ?? { label: "执行成员", tone: "neutral" as const };
                      return (
                        <div
                          key={`${t.membershipId || t.botId}-${idx}`}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            alignItems: "center",
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                            <Badge tone={tRole.tone}>{tRole.label}</Badge>
                            <span style={{ fontWeight: 500, color: "var(--sf-ink)" }}>{t.botName}</span>
                            <Badge tone={tStatus.tone}>{tStatus.label}</Badge>
                            {t.autoSpawned && <Badge tone="accent">已自动拉起会话</Badge>}
                            {t.reason && (
                              <span style={{ color: "var(--sf-ink-3)" }}>（{t.reason}）</span>
                            )}
                          </div>
                          {t.hostSessionId && props.openSession && (
                            <button
                              type="button"
                              className="sf-btn"
                              style={{ padding: "1px 7px", fontSize: 16 }}
                              onClick={() => props.openSession!(t.hostSessionId!)}
                            >
                              进入对话
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {!atBottom && (
        <div style={{ display: "flex", justifyContent: "center", flexShrink: 0 }}>
          <button
            type="button"
            className="sf-btn sf-btn-sm"
            onClick={() => scrollToBottom("smooth")}
            title="跳到最新消息"
          >
            {unseenCount > 0 ? `↓ ${unseenCount} 条新消息` : "↓ 回到底部"}
          </button>
        </div>
      )}

      {/* Active Reply Thread Indicator */}
      {replyThreadId && isMainSteeringRoom && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 8,
            padding: "6px 10px",
            borderRadius: 8,
            background: "var(--sf-accent-soft)",
            border: "1px solid var(--sf-accent-border)",
            fontSize: 16,
            color: "var(--sf-accent)",
          }}
        >
          <span>
            正在接续讨论串 <strong>{shortThreadTag(replyThreadId)}</strong>（您发言后将重置自动流转计数）
          </span>
          <button
            type="button"
            className="sf-btn"
            style={{ padding: "2px 8px", fontSize: 16 }}
            onClick={() => setReplyThreadId(null)}
          >
            改为新话题
          </button>
        </div>
      )}

      {/* Composer: Kind + Recipient + Textarea + Send */}
      <div
        style={{ display: "flex", flexDirection: "column", gap: 7 }}
        onDragOver={(e) => {
          e.preventDefault();
          if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={(e) => {
          e.preventDefault();
          const files: File[] = [];
          const list = e.dataTransfer?.files;
          if (list) {
            for (let i = 0; i < list.length; i += 1) {
              const file = list.item(i);
              if (file) files.push(file);
            }
          }
          if (files.length > 0) void addImageFiles(files);
        }}
      >
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <SfSelect
            ariaLabel="消息类型"
            value={msgKind}
            options={MSG_KIND_OPTIONS}
            onChange={setMsgKind}
            style={{ minWidth: 126 }}
          />
          {isMainSteeringRoom && (
            <SfSelect
              ariaLabel="接收对象"
              value={recipient}
              options={recipientOptions}
              onChange={setRecipient}
              style={{ minWidth: 185 }}
            />
          )}
          <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
            回车发送 · Shift+回车换行 · 可粘贴或拖拽图片
          </span>
        </div>

        {/* Pending Attachments Preview (above the textarea) */}
        {pendingAttachments.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            {pendingAttachments.map((att) => (
              <div key={att.id} style={{ position: "relative", width: 60, height: 60, flexShrink: 0 }}>
                <img
                  src={att.dataUrl}
                  alt={att.name}
                  title={`${att.name}（${Math.max(1, Math.round(att.size / 1024))} KB）`}
                  style={{
                    width: 60,
                    height: 60,
                    objectFit: "cover",
                    borderRadius: 8,
                    border: "1px solid var(--sf-hairline)",
                    display: "block",
                  }}
                />
                <button
                  type="button"
                  aria-label={`移除图片 ${att.name}`}
                  title="移除该图片"
                  onClick={() => removePendingAttachment(att.id)}
                  style={{
                    position: "absolute",
                    top: -7,
                    right: -7,
                    width: 20,
                    height: 20,
                    borderRadius: "50%",
                    border: "1px solid var(--sf-border)",
                    background: "var(--sf-bg)",
                    color: "var(--sf-ink)",
                    fontSize: 14,
                    lineHeight: "16px",
                    padding: 0,
                    cursor: "pointer",
                  }}
                >
                  ×
                </button>
              </div>
            ))}
            <span style={{ fontSize: 16, color: "var(--sf-ink-3)" }}>
              待发送 {pendingAttachments.length} 张图片（最多 {ATTACHMENT_MAX_COUNT} 张）
            </span>
          </div>
        )}

        <div style={{ display: "flex", gap: 8, alignItems: "flex-end", minWidth: 0 }}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            style={{ display: "none" }}
            onChange={(e) => {
              const input = e.currentTarget;
              const files = input.files ? Array.from(input.files) : [];
              input.value = "";
              if (files.length > 0) void addImageFiles(files);
            }}
          />
          <textarea
            ref={inputRef}
            className="sf-textarea"
            rows={2}
            style={{ flex: 1, minWidth: 0, fontFamily: "var(--sf-font-sans)" }}
            placeholder={
              isMainSteeringRoom
                ? "在推进小组发言（对齐总目标、关键成果、权重或直接 @ 指定成员）…"
                : "在讨论组发言…"
            }
            value={msgBody}
            disabled={sending}
            onChange={(e) => setMsgBody(e.target.value)}
            onPaste={(e) => {
              const items = e.clipboardData?.items;
              if (!items || items.length === 0) return;
              const files: File[] = [];
              for (let i = 0; i < items.length; i += 1) {
                const item = items[i];
                if (item && item.kind === "file" && item.type.startsWith("image/")) {
                  const file = item.getAsFile();
                  if (file) files.push(file);
                }
              }
              if (files.length === 0) return;
              e.preventDefault();
              void addImageFiles(files);
            }}
            onKeyDown={createEnterHandler(
              () => void handleSend(),
              { allowShiftNewline: true },
            )}
          />
          <button
            type="button"
            className="sf-btn"
            style={{ flexShrink: 0, height: 36 }}
            title="选择图片（也可直接粘贴或拖拽到输入框）"
            disabled={sending || !props.selectedRoomId}
            onClick={() => fileInputRef.current?.click()}
          >
            ＋图片
          </button>
          <button
            type="button"
            className="sf-btn sf-btn-primary"
            style={{ flexShrink: 0, height: 36 }}
            disabled={sending || (!msgBody.trim() && pendingAttachments.length === 0) || !props.selectedRoomId}
            onClick={() => void handleSend()}
          >
            {sending ? "发送中…" : "发送"}
          </button>
        </div>
      </div>
      </div>

      {/* Image lightbox: portalled overlay, click backdrop / 关闭 / Esc to dismiss */}
      {previewAttachment && (
        <SfGlassModal
          open
          title={previewAttachment.name || "图片预览"}
          subtitle="点击背景、关闭按钮或按 Esc 关闭"
          onClose={() => setPreviewAttachment(null)}
          width={920}
        >
          <div style={{ display: "flex", justifyContent: "center", alignItems: "center", minHeight: 120 }}>
            <img
              src={previewAttachment.dataUrl}
              alt={previewAttachment.name}
              style={{
                maxWidth: "100%",
                maxHeight: "70vh",
                objectFit: "contain",
                borderRadius: 8,
                border: "1px solid var(--sf-hairline)",
                background: "var(--sf-bg)",
              }}
            />
          </div>
        </SfGlassModal>
      )}
    </section>
  );
}
