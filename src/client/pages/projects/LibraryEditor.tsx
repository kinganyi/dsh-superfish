import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { LibraryItem, LibraryMutation, LibrarySnapshot } from "../../../domain/library.ts";
import { fetchSuperfish } from "../../api.ts";
import { Glyph } from "../../components/Icons.tsx";
import { Badge, ErrorBanner } from "../../components/Primitives.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { SfSelect } from "../../components/SfSelect.tsx";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import {
  categories, editDraft, kindOptions, matchesLibraryItem, referenceDraft, sourceLabels, suggestTitleFromLocation,
  type LibraryDraft, type LibrarySource,
} from "./libraryView.ts";

export type LibraryEditorMode =
  | { type: "new"; draft?: LibraryDraft }
  | { type: "edit"; item: LibraryItem }
  | { type: "reference" };

export type LibraryEditorCloseIntent = "list" | "close";

/** Latest dirty/close state published to the dialog shell that hosts this form. */
export interface LibraryEditorHandle {
  readonly dirty: boolean;
  readonly openDiscard: (intent: LibraryEditorCloseIntent) => void;
  readonly requestClose: (intent: LibraryEditorCloseIntent) => void;
}

/** Title + footer text for the single dialog that hosts the list and the editor. */
export interface LibraryEditorChrome {
  readonly title: string;
  readonly footer: ReactNode | undefined;
  readonly dirty: boolean;
}

interface EditorProps {
  mode: LibraryEditorMode;
  projectId?: string;
  projectName?: string;
  data: LibrarySnapshot;
  busy: boolean;
  error: ReactNode;
  cancel: () => void;
  submit: (body: LibraryMutation) => void;
  /** Publish title/footer to the hosting dialog (parent re-renders only when the signature changes). */
  onChromeChange?: (chrome: LibraryEditorChrome) => void;
  /** Ref that always exposes the latest dirty/close API to the hosting dialog. */
  handleRef?: { current: LibraryEditorHandle | null };
  /** Close the whole dialog after the user confirmed discarding a dirty editor. */
  onDiscardClose?: () => void;
  /** Render the action buttons inline (inline credential workspace without a dialog). */
  inlineFooter?: boolean;
  /** Show a "返回列表" affordance at the top (dialog-hosted editor). */
  showBackToList?: boolean;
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
function ReferencePicker({ data, projectId, busy, onChoose, onDirty, onExit, submit }: {
  data: LibrarySnapshot;
  projectId: string;
  busy: boolean;
  onChoose: (source: LibrarySource) => void;
  /** Selecting a credential starts an unsubmitted reference draft too (Y2). */
  onDirty: () => void;
  onExit?: () => void;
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
        : <p role="status"><SfLoading variant="inline" label="正在读取凭据库…" /></p> :
        rows.length ? rows.map(row => {
          const linked = !isCredential && used.has(row.id);
          return <button className="sfl-entry" type="button" key={row.id} disabled={linked || busy}
            onClick={() => {
              // Credential rows open a direct-link confirmation card (submits via ReferencePicker.submit,
              // not LibraryEditor.draft) — do not set form dirty here or backing out leaves a false dirty flag.
              if ("version" in row) { setChosen(row); }
              else onChoose(row);
            }}>
            <span><strong>{row.title}</strong><small>{"account" in row ?
              [row.environment, row.account, row.location].filter(Boolean).join(" · ") : row.location}</small></span>
            {"visible" in row && !row.visible && <Badge>对 AI 隐藏</Badge>}
            {linked ? <Badge>已引用</Badge> : <Glyph name="plus" />}
          </button>;
        }) : query.trim()
          ? <div className="sfl-empty">
            <p>没有符合条件的记录</p>
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => setQuery("")}>清空搜索</button>
          </div>
          : <div className="sfl-empty">
            <p>{isCredential ? "暂无可引用的凭据" : "此来源中暂无可引用内容，可切换上方来源类型或改为新建资料"}</p>
            {!isCredential && onExit && <button type="button" className="sf-btn sf-btn-sm" onClick={onExit}>改为新建</button>}
          </div>}
    </div>
    <small>{isCredential ? "凭据在各项目共用，更新后会同步生效。" : "引用保留原始来源；来源更新后可在项目资料中核对。"}</small>
  </div>;
}

