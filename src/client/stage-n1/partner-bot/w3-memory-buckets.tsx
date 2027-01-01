import { LongTermEditor } from "./LongTermEditor.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";
import type { W3PartnerClient, W3PartnerMemoryBuckets, W3PartnerMemoryItem, LongTermText } from "./w3-partner-client.ts";
import type { W3MemoryProvenance } from "./w3-partner-client.ts";
import { InjectionReceiptDialog } from "./injection-receipt-dialog.tsx";
import type { BucketForget } from "./memory-buckets.tsx";

function LongTermReaderDialog({ botId, memoryId, client, onClose, onEdit }: {
  botId: string; memoryId: string; client: W3PartnerClient; onClose: () => void; onEdit: (memoryId: string) => void;
}) {
  const [full, setFull] = useState<LongTermText | null>(null);
  const [error, setError] = useState("");
  const [tick, retry] = useState(0);
  useEffect(() => {
    let live = true;
    setError(""); setFull(null);
    if (!client.readLongTerm) { setError("当前服务版本不支持查看全文。"); return; }
    void client.readLongTerm(botId, memoryId).then((value) => { if (live) setFull(value); })
      .catch((cause: unknown) => { if (live) setError(cause instanceof Error && cause.message ? cause.message : "未能读取这条记忆的全文，请稍后重试。"); });
    return () => { live = false; };
  }, [botId, client, memoryId, tick]);
  return <SfDialog layoutKind="reader" open width={680} title="长期记忆全文" onClose={onClose}
    footer={<><button type="button" className="sf-btn" onClick={onClose}>返回</button><button type="button" className="sf-btn sf-btn-primary" disabled={!full} onClick={() => onEdit(memoryId)}>修改这条记忆</button></>}>
    <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 15, lineHeight: "24px", minWidth: 0 }}>
      {error ? <p role="alert" style={{ margin: 0, fontSize: 15, color: "var(--sf-danger)" }}>{error} <button type="button" className="sf-btn sf-btn-sm" onClick={() => retry(n => n + 1)}>重新读取</button></p>
        : !full ? <div style={{ margin: 0, fontSize: 15 }}><SfLoading variant="block" label="正在读取全文…" /></div>
        : <>
          <h3 style={{ margin: 0, fontSize: 18, fontWeight: 600, overflowWrap: "anywhere" }}>{full.title}</h3>
          {full.updatedAt && <p style={{ margin: 0, fontSize: 15, color: "var(--sf-ink-2,#40515d)" }}>更新于 {Number.isFinite(Date.parse(full.updatedAt)) ? new Date(full.updatedAt).toLocaleString("zh-CN") : full.updatedAt}</p>}
          <div data-testid="long-term-full-body" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontSize: 15, lineHeight: "24px" }}>{full.body}</div>
        </>}
    </div>
  </SfDialog>;
}

function W3Item({ item, children }: { item: W3PartnerMemoryItem; children?: ReactNode }) {
  return (
    <article className="n1e-item" data-memory-entry={item.entryId} tabIndex={-1}>
      <div className="n1e-item-head">
        <strong>{item.title}</strong>
        <span className="n1e-kind">{item.kindLabel}</span>
        {item.pinned && <span className="n1e-pin">已置顶</span>}
        {!children && <span className="n1e-kind">{item.aiVisible ? "可使用" : "已停用"}</span>}
      </div>
      <p>{item.excerpt}</p>
      <time dateTime={item.updatedAt}>{Number.isFinite(Date.parse(item.updatedAt)) ? new Date(item.updatedAt).toLocaleDateString("zh-CN") : item.updatedAt}</time>
      {children}
    </article>
  );
}

