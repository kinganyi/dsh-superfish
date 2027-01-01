import { createPortal } from "react-dom";
import { Plate, Stamp } from "../../atelier/Print.tsx";
import { useEffect, useRef, useState } from "react";
import {fetchSuperfish,jsonRequestInit,type RoomMessageDto,type ProjectRosterDto,type GoalProposalDto} from "../../api.ts";
import { GOAL_PROPOSAL_STATUS_META } from "../../i18n-labels.ts";
import type { Workspace } from "./common.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { usePolling } from "../../hooks/usePolling.ts";

const stages={recorded:"只记录在推进组",pending:"等待投递",queued:"已排队",delivered:"已送达",partial:"部分送达",skipped:"未投递",failed:"投递失败",unavailable:"当前无法投递"};
const decisions={approved:"已采纳",rejected:"未采纳",superseded:"已替换",withdrawn:"已撤回",proposed:"待决定"};

/** Map internal English proposal status tokens (e.g. `superseded`) to Chinese labels for user-facing alerts. */
function localizeProposalStatusText(message: string): string {
  return (message || "").replace(/\b(proposed|approved|rejected|superseded|withdrawn)\b/g,
    token => GOAL_PROPOSAL_STATUS_META[token]?.label ?? token);
}

type GoalMdKind = "h1" | "h2" | "h3" | "p" | "ul" | "ol";
type GoalMdBlock = { kind: GoalMdKind; text?: string; items?: string[] };

/** R-34: pure React Markdown blocks for the parchment preview — never builds HTML strings or innerHTML. */
function parseGoalMarkdown(source: string): GoalMdBlock[] {
  const blocks: GoalMdBlock[] = [];
  for (const raw of source.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({ kind: ("h" + heading[1].length) as GoalMdKind, text: heading[2] });
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\d+[.)、]\s*(.*)$/.exec(line);
    if (bullet || ordered) {
      const kind: GoalMdKind = bullet ? "ul" : "ol";
      const item = (bullet ?? ordered)![1];
      const last = blocks[blocks.length - 1];
      if (last && last.kind === kind && last.items) last.items.push(item);
      else blocks.push({ kind, items: [item] });
      continue;
    }
    const last = blocks[blocks.length - 1];
    if (last && last.kind === "p" && typeof last.text === "string") last.text += "\n" + line;
    else blocks.push({ kind: "p", text: line });
  }
  return blocks;
}

/** Inline **bold** → React <strong>; all other text stays plain text nodes (auto-escaped by React). */
function goalInline(text: string, keyPrefix: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).filter(Boolean).map((part, index) => {
    const bold = part.length > 4 && part.startsWith("**") && part.endsWith("**");
    return bold
      ? <strong key={keyPrefix + "-b" + index}>{part.slice(2, -2)}</strong>
      : <span key={keyPrefix + "-t" + index}>{part}</span>;
  });
}

function GoalMarkdownPreview({ source }: { source: string }) {
  const blocks = parseGoalMarkdown(source);
  if (!blocks.length) {
    return <p className="goal-doc-empty" style={{fontSize:16}}>还没有目标正文。写下你想让伙伴一起完成什么，或者先和 AI 讨论。</p>;
  }
  return <>{blocks.map((block, index) => {
    const key = "goal-md-" + index;
    if (block.kind === "h1" || block.kind === "h2" || block.kind === "h3") {
      const Heading = block.kind;
      return <Heading key={key} className={"goal-doc-" + block.kind}>{goalInline(block.text ?? "", key)}</Heading>;
    }
    if (block.kind === "ul" || block.kind === "ol") {
      const items = (block.items ?? []).map((item, itemIndex) => <li key={key + "-i" + itemIndex}>{goalInline(item, key + "-i" + itemIndex)}</li>);
      return block.kind === "ul" ? <ul key={key}>{items}</ul> : <ol key={key}>{items}</ol>;
    }
    return <p key={key}>{goalInline(block.text ?? "", key)}</p>;
  })}</>;
}

