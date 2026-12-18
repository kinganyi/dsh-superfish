import type { ReactNode } from "react";
import { Badge, SfConfirmAction, SfInlineEdit, StatusDot } from "../../components/Primitives.tsx";
import type { BotDetailDto, FunctionBriefDto, FunctionDetailDto } from "../../api.ts";
import { FUNCTION_STATUS_META } from "../../i18n-labels.ts";
import { Diver, Insignia, Mark } from "./Mariners.tsx";

export function SearchBar(props: {
  readonly query: string;
  readonly onChange: (v: string) => void;
  readonly label: string;
}): ReactNode {
  return (
    <label className="sf-crew-search">
      <Mark name="search"/>
      <input className="sf-input" type="search" value={props.query} onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.label} aria-label={props.label}/>
    </label>
  );
}

export function Blank({ children, busy }: { readonly children: ReactNode; readonly busy?: boolean }): ReactNode {
  return (
    <div className="sf-crew-blank" role="status" aria-busy={busy}>
      <Mark name={busy ? "sync" : "compass"} size={24}/>
      <div>{children}</div>
    </div>
  );
}

export function CrewTabs<T extends string>(props: {
  readonly value: T;
  readonly onPick: (id: T) => void;
  readonly label: string;
  readonly items: ReadonlyArray<readonly [T, string, (number | null)?, ReactNode?]>;
}): ReactNode {
  return (
    <div className="sf-tabs sf-crew-tabs" role="tablist" aria-label={props.label}
      onKeyDown={(e) => {
        const keys = ["ArrowRight", "ArrowLeft", "Home", "End"];
        if (!keys.includes(e.key)) return;
        const all = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const index = all.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        const target = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1
          : (index + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length;
        e.preventDefault();
        all[target]?.focus();
        all[target]?.click();
      }}>
      {props.items.map(([key, label, count, icon]) => (
        <button key={key} type="button" className="sf-tab" role="tab"
          aria-selected={key === props.value} tabIndex={key === props.value ? 0 : -1}
          onClick={() => props.onPick(key)}>
          {icon}{label}{count !== undefined && <span className="sf-crew-count">{count ?? "–"}</span>}
        </button>
      ))}
    </div>
  );
}

export function BotRow({ bot, selected, onPick }: {
  readonly bot: BotDetailDto;
  readonly selected: boolean;
  readonly onPick: () => void;
}): ReactNode {
  return (
    <button type="button" className="sf-crew-choice" aria-current={selected} onClick={onPick} title={bot.name}>
      <Diver bot={bot}/>
      <span className="sf-crew-fill">
        <strong className="sf-crew-clip">{bot.name}</strong>
        <span className="sf-crew-meta">
          v{bot.activeVersion} · {bot.mountedFunctions.length} 项职能
          {bot.activeWriter && <span>编辑中</span>}
          {bot.avoidFrozen && <span>禁止项已锁定</span>}
          {bot.runtimeNodeId && (
            <span title={`运行位置：远程驻点「${bot.runtimeNodeName || bot.runtimeNodeId}」`}>
              <Badge tone="accent">远程</Badge>
            </span>
          )}
        </span>
      </span>
      {bot.isFlagship && <span className="sf-crew-star" title="默认 BOT" aria-label="默认 BOT"><Mark name="star"/></span>}
    </button>
  );
}

export function SkillRow({ fn, selected, onPick }: {
  readonly fn: FunctionBriefDto;
  readonly selected: boolean;
  readonly onPick: () => void;
}): ReactNode {
  return (
    <button type="button" className="sf-crew-choice" aria-current={selected} onClick={onPick} title={fn.name}>
      <Insignia skill={fn}/>
      <span className="sf-crew-fill">
        <strong className="sf-crew-clip">{fn.name}</strong>
        <span className="sf-crew-meta">
          {fn.level} · v{fn.revision} · {fn.mountedBotCount} 个 BOT
          {fn.failureStreak > 0 && <span className="sf-crew-danger">连续失败 {fn.failureStreak} 次</span>}
        </span>
      </span>
    </button>
  );
}

export function Profile(props: {
  readonly bot: BotDetailDto;
  readonly writerLabel: string;
  readonly onSetFlagship: () => Promise<void>;
  readonly onOpenWriter: () => void;
  readonly onEditAvatar: () => void;
  /** Owner-only rename: global BOT record + active session title linkage (three-factor safe). */
  readonly onRename: (name: string) => Promise<void> | void;
}): ReactNode {
  const { bot } = props;
  const active = bot.status === "active";
  return (
    <div className="sf-crew-profile">
      <button type="button" className="sf-avatar-edit" onClick={props.onEditAvatar}
        title="更换头像" aria-label="更换头像" aria-haspopup="dialog">
        <Diver bot={bot} size={88}/>
        <span><Mark name="edit" size={14}/></span>
      </button>
      <div className="sf-crew-fill">
        <div className="sf-crew-row">
          <h2>
            <SfInlineEdit
              value={bot.name}
              onCommit={(next) => props.onRename(next)}
              style={{ font: "inherit", letterSpacing: "inherit" }}
              title="点击重命名"
            />
          </h2>
          {bot.isFlagship && <Badge tone="accent"><Mark name="star" size={13}/>默认 BOT</Badge>}
          {bot.avoidFrozen && <Badge tone="warn"><Mark name="lock" size={13}/>禁止项已锁定</Badge>}
        </div>
        <div className="sf-crew-meta">
          <StatusDot tone={active ? "ok" : "neutral"}/>{active ? "活跃" : bot.status === "paused" ? "已暂停" : "已退役"}
          <span>·</span> v{bot.activeVersion}
          <span>·</span> {bot.scopeKind === "org" ? "组织" : "项目"} BOT
          {bot.activeWriter && <span>· 由「{props.writerLabel}」编辑中</span>}
        </div>
        <p title={bot.currentVersion?.whenText}>{bot.currentVersion?.whenText || "尚未填写适用场景。"}</p>
      </div>
      <div className="sf-crew-row">
        {!bot.isFlagship && <SfConfirmAction label="设为默认 BOT" confirmLabel="确认切换" onConfirm={props.onSetFlagship}/>}
        <button type="button" className="sf-btn sf-btn-sm" onClick={props.onOpenWriter}>
          <Mark name="lock" size={14}/>编辑权限
        </button>
      </div>
    </div>
  );
}

export function SkillCard(props: {
  readonly fn: FunctionBriefDto;
  readonly equipped: boolean;
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly preview?: string;
  readonly onInspect: () => void;
  readonly onToggle: () => void;
}): ReactNode {
  const { fn, equipped } = props;
  const status = FUNCTION_STATUS_META[fn.status];
  const summary = props.preview || fn.summary;
  return (
    <div className="sf-crew-skill" data-equipped={equipped}>
      <Insignia skill={fn}/>
      <div className="sf-crew-fill">
        <div className="sf-crew-row">
          <button className="sf-crew-link" type="button" onClick={props.onInspect} title="查看职能详情">
            {fn.name}
          </button>
          <Badge tone={status?.tone}>{status?.label ?? "未知"}</Badge>
          <span className="sf-crew-meta">{fn.level} · v{fn.revision}</span>
          {fn.unmountCount > 0 && <Badge tone="warn">已移除 {fn.unmountCount} 次</Badge>}
        </div>
        {summary && <p title={summary}>{summary}</p>}
      </div>
      <div className="sf-crew-row">
        {equipped && <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={props.onInspect}>
          查看详情<Mark name="arrow" size={14}/>
        </button>}
        <button type="button" className="sf-btn sf-btn-sm" disabled={props.disabled}
          aria-label={(equipped ? "移除 " : "添加 ") + fn.name} onClick={props.onToggle}>
          {!equipped && <Mark name="plus" size={14}/>}
          {props.busy ? "处理中…" : equipped ? "移除" : "添加"}
        </button>
      </div>
    </div>
  );
}

export function SkillHeader(props: {
  readonly fn: FunctionDetailDto;
  readonly brief: FunctionBriefDto | null;
  readonly onStatus: (status: "review" | "published") => Promise<void>;
  readonly onExport: () => void;
}): ReactNode {
  const { fn, brief } = props;
  const status = FUNCTION_STATUS_META[fn.status];
  const online = fn.status === "published";
  return (
    <div className="sf-crew-skill-head">
      <div className="sf-crew-row sf-crew-apart">
        <div className="sf-crew-row">
          <Insignia skill={fn}/><h2>{fn.name}</h2>
          <Badge tone={status?.tone}>{status?.label ?? "未知"}</Badge>
          <span className="sf-crew-meta">{fn.level} · v{fn.revision}</span>
          {fn.failureStreak > 0 && <Badge tone="danger">连续失败 {fn.failureStreak} 次</Badge>}
        </div>
        <div className="sf-crew-row">
          <button type="button" className="sf-btn sf-btn-sm" onClick={props.onExport}>导出职能</button>
          <SfConfirmAction label={online ? "退回审阅" : fn.status === "blocked" ? "恢复发布" : "发布"}
            confirmLabel={online ? "确认退回" : "确认发布"} onConfirm={() => props.onStatus(online ? "review" : "published")}/>
        </div>
      </div>
      <p>{fn.summary}</p>
      {fn.blockedReason && <div className="sf-crew-danger" role="alert">已自动暂停 · {fn.blockedReason}</div>}
      {fn.status === "blocked" && <span className="sf-crew-meta">恢复前可在「版本修订」检查校验结果或补充测试记录。</span>}
      {brief && (
        <div className="sf-crew-metrics">
          <div><strong>{brief.mountedBotCount}</strong>当前使用 · 累计 {brief.totalMountedEver}</div>
          <div><strong>{brief.executionCount}</strong>执行次数</div>
          <div><strong>{brief.executionCount > 0 ? Math.round(brief.successCount / brief.executionCount * 100) + "%" : "—"}</strong>成功率</div>
          <div><strong>{brief.unmountCount}</strong>主动移除</div>
        </div>
      )}
    </div>
  );
}
