import { useEffect, useState, type ReactNode } from "react";
import type { CompanionMessage, CompanionRecord, CompanionRecordInput, CompanionThread } from "../../domain/companion.ts";
import { Glyph } from "../components/Icons.tsx";
import { SfConfirmAction, SfGlassModal } from "../components/Primitives.tsx";
import { SfSelect } from "../components/SfSelect.tsx";
import { labels, localTime, personal, type Kind, type Shelf } from "./client.ts";

interface Props {
  readonly shelf: Shelf;
  readonly draft?: CompanionRecordInput;
  readonly selected?: string;
  readonly onClose: () => void;
  readonly onChange: (notice: string, deletedThread?: string, saved?: CompanionRecord, removed?: string) => void;
  readonly onOpen: (thread: CompanionThread) => void;
  readonly onAttach: (record: CompanionRecord) => void;
}

const hints = {
  origin: "只作为诞生前的史料。默认留在本机，只有你在发送前明确附上，才供当轮阅读。",
  memory: "由你确认的经历和偏好。开启上下文后，其他对话也能按需找回。",
  reflection: "保留当时的判断和修改过程。观察可以改变，不会写成人格指令。",
  commitment: "在 SuperFish 面板内提示到期的约定。关闭宿主后不会发系统通知。",
  threads: "可按对话内容检索。删除对话后，单独保存的记录会保留。",
};
const shelves: Shelf[] = ["threads", "memory", "commitment", "reflection", "origin"];
const pageSize = 16;

