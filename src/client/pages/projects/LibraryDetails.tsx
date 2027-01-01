import { useStudio } from "../../atelier/studioContext.ts";
import { useEffect, useState, type ReactNode } from "react";
import type { LibraryItem, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish, jsonRequestInit } from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { Badge, CopyButton, ErrorBanner, SfConfirmAction } from "../../components/Primitives.tsx";
import { useProtectedValue } from "../../components/ProtectedValue.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { formatLocalTime } from "../../utils/format.ts";
import { categories, dedupeNoteForDisplay, isSessionNote, originLabels, sourceLabels, stateLabels } from "./libraryView.ts";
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
  /** Operation failures (copy/reveal) go to the shared floating Feedback layer; null clears them. */
  onError?: (failure: { readonly code: string; readonly message: string } | null) => void;
  onCredential?: (id: string) => void;
  openSession?: (id: string) => void;
  /** E8: jump straight to the project's session binding panel when no reader can be chosen. */
  goProjectSessions?: (projectId: string) => void;
  submit: (body: LibraryMutation) => void;
  back: () => void;
}

/** Global credential-library only: mounted solely when projectId is omitted (see LibraryDetails). */
function ProtectedValue({ item, supported, notice, onError }: Pick<DetailProps, "item" | "supported" | "notice" | "onError">) {
  const studio = useStudio();
  // A dialog wires onError to its floating Feedback layer; a direct mount keeps the inline alert.
  const [failure, setFailure] = useState("");
  const reportFailure = (next: { readonly code: string; readonly message: string } | null): void => {
    if (onError) onError(next);
    else setFailure(next?.message ?? "");
  };
  const { secretRef, areaRef, phase, begin, show, hide, copy } = useProtectedValue({
    active: !studio || studio.tab === "knowledge",
  });

  // Warm the DPAPI helper as soon as a credential is opened, so the next reveal is fast.
  // Silent and state-free: a failure is fine and the reveal path still works with its loader.
  useEffect(() => {
    if (!supported) return;
    void fetchSuperfish<{ warmed?: boolean }>("/library/warm", jsonRequestInit({}))
      .then(() => {}, () => {});
  }, [supported, item.id]);

  const reveal = async () => {
    if (phase === "loading") return;
    const controller = begin();
    if (!controller) return;
    reportFailure(null);
    const result = await fetchSuperfish<{ secret: string }>("/library/reveal", {
      ...jsonRequestInit({ id: item.id, version: item.version }), timeoutMs: 35000, signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (document.hidden) { hide(); return; }
    // Render as inert text only. No secret in React props, copy helpers, toasts, route or SWR.
    if (!result.ok) { reportFailure({ code: result.code, message: result.message }); hide(); return; }
    if (!show(result.data.secret)) hide();
  };

  const copySecret = async () => {
    await copy((copied) => {
      if (copied) notice("已复制，请留意剪贴板。");
      else reportFailure({ code: "CLIPBOARD_UNAVAILABLE", message: "无法访问剪贴板，请手动选中复制。" });
    });
  };

  return <div className="sfl-field" ref={areaRef}>
    <div className="sfl-row"><Glyph name="security" />密码或密钥
      <small>15 秒后或离开时自动隐藏</small>
    </div>
    <div className="sfl-value sfl-protected">
      {phase === "hidden" && <span aria-label="已隐藏">••••••••</span>}
      {phase === "loading" && <SfLoading variant="compact" label="正在解密…" />}
      <code hidden={phase !== "visible"} ref={secretRef} />
      <div className="sfl-row">
        <button data-sf-cap="library.m33.credential-protection" type="button" className="sf-btn sf-btn-sm" disabled={!supported}
          onClick={() => phase === "hidden" ? void reveal() : hide()}>
          {phase === "visible" ? "隐藏" : phase === "loading" ? "取消查看" : "查看明文"}
        </button>
        {phase === "visible" && <button className="sf-btn sf-btn-sm" type="button" onClick={() => void copySecret()}>复制明文</button>}
      </div>
    </div>
    {!onError && failure && <small className="sfl-warning" role="alert">{failure}</small>}
    {!supported && <small className="sfl-warning">此设备暂无法查看凭据。</small>}
  </div>;
}

function Field({ title, text, notice, onError, displayText, hintText, detailsLabel, copiedLabel }: {
  title: string; text: string; notice: DetailProps["notice"]; onError?: DetailProps["onError"];
  displayText?: string; hintText?: string; detailsLabel?: string; copiedLabel?: string;
}) {
  if (!text) return null;
  return <div className="sfl-field">{title}
    <div className="sfl-value">
      {displayText ? <span className="sfl-friendly">{displayText}</span> : <code>{text}</code>}
      <CopyButton text={text} label={copiedLabel ?? ("复制" + title)}
        onFallback={() => {
          const message = displayText ? "无法自动复制，请展开下方完整位置手动复制。" : "请选中文本手动复制。";
          if (onError) onError({ code: "CLIPBOARD_UNAVAILABLE", message });
          else notice(message);
        }} />
    </div>
    {hintText && <small className="sfl-hint">{hintText}</small>}
    {detailsLabel && <details className="sfl-ref"><summary>{detailsLabel}</summary><code>{text}</code></details>}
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
    {error ? <small role="alert">{error}</small> : !rows ? <small><SfLoading variant="inline" label="正在读取…" /></small> :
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
  if (!records) return <small role="status"><SfLoading variant="inline" label="正在读取历史…" /></small>;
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
    {open && <SfDialog layoutKind="reader" open title={data?.title || item.title} subtitle="当前来源 · 只读" width={700} onClose={() => setOpen(false)}>
      {failed ? <p role="alert">{failed}</p> : data ?
        <><div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.6 }}>{data.text || "暂无正文"}</div>
          {data.truncated && <small>内容较长，仅显示开头部分。</small>}</> : <p role="status"><SfLoading variant="inline" label="正在读取来源…" /></p>}
    </SfDialog>}
  </>;
}

/** Set equality over membership ids: order and repeat toggles never count as a permission change. */
function sameMembershipSet(a: readonly string[], b: readonly string[]): boolean {
  const left = [...new Set(a)].sort();
  const right = [...new Set(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function ReaderPicker({ item, link, members, busy, submit, goProjectSessions }: Pick<DetailProps, "item" | "members" | "busy" | "submit" | "goProjectSessions"> & {
  link: LibraryItem["links"][number];
}) {
  const [open, setOpen] = useState(false);
  const options = members.filter(m => m.projectId === link.projectId);
  const [ids, setIds] = useState<string[]>([]);
  const shared = link.shared === true;
  // 与现场 FieldLibraryLens 同一授权基线：shared=true 的真实语义是「项目内全部成员会话可读」，
  // 后端 share 只保留 author 的 readers 行，不能据此把初始集合缩成作者或空名单。
  const baselineIds = shared
    ? options.map(m => m.membershipId)
    : options.filter(m => link.readers.some(r => r.membershipId === m.membershipId
      && r.sessionUid === m.sessionUid && r.botId === m.botId)).map(m => m.membershipId);
  const dirty = !sameMembershipSet(ids, baselineIds);
  const selected = options.filter(m => ids.includes(m.membershipId));
  return <>
    <button data-sf-cap="library.m34.credential-grants" type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => {      setIds(baselineIds); setOpen(true);
    }}>指定会话</button>
    {open && <SfDialog layoutKind="picker" open title="指定可访问的会话" subtitle={link.name + " · " + item.title}
      width={560} dismissOnBackdrop={false}
      onRequestClose={() => !busy} onClose={() => setOpen(false)}
      footer={<>
        <button className="sf-btn" type="button" disabled={busy} onClick={() => setOpen(false)}>取消</button>
        <button className="sf-btn sf-btn-primary" type="button" disabled={busy || !dirty}
          title={!dirty ? "尚未改动会话勾选；直接关闭不会改变现有权限。" : undefined}
          onClick={() => {
          if (busy || !dirty) return;
          setOpen(false);
          submit({ action: "grant", id: item.id, projectId: link.projectId, version: item.version,
            readers: selected.map(({ sessionUid, botId, membershipId }) => ({ sessionUid, botId, membershipId })) });
        }}>{!dirty ? "尚未更改" : ids.length ? "授权所选会话" : "仅本人可访问"}</button>
      </>}>
      <div className="sfl-stack">
        <div className="sfl-callout"><Glyph name="security" size={21} /><div>
          <strong>{shared ? (dirty ? "保存后改为仅指定会话可访问" : "当前为全员可读") : "仅你和所选会话可访问"}</strong>
          {shared ? (
            <p data-testid="reader-picker-shared-impact">
              {dirty
                ? "保存后取消全员共享，未勾选会话不可读取。"
                : "取消勾选并保存后，未勾选会话不可读取。"}
            </p>
          ) : (
            <p data-testid="reader-picker-restricted-impact">
              保存后按本次勾选更新可读取名单。
            </p>
          )}
        </div></div>
        {!options.length && <div className="sfl-empty">
          <p>暂无可选会话，请先为项目成员绑定会话。</p>
          {goProjectSessions && <button type="button" className="sf-btn sf-btn-sm" disabled={busy} onClick={() => {
            setOpen(false);
            goProjectSessions(link.projectId);
          }}>去绑定项目会话</button>}
        </div>}
        {options.map(member => <label className="sfl-permission" key={member.membershipId}>
          <input type="checkbox" checked={ids.includes(member.membershipId)} onChange={event => {
            setIds(event.currentTarget.checked ? [...ids, member.membershipId] : ids.filter(id => id !== member.membershipId));
          }}/><span>{member.name}</span>
        </label>)}
      </div>
    </SfDialog>}
  </>;
}

function describeReaders(link: LibraryItem["links"][number], members: DetailProps["members"], credential: boolean) {
  if (link.shared) return credential ? "项目内全部成员会话可读取明文" : "项目内全员可查阅";
  const permitted = link.readers.map(r => members.find(m => m.projectId === link.projectId &&
    m.sessionUid === r.sessionUid && m.botId === r.botId && m.membershipId === r.membershipId)?.name).filter(Boolean);
  return permitted.length ? "本人和 " + permitted.join("、") : "仅本人";
}

function ProjectLinks({ item, members, projects, projectId, busy, submit, goProjectSessions }: DetailProps) {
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
        <button type="button" className="sf-btn sf-btn-sm" aria-haspopup="dialog" disabled={busy}
          onClick={() => { setTarget(""); setShared(false); setAdding(true); }}>
          <Glyph name="plus" size={14}/>关联项目
        </button>}
    </div>
    <SfDialog layoutKind="compose" open={adding} width={420} title="关联项目"
      dismissOnBackdrop={false} onRequestClose={() => !busy}
      onClose={() => { setAdding(false); setTarget(""); setShared(false); }}
      footer={<>
        <button type="button" className="sf-btn" disabled={busy}
          onClick={() => { setAdding(false); setTarget(""); setShared(false); }}>取消</button>
        <button type="button" className="sf-btn sf-btn-primary" disabled={busy || !target}
          onClick={() => {
            if (busy || !target) return;
            submit({ action: "link", ...identity, projectId: target, shared });
            setAdding(false);
            setTarget("");
            setShared(false);
          }}>确认关联</button>
      </>}>
      <div className="sfl-stack sfl-link-dialog-body">
        <div className="sfl-field">
          <span>选择项目</span>
          <SfSelect ariaLabel="选择引用项目" menuMaxWidth={320} value={target} placeholder="选择项目"
            options={available.map(project => ({ value: project.projectId, label: project.name }))}
            onChange={id => { setTarget(id); setShared(false); }} />
        </div>
        <SharingChoice checked={shared} onChange={setShared} />
      </div>
    </SfDialog>
    {!links.length && <small>尚未关联项目</small>}
    {links.map(link => <div key={link.projectId} className="sfl-link">
      <div>
        {!projectId && <strong>{link.name}</strong>}
        <small>{describeReaders(link, members, credential)}</small>
      </div>
      <div className="sfl-row">
        {active && credential && <>
          <ReaderPicker item={item} link={link} members={members} busy={busy} submit={submit} goProjectSessions={goProjectSessions} />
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
    {!credential && projectId && links.length > 0 && (links.every(link => link.shared)
      ? <small>本项目内全部成员会话和 BOT 均可查阅，无需逐个授权。</small>
      : <small>尚未设为全员可查阅；设置后项目内全员可查阅。</small>)}
    {credential && links.length > 0 && <>
      <small>获授权的会话可直接读取明文，内容可能进入模型和对话历史。</small>
    </>}
  </section>;
}

export function LibraryDetails(props: DetailProps) {
  const { item, projectId, busy, submit, edit, notice } = props;
  const [reads, setReads] = useState(false);
  const [history, setHistory] = useState(false);
  const credential = item.kind === "credential";
  const sessionNote = isSessionNote(item);
  const projectCredential = !!projectId && credential;
  const active = item.state === "active";
  const pending = item.state === "pending";
  const action = (action: LibraryMutation["action"]) => submit({ action, projectId, id: item.id, version: item.version });
  const category = categories[item.kind];
  const displayNote = dedupeNoteForDisplay(item.title, item.note);
  // S16: a session-note location is an internal id (or a real .md file) — show a friendly source name,
  // keep the full raw value copyable and visible in an expandable details block.
  const noteLocation = sessionNote && item.location
    ? /(?:^|[\\/])会话便签[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(\.md)?$/i.exec(item.location)
    : null;
  const locationProps = noteLocation ? (noteLocation[2] ? {
    displayText: `会话便签 · 本地文件（编号 ${noteLocation[1]!.slice(0, 8)}）`,
    hintText: "文件保存在项目的「会话便签」目录中。",
    detailsLabel: "查看完整路径",
    copiedLabel: "复制完整位置",
  } : {
    displayText: `会话便签 · 同步记录（编号 ${noteLocation[1]!.slice(0, 8)}）`,
    hintText: item.sessionId && props.openSession
      ? "内部便签标识，不是磁盘文件路径；打开上方「来源会话」可回到原对话。"
      : "内部便签标识，不是磁盘文件路径。",
    detailsLabel: "查看完整位置标识",
    copiedLabel: "复制完整位置",
  }) : {};
  const command = (text: string, click: () => void, primary = false): ReactNode =>
    <button className={"sf-btn sf-btn-sm" + (primary ? " sf-btn-primary" : "")} type="button" disabled={busy} onClick={click}>{text}</button>;

  return <article className="sfl-detail sf-pane-scroll" aria-label="资料详情">
    <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost sfl-back" onClick={props.back}><Glyph name="back"/>返回列表</button>
    <header>
      <div className="sfl-row">
        <Badge tone="accent"><Glyph name={category.icon} size={14}/>{sessionNote ? "会话便签" : category.label}</Badge>
        {item.environment && !sessionNote && <Badge>{item.environment}</Badge>}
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
      {displayNote && <p>{displayNote}</p>}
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
      {credential && <CopyButton text={"sfcred://" + item.id} label="复制引用" onFallback={() => {
        const message = "请在下方手动复制凭据引用。";
        if (props.onError) props.onError({ code: "CLIPBOARD_UNAVAILABLE", message });
        else props.notice(message);
      }} />}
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
    {projectCredential && !props.onCredential && <small>请在「记忆 → 密码与凭证」中编辑或归档凭据。</small>}
    {item.ref && <div className="sfl-callout">
      <Glyph name="link" />
      <div>
        <strong>{sourceLabels[item.ref.kind]} · {item.refState === "missing" ? "来源缺失" :
          item.refState === "changed" ? "来源已有更新" : "已引用"}</strong>
        {item.refState !== "missing" && item.sourceHidden && <p className="sfl-warning">来源对 AI 隐藏，项目 BOT 无法读取此引用。</p>}
        {item.refState !== "missing" && item.kind === "document" && <SourcePreview item={item} />}
        {item.refState === "missing" && <>
          <p>来源已移除，上次位置仍然保留。</p>
          {active && command("编辑资料位置", edit)}
        </>}
        {item.refState === "changed" && <>
          {item.currentLocation && <p>{item.currentLocation}</p>}
          {active && command("核对更新", edit)}
        </>}
      </div>
    </div>}
    {(item.location || item.account) && <div className="sfl-pair">
      <Field title={credential ? "服务" : "位置"} text={item.location} notice={notice} onError={props.onError} {...locationProps} />
      <Field title="账号" text={item.account} notice={notice} onError={props.onError} />
    </div>}
    {/* Project materials stay metadata-only: reveal/warm live exclusively in the global
        credential library (projectId omitted). Project-side credentials only offer management. */}
    {credential && !projectId && (active || pending) && <ProtectedValue item={item} supported={props.supported} notice={notice} onError={props.onError} />}
    {(active || credential) && <ProjectLinks {...props} />}
    {credential && <details className="sfl-ref"><summary>凭据引用</summary><code>sfcred://{item.id}</code></details>}
  </article>;
}