function PersonalMemoryDialog({ botId, projectId, projectName, client, onClose, onSaved }: {
  botId: string; projectId: string; projectName: string; client: W3PartnerClient;
  onClose: () => void; onSaved: () => void | Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [tags, setTags] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (busy) return;
    if (!title.trim() || !body.trim()) { setError("请填写记忆标题和正文"); return; }
    setBusy(true);
    setError(null);
    try {
      await client.addPersonalMemory(botId, projectId, {
        title: title.trim(), body: body.trim(),
        tags: tags.split(/[，,]/).map((tag) => tag.trim()).filter((tag) => tag.length > 0),
      });
      await onSaved();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "保存失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  return <SfDialog layoutKind="editor" open className="n1b-modal" title={`在「${projectName}」新增个人项目记忆`} width={650} onClose={onClose}
    footer={<><button type="button" className="sf-btn" onClick={onClose} disabled={busy}>取消</button>
      <button type="button" className="sf-btn sf-btn-primary" onClick={() => void submit()} disabled={busy}>
        {busy ? <SfLoading variant="compact" label="正在保存…" /> : "保存个人记忆"}
      </button></>}>
    <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>只有这位伙伴在「{projectName}」中会用到这条记忆。它不会共享给项目的其他成员。</p>
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-title">记忆标题</label>
      <input id="w3-pm-title" aria-label="记忆标题" value={title} onChange={e => setTitle(e.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border-strong, var(--sf-border, #76868f))", borderRadius: 8, padding: "8px 12px", outline: "none" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-body">记忆正文</label>
      <textarea id="w3-pm-body" aria-label="记忆正文" value={body} onChange={e => setBody(e.target.value)} rows={5}
        style={{ fontSize: 15, border: "1px solid var(--sf-border-strong, var(--sf-border, #76868f))", borderRadius: 8, padding: "8px 12px", outline: "none", lineHeight: "24px" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-tags">标签（可选，逗号分隔）</label>
      <input id="w3-pm-tags" aria-label="标签（可选，逗号分隔）" value={tags} onChange={e => setTags(e.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border-strong, var(--sf-border, #76868f))", borderRadius: 8, padding: "8px 12px", outline: "none" }} />
      {error && <p role="alert" style={{ fontSize: 15, color: "var(--sf-danger,#b91c1c)" }}>{error}</p>}
    </div>
  </SfDialog>;
}

function ProvenancePanel({ provenance }: { provenance: W3MemoryProvenance }) {
  return <div className="n1e-draft" style={{ fontSize: 15 }}>
    <p className="n1e-draft-line" style={{ fontSize: 15 }}>来源 · {provenance.root.title}</p>
    {provenance.hop1.length === 0 && provenance.hop2.length === 0 && <p className="n1e-note">没有更远的出处记录。</p>}
    {[...provenance.hop1, ...provenance.hop2].map((edge, index) =>
      <p key={`${edge.node.kind}:${edge.node.id}:${index}`} className="n1e-draft-line" style={{ fontSize: 15 }}>
        {index < provenance.hop1.length ? "直接来源" : "相关来源"} · {edge.node.title}　{edge.node.excerpt}
      </p>)}
  </div>;
}

export function W3MemoryBucketsView({ botId, data, client, reload, externalBusy = false, forget, onCloseBot }: {
  botId: string;
  data: W3PartnerMemoryBuckets;
  client: W3PartnerClient;
  reload: () => void | Promise<void>;
  externalBusy?: boolean;
  forget?: BucketForget;
  /** 关掉伙伴详情弹窗（供空态一键直达项目会话前先退出当前弹窗，避免盖住项目页）。 */
  onCloseBot?: () => void;
}) {
  const navigate = useSuperfishNavigator();
  const [addTarget, setAddTarget] = useState<{ projectId: string; projectName: string } | null>(null);
  const [scope,setScope]=useState<"long"|"personal"|"shared">("long");
  const [editor,open]=useState<{memoryId?:string}>();
  const [readerId, setReaderId] = useState<string>();
  const [justSavedId, setJustSavedId] = useState<string>();
  const [move,confirmMove]=useState<string>();
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [provenance, setProvenance] = useState<W3MemoryProvenance | null>(null);
  const [provenanceError, setProvenanceError] = useState<string | null>(null);
  const [sourceId, setSourceId] = useState<string>();
  const request = useRef(0);
  const [projectFilter, setProjectFilter] = useState("");
  const [filter, setFilter] = useState("");
  const needle = filter.trim().toLowerCase();
  const matches = (item: W3PartnerMemoryItem) =>
    !needle || [item.title, item.excerpt, item.kindLabel].some(text => text?.toLowerCase().includes(needle));
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const goBindProject = () => {
    onCloseBot?.();
    navigate.navigate({ type: "project", key: "", view: "sessions", botId });
  };
  /** 保存后像话地把列表滚到并聚焦到新版本条目（新 entryId），1.6 秒柔和底色提示。 */
  function revealSaved(entryId: string) {
    setJustSavedId(entryId);
    const focus = () => {
      const node = Array.from(document.querySelectorAll<HTMLElement>("[data-memory-entry]"))
        .find(el => el.getAttribute("data-memory-entry") === entryId);
      node?.scrollIntoView?.({ block: "nearest" });
      node?.focus?.({ preventScroll: true });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(() => requestAnimationFrame(focus));
    else window.setTimeout(focus, 0);
    window.setTimeout(() => setJustSavedId(current => current === entryId ? undefined : current), 1800);
  }

  async function toggleVisible(item: W3PartnerMemoryItem) {
    if (busyId || externalBusy) return;
    setBusyId(item.entryId);
    setNotice(null);
    try {
      await client.setMemoryAiVisible(botId, item.entryId, !item.aiVisible);
      await reload();
    } catch (cause) {
      setNotice(cause instanceof Error && cause.message ? cause.message : "AI 可见性切换失败，请重试");
    } finally {
      setBusyId(null);
    }
  }

  async function remove(item: W3PartnerMemoryItem, projectId: string) {
    if (busyId || externalBusy) return;
    setBusyId(item.entryId);
    setNotice(null);
    try {
      const result = await client.removePersonalMemory(botId, projectId, item.entryId);
      setNotice(result.removed ? "已移入长期记忆，可跨项目使用。" : "未移动。");confirmMove(undefined);
      await reload();
    } catch (cause) {
      setNotice(cause instanceof Error && cause.message ? cause.message : "移除失败，请重试");
    } finally {
      setBusyId(null);
    }
  }

  async function showProvenance(item: W3PartnerMemoryItem) {
    const sequence = ++request.current;
    setProvenanceError(null);
    setProvenance(null);
    if (sourceId === item.entryId) { setSourceId(undefined); return; }
    setSourceId(item.entryId);
    try {
      const result = await client.getMemoryProvenance(item.entryId);
      if (sequence === request.current) setProvenance(result);
    } catch (cause) {
      if (sequence !== request.current) return;
      setProvenance(null);
      setProvenanceError(cause instanceof Error && cause.message ? cause.message : "来源读取失败");
    }
  }

  function source(item: W3PartnerMemoryItem) {
    const open = sourceId === item.entryId;
    return <>
      <button type="button" className="sf-btn sf-btn-sm" aria-label={`查看来源 - ${item.title}`} aria-expanded={open}
        onClick={() => void showProvenance(item)}>{open ? "收起来源" : "查看来源"}</button>
      {open && (provenance ? <ProvenancePanel provenance={provenance} /> :
        provenanceError ? <p role="alert" className="n1e-error">{provenanceError}</p> : <p><SfLoading variant="inline" label="正在追溯来源…" /></p>)}
    </>;
  }

  const projects = data.projects.filter(project => !projectFilter || project.projectId === projectFilter);
  const own = data.longTerm.filter(matches);
  const scopes = [
    ["long","长期记忆",data.longTermCount,"跟随这位伙伴，换项目也能用。可以直接修改，或暂停使用某一条。"],
    ["personal","项目经历",data.projects.reduce((s,p)=>s+p.personalCount,0),"只属于这位伙伴在指定项目中的经历。选择项目后可添加。"],
    ["shared","团队共享",data.projects.reduce((s,p)=>s+p.sharedCount,0),"同一项目的伙伴共同使用。这里可以查阅，不能替全组改写。"]
  ] as const;
  return <section className="mem-room" aria-label="伙伴记忆">
    <div className="mem-scope">
      {scopes.map(([id,label,count])=><button key={id} type="button" className="sf-btn sf-btn-ghost" disabled={!!forget?.confirmId || !!busyId}
        onClick={()=>{setScope(id);setFilter("");setSourceId(undefined);confirmMove(undefined);setNotice(null);setJustSavedId(undefined)}} aria-pressed={scope===id}>{label} <span>{count}</span></button>)}
    </div>
    <p className="mem-caption">{scopes.find(row=>row[0]===scope)?.[3]}</p>
    <div className="mem-search">
      <input type="search" aria-label="查找当前伙伴的记忆" value={filter} disabled={!!forget?.confirmId} placeholder="搜索标题、摘要或类型" onChange={e=>setFilter(e.currentTarget.value)}/>
      {scope==="long" && client.saveLongTerm && <button type="button" onClick={()=>open({})} className="sf-btn sf-btn-primary">＋ 添加长期记忆</button>}
      {scope!=="long" && data.projects.length>0 && <select aria-label="按项目筛选记忆" value={projectFilter} onChange={e=>setProjectFilter(e.target.value)}>
        <option value="">全部项目</option>
        {data.projects.map(p=><option value={p.projectId} key={p.projectId}>{p.projectName}</option>)}
      </select>}
    </div>
    {editor&&<LongTermEditor botId={botId} memoryId={editor.memoryId} client={client} close={()=>open(undefined)}
      saved={async({item,keepOpen})=>{
        setFilter("");
        if(keepOpen){
          open({memoryId:item.entryId});
          setScope("long");
          setNotice("已保存为新版本，可继续修订（旧版关系已保留）");
          await reload();
          return;
        }
        open(undefined);
        setNotice("长期记忆已保存");
        await reload();
        revealSaved(item.entryId);
      }}/>}
    {readerId && <LongTermReaderDialog botId={botId} memoryId={readerId} client={client} onClose={()=>setReaderId(undefined)}
      onEdit={(memoryId)=>{setReaderId(undefined);open({memoryId});}}/>}
    {notice && <p role="status" className="n1e-notice" style={{ fontSize: 15 }}>{notice}</p>}
    {scope==="long" && <div className="n1e-block">
      {data.longTermCount>data.longTerm.length&&<p>显示最近 {data.longTerm.length} 条，可在「记忆 → 查阅」检索更多。</p>}
      {own.length > 0
        ? <div className="n1e-items">{own.map(item => <W3Item key={item.entryId} item={item}>
            {client.readLongTerm && client.saveLongTerm && <button type="button" className="sf-btn sf-btn-sm" aria-label={"查看全文 - "+item.title} onClick={()=>setReaderId(item.entryId)}>查看全文</button>}
            {client.readLongTerm && client.saveLongTerm && <button type="button" className="mem-edit sf-btn sf-btn-sm" aria-label={"修改长期记忆 · "+item.title} disabled={!!busyId || externalBusy} onClick={()=>open({memoryId:item.entryId})}>修改</button>}
            <button type="button" className="sf-btn sf-btn-sm" aria-label={`允许伙伴使用 - ${item.title}`} aria-pressed={item.aiVisible}
              disabled={busyId === item.entryId || externalBusy} onClick={() => void toggleVisible(item)}>
              {item.aiVisible ? "暂停使用" : "恢复使用"}
            </button>
            {source(item)}
            {forget && forget.confirmId !== item.entryId && <button type="button" className="sf-btn sf-btn-sm" aria-label={`遗忘 - ${item.title}`}
              ref={node => forget.setForgetButton(item.entryId, node)}
              disabled={forget.forgetting || forget.externalBusy} onClick={() => forget.ask(item.entryId)}>遗忘</button>}
            {forget?.confirmId === item.entryId && <div role="group" aria-label="确认遗忘" className="n1e-confirm" data-sf-local-escape=""
              onKeyDown={event => {
                if (event.key === "Escape") { event.stopPropagation(); forget.cancel(); }
              }}>
              <p>遗忘后，这位伙伴将不再使用这条记忆。</p>
              {forget.error && <p role="alert">{forget.error}</p>}
              <div className="n1e-actions">
                <button type="button" className="sf-btn" ref={forget.setCancelButton} disabled={forget.forgetting} onClick={forget.cancel}>取消</button>
                <button type="button" className="sf-btn sf-btn-danger" disabled={forget.forgetting || forget.externalBusy}
                  onClick={() => forget.confirm(item.entryId)}>{forget.forgetting ? <SfLoading variant="compact" label="正在遗忘…" /> : "确认遗忘"}</button>
              </div>
            </div>}
            {justSavedId === item.entryId && <span className="n1e-kind" role="status" style={{ fontSize: 15 }}>刚保存的新版本</span>}
          </W3Item>)}</div>
        : <><p className="n1e-empty">{needle ? "没有匹配的长期记忆。" : "还没有自身长期记忆。"}</p>
            {needle ? <button type="button" className="sf-btn sf-btn-sm" onClick={()=>setFilter("")}>清空搜索</button>
              : client.saveLongTerm && <button type="button" className="sf-btn sf-btn-sm" onClick={()=>open({})}>＋ 添加长期记忆</button>}</>}
    </div>}
    {scope==="long" ? null : data.projects.length === 0
      ? <div className="n1e-empty" style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <p className="n1e-empty" style={{ margin: 0 }}>暂未参与项目</p>
          <button type="button" className="sf-btn sf-btn-sm" onClick={goBindProject}>前往项目绑定会话</button>
        </div>
      : projects.map(project => <div className="n1e-group" key={project.projectId}>
          <h4 className="n1e-group-title">{project.projectName}</h4>
          {scope==="shared"?<div className="n1e-block">
            {project.shared.some(matches)
              ? <div className="n1e-items">{project.shared.filter(matches).map(item => <W3Item key={item.entryId} item={item} />)}</div>
              : <>{!needle && <p className="n1e-empty">这个项目暂无共享记忆。</p>}
                  {needle && <><p className="n1e-empty">没有匹配的共享记忆。</p><button type="button" className="sf-btn sf-btn-sm" onClick={()=>setFilter("")}>清空搜索</button></>}</>}
          </div>:<div className="n1e-block">
            {project.personal.some(matches)
              ? <div className="n1e-items">{project.personal.filter(matches).map(item => <W3Item key={item.entryId} item={item}>
                  <button type="button" className="sf-btn sf-btn-sm" aria-label={`允许伙伴使用 - ${item.title}`} aria-pressed={item.aiVisible}
                    disabled={busyId === item.entryId || externalBusy} onClick={() => void toggleVisible(item)}>
                    {item.aiVisible ? "暂停使用" : "恢复使用"}
                  </button>
                  {source(item)}
                  {move===item.entryId?<div className="n1e-confirm">
                    <p>转为长期记忆后，其他项目也能使用这条经历。</p>
                    <button type="button" className="sf-btn sf-btn-sm" disabled={!!busyId} onClick={()=>confirmMove(undefined)}>取消</button>
                    <button type="button" className="sf-btn sf-btn-sm" disabled={!!busyId} onClick={()=>void remove(item,project.projectId)}>确认转为长期记忆</button>
                  </div>:<button type="button" className="sf-btn sf-btn-sm" disabled={!!busyId||externalBusy} onClick={()=>confirmMove(item.entryId)}>转为长期记忆</button>}
                </W3Item>)}</div>
              : <>{!needle && <p className="n1e-empty">这个项目还没有 TA 的个人项目记忆。</p>}
                  {needle && <><p className="n1e-empty">没有匹配的个人记忆。</p><button type="button" className="sf-btn sf-btn-sm" onClick={()=>setFilter("")}>清空搜索</button></>}</>}
            <div className="n1e-actions">
              <button type="button" className="sf-btn sf-btn-sm" aria-label={`新增个人项目记忆 - ${project.projectName}`}
                disabled={externalBusy} onClick={() => setAddTarget({ projectId: project.projectId, projectName: project.projectName })}>
                添加项目经历
              </button>
            </div>
          </div>}
        </div>)}
    <details className="mem-audit"><summary>查看伙伴在对话中用过的记忆</summary>
      <p>想核对某条记忆有没有传给会话，可以在这里查看记录。</p>
      <button type="button" className="sf-btn sf-btn-sm" onClick={()=>setReceiptOpen(true)}>查看使用记录</button>
    </details>
    {addTarget && <PersonalMemoryDialog botId={botId} projectId={addTarget.projectId} projectName={addTarget.projectName}
      client={client} onClose={() => setAddTarget(null)} onSaved={async () => { setNotice("已保存个人项目记忆"); await reload(); }} />}
    <InjectionReceiptDialog open={receiptOpen} botId={botId} client={client} onClose={() => setReceiptOpen(false)} />
  </section>;
}