type ReloadOutcome = {
  ok: boolean;
  projectOk: boolean;
  rosterState: "ok" | "superseded" | "failed";
  versionChanged: boolean;
  version: number;
  errorText?: string;
};
export function ProjectGoal({client,data:{project},busy,patch,run,draft,onDraft,onFillDraft,onRebaseDraft,question,onQuestion,onOpenPanel,draftBaseVersion,footerMount,closeDialog}:Workspace & {
  draft?:string;onDraft:(s?:string)=>void;
  /** Fill local draft from a specific source (proposal / message) and record that source's baseVersion. */
  onFillDraft?:(text:string,baseVersion?:number)=>void;
  /** Explicitly adopt the latest server goal version as this draft's base after user confirmation. */
  onRebaseDraft?:(nextBaseVersion:number)=>void;
  question:string;onQuestion:(s:string)=>void;
  /** E2: switch the hosting dialog to another panel in place (配置项目会话 / 催收与设置). */
  onOpenPanel?:(panel:"项目会话"|"催收与设置")=>void;
  /** Version the restored local draft was based on, when known. */
  draftBaseVersion?:number;
}){
 const [mode,go]=useState(0),[roster,set]=useState<ProjectRosterDto>(),[error,fail]=useState(""),[receipt,tell]=useState("");
 const [choice,choose]=useState<{item:GoalProposalDto;accept:boolean}>(),[all,show]=useState(false);
 const [reply,to]=useState<RoomMessageDto>(), [note,write]=useState("");
 const [preview,setPreview]=useState(false);
 const goal=draft??project.goalContent??"", dirty=goal.trim()!==(project.goalContent??"").trim();
  const [confirmDraft,setConfirmDraft]=useState<{kind:"overwrite"|"discard";apply:()=>void}>();
  const [rebaseOverride,setRebaseOverride]=useState<number|undefined>(undefined);
  const effectiveDraftBase=rebaseOverride??draftBaseVersion;
 const path="/projects/"+encodeURIComponent(project.id), serial=useRef(0), stream=useRef<HTMLDivElement>(null);
 const version=project.goalVersion??0;
  const update=async(clearError=true):Promise<"ok"|"superseded"|"failed">=>{
    const seq=++serial.current;
    const res=await fetchSuperfish<ProjectRosterDto>(path+"/roster?limit=60",{cache:"no-store"}).catch(()=>null);
    // Superseded by a newer update: hand off to that newer request, never report it as a failure.
    if(seq!==serial.current)return "superseded";
    if(!res?.ok){if(clearError)fail("暂时无法读取推进组和提案。");return "failed"}
    if(clearError)fail("");set(res.data);return "ok";
  };
  const reload=async():Promise<ReloadOutcome>=>{
    const beforeVersion=project.goalVersion??0;
    const [rosterState,projectSettled]=await Promise.all([
      update(false),
      client.getProject(project.id,{force:true}).then(
        fresh=>({ok:true as const,fresh}),
        (err:unknown)=>({ok:false as const,message:err instanceof Error&&err.message?err.message.replace(/^请求失败：/,""):""}),
      ),
    ]);
    if(projectSettled.ok){
      // Sync fresh goalVersion/goalContent into local `project` (version & compare text derive from it),
      // so `item.baseVersion !== version` immediately disables stale 采纳修改 buttons.
      patch({project:projectSettled.fresh});
      const nextVersion=projectSettled.fresh.goalVersion??0;
      return {ok:rosterState!=="failed",projectOk:true,rosterState,versionChanged:nextVersion!==beforeVersion,version:nextVersion};
    }
    return {ok:false,projectOk:false,rosterState,versionChanged:false,version:beforeVersion,...(projectSettled.message?{errorText:projectSettled.message}:{})};
  };
  useEffect(()=>{void update();return ()=>{serial.current++}},[path]);
  useEffect(()=>{
    // R-34: leaving the goal text tab always returns the document card to its editable state.
    if(mode!==0)setPreview(false);
  },[mode]);
  usePolling(async () => { await update(); }, {
    enabled: !!mode && !busy && !choice, intervalMs: 15_000, immediate: false, pauseWhenHidden: true,
  });
 const proposals=roster?.goalProposals??[],pending=proposals.filter(p=>p.status==="proposed");
 const messages=[...(roster?.steeringMessages??[])].sort((a,b)=>a.createdAt.localeCompare(b.createdAt));
 const threads=new Set(messages.filter(m=>m.refs?.includes("project-goal")||m.body.startsWith("【项目目标讨论】")).map(m=>m.threadId||m.messageId));
 const shown=all?messages:messages.filter(m=>threads.has(m.threadId||m.messageId));
 useEffect(()=>{if(stream.current)stream.current.scrollTop=stream.current.scrollHeight},[mode,shown.at(-1)?.messageId,all]);
 function send(){
   if(!roster?.steeringRoom||!question.trim()||!goal.trim())return;
   run(async()=>{
     tell("");
     const body=["【项目目标讨论】"+(dirty?"未生效草稿": "第 "+version+" 版"),goal.trim(),"我的问题："+question.trim(),"请在本讨论中回复。如需调整目标，请提交项目目标修改提案，等我确认后再生效。"].join("\n\n");
     const res=await fetchSuperfish<RoomMessageDto>(path+"/steering/post",jsonRequestInit({body,refs:["project-goal"],threadId:reply?.threadId||reply?.messageId}));
     if(!res.ok)throw new Error(res.message);
     onQuestion("");to(undefined);show(false);
     tell("推进组已记录 · "+(res.data.deliveryStatus?stages[res.data.deliveryStatus]:"投递状态待确认"));
     await update();
   });
 }
  /** S04: shared explicit save used by the form submit and the dirty-blocking hint in the proposal tab. */
  function saveGoalText(){
    if(!dirty||!goal.trim()||busy)return;
    // Stale draft guard: never PUT-overwrite a newer goal with a draft based on an older version.
    if(typeof effectiveDraftBase==="number"&&effectiveDraftBase!==version){
      fail(`本地草稿基于第 ${effectiveDraftBase} 版目标，当前已是第 ${version} 版；为避免覆盖新内容，请先对照新版修改草稿（或复制留存后重新基于新版编辑）。`);
      return;
    }
    run(async()=>{
      const result=await client.saveProjectGoal(project.id,goal.trim());
      const savedVersion=typeof result.version==="number"?result.version:undefined;
      setRebaseOverride(undefined);onDraft(undefined);
      patch({project:{...project,goalContent:goal.trim(),goalVersion:result.version}});
      tell(savedVersion!==undefined?"已保存为第 "+savedVersion+" 版":"已保存目标正文");
      await update();
    });
  }
  const applyFillDraft=(text:string,baseVersion?:number)=>{
    setConfirmDraft(undefined);setRebaseOverride(undefined);
    if(onFillDraft)onFillDraft(text,baseVersion);
    else onDraft(text);
    go(0);tell("已填入目标正文草稿（未生效）");
  };
  const requestFillDraft=(text:string,baseVersion?:number)=>{
    // O6: never silently overwrite an existing unsaved draft that differs from incoming text.
    if(dirty&&goal.trim()&&goal.trim()!==text.trim()){
      setConfirmDraft({kind:"overwrite",apply:()=>applyFillDraft(text,baseVersion)});
      return;
    }
    applyFillDraft(text,baseVersion);
  };
  const applyDiscardDraft=()=>{setConfirmDraft(undefined);setRebaseOverride(undefined);onDraft(undefined);tell("");};
  const requestDiscardDraft=()=>{
    if(dirty||(draft!==undefined&&draft.trim()!=="")){setConfirmDraft({kind:"discard",apply:applyDiscardDraft});return}
    applyDiscardDraft();
  };
  const rebaseDraftToCurrent=()=>{
    setRebaseOverride(version);onRebaseDraft?.(version);fail("");
  };
  const renderGoalFooter=()=>{
    if(mode===0)return <><button type="button" className="sf-btn goal-foot-secondary" disabled={busy} onClick={()=>closeDialog?.()}>取消</button>
      <button type="submit" form="pf-goal-form" className="sf-btn sf-btn-primary goal-foot-primary" disabled={busy||!dirty||!goal.trim()}
        title={!dirty?"内容未修改":!goal.trim()?"先写下目标正文":undefined}>保存目标</button></>;
    if(mode===1)return <><button type="button" className="sf-btn goal-foot-secondary" disabled={busy} onClick={()=>closeDialog?.()}>取消</button>
      <button type="button" className="sf-btn sf-btn-primary goal-foot-primary" disabled={busy||!question.trim()||!goal.trim()||!roster?.steeringRoom} onClick={send}>发到推进组</button></>;
    if(choice)return <><button type="button" className="sf-btn goal-foot-secondary" disabled={busy} onClick={()=>{choose(undefined);write("")}}>返回</button>
      <button type="button" className={choice.accept?"sf-btn sf-btn-primary goal-foot-primary":"sf-btn sf-btn-danger goal-foot-primary"} disabled={busy} onClick={decide}>{choice.accept?"确认采纳并生效":"确认不采纳"}</button></>;
    return <><button type="button" className="sf-btn goal-foot-secondary" disabled={busy} onClick={()=>closeDialog?.()}>取消</button>
      <button type="button" className="sf-btn goal-foot-primary" disabled={busy} onClick={()=>go(0)}>返回目标正文</button></>;
  };
  function decide(){
    if(!choice)return;
    const {item,accept}=choice;
    run(async()=>{
      const result=await fetchSuperfish(path+"/goal-proposals/"+encodeURIComponent(item.proposalId)+(accept?"/approve":"/reject"),jsonRequestInit({note:note.trim()}));
      if(!result.ok){
       const isStale=result.code==="GOAL_PROPOSAL_STALE"||(accept&&result.code==="HTTP_409");
       const isNotPending=result.code==="PROPOSAL_NOT_PENDING";
       if(isStale||isNotPending){
         const detail=localizeProposalStatusText(result.message).trim();
         const reason=isNotPending
           ?`该提案已被处理（可能已被批准、退回或替换），本次操作未生效${detail?`（${detail}）`:""}`
            :result.code==="GOAL_PROPOSAL_STALE"?result.message:(result.message||"目标已被更新为新版本，本提案基于旧版本未生效");
         // Close the dead confirm form and clear note FIRST so `choice` no longer suppresses the 15s polling loop.
         choose(undefined);write("");tell("");
         fail(reason+" 正在刷新最新目标与提案…");
         const refreshed=await reload();
         if(isNotPending){
           fail(refreshed.ok
             ?`${reason}，${refreshed.rosterState==="superseded"?`目标已刷新至第 ${refreshed.version} 版，最新提案列表正在同步`:`已为你刷新最新目标与提案（当前第 ${refreshed.version} 版）`}，请核对后再操作。`
             :`${reason}。刷新未完成${refreshed.errorText?`（${refreshed.errorText}）`:""}，请点击「重试」拉取最新目标与提案。`);
         }else if(refreshed.ok&&refreshed.versionChanged){
           fail(`${reason} 已刷新最新目标与提案（当前第 ${refreshed.version} 版），请重新对照后再决定。`);
         }else if(refreshed.projectOk){
           fail(refreshed.ok
             ?`${reason} 提案状态已刷新（当前目标仍为第 ${refreshed.version} 版，提案列表已更新），请核对后再决定。`
             :`${reason} 目标已刷新至第 ${refreshed.version} 版，但提案列表刷新未完成，请点击「重试」。`);
         }else{
           fail(`${reason} 刷新未完成${refreshed.errorText?`（${refreshed.errorText}）`:""}，请点击「重试」拉取最新目标与提案。`);
         }
         return;
       }
       throw new Error(result.message);
      }
      choose(undefined);write("");tell(accept?"已采纳，目标已更新。":"已保留原目标。");
      if(accept)onDraft(undefined);
      await update();
      patch({project:await client.getProject(project.id,{force:true})});
    });
  }
 useEffect(()=>{setRebaseOverride(undefined);},[version,project.id]);
 const oldDraftBase=typeof effectiveDraftBase==="number"&&dirty&&effectiveDraftBase!==version;
 const footerHint=mode===0
   ?"Ctrl / ⌘ + Enter 快速保存"
   :mode===1
     ?"发给项目经理与伙伴，在推进组内讨论。"
     :choice
       ?choice.accept?"确认采纳后，提案内容才会写入正式目标。":"确认不采纳后，正式目标保持不变。"
       :"提案由你决定是否采纳；未采纳不会改动正式目标。";
 const footerBar=<>
   <span className="goal-foot-hint" style={{fontSize:15}}>{footerHint}</span>
   <span className="goal-foot-actions">{renderGoalFooter()}</span>
 </>;
 return <div className="pf-sheet pf-goal">
   <aside className="goal-side">
     <div className="goal-plate-slot"><Plate subject="sail" size={64}/></div>
     <div className="goal-version-slot">
       <span className="goal-version-badge"><strong style={{fontSize:15}}>{version?"第 "+version+" 版已生效":"尚未设定目标"}</strong></span>
       <small className="goal-version-note" data-dirty={dirty?"true":"false"} aria-hidden={dirty?undefined:"true"} style={{fontSize:15}}>草稿尚未生效</small>
     </div>
     <nav aria-label="目标操作">{["目标正文","与 AI 讨论","修改提案"].map((x,i)=><button key={x} type="button" className="sf-btn sf-btn-ghost" aria-pressed={mode===i} disabled={busy}
       onClick={()=>{go(i);choose(undefined);write("");tell("");if(i)void update()}}>
       <span className="goal-nav-label"><Stamp name={i===0?"quill":i===1?"letter":"compass"} size={16}/><span>{x}</span></span>
       {i===2&&!!pending.length&&<b style={{fontSize:15}}>{pending.length}</b>}</button>)}</nav>
   </aside>
   <section className="goal-main">
     <div className="goal-head">
       <div className="goal-head-text">
         <strong className="goal-head-title" style={{fontSize:19,lineHeight:"26px"}}>{mode===1?"项目推进组":mode===2?"待你决定":"目标正文"}</strong>
         <span className="goal-head-sub" style={{fontSize:15,lineHeight:"22px"}}>{mode===1?"和项目经理推敲目标范围与验收方式，修改提案由你决定是否采纳":mode===2?"对照原文审阅修改提案，你确认采纳后才会更新正式目标":"项目正式目标文本，保存新版本或先与伙伴推敲范围与验收"}</span>
       </div>
       <div className="goal-head-tools">
         {mode===0&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} onClick={()=>setPreview(!preview)}>{preview?"返回编辑":"排版预览"}</button>}
         {mode===1&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} onClick={()=>show(!all)}>{all?"只看目标讨论":"最近组内消息"}</button>}
         {mode!==0&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>void update()}>刷新</button>}
       </div>
     </div>
     {(receipt||error||confirmDraft)&&<div className="goal-overlays">
       {receipt&&<div className="goal-receipt" role="status" style={{fontSize:15}}>{receipt}</div>}
       {error&&<div className="goal-alert" role="alert" style={{fontSize:15}}><span className="goal-alert-text">{error}</span>
         <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} onClick={()=>void reload()}>重试</button></div>}
       {confirmDraft&&<div className="goal-confirm" role="alertdialog" aria-label={confirmDraft.kind==="overwrite"?"确认覆盖草稿":"确认放弃草稿"} aria-modal="false" style={{fontSize:15}}>
         <span className="goal-confirm-text" style={{fontSize:15}}>{confirmDraft.kind==="overwrite"?"当前有未保存的目标草稿，填入将覆盖当前手打草稿。确认覆盖吗？":"当前有未保存的目标草稿，放弃后不可恢复。确认放弃这份草稿吗？"}</span>
         <span className="goal-confirm-actions">
           <button type="button" className="sf-btn sf-btn-danger" style={{fontSize:15}} disabled={busy} onClick={()=>confirmDraft.apply()}>{confirmDraft.kind==="overwrite"?"确认覆盖":"确认放弃"}</button>
           <button type="button" className="sf-btn" style={{fontSize:15}} disabled={busy} onClick={()=>setConfirmDraft(undefined)}>取消</button>
         </span></div>}
     </div>}
     <div className="goal-body">
       {mode===0&&<form id="pf-goal-form" className="goal-doc-form" onSubmit={e=>{e.preventDefault();saveGoalText()}}>
         <div className="goal-doc-card">
           <div className="goal-doc-eyebrow">
             <label className="goal-doc-label" htmlFor="pf-goal-textarea" style={{fontSize:15}}><Stamp name="quill" size={16}/><span>目标正文</span></label>
             <span className="goal-doc-count" style={{fontSize:15}}>{dirty ? `${goal.length} 字 · 未保存` : version ? `第 ${version} 版正式文本` : "待设定"}</span>
           </div>
           {oldDraftBase&&<div className="pf-row goal-hint-row goal-doc-hint" data-testid="old-draft-base-hint">
             <p className="pf-grow" style={{fontSize:15}}>本地草稿基于第 {effectiveDraftBase} 版，当前已是第 {version} 版；直接保存会覆盖新内容。</p>
             <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={rebaseDraftToCurrent}>采用当前最新版为草稿基准</button></div>}
           {preview&&<div className="goal-doc-preview" data-testid="goal-markdown-preview"><GoalMarkdownPreview source={goal}/></div>}
           <textarea id="pf-goal-textarea" aria-label="目标正文" className="goal-doc-textarea" value={goal} placeholder="想让伙伴一起完成什么？写下目的、范围和验收方式。" disabled={busy}
             hidden={preview}
             onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==="Enter"&&!e.nativeEvent.isComposing)e.currentTarget.form?.requestSubmit()}}
             onChange={e=>{tell("");onDraft(e.target.value)}}/>
         </div>
         <div className="goal-doc-status">
           <small className="pf-grow" style={{fontSize:15}}>{dirty ? `${goal.length} 字 · 有未保存修改` : version ? `第 ${version} 版已生效 · 无未保存修改` : "尚未设定目标"}</small>
           <span className="goal-doc-status-actions">
             {dirty&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} onClick={()=>onDraft(undefined)} disabled={busy}>撤销修改</button>}
             <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy||!goal.trim()} onClick={()=>{go(1);tell("")}}>先和 AI 讨论</button>
           </span>
         </div>
       </form>}
       {!roster&&!error&&mode!==0&&<div className="goal-empty-card"><SfLoading variant="block" label="正在读取…" /></div>}
       {mode===1&&roster&&<div className="goal-chat">
         <div className="goal-stream" ref={stream}>
           {!roster.steeringRoom?<div className="pf-empty-state goal-empty-card">
             <p style={{fontSize:15}}>项目推进组尚未就绪。请先绑定项目会话或指定项目经理会话。</p>
             <div className="pf-row">
               {onOpenPanel&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>onOpenPanel("项目会话")}>配置项目会话</button>}
               {onOpenPanel&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>onOpenPanel("催收与设置")}>项目经理与催收设置</button>}
             </div>
           </div>:
             !shown.length?<div className="goal-empty-card"><p style={{fontSize:15}}>发给项目经理，和伙伴一起推敲范围与验收方式。目标的修改提案由你决定是否采纳。</p></div>:
             shown.map(m=><article key={m.messageId} className="goal-msg">
               <div className="goal-msg-head"><strong style={{fontSize:15}}>{m.botName||(m.actor==="owner"?"我":m.actor)}</strong><small style={{fontSize:15}}>{new Date(m.createdAt).toLocaleString()}</small></div>
               <p className="goal-msg-body" style={{fontSize:15}}>{m.body}</p>
               <div className="pf-row goal-msg-actions"><button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>to(m)}>回复</button>
                 {m.actor!=="owner"&&!!m.body.trim()&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>requestFillDraft(m.body,version)}>作为草稿起点</button>}</div></article>)}
         </div>
         <div className="goal-reply-slot">
           {reply&&<><span className="goal-reply-text" style={{fontSize:15}}>回复 {reply.botName||reply.actor}（发送时将附当前目标全文）</span>
             <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>to(undefined)}>取消回复</button></>}
         </div>
         <div className="goal-composer">
           <textarea aria-label="目标讨论内容" placeholder="想让项目经理先帮你确认什么？" disabled={busy} value={question} onChange={e=>onQuestion(e.target.value)} style={{fontSize:15}}/>
           <div className="pf-row goal-composer-meta"><small className="pf-grow" style={{fontSize:15}}>{!goal.trim()?"先写下目标正文":dirty?"随消息附上未生效的草稿全文":"附上第 "+version+" 版目标全文"} · 组内可见</small></div>
         </div>
       </div>}
       {mode===2&&roster&&<div className="goal-stream goal-proposals">
         {!pending.length&&<div className="goal-empty-card"><p style={{fontSize:15}}>暂时没有待决定的修改。伙伴提交提案后，可以在这里对照原文。</p></div>}
         {!choice&&dirty&&<div className="pf-row goal-hint-row goal-draft-banner"><p className="pf-grow" style={{fontSize:15}}>当前有未生效的正文草稿。请先核对或放弃草稿；过期基准提案不能直接采纳或填入草稿覆盖新版。</p>
           <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy||!goal.trim()} onClick={saveGoalText}>保存当前草稿</button>
           <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={requestDiscardDraft}>放弃正文草稿</button></div>}
         {(choice?[choice.item]:pending).map(item=>{
         const itemStale=item.baseVersion!==version;
         return <article key={item.proposalId} className="goal-proposal">
         <h2 className="goal-proposal-title" style={{fontSize:17,lineHeight:"24px"}}>{item.title}</h2><p className="goal-proposal-rationale" style={{fontSize:15}}>{item.rationale}</p>
         <div className="goal-compare"><div><strong style={{fontSize:15}}>当前目标</strong><p style={{fontSize:15}}>{project.goalContent||"尚未设定"}</p></div><div><strong style={{fontSize:15}}>建议改为</strong><p style={{fontSize:15}}>{item.proposedContent}</p></div></div>
         {!choice&&<div className="pf-row goal-proposal-actions"><button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy||itemStale} onClick={()=>requestFillDraft(item.proposedContent,item.baseVersion)}>填入正文草稿（暂不生效）</button></div>}
         {itemStale&&<p className="goal-stale-note" style={{fontSize:15}}>原目标已更新，请先与项目经理重新确认。</p>}
         {choice&&dirty&&<div className="pf-row goal-hint-row goal-draft-banner"><p className="pf-grow" style={{fontSize:15}}>请先处理正文草稿，再决定提案。</p>
           {!itemStale&&<button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy||!goal.trim()} onClick={saveGoalText}>保存当前草稿</button>}
           <button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={requestDiscardDraft}>放弃正文草稿</button></div>}
         {choice?<><label style={{fontSize:15}}>决定说明（选填）<input value={note} onChange={e=>write(e.target.value)} disabled={busy} style={{fontSize:15}}/></label>
         </>:
         <div className="pf-row goal-proposal-actions"><button type="button" className="sf-btn sf-btn-sm" style={{fontSize:15}} disabled={busy} onClick={()=>choose({item,accept:false})}>不采纳</button>
         <button type="button" className="sf-btn" style={{fontSize:15}} disabled={busy||dirty||itemStale} onClick={()=>choose({item,accept:true})}>采纳修改</button></div>}
        </article>;})}
         {!choice&&proposals.filter(p=>p.status!=="proposed").map(p=><details key={p.proposalId} className="goal-processed"><summary style={{fontSize:15}}><span aria-hidden="true" className="goal-chev">›</span><span className="goal-processed-title" style={{fontSize:15}}>{decisions[p.status]} · {p.title}</span></summary><p style={{fontSize:15}}>{p.proposedContent}</p></details>)}
       </div>}
     </div>
     {footerMount?createPortal(<div className="pf-footer-actions goal-footer">{footerBar}</div>,footerMount):<div className="pf-row goal-footer">{footerBar}</div>}
   </section>
 </div>;
}