export function Journal(props: Props): ReactNode {
  const [shelf, setShelf] = useState(props.shelf);
  const [q,setQ] = useState("");
  const [page,setPage] = useState(0);
  const [tick,refresh] = useState(0);
  const [items, setItems] = useState<readonly (CompanionThread|CompanionRecord)[]>([]);
  const [openOnly, setOpenOnly] = useState(false);
  const [busy,setBusy] = useState(false);
  const [loading,setLoading] = useState(false);
  const [draft,setDraft] = useState<CompanionRecordInput | undefined>(props.draft);
  const [selected,setSelected] = useState(props.selected);
  const [history,setHistory] = useState<readonly CompanionRecord[]>([]);
  const [source,setSource] = useState<CompanionMessage | null>(null);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");

  useEffect(() => {
    if (draft) return;
    let live = true;
    setError(""); setSource(null); setHistory([]); setLoading(true);
    const timer = window.setTimeout(async () => {
      if (selected) {
        const res = await personal.history(selected);
        if (!live) return;
        setLoading(false);
        if (!res.ok) return setError(res.message);
        setHistory(res.data);
        if (!res.data.length) return setError("记录已移除。");
        const id = res.data[0]?.messageId;
        if (id) {
          const msg = await personal.message(id);
          if (live && msg.ok) setSource(msg.data);
        }
      } else {
        const filter = new URLSearchParams({ q, offset:String(page*pageSize),limit:String(pageSize+1) });
        if (shelf === "commitment" && openOnly) filter.set("openOnly","1");
        if (shelf !== "threads") filter.set("kind",shelf);
        const res = shelf === "threads" ? await personal.threads(filter.toString()) : await personal.records(filter.toString());
        if (!live) return;
        setLoading(false);
        if (!res.ok) { setItems([]); return setError(res.message); }
        if (page && !res.data.length) setPage(page-1);
        setItems(res.data);
      }
    },q ? 180 : 0);
    return () => { live=false; window.clearTimeout(timer); };
  }, [shelf,q,page,openOnly,selected,tick,!!draft]);

  // When editing/saving a record sourced from a message, show that original message so the
  // owner can revise with the real evidence in view (SUPERFISH-NEXT: 用证据修订它).
  useEffect(() => {
    const messageId = draft?.messageId;
    if (!messageId) return;
    let live = true;
    void personal.message(messageId).then((res) => {
      if (live && res.ok && res.data) setSource(res.data);
    });
    return () => { live = false; };
  }, [draft?.messageId]);

  const close = () => {
    if (busy) return;
    if (draft && !props.draft) setDraft(undefined);
    else if (selected && !props.selected) setSelected(undefined);
    else props.onClose();
    setError(""); setNotice("");
  };
  const save = async (input: CompanionRecordInput) => {
    setBusy(true); setError("");
    const res = await personal.save(input);
    setBusy(false);
    if (!res.ok) return setError(res.message);
    const msg = labels[input.kind] + "已保存";
    props.onChange(msg, undefined, res.data);
    if (props.draft) { props.onClose(); return; }
    setDraft(undefined);setNotice(msg);refresh(tick+1);
  };
  const remove = async (id: string, thread = false) => {
    setBusy(true);
    const res = thread ? await personal.deleteThread(id) : await personal.forget(id);
    setBusy(false);
    if (!res.ok) return setError(res.message);
    props.onChange(thread ? "已删除对话" : "已删除记录及修订", thread ? id : undefined, undefined, thread ? undefined : id);
    if (props.selected) return props.onClose();
    setSelected(undefined); refresh(tick+1);
  };
  const entry = history[0];
  const file = async (f: File) => {
    if (!draft) return;
    setError("");
    if (f.size > 128000) return setError("请选择 32,000 字以内的 UTF-8 文本。");
    setBusy(true);
    try {
      const text = await f.text();
      if (!text.trim() || text.includes("\0") || text.includes("\uFFFD") || text.length>32000) setError("文件应为非空 UTF-8 文本，最多 32,000 字。");
      else setDraft({...draft,text});
    } catch { setError("文件读取失败。"); }
    finally {setBusy(false);}
  };
  return <SfGlassModal open width={680} title={draft ? (draft.id ? "修订" : "保存") + labels[draft.kind] : selected ? "记录详情" : "共同记录"}
    onClose={close} subtitle={draft ? hints[draft.kind] : undefined}
    footer={<>
      {error && <span className="sf-hm-error" role="alert">{error}</span>}
      {!error && notice && <span className="sf-hm-muted" role="status">{notice}</span>}
      {draft ? <>
        <button className="sf-btn" disabled={busy} onClick={close}>取消</button>
        <button className="sf-btn sf-btn-primary" disabled={busy||!draft.text.trim()} onClick={()=>void save({...draft,text:draft.text.trim()})}>确认保存</button>
      </> : <button className="sf-btn" onClick={close}>{selected && !props.selected?"返回列表":"完成"}</button>}
    </>}>
    {draft ? <>
      {!draft.id && draft.kind !== "origin" && <SfSelect<Kind> ariaLabel="记录类别" value={draft.kind}
        options={([ "memory","commitment","reflection" ] as const).map(value=>({value,label:labels[value]}))}
        onChange={kind=>setDraft({...draft,kind,done:false,dueAt:null})}/>}
      {draft.kind==="origin" && <label className="sf-hm-file">从本机读取 Markdown 或文本
        <input type="file" accept=".md,.txt,text/plain,text/markdown" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(f) void file(f);}}/>
      </label>}
      <textarea className="sf-textarea" aria-label="记录内容" placeholder="写下想留下的内容…" rows={6}
        value={draft.text} disabled={busy} maxLength={draft.kind==="origin"?32000:4000}
        onChange={e=>setDraft({...draft,text:e.target.value})}/>
      {draft.kind==="commitment" && <label className="sf-hm-row">提醒时间（本地，可留空）
        <input className="sf-input" type="datetime-local" value={localTime(draft.dueAt,true)}
          onChange={e=>setDraft({...draft,dueAt:e.target.value ? new Date(e.target.value).toISOString() : null})}/></label>}
      {draft.messageId && source && source.id === draft.messageId && <details className="sf-hm-evidence">
        <summary>{draft.id ? "原消息 · 修订依据" : "来源消息"} · {source.role==="user"?"我":"SuperFish"}</summary>
        <p className="sf-hm-prose">{source.text}</p>
      </details>}
    </> : selected ? (loading ? "正在翻阅…" : entry && <>
      <div className="sf-hm-row"><strong>{labels[entry.kind]} · 第 {entry.version} 版</strong>
        <span className="sf-hm-muted">{localTime(entry.updatedAt)}</span>
        {entry.kind==="commitment" && <span>{entry.done?"已履约":localTime(entry.dueAt)||"未定时间"}</span>}</div>
      <p className="sf-hm-prose">{entry.text}</p>
      <div className="sf-hm-row">
        {entry.kind==="origin" && <button className="sf-btn sf-btn-primary" onClick={()=>props.onAttach(entry)}>附到下一条消息</button>}
        {entry.kind==="commitment" && <button className="sf-btn sf-btn-primary" disabled={busy} onClick={()=>void save({...entry,done:!entry.done})}>{entry.done?"恢复约定":"标记已履约"}</button>}
        <button className="sf-btn" onClick={()=>setDraft(entry)}>修订</button>
        <SfConfirmAction label="删除" confirmLabel="永久删除全部版本" busy={busy} onConfirm={()=>remove(entry.id)}/>
      </div>
      <p className="sf-hm-muted">删除会移除全部修订和检索索引。历史对话中的原文、引用及已有备份会保留。</p>
      {source && <details><summary>查看来源消息 · {source.role==="user"?"我":"SuperFish"}</summary><p className="sf-hm-prose">{source.text}</p></details>}
      {history.slice(1).map(v=><details key={v.version}><summary>第 {v.version} 版 · {localTime(v.updatedAt)} {v.done?"已履约":localTime(v.dueAt)}</summary><p className="sf-hm-prose">{v.text}</p>
        <button className="sf-btn sf-btn-sm" disabled={busy} onClick={()=>setDraft({...v,version:entry.version})}>用这版修订</button></details>)}
    </>) : <>
      <div className="sf-hm-row">{shelves.map(k=><button key={k} className={"sf-btn sf-btn-sm "+(shelf===k?"sf-btn-ink":"sf-btn-ghost")}
        aria-pressed={shelf===k} onClick={()=>{setShelf(k);setQ("");setPage(0);setNotice("");}}>{k==="threads"?"全部对话":labels[k]}</button>)}</div>
      <p className="sf-hm-muted">{hints[shelf]}</p>
      <div className="sf-hm-row">
        <input type="search" className="sf-input" aria-label="搜索记录" style={{flex:"1 1 130px"}} value={q} maxLength={160} placeholder="搜索内容…" onChange={e=>{setQ(e.target.value);setPage(0);}}/>
        {shelf==="commitment" && <label><input type="checkbox" checked={openOnly} onChange={e=>{setOpenOnly(e.target.checked);setPage(0);}}/>只看未履约</label>}
        {shelf!=="threads" && <button className="sf-btn sf-btn-primary" onClick={()=>setDraft({kind:shelf,text:""})}><Glyph name="plus"/>{shelf==="origin"?"导入前史":"新建"}</button>}
      </div>
      <div className="sf-hm-items" aria-busy={loading}>
        {!loading && !items.length && <p className="sf-hm-empty">{q?"没有找到相符的内容。":"这里还没有记录。"}</p>}
        {items.slice(0,pageSize).map(item=><div className="sf-hm-row" key={item.id}>
          <button className="sf-hm-item" disabled={loading||busy} onClick={()=>"title" in item ? props.onOpen(item):setSelected(item.id)}>
            <span>{"title" in item?item.title:item.text}</span>
            <small>{"done" in item && (item.done?"已履约 · ":item.dueAt?"到期 "+localTime(item.dueAt)+" · ":"")}{localTime(item.updatedAt)}</small>
          </button>
          {"title" in item && <SfConfirmAction label="删除" busy={busy} disabled={loading} confirmLabel="永久删除对话" onConfirm={()=>remove(item.id,true)}/>}
        </div>)}
      </div>
      {(page>0||items.length>pageSize) && <div className="sf-hm-row"><button className="sf-btn" disabled={!page} onClick={()=>setPage(page-1)}>上一页</button>第 {page+1} 页
        <button className="sf-btn" disabled={items.length<=pageSize} onClick={()=>setPage(page+1)}>下一页</button></div>}
    </>}
  </SfGlassModal>;
}
