import { createContext, useId, useState, type KeyboardEvent } from "react";

/** 当前壳内激活的一级页签 id；在 Provider 内被 FiveShellEvolutionPage / FiveShellSettingsPage 消费做后台轮询门控。 */
export const ShellActiveTabContext = createContext<string | null>(null);
import type { StageN1ShellProps } from "../../../shared/stage-n1-contracts.ts";

type Tab = NonNullable<StageN1ShellProps["initialTab"]>;
const tabs = [
  { id: "project", label: "项目", full: "项目跟进" },
  { id: "knowledge", label: "记忆", full: "知识记忆" },
  { id: "bot", label: "BOT", full: "BOT职能" },
  { id: "evolution", label: "进化", full: "系统进化" },
  { id: "settings", label: "设置", full: "设置" },
] as const;

const styles = `
.n1-shell {
  --n1-ink: var(--dsw-alias-text-primary, var(--sf-ink, light-dark(#162e38, #edf5f7)));
  --n1-accent: var(--dsw-alias-text-accent, light-dark(#006866, #89ede0));
  display: flex; flex-direction: column; container: n1-shell / inline-size;
  width: 100%; height: 100%; min-width: 0; min-height: 0;
  background: var(--dsw-alias-background-base, var(--sf-surface, light-dark(#fff, #15262d)));
  color: var(--n1-ink); font: 400 16px/1.5 var(--sf-font-sans, var(--dsh-font-family-text, system-ui, sans-serif));
}
[data-ds-dark-theme] .n1-shell, [data-theme="dark"] .n1-shell { color-scheme: dark }
[data-theme="light"] .n1-shell { color-scheme: light }
.n1-shell-bar {
  flex: none; display: flex; align-items: center; flex-wrap: wrap; gap: 0 32px; padding: 0 24px;
  border-bottom: 1px solid var(--dsw-alias-border-default, var(--sf-border, light-dark(#dce6e9, #364a52)));
}
.n1-shell-brand { font-size: 20px; font-weight: 700; letter-spacing: -.03em; line-height: 2 }
.n1-shell-tabs { display: flex; gap: 8px; max-width: 100% }
.n1-shell-tab {
  position: relative; padding: 0 16px; min-height: 48px; border: 0; border-radius: 0; cursor: pointer;
  font: inherit; font-weight: 500; white-space: nowrap; background: none;
  color: var(--dsw-alias-text-secondary, var(--sf-ink-2, light-dark(#506570, #bfd0d7)));
}
.n1-shell-tab:hover { background: var(--dsw-alias-background-hover, light-dark(#eff6f6, #203a42)) }
.n1-shell-tab:active { background: light-dark(#e0f2ef, #244949) }
.n1-shell-tab:focus-visible { outline: 2px solid var(--n1-accent); outline-offset: -4px }
.n1-shell-tab[aria-selected=true] { color: var(--n1-accent); font-weight: 700 }
.n1-shell-tab::after {
  content: ''; position: absolute; inset: auto 12px 0; border-bottom: 3px solid currentColor;
  transform: scaleX(0); transform-origin: center;
}
.n1-shell-tab[aria-selected=true]::after { transform: scaleX(1) }
@media (prefers-reduced-motion: no-preference) {
  .n1-shell-tab { transition: background-color 120ms ease-out, color 120ms ease-out }
  .n1-shell-tab::after { transition: transform 180ms ease-out }
}
.n1-shell-panel { flex: 1; min-height: 0; min-width: 0; overflow: auto }
.n1-shell-panel[hidden] { display: none }
@container n1-shell (width < 560px) {
  .n1-shell-bar { padding-inline: 12px }
  .n1-shell-tabs { width: 100%; overflow-x: auto }
  .n1-shell-tab { flex: 1; padding-inline: 4px }
}
`;

export function StageN1Shell(props: StageN1ShellProps) {
  const { ProjectPage, KnowledgePage, BotPage } = props.pages;
  const prefix = useId();
  const [active, setActive] = useState<Tab>(props.initialTab ?? "project");
  const [visited, setVisited] = useState<readonly Tab[]>([active]);

  function select(id: Tab) {
    setActive(id);
    setVisited(previous => previous.includes(id) ? previous : [...previous, id]);
    try {
      if (typeof window !== "undefined" && window.location && typeof window.history?.replaceState === "function") {
        const url = new URL(window.location.href);
        if (url.searchParams.get("tab") !== id) {
          url.searchParams.set("tab", id);
          window.history.replaceState(null, "", url.toString());
        }
      }
    } catch { /* URL sync must never break tab switching */ }
  }

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next: number;
    switch (event.key) {
      case "ArrowRight": next = (index + 1) % tabs.length; break;
      case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
      case "Home": next = 0; break;
      case "End": next = tabs.length - 1; break;
      default: return;
    }
    event.preventDefault();
    const id = tabs[next].id;
    select(id);
    event.currentTarget.ownerDocument.getElementById(`${prefix}-tab-${id}`)?.focus();
  }

  const pages = {
    project: <ProjectPage client={props.projectClient} openSession={props.openSession} />,
    knowledge: <KnowledgePage client={props.knowledgeClient} openSession={props.openSession} />,
    bot: <BotPage client={props.botClient} openSession={props.openSession} />,
    evolution: props.evolutionPage ?? null,
    settings: props.settingsPage ?? null,
  };

  return <div className="n1-shell">
    <style>{styles}</style>
    <header className="n1-shell-bar">
      <button type="button" className="n1-shell-brand" title="点击唤醒超级肥鱼（本体主页彩蛋）" aria-label="唤醒超级肥鱼" onClick={props.onOpenSelfHome} style={{ background: "none", border: 0, padding: 0, cursor: props.onOpenSelfHome ? "pointer" : "default", fontFamily: "inherit", fontSize: 20, color: "inherit" }}>SuperFish</button>
      <div role="tablist" aria-label="页面" className="n1-shell-tabs">
        {tabs.map(({ id, label, full }, index) => <button
          key={id} type="button" className="n1-shell-tab" role="tab" title={full} id={`${prefix}-tab-${id}`}
          aria-controls={`${prefix}-panel-${id}`} aria-selected={active === id}
          tabIndex={active === id ? 0 : -1} onClick={() => select(id)} onKeyDown={event => navigate(event, index)}
        >{label}</button>)}
      </div>
    </header>
    <ShellActiveTabContext.Provider value={active}>
      {tabs.map(({ id }) => <div key={id} role="tabpanel" className="n1-shell-panel" id={`${prefix}-panel-${id}`}
        aria-labelledby={`${prefix}-tab-${id}`} hidden={active !== id} tabIndex={0}>
        {visited.includes(id) && pages[id]}
      </div>)}
    </ShellActiveTabContext.Provider>
  </div>;
}

export default StageN1Shell;
