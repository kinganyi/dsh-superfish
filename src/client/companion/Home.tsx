import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { CompanionSetting, CompanionMessage, CompanionThread, CompanionRecord, CompanionSource, CompanionRecordInput, CompanionQuestion, CompanionPendingProposal } from "../../domain/companion.ts";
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
import { CompanionSelf } from "./Self.tsx";
import { CoreMemory } from "./CoreMemory.tsx";
import { CapabilityCenter } from "./CapabilityCenter.tsx";
import { CapabilityGrantRequestsSection } from "./CapabilityGrantRequests.tsx";
import { toolCapabilitiesStyles } from "./tool-capabilities-styles.ts";
import { CompanionAuditCenter } from "./CompanionAuditCenter.tsx";
import { Journal } from "./Journal.tsx";
import { Conversation } from "./Conversation.tsx";
import { ThreadSummarySheet } from "./ThreadSummarySheet.tsx";
import { SessionAlertsCenter } from "./SessionAlertsCenter.tsx";
import { fetchSessionAlerts } from "./session-alerts-client.ts";
import { AttentionChangesCenter } from "./AttentionChangesCenter.tsx";
import { fetchAttentionChanges } from "./changes-client.ts";
import { normalizeSessionAlertViews, type SessionAlertView } from "../../domain/session-alert-view.ts";
import type { CompanionChangeView } from "../../domain/change-ledger-view.ts";
import type { FetchResult } from "../api.ts";
import type { OpenSessionHandler } from "../utils/sessionOpen.ts";
import { localTime, modelLabel, personal, type Shelf } from "./client.ts";
import { homeStyles } from "./styles.ts";

interface Props {
  active: boolean;
  quick: boolean;
  onClose: () => void;
  onTheme: (t: ThemeMode) => void;
  onNavigate: (tab: ConsoleTabId,key?:string) => void;
  onSource: (kind:string,id:string) => void;
  openSession?: OpenSessionHandler;
}
type Sheet = {shelf: Shelf; draft?: CompanionRecordInput; selected?: string};
const prompts = [
  ["projects","项目进展","查看项目进展和各条工作线的阻塞情况"],
  ["evolution","进化回顾","最近的进化分析有什么进展？"],
  ["history","未完成待办","还有哪些未完成的待办？"],
  ["pulse","系统状态","检查系统状态"],
] as const;
const suggestionLabels = { memory: "记忆", commitment: "承诺", reflection: "反思" } as const;

function Greeting({data,records,navigate}:{data:HomeSnapshot;records:(opts:Sheet)=>void;navigate:Props["onNavigate"]}) {
  const now = new Date();
  const h=now.getHours();
  const hello = h<5?"夜深了":h<11?"早上好":h<14?"中午好":h<18?"下午好":"晚上好";
  const project = data.projects.find(p => p.status === "active");
  const due=data.due[0];
  const quiet=data.profile.quiet||data.quietMode;
  const signal = quiet ? null : due ? {
    text:"有一条待办到期了 · "+due.text,
    action:()=>records({shelf:"commitment",selected:due.id}),
  } : project && (project.questions || project.blocked) ? {
    text:project.name + (project.questions ? " 有 "+project.questions+" 个问题等你决定":" 有 "+project.blocked+" 项任务受阻"),
    action:()=>navigate("projects",project.key),
  } : data.ready ? {text:"有 "+data.ready+" 条提案待拍板",action:()=>navigate("evolution")} : null;
  return <header className="sf-hm-coast">
    <Sea/>
    <div className="sf-hm-greeting">
      <div className="sf-hm-date">{now.toLocaleDateString("zh-CN",{month:"long",day:"numeric",weekday:"long"})}</div>
      <h1>{hello}。</h1>
      {signal ? <button onClick={signal.action} title={signal.text}><span>{signal.text}</span><Glyph name="go"/></button>
        : <p>{quiet ? "已开启免打扰。" : "输入问题，或选择下方快捷查询。"}</p>}
    </div>
  </header>;
}

