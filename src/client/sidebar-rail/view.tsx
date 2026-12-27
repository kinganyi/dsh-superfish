/** SidebarRailView: one-line scope bar (项目名 / 会话名 ▾ — 伙伴), four tabs, partner details. */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { RailSessionOption } from "./client.ts";
import { InboxPane } from "./tabs-inbox-materials.tsx";
import { MaterialsPane } from "./materials-workbench.tsx";
import { OutcomesPane } from "./tabs-outcomes.tsx";
import { NotesPane } from "./notes-pane.tsx";
import { BasketBar } from "./basket.tsx";
import { stateCounts } from "../library-core/view.ts";
import { useLibraryCoreState } from "../library-core/react.ts";

export interface SidebarRailViewProps {
  store: SidebarRailStore;
  /** Host session id (DSH slot sessionId) used once to resolve into a rail sessionUid. */
  sessionCandidate?: string | null;
  insertDraft?: (text: string) => void;
  /** 已绑定项目会话的可选列表读取器（applySidebarRail 缺省注入真实接口；单测可直接注入）。 */
  listSessionOptions?: () => Promise<RailSessionOption[]>;
}

export const RAIL_TABS: Array<{ key: SidebarRailState["viewTab"]; label: string }> = [
  { key: "materials", label: "资料" }, { key: "notes", label: "便签" },
  { key: "outcomes", label: "成果" }, { key: "inbox", label: "待办" },
];
const TABS = RAIL_TABS;

function sessionOptionLabel(option: RailSessionOption): string {
  return `${option.projectName} · ${option.title || "未命名会话"}${option.botName ? `（${option.botName}）` : ""}`;
}

/** Unbound session gate: a clear "选择已绑定会话" dropdown + button (keeps the manual UID fallback). */
function SessionGate({ store, state, listSessionOptions }: {
  store: SidebarRailStore; state: SidebarRailState; listSessionOptions?: () => Promise<RailSessionOption[]>;
}) {
  const [value, setValue] = useState("");
  const [selectedUid, setSelectedUid] = useState("");
  const [options, setOptions] = useState<RailSessionOption[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(false);
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    if (!listSessionOptions) return;
    let active = true;
    setOptionsLoading(true);
    setOptionsError(null);
    void listSessionOptions().then(
      rows => { if (!active) return; setOptions(Array.isArray(rows) ? rows : []); setOptionsLoading(false); },
      (error: unknown) => { if (!active) return; setOptionsLoading(false);
        setOptionsError(error instanceof Error && error.message ? error.message : "读取可选会话失败，请稍后重试"); },
    );
    return () => { active = false; };
  }, [listSessionOptions, reloadToken]);

  return (
    <div className="sfr-card sfr-session-gate">
      <p>还没有选择会话。请选择一个已绑定项目的会话：</p>
      <div className="sfr-row">
        <select aria-label="选择已绑定会话" value={selectedUid}
          onChange={event => setSelectedUid(event.target.value)}>
          <option value="">选择已绑定会话</option>
          {options.map(option => (
            <option key={option.sessionUid} value={option.sessionUid}>{sessionOptionLabel(option)}</option>
          ))}
        </select>
        <button type="button" disabled={!selectedUid}
          onClick={() => void store.setSessionUid(selectedUid)}>查看这个会话</button>
      </div>
      {optionsLoading && <p className="sfr-state">正在读取可选会话…</p>}
      {optionsError && (
        <div className="sfr-row">
          <p className="sfr-error">读取可选会话失败：{optionsError}</p>
          <button type="button" onClick={() => setReloadToken(token => token + 1)}>重新读取</button>
        </div>
      )}
      {!optionsLoading && !optionsError && options.length === 0 && <p className="sfr-state">暂无已绑定项目的会话可选</p>}
      {state.contextLoading && <p className="sfr-state">正在读取会话上下文…</p>}
      {state.contextError && <p className="sfr-error">{state.contextError}</p>}
      <details className="sfr-uid-fallback">
        <summary>按会话编号查找</summary>
        <div className="sfr-row">
          <input aria-label="会话 UID" placeholder="输入会话的 UID" value={value}
            onChange={event => setValue(event.target.value)}
            onKeyDown={event => { if (event.key === "Enter" && value.trim()) void store.setSessionUid(value); }} />
          <button type="button" onClick={() => void store.setSessionUid(value)}>查看这个会话</button>
        </div>
      </details>
    </div>
  );
}