export function LibraryEditor({ mode, projectId, projectName, data, busy, error, cancel, submit,
  onChromeChange, handleRef, onDiscardClose, inlineFooter, showBackToList }: EditorProps) {
  const item = mode.type === "edit" ? mode.item : undefined;
  const [draft, setDraft] = useState<LibraryDraft>(() => item ? editDraft(item) :
    (mode.type === "new" && mode.draft) || { kind: projectId ? "workspace" : "credential", title: "" });
  const formId = useId();
  const envListId = useId();
  const nameId = useId();
  const [picking, setPicking] = useState(mode.type === "reference");
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState<LibraryEditorCloseIntent | null>(null);
  const [shared, setShared] = useState(() => item?.links.find(link => link.projectId === projectId)?.shared ?? draft.kind !== "credential");
  // S10: only a title the user typed (or an existing item's title) is protected from path suggestions.
  const titleEditedRef = useRef<boolean>(Boolean(item || (mode.type === "new" && mode.draft?.title) || draft.title));
  const locationEditedRef = useRef<boolean>(false);
  // Store the raw value only in the masked field. Fall back to a native password input outside Chromium.
  const password = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;
  const closeDialogRef = useRef(onDiscardClose);
  closeDialogRef.current = onDiscardClose;
  const onChromeRef = useRef(onChromeChange);
  onChromeRef.current = onChromeChange;
  const secretProps = {
    ref: (el: HTMLInputElement | HTMLTextAreaElement | null) => { password.current = el; },
    autoComplete: "new-password", spellCheck: false, maxLength: 16384,
    disabled: !data.supported, required: !item, placeholder: item ? "留空保留当前密钥" : "仅在这里填写明文",
    onInput: () => setDirty(true),
  };
  const credential = draft.kind === "credential";
  const title = picking ? "引用已有资料" : item ? (credential ? "编辑凭据" : "编辑资料") :
    draft.ref ? "确认引用" : projectId ? "新增项目资料" : "新增凭据";
  const requestClose = (intent: LibraryEditorCloseIntent = "list") => {
    if (busy) return;
    if (dirty) { setDiscard(intent); return; }
    if (intent === "close" && closeDialogRef.current) closeDialogRef.current();
    else cancelRef.current();
  };
  // Expose the latest guard to the hosting dialog (Esc / × must never bypass the dirty confirmation).
  if (handleRef) {
    handleRef.current = {
      dirty,
      openDiscard: (intent) => { if (!busy && dirty) setDiscard(intent); },
      requestClose,
    };
  }
  const update = (patch: Partial<LibraryDraft>) => {
    setDraft(prev => ({ ...prev, ...patch }));
    setDirty(true);
  };
  const footer = picking ? undefined : <>
    <button className="sf-btn" type="button" disabled={busy} onClick={() => requestClose("list")}>
      {inlineFooter && mode.type === "reference" ? "取消引用" : "取消"}
    </button>
    <button className="sf-btn sf-btn-primary" type="submit" form={formId}
      disabled={busy || !!discard || !draft.title.trim() || (credential && !data.supported)}>
      {busy ? "正在保存…" : draft.ref && !item ? "确认引用" : "保存"}
    </button>
  </>;

  // Notify the dialog chrome only when something it renders actually changed (avoids render loops).
  const chromeSig = [title, dirty ? "d" : "c", picking ? "p" : "f", busy ? "b" : "i", discard ?? "-",
    draft.title, draft.ref ? "ref" : "", draft.kind, data.supported ? "s" : "u", formId].join("|");
  const chromeSigRef = useRef("");
  useEffect(() => {
    if (chromeSigRef.current === chromeSig) return;
    chromeSigRef.current = chromeSig;
    onChromeRef.current?.({ title, footer, dirty });
  });

  return <>
    {showBackToList && <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm sfl-back-list" disabled={busy}
      onClick={() => requestClose("list")}><Glyph name="back" />返回列表</button>}
    {error}
    {picking && projectId ?
      <ReferencePicker data={data} projectId={projectId} busy={busy} submit={submit} onDirty={() => setDirty(true)} onExit={() => setPicking(false)} onChoose={source => {
        setDraft(referenceDraft(source)); setPicking(false); setShared(true); setDirty(true);
      }} /> :
      <form id={formId} className="sfl-stack" autoComplete="off" onSubmit={event => {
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
              // Keep an already typed location; only a pristine new form follows the new kind's hint.
              update({
                kind, account: "",
                ...(!locationEditedRef.current && !item ? { location: "", ...(!titleEditedRef.current ? { title: suggestTitleFromLocation("") } : {}) } : {}),
              });
            }} />
          </div>}
        {draft.ref && <div className="sfl-row"><Badge tone="accent">{sourceLabels[draft.ref.kind]}引用</Badge>
          {mode.type === "reference" && !!draft.ref &&
            <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm" onClick={() => setPicking(true)}>重新选择</button>}
          {item?.refState === "changed" && item.currentLocation && draft.location !== item.currentLocation &&
            <button type="button" className="sf-btn sf-btn-sm" onClick={() => update({ location: item.currentLocation })}>
              换用来源的最新位置
            </button>}
        </div>}
        <div className="sfl-field">
          <div className="sfl-label-row"><label htmlFor={nameId}>名称</label>
            {!!draft.location?.trim() && !draft.ref && <button type="button" className="sf-btn sf-btn-ghost sf-btn-sm sfl-relabel"
              disabled={busy} onClick={event => { event.preventDefault(); titleEditedRef.current = false; update({ title: suggestTitleFromLocation(draft.location ?? "") }); }}>按位置重取名</button>}
          </div>
          <input id={nameId} data-dialog-focus required className="sf-input" value={draft.title} maxLength={120}
            placeholder={credential ? "如发布服务器登录" : "写一个容易找到的名字"}
            onChange={e => {
              const value = e.currentTarget.value;
              // Y5: an emptied title returns to automatic suggestion mode; only a non-blank hand-typed title stays protected.
              titleEditedRef.current = value.trim().length > 0;
              update({ title: value });
            }} />
        </div>
        <label className="sfl-field">{credential ? "服务或登录地址" : "位置"}
          <input className="sf-input" maxLength={1500} spellCheck={false} required={draft.kind !== "credential" && draft.kind !== "note"} value={draft.location ?? ""} readOnly={!!draft.ref}
            placeholder={categories[draft.kind].hint} onChange={e => {
              const nextLocation = e.currentTarget.value;
              locationEditedRef.current = true;
              update({ location: nextLocation, ...(!titleEditedRef.current ? { title: suggestTitleFromLocation(nextLocation) } : {}) });
            }} />
          <small className="sfl-hint">{draft.kind === "note" ? "位置可不填；填入路径后会自动建议上方名称。" : credential ? "填写登录入口或服务地址，保存前可核对上方名称。" : "填入后自动建议上方名称，手动改名后不再自动覆盖。"}</small>
        </label>
        <div className="sfl-fields">
          {credential && <label className="sfl-field">账号
            <input className="sf-input" maxLength={240} autoComplete="off" value={draft.account ?? ""} placeholder="用户名或邮箱（选填）"
              onChange={e => update({ account: e.currentTarget.value })} />
          </label>}
          <label className="sfl-field">环境
            <input className="sf-input" maxLength={80} list={envListId} value={draft.environment ?? ""} placeholder="如测试、生产（选填）"
              onChange={e => update({ environment: e.currentTarget.value })} />
            <datalist id={envListId}>
              <option value="生产" /><option value="测试" /><option value="预发布" /><option value="本地" />
            </datalist>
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
              <p>本项目成员可看；原资料对 AI 隐藏时伙伴仍读不到。</p>
            </div>
          </div>)}
        {credential && !!item?.links.length && <small className="sfl-warning">保存后将更新 {item.links.length} 个引用项目。</small>}
        {inlineFooter && <div className="sfl-row sfl-end sfl-editor-actions">{footer}</div>}
      </form>}
    {discard && <SfDialog layoutKind="confirm" open kind="confirm" size="sm" title="放弃未保存的修改？"
      dismissOnBackdrop={false} onClose={() => setDiscard(null)}
      footer={<>
        <button type="button" className="sf-btn" data-sf-autofocus onClick={() => setDiscard(null)}>继续编辑</button>
        <button type="button" className="sf-btn sf-btn-danger" onClick={() => {
          const intent = discard;
          setDiscard(null);
          if (intent === "close" && closeDialogRef.current) closeDialogRef.current();
          else cancelRef.current();
        }}>{discard === "close" ? "放弃并关闭" : "放弃修改"}</button>
      </>}>
      <p>当前表单有尚未保存的修改，放弃后无法恢复。</p>
    </SfDialog>}
  </>;
}
