import { BusyLabel } from "../../components/BusyLabel.tsx";
import { useId, useState, type ReactNode } from "react";
import type {
  BotBriefDto, ProjectMembershipDto, RoomMessageAttachmentDto, RoomMessageDto, RoomSessionLinkDto, SteeringRemoteTaskState,
  SteeringTargetReceiptDto, StreamDto,
} from "../../api.ts";
import { ChevronDownIcon, Glyph } from "../../components/Icons.tsx";
import { Badge, type Tone } from "../../components/Primitives.tsx";
import { DELIVERY_STATUS_META, MSG_KIND_LABEL, PROJECT_ROLE_META, REMOTE_TARGET_STATE_META } from "../../i18n-labels.ts";
import { formatIso } from "../../utils/format.ts";
import { Diver } from "../bots/Mariners.tsx";
import { roomMessageLinks, roomSessionLinkState } from "./roomSessionLinks.ts";
import { resolveRoomMessageSpeaker } from "./speaker.ts";

export function shortThreadTag(threadId: string): string {
  const clean = threadId.trim();
  if (clean.length <= 8) return `#${clean}`;
  return `#${clean.slice(-6)}`;
}

const TARGET_STATUSES: ReadonlySet<SteeringTargetReceiptDto["status"]> = new Set([
  "queued", "delivered", "unavailable", "failed", "skipped",
]);

const REMOTE_TASK_STATES: ReadonlySet<SteeringRemoteTaskState> = new Set([
  "queued", "submitted", "accepted", "running", "completed", "replied", "failed",
]);

function asRemoteTaskState(raw: unknown): SteeringRemoteTaskState | undefined {
  return typeof raw === "string" && REMOTE_TASK_STATES.has(raw as SteeringRemoteTaskState)
    ? (raw as SteeringRemoteTaskState)
    : undefined;
}

/** v3.2 additive receipt fields: local BOT targets never carry any of them. */
function isRemoteTarget(target: SteeringTargetReceiptDto): boolean {
  return target.remoteState !== undefined || target.taskId !== undefined || target.nodeId !== undefined;
}

/** Per-target remote state label; falls back to the legacy target status when remoteState is absent. */
function remoteTargetMeta(target: SteeringTargetReceiptDto): { readonly label: string; readonly tone: Tone } {
  if (target.status === "failed" || target.remoteState === "failed") return { label: "远端任务失败", tone: "danger" };
  if (target.artifactsWarning) return { label: "远端已回执 · 产物未回传", tone: "warn" };
  const meta = target.remoteState ? REMOTE_TARGET_STATE_META[target.remoteState] : undefined;
  if (meta) return meta;
  if (target.status === "delivered") return { label: "远端已回执", tone: "ok" };
  return { label: "待远端回执", tone: "accent" };
}