function SessionPicker({ state, listSessionOptions, onPick }: {
  state: SidebarRailState; listSessionOptions?: () => Promise<RailSessionOption[]>; onPick: (uid: string) => void;
}) {
  const [options, setOptions] = useState<RailSessionOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");

  useEffect(() => {
    if (!listSessionOptions) { setLoading(false); return; }
    let active = true;
    void listSessionOptions().then(rows => { if (active) { setOptions(rows); setLoading(false); } },
      (e: unknown) => { if (active) { setLoading(false); setError(e instanceof Error ? e.message : "读取可选会话失败"); } });
    return () => { active = false; };
  }, [listSessionOptions]);

  const term = query.trim().toLowerCase();
  const shown = options.filter(option => !term || sessionOptionLabel(option).toLowerCase().includes(term));
  return (
    <div className="sfr-card sfr-session-picker" aria-label="选择要查看的会话">
      <input aria-label="搜索会话" placeholder="搜索项目或会话…" value={query} onChange={event => setQuery(event.target.value)} />
      {loading && <p className="sfr-state">正在读取可选会话…</p>}
      {error && <p className="sfr-error">{error}</p>}
      {!loading && !error && shown.length === 0 && <p className="sfr-state">没有匹配的已绑定会话。</p>}
      {shown.map(option => (
        <button key={option.sessionUid} type="button" className="sfr-session-option" aria-current={option.sessionUid === state.sessionUid}
          onClick={() => onPick(option.sessionUid)}>{sessionOptionLabel(option)}</button>
      ))}
    </div>
  );
}

function PartnerDetails({ store, state, onBack }: { store: SidebarRailStore; state: SidebarRailState; onBack: () => void }) {
  const context = state.context!;
  const receipt = state.contextReceipt;
  useEffect(() => { if (!receipt && !state.contextReceiptLoading) void store.loadContextReceipt(); }, [store, receipt, state.contextReceiptLoading]);
  return (
    <section className="sfr-card sfr-partner-details" aria-label="伙伴详情">
      <div className="sfr-row"><button type="button" onClick={onBack}>返回</button></div>
      <h3>{context.botName ?? "未绑定伙伴"}</h3>
      <p>岗位：{context.roleLabel}</p>
      <p>执行位置：{context.executorLabel}</p>
      <h4>职能标签</h4>
      {context.mountedFunctions.length === 0 ? <p className="sfr-muted">还没有挂载职能。</p> : (
        <div className="sfr-func-list">{context.mountedFunctions.map(fn => (
          <span className="sfr-func-chip sfr-chip" key={fn.functionId}>{fn.title}</span>
        ))}</div>
      )}
      <h4>当前可用上下文来源</h4>
      {state.contextReceiptLoading && <p className="sfr-state">正在读取…</p>}
      {state.contextReceiptError && <p className="sfr-error">{state.contextReceiptError}</p>}
      {receipt && (
        <>
          <p className="sfr-muted">{receipt.note}</p>
          <p className="sfr-muted">时间：{receipt.generatedAt}</p>
          <ul>{receipt.items.map(item => <li key={`${item.kind}-${item.id}`}>{item.title}：{item.detail}</li>)}</ul>
          <p className="sfr-muted">长期记忆 {receipt.memorySummary.count} 条</p>
        </>
      )}
    </section>
  );
}

