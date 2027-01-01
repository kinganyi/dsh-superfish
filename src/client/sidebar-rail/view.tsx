/** SidebarRailView: clean project scope header + GitHub Star entry + four rail tabs on --sf-* live tokens. */
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { tokensToCssVars } from "../theme.ts";
import { useResolvedPalette } from "../theme-store.ts";
import { SuperfishBrandMark, ChevronDownIcon } from "../components/Icons.tsx";
import { SfLoading } from "../components/SfLoading.tsx";
import { SfButton } from "../components/ui/SfButton.tsx";
import { Plate, Stamp } from "../atelier/Print.tsx";
import { StarEntry } from "../stage-n1/shell/StarEntry.tsx";
import { fetchSuperfish, jsonRequestInit } from "../api.ts";
import type { SidebarRailStore } from "./store-types.ts";
import type { SidebarRailState } from "./state.ts";
import type { RailSessionOption } from "./client.ts";
import { MaterialsPane } from "./materials-workbench.tsx";
import { OutcomesPane } from "./tabs-outcomes.tsx";
import { NotesPane } from "./notes-pane.tsx";
import { stateCounts } from "../library-core/view.ts";
import { useLibraryCoreState } from "../library-core/react.ts";
import { AgentLinkPanel } from "../agent-link/AgentLinkPanel.tsx";

export interface SidebarRailViewProps {
  store: SidebarRailStore;
  /** Host session id (DSH slot sessionId) used once to resolve into a rail sessionUid. */
  sessionCandidate?: string | null;
  /** @deprecated Kept only for caller compatibility (`sidebar-rail/index.tsx` still passes it); unused. */
  insertDraft?: (text: string) => void;
  /** 已绑定项目会话的可选列表读取器（applySidebarRail 缺省注入真实接口；单测可直接注入）。 */
  listSessionOptions?: () => Promise<RailSessionOption[]>;
}

export const RAIL_TABS: Array<{ key: SidebarRailState["viewTab"]; label: string }> = [
  { key: "materials", label: "项目资料" },
  { key: "notes", label: "提示词便签" },
  { key: "outcomes", label: "项目成果" },
];
const TABS = RAIL_TABS;

function sessionOptionLabel(option: RailSessionOption): string {
  return `${option.projectName} · ${option.title || "未命名会话"}${option.botName ? `（${option.botName}）` : ""}`;
}

interface RailProjectOption { readonly id: string; readonly name: string; }

function railRowsOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value !== null && typeof value === "object") {
    const items = (value as { items?: unknown }).items;
    if (Array.isArray(items)) return items;
    return [value];
  }
  return [];
}

function projectOptionsOf(value: unknown): RailProjectOption[] {
  const rows: RailProjectOption[] = [];
  const seen = new Set<string>();
  for (const row of railRowsOf(value)) {
    if (row === null || typeof row !== "object") continue;
    const project = row as { id?: unknown; name?: unknown; archived?: unknown };
    if (project.archived === true || typeof project.id !== "string" || !project.id || seen.has(project.id)) continue;
    seen.add(project.id);
    rows.push({ id: project.id, name: typeof project.name === "string" && project.name.trim() ? project.name : project.id });
  }
  return rows;
}

function boundSessionUidOf(value: unknown, hostSessionId: string): string | null {
  for (const row of railRowsOf(value)) {
    if (row === null || typeof row !== "object") continue;
    const binding = row as { sessionUid?: unknown; hostSessionId?: unknown };
    if (binding.hostSessionId === hostSessionId && typeof binding.sessionUid === "string" && binding.sessionUid) {
      return binding.sessionUid;
    }
  }
  return null;
}

function SessionLoadingView() {
  return (
    <div className="sfr-card sfr-session-loading" role="status" aria-live="polite" data-testid="rail-session-loading">
      <SfLoading label="正在加载中…" variant="block" />
    </div>
  );
}

function SessionErrorView({ store, state }: { store: SidebarRailStore; state: SidebarRailState }) {
  const [retrying, setRetrying] = useState(false);
  const retry = (): void => {
    if (retrying || state.sessionUid === null) return;
    const uid = state.sessionUid;
    setRetrying(true);
    void Promise.resolve(store.setSessionUid(uid)).finally(() => setRetrying(false));
  };
  return (
    <div className="sfr-card sfr-session-loading sfr-session-error" data-testid="rail-session-error">
      <div className="sfr-session-error-card">
        <div className="sfr-session-error-plate" aria-hidden="true"><Plate subject="mail" size={96} /></div>
        <p role="alert" className="sfr-error">{state.contextError}</p>
        <div className="sfr-session-error-actions">
          <SfButton variant="primary" className="sf-btn sf-btn-primary" disabled={retrying} onClick={retry}>重试</SfButton>
          <SfButton variant="secondary" className="sf-btn" disabled={retrying} onClick={() => { void store.setSessionUid(null); }}>选择其他会话</SfButton>
        </div>
      </div>
    </div>
  );
}