export function Home(props:Props):ReactNode {
  const {active,quick,onClose,onNavigate,onTheme,onSource}=props;
  const visible=active||quick;
  const [data,setData]=useState<HomeSnapshot|null>(null);
  const [sessionAlerts,setSessionAlerts]=useState<readonly SessionAlertView[]>([]);
  const [attentionChanges,setAttentionChanges]=useState<readonly CompanionChangeView[]>([]);
  const [sheet,setSheet]=useState<Sheet|null>(null);
  const [identity,setIdentity]=useState(false);
  const [selfOpen,setSelfOpen]=useState(false);
  const [memoryOpen,setMemoryOpen]=useState(false);
  const [capabilitiesOpen,setCapabilitiesOpen]=useState(false);
  const [auditOpen,setAuditOpen]=useState(false);
  const [summaryFor,setSummaryFor]=useState<string|null>(null);
  const [thread,setThread]=useState<CompanionThread|null>(null);
  const [items,setItems]=useState<CompanionMessage[]>([]);
  const [more,setMore]=useState(false);
  const [origin,setOrigin]=useState<CompanionRecord|null>(null);
  const [carryLocal,setCarryLocal]=useState(false);
  const [drafts,setDrafts]=useState<Record<string,string>>({});
  const [validity,setValidity]=useState<Record<string,string>>({});
  const [savingSuggestion,setSavingSuggestion]=useState<string|null>(null);
  const [dismissingSuggestion,setDismissingSuggestion]=useState<string|null>(null);
  const [pending,setPending]=useState("");
  const [reading,setReading]=useState(false);
  const controller=useRef<AbortController|null>(null);
  const retry=useRef<CompanionQuestion|null>(null);
  const textArea=useRef<HTMLTextAreaElement>(null);
  const seq=useRef(0);
  const current=useRef(0);
  const savingSuggestionRef=useRef<string|null>(null);
  const dismissingSuggestionRef=useRef<string|null>(null);
  const changesAbort=useRef<AbortController|null>(null);
  const {notice,error,setNotice,setError}=useFeedback();
  const busy=!!pending||reading;
  const decidingSuggestion=savingSuggestion!==null||dismissingSuggestion!==null;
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
    // Alerts and the read-only attention changes ride on Home's existing 30 s refresh, in
    // parallel with the home snapshot. A slow, failing or missing side source never blocks or
    // fails the home page; nothing auto-opens, acknowledges, answers or approves.
    void (async()=>{
      try{
        const alertsResult=await fetchSessionAlerts();
        if(token!==seq.current)return;
        setSessionAlerts(alertsResult.ok?normalizeSessionAlertViews(alertsResult.data):[]);
      }catch{
        if(token===seq.current)setSessionAlerts([]);
      }
    })();
    changesAbort.current?.abort();
    const changesController=new AbortController();
    changesAbort.current=changesController;
    void (async()=>{
      try{
        const changesResult=await fetchAttentionChanges(changesController.signal);
        if(token!==seq.current||changesController.signal.aborted)return;
        setAttentionChanges(changesResult.ok?changesResult.data:[]);
      }catch{
        if(token===seq.current&&!changesController.signal.aborted)setAttentionChanges([]);
      }finally{
        if(changesAbort.current===changesController)changesAbort.current=null;
      }
    })();
    let result:FetchResult<HomeSnapshot>;
    try{ result=await personal.home(); }
    catch{ result={ok:false,code:"COMPANION_ERROR",message:"主页暂时无法打开，请稍后重试。"}; }
    if(token!==seq.current) return;
    if(result.ok) setData(result.data);
    else setError(result);
  },[setError]);
  usePolling(refresh,{enabled:visible,intervalMs:30000,immediate:true});
  useEffect(()=>()=>{controller.current?.abort();changesAbort.current?.abort();changesAbort.current=null;seq.current++;current.current++;},[]);
  useEffect(()=>{ if (!visible) {seq.current++;changesAbort.current?.abort();changesAbort.current=null;setIdentity(false);setSelfOpen(false);setMemoryOpen(false);setCapabilitiesOpen(false);setAuditOpen(false);setSummaryFor(null);setSheet(null);setError(null);setNotice(null);} },[visible,setError,setNotice]);
  // A summary sheet belongs to exactly one thread: switching/clearing the thread drops it.
  useEffect(()=>{ setSummaryFor(previous=>previous!==null && previous!==thread?.id ? null : previous); },[thread?.id]);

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
    else {setNotice(action.quiet?"已开启免打扰。":"已关闭免打扰。");void refresh();}
    return true;
  };
  const dismissProposal=async(messageId:string)=>{
    setError(null);
    try{
      const result=await personal.proposal({messageId,decision:"dismiss"});
      if(!result.ok) {setError(result);return false;}
      setData(prev=>prev?{...prev,pendingProposals:(prev.pendingProposals??[]).filter(p=>p.messageId!==messageId)}:prev);
      setItems(prev=>prev.map(m=>m.id===messageId?{...m,proposalDismissed:true}:m));
      setValidity(prev=>{if(!(messageId in prev))return prev;const next={...prev};delete next[messageId];return next;});
      setNotice("已忽略这条建议，之后不再提示；原对话正文仍保留。");
      void refresh();
      return true;
    }catch{
      setError({code:"COMPANION_ERROR",message:"忽略没有完成，请稍后重试。"});
      return false;
    }
  };
  const saveSuggestion=async(item:CompanionPendingProposal)=>{
    if(busy||savingSuggestionRef.current||dismissingSuggestionRef.current)return;
    savingSuggestionRef.current=item.messageId;
    setSavingSuggestion(item.messageId);
    setError(null);
    const day=item.kind==="memory" ? (validity[item.messageId]??"").trim() : "";
    try{
      const result=await personal.proposal({messageId:item.messageId,decision:"save",...(day?{validUntil:day}:{})});
      if(!result.ok){setError(result);return;}
      setData(prev=>prev?{...prev,pendingProposals:(prev.pendingProposals??[]).filter(p=>p.messageId!==item.messageId)}:prev);
      setValidity(prev=>{const next={...prev};delete next[item.messageId];return next;});
      setNotice(day?"已保存为她确认的记忆记录（含有效期）":"已保存为她确认的记忆记录");
      void refresh();
    }catch{
      setError({code:"COMPANION_ERROR",message:"保存没有完成，请稍后重试。"});
    }finally{
      savingSuggestionRef.current=null;
      setSavingSuggestion(null);
    }
  };
  const dismissSuggestion=async(item:CompanionPendingProposal)=>{
    if(busy||savingSuggestionRef.current||dismissingSuggestionRef.current)return;
    dismissingSuggestionRef.current=item.messageId;
    setDismissingSuggestion(item.messageId);
    setError(null);
    try{
      await dismissProposal(item.messageId);
    }finally{
      dismissingSuggestionRef.current=null;
      setDismissingSuggestion(null);
    }
  };
  const openSuggestion=(item:CompanionPendingProposal)=>{
    if(busy||savingSuggestionRef.current||dismissingSuggestionRef.current)return;
    void open({id:item.threadId,title:item.threadTitle,createdAt:item.createdAt,updatedAt:item.createdAt});
  };
  const controls = <div className="sf-hm-tools">
    <button onClick={()=>setSheet({shelf:"threads"})} disabled={busy}><Glyph name="history"/>历史对话</button>
    <button onClick={()=>setSheet({shelf:"memory"})} disabled={busy}><Glyph name="book"/>记录</button>
    <button onClick={()=>setIdentity(true)} disabled={busy}><Glyph name="settings"/>主页对话设置</button>
    <button onClick={()=>setSelfOpen(true)} disabled={busy}><Glyph name="book"/>她的自我</button>
    <button onClick={()=>setMemoryOpen(true)} disabled={busy}><Glyph name="book"/>核心记忆</button>
    <button onClick={()=>setCapabilitiesOpen(true)} disabled={busy}><Glyph name="settings"/>工具能力</button>
    <button onClick={()=>setAuditOpen(true)} disabled={busy}><Glyph name="settings"/>审计账本</button>
    {thread?.id && <button onClick={()=>setSummaryFor(thread.id)} disabled={busy}><Glyph name="book"/>对话摘要</button>}
  </div>;
  const composer = data && <div className="sf-hm-compose">
    {hasLocal && <label className="sf-hm-attachment" title="仅对本次对话生效">
      <input type="checkbox" checked={includeLocalHistory} disabled={busy} onChange={e=>setCarryLocal(e.target.checked)}/>
      包含本对话中此前的本地问答
    </label>}
    {origin && <div className="sf-hm-attachment"><Glyph name="book"/><span>{modelLabel(data)==="本地查询"
      ? `已附资料：${origin.text.slice(0,36)}（仅本地模式不调用模型）`
      : `已附资料：${origin.text.slice(0,36)}`}</span>
      <button className="sf-btn sf-btn-sm" disabled={busy} onClick={()=>setOrigin(null)}>移除</button></div>}
    <textarea ref={textArea} className="sf-textarea" aria-label="与 SuperFish 对话" placeholder="输入问题或指令…" maxLength={8000} rows={2}
      value={input} readOnly={busy} onChange={e=>setText(e.target.value)}
      onKeyDown={createEnterHandler(()=>void send(input),{allowShiftNewline:true})}/>
    <div className="sf-hm-row">
      <button className="sf-hm-model" title="主页对话设置" disabled={busy} onClick={()=>setIdentity(true)}>
        <i/><span>{modelLabel(data)}</span><Glyph name="settings" size={14}/>
      </button>
      <span className="sf-hm-privacy">{modelLabel(data)==="本地查询"?"不调用模型":data.profile.allowContext?"共享上下文":"不读上下文"}</span>
      {pending ? <button className="sf-btn" onClick={()=>controller.current?.abort()}>停止回答</button>
        : <button className="sf-btn sf-btn-primary" title="Enter 发送" onClick={()=>void send(input)} disabled={busy||!input.trim()}><Glyph name="send"/>发送</button>}
    </div>
  </div>;
  const due=data?.due??[];
  const upcoming=[...due,...(data?.upcoming??[]).filter(r=>!due.some(d=>d.id===r.id))].slice(0,3);
  const suggestions=(data?.pendingProposals??[]).slice(0,10);
  const content = !data ? <div className="sf-hm-empty">{error ? <button className="sf-btn" onClick={()=>void refresh()}>重试</button>:"正在打开主页…"}</div>
    : inside ? <div className="sf-hm-room">
      <div className="sf-hm-head">
        {!quick && <button className="sf-btn sf-btn-ghost" onClick={begin} disabled={busy}><Glyph name="back"/>主页</button>}
        <strong title={thread?.title}>{thread?.title??"新对话"}</strong>
        {controls}
        <button className="sf-btn sf-btn-sm" onClick={begin} disabled={busy}><Glyph name="plus"/>新对话</button>
      </div>
      <Conversation thread={key} messages={items} pending={pending} older={more}
        load={()=>thread?open(thread,true):Promise.resolve()} save={draft=>setSheet({shelf:draft.kind,draft})} dismiss={dismissProposal}
        inspect={inspect} apply={change}/>
      <CapabilityGrantRequestsSection capabilities={[]}
        onNotice={(message: string) => { setNotice(message); setError(null); }} />
      {composer}
    </div> : <div className="sf-hm-page">
      <Greeting data={data} records={setSheet} navigate={onNavigate}/>
      <div className="sf-hm-body">
        {controls}
        {composer}
        <CapabilityGrantRequestsSection capabilities={[]}
          onNotice={(message: string) => { setNotice(message); setError(null); }} />
        <div className="sf-hm-prompts">{prompts.map(([icon,title,text])=>
          <button key={icon} disabled={busy} onClick={()=>{setText(text);focus();}}><Glyph name={icon} size={15}/>{title}</button>)}</div>
        {suggestions.length>0 && <section className="sf-hm-inbox" aria-labelledby="sf-hm-inbox-title">
          <div className="sf-hm-inbox-head">
            <h2 className="sf-hm-inbox-title" id="sf-hm-inbox-title"><Glyph name="book"/>待你确认的记忆建议
              <span className="sf-hm-inbox-count" title={`${suggestions.length} 条待确认`}>{suggestions.length}</span></h2>
            <small className="sf-hm-inbox-hint">也可以打开原对话查看全文；忽略后不再提示，原对话正文仍保留。</small>
          </div>
          <ul className="sf-hm-inbox-list">
            {suggestions.map(item=><li className="sf-hm-suggestion" key={item.messageId}>
              <div className="sf-hm-suggestion-meta">
                <span className="sf-hm-suggestion-kind" data-kind={item.kind}>{suggestionLabels[item.kind]??"建议"}</span>
                <span className="sf-hm-suggestion-source" title={item.threadTitle}>{item.threadTitle}</span>
                <time dateTime={item.createdAt}>{localTime(item.createdAt)}</time>
              </div>
              <p className="sf-hm-suggestion-text">{item.text}</p>
              {item.kind==="commitment" && item.dueAt && <small className="sf-hm-suggestion-due">约定时间：{localTime(item.dueAt)}</small>}
              {item.kind==="memory" && <>
                <div className="sf-hm-row sf-hm-suggestion-validity">
                  <label htmlFor={`sf-hm-validity-${item.messageId}`}>保留至（选填）</label>
                  <input id={`sf-hm-validity-${item.messageId}`} type="date" className="sf-input"
                    title="按 UTC 当日 23:59:59 结束；留空表示长期有效"
                    value={validity[item.messageId]??""} disabled={busy||decidingSuggestion}
                    onChange={e=>{const value=e.target.value;setValidity(prev=>{const next={...prev};if(value)next[item.messageId]=value;else delete next[item.messageId];return next;});}}/>
                  {validity[item.messageId] && <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost"
                    disabled={busy||decidingSuggestion}
                    onClick={()=>setValidity(prev=>{const next={...prev};delete next[item.messageId];return next;})}>清除</button>}
                </div>
                <small className="sf-hm-muted">留空表示长期有效；过期后不再进入回答，仍可到“记录”里查看或续期。</small>
              </>}
              <div className="sf-hm-row sf-hm-suggestion-actions">
                <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={busy||decidingSuggestion}
                  aria-busy={savingSuggestion===item.messageId||undefined} onClick={()=>void saveSuggestion(item)}>核对并保存</button>
                <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy||decidingSuggestion}
                  title="忽略后不再提示，原对话正文仍保留"
                  aria-busy={dismissingSuggestion===item.messageId||undefined} onClick={()=>void dismissSuggestion(item)}>忽略</button>
                <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy||decidingSuggestion}
                  onClick={()=>openSuggestion(item)}>查看原对话</button>
              </div>
            </li>)}
          </ul>
        </section>}
        <SessionAlertsCenter alerts={sessionAlerts} openSession={props.openSession}/>
        <AttentionChangesCenter changes={attentionChanges}/>
        <div className="sf-hm-desk">
          <section>
            <div className="sf-hm-row"><strong><Glyph name="history"/>最近对话</strong>
              <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={()=>setSheet({shelf:"threads"})}>全部对话 <Glyph name="go" size={13}/></button></div>
            {data.recent.length ? data.recent.slice(0,3).map(t=>
              <button className="sf-hm-item" key={t.id} disabled={busy} onClick={()=>void open(t)}>
                <span>{t.title}</span><small>{localTime(t.updatedAt).slice(5)}</small>
              </button>) : <div className="sf-hm-empty">暂无最近对话</div>}
          </section>
          <section>
            <div className="sf-hm-row"><strong><Glyph name="target"/>未完成待办</strong>
              <button className="sf-btn sf-btn-sm sf-btn-ghost" disabled={busy} onClick={()=>setSheet({shelf:"commitment",draft:{kind:"commitment",text:""}})}><Glyph name="plus" size={14}/>新建待办</button></div>
            {upcoming.length ? upcoming.map(r=>
              <button className="sf-hm-item" key={r.id} disabled={busy} onClick={()=>setSheet({shelf:"commitment",selected:r.id})}>
                <span>{r.text}</span><small data-due={due.includes(r)}>{due.includes(r)?"已到期":localTime(r.dueAt).slice(5)||"待定"}</small>
              </button>) : <div className="sf-hm-empty">暂无待办，可直接输入「明天九点提醒我……」</div>}
          </section>
        </div>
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
    <style>{homeStyles}{toolCapabilitiesStyles}</style>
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
    {selfOpen && <CompanionSelf onClose={()=>setSelfOpen(false)}/>}
    {memoryOpen && <CoreMemory onClose={()=>setMemoryOpen(false)}/>}
    {capabilitiesOpen && <CapabilityCenter onClose={()=>setCapabilitiesOpen(false)}/>}
    {auditOpen && <CompanionAuditCenter onClose={()=>setAuditOpen(false)}/>}
    {thread && summaryFor===thread.id && <ThreadSummarySheet key={thread.id} threadId={thread.id} onClose={()=>setSummaryFor(null)}/>}
  </>;
}
