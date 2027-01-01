import { useEffect, useRef, useState } from "react";
import { fetchSuperfish, type FunctionBriefDto, type FunctionDetailDto } from "../../api.ts";
import type { BotEnhancementsClient } from "../../../shared/n1-bot-overview-contract.ts";
import type { N1BotSummary } from "../../../shared/stage-n1-contracts.ts";
import { FunctionImportPanel } from "./function-import-panel.tsx";
import { functionStatusLabel } from "./function-labels.ts";
import { downloadMarkdown } from "./function-lifecycle.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { Plate, Stamp } from "../../atelier/Print.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { ProvenanceDrawer } from "../../components/ProvenanceDrawer.tsx";

type Props={recipient?:N1BotSummary;clearRecipient?:()=>void;onReturnToBot?:(botId:string)=>void;client:BotEnhancementsClient;members:readonly N1BotSummary[];inspect:(id:string)=>void;changed:()=>void};

/** 后端 normalizeSkillSlug 的同一套清洗规则：小写字母、数字与短横线，去首尾短横线，最长 64。 */
export function sanitizeFunctionSlug(raw:string):string{
  // O-2: 先截断到 64 再收尾横线，避免截断点落在 "-" 上产出过不了自身 pattern 的尾横线。
  return String(raw??"").trim().toLowerCase().replace(/^skill:/,"").replace(/[^a-z0-9]+/g,"-").slice(0,64).replace(/^-+|-+$/g,"");
}

function suffixedSlug(base:string,n:number):string{
  const suffix="-"+n;
  const head=base.slice(0,Math.max(2,64-suffix.length)).replace(/-+$/g,"");
  return head+suffix;
}

/** 根据职能名给合规英文 slug 建议（与后端 normalizeSkillSlug 同算法）；中文等清洗后不足 2 位时给稳定结构 fn-xxxxxx；
 *  传入已有 slug 集合时自动追加 -2/-3… 去重（总长 ≤64 且不以短横线结尾）。 */
export function suggestFunctionSlug(rawName:string,taken?:ReadonlySet<string>|readonly string[]):string{
  const used=new Set<string>(taken ?? []);
  const base=sanitizeFunctionSlug(rawName);
  let candidate=base;
  if(candidate.length<2){
    const tail=Math.random().toString(36).replace(/[^a-z0-9]/g,"").slice(2,8).padEnd(6,"0");
    candidate="fn-"+tail;
  }
  if(!used.has(candidate)) return candidate;
  for(let n=2;n<1000;n+=1){
    const next=suffixedSlug(candidate,n);
    if(!used.has(next)) return next;
  }
  return candidate;
}

