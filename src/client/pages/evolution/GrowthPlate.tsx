import { useState } from "react";
import type { EvolutionInboxDto } from "../../api.ts";
import { SIGNAL_KIND_LABELS } from "../../i18n-labels.ts";
import { Plate, Stamp } from "../../atelier/Print.tsx";
import { formatIso } from "../../utils/format.ts";

export function GrowthPlate({ inbox, inspect, analyze }: { inbox: EvolutionInboxDto; inspect: (signalId?: string) => void; analyze: () => void }) {
  const [chosen, setChosen] = useState<string>();
  const records = inbox.recentSignals ?? [];
  const i = Math.max(0, records.findIndex(item=>item.signalId===chosen));
  const current = records[i];
  const start = Math.floor(i / 8) * 8;
  const windowed = records.slice(start, start + 8);
  const pending = inbox.brewing.filter(p=>!p.preflight?.snoozed);
  return <div className="ev-growth">
    <div className="ev-wheel">
    <button type="button" className="ev-nautilus" onClick={()=>inspect(current?.signalId)} title="打开进化档案" aria-label="查看已记录的变化">
      <span className="ev-shell-dial" />
      <Plate subject="shell"/>
    </button>
    {windowed.length > 1 && <div role="group" aria-label="沿螺室回看判断">
      {windowed.map((record,n)=>{
        const angle = (40 + n * 21) * Math.PI / 180;
        const description = formatIso(record.createdAt,"datetime") + " · " + record.summary;
        return <button type="button" className="ev-chamber" key={record.signalId}
          style={{left:(42.5 + 43 * Math.cos(angle)) + "%", top:(51 - 47 * Math.sin(angle)) + "%"}}
          onClick={()=>setChosen(record.signalId)} title={description} aria-label={description}
          aria-pressed={current?.signalId === record.signalId}>{start + n + 1}</button>;
      })}
    </div>}
    </div>
    <section className="ev-lesson">
      <span className="ev-row"><Stamp name="evolution"/> 暂无待你拍板的提案</span>
      {current ? <div key={current.signalId} aria-live="polite">
        <h2>{SIGNAL_KIND_LABELS[current.kind] ?? "我的反馈"}</h2>
        <time dateTime={current.createdAt}>{formatIso(current.createdAt, "datetime")} · {current.distilledStatus==="distilled"?"已整理":current.distilledStatus==="pending"?"待整理":"未继续提炼"}</time>
        <blockquote>{current.summary}</blockquote>
        {records.length > 1 && <div className="ev-row">
          <button type="button" className="sf-btn" disabled={i===0} onClick={()=>setChosen(records[i-1].signalId)}>较新一条</button>
          <span>{i+1} / {records.length}</span>
          <button type="button" className="sf-btn" disabled={i===records.length-1} onClick={()=>setChosen(records[i+1].signalId)}>更早一条</button>
        </div>}
      </div> : <div>
        <h2>{pending.length ? "正在核对的经验" : "还没有留下批注"}</h2>
        {pending.length > 0 && <blockquote>{pending[0].storyCard?.proposedTitle || pending[0].title}</blockquote>}
        <p style={{fontSize:15}}>系统会在后台自动完成预检，成熟的提案会自动送到这里。</p>
        {!pending.length && <p>你采纳、修订或拒绝提案后，可以在这里回看自己的判断。</p>}
      </div>}
      <div className="ev-row">
        <button className="sf-btn sf-btn-primary" onClick={()=>inspect(current?.signalId)}>翻阅进化档案</button>
        <button className="sf-btn sf-btn-ghost" onClick={analyze}>查看分析进度</button>
      </div>
    </section>
  </div>;
}