function BindCurrentSessionCard({ store, sessionCandidate, listSessionOptions }: {
  store: SidebarRailStore; sessionCandidate: string | null; listSessionOptions?: () => Promise<RailSessionOption[]>;
}) {
  const candidate = sessionCandidate ?? null;
  const [projects, setProjects] = useState<RailProjectOption[]>([]);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  const [projectsReload, setProjectsReload] = useState(0);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [binding, setBinding] = useState(false);
  const [bindError, setBindError] = useState<string | null>(null);
  const aliveRef = useRef(true);
  const bindSeq = useRef(0);
  const bindingRef = useRef(false);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; bindSeq.current += 1; };
  }, []);

  useEffect(() => {
    bindSeq.current += 1;
    bindingRef.current = false;
    setBinding(false);
    setBindError(null);
    setSelectedProjectId("");
  }, [candidate]);

  useEffect(() => {
    if (!candidate) { setProjects([]); setProjectsLoading(false); setProjectsError(null); return; }
    let active = true;
    setProjectsLoading(true);
    setProjectsError(null);
    void fetchSuperfish<unknown>("/n1/projects").then(
      result => {
        if (!active) return;
        setProjectsLoading(false);
        if (!result.ok) { setProjectsError(result.message || "读取项目列表失败，请稍后重试"); return; }
        const rows = projectOptionsOf(result.data);
        setProjects(rows);
        setSelectedProjectId(previous => (rows.some(row => row.id === previous) ? previous : ""));
      },
      (error: unknown) => { if (!active) return; setProjectsLoading(false);
        setProjectsError(error instanceof Error && error.message ? error.message : "读取项目列表失败，请稍后重试"); },
    );
    return () => { active = false; };
  }, [candidate, projectsReload]);

  const handleBind = async (): Promise<void> => {
    if (!candidate || !selectedProjectId || bindingRef.current) return;
    bindingRef.current = true;
    const seq = ++bindSeq.current;
    setBinding(true);
    setBindError(null);
    try {
      const result = await fetchSuperfish<unknown>(
        `/n1/projects/${encodeURIComponent(selectedProjectId)}/sessions`,
        jsonRequestInit({ hostSessionIds: [candidate] }),
      );
      if (!aliveRef.current || seq !== bindSeq.current) return;
      if (!result.ok) { setBindError(result.message || "绑定失败，请稍后重试"); return; }
      let uid = boundSessionUidOf(result.data, candidate);
      if (!uid && listSessionOptions) {
        try {
          const rows = await listSessionOptions();
          if (!aliveRef.current || seq !== bindSeq.current) return;
          uid = rows.find(row => row.hostSessionId === candidate)?.sessionUid ?? null;
        } catch { uid = null; }
      }
      if (!aliveRef.current || seq !== bindSeq.current) return;
      if (!uid) { setBindError("会话已绑定，但未能定位到它，请重新读取后再选择。"); return; }
      await store.setSessionUid(uid);
    } catch (error) {
      if (!aliveRef.current || seq !== bindSeq.current) return;
      setBindError(error instanceof Error && error.message ? error.message : "绑定失败，请稍后重试");
    } finally {
      if (seq === bindSeq.current) {
        bindingRef.current = false;
        if (aliveRef.current) setBinding(false);
      }
    }
  };

  const projectsBlocked = !candidate || projectsLoading || binding || !!projectsError;
  return (
    <div className="sfr-gate-option">
      <div className="sfr-gate-option-head">
        <strong>绑定当前会话到项目</strong>
        {binding && <span role="status" className="sfr-gate-status"><SfLoading label="正在绑定…" variant="compact" /></span>}
        {!binding && !!candidate && projectsLoading && <span role="status" className="sfr-gate-status"><SfLoading label="读取项目中…" variant="compact" /></span>}
      </div>
      <p className="sfr-gate-hint">将当前打开的会话绑定到一个项目，绑定后即可在这里查看它的资料与成果。</p>
      <div className="sfr-select-wrap">
        <select aria-label="选择要绑定的项目" value={selectedProjectId} disabled={projectsBlocked}
          onChange={event => { setSelectedProjectId(event.target.value); setBindError(null); }}>
          <option value="">选择项目</option>
          {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <ChevronDownIcon size={16} />
      </div>
      {!candidate && <p className="sfr-gate-hint">未检测到当前会话上下文，可在左侧选择已绑定会话查看。</p>}
      {!!candidate && !projectsLoading && !projectsError && projects.length === 0 && (
        <p className="sfr-gate-hint">暂无可绑定的项目。</p>
      )}
      {projectsError && (
        <div className="sfr-gate-error">
          <p role="alert" className="sfr-gate-alert">读取项目列表失败：{projectsError}</p>
          <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => setProjectsReload(token => token + 1)}>重新读取项目</SfButton>
        </div>
      )}
      {bindError && <p role="alert" className="sfr-gate-alert">{bindError}</p>}
      <div className="sfr-gate-actions">
        <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary sfr-gate-bind-btn" disabled={projectsBlocked || !selectedProjectId}
          onClick={() => void handleBind()}>绑定并查看</SfButton>
      </div>
    </div>
  );
}

