import { useMemo, useState, type ReactNode } from "react";
import type { BotBriefDto, ProjectDetailDto, ProjectMembershipDto, SessionDto, StreamDto } from "../../api.ts";
import { SESSION_STATUS_META } from "../../i18n-labels.ts";
import { Glyph, ChevronRightIcon, SuperfishBrandMark } from "../../components/Icons.tsx";
import { Badge, ElectronicTrack4, StatusDot } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { formatIso } from "../../utils/format.ts";
import { Diver } from "../bots/Mariners.tsx";
import { shortHostSessionId } from "../../../domain/session-membership.ts";
import { streamStyles } from "./streamStyles.ts";
import { groupProjectSessions } from "./sessionScope.ts";

type LogProps = {
  readonly detail: ProjectDetailDto;
  readonly bots: readonly BotBriefDto[];
  /** Active project memberships — used to derive the 「项目级（PM）」 group (no schema change). */
  readonly memberships?: readonly ProjectMembershipDto[];
  readonly openSession?: (sessionId: string) => void;
  readonly manage: () => void;
};

const updated = (s: SessionDto): string => s.lastSeenAt || s.closedAt || s.openedAt;
const taskStates = [
  ["blocked", "阻塞", "warn"],
  ["active", "进行中", "accent"],
  ["pending", "待办", "neutral"],
  ["done", "完成", "ok"],
] as const;

export function SessionLog({ detail, bots, memberships, openSession, manage }: LogProps): ReactNode {
  const { streams, sessions } = detail;
  // Derived classification: active PM membership exact binding (or legacy unbound PM fallback)
  // forms the independent 「项目级（PM）」 group; stream-less others stay in 未分配工作线.
  const { byStream, projectPm, unassigned } = useMemo(
    () => groupProjectSessions(sessions, memberships ?? [], streams),
    [streams, sessions, memberships],
  );
  const botMap = useMemo(() => new Map(bots.map(b => [b.botId, b])), [bots]);
  const boundSessionUids = useMemo(
    () => new Set((memberships ?? []).filter((m) => m.status === "active" && m.sessionUid).map((m) => m.sessionUid as string)),
    [memberships],
  );
  return <div className="sf-streams">
    <style>{streamStyles}</style>
    {!streams.length && <div className="sf-stream-guide">
      <svg viewBox="0 0 132 76" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M26 38h8c14 0 14-20 28-20h12M34 38c14 0 14 20 28 20h12" opacity=".65" />
        <path d="M82 18h6c15 0 12-10 25-10h5M88 18c15 0 12 10 25 10h5M82 58h6c15 0 12-10 25-10h5M88 58c15 0 12 10 25 10h5" opacity=".38" />
        <circle cx="21" cy="38" r="19" fill="var(--sf-surface)" strokeDasharray="1 3" />
        <circle cx="21" cy="38" r="15" fill="currentColor" stroke="none" />
        <g transform="translate(11 28)" stroke="none" color="var(--sf-ink-inv)"><SuperfishBrandMark size={20}/></g>
        {[18, 58].map(y => <g key={y}>
          <rect x="61" y={y-7} width="24" height="14" rx="4" fill="var(--sf-zone-soft)" />
          <path d={`M67 ${y}h12`} />
          <circle cx="122" cy={y-10} r="4" />
          <circle cx="122" cy={y+10} r="4" />
        </g>)}
      </svg>
      <div>
        <strong>还没有工作线</strong>
        <p>按任务或团队划分工作线。归入会话后，工作线会自动汇总会话中的任务进度。</p>
      </div>
    </div>}
    {streams.map(stream => <StreamGroup key={stream.streamId} stream={stream}
      sessions={byStream.get(stream.streamId) ?? []} bots={botMap} manage={manage} openSession={openSession}
      boundSessionUids={boundSessionUids} />)}
    {projectPm.length > 0 && <StreamGroup stream={null} variant="pm" title="项目级（PM）" sessions={projectPm}
      bots={botMap} manage={manage} openSession={openSession} boundSessionUids={boundSessionUids} />}
    {unassigned.length > 0 && <StreamGroup stream={null} variant="unassigned" sessions={unassigned}
      bots={botMap} manage={manage} openSession={openSession} boundSessionUids={boundSessionUids} />}
  </div>;
}

