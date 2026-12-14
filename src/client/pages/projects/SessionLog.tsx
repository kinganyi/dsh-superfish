import { useMemo, useState, type ReactNode } from "react";
import type { BotBriefDto, ProjectDetailDto, SessionDto } from "../../api.ts";
import { SESSION_STATUS_META } from "../../i18n-labels.ts";
import { Glyph, ChevronRightIcon } from "../../components/Icons.tsx";
import { Badge, StatusDot } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { formatIso } from "../../utils/format.ts";
import { Diver } from "../bots/Mariners.tsx";

const updated = (s: SessionDto): string => s.lastSeenAt || s.closedAt || s.openedAt;
export function SessionLog({detail, bots, openSession, manage, unassigned}: {
  readonly detail: ProjectDetailDto;
  readonly bots: readonly BotBriefDto[];
  readonly openSession?: (sessionId: string) => void;
  readonly manage: () => void;
  readonly unassigned: number;
}): ReactNode {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [limit, setLimit] = useState(8);
  const [current, setCurrent] = useState<string>();
  const list = useMemo(() => {
    const q = query.trim().toLowerCase();
    return detail.sessions.filter(s => (!filter || filter === s.status) &&
      (!q || [s.title,s.sessionId,s.botName,s.cwd].some(t => t?.toLowerCase().includes(q))))
      .sort((a,b) => updated(b).localeCompare(updated(a)));
  },[detail.sessions,filter,query]);
  const statuses = [...new Set(detail.sessions.map(s => s.status))];
  return <>
    <div className="sf-logbar">
      <label><Glyph name="search" /><input type="search" aria-label="搜索项目会话" placeholder="搜索会话、BOT 或路径"
        value={query} onChange={e => {setQuery(e.target.value); setLimit(8);}} /></label>
      <SfSelect ariaLabel="按会话状态筛选" value={filter}
        options={[{ value:"", label:"全部状态" }, ...statuses.map(value=>({value, label:SESSION_STATUS_META[value]?.label ?? value}))]}
        onChange={v => {setFilter(v); setLimit(8);}} />
      <button type="button" className="sf-btn sf-btn-soft" onClick={manage}>会话归属{unassigned > 0 && ` · ${unassigned} 待领`}</button>
    </div>
    {!list.length && <div className="sf-logempty">
      {detail.sessions.length ? <>未找到匹配的会话 <button className="sf-btn sf-btn-sm" onClick={()=>{setQuery("");setFilter("");}}>清空筛选</button></> :
      <>归入宿主会话后，可在这里查看任务动态。<button className="sf-btn sf-btn-sm" onClick={manage}>归入会话</button></>}
    </div>}
    {list.slice(0,limit).map(s=>{
      const bot = bots.find(b=>b.botId===s.botId);
      const open = current === s.sessionUid;
      const tl = s.timelineSummary;
      const meta = SESSION_STATUS_META[s.status];
      return <div key={s.sessionUid} className="sf-logitem">
        <button type="button" className="sf-logrow" aria-expanded={open} onClick={()=>setCurrent(open?undefined:s.sessionUid)}>
          {bot ? <Diver bot={bot} size={34}/> : <Glyph name="bots" size={24}/>}
          <span className="sf-loglabel">
            <strong title={s.title || s.sessionId}> {s.title || "未命名会话 · "+s.sessionId.slice(0,8)}</strong>
            <small>{s.botName} {tl && ` · 完成 ${tl.parts.done.leaves}/${tl.totalLeaves}`}</small>
          </span>
          <span className="sf-logstate"><StatusDot tone={meta?.tone ?? "neutral"}/>{meta?.label ?? s.status}</span>
          <time title={updated(s)}>{formatIso(updated(s),"short")}</time>
          <ChevronRightIcon rotated={open} />
        </button>
        {openSession && <button className="sf-btn sf-btn-ghost sf-btn-sm" type="button" title="进入宿主会话" aria-label="进入宿主会话"
          onClick={()=>openSession(s.sessionId)}><Glyph name="go"/></button>}
        {open && <div className="sf-logdetail">
          <div className="sf-mono">{s.cwd || s.host} · {s.sessionId}</div>
          {s.streamId && <div>工作线 · {detail.streams.find(x=>x.streamId===s.streamId)?.name ?? s.streamId}</div>}
          {tl ? (["blocked","active","pending","done"] as const).map((key,i)=>tl.parts[key].titles.map((text,j)=>
            <div key={key+j}><Badge tone={key==="blocked"?"warn":key==="active"?"accent":key==="done"?"ok":"neutral"}>{["阻塞","进行中","待办","完成"][i]}</Badge> {text}</div>
          )) : <span>暂无任务记录</span>}
        </div>}
      </div>;
    })}
    {limit < list.length && <button className="sf-btn sf-btn-ghost sf-more" onClick={()=>setLimit(n=>n+12)}>查看更多 · 还剩 {list.length-limit} 个会话</button>}
  </>;
}
