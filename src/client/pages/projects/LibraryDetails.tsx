import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { LibraryItem, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { Badge, CopyButton, ErrorBanner, SfConfirmAction, SfGlassModal } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { formatLocalTime } from "../../utils/format.ts";
import { categories, originLabels, sourceLabels, stateLabels } from "./libraryView.ts";
import { SharingChoice } from "./LibraryEditor.tsx";

interface DetailProps {
  item: LibraryItem;
  projectId?: string;
  members: LibrarySnapshot["members"];
  projects: LibrarySnapshot["projects"];
  busy: boolean;
  supported: boolean;
  edit: () => void;
  notice: (message: string) => void;
  onCredential?: (id: string) => void;
  openSession?: (id: string) => void;
  submit: (body: LibraryMutation) => void;
  back: () => void;
}

function ProtectedValue({ item, supported, notice }: Pick<DetailProps, "item" | "supported" | "notice">) {
  const [phase, setPhase] = useState<"hidden" | "loading" | "visible">("hidden");
  const [failure, setFailure] = useState("");
  const secret = useRef<HTMLElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const pending = useRef<AbortController | null>(null);
  const hide = useCallback(() => {
    pending.current?.abort();
    pending.current = null;
    if (secret.current) secret.current.textContent = "";
    setPhase("hidden");
  }, []);

  useEffect(() => {
    if (phase === "hidden") return;
    const timer = phase === "visible" ? window.setTimeout(hide, 15000) : undefined;
    const outside = (event: Event) => { if (!area.current?.contains(event.target as Node)) hide(); };
    document.addEventListener("visibilitychange", hide);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    window.addEventListener("blur", hide);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", hide);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", hide);
    };
  }, [phase, hide]);
  useEffect(() => () => pending.current?.abort(), []);

  const reveal = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setPhase("loading");
    setFailure("");
    const result = await fetchSuperfish<{ secret: string }>("/library/reveal", {
      ...jsonRequestInit({ id: item.id, version: item.version }), timeoutMs: 35000, signal: controller.signal,
    });
    if (controller.signal.aborted || !secret.current || document.hidden) return;
    pending.current = null;
    if (!result.ok) {
      setFailure(result.message);
      hide();
      return;
    }
    // Render as inert text only. No secret in React props, copy helpers, toasts, route or SWR.
    secret.current.textContent = result.data.secret;
    setPhase("visible");
  };

  const copy = async () => {
    if (phase !== "visible" || !secret.current?.textContent) return;
    try {
      await navigator.clipboard.writeText(secret.current.textContent);
      hide();
      notice("已复制明文。请留意设备的剪贴板历史。");
    } catch {
      setFailure("当前无法访问剪贴板，请选中明文手动复制。");
    }
  };

  return <div className="sfl-field" ref={area}>
    <div className="sfl-row"><Glyph name="security" />密码或密钥
      <small>查看 15 秒后或离开时隐藏</small>
    </div>
    <div className="sfl-value sfl-protected">
      {phase !== "visible" && <span aria-label="已隐藏">••••••••</span>}
      <code hidden={phase !== "visible"} ref={secret} />
      <div className="sfl-row">
        <button type="button" className="sf-btn sf-btn-sm" disabled={!supported}
          onClick={() => phase === "hidden" ? void reveal() : hide()}>
          {phase === "visible" ? "隐藏" : phase === "loading" ? "取消查看" : "查看明文"}
        </button>
        {phase === "visible" && <button className="sf-btn sf-btn-sm" type="button" onClick={() => void copy()}>复制明文</button>}
      </div>
    </div>
    {failure && <small className="sfl-warning" role="alert">{failure}</small>}
    {!supported && <small className="sfl-warning">此设备暂时无法解密凭据。</small>}
  </div>;
}

function Field({ title, text, notice }: { title: string; text: string; notice: DetailProps["notice"] }) {
  if (!text) return null;
  return <div className="sfl-field">{title}
    <div className="sfl-value">
      <code>{text}</code>
      <CopyButton text={text} label={"复制" + title} onFallback={() => notice("请选中文本手动复制。")} />
    </div>
  </div>;
}

function RecentReads({ id }: { id: string }) {
  const [rows, setRows] = useState<{ actor: string; at: string }[]>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void fetchSuperfish<NonNullable<typeof rows>>("/library/reads?id=" + encodeURIComponent(id),
      { signal: controller.signal }).then(res => {
      if (controller.signal.aborted) return;
      if (res.ok) setRows(res.data);
      else setError(res.message);
    });
    return () => controller.abort();
  }, [id]);
  return <section className="sfl-history">
    <strong>明文读取记录 · 最近 30 次</strong>
    {error ? <small role="alert">{error}</small> : !rows ? <small>正在读取…</small> :
      rows.length === 0 ? <small>暂无读取记录。</small> :
      rows.map((row, i) => <div className="sfl-row" key={i}>
        <small>{formatLocalTime(row.at)}</small>
        <span>{row.actor}</span>
      </div>)}
  </section>;
}