function StreamGroup({ stream, sessions, bots, manage, openSession, variant = "stream", title: titleOverride, boundSessionUids }: Pick<LogProps, "manage" | "openSession"> & {
  readonly stream: StreamDto | null;
  /** `pm` = derived 项目级（PM） group; `unassigned` = stream-less non-PM sessions. */
  readonly variant?: "stream" | "pm" | "unassigned";
  readonly title?: string;
  readonly sessions: readonly SessionDto[];
  readonly bots: ReadonlyMap<string, BotBriefDto>;
  readonly boundSessionUids: ReadonlySet<string>;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(8);
  const list = useMemo(() => {
    if (!expanded) return [];
    const q = query.trim().toLowerCase();
    return sessions.filter(s => (!filter || filter === s.status) &&
      (!q || [s.title, s.sessionId, s.botName, s.cwd].some(t => t?.toLowerCase().includes(q))))
      .sort((a, b) => updated(b).localeCompare(updated(a)));
  }, [sessions, filter, query, expanded]);
  const progress = stream?.progress;
  const title = titleOverride ?? (stream?.name || "未分配工作线");
  const isPm = variant === "pm";
  // Project details cap the session list; the stream's aggregate covers every session.
  const sessionCount = Math.max(stream?.sessionCount ?? 0, sessions.length);
  const filtering = Boolean(query || filter);
  return <section className="sf-stream" data-unlinked={!stream && !isPm} data-open={expanded}>
    <div className="sf-stream-head">
      <button type="button" title={title} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
        <ChevronRightIcon size={15} rotated={expanded} />
        <Glyph name={stream ? "branch" : "chat"} />
        <strong>{title}</strong>
        {stream?.status === "archived" && <Badge tone="neutral">已归档</Badge>}
        <span className="sf-stream-count">{sessionCount} 个会话</span>
        {progress && <b className="sf-stream-pct" data-blocked={progress.blockedLeaves > 0}
          title="根据工作线内会话的任务进度汇总">
          {progress.fraction === null ? "暂无任务" : Math.round(progress.fraction * 100) + "%"}
        </b>}
      </button>
      {stream && progress && <div className="sf-stream-summary">
        <ElectronicTrack4 done={progress.doneLeaves} active={progress.activeLeaves}
          blocked={progress.blockedLeaves} total={progress.totalLeaves} height={4} label={title + " 进度"} />
        <div className="sf-stream-stats">
          <span>完成 <b>{progress.doneLeaves}/{progress.totalLeaves}</b></span>
          <span>进行中 <b>{progress.activeLeaves}</b></span>
          {progress.blockedLeaves > 0 && <span className="sf-stream-warning">阻塞 {progress.blockedLeaves}</span>}
          {stream.leaderBotName && <span className="sf-stream-lead" title={stream.leaderBotName}>负责人 {stream.leaderBotName}</span>}
          {stream.progressWeight !== null && <span>权重 {stream.progressWeight}</span>}
        </div>
      </div>}
    </div>
    {expanded && <div className="sf-stream-children">
      {stream && <div className="sf-stream-caption"><span className="sf-mono">{stream.key}</span> {stream.description}</div>}
      {isPm && <div className="sf-stream-caption">项目经理（PM）绑定的项目级会话 · 不挂工作线 · 直接向所有者汇报</div>}
      {sessionCount > sessions.length && <div className="sf-stream-caption">
        本次仅加载了其中 {sessions.length} 个会话，工作线进度包含全部会话。
      </div>}
      {!sessionCount ? <div className="sf-logempty">这条工作线还没有会话
        <button className="sf-btn sf-btn-sm" type="button" onClick={manage}>归入会话</button>
      </div> : sessions.length > 0 && <>
        <div className="sf-logbar">
          <label><Glyph name="search" /><input type="search" aria-label="搜索项目会话" placeholder="搜索会话、BOT 或路径"
            value={query} onChange={e => {setQuery(e.target.value); setLimit(8);}} /></label>
          <SfSelect style={{ width: 100 }} ariaLabel="按会话状态筛选" value={filter}
            options={[{ value:"", label:"全部状态" }, ...[...new Set(sessions.map(s => s.status))].map(value =>
              ({ value, label:SESSION_STATUS_META[value]?.label ?? value }))]}
            onChange={v => {setFilter(v); setLimit(8);}} />
          <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={!filtering}
            title="清空筛选" aria-label="清空筛选" onClick={() => {
              setQuery(""); setFilter(""); setLimit(8);
            }}><Glyph name="close" size={15} /></button>
        </div>
        {!list.length && <div className="sf-logempty" role="status">未找到匹配的会话</div>}
        {list.slice(0, limit).map(s => <SessionRow key={s.sessionUid} session={s}
          bot={bots.get(s.botId)} openSession={openSession} bound={boundSessionUids.has(s.sessionUid)} />)}
        {limit < list.length && <button type="button" className="sf-btn sf-btn-ghost sf-more"
          onClick={() => setLimit(n => n + 12)}>查看更多 · 还剩 {list.length-limit} 个会话</button>}
      </>}
    </div>}
  </section>;
}

function SessionRow({ session: s, bot, openSession, bound }: Pick<LogProps, "openSession"> & {
  readonly session: SessionDto;
  readonly bot?: BotBriefDto;
  readonly bound: boolean;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const shortId = shortHostSessionId(s.sessionId);
  const title = s.title || "未命名会话";
  const tl = s.timelineSummary;
  const meta = SESSION_STATUS_META[s.status];
  return <div className="sf-logitem">
    <button type="button" className="sf-logrow" aria-expanded={open} onClick={() => setOpen(v => !v)}>
      <ChevronRightIcon rotated={open} />
      {bot ? <Diver bot={bot} size={32}/> : <Glyph name="bots" size={24}/>}
      <span className="sf-loglabel">
        <span className="sf-logtitleline" style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <strong title={`${title}${shortId ? " · #" + shortId : ""} · ${s.sessionId}`}>{title}</strong>
          {shortId && <span className="sf-mono" title={s.sessionId} style={{ fontSize: 11, color: "var(--sf-ink-3)" }}>#{shortId}</span>}
          {!bound && <Badge tone="neutral">普通会话 · 未绑定岗位</Badge>}
        </span>
        <small><span title={s.botName}>{s.botName}</span>
          <span>{tl && tl.totalLeaves ? `完成 ${tl.parts.done.leaves}/${tl.totalLeaves}（${Math.round(tl.progress * 100)}%）` : "暂无任务"}</span>
        </small>
      </span>
      <span className="sf-logstate"><StatusDot tone={meta?.tone ?? "neutral"}/>{meta?.label ?? s.status}</span>
      <time title={updated(s)}>{formatIso(updated(s), "short")}</time>
    </button>
    {openSession && <button className="sf-btn sf-btn-ghost sf-btn-sm" type="button" title="进入宿主会话"
      aria-label={`进入宿主会话 · ${title}`} onClick={() => openSession(s.sessionId)}><Glyph name="go"/></button>}
    {open && <div className="sf-logdetail">
      <div className="sf-mono">{s.cwd || s.host} · {s.sessionId}</div>
      {tl && tl.totalLeaves ? <>
        <ElectronicTrack4 done={tl.parts.done.leaves} active={tl.parts.active.leaves}
          blocked={tl.parts.blocked.leaves} total={tl.totalLeaves} height={4} label={title + " 进度"} />
        {taskStates.map(([key, label, tone]) => {
          const part = tl.parts[key];
          return part.leaves || part.titles.length ? <div className="sf-task-group" key={key}>
            <Badge tone={tone}>{label} {part.leaves}</Badge>
            <div>{part.titles.map((text, i) => <p key={i}>{text}</p>)}</div>
          </div> : null;
        })}
      </> : <span>暂无任务记录</span>}
    </div>}
  </div>;
}