function SessionGate({ store, sessionCandidate, listSessionOptions }: {
  store: SidebarRailStore; sessionCandidate: string | null; listSessionOptions?: () => Promise<RailSessionOption[]>;
}) {
  const [selectedUid, setSelectedUid] = useState("");
  const [options, setOptions] = useState<RailSessionOption[]>([]);
  const [optionsLoading, setOptionsLoading] = useState(() => Boolean(listSessionOptions));
  const [optionsError, setOptionsError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    if (!listSessionOptions) { setOptions([]); setOptionsLoading(false); return; }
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

  const optionStatus = optionsLoading ? <SfLoading label="正在读取可选会话…" variant="compact" />
    : !optionsError && options.length === 0 ? "暂无已绑定项目的会话可选" : null;

  return (
    <div className="sfr-card sfr-session-gate" data-testid="rail-session-gate">
      <div className="sfr-gate-hero" aria-hidden="true"><Plate subject="mail" size={124}/></div>
      <h2>这次跟随哪场对话？</h2>
      <p className="sfr-gate-intro">还没有选择会话。可选择已绑定项目的会话查看，或把当前会话绑定到项目：</p>
      <div className="sfr-gate-option">
        <div className="sfr-gate-option-head">
          <strong>选择已绑定的会话</strong>
          {optionStatus && <span role={optionsLoading ? "status" : undefined} className="sfr-gate-status">{optionStatus}</span>}
        </div>
        <div className="sfr-select-wrap">
          <select aria-label="选择已绑定会话" value={selectedUid} disabled={optionsLoading}
            onChange={event => setSelectedUid(event.target.value)}>
            <option value="">选择已绑定会话</option>
            {options.map(option => (
              <option key={option.sessionUid} value={option.sessionUid}>{sessionOptionLabel(option)}</option>
            ))}
          </select>
          <ChevronDownIcon size={16} />
        </div>
        <div className="sfr-row sfr-gate-open-row">
          <button type="button" className="sf-btn sf-btn-primary sfr-gate-open-btn" disabled={!selectedUid || optionsLoading}
            onClick={() => void store.setSessionUid(selectedUid)}>查看这个会话</button>
        </div>
        {optionsError && (
          <div className="sfr-gate-error">
            <p className="sfr-error">读取可选会话失败：{optionsError}</p>
            <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => setReloadToken(token => token + 1)}>重新读取</SfButton>
          </div>
        )}
      </div>
      <BindCurrentSessionCard store={store} sessionCandidate={sessionCandidate} listSessionOptions={listSessionOptions}/>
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
      <input autoFocus aria-label="搜索会话" onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && shown.length === 1) { event.preventDefault(); onPick(shown[0].sessionUid); }
        if (event.key === "ArrowDown") { event.preventDefault(); event.currentTarget.parentElement?.querySelector<HTMLButtonElement>("button")?.focus(); }
      }} placeholder="搜索项目或会话…" value={query} onChange={event => setQuery(event.target.value)} />
      {loading && <p className="sfr-state"><SfLoading label="正在读取可选会话…" variant="inline" /></p>}
      {error && <p className="sfr-error">{error}</p>}
      {!loading && !error && shown.length === 0 && <p className="sfr-state">没有匹配的已绑定会话。</p>}
      {shown.map(option => (
        <button key={option.sessionUid} type="button" className="sfr-session-option" aria-current={option.sessionUid === state.sessionUid}
          onClick={() => onPick(option.sessionUid)}>
          <span>{option.projectName}</span><strong>{option.title || "未命名会话"}</strong>{option.botName && <span>{option.botName}</span>}</button>
      ))}
    </div>
  );
}