async function call<T>(path:string,body?:object,method="POST"){
  const result=await fetchSuperfish<T>("/functions"+path, body?{method,headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:undefined);
  if(!result.ok){
    const code=String(result.code??""),raw=String(result.message??"");
    const message=result.code==="PREDICTION_REQUIRED"?"请先在修订草稿中说明预期改善和验证方法，再发布。":
      (code==="INVALID_FUNCTION_SLUG" || raw==="INVALID_FUNCTION_SLUG")?"唯一标识格式不合适：请用至少 2 位小写字母或数字组成、短横线分隔的英文标识（如 layout-review）":
      code==="FUNCTION_SLUG_CONFLICT"?"唯一标识已被其它职能占用，请换一个标识":
      /UNIQUE constraint failed|SQLITE/i.test(raw)?"操作未完成，请检查填写内容或稍后重试":
      raw || "操作未完成，请稍后重试";
    throw new Error(message);
  }
  return result.data;
}
const kinds={golden:"正例",negative:"反例",regression:"回归",calibration:"校准"};
export function FunctionLibrary(props:Props){
  const [list,setList]=useState<readonly FunctionBriefDto[]>(),[id,pick]=useState(""),[q,search]=useState(""),[filter,show]=useState("");
  const [rev,tick]=useState(0),[error,fail]=useState(""),[mode,open]=useState(""),[saving,busy]=useState(false);
  const [provTarget,setProvTarget]=useState<{kind:string;id:string}|null>(null);
  const refresh=()=>{tick(v=>v+1);props.changed()};
  useEffect(()=>{
    let live=true;fail("");
    void call<FunctionBriefDto[]>("").then(items=>{if(live)setList(items)}).catch(e=>{if(live)fail(e.message)});
    return ()=>{live=false};
  },[rev]);
  const visible=list?.filter(x=>(filter==="unused"?!x.mountedBotCount:!filter||x.status===filter)
    && (x.name+" "+x.slug+" "+x.summary).toLowerCase().includes(q.toLowerCase().trim()));
  // Y-1: id 非空但列表尚未刷到时保持占位，绝不回退误显示 visible[0]。
  const selected=id?visible?.find(x=>x.functionId===id):visible?.[0];
  return <div className="fn-library">
    <aside>
      <div className="fn-tools">
        <input type="search" aria-label="搜索职能" placeholder="名称、用途或标识" value={q} onChange={e=>search(e.target.value)}/>
        <select aria-label="职能状态" value={filter} onChange={e=>show(e.target.value)}><option value="">全部状态</option>
          {["published","draft","review","blocked","deprecated","retired"].map(st=><option key={st} value={st}>{functionStatusLabel(st)}</option>)}
          <option value="unused">尚未装配</option></select>
      </div>
      <div className="fn-shelf">
        {error&&<p role="alert">{error}<button type="button" className="sf-btn sf-btn-sm" onClick={refresh}>重试</button></p>}
        {!list&&!error&&<p><SfLoading variant="inline" label="读取职能…" /></p>}
        {visible?.map(fn=><button type="button" className="sf-btn sf-btn-ghost" key={fn.functionId} disabled={saving} aria-pressed={fn===selected} onClick={()=>pick(fn.functionId)}>
          <strong>{fn.name}</strong><span>{functionStatusLabel(fn.status)}　v{fn.revision} · {fn.mountedBotCount} 位伙伴</span>
        </button>)}
        {visible?.length===0&&<p>{list?.length?"没有符合条件的职能":"还没有职能"}</p>}
      </div>
      <footer><button type="button" className="sf-btn" onClick={()=>open("import")}>导入职能</button><button type="button" className="sf-btn sf-btn-primary" onClick={()=>open("new")}>新建职能</button></footer>
    </aside>
    {selected?<Edition {...props} key={selected.functionId} brief={selected} refresh={refresh} busy={busy} saving={saving}
      allFunctions={list??[]} onInspectProvenance={(kind,id)=>setProvTarget({kind,id})}/>:
      id?<div className="fn-empty"><SfLoading variant="block" label="正在读取所选职能…" /></div>:
      <div className="fn-empty"><Plate subject="trunk" size={210}/><h2>职能库</h2><p>从已有技能导入，或为伙伴写下第一项工作方法。</p></div>}
    {mode&&<SfDialog layoutKind="editor" open width={700} title={mode==="import"?"导入职能":"新建职能"} onRequestClose={()=>!saving} onClose={()=>open("")}
      footer={mode==="new"?<><button type="button" className="sf-btn" disabled={saving} onClick={()=>open("")}>取消</button><button type="submit" form="fn-create-form" className="sf-btn sf-btn-primary" disabled={saving}>{saving?<SfLoading variant="compact" label="正在保存…" />:"保存为草稿"}</button></>:undefined}>
      <div className="n1b-page fn-dialog">{mode==="import"?<FunctionImportPanel client={props.client} initialOpen
        onDraftAdded={draft=>{show("");search("");pick(draft.functionId);tick(v=>v+1);props.changed();}}
        onPublished={async draft=>{show("");search("");pick(draft.functionId);refresh();}}
        onInspectFunction={functionId=>{show("");search("");pick(functionId);open("");}}/>:
      <CreateFunction existingSlugs={(list??[]).map(x=>x.slug)} onSave={async body=>{busy(true);try{
        const fn=await call<FunctionDetailDto>("",body);show("");search("");pick(fn.functionId);refresh();open("");
      }finally{busy(false)}}} saving={saving}/>}</div>
    </SfDialog>}
    <ProvenanceDrawer target={provTarget} onNavigate={(kind,id)=>setProvTarget({kind,id})} onClose={()=>setProvTarget(null)}/>
  </div>;
}
function CreateFunction({saving,onSave,existingSlugs}:{saving:boolean;onSave:(body:object)=>Promise<void>;existingSlugs?:readonly string[]}){
  const [error,fail]=useState("");
  const [name,setName]=useState("");
  const [slug,setSlug]=useState("");
  const [summary,setSummary]=useState("");
  const [body,setBody]=useState("");
  const slugEdited=useRef(false);
  return <form id="fn-create-form" className="fn-form" noValidate onSubmit={e=>{
    e.preventDefault();fail("");
    const cleanName=name.trim(),cleanSummary=summary.trim();
    if(!cleanName){fail("请填写职能名称");return;}
    if(!cleanSummary){fail("请填写用途");return;}
    if(!body.trim()){fail("请填写工作方法");return;}
    const cleanedSlug=sanitizeFunctionSlug(slug);
    const manual=slugEdited.current || slug.trim().length>0;
    let finalSlug:string;
    if(manual){
      // O-2: 用户手输/手改过的标识绝不静默替换；不合规时中文提示并中止提交。
      if(cleanedSlug.length<2 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(cleanedSlug)){
        fail("唯一标识需至少 2 位小写字母或数字组成，可用单个短横线分隔（例如 review-v2）");
        return;
      }
      finalSlug=cleanedSlug;
    }else{
      finalSlug=suggestFunctionSlug(cleanName,existingSlugs);
    }
    setSlug(finalSlug);
    void onSave({name:cleanName,slug:finalSlug,summary:cleanSummary,body,status:"draft"}).catch(e=>fail(e.message));
  }}>
    <label>职能名称<input name="name" required value={name} disabled={saving} onChange={e=>{const v=e.target.value;setName(v);if(!slugEdited.current)setSlug(v.trim()?suggestFunctionSlug(v,existingSlugs):"");}}/></label>
    <label>唯一标识
      <span className="fn-slug-row">
        <input name="slug" required minLength={2} maxLength={64} pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="例如 layout-review" value={slug} disabled={saving}
          onChange={e=>{slugEdited.current=true;setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g,"").replace(/-{2,}/g,"-").replace(/^-/,"").slice(0,64));}}/>
        <button type="button" className="sf-btn sf-btn-sm" disabled={saving} onClick={()=>{slugEdited.current=true;setSlug(suggestFunctionSlug(name,existingSlugs));}}>重新生成</button>
      </span>
      <small>用于模型调用的唯一英文名：小写字母、数字和短横线（已自动填好，可不改）</small>
    </label>
    <label>用途<input name="summary" required value={summary} disabled={saving} onChange={e=>setSummary(e.target.value)}/></label>
    <label>工作方法<textarea name="body" rows={7} required value={body} disabled={saving} onChange={e=>setBody(e.target.value)}/></label>
    {error&&<p role="alert">{error}</p>}
  </form>
}
function Edition({client,brief,refresh,inspect,members,saving,busy,allFunctions,onInspectProvenance}:Props&{brief:FunctionBriefDto;refresh:()=>void;saving:boolean;busy:(b:boolean)=>void;allFunctions:readonly FunctionBriefDto[];onInspectProvenance:(kind:string,id:string)=>void}){
  const [detail,set]=useState<FunctionDetailDto>(),[error,fail]=useState(""),[tick,reload]=useState(0),[room,go]=useState("用法");
  const [ask,confirm]=useState<{label:string;action:()=>Promise<unknown>}>(),[recent,note]=useState("");
  const path="/"+encodeURIComponent(brief.functionId);
  useEffect(()=>{
    let live=true;fail("");
    void call<FunctionDetailDto>(path).then(d=>{if(live)set(d)}).catch(e=>{if(live)fail(e.message)});
    return ()=>{live=false};
  },[path,brief.updatedAt,tick]);
  async function write(action:()=>Promise<unknown>,done?:()=>void){
    if(saving)return;
    busy(true);fail("");note("");
    try{await action();done?.();note("已保存");reload(n=>n+1);refresh()}
    catch(e){fail(e instanceof Error?e.message:"操作未完成")}
    finally{busy(false);confirm(undefined)}
  }
  async function reloadDetail():Promise<void>{
    fail("");
    try{set(await call<FunctionDetailDto>(path))}
    catch(e){fail(e instanceof Error?e.message:"操作未完成")}
    refresh();
  }
  const d=detail;
  const prompt=(label:string,action:()=>Promise<unknown>)=>confirm({label,action});
  return <article className="fn-read">
    <header><div><span>{functionStatusLabel(brief.status)}　·　第 {brief.revision} 版</span><h2>{brief.name}</h2><p>{brief.summary}</p></div>
      <button type="button" className="sf-btn" onClick={()=>void client.exportFunctionMarkdown(brief.functionId).then(x=>downloadMarkdown("SKILL.md",x.markdown)).catch(e=>fail(e.message))}>导出技能</button></header>
    <nav>{["用法","步骤","用例","修订","挂载到伙伴"].map(x=><button type="button" className="sf-btn sf-btn-ghost" key={x} aria-pressed={room===x} onClick={()=>go(x)}>{x}</button>)}</nav>
    {error&&<div role="alert">{error}<button type="button" className="sf-btn sf-btn-sm" onClick={()=>reload(n=>n+1)}>重新读取</button></div>}
    {recent&&<span role="status">{recent}</span>}
    {!d&&!error&&<p><SfLoading variant="inline" label="读取正文…" /></p>}
    {d&&<>
      <section hidden={room!=="用法"}>
        {d.blockedReason&&<p role="alert">{d.blockedReason}</p>}
        {d.covers.length>0&&<p>适用于　{d.covers.join("、")}</p>}{d.doesNotCover.length>0&&<p>不适用于　{d.doesNotCover.join("、")}</p>}
        <div className="fn-prose">{d.body||"尚未填写正文"}</div>
        <p>执行 {brief.executionCount} 次，其中成功 {brief.successCount} 次</p>
        <button type="button" className="sf-btn" onClick={()=>go("修订")}><Stamp name="quill" size={19}/>修订方法</button>
      </section>
      <section hidden={room!=="步骤"}>
        {!d.steps.length&&<p>尚未拆分步骤。</p>}
        {d.steps.map(s=><div key={s.stepId}><h3>{s.ordinal}　{s.title}</h3><p>{s.instruction}</p>{s.acceptance&&<p>验收　{s.acceptance}</p>}{s.evidenceRequired&&<b>需保留证据</b>}</div>)}
      </section>
      <section hidden={room!=="用例"}>
        {d.cases.map(c=><div key={c.caseId}><h3>{kinds[c.kind]}　{c.title}</h3><p>{c.expectedBehavior}</p>{c.avoidBehavior&&<p>避免　{c.avoidBehavior}</p>}</div>)}
        <form className="fn-form" onSubmit={e=>{e.preventDefault();const form=e.currentTarget;void write(()=>call(path+"/cases",{...Object.fromEntries(new FormData(form)),sourceKind:"manual"}),()=>form.reset())}}>
          <h3>补充用例</h3><select aria-label="用例类型" name="kind">{Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}</select>
          <input aria-label="用例名称" name="title" required placeholder="使用场景"/><textarea aria-label="期望结果" name="expectedBehavior" placeholder="怎样才算做对" required/>
          <input name="avoidBehavior" aria-label="应避免" placeholder="应避免的行为"/><button type="submit" className="sf-btn" disabled={saving}>添加用例</button>
        </form>
      </section>
      <section hidden={room!=="挂载到伙伴"}>
        {members.map(m=>{
          const attached=d.mountedBots.some(b=>b.botId===m.botId);
          return <div className="fn-pair" key={m.botId}><button type="button" className="sf-btn sf-btn-sm" onClick={()=>inspect(m.botId)}>{m.name} ↗</button>
            <button type="button" data-sf-cap="fn.mount" className="sf-btn sf-btn-sm" disabled={saving||(!attached&&d.status!=="published")} onClick={()=>prompt((attached?"从"+m.name+"卸载":"为"+m.name+"装配")+"「"+d.name+"」",()=>attached?client.unmountBotFunction(m.botId,d.functionId):client.mountBotFunction(m.botId,d.functionId))}>{attached?"卸载":"挂载"}</button></div>
        })}{!members.length&&<p>暂无伙伴。</p>}{d.status!=="published"&&<p>正式发布后才能挂载。</p>}
      </section>
      <section hidden={room!=="修订"}>
        <div className="fn-revision-moved" data-testid="fn-revision-moved">
          <p>职能修订与测试已统一到「伙伴」页的修订工作台：打开伙伴详情 →「职能」→「打开修订」，即可编辑步骤、登记测试证据并走人门发布。</p>
        </div>
      </section>
    </>}
    {ask&&<SfDialog layoutKind="confirm" open width={470} title="确认职能变更" onRequestClose={()=>!saving} onClose={()=>confirm(undefined)}
      footer={<><button type="button" className="sf-btn" disabled={saving} onClick={()=>confirm(undefined)}>取消</button><button type="button" className="sf-btn sf-btn-primary" disabled={saving} onClick={()=>void write(ask.action)}>确认变更</button></>}>{ask.label}？</SfDialog>}
  </article>;
}
