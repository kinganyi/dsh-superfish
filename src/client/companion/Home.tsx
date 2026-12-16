import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { CompanionSetting, CompanionMessage, CompanionThread, CompanionRecord, CompanionSource, CompanionRecordInput, CompanionQuestion } from "../../domain/companion.ts";
import type { HomeSnapshot } from "../../domain/home.ts";
import type { ConsoleTabId } from "../navigation.ts";
import type { ThemeMode } from "../theme.ts";
import { savePreferences } from "../preferences.ts";
import { createEnterHandler } from "../utils/keyboard.ts";
import { newRequestId } from "../utils/requestId.ts";
import { usePolling } from "../hooks/usePolling.ts";
import { Feedback, useFeedback } from "../components/Feedback.tsx";
import { Glyph } from "../components/Icons.tsx";
import { SfGlassModal } from "../components/Primitives.tsx";
import { Sea } from "./Sea.tsx";
import { Identity } from "./Identity.tsx";
import { Journal } from "./Journal.tsx";
import { Conversation } from "./Conversation.tsx";
import { localTime, modelLabel, personal, type Shelf } from "./client.ts";
import { homeStyles } from "./styles.ts";

interface Props {
  active: boolean;
  quick: boolean;
  onClose: () => void;
  onTheme: (t: ThemeMode) => void;
  onNavigate: (tab: ConsoleTabId,key?:string) => void;
  onSource: (kind:string,id:string) => void;
}
type Sheet = {shelf: Shelf; draft?: CompanionRecordInput; selected?: string};
const prompts = [
  ["projects","项目进展","查看项目进展和各条工作线的阻塞情况"],
  ["evolution","进化回顾","最近的进化分析有什么进展？"],
  ["history","未完约定","还有哪些约定未履约？"],
  ["pulse","系统状态","检查系统状态"],
] as const;

function Greeting({data,records,navigate}:{data:HomeSnapshot;records:(opts:Sheet)=>void;navigate:Props["onNavigate"]}) {
  const now = new Date();
  const h=now.getHours();
  const hello = h<5?"夜深了":h<11?"早上好":h<14?"中午好":h<18?"下午好":"晚上好";
  const project = data.projects.find(p => p.status === "active");
  const due=data.due[0];
  const quiet=data.profile.quiet||data.quietMode;
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(),d.getDate());
  const days=Math.max(1,1+Math.round((day(now)-day(new Date(data.profile.createdAt)))/86400000));
  const signal = quiet ? null : due ? {
    text:"有一条约定到期了 · "+due.text,
    action:()=>records({shelf:"commitment",selected:due.id}),
  } : project && (project.questions || project.blocked) ? {
    text:project.name + (project.questions ? " 有 "+project.questions+" 个问题等你决定":" 有 "+project.blocked+" 项任务受阻"),
    action:()=>navigate("projects",project.key),
  } : data.ready ? {text:"有 "+data.ready+" 条进化提案可立即拍板",action:()=>navigate("evolution")} : null;
  return <header className="sf-hm-coast">
    <Sea/>
    <div className="sf-hm-greeting">
      <div className="sf-hm-date">{now.toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"long"})}<i/>第 {days} 天</div>
      <h1>{hello}。</h1>
      {signal ? <button onClick={signal.action} title={signal.text}><span>{signal.text}</span><Glyph name="go"/></button>
        : <p>{quiet ? "已开启免打扰，想聊的时候随时来。" : data.recent.length ? "想接着上次聊，还是说说今天的事？" : "从这里开始，聊聊你在意的事。"}</p>}
    </div>
  </header>;
}