function extractTargets(detail: Record<string, unknown> | undefined): readonly SteeringTargetReceiptDto[] {
  if (!detail || !Array.isArray(detail.targets)) return [];
  const out: SteeringTargetReceiptDto[] = [];
  for (const item of detail.targets) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.botName !== "string") continue;
    const rawStatus = typeof rec.status === "string" ? rec.status : "";
    out.push({
      membershipId: typeof rec.membershipId === "string" ? rec.membershipId : "",
      botId: typeof rec.botId === "string" ? rec.botId : "",
      botName: rec.botName,
      role: rec.role === "pm" || rec.role === "leader" ? rec.role : "worker",
      hostSessionId: typeof rec.hostSessionId === "string" ? rec.hostSessionId : null,
      autoSpawned: rec.autoSpawned === true,
      status: (TARGET_STATUSES.has(rawStatus as SteeringTargetReceiptDto["status"])
        ? rawStatus
        : "skipped") as SteeringTargetReceiptDto["status"],
      code: typeof rec.code === "string" ? rec.code : undefined,
      reason: typeof rec.reason === "string" ? rec.reason : undefined,
      requestId: typeof rec.requestId === "string" ? rec.requestId : undefined,
      acceptedAt: typeof rec.acceptedAt === "string" ? rec.acceptedAt : undefined,
      confirmedAt: typeof rec.confirmedAt === "string" ? rec.confirmedAt : undefined,
      taskId: typeof rec.taskId === "string" ? rec.taskId : undefined,
      nodeId: typeof rec.nodeId === "string" ? rec.nodeId : undefined,
      nodeName: typeof rec.nodeName === "string" ? rec.nodeName : undefined,
      remoteState: asRemoteTaskState(rec.remoteState),
      artifactsWarning: typeof rec.artifactsWarning === "string" && rec.artifactsWarning.trim()
        ? rec.artifactsWarning.trim()
        : undefined,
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
    return { label: "已达自动流转上限 · 待你放行此条", tone: "warn" };
  }
  const targets = extractTargets(detail);
  if (m.deliveryStatus === "failed" && targets.some((t) => t.code === "SESSION_ARCHIVED")) {
    return { label: "投递失败（会话已归档）", tone: "danger" };
  }
  if ((m.deliveryStatus === "unavailable" || m.deliveryStatus === "failed") && targets.some((t) => t.status === "unavailable")) {
    return { label: "未送达（目标会话无可用模型）", tone: "danger" };
  }
  // v3.2 remote-station receipts: remote-aware wording only when every target is remote.
  // Local and mixed target lists keep the original delivery wording; the expandable receipts
  // still show each remote target's own state / node / task id.
  const remote = targets.filter(isRemoteTarget);
  if (remote.length > 0 && remote.length === targets.length
    && remote.some((t) => t.status === "failed" || t.remoteState === "failed")) {
    return { label: "远端任务失败", tone: "danger" };
  }
  if (targets.some((t) => t.artifactsWarning)) {
    return { label: "远端已回执 · 产物未回传", tone: "warn" };
  }
  if (remote.length > 0 && remote.length === targets.length) {
    if (remote.every((t) => t.remoteState === "replied" || (t.remoteState === undefined && t.status === "delivered"))) {
      return { label: "远端已回执", tone: "ok" };
    }
    if (remote.some((t) => t.remoteState === "accepted" || t.remoteState === "running" || t.remoteState === "completed")) {
      return { label: "远端处理中", tone: "accent" };
    }
    return { label: "已派发 · 待远端回执", tone: "accent" };
  }
  const meta = DELIVERY_STATUS_META[m.deliveryStatus];
  return meta ? { label: meta.label, tone: meta.tone } : null;
}

