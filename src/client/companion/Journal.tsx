import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CompanionMessage, CompanionRecord, CompanionRecordInput, CompanionThread } from "../../domain/companion.ts";
import { Glyph } from "../components/Icons.tsx";
import { SfConfirmAction, SfGlassModal } from "../components/Primitives.tsx";
import { SfSelect } from "../components/SfSelect.tsx";
import { CompanionProvenancePanel } from "./CompanionProvenancePanel.tsx";
import {
  labels, localTime, personal, validUntilDate,
  type CompanionForgetReport, type Kind, type Shelf,
} from "./client.ts";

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
  origin: "仅在发送前手动附加时提供给模型。",
  memory: "开启上下文共享后可在对话中引用。",
  reflection: "记录思考与复盘笔记。",
  commitment: "仅在应用内提醒。",
  threads: "删除对话不影响已单独保存的记录。",
};
const shelves: Shelf[] = ["threads", "memory", "commitment", "reflection", "origin"];
const pageSize = 16;

/** Owner-facing forget notice: only ids/counters, never record text; never claims a full wipe. */
function forgetNotice(report: CompanionForgetReport): string {
  const retired = Array.isArray(report.retiredCoreMemoryIds) ? report.retiredCoreMemoryIds.length : 0;
  const summaries = Array.isArray(report.invalidatedThreads) ? report.invalidatedThreads.length : 0;
  const rejected = Array.isArray(report.rejectedCoreMemoryProposalIds) ? report.rejectedCoreMemoryProposalIds.length : 0;
  const warnings = Array.isArray(report.warnings) ? report.warnings.length : 0;
  const parts: string[] = ["已遗忘这条记录"];
  if (retired > 0 || summaries > 0) {
    const exited = [
      retired > 0 ? `${retired}条核心记忆` : "",
      summaries > 0 ? `${summaries}段旧摘要` : "",
    ].filter(Boolean).join("、");
    parts.push(`生效中的${exited}已退出回答，不会自动恢复`);
  }
  if (rejected > 0) parts.push(`${rejected}条待审核心记忆提案已驳回`);
  if (warnings > 0) parts.push("部分关联记忆或摘要未能核实，未必已退出回答");
  if (report.partial) parts.push("部分关联记忆或摘要未能处理，未必已退出回答");
  return parts.join("；");
}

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
  const [validity,setValidity] = useState("");
  const [selected,setSelected] = useState(props.selected);
  const [history,setHistory] = useState<readonly CompanionRecord[]>([]);
  const [source,setSource] = useState<CompanionMessage | null>(null);
  const [error,setError] = useState("");
  const [notice,setNotice] = useState("");
  const removeLock = useRef(false);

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

  // The date input shows the stored UTC calendar day. Changing the kind or opening another
  // draft resets the local text; untouched existing instants stay byte-for-byte unchanged.
  useEffect(() => { setValidity(""); }, [draft?.id, draft?.kind, draft?.validUntil, !!draft]);

  const close = () => {
    if (busy) return;
    if (draft && !props.draft) setDraft(undefined);
    else if (selected && !props.selected) setSelected(undefined);
    else props.onClose();
    setError(""); setNotice("");
  };
  const save = async (input: CompanionRecordInput) => {
    setBusy(true); setError("");
    const payload = {...input, text: input.text.trim()} as CompanionRecordInput & {validUntil?: string | null};
    if (payload.kind !== "memory") delete payload.validUntil;
    const res = await personal.save(payload);
    setBusy(false);
    if (!res.ok) return setError(res.message);
    const msg = labels[input.kind] + "已保存";
    props.onChange(msg, undefined, res.data);
    if (props.draft) { props.onClose(); return; }
    setDraft(undefined);setNotice(msg);refresh(tick+1);
  };
  const remove = async (id: string, thread = false) => {
    // A double click before React re-renders must not fire two forget requests.
    if (removeLock.current) return;
    removeLock.current = true;
    setBusy(true); setError(""); setNotice("");
    try {
      if (thread) {
        const res = await personal.deleteThread(id);
        if (!res.ok) return setError(res.message || "操作未完成，请稍后重试。");
        if (res.data !== true) return setError("对话未能删除，请刷新后重试。");
        props.onChange("已删除对话", id, undefined, undefined);
        if (props.selected) return props.onClose();
        setSelected(undefined); refresh(tick + 1);
        return;
      }
      const res = await personal.forget(id);
      if (!res.ok) return setError(res.message || "操作未完成，请稍后重试。");
      const data = res.data;
      let msg: string;
      if (data === true) {
        // Legacy/disabled host: keep the historical boolean contract and notice.
        msg = "已删除记录及修订";
      } else if (typeof data === "object" && data !== null && !Array.isArray(data) && data.deleted === true) {
        msg = forgetNotice(data);
      } else {
        // A false boolean, deleted:false report or malformed data is never shown as success.
        return setError("记录未能删除，未报告成功。请刷新后重试。");
      }
      props.onChange(msg, undefined, undefined, id);
      if (props.selected) return props.onClose();
      setSelected(undefined);
      setNotice(msg);
      refresh(tick + 1);
    } finally {
      removeLock.current = false;
      setBusy(false);
    }
  };
  const entry = history[0];
  const file = async (f: File) => {
    if (!draft) return;
    setError("");
    if (f.size > 128000) return setError("请选择 32,000 字以内的文本文件。");
    setBusy(true);
    try {
      const text = await f.text();
      if (!text.trim() || text.includes("\0") || text.includes("\uFFFD") || text.length>32000) setError("文件需为非空文本，最多 32,000 字。");
      else setDraft({...draft,text});
    } catch { setError("文件读取失败。"); }
    finally {setBusy(false);}
  };
  return <SfGlassModal open width={680} title={draft ? (draft.id ? "修订" : "保存") + labels[draft.kind] : selected ? "记录详情" : "记录"}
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
        onChange={kind=>{setValidity("");setDraft({...draft,kind,done:false,dueAt:null,validUntil:undefined});}}/>}
      {draft.kind==="origin" && <label className="sf-hm-file">选择 Markdown 或文本文件
        <input type="file" accept=".md,.txt,text/plain,text/markdown" disabled={busy} onChange={e=>{const f=e.target.files?.[0];if(f) void file(f);}}/>
      </label>}
      <textarea className="sf-textarea" aria-label="记录内容" placeholder="写下想留下的内容…" rows={6}
        value={draft.text} disabled={busy} maxLength={draft.kind==="origin"?32000:4000}
        onChange={e=>setDraft({...draft,text:e.target.value})}/>
      {draft.kind==="commitment" && <label className="sf-hm-row">提醒时间（选填）
        <input className="sf-input" type="datetime-local" value={localTime(draft.dueAt,true)}
          onChange={e=>setDraft({...draft,dueAt:e.target.value ? new Date(e.target.value).toISOString() : null})}/></label>}
      {draft.kind==="memory" && <>
        <div className="sf-hm-row">
          <label htmlFor="sf-journal-validity">保留至（选填，按 UTC 当日结束）</label>
          <input id="sf-journal-validity" className="sf-input" type="date" disabled={busy}
            value={validity || validUntilDate(draft.validUntil ?? null)}
            onChange={e=>{const value=e.target.value;setValidity(value);setDraft({...draft,validUntil:value || null});}}/>
          {(validity || validUntilDate(draft.validUntil ?? null)) && <button type="button" className="sf-btn sf-btn-sm"
            disabled={busy} onClick={()=>{setValidity("");setDraft({...draft,validUntil:null});}}>清除</button>}
        </div>
        <small className="sf-hm-muted">留空表示长期有效；过期后不再进入回答，仍可在这里查看、续期或遗忘。</small>
      </>}
      {draft.messageId && source && source.id === draft.messageId && <details className="sf-hm-evidence">
        <summary>{draft.id ? "原消息 · 修订依据" : "来源消息"} · {source.role==="user"?"我":"SuperFish"}</summary>
        <p className="sf-hm-prose">{source.text}</p>
      </details>}
    </> : selected ? (loading ? "加载中…" : entry && <>
      <div className="sf-hm-row"><strong>{labels[entry.kind]} · 第 {entry.version} 版</strong>
        <span className="sf-hm-muted">{localTime(entry.updatedAt)}</span>
        {entry.kind==="commitment" && <span>{entry.done?"已完成":localTime(entry.dueAt)||"未定时间"}</span>}</div>
      {entry.kind==="memory" && entry.validUntil && <small className="sf-hm-muted">
        {entry.expired ? "已过期" : "保留至"} · {localTime(entry.validUntil)}</small>}
      <p className="sf-hm-prose">{entry.text}</p>
      <div className="sf-hm-row">
        {entry.kind==="origin" && <button className="sf-btn sf-btn-primary" onClick={()=>props.onAttach(entry)}>附到当前对话</button>}
        {entry.kind==="commitment" && <button className="sf-btn sf-btn-primary" disabled={busy} onClick={()=>void save({...entry,done:!entry.done})}>{entry.done?"标为未完成":"标为完成"}</button>}
        <button className="sf-btn" onClick={()=>setDraft(entry)}>修订</button>
        <SfConfirmAction label="删除" confirmLabel="永久删除全部版本" busy={busy} onConfirm={()=>remove(entry.id)}/>
      </div>
      <CompanionProvenancePanel key={entry.id} recordId={entry.id} />
      <p className="sf-hm-muted">遗忘后，相关核心记忆与旧摘要会退出回答，但不会物理清除历史留档。原对话和备份不受影响。</p>
      {source && <details><summary>查看来源消息 · {source.role==="user"?"我":"SuperFish"}</summary><p className="sf-hm-prose">{source.text}</p></details>}
      {history.slice(1).map(v=><details key={v.version}><summary>第 {v.version} 版 · {localTime(v.updatedAt)} {v.done?"已完成":localTime(v.dueAt)}{v.kind==="memory"&&v.validUntil?" · 保留至 "+localTime(v.validUntil):""}</summary><p className="sf-hm-prose">{v.text}</p>
        <button className="sf-btn sf-btn-sm" disabled={busy} onClick={()=>setDraft({...v,version:entry.version})}>用这版修订</button></details>)}
    </>) : <>
      <div className="sf-hm-row">{shelves.map(k=><button key={k} className={"sf-btn sf-btn-sm "+(shelf===k?"sf-btn-ink":"sf-btn-ghost")}
        aria-pressed={shelf===k} onClick={()=>{setShelf(k);setQ("");setPage(0);setNotice("");}}>{k==="threads"?"全部对话":labels[k]}</button>)}</div>
      <p className="sf-hm-muted">{hints[shelf]}</p>
      <div className="sf-hm-row">
        <input type="search" className="sf-input" aria-label="搜索记录" style={{flex:"1 1 130px"}} value={q} maxLength={160} placeholder="搜索内容…" onChange={e=>{setQ(e.target.value);setPage(0);}}/>
        {shelf==="commitment" && <label><input type="checkbox" checked={openOnly} onChange={e=>{setOpenOnly(e.target.checked);setPage(0);}}/>只看未完成</label>}
        {shelf!=="threads" && <button className="sf-btn sf-btn-primary" onClick={()=>setDraft({kind:shelf,text:""})}><Glyph name="plus"/>{shelf==="origin"?"导入资料":"新建"}</button>}
      </div>
      <div className="sf-hm-items" aria-busy={loading}>
        {!loading && !items.length && <p className="sf-hm-empty">{q?"没有找到相符的内容。":"这里还没有记录。"}</p>}
        {items.slice(0,pageSize).map(item=><div className="sf-hm-row" key={item.id}>
          <button className="sf-hm-item" disabled={loading||busy} onClick={()=>"title" in item ? props.onOpen(item):setSelected(item.id)}>
            <span>{"title" in item?item.title:item.text}</span>
            <small>{"done" in item && item.kind==="memory" && item.expired ? "已过期 · " : ""}{"done" in item && (item.done?"已完成 · ":item.dueAt?"到期 "+localTime(item.dueAt)+" · ":"")}{localTime(item.updatedAt)}</small>
          </button>
          {"title" in item && <SfConfirmAction label="删除" busy={busy} disabled={loading} confirmLabel="永久删除对话" onConfirm={()=>remove(item.id,true)}/>}
        </div>)}
      </div>
      {(page>0||items.length>pageSize) && <div className="sf-hm-row"><button className="sf-btn" disabled={!page} onClick={()=>setPage(page-1)}>上一页</button>第 {page+1} 页
        <button className="sf-btn" disabled={items.length<=pageSize} onClick={()=>setPage(page+1)}>下一页</button></div>}
    </>}
  </SfGlassModal>;
}