function Versions({ id }: { id: string }) {
  const [records, setRecords] = useState<LibraryItem[] | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void fetchSuperfish<LibraryItem[]>("/library/history?id=" + encodeURIComponent(id), {
      signal: controller.signal,
    }).then(result => {
      if (controller.signal.aborted) return;
      if (result.ok) setRecords(result.data);
      else setError({ code: result.code, message: result.message });
    });
    return () => controller.abort();
  }, [id, attempt]);

  if (error) return <ErrorBanner inline {...error} onRetry={() => setAttempt(n => n + 1)} />;
  if (!records) return <small role="status">正在读取历史…</small>;
  if (!records.length) return <small>没有较早的版本。</small>;
  return <div className="sfl-history">
    {records.map(record => <details key={record.version}>
      <summary><b>v{record.version}</b> · {formatLocalTime(record.updatedAt)} · {stateLabels[record.state]}</summary>
      <p>{record.title} · {originLabels[record.source]}</p>
      {record.sourceRevision && <p>引用版本 {record.sourceRevision}</p>}
      <code>{[record.environment, record.location, record.account].filter(Boolean).join(" · ")}</code>
      {record.note && <p>{record.note}</p>}
      {record.links.map(link => <small key={link.projectId}>
        {link.name} · {link.shared ? "项目共享" : "受限"}
      </small>)}
    </details>)}
  </div>;
}

function SourcePreview({ item }: { item: LibraryItem }) {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState<{ title: string; text: string; truncated: boolean }>();
  const [failed, setFailed] = useState("");
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setData(undefined);
    setFailed("");
    void fetchSuperfish<NonNullable<typeof data>>("/library/source?id=" + encodeURIComponent(item.id),
      { signal: controller.signal }).then(res => {
      if (controller.signal.aborted) return;
      if (res.ok) setData(res.data);
      else setFailed(res.message);
    });
    return () => controller.abort();
  }, [open, item.id]);
  return <>
    <button type="button" className="sf-btn sf-btn-sm" onClick={() => setOpen(true)}>查看来源</button>
    {open && <SfGlassModal open title={data?.title || item.title} subtitle="当前来源 · 只读" width={700} onClose={() => setOpen(false)}>
      {failed ? <p role="alert">{failed}</p> : data ?
        <><div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.8 }}>{data.text || "暂无正文"}</div>
          {data.truncated && <small>仅显示前 64000 个字符。</small>}</> : <p role="status">正在读取来源…</p>}
    </SfGlassModal>}
  </>;
}

function ReaderPicker({ item, link, members, busy, submit }: Pick<DetailProps, "item" | "members" | "busy" | "submit"> & {
  link: LibraryItem["links"][number];
}) {
  const [open, setOpen] = useState(false);
  const options = members.filter(m => m.projectId === link.projectId);
  const allowed = options.filter(m => link.readers.some(r => r.membershipId === m.membershipId
    && r.sessionUid === m.sessionUid && r.botId === m.botId));
  const [ids, setIds] = useState<string[]>([]);
  const credential = item.kind === "credential";
  const selected = options.filter(m => ids.includes(m.membershipId));
  return <>
    <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => {
      setIds(allowed.map(m => m.membershipId)); setOpen(true);
    }}>指定会话</button>
    {open && <SfGlassModal open title="指定可访问的会话" subtitle={link.name + " · " + item.title}
      width={490} onClose={() => { if (!busy) setOpen(false); }}>
      <div className="sfl-stack">
        <div className="sfl-callout"><Glyph name="security" size={21} /><div>
          <strong>{link.shared ? "将从全项目共享改为指定会话" : "只有你和勾选的会话可以访问"}</strong>
          <p>{credential ? "允许直接读取明文，内容可能进入模型和宿主会话历史。" : "知识来源的 AI 可见性始终生效。"}更换成员或绑定新会话后须重新指定。</p>
        </div></div>
        {!options.length && <p>当前没有可用会话。请先在花名册中绑定项目成员。</p>}
        {options.map(member => <label className="sfl-permission" key={member.membershipId}>
          <input type="checkbox" checked={ids.includes(member.membershipId)} onChange={event => {
            setIds(event.currentTarget.checked ? [...ids, member.membershipId] : ids.filter(id => id !== member.membershipId));
          }}/><span>{member.name}</span>
        </label>)}
        <div className="sfl-row sfl-end">
          <button className="sf-btn" type="button" disabled={busy} onClick={() => setOpen(false)}>取消</button>
          <button className="sf-btn sf-btn-primary" type="button" disabled={busy} onClick={() => {
            setOpen(false);
            submit({ action: "grant", id: item.id, projectId: link.projectId, version: item.version,
              readers: selected.map(({ sessionUid, botId, membershipId }) => ({ sessionUid, botId, membershipId })) });
          }}>{ids.length ? "仅授权 " + ids.length + " 个会话" : "仅本人可访问"}</button>
        </div>
      </div>
    </SfGlassModal>}
  </>;
}