export function ChatMessage(props: {
  readonly message: RoomMessageDto;
  readonly memberships: readonly ProjectMembershipDto[];
  readonly bots: readonly BotBriefDto[];
  readonly streams: readonly StreamDto[];
  readonly main: boolean;
  readonly filtered: boolean;
  readonly busy: boolean;
  readonly retrying: boolean;
  readonly onFilter: () => void;
  readonly onReply: () => void;
  readonly onPreview: (attachment: RoomMessageAttachmentDto) => void;
  readonly onRetry: () => void;
  /** SteeringConsole owns the open attempt so failures surface as onError/onNotice. */
  readonly onOpenSession?: (link: RoomSessionLinkDto) => void;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [linksOpen, setLinksOpen] = useState(false);
  const linksId = useId();
  const m = props.message;
  const speaker = resolveRoomMessageSpeaker(m, props.memberships, { bots: props.bots });
  const mine = speaker.mine;
  const member = speaker.member;
  const botId = speaker.botId;
  const bot = botId ? props.bots.find(x => x.botId === botId) : undefined;
  const name = speaker.displayName;
  const role = member && PROJECT_ROLE_META[member.role];
  const kind = MSG_KIND_LABEL[m.kind];
  const receipt = resolveDeliveryBadge(m);
  const targets = extractTargets(m.deliveryDetail);
  const allTargetsRemote = targets.length > 0 && targets.every(isRemoteTarget);
  const links = roomMessageLinks(m);
  const linkState = (link: RoomSessionLinkDto) => {
    const state = roomSessionLinkState(link);
    if (!state.reason && !props.onOpenSession) {
      return { reason: "当前环境不支持打开宿主对话", stateLabel: "不可用" };
    }
    return state;
  };
  const reason = typeof m.deliveryDetail?.reason === "string" ? m.deliveryDetail.reason : "";
  const canExpand = Boolean(targets.length || reason);
  const canRetry = props.main && (
    m.deliveryStatus === "failed"
    || m.deliveryStatus === "skipped"
    || m.deliveryStatus === "partial"
    || m.deliveryStatus === "unavailable"
  );
  const canResumeBlocked = props.main
    && m.deliveryStatus === "skipped"
    && m.deliveryDetail?.blockedByHopLimit === true;
  const mentions = (m.mentions ?? []).filter(token =>
    m.deliveryStatus !== "recorded" || !/^@?none$/i.test(token));
  const images = m.attachments ?? [];
  const status = receipt && (
    <span className="sf-chat-status" data-tone={receipt.tone}>
      {receipt.label}
      {targets.length > 0 && !allTargetsRemote && " " + targets.filter(t => t.status === "delivered" || t.status === "queued").length + "/" + targets.length}
      {canExpand && <ChevronDownIcon size={12} rotated={expanded} />}
    </span>
  );

  return (
    <article className="sf-chat-message" data-mine={mine} data-message-id={m.messageId} aria-label={name}>
      {!mine && <div className="sf-chat-avatar">
        {botId ? <Diver bot={bot ?? { botId, name }} size={32} /> : <Glyph name="chat" size={19} />}
      </div>}
      <div className="sf-chat-stack">
        <div className="sf-chat-meta">
          {!mine && <strong>{name}</strong>}
          {!mine && speaker.botLabel && <span className="sf-chat-botname" title="该消息所属 BOT">BOT：{speaker.botLabel}</span>}
          {role && <Badge tone={role.tone}>{member.role === "leader" && member.streamName
            ? member.streamName + "负责人" : role.label}</Badge>}
          {!mine && speaker.badge && (
            <span className="sf-chat-speaker-tag" title={speaker.badge.title}>
              <Badge tone={speaker.badge.tone}>{speaker.badge.label}</Badge>
            </span>
          )}
          {kind && (m.kind === "broadcast" ? <span>{kind.label}</span> : <Badge tone={kind.tone}>{kind.label}</Badge>)}
          <time dateTime={m.createdAt} title={formatIso(m.createdAt)}>{formatIso(m.createdAt, "time").slice(0, 5)}</time>
          {mine && <strong>我</strong>}
        </div>
        <div className="sf-chat-bubble" data-kind={m.kind}>
          {mentions.length > 0 && <div className="sf-chat-mentions">
            {mentions.map((token, i) => <span key={i}>{formatMentionLabel(token, props.memberships, props.streams)}</span>)}
          </div>}
          {(!images.length || m.body !== "（图片）") && <div className="sf-chat-body">{m.body}</div>}
          {images.length > 0 && <div className="sf-chat-images" data-multiple={images.length > 1}>
            {images.map((att, i) => (
              <button key={att.id || i} type="button" title={"放大查看 " + att.name} onClick={() => props.onPreview(att)}>
                <img src={att.dataUrl} alt={att.name} loading="lazy" />
              </button>
            ))}
          </div>}
        </div>
        {(receipt || m.threadId || props.main || links.length > 0) && <div className="sf-chat-options">
          {m.threadId && <button type="button" className="sf-chat-link" onClick={props.onFilter}
            aria-pressed={props.filtered} title={props.filtered ? "查看全部消息" : "只看这个讨论串"}>
            <Glyph name="branch" size={12} />{shortThreadTag(m.threadId)}
          </button>}
          {canResumeBlocked ? (
            <button data-sf-cap="steering.hop.unblock" type="button" className="sf-chat-link sf-chat-hop-retry" disabled={props.busy} onClick={props.onRetry}
              title={reason || "为防止 BOT 互聊，已达自动流转上限；点击仅放行本条一次，不重置后续跳数上限"}
              aria-label="仅放行这条被自动流转上限拦截的消息（不重置后续跳数上限）">
              <Glyph name="refresh" size={12} />
              <BusyLabel busy={props.retrying} pending="放行中…">待你处理：仅放行本条一次</BusyLabel>
            </button>
          ) : canExpand && status ? (
            <button type="button" className="sf-chat-link" aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)} title="查看投递回执">{status}</button>
          ) : status}
          {canResumeBlocked && canExpand && (
            <button type="button" className="sf-chat-link" aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)} title="查看完整原因和投递回执">
              <Glyph name="branch" size={12} />{expanded ? "收起回执" : "查看完整原因"}
            </button>
          )}
          {canRetry && !canResumeBlocked && <button type="button" className="sf-chat-link" disabled={props.busy} onClick={props.onRetry}>
            <Glyph name="refresh" size={12} /><BusyLabel busy={props.retrying} pending="重试中…">重试投递</BusyLabel>
          </button>}
          {props.main && <button type="button" className="sf-chat-link" onClick={props.onReply}
            disabled={props.busy} title="回复并接续此讨论串">
            <Glyph name="reply" size={14} />回复
          </button>}
          {links.length === 1 && (() => {
            const link = links[0]!;
            const state = linkState(link);
            const disabled = Boolean(state.reason);
            return (
              <button type="button" className="sf-chat-link" disabled={disabled}
                title={state.reason || `在 DSH 对话中查看「${link.label}」`}
                aria-label={disabled ? `前往对话不可用：${state.reason}` : `前往${link.label}的对话`}
                onClick={() => props.onOpenSession?.(link)}>
                <Glyph name="go" size={12} />{disabled ? `前往对话（${state.stateLabel}）` : "前往对话"}
              </button>
            );
          })()}
          {links.length > 1 && (
            <>
              <button type="button" className="sf-chat-link" aria-expanded={linksOpen}
                aria-controls={linksId} title="选择要前往的对话" onClick={() => setLinksOpen(v => !v)}>
                <Glyph name="go" size={12} />前往对话 ({links.length})<ChevronDownIcon size={12} rotated={linksOpen} />
              </button>
              {linksOpen && (
                <div className="sf-chat-session-links" id={linksId} role="group" aria-label="选择要前往的对话">
                  {links.map((link, i) => {
                    const state = linkState(link);
                    const disabled = Boolean(state.reason);
                    return (
                      <button type="button" key={`${link.relation}:${link.hostSessionId ?? link.sessionUid ?? i}`}
                        className="sf-chat-link" disabled={disabled}
                        title={state.reason || `在 DSH 对话中查看「${link.label}」`}
                        aria-label={disabled ? `前往${link.label}的对话不可用：${state.reason}` : `前往${link.label}的对话`}
                        onClick={() => { setLinksOpen(false); props.onOpenSession?.(link); }}>
                        <Glyph name="go" size={12} />{link.label}{disabled ? `（${state.stateLabel}）` : ""}
                      </button>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>}
        {canResumeBlocked && !expanded && (
          <p className="sf-chat-hop-note" role="note">
            {reason || "已达自动流转上限，已停止自动派发；请点击「仅放行本条一次」，或由你在本房间新发一条消息。"}
          </p>
        )}
        {expanded && canExpand && <div className="sf-chat-receipts">
          {reason && <p>{reason}</p>}
          {targets.map((t, i) => {
            const targetStatus = DELIVERY_STATUS_META[t.status];
            const targetRole = PROJECT_ROLE_META[t.role];
            const remoteMeta = isRemoteTarget(t) ? remoteTargetMeta(t) : null;
            return <div key={i}>
              <Badge tone={targetRole?.tone}>{targetRole?.label || "执行成员"}</Badge>
              <strong>{t.botName}</strong>
              {remoteMeta
                ? <Badge tone={remoteMeta.tone}>{remoteMeta.label}</Badge>
                : <Badge tone={targetStatus?.tone}>{targetStatus?.label || "未知状态"}</Badge>}
              {t.autoSpawned && <Badge tone="accent">已自动拉起会话</Badge>}
              {isRemoteTarget(t) && (t.nodeName || t.nodeId) && (
                <span style={{ fontSize: 12, color: "var(--sf-ink-3)", overflowWrap: "anywhere" }} title={t.taskId}>
                  {" "}远端驻点：{t.nodeName || t.nodeId}
                  {t.taskId ? ` · 任务 ${t.taskId.length > 18 ? `${t.taskId.slice(0, 18)}…` : t.taskId}` : ""}
                </span>
              )}
              {t.artifactsWarning && (
                <p className="sf-chat-target-warning" role="note" style={{ color: "var(--sf-warn)", overflowWrap: "anywhere" }}>
                  产物未回传：{t.artifactsWarning}
                </p>
              )}
              {t.reason && <p>{t.reason}</p>}
            </div>;
          })}
        </div>}
      </div>
    </article>
  );
}
