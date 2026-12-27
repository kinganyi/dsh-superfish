import { useState, type ReactNode } from "react";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import type { W3PartnerClient, W3PartnerMemoryBuckets, W3PartnerMemoryItem } from "./w3-partner-client.ts";
import type { W3MemoryProvenance } from "./w3-partner-client.ts";
import { InjectionReceiptDialog } from "./injection-receipt-dialog.tsx";
import type { BucketForget } from "./memory-buckets.tsx";

function W3Item({ item, children }: { item: W3PartnerMemoryItem; children?: ReactNode }) {
  return (
    <article className="n1e-item">
      <div className="n1e-item-head">
        <strong>{item.title}</strong>
        <span className="n1e-kind">{item.kindLabel}</span>
        {item.pinned && <span className="n1e-pin">已置顶</span>}
        <span className="n1e-kind">{item.aiVisible ? "AI 可见：开" : "AI 可见：关"}</span>
      </div>
      <p>{item.excerpt}</p>
      <time dateTime={item.updatedAt}>{item.updatedAt}</time>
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

  return <SfDialog open title={`在「${projectName}」新增个人项目记忆`} width={860} onClose={onClose}
    footer={<div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
      <button type="button" onClick={onClose} disabled={busy}>取消</button>
      <button type="button" className="n1e-primary" onClick={() => void submit()} disabled={busy}>
        {busy ? "正在保存…" : "保存个人记忆"}
      </button>
    </div>}>
    <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>这条记忆只归在「{projectName}」的个人项目记忆桶里：只有这位伙伴在本项目的上下文才看得到，不会计入项目共享记忆。</p>
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-title">记忆标题</label>
      <input id="w3-pm-title" aria-label="记忆标题" value={title} onChange={e => setTitle(e.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-body">记忆正文</label>
      <textarea id="w3-pm-body" aria-label="记忆正文" value={body} onChange={e => setBody(e.target.value)} rows={5}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      <label style={{ fontSize: 15 }} htmlFor="w3-pm-tags">标签（可选，逗号分隔）</label>
      <input id="w3-pm-tags" aria-label="标签（可选，逗号分隔）" value={tags} onChange={e => setTags(e.target.value)}
        style={{ fontSize: 15, border: "1px solid var(--sf-border,#cbd5e1)", borderRadius: 6, padding: "8px 10px" }} />
      {error && <p role="alert" style={{ fontSize: 15, color: "var(--n1b-danger,#b91c1c)" }}>{error}</p>}
    </div>
  </SfDialog>;
}

function ProvenancePanel({ provenance }: { provenance: W3MemoryProvenance }) {
  return <div className="n1e-draft" style={{ fontSize: 15 }}>
    <p className="n1e-draft-line" style={{ fontSize: 15 }}>两跳出处：{provenance.root.title}（{provenance.root.kind}）</p>
    {provenance.hop1.length === 0 && provenance.hop2.length === 0 && <p className="n1e-note">没有更远的出处记录。</p>}
    {[...provenance.hop1, ...provenance.hop2].map((edge, index) =>
      <p key={`${edge.node.kind}:${edge.node.id}:${index}`} className="n1e-draft-line" style={{ fontSize: 15 }}>
        {index < provenance.hop1.length ? "一跳" : "二跳"} · {edge.rel} · {edge.node.title}（{edge.node.kind}）：{edge.node.excerpt}
      </p>)}
  </div>;
}

export function W3MemoryBucketsView({ botId, data, client, reload, externalBusy = false, forget }: {
  botId: string;
  data: W3PartnerMemoryBuckets;
  client: W3PartnerClient;
  reload: () => void | Promise<void>;
  externalBusy?: boolean;
  forget?: BucketForget;
}) {
  const [addTarget, setAddTarget] = useState<{ projectId: string; projectName: string } | null>(null);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const [provenance, setProvenance] = useState<W3MemoryProvenance | null>(null);
  const [provenanceError, setProvenanceError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
      setNotice(result.note ?? "已从该项目个人记忆桶移除归属。");
      await reload();
    } catch (cause) {
      setNotice(cause instanceof Error && cause.message ? cause.message : "移除失败，请重试");
    } finally {
      setBusyId(null);
    }
  }

  async function showProvenance(item: W3PartnerMemoryItem) {
    setProvenanceError(null);
    try {
      setProvenance(await client.getMemoryProvenance(item.entryId));
    } catch (cause) {
      setProvenance(null);
      setProvenanceError(cause instanceof Error && cause.message ? cause.message : "来源读取失败");
    }
  }

  return <section className="n1e-section" aria-label="三类记忆" style={{ fontSize: 15 }}>
    <div className="n1e-w3-head" style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <h3 className="n1e-title" style={{ margin: 0 }}>三类记忆</h3>
      <button type="button" onClick={() => setReceiptOpen(true)}>注入回执 / 家底来源</button>
    </div>
    <p className="n1e-note" style={{ fontSize: 15, margin: 0 }}>{data.countNote}</p>
    {notice && <p role="status" className="n1e-notice" style={{ fontSize: 15 }}>{notice}</p>}
    <div className="n1e-block">
      <h4 className="n1e-subtitle">自身长期记忆 <span className="n1e-count">{data.longTermCount} 条</span></h4>
      {data.longTerm.length > 0
        ? <div className="n1e-items">{data.longTerm.map(item => <W3Item key={item.entryId} item={item}>
            <button type="button" aria-label={`切换 AI 可见 - ${item.title}`} aria-pressed={item.aiVisible}
              disabled={busyId === item.entryId || externalBusy} onClick={() => void toggleVisible(item)}>
              {item.aiVisible ? "AI 可见：开" : "AI 可见：关"}
            </button>
            <button type="button" aria-label={`查看来源 - ${item.title}`} onClick={() => void showProvenance(item)}>查看来源</button>
            {forget && forget.confirmId !== item.entryId && <button type="button" aria-label={`遗忘 - ${item.title}`}
              disabled={forget.forgetting || forget.externalBusy} onClick={() => forget.ask(item.entryId)}>遗忘</button>}
          </W3Item>)}</div>
        : <p className="n1e-empty">还没有自身长期记忆。</p>}
      {provenance && <ProvenancePanel provenance={provenance} />}
      {provenanceError && <p role="alert" className="n1e-error" style={{ fontSize: 15 }}>{provenanceError}</p>}
    </div>
    {data.projects.length === 0
      ? <p className="n1e-empty">暂未参与项目</p>
      : data.projects.map(project => <div className="n1e-group" key={project.projectId}>
          <h4 className="n1e-group-title">{project.projectName} <span className="n1e-count">共享 {project.sharedCount} · 个人 {project.personalCount}</span></h4>
          <div className="n1e-block">
            <h5 style={{ fontSize: 16, margin: 0 }}>项目共享记忆 <span className="n1e-count">{project.sharedCount} 条</span></h5>
            {project.shared.length > 0
              ? <div className="n1e-items">{project.shared.map(item => <W3Item key={item.entryId} item={item} />)}</div>
              : <p className="n1e-empty">这个项目暂无共享记忆。</p>}
          </div>
          <div className="n1e-block">
            <h5 style={{ fontSize: 16, margin: 0 }}>TA 在该项目中的个人项目记忆 <span className="n1e-count">{project.personalCount} 条</span></h5>
            {project.personal.length > 0
              ? <div className="n1e-items">{project.personal.map(item => <W3Item key={item.entryId} item={item}>
                  <button type="button" aria-label={`切换 AI 可见 - ${item.title}`} aria-pressed={item.aiVisible}
                    disabled={busyId === item.entryId || externalBusy} onClick={() => void toggleVisible(item)}>
                    {item.aiVisible ? "AI 可见：开" : "AI 可见：关"}
                  </button>
                  <button type="button" aria-label={`查看来源 - ${item.title}`} onClick={() => void showProvenance(item)}>查看来源</button>
                  <button type="button" aria-label={`移出个人记忆桶 - ${item.title}`}
                    disabled={busyId === item.entryId || externalBusy} onClick={() => void remove(item, project.projectId)}>移出个人记忆桶</button>
                </W3Item>)}</div>
              : <p className="n1e-empty">这个项目还没有 TA 的个人项目记忆。</p>}
            <div className="n1e-actions">
              <button type="button" aria-label={`新增个人项目记忆 - ${project.projectName}`}
                disabled={externalBusy} onClick={() => setAddTarget({ projectId: project.projectId, projectName: project.projectName })}>
                新增个人项目记忆
              </button>
            </div>
          </div>
        </div>)}
    <p className="n1e-note" style={{ fontSize: 15 }}>共 {data.totalCount} 条（按条目去重）：自身长期 {data.longTermCount} + 项目共享 {data.projects.reduce((n, p) => n + p.sharedCount, 0)} + 项目个人 {data.projects.reduce((n, p) => n + p.personalCount, 0)}</p>
    {forget && forget.confirmId !== null && <div role="group" aria-label="确认遗忘" className="n1e-confirm" style={{ fontSize: 15 }}>
      <p style={{ fontSize: 15, margin: 0 }}>遗忘后，这位伙伴将不再使用这条记忆。</p>
      {forget.error && <p role="alert" style={{ fontSize: 15 }}>{forget.error}</p>}
      <div className="n1e-actions">
        <button type="button" disabled={forget.forgetting} onClick={forget.cancel}>取消</button>
        <button type="button" disabled={forget.forgetting || forget.externalBusy}
          onClick={() => forget.confirm(forget.confirmId!)}>{forget.forgetting ? "正在遗忘…" : "确认遗忘"}</button>
      </div>
    </div>}
    {addTarget && <PersonalMemoryDialog botId={botId} projectId={addTarget.projectId} projectName={addTarget.projectName}
      client={client} onClose={() => setAddTarget(null)} onSaved={async () => { setNotice("已保存个人项目记忆"); await reload(); }} />}
    <InjectionReceiptDialog open={receiptOpen} botId={botId} client={client} onClose={() => setReceiptOpen(false)} />
  </section>;
}
