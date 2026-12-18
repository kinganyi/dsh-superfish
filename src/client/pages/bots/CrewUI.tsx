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
          {bot.activeWriter && <span>持锁</span>}
          {bot.avoidFrozen && <span>已冻结</span>}
          {bot.runtimeNodeId && (
            <span title={`运行位置：远程驻点「${bot.runtimeNodeName || bot.runtimeNodeId}」`}>
              <Badge tone="accent">远程</Badge>
            </span>
          )}
        </span>
      </span>
      {bot.isFlagship && <span className="sf-crew-star" title="默认主脑" aria-label="默认主脑"><Mark name="star"/></span>}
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
          {fn.level} · v{fn.revision} · {fn.mountedBotCount} 个角色
          {fn.failureStreak > 0 && <span className="sf-crew-danger">连败 {fn.failureStreak}</span>}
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
              title="点击改名（Owner 专属；全局生效：所有项目花名册/@提及同步更新，该 BOT 活跃会话标题中的旧名会自动替换为新名）"
            />
          </h2>
          {bot.isFlagship && <Badge tone="accent"><Mark name="star" size={13}/>默认主脑</Badge>}
          {bot.avoidFrozen && <Badge tone="warn"><Mark name="lock" size={13}/>红线冻结</Badge>}
        </div>
        <div className="sf-crew-meta">
          <StatusDot tone={active ? "ok" : "neutral"}/>{active ? "活跃" : bot.status === "paused" ? "已暂停" : "已退役"}
          <span>·</span> v{bot.activeVersion}
          <span>·</span> {bot.scopeKind === "org" ? "组织" : "项目"}角色
          {bot.activeWriter && <span>· 写权由「{props.writerLabel}」持有</span>}
        </div>
        <p title={bot.currentVersion?.whenText}>{bot.currentVersion?.whenText || "在人格契约中填写该角色的适用场景。"}</p>
      </div>
      <div className="sf-crew-row">
        {!bot.isFlagship && <SfConfirmAction label="设为默认主脑" confirmLabel="确认切换" onConfirm={props.onSetFlagship}/>}
        <button type="button" className="sf-btn sf-btn-sm" onClick={props.onOpenWriter}>
          <Mark name="lock" size={14}/>写权管理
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
          <button className="sf-crew-link" type="button" onClick={props.onInspect} title="在工坊查看职能">
            {fn.name}
          </button>
          <Badge tone={status?.tone}>{status?.label ?? fn.status}</Badge>
          <span className="sf-crew-meta">{fn.level} · v{fn.revision}</span>
          {fn.unmountCount > 0 && <Badge tone="warn">卸载过 {fn.unmountCount} 次</Badge>}
        </div>
        {summary && <p title={summary}>{summary}</p>}
      </div>
      <div className="sf-crew-row">
        {equipped && <button type="button" className="sf-btn sf-btn-sm sf-btn-ghost" onClick={props.onInspect}>
          去工坊<Mark name="arrow" size={14}/>
        </button>}
        <button type="button" className="sf-btn sf-btn-sm" disabled={props.disabled}
          aria-label={(equipped ? "卸载 " : "挂载 ") + fn.name} onClick={props.onToggle}>
          {!equipped && <Mark name="plus" size={14}/>}
          {props.busy ? "同步中…" : equipped ? "卸载" : "挂载"}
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
          <Badge tone={status?.tone}>{status?.label ?? fn.status}</Badge>
          <span className="sf-crew-meta">{fn.level} · v{fn.revision}</span>
          {fn.failureStreak > 0 && <Badge tone="danger">连败 {fn.failureStreak}</Badge>}
        </div>
        <div className="sf-crew-row">
          <button type="button" className="sf-btn sf-btn-sm" onClick={props.onExport}>导出技能包</button>
          <SfConfirmAction label={online ? "退回审阅" : fn.status === "blocked" ? "解除熔断并上线" : "发布上线"}
            confirmLabel={online ? "确认退回" : "确认上线"} onConfirm={() => props.onStatus(online ? "review" : "published")}/>
        </div>
      </div>
      <p>{fn.summary}</p>
      {fn.blockedReason && <div className="sf-crew-danger" role="alert">连续失败自动熔断 · {fn.blockedReason}</div>}
      {fn.status === "blocked" && <span className="sf-crew-meta">解除熔断时服务器会重新检查准入条件，可在「版本修订」核对证据或记录实测结果。</span>}
      {brief && (
        <div className="sf-crew-metrics">
          <div><strong>{brief.mountedBotCount}</strong>当前挂载 · 累计 {brief.totalMountedEver}</div>
          <div><strong>{brief.executionCount}</strong>实战次数</div>
          <div><strong>{brief.executionCount > 0 ? Math.round(brief.successCount / brief.executionCount * 100) + "%" : "—"}</strong>成功率</div>
          <div><strong>{brief.unmountCount}</strong>主动卸载</div>
        </div>
      )}
    </div>
  );
}