export function SidebarRailView({ store, sessionCandidate, listSessionOptions }: SidebarRailViewProps) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [drafts, setDrafts] = useState(() => new Map<string, string>());
  const [savingQuick, setSavingQuick] = useState(false);
  const putDraft = (value: string) => {
    const uid = state.sessionUid;
    if (!uid) return;
    setDrafts(before => {
      const next = new Map(before);
      if (value) next.set(uid, value);
      else next.delete(uid);
      return next;
    });
  };
  const palette = useResolvedPalette("warroom");
  const theme = palette.dark ? "dark" : "light";
  const paletteStyle = tokensToCssVars(palette, "warroom");
  const appliedCandidate = useRef<string | null>(null);
  const scopeRef = useRef<HTMLButtonElement>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [modeGuideOpen, setModeGuideOpen] = useState(false);

  const switchEpoch = useRef(0);
  useEffect(() => {
    switchEpoch.current++;
    return () => { switchEpoch.current++; };
  }, [pendingSwitch, sessionCandidate, store]);

  useEffect(() => {
    const candidate = sessionCandidate ?? null;
    if (appliedCandidate.current === candidate) return;
    appliedCandidate.current = candidate;
    setPendingSwitch(null);
    if (!candidate || candidate === state.sessionUid || candidate === state.context?.hostSessionId) return;
    setPickerOpen(false);
    if (state.context && state.notes.dirtyIds.length) {
      setPendingSwitch(candidate);
      return;
    }
    void store.setSessionUid(candidate, { autoCandidate: true });
  }, [store, sessionCandidate, state.sessionUid, state.context, state.notes.dirtyIds]);

  const libState = useLibraryCoreState(state.context?.projectId ?? null);
  const libCounts = libState.snapshot ? stateCounts(libState.snapshot.items) : null;
  const pendingMaterials = libCounts?.pending ?? 0;
  const viewingOther = !!sessionCandidate && sessionCandidate !== state.sessionUid && state.context?.hostSessionId !== sessionCandidate;
  const ready = state.sessionUid !== null && state.context !== null;
  useEffect(() => {
    if (state.viewTab === 'inbox') store.setViewTab('materials');
  }, [state.viewTab, store]);

  if (!ready) {
    const loadingSession = state.contextLoading || (state.sessionUid !== null && !state.contextError);
    const failedSession = !loadingSession && state.contextError !== null && state.sessionUid !== null;
    return (
      <section className="sfr-root sfr-desk" data-theme={theme} data-testid="sidebar-rail" aria-label="SuperFish 项目助手" style={paletteStyle}>
        {loadingSession
          ? <SessionLoadingView/>
          : failedSession
            ? <SessionErrorView store={store} state={state}/>
            : <SessionGate store={store} sessionCandidate={sessionCandidate ?? null} listSessionOptions={listSessionOptions}/>}
      </section>
    );
  }

  const switchTo = async (uid: string): Promise<void> => {
    setPendingSwitch(null); setPickerOpen(false);
    await store.setSessionUid(uid, { autoCandidate: uid === sessionCandidate });
  };
  const pickSession = (uid: string): void => {
    setPickerOpen(false);
    if (uid === state.sessionUid) return;
    if (state.notes.dirtyIds.length > 0) setPendingSwitch(uid);
    else void switchTo(uid);
  };
  const keepDraftsAndSwitch = async (): Promise<void> => {
    if (!pendingSwitch) return;
    const epoch = ++switchEpoch.current;
    for (const id of [...store.getState().notes.dirtyIds]) {
      await store.saveNote(id);
      if (epoch !== switchEpoch.current || state.sessionUid !== store.getState().sessionUid) return;
    }
    const after = store.getState().notes;
    if (after.dirtyIds.length > 0 || after.conflictIds.length > 0) return;
    await switchTo(pendingSwitch);
  };

  return (
    <section className="sfr-root sfr-desk" data-theme={theme} data-testid="sidebar-rail" aria-label="SuperFish 项目助手" style={paletteStyle} onKeyDown={event=>{
      if (event.key !== "Escape" || event.nativeEvent.isComposing || !(pickerOpen || pendingSwitch)) return;
      event.preventDefault(); event.stopPropagation(); setPickerOpen(false); setPendingSwitch(null); scopeRef.current?.focus();
    }}>
      <header className="sfr-topbar sfr-scope-bar">
        <button type="button" ref={scopeRef} className="sfr-scope-button" aria-expanded={pickerOpen} title="切换要查看的项目或会话" onClick={() => setPickerOpen(v => !v)}>
          <span className="sfr-place"><SuperfishBrandMark size={24}/><b>{state.context.projectName ?? "未归属项目"}</b><ChevronDownIcon size={16} rotated={pickerOpen}/></span>
        </button>
        <StarEntry variant="rail" />
      </header>
      {(pickerOpen || pendingSwitch) && <div className="sfr-veil" onClick={()=>{setPickerOpen(false);setPendingSwitch(null);scopeRef.current?.focus()}}/>}
      {pickerOpen && <SessionPicker state={state} listSessionOptions={listSessionOptions} onPick={pickSession} />}
      {pendingSwitch && (
        <div className="sfr-switch-confirm sfr-card" role="alertdialog" aria-label="切换会话确认">
          <p>切换会话会清除未保存的便签草稿（{state.notes.dirtyIds.length} 条）。</p>
          <div className="sfr-actions">
            <SfButton variant="primary" size="sm" className="sf-btn sf-btn-primary" onClick={() => void keepDraftsAndSwitch()}>保留草稿并切换</SfButton>
            <SfButton variant="secondary" size="sm" className="sf-btn" onClick={() => void switchTo(pendingSwitch)}>放弃并切换</SfButton>
            <SfButton variant="ghost" size="sm" className="sf-btn" autoFocus onClick={() => {setPendingSwitch(null);scopeRef.current?.focus()}}>取消</SfButton>
          </div>
        </div>
      )}
      {viewingOther && (
        <div className="sfr-foreign-hint" role="status" data-testid="rail-foreign-banner">
          <div className="sfr-foreign-left">
            <Stamp name="link" size={16} />
            <span className="sfr-foreign-label">查看其他会话</span>
          </div>
          <button type="button" className="sf-btn sf-btn-sm sfr-foreign-back" onClick={() => { if (sessionCandidate) pickSession(sessionCandidate); }}>回到当前</button>
        </div>
      )}
      <nav className="sfr-tabs" aria-label="侧栏分段">
        {TABS.map(tab => (
          <button key={tab.key} type="button" className="sfr-tab" aria-pressed={!linkOpen && state.viewTab === tab.key}
            onClick={() => { setLinkOpen(false); store.setViewTab(tab.key); }}>
            <Stamp name={tab.key==="notes" ? "quill" : tab.key==="outcomes" ? "flag" : "archive"} size={19}/><span className="sfr-tab-label">{tab.label}</span>
            {tab.key === "materials" && pendingMaterials > 0 ? <span className="sfr-badge">{pendingMaterials}</span> : null}
          </button>
        ))}
        <button
          type="button"
          className="sfr-tab sfr-tab-mode"
          aria-pressed={linkOpen}
          title="设置当前会话的运行方式（本体、默认指挥或程序直传）"
          onClick={() => setLinkOpen(open => !open)}
        >会话模式</button>
      </nav>
      {state.actionMessage && <RailNotice key={state.actionMessage} message={state.actionMessage} />}
      {linkOpen ? (
        <div
          className="sfr-mode-body"
          data-testid="rail-mode-body"
          data-guide-open={modeGuideOpen ? "true" : "false"}
        >
          <div className="sfr-mode-guide-bar">
            <button
              type="button"
              className="sfr-mode-guide-toggle"
              aria-expanded={modeGuideOpen}
              onClick={() => setModeGuideOpen(open => !open)}
            ><span>{modeGuideOpen ? "收起核验说明" : "核验说明"}</span><ChevronDownIcon size={14} rotated={modeGuideOpen} /></button>
          </div>
          <AgentLinkPanel key={state.sessionUid} sessionUid={state.sessionUid} />
        </div>
      ) : (
        <>
          {(state.viewTab !== "notes" && state.viewTab !== "outcomes") && <MaterialsPane store={store} state={state} viewingOther={viewingOther} />}
          {state.viewTab === "notes" && <NotesPane key={state.sessionUid} quick={drafts.get(state.sessionUid!) ?? ""}
            setQuick={putDraft} busy={savingQuick} setBusy={setSavingQuick} store={store} state={state} />}
          {state.viewTab === "outcomes" && <OutcomesPane store={store} state={state} />}
        </>
      )}
    </section>
  );
}

function RailNotice({ message }: { message: string }) {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(false), 5600);
    return () => window.clearTimeout(timer);
  }, []);
  return visible ? <p className="sfr-notice sfr-toast" role="status"><span>{message}</span>
    <button type="button" aria-label="关闭提示" onClick={()=>setVisible(false)}>×</button>
  </p> : null;
}
