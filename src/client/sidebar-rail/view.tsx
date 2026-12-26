/** SidebarRailView: top-level rail container — partner card, 4 tabs and pane switch. */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { RailSessionOption } from "./client.ts";
import { InboxPane, MaterialsPane } from "./tabs-inbox-materials.tsx";
import { OutcomesPane } from "./tabs-outcomes.tsx";
import { NotesPane } from "./notes-pane.tsx";
import { BasketBar } from "./basket.tsx";

export interface SidebarRailViewProps {
  store: SidebarRailStore;
  /** Host session id (DSH slot sessionId) used once to resolve into a rail sessionUid. */
  sessionCandidate?: string | null;
  insertDraft?: (text: string) => void;
  /** 已绑定项目会话的可选列表读取器（applySidebarRail 缺省注入真实接口；单测可直接注入）。 */
  listSessionOptions?: () => Promise<RailSessionOption[]>;
}

const TABS: Array<{ key: SidebarRailState["viewTab"]; label: string }> = [
  { key: "inbox", label: "待办" }, { key: "materials", label: "资料" },
  { key: "outcomes", label: "成果" }, { key: "notes", label: "便签" },
];

function sessionOptionLabel(option: RailSessionOption): string {
  return `${option.projectName} · ${option.title || "未命名会话"}${option.botName ? `（${option.botName}）` : ""}`;
}