function describeReaders(link: LibraryItem["links"][number], members: DetailProps["members"], credential: boolean) {
  if (link.shared) return credential ? "项目成员会话可读取明文" : "项目成员会话可查阅";
  const permitted = link.readers.map(r => members.find(m => m.projectId === link.projectId &&
    m.sessionUid === r.sessionUid && m.botId === r.botId && m.membershipId === r.membershipId)?.name).filter(Boolean);
  return permitted.length ? "本人和 " + permitted.join("、") : "仅本人";
}

function ProjectLinks({ item, members, projects, projectId, busy, submit }: DetailProps) {
  const [adding, setAdding] = useState(false);
  const [target, setTarget] = useState("");
  const [shared, setShared] = useState(false);
  const active = item.state === "active";
  const credential = item.kind === "credential";
  const links = item.links.filter(link => !projectId || projectId === link.projectId);
  const available = projects.filter(p => !item.links.some(link => link.projectId === p.projectId));
  const identity = { id: item.id, version: item.version };

  return <section className="sfl-links">
    <div className="sfl-row">
      <strong>{projectId ? "项目访问权限" : "引用项目 · " + links.length}</strong>
      {!projectId && active && available.length > 0 &&
        <button type="button" className="sf-btn sf-btn-sm" aria-expanded={adding} disabled={busy}
          onClick={() => setAdding(!adding)}><Glyph name={adding ? "close" : "plus"} size={14}/>{adding ? "取消" : "关联项目"}</button>}
    </div>
    {adding && <div className="sfl-stack sf-well" style={{ padding: 12 }}>
      <SfSelect ariaLabel="选择引用项目" value={target} placeholder="选择项目"
        options={available.map(project => ({ value: project.projectId, label: project.name }))}
        onChange={id => { setTarget(id); setShared(false); }} />
      <SharingChoice checked={shared} onChange={setShared} />
      <button type="button" className="sf-btn sf-btn-primary sf-btn-sm" disabled={busy || !target}
        onClick={() => submit({ action: "link", ...identity, projectId: target, shared })}>确认关联</button>
    </div>}
    {!links.length && !adding && <small>尚未关联项目</small>}
    {links.map(link => <div key={link.projectId} className="sfl-link">
      <div>
        {!projectId && <strong>{link.name}</strong>}
        <small>{describeReaders(link, members, credential)}</small>
      </div>
      <div className="sfl-row">
        {active && <ReaderPicker item={item} link={link} members={members} busy={busy} submit={submit} />}
        {active && (link.shared ?
          <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
            onClick={() => submit({ action: "share", ...identity, projectId: link.projectId, shared: false })}>停止共享</button> :
          <SfConfirmAction label={credential ? "共享明文" : "共享"} disabled={busy}
            confirmLabel={credential ? "允许项目全部 BOT 读取明文" : "确认项目内共享"}
            onConfirm={() => submit({ action: "share", ...identity, projectId: link.projectId, shared: true })} />)}
        {credential && <SfConfirmAction label="解除引用" disabled={busy} confirmLabel="确认移出项目"
          onConfirm={() => submit({ action: "unlink", ...identity, projectId: link.projectId })} />}
      </div>
    </div>)}
    {credential && links.length > 0 && <small>获授权的会话无需逐次确认，明文可能进入模型和会话历史。解除引用后将拒绝新的读取。</small>}
  </section>;
}

