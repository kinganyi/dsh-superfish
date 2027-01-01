import { useEffect, useRef, useState } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import type { W3PartnerClient, LongTermText, W3PartnerMemoryItem } from "./w3-partner-client.ts";

/** 保存成功后交给父组件的真实结果：新版本条目（含新 entryId / updatedAt）与是否留在弹窗内继续修订。 */
export type LongTermSavedResult = { item: W3PartnerMemoryItem; keepOpen: boolean };
type ConflictLatest = LongTermText & { entryId?: string };

function errorCode(cause: unknown): string {
  return cause && typeof cause === "object" && typeof (cause as { code?: unknown }).code === "string"
    ? (cause as { code: string }).code
    : "";
}

/** 并发版本冲突只含「旧版本失效 / 同条被更新」；重复内容等业务码走普通提示。 */
function isVersionConflict(code: string, message: string): boolean {
  if (code === "STALE_MEMORY" || code === "MEMORY_NOT_CURRENT") return true;
  if (code === "DUPLICATE_MEMORY" || code === "MEMORY_EXISTS") return false;
  return message.includes("这条记忆已被更新") || message.includes("这条长期记忆已变化");
}

export function LongTermEditor({client,botId,memoryId,close,saved}:{
  client:W3PartnerClient; botId:string; memoryId?:string; close:()=>void; saved:(result:LongTermSavedResult)=>Promise<void>
}){
  const empty: LongTermText = {title:"",body:""};
  const [activeId,setActiveId]=useState<string|undefined>(memoryId);
  const [base,setBase]=useState<LongTermText>();
  const [draft,edit]=useState<LongTermText>(empty);
  const [error,fail]=useState("");
  const [retry,reread]=useState(0);
  const [leaving,ask]=useState(false);
  const [saving,busy]=useState(false);
  const [conflict,setConflict]=useState<{latest?:ConflictLatest}|null>(null);
  const [showLatest,setShowLatest]=useState(false);
  const [notice,setNotice]=useState("");
  const lock=useRef(false);
  useEffect(()=>{
    let live=true;
    if(!activeId) return;
    fail("");
    void client.readLongTerm!(botId,activeId).then(full=>{
      if(live){setBase(full);edit(full)}
    }).catch(()=>{if(live)fail("未能打开这条记忆的全文，请刷新或检查服务版本。")});
    return ()=>{live=false};
  },[botId,client,activeId,retry]);
  const dirty=draft.title.trim()!==(base?.title??"").trim() || draft.body.trim()!==(base?.body??"").trim();
  const canSave=!!draft.title.trim() && !!draft.body.trim() && !saving;
  const cancel=()=>{ if(!saving) { if(dirty) ask(true); else close(); } };
  async function loadLatest():Promise<ConflictLatest|undefined>{
    if(!activeId) return undefined;
    try{
      if(client.resolveCurrentLongTerm){
        // 旧 id 可能已被他人内容修改 supersede：沿版本链解析到当前 active 条目（含新 entryId）。
        const current=await client.resolveCurrentLongTerm(botId,activeId);
        const latest:ConflictLatest={entryId:current.entryId,title:current.title,body:current.body,updatedAt:current.updatedAt};
        setConflict({latest}); return latest;
      }
      const latest=await client.readLongTerm!(botId,activeId); setConflict({latest}); return latest;
    }
    catch{ setConflict({}); return undefined; }
  }
  async function submit(keepOpen=false, updatedAt?:string, targetMemoryId?:string, force=false){
    if(lock.current || (activeId && !base) || (!dirty && !force))return;
    lock.current=true;busy(true);fail("");setNotice("");
    // Y-2: 乐观锁基线优先取调用方给出的最新时间，其次当前已对齐的 base，最后才回退草稿上的旧时间。
    const stamp=updatedAt ?? base?.updatedAt ?? draft.updatedAt;
    const payload:LongTermText={title:draft.title,body:draft.body,...(stamp ? {updatedAt: stamp} : {})};
    const targetId=targetMemoryId ?? activeId;
    try{
      const item=await client.saveLongTerm!(botId,payload,targetId);
      await saved({item,keepOpen});
      setConflict(null);setShowLatest(false);
      if(keepOpen){
        // 保存会生成新的 entryId（旧版被 supersede 不再是 active）；原地切到新条目，界面回到「正在读取全文…」再载入新版本。
        ask(false);setBase(undefined);edit(empty);setActiveId(item.entryId);
        setNotice("已保存为新版本，可继续修订（旧版关系已保留）");
      }else if(item.entryId && item.entryId!==activeId){
        setActiveId(item.entryId);
      }
    }catch(e){
      const code=errorCode(e);
      const message=e instanceof Error?e.message:"未能保存，请重试";
      if(isVersionConflict(code,message)){
        // 不丢用户正文：保留 draft，拉取最新版本作为对照与人门重试基线。
        setNotice("");setShowLatest(false);setConflict({});
        await loadLatest();
      }else{
        fail(message);
      }
    }finally{lock.current=false;busy(false)}
  }
  async function retryWithLatest(){
    if(lock.current || saving || !activeId) return;
    const latest=conflict?.latest ?? await loadLatest();
    if(!latest){fail("没能读取最新版本，请稍后再试。");return;}
    if(draft.title.trim()===latest.title.trim() && draft.body.trim()===latest.body.trim()){
      setBase(latest);setConflict(null);setShowLatest(false);
      if(latest.entryId && latest.entryId!==activeId) setActiveId(latest.entryId);
      setNotice("最新版与你保留的内容一致，无需重复保存。");
      return;
    }
    // 不提前清空 conflict/改写 base：非冲突网络失败时仍保留冲突入口，重试基线始终来自 latest。
    await submit(false, latest.updatedAt, latest.entryId ?? activeId, true);
  }
  function discardToLatest(){
    const latest=conflict?.latest;
    if(!latest) return;
    setBase(latest);edit(latest);setConflict(null);setShowLatest(false);
    if(latest.entryId && latest.entryId!==activeId) setActiveId(latest.entryId);
    setNotice("已载入最新版本，你的修改已放弃。");
  }
  const statusNote=<p role="status" className="n1e-notice" style={{fontSize:15,margin:0}}>{notice}</p>;
  return <SfDialog layoutKind="editor" open title={activeId?"修改长期记忆":"添加长期记忆"} width={650} onRequestClose={()=>{if(saving)return false;if(dirty){ask(true);return false}return true}} onClose={close}
    footer={leaving?<><span style={{marginRight:"auto",fontSize:15}}>放弃未保存的修改？</span><button type="button" className="sf-btn" onClick={()=>ask(false)}>继续编辑</button><button type="button" className="sf-btn sf-btn-danger" onClick={close}>放弃修改</button></>:
      conflict?<><span style={{marginRight:"auto",fontSize:15,color:"var(--sf-ink-2,#40515d)"}}>已保留你的修改</span><button type="button" className="sf-btn" disabled={saving} onClick={cancel}>取消</button><button type="button" className="sf-btn sf-btn-primary" disabled={saving||!draft.title.trim()||!draft.body.trim()} onClick={()=>void retryWithLatest()}>{saving?<SfLoading variant="compact" label="正在保存…" />:"基于最新版重试保存"}</button></>:
      <><button type="button" className="sf-btn" disabled={saving} onClick={cancel}>取消</button><button type="button" className="sf-btn" disabled={!dirty||!canSave} onClick={()=>void submit(true)}>保存并继续修订</button><button type="button" className="sf-btn sf-btn-primary" disabled={!dirty||!canSave} onClick={()=>void submit(false)}>{saving?<SfLoading variant="compact" label="正在保存…" />:"保存记忆"}</button></>}>
    {activeId&&!base?(error?<p role="alert" style={{fontSize:15,color:"var(--sf-danger)"}}>{error} <button type="button" className="sf-btn" onClick={()=>reread(i=>i+1)}>重新读取</button></p>:<SfLoading variant="block" label="正在读取全文…" />):<div className="fn-form">
      {notice && statusNote}
      <label>标题<input value={draft.title} disabled={saving} onChange={e=>edit({...draft,title:e.target.value})}/></label>
      <label>要记住的内容<textarea rows={9} disabled={saving} value={draft.body} onChange={e=>edit({...draft,body:e.target.value})}/></label>
      <p>这条记忆跟随伙伴，在不同项目中都可以使用。{activeId?"保存后替代原文，沿用原来的使用权限。":"仅在一个项目中适用的内容，请写到「项目经历」。"}</p>
      {conflict && <div role="alert" style={{display:"flex",flexDirection:"column",gap:8,border:"1px solid var(--sf-border)",borderRadius:8,padding:12,fontSize:15,lineHeight:"22px",minWidth:0}}>
        <p style={{margin:0,fontSize:15}}>这条记忆刚有新版本，已保留你的修改，点击重试将基于最新版本保存</p>
        <div style={{display:"flex",flexWrap:"wrap",gap:8}}>
          <button type="button" className="sf-btn" disabled={saving||!conflict.latest} onClick={()=>setShowLatest(v=>!v)}>{showLatest?"收起当前最新版本":"查看当前最新版本"}</button>
          <button type="button" className="sf-btn" disabled={saving||!conflict.latest} onClick={discardToLatest}>放弃我的改动，载入最新版</button>
        </div>
        {showLatest && conflict.latest && <div style={{display:"flex",flexDirection:"column",gap:4,minWidth:0}}>
          <strong style={{fontSize:16}}>当前最新版本 · {conflict.latest.title}</strong>
          <div style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere",fontSize:15,lineHeight:"24px"}}>{conflict.latest.body}</div>
        </div>}
      </div>}
    </div>}
    {!(activeId&&!base) && error && <p role="alert" style={{fontSize:15,color:"var(--sf-danger)"}}>{error}</p>}
  </SfDialog>
}
