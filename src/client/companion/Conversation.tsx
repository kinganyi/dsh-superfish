import { useLayoutEffect, useRef, useState } from "react";
import type { CompanionMessage, CompanionSource, CompanionRecordInput, CompanionSetting } from "../../domain/companion.ts";
import { Glyph } from "../components/Icons.tsx";
import { CopyButton } from "../components/Primitives.tsx";
import { useConversationScroll } from "../hooks/useConversationScroll.ts";
import { THEME_LABEL } from "../preferences.ts";
import { labels, localTime } from "./client.ts";

interface Props {
  thread: string;
  messages: readonly CompanionMessage[];
  pending: string;
  older: boolean;
  load: () => Promise<void>;
  save: (draft: CompanionRecordInput) => void;
  dismiss: (messageId: string) => Promise<boolean>;
  apply: (mode: CompanionSetting) => Promise<boolean>;
  inspect: (s: CompanionSource) => void;
}
function Entry({item,save,dismiss,apply,inspect,pending}: Pick<Props,"save"|"dismiss"|"apply"|"inspect"|"pending">&{item:CompanionMessage}) {
  const user = item.role==="user";
  const [dismissed,setDismissed] = useState(false);
  // A forgotten source message hides the proposal actions entirely (no ignore / save / save-as-record);
  // its original reply text, sources and copy button stay visible and unchanged.
  const forgotten = item.forgotten === true;
  const p = item.savedRecordId || item.proposalDismissed || dismissed || forgotten ? undefined : item.proposal;
  const [busy, setBusy] = useState(false);
  const [closed,setClosed] = useState(false);
  const change = async (mode: CompanionSetting) => {
    setBusy(true); if (await apply(mode)) setClosed(true); setBusy(false);
  };
  // Keep the 4000-unit record limit without cutting an emoji surrogate pair in half.
  let recordText = item.text;
  if (recordText.length > 4000) {
    recordText = recordText.slice(0, 4000);
    if (/[\uD800-\uDBFF]$/.test(recordText)) recordText = recordText.slice(0, -1);
  }
  return <article className="sf-hm-msg" data-own={user}>
    <div className="sf-hm-line">
      <strong>{user?"我":"SuperFish"}</strong>
      {!user && <span>{item.model || "本地"}</span>}
      <time>{localTime(item.createdAt).slice(5)}</time>
    </div>
    <p className="sf-hm-prose">{item.text}</p>
    {item.notice && <small>{item.notice}</small>}
    {!!item.sources?.length && <details className="sf-hm-evidence">
      <summary>来源 · {item.sources.length}</summary>
      {item.sources.map((s,i)=><div className="sf-hm-source" key={i}>
        <b>[{i+1}] {s.title}</b>
        <p>{s.excerpt}</p>
        {s.kind!=="history" && <button className="sf-btn sf-btn-ghost sf-btn-sm" onClick={()=>inspect(s)}>查看来源 <Glyph name="go" size={13}/></button>}
      </div>)}
    </details>}
    {p && !closed && <div className="sf-hm-proposal">
      <strong>{p.kind==="theme"?"切换主题":p.kind==="quiet"?"提醒设置":labels[p.kind]} · 建议</strong>
      <p>{p.text}</p>
      {p.kind==="commitment" && p.dueAt && <p>{localTime(p.dueAt)}</p>}
      <div className="sf-hm-row">
        {p.kind==="theme" || p.kind==="quiet"
          ? <button className="sf-btn sf-btn-sm sf-btn-primary" disabled={!!pending||busy} onClick={()=>void change(p)}>
            {p.kind==="theme" ? "确认切换到"+THEME_LABEL[p.theme] : p.quiet ? "确认开启免打扰" : "确认关闭免打扰"}
          </button>
          : <button className="sf-btn sf-btn-sm sf-btn-primary" disabled={!!pending}
            onClick={()=>save({kind:p.kind,text:p.text,dueAt:p.dueAt,messageId:item.id})}>核对并保存</button>}
        {p.kind==="theme" || p.kind==="quiet"
          ? <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={()=>setClosed(true)}>收起</button>
          : <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={!!pending||busy} title="忽略后不再提示，原对话正文仍保留"
              onClick={async()=>{setBusy(true);try{if(await dismiss(item.id)){setDismissed(true);setClosed(false);}}finally{setBusy(false);}}}>忽略</button>}
      </div>
    </div>}
    <div className="sf-hm-line">
      <CopyButton text={item.text}/>
      {p && closed && <button className="sf-btn sf-btn-sm sf-btn-ghost" onClick={()=>setClosed(false)}>查看建议</button>}
      {item.savedRecordId && <button className="sf-btn sf-btn-sm sf-btn-ghost" onClick={()=>
        inspect({kind:"record",id:item.savedRecordId!,title:"已存记录",excerpt:""})}>查看已存记录 <Glyph name="go" size={13}/></button>}
      {!p && !item.savedRecordId && !item.proposalDismissed && !dismissed && !forgotten && <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={!!pending}
        title={item.text.length > 4000 ? "超过 4000 字将自动截断" : undefined}
        onClick={()=>save({kind:user?"memory":"reflection",text:recordText,messageId:item.id})}>
        存为记录
      </button>}
    </div>
  </article>;
}

export function Conversation(props: Props) {
  const scroll = useConversationScroll("home",props.thread,props.messages,m=>m.id);
  const [more, setMore] = useState(false);
  const older = useRef(0);
  useLayoutEffect(()=>{
    const list=scroll.list.current;
    if (list && older.current) {
      list.scrollTop = list.scrollHeight - older.current;
      older.current=0;
    } else if (props.pending) scroll.jump();
  },[props.messages,props.pending]);
  return <div className="sf-hm-flow">
    <div ref={scroll.list} onScroll={scroll.onScroll} className="sf-hm-log" role="log" aria-label="与 SuperFish 的对话">
      <div>
        {props.older && <button className="sf-btn sf-btn-ghost" disabled={more} onClick={async()=>{
          const el=scroll.list.current;
          if(el) older.current=el.scrollHeight-el.scrollTop;
          setMore(true); await props.load(); setMore(false);
        }}>查看更早的消息</button>}
        {!props.messages.length && !props.pending && <p className="sf-hm-empty">开始新对话</p>}
        {props.messages.map(item=><Entry key={item.id} item={item} {...props}/>)}
        {props.pending && <>
          <article className="sf-hm-msg" data-own="true"><strong>我</strong><p className="sf-hm-prose">{props.pending}</p></article>
          <p className="sf-hm-wait" role="status">正在思考…</p>
        </>}
      </div>
    </div>
    {scroll.unread!==null && <button className="sf-btn sf-btn-sm sf-hm-jump" onClick={scroll.jump}>{scroll.unread?"有新消息":"回到底部"}</button>}
  </div>;
}