export function LibraryDetails(props: DetailProps) {
  const { item, projectId, busy, submit, edit, notice } = props;
  const [reads, setReads] = useState(false);
  const [history, setHistory] = useState(false);
  const credential = item.kind === "credential";
  const projectCredential = !!projectId && credential;
  const active = item.state === "active";
  const pending = item.state === "pending";
  const action = (action: LibraryMutation["action"]) => submit({ action, projectId, id: item.id, version: item.version });
  const category = categories[item.kind];
  const command = (text: string, click: () => void, primary = false): ReactNode =>
    <button className={"sf-btn sf-btn-sm" + (primary ? " sf-btn-primary" : "")} type="button" disabled={busy} onClick={click}>{text}</button>;

  return <article className="sfl-detail sf-pane-scroll" aria-label="资料详情">
    <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost sfl-back" onClick={props.back}><Glyph name="back"/>返回列表</button>
    <header>
      <div className="sfl-row">
        <Badge tone="accent"><Glyph name={category.icon} size={14}/>{category.label}</Badge>
        {item.environment && <Badge>{item.environment}</Badge>}
        {!active && <Badge tone={pending ? "warn" : "neutral"}>{stateLabels[item.state]}</Badge>}
        <small className="sf-mono">v{item.version}</small>
      </div>
      <div className="sfl-heading">
        <h2>{item.title}</h2>
        {credential && active && <span className="sfl-access">
          <Glyph name="security" size={14}/>
          {item.links.some(l => (!projectId || l.projectId === projectId) && l.shared) ? "项目共享" :
            item.links.some(l => (!projectId || l.projectId === projectId) && l.readers.length) ? "指定会话" : "仅本人"}
        </span>}
      </div>
      <div className="sfl-row">
        <small>{originLabels[item.source]} · {formatLocalTime(item.updatedAt)}</small>
        {item.sessionId && props.openSession && command("来源会话", () => props.openSession!(item.sessionId!))}
      </div>
      {item.note && <p>{item.note}</p>}
    </header>
    <div className="sfl-row">
      {pending && <>
        {item.conflict ? <div className="sfl-callout"><Glyph name="security" /><div>
          <strong>「{item.conflict.title}」已有不同的密钥或密码</strong>
          <p>核对明文后再替换。原有 {item.conflict.projects} 个项目将同步使用新值，旧值无法从版本历史恢复。</p>
          <SfConfirmAction label="更新原凭据" disabled={busy} confirmLabel="确认替换原明文"
            onConfirm={() => submit({ action: "rotate", id: item.id, version: item.version,
              targetId: item.conflict!.id, targetVersion: item.conflict!.version })} />
        </div></div> : command("确认收录", () => action("accept"), true)}
        {command("忽略", () => action("ignore"))}
      </>}
      {projectCredential && props.onCredential && command("管理凭据", () => props.onCredential!(item.id), true)}
      {credential && <CopyButton text={"sfcred://" + item.id} label="复制引用" onFallback={() => props.notice("请在下方手动复制凭据引用。")} />}
      {!projectCredential && active && <>
        {command("编辑", edit, true)}
        <SfConfirmAction label="归档" disabled={busy} confirmLabel={credential && item.links.length ? "暂停所有项目访问并归档" : "确认归档"}
          onConfirm={() => action("archive")} />
      </>}
      {(item.state === "ignored" || (item.state === "archived" && !projectCredential)) &&
        command(item.state === "ignored" ? "移回待确认" : "恢复使用", () => action("restore"), true)}
      {!projectId && !item.links.length &&
        <SfConfirmAction label="永久删除" disabled={busy} confirmLabel="永久删除凭据和历史" onConfirm={() => action("delete")} />}
      <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" aria-expanded={history} onClick={() => setHistory(!history)}>
        <Glyph name="history" size={14}/>{history ? "收起历史" : "版本历史"}
      </button>
      {credential && <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" aria-expanded={reads}
        onClick={() => setReads(!reads)}>{reads ? "收起记录" : "读取记录"}</button>}
    </div>
    {reads && <RecentReads id={item.id} />}
    {history && <Versions id={item.id} />}
    {projectCredential && !props.onCredential && <small>请在「知识记忆 → 密码与凭证」统一编辑或归档凭据。</small>}
    {item.ref && <div className="sfl-callout">
      <Glyph name="link" />
      <div>
        <strong>{sourceLabels[item.ref.kind]} · {item.refState === "missing" ? "来源缺失" :
          item.refState === "changed" ? "来源已有更新" : "已引用"}</strong>
        {item.sourceRevision && <p>引用版本 {item.sourceRevision}{item.currentRevision && item.currentRevision !== item.sourceRevision &&
          " · 当前 " + item.currentRevision}</p>}
        {item.refState !== "missing" && item.sourceHidden && <p className="sfl-warning">来源仅本人可见，项目 BOT 无法检索此引用。</p>}
        {item.refState !== "missing" && item.kind === "document" && <SourcePreview item={item} />}
        {item.refState === "missing" && <p>保留上次引用的位置，请检查来源是否已移除。</p>}
        {item.refState === "changed" && <>
          {item.currentLocation && <p>{item.currentLocation}</p>}
          {active && command("核对更新", edit)}
        </>}
      </div>
    </div>}
    {(item.location || item.account) && <div className="sfl-pair">
      <Field title={credential ? "服务" : "位置"} text={item.location} notice={notice} />
      <Field title="账号" text={item.account} notice={notice} />
    </div>}
    {credential && (active || pending) && <ProtectedValue item={item} supported={props.supported} notice={notice} />}
    {(active || credential) && <ProjectLinks {...props} />}
    {credential && <details className="sfl-ref"><summary>凭据引用</summary><code>sfcred://{item.id}</code></details>}
  </article>;
}
