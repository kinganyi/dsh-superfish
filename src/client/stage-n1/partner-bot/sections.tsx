import { Plate } from "../../atelier/Print.tsx";
import { useEffect, useId, useRef, useState } from "react";
import { SESSION_STATUS_META } from "../../i18n-labels.ts";
import { AvatarPicker } from "../../pages/bots/AvatarPicker.tsx";
import { DiverPortrait } from "../../pages/bots/Mariners.tsx";
import { readAvatar, saveAvatar, useAvatar } from "../../pages/bots/avatar.ts";
import { SfDialog } from "../../components/ui/SfDialog.tsx";
import { SfLoading } from "../../components/SfLoading.tsx";
import { useSuperfishNavigator } from "../../platform/navigator.ts";

import type { N1BotDetail, N1BotMemoryItem, N1BotSkillItem, StageN1BotPageProps } from "../../../shared/stage-n1-contracts.ts";

const iconPaths = {
  add: "M5 12H19M12 5V19",
  search: "M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21",
  person: "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 6 0 0 1 16 0",
  edit: "M4 20l1-5L16.5 3.5a2.83 2.83 0 0 1 4 4L9 19l-5 1Zm10-14 4 4M14 20h7",
  skills: "m12 3 9 5-9 5-9-5 9-5ZM3 12l9 5 9-5M3 16l9 5 9-5",
  memory: "M12 6C9 4 6 4 2.5 5v14C6 18 9 18 12 20c3-2 6-2 9.5-1V5C18 4 15 4 12 6Zm0 0v14",
  chats: "M7 18l-4 3V6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H7Zm0-9h10M7 13h6",
  arrow: "M6 18 18 6M7 6h11v11",
};

export function Icon({ name }: { name: keyof typeof iconPaths }) {
  return <svg aria-hidden="true" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={iconPaths[name]} /></svg>;
}

type PortraitSource = Pick<N1BotDetail, "name" | "botId">;

function avatarIdentity(bot: PortraitSource) {
  return { botId: bot.botId, name: bot.name, isFlagship: bot.name === "超级肥鱼" };
}

export function Avatar({ bot }: { bot: PortraitSource }) {
  const local = useAvatar(bot.botId);
  return <span className="n1b-avatar">
    <DiverPortrait bot={avatarIdentity(bot)} avatar={local} size={148} />
  </span>;
}

function PortraitEditor({ bot, close }: { bot: PortraitSource; close: () => void }) {
  const [choice, setChoice] = useState(() => readAvatar(bot.botId));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>();
  return <SfDialog layoutKind="picker" open className="n1b-modal" title="更换头像" width={650} onClose={close}
    footer={<>
      <button type="button" className="sf-btn" onClick={close}>取消</button>
      <button type="button" className="sf-btn sf-btn-primary" disabled={busy} onClick={() => {
        const issue = saveAvatar(bot.botId, choice);
        if (issue) setError(issue);
        else close();
      }}>保存头像</button>
    </>}>
    <AvatarPicker bot={avatarIdentity(bot)} value={choice} busy={busy} onBusy={setBusy}
      onChange={value => { setError(null); setChoice(value); }} />
    {error && <p role="alert">{error}</p>}
  </SfDialog>;
}

export type ProfileDraft = Pick<N1BotDetail, "name" | "bio">;

