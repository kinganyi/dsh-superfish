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
      notice("已复制，请留意剪贴板。");
    } catch {
      setFailure("无法访问剪贴板，请手动选中复制。");
    }
  };

  return <div className="sfl-field" ref={area}>
    <div className="sfl-row"><Glyph name="security" />密码或密钥
      <small>15 秒后或离开时自动隐藏</small>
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
    {!supported && <small className="sfl-warning">此设备暂无法查看凭据。</small>}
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
    <strong>读取记录 · 最近 30 次</strong>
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
          {data.truncated && <small>内容较长，仅显示开头部分。</small>}</> : <p role="status">正在读取来源…</p>}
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
          <strong>{link.shared ? "改为仅指定会话可访问" : "仅你和所选会话可访问"}</strong>
          <p>{credential ? "被授权的会话可直接读取明文，内容可能进入模型和对话历史。" : "来源对 AI 隐藏时仍无法读取。"}</p>
          <p>成员或会话变更后需重新指定。</p>
        </div></div>
        {!options.length && <p>暂无可选会话，请先为项目成员绑定会话。</p>}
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
          }}>{ids.length ? "授权所选会话" : "仅本人可访问"}</button>
        </div>
      </div>
    </SfGlassModal>}
  </>;
}

function describeReaders(link: LibraryItem["links"][number], members: DetailProps["members"], credential: boolean) {
  if (link.shared) return credential ? "项目内全部成员会话可读取明文" : "项目内全员可查阅";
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
      <strong>{projectId ? "项目访问权限" : "引用项目"}</strong>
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
        {active && credential && <>
          <ReaderPicker item={item} link={link} members={members} busy={busy} submit={submit} />
          {link.shared ?
            <button type="button" className="sf-btn sf-btn-sm" disabled={busy}
              onClick={() => submit({ action: "share", ...identity, projectId: link.projectId, shared: false })}>停止共享</button> :
            <SfConfirmAction label="共享明文" disabled={busy} confirmLabel="确认共享明文"
              onConfirm={() => submit({ action: "share", ...identity, projectId: link.projectId, shared: true })} />}
        </>}
        {active && !credential && projectId && !link.shared && (
          <SfConfirmAction label="设为全员可查阅" disabled={busy} confirmLabel="确认全员可查阅"
            onConfirm={() => submit({ action: "share", ...identity, projectId: link.projectId, shared: true })} />
        )}
        {credential && <SfConfirmAction label="解除引用" disabled={busy} confirmLabel="确认移出项目"
          onConfirm={() => submit({ action: "unlink", ...identity, projectId: link.projectId })} />}
      </div>
    </div>)}
    {!credential && projectId && links.length > 0 && <small>本项目内全部成员会话和 BOT 均可查阅，无需逐个授权。</small>}
    {credential && links.length > 0 && <>
      <small>获授权的会话可直接读取明文，内容可能进入模型和对话历史。</small>
      <small>解除引用后不再允许读取。</small>
    </>}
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
          <p>替换后，{item.conflict.projects} 个引用项目都会使用新值，旧值无法恢复。</p>
          <SfConfirmAction label="更新原凭据" disabled={busy} confirmLabel="确认替换"
            onConfirm={() => submit({ action: "rotate", id: item.id, version: item.version,
              targetId: item.conflict!.id, targetVersion: item.conflict!.version })} />
        </div></div> : command("确认收录", () => action("accept"), true)}
        {command("忽略", () => action("ignore"))}
      </>}
      {projectCredential && props.onCredential && command("管理凭据", () => props.onCredential!(item.id), true)}
      {credential && <CopyButton text={"sfcred://" + item.id} label="复制引用" onFallback={() => props.notice("请在下方手动复制凭据引用。")} />}
      {!projectCredential && active && <>
        {command("编辑", edit, true)}
        <SfConfirmAction label="归档" disabled={busy} confirmLabel={credential && item.links.length ? "归档并暂停访问" : "确认归档"}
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
    {projectCredential && !props.onCredential && <small>请在「知识记忆 → 密码与凭证」中编辑或归档凭据。</small>}
    {item.ref && <div className="sfl-callout">
      <Glyph name="link" />
      <div>
        <strong>{sourceLabels[item.ref.kind]} · {item.refState === "missing" ? "来源缺失" :
          item.refState === "changed" ? "来源已有更新" : "已引用"}</strong>
        {item.refState !== "missing" && item.sourceHidden && <p className="sfl-warning">来源对 AI 隐藏，项目 BOT 无法读取此引用。</p>}
        {item.refState !== "missing" && item.kind === "document" && <SourcePreview item={item} />}
        {item.refState === "missing" && <p>来源已移除，上次位置仍然保留。</p>}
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