export function Home(props:Props):ReactNode {
  const {active,quick,onClose,onNavigate,onTheme,onSource}=props;
  const visible=active||quick;
  const [data,setData]=useState<HomeSnapshot|null>(null);
  const [sheet,setSheet]=useState<Sheet|null>(null);
  const [identity,setIdentity]=useState(false);
  const [thread,setThread]=useState<CompanionThread|null>(null);
  const [items,setItems]=useState<CompanionMessage[]>([]);
  const [more,setMore]=useState(false);
  const [origin,setOrigin]=useState<CompanionRecord|null>(null);
  const [carryLocal,setCarryLocal]=useState(false);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [pending,setPending]=useState("");
  const [reading,setReading]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const retry=useRef<CompanionQuestion|null>(null);
  const textArea=useRef<HTMLTextAreaElement>(null);
  const seq=useRef(0);
  const current=useRef(0);
  const {notice,error,setNotice,setError}=useFeedback();
  const busy=!!pending||reading;
  const inside=!!thread||!!pending||quick;
  const key=thread?.id??"new";
  const input=drafts[key] ?? "";
  const hasLocal = data && modelLabel(data)!=="本地查询" && items.slice(-14).some(m=>m.localOnly && !m.proposal && !m.sources?.some(s=>s.kind==="origin"));
  const includeLocalHistory = !!hasLocal && carryLocal;
  useEffect(()=>{setCarryLocal(false);},[key,data?.profile.modelRef,visible]);
  const setText=(value:string)=>setDrafts(prev=>({...prev,[key]:value}));
  const focus=()=>window.requestAnimationFrame(()=>textArea.current?.focus({preventScroll:true}));

  const refresh=useCallback(async()=>{
    const token=++seq.current;
    const result=await personal.home();
    if(token!==seq.current) return;
    if(result.ok) setData(result.data);
    else setError(result);
  },[setError]);
  usePolling(refresh,{enabled:visible,intervalMs:30000,immediate:true});
  useEffect(()=>()=>{controller.current?.abort();seq.current++;current.current++;},[]);
  useEffect(()=>{ if (!visible) {setIdentity(false);setSheet(null);setError(null);setNotice(null);} },[visible,setError,setNotice]);

  const begin=()=>{
    if(busy)return;
    ++current.current;setThread(null);setItems([]);setMore(false);setOrigin(null);setError(null);retry.current=null;focus();
  };
  const open=async (next:CompanionThread,older=false)=>{
    if (busy) return;
    const token=++current.current;
    setReading(true); setSheet(null);
    const result=await personal.messages(next.id,older?items.length:0);
    if (token!==current.current) return;
    setReading(false);
    if(!result.ok)return setError(result);
    if(!older&&!result.data.length){void refresh();return setError({code:"NOT_FOUND",message:"对话已移除。"});}
    if (!older) {setOrigin(null);setThread(next);retry.current=null;setError(null);}
    setItems(older?[...result.data,...items]:result.data);
    setMore(result.data.length===40);
    if (!older) focus();
  };
  const send=async (value:string)=>{
    const text=value.trim();
    if(busy||!text||controller.current||!data)return;
    const previousId=items.at(-1)?.id;
    const same=retry.current;
    const request:CompanionQuestion = same && same.includeLocalHistory===includeLocalHistory && same.text===text && same.previousId===previousId && same.threadId===thread?.id && same.originId===origin?.id
      ?same:{includeLocalHistory,requestId:newRequestId("turn"),text,threadId:thread?.id,previousId,originId:origin?.id};
    retry.current=request;
    const activeRequest=controller.current=new AbortController();
    setPending(text); setError(null); setText("");
    const result=await personal.turn(request,activeRequest.signal);
    if(controller.current!==activeRequest)return;
    controller.current=null; setPending("");
    if (!result.ok) {
      setText(value);
      if(result.code==="ABORTED") setNotice("已停止，输入已保留。");
      else setError(result);
    } else {
      const turn=result.data;
      retry.current=null;setThread(turn.thread);
      setItems(prev=>[...prev,turn.user,turn.assistant]);setOrigin(null);void refresh();
    }
    focus();
  };
  const inspect=(s:CompanionSource)=>{
    if(s.kind==="record"||s.kind==="origin")setSheet({shelf:"memory",selected:s.id});
    else if(s.kind==="memory"||s.kind==="vault_doc")onSource(s.kind,s.id);
    else if(s.kind==="identity")setIdentity(true);
    else if(s.kind==="project")onNavigate("projects",data?.projects.find(p=>p.id===s.id)?.key);
    else if(s.kind==="evolution")onNavigate("evolution");
    else if(s.kind==="bot")onNavigate("bots");
    else onNavigate("settings");
  };
  const change=async(action:CompanionSetting)=>{
    const result=await savePreferences(action.kind==="theme"?{themeMode:action.theme}:{quietMode:action.quiet});
    if(!result.ok) {setError(result);return false;}
    if(action.kind==="theme") {onTheme(action.theme);setNotice("已更新界面主题。");}
    else {setNotice(action.quiet?"已开启全局免打扰。":"已关闭全局免打扰。");void refresh();}
    return true;
  };
  const controls = <div className="sf-hm-tools">
    <button onClick={()=>setSheet({shelf:"threads"})} disabled={busy}><Glyph name="history"/>历史对话</button>
    <button onClick={()=>setSheet({shelf:"memory"})} disabled={busy}><Glyph name="book"/>共同记录</button>
    <button onClick={()=>setIdentity(true)} disabled={busy}><Glyph name="settings"/>身份与模型</button>
  </div>;
  const composer = data && <div className="sf-hm-compose">
    {hasLocal && <label className="sf-hm-attachment" title="仅限当前打开的对话，关闭或切换后重置。单次前史不会重复附上。">
      <input type="checkbox" checked={includeLocalHistory} disabled={busy} onChange={e=>setCarryLocal(e.target.checked)}/>
      本段对话也带上之前选「仅本地」时的问答
    </label>}
    {origin && <div className="sf-hm-attachment"><Glyph name="book"/><span>{modelLabel(data)==="本地查询"
      ? `本轮已选前史 · ${origin.text.slice(0,36)}（本地模式只登记来源，不发送给模型）`
      : `本轮附上前史 · ${origin.text.slice(0,36)}（发送时提供给所选模型，最多 24,000 字）`}</span>
      <button className="sf-btn sf-btn-sm" disabled={busy} onClick={()=>setOrigin(null)}>移除</button></div>}
    <textarea ref={textArea} className="sf-textarea" aria-label="与 SuperFish 对话" placeholder="和 SuperFish 聊聊，或让她帮你查一件事…" maxLength={8000} rows={2}
      value={input} readOnly={busy} onChange={e=>setText(e.target.value)}
      onKeyDown={createEnterHandler(()=>void send(input),{allowShiftNewline:true})}/>
    <div className="sf-hm-row">
      <button className="sf-hm-model" title="身份与模型" disabled={busy} onClick={()=>setIdentity(true)}>
        <i/><span>{modelLabel(data)}</span><Glyph name="settings" size={14}/>
      </button>
      <span className="sf-hm-privacy">{modelLabel(data)==="本地查询"?"不调用模型":data.profile.allowContext?"按需查阅":"仅本段对话"}</span>
      {pending ? <button className="sf-btn" onClick={()=>controller.current?.abort()}>停止回答</button>
        : <button className="sf-btn sf-btn-primary" title="Enter 发送，Shift + Enter 换行" onClick={()=>void send(input)} disabled={busy||!input.trim()}><Glyph name="send"/>发送</button>}
    </div>
  </div>;
  const due=data?.due??[];
  const upcoming=[...due,...(data?.upcoming??[]).filter(r=>!due.some(d=>d.id===r.id))].slice(0,3);
  const content = !data ? <div className="sf-hm-empty">{error ? <button className="sf-btn" onClick={()=>void refresh()}>重新读取个人档案</button>:"正在打开主页…"}</div>
    : inside ? <div className="sf-hm-room">
      <div className="sf-hm-head">
        {!quick && <button className="sf-btn sf-btn-ghost" onClick={begin} disabled={busy}><Glyph name="back"/>主页</button>}
        <strong title={thread?.title}>{thread?.title??"新对话"}</strong>
        {controls}
        <button className="sf-btn sf-btn-sm" onClick={begin} disabled={busy}><Glyph name="plus"/>新对话</button>
      </div>
      <Conversation thread={key} messages={items} pending={pending} older={more}
        load={()=>thread?open(thread,true):Promise.resolve()} save={draft=>setSheet({shelf:draft.kind,draft})}
        inspect={inspect} apply={change}/>
      {composer}
    </div> : <div className="sf-hm-page">
      <Greeting data={data} records={setSheet} navigate={onNavigate}/>
      <div className="sf-hm-body">
        {composer}
        <div className="sf-hm-prompts">{prompts.map(([icon,title,text])=>
          <button key={icon} disabled={busy} onClick={()=>{setText(text);focus();}}><Glyph name={icon} size={15}/>{title}</button>)}</div>
        <div className="sf-hm-desk">
          <section>
            <div className="sf-hm-row"><strong><Glyph name="history"/>最近对话</strong>
              <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={()=>setSheet({shelf:"threads"})}>全部对话 <Glyph name="go" size={13}/></button></div>
            {data.recent.length ? data.recent.slice(0,3).map(t=>
              <button className="sf-hm-item" key={t.id} disabled={busy} onClick={()=>void open(t)}>
                <span>{t.title}</span><small>{localTime(t.updatedAt).slice(5)}</small>
              </button>) : <div className="sf-hm-empty">还没有对话。发送第一条消息之后，可以在这里接着聊。</div>}
          </section>
          <section>
            <div className="sf-hm-row"><strong><Glyph name="target"/>未完约定</strong>
              <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={()=>setSheet({shelf:"commitment",draft:{kind:"commitment",text:""}})}><Glyph name="plus" size={14}/>新建约定</button></div>
            {upcoming.length ? upcoming.map(r=>
              <button className="sf-hm-item" key={r.id} disabled={busy} onClick={()=>setSheet({shelf:"commitment",selected:r.id})}>
                <span>{r.text}</span><small data-due={due.includes(r)}>{due.includes(r)?"已到期":localTime(r.dueAt).slice(5)||"待定"}</small>
              </button>) : <div className="sf-hm-empty">有件事要晚点再看？说一句「明天上午九点提醒我……」</div>}
          </section>
        </div>
        {controls}
      </div>
    </div>;
  if (!visible) return null;
  // In quick-dialog mode the modal owns a higher-z-index FeedbackLayer, so feedback must
  // render inside that dialog; otherwise errors/notices are hidden behind the backdrop.
  const feedback = <>
    {error && <Feedback key={error.code} tone="danger" message={error.message} onDismiss={()=>setError(null)}/>}
    {notice && !sheet && <Feedback key={notice.id} tone="ok" message={notice.message} onDismiss={()=>setNotice(null)}/>}
  </>;
  return <>
    <style>{homeStyles}</style>
    {quick ? <SfGlassModal open title="与 SuperFish 对话" width={760} onClose={onClose}
      headerActions={<button className="sf-btn sf-btn-sm" onClick={()=>onNavigate("home")}><Glyph name="expand"/>打开主页</button>}>{feedback}{content}</SfGlassModal>
      : <div className="sf-view sf-hm">{content}</div>}
    {!quick && feedback}
    {sheet && <Journal {...sheet} onOpen={t=>void open(t)} onClose={()=>setSheet(null)}
      onChange={(msg,deleted,saved,removed)=>{
        if (removed && origin?.id===removed) setOrigin(null);
        if (saved && origin?.id===saved.id) setOrigin(saved);
        if (saved?.messageId || removed) setItems(prev=>prev.map(m=>{
          if (m.id===saved?.messageId) return {...m,savedRecordId:saved.id};
          if (removed && m.savedRecordId===removed) return {...m,savedRecordId:undefined};
          return m;
        }));
        if(deleted===thread?.id && deleted) begin();
        if(deleted) setDrafts(prev=>{const next={...prev};delete next[deleted];return next;});
        setNotice(msg);void refresh();
      }} onAttach={(r:CompanionRecord)=>{setSheet(null);setOrigin(r);focus();}}/>}
    {identity && data && <Identity snapshot={data} onClose={()=>setIdentity(false)}
      saved={()=>{setIdentity(false);setNotice("对话偏好已保存。");void refresh();}}/>}
  </>;
}