export function Identity({ bot, draft, disabled, saving, change, save }: {
  bot: N1BotDetail; draft?: ProfileDraft; disabled: boolean; saving: boolean;
  change: (next?: ProfileDraft) => void; save: (input: ProfileDraft) => Promise<void>;
}) {
  const [failed, setFailed] = useState(false);
  const [editingPortrait, setEditingPortrait] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const nameField = useRef<HTMLInputElement>(null);
  const editing = !!draft;
  const wasEditing = useRef(editing);
  useEffect(() => {
    if (editing && !wasEditing.current) nameField.current?.focus();
    if (!editing && wasEditing.current && !disabled) editButton.current?.focus();
    if (editing || !disabled) wasEditing.current = editing;
  }, [editing, disabled]);
  const start = () => { setFailed(false); change({ name: bot.name, bio: bot.bio }); };
  const cancel = () => { if (!saving) change(); };
  return <section className="crew-identity" aria-label="它是谁">

    <button type="button" className="crew-portrait sf-btn sf-btn-sm" title="更换头像" aria-label="更换头像" disabled={saving}
      onClick={() => setEditingPortrait(true)}>
      <Icon name="edit" />更换头像
    </button>
    {editingPortrait && <PortraitEditor bot={bot} close={() => setEditingPortrait(false)} />}
    {draft ? <form className="crew-editor" data-sf-local-escape="" aria-label="编辑资料" onKeyDown={event => {
      if (event.key === "Escape" && !event.nativeEvent.isComposing) { event.stopPropagation(); cancel(); }
    }} onSubmit={async event => {
      event.preventDefault();
      if (disabled || !draft.name.trim()) return;
      setFailed(false);
      try { await save({ name: draft.name.trim(), bio: draft.bio }); }
      catch { setFailed(true); }
    }}>
      <label>名字<input ref={nameField} required value={draft.name} disabled={saving} aria-invalid={!draft.name.trim()}
        onChange={e => change({ ...draft, name: e.currentTarget.value })} /></label>
      <label>简介<textarea rows={2} value={draft.bio} disabled={saving}
        onChange={e => change({ ...draft, bio: e.currentTarget.value })} /></label>
      <div className="n1b-actions">
        {!draft.name.trim() ? <span role="alert">请填写名字</span> : failed && <span role="alert">资料未保存，请重试</span>}
        <button type="button" className="sf-btn" disabled={saving} onClick={cancel}>取消</button>
        <button type="submit" className="n1b-save sf-btn sf-btn-primary" disabled={disabled || !draft.name.trim()}>{saving ? <SfLoading variant="compact" label="保存中…" /> : "保存"}</button>
      </div>
    </form> : <>
      <div className="crew-profile">
        <h2><button type="button" className="sf-btn sf-btn-ghost" title="编辑名字和简介" disabled={disabled} onClick={start}>{bot.name}</button></h2>
        {bot.tagline && bot.tagline !== bot.name && bot.tagline !== bot.bio && <p className="crew-tagline">{bot.tagline}</p>}
        {bot.activeSessions.length > 0 && <p className="crew-appointment">{[...new Set(bot.activeSessions.map(s=>[s.projectName, s.roleTitle].filter(Boolean).join(" · ")).filter(Boolean))].slice(0,3).join("　/　")}</p>}
        <p className="crew-bio" data-expanded={expanded}>{bot.bio || "还没有简介"}</p>
        <div className="crew-profile-actions">
          <button data-sf-cap="bot.profile.edit" className="crew-edit sf-btn sf-btn-sm" ref={editButton} type="button" onClick={start} disabled={disabled}>
            <Icon name="edit" />编辑资料
          </button>
          {(bot.bio.length > 90 || bot.bio.split("\n").length > 3) &&
            <button type="button" className="sf-btn sf-btn-sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "收起简介" : "展开简介"}</button>}
        </div>
      </div>
    </>}
  </section>;
}

export function Skills({ skills }: { skills: N1BotSkillItem[] }) {
  return <section className="n1b-skills" aria-label="职能">
    <h3><Icon name="skills" />它会什么<span className="n1b-count">{skills.length}</span></h3>
    {skills.length ? <div className="n1b-skills-index">
      {skills.map(skill => <article key={skill.skillId} className="n1b-skill">
        <div className="n1b-skill-mark" aria-hidden="true"><Icon name="skills" /></div>
        <h4>{skill.title}</h4>
        <div className="n1b-meta">
          <span className="n1b-version">{skill.version || "未标注版本"}</span>
          <span className="n1b-status" data-active={skill.enabled}>{skill.enabled ? "已启用" : "未启用"}</span>
        </div>
        <p>{skill.summary || "暂无职能说明"}</p>
      </article>)}
    </div> : <p className="n1b-empty">还没有为这位伙伴添加职能。</p>}
  </section>;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function UpdatedAt({ value }: { value: string }) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? <span>{value || "更新时间未知"}</span> :
    <time dateTime={value} title={value}>更新于 {dateFormat.format(date)}</time>;
}

export function MemoryPanel({ bot, disabled, forgetting, forget }: {
  bot: N1BotDetail; disabled: boolean; forgetting: boolean;
  forget: (memory: N1BotMemoryItem) => Promise<void>;
}) {
  const prefix = useId();
  const [project, setProject] = useState(false);
  const [confirm, setConfirm] = useState<string>();
  const [failed, setFailed] = useState(false);
  const tabs = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (confirm === undefined && returnTo.current) {
      (returnTo.current.isConnected ? returnTo.current.querySelector("button") : pane.current)?.focus();
      returnTo.current = null;
    }
  }, [confirm]);
  const entries = project ? bot.projectMemories : bot.longTermMemories;
  const tab = project ? 1 : 0;
  function choose(index: number) {
    if (forgetting) return;
    returnTo.current = null;
    setProject(index === 1);
    setConfirm(undefined);
    tabs.current?.querySelectorAll("button")[index]?.focus();
  }
  return <section className="n1b-memories" aria-label="记忆">
    <h3><Icon name="memory" />它记得什么</h3>
    <div className="n1b-tabs" ref={tabs} role="tablist" aria-label="记忆范围" onKeyDown={event => {
      if (!["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return;
      event.preventDefault();
      choose(event.key === "Home" ? 0 : event.key === "End" ? 1 : 1 - tab);
    }}>
      {[`自身长期记忆（${bot.longTermMemories.length}）`, `项目共享记忆（${bot.projectMemories.length}）`].map((label, index) =>
        <button key={index} type="button" className="sf-btn sf-btn-sm sf-btn-ghost" role="tab" id={`${prefix}-${index}`} aria-selected={index === tab}
          aria-controls={`${prefix}-panel`} tabIndex={index === tab ? 0 : -1} disabled={forgetting}
          onClick={() => choose(index)}>{label}</button>)}
    </div>
    <div key={tab} ref={pane} className="n1b-scroll" role="tabpanel" id={`${prefix}-panel`} aria-labelledby={`${prefix}-${tab}`} tabIndex={0}>
      {!entries.length && <p className="n1b-empty">{project ? "目前没有项目共享记忆。" : "这位伙伴还没有长期记忆。"}</p>}
      {entries.map(item => <article className="n1b-entry" key={item.id}>
        <div className="n1b-meta">
          <strong>{item.kindLabel}</strong>
          {project && <span className="n1b-scope">{item.scopeLabel || "项目未命名"}</span>}
          {item.pinned && <span>已置顶</span>}
        </div>
        <p>{item.body}</p>
        <div className="n1b-foot">
          <UpdatedAt value={item.updatedAt} />
          {confirm !== item.id && <button type="button" className="sf-btn sf-btn-sm" disabled={disabled} onClick={event => {
            returnTo.current = event.currentTarget.closest("article");
            setFailed(false); setConfirm(item.id);
          }}>遗忘</button>}
        </div>
        {confirm === item.id && <div role="group" aria-label="确认遗忘" className="n1b-confirm" onKeyDown={event => {
          if (event.key === "Escape" && !forgetting) { event.stopPropagation(); setConfirm(undefined); }
        }}>
          <p>{project ? `这是${item.scopeLabel ? `「${item.scopeLabel}」的` : ""}共享记忆。遗忘后，项目里的其他伙伴也无法再使用它。` : "遗忘后，这位伙伴将不再使用这条记忆。"}</p>
          <div className="n1b-actions">
            {failed && <span role="alert">未能遗忘，请重试</span>}
            <button type="button" className="sf-btn" autoFocus disabled={forgetting} onClick={() => setConfirm(undefined)}>取消</button>
            <button type="button" disabled={disabled} className="sf-btn sf-btn-danger" onClick={async () => {
              setFailed(false);
              try { await forget(item); setConfirm(undefined); }
              catch { setFailed(true); }
            }}>{forgetting ? <SfLoading variant="compact" label="正在遗忘…" /> : "确认遗忘"}</button>
          </div>
        </div>}
      </article>)}
    </div>
  </section>;
}

export function Sessions({ sessions, openSession, botId, onCloseBot }: {
  sessions: N1BotDetail["activeSessions"]; openSession: StageN1BotPageProps["openSession"];
  botId?: string; onCloseBot?: () => void;
}) {
  const navigate = useSuperfishNavigator();
  const [failed, setFailed] = useState<string>();
  const [needle, setNeedle] = useState("");
  const query = needle.trim().toLowerCase();
  const matching = sessions.filter(item => [item.projectName, item.sessionTitle, item.roleTitle]
    .some(value => value?.toLowerCase().includes(query)) || !query);
  const goAssign = () => {
    onCloseBot?.();
    navigate.navigate({ type: "project", key: "", view: "sessions", botId: botId ?? "" });
  };
  return <section className="n1b-sessions" aria-label="会话">
    <h3><Icon name="chats" />它在哪些会话工作<span className="n1b-count">{sessions.length}</span></h3>
    {(sessions.length > 5 || !!needle) && <label className="n1b-search">
      <Icon name="search" /><input aria-label="筛选参与的会话" placeholder="查找项目、会话或角色" type="search"
        value={needle} onChange={event => setNeedle(event.currentTarget.value)} />
    </label>}
    {!sessions.length ? <div className="fn-quiet"><Plate subject="sail" size={48}/><strong>还没有参与会话</strong><p>在项目中打开「项目会话」，为新会话或已有会话选择这位伙伴。</p>
      <button type="button" className="sf-btn sf-btn-primary" onClick={goAssign}>前往项目会话分配伙伴</button></div> :
      <div className="n1b-log">
        {!matching.length && <p className="n1b-empty">没有匹配的会话<button type="button" className="sf-btn sf-btn-sm" onClick={() => setNeedle("")}>清空筛选</button></p>}
        {matching.map(item => {
          const id = item.hostSessionId?.trim();
          const status = SESSION_STATUS_META[item.status];
          return <article className="n1b-session" key={item.sessionUid}>
            <div>
              <h4>{item.sessionTitle || "未命名会话"}</h4>
              <div className="n1b-meta">
                <span>{item.projectName || "未关联项目"}</span>
                {item.roleTitle && <span>{item.roleTitle}</span>}
                <span className="n1b-status" data-active={status?.tone === "ok"}>{status?.label || item.status || "状态未知"}</span>
              </div>
            </div>
            <div className="n1b-open">
              <button type="button" className="sf-btn sf-btn-sm sf-btn-primary" disabled={!id} onClick={async () => {
                if (!id) return;
                setFailed(undefined);
                try { await openSession(id); } catch { setFailed(item.sessionUid); }
              }}>打开对话<Icon name="arrow" /></button>
              {!id && <span>未关联原生对话</span>}
              {failed === item.sessionUid && <span role="alert">未能打开，请重试</span>}
            </div>
          </article>;
        })}
      </div>}
  </section>;
}
