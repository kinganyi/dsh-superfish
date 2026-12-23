import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LibraryItem, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish } from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { Badge, ErrorBanner, SfGlassModal } from "../../components/Primitives.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import {
  categories, editDraft, kindOptions, matchesLibraryItem, referenceDraft, sourceLabels,
  type LibraryDraft, type LibrarySource,
} from "./libraryView.ts";

export type LibraryEditorMode =
  | { type: "new"; draft?: LibraryDraft }
  | { type: "edit"; item: LibraryItem }
  | { type: "reference" };

interface EditorProps {
  mode: LibraryEditorMode;
  projectId?: string;
  projectName?: string;
  data: LibrarySnapshot;
  busy: boolean;
  error: ReactNode;
  cancel: () => void;
  submit: (body: LibraryMutation) => void;
}

export function LibrarySearch({ value, onChange, label }: {
  value: string;
  label: string;
  onChange: (query: string) => void;
}) {
  return <label className="sfl-search">
    <Glyph name="search" />
    <input type="search" autoComplete="off" className="sf-input" aria-label={label} placeholder={label}
      data-dialog-focus value={value} onChange={e => onChange(e.currentTarget.value)} />
  </label>;
}

export function SharingChoice({ checked, onChange }: { checked: boolean; onChange: (next: boolean) => void }) {
  return <label className="sfl-permission">
    <input type="checkbox" checked={checked} onChange={e => onChange(e.currentTarget.checked)} />
    <span><strong>允许项目 BOT 读取明文</strong>
      <small>无需逐次确认，明文可能进入模型和对话历史。</small>
    </span>
  </label>;
}

/** A link is a reference to a live object. Never copy the source body or a stored secret. */
function ReferencePicker({ data, projectId, busy, onChoose, submit }: {
  data: LibrarySnapshot;
  projectId: string;
  busy: boolean;
  onChoose: (source: LibrarySource) => void;
  submit: EditorProps["submit"];
}) {
  const [filter, setFilter] = useState<LibrarySource["kind"] | "credential">("vault");
  const [query, setQuery] = useState("");
  const [credentials, setCredentials] = useState<LibraryItem[] | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [chosen, setChosen] = useState<LibraryItem>();
  const [shared, setShared] = useState(false);

  useEffect(() => {
    if (filter !== "credential" || credentials) return;
    const controller = new AbortController();
    setError(null);
    void fetchSuperfish<LibrarySnapshot>("/library", { signal: controller.signal }).then(res => {
      if (controller.signal.aborted) return;
      if (res.ok) setCredentials(res.data.items.filter(item => item.kind === "credential" &&
        item.state === "active" && !item.links.some(link => link.projectId === projectId)));
      else setError({ code: res.code, message: res.message });
    });
    return () => controller.abort();
  }, [filter, credentials, projectId, attempt]);

  if (chosen) return <div className="sfl-stack">
    <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" disabled={busy} style={{ justifySelf: "start" }}
      onClick={() => { setChosen(undefined); setShared(false); }}><Glyph name="back" />重新选择</button>
    <div className="sfl-callout">
      <Glyph name="security" size={24} />
      <div><strong>{chosen.title}</strong><p>{[chosen.environment, chosen.account, chosen.location].filter(Boolean).join(" · ")}</p></div>
    </div>
    <SharingChoice checked={shared} onChange={setShared} />
    <button type="button" className="sf-btn sf-btn-primary" disabled={busy}
      onClick={() => submit({ action: "link", projectId, id: chosen.id, version: chosen.version, shared })}>
      {busy ? "正在引用…" : "引用到当前项目"}
    </button>
  </div>;

  const isCredential = filter === "credential";
  const used = new Set(data.items.filter(item => item.state !== "ignored" && item.ref?.kind === filter).map(item => item.ref!.id));
  const rows = isCredential
    ? credentials?.filter(item => matchesLibraryItem(item, query)) ?? []
    : data.sources.filter(source => source.kind === filter &&
        (source.title + " " + source.location).toLowerCase().includes(query.trim().toLowerCase()));

  return <div className="sfl-stack">
    <div className="sf-subtabs" role="group" aria-label="引用来源">
      {(["vault", "memory", "project", "workspace", "artifact", "credential"] as const).map(id =>
        <button className="sf-subtab" type="button" key={id} data-active={filter === id} aria-pressed={filter === id}
          onClick={() => { setFilter(id); setQuery(""); }}>{id === "credential" ? "凭据库" : sourceLabels[id]}</button>)}
    </div>
    <LibrarySearch value={query} onChange={setQuery} label={isCredential ? "搜索尚未引用的凭据" : "搜索名称或位置"} />
    <div className="sfl-picker sf-pane-scroll">
      {isCredential && !credentials ? error
        ? <ErrorBanner inline {...error} onRetry={() => setAttempt(a => a + 1)} />
        : <p role="status">正在读取凭据库…</p> :
        rows.length ? rows.map(row => {
          const linked = !isCredential && used.has(row.id);
          return <button className="sfl-entry" type="button" key={row.id} disabled={linked || busy}
            onClick={() => "version" in row ? setChosen(row) : onChoose(row)}>
            <span><strong>{row.title}</strong><small>{"account" in row ?
              [row.environment, row.account, row.location].filter(Boolean).join(" · ") : row.location}</small></span>
            {"visible" in row && !row.visible && <Badge>对 AI 隐藏</Badge>}
            {linked ? <Badge>已引用</Badge> : <Glyph name="plus" />}
          </button>;
        }) : <p>{query.trim() ? "没有符合条件的记录" : isCredential ? "暂无可引用的凭据" : "此来源中暂无可引用的内容"}</p>}
    </div>
    <small>{isCredential ? "凭据在各项目共用，更新后会同步生效。" : "引用保留原始来源；来源更新后可在项目资料中核对。"}</small>
  </div>;
}

