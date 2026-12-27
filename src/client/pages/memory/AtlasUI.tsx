import { type KeyboardEvent, type ReactNode, useEffect, useRef } from "react";
import { isImeComposing } from "../../utils/keyboard.ts";

const paths = {
  vault: "M12 6C9 4 5 3.5 2 5v14c3-1.5 7-1 10 1 3-2 7-2.5 10-1V5c-3-1.5-7-1-10 1Zm0 0v14",
  memories: "M4 10a8 8 0 1 1 9 10h-3l-6 2 1.2-6.1A8 8 0 0 1 4 10ZM8 10h8M8 14h5",
  graph: "M12 7a2.5 2.5 0 1 0 0-5 2.5 2.5 0 1 0 0 5ZM5 21a3 3 0 1 0 0-6 3 3 0 1 0 0 6Zm14 0a3 3 0 1 0 0-6 3 3 0 1 0 0 6ZM11 7l-5 8m7-8 5 8M8 18h8",
  ops: "M6 5H3v16h18V5h-3M8 3h8v5H8zm0 11 3 3 5-5",
  doc: "M5 2h9l5 5v15H5zM14 2v6h5m-10 4h6m-6 4h5",
  search: "M18 10.5A7.5 7.5 0 1 0 3 10.5a7.5 7.5 0 0 0 15 0ZM16 16l5.5 5.5",
  privacy: "M6 10h12v10H6zM8 10V7a4 4 0 0 1 8 0v3m-4 4v2",
  close: "M6 6l12 12M18 6 6 18",
  link: "M10 13a5 5 0 0 1 0-7l2-2a5 5 0 0 1 7 7l-1.5 1.5m-7.5-2a5 5 0 0 1 0 7l-2 2a5 5 0 0 1-7-7L3 11",
  add: "M12 5v14M5 12h14",
  input: "M12 4v11m-5-5 5 5 5-5M4 15v5h16v-5",
  back: "M10 5l-7 7 7 7M3 12h18",
  expand: "M8 4H4v4m12-4h4v4M4 16v4h4m8 0h4v-4",
  shrink: "M8 4v4H4m12-4v4h4M4 16h4v4m8 0v-4h4",
  disk: "M3 13h18v7H3zm0 0 3-9h12l3 9M7 16h1m3 0h1",
  wind: "M3 7h10a2.5 2.5 0 1 0-2.5-2.5M2 12h17a2.5 2.5 0 1 0-2.5-2.5M4 17h8a2.5 2.5 0 1 1-2.5 2.5",
  trash: "M4 7h16M9 7V4h6v3m-8 0 1 14h8l1-14M10 11v6m4-6v6",
};

export function AtlasIcon({ name, size = 16 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name]} />
    </svg>
  );
}

export function Pending({ label }: { label: string }) {
  return <div role="status" className="atlas-pending">{label}<i /><i /><i /></div>;
}

export function Blank({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="atlas-blank">
      <AtlasIcon name="wind" size={30} />
      <strong>{title}</strong>
      {children}
    </div>
  );
}

export function QueryField(props: { label: string; value: string; onChange: (text: string) => void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="atlas-query">
      <AtlasIcon name="search" />
      <input ref={input} aria-label={props.label} className="sf-input" value={props.value}
        placeholder={props.label} onChange={(e) => props.onChange(e.target.value)} />
      {props.value && (
        <button type="button" className="atlas-icon" aria-label="清空搜索"
          onClick={() => { props.onChange(""); input.current?.focus(); }}>
          <AtlasIcon name="close" />
        </button>
      )}
    </div>
  );
}

/** Arrow keys traverse visible rows. Enter or Space opens the focused item. */
function listKeys(e: KeyboardEvent<HTMLDivElement>) {
  if (isImeComposing(e) || !["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not([disabled])"));
  const index = rows.indexOf(e.target as HTMLButtonElement);
  if (index < 0) return;
  e.preventDefault();
  const target = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
    : index + (e.key === "ArrowUp" ? -1 : 1);
  rows[target]?.focus();
}

export function IndexList(props: { selection: string; label: string; children: ReactNode }) {
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = list.current;
    const row = el?.querySelector<HTMLButtonElement>("[aria-current='true']");
    if (!row || !el) return;
    const bounds = el.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom) {
      el.scrollTop += rect.top - bounds.top - bounds.height / 3;
    }
  }, [props.selection]);
  return (
    <div className="atlas-list" ref={list} onKeyDown={listKeys}
      role="group" aria-label={props.label}>
      {props.children}
    </div>
  );
}

export function ReaderActions(props: {
  aiVisible: boolean;
  busy: boolean;
  focus: boolean;
  onFocus: () => void;
  onTogglePrivacy: () => void;
  onInspect: () => void;
  /** v3.1: owner moves the document (real file + version history) into the vault trash. */
  onTrash?: () => void;
  trashBusy?: boolean;
}) {
  const label = props.focus ? "显示目录" : "专注阅读";
  return (
    <div className="atlas-row">
      <button className="sf-btn sf-btn-sm" type="button" onClick={props.onTogglePrivacy}
        disabled={props.busy} title={props.aiVisible ? "隐藏后 AI 将无法读取" : "开放后允许 AI 读取"}>
        {props.busy ? "更新中…" : props.aiVisible ? "对 AI 隐藏" : "对 AI 开放"}
      </button>
      <button className="sf-btn sf-btn-sm sf-btn-soft" type="button" onClick={props.onInspect}>
        <AtlasIcon name="graph" /> 查看来源
      </button>
      {props.onTrash && (
        <button className="sf-btn sf-btn-sm sf-btn-ghost" type="button" onClick={props.onTrash}
          disabled={props.busy || props.trashBusy === true}>
          <AtlasIcon name="trash" /> 移入回收站
        </button>
      )}
      <button data-sf-cap="library.m14.focus-read" type="button" className="atlas-icon" title={label} aria-label={label}
        aria-pressed={props.focus} onClick={props.onFocus}>
        <AtlasIcon name={props.focus ? "shrink" : "expand"} />
      </button>
    </div>
  );
}