export function SidebarRailView({ store, sessionCandidate, insertDraft, listSessionOptions }: SidebarRailViewProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const appliedCandidate = useRef<string | null>(null);
  const homeUid = useRef<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [partnerView, setPartnerView] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);

  useEffect(() => {
    const candidate = sessionCandidate ?? null;
    if (!candidate || appliedCandidate.current === candidate) return;
    appliedCandidate.current = candidate;
    if (candidate !== state.sessionUid) void store.setSessionUid(candidate, { autoCandidate: true });
  }, [store, sessionCandidate, state.sessionUid]);

  useEffect(() => {
    if (!sessionCandidate && !state.sessionUid) return;
    if (state.context && (state.context.hostSessionId === sessionCandidate || state.sessionUid === sessionCandidate)) {
      if (homeUid.current === null) homeUid.current = state.sessionUid;
    }
  }, [state.context, state.sessionUid, sessionCandidate]);

  const libState = useLibraryCoreState(state.context?.projectId ?? null);
  const libCounts = libState.snapshot ? stateCounts(libState.snapshot.items) : null;
  const pendingMaterials = libCounts?.pending ?? 0;
  const projectPending = state.inboxProject?.pendingCount ?? null;
  const inboxBadge = projectPending !== null && projectPending > 0 ? (projectPending > 9 ? "9+" : String(projectPending)) : null;
  const viewingOther = !!sessionCandidate && homeUid.current !== null && state.sessionUid !== homeUid.current;
  const ready = state.sessionUid !== null && state.context !== null;

  if (!ready) {
    return (
      <section className="sfr-root" data-testid="sidebar-rail" aria-label="SuperFish 项目助手">
        <SessionGate store={store} state={state} listSessionOptions={listSessionOptions} />
      </section>
    );
  }

  const switchTo = async (uid: string): Promise<void> => {
    setPendingSwitch(null); setPickerOpen(false);
    await store.setSessionUid(uid);
  };
  const pickSession = (uid: string): void => {
    if (uid === state.sessionUid) { setPickerOpen(false); return; }
    if (state.notes.dirtyIds.length > 0 || state.basket.items.length > 0) setPendingSwitch(uid);
    else void switchTo(uid);
  };
  const keepDraftsAndSwitch = async (): Promise<void> => {
    if (!pendingSwitch) return;
    for (const id of [...store.getState().notes.dirtyIds]) await store.saveNote(id);
    const after = store.getState().notes;
    if (after.dirtyIds.length > 0 || after.conflictIds.length > 0) return;
    await switchTo(pendingSwitch);
  };

  return (
    <section className="sfr-root" data-testid="sidebar-rail" aria-label="SuperFish 项目助手">
      <header className="sfr-topbar sfr-scope-bar">
        <button type="button" className="sfr-scope-button" aria-expanded={pickerOpen} onClick={() => setPickerOpen(v => !v)}>
          {state.context.projectName ?? "未归属项目"} / {state.context.sessionTitle ?? state.context.sessionUid} ▾
        </button>
        <button type="button" className="sfr-partner-link" onClick={() => setPartnerView(true)}>
          {state.context.botName ?? "伙伴"}
        </button>
      </header>
      {pickerOpen && <SessionPicker state={state} listSessionOptions={listSessionOptions} onPick={pickSession} />}
      {pendingSwitch && (
        <div className="sfr-switch-confirm sfr-card" role="alertdialog" aria-label="切换会话确认">
          <p>切换会话会清除未保存的便签草稿（{state.notes.dirtyIds.length} 条）和引用篮（{state.basket.items.length} 项）。</p>
          <div className="sfr-actions">
            <button type="button" onClick={() => void keepDraftsAndSwitch()}>保留草稿并切换</button>
            <button type="button" onClick={() => void switchTo(pendingSwitch)}>放弃并切换</button>
            <button type="button" onClick={() => setPendingSwitch(null)}>取消</button>
          </div>
        </div>
      )}
      {viewingOther && (
        <div className="sfr-foreign-hint">
          <span>查看其他会话</span>
          <button type="button" onClick={() => { if (homeUid.current) void store.setSessionUid(homeUid.current); }}>回到当前</button>
        </div>
      )}
      {partnerView ? <PartnerDetails store={store} state={state} onBack={() => setPartnerView(false)} /> : (
        <>
          <nav className="sfr-tabs" aria-label="侧栏分段">
            {TABS.map(tab => (
              <button key={tab.key} type="button" className="sfr-tab" aria-pressed={state.viewTab === tab.key}
                onClick={() => store.setViewTab(tab.key)}>
                {tab.label}
                {tab.key === "materials" && pendingMaterials > 0 ? <span className="sfr-badge">{pendingMaterials}</span> : null}
                {tab.key === "inbox" && inboxBadge ? <span className="sfr-badge">{inboxBadge}</span> : null}
              </button>
            ))}
          </nav>
          {state.actionMessage && <p className="sfr-notice" role="status">{state.actionMessage}</p>}
          {state.inboxHint !== null && state.viewTab !== "inbox" && (
            <div className="sfr-inbox-hint" role="status">有 {state.inboxHint} 个新待办
              <button type="button" onClick={() => store.setViewTab("inbox")}>查看</button>
            </div>
          )}
          {state.inboxProjectError && <p className="sfr-error">待办数暂时读不到
            <button type="button" onClick={() => void store.loadInbox()}>重试</button></p>}
          {state.viewTab === "materials" && <MaterialsPane store={store} state={state} />}
          {state.viewTab === "notes" && <NotesPane store={store} state={state} insertDraft={insertDraft} />}
          {state.viewTab === "outcomes" && <OutcomesPane store={store} state={state} />}
          {state.viewTab === "inbox" && <InboxPane store={store} state={state} />}
          <BasketBar store={store} state={state} />
        </>
      )}
    </section>
  );
}