export function LibraryEditor({ mode, projectId, projectName, data, busy, error, cancel, submit }: EditorProps) {
  const item = mode.type === "edit" ? mode.item : undefined;
  const [draft, setDraft] = useState<LibraryDraft>(() => item ? editDraft(item) :
    (mode.type === "new" && mode.draft) || { kind: projectId ? "workspace" : "credential", title: "" });
  const [picking, setPicking] = useState(mode.type === "reference");
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [shared, setShared] = useState(() => item?.links.find(link => link.projectId === projectId)?.shared ?? draft.kind !== "credential");
  // Store the raw value only in the masked field. Fall back to a native password input outside Chromium.
  const password = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const secretProps = {
    ref: (el: HTMLInputElement | HTMLTextAreaElement | null) => { password.current = el; },
    autoComplete: "new-password", spellCheck: false, maxLength: 16384,
    disabled: !data.supported, required: !item, placeholder: item ? "留空保留当前密钥" : "仅在这里填写明文",
    onInput: () => setDirty(true),
  };
  const credential = draft.kind === "credential";
  const title = picking ? "引用已有资料" : item ? (credential ? "编辑凭据" : "编辑资料") :
    draft.ref ? "确认引用" : projectId ? "新增项目资料" : "新增凭据";
  const requestClose = () => {
    if (busy) return;
    if (discard) setDiscard(false);
    else if (dirty) setDiscard(true);
    else cancel();
  };
  const update = (patch: Partial<LibraryDraft>) => {
    setDraft(prev => ({ ...prev, ...patch }));
    setDirty(true);
  };

  return <SfGlassModal open title={title} subtitle={projectName || "凭据库"} onClose={requestClose} width={560}>
    {error}
    {picking && projectId ?
      <ReferencePicker data={data} projectId={projectId} busy={busy} submit={submit} onChoose={source => {
        setDraft(referenceDraft(source)); setPicking(false); setShared(true);
      }} /> :
      <form className="sfl-stack" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        if (!draft.title.trim() || busy || discard) return;
        const secret = credential ? password.current?.value : undefined;
        submit({
          action: "save", projectId, id: item?.id, version: item?.version,
          input: { ...draft, title: draft.title.trim(), ...(secret ? { secret } : {}) },
          // Ordinary project resources are always visible to the whole project; only credentials carry grants.
          ...(projectId ? { shared: credential ? shared : true } : {}),
        });
      }}>
        {projectId && !draft.ref && !item &&
          <div className="sfl-field">资料类型
            <SfSelect ariaLabel="资料类型" value={draft.kind} options={kindOptions} onChange={kind => {
              setShared(kind !== "credential");
              update({ kind, account: "" });
            }} />
          </div>}
        {draft.ref && <div className="sfl-row"><Badge tone="accent">{sourceLabels[draft.ref.kind]}引用</Badge>
          {mode.type === "reference" && !dirty &&
            <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setPicking(true)}>重新选择</button>}
          {item?.refState === "changed" && item.currentLocation && draft.location !== item.currentLocation &&
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => update({ location: item.currentLocation })}>
              换用来源的最新位置
            </button>}
        </div>}
        <label className="sfl-field">名称
          <input data-dialog-focus required className="sf-input" value={draft.title} maxLength={120}
            placeholder={credential ? "如发布服务器登录" : "写一个容易找到的名字"}
            onChange={e => update({ title: e.currentTarget.value })} />
        </label>
        <label className="sfl-field">{credential ? "服务或登录地址" : "位置"}
          <input className="sf-input" maxLength={1500} spellCheck={false} required={draft.kind !== "credential" && draft.kind !== "note"} value={draft.location ?? ""} readOnly={!!draft.ref}
            placeholder={categories[draft.kind].hint} onChange={e => update({ location: e.currentTarget.value })} />
        </label>
        <div className="sfl-fields">
          {credential && <label className="sfl-field">账号
            <input className="sf-input" maxLength={240} autoComplete="off" value={draft.account ?? ""} placeholder="用户名或邮箱（选填）"
              onChange={e => update({ account: e.currentTarget.value })} />
          </label>}
          <label className="sfl-field">环境
            <input className="sf-input" maxLength={80} value={draft.environment ?? ""} placeholder="如测试、生产（选填）"
              onChange={e => update({ environment: e.currentTarget.value })} />
          </label>
        </div>
        {credential && <label className="sfl-field">密码或 API Key
          {typeof CSS !== "undefined" && CSS.supports("-webkit-text-security", "disc") ?
            <textarea className="sf-textarea sfl-secret" rows={2} {...secretProps} /> :
            <input className="sf-input" type="password" {...secretProps} />}
          {!data.supported && <small className="sfl-warning">此设备暂不支持保存密钥。</small>}
        </label>}
        <label className="sfl-field">说明
          <textarea rows={2} className="sf-textarea" maxLength={2000} value={draft.note ?? ""} placeholder="用途或注意事项（选填）"
            onChange={e => update({ note: e.currentTarget.value })} />
          <small>请勿填写密码、密钥或带令牌的链接。</small>
        </label>
        {projectId && (credential ? <SharingChoice checked={shared} onChange={next => { setShared(next); setDirty(true); }} />
          : <div className="sfl-callout">
            <Glyph name="users" size={21} />
            <div><strong>项目内全员可查阅</strong>
              <p>普通资料不设单独授权，来源对 AI 隐藏时仍无法读取。</p>
            </div>
          </div>)}
        {credential && !!item?.links.length && <small className="sfl-warning">保存后将更新 {item.links.length} 个引用项目。</small>}
        <div className="sfl-row sfl-end">
          <button className="sf-btn" type="button" disabled={busy} onClick={requestClose}>取消</button>
          <button className="sf-btn sf-btn-primary" type="submit"
            disabled={busy || !draft.title.trim() || (credential && !data.supported)}>
            {busy ? "正在保存…" : draft.ref && !item ? "确认引用" : "保存"}
          </button>
        </div>
      </form>}
    {discard && <SfGlassModal open title="放弃未保存的修改？" onClose={() => setDiscard(false)} width={380}>
      <div className="sfl-row sfl-end">
        <button type="button" className="sf-btn" data-dialog-focus onClick={() => setDiscard(false)}>继续编辑</button>
        <button type="button" className="sf-btn sf-btn-danger" onClick={cancel}>放弃修改</button>
      </div>
    </SfGlassModal>}
  </SfGlassModal>;
}