function SessionGate({
  store,
  state,
  listSessionOptions,
  compact = false,
}: {
  store: SidebarRailStore;
  state: SidebarRailState;
  listSessionOptions?: () => Promise<RailSessionOption[]>;
  compact?: boolean;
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
      rows => {
        if (!active) return;
        setOptions(Array.isArray(rows) ? rows : []);
        setOptionsLoading(false);
      },
      (error: unknown) => {
        if (!active) return;
        setOptionsLoading(false);
        setOptionsError(error instanceof Error && error.message ? error.message : "读取可选会话失败，请稍后重试");
      },
    );
    return () => { active = false; };
  }, [listSessionOptions, reloadToken]);

  if (compact) {
    return (
      <div className="sfr-row sfr-session-gate sfr-session-switch">
        <select aria-label="选择要查看的会话" value={selectedUid}
          onChange={event => setSelectedUid(event.target.value)}>
          <option value="">切换要查看的会话…</option>
          {options.map(option => (
            <option key={option.sessionUid} value={option.sessionUid}>{sessionOptionLabel(option)}</option>
          ))}
        </select>
        <button type="button" disabled={!selectedUid || selectedUid === state.sessionUid}
          onClick={() => { const next = selectedUid; setSelectedUid(""); void store.setSessionUid(next); }}>打开这个会话</button>
        <button type="button" disabled={state.contextLoading} onClick={() => void store.refreshAll()}>刷新上下文</button>
        {optionsLoading && <span className="sfr-muted">正在读取可选会话…</span>}
        {optionsError && <button type="button" onClick={() => setReloadToken(token => token + 1)}>重新读取会话列表</button>}
      </div>
    );
  }

  return (
    <div className="sfr-card sfr-session-gate">
      <p>选择一个已加入项目的会话，查看它的伙伴、待办、资料、成果和便签</p>
      <div className="sfr-row">
        <select aria-label="选择要查看的会话" value={selectedUid}
          onChange={event => setSelectedUid(event.target.value)}>
          <option value="">请选择要查看的会话</option>
          {options.map(option => (
            <option key={option.sessionUid} value={option.sessionUid}>{sessionOptionLabel(option)}</option>
          ))}
        </select>
        <button type="button" disabled={!selectedUid}
          onClick={() => void store.setSessionUid(selectedUid)}>打开这个会话</button>
      </div>
      {optionsLoading && <p className="sfr-state">正在读取可选会话…</p>}
      {optionsError && (
        <div className="sfr-row">
          <p className="sfr-error">读取可选会话失败：{optionsError}</p>
          <button type="button" onClick={() => setReloadToken(token => token + 1)}>重新读取</button>
        </div>
      )}
      {!optionsLoading && !optionsError && options.length === 0 && (
        <p className="sfr-state">暂无已绑定项目的会话可选</p>
      )}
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

export function PartnerCard({ store, state }: { store: SidebarRailStore; state: SidebarRailState }) {
  const context = state.context;
  const [expanded, setExpanded] = useState(true);
  const [manage, setManage] = useState(false);
  const [selectedFunction, setSelectedFunction] = useState("");
  const [showReceipt, setShowReceipt] = useState(false);
  const receipt = state.contextReceipt;
  if (!context) return null;
  const toggleReceipt = (): void => {
    setShowReceipt(v => !v);
    if (!receipt && !state.contextReceiptLoading) void store.loadContextReceipt();
  };
  return (
    <section className="sfr-card" aria-label="伙伴与岗位">
      <div className="sfr-row">
        <strong className="sfr-grow">{context.botName ?? "未绑定伙伴"}</strong>
        <span className="sfr-role-badge">岗位：{context.roleLabel}</span>
        <span className="sfr-muted">运行位置：{context.executorLabel}</span>
        <button type="button" onClick={() => setExpanded(v => !v)}>{expanded ? "收起伙伴卡" : "展开伙伴卡"}</button>
      </div>
      {expanded && (
        <>
          <div className="sfr-func-list">
            {context.mountedFunctions.length === 0 && <span className="sfr-muted">还没有挂载职能。</span>}
            {context.mountedFunctions.map(fn => (
              <span className="sfr-func-chip sfr-chip" key={fn.functionId}>
                {fn.title}
                <button type="button" aria-label={`卸载职能 ${fn.title}`} onClick={() => void store.unmountFunction(fn.functionId)}>×</button>
              </span>
            ))}
          </div>
          <div className="sfr-actions">
            <button type="button" onClick={() => { setManage(v => !v); if (!manage) void store.loadFunctions(); }}>挂载职能</button>
            <button type="button" onClick={toggleReceipt}>本轮家底（上下文来源）</button>
          </div>
          {manage && (
            <div className="sfr-row">
              <select aria-label="可挂载职能" value={selectedFunction} onChange={event => setSelectedFunction(event.target.value)}>
                <option value="">请选择要挂载的职能</option>
                {state.functions.map(fn => <option key={fn.functionId} value={fn.functionId}>{fn.title}</option>)}
              </select>
              <button type="button" disabled={!selectedFunction} onClick={() => void store.mountFunction(selectedFunction)}>挂载</button>
              {state.functionsLoading && <span className="sfr-muted">正在读取职能…</span>}
              {state.functionsError && <span className="sfr-error">{state.functionsError}</span>}
            </div>
          )}
          {showReceipt && (
            <div className="sfr-card">
              {state.contextReceiptLoading && <p className="sfr-state">正在读取本轮家底…</p>}
              {state.contextReceiptError && <p className="sfr-error">{state.contextReceiptError}</p>}
              {receipt && (
                <>
                  <p>{receipt.note}</p>
                  <ul>
                    {receipt.items.map(item => <li key={`${item.kind}-${item.id}`}>{item.title}：{item.detail}</li>)}
                  </ul>
                  <p className="sfr-muted">长期记忆 {receipt.memorySummary.count} 条</p>
                </>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export function SidebarRailView({ store, sessionCandidate, insertDraft, listSessionOptions }: SidebarRailViewProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const appliedCandidate = useRef<string | null>(null);
  useEffect(() => {
    const candidate = sessionCandidate ?? null;
    if (!candidate || appliedCandidate.current === candidate) return;
    appliedCandidate.current = candidate;
    if (candidate !== state.sessionUid) void store.setSessionUid(candidate, { autoCandidate: true });
  }, [store, sessionCandidate, state.sessionUid]);

  const pending = state.inbox?.pendingCount ?? state.context?.pendingCount ?? 0;
  const ready = state.sessionUid !== null && state.context !== null;

  return (
    <section className="sfr-root" data-testid="sidebar-rail" aria-label="SuperFish 项目助手">
      <div className="sfr-topbar">
        <h2 className="sfr-title">SuperFish 项目助手</h2>
        {state.context && <span className="sfr-muted">{state.context.sessionTitle} · {state.context.projectName ?? "未归属项目"}</span>}
      </div>
      <SessionGate store={store} state={state} listSessionOptions={listSessionOptions} compact={ready} />
      {ready && state.contextError && <p className="sfr-error">{state.contextError}</p>}
      {ready && (
        <>
          <PartnerCard store={store} state={state} />
          <nav className="sfr-tabs" aria-label="侧栏分段">
            {TABS.map(tab => (
              <button key={tab.key} type="button" className="sfr-tab" aria-pressed={state.viewTab === tab.key}
                onClick={() => store.setViewTab(tab.key)}>
                {tab.label}{tab.key === "inbox" && pending > 0 ? <span className="sfr-badge">{pending}</span> : null}
              </button>
            ))}
          </nav>
          {state.actionMessage && <p className="sfr-notice" role="status">{state.actionMessage}</p>}
          {state.viewTab === "inbox" && <InboxPane store={store} state={state} />}
          {state.viewTab === "materials" && <MaterialsPane store={store} state={state} />}
          {state.viewTab === "outcomes" && <OutcomesPane store={store} state={state} />}
          {state.viewTab === "notes" && <NotesPane store={store} state={state} insertDraft={insertDraft} />}
          <BasketBar store={store} state={state} />
        </>
      )}
    </section>
  );
}
